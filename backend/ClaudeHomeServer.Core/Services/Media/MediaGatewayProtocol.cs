using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.ImageEditor;

namespace ClaudeHomeServer.Services.Media;

// Протокол медиа-шлюза v1 (ADR-044): единственный контракт между нашим боевым инстансом
// (шлюз) и площадкой-клиентом (RR). Обе стороны пишутся от этого файла; DTO-только,
// поведения нет. Шлюз — не прокси перед ComfyUI: граф, пути и prompt_id через интернет
// не ходят, наружу отдаются только операции байтового шва ILocalImageMedia.
//
// Байтовый шов тот же, что у редактора: входы — байты холста и образцов, выход — байты
// вариантов. Имена полей не несут ни графа, ни пути, ни prompt_id; id задачи шлюза —
// собственная нумерация, соответствие «id → prompt_id» знает только шлюз.
public static class MediaGatewayProtocol
{
    /// <summary>Версия протокола; едет в health и capabilities, несовпадение — отказ клиента.</summary>
    public const string Version = "1";

    /// <summary>
    /// Потолок тела запроса: 64 МиБ под редактор с образцами (холст + до 16 картинок,
    /// base64 раздувает тело на треть). Выше — 413 body_too_large.
    /// </summary>
    public const int MaxRequestBytes = 64 * 1024 * 1024;

    // Места применения (kind заявки): аватар персоны и редактор картинок.
    // Значения совпадают с ImagePlaces (Images) и ImagePlaceKeys (Core).
    public const string KindPersonaAvatar = "persona-avatar";
    public const string KindImageEditor = ImagePlaceKeys.ImageEditor;

    // Типы моделей заявки (§Д2): разрешённые типы живут на ключе инсталляции. v1 исполняет
    // только изображения; video и audio зарезервированы — поле в заявке есть, шлюз отвечает
    // 400 («тип не разрешён для ключа», если выключен; «зарезервирован», если включён)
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
}

// Ошибочный ответ шлюза: код из MediaGatewayErrorCodes и сообщение по-русски для человека
public sealed record MediaGatewayErrorResponse(string Code, string Message);

// GET /v1/health — живость стенда и версия протокола; ключ проверяется
public sealed record MediaGatewayHealthResponse(string Status, string Version);

// GET /v1/capabilities — что шлюз умеет: модели картинок (id из LocalImageModels),
// операции (строки MediaGatewayProtocol.Op*) и таблица замеров ETA.
// Eta заполняет шлюз из своей таблицы замеров (ILocalImageMedia.EtaSeconds): клиент
// строит по ней оценку до постановки, после — берёт ETA из опроса задачи
public sealed record MediaGatewayCapabilitiesResponse(
    string Version,
    IReadOnlyList<string> Models,
    IReadOnlyList<string> Ops,
    IReadOnlyList<MediaGatewayEtaEntry> Eta);

// Строка таблицы ETA: оценка времени прогона (модель, операция, число входных картинок,
// число вариантов)
public sealed record MediaGatewayEtaEntry(string Model, string Op, int Images, int Count, int EtaSeconds);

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
// MediaType — тип модели заявки (§Д2): null — image; video/audio зарезервированы под
// будущие ручки — сейчас шлюз их отвергает, а ключ может их не разрешать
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

// Один файл результата: байты и тип содержимого
public sealed record MediaGatewayResultFile(string ContentType, byte[] Bytes, double? Similarity = null);