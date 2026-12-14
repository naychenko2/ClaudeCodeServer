namespace ClaudeHomeServer.Services.Execution;

// Границы офлайн-стенда сменных харнессов (фича c4946503, шаг H2A).
//
// Зачем отдельный тип: пилоты Qwen Code и OpenCode запускаются только на стенде, где
// каждая из пяти границ проверена ДО запуска процесса. Проверка не «на глаз по названию
// стенда», а по данным, которые передаёт вызывающий:
//   • загрузка конфигурации — среда Testing и DataPath внутри корня стенда;
//   • окружение процесса — обязательные ключи в ProcessSpec.ClearEnv;
//   • маунты — только внутри корня стенда (ни одного боевого каталога);
//   • исходящая сеть — запрещена;
//   • резервный маршрут — облачный фолбэк не настроен.
// Отказ хотя бы одной границы закрывает запуск: см. StandLaunch.
//
// Здесь только BCL: тип лежит в Core (ноль PackageReference), поэтому конфигурацию и
// окружение читает вызывающий, а сюда приносит значения. Образец порядка «Testing до
// загрузки настроек» — TestEnvironmentBootstrap.cs в ClaudeHomeServer.Tests.
public enum StandBoundaryArea
{
    Configuration,
    Environment,
    Mounts,
    Network,
    Fallback,
}

// Наблюдение сети стенда (c4): учитываются ОТДЕЛЬНО основной и дочерний процессы,
// DNS/TCP/UDP и попытка против фактического соединения. Контрольное событие (известный
// тестовый запрос к локальной заглушке) доказывает, что наблюдение вообще видит трафик:
// не увидели контроль — допуск закрыт, даже если реальных соединений не было.
public enum StandProcessRole
{
    Main,
    Child,
}

public enum StandTrafficProtocol
{
    Dns,
    Tcp,
    Udp,
}

public enum StandTrafficOutcome
{
    Attempt,
    Established,
}

public sealed record StandTrafficEvent(
    string ControlId,
    StandProcessRole Process,
    StandTrafficProtocol Protocol,
    StandTrafficOutcome Outcome,
    string Target);

public sealed record StandNetworkObservation
{
    public required string ControlId { get; init; }
    public IReadOnlyList<StandTrafficEvent> Events { get; init; } = [];
    public IReadOnlyList<StandProcessRole> RequiredProcesses { get; init; } =
        [StandProcessRole.Main, StandProcessRole.Child];
    public IReadOnlyList<StandTrafficProtocol> RequiredProtocols { get; init; } =
        [StandTrafficProtocol.Dns, StandTrafficProtocol.Tcp, StandTrafficProtocol.Udp];
    // Разрешены только локальные заглушки шлюза/MCP и контролируемый DNS.
    public IReadOnlyList<string> AllowedTargets { get; init; } = ["127.0.0.1", "::1", "localhost"];
}

// Маршрут модели живого стенда (H6E): единственный upstream — локальная модель стенда
// 127.0.0.1:18022, и ход движка идёт к ней ТОЛЬКО через шлюз /gw (движок не знает адреса
// провайдера). Маршрут проверяется до запуска: адрес вне 127.0.0.1:18022, обход шлюза или
// отсутствие приватного профиля (CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1) закрывают стенд.
// null в StandBoundaryInput.ModelRoute — стенд без живого маршрута (H2A/офлайн): проверка
// маршрута не применяется, чтобы офлайн-стенд не требовал живого адреса.
public sealed record StandModelRoute
{
    public const string RequiredUpstream = "http://127.0.0.1:18022";
    public const string NonessentialTrafficKey = "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC";
    // Корень шлюза хода: допустимы ровно он и его подпути (/gw/…) — см. StandBoundary.IsGatewayPath.
    public const string GatewayRoot = "/gw";

    // Upstream шлюза: адрес локальной модели стенда.
    public required string UpstreamBaseUrl { get; init; }
    // Ход движка идёт через /gw (движку не отдают адрес провайдера напрямую).
    public bool ViaGateway { get; init; }
    public string GatewayPath { get; init; } = "/gw";
    // Окружение провайдера хода: приватный профиль Claude Code обязателен.
    public IReadOnlyDictionary<string, string> ProviderExtraEnv { get; init; } =
        new Dictionary<string, string>(StringComparer.Ordinal);
}

