using System.Collections.Concurrent;
using System.Text.Json.Nodes;
using ClaudeHomeServer.Services.Media;

namespace ClaudeHomeServer.Services.Images.LocalMedia;

// Адаптер шва ILocalAudioMedia через медиа-шлюз v2 (М6, ADR-044 §9): площадка-клиент не держит
// GPU — звук считает наш боевой инстанс. Тот же байтовый шов, что у LocalAudioMediaAdapter:
// входы — байты звука, выход — байты файлов с ролями; Ticket — id задачи ШЛЮЗА (не prompt_id
// ComfyUI: соответствие знает только шлюз). Результат звука едет ОТДЕЛЬНОЙ ручкой
// (/v1/audio/jobs/{id}/result): у звука файлов несколько (стемы, субтитры, midi).
//
// Available/Configured — по режиму поставщика (data/local-media-provider.json) и живости
// шлюза; звук дополнительно требует поддержки v2 (версия из health или секция audio
// capabilities): опрос кешируется на 30 с и обновляется в фоне, как у RemoteVideoMediaAdapter.
// Исключение — первый вызов при пустом кеше: коротко ждёт пробу (FirstProbeWait), иначе первая
// же проверка живости после рестарта давала ложный 409 «шлюз лежит» (ревью eb1ac391).
//
// Белый список v2 (MediaGatewayAudioOps): клон и смена голоса (VoiceTrain, VoiceConvert) и
// входы вне протокола (Reference, Clips, VoiceModel, VoiceIndex — биометрия и RVC ждут
// решения) отклоняются САИМ, не ходя в сеть.
//
// Ответ шлюза НЕДОВЕРЕННЫЙ: битый JSON, неизвестное состояние, чужая роль файла — отказ
// задачи с текстом, не исключение наружу. Role берётся из ответа, но НЕ доверяется: только
// из известного набора (LocalAudioRoles + stem:*), иначе файл отбрасывается с записью
// в журнал; наружу идут только байты файла.
public sealed class RemoteAudioMediaAdapter(
    MediaGatewayClient gateway,
    LocalMediaProviderSettingsStore settings,
    ILogger<RemoteAudioMediaAdapter>? log = null) : ILocalAudioMedia
{
    // Живость шлюза для каталога: свежий ответ держим 30 с, опрос — не дольше 10 с
    private static readonly TimeSpan ProbeTtl = TimeSpan.FromSeconds(30);

    // Потолок ожидания ПЕРВОЙ пробы после старта: успешная проба занимает ~3 с (ревью eb1ac391:
    // повтор проходил через ~3 с), потолок — вдвое больше. Инвариант: ложный 409 не превращается
    // в зависание запроса — таймаут короткий и ограниченный
    private static readonly TimeSpan FirstProbeWait = TimeSpan.FromSeconds(5);

    private readonly Lock _probeGate = new();
    private DateTime _probedAt = DateTime.MinValue;
    private bool _alive;
    private Task? _probing;

    // Снимок capabilities (секция audio), обновляется вместе с пробой живости
    private MediaGatewayCapabilitiesResponse? _capabilities;

    // Версия протокола шлюза из последнего успешного health; null — ещё не читали.
    // Звук шлюз умеет только по v2: у шлюза v1 в окне перехода (ADR-044 §9) нет ни секции
    // audio в capabilities, ни ручки /v1/audio/jobs — живая кнопка вела бы к 404
    private string? _gatewayVersion;

    // Снятые тикеты: запоздавший «completed» шлюза не должен оживлять отменённую задачу.
    // Запись потребляется следующим опросом тикета; протухшие (старше часа) выметаются при
    // постановке отмены. Состояние — ПО ТИКЕТУ, не по экземпляру адаптера: песня и озвучка
    // в полёте не смешиваются
    private readonly ConcurrentDictionary<string, DateTime> _cancelled = new(StringComparer.Ordinal);
    private static readonly TimeSpan CancelMemoryTtl = TimeSpan.FromHours(1);

    public bool Available
    {
        get
        {
            if (!IsGatewayMode()) return false;

            // Первый запрос после старта: при пустом кеше _alive=false — не знание, а умолчание
            // (проба лишь стартовала в фоне). Ответ по нему — ложное «шлюз лежит» (ложный 409,
            // ревью eb1ac391), поэтому коротко ждём первую пробу. Ждём ВНЕ lock: Remember внутри
            // пробы берёт тот же lock, и ожидание под ним затормозило бы саму пробу
            Task? firstProbe = null;
            lock (_probeGate)
            {
                if (_probedAt == DateTime.MinValue) firstProbe = StartProbe();
                else if (DateTime.UtcNow - _probedAt >= ProbeTtl) StartProbe();
            }

            if (firstProbe is not null)
            {
                try
                {
                    firstProbe.Wait(FirstProbeWait);
                }
                catch (AggregateException)
                {
                    // Неожиданное исключение пробы — не вердикт: читаем кеш как обычно
                }
            }

            // Живости мало: шлюз v1 жив, но звук не умеет — кнопка не оживает
            lock (_probeGate) return _alive && AudioSupported;
        }
    }

    // Поставщик заведён (режим gateway), даже если шлюз сейчас лежит
    public bool Configured => IsGatewayMode();

    // Звук доступен только при подтверждённой поддержке v2: версия «2» из health
    // или секция audio в capabilities. До пробы версия неизвестна — поддержка не подтверждена
    private bool AudioSupported =>
        _gatewayVersion == MediaGatewayProtocol.Version || _capabilities?.Audio is not null;

    private bool IsGatewayMode() => settings.Read().IsGateway;

    // Для тестов: фоновая проба живости (null — проба не идёт)
    internal Task? Probing
    {
        get { lock (_probeGate) return _probing; }
    }

    // Не блокирует никогда: отдаёт последний известный ответ, устаревший освежает в фоне.
    // Возвращает задачу пробы, чтобы Available мог коротко подождать первую после старта
    private Task StartProbe()
    {
        lock (_probeGate) return _probing ??= ProbeAsync();
    }

    private async Task ProbeAsync()
    {
        await Task.Yield();
        try
        {
            var health = await gateway.GetHealthAsync(CancellationToken.None);
            // Возможности тянем следом: секция audio нужна для подтверждения поддержки v2,
            // а проба живости — фоновая
            try
            {
                _capabilities = await gateway.GetCapabilitiesAsync(CancellationToken.None);
            }
            catch (MediaGatewayException)
            {
                // Живость есть, возможности не прочитались — поддержка останется прежней или неизвестной
            }
            // Версию помним по успешному health: от неё зависит доступность звука
            lock (_probeGate) _gatewayVersion = health.Version;
            Remember(alive: true);
        }
        catch (MediaGatewayException)
        {
            Remember(alive: false);
        }
        catch (OperationCanceledException)
        {
            // Отмена — выключение или отмена цепочки пробы: живость не меняем, но кеш
            // пробы освежаем: после пробы вердикт известен, следующий Available не ждёт
            // новую пробу занов (ревью 2a1178ab: до правки _probedAt оставался
            // DateTime.MinValue — каждый вызов Available заводил новую пробу и ждал
            // FirstProbeWait)
            lock (_probeGate) _probedAt = DateTime.UtcNow;
        }
        catch (Exception ex)
        {
            // Необработанное исключение пробы: клиент оборачивает в MediaGatewayException
            // только HttpRequestException и OperationCanceledException вокруг send() —
            // любой другой тип (например, IOException от шлюза) доходит сюда как есть.
            // Вердикт — «шлюз лежит»: кеш обновляем на любом исходе (ревью 2a1178ab)
            log?.LogWarning("Проба живости медиа-шлюза упала необработанным исключением: {Error}", ex.Message);
            Remember(alive: false);
        }
        finally
        {
            lock (_probeGate) _probing = null;
        }
    }

    // Любой успешный ответ шлюза — свежее знание о живости
    private void Remember(bool alive)
    {
        lock (_probeGate)
        {
            _alive = alive;
            _probedAt = DateTime.UtcNow;
        }
    }

    // Длина очереди шлюза (с чужими прогонами); null — шлюз недоступен
    public async Task<int?> QueueLengthAsync(CancellationToken ct)
    {
        try
        {
            var snapshot = await gateway.GetQueueAsync(ct);
            Remember(alive: true);
            return snapshot.QueueLength;
        }
        catch (MediaGatewayException)
        {
            Remember(alive: false);
            return null;
        }
    }

    // Таблицы ETA звука у шлюза нет (секция audio capabilities — только операции и движки):
    // оценка до постановки недоступна, ETA приходит в опросе задачи
    public int? EtaSeconds(LocalAudioRequest request) => null;

    public async Task<LocalAudioSubmitted> SubmitAsync(LocalAudioRequest request, CancellationToken ct)
    {
        if (!IsGatewayMode())
            return LocalAudioSubmitted.Fail($"Поставщик звука не в режиме шлюза (режим «{settings.Read().Mode}»)."
                + " Выберите другого поставщика или переключите режим на «gateway».");

        // Шлюз v1 (окно перехода ADR-044 §9) звук не умеет: ручки /v1/audio/jobs у него
        // нет — ответ был бы 404. Отказ до постановки. До пробы версия неизвестна:
        // Available при этом false (кнопка не жива), постановка уходит шлюзу как раньше
        if (!AudioSupported && _gatewayVersion is not null)
            return LocalAudioSubmitted.Fail("Медиа-шлюз не поддерживает звук (протокол v1).");

        // Белый список v2 (MediaGatewayAudioOps): клон и смена голоса (VoiceTrain, VoiceConvert)
        // и входы вне протокола (Reference — образец голоса, Clips — записи обучения,
        // VoiceModel/VoiceIndex — RVC; биометрия и смена голоса ждут решения) отклоняются
        // САИМ: в сеть не ходим, тело заявки эти входы не несёт (MediaGatewayAudioSubmitRequest)
        if (WireOp(request.Op) is not { } op
            || request.Reference is not null
            || request.Clips is { Count: > 0 }
            || request.VoiceModel is not null
            || request.VoiceIndex is not null)
            return LocalAudioSubmitted.Fail("Операция недоступна через шлюз медиа");

        // Ключи-ссылки на входы в Args шлюз не принимает (MediaGatewayAudioOps.ArgsByOp):
        // чистим так же, как локальный адаптер (LocalAudioMediaAdapter.Args)
        var args = request.Args?.DeepClone().AsObject() ?? new JsonObject();
        foreach (var key in new[] { "audio", "reference", "audios", "voice_model", "voice_index", "video" })
            args.Remove(key);

        var body = new MediaGatewayAudioSubmitRequest(op, request.Prompt, args, request.Audio, request.Video);
        try
        {
            var submitted = await gateway.SubmitAudioAsync(body, ct);
            Remember(alive: true);
            // Журнал прогон пишет сам шлюз (Origin выставляет шлюз, не клиент): площадка
            // получает только id задачи шлюза — тикет опроса и отмены
            return new LocalAudioSubmitted(submitted.Id, null, null, null);
        }
        catch (MediaGatewayException ex)
        {
            log?.LogWarning("Шлюз не принял аудио-задачу: {Error}", ex.Message);
            // Занятая очередь, лимит частоты и недоступный шлюз — «попробуйте позже», не ошибка запроса
            return LocalAudioSubmitted.Fail(ex.Message + " Попробуйте позже или выберите другого поставщика.",
                busy: ex.Kind is MediaGatewayFailure.Busy or MediaGatewayFailure.RateLimited
                    or MediaGatewayFailure.Unavailable);
        }
    }

    public async Task<LocalAudioPoll> PollAsync(string ticket, CancellationToken ct)
    {
        // Отменённый тикет: запоздавший «completed» шлюза не оживляет отменённую задачу
        if (_cancelled.TryRemove(ticket, out _))
            return Failed("Задача отменена.");

        try
        {
            var status = await gateway.PollAudioAsync(ticket, ct);
            Remember(alive: true);
            return status.State switch
            {
                MediaGatewayProtocol.StateCompleted => await CompletedAsync(ticket, ct),
                MediaGatewayProtocol.StateFailed => Failed(status.Error ?? "Шлюз завершил задачу ошибкой."),
                MediaGatewayProtocol.StateRunning =>
                    new LocalAudioPoll(LocalAudioState.Running, status.QueuePosition, [], null),
                MediaGatewayProtocol.StateQueued =>
                    new LocalAudioPoll(LocalAudioState.Queued, status.QueuePosition, [], null),
                // Незнакомое состояние — протокол v2 закрыт (queued/running/completed/failed):
                // это сбой контракта, задача провалена с текстом, не «жива и подождёт»
                _ => Failed($"Шлюз вернул неожиданное состояние «{status.State}»."),
            };
        }
        catch (MediaGatewayException ex)
        {
            // Задача пропала с шлюза (снята на шлюзе или шлюз перезапустился) — для площадки
            // это отмена: дальше опрашивать нечего
            if (ex.Kind == MediaGatewayFailure.NotFound)
                return Failed("Задача пропала с шлюза (отменена или снята).");
            // Ключ отозван — задача всё равно не продолжится
            if (ex.Kind == MediaGatewayFailure.Unauthorized)
                return Failed("Ключ отозван или неверен.");
            // Недоверенный ответ (битый JSON, мусор): задачу не вернуть —
            // отказ с текстом, исключение наружу не выходит
            if (ex.Kind is MediaGatewayFailure.InvalidResponse or MediaGatewayFailure.Rejected)
                return Failed(ex.Message);
            // Временный сбой опроса (сеть, таймаут, 429): задача жива, панель повторит
            return new LocalAudioPoll(LocalAudioState.Running, null, [], null, ex.Message);
        }
    }

    // Завершённая задача: файлы едут отдельной ручкой результата (у звука их несколько).
    // Role НЕДОВЕРЕННЫЙ: только из известного набора, чужая роль — файл отбрасывается
    // с записью в журнал; если не остался ни одного файла — отказ с текстом
    private async Task<LocalAudioPoll> CompletedAsync(string ticket, CancellationToken ct)
    {
        var result = await gateway.GetAudioResultAsync(ticket, ct);
        var files = new List<LocalAudioFile>();
        foreach (var file in result.Files)
        {
            var role = TrustedRole(file.Role);
            if (role is null)
            {
                log?.LogWarning("Шлюз вернул аудио-файл с неизвестной ролью «{Role}» — файл отброшен",
                    file.Role ?? "null");
                continue;
            }
            files.Add(new LocalAudioFile(role, file.Bytes, file.ContentType, ExtensionOf(file)));
        }
        return files.Count == 0
            ? Failed("Шлюз не вернул файлов результата.")
            : new LocalAudioPoll(LocalAudioState.Completed, null, files, null);
    }

    // Роль файла из ответа — недоверенная: принимается только из известного набора
    // (LocalAudioRoles); stem:* — с непустым именем. null в протоколе означает main
    // (MediaGatewayResultFile.Role). Чужая роль (пути, мусор) — null: файл отбрасывается
    private static string? TrustedRole(string? role) => role switch
    {
        null or "" => LocalAudioRoles.Main,
        LocalAudioRoles.Main or LocalAudioRoles.Score or LocalAudioRoles.Subtitles
            or LocalAudioRoles.Lyrics or LocalAudioRoles.Text or LocalAudioRoles.Midi
            or LocalAudioRoles.Model or LocalAudioRoles.Index => role,
        _ when role.Length > LocalAudioRoles.StemPrefix.Length
            && role.StartsWith(LocalAudioRoles.StemPrefix, StringComparison.Ordinal) => role,
        _ => null,
    };

    // Расширение с точкой: текстовые роли (.srt, .lrc, .abc, .txt) различаются только по
    // роли — у них один contentType text/plain (LocalMediaService.ContentTypeOf); остальное
    // (звук, midi) — по contentType
    private static string ExtensionOf(MediaGatewayResultFile file)
    {
        switch (file.Role)
        {
            case LocalAudioRoles.Subtitles: return ".srt";
            case LocalAudioRoles.Lyrics: return ".lrc";
            case LocalAudioRoles.Score: return ".abc";
            case LocalAudioRoles.Text: return ".txt";
            case LocalAudioRoles.Midi: return ".mid";
            case LocalAudioRoles.Model: return ".pth";
            case LocalAudioRoles.Index: return ".index";
        }
        return file.ContentType switch
        {
            "audio/mpeg" => ".mp3",
            "audio/wav" => ".wav",
            "audio/flac" => ".flac",
            "audio/ogg" => ".ogg",
            "audio/midi" => ".mid",
            "text/plain" => ".txt",
            _ => ".bin",
        };
    }

    // Снять задачу с шлюза (отмена идемпотентна). Тикет запоминается снятым: запоздавший
    // ответ шлюза не должен оживить задачу как «готовую». false — задачи нет или отказ
    public async Task<bool> CancelAsync(string ticket, CancellationToken ct)
    {
        try
        {
            await gateway.CancelAudioAsync(ticket, ct);
            // Протухшие записи выметаем, затем кладём текущую тикет
            foreach (var stale in _cancelled)
                if (DateTime.UtcNow - stale.Value > CancelMemoryTtl)
                    _cancelled.TryRemove(stale.Key, out _);
            _cancelled[ticket] = DateTime.UtcNow;
            return true;
        }
        catch (MediaGatewayException ex)
        {
            log?.LogWarning("Не удалось снять аудио-задачу {Ticket} на шлюзе: {Error}", ticket, ex.Message);
            return false;
        }
    }

    // Имя операции в wire-формате протокола (MediaGatewayAudioOps); null — операция вне v2
    // (VoiceTrain, VoiceConvert): отказ до постановки, в сеть не ходим
    private static string? WireOp(LocalAudioOp op) => op switch
    {
        LocalAudioOp.Speech => MediaGatewayAudioOps.Speech,
        LocalAudioOp.MusicGenerate => MediaGatewayAudioOps.MusicGenerate,
        LocalAudioOp.MusicEdit => MediaGatewayAudioOps.MusicEdit,
        LocalAudioOp.Separate => MediaGatewayAudioOps.Separate,
        LocalAudioOp.Transcribe => MediaGatewayAudioOps.Transcribe,
        LocalAudioOp.Enhance => MediaGatewayAudioOps.Enhance,
        LocalAudioOp.ToMidi => MediaGatewayAudioOps.ToMidi,
        LocalAudioOp.Sfx => MediaGatewayAudioOps.Sfx,
        LocalAudioOp.VideoToAudio => MediaGatewayAudioOps.VideoToAudio,
        _ => null,
    };

    private static LocalAudioPoll Failed(string error) =>
        new(LocalAudioState.Failed, null, [], error);
}