namespace ClaudeHomeServer.Services.ImageEditor;

// Контракт драйвера правки картинок (ADR-017, раздел 2). Живёт рядом со старым
// IImageGenerator, а не вместо него: на старом держатся аватары и очередь догоняющей
// генерации. Отказ — результат с причиной (EditOutcome), а не пустой список: экрану
// ошибки нужно различать «сервис не ответил» и «не хватает кредитов». Исключение наружу
// летит только при отмене снаружи.
public interface IImageEditor
{
    // Ключ поставщика: "fal", "higgsfield" (тот же, что у IImageGenerator)
    string Key { get; }

    // Подпись поставщика в списке «Поставщик ▾»
    string Label { get; }

    // Единица цены поставщика: ImageEditPriceUnits.*. Своей валюты у AI Home нет.
    string PriceUnit { get; }

    // Поставщик доступен СЕЙЧАС: у fal задан ключ, у Higgsfield IHiggsfieldAccess.AccessToken()
    // != null, у локальных моделей ещё и ComfyUI отвечает. Запускать можно только доступного.
    bool Enabled { get; }

    // Поставщик заведён на этой машине, даже если сейчас лежит. Незарегистрированный в каталог
    // не попадает вовсе — это не ошибка и не 500; зарегистрированный, но недоступный виден
    // с пометкой, и явный выбор админа на него не подменяется соседом. У облачных «заведён» и
    // «доступен» — одно и то же (ключ есть — ходим); различаются только у локальных моделей
    bool Registered => Enabled;

    // Курируемый список моделей с возможностями. Пункт «Авто» сюда не входит — его
    // добавляет каталог (ImageEditCatalog.AutoModelId).
    IReadOnlyList<ImageEditModelInfo> Models { get; }

    // Разворот «Авто» в модель ВНУТРИ этого поставщика; null — поставщик так не умеет
    ImageEditModelInfo? PickModel(ImageEditOp op, EditMode mode, EditTraits traits);

    Task<ImageEditResult> RunAsync(ImageEditRequest req, IProgress<EditProgress> progress, CancellationToken ct);

    // Отмена у поставщика — лучшее усилие: у Higgsfield инструмента отмены нет, там false
    Task<bool> CancelRemoteAsync(string remoteId, CancellationToken ct);
}

// EnhanceFaces — быстрое действие «Улучшить лица» (локальные модели: FaceDetailer)
public enum ImageEditOp { Generate, Edit, Inpaint, Outpaint, RemoveBackground, Upscale, EnhanceFaces }

// camelCase-имя операции (generate / edit / inpaint / …). Нейтральный дом (шаг 28): рядом с
// ImageEditOp, чтобы и драйвер (Providers/) и исполнитель задач (Jobs/) не тянули друг на друга
public static class ImageEditOpNames
{
    public static string OpName(ImageEditOp op) => System.Text.Json.JsonNamingPolicy.CamelCase.ConvertName(op.ToString());
}

// «Авто / Быстрая / Точная правка / Фотореализм»; режим имеет смысл только при модели «Авто»
public enum EditMode { Auto, Fast, Precise, Photoreal }

// Канал маски у модели: Native — настоящий инпейнт, AsReference — маска уходит образцом
// с подписью «Точность границ ниже», Veil — место правки закрашивается серой вуалью на копии
// холста (модель маски не видит, ADR-028), None — модель маску не принимает
public enum MaskSupport { None, Native, AsReference, Veil }

public enum ReferenceRole { Character, Style, Object }

public enum EditOutcome { Ok, Failed, InsufficientCredits, Rejected, Cancelled, Unavailable }

public enum EditStage { Queued, Running, Downloading }

// HasAnnotations — на холсте есть стрелка, рамка или подпись: их видно только на размеченной
// копии, поэтому модели нужен канал образцов. Removal — запрос просит стереть отмеченное:
// чистый инпейнт по маске дорисовывает, а не стирает
// Prompt, SourceMegapixels и FaceSwap нужны только авто-выбору локальных моделей (LocalImageRouting):
// текст запроса (надпись в кавычках, люди, фото, вывеска), размер исходника правки в Мп (null —
// неизвестен или это генерация) и подстановка персонажа на лицо. Остальные поставщики их не читают
public record EditTraits(bool HasMask, int References, bool HasCharacter, bool HasAnnotations = false, bool Removal = false,
    string? Prompt = null, double? SourceMegapixels = null, bool FaceSwap = false);

// Выбор «Авто» с причиной для котировки и интерфейса («Авто → Klein: в запросе надпись»)
public record ImageRoute(ImageEditModelInfo Model, string Reason);

// Поставщик, умеющий объяснить выбор «Авто»; PickModel его Model и возвращает
public interface IImageEditRouter
{
    // category — ответ классификатора неоднозначных запросов (ImageRouteClassifier); null — только правила
    ImageRoute? Route(ImageEditOp op, EditMode mode, EditTraits traits, string? category = null);

