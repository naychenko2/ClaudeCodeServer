using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using ClaudeHomeServer.Services.ImageEditor;
using ClaudeHomeServer.Services.Images.LocalMedia;
using ClaudeHomeServer.Services.Media;
using ClaudeHomeServer.Services.MediaGateway;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Options;

namespace ClaudeHomeServer.Controllers;

/// <summary>
/// Медиа-шлюз (ADR-044): единственный наружный интерфейс локальных моделей для площадки.
/// v1 — картинки (шов ILocalImageMedia), v2 — видео (ILocalVideoMedia, М3) и звук
/// (ILocalAudioMedia, М5).
/// Ручки под схемой ключа инсталляции MediaGatewayKey: пользовательский JWT их не открывает,
/// а ключ не открывает ни одной другой ручки (схемы нет ни в одной политике api/*).
///
/// Шлюз — не прокси перед ComfyUI: DTO несут ни графа, ни путей, ни prompt_id; исполнение
/// идёт через байтовые швы, граф шлюз собирает у себя только из ComfyWorkflows. Origin
/// клиента не принимается — происхождение выставляет шлюз (OwnerId = "gw:&lt;installId&gt;",
/// Source = media-gateway). Чужой id задачи → 404, не 403; задача другого вида медиа
/// (картинка по видео-ручке и наоборот) — тоже 404: тикеты двух швов несовместимы.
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
    // Шов картинок: подсистема images отключаема — без неё сервис не зарегистрирован (GetService → null)
    private ILocalImageMedia? Media => services.GetService<ILocalImageMedia>();

    // Шов видео живёт в той же отключаемой подсистеме images (адаптер ILocalVideoMedia)
    private ILocalVideoMedia? Video => services.GetService<ILocalVideoMedia>();

    // Шов звука — там же (адаптер ILocalAudioMedia); нет подсистемы images — нет и ручек звука
    private ILocalAudioMedia? Audio => services.GetService<ILocalAudioMedia>();

    // Реестр прогонов вертикали Images (журнал истории): опционально, как Media — подсистема
    // images отключаема, без неё журнал не пишется (задачи шлюза живут только в registry)
    private ComfyPromptLedger? Ledger => services.GetService<ComfyPromptLedger>();

    private bool Enabled => options.CurrentValue.Enabled;

    // Белый список полей тела: всё, чего в контракте v1 нет (lora, путь, граф, ...), — 400.
    // Выводится из DTO, поэтому переименование поля само обновляет список.
    private static readonly HashSet<string> AllowedFields =
        [.. typeof(MediaGatewayJobSubmitRequest).GetProperties()
            .Select(p => char.ToLowerInvariant(p.Name[0]) + p.Name[1..])];

    // То же для заявки видео v2: origin, fast и прочее служебное в тело не входит
    private static readonly HashSet<string> AllowedVideoFields =
        [.. typeof(MediaGatewayVideoSubmitRequest).GetProperties()
            .Select(p => char.ToLowerInvariant(p.Name[0]) + p.Name[1..])];

    // То же для заявки звука v2: reference, clips, voiceModel, voiceIndex и прочее вне v2 —
    // отказ как «поле не входит в контракт», а не молчаливое игнорирование
    private static readonly HashSet<string> AllowedAudioFields =
        [.. typeof(MediaGatewayAudioSubmitRequest).GetProperties()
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
            MediaGatewayProtocol.Version, ModelIds, Ops, BuildEtaTable(),
            BuildVideoCapabilities(), BuildAudioCapabilities()));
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

        // Позиции ТОЛЬКО своих задач картинок: состояние обновляется опросом своего шва
        var positions = new List<int>();
        if (media is not null)
        {
            foreach (var job in registry.OwnActive(installId, MediaGatewayProtocol.MediaTypeImage))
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
        // Задача другого вида медиа (видео) для картинок не существует: тикеты швов несовместимы
        if (job is null || job.MediaKind != MediaGatewayProtocol.MediaTypeImage || job.Ticket is not { } ticket)
            return JobNotFound();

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
        // Задача другого вида медиа (видео) для картинок не существует: тикеты швов несовместимы
        if (job is null || job.MediaKind != MediaGatewayProtocol.MediaTypeImage || job.Ticket is not { } ticket)
            return JobNotFound();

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
        // Задача другого вида медиа (видео) для картинок не существует: тикеты швов несовместимы
        if (job is null || job.MediaKind != MediaGatewayProtocol.MediaTypeImage || job.Ticket is not { } ticket)
            return JobNotFound();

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

    // ── v2: видео (М3, ADR-044 §9) ──────────────────────────────────────────────

    // POST /v1/video/jobs — постановка съёмки через шов ILocalVideoMedia. Тело — зеркало
    // LocalVideoRequest БЕЗ Origin и служебного Fast; firstFrame обязателен только у i2v-моделей
    // (белый список — MediaGatewayVideoModels), необязателен у t2v. Origin выставляет шлюз.
    [HttpPost("video/jobs")]
    public async Task<IActionResult> SubmitVideoJob(CancellationToken ct)
    {
        if (!Enabled) return NotFound();
        if (!TryRateLimit(out var limited)) return limited!;
        var installId = InstallId();
        if (installId is null) return UnauthorizedKey();

        // Потолок тела тот же, что у картинок: 64 МиБ (firstFrame/lastFrame байтами)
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

            // Поля вне контракта v2 (origin, fast, путь, граф, ...) — отказ, а не умолчание
            foreach (var prop in doc.RootElement.EnumerateObject())
            {
                if (!AllowedVideoFields.Contains(prop.Name))
                    return InvalidRequest($"Поле «{prop.Name}» не входит в контракт шлюза v2");
            }

            MediaGatewayVideoSubmitRequest? req;
            try
            {
                req = doc.RootElement.Deserialize<MediaGatewayVideoSubmitRequest>(BodyJsonOptions);
            }
            catch (JsonException)
            {
                return InvalidRequest("Поля тела запроса имеют неверный тип");
            }

            if (req is null) return InvalidRequest("Пустое тело запроса");

            var validation = ValidateVideo(req, out var model, out var size);
            if (validation is not null) return InvalidRequest(validation);

            // Тип модели по ключу (§Д2): без «video» в лимитах ключа — отказ до очереди и шва
            var typeError = CheckVideoAllowed(installId);
            if (typeError is not null) return typeError;

            return await SubmitVideoValidatedAsync(installId, req, model!, size!, ct);
        }
    }

    // GET /v1/video/jobs/{id} — состояние, прогресс (Percent) и результат одним ответом:
    // ролик один, отдельной ручки результата у видео нет. Чужой id и задача картинок — 404.
    [HttpGet("video/jobs/{id}")]
    public async Task<IActionResult> GetVideoJob(string id, CancellationToken ct)
    {
        if (!Enabled) return NotFound();
        if (!TryRateLimit(out var limited)) return limited!;
        var installId = InstallId();
        if (installId is null) return UnauthorizedKey();
        // Без типа «video» у ключа видео-ручка недоступна целиком, как и постановка (§Д2)
        var typeError = CheckVideoAllowed(installId);
        if (typeError is not null) return typeError;
        var media = Video;
        if (media is null) return MediaUnavailable();

        var job = registry.Find(id, installId);
        // Задача другого вида медиа (картинка) для видео не существует: тикеты швов несовместимы
        if (job is null || job.MediaKind != MediaGatewayProtocol.MediaTypeVideo || job.Ticket is not { } ticket)
            return JobNotFound();

        var poll = await media.PollAsync(ticket, ct);
        TrackVideoState(job, poll);

        IReadOnlyList<MediaGatewayResultFile>? files = null;
        if (poll.State == LocalVideoState.Completed && poll.File is { } file)
        {
            // Потолок результата: слишком тяжёлый ролик по контракту не отдаётся (502, не 500)
            if (file.Bytes.Length > MediaGatewayProtocol.MaxResultBytes) return ResultTooLarge();
            files =
            [
                new MediaGatewayResultFile(file.ContentType, file.Bytes,
                    HasSound: file.HasSound, Width: file.Width, Height: file.Height),
            ];
        }

        return Ok(new MediaGatewayVideoJobStatusResponse(
            job.Id, VideoStateString(poll.State), poll.QueuePosition, job.EtaSeconds, poll.Percent, poll.Error, files));
    }

    // DELETE /v1/video/jobs/{id} — отмена идемпотентна: повтор по снятой или завершённой задаче
    // снова 204 (запись живёт до TTL, а не исчезает в 404). Шов снимает и ждущую, и идущую
    // (адресный interrupt); исход cancelled в журнал пишет сам адаптер.
    [HttpDelete("video/jobs/{id}")]
    public async Task<IActionResult> DeleteVideoJob(string id, CancellationToken ct)
    {
        if (!Enabled) return NotFound();
        if (!TryRateLimit(out var limited)) return limited!;
        var installId = InstallId();
        if (installId is null) return UnauthorizedKey();
        var typeError = CheckVideoAllowed(installId);
        if (typeError is not null) return typeError;
        var media = Video;
        if (media is null) return MediaUnavailable();

        var job = registry.Find(id, installId);
        if (job is null || job.MediaKind != MediaGatewayProtocol.MediaTypeVideo || job.Ticket is not { } ticket)
            return JobNotFound();

        // Уже завершена или снята — снимать нечего; запись оставляем до TTL ради идемпотентности
        if (job.State is LocalImageState.Completed or LocalImageState.Failed) return NoContent();

        var poll = await media.PollAsync(ticket, ct);
        TrackVideoState(job, poll);
        if (poll.State is LocalVideoState.Completed or LocalVideoState.Failed) return NoContent();

        var cancelled = await media.CancelAsync(ticket, ct);
        if (cancelled)
        {
            registry.SetState(job.Id, LocalImageState.Failed);
            logger.LogInformation("Шлюз: инсталляция {Install}, видео {Job} — снята", installId, job.Id);
            return NoContent();
        }

        // Не снялась: задача могла успеть закончиться между опросом и отменой
        poll = await media.PollAsync(ticket, ct);
        TrackVideoState(job, poll);
        if (poll.State is LocalVideoState.Completed or LocalVideoState.Failed) return NoContent();

        return StatusCode(StatusCodes.Status409Conflict, new MediaGatewayErrorResponse(
            MediaGatewayErrorCodes.Busy, "Задачу не удалось снять — попробуйте позже"));
    }

    // ── v2: звук (М5, ADR-044 §9) ───────────────────────────────────────────────

    // POST /v1/audio/jobs — постановка через шов ILocalAudioMedia. Операция и ключи args
    // проверяются белыми списками MediaGatewayAudioOps (ключи — по РЕЗУЛЬТАТУ разбора
    // операции), значения engine — по MediaGatewayAudioOps.AllowedEngines. Граф, пути и
    // prompt_id в тело не входят: входы — только байтами. Origin выставляет шлюз.
    [HttpPost("audio/jobs")]
    public async Task<IActionResult> SubmitAudioJob(CancellationToken ct)
    {
        if (!Enabled) return NotFound();
        if (!TryRateLimit(out var limited)) return limited!;
        var installId = InstallId();
        if (installId is null) return UnauthorizedKey();

        // Потолок тела тот же, что у картинок и видео: 64 МиБ (audio/video байтами)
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

            // Поля вне контракта v2 (reference, clips, voiceModel, voiceIndex, origin, ...) — отказ
            foreach (var prop in doc.RootElement.EnumerateObject())
            {
                if (!AllowedAudioFields.Contains(prop.Name))
                    return InvalidRequest($"Поле «{prop.Name}» не входит в контракт шлюза v2");
            }

            MediaGatewayAudioSubmitRequest? req;
            try
            {
                req = doc.RootElement.Deserialize<MediaGatewayAudioSubmitRequest>(BodyJsonOptions);
            }
            catch (JsonException)
            {
                return InvalidRequest("Поля тела запроса имеют неверный тип");
            }

            if (req is null) return InvalidRequest("Пустое тело запроса");

            var validation = ValidateAudio(req, out var op);
            if (validation is not null) return InvalidRequest(validation);

            // Тип модели по ключу (§Д2): без «audio» в лимитах ключа — отказ до очереди и шва
            var typeError = CheckAudioAllowed(installId);
            if (typeError is not null) return typeError;

            return await SubmitAudioValidatedAsync(installId, req, op, ct);
        }
    }

    // GET /v1/audio/jobs/{id} — состояние, позиция в очереди и ошибка; файлы — в ручке результата
    [HttpGet("audio/jobs/{id}")]
    public async Task<IActionResult> GetAudioJob(string id, CancellationToken ct)
    {
        if (!Enabled) return NotFound();
        if (!TryRateLimit(out var limited)) return limited!;
        var installId = InstallId();
        if (installId is null) return UnauthorizedKey();
        var typeError = CheckAudioAllowed(installId);
        if (typeError is not null) return typeError;
        var media = Audio;
        if (media is null) return MediaUnavailable();

        var job = registry.Find(id, installId);
        // Задача другого вида медиа для звука не существует: тикеты швов несовместимы
        if (job is null || job.MediaKind != MediaGatewayProtocol.MediaTypeAudio || job.Ticket is not { } ticket)
            return JobNotFound();

        var poll = await media.PollAsync(ticket, ct);
        TrackAudioState(job, poll);
        return Ok(new MediaGatewayAudioJobStatusResponse(
            job.Id, AudioStateString(poll.State), poll.QueuePosition, job.EtaSeconds, poll.Error));
    }

    // GET /v1/audio/jobs/{id}/result — файлы результата с ролями (main, stem:*, subtitles,
    // midi, …): у звука их несколько, поэтому ручка отдельная, как у картинок
    [HttpGet("audio/jobs/{id}/result")]
    public async Task<IActionResult> GetAudioResult(string id, CancellationToken ct)
    {
        if (!Enabled) return NotFound();
        if (!TryRateLimit(out var limited)) return limited!;
        var installId = InstallId();
        if (installId is null) return UnauthorizedKey();
        var typeError = CheckAudioAllowed(installId);
        if (typeError is not null) return typeError;
        var media = Audio;
        if (media is null) return MediaUnavailable();

        var job = registry.Find(id, installId);
        if (job is null || job.MediaKind != MediaGatewayProtocol.MediaTypeAudio || job.Ticket is not { } ticket)
            return JobNotFound();

        var poll = await media.PollAsync(ticket, ct);
        TrackAudioState(job, poll);
        if (poll.State != LocalAudioState.Completed)
        {
            // Не 404: задача своя и жива, просто ещё не готова — «попробуй позже»
            return StatusCode(StatusCodes.Status409Conflict, new MediaGatewayErrorResponse(
                MediaGatewayErrorCodes.Busy, "Задача ещё не завершена"));
        }

        // Потолок результата: сумма файлов, а не каждый по отдельности (у звука их несколько)
        if (poll.Files.Sum(f => (long)f.Bytes.Length) > MediaGatewayProtocol.MaxResultBytes)
            return ResultTooLarge();

        var files = poll.Files
            .Select(f => new MediaGatewayResultFile(f.ContentType, f.Bytes, Role: f.Role))
            .ToList();
        return Ok(new MediaGatewayJobResultResponse(job.Id, files));
    }

    // DELETE /v1/audio/jobs/{id} — отмена идемпотентна, как у видео: повтор по снятой или
    // завершённой задаче снова 204. Шов снимает ждущую и прерывает идущую адресно
    [HttpDelete("audio/jobs/{id}")]
    public async Task<IActionResult> DeleteAudioJob(string id, CancellationToken ct)
    {
        if (!Enabled) return NotFound();
        if (!TryRateLimit(out var limited)) return limited!;
        var installId = InstallId();
        if (installId is null) return UnauthorizedKey();
        var typeError = CheckAudioAllowed(installId);
        if (typeError is not null) return typeError;
        var media = Audio;
        if (media is null) return MediaUnavailable();

        var job = registry.Find(id, installId);
        if (job is null || job.MediaKind != MediaGatewayProtocol.MediaTypeAudio || job.Ticket is not { } ticket)
            return JobNotFound();

        // Уже завершена или снята — снимать нечего; запись оставляем до TTL ради идемпотентности
        if (job.State is LocalImageState.Completed or LocalImageState.Failed) return NoContent();

        var poll = await media.PollAsync(ticket, ct);
        TrackAudioState(job, poll);
        if (poll.State is LocalAudioState.Completed or LocalAudioState.Failed) return NoContent();

        var cancelled = await media.CancelAsync(ticket, ct);
        if (cancelled)
        {
            registry.SetState(job.Id, LocalImageState.Failed);
            logger.LogInformation("Шлюз: инсталляция {Install}, звук {Job} — снят", installId, job.Id);
            return NoContent();
        }

        // Не снялась: задача могла успеть закончиться между опросом и отменой
        poll = await media.PollAsync(ticket, ct);
        TrackAudioState(job, poll);
        if (poll.State is LocalAudioState.Completed or LocalAudioState.Failed) return NoContent();

        return StatusCode(StatusCodes.Status409Conflict, new MediaGatewayErrorResponse(
            MediaGatewayErrorCodes.Busy, "Задачу не удалось снять — попробуйте позже"));
    }

    // ── Постановка ──────────────────────────────────────────────────────────────

    // Потолок очереди инсталляции: сначала обновляем состояния своих задач опросом шва,
    // иначе завершившаяся, но не опрошенная задача держала бы слот вечно.
    // Потолок ОБЩИЙ для видов (§Д2), а счётчик реестра видит лишь последнее опрошенное
    // состояние и убирает только записи с FinishedAt, — поэтому обновлять надо задачи
    // КАЖДОГО вида своим швом: неопрошенная картинка иначе держала бы слот видео или
    // звука (и наоборот) и давала бы ложный 429 на свободной GPU (R-М3). Тикеты трёх
    // швов несовместимы, одним опросом все виды не обслужить.
    private async Task RefreshActiveAsync(string installId, CancellationToken ct)
    {
        if (Media is { } images)
        {
            foreach (var own in registry.OwnActive(installId, MediaGatewayProtocol.MediaTypeImage))
            {
                if (own.Ticket is not { } ticket) continue;
                var poll = await images.PollAsync(ticket, ct);
                TrackState(own, poll);
            }
        }

        if (Video is { } videos)
        {
            foreach (var own in registry.OwnActive(installId, MediaGatewayProtocol.MediaTypeVideo))
            {
                if (own.Ticket is not { } ticket) continue;
                var poll = await videos.PollAsync(ticket, ct);
                TrackVideoState(own, poll);
            }
        }

        if (Audio is { } audios)
        {
            foreach (var own in registry.OwnActive(installId, MediaGatewayProtocol.MediaTypeAudio))
            {
                if (own.Ticket is not { } ticket) continue;
                var poll = await audios.PollAsync(ticket, ct);
                TrackAudioState(own, poll);
            }
        }
    }

    private async Task<IActionResult> SubmitValidatedAsync(
        string installId, MediaGatewayJobSubmitRequest req, LocalImageOp op, CancellationToken ct)
    {
        var media = Media;
        if (media is null) return MediaUnavailable();

        await RefreshActiveAsync(installId, ct);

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

    // ── Постановка видео (М3) ───────────────────────────────────────────────────

    private async Task<IActionResult> SubmitVideoValidatedAsync(
        string installId, MediaGatewayVideoSubmitRequest req,
        MediaGatewayVideoModels.Capability model, string size, CancellationToken ct)
    {
        var media = Video;
        if (media is null) return MediaUnavailable();

        // Потолок очереди инсталляции: обновляем задачи ОБОИХ видов их швами — неопрошенная
        // картинка иначе держит слот видео (потолок общий, R-М3)
        await RefreshActiveAsync(installId, ct);

        // Per-key потолок очереди общий для видов: картинки и видео делят слот инсталляции
        var installation = store.Find(installId);
        if (installation is null) return UnauthorizedKey();
        var maxActive = installation.Limits.MaxConcurrentRequests;
        if (registry.ActiveCount(installId) >= maxActive)
        {
            return Busy($"Очередь этой инсталляции занята: не более {maxActive} задач. Попробуйте позже");
        }

        var request = new LocalVideoRequest(
            (req.Prompt ?? "").Trim(),
            req.FirstFrame ?? [],
            LastFrame: req.LastFrame,
            Seconds: req.Seconds,
            Size: size,
            Fast: null, // ускоренный режим — служебный, шлюзу он не отдаётся
            Seed: req.Seed,
            Model: model.Id);

        var eta = media.EtaSeconds(request);
        var job = registry.Add(installId, "video", model.Id, MediaGatewayProtocol.MediaTypeVideo, eta,
            MediaGatewayProtocol.MediaTypeVideo);

        // Origin выставляет шлюз: вид — video (по нему М2б считает GPU-секунды с видом video),
        // операция — i2v/t2v по наличию первого кадра. Видео — тяжёлый прогон.
        var origin = new LocalJobOrigin(
            OwnerId: "gw:" + installId,
            SessionId: null,
            Kind: MediaGatewayProtocol.MediaTypeVideo,
            Op: req.FirstFrame is { Length: > 0 } ? "image_to_video" : "text_to_video",
            Heavy: true,
            Source: LocalJobOrigin.SourceMediaGateway,
            SourceJobId: job.Id);
        request = request with { Origin = origin };

        LocalVideoSubmitted submitted;
        try
        {
            submitted = await media.SubmitAsync(request, ct);
        }
        catch (Exception ex)
        {
            // Слот занят только задачей с ticket: упавшая постановка не должна съедать его навсегда
            registry.Remove(job.Id, installId);
            if (ex is OperationCanceledException && ct.IsCancellationRequested) throw;
            logger.LogWarning(ex, "Шлюз: инсталляция {Install}, видео, модель {Model} — ошибка постановки задачи {Job}",
                installId, model.Id, job.Id);
            return SubmitFailed();
        }
        if (submitted.Ticket is not { } ticket)
        {
            registry.Remove(job.Id, installId);
            // Журнал без промпта (ADR-044 §5): инсталляция, модель, исход
            logger.LogInformation("Шлюз: инсталляция {Install}, видео, модель {Model} — отказ: {Error}",
                installId, model.Id, submitted.Error);
            return submitted.Busy
                ? Busy(submitted.Error ?? "Очередь локальной видеокарты занята")
                : InvalidRequest(submitted.Error ?? "Задача не принята");
        }

        registry.SetTicket(job.Id, ticket);
        // Запись журнала истории заводит сам адаптер шва при постановке (свой prompt_id и тот
        // же origin), как у картинок: вторая запись под id шлюза дала бы две строки на прогон
        logger.LogInformation("Шлюз: инсталляция {Install}, видео, модель {Model} — задача {Job} в очереди",
            installId, model.Id, job.Id);
        return Ok(new MediaGatewayJobSubmitResponse(job.Id));
    }

    // ── Постановка звука (М5) ───────────────────────────────────────────────────

    private async Task<IActionResult> SubmitAudioValidatedAsync(
        string installId, MediaGatewayAudioSubmitRequest req, string op, CancellationToken ct)
    {
        var media = Audio;
        if (media is null) return MediaUnavailable();

        // Потолок очереди инсталляции: обновляем задачи ВСЕХ видов их швами — потолок общий,
        // неопрошенные видео или картинки иначе держали бы слот звука (R-М3)
        await RefreshActiveAsync(installId, ct);

        // Per-key потолок очереди общий для видов: картинки, видео и звук делят слот установки
        var installation = store.Find(installId);
        if (installation is null) return UnauthorizedKey();
        var maxActive = installation.Limits.MaxConcurrentRequests;
        if (registry.ActiveCount(installId) >= maxActive)
        {
            return Busy($"Очередь этой инсталляции занята: не более {maxActive} задач. Попробуйте позже");
        }

        var request = new LocalAudioRequest(
            ToAudioOp(op),
            (req.Prompt ?? "").Trim(),
            Args: req.Args?.DeepClone().AsObject(),
            Audio: req.Audio,
            Video: req.Video);

        var eta = media.EtaSeconds(request);
        var job = registry.Add(installId, op, null, MediaGatewayProtocol.MediaTypeAudio, eta,
            MediaGatewayProtocol.MediaTypeAudio);

        // Origin выставляет шлюз: вид — audio (по нему М2б считает GPU-секунды с видом audio),
        // операция — строка из белого списка. Тяжесть — по правилам local-media (движок xl-base,
        // MOSS-SFX, Foley XXL): метка статистики, не ограничение шлюза
        var origin = new LocalJobOrigin(
            OwnerId: "gw:" + installId,
            SessionId: null,
            Kind: MediaGatewayProtocol.MediaTypeAudio,
            Op: op,
            Heavy: IsHeavyAudio(op, req.Args),
            Source: LocalJobOrigin.SourceMediaGateway,
            SourceJobId: job.Id);
        request = request with { Origin = origin };

        LocalAudioSubmitted submitted;
        try
        {
            submitted = await media.SubmitAsync(request, ct);
        }
        catch (Exception ex)
        {
            // Слот занят только задачей с ticket: упавшая постановка не должна съедать его навсегда
            registry.Remove(job.Id, installId);
            if (ex is OperationCanceledException && ct.IsCancellationRequested) throw;
            logger.LogWarning(ex, "Шлюз: инсталляция {Install}, звук, операция {Op} — ошибка постановки задачи {Job}",
                installId, op, job.Id);
            return SubmitFailed();
        }
        if (submitted.Ticket is not { } ticket)
        {
            registry.Remove(job.Id, installId);
            // Журнал без промпта (ADR-044 §5): инсталляция, операция, исход
            logger.LogInformation("Шлюз: инсталляция {Install}, звук, операция {Op} — отказ: {Error}",
                installId, op, submitted.Error);
            return submitted.Busy
                ? Busy(submitted.Error ?? "Очередь локальной видеокарты занята")
                : InvalidRequest(submitted.Error ?? "Задача не принята");
        }

        registry.SetTicket(job.Id, ticket);
        // Запись журнала истории заводит сам адаптер шва при постановке (свой prompt_id и тот
        // же origin): вторая запись под id шлюза дала бы две строки на прогон
        logger.LogInformation("Шлюз: инсталляция {Install}, звук, операция {Op} — задача {Job} в очереди",
            installId, op, job.Id);
        return Ok(new MediaGatewayJobSubmitResponse(job.Id));
    }

    // Тип модели заявки по ключу (§Д2). null — можно ставить: неизвестный тип, тип, не
    // разрешённый ключу, и тип не-картинки (video/audio) — явный 400 invalid_request.
    // Проверка типа идёт ПОСЛЕ разрешения ключа: выключенный отвечает «не разрешён для
    // ключа», включённый — «не принимается в заявке картинок» (видео — своя ручка v2)
    private IActionResult? CheckMediaType(string installId, string? requested)
    {
        if (!MediaGatewayProtocol.TryParseMediaType(requested, out var type))
            return InvalidRequest($"Неизвестный тип модели «{requested}»");

        var installation = store.Find(installId);
        if (installation is null) return UnauthorizedKey();

        if (!installation.Limits.Allows(type))
            return InvalidRequest($"Тип «{type}» не разрешён для ключа инсталляции");

        if (type != MediaGatewayProtocol.MediaTypeImage)
            return InvalidRequest(type == MediaGatewayProtocol.MediaTypeVideo
                ? "Тип «video» не принимается в заявке картинок: видео ставится через /v1/video/jobs"
                : "Тип «audio» в этой версии шлюза не принимается");

        return null;
    }

    // Видео-ручки отказывают, если у ключа нет типа «video» (§Д2): отказ до очереди и шва
    private IActionResult? CheckVideoAllowed(string installId)
    {
        var installation = store.Find(installId);
        if (installation is null) return UnauthorizedKey();

        if (!installation.Limits.Allows(MediaGatewayProtocol.MediaTypeVideo))
            return InvalidRequest("Тип «video» не разрешён для ключа инсталляции");

        return null;
    }

    // Звук-ручки отказывают, если у ключа нет типа «audio» (§Д2): отказ до очереди и шва
    private IActionResult? CheckAudioAllowed(string installId)
    {
        var installation = store.Find(installId);
        if (installation is null) return UnauthorizedKey();

        if (!installation.Limits.Allows(MediaGatewayProtocol.MediaTypeAudio))
            return InvalidRequest("Тип «audio» не разрешён для ключа инсталляции");

        return null;
    }

    // Валидация заявки видео по белому списку моделей (MediaGatewayVideoModels): модель вне
    // списка, длительность не та, размер не тот, нужен/не нужен кадр — 400 с понятным текстом,
    // а не умолчание. model и size — канонические значения для шва (LTX: full/half → landscape).
    private static string? ValidateVideo(MediaGatewayVideoSubmitRequest req,
        out MediaGatewayVideoModels.Capability? model, out string? size)
    {
        model = null;
        size = null;
        var prompt = (req.Prompt ?? "").Trim();
        if (prompt.Length == 0) return "Нужен запрос — что происходит в кадре";
        if (prompt.Length > ComfyWorkflows.MaxPromptLength)
            return $"Запрос длиннее {ComfyWorkflows.MaxPromptLength} символов";

        // null — MiniMax H3 (умолчание шва); незнакомое имя — отказ, а не умолчание
        model = MediaGatewayVideoModels.Find(req.Model);
        if (model is null) return $"Модель «{req.Model}» недоступна через шлюз";

        if (!model.Seconds.Contains(req.Seconds))
            return model.Seconds.Count == 1
                ? $"Модель «{model.Id}» снимает ролик только в {model.Seconds[0]} секунд"
                : $"Длительность для модели «{model.Id}» — от {model.Seconds[0]} до {model.Seconds[^1]} секунд";

        var requestedSize = string.IsNullOrWhiteSpace(req.Size) ? "full" : req.Size.Trim().ToLowerInvariant();
        if (string.Equals(model.Id, LocalVideoModels.Ltx25, StringComparison.OrdinalIgnoreCase))
        {
            // LTX понимает ориентацию; умолчание full/half шов трактует как альбомную
            if (requestedSize is not ("landscape" or "portrait" or "full" or "half"))
                return "Для модели LTX-2.5 размер — landscape или portrait";
            size = requestedSize == "portrait" ? "portrait" : "landscape";
        }
        else
        {
            if (!ComfyWorkflows.VideoSizes.ContainsKey(requestedSize))
                return "Размер — full (1344×768) или half (864×480)";
            size = requestedSize;
        }

        // i2v-модели (MiniMax H3) без первого кадра не снимают; t2v (Kandinsky, LTX) — могут
        if (model.FirstFrameRequired && req.FirstFrame is not { Length: > 0 })
            return $"Для модели «{model.Id}» нужен первый кадр (firstFrame): без него она не снимает";
        if (req.LastFrame is { Length: > 0 } && !model.LastFrameSupported)
            return $"Модель «{model.Id}» не берёт последний кадр (lastFrame)";

        return null;
    }

    // Валидация заявки звука (М5): операция и ключи args — белые списки MediaGatewayAudioOps,
    // причём ключи проверяются по РЕЗУЛЬТАТУ разбора операции, а не по сырой строке запроса.
    // Значения engine — AllowedEngines: yue2 (YuE2, CC BY-NC) вне шлюза (Р71); speech — только
    // qwen, потому что chatterbox и moss задают голос образцом reference, а он вне v2.
    // enhance — только denoise и upsample: master требует эталон-образец.
    private static string? ValidateAudio(MediaGatewayAudioSubmitRequest req, out string op)
    {
        if (!MediaGatewayAudioOps.TryParse(req.Op, out op))
            return $"Неизвестная операция звука «{req.Op}»";

        if (req.Args is { } args)
        {
            foreach (var (key, _) in args)
            {
                if (!MediaGatewayAudioOps.IsArgAllowed(op, key))
                    return $"Ключ args «{key}» не входит в операцию «{op}»";
            }

            if (args["engine"] is { } engineNode)
            {
                if (engineNode is not JsonValue engineValue || !engineValue.TryGetValue<string>(out var engine))
                    return "Значение args.engine — строка";

                var normalized = engine.Trim();
                if (!MediaGatewayAudioOps.IsEngineAllowed(op, normalized))
                {
                    if (op == MediaGatewayAudioOps.Speech)
                        return "У engine=chatterbox и engine=moss голос задаёт образец reference, "
                            + "а он вне контракта v2: доступен engine=qwen";
                    if (normalized == "yue2")
                        return "engine=yue2 (YuE2, CC BY-NC 4.0) через шлюз не отдаётся: у модели некоммерческая лицензия";
                    return $"Значение args.engine «{engine}» не входит в операцию «{op}»: допустимы "
                        + string.Join(", ", MediaGatewayAudioOps.AllowedEngines(op));
                }
            }

            if (op == MediaGatewayAudioOps.Enhance && args["mode"] is { } modeNode)
            {
                if (modeNode is not JsonValue modeValue || !modeValue.TryGetValue<string>(out var mode))
                    return "Значение args.mode — строка";
                if (mode.Trim() is not ("denoise" or "upsample"))
                    return "У enhance допустимы mode=denoise и mode=upsample: "
                        + "master требует образец-эталон, а он вне контракта v2";
            }
        }

        return null;
    }

    // Операция звука wire-формата → enum шва
    private static LocalAudioOp ToAudioOp(string op) => op switch
    {
        MediaGatewayAudioOps.Speech => LocalAudioOp.Speech,
        MediaGatewayAudioOps.MusicGenerate => LocalAudioOp.MusicGenerate,
        MediaGatewayAudioOps.MusicEdit => LocalAudioOp.MusicEdit,
        MediaGatewayAudioOps.Separate => LocalAudioOp.Separate,
        MediaGatewayAudioOps.Transcribe => LocalAudioOp.Transcribe,
        MediaGatewayAudioOps.Enhance => LocalAudioOp.Enhance,
        MediaGatewayAudioOps.ToMidi => LocalAudioOp.ToMidi,
        MediaGatewayAudioOps.Sfx => LocalAudioOp.Sfx,
        _ => LocalAudioOp.VideoToAudio,
    };

    // Тяжесть прогона — те же правила, что у local-media (LocalMediaService.IsHeavyAudio):
    // движок xl-base правки трека, MOSS-SFX и Foley XXL держат GPU. Метка статистики шлюза
    private static bool IsHeavyAudio(string op, JsonObject? args)
    {
        var engine = args?["engine"] is JsonValue value && value.TryGetValue<string>(out var e) ? e : null;
        var task = args?["task"] is JsonValue taskValue && taskValue.TryGetValue<string>(out var t) ? t : null;
        return op switch
        {
            MediaGatewayAudioOps.MusicEdit => task is "extract" or "lego" or "complete",
            MediaGatewayAudioOps.Sfx => (engine ?? "moss") == "moss",
            MediaGatewayAudioOps.VideoToAudio => engine == "foley-xxl",
            _ => false,
        };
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

    // Опрос видео → состояние реестра: у шва свой enum, имена состояний совпадают по смыслу.
    // Журнал истории ведёт сам адаптер шва (Register при постановке, Complete на конце),
    // поэтому шлюз сюда его не подмешивает — иначе на прогон было бы две записи (как у картинок)
    private void TrackVideoState(MediaGatewayJobRegistry.Job job, LocalVideoPoll poll) =>
        registry.SetState(job.Id, poll.State switch
        {
            LocalVideoState.Queued => LocalImageState.Queued,
            LocalVideoState.Running => LocalImageState.Running,
            LocalVideoState.Completed => LocalImageState.Completed,
            _ => LocalImageState.Failed,
        });

    // Опрос звука → состояние реестра: у шва свой enum, имена состояний совпадают по смыслу.
    // Журнал истории звука ведёт адаптер шва (Register при постановке), шлюз его не дублирует
    private void TrackAudioState(MediaGatewayJobRegistry.Job job, LocalAudioPoll poll) =>
        registry.SetState(job.Id, poll.State switch
        {
            LocalAudioState.Queued => LocalImageState.Queued,
            LocalAudioState.Running => LocalImageState.Running,
            LocalAudioState.Completed => LocalImageState.Completed,
            _ => LocalImageState.Failed,
        });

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

    // Секция видео capabilities (М3): модели берутся из единственного белого списка
    // MediaGatewayVideoModels, ETA — из таблицы замеров шва по (модель, длительность, размер).
    // Шов не зарегистрирован (подсистема images выключена) — модели есть, ETA пустая.
    private MediaGatewayVideoCapabilities BuildVideoCapabilities()
    {
        var models = MediaGatewayVideoModels.All
            .Select(m => new MediaGatewayVideoModelInfo(
                m.Id, m.FirstFrameRequired, m.TextToVideo, m.LastFrameSupported, m.Seconds, m.Sizes, m.Sound))
            .ToList();

        var eta = new List<MediaGatewayVideoEtaEntry>();
        if (Video is { } media)
        {
            foreach (var model in MediaGatewayVideoModels.All)
            foreach (var size in model.Sizes)
            foreach (var seconds in model.Seconds)
            {
                var request = new LocalVideoRequest(
                    "оценка", [], Seconds: seconds, Size: size, Model: model.Id);
                if (media.EtaSeconds(request) is int estimate)
                    eta.Add(new MediaGatewayVideoEtaEntry(model.Id, seconds, size, estimate));
            }
        }

        return new MediaGatewayVideoCapabilities(models, eta);
    }

    // Секция звука capabilities (М5): операции и допустимые значения engine — из единственного
    // белого списка MediaGatewayAudioOps, по которому валидируется и заявка. YuE2 (yue2) в нём
    // нет: NC-модель наружу не идёт (Р71)
    private static MediaGatewayAudioCapabilities BuildAudioCapabilities() =>
        new([.. MediaGatewayAudioOps.All.Select(op =>
            new MediaGatewayAudioOpInfo(op, MediaGatewayAudioOps.AllowedEngines(op)))]);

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

    // Ролик снят, но больше потолка результата: отказ шлюза (502), а не сбой (500)
    private IActionResult ResultTooLarge() => StatusCode(StatusCodes.Status502BadGateway,
        new MediaGatewayErrorResponse(MediaGatewayErrorCodes.ResultTooLarge,
            $"Результат больше {MediaGatewayProtocol.MaxResultBytes / 1024 / 1024} МиБ — шлюз его не отдаёт"));

    private static string StateString(LocalImageState state) => state switch
    {
        LocalImageState.Queued => MediaGatewayProtocol.StateQueued,
        LocalImageState.Running => MediaGatewayProtocol.StateRunning,
        LocalImageState.Completed => MediaGatewayProtocol.StateCompleted,
        _ => MediaGatewayProtocol.StateFailed,
    };

    private static string VideoStateString(LocalVideoState state) => state switch
    {
        LocalVideoState.Queued => MediaGatewayProtocol.StateQueued,
        LocalVideoState.Running => MediaGatewayProtocol.StateRunning,
        LocalVideoState.Completed => MediaGatewayProtocol.StateCompleted,
        _ => MediaGatewayProtocol.StateFailed,
    };

    private static string AudioStateString(LocalAudioState state) => state switch
    {
        LocalAudioState.Queued => MediaGatewayProtocol.StateQueued,
        LocalAudioState.Running => MediaGatewayProtocol.StateRunning,
        LocalAudioState.Completed => MediaGatewayProtocol.StateCompleted,
        _ => MediaGatewayProtocol.StateFailed,
    };
}