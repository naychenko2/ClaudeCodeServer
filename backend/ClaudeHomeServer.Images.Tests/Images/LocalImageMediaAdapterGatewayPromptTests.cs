using System.Text.Json;
using ClaudeHomeServer.Services.ImageEditor;
using ClaudeHomeServer.Services.Images.LocalMedia;
using ClaudeHomeServer.Services.Media;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services;

// Дефект ca4c414e (ADR-044 §5): промпт площадки не должен попадать ни в реестр прогонов, ни в
// журнал истории. Шов регистрирует прогон под prompt_id ComfyUI с Origin шлюза
// (Source = media-gateway) — раньше details несли текст промпта, и он уезжал в jsonl и в отдачу
// GET /api/local-model/history (QA: 6 из 16 записей). Правка: у задач шлюза details.Prompt пустой
public class LocalImageMediaAdapterGatewayPromptTests : IDisposable
{
    private const string Prompt = "закат над морем";
    private readonly FakeComfy _comfy = new();
    private readonly string _tempDir =
        Path.Combine(Path.GetTempPath(), "ccs_gw_prompt_" + Guid.NewGuid().ToString("N"));

    public void Dispose()
    {
        TestFs.DeleteDirectoryResilient(_tempDir);
        GC.SuppressFinalize(this);
    }

    // Боевой адаптер с реальным ledger + ComfyRunHistory на фейковом ComfyUI
    private (LocalImageMediaAdapter Adapter, ComfyPromptLedger Ledger, string HistoryDir) Build()
    {
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["LocalMedia:Enabled"] = "true",
            ["LocalMedia:ComfyUrl"] = "http://comfy.test:8188",
            ["DataPath"] = Path.Combine(_tempDir, "data", "projects.json"),
        }).Build();
        var history = new ComfyRunHistory(new ServiceCollection().BuildServiceProvider(), config: config);
        var ledger = new ComfyPromptLedger(history: history);
        var adapter = new LocalImageMediaAdapter(new ComfyClient(new FakeComfyFactory(_comfy), config), config,
            NullLogger<LocalImageMediaAdapter>.Instance, ledger: ledger);
        return (adapter, ledger, Path.Combine(_tempDir, "data", "local-media-history"));
    }

    private static LocalImageRequest Request(LocalJobOrigin origin) => new(
        LocalImageOp.Generate, Prompt, [], "1:1", 1, Origin: origin);

    // Кириллица в jsonl уезжает escape-последовательностями \uXXXX — сырой текст не ищем,
    // читаем поле prompt строки enqueued
    private static string? EnqueuedPrompt(string promptId, string dir)
    {
        var day = DateTime.UtcNow.ToString("yyyy-MM-dd");
        var line = File.ReadAllLines(Path.Combine(dir, day + ".jsonl"))
            .Single(l => l.Contains($"\"id\":\"{promptId}\"") && l.Contains("\"t\":\"enqueued\""));
        using var doc = JsonDocument.Parse(line);
        var prompt = doc.RootElement.GetProperty("prompt");
        return prompt.ValueKind == JsonValueKind.String ? prompt.GetString() : null;
    }

    // ─── Задача шлюза: промпта нет ни в реестре, ни в журнале ────────────────

    [Fact]
    public async Task ЗадачаШлюза_ПромптНеПопадаетНиВРеестрНиВЖурнал()
    {
        var (adapter, ledger, dir) = Build();
        var origin = new LocalJobOrigin("gw:inst-1", null, "image", "generate", Heavy: false,
            Source: LocalJobOrigin.SourceMediaGateway, SourceJobId: "job-1");
        var submitted = await adapter.SubmitAsync(Request(origin), default);

        submitted.Error.Should().BeNull();
        var promptId = submitted.Ticket!;

        // Реестр в памяти: модель и параметры есть, промпта нет
        ledger.TryGet(promptId, out var record).Should().BeTrue("шов регистрирует прогон под prompt_id");
        record!.Details.Should().NotBeNull();
        record.Details!.Model.Should().Be("qwen-image-2.1");
        record.Details.Prompt.Should().BeEmpty("промпт площадки в реестре не живёт (ADR-044 §5)");
        record.Details.Params.Should().NotBeNull("гасится только промпт, параметры сохраняются");
        record.Details.Params!.Count.Should().Be(1);

        // Журнал на диске: enqueued под prompt_id — поле prompt пустое
        EnqueuedPrompt(promptId, dir).Should().Be("", "промпт площадки в наш журнал не пишется (ADR-044 §5)");

        var line = File.ReadAllLines(Path.Combine(dir, DateTime.UtcNow.ToString("yyyy-MM-dd") + ".jsonl"))
            .Single(l => l.Contains($"\"id\":\"{promptId}\"") && l.Contains("\"t\":\"enqueued\""));
        line.Should().Contain("\"source\":\"media-gateway\"");
    }

    // ─── Не-шлюзовая задача: промпт в журнале остаётся (регрессия правки) ────

    [Fact]
    public async Task НеШлюзоваяЗадача_ПромптВЖурналеОстаётся()
    {
        var (adapter, ledger, dir) = Build();
        var origin = new LocalJobOrigin("owner-1", "sess-1", "image", "generate_image", Heavy: false,
            Source: LocalJobOrigin.SourceImageEditor);
        var submitted = await adapter.SubmitAsync(Request(origin), default);

        submitted.Error.Should().BeNull();
        var promptId = submitted.Ticket!;

        ledger.TryGet(promptId, out var record).Should().BeTrue();
        record!.Details!.Prompt.Should().Be(Prompt, "у остальных источников промпт не гасится");
        record.Details.Params.Should().NotBeNull();
        EnqueuedPrompt(promptId, dir).Should().Be(Prompt, "правка не глушит промпт не-шлюзовых задач");
    }
}