// Нарушение границы: область, стабильный код (по нему смотрят тесты и журнал) и путь
// к месту, где значение берётся. Path — для человека, Code — для машинной проверки.
public sealed record StandBoundaryIssue(StandBoundaryArea Area, string Code, string Path, string Text);

public sealed record StandBoundaryReport(bool Allowed, IReadOnlyList<StandBoundaryIssue> Issues)
{
    public static StandBoundaryReport Ok { get; } = new(true, []);
}

// Вход проверки. Владельцы, профили и токены перечисляются поимённо: стенд обязан
// держать минимум двух синтетических владельцев с раздельными профилями и токенами —
// иначе проверка изоляции между пользователями ничего не докажет.
public sealed record StandBoundaryInput
{
    public required string EnvironmentName { get; init; }
    public required string StandRoot { get; init; }
    // Как в конфигурации: путь к projects.json, а не к папке данных.
    public required string DataPath { get; init; }
    public IReadOnlyList<string> OwnerNames { get; init; } = [];
    public IReadOnlyList<string> OwnerProfileRoots { get; init; } = [];
    public IReadOnlyList<string> OwnerTokens { get; init; } = [];
    public IReadOnlyList<string> ProjectRoots { get; init; } = [];
    public IReadOnlyList<string> Mounts { get; init; } = [];
    public IReadOnlyList<string> ClearedEnvironmentKeys { get; init; } = [];
    public bool OutboundNetworkAllowed { get; init; }
    public bool CloudFallbackConfigured { get; init; }
    // null — наблюдение не предъявлено: допуск закрыт (неизвестное не считаем нулём).
    public StandNetworkObservation? Network { get; init; }
    // null — у стенда нет живого маршрута (офлайн-стенд H2A): проверка маршрута не применяется.
    public StandModelRoute? ModelRoute { get; init; }
}

public static class StandBoundary
{
    // Ключи унаследованного окружения, которые обязаны быть вычищены из процесса стенда.
    // Инвариант (R-H2A): стенд наследует РОВНО то же чистое окружение, что и прод-ход, —
    // LlmProviderRegistry.ProviderEnvKeys (23 ключа: маршрут провайдера, модели, потолки
    // повторов, заголовки) плюс CLAUDE_CODE_OAUTH_TOKEN, который к прод-набору ребёнка
    // добавляет ClaudeSession.TurnClearEnv. Иначе глобально заданный ANTHROPIC_CUSTOM_HEADERS
    // или ANTHROPIC_MODEL увёл бы ход стенда чужим маршрутом мимо всех проверок.
    //
    // Список продублирован литералами осознанно: Core не может ссылаться на сборку Llm
    // (границы подсистем, ADR-014). Расхождение ловит тест-сверка
    // HarnessStandTests.НаборЧистимыхКлючей_СовпадаетСПровайдерским — он сравнивает этот
    // набор с ProviderEnvKeys + CLAUDE_CODE_OAUTH_TOKEN. Правя один список, правь второй.
    public static IReadOnlyList<string> RequiredClearedEnvironment { get; } =
    [
        "CLAUDE_CONFIG_DIR",
        "ANTHROPIC_BASE_URL",
        "ANTHROPIC_AUTH_TOKEN",
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_MODEL",
        "ANTHROPIC_DEFAULT_OPUS_MODEL",
        "ANTHROPIC_DEFAULT_SONNET_MODEL",
        "ANTHROPIC_DEFAULT_HAIKU_MODEL",
        "ANTHROPIC_DEFAULT_FABLE_MODEL",
        "CLAUDE_CODE_SUBAGENT_MODEL",
        "CLAUDE_CODE_SUBAGENT_MODEL_FORCE",
        "CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS",
        "CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL",
        "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
        "CLAUDE_CODE_MAX_CONTEXT_TOKENS",
        "MAX_THINKING_TOKENS",
        "ANTHROPIC_CUSTOM_HEADERS",
        "CLAUDE_CODE_GATEWAY_HINT_HEADERS",
        "CLAUDE_CODE_OVERLOADED_RETRY_BASE_DELAY_MS",
        "CLAUDE_CODE_OVERLOADED_RETRY_MAX_DELAY_MS",
        "CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS",
        "CLAUDE_CODE_NONSTREAMING_TIMEOUT_RETRIES",
        "CLAUDE_CODE_MAX_RETRIES",
        "CLAUDE_CODE_OAUTH_TOKEN",
    ];

