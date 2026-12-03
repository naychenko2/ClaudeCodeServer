using System.Globalization;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.RegularExpressions;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Spend;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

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

    private static object PlanBody(string unit, DateOnly payDate, string period = "month",
        double? limit = null, double? remaining = null, double? amount = null,
        string? currency = null, DateTime? updatedAt = null, bool? autoRenew = null) =>
        new { unit, period, nextPaymentDate = payDate, limit, remaining, amount, currency, updatedAt, autoRenew };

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

        (await c.GetAsync("/api/usage/plans")).StatusCode.Should().Be(HttpStatusCode.Forbidden, "GET");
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
    public async Task ВалютаНеUsd_Put400_ТекстCurrencyMismatch_ИПланНеСел() {
        // Валюта плана вне разрешённой — отказ записи (400), а не запись с «разошедшимся»
        // прогнозом: текстом наружу машинный код — по нему фронт подсвечивает поле валюты.
        using var f = NewFactory();
        var c = Admin(f);

        var r = await c.PutAsJsonAsync("/api/usage/plans/provider/deepseek",
            PlanBody("money", Today(), limit: 100, currency: "RUB"));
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

        (await c.PutAsJsonAsync("/api/usage/plans/provider/deepseek",
            PlanBody("money", Today(), limit: 100, remaining: 50, currency: "")))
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

        (await c.DeleteAsync("/api/usage/plans/subscription/claude")).StatusCode.Should().Be(HttpStatusCode.OK);
        (await Snapshot(c)).GetProperty("plans").EnumerateArray().Should().BeEmpty();

        // Удаление несуществующего — 404, а не молчаливый успех.
        (await c.DeleteAsync("/api/usage/plans/subscription/claude")).StatusCode
            .Should().Be(HttpStatusCode.NotFound);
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
        using var f = NewFactory(withoutSpend: true);
        var c = Admin(f);

        (await c.PutAsJsonAsync("/api/usage/plans/provider/deepseek", PlanBody("money", Today())))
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

        (await c.PutAsJsonAsync("/api/usage/plans/provider/deepseek",
            PlanBody("money", Today(), limit: 100, remaining: 50, amount: 20, currency: "USD")))
            .StatusCode.Should().Be(HttpStatusCode.OK);

        var plan = FindPlan(await Snapshot(c), "deepseek");
        plan.GetProperty("remaining").GetDouble().Should().Be(50);
        plan.GetProperty("remainingSource").GetString().Should().Be("manual");
    }

    // === JSON-контракт windowForecast (вариант Г) ===

    // Растущий ряд текущего окна: наклон 0.0375/долю в час → 100 % через ~8 ч после
    // последней точки — строго до сброса (Now+3 дня).
    private static (string, DateTime, double, DateTime)[] RisingWindow(DateTime now, DateTime reset) => [
        ("claude", now.AddHours(-18), 0.10, reset),
        ("claude", now.AddHours(-12), 0.25, reset),
        ("claude", now.AddHours(-6), 0.45, reset),
        ("claude", now.AddHours(-2), 0.70, reset),
    ];

    [Fact]
    public async Task WindowForecast_ПодпискаСОценкой_ПолныеМеткиИПроценты_УПровайдераНалл() {
        var now = DateTime.UtcNow;
        var reset = now.AddDays(3);
        using var f = NewFactory();
        SeedUsage(f, RisingWindow(now, reset));
        var c = Admin(f);

        (await c.PutAsJsonAsync("/api/usage/plans/subscription/claude", PlanBody("quota", Today()))).EnsureSuccessStatusCode();
        (await c.PutAsJsonAsync("/api/usage/plans/provider/deepseek", PlanBody("money", Today(), limit: 100))).EnsureSuccessStatusCode();

        var snap = await Snapshot(c);

        // provider: прогноза окна и средней утилизации нет по построению.
        var providerPlan = FindPlan(snap, "deepseek");
        providerPlan.GetProperty("windowForecast").ValueKind.Should().Be(JsonValueKind.Null);
        providerPlan.GetProperty("avgPct").ValueKind.Should().Be(JsonValueKind.Null);

        var wf = FindPlan(snap, "claude").GetProperty("windowForecast");
        wf.ValueKind.Should().Be(JsonValueKind.Object);

        var points = wf.GetProperty("points").EnumerateArray().ToList();
        points.Should().HaveCount(4);
        foreach (var p in points) {
            AssertIsoUtc(p.GetProperty("timestamp").GetString(), "points[].timestamp");
            var pct = p.GetProperty("pct").GetDouble();
            pct.Should().BeInRange(0, 100, "проценты наружу 0..100 — фронт не умножает");
        }

        var resetsAt = wf.GetProperty("resetsAt").GetString();
        AssertIsoUtc(resetsAt, "resetsAt");
        var crossingAt = wf.GetProperty("crossingAt").GetString();
        AssertIsoUtc(crossingAt, "crossingAt (пересечение строго до сброса)");
        ParseUtc(crossingAt!).Should().BeBefore(ParseUtc(resetsAt!));
    }

    [Fact]
    public async Task WindowForecast_СбросРаньшеПересечения_ДатыНет_ОценкаКСбросуМеньшеСта() {
        var now = DateTime.UtcNow;
        var reset = now.AddHours(2); // пересечение 100 % — на Now+6ч, сброс раньше
        using var f = NewFactory();
        SeedUsage(f,
            ("claude", now.AddHours(-12), 0.10, reset),
            ("claude", now.AddHours(-6), 0.40, reset),
            ("claude", now.AddHours(-4), 0.50, reset),
            ("claude", now.AddHours(-2), 0.60, reset));
        var c = Admin(f);
        (await c.PutAsJsonAsync("/api/usage/plans/subscription/claude", PlanBody("quota", Today()))).EnsureSuccessStatusCode();

        var wf = FindPlan(await Snapshot(c), "claude").GetProperty("windowForecast");
        wf.ValueKind.Should().Be(JsonValueKind.Object);
        wf.GetProperty("crossingAt").ValueKind.Should().Be(JsonValueKind.Null,
            "сброс раньше пересечения — даты исчерпания нет");
        var pct = wf.GetProperty("pctAtReset").GetDouble();
        pct.Should().BeApproximately(80.0, 0.5, "оценка к сбросу — проценты той же шкалы");
        pct.Should().BeLessThan(100);
    }

    [Fact]
    public async Task WindowForecast_БезНадёжнойОценки_Налл() {
        var now = DateTime.UtcNow;
        var reset = now.AddDays(3);
        using var f = NewFactory();
        // Три точки есть, но размах 2 ч < 6 ч — по короткому окну темп не считается.
        SeedUsage(f,
            ("claude", now.AddHours(-3), 0.10, reset),
            ("claude", now.AddHours(-2), 0.30, reset),
            ("claude", now.AddHours(-1), 0.50, reset));
        var c = Admin(f);
        (await c.PutAsJsonAsync("/api/usage/plans/subscription/claude", PlanBody("quota", Today()))).EnsureSuccessStatusCode();

        FindPlan(await Snapshot(c), "claude").GetProperty("windowForecast").ValueKind
            .Should().Be(JsonValueKind.Null);
    }

    // === «Оплата и окно не смешаны» (c4): дата оплаты не попадает в ось прогноза ===

    [Fact]
    public async Task ОплатаИОкноНеСмешаны_РазныеДатыОплаты_ПрогнозОкнаОдинаков_ОсьДоРесетса() {
        var now = DateTime.UtcNow;
        var reset = now.AddDays(3);
        using var f = NewFactory();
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
        var wfA = FindPlan(snap, "sub-a").GetProperty("windowForecast");
        var wfB = FindPlan(snap, "sub-b").GetProperty("windowForecast");
        wfA.ValueKind.Should().Be(JsonValueKind.Object);
        // Оплата недельное окно не обнуляет: при разных датах оплаты прогноз идентичен
        // байт-в-байт. Мутация «подставить nextPaymentDate в windowForecast» разъездила бы их.
        wfB.GetRawText().Should().Be(wfA.GetRawText());

        var resetsAt = ParseUtc(wfA.GetProperty("resetsAt").GetString()!);
        foreach (var (wf, pay) in new[] { (wfA, payA), (wfB, payB) }) {
            var payIso = pay.ToString("yyyy-MM-dd");
            foreach (var p in wf.GetProperty("points").EnumerateArray()) {
                var ts = ParseUtc(p.GetProperty("timestamp").GetString()!);
                p.GetProperty("timestamp").GetString()!.Should().NotStartWith(payIso,
                    "дата оплаты не точка оси прогноза");
                ts.Should().BeBefore(resetsAt, "ось окна заканчивается сбросом, не оплатой");
            }
            if (wf.GetProperty("crossingAt").ValueKind == JsonValueKind.String)
                ParseUtc(wf.GetProperty("crossingAt").GetString()!).Should().BeOnOrBefore(resetsAt);
        }
    }

    // === Конкурентность записи (через ProviderPlanService) ===

    [Fact]
    public async Task ДваОдновременныхPut_СОднойВерсией_РовноОдинДваСотка_ОдинКонфликт() {
        using var f = NewFactory();
        var c = Admin(f);
        (await c.PutAsJsonAsync("/api/usage/plans/provider/deepseek", PlanBody("money", Today(), limit: 100)))
            .EnsureSuccessStatusCode();
        var updatedAt = ParseUtc(FindPlan(await Snapshot(c), "deepseek").GetProperty("updatedAt").GetString()!);

        var body = PlanBody("money", Today(20), limit: 200, updatedAt: updatedAt);
        var responses = await Task.WhenAll(
            c.PutAsJsonAsync("/api/usage/plans/provider/deepseek", body),
            c.PutAsJsonAsync("/api/usage/plans/provider/deepseek", body));

        responses.Count(r => r.StatusCode == HttpStatusCode.OK).Should().Be(1);
        var conflict = responses.Single(r => r.StatusCode == HttpStatusCode.Conflict);
        (await conflict.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("error").GetString()
            .Should().Be("plan_conflict");
    }

    [Fact]
    public async Task ClosePeriodИPutОдновременно_СтрокаПериодаНеТеряется() {
        using var f = NewFactory();
        var c = Admin(f);
        (await c.PutAsJsonAsync("/api/usage/plans/provider/deepseek", PlanBody("money", Today(), limit: 100, amount: 20)))
            .EnsureSuccessStatusCode();
        var staleVersion = ParseUtc(FindPlan(await Snapshot(c), "deepseek").GetProperty("updatedAt").GetString()!);

        // PUT со старой версией и close-period без версии идут одновременно. В любом
        // порядке (под файловым замком стора) закрытая строка периода остаётся: либо
        // close дописывает её поверх правки, либо PUT уходит в 409, не затёрив её.
        var put = c.PutAsJsonAsync("/api/usage/plans/provider/deepseek",
            PlanBody("money", Today(20), limit: 100, updatedAt: staleVersion));
        var close = c.PostAsJsonAsync("/api/usage/plans/provider/deepseek/close-period", new { });
        await Task.WhenAll(put, close);

        // В любом порядке под замком остаётся ровно одна закрытая строка периода: close
        // дописывает её поверх правки либо PUT уходит в 409, не затёрив её. Дата после
        // сдвига зависит от порядка двух операций — она не критерий этого теста.
        FindPlan(await Snapshot(c), "deepseek").GetProperty("closedPeriods").EnumerateArray()
            .Should().HaveCount(1);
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
        using var f = NewFactory();
        var c = Admin(f);
        var today = DateOnly.FromDateTime(DateTime.UtcNow);

        (await c.PutAsJsonAsync("/api/usage/plans/subscription/rem-tomorrow",
            PlanBody("quota", today.AddDays(1)))).EnsureSuccessStatusCode();
        (await c.PutAsJsonAsync("/api/usage/plans/subscription/rem-today",
            PlanBody("quota", today))).EnsureSuccessStatusCode();
        (await c.PutAsJsonAsync("/api/usage/plans/provider/rem-overdue",
            PlanBody("money", today.AddDays(-5), currency: "USD"))).EnsureSuccessStatusCode();
        // tomorrow but without auto-renew — the server doesn't pay it itself, the strip doesn't remind;
        // in three days — out of the window.
        (await c.PutAsJsonAsync("/api/usage/plans/provider/rem-no-auto",
            PlanBody("money", today.AddDays(1), autoRenew: false))).EnsureSuccessStatusCode();
        (await c.PutAsJsonAsync("/api/usage/plans/provider/rem-far",
            PlanBody("money", today.AddDays(3)))).EnsureSuccessStatusCode();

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
    }

    [Fact]
    public async Task ЛёгкаяВетка_DaysUntil_ПоДнямАбсолютным_ГраницаМесяцаНеЛомает() {
        using var f = NewFactory();
        var c = Admin(f);
        var today = DateOnly.FromDateTime(DateTime.UtcNow);
        // first day of next month: absolute daysUntil = (last day of month − today) + 1 —
        // only ≤1 at the end of the month. the "month's number" difference is always 1−day ≤1,
        // so this plan makes that calculation red: either an extra line or a negative daysUntil.
        var firstNextMonth = today.AddMonths(1).AddDays(1 - today.Day);
        (await c.PutAsJsonAsync("/api/usage/plans/provider/rem-edge",
            PlanBody("money", firstNextMonth))).EnsureSuccessStatusCode();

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
}
