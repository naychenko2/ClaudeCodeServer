using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// Блок «провайдер исчерпан по лимиту» (providerLimits в /api/usage?scope=limits) — единственная
// точка правила: LlmProviderAvailability.ExhaustedProviders. Проверяем границы:
//  * сторонний провайдер исчерпан, только если ВСЕ его аккаунты на паузе usage_limit;
//    rate_limit/сеть/auth и близкий лимит ключа не дают;
//  * claude — только когда исчерпаны все включённые подписки пула; пустой пул решает
//    пометка основного ключа;
//  * resetsAt — самый ранний срок сброса среди аккаунтов.
// Часы реестра — управляемые (TimeProvider): сроки точные, без sleep.
public class LlmProviderAvailabilityExhaustedTests
{
    // Управляемые часы: старт — системный момент, дальше только Advance.
    private sealed class MutableTime : TimeProvider
    {
        private DateTimeOffset _now = DateTimeOffset.UtcNow;
        public void Advance(TimeSpan by) => _now += by;
        public override DateTimeOffset GetUtcNow() => _now;
    }

    private sealed record Sut(LlmProviderAvailability Availability, ProviderHealthRegistry Health,
        MutableTime Time, ClaudeSubscriptionPool Pool);

    private static Sut Create(Dictionary<string, string?>? extra = null)
    {
        var settings = new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(Path.GetTempPath(), "exhausted_" + Guid.NewGuid().ToString("N"), "projects.json"),
        };
        foreach (var (k, v) in extra ?? []) settings[k] = v;
        var config = TestConfig.Build(settings);
        var time = new MutableTime();
        var health = new ProviderHealthRegistry(time);
        var pool = new ClaudeSubscriptionPool(config);
        var registry = new LlmProviderRegistry(config, health: health);
        return new Sut(new LlmProviderAvailability(registry, pool, config, health), health, time, pool);
    }

    // Провайдер с основным ключом и одним дополнительным аккаунтом: EffectiveAccounts даёт
    // ключи "opencode-go" и "opencode-go#2".
    private static Dictionary<string, string?> TwoAccountProvider() => new()
    {
        ["LlmProviders:opencode-go:DisplayName"] = "OpenCode Go",
        ["LlmProviders:opencode-go:ApiKey"] = "k-main",
        ["LlmProviders:opencode-go:AnthropicBaseUrl"] = "https://api.example.com/anthropic",
        ["LlmProviders:opencode-go:Accounts:0:Id"] = "2",
        ["LlmProviders:opencode-go:Accounts:0:ApiKey"] = "k-second",
    };

    // Оба аккаунта на паузе usage_limit — ключ есть, срок — самый ранний из двух отметок.
    [Fact]
    public void ДваАккаунтаUsageLimit_КлючЕсть_СрокСамыйРанний()
    {
        var sut = Create(TwoAccountProvider());
        var t0 = sut.Time.GetUtcNow();
        sut.Health.MarkQuotaExhausted("opencode-go");       // t0 + 60 мин
        sut.Time.Advance(TimeSpan.FromMinutes(10));
        sut.Health.MarkQuotaExhausted("opencode-go#2");     // t0 + 70 мин

        var exhausted = sut.Availability.ExhaustedProviders();

        exhausted.Should().ContainKey("opencode-go");
        exhausted["opencode-go"].Should().Be(
            new DateTimeOffset(t0.UtcDateTime.AddMinutes(ProviderHealthRegistry.QuotaCooldownMinutes)),
            "resetsAt — самый ранний срок сброса, а не последняя отметка");
    }

    // Один аккаунт исчерпан, второй живой — провайдер не исчерпан (правило All, не Any).
    // Именно этот кейс ловит мутацию All → Any.
    [Fact]
    public void ОдинUsageLimit_ВторойЖивой_КлючаНет()
    {
        var sut = Create(TwoAccountProvider());
        sut.Health.MarkQuotaExhausted("opencode-go");

        sut.Availability.ExhaustedProviders().Should().NotContainKey("opencode-go");
    }

    // Все аккаунты на паузе, но причина другая — исчерпания лимита нет.
    [Fact]
    public void ВсеАккаунтыRateLimit_КлючаНет()
    {
        var sut = Create(TwoAccountProvider());
        sut.Health.MarkRateLimited("opencode-go");
        sut.Health.MarkRateLimited("opencode-go#2");

        sut.Availability.ExhaustedProviders().Should().NotContainKey("opencode-go");
    }

    [Fact]
    public void ВсеАккаунтыUnreachable_КлючаНет()
    {
        var sut = Create(TwoAccountProvider());
        sut.Health.MarkUnavailable("opencode-go");
        sut.Health.MarkUnavailable("opencode-go#2");

        sut.Availability.ExhaustedProviders().Should().NotContainKey("opencode-go");
    }

    [Fact]
    public void ВсеАккаунтыAuthFailure_КлючаНет()
    {
        var sut = Create(TwoAccountProvider());
        sut.Health.MarkAuthDead("opencode-go");
        sut.Health.MarkAuthDead("opencode-go#2");

        sut.Availability.ExhaustedProviders().Should().NotContainKey("opencode-go");
    }

    // Выключенный провайдер (нет ключа) не «исчерпан»: ходить им и так нечем.
    [Fact]
    public void ПровайдерБезКлюча_КлючаНет()
    {
        var sut = Create(new()
        {
            ["LlmProviders:glm:DisplayName"] = "GLM",
            ["LlmProviders:glm:AnthropicBaseUrl"] = "https://api.z.ai/api/anthropic",
        });
        sut.Health.MarkQuotaExhausted("glm");

        sut.Availability.ExhaustedProviders().Should().NotContainKey("glm");
    }

    // claude: исчерпаны все включённые подписки пула (2/2) — ключ есть, срок самый ранний.
    [Fact]
    public void Claude_ВсеПодпискиПулаИсчерпаны_КлючЕсть()
    {
        var sut = Create(new()
        {
            ["ClaudeSubscriptions:one:OAuthToken"] = "tok-1",
            ["ClaudeSubscriptions:two:OAuthToken"] = "tok-2",
        });
        var soon = DateTime.UtcNow.AddMinutes(30);
        var later = DateTime.UtcNow.AddMinutes(90);
        sut.Pool.MarkExhausted("one", soon);
        sut.Pool.MarkExhausted("two", later);

        var exhausted = sut.Availability.ExhaustedProviders();

        exhausted.Should().ContainKey("claude");
        exhausted["claude"].Should().Be(new DateTimeOffset(soon, TimeSpan.Zero).ToUniversalTime());
    }

    // Одна подписка из двух живая — claude не исчерпан.
    [Fact]
    public void Claude_ОднаПодпискаИзДвухИсчерпана_КлючаНет()
    {
        var sut = Create(new()
        {
            ["ClaudeSubscriptions:one:OAuthToken"] = "tok-1",
            ["ClaudeSubscriptions:two:OAuthToken"] = "tok-2",
        });
        sut.Pool.MarkExhausted("one", DateTime.UtcNow.AddMinutes(30));

        sut.Availability.ExhaustedProviders().Should().NotContainKey("claude");
    }

    // Хотфикс SUB-2KEY §1 (инцидент прод-14.12): OAuth-окно записи с резервным API-ключом
    // исчерпано, но резервный маршрут жив (ResolveRoute = Api) — ходы реально идут по нему,
    // claude НЕ исчерпан. Прежняя проверка смотрела только на OAuth-окно и красила все
    // модели Claude серыми в композере при живом API-маршруте.
    [Fact]
    public void Claude_РезервныйApiKeyЖив_НеИсчерпан()
    {
        var sut = Create(new()
        {
            ["ClaudeSubscriptions:claude-1:OAuthToken"] = "tok-1",
            ["ClaudeSubscriptions:claude-1:FallbackApiKey"] = "sk-ant-fallback",
        });
        sut.Pool.MarkExhausted("claude-1", DateTime.UtcNow.AddMinutes(30));

        sut.Pool.ResolveRoute("claude-1").Should().Be(ClaudeSubRoute.Api,
            "исчерпанное OAuth-окно уводит ход на резервный API-маршрут");
        sut.Availability.ExhaustedProviders().Should().NotContainKey("claude");
    }

    // Резерв тоже мёртв (OAuth-окно И API-маршрут с более ранним TTL): claude исчерпан,
    // срок — самый ранний из сроков, когда какой-то маршрут оживёт (здесь — API-маршрут,
    // а не сброс OAuth-окна).
    [Fact]
    public void Claude_РезервТожеМёртв_Исчерпан_СрокСамыйРанний()
    {
        var sut = Create(new()
        {
            ["ClaudeSubscriptions:claude-1:OAuthToken"] = "tok-1",
            ["ClaudeSubscriptions:claude-1:FallbackApiKey"] = "sk-ant-fallback",
        });
        var oauthReset = DateTime.UtcNow.AddMinutes(90);
        var apiReset = DateTime.UtcNow.AddMinutes(30);
        sut.Pool.MarkExhausted("claude-1", oauthReset);
        sut.Pool.MarkApiExhausted("claude-1", apiReset);

        var exhausted = sut.Availability.ExhaustedProviders();

        exhausted.Should().ContainKey("claude");
        exhausted["claude"].Should().Be(
            new DateTimeOffset(apiReset, TimeSpan.Zero).ToUniversalTime(),
            "оживёт раньше API-маршрут (его TTL короче сброса OAuth-окна)");
    }

    // Записи без резервного ключа ведут себя ровно как прежде: auth-dead — не исчерпание
    // (другая подсказка, срока по таймеру нет), пометка исчерпания решает.
    [Fact]
    public void Claude_БезРезерва_AuthDeadНеИсчерпание()
    {
        var sut = Create(new() { ["ClaudeSubscriptions:one:OAuthToken"] = "tok-1" });
        sut.Pool.MarkAuthDead("one");

        sut.Availability.ExhaustedProviders().Should().NotContainKey("claude");

        sut.Pool.MarkExhausted("one", DateTime.UtcNow.AddMinutes(30));
        sut.Availability.ExhaustedProviders().Should().ContainKey("claude");
    }

    // Пустой пул (локальный вход): состояние берётся из пометки основного ключа.
    [Fact]
    public void Claude_ПустойПул_РешаетПометкаОсновногоКлюча()
    {
        var sut = Create();
        sut.Availability.ExhaustedProviders().Should().NotContainKey("claude");

        sut.Pool.MarkExhausted(ClaudeSubscriptionPool.PrimaryKey, DateTime.UtcNow.AddMinutes(20));

        sut.Availability.ExhaustedProviders().Should().ContainKey("claude");
    }
}
