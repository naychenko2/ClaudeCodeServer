using System.Text.Json.Nodes;
using ClaudeHomeServer.Services.Images.LocalMedia;
using ClaudeHomeServer.Services.ImageEditor;
using ClaudeHomeServer.Services.Media;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services;

// Ручные локальные модели (задача ececa8be): pi-H3 1.5 в шве видео, Ideogram 4.6 NF4 и BEN3 — воркером узла CcsAudioWorker.
// Без машинного тумблера модель не установлена: Installed — false, запуск — честный отказ без постановки в очередь
public class LocalManualModelsTests
{
    private static JsonObject Inputs(JsonObject wf, string node) => wf[node]!["inputs"]!.AsObject();

    private static IConfiguration Config(params (string Key, string Value)[] extra)
    {
        var values = new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(Path.GetTempPath(), "manual_" + Guid.NewGuid().ToString("N"), "projects.json"),
            ["LocalMedia:Enabled"] = "true",
            ["LocalMedia:ComfyUrl"] = "http://comfy.test:8188",
        };
        foreach (var (k, v) in extra) values[k] = v;
        return new ConfigurationBuilder().AddInMemoryCollection(values).Build();
    }

    private static (LocalImageMediaAdapter Images, LocalVideoMediaAdapter Video) Build(FakeComfy comfy, IConfiguration config)
    {
        var client = new ComfyClient(new FakeComfyFactory(comfy), config);
        var images = new LocalImageMediaAdapter(client, config, NullLogger<LocalImageMediaAdapter>.Instance);
        return (images, new LocalVideoMediaAdapter(client, config, images, NullLogger<LocalVideoMediaAdapter>.Instance));
    }

    // ── pi-H3 1.5 ────────────────────────────────────────────────────────────────

    [Fact]
    public void Граф_pi_H3_совпадает_с_эталоном_A_B()
    {
        var reference = ComfyReferenceFiles.Graph("pih3_1344x768_124");
        var prompt = Inputs(reference, "i2v")["prompt"]!.GetValue<string>();

        var wf = ComfyWorkflows.PiH3Video("ab-2111/frames/s1_a_00001_.png", "ab-2111/frames/s1_b_00001_.png", prompt, 20261121, "pi-s1");

        ComfyGraphDiff.Compare(wf, reference).Should().BeEmpty();
    }

    [Fact]
    public void Граф_pi_H3_тяжёлый_для_арбитра()
    {
        string[] markers = ["h3", "minimax", "video", "fasth3", "whisper"];
        var text = ComfyWorkflows.PiH3Video("a.png", "b.png", "x", 1, "ccs/x").ToJsonString().ToLowerInvariant();
        markers.Should().Contain(m => text.Contains(m));
    }

    private static LocalVideoRequest Pi(byte[]? last, int seconds = 5) =>
        new("лиса бежит по полю", LocalMediaTestImages.Png(1344, 768), last, seconds, "full", null, 7, Model: LocalVideoModels.PiH3);

    [Fact]
    public async Task pi_H3_без_тумблера_не_установлена_и_не_ставится()
    {
        var comfy = new FakeComfy();
        var (_, video) = Build(comfy, Config());

        video.Installed(LocalVideoModels.PiH3).Should().BeFalse();
        var submitted = await video.SubmitAsync(Pi(LocalMediaTestImages.Png(1344, 768)), default);

        submitted.Ticket.Should().BeNull();
        submitted.Error.Should().Contain("не установлена");
        comfy.Prompts.Should().BeEmpty();
        comfy.Uploads.Should().BeEmpty();
    }

    [Fact]
    public async Task pi_H3_с_тумблером_грузит_оба_кадра_и_ставит_свой_граф()
    {
        var comfy = new FakeComfy();
        var (_, video) = Build(comfy, Config(("LocalMedia:PiH3Enabled", "true")));

        video.Installed(LocalVideoModels.PiH3).Should().BeTrue();
        video.Installed(LocalVideoModels.MiniMaxH3).Should().BeFalse("H3 — базовая модель, тумблер установки ей не нужен");
        video.EtaSeconds(Pi(LocalMediaTestImages.Png(8, 8))).Should().Be(LocalVideoMediaAdapter.PiH3EtaSeconds);
        var submitted = await video.SubmitAsync(Pi(LocalMediaTestImages.Png(1344, 768)), default);

        submitted.Ticket.Should().NotBeNull(submitted.Error);
        comfy.Uploads.Should().HaveCount(2);
        var graph = comfy.Prompts.Single()["prompt"]!.AsObject();
        Inputs(graph, "adapter")["adapter_name"]!.GetValue<string>().Should().Be(ComfyWorkflows.PiH3Adapter);
        Inputs(graph, "sampler_sched")["steps"]!.GetValue<int>().Should().Be(2);
        Inputs(graph, "img_last")["image"]!.GetValue<string>().Should().Contain("-last");

        comfy.CompleteVideo(submitted.Ticket!, comfy.Uploads[0][..35], [1, 2, 3], withLatents: false);
        var poll = await video.PollAsync(submitted.Ticket!, default);
        poll.State.Should().Be(LocalVideoState.Completed);
        video.CanUpscale(submitted.Ticket!).Should().BeFalse("у pi-H3 нет латентов для «Макс»");
    }

    [Theory]
    [InlineData(false, 5, "двумя кадрами")]
    [InlineData(true, 10, "5 секунд")]
    public async Task pi_H3_отказывает_вне_проверенного_профиля(bool withLast, int seconds, string part)
    {
        var comfy = new FakeComfy();
        var (_, video) = Build(comfy, Config(("LocalMedia:PiH3Enabled", "true")));

        var submitted = await video.SubmitAsync(Pi(withLast ? LocalMediaTestImages.Png(8, 8) : null, seconds), default);

        submitted.Ticket.Should().BeNull();
        submitted.Error.Should().Contain(part);
        comfy.Prompts.Should().BeEmpty();
    }

    // ── SANA-Video 2.5 (SANA-2) ────────────────────────────────────────────────

    private static LocalVideoRequest Sana(LocalJobOrigin? origin = null, byte[]? first = null, byte[]? last = null,
        int seconds = 5, string size = "full", bool? fast = null, long seed = 42) =>
        new("кот потягивается на солнце", first ?? [], last, seconds, size, fast, seed, origin, Model: LocalVideoModels.Sana25);

    [Fact]
    public async Task SanaInstalled_безТумблера_неУстановленаИНеСтавится()
    {
        var comfy = new FakeComfy();
        var (_, video) = Build(comfy, Config());

        video.Installed(LocalVideoModels.Sana25).Should().BeFalse();
        var submitted = await video.SubmitAsync(Sana(), default);

        submitted.Ticket.Should().BeNull();
        submitted.Error.Should().Contain("не установлена");
        comfy.Prompts.Should().BeEmpty();
        comfy.Uploads.Should().BeEmpty();
    }

    [Fact]
    public async Task SanaInstalled_сТумблером_доступнаИСтавитСвойГраф_PiH3Независима()
    {
        var comfy = new FakeComfy();
        var (_, video) = Build(comfy, Config(("LocalMedia:Sana25Enabled", "true")));

        video.Installed(LocalVideoModels.Sana25).Should().BeTrue();
        video.Installed(LocalVideoModels.PiH3).Should().BeFalse("pi-H3 — свой тумблер, установка независима");
        video.Installed(LocalVideoModels.MiniMaxH3).Should().BeFalse("H3 — базовая модель, тумблер установки ей не нужен");
        video.EtaSeconds(Sana()).Should().Be(LocalVideoMediaAdapter.Sana25EtaSeconds);
        video.EtaSeconds(Sana(seconds: 10)).Should().BeNull("проверен только профиль 5 секунд");
        video.UpscaleEtaSeconds(Sana()).Should().BeNull("у SANA нет апскейла «Макс»");

        var submitted = await video.SubmitAsync(Sana(), default);

        submitted.Ticket.Should().NotBeNull(submitted.Error);
        submitted.EtaSeconds.Should().Be(LocalVideoMediaAdapter.Sana25EtaSeconds);
        submitted.Busy.Should().BeFalse();
        submitted.EtaSeconds.Should().BeGreaterThanOrEqualTo(75, "холодная оценка с запасом: замер SANA-1 — 73,7 с от отправки");
        // Съёмка только по тексту: загружать нечего
        comfy.Uploads.Should().BeEmpty();
        var graph = comfy.Prompts.Single()["prompt"]!.AsObject();
        Inputs(graph, "1")["model_name"]!.GetValue<string>().Should().Be(ComfyWorkflows.Sana25Model);
        Inputs(graph, "2")["text_encoder_name"]!.GetValue<string>().Should().Be(ComfyWorkflows.Sana25TextEncoder);
        Inputs(graph, "3")["width"]!.GetValue<int>().Should().Be(1344);
        Inputs(graph, "3")["height"]!.GetValue<int>().Should().Be(768);
        Inputs(graph, "3")["duration"]!.GetValue<int>().Should().Be(5);
        Inputs(graph, "3")["fps"]!.GetValue<int>().Should().Be(24);
        Inputs(graph, "3")["steps"]!.GetValue<int>().Should().Be(4);
        Inputs(graph, "3")["seed"]!.GetValue<long>().Should().Be(42);
        Inputs(graph, "3")["audio_vae_source"]!.GetValue<string>().Should().Be("/home/an/sana25-254b252d/assets");
        Inputs(graph, "6")["format"]!.GetValue<string>().Should().Be("mp4");
        Inputs(graph, "6")["format.codec"]!.GetValue<string>().Should().Be("h264");
        graph.Should().NotContainKey("img").And.NotContainKey("img_last");
        // Выход в OutputFolder/{id}: префикс — каталог output ComfyUI и id съёмки (lv_ + 32 hex)
        var prefix = Inputs(graph, "6")["filename_prefix"]!.GetValue<string>();
        prefix.Should().StartWith(ComfyWorkflows.OutputFolder + "/");
        LocalVideoMediaAdapter.LooksLikeShotId(prefix[(ComfyWorkflows.OutputFolder + "/").Length..])
            .Should().BeTrue("имя выхода строится из id съёмки");

        comfy.CompleteVideo(submitted.Ticket!, "sana", [1, 2, 3], withLatents: false);
        var poll = await video.PollAsync(submitted.Ticket!, default);
        poll.State.Should().Be(LocalVideoState.Completed);
        poll.File!.HasSound.Should().BeTrue("звук SANA генерирует сэмплер");
        video.CanUpscale(submitted.Ticket!).Should().BeFalse("у SANA нет латентов для «Макс»");
    }

    [Theory]
    [InlineData(true, false)]
    [InlineData(false, true)]
    [InlineData(true, true)]
    public async Task SanaRejectsFrames_КадрыОтказДоОчереди(bool withFirst, bool withLast)
    {
        var comfy = new FakeComfy();
        var (_, video) = Build(comfy, Config(("LocalMedia:Sana25Enabled", "true")));

        var submitted = await video.SubmitAsync(Sana(
            first: withFirst ? LocalMediaTestImages.Png(8, 8) : [],
            last: withLast ? LocalMediaTestImages.Png(8, 8) : null), default);

        submitted.Ticket.Should().BeNull();
        submitted.Error.Should().Contain("только по тексту");
        submitted.Busy.Should().BeFalse("отказ по запросу, а не по занятости");
        comfy.Prompts.Should().BeEmpty();
        comfy.Uploads.Should().BeEmpty();
    }

    [Fact]
    public async Task SanaRejectsFrames_ПустойМассивLastFrameОтказДоОчереди()
    {
        var comfy = new FakeComfy();
        var (_, video) = Build(comfy, Config(("LocalMedia:Sana25Enabled", "true")));

        // Непустая ссылка на пустой массив — попытка подать кадр B, а не «кадров нет»
        var submitted = await video.SubmitAsync(Sana(last: []), default);

        submitted.Ticket.Should().BeNull();
        submitted.Error.Should().Contain("только по тексту");
        submitted.Busy.Should().BeFalse("отказ по запросу, а не по занятости");
        comfy.Prompts.Should().BeEmpty();
        comfy.Uploads.Should().BeEmpty();
    }

    [Theory]
    [InlineData(10, "full")]
    [InlineData(3, "full")]
    [InlineData(5, "half")]
    [InlineData(5, "portrait")]
    public async Task SanaRejectsFrames_НеверныеSecondsИSizeОтказДоОчереди(int seconds, string size)
    {
        var comfy = new FakeComfy();
        var (_, video) = Build(comfy, Config(("LocalMedia:Sana25Enabled", "true")));

        var submitted = await video.SubmitAsync(Sana(seconds: seconds, size: size), default);

        submitted.Ticket.Should().BeNull();
        submitted.Error.Should().NotBeNullOrEmpty();
        submitted.Busy.Should().BeFalse();
        comfy.Prompts.Should().BeEmpty();
        comfy.Uploads.Should().BeEmpty();
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task SanaRejectsFrames_ПустыеКадрыПятьСекundFullПринимаются_FastНеВлияет(bool fast)
    {
        var comfy = new FakeComfy();
        var (_, video) = Build(comfy, Config(("LocalMedia:Sana25Enabled", "true")));

        // Валидный профиль: [] и null вместо кадров, 5 секунд, full; Fasttrue/false/null — не действует
        var submitted = await video.SubmitAsync(Sana(first: [], last: null, seconds: 5, size: "full", fast: fast), default);

        submitted.Ticket.Should().NotBeNull(submitted.Error);
        comfy.Prompts.Should().HaveCount(1);
        comfy.Uploads.Should().BeEmpty();
    }

    // Освобождение VRAM перед заданием SANA (дефект 1b6acae3): узел грузит ~23 ГиБ мимо
    // model_management, ComfyUI модели прошлых графов перед ним не выгружает
    [Fact]
    public async Task SanaFreeVram_FreeПередПостановкойСФлагами()
    {
        var comfy = new FakeComfy();
        var (_, video) = Build(comfy, Config(("LocalMedia:Sana25Enabled", "true")));

        var submitted = await video.SubmitAsync(Sana(), default);

        submitted.Ticket.Should().NotBeNull(submitted.Error);
        // Порядок запросов: сначала выгрузка VRAM, потом постановка графа
        var free = comfy.Requests.IndexOf("POST /free");
        var prompt = comfy.Requests.IndexOf("POST /prompt");
        free.Should().BeGreaterThanOrEqualTo(0, "/free зовётся перед заданием SANA");
        prompt.Should().BeGreaterThan(free, "выгрузка VRAM предшествует постановке графа");
        var body = comfy.FreeCalls.Single();
        body["unload_models"]!.GetValue<bool>().Should().BeTrue("модели прошлых графов должны выгрузиться");
        body["free_memory"]!.GetValue<bool>().Should().BeTrue("кэш памяти тоже освобождается");
    }

    [Fact]
    public async Task SanaFreeVram_СбойFreeНеРоняетСъёмкуИПишетПредупреждение()
    {
        var comfy = new FakeComfy { FailFree = true };
        var log = new CapturingLogger();
        var config = Config(("LocalMedia:Sana25Enabled", "true"));
        var client = new ComfyClient(new FakeComfyFactory(comfy), config);
        var images = new LocalImageMediaAdapter(client, config, NullLogger<LocalImageMediaAdapter>.Instance);
        var video = new LocalVideoMediaAdapter(client, config, images, log);

        // /free отказал (500): съёмка продолжается, задача встаёт в очередь — сбой выгрузки не повод отменить съёмку
        var submitted = await video.SubmitAsync(Sana(), default);

        submitted.Ticket.Should().NotBeNull(submitted.Error);
        submitted.Busy.Should().BeFalse("сбой /free — не занятость");
        comfy.Prompts.Should().HaveCount(1, "постановка графа состоялась несмотря на отказ /free");
        log.Messages.Should().Contain(m => m.Contains("Не удалось выгрузить VRAM"),
            "предупреждение в логе, а не молчаливое продолжение");
    }

    // SANA-6b: ComfyUI завис — /free упёрся в таймаут HttpClient (60 с). Таймаут НЕ отмена
    // (токен вызова жив): съёмка не падает с ложным «не уложилось в N минут», а ставится дальше
    [Fact]
    public async Task SanaFreeVram_TaymautFreePerezhivaetsyaISyomkaProdoljaetsya()
    {
        var comfy = new FakeComfy
        {
            // Подставной TaskCanceledException, какой бросает HttpClient по таймауту: токен вызова не отменён
            OnFree = () => throw new TaskCanceledException("The request canceled because the timeout elapsed."),
        };
        var log = new CapturingLogger();
        var config = Config(("LocalMedia:Sana25Enabled", "true"));
        var client = new ComfyClient(new FakeComfyFactory(comfy), config);
        var images = new LocalImageMediaAdapter(client, config, NullLogger<LocalImageMediaAdapter>.Instance);
        var video = new LocalVideoMediaAdapter(client, config, images, log);

        var submitted = await video.SubmitAsync(Sana(), default);

        submitted.Ticket.Should().NotBeNull(submitted.Error);
        submitted.Busy.Should().BeFalse("таймаут /free — не занятость очереди");
        comfy.Requests.Should().Contain("POST /free");
        comfy.Prompts.Should().HaveCount(1, "задача встаёт в очередь несмотря на таймаут /free");
        log.Messages.Should().Contain(m => m.Contains("Не удалось выгрузить VRAM"),
            "предупреждение в логе, а не молчаливое продолжение");
    }

    // SANA-6b: отмена пользователя во время /free не маскируется под «сбой выгрузки» — токен
    // вызова отменён, исключение уходит наверх и прерывает съёмку
    [Fact]
    public async Task SanaFreeVram_OtmanaVoVremyaFreePreryvaetSyomku()
    {
        using var cts = new CancellationTokenSource();
        var comfy = new FakeComfy
        {
            // Отмена посреди запроса: настоящий клиент бросает с отменённым токеном — подставляем то же
            OnFree = () => { cts.Cancel(); throw new TaskCanceledException("The operation is canceled."); },
        };
        var config = Config(("LocalMedia:Sana25Enabled", "true"));
        var client = new ComfyClient(new FakeComfyFactory(comfy), config);
        var images = new LocalImageMediaAdapter(client, config, NullLogger<LocalImageMediaAdapter>.Instance);
        var video = new LocalVideoMediaAdapter(client, config, images, NullLogger<LocalVideoMediaAdapter>.Instance);

        var submit = () => video.SubmitAsync(Sana(), cts.Token);

        await submit.Should().ThrowAsync<OperationCanceledException>("отмена пользователя прерывает съёмку, а не гасится как сбой /free");
        comfy.Prompts.Should().BeEmpty("съёмка прервана до постановки графа");
    }

    private sealed class CapturingLogger : ILogger<LocalVideoMediaAdapter>
    {
        public List<string> Messages { get; } = [];
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;
        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception,
            Func<TState, Exception?, string> formatter) => Messages.Add(formatter(state, exception));
    }

    [Fact]
    public async Task SanaCancelRetry_ОтменаПервойIPovtorNeSmeivayutRezultatUBorkuIUCHet()
    {
        var comfy = new FakeComfy();
        var ledger = new ComfyPromptLedger();
        var config = Config(("LocalMedia:Sana25Enabled", "true"));
        var client = new ComfyClient(new FakeComfyFactory(comfy), config);
        var images = new LocalImageMediaAdapter(client, config, NullLogger<LocalImageMediaAdapter>.Instance);
        var video = new LocalVideoMediaAdapter(client, config, images,
            NullLogger<LocalVideoMediaAdapter>.Instance, ledger: ledger);
        var origin = new LocalJobOrigin("owner-1", null, "video", "video-editor", true);

        var first = await video.SubmitAsync(Sana(origin, seed: 42), default);
        first.Ticket.Should().NotBeNull(first.Error);

        // Чужой прогон идёт: позиция первой — не нулевая, отмена снимает её из ждущих (не interrupt)
        comfy.Running.Add("chuz-idetsya");
        (await video.CancelAsync(first.Ticket!, default)).Should().BeTrue();
        comfy.Pending.Should().NotContain(first.Ticket!);

        // Повтор — свой prompt_id и свой seed
        var retry = await video.SubmitAsync(Sana(origin, seed: 43), default);
        retry.Ticket.Should().NotBeNull(retry.Error);
        retry.Ticket!.Should().NotBe(first.Ticket);

        // Учёт не смешался: у первой — cancelled, у повтора — свой прогон со своим origin
        ledger.TryGet(first.Ticket!, out var firstRecord).Should().BeTrue();
        firstRecord!.Outcome.Should().Be("cancelled");
        ledger.TryGet(retry.Ticket!, out var retryRecord).Should().BeTrue();
        retryRecord!.Outcome.Should().BeNull("повтор ещё идёт");
        retryRecord.Origin!.OwnerId.Should().Be("owner-1");
        retryRecord.Details!.Model.Should().Be(LocalVideoModels.Sana25);
        retryRecord.Details.Params!.Steps.Should().Be(4);
        retryRecord.EtaSeconds.Should().Be(LocalVideoMediaAdapter.Sana25EtaSeconds);

        // Готовится только повтор: результат ложится на его тикет
        comfy.CompleteVideo(retry.Ticket!, "retry", [1, 2, 3], withLatents: false);
        var poll = await video.PollAsync(retry.Ticket!, default);
        poll.State.Should().Be(LocalVideoState.Completed);
        ledger.TryGet(retry.Ticket!, out var doneRecord).Should().BeTrue();
        doneRecord!.Outcome.Should().Be("completed");

        // Отмена первой уже ничего не находит: из очереди она пропала
        (await video.CancelAsync(first.Ticket!, default)).Should().BeFalse();
        // Опрос снятой первой не отдаёт результат повтора: своей истории нет
        var gone = await video.PollAsync(first.Ticket!, default);
        gone.State.Should().Be(LocalVideoState.Failed);
        gone.Error.Should().Contain("пропала");
    }

    [Fact]
    public async Task SanaCancelRetry_ПереполнениеОчередиДаётBusyBezPostanovki()
    {
        var comfy = new FakeComfy();
        var (_, video) = Build(comfy, Config(("LocalMedia:Sana25Enabled", "true")));
        // Чужие прогоны до потолка общей очереди (MaxComfyQueue = 4 по умолчанию)
        comfy.Pending.AddRange(["chuz1", "chuz2", "chuz3", "chuz4"]);

        var submitted = await video.SubmitAsync(Sana(), default);

        submitted.Busy.Should().BeTrue();
        submitted.Ticket.Should().BeNull();
        submitted.Error.Should().Contain("занята");
        comfy.Prompts.Should().BeEmpty("отказ до постановки в очередь");
    }

    [Fact]
    public async Task SanaCancelRetry_BityeOtvetNeRonyaetProcess()
    {
        var comfy = new FakeComfy();
        var (_, video) = Build(comfy, Config(("LocalMedia:Sana25Enabled", "true")));
        var submitted = await video.SubmitAsync(Sana(), default);
        submitted.Ticket.Should().NotBeNull(submitted.Error);

        // Битая запись истории: статус и выходы — не те типы, что ждёт разбор
        comfy.History[submitted.Ticket!] = JsonNode.Parse(
            """{"status": "не-объект", "outputs": [1, 2, 3], "prompt_id": 42}""")!.AsObject();
        var broken = await video.PollAsync(submitted.Ticket!, default);
        broken.State.Should().Be(LocalVideoState.Running, "ошибки разбора — не наружу, задача считается идущей");

        // Задача «завершена», но файла в /view нет: ComfyException гасится опросом, процесс жив
        comfy.CompleteVideo(submitted.Ticket!, "gone-file", [1, 2, 3], withLatents: false);
        comfy.Files.Clear();
        var missing = await video.PollAsync(submitted.Ticket!, default);
        missing.State.Should().Be(LocalVideoState.Running);
        missing.Warning.Should().NotBeNullOrEmpty();
    }

    // ── Ideogram 4.6 NF4 и BEN3 ─────────────────────────────────────────────────

    private static LocalImageRequest Ideogram(LocalImageOp op, params byte[][] images) =>
        new(op, "афиша «НОЧНОЙ САД»", images, null, 1, Seed: 42, Model: LocalImageModels.IdeogramNf4);

    private static LocalImageRequest Ben3(params byte[][] images) =>
        new(LocalImageOp.Edit, "", images, null, 1, Model: LocalImageModels.Ben3);

    private static JsonObject Worker(FakeComfy comfy)
    {
        var graph = comfy.Prompts.Single()["prompt"]!.AsObject();
        var node = graph.Single(p => p.Value!["class_type"]!.GetValue<string>() == "CcsAudioWorker").Value!;
        return node["inputs"]!.AsObject();
    }

    [Theory]
    [InlineData(LocalImageModels.IdeogramNf4)]
    [InlineData(LocalImageModels.Ben3)]
    public async Task Без_тумблера_картинки_не_установлены_и_не_ставятся(string model)
    {
        var comfy = new FakeComfy();
        var (images, _) = Build(comfy, Config());

        images.Installed(model).Should().BeFalse();
        var request = model == LocalImageModels.Ben3 ? Ben3(LocalMediaTestImages.Png(8, 8)) : Ideogram(LocalImageOp.Generate);
        var submitted = await images.SubmitAsync(request, default);

        submitted.Ticket.Should().BeNull();
        submitted.Error.Should().Contain("не установлена");
        comfy.Prompts.Should().BeEmpty();
    }

    [Fact]
    public async Task Ideogram_генерация_768_идёт_воркером_без_картинок()
    {
        var comfy = new FakeComfy();
        var (images, _) = Build(comfy, Config(("LocalMedia:IdeogramNf4Enabled", "true")));

        images.Installed(LocalImageModels.IdeogramNf4).Should().BeTrue();
        images.Installed(LocalImageModels.Ben3).Should().BeFalse("тумблеры независимы");
        var submitted = await images.SubmitAsync(Ideogram(LocalImageOp.Generate), default);

        submitted.Ticket.Should().NotBeNull(submitted.Error);
        var inputs = Worker(comfy);
        inputs["op"]!.GetValue<string>().Should().Be(ComfyWorkflows.WorkerIdeogram);
        var p = JsonNode.Parse(inputs["params_json"]!.GetValue<string>())!.AsObject();
        p["prompt"]!.GetValue<string>().Should().Be("афиша «НОЧНОЙ САД»");
        p["seed"]!.GetValue<long>().Should().Be(42);
        p["width"]!.GetValue<int>().Should().Be(768);
        p["height"]!.GetValue<int>().Should().Be(768);
        inputs["inputs"]!.GetValue<string>().Should().BeEmpty();
        comfy.Uploads.Should().BeEmpty();
    }

    [Fact]
    public async Task Ideogram_правка_грузит_одну_картинку_и_отдаёт_PNG()
    {
        var comfy = new FakeComfy();
        var (images, _) = Build(comfy, Config(("LocalMedia:IdeogramNf4Enabled", "true")));

        var submitted = await images.SubmitAsync(Ideogram(LocalImageOp.Edit, LocalMediaTestImages.Png(16, 16)), default);

        submitted.Ticket.Should().NotBeNull(submitted.Error);
        comfy.Uploads.Should().ContainSingle();
        var inputs = Worker(comfy);
        inputs["inputs"]!.GetValue<string>().Should().EndWith(comfy.Uploads[0]).And.NotContain("\n");
        JsonNode.Parse(inputs["params_json"]!.GetValue<string>())!.AsObject().Should().NotContainKey("width");

        var png = LocalMediaTestImages.Png(16, 16);
        comfy.CompleteAudio(submitted.Ticket!, [], ("ie_x_ideogram.png", png));
        var done = await images.PollAsync(submitted.Ticket!, default);
        done.State.Should().Be(LocalImageState.Completed);
        done.Files.Should().ContainSingle().Which.Bytes.Should().Equal(png);
    }

    [Fact]
    public async Task Ideogram_отказывает_в_масках_и_нескольких_картинках()
    {
        var comfy = new FakeComfy();
        var (images, _) = Build(comfy, Config(("LocalMedia:IdeogramNf4Enabled", "true")));
        var png = LocalMediaTestImages.Png(8, 8);

        (await images.SubmitAsync(Ideogram(LocalImageOp.Edit, png) with { EraseMask = png }, default)).Error.Should().Contain("без масок");
        (await images.SubmitAsync(Ideogram(LocalImageOp.Edit, png, png), default)).Error.Should().Contain("ровно одна");
        (await images.SubmitAsync(Ideogram(LocalImageOp.Generate) with { Prompt = " " }, default)).Error.Should().Contain("запрос");
        comfy.Prompts.Should().BeEmpty();
    }

    [Fact]
    public async Task BEN3_убирает_фон_воркером_по_одной_картинке()
    {
        var comfy = new FakeComfy();
        var (images, _) = Build(comfy, Config(("LocalMedia:Ben3Enabled", "true")));

        images.EtaSeconds(LocalImageOp.Edit, 1, 1, LocalImageModels.Ben3).Should().Be(LocalImageMediaAdapter.Ben3EtaSeconds);
        var submitted = await images.SubmitAsync(Ben3(LocalMediaTestImages.Png(8, 8)), default);

        submitted.Ticket.Should().NotBeNull(submitted.Error);
        var inputs = Worker(comfy);
        inputs["op"]!.GetValue<string>().Should().Be(ComfyWorkflows.WorkerBen3);
        inputs["params_json"]!.GetValue<string>().Should().Be("{}");
        (await images.SubmitAsync(Ben3(), default)).Error.Should().Contain("ровно одна");
    }
}
