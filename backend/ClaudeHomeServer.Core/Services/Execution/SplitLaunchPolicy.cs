namespace ClaudeHomeServer.Services.Execution;

// Политика запуска внутреннего Claude (OC-ISO, разрез §2.2 У1/У2; эталон —
// docs/research/oc-iso-launch-reference.md, OC-1B). Наружная сторона аргументов не несёт:
// argv, окружение и файловые аргументы собирает сервер по белым спискам, и всё, чего в
// списках нет, — отказ ДО запуска и ноль запусков. Чужой --resume — отказ: resume возможен
// только на id родной сессии чата. Окружение Claude собирается только по allow-list:
// провайдерные настройки и наследуемая среда до него не доезжают.

/// <summary>
/// Файловый аргумент запуска: содержимое с потолком. <see cref="Name"/> — только имя файла
/// (без путей и «..»): путь подставляет сервер, а не содержимое аргумента.
/// </summary>
public sealed record SplitFileArgument(string Name, string Content);

/// <summary>Параметры запуска внутреннего Claude. Проверяются целиком <see cref="SplitLaunchPolicy.Check"/>.</summary>
public sealed record SplitLaunchRequest(
    IReadOnlyList<string> Args,
    string? ResumeSessionId,
    IReadOnlyDictionary<string, string> ServerEnv,
    IReadOnlyList<SplitFileArgument>? Files = null);

public static class SplitLaunchPolicy
{
    /// <summary>
    /// Запрещённые флаги (У1): сервер не доставляет их через argv ни при какой настройке.
    /// Седьмой запрет — семантический: --resume с чужим id (см. <see cref="CheckArgs"/>).
    /// Родственные --allow-dangerously-skip-permissions, --permission-prompt-tool,
    /// --permission-prompts, --fork-session и прочие флаги, которых нет в эталонном argv,
    /// отвергаются как незнакомые.
    /// </summary>
    // Перечни обёрнуты в Array.AsReadOnly (RP-1v п.1, по образцу SplitBridgeOps, RP-1u п.2):
    // публичный IReadOnlyList не должен допускать приведение к string[] и мутацию общих
    // белых списков — списки и есть политика запуска: их тихая подмена открыла бы путь
    // чужому argv и чужому окружению
    public static readonly IReadOnlyList<string> ForbiddenFlags = Array.AsReadOnly(new[]
    {
        "--add-dir", "--settings", "--mcp-config", "--plugin-dir", "--agents",
        "--dangerously-skip-permissions",
    });

    /// <summary>Булевы флаги эталонного argv: один токен, значения не принимают.</summary>
    public static readonly IReadOnlyList<string> BooleanFlags = Array.AsReadOnly(new[]
    {
        "--verbose", "--strict-mcp-config", "--include-partial-messages", "--no-session-persistence",
    });

    /// <summary>
    /// Флаги двухтокенной формы (флаг и значение отдельными токенами) — в эталоне только
    /// префикс форматов. Остальные именованные флаги едут одним токеном <c>--флаг=значение</c>.
    /// </summary>
    public static readonly IReadOnlyList<string> PairFlags =
        Array.AsReadOnly(new[] { "--output-format", "--input-format" });

    /// <summary>
    /// Именованные флаги эталонного argv формы <c>--флаг=значение</c> (SDK ставит их одним
    /// токеном через «=»): значения сверяются в <see cref="ValueRefusalOf"/>. Флага нет в
    /// этом перечне и в булевых/парных — незнакомый, отказ.
    /// </summary>
    public static readonly IReadOnlyList<string> ValueFlags = Array.AsReadOnly(new[]
    {
        "--thinking", "--thinking-display", "--effort", "--model", "--resume", "--session-id",
        "--allowedTools", "--tools", "--setting-sources", "--permission-mode",
    });

