using System.Text;
using System.Text.Json;
using ClaudeHomeServer.Services.ImageEditor;
using ClaudeHomeServer.Services.Images.LocalMedia;
using ClaudeHomeServer.Services.Media;
using ClaudeHomeServer.Services.MediaGateway;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Options;

namespace ClaudeHomeServer.Controllers;

/// <summary>
/// Медиа-шлюз v1 (ADR-044): единственный наружный интерфейс локальных картинок для площадки.
/// Ручки под схемой ключа инсталляции MediaGatewayKey: пользовательский JWT их не открывает,
/// а ключ не открывает ни одной другой ручки (схемы нет ни в одной политике api/*).
///
/// Шлюз — не прокси перед ComfyUI: DTO несут ни графа, ни путей, ни prompt_id; исполнение
/// идёт через байтовый шов ILocalImageMedia, граф шлюз собирает у себя только из
/// ComfyWorkflows. Origin клиента не принимается — происхождение выставляет шлюз
/// (OwnerId = "gw:&lt;installId&gt;", Source = media-gateway). Чужой id задачи → 404, не 403.
///
/// Рубильник MediaGateway:Enabled=false — ручки отвечают 404 «как будто их нет»
/// (схема ключа при этом ничего не аутентифицирует, MediaGatewayKeyHandler).
/// </summary>
[ApiController]
[Route("api/media-gw/v1")]
[Authorize(AuthenticationSchemes = MediaGatewayKeyHandler.SchemeName)]
// Запас над потолком контракта: тело на границе MaxRequestBytes должно дойти до проверки
// контроллера и получить 413 с кодом body_too_large, а не отсечётся потолком сервера раньше
[RequestSizeLimit(MediaGatewayProtocol.MaxRequestBytes + 1024 * 1024)]
public class MediaGatewayController(
    IOptionsMonitor<MediaGatewayOptions> options,
    InstallationStore store,
    MediaGatewayJobRegistry registry,
    MediaGatewayRateLimiter rateLimiter,
    IServiceProvider services,
    ILogger<MediaGatewayController> logger) : ControllerBase
{
    // Шов: подсистема images отключаема — без неё сервис не зарегистрирован (GetService → null)
    private ILocalImageMedia? Media => services.GetService<ILocalImageMedia>();

    // Реестр прогонов вертикали Images (журнал истории): опционально, как Media — подсистема
    // images отключаема, без неё журнал не пишется (задачи шлюза живут только в registry)
    private ComfyPromptLedger? Ledger => services.GetService<ComfyPromptLedger>();

    private bool Enabled => options.CurrentValue.Enabled;

    // Белый список полей тела: всё, чего в контракте v1 нет (lora, путь, граф, ...), — 400.
    // Выводится из DTO, поэтому переименование поля само обновляет список.
    private static readonly HashSet<string> AllowedFields =
        [.. typeof(MediaGatewayJobSubmitRequest).GetProperties()
            .Select(p => char.ToLowerInvariant(p.Name[0]) + p.Name[1..])];

    // Потолок холста: шов сам Width/Height не ограничивает (CanvasFor берёт как есть),
    // поэтому шлюз бережёт ComfyUI: сторона — не больше 4096 пикселей, площадь — не больше
    // крупнейшего нативного холста графов шва (H3ImageCanvasMegapixels, 2048²).
    private const int MaxCanvasSide = 4096;
    private const long MaxCanvasArea = 2048L * 2048;

    // Опции десериализации тела: camelCase-поля JSON сопоставляются с PascalCase-свойствами DTO
    private static readonly JsonSerializerOptions BodyJsonOptions = new()
    {
        PropertyNameCaseInsensitive = true,
    };

    // GET /v1/health — живость стенда и версия протокола; ключ проверяется
    [HttpGet("health")]
    public IActionResult Health()
    {
        if (!Enabled) return NotFound();
        if (!TryRateLimit(out var limited)) return limited!;

        var status = Media is { Available: true }
            ? MediaGatewayProtocol.HealthOk
            : MediaGatewayProtocol.HealthUnavailable;
        return Ok(new MediaGatewayHealthResponse(status, MediaGatewayProtocol.Version));
    }

    // GET /v1/capabilities — модели картинок, операции и таблица замеров ETA
    [HttpGet("capabilities")]
    public IActionResult Capabilities()
    {
        if (!Enabled) return NotFound();
        if (!TryRateLimit(out var limited)) return limited!;

        return Ok(new MediaGatewayCapabilitiesResponse(
            MediaGatewayProtocol.Version, ModelIds, Ops, BuildEtaTable()));
    }

    // GET /v1/queue — обезличенный снимок очереди: чужие промпты, владельцы и файлы не попадают
    [HttpGet("queue")]
    public async Task<IActionResult> Queue(CancellationToken ct)
    {
        if (!Enabled) return NotFound();
        if (!TryRateLimit(out var limited)) return limited!;
        var installId = InstallId();
        if (installId is null) return UnauthorizedKey();
        var media = Media;

        // Живость стенда: Available шва кешируется — момент падения шлюз отмечает сам
        var alive = media is { Available: true };
        var downSince = registry.TrackDown(alive);

        int? queueLength = media is null ? null : await media.QueueLengthAsync(ct);

        // Позиции ТОЛЬКО своих задач: состояние своих задач обновляется опросом шва
        var positions = new List<int>();
        if (media is not null)
        {
            foreach (var job in registry.OwnActive(installId))
            {
                if (job.Ticket is not { } ticket) continue;
                var poll = await media.PollAsync(ticket, ct);
                TrackState(job, poll);
                if (poll.QueuePosition is int position) positions.Add(position);
            }
        }

        return Ok(new MediaGatewayQueueSnapshot(queueLength, alive, downSince, positions));
    }

    // POST /v1/jobs — постановка задачи. Тело — зеркало LocalImageRequest БЕЗ Lora, путей,
    // графа и Origin: происхождение выставляет шлюз, Origin клиента не принимается.
    [HttpPost("jobs")]
    public async Task<IActionResult> SubmitJob(CancellationToken ct)
    {
        if (!Enabled) return NotFound();
        if (!TryRateLimit(out var limited)) return limited!;
        var installId = InstallId();
        if (installId is null) return UnauthorizedKey();

        // Потолок тела: сначала заголовок (дёшево), затем фактические байты (chunked без заголовка)
        if (Request.ContentLength is > MediaGatewayProtocol.MaxRequestBytes) return BodyTooLarge();
        var body = await ReadBodyCappedAsync(ct);
        if (body is null) return BodyTooLarge();

        JsonDocument doc;
        try
        {
            doc = JsonDocument.Parse(body);
        }
        catch (JsonException)
        {
            return InvalidRequest("Тело запроса — не корректный JSON");
        }

        using (doc)
        {
            if (doc.RootElement.ValueKind != JsonValueKind.Object)
                return InvalidRequest("Тело запроса — JSON-объект");

            // Поля вне контракта v1 (lora, путь, граф, ...) — отказ, а не умолчание
            foreach (var prop in doc.RootElement.EnumerateObject())
            {
                if (!AllowedFields.Contains(prop.Name))
                    return InvalidRequest($"Поле «{prop.Name}» не входит в контракт шлюза v1");
            }

            MediaGatewayJobSubmitRequest? req;
            try
            {
                req = doc.RootElement.Deserialize<MediaGatewayJobSubmitRequest>(BodyJsonOptions);
            }
            catch (JsonException)
            {
                return InvalidRequest("Поля тела запроса имеют неверный тип");
            }

            if (req is null) return InvalidRequest("Пустое тело запроса");

            var validation = Validate(req, out var op);
            if (validation is not null) return InvalidRequest(validation);

            // Тип модели по ключу (§Д2): разрешённые типы — в лимитах инсталляции. Проверка
            // до очереди и шва: отказ ключа не занимает слот и не доходит до ComfyUI
            var typeError = CheckMediaType(installId, req.MediaType);
            if (typeError is not null) return typeError;

            return await SubmitValidatedAsync(installId, req, op, ct);
        }
    }

    // GET /v1/jobs/{id} — опрос: состояние, позиция, ETA и ошибка. Чужой id → 404.
    [HttpGet("jobs/{id}")]
    public async Task<IActionResult> GetJob(string id, CancellationToken ct)
    {
        if (!Enabled) return NotFound();
        if (!TryRateLimit(out var limited)) return limited!;
        var installId = InstallId();
        if (installId is null) return UnauthorizedKey();
        var media = Media;
        if (media is null) return MediaUnavailable();

        var job = registry.Find(id, installId);
        if (job is null || job.Ticket is not { } ticket) return JobNotFound();

        var poll = await media.PollAsync(ticket, ct);
        TrackState(job, poll);
        return Ok(new MediaGatewayJobStatusResponse(
            job.Id, StateString(poll.State), poll.QueuePosition, job.EtaSeconds, poll.Error));
    }

    // GET /v1/jobs/{id}/result — результат байтами (контракт: все варианты одним ответом)
    [HttpGet("jobs/{id}/result")]
    public async Task<IActionResult> GetResult(string id, CancellationToken ct)
    {
        if (!Enabled) return NotFound();
        if (!TryRateLimit(out var limited)) return limited!;
        var installId = InstallId();
        if (installId is null) return UnauthorizedKey();
        var media = Media;
        if (media is null) return MediaUnavailable();

        var job = registry.Find(id, installId);
        if (job is null || job.Ticket is not { } ticket) return JobNotFound();

        var poll = await media.PollAsync(ticket, ct);
        TrackState(job, poll);
        if (poll.State != LocalImageState.Completed)
        {
            // Не 404: задача своя и жива, просто ещё не готова — «попробуй позже»
            return StatusCode(StatusCodes.Status409Conflict, new MediaGatewayErrorResponse(
                MediaGatewayErrorCodes.Busy, "Задача ещё не завершена"));
        }

        var files = poll.Files
            .Select(f => new MediaGatewayResultFile(f.ContentType, f.Bytes, f.Similarity))
            .ToList();
        return Ok(new MediaGatewayJobResultResponse(job.Id, files));
    }

    // DELETE /v1/jobs/{id} — снять только СВОЮ задачу из ОЖИДАЮЩИХ; идущую не прерываем
    // (interrupt бьёт по любому текущему прогону, в том числе чужому — ADR-044 §3)
    [HttpDelete("jobs/{id}")]
    public async Task<IActionResult> DeleteJob(string id, CancellationToken ct)
    {
        if (!Enabled) return NotFound();
        if (!TryRateLimit(out var limited)) return limited!;
        var installId = InstallId();
        if (installId is null) return UnauthorizedKey();
        var media = Media;
        if (media is null) return MediaUnavailable();

        var job = registry.Find(id, installId);
        if (job is null || job.Ticket is not { } ticket) return JobNotFound();

        var poll = await media.PollAsync(ticket, ct);
        TrackState(job, poll);

        if (poll.State is LocalImageState.Completed or LocalImageState.Failed)
        {
            // Снимать нечего — задача завершена; слот инсталляции освобождаем
            registry.Remove(job.Id, installId);
            return NoContent();
        }

        if (poll.State == LocalImageState.Running)
        {
            return StatusCode(StatusCodes.Status409Conflict, new MediaGatewayErrorResponse(
                MediaGatewayErrorCodes.Busy, "Задача уже выполняется — её нельзя снять с очереди"));
        }

        // Queued: снимаем из ожидающих; если шов вернул false — задача успела запуститься
        var cancelled = await media.CancelAsync(ticket, ct);
        if (!cancelled)
        {
            return StatusCode(StatusCodes.Status409Conflict, new MediaGatewayErrorResponse(
                MediaGatewayErrorCodes.Busy, "Задача уже началась — её нельзя снять с очереди"));
        }

        registry.Remove(job.Id, installId);
        // Снятие из очереди — исход cancelled в журнале по ticket шва (одна запись на прогон;
        // дедуп даёт ledger: повторный Complete на записи, уже ушедшей в кольцо, — no-op)
        Ledger?.Complete(ticket, "cancelled", RunSecondsOf(Ledger, ticket), null);
        return NoContent();
    }

    // ── Постановка ──────────────────────────────────────────────────────────────

    private async Task<IActionResult> SubmitValidatedAsync(
        string installId, MediaGatewayJobSubmitRequest req, LocalImageOp op, CancellationToken ct)
    {
        var media = Media;
        if (media is null) return MediaUnavailable();

        // Потолок очереди инсталляции: сначала обновляем состояния своих задач опросом шва,
        // иначе завершившаяся, но не опрошенная задача держала бы слот вечно
        foreach (var own in registry.OwnActive(installId))
        {
            if (own.Ticket is not { } ownTicket) continue;
            var poll = await media.PollAsync(ownTicket, ct);
            TrackState(own, poll);
        }

        // Per-key потолок очереди (§Д2): предел активных задач ключа — в его лимитах,
        // применяется сразу после PUT (запись читается на каждой постановке)
        var installation = store.Find(installId);
        if (installation is null) return UnauthorizedKey();
        var maxActive = installation.Limits.MaxConcurrentRequests;
        if (registry.ActiveCount(installId) >= maxActive)
        {
            return Busy($"Очередь этой инсталляции занята: не более {maxActive} задач. Попробуйте позже");
        }

        var job = registry.Add(installId, req.Op, req.Model, req.Kind,
            media.EtaSeconds(op, req.Count, (req.Images ?? []).Count, req.Model));

        // Origin выставляет шлюз: клиенту Origin не доверяем (в контракте его нет вовсе).
        // Пачка вариантов — тяжёлый прогон (Heavy — метка статистики, не ограничение шлюза)
        var origin = new LocalJobOrigin(
            OwnerId: "gw:" + installId,
            SessionId: null,
            Kind: req.Kind,
            Op: req.Op,
            Heavy: req.Count > 1,
            Source: LocalJobOrigin.SourceMediaGateway,
            SourceJobId: job.Id);

        var request = new LocalImageRequest(
            op, req.Prompt, req.Images ?? [], req.Aspect, req.Count,
            Seed: req.Seed, EraseMask: req.EraseMask, KeepMask: req.KeepMask, VeilMask: req.VeilMask,
            Width: req.Width, Height: req.Height, FaceReferences: req.FaceReferences,
            Model: req.Model, Origin: origin);

        LocalImageSubmitted submitted;
        try
        {
            submitted = await media.SubmitAsync(request, ct);
        }
        catch (Exception ex)
        {
            // Слот занят только задачей с ticket: постановка упала — запись снимаем, иначе
            // Queued-запись без ticket не обновляется опросом (OwnActive её отдаёт, но цикл
            // выше пропускает задачи без ticket) и съедает слот инсталляции навсегда (R-К3 M2)
            registry.Remove(job.Id, installId);
            if (ex is OperationCanceledException && ct.IsCancellationRequested) throw; // обрыв клиента: ответа не будет — отмена не проглатываем
            logger.LogWarning(ex, "Шлюз: инсталляция {Install}, операция {Op}, модель {Model} — ошибка постановки задачи {Job}",
                installId, req.Op, req.Model ?? "qwen", job.Id);
            return SubmitFailed();
        }
        if (submitted.Ticket is not { } ticket)
        {
            registry.Remove(job.Id, installId);
            // Журнал без промпта (ADR-044 §5): инсталляция, операция, модель, исход
            logger.LogInformation("Шлюз: инсталляция {Install}, операция {Op}, модель {Model} — отказ: {Error}",
                installId, req.Op, req.Model ?? "qwen", submitted.Error);
            return submitted.Busy
                ? Busy(submitted.Error ?? "Очередь локальной видеокарты занята")
                : InvalidRequest(submitted.Error ?? "Задача не принята");
        }

        registry.SetTicket(job.Id, ticket);
        // Журнал истории (К6, ADR-044 §5) своей записи на шлюзе не заводит: её уже создал шов
        // при постановке — адаптер ILocalImageMedia регистрирует в ComfyPromptLedger СВОЙ ticket
        // с тем же origin (source=media-gateway, sourceJobId=job.Id). Вторая запись под id задачи
        // шлюза давала на один прогон две строки (дефект e304afb1), а сам id в очереди ComfyUI не
        // существует — монитор закрывал его ложным interrupted. Промпт гасит Register (ADR-044 §5).
        logger.LogInformation("Шлюз: инсталляция {Install}, операция {Op}, модель {Model} — задача {Job} в очереди",
            installId, req.Op, req.Model ?? "qwen", job.Id);
        return Ok(new MediaGatewayJobSubmitResponse(job.Id));
    }

    // Тип модели заявки по ключу (§Д2). null — можно ставить: неизвестный тип, тип, не
    // разрешённый ключу, и зарезервированный (video/audio) — явный 400 invalid_request.
    // Проверка зарезервированного идёт ПОСЛЕ разрешения ключа: выключенный тип отвечает
    // «не разрешён для ключа», включённый — «зарезервирован» (шлюз v1 — только изображения)
    private IActionResult? CheckMediaType(string installId, string? requested)
    {
        if (!MediaGatewayProtocol.TryParseMediaType(requested, out var type))
            return InvalidRequest($"Неизвестный тип модели «{requested}»");

        var installation = store.Find(installId);
        if (installation is null) return UnauthorizedKey();

        if (!installation.Limits.Allows(type))
            return InvalidRequest($"Тип «{type}» не разрешён для ключа инсталляции");

        if (type != MediaGatewayProtocol.MediaTypeImage)
            return InvalidRequest($"Тип «{type}» зарезервирован: шлюз v1 исполняет только изображения");

        return null;
    }

    // Валидация DTO: незнакомые операция и модель — отказ, а не умолчание; потолки — из шва
    // (ComfyWorkflows.MaxCount/MaxEditImages/MaxPromptLength, LocalImageModels.IsKnown)
    private static string? Validate(MediaGatewayJobSubmitRequest req, out LocalImageOp op)
    {
        if (!MediaGatewayProtocol.TryParseOp(req.Op, out op))
            return $"Неизвестная операция «{req.Op}»";

        if (!LocalImageModels.IsKnown(req.Model))
            return $"Неизвестная модель «{req.Model}»";

        // Модель вне белого списка шлюза (null — Qwen «качественно», умолчание): отказ до
        // очереди и шва. Список — ModelIds; лицензии моделей и принятый риск — ADR-044 §8
        if (req.Model is not null && !ModelIds.Contains(req.Model))
            return $"Модель «{req.Model}» недоступна через шлюз";

        if (req.Kind is not (MediaGatewayProtocol.KindPersonaAvatar or MediaGatewayProtocol.KindImageEditor))
            return $"Неизвестное место применения «{req.Kind}»";

        if (req.Aspect is not null && !ComfyWorkflows.ImageSizes.ContainsKey(req.Aspect))
            return $"Неизвестное соотношение сторон «{req.Aspect}»";

        if (req.Count is < 1 or > ComfyWorkflows.MaxCount)
            return $"Число вариантов — от 1 до {ComfyWorkflows.MaxCount}";

        var prompt = (req.Prompt ?? "").Trim();
        if (prompt.Length > ComfyWorkflows.MaxPromptLength)
            return $"Запрос длиннее {ComfyWorkflows.MaxPromptLength} символов";
        if (op is (LocalImageOp.Generate or LocalImageOp.Edit) && prompt.Length == 0)
            return "Нужен запрос — что нарисовать или что изменить";

        var images = req.Images ?? [];
        var imagesError = op switch
        {
            LocalImageOp.Edit when images.Count is < 1 or > ComfyWorkflows.MaxEditImages =>
                $"Для правки нужно от 1 до {ComfyWorkflows.MaxEditImages} картинок: первая — холст",
            LocalImageOp.Generate when images.Count > ComfyWorkflows.MaxEditImages =>
                $"Образцов — не больше {ComfyWorkflows.MaxEditImages}",
            LocalImageOp.FaceDetail when images.Count != 1 =>
                "Для доводки лиц нужна ровно одна картинка",
            _ => null,
        };
        if (imagesError is not null) return imagesError;

        if (req.Width is < 1 or > MaxCanvasSide || req.Height is < 1 or > MaxCanvasSide)
            return $"Сторона холста — от 1 до {MaxCanvasSide} пикселей";
        if (req.Width is int w && req.Height is int h && w > 0 && h > 0
            && (long)w * h > MaxCanvasArea)
            return $"Площадь холста — не больше {MaxCanvasArea / 1_000_000.0:F1} Мп";

        return null;
    }

    // ── Журнал истории (К6, ADR-044 §5) ─────────────────────────────────────────

    // Опрос шва → журнал: started при первом Running, finished при первом терминальном.
    // Ключ записи — TICKET шва (prompt_id ComfyUI или id задачи удалённого шлюза): его при
    // постановке регистрирует сам адаптер ILocalImageMedia — одна запись на прогон. Id задачи
    // шлюза в журнал не попадает: в очереди ComfyUI такого прогона нет, и монитор закрывал бы
    // его ложным interrupted (дефект e304afb1). Дедуп даёт реестр: MarkStarted пишет started
    // один раз, Complete переносит запись в кольцо завершённых, повтор на ней — no-op.
    // poll.Error — недоверенный текст шва, потолок 500 символов срежет ComfyRunHistory.Finished.
    private void TrackState(MediaGatewayJobRegistry.Job job, LocalImagePoll poll)
    {
        registry.SetState(job.Id, poll.State);
        var ledger = Ledger;
        if (ledger is null || job.Ticket is not { } ticket) return;

        if (poll.State == LocalImageState.Running)
            ledger.MarkStarted(ticket);

        if (poll.State is LocalImageState.Completed or LocalImageState.Failed)
            ledger.Complete(ticket,
                poll.State == LocalImageState.Completed ? "completed" : "failed",
                RunSecondsOf(ledger, ticket), poll.Error);
    }

    // Длительность по часам шлюза: от постановки (EnqueuedAt записи журнала) до терминального
    // события; записи нет — null (журнал переживёт без длительности)
    private static int? RunSecondsOf(ComfyPromptLedger? ledger, string ticket) =>
        ledger is not null && ledger.TryGet(ticket, out var record) && record is not null
            ? (int)(DateTimeOffset.UtcNow - record.EnqueuedAt).TotalSeconds
            : null;
    // ── Вспомогательное ─────────────────────────────────────────────────────────

    // Модели, которые шлюз отдаёт площадке, — единственный белый список: по нему строятся
    // capabilities и таблица ETA, им же валидируется постановка. Модели с лицензионными
    // ограничениями (Fibo 2.0 — CC BY-NC 4.0, Qwen — Research License) здесь остаются:
    // риск принят решением Андрея 11.12.2026, лицензии и условия — ADR-044 §8.
    private static readonly string[] ModelIds =
    [
        LocalImageModels.Quality, LocalImageModels.Turbo, LocalImageModels.Klein,
        LocalImageModels.H3Image, LocalImageModels.Fibo2, LocalImageModels.Fibo2Turbo,
        LocalImageModels.Krea2Turbo, LocalImageModels.Moss,
    ];

    private static readonly string[] Ops =
    [
        MediaGatewayProtocol.OpGenerate, MediaGatewayProtocol.OpEdit, MediaGatewayProtocol.OpFaceDetail,
    ];

    // Таблица ETA: все (модель, операция, число картинок, число вариантов) в пределах потолков
    // шва — клиент строит оценку до постановки. Формулы шва статичны, но шов — сервис
    // (может не зарегистрироваться), поэтому таблица строится на вызов, без кеша.
    private IReadOnlyList<MediaGatewayEtaEntry> BuildEtaTable()
    {
        var media = Media;
        if (media is null) return [];

        var entries = new List<MediaGatewayEtaEntry>();
        var opNames = new[]
        {
            (LocalImageOp.Generate, MediaGatewayProtocol.OpGenerate),
            (LocalImageOp.Edit, MediaGatewayProtocol.OpEdit),
            (LocalImageOp.FaceDetail, MediaGatewayProtocol.OpFaceDetail),
        };
        foreach (var model in ModelIds)
        {
            foreach (var (op, opName) in opNames)
            {
                var (minImages, maxImages) = op switch
                {
                    LocalImageOp.Generate => (0, ComfyWorkflows.MaxEditImages),
                    LocalImageOp.Edit => (1, ComfyWorkflows.MaxEditImages),
                    _ => (1, 1),
                };
                int[] counts = op == LocalImageOp.FaceDetail
                    ? new[] { 1 }
                    : Enumerable.Range(1, ComfyWorkflows.MaxCount).ToArray();

                foreach (var images in Enumerable.Range(minImages, maxImages - minImages + 1))
                {
                    foreach (var count in counts)
                    {
                        if (media.EtaSeconds(op, count, images, model) is int seconds)
                            entries.Add(new MediaGatewayEtaEntry(model, opName, images, count, seconds));
                    }
                }
            }
        }

        return entries;
    }

    private string? InstallId() =>
        User.FindFirst(MediaGatewayKeyHandler.InstallationIdClaim)?.Value;

    // Rate limiter на ключ: окно «запросов за минуту» на installId живёт в singleton-лимитере
    // (контроллер per-request — окно в его поле умирало бы с запросом), потолок — из записи стора.
    // Отказ несёт Retry-After: клиент шлюза ждёт по нему, а не долбит повтором раз в 2 с —
    // иначе лимит превращается в «очередь занята» на всё время генерации (R-Р47, замечание 3)
    private bool TryRateLimit(out IActionResult? error)
    {
        error = null;
        var installId = InstallId();
        if (installId is null) return true; // без инсталляции лимитировать нечем — аутентификация отклонит

        var limit = store.Find(installId)?.Limits.MaxRequestsPerMinute
            ?? InstallationLimits.DefaultMaxRequestsPerMinute;
        if (rateLimiter.TryAcquire(installId, limit, out var retryAfter)) return true;

        // Целые секунды, минимум 1: клиенту нужен реальный срок ожидания свободного слота
        var seconds = Math.Max(1, (int)Math.Ceiling(retryAfter.TotalSeconds));
        Response.Headers["Retry-After"] = seconds.ToString(System.Globalization.CultureInfo.InvariantCulture);
        error = StatusCode(StatusCodes.Status429TooManyRequests,
            new MediaGatewayErrorResponse(MediaGatewayErrorCodes.RateLimited,
                $"Лимит частоты шлюза: не более {limit} запросов в минуту — повторите через {seconds} с"));
        return false;
    }

    // Тело с потолком: null — больше MaxRequestBytes (в том числе chunked без заголовка)
    private async Task<string?> ReadBodyCappedAsync(CancellationToken ct)
    {
        using var stream = new MemoryStream();
        var buffer = new byte[81920];
        int read;
        while ((read = await Request.Body.ReadAsync(buffer, ct)) > 0)
        {
            stream.Write(buffer, 0, read);
            if (stream.Length > MediaGatewayProtocol.MaxRequestBytes) return null;
        }
        return Encoding.UTF8.GetString(stream.GetBuffer(), 0, (int)stream.Length);
    }

    private IActionResult BodyTooLarge() => StatusCode(StatusCodes.Status413PayloadTooLarge,
        new MediaGatewayErrorResponse(MediaGatewayErrorCodes.BodyTooLarge,
            $"Тело запроса больше {MediaGatewayProtocol.MaxRequestBytes / 1024 / 1024} МиБ"));

    private IActionResult InvalidRequest(string message) => BadRequest(
        new MediaGatewayErrorResponse(MediaGatewayErrorCodes.InvalidRequest, message));

    private IActionResult Busy(string message) => StatusCode(StatusCodes.Status429TooManyRequests,
        new MediaGatewayErrorResponse(MediaGatewayErrorCodes.Busy, message));

    private IActionResult JobNotFound() => NotFound(
        new MediaGatewayErrorResponse(MediaGatewayErrorCodes.NotFound, "Задача не найдена"));

    private IActionResult UnauthorizedKey() => Unauthorized(
        new MediaGatewayErrorResponse(MediaGatewayErrorCodes.Unauthorized, "Ключ инсталляции не опознан"));

    private IActionResult MediaUnavailable() => StatusCode(StatusCodes.Status503ServiceUnavailable,
        "Медиа-стенд недоступен: подсистема локальных моделей не подключена");

    // Ошибка шва при постановке: запись снята, слот свободен; клиенту — 503 в контрактной
    // форме (ADR-044 §5: сеть и 5xx — «медиа-сервер недоступен»)
    private IActionResult SubmitFailed() => StatusCode(StatusCodes.Status503ServiceUnavailable,
        new MediaGatewayErrorResponse(MediaGatewayErrorCodes.ServiceUnavailable,
            "Медиа-стенд недоступен: ошибка при постановке задачи"));

    private static string StateString(LocalImageState state) => state switch
    {
        LocalImageState.Queued => MediaGatewayProtocol.StateQueued,
        LocalImageState.Running => MediaGatewayProtocol.StateRunning,
        LocalImageState.Completed => MediaGatewayProtocol.StateCompleted,
        _ => MediaGatewayProtocol.StateFailed,
    };
}