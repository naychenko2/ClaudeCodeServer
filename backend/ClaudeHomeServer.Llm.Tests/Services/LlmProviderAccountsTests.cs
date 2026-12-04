using ClaudeHomeServer.Services.Llm;
using FluentAssertions;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Tests.Services;

// Аккаунты стороннего провайдера (LlmProviders:{key}:Accounts): выбор аккаунта запуска,
// пауза по аккаунту, «провайдер на паузе» = все аккаунты на паузе.
public class LlmProviderAccountsTests
{
    private static LlmProviderRegistry Registry(ProviderHealthRegistry? health, bool withSecond = true, string mainKey = "k-main")
    {
        var dict = new Dictionary<string, string?>
        {
            ["LlmProviders:opencode-go:ApiKey"] = mainKey,
            ["LlmProviders:opencode-go:AnthropicBaseUrl"] = "https://oc.example.com",
            ["LlmProviders:opencode-go:Models:0:Id"] = "oc-model",
        };
        if (withSecond)
        {
            dict["LlmProviders:opencode-go:Accounts:0:Id"] = "2";
            dict["LlmProviders:opencode-go:Accounts:0:ApiKey"] = "k-second";
        }
        return new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection(dict).Build(), health: health);
    }

    [Fact]
    public void BuildCliEnv_ОсновнойЖив_ЕгоКлюч_ПаузаОсновного_КлючВторого()
    {
        var health = new ProviderHealthRegistry();
        var reg = Registry(health);

        reg.BuildCliEnv("oc-model", "s1")!["ANTHROPIC_AUTH_TOKEN"].Should().Be("k-main");
        reg.LastAccountOf("s1").Should().Be("opencode-go");

        health.MarkQuotaExhausted("opencode-go");
        reg.BuildCliEnv("oc-model", "s1")!["ANTHROPIC_AUTH_TOKEN"].Should().Be("k-second");
        reg.LastAccountOf("s1").Should().Be("opencode-go#2");
        reg.AttemptAccountKey("opencode-go", "s1").Should().Be("opencode-go#2");
        reg.IsProviderUnavailable("opencode-go", health).Should().BeFalse();
    }

    [Fact]
    public void ВсеАккаунтыНаПаузе_ПровайдерНаПаузе_ВыборFailOpenПоРаннемуСроку()
    {
        var time = new StepTime();
        var health = new ProviderHealthRegistry(time);
        var reg = Registry(health);

        health.MarkQuotaExhausted("opencode-go");          // 60 мин
        health.MarkUnavailable("opencode-go#2");           // 5 мин
        reg.IsProviderUnavailable("opencode-go", health).Should().BeTrue();
        reg.ProviderUnavailableReason("opencode-go", health).Should().Be("usage_limit");
        reg.PickAccount(reg.GetByKey("opencode-go")!)!.Key.Should().Be("opencode-go#2", "его пауза кончится раньше");
    }

    [Fact]
    public void ОдинКлюч_ПоведениеПрежнее()
    {
        var health = new ProviderHealthRegistry();
        var reg = Registry(health, withSecond: false);

        reg.AttemptAccountKey("opencode-go", "s1").Should().Be("opencode-go");
        reg.IsProviderUnavailable("opencode-go", health).Should().BeFalse();
        health.MarkQuotaExhausted("opencode-go");
        reg.IsProviderUnavailable("opencode-go", health).Should().BeTrue();
        reg.BuildCliEnv("oc-model")!["ANTHROPIC_AUTH_TOKEN"].Should().Be("k-main");
    }

    [Fact]
    public void ТолькоДопАккаунт_БезОсновногоКлюча_ПровайдерВключён()
    {
        var reg = Registry(new ProviderHealthRegistry(), mainKey: "");
        var p = reg.GetByKey("opencode-go")!;
        p.Enabled.Should().BeTrue();
        reg.BuildCliEnv("oc-model")!["ANTHROPIC_AUTH_TOKEN"].Should().Be("k-second");
    }

    [Fact]
    public void Расход_КлючАккаунта_СвойКлючДоступа_АккаунтыВВозможностях()
    {
        var dict = new Dictionary<string, string?>
        {
            ["LlmProviders:opencode-go:ApiKey"] = "k-main",
            ["LlmProviders:opencode-go:DisplayName"] = "OpenCode Go",
            ["LlmProviders:opencode-go:AnthropicBaseUrl"] = "https://oc.example.com",
            ["LlmProviders:opencode-go:Balance"] = "opencode-go",
            ["LlmProviders:opencode-go:BalanceUrl"] = "https://oc.example.com/usage",
            ["LlmProviders:opencode-go:Models:0:Id"] = "oc-model",
            ["LlmProviders:opencode-go:Accounts:0:Id"] = "2",
            ["LlmProviders:opencode-go:Accounts:0:ApiKey"] = "k-second",
        };
        var config = new ConfigurationBuilder().AddInMemoryCollection(dict).Build();
        var reg = new LlmProviderRegistry(config);
        var balance = new ProviderBalanceService(new NoHttp(), reg, config);

        balance.GetSupported("opencode-go")!.ApiKey.Should().Be("k-main");
        var second = balance.GetSupported("opencode-go#2")!;
        second.ApiKey.Should().Be("k-second");
        second.Key.Should().Be("opencode-go#2");
        second.DisplayName.Should().Be("OpenCode Go · 2");
        reg.GetByKey("opencode-go")!.ApiKey.Should().Be("k-main", "копия не трогает конфиг провайдера");
        balance.GetSupported("opencode-go#3").Should().BeNull();

        var accounts = LlmProviderRegistry.CapabilitiesOf(reg.GetByKey("opencode-go")!).Accounts!;
        accounts.Select(a => a.Key).Should().Equal("opencode-go", "opencode-go#2");
        accounts.Select(a => a.Label).Should().Equal("OpenCode Go", "OpenCode Go · 2");
    }

    private sealed class NoHttp : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => throw new InvalidOperationException("сеть в тесте не нужна");
    }

    private sealed class StepTime : TimeProvider
    {
        private readonly DateTimeOffset _now = DateTimeOffset.UtcNow;
        public override DateTimeOffset GetUtcNow() => _now;
    }
}
