using System.Text.Json.Serialization;
using ClaudeHomeServer.Services.ImageEditor.Threads;
namespace ClaudeHomeServer.Services.ImageEditor;

// REST-контракт редактора картинок (ADR-017, разделы 2, 4, 5, 7). Маршруты —
// api/projects/{projectId}/image-editor/*, см. ImageEditorController. Enum'ы уходят
// строками в camelCase (глобальный JsonStringEnumConverter хоста).

// ── Каталог: GET …/catalog ─────────────────────────────────────────────────────

// Provider = null — ни одного доступного поставщика: экран «Рисование не настроено»
public record ImageEditDefaultDto(string? Provider, string Model);

// У пункта «Авто» есть Modes и нет Caps; у конкретной модели наоборот.
// ManualOnly — модель берётся только явным выбором: «Авто» и быстрые действия её сами не подставляют (null — обычная)
public record ImageEditModelDto(
    string Id,
    string Label,
    IReadOnlyList<EditMode>? Modes,
    ImageEditCaps? Caps,
    ImageEditPriceHint? PriceHint,
    bool? ManualOnly = null);

// Available: false — поставщик заведён, но сейчас не отвечает (локальная видеокарта лежит):
// в списке он виден с пометкой «не отвечает», запуск на него даёт provider_unavailable
public record ImageEditProviderDto(
    string Key,
    string Label,
    string PriceUnit,
    IReadOnlyList<ImageEditModelDto> Models,
    bool Available = true);

// HeavyFileMb — порог «тяжёлого файла» для диалога сохранения (ImageEditor:HeavyFileMb,
// ADR-018 §9): больше — предложить сжатие, но не блокировать
public record ImageEditLimitsDto(int MaxFileMb, int MaxReferences, int MaxCount, int HeavyFileMb = 5);

// Reason — почему список поставщиков пуст (ImageEditCatalogReasons); null, если есть хоть один
public record ImageEditCatalogDto(
    ImageEditDefaultDto Default,
    IReadOnlyList<ImageEditProviderDto> Providers,
    ImageEditLimitsDto Limits,
    string? Reason = null);

public static class ImageEditCatalogReasons
{
    // Ни fal, ни Higgsfield не настроены
    public const string NoProviderConfigured = "no_provider_configured";
    // Подсистема картинок выключена тумблером Subsystems:images:Enabled
    public const string SubsystemDisabled = "subsystem_disabled";
}

// ── Котировка: POST …/quote ────────────────────────────────────────────────────

// Назначение персонажа на лицо (ADR-028, этап 3): Face — номер лица (с 1),
// CharacterSlug — персонаж, которого ставят на это лицо
public sealed record FaceAssignment(int Face, string CharacterSlug);

// Цель подстановки персонажей на лица (ADR-028, этап 3): VersionId — версия нити,
// FacesKey — детерминирован по байтам версии (сверка), Faces — назначения «лицо → персонаж».
// Этап 2 — частный случай Faces.Count == 1; этап 3 — до MaxFacePasses = 2
public sealed record FaceTarget(string VersionId, string FacesKey, IReadOnlyList<FaceAssignment> Faces);

// Выбор человека (поставщик + модель или «auto» с режимом) и признаки запроса.
// HasAnnotations — стрелки, рамки, подписи на холсте (кисть сюда не входит — это HasMask);
// Removal — запрос просит стереть отмеченное (фронт считает так же, как EditIntent.IsRemoval).
// Ничего не тратит.
public record ImageEditQuoteRequest(
    string Provider,
    string Model,
    EditMode Mode,
    ImageEditOp Op,
    int Count,
    bool HasMask,
    int References = 0,
    bool HasCharacter = false,
    int? Width = null,
    int? Height = null,
    bool HasAnnotations = false,
    bool Removal = false,
    // Чат и ревизия контекста (ADR-023 §Д2.1): с ContextRevision сервер берёт References, HasCharacter,
    // Width/Height из стора контекста, а эти поля тела игнорирует; ревизия устарела — 409 context_changed
    string? SessionId = null,
    long? ContextRevision = null,
    // Желание формата этого запуска (ADR-025): генерация и «Дорисовать»; правка — «Как у исходника».
    // Действующий формат под модель считает сервер (MediaFormatResolver), а не клиент
    ClaudeHomeServer.Services.Media.MediaFormat? Format = null,
    // Заполняет сервер перед обращением к драйверу котировки; из тела запроса игнорируется
    ClaudeHomeServer.Services.Media.ResolvedFormat? Resolved = null,
    // Подстановка персонажа на лицо (ADR-028, этап 3): при наличии — запуск считает как
    // обычную локальную правку (бесплатно, ETA правки). Персонаж задаётся внутри FaceTarget.Faces;
    // верхний CharacterSlug при FaceTarget не требуется — прислан вместе с FaceTarget, это двусмысленный вход
    FaceTarget? FaceTarget = null,
    string? CharacterSlug = null,
    // Текст запроса для авто-выбора локальных моделей (надпись, люди, фото); без него выбор идёт по операции
    string? Prompt = null);

