using System.Net.Http;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Llm;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// Разбор ответа GET {BalanceUrl} локального gpt-proxy (/v1/subscription-usage →
// chatgpt.com/backend-api/wham/usage). Эндпоинт недокументированный, контракт фиксируем
// тестами: used_percent — ИЗРАСХОДОВАНО (показываем остаток), длительность подписи — из
// фактической limit_window_seconds, reset_at — unix-секунды, credits не разбираем.
// Здесь же контракт полномочия: запрос квоты строится только с BalanceSecret (заголовок
// X-Quota-Token); «dummy»-ключа ходов для этого не достаточно — без полномочия запроса нет.
public class ProviderBalanceChatGptTests
{
    // Живоподобный payload: 5-часовое окно израсходовано на 37%, неделя — на 12%
    private const string RealPayload = """
        {"plan_type":"plus",
        "rate_limit":{"allowed":true,"limit_reached":false,
          "primary_window":{"used_percent":37,"limit_window_seconds":18000,
            "reset_after_seconds":7200,"reset_at":1763740800},
          "secondary_window":{"used_percent":12,"limit_window_seconds":604800,
            "reset_after_seconds":345600,"reset_at":1764201600}},
        "credits":{"has_credits":false,"unlimited":false,"balance":null}}
        """;

    private static ProviderBalance? Parse(string json) =>
        ProviderBalanceService.ParseChatGptUsage(JsonDocument.Parse(json).RootElement);

    private static DateTime Unix(long seconds) =>
        DateTimeOffset.FromUnixTimeSeconds(seconds).UtcDateTime;

    [Fact]
    public void ЖивойОтвет_ОсновноеОкно_Пятичасовое()
    {
        var b = Parse(RealPayload);

        b.Should().NotBeNull();
        b!.Available.Should().BeTrue();
        b.Currency.Should().Be("%");
        b.TotalBalance.Should().Be("63"); // 100 − 37
        b.ResetsAt.Should().Be(Unix(1763740800));
        b.TrackHistory.Should().BeTrue();
    }

    [Fact]
    public void ЖивойОтвет_ПодписиИзФактическойДлительностиОкон()
    {
        var b = Parse(RealPayload);

        b!.Windows.Should().HaveCount(2);
        b.Windows![0].Label.Should().Be("5 часов"); // 18000 с
        b.Windows[0].Unit.Should().Be("percent");
        b.Windows[0].ResetsAt.Should().Be(Unix(1763740800));
        b.Windows[1].Label.Should().Be("Неделя"); // 604800 с
        b.Windows[1].Value.Should().Be("88");
        b.Windows[1].ResetsAt.Should().Be(Unix(1764201600));
    }

    [Fact]
    public void OknaChatGpt_NesutDlinuIzLimitWindowSeconds()
    {
        // SpanMinutes = limit_window_seconds / 60: 18000 с → 5 часов, 604800 с → неделя.
        // По длине прогноз дорисовывается поверх кэша
        var b = Parse(RealPayload);

        b!.Windows![0].SpanMinutes.Should().Be(300.0);
        b.Windows[1].SpanMinutes.Should().Be(7 * 24 * 60.0);
    }

    [Fact]
    public void ЖивойОтвет_PlanLabel_ТипПодпискиСБольшойБуквы()
    {
        Parse(RealPayload)!.PlanLabel.Should().Be("Plus");
    }

    [Fact]
    public void ЖивойОтветPro_PrimaryНедельный_SecondaryNull_ИсторииНет()
    {
        // Живой снимок 23.11.2026 (подписка Pro): primary — недельное окно (604800 с),
        // secondary_window=null. Окно показываем, но в историю не пишем: ряд графика ведётся
        // по пятичасовому окну, и точки недели смешали бы шкалы (ревью Глеба)
        const string json = """
            {"plan_type":"pro",
            "rate_limit":{"allowed":true,"limit_reached":false,
              "primary_window":{"used_percent":12,"limit_window_seconds":604800,
                "reset_after_seconds":595057,"reset_at":1796056955},
              "secondary_window":null},
            "credits":{"has_credits":false,"unlimited":false,"balance":"0"}}
            """;
        var b = Parse(json);

        b.Should().NotBeNull();
        b!.TotalBalance.Should().Be("88");
        b.ResetsAt.Should().Be(Unix(1796056955));
        b.Windows.Should().HaveCount(1);
        b.Windows![0].Label.Should().Be("Неделя");
        b.Windows[0].Unit.Should().Be("percent");
        b.TrackHistory.Should().BeFalse();
        b.PlanLabel.Should().Be("Pro");
    }

    [Fact]
    public void ТолькоSecondary_ФолбэкБезИстории()
    {
        // Primary не разобрался (used_percent мусор): основным становится недельное окно,
        // но точку в ряд графика писать нельзя — шкала другая
        const string json = """
            {"plan_type":"pro",
            "rate_limit":{"allowed":true,
              "primary_window":{"used_percent":"много","limit_window_seconds":18000},
              "secondary_window":{"used_percent":12,"limit_window_seconds":604800,"reset_at":1764201600}}}
            """;
        var b = Parse(json);

        b.Should().NotBeNull();
        b!.TotalBalance.Should().Be("88");
        b.Windows.Should().HaveCount(1);
        b.Windows![0].Label.Should().Be("Неделя");
        b.TrackHistory.Should().BeFalse();
        b.PlanLabel.Should().Be("Pro");
    }

