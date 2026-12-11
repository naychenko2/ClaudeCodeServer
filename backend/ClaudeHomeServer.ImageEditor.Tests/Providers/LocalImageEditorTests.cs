using System.Collections.Concurrent;
using ClaudeHomeServer.Services.ImageEditor;
using ClaudeHomeServer.Services.Media;
using ClaudeHomeServer.Tests.ImageEditor.Fakes;
using FluentAssertions;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.ImageEditor.Providers;

// Поставщик «Локальные модели» (ADR-018, раздел «Локальные модели») на фейковом шве
// ILocalImageMedia: котировка без денег, маска образцом, скрытие без ComfyUI, нулевая трата
public class LocalImageEditorTests : IDisposable
{
    private const string Owner = "0a1b2c3d-0000-0000-0000-000000000001";
    private const string Project = "p1";
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "ie-local-" + Guid.NewGuid().ToString("N")[..8]);
    private readonly MemorySpendStore _spend = new();
    private readonly List<ImageEditJobService> _services = [];

    public void Dispose()
    {
        foreach (var s in _services) s.Dispose();
        try { Directory.Delete(_dir, recursive: true); } catch (DirectoryNotFoundException) { }
        GC.SuppressFinalize(this);
    }

    internal sealed class FakeMedia : ILocalImageMedia
    {
        public bool Available { get; set; } = true;
        public bool Configured { get; set; } = true;
        public int? Queue { get; set; } = 3;
        public ConcurrentQueue<LocalImageRequest> Submitted { get; } = new();
        public List<string> Cancelled { get; } = [];
        public LocalImageSubmitted? Refuse { get; set; }
        // ETA прогона в ответе на постановку; RunningFirst — первый опрос билета отвечает Running
        public int? SubmitEta { get; set; } = 45;
        public bool RunningFirst { get; set; }
        // Постоянная часть времени генерации по тексту: с ней батч дешевле прогонов по одному
        public int GenerateBase { get; set; }
        // Билеты с этого номера висят в очереди вечно (чужие прогоны заняли видеокарту)
        public int? QueuedFrom { get; set; }
        // Сходство лица, которое адаптер возвращает в каждом файле результата
        public double? Similarity { get; set; }
        // JSON-описание Fibo 2.0, которое адаптер возвращает в каждом файле результата (Ш8)
        public string? Vgl { get; set; }
        // Снимок очереди GPU, который адаптер возвращает в каждом опросе (шаг 28)
        public ClaudeHomeServer.Services.Media.LocalGpuQueueInfo? Gpu { get; set; }
        // Ответ опроса по его номеру (с 1): лимит частоты шва и пауза Retry-After
        public Func<int, LocalImagePoll>? PollAnswer { get; set; }
        private int _pollCalls;
        public int PollCalls => Volatile.Read(ref _pollCalls);
        private readonly ConcurrentDictionary<string, bool> _seen = new();

        public IReadOnlyList<string>? Loras { get; set; } = [];

        // Необязательные модели, «поставленные на стенд» (Ideogram NF4, BEN3): без них в каталоге их нет
        public HashSet<string> InstalledModels { get; } = [];

        public bool Installed(string model) => InstalledModels.Contains(model);

        public Task<int?> QueueLengthAsync(CancellationToken ct) => Task.FromResult(Queue);

        public Task<IReadOnlyList<string>?> ListLorasAsync(CancellationToken ct) => Task.FromResult(Loras);

        // Модели, с которыми спрашивали время: по ним видно, на какую модель котировка считает запуск
        public ConcurrentQueue<string?> EtaModels { get; } = new();

        public int? EtaSeconds(LocalImageOp op, int count, int images, string? model)
        {
            EtaModels.Enqueue(model);
            return EtaSeconds(op, count, images);
        }

        public int? EtaSeconds(LocalImageOp op, int count, int images) => op switch
        {
            LocalImageOp.Generate when images == 0 => GenerateBase + 40 * count,
            LocalImageOp.FaceDetail => 25,
            _ => 60 + 10 * (images - 1),
        };

        public Task<LocalImageSubmitted> SubmitAsync(LocalImageRequest request, CancellationToken ct)
        {
            if (Refuse is { } refuse) return Task.FromResult(refuse);
            Submitted.Enqueue(request);
            return Task.FromResult(new LocalImageSubmitted("t" + Submitted.Count, 0, SubmitEta, null));
        }

        public Task<LocalImagePoll> PollAsync(string ticket, CancellationToken ct)
        {
            var call = Interlocked.Increment(ref _pollCalls);
            if (PollAnswer is { } answer) return Task.FromResult(answer(call));
            if (RunningFirst && _seen.TryAdd(ticket, true))
                return Task.FromResult(new LocalImagePoll(LocalImageState.Running, null, [], null, Gpu: Gpu));
            if (QueuedFrom is { } from && int.Parse(ticket[1..]) >= from)
                return Task.FromResult(new LocalImagePoll(LocalImageState.Queued, 5, [], null, Gpu: Gpu));
            var request = Submitted.ElementAt(int.Parse(ticket[1..]) - 1);
            var files = Enumerable.Range(0, request.Count)
                .Select(i => new LocalImageFile(TestImages.Png(8, 8, (byte)i), "image/png", Similarity, Vgl))
                .ToList();
            return Task.FromResult(new LocalImagePoll(LocalImageState.Completed, null, files, null, Gpu: Gpu));
        }

        public Task<bool> CancelAsync(string ticket, CancellationToken ct)
        {
            Cancelled.Add(ticket);
            return Task.FromResult(true);
        }
    }

    private ImageEditJobService Service(params IImageEditor[] editors)
    {
        var service = new ImageEditJobService(editors, new ImageEditWorkspace(Path.Combine(_dir, "image-editor")),
            NullLogger<ImageEditJobService>.Instance, _spend);
        _services.Add(service);
        return service;
    }

    private static LocalImageEditor Editor(FakeMedia media) => new(media) { PollInterval = TimeSpan.FromMilliseconds(1) };

    private static ImageEditQuoteRequest Quote(ImageEditOp op, int count = 1, bool mask = false) =>
        new(LocalImageEditor.ProviderKey, "auto", EditMode.Auto, op, count, mask, 0, false, null, null);

    private static async Task<ImageEditJobDto> WaitDone(ImageEditJobService service, string jobId)
    {
        for (var i = 0; i < 500; i++)
        {
            var job = service.Get("user-a", Project, jobId)!;
            if (job.Status is ImageEditJobStatus.Completed or ImageEditJobStatus.Failed or ImageEditJobStatus.Cancelled)
                return job;
            await Task.Delay(10);
        }
        throw new TimeoutException("задача не завершилась");
    }

    private async Task<ImageEditJobDto> RunAsync(ImageEditJobService service, ImageEditQuoteRequest quoteRequest,
        ImageEditJobInput input)
    {
        var quote = await service.QuoteAsync("user-a", Project, quoteRequest, default);
        quote.Value.Should().NotBeNull(quote.Error);
        var started = await service.StartAsync("user-a", Project, input with { QuoteId = quote.Value!.QuoteId }, default);
        started.Value.Should().NotBeNull(started.Error);
        return await WaitDone(service, started.Value!.JobId);
    }

    private static ImageEditJobInput Input(string prompt, byte[]? mask = null) =>
        new("", prompt, null, new ImageBytes(TestImages.Png(8, 8), "image/png"),
            mask is null ? null : new ImageBytes(mask, "image/png"), null, [], "images/hero.png");

    [Fact]
    public async Task Котировка_Бесплатно_СВременемИОчередью()
    {
        var media = new FakeMedia { Queue = 3 };
        var service = Service(Editor(media));

        var quote = await service.QuoteAsync("user-a", Project, Quote(ImageEditOp.Generate, count: 2), default);

        quote.Value.Should().NotBeNull(quote.Error);
        quote.Value!.Provider.Should().Be("local");
        quote.Value.Model.Should().Be(LocalImageEditor.FluxKlein, "авто-выбор генерации — Klein (таблица Ш10)");
        quote.Value.Estimate.Should().Be(new ImageEditEstimateDto(0, ImageEditPriceUnits.Free, false,
            ImageEditEstimateSources.Provider, EtaSeconds: 80, QueueLength: 3));
        quote.Value.ExpectedSeconds.Should().Be(80, "время для процентов — то же, что в котировке");
    }

    [Fact]
    public async Task Котировка_ComfyUiНеОтвечает_ПоставщикНедоступен()
    {
        var service = Service(Editor(new FakeMedia { Queue = null }));

        var quote = await service.QuoteAsync("user-a", Project, Quote(ImageEditOp.Edit), default);

        quote.ErrorCode.Should().Be(ImageEditErrorCodes.ProviderUnavailable);
    }

    [Theory]
    [InlineData(true)]   // тумблер LocalMedia:Enabled выключен
    [InlineData(false)]  // нет шва: подсистема images выключена
    public void Каталог_НеЗаведён_ПоставщикСкрыт(bool withSeam)
    {
        // Лежащий ComfyUI при включённом тумблере не скрывает, а помечает — см. ImageEditCatalogTests
        IImageEditor editor = withSeam
            ? new LocalImageEditor(new FakeMedia { Configured = false, Available = false })
            : new LocalImageEditor(null);

        var catalog = ImageEditCatalog.Build([editor], null, null);

        catalog.Providers.Should().BeEmpty();
        catalog.Reason.Should().Be(ImageEditCatalogReasons.NoProviderConfigured);
    }

    [Fact]
    public void Каталог_ЧестныеВозможности_МаскаТолькоОбразцом()
    {
        var catalog = ImageEditCatalog.Build([new LocalImageEditor(new FakeMedia())], "local", null);

        var provider = catalog.Providers.Should().ContainSingle().Subject;
        provider.Label.Should().Be("Локальные модели");
        provider.PriceUnit.Should().Be(ImageEditPriceUnits.Free);
        var qwen = provider.Models.Single(m => m.Id == LocalImageEditor.QwenImage).Caps!;
        qwen.Mask.Should().Be(MaskSupport.Veil, "вуаль: место правки закрашивается серым, а не маской-образцом");
        qwen.MaxInputSide.Should().Be(1664);
        provider.Models.Single(m => m.Id == LocalImageEditor.FaceDetailer).Caps!.Ops
            .Should().Equal(ImageEditOp.EnhanceFaces);
    }

    // Вуаль (ADR-028, решение 12): Qwen-Image перерисовывает белую маску-образец, поэтому место
    // правки уходит серой вуалью (VeilMask) на копии холста, а не образцом; склейка «вне маски —
    // исходник» — по той же маске (KeepMask)
    [Fact]
    public async Task Правка_Кисть_МаскаВуалью_АНеОбразцом()
    {
        var media = new FakeMedia();
        var service = Service(Editor(media));
        var mask = TestImages.Png(8, 8, 7);

        var job = await RunAsync(service, Quote(ImageEditOp.Edit, mask: true), Input("перекрась в синий", mask));

        job.Status.Should().Be(ImageEditJobStatus.Completed, job.Error);
        var sent = media.Submitted.Should().ContainSingle().Subject;
        sent.Op.Should().Be(LocalImageOp.Edit);
        sent.EraseMask.Should().BeNull();
        sent.Images.Should().ContainSingle("вуаль: маска не образец — в запросе только холст");
        sent.VeilMask.Should().Equal(mask, "вуаль: место правки — серая заливка на копии холста");
        sent.KeepMask.Should().Equal(mask, "склейка «вне маски — исходник» — по той же маске");
        sent.Prompt.Should().Contain(EditRequestComposer.VeilHead, "текст человека оборачивается вуалью");
    }

    // Живой прогон 2026-09-26: маску-образец Qwen-Image прочла как «убери фон». Стирание уходит
    // маской стирания (серая заливка на холсте), одним холстом — без маски среди образцов.
    // Дефект f0903cb5: стирание теперь клеится по маске (KeepMask = та же маска), иначе вне мазка
    // модель перерисовывала 99,8 % пикселей. Мутация «убрать KeepMask у стирания» → красный
    [Fact]
    public async Task УдалиКистью_МаскаСтирания_ОдинХолст_ИKeepMask()
    {
        var media = new FakeMedia();
        var service = Service(Editor(media));
        var mask = TestImages.Png(8, 8, 7);

        var job = await RunAsync(service, Quote(ImageEditOp.Edit, mask: true), Input("удали", mask));

        job.Status.Should().Be(ImageEditJobStatus.Completed, job.Error);
        var sent = media.Submitted.Should().ContainSingle().Subject;
        sent.EraseMask.Should().Equal(mask);
        sent.KeepMask.Should().Equal(mask, "стирание клеится по маске: вне мазка — исходник (дефект f0903cb5)");
        sent.Images.Should().ContainSingle("размеченная копия и маска-образец стираемое только показали бы");
        sent.Prompt.Should().StartWith("удали").And.Contain(LocalImageEditor.EraseNote);
    }

    // (в) «Удали» у вуали: маска — каналом (req.Mask), а не образцом; мутация «взять только из
    // References» → EraseMask = null → кейс стирания не сработал бы → красный. Удаление не вуаль
    [Fact]
    public async Task Вуаль_Удали_МаскаСтирания_ИзКанала_АНеВуаль()
    {
        var media = new FakeMedia();
        var service = Service(Editor(media));
        var mask = TestImages.Png(8, 8, 7);

        var job = await RunAsync(service, Quote(ImageEditOp.Edit, mask: true), Input("удали", mask));

        job.Status.Should().Be(ImageEditJobStatus.Completed, job.Error);
        var sent = media.Submitted.Should().ContainSingle().Subject;
        sent.EraseMask.Should().Equal(mask, "стирание берёт маску из канала, а не из References");
        sent.VeilMask.Should().BeNull("«удали» — стирание серым, вуаль не нужна");
    }

    // Вуаль: обычная правка кистью — маска каналом, и она же вуаль (VeilMask) и склейка (KeepMask)
    [Fact]
    public async Task Вуаль_Кисть_VeilMask_ИKeepMask_ИзКанала()
    {
        var media = new FakeMedia();
        var service = Service(Editor(media));
        var mask = TestImages.Png(8, 8, 7);

        var job = await RunAsync(service, Quote(ImageEditOp.Edit, mask: true), Input("перекрась в синий", mask));

        job.Status.Should().Be(ImageEditJobStatus.Completed, job.Error);
        var sent = media.Submitted.Should().ContainSingle().Subject;
        sent.VeilMask.Should().Equal(mask, "вуаль: место правки закрашивается серым на отдельной копии холста");
        sent.KeepMask.Should().Equal(mask, "склейка «вне маски — исходник» берёт ту же маску из канала");
        sent.EraseMask.Should().BeNull("обычная правка — не стирание");
    }

    // Пункт 7 (ADR-028): путь с размеченной копией Артём с вуалью НЕ проверял — вуаль не включаем
    // (VeilMask = null, как раньше AsReference); склейки тоже нет (KeepMask = null)
    [Fact]
    public async Task Вуаль_СРазмеченнойКопией_ВуальНеВключается()
    {
        var media = new FakeMedia();
        var service = Service(Editor(media));
        var mask = TestImages.Png(8, 8, 7);
        var annotated = TestImages.Png(8, 8, 8);

        var job = await RunAsync(service, Quote(ImageEditOp.Edit, mask: true),
            new ImageEditJobInput("", "перекрась", null, new ImageBytes(TestImages.Png(8, 8), "image/png"),
                new ImageBytes(mask, "image/png"), new ImageBytes(annotated, "image/png"), [], "images/hero.png"));

        job.Status.Should().Be(ImageEditJobStatus.Completed, job.Error);
        var sent = media.Submitted.Should().ContainSingle().Subject;
        sent.VeilMask.Should().BeNull("путь с размеченной копией: вуаль не проверена — не включаем");
        sent.KeepMask.Should().BeNull("размеченная копия: склейки «вне маски» нет");
    }

    // Живой прогон 2026-09-28 (w15-*): серые поля Qwen-Image достраивает без швов — дорисовка в каталоге
    [Fact]
    public void Каталог_ДорисовкаЗаКраяУQwen()
    {
        var editor = new LocalImageEditor(new FakeMedia());

        editor.Models.Single(m => m.Id == LocalImageEditor.QwenImage).Caps.Ops.Should().Contain(ImageEditOp.Outpaint);
        editor.Models.Single(m => m.Id == LocalImageEditor.QwenImageTurbo).Caps.Ops.Should().Contain(ImageEditOp.Outpaint);
        editor.PickModel(ImageEditOp.Outpaint, EditMode.Auto, new EditTraits(false, 0, false))!.Id.Should().Be(LocalImageEditor.QwenImageTurbo);
    }

    [Fact]
    public void Каталог_TurboПервый_ЗатемKleinИКачественно_ПодписиСРежимом()
    {
        var editor = new LocalImageEditor(new FakeMedia());

        editor.Models.Select(m => m.Id).Should().Equal("qwen-image-2.1-turbo", "flux3-klein", "qwen-image-2.1", "minimax-h3-image",
            "fibo2", "fibo2-turbo", "krea2-turbo", "moss-image", "face-detailer");
        editor.Models[0].Label.Should().Be("Qwen-Image 2.1 Turbo — быстро");
        editor.Models[1].Label.Should().Be("FLUX 3 Klein — текст и точная правка");
        editor.Models[2].Label.Should().Be("Qwen-Image 2.1 — качественно");
        editor.Models[3].Label.Should().Be("MiniMax H3 Image — детали и 4K");
        editor.PickModel(ImageEditOp.EnhanceFaces, EditMode.Auto, new EditTraits(false, 0, false))!.Id.Should().Be("face-detailer");
    }

    // Умолчание генерации — Klein, правки, маски и дорисовки — Qwen Turbo (таблица Ш10)
    [Theory]
    [InlineData(ImageEditOp.Generate, "flux3-klein")]
    [InlineData(ImageEditOp.Edit, "qwen-image-2.1-turbo")]
    [InlineData(ImageEditOp.Inpaint, "qwen-image-2.1-turbo")]
    [InlineData(ImageEditOp.Outpaint, "qwen-image-2.1-turbo")]
    public void АвтоВыбор_ПоУмолчанию_ПоТаблицеШ10(ImageEditOp op, string expected)
    {
        new LocalImageEditor(new FakeMedia()).PickModel(op, EditMode.Auto, new EditTraits(false, 0, false))!.Id
            .Should().Be(expected);
    }

    [Fact]
    public void Каталог_УKleinТеЖеВозможностиИФорматЧтоУQwen()
    {
        var models = new LocalImageEditor(new FakeMedia()).Models;
        var klein = models.Single(m => m.Id == LocalImageEditor.FluxKlein).Caps;
        var qwen = models.Single(m => m.Id == LocalImageEditor.QwenImage).Caps;

        klein.Ops.Should().Equal(qwen.Ops, "непроверенное Klein отдаёт Qwen, а не отказывает");
        klein.Mask.Should().Be(qwen.Mask);
        klein.MaxReferences.Should().Be(qwen.MaxReferences);
        klein.Format!.ModelLabel.Should().Be("FLUX 3 Klein");
        klein.Format.Tiers.Should().BeEquivalentTo(qwen.Format!.Tiers);
    }

    // H3-Image: те же операции, что у Qwen (непроверенное уходит на Qwen), свой формат ~4 и ~16 Мп
    [Fact]
    public void Каталог_H3Image_ВозможностиQwen_СвойФормат()
    {
        var models = new LocalImageEditor(new FakeMedia()).Models;
        var h3 = models.Single(m => m.Id == LocalImageEditor.MiniMaxH3Image).Caps;
        var qwen = models.Single(m => m.Id == LocalImageEditor.QwenImage).Caps;

        h3.Ops.Should().Equal(qwen.Ops);
        h3.Mask.Should().Be(qwen.Mask);
        h3.MaxReferences.Should().Be(15, "16 картинок всего: холст и 15 образцов");
        h3.MaxCharacterPhotos.Should().Be(LocalImageModels.H3ImageCharacterPhotos);
        h3.MaxFaceCropPhotos.Should().Be(1, "подстановку на лицо делает Qwen");
        h3.Format!.ModelLabel.Should().Be("MiniMax H3 Image");
        h3.Format.Tiers.Select(t => t.Tier).Should().Equal(FormatTier.Standard, FormatTier.High);
        h3.Format.Tiers[0].Sizes["1:1"].Should().Be(new FormatSize(2048, 2048));
        h3.Format.Tiers[1].Sizes["16:9"].Should().Be(new FormatSize(5472, 3072));
        h3.Format.Exact!.Step.Should().Be(32);
        foreach (var size in h3.Format.Tiers.SelectMany(t => t.Sizes.Values))
        {
            (size.W % 32).Should().Be(0);
            (size.H % 32).Should().Be(0);
        }
    }

    // Fibo 2.0: Dev — операции Qwen, Turbo — без генерации по тексту; формат ~1 Мп; персонаж — через Qwen
    [Fact]
    public void Каталог_Fibo2_DevКакQwen_TurboБезГенерации()
    {
        var models = new LocalImageEditor(new FakeMedia()).Models;
        var dev = models.Single(m => m.Id == LocalImageEditor.Fibo2Dev);
        var turbo = models.Single(m => m.Id == LocalImageEditor.Fibo2Turbo);
        var qwen = models.Single(m => m.Id == LocalImageEditor.QwenImage).Caps;

        dev.Caps.Ops.Should().Equal(qwen.Ops);
        turbo.Caps.Ops.Should().Equal(ImageEditOp.Edit, ImageEditOp.Inpaint, ImageEditOp.Outpaint);
        dev.Label.Should().Contain("некоммерч");
        turbo.Label.Should().Contain("некоммерч");
        foreach (var caps in new[] { dev.Caps, turbo.Caps })
        {
            caps.Mask.Should().Be(qwen.Mask);
            caps.MaxCharacterPhotos.Should().Be(1, "персонаж с LoRA уходит на Qwen");
            caps.Format!.ModelLabel.Should().Be("Fibo 2.0");
            caps.Format.Tiers[0].Sizes["16:9"].Should().Be(new FormatSize(1424, 800));
            caps.Format.Exact!.Step.Should().Be(16);
        }
    }

    // Krea 2 Turbo и MOSS-Image — только генерация по тексту, без образцов и персонажа; формат ~1 Мп
    [Theory]
    [InlineData("krea2-turbo", "Krea 2 Turbo")]
    [InlineData("moss-image", "MOSS-Image")]
    public void Каталог_Krea2Moss_ТолькоГенерация(string id, string format)
    {
        var caps = new LocalImageEditor(new FakeMedia()).Models.Single(m => m.Id == id).Caps;

        caps.Ops.Should().Equal(ImageEditOp.Generate);
        // Krea берёт один образец-стиль (остальные образцы шов отдаёт Qwen); MOSS образцов не берёт
        caps.MaxReferences.Should().Be(id == "krea2-turbo" ? 15 : 0);
        if (id != "krea2-turbo") caps.Styles.Should().BeNull("стили только у Krea");
        caps.FaceByReferences.Should().BeFalse();
        caps.Mask.Should().Be(MaskSupport.None);
        caps.Format!.ModelLabel.Should().Be(format);
        caps.Format.Tiers[0].Sizes["1:1"].Should().Be(new FormatSize(1024, 1024));
    }

    [Fact]
    public async Task КотировкаKrea2_ПерсонажУводитНаQwen_ТекстНет()
    {
        var media = new FakeMedia();
        var service = Service(Editor(media));

        await service.QuoteAsync("user-a", Project, CharacterQuote(ImageEditOp.Generate) with { Model = LocalImageEditor.Krea2Turbo }, default);
        media.EtaModels.Should().Contain(LocalImageEditor.QwenImage);

        while (media.EtaModels.TryDequeue(out _)) { }
        await service.QuoteAsync("user-a", Project, CharacterQuote(ImageEditOp.Generate) with { Model = LocalImageEditor.Krea2Turbo, HasCharacter = false }, default);
        media.EtaModels.Should().Contain(LocalImageEditor.Krea2Turbo).And.NotContain(LocalImageEditor.QwenImage);
    }

    [Fact]
    public async Task КотировкаFibo2_ПерсонажИКистьУводятНаQwen()
    {
        var media = new FakeMedia();
        var service = Service(Editor(media));

        await service.QuoteAsync("user-a", Project, CharacterQuote(ImageEditOp.Edit) with { Model = LocalImageEditor.Fibo2Turbo }, default);
        media.EtaModels.Should().Contain(LocalImageEditor.QwenImage).And.NotContain(LocalImageEditor.Fibo2Turbo);

        while (media.EtaModels.TryDequeue(out _)) { }
        await service.QuoteAsync("user-a", Project, CharacterQuote(ImageEditOp.Edit, mask: true) with { Model = LocalImageEditor.Fibo2Dev }, default);
        media.EtaModels.Should().Contain(LocalImageEditor.QwenImage, "кисть Fibo отдаёт Qwen");
    }

    [Fact]
    public async Task КотировкаH3_ПерсонажНеУводит_КистьУводитНаQwen()
    {
        var media = new FakeMedia();
        var service = Service(Editor(media));

        var withCharacter = await service.QuoteAsync("user-a", Project, CharacterQuote(ImageEditOp.Generate) with { Model = LocalImageEditor.MiniMaxH3Image }, default);
        withCharacter.Value!.Model.Should().Be(LocalImageEditor.MiniMaxH3Image);
        media.EtaModels.Should().Contain(LocalImageEditor.MiniMaxH3Image).And.NotContain(LocalImageEditor.QwenImage);

        while (media.EtaModels.TryDequeue(out _)) { }
        await service.QuoteAsync("user-a", Project, CharacterQuote(ImageEditOp.Edit, mask: true) with { Model = LocalImageEditor.MiniMaxH3Image }, default);
        media.EtaModels.Should().Contain(LocalImageEditor.QwenImage, "кисть H3 отдаёт Qwen");
    }

    [Fact]
    public async Task КотировкаKlein_СПерсонажем_СчитаетВремяKleinНаПятьФото()
    {
        var media = new FakeMedia();
        var service = Service(Editor(media));

        var plain = await service.QuoteAsync("user-a", Project, Quote(ImageEditOp.Generate, count: 1) with { Model = LocalImageEditor.FluxKlein }, default);
        plain.Value!.Model.Should().Be(LocalImageEditor.FluxKlein);
        media.EtaModels.Should().Contain(LocalImageEditor.FluxKlein);

        while (media.EtaModels.TryDequeue(out _)) { }
        var withCharacter = await service.QuoteAsync("user-a", Project, CharacterQuote(ImageEditOp.Generate) with { Model = LocalImageEditor.FluxKlein }, default);
        withCharacter.Value!.Model.Should().Be(LocalImageEditor.FluxKlein);
        media.EtaModels.Should().Contain(LocalImageEditor.FluxKlein, "персонажа Klein берёт сам")
            .And.NotContain(LocalImageEditor.QwenImage);
        withCharacter.Value.Estimate.EtaSeconds.Should().Be(60 + 10 * 4, "пять фото персонажа — пять картинок в графе");

        while (media.EtaModels.TryDequeue(out _)) { }
        await service.QuoteAsync("user-a", Project, CharacterQuote(ImageEditOp.Edit, mask: true) with { Model = LocalImageEditor.FluxKlein }, default);
        media.EtaModels.Should().Contain(LocalImageEditor.QwenImage, "кисть Klein по-прежнему отдаёт Qwen");
    }

    [Fact]
    public void Каталог_KleinПятьФотоПерсонажа_QwenОдно_ПодстановкаНаЛицоВездеОдно()
    {
        var models = new LocalImageEditor(new FakeMedia()).Models;

        models.Single(m => m.Id == LocalImageEditor.FluxKlein).Caps.MaxCharacterPhotos.Should().Be(5);
        models.Single(m => m.Id == LocalImageEditor.QwenImage).Caps.MaxCharacterPhotos.Should().Be(1);
        models.Single(m => m.Id == LocalImageEditor.QwenImageTurbo).Caps.MaxCharacterPhotos.Should().Be(1);
        models.Where(m => m.Id != LocalImageEditor.FaceDetailer && !LocalImageModels.TextOnly(m.Id))
            .Should().OnlyContain(m => m.Caps.MaxFaceCropPhotos == 1, "подстановку на лицо делает Qwen: одно фото");
    }

    [Fact]
    public async Task Запуск_ВыбраннаяМодель_УходитВШов()
    {
        foreach (var model in new[] { LocalImageEditor.QwenImage, LocalImageEditor.QwenImageTurbo })
        {
            var media = new FakeMedia();
            var editor = new LocalImageEditor(media) { PollInterval = TimeSpan.FromMilliseconds(1) };
            var req = new ImageEditRequest(ImageEditOp.Generate, "котик", null, null, [], 1, "1:1", null, model, null);

            var result = await editor.RunAsync(req, new Progress<EditProgress>(), default);

            result.Outcome.Should().Be(EditOutcome.Ok);
            media.Submitted.Single().Model.Should().Be(model);
        }
    }

    [Fact]
    public async Task ДорисовкаЗаКрая_ПоляПодПропорцию_ОдинХолстБезОбразцов()
    {
        var media = new FakeMedia();
        var service = Service(Editor(media));
        var input = Input("") with
        {
            AspectRatio = "16:9",
            References = [new ReferenceImage(TestImages.Png(4, 4), "image/png", ReferenceRole.Style, null)],
        };

        var job = await RunAsync(service, Quote(ImageEditOp.Outpaint, count: 2), input);

        job.Status.Should().Be(ImageEditJobStatus.Completed, job.Error);
        media.Submitted.Should().HaveCount(2, "вариант — прогон");
        var sent = media.Submitted.First();
        sent.Op.Should().Be(LocalImageOp.Edit);
        // 8×8 до 16:9 — ширина 14, по 3 px слева и справа
        sent.Pad.Should().Be(new LocalImagePad(3, 0, 3, 0));
        sent.KeepMask.Should().BeNull("дорисовка за края — холст расширяется, «вне маски» нечего склеивать");
        sent.Images.Should().ContainSingle("образец другой пропорции сбил бы модель с полей");
        sent.Prompt.Should().Be(LocalImageEditor.OutpaintNote);
    }

    [Theory]
    [InlineData(1024, 1024, "16:9", 398, 0, 398, 0)]
    [InlineData(1024, 1024, "9:16", 0, 398, 0, 398)]
    [InlineData(1000, 500, "1:1", 0, 250, 0, 250)]
    [InlineData(9, 8, "16:9", 2, 0, 3, 0)]       // нечётный пиксель — правой стороне
    [InlineData(800, 600, "4:3", 200, 150, 200, 150)] // пропорция уже та — холст в полтора раза
    [InlineData(800, 600, null, 200, 150, 200, 150)]
    public void Поля_ПодПропорцию(int w, int h, string? aspect, int left, int top, int right, int bottom) =>
        OutpaintSpec.ForAspect(w, h, aspect).Should().Be(new OutpaintSpec(left, top, right, bottom));

    [Theory]
    [InlineData("16x9")]
    [InlineData("0:1")]
    [InlineData("a:b")]
    public void Поля_НечитаемаяПропорция_Null(string aspect) =>
        OutpaintSpec.ForAspect(100, 100, aspect).Should().BeNull();

    [Fact]
    public async Task Правка_ВариантыИдутПрогонамиПоОчереди()
    {
        var media = new FakeMedia();
        var service = Service(Editor(media));

        var job = await RunAsync(service, Quote(ImageEditOp.Edit, count: 3), Input("сделай вечер"));

        job.Variants.Should().Equal(1, 2, 3);
        media.Submitted.Should().HaveCount(3).And.OnlyContain(r => r.Count == 1);
        media.Submitted.Should().OnlyContain(r => r.KeepMask == null, "без маски — «вне маски» склеивать нечего, запрос прежний");
    }

    // Полоса прогресса: каждая стадия несёт номер прогона, их число и ETA из ответа на постановку
    [Fact]
    public async Task Прогресс_НесётНомерПрогонаЧислоИEta()
    {
        var media = new FakeMedia { SubmitEta = 52, RunningFirst = true };
        var reports = new List<EditProgress>();
        var request = new ImageEditRequest(ImageEditOp.Edit, "сделай вечер", new ImageBytes(TestImages.Png(8, 8), "image/png"),
            null, [], 2, null, null, LocalImageEditor.QwenImage, null);

        var result = await Editor(media).RunAsync(request, new SyncProgress(reports.Add), default);

        result.Outcome.Should().Be(EditOutcome.Ok, result.Error);
        reports.Select(r => (r.Stage, r.Run)).Should().Equal(
            (EditStage.Queued, 1), (EditStage.Running, 1), (EditStage.Downloading, 1),
            (EditStage.Queued, 2), (EditStage.Running, 2), (EditStage.Downloading, 2));
        reports.Should().OnlyContain(r => r.Runs == 2 && r.EtaSeconds == 52);
    }

    // Подпись карточки версии (жалоба 13.11): отчёт прогресса несёт модель, на которой прогон идёт на
    // самом деле. MOSS-Image картинок на входе не берёт — генерация с образцом уходит на Qwen «качественно»
    [Theory]
    [InlineData(false, LocalImageEditor.MossImage)]
    [InlineData(true, LocalImageEditor.QwenImage)]
    public async Task Прогресс_НесётФактическуюМодель(bool withReference, string expected)
    {
        var media = new FakeMedia();
        var reports = new List<EditProgress>();
        List<ReferenceImage> refs = withReference
            ? [new ReferenceImage(TestImages.Png(4, 4), "image/png", ReferenceRole.Object, null)]
            : [];
        var request = new ImageEditRequest(ImageEditOp.Generate, "рыбак", null, null, refs, 1, "1:1", null,
            LocalImageEditor.MossImage, null);

        var result = await Editor(media).RunAsync(request, new SyncProgress(reports.Add), default);

        result.Outcome.Should().Be(EditOutcome.Ok, result.Error);
        reports.Should().NotBeEmpty().And.OnlyContain(r => r.Model == expected);
    }

    // Шаг 28: метка происхождения прогона (владелец, чат, вид=картинка, операция, тяжёлый ли)
    // заполняется при постановке; снимок очереди GPU из опроса прокидывается в отчёт прогресса
    [Fact]
    public async Task Прогон_НесётМеткуПроисхожденияИСнимокОчередиGpu()
    {
        var gpu = new ClaudeHomeServer.Services.Media.LocalGpuQueueInfo(
            Ahead: 1, StartInSeconds: 30, Steps: null, Percent: 40, PercentExact: false,
            RemainingSeconds: 20, Busy: null, DownSince: null);
        var media = new FakeMedia { RunningFirst = true, Gpu = gpu };
        var reports = new List<EditProgress>();
        var request = new ImageEditRequest(ImageEditOp.Generate, "кот в шляпе", null, null, [], 1, "1:1", null,
            LocalImageEditor.QwenImage, null, OwnerId: "user-a", SessionId: "chat-1");

        var result = await Editor(media).RunAsync(request, new SyncProgress(reports.Add), default);

        result.Outcome.Should().Be(EditOutcome.Ok, result.Error);
        // Метка происхождения: владелец, чат, вид=картинка, операция (camelCase), тяжёлый ли.
        // Связь с источником (шаг 2): источник=image-editor; проект/job_id — null (тест без задачи)
        var origin = media.Submitted.Should().ContainSingle().Subject.Origin;
        origin.Should().NotBeNull("запрос из задачи несёт владельца — метка заполняется");
        origin!.Should().Be(new ClaudeHomeServer.Services.Media.LocalJobOrigin(
            "user-a", "chat-1", "image", "generate", false,
            ProjectId: null, Source: ClaudeHomeServer.Services.Media.LocalJobOrigin.SourceImageEditor, SourceJobId: null));
        // Снимок очереди GPU из опроса прокинут в отчёт прогресса (не в статус/трату)
        reports.Should().Contain(p => p.Gpu != null && p.Gpu == gpu, "отчёт несёт живой снимок очереди GPU");
    }

    // Метка происхождения без задачи (OwnerId = null, как в тестах драйвера напрямую) — null,
    // как до шага 28: поведение прежних прогонов не меняется
    [Fact]
    public async Task ПрогонБезЗадачи_МеткаПроисхожденияNull()
    {
        var media = new FakeMedia();
        var request = new ImageEditRequest(ImageEditOp.Generate, "кот", null, null, [], 1, "1:1", null,
            LocalImageEditor.QwenImage, null);

        var result = await Editor(media).RunAsync(request, new Progress<EditProgress>(), default);

        result.Outcome.Should().Be(EditOutcome.Ok, result.Error);
        media.Submitted.Should().ContainSingle().Which.Origin.Should().BeNull("без владельца — метка не заполняется");
    }

    // Варианты по готовности: генерация по тексту тоже идёт прогоном на вариант (граф ComfyWorkflows
    // не тронут — батч остаётся у MCP-инструмента), и каждый скачанный прогон сразу уходит отчётом Ready
    [Fact]
    public async Task ГенерацияПоТексту_ПрогонНаВариант_КаждыйОтдаётReady()
    {
        var media = new FakeMedia();
        var reports = new List<EditProgress>();
        var request = new ImageEditRequest(ImageEditOp.Generate, "кот в шляпе", null, null, [], 3, "1:1", null,
            LocalImageEditor.QwenImage, null);

        var result = await Editor(media).RunAsync(request, new SyncProgress(reports.Add), default);

        result.Outcome.Should().Be(EditOutcome.Ok, result.Error);
        media.Submitted.Should().HaveCount(3).And.OnlyContain(r => r.Op == LocalImageOp.Generate && r.Count == 1);
        var ready = reports.Where(r => r.Ready is not null).ToList();
        ready.Select(r => (r.Stage, r.Run, r.Ready!.Count)).Should().Equal(
            (EditStage.Downloading, 1, 1), (EditStage.Downloading, 2, 1), (EditStage.Downloading, 3, 1));
        result.Images.Should().HaveCount(3, "итог несёт все варианты по порядку")
            .And.Equal(ready.SelectMany(r => r.Ready!));
    }

    // ── Fibo 2.0: JSON-описание сцены и доводка (Ш8) ──

    private const string Scene = "{\"background_setting\":\"street\"}";

    [Fact]
    public async Task ГенерацияFibo2_СидНаПрогон_ОписаниеСидИХолстВВарианте()
    {
        var media = new FakeMedia { Vgl = Scene };
        var request = new ImageEditRequest(ImageEditOp.Generate, "ёжик", null, null, [], 2, "1:1", null,
            LocalImageEditor.Fibo2Dev, null);

        var result = await Editor(media).RunAsync(request, new Progress<EditProgress>(), default);

        result.Outcome.Should().Be(EditOutcome.Ok, result.Error);
        var sent = media.Submitted.ToList();
        sent.Should().HaveCount(2).And.OnlyContain(r => r.Seed > 0 && r.Vgl == null && r.VglChange == null);
        sent[0].Seed.Should().NotBe(sent[1].Seed, "у каждого варианта свой сид");
        result.Images.Select(i => i.Scene).Should().Equal(
            new ImageVglScene(Scene, sent[0].Seed!.Value, 8, 8), new ImageVglScene(Scene, sent[1].Seed!.Value, 8, 8));
    }

    [Fact]
    public async Task ГенерацияQwen_БезСидаИОписания_КакРаньше()
    {
        var media = new FakeMedia { Vgl = Scene };
        var request = new ImageEditRequest(ImageEditOp.Generate, "ёжик", null, null, [], 1, "1:1", null,
            LocalImageEditor.QwenImage, null);

        var result = await Editor(media).RunAsync(request, new Progress<EditProgress>(), default);

        media.Submitted.Should().ContainSingle().Which.Seed.Should().BeNull("сид выбирает адаптер");
        result.Images.Should().ContainSingle().Which.Scene.Should().BeNull();
    }

    [Fact]
    public async Task Доводка_ОдинПрогон_JsonСидИХолстВерсии_НовоеОписаниеВВарианте()
    {
        const string rewritten = "{\"background_setting\":\"winter forest\"}";
        var media = new FakeMedia { Vgl = rewritten };
        var refine = new ImageVglRefine(new ImageVglScene(Scene, 101, 1248, 832), "background", "зимний лес");
        var request = new ImageEditRequest(ImageEditOp.Generate, "Доводка: фон → зимний лес", null, null, [], 3, null, null,
            LocalImageEditor.Fibo2Dev, null, Refine: refine);

        var result = await Editor(media).RunAsync(request, new Progress<EditProgress>(), default);

        result.Outcome.Should().Be(EditOutcome.Ok, result.Error);
        var sent = media.Submitted.Should().ContainSingle("доводка — один вариант").Subject;
        sent.Model.Should().Be(LocalImageModels.Fibo2);
        sent.Vgl.Should().Be(Scene);
        sent.VglChange.Should().Be(new LocalVglChange("background", "зимний лес"));
        sent.Seed.Should().Be(101);
        (sent.Width, sent.Height).Should().Be((1248, 832));
        sent.Images.Should().BeEmpty();
        result.Images.Should().ContainSingle().Which.Scene.Should().Be(new ImageVglScene(rewritten, 101, 8, 8));
    }

    [Fact]
    public async Task Доводка_ОписаниеНеИзменилось_ОтказВместоДубляВерсии()
    {
        var media = new FakeMedia { Vgl = Scene };
        var refine = new ImageVglRefine(new ImageVglScene(Scene, 101, 1248, 832), "background", "зимний лес");
        var request = new ImageEditRequest(ImageEditOp.Generate, "x", null, null, [], 1, null, null,
            LocalImageEditor.Fibo2Dev, null, Refine: refine);

        var result = await Editor(media).RunAsync(request, new Progress<EditProgress>(), default);

        result.Outcome.Should().Be(EditOutcome.Failed);
        result.Images.Should().BeEmpty();
        result.Error.Should().Contain("не изменилось").And.Contain("зимний лес");
    }

    [Fact]
    public async Task Доводка_НеFibo_Отказ()
    {
        var media = new FakeMedia();
        var refine = new ImageVglRefine(new ImageVglScene(Scene, 1, 1024, 1024), "light", "ночь");
        var request = new ImageEditRequest(ImageEditOp.Generate, "x", null, null, [], 1, null, null,
            LocalImageEditor.QwenImage, null, Refine: refine);

        var result = await Editor(media).RunAsync(request, new Progress<EditProgress>(), default);

        result.Outcome.Should().Be(EditOutcome.Failed);
        media.Submitted.Should().BeEmpty();
    }

    [Fact]
    public async Task ЗадачаFibo2_ОписаниеВариантаДоходитДоDto()
    {
        var media = new FakeMedia { Vgl = Scene };
        var service = Service(Editor(media));

        var job = await RunAsync(service, Quote(ImageEditOp.Generate) with { Model = LocalImageEditor.Fibo2Dev }, Input("ёжик"));

        job.Status.Should().Be(ImageEditJobStatus.Completed, job.Error);
        job.Scenes.Should().ContainKey(1).WhoseValue.Json.Should().Be(Scene);
        job.Scenes![1].Seed.Should().Be(media.Submitted.Single().Seed);
    }

    [Fact]
    public async Task КотировкаГенерацииПоТексту_ВремяПрогонаНаЧислоВариантов()
    {
        var media = new FakeMedia { GenerateBase = 20 };
        var service = Service(Editor(media));

        var quote = await service.QuoteAsync("user-a", Project, Quote(ImageEditOp.Generate, count: 3), default);

        quote.Value!.Estimate.EtaSeconds.Should().Be(media.EtaSeconds(LocalImageOp.Generate, 1, 0) * 3,
            "три прогона по одному, а не один батч на три (он дал бы 140)");
    }

    // Потолок задачи истёк посреди пачки: готовое не теряется — результат Ok с тем, что успело
    [Fact]
    public async Task ПотолокИстёкПосредиПачки_ГотовыеВариантыОстаются()
    {
        var media = new FakeMedia { QueuedFrom = 2 };
        var editor = Editor(media);
        editor.Ceiling = TimeSpan.FromMilliseconds(300);
        var service = Service(editor);

        var job = await RunAsync(service, Quote(ImageEditOp.Edit, count: 3), Input("сделай вечер"));

        job.Status.Should().Be(ImageEditJobStatus.Completed, job.Error);
        job.Variants.Should().Equal(1);
        service.OpenVariant("user-a", Project, job.JobId, 1).Should().NotBeNull();
        media.Cancelled.Should().Equal(["t2"], "повисший в очереди прогон снимается");
    }

    private sealed class SyncProgress(Action<EditProgress> report) : IProgress<EditProgress>
    {
        public void Report(EditProgress value) => report(value);
    }

    [Fact]
    public async Task УлучшитьЛица_ОдинПрогонFaceDetailer()
    {
        var media = new FakeMedia();
        var service = Service(Editor(media));

        var job = await RunAsync(service, Quote(ImageEditOp.EnhanceFaces), Input(""));

        job.Status.Should().Be(ImageEditJobStatus.Completed, job.Error);
        job.Model.Should().Be(LocalImageEditor.FaceDetailer);
        media.Submitted.Should().ContainSingle().Which.Op.Should().Be(LocalImageOp.FaceDetail);
    }

    // FaceDetailer образец не принимает: с персонажем в контексте лицо перерисуется «с нуля» и
    // сходство потеряется — отказ до постановки в очередь, не после
    [Fact]
    public async Task УлучшитьЛица_СПерсонажем_ОтказДоОчереди()
    {
        var media = new FakeMedia();
        var service = Service(Editor(media));

        var job = await RunAsync(service, CharacterQuote(ImageEditOp.EnhanceFaces), Input("") with { Character = Timur });

        job.Status.Should().Be(ImageEditJobStatus.Failed, job.Error);
        job.Error.Should().Contain("сходство с персонажем пропадёт");
        media.Submitted.Should().BeEmpty("перерисовка лица без образца не должна уходить в очередь");
    }

    [Fact]
    public async Task Трата_ЗаписьСНулевойСуммой_НаЗапустившего()
    {
        var service = Service(Editor(new FakeMedia()));

        var job = await RunAsync(service, Quote(ImageEditOp.Generate, count: 2), Input("кот"));

        job.Cost.Should().Be(new EditCost(0, ImageEditPriceUnits.Free));
        job.Charged.Should().BeFalse();
        var record = _spend.Records.Should().ContainSingle().Subject;
        record.OwnerId.Should().Be("user-a");
        record.Provider.Should().Be("local");
        record.CostUsd.Should().Be(0);
        record.CostCredits.Should().BeNull();
        record.Generations.Should().Be(2);
    }

    [Fact]
    public async Task ОчередьЗанята_ОтказБезТраты()
    {
        var media = new FakeMedia { Refuse = LocalImageSubmitted.Fail("Очередь занята", busy: true) };
        var service = Service(Editor(media));

        var job = await RunAsync(service, Quote(ImageEditOp.Generate), Input("кот"));

        job.Status.Should().Be(ImageEditJobStatus.Failed);
        job.Outcome.Should().Be(EditOutcome.Unavailable);
        job.Charged.Should().BeFalse();
        _spend.Records.Should().BeEmpty("задача не принята — учитывать нечего");
    }

    // ── Персонаж (живой прогон 2026-09-26: три фото — три одинаковых человека в кадре) ──

    private static readonly CharacterRef Timur = new("timur", "Тимур", null);

    private static List<ReferenceImage> Faces(int n) =>
        [.. Enumerable.Range(0, n).Select(i => new ReferenceImage(TestImages.Png(8, 8, (byte)(40 + i)), "image/png",
            ReferenceRole.Character, "Тимур"))];

    private static ImageEditQuoteRequest CharacterQuote(ImageEditOp op, bool mask = false, bool annotations = false) =>
        new(LocalImageEditor.ProviderKey, "auto", EditMode.Auto, op, 1, mask, 0, true, null, null, annotations);

    [Fact]
    public async Task ПерсонажПоТексту_УходитОднимФото_ВПравкуНаПустомХолсте()
    {
        var media = new FakeMedia();
        var service = Service(Editor(media));
        var faces = Faces(3);

        var job = await RunAsync(service, CharacterQuote(ImageEditOp.Generate),
            new ImageEditJobInput("", "Тимур сидит в кафе", null, null, null, null, faces, null, Timur));

        job.Status.Should().Be(ImageEditJobStatus.Completed, job.Error);
        var sent = media.Submitted.Should().ContainSingle().Subject;
        sent.Op.Should().Be(LocalImageOp.Generate, "с образцами адаптер строит граф правки на пустом холсте");
        sent.Images.Should().ContainSingle("Qwen-Image рисует по человеку на каждое фото")
            .Which.Should().Equal(faces[0].Bytes, "первым идёт primary-фото");
        sent.Prompt.Should().Contain("1) фото лица — персонаж «Тимур»").And.Contain("сохранить его лицо и черты");
    }

    [Fact]
    public async Task ПерсонажПоТексту_ВремяСчитаетФотоПерсонажа()
    {
        var service = Service(Editor(new FakeMedia()));

        var quote = await service.QuoteAsync("user-a", Project, CharacterQuote(ImageEditOp.Generate), default);

        quote.Value!.Estimate.EtaSeconds.Should().Be(60, "фото персонажа — прогон графа правки, а не генерации по тексту (40)");
    }

    [Fact]
    public async Task ПерсонажИПометки_ПорядокИсходникКопияМаскаФото_РолиПоНомерам()
    {
        var media = new FakeMedia();
        var service = Service(Editor(media));
        var source = TestImages.Png(8, 8, 1);
        var annotated = TestImages.Png(8, 8, 2);
        var mask = TestImages.Png(8, 8, 3);
        var faces = Faces(3);

        var job = await RunAsync(service, CharacterQuote(ImageEditOp.Edit, mask: true, annotations: true),
            new ImageEditJobInput("", "поставь сюда Тимура", null, new ImageBytes(source, "image/png"),
                new ImageBytes(mask, "image/png"), new ImageBytes(annotated, "image/png"), faces, "images/hero.png", Timur));

        job.Status.Should().Be(ImageEditJobStatus.Completed, job.Error);
        var sent = media.Submitted.Should().ContainSingle().Subject;
        // Путь с размеченной копией (ADR-028, п.7): вуаль не включается (VeilMask = null), маска
        // идёт образцом №3, как до вуали, — иначе до модели она не доходит (живой прогон 13.10)
        sent.Images.Should().HaveCount(4);
        sent.Images[0].Should().Equal(source, "холст — исходник, а не фото персонажа");
        sent.Images[1].Should().Equal(annotated);
        sent.Images[2].Should().Equal(mask);
        sent.Images[3].Should().Equal(faces[0].Bytes);
        sent.VeilMask.Should().BeNull("путь с размеченной копией: вуаль не проверена — не включаем");
        sent.KeepMask.Should().BeNull("размеченная копия может просить правку вне кисти — склейка выбросила бы её");
        sent.Prompt.Should().Contain("1) исходная картинка").And.Contain("2) та же картинка с пометками")
            .And.Contain("3) маска").And.Contain("4) фото лица — персонаж «Тимур»")
            .And.NotContain(EditRequestComposer.VeilNote);
    }

    // ── Режим B: LoRA персонажа плюс фото-образец ──

    private static readonly CharacterRef TimurLora = new("timur", "Тимур", null,
        new CharacterLora("timur.safetensors", "andreyk", 0.8));

    [Theory]
    [InlineData(ImageEditOp.Generate)]
    [InlineData(ImageEditOp.Edit)]
    public async Task ПерсонажСЛорой_УходитЛорой_ТриггеромВНачале_ИОдномФото(ImageEditOp op)
    {
        var media = new FakeMedia();
        var service = Service(Editor(media));
        var faces = Faces(3);
        var source = op == ImageEditOp.Edit ? new ImageBytes(TestImages.Png(8, 8, 1), "image/png") : null;

        var job = await RunAsync(service, CharacterQuote(op),
            new ImageEditJobInput("", "сидит в кафе", null, source, null, null, faces, op == ImageEditOp.Edit ? "images/hero.png" : null, TimurLora));

        job.Status.Should().Be(ImageEditJobStatus.Completed, job.Error);
        var sent = media.Submitted.Should().ContainSingle().Subject;
        sent.Lora.Should().Be(new LocalImageLora("timur.safetensors", 0.8));
        sent.Prompt.Should().Contain("photo of andreyk, ");
        sent.Images.Count(i => i.SequenceEqual(faces[0].Bytes)).Should().Be(1, "фото-образец остаётся: режим B = LoRA + образец");
        sent.Images.Should().HaveCount(op == ImageEditOp.Edit ? 2 : 1);
    }

    [Theory]
    [InlineData("photo of ANDREYK sitting in a cafe", "photo of ANDREYK sitting in a cafe")]
    [InlineData("сидит в кафе", "photo of andreyk, сидит в кафе")]
    [InlineData("andreykov в кафе", "photo of andreyk, andreykov в кафе")]
    [Trait("Category", "Slow")]
    public async Task ТриггерЛоры_НеДублируетсяЕслиЕстьСловом(string prompt, string expected)
    {
        var media = new FakeMedia();
        var job = await RunAsync(Service(Editor(media)), CharacterQuote(ImageEditOp.Generate),
            new ImageEditJobInput("", prompt, null, null, null, null, Faces(3), null, TimurLora));

        job.Status.Should().Be(ImageEditJobStatus.Completed, job.Error);
        media.Submitted.Should().ContainSingle().Which.Prompt.Should().StartWith(expected);
    }

    [Fact]
    public async Task ПерсонажБезЛоры_ЗапросКакРаньше()
    {
        var media = new FakeMedia();
        var job = await RunAsync(Service(Editor(media)), CharacterQuote(ImageEditOp.Generate),
            new ImageEditJobInput("", "сидит в кафе", null, null, null, null, Faces(3), null, Timur));

        job.Status.Should().Be(ImageEditJobStatus.Completed, job.Error);
        var sent = media.Submitted.Should().ContainSingle().Subject;
        sent.Lora.Should().BeNull();
        sent.Prompt.Should().NotContain("photo of");
    }

    // ── Персонаж на Klein: пять фото, без LoRA (A/B 2026-10-22) ──

    private static ImageEditQuoteRequest KleinCharacterQuote(ImageEditOp op) =>
        CharacterQuote(op) with { Model = LocalImageEditor.FluxKlein };

    [Fact]
    public async Task Klein_ПерсонажПоТексту_ПятьФото_БезЛоры_ЗапросСФотографийОбразцов()
    {
        var media = new FakeMedia();
        var faces = Faces(5);
        var character = TimurLora with { Description = "мужчина 30 лет", FacePhotos = [.. faces.Select(f => f.Bytes)] };

        var job = await RunAsync(Service(Editor(media)), KleinCharacterQuote(ImageEditOp.Generate),
            new ImageEditJobInput("", "сидит в кафе", null, null, null, null, faces, null, character));

        job.Status.Should().Be(ImageEditJobStatus.Completed, job.Error);
        var sent = media.Submitted.Should().ContainSingle().Subject;
        sent.Model.Should().Be(LocalImageEditor.FluxKlein);
        LocalImageModels.Effective(sent).Should().Be(LocalImageEditor.FluxKlein, "персонаж больше не уводит Klein на Qwen");
        sent.Images.Should().HaveCount(5, "Klein берёт пять фото как одного человека");
        sent.Images[0].Should().Equal(faces[0].Bytes, "главное фото первым");
        sent.Lora.Should().BeNull("LoRA обучены под Qwen-Image");
        sent.FaceReferences.Should().HaveCount(5, "эталон для сходства едет, как у Qwen");
        sent.Prompt.Should().Be("Человек с фотографий-образцов (на всех фото он один) — «Тимур», мужчина 30 лет: сидит в кафе")
            .And.NotContain("andreyk");
    }

    [Fact]
    public async Task Klein_ПерсонажВПравке_ХолстИПятьФото_РолиКомпозера_БезТриггера()
    {
        var media = new FakeMedia();
        var faces = Faces(5);
        var source = TestImages.Png(8, 8, 1);

        var job = await RunAsync(Service(Editor(media)), KleinCharacterQuote(ImageEditOp.Edit),
            new ImageEditJobInput("", "поставь сюда Тимура", null, new ImageBytes(source, "image/png"), null, null, faces,
                "images/hero.png", TimurLora));

        job.Status.Should().Be(ImageEditJobStatus.Completed, job.Error);
        var sent = media.Submitted.Should().ContainSingle().Subject;
        sent.Images.Should().HaveCount(6);
        sent.Images[0].Should().Equal(source);
        sent.Lora.Should().BeNull();
        sent.Prompt.Should().StartWith("поставь сюда Тимура").And.Contain("2–6) 5 фото лица одного и того же человека")
            .And.NotContain("photo of andreyk");
    }

    // ── Персонаж на H3-Image: фото без LoRA, как у Klein (замер 2026-11-11) ──

    [Fact]
    public async Task H3_ПерсонажПоТексту_ФотоБезЛоры_ЗапросСФотографийОбразцов()
    {
        var media = new FakeMedia();
        var photos = LocalImageModels.H3ImageCharacterPhotos;
        var faces = Faces(photos);
        var character = TimurLora with { Description = "мужчина 30 лет", FacePhotos = [.. faces.Select(f => f.Bytes)] };

        var job = await RunAsync(Service(Editor(media)), CharacterQuote(ImageEditOp.Generate) with { Model = LocalImageEditor.MiniMaxH3Image },
            new ImageEditJobInput("", "сидит в кафе", null, null, null, null, faces, null, character));

        job.Status.Should().Be(ImageEditJobStatus.Completed, job.Error);
        var sent = media.Submitted.Should().ContainSingle().Subject;
        sent.Model.Should().Be(LocalImageEditor.MiniMaxH3Image);
        LocalImageModels.Effective(sent).Should().Be(LocalImageEditor.MiniMaxH3Image);
        sent.Images.Should().HaveCount(photos);
        sent.Lora.Should().BeNull("LoRA обучены под Qwen-Image");
        sent.FaceReferences.Should().HaveCount(photos);
        sent.Prompt.Should().EndWith("— «Тимур», мужчина 30 лет: сидит в кафе").And.NotContain("andreyk");
    }

    [Fact]
    public async Task H3_ПравкаСКистью_УходитНаQwen_СЛорой()
    {
        var media = new FakeMedia();
        var source = TestImages.Png(8, 8, 1);

        var job = await RunAsync(Service(Editor(media)), CharacterQuote(ImageEditOp.Edit, mask: true) with { Model = LocalImageEditor.MiniMaxH3Image },
            new ImageEditJobInput("", "поставь сюда Тимура", null, new ImageBytes(source, "image/png"),
                new ImageBytes(TestImages.Png(8, 8, 255), "image/png"), null, Faces(1), "images/hero.png", TimurLora));

        job.Status.Should().Be(ImageEditJobStatus.Completed, job.Error);
        var sent = media.Submitted.Should().ContainSingle().Subject;
        LocalImageModels.Effective(sent).Should().Be(LocalImageEditor.QwenImage, "маски H3 отдаёт Qwen «качественно»");
        sent.Lora.Should().NotBeNull("на Qwen LoRA персонажа работает");
    }

    [Fact]
    public async Task Qwen_ПерсонажСЛорой_ПоПрежнемуОдноФотоИЛора()
    {
        var media = new FakeMedia();

        var job = await RunAsync(Service(Editor(media)), CharacterQuote(ImageEditOp.Generate) with { Model = LocalImageEditor.QwenImage },
            new ImageEditJobInput("", "сидит в кафе", null, null, null, null, Faces(5), null, TimurLora));

        job.Status.Should().Be(ImageEditJobStatus.Completed, job.Error);
        var sent = media.Submitted.Should().ContainSingle().Subject;
        sent.Images.Should().ContainSingle();
        sent.Lora.Should().NotBeNull();
        sent.Prompt.Should().StartWith("photo of andreyk, ");
    }

    [Fact]
    public async Task Klein_ПодстановкаНаЛицо_УходитНаQwen_СЛоройИОднимФото()
    {
        var media = new FakeMedia();
        var source = TestImages.Png(16, 16, 1);
        var mask = TestImages.Png(16, 16, 2);
        var request = new ImageEditRequest(ImageEditOp.Edit, "лицо Тимура", new ImageBytes(source, "image/png"),
            null, Faces(1), 1, null, null, LocalImageEditor.FluxKlein, TimurLora,
            FaceCrop: new LocalImageCrop(0, 0, 16, 16, 16, 16), KeepMask: new ImageBytes(mask, "image/png"));

        var result = await Editor(media).RunAsync(request, new Progress<EditProgress>(), default);

        result.Outcome.Should().Be(EditOutcome.Ok);
        var sent = media.Submitted.Should().ContainSingle().Subject;
        LocalImageModels.Effective(sent).Should().Be(LocalImageEditor.QwenImage);
        sent.Lora.Should().NotBeNull("подстановку делает Qwen — его LoRA остаётся");
        sent.Prompt.Should().StartWith("photo of andreyk, ");
    }

    [Fact]
    public void Композер_Klein_ПятьФото_АПриПодстановкеНаЛицоОдно()
    {
        var klein = new LocalImageEditor(new FakeMedia()).Models.Single(m => m.Id == LocalImageEditor.FluxKlein);
        var source = new ImageBytes(TestImages.Png(16, 16, 1), "image/png");
        var input = new ImageEditJobInput("", "сюда Тимура", null, source, null, null, Faces(7), null, Timur);

        var plain = EditRequestComposer.Compose(input, ImageEditOp.Edit, klein, 1).Value!;
        plain.References.Count(r => r.Role == ReferenceRole.Character).Should().Be(5);

        var faceSwap = EditRequestComposer.Compose(input with
        {
            Mask = new ImageBytes(TestImages.Png(16, 16, 2), "image/png"),
            FaceCrop = new LocalImageCrop(0, 0, 16, 16, 16, 16),
        }, ImageEditOp.Edit, klein, 1).Value!;
        faceSwap.References.Count(r => r.Role == ReferenceRole.Character).Should().Be(1,
            "подстановку на лицо Klein отдаёт Qwen, а тот по пяти фото нарисует пять человек");
    }

    [Fact]
    public void Klein_ЗапросПерсонажа_ОдноФото_ИЧужиеОбразцы()
    {
        var one = new ImageEditRequest(ImageEditOp.Generate, "ignored", null, null, Faces(1), 1, null, null,
            LocalImageEditor.FluxKlein, Timur, Instruction: "в кафе");
        LocalImageEditor.KleinCharacterPrompt(one).Should().Be("Человек с фотографии-образца — «Тимур»: в кафе");

        var withObject = one with
        {
            References = [.. Faces(2), new ReferenceImage(TestImages.Png(8, 8), "image/png", ReferenceRole.Object, "кот")],
        };
        LocalImageEditor.KleinCharacterPrompt(withObject).Should().BeNull("с чужими образцами — роли композера по номерам");
        LocalImageEditor.KleinCharacterPrompt(one with { Character = null }).Should().BeNull();
    }

    [Fact]
    public async Task ДорисовкаСПерсонажемСЛорой_ЛорыНет()
    {
        var media = new FakeMedia();
        var request = new ImageEditRequest(ImageEditOp.Outpaint, "дорисуй", new ImageBytes(TestImages.Png(16, 16), "image/png"),
            null, [], 1, "16:9", null, LocalImageEditor.QwenImage, TimurLora);

        var result = await Editor(media).RunAsync(request, new Progress<EditProgress>(), default);

        result.Outcome.Should().Be(EditOutcome.Ok);
        media.Submitted.Should().ContainSingle().Which.Lora.Should().BeNull();
    }

    [Fact]
    public async Task ТриФото_ОсновноеНеПервое_ВЗапросУходитОсновное()
    {
        var root = Path.Combine(_dir, "proj");
        Directory.CreateDirectory(root);
        var created = CharacterStore.Create(root, new CharacterDraft("Тимур", null,
            [.. Enumerable.Range(1, 3).Select(i => new CharacterPhotoUpload(TestImages.Jpeg((byte)i), null))]), DateTime.UtcNow).Value!;
        CharacterStore.Update(root, Owner, created.Manifest.Slug,
            new CharacterPatch(null, null, [], [], created.Manifest.Photos[2].File));
        var character = CharacterStore.ForRequest(root, Owner, created.Manifest.Slug)!;
        var media = new FakeMedia();

        var job = await RunAsync(Service(Editor(media)), CharacterQuote(ImageEditOp.Generate),
            new ImageEditJobInput("", "сидит в кафе", null, null, null, null, character.Photos, null, character.Ref));

        job.Status.Should().Be(ImageEditJobStatus.Completed, job.Error);
        var sent = media.Submitted.Should().ContainSingle().Subject;
        sent.Images.Should().ContainSingle().Which.Should().Equal(TestImages.Jpeg(3), "основное фото, а не первое в манифесте");
    }

    [Fact]
    public async Task БольшеШестнадцатиКартинок_ЧестныйОтказДоОчереди()
    {
        var media = new FakeMedia();
        var refs = Faces(16);
        var request = new ImageEditRequest(ImageEditOp.Edit, "поставь сюда Тимура",
            new ImageBytes(TestImages.Png(8, 8), "image/png"), null, refs, 1, null, null, LocalImageEditor.QwenImage, Timur);

        var result = await Editor(media).RunAsync(request, new Progress<EditProgress>(), default);

        result.Outcome.Should().Be(EditOutcome.Failed);
        result.Error.Should().Contain("не больше 16 картинок").And.Contain("в запросе 17");
        media.Submitted.Should().BeEmpty("молча обрезать нельзя — пропал бы персонаж или образец");
    }

    // У модели без потолка (nano-banana) фото персонажа едут все, одной ролью на диапазон
    [Fact]
    public void Композер_БезПотолкаФото_ВсеФотоОднойРолью()
    {
        var model = new ImageEditModelInfo("nano", "Nano",
            new ImageEditCaps([ImageEditOp.Edit], MaskSupport.AsReference, 6, 4, true));
        var input = new ImageEditJobInput("", "поставь сюда Тимура", null, new ImageBytes(TestImages.Png(8, 8), "image/png"),
            null, null, Faces(3), null, Timur);

        var request = EditRequestComposer.Compose(input, ImageEditOp.Edit, model, 1).Value!;

        request.References.Should().HaveCount(3);
        request.Prompt.Should().Contain("2–4) 3 фото лица одного и того же человека").And.Contain("на результате он один");
    }

    // ── Сходство лица: фото эталона в запросе и Similarity в результате ──

    [Theory]
    [InlineData(ImageEditOp.Generate)]
    [InlineData(ImageEditOp.Edit)]
    public async Task ПерсонажСФото_ФотоЭталонаУходитВFaceReferences_ImagesПрежние(ImageEditOp op)
    {
        var media = new FakeMedia();
        var faces = Faces(3);
        byte[][] photos = [TestImages.Jpeg(1), TestImages.Jpeg(2)];
        var character = Timur with { FacePhotos = photos };
        var source = op == ImageEditOp.Edit ? new ImageBytes(TestImages.Png(8, 8, 1), "image/png") : null;
        var request = new ImageEditRequest(op, "сидит в кафе", source, null, faces, 1, null, null, LocalImageEditor.QwenImage, character);

        var result = await Editor(media).RunAsync(request, new Progress<EditProgress>(), default);

        result.Outcome.Should().Be(EditOutcome.Ok);
        var sent = media.Submitted.Should().ContainSingle().Subject;
        sent.FaceReferences.Should().BeEquivalentTo(photos);
        sent.Images.Should().HaveCount(faces.Count + (source is null ? 0 : 1), "фото эталона в Images не входят");
    }

    // Кроп вокруг цели (ADR-028, решение 12): KeepMask — явный канал (не из References), Crop
    // прокидывается в LocalImageRequest; маска не среди образцов модели. Мутация «потерять канал»
    // (KeepMask не прокинуть) → красный; «вернуть маску в references» → красный
    [Fact]
    public async Task Подстановка_KeepMask_ИКроп_Доезжают_МаскаНеСредиОбразцов()
    {
        var media = new FakeMedia();
        var source = TestImages.Png(8, 8, 1);
        var mask = TestImages.Png(8, 8, 2);
        var face = TestImages.Png(8, 8, 3);
        var request = new ImageEditRequest(ImageEditOp.Edit, "заменить лицо",
            new ImageBytes(source, "image/png"), null,
            [new ReferenceImage(face, "image/png", ReferenceRole.Character, "Боря")],
            1, null, null, LocalImageEditor.QwenImage, null,
            FaceCrop: new LocalImageCrop(0, 0, 8, 8, 16, 16),
            KeepMask: new ImageBytes(mask, "image/png"));

        var result = await Editor(media).RunAsync(request, new Progress<EditProgress>(), default);

        result.Outcome.Should().Be(EditOutcome.Ok, result.Error);
        var sent = media.Submitted.Should().ContainSingle().Subject;
        // Маска не среди образцов: только холст + фото персонажа
        sent.Images.Should().HaveCount(2, "холст + фото персонажа, маски нет");
        sent.Images[0].Should().Equal(source, "холст — первый");
        sent.Images[1].Should().Equal(face, "фото персонажа — второй");
        // KeepMask доехал явным каналом
        sent.KeepMask.Should().Equal(mask, "KeepMask — явный канал, не из References");
        // Кроп прокинут
        sent.Crop.Should().Be(new LocalImageCrop(0, 0, 8, 8, 16, 16));
    }

    [Fact]
    public async Task БезПерсонажа_FaceReferencesНет()
    {
        var media = new FakeMedia();
        var request = new ImageEditRequest(ImageEditOp.Generate, "сидит в кафе", null, null, [], 1, null, null,
            LocalImageEditor.QwenImage, null);

        var result = await Editor(media).RunAsync(request, new Progress<EditProgress>(), default);

        result.Outcome.Should().Be(EditOutcome.Ok);
        media.Submitted.Should().ContainSingle().Which.FaceReferences.Should().BeNull();
    }

    [Fact]
    public async Task Сходство_ПереноситсяВReadyИВИтог()
    {
        var media = new FakeMedia { Similarity = 0.77 };
        var ready = new List<EditedImage>();
        var request = new ImageEditRequest(ImageEditOp.Generate, "сидит в кафе", null, null, [], 1, null, null,
            LocalImageEditor.QwenImage, Timur);

        var result = await Editor(media).RunAsync(request,
            new SyncProgress(p => { if (p.Ready is { } r) ready.AddRange(r); }), default);

        result.Outcome.Should().Be(EditOutcome.Ok);
        result.Images.Should().ContainSingle().Which.Similarity.Should().Be(0.77);
        ready.Should().ContainSingle().Which.Similarity.Should().Be(0.77);
    }
    // Шлюз IMediaGpuYieldGate: пока идёт ход локальной LLM, делящей видеокарту с ComfyUI (Gemma на
    // Video), задание ждёт и в ComfyUI не уходит — иначе арбитр выгрузил бы модель посреди хода.
    private sealed class FakeGpuGate : ClaudeHomeServer.Services.Llm.IMediaGpuYieldGate
    {
        public volatile bool Busy;
        public int Waits;
        public bool HasActiveTurns => Busy;
        public async Task<bool> WaitForQuietAsync(TimeSpan maxWait, CancellationToken ct)
        {
            Interlocked.Increment(ref Waits);
            while (Busy) await Task.Delay(5, ct);
            return true;
        }
    }

    // Мутация: убрать ожидание шлюза — задание уйдёт в ComfyUI сразу, первый assert краснеет.
    [Fact]
    public async Task ХодЛокальнойLlm_ЗаданиеЖдётКонцаХода()
    {
        var media = new FakeMedia();
        var gate = new FakeGpuGate { Busy = true };
        var editor = new LocalImageEditor(media, gate) { PollInterval = TimeSpan.FromMilliseconds(1) };
        var req = new ImageEditRequest(ImageEditOp.Generate, "котик", null, null, [], 1, "1:1", null, LocalImageEditor.QwenImageTurbo, null);

        var run = editor.RunAsync(req, new Progress<EditProgress>(), default);
        await Task.Delay(100);
        media.Submitted.Should().BeEmpty("пока идёт ход LLM на общей видеокарте, ComfyUI задание не получает");

        gate.Busy = false;
        var result = await run.WaitAsync(TimeSpan.FromSeconds(10));
        result.Outcome.Should().Be(EditOutcome.Ok);
        media.Submitted.Should().ContainSingle();
        gate.Waits.Should().Be(1);
    }

    // Хода нет — задание уходит сразу, без ожидания (шлюз не опрашивается долго).
    [Fact]
    public async Task ХодаНет_ЗаданиеУходитСразу()
    {
        var media = new FakeMedia();
        var gate = new FakeGpuGate();
        var editor = new LocalImageEditor(media, gate) { PollInterval = TimeSpan.FromMilliseconds(1) };
        var req = new ImageEditRequest(ImageEditOp.Generate, "котик", null, null, [], 1, "1:1", null, LocalImageEditor.QwenImageTurbo, null);

        var result = await editor.RunAsync(req, new Progress<EditProgress>(), default);

        result.Outcome.Should().Be(EditOutcome.Ok);
        media.Submitted.Should().ContainSingle();
        gate.Waits.Should().Be(0);
    }

    // ── Стили Krea 2 Turbo (Ш4) ──

    private static ImageEditJobInput KreaInput(string? style, params ReferenceImage[] refs) =>
        new("", "кот на крыше", null, null, null, null, refs, null, Style: style);

    private static ImageEditQuoteRequest KreaQuote(int references = 0) =>
        Quote(ImageEditOp.Generate) with { Model = LocalImageEditor.Krea2Turbo, References = references };

    [Fact]
    public void КаталогKrea2_ДевятьСтилейПлашками()
    {
        var caps = new LocalImageEditor(new FakeMedia()).Models.Single(m => m.Id == "krea2-turbo").Caps;

        caps.Styles.Should().HaveCount(9);
        caps.Styles!.Select(x => x.Id).Should().Equal(Krea2Styles.All.Select(x => x.Id));
        new LocalImageEditor(new FakeMedia()).Models.Where(m => m.Id != "krea2-turbo").Should().OnlyContain(m => m.Caps.Styles == null);
    }

    [Fact]
    public async Task Krea2_СтильУходитВШов()
    {
        var media = new FakeMedia();
        var job = await RunAsync(Service(Editor(media)), KreaQuote(), KreaInput("neondrip"));

        job.Status.Should().Be(ImageEditJobStatus.Completed, job.Error);
        var sent = media.Submitted.Should().ContainSingle().Subject;
        sent.Model.Should().Be(LocalImageModels.Krea2Turbo);
        sent.KreaStyle.Should().Be("neondrip");
        sent.StyleReference.Should().BeFalse();
        sent.Images.Should().BeEmpty();
    }

    [Fact]
    public async Task Krea2_НеизвестныйСтиль_БезСтиля()
    {
        var media = new FakeMedia();
        await RunAsync(Service(Editor(media)), KreaQuote(), KreaInput("нет-такого"));

        media.Submitted.Should().ContainSingle().Subject.KreaStyle.Should().BeNull();
    }

    [Fact]
    public async Task Krea2_ОдинОбразецСРольюСтиль_СтильПоОбразцу()
    {
        var media = new FakeMedia();
        var job = await RunAsync(Service(Editor(media)), KreaQuote(references: 1),
            KreaInput("darkbrush", new ReferenceImage(TestImages.Png(8, 8), "image/png", ReferenceRole.Style, "стиль")));

        job.Status.Should().Be(ImageEditJobStatus.Completed, job.Error);
        var sent = media.Submitted.Should().ContainSingle().Subject;
        sent.StyleReference.Should().BeTrue();
        sent.Images.Should().ContainSingle();
        sent.KreaStyle.Should().BeNull("образец важнее плашки стиля");
        LocalImageModels.Effective(sent).Should().Be(LocalImageModels.Krea2Turbo);
        sent.Prompt.Should().Be("кот на крыше", "роли образцов в текст не пишутся");
    }

    [Theory]
    [InlineData(ReferenceRole.Object)]
    [InlineData(ReferenceRole.Character)]
    public async Task Krea2_ОбразецДругойРоли_УходитНаQwen(ReferenceRole role)
    {
        var media = new FakeMedia();
        await RunAsync(Service(Editor(media)), KreaQuote(references: 1),
            KreaInput(null, new ReferenceImage(TestImages.Png(8, 8), "image/png", role, "образец")));

        var sent = media.Submitted.Should().ContainSingle().Subject;
        sent.StyleReference.Should().BeFalse();
        LocalImageModels.Effective(sent).Should().Be(LocalImageModels.Quality);
    }

    [Fact]
    public async Task Krea2_КотировкаСОдНимОбразцом_СчитаетсяПоKrea()
    {
        var media = new FakeMedia();
        var service = Service(Editor(media));

        await service.QuoteAsync("user-a", Project, KreaQuote(references: 1), default);
        media.EtaModels.Should().Contain(LocalImageEditor.Krea2Turbo).And.NotContain(LocalImageEditor.QwenImage);

        while (media.EtaModels.TryDequeue(out _)) { }
        await service.QuoteAsync("user-a", Project, KreaQuote(references: 2), default);
        media.EtaModels.Should().Contain(LocalImageEditor.QwenImage, "два образца — Qwen");
    }

    // R-Р52 minor 1: лимит частоты шва (RetryAfterSeconds) задаёт паузу следующего опроса, а не
    // собственный PollInterval. Если ветку игнорировать, второй опрос придёт через 10 мс — красный
    [Fact]
    public async Task ЛимитЧастотыШва_СледующийОпросЖдётRetryAfter()
    {
        var media = new FakeMedia
        {
            PollAnswer = n => n == 1
                ? new LocalImagePoll(LocalImageState.Running, null, [], null,
                    "Лимит частоты шлюза: повторите через 1 с", RetryAfterSeconds: 1)
                : new LocalImagePoll(LocalImageState.Completed, null,
                    [new LocalImageFile(TestImages.Png(8, 8), "image/png")], null),
        };
        var editor = new LocalImageEditor(media) { PollInterval = TimeSpan.FromMilliseconds(10) };
        var request = new ImageEditRequest(ImageEditOp.Generate, "кот", null, null, [], 1,
            null, null, LocalImageEditor.FluxKlein, null);

        var sw = System.Diagnostics.Stopwatch.StartNew();
        var result = await editor.RunAsync(request, new Progress<EditProgress>(), default);
        sw.Stop();

        result.Outcome.Should().Be(EditOutcome.Ok, result.Error);
        media.PollCalls.Should().Be(2, "первый опрос — лимит частоты, второй — готовый результат");
        sw.Elapsed.Should().BeGreaterThanOrEqualTo(TimeSpan.FromMilliseconds(900),
            $"второй опрос не ждал Retry-After: {sw.Elapsed}");
    }
}
