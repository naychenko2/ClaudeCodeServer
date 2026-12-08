using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using ClaudeHomeServer.Services.ImageEditor;
using ClaudeHomeServer.Services.Media;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Controllers;

/// <summary>
/// Медиа-шлюз v1 (К3, ADR-043): валидация DTO (никаких lora/путей/графа), origin выставляет
/// шлюз, чужой id → 404 (не 403), лимиты (очередь инсталляции, размер тела), рубильник → 404.
/// Шов ILocalImageMedia — фейк: ticket ComfyUI («pid-1») наружу не утекает, id задачи шлюза
/// — собственная нумерация.
///
/// Хост с включённым MediaGateway:Enabled (по умолчанию рубильник выключен). Фейк шва
/// подменяется через ExtraServices — регистрация позже боевой, она побеждает.
/// </summary>
[Trait("Category", "Host")]
public class MediaGatewayControllerTests : IClassFixture<MediaGatewayControllerTests.Hosts>
{
    public class Hosts : TestWebApplicationFactory
    {
        public FakeLocalImageMedia Media { get; } = new();

        public Hosts()
        {
            ExtraConfig["MediaGateway:Enabled"] = "true";
            ExtraServices = services => services.AddSingleton<ILocalImageMedia>(Media);
        }
    }

    /// <summary>Хост без рубильника: MediaGateway:Enabled не задан — по умолчанию false.</summary>
    private sealed class DisabledHosts : TestWebApplicationFactory
    {
    }

    private readonly Hosts _factory;

    public MediaGatewayControllerTests(Hosts factory) => _factory = factory;

    // ── Вспомогательное ─────────────────────────────────────────────────────────

    private static async Task<(string Key, string Id)> IssueKeyAsync(TestWebApplicationFactory factory)
    {
        var admin = factory.CreateAuthenticatedClient();
        var response = await admin.PostAsJsonAsync("/api/admin/media-gateway/installations",
            new { Name = "k3-" + Guid.NewGuid().ToString("N")[..8] });
        response.EnsureSuccessStatusCode();
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        return (
            body.GetProperty("key").GetString()!,
            body.GetProperty("installation").GetProperty("id").GetString()!);
    }

    private static HttpClient KeyClient(TestWebApplicationFactory factory, string key)
    {
        var client = factory.CreateClient();
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("MediaKey", key);
        return client;
    }

    private static StringContent JsonBody(object value) =>
        new(JsonSerializer.Serialize(value), Encoding.UTF8, "application/json");

    // Фейк шва: общий для класса (хост на класс), поэтому каждый тест сбрасывает его состояние
    private void ResetMedia() => _factory.Media.Reset();

    // ── Критерий c1: DTO с lora / путём / чужой моделью → 400 ──────────────────

    [Fact]
    public async Task DtoSLoraIliPutyOModelVneSpiska_400()
    {
        ResetMedia();
        var (key, _) = await IssueKeyAsync(_factory);
        using var client = KeyClient(_factory, key);

        var withLora = await client.PostAsync("/api/media-gw/v1/jobs",
            JsonBody(new { op = "generate", prompt = "лес", count = 1, lora = "ccs/персонаж" }));
        withLora.StatusCode.Should().Be(HttpStatusCode.BadRequest);

        var withPath = await client.PostAsync("/api/media-gw/v1/jobs",
            JsonBody(new { op = "generate", prompt = "лес", count = 1, path = "data/x.png" }));
        withPath.StatusCode.Should().Be(HttpStatusCode.BadRequest);

        var badModel = await client.PostAsync("/api/media-gw/v1/jobs",
            JsonBody(new { op = "generate", prompt = "лес", count = 1, model = "../x" }));
        badModel.StatusCode.Should().Be(HttpStatusCode.BadRequest);

        // Ни одна из отклонённых заявок до шва не дошла
        _factory.Media.Submitted.Should().BeEmpty();
    }

    // ── Критерий c2: чужой id задачи → 404, не 403 ─────────────────────────────

