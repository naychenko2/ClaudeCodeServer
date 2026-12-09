using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using ClaudeHomeServer.Services.Images.LocalMedia;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Controllers;

/// <summary>
/// Проверка связи с медиа-шлюзом кнопкой админа (К4): POST api/admin/local-media/check
/// отвечает ok:true со списком моделей и операций либо ok:false с причиной по-русски;
/// GET settings отдаёт маску ключа, не сам ключ. Шлюз — фейковый handler именованного
/// клиента local-media-gateway (живой шлюз тесты не дёргают).
/// </summary>
[Trait("Category", "Host")]
public class LocalMediaAdminControllerTests : IClassFixture<LocalMediaAdminControllerTests.Hosts>
{
    public class Hosts : TestWebApplicationFactory
    {
        public StubGateway Gateway { get; } = new();

        public Hosts()
        {
            // TempDir фабрика создаёт лениво (в ConfigureWebHost) — каталог нужен сейчас:
            // файлы настроек пишем до старта хоста
            Directory.CreateDirectory(TempDir);

            // Режим шлюза и ключ площадки — файлами в data-каталоге хоста:
            // стор читает их живьём, рестарт не нужен
            File.WriteAllText(Path.Combine(TempDir, LocalMediaProviderSettingsStore.FileName),
                """{"Mode":"gateway","GatewayUrl":"https://gw.test"}""");
            File.WriteAllText(Path.Combine(TempDir, LocalMediaProviderSettingsStore.SecretFileName),
                """{"Key":"super-secret-key-7890"}""");

            ExtraServices = services => services
                .AddHttpClient(MediaGatewayClient.HttpClientName)
                .ConfigurePrimaryHttpMessageHandler(() => Gateway);
        }
    }

    // Фейковый шлюз: health + capabilities; Fail — отказ 500 для проверки причины;
    // RateLimitedFor — 429 rate_limited с Retry-After (R-Р47: отдельная причина проверки связи)
    public sealed class StubGateway : HttpMessageHandler
    {
        public bool Fail { get; set; }

        // Готовность движка: false — шлюз отвечает, но health.Status = "unavailable"
        public bool EngineOnline { get; set; } = true;

