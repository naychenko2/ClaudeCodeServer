using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Llm.Plans;
using FluentAssertions;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Tests.Plans;

// Стор планов: атомарный персист, оптимистическая конкуренция PUT (plan_conflict),
// close-period как read-modify-write под файловым замком (гонка двух действий),
// толерантность чтения (битая/неизвестная запись не роняет файл).
public class ProviderPlanStoreTests : IDisposable
{
    private readonly string _tempDir;

    public ProviderPlanStoreTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "plan_store_tests_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempDir);
    }

    public void Dispose()
    {
        if (Directory.Exists(_tempDir)) Directory.Delete(_tempDir, recursive: true);
    }

    private IConfiguration Config() => new ConfigurationBuilder().AddInMemoryCollection(
        new Dictionary<string, string?> { ["DataPath"] = Path.Combine(_tempDir, "projects.json") }).Build();

    private ProviderPlanStore Store() => new(Config());

    private static ProviderPlan Plan(
        string key = "openrouter", DateOnly? nextPayment = null,
        string kind = ProviderPlanKinds.Provider, string period = ProviderPlanPeriods.Month,
        DateTime? updatedAt = null, double amount = 10,
        string unit = ProviderPlanUnits.Money, string? currency = "USD") => new()
    {
        Kind = kind,
        Key = key,
        Unit = unit,
        Currency = currency,
        Amount = amount,
        Period = period,
        NextPaymentDate = nextPayment ?? new DateOnly(2026, 12, 15),
        Limit = 100,
        UpdatedAt = updatedAt ?? new DateTime(2026, 12, 1, 12, 0, 0, DateTimeKind.Utc),
    };

    [Fact]
    public void Upsert_ПишетЧитаетЧерезДиск_ИОбновляетПоUpdatedAt()
    {
        var store = Store();
        var p = Plan();

        store.TryUpsert(p, expectedUpdatedAt: null, out var err).Should().BeTrue();
        err.Should().BeNull();

        // Перезапись существующего — только с его UpdatedAt (PUT)
        var edited = Plan(updatedAt: p.UpdatedAt.AddMinutes(1), amount: 20);
        store.TryUpsert(edited, p.UpdatedAt, out _).Should().BeTrue();

        // Новый стор читает файл с последней правкой
        var reloaded = Store();
        reloaded.Find(ProviderPlanKinds.Provider, "openrouter")!.Amount.Should().Be(20);
        reloaded.Find(ProviderPlanKinds.Provider, "openrouter")!.UpdatedAt.Should().Be(edited.UpdatedAt);
    }

    [Fact]
    public void Upsert_PUTСоСтарымUpdatedAt_PlanConflict_ФайлНеИзменён()
    {
        var store = Store();
        var p = Plan();
        store.TryUpsert(p, null, out _).Should().BeTrue();
        var filePath = Path.Combine(_tempDir, "provider-plans.json");
        var before = File.ReadAllText(filePath);

        var stale = Plan(updatedAt: p.UpdatedAt.AddMinutes(5), amount: 999);
        store.TryUpsert(stale, p.UpdatedAt.AddMinutes(-1), out var err).Should().BeFalse();
        err.Should().Be(ProviderPlanStore.ConflictError);

        store.Find(ProviderPlanKinds.Provider, "openrouter")!.Amount.Should().Be(10);
        File.ReadAllText(filePath).Should().Be(before);
    }

    [Fact]
    public void Upsert_НовыйПланПоЗанятомуКлючу_БезExpected_ТожеConflict()
    {
        var store = Store();
        store.TryUpsert(Plan(), null, out _).Should().BeTrue();

        store.TryUpsert(Plan(updatedAt: DateTime.UtcNow), expectedUpdatedAt: null, out var err).Should().BeFalse();
        err.Should().Be(ProviderPlanStore.ConflictError);
    }

    [Fact]
    public async Task ClosePeriod_ГонкаДвухДействий_ДвеСтрокиИДатаPlusДваПериода()
    {
        var store = Store();
        var p = Plan(nextPayment: new DateOnly(2026, 12, 15));
        store.TryUpsert(p, null, out _).Should().BeTrue();

        // Два одновременных close-period: под файловым замком read-modify-write
        // сериализуются целиком — первый закрывает [.., 15 дек.), второй — следующий
        // цикл. Порядок захода в гонке не детерминирован, поэтому проверка — по составу.
        var t1 = Task.Run(() => store.TryClosePeriod(
            ProviderPlanKinds.Provider, "openrouter", new DateOnly(2026, 11, 15), 40.0, null, "ok", null, out _));
        var t2 = Task.Run(() => store.TryClosePeriod(
            ProviderPlanKinds.Provider, "openrouter", new DateOnly(2026, 12, 15), 50.0, null, "ok", null, out _));
        var ok1 = await t1;
        var ok2 = await t2;
        ok1.Should().BeTrue();
        ok2.Should().BeTrue();

        var after = Store().Find(ProviderPlanKinds.Provider, "openrouter")!;
        after.ClosedPeriods.Should().HaveCount(2);
        // Дата сдвинута дважды по периоду: 15 дек. → 15 янв. → 15 фев.
        after.NextPaymentDate.Should().Be(new DateOnly(2027, 2, 15));
        // Обе строки на месте, значения — на момент своего закрытия
        after.ClosedPeriods!.Select(c => c.End).Should().BeEquivalentTo(new[] { new DateOnly(2026, 12, 15), new DateOnly(2027, 1, 15) });
        after.ClosedPeriods!.Select(c => c.MeasuredSpend).Should().BeEquivalentTo(new double?[] { 40.0, 50.0 });
    }

    [Fact]
    public void ClosePeriod_ИсторияСПотолком24_СтараяСтрокаУходит()
    {
        var store = Store();
        var p = Plan(nextPayment: new DateOnly(2026, 12, 15), period: ProviderPlanPeriods.Week);
        store.TryUpsert(p, null, out _).Should().BeTrue();

        for (var i = 0; i < 26; i++)
            store.TryClosePeriod(ProviderPlanKinds.Provider, "openrouter", new DateOnly(2026, 12, 15), null, null, null, null, out _).Should().BeTrue();

        var after = Store().Find(ProviderPlanKinds.Provider, "openrouter")!;
        after.ClosedPeriods.Should().HaveCount(24); // потолок MaxClosedPeriods
        after.ClosedPeriods![0].End.Should().Be(new DateOnly(2026, 12, 29)); // три самых старых срезаны
    }

    [Fact]
    public void ClosePeriod_НетПлана_ИлиСтарыйUpdatedAt_ОтказБезПравкиФайла()
    {
        var store = Store();
        store.TryClosePeriod(ProviderPlanKinds.Provider, "ghost", new DateOnly(2026, 12, 1), null, null, null, null, out var err1)
            .Should().BeFalse();
        err1.Should().Be("plan_not_found");

        var p = Plan();
        store.TryUpsert(p, null, out _).Should().BeTrue();
        store.TryClosePeriod(ProviderPlanKinds.Provider, "openrouter", new DateOnly(2026, 11, 15), null, null, null,
            p.UpdatedAt.AddMinutes(-1), out var err2).Should().BeFalse();
        err2.Should().Be(ProviderPlanStore.ConflictError);
        Store().Find(ProviderPlanKinds.Provider, "openrouter")!.ClosedPeriods.Should().BeEmpty();
    }

    [Fact]
    public async Task ГонкаДвухUpsertРазныхКлючей_ОбаПланаВФайлеИВAll()
    {
        // Два параллельных писателя разных планов одного файла (два экземпляра стора —
        // самый жёсткий случай: их снимки в памяти не общие). Замок по пути файла, следующий
        // снимок читается под тем же замком — независимо от порядка в гонке, оба плана останутся.
        // С замком по ключу плана (мутация) второй писатель пишет свой старый снимок целиком
        // и затирает первый: в файле остаётся один план, а сумма снимков 1 — тест красный.
        var store1 = Store();
        var store2 = Store();

        var t1 = Task.Run(() => store1.TryUpsert(Plan(key: "openrouter"), null, out _));
        var t2 = Task.Run(() => store2.TryUpsert(Plan(key: "glm"), null, out _));
        (await t1).Should().BeTrue();
        (await t2).Should().BeTrue();

        var after = Store(); // чтение с диска — общая почва
        after.All.Select(p => p.Key).Should().BeEquivalentTo("openrouter", "glm");
        // Кто вошёл в гонку вторым, тот прочитал правку первого под замком: в его снимке оба
        // плана, у первого — только свой. Сумма детерминирована: 3.
        (store1.All.Count + store2.All.Count).Should().Be(3);
    }

    [Fact]
    public void TryUpsert_ДенежныйПланНевUSD_CurrencyMismatch_ФайлНеТронут()
    {
        var store = Store();
        var filePath = Path.Combine(_tempDir, "provider-plans.json");

        var rubles = Plan(key: "openrouter", currency: "RUB");
        store.TryUpsert(rubles, null, out var err).Should().BeFalse();
        err.Should().Be(ProviderPlanStore.CurrencyError);
        store.All.Should().BeEmpty();
        File.Exists(filePath).Should().BeFalse();

        // Не-денежный план валюты не требует: tokens без валюты пишется как есть
        store.TryUpsert(Plan(key: "glm", unit: ProviderPlanUnits.Tokens, currency: null),
            null, out var err2).Should().BeTrue();
        err2.Should().BeNull();

        // Money без валюты — тоже пишется: валюта не указана, но и не чужая (прогноз по
        // ручному остатку валивается). Отказываем только чужую валюту.
        store.TryUpsert(Plan(key: "nomoney-cur", currency: null), null, out var err3).Should().BeTrue();
        err3.Should().BeNull();
    }

    [Fact]
    public void Load_НеизвестныйKindИлиБитаяЗапись_ПропускаютсяОстальныеЧитаются()
    {
        var ts = new DateTime(2026, 12, 1, 12, 0, 0, DateTimeKind.Utc).ToString("o");
        File.WriteAllText(Path.Combine(_tempDir, "provider-plans.json"), $$"""
        [
            { "kind": "provider", "key": "openrouter", "unit": "money", "currency": "USD",
              "amount": 10, "period": "month", "nextPaymentDate": "2026-12-15", "limit": 100, "updatedAt": "{{ts}}" },
            { "kind": "weird", "key": "ghost", "unit": "money", "period": "month",
              "nextPaymentDate": "2026-12-15", "updatedAt": "{{ts}}" },
            { "kind": "provider", "key": "broken", "unit": "money", "period": "month",
              "nextPaymentDate": { "not": "a date" }, "updatedAt": "{{ts}}" }
        ]
        """);

        var store = Store();

        // неизвестный kind — пропущена; битая запись — пропущена поэлементным разбором
        // JsonFileStore; здоровая — прочитана
        store.All.Should().ContainSingle().Which.Key.Should().Be("openrouter");
    }
}
