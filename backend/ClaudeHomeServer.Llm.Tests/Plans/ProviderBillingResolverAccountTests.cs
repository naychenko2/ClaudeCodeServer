using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Plans;
using FluentAssertions;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Tests.Plans;

// Резолвер по аккаунтам (фича «Оплата по аккаунту», эпик 0aa4777c, шаг Ш1): план и настройка
// ключуются аккаунтом — основной (ключ = ключ провайдера, прежние записи читаются как есть)
// и каждый объявленный Accounts («provider#id», в том числе на паузе). Инварианты шага:
// «запись и 409 — только в рамках своего ключа аккаунта» и «ни одна существующая строка
// среза не исчезает» (строка основного аккаунта имеет тот же Key, что раньше строка
// провайдера). Конкурентность — через замок стора: две правки разных аккаунтов сериализуются
// целиком, две правки одного аккаунта с одной версией — ровно один успех.
public class ProviderBillingResolverAccountTests : IDisposable
{
    private readonly string _tempDir;

    public ProviderBillingResolverAccountTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "billing_account_tests_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempDir);
    }

    public void Dispose()
    {
        if (Directory.Exists(_tempDir)) Directory.Delete(_tempDir, recursive: true);
    }

    private string DataPath => Path.Combine(_tempDir, "projects.json");

    private IConfiguration Config(Dictionary<string, string?> extra) =>
        new ConfigurationBuilder().AddInMemoryCollection(
            new Dictionary<string, string?>(extra) { ["DataPath"] = DataPath }).Build();

    // Карточка провайдера с аккаунтами: ApiKey аккаунта null — аккаунт на паузе
    // (LlmProviderAccount.Enabled выводится из непустого ApiKey).
    private static void Provider(Dictionary<string, string?> d, string key, bool withApiKey = true,
        bool isLocal = false, params (string Id, string? ApiKey, string? DisplayName)[] accounts)
    {
        d[$"LlmProviders:{key}:DisplayName"] = "Провайдер " + key;
        d[$"LlmProviders:{key}:AnthropicBaseUrl"] = $"https://{key}.invalid";
        if (withApiKey) d[$"LlmProviders:{key}:ApiKey"] = "sk-test";
        if (isLocal) d[$"LlmProviders:{key}:IsLocal"] = "true";
        for (var i = 0; i < accounts.Length; i++) {
            var (id, apiKey, display) = accounts[i];
            d[$"LlmProviders:{key}:Accounts:{i}:Id"] = id;
            if (apiKey is not null) d[$"LlmProviders:{key}:Accounts:{i}:ApiKey"] = apiKey;
            if (display is not null) d[$"LlmProviders:{key}:Accounts:{i}:DisplayName"] = display;
        }
    }

    private ProviderBillingResolver Resolver(Dictionary<string, string?> extra)
    {
        var config = Config(extra);
        return new ProviderBillingResolver(
            new ProviderBillingStore(config), new LlmProviderRegistry(config),
            new ClaudeSubscriptionPool(config), config);
    }

    // Читающий стор: НОВЫЙ экземпляр перечитывает файл — снимок старого экземпляра
    // устаревает после чужой записи. Без аргумента — тот же DataPath, что у резолвера теста.
    private ProviderBillingStore Store(Dictionary<string, string?>? extra = null) =>
        new(Config(extra ?? new Dictionary<string, string?>()));

    private static ProviderPlan Plan(string key) => new() {
        Kind = ProviderPlanKinds.Provider,
        Key = key,
        Unit = ProviderPlanUnits.Money,
        Currency = "USD",
        Amount = 10,
        Period = ProviderPlanPeriods.Month,
        NextPaymentDate = new DateOnly(2026, 12, 15),
        Limit = 100,
        UpdatedAt = new DateTime(2026, 12, 1, 12, 0, 0, DateTimeKind.Utc),
    };

    // === PlanAccounts: единственная точка «по каким аккаунтам бывают план и настройка» ===

    [Fact]
    public void PlanAccounts_ОсновнойВСЕГДАДажеБезApiKey_АккаунтыДажеНаПаузе()
    {
        var cfg = new Dictionary<string, string?>();
        // Провайдер настроен ТОЛЬКО Accounts (своего ApiKey нет): основной аккаунт всё равно
        // существует — иначе старые планы под ключом провайдера уехали бы в billing_key_gone.
        Provider(cfg, "glm", withApiKey: false,
            accounts: [
                ("2", "sk-2", "Второй glm"),   // живой аккаунт со своей подписью
                ("3", null, null),             // на паузе (ApiKey пуст → Enabled=false)
                ("", "sk-4", null),            // пустой Id — не аккаунт
            ]);
        var resolver = Resolver(cfg);
        var p = new LlmProviderRegistry(Config(cfg)).GetByKey("glm")!;

        var accounts = resolver.PlanAccounts(p);

        accounts.Select(a => a.Key).Should().Equal(["glm", "glm#2", "glm#3"],
            because: "основной первым и всегда; аккаунт на паузе в списке; пустой Id — не аккаунт");
        accounts[0].HasCredentials.Should().BeFalse("у провайдера нет своего ApiKey");
        accounts[1].HasCredentials.Should().BeTrue("аккаунт с ключом доступа не на паузе");
        accounts[2].HasCredentials.Should().BeFalse(
            "пауза аккаунта не убирает его из списка планов, но ключа доступа нет");
        accounts.All(a => a.ProviderKey == "glm").Should().BeTrue();
        // Подписи — те же, что у EffectiveAccounts: своя подпись аккаунта, иначе «провайдер · id».
        accounts[0].Label.Should().Be("Провайдер glm");
        accounts[1].Label.Should().Be("Второй glm");
        accounts[2].Label.Should().Be("Провайдер glm · 3");
        // PlanAccountCount — сколько аккаунтов плановых у провайдера.
        resolver.PlanAccountCount("glm").Should().Be(3);
        resolver.PlanAccountCount("nope").Should().Be(0, "провайдера нет — аккаунтов плановых нет");
    }

    // Фиксаторы формы из критериев Ш1: (а) пауза аккаунта не выкидывает его из списка,
    // (б) провайдер без ApiKey всё равно даёт основным ключ провайдера.
    [Fact]
    public void PlanAccounts_АккаунтНаПаузеВСписке_ПровайдерБезApiKeyВсёРавноОсновной()
    {
        // (а) Провайдер с ApiKey и Accounts[2] с Enabled=false (пустой ApiKey).
        var cfg = new Dictionary<string, string?>();
        Provider(cfg, "glm", accounts: [("2", null, null)]);
        var resolver = Resolver(cfg);
        var p = new LlmProviderRegistry(Config(cfg)).GetByKey("glm")!;

        resolver.PlanAccounts(p).Select(a => a.Key).Should().Equal(["glm", "glm#2"],
            because: "аккаунт на паузе (Enabled=false) остаётся плановым аккаунтом");
        resolver.PlanAccounts(p).Single(a => a.Key == "glm#2").HasCredentials
            .Should().BeFalse("пауза — ключа доступа нет");

        // (б) Провайдер без ApiKey: основным всё равно идёт ключ провайдера.
        var cfg2 = new Dictionary<string, string?>();
        Provider(cfg2, "glm", withApiKey: false);
        var p2 = new LlmProviderRegistry(Config(cfg2)).GetByKey("glm")!;
        var main = Resolver(cfg2).PlanAccounts(p2).Should().ContainSingle().Which;
        main.Key.Should().Be("glm");
        main.HasCredentials.Should().BeFalse();
    }

    // === FindPlanAccount: регистр как у прежнего GetByKey, неизвестный аккаунт — null ===

    [Fact]
    public void FindPlanAccount_РегистрНеВажан_НеизвестныйАккаунтNull()
    {
        var cfg = new Dictionary<string, string?>();
        Provider(cfg, "glm", accounts: [("2", "sk-2", null)]);
        var resolver = Resolver(cfg);

        resolver.FindPlanAccount("glm")!.Key.Should().Be("glm");
        resolver.FindPlanAccount("glm#2")!.Key.Should().Be("glm#2");
        // Сравнение без учёта регистра — как у прежнего providers.GetByKey; в ответе
        // канонический ключ из реестра.
        resolver.FindPlanAccount("GLM#2")!.Key.Should().Be("glm#2");
        resolver.FindPlanAccount("GLM")!.Key.Should().Be("glm");

        resolver.FindPlanAccount("glm#9").Should().BeNull("аккаунт не объявлен в Accounts");
        resolver.FindPlanAccount("glm#").Should().BeNull("пустой Id — не аккаунт");
        resolver.FindPlanAccount("nope").Should().BeNull("провайдера нет в реестре");
        resolver.FindPlanAccount("nope#2").Should().BeNull();
        resolver.FindPlanAccount(null).Should().BeNull();
    }

    // === ResolvePlanScope: ключ аккаунта известен, пауза — не «ключ выбыл» ===

    [Fact]
    public void ResolvePlanScope_КлючАккаунтаИзвестен_ПаузаНеKeyGone_НеизвестныйKeyGone()
    {
        var cfg = new Dictionary<string, string?>();
        Provider(cfg, "glm", accounts: [("2", "sk-2", null), ("3", null, null)]);
        var resolver = Resolver(cfg);

        // Живой аккаунт: ключ известен, Connected = провайдер живой И у аккаунта есть ключ.
        var live = resolver.ResolvePlanScope(ProviderPlanKinds.Provider, "glm#2", Plan("glm#2"));
        live.KeyKnown.Should().BeTrue();
        live.Reason.Should().Be(ProviderBillingResolver.ReasonModelNotSelected,
            "план есть, модель не выбрана — прежний режим, а не «ключ выбыл»");
        live.Connected.Should().BeTrue();

        // Аккаунт на паузе: план остаётся известным (не billing_key_gone), но не подключён.
        var paused = resolver.ResolvePlanScope(ProviderPlanKinds.Provider, "glm#3", Plan("glm#3"));
        paused.KeyKnown.Should().BeTrue("пауза аккаунта не превращает его план в «ключ выбыл»");
        paused.Connected.Should().BeFalse("у аккаунта на паузе нет ключа доступа");
        paused.Reason.Should().Be(ProviderBillingResolver.ReasonModelNotSelected);

        // Неизвестный аккаунт: ключ выбыл, как и прежде для ключей вне реестра.
        var gone = resolver.ResolvePlanScope(ProviderPlanKinds.Provider, "glm#9", Plan("glm#9"));
        gone.KeyKnown.Should().BeFalse();
        gone.Connected.Should().BeFalse();
        gone.Reason.Should().Be(ProviderBillingResolver.ReasonKeyGone);

        // Провайдер без своего ApiKey (только Accounts): основной ключ по-прежнему известен —
        // старый план под ключом провайдера не уезжает в «ключ выбыл».
        var cfg2 = new Dictionary<string, string?>();
        Provider(cfg2, "kimi", withApiKey: false, accounts: [("2", "sk-2", null)]);
        var r2 = Resolver(cfg2);
        var main = r2.ResolvePlanScope(ProviderPlanKinds.Provider, "kimi", null);
        main.KeyKnown.Should().BeTrue();
        main.Connected.Should().BeFalse("у основного аккаунта нет ключа доступа");
        main.Reason.Should().Be(ProviderBillingResolver.ReasonModelRequired,
            "нового плана нет и выбор не сделан");
    }

    // Критерии (в) и (г): известность ключа аккаунта проверяется и БЕЗ плана.
    [Fact]
    public void ResolvePlanScope_ПланаЕщёНет_КлючАккаунтаИзвестен_НеизвестныйKeyGone()
    {
        var cfg = new Dictionary<string, string?>();
        Provider(cfg, "glm", accounts: [("2", "sk-2", null)]);
        var resolver = Resolver(cfg);

        var scope = resolver.ResolvePlanScope(ProviderPlanKinds.Provider, "glm#2", null);
        scope.KeyKnown.Should().BeTrue("glm#2 — объявленный аккаунт провайдера glm");
        scope.Reason.Should().NotBe(ProviderBillingResolver.ReasonKeyGone);
        scope.Reason.Should().Be(ProviderBillingResolver.ReasonModelRequired,
            "плана нет, модель не выбрана");

        resolver.ResolvePlanScope(ProviderPlanKinds.Provider, "glm#9", null).Reason
            .Should().Be(ProviderBillingResolver.ReasonKeyGone, "аккаунт не объявлен в Accounts");
    }

    // === GetSlice: строка на каждый аккаунт; строка основного — прежний ключ ===

    [Fact]
    public void GetSlice_СтрокаНаКаждыйАккаунт_ОсновнойТемЖеКлючом_ПредложениеТолькоОсновному()
    {
        var cfg = new Dictionary<string, string?>();
        Provider(cfg, "glm", accounts: [("2", "sk-2", "Второй glm"), ("3", null, null)]);
        // Провайдер без аккаунтов — ровно одна строка под ключом провайдера (как раньше).
        Provider(cfg, "deepseek");
        cfg[$"{ProviderBillingResolver.PreviewSectionKey}:glm"] = ProviderBillingModels.Subscription;
        var resolver = Resolver(cfg);

        var rows = resolver.GetSlice().Providers;

        rows.Select(r => r.Key).Should().Equal(["deepseek", "glm", "glm#2", "glm#3"],
            because: "сортировка по Key ординальна; ни одна прежняя строка не исчезла");
        var main = rows.Single(r => r.Key == "glm");
        main.ProviderKey.Should().Be("glm");
        main.AccountLabel.Should().Be("Провайдер glm");
        main.Connected.Should().BeTrue();
        main.Suggestion.Should().Be(ProviderBillingModels.Subscription,
            "превью ключуется провайдером — предложение живёт в строке основного аккаунта");
        var second = rows.Single(r => r.Key == "glm#2");
        second.AccountLabel.Should().Be("Второй glm");
        second.Connected.Should().BeTrue();
        second.Suggestion.Should().BeNull("предложение — только строке основного аккаунта");
        var paused = rows.Single(r => r.Key == "glm#3");
        paused.Connected.Should().BeFalse("аккаунт на паузе — строка есть, подключения нет");
        paused.Suggestion.Should().BeNull();
        rows.Single(r => r.Key == "deepseek").ProviderKey.Should().Be("deepseek");
    }

    // === TrySetModel: канонический ключ аккаунта, машинные коды отказа ===

    [Fact]
    public void TrySetModel_ПишетКаноническимКлючомАккаунта_РегистрНеПриводит()
    {
        var cfg = new Dictionary<string, string?>();
        Provider(cfg, "glm", accounts: [("2", "sk-2", null)]);
        var resolver = Resolver(cfg);

        resolver.TrySetModel("GLM#2", ProviderBillingModels.Usage, null, "admin", out var err).Should().BeTrue();
        err.Should().BeNull();
        // Читающий стор — НОВЫЙ экземпляр после записи: старый держал бы снимок до правки.
        Store().Find("glm#2")!.Key.Should().Be("glm#2", "в запись идёт канонический ключ из реестра");
        Store().Find("glm#2")!.Model.Should().Be(ProviderBillingModels.Usage);
        Store().Find("glm").Should().BeNull("запись аккаунта не подставляется основному провайдеру");

        resolver.TrySetModel("GLM", ProviderBillingModels.Subscription, null, "admin", out _).Should().BeTrue();
        Store().Find("glm")!.Key.Should().Be("glm");
    }

    [Fact]
    public void TrySetModel_НеизвестныйАккаунтILocalПровайдер_МашинныйКлючБезИсключения()
    {
        var cfg = new Dictionary<string, string?>();
        Provider(cfg, "glm", accounts: [("2", "sk-2", null)]);
        Provider(cfg, "localq", withApiKey: false, isLocal: true, accounts: [("2", "sk-2", null)]);
        var resolver = Resolver(cfg);
        var store = Store(cfg);

        // Отказ — bool + out error: исключение наружу не летит (контракт контроллера).
        string? err1 = null, err2 = null;
        var unknown = Record.Exception(() =>
            resolver.TrySetModel("glm#9", ProviderBillingModels.Usage, null, "admin", out err1));
        unknown.Should().BeNull();
        err1.Should().Be(ProviderBillingResolver.UnknownKeyError);

        // Аккаунт локального провайдера — вне круга настройки (общий предикат IsEligible).
        var local = Record.Exception(() =>
            resolver.TrySetModel("localq#2", ProviderBillingModels.Usage, null, "admin", out err2));
        local.Should().BeNull();
        err2.Should().Be(ProviderBillingResolver.NotApplicableError);

        store.Find("glm#9").Should().BeNull();
        store.Find("localq#2").Should().BeNull("отказ не оставил после себя записи");
    }

    // === Конкурентность: замок стора сериализует правки, версия — по своему ключу ===

    [Fact]
    public async Task ДваРазныхАккаунтаПараллельно_ОбаУспехаДвеЗаписи()
    {
        var cfg = new Dictionary<string, string?>();
        Provider(cfg, "glm", accounts: [("2", "sk-2", null)]);
        var resolver = Resolver(cfg);

        // Старт одновременно (TaskCompletionSource, не Task.Delay): обе правки — первые
        // выборы разных аккаунтов (expectedUpdatedAt=null) — не зависят друг от друга.
        var start = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var a = Task.Run(async () => {
            await start.Task;
            return resolver.TrySetModel("glm", ProviderBillingModels.Usage, null, "u1", out _);
        });
        var b = Task.Run(async () => {
            await start.Task;
            return resolver.TrySetModel("glm#2", ProviderBillingModels.Subscription, null, "u2", out _);
        });
        start.SetResult(true);
        await Task.WhenAll(a, b).WaitAsync(TimeSpan.FromSeconds(10));

        (await a).Should().BeTrue("правка аккаунта glm не зависит от правки glm#2");
        (await b).Should().BeTrue();
        var store = Store();
        store.Find("glm")!.Model.Should().Be(ProviderBillingModels.Usage);
        store.Find("glm#2")!.Model.Should().Be(ProviderBillingModels.Subscription);
        store.All.Should().HaveCount(2, "в сторе две записи — по одной на аккаунт");
    }

    [Fact]
    public async Task ОдинАккаунтОднаВерсияПараллельно_РовноОдинУспехОдинConflict()
    {
        var cfg = new Dictionary<string, string?>();
        Provider(cfg, "glm", accounts: [("2", "sk-2", null)]);
        var resolver = Resolver(cfg);

        resolver.TrySetModel("glm#2", ProviderBillingModels.Subscription, null, "seed", out _).Should().BeTrue();
        var v0 = Store().Find("glm#2")!.UpdatedAt;

        // Два клиента держат одну и ту же версию v0 и пишут поверх неё.
        var start = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var results = new (bool Ok, string? Err)[2];
        async Task Run(int i, string model) {
            await start.Task;
            var ok = resolver.TrySetModel("glm#2", model, v0, "u" + i, out var err);
            results[i] = (ok, err);
        }
        var t0 = Run(0, ProviderBillingModels.Usage);
        var t1 = Run(1, ProviderBillingModels.Usage);
        start.SetResult(true);
        await Task.WhenAll(t0, t1).WaitAsync(TimeSpan.FromSeconds(10));

        results.Count(r => r.Ok).Should().Be(1, "ровно один успех на двух писателей одной версии");
        results.Single(r => !r.Ok).Err.Should().Be(ProviderBillingStore.ConflictError);
        // Запись — одного из двух вызовов, не смесь: одна запись, одна модель, одна версия.
        var store = Store();
        var entry = store.Find("glm#2")!;
        entry.Model.Should().Be(ProviderBillingModels.Usage);
        entry.UpdatedAt.Should().NotBe(v0);
        store.All.Should().HaveCount(1);
    }

    // === ModelVersion и PlanWriteGate ключуются ПЕРЕДАННЫМ ключом аккаунта (код не менялся) ===

    [Fact]
    public void ModelVersionИGate_КлючуютсяПереданнымКлючомАккаунта()
    {
        var cfg = new Dictionary<string, string?>();
        Provider(cfg, "glm", accounts: [("2", "sk-2", null)]);
        var resolver = Resolver(cfg);

        resolver.TrySetModel("glm", ProviderBillingModels.Subscription, null, "u1", out _).Should().BeTrue();
        resolver.TrySetModel("glm#2", ProviderBillingModels.Usage, null, "u2", out _).Should().BeTrue();
        var v1 = Store().Find("glm")!.UpdatedAt;
        var v2 = Store().Find("glm#2")!.UpdatedAt;
        v2.Should().NotBe(v1, "записи разных аккаунтов имеют свои версии");

        // Версия читается по СВОЕМУ ключу аккаунта: glm#2 не подставляет версию glm.
        resolver.ModelVersion(ProviderPlanKinds.Provider, "glm#2").Should().Be(v2);
        resolver.ModelVersion(ProviderPlanKinds.Provider, "glm").Should().Be(v1);

        // Гейт записи плана сверяет версию настройки ТОГО ЖЕ ключа аккаунта, что передан:
        // своя версия проходит, чужая — конфликт без записи.
        var gate = resolver.PlanWriteGate(ProviderPlanKinds.Provider, "glm#2", v2);
        gate.Should().NotBeNull();
        gate!(() => "план сохранён").Should().Be("план сохранён");
        resolver.PlanWriteGate(ProviderPlanKinds.Provider, "glm#2", v1)!(() => "план сохранён")
            .Should().Be(ProviderBillingStore.ConflictError,
                "версия другого аккаунта — не подтверждение состояния glm#2");
    }
}