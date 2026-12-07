using System.Net;
using System.Text;
using ClaudeHomeServer.Services.Llm;
using FluentAssertions;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Tests.Services;

// Прогноз окна, дорисовываемый поверх кэша GetAsync: кэш хранит окна с длиной (SpanMinutes),
// Forecast зависит от now и в кэше не живёт — два вызова с одним кэшем и разным now дают
// разный Forecast. Окна без длины (GLM TIME_LIMIT, неизвестный unit) прогноза не имеют —
// forecast == null, без исключения наружу. Формат ответа — живой снимок GLM (как в
// ProviderBalanceGlmTests), сброс окна подстраивается под «сейчас» теста.
public class ProviderBalanceForecastTests : IDisposable
{
    private readonly string _tempDir =
        Path.Combine(Path.GetTempPath(), "balance_forecast_" + Guid.NewGuid().ToString("N"));

    public void Dispose()
    {
        if (Directory.Exists(_tempDir)) Directory.Delete(_tempDir, recursive: true);
    }

    // Ответ GLM: пятичасовое окно (60 % израсходовано, сброс — resetUtc), токен-окно
    // неизвестной единицы (percent без длины) и месячный лимит веб-вызовов (TIME_LIMIT —
    // тоже без длины). nextResetTime — epoch ms, как в живом ответе. Плейсхолдер + Replace,
    // а не интерполяция raw-строки: в JSON подряд идут закрывающие скобки, и интерполяция
    // их съедает.
    private static string Payload(DateTime resetUtc) =>
        RawPayload.Replace("@RESET@", ((DateTimeOffset)resetUtc).ToUnixTimeMilliseconds()
            .ToString(System.Globalization.CultureInfo.InvariantCulture));

    private const string RawPayload = """
        {"code":200,"msg":"Operation successful","success":true,
        "data":{"level":"max","limits":[
        {"type":"TOKENS_LIMIT","unit":3,"number":5,"percentage":60,"nextResetTime":@RESET@},
        {"type":"TOKENS_LIMIT","unit":99,"number":2,"percentage":50,"nextResetTime":@RESET@},
        {"type":"TIME_LIMIT","unit":5,"number":1,"usage":4000,"currentValue":101,
        "nextResetTime":@RESET@}]}}
        """;

