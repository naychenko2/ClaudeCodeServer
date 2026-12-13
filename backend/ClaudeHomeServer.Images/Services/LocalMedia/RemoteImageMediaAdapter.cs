using ClaudeHomeServer.Services.ImageEditor;
using ClaudeHomeServer.Services.Media;

namespace ClaudeHomeServer.Services.Images.LocalMedia;

// Адаптер шва ILocalImageMedia через медиа-шлюз (ADR-044): площадка-клиент не держит GPU —
// картинки рисует наш боевой инстанс. Тот же байтовый шов, что у LocalImageMediaAdapter:
// входы — байты холста и образцов, выход — байты вариантов; Ticket — id задачи ШЛЮЗА
// (не prompt_id ComfyUI: соответствие знает только шлюз).
//
// Available/Configured — по режиму поставщика (data/local-media-provider.json) и живости
// шлюза: опрос кешируется на 30 с и обновляется в фоне, как у локального адаптера. Исключение —
// первый вызов при пустом кеше: он коротко ждёт пробу (см. FirstProbeWait), иначе первая же
// котировка после рестарта отдавала ложный 409 «шлюз лежит» (ревью eb1ac391).
// FacePose/DetectFaces — «не поддерживается» (вне v1): реализация по умолчанию из шва.
public sealed class RemoteImageMediaAdapter(
    MediaGatewayClient gateway,
    LocalMediaProviderSettingsStore settings,
    ComfyPromptLedger? ledger = null,
    ILogger<RemoteImageMediaAdapter>? log = null) : ILocalImageMedia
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

    // Таблица ETA шлюза: снимок capabilities, обновляется вместе с пробой живости
    private MediaGatewayCapabilitiesResponse? _capabilities;

    public bool Available
    {
        get
        {
            if (!IsGatewayMode()) return false;

            // Первый запрос после старта: при пустом кеше _alive=false — не знание, а умолчание
            // (проба лишь стартовала в фоне). Ответ по нему — ложное «шлюз лежит» на первой же
            // котировке после рестарта (ложный 409, ревью eb1ac391), поэтому коротко ждём
            // первую пробу. Ждём ВНЕ lock: Remember внутри пробы берёт тот же lock, и ожидание
            // под ним затормозило бы саму пробу до конца ожидания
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
                    // Неожиданное исключение пробы — не вердикт: читаем кеш как обычно,
                    // его обновит следующая фоновая проба
                }
            }

            lock (_probeGate) return _alive;
        }
    }

    // Поставщик заведён (режим gateway), даже если шлюз сейчас лежит
    public bool Configured => IsGatewayMode();

    private bool IsGatewayMode() => settings.Read().IsGateway;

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
            await gateway.GetHealthAsync(CancellationToken.None);
            // Возможности тянем следом: таблица ETA нужна синхронно (EtaSeconds),
            // а проба живости — фоновая
            try
            {
                _capabilities = await gateway.GetCapabilitiesAsync(CancellationToken.None);
            }
            catch (MediaGatewayException)
            {
                // Живость есть, возможности не прочитались — ETA останется прежней или null
            }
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

    // Список LoRA через шлюз не ходит: протокол v1 его не несёт
    public Task<IReadOnlyList<string>?> ListLorasAsync(CancellationToken ct) => Task.FromResult<IReadOnlyList<string>?>(null);

    // Оценка времени — из таблицы ETA шлюза (снимок capabilities); не замерено — null
    public int? EtaSeconds(LocalImageOp op, int count, int images) => EtaSeconds(op, count, images, null);

    public int? EtaSeconds(LocalImageOp op, int count, int images, string? model)
    {
        var caps = _capabilities;
        if (caps is null) return null;
        var opName = OpName(op);
        foreach (var entry in caps.Eta)
            if (string.Equals(entry.Op, opName, StringComparison.Ordinal)
                && entry.Images == images && entry.Count == count
                && (model is null || string.Equals(entry.Model, model, StringComparison.Ordinal)))
                return entry.EtaSeconds;
        return null;
    }

    public async Task<LocalImageSubmitted> SubmitAsync(LocalImageRequest request, CancellationToken ct)
    {
        if (!IsGatewayMode())
            return LocalImageSubmitted.Fail($"Поставщик картинок не в режиме шлюза (режим «{settings.Read().Mode}»)."
                + " Выберите другого поставщика или переключите режим на «gateway».");

        // Поля вне протокола v1: шлюз их промолча проигнорировал бы — отказываем честно
        if (request.Lora is not null || request.Pad is not null || request.Crop is not null
            || request.Vgl is not null || request.VglChange is not null
            || request.KreaStyle is not null || request.StyleReference)
            return LocalImageSubmitted.Fail("Этот режим правки медиа-шлюз не поддерживает.");

        var body = new MediaGatewayJobSubmitRequest(
            OpName(request.Op),
            request.Prompt ?? "",
            request.Images ?? [],
            request.Aspect,
            request.Count,
            request.Seed,
            request.EraseMask,
            request.KeepMask,
            request.VeilMask,
            request.Width,
            request.Height,
            request.FaceReferences,
            request.Model,
            Kind: MediaGatewayProtocol.KindImageEditor);

        try
        {
            var submitted = await gateway.SubmitAsync(body, ct);
            Remember(alive: true);
            // Журнал площадки (К6): прогон пишется под id задачи ШЛЮЗА (не prompt_id ComfyUI —
            // его площадка не знает), владелец — свой пользователь площадки из request.Origin.
            // Исход придёт из опроса шлюза (PollAsync) — ComfyUI у площадки нет.
            ledger?.Register(submitted.Id, request.Origin, EtaSeconds(request.Op, request.Count, (request.Images?.Count ?? 0), request.Model),
                new LocalRunDetails(
                    request.Model ?? LocalImageModels.Quality, request.Prompt ?? "",
                    new LocalRunParams(Width: request.Width, Height: request.Height,
                        Count: request.Count, Seed: request.Seed)));
            return new LocalImageSubmitted(submitted.Id, null, null, null);
        }
        catch (MediaGatewayException ex)
        {
            log?.LogWarning("Шлюз не принял задачу редактора {Op}: {Error}", request.Op, ex.Message);
            // Занятая очередь, лимит частоты и недоступный шлюз — «попробуйте позже», не ошибка запроса
            return LocalImageSubmitted.Fail(ex.Message + " Попробуйте позже или выберите другого поставщика.",
                busy: ex.Kind is MediaGatewayFailure.Busy or MediaGatewayFailure.RateLimited
                    or MediaGatewayFailure.Unavailable);
        }
    }

    public async Task<LocalImagePoll> PollAsync(string ticket, CancellationToken ct)
    {
        try
        {
            var status = await gateway.PollAsync(ticket, ct);
            Remember(alive: true);
            if (status.State == MediaGatewayProtocol.StateCompleted)
            {
                var completed = await CompletedAsync(ticket, ct);
                // Терминальные для журнала: только Completed/Failed; «сбой выкачивания» (Running
                // с warning) задачу не завершает — журнал закроется при следующем опросе
                if (completed.State is LocalImageState.Completed or LocalImageState.Failed)
                    Finish(ticket, completed.State == LocalImageState.Completed ? "completed" : "failed", completed.Error);
                return completed;
            }
            if (status.State == MediaGatewayProtocol.StateFailed)
            {
                var failed = Failed(status.Error ?? "Шлюз завершил задачу ошибкой.");
                Finish(ticket, "failed", failed.Error);
                return failed;
            }
            if (status.State == MediaGatewayProtocol.StateRunning)
            {
                ledger?.MarkStarted(ticket);
                return new LocalImagePoll(LocalImageState.Running, status.QueuePosition, [], null);
            }
            if (status.State == MediaGatewayProtocol.StateQueued)
                return new LocalImagePoll(LocalImageState.Queued, status.QueuePosition, [], null);
            return new LocalImagePoll(LocalImageState.Queued, null, [], null,
                $"Шлюз вернул неожиданное состояние «{status.State}».");
        }
        catch (MediaGatewayException ex)
        {
            // Задача пропала с шлюза (снята на шлюзе или шлюз перезапустился) — для площадки
            // это отмена: журнал закрывается cancelled, дальше опрашивать нечего
            if (ex.Kind == MediaGatewayFailure.NotFound)
            {
                Finish(ticket, "cancelled", null);
                return Failed("Задача пропала с шлюза (отменена или снята).");
            }
            // Ключ отозван — задача всё равно не продолжится
            if (ex.Kind == MediaGatewayFailure.Unauthorized)
            {
                var unauthorized = Failed("Ключ отозван или неверен.");
                Finish(ticket, "failed", unauthorized.Error);
                return unauthorized;
            }
            // Лимит частоты: задача жива, но опрашивать раньше Retry-After нельзя — цикл опроса
            // ждёт этот срок (R-Р47: «очередь занята» при живом шлюзе из-за 60/мин)
            if (ex.Kind == MediaGatewayFailure.RateLimited)
                return new LocalImagePoll(LocalImageState.Running, null, [], null, ex.Message,
                    RetryAfterSeconds: ex.RetryAfterSeconds);
            // Временный сбой опроса: задача жива, панель повторит
            return new LocalImagePoll(LocalImageState.Running, null, [], null, ex.Message);
        }
    }

    // Завершённая задача: выкачиваем результат байтами
    private async Task<LocalImagePoll> CompletedAsync(string ticket, CancellationToken ct)
    {
        try
        {
            var result = await gateway.GetResultAsync(ticket, ct);
            var files = result.Files
                .Select(f => new LocalImageFile(f.Bytes, f.ContentType, f.Similarity))
                .ToList();
            return files.Count == 0
                ? Failed("Шлюз не вернул картинок.")
                : new LocalImagePoll(LocalImageState.Completed, null, files, null);
        }
        catch (MediaGatewayException ex)
        {
            // Результат не выкачал — задача жива, повторим опрос
            return new LocalImagePoll(LocalImageState.Running, null, [], null, ex.Message);
        }
    }

    // Снять задачу из ОЖИДАЮЩИХ; идущую шлюз так не снимает. false — задачи нет или отказ
    public async Task<bool> CancelAsync(string ticket, CancellationToken ct)
    {
        try
        {
            await gateway.CancelAsync(ticket, ct);
            // Задача снята — журнал площадки закрывается cancelled (повторный poll найдёт запись
            // уже в кольце реестра — Complete будет no-op, дублей не будет)
            Finish(ticket, "cancelled", null);
            return true;
        }
        catch (MediaGatewayException ex)
        {
            log?.LogWarning("Не удалось снять задачу {Ticket} на шлюзе: {Error}", ticket, ex.Message);
            return false;
        }
    }

    // Терминальное событие журнала площадки (К6): длительность — по часам площадки, от
    // постановки (реестр) до терминального события; повторный Complete — no-op (дедуп реестра)
    private void Finish(string ticket, string outcome, string? error)
    {
        if (ledger is null) return;
        var runSeconds = ledger.TryGet(ticket, out var record) && record is not null
            ? (int)(DateTimeOffset.UtcNow - record.EnqueuedAt).TotalSeconds
            : (int?)null;
        ledger.Complete(ticket, outcome, runSeconds, error);
    }

    // Строковые имена операций — wire-формат протокола
    private static string OpName(LocalImageOp op) => op switch
    {
        LocalImageOp.Generate => MediaGatewayProtocol.OpGenerate,
        LocalImageOp.Edit => MediaGatewayProtocol.OpEdit,
        LocalImageOp.FaceDetail => MediaGatewayProtocol.OpFaceDetail,
        _ => MediaGatewayProtocol.OpGenerate,
    };

    private static LocalImagePoll Failed(string error) => new(LocalImageState.Failed, null, [], error);
}