using System.Diagnostics;
using System.Text;
using ClaudeHomeServer.Services.Images.LocalMedia;
using ClaudeHomeServer.Services.ImageEditor;
using ClaudeHomeServer.Services.Media;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using SkiaSharp;
using Xunit;

namespace ClaudeHomeServer.Tests.Services;

// Живой smoke ручных моделей (задача ececa8be) против настоящего ComfyUI с узлами piFlow и узлом CcsAudioWorker, где
// заведены семейства ideogram и ben3. Включается переменной CCS_LIVE_COMFY (адрес ComfyUI), иначе пропускается.
// Аренду арбитра GPU берёт тот, кто запускает. Кадры pi-H3 — CCS_LIVE_FRAME_A/B, картинка для BEN3 — CCS_LIVE_BEN3_INPUT
// (без них — синтетика ffmpeg и картинка Ideogram). Результаты кладутся в CCS_LIVE_OUT (по умолчанию /tmp/manual-live)
public class LocalManualModelsLiveTests
{
    private sealed class Http(string url) : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => new() { BaseAddress = new Uri(url.TrimEnd('/') + "/"), Timeout = TimeSpan.FromSeconds(60) };
    }

    private static readonly string? Url = Environment.GetEnvironmentVariable("CCS_LIVE_COMFY");
    private static readonly string OutDir = Environment.GetEnvironmentVariable("CCS_LIVE_OUT") ?? "/tmp/manual-live";

    private static (LocalImageMediaAdapter Images, LocalVideoMediaAdapter Video) Build()
    {
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["LocalMedia:Enabled"] = "true", ["LocalMedia:ComfyUrl"] = Url,
            ["LocalMedia:PiH3Enabled"] = "true", ["LocalMedia:IdeogramNf4Enabled"] = "true", ["LocalMedia:Ben3Enabled"] = "true",
            ["LocalMedia:Sana25Enabled"] = "true",
        }).Build();
        var client = new ComfyClient(new Http(Url!), config);
        var images = new LocalImageMediaAdapter(client, config, NullLogger<LocalImageMediaAdapter>.Instance);
        return (images, new LocalVideoMediaAdapter(client, config, images, NullLogger<LocalVideoMediaAdapter>.Instance));
    }

    private static async Task<string> Run(string exe, params string[] args)
    {
        var psi = new ProcessStartInfo(exe) { RedirectStandardOutput = true, RedirectStandardError = true };
        foreach (var a in args) psi.ArgumentList.Add(a);
        using var p = Process.Start(psi)!;
        var o = await p.StandardOutput.ReadToEndAsync();
        await p.WaitForExitAsync();
        return o;
    }

    private static async Task<byte[]> Frame(string env, string color)
    {
        if (Environment.GetEnvironmentVariable(env) is { Length: > 0 } path) return await File.ReadAllBytesAsync(path);
        var dst = Path.Combine(OutDir, $"{env}.png");
        await Run("ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", $"color=c={color}:s=1344x768", "-frames:v", "1", dst);
        return await File.ReadAllBytesAsync(dst);
    }

    private static async Task<LocalImagePoll> WaitImage(LocalImageMediaAdapter images, string ticket, TimeSpan limit)
    {
        var sw = Stopwatch.StartNew();
        LocalImagePoll poll;
        do
        {
            await Task.Delay(2000);
            poll = await images.PollAsync(ticket, default);
        } while (poll.State is LocalImageState.Queued or LocalImageState.Running && sw.Elapsed < limit);
        return poll;
    }

    private static void Log(string name, string text) => File.AppendAllText(Path.Combine(OutDir, "results.txt"), $"{name}: {text}\n");

    [Fact]
    public async Task Живой_pi_H3_по_двум_кадрам_со_звуком()
    {
        if (string.IsNullOrEmpty(Url)) return;
        Directory.CreateDirectory(OutDir);
        var (_, video) = Build();
        var sw = Stopwatch.StartNew();
        var submitted = await video.SubmitAsync(new LocalVideoRequest(
            "Aerial drone flight over an autumn forest river in morning mist. Audio: soft wind, distant birdsong.",
            await Frame("CCS_LIVE_FRAME_A", "darkgreen"), await Frame("CCS_LIVE_FRAME_B", "goldenrod"), 5, "full", null, 20261121,
            Model: LocalVideoModels.PiH3), default);
        submitted.Error.Should().BeNull();

        LocalVideoPoll poll;
        do
        {
            await Task.Delay(3000);
            poll = await video.PollAsync(submitted.Ticket!, default);
        } while (poll.State is LocalVideoState.Queued or LocalVideoState.Running && sw.Elapsed < TimeSpan.FromMinutes(8));

        poll.State.Should().Be(LocalVideoState.Completed, poll.Error);
        var dst = Path.Combine(OutDir, "pi-h3.mp4");
        await File.WriteAllBytesAsync(dst, poll.File!.Bytes);
        var probe = await Run("ffprobe", "-v", "error", "-show_entries", "stream=codec_type,width,height:format=duration", "-of", "csv=p=0", dst);
        Log("pi-h3", $"eta={submitted.EtaSeconds} real={sw.Elapsed.TotalSeconds:0.0}s bytes={poll.File.Bytes.Length} probe={probe.Replace('\n', ' ')}");
        poll.File.HasSound.Should().BeTrue();
        probe.Should().Contain("video,1344,768").And.Contain("audio");
    }

    // SANA-Video 2.5 (SANA-2): съёмка только по тексту против изолированного стенда /home/an/sana25-comfy
    // (порт :8191). Аренду арбитра GPU берёт тот, кто запускает прогон; перед заданием — выгрузка кэша
    // ComfyUI (/free): узел грузит модель сам, мимо model_management, пик ~23 ГиБ из 24 (R-SANA-1)
    [Fact]
    public async Task Живой_SANA_по_тексту_со_звуком()
    {
        if (string.IsNullOrEmpty(Url)) return;
        Directory.CreateDirectory(OutDir);
        using (var free = new HttpClient { BaseAddress = new Uri(Url.TrimEnd('/') + "/"), Timeout = TimeSpan.FromSeconds(30) })
            await free.PostAsync("free", new StringContent("{}", Encoding.UTF8, "application/json"));
        var (_, video) = Build();
        var sw = Stopwatch.StartNew();
        // Промпт — эталонный из SANA-1 (маятник), seed 42: время сопоставимо с замером 66,75/73,7 с
        var submitted = await video.SubmitAsync(new LocalVideoRequest(
            "integrated_multimodal_description: [Shot 1] A stationary camera frames a wooden pendulum clock. "
            + "Its polished brass pendulum swings in a steady rhythm.\n\noverall_soundscape: A clearly audible "
            + "mechanical tick at the end of each swing, alternating tick and tock.\n\nnon_diegetic_music: N/A",
            [], null, 5, "full", null, 42, Model: LocalVideoModels.Sana25), default);
        submitted.Error.Should().BeNull(submitted.Ticket);

        LocalVideoPoll poll;
        do
        {
            await Task.Delay(3000);
            poll = await video.PollAsync(submitted.Ticket!, default);
        } while (poll.State is LocalVideoState.Queued or LocalVideoState.Running && sw.Elapsed < TimeSpan.FromMinutes(8));

        poll.State.Should().Be(LocalVideoState.Completed, poll.Error);
        var dst = Path.Combine(OutDir, "sana25.mp4");
        await File.WriteAllBytesAsync(dst, poll.File!.Bytes);
        var probe = await Run("ffprobe", "-v", "error",
            "-show_entries", "stream=codec_type,codec_name,width,height,r_frame_rate:format=duration", "-of", "csv=p=0", dst);
        Log("sana25", $"eta={submitted.EtaSeconds} real={sw.Elapsed.TotalSeconds:0.0}s bytes={poll.File.Bytes.Length} probe={probe.Replace('\n', ' ')}");
        poll.File.HasSound.Should().BeTrue();
        // ffprobe печатает поля в своём порядке (codec_name,codec_type,...): проверяем содержимое, не порядок
        probe.Should().Contain("h264").And.Contain("1344,768").And.Contain("24/1").And.Contain("aac").And.Contain("5.000000");
        // Холодная оценка Sana25Eta с запасом: ориентир 75 с (замер SANA-1: 66,75 с исполнения, 73,7 с от отправки)
        submitted.EtaSeconds.Should().BeGreaterThanOrEqualTo(75);
    }

    [Fact]
    public async Task Живой_Ideogram_генерация_и_правка_и_BEN3_с_альфой()
    {
        if (string.IsNullOrEmpty(Url)) return;
        Directory.CreateDirectory(OutDir);
        var (images, _) = Build();

        var sw = Stopwatch.StartNew();
        var gen = await images.SubmitAsync(new LocalImageRequest(LocalImageOp.Generate,
            "Афиша на светлом кремовом фоне. Заголовок «НОЧНОЙ САД», в центре один красный круг.", [], null, 1, Seed: 20261210,
            Model: LocalImageModels.IdeogramNf4), default);
        gen.Error.Should().BeNull();
        var genPoll = await WaitImage(images, gen.Ticket!, TimeSpan.FromMinutes(6));
        genPoll.State.Should().Be(LocalImageState.Completed, genPoll.Error);
        var poster = genPoll.Files.Single().Bytes;
        await File.WriteAllBytesAsync(Path.Combine(OutDir, "ideogram-generate.png"), poster);
        using (var bmp = SKBitmap.Decode(poster)) { bmp.Width.Should().Be(768); bmp.Height.Should().Be(768); }
        Log("ideogram-generate", $"eta={gen.EtaSeconds} real={sw.Elapsed.TotalSeconds:0.0}s bytes={poster.Length}");

        sw.Restart();
        var edit = await images.SubmitAsync(new LocalImageRequest(LocalImageOp.Edit,
            "Замени только красный круг посередине на синий круг того же размера. Сохрани фон и текст.", [poster], null, 1,
            Seed: 20261210, Model: LocalImageModels.IdeogramNf4), default);
        edit.Error.Should().BeNull();
        var editPoll = await WaitImage(images, edit.Ticket!, TimeSpan.FromMinutes(6));
        editPoll.State.Should().Be(LocalImageState.Completed, editPoll.Error);
        var edited = editPoll.Files.Single().Bytes;
        await File.WriteAllBytesAsync(Path.Combine(OutDir, "ideogram-edit.png"), edited);
        using (var bmp = SKBitmap.Decode(edited)) { bmp.Width.Should().Be(768); bmp.Height.Should().Be(768); }
        Log("ideogram-edit", $"eta={edit.EtaSeconds} real={sw.Elapsed.TotalSeconds:0.0}s bytes={edited.Length}");

        sw.Restart();
        var source = Environment.GetEnvironmentVariable("CCS_LIVE_BEN3_INPUT") is { Length: > 0 } path
            ? await File.ReadAllBytesAsync(path) : poster;
        var cut = await images.SubmitAsync(new LocalImageRequest(LocalImageOp.Edit, "", [source], null, 1, Model: LocalImageModels.Ben3), default);
        cut.Error.Should().BeNull();
        var cutPoll = await WaitImage(images, cut.Ticket!, TimeSpan.FromMinutes(4));
        cutPoll.State.Should().Be(LocalImageState.Completed, cutPoll.Error);
        var rgba = cutPoll.Files.Single().Bytes;
        await File.WriteAllBytesAsync(Path.Combine(OutDir, "ben3.png"), rgba);
        using var src = SKBitmap.Decode(source);
        using var outBmp = SKBitmap.Decode(rgba);
        outBmp.Width.Should().Be(src.Width);
        outBmp.Height.Should().Be(src.Height);
        int clear = 0, solid = 0;
        for (var y = 0; y < outBmp.Height; y += 4)
            for (var x = 0; x < outBmp.Width; x += 4)
            {
                var a = outBmp.GetPixel(x, y).Alpha;
                if (a < 16) clear++;
                else if (a > 240) solid++;
            }
        Log("ben3", $"eta={cut.EtaSeconds} real={sw.Elapsed.TotalSeconds:0.0}s {outBmp.Width}x{outBmp.Height} alpha clear={clear} solid={solid}");
        clear.Should().BePositive("фон стал прозрачным");
        solid.Should().BePositive("предмет остался непрозрачным");
    }
}
