using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Llm.Plans;
using FluentAssertions;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Tests.Plans;

// Фиксаторы ключей фичи «Оплата по аккаунту» (эпик 0aa4777c, шаг Ш0): ключ основного
// аккаунта — ровно ключ провайдера («glm»), дополнительные — «provider#id» («glm#2»).
// План и модель оплаты ключуются по аккаунту, поэтому два инварианта держат на себе весь
// переезд: ключи «glm» и «glm#2» НЕ схлопываются в один (Find находится ровно своим),
// и стор принимает '#' внутри ключа (запись переживает перезагрузку с диска).
// Фиксируется ДО правок кода: поведение уже такое — тесты зелёные на текущем коде.
public class ProviderAccountKeyTests : IDisposable
{
    private readonly string _tempDir;

    public ProviderAccountKeyTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "account_key_tests_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempDir);
    }

    public void Dispose()
    {
        if (Directory.Exists(_tempDir)) Directory.Delete(_tempDir, recursive: true);
    }

    private ProviderBillingStore BillingStore() => new(Configuration());
    private ProviderPlanStore PlanStore() => new(Configuration());

    private IConfiguration Configuration() => new ConfigurationBuilder().AddInMemoryCollection(
        new Dictionary<string, string?> { ["DataPath"] = Path.Combine(_tempDir, "projects.json") }).Build();

    private static DateTime T(int minutes) =>
        new DateTime(2026, 12, 1, 12, 0, 0, DateTimeKind.Utc).AddMinutes(minutes);

    // === Ключ провайдера = основной аккаунт ===

    [Fact]
    public void EffectiveAccounts_ОсновнойАккаунтРовноКлючПровайдера_ВторойПровайдерРешётId()
    {
        var p = new LlmProviderConfig {
            Key = "glm",
            ApiKey = "sk-main",
            Accounts = { new LlmProviderAccount { Id = "2", ApiKey = "sk-2" } },
        };

        var accounts = p.EffectiveAccounts();

        accounts.Should().HaveCount(2);
        // Основной аккаунт ключуется РОВНО ключом провайдера — без суффикса: на этом
        // держится совместимость прежних записей плана и настройки (ключ «glm»).
        accounts[0].Key.Should().Be("glm");
        accounts[0].ApiKey.Should().Be("sk-main");
        accounts[1].Key.Should().Be("glm#2");
        accounts[1].ApiKey.Should().Be("sk-2");
    }

    [Fact]
    public void ProviderKeyOf_КлючАккаунтаОтдаётКлючПровайдера_ОбычныйКлючНеИзменён()
    {
        LlmProviderConfig.ProviderKeyOf("glm#2").Should().Be("glm");
        // Ключ без разделителя — ключ провайдера как есть (основной аккаунт).
        LlmProviderConfig.ProviderKeyOf("glm").Should().Be("glm");
    }

    // === Ключи «glm» и «glm#2» не схлопываются ===

    [Fact]
    public void BillingStore_ЗаписьПодGlmНеНаходитсяПоGlmРешёт2_ИОбратно()
    {
        var store = BillingStore();
        store.TrySet(new ProviderBilling { Key = "glm", Model = ProviderBillingModels.Subscription, UpdatedAt = T(0) },
            null, out _).Should().BeTrue();

        store.Find("glm").Should().NotBeNull("запись основного аккаунта находится своим ключом");
        store.Find("glm#2").Should().BeNull("ключ аккаунта не подставляется основному провайдеру");

        store.TrySet(new ProviderBilling { Key = "glm#2", Model = ProviderBillingModels.Usage, UpdatedAt = T(1) },
            null, out _).Should().BeTrue();

        store.Find("glm#2").Should().NotBeNull();
        store.Find("glm#2")!.Model.Should().Be(ProviderBillingModels.Usage);
        // Основная запись не затронута: ключи — разные записи, а не одна на двух читателях.
        store.Find("glm")!.Model.Should().Be(ProviderBillingModels.Subscription);
    }

    [Fact]
    public void PlanStore_ПланGlmРешёт2НеНаходитсяПоКлючуGlm_ИОбратно()
    {
        var store = PlanStore();
        store.TryUpsert(Plan("glm"), null, out _).Should().BeTrue();

        store.Find(ProviderPlanKinds.Provider, "glm").Should().NotBeNull();
        store.Find(ProviderPlanKinds.Provider, "glm#2").Should().BeNull(
            "план основного аккаунта не находится по ключу аккаунта");

        store.TryUpsert(Plan("glm#2"), null, out _).Should().BeTrue();

        store.Find(ProviderPlanKinds.Provider, "glm#2").Should().NotBeNull();
        store.Find(ProviderPlanKinds.Provider, "glm#2")!.Key.Should().Be("glm#2");
        store.Find(ProviderPlanKinds.Provider, "glm")!.Key.Should().Be("glm");
    }

    // === '#' переживает запись и чтение с диска ===

    [Fact]
    public void РешёткаВКлюче_ПереживаетПерезагрузку_ОбаСтораЧитаютТотЖеКлюч()
    {
        BillingStore().TrySet(
            new ProviderBilling { Key = "glm#2", Model = ProviderBillingModels.Usage, UpdatedAt = T(0) },
            null, out _).Should().BeTrue();
        PlanStore().TryUpsert(Plan("glm#2"), null, out _).Should().BeTrue();

        // Новые экземпляры stor'ов читают файлы с диска: ключ должен вернуться тем же.
        var billing = BillingStore().Find("glm#2");
        billing.Should().NotBeNull("стор принимает '#' в ключе и не теряет запись");
        billing!.Model.Should().Be(ProviderBillingModels.Usage);
        billing.UpdatedAt.Should().Be(T(0));

        var plan = PlanStore().Find(ProviderPlanKinds.Provider, "glm#2");
        plan.Should().NotBeNull();
        plan!.Key.Should().Be("glm#2");
        plan.Amount.Should().Be(10);
    }

    private static ProviderPlan Plan(string key) => new() {
        Kind = ProviderPlanKinds.Provider,
        Key = key,
        Unit = ProviderPlanUnits.Money,
        Currency = "USD",
        Amount = 10,
        Period = ProviderPlanPeriods.Month,
        NextPaymentDate = new DateOnly(2026, 12, 15),
        Limit = 100,
        UpdatedAt = T(0),
    };
}