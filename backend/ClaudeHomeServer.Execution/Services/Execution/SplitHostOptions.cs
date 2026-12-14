namespace ClaudeHomeServer.Services.Execution;

// Параметры пары split-host (OC-ISO, OC-2A0; раскладка — OC-2A1). Здесь и только здесь живут
// машинно-зависимые значения: образы по digest, корни стенда, артефакты стенда (копия бинарника
// Claude, заглушка наружной стороны, конфиг OpenCode), uid владельцев, команды ролей и потолки.
// Менеджер пары (SplitHostManager) литералов этих значений не держит. Топология (Х) подтверждена
// ревизией прототипа (OC-1A §6) и закреплена OC-2A1: брокер на хосте, каталог сокета — только
// наружной роли, внутренняя исполняет копию бинарника Claude из корня стенда.
//
// Все корни — хостовые пути. StandRoot должен существовать; ProfilesRoot, ProjectRoot,
// SocketRoot, ClaudeBinaryPath, StubScriptPath и OpencodeConfigDir обязаны лежать СТРОГО ниже
// него (границу держит SplitMountPolicy, а менеджер подставляет канонические пути перед
// docker run).
public sealed record SplitHostOptions
{
    /// <summary>Наружный образ (OpenCode и заглушка) — только по digest: <c>repo@sha256:…</c>.</summary>
    public required string OuterImage { get; init; }

    /// <summary>Внутренний образ (Claude) — только по digest: <c>repo@sha256:…</c>.</summary>
    public required string InnerImage { get; init; }

    /// <summary>Корень стенда: всё, что монтируется паре, живёт внутри него.</summary>
    public required string StandRoot { get; init; }

    /// <summary>Корень профилей; профиль внутренней роли — <c>{ProfilesRoot}/{ownerId}</c>.</summary>
    public required string ProfilesRoot { get; init; }

    /// <summary>Корень проекта сессии (наружная роль монтирует его в /work).</summary>
    public required string ProjectRoot { get; init; }

    /// <summary>Корень каталогов сокета сессии (временное состояние, в бэкап не едет).</summary>
    public required string SocketRoot { get; init; }

    /// <summary>
    /// Копия бинарника Claude в корне стенда (У9): внутренняя роль исполняет её, а не бинарник
    /// образа. Монтируется только внутренней роли (<c>SplitMountPolicy.ClaudeContainerPath</c>).
    /// </summary>
    public required string ClaudeBinaryPath { get; init; }

    /// <summary>
    /// Ожидаемая SHA-256 копии бинарника Claude (64 hex): сверяется перед <c>docker run</c>,
    /// расхождение или отсутствие файла — отказ до запуска (У9).
    /// </summary>
    public required string ClaudeBinarySha256 { get; init; }

    /// <summary>
    /// Заглушка <c>claude</c> наружной стороны (split-claude-stub.mjs), копия в корне стенда.
    /// Монтируется только наружной роли (<c>SplitMountPolicy.StubContainerPath</c>).
    /// </summary>
    public required string StubScriptPath { get; init; }

    /// <summary>Каталог конфига OpenCode, который пишет сервер (У10): наружной роли — только чтение.</summary>
    public required string OpencodeConfigDir { get; init; }

    /// <summary>uid контейнеров на владельца: наружная и внутренняя роль бегут его же.</summary>
    public required IReadOnlyDictionary<string, int> OwnerUids { get; init; }

    /// <summary>Команда наружного контейнера (сервер OpenCode); argv не сверяется политикой запуска.</summary>
    public IReadOnlyList<string> OuterContainerCommand { get; init; } = ["opencode", "serve"];

    /// <summary>Команда, удерживающая внутренний контейнер живым: Claude в нём запускается через docker exec.</summary>
    public IReadOnlyList<string> InnerContainerCommand { get; init; } = ["sleep", "infinity"];

    /// <summary>
    /// Команда внутреннего Claude в контейнере (argv хода собирает сервер, а не наружная
    /// сторона): запускается копия из корня стенда, примонтированная внутренней роли (У9).
    /// </summary>
    public string InnerCommand { get; init; } = SplitMountPolicy.ClaudeContainerPath;

    /// <summary>Имя главного процесса наружной стороны: родитель заглушки в проверке отправителя.</summary>
    public string OuterProcessName { get; init; } = "opencode";

    /// <summary>
    /// Признак исполняемого файла заглушки в проверке отправителя: командная строка пира обязана
    /// содержать эту подстроку. Это КОНТЕЙНЕРНЫЙ путь заглушки (<see cref="SplitMountPolicy.StubContainerPath"/>),
    /// а не имя файла в корне стенда: в контейнере заглушка живёт только как <c>/opt/launch</c>, и
    /// штатный запуск (<c>/opt/launch</c> или <c>node /opt/launch</c>) имени <c>split-claude-stub.mjs</c>
    /// не содержит вовсе (RP-2A1, блокер: легитимная заглушка отбивалась категорией image).
    /// </summary>
    public string StubMarker { get; init; } = SplitMountPolicy.StubContainerPath;

    /// <summary>Потолок подъёма пары: контейнеры и внутренний процесс (дальше — отказ и гашение).</summary>
    public TimeSpan StartTimeout { get; init; } = TimeSpan.FromSeconds(60);

    /// <summary>Потолок остановки: сколько ждать выхода внутреннего процесса до Kill.</summary>
    public TimeSpan StopTimeout { get; init; } = TimeSpan.FromSeconds(20);

    /// <summary>Потолок рукопожатия заглушки: nonce обязан прийти до него.</summary>
    public TimeSpan HandshakeTimeout { get; init; } = TimeSpan.FromSeconds(10);

    /// <summary>Период периодической уборки сирот пар (при старте уборка идёт всегда).</summary>
    public TimeSpan OrphanSweepInterval { get; init; } = TimeSpan.FromMinutes(5);
}
