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

    // === Темп: расход цикла и окно темпа (вердикт F1 §4) ===

    // Фейковый ридер по датам: сумма возвращается только за даты запрошенного диапазона
    // (включительно — контракт ридера). Позиции — смещение от сегодня: тест не знает календаря.
    private sealed class FakeSpendByDate(params (int OffsetFromToday, double Usd)[] byDay) : ISpendProviderReader {
        public IReadOnlyList<ProviderSpendBucket> SpendByProvider(DateOnly from, DateOnly to) {
            var today = DateOnly.FromDateTime(DateTime.UtcNow);
            return [.. byDay
                .Where(d => { var day = today.AddDays(d.OffsetFromToday); return day >= from && day <= to; })
                .Select(d => new ProviderSpendBucket("openrouter", 0, 0, 0, 0, d.Usd, 0, 0, 0, 0))];
        }
    }

    [Fact]
    public async Task РасходЦиклаНеПодменяетсяТемпомОкна_ОстатокПоЦиклу_ПрогнозПоТемпуОкна() {
        // Лимит 100, расход цикла 40: 30 — в первой половине цикла (за окном темпа),
        // 10 — внутри 7-дневного окна (5 точек × 2). Остаток = 100 − 40 = 60, а не 100 − 10 = 90;
        // темп — по окну: 10/7/день → к оплате 60 − 10/7·12 ≈ 42,9 (42,9 % лимита).
        var today = DateOnly.FromDateTime(DateTime.UtcNow);
        var svc = Service(
            [Plan(ProviderPlanKinds.Provider, "openrouter", limit: 100, remaining: null,
                nextPayment: today.AddDays(12))],
            new FakeSpendByDate((-9, 30), (-5, 2), (-4, 2), (-3, 2), (-2, 2), (-1, 2)));

        var status = (await svc.GetSnapshotAsync(CancellationToken.None)).Plans.Single();

        status.RemainingSource.Should().Be("computed");
        status.Remaining.Should().BeApproximately(60, 1e-6);
        status.RateBasis.Should().Be("spend");
        status.RateDays.Should().Be(7);
        status.Verdict.Should().Be(PlanVerdicts.UnusedLimit);
        status.UnusedShare.Should().BeApproximately((60.0 - 10.0 / 7.0 * 12.0) / 100.0, 1e-9);
    }

    [Fact]
    public async Task ОкноТемпаЗажатоГраницамиЦикла_РасходПрошлогоЦиклаНеУчаствует() {
        // Недельный цикл (оплата через 2 дня, Start = today−5): 7-дневное окно достало бы
        // на день за начало цикла — расход того дня не входит ни в остаток, ни в темп
        // (старый код from = today−7 брал его: остаток стал бы −10 вместо 90).
        var today = DateOnly.FromDateTime(DateTime.UtcNow);
        var svc = Service(
            [Plan(ProviderPlanKinds.Provider, "openrouter", limit: 100, remaining: null,
                nextPayment: today.AddDays(2), period: ProviderPlanPeriods.Week)],
            new FakeSpendByDate((-6, 100), (-3, 10)));

        var status = (await svc.GetSnapshotAsync(CancellationToken.None)).Plans.Single();

        status.RemainingSource.Should().Be("computed");
        status.Remaining.Should().BeApproximately(90, 1e-6); // 100 − 10, строка today−6 — до Start
        status.RateDays.Should().Be(6); // [Start, today] — сжатый началом цикла
    }

    // === Денежный темп в чужой валюте (вердикт F1 §5) ===

    // Баланс с историей и выбираемой валютой: подмена IProviderBalanceService без HTTP.
    private sealed class FakeBalanceWithHistory(string currency, params (int OffsetDays, double Value)[] snaps)
        : IProviderBalanceService {
        public LlmProviderConfig? GetSupported(string key) => null;
        public Task<ProviderBalance?> GetAsync(string key, CancellationToken ct) =>
            Task.FromResult<ProviderBalance?>(snaps.Length > 0
                ? new ProviderBalance(true, currency, snaps[^1].Value.ToString(System.Globalization.CultureInfo.InvariantCulture))
                : null);
        public IReadOnlyList<ProviderBalanceSnapshot> GetSnapshots(string key) =>
            [.. snaps.Select(s => new ProviderBalanceSnapshot(
                DateTime.UtcNow.AddDays(s.OffsetDays), s.Value, currency))];
    }

    [Fact]
    public async Task БалансНеUsd_ПриПланеUSD_ОстатокНеИзБаланса_ВердиктВалютыРазошлись() {
        // Провайдер отвечает RUB: денежный остаток плана в USD из него не берётся,
        // арифметики нет — «валюты разошлись», сумм нет и вымышленных нет.
        var svc = Service(
            [Plan(ProviderPlanKinds.Provider, "openrouter", limit: 100, remaining: 80)],
            balance: new FakeBalanceWithHistory("RUB", (-5, 7000.0), (-1, 6000.0)));

        var status = (await svc.GetSnapshotAsync(CancellationToken.None)).Plans.Single();

        status.Verdict.Should().Be(PlanVerdicts.CurrencyMismatch);
        status.Remaining.Should().BeNull();
        status.RemainingSource.Should().BeNullOrEmpty();
    }

    [Fact]
    public async Task ПланБезВалюты_БалансНеUsd_НеАрифметика_РучнойОстатокЦел_ТемпаНет() {
        // План валюту не заявлял, провайдер отвечает RUB: валютного сравнения нет, но и
        // арифметики нет — RUB-остаток не становится остатком плана, RUB-ряд не даёт темпа.
        var plan = Plan(ProviderPlanKinds.Provider, "openrouter", limit: 100, remaining: 80);
        typeof(ProviderPlan).GetProperty("Currency")!.SetValue(plan, null);

        var svc = Service([plan], balance: new FakeBalanceWithHistory("RUB", (-5, 7000.0), (-1, 6000.0)));

        var status = (await svc.GetSnapshotAsync(CancellationToken.None)).Plans.Single();

        status.Verdict.Should().NotBe(PlanVerdicts.CurrencyMismatch);
        status.RemainingSource.Should().Be("manual"); // 7000 RUB в остаток плана не превращается
        status.Remaining.Should().Be(80);
        status.RateBasis.Should().BeNull(); // ряд чужой валюты в темп не идёт
    }

    [Fact]
    public async Task РядБалансаСПополнением_РядНеОтвергнут_ОстатокПоБалансу_ТемпаНет() {
        // Прежняя ветка «пополнение в ряду — темпа нет» отвергнута (вердикт F1 §4): ряд
        // читается целиком. Итог честный: остаток — по балансу (не Limit − расход),
        // чистое падение ряда отрицательное → «темпа нет» → «хватит» без даты исчерпания.
        // Мутация «вернуть отказ по last > first»: здесь был бы InsufficientData.
        var svc = Service(
            [Plan(ProviderPlanKinds.Provider, "openrouter", limit: 100, remaining: null)],
            balance: new FakeBalanceWithHistory("USD", (-9, 100.0), (-1, 60.0), (0, 120.0)));

        var status = (await svc.GetSnapshotAsync(CancellationToken.None)).Plans.Single();

        status.RemainingSource.Should().Be("balance");
        status.Remaining.Should().Be(120);
        status.RateBasis.Should().Be("balance");
        status.RateDays.Should().Be(0); // темпа нет — дней темпа в статусе тоже нет
        status.Verdict.Should().Be(PlanVerdicts.Ok);
        status.RemainingAtPayment.Should().Be(120);
        status.EtaDate.Should().BeNull();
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
    public async Task КвотаСредняяТолькоПоОплаченномуЦиклу_СнимкиДоЕгоНачалаНеУчаствуют() {
        var now = DateTime.UtcNow;
        var today = DateOnly.FromDateTime(now);
        var payDate = today.AddDays(2); // недельный цикл [today−5, today+2)
        var oldReset = now.AddDays(-6); // окно сброшено ДО начала цикла (today−5)
        var doneReset = now.AddDays(-1); // завершённое окно ВНУТРИ оплаченного цикла
        var curReset = now.AddDays(1); // текущее окно
        // Retention usage — 8 дней: все снимки в пределах читаемого.
        SeedUsageFile(
            // Прошлая жизнь до этого плана: пик 0.95 — если попадёт в среднее, вердикт съедет.
            ("sub-1", oldReset.AddHours(-2), 0.95, oldReset),
            ("sub-1", oldReset.AddHours(-50), 0.90, oldReset),
            // Завершённое окно внутри оплаченного цикла: пик 0.80.
            ("sub-1", doneReset.AddHours(-100), 0.55, doneReset),
            ("sub-1", doneReset.AddHours(-75), 0.65, doneReset),
            ("sub-1", doneReset.AddHours(-50), 0.75, doneReset),
            ("sub-1", doneReset.AddHours(-25), 0.80, doneReset),
            // Текущее окно: в среднее не входит, в прогноз — входит.
            ("sub-1", now.AddHours(-18), 0.10, curReset),
            ("sub-1", now.AddHours(-12), 0.30, curReset),
            ("sub-1", now.AddHours(-6), 0.50, curReset),
            ("sub-1", now.AddHours(-2), 0.70, curReset));
        var usage = new UsageService(Config());
        var svc = Service([Plan(ProviderPlanKinds.Subscription, "sub-1", ProviderPlanUnits.Quota,
            nextPayment: payDate, period: ProviderPlanPeriods.Week)], usage: usage);

        var status = (await svc.GetSnapshotAsync(CancellationToken.None)).Plans.Single();

        // Среднее — только 0.80: окно с пиком 0.95 сброшено до начала цикла, оно не участвует
        // и его дни в AvgDays не входят (вердикт F1 §6).
        status.Verdict.Should().Be(PlanVerdicts.QuotaExpected);
        status.AvgPct.Should().BeApproximately(80.0, 1e-6);
        // Прогноз текущего окна — отдельный показатель, он как есть.
        status.WindowForecast.Should().NotBeNull();
    }

    [Fact]
    public async Task КвотаОкноПересекаетНачалоЦикла_СнимкиИДниТолькоВнутриЦикла() {
        // Вердикт F2 §3: «6 вместо 4» — окно, начатое до оплаченного цикла и сброшенное
        // внутри него: раньше в среднее и в дни входила вся семидневка. Снимки и дни —
        // только часть [Start, End): пик до начала не в среднем, дни до начала не в AvgDays.
        var now = DateTime.UtcNow;
        var today = DateOnly.FromDateTime(now);
        var payDate = today.AddDays(2); // недельный цикл [today−5, today+2)
        var doneReset = now.AddDays(-1); // завершённое окно внутри цикла, пересекает его начало
        SeedUsageFile(
            // Часть окна ДО начала цикла (−150 ч < Start−5 d): пик 0.95 — не в среднем и не в днях.
            ("sub-1", now.AddHours(-150), 0.95, doneReset),
            // Часть окна внутри цикла: ≥4 разных UTC-дней (зазоры 24 ч), пик 0.80.
            ("sub-1", now.AddHours(-96), 0.55, doneReset),
            ("sub-1", now.AddHours(-72), 0.65, doneReset),
            ("sub-1", now.AddHours(-48), 0.75, doneReset),
            ("sub-1", now.AddHours(-24), 0.80, doneReset));
        var usage = new UsageService(Config());
        var svc = Service([Plan(ProviderPlanKinds.Subscription, "sub-1", ProviderPlanUnits.Quota,
            nextPayment: payDate, period: ProviderPlanPeriods.Week)], usage: usage);

        var status = (await svc.GetSnapshotAsync(CancellationToken.None)).Plans.Single();

        // Дни наблюдения — только свои дни цикла: ровно четыре внутри [Start, End);
        // дни окна до начала цикла не считаются («6 вместо 4»). Четыре < порога 5 —
        // вердикт «мало данных», а не выдуманная средняя.
        // Без границы: 6 дней, пик 0.95 и AvgPct 95 — краснеют и дни, и вердикт.
        status.Verdict.Should().Be(PlanVerdicts.QuotaInsufficient);
        status.AvgPct.Should().BeNull("средняя по 4 наблюдаемым дням не выносится");
        status.AvgDays.Should().Be(4);
    }

    [Fact]
    public async Task КвотаОкноСоСбросомЗаДатойОплаты_ЗаЦикломНичегоНеУчаствует() {
        // Вердикт F2 §3: «2 вместо 0» — завершённое окно, чей сброс за датой оплаты:
        // раньше оно отсекалось только по «не сброшено» (reset > now) и попадало в
        // среднее и дни. Граница [Start, End) закрыта и сверху: за циклом — ничего,
        // это «мало данных», а не выдуманная средняя.
        var now = DateTime.UtcNow;
        var today = DateOnly.FromDateTime(now);
        var payDate = today.AddDays(-1); // просроченный недельный цикл [today−8, today−1)
        SeedUsageFile(
            // Завершённое окно со сбросом после End (now−6h ≥ today−1 00:00 при любом
            // времени «сейчас»): снимки и дни за датой оплаты — вне цикла.
            ("sub-1", now.AddHours(-14), 0.90, now.AddHours(-6)),
            ("sub-1", now.AddHours(-10), 0.70, now.AddHours(-6)),
            // Текущее окно (несброшенное): три точки с размахом 8 ч — прогноз отдельный.
            ("sub-1", now.AddHours(-10), 0.30, now.AddDays(1)),
            ("sub-1", now.AddHours(-6), 0.50, now.AddDays(1)),
            ("sub-1", now.AddHours(-2), 0.70, now.AddDays(1)));
        var usage = new UsageService(Config());
        var svc = Service([Plan(ProviderPlanKinds.Subscription, "sub-1", ProviderPlanUnits.Quota,
            nextPayment: payDate, period: ProviderPlanPeriods.Week)], usage: usage);

        var status = (await svc.GetSnapshotAsync(CancellationToken.None)).Plans.Single();

        // Просрочка читается и у квоты — вердикт тот же, что раньше.
        status.Verdict.Should().Be(PlanVerdicts.Overdue);
        // За End ничего не участвует: средней и дней нет («2 вместо 0»; без границы —
        // ≥1 день за датой оплаты входит в AvgDays — тест краснеет на нём).
        status.AvgPct.Should().BeNull();
        status.AvgDays.Should().Be(0);
        // Прогноз текущего окна — отдельный показатель, он не меняется.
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