    [Fact]
    public void БезОкон_Null()
    {
        Parse("""{"plan_type":"plus","rate_limit":{"allowed":true,"limit_reached":false}}""")
            .Should().BeNull();
    }

    [Fact]
    public void БезRateLimit_Null()
    {
        Parse("""{"plan_type":"plus","credits":{"balance":10}}""").Should().BeNull();
    }

    [Fact]
    public void МусорныеТипы_ОкноПропускаетсяБезИсключений()
    {
        // bool/object в used_percent — ReadNumber обязан пережить, оба окна мусорные → null
        const string json = """
            {"rate_limit":{
              "primary_window":{"used_percent":true,"limit_window_seconds":{"x":1}},
              "secondary_window":{"used_percent":[1,2],"reset_at":"завтра"}}}
            """;
        Parse(json).Should().BeNull();
    }

    [Fact]
    public void ИзрасходованоБольше100_ОстатокЗажатВНоль()
    {
        const string json = """
            {"rate_limit":{"primary_window":{"used_percent":130,"limit_window_seconds":18000,"reset_at":1763740800}}}
            """;
        Parse(json)!.TotalBalance.Should().Be("0");
    }

    [Fact]
    public void БезДлительностиОкна_ПодписьБезПериода()
    {
        // limit_window_seconds нет — «пять часов» из воздуха не берём
        const string json = """
            {"rate_limit":{"primary_window":{"used_percent":50,"reset_at":1763740800}}}
            """;
        var b = Parse(json);

        b!.Windows![0].Label.Should().Be("Окно квоты");
        b.Windows[0].SpanMinutes.Should().BeNull(); // длины нет — прогноза не будет
        b.Windows[0].ResetsAt.Should().Be(Unix(1763740800));
    }

    [Fact]
    public void БезResetAt_ОкноЖивётСбросПустой()
    {
        // Кривой таймстемп гасит ТОЛЬКО ResetsAt, а не окно целиком
        const string json = """
            {"rate_limit":{"primary_window":{"used_percent":50,"limit_window_seconds":18000}}}
            """;
        var b = Parse(json);

        b!.TotalBalance.Should().Be("50");
        b.ResetsAt.Should().BeNull();
        b.Windows![0].ResetsAt.Should().BeNull();
    }

    [Fact]
    public void БезPlanType_PlanLabelПуст()
    {
        const string json = """
            {"rate_limit":{"primary_window":{"used_percent":10,"limit_window_seconds":18000}}}
            """;
        Parse(json)!.PlanLabel.Should().BeNull();
    }

    [Fact]
    public void ПустойОтвет_Null()
    {
        Parse("""{"unrelated":1}""").Should().BeNull();
    }

    // --- Полномочие чтения квоты: отдельный секрет бэкенда, а не «dummy»-ключ ходов ---

    // Живой конфиг провайдера: ApiKey есть и равен «dummy» — этот ключ известен песочнице и
    // чатам (уходит в env процесса CLI), поэтому полномочием квоты не является
    private static LlmProviderConfig GptProvider(string balanceSecret) => new()
    {
        Key = "gpt",
        ApiKey = "dummy",
        Balance = "chatgpt",
        BalanceUrl = "http://127.0.0.1:4141/v1/subscription-usage",
        BalanceSecret = balanceSecret,
    };

    [Theory]
    [InlineData("")]
    [InlineData("   ")]
    public void БезПолномочия_ЗапросаКвотыНетВовсе(string balanceSecret)
    {
        // Не «запрос с пустым заголовком», а отсутствие запроса (fail closed):
        // прокси без данных не зовётся вовсе
        ProviderBalanceService.BuildChatGptQuotaRequest(GptProvider(balanceSecret)).Should().BeNull();
    }

    [Fact]
    public void NullПолномочие_ЗапросаКвотыНет()
    {
        var p = GptProvider("s3cret");
        p.BalanceSecret = null!;

        ProviderBalanceService.BuildChatGptQuotaRequest(p).Should().BeNull();
    }

    [Fact]
    public void БезUrl_ЗапросаКвотыНетДажеСПолномочием()
    {
        var p = GptProvider("s3cret");
        p.BalanceUrl = "";

        ProviderBalanceService.BuildChatGptQuotaRequest(p).Should().BeNull();
    }

    [Fact]
    public void СПолномочием_ЗапросНесётТолькоXQuotaToken()
    {
        var req = ProviderBalanceService.BuildChatGptQuotaRequest(GptProvider("s3cret"));

        req.Should().NotBeNull();
        req!.Method.Should().Be(HttpMethod.Get);
        req.RequestUri!.ToString().Should().Be("http://127.0.0.1:4141/v1/subscription-usage");
        // Ключа ходов в запросе квоты нет: ни в Authorization, ни отдельным заголовком
        req.Headers.Authorization.Should().BeNull();
        // Имя заголовка — часть контракта с прокси (src/routes/subscription-usage/route.ts),
        // поэтому здесь оно литералом: константа не должна уехать в другую строку молча
        ProviderBalanceService.ChatGptQuotaHeader.Should().Be("X-Quota-Token");
        req.Headers.TryGetValues("X-Quota-Token", out var values).Should().BeTrue();
        values!.Single().Should().Be("s3cret");
    }
}
