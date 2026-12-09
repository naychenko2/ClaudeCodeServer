using System.Net;
using System.Text;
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

// К6 (ADR-044 §7): площадка пишет прогон через шлюз в местный журнал под id задачи ШЛЮЗА
// (не prompt_id ComfyUI — его площадка не знает), владелец — свой пользователь площадки;
// исход — из опроса шлюза: completed/failed по состоянию, cancelled из снятия задачи
// и из пропажи задачи (404 на опросе).
public class RemoteImageMediaAdapterJournalTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "ccs_media_gw_journal_" + Guid.NewGuid().ToString("N"));
    private readonly StubGateway _gateway = new();

    public void Dispose()
    {
        if (Directory.Exists(_dir)) Directory.Delete(_dir, recursive: true);
        GC.SuppressFinalize(this);
    }

    // Фейковый шлюз: ответы настраиваются тестом; по умолчанию постановка даёт «gw-1»
    private sealed class StubGateway : HttpMessageHandler
    {
        public List<string> Requests { get; } = [];
        // Состояние опроса: queued → running → completed | failed; 404 — задача пропала
        public string PollState { get; set; } = "queued";
        public bool JobGone { get; set; }
        public string? PollError { get; set; } = "";

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            var path = request.RequestUri!.PathAndQuery;
            Requests.Add($"{request.Method} {path}");
            var body = request.Content is null ? "" : await request.Content.ReadAsStringAsync(ct);

            if (request.Method == HttpMethod.Post && path == "/v1/jobs")
                return Json("""{"id":"gw-1"}""");

            if (request.Method == HttpMethod.Get && path.StartsWith("/v1/jobs/gw-1/result"))
                return Json($$"""
                    {"id":"gw-1","files":[{"contentType":"image/png","bytes":"{{Convert.ToBase64String(LocalMediaTestImages.Png(1, 1))}}"}]}
                    """);

            if (request.Method == HttpMethod.Get && path.StartsWith("/v1/jobs/gw-1"))
            {
                if (JobGone) return new HttpResponseMessage(HttpStatusCode.NotFound);
                return Json($$"""
                    {"id":"gw-1","state":"{{PollState}}","queuePosition":1,"etaSeconds":null,"error":"{{PollError}}"}
                    """);
            }

            if (request.Method == HttpMethod.Delete && path == "/v1/jobs/gw-1")
                return new HttpResponseMessage(HttpStatusCode.NoContent);
            _ = body;
            return new HttpResponseMessage(HttpStatusCode.NotFound);
        }

        private static HttpResponseMessage Json(string body) =>
            new(HttpStatusCode.OK) { Content = new StringContent(body, Encoding.UTF8, "application/json") };
    }

    private IConfiguration Config() => new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
    {
        ["DataPath"] = Path.Combine(_dir, "data", "projects.json"),
    }).Build();

    private LocalMediaProviderSettingsStore Store() =>
        new(_dir);

    private RemoteImageMediaAdapter Adapter(ComfyPromptLedger ledger)
    {
        Directory.CreateDirectory(_dir);
        var store = new LocalMediaProviderSettingsStore(_dir);
        store.Save(new LocalMediaProviderSettings(LocalMediaProviderSettings.ModeGateway, "https://gw.test"));
        return new RemoteImageMediaAdapter(
            new MediaGatewayClient(new FakeComfyFactory(_gateway), store),
            store, ledger, NullLogger<RemoteImageMediaAdapter>.Instance);
    }

    private static LocalImageRequest Generate() => new(
        LocalImageOp.Generate, "кот на закате", [], "1:1", 1,
        Origin: new LocalJobOrigin("owner-1", "sess-1", "image", "generate", false));

    // Боевой адаптер с реальным ledger + ComfyRunHistory на фейковом шлюзе — для проверок
    // журнала на диске (jsonl); Dir — каталог local-media-history
    private (RemoteImageMediaAdapter Adapter, ComfyPromptLedger Ledger, string Dir) BuildWithHistory()
    {
        Directory.CreateDirectory(_dir);
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(_dir, "data", "projects.json"),
        }).Build();
        var history = new ComfyRunHistory(new ServiceCollection().BuildServiceProvider(), config: config);
        var ledger = new ComfyPromptLedger(history: history);
        var store = new LocalMediaProviderSettingsStore(_dir);
        store.Save(new LocalMediaProviderSettings(LocalMediaProviderSettings.ModeGateway, "https://gw.test"));
        var adapter = new RemoteImageMediaAdapter(
            new MediaGatewayClient(new FakeComfyFactory(_gateway), store),
            store, ledger, NullLogger<RemoteImageMediaAdapter>.Instance);
        return (adapter, ledger, Path.Combine(_dir, "data", "local-media-history"));
    }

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

    // ─── ADR-044 §5: задача шлюза через адаптер шлюза — промпта нет в реестре и журнале ───

    [Fact]
    public async Task PostanovkaZadachiShlyuza_PromptaNetVReestreIZhurnale()
    {
        var (adapter, ledger, dir) = BuildWithHistory();
        var origin = new LocalJobOrigin("gw:inst-1", null, "image", "generate", Heavy: false,
            Source: LocalJobOrigin.SourceMediaGateway, SourceJobId: "job-1");
        var submitted = await adapter.SubmitAsync(
            new LocalImageRequest(LocalImageOp.Generate, "закат над морем", [], "1:1", 1, Origin: origin), default);

        submitted.Error.Should().BeNull();
        var ticket = submitted.Ticket!;

        // Реестр в памяти: модель и параметры есть, промпта нет
        ledger.TryGet(ticket, out var record).Should().BeTrue();
        record!.Details.Should().NotBeNull();
        record.Details!.Model.Should().Be("qwen-image-2.1");
        record.Details.Prompt.Should().BeEmpty("контент площадки у нас не хранится (ADR-044 §5)");

        // Журнал на диске: enqueued с source=media-gateway — поле prompt пустое
        EnqueuedPrompt(ticket, dir).Should().Be("", "контент площадки в наш журнал не пишется (ADR-044 §5)");

        var line = File.ReadAllLines(Path.Combine(dir, DateTime.UtcNow.ToString("yyyy-MM-dd") + ".jsonl"))
            .Single(l => l.Contains($"\"id\":\"{ticket}\"") && l.Contains("\"t\":\"enqueued\""));
        line.Should().Contain("\"source\":\"media-gateway\"");
    }

    // ─── Контраст: не-шлюзовая задача — промпт в журнале остаётся ────────────

    [Fact]
    public async Task PostanovkaNeShlyuzovoyZadachi_PromptVZhurnaleOstaetsya()
    {
        var (adapter, _, dir) = BuildWithHistory();
        var submitted = await adapter.SubmitAsync(Generate(), default);

        submitted.Error.Should().BeNull();
        EnqueuedPrompt(submitted.Ticket!, dir).Should().Be("кот на закате", "у остальных источников промпт не гасится");
    }

    // ─── c1: постановка пишет запись под id шлюза, владелец — свой ───────────

    [Fact]
    public async Task Postanovka_PishetZapisPodIdShlyuza()
    {
        var ledger = new ComfyPromptLedger();
        var adapter = Adapter(ledger);
        var submitted = await adapter.SubmitAsync(Generate(), default);
        submitted.Ticket.Should().Be("gw-1", "ticket — id задачи шлюза");

        ledger.TryGet("gw-1", out var record).Should().BeTrue("запись журнала заведена под id шлюза");
        record.Should().NotBeNull();
        record!.Origin.Should().Be(new LocalJobOrigin("owner-1", "sess-1", "image", "generate", false),
            "владелец — свой пользователь площадки");
        record.Details.Should().NotBeNull();
        record.Details!.Model.Should().Be("qwen-image-2.1");
        record.Details.Prompt.Should().Be("кот на закате", "своя история площадки хранит свой промпт");
        record.Outcome.Should().BeNull("исход придёт из опроса шлюза");
    }

    // ─── исход из опроса шлюза: completed, повторный poll без дубля ───────────

    [Fact]
    public async Task Opros_Completed_ZakryvaetZapis_PovtorBezDablya()
    {
        var ledger = new ComfyPromptLedger();
        var adapter = Adapter(ledger);
        await adapter.SubmitAsync(Generate(), default);
        _gateway.PollState = "completed";
        _gateway.PollError = null;

        var first = await adapter.PollAsync("gw-1", default);
        first.State.Should().Be(LocalImageState.Completed);
        first.Files.Should().HaveCount(1);

        var second = await adapter.PollAsync("gw-1", default);
        second.State.Should().Be(LocalImageState.Completed);

        // Повторный Complete на ушедшей в кольцо записи — no-op: исход не перезаписывается,
        // запись одна
        ledger.TryGet("gw-1", out var record).Should().BeTrue();
        record!.Outcome.Should().Be("completed");
        record.RunSeconds.Should().NotBeNull("длительность — по часам площадки");
        ledger.Recent().Single().Origin!.OwnerId.Should().Be("owner-1");
        ledger.Recent().Should().HaveCount(1);
    }

    // ─── failed: шлюз завершил ошибкой ────────────────────────────────────────

    [Fact]
    public async Task Opros_Failed_ZakryvaetZapis()
    {
        var ledger = new ComfyPromptLedger();
        var adapter = Adapter(ledger);
        await adapter.SubmitAsync(Generate(), default);
        _gateway.PollState = "failed";
        _gateway.PollError = "Сбой стенда";

        var poll = await adapter.PollAsync("gw-1", default);
        poll.State.Should().Be(LocalImageState.Failed);
        poll.Error.Should().Be("Сбой стенда");
        ledger.TryGet("gw-1", out var record).Should().BeTrue();
        record!.Outcome.Should().Be("failed");
    }

    // ─── 404 на опросе — задача снята или шлюз перезапустился: cancelled ──────

    [Fact]
    public async Task Opros_404_ZakryvaetCancelled()
    {
        var ledger = new ComfyPromptLedger();
        var adapter = Adapter(ledger);
        await adapter.SubmitAsync(Generate(), default);
        _gateway.JobGone = true;

        var poll = await adapter.PollAsync("gw-1", default);
        poll.State.Should().Be(LocalImageState.Failed);
        ledger.TryGet("gw-1", out var record).Should().BeTrue();
        record!.Outcome.Should().Be("cancelled", "задача снята/пропала — cancelled, не failed");
    }

    // ─── снятие задачи на шлюзе — cancelled сразу ────────────────────────────

    [Fact]
    public async Task Snyatie_Cancelled()
    {
        var ledger = new ComfyPromptLedger();
        var adapter = Adapter(ledger);
        await adapter.SubmitAsync(Generate(), default);

        var cancelled = await adapter.CancelAsync("gw-1", default);
        cancelled.Should().BeTrue();
        ledger.TryGet("gw-1", out var record).Should().BeTrue();
        record!.Outcome.Should().Be("cancelled");
    }
}