    /// <summary>
    /// Allow-list окружения внутреннего Claude (карта П4, таблица 4.3 OC-1B): из него
    /// окружение собирается с нуля; ключи вне списка в него не попадают, даже если их
    /// принесли настройки провайдера или наследуемая среда. Секреты (ANTHROPIC_API_KEY,
    /// ANTHROPIC_AUTH_TOKEN, CLAUDE_CODE_OAUTH_TOKEN), подмена моделей
    /// (ANTHROPIC_MODEL и DEFAULT_*), NODE_OPTIONS, прокси и сокеты хоста в списке
    /// отсутствуют по построению — доехать до Claude они не могут.
    /// </summary>
    public static readonly IReadOnlyList<string> AllowedEnvKeys = Array.AsReadOnly(new[]
    {
        "ANTHROPIC_BASE_URL",            // адрес петлевого туннеля, строит сервер
        "CLAUDE_CONFIG_DIR",              // профиль владельца: ровно один путь
        "API_TIMEOUT_MS",
        "CLAUDE_STREAM_IDLE_TIMEOUT_MS",
        "CLAUDE_CODE_MAX_RETRIES",
        "CLAUDE_CODE_OVERLOADED_RETRY_BASE_DELAY_MS",
        "CLAUDE_CODE_OVERLOADED_RETRY_MAX_DELAY_MS",
        "CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS",
        "CLAUDE_CODE_NONSTREAMING_TIMEOUT_RETRIES",
        "CLAUDE_CODE_MAX_OUTPUT_TOKENS",
        "CLAUDE_CODE_ENTRYPOINT",
        "CLAUDE_CODE_DISABLE_CLAUDE_MDS",
        "CLAUDE_CODE_DISABLE_AUTO_MEMORY",
        "DISABLE_AUTO_COMPACT",
        "CLAUDE_CODE_ENABLE_AWAY_SUMMARY",
        "ENABLE_TOOL_SEARCH",
        "CLAUDE_CODE_DISABLE_ADVISOR_TOOL",
        "CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK",
        "CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK",
        "MAX_MCP_OUTPUT_TOKENS",
        "CLAUDE_CODE_POLISHED_DEWDROP",
        "PATH",
        "HOME",
        "TMPDIR",
        "LANG",
    });

    /// <summary>Ключ профиля Claude в окружении запуска.</summary>
    public const string ConfigDirKey = "CLAUDE_CONFIG_DIR";

    /// <summary>Потолок содержимого одного файлового аргумента — как потолок кадра моста (1 МиБ).</summary>
    public const int MaxFileBytes = 1024 * 1024;

    /// <summary>Потолок числа файловых аргументов запуска.</summary>
    public const int MaxFileCount = 16;

    /// <summary>
    /// Полная проверка запуска: argv, окружение и файловые аргументы. Null — запуск можно;
    /// иначе — текст отказа для человека (потребитель, <see cref="ISplitHostLauncher"/>,
    /// при отказе не запускает ничего: ноль запусков).
    /// </summary>
    public static string? Check(SplitLaunchRequest request)
    {
        if (CheckArgs(request.Args, request.ResumeSessionId) is { } argsRefusal) return argsRefusal;
        if (CheckEnv(request.ServerEnv) is { } envRefusal) return envRefusal;
        return CheckFiles(request.Files);
    }

    /// <summary>
    /// Проверка argv внутреннего Claude по эталонному перечню (OC-1B §3). Позиционные
    /// аргументы (промпт аргументом) и незнакомые флаги — отказ; из запрещённых
    /// (<see cref="ForbiddenFlags"/>) — отказ с явным текстом; <c>--resume</c> — только с id
    /// родной сессии чата (<paramref name="resumeSessionId"/>): чужой id или resume без
    /// своего id — отказ (У1, седьмой запрет).
    ///
    /// Пустой argv здесь не отвергается (RP-1 п.5): полный эталонный argv с обязательными
    /// флагами собирает менеджер пары (OC-2A0) — политика сверяет каждый пришедший токен,
    /// но не дублирует таблицу полноты запуска менеджера.
    /// </summary>
    public static string? CheckArgs(IReadOnlyList<string> args, string? resumeSessionId)
    {
        for (var i = 0; i < args.Count; i++)
        {
            var token = args[i];
            if (!token.StartsWith("--", StringComparison.Ordinal))
                return $"Позиционный аргумент «{token}» в argv запрещён: ход едет только stream-json через stdin";

            var eq = token.IndexOf('=');
            var flag = eq >= 0 ? token[..eq] : token;
            string? inline = eq >= 0 ? token[(eq + 1)..] : null;

            if (ForbiddenFlags.Contains(flag))
                return $"Флаг {flag} запрещён на пути claude-agent (У1): настройки не доставляются через argv";

            if (BooleanFlags.Contains(flag))
            {
                if (inline is not null)
                    return $"Флаг {flag} значения не принимает, а в argv он с «={inline}»";
                continue;
            }

            if (PairFlags.Contains(flag))
            {
                var value = inline ?? (i + 1 < args.Count ? args[++i] : null);
                if (value != "stream-json")
                    return $"Формат {flag} только stream-json (получено «{value ?? "<нет значения>"}»)";
                continue;
            }

            if (!ValueFlags.Contains(flag))
                return $"Незнакомый флаг {flag}: его нет в эталонном argv (OC-1B) — отказ до запуска";

            // Именованные флаги эталона едут одним токеном «--флаг=значение» (форма SDK 0.3.301)
            if (inline is null)
                return $"Флаг {flag} должен ехать в форме «{flag}=значение»";

            if (ValueRefusalOf(flag, inline, resumeSessionId) is { } valueRefusal) return valueRefusal;
        }

        return null;
    }