    // Правила дошли до умолчания, а текст запроса есть — стоит спросить классификатор
    bool NeedsClassifier(ImageEditOp op, EditMode mode, EditTraits traits);
}

// Возможности МОДЕЛИ, а не поставщика: недоступные операции UI показывает серыми.
// SeparateMaskPass — кисть вместе со стрелками, рамками и подписями модель в одном запросе не
// отрабатывает (закрашенное остаётся), поэтому правка идёт в два запроса: сначала по маске,
// затем по пометкам поверх результата (ImageEditRequest.MaskPass). Драйвер такой модели
// обязан исполнить MaskPass, а котировка — посчитать лишнюю картинку.
public record ImageEditCaps(
    IReadOnlyList<ImageEditOp> Ops,
    MaskSupport Mask,
    int MaxReferences,
    int MaxCount,
    bool FaceByReferences,
    bool SeparateMaskPass = false,
    // Лимиты входа модели для автоуменьшения (ADR-018 §9): длинная сторона в px, площадь в Мп,
    // вес файла в МБ. null — лимита нет или он не курирован
    int? MaxInputSide = null,
    double? MaxInputMegapixels = null,
    double? MaxInputMb = null,
    // Потолок веса холста при подстановке на лицо (кроп) (ADR-028, Ш3): модель видит только кроп,
    // поэтому холст не пережимается до общего потолка загрузки. null — использовать MaxInputMb
    double? MaxCanvasMb = null,
    // Сколько фото персонажа модель берёт как ОДНОГО человека; null — все. Qwen-Image рисует по
    // человеку на каждое фото, и текст запроса это не лечит (живой прогон 2026-09-26)
    int? MaxCharacterPhotos = null,
    // То же при подстановке на лицо (кроп, ADR-028); null — как MaxCharacterPhotos. Klein подстановку
    // отдаёт Qwen-Image, а тот по пяти фото нарисовал бы пять человек
    int? MaxFaceCropPhotos = null,
    // Выходные пропорции, ступени и «Точно…» модели (ADR-025); null — модель размеров не сообщает:
    // «Как у модели», текущее поведение
    ClaudeHomeServer.Services.Media.MediaFormatCaps? Format = null,
    // Стили модели (Krea 2 Turbo, Ш4): плашки выбора в редакторе; id уходит в запуск как ImageEditRequest.Style.
    // null — у модели стилей нет
    IReadOnlyList<ImageEditStyle>? Styles = null);

public record ImageEditStyle(string Id, string Label);

// Ориентир цены для каталога; точная сумма — только в котировке
public record ImageEditPriceHint(double Amount, string Unit, string Per);

// ManualOnly — только явный выбор человека или агента: «Авто», умолчания и соседи при отказе модель не подставляют
public record ImageEditModelInfo(
    string Id,
    string Label,
    ImageEditCaps Caps,
    ImageEditPriceHint? PriceHint = null,
    bool ManualOnly = false);

public record ImageBytes(byte[] Bytes, string ContentType);

public record ReferenceImage(byte[] Bytes, string ContentType, ReferenceRole Role, string? Label);

// Поля дорисовки за края в пикселях по сторонам
public record OutpaintSpec(int Left, int Top, int Right, int Bottom)
{
    // Та же пропорция уже есть (или она не задана) — холст растёт в полтора раза по обеим сторонам
    private const double SameAspectTolerance = 0.01;

    // Поля под пропорцию «W:H» поровну с двух сторон: холст растёт только по недостающей стороне.
    // null — пропорция не читается
    public static OutpaintSpec? ForAspect(int width, int height, string? aspect)
    {
        if (width < 1 || height < 1) return null;
        double target;
        if (string.IsNullOrWhiteSpace(aspect))
        {
            target = (double)width / height;
        }
        else
        {
            var parts = aspect.Split(':');
            if (parts.Length != 2
                || !double.TryParse(parts[0], System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var aw)
                || !double.TryParse(parts[1], System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var ah)
                || !double.IsFinite(aw) || !double.IsFinite(ah) || aw <= 0 || ah <= 0)
                return null;
            target = aw / ah;
        }

        var current = (double)width / height;
        if (Math.Abs(current / target - 1) <= SameAspectTolerance)
            return Split(width / 2, height / 2);
        return current < target
            ? Split((int)Math.Round(height * target, MidpointRounding.AwayFromZero) - width, 0)
            : Split(0, (int)Math.Round(width / target, MidpointRounding.AwayFromZero) - height);
    }

    // Нечётный пиксель — правой и нижней стороне
    private static OutpaintSpec Split(int dx, int dy) => new(dx / 2, dy / 2, dx - dx / 2, dy - dy / 2);
}

