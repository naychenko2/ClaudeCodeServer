using System.Text.Json.Nodes;
using ClaudeHomeServer.Services.Images.LocalMedia;
using ClaudeHomeServer.Services.ImageEditor;
using ClaudeHomeServer.Services.Media;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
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
