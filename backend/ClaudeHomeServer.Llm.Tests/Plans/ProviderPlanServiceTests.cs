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
        string period = ProviderPlanPeriods.Month, bool autoRenew = true,
        DateTime? updatedAt = null) => new()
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
        UpdatedAt = updatedAt ?? default,
    };

    private ProviderPlanService Service(
        IEnumerable<ProviderPlan> plans, ISpendProviderReader? reader = null, UsageService? usage = null,
        Dictionary<string, string?>? extra = null, IProviderBalanceService? balance = null,
        bool seedPlanKeys = true)
    {
        var d = extra is null ? new Dictionary<string, string?>() : new Dictionary<string, string?>(extra);
        // План живёт по ключу реестра/пула: без живой связи с ним активной проекции нет
        // (ReasonKeyGone), и тест о прогнозе проверял бы не прогноз. Заводим ключи самих
        // заведённых планов; тест выбывшего ключа говорит seedPlanKeys: false явно.
        if (seedPlanKeys)
            foreach (var p in plans) {
                foreach (var (k, v) in p.Kind == ProviderPlanKinds.Provider ? PaidKey(p.Key) : PoolKey(p.Key)) d[k] = v;
            }
        var config = Config(d);
        var store = new ProviderPlanStore(config);
        foreach (var p in plans)
            store.TryUpsert(p, null, out _).Should().BeTrue();
        // Резолвер — настоящий, не подмена: матрица, круг ключей и версия настройки в тестах
        // читаются из того же конфига, что и в бою.
        var providers = new LlmProviderRegistry(config);
        var pool = new ClaudeSubscriptionPool(config);
        return new ProviderPlanService(
            store,
            providers,
            pool,
            balance ?? new ProviderBalanceService(new NoHttpFactory(), providers, config),
            usage ?? new UsageService(config),
            billing: new ProviderBillingResolver(new ProviderBillingStore(config), providers, pool, config),
            availability: new LlmProviderAvailability(providers, pool, config),
            spendReader: reader);
    }

    // Модель оплаты ключа — записью стора (тот же диск, что читает резолвер), а не конфигом:
    // предложение Preview на запись плана не влияет, а писать через API здесь нечем.
    // Версия записи настройки из SeedBilling: её же обязан принести клиент, который правит
    // план при выбранной модели (тот же контракт, что updatedAt плана).
    private static readonly DateTime ModelV = new(2026, 12, 1, 12, 0, 0, DateTimeKind.Utc);

    private void SeedBilling(params (string Key, string Model)[] entries) =>
        File.WriteAllText(Path.Combine(_tempDir, "provider-billing.json"),
            System.Text.Json.JsonSerializer.Serialize(
                entries.Select(e => new { key = e.Key, model = e.Model, updatedAt = ModelV }),
                new System.Text.Json.JsonSerializerOptions { PropertyNamingPolicy = System.Text.Json.JsonNamingPolicy.CamelCase }));

    // План режима «по расходу»: ни даты оплаты, ни периода, ни суммы — только лимит своего
    // режима с датой начала отсчёта и/или снимок остатка. Валюты нет — «не заявляли» (стор
    // такие записи принимает): тогда чужая валюта провайдера даёт «остатка нет», а не
    // «валюты разошлись». Лимит здесь — UsageLimit: общего поля у этого режима нет (F2 §2).
    private static ProviderPlan UsagePlan(
        string key, double? limit = 100, DateOnly? limitFrom = null, double? remaining = null,
        DateOnly? remainingAsOf = null, string? currency = null) => new()
    {
        Kind = ProviderPlanKinds.Provider,
        Key = key,
        Unit = ProviderPlanUnits.Money,
        Currency = currency,
        UsageLimit = limit,
        LimitStartDate = limitFrom,
        Remaining = remaining,
        RemainingAsOf = remainingAsOf,
        UpdatedAt = new DateTime(2026, 12, 1, 12, 0, 0, DateTimeKind.Utc),
    };

    // Ключ реестра, которого нет в конфиге: план по нему пишется, но активной проекции нет.
    private static Dictionary<string, string?> PaidKey(string key) => new() {
        [$"LlmProviders:{key}:ApiKey"] = "k",
        [$"LlmProviders:{key}:AnthropicBaseUrl"] = "http://127.0.0.1:1",
    };

    // Платный провайдер с основным ключом и одним объявленным аккаунтом («key#2») —
    // сценарий эпика 0aa4777c: план и настройка ключуются аккаунтом.
    private static Dictionary<string, string?> TwoAccounts(string key) => new() {
        [$"LlmProviders:{key}:DisplayName"] = "П " + key,
        [$"LlmProviders:{key}:ApiKey"] = "k",
        [$"LlmProviders:{key}:AnthropicBaseUrl"] = "http://127.0.0.1:1",
        [$"LlmProviders:{key}:Accounts:0:Id"] = "2",
        [$"LlmProviders:{key}:Accounts:0:ApiKey"] = "sk-2",
    };

    // Аккаунт пула — тем же конфигом, что и в бою: «quota» разрешена живому ключу.
    private static Dictionary<string, string?> PoolKey(string key) => new() {
        [$"ClaudeSubscriptions:{key}:DisplayName"] = key,
        [$"ClaudeSubscriptions:{key}:OAuthToken"] = "t",
    };

    // Баланс без HTTP: свежий (дата пробы — сейчас) или отсутствующий.
    private sealed class FreshBalance(double value) : IProviderBalanceService
    {
        public LlmProviderConfig? GetSupported(string key) => null;
        public Task<ProviderBalance?> GetAsync(string key, CancellationToken ct) =>
            Task.FromResult<ProviderBalance?>(new ProviderBalance(true, "USD", value.ToString(System.Globalization.CultureInfo.InvariantCulture), DateTime.UtcNow));
        public IReadOnlyList<ProviderBalanceSnapshot> GetSnapshots(string key) => [];
    }

    private sealed class NoBalance : IProviderBalanceService
    {
        public LlmProviderConfig? GetSupported(string key) => null;
        public Task<ProviderBalance?> GetAsync(string key, CancellationToken ct) => Task.FromResult<ProviderBalance?>(null);
        public IReadOnlyList<ProviderBalanceSnapshot> GetSnapshots(string key) => [];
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
    public async Task Candidates_ПулПустой_ВходЕсть_КандидатClaudeЕсть()
    {
        // Р37: кандидат claude при пустом пуле живёт только при живом входе — здесь через
        // Claude:OAuthToken. Профиль CLI подменён пустым temp-каталогом (ClaudeUserProfileDir),
        // чтобы ветка профиля не прочитала реальный ~/.claude машины исполнителя
        var svc = Service([], extra: new() {
            ["Claude:OAuthToken"] = "t",
            ["ClaudeUserProfileDir"] = Path.Combine(_tempDir, "no-profile"),
        });

        var snapshot = await svc.GetSnapshotAsync(CancellationToken.None);

        snapshot.Candidates.Should().Contain(c => c.Kind == "subscription" && c.Key == "claude");
    }

    [Fact]
    public async Task Candidates_ПулПустой_ВходаНет_КандидатClaudeНеВыдаётся()
    {
        // Р37: без подписки пула, env-токена и входа профиля кандидат «Claude» рисовал бы
        // в панели квот карточку на стенде без подписки (замечание Андрея 08.12). Гасим
        // env на время теста (сохранение/восстановление) и подменяем профиль пустым
        // temp-каталогом: иначе машина с экспортированным токеном или живым ~/.claude
        // дала бы available=true, и тест был бы недетерминирован
        var saved = Environment.GetEnvironmentVariable("CLAUDE_CODE_OAUTH_TOKEN");
        Environment.SetEnvironmentVariable("CLAUDE_CODE_OAUTH_TOKEN", null);
        try
        {
            var svc = Service([], extra: new() {
                ["ClaudeUserProfileDir"] = Path.Combine(_tempDir, "no-profile"),
            });

            var snapshot = await svc.GetSnapshotAsync(CancellationToken.None);

            snapshot.Candidates.Should().NotContain(c => c.Kind == "subscription" && c.Key == "claude");
        }
        finally
        {
            Environment.SetEnvironmentVariable("CLAUDE_CODE_OAUTH_TOKEN", saved);
        }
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
        // Тот же баланс, денежный план без выбранной модели оплаты: режим совместимости
        // волны 1 не меняется — приоритет balance > manual держится здесь (при явной
        // подписке — следующий тест, там кошелёк не источник).
        var svc = Service([Plan(ProviderPlanKinds.Provider, "openrouter", ProviderPlanUnits.Money,
            limit: 100, remaining: 800)], balance: new FakeBalance());

        var status = (await svc.GetSnapshotAsync(CancellationToken.None)).Plans.Single();

        status.RemainingSource.Should().Be("balance");
        status.Remaining.Should().Be(50);
    }

    [Fact]
    public async Task ЯвнаяПодписка_КошелёкНеПодменяетОстатокПакета_ИЕгоРядНеТемпом()
    {
        // Вердикт F2 §3: «по подписке» описывает оплаченный пакет (лимит 500, ручной снимок
        // его остатка 320). Кошелёк аккаунта (42 USD и его ряд) не становится ни остатком
        // пакета, ни темпом расхода купленного периода. Мутация — снять условие
        // «scope.Model != Subscription» в useBalance: красный здесь на Remaining = 320
        // (было бы 42 source=balance) и на RateBasis = "spend" (было бы "balance").
        var today = DateOnly.FromDateTime(DateTime.UtcNow);
        // Два ключа — два сценария одного правила: один файл, вторая запись не конфликтует
        // с первой (новый план по занятому ключу — plan_conflict).
        var keys = new[] { "openrouter", "glm" };
        SeedBilling([.. keys.Select(k => (k, ProviderBillingModels.Subscription))]);
        var spend = new FakeSpendOf(keys, (-3, 10), (-2, 10));
        var wallet = new FakeBalanceWithHistory("USD", (-5, 400.0), (-1, 42.0));

        var withManual = Service(
            [Plan(ProviderPlanKinds.Provider, keys[0], ProviderPlanUnits.Money,
                limit: 500, remaining: 320, nextPayment: today.AddDays(10))], spend, balance: wallet);
        var status = (await withManual.GetSnapshotAsync(CancellationToken.None)).Plans.Single(p => p.Key == keys[0]);

        status.Model.Should().Be(ProviderBillingModels.Subscription);
        status.RemainingSource.Should().Be("manual", "ручной остаток пакета 320 не подменяется балансом 42");
        status.Remaining.Should().Be(320);
        status.RateBasis.Should().Be("spend", "ряд кошелька — не темп расхода купленного периода");
        status.RateDays.Should().Be(7, "окно темпа — своё, а не расстояние между точками кошелька");

        // Без ручного снимка остаток — расчёт по лимиту пакета: 500 − 20 расхода цикла,
        // а не цифра кошелька.
        var noManual = Service(
            [Plan(ProviderPlanKinds.Provider, keys[1], ProviderPlanUnits.Money,
                limit: 500, remaining: null, nextPayment: today.AddDays(10))], spend, balance: wallet);
        var computed = (await noManual.GetSnapshotAsync(CancellationToken.None)).Plans.Single(p => p.Key == keys[1]);
        computed.RemainingSource.Should().Be("computed");
        computed.Remaining.Should().BeApproximately(480.0, 1e-6, "500 − 20, а не 42 из кошелька");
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

    // === Квота по снимкам: прогноз окна (WindowPace) и факт утилизации ===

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
    public async Task Квота_ПрогнозПоТекущемуОкну_ФактИПроекция_ВердиктБезЦиклаНет()
    {
        var now = DateTime.UtcNow;
        var reset = now.AddDays(3);
        var prevReset = now.AddDays(-2); // завершённое окно (снимки внутри удержания usage — 8 дней)
        SeedUsageFile(
            ("sub-1", prevReset.AddHours(-100), 0.55, prevReset),
            ("sub-1", prevReset.AddHours(-75), 0.65, prevReset),
            ("sub-1", now.AddHours(-44), 0.10, reset),
            ("sub-1", now.AddHours(-30), 0.25, reset),
            ("sub-1", now.AddHours(-16), 0.45, reset),
            ("sub-1", now.AddHours(-2), 0.70, reset));
        var usage = new UsageService(Config()); // читает записанный файл
        var svc = Service([Plan(ProviderPlanKinds.Subscription, "sub-1", ProviderPlanUnits.Quota)], usage: usage);

        var status = (await svc.GetSnapshotAsync(CancellationToken.None)).Plans.Single();

        // Факт — последний снимок ЖИВОГО окна (0.70); данные сброшенного окна — история.
        status.WindowUsedPct.Should().BeApproximately(70.0, 1e-6);
        // Начало окна = сброс − 7 дней = Now − 4 дня: прошло 4/7 окна. Допуск 1e-3:
        // «сейчас» теста и UtcNow сервиса расходятся на миллисекунды выполнения.
        status.WindowPace.Should().NotBeNull();
        status.WindowPace!.ElapsedPct.Should().BeApproximately(4.0 / 7.0 * 100.0, 1e-3);
        status.WindowPace.ProjectedPct.Should().BeApproximately(70.0 / (4.0 / 7.0), 1e-3);
        status.WindowPace.CrossingAt.Should().NotBeNull("проекция > 100 — пересечение строго до сброса");
        // Вердикт — только просрочка/непродление: план не просрочен (оплата через 12 дней).
        status.Verdict.Should().Be(PlanVerdicts.NoForecast);
    }

    [Fact]
    public async Task Квота_ОкноТолькоНачалось_ФактЕстьПрогнозаНет()
    {
        var now = DateTime.UtcNow;
        // Сброс = Now + 6.9 дня: начало окна = Now − 0.1 дня (2.4 ч назад) — прошло
        // ~1.4 % окна < MinElapsedShare (0.10): темп не считается, факт есть.
        SeedUsageFile(("sub-1", now.AddHours(-2), 0.70, now.AddDays(6.9)));
        var usage = new UsageService(Config());
        var svc = Service([Plan(ProviderPlanKinds.Subscription, "sub-1", ProviderPlanUnits.Quota)], usage: usage);

        var status = (await svc.GetSnapshotAsync(CancellationToken.None)).Plans.Single();

        status.WindowUsedPct.Should().BeApproximately(70.0, 1e-6);
        status.WindowPace.Should().BeNull("окно только началось — темп не считается");
        status.Verdict.Should().Be(PlanVerdicts.NoForecast);
    }

    [Fact]
    public async Task Квота_ПросрочкаЧитается_ПрогнозОкнаНеЗависитОтОплаты() {
        // Просрочка — единственный вердикт квоты наряду с непродлением; прогноз окна
        // от даты оплаты не зависит (недельное окно оплата не обнуляет).
        var now = DateTime.UtcNow;
        var today = DateOnly.FromDateTime(now);
        var payDate = today.AddDays(-1); // просроченный недельный цикл [today−8, today−1)
        SeedUsageFile(
            // Завершённое окно (сброс 6 ч назад): его данные — история, не текущее окно.
            ("sub-1", now.AddHours(-14), 0.90, now.AddHours(-6)),
            ("sub-1", now.AddHours(-10), 0.70, now.AddHours(-6)),
            // Текущее окно (несброшенное): три точки — прогноз считается как есть.
            ("sub-1", now.AddHours(-10), 0.30, now.AddDays(1)),
            ("sub-1", now.AddHours(-6), 0.50, now.AddDays(1)),
            ("sub-1", now.AddHours(-2), 0.70, now.AddDays(1)));
        var usage = new UsageService(Config());
        var svc = Service([Plan(ProviderPlanKinds.Subscription, "sub-1", ProviderPlanUnits.Quota,
            nextPayment: payDate, period: ProviderPlanPeriods.Week)], usage: usage);

        var status = (await svc.GetSnapshotAsync(CancellationToken.None)).Plans.Single();

        // Просрочка читается и у квоты — вердикт тот же, что раньше.
        status.Verdict.Should().Be(PlanVerdicts.Overdue);
        // Факт — последний снимок живого окна; прогноз есть и при просрочке.
        status.WindowUsedPct.Should().BeApproximately(70.0, 1e-6);
        status.WindowPace.Should().NotBeNull();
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

        // План вида provider прогноза окна и факта утилизации не получает.
        status.WindowPace.Should().BeNull();
        status.WindowUsedPct.Should().BeNull();
    }

    [Fact]
    public void КвотаХвост1_ПровайдерСнимкамиSevenDay_ПрогнозаОкнаНет()
    {
        // Оборона от ЛЕГАСИ-записи provider+quota в сторе — извне ветка недостижима: пару
        // режут матрица единиц (ProviderBillingResolver.cs:141-147 — круг провайдера без
        // quota) и HasValidKindUnitPair (ProviderPlanStore.cs:115), а реальный путь
        // GetSnapshotAsync до WithQuota вообще не доводит провайдера с квотой. Тест зовёт
        // internal напрямую намеренно: защита живая, но наблюдаемого поведения не меняет.
        // Прогноз окна строится ТОЛЬКО по подпискам: у провайдера он живёт лишь в окнах
        // карточки баланса (ProviderQuotaWindow.Forecast) — иначе два источника окна
        // у одного провайдера.
        var now = DateTime.UtcNow;
        var snapshots = new Dictionary<string, List<UsageSnapshot>>
        {
            ["glm"] =
            [
                new UsageSnapshot(now.AddHours(-18), "seven_day", 0.10, "allowed", false,
                    now.AddDays(3).ToString("o"), SubscriptionKey: "glm"),
                new UsageSnapshot(now.AddHours(-2), "seven_day", 0.70, "allowed", false,
                    now.AddDays(3).ToString("o"), SubscriptionKey: "glm"),
            ],
        };
        var today = DateOnly.FromDateTime(now);

        var providerStatus = ProviderPlanService.WithQuota(
            new PlanStatus { Kind = ProviderPlanKinds.Provider, Key = "glm", DisplayName = "glm" },
            new ProviderPlan { Kind = ProviderPlanKinds.Provider, Key = "glm", Unit = ProviderPlanUnits.Quota },
            today, null, snapshots);
        providerStatus.WindowPace.Should().BeNull("у провайдера окно строится только в карточке баланса");
        providerStatus.WindowUsedPct.Should().BeNull();

        // Контроль: те же снимки под подпиской прогноз дают — null выше от ограничения,
        // а не от отсутствия данных.
        var subStatus = ProviderPlanService.WithQuota(
            new PlanStatus { Kind = ProviderPlanKinds.Subscription, Key = "glm", DisplayName = "glm" },
            new ProviderPlan { Kind = ProviderPlanKinds.Subscription, Key = "glm", Unit = ProviderPlanUnits.Quota },
            today, null, snapshots);
        subStatus.WindowPace.Should().NotBeNull();
        subStatus.WindowUsedPct.Should().BeApproximately(70.0, 1e-6);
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

    // === Матрица «модель оплаты × единица» (разрез d4041b9b §2) ===

    [Fact]
    public async Task Матрица_НовыйПланБезВыбраннойМодели_НеЗаводится_СВыбранной_Заводится() {
        var extra = PaidKey("deepseek");
        var svc = Service([], extra: extra);

        // Без выбора: дефолта нет и «все кроме DeepSeek» нет — новый план не пишется.
        svc.TryUpsert(Plan(ProviderPlanKinds.Provider, "deepseek", nextPayment: DateOnly.FromDateTime(DateTime.UtcNow.AddDays(10))),
            null, null, out var noModel).Should().BeFalse();
        noModel.Should().Be(ProviderBillingResolver.ReasonModelRequired);
        svc.TryUpsert(Plan(ProviderPlanKinds.Provider, "deepseek", ProviderPlanUnits.Tokens, limit: 1000), null, null, out _)
            .Should().BeFalse();
        StoreNow().All.Should().BeEmpty("отказ — ничего не записано");

        // Выбор админа (та же запись стора, что делает PUT настройки) — и план пишется.
        SeedBilling(("deepseek", ProviderBillingModels.Subscription));
        var withModel = Service([], extra: extra);
        withModel.TryUpsert(Plan(ProviderPlanKinds.Provider, "deepseek", ProviderPlanUnits.Tokens, limit: 1000),
            null, ModelV, out var err).Should().BeTrue();
        err.Should().BeNull();
        StoreNow().Find(ProviderPlanKinds.Provider, "deepseek")!.Unit.Should().Be(ProviderPlanUnits.Tokens);
    }

    [Fact]
    public async Task Матрица_РасходТолькоДеньги_ТокеныИЗапросыОтвергнуты_БезАвтоконвертации() {
        SeedBilling(("deepseek", ProviderBillingModels.Usage));
        var svc = Service([], extra: PaidKey("deepseek"));

        var snapshot = await svc.GetSnapshotAsync(CancellationToken.None);
        var cand = snapshot.Candidates.Single(c => c.Key == "deepseek");
        cand.Model.Should().Be(ProviderBillingModels.Usage);
        cand.ModelVersion.Should().Be(new DateTime(2026, 12, 1, 12, 0, 0, DateTimeKind.Utc));
        cand.AllowedUnits.Should().BeEquivalentTo([ProviderPlanUnits.Money]);

        svc.TryUpsert(UsagePlan("deepseek"), null, ModelV, out _).Should().BeTrue();
        // Единица вне матрицы выбранной модели — отказ с причиной, а не перевод денег в токены.
        svc.TryUpsert(new ProviderPlan {
            Kind = ProviderPlanKinds.Provider, Key = "deepseek", Unit = ProviderPlanUnits.Tokens,
            Limit = 1000, UpdatedAt = new DateTime(2026, 12, 1, 12, 0, 0, DateTimeKind.Utc),
        }, StoreNow().Find(ProviderPlanKinds.Provider, "deepseek")!.UpdatedAt, ModelV, out var err).Should().BeFalse();
        err.Should().Be(ProviderBillingResolver.ReasonUnitNotAllowed);
        StoreNow().Find(ProviderPlanKinds.Provider, "deepseek")!.Unit.Should().Be(ProviderPlanUnits.Money);
    }

    [Fact]
    public async Task Матрица_ПодпискаПровайдера_ДеньгиТокеныЗапросы_КвотаНикогда() {
        SeedBilling(("deepseek", ProviderBillingModels.Subscription));
        var svc = Service([], extra: PaidKey("deepseek"));

        var cand = (await svc.GetSnapshotAsync(CancellationToken.None)).Candidates.Single(c => c.Key == "deepseek");
        cand.AllowedUnits.Should().BeEquivalentTo(
            ProviderPlanUnits.Money, ProviderPlanUnits.Tokens, ProviderPlanUnits.Requests);

        var today = DateOnly.FromDateTime(DateTime.UtcNow);
        svc.TryUpsert(Plan(ProviderPlanKinds.Provider, "deepseek", ProviderPlanUnits.Requests,
            nextPayment: today.AddDays(10), limit: 500), null, ModelV, out _).Should().BeTrue();
        // provider+quota не имеет режима ни при какой модели (вердикт F1 §6) — текст отказа
        // тот же, что был до волны 2: идентичность раньше матрицы.
        svc.TryUpsert(Plan(ProviderPlanKinds.Provider, "deepseek", ProviderPlanUnits.Quota,
            nextPayment: today.AddDays(10)), StoreNow().Find(ProviderPlanKinds.Provider, "deepseek")!.UpdatedAt,
            ModelV, out var err).Should().BeFalse();
        err.Should().Be(ProviderPlanStore.KindUnitPairError);
    }

    [Fact]
    public async Task МодельПодписки_БезДатыИПериода_ПричинаНеполногоНабора_БезПрогнозаИБезЗакрытия() {
        // «По расходу → подписка»: сохранённых условий нет — «Проверьте дату, сумму и лимит
        // подписки», без прогноза и без напоминания до проверки (разрез d4041b9b §3).
        SeedBilling(("d1", ProviderBillingModels.Subscription));
        var svc = Service([UsagePlan("d1", limit: 100)], null, balance: new FreshBalance(40));

        var status = (await svc.GetSnapshotAsync(CancellationToken.None)).Plans.Single();
        status.Model.Should().Be(ProviderBillingModels.Subscription);
        status.RequiresConfirmation.Should().BeTrue();
        status.Reason.Should().Be(ProviderBillingResolver.ReasonCycleIncomplete);
        status.Verdict.Should().BeNull();
        status.Remaining.Should().BeNull();

        var (ok, err) = await svc.TryClosePeriodAsync(ProviderPlanKinds.Provider, "d1",
            status.UpdatedAt, ModelV, CancellationToken.None);
        ok.Should().BeFalse();
        err.Should().Be(ProviderPlanService.CloseNotAllowedError);
    }

    [Fact]
    public async Task КлючВыбыл_ПланВиденБезПрогноза_ИБезЗакрытия() {
        var today = DateOnly.FromDateTime(DateTime.UtcNow);
        // План был, провайдер из каталога ушёл: строка остаётся видимой, расчёта нет.
        var svc = Service([Plan(ProviderPlanKinds.Provider, "gone-provider", nextPayment: today.AddDays(10), remaining: 50)],
            seedPlanKeys: false);

        var status = (await svc.GetSnapshotAsync(CancellationToken.None)).Plans.Single();
        status.HasPlan.Should().BeTrue();
        status.RequiresConfirmation.Should().BeTrue();
        status.Reason.Should().Be(ProviderBillingResolver.ReasonKeyGone);
        status.Verdict.Should().BeNull("активной проекции нет");
        status.Remaining.Should().BeNull();
        status.EtaDate.Should().BeNull();

        var (ok, err) = await svc.TryClosePeriodAsync(ProviderPlanKinds.Provider, "gone-provider",
            status.UpdatedAt, null, CancellationToken.None);
        ok.Should().BeFalse();
        err.Should().Be(ProviderPlanService.CloseNotAllowedError);
        StoreNow().Find(ProviderPlanKinds.Provider, "gone-provider")!.NextPaymentDate.Should().Be(today.AddDays(10));
        StoreNow().Find(ProviderPlanKinds.Provider, "gone-provider")!.ClosedPeriods.Should().BeEmpty();
    }

    [Fact]
    public async Task РасходСОстаткомПрежнейДаты_НиЗакрытияНиЦиклаНет() {
        var today = DateOnly.FromDateTime(DateTime.UtcNow);
        // Прежний датированный план, затем провайдеру выбрана модель «по расходу»: сохранённые
        // дата, период и сумма хранятся, но платёжным циклом не считаются — ни закрытия
        // периода, ни напоминания к ним не применяется (разрез d4041b9b §3). Мутация
        // «hasCycle не учитывает модель» делает этот тест красным: close прошёл бы.
        SeedBilling(("d1", ProviderBillingModels.Usage));
        var svc = Service([Plan(ProviderPlanKinds.Provider, "d1", nextPayment: today.AddDays(1), remaining: 50)]);

        var status = (await svc.GetSnapshotAsync(CancellationToken.None)).Plans.Single();
        status.Model.Should().Be(ProviderBillingModels.Usage);
        status.NextPaymentDate.Should().Be(today.AddDays(1), "условия прежнего цикла сохранены, а не стёрты");
        status.RequiresConfirmation.Should().BeFalse("это полный режим расхода, а не поломка набора");
        status.Remaining.Should().Be(50, "режим работает: остаток читается, а не «проекции нет»");

        var (ok, err) = await svc.TryClosePeriodAsync(ProviderPlanKinds.Provider, "d1",
            status.UpdatedAt, ModelV, CancellationToken.None);
        ok.Should().BeFalse();
        err.Should().Be(ProviderPlanService.CloseNotAllowedError);
        StoreNow().Find(ProviderPlanKinds.Provider, "d1")!.NextPaymentDate.Should().Be(today.AddDays(1),
            "отказ не сдвигает дату");
        StoreNow().Find(ProviderPlanKinds.Provider, "d1")!.ClosedPeriods.Should().BeEmpty();
    }

    [Fact]
    public async Task ДваТочныхКлючаClaude_РазныеОкна_НеСмешиваются() {
        var now = DateTime.UtcNow;
        var reset = now.AddDays(3);
        var prevReset = now.AddDays(-2);
        // Два аккаунта, два порядка утилизации: средний и окно каждого — свои.
        SeedUsageFile(
            ("sub-1", prevReset.AddHours(-100), 0.55, prevReset),
            ("sub-1", prevReset.AddHours(-75), 0.65, prevReset),
            ("sub-1", prevReset.AddHours(-50), 0.75, prevReset),
            ("sub-1", prevReset.AddHours(-25), 0.80, prevReset),
            ("sub-1", now.AddHours(-44), 0.10, reset),
            ("sub-1", now.AddHours(-30), 0.25, reset),
            ("sub-1", now.AddHours(-16), 0.45, reset),
            ("sub-2", prevReset.AddHours(-100), 0.20, prevReset),
            ("sub-2", prevReset.AddHours(-75), 0.30, prevReset),
            ("sub-2", prevReset.AddHours(-50), 0.35, prevReset),
            ("sub-2", prevReset.AddHours(-25), 0.40, prevReset),
            ("sub-2", now.AddHours(-44), 0.05, reset),
            ("sub-2", now.AddHours(-30), 0.08, reset),
            ("sub-2", now.AddHours(-16), 0.12, reset));
        var usage = new UsageService(Config());
        // Оба ключа — живые аккаунты пула (их заводит сам хелпер: без связи с пулом
        // квотный план был бы «выбывшим»).
        var svc = Service([
            Plan(ProviderPlanKinds.Subscription, "sub-1", ProviderPlanUnits.Quota),
            Plan(ProviderPlanKinds.Subscription, "sub-2", ProviderPlanUnits.Quota),
        ], usage: usage);

        var snapshot = await svc.GetSnapshotAsync(CancellationToken.None);
        var a = snapshot.Plans.Single(p => p.Key == "sub-1");
        var b = snapshot.Plans.Single(p => p.Key == "sub-2");

        a.RequiresConfirmation.Should().BeFalse("живой ключ пула");
        // Факт и прогноз — по снимкам СВОЕГО ключа: чужие окна не подмешиваются.
        a.WindowUsedPct.Should().BeApproximately(45.0, 1e-6);
        b.WindowUsedPct.Should().BeApproximately(12.0, 1e-6);
        a.WindowPace.Should().NotBeNull();
        b.WindowPace.Should().NotBeNull();
    }

    // === Режим «по расходу»: цикла нет (разрез d4041b9b §2) ===

    // Ридер расхода по датам для конкретного ключа (сумма — только за запрошенный диапазон).
    // Ридер расхода по датам для одного или нескольких ключов: одинаковый дневный ряд для
    // каждого (тест различает источники остатка, а не провайдеров). Сумма возвращается
    // только за даты запрошенного диапазона (включительно — контракт ридера).
    private sealed class FakeSpendOf(string[] providers, params (int OffsetFromToday, double Usd)[] byDay)
        : ISpendProviderReader {
        public IReadOnlyList<ProviderSpendBucket> SpendByProvider(DateOnly from, DateOnly to) {
            var today = DateOnly.FromDateTime(DateTime.UtcNow);
            return [.. providers.SelectMany(p => byDay
                .Where(d => { var day = today.AddDays(d.OffsetFromToday); return day >= from && day <= to; })
                .Select(d => new ProviderSpendBucket(p, 0, 0, 0, 0, d.Usd, 0, 0, 0, 0)))];
        }
    }

    private ProviderPlanStore StoreNow() => new ProviderPlanStore(Config());

    [Fact]
    public async Task Расход_ТриИсточникаОстатка_ВУказанномПорядке_БезСуммирования() {
        var today = DateOnly.FromDateTime(DateTime.UtcNow);
        var keys = new[] { "d1", "d2", "d3" };
        SeedBilling([.. keys.Select(k => (k, ProviderBillingModels.Usage))]);
        var spend = new FakeSpendOf(keys, (-9, 3), (-8, 3), (-7, 3), (-6, 3), (-5, 3), (-4, 3), (-3, 3), (-2, 3), (-1, 3));

        // 1. Свежий совместимый баланс — он остаток; расход к нему не прибавляется.
        var byBalance = Service([UsagePlan("d1", limit: 100, limitFrom: today.AddDays(-10))], spend,
            balance: new FreshBalance(40));
        var s1 = (await byBalance.GetSnapshotAsync(CancellationToken.None)).Plans.Single(p => p.Key == "d1");
        s1.Model.Should().Be(ProviderBillingModels.Usage);
        s1.NextPaymentDate.Should().BeNull("режима оплаты здесь нет вовсе");
        s1.RemainingSource.Should().Be("balance");
        s1.Remaining.Should().Be(40);

        // 2. Баланса нет — снимок остатка с датой.
        var bySnapshot = Service([UsagePlan("d2", limit: 100, limitFrom: today.AddDays(-10),
            remaining: 50, remainingAsOf: today.AddDays(-1))], spend, balance: new NoBalance());
        var s2 = (await bySnapshot.GetSnapshotAsync(CancellationToken.None)).Plans.Single(p => p.Key == "d2");
        s2.RemainingSource.Should().Be("manual");
        s2.Remaining.Should().Be(50);

        // 3. Ни баланса, ни снимка — лимит минус покрытый расход с даты начала.
        var byComputed = Service([UsagePlan("d3", limit: 100, limitFrom: today.AddDays(-10))], spend,
            balance: new NoBalance());
        var s3 = (await byComputed.GetSnapshotAsync(CancellationToken.None)).Plans.Single(p => p.Key == "d3");
        s3.RemainingSource.Should().Be("computed");
        s3.Remaining.Should().BeApproximately(73.0, 1e-6, "100 − 9×3, с даты начала и до сегодня");
    }

    [Fact]
    public async Task Расход_ЧужаяВалютаИПросроченныйСнимок_ЛожнойДатыНет() {
        var today = DateOnly.FromDateTime(DateTime.UtcNow);
        var keys = new[] { "d1", "d2" };
        SeedBilling([.. keys.Select(k => (k, ProviderBillingModels.Usage))]);

        // Кошелёк в другой валюте — не деньги плана: сумм нет и вымышленных нет.
        var foreign = Service([UsagePlan("d1", limit: 100, limitFrom: today.AddDays(-10), currency: "USD")],
            new FakeSpendOf(keys, (-3, 10), (-2, 10)),
            balance: new FakeBalanceWithHistory("RUB", (-3, 7000.0), (-1, 6000.0)));
        var sf = (await foreign.GetSnapshotAsync(CancellationToken.None)).Plans.Single(p => p.Key == "d1");
        sf.Verdict.Should().Be(PlanVerdicts.CurrencyMismatch);
        sf.Remaining.Should().BeNull();
        sf.EtaDate.Should().BeNull();

        // Просроченный снимок (40 дней) — не сегодняшний: даже с наблюдаемым темпом даты
        // из него не выдумываем, и остатка он не даёт.
        var stale = Service([UsagePlan("d2", limit: null, remaining: 20, remainingAsOf: today.AddDays(-40))],
            new FakeSpendOf(keys, (-3, 10), (-2, 10)), balance: new NoBalance());
        var ss = (await stale.GetSnapshotAsync(CancellationToken.None)).Plans.Single(p => p.Key == "d2");
        ss.RemainingSource.Should().NotBe("manual", "снимок старше порога не источник остатка");
        ss.Remaining.Should().BeNull();
        ss.EtaDate.Should().BeNull("от старой цифры как от сегодняшней не считаем");
    }

    [Fact]
    public async Task Расход_20USDПри10ВДень_ДваДня_Ноль_ИсчерпанНезависимоОтТемпа() {
        var today = DateOnly.FromDateTime(DateTime.UtcNow);
        var keys = new[] { "d1", "d2", "d3" };
        SeedBilling([.. keys.Select(k => (k, ProviderBillingModels.Usage))]);

        // Без наблюдения расхода темпа нет — и даты нет, хотя остаток известен.
        var noRate = Service([UsagePlan("d1", limit: 100)], null, balance: new FreshBalance(20));
        var s0r = (await noRate.GetSnapshotAsync(CancellationToken.None)).Plans.Single(p => p.Key == "d1");
        s0r.Remaining.Should().Be(20);
        s0r.EtaDate.Should().BeNull();

        // Темп по окну наблюдения (не шире его; для лимита — не раньше его базы): базой
        // служит вчера → 20 USD за два дня = 10 USD/день → остатка на два дня.
        var withRate = Service([UsagePlan("d2", limit: 100, limitFrom: today.AddDays(-1))],
            new FakeSpendOf(keys, (-1, 10), (0, 10)), balance: new FreshBalance(20));
        var s2 = (await withRate.GetSnapshotAsync(CancellationToken.None)).Plans.Single(p => p.Key == "d2");
        s2.Verdict.Should().Be(PlanVerdicts.ExhaustBeforePayment);
        s2.EtaDate.Should().Be(today.AddDays(2), "20 USD при 10 USD/день — два дня, без сравнения с оплатой");
        s2.RateDays.Should().Be(2);

        // Ноль — исчерпание независимо от темпа: ни наблюдения, ни даты не нужно.
        var zero = Service([UsagePlan("d3", limit: 100)], null, balance: new FreshBalance(0));
        var s0 = (await zero.GetSnapshotAsync(CancellationToken.None)).Plans.Single(p => p.Key == "d3");
        s0.Verdict.Should().Be(PlanVerdicts.ExhaustBeforePayment);
        s0.EtaDate.Should().Be(today);
    }

    [Fact]
    public async Task Расход_ДатыОплатыИПериодаНет_ИПросрочкиТожеНет_ИБезПятисотПриВыключенномРасходе() {
        var extra = PaidKey("deepseek");
        SeedBilling(("deepseek", ProviderBillingModels.Usage));
        var svc = Service([UsagePlan("deepseek", limit: null, remaining: null)], null, extra: extra,
            balance: new NoBalance());

        var status = (await svc.GetSnapshotAsync(CancellationToken.None)).Plans.Single();
        status.NextPaymentDate.Should().BeNull();
        status.Period.Should().BeNull();
        status.Verdict.Should().Be(PlanVerdicts.AnalyticsOff, "нечем мерить — честный статус, не 500");

        var (ok, err) = await svc.TryClosePeriodAsync(ProviderPlanKinds.Provider, "deepseek",
            status.UpdatedAt, ModelV, CancellationToken.None);
        ok.Should().BeFalse("режима расхода «оплачено — новый период» не касается");
        err.Should().Be(ProviderPlanService.CloseNotAllowedError);
    }

    // === Конкурентность записи и закрытия по версии настройки ===

    [Fact]
    public async Task Put_СУстаревшейВерсиейМодели_КонфликтБезЗаписи_САктуальной_Проходит() {
        SeedBilling(("deepseek", ProviderBillingModels.Subscription));
        var svc = Service([], extra: PaidKey("deepseek"));
        var today = DateOnly.FromDateTime(DateTime.UtcNow);
        var staleModel = new DateTime(2026, 11, 1, 12, 0, 0, DateTimeKind.Utc);

        svc.TryUpsert(Plan(ProviderPlanKinds.Provider, "deepseek", nextPayment: today.AddDays(10)),
            null, staleModel, out var err).Should().BeFalse();
        err.Should().Be(ProviderBillingStore.ConflictError);
        StoreNow().All.Should().BeEmpty();

        svc.TryUpsert(Plan(ProviderPlanKinds.Provider, "deepseek", nextPayment: today.AddDays(10)),
            null, ModelV, out _).Should().BeTrue();
    }

    [Fact]
    public async Task ClosePeriod_КогдаМодельСмениласьМеждуРасчётомИЗаписью_КонфликтБезСдвигаДатыИИстории() {
        var today = DateOnly.FromDateTime(DateTime.UtcNow);
        var modelV = new DateTime(2026, 12, 1, 12, 0, 0, DateTimeKind.Utc);
        var config = Config(PaidKey("deepseek"));
        var store = new ProviderPlanStore(config);
        store.TryUpsert(Plan(ProviderPlanKinds.Provider, "deepseek", nextPayment: today.AddDays(10), remaining: 50),
            null, out _).Should().BeTrue();
        var billingStore = new ProviderBillingStore(config);
        billingStore.TrySet(new ProviderBilling { Key = "deepseek", Model = ProviderBillingModels.Subscription, UpdatedAt = modelV },
            null, out _).Should().BeTrue();

        var providers = new LlmProviderRegistry(config);
        var pool = new ClaudeSubscriptionPool(config);
        var resolver = new ProviderBillingResolver(billingStore, providers, pool, config);
        var planVersion = store.Find(ProviderPlanKinds.Provider, "deepseek")!.UpdatedAt;
        // Прогноз перед закрытием при явной подписке кошелёк не зовёт (вердикт F2 §3), поэтому
        // данные, которых ждёт операция, — расход: ридер обращения 1 меняет модель ровно в
        // этом ожидании. Окно гонки от этого не меняется.
        var svc = new ProviderPlanService(store, providers, pool,
            new NoBalance(), new UsageService(config), billing: resolver,
            availability: new LlmProviderAvailability(providers, pool, config),
            spendReader: new SpendThatSwitchesModel(billingStore, "deepseek", ProviderBillingModels.Usage,
                modelV.AddMinutes(1), modelV, onCall: 1));

        var file = Path.Combine(_tempDir, "provider-plans.json");
        var before = File.ReadAllText(file);

        // Версия клиента — та, с которой читался экран; пока сервер ждал данные, модель
        // сменили. Это ловит повторная сверка после ожидания данных: устаревший контекст
        // отвечает конфликтом, а не текущим состоянием (мутация «убрать вторую сверку» —
        // здесь красный отказ plan_close_not_allowed вместо billing_conflict).
        var (ok, err) = await svc.TryClosePeriodAsync(ProviderPlanKinds.Provider, "deepseek", planVersion, modelV,
            CancellationToken.None);
        ok.Should().BeFalse();
        err.Should().Be(ProviderBillingStore.ConflictError);

        var after = StoreNow().Find(ProviderPlanKinds.Provider, "deepseek")!;
        after.NextPaymentDate.Should().Be(today.AddDays(10), "дата не сдвинута");
        after.ClosedPeriods.Should().BeEmpty("история не пополнена");
        File.ReadAllText(file).Should().Be(before, "отказ — файл планов не тронут");
    }

    // Баланс с рядом цикла (≥2 точек в USD, без пополнения): при явной модели «по подписке»
    // он не зовётся вовсе (вердикт F2 §3) — темп берётся из ридера расхода, и тот обращается
    // дважды: прогноз перед операцией и измерение закрываемого цикла, ровно после последней
    // сверки сервиса и до записи.
    private sealed class BalanceWithCycleRate : IProviderBalanceService {
        public LlmProviderConfig? GetSupported(string key) => null;
        public Task<ProviderBalance?> GetAsync(string key, CancellationToken ct) =>
            Task.FromResult<ProviderBalance?>(new ProviderBalance(true, "USD", "50", DateTime.UtcNow));
        public IReadOnlyList<ProviderBalanceSnapshot> GetSnapshots(string key) {
            var now = DateTime.UtcNow;
            return [
                new ProviderBalanceSnapshot(now.AddDays(-2), 60.0, "USD"),
                new ProviderBalanceSnapshot(now.AddDays(-1), 50.0, "USD"),
            ];
        }
    }

    // Ридер расхода, меняющий модель оплаты в момент измерения: ровно то, что случается
    // в бою между последней сверкой сервиса и записью стора (пункт 4 финала F2).
    // Обращений ровно два: первое — прогноз перед операцией, второе — измерение закрываемого
    // цикла, последний шаг перед записью. onCall выбирает, в каком из них меняют модель:
    // в первом — это ловит вторая сверка сервиса, во втором — только гейт стора.
    private sealed class SpendThatSwitchesModel(
        ProviderBillingStore billing, string key, string newModel, DateTime newVersion,
        DateTime currentVersion, int onCall = 2)
        : ISpendProviderReader {
        private int calls;
        public IReadOnlyList<ProviderSpendBucket> SpendByProvider(DateOnly from, DateOnly to) {
            if (++calls == onCall)
                billing.TrySet(new ProviderBilling { Key = key, Model = newModel, UpdatedAt = newVersion },
                    currentVersion, out _).Should().BeTrue();
            return [];
        }
    }

    [Fact]
    public async Task ClosePeriod_СменаМоделиПослеСверкиПередГейтомЗаписи_КонфликтБезЧастичнойЗаписи() {
        var today = DateOnly.FromDateTime(DateTime.UtcNow);
        var modelV = new DateTime(2026, 12, 1, 12, 0, 0, DateTimeKind.Utc);
        var config = Config(PaidKey("deepseek"));
        var store = new ProviderPlanStore(config);
        store.TryUpsert(Plan(ProviderPlanKinds.Provider, "deepseek", nextPayment: today.AddDays(10), remaining: 50),
            null, out _).Should().BeTrue();
        var billingStore = new ProviderBillingStore(config);
        billingStore.TrySet(new ProviderBilling { Key = "deepseek", Model = ProviderBillingModels.Subscription, UpdatedAt = modelV },
            null, out _).Should().BeTrue();

        var providers = new LlmProviderRegistry(config);
        var pool = new ClaudeSubscriptionPool(config);
        var resolver = new ProviderBillingResolver(billingStore, providers, pool, config);
        var planVersion = store.Find(ProviderPlanKinds.Provider, "deepseek")!.UpdatedAt;
        var svc = new ProviderPlanService(store, providers, pool,
            new BalanceWithCycleRate(), new UsageService(config), billing: resolver,
            availability: new LlmProviderAvailability(providers, pool, config),
            spendReader: new SpendThatSwitchesModel(billingStore, "deepseek",
                ProviderBillingModels.Usage, modelV.AddMinutes(1), modelV));

        var file = Path.Combine(_tempDir, "provider-plans.json");
        var before = File.ReadAllText(file);

        // Версия клиента актуальна на момент начала операции; модель меняют в измерении
        // закрываемого цикла — после обеих сверок сервиса и до записи стора. Это окно
        // закрывает только гейт стора под его замом (вердикт F2 §4): мутация «снять гейт
        // версии из стора» даёт здесь Ok=true и сдвинутую дату.
        var (ok, err) = await svc.TryClosePeriodAsync(ProviderPlanKinds.Provider, "deepseek",
            planVersion, modelV, CancellationToken.None);
        ok.Should().BeFalse("смена модели между сверкой и записью обязана останавливать операцию");
        err.Should().Be(ProviderBillingStore.ConflictError);

        var after = StoreNow().Find(ProviderPlanKinds.Provider, "deepseek")!;
        after.NextPaymentDate.Should().Be(today.AddDays(10), "дата не сдвинута");
        after.ClosedPeriods.Should().BeEmpty("история не пополнена");
        File.ReadAllText(file).Should().Be(before, "отказ — файл планов не тронут");
    }

    // === Круг единиц, прогресс периода и сигнал (шаг Б1) ===

    [Fact]
    public async Task AllowedUnits_ПровайдерБезВыбораМодели_КругВолны1() {
        // Без записи настройки статус несёт прежний круг волны 1 (money/tokens/requests):
        // та же матрица резолвера, что проверяет запись, — второй копии в ответе нет.
        var svc = Service([Plan(ProviderPlanKinds.Provider, "deepseek")]);

        var snapshot = await svc.GetSnapshotAsync(CancellationToken.None);

        snapshot.Plans.Should().ContainSingle(p => p.Key == "deepseek").Which.AllowedUnits
            .Should().BeEquivalentTo(
                ProviderPlanUnits.Money, ProviderPlanUnits.Tokens, ProviderPlanUnits.Requests);
    }

    [Fact]
    public async Task AllowedUnits_МодельUsage_ТолькоДеньги() {
        // Запись настройки — до создания сервиса: резолвер читает её из того же диска.
        SeedBilling(("deepseek", ProviderBillingModels.Usage));
        var svc = Service([Plan(ProviderPlanKinds.Provider, "deepseek")]);

        var snapshot = await svc.GetSnapshotAsync(CancellationToken.None);

        snapshot.Plans.Should().ContainSingle().Which.AllowedUnits
            .Should().Equal(ProviderPlanUnits.Money);
    }

    [Fact]
    public async Task AllowedUnits_Подписка_ТолькоQuota() {
        var svc = Service([Plan(ProviderPlanKinds.Subscription, "sub-1", unit: ProviderPlanUnits.Quota)]);

        var snapshot = await svc.GetSnapshotAsync(CancellationToken.None);

        snapshot.Plans.Should().ContainSingle().Which.AllowedUnits
            .Should().Equal(ProviderPlanUnits.Quota);
    }

    [Fact]
    public async Task PeriodElapsedPct_ДатированныйЦикл_КалендарныеПроценты() {
        var today = DateOnly.FromDateTime(DateTime.UtcNow);
        var pay = today.AddDays(12);
        var svc = Service([Plan(ProviderPlanKinds.Provider, "deepseek", nextPayment: pay)]);

        var snapshot = await svc.GetSnapshotAsync(CancellationToken.None);

        // Та же календарная арифметика PlanCycle: [оплата − месяц, оплата), доли — проценты.
        var start = pay.AddMonths(-1);
        var expected = 100.0 * (today.DayNumber - start.DayNumber) / (pay.DayNumber - start.DayNumber);
        var pct = snapshot.Plans.Should().ContainSingle().Which.PeriodElapsedPct;
        pct.Should().NotBeNull("датированный цикл есть");
        pct!.Value.Should().BeApproximately(expected, 1e-9);
        pct.Should().BeInRange(0.0, 100.0);
    }

    [Fact]
    public async Task PeriodElapsedPct_РежимРасхода_Null() {
        // Цикла у режима расхода нет вовсе — прогресс не выдумывается (null, не ноль).
        var svc = Service([UsagePlan("deepseek", remaining: 50)]);

        var snapshot = await svc.GetSnapshotAsync(CancellationToken.None);

        snapshot.Plans.Should().ContainSingle().Which.PeriodElapsedPct.Should().BeNull();
    }

    [Fact]
    public async Task Signal_ПостПроходПоГотовомуСтатусу_КвотаБезСнимков_Info() {
        // Сигнал считается ОДНИМ пост-проходом GetSnapshotAsync: квота живого плана без
        // снимков даёт info/no_snapshot на готовом статусе (не в ветке WithQuota).
        var svc = Service([Plan(ProviderPlanKinds.Subscription, "sub-1", unit: ProviderPlanUnits.Quota)]);

        var snapshot = await svc.GetSnapshotAsync(CancellationToken.None);

        snapshot.Plans.Should().ContainSingle().Which.Signal
            .Should().Be(new PlanSignal(PlanSignal.ToneInfo, PlanSignal.NoSnapshot));
    }

    [Fact]
    public async Task Signal_ПросрочкаОплаты_Risk() {
        var today = DateOnly.FromDateTime(DateTime.UtcNow);
        var svc = Service([Plan(ProviderPlanKinds.Provider, "deepseek",
            nextPayment: today.AddDays(-1), remaining: 50)]);

        var snapshot = await svc.GetSnapshotAsync(CancellationToken.None);

        snapshot.Plans.Should().ContainSingle().Which.Signal
            .Should().Be(new PlanSignal(PlanSignal.ToneRisk, PlanSignal.PaymentOverdue));
    }

    [Fact]
    public async Task Signal_ВыбывшийКлюч_InfoNeedsConfirmation_NeRisk() {
        // Ключ выбыл из реестра (seedPlanKeys: false): строка требует явного шага админа,
        // её прошедшая дата оплаты недействующая — сигнал info/needs_confirmation, не risk
        // (критерий Б1/c3). Причина — тем же машинным кодом, что читает фронт.
        var today = DateOnly.FromDateTime(DateTime.UtcNow);
        var svc = Service(
            [Plan(ProviderPlanKinds.Provider, "deepseek", nextPayment: today.AddDays(-3), remaining: 50)],
            seedPlanKeys: false);

        var snapshot = await svc.GetSnapshotAsync(CancellationToken.None);

        var plan = snapshot.Plans.Should().ContainSingle().Subject;
        plan.Reason.Should().Be("billing_key_gone");
        plan.Signal.Should().Be(new PlanSignal(PlanSignal.ToneInfo, PlanSignal.NeedsConfirmation));
    }

    [Fact]
    public async Task PeriodElapsedPct_ОплатаСегодня_СтоПроцентов() {
        // День оплаты: цикл [оплата − месяц, оплата] пройден полностью — 100, не «почти».
        var today = DateOnly.FromDateTime(DateTime.UtcNow);
        var svc = Service([Plan(ProviderPlanKinds.Provider, "deepseek", nextPayment: today)]);

        var snapshot = await svc.GetSnapshotAsync(CancellationToken.None);

        snapshot.Plans.Should().ContainSingle().Which.PeriodElapsedPct.Should().Be(100.0);
    }

    [Fact]
    public async Task PeriodElapsedPct_СерединаПериода_ОколоПоловины() {
        // Середина периода: оплата через 15 дней при месячном периоде — доля около половины
        // (календарный месяц 28–31 день, поэтому диапазон, а не точное число).
        var today = DateOnly.FromDateTime(DateTime.UtcNow);
        var svc = Service([Plan(ProviderPlanKinds.Provider, "deepseek", nextPayment: today.AddDays(15))]);

        var snapshot = await svc.GetSnapshotAsync(CancellationToken.None);

        snapshot.Plans.Should().ContainSingle().Which.PeriodElapsedPct
            .Should().BeInRange(45.0, 55.0);
    }

    // === Аккаунты провайдера (эпик 0aa4777c, шаг Ш2) ===

    [Fact]
    public async Task КандидатыПоАккаунтам_ДваАккаунтаБезПланов_ОбаСProviderKeyПровайдера() {
        var svc = Service([], extra: TwoAccounts("glm"));

        var snapshot = await svc.GetSnapshotAsync(CancellationToken.None);

        var candidates = snapshot.Candidates
            .Where(c => c.Kind == ProviderPlanKinds.Provider).ToList();
        candidates.Should().HaveCount(2, "основной аккаунт и объявленный «glm#2»");
        var main = candidates.Single(c => c.Key == "glm");
        var second = candidates.Single(c => c.Key == "glm#2");
        main.ProviderKey.Should().Be("glm");
        second.ProviderKey.Should().Be("glm", "providerKey — ключ провайдера, а не аккаунта");
        main.AccountLabel.Should().Be("П glm");
        second.AccountLabel.Should().Be("П glm · 2");
    }

    [Fact]
    public async Task КандидатыПоАккаунтам_ПланОсновногоЕсть_ОстаётсяТолькоGlm2() {
        var svc = Service([Plan(ProviderPlanKinds.Provider, "glm")],
            extra: TwoAccounts("glm"), seedPlanKeys: false);

        var snapshot = await svc.GetSnapshotAsync(CancellationToken.None);

        var providerCandidates = snapshot.Candidates
            .Where(c => c.Kind == ProviderPlanKinds.Provider).ToList();
        providerCandidates.Should().ContainSingle().Which.Key.Should().Be("glm#2",
            "по основному аккаунту план уже заведён");
    }

    [Fact]
    public async Task КандидатыПоАккаунтам_АккаунтБезКлюча_КандидатомНеСтановится() {
        var extra = TwoAccounts("glm");
        extra["LlmProviders:glm:Accounts:0:ApiKey"] = ""; // аккаунт объявлен, но без ключа
        var svc = Service([], extra: extra);

        var snapshot = await svc.GetSnapshotAsync(CancellationToken.None);

        snapshot.Candidates.Should().Contain(c => c.Key == "glm");
        snapshot.Candidates.Should().NotContain(c => c.Key == "glm#2",
            "аккаунт без ключа доступа — как не подключённый провайдер");
    }

    [Fact]
    public async Task РасходПриДвухАккаунтах_SpendНеПривлекается_SpendPerAccountUnavailable() {
        var today = DateOnly.FromDateTime(DateTime.UtcNow);
        var spend = new FakeSpendOf(["glm"], (-1, 50));
        var svc = Service([UsagePlan("glm#2", limit: 100, limitFrom: today.AddDays(-1))],
            spend, extra: TwoAccounts("glm"), balance: new NoBalance(), seedPlanKeys: false);

        var status = (await svc.GetSnapshotAsync(CancellationToken.None)).Plans
            .Single(p => p.Key == "glm#2");

        status.SpendPerAccountUnavailable.Should().BeTrue(
            "в записи расхода аккаунта нет — ноль по ключу «glm#2» был бы ложным");
        status.Remaining.Should().NotBe(100.0,
            "расходный остаток не считается с расходом 0 — он вообще не привлекается");
        status.Remaining.Should().BeNull("ни баланса, ни снимка, ни расхода — меры нет");
    }

    [Fact]
    public async Task РасходПриОдномАккаунте_SpendУчтён_ФлагЛожь_КакРаньше() {
        var today = DateOnly.FromDateTime(DateTime.UtcNow);
        var spend = new FakeSpendOf(["glm"], (-1, 50));
        var svc = Service([UsagePlan("glm", limit: 100, limitFrom: today.AddDays(-1))],
            spend, extra: PaidKey("glm"), balance: new NoBalance(), seedPlanKeys: false);

        var status = (await svc.GetSnapshotAsync(CancellationToken.None)).Plans.Single();

        status.SpendPerAccountUnavailable.Should().BeFalse();
        status.RemainingSource.Should().Be("computed");
        status.Remaining.Should().BeApproximately(50.0, 1e-6, "100 − 50, поведение прежнее");
    }

    [Fact]
    public async Task ГонкаЗаписи_ДваАккаунтаПараллельно_ОбаУспехаСвоимиДатами() {
        var d18 = new DateOnly(2026, 12, 18);
        var d25 = new DateOnly(2026, 12, 25);
        SeedBilling(("glm", ProviderBillingModels.Subscription),
            ("glm#2", ProviderBillingModels.Subscription));
        var svc = Service([], extra: TwoAccounts("glm"));

        var start = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var a = Task.Run(async () => {
            await start.Task;
            return svc.TryUpsert(Plan(ProviderPlanKinds.Provider, "glm", nextPayment: d18),
                null, ModelV, out _);
        });
        var b = Task.Run(async () => {
            await start.Task;
            return svc.TryUpsert(Plan(ProviderPlanKinds.Provider, "glm#2", nextPayment: d25),
                null, ModelV, out _);
        });
        start.SetResult(true);
        await Task.WhenAll(a, b).WaitAsync(TimeSpan.FromSeconds(10));

        (await a).Should().BeTrue("правка glm не зависит от правки glm#2");
        (await b).Should().BeTrue();
        var store = StoreNow();
        store.Find(ProviderPlanKinds.Provider, "glm")!.NextPaymentDate.Should().Be(d18);
        store.Find(ProviderPlanKinds.Provider, "glm#2")!.NextPaymentDate.Should().Be(d25);
        store.All.Should().HaveCount(2, "в сторе две записи — по одной на аккаунт");
    }

    [Fact]
    public async Task ГонкаЗаписи_ОдинАккаунтОднаВерсия_ОдинУспехОдинConflict() {
        var d18 = new DateOnly(2026, 12, 18);
        var d20 = new DateOnly(2026, 12, 20);
        SeedBilling(("glm#2", ProviderBillingModels.Subscription));
        var svc = Service([], extra: TwoAccounts("glm"));
        // Версия — как у контроллера: каждый PUT несёт новое updatedAt. С default-версией
        // (Plan без updatedAt) сверка не различила бы двух писателей.
        var v1 = new DateTime(2026, 12, 1, 12, 0, 0, DateTimeKind.Utc);
        svc.TryUpsert(Plan(ProviderPlanKinds.Provider, "glm#2", nextPayment: d18, updatedAt: v1),
            null, ModelV, out _).Should().BeTrue();
        var v0 = StoreNow().Find(ProviderPlanKinds.Provider, "glm#2")!.UpdatedAt;

        var start = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var results = new (bool Ok, string? Err)[2];
        async Task Run(int i, DateOnly payDate) {
            await start.Task;
            var ok = svc.TryUpsert(Plan(ProviderPlanKinds.Provider, "glm#2", nextPayment: payDate,
                updatedAt: v1.AddMinutes(i + 1)), v0, ModelV, out var err);
            results[i] = (ok, err);
        }
        var t0 = Run(0, d18);
        var t1 = Run(1, d20);
        start.SetResult(true);
        await Task.WhenAll(t0, t1).WaitAsync(TimeSpan.FromSeconds(10));

        results.Count(r => r.Ok).Should().Be(1, "ровно один успех на двух писателей одной версии");
        results.Single(r => !r.Ok).Err.Should().Be(ProviderPlanStore.ConflictError);
        var entry = StoreNow().Find(ProviderPlanKinds.Provider, "glm#2")!;
        (entry.NextPaymentDate == d18 || entry.NextPaymentDate == d20).Should().BeTrue(
            "запись цельная — дата одного писателя");
        entry.UpdatedAt.Should().NotBe(v0);
    }
}
