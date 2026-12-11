using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using ClaudeHomeServer.Services.ImageEditor;
using ClaudeHomeServer.Services.Images.LocalMedia;
using ClaudeHomeServer.Services.Media;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Controllers;

/// <summary>
/// Медиа-шлюз v1 (К3, ADR-044): валидация DTO (никаких lora/путей/графа), origin выставляет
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

    // Фейк шва: общий для класса (хост на класс), поэтому каждый тест сбрасывает его состояние.
    // Реестр прогонов — боевой синглтон хоста: реальный адаптер шва регистрирует свой ticket при
    // постановке, фейк делает то же (иначе журнал шлюза пуст)
    private void ResetMedia()
    {
        _factory.Media.Reset();
        _factory.Media.Ledger = _factory.Services.GetRequiredService<ComfyPromptLedger>();
    }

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
    public async Task TretayaZadachaOdnoyInstallyacii_429_ILimitMenyaetsyaSrazu()
    {
        ResetMedia();
        var (key, installId) = await IssueKeyAsync(_factory);
        var admin = _factory.CreateAuthenticatedClient();
        // Per-key потолок активных задач (§Д2): 2 — в лимитах самой инсталляции
        (await admin.PutAsJsonAsync($"/api/admin/media-gateway/installations/{installId}/limits",
            new { MaxConcurrentRequests = 2 })).EnsureSuccessStatusCode();

        using var client = KeyClient(_factory, key);
        var body = () => JsonBody(new { op = "generate", prompt = "лес", count = 1 });

        (await client.PostAsync("/api/media-gw/v1/jobs", body())).StatusCode
            .Should().Be(HttpStatusCode.OK);
        (await client.PostAsync("/api/media-gw/v1/jobs", body())).StatusCode
            .Should().Be(HttpStatusCode.OK);

        // Третья одновременная — отказ «попробуйте позже»
        var third = await client.PostAsync("/api/media-gw/v1/jobs", body());
        third.StatusCode.Should().Be(HttpStatusCode.TooManyRequests);
        var error = await third.Content.ReadFromJsonAsync<JsonElement>();
        error.GetProperty("code").GetString().Should().Be(MediaGatewayErrorCodes.Busy);

        // Поднимаем потолок без рестарта — тот же ключ ставит третью задачу
        (await admin.PutAsJsonAsync($"/api/admin/media-gateway/installations/{installId}/limits",
            new { MaxConcurrentRequests = 3 })).EnsureSuccessStatusCode();
        (await client.PostAsync("/api/media-gw/v1/jobs", body())).StatusCode
            .Should().Be(HttpStatusCode.OK, "новый потолок применяется на следующей постановке");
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

    // ── К3 доработка M1: окно лимита переживает запросы — лимитер singleton ────

    [Fact]
    public async Task VtoroyZaprosPriLimite1_429RateLimited()
    {
        ResetMedia();
        var (key, installId) = await IssueKeyAsync(_factory);
        var admin = _factory.CreateAuthenticatedClient();
        (await admin.PutAsJsonAsync($"/api/admin/media-gateway/installations/{installId}/limits",
            new { MaxRequestsPerMinute = 1 })).EnsureSuccessStatusCode();
        using var client = KeyClient(_factory, key);
        var body = () => JsonBody(new { op = "generate", prompt = "лес", count = 1 });

        var first = await client.PostAsync("/api/media-gw/v1/jobs", body());
        first.EnsureSuccessStatusCode();

        // Второй запрос той же инсталляции в то же окно — 429 rate_limited: окно живёт
        // в singleton-лимитере, а не в поле per-request-контроллера (R-К3 M1)
        var second = await client.PostAsync("/api/media-gw/v1/jobs", body());
        second.StatusCode.Should().Be(HttpStatusCode.TooManyRequests);
        var error = await second.Content.ReadFromJsonAsync<JsonElement>();
        error.GetProperty("code").GetString().Should().Be(MediaGatewayErrorCodes.RateLimited);

        // R-Р47 замечание 3: отказ лимита несёт Retry-After и отдельный текст —
        // клиент ждёт по нему, а проверка связи не путает его с «очередью занята»
        second.Headers.TryGetValues("Retry-After", out var retryValues).Should().BeTrue();
        int.Parse(retryValues!.Single()).Should().BeInRange(1, 60);
        error.GetProperty("message").GetString().Should().Contain("Лимит частоты шлюза");
    }

    // Дефолт лимита новой инсталляции: поллинг пакета аватаров (4 × ~40 опросов ≈ 160
    // запросов за прогон) не должен упираться в окно; 300/мин — защита от перебора, не тормоз
    [Fact]
    public async Task NovayaInstallyaciya_DefoltLimitNeTormozitPolllingAvatarov()
    {
        var admin = _factory.CreateAuthenticatedClient();
        var response = await admin.PostAsJsonAsync("/api/admin/media-gateway/installations",
            new { Name = "default-" + Guid.NewGuid().ToString("N")[..8] });
        response.EnsureSuccessStatusCode();

        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        var limits = body.GetProperty("installation").GetProperty("limits");
        limits.GetProperty("maxRequestsPerMinute").GetInt32().Should().Be(300);
        // Per-key потолок активных задач: дефолт 4, применяется в постановке (§Д2)
        limits.GetProperty("maxConcurrentRequests").GetInt32().Should().Be(4);
    }

    // Серия на границе лимита: ровно limit запросов проходят, следующий — 429 rate_limited
    // с Retry-After. Кнопка health — самый дешёвый запрос: очередь инсталляции тут ни при чём
    [Fact]
    public async Task SeriyaNaGraniceLimita_SleduyushchiyOtkazSVremenemPovtora()
    {
        ResetMedia();
        var (key, installId) = await IssueKeyAsync(_factory);
        var admin = _factory.CreateAuthenticatedClient();
        (await admin.PutAsJsonAsync($"/api/admin/media-gateway/installations/{installId}/limits",
            new { MaxRequestsPerMinute = 3 })).EnsureSuccessStatusCode();
        using var client = KeyClient(_factory, key);

        for (var i = 0; i < 3; i++)
            (await client.GetAsync("/api/media-gw/v1/health")).StatusCode.Should().Be(HttpStatusCode.OK);

        var denied = await client.GetAsync("/api/media-gw/v1/health");
        denied.StatusCode.Should().Be(HttpStatusCode.TooManyRequests);
        var error = await denied.Content.ReadFromJsonAsync<JsonElement>();
        error.GetProperty("code").GetString().Should().Be(MediaGatewayErrorCodes.RateLimited);
        denied.Headers.RetryAfter!.Delta.Should().NotBeNull();
        denied.Headers.RetryAfter!.Delta!.Value.TotalSeconds.Should().BeInRange(1, 60);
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

    // ── Дефект e304afb1: один прогон шлюза — ОДНА запись журнала, по ticket шва ──

    [Fact]
    public async Task OdinProgonShlyuza_OdnaZapisPoPromptId()
    {
        ResetMedia();
        // Реальный шов отдаёт свой ticket (prompt_id ComfyUI) и сам регистрирует его в реестре;
        // уникальный на тест — чтобы строки прошлых тестов класса не подмешивались
        var ticket = "pid-" + Guid.NewGuid().ToString("N");
        _factory.Media.NextTicket = ticket;
        var (key, installId) = await IssueKeyAsync(_factory);
        using var client = KeyClient(_factory, key);

        var submit = await client.PostAsync("/api/media-gw/v1/jobs",
            JsonBody(new { op = "generate", prompt = "лес", count = 1 }));
        submit.EnsureSuccessStatusCode();
        var jobId = (await submit.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;

        // Прогон завершился: опрос шлюза отдаёт Completed
        _factory.Media.PollState = LocalImageState.Completed;
        (await client.GetAsync($"/api/media-gw/v1/jobs/{jobId}")).EnsureSuccessStatusCode();

        // Журнал: все строки этого прогона — по ticket шва, id задачи шлюза не появляется вовсе
        var day = DateTime.UtcNow.ToString("yyyy-MM-dd");
        var lines = File.ReadAllLines(Path.Combine(_factory.TempDir, "local-media-history", day + ".jsonl"))
            .Where(l => l.Contains($"\"sourceJobId\":\"{jobId}\""))
            .ToList();
        lines.Should().NotBeEmpty("прогон шлюза попал в журнал");
        var ids = lines.Select(l => JsonDocument.Parse(l).RootElement.GetProperty("id").GetString())
            .Distinct().ToList();
        ids.Should().ContainSingle("на один прогон — одна запись").Which.Should().Be(ticket);
        ids.Should().NotContain(jobId, "id задачи шлюза в журнал не пишется");
        lines.Count(l => l.Contains("\"t\":\"enqueued\"")).Should().Be(1, "enqueued пишется один раз");
        lines.Count(l => l.Contains("\"t\":\"finished\"")).Should().Be(1, "finished пишется один раз");
        lines.Single(l => l.Contains("\"t\":\"finished\"")).Should().Contain("\"outcome\":\"completed\"");
        lines.Should().OnlyContain(l => !l.Contains("лес"), "промпт площадки в наш журнал не пишется");

        // Индекс: ровно одна запись по ticket — completed, промпт пуст, владелец gw:<installId>
        var admin = _factory.CreateAuthenticatedClient();
        var list = await admin.GetFromJsonAsync<JsonElement>("/api/local-model/history?limit=100");
        var records = list.GetProperty("records").EnumerateArray().ToList();
        records.Count(r => r.GetProperty("id").GetString() == jobId)
            .Should().Be(0, "записи под id задачи шлюза нет");
        var record = records.Single(r => r.GetProperty("id").GetString() == ticket);
        record.GetProperty("status").GetString().Should().Be("completed");
        record.GetProperty("outcome").GetString().Should().Be("completed");
        record.GetProperty("source").GetString().Should().Be("media-gateway");
        record.GetProperty("prompt").GetString().Should().BeNullOrEmpty();
        record.GetProperty("owner").ValueKind.Should().Be(JsonValueKind.Null,
            "gw-запись без пользователя — логина нет");
        record.GetProperty("model").GetString().Should().Be("qwen-image-2.1");
        record.GetProperty("op").GetString().Should().Be("generate");
    }

    // ── К6 c3: повторный poll завершённой задачи не создаёт вторую строку ──────

    [Fact]
    public async Task PovtornyyPollZavershennoy_ZapisOdna()
    {
        ResetMedia();
        var ticket = "pid-" + Guid.NewGuid().ToString("N");
        _factory.Media.NextTicket = ticket;
        var (key, _) = await IssueKeyAsync(_factory);
        using var client = KeyClient(_factory, key);
        var submit = await client.PostAsync("/api/media-gw/v1/jobs",
            JsonBody(new { op = "generate", prompt = "лес", count = 1 }));
        submit.EnsureSuccessStatusCode();
        var jobId = (await submit.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;

        // Два опроса завершённой задачи: finished пишется один раз (дедуп реестра)
        _factory.Media.PollState = LocalImageState.Completed;
        await client.GetAsync($"/api/media-gw/v1/jobs/{jobId}");
        await client.GetAsync($"/api/media-gw/v1/jobs/{jobId}");

        var day = DateTime.UtcNow.ToString("yyyy-MM-dd");
        var lines = File.ReadAllLines(Path.Combine(_factory.TempDir, "local-media-history", day + ".jsonl"))
            .Where(l => l.Contains($"\"sourceJobId\":\"{jobId}\""))
            .ToList();
        lines.Should().OnlyContain(l => l.Contains($"\"id\":\"{ticket}\""),
            "все строки прогона — по ticket шва, не по id задачи");
        lines.Count(l => l.Contains("\"t\":\"finished\""))
            .Should().Be(1, "дедуп реестра: повторный Complete — no-op");
        lines.Count(l => l.Contains("\"t\":\"enqueued\""))
            .Should().Be(1, "enqueued пишется один раз при постановке");

        // В индексе — одна запись по ticket, исход completed; записи под id задачи нет
        var admin = _factory.CreateAuthenticatedClient();
        var list = await admin.GetFromJsonAsync<JsonElement>("/api/local-model/history?limit=100");
        list.GetProperty("records").EnumerateArray()
            .Count(r => r.GetProperty("id").GetString() == jobId)
            .Should().Be(0);
        var record = list.GetProperty("records").EnumerateArray()
            .Single(r => r.GetProperty("id").GetString() == ticket);
        record.GetProperty("status").GetString().Should().Be("completed");
    }

    // ── Дефект 2c8ff01a: параллельные poll'ы (Running/Completed) и новый job — без 500 ──

    // Фейк отдаёт состояния по очереди: параллельные poll'ы одной задачи получают Running и
    // Completed в произвольном порядке — Complete мог унести запись в кольцо между ContainsKey
    // и AddOrUpdate MarkStarted (раньше — 500). Контракт ручки: оба poll'а и новый job — 200;
    // детерминированное доказательство гонки — стресс-тест реестра (ComfyPromptLedgerTests)
    [Fact]
    public async Task ParallelnyePolliZavershennoy_NovyJobBez500()
    {
        ResetMedia();
        var (key, _) = await IssueKeyAsync(_factory);
        using var client = KeyClient(_factory, key);
        var submit = await client.PostAsync("/api/media-gw/v1/jobs",
            JsonBody(new { op = "generate", prompt = "лес", count = 1 }));
        submit.EnsureSuccessStatusCode();
        var jobId = (await submit.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;

        // Параллельные poll'ы: Running и Completed в произвольном порядке — оба 200
        _factory.Media.PollSequence.Enqueue(LocalImageState.Running);
        _factory.Media.PollSequence.Enqueue(LocalImageState.Completed);
        var poll1 = client.GetAsync($"/api/media-gw/v1/jobs/{jobId}");
        var poll2 = client.GetAsync($"/api/media-gw/v1/jobs/{jobId}");
        await Task.WhenAll(poll1, poll2);
        (await poll1).StatusCode.Should().Be(HttpStatusCode.OK);
        (await poll2).StatusCode.Should().Be(HttpStatusCode.OK);

        // Повторный poll после гонки (состояния кончились → PollState) и новый job — 200
        var repoll = await client.GetAsync($"/api/media-gw/v1/jobs/{jobId}");
        repoll.StatusCode.Should().Be(HttpStatusCode.OK);
        var next = await client.PostAsync("/api/media-gw/v1/jobs",
            JsonBody(new { op = "generate", prompt = "луг", count = 1 }));
        next.StatusCode.Should().Be(HttpStatusCode.OK);
    }

    // ── К6 доработка: снятие задачи из очереди → исход cancelled в журнале ─────

    [Fact]
    public async Task SnyatayaZadachaVZhurnaleIshodCancelled()
    {
        ResetMedia();
        var ticket = "pid-" + Guid.NewGuid().ToString("N");
        _factory.Media.NextTicket = ticket;
        var (key, _) = await IssueKeyAsync(_factory);
        using var client = KeyClient(_factory, key);
        var submit = await client.PostAsync("/api/media-gw/v1/jobs",
            JsonBody(new { op = "generate", prompt = "лес", count = 1 }));
        submit.EnsureSuccessStatusCode();
        var jobId = (await submit.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;

        // Снятие ожидающей задачи: фейк-шов подтверждает отмену (CancelResult = true по умолчанию)
        var del = await client.DeleteAsync($"/api/media-gw/v1/jobs/{jobId}");
        del.StatusCode.Should().Be(HttpStatusCode.NoContent);
        _factory.Media.Cancelled.Should().ContainSingle("снята именно задача шва");

        // Журнал: одна запись finished с outcome=cancelled по ticket шва (не по id задачи)
        var day = DateTime.UtcNow.ToString("yyyy-MM-dd");
        var lines = File.ReadAllLines(Path.Combine(_factory.TempDir, "local-media-history", day + ".jsonl"))
            .Where(l => l.Contains($"\"sourceJobId\":\"{jobId}\""))
            .ToList();
        lines.Should().OnlyContain(l => l.Contains($"\"id\":\"{ticket}\""),
            "все строки прогона — по ticket шва");
        var finished = lines.Where(l => l.Contains("\"t\":\"finished\"")).ToList();
        finished.Should().HaveCount(1, "снятие пишет ровно одну запись finished");
        finished.Single().Should().Contain("\"outcome\":\"cancelled\"",
            "снятая задача — не failed (MediaGatewayController.DeleteJob)");
    }

    // ── Типы моделей на ключ (§Д2): разрешённые типы живут в лимитах инсталляции ──

    [Fact]
    public async Task TipVideoNeRazreshenKlyuchu_400()
    {
        ResetMedia();
        var (key, _) = await IssueKeyAsync(_factory);
        using var client = KeyClient(_factory, key);

        // Новая инсталляция разрешает только изображения: video — отказ ключа, до шва не доходит
        var response = await client.PostAsync("/api/media-gw/v1/jobs",
            JsonBody(new { op = "generate", prompt = "лес", count = 1, mediaType = "video" }));
        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        var error = await response.Content.ReadFromJsonAsync<JsonElement>();
        error.GetProperty("code").GetString().Should().Be(MediaGatewayErrorCodes.InvalidRequest);
        error.GetProperty("message").GetString().Should().Contain("не разрешён для ключа");
        _factory.Media.Submitted.Should().BeEmpty("отказ по типу не занимает очередь и не доходит до шва");
    }

    [Fact]
    public async Task VideoVZayavkeKartinok_NePrinimaetsya()
    {
        ResetMedia();
        var (key, installId) = await IssueKeyAsync(_factory);
        var admin = _factory.CreateAuthenticatedClient();
        var put = await admin.PutAsJsonAsync($"/api/admin/media-gateway/installations/{installId}/limits",
            new { AllowedKinds = new[] { "image", "video" } });
        put.EnsureSuccessStatusCode();
        var updated = await put.Content.ReadFromJsonAsync<JsonElement>();
        updated.GetProperty("limits").GetProperty("allowedKinds").EnumerateArray()
            .Select(k => k.GetString()).Should().Equal("image", "video");

        using var client = KeyClient(_factory, key);
        var response = await client.PostAsync("/api/media-gw/v1/jobs",
            JsonBody(new { op = "generate", prompt = "лес", count = 1, mediaType = "video" }));
        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        var error = await response.Content.ReadFromJsonAsync<JsonElement>();
        error.GetProperty("message").GetString().Should().Contain("не принимается",
            "тип разрешён ключу, но в заявке картинок видео не принимается — у него своя ручка");
        error.GetProperty("message").GetString().Should().Contain("/v1/video/jobs");
    }

    [Fact]
    public async Task KlyuchBezIzobrazhenijOtkazyvaetKartinki_IzmenenieDejstvuetSrazu()
    {
        ResetMedia();
        var (key, installId) = await IssueKeyAsync(_factory);
        var admin = _factory.CreateAuthenticatedClient();
        using var client = KeyClient(_factory, key);
        var body = () => JsonBody(new { op = "generate", prompt = "лес", count = 1 });

        // Выключаем изображения у ключа — PUT применяется без рестарта: следующий же запрос 400
        var off = await admin.PutAsJsonAsync($"/api/admin/media-gateway/installations/{installId}/limits",
            new { AllowedKinds = new[] { "video" } });
        off.EnsureSuccessStatusCode();
        var denied = await client.PostAsync("/api/media-gw/v1/jobs", body());
        denied.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await denied.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("message").GetString()
            .Should().Contain("не разрешён для ключа");

        // Возвращаем — тот же ключ снова ставит задачу (без рестарта, тот же экземпляр сервера)
        var on = await admin.PutAsJsonAsync($"/api/admin/media-gateway/installations/{installId}/limits",
            new { AllowedKinds = new[] { "image" } });
        on.EnsureSuccessStatusCode();
        (await client.PostAsync("/api/media-gw/v1/jobs", body())).StatusCode.Should().Be(HttpStatusCode.OK);
    }

    [Fact]
    public async Task NeizvestnyjTipModeli_400INaborNeMenyaetsya()
    {
        ResetMedia();
        var (_, installId) = await IssueKeyAsync(_factory);
        var admin = _factory.CreateAuthenticatedClient();

        var bad = await admin.PutAsJsonAsync($"/api/admin/media-gateway/installations/{installId}/limits",
            new { AllowedKinds = new[] { "image", "geo" } });
        bad.StatusCode.Should().Be(HttpStatusCode.BadRequest);

        // Набор остался прежним: неизвестный тип не сохранился частично
        // (М2б: ответ списка — {installations, stand})
        var list = await admin.GetFromJsonAsync<JsonElement>("/api/admin/media-gateway/installations");
        list.GetProperty("installations").EnumerateArray().Single(i => i.GetProperty("id").GetString() == installId)
            .GetProperty("limits").GetProperty("allowedKinds").EnumerateArray()
            .Select(k => k.GetString()).Should().Equal("image");
    }

    // ── Статистика ключа в списке админки (§Д2) ─────────────────────────────────

    [Fact]
    public async Task AdminSpisok_OtdaetStatistikuPoKlyuchu()
    {
        ResetMedia();
        var admin = _factory.CreateAuthenticatedClient();
        var (keyA, idA) = await IssueKeyAsync(_factory);
        var (keyB, idB) = await IssueKeyAsync(_factory);
        using var clientA = KeyClient(_factory, keyA);
        using var clientB = KeyClient(_factory, keyB);
        var body = () => JsonBody(new { op = "generate", prompt = "лес", count = 1 });

        // A: две задачи, первую доводим до completed (finished попадает в журнал истории)
        var first = await clientA.PostAsync("/api/media-gw/v1/jobs", body());
        first.EnsureSuccessStatusCode();
        var firstId = (await first.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;
        _factory.Media.PollState = LocalImageState.Completed;
        (await clientA.GetAsync($"/api/media-gw/v1/jobs/{firstId}")).EnsureSuccessStatusCode();
        (await clientA.PostAsync("/api/media-gw/v1/jobs", body())).EnsureSuccessStatusCode();

        // B: одна задача в очереди — её счётчики не смешиваются со счётчиками A
        (await clientB.PostAsync("/api/media-gw/v1/jobs", body())).EnsureSuccessStatusCode();

        // М2б: ответ списка — {installations, stand}
        var list = await admin.GetFromJsonAsync<JsonElement>("/api/admin/media-gateway/installations");
        var itemA = list.GetProperty("installations").EnumerateArray().Single(i => i.GetProperty("id").GetString() == idA);
        var usageA = itemA.GetProperty("usage");
        usageA.GetProperty("totalRuns").GetInt32().Should().Be(2);
        usageA.GetProperty("runsLast24Hours").GetInt32().Should().Be(2);
        usageA.GetProperty("runsByKind").GetProperty("image").GetInt32().Should().Be(2);
        usageA.GetProperty("runsLast24HoursByKind").GetProperty("image").GetInt32().Should().Be(2);
        usageA.GetProperty("averageRunSeconds").ValueKind.Should().NotBe(JsonValueKind.Null,
            "у завершённой задачи длительность известна");
        usageA.GetProperty("lastUsedAt").ValueKind.Should().NotBe(JsonValueKind.Null);

        var itemB = list.GetProperty("installations").EnumerateArray().Single(i => i.GetProperty("id").GetString() == idB);
        itemB.GetProperty("usage").GetProperty("totalRuns").GetInt32().Should().Be(1,
            "статистика считается по инсталляции, а не по всем ключам сразу");
        itemB.GetProperty("limits").GetProperty("allowedKinds").EnumerateArray()
            .Select(k => k.GetString()).Should().Equal("image");
    }

    // М2б: ответ списка несёт stand (GPU-секунды, доля шлюза, p95 ожидания) и у установки
    // gpuSecondsLast24HoursByKind; строк «prompt» и ключа в ответе нет.
    // Мутация: убрать stand из ответа или пропустить промпт/ключ — тест краснеет.
    [Fact]
    public async Task AdminSpisok_StandNagruzkiIPoleGpuSeconds_BezPromptAIKeys()
    {
        ResetMedia();
        var admin = _factory.CreateAuthenticatedClient();
        var (keyA, idA) = await IssueKeyAsync(_factory);
        using var clientA = KeyClient(_factory, keyA);

        // Одна доведённая до completed задача: у ключа есть GPU-секунды в окне
        var first = await clientA.PostAsync("/api/media-gw/v1/jobs",
            JsonBody(new { op = "generate", prompt = "лес", count = 1 }));
        first.EnsureSuccessStatusCode();
        var firstId = (await first.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;
        _factory.Media.PollState = LocalImageState.Completed;
        (await clientA.GetAsync($"/api/media-gw/v1/jobs/{firstId}")).EnsureSuccessStatusCode();

        var resp = await admin.GetAsync("/api/admin/media-gateway/installations");
        resp.EnsureSuccessStatusCode();
        var raw = await resp.Content.ReadAsStringAsync();
        var list = JsonSerializer.Deserialize<JsonElement>(raw);

        // stand: все три поля на месте (p95 ожидания — число или null, данных нет)
        var stand = list.GetProperty("stand");
        stand.GetProperty("gpuSecondsLast24Hours").ValueKind.Should().Be(JsonValueKind.Number);
        stand.GetProperty("gatewayGpuSecondsLast24Hours").ValueKind.Should().Be(JsonValueKind.Number);
        stand.GetProperty("ownWaitP95SecondsLast24Hours").ValueKind.Should().BeOneOf(
            JsonValueKind.Number, JsonValueKind.Null);

        // У установки — GPU-секунды по виду
        var itemA = list.GetProperty("installations").EnumerateArray()
            .Single(i => i.GetProperty("id").GetString() == idA);
        itemA.GetProperty("usage").GetProperty("gpuSecondsLast24HoursByKind")
            .ValueKind.Should().Be(JsonValueKind.Object);

        // Ни промптов, ни ключа в ответе списка (ключ выдаётся один раз при выпуске)
        raw.Should().NotContain("\"prompt\"", "промпты в ответе списка не носят");
        raw.Should().NotContain(keyA, "секрет ключа в списке не повторяется");
    }

    // ── Фейк шва ───────────────────────────────────────────────────────────────

    public sealed class FakeLocalImageMedia : ILocalImageMedia
    {
        public bool Available => true;
        public bool Configured => true;

        public int Queue { get; set; }
        // Явно заданный ticket — тестам, которым нужен известный prompt_id; null (по умолчанию) —
        // каждая постановка получает свой ticket, как настоящий ComfyUI отдаёт уникальный prompt_id
        public string? NextTicket { get; set; }
        // Реестр прогонов хоста: боевой шов (LocalImageMediaAdapter / RemoteImageMediaAdapter)
        // регистрирует свой ticket при постановке — фейк повторяет это поведение
        public ComfyPromptLedger? Ledger { get; set; }
        public bool SubmitBusy { get; set; }
        public string? SubmitError { get; set; }
        // Шов упал при постановке (не вернул отказ, а кинул) — проба R-К3 M2
        public bool ThrowOnSubmit { get; set; }
        public LocalImageState PollState { get; set; } = LocalImageState.Queued;
        // Очередь состояний опроса: непустая — PollAsync отдаёт по одному (последнее остаётся);
        // исчерпана — PollState. Для чередования Running/Completed в гонке poll'ов (2c8ff01a)
        public ConcurrentQueue<LocalImageState> PollSequence { get; } = new();
        public int? PollQueuePosition { get; set; }
        public bool CancelResult { get; set; } = true;
        public List<LocalImageFile> ResultFiles { get; set; } = [];

        public List<LocalImageRequest> Submitted { get; } = [];
        public List<string> Cancelled { get; } = [];

        public void Reset()
        {
            Queue = 0;
            // Авто-ticket на постановку: запись в общем реестре хоста не склеивается ни с прошлой
            // задачей, ни с предыдущей постановкой этого же теста
            NextTicket = null;
            SubmitBusy = false;
            SubmitError = null;
            ThrowOnSubmit = false;
            PollState = LocalImageState.Queued;
            PollSequence.Clear();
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
            if (ThrowOnSubmit) throw new InvalidOperationException("шов упал при постановке");
            if (SubmitBusy) return Task.FromResult(LocalImageSubmitted.Fail(SubmitError ?? "занято", busy: true));
            if (SubmitError is not null) return Task.FromResult(LocalImageSubmitted.Fail(SubmitError));
            // Как настоящий адаптер: ticket уходит в реестр прогонов с origin запроса.
            // Уникальный на постановку: две задачи одного ключа — две записи журнала, а не одна
            // (идемпотентный ComfyPromptLedger.Register схлопнул бы общий ticket в один прогон,
            // и статистика ключа посчитала бы totalRuns неверно — дефект c43b412e)
            var ticket = NextTicket ?? "pid-" + Guid.NewGuid().ToString("N");
            Ledger?.Register(ticket, request.Origin, 10, new LocalRunDetails(
                request.Model ?? LocalImageModels.Quality, request.Prompt ?? "",
                new LocalRunParams(Count: request.Count)));
            return Task.FromResult(new LocalImageSubmitted(ticket, 1, 10, null));
        }

        public Task<LocalImagePoll> PollAsync(string ticket, CancellationToken ct)
        {
            var state = PollSequence.TryDequeue(out var queued)
                ? queued
                : PollState;
            return Task.FromResult(new LocalImagePoll(
                state,
                PollQueuePosition,
                state == LocalImageState.Completed ? ResultFiles : [],
                null));
        }

        public Task<bool> CancelAsync(string ticket, CancellationToken ct)
        {
            Cancelled.Add(ticket);
            return Task.FromResult(CancelResult);
        }
    }
}