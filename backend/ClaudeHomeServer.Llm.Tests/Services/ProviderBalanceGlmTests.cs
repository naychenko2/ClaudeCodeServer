using System.Text.Json;
using ClaudeHomeServer.Services.Llm;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// Разбор ответа GET {BalanceUrl}/monitor/usage/quota/limit подписки GLM (z.ai) Coding Plan.
// Эндпоинт недокументированный, контракт фиксируем тестами по реальному ответу — снимок
// живого запроса 07.08.2026 с настоящим ключом (сам ключ в фикстуре не участвует).
public class ProviderBalanceGlmTests
{
    // Живой payload (снимок 07.08.2026): два окна токенов (5 часов израсходовано на 60%,
    // неделя — на 28%) и месячный лимит веб-вызовов (101/4000).
    private const string RealPayload = """
        {"code":200,"msg":"Operation successful","success":true,
        "data":{"level":"max","limits":[
        {"type":"TOKENS_LIMIT","unit":3,"number":5,"percentage":60,"nextResetTime":1786101061032},
        {"type":"TOKENS_LIMIT","unit":6,"number":1,"percentage":28,"nextResetTime":1786308142998},
        {"type":"TIME_LIMIT","unit":5,"number":1,"usage":4000,"currentValue":101,"remaining":3899,
        "percentage":2,"nextResetTime":1786567342991,
        "usageDetails":[{"modelCode":"search-prime","usage":93},
        {"modelCode":"web-reader","usage":8},{"modelCode":"zread","usage":0}]}]}}
        """;

    // Живой payload кредитных тарифов (снимок 21.11.2026): z.ai перевёл Coding Plan на кредиты,
    // percent-окна едут с type=CREDIT_LIMIT, семантика прежняя (percentage — израсходовано,
    // nextResetTime — epoch ms). Поля usage/currentValue/remaining (кредиты: лимит/израсходовано/
    // остаток) percent-окнам не нужны и игнорируются. level:"max" — метаданные плана, вне разбора.
    private const string CreditPayload = """
        {"code":200,"msg":"Operation successful","data":{"limits":[
         {"type":"CREDIT_LIMIT","unit":3,"number":5,"usage":28000,"currentValue":5485,"remaining":22514,"percentage":19,"nextResetTime":1795282871842},
         {"type":"CREDIT_LIMIT","unit":6,"number":1,"usage":140000,"currentValue":5485,"remaining":134514,"percentage":3,"nextResetTime":1795869274983}
        ],"level":"max"},"success":true}
        """;

    private static ProviderBalance? Parse(string json) =>
        ProviderBalanceService.ParseGlmQuota(JsonDocument.Parse(json).RootElement);

    [Fact]
    public void ЖивойОтвет_ОсновноеОкно_Пятичасовое()
    {
        var b = Parse(RealPayload);

        b.Should().NotBeNull();
        b!.Available.Should().BeTrue();
        b.Currency.Should().Be("%");
        b.TotalBalance.Should().Be("40"); // 100 − 60
        b.ResetsAt.Should().Be(DateTimeOffset.FromUnixTimeMilliseconds(1786101061032).UtcDateTime);
        b.TrackHistory.Should().BeTrue();
    }

    [Fact]
    public void ЖивойОтвет_ТриОкнаВПорядкеДлительности()
    {
        var b = Parse(RealPayload);

        b!.Windows.Should().HaveCount(3);
        // Короткое (5 часов) первым, затем неделя, затем месячный лимит веб-вызовов
        b.Windows![0].Label.Should().Be("5 часов");
        b.Windows[0].Value.Should().Be("40"); // 100 − 60
        b.Windows[0].Unit.Should().Be("percent");
        b.Windows[0].ResetsAt.Should().Be(DateTimeOffset.FromUnixTimeMilliseconds(1786101061032).UtcDateTime);

        b.Windows[1].Label.Should().Be("Неделя");
        b.Windows[1].Value.Should().Be("72"); // 100 − 28
        b.Windows[1].Unit.Should().Be("percent");
        b.Windows[1].ResetsAt.Should().Be(DateTimeOffset.FromUnixTimeMilliseconds(1786308142998).UtcDateTime);
    }