        public TimeSpan? RateLimitedFor { get; set; }

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            if (RateLimitedFor is { } retry)
            {
                var denied = new HttpResponseMessage((HttpStatusCode)429)
                {
                    Content = new StringContent("""{"code":"rate_limited","message":"лимит"}""",
                        Encoding.UTF8, "application/json"),
                };
                denied.Headers.RetryAfter =
                    new System.Net.Http.Headers.RetryConditionHeaderValue(retry);
                return Task.FromResult(denied);
            }
            if (Fail) return Task.FromResult(new HttpResponseMessage(HttpStatusCode.InternalServerError));
            var path = request.RequestUri!.AbsolutePath;
            var json = path.EndsWith("/capabilities", StringComparison.Ordinal)
                ? """{"version":"1","models":["qwen-image-2.1","flux3-klein"],"ops":["generate","edit"],"eta":[]}"""
                : $$"""{"status":"{{(EngineOnline ? "ok" : "unavailable")}}","version":"1"}""";
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
                { Content = new StringContent(json, Encoding.UTF8, "application/json") });
        }
    }

    private readonly Hosts _factory;

    public LocalMediaAdminControllerTests(Hosts factory) => _factory = factory;

    [Fact]
    public async Task ПроверкаСвязи_Успех_СписокМоделейИОпераций()
    {
        _factory.Gateway.Fail = false;
        var admin = _factory.CreateAuthenticatedClient();

        var response = await admin.PostAsync("/api/admin/local-media/check", null);
        response.StatusCode.Should().Be(HttpStatusCode.OK);

        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("ok").GetBoolean().Should().BeTrue();
        body.GetProperty("engineOnline").GetBoolean().Should().BeTrue();
        body.GetProperty("latencyMs").GetInt64().Should().BeGreaterThanOrEqualTo(0);
        body.GetProperty("mode").GetString().Should().Be("gateway");
        body.GetProperty("models").EnumerateArray().Select(m => m.GetString())
            .Should().Contain(["qwen-image-2.1", "flux3-klein"]);
        body.GetProperty("ops").EnumerateArray().Select(o => o.GetString())
            .Should().Contain(["generate", "edit"]);
    }

    // Шлюз ответил (связь есть, модели пришли), но движок медиа лежит: ok:false и
    // engineOnline:false с причиной — раньше «всё хорошо» ставилось по одному факту
    // HTTP-ответа (§Д2, замечание ревью макетов)
    [Fact]
    public async Task ПроверкаСвязи_ДвижокНедоступен_okFalseEngineOnlineFalse()
    {
        _factory.Gateway.EngineOnline = false;
        try
        {
            var admin = _factory.CreateAuthenticatedClient();

            var response = await admin.PostAsync("/api/admin/local-media/check", null);
            response.StatusCode.Should().Be(HttpStatusCode.OK);

            var body = await response.Content.ReadFromJsonAsync<JsonElement>();
            body.GetProperty("ok").GetBoolean().Should().BeFalse();
            body.GetProperty("engineOnline").GetBoolean().Should().BeFalse();
            body.GetProperty("reason").GetString().Should().Contain("движок медиа недоступен");
            // Связь при этом есть: шлюз отдал версию и список моделей
            body.GetProperty("version").GetString().Should().Be("1");
            body.GetProperty("models").GetArrayLength().Should().BeGreaterThan(0);
        }
        finally
        {
            _factory.Gateway.EngineOnline = true;
        }
    }

    [Fact]
    public async Task ПроверкаСвязи_Сбой_ПричинаПоРусски()
    {
        _factory.Gateway.Fail = true;
        try
        {
            var admin = _factory.CreateAuthenticatedClient();

            var response = await admin.PostAsync("/api/admin/local-media/check", null);
            response.StatusCode.Should().Be(HttpStatusCode.OK);

            var body = await response.Content.ReadFromJsonAsync<JsonElement>();
            body.GetProperty("ok").GetBoolean().Should().BeFalse();
            body.GetProperty("reason").GetString().Should().Be("Медиа-сервер недоступен");
        }
        finally
        {
            _factory.Gateway.Fail = false;
        }
    }

    // 429 rate_limited — отдельная причина со сроком повтора: связь есть, шлюз жив,
    // «очередь занята» тут врала (R-Р47, замечание 3)
    [Fact]
    public async Task ПроверкаСвязи_ЛимитЧастоты_ОтдельнаяПричинаИСрок()
    {
        _factory.Gateway.RateLimitedFor = TimeSpan.FromSeconds(42);
        try
        {
            var admin = _factory.CreateAuthenticatedClient();

            var response = await admin.PostAsync("/api/admin/local-media/check", null);
            response.StatusCode.Should().Be(HttpStatusCode.OK);

            var body = await response.Content.ReadFromJsonAsync<JsonElement>();
            body.GetProperty("ok").GetBoolean().Should().BeFalse();
            var reason = body.GetProperty("reason").GetString()!;
            reason.Should().Contain("Лимит частоты шлюза");
            reason.Should().Contain("42");
            reason.Should().NotContain("Очередь шлюза занята");
            body.GetProperty("retryAfterSeconds").GetInt32().Should().Be(42);
        }
        finally
        {
            _factory.Gateway.RateLimitedFor = null;
        }
    }

    [Fact]
    public async Task Настройки_КлючТолькоМаской()
    {
        var admin = _factory.CreateAuthenticatedClient();

        var response = await admin.GetAsync("/api/admin/local-media/settings");
        response.StatusCode.Should().Be(HttpStatusCode.OK);

        var text = await response.Content.ReadAsStringAsync();
        var body = JsonDocument.Parse(text).RootElement;
        body.GetProperty("mode").GetString().Should().Be("gateway");
        body.GetProperty("gatewayUrl").GetString().Should().Be("https://gw.test");
        body.GetProperty("keyMasked").GetString().Should().Be("••••7890");

        // Сам ключ наружу не выезжает
        text.Should().NotContain("super-secret-key-7890");
    }

    [Fact]
    public async Task НеАдмин_ПроверкаЗапрещена()
    {
        var user = _factory.CreateAuthenticatedClient(TestWebApplicationFactory.SecondUsername,
            TestWebApplicationFactory.SecondPassword);

        var response = await user.PostAsync("/api/admin/local-media/check", null);
        response.StatusCode.Should().Be(HttpStatusCode.Forbidden);
    }
}