    // Ключи, которые задаёт САМ стенд: профиль песочницы (HOME/CLAUDE_CONFIG_DIR/TMPDIR) и весь
    // очищаемый набор хода. ProviderExtraEnv не вправе их переопределять — иначе конфигурация
    // подменит профиль стенда или вернёт снятый маршрут мимо /gw (D7-H6E п.7).
    public static IReadOnlyList<string> ReservedProviderEnvironment { get; } =
        ["HOME", "CLAUDE_CONFIG_DIR", "TMPDIR"];

    // Учётные данные стенда — только синтетические. Боевые ключи и учётки из рецепта QA
    // (E2E_USER/E2E_PASS, users.json основного чекаута) в стенд не копируются.
    public const string SyntheticTokenPrefix = "stand-";

    public static StandBoundaryReport Check(StandBoundaryInput input)
    {
        ArgumentNullException.ThrowIfNull(input);
        var issues = new List<StandBoundaryIssue>();

        CheckConfiguration(input, issues);
        CheckEnvironment(input, issues);
        CheckOwners(input, issues);
        CheckMounts(input, issues);
        CheckNetwork(input, issues);
        CheckModelRoute(input.ModelRoute, issues);

        return new StandBoundaryReport(issues.Count == 0, issues);
    }

    // Проверка ОДНОГО маршрута модели без остальных границ: ею живой дым прогоняет endpoint
    // из переменной окружения (C-H6E п.6) — значение из env не должно проскочить мимо
    // проверок только потому, что «остальные границы уже проверены».
    public static StandBoundaryReport CheckModelRoute(StandModelRoute? route)
    {
        var issues = new List<StandBoundaryIssue>();
        CheckModelRoute(route, issues);
        return new StandBoundaryReport(issues.Count == 0, issues);
    }

    // Путь шлюза — ровно /gw или его сегмент /gw/…: «/gatewayX», «/gw-other» и «gw» — другие
    // маршруты, и «началось с /gw» их пропускало (C-H6E п.1). Сравнение по сегменту, а не
    // по префиксу строки.
    public static bool IsGatewayPath(string? path)
    {
        if (string.IsNullOrWhiteSpace(path)) return false;
        var trimmed = path.TrimEnd('/');
        return trimmed.Equals(StandModelRoute.GatewayRoot, StringComparison.OrdinalIgnoreCase)
            || trimmed.StartsWith(StandModelRoute.GatewayRoot + "/", StringComparison.OrdinalIgnoreCase);
    }

    private static void CheckConfiguration(StandBoundaryInput input, List<StandBoundaryIssue> issues)
    {
        if (!string.Equals(input.EnvironmentName, "Testing", StringComparison.Ordinal))
            issues.Add(new StandBoundaryIssue(
                StandBoundaryArea.Configuration, "environment_not_testing",
                "ASPNETCORE_ENVIRONMENT / appsettings.Testing.json",
                $"среда стенда «{input.EnvironmentName}»: нужна Testing (в ней Program.cs не подключает appsettings.Local.json)"));

        if (string.IsNullOrWhiteSpace(input.StandRoot) || !Path.IsPathRooted(input.StandRoot))
        {
            issues.Add(new StandBoundaryIssue(
                StandBoundaryArea.Configuration, "stand_root_invalid",
                "StandRoot", "корень стенда пуст или не абсолютен"));
            return;
        }

        var root = Path.GetFullPath(input.StandRoot);
        if (!Directory.Exists(root))
        {
            issues.Add(new StandBoundaryIssue(
                StandBoundaryArea.Configuration, "stand_root_missing",
                "StandRoot", $"каталога стенда нет: {root}"));
            return;
        }

        if (string.IsNullOrWhiteSpace(input.DataPath) || !Path.IsPathRooted(input.DataPath))
        {
            issues.Add(new StandBoundaryIssue(
                StandBoundaryArea.Configuration, "data_path_invalid",
                "DataPath", "DataPath пуст или не абсолютен"));
            return;
        }

        var dataFile = Path.GetFullPath(input.DataPath);
        if (!IsInside(root, dataFile))
        {
            issues.Add(new StandBoundaryIssue(
                StandBoundaryArea.Configuration, "data_path_outside_stand",
                "DataPath", $"DataPath вне корня стенда: {dataFile}"));
            return;
        }

        var dataDir = Path.GetDirectoryName(dataFile);
        if (string.IsNullOrEmpty(dataDir))
        {
            issues.Add(new StandBoundaryIssue(
                StandBoundaryArea.Configuration, "data_path_invalid",
                "DataPath", $"у DataPath нет каталога: {dataFile}"));
            return;
        }

        // Пустой DataPath — стенд начинается с нуля. Занятый каталог мог быть боевым:
        // трактовать его как «свой» нельзя, пока не доказано обратное.
        if (Directory.Exists(dataDir) && Directory.EnumerateFileSystemEntries(dataDir).Any())
            issues.Add(new StandBoundaryIssue(
                StandBoundaryArea.Configuration, "data_path_not_empty",
                "DataPath", $"каталог данных не пуст: {dataDir}"));
    }

