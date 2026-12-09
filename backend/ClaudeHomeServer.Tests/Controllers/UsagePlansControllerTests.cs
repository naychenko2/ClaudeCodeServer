using System.Globalization;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.RegularExpressions;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Spend;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;

namespace ClaudeHomeServer.Tests.Controllers;

// api/usage/plans (разрез bbe6f109 §2.7, вариант Г): админские планы провайдеров/подписок
// и прогноз недельного окна в DTO. Контракт проверяем на живом HTTP-JSON: имена полей,
// формат меток и процентов — то, что читает фронт, а не то, что возвращает сервис.
[Trait("Category", "Host")]
public class UsagePlansControllerTests
{
    private const string AdminUser = TestWebApplicationFactory.TestUsername;
    private const string PlainUser = TestWebApplicationFactory.SecondUsername;

    // Фабрика на тест: usage.json пишется в TempDir ДО подъёма хоста (UsageService читает
    // его при инициализации) — так точки окна приходят с настоящими метками времени,
    // а не все «сейчас» через Record (троттлинг слыл бы их в одну точку).
    private static TestWebApplicationFactory NewFactory(
        Dictionary<string, string?>? config = null, bool withoutSpend = false)
    {
        var f = new TestWebApplicationFactory();
        if (config is { Count: > 0 })
            foreach (var (k, v) in config) f.ExtraConfig[k] = v;
        if (withoutSpend)
            // Spend выключена — шва нет: ProviderPlanService строит «аналитика выключена»,
            // а не падает. Именно снятие регистрации, не заглушка.
            f.ExtraServices = services => {
                foreach (var d in services.Where(d => d.ServiceType == typeof(ISpendProviderReader)).ToList())
                    services.Remove(d);
            };
        return f;
    }

    private static HttpClient Admin(TestWebApplicationFactory f) => f.CreateAuthenticatedClient();
    private static HttpClient Plain(TestWebApplicationFactory f) =>
        f.CreateAuthenticatedClient(PlainUser, TestWebApplicationFactory.SecondPassword);

    private static void SeedUsage(TestWebApplicationFactory f,
        params (string Key, DateTime Ts, double Util, DateTime Reset)[] rows)
    {
        var list = rows
            .Select(r => new UsageSnapshot(r.Ts, "seven_day", r.Util, "allowed", false,
                r.Reset.ToString("o"), SubscriptionKey: r.Key))
            .ToList();
        // TempDir создаётся при подъёме хоста (ConfigureWebHost), а seed нужен ДО него —
        // создаём сами, UsageService прочитает файл при инициализации.
        Directory.CreateDirectory(f.TempDir);
        File.WriteAllText(Path.Combine(f.TempDir, "usage.json"),
            JsonSerializer.Serialize(list, new JsonSerializerOptions { PropertyNamingPolicy = JsonNamingPolicy.CamelCase }));
    }

    private static async Task<JsonElement> Snapshot(HttpClient c) =>
        await c.GetFromJsonAsync<JsonElement>("/api/usage/plans");

    private static JsonElement FindPlan(JsonElement snapshot, string key) =>
        snapshot.GetProperty("plans").EnumerateArray()
            .First(p => p.GetProperty("key").GetString() == key);

    // Тело PUT. Дата и период — пара оплаченного цикла: null у обоих — «цикла нет» (режим
    // «по расходу»), половина пары — неполный набор, его отвергает не контроллер.
    // modelUpdatedAt — версия настройки оплаты, которую видел редактор (свежая — из среза).
    private static object PlanBody(string unit, DateOnly? payDate, string? period = "month",
        double? limit = null, double? remaining = null, double? amount = null,
        string? currency = null, DateTime? updatedAt = null, bool? autoRenew = null,
        DateOnly? limitStartDate = null, DateTime? modelUpdatedAt = null) =>
        new {
            unit, period, nextPaymentDate = payDate, limit, remaining, amount, currency,
            updatedAt, autoRenew, limitStartDate, modelUpdatedAt,
        };

    // Конфиг платного провайдера реестра: ключ известен (без ключа доступа — «не подключён»,
    // модель оплаты выбрать можно). Локальный и «бесплатный» freellm* — вне этого круга.
    private static void Paid(Dictionary<string, string?> cfg, params string[] keys) {
        foreach (var k in keys) cfg[$"LlmProviders:{k}:DisplayName"] = "П " + k;
    }

    // Живой аккаунт пула Claude: его план живёт по ключу пула, чужой ключ — «выбывший».
    private static void Pool(Dictionary<string, string?> cfg, params string[] keys) {
        foreach (var k in keys) cfg[$"ClaudeSubscriptions:{k}:OAuthToken"] = "token-" + k;
    }

    private static async Task<JsonElement> BillingSlice(HttpClient c) =>
        await c.GetFromJsonAsync<JsonElement>("/api/usage/provider-billing");

    private static DateTime? ModelVersionOf(JsonElement slice, string key) {
        var row = slice.GetProperty("providers").EnumerateArray()
            .FirstOrDefault(p => p.GetProperty("key").GetString() == key);
        return row.ValueKind == JsonValueKind.Undefined || row.GetProperty("updatedAt").ValueKind != JsonValueKind.String
            ? null
            : ParseUtc(row.GetProperty("updatedAt").GetString()!);
    }

    // Выбрать модель оплаты провайдера и вернуть её актуальную версию. Без выбора новый план
    // платного провайдера не заводится (400 billing_model_required); с выбранной — каждая
    // правка плана обязана нести версию настройки (тот же контракт, что updatedAt плана).
    private static async Task<DateTime> ChooseModel(HttpClient c, string key, string model) {
        var r = await c.PutAsJsonAsync($"/api/usage/provider-billing/{key}", new { model });
        r.StatusCode.Should().Be(HttpStatusCode.OK, $"выбор модели для {key}");
        return ModelVersionOf(await r.Content.ReadFromJsonAsync<JsonElement>(), key)!.Value;
    }

    // То же для ключа аккаунта: в URL «#» едет как %23 (иначе фрагмент), а в срезе ключ —
    // сырой «glm#2». Модель выбирается ПО АККАУНТУ — версия своя у каждого.
    private static async Task<DateTime> ChooseModelAt(HttpClient c, string urlSegment, string rawKey, string model) {
        var r = await c.PutAsJsonAsync($"/api/usage/provider-billing/{urlSegment}", new { model });
        r.StatusCode.Should().Be(HttpStatusCode.OK, $"выбор модели для {rawKey}");
        return ModelVersionOf(await r.Content.ReadFromJsonAsync<JsonElement>(), rawKey)!.Value;
    }

    // Плановый стор до подъёма хоста (тот же приём, что SeedUsage для окон): сюда попадают
    // записи, которые PUT не пропустил бы — выбывший ключ и единица вне матрицы выбранной
    // модели. Так проверяется чтение состояния, а не только его запись.
    private static void SeedPlans(TestWebApplicationFactory f, string json) {
        Directory.CreateDirectory(f.TempDir);
        File.WriteAllText(Path.Combine(f.TempDir, "provider-plans.json"), json);
    }

    // Счётчики тяжёлых швов: баланс и расход зовёт только полный срез. Сброс после записи —
    // потому что PUT/DELETE/close сами отвечают полным срезом (это его вызовы, не лёгкого).
    private sealed class CountingBalance : IProviderBalanceService {
        public int Calls;
        public void Reset() => Calls = 0;
        public LlmProviderConfig? GetSupported(string key) => null;
        public Task<ProviderBalance?> GetAsync(string key, CancellationToken ct) {
            Calls++;
            return Task.FromResult<ProviderBalance?>(null);
        }
        public IReadOnlyList<ProviderBalanceSnapshot> GetSnapshots(string key) {
            Calls++;
            return [];
        }
    }

    private sealed class CountingSpend : ISpendProviderReader {
        public int Calls;
        public void Reset() => Calls = 0;
        public IReadOnlyList<ProviderSpendBucket> SpendByProvider(DateOnly from, DateOnly to) {
            Calls++;
            return [new ProviderSpendBucket("p-money", 0, 0, 0, 0, 5.0, 0, 0, 0, 0)];
        }
    }

    // DELETE с телом: версия хранимой правки (тот же контракт, что у фронта: api.ts
    // несёт updatedAt на DELETE) и версия настройки, с которой читался экран. null — «без версии».
    private static Task<HttpResponseMessage> DeleteWithVersion(HttpClient c, string path, DateTime? updatedAt,
        DateTime? modelUpdatedAt = null) {
        var req = new HttpRequestMessage(HttpMethod.Delete, path) {
            Content = JsonContent.Create(new { updatedAt, modelUpdatedAt }),
        };
        return c.SendAsync(req);
    }

