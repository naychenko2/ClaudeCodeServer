using System.Diagnostics;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Images.LocalMedia;
using ClaudeHomeServer.Services.Media;
using ClaudeHomeServer.Services.VideoEditor.Assembly;
using ClaudeHomeServer.Services.VideoEditor.Contracts;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Composition;

// Монтаж без ИИ (ffmpeg) не должен зависеть от гейта подсистемы images: чистая установка площадки
// (Subsystems:images=false) получает редакторы звука и видео, и без отдельной регистрации они
// отвечают dsp_unavailable (ревью R-МП, Major 1). Швы регистрирует Program (AddMediaDsp) вне
// ImagesSubsystem. Мутация «вернуть IAudioDsp/IVideoDsp в AddLocalMedia» — швы не резолвятся,
// склейка и сборка фильма отвечают 503, тесты краснеют.
[Trait("Category", "Host")]
public class MediaDspOutsideImagesGateTests : IClassFixture<MediaDspOutsideImagesGateTests.ImagesOffHost>
{
    // Хост с выключенной подсистемой images — ровно как в шаблоне площадки Selectel.
    // UseSetting, а не ExtraConfig: гейт подсистем читается в Program.cs ДО того, как фабрика
    // применит ConfigureAppConfiguration, и значение из ExtraConfig до AddSubsystems не доехало бы.
    public sealed class ImagesOffHost : TestWebApplicationFactory
    {
        protected override void ConfigureWebHost(IWebHostBuilder builder)
        {
            base.ConfigureWebHost(builder);
            builder.UseSetting("Subsystems:images:Enabled", "false");
        }
    }

    private readonly ImagesOffHost _factory;
    private readonly HttpClient _client;

    public MediaDspOutsideImagesGateTests(ImagesOffHost factory)
    {
        _factory = factory;
        _client = factory.CreateAuthenticatedClient();
    }

    private (string ProjectId, string Root) NewProject()
    {
        var users = _factory.Services.GetRequiredService<UserStore>();
        var user = users.FindByUsername(TestWebApplicationFactory.TestUsername)!;
        var dir = Path.Combine(_factory.TempDir, "dsp_" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(dir);
        var project = _factory.Services.GetRequiredService<ProjectManager>()
            .Create("dsp-" + Guid.NewGuid().ToString("N")[..6], dir, user.Id, TestWebApplicationFactory.TestUsername);
        return (project.Id, dir);
    }

    private async Task<string> NewChat(string projectId) =>
        (await _factory.Services.GetRequiredService<SessionManager>()
            .CreateAsync(projectId, ClaudeMode.AcceptEdits, name: "Монтаж")).Id;

    [Fact]
    public void При_выключенной_images_швы_монтажа_резолвятся()
    {
        // Самопроверка конфигурации: images действительно выключена (её сервисы не зарегистрированы),
        // иначе тест мерил бы включённую подсистему и ничего не доказывал
        _factory.Services.GetService<IComfyStats>().Should().BeNull("images выключена гейтом — AddLocalMedia не звался");

        _factory.Services.GetRequiredService<IAudioDsp>().Should().BeOfType<FfmpegAudioDsp>();
        _factory.Services.GetRequiredService<IVideoDsp>().Should().BeOfType<FfmpegVideoDsp>();
    }

    [SkippableFact]
    public async Task Склейка_звука_через_ручку_работает_при_выключенной_images()
    {
        Skip.IfNot(FfmpegReady(), "ffmpeg/ffprobe не установлены на этой машине — проверка на настоящем ffmpeg пропущена");
        var (projectId, root) = NewProject();
        File.WriteAllBytes(Path.Combine(root, "a.wav"), Wave(0.5, 440));
        File.WriteAllBytes(Path.Combine(root, "b.wav"), Wave(0.5, 660));
        var chatId = await NewChat(projectId);

        var resp = await _client.PostAsJsonAsync($"/api/projects/{projectId}/audio-editor/sessions/{chatId}/concat", new
        {
            pieces = new object[] { new { projectFile = "a.wav" }, new { projectFile = "b.wav" } },
            joint = new { kind = "butt" },
            normalizeLoudness = false,
            name = "full.wav",
        });

        resp.StatusCode.Should().Be(HttpStatusCode.OK, await resp.Content.ReadAsStringAsync());
        var body = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync());
        body.GetProperty("versionId").GetString().Should().NotBeNullOrEmpty("склейка дала версию новой нити");
    }