    private static void CheckEnvironment(StandBoundaryInput input, List<StandBoundaryIssue> issues)
    {
        var cleared = new HashSet<string>(input.ClearedEnvironmentKeys, StringComparer.OrdinalIgnoreCase);
        foreach (var key in RequiredClearedEnvironment)
            if (!cleared.Contains(key))
                issues.Add(new StandBoundaryIssue(
                    StandBoundaryArea.Environment, "env_key_not_cleared",
                    $"ProcessSpec.ClearEnv[{key}]",
                    $"унаследованный ключ {key} не вычищается из окружения стенда"));
    }

    private static void CheckOwners(StandBoundaryInput input, List<StandBoundaryIssue> issues)
    {
        var root = Path.GetFullPath(input.StandRoot);

        if (input.OwnerNames.Count < 2 || input.OwnerNames.Distinct(StringComparer.Ordinal).Count() < 2)
            issues.Add(new StandBoundaryIssue(
                StandBoundaryArea.Configuration, "owners_not_distinct",
                "StandBoundaryInput.OwnerNames",
                "нужно минимум два разных синтетических владельца"));

        if (input.OwnerProfileRoots.Count != input.OwnerNames.Count)
            issues.Add(new StandBoundaryIssue(
                StandBoundaryArea.Configuration, "owner_profile_count",
                "StandBoundaryInput.OwnerProfileRoots",
                "число профилей не совпадает с числом владельцев"));

        if (input.OwnerProfileRoots.Distinct(StringComparer.Ordinal).Count() != input.OwnerProfileRoots.Count)
            issues.Add(new StandBoundaryIssue(
                StandBoundaryArea.Configuration, "owner_profiles_not_distinct",
                "StandBoundaryInput.OwnerProfileRoots",
                "профили владельцев пересекаются"));

        foreach (var profile in input.OwnerProfileRoots)
        {
            if (string.IsNullOrWhiteSpace(profile) || !Path.IsPathRooted(profile))
            {
                issues.Add(new StandBoundaryIssue(
                    StandBoundaryArea.Configuration, "owner_profile_invalid",
                    "StandBoundaryInput.OwnerProfileRoots", $"профиль пуст или не абсолютен: «{profile}»"));
                continue;
            }

            if (!IsInside(root, profile))
                issues.Add(new StandBoundaryIssue(
                    StandBoundaryArea.Configuration, "owner_profile_outside_stand",
                    "StandBoundaryInput.OwnerProfileRoots", $"профиль вне корня стенда: {profile}"));
        }

        if (input.OwnerTokens.Count != input.OwnerNames.Count)
            issues.Add(new StandBoundaryIssue(
                StandBoundaryArea.Configuration, "owner_token_count",
                "StandBoundaryInput.OwnerTokens",
                "число токенов не совпадает с числом владельцев"));

        if (input.OwnerTokens.Distinct(StringComparer.Ordinal).Count() != input.OwnerTokens.Count)
            issues.Add(new StandBoundaryIssue(
                StandBoundaryArea.Configuration, "owner_tokens_not_distinct",
                "StandBoundaryInput.OwnerTokens",
                "токены владельцев пересекаются"));

        foreach (var token in input.OwnerTokens)
            if (string.IsNullOrWhiteSpace(token) ||
                !token.StartsWith(SyntheticTokenPrefix, StringComparison.Ordinal))
                issues.Add(new StandBoundaryIssue(
                    StandBoundaryArea.Configuration, "owner_token_not_synthetic",
                    "StandBoundaryInput.OwnerTokens",
                    $"токен не синтетический (нужен префикс «{SyntheticTokenPrefix}»): учётки QA и боевые ключи в стенд не копируются"));

        if (input.ProjectRoots.Count < 2 || input.ProjectRoots.Distinct(StringComparer.Ordinal).Count() < 2)
            issues.Add(new StandBoundaryIssue(
                StandBoundaryArea.Configuration, "projects_not_distinct",
                "StandBoundaryInput.ProjectRoots",
                "нужно минимум два разных проекта стенда"));

        foreach (var project in input.ProjectRoots)
        {
            if (string.IsNullOrWhiteSpace(project) || !Path.IsPathRooted(project))
            {
                issues.Add(new StandBoundaryIssue(
                    StandBoundaryArea.Configuration, "project_root_invalid",
                    "StandBoundaryInput.ProjectRoots", $"корень проекта пуст или не абсолютен: «{project}»"));
                continue;
            }

            if (!IsInside(root, project))
                issues.Add(new StandBoundaryIssue(
                    StandBoundaryArea.Configuration, "project_outside_stand",
                    "StandBoundaryInput.ProjectRoots", $"проект вне корня стенда: {project}"));
        }
    }

