using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Plans;
using FluentAssertions;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Tests.Plans;

// Стор моделей оплаты провайдеров и его единственный читатель (резолвер): старт без файла
// и без предложений, машинное превью без записи, оптимистическая конкуренция по версии,
// опубликованный снимок при отказе диска, толерантное чтение.
//
// Ключевое поведение старта: пустой конфиг НЕ порождает ни файла, ни «дефолтного тарифа» —
// модель оплаты существует только как явный выбор админа (для старых планов отсутствие
// записи — прежний режим, новый требует выбора).
public class ProviderBillingStoreTests : IDisposable
{
    private readonly string _tempDir;

    public ProviderBillingStoreTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "billing_store_tests_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempDir);
    }

    public void Dispose()
    {
        if (Directory.Exists(_tempDir)) Directory.Delete(_tempDir, recursive: true);
    }

    private string DataPath => Path.Combine(_tempDir, "projects.json");
    private string StorePath => Path.Combine(_tempDir, "provider-billing.json");

    private Dictionary<string, string?> Cfg() => new() { ["DataPath"] = DataPath };

    private IConfiguration Config(Dictionary<string, string?> extra)
    {
        var d = Cfg();
        foreach (var (k, v) in extra) d[k] = v;
        return new ConfigurationBuilder().AddInMemoryCollection(d).Build();
    }

    // Карточка провайдера в конфиге: базовый URL обязателен (без него Enabled=false),
    // ключ доступа — по желанию теста: без него провайдер «известный, но неподключённый».
    private static void Provider(Dictionary<string, string?> d, string key, bool withApiKey = true, bool isLocal = false)
    {
        d[$"LlmProviders:{key}:DisplayName"] = "Провайдер " + key;
        d[$"LlmProviders:{key}:AnthropicBaseUrl"] = $"https://{key}.invalid";
        if (withApiKey) d[$"LlmProviders:{key}:ApiKey"] = "sk-test";
        if (isLocal) d[$"LlmProviders:{key}:IsLocal"] = "true";
    }

    private static void Preview(Dictionary<string, string?> d, string key, string model) =>
        d[$"{ProviderBillingResolver.PreviewSectionKey}:{key}"] = model;

    private ProviderBillingStore Store(Dictionary<string, string?>? extra = null) =>
        new(Config(extra ?? Cfg()));

    private ProviderBillingResolver Resolver(Dictionary<string, string?> extra)
    {
        var config = Config(extra);
        var pool = new ClaudeSubscriptionPool(config);
        return new(Store(extra), new LlmProviderRegistry(config), pool, config);
    }

    private static ProviderBilling Entry(string key, string model, DateTime at, string? by = "testuser") =>
        new() { Key = key, Model = model, UpdatedAt = at, UpdatedBy = by };

    private static DateTime T(int minutes) => new DateTime(2026, 12, 1, 12, 0, 0, DateTimeKind.Utc).AddMinutes(minutes);

    // === Старт: пустой конфиг не порождает ни файла, ни тарифа ===

    [Fact]
    public void Старт_ПустойКонфиг_ФайлаНетИМоделиНиктоНеПолучает()
    {
        var cfg = Cfg();
        Provider(cfg, "openrouter");

        var resolver = Resolver(cfg);

        resolver.GetSlice().Providers.Should().ContainSingle()
            .Which.Model.Should().BeNull("модель оплаты не подставляется сама: её выбирает админ");
        resolver.ModelFor("openrouter").Should().BeNull();
        File.Exists(StorePath).Should().BeFalse("пустой конфиг не пишет файла «для порядка»");
    }

    // === Машинное превью: четыре предложения, ноль записей ===

    [Fact]
    public void МашинноеПревью_ЧетыреПредложения_БезЗаписиИБезФайла()
    {
        var cfg = Cfg();
        foreach (var key in new[] { "minimax", "glm", "kimi", "deepseek" }) Provider(cfg, key);
        Preview(cfg, "minimax", ProviderBillingModels.Subscription);
        Preview(cfg, "glm", ProviderBillingModels.Subscription);
        Preview(cfg, "kimi", ProviderBillingModels.Subscription);
        Preview(cfg, "deepseek", ProviderBillingModels.Usage);

        var slice = Resolver(cfg).GetSlice();

        slice.Providers.Select(p => p.Key).Should().Equal("deepseek", "glm", "kimi", "minimax");
        slice.Providers.Select(p => p.Suggestion).Should().Equal(
            ProviderBillingModels.Usage,
            ProviderBillingModels.Subscription,
            ProviderBillingModels.Subscription,
            ProviderBillingModels.Subscription);
        slice.Providers.Should().OnlyContain(p => p.Model == null && p.UpdatedAt == null);
        File.Exists(StorePath).Should().BeFalse("просмотр предложения ничего не записывает");
    }

    [Fact]
    public void Превью_НеЗнаетЧужихКлючейИНеТрогаетНастроенные()
    {
        var cfg = Cfg();
        Provider(cfg, "minimax");
        Preview(cfg, "notinregistry", ProviderBillingModels.Usage);
        Preview(cfg, "minimax", "monthly"); // значение вне списка моделей — не предложение

        var resolver = Resolver(cfg);
        resolver.GetSlice().Providers.Should().ContainSingle().Which.Suggestion.Should().BeNull();

        // Своя запись сильнее предложения: настроенному ключу подсказки больше не положены.
        resolver.TrySetModel("minimax", ProviderBillingModels.Usage, null, "testuser", out var err).Should().BeTrue();
        err.Should().BeNull();
        var row = resolver.GetSlice().Providers.Single();
        row.Model.Should().Be(ProviderBillingModels.Usage);
        row.Suggestion.Should().BeNull();
    }

    // === Перезагрузка: после ручного PUT новый экземпляр читает сохранённый выбор ===

    [Fact]
    public void ПослеРучногоPut_НовыйЭкземплярЧитаетСохранённыйВыбор()
    {
        var cfg = Cfg();
        Provider(cfg, "deepseek", withApiKey: false);
        var resolver = Resolver(cfg);

        resolver.TrySetModel("deepseek", ProviderBillingModels.Usage, null, "testuser", out _).Should().BeTrue();

        var reloaded = Resolver(cfg);
        reloaded.ModelFor("deepseek").Should().Be(ProviderBillingModels.Usage);
        var row = reloaded.GetSlice().Providers.Single();
        row.Key.Should().Be("deepseek");
        row.Model.Should().Be(ProviderBillingModels.Usage);
        row.Connected.Should().BeFalse("известный без ключа остаётся неподключённым");
        row.UpdatedAt.Should().NotBeNull();
        // Аудит правки переживает перезагрузку.
        Store(cfg).Find("deepseek")!.UpdatedBy.Should().Be("testuser");
    }

    // === Конкурентность: две правки одной версии — одна выигрывает ===

    [Fact]
    public void ConcurrentPut_OneWins()
    {
        var store = Store();
        var v0 = T(0);
        store.TrySet(Entry("minimax", ProviderBillingModels.Subscription, v0), null, out _).Should().BeTrue();

        // Два клиента держат одну и ту же версию v0 и пишут поверх неё.
        store.TrySet(Entry("minimax", ProviderBillingModels.Usage, T(1)), v0, out var errA).Should().BeTrue();
        errA.Should().BeNull();
        store.TrySet(Entry("minimax", ProviderBillingModels.Subscription, T(2)), v0, out var errB).Should().BeFalse();
        errB.Should().Be(ProviderBillingStore.ConflictError);

        // Версия изменилась ровно один раз: проигравший не сдвинул её вторично.
        store.Find("minimax")!.Model.Should().Be(ProviderBillingModels.Usage);
        store.Find("minimax")!.UpdatedAt.Should().Be(T(1));
        // И на диске то же состояние.
        Store().Find("minimax")!.UpdatedAt.Should().Be(T(1));
    }

    [Fact]
    public void ПравкаБезВерсии_ПоверхСуществующей_ConflictБезЗаписи()
    {
        var store = Store();
        store.TrySet(Entry("glm", ProviderBillingModels.Subscription, T(0)), null, out _).Should().BeTrue();

        store.TrySet(Entry("glm", ProviderBillingModels.Usage, T(5)), null, out var err).Should().BeFalse();
        err.Should().Be(ProviderBillingStore.ConflictError);
        store.Find("glm")!.Model.Should().Be(ProviderBillingModels.Subscription);
    }

    [Fact]
    public void НеизвестнаяМодель_ОтказЗаписи_ФайлаНет()
    {
        var store = Store();
        store.TrySet(Entry("glm", "monthly", T(0)), null, out var err).Should().BeFalse();
        err.Should().Be(ProviderBillingStore.InvalidError);
        File.Exists(StorePath).Should().BeFalse();
    }

    // === Отказ диска: опубликованный снимок не меняется ===

    [Fact]
    public void ОтказЗаписи_ОпубликованныйСнимокНеМеняется()
    {
        // Каталог стора — отдельный подкаталог: его можно сделать недостижимым, не трогая temp.
        var dataDir = Path.Combine(_tempDir, "data");
        var cfg = Cfg();
        cfg["DataPath"] = Path.Combine(dataDir, "projects.json");
        var store = new ProviderBillingStore(Config(cfg));
        store.TrySet(Entry("kimi", ProviderBillingModels.Subscription, T(0)), null, out _).Should().BeTrue();

        // Каталог стора становится обычным файлом: ни создать его, ни записать в него нельзя.
        // (Файл стора убирает САМ ТЕСТ, чтобы каталог стал пустым для удаления — поэтому
        // следующая правка берёт новый ключ: версия прежней записи тут не проверяется.)
        File.Delete(Path.Combine(dataDir, "provider-billing.json"));
        Directory.Delete(dataDir);
        File.Create(dataDir).Dispose();

        store.TrySet(Entry("zeta", ProviderBillingModels.Usage, T(1)), null, out var err).Should().BeFalse();
        err.Should().Be(ProviderBillingStore.SaveError);

        // Публикация только после успеха записи: отказ диска не трогает снимок в памяти.
        store.All.Should().ContainSingle().Which.Key.Should().Be("kimi");
        store.All.Should().ContainSingle().Which.Model.Should().Be(ProviderBillingModels.Subscription);
        store.All.Should().ContainSingle().Which.UpdatedAt.Should().Be(T(0));
    }

    // === Толерантное чтение и порядок ===

    [Fact]
    public void Чтение_ЗаписьСНеизвестнойМодельюПропускается_ОстальныеЧитаются()
    {
        Directory.CreateDirectory(_tempDir);
        File.WriteAllText(StorePath, """
            [{"key":"glm","model":"subscription","updatedAt":"2026-12-01T12:00:00Z"},
             {"key":"broken","model":"monthly","updatedAt":"2026-12-01T12:00:00Z"}]
            """);

        var store = Store();

        store.All.Should().ContainSingle().Which.Key.Should().Be("glm");
        store.Find("broken").Should().BeNull();
    }

    [Fact]
    public void Снимок_УпорядоченПоКлючу_НезависимоОтПорядкаПравок()
    {
        var store = Store();
        store.TrySet(Entry("zeta", ProviderBillingModels.Usage, T(0)), null, out _).Should().BeTrue();
        store.TrySet(Entry("alpha", ProviderBillingModels.Subscription, T(1)), null, out _).Should().BeTrue();

        store.All.Select(e => e.Key).Should().Equal("alpha", "zeta");
        Store().All.Select(e => e.Key).Should().Equal("alpha", "zeta");
    }
}
