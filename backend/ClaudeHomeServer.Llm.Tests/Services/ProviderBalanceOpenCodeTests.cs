using System.Text.Json;
using ClaudeHomeServer.Services.Llm;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// Разбор ответа GET {BalanceUrl} OpenCode Go (/inference/go/v1/usage). Контракт фиксируем
// тестами: три окна rolling/weekly/monthly, percent — ИЗРАСХОДОВАНО (показываем остаток),
// resetsAt приходит ISO-8601 строкой (не unix), status "ok" — рабочее окно, "rate-limited"/limited/exceeded — исчерпанное (остаток 0), прочие — недействительно.
// Порядок окон в ответе произвольный, но в выдаче он фиксирован контрактом
// rolling → weekly → monthly: основным считается самое короткое окно, по нему идёт история.
public class ProviderBalanceOpenCodeTests
{
    // Живоподобный payload: 5-часовое окно израсходовано на 25%, неделя — на 40%, месяц — на 10%
    private const string RealPayload = """
        {"usage":{
          "rolling":{"status":"ok","percent":25,"resetsAt":"2026-11-24T12:00:00Z"},
          "weekly":{"status":"ok","percent":40,"resetsAt":"2026-11-28T00:00:00Z"},
          "monthly":{"status":"ok","percent":10,"resetsAt":"2026-12-01T00:00:00Z"}}}
        """;

    private static ProviderBalance? Parse(string json) =>
        ProviderBalanceService.ParseOpenCodeUsage(JsonDocument.Parse(json).RootElement);

    private static DateTime Iso(string s) => DateTimeOffset.Parse(s).UtcDateTime;

    [Fact]
    public void ЖивойОтвет_ТриОкна_ОсновноеПятичасовое()
    {
        var b = Parse(RealPayload);

        b.Should().NotBeNull();
        b!.Available.Should().BeTrue();
        b.Currency.Should().Be("%");
        // Основное — самое короткое окно: из него TotalBalance и ResetsAt
        b.TotalBalance.Should().Be("75"); // 100 − 25
        b.ResetsAt.Should().Be(Iso("2026-11-24T12:00:00Z"));
        b.TrackHistory.Should().BeTrue();
    }

    [Fact]
    public void ЖивойОтвет_ПодписиИОстаткиВсехОкон()
    {
        var b = Parse(RealPayload);

        b!.Windows.Should().HaveCount(3);
        b.Windows![0].Label.Should().Be("5 часов");
        b.Windows[0].Value.Should().Be("75");
        b.Windows[0].Unit.Should().Be("percent");
        b.Windows[0].ResetsAt.Should().Be(Iso("2026-11-24T12:00:00Z"));

        b.Windows[1].Label.Should().Be("Неделя");
        b.Windows[1].Value.Should().Be("60"); // 100 − 40
        b.Windows[1].ResetsAt.Should().Be(Iso("2026-11-28T00:00:00Z"));

        b.Windows[2].Label.Should().Be("Месяц");
        b.Windows[2].Value.Should().Be("90"); // 100 − 10
        b.Windows[2].ResetsAt.Should().Be(Iso("2026-12-01T00:00:00Z"));
    }

    [Fact]
    public void OknaOpenCode_NesutDlinuKontrakta()
    {
        // SpanMinutes фиксированы контрактом Go Plus: 5 часов / неделя / 30 суток —
        // по длине прогноз дорисовывается поверх кэша
        var b = Parse(RealPayload);

        b!.Windows![0].SpanMinutes.Should().Be(5 * 60.0);
        b.Windows[1].SpanMinutes.Should().Be(7 * 24 * 60.0);
        b.Windows[2].SpanMinutes.Should().Be(30.0 * 24 * 60);
    }

    [Fact]
    public void ПорядокОкон_НеЗависитОтПорядкаВОтвете()
    {
        // Ответ пришёл в обратном порядке — выдача всё равно rolling → weekly → monthly,
        // иначе основным окном (и рядом истории) оказалось бы случайное
        const string json = """
            {"usage":{
              "monthly":{"status":"ok","percent":10,"resetsAt":"2026-12-01T00:00:00Z"},
              "weekly":{"status":"ok","percent":40,"resetsAt":"2026-11-28T00:00:00Z"},
              "rolling":{"status":"ok","percent":25,"resetsAt":"2026-11-24T12:00:00Z"}}}
            """;
        var b = Parse(json);

        b!.Windows!.Select(w => w.Label).Should().Equal("5 часов", "Неделя", "Месяц");
        b.TotalBalance.Should().Be("75");
        b.ResetsAt.Should().Be(Iso("2026-11-24T12:00:00Z"));
    }

    [Theory]
    [InlineData("rate-limited")]
    [InlineData("limited")]
    [InlineData("exceeded")]
    public void StatusЛимит_ОкноИсчерпано(string status)
    {
        // Живой ответ 04.12.2026: неделя {"status":"rate-limited","percent":100}, ходы ловят 402.
        // Окно не прячем: показываем его израсходованным целиком (остаток 0) — карточка ставит «Предел»
        const string template = """
            {"usage":{
              "rolling":{"status":"ok","percent":0,"resetsAt":"2026-12-04T17:14:54.324Z"},
              "weekly":{"status":"__STATUS__","percent":40,"resetsAt":"2026-12-07T00:00:00.000Z"},
              "monthly":{"status":"ok","percent":61,"resetsAt":"2026-12-26T06:37:46.000Z"}}}
            """;
        var b = Parse(template.Replace("__STATUS__", status))!;

        b.Windows!.Select(w => w.Label).Should().Equal("5 часов", "Неделя", "Месяц");
        b.Windows![1].Value.Should().Be("0");
        b.Windows![1].ResetsAt.Should().Be(Iso("2026-12-07T00:00:00Z"));
        b.TotalBalance.Should().Be("100", "основное окно — по-прежнему пятичасовое");
        b.TrackHistory.Should().BeTrue();
    }