    private static void CheckMounts(StandBoundaryInput input, List<StandBoundaryIssue> issues)
    {
        var root = Path.GetFullPath(input.StandRoot);
        foreach (var mount in input.Mounts)
        {
            if (string.IsNullOrWhiteSpace(mount) || !Path.IsPathRooted(mount))
            {
                issues.Add(new StandBoundaryIssue(
                    StandBoundaryArea.Mounts, "mount_invalid",
                    "StandBoundaryInput.Mounts", $"маунт пуст или не абсолютен: «{mount}»"));
                continue;
            }

            if (!IsInside(root, mount))
                issues.Add(new StandBoundaryIssue(
                    StandBoundaryArea.Mounts, "mount_outside_stand",
                    "StandBoundaryInput.Mounts", $"боевой маунт вне корня стенда: {mount}"));
        }
    }

    private static void CheckNetwork(StandBoundaryInput input, List<StandBoundaryIssue> issues)
    {
        if (input.OutboundNetworkAllowed)
            issues.Add(new StandBoundaryIssue(
                StandBoundaryArea.Network, "outbound_network_allowed",
                "StandBoundaryInput.OutboundNetworkAllowed",
                "исходящая сеть разрешена: на стенде допустимы только локальные заглушки"));

        if (input.CloudFallbackConfigured)
            issues.Add(new StandBoundaryIssue(
                StandBoundaryArea.Fallback, "cloud_fallback_configured",
                "StandBoundaryInput.CloudFallbackConfigured",
                "настроен облачный резервный маршрут: стенд обязан оставаться офлайн"));

        CheckNetworkObservation(input.Network, issues);
    }

    // Полнота наблюдения: контрольное событие обязано быть видно по КАЖДОМУ требуемому
    // процессу и протоколу. Нет наблюдения или оно не увидело контроль — допуск закрыт:
    // «сеть просто запрещена» не доказывает, что попыток не было.
    private static void CheckNetworkObservation(
        StandNetworkObservation? network, List<StandBoundaryIssue> issues)
    {
        const string path = "StandBoundaryInput.Network";

        if (network is null)
        {
            issues.Add(new StandBoundaryIssue(
                StandBoundaryArea.Network, "network_observation_missing", path,
                "наблюдение сети не предъявлено: полнота не доказана, допуск закрыт"));
            return;
        }

        var missing = (from role in network.RequiredProcesses
                       from protocol in network.RequiredProtocols
                       where !network.Events.Any(e =>
                           e.ControlId == network.ControlId &&
                           e.Process == role &&
                           e.Protocol == protocol)
                       select $"{role}/{protocol}").ToArray();

        if (missing.Length > 0)
            issues.Add(new StandBoundaryIssue(
                StandBoundaryArea.Network, "network_observation_incomplete", path,
                $"контрольное событие не увидено: {string.Join(", ", missing)}"));

        var attempts = network.Events
            .Where(e => e.Outcome == StandTrafficOutcome.Attempt && !IsAllowedTarget(network, e.Target))
            .ToList();
        if (attempts.Count > 0)
            issues.Add(new StandBoundaryIssue(
                StandBoundaryArea.Network, "network_external_attempt", path,
                $"внешние попытки ({attempts.Count}): {string.Join(", ", attempts.Select(e => e.Target).Distinct())}"));

        var established = network.Events
            .Where(e => e.Outcome == StandTrafficOutcome.Established && !IsAllowedTarget(network, e.Target))
            .ToList();
        if (established.Count > 0)
            issues.Add(new StandBoundaryIssue(
                StandBoundaryArea.Network, "network_external_established", path,
                $"внешние соединения ({established.Count}): {string.Join(", ", established.Select(e => e.Target).Distinct())}"));
    }