    [SkippableFact]
    public async Task Сборка_фильма_через_ручку_работает_при_выключенной_images()
    {
        Skip.IfNot(FfmpegReady(), "ffmpeg/ffprobe не установлены на этой машине — проверка на настоящем ffmpeg пропущена");
        var (projectId, root) = NewProject();
        Directory.CreateDirectory(Path.Combine(root, "video", "a"));
        Clip(Path.Combine(root, "video", "a", "1.mp4"));
        Clip(Path.Combine(root, "video", "a", "2.mp4"));
        File.WriteAllText(Path.Combine(root, "video", "a", "a.film"), """
            { "schema": 1, "aspect": "16:9",
              "items": [{ "file": "video/a/1.mp4", "trim": [0, 1] }, { "file": "video/a/2.mp4", "trim": [0, 1] }],
              "cuts": [{ "type": "butt", "sec": 0 }], "builds": [] }
            """);
        var chatId = await NewChat(projectId);
        var rootUrl = $"/api/projects/{projectId}/video-editor";

        var build = await _client.PostAsync($"{rootUrl}/films/build?path=video/a/a.film&sessionId={chatId}", null);
        build.StatusCode.Should().Be(HttpStatusCode.Accepted, await build.Content.ReadAsStringAsync());

        // Сборка идёт фоном: ждём завершения события простоя сборщика, не опросом
        await _factory.Services.GetRequiredService<FilmAssembler>().WhenIdleAsync();

        var status = await _client.GetAsync($"{rootUrl}/films/build?path=video/a/a.film");
        status.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = JsonSerializer.Deserialize<JsonElement>(await status.Content.ReadAsStringAsync());
        body.GetProperty("state").GetString().Should().Be(FilmBuildStates.Done, body.ToString());
        File.Exists(Path.Combine(root, "video", "a", "film.mp4")).Should().BeTrue("фильм собран настоящим ffmpeg");
    }

    // Наличие ffmpeg/ffprobe проверяется независимо от DI: иначе на мутации «шов не зарегистрирован»
    // тест падал бы на резолве, так и не показав отказ ручки (503 dsp_unavailable)
    private static bool FfmpegReady() => Responds("ffmpeg") && Responds("ffprobe");

    private static bool Responds(string exe)
    {
        try
        {
            var psi = new ProcessStartInfo(exe)
            {
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                CreateNoWindow = true,
            };
            psi.ArgumentList.Add("-version");
            using var p = Process.Start(psi);
            if (p is null) return false;
            _ = p.StandardOutput.ReadToEndAsync();
            _ = p.StandardError.ReadToEndAsync();
            if (!p.WaitForExit(10_000))
            {
                try { p.Kill(entireProcessTree: true); } catch (InvalidOperationException) { }
                return false;
            }
            return p.ExitCode == 0;
        }
        catch (Exception ex) when (ex is System.ComponentModel.Win32Exception or FileNotFoundException or InvalidOperationException)
        {
            return false;
        }
    }

    // WAV 16 бит, моно: синус заданной частоты — настоящий вход для ffmpeg
    private static byte[] Wave(double seconds, int frequency, int rate = 44100)
    {
        var frames = (int)(seconds * rate);
        using var ms = new MemoryStream();
        using var w = new BinaryWriter(ms);
        w.Write("RIFF"u8); w.Write(36 + frames * 2); w.Write("WAVE"u8);
        w.Write("fmt "u8); w.Write(16); w.Write((short)1); w.Write((short)1); w.Write(rate); w.Write(rate * 2);
        w.Write((short)2); w.Write((short)16);
        w.Write("data"u8); w.Write(frames * 2);
        for (var i = 0; i < frames; i++)
            w.Write((short)Math.Round(0.25 * short.MaxValue * Math.Sin(2 * Math.PI * frequency * i / rate)));
        return ms.ToArray();
    }

    // Клип 1 с для сборки фильма: тот же lavfi-вход, что у приёмочного теста сборки
    private static void Clip(string path)
    {
        var psi = new ProcessStartInfo("ffmpeg");
        foreach (var a in new[] { "-hide_banner", "-nostdin", "-v", "error", "-y",
                     "-f", "lavfi", "-i", "testsrc=size=320x240:rate=25:duration=1",
                     "-c:v", "libx264", "-pix_fmt", "yuv420p", path })
            psi.ArgumentList.Add(a);
        psi.RedirectStandardError = true;
        psi.RedirectStandardOutput = true;
        using var p = Process.Start(psi)!;
        var err = p.StandardError.ReadToEndAsync();
        p.StandardOutput.ReadToEnd();
        p.WaitForExit();
        p.ExitCode.Should().Be(0, err.Result);
    }
}
