using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using ClaudeHomeServer.Services.ImageEditor;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Controllers;

/// <summary>
/// Р71 (ADR-044 §8): белый список моделей шлюза — утверждённый состав из восьми моделей.
/// Сторож держит точный набор: модель не появляется и не пропадает молча. Модели с
/// лицензионными ограничениями (Fibo 2.0 — CC BY-NC 4.0, Qwen — Research License) остаются
/// в списке — риск принят решением Андрея 11.12.2026, условия — ADR-044 §8.
///
/// Хост с включённым MediaGateway:Enabled (по умолчанию рубильник выключен). Шов —
/// минимальный фейк: постановка из белого списка доходит до него, и это проверяется.
/// </summary>
[Trait("Category", "Host")]
public class MediaGatewayLicenseTests : IClassFixture<MediaGatewayLicenseTests.Hosts>
{
    // Утверждённый состав белого списка шлюза: точный набор, порядок не важен
    private static readonly string[] ExpectedModels =
    [
        LocalImageModels.Quality, LocalImageModels.Turbo, LocalImageModels.Klein,
        LocalImageModels.H3Image, LocalImageModels.Fibo2, LocalImageModels.Fibo2Turbo,
        LocalImageModels.Krea2Turbo, LocalImageModels.Moss,
    ];

    public class Hosts : TestWebApplicationFactory
    {
        public RecordingLocalImageMedia Media { get; } = new();

        public Hosts()
        {
            ExtraConfig["MediaGateway:Enabled"] = "true";
            ExtraServices = services => services.AddSingleton<ILocalImageMedia>(Media);
        }
    }

    private readonly Hosts _factory;

    public MediaGatewayLicenseTests(Hosts factory) => _factory = factory;

    [Fact]
    public async Task SostavModelIdsShlyuza_TochnoUtverzhden()
    {
        var (key, _) = await IssueKeyAsync();
        using var client = KeyClient(key);

        var caps = await client.GetAsync("/api/media-gw/v1/capabilities");
        caps.EnsureSuccessStatusCode();
        var capabilities = await caps.Content.ReadFromJsonAsync<JsonElement>();

        // capabilities: ровно утверждённый набор — новая модель не появляется и не пропадает молча
        var models = capabilities.GetProperty("models").EnumerateArray()
            .Select(m => m.GetString()).ToList();
        models.Should().BeEquivalentTo(ExpectedModels,
            "белый список шлюза — утверждённый набор из восьми моделей (ADR-044 §8)");

        // таблица ETA строится по тому же белому списку — пропуск модели ломает оценку
        var etaModels = capabilities.GetProperty("eta").EnumerateArray()
            .Select(e => e.GetProperty("model").GetString()).Distinct().ToList();
        etaModels.Should().BeEquivalentTo(ExpectedModels, "таблица ETA строится по тому же белому списку");
    }

    [Fact]
    public async Task Fibo2_PrinimaetsyaPostanovkoj()
    {
        _factory.Media.Submitted.Clear();
        var (key, _) = await IssueKeyAsync();
        using var client = KeyClient(key);

        var submit = await client.PostAsync("/api/media-gw/v1/jobs",
            JsonBody(new { op = "generate", prompt = "лес", count = 1, model = LocalImageModels.Fibo2 }));
        submit.StatusCode.Should().Be(HttpStatusCode.OK, "Fibo 2.0 в белом списке — постановка принимается");
        var body = await submit.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("id").GetString().Should().NotBeNullOrEmpty();

        _factory.Media.Submitted.Should().ContainSingle("модель из списка доходит до шва")
            .Which.Model.Should().Be(LocalImageModels.Fibo2);
    }

    // ── Вспомогательное ─────────────────────────────────────────────────────────

    private async Task<(string Key, string Id)> IssueKeyAsync()
    {
        var admin = _factory.CreateAuthenticatedClient();
        var response = await admin.PostAsJsonAsync("/api/admin/media-gateway/installations",
            new { Name = "r71-" + Guid.NewGuid().ToString("N")[..8] });
        response.EnsureSuccessStatusCode();
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        return (
            body.GetProperty("key").GetString()!,
            body.GetProperty("installation").GetProperty("id").GetString()!);
    }

    private HttpClient KeyClient(string key)
    {
        var client = _factory.CreateClient();
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("MediaKey", key);
        return client;
    }

    private static StringContent JsonBody(object value) =>
        new(JsonSerializer.Serialize(value), Encoding.UTF8, "application/json");

    // Минимальный фейк шва: запоминает постановки и отвечает как живой
    public sealed class RecordingLocalImageMedia : ILocalImageMedia
    {
        public List<LocalImageRequest> Submitted { get; } = [];

        public bool Available => true;
        public bool Configured => true;

        public Task<int?> QueueLengthAsync(CancellationToken ct) => Task.FromResult<int?>(0);

        public Task<IReadOnlyList<string>?> ListLorasAsync(CancellationToken ct) =>
            Task.FromResult<IReadOnlyList<string>?>(null);

        public int? EtaSeconds(LocalImageOp op, int count, int images) => 10;

        public Task<LocalImageSubmitted> SubmitAsync(LocalImageRequest request, CancellationToken ct)
        {
            Submitted.Add(request);
            return Task.FromResult(new LocalImageSubmitted("pid-r71", 1, 10, null));
        }

        public Task<LocalImagePoll> PollAsync(string ticket, CancellationToken ct) =>
            Task.FromResult(new LocalImagePoll(LocalImageState.Queued, null, [], null));

        public Task<bool> CancelAsync(string ticket, CancellationToken ct) => Task.FromResult(true);
    }
}
