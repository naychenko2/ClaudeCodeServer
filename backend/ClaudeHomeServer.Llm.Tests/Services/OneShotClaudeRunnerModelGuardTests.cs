using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Tests.Services;

// Guard маршрутизации модели one-shot (Р39): модель, не относящаяся ни к одному настроенному
// провайдеру, деградирует в дефолт CLI — как модель провайдера с пустым ключом (NormalizeModel).
// На площадке RR слоты заполнили раньше секции LlmProviders — one-shot шёл native Claude
// с чужим id («Not logged in» без подписки, 404 у живой) и «Обновить название чата» стояло.
// Родные модели Claude не трогаются: нативный вызов для них легален. Зовётся в RunCliAsync
// после ResolveModel — модель выключенного провайдера сюда не доходит (BuildCliEnv бросает).
public class OneShotClaudeRunnerModelGuardTests
{
    private static OneShotClaudeRunner MkRunner(params (string Key, string Model, string ApiKey)[] providers)
    {
        var dict = new Dictionary<string, string?>();
        for (var i = 0; i < providers.Length; i++)
        {
            var (key, model, apiKey) = providers[i];
            dict[$"LlmProviders:{key}:DisplayName"] = key;
            dict[$"LlmProviders:{key}:AnthropicBaseUrl"] = $"https://{key}.example.com/anthropic";
            dict[$"LlmProviders:{key}:ApiKey"] = apiKey;
            dict[$"LlmProviders:{key}:Models:0:Id"] = model;
        }
        var config = TestConfig.Build(dict);
        return new OneShotClaudeRunner(new LlmProviderRegistry(config), TestLauncherFactory.Instance, config);
    }

    [Fact]
    public void МодельБезПровайдера_ДеградируетВДефолтCli()
    {
        // Слот указывает на модель провайдера, секция которого в конфиге отсутствует (Р39)
        var runner = MkRunner(("opencode", "deepseek-v4.1-flash", "sk-live"));

        runner.RouteModel("glm-5.4").Should().BeNull();
    }

    [Theory]
    [InlineData("haiku")]
    [InlineData("opus[1m]")]
    [InlineData("claude-haiku-5-5")]
    public void РодныеМоделиClaude_ИдутКакЕсть(string model)
    {
        var runner = MkRunner(("opencode", "deepseek-v4.1-flash", "sk-live"));

        runner.RouteModel(model).Should().Be(model);
    }

    [Fact]
    public void МодельЖивогоПровайдера_ИдётКакЕсть()
    {
        var runner = MkRunner(("opencode", "deepseek-v4.1-flash", "sk-live"));

        runner.RouteModel("deepseek-v4.1-flash").Should().Be("deepseek-v4.1-flash");
    }

    [Fact]
    public void ПустаяМодель_ОстаётсяNull()
    {
        var runner = MkRunner(("opencode", "deepseek-v4.1-flash", "sk-live"));

        runner.RouteModel(null).Should().BeNull();
    }
}