// Source: ImageEditEstimateSources.*; Amount = null — «цена станет известна после запуска».
// EtaSeconds и QueueLength — у поставщика без цены (локальные модели, Unit = free): время
// запуска по таблице замеров и длина общей очереди GPU в момент котировки
public record ImageEditEstimateDto(double? Amount, string Unit, bool Approx, string Source,
    int? EtaSeconds = null, int? QueueLength = null);

// Model — уже развёрнутая модель (не «auto»): запуск исполняет ровно эту пару.
// ExpectedSeconds — для процентов на фронте: у поставщиков процентов нет.
public record ImageEditQuoteDto(
    string QuoteId,
    string Provider,
    string Model,
    ImageEditEstimateDto Estimate,
    DateTime ExpiresAt,
    int? ExpectedSeconds,
    // Строки исполнителей для «Чем» строки и панели контекста (ADR-023 §Д2.1, Р2); null — котировка без контекста
    IReadOnlyList<Protocol.ExecutorRowDto>? Executors = null,
    // Действующий формат запуска (ADR-025): то, что уйдёт в модель и учтено в цене; null — «Как у модели»
    ClaudeHomeServer.Services.Media.ResolvedFormat? Format = null,
    // Число проходов (ADR-028, этап 3): N = число лиц в faceTarget; null — обычная правка.
    // UI показывает «N прохода» (шаг 16); для N > 1 вариантов ровно 1.
    // null (обычная правка) не пишется в JSON: без атрибута клиент видел бы «facePasses: null»
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    int? FacePasses = null,
    // Почему «Авто» выбрало эту модель («Авто → Klein: в запросе надпись»); null — модель названа явно
    // или поставщик выбор не объясняет
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    string? RouteReason = null);

public static class ImageEditEstimateSources
{
    public const string Provider = "provider";
    public const string Catalog = "catalog";
    public const string History = "history";
    public const string Unknown = "unknown";
}

// ── Задача: POST …/jobs, GET/DELETE …/jobs/{jobId} ─────────────────────────────

// То, что контроллер собрал из multipart: байты уже прочитаны, пути образцов из проекта
// уже разрешены через SafePath.Join. Вертикаль ProjectManager не видит.
// Один проход подстановки (ADR-028, этап 3): лицо, персонаж, маска, кроп, образцы.
// Проходы идут по возрастанию номера лица; каждый собирается заново из СВОЕГО персонажа
// (фото, LoRA, эталоны сходства), от прохода к проходу ничего не переносится. Character
// (Slug/Name/Description/Lora/FacePhotos) — персонаж прохода; References — его фото образцами.
public sealed record FacePass(
    int Face,
    ImageBytes Mask,
    LocalImageCrop? Crop,
    ImageBytes? KeepMask,
    CharacterRef Character,
    IReadOnlyList<ReferenceImage> References,
    ImageThreadFaceTarget ThreadFaceTarget,
    // Промпт прохода: имя персонажа подставляется (ADR-028, решение 12: «лицо персонажа «…»»)
    string Prompt);