    [Fact]
    public void ОкнаGLM_NesutDlinuOknaDlyaPrognoza()
    {
        // SpanMinutes — длина окна (unit×number): по ней прогноз дорисовывается поверх кэша.
        // TIME_LIMIT (веб-вызовы) длины не имеет — прогноза у него не будет
        var b = Parse(RealPayload);

        b!.Windows![0].SpanMinutes.Should().Be(5 * 60.0);    // 5 часов (unit=3 × 5)
        b.Windows[1].SpanMinutes.Should().Be(7 * 24 * 60.0); // неделя (unit=6 × 1)
        b.Windows[2].SpanMinutes.Should().BeNull();
    }

    [Fact]
    public void NeizvestnyUnitGLM_DlinyNet()
    {
        // Код unit недокументирован: неизвестный → длина не выдумывается, прогноза нет
        const string json = """
            {"data":{"limits":[
            {"type":"TOKENS_LIMIT","unit":99,"number":2,"percentage":50,"nextResetTime":1786101061032}]}}
            """;
        Parse(json)!.Windows![0].SpanMinutes.Should().BeNull();
    }

    [Fact]
    public void ЖивойОтвет_ВебВызовы_ТретьимОкномConsumed()
    {
        var b = Parse(RealPayload);

        var tools = b!.Windows![2];
        tools.Label.Should().Be("Веб-вызовы"); // НЕ «Месяц» — иначе читалось бы как квота токенов
        tools.Value.Should().Be("101/4000");
        tools.Unit.Should().Be("consumed"); // накопительный расход со сбросом, не моментальная занятость
        tools.ResetsAt.Should().Be(DateTimeOffset.FromUnixTimeMilliseconds(1786567342991).UtcDateTime);
    }

    [Fact]
    public void КредитныйОтвет_ДваПроцентныхОкнаОстатком()
    {
        var b = Parse(CreditPayload);

        b.Should().NotBeNull();
        b!.Available.Should().BeTrue();
        b.Currency.Should().Be("%");
        b.TotalBalance.Should().Be("81"); // 100 − 19, основное окно — 5 часов
        b.ResetsAt.Should().Be(DateTimeOffset.FromUnixTimeMilliseconds(1795282871842).UtcDateTime);
        b.TrackHistory.Should().BeTrue(); // основное окно часовое (unit=3) — историю ведём
        b.Windows.Should().HaveCount(2);
        // Короткое (5 часов) первым, недельное вторым — сортировка по длительности
        b.Windows![0].Label.Should().Be("5 часов");
        b.Windows[0].Value.Should().Be("81"); // 100 − 19
        b.Windows[0].Unit.Should().Be("percent");
        b.Windows[0].ResetsAt.Should().Be(DateTimeOffset.FromUnixTimeMilliseconds(1795282871842).UtcDateTime);

        b.Windows[1].Label.Should().Be("Неделя");
        b.Windows[1].Value.Should().Be("97"); // 100 − 3
        b.Windows[1].Unit.Should().Be("percent");
        b.Windows[1].ResetsAt.Should().Be(DateTimeOffset.FromUnixTimeMilliseconds(1795869274983).UtcDateTime);
    }

    [Fact]
    public void КредитноеОкноСМусорнымПроцентом_ПропущеноБезПотериОстальных()
    {
        // Битое кредитное окно не должно ронять валидное соседнее — как у TOKENS_LIMIT
        const string json = """
            {"data":{"limits":[
            {"type":"CREDIT_LIMIT","unit":3,"number":5,"percentage":true},
            {"type":"CREDIT_LIMIT","unit":6,"number":1,"percentage":3,"nextResetTime":1795869274983}]}}
            """;
        var b = Parse(json);

        b!.Windows.Should().HaveCount(1);
        b.Windows![0].Label.Should().Be("Неделя");
        b.Windows[0].Value.Should().Be("97");
        b.TotalBalance.Should().Be("97");
    }

    [Fact]
    public void СмешанныйОтвет_КредитноеИТокенсноеОкнаВместе()
    {
        // Переходный период: старое и новое окно в одном ответе — оба разбираются,
        // сортировка по длительности, а не по типу
        const string json = """
            {"data":{"limits":[
            {"type":"TOKENS_LIMIT","unit":3,"number":5,"percentage":60,"nextResetTime":1786101061032},
            {"type":"CREDIT_LIMIT","unit":6,"number":1,"percentage":3,"nextResetTime":1795869274983}]}}
            """;
        var b = Parse(json);

        b!.Windows.Should().HaveCount(2);
        b.Windows![0].Label.Should().Be("5 часов");
        b.Windows[0].Value.Should().Be("40");
        b.Windows[1].Label.Should().Be("Неделя");
        b.Windows[1].Value.Should().Be("97");
        b.TrackHistory.Should().BeTrue(); // основное окно — часовое TOKENS_LIMIT
    }

