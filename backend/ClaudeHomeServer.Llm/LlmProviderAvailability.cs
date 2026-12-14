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
    IConfiguration config, ProviderHealthRegistry? health = null)
{
    private static readonly TimeSpan CacheTtl = TimeSpan.FromSeconds(60);

    // Wire-имя причины паузы «исчерпан лимит» (TurnErrorClassifier.WireName(UsageLimit)).
    private const string UsageLimitReason = "usage_limit";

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

    // Несёт ли провайдер флаг «скрыт в локальных проектах» (B1-флаг
    // LlmProviderConfig.HiddenInLocalProjects). ПРАВИЛО ФЛАГА — ЕДИНАЯ точка: предикат
    // IsAllowedInProject построен над этим методом, и проекционная фильтрация каталога
    // (шаг B4, GET /api/models?projectId=) зовёт его же. Отдельный метод — потому что
    // фильтру выдачи нельзя смешивать с доступностью: /api/models отдаёт ВСЕХ провайдеров
    // включая ненастроенных (available=false — легальное значение строки), а запрещённая
    // строка в локальном ответе УДАЛЯЕТСЯ целиком (решение 12.12), не помечается.
    // Регистр ключа не важен: реестр хранит ключи в OrdinalIgnoreCase-словаре (GetByKey).
    // В серверных проектах флаг не действует (локальный проект — Project.DeviceId != null,
    // ADR-016). Не смешивать с IsLocal (признак LLM-провайдера, LlmProviderConfig): там —
    // где жив движок провайдера, здесь — в каких проектах он запрещён. Два независимых
    // признака.
    public bool IsHiddenInProject(string? providerKey, bool isLocalProject) =>
        isLocalProject && providers.GetByKey(providerKey) is { HiddenInLocalProjects: true };

    // Допустим ли провайдер в контексте проекта (фича «Запрещённые провайдеры в локальных
    // проектах», 12.12.2026) — ЕДИНЫЙ проектный предикат запрета по ключу. Флаг
    // LlmProviderConfig.HiddenInLocalProjects запрещает провайдера только в локальных
    // проектах (проект привязан к устройству, ADR-016); в серверных проектах флаг
    // не действует.
    // Глобальная проверка доступности (IsAvailable) сохраняется как есть: предикат её ни
    // не ослабляет, ни усиливает — у настроенного ключа результат совпадает.
    // Регистр ключа не важен: реестр хранит ключи в OrdinalIgnoreCase-словаре (GetByKey).
    // Незнакомый ключ — false, как у IsAvailable: провести ход нечем.
    public bool IsAllowedInProject(string? providerKey, bool isLocalProject) =>
        IsAvailable(providerKey) && !IsHiddenInProject(providerKey, isLocalProject);

    // Кто из провайдеров исчерпан по лимиту прямо сейчас: ключ → самый ранний срок сброса
    // (null — срок неизвестен). Единственная точка правила для строк моделей композера.
    //
    // Сторонний провайдер исчерпан, только если на паузе usage_limit КАЖДЫЙ его аккаунт из
    // EffectiveAccounts (образец правила — LlmProviderRegistry.IsProviderUnavailable). Хотя бы
    // один аккаунт живой или на паузе по другой причине (rate_limit, сеть, auth) — ключа нет:
    // ход провести есть куда, серой строку делать нечего. Выключенный провайдер и провайдер
    // без аккаунтов не исчерпаны — им нечем ходить, в каталоге моделей их нет.
    //
    // claude исчерпан, только когда НИ ОДНА запись пула не обслужит ход НИ ОДНИМ маршрутом
    // (All содержит лишь включённые). У записи с резервным API-ключом (HasFallbackApiKey)
    // это ResolveRoute(key) is null — мертвы ОБА маршрута: OAuth-окно/токен и резервный
    // ключ; живой резерв — НЕ исчерпание (инцидент прод-14.12: OAuth-окно claude-1
    // исчерпано, ходы реально идут по FallbackApiKey, а providerLimits красил все модели
    // Claude серыми в композере). Записи БЕЗ резервного ключа ведут себя ровно как прежде —
    // по пометке исчерпания (IsExhausted). Пустой пул — локальный вход, тогда решает
    // пометка IsExhausted("claude"). Auth-dead не учитываем: это не лимит, и человеку
    // это другая подсказка.
    //
    // Срок сброса — самый ранний из сроков, когда какой-то маршрут оживёт сам: сброс
    // OAuth-окна (легаси-пометка) либо сброс API-маршрута (TTL MarkApiExhausted).
    //
    // Чтение без блокировок: реестр пауз и пул — ConcurrentDictionary, блок собирается ОДНИМ
    // снимком на запрос (и хеш отпечатка, и тело ответа берут этот же словарь).
    public IReadOnlyDictionary<string, DateTimeOffset?> ExhaustedProviders()
    {
        var result = new Dictionary<string, DateTimeOffset?>(StringComparer.OrdinalIgnoreCase);

        var subs = pool.All;
        if (subs.Count == 0)
        {
            if (pool.IsExhausted(ClaudeSubscriptionPool.PrimaryKey))
                result[LlmCapabilitiesCatalog.Claude.Provider] =
                    AsOffset(pool.ExhaustedUntilUtc(ClaudeSubscriptionPool.PrimaryKey));
        }
        else if (subs.All(s => ClaudeSubDead(s.Key)))
        {
            result[LlmCapabilitiesCatalog.Claude.Provider] =
                Earliest(subs.Select(s => AsOffset(SubRouteRevivalUntil(s.Key))));
        }

        if (health is not null)
        {
            foreach (var p in providers.All)
            {
                if (!p.Enabled) continue;
                var accounts = p.EffectiveAccounts();
                if (accounts.Count == 0) continue;
                if (!accounts.All(a => health.UnavailableReason(a.Key) == UsageLimitReason)) continue;
                result[p.Key] = Earliest(accounts.Select(a => health.UnavailableUntil(a.Key)));
            }
        }

        return result;
    }

    // Запись мертва прямо сейчас: с резервным API-ключом — ход не обслужит НИ ОДНИМ
    // маршрутом (ResolveRoute null: OAuth-окно/токен и резервный ключ мертвы); без
    // резервного — пометка исчерпания, как прежде (хотфикс SUB-2KEY: живой резервный
    // API-маршрут — не исчерпание, ход по нему реально идёт).
    private bool ClaudeSubDead(string key)
        => pool.HasFallbackApiKey(key)
            ? pool.ResolveRoute(key) is null
            : pool.IsExhausted(key);

    // Самый ранний срок, когда какой-то маршрут записи оживёт сам: сброс OAuth-окна
    // (легаси-пометка) либо сброс API-маршрута (TTL). auth-dead срока не имеет и не
    // считается — маршрут сам не воскреснет. У записи без резервного срок — прежний:
    // ExhaustedUntilUtc.
    private DateTime? SubRouteRevivalUntil(string key)
    {
        if (!pool.HasFallbackApiKey(key)) return pool.ExhaustedUntilUtc(key);
        var oauth = pool.ExhaustedUntilUtc(key);
        var api = pool.ApiExhaustedUntilUtc(key);
        if (oauth is null) return api;
        if (api is null) return oauth;
        return oauth.Value < api.Value ? oauth : api;
    }

    private static DateTimeOffset? AsOffset(DateTime? utc)
        => utc is { } d ? new DateTimeOffset(DateTime.SpecifyKind(d, DateTimeKind.Utc)) : null;

    private static DateTimeOffset? Earliest(IEnumerable<DateTimeOffset?> values)
    {
        DateTimeOffset? min = null;
        foreach (var v in values)
            if (v is { } d && (min is null || d < min.Value)) min = d;
        return min;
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