using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Services.ImageEditor;
using ClaudeHomeServer.Services.Images.LocalMedia;
using ClaudeHomeServer.Services.Media;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Controllers;

/// <summary>
/// Стык «клиент шлюза ↔ контроллер шлюза» (К18, дефект 923a2aba): тело POST /v1/jobs, которое
/// MediaGatewayClient сериализует РЕАЛЬНО, проходит валидацию шлюза — без ручной подмены
/// сериализации. Клиент сериализовал PascalCase-ом, шлюз валидирует camelCase-whitelist'ом —
/// режим gateway падал на ЛЮБОЙ задаче («Поле «Op» не входит в контракт шлюза v1»).
///
/// Тест идёт реальным клиентом через TestServer-handler на реальный контроллер с выданным
/// ключом инсталляции. Шов ILocalImageMedia — фейк: постановка принимается, состояния и файлы
/// результата настраиваются тестом. Жизненный цикл (health/capabilities/submit/poll/result/
/// cancel/queue) закрепляет и согласованность разбора ответов.
/// </summary>
[Trait("Category", "Host")]
public class MediaGatewayClientContractTests : IClassFixture<MediaGatewayClientContractTests.Hosts>, IDisposable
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

    private readonly Hosts _factory;
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "ccs_mgw_contract_" + Guid.NewGuid().ToString("N"));

    public MediaGatewayClientContractTests(Hosts factory) => _factory = factory;

    public void Dispose()
    {
        if (Directory.Exists(_dir)) Directory.Delete(_dir, recursive: true);
    }

    // ── Критерий y1: тело от клиента проходит валидацию шлюза — задача ставится ──

    [Fact]
    public async Task PostanovkaKlientom_ProhoditValidaciyuShlyuza_ZadachaStavitsya()
    {
        _factory.Media.Reset();
        var (key, _) = await IssueKeyAsync(_factory);
        var client = BuildGatewayClient(key);

        var submitted = await client.SubmitAsync(
            new MediaGatewayJobSubmitRequest("generate", "лес", [], null, 1), CancellationToken.None);

        // PascalCase-тело раньше получало 400 «Поле «Op» не входит в контракт шлюза v1»;
        // теперь постановка проходит и до шва доходит
        submitted.Id.Should().NotBeNullOrWhiteSpace();
        _factory.Media.Submitted.Should().ContainSingle();
    }

    // ── Критерий y3: остальные вызовы согласованы с именами шлюза ───────────────

    [Fact]
    public async Task ZhiznennyCiklCherezKlienta_OtvetiRazbirayutsya()
    {
        _factory.Media.Reset();
        var (key, _) = await IssueKeyAsync(_factory);
        var client = BuildGatewayClient(key);

        // health: живость и версия протокола
        var health = await client.GetHealthAsync(CancellationToken.None);
        health.Status.Should().Be("ok");
        health.Version.Should().Be(MediaGatewayProtocol.Version);

        // capabilities: модели, операции и таблица ETA разобрались
        var capabilities = await client.GetCapabilitiesAsync(CancellationToken.None);
        capabilities.Version.Should().Be(MediaGatewayProtocol.Version);
        capabilities.Models.Should().NotBeEmpty();
        capabilities.Ops.Should().Contain(MediaGatewayProtocol.OpGenerate);
        capabilities.Eta.Should().NotBeEmpty();

        // две задачи: одна дойдёт до результата, вторая — до снятия
        var first = await client.SubmitAsync(
            new MediaGatewayJobSubmitRequest("generate", "лес", [], null, 1), CancellationToken.None);
        var second = await client.SubmitAsync(
            new MediaGatewayJobSubmitRequest("edit", "закат", [Convert.FromBase64String("AQIDBA==")], null, 1),
            CancellationToken.None);
        _factory.Media.Submitted.Should().HaveCount(2);

        // poll: состояние и позиция в очереди разбираются
        _factory.Media.PollQueuePosition = 1;
        var poll = await client.PollAsync(first.Id, CancellationToken.None);
        poll.Id.Should().Be(first.Id);
        poll.State.Should().Be(MediaGatewayProtocol.StateQueued);
        poll.QueuePosition.Should().Be(1);

        // queue: снимок очереди с позициями только своих задач
        var queue = await client.GetQueueAsync(CancellationToken.None);
        queue.QueueLength.Should().Be(1, "фейк шва отдаёт длину очереди 1");
        queue.Alive.Should().BeTrue();
        queue.OwnPositions.Should().Contain(1);

        // cancel: снятие своей ожидающей задачи — 204, у шва снят её ticket
        await client.CancelAsync(second.Id, CancellationToken.None);
        _factory.Media.Cancelled.Should().ContainSingle();

        // poll до завершения и result: байты файла и тип содержимого разобрались
        _factory.Media.PollState = LocalImageState.Completed;
        _factory.Media.ResultFiles = [new LocalImageFile([1, 2, 3], "image/png", 0.9)];
        var completed = await client.PollAsync(first.Id, CancellationToken.None);
        completed.State.Should().Be(MediaGatewayProtocol.StateCompleted);
        var result = await client.GetResultAsync(first.Id, CancellationToken.None);
        result.Id.Should().Be(first.Id);
        result.Files.Should().ContainSingle();
        result.Files[0].Bytes.Should().Equal([1, 2, 3]);
        result.Files[0].ContentType.Should().Be("image/png");
        result.Files[0].Similarity.Should().Be(0.9);
    }

    // ── Вспомогательное ─────────────────────────────────────────────────────────

    private static async Task<(string Key, string Id)> IssueKeyAsync(TestWebApplicationFactory factory)
    {
        var admin = factory.CreateAuthenticatedClient();
        var response = await admin.PostAsJsonAsync("/api/admin/media-gateway/installations",
            new { Name = "k18-" + Guid.NewGuid().ToString("N")[..8] });
        response.EnsureSuccessStatusCode();
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        return (
            body.GetProperty("key").GetString()!,
            body.GetProperty("installation").GetProperty("id").GetString()!);
    }

    // Реальный клиент шлюза против TestServer-handler: настройки площадки в temp-папке,
    // ключ инсталляции — реально выданный. GatewayUrl ведёт на маршрут контроллера
    private MediaGatewayClient BuildGatewayClient(string key)
    {
        Directory.CreateDirectory(_dir);
        File.WriteAllText(Path.Combine(_dir, LocalMediaProviderSettingsStore.FileName),
            """{"Mode":"gateway","GatewayUrl":"http://localhost/api/media-gw"}""");
        File.WriteAllText(Path.Combine(_dir, LocalMediaProviderSettingsStore.SecretFileName),
            $$"""{"Key":"{{key}}"}""");
        return new MediaGatewayClient(new TestServerHttpClientFactory(_factory), new LocalMediaProviderSettingsStore(_dir));
    }

    // IHttpClientFactory поверх фабрики тестового хоста: CreateClient возвращает НОВЫЙ
    // HttpClient с handler'ом TestServer на каждый вызов (клиент шлюза зовёт его на вызов
    // и сам ставит BaseAddress и Authorization из настроек площадки)
    private sealed class TestServerHttpClientFactory(TestWebApplicationFactory factory) : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => factory.CreateClient();
    }

    // Фейк шва: постановка принимается, состояния и файлы настраиваются тестом
    public sealed class FakeLocalImageMedia : ILocalImageMedia
    {
        public bool Available => true;
        public bool Configured => true;

        public int Queue { get; set; } = 1;
        public string NextTicket { get; set; } = "pid-1";
        public LocalImageState PollState { get; set; } = LocalImageState.Queued;
        public int? PollQueuePosition { get; set; }
        public bool CancelResult { get; set; } = true;
        public List<LocalImageFile> ResultFiles { get; set; } = [];

        public List<LocalImageRequest> Submitted { get; } = [];
        public List<string> Cancelled { get; } = [];

        public Task<int?> QueueLengthAsync(CancellationToken ct) => Task.FromResult<int?>(Queue);

        public Task<IReadOnlyList<string>?> ListLorasAsync(CancellationToken ct) =>
            Task.FromResult<IReadOnlyList<string>?>(null);

        public int? EtaSeconds(LocalImageOp op, int count, int images) => 10;

        public Task<LocalImageSubmitted> SubmitAsync(LocalImageRequest request, CancellationToken ct)
        {
            Submitted.Add(request);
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

        public void Reset()
        {
            Queue = 1;
            NextTicket = "pid-1";
            PollState = LocalImageState.Queued;
            PollQueuePosition = null;
            CancelResult = true;
            ResultFiles = [];
            Submitted.Clear();
            Cancelled.Clear();
        }
    }
}