// Character — подключённый персонаж; его фото уже лежат в References с ролью Character.
public record ImageEditJobInput(
    string QuoteId,
    string Prompt,
    string? MarksJson,
    ImageBytes? Source,
    ImageBytes? Mask,
    ImageBytes? Annotated,
    IReadOnlyList<ReferenceImage> References,
    string? SourcePath,
    CharacterRef? Character = null,
    // Возврат размера оригинала после скачивания (ADR-018 §9, п. 4)
    bool MatchSourceSize = true,
    // Чат нити, в которую запущена задача (ADR-019); null — запуск вне нити
    string? ChatSessionId = null,
    ImageEditInitiator Initiator = ImageEditInitiator.Human,
    // Шаг истории, с которого запущена правка: родитель шагов из её вариантов (ADR-018 §9)
    string? BaseStepId = null,
    // Пропорции результата («Дорисовать за края»): 1:1, 16:9, 9:16; null — на усмотрение драйвера
    string? AspectRatio = null,
    // Нить картинки чата ChatSessionId (ADR-019): её варианты станут версиями; null — запуск вне нити
    string? ThreadId = null,
    // Версия нити, от которой запущена правка (изменение 27.09 к ADR-019); null — вне нити
    string? BaseVersionId = null,
    // Подбор фото персонажа под сюжет (ADR-027 §7): выполняется в задаче перед драйвером, а не в
    // запуске; null — персонажа нет. Первый аргумент — порог уверенности ракурса:
    // CharacterPhotoPicker.LocalConfidentScore для local (MaxCharacterPhotos=1), int.MaxValue для
    // облака — у облака первым остаётся главное фото, как до подбора
    Func<int, CancellationToken, Task<CharacterPickOutcome>>? CharacterPicker = null,
    // Подстановка персонажа на лицо (ADR-028, этап 2): запись в нить для подписи карточки
    ClaudeHomeServer.Services.ImageEditor.Threads.ImageThreadFaceTarget? FaceTarget = null,
    // Кроп вокруг цели (ADR-028, решение 12): модель видит кроп, а не маску; null — обычный путь
    // (кисть, «удали», дорисовка). Отдельный канал, не метка в References
    LocalImageCrop? FaceCrop = null,
    // Маска «вне маски вернуть исходник» (ADR-028, решение 12): явный канал для подстановки на
    // лицо; null — драйвер берёт её из References по метке mask, как раньше
    ImageBytes? KeepMask = null,
    // Проходы подстановки (ADR-028, этап 3): N = число лиц. N = 1 — один элемент (те же данные,
    // что в FaceCrop/KeepMask/Character/References/FaceTarget); N > 1 — цепочка. null — обычная правка
    IReadOnlyList<FacePass>? FacePasses = null,
    // Стиль Krea 2 Turbo (Krea2Styles.Id); null — без стиля. Проверяет сборщик запуска
    string? Style = null,
    // Доводка версии Fibo 2.0 по JSON-описанию (Ш8); null — обычный запуск. Проверяет сборщик запуска
    ImageVglRefine? Refine = null)
{
    // Вход прохода подстановки (ADR-028, этап 3): поля прохода поверх базового входа. Единственная
    // точка подстановки — и для верхних полей N = 1 (сборщик), и для каждого прохода цепочки, —
    // поэтому проход по составу запроса не отличается от одиночного запуска на том же лице.
    // References — только фото персонажа прохода (с верхними не смешиваются); подбор фото у
    // проходов не выполняется
    public ImageEditJobInput ForPass(FacePass pass) => this with
    {
        Prompt = pass.Prompt,
        Mask = pass.Mask,
        KeepMask = pass.KeepMask,
        FaceCrop = pass.Crop,
        Character = pass.Character,
        References = pass.References,
        FaceTarget = pass.ThreadFaceTarget,
        CharacterPicker = null,
    };
}

// Photos — фото персонажа в новом порядке (null — порядок прежний); Launch — что записать в запуск нити
public sealed record CharacterPickOutcome(IReadOnlyList<ReferenceImage>? Photos, ImageThreadCharacter Launch);

public record ImageEditJobCreatedDto(string JobId);

public enum ImageEditJobStatus { Queued, Running, Downloading, Completed, Failed, Cancelled, Interrupted }

// Кто запустил задачу: человек в редакторе или агент чата
public enum ImageEditInitiator { Human, Agent }

