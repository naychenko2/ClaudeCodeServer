using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Gateway;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Options;

namespace ClaudeHomeServer.Tests.Services.Gateway;

// Шпион на пуле: считает оба входа выбора. Сторожа G2/G11 требуют «ни разу», а не «не выбрал».
public sealed class SpyPool(IConfiguration config, UsageService? usage = null) : ClaudeSubscriptionPool(config, usage)
{
    public int PickCalls;
    public int PickSetupTokenCalls;

    public override string Pick(string? model = null)
    {
        Interlocked.Increment(ref PickCalls);
        return base.Pick(model);
    }

    public override string? PickSetupToken(string? model = null)
    {
        Interlocked.Increment(ref PickSetupTokenCalls);
        return base.PickSetupToken(model);
    }
}

// IOptionsMonitor с переключаемым значением — «выключение без рестарта».
public sealed class MutableOptionsMonitor<T>(T value) : IOptionsMonitor<T>
{
    public T CurrentValue { get; set; } = value;
    public T Get(string? name) => CurrentValue;
    public IDisposable? OnChange(Action<T, string?> listener) => null;
}

// Пул и реестр провайдеров на временном каталоге. Записи пула: key → (OAuthToken, ApiKey).
public sealed class GatewayTestKit : IDisposable
{
    public string TempDir { get; } = Path.Combine(Path.GetTempPath(), "gw_" + Guid.NewGuid().ToString("N"));
    public IConfiguration Config { get; }
    public UsageService Usage { get; }
    public SpyPool Pool { get; }
    public LlmProviderRegistry Providers { get; }
    public MutableOptionsMonitor<LlmGatewayOptions> Options { get; } =
        new(new LlmGatewayOptions { Enabled = true, AllowSubscriptions = true, AnthropicBaseUrl = "https://anthropic.test" });
    public UpstreamSelector Selector { get; }

    public GatewayTestKit(params (string Key, string? OAuth, string? ApiKey)[] subs)
    {
        Directory.CreateDirectory(TempDir);
        var dict = new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(TempDir, "projects.json"),
            ["ClaudeUserProfileDir"] = Path.Combine(TempDir, "user-claude"),
            ["LlmProviders:deepseek:DisplayName"] = "DeepSeek",
            ["LlmProviders:deepseek:AnthropicBaseUrl"] = "https://deepseek.test/anthropic",
            ["LlmProviders:deepseek:ApiKey"] = "ds-key",
            ["LlmProviders:deepseek:SmallModel"] = "deepseek-v4-flash",
            ["LlmProviders:deepseek:Models:0:Id"] = "deepseek-v4-pro",
            ["LlmProviders:deepseek:Models:1:Id"] = "deepseek-v4-flash",
            // Провайдер с дефектом tool_use.input (как minimax): ответ чинит нормализатор шлюза
            ["LlmProviders:mmx:DisplayName"] = "MMX",
            ["LlmProviders:mmx:AnthropicBaseUrl"] = "https://mmx.test/anthropic",
            ["LlmProviders:mmx:ApiKey"] = "mmx-key",
            ["LlmProviders:mmx:NormalizeToolInputArrays"] = "true",
            ["LlmProviders:mmx:Models:0:Id"] = "mmx-m3",
            // Провайдер с дефектом late tool blocks (как Kimi): тело запроса чинит шлюз
            ["LlmProviders:scrub:DisplayName"] = "Scrub",
            ["LlmProviders:scrub:AnthropicBaseUrl"] = "https://scrub.test/anthropic",
            ["LlmProviders:scrub:ApiKey"] = "scrub-key",
            ["LlmProviders:scrub:ScrubLateToolBlocks"] = "true",
            ["LlmProviders:scrub:Models:0:Id"] = "scrub-m1",
            // Провайдеры с правкой thinking истории (дефект c5266392): тело запроса правит шлюз
            ["LlmProviders:thinkscrub:DisplayName"] = "Think Scrub",
            ["LlmProviders:thinkscrub:AnthropicBaseUrl"] = "https://thinkscrub.test/anthropic",
            ["LlmProviders:thinkscrub:ApiKey"] = "thinkscrub-key",
            ["LlmProviders:thinkscrub:ScrubHistoryThinking"] = "true",
            ["LlmProviders:thinkscrub:Models:0:Id"] = "thinkscrub-m1",
            ["LlmProviders:thinkrestore:DisplayName"] = "Think Restore",
            ["LlmProviders:thinkrestore:AnthropicBaseUrl"] = "https://thinkrestore.test/anthropic",
            ["LlmProviders:thinkrestore:ApiKey"] = "thinkrestore-key",
            ["LlmProviders:thinkrestore:RestoreHistoryThinking"] = "true",
            ["LlmProviders:thinkrestore:Models:0:Id"] = "thinkrestore-m1",
            // Провайдер с блоками tool_reference (H6P, стенд 15.12.2026): шлюз заменяет их текстом
            ["LlmProviders:toolref:DisplayName"] = "ToolRef Scrub",
            ["LlmProviders:toolref:AnthropicBaseUrl"] = "https://toolref.test/anthropic",
            ["LlmProviders:toolref:ApiKey"] = "toolref-key",
            ["LlmProviders:toolref:ScrubToolReferenceBlocks"] = "true",
            ["LlmProviders:toolref:Models:0:Id"] = "toolref-m1",
            // Локальный провайдер (vLLM): IsLocal=true, без API-ключа. Тесты наблюдателя
            // метрик (LlmGatewayObserverTests) проверяют, что шлюз создаёт наблюдателя
            // только на локальном маршруте. Модели не пересекаются с deepseek/mmx/подписками.
            ["LlmProviders:localqwen:DisplayName"] = "Local Qwen",
            ["LlmProviders:localqwen:AnthropicBaseUrl"] = "http://localhost:8000/v1",
            ["LlmProviders:localqwen:IsLocal"] = "true",
            ["LlmProviders:localqwen:Models:0:Id"] = "qwen3.8-27b",
        };
        foreach (var (key, oauth, apiKey) in subs)
        {
            if (oauth is not null) dict[$"{ClaudeSubscriptionPool.Section}:{key}:OAuthToken"] = oauth;
            if (apiKey is not null) dict[$"{ClaudeSubscriptionPool.Section}:{key}:ApiKey"] = apiKey;
        }
        Config = new ConfigurationBuilder().AddInMemoryCollection(dict).Build();
        Usage = new UsageService(Config);
        Pool = new SpyPool(Config, Usage);
        Providers = new LlmProviderRegistry(Config);
        Selector = new UpstreamSelector(Pool, Providers, Options);
    }

    public void Dispose()
    {
        if (Directory.Exists(TempDir)) Directory.Delete(TempDir, recursive: true);
    }
}