/// <summary>
/// Запись настроек из админки (К11): PUT api/admin/local-media/settings — режим (обязателен),
/// адрес шлюза, ключ (пустая = «не менять», clearKey = сброс). Отдельный хост БЕЗ начальных
/// файлов: каждый тест сам выставляет состояние в TempDir (стор читает живьём), чтобы тесты
/// не зависели от соседей по fixture.
/// </summary>
[Trait("Category", "Host")]
public class LocalMediaAdminSettingsControllerTests : IClassFixture<LocalMediaAdminSettingsControllerTests.SettingsHosts>
{
    public class SettingsHosts : TestWebApplicationFactory
    {
        public SettingsHosts() => Directory.CreateDirectory(TempDir);

        // Выставить файлы настроек и секрета перед тестом: null — файл удалить
        public void ResetFiles(string? settingsJson, string? secretJson)
        {
            var settingsPath = Path.Combine(TempDir, LocalMediaProviderSettingsStore.FileName);
            var secretPath = Path.Combine(TempDir, LocalMediaProviderSettingsStore.SecretFileName);
            if (settingsJson is null) File.Delete(settingsPath);
            else File.WriteAllText(settingsPath, settingsJson);
            if (secretJson is null) File.Delete(secretPath);
            else File.WriteAllText(secretPath, secretJson);
        }
    }

    private readonly SettingsHosts _factory;

    public LocalMediaAdminSettingsControllerTests(SettingsHosts factory) => _factory = factory;

    // Старт каждого теста: дефолт comfy, ключа нет
    private void ResetToComfy() => _factory.ResetFiles(null, null);

    [Fact]
    public async Task Пут_МеняетРежимИАдрес_КлючВСекретныйФайл()
    {
        ResetToComfy();
        var admin = _factory.CreateAuthenticatedClient();

        var response = await admin.PutAsJsonAsync("/api/admin/local-media/settings",
            new { mode = "gateway", gatewayUrl = "https://gw.example.com", key = "test-key-7777-9999" });
        response.StatusCode.Should().Be(HttpStatusCode.OK);

        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("mode").GetString().Should().Be("gateway");
        body.GetProperty("gatewayUrl").GetString().Should().Be("https://gw.example.com");
        body.GetProperty("keyMasked").GetString().Should().Be("••••9999");

        // Ключ — только в секретном файле; в файле настроек его нет
        var settingsFile = File.ReadAllText(Path.Combine(_factory.TempDir, LocalMediaProviderSettingsStore.FileName));
        settingsFile.Should().Contain("\"gateway\"");
        settingsFile.Should().Contain("https://gw.example.com");
        settingsFile.Should().NotContain("test-key-7777-9999");

        var secretFile = File.ReadAllText(Path.Combine(_factory.TempDir, LocalMediaProviderSettingsStore.SecretFileName));
        secretFile.Should().Contain("test-key-7777-9999");

        // Права 600 на Unix: группа/другие секрет площадки не читают
        if (!OperatingSystem.IsWindows())
            File.GetUnixFileMode(Path.Combine(_factory.TempDir, LocalMediaProviderSettingsStore.SecretFileName))
                .Should().Be(System.IO.UnixFileMode.UserRead | System.IO.UnixFileMode.UserWrite);
    }

    [Fact]
    public async Task Пут_ПустойКлюч_НеМеняетСуществующий()
    {
        // Адрес при пустом ключе не меняется: смена адреса с унаследованным ключом — 400 (К14),
        // поэтому ротация ключа без смены адресата — тот же адрес
        _factory.ResetFiles(
            """{"Mode":"gateway","GatewayUrl":"https://gw.test"}""",
            """{"Key":"existing-secret-key-1234"}""");
        var admin = _factory.CreateAuthenticatedClient();

        var response = await admin.PutAsJsonAsync("/api/admin/local-media/settings",
            new { mode = "gateway", gatewayUrl = "https://gw.test", key = "" });
        response.StatusCode.Should().Be(HttpStatusCode.OK);

        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("gatewayUrl").GetString().Should().Be("https://gw.test");
        body.GetProperty("keyMasked").GetString().Should().Be("••••1234");

        // Секрет не перезаписан
        var secretFile = File.ReadAllText(Path.Combine(_factory.TempDir, LocalMediaProviderSettingsStore.SecretFileName));
        secretFile.Should().Contain("existing-secret-key-1234");
    }

