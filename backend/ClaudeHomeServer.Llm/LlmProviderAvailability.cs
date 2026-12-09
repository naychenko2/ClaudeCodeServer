using System.Text.Json;

namespace ClaudeHomeServer.Services.Llm;

// Единая точка «провайдер может провести ход» (Р29): GET /api/models отдаёт признак
// в providers[].available, и пикер композера скрывает недоступные группы. Инцидент
// стенда RR: в пикере висели модели Claude без подписки Anthropic — бинарник CLI на
// хосте есть, но любой ход падал «Not logged in».
//
// Правила:
//   * CLI-провайдер (секция LlmProviders) — ключ задан и провайдер включён
//     (LlmProviderConfig.Enabled: ApiKey, либо признак локального провайдера,
//     либо живой аккаунт из Accounts, плюс AnthropicBaseUrl). Локальный провайдер
//     без ключа ход провести может: BuildCliEnv подставляет ему заглушку LocalNoAuthToken.
//   * claude — есть рабочий OAuth-профиль/подписка: запись пула (ClaudeSubscriptions
//     с OAuthToken/ApiKey; её профиль CLI живёт в data/claude-profiles/sub-{key})
//     либо токен основного входа в том же порядке, в котором его берёт сам claude.exe
//     (env CLAUDE_CODE_OAUTH_TOKEN → конфиг Claude:OAuthToken → .credentials.json
//     профиля ClaudeUserProfileDir, по умолчанию ~/.claude). Наличие бинарника CLI
//     признаком НЕ является.
//
// Ветка claude читает env, конфиг и файл профиля — результат кэшируется на CacheTtl
// (образец кэша каталога ModelCatalogService): /api/models дёргается часто, а вход
// по подписке меняется редко.
public class LlmProviderAvailability(LlmProviderRegistry providers, ClaudeSubscriptionPool pool,
    IConfiguration config)
{
    private static readonly TimeSpan CacheTtl = TimeSpan.FromSeconds(60);

    private bool? _claudeCached;
    private DateTime _claudeCachedAt;

    // Ключ как приходит из /api/models (регистр не важен: реестр хранит ключи в
    // OrdinalIgnoreCase-словаре). Неизвестный ключ — false: провести ход нечем.
    public bool IsAvailable(string? providerKey)
    {
        if (string.Equals(providerKey, LlmCapabilitiesCatalog.Claude.Provider, StringComparison.OrdinalIgnoreCase))
            return ClaudeAvailable();
        return providers.GetByKey(providerKey) is { Enabled: true };
    }

    private bool ClaudeAvailable()
    {
        if (_claudeCached is { } cached && DateTime.UtcNow - _claudeCachedAt < CacheTtl)
            return cached;
        var result = ComputeClaudeAvailable();
        _claudeCached = result;
        _claudeCachedAt = DateTime.UtcNow;
        return result;
    }

    private bool ComputeClaudeAvailable()
    {
        // 1. Подписки пула: в All попадают только записи с способом аутентификации
        //    (Enabled = OAuthToken или ApiKey), Any — на всякий случай.
        if (pool.All.Any(s => s.Enabled)) return true;

        // 2. Токен основного входа — в том же порядке, в котором его берёт сам
        //    claude.exe при запуске ходов (зеркалит SubscriptionOAuthUsageService.ResolvePrimaryToken):
        //    env перекрывает конфиг, конфиг — логин ~/.claude.
        if (!string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable("CLAUDE_CODE_OAUTH_TOKEN")))
            return true;
        if (!string.IsNullOrWhiteSpace(config["Claude:OAuthToken"]))
            return true;

        // 3. Логин профиля: .credentials.json с непустым accessToken. Истёкший токен
        //    не приговор — CLI обновляет его по refreshToken; важно само наличие
        //    записи входа (профиль = «claude login» в ClaudeUserProfileDir).
        return HasProfileAccessToken(PrimaryProfileDir());
    }

    // Каталог пользовательского профиля CLI — та же точка, что у реестра
    // (LlmProviderRegistry._userProfileDir) и опроса usage (SubscriptionOAuthUsageService.PrimaryProfileDir).
    private string PrimaryProfileDir()
        => config["ClaudeUserProfileDir"]
           ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".claude");

    // Схема .credentials.json — как у SubscriptionOAuthUsageService.ReadProfileCreds:
    // корень → claudeAiOauth → accessToken. Битый файл = «входа нет» (fail-closed:
    // пикер не обещает ход, который упадёт «Not logged in»).
    private static bool HasProfileAccessToken(string profileDir)
    {
        try
        {
            var credsPath = Path.Combine(profileDir, ".credentials.json");
            if (!File.Exists(credsPath)) return false;
            using var doc = JsonDocument.Parse(File.ReadAllText(credsPath));
            return doc.RootElement.TryGetProperty("claudeAiOauth", out var oauth)
                && oauth.TryGetProperty("accessToken", out var at)
                && !string.IsNullOrWhiteSpace(at.GetString());
        }
        catch (Exception ex) when (ex is JsonException or IOException or UnauthorizedAccessException)
        {
            return false;
        }
    }
}