    [Theory]
    [InlineData("unavailable")]
    [InlineData("error")]
    public void StatusНеOk_ОкноПропускается(string status)
    {
        // Окно с нерабочим статусом не показываем: значение из него не выдумываем
        const string template = """
            {"usage":{
              "rolling":{"status":"__STATUS__","percent":25,"resetsAt":"2026-11-24T12:00:00Z"},
              "weekly":{"status":"ok","percent":40,"resetsAt":"2026-11-28T00:00:00Z"}}}
            """;
        var b = Parse(template.Replace("__STATUS__", status));

        b!.Windows.Should().HaveCount(1);
        b.Windows![0].Label.Should().Be("Неделя");
        b.TotalBalance.Should().Be("60");
        // Основным стало недельное окно, но в ряд графика оно не пишется: шкала другая
        b.TrackHistory.Should().BeFalse();
    }

    [Fact]
    public void StatusНеOk_УРоллинг_ОсновнымСтановитсяНеделя()
    {
        const string json = """
            {"usage":{
              "rolling":{"status":"unavailable","percent":25},
              "weekly":{"status":"ok","percent":40,"resetsAt":"2026-11-28T00:00:00Z"}}}
            """;
        var b = Parse(json);

        b!.Windows.Should().HaveCount(1);
        b.Windows![0].Label.Should().Be("Неделя");
        b.TotalBalance.Should().Be("60");
        b.ResetsAt.Should().Be(Iso("2026-11-28T00:00:00Z"));
        b.TrackHistory.Should().BeFalse();
    }

    [Fact]
    public void СтатусРегистрНеВажен()
    {
        // «OK» — тот же рабочий статус, что «ok»
        const string json = """
            {"usage":{"rolling":{"status":"OK","percent":25}}}
            """;
        Parse(json)!.Windows![0].Label.Should().Be("5 часов");
    }

    [Fact]
    public void ПустойUsage_Null()
    {
        Parse("""{"usage":{}}""").Should().BeNull();
    }

    [Fact]
    public void БезБлокаUsage_Null()
    {
        Parse("""{"unrelated":1}""").Should().BeNull();
    }

    [Fact]
    public void ВсеОкнаМусорные_Null()
    {
        const string json = """
            {"usage":{
              "rolling":{"status":"ok","percent":"много"},
              "weekly":{"status":"ok","percent":null},
              "monthly":{"status":"ok"}}}
            """;
        Parse(json).Should().BeNull();
    }

    [Fact]
    public void ИзрасходованоБольше100_ОстатокЗажатВНоль()
    {
        Parse("""{"usage":{"rolling":{"status":"ok","percent":130}}}""")!.TotalBalance.Should().Be("0");
    }

    [Fact]
    public void ОтрицательныйPercent_ОстатокНеВыше100()
    {
        Parse("""{"usage":{"rolling":{"status":"ok","percent":-5}}}""")!.TotalBalance.Should().Be("100");
    }

    [Fact]
    public void ДробныйПроцент_ОстатокСОднимЗнаком()
    {
        // Инвариантная культура: «62.5», а не «62,5»
        Parse("""{"usage":{"rolling":{"status":"ok","percent":37.5}}}""")!.TotalBalance.Should().Be("62.5");
    }

    [Fact]
    public void БезResetsAt_ОкноЖивётСбросПустой()
    {
        // Кривой/отсутствующий resetsAt гасит ТОЛЬКО срок сброса, а не окно целиком
        Parse("""{"usage":{"rolling":{"status":"ok","percent":50,"resetsAt":"завтра"}}}""")!
            .Windows![0].ResetsAt.Should().BeNull();
        Parse("""{"usage":{"rolling":{"status":"ok","percent":50}}}""")!.TotalBalance.Should().Be("50");
    }

    [Fact]
    public void ResetsAtСоСмещением_ПриводитсяКUtc()
    {
        // OpenCode присылает ISO-строку; смещение в ней — не повод хранить локальное время
        Parse("""{"usage":{"rolling":{"status":"ok","percent":10,"resetsAt":"2026-11-24T15:00:00+03:00"}}}""")!
            .ResetsAt.Should().Be(new DateTime(2026, 11, 24, 12, 0, 0, DateTimeKind.Utc));
    }

    [Fact]
    public void ТолькоМесячноеОкно_ОсновноеМесячное()
    {
        const string json = """
            {"usage":{"monthly":{"status":"ok","percent":10,"resetsAt":"2026-12-01T00:00:00Z"}}}
            """;
        var b = Parse(json);

        b!.Windows.Should().HaveCount(1);
        b.Windows![0].Label.Should().Be("Месяц");
        b.TotalBalance.Should().Be("90");
    }
}
