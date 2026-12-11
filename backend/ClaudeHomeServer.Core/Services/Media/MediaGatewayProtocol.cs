using System.Text.Json.Nodes;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.ImageEditor;

namespace ClaudeHomeServer.Services.Media;

// Протокол медиа-шлюза (ADR-044): единственный контракт между нашим боевым инстансом
// (шлюз) и площадкой-клиентом (RR). Обе стороны пишутся от этого файла; DTO-только,
// поведения нет. Шлюз — не прокси перед ComfyUI: граф, пути и prompt_id через интернет
// не ходят, наружу отдаются только операции байтовых швов ILocalImageMedia (v1),
// ILocalVideoMedia и ILocalAudioMedia (v2).
//
// Байтовые швы те же, что у редакторов: входы — байты холста, образцов, кадров и звука,
// выход — байты файлов результата. Имена полей не несут ни графа, ни пути, ни prompt_id;
// id задачи шлюза — собственная нумерация, соответствие «id → prompt_id» знает только шлюз.
public static class MediaGatewayProtocol
{
    /// <summary>
    /// Версия протокола; едет в health и capabilities, несовпадение — отказ клиента.
    /// v2 добавила заявки видео и звука и роль файла в результате; заявка картинок v1
    /// не менялась — клиент картинок работает на v2 без правок.
    /// </summary>
    public const string Version = "2";

    /// <summary>
    /// Версии, которые клиент принимает в окне перехода v1→v2: «1» — развёрнутый клиент и
    /// шлюз v1, «2» — текущая. Строгое равенство одной версии гасит развёрнутую сторону при
    /// любом порядке раскатки: новый шлюз не проходит ProbeAsync старого клиента, и картинки
    /// на площадке гаснут. Порядок раскатки — ADR-044 §9: клиент → шлюз v2 → сужение проверки.
    /// </summary>
    public static readonly IReadOnlyList<string> AcceptedVersions = ["1", Version];

    /// <summary>Входит ли версия шлюза в окно совместимости клиента.</summary>
    public static bool IsVersionAccepted(string? version) => version == "1" || version == Version;

    /// <summary>
    /// Потолок тела запроса: 64 МиБ под редактор с образцами (холст + до 16 картинок,
    /// base64 раздувает тело на треть). Выше — 413 body_too_large.
    /// </summary>
    public const int MaxRequestBytes = 64 * 1024 * 1024;

    /// <summary>
    /// Потолок результата видео: 64 МиБ (base64 в ответе раздувает ролик на треть). Больше —
    /// 502 result_too_large, а не 500: слишком тяжёлый ролик — это отказ шлюза, а не сбой.
    /// </summary>
    public const int MaxResultBytes = 64 * 1024 * 1024;

    // Места применения (kind заявки): аватар персоны и редактор картинок.
    // Значения совпадают с ImagePlaces (Images) и ImagePlaceKeys (Core).
    public const string KindPersonaAvatar = "persona-avatar";
    public const string KindImageEditor = ImagePlaceKeys.ImageEditor;

    // Типы моделей заявки (§Д2): разрешённые типы живут на ключе инсталляции. У заявки
    // картинок поле MediaType осталось, но принимает только image: видео и звук едут
    // отдельными заявками v2 (свои ручки /v1/video/jobs и /v1/audio/jobs). В заявке картинок не-картинка — 400
    // («тип не разрешён для ключа», если выключен; «не принимается в заявке картинок», если включён)
    public const string MediaTypeImage = "image";
    public const string MediaTypeVideo = "video";
    public const string MediaTypeAudio = "audio";

    // Разбор типа заявки: null/пусто — изображение (умолчание v1); незнакомое значение — отказ
    public static bool TryParseMediaType(string? value, out string type)
    {
        type = string.IsNullOrWhiteSpace(value) ? MediaTypeImage : value.Trim().ToLowerInvariant();
        return type is MediaTypeImage or MediaTypeVideo or MediaTypeAudio;
    }

    // Операции — строковые имена LocalImageOp (по-английски, wire-формат протокола)
    public const string OpGenerate = "generate";
    public const string OpEdit = "edit";
    public const string OpFaceDetail = "faceDetail";