    private static async Task<string> ErrorOf(HttpResponseMessage r) =>
        (await r.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("error").GetString()!;

    private static async Task<JsonElement> Reminder(HttpClient c) =>
        await c.GetFromJsonAsync<JsonElement>("/api/usage/plans?scope=reminder");

    private static DateOnly Today(int plusDays = 10) => DateOnly.FromDateTime(DateTime.UtcNow).AddDays(plusDays);

    // Полная ISO-UTC-метка с часами и минутами — не дата и не yyyy-MM-dd (вариант Г).
    private static void AssertIsoUtc(string? raw, string because)
    {
        raw.Should().NotBeNull(because);
        Regex.IsMatch(raw!, @"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}").Should().BeTrue(
            $"{because}: ожидалась полная ISO-UTC-метка с часами/минутами, получено «{raw}»");
    }

    private static DateTime ParseUtc(string raw) =>
        DateTime.Parse(raw, CultureInfo.InvariantCulture,
            DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal);

    // === 403: полоса только для админа, на всех четырёх маршрутах ===

    [Fact]
    public async Task ВсеЧетыреМаршрута_НеАдмину_403() {
        using var f = NewFactory();
        var c = Plain(f);

        (await c.GetAsync("/api/usage/plans")).StatusCode.Should().Be(HttpStatusCode.Forbidden, "GET полный срез");
        (await c.GetAsync("/api/usage/plans?scope=reminder")).StatusCode
            .Should().Be(HttpStatusCode.Forbidden, "GET лёгкий срез полосы");
        (await c.PutAsJsonAsync("/api/usage/plans/subscription/claude",
            PlanBody("quota", Today()))).StatusCode.Should().Be(HttpStatusCode.Forbidden, "PUT");
        (await c.DeleteAsync("/api/usage/plans/subscription/claude")).StatusCode
            .Should().Be(HttpStatusCode.Forbidden, "DELETE");
        (await c.PostAsJsonAsync("/api/usage/plans/subscription/claude/close-period", new { })).StatusCode
            .Should().Be(HttpStatusCode.Forbidden, "POST close-period");
    }

    // === 400: каждое правило валидации — своим текстом из макета §2.6 ===

    [Fact]
    public async Task ВалидацияPut_КаждоеПравило_400СРусскимТекстом() {
        using var f = NewFactory();
        var c = Admin(f);
        var today = DateOnly.FromDateTime(DateTime.UtcNow);

        async Task<string> PutError(object body, string key) {
            var r = await c.PutAsJsonAsync($"/api/usage/plans/provider/{key}", body);
            r.StatusCode.Should().Be(HttpStatusCode.BadRequest);
            return (await r.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("error").GetString()!;
        }

        (await PutError(PlanBody("money", today.AddYears(4)), "p1"))
            .Should().Be("Дата оплаты должна быть в пределах трёх лет от сегодня");
        (await PutError(PlanBody("money", Today(), period: "0d"), "p2"))
            .Should().Be("Период должен быть больше нуля");
        (await PutError(PlanBody("money", Today(), limit: 0), "p3"))
            .Should().Be("Лимит должен быть больше нуля");
        (await PutError(PlanBody("money", Today(), limit: 50, remaining: 100), "p4"))
            .Should().Be("Остаток не может быть больше лимита");

        // Ничего из отвергнутых записей не село: стора нет вообще.
        (await Snapshot(c)).GetProperty("plans").EnumerateArray().Should().BeEmpty();
    }

    [Fact]
    public async Task НесовместнаяПараВидИЕдиница_Put400_ИПланНеСел() {
        // provider+quota и subscription+money не имеют режима: прогноз по unit молча считал бы
        // не то, что записано (план провайдера не бывает квотой, подписка — денежной),
        // поэтому пара отвергается на входе (вердикт F1 §6).
        using var f = NewFactory();
        var c = Admin(f);

        var providerQuota = await c.PutAsJsonAsync("/api/usage/plans/provider/deepseek", PlanBody("quota", Today()));
        providerQuota.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await providerQuota.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("error").GetString()
            .Should().Be("Вид плана и единица несовместимы: план провайдера не бывает квотой, план подписки — денежным");

        (await c.PutAsJsonAsync("/api/usage/plans/subscription/claude", PlanBody("money", Today(), limit: 100)))
            .StatusCode.Should().Be(HttpStatusCode.BadRequest, "обратная пара отвергнута так же");

        // ни одна отвергнутая запись не села: стора нет вообще
        (await Snapshot(c)).GetProperty("plans").EnumerateArray().Should().BeEmpty();
    }

    [Fact]
    public async Task ВалютаНеUsd_Put400_ТекстCurrencyMismatch_ИПланНеСел() {
        // Валюта плана вне разрешённой — отказ записи (400), а не запись с «разошедшимся»
        // прогнозом: текстом наружу машинный код — по нему фронт подсвечивает поле валюты.
        var cfg = new Dictionary<string, string?>();
        Paid(cfg, "deepseek");
        using var f = NewFactory(cfg);
        var c = Admin(f);
        var modelV = await ChooseModel(c, "deepseek", "subscription");

        var r = await c.PutAsJsonAsync("/api/usage/plans/provider/deepseek",
            PlanBody("money", Today(), limit: 100, currency: "RUB", modelUpdatedAt: modelV));
        r.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await r.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("error").GetString()
            .Should().Be("currency_mismatch");

        // отвергнутый план не сел: стора нет вообще.
        (await Snapshot(c)).GetProperty("plans").EnumerateArray().Should().BeEmpty();
    }

    [Fact]
    public async Task ВалютаПуста_200_ИПрогнозПоРучномуОстатку_АНеВалютыРазошлись() {
        // "" — «валюту не заявляли»: контроллер нормализует её до null до стора, прогноз
        // идёт по ручному остатку. Мутация «убрать нормализацию/IsNullOrWhiteSpace» даёт
        // здесь вердикт currency_mismatch.
        using var f = NewFactory(new Dictionary<string, string?> {
            // источник баланса на недоступном эндпоинте: баланса нет — остатка нет,
            // как у «ОтказПровайдераБаланса» выше.
            ["LlmProviders:deepseek:ApiKey"] = "test-key",
            ["LlmProviders:deepseek:AnthropicBaseUrl"] = "http://127.0.0.1:1",
            ["LlmProviders:deepseek:ApiBaseUrl"] = "http://127.0.0.1:1",
            ["LlmProviders:deepseek:Balance"] = "deepseek",
        });
        var c = Admin(f);

        var modelV = await ChooseModel(c, "deepseek", "subscription");
        (await c.PutAsJsonAsync("/api/usage/plans/provider/deepseek",
            PlanBody("money", Today(), limit: 100, remaining: 50, currency: "", modelUpdatedAt: modelV)))
            .StatusCode.Should().Be(HttpStatusCode.OK);

        var plan = FindPlan(await Snapshot(c), "deepseek");
        plan.GetProperty("currency").ValueKind.Should().Be(JsonValueKind.Null,
            "пустая валюта не хранится и не показывается как валюта \"\"");
        plan.GetProperty("verdict").GetString().Should().NotBe("currency_mismatch",
            "план валюту не заявлял — сравнивать не с чем");
        plan.GetProperty("remaining").GetDouble().Should().Be(50);
        plan.GetProperty("remainingSource").GetString().Should().Be("manual");
    }

    // === GET без планов: пустой список + кандидаты (реестр и родная подписка) ===

    [Fact]
    public async Task БезПланов_ПустойСписок_ИКандидатыБезПлана() {
        using var f = NewFactory(new Dictionary<string, string?> {
            ["LlmProviders:deepseek:ApiKey"] = "test-key",
            ["LlmProviders:deepseek:AnthropicBaseUrl"] = "http://127.0.0.1:1",
            ["LlmProviders:deepseek:DisplayName"] = "DeepSeek",
            // локальный провайдер и «бесплатный» freellm* — кандидатами не становятся:
            // их планы не нужны (бесплатны), это правило BuildCandidates
            ["LlmProviders:localx:IsLocal"] = "true",
            ["LlmProviders:localx:AnthropicBaseUrl"] = "http://127.0.0.1:1",
            ["LlmProviders:freellm-test:ApiKey"] = "test-key",
            ["LlmProviders:freellm-test:AnthropicBaseUrl"] = "http://127.0.0.1:1",
            // Р37: кандидат claude при пустом пуле выдаётся только при живом входе
            // (гейт LlmProviderAvailability) — здесь вход через Claude:OAuthToken
            ["Claude:OAuthToken"] = "test-token",
        });
        var c = Admin(f);

        var snap = await Snapshot(c);
        snap.GetProperty("plans").EnumerateArray().Should().BeEmpty();

        var candidates = snap.GetProperty("candidates").EnumerateArray().ToList();
        candidates.Should().ContainSingle(x => x.GetProperty("key").GetString() == "deepseek")
            .Which.GetProperty("kind").GetString().Should().Be("provider");
        candidates.Should().ContainSingle(x => x.GetProperty("key").GetString() == "claude")
            .Which.GetProperty("kind").GetString().Should().Be("subscription");
        candidates.Select(x => x.GetProperty("key").GetString()).Should()
            .NotContain("localx").And.NotContain("freellm-test");
    }

    // === PUT → GET → правка с версией → DELETE: полный цикл жизни плана ===

    [Fact]
    public async Task ПутГетДилит_ПланПоявляетсяПравитсяИсчезает() {
        using var f = NewFactory();
        var c = Admin(f);

        var put = await c.PutAsJsonAsync("/api/usage/plans/subscription/claude", PlanBody("quota", Today()));
        put.StatusCode.Should().Be(HttpStatusCode.OK);

        var snap = await Snapshot(c);
        var plan = FindPlan(snap, "claude");
        plan.GetProperty("hasPlan").GetBoolean().Should().BeTrue();
        plan.GetProperty("unit").GetString().Should().Be("quota");
        var updatedAt = ParseUtc(plan.GetProperty("updatedAt").GetString()!);

        // Правка с хранимой версией — проходит; без неё — не перезаписывает вслепую.
        (await c.PutAsJsonAsync("/api/usage/plans/subscription/claude",
            PlanBody("quota", Today(20), updatedAt: updatedAt))).StatusCode.Should().Be(HttpStatusCode.OK);
        (await c.PutAsJsonAsync("/api/usage/plans/subscription/claude", PlanBody("quota", Today(30))))
            .StatusCode.Should().Be(HttpStatusCode.Conflict, "новый PUT без версии по существующему ключу");

        // DELETE без версии и со старой (updatedAt — из правки до последней записи) —
        // тоже не вслепую: 409, план остаётся (вердикт F1 §3).
        (await DeleteWithVersion(c, "/api/usage/plans/subscription/claude", null))
            .StatusCode.Should().Be(HttpStatusCode.Conflict, "DELETE без версии");
        var current = ParseUtc(FindPlan(await Snapshot(c), "claude").GetProperty("updatedAt").GetString()!);
        current.Should().NotBe(updatedAt, "правка уже подняла версию — старая не актуальна");
        (await DeleteWithVersion(c, "/api/usage/plans/subscription/claude", updatedAt))
            .StatusCode.Should().Be(HttpStatusCode.Conflict, "DELETE со старой версией");
        (await Snapshot(c)).GetProperty("plans").EnumerateArray().Should().HaveCount(1, "отказ по версии ничего не сносит");

        (await DeleteWithVersion(c, "/api/usage/plans/subscription/claude", current))
            .StatusCode.Should().Be(HttpStatusCode.OK);
        (await Snapshot(c)).GetProperty("plans").EnumerateArray().Should().BeEmpty();

        // Удаление несуществующего — 404 (и с версией), а не молчаливый успех.
        (await DeleteWithVersion(c, "/api/usage/plans/subscription/claude", current))
            .StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    // === /api/usage не получил плановых полей (форма не изменилась) ===

    [Fact]
    public async Task ОтветUsage_БезПлановыхПолей() {
        using var f = NewFactory();
        var c = Admin(f);
        await c.PutAsJsonAsync("/api/usage/plans/subscription/claude", PlanBody("quota", Today()));

        var usage = await c.GetFromJsonAsync<JsonElement>("/api/usage");
        usage.TryGetProperty("plans", out _).Should().BeFalse();
        usage.GetRawText().Should().NotContain("windowForecast");
    }

    // === Spend выключена (ISpendProviderReader = null): 200 и честный статус, не 500 ===

    [Fact]
    public async Task БезШваСпенд_ДваСотка_ИВердиктАналитикаВыключена() {
        var cfg = new Dictionary<string, string?>();
        Paid(cfg, "deepseek");
        using var f = NewFactory(cfg, withoutSpend: true);
        var c = Admin(f);
        var modelV = await ChooseModel(c, "deepseek", "subscription");

        // Выключенная Spend — «аналитика выключена» в статусе: ни 500, ни исключения плана.
        (await c.PutAsJsonAsync("/api/usage/plans/provider/deepseek",
            PlanBody("money", Today(), modelUpdatedAt: modelV)))
            .StatusCode.Should().Be(HttpStatusCode.OK);

        var snap = await Snapshot(c);
        snap.GetProperty("analyticsAvailable").GetBoolean().Should().BeFalse();
        var plan = FindPlan(snap, "deepseek");
        plan.GetProperty("verdict").GetString().Should().Be("analytics_off");
    }

    // === Отказ провайдера баланса — статус с ручным остатком, не 500 ===

    [Fact]
    public async Task ОтказПровайдераБаланса_РучнойОстаток_НеПятьСот() {
        using var f = NewFactory(new Dictionary<string, string?> {
            // deepseek с источником баланса на недоступном эндпоинте: GetAsync не отдаёт
            // баланс (сетевая неудача) — план живёт на ручном остатке.
            ["LlmProviders:deepseek:ApiKey"] = "test-key",
            ["LlmProviders:deepseek:AnthropicBaseUrl"] = "http://127.0.0.1:1",
            ["LlmProviders:deepseek:ApiBaseUrl"] = "http://127.0.0.1:1",
            ["LlmProviders:deepseek:Balance"] = "deepseek",
        });
        var c = Admin(f);
        var modelV = await ChooseModel(c, "deepseek", "subscription");

        (await c.PutAsJsonAsync("/api/usage/plans/provider/deepseek",
            PlanBody("money", Today(), limit: 100, remaining: 50, amount: 20, currency: "USD",
                modelUpdatedAt: modelV)))
            .StatusCode.Should().Be(HttpStatusCode.OK);

        var plan = FindPlan(await Snapshot(c), "deepseek");
        plan.GetProperty("remaining").GetDouble().Should().Be(50);
        plan.GetProperty("remainingSource").GetString().Should().Be("manual");
    }

    // === JSON-контракт windowPace (шаг П1) ===

    // Растущий ряд текущего окна: последний снимок 0.70, сброс = Now+3 дня. Начало окна =
    // сброс − 7 дней = Now − 4 дня: прошло 4/7 окна, проекция 70/(4/7) = 122.5 % —
    // пересечение строго до сброса.
    private static (string, DateTime, double, DateTime)[] RisingWindow(DateTime now, DateTime reset) => [
        ("claude", now.AddHours(-18), 0.10, reset),
        ("claude", now.AddHours(-12), 0.25, reset),
        ("claude", now.AddHours(-6), 0.45, reset),
        ("claude", now.AddHours(-2), 0.70, reset),
    ];

    [Fact]
    public async Task WindowPace_ПодпискаСОценкой_ПоляПрогноза_УПровайдераНалл_ПолейСтарыхНет() {
        var now = DateTime.UtcNow;
        var reset = now.AddDays(3);
        var cfg = new Dictionary<string, string?>();
        Paid(cfg, "deepseek");
        using var f = NewFactory(cfg);
        SeedUsage(f, RisingWindow(now, reset));
        var c = Admin(f);
        var modelV = await ChooseModel(c, "deepseek", "subscription");

        (await c.PutAsJsonAsync("/api/usage/plans/subscription/claude", PlanBody("quota", Today()))).EnsureSuccessStatusCode();
        (await c.PutAsJsonAsync("/api/usage/plans/provider/deepseek",
            PlanBody("money", Today(), limit: 100, modelUpdatedAt: modelV))).EnsureSuccessStatusCode();

        var snap = await Snapshot(c);

        // «Сейчас» сервиса позже «сейчас» теста на всю длительность старта фабрики и запросов,
        // а окно — 7 дней, из которых прошло 4: проекция чувствительна к секундам.
        // elapsedPct = 100·t/7д, projectedPct = 70·7д/t (t — время от начала окна):
        // d(elapsedPct)/dt = 100/(7д) ≈ 0.000165 п.п./с,
        // d(projectedPct)/dt = 70·7д/(4д)² ≈ 0.000355 п.п./с. Под нагрузкой (старт
        // фабрики 4–6 с) фиксированный допуск 1e-3 не держит — флак 26dcaac5.
        // Допуск выводим из фактической длительности, как minutesToReset в d3e326ac7,
        // с запасом ×2 от производной.
        var driftSec = Math.Max(0, (DateTime.UtcNow - now).TotalSeconds);
        const double windowSec = 7 * 86400;
        const double elapsedSecAtSeed = 4 * 86400;
        var elapsedPerSec = 100.0 / windowSec;
        var projectedPerSec = 70.0 * windowSec / (elapsedSecAtSeed * elapsedSecAtSeed);

        // provider: прогноза окна нет по построению.
        var providerPlan = FindPlan(snap, "deepseek");
        providerPlan.GetProperty("windowPace").ValueKind.Should().Be(JsonValueKind.Null);
        providerPlan.GetProperty("windowUsedPct").ValueKind.Should().Be(JsonValueKind.Null);

        // Старые поля контракта удалены (не оставлены пустыми) — у обеих строк.
        foreach (var gone in new[] { "windowForecast", "avgPct", "avgDays" }) {
            providerPlan.TryGetProperty(gone, out _).Should().BeFalse($"поля {gone} в контракте больше нет");
            FindPlan(snap, "claude").TryGetProperty(gone, out _).Should().BeFalse($"поля {gone} в контракте больше нет");
        }

        var plan = FindPlan(snap, "claude");
        var pace = plan.GetProperty("windowPace");
        pace.ValueKind.Should().Be(JsonValueKind.Object);
        // usedPct — из последнего снимка данных, от «сейчас» не зависит: строгий допуск.
        pace.GetProperty("usedPct").GetDouble().Should().BeApproximately(70.0, 1e-6);
        pace.GetProperty("elapsedPct").GetDouble().Should()
            .BeApproximately(4.0 / 7.0 * 100.0, 1e-6 + 2 * elapsedPerSec * driftSec);
        pace.GetProperty("projectedPct").GetDouble().Should()
            .BeApproximately(70.0 / (4.0 / 7.0), 1e-6 + 2 * projectedPerSec * driftSec);
        pace.GetProperty("pacePct").GetDouble().Should().BeGreaterThan(0, "темп — процентные пункты за сутки");
        pace.GetProperty("minutesToReset").GetInt32().Should().BeGreaterThan(0);
        var crossingAt = pace.GetProperty("crossingAt").GetString();
        AssertIsoUtc(crossingAt, "crossingAt (пересечение строго до сброса)");
        ParseUtc(crossingAt!).Should().BeBefore(reset);

        // Факт утилизации — отдельное поле статуса.
        plan.GetProperty("windowUsedPct").GetDouble().Should().BeApproximately(70.0, 1e-6);
    }

    // Граница «пересечения нет» проверяется без «ровно 100»: шва часов нет ни у контроллера,
    // ни у сервиса (ProviderPlanService берёт свой UtcNow), и «сейчас» теста с «сейчас»
    // сервиса расходятся на
    // миллисекунды запроса — на загруженной машине разница съела допуск 1e-3 (дефект 0e634a0d,
    // факт 99.99789). Утилизация 49.9 % при половинном окне даёт проекцию ≈ 99.8 % — в
    // коридоре [99.7, 100] с запасом в обе стороны от дрейфа часов, а crossingAt == null
    // верен при любом «сейчас» (условие строгое: пересечение только при > 100).
    [Fact]
    public async Task WindowPace_ПроекцияУГраницыСта_ПересеченияНет() {
        var now = DateTime.UtcNow;
        var reset = now.AddDays(3.5); // начало = Now − 3.5 дня: половина окна прошла
        using var f = NewFactory();
        SeedUsage(f, ("claude", now.AddHours(-2), 0.499, reset));
        var c = Admin(f);
        (await c.PutAsJsonAsync("/api/usage/plans/subscription/claude", PlanBody("quota", Today()))).EnsureSuccessStatusCode();

        var pace = FindPlan(await Snapshot(c), "claude").GetProperty("windowPace");
        pace.ValueKind.Should().Be(JsonValueKind.Object);
        pace.GetProperty("projectedPct").GetDouble().Should().BeGreaterThanOrEqualTo(99.7)
            .And.BeLessThanOrEqualTo(100.0, "коридор снизу: дрейф часов ±секунды проекцию за 100 не вытолкнет");
        pace.GetProperty("crossingAt").ValueKind.Should().Be(JsonValueKind.Null,
            "проекция ≤ 100 % — пересечения нет (условие строгое)");
        // minutesToReset = ceil(reset − «сейчас» сервиса) (WindowPace.cs:69), а «сейчас»
        // сервиса позже «сейчас» теста на длительность запроса: задержка >60 с честно
        // уронит значение до 5039 — это не дефект, поэтому допуск в одну минуту.
        pace.GetProperty("minutesToReset").GetInt32()
            .Should().BeInRange(5039, 5040, "3.5 дня = 5040 минут, минус допуск на задержку запроса");
    }

    [Fact]
    public async Task WindowPace_ОкноТолькоНачалось_Налл_НоФактЕсть() {
        var now = DateTime.UtcNow;
        // Сброс = Now + 6.9 дня: прошло ~1.4 % окна < MinElapsedShare — темп не считается.
        using var f = NewFactory();
        SeedUsage(f, ("claude", now.AddHours(-2), 0.70, now.AddDays(6.9)));
        var c = Admin(f);
        (await c.PutAsJsonAsync("/api/usage/plans/subscription/claude", PlanBody("quota", Today()))).EnsureSuccessStatusCode();

        var plan = FindPlan(await Snapshot(c), "claude");
        plan.GetProperty("windowPace").ValueKind.Should().Be(JsonValueKind.Null);
        plan.GetProperty("windowUsedPct").GetDouble().Should().BeApproximately(70.0, 1e-6);
    }

    // === «Оплата и окно не смешаны» (c4): дата оплаты не попадает в прогноз окна ===

    [Fact]
    public async Task ОплатаИОкноНеСмешаны_РазныеДатыОплаты_ПрогнозОкнаОдинаков() {
        var now = DateTime.UtcNow;
        var reset = now.AddDays(3);
        // Живые ключи пула: план подписки живёт по ключу аккаунта (чужой ключ — «выбывший»,
        // активной проекции нет, и тест описывал бы не окно).
        var cfg = new Dictionary<string, string?>();
        Pool(cfg, "sub-a", "sub-b");
        using var f = NewFactory(cfg);
        // Один и тот же ряд для двух подписок — окна идентичны, планы различаются только
        // датой оплаты (today+10 дн. и today+40 дн.).
        SeedUsage(f,
            ("sub-a", now.AddHours(-18), 0.10, reset), ("sub-a", now.AddHours(-12), 0.25, reset),
            ("sub-a", now.AddHours(-6), 0.45, reset), ("sub-a", now.AddHours(-2), 0.70, reset),
            ("sub-b", now.AddHours(-18), 0.10, reset), ("sub-b", now.AddHours(-12), 0.25, reset),
            ("sub-b", now.AddHours(-6), 0.45, reset), ("sub-b", now.AddHours(-2), 0.70, reset));
        var c = Admin(f);
        var payA = Today(10);
        var payB = Today(40);
        (await c.PutAsJsonAsync("/api/usage/plans/subscription/sub-a", PlanBody("quota", payA))).EnsureSuccessStatusCode();
        (await c.PutAsJsonAsync("/api/usage/plans/subscription/sub-b", PlanBody("quota", payB))).EnsureSuccessStatusCode();

        var snap = await Snapshot(c);
        var paceA = FindPlan(snap, "sub-a").GetProperty("windowPace");
        var paceB = FindPlan(snap, "sub-b").GetProperty("windowPace");
        paceA.ValueKind.Should().Be(JsonValueKind.Object);
        // Оплата недельное окно не обнуляет: при разных датах оплаты прогноз совпадает.
        // Допуск — «сейчас» каждого расчёта расходятся на миллисекунды запроса; мутация
        // «подставить nextPaymentDate в windowPace» разъехала бы числа на дни.
        paceB.GetProperty("usedPct").GetDouble().Should().Be(paceA.GetProperty("usedPct").GetDouble());
        paceB.GetProperty("elapsedPct").GetDouble()
            .Should().BeApproximately(paceA.GetProperty("elapsedPct").GetDouble(), 1e-3);
        paceB.GetProperty("projectedPct").GetDouble()
            .Should().BeApproximately(paceA.GetProperty("projectedPct").GetDouble(), 1e-3);
        // Пересечение — строго до сброса окна, не до даты оплаты, и совпадает у обеих строк.
        var crossA = paceA.GetProperty("crossingAt");
        var crossB = paceB.GetProperty("crossingAt");
        crossA.ValueKind.Should().Be(JsonValueKind.String);
        crossB.ValueKind.Should().Be(JsonValueKind.String);
        ParseUtc(crossB.GetString()!).Should().BeCloseTo(ParseUtc(crossA.GetString()!), TimeSpan.FromSeconds(1));
        ParseUtc(crossA.GetString()!).Should().BeBefore(reset);
    }

    // === Конкурентность записи (через ProviderPlanService) ===

    [Fact]
    public async Task ДваОдновременныхPut_СОднойВерсией_РовноОдинДваСотка_ОдинКонфликт() {
        var cfg = new Dictionary<string, string?>();
        Paid(cfg, "deepseek");
        using var f = NewFactory(cfg);
        var c = Admin(f);
        var modelV = await ChooseModel(c, "deepseek", "subscription");
        (await c.PutAsJsonAsync("/api/usage/plans/provider/deepseek",
            PlanBody("money", Today(), limit: 100, modelUpdatedAt: modelV)))
            .EnsureSuccessStatusCode();
        var updatedAt = ParseUtc(FindPlan(await Snapshot(c), "deepseek").GetProperty("updatedAt").GetString()!);

        var body = PlanBody("money", Today(20), limit: 200, updatedAt: updatedAt, modelUpdatedAt: modelV);
        var responses = await Task.WhenAll(
            c.PutAsJsonAsync("/api/usage/plans/provider/deepseek", body),
            c.PutAsJsonAsync("/api/usage/plans/provider/deepseek", body));

        responses.Count(r => r.StatusCode == HttpStatusCode.OK).Should().Be(1);
        var conflict = responses.Single(r => r.StatusCode == HttpStatusCode.Conflict);
        (await conflict.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("error").GetString()
            .Should().Be("plan_conflict");
    }

    [Fact]
    public async Task ClosePeriodИPutСоСтаройВерсией_СтрокаПериодаНеТеряется() {
        var cfg = new Dictionary<string, string?>();
        Paid(cfg, "deepseek");
        using var f = NewFactory(cfg);
        var c = Admin(f);
        var modelV = await ChooseModel(c, "deepseek", "subscription");
        (await c.PutAsJsonAsync("/api/usage/plans/provider/deepseek",
            PlanBody("money", Today(), limit: 100, amount: 20, modelUpdatedAt: modelV)))
            .EnsureSuccessStatusCode();
        var v0 = ParseUtc(FindPlan(await Snapshot(c), "deepseek").GetProperty("updatedAt").GetString()!);
        // Одна правка с актуальной версией — чтобы были «старая» (v0) и «актуальная» (v1)
        (await c.PutAsJsonAsync("/api/usage/plans/provider/deepseek",
            PlanBody("money", Today(), limit: 100, amount: 20, updatedAt: v0, modelUpdatedAt: modelV)))
            .EnsureSuccessStatusCode();
        var v1 = ParseUtc(FindPlan(await Snapshot(c), "deepseek").GetProperty("updatedAt").GetString()!);

        // Close-period с актуальной версией и PUT со старой идут одновременно. В любом
        // порядке под файловым замком стора: старая правка — 409 без записи, close
        // проходит — строка закрытого периода не теряется и не дублируется.
        var put = c.PutAsJsonAsync("/api/usage/plans/provider/deepseek",
            PlanBody("money", Today(20), limit: 100, amount: 25, updatedAt: v0, modelUpdatedAt: modelV));
        var close = c.PostAsJsonAsync("/api/usage/plans/provider/deepseek/close-period",
            new { updatedAt = v1, modelUpdatedAt = modelV });
        var putResp = await put;
        var closeResp = await close;

        putResp.StatusCode.Should().Be(HttpStatusCode.Conflict, "старая версия больше не перезаписывает план");
        (await ErrorOf(putResp)).Should().Be("plan_conflict");
        closeResp.StatusCode.Should().Be(HttpStatusCode.OK, "актуальная версия close проходит при любом порядке гонки");

        var plan = FindPlan(await Snapshot(c), "deepseek");
        plan.GetProperty("closedPeriods").EnumerateArray().Should().HaveCount(1);
        plan.GetProperty("amount").GetDouble().Should().Be(20.0, "отказавшаяся старая правка не оставила следов");
    }

    // === Версия для close-period (вердикт F1 §3): без неё или с устаревшей — 409 без записи ===

    [Fact]
    public async Task ClosePeriod_БезВерсии_409_ИСтаройВерсии_409_БезЗаписи() {
        var cfg = new Dictionary<string, string?>();
        Paid(cfg, "deepseek");
        using var f = NewFactory(cfg);
        var c = Admin(f);
        var modelV = await ChooseModel(c, "deepseek", "subscription");
        (await c.PutAsJsonAsync("/api/usage/plans/provider/deepseek",
            PlanBody("money", Today(), limit: 100, amount: 20, modelUpdatedAt: modelV)))
            .EnsureSuccessStatusCode();
        var v0 = ParseUtc(FindPlan(await Snapshot(c), "deepseek").GetProperty("updatedAt").GetString()!);

        // Полоса раньше посылала close без версии («подтверждение вслепую») — теперь отказ.
        // Версия настройки здесь актуальная: отказ обязан быть именно по версии плана.
        var noVersion = await c.PostAsJsonAsync("/api/usage/plans/provider/deepseek/close-period",
            new { modelUpdatedAt = modelV });
        noVersion.StatusCode.Should().Be(HttpStatusCode.Conflict);
        (await ErrorOf(noVersion)).Should().Be("plan_conflict");

        var stale = await c.PostAsJsonAsync("/api/usage/plans/provider/deepseek/close-period",
            new { updatedAt = v0.AddMinutes(-1), modelUpdatedAt = modelV });
        stale.StatusCode.Should().Be(HttpStatusCode.Conflict);
        (await ErrorOf(stale)).Should().Be("plan_conflict");

        // Ни одно отвергнутое подтверждение не сдвинуло дату и не дописало строку:
        // у незакрытого плана истории нет — null (план из этой же записи) или пустой список
        var plan = FindPlan(await Snapshot(c), "deepseek");
        var closed = plan.GetProperty("closedPeriods");
        closed.ValueKind.Should().BeOneOf(JsonValueKind.Null, JsonValueKind.Array);
        if (closed.ValueKind == JsonValueKind.Array)
            closed.EnumerateArray().Should().BeEmpty();
        plan.GetProperty("nextPaymentDate").GetString().Should().Be(Today().ToString("yyyy-MM-dd"));

        // Актуальная версия — проходит: ровно одна строка и дата +1 период
        (await c.PostAsJsonAsync("/api/usage/plans/provider/deepseek/close-period",
                new { updatedAt = v0, modelUpdatedAt = modelV }))
            .StatusCode.Should().Be(HttpStatusCode.OK);
        plan = FindPlan(await Snapshot(c), "deepseek");
        plan.GetProperty("closedPeriods").EnumerateArray().Should().HaveCount(1);
        plan.GetProperty("nextPaymentDate").GetString()
            .Should().Be(Today().AddMonths(1).ToString("yyyy-MM-dd"), "дата сдвинута ровно на один период");
    }

    [Fact]
    public async Task ДваCloseОднойВерсией_РовноОдинДваСотка_ДатаПлюсОдинПериод_ОднаСтрока() {
        var cfg = new Dictionary<string, string?>();
        Paid(cfg, "deepseek");
        using var f = NewFactory(cfg);
        var c = Admin(f);
        var modelV = await ChooseModel(c, "deepseek", "subscription");
        (await c.PutAsJsonAsync("/api/usage/plans/provider/deepseek",
            PlanBody("money", Today(), limit: 100, amount: 20, modelUpdatedAt: modelV)))
            .EnsureSuccessStatusCode();
        var v = ParseUtc(FindPlan(await Snapshot(c), "deepseek").GetProperty("updatedAt").GetString()!);

        // Два подтверждения одного уведомления из разных вкладок — с одной версией
        // (вердикт F1 §3). Под замком стора второе читает уже сдвинутый state:
        // ровно один 200 и один 409, дата +1 период (не два), одна строка истории.
        var responses = await Task.WhenAll(
            c.PostAsJsonAsync("/api/usage/plans/provider/deepseek/close-period",
                new { updatedAt = v, modelUpdatedAt = modelV }),
            c.PostAsJsonAsync("/api/usage/plans/provider/deepseek/close-period",
                new { updatedAt = v, modelUpdatedAt = modelV }));

        responses.Count(r => r.StatusCode == HttpStatusCode.OK).Should().Be(1);
        var conflict = responses.Single(r => r.StatusCode == HttpStatusCode.Conflict);
        (await ErrorOf(conflict)).Should().Be("plan_conflict");

        var plan = FindPlan(await Snapshot(c), "deepseek");
        plan.GetProperty("closedPeriods").EnumerateArray().Should().HaveCount(1);
        plan.GetProperty("nextPaymentDate").GetString()
            .Should().Be(Today().AddMonths(1).ToString("yyyy-MM-dd"), "не на два периода");
    }

    // === Версия для DELETE (вердикт F1 §3): устаревшая — 409, план и история не тронуты ===

    [Fact]
    public async Task Delete_СоСтаройВерсией_409_ПланИИсторияНеТронуты_САктуальной_УдалёнСИсторией() {
        var cfg = new Dictionary<string, string?>();
        Paid(cfg, "deepseek");
        using var f = NewFactory(cfg);
        var c = Admin(f);
        var modelV = await ChooseModel(c, "deepseek", "subscription");
        (await c.PutAsJsonAsync("/api/usage/plans/provider/deepseek",
            PlanBody("money", Today(), limit: 100, amount: 20, modelUpdatedAt: modelV)))
            .EnsureSuccessStatusCode();
        var v0 = ParseUtc(FindPlan(await Snapshot(c), "deepseek").GetProperty("updatedAt").GetString()!);
        (await c.PostAsJsonAsync("/api/usage/plans/provider/deepseek/close-period",
                new { updatedAt = v0, modelUpdatedAt = modelV }))
            .StatusCode.Should().Be(HttpStatusCode.OK);
        var v1 = ParseUtc(FindPlan(await Snapshot(c), "deepseek").GetProperty("updatedAt").GetString()!);

        // Удаление с устаревшего экрана (v0 — версия до close) не должно сносить более
        // новый план вместе с его историей.
        var stale = await DeleteWithVersion(c, "/api/usage/plans/provider/deepseek", v0, modelV);
        stale.StatusCode.Should().Be(HttpStatusCode.Conflict);
        (await ErrorOf(stale)).Should().Be("plan_conflict");

        var plan = FindPlan(await Snapshot(c), "deepseek");
        plan.GetProperty("closedPeriods").EnumerateArray().Should().HaveCount(1, "отказ по версии не тронул план и его историю");
        plan.GetProperty("nextPaymentDate").GetString().Should().Be(Today().AddMonths(1).ToString("yyyy-MM-dd"));

        // Актуальная версия — удаляет (история уходит вместе с планом — макет)
        (await DeleteWithVersion(c, "/api/usage/plans/provider/deepseek", v1, modelV))
            .StatusCode.Should().Be(HttpStatusCode.OK);
        (await Snapshot(c)).GetProperty("plans").EnumerateArray().Should().BeEmpty();
    }

    // === PUT не теряет историю и не превращает расчётный остаток в ручной (вердикт F1 §2) ===

    [Fact]
    public async Task PutПослеCloseПериода_ИсторияЦела_ИПравкаСуммыПрошла() {
        var cfg = new Dictionary<string, string?>();
        Paid(cfg, "deepseek");
        using var f = NewFactory(cfg);
        var c = Admin(f);
        var modelV = await ChooseModel(c, "deepseek", "subscription");
        (await c.PutAsJsonAsync("/api/usage/plans/provider/deepseek",
            PlanBody("money", Today(), limit: 100, amount: 20, modelUpdatedAt: modelV)))
            .EnsureSuccessStatusCode();
        var v0 = ParseUtc(FindPlan(await Snapshot(c), "deepseek").GetProperty("updatedAt").GetString()!);
        (await c.PostAsJsonAsync("/api/usage/plans/provider/deepseek/close-period",
                new { updatedAt = v0, modelUpdatedAt = modelV }))
            .StatusCode.Should().Be(HttpStatusCode.OK);
        var afterClose = FindPlan(await Snapshot(c), "deepseek");
        var v1 = ParseUtc(afterClose.GetProperty("updatedAt").GetString()!);
        var nextDate = DateOnly.Parse(afterClose.GetProperty("nextPaymentDate").GetString()!, CultureInfo.InvariantCulture);

        // Правка суммы с актуальной версией и полями из свежего GET
        (await c.PutAsJsonAsync("/api/usage/plans/provider/deepseek",
            PlanBody("money", nextDate, limit: 100, amount: 25, currency: "USD", updatedAt: v1,
                modelUpdatedAt: modelV)))
            .StatusCode.Should().Be(HttpStatusCode.OK);

        var plan = FindPlan(await Snapshot(c), "deepseek");
        plan.GetProperty("amount").GetDouble().Should().Be(25.0);
        plan.GetProperty("closedPeriods").EnumerateArray().Should().HaveCount(1,
            "PUT раньше заменял запись целиком и история исчезала — теперь она сохраняется сервером");
    }

    [Fact]
    public async Task PutБезРучногоОстатка_ПрежнийРучнойСохранён_НеРасчётный() {
        // Сценарий вердикта F1 §2: лимит 100, ручной остаток 50. Правка только суммы
        // (поля остатка не заявлены) — ручной остаётся 50, а не расчётные 60.
        var cfg = new Dictionary<string, string?>();
        Paid(cfg, "deepseek");
        using var f = NewFactory(cfg);
        var c = Admin(f);
        var modelV = await ChooseModel(c, "deepseek", "subscription");
        (await c.PutAsJsonAsync("/api/usage/plans/provider/deepseek",
            PlanBody("money", Today(), limit: 100, remaining: 50, amount: 20, currency: "USD",
                modelUpdatedAt: modelV)))
            .EnsureSuccessStatusCode();
        var v0 = ParseUtc(FindPlan(await Snapshot(c), "deepseek").GetProperty("updatedAt").GetString()!);

        (await c.PutAsJsonAsync("/api/usage/plans/provider/deepseek",
            PlanBody("money", Today(), limit: 100, amount: 25, currency: "USD", updatedAt: v0,
                modelUpdatedAt: modelV)))
            .StatusCode.Should().Be(HttpStatusCode.OK);

        var plan = FindPlan(await Snapshot(c), "deepseek");
        plan.GetProperty("amount").GetDouble().Should().Be(25.0);
        plan.GetProperty("remaining").GetDouble().Should().Be(50.0,
            "несказанный ручной остаток сохраняется; расчётный Limit − spent не становится ручным");
        plan.GetProperty("remainingSource").GetString().Should().Be("manual");
    }

    // === scope=reminder: лёгкая ветка для глобальной полосы-напоминания (Б5) ===

    [Fact]
    public async Task ЛёгкаяВетка_НеАдмину_403() {
        using var f = NewFactory();
        (await Plain(f).GetAsync("/api/usage/plans?scope=reminder")).StatusCode
            .Should().Be(HttpStatusCode.Forbidden);
    }

    [Fact]
    public async Task ЛёгкаяВетка_БезПланов_ПустойDue_ИНепустыеМетки() {
        using var f = NewFactory();
        var r = await Reminder(Admin(f));

        r.GetProperty("due").EnumerateArray().Should().BeEmpty();
        r.GetProperty("totalDue").GetInt32().Should().Be(0);
        r.GetProperty("hasMore").GetBoolean().Should().BeFalse();

        // даже без планов полосе нужны даты: today — «yyyy-MM-dd» UTC,
        // asOf — полная ISO-UTC-метка (тот же формат, что в ответе Б4).
        var today = r.GetProperty("today").GetString();
        today.Should().NotBeNullOrWhiteSpace();
        Regex.IsMatch(today!, @"^\d{4}-\d{2}-\d{2}$").Should().BeTrue($"today: {today}");
        AssertIsoUtc(r.GetProperty("asOf").GetString(), "asOf");
    }

    [Fact]
    public async Task ЛёгкаяВетка_ФильтрИПорядок_РовноАвтопродлённыеДоЗавтра() {
        // Подписки — живыми ключами пула, провайдеры — с выбранной моделью: иначе строки
        // не состоялись бы (новый план платного провайдера без выбора не заводится) или
        // были бы «выбывшим ключом».
        var cfg = new Dictionary<string, string?>();
        Pool(cfg, "rem-tomorrow", "rem-today");
        Paid(cfg, "rem-overdue", "rem-no-auto", "rem-far");
        using var f = NewFactory(cfg);
        var c = Admin(f);
        var today = DateOnly.FromDateTime(DateTime.UtcNow);
        var mOverdue = await ChooseModel(c, "rem-overdue", "subscription");
        var mNoAuto = await ChooseModel(c, "rem-no-auto", "subscription");
        var mFar = await ChooseModel(c, "rem-far", "subscription");

        (await c.PutAsJsonAsync("/api/usage/plans/subscription/rem-tomorrow",
            PlanBody("quota", today.AddDays(1)))).EnsureSuccessStatusCode();
        (await c.PutAsJsonAsync("/api/usage/plans/subscription/rem-today",
            PlanBody("quota", today))).EnsureSuccessStatusCode();
        (await c.PutAsJsonAsync("/api/usage/plans/provider/rem-overdue",
            PlanBody("money", today.AddDays(-5), currency: "USD", modelUpdatedAt: mOverdue)))
            .EnsureSuccessStatusCode();
        // tomorrow but without auto-renew — the server doesn't pay it itself, the strip doesn't remind;
        // in three days — out of the window.
        (await c.PutAsJsonAsync("/api/usage/plans/provider/rem-no-auto",
            PlanBody("money", today.AddDays(1), autoRenew: false, modelUpdatedAt: mNoAuto)))
            .EnsureSuccessStatusCode();
        (await c.PutAsJsonAsync("/api/usage/plans/provider/rem-far",
            PlanBody("money", today.AddDays(3), modelUpdatedAt: mFar))).EnsureSuccessStatusCode();

        var r = await Reminder(c);
        var due = r.GetProperty("due").EnumerateArray().ToList();
        due.Should().HaveCount(3, "only auto-renew ones: rem-no-auto and rem-far are not included");
        r.GetProperty("totalDue").GetInt32().Should().Be(3);

        // order by nextPaymentDate, not by insertion order: overdue, today, tomorrow.
        due[0].GetProperty("key").GetString().Should().Be("rem-overdue");
        due[0].GetProperty("daysUntil").GetInt32().Should().Be(-5, "overdue — negative");
        due[1].GetProperty("key").GetString().Should().Be("rem-today");
        due[1].GetProperty("daysUntil").GetInt32().Should().Be(0, "today — zero");
        due[2].GetProperty("key").GetString().Should().Be("rem-tomorrow");
        due[2].GetProperty("daysUntil").GetInt32().Should().Be(1, "tomorrow — one");

        // the payment line needs the plan's fields; empty DisplayName — Key (the strip
        // doesn't come up with its own names).
        due[0].GetProperty("kind").GetString().Should().Be("provider");
        due[0].GetProperty("currency").GetString().Should().Be("USD");
        due[2].GetProperty("displayName").GetString().Should().Be("rem-tomorrow");
        due[2].GetProperty("period").GetString().Should().Be("month");
        due[2].GetProperty("autoRenew").GetBoolean().Should().BeTrue();
        due[2].GetProperty("nextPaymentDate").GetString()
            .Should().Be(today.AddDays(1).ToString("yyyy-MM-dd"));
        // версия плана в строке напоминания: подтверждение оплаты (close-period) идёт по ней,
        // без неё полоса подтверждала вслепую и сдвигала дату дважды (вердикт F1 §3)
        AssertIsoUtc(due[2].GetProperty("updatedAt").GetString(), "due[].updatedAt");
        // версия настройки — та же, что отдал бы полный срез в modelVersion: без неё
        // close-period строки при выбранной модели давал бы 409 (вердикт F2 §1).
        ParseUtc(due[0].GetProperty("modelVersion").GetString()!).Should().Be(mOverdue,
            "provider-строка несёт версию своей настройки");
        due[0].GetProperty("modelVersion").ValueKind.Should().NotBe(JsonValueKind.Null);
        // аккаунт Claude: настройки оплаты нет — версии нет, это не «забыли заполнить».
        due[2].GetProperty("modelVersion").ValueKind.Should().Be(JsonValueKind.Null,
            "у аккаунта пула версии настройки не существует");
    }

    [Fact]
    public async Task ЛёгкаяВетка_DaysUntil_ПоДнямАбсолютным_ГраницаМесяцаНеЛомает() {
        var cfg = new Dictionary<string, string?>();
        Paid(cfg, "rem-edge");
        using var f = NewFactory(cfg);
        var c = Admin(f);
        var today = DateOnly.FromDateTime(DateTime.UtcNow);
        // first day of next month: absolute daysUntil = (last day of month − today) + 1 —
        // only ≤1 at the end of the month. the "month's number" difference is always 1−day ≤1,
        // so this plan makes that calculation red: either an extra line or a negative daysUntil.
        var firstNextMonth = today.AddMonths(1).AddDays(1 - today.Day);
        var mEdge = await ChooseModel(c, "rem-edge", "subscription");
        (await c.PutAsJsonAsync("/api/usage/plans/provider/rem-edge",
            PlanBody("money", firstNextMonth, modelUpdatedAt: mEdge))).EnsureSuccessStatusCode();

        var due = (await Reminder(c)).GetProperty("due").EnumerateArray()
            .Where(x => x.GetProperty("key").GetString() == "rem-edge").ToList();
        var atMonthEnd = today.Day == DateTime.DaysInMonth(today.Year, today.Month);
        due.Should().HaveCount(atMonthEnd ? 1 : 0,
            "first day of next month is due only on the last day of the month");
        if (atMonthEnd) due[0].GetProperty("daysUntil").GetInt32().Should().Be(1);
    }

    [Fact]
    public async Task ЛёгкаяВетка_ДешевыйОтвет_БезТяжёлыхПолейБ4() {
        using var f = NewFactory();
        var c = Admin(f);
        (await c.PutAsJsonAsync("/api/usage/plans/subscription/claude",
            PlanBody("quota", DateOnly.FromDateTime(DateTime.UtcNow)))).EnsureSuccessStatusCode();

        var raw = await (await c.GetAsync("/api/usage/plans?scope=reminder")).Content.ReadAsStringAsync();
        foreach (var heavy in new[] { "windowForecast", "avgPct", "candidates", "balances" })
            raw.Should().NotContain(heavy, "the lightweight response is not a full B4 DTO");

        // the full branch on the same route — unchanged (the scope branch doesn't touch it).
        var full = await Snapshot(c);
        full.GetProperty("plans").EnumerateArray().Should().HaveCount(1);
        full.GetProperty("candidates").ValueKind.Should().NotBe(JsonValueKind.Null);
    }

    // === Волна 2: модель оплаты, состояние плана и версия настройки (шаг Б3) ===

    [Fact]
    public async Task PutРасходнойМоделиБезДатыИПериода_200_ЦиклаНет_ЗакрытьПериодНельзя() {
        var cfg = new Dictionary<string, string?>();
        Paid(cfg, "deepseek");
        using var f = NewFactory(cfg);
        var c = Admin(f);
        var modelV = await ChooseModel(c, "deepseek", "usage");

        // «По расходу»: ни даты оплаты, ни периода, ни суммы — только лимит с датой начала
        // отсчёта. Контроллер даты не требует: её отсутствие здесь — режим, а не ошибка формы.
        var start = DateOnly.FromDateTime(DateTime.UtcNow).AddDays(-3);
        (await c.PutAsJsonAsync("/api/usage/plans/provider/deepseek",
            PlanBody("money", null, period: null, limit: 100, limitStartDate: start, modelUpdatedAt: modelV)))
            .StatusCode.Should().Be(HttpStatusCode.OK);

        var plan = FindPlan(await Snapshot(c), "deepseek");
        plan.GetProperty("model").GetString().Should().Be("usage");
        plan.GetProperty("nextPaymentDate").ValueKind.Should().Be(JsonValueKind.Null, "цикла нет — даты нет");
        plan.GetProperty("period").ValueKind.Should().Be(JsonValueKind.Null);
        // Лимит режима расхода наружу — своим полем: запрос одного поля не различает режимы,
        // их различает сервер (вердикт F2 §2).
        plan.GetProperty("usageLimit").GetDouble().Should().Be(100);
        plan.GetProperty("limit").ValueKind.Should().Be(JsonValueKind.Null, "лимита за периода здесь нет");
        plan.GetProperty("requiresConfirmation").GetBoolean().Should().BeFalse(
            "полный режим расхода: явного шага админа не требуется");

        // Единица вне матрицы выбранной модели — отказ с машинным кодом резолвера: API матрицу
        // Б2 не дублирует и сам её не чинит. Отвергнутая правка не оставила второй записи.
        var tokens = await c.PutAsJsonAsync("/api/usage/plans/provider/deepseek",
            PlanBody("tokens", null, modelUpdatedAt: modelV));
        tokens.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await ErrorOf(tokens)).Should().Be("billing_unit_not_allowed");

        // Закрыть нечего: действующего датированного цикла нет — 409 без сдвига и без строки.
        var v = ParseUtc(plan.GetProperty("updatedAt").GetString()!);
        var close = await c.PostAsJsonAsync("/api/usage/plans/provider/deepseek/close-period",
            new { updatedAt = v, modelUpdatedAt = modelV });
        close.StatusCode.Should().Be(HttpStatusCode.Conflict);
        (await ErrorOf(close)).Should().Be("plan_close_not_allowed");

        // И строки в полосу-напоминание расходный план не даёт, хоть у него и остался лимит.
        (await Reminder(c)).GetProperty("due").EnumerateArray().Should().BeEmpty();
    }

    [Fact]
    public async Task ПравкаРасходнойМоделиБезВалютыИАвтопродления_УсловияПодпискиСохраняются() {
        // M1 вердикта ревью Б2/Б3 (сторона контроллера): форма расхода не несёт валюты и
        // автопродления — контроллер раньше обнулял первую (пустая строка → null) и молча
        // включал второе (отсутствующее → true), а слияние стора к тому же затирало лимит.
        // Сценарий админа: план «подписки» (20 USD, лимит 100, «не продлевается») правят
        // моделью «по расходу» — условия остаются, как их записывали.
        var cfg = new Dictionary<string, string?>();
        Paid(cfg, "glm");
        using var f = NewFactory(cfg);
        var c = Admin(f);
        var subV = await ChooseModel(c, "glm", "subscription");

        (await c.PutAsJsonAsync("/api/usage/plans/provider/glm",
            PlanBody("money", DateOnly.FromDateTime(DateTime.UtcNow).AddDays(12), limit: 100,
                amount: 20, currency: "USD", autoRenew: false, modelUpdatedAt: subV)))
            .StatusCode.Should().Be(HttpStatusCode.OK);
        var plan = FindPlan(await Snapshot(c), "glm");
        plan.GetProperty("currency").GetString().Should().Be("USD");
        plan.GetProperty("autoRenew").GetBoolean().Should().BeFalse();
        var payDate = plan.GetProperty("nextPaymentDate").GetString();
        // Версия плана для правки: смена настройки ничего в план не пишет — она жива.
        var planV = ParseUtc(plan.GetProperty("updatedAt").GetString()!);

        // Модель меняет настройка (не правка плана): правка существующей записи — по её
        // версии. Затем правка идёт формой расхода: ни валюты, ни суммы, ни даты с периодом,
        // ни автопродления — только лимит с датой начала.
        var switchModel = await c.PutAsJsonAsync("/api/usage/provider-billing/glm",
            new { model = "usage", updatedAt = subV });
        switchModel.StatusCode.Should().Be(HttpStatusCode.OK, "смена существующей настройки — по её версии");
        var usageV = ModelVersionOf(await switchModel.Content.ReadFromJsonAsync<JsonElement>(), "glm")!.Value;
        var start = DateOnly.FromDateTime(DateTime.UtcNow).AddDays(-3);
        (await c.PutAsJsonAsync("/api/usage/plans/provider/glm",
            PlanBody("money", null, period: null, limitStartDate: start,
                updatedAt: planV, modelUpdatedAt: usageV)))
            .StatusCode.Should().Be(HttpStatusCode.OK, "отсутствующих полей формы — не отказ");

        var after = FindPlan(await Snapshot(c), "glm");
        after.GetProperty("currency").GetString().Should().Be("USD", "валюту правка расхода не обнуляет");
        after.GetProperty("autoRenew").GetBoolean().Should().BeFalse("автопродление молча не включается");
        after.GetProperty("limit").GetDouble().Should().Be(100, "лимит неактивного режима не затёрт");
        after.GetProperty("amount").GetDouble().Should().Be(20);
        after.GetProperty("nextPaymentDate").GetString().Should().Be(payDate, "сохранённую дату не двигают");
        after.GetProperty("limitStartDate").GetString().Should().Be(start.ToString("yyyy-MM-dd"),
            "поля активного режима применены");
    }

    [Fact]
    public async Task ПравкаАккаунтаБезПоляАвтопродления_ПрежнееРешениеНеВключаетсяМолча() {
        // Вторая сторона M1: контроллер раньше подставлял дефолт там, где поля не было
        // (`AutoRenew = req.AutoRenew ?? true`) — правка без поля молча включала
        // автопродление. У плана аккаунта Claude режима оплаты нет, и режимная защита
        // стора здесь не работает: тест краснеет на возврате `?? true` в контроллере.
        var cfg = new Dictionary<string, string?>();
        Pool(cfg, "acc-x");
        using var f = NewFactory(cfg);
        var c = Admin(f);

        (await c.PutAsJsonAsync("/api/usage/plans/subscription/acc-x",
            PlanBody("quota", DateOnly.FromDateTime(DateTime.UtcNow).AddDays(10), limit: 100, autoRenew: false)))
            .StatusCode.Should().Be(HttpStatusCode.OK);
        var plan = FindPlan(await Snapshot(c), "acc-x");
        plan.GetProperty("autoRenew").GetBoolean().Should().BeFalse();

        // Правка даты без поля автопродления: «не заявляли», а не «включить».
        var v = ParseUtc(plan.GetProperty("updatedAt").GetString()!);
        (await c.PutAsJsonAsync("/api/usage/plans/subscription/acc-x",
            PlanBody("quota", DateOnly.FromDateTime(DateTime.UtcNow).AddDays(20), limit: 100, updatedAt: v)))
            .StatusCode.Should().Be(HttpStatusCode.OK);

        FindPlan(await Snapshot(c), "acc-x").GetProperty("autoRenew").GetBoolean()
            .Should().BeFalse("решение «не продлевается» правкой без поля не переворачивается");
    }

    [Fact]
    public async Task НеполныйНаборПодписки_ПланСПричиной_ЗакрытьПериод_409БезЗаписи() {
        var cfg = new Dictionary<string, string?>();
        Paid(cfg, "glm");
        using var f = NewFactory(cfg);
        var c = Admin(f);
        var modelV = await ChooseModel(c, "glm", "subscription");

        // Дата и период — пара оплаченного цикла. Без неё план «по подписке» пишется и остаётся
        // состоянием «требует настройки»: не 400 на входе и не выдуманная сервером дата.
        (await c.PutAsJsonAsync("/api/usage/plans/provider/glm",
            PlanBody("money", null, period: null, limit: 100, amount: 20, currency: "USD",
                modelUpdatedAt: modelV)))
            .StatusCode.Should().Be(HttpStatusCode.OK);

        var plan = FindPlan(await Snapshot(c), "glm");
        plan.GetProperty("requiresConfirmation").GetBoolean().Should().BeTrue();
        plan.GetProperty("reason").GetString().Should().Be("billing_cycle_incomplete");
        plan.GetProperty("verdict").ValueKind.Should().Be(JsonValueKind.Null, "активной проекции нет");

        var v = ParseUtc(plan.GetProperty("updatedAt").GetString()!);
        var close = await c.PostAsJsonAsync("/api/usage/plans/provider/glm/close-period",
            new { updatedAt = v, modelUpdatedAt = modelV });
        close.StatusCode.Should().Be(HttpStatusCode.Conflict);
        (await ErrorOf(close)).Should().Be("plan_close_not_allowed");

        // Ни списания, ни сдвига: план и его пустая история не тронуты.
        plan = FindPlan(await Snapshot(c), "glm");
        plan.GetProperty("nextPaymentDate").ValueKind.Should().Be(JsonValueKind.Null);
        var closed = plan.GetProperty("closedPeriods");
        if (closed.ValueKind == JsonValueKind.Array)
            closed.EnumerateArray().Should().BeEmpty();
    }

    [Fact]
    public async Task StaleBillingVersion_PlanWritesConflict() {
        var cfg = new Dictionary<string, string?>();
        Paid(cfg, "deepseek");
        using var f = NewFactory(cfg);
        var c = Admin(f);
        var m0 = await ChooseModel(c, "deepseek", "subscription");
        (await c.PutAsJsonAsync("/api/usage/plans/provider/deepseek",
            PlanBody("money", Today(), limit: 100, amount: 20, currency: "USD", modelUpdatedAt: m0)))
            .StatusCode.Should().Be(HttpStatusCode.OK);
        var v = ParseUtc(FindPlan(await Snapshot(c), "deepseek").GetProperty("updatedAt").GetString()!);

        // Смена записи настройки поднимает её версию; та же модель, что была, — тоже правка.
        var r = await c.PutAsJsonAsync("/api/usage/provider-billing/deepseek",
            new { model = "subscription", updatedAt = m0 });
        r.StatusCode.Should().Be(HttpStatusCode.OK);
        var m1 = ModelVersionOf(await r.Content.ReadFromJsonAsync<JsonElement>(), "deepseek")!.Value;
        m1.Should().NotBe(m0, "запись настройки имеет свою версию");

        async Task<string> Refused(Func<Task<HttpResponseMessage>> send, string because) {
            var resp = await send();
            resp.StatusCode.Should().Be(HttpStatusCode.Conflict, because);
            return await ErrorOf(resp);
        }

        var beforeDate = FindPlan(await Snapshot(c), "deepseek").GetProperty("nextPaymentDate").GetString();

        // Форма, оставшаяся с прежней версией настройки, — 409 без записи на всех трёх
        // маршрутах: контекст, с которым читался экран, потерян, а не «случайно совпало».
        (await Refused(() => c.PutAsJsonAsync("/api/usage/plans/provider/deepseek",
            PlanBody("money", Today(20), limit: 100, amount: 25, currency: "USD", updatedAt: v,
                modelUpdatedAt: m0)), "PUT с устаревшей версией настройки"))
            .Should().Be("billing_conflict");
        (await Refused(() => DeleteWithVersion(c, "/api/usage/plans/provider/deepseek", v, m0),
            "DELETE с устаревшей версией настройки")).Should().Be("billing_conflict");
        (await Refused(() => c.PostAsJsonAsync("/api/usage/plans/provider/deepseek/close-period",
            new { updatedAt = v, modelUpdatedAt = m0 }), "close-period с устаревшей версией настройки"))
            .Should().Be("billing_conflict");

        var after = FindPlan(await Snapshot(c), "deepseek");
        ParseUtc(after.GetProperty("updatedAt").GetString()!).Should().Be(v, "отказ по версии не поднял версию плана");
        after.GetProperty("amount").GetDouble().Should().Be(20.0, "отказ по версии ничего не записал");
        after.GetProperty("nextPaymentDate").GetString().Should().Be(beforeDate, "дата не сдвинута");
        var closed = after.GetProperty("closedPeriods");
        if (closed.ValueKind == JsonValueKind.Array)
            closed.EnumerateArray().Should().BeEmpty();

        // Актуальная версия — проходит: отказ был именно по версии, а не по состоянию плана.
        (await c.PostAsJsonAsync("/api/usage/plans/provider/deepseek/close-period",
            new { updatedAt = v, modelUpdatedAt = m1 }))
            .StatusCode.Should().Be(HttpStatusCode.OK);
    }

    [Fact]
    public async Task ОбеВерсииЛёгкогоСреза_CloseИзПолосы_ИУдалениеРедактора_Без409() {
        var cfg = new Dictionary<string, string?>();
        Paid(cfg, "strip-close");
        using var f = NewFactory(cfg);
        var c = Admin(f);
        var today = DateOnly.FromDateTime(DateTime.UtcNow);
        var modelV = await ChooseModel(c, "strip-close", "subscription");
        (await c.PutAsJsonAsync("/api/usage/plans/provider/strip-close",
            PlanBody("money", today, limit: 100, amount: 20, currency: "USD", modelUpdatedAt: modelV)))
            .EnsureSuccessStatusCode();

        // Действие полосы — только лёгкий срез: полоса полный DTO не читает и другой версии
        // взять не может. Строка «сегодня» в неё попадает (daysUntil = 0).
        var row = (await Reminder(c)).GetProperty("due").EnumerateArray()
            .First(x => x.GetProperty("key").GetString() == "strip-close");
        var planV = ParseUtc(row.GetProperty("updatedAt").GetString()!);
        var rowModelV = ParseUtc(row.GetProperty("modelVersion").GetString()!);
        rowModelV.Should().Be(modelV, "версия в строке полосы — та же, что в полном срезе");

        // Подтверждение оплаты из версии строки: 200, дата сдвинута на период, закрытая
        // строка есть. С одной updatedAt (как было в контракте до правки) здесь был бы
        // 409 billing_conflict (вердикт F2 §1).
        var close = await c.PostAsJsonAsync("/api/usage/plans/provider/strip-close/close-period",
            new { updatedAt = planV, modelUpdatedAt = rowModelV });
        close.StatusCode.Should().Be(HttpStatusCode.OK, "close-period из версий лёгкого среза");
        var after = FindPlan(await close.Content.ReadFromJsonAsync<JsonElement>(), "strip-close");
        after.GetProperty("nextPaymentDate").GetString()
            .Should().Be(today.AddMonths(1).ToString("yyyy-MM-dd"), "сдвиг даты на период и есть действие");
        after.GetProperty("closedPeriods").EnumerateArray().Should().HaveCount(1);

        // Редактор читает полный срез: удаление по его двум версиям — 200, план и его
        // история закрытых периодов gone.
        var full = FindPlan(await Snapshot(c), "strip-close");
        full.GetProperty("modelVersion").ValueKind.Should().NotBe(JsonValueKind.Null,
            "полный DTO версию уже отдавал — сверяем её с версией строки");
        ParseUtc(full.GetProperty("modelVersion").GetString()!).Should().Be(modelV);
        var del = await DeleteWithVersion(c, "/api/usage/plans/provider/strip-close",
            ParseUtc(full.GetProperty("updatedAt").GetString()!), ParseUtc(full.GetProperty("modelVersion").GetString()!));
        del.StatusCode.Should().Be(HttpStatusCode.OK, "удаление из версий полного среза");
        (await Snapshot(c)).GetProperty("plans").EnumerateArray()
            .Should().NotContain(p => p.GetProperty("key").GetString() == "strip-close");
    }

    [Fact]
    public async Task ЛёгкаяВетка_ФильтрСостояния_ТолькоДатированныйЦиклПодтверждённогоСостояния() {
        var d = DateOnly.FromDateTime(DateTime.UtcNow).AddDays(1).ToString("yyyy-MM-dd");
        var cfg = new Dictionary<string, string?>();
        // Все шесть планов — «завтра» и с автопродлением: разделяет их только состояние.
        Paid(cfg, "p-old", "p-sub", "p-usage", "p-unit");
        Pool(cfg, "sub-live");
        using var f = NewFactory(cfg);
        // Записи, которых PUT не пропустил бы: выбывший ключ и единица вне матрицы выбранной
        // модели. Чтение состояния проверяется на них, а не только запись.
        SeedPlans(f, $$"""
            [
              {"kind":"provider","key":"p-old","unit":"money","period":"month","nextPaymentDate":"{{d}}","amount":10,"currency":"USD"},
              {"kind":"provider","key":"p-sub","unit":"money","period":"month","nextPaymentDate":"{{d}}","amount":10,"currency":"USD"},
              {"kind":"provider","key":"p-usage","unit":"money","period":"month","nextPaymentDate":"{{d}}","amount":10,"currency":"USD"},
              {"kind":"provider","key":"p-unit","unit":"tokens","period":"month","nextPaymentDate":"{{d}}","amount":1},
              {"kind":"provider","key":"p-gone","unit":"money","period":"month","nextPaymentDate":"{{d}}","amount":10,"currency":"USD"},
              {"kind":"subscription","key":"sub-live","unit":"quota","period":"month","nextPaymentDate":"{{d}}","amount":0}
            ]
            """);
        var c = Admin(f);
        await ChooseModel(c, "p-sub", "subscription");
        await ChooseModel(c, "p-usage", "usage");
        await ChooseModel(c, "p-unit", "usage");

        // Порядок — прежний: дата, имя, ключ; здесь он и есть порядок ключей.
        var due = (await Reminder(c)).GetProperty("due").EnumerateArray()
            .Select(x => x.GetProperty("key").GetString()!).ToList();
        due.Should().Equal("p-old", "p-sub", "sub-live");

        // Причина отказа строки — в полном срезе тем же машинным кодом, что читает фронт.
        var plans = (await Snapshot(c)).GetProperty("plans").EnumerateArray()
            .ToDictionary(p => p.GetProperty("key").GetString()!, p => p);
        // Прежний план без модели — режим совместимости: причина есть, но явного шага она не
        // требует, и строка остаётся.
        plans["p-old"].GetProperty("reason").GetString().Should().Be("billing_model_not_selected");
        plans["p-old"].GetProperty("requiresConfirmation").GetBoolean().Should().BeFalse();
        plans["p-usage"].GetProperty("model").GetString().Should().Be("usage",
            "остаток прежней даты при режиме расхода циклом не считается");
        plans["p-unit"].GetProperty("reason").GetString().Should().Be("billing_unit_not_allowed");
        plans["p-gone"].GetProperty("reason").GetString().Should().Be("billing_key_gone");
    }

    [Fact]
    public async Task ЛёгкаяВетка_НеЗовётБалансРасходИПрогноз() {
        var balance = new CountingBalance();
        var spend = new CountingSpend();
        var cfg = new Dictionary<string, string?>();
        Paid(cfg, "p-money", "p-legacy");
        cfg["LlmProviders:p-money:ApiKey"] = "k";
        cfg["LlmProviders:p-money:AnthropicBaseUrl"] = "http://127.0.0.1:1";
        cfg["LlmProviders:p-money:ApiBaseUrl"] = "http://127.0.0.1:1";
        cfg["LlmProviders:p-legacy:ApiKey"] = "k";
        cfg["LlmProviders:p-legacy:AnthropicBaseUrl"] = "http://127.0.0.1:1";
        using var f = NewFactory(cfg);
        f.ExtraServices = services => {
            services.RemoveAll<IProviderBalanceService>();
            services.AddSingleton<IProviderBalanceService>(balance);
            services.RemoveAll<ISpendProviderReader>();
            services.AddSingleton<ISpendProviderReader>(spend);
        };
        var c = Admin(f);
        var today = DateOnly.FromDateTime(DateTime.UtcNow);
        var modelV = await ChooseModel(c, "p-money", "subscription");
        // Второй план — без выбранной модели: таким его мог оставить только файл прежнего
        // поколения (новый план без выбора не пишется). Это режим совместимости волны 1, где
        // кошелёк остаётся источником остатка: на нём и проверяется, что тяжёлые швы полного
        // среза живы — при явной модели «по подписке» кошелёк не зовётся вовсе (F2 §3).
        SeedPlans(f, $$"""
            [
              {"kind":"provider","key":"p-legacy","unit":"money","period":"month",
               "nextPaymentDate":"{{today.ToString("yyyy-MM-dd")}}","amount":10,"currency":"USD","limit":100}
            ]
            """);
        (await c.PutAsJsonAsync("/api/usage/plans/provider/p-money",
            PlanBody("money", today, limit: 100, amount: 20,
                currency: "USD", modelUpdatedAt: modelV)))
            .EnsureSuccessStatusCode();

        // Запись отвечает полным срезом — её вызовы к счётчику не относятся: обнуляем перед
        // лёгким запросом и меряем только его.
        balance.Reset();
        spend.Reset();

        var due = (await Reminder(c)).GetProperty("due").EnumerateArray()
            .Select(x => x.GetProperty("key").GetString()!).ToList();
        due.Should().Contain("p-money",
            "сам план в полосу попадает — отказ другой: ни баланса, ни расхода, ни прогноза");
        balance.Calls.Should().Be(0, "лёгкий срез не пробует баланс");
        spend.Calls.Should().Be(0, "лёгкий срез не агрегирует расход и не считает прогноз");

        // Тот же полный срез — тяжёлые швы зовутся: нули выше не от того, что подмены не
        // получилось. Кошелёк зовёт план без выбранной модели, расход — оба.
        (await Snapshot(c)).GetProperty("plans").EnumerateArray().Should().HaveCount(2);
        balance.Calls.Should().BeGreaterThan(0);
        spend.Calls.Should().BeGreaterThan(0);
    }

    // === Фиксатор фичи «Оплата по аккаунту» (эпик 0aa4777c, Ш0): %23 в сегменте URL ===
    // Ключ аккаунта «glm#2» в URL едет как glm%232 ('#' — фрагмент, без кодирования не доедет).
    // Маршрут api/usage/plans/{kind}/{key} обязан декодировать сегмент и довести ключ
    // до стора ЦЕЛИКОМ: «glm#2» — отдельная запись, не «glm» с обрезом.

    [Fact]
    public async Task Delete_ProviderHash2_МаршрутДошёлДоКлючаGlm2_ПланУдалёнОсновнойНеТронут() {
        var cfg = new Dictionary<string, string?>();
        Paid(cfg, "glm");
        // Сценарий фичи: glm#2 — аккаунт провайдера glm (Accounts в конфиге), а не отдельный провайдер.
        cfg["LlmProviders:glm:Accounts:0:Id"] = "2";
        cfg["LlmProviders:glm:Accounts:0:ApiKey"] = "sk-2";
        using var f = NewFactory(cfg);
        SeedPlans(f, $$"""
            [
              {"kind":"provider","key":"glm","unit":"money","period":"month","nextPaymentDate":"2026-12-15","amount":10,"currency":"USD","updatedAt":"2026-12-01T12:00:00Z"},
              {"kind":"provider","key":"glm#2","unit":"money","period":"month","nextPaymentDate":"2026-12-20","amount":20,"currency":"USD","updatedAt":"2026-12-02T12:00:00Z"}
            ]
            """);
        var c = Admin(f);

        // Версия — из того же GET, что читает редактор: фиксация не зашивает метку вручную.
        var v2 = ParseUtc(FindPlan(await Snapshot(c), "glm#2").GetProperty("updatedAt").GetString()!);

        var r = await DeleteWithVersion(c, "/api/usage/plans/provider/glm%232", v2);
        r.StatusCode.Should().Be(HttpStatusCode.OK, "%23 декодирован в '#', маршрут дошёл до ключа glm#2");

        var snap = await Snapshot(c);
        snap.GetProperty("plans").EnumerateArray()
            .Should().NotContain(p => p.GetProperty("key").GetString() == "glm#2",
                "план аккаунта удалён своим ключом");
        FindPlan(snap, "glm").GetProperty("hasPlan").GetBoolean().Should().BeTrue(
            "план основного аккаунта не тронут удалением аккаунта");
    }

    [Fact]
    public async Task ClosePeriod_ProviderHash2_МаршрутДошёлДоКлючаGlm2_ОтказНеМаршрутный() {
        var cfg = new Dictionary<string, string?>();
        Paid(cfg, "glm");
        cfg["LlmProviders:glm:Accounts:0:Id"] = "2";
        cfg["LlmProviders:glm:Accounts:0:ApiKey"] = "sk-2";
        using var f = NewFactory(cfg);
        SeedPlans(f, $$"""
            [{"kind":"provider","key":"glm#2","unit":"money","period":"month","nextPaymentDate":"2026-12-15","amount":10,"currency":"USD","updatedAt":"2026-12-02T12:00:00Z"}]
            """);
        var c = Admin(f);
        var v = ParseUtc(FindPlan(await Snapshot(c), "glm#2").GetProperty("updatedAt").GetString()!);

        // Устаревшая версия. Маршрут обязан дойти до ключа glm#2: ответ — 409 (план найден,
        // контекст устарел), а не 404 (ключ не доехал / план не найден) и не 405. С Ш1
        // резолвер знает ключ аккаунта (FindPlanAccount), план проходит гейт CanClosePeriod
        // (датированный цикл, модель не выбран — прежний режим), и отказ приходит уже от
        // сверки версии в сторе: plan_conflict. Тест по-прежнему доказывает: маршрут дошёл
        // до ключа аккаунта (409, не 404/405), а сверка версии — по СВОЕМУ ключу glm#2.
        var r = await c.PostAsJsonAsync("/api/usage/plans/provider/glm%232/close-period",
            new { updatedAt = v.AddMinutes(-1) });
        r.StatusCode.Should().Be(HttpStatusCode.Conflict,
            "маршрут дошёл до ключа glm#2: это состояние плана, а не ошибка маршрута");
        (await ErrorOf(r)).Should().Be("plan_conflict");

        // План не тронут: отказ не сдвинул дату и не дописал строку.
        FindPlan(await Snapshot(c), "glm#2").GetProperty("nextPaymentDate").GetString()
            .Should().Be("2026-12-15");
    }

    // === Шаг Б1: JSON-контракт allowedUnits / signal / periodElapsedPct ===
    // Поля только добавляются: существующие (verdict, etaDate, remainingSource…) не
    // переименованы и не сменили тип — проверяется на том же живом HTTP-JSON.

    [Fact]
    public async Task JsonContract_AllowedUnitsSignalPeriodElapsedPct() {
        var cfg = new Dictionary<string, string?>();
        Paid(cfg, "deepseek");
        Pool(cfg, "sub-1");
        using var f = NewFactory(cfg);
        var c = Admin(f);
        var modelV = await ChooseModel(c, "deepseek", "subscription");
        (await c.PutAsJsonAsync("/api/usage/plans/provider/deepseek",
            PlanBody("money", Today(12), limit: 100, modelUpdatedAt: modelV)))
            .EnsureSuccessStatusCode();
        (await c.PutAsJsonAsync("/api/usage/plans/subscription/sub-1",
            PlanBody("quota", Today(12)))).EnsureSuccessStatusCode();

        var snapshot = await Snapshot(c);
        var deepseek = FindPlan(snapshot, "deepseek");
        var sub = FindPlan(snapshot, "sub-1");

        // allowedUnits — массив строк, та же матрица резолвера (подписка → только quota).
        deepseek.GetProperty("allowedUnits").EnumerateArray().Select(u => u.GetString())
            .Should().Equal("money", "tokens", "requests");
        sub.GetProperty("allowedUnits").EnumerateArray().Select(u => u.GetString())
            .Should().Equal("quota");

        // periodElapsedPct — число 0..100 у датированного цикла (оплата через 12 дней).
        var pct = deepseek.GetProperty("periodElapsedPct").GetDouble();
        pct.Should().BeInRange(0.0, 100.0);

        // signal — объект {tone, code} или null. Квота без снимков — info/no_snapshot;
        // у денежного плана без признаков срочности сигнала нет.
        var subSignal = sub.GetProperty("signal");
        subSignal.ValueKind.Should().Be(JsonValueKind.Object);
        subSignal.GetProperty("tone").GetString().Should().Be("info");
        subSignal.GetProperty("code").GetString().Should().Be("no_snapshot");
        deepseek.GetProperty("signal").ValueKind.Should().Be(JsonValueKind.Null,
            "платёж через 12 дней, прогноза нет — сигнала нет");
    }

    // === Шаг Ш2 эпика 0aa4777c: план и напоминание по аккаунту ===

    // Провайдер glm с основным ключом и объявленным аккаунтом «glm#2».
    private static Dictionary<string, string?> TwoAccounts() {
        var cfg = new Dictionary<string, string?>();
        Paid(cfg, "glm");
        cfg["LlmProviders:glm:ApiKey"] = "k";
        cfg["LlmProviders:glm:AnthropicBaseUrl"] = "http://127.0.0.1:1";
        cfg["LlmProviders:glm:Accounts:0:Id"] = "2";
        cfg["LlmProviders:glm:Accounts:0:ApiKey"] = "sk-2";
        return cfg;
    }

    [Fact]
    public async Task Put_ProviderHash2_МодельАккаунтаВыбрана_200_ПланОсновногоНеТронут() {
        using var f = NewFactory(TwoAccounts());
        SeedPlans(f, """
            [{"kind":"provider","key":"glm","unit":"money","period":"month","nextPaymentDate":"2026-12-15","amount":10,"currency":"USD","updatedAt":"2026-12-01T12:00:00Z"}]
            """);
        var c = Admin(f);
        var v2 = await ChooseModelAt(c, "glm%232", "glm#2", "subscription");
        var before = FindPlan(await Snapshot(c), "glm");

        var r = await c.PutAsJsonAsync("/api/usage/plans/provider/glm%232",
            PlanBody("money", Today(12), amount: 20, modelUpdatedAt: v2));
        r.StatusCode.Should().Be(HttpStatusCode.OK, "%23 декодирован, ключ аккаунта дошёл до стора");

        var after = FindPlan(await Snapshot(c), "glm");
        after.GetProperty("updatedAt").GetString()
            .Should().Be(before.GetProperty("updatedAt").GetString(), "план glm не изменился");
        after.GetProperty("nextPaymentDate").GetString()
            .Should().Be(before.GetProperty("nextPaymentDate").GetString(), "дата оплаты glm не тронута");
        FindPlan(await Snapshot(c), "glm#2").GetProperty("hasPlan").GetBoolean().Should().BeTrue();
    }

    [Fact]
    public async Task Put_ProviderHash9_АккаунтаНет_404BillingUnknownKey() {
        using var f = NewFactory(TwoAccounts());
        var c = Admin(f);
        var vMain = await ChooseModel(c, "glm", "subscription");

        var r = await c.PutAsJsonAsync("/api/usage/plans/provider/glm%239",
            PlanBody("money", Today(12), modelUpdatedAt: vMain));

        r.StatusCode.Should().Be(HttpStatusCode.NotFound, "«glm#9» — не аккаунт провайдера");
        (await ErrorOf(r)).Should().Be("billing_unknown_key");
    }

    [Fact]
    public async Task Put_ProviderGlm_УстаревшаяВерсияНастройки_409_ПланGlm2НеТронут() {
        using var f = NewFactory(TwoAccounts());
        SeedPlans(f, """
            [
              {"kind":"provider","key":"glm","unit":"money","period":"month","nextPaymentDate":"2026-12-15","amount":10,"currency":"USD","updatedAt":"2026-12-01T12:00:00Z"},
              {"kind":"provider","key":"glm#2","unit":"money","period":"month","nextPaymentDate":"2026-12-20","amount":20,"currency":"USD","updatedAt":"2026-12-02T12:00:00Z"}
            ]
            """);
        var c = Admin(f);
        var vMain = await ChooseModel(c, "glm", "subscription");
        await ChooseModelAt(c, "glm%232", "glm#2", "subscription");
        var before = FindPlan(await Snapshot(c), "glm#2");

        var r = await c.PutAsJsonAsync("/api/usage/plans/provider/glm",
            PlanBody("money", Today(12), updatedAt: ParseUtc("2026-12-01T12:00:00Z"),
                modelUpdatedAt: vMain.AddMinutes(-1)));

        r.StatusCode.Should().Be(HttpStatusCode.Conflict, "версия настройки glm устарела");
        (await ErrorOf(r)).Should().Be("billing_conflict");
        var after = FindPlan(await Snapshot(c), "glm#2");
        after.GetProperty("updatedAt").GetString()
            .Should().Be(before.GetProperty("updatedAt").GetString(), "план glm#2 не тронут");
        after.GetProperty("nextPaymentDate").GetString().Should().Be("2026-12-20");
    }

    [Fact]
    public async Task Reminder_ДваАккаунтаОдногоПровайдера_ДвеСтрокиСРазнымиAccountLabel() {
        var today = DateOnly.FromDateTime(DateTime.UtcNow);
        using var f = NewFactory(TwoAccounts());
        SeedPlans(f, $$"""
            [
              {"kind":"provider","key":"glm","unit":"money","period":"month","nextPaymentDate":"{{today:yyyy-MM-dd}}","amount":10,"currency":"USD","updatedAt":"2026-12-01T12:00:00Z"},
              {"kind":"provider","key":"glm#2","unit":"money","period":"month","nextPaymentDate":"{{today:yyyy-MM-dd}}","amount":20,"currency":"USD","updatedAt":"2026-12-02T12:00:00Z"}
            ]
            """);
        var c = Admin(f);

        var due = (await Reminder(c)).GetProperty("due").EnumerateArray().ToList();

        due.Should().HaveCount(2, "оба аккаунта платят сегодня");
        due.Select(d => d.GetProperty("key").GetString())
            .Should().BeEquivalentTo(["glm", "glm#2"]);
        foreach (var row in due) {
            row.GetProperty("providerKey").GetString().Should().Be("glm");
            row.GetProperty("accountLabel").GetString().Should().NotBeNullOrWhiteSpace();
        }
        due.Select(d => d.GetProperty("accountLabel").GetString()).Distinct()
            .Should().HaveCount(2, "подписи аккаунтов разные");
    }

    [Fact]
    public async Task Снимок_ПланGlm_ПрежниеПоляКакиБыли_ПлюсАккаунт() {
        using var f = NewFactory(TwoAccounts());
        SeedPlans(f, """
            [{"kind":"provider","key":"glm","displayName":"Мой glm","unit":"money","period":"month","nextPaymentDate":"2026-12-15","amount":10,"currency":"USD","updatedAt":"2026-12-01T12:00:00Z"}]
            """);
        var c = Admin(f);
        var v = await ChooseModel(c, "glm", "subscription");

        var plan = FindPlan(await Snapshot(c), "glm");

        // Контракт аддитивен: прежние поля с теми же значениями.
        plan.GetProperty("key").GetString().Should().Be("glm");
        plan.GetProperty("displayName").GetString().Should().Be("Мой glm", "имя записано админом");
        plan.GetProperty("nextPaymentDate").GetString().Should().Be("2026-12-15");
        plan.GetProperty("model").GetString().Should().Be("subscription");
        ParseUtc(plan.GetProperty("modelVersion").GetString()!).Should().Be(v);
        // Новые поля — провайдер и подпись аккаунта.
        plan.GetProperty("providerKey").GetString().Should().Be("glm");
        plan.GetProperty("accountLabel").GetString().Should().Be("П glm");
    }
}
