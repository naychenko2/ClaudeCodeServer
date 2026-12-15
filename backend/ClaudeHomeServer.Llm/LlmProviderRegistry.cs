using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;

namespace ClaudeHomeServer.Services.Llm;

// Реестр CLI-провайдеров (секция конфига "LlmProviders"). Провайдер вычисляется
// из Session.Model и НЕ персистится: единственный источник правды — модель.
// null от ResolveByModel = родной Claude (подписка, без env-оверрайдов).
public class LlmProviderRegistry
{
    public const string Section = "LlmProviders";

    // Служебный ключ секции: общий профиль облегчённого контекста, а не провайдер
    public const string LightProfileKey = "LightProfile";

    // Служебный ключ секции: потолки внутренних повторов CLI (429/529), а не провайдер.
    // Читается отдельно от провайдеров (см. конструктор) и применяется на КАЖДОМ запуске,
    // включая родной Claude — это глобальная политика, а не свойство провайдера.
    public const string RetryKey = "Retry";

    // Имена env-ручек внутренних повторов CLI (2.1.246+). Ставятся на каждом запуске, чтобы
    // 429/529 доходил до TurnErrorClassifier за десятки секунд, а не минуты (ADR-007 §4).
    public const string EnvOverloadedRetryBaseDelayMs = "CLAUDE_CODE_OVERLOADED_RETRY_BASE_DELAY_MS";
    public const string EnvOverloadedRetryMaxDelayMs = "CLAUDE_CODE_OVERLOADED_RETRY_MAX_DELAY_MS";
    public const string EnvRetryWatchdogMaxWaitMs = "CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS";
    public const string EnvNonStreamingTimeoutRetries = "CLAUDE_CODE_NONSTREAMING_TIMEOUT_RETRIES";
    // Число повторов запроса к API внутри CLI (дефолт CLI — 10, потолок без watchdog — 15).
    // Главная ручка скорости фолбэка: паузы между повторами ограничивают задержку ОДНОГО шага,
    // а время до отказа задаёт их ЧИСЛО (разбор 2026-12-03).
    public const string EnvMaxRetries = "CLAUDE_CODE_MAX_RETRIES";

    // Встроенные дефолты «короткого backoff»: применяются, когда значение в конфиге 0/отсутствует.
    // Десятки секунд, не минуты: базовый повтор 2 с, потолок между повторами 10 с, watchdog 30 с,
    // non-streaming не больше 2 повторных отправок. Значения — в конфиге LlmProviders:Retry,
    // здесь только fail-open запас, чтобы политика держалась, даже если секцию не заполнили.
    internal const int DefaultOverloadedRetryBaseDelayMs = 2000;
    internal const int DefaultOverloadedRetryMaxDelayMs = 10000;
    internal const int DefaultRetryWatchdogMaxWaitMs = 30000;
    internal const int DefaultNonStreamingTimeoutRetries = 2;
    // Два повтора: разовый сбой сети/эндпоинта CLI переживёт сам (секунды), а устойчивый
    // отказ (квота, перегрузка, мёртвый провайдер) уходит в цепочку за секунды, а не минуты.
    internal const int DefaultMaxRetries = 2;
    // 12 с: под порогом — собственная короткая пауза CLI (базовый backoff 2 с, потолок между
    // повторами 10 с + джиттер), её CLI переживает сам; над порогом — просьба провайдера
    // подождать десятки секунд, её лечит цепочка. Прежние 5 с рвали повтор ровно на просьбе
    // «подождать 5 с» с джиттером (+3 % → 5153 мс): 503 на секунды глушил модель на 5 минут
    // (инцидент 2026-12-12, «ПП · Фолбэки RR»: 43 % ходов). Порог ВЫШЕ потолка пауз самого
    // CLI (OverloadedRetryMaxDelayMs), чтобы обрыв срабатывал только на Retry-After провайдера,
    // а не на собственном backoff CLI.
    internal const int DefaultAbortRetryDelayMs = 12_000;

    // Заглушка токена для локального провайдера (vLLM/llama.cpp). Локальный сервер
    // авторизацию игнорирует, но claude CLI требует непустой ANTHROPIC_AUTH_TOKEN —
    // иначе отбивает «Not logged in» ещё до запроса. Говорящее значение: при разборе
    // инцидента сразу видно, что это авто-заглушка под IsLocal, а не забытый ключ.
    // Явный ApiKey у локального провайдера (если хозяин всё-таки его задал)
    // не перетирается — на случай прокси перед локальным сервером с реальной авторизацией.
    internal const string LocalNoAuthToken = "local-no-auth";

    private readonly Dictionary<string, LlmProviderConfig> _providers;
    // Общий профиль облегчённого контекста для моделей без собственного (секция LightProfile)
    private readonly LightProfile _lightProfile;
    // Папка изолированных профилей CLI (CLAUDE_CONFIG_DIR) — по одному на провайдера
    private readonly string _profilesDir;
    // Пользовательский профиль CLI (~/.claude) — источник общих настроек для профилей
    // провайдеров; переопределяется ключом ClaudeUserProfileDir (тесты, docker)
    private readonly string _userProfileDir;
    // Проба локального эндпоинта для подстановки живого max_model_len (см. BuildCliEnv).
    // null — старый конструктор без DI (тесты без проб); fail-open, поведение прежнее.
    private readonly ILocalEndpointProbe? _localProbe;
    // Потолки внутренних повторов CLI (LlmProviders:Retry). null — секция не задана,
    // RetryCeilings/RetryWatchdogMaxWaitMs подставят встроенные дефолты.
    private readonly LlmRetryPolicy? _retry;

    // Пауза аккаунтов провайдера (ProviderHealthRegistry): по ней PickAccount выбирает живой
    // аккаунт. null — тесты без DI: всегда первый аккаунт, как до появления Accounts.
    private readonly ProviderHealthRegistry? _health;

    // Последний аккаунт, выданный запуску CLI сессии (id сессии → ключ аккаунта): по нему
    // фолбэк ставит паузу ИМЕННО тому аккаунту, на котором упала попытка, а не тому, что
    // выбрался бы сейчас (соседний чат мог успеть поставить паузу основному).
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, string> _lastAccount = new();