    // Значения именованных флагов — только эталонные (OC-1B §3): режимы thinking, уровни
    // effort, permission-mode dontAsk; пустые --tools= и --setting-sources= (внутренние
    // инструменты и источники настроек отключены — путь не-нативный).
    private static string? ValueRefusalOf(string flag, string value, string? resumeSessionId) => flag switch
    {
        "--thinking" => value == "adaptive" ? null : $"--thinking только adaptive (получено «{value}»)",
        "--thinking-display" => value == "summarized" ? null : $"--thinking-display только summarized (получено «{value}»)",
        "--effort" => value is "low" or "medium" or "high" or "xhigh" or "max"
            ? null : $"--effort только low|medium|high|xhigh|max (получено «{value}»)",
        "--model" => value.Length > 0 ? null : "--model с пустым значением",
        // --session-id (RP-1 п.4, RP-1u п.5): id сессии заводит сервер и он UUID — требуется
        // каноническая D-форма (36 символов с дефисами) и непустой id: Guid.TryParse мягче
        // и принял бы «{…}», форму без дефисов и Guid.Empty. Родственность id сессии
        // держит менеджер, выдающий id и собирающий argv (OC-2A0)
        "--session-id" => IsCanonicalSessionId(value) ? null
            : $"--session-id — только UUID сессии чата (его заводит сервер): «{value}» формату не соответствует",
        "--allowedTools" => value.Length > 0 ? null : "--allowedTools с пустым значением",
        "--tools" => value.Length == 0 ? null : "Внутренние инструменты отключены: --tools= только пустой (эталон tools: [])",
        "--setting-sources" => value.Length == 0 ? null : "--setting-sources= только пустой (эталон settingSources: [])",
        "--permission-mode" => value == "dontAsk" ? null : $"--permission-mode только dontAsk (получено «{value}»)",
        // Седьмой запрет У1: resume только на id родной сессии чата
        "--resume" => resumeSessionId is null
            ? "--resume запрещён: у сессии нет своего id — первый ход идёт --session-id"
            : value == resumeSessionId
                ? null
                : "--resume с чужим id запрещён (У1): продолжение только на id родной сессии чата",
        _ => null, // незнакомый флаг отсеян в CheckArgs до входа сюда
    };

    // Канонический UUID D-формы (RP-1u п.5): 36 символов с дефисами, не Guid.Empty.
    // TryParseExact("D") отвергает «{…}» и форму без дефисов, Guid.Empty — не id сессии
    private static bool IsCanonicalSessionId(string value) =>
        Guid.TryParseExact(value, "D", out var parsed) && parsed != Guid.Empty;

