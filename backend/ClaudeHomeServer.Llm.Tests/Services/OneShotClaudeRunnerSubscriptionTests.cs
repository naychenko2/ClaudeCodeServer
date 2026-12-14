using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Spend;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// Выбор аккаунта пула подписок для фоновых one-shot вызовов (теги, сводки, память,
// changelog): раньше OneShotClaudeRunner на родной модели Claude ВСЕГДА наследовал
// окружение сервера (BuildCliEnv возвращает env только для стороннего провайдера) —
// пул подписок для фона не существовал, и основной аккаунт бился в лимит при живой
// второй подписке. ResolveEnv — точка выбора; тестируем без запуска процесса (подменить
// его нечем, см. OneShotClaudeRunnerArgsTests).
public class OneShotClaudeRunnerSubscriptionTests : IDisposable
{
    private readonly string _tempDir;

    public OneShotClaudeRunnerSubscriptionTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "oneshot_sub_tests_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempDir);
    }

    public void Dispose()
    {
        if (Directory.Exists(_tempDir)) Directory.Delete(_tempDir, recursive: true);
    }

    private (OneShotClaudeRunner Runner, ClaudeSubscriptionPool Pool) MkRunner(params string[] subKeys)
    {
        var dict = new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(_tempDir, "projects.json"),
        };
        foreach (var key in subKeys)
            dict[$"{ClaudeSubscriptionPool.Section}:{key}:OAuthToken"] = "token-" + key;
        var config = TestConfig.Build(dict);

        var pool = new ClaudeSubscriptionPool(config);
        var providers = new LlmProviderRegistry(config);
        var activity = new SubscriptionActivityTracker();
        var runner = new OneShotClaudeRunner(providers, TestLauncherFactory.Instance, config,
            subscriptionPool: pool, activity: activity);
        return (runner, pool);
    }

    // --- ResolveEnv: выбор аккаунта пула для родной модели Claude ---

    [Fact]
    public void ПулПуст_АккаунтНеВыбирается_ОстаётсяТолькоОкноКонтекста()
    {
        var (runner, _) = MkRunner();

        var (env, poolSubKey) = runner.ResolveEnv("sonnet");

        poolSubKey.Should().BeNull();
        // Маршрут не переопределяем (основной аккаунт), но окно родной модели объявляем сами
        env.Should().NotBeNull();
        env!.Keys.Should().Equal("CLAUDE_CODE_MAX_CONTEXT_TOKENS");
        env["CLAUDE_CODE_MAX_CONTEXT_TOKENS"].Should().Be("200000");
    }

    // Окно считается по модели, которая уедет в --model (ResolveWindowAlias отработал раньше):
    // без объявления CLI ведёт вызов в предполагаемых 200k
    [Fact]
    public void ПулСАккаунтом_ОкноКонтекстаЕдетВместеСOAuth()
    {
        var (runner, _) = MkRunner("second");

        var (env, poolSubKey) = runner.ResolveEnv("opus[1m]");

        poolSubKey.Should().Be("second");
        env!["CLAUDE_CODE_MAX_CONTEXT_TOKENS"].Should().Be("1000000");
        env.Should().ContainKey("CLAUDE_CODE_OAUTH_TOKEN");
    }

    [Fact]
    public void ПулСДвумяАккаунтами_ОдинИсчерпан_ВыбираетЗдоровый()
    {
        var (runner, pool) = MkRunner("second", "third");
        pool.MarkExhausted("second", DateTime.UtcNow.AddHours(2));

        var (env, poolSubKey) = runner.ResolveEnv("sonnet");

        poolSubKey.Should().Be("third");
        env.Should().NotBeNull();
        env!["CLAUDE_CONFIG_DIR"].Should().Contain("sub-third");
        env.Should().ContainKey("CLAUDE_CODE_OAUTH_TOKEN");
    }

    [Fact]
    public void СторонийПровайдер_ПулНеУчаствует_BuildCliEnvВетканеТронута()
    {
        var dict = new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(_tempDir, "projects.json"),
            ["LlmProviders:deepseek:ApiKey"] = "sk-test",
            ["LlmProviders:deepseek:AnthropicBaseUrl"] = "https://api.deepseek.com/anthropic",
            ["LlmProviders:deepseek:Models:0:Id"] = "deepseek-chat",
            [$"{ClaudeSubscriptionPool.Section}:second:OAuthToken"] = "token-second",
        };
        var config = TestConfig.Build(dict);
        var pool = new ClaudeSubscriptionPool(config);
        var providers = new LlmProviderRegistry(config);
        var runner = new OneShotClaudeRunner(providers, TestLauncherFactory.Instance, config,
            subscriptionPool: pool);

        var (env, poolSubKey) = runner.ResolveEnv("deepseek-chat");

        // BuildCliEnv нашёл стороннего провайдера раньше проверки пула — пул тут ни при чём
        poolSubKey.Should().BeNull();
        env.Should().NotBeNull();
        env!["ANTHROPIC_BASE_URL"].Should().Be("https://api.deepseek.com/anthropic");
    }

    [Fact]
    public void ПулНеЗадан_ПоведениеКакРаньше()
    {
        // Без subscriptionPool в конструкторе (как большинство одноразовых вызовов
        // в проде до этой фичи) — деградация тихая, без NRE.
        var config = TestConfig.Build(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(_tempDir, "projects.json"),
        });
        var runner = new OneShotClaudeRunner(new LlmProviderRegistry(config), TestLauncherFactory.Instance, config);

        var (env, poolSubKey) = runner.ResolveEnv("sonnet");

        poolSubKey.Should().BeNull();
        env!.Keys.Should().Equal("CLAUDE_CODE_MAX_CONTEXT_TOKENS");
    }

    // --- Резервный API-ключ для ФОНА (хвост ревью b5ef6e28) ---

    // Запись с двумя ключами: OAuth — основной маршрут, FallbackApiKey — резервный.
    // Флаг ApiFallbackForBackground включается явно; по умолчанию резерв для фона выключен.
    private (OneShotClaudeRunner Runner, ClaudeSubscriptionPool Pool) MkRunnerTwoKey(
        bool apiFallbackForBackground)
    {
        var dict = new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(_tempDir, "projects.json"),
            [$"{ClaudeSubscriptionPool.Section}:second:OAuthToken"] = "token-second",
            [$"{ClaudeSubscriptionPool.Section}:second:FallbackApiKey"] = "sk-ant-fallback-second",
            [$"{ClaudeSubscriptionPool.Section}:ApiFallbackForBackground"] =
                apiFallbackForBackground ? "true" : "false",
        };
        var config = TestConfig.Build(dict);
        var pool = new ClaudeSubscriptionPool(config);
        var runner = new OneShotClaudeRunner(new LlmProviderRegistry(config), TestLauncherFactory.Instance,
            config, subscriptionPool: pool);
        return (runner, pool);
    }

    [Fact]
    public void ФоновыйOneShot_OAuthВыбыл_РезервныйКлючПоУмолчаниюНеИспользуется()
    {
        // Фоновые one-shot не жгут API-кредиты, пока резерв не включён явно
        // (ClaudeSubscriptions:ApiFallbackForBackground). Env — null: вызов не стартует,
        // а не уходит без подписочного env на учётку хоста.
        var (runner, pool) = MkRunnerTwoKey(apiFallbackForBackground: false);
        pool.MarkExhausted("second", DateTime.UtcNow.AddHours(2));

        var (env, poolSubKey) = runner.ResolveEnv("sonnet");

        env.Should().BeNull("резервный API-ключ для фона выключен по умолчанию");
        poolSubKey.Should().BeNull();
    }

    [Fact]
    public void ФоновыйOneShot_ФлагApiFallbackForBackground_РазрешаетРезервныйКлюч()
    {
        var (runner, pool) = MkRunnerTwoKey(apiFallbackForBackground: true);
        pool.MarkExhausted("second", DateTime.UtcNow.AddHours(2));

        var (env, poolSubKey) = runner.ResolveEnv("sonnet");

        poolSubKey.Should().Be("second");
        env!["CLAUDE_CONFIG_DIR"].Should().Contain("sub-second",
            "резерв — тот же профиль записи, непрерывность хода не рвётся");
        env.Should().ContainKey("ANTHROPIC_AUTH_TOKEN", "API-маршрут едет API-ключом");
        env.Should().NotContainKey("CLAUDE_CODE_OAUTH_TOKEN",
            "OAuth-токен в env API-маршрута не кладётся");
    }

    [Fact]
    public void ФоновыйOneShot_ОбаМаршрутаМертвы_ОтказБезEnv()
    {
        // Pick (последний рубеж) вернул запись, но обслуживать ход нечем: ResolveAuth == null —
        // отказ, процесс не стартует (обязательный пункт 2 ревью b5ef6e28).
        var (runner, pool) = MkRunnerTwoKey(apiFallbackForBackground: true);
        pool.MarkExhausted("second", DateTime.UtcNow.AddHours(2));
        pool.MarkApiExhausted("second", DateTime.UtcNow.AddHours(1));

        var (env, poolSubKey) = runner.ResolveEnv("sonnet");

        env.Should().BeNull();
        poolSubKey.Should().BeNull();
    }

    // --- RecordSpend: атрибуция расхода выбранной подписке, а не всегда "claude" ---

    [Fact]
    public void RecordSpend_АккаунтПула_АтрибутируетсяЕмуАНеClaude()
    {
        var spend = new CollectingSpend();
        var config = TestConfig.Build(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(_tempDir, "projects.json"),
        });
        var runner = new OneShotClaudeRunner(new LlmProviderRegistry(config), TestLauncherFactory.Instance,
            config, spend: spend);
        var result = new OneShotResult("текст", new OneShotUsage(10, 0, 0, 5, 0.01, "claude-sonnet-5"), 100);

        runner.RecordSpend(result, model: null, ownerId: "u1", label: "notes.tags", poolSubKey: "second");

        var rec = spend.Records.Should().ContainSingle().Subject;
        rec.Provider.Should().Be("second");
        rec.Source.Should().Be(SpendSources.OneShot);
    }

    [Fact]
    public void RecordSpend_БезВыбраннойПодписки_ПоведениеКакРаньше()
    {
        var spend = new CollectingSpend();
        var config = TestConfig.Build(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(_tempDir, "projects.json"),
        });
        var runner = new OneShotClaudeRunner(new LlmProviderRegistry(config), TestLauncherFactory.Instance,
            config, spend: spend);
        var result = new OneShotResult("текст", new OneShotUsage(10, 0, 0, 5, 0.01, "claude-sonnet-5"), 100);

        runner.RecordSpend(result, model: null, ownerId: "u1", label: "notes.tags", poolSubKey: null);

        spend.Records.Should().ContainSingle().Which.Provider.Should().Be("claude");
    }

    private sealed class CollectingSpend : ISpendCollector
    {
        public List<SpendRecord> Records { get; } = [];
        public void Record(SpendRecord record) => Records.Add(record);
    }

    // --- Потолки повторов CLI в фоне (разбор 2026-12-03) ---
    // Фоновые one-shot действия обязаны получать те же потолки повторов, что и ход чата:
    // иначе ClearEnv вычищает ручки, и CLI пережидает квотный 429 десятью повторами (минуты).
    [Fact]
    public void WithRetryCeilings_ДобавляетПотолкиКМаршрутуИБезМаршрута()
    {
        var config = TestConfig.Build(new Dictionary<string, string?> { ["LlmProviders:Retry:MaxRetries"] = "3" });
        var runner = new OneShotClaudeRunner(new LlmProviderRegistry(config), TestLauncherFactory.Instance, config);

        runner.WithRetryCeilings(null)["CLAUDE_CODE_MAX_RETRIES"].Should().Be("3");
        var routed = runner.WithRetryCeilings(new Dictionary<string, string>
        {
            ["ANTHROPIC_BASE_URL"] = "https://example.invalid",
            ["CLAUDE_CODE_MAX_RETRIES"] = "10",
        });
        routed["ANTHROPIC_BASE_URL"].Should().Be("https://example.invalid");
        routed["CLAUDE_CODE_MAX_RETRIES"].Should().Be("3", "потолок сервера перебивает значение маршрута");
        routed.Should().ContainKey("CLAUDE_CODE_OVERLOADED_RETRY_MAX_DELAY_MS");
    }
}