    public LlmProviderRegistry(IConfiguration config, ILocalEndpointProbe? localProbe = null,
        ProviderHealthRegistry? health = null)
    {
        _localProbe = localProbe;
        _health = health;
        _providers = new Dictionary<string, LlmProviderConfig>(StringComparer.OrdinalIgnoreCase);
        foreach (var child in config.GetSection(Section).GetChildren())
        {
            if (string.Equals(child.Key, LightProfileKey, StringComparison.OrdinalIgnoreCase)) continue;
            if (string.Equals(child.Key, RetryKey, StringComparison.OrdinalIgnoreCase)) continue;
            var cfg = child.Get<LlmProviderConfig>();
            if (cfg is null) continue;
            cfg.Key = child.Key.ToLowerInvariant();
            _providers[cfg.Key] = cfg;
        }

        // Дубль id модели у двух и более провайдеров — конфиг-ошибка: ResolveByModel берёт
        // первое совпадение (см. ResolveByModel), и ход молча уходит к первому из владельцев. Само
        // поведение не меняем, но молчать нельзя: ОДИН Warning на каждый дублирующийся id
        // (id и ключи ВСЕХ его владельцев) — конфликт обязан быть виден в логе старта.
        WarnAboutDuplicateModelIds();

        // Потолки внутренних повторов CLI: секция LlmProviders:Retry. null — секция не задана,
        // RetryCeilings/RetryWatchdogMaxWaitMs подставят встроенные дефолты (см. константы выше).
        _retry = config.GetSection($"{Section}:{RetryKey}").Get<LlmRetryPolicy>();

        var lightSection = config.GetSection($"{Section}:{LightProfileKey}");
        _lightProfile = lightSection.Get<LightProfile>()
            ?? new LightProfile { KeepMcpServers = ["tasks", "memory", "codegraph", "websearch", "watch"] };
        _lightProfile.Source = "light";
        _lightProfile.BareMode = true;
        _lightProfile.TrimMcpServers = true;

        // Нижний уровень — отдельный пресет, а не overlay массивов общего профиля:
        // оба списка заменяются целиком, поэтому правки общих списков не меняют пилот.
        var pilot = lightSection.GetSection("McpPilot");
        _lightProfile.McpPilotActive = pilot.GetValue("Enabled", false);
        if (_lightProfile.McpPilotActive)
        {
            _lightProfile.KeepMcpServers = pilot.GetSection("KeepMcpServers").Get<string[]>() ?? [];
            _lightProfile.KeepMcpTools = pilot.GetSection("KeepMcpTools").Get<Dictionary<string, string[]>>() ?? [];
            if (_lightProfile.KeepMcpServers.Length == 0 || _lightProfile.KeepMcpServers.Any(key =>
                    !_lightProfile.KeepMcpTools.TryGetValue(key, out var tools) || tools.Length == 0))
            {
                throw new InvalidOperationException(
                    "LlmProviders:LightProfile:McpPilot: для каждого сервера нужен непустой KeepMcpTools.");
            }
        }

        var dataDir = Path.GetDirectoryName(
            config["DataPath"] ?? Path.Combine(AppContext.BaseDirectory, "data", "projects.json"))
            ?? Path.Combine(AppContext.BaseDirectory, "data");
        _profilesDir = Path.Combine(dataDir, "claude-profiles");
        _userProfileDir = config["ClaudeUserProfileDir"]
            ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".claude");
        // Корень поставки (claude-defaults). Тестам нужен собственный, чтобы воспроизвести
        // fail-safe «нет поставки → зона выключена»; у остальных — AppContext.BaseDirectory/claude-defaults.
        _defaultsRoot = config["Claude:DefaultsRoot"]
            ?? Path.Combine(AppContext.BaseDirectory, "claude-defaults");
        _inheritSystemEnv = config.GetValue("Claude:InheritSystemEnv", false);
        // ADR-015 §1/§8: рубильник зеркала — off | dryRun | on. Дефолт off; в этой задаче
        // включаем не дальше dryRun. Удаления (`on`) — отдельный этап с корзиной.
        _mirrorMode = config.GetValue("Claude:ProfileSync:Mirror", ProfileMirrorMode.Off);
        // Корзина синка — рядом с data/, вне claude-profiles (ADR-015 §5.3). Здесь же
        // инициализируется, чтобы путь был единым и у NormalizeAll, и у тестов.
        _trashStore = new SyncTrashStore(Path.Combine(dataDir, SyncTrashStore.RootDirName));
    }

    // Один Warning на каждый id модели, объявленный в каталогах двух и более провайдеров
    // (развести дубль конфигом — дело хозяина конфига; код лишь делает конфликт видимым
    // в логе старта). Сравнение id — как у
    // FindModel, OrdinalIgnoreCase: «Qwen3.8-27B» и «qwen3.8-27b» — тот же id. Пустой id
    // не считаем: он ни к чему не резолвится. Поведение ResolveByModel (первое совпадение)
    // эта проверка НЕ меняет — она только пишет.
    private void WarnAboutDuplicateModelIds()
    {
        var owners = new Dictionary<string, List<string>>(StringComparer.OrdinalIgnoreCase);
        foreach (var p in _providers.Values)
            foreach (var m in p.Models)
            {
                if (string.IsNullOrWhiteSpace(m.Id)) continue;
                if (!owners.TryGetValue(m.Id, out var keys))
                    owners[m.Id] = keys = [];
                // Ключи _providers уже LowerInvariant (см. ctor) — дедупликация простым Contains:
                // один провайдер с двумя одинаковыми записями каталога не удвоит свой ключ.
                if (!keys.Contains(p.Key))
                    keys.Add(p.Key);
            }
        foreach (var (id, keys) in owners)
            if (keys.Count > 1)
                Console.Error.WriteLine(
                    $"[LlmProviders] Дубль id модели «{id}» у {keys.Count} провайдеров: "
                    + $"{string.Join(", ", keys)} — ResolveByModel берёт первое совпадение, "
                    + "ход уйдёт к первому из владельцев");
    }

    public IReadOnlyCollection<LlmProviderConfig> All => _providers.Values;

    // Env-ручки внутренних повторов CLI, выставленные на каждом запуске. Глобальная
    // политика (не свойство провайдера): ClaudeSession склеивает её в envOverrides для
    // любого хода — и родного Claude, и стороннего. Значения из LlmProviders:Retry, 0/нет
    // → встроенные дефолты (см. DefaultRetry*). Словарь всегда с пятью ключами: «выключить
    // потолок» — не наш случай, у нас он всегда «короткий».
    public IReadOnlyDictionary<string, string> RetryCeilings
    {
        get
        {
            return new Dictionary<string, string>
            {
                [EnvOverloadedRetryBaseDelayMs] =
                    RetryValue(_retry?.OverloadedRetryBaseDelayMs, DefaultOverloadedRetryBaseDelayMs).ToString(CultureInfo.InvariantCulture),
                [EnvOverloadedRetryMaxDelayMs] =
                    RetryValue(_retry?.OverloadedRetryMaxDelayMs, DefaultOverloadedRetryMaxDelayMs).ToString(CultureInfo.InvariantCulture),
                [EnvRetryWatchdogMaxWaitMs] =
                    RetryValue(_retry?.RetryWatchdogMaxWaitMs, DefaultRetryWatchdogMaxWaitMs).ToString(CultureInfo.InvariantCulture),
                [EnvNonStreamingTimeoutRetries] =
                    RetryValue(_retry?.NonStreamingTimeoutRetries, DefaultNonStreamingTimeoutRetries).ToString(CultureInfo.InvariantCulture),
                [EnvMaxRetries] =
                    RetryValue(_retry?.MaxRetries, DefaultMaxRetries).ToString(CultureInfo.InvariantCulture),
            };
        }
    }

    // Потолок ожидания retry-watchdog, применённый к запуску (для паспорта хода: «насколько
    // долго CLI мог переждать 429/529 внутри процесса, прежде чем отдать ход нам»). Всегда
    // число (встроенный дефолт, если секция конфига не задана) — паспорт не зависит от наличия
    // секции: политика «короткий backoff» держится по умолчанию.
    public int RetryWatchdogMaxWaitMs =>
        RetryValue(_retry?.RetryWatchdogMaxWaitMs, DefaultRetryWatchdogMaxWaitMs);

    // Порог ожидания повтора внутри CLI, с которого оркестратор фолбэка обрывает попытку
    // (FallbackLlmSessionAdapter, ApiRetryMessage). Не env CLI — решение принимает сервер.
    public int AbortRetryDelayMs =>
        RetryValue(_retry?.AbortRetryDelayMs, DefaultAbortRetryDelayMs);

    // Значение из конфига (0/отсутствует → встроенный дефолт). int? потому что _retry?.X —
    // null, когда секция LlmProviders:Retry не задана.
    private static int RetryValue(int? configured, int fallback) =>
        configured is > 0 ? configured.Value : fallback;

    // Пользовательский .claude.json (сосед папки ~/.claude) — источник user-scope
    // MCP-серверов (claude mcp add), которые изолированный профиль провайдера не видит
    public string UserClaudeJsonPath => _userProfileDir + ".json";

    // Папка, где лежат изолированные профили CLI-провайдеров (claude-profiles/{key})
    public string ProfilesDir => _profilesDir;

    // Пользовательский профиль CLI (~/.claude) — корень транскриптов основной подписки
    // (ходы без CLAUDE_CONFIG_DIR-оверрайда); нужен TranscriptMigrator при фейловере
    public string UserProfileDir => _userProfileDir;

    // Возвращает пути к projects/ внутри профилей ВСЕХ сконфигурированных провайдеров —
    // для WorkflowAgentParser (транскрипты workflow и завершения фоновых задач лежат там,
    // а не в ~/.claude/projects/ при использовании стороннего провайдера).
    // Без фильтра по существованию: профиль провайдера создаётся ЛЕНИВО при первом ходе, а
    // регистрация корней — одноразовая на старте. Отфильтруй по Directory.Exists — и провайдер,
    // впервые использованный после старта (как Kimi), остался бы без разрешённого корня, и
    // MainTranscriptTailer/SubagentStreamWatcher не нашли бы его транскрипт (спиннеры навсегда).
    // Несуществующий корень безвреден: резолверы путей всё равно проверяют Directory/File.Exists.
    public IEnumerable<string> GetProviderProjectsDirs() =>
        _providers.Keys.Select(k => Path.Combine(_profilesDir, k, "projects"));

    // Все корни профилей CLI, где может лежать транскрипт: пользовательский ~/.claude плюс
    // РЕАЛЬНО существующие подпапки claude-profiles. Именно с диска, а не по ключам конфига:
    // профили подписок пула зовутся sub-{key} и в _providers их нет, а профиль провайдера
    // создается лениво. Нужен уборке транскриптов при удалении чата (TranscriptMigrator.
    // DeleteEverywhere) — там важно обойти ВСЕ профили, потому что переезды между ними
    // (TryMigrate) оставляют копии. Не путать с GetProviderProjectsDirs: та отдает готовые
    // …/projects для белого списка WorkflowAgentParser и sub-* не покрывает.
    public IEnumerable<string> GetAllConfigRoots()
    {
        yield return _userProfileDir;
        string[] profiles;
        try { profiles = Directory.Exists(_profilesDir) ? Directory.GetDirectories(_profilesDir) : []; }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[LlmProviderRegistry] Не удалось перечислить профили CLI: {ex.Message}");
            yield break;
        }
        foreach (var dir in profiles) yield return dir;
    }

    public IEnumerable<LlmProviderConfig> Enabled => _providers.Values.Where(p => p.Enabled);

    public LlmProviderConfig? GetByKey(string? key) =>
        key is not null && _providers.TryGetValue(key, out var p) ? p : null;

    // Аккаунт провайдера для запуска: первый по приоритету не на паузе. Все на паузе — тот, чья
    // пауза кончится раньше (fail-open, как у шагов цепочки: пауза — наблюдение, а не запрет).
    // null — у провайдера нет ни одного аккаунта с ключом.
    public LlmProviderAccountRef? PickAccount(LlmProviderConfig p)
    {
        var accounts = p.EffectiveAccounts();
        if (accounts.Count == 0) return null;
        if (_health is null || accounts.Count == 1) return accounts[0];
        foreach (var a in accounts)
            if (!_health.IsUnavailable(a.Key)) return a;
        return accounts.OrderBy(a => _health.UnavailableUntil(a.Key) ?? DateTimeOffset.MinValue).First();
    }

    // Аккаунт, выданный последнему запуску CLI сессии; null — не запускалась на стороннем.
    public string? LastAccountOf(string? sessionId) =>
        sessionId is not null && _lastAccount.TryGetValue(sessionId, out var k) ? k : null;

    // Запомнить аккаунт запуска (зовёт BuildCliEnv и шлюз при выборе upstream).
    public void RememberAccount(string? sessionId, string accountKey)
    {
        if (!string.IsNullOrWhiteSpace(sessionId)) _lastAccount[sessionId] = accountKey;
    }

    // Аккаунт попытки сессии на провайдере: запомненный запуском, если он этого провайдера,
    // иначе текущий выбор. Для провайдера с одним ключом — всегда ключ провайдера.
    public string AttemptAccountKey(string providerKey, string? sessionId)
    {
        var p = GetByKey(providerKey);
        if (p is null || p.Accounts.Count == 0) return providerKey;
        var last = LastAccountOf(sessionId);
        if (last is not null && string.Equals(LlmProviderConfig.ProviderKeyOf(last), p.Key, StringComparison.OrdinalIgnoreCase)
            && p.EffectiveAccounts().Any(a => string.Equals(a.Key, last, StringComparison.OrdinalIgnoreCase)))
            return last;
        return PickAccount(p)?.Key ?? providerKey;
    }

    // Есть ли у провайдера живой аккаунт, кроме данного: тогда ход повторяется на нём, а не
    // идёт по цепочке.
    public bool HasOtherLiveAccount(string providerKey, string accountKey)
    {
        var p = GetByKey(providerKey);
        if (p is null || _health is null) return false;
        return p.EffectiveAccounts().Any(a =>
            !string.Equals(a.Key, accountKey, StringComparison.OrdinalIgnoreCase) && !_health.IsUnavailable(a.Key));
    }

    // Провайдер на паузе целиком: на паузе ВСЕ его аккаунты. Ключ вне реестра (подписка пула)
    // или провайдер с одним ключом — ровно прежняя проверка паузы по ключу.
    public bool IsProviderUnavailable(string? key, ProviderHealthRegistry? health)
    {
        if (health is null || string.IsNullOrWhiteSpace(key)) return false;
        var p = GetByKey(key);
        if (p is null || p.Accounts.Count == 0) return health.IsUnavailable(key);
        var accounts = p.EffectiveAccounts();
        return accounts.Count == 0 ? health.IsUnavailable(key) : accounts.All(a => health.IsUnavailable(a.Key));
    }

    // Причина паузы провайдера wire-именем: у провайдера с аккаунтами — причина основного, иначе
    // первого аккаунта на паузе.
    public string? ProviderUnavailableReason(string? key, ProviderHealthRegistry? health)
    {
        if (health is null || string.IsNullOrWhiteSpace(key)) return null;
        var p = GetByKey(key);
        if (p is null || p.Accounts.Count == 0) return health.UnavailableReason(key);
        foreach (var a in p.EffectiveAccounts())
            if (health.UnavailableReason(a.Key) is { } r) return r;
        return health.UnavailableReason(key);
    }

    // Один и тот же «тип поставщика» для решения о нормализации транскрипта при переносе
    // (инцидент 21.11, GLM → Kimi): обе стороны — подписки одного пула Claude (реестр
    // сторонних их не знает, GetByKey null с обеих сторон) или один и тот же реестровый
    // сторонний ключ — история одного формата, копия остаётся побайтовой. Разные типы
    // (GLM ↔ Kimi, сторонний ↔ подписка) — история другого формата, нормализация нужна.
    public bool SameProviderKind(string? a, string? b)
    {
        if (string.Equals(a, b, StringComparison.OrdinalIgnoreCase)) return true;
        return GetByKey(a) is null && GetByKey(b) is null;
    }

    // Статистическая дорожка ходов провайдера (фича «Локальные модели: Qwen 27B на Video, vLLM», B1; ключи
    // дорожки — контракт с B5/B7): явный StatsEngine провайдера; иначе MainTrackName
    // («main»), если провайдер — основной локальный (тот же выбор, что MainLocalProvider
    // в LocalModelStatsController:218: первый IsLocal с секцией Stats); иначе null —
    // ходы такого провайдера в статистику движков не пишутся. Неизвестный ключ — null.
    public string? StatsTrackOf(string? providerKey)
    {
        var p = GetByKey(providerKey);
        if (p is null) return null;
        if (!string.IsNullOrWhiteSpace(p.StatsEngine)) return p.StatsEngine.Trim();
        return MainLocalProvider() == p ? LocalModelStatsPoller.MainTrackName : null;
    }

    // Основной локальный провайдер — порядок выбора повторяет MainLocalProvider в
    // LocalModelStatsController:218-219: среди IsLocal предпочтение у тех, у кого есть
    // Stats; при равенстве — первый по алфавиту ключей. Когда Stats ровно у
    // одного провайдера, порядок ключей на выбор не влияет.
    private LlmProviderConfig? MainLocalProvider() =>
        _providers.Values.Where(p => p.IsLocal).OrderBy(p => p.Stats is null).FirstOrDefault();

    // Явная подпись основной локали для показа человеку: Stats:Title того провайдера, чью дорожку
    // рисует панель «Локальные модели» (тот же выбор MainLocalProvider, что у панели
    // LocalModelStatsController:177 и у поллера LocalModelStatsPoller:260). Нужен, чтобы список
    // исполнителей места (CheapTextRunner.EngineTitle) и «Исполнители ночи» экрана
    // «Поставщики моделей» (UsageController.BuildLocalEngineOptions) звали модель тем же
    // значением, что и вкладка панели, а не своим алиасом. null — подпись не задана: запасной
    // вариант (алиас модели, имя движка, «Основная») у каждого потребителя свой и остаётся за ним.
    public string? MainLocalTitle =>
        MainLocalProvider()?.Stats?.Title is { } t && !string.IsNullOrWhiteSpace(t) ? t.Trim() : null;

    // Провайдер по модели: сперва точное совпадение с каталогом провайдера,
    // затем по префиксу (модели из GET /models, не описанные в конфиге).
    // null → Claude. Выключенные провайдеры тоже резолвятся — доступность
    // проверяется отдельно (IsAvailable), чтобы отличать «не Claude» от «не настроен».
    // Среди префиксов выигрывает САМЫЙ ДЛИННЫЙ: id агрегатора («deepseek/deepseek-v4-pro»
    // у OpenRouter) начинается с ключа прямого провайдера («deepseek») и без этого
    // правила уходил бы к нему — на чужой эндпоинт с чужим ключом.
    public LlmProviderConfig? ResolveByModel(string? model)
    {
        if (string.IsNullOrWhiteSpace(model)) return null;
        foreach (var p in _providers.Values)
            if (p.FindModel(model) is not null)
                return p;

        LlmProviderConfig? best = null;
        var bestLen = 0;
        foreach (var p in _providers.Values)
            foreach (var prefix in p.EffectiveModelPrefixes)
                if (prefix.Length > bestLen
                    && model.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                {
                    best = p;
                    bestLen = prefix.Length;
                }
        return best;
    }

    // ЕДИНАЯ точка правды облегчённого контекста: профиль или null (полный контекст). Через неё
    // идут ВСЕ потребители — состав MCP, обрезка серверов, карта и BareTools, хвостовой recall
    // (ClaudeSession) и фильтр инструментов McpToolWhitelist; рассинхрон между ними даёт
    // «No such tool available», поэтому своей копии этой логики не заводить.
    //  • локальная модель (IsLocal) со своим профилем — её профиль ВСЕГДА, флаг персоны не решает
    //    (решение Андрея 19.11.2026): полный контекст в окно локальной модели не влезает, а
    //    модель хода уезжает на неё мимо воли человека (фолбэк по цепочке, смена модели чата,
    //    слот weak, шаблоны персон) — 22 из 84 сессий 19.11 шли с 532 инструментами и 135 тыс.
    //    токенов промпта, 46 таких чтений за день съели 5,1 млн токенов (~7 % времени прода).
    //    Флаг персоны на локальной модели не действует — это видно и в её карточке;
    //  • чат без персоны — как раньше, решает провайдер модели: у него свой профиль
    //    (BareMode/Trim/KeepMcpTools/RecallInTurnText) или его нет;
    //  • RecallInTurnText при этом читается и отдельно, мимо профиля — RecallInTurnTextFor;
    //  • иначе в чате с персоной решает Persona.LightContext: выкл → null; вкл → профиль провайдера
    //    модели, а у модели без своего профиля (Opus/Sonnet) — общая секция LightProfile.
    // Входы — свойства СЕССИИ (модель, персона), не хода: состав tools/list стабилен в пределах
    // прогона CLI.
    public LightProfile? LightProfileFor(string? model, Persona? persona)
    {
        var provider = ResolveByModel(model);
        var own = provider is { BareMode: true } or { TrimMcpServers: true } or { RecallInTurnText: true }
            or { KeepMcpTools.Count: > 0 }
            ? LightProfile.FromProvider(provider!, provider!.FindModel(model)) : null;
        if (own is not null && provider!.IsLocal) return own;
        if (persona is null) return own;
        return persona.LightContext == true ? own ?? _lightProfile : null;
    }

    // Хвостовой recall (RecallInTurnText) — свойство ПРОВАЙДЕРА модели, а не облегчённого
    // контекста: ручка про механику prefix cache движка (нестабильные секции рвут кэш в
    // середине системного блока), и рвут они его одинаково при полном и облегчённом контексте.
    // Поэтому её читают мимо LightProfileFor: у модели без профиля профиль null, а recall
    // всё равно обязан ехать хвостом (замер 2026-10-09:
    // смена рабочего фокуса/recall персоны между чатами — 50 с первого входа вместо 1 с).
    public bool RecallInTurnTextFor(string? model) => ResolveByModel(model)?.RecallInTurnText == true;

    // Wire-токен провайдера модели ("claude" | key) — для guard смены провайдера и фронта
    public string ProviderKey(string? model) => ResolveByModel(model)?.Key ?? "claude";

    // Алиас семейства модели (opus/fable/sonnet/haiku) для пина сабагента в frontmatter .md
    // и для чипа модели на карточке персоны-агента. Пинится только семейство Claude-модели:
    // алиас безопасен у всех провайдеров — Claude-чат резолвит его в последнюю версию,
    // сторонние маппят env-переменными BuildCliEnv (в т.ч. ANTHROPIC_DEFAULT_FABLE_MODEL).
    // ID сторонних провайдеров и незнакомые Claude-ID не пинятся (null — без пина). Единая
    // точка — используется PersonaAgentFileSync (генерация .md) и ModelAssignmentResolver (чип).
    public string? ModelTierAlias(string? model)
    {
        if (string.IsNullOrWhiteSpace(model)) return null;
        if (!string.Equals(ProviderKey(model), "claude", StringComparison.OrdinalIgnoreCase))
            return null;
        return ClaudeModelFamily.Resolve(model)?.Alias;
    }

    // Свести модель к семейству на ЗАПИСИ (сессия, персона, пресет, назначение, задача).
    // Порядок важен: сторонний провайдер, объявивший id вида claude-* или перехвативший алиас,
    // резолвится в себя и остаётся нетронутым — сводится только родной Claude.
    public string? CanonicalizeModel(string? model) =>
        ResolveByModel(model) is not null ? model : ClaudeModelFamily.Canonicalize(model);

    // Канонический дефолт родного Claude (подписка) для spend-аналитики: совпадает с алиасом
    // "default" из ClaudeCatalog (ModelCatalogService.Fallback) — стабилен и узнаваем фронтом.
    public const string DefaultClaudeModel = "default";

    // Резолв модели для spend-аналитики: гарантирует непустой SpendRecord.Model. Если модель
    // известна (явный выбор сессии или фактическая из modelUsage) — отдаём как есть. Иначе
    // подтягиваем дефолт: null-модель по построению системы — всегда родной Claude по подписке
    // (сторонние провайдеры требуют модель при создании сессии, см. BuildCliEnv; без env CLI
    // идёт на дефолт подписки). Теоретический сторонний провайдер без модели (невозможно на
    // практике) резолвится в первую модель его каталога — аналог строки 172. Конкретный тир
    // Claude (opus/sonnet/haiku) намеренно НЕ фиксируется: дефолт подписки зависит от контекста
    // CLI (sonnet в основном ходе, haiku на compact/малых операциях) — подстановка sonnet
    // систематически врала бы. Маркер "default" — честное «дефолт подписки, тир неизвестен».
    public string ResolveModelOrDefault(string? model, string? providerKey)
    {
        if (!string.IsNullOrWhiteSpace(model)) return model.Trim();
        if (!string.IsNullOrEmpty(providerKey)
            && GetByKey(providerKey) is { Models: { Count: > 0 } } p)
            return p.Models[0].Id;
        return DefaultClaudeModel;
    }

    // Алиас семейства с суффиксом окна («opus[1m]») сводится к голому алиасу; полные id
    // (claude-fable-5[1m]) и модели сторонних провайдеров (glm-5.2[1m]) НЕ трогаем.
    public static string? StripClaudeWindowAlias(string? model) =>
        IsClaudeTierWindowAlias(model) ? ClaudeModelFamily.FromAliasOrWindowAlias(model)!.Alias : model;

    // Алиас семейства с суффиксом окна 1M (opus[1m], fable[1m]…). Только такие модели требуют
    // проверки способности подписки перед --model: полные id и модели сторонних провайдеров
    // CLI разбирает сам. Сохранённые значения суффикса не несут (храним семейство) — окно
    // дописывает ClaudeSubscriptionPool.LaunchModel.
    public static bool IsClaudeTierWindowAlias(string? model) =>
        !string.IsNullOrWhiteSpace(model)
        && model.Trim().EndsWith(ClaudeModelFamily.WindowSuffix, StringComparison.OrdinalIgnoreCase)
        && ClaudeModelFamily.FromAliasOrWindowAlias(model) is not null;

    // Окно контекста РОДНОГО Claude, которое объявляем CLI (CLAUDE_CODE_MAX_CONTEXT_TOKENS).
    // Считается по модели, КОТОРАЯ РЕАЛЬНО УЕДЕТ В --model, т.е. уже после
    // ClaudeSubscriptionPool.LaunchModel: суффикс [1m] к семейству дописывается, только когда
    // подписка хода тянет окно 1M, и объявить без него 1M хуже, чем не
    // объявлять ничего — CLI не сожмёт контекст вовремя и ход упадёт «Prompt is too long»
    // вместо компакта. Зачем объявлять вообще: суффикс окна живёт только во флаге --model и
    // внутрь сабагента не передаётся (в транскрипте agent-*.jsonl модель идёт без суффикса) —
    // CLI ведёт сабагента в предполагаемых 200k, и точки его обрывов жмутся к этой границе.
    // Значение env наследуется всеми ходами процесса, включая сабагентов.
    public const int ClaudeWindow1M = 1_000_000;
    public const int ClaudeWindowDefault = 200_000;

    // Маржа на расхождение счётчиков токенов между CLI и vLLM. В инциденте промах
    // был ровно 1 токен, 512 ≪ резерва 8192. Единственный регулятор, если расхождение
    // окажется больше.
    public const int WindowSafetyMargin = 512;

    // Шкала усилий рассуждений — в Core (ModelCellRules.EffortScale, фича tier-effort):
    // она одна на продукт и используется валидацией ячеек усилия. Здесь — только подмена
    // в EffortFor на ближайшее СНИЗУ: так «max» у провайдера, который знает только
    // [low, medium, xhigh], становится «xhigh», а не «low» (подмена «сверху» была бы
    // агрессивнее заявленного пользователем уровня).
    private static string[] EffortScale => ModelCellRules.EffortScale;

    // Подобрать effort, который CLI передаст в --effort, с учётом SupportedEfforts провайдера
    // модели. Точка подмены ОДНА — оба места (ClaudeSession, OneShotClaudeRunner) обязаны
    // звать её, дублировать логику нельзя.
    //
    // Пустой effort (null / "" / пробелы) — это не «не трогать», а «нет запроса»: для
    // провайдера с непустым SupportedEfforts возвращаем самый лёгкий поддерживаемый уровень,
    // иначе CLI подставит свой дефолт (напр. «high» у qwen3.8-27b через vLLM → 400).
    // Для родного Claude и провайдеров с пустым SupportedEfforts (glm/kimi/minimax) — null,
    // флаг --effort не ставится: пусть CLI берёт свой дефолт, как было до подмены.
    // Исключение — модель каталога с DefaultEffort: при пустом запросе берётся он
    // (MiniMax-M3.1-Flash на дефолтном high CLI тонет в рассуждениях).
    //
    // Непустой effort — обычная подмена: EffortMap приоритетнее SupportedEfforts (конфиг
    // доверенный), затем точное совпадение, иначе ближайший снизу по шкале.
    public string? EffortFor(string? model, string? effort)
    {
        var p = ResolveByModel(model);
        var supported = p?.SupportedEfforts
            .Where(s => !string.IsNullOrWhiteSpace(s))
            .ToList() ?? [];

        if (string.IsNullOrWhiteSpace(effort))
        {
            // Пустой effort: у модели каталога с DefaultEffort — он (дальше через ту же
            // подмену, что и выбор человека); иначе для провайдера с SupportedEfforts —
            // самый лёгкий уровень; иначе null (флаг не ставится).
            var modelDefault = p?.FindModel(model)?.DefaultEffort;
            if (string.IsNullOrWhiteSpace(modelDefault))
                return supported.Count > 0 ? PickLightestSupported(supported) : null;
            effort = modelDefault.Trim();
        }

        // Непустой effort: родной Claude (провайдер не нашёлся) — отдать как есть,
        // как и провайдер с пустым SupportedEfforts (fail-open для glm/kimi/minimax).
        if (p is null || supported.Count == 0) return effort;

        // Явная карта EffortMap приоритетнее SupportedEfforts: конфиг доверенный, и
        // «high → medium» декларативнее правила «ближайший снизу». Без проверки значения
        // карты на шкалу/SupportedEfforts: провайдер сам отвечает за корректность подмены
        // (иначе вернётся 400, и фолбэк сам разберётся).
        if (p.EffortMap is { Count: > 0 }
            && p.EffortMap.TryGetValue(effort, out var mapped)
            && !string.IsNullOrWhiteSpace(mapped))
            return mapped;

        // Точное совпадение (с учётом регистра) — не трогаем
        foreach (var s in supported)
            if (string.Equals(s, effort, StringComparison.OrdinalIgnoreCase))
                return effort;

        // Индекс запрошенного уровня в шкале; -1 — незнакомый CLI-уровень
        // (CLI может завести новый, и значение уйдёт в API сырым — вернётся 400).
        var requestedIdx = -1;
        for (var i = 0; i < EffortScale.Length; i++)
            if (string.Equals(EffortScale[i], effort, StringComparison.OrdinalIgnoreCase))
            { requestedIdx = i; break; }

        // Индексы поддерживаемых уровней в шкале. Усилия, которых в шкале нет
        // (провайдер прислал что-то левое) — игнорируем: они не помогут подменой.
        var supportedIdxs = supported
            .Select(s => Array.FindIndex(EffortScale,
                x => string.Equals(x, s, StringComparison.OrdinalIgnoreCase)))
            .Where(i => i >= 0)
            .ToList();

        // Незнакомый CLI-уровень: ближайший снизу — самый лёгкий из поддерживаемых,
        // чтобы не превысить то, на что провайдер рассчитан.
        if (requestedIdx < 0)
            return supportedIdxs.Count > 0 ? EffortScale[supportedIdxs.Min()] : supported[0];

        // Ближайший снизу: максимальный из supportedIdxs, не превышающий requestedIdx.
        // Если все поддерживаемые «тяжелее» запроса — тоже берём самый лёгкий
        // (а не возвращаем effort как есть: иначе он снова уедет в 400).
        var pick = supportedIdxs.Where(i => i <= requestedIdx).DefaultIfEmpty(-1).Max();
        if (pick < 0) return EffortScale[supportedIdxs.Min()];
        return EffortScale[pick];
    }

    // Самый лёгкий поддерживаемый уровень по шкале EffortScale: для ["low"] → "low",
    // для ["medium","xhigh"] → "medium". Значения вне шкалы (провайдер прислал что-то
    // левое) — игнорируем; если все вне шкалы, возвращаем первый элемент списка,
    // как и существующее правило про «незнакомый CLI-уровень» в EffortFor.
    private static string PickLightestSupported(IReadOnlyList<string> supported)
    {
        var bestIdx = -1;
        var best = supported[0];
        foreach (var s in supported)
        {
            for (var i = 0; i < EffortScale.Length; i++)
                if (string.Equals(EffortScale[i], s, StringComparison.OrdinalIgnoreCase)
                    && (bestIdx < 0 || i < bestIdx))
                {
                    bestIdx = i;
                    best = EffortScale[i];
                    break;
                }
        }
        return bestIdx < 0 ? supported[0] : best;
    }

    public static int ClaudeContextWindow(string? cliModel) =>
        !string.IsNullOrWhiteSpace(cliModel)
        && cliModel.Contains("[1m]", StringComparison.OrdinalIgnoreCase)
            ? ClaudeWindow1M : ClaudeWindowDefault;

    public static string ClaudeContextWindowValue(string? cliModel) =>
        ClaudeContextWindow(cliModel).ToString(CultureInfo.InvariantCulture);

    public LlmCapabilities CapabilitiesFor(string? model) =>
        ResolveByModel(model) is { } p
            ? CapabilitiesOf(p) with { SupportsImages = p.SupportsImagesFor(model) }
            : LlmCapabilitiesCatalog.Claude;

    // CLI-провайдер наследует весь функционал claude CLI; провайдеро-специфичны
    // только изображения (ограничение API), имя для UI и наличие балансового API.
    // Тройки тиров — из конфига (чипсы быстрого заполнения слотов на фронте).
    // SupportsMidTurnInput здесь не переопределяется: mid-turn input — возможность
    // CLI-транспорта, а не модели, поэтому через Claude CLI идут и сторонние провайдеры
    // (разрез 19ca5ac6 п. 1: «не заводить per-model таблицу»); они наследуют её от Claude.
    public static LlmCapabilities CapabilitiesOf(LlmProviderConfig p) => LlmCapabilitiesCatalog.Claude with
    {
        Provider = p.Key,
        DisplayName = string.IsNullOrWhiteSpace(p.DisplayName) ? p.Key : p.DisplayName,
        SupportsImages = p.SupportsImages,
        // ApiBaseUrl либо BalanceUrl: у alibabacloud ApiBaseUrl пуст (ход идёт через
        // AnthropicBaseUrl, а квота — на отдельном хосте консоли в BalanceUrl)
        HasBalance = !string.IsNullOrWhiteSpace(p.Balance)
            && (!string.IsNullOrWhiteSpace(p.ApiBaseUrl) || !string.IsNullOrWhiteSpace(p.BalanceUrl)),
        Configured = p.Enabled,
        // Признак локальности — из конфига: фронт по нему узнаёт, что провайдер
        // локальный, даже если его ключ фронту неизвестен.
        IsLocal = p.IsLocal,
        TierStrong = p.TierStrong,
        TierMedium = p.TierMedium,
        TierWeak = p.TierWeak,
        Accounts = p.EffectiveAccounts() is { Count: > 1 } accounts
            ? accounts.Select(a => new LlmAccountInfo(a.Key, a.Label)).ToList()
            : null,
    };

    // Переменные «провайдерского режима» — те, которыми мы САМИ рулим маршрутом CLI
    // (см. BuildCliEnv). Их надо вычищать из унаследованного окружения на КАЖДОМ запуске
    // claude, а не только под сторонним провайдером: если такая переменная задана глобально
    // на машине (мастер-рубильник «весь Claude Code на GLM», чужой эксперимент, забытый setx),
    // то ход «на Claude» унаследует чужой эндпоинт и уедет туда с токеном подписки — молча,
    // без единой ошибки в логах. Продукт обязан сам определять свой маршрут целиком.
    //
    // CLAUDE_CODE_OAUTH_TOKEN сюда НЕ входит осознанно: на нём держится вход по подписке,
    // его пробрасывают снаружи (Runner берёт из реестра, docker — per-exec фолбэком
    // в DockerProcessRunner.BuildTurnEnv из окружения бэкенда).
    public static readonly string[] ProviderEnvKeys =
    [
        "CLAUDE_CONFIG_DIR",
        "ANTHROPIC_BASE_URL",
        "ANTHROPIC_AUTH_TOKEN",
        "ANTHROPIC_API_KEY",              // перебивает подписку и включает pay-per-token
        "ANTHROPIC_MODEL",
        "ANTHROPIC_DEFAULT_OPUS_MODEL",
        "ANTHROPIC_DEFAULT_SONNET_MODEL",
        "ANTHROPIC_DEFAULT_HAIKU_MODEL",
        "ANTHROPIC_DEFAULT_FABLE_MODEL",
        "CLAUDE_CODE_SUBAGENT_MODEL",
        "CLAUDE_CODE_SUBAGENT_MODEL_FORCE", // форс модели сабагента на ВСЕХ (см. BuildCliEnv)
        "CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS", // потолок параллельных агентов Workflow
        "CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL", // модель субагентов Workflow
        "CLAUDE_CODE_AUTO_COMPACT_WINDOW", // окно автокомпакта задают вместе с моделью 1M
        "CLAUDE_CODE_MAX_CONTEXT_TOKENS",  // окно контекста модели, ставим сами (см. BuildCliEnv)
        "MAX_THINKING_TOKENS", // лимит токенов на блок thinking (см. BuildCliEnv)
        "ANTHROPIC_CUSTOM_HEADERS", // заголовки к запросам API, ставим сами (id сессии для прокси)
        "CLAUDE_CODE_GATEWAY_HINT_HEADERS", // подсказочные заголовки шлюзу (ADR-029), ставим на запусках через шлюз
        // Потолки внутренних повторов CLI (429/529): ставим сами на каждом запуске (RetryCeilings),
        // глобально заданное значение на машине вычищаем, чтобы маршрут/повторы определяли мы.
        EnvOverloadedRetryBaseDelayMs,
        EnvOverloadedRetryMaxDelayMs,
        EnvRetryWatchdogMaxWaitMs,
        EnvNonStreamingTimeoutRetries,
        EnvMaxRetries,
    ];

    // Что реально вычищаем на запуске. Аварийный выключатель Claude:InheritSystemEnv=true
    // возвращает прежнее поведение (наследовать системные переменные) без пересборки —
    // на случай машины, где ANTHROPIC_* заданы намеренно: свой шлюз к Anthropic или работа
    // по ANTHROPIC_API_KEY вместо подписки. По умолчанию выключено: маршрут определяем мы.
    public IReadOnlyList<string> EnvKeysToClear => _inheritSystemEnv ? [] : ProviderEnvKeys;
    private readonly bool _inheritSystemEnv;

    // Env процесса claude CLI для стороннего провайдера (per-turn: модель может меняться).
    // null → модель родная Claude, env не нужны.
    // sessionId — чей запуск: выданный аккаунт запоминается (LastAccountOf) для паузы фолбэка.
    public IReadOnlyDictionary<string, string>? BuildCliEnv(string? model, string? sessionId = null)
    {
        var p = ResolveByModel(model);
        if (p is null) return null;
        if (!p.Enabled)
            throw new ProviderNotConfiguredException(
                $"Провайдер «{p.DisplayName}» не настроен: задай LlmProviders:{p.Key}:ApiKey в appsettings.Local.json");
        // Аккаунт запуска: первый живой (основной, затем Accounts). Ключ API — его.
        var account = PickAccount(p);
        var apiKey = account?.ApiKey ?? p.ApiKey;
        if (account is not null) RememberAccount(sessionId, account.Key);

        var main = string.IsNullOrWhiteSpace(model) ? p.Models.FirstOrDefault()?.Id ?? "" : model!;
        var medium = string.IsNullOrWhiteSpace(p.MediumModel) ? main : p.MediumModel;
        var small = string.IsNullOrWhiteSpace(p.SmallModel) ? main : p.SmallModel;
        // Локальный провайдер без ApiKey: подставляем заглушку (см. LocalNoAuthToken).
        // CLI на пустой строке отбивает «Not logged in» — это и был блокер этапа 1.
        var authToken = string.IsNullOrWhiteSpace(apiKey) && p.IsLocal
            ? LocalNoAuthToken
            : apiKey;
        var env = new Dictionary<string, string>
        {
            // Изолированный профиль CLI: при живом OAuth-логине по подписке CLI предпочитает
            // сохранённый токен и игнорирует ANTHROPIC_AUTH_TOKEN → 401 у провайдера.
            // Отдельный CLAUDE_CONFIG_DIR не видит ~/.claude с OAuth (там же живут
            // транскрипты провайдера для --resume — консистентно, провайдер у сессии фиксирован)
            ["CLAUDE_CONFIG_DIR"] = ProfileDir(p.Key),
            ["ANTHROPIC_BASE_URL"] = p.AnthropicBaseUrl,
            ["ANTHROPIC_AUTH_TOKEN"] = authToken,
            ["ANTHROPIC_API_KEY"] = authToken,
            ["ANTHROPIC_MODEL"] = main,
            ["ANTHROPIC_DEFAULT_OPUS_MODEL"] = main,
            // sonnet-слот — средняя модель провайдера: без неё алиас sonnet (тир-пин
            // персоны-сабагента) схлопывался в модель сессии, и тир strong/medium не различался
            ["ANTHROPIC_DEFAULT_SONNET_MODEL"] = medium,
            ["ANTHROPIC_DEFAULT_HAIKU_MODEL"] = small,
            // fable — сильный тир наравне с opus: без маппинга алиас fable (пин персоны-сабагента)
            // ушёл бы на эндпоинт провайдера id модели Anthropic
            ["ANTHROPIC_DEFAULT_FABLE_MODEL"] = main,
            ["CLAUDE_CODE_SUBAGENT_MODEL"] = small,
            // Форс: булев флаг, значение "1" (CLI 2.1.299 разбирает переменную как bool:
            // истина только 1/true/yes/on — id модели молча выключает форс). Включённый форс
            // гонит ВСЕ сабагентов на CLAUDE_CODE_SUBAGENT_MODEL (= small), игнорируя model:
            // во frontmatter агента и per-spawn override; CLI при этом убирает параметр model
            // из схемы инструмента Agent. Без него пин чужой модели (opus/конкретный id)
            // уедет на эндпоинт провайдера и даст 401. У родного Claude (BuildCliEnv = null)
            // форс не нужен: пин haiku/sonnet агентом легален (реальные модели Anthropic).
            ["CLAUDE_CODE_SUBAGENT_MODEL_FORCE"] = "1",
        };
        // Потолок параллельных агентов Workflow: только локальным провайдерам (vLLM), где
        // N>3 prefill душит decode соседей (замер 23.09: три потока по 63k → 12 ток/с).
        // Облачные не трогаем — CLI решает сам. Значение из конфига провайдера, не хардкод.
        if (p.WorkflowMaxConcurrentAgents is int wmc && wmc is > 0 and <= 256)
            env["CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS"] = wmc.ToString(CultureInfo.InvariantCulture);
        if (!string.IsNullOrWhiteSpace(p.WorkflowSubagentModel))
            env["CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL"] = p.WorkflowSubagentModel;
        // Реальное окно контекста модели. Id сторонних моделей CLI не знает и тогда считает
        // окно равным 200k, запуская auto-compact на ~167k при реальном окне до 1M; сам он об
        // этом и предупреждает: «"kimi-k3" is not a model this version of Claude Code
        // recognizes, so auto-compact will keep this session within 200k tokens (the context
        // window it assumes). If the model accepts more, append [1m] to the model name for 1M,
        // or set CLAUDE_CODE_MAX_CONTEXT_TOKENS to its real window». Берём окно из каталога
        // провайдера — системно, вместо суффикса [1m] у каждой модели. Модели в каталоге нет
        // или окно не задано — ключ НЕ ставим (fail-open: пусть CLI решает сам, как раньше).
        // Завышать значение нельзя: тогда CLI не сожмёт контекст вовремя и ход упадёт с
        // ошибкой лимита вместо компакта — числа каталога проверяются живой пробой.
        var contextWindow = p.FindModel(main)?.ContextWindow ?? 0;
        // Локальный провайдер (vLLM/llama.cpp) — окно плавает по стенду (за сутки 71 680 →
        // 61 440 → 65 536 на одной и той же модели), и ручная правка конфига не поспевает.
        // LocalEndpointProbe уже ходит в /v1/models перед ходом и запоминает живое значение
        // в кэше — берём его оттуда синхронно через TryGetKnownContextWindow. Проба не
        // спрашивала / поле отсутствовало → fail-open на каталог (прежнее поведение). Облачных
        // провайдеров (p.IsLocal=false) ветка не касается — там окно из конфига остаётся.
        var liveWindowUsed = false;
        if (p.IsLocal && _localProbe is not null
            && _localProbe.TryGetKnownContextWindow(p.Key, out var liveWindow)
            && liveWindow > 0)
        {
            // Каталог МЕНЬШЕ живого — намеренный лимит записи, а не устаревшее число: один
            // стенд (Strata, 512K) обслуживает две записи каталога с разным окном —
            // 256K для исполнителей и 512K для оркестратора (22.10.2026). Берём меньшее:
            // живое по-прежнему режет завышенный каталог, а заниженный каталог остаётся лимитом.
            contextWindow = contextWindow > 0 ? Math.Min(contextWindow, liveWindow) : liveWindow;
            liveWindowUsed = true;
        }
        // vLLM сверяет prompt + max_tokens ≤ max_model_len ДО генерации, поэтому
        // объявляемое CLI окно = max_model_len − резерв под ответ − маржа;
        // иначе auto-compact не успевает и ход падает 400 вместо сжатия.
        var reserve = 0;
        if (p.ExtraEnv.TryGetValue("CLAUDE_CODE_MAX_OUTPUT_TOKENS", out var reserveStr)
            && int.TryParse(reserveStr, out var rv) && rv > 0)
            reserve = rv;
        var declared = (contextWindow > 0 && reserve > 0)
            ? Math.Max(0, contextWindow - reserve - WindowSafetyMargin)
            : contextWindow;

        // Фолбэк на каталог у ЛОКАЛЬНОГО провайдера — единственный путь, где окно можно
        // объявить завышенным: каталожное число статично, а стенд меняет режим (CTX=fast/
        // long/huge дают 65 536 / 98 304 / 245 760). Завышение не деградирует мягко — vLLM
        // сверяет prompt + max_tokens с max_model_len ДО генерации и отвечает мгновенным
        // HTTP 400, то есть ход падает вместо auto-compact. Путь редкий (пустой кэш пробы:
        // первый ход после старта либо таймаут 1.5 с при холодном стенде, а холодный старт
        // занимает минуты), потому и не виден в логах без этой строки — на её отсутствии
        // разбор «какое окно реально объявили» упирался в тупик.
        if (p.IsLocal && !liveWindowUsed && contextWindow > 0)
            Console.Error.WriteLine(
                $"[LlmProviders] {p.Key}: живое окно от пробы недоступно, объявляем "
                + $"declared={declared} (каталог={contextWindow}"
                + (reserve > 0
                    ? $", вычтен резерв={reserve}+маржа={WindowSafetyMargin}"
                    : "")
                + ") — если стенд поднят в другом режиме, ход упадёт "
                + "«Prompt is too long» вместо сжатия контекста");
        if (declared > 0)
            env["CLAUDE_CODE_MAX_CONTEXT_TOKENS"] = declared.ToString(CultureInfo.InvariantCulture);

        // Лимит токенов на блок thinking. Только локальным/медленным провайдерам сейчас
        // задаём явно (qwen3.8-27b на llama.cpp/vLLM без потолка уходит в минутные размышления);
        // остальные провайдеры (glm/kimi/minimax) оставляем дефолт CLI — null/0.
        if (p.MaxThinkingTokens is int mtt && mtt > 0)
            env["MAX_THINKING_TOKENS"] = mtt.ToString(CultureInfo.InvariantCulture);

        foreach (var (k, v) in p.ExtraEnv)
            env[k] = v;
        return env;
    }

    // Общие настройки пользователя, докладываемые в профиль провайдера (ТОЛЬКО белый
    // список: глобальная память, настройки, правила, скиллы, агенты, команды, workflow-скрипты,
    // плагины). Креденшалы (.credentials.json) НЕ копируем никогда — иначе изоляция теряет смысл
    // и OAuth-токен подписки утёк бы на сторонний эндпоинт.
    // settings.json в этом списке НЕТ намеренно: он не копируется файлом, а мержится
    // по ключам (MergeSettingsInto) — у профиля там свои значения, копия хостового их стирала
    private static readonly string[] SyncFiles = ["CLAUDE.md"];
    private static readonly string[] SyncDirs = ["rules", "skills", "agents", "commands", "workflows", "plugins"];

    // Троттлинг синка: не чаще раза в 5 минут на провайдера
    private static readonly TimeSpan SyncTtl = TimeSpan.FromMinutes(5);
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, DateTime> _lastSync = new();

    // ADR-015: режим зеркала (off по умолчанию). В этой задаче включаем не дальше dryRun.
    private readonly ProfileMirrorMode _mirrorMode;

    // Корзина синка профилей (ADR-015 §5.3). Все удаления в режиме on идут через неё.
    private readonly SyncTrashStore _trashStore;

    internal SyncTrashStore TrashStore => _trashStore;

    // Корень поставки claude-defaults (по ADR-015 §3 fail-safe). Дефолт — рядом с exe;
    // тесты подставляют свой, чтобы воспроизвести отсутствие поставки.
    private readonly string _defaultsRoot;

    // Для тестов и подписок: читают адрес профиля
    public string GetProfileDir(string key) => Path.Combine(_profilesDir, key);

    private string ProfileDir(string key)
    {
        var dir = Path.Combine(_profilesDir, key);
        try
        {
            Directory.CreateDirectory(dir);
            var last = _lastSync.GetOrAdd(key, DateTime.MinValue);
            if (DateTime.UtcNow - last >= SyncTtl && _lastSync.TryUpdate(key, DateTime.UtcNow, last))
                SyncUserProfile(dir);
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[LlmProviders] Не удалось подготовить профиль CLI {dir}: {ex.Message}");
        }
        return dir;
    }

    // Копирует общие настройки из ~/.claude в профиль провайдера (только новее по mtime —
    // дешёвый инкрементальный синк на каждый ход с троттлингом). Дополнительно ведёт
    // .sync-manifest.json (ADR-015 §3): для каждого доставленного файла заносится запись
    // {отн.путь, зона, источник, размер, mtime}. Только host-источник; defaults-файлы
    // (поставка) заносятся в SeedDefaultWorkflows.
    private void SyncUserProfile(string profileDir)
    {
        if (!Directory.Exists(_userProfileDir)) return;

        var manifest = ProfileSyncManifestStore.LoadOrEmpty(profileDir);
        var delivered = 0;

        foreach (var name in SyncFiles)
        {
            if (CopyAndRecord(
                    Path.Combine(_userProfileDir, name),
                    Path.Combine(profileDir, name),
                    profileDir, name, "host", manifest))
                delivered++;
        }

        MergeSettingsInto(
            Path.Combine(_userProfileDir, "settings.json"),
            Path.Combine(profileDir, "settings.json"));

        foreach (var sub in SyncDirs)
        {
            var srcDir = Path.Combine(_userProfileDir, sub);
            if (!Directory.Exists(srcDir)) continue;
            foreach (var src in Directory.EnumerateFiles(srcDir, "*", SearchOption.AllDirectories))
            {
                var rel = Path.GetRelativePath(_userProfileDir, src);
                // .git клонов marketplace в plugins/ — десятки тысяч объектов, CLI они не нужны
                if (rel.Split('\\', '/').Contains(".git")) continue;
                if (CopyAndRecord(src, Path.Combine(profileDir, rel), profileDir, sub, "host", manifest))
                    delivered++;
            }
        }

        var seededCount = SeedDefaultWorkflows(profileDir, manifest);
        EnsureInstalledPluginsEnabled(profileDir);
        EnsureClaudeAiSyncOff(profileDir);

        if (delivered > 0 || seededCount > 0)
            ProfileSyncManifestStore.Save(profileDir, manifest);

        Console.WriteLine($"[ProfileSync] {Path.GetFileName(profileDir)}: доставлено={delivered}, seed из поставки={seededCount}");
    }

    // Копирует src→dst, если источник новее, и при успехе заносит/обновляет запись в манифесте.
    // Возвращает true, если файл был доставлен (скопирован) в этом вызове.
    private static bool CopyAndRecord(string src, string dst, string profileDir, string zone, string source,
        ProfileSyncManifest manifest)
    {
        try
        {
            if (!File.Exists(src)) return false;
            if (File.Exists(dst) && File.GetLastWriteTimeUtc(src) <= File.GetLastWriteTimeUtc(dst)) return false;
            Directory.CreateDirectory(Path.GetDirectoryName(dst)!);
            File.Copy(src, dst, overwrite: true);
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[LlmProviders] Синк настройки {src} → {dst} не удался: {ex.Message}");
            return false;
        }

        try
        {
            var info = new FileInfo(dst);
            var rel = MakeManifestKey(profileDir, dst);
            manifest.Files[rel] = new ProfileSyncEntry
            {
                Zone = zone,
                Source = source,
                Size = info.Length,
                Mtime = info.LastWriteTimeUtc,
            };
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[ProfileSync] Запись манифеста для {dst} не удалась: {ex.Message}");
        }
        return true;
    }

    // Относительный путь от корня профиля через "/". Path.GetRelativePath на Linux
    // чувствителен к регистру — а у нас ключи без учёта регистра; через "/"
    // получаем кросс-платформенный канонический вид.
    private static string MakeManifestKey(string profileDir, string fullPath) =>
        Path.GetRelativePath(profileDir, fullPath).Replace('\\', '/');

    // Зоны mirror без поставки — источник всегда host (~/.claude).
    // Для них fail-safe не применяется.
    private static readonly string[] MirrorDirs = ["rules", "commands", "agents"];

    // Зеркальные зоны с двумя источниками: defaults + host. По ADR-015 §3 файл,
    // принадлежащий поставке (source="defaults"), не считается кандидатом на удаление
    // даже при отсутствии в host-источнике. Fail-safe: нет claude-defaults/{зона}
    // (дев-стенд из bin/Debug) → вся зона выключается на этом проходе, иначе мы бы
    // удалили default-файлы, которых seed не вернёт.
    // В этой задаче `skills` пропускается в расчёте выводов целиком (ADR-015 §9.1 — открытый
    // вопрос владельца каталога). `workflows` считается штатно.
    private static readonly string[] SeedMirrorDirs = ["skills", "workflows"];

    // ─── ADR-015 §5.4: триггер нормализации ────────────────────────────────────
    // Обход всех подпапок _profilesDir. На ходе профиля SyncUserProfile пишет только
    // то, что доставил сейчас; openrouter без обхода _profilesDir не вылечится никогда.
    // Что делает:
    //   1. Усыновление — если манифеста нет, текущий состав mirror-зон заносится
    //      в манифест (ADR-015 §5.1). Один проход на профиль, дальше — инкрементально.
    //   2. Mirror-расчёт — для каждого пути из манифеста проверяет три условия §3:
    //      (1) путь в манифесте; (2) в источнике больше нет; (3) в профиле не изменился
    //      (size+mtime == манифесту). Только в dryRun/on; в режиме off — только
    //      усыновление и выход.
    //   3. В dryRun — без записи (только отчёт). В on — реальное удаление по манифесту.
    public List<ProfileMirrorReport> NormalizeAll()
    {
        var reports = new List<ProfileMirrorReport>();
        if (!Directory.Exists(_profilesDir))
        {
            Console.WriteLine($"[ProfileSync] Нет каталога профилей {_profilesDir}");
            return reports;
        }

        // Уборка корзины — один раз за проход, а не на каждом профиле: ретенция общая.
        var purged = _trashStore.PurgeOld(DateTime.UtcNow - SyncTrashStore.Retention);
        if (purged > 0)
            Console.WriteLine($"[ProfileSync] Корзина {_trashStore.RootPath}: убрано {purged} устаревших проходов (>{SyncTrashStore.Retention.TotalDays:F0}д)");

        foreach (var profileDir in Directory.GetDirectories(_profilesDir))
        {
            try { reports.Add(NormalizeOneProfile(profileDir)); }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"[ProfileSync] Нормализация {profileDir} не удалась: {ex.Message}");
            }
        }
        return reports;
    }

    private ProfileMirrorReport NormalizeOneProfile(string profileDir)
    {
        var name = Path.GetFileName(profileDir);
        var report = new ProfileMirrorReport { Profile = name };
        var manifest = ProfileSyncManifestStore.LoadOrEmpty(profileDir);

        // 1. Усыновление: пустой манифест — заносим текущий состав mirror-зон профиля.
        var adopted = false;
        if (manifest.Files.Count == 0)
        {
            AdoptProfileFiles(profileDir, manifest);
            ProfileSyncManifestStore.Save(profileDir, manifest);
            adopted = true;
        }

        if (_mirrorMode == ProfileMirrorMode.Off)
        {
            // В режиме off — только усыновление, без зеркального расчёта.
            if (adopted)
                Console.WriteLine($"[ProfileSync] {name}: усыновление {manifest.Files.Count} файлов (mirror=off, расчёт пропущен)");
            return report;
        }

        // 2. Зеркальный расчёт.
        var manifestSizeBefore = manifest.Files.Count;
        CalculateMirrorDivergence(profileDir, manifest, report);

        // В dryRun ничего реально не меняется; в on — удалённые файлы вычищаются из манифеста.
        var dirty = _mirrorMode == ProfileMirrorMode.On
                    || manifest.Files.Count != manifestSizeBefore;
        if (dirty) ProfileSyncManifestStore.Save(profileDir, manifest);

        PrintSummary(name, report, adopted);
        return report;
    }

    // Усыновление: обходим mirror-зоны профиля и заносим все существующие файлы
    // в манифест как «принесённые синком». Source: «defaults» если файл лежит в
    // claude-defaults/{зона}/{тот же путь}, иначе «host». plugins/ и прочие
    // hands-off зоны не трогаем — там территория CLI.
    private void AdoptProfileFiles(string profileDir, ProfileSyncManifest manifest)
    {
        var zones = new (string zone, bool isFile)[]
        {
            ("CLAUDE.md", true),
            ("rules", false),
            ("commands", false),
            ("agents", false),
            ("skills", false),
            ("workflows", false),
        };

        // Снимок путей, принадлежащих поставке, для разметки source=defaults.
        var defaultsKeys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var z in zones)
        {
            if (z.isFile) continue;
            var dDir = Path.Combine(_defaultsRoot, z.zone);
            if (!Directory.Exists(dDir)) continue;
            foreach (var f in Directory.EnumerateFiles(dDir, "*", SearchOption.AllDirectories))
            {
                var rel = MakeManifestKey(dDir, f);
                defaultsKeys.Add(z.zone + "/" + rel);
            }
        }

        foreach (var (zone, isFile) in zones)
        {
            var profilePath = Path.Combine(profileDir, zone);
            if (isFile)
            {
                if (!File.Exists(profilePath)) continue;
                AddAdoptedEntry(profileDir, manifest, zone, profilePath, "host");
            }
            else
            {
                if (!Directory.Exists(profilePath)) continue;
                foreach (var f in Directory.EnumerateFiles(profilePath, "*", SearchOption.AllDirectories))
                {
                    if (f.Split('\\', '/').Contains(".git")) continue;
                    var rel = MakeManifestKey(profileDir, f);
                    var source = defaultsKeys.Contains(rel) ? "defaults" : "host";
                    AddAdoptedEntry(profileDir, manifest, zone, f, source);
                }
            }
        }
    }

    private static void AddAdoptedEntry(string profileDir, ProfileSyncManifest manifest, string zone,
        string fullPath, string source)
    {
        try
        {
            var info = new FileInfo(fullPath);
            var rel = MakeManifestKey(profileDir, fullPath);
            manifest.Files[rel] = new ProfileSyncEntry
            {
                Zone = zone,
                Source = source,
                Size = info.Length,
                Mtime = info.LastWriteTimeUtc,
            };
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[ProfileSync] Усыновление {fullPath} не удалось: {ex.Message}");
        }
    }

    // Зеркальный расчёт. В dryRun — без записи; в on — реальное удаление.
    private void CalculateMirrorDivergence(string profileDir, ProfileSyncManifest manifest,
        ProfileMirrorReport report)
    {
        var skippedDueToFailsafe = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var seedZone in SeedMirrorDirs)
        {
            var dDir = Path.Combine(_defaultsRoot, seedZone);
            if (!Directory.Exists(dDir))
                skippedDueToFailsafe.Add(seedZone);
        }

        var toDelete = new List<string>();
        var toPruneFromManifest = new List<string>();

        foreach (var (rel, entry) in manifest.Files.ToArray())
        {
            // Skills пропускаем в этой задаче — ADR-015 §9.1 владелец открыт.
            if (entry.Zone == "skills") continue;

            // Только mirror-зоны (CLAUDE.md, rules, commands, agents, workflows).
            // plugins/projects/sessions/settings.json — hands-off, в манифесте их нет.
            var isMirror = entry.Zone == "CLAUDE.md"
                          || MirrorDirs.Contains(entry.Zone)
                          || entry.Zone == "workflows";
            if (!isMirror) continue;

            // defaults-файлы принадлежат поставке — никогда не удалять (ADR-015 §3).
            if (entry.Source == "defaults") continue;

            // Fail-safe: для seed-mirror-зон без claude-defaults/{зона} — пропустить.
            if (SeedMirrorDirs.Contains(entry.Zone) && skippedDueToFailsafe.Contains(entry.Zone))
            {
                if (!report.SkippedZones.Contains(entry.Zone))
                    report.SkippedZones.Add(entry.Zone);
                continue;
            }

            // (2) В источнике больше нет?
            var srcPath = Path.Combine(_userProfileDir, rel);
            if (File.Exists(srcPath)) continue;

            // Файла в источнике нет. Проверяем профиль и условие (3).
            var dstPath = Path.Combine(profileDir, rel);
            if (!File.Exists(dstPath))
            {
                // В профиле тоже нет — по факту уже удалён. вычищаем запись из манифеста,
                // чтобы следующий проход не считал его divergent.
                toPruneFromManifest.Add(rel);
                continue;
            }

            var info = new FileInfo(dstPath);
            if (info.Length != entry.Size || info.LastWriteTimeUtc != entry.Mtime)
            {
                // (3) нарушено — ручная правка в профиле. Не удалять, в WARN.
                report.Divergent.Add(rel);
                continue;
            }

            // Все три условия: путь в манифесте; в источнике нет; профиль не менялся.
            toDelete.Add(rel);
        }

        // В режиме on — реальное удаление; в dryRun — только список «удалил бы».
        if (_mirrorMode == ProfileMirrorMode.On)
        {
            var stamp = DateTime.UtcNow;
            var profileName = Path.GetFileName(profileDir);
            foreach (var rel in toDelete)
            {
                var dstPath = Path.Combine(profileDir, rel);
                // Сначала переносим в корзину; если перенос не удался — НЕ удаляем
                // из профиля и НЕ убираем из манифеста (следующий проход попробует снова).
                if (!_trashStore.Move(profileName, profileDir, rel, stamp))
                    continue;
                try
                {
                    File.Delete(dstPath);
                }
                catch (Exception ex)
                {
                    // Копия в корзине уже есть, из профиля убрать не смогли — оставляем
                    // оба места, в манифесте НЕ убираем: следующий проход повторит попытку.
                    Console.Error.WriteLine($"[ProfileSync] Удаление {dstPath} после переноса в корзину не удалось: {ex.Message}");
                    continue;
                }
                toPruneFromManifest.Add(rel);
                report.Trashed.Add(rel);
            }
        }
        report.WouldDelete.AddRange(toDelete);

        // Чистим манифест от записей, чьих файлов уже нет (удалили в on, или были удалены снаружи).
        foreach (var rel in toPruneFromManifest)
            manifest.Files.Remove(rel);
    }

    private void PrintSummary(string profile, ProfileMirrorReport report, bool adopted)
    {
        var tag = adopted ? "усыновлён " : "";
        // В on-сводке виден и счётчик «унесено в корзину» — без него пришлось бы
        // сверять WouldDelete с реальным удалением через лог.
        Console.WriteLine(
            $"[ProfileSync] {profile} {tag}: wouldDelete={report.WouldDelete.Count} " +
            $"trashed={report.Trashed.Count} divergent={report.Divergent.Count} " +
            $"skippedZones=[{string.Join(",", report.SkippedZones)}]");
    }

    // Встроенные механики «Обсудить с командой» (панель экспертов, командный спринт,
    // ревью-консилиум, красная команда) кладутся в профиль ИЗ ПОСТАВКИ приложения, поверх
    // всего, что приехало синком с хоста. Хостовый ~/.claude/workflows живёт вне репозитория:
    // однажды туда попали копии, перекодированные мимо UTF-8, синк разнёс их по всем профилям,
    // и запуск механики падал ещё до первого агента — в перекодированном тексте появляются
    // управляющие символы C1, а CLI отбивает такой скрипт («script contains control characters»).
    // Источник истины — claude-defaults; перезаписываются только одноимённые файлы,
    // личные workflow-скрипты владельца (другие имена) остаются нетронутыми.
    //
    // Если передан манифест, заносим defaults-файлы в него с source="defaults" — иначе
    // mirror-расчёт (ADR-015 §3) мог бы счесть их «удалил бы»: они же не в ~/.claude.
    private int SeedDefaultWorkflows(string profileDir, ProfileSyncManifest? manifest)
    {
        try
        {
            return SeedWorkflowFiles(_defaultsRoot, Path.Combine(profileDir, "workflows"), manifest);
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[LlmProviders] Сидинг встроенных механик в {profileDir} не удался: {ex.Message}");
            return 0;
        }
    }

    // Поставка поставляемых workflow (*.js) в целевой каталог: профиль провайдера
    // (SeedDefaultWorkflows) или хостовый ~/.claude (SeedHostClaudeDir). Перезаписываются
    // только одноимённые файлы поставки; прочие файлы целевого каталога не трогаются.
    // CR снимается: CRLF-копии и перекодированные мимо UTF-8 заставляют CLI отбивать скрипт
    // («script contains control characters») — текст читается, \r вырезается, пишется чистый
    // LF без BOM. Если передан манифест, записи заносятся с source="defaults" (ADR-015 §3).
    // Ошибка отдельного файла логируется и пропускается — остальные доезжают.
    private static int SeedWorkflowFiles(string defaultsRoot, string targetDir, ProfileSyncManifest? manifest)
    {
        var src = Path.Combine(defaultsRoot, "workflows");
        if (!Directory.Exists(src)) return 0;

        Directory.CreateDirectory(targetDir);
        var count = 0;
        foreach (var file in Directory.GetFiles(src, "*.js"))
        {
            var name = Path.GetFileName(file);
            var dst = Path.Combine(targetDir, name);
            try
            {
                File.WriteAllText(dst, File.ReadAllText(file).Replace("\r", ""));
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"[SeedWorkflows] Доставка {name} → {dst} не удалась: {ex.Message}");
                continue;
            }
            count++;
            if (manifest != null)
            {
                try
                {
                    var info = new FileInfo(dst);
                    manifest.Files["workflows/" + name] = new ProfileSyncEntry
                    {
                        Zone = "workflows",
                        Source = "defaults",
                        Size = info.Length,
                        Mtime = info.LastWriteTimeUtc,
                    };
                }
                catch (Exception ex)
                {
                    Console.Error.WriteLine($"[ProfileSync] Запись defaults в манифест {dst} не удалась: {ex.Message}");
                }
            }
        }
        return count;
    }

    // Хостовый сид при старте сервера (Linux-выкатка, systemd ccs.service): поставляемые
    // механики (claude-defaults/workflows) и enabledPlugins установленных плагинов кладутся
    // в хостовый ~/.claude. Docker-entrypoint сеял том сам, а на Linux-хосте сидера не было —
    // 4 механики пропали из меню и промпт-блока (SkillsService читает ~/.claude/workflows).
    // Идемпотентен: перезаписывает только одноимённые файлы поставки, личные workflow-скрипты
    // владельца (другие имена), прочие ключи settings.json и явный false в enabledPlugins
    // (см. EnsureInstalledPluginsEnabled) не трогает. Каталог берётся из настройки
    // ClaudeUserProfileDir (той же, что у профилей провайдеров) — HOME не хардкодим.
    // Best-effort: ошибки логируются, старт не роняют.
    public void SeedHostClaudeDir()
    {
        try
        {
            var seeded = SeedWorkflowFiles(_defaultsRoot, Path.Combine(_userProfileDir, "workflows"), manifest: null);
            EnsureInstalledPluginsEnabled(_userProfileDir);
            Console.WriteLine($"[HostSeed] ~/.claude: доставлено workflow={seeded}");
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[HostSeed] Сидинг хостового ~/.claude не удался: {ex.Message}");
        }
    }

    // Плагины CLI, установленные владельцем, включаются профилю самим сервером. Раньше
    // enabledPlugins попадал в профиль только копией из хостового settings.json — стоило тому
    // обеднеть (а CLI переписывает его целиком, например при смене модели), и во всех профилях
    // плагины оказывались выключены при живой установке: половина механик («Автопилот»,
    // «Консенсус-план», «Интервью», «QA-цикл», «Трассировка», «Анализ кода») зовёт скиллы
    // oh-my-claudecode и отвечала «Unknown command», хотя карточка механики была активна.
    // Ставим true только отсутствующим ключам — осознанное выключение плагина переживает синк.
    // Файл может принадлежать владельцу хоста: нечитаемый settings.json не перезаписываем
    // (лог + выход), запись атомарна и с бэкапом .bak (ревью 532a0c2b).
    private static void EnsureInstalledPluginsEnabled(string profileDir)
    {
        try
        {
            var manifest = Path.Combine(profileDir, "plugins", "installed_plugins.json");
            if (!File.Exists(manifest)) return;
            if (JsonNode.Parse(File.ReadAllText(manifest)) is not JsonObject root ||
                root["plugins"] is not JsonObject installed || installed.Count == 0) return;

            var settingsPath = Path.Combine(profileDir, "settings.json");
            // settings.json может принадлежать владельцу: для хоста это файл пользователя
            // нативного Claude. Нечитаемое содержимое (висячая запятая, комментарий, гонка
            // с записью CLI) — НЕ трогаем файл, только логируем: перезапись подменила бы
            // его объектом только с enabledPlugins и молча стёрла бы все прочие ключи
            // владельца (model, permissions, theme, autoMode, env) (ревью 532a0c2b, п. 1).
            JsonObject settings;
            if (File.Exists(settingsPath))
            {
                JsonObject? parsed;
                try
                {
                    parsed = JsonNode.Parse(File.ReadAllText(settingsPath)) as JsonObject;
                }
                catch (JsonException ex)
                {
                    Console.Error.WriteLine(
                        $"[LlmProviders] settings.json профиля {profileDir} нечитаем ({ex.Message}) — плагины не включаем, файл оставлен как есть");
                    return;
                }
                if (parsed is null)
                {
                    Console.Error.WriteLine(
                        $"[LlmProviders] settings.json профиля {profileDir} — не JSON-объект, плагины не включаем, файл оставлен как есть");
                    return;
                }
                settings = parsed;
            }
            else
            {
                settings = [];
            }

            if (settings["enabledPlugins"] is not JsonObject enabled)
            {
                enabled = [];
                settings["enabledPlugins"] = enabled;
            }

            var changed = false;
            foreach (var plugin in installed)
            {
                if (enabled.ContainsKey(plugin.Key)) continue;
                enabled[plugin.Key] = true;
                changed = true;
            }
            if (!changed) return;

            WriteSettingsAtomically(settingsPath, settings.ToJsonString(SettingsJsonOptions));
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[LlmProviders] Включение плагинов в профиле {profileDir} не удалось: {ex.Message}");
        }
    }

    // Запись settings.json атомарная и с бэкапом (ревью 532a0c2b, п. 2):
    // File.WriteAllText усекает файл на месте, и падение процесса посреди записи
    // оставляет файл владельца обрезанным. Поэтому сначала оригинал сохраняется
    // в settings.json.bak (только ПЕРЕД ПЕРВОЙ перезаписью — последующие .bak
    // не затирают), затем содержимое пишется в временный файл рядом, и File.Move
    // подменяет целевой файл: rename атомарен в пределах одной файловой системы.
    //
    // Если settings.json — симлинк, rename ПОВЕРХ пути заменил бы сам симлинк
    // обычным файлом и ссылка бы пропала (ревью a3ba63f7, п. 1): цель ссылки
    // резолвится через ResolveLinkTarget(returnFinalTarget: true), и временный
    // файл с rename делаются РЯДОМ с реальным файлом — ссылка остаётся ссылкой,
    // запись атомарна в пределах каталога цели. Обычный файл пишется как прежде;
    // если файла ещё нет (свежий профиль), резолвить нечего — пишем прямо по path.
    private static void WriteSettingsAtomically(string path, string content)
    {
        var backupPath = path + ".bak";
        if (!File.Exists(backupPath) && File.Exists(path))
            File.Copy(path, backupPath);

        // На свежем профиле settings.json ещё нет, а ResolveLinkTarget на несуществующем
        // пути бросает FileNotFoundException — файл не создавался бы вовсе (ревью 3587a308, п. 1).
        // Без файла резолвить нечего: пишем прямо по path.
        var targetPath = File.Exists(path)
            ? File.ResolveLinkTarget(path, returnFinalTarget: true)?.FullName ?? path
            : path;
        var tempPath = targetPath + ".tmp";
        File.WriteAllText(tempPath, content);
        File.Move(tempPath, targetPath, overwrite: true);
    }

    private static readonly JsonSerializerOptions SettingsJsonOptions = new() { WriteIndented = true };

    // Выключить синк скиллов/плагинов аккаунта claude.ai (CLI ≥ 2.1.2xx тянет их в каждую
    // сессию с подписочным логином: docx/pptx/canvas-design и др. входят в системный блок
    // каждого хода и съедают контекст). Для container-владельцев --settings не передаётся
    // (HooksOffArgs), поэтому единственный канал — settings.json профиля CLI, который CLI
    // читает как CLAUDE_CONFIG_DIR. Ключи ставим false всегда; MergeSettingsInto выше мог
    // принести хостовое значение, поэтому эта запись идёт ПОСЛЕ него и побеждает.
    private static void EnsureClaudeAiSyncOff(string profileDir)
    {
        try
        {
            var settingsPath = Path.Combine(profileDir, "settings.json");
            JsonObject? settings = null;
            if (File.Exists(settingsPath))
                try { settings = JsonNode.Parse(File.ReadAllText(settingsPath)) as JsonObject; }
                catch (JsonException) { }
            settings ??= [];

            var changed = false;
            foreach (var key in new[] { "syncClaudeAiSkills", "syncClaudeAiPlugins" })
            {
                if (settings[key] is JsonValue v && v.GetValueKind() == JsonValueKind.False) continue;
                settings[key] = false;
                changed = true;
            }
            if (!changed) return;

            File.WriteAllText(settingsPath, settings.ToJsonString(SettingsJsonOptions));
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[LlmProviders] Выключение синка claude.ai в профиле {profileDir} не удалось: {ex.Message}");
        }
    }

    // Синк settings.json — НЕ копия файла, а мерж по ключам. Профильный settings.json
    // не копия хостового: в нём живут собственные значения профиля — env маршрута
    // провайдера, permissions.allow, enabledPlugins. File.Copy поверх стирал их молча
    // (отвал ANTHROPIC_BASE_URL = ход провайдера уходит на родной эндпоинт или падает).
    //
    // ПРАВИЛО КОНФЛИКТА (ключ есть и в хостовом, и в профильном файле):
    //   • ветка env — сильнее ПРОФИЛЬНОЕ значение: оно задаёт маршрут CLI, а хостовое
    //     там заведомо неверно (оно про подписку, а профиль — про сторонний эндпоинт);
    //   • все остальные ключи — сильнее ХОСТОВОЕ: это общая настройка пользователя,
    //     профиль обязан её подхватывать.
    // Вложенные объекты сливаются рекурсивно (поэтому профильный permissions.allow
    // переживает хостовый permissions.deny), массивы и скаляры заменяются целиком.
    // Ключи, которых нет в источнике, в профиле сохраняются всегда.
    private static void MergeSettingsInto(string src, string dst)
    {
        try
        {
            if (!File.Exists(src)) return;
            if (File.Exists(dst) && File.GetLastWriteTimeUtc(src) <= File.GetLastWriteTimeUtc(dst)) return;

            if (JsonNode.Parse(File.ReadAllText(src)) is not JsonObject host) return;

            JsonObject? profile = null;
            if (File.Exists(dst))
            {
                // Битый профильный файл — не повод потерять синк: перезаписываем хостовым
                try { profile = JsonNode.Parse(File.ReadAllText(dst)) as JsonObject; }
                catch (JsonException) { }
            }

            var merged = profile is null ? (JsonObject)host.DeepClone() : MergeSettings(profile, host);
            Directory.CreateDirectory(Path.GetDirectoryName(dst)!);
            File.WriteAllText(dst, merged.ToJsonString(SettingsJsonOptions));
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[LlmProviders] Мерж settings.json {src} → {dst} не удался: {ex.Message}");
        }
    }

    private static JsonObject MergeSettings(JsonObject profile, JsonObject host)
    {
        var result = MergeObjects(profile, host, profileWins: false);
        // env — единственная ветка, где профильное значение сильнее хостового
        if (profile["env"] is JsonObject profileEnv && host["env"] is JsonObject hostEnv)
            result["env"] = MergeObjects(profileEnv, hostEnv, profileWins: true);
        return result;
    }

    // Накладывает host на profile: объекты рекурсивно, прочее — целиком.
    // profileWins=true — при конфликте остаётся профильное значение (ветка env).
    private static JsonObject MergeObjects(JsonObject profile, JsonObject host, bool profileWins)
    {
        var result = (JsonObject)profile.DeepClone();
        foreach (var (key, hostValue) in host)
        {
            if (!result.TryGetPropertyValue(key, out var profileValue) || profileValue is null)
            {
                result[key] = hostValue?.DeepClone();
                continue;
            }
            if (profileValue is JsonObject po && hostValue is JsonObject ho)
                result[key] = MergeObjects(po, ho, profileWins);
            else if (!profileWins)
                result[key] = hostValue?.DeepClone();
        }
        return result;
    }

    // Построить env для дополнительной OAuth-подписки Claude (см. ClaudeSubscriptionPool).
    // Изолированный CLAUDE_CONFIG_DIR + .credentials.json из OAuthToken, БЕЗ ANTHROPIC_AUTH_TOKEN
    // и ANTHROPIC_BASE_URL — процесс использует родной эндпоинт Anthropic.
    // Если у подписки есть ApiKey — используем ANTHROPIC_AUTH_TOKEN (как CLI-провайдеры,
    // но без ANTHROPIC_BASE_URL, т.к. эндпоинт родной).
    // null → подписка не найдена или неактивна.
    public IReadOnlyDictionary<string, string>? BuildOAuthCliEnv(
        string subKey, string oauthToken, string? apiKey = null, string? model = null)
    {
        var env = new Dictionary<string, string>();
        var profileDir = ProfileDir("sub-" + subKey);
        env["CLAUDE_CONFIG_DIR"] = profileDir;

        if (!string.IsNullOrWhiteSpace(apiKey))
        {
            // API-ключ: ставим ANTHROPIC_AUTH_TOKEN, как для CLI-провайдеров
            env["ANTHROPIC_AUTH_TOKEN"] = apiKey;
            env["ANTHROPIC_API_KEY"] = apiKey;
        }
        else if (!string.IsNullOrWhiteSpace(oauthToken))
        {
            // Токен от claude setup-token: передаём через CLAUDE_CODE_OAUTH_TOKEN (env),
            // изолированный профиль не видит родительский OAuth-токен основного аккаунта
            env["CLAUDE_CODE_OAUTH_TOKEN"] = oauthToken;
        }
        else
        {
            return null; // нечего ставить — неактивна
        }

        // Модель-дефолты (как для CLI-провайдеров, но без ANTHROPIC_BASE_URL).
        // Семейства Claude (opus/fable/sonnet/haiku — в любой форме, с окном и без) сюда НЕ
        // идут никогда: CLI резолвит алиас лишь во флаге --model — из ANTHROPIC_MODEL алиас
        // уходит в API сырым id и валит ход «There's an issue with the selected model»
        // (воспроизведено на проде с opus[1m] и с fable). default — тоже не id.
        // Прочие id (claude-mythos-*, сторонние glm-5.2[1m]) — env им нужен, суффикс CLI
        // разбирает сам. Модель задаёт --model, который ClaudeSession передаёт всегда.
        if (!string.IsNullOrWhiteSpace(model)
            && ClaudeModelFamily.Resolve(model) is null
            && !model.Trim().Equals(DefaultClaudeModel, StringComparison.OrdinalIgnoreCase))
        {
            env["ANTHROPIC_MODEL"] = model;
            env["ANTHROPIC_DEFAULT_OPUS_MODEL"] = model;
            env["ANTHROPIC_DEFAULT_SONNET_MODEL"] = model;
        }

        return env;
    }

    // Голый алиас семейства Claude (opus/fable/sonnet/haiku, регистронезависимо) — не полный id
    internal static bool IsClaudeTierAlias(string model) => ClaudeModelFamily.FromAlias(model) is not null;

    // Модель РОДНОГО Claude (подписка), а не неизвестный id. Нужна там, где null от
    // ResolveByModel надо прочитать однозначно: он означает и «родной Claude», и «такой
    // модели нет ни у одного провайдера» — а последствия у этих двух случаев разные
    // (переезд на подписку против честного отказа). Форма id: пусто (решает CLI), default,
    // семейство из ClaudeModelFamily (в т.ч. с суффиксом окна) и полный id Anthropic claude-*.
    //
    // Корректность держится на ПОРЯДКЕ вызовов — ResolveByModel зовётся ПЕРЕД этим
    // предикатом (SessionManager.MigrateProviderAsync). Сторонний провайдер, объявивший
    // модель с id claude-* или перехвативший алиас, резолвится в себя, и до предиката
    // управление не доходит; переставленные местами проверки дадут ложноположительные.
    public static bool IsNativeClaudeModel(string? model)
    {
        if (string.IsNullOrWhiteSpace(model)) return true;
        var m = model.Trim();
        return m.Equals(DefaultClaudeModel, StringComparison.OrdinalIgnoreCase)
            || ClaudeModelFamily.Resolve(m) is not null
            || m.StartsWith("claude-", StringComparison.OrdinalIgnoreCase);
    }

    // Стоимость хода по ценам конфига модели. CLI на чужом эндпоинте считает
    // total_cost_usd по ценам Anthropic — доверять ему нельзя, пересчитываем сами.
    // null — модель родная Claude или цены не заданы (стоимость не показываем).
    public double? ComputeCost(string? model, UsageInfo? usage)
    {
        if (usage is null) return null;
        var m = ResolveByModel(model)?.FindModel(model);
        if (m is null || (m.PriceInMissPer1M == 0 && m.PriceOutPer1M == 0)) return null;
        // cache_creation тарифицируется как обычный (miss) вход
        return (usage.InputTokens * m.PriceInMissPer1M
                + usage.CacheCreationTokens * m.PriceInMissPer1M
                + usage.CacheReadTokens * m.PriceInHitPer1M
                + usage.OutputTokens * m.PriceOutPer1M) / 1_000_000;
    }
}
