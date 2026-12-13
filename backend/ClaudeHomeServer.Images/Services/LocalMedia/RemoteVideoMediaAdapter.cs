using System.Collections.Concurrent;
using ClaudeHomeServer.Services.Media;

namespace ClaudeHomeServer.Services.Images.LocalMedia;

// Адаптер шва ILocalVideoMedia через медиа-шлюз v2 (М4, ADR-044 §9): площадка-клиент не держит
// GPU — сцену снимает наш боевой инстанс. Тот же байтовый шов, что у LocalVideoMediaAdapter:
// входы — байты кадров, выход — байты ролика; Ticket — id задачи ШЛЮЗА (не prompt_id ComfyUI:
// соответствие знает только шлюз). Результат видео едет в ответе опроса ОДНИМ ответом
// (отдельной ручки результата у видео нет).
//
// Available/Configured — по режиму поставщика (data/local-media-provider.json) и живости
// шлюза; видео дополнительно требует поддержки v2 (версия из health или секция video
// capabilities): опрос кешируется на 30 с и обновляется в фоне, как у RemoteImageMediaAdapter.
// Апскейл и улучшение видео через шлюз — вне версии: методы не переопределены, умолчания
// шва дают честный отказ.
//
// Ответ шлюза НЕДОВЕРЕННЫЙ: битый JSON, лишние файлы, результат выше потолка, неизвестное
// состояние — отказ задачи с текстом, не исключение наружу. HasSound/Width/Height берутся
// из ответа, но не доверяются для путей: наружу идут только байты файла.
public sealed class RemoteVideoMediaAdapter(
    MediaGatewayClient gateway,
    LocalMediaProviderSettingsStore settings,
    ILogger<RemoteVideoMediaAdapter>? log = null) : ILocalVideoMedia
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

    // Таблица ETA шлюза: снимок capabilities (секция video), обновляется вместе с пробой живости
    private MediaGatewayCapabilitiesResponse? _capabilities;

    // Версия протокола шлюза из последнего успешного health; null — ещё не читали.
    // Видео шлюз умеет только по v2: у шлюза v1 в окне перехода (ADR-044 §9) нет ни секции
    // video в capabilities, ни ручки /v1/video/jobs — живая кнопка вела бы к 404
    private string? _gatewayVersion;

    // Снятые тикеты: запоздавший «completed» шлюза не должен оживлять отменённую задачу.
    // Запись потребляется следующим опросом тикета; протухшие (старше часа) выметаются при
    // постановке отмены. Состояние — ПО ТИКЕТУ, не по экземпляру адаптера: две сцены в полёте
    // не смешиваются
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

            // Живости мало: шлюз v1 жив, но видео не умеет — кнопка съёмки не оживает
            lock (_probeGate) return _alive && VideoSupported;
        }
    }

    // Поставщик заведён (режим gateway), даже если шлюз сейчас лежит
    public bool Configured => IsGatewayMode();

    // Видео доступно только при подтверждённой поддержке v2: версия «2» из health
    // или секция video в capabilities. До пробы версия неизвестна — поддержка не подтверждена
    private bool VideoSupported =>
        _gatewayVersion == MediaGatewayProtocol.Version || _capabilities?.Video is not null;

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
            // Возможности тянем следом: таблица ETA видео нужна синхронно (EtaSeconds),
            // а проба живости — фоновая
            try
            {
                _capabilities = await gateway.GetCapabilitiesAsync(CancellationToken.None);
            }
            catch (MediaGatewayException)
            {
                // Живость есть, возможности не прочитались — ETA останется прежней или null
            }
            // Версию помним по успешному health: от неё зависит доступность видео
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

    // Оценка времени съёмки — из таблицы ETA шлюза (секция video capabilities):
    // (модель, длительность, размер). Не замерено — null
    public int? EtaSeconds(LocalVideoRequest request)
    {
        var eta = _capabilities?.Video?.Eta;
        if (eta is null) return null;
        var model = string.IsNullOrWhiteSpace(request.Model)
            ? LocalVideoModels.MiniMaxH3
            : request.Model.Trim();
        foreach (var entry in eta)
            if (string.Equals(entry.Model, model, StringComparison.OrdinalIgnoreCase)
                && entry.Seconds == request.Seconds && entry.Size == request.Size)
                return entry.EtaSeconds;
        return null;
    }

    public async Task<LocalVideoSubmitted> SubmitAsync(LocalVideoRequest request, CancellationToken ct)
    {
        if (!IsGatewayMode())
            return LocalVideoSubmitted.Fail($"Поставщик видео не в режиме шлюза (режим «{settings.Read().Mode}»)."
                + " Выберите другого поставщика или переключите режим на «gateway».");

        // Шлюз v1 (окно перехода ADR-044 §9) видео не умеет: ручки /v1/video/jobs у него
        // нет — ответ был бы 404 «задача не найдена… попробуйте позже». Отказ до постановки.
        // До пробы версия неизвестна: Available при этом false (кнопка не жива),
        // постановка уходит шлюзу как раньше
        if (!VideoSupported && _gatewayVersion is not null)
            return LocalVideoSubmitted.Fail("Медиа-шлюз не поддерживает видео (протокол v1).");

        // Поле fast вне протокола v2 (тело заявки его не несёт): true — «быстрый режим»,
        // которого шлюз не умеет; false/null — обычный режим, шлюзу поле не нужно
        if (request.Fast is true)
            return LocalVideoSubmitted.Fail("Этот режим съёмки медиа-шлюз не поддерживает.");

        var body = new MediaGatewayVideoSubmitRequest(
            request.Prompt,
            request.FirstFrame,
            request.LastFrame,
            request.Seconds,
            request.Size,
            request.Model,
            request.Seed,
            Sound: null);

        try
        {
            var submitted = await gateway.SubmitVideoAsync(body, ct);
            Remember(alive: true);
            // Журнал прогон пишет сам шлюз (Origin выставляет шлюз, не клиент): площадка
            // получает только id задачи шлюза — тикет опроса и отмены
            return new LocalVideoSubmitted(submitted.Id, null, null, null);
        }
        catch (MediaGatewayException ex)
        {
            log?.LogWarning("Шлюз не принял видео-задачу: {Error}", ex.Message);
            // Занятая очередь, лимит частоты и недоступный шлюз — «попробуйте позже», не ошибка запроса
            return LocalVideoSubmitted.Fail(ex.Message + " Попробуйте позже или выберите другого поставщика.",
                busy: ex.Kind is MediaGatewayFailure.Busy or MediaGatewayFailure.RateLimited
                    or MediaGatewayFailure.Unavailable);
        }
    }

    public async Task<LocalVideoPoll> PollAsync(string ticket, CancellationToken ct)
    {
        // Отменённый тикет: запоздавший «completed» шлюза не оживляет отменённую задачу
        if (_cancelled.TryRemove(ticket, out _))
            return Failed("Задача отменена.");

        try
        {
            var status = await gateway.PollVideoAsync(ticket, ct);
            Remember(alive: true);
            return status.State switch
            {
                MediaGatewayProtocol.StateCompleted => Completed(status),
                MediaGatewayProtocol.StateFailed => Failed(status.Error ?? "Шлюз завершил задачу ошибкой."),
                MediaGatewayProtocol.StateRunning =>
                    new LocalVideoPoll(LocalVideoState.Running, status.QueuePosition, null, null, null,
                        status.Percent),
                MediaGatewayProtocol.StateQueued =>
                    new LocalVideoPoll(LocalVideoState.Queued, status.QueuePosition, null, null),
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
            // Недоверенный ответ (битый JSON, мусор, результат выше потолка): задачу не вернуть —
            // отказ с текстом, исключение наружу не выходит
            if (ex.Kind is MediaGatewayFailure.InvalidResponse or MediaGatewayFailure.Rejected)
                return Failed(ex.Message);
            // Временный сбой опроса (сеть, таймаут, 429): задача жива, панель повторит
            return new LocalVideoPoll(LocalVideoState.Running, null, null, null, ex.Message);
        }
    }

    // Завершённая задача: ролик едет в ответе опроса. Файл должен быть РОВНО ОДИН:
    // лишних файлов у видео по контракту нет — отказ с текстом, не угадайка
    private static LocalVideoPoll Completed(MediaGatewayVideoJobStatusResponse status)
    {
        var files = status.Files;
        if (files is null || files.Count == 0)
            return Failed("Шлюз не вернул ролик.");
        if (files.Count > 1)
            return Failed($"Шлюз вернул {files.Count} файлов вместо одного ролика.");
        var file = files[0];
        return new LocalVideoPoll(LocalVideoState.Completed, null,
            new LocalVideoFile(file.Bytes, file.ContentType, ".mp4",
                file.HasSound ?? false, file.Width, file.Height), null);
    }

    // Снять задачу с шлюза (отмена идемпотентна). Тикет запоминается снятым: запоздавший
    // ответ шлюза не должен оживить задачу как «готовую». false — задачи нет или отказ
    public async Task<bool> CancelAsync(string ticket, CancellationToken ct)
    {
        try
        {
            await gateway.CancelVideoAsync(ticket, ct);
            // Протухшие записи выметаем, затем кладём текущую тикет
            foreach (var stale in _cancelled)
                if (DateTime.UtcNow - stale.Value > CancelMemoryTtl)
                    _cancelled.TryRemove(stale.Key, out _);
            _cancelled[ticket] = DateTime.UtcNow;
            return true;
        }
        catch (MediaGatewayException ex)
        {
            log?.LogWarning("Не удалось снять видео-задачу {Ticket} на шлюзе: {Error}", ticket, ex.Message);
            return false;
        }
    }

    private static LocalVideoPoll Failed(string error) =>
        new(LocalVideoState.Failed, null, null, error);
}