    /// <summary>
    /// Проверка окружения запуска: профиль Claude (<see cref="ConfigDirKey"/>) — ровно один
    /// абсолютный контейнерный путь. Список (в стоке OpenCode умеет несколько папок configDirs и
    /// автопереход между ними) — отказ (У2/П6); разделители списка — «;» и «,». «:»
    /// разделителем НЕ является (RP-1 п.8): на Linux это легитимный символ пути, на
    /// Windows — часть диск-префикса; проверка по PathSeparator давала бы ложный отказ.
    ///
    /// Семантика значения зафиксирована (RP-1u п.9, для OC-2A0): это контейнерный путь
    /// — профиль монтируется внутренней роли таблицей §2.1 (<c>ProfilesRoot/owner</c> →
    /// <c>/profile</c>), а внутренний Claude запускается ВНУТРИ контейнера: хостовый
    /// путь для него недостижим, и CLI завёл бы там пустой профиль вместо родного.
    /// Привязка значения к маунту профиля — ответственность менеджера пары (OC-2A0,
    /// RP-1 п.14): он собирает окружение из того же контекста, что и маунты
    /// (SplitMountContext), поэтому профиль и CLAUDE_CONFIG_DIR не могут разойтись;
    /// политика сверяет форму: один путь, абсолютный, не список.
    /// </summary>
    public static string? CheckEnv(IReadOnlyDictionary<string, string> serverEnv)
    {
        if (!serverEnv.TryGetValue(ConfigDirKey, out var dir))
            return "В окружении запуска нет CLAUDE_CONFIG_DIR: профиль Claude собирает сервер";
        if (string.IsNullOrWhiteSpace(dir))
            return "CLAUDE_CONFIG_DIR пуст: профиль Claude не определён";
        if (!Path.IsPathFullyQualified(dir))
            return "CLAUDE_CONFIG_DIR должен быть абсолютным путём — контейнерным путём профиля во внутреннем контейнере";
        if (dir.Contains(';') || dir.Contains(','))
            return "CLAUDE_CONFIG_DIR списком запрещён (У2): профиль — ровно один путь, автопереход между папками недопустим";
        return null;
    }

    /// <summary>
    /// Сборка окружения Claude: только ключи allow-list (<see cref="AllowedEnvKeys"/>), в
    /// порядке перечня. Ключи вне списка отбрасываются молча — это и есть «собирается
    /// с нуля»: провайдерные настройки, секреты и наследуемая среда до внутреннего Claude
    /// не доезжают (У2).
    /// </summary>
    public static IReadOnlyDictionary<string, string> BuildEnv(IReadOnlyDictionary<string, string> serverEnv)
    {
        var result = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var key in AllowedEnvKeys)
            if (serverEnv.TryGetValue(key, out var value))
                result[key] = value;
        return result;
    }

    /// <summary>
    /// Проверка файловых аргументов: имя — только имя файла (без разделителей, «.»/«..»
    /// и «:»), содержимое — с потолком <see cref="MaxFileBytes"/>, число — с потолком
    /// <see cref="MaxFileCount"/>. Дубли имён — отказ (RP-1 п.6): сервер пишет файлы
    /// в каталог запуска, и второй файл с тем же именем тихо подменил бы первый.
    /// Файл сверх потолка — отказ, а не урезание: тихо обрезанный промпт или конфиг
    /// был бы подменой.
    /// </summary>
    public static string? CheckFiles(IReadOnlyList<SplitFileArgument>? files)
    {
        if (files is null || files.Count == 0) return null;
        if (files.Count > MaxFileCount)
            return $"Файловых аргументов {files.Count} — потолок {MaxFileCount}";

        // Дубли — регистронезависимо (RP-1u п.6): каталог запуска может лежать на
        // case-insensitive ФС, и там «a.txt» и «A.txt» — один файл: второй тихо
        // подменил бы первый. Отказ строже на case-sensitive ФС — приемлемая цена
        // (имена файловых аргументов отличаются по смыслу, а не регистром)
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var file in files)
        {
            // RP-1 п.7: проверка «.»/«..» ТОЧНАЯ, а не Contains("..") — «a..b.txt»
            // легитимное имя; без разделителей «..» не образует перехода
            if (string.IsNullOrWhiteSpace(file.Name) ||
                file.Name.Contains('/') || file.Name.Contains('\\') ||
                file.Name == "." || file.Name == "..")
                return $"Имя файлового аргумента «{file.Name}» — только имя файла без путей";

            // «:» в имени запрещено кроссплатформенно (RP-1 п.7): на Windows «:» в имени —
            // диск/альтернативный поток, а файлы всё равно пишет сервер
            if (file.Name.Contains(':'))
                return "Имя файлового аргумента не должно содержать «:» — в именах файлов Windows «:» означает диск или альтернативный поток";

            // Дубли имён — отказ: содержимое второго файла подменило бы первый
            if (!seen.Add(file.Name))
                return $"Имя файлового аргумента «{file.Name}» встречается дважды: дубли имён — отказ (подмена содержимого)";

            if (System.Text.Encoding.UTF8.GetByteCount(file.Content) > MaxFileBytes)
                return $"Файловый аргумент «{file.Name}» длиннее потолка {MaxFileBytes} байт";
        }

        return null;
    }
}