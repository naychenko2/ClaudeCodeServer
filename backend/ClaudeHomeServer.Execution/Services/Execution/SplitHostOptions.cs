namespace ClaudeHomeServer.Services.Execution;

// Параметры пары split-host (OC-ISO, OC-2A0). Здесь и только здесь живут машинно-зависимые
// значения: образы по digest, корни стенда, uid владельцев, команды ролей и потолки. Менеджер
// пары (SplitHostManager) литералов этих значений не держит: рабочую раскладку Х (рекомендация
// разреза aa50c917 §2.1) подтверждает OC-2A1, и до него решение о топологии в коде не закреплено.
//
// Все корни — хостовые пути. StandRoot должен существовать; ProfilesRoot, ProjectRoot и
// SocketRoot обязаны лежать СТРОГО ниже него (границу держит SplitMountPolicy, а менеджер
// подставляет канонические пути перед docker run).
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

    /// <summary>uid контейнеров на владельца: наружная и внутренняя роль бегут его же.</summary>
    public required IReadOnlyDictionary<string, int> OwnerUids { get; init; }

    /// <summary>Команда наружного контейнера (сервер OpenCode); argv не сверяется политикой запуска.</summary>
    public IReadOnlyList<string> OuterContainerCommand { get; init; } = ["opencode", "serve"];

    /// <summary>Команда, удерживающая внутренний контейнер живым: Claude в нём запускается через docker exec.</summary>
    public IReadOnlyList<string> InnerContainerCommand { get; init; } = ["sleep", "infinity"];

    /// <summary>Команда внутреннего Claude в контейнере (argv хода собирает сервер, а не наружная сторона).</summary>
    public string InnerCommand { get; init; } = "claude";

    /// <summary>Имя главного процесса наружной стороны: родитель заглушки в проверке отправителя.</summary>
    public string OuterProcessName { get; init; } = "opencode";

    /// <summary>Признак исполняемого файла заглушки в проверке отправителя (её путь содержит это имя).</summary>
    public string StubMarker { get; init; } = "split-claude-stub.mjs";

    /// <summary>Потолок подъёма пары: контейнеры и внутренний процесс (дальше — отказ и гашение).</summary>
    public TimeSpan StartTimeout { get; init; } = TimeSpan.FromSeconds(60);

    /// <summary>Потолок остановки: сколько ждать выхода внутреннего процесса до Kill.</summary>
    public TimeSpan StopTimeout { get; init; } = TimeSpan.FromSeconds(20);

    /// <summary>Потолок рукопожатия заглушки: nonce обязан прийти до него.</summary>
    public TimeSpan HandshakeTimeout { get; init; } = TimeSpan.FromSeconds(10);

    /// <summary>Период периодической уборки сирот пар (при старте уборка идёт всегда).</summary>
    public TimeSpan OrphanSweepInterval { get; init; } = TimeSpan.FromMinutes(5);
}