    private ProviderBalanceService Service(string json)
    {
        Directory.CreateDirectory(_tempDir);
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(_tempDir, "projects.json"),
            ["LlmProviders:glm:Balance"] = "glm",
            ["LlmProviders:glm:BalanceUrl"] = "https://glm.example.com/quota",
            ["LlmProviders:glm:ApiKey"] = "k",
            // Enabled требует и эндпоинт ходов: без него провайдер выключен (LlmProviderConfig.Enabled)
            ["LlmProviders:glm:AnthropicBaseUrl"] = "https://glm.example.com",
        }).Build();
        var registry = new LlmProviderRegistry(config);
        return new ProviderBalanceService(new FixedFactory(new FixedJsonHandler(json)), registry, config);
    }

    [Fact]
    public async Task KekhNeKhranitPrognoz_DvaVyzovaSRaznymNow_RaznyForecast()
    {
        // Пятичасовое окно в середине: сброс через 2 ч от t1 (прошло 60 % окна).
        // Первый вызов наполняет кэш, второй бьётся в него — но прогноз считается
        // со свежим now и потому разный.
        var t1 = DateTime.UtcNow;
        var svc = Service(Payload(t1.AddHours(2)));
        svc.ForecastClock = () => t1;

        var b1 = await svc.GetAsync("glm", CancellationToken.None);
        svc.ForecastClock = () => t1.AddHours(1);
        var b2 = await svc.GetAsync("glm", CancellationToken.None);

        b1!.Windows![0].SpanMinutes.Should().Be(5 * 60.0);
        b1.Windows[0].Forecast.Should().NotBeNull();
        b1.Windows[0].Forecast!.MinutesToReset.Should().Be(120); // сброс через 2 ч
        // Уровень тревоги (WindowPace.LevelOf) едет в прогнозе полем level: 60 % за 60 %
        // окна → проекция 100 % ≥ 80 (WarnPct) — warn; час спустя проекция 75 % — ok.
        b1.Windows[0].Forecast!.Level.Should().Be("warn");
        b2!.Windows![0].Forecast.Should().NotBeNull();
        b2.Windows[0].Forecast!.MinutesToReset.Should().Be(60);  // час спустя — остался час
        b2.Windows[0].Forecast!.Level.Should().Be("ok");
        b1.Windows[0].Forecast!.MinutesToReset.Should().NotBe(b2.Windows[0].Forecast!.MinutesToReset);
    }

    [Fact]
    public async Task OknoBezDliny_PrognozaNet_BezIshklyucheniya()
    {
        // Окна без длины прогноза не имеют: percent-окно неизвестной единицы и consumed-окно
        // веб-вызовов → forecast null, без исключения наружу; пятичасовое окно прогноз имеет
        var svc = Service(Payload(DateTime.UtcNow.AddHours(2)));

        var b = await svc.GetAsync("glm", CancellationToken.None);

        b!.Windows.Should().HaveCount(3);
        b.Windows![0].Forecast.Should().NotBeNull("пятичасовое окно имеет длину и сброс");
        b.Windows[1].Unit.Should().Be("percent");
        b.Windows[1].SpanMinutes.Should().BeNull();
        b.Windows[1].Forecast.Should().BeNull();
        b.Windows[2].Unit.Should().Be("consumed");
        b.Windows[2].SpanMinutes.Should().BeNull();
        b.Windows[2].Forecast.Should().BeNull();
    }

    [Fact]
    public void AbsurdnayaDlinaOkna_PrognozaNull_BezOverflowException()
    {
        // Провайдер (или прокси) присылает мусор: SpanMinutes = 1e11 > TimeSpan.MaxValue.TotalMinutes
        // (~1.5e10 мин). TimeSpan.FromMinutes кидает OverflowException, а ApplyForecast
        // вызывается вне try/catch — без ограничения длины это 500 на /api/providers/{key}/balance.
        // Окно с абсурдной длиной прогноза не получает, исключения наружу нет
        var balance = new ProviderBalance(true, "%", "50", Windows:
        [
            new ProviderQuotaWindow("Окно квоты", "50", DateTime.UtcNow.AddHours(2), "percent",
                SpanMinutes: 1e11),
        ]);

        var result = ProviderBalanceService.ApplyForecast(balance, DateTime.UtcNow);

        result!.Windows.Should().HaveCount(1);
        result.Windows![0].Forecast.Should().BeNull();
    }

    [Fact]
    public void NePercentOkna_PrognozaNePoluchayut()
    {
        // Прогноз — только percent-окнам: count (параллельные сессии Kimi), consumed (веб-вызовы
        // GLM) и alive (платформы FreeLLM) его не получают. Значения ЧИСЛОВЫЕ и длина со сбросом
        // разобраны — единственная преграда прогнозу юнит: в реальных окнах эти юниты носят
        // «N/M» (не парсится как double), но полагаться на это нельзя — юнит режет сам ApplyForecast
        var reset = DateTime.UtcNow.AddHours(2);
        var balance = new ProviderBalance(true, "%", "50", Windows:
        [
            new ProviderQuotaWindow("Параллельные сессии", "50", reset, "count", SpanMinutes: 300),
            new ProviderQuotaWindow("Веб-вызовы", "80", reset, "consumed", SpanMinutes: 43200),
            new ProviderQuotaWindow("Провайдеры", "90", reset, "alive", SpanMinutes: 1440),
        ]);

        var result = ProviderBalanceService.ApplyForecast(balance, DateTime.UtcNow);

        result!.Windows.Should().HaveCount(3);
        result.Windows.Should().OnlyContain(w => w.Forecast == null);
    }

    // HttpClient с фиксированным JSON-ответом — сеть в тесте нет
    private sealed class FixedJsonHandler(string json) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct) =>
            Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(json, Encoding.UTF8, "application/json"),
            });
    }

    private sealed class FixedFactory(HttpMessageHandler handler) : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => new(handler);
    }
}