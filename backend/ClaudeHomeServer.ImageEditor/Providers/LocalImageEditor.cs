using System.Text.RegularExpressions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Media;

namespace ClaudeHomeServer.Services.ImageEditor;

// Поставщик «Локальные модели» (ADR-018, раздел «Локальные модели»): FLUX 3 Klein, Qwen-Image 2.1 и
// FaceDetailer в ComfyUI на своей видеокарте через Core-шов ILocalImageMedia — вертикаль Images
// модулю не видна. Денег нет: котировка — ноль в единицах free плюс время по таблице замеров и
// длина очереди GPU. Доступен всем; нет шва (Images выключена) или тумблера LocalMedia:Enabled —
// поставщик не заведён и скрыт в каталоге, а лежащий ComfyUI — лишь «недоступен» (IImageEditor.Registered).
//
// Канала маски у Qwen-Image нет: маска и размеченная копия уходят образцами с ролями в запросе
// (MaskSupport.AsReference), порядок картинок задаёт EditRequestComposer. Исключение — «удали»
// кистью: маску-образец модель не понимает (живой прогон 2026-09-26: стёрла фон, а отмеченное
// оставила), поэтому область маски закрашивается на холсте серым, и модель заменяет серое фоном.
// Стирание идёт одним холстом, без образцов и размеченной копии — на копии виден стираемый
// предмет. Варианты правки и генерации идут прогонами по очереди, по одному на вариант: общая
// очередь ComfyUI не забивается ожиданиями одного человека, а каждый готовый вариант сразу уходит
// отчётом EditProgress.Ready. Граф ComfyWorkflows при этом не трогается — он общий с MCP-инструментом
// local_generate_image, где batch_size остаётся.
public sealed class LocalImageEditor(ILocalImageMedia? media, IMediaGpuYieldGate? gpuGate = null,
    IConfiguration? config = null, ILogger<LocalImageEditor>? log = null) : IImageEditor, IImageEditQuoter, IImageEditRouter
{
    public const string ProviderKey = "local";

    // Таблица «Авто»: секция LocalMedia:Routing на лету, без неё или при ошибке — LocalImageRouting.Table
    private readonly LocalImageRoutingSource _routing = new(config, Catalog, log);
    // Qwen Turbo (8 шагов) — умолчание авто-выбора; FLUX 3 Klein и Qwen «качественно» (25 шагов) — по выбору
    public const string FluxKlein = LocalImageModels.Klein;
    public const string MiniMaxH3Image = LocalImageModels.H3Image;
    public const string Fibo2Dev = LocalImageModels.Fibo2;
    public const string Fibo2Turbo = LocalImageModels.Fibo2Turbo;
    public const string Krea2Turbo = LocalImageModels.Krea2Turbo;
    public const string MossImage = LocalImageModels.Moss;
    public const string QwenImage = LocalImageModels.Quality;
    public const string QwenImageTurbo = LocalImageModels.Turbo;
    public const string IdeogramNf4 = LocalImageModels.IdeogramNf4;
    public const string Ben3 = LocalImageModels.Ben3;
    public const string FaceDetailer = "face-detailer";

    // Потолок одного запуска с ожиданием очереди: четыре варианта правки ≈4 мин, плюс чужие прогоны
    private static readonly TimeSpan JobCeiling = TimeSpan.FromMinutes(20);

    // Потолок картинок одного прогона графа правки (ComfyWorkflows.MaxEditImages): холст и образцы
    public const int MaxImages = 16;

    internal TimeSpan PollInterval { get; set; } = TimeSpan.FromSeconds(2);
    internal TimeSpan Ceiling { get; set; } = JobCeiling;

    // Сколько задание ждёт конца хода локальной LLM, делящей с ComfyUI видеокарту (IMediaGpuYieldGate).
    // Срок вышел — задание всё равно уходит: лучше оборвать долгий ход, чем держать картинку вечно.
    public static readonly TimeSpan MaxWaitForLlmTurn = TimeSpan.FromMinutes(10);
    internal TimeSpan LlmTurnWait { get; set; } = MaxWaitForLlmTurn;

    public string Key => ProviderKey;
    public string Label => "Локальные модели";
    public string PriceUnit => ImageEditPriceUnits.Free;
    public bool Enabled => media?.Available == true;
    public bool Registered => media?.Configured == true;
    // Модель воркера без установки на стенде не показывается: пустой пункт, который не запускается, хуже его отсутствия
    public IReadOnlyList<ImageEditModelInfo> Models =>
        [.. Catalog.Where(m => !LocalImageModels.NeedsInstall(m.Id) || media?.Installed(m.Id) == true)];

    // Формат (ADR-025): рекомендованные размеры Qwen-Image по пропорциям — зеркало
    // ComfyWorkflows.ImageSizes (Images; модулю он не виден, расхождение ловит MediaFormatDriversTests.Размеры_Qwen_в_каталоге_совпадают_с_ComfyWorkflows).
    // Размер один на пропорцию — «Высокое» и «Макс» серые. «Точно…» только у генерации (холст правки —
    // исходник): кратно 16 (латент VAE 8× и патчи 2×2), потолок — как у лимита входа каталога.
    public static readonly IReadOnlyDictionary<string, FormatSize> QwenSizes = new Dictionary<string, FormatSize>(StringComparer.Ordinal)
    {
        ["1:1"] = new(1328, 1328),
        ["16:9"] = new(1664, 928),
        ["9:16"] = new(928, 1664),
        ["4:3"] = new(1472, 1104),
        ["3:4"] = new(1104, 1472),
        ["3:2"] = new(1584, 1056),
        ["2:3"] = new(1056, 1584),
    };

    private static readonly MediaFormatCaps QwenFormat = FormatOf("Qwen-Image 2.1");

    // Klein держит до 4 Мп, но остаёмся на сетке Qwen (~1,7 Мп): размеры и «Точно…» те же
    private static readonly MediaFormatCaps KleinFormat = FormatOf("FLUX 3 Klein");

    private static MediaFormatCaps FormatOf(string label) => new(label,
        [.. QwenSizes.Keys],
        [new FormatTierSpec(FormatTier.Standard, "~1,7 Мп", QwenSizes)],
        new ExactSizeSpec(Step: 16, MinSide: 256, MaxSide: 1664, MaxMegapixels: 1.8),
        null, "один размер ~1,7 Мп");

    // MiniMax-H3-Image: родная площадь 2048² — таблица Qwen, приведённая к ней (зеркало
    // ComfyWorkflows.H3ImageSizes); «Высокое» — родные ~16 Мп из карточки модели (4096², 5472×3072…).
    // Стороны кратны 32 (шаблон ComfyUI: «scale to multiple» 32)
    public static readonly IReadOnlyDictionary<string, FormatSize> H3Sizes = new Dictionary<string, FormatSize>(StringComparer.Ordinal)
    {
        ["1:1"] = new(2048, 2048),
        ["16:9"] = new(2752, 1536),
        ["9:16"] = new(1536, 2752),
        ["4:3"] = new(2368, 1760),
        ["3:4"] = new(1760, 2368),
        ["3:2"] = new(2496, 1664),
        ["2:3"] = new(1664, 2496),
    };

    public static readonly IReadOnlyDictionary<string, FormatSize> H3SizesHigh = new Dictionary<string, FormatSize>(StringComparer.Ordinal)
    {
        ["1:1"] = new(4096, 4096),
        ["16:9"] = new(5472, 3072),
        ["9:16"] = new(3072, 5472),
        ["4:3"] = new(4736, 3552),
        ["3:4"] = new(3552, 4736),
        ["3:2"] = new(5024, 3360),
        ["2:3"] = new(3360, 5024),
    };

    private static readonly MediaFormatCaps H3Format = new("MiniMax H3 Image",
        [.. H3Sizes.Keys],
        [new FormatTierSpec(FormatTier.Standard, "~4 Мп", H3Sizes), new FormatTierSpec(FormatTier.High, "~16 Мп", H3SizesHigh)],
        new ExactSizeSpec(Step: 32, MinSide: 512, MaxSide: 6272, MaxMegapixels: 16.8));

    // Fibo 2.0, Krea 2 и MOSS-Image — на ~1 Мп (Fibo выше теряет послушность): обученные размеры узла TextEncodeFibo2 —
    // зеркало ComfyWorkflows.OneMegapixelSizes (сверка в тестах). «Точно…» — кратно 16 в пределах ~1,2 Мп
    public static readonly IReadOnlyDictionary<string, FormatSize> OneMegapixelSizes = new Dictionary<string, FormatSize>(StringComparer.Ordinal)
    {
        ["1:1"] = new(1024, 1024),
        ["16:9"] = new(1424, 800),
        ["9:16"] = new(800, 1424),
        ["4:3"] = new(1152, 864),
        ["3:4"] = new(864, 1152),
        ["3:2"] = new(1248, 832),
        ["2:3"] = new(832, 1248),
    };

    private static readonly MediaFormatCaps Fibo2Format = OneMegapixelFormat("Fibo 2.0");

    private static MediaFormatCaps OneMegapixelFormat(string label) => new(label,
        [.. OneMegapixelSizes.Keys],
        [new FormatTierSpec(FormatTier.Standard, "~1 Мп", OneMegapixelSizes)],
        new ExactSizeSpec(Step: 16, MinSide: 256, MaxSide: 2048, MaxMegapixels: 1.2),
        null, "один размер ~1 Мп");

    // Только генерация по тексту: образцов, масок и персонажа эти модели не берут (их запуск ушёл бы
    // на Qwen), поэтому в каталоге у них одна операция
    private static ImageEditModelInfo TextOnlyModel(string id, string label, string formatLabel) =>
        new(id, label,
            new ImageEditCaps([ImageEditOp.Generate], MaskSupport.None,
                MaxReferences: 0, MaxCount: 4, FaceByReferences: false, Format: OneMegapixelFormat(formatLabel)),
            new ImageEditPriceHint(0, ImageEditPriceUnits.Free, "image"));

    // Krea 2 Turbo (Ш4): генерация по тексту, девять стилевых LoRA плашками и один образец с ролью
    // «стиль» (LoRA ostris). Образцы других ролей и всё, кроме генерации, шов отдаёт Qwen
    private static ImageEditModelInfo Krea2Model() =>
        new(Krea2Turbo, "Krea 2 Turbo — эстетика, 8 шагов",
            new ImageEditCaps([ImageEditOp.Generate], MaskSupport.None,
                MaxReferences: 15, MaxCount: 4, FaceByReferences: false, Format: OneMegapixelFormat("Krea 2 Turbo"),
                Styles: [.. Krea2Styles.All.Select(s => new ImageEditStyle(s.Id, s.Label))]),
            new ImageEditPriceHint(0, ImageEditPriceUnits.Free, "image"));

    // Ideogram NF4: проверен только квадрат 768×768 (A/B 10.12) — одна пропорция и одна ступень, без «Точно…».
    // Объявлен до Catalog: статические поля инициализируются по порядку текста
    private static readonly MediaFormatCaps IdeogramFormat = new("Ideogram 4.6 NF4", ["1:1"],
        [new FormatTierSpec(FormatTier.Standard, "768×768", new Dictionary<string, FormatSize>(StringComparer.Ordinal)
        {
            ["1:1"] = new(768, 768),
        })],
        null, null, "только 768×768");

    // Генерация — до 4 вариантов, прогон на вариант; правка — до 16 картинок всего (холст и 15 образцов).
    // Возможности у Klein те же, что у Qwen: маски, дорисовку, подстановку на лицо и больше 10 картинок
    // он отдаёт Qwen «качественно» (LocalImageModels.NeedsQwen), отказа человек не видит. Персонажа
    // Klein берёт сам, по пяти фото как одного человека; Qwen — по одному (иначе рисует толпу)
    private static readonly IReadOnlyList<ImageEditModelInfo> Catalog =
    [
        QwenModel(QwenImageTurbo, "Qwen-Image 2.1 Turbo — быстро", QwenFormat, 1),
        QwenModel(FluxKlein, "FLUX 3 Klein — текст и точная правка", KleinFormat, LocalImageModels.KleinCharacterPhotos),
        QwenModel(QwenImage, "Qwen-Image 2.1 — качественно", QwenFormat, 1),
        QwenModel(MiniMaxH3Image, "MiniMax H3 Image — детали и 4K", H3Format, LocalImageModels.H3ImageCharacterPhotos),
        // Fibo 2.0 (2026-11-12): веса CC BY-NC — только некоммерческое использование. Turbo — правка за
        // 4 шага; генерацию по тексту Bria для неё не заявляет (замер: путает предметы), поэтому без Generate
        QwenModel(Fibo2Dev, "Fibo 2.0 — состав сцены и текст, некоммерч.", Fibo2Format, 1),
        new(Fibo2Turbo, "Fibo 2.0 Turbo — быстрая правка, некоммерч.",
            new ImageEditCaps([ImageEditOp.Edit, ImageEditOp.Inpaint, ImageEditOp.Outpaint],
                MaskSupport.Veil,
                MaxReferences: 15, MaxCount: 4, FaceByReferences: true, MaxCharacterPhotos: 1,
                MaxFaceCropPhotos: 1, Format: Fibo2Format),
            new ImageEditPriceHint(0, ImageEditPriceUnits.Free, "image")),
        // Krea 2 Turbo и MOSS-Image (2026-11-12): только генерация по тексту
        Krea2Model(),
        TextOnlyModel(MossImage, "MOSS-Image — надписи и вёрстка", "MOSS-Image"),
        new(FaceDetailer, "Улучшить лица",
            new ImageEditCaps([ImageEditOp.EnhanceFaces], MaskSupport.None, MaxReferences: 0, MaxCount: 1, FaceByReferences: false),
            new ImageEditPriceHint(0, ImageEditPriceUnits.Free, "image")),
        // Только ручной выбор (решение Андрея 10.12), «Авто» и быстрые действия их не подставляют; в каталоге — только при
        // установке на стенде. Ideogram NF4 — проверенный профиль A/B: генерация 768×768 и правка одной картинки словами,
        // лицензия некоммерческая. BEN3 — отдельный вариант «Убрать фон» на CPU (PNG с альфой), прежний «Убрать фон» не меняется
        new(IdeogramNf4, "Ideogram 4.6 NF4 — надписи, некоммерч.",
            new ImageEditCaps([ImageEditOp.Generate, ImageEditOp.Edit], MaskSupport.None,
                MaxReferences: 0, MaxCount: 4, FaceByReferences: false, MaxCharacterPhotos: 0, Format: IdeogramFormat),
            new ImageEditPriceHint(0, ImageEditPriceUnits.Free, "image"), ManualOnly: true),
        new(Ben3, "BEN3 — убрать фон на CPU",
            new ImageEditCaps([ImageEditOp.RemoveBackground], MaskSupport.None, MaxReferences: 0, MaxCount: 1, FaceByReferences: false),
            new ImageEditPriceHint(0, ImageEditPriceUnits.Free, "image"), ManualOnly: true),
    ];

    private static ImageEditModelInfo QwenModel(string id, string label, MediaFormatCaps format, int characterPhotos) =>
        new(id, label,
            new ImageEditCaps([ImageEditOp.Generate, ImageEditOp.Edit, ImageEditOp.Inpaint, ImageEditOp.Outpaint],
                MaskSupport.Veil,
                MaxReferences: 15, MaxCount: 4, FaceByReferences: true, MaxCharacterPhotos: characterPhotos,
                MaxFaceCropPhotos: 1, Format: format),
            new ImageEditPriceHint(0, ImageEditPriceUnits.Free, "image"));

    // Авто-выбор — по таблице LocalImageRouting.Table (одно место: после оценки слепых листов меняется
    // только она). Умолчание — Qwen Turbo (решение Андрея 2026-10-22: скорость важнее). Fibo Dev и H3 в
    // «Авто» не участвуют. Ручной выбор модели главнее: до PickModel он не доходит (QuoteAsync)
    public ImageEditModelInfo? PickModel(ImageEditOp op, EditMode mode, EditTraits traits) => Route(op, mode, traits)?.Model;

    public ImageRoute? Route(ImageEditOp op, EditMode mode, EditTraits traits, string? category = null)
    {
        if (op == ImageEditOp.EnhanceFaces)
            return new ImageRoute(Catalog.First(m => m.Id == FaceDetailer), "улучшение лиц");
        var route = LocalImageRouting.Pick(_routing.Table, Catalog, op, traits, category);
        return route is null ? null : route with { Reason = LocalImageRouting.Describe(route.Model, route.Reason) };
    }

    public bool NeedsClassifier(ImageEditOp op, EditMode mode, EditTraits traits) =>
        LocalImageRouting.NeedsClassifier(_routing.Table, Catalog, op, traits);

    // ── Котировка ────────────────────────────────────────────────────────────────

    public int? ExpectedSeconds(ImageEditModelInfo model) =>
        media?.EtaSeconds(model.Id == FaceDetailer ? LocalImageOp.FaceDetail : LocalImageOp.Edit, 1, 1, QwenVariant(model.Id));

    // Id модели каталога → вариант шва; у FaceDetailer варианта нет
    private static string? QwenVariant(string id) => id == FaceDetailer ? null : id;

    public async Task<ImageEditEstimateDto> EstimateAsync(
        ImageEditModelInfo model, ImageEditQuoteRequest request, CancellationToken ct)
    {
        if (media is null || !media.Available)
            throw new ImageEditProviderUnavailableException("Локальные модели сейчас недоступны");
        var queue = await media.QueueLengthAsync(ct)
            ?? throw new ImageEditProviderUnavailableException("Локальная видеокарта не отвечает (ComfyUI недоступен)");
        return new ImageEditEstimateDto(0, ImageEditPriceUnits.Free, false, ImageEditEstimateSources.Provider,
            EtaSeconds: Eta(model, request), QueueLength: queue);
    }

    // Время всех вариантов: и генерация, и правка идут прогоном на вариант
    private int? Eta(ImageEditModelInfo model, ImageEditQuoteRequest request)
    {
        var count = Math.Max(1, request.Count);
        if (model.Id == FaceDetailer) return media!.EtaSeconds(LocalImageOp.FaceDetail, 1, 1);
        // Картинок в запросе: холст, размеченная копия, маска, образцы и фото персонажа (по
        // MaxCharacterPhotos модели) — фронт считает в References только образцы, фото добавляет сервер
        var images = request.References + (request.HasAnnotations ? 1 : 0) + (request.HasMask ? 1 : 0)
                     + (request.HasCharacter ? model.Caps.MaxCharacterPhotos ?? 1 : 0);
        var variant = EtaVariant(model.Id, request, images);
        if (request.Op == ImageEditOp.Generate)
            return media!.EtaSeconds(LocalImageOp.Generate, 1, images, variant) * count;
        return media!.EtaSeconds(LocalImageOp.Edit, 1, images + 1, variant) * count;
    }

    // Модель, на которой запуск пойдёт на самом деле, — грубо, по признакам котировки: точный
    // выбор делает шов (LocalImageModels.Effective) по готовому запросу. Персонаж Klein не уводит,
    // а Fibo 2.0 — уводит: LoRA персонажа обучены под Qwen. Krea 2 и MOSS-Image любую картинку
    // на входе (образец, маску, персонажа) отдают Qwen
    private static string EtaVariant(string id, ImageEditQuoteRequest request, int images)
    {
        if (LocalImageModels.TextOnly(id))
        {
            // Единственный образец без маски и персонажа — вероятно «стиль по образцу» Krea 2 (роли котировка не видит)
            if (id == Krea2Turbo && request.Op == ImageEditOp.Generate && !request.HasMask && !request.HasCharacter
                && request.References == 1 && !request.HasAnnotations)
                return id;
            return request.Op != ImageEditOp.Generate || images > 0 || request.HasMask ? QwenImage : id;
        }
        var toQwen = (LocalImageModels.TakesCharacterByPhotos(id) || LocalImageModels.IsFibo2(id))
                     && (request.HasMask
                         || request.Op is ImageEditOp.Inpaint or ImageEditOp.Outpaint
                         || images + 1 > LocalImageModels.MaxImagesOf(id)
                         || (LocalImageModels.IsFibo2(id) && request.HasCharacter));
        return toQwen ? QwenImage : id;
    }

    // ── Запуск ───────────────────────────────────────────────────────────────────

    public async Task<ImageEditResult> RunAsync(ImageEditRequest req, IProgress<EditProgress> progress, CancellationToken ct)
    {
        if (media is null) return Fail(EditOutcome.Unavailable, "Локальные модели недоступны на этом сервере");

        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(Ceiling);
        var token = timeout.Token;

        var references = req.References.Select(r => r.Bytes).ToList();
        LocalImageRequest run;
        int runs;
        switch (req.Op)
        {
            // BEN3 — отдельный вариант «Убрать фон»: только явным выбором модели, другого локального удаления фона нет
            case ImageEditOp.RemoveBackground:
                if (req.Model != Ben3)
                    return Fail(EditOutcome.Rejected, "Локально фон убирает только BEN3 — выберите её явно в «Чем».");
                if (req.Source is null) return Fail(EditOutcome.Failed, "Нет исходной картинки");
                run = new LocalImageRequest(LocalImageOp.Edit, "", [req.Source.Bytes], null, 1, Model: Ben3);
                runs = 1;
                break;
            // Ideogram NF4 — только проверенный профиль: генерация по тексту и правка одной картинки словами
            case ImageEditOp.Generate or ImageEditOp.Edit when req.Model == IdeogramNf4:
                if (IdeogramRefusal(req) is { } refusal) return Fail(EditOutcome.Rejected, refusal);
                run = req.Op == ImageEditOp.Generate
                    ? new LocalImageRequest(LocalImageOp.Generate, req.Prompt, [], null, 1, Model: IdeogramNf4)
                    : new LocalImageRequest(LocalImageOp.Edit, req.Prompt, [req.Source!.Bytes], null, 1, Model: IdeogramNf4);
                runs = Math.Clamp(req.Count, 1, 4);
                break;
            case ImageEditOp.EnhanceFaces:
                if (req.Source is null) return Fail(EditOutcome.Failed, "Нет исходной картинки");
                // FaceDetailer образец не принимает: с персонажем в контексте лицо перерисуется «с нуля»
                // и сходство потеряется — честный отказ до постановки в очередь
                if (req.Character is not null)
                    return Fail(EditOutcome.Failed,
                        "Улучшить лица перерисует лицо без образца — сходство с персонажем пропадёт. " +
                        "Уберите персонажа из строки контекста, если всё равно нужно.");
                run = new LocalImageRequest(LocalImageOp.FaceDetail, "", [req.Source.Bytes], null, 1);
                runs = 1;
                break;
            case ImageEditOp.Generate when req.Refine is { } refine:
                // Доводка Fibo 2.0 (Ш8): JSON версии переписывается под одно поле и рисуется её сидом на её холсте
                if (req.Model != Fibo2Dev) return Fail(EditOutcome.Failed, "Доводку по JSON-описанию рисует только Fibo 2.0");
                run = new LocalImageRequest(LocalImageOp.Generate, req.Prompt, [], null, 1, Seed: refine.Scene.Seed,
                    Width: refine.Scene.Width, Height: refine.Scene.Height, Model: Fibo2Dev,
                    Vgl: refine.Scene.Json, VglChange: new LocalVglChange(refine.Field, refine.Value));
                runs = 1;
                break;
            case ImageEditOp.Generate:
                // Холст генерации по тексту не нужен: берутся только образцы человека. Прогон на
                // вариант и без образцов: первый вариант виден сразу, а не после всей пачки
                // Krea 2 Turbo: один образец с ролью «стиль» — «стиль по образцу», иначе стилевая LoRA по плашке
                var styleRef = req.Model == Krea2Turbo && req.Character is null
                               && req.References is [{ Role: ReferenceRole.Style }];
                run = new LocalImageRequest(LocalImageOp.Generate, WithTrigger(req.Prompt, req), references, req.AspectRatio, 1,
                    Width: req.Format?.Width, Height: req.Format?.Height, Lora: LoraOf(req), FaceReferences: req.Character?.FacePhotos, Model: req.Model,
                    KreaStyle: req.Model == Krea2Turbo && !styleRef ? Krea2Styles.Find(req.Style)?.Id : null, StyleReference: styleRef);
                if (IsKlein(run))
                    run = run with { Prompt = KleinCharacterPrompt(req) ?? req.Prompt, Lora = null };
                runs = Math.Clamp(req.Count, 1, 4);
                break;
            case ImageEditOp.Edit or ImageEditOp.Inpaint
                when req.Source is not null && EraseMaskOf(req) is { } eraseMask:
                // Стирание клеится по маске (KeepMask): вне мазка — исходник, а не перерисованный
                // холст (дефект f0903cb5: без склейки модель меняла 99,8 % пикселей вне 30 px от мазка)
                run = new LocalImageRequest(LocalImageOp.Edit, ErasePrompt(req.Instruction), [req.Source.Bytes], null, 1,
                    EraseMask: eraseMask, KeepMask: req.KeepMask?.Bytes ?? KeepMaskOf(req), Model: req.Model);
                runs = Math.Clamp(req.Count, 1, 4);
                break;
            case ImageEditOp.Outpaint:
            {
                if (req.Source is null) return Fail(EditOutcome.Failed, "Нет исходной картинки");
                // Поля — явные или под пропорцию запроса; холст расширяет адаптер, граф — шаблон правки
                var size = ImageDimensions.Read(req.Source.Bytes);
                var spec = req.Outpaint ?? (size is { } s ? OutpaintSpec.ForAspect(s.Width, s.Height, req.AspectRatio) : null);
                if (spec is null) return Fail(EditOutcome.Failed, "Не удалось посчитать поля дорисовки");
                // Холст один, без образцов: образец с другой пропорцией сбил бы модель с полей
                run = new LocalImageRequest(LocalImageOp.Edit, OutpaintPrompt(req.Instruction), [req.Source.Bytes],
                    null, 1, Pad: new LocalImagePad(spec.Left, spec.Top, spec.Right, spec.Bottom), Model: req.Model);
                runs = Math.Clamp(req.Count, 1, 4);
                break;
            }
            case ImageEditOp.Edit or ImageEditOp.Inpaint:
                if (req.Source is null) return Fail(EditOutcome.Failed, "Нет исходной картинки");
                // Вуаль (ADR-028, решение 12): Qwen-Image перерисовывает белую маску-образец,
                // поэтому место правки уходит серой вуалью (VeilMask) на копии холста, а не образцом.
                // Исключения: подстановка на лицо (модель видит кроп, а не вуаль) и путь с
                // размеченной копией (вуаль там не проверена — вуаль не включаем, как раньше AsReference)
                run = new LocalImageRequest(LocalImageOp.Edit, WithTrigger(req.Prompt, req), [req.Source.Bytes, .. references], null, 1,
                    KeepMask: req.KeepMask?.Bytes ?? KeepMaskOf(req),
                    Crop: req.FaceCrop,
                    VeilMask: VeilMaskOf(req),
                    Lora: LoraOf(req), FaceReferences: req.Character?.FacePhotos, Model: req.Model);
                if (IsKlein(run))
                    run = run with { Prompt = req.Prompt, Lora = null };
                runs = Math.Clamp(req.Count, 1, 4);
                break;
            default:
                return Fail(EditOutcome.Failed, "Локальные модели так не умеют");
        }
        // Метка происхождения прогона (шаг 28): владелец, чат, вид=картинка, операция, тяжёлый ли.
        // Данные у движка есть из задачи (ImageEditJobService кладёт их в запрос); без задачи (тесты) — null.
        // Связь с источником (шаг 2): источник=image-editor, проект и job_id задачи
        if (req.OwnerId is { } owner)
            run = run with { Origin = new LocalJobOrigin(owner, req.SessionId, "image",
                ImageEditOpNames.OpName(req.Op), req.Heavy,
                ProjectId: req.ProjectId, Source: LocalJobOrigin.SourceImageEditor, SourceJobId: req.SourceJobId) };
        // Обрезать нельзя: молча пропал бы персонаж или образец — честный отказ до очереди
        if (run.Images.Count > MaxImages)
            return Fail(EditOutcome.Failed,
                $"Локальная модель берёт не больше {MaxImages} картинок за раз, а в запросе {run.Images.Count} " +
                "(исходник, пометки, маска, образцы и фото персонажа). Уберите лишние образцы");

        var images = new List<EditedImage>();
        var tickets = new List<string>();
        string? current = null;
        try
        {
            // Локальная LLM чата (провайдер с YieldsGpuToMedia) делит видеокарту с ComfyUI: задание,
            // отданное посреди её хода, выгрузило бы модель и оборвало ход. Ждём конца таких ходов —
            // задание тем временем в очереди (Queued); отмена задания прерывает и ожидание.
            if (gpuGate is { HasActiveTurns: true })
                await gpuGate.WaitForQuietAsync(LlmTurnWait, token);
            for (var i = 0; i < runs; i++)
            {
                // Fibo 2.0 с расширителем VGL: сид прогона — наш, он ложится в память версии вместе с описанием
                var seed = run.Seed ?? (WritesVgl(run) ? Random.Shared.NextInt64(1, 1L << 50) : (long?)null);
                var submitted = await media.SubmitAsync(run with { Seed = seed }, token);
                if (submitted.Ticket is not { } ticket)
                {
                    var error = submitted.Error ?? "Локальная видеокарта не приняла задачу";
                    // Часть вариантов уже готова — отдаём их, а не выбрасываем
                    if (images.Count > 0) break;
                    return Fail(submitted.Busy ? EditOutcome.Unavailable : EditOutcome.Failed, error);
                }
                current = ticket;
                tickets.Add(ticket);
                var at = new EditProgress(EditStage.Queued, submitted.QueuePosition, i + 1, runs, submitted.EtaSeconds,
                    Model: LocalImageModels.Effective(run) ?? req.Model);
                progress.Report(at);

                var done = await WaitAsync(ticket, at, progress, token);
                current = null;
                if (done.State == LocalImageState.Failed)
                {
                    if (images.Count > 0) break;
                    return new ImageEditResult(EditOutcome.Failed, [], Free, false, RemoteId(tickets),
                        "Локальная модель не справилась: " + (done.Error ?? "ComfyUI завершил задачу ошибкой"));
                }
                // Доводка, после которой описание не изменилось, рисует ту же картинку: дубль версии не нужен
                // (проверка 12.11: «зимний лес» фоном интерьера расширитель вписать не смог и вернул JSON как был)
                if (req.Refine is { } same && done.Files.Count > 0 && done.Files.All(f => f.Vgl == same.Scene.Json))
                    return new ImageEditResult(EditOutcome.Failed, [], Free, false, RemoteId(tickets),
                        $"Описание сцены не изменилось: модель не нашла, куда вписать «{same.Value}». Сформулируйте иначе " +
                        "или выберите другое поле");
                // Готовый прогон уходит в отчёт сразу: вариант становится версией, не дожидаясь остальных
                List<EditedImage> ready = [.. done.Files.Select(f => new EditedImage(f.Bytes, f.ContentType, f.Similarity,
                    SceneOf(f, seed)))];
                images.AddRange(ready);
                progress.Report(at with { Stage = EditStage.Downloading, QueuePosition = null, Ready = ready });
            }
        }
        catch (OperationCanceledException)
        {
            // Задачу, ещё ждущую в очереди, снимаем: чужое время GPU она не займёт
            if (current is not null) await media.CancelAsync(current, CancellationToken.None);
            if (ct.IsCancellationRequested) throw;
            if (images.Count == 0)
                return new ImageEditResult(EditOutcome.Failed, [], Free, false, RemoteId(tickets),
                    $"Локальная видеокарта не успела за {Ceiling.TotalMinutes:0} минут — очередь занята");
        }

        return images.Count == 0
            ? new ImageEditResult(EditOutcome.Failed, [], Free, false, RemoteId(tickets), "Локальная модель не вернула картинок")
            : new ImageEditResult(EditOutcome.Ok, images, Free, false, RemoteId(tickets), null);
    }

    // Что Ideogram NF4 не проверила в A/B: образцы, персонаж, маски, подстановка лица, доводка. Отказ, а не подмена моделью
    internal static string? IdeogramRefusal(ImageEditRequest req)
    {
        if (req.Op == ImageEditOp.Edit && req.Source is null) return "Нет исходной картинки";
        return req.References.Count > 0 || req.Character is not null || req.Mask is not null || req.KeepMask is not null
               || req.FaceCrop is not null || req.Refine is not null
            ? "Ideogram 4.6 NF4 проверена только на генерации по тексту и правке одной картинки словами — без образцов, " +
              "персонажа и маски. Уберите их из строки контекста или выберите другую модель."
            : null;
    }

    // Граф Fibo 2.0 Dev без картинок пишет JSON-описание сцены (расширитель VGL или доводка) — Ш8
    private static bool WritesVgl(LocalImageRequest run) =>
        run.Op == LocalImageOp.Generate && run.Images.Count == 0 && LocalImageModels.Effective(run) == Fibo2Dev;

    // Память версии Fibo 2.0: описание, сид прогона и холст — размер готовой картинки
    private static ImageVglScene? SceneOf(LocalImageFile file, long? seed) =>
        file.Vgl is { } json && seed is { } s && ImageDimensions.Read(file.Bytes) is { } size
            ? new ImageVglScene(json, s, size.Width, size.Height)
            : null;

    // Запуск пойдёт на Klein или H3-Image: LoRA персонажа обучены под Qwen-Image, поэтому ни её, ни триггера
    private static bool IsKlein(LocalImageRequest run) => LocalImageModels.TakesCharacterByPhotos(LocalImageModels.Effective(run));

    // Генерация Klein и H3-Image по фото персонажа (A/B 2026-10-22): без чужих образцов роли картинок не
    // нумеруются, а запрос начинается с «человек с фотографий-образцов» и описания персонажа.
    // С другими образцами — промпт композера с ролями по номерам; null — персонажа нет
    internal static string? KleinCharacterPrompt(ImageEditRequest req)
    {
        if (req.Character is not { } character || req.References.Any(r => r.Role != ReferenceRole.Character)) return null;
        var photos = req.References.Count;
        if (photos == 0) return null;
        var who = string.IsNullOrWhiteSpace(character.Description) ? $"«{character.Name}»" : $"«{character.Name}», {character.Description.Trim()}";
        var lead = photos == 1 ? "Человек с фотографии-образца" : "Человек с фотографий-образцов (на всех фото он один)";
        return $"{lead} — {who}: {(req.Instruction ?? req.Prompt).Trim()}";
    }

    // Режим B: LoRA персонажа плюс фото-образец. Только для Generate и обычной правки
    private static LocalImageLora? LoraOf(ImageEditRequest req) =>
        req.Character?.Lora is { } l ? new LocalImageLora(l.Name, l.Strength) : null;

    private static string WithTrigger(string prompt, ImageEditRequest req)
    {
        if (req.Character?.Lora is not { } l) return prompt;
        // Триггер уже есть в промпте отдельным словом (не обязательно в начале) — второй раз не добавляем
        var present = Regex.IsMatch(prompt, $@"(?<![\p{{L}}\p{{N}}_]){Regex.Escape(l.Trigger)}(?![\p{{L}}\p{{N}}_])", RegexOptions.IgnoreCase);
        return present ? prompt : $"photo of {l.Trigger}, {prompt}";
    }

    // at — отчёт о постановке прогона: его номер и ETA едут в каждой стадии ожидания
    private async Task<LocalImagePoll> WaitAsync(string ticket, EditProgress at, IProgress<EditProgress> progress,
        CancellationToken ct)
    {
        var stage = EditStage.Queued;
        int? position = null;
        // Снимок очереди GPU (шаг 28): живой, меняется каждый опрос — обновляем и вешаем на отчёт
        LocalGpuQueueInfo? gpu = null;
        var delay = PollInterval;
        while (true)
        {
            var poll = await media!.PollAsync(ticket, ct);
            if (poll.State is LocalImageState.Completed or LocalImageState.Failed) return poll;
            // Лимит частоты шлюза: следующий опрос — не раньше Retry-After, а не через свой интервал
            delay = poll.RetryAfterSeconds is int retryAfter and > 0
                ? TimeSpan.FromSeconds(retryAfter)
                : PollInterval;
            var next = poll.State == LocalImageState.Running ? EditStage.Running : EditStage.Queued;
            gpu = poll.Gpu;
            if (poll.Warning is null && (next != stage || poll.QueuePosition != position))
            {
                stage = next;
                position = poll.QueuePosition;
                progress.Report(at with { Stage = stage, QueuePosition = stage == EditStage.Queued ? position : null, Gpu = gpu });
            }
            await Task.Delay(delay, ct);
        }
    }

    public async Task<bool> CancelRemoteAsync(string remoteId, CancellationToken ct)
    {
        if (media is null) return false;
        var any = false;
        foreach (var ticket in remoteId.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
            any |= await media.CancelAsync(ticket, ct);
        return any;
    }

    // Маска стирания: просьба — стереть отмеченное; маска — каналом (вуаль/Native) или образцом
    // (AsReference). У вуали композитор кладёт маску в req.Mask, а не в References
    private static byte[]? EraseMaskOf(ImageEditRequest req) =>
        EditIntent.IsRemoval(req.Instruction)
            ? req.Mask?.Bytes ?? req.References.FirstOrDefault(r => r.Label == EditRequestComposer.MaskLabel)?.Bytes
            : null;

    // Маска «вне маски вернуть исходник»: маска есть (каналом или образцом), а размеченной копии
    // нет — иначе стрелки/рамки могут просить правку вне кисти, и склейка молча выбросила бы её
    private static byte[]? KeepMaskOf(ImageEditRequest req) =>
        req.References.Any(r => r.Label == EditRequestComposer.AnnotatedLabel)
            ? null
            : req.Mask?.Bytes ?? req.References.FirstOrDefault(r => r.Label == EditRequestComposer.MaskLabel)?.Bytes;

    // Вуаль (ADR-028, решение 12): серая заливка места правки на копии холста. Не включается при
    // подстановке на лицо (модель видит кроп) и на пути с размеченной копией (вуаль там не проверена)
    private static byte[]? VeilMaskOf(ImageEditRequest req) =>
        req.FaceCrop is not null || req.References.Any(r => r.Label == EditRequestComposer.AnnotatedLabel)
            ? null
            : req.Mask?.Bytes;

    internal const string EraseNote =
        "Серая заливка на картинке закрывает то, что нужно удалить. Замени серую область продолжением фона " +
        "вокруг неё, чтобы не было видно, что там что-то было. Ничего нового в эту область не добавляй. " +
        "Всё вне серой области оставь без изменений.";

    private static string ErasePrompt(string? instruction) =>
        string.IsNullOrWhiteSpace(instruction) ? EraseNote : $"{instruction.Trim()}\n\n{EraseNote}";

    internal const string OutpaintNote =
        "Серые поля по краям картинки — пустое место, которое нужно заполнить. Дострой в них сцену так, " +
        "чтобы она естественно продолжала картинку: тот же свет, перспектива, стиль и цвета, без рамок, " +
        "полос и видимых швов. Серого цвета в результате остаться не должно. Центральную часть картинки не меняй.";

    private static string OutpaintPrompt(string? instruction) =>
        string.IsNullOrWhiteSpace(instruction) ? OutpaintNote : $"{instruction.Trim()}\n\n{OutpaintNote}";

    private static readonly EditCost Free = new(0, ImageEditPriceUnits.Free);

    private static string? RemoteId(List<string> tickets) => tickets.Count == 0 ? null : string.Join(",", tickets);

    // Ничего не списывается никогда: Charged = false и при отказе
    private static ImageEditResult Fail(EditOutcome outcome, string error) => new(outcome, [], null, false, null, error);
}