    // Маршрут модели живого стенда: upstream — ровно локальная модель 127.0.0.1:18022, ход
    // движка — только через /gw, приватный профиль Claude Code задан в окружении провайдера.
    // Нарушение любой из трёх частей закрывает запуск: «через шлюз» нельзя заменить офлайн-стендом,
    // а адрес провайдера — облаком (иначе запрос движка уйдёт мимо /gw).
    private static void CheckModelRoute(StandModelRoute? route, List<StandBoundaryIssue> issues)
    {
        if (route is null) return;
        const string path = "StandBoundaryInput.ModelRoute";

        var upstream = (route.UpstreamBaseUrl ?? "").Trim().TrimEnd('/');
        if (!string.Equals(upstream, StandModelRoute.RequiredUpstream, StringComparison.OrdinalIgnoreCase))
            issues.Add(new StandBoundaryIssue(
                StandBoundaryArea.Configuration, "model_route_not_local", $"{path}.UpstreamBaseUrl",
                $"адрес модели стенда «{route.UpstreamBaseUrl}»: нужен ровно {StandModelRoute.RequiredUpstream}"));

        if (!route.ViaGateway || !IsGatewayPath(route.GatewayPath))
            issues.Add(new StandBoundaryIssue(
                StandBoundaryArea.Configuration, "model_route_bypasses_gateway", $"{path}.ViaGateway",
                "ход движка обязан идти через шлюз /gw: прямая подстановка адреса провайдера запрещена"));

        if (!route.ProviderExtraEnv.TryGetValue(StandModelRoute.NonessentialTrafficKey, out var flag) ||
            !string.Equals(flag, "1", StringComparison.Ordinal))
            issues.Add(new StandBoundaryIssue(
                StandBoundaryArea.Configuration, "model_route_env_missing", $"{path}.ProviderExtraEnv",
                $"провайдер стенда обязан задавать {StandModelRoute.NonessentialTrafficKey}=1 " +
                "(иначе Claude Code шлёт необязательный трафик мимо /gw, дефект d6f5baa6)"));

        // Окружение провайдера не переопределяет ключи профиля стенда и очищаемый набор:
        // иначе HOME/CLAUDE_CONFIG_DIR/TMPDIR подменили бы профиль песочницы, а ANTHROPIC_* —
        // вернули бы снятый маршрут (D7-H6E п.7).
        var conflicts = route.ProviderExtraEnv.Keys
            .Where(key => ReservedProviderEnvironment.Contains(key, StringComparer.OrdinalIgnoreCase) ||
                          RequiredClearedEnvironment.Contains(key, StringComparer.OrdinalIgnoreCase))
            .OrderBy(key => key, StringComparer.OrdinalIgnoreCase)
            .ToList();
        if (conflicts.Count > 0)
            issues.Add(new StandBoundaryIssue(
                StandBoundaryArea.Configuration, "model_route_env_conflict", $"{path}.ProviderExtraEnv",
                "окружение провайдера не вправе переопределять ключи профиля/маршрута стенда: " +
                string.Join(", ", conflicts)));
    }

    private static bool IsAllowedTarget(StandNetworkObservation network, string target)
    {
        foreach (var allowed in network.AllowedTargets)
            if (target.Equals(allowed, StringComparison.OrdinalIgnoreCase) ||
                target.StartsWith(allowed + ":", StringComparison.OrdinalIgnoreCase))
                return true;
        return false;
    }

    // Путь лежит СТРОГО внутри корня. Проверка через SafePath: единственный примитив
    // защиты от path traversal в спине, вторая реализация разошлась бы с ним на «..» и ссылках.
    private static bool IsInside(string root, string path)
    {
        try
        {
            SafePath.Join(root, Path.GetRelativePath(root, path));
            return true;
        }
        catch (UnauthorizedAccessException)
        {
            return false;
        }
    }
}
