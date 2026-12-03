using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Plans;
using ClaudeHomeServer.Services.Spend;
using FluentAssertions;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Tests.Plans;

// Стор+прогноз: кандидаты (реестр без локальных/бесплатных, пул, claude при пустом пуле),
// приоритет остатка с источником, quota-режим по снимкам, прогноз окна, «аналитика выключена».
public class ProviderPlanServiceTests : IDisposable
{
    private readonly string _tempDir;

    public ProviderPlanServiceTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "plan_service_tests_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempDir);
    }

    public void Dispose()
    {
        if (Directory.Exists(_tempDir)) Directory.Delete(_tempDir, recursive: true);
    }

    private IConfiguration Config(Dictionary<string, string?>? extra = null)
    {
        var d = new Dictionary<string, string?> { ["DataPath"] = Path.Combine(_tempDir, "projects.json") };
        if (extra is not null) foreach (var (k, v) in extra) d[k] = v;
        return new ConfigurationBuilder().AddInMemoryCollection(d).Build();
    }

    private static ProviderPlan Plan(
        string kind, string key, string unit = ProviderPlanUnits.Money,
        DateOnly? nextPayment = null, double? limit = 100, double? remaining = null,
        string period = ProviderPlanPeriods.Month, bool autoRenew = true) => new()
    {
        Kind = kind,
        Key = key,
        Unit = unit,
        Currency = unit == ProviderPlanUnits.Money ? "USD" : null,
        Amount = 10,
        Period = period,
        NextPaymentDate = nextPayment ?? DateOnly.FromDateTime(DateTime.UtcNow.AddDays(12)),
        Limit = limit,
        Remaining = remaining,
        AutoRenew = autoRenew,
    };

    private ProviderPlanService Service(
        IEnumerable<ProviderPlan> plans, ISpendProviderReader? reader = null, UsageService? usage = null,
        Dictionary<string, string?>? extra = null, IProviderBalanceService? balance = null)
    {
        var config = Config(extra);
        var store = new ProviderPlanStore(config);
        foreach (var p in plans)
            store.TryUpsert(p, null, out _).Should().BeTrue();
        return new ProviderPlanService(
            store,
            new LlmProviderRegistry(config),
            new ClaudeSubscriptionPool(config),
            balance ?? new ProviderBalanceService(new NoHttpFactory(), new LlmProviderRegistry(config), config),
            usage ?? new UsageService(config),
            reader);
    }

    // Подмена баланса без HTTP: денежный остаток «50 USD» доступен всегда и для любого ключа.
    private sealed class FakeBalance : IProviderBalanceService
    {
        public LlmProviderConfig? GetSupported(string key) => null;
        public Task<ProviderBalance?> GetAsync(string key, CancellationToken ct) =>
            Task.FromResult<ProviderBalance?>(new ProviderBalance(true, "USD", "50"));
        public IReadOnlyList<ProviderBalanceSnapshot> GetSnapshots(string key) => [];
    }

    private sealed class NoHttpFactory : System.Net.Http.IHttpClientFactory
    {
        public System.Net.Http.HttpClient CreateClient(string name) => new();
    }

    private sealed class FakeSpend(params (string Provider, double Usd)[] byProvider) : ISpendProviderReader
    {
        public IReadOnlyList<ProviderSpendBucket> SpendByProvider(DateOnly from, DateOnly to) =>
            [.. byProvider.Select(b => new ProviderSpendBucket(b.Provider, 0, 0, 0, 0, b.Usd, 0, 0, 0, 0))];
    }

    // === Кандидаты ===

    [Fact]
    public async Task Candidates_РеестрБезЛокальныхИБесплатныхПулИClaudeПриПустомПулe()
    {
        var svc = Service([], extra: new() {
            ["LlmProviders:openrouter:DisplayName"] = "OpenRouter",
            ["LlmProviders:openrouter:ApiKey"] = "k",
            ["LlmProviders:openrouter:AnthropicBaseUrl"] = "https://openrouter.ai/api/v1",
            ["LlmProviders:local-qwen:IsLocal"] = "true",
            ["LlmProviders:local-qwen:ApiKey"] = "k",
            ["LlmProviders:local-qwen:AnthropicBaseUrl"] = "http://localhost:8080",
            ["LlmProviders:freellmapi:ApiKey"] = "k",
            ["LlmProviders:freellmapi:AnthropicBaseUrl"] = "http://localhost:3001",
            ["ClaudeSubscriptions:sub-1:DisplayName"] = "Вторая",
            ["ClaudeSubscriptions:sub-1:OAuthToken"] = "t",
        });

        var snapshot = await svc.GetSnapshotAsync(CancellationToken.None);

        snapshot.Candidates.Should().Contain(c => c.Kind == "provider" && c.Key == "openrouter");
        snapshot.Candidates.Should().NotContain(c => c.Key == "local-qwen"); // локальный — не кандидат
        snapshot.Candidates.Should().NotContain(c => c.Key == "freellmapi"); // бесплатный — не кандидат
        snapshot.Candidates.Should().Contain(c => c.Kind == "subscription" && c.Key == "sub-1");
        snapshot.Candidates.Should().NotContain(c => c.Key == "claude"); // пул непустой — отдельный claude не нужен
    }

    [Fact]
    public async Task Candidates_ПулПустой_КандидатClaudeЕсть()
    {
        var svc = Service([]);

        var snapshot = await svc.GetSnapshotAsync(CancellationToken.None);

        snapshot.Candidates.Should().Contain(c => c.Kind == "subscription" && c.Key == "claude");
    }

    [Fact]
    public async Task Candidates_ПланУжеЕсть_КандидатИсключён_ПолосаНеПроситДублировать()
    {
        var svc = Service([Plan(ProviderPlanKinds.Provider, "openrouter")], extra: new() {
            ["LlmProviders:openrouter:ApiKey"] = "k",
            ["LlmProviders:openrouter:AnthropicBaseUrl"] = "https://openrouter.ai/api/v1",
        });

        var snapshot = await svc.GetSnapshotAsync(CancellationToken.None);

        snapshot.Candidates.Should().NotContain(c => c.Key == "openrouter");
        snapshot.Plans.Should().ContainSingle(p => p.Key == "openrouter");
    }

    // === Остаток и аналитика ===

    [Fact]
    public async Task ПланБезБалансаБезРучного_SpendВыключена_АналитикаВыключена_НеИсключение()
    {
        var svc = Service([Plan(ProviderPlanKinds.Provider, "openrouter", remaining: null)]);

        var snapshot = await svc.GetSnapshotAsync(CancellationToken.None);

        snapshot.AnalyticsAvailable.Should().BeFalse();
        snapshot.Plans.Should().ContainSingle().Which.Verdict.Should().Be(PlanVerdicts.AnalyticsOff);
    }

    [Fact]
    public async Task РучнойОстатокБезНаблюдения_МалоДанных_НоОстатокПодписанManual()
    {
        var svc = Service([Plan(ProviderPlanKinds.Provider, "openrouter", remaining: 80)]);

        var status = (await svc.GetSnapshotAsync(CancellationToken.None)).Plans.Single();

        // Наблюдения за расходом нет ни по балансу, ни по Spend — вывода о темпе не будет;
        // но остаток остаётся ручным, а не выдуманным, и план не исчезает из списка.
        status.Verdict.Should().Be(PlanVerdicts.InsufficientData);
        status.RemainingSource.Should().Be("manual");
        status.Remaining.Should().Be(80);
        status.EtaDate.Should().BeNull();
    }

    [Fact]
    public async Task TokensПланСДенежнымБалансом_ОстатокНеИзБаланса_ЕдиницыНеСмешиваются()
    {
        // Денежный баланс («50 USD») — не остаток плана в токенах: без границы по unit
        // (мутация: убрать проверку в BuildStatusAsync) здесь стал бы remaining=50 source=balance,
        // и формула смешала бы токены с долларами.
        var svc = Service([Plan(ProviderPlanKinds.Provider, "openrouter", ProviderPlanUnits.Tokens,
            limit: 1000, remaining: 800)], balance: new FakeBalance());

        var status = (await svc.GetSnapshotAsync(CancellationToken.None)).Plans.Single();

        status.RemainingSource.Should().Be("manual");
        status.Remaining.Should().Be(800);
    }

    [Fact]
    public async Task MoneyПланСДенежнымБалансом_ОстатокИзБаланса_КакИПрежде()
    {
        // Тот же баланс, денежный план: приоритет не сломан — balance > manual.
        var svc = Service([Plan(ProviderPlanKinds.Provider, "openrouter", ProviderPlanUnits.Money,
            limit: 100, remaining: 800)], balance: new FakeBalance());

        var status = (await svc.GetSnapshotAsync(CancellationToken.None)).Plans.Single();

        status.RemainingSource.Should().Be("balance");
        status.Remaining.Should().Be(50);
    }

    [Fact]
    public async Task РасходПоРидеру_РасчётныйОстаток_SourceComputed_ЧужиеКлючиНеВходят()
    {
        var svc = Service(
            [Plan(ProviderPlanKinds.Provider, "openrouter", limit: 100, remaining: null)],
            new FakeSpend(("openrouter", 30), ("sub-1", 5), ("glm", 1000)));

        var status = (await svc.GetSnapshotAsync(CancellationToken.None)).Plans.Single();

        // Джойн одной точкой NormalizeProvider: sub-1 → claude (не ключ плана), glm — чужой.
        // В расходе плана только его собственный ключ. Остаток расчётный: 100 − 30 = 70.
        status.RemainingSource.Should().Be("computed");
        status.Remaining.Should().BeApproximately(70, 1e-6);
    }

    [Fact]
    public async Task РасходПланаClaude_ВключаетSubПодписки_ТотЖеПровайдер()
    {
        // Тот же провайдер на другой оси: sub-* нормализуются в claude и входят в расход
        // его плана; чужой ключ — нет.
        var svc = Service(
            [Plan(ProviderPlanKinds.Provider, "claude", limit: 100, remaining: null)],
            new FakeSpend(("claude", 10), ("sub-1", 5), ("glm", 1000)));

        var joined = (await svc.GetSnapshotAsync(CancellationToken.None)).Plans.Single();

        joined.RemainingSource.Should().Be("computed");
        joined.Remaining.Should().BeApproximately(85, 1e-6); // 100 − (10+5)
    }

    // === Квота по снимкам: отдельный показатель + прогноз окна ===

    // Снимки с ПРОШЛЫМ timestamp: Record пишет текущее время (троттлинг/ retention — его),
    // поэтому прошлые снимки — прямо на диск в формате стора, как в UsageServiceTests.
    private void SeedUsageFile(params (string Key, DateTime Ts, double U, DateTime Reset)[] snaps)
    {
        var items = snaps.Select(s => new UsageSnapshot(
            s.Ts, "seven_day", s.U, "allowed", false, s.Reset.ToString("o"), SubscriptionKey: s.Key));
        File.WriteAllText(Path.Combine(_tempDir, "usage.json"),
            System.Text.Json.JsonSerializer.Serialize(items,
                new System.Text.Json.JsonSerializerOptions { PropertyNamingPolicy = System.Text.Json.JsonNamingPolicy.CamelCase }));
    }

    [Fact]
    public async Task Квота_СнимкиОдногоОкна_СредняяОтдельноПрогнозОтдельно()
    {
        var now = DateTime.UtcNow;
        var reset = now.AddDays(3);
        var prevReset = now.AddDays(-2); // завершённое окно (снимки внутри удержания usage — 8 дней)
        // Снимки прежнего окна — с зазором 25 ч (гарантированно разные UTC-дни при любом
        // «сейчас»); текущего — с размахом 42 ч (гарантированно ≥2 разных дня). Окна
        // покрывают ≥5 календарных дней — порог «мало снимков» пройден детерминированно.
        SeedUsageFile(
            ("sub-1", prevReset.AddHours(-100), 0.55, prevReset),
            ("sub-1", prevReset.AddHours(-75), 0.65, prevReset),
            ("sub-1", prevReset.AddHours(-50), 0.75, prevReset),
            ("sub-1", prevReset.AddHours(-25), 0.80, prevReset),
            ("sub-1", now.AddHours(-44), 0.10, reset),
            ("sub-1", now.AddHours(-30), 0.25, reset),
            ("sub-1", now.AddHours(-16), 0.45, reset),
            ("sub-1", now.AddHours(-2), 0.70, reset));
        var usage = new UsageService(Config()); // читает записанный файл
        var svc = Service([Plan(ProviderPlanKinds.Subscription, "sub-1", ProviderPlanUnits.Quota)], usage: usage);

        var status = (await svc.GetSnapshotAsync(CancellationToken.None)).Plans.Single();

        // Средняя — по ЗАВЕРШЁННЫМ окнам (пик 0.80), текущее окно в среднее не входит
        status.Verdict.Should().Be(PlanVerdicts.QuotaExpected);
        status.AvgPct.Should().BeApproximately(80.0, 1e-6);
        // Дни наблюдения — покрытие окон с снимками, не число снимков
        status.AvgDays.Should().BeGreaterThanOrEqualTo(5);
        // Прогноз текущего окна — отдельный показатель: наклон 0.0143/ч, 100 % через 21 ч
        // после последней точки (Now+19ч) — строго до сброса (Now+72ч)
        status.WindowForecast.Should().NotBeNull();
        status.WindowForecast!.CrossingAt.Should().NotBeNull();
        status.WindowForecast.Points.Should().HaveCount(4);
    }

    [Fact]
    public async Task КвотаМалоСнимков_МалоДанных_НоПрогнозОкнаОтдельноЕсть()
    {
        var now = DateTime.UtcNow;
        var reset = now.AddDays(3);
        SeedUsageFile(
            ("sub-1", now.AddHours(-18), 0.10, reset),
            ("sub-1", now.AddHours(-12), 0.25, reset),
            ("sub-1", now.AddHours(-6), 0.45, reset),
            ("sub-1", now.AddHours(-2), 0.70, reset));
        var usage = new UsageService(Config());
        var svc = Service([Plan(ProviderPlanKinds.Subscription, "sub-1", ProviderPlanUnits.Quota)], usage: usage);

        var status = (await svc.GetSnapshotAsync(CancellationToken.None)).Plans.Single();

        // Окно наблюдено <5 дней — вывод об оплаченном периоде не делается…
        status.Verdict.Should().Be(PlanVerdicts.QuotaInsufficient);
        status.AvgPct.Should().BeNull();
        // …а прогноз текущего окна — отдельный показатель, он считается
        status.WindowForecast.Should().NotBeNull();
    }

    [Fact]
    public async Task ПланПровайдера_ПрогнозаНедельногоОкнаНет()
    {
        var now = DateTime.UtcNow;
        var reset = now.AddDays(3);
        // Снимки «openrouter» в usage (несуществующий в реальности случай) — всё равно не дают окна:
        // план вида provider прогноза недели не получает
        SeedUsageFile(
            ("openrouter", now.AddHours(-18), 0.10, reset),
            ("openrouter", now.AddHours(-12), 0.25, reset),
            ("openrouter", now.AddHours(-6), 0.45, reset),
            ("openrouter", now.AddHours(-2), 0.70, reset));
        var usage = new UsageService(Config());
        var svc = Service([Plan(ProviderPlanKinds.Provider, "openrouter", remaining: 80)], usage: usage);

        var status = (await svc.GetSnapshotAsync(CancellationToken.None)).Plans.Single();

        status.WindowForecast.Should().BeNull(); // план вида provider прогноза окна не получает
    }

    [Fact]
    public async Task ПросроченныйПлан_ДатаПрошла_БезПрогноза()
    {
        var svc = Service([Plan(ProviderPlanKinds.Provider, "openrouter",
            nextPayment: DateOnly.FromDateTime(DateTime.UtcNow.AddDays(-3)), remaining: 50)]);

        var status = (await svc.GetSnapshotAsync(CancellationToken.None)).Plans.Single();

        status.Verdict.Should().Be(PlanVerdicts.Overdue);
        status.EtaDate.Should().BeNull();
    }
}