    [Fact]
    public async Task ChuzhojIdZadachi_404Ne403()
    {
        ResetMedia();
        var (keyA, _) = await IssueKeyAsync(_factory);
        var (keyB, _) = await IssueKeyAsync(_factory);
        using var clientA = KeyClient(_factory, keyA);
        using var clientB = KeyClient(_factory, keyB);

        var submit = await clientA.PostAsync("/api/media-gw/v1/jobs",
            JsonBody(new { op = "generate", prompt = "лес", count = 1 }));
        submit.EnsureSuccessStatusCode();
        var id = (await submit.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;

        // Чужая инсталляция: ни подтверждения, ни деталей — 404
        var foreignGet = await clientB.GetAsync($"/api/media-gw/v1/jobs/{id}");
        foreignGet.StatusCode.Should().Be(HttpStatusCode.NotFound);

        var foreignDelete = await clientB.DeleteAsync($"/api/media-gw/v1/jobs/{id}");
        foreignDelete.StatusCode.Should().Be(HttpStatusCode.NotFound);

        // Своя инсталляция видит свою задачу
        var ownGet = await clientA.GetAsync($"/api/media-gw/v1/jobs/{id}");
        ownGet.StatusCode.Should().Be(HttpStatusCode.OK);
    }

    // ── Критерий c3: ответ постановки без ticket, id ≠ ticket ──────────────────

    [Fact]
    public async Task OtvetPostSvoyIdINeTicket()
    {
        ResetMedia();
        _factory.Media.NextTicket = "pid-1";
        var (key, _) = await IssueKeyAsync(_factory);
        using var client = KeyClient(_factory, key);

        var submit = await client.PostAsync("/api/media-gw/v1/jobs",
            JsonBody(new { op = "generate", prompt = "лес", count = 1 }));
        submit.EnsureSuccessStatusCode();

        var raw = await submit.Content.ReadAsStringAsync();
        raw.Should().NotContain("pid-1");
        var id = JsonSerializer.Deserialize<JsonElement>(raw).GetProperty("id").GetString()!;
        id.Should().NotBe("pid-1");
    }

    // ── Критерий c4: третья одновременная задача → 429; тело больше потолка → 413 ─

    [Fact]
    public async Task TretayaZadachaOdnoyInstallyacii_429()
    {
        ResetMedia();
        var (key, _) = await IssueKeyAsync(_factory);
        using var client = KeyClient(_factory, key);
        var body = () => JsonBody(new { op = "generate", prompt = "лес", count = 1 });

        (await client.PostAsync("/api/media-gw/v1/jobs", body())).StatusCode
            .Should().Be(HttpStatusCode.OK);
        (await client.PostAsync("/api/media-gw/v1/jobs", body())).StatusCode
            .Should().Be(HttpStatusCode.OK);

        // MaxQueuedPerInstall = 2: третья одновременная — отказ «попробуйте позже»
        var third = await client.PostAsync("/api/media-gw/v1/jobs", body());
        third.StatusCode.Should().Be(HttpStatusCode.TooManyRequests);
        var error = await third.Content.ReadFromJsonAsync<JsonElement>();
        error.GetProperty("code").GetString().Should().Be(MediaGatewayErrorCodes.Busy);
    }

    [Fact]
    public async Task TelBolshePotolka_413()
    {
        ResetMedia();
        var (key, _) = await IssueKeyAsync(_factory);
        using var client = KeyClient(_factory, key);

        // На один байт больше MaxRequestBytes (64 МиБ): отказ до разбора тела
        var oversized = new byte[MediaGatewayProtocol.MaxRequestBytes + 1];
        using var content = new ByteArrayContent(oversized);
        content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
        var response = await client.PostAsync("/api/media-gw/v1/jobs", content);

        response.StatusCode.Should().Be(HttpStatusCode.RequestEntityTooLarge);
        var error = await response.Content.ReadFromJsonAsync<JsonElement>();
        error.GetProperty("code").GetString().Should().Be(MediaGatewayErrorCodes.BodyTooLarge);
    }

    // ── Рубильник выключен → 404, как будто ручек нет ──────────────────────────

    [Fact]
    public async Task RubilnikVyklyuchen_Ruchki404()
    {
        using var factory = new DisabledHosts();
        var (key, _) = await IssueKeyAsync(factory);
        using var client = KeyClient(factory, key);

        var health = await client.GetAsync("/api/media-gw/v1/health");
        health.StatusCode.Should().Be(HttpStatusCode.NotFound);

        var jobs = await client.PostAsync("/api/media-gw/v1/jobs",
            JsonBody(new { op = "generate", prompt = "лес", count = 1 }));
        jobs.StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    // ── Ключ ↔ JWT-ручки (дублирует К2 на уровне контроллера v1) ───────────────

    [Fact]
    public async Task KlyuchINeJwtRuchki_VobeStorony()
    {
        ResetMedia();
        var (key, _) = await IssueKeyAsync(_factory);

        // Ключ на JWT-ручке — 401
        using var keyClient = KeyClient(_factory, key);
        var projects = await keyClient.GetAsync("/api/projects");
        projects.StatusCode.Should().Be(HttpStatusCode.Unauthorized);

        // Пользовательский JWT на ручке шлюза — 401
        var admin = _factory.CreateAuthenticatedClient();
        var queue = await admin.GetAsync("/api/media-gw/v1/queue");
        queue.StatusCode.Should().Be(HttpStatusCode.Unauthorized);

        // А ключ шлюз открывает
        var health = await keyClient.GetAsync("/api/media-gw/v1/health");
        health.StatusCode.Should().Be(HttpStatusCode.OK);
    }

    // ── Origin выставляет шлюз, клиенту Origin не доверяем ─────────────────────

    [Fact]
    public async Task OriginVystavlyaetShlyuzNeKlient()
    {
        ResetMedia();
        var (key, installId) = await IssueKeyAsync(_factory);
        using var client = KeyClient(_factory, key);

        // Клиент пытается «вписать» чужое происхождение — поля origin в контракте нет вовсе
        var submit = await client.PostAsync("/api/media-gw/v1/jobs",
            JsonBody(new
            {
                op = "generate",
                prompt = "лес",
                count = 2,
                kind = "persona-avatar",
                origin = new { ownerId = "admin", source = "image-editor" },
            }));
        // Поле origin вне контракта v1 — отказ валидации
        submit.StatusCode.Should().Be(HttpStatusCode.BadRequest);

        // Чистая заявка: origin собирает шлюз
        var clean = await client.PostAsync("/api/media-gw/v1/jobs",
            JsonBody(new { op = "generate", prompt = "лес", count = 2, kind = "persona-avatar" }));
        clean.EnsureSuccessStatusCode();

        var request = _factory.Media.Submitted.Single();
        request.Origin!.OwnerId.Should().Be("gw:" + installId);
        request.Origin.Source.Should().Be("media-gateway");
        request.Origin.Kind.Should().Be(MediaGatewayProtocol.KindPersonaAvatar);
        request.Origin.SourceJobId.Should().NotBeNullOrWhiteSpace();
    }

    // ── Фейк шва ───────────────────────────────────────────────────────────────

    public sealed class FakeLocalImageMedia : ILocalImageMedia
    {
        public bool Available => true;
        public bool Configured => true;

        public int Queue { get; set; }
        public string NextTicket { get; set; } = "pid-1";
        public bool SubmitBusy { get; set; }
        public string? SubmitError { get; set; }
        public LocalImageState PollState { get; set; } = LocalImageState.Queued;
        public int? PollQueuePosition { get; set; }
        public bool CancelResult { get; set; } = true;
        public List<LocalImageFile> ResultFiles { get; set; } = [];

        public List<LocalImageRequest> Submitted { get; } = [];
        public List<string> Cancelled { get; } = [];

        public void Reset()
        {
            Queue = 0;
            NextTicket = "pid-1";
            SubmitBusy = false;
            SubmitError = null;
            PollState = LocalImageState.Queued;
            PollQueuePosition = null;
            CancelResult = true;
            ResultFiles = [];
            Submitted.Clear();
            Cancelled.Clear();
        }

        public Task<int?> QueueLengthAsync(CancellationToken ct) => Task.FromResult<int?>(Queue);

        public Task<IReadOnlyList<string>?> ListLorasAsync(CancellationToken ct) =>
            Task.FromResult<IReadOnlyList<string>?>(null);

        public int? EtaSeconds(LocalImageOp op, int count, int images) => 10;

        public Task<LocalImageSubmitted> SubmitAsync(LocalImageRequest request, CancellationToken ct)
        {
            Submitted.Add(request);
            if (SubmitBusy) return Task.FromResult(LocalImageSubmitted.Fail(SubmitError ?? "занято", busy: true));
            if (SubmitError is not null) return Task.FromResult(LocalImageSubmitted.Fail(SubmitError));
            return Task.FromResult(new LocalImageSubmitted(NextTicket, 1, 10, null));
        }

        public Task<LocalImagePoll> PollAsync(string ticket, CancellationToken ct) =>
            Task.FromResult(new LocalImagePoll(
                PollState,
                PollQueuePosition,
                PollState == LocalImageState.Completed ? ResultFiles : [],
                null));

        public Task<bool> CancelAsync(string ticket, CancellationToken ct)
        {
            Cancelled.Add(ticket);
            return Task.FromResult(CancelResult);
        }
    }
}