// Variants — номера готовых вариантов (для …/jobs/{jobId}/variants/{n}).
// ChatSessionId — чат нити, в которую запущена задача (ADR-019); имя не SessionId,
// чтобы в событиях не столкнуться с ServerMessage.SessionId, по которому фронт роутит ленту.
public record ImageEditJobDto(
    string JobId,
    string ProjectId,
    ImageEditJobStatus Status,
    string Provider,
    string Model,
    IReadOnlyList<int> Variants,
    EditCost? Cost,
    EditOutcome? Outcome,
    bool? Charged,
    string? Error,
    int? QueuePosition,
    DateTime CreatedAt,
    string? ChatSessionId = null,
    ImageEditInitiator Initiator = ImageEditInitiator.Human,
    string? BaseStepId = null,
    // Пометка возврата размера (ImageEditSizeNotes.*); null — размер приведён или не требовался
    string? SizeNote = null,
    // Число вариантов и оценка котировки, по которой запущена задача: строка «Вы запустили …»
    // и карточка запуска в ленте
    int Count = 0,
    ImageEditEstimateDto? Estimate = null,
    // Нить картинки, в которую запущена задача (ADR-019); чат нити — ChatSessionId
    string? ThreadId = null,
    // Текущий прогон драйвера для полосы прогресса: номер (с 1), число, ETA прогона и сколько
    // он уже идёт по часам бэкенда (только в Running). Поставщик их не знает — null
    int? Run = null,
    int? Runs = null,
    int? EtaSeconds = null,
    int? RunElapsedSeconds = null,
    // Сходство лица с образцом персонажа по номеру варианта; null — персонажа нет или не считалось
    IReadOnlyDictionary<int, double>? Similarities = null,
    // Операция запуска (generate / edit / inpaint / outpaint / …), camelCase; null — запуск без
    // операции (обрезка, local-media)
    string? Op = null,
    // Итоги проходов подстановки по лицам (ADR-028, §9); null — не цепочка проходов
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    IReadOnlyList<FacePassChain.FacePassResult>? FaceResults = null,
    // Снимок очереди GPU ComfyUI (шаг 28): живой, только отображение; null — поставщик не знает
    // или задача вне локальных моделей. camelCase как соседние поля, null не пишется
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    ClaudeHomeServer.Services.Media.LocalGpuQueueInfo? Gpu = null,
    // JSON-описания Fibo 2.0 по номеру варианта (Ш8): только нитям — версия хранит своё; клиенту не уходят
    [property: JsonIgnore]
    IReadOnlyDictionary<int, ImageVglScene>? Scenes = null,
    // Модель, на которой задача идёт на самом деле (local: запасная Qwen вместо модели котировки);
    // null — драйвер ещё не сообщил или не подменяет модель, тогда верна Model
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    string? ActualModel = null,
    // Почему «Авто» выбрало модель котировки («Авто → MOSS: …»); null — модель названа явно
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    string? RouteReason = null);

public static class ImageEditSizeNotes
{
    public const string AspectMismatch = "Размер не приведён: другие пропорции";
}

// ── Сохранение: POST …/save, GET …/save/check ──────────────────────────────────

// Флага перезаписи нет по построению: результат всегда новым файлом (hero.v2.png).
// Mode = ImageEditSaveModes.*; null — прежнее поведение (NextVersion).
// NextVersion: SourcePath — правка файла проекта; Folder + FileName — «Нарисовать картинку».
// As («Сохранить как…», ADR-018 §5): Folder + FileName, расширение сервер ставит сам по
// формату; занятое имя — 409 name_taken с suggestion, а не тихий переход на номер.
// Источник — вариант задачи (JobId + Variant) ИЛИ шаг истории (StepId).
// Encode — перекодирование при записи; null — формат результата как есть.
public record ImageEditSaveRequest(
    string? JobId,
    int Variant,
    string? SourcePath,
    string? Folder,
    string? FileName,
    string? Mode = null,
    string? StepId = null,
    ImageEncodeSpec? Encode = null,
    // Нить картинки чата SessionId (ADR-019): после сохранения идёт за новым файлом
    string? SessionId = null,
    string? ThreadId = null);

public static class ImageEditSaveModes
{
    public const string NextVersion = "next-version";
    public const string As = "as";
}

// Path — относительный путь созданного файла от корня проекта
public record ImageEditSaveResultDto(string Path);

// Проверка имени на лету. Path — итоговый путь с расширением по формату; Taken — имя занято;
// Suggestion — ближайшее свободное имя (hero.v3.png), null — если свободно
public record SaveCheckResponse(string Path, bool Taken, string? Suggestion);

// ── Правки без ИИ: POST …/transform[?dryRun=true] (ADR-018 §9) ─────────────────

// База правки — ровно одно из трёх: файл проекта (Path), шаг истории (StepId) или вариант
// задачи (JobId + Variant). Вариант с пустым Ops — «применить вариант»: он становится шагом
// той же ленты, родитель — BaseStepId задачи
public record ImageTransformBase(string? Path = null, string? StepId = null, string? JobId = null, int? Variant = null);

public record ImageTransformRequest(
    ImageTransformBase Base,
    IReadOnlyList<ImageTransformOp> Ops,
    ImageEncodeSpec? Encode = null);

// StepId = null при dryRun: шаг не записан, посчитан только вес
public record ImageTransformResponse(string? StepId, int Width, int Height, long Bytes);

// ── Ошибки ─────────────────────────────────────────────────────────────────────

// Тело ошибки ручек: { error: "текст для человека", code: ImageEditErrorCodes.* }
public static class ImageEditErrorCodes
{
    // 409: поставщик не настроен или отключён админом — фронт перечитывает каталог
    public const string ProviderUnavailable = "provider_unavailable";
    // 400: модель не из каталога поставщика, число вариантов вне 1–4, битые входы
    public const string InvalidRequest = "invalid_request";
    // 404: котировка не найдена или истекла — фронт пересчитывает котировку
    public const string QuoteNotFound = "quote_not_found";
    // 404: задача не найдена или чужая (чужая неотличима от несуществующей)
    public const string JobNotFound = "job_not_found";
    // 404: шага истории нет, он истёк по TTL или чужой
    public const string StepNotFound = "step_not_found";
    // 403: LoRA вне пространства имён владельца (чужая или голое имя)
    public const string LoraNotVisible = "lora_not_visible";
    // 404: персонажа нет в проекте (или slug не проходит белый список)
    public const string CharacterNotFound = "character_not_found";
    // 400: явный список фото персонажа не прошёл проверку (чужое имя, дубль, ссылка)
    public const string CharacterPhotosInvalid = "character_photos_invalid";
    // 404: чата нет, он чужой или из другого проекта — неотличимо
    public const string ChatNotFound = "chat_not_found";
    // 404: нити картинки нет в этом чате (чужая неотличима от несуществующей)
    public const string ThreadNotFound = "thread_not_found";
    public const string VersionNotFound = "version_not_found";
    // 409: «Сохранить как…» на занятое имя; в теле ответа ещё suggestion — ближайшее свободное
    public const string NameTaken = "name_taken";
    // 409: запись нитей чата со старой revision; в теле ещё state — актуальное
    public const string RevisionConflict = "revision_conflict";
    // 429: потолок одновременных задач владельца или инстанса
    public const string TooManyJobs = "too_many_jobs";
    // 503: подсистема картинок выключена на этом сервере
    public const string Unavailable = "image_editor_unavailable";
    // 503: растра нет — подсистема картинок выключена, transform и запуск задач недоступны
    public const string RasterUnavailable = "raster_unavailable";
    // 409: ревизия контекста чата устарела (ADR-023 §Д2.1); в теле — свежий ChatContextDto
    public const string ContextChanged = "context_changed";
    // 409: список лиц версии изменился (facesKey не совпал); в теле — свежий ImageThreadFacesResponse
    public const string FacesChanged = "faces_changed";
    // 503: видеокарта занята долгой задачей (детекция лиц)
    public const string Busy = "busy";
    // 400: лица стоят слишком близко — закрасьте лицо кистью
    public const string FacesTooClose = "faces_too_close";
    // 400: лицо вне картинки
    public const string FaceOutOfFrame = "face_out_of_frame";
}

// Тело отказа по конкретному лицу (ADR-028, этап 3): прежние {error, code} плюс face — номер лица
// (N из списка лиц, 1-based, как ImageThreadFaceTarget.N), на котором отказ. Отказы без привязки
// к лицу этим телом не отвечают — у них поля face нет вовсе
public sealed record FaceRefusalResponse(string Error, string Code, int Face);

// Результат вызова шва: Value при успехе, иначе код ImageEditErrorCodes.* и текст
// Payload — тело отказа, если оно не {error, code}: у context_changed это свежий ChatContextDto
public record ImageEditCallResult<T>(T? Value, string? ErrorCode, string? Error, object? Payload = null)
{
    public static ImageEditCallResult<T> Ok(T value) => new(value, null, null);
    public static ImageEditCallResult<T> Fail(string code, string error) => new(default, code, error);
    public static ImageEditCallResult<T> Fail(string code, string error, object payload) => new(default, code, error, payload);
}