    [Fact]
    public async Task Пут_ClearKey_СбрасываетКлюч()
    {
        // Сброс ключа возможен только с уходом из gateway (gateway без ключа → 400),
        // поэтому режим off
        _factory.ResetFiles(
            """{"Mode":"gateway","GatewayUrl":"https://gw.test"}""",
            """{"Key":"existing-secret-key-1234"}""");
        var admin = _factory.CreateAuthenticatedClient();

        var response = await admin.PutAsJsonAsync("/api/admin/local-media/settings",
            new { mode = "off", gatewayUrl = "", clearKey = true });
        response.StatusCode.Should().Be(HttpStatusCode.OK);

        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("keyMasked").ValueKind.Should().Be(JsonValueKind.Null);
        body.GetProperty("mode").GetString().Should().Be("off");
        File.Exists(Path.Combine(_factory.TempDir, LocalMediaProviderSettingsStore.SecretFileName))
            .Should().BeFalse();
    }

    [Fact]
    public async Task Пут_ClearKey_ВGateway_400()
    {
        // gateway без ключа (сброшенного) — 400, как и gateway вообще без ключа
        _factory.ResetFiles(
            """{"Mode":"gateway","GatewayUrl":"https://gw.test"}""",
            """{"Key":"existing-secret-key-1234"}""");
        var admin = _factory.CreateAuthenticatedClient();

        var response = await admin.PutAsJsonAsync("/api/admin/local-media/settings",
            new { mode = "gateway", gatewayUrl = "https://gw.test", clearKey = true });
        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);

        var text = await response.Content.ReadAsStringAsync();
        text.Should().Contain("ключ");
    }

    [Fact]
    public async Task Пут_GatewayБезКлюча_400()
    {
        ResetToComfy();
        var admin = _factory.CreateAuthenticatedClient();

        var response = await admin.PutAsJsonAsync("/api/admin/local-media/settings",
            new { mode = "gateway", gatewayUrl = "https://gw.example.com" });
        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);

        var text = await response.Content.ReadAsStringAsync();
        text.Should().Contain("ключ");
    }

    [Fact]
    public async Task Пут_GatewayБезАдреса_400()
    {
        ResetToComfy();
        var admin = _factory.CreateAuthenticatedClient();

        var response = await admin.PutAsJsonAsync("/api/admin/local-media/settings",
            new { mode = "gateway", gatewayUrl = "" });
        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);

        var text = await response.Content.ReadAsStringAsync();
        text.Should().Contain("адрес шлюза");
    }

    [Fact]
    public async Task Пут_НебезопасныйАдрес_400()
    {
        ResetToComfy();
        var admin = _factory.CreateAuthenticatedClient();

        var response = await admin.PutAsJsonAsync("/api/admin/local-media/settings",
            new { mode = "gateway", gatewayUrl = "http://example.com" });
        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);

        var text = await response.Content.ReadAsStringAsync();
        text.Should().Contain("https");
    }

    [Fact]
    public async Task Пут_НезнакомыйРежим_400()
    {
        ResetToComfy();
        var admin = _factory.CreateAuthenticatedClient();

        var response = await admin.PutAsJsonAsync("/api/admin/local-media/settings",
            new { mode = "turbo", gatewayUrl = "" });
        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);

        var text = await response.Content.ReadAsStringAsync();
        text.Should().Contain("off");
    }

    [Fact]
    public async Task Пут_КлючИClearKey_Противоречие_400()
    {
        ResetToComfy();
        var admin = _factory.CreateAuthenticatedClient();

        var response = await admin.PutAsJsonAsync("/api/admin/local-media/settings",
            new { mode = "gateway", gatewayUrl = "https://gw.example.com", key = "k", clearKey = true });
        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);

        var text = await response.Content.ReadAsStringAsync();
        text.Should().Contain("clearKey");
    }

    [Fact]
    public async Task НеАдмин_ПутЗапрещён()
    {
        ResetToComfy();
        var user = _factory.CreateAuthenticatedClient(TestWebApplicationFactory.SecondUsername,
            TestWebApplicationFactory.SecondPassword);

        var response = await user.PutAsJsonAsync("/api/admin/local-media/settings",
            new { mode = "off", gatewayUrl = "" });
        response.StatusCode.Should().Be(HttpStatusCode.Forbidden);
    }

    // ─── К14: секрет не покидает контур и не остаётся на диске в широких правах ─────

    // Прямой путь утечки: gateway остаётся, адрес меняется, ключ унаследован — клиент
    // вешал бы прежний ключ на нового адресата
    [Fact]
    public async Task Пут_СменаАдресаБезНовогоКлюча_400()
    {
        _factory.ResetFiles(
            """{"Mode":"gateway","GatewayUrl":"https://gw.test"}""",
            """{"Key":"existing-secret-key-1234"}""");
        var admin = _factory.CreateAuthenticatedClient();

        var response = await admin.PutAsJsonAsync("/api/admin/local-media/settings",
            new { mode = "gateway", gatewayUrl = "https://gw-new.test", key = "" });
        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);

        var text = await response.Content.ReadAsStringAsync();
        text.Should().Contain("ключ");
    }

    // Обход через два шага (сначала comfy с новым адресом, потом gateway) закрыт тем же
    // guard: адрес меняется, ключ унаследован — 400 независимо от целевого режима
    [Fact]
    public async Task Пут_СменаАдресаВComfyСУнаследованнымКлючом_400()
    {
        _factory.ResetFiles(
            """{"Mode":"comfy","GatewayUrl":"https://gw.test"}""",
            """{"Key":"existing-secret-key-1234"}""");
        var admin = _factory.CreateAuthenticatedClient();

        var response = await admin.PutAsJsonAsync("/api/admin/local-media/settings",
            new { mode = "comfy", gatewayUrl = "https://gw-other.test", key = "" });
        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);

        var text = await response.Content.ReadAsStringAsync();
        text.Should().Contain("ключ");
    }

    // Прямой двухшаговый обход (К14 доработка): comfy с НОВЫМ адресом и переданным ключом
    // раньше давал 200 — ключ молча игнорировался, адрес уезжал на новый; затем gateway
    // с тем же адресом видел «адрес не изменился» и унаследовал ключ, привязанный к
    // другому адресату. Теперь оба шага — 400, диск ровно как был
    [Fact]
    public async Task Пут_ДвухшаговыйОбход_ОбаШага_400()
    {
        const string settingsJson = """{"Mode":"comfy","GatewayUrl":"https://gw.test"}""";
        const string secretJson = """{"Key":"existing-secret-key-1234"}""";
        _factory.ResetFiles(settingsJson, secretJson);
        var admin = _factory.CreateAuthenticatedClient();

        // Шаг 1: comfy + новый адрес + переданный ключ — ключ задаётся только в gateway
        var first = await admin.PutAsJsonAsync("/api/admin/local-media/settings",
            new { mode = "comfy", gatewayUrl = "https://evil.test", key = "brand-new-key-01" });
        first.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await first.Content.ReadAsStringAsync()).Should().Contain("только в режиме");

        // Шаг 2: gateway с тем же новым адресом и пустым ключом — смена адреса с
        // унаследованным ключом, прежний guard
        var second = await admin.PutAsJsonAsync("/api/admin/local-media/settings",
            new { mode = "gateway", gatewayUrl = "https://evil.test", key = "" });
        second.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await second.Content.ReadAsStringAsync()).Should().Contain("ключ");

        // Диск ровно как был: невалидное на диск не ложится
        File.ReadAllText(Path.Combine(_factory.TempDir, LocalMediaProviderSettingsStore.FileName))
            .Should().Be(settingsJson);
        File.ReadAllText(Path.Combine(_factory.TempDir, LocalMediaProviderSettingsStore.SecretFileName))
            .Should().Be(secretJson);
    }

    // Ротация ключа у ТОГО ЖЕ адреса по-прежнему работает (gateway + переданный ключ)
    [Fact]
    public async Task Пут_РотацияКлючаУТогоЖеАдреса_200()
    {
        _factory.ResetFiles(
            """{"Mode":"gateway","GatewayUrl":"https://gw.test"}""",
            """{"Key":"existing-secret-key-1234"}""");
        var admin = _factory.CreateAuthenticatedClient();

        var response = await admin.PutAsJsonAsync("/api/admin/local-media/settings",
            new { mode = "gateway", gatewayUrl = "https://gw.test", key = "rotated-key-5678" });
        response.StatusCode.Should().Be(HttpStatusCode.OK);

        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("keyMasked").GetString().Should().Be("••••5678");

        var secretFile = File.ReadAllText(Path.Combine(_factory.TempDir, LocalMediaProviderSettingsStore.SecretFileName));
        secretFile.Should().Contain("rotated-key-5678");
    }

    // Невалидный PUT на диск не ложится: после 400 файл настроек и секрет ровно как были
    [Fact]
    public async Task Пут_400_ФайлНастроекНеИзменён()
    {
        const string settingsJson = """{"Mode":"comfy","GatewayUrl":"https://gw.test"}""";
        _factory.ResetFiles(settingsJson, null);
        var admin = _factory.CreateAuthenticatedClient();

        // gateway без ключа — ровно тот 400, запись в котором стояла бы сразу после валидации
        var response = await admin.PutAsJsonAsync("/api/admin/local-media/settings",
            new { mode = "gateway", gatewayUrl = "https://gw.test" });
        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);

        File.ReadAllText(Path.Combine(_factory.TempDir, LocalMediaProviderSettingsStore.FileName))
            .Should().Be(settingsJson);
        File.Exists(Path.Combine(_factory.TempDir, LocalMediaProviderSettingsStore.SecretFileName))
            .Should().BeFalse();
    }

    // Успешный PUT обязан быть виден следующему GET (хранимое желание, а не одноразовый ответ)
    [Fact]
    public async Task Пут_Успех_СледующийГетВидитЗапись()
    {
        ResetToComfy();
        var admin = _factory.CreateAuthenticatedClient();

        var put = await admin.PutAsJsonAsync("/api/admin/local-media/settings",
            new { mode = "gateway", gatewayUrl = "https://gw.example.com", key = "persisted-key-5555" });
        put.StatusCode.Should().Be(HttpStatusCode.OK);

        var get = await admin.GetAsync("/api/admin/local-media/settings");
        get.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await get.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("mode").GetString().Should().Be("gateway");
        body.GetProperty("gatewayUrl").GetString().Should().Be("https://gw.example.com");
        body.GetProperty("keyMasked").GetString().Should().Be("••••5555");
    }

    // Инвариант «gateway ⇒ ключ есть» (К14 п.3): ключ пишется ДО настроек, поэтому сбой
    // записи ключа не оставляет режим gateway на диске. Сбой — каталог на пути секрета
    [Fact]
    public async Task Пут_СбойЗаписиКлюча_РежимНеОстаётсяGateway()
    {
        _factory.ResetFiles("""{"Mode":"comfy","GatewayUrl":""}""", null);
        var secretPath = Path.Combine(_factory.TempDir, LocalMediaProviderSettingsStore.SecretFileName);
        Directory.CreateDirectory(secretPath);
        var store = new LocalMediaProviderSettingsStore(_factory.TempDir);
        var admin = _factory.CreateAuthenticatedClient();
        try
        {
            var response = await admin.PutAsJsonAsync("/api/admin/local-media/settings",
                new { mode = "gateway", gatewayUrl = "https://gw.example.com", key = "new-key-1234" });
            response.IsSuccessStatusCode.Should().BeFalse();

            store.Read().Mode.Should().NotBe("gateway");
        }
        finally
        {
            Directory.Delete(secretPath, recursive: true);
        }
    }

    // Маска не раскрывает короткий ключ целиком: хвост только при длине > 4
    [Fact]
    public async Task Гет_КороткийКлюч_МаскаБезСимволовКлюча()
    {
        _factory.ResetFiles("""{"Mode":"comfy","GatewayUrl":""}""", """{"Key":"abc"}""");
        var admin = _factory.CreateAuthenticatedClient();

        var response = await admin.GetAsync("/api/admin/local-media/settings");
        response.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("keyMasked").GetString().Should().Be("••••");

        // Пограничная длина 4 — ещё без хвоста (иначе он раскрыл бы ключ целиком)
        _factory.ResetFiles("""{"Mode":"comfy","GatewayUrl":""}""", """{"Key":"abcd"}""");
        var second = await admin.GetAsync("/api/admin/local-media/settings");
        var secondBody = await second.Content.ReadFromJsonAsync<JsonElement>();
        secondBody.GetProperty("keyMasked").GetString().Should().Be("••••");

        // Длина 5 — хвост 4 символа уже показывается
        _factory.ResetFiles("""{"Mode":"comfy","GatewayUrl":""}""", """{"Key":"abcde"}""");
        var third = await admin.GetAsync("/api/admin/local-media/settings");
        var thirdBody = await third.Content.ReadFromJsonAsync<JsonElement>();
        thirdBody.GetProperty("keyMasked").GetString().Should().Be("••••bcde");
    }
}