    // Статус GET /v1/health: готовность ДВИЖКА, а не связи — админ-проверка связи
    // разводит эти два факта (POST api/admin/local-media/check)
    public const string HealthOk = "ok";
    public const string HealthUnavailable = "unavailable";

    // Состояния задачи в ответе опроса — строковые имена LocalImageState
    public const string StateQueued = "queued";
    public const string StateRunning = "running";
    public const string StateCompleted = "completed";
    public const string StateFailed = "failed";

    // Разбор операции запроса: незнакомое значение — отказ валидации (К3), а не умолчание
    public static bool TryParseOp(string? op, out LocalImageOp parsed)
    {
        switch (op)
        {
            case OpGenerate: parsed = LocalImageOp.Generate; return true;
            case OpEdit: parsed = LocalImageOp.Edit; return true;
            case OpFaceDetail: parsed = LocalImageOp.FaceDetail; return true;
            default: parsed = default; return false;
        }
    }
}

// Коды ошибок шлюза (тело MediaGatewayErrorResponse.Code). Различать причины отказа
// клиенту полезно («ключ отозван» ≠ «очередь занята»), но не более: детали инсталляции
// и стенда в коде ошибки нет.
public static class MediaGatewayErrorCodes
{
    /// <summary>Тело не прошло валидацию DTO: операция или модель вне списка, потолки Count/Images, длинный промпт.</summary>
    public const string InvalidRequest = "invalid_request";

    /// <summary>Тело больше MaxRequestBytes.</summary>
    public const string BodyTooLarge = "body_too_large";

    /// <summary>Ключ инсталляции неверен или отозван (401).</summary>
    public const string Unauthorized = "unauthorized";

    /// <summary>Задача с таким id чужая или несуществующая (404, не 403: чужое не подтверждаем).</summary>
    public const string NotFound = "not_found";

    /// <summary>Очередь инсталляции или ComfyUI переполнены — «попробуй позже» (429).</summary>
    public const string Busy = "busy";

    /// <summary>Частота запросов по ключу превышена (429).</summary>
    public const string RateLimited = "rate_limited";

    /// <summary>Сбой на стороне шлюза при обработке запроса (503): «медиа-сервер недоступен» (ADR-044 §5).</summary>
    public const string ServiceUnavailable = "service_unavailable";

    /// <summary>Результат больше MaxResultBytes (502): ролик снят, но по контракту не отдаётся.</summary>
    public const string ResultTooLarge = "result_too_large";
}

// Ошибочный ответ шлюза: код из MediaGatewayErrorCodes и сообщение по-русски для человека
public sealed record MediaGatewayErrorResponse(string Code, string Message);

// GET /v1/health — живость стенда и версия протокола; ключ проверяется
public sealed record MediaGatewayHealthResponse(string Status, string Version);

// GET /v1/capabilities — что шлюз умеет: модели картинок (id из LocalImageModels),
// операции (строки MediaGatewayProtocol.Op*) и таблица замеров ETA.
// Eta заполняет шлюз из своей таблицы замеров (ILocalImageMedia.EtaSeconds): клиент
// строит по ней оценку до постановки, после — берёт ETA из опроса задачи.
// Video — секция v2 (М3): модели видео с их возможностями и таблица ETA; Audio — секция
// v2 (М5): операции звука и допустимые значения engine. null у шлюза v1 и в ответе
// старого клиента картинок не мешает (поле опционально)
public sealed record MediaGatewayCapabilitiesResponse(
    string Version,
    IReadOnlyList<string> Models,
    IReadOnlyList<string> Ops,
    IReadOnlyList<MediaGatewayEtaEntry> Eta,
    MediaGatewayVideoCapabilities? Video = null,
    MediaGatewayAudioCapabilities? Audio = null);

// Строка таблицы ETA: оценка времени прогона (модель, операция, число входных картинок,
// число вариантов)
public sealed record MediaGatewayEtaEntry(string Model, string Op, int Images, int Count, int EtaSeconds);

// ── v2: возможности видео (М3) ───────────────────────────────────────────────
// Белый список моделей видео — единый источник capabilities (эта секция), валидации заявки
// и таблицы ETA. Модель наружу — id LocalVideoModels; FirstFrameRequired — без первого кадра
// модель не снимает (i2v), TextToVideo — снимает по тексту (первый кадр необязателен),
// LastFrameSupported — берёт последний кадр, Seconds — допустимые длительности, Sizes —
// ключи поля Size, Sound — ролик всегда со звуком (поле Sound заявки на это не влияет)
public sealed record MediaGatewayVideoModelInfo(
    string Model,
    bool FirstFrameRequired,
    bool TextToVideo,
    bool LastFrameSupported,
    IReadOnlyList<int> Seconds,
    IReadOnlyList<string> Sizes,
    bool Sound);

// Строка ETA видео: (модель, длительность, размер) → секунды прогона
public sealed record MediaGatewayVideoEtaEntry(string Model, int Seconds, string Size, int EtaSeconds);

// Секция видео в GET /v1/capabilities
public sealed record MediaGatewayVideoCapabilities(
    IReadOnlyList<MediaGatewayVideoModelInfo> Models,
    IReadOnlyList<MediaGatewayVideoEtaEntry> Eta);

// ── v2: возможности звука (М5) ──────────────────────────────────────────────
// Строка операции звука: op — строка MediaGatewayAudioOps, engines — допустимые значения
// args.engine (пусто — операция движка не принимает). Список движков — единственный источник
// и для capabilities, и для валидации заявки: NC-модель YuE2 (engine=yue2) в нём не значится
// (решение Р71, ADR-044 §9)
public sealed record MediaGatewayAudioOpInfo(string Op, IReadOnlyList<string> Engines);

// Секция звука в GET /v1/capabilities
public sealed record MediaGatewayAudioCapabilities(IReadOnlyList<MediaGatewayAudioOpInfo> Ops);

// GET /v1/queue — обезличенный снимок очереди: длина общая (с чужими прогонами),
// живость стенда и с какого момента лежит, позиции ТОЛЬКО задач этой инсталляции.
// Чужие задачи, владельцы и промпты в снимок не попадают
public sealed record MediaGatewayQueueSnapshot(
    int? QueueLength,
    bool Alive,
    DateTime? DownSince,
    IReadOnlyList<int> OwnPositions);

// POST /v1/jobs — зеркало LocalImageRequest БЕЗ Lora, путей, графа и Origin:
// происхождение выставляет сам шлюз, клиенту Origin не доверяем.
// Images — байты (в JSON base64): у Edit первая — холст, дальше образцы; у Generate
// необязательные образцы; у FaceDetail ровно одна. Aspect — ключ таблицы размеров
// («1:1», «16:9» …), null — по холсту или 1:1. Маски — те же, что у шва (Erase/Keep/Veil,
// только Edit). FaceReferences — фото эталона персонажа (узел сходства графа правки);
// в энкодер модели не идут. Width/Height — размер холста в пикселях, null — по Aspect.
// Model — id из LocalImageModels, null — Qwen «качественно»; Kind — место применения.
// MediaType — тип модели заявки (§Д2): null — image. В v2 видео и звук едут отдельными
// заявками (MediaGatewayVideoSubmitRequest, MediaGatewayAudioSubmitRequest), поэтому
// video/audio в заявке картинок не принимаются (400 invalid_request)
public sealed record MediaGatewayJobSubmitRequest(
    string Op,
    string Prompt,
    IReadOnlyList<byte[]> Images,
    string? Aspect,
    int Count,
    long? Seed = null,
    byte[]? EraseMask = null,
    byte[]? KeepMask = null,
    byte[]? VeilMask = null,
    int? Width = null,
    int? Height = null,
    IReadOnlyList<byte[]>? FaceReferences = null,
    string? Model = null,
    string Kind = MediaGatewayProtocol.KindImageEditor,
    string? MediaType = null);

// POST /v1/jobs — ответ постановки: id задачи ШЛЮЗА (не prompt_id ComfyUI)
public sealed record MediaGatewayJobSubmitResponse(string Id);

// GET /v1/jobs/{id} — опрос: состояние (строки MediaGatewayProtocol.State*), позиция
// в очереди, ETA и ошибка. Файлы результата здесь не ездят — отдельная ручка результата
public sealed record MediaGatewayJobStatusResponse(
    string Id,
    string State,
    int? QueuePosition = null,
    int? EtaSeconds = null,
    string? Error = null);

// GET /v1/jobs/{id}/result — результат задачи: байты вариантов. Similarity — сходство
// лица с эталоном (0..1), null — не считалось или лицо не найдено
public sealed record MediaGatewayJobResultResponse(string Id, IReadOnlyList<MediaGatewayResultFile> Files);

// Один файл результата: байты и тип содержимого. Role — роль файла среди результатов
// (main, stem:*, subtitles, midi, … — имена LocalAudioRoles; null — main): у звука файлов
// несколько. HasSound, Width и Height — только у видео, у картинок и звука null
public sealed record MediaGatewayResultFile(
    string ContentType,
    byte[] Bytes,
    double? Similarity = null,
    string? Role = null,
    bool? HasSound = null,
    int? Width = null,
    int? Height = null);

// ── v2: видео и звук (ADR-044 §9) ───────────────────────────────────────────
// Отдельные заявки на видео и звук. Наружу идут операции готовых швов ILocalVideoMedia
// и ILocalAudioMedia: граф, пути и prompt_id в DTO не едут, кадры, звук и видео —
// только байтами. Заявка картинок (MediaGatewayJobSubmitRequest) не менялась.

// POST /v1/video/jobs — зеркало LocalVideoRequest БЕЗ Origin и служебного Fast:
// промпт, кадры байтами, длительность, размер, модель, seed, звук. FirstFrame может быть
// null только у t2v-моделей (Kandinsky 6 Lite, LTX-2.5) — у остальных обязателен, это
// проверяет валидация шлюза по модели. LastFrame берут только модели с узлом last_frame.
// Sound — null: по возможностям модели (MiniMax H3 снимает со звуком всегда).
public sealed record MediaGatewayVideoSubmitRequest(
    string Prompt,
    byte[]? FirstFrame = null,
    byte[]? LastFrame = null,
    int Seconds = 5,
    string Size = "full",
    string? Model = null,
    long? Seed = null,
    bool? Sound = null);

// GET /v1/video/jobs/{id} — состояние, прогресс (Percent 0..1) и результат видео ОДНИМ
// ответом: ролик один, отдельной ручки результата у видео нет (у картинок — есть, их
// вариантов несколько). Files — null, пока задача не завершена; Role — main (null),
// HasSound/Width/Height — из файла шва. Слишком большой ролик — 502 result_too_large
public sealed record MediaGatewayVideoJobStatusResponse(
    string Id,
    string State,
    int? QueuePosition = null,
    int? EtaSeconds = null,
    double? Percent = null,
    string? Error = null,
    IReadOnlyList<MediaGatewayResultFile>? Files = null);

// POST /v1/audio/jobs — операции ILocalAudioMedia (ADR-021). Op — строка из
// MediaGatewayAudioOps; Args — параметры операции, ключи проверяются белым списком на
// операцию (значения и пределы — исполнением local-media). Входы — байтами: Audio
// (исходный звук) и Video (mp4 для video-to-audio). Reference, Clips, VoiceModel и
// VoiceIndex в v2 НЕ объявлены: клон голоса, образец мастеринга, обучение голоса и
// RVC ждут решения по биометрии и вне версии.
public sealed record MediaGatewayAudioSubmitRequest(
    string Op,
    string? Prompt = null,
    JsonObject? Args = null,
    byte[]? Audio = null,
    byte[]? Video = null);

// GET /v1/audio/jobs/{id} — состояние, позиция в очереди и ошибка. Файлов здесь нет:
// у звука их несколько (стемы, субтитры, midi), они едут отдельной ручкой результата
// (MediaGatewayJobResultResponse, как у картинок); сумма файлов ограничена MaxResultBytes —
// больше 502 result_too_large
public sealed record MediaGatewayAudioJobStatusResponse(
    string Id,
    string State,
    int? QueuePosition = null,
    int? EtaSeconds = null,
    string? Error = null);

// Белые списки звука v2. Имена операций — wire-формат шлюза; ключи Args — ровно те,
// что читает сборка local-media (LocalMediaService.BuildAudioGraphAsync). Ключ вне
// списка операции — отказ валидации (400 invalid_request), а не умолчание; ссылки на
// входы (audio, reference, audios, voice_model, voice_index) в Args не принимаются —
// их место занимают байты запроса.
public static class MediaGatewayAudioOps
{
    public const string Speech = "speech";
    public const string MusicGenerate = "music-generate";
    public const string MusicEdit = "music-edit";
    public const string Separate = "separate";
    public const string Transcribe = "transcribe";
    public const string Enhance = "enhance";
    public const string ToMidi = "to-midi";
    public const string Sfx = "sfx";
    public const string VideoToAudio = "video-to-audio";

    /// <summary>Все операции звука v2 — по этому списку шлюз собирает capabilities.</summary>
    public static readonly IReadOnlyList<string> All =
    [
        Speech, MusicGenerate, MusicEdit, Separate, Transcribe, Enhance, ToMidi, Sfx, VideoToAudio,
    ];

    private static readonly IReadOnlySet<string> KnownOps =
        new HashSet<string>(All, StringComparer.Ordinal);

    private static readonly IReadOnlySet<string> None = new HashSet<string>(StringComparer.Ordinal);

    private static readonly IReadOnlyList<string> NoEngines = [];

    // Допустимые значения args.engine по операции — единственный источник и для capabilities,
    // и для валидации заявки. YuE2 (engine=yue2, CC BY-NC 4.0) наружу не идёт (решение Р71,
    // ADR-044 §9); speech оставлен только qwen: у chatterbox и moss голос задаёт образец
    // reference, а он вне v2, — такие движки без образца недостижимы по смыслу
    private static readonly IReadOnlyDictionary<string, IReadOnlyList<string>> EnginesByOp =
        new Dictionary<string, IReadOnlyList<string>>(StringComparer.Ordinal)
        {
            [Speech] = ["qwen"],
            [MusicGenerate] = ["ace", "minimax"],
            [MusicEdit] = ["ace"],
            [Sfx] = ["moss", "mmaudio"],
            [VideoToAudio] = ["foley-xl", "foley-xxl", "mmaudio"],
        };

    // Ключи Args по операции. speech — без reference_text: расшифровка образца нужна только
    // клону, а клон вне v2. music-generate и music-edit — без abc: партитура есть только у
    // YuE2, а NC-модели наружу не идут (решение Р71). enhance — без reference: эталон
    // мастеринга (mode=master) вне v2. video-to-audio и sfx — подсказка едет полем Prompt.
    private static readonly IReadOnlyDictionary<string, IReadOnlySet<string>> ArgsByOp =
        new Dictionary<string, IReadOnlySet<string>>(StringComparer.Ordinal)
        {
            [Speech] = Set("text", "engine", "language", "voice", "speaker", "expressiveness"),
            [MusicGenerate] = Set("engine", "lyrics", "duration_seconds", "language", "bpm", "key"),
            [MusicEdit] = Set("task", "engine", "lyrics", "strength", "track", "tracks", "start_seconds", "end_seconds"),
            [Separate] = Set("mode", "format"),
            [Transcribe] = Set("language"),
            [Enhance] = Set("mode", "model"),
            [ToMidi] = None,
            [Sfx] = Set("engine", "duration_seconds"),
            [VideoToAudio] = Set("engine"),
        };

    /// <summary>Разбор операции звука: незнакомое значение — отказ валидации, а не умолчание.</summary>
    public static bool TryParse(string? op, out string parsed)
    {
        parsed = op?.Trim() ?? "";
        return KnownOps.Contains(parsed);
    }

    /// <summary>Ключи Args, разрешённые операции; для незнакомой операции — пустой набор.</summary>
    public static IReadOnlySet<string> AllowedArgs(string op) =>
        ArgsByOp.TryGetValue(op ?? "", out var args) ? args : None;

    /// <summary>Входит ли ключ Args в белый список операции.</summary>
    public static bool IsArgAllowed(string op, string key) => AllowedArgs(op).Contains(key);

    /// <summary>Допустимые значения args.engine операции; пусто — операция движка не принимает.</summary>
    public static IReadOnlyList<string> AllowedEngines(string op) =>
        EnginesByOp.TryGetValue(op ?? "", out var engines) ? engines : NoEngines;

    /// <summary>Входит ли значение engine в белый список операции.</summary>
    public static bool IsEngineAllowed(string op, string engine) => AllowedEngines(op).Contains(engine);

    private static IReadOnlySet<string> Set(params string[] keys) =>
        new HashSet<string>(keys, StringComparer.Ordinal);
}