    [Fact]
    public void БезЧасовогоОкна_ОсновноеНедельноеИсторияНеВедётся()
    {
        // Провайдер перестал отдавать 5-часовое окно: единственное токен-окно — недельное,
        // оно же основное. Историю по нему не ведём — ряд графика другой
        const string json = """
            {"data":{"limits":[
            {"type":"TOKENS_LIMIT","unit":6,"number":1,"percentage":28,"nextResetTime":1786308142998}]}}
            """;
        var b = Parse(json);

        b!.TotalBalance.Should().Be("72");
        b.Windows.Should().HaveCount(1);
        b.Windows![0].Label.Should().Be("Неделя");
        b.TrackHistory.Should().BeFalse();
    }

    [Fact]
    public void НеизвестныйUnit_ПодписьБезПериода()
    {
        // Код unit недокументентирован: незнакомый → длительность неизвестна, период в подписи
        // не выдумываем. Часовым такое окно не считаем — история не ведётся
        const string json = """
            {"data":{"limits":[
            {"type":"TOKENS_LIMIT","unit":99,"number":2,"percentage":50,"nextResetTime":1786101061032}]}}
            """;
        var b = Parse(json);

        b!.TotalBalance.Should().Be("50");
        b.Windows![0].Label.Should().Be("Окно квоты");
        b.TrackHistory.Should().BeFalse();
    }

    [Fact]
    public void ЧислаСтрокой_Разбираются()
    {
        // percentage / currentValue / usage могут прийти строками
        const string json = """
            {"data":{"limits":[
            {"type":"TOKENS_LIMIT","unit":3,"number":5,"percentage":"60","nextResetTime":1786101061032},
            {"type":"TIME_LIMIT","unit":5,"number":1,"usage":"4000","currentValue":"101",
            "nextResetTime":1786567342991}]}}
            """;
        var b = Parse(json);

        b!.TotalBalance.Should().Be("40");
        b.Windows![0].Value.Should().Be("40");
        b.Windows[1].Value.Should().Be("101/4000");
    }

    [Fact]
    public void ПроцентВнеДиапазона_Обрезается()
    {
        const string json = """
            {"data":{"limits":[
            {"type":"TOKENS_LIMIT","unit":3,"number":5,"percentage":150,"nextResetTime":1786101061032}]}}
            """;
        Parse(json)!.Windows![0].Value.Should().Be("0");
    }

    [Fact]
    public void НеразборчивыйПроцент_ОкноПропускается()
    {
        // ReadNumber не должен падать на bool/object — разборщик обязан пережить мусор;
        // битое токен-окно не должно ронять валидный TIME_LIMIT и наоборот
        const string json = """
            {"data":{"limits":[
            {"type":"TOKENS_LIMIT","unit":3,"number":5,"percentage":true},
            {"type":"TOKENS_LIMIT","unit":6,"number":1,"percentage":28,"nextResetTime":1786308142998}]}}
            """;
        var b = Parse(json);

        b!.Windows.Should().HaveCount(1);
        b.TotalBalance.Should().Be("72");
    }

    [Fact]
    public void НеразборчивыйConsumed_ОкноВебВызововПропускается()
    {
        // currentValue не разобрать — consumed-окно не добавляем, токен-окна живут
        const string json = """
            {"data":{"limits":[
            {"type":"TOKENS_LIMIT","unit":3,"number":5,"percentage":60,"nextResetTime":1786101061032},
            {"type":"TIME_LIMIT","unit":5,"number":1,"usage":4000,"currentValue":false}]}}
            """;
        var b = Parse(json);

        b!.Windows.Should().HaveCount(1);
        b.Windows![0].Unit.Should().Be("percent");
    }

    [Fact]
    public void ТолькоЛимитИнструментов_БезТокенов_Null()
    {
        // Общей безоконной квоты токенов у GLM нет — без percent-окон баланс показать нечем
        const string json = """
            {"data":{"limits":[
            {"type":"TIME_LIMIT","unit":5,"number":1,"usage":4000,"currentValue":101,
            "nextResetTime":1786567342991}]}}
            """;
        Parse(json).Should().BeNull();
    }

    [Fact]
    public void НетМассиваLimits_Null()
    {
        Parse("""{}""").Should().BeNull();
        Parse("""{"data":{"level":"max"}}""").Should().BeNull();
    }
}