public record CharacterRef(string Slug, string Name, string? Description, [property: System.Text.Json.Serialization.JsonIgnore] CharacterLora? Lora = null,
    // Все фото персонажа (не больше 10) для центроида сходства лица; в JSON не уходит
    [property: System.Text.Json.Serialization.JsonIgnore] IReadOnlyList<byte[]>? FacePhotos = null);

// MaskPass — предварительная правка по маске одним вариантом (ImageEditCaps.SeparateMaskPass):
// её результат становится исходником этого запроса. Instruction — просьба человека как есть, без
// ролей картинок и текста пометок: по ней драйвер без канала маски узнаёт стирание (EditIntent)
public record ImageEditRequest(
    ImageEditOp Op,
    string Prompt,
    ImageBytes? Source,
    ImageBytes? Mask,
    IReadOnlyList<ReferenceImage> References,
    int Count,
    string? AspectRatio,
    OutpaintSpec? Outpaint,
    string Model,
    CharacterRef? Character,
    ImageEditRequest? MaskPass = null,
    string? Instruction = null,
    // Действующий формат (ADR-025): ступень и размер, которые драйвер переводит в параметры модели;
    // AspectRatio остаётся производным от него (откат и старые вызовы)
    ClaudeHomeServer.Services.Media.ResolvedFormat? Format = null,
    // Кроп вокруг цели (ADR-028, решение 12): модель видит кроп, а не маску; null — обычный путь
    LocalImageCrop? FaceCrop = null,
    // Маска «вне маски вернуть исходник» (ADR-028, решение 12): явный канал подстановки на лицо;
    // null — драйвер берёт её из References по метке mask, как раньше
    ImageBytes? KeepMask = null,
    // Метка происхождения прогона (шаг 28): владелец, чат и тяжёлый ли — для LocalJobOrigin;
    // заполняет исполнитель (ImageEditJobService) из задачи, драйверы без задачи (тесты) — null
    string? OwnerId = null,
    string? SessionId = null,
    bool Heavy = false,
    // Связь с источником (шаг 2, журнал истории): проект и job_id задачи редактора — для LocalJobOrigin
    string? ProjectId = null,
    string? SourceJobId = null,
    // Стиль Krea 2 Turbo (id из Krea2Styles); null — без стиля. Остальные драйверы поле не читают
    string? Style = null,
    // Доводка версии Fibo 2.0 по JSON-описанию (Ш8): только Generate драйвера local; null — обычный запуск
    ImageVglRefine? Refine = null);

// Similarity — сходство лица с образцом персонажа (0..1); null — не считалось. Scene — JSON-описание,
// по которому Fibo 2.0 нарисовала вариант (Ш8); null — у модели его нет
public record EditedImage(byte[] Bytes, string ContentType, double? Similarity = null, ImageVglScene? Scene = null);

// JSON-описание сцены Fibo 2.0 (VGL, Ш8), по которому нарисована версия. Seed и размер холста — чтобы
// доводка перерисовала её тем же сидом на том же холсте
public sealed record ImageVglScene(string Json, long Seed, int Width, int Height);

// Доводка: сцена версии-основы и одно изменение (Field — ключ Fibo2VglFields, Value — новое значение)
public sealed record ImageVglRefine(ImageVglScene Scene, string Field, string Value);

// Сумма в единицах поставщика (ImageEditPriceUnits.*)
public record EditCost(double Amount, string Unit);

// Run/Runs — номер текущего прогона (с 1) и их число, EtaSeconds — ожидаемое время прогона;
// заполняет только драйвер, который это знает (local), остальные оставляют null.
// Ready — варианты, готовые прямо сейчас (скачан прогон): исполнитель отдаёт их в нить, не дожидаясь
// остальных. Итоговый ImageEditResult.Images всё равно несёт ВСЕ варианты по порядку.
// Gpu — живой снимок очереди GPU ComfyUI (шаг 28): только отображение, в статус запуска, траты
// и журналы не идёт; null — поставщик не знает или задача вне локальных моделей, заполняет
// драйвер, который его знает (local).
// Model — id модели, на которой прогон идёт на самом деле (local: LocalImageModels.Effective — запуск мог
// уйти на запасную Qwen); null — драйвер не подменяет модель котировки
public record EditProgress(EditStage Stage, int? QueuePosition = null, int? Run = null, int? Runs = null,
    int? EtaSeconds = null, IReadOnlyList<EditedImage>? Ready = null,
    ClaudeHomeServer.Services.Media.LocalGpuQueueInfo? Gpu = null, string? Model = null);

// Charged: true — списано, false — точно не списано, null — неизвестно («Списание
// уточняется у сервиса»)
public record ImageEditResult(
    EditOutcome Outcome,
    IReadOnlyList<EditedImage> Images,
    EditCost? ActualCost,
    bool? Charged,
    string? RemoteId,
    string? Error);

public static class ImageEditPriceUnits
{
    public const string Usd = "usd";
    public const string Credits = "credits";
    // Локальные модели: денег нет, вместо цены — время и очередь
    public const string Free = "free";
}
