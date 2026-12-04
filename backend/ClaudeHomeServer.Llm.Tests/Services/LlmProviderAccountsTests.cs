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

    private sealed class StepTime : TimeProvider
    {
        private readonly DateTimeOffset _now = DateTimeOffset.UtcNow;
        public override DateTimeOffset GetUtcNow() => _now;
    }
}
