using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// Р29: единая точка «провайдер может провести ход» (LlmProviderAvailability.IsAvailable).
// Ветка claude читает env и файл профиля — конструктор теста гасит CLAUDE_CODE_OAUTH_TOKEN
// (сохранение/восстановление): xUnit внутри класса идёт последовательно, подмена env безопасна.
public class LlmProviderAvailabilityTests : IDisposable
{
    private readonly string _tempDir;
    private readonly string? _savedEnvToken;

    public LlmProviderAvailabilityTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "availability_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempDir);
        _savedEnvToken = Environment.GetEnvironmentVariable("CLAUDE_CODE_OAUTH_TOKEN");
        Environment.SetEnvironmentVariable("CLAUDE_CODE_OAUTH_TOKEN", null);
    }

    public void Dispose()
    {
        Environment.SetEnvironmentVariable("CLAUDE_CODE_OAUTH_TOKEN", _savedEnvToken);
        if (Directory.Exists(_tempDir)) Directory.Delete(_tempDir, recursive: true);
    }

    // Свежий сервис: реестр и пул строятся из одного конфига, профиль CLI — пустая
    // temp-папка (TestConfig.Build подставил бы свою общую, но нам нужен свой каталог
    // под проверки .credentials.json).
    private LlmProviderAvailability Create(Dictionary<string, string?>? extra = null, string? profileDir = null)
    {
        var settings = new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(_tempDir, "projects.json"),
            ["ClaudeUserProfileDir"] = profileDir ?? Path.Combine(_tempDir, "no-profile"),
        };
        foreach (var (k, v) in extra ?? []) settings[k] = v;
        var config = TestConfig.Build(settings);
        return new LlmProviderAvailability(
            new LlmProviderRegistry(config),
            new ClaudeSubscriptionPool(config),
            config);
    }

    // Запись .credentials.json профиля в схеме claudeAiOauth.accessToken
    // (как у SubscriptionOAuthUsageService.ReadProfileCreds).
    private string WriteProfileCreds(string json)
    {
        var dir = Path.Combine(_tempDir, "profile-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        File.WriteAllText(Path.Combine(dir, ".credentials.json"), json);
        return dir;
    }

    // --- claude: без подписки недоступен (инцидент стенда RR: «Not logged in») ---

    [Fact]
    public void Claude_БезПодписки_Недоступен()
    {
        // Пустой пул, пустой профиль CLI, нет env-токена и Claude:OAuthToken
        var svc = Create();
        svc.IsAvailable("claude").Should().BeFalse();
        // Регистр ключа не важен — та же ветка
        svc.IsAvailable("CLAUDE").Should().BeFalse();
    }

    [Fact]
    public void Claude_ПрофильБезТокена_Недоступен()
    {
        // Файл есть, но записи входа в нём нет (битый/пустой профиль) — fail-closed
        var dir = WriteProfileCreds("""{"claudeAiOauth":{}}""");
        Create(profileDir: dir).IsAvailable("claude").Should().BeFalse();
    }

    [Fact]
    public void Claude_БитыйФайлПрофиля_Недоступен()
    {
        var dir = WriteProfileCreds("не-json");
        Create(profileDir: dir).IsAvailable("claude").Should().BeFalse();
    }

    // --- claude: с подпиской/профилем доступен ---

    [Fact]
    public void Claude_СПодпискойПулаOAuth_Доступен()
    {
        var svc = Create(new() { ["ClaudeSubscriptions:second:OAuthToken"] = "tok-setup" });
        svc.IsAvailable("claude").Should().BeTrue();
    }

    [Fact]
    public void Claude_СПодпискойПулаApiKey_Доступен()
    {
        var svc = Create(new() { ["ClaudeSubscriptions:second:ApiKey"] = "sk-ant-test" });
        svc.IsAvailable("claude").Should().BeTrue();
    }

    [Fact]
    public void Claude_СЛогомПрофиля_Доступен()
    {
        // «claude login» в ClaudeUserProfileDir: .credentials.json с accessToken
        var dir = WriteProfileCreds("""{"claudeAiOauth":{"accessToken":"at","refreshToken":"rt"}}""");
        Create(profileDir: dir).IsAvailable("claude").Should().BeTrue();
    }

    [Fact]
    public void Claude_ТокенИзEnv_Доступен()
    {
        Environment.SetEnvironmentVariable("CLAUDE_CODE_OAUTH_TOKEN", "tok-env");
        Create().IsAvailable("claude").Should().BeTrue();
    }

    [Fact]
    public void Claude_ТокенИзКонфига_Доступен()
    {
        var svc = Create(new() { ["Claude:OAuthToken"] = "tok-cfg" });
        svc.IsAvailable("claude").Should().BeTrue();
    }

    // --- CLI-провайдеры: ключ задан и включён ---

    [Fact]
    public void ПровайдерСКлючом_Доступен()
    {
        var svc = Create(new()
        {
            ["LlmProviders:freellmapi:DisplayName"] = "FreeLLM API",
            ["LlmProviders:freellmapi:ApiKey"] = "fl-key",
            ["LlmProviders:freellmapi:AnthropicBaseUrl"] = "https://api.example.com/anthropic",
        });
        svc.IsAvailable("freellmapi").Should().BeTrue();
    }

    [Fact]
    public void ПровайдерСПустымКлючом_Недоступен()
    {
        // Запись без ApiKey (и не локальный) — Enabled=false: ход упал бы «Not logged in»
        var svc = Create(new()
        {
            ["LlmProviders:glm:DisplayName"] = "GLM",
            ["LlmProviders:glm:AnthropicBaseUrl"] = "https://api.z.ai/api/anthropic",
        });
        svc.IsAvailable("glm").Should().BeFalse();
    }

    [Fact]
    public void НезнакомыйКлюч_Недоступен()
    {
        Create().IsAvailable("no-such-provider").Should().BeFalse();
    }

    [Fact]
    public void ЛокальныйПровайдерБезКлюча_Доступен()
    {
        // Локальный движок без ключа ход провести может: BuildCliEnv подставляет
        // заглушку LocalNoAuthToken (CLI на пустой строке отбивает «Not logged in»)
        var svc = Create(new()
        {
            ["LlmProviders:local-qwen:IsLocal"] = "true",
            ["LlmProviders:local-qwen:AnthropicBaseUrl"] = "http://127.0.0.1:8123",
        });
        svc.IsAvailable("local-qwen").Should().BeTrue();
    }

    // --- Матрица проектного допуска: HiddenInLocalProjects (фича «Запрещённые провайдеры
    // в локальных проектах») ---

    // Конфиг с запрещённым провайдером: флаг заводится через РЕАЛЬНУЮ привязку секции
    // LlmProviders:<key> в реестре (ctor LlmProviderRegistry читает дочерние секции),
    // а не через создание объекта конфига. Второй провайдер без флага — контрольный.
    private LlmProviderAvailability CreateWithHiddenProvider()
        => Create(new()
        {
            ["LlmProviders:acme:DisplayName"] = "Acme",
            ["LlmProviders:acme:ApiKey"] = "acme-key",
            ["LlmProviders:acme:AnthropicBaseUrl"] = "https://acme.example.com/anthropic",
            ["LlmProviders:acme:HiddenInLocalProjects"] = "true",
            ["LlmProviders:other:DisplayName"] = "Other",
            ["LlmProviders:other:ApiKey"] = "other-key",
            ["LlmProviders:other:AnthropicBaseUrl"] = "https://other.example.com/anthropic",
        });

    [Theory]
    [InlineData(null)]  // флаг пропущен — провайдер как у всех
    [InlineData("false")]
    public void ProjectPolicyMatrix_ФлагПропущенИлиFalse_НеЗапрещает(string? hidden)
    {
        var settings = new Dictionary<string, string?>
        {
            ["LlmProviders:acme:ApiKey"] = "acme-key",
            ["LlmProviders:acme:AnthropicBaseUrl"] = "https://acme.example.com/anthropic",
        };
        if (hidden is not null)
            settings["LlmProviders:acme:HiddenInLocalProjects"] = hidden;
        var svc = Create(settings);

        // Разрешён и в серверном, и в локальном проекте
        svc.IsAllowedInProject("acme", isLocalProject: false).Should().BeTrue();
        svc.IsAllowedInProject("acme", isLocalProject: true).Should().BeTrue();
    }

    [Fact]
    public void ProjectPolicyMatrix_ФлагTrue_ЗапрещаетТолькоВЛокальномПроекте()
    {
        var svc = CreateWithHiddenProvider();

        // Серверный проект — разрешён: флаг до него не доходит
        svc.IsAllowedInProject("acme", isLocalProject: false).Should().BeTrue();
        // Локальный проект — запрещён
        svc.IsAllowedInProject("acme", isLocalProject: true).Should().BeFalse();
        // Второй провайдер без флага в том же локальном проекте не затронут
        svc.IsAllowedInProject("other", isLocalProject: true).Should().BeTrue();
        // Незнакомый ключ — false в обеих половинах, как у IsAvailable
        svc.IsAllowedInProject("no-such-provider", isLocalProject: false).Should().BeFalse();
        svc.IsAllowedInProject("no-such-provider", isLocalProject: true).Should().BeFalse();
    }

    // Прямой тест предиката флага (до добора закрыт косвенно: через IsAllowedInProject
    // и проекцию контроллера). Матрица: флаг × локальность × ключ.
    [Fact]
    public void IsHiddenInProject_Напрямую_МатрицаФлагаИКлюча()
    {
        var svc = CreateWithHiddenProvider();

        // Провайдер с флагом: скрыт только в локальном проекте
        svc.IsHiddenInProject("acme", isLocalProject: true).Should().BeTrue();
        svc.IsHiddenInProject("acme", isLocalProject: false).Should().BeFalse("в серверном проекте флаг не действует");
        // Провайдер без флага, незнакомый ключ и null — false в обеих половинах
        svc.IsHiddenInProject("other", isLocalProject: true).Should().BeFalse();
        svc.IsHiddenInProject("no-such-provider", isLocalProject: true).Should().BeFalse("незнакомый ключ не запрещён");
        svc.IsHiddenInProject(null, isLocalProject: true).Should().BeFalse("null-ключ не запрещён");
        // Регистр ключа не важен: OrdinalIgnoreCase-словарь реестра
        svc.IsHiddenInProject("ACME", isLocalProject: true).Should().BeTrue();
    }

    // Ячейка матрицы Enabled=false × Hidden=true: выключенный провайдер недоступен
    // глобально; флаг читается независимо от Enabled и не «включает» его в серверном
    // проекте — предикат false в обеих половинах, но по разным половинам правила.
    [Fact]
    public void ProjectPolicyMatrix_ВыключенныйПровайдерСоФлагом_НедоступенВОбеихПоловинах()
    {
        // acme без ApiKey (Enabled=false) с флагом; other — включённый без флага
        var svc = Create(new()
        {
            ["LlmProviders:acme:DisplayName"] = "Акм выключенный",
            ["LlmProviders:acme:AnthropicBaseUrl"] = "https://acme.example.com/anthropic",
            ["LlmProviders:acme:HiddenInLocalProjects"] = "true",
            ["LlmProviders:other:DisplayName"] = "Other",
            ["LlmProviders:other:ApiKey"] = "other-key",
            ["LlmProviders:other:AnthropicBaseUrl"] = "https://other.example.com/anthropic",
        });

        svc.IsAvailable("acme").Should().BeFalse("без ключа провайдер недоступен глобально");
        svc.IsHiddenInProject("acme", isLocalProject: true).Should().BeTrue("флаг читается независимо от Enabled");
        // Обе половины предиката — false, но по разным причинам: в локальном — запрет,
        // в серверном — отсутствие ключа (не «флаг включает его обратно»)
        svc.IsAllowedInProject("acme", isLocalProject: true).Should().BeFalse();
        svc.IsAllowedInProject("acme", isLocalProject: false).Should().BeFalse();
        // Контроль: включённый other в обеих половинах доступен
        svc.IsAvailable("other").Should().BeTrue();
        svc.IsAllowedInProject("other", isLocalProject: true).Should().BeTrue();
    }

    [Fact]
    public void ProjectPolicyMatrix_ФлагTrue_ИнойРегистрКлюча_ВсёРавноЗапрещает()
    {
        // Реестр хранит ключи в OrdinalIgnoreCase-словаре: предикат не зависит от регистра
        // переданного ключа (образец: GetByKey без учёта регистра)
        var svc = CreateWithHiddenProvider();
        svc.IsAllowedInProject("ACME", isLocalProject: true).Should().BeFalse();
        svc.IsAllowedInProject("AcMe", isLocalProject: false).Should().BeTrue();
    }

    [Fact]
    public void ProjectPolicyMatrix_ФлагЧитаетсяИзСекцииРеестром()
    {
        // Проверка привязки секции LlmProviders:<key> (ctor LlmProviderRegistry →
        // child.Get<LlmProviderConfig>()): флаг доезжает до конфига реестра
        var config = TestConfig.Build(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(_tempDir, "projects.json"),
            ["ClaudeUserProfileDir"] = Path.Combine(_tempDir, "no-profile"),
            ["LlmProviders:acme:ApiKey"] = "acme-key",
            ["LlmProviders:acme:AnthropicBaseUrl"] = "https://acme.example.com/anthropic",
            ["LlmProviders:acme:HiddenInLocalProjects"] = "true",
            ["LlmProviders:other:ApiKey"] = "other-key",
            ["LlmProviders:other:AnthropicBaseUrl"] = "https://other.example.com/anthropic",
        });
        var registry = new LlmProviderRegistry(config);
        registry.GetByKey("acme")!.HiddenInLocalProjects.Should().BeTrue();
        // Провайдер без флага: дефолт false
        registry.GetByKey("other")!.HiddenInLocalProjects.Should().BeFalse();
    }

    [Fact]
    public void ProjectPolicyMatrix_ГлобальныйIsAvailableПроектнойПроверкойНеМеняется()
    {
        var svc = CreateWithHiddenProvider();

        // Настроенный ключ: глобальная доступность не изменилась (true) — до и после
        // проектной проверки на серверном проекте
        svc.IsAvailable("acme").Should().BeTrue();
        svc.IsAllowedInProject("acme", isLocalProject: false)
            .Should().Be(svc.IsAvailable("acme"));
        // Запрет в локальном проекте — только проектная половина, глобальную не двигает
        svc.IsAllowedInProject("acme", isLocalProject: true).Should().BeFalse();
        svc.IsAvailable("acme").Should().BeTrue();

        // Незнакомый ключ: предикат не ослабляет IsAvailable
        svc.IsAllowedInProject("no-such-provider", isLocalProject: false)
            .Should().Be(svc.IsAvailable("no-such-provider"));

        // claude (ключа в реестре нет): флаг неприменим, предикат равен глобальной
        // доступности в обеих половинах; здесь claude недоступен (пустой пул и профиль)
        svc.IsAllowedInProject("claude", isLocalProject: true)
            .Should().Be(svc.IsAvailable("claude"));
        svc.IsAllowedInProject("claude", isLocalProject: false)
            .Should().Be(svc.IsAvailable("claude"));
    }

    // --- Кэш ветки claude: результат живёт CacheTtl (60 с), как кэш каталога ---

    [Fact]
    public void КэшВеткиClaude_ЛогинПослеПроверки_НеМеняетОтветДоTtl()
    {
        var dir = Path.Combine(_tempDir, "late-profile");
        Directory.CreateDirectory(dir);
        var svc = Create(profileDir: dir);

        svc.IsAvailable("claude").Should().BeFalse();
        // Логин появился ПОСЛЕ первой проверки — в пределах TTL ответ не пересчитывается
        File.WriteAllText(Path.Combine(dir, ".credentials.json"),
            """{"claudeAiOauth":{"accessToken":"at"}}""");
        svc.IsAvailable("claude").Should().BeFalse();

        // Новый экземпляр (рестарт/новый запрос после TTL) видит логин
        Create(profileDir: dir).IsAvailable("claude").Should().BeTrue();
    }
}