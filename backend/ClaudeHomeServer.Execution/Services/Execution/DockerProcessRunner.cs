using System.Diagnostics;

namespace ClaudeHomeServer.Services.Execution;

// Среда «песочница»: процессы пользователя исполняются внутри общего docker-контейнера
// (docker exec -i). Клиентский процесс docker на хосте — лишь пайп stdio; настоящий
// процесс живёт в контейнере и убивается изнутри по метке хода (run-turn.sh + pid-файл).
// Единственная ИЗОЛИРОВАННАЯ среда запуска (IIsolatedProcessLauncher): гейт пилотного
// харнесса (HarnessLaunchPolicy.RefuseLaunch) пускает пилота только в неё — local-раннер
// (хост) и device-раннер изоляцией не считаются (D-H2E, вердикт C-H2E блокер 1).
public sealed class DockerProcessRunner : IProcessLauncher, IIsolatedProcessLauncher
{
    private readonly SandboxManager _sandbox;
    private readonly string _ownerId;
    private readonly DockerPathMapper _paths;
    // Троттлинг сидинга профиля: раз в 5 минут на процесс (как SyncUserProfile)
    private static readonly Dictionary<string, DateTime> _profileSeeded = new();
    private static readonly object _seedLock = new();

    public DockerProcessRunner(SandboxManager sandbox, string ownerId)
    {
        _sandbox = sandbox;
        _ownerId = ownerId;
        _paths = new DockerPathMapper(sandbox);
    }

    public bool IsSandboxed => true;
    public bool TargetIsWindows => false;
    public IPathMapper Paths => _paths;
    // Нативный CLI хоста из bind-mount'а (версию задаёт симлинк ~/.local/bin/claude), иначе
    // npm-копия образа. Читаем на каждом обращении: автообновление хоста перекладывает симлинк.
    public string ClaudeCliCommand
    {
        get
        {
            var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            var dir = SandboxManager.DefaultHostCliVersionsDir(_sandbox.Options);
            if (dir is null) return "claude";
            string? target = null;
            try { target = new FileInfo(Path.Combine(home, ".local", "bin", "claude")).LinkTarget; }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
            return ResolveClaudeCommand(dir, target);
        }
    }

    // Чистый резолв: имя версии из цели симлинка хоста → путь в контейнере, если файл есть
    // в каталоге версий; иначе "claude" (фолбэк на образ).
    internal static string ResolveClaudeCommand(string? hostVersionsDir, string? linkTarget)
    {
        if (string.IsNullOrEmpty(hostVersionsDir) || string.IsNullOrEmpty(linkTarget)) return "claude";
        var name = Path.GetFileName(linkTarget.TrimEnd('/', '\\'));
        if (name.Length == 0 || !System.Text.RegularExpressions.Regex.IsMatch(name, @"^[A-Za-z0-9._-]+$"))
            return "claude";
        return File.Exists(Path.Combine(hostVersionsDir, name))
            ? $"{SandboxManager.HostCliMount}/{name}"
            : "claude";
    }
    public string? McpApiUrlOverride => _sandbox.Options.McpApiUrl;
    public string HostTempDir
    {
        get
        {
            // per-user подкаталог: изолированные пользователи не видят чужие temp-файлы
            var dir = Path.Combine(_sandbox.TmpHostDir, _ownerId);
            Directory.CreateDirectory(dir);
            return dir;
        }
    }

    public Process Start(ProcessSpec spec)
    {
        // Сырая командная строка — механизм Windows-cmd (см. ProcessSpec.RawArguments):
        // песочница всегда Linux, сюда это поле дойти не должно — молча исполнить Args
        // вместо заданной строки было бы тихой подменой команды
        if (spec.RawArguments is not null)
            throw new NotSupportedException("RawArguments — только local-раннер (cmd /s /c); песочница всегда Linux");

        // Дешёвый (троттлёный) гарант, что контейнер поднят и актуален
        _sandbox.EnsureRunningAsync().GetAwaiter().GetResult();

        // TurnId в Start — уникальный, если ClaudeSession его не проставил. Иначе первый же
        // docker-запуск без TurnId разделит /tmp/turns/000000000000.pid с соседним процессом,
        // а run-turn.sh удаляет pid-файл на выходе. Estimate и так использует 12-символьный
        // плейсхолдер (BuildDockerExecArgs: spec.TurnId ?? "…"); реальный 12-символьный Guid
        // ему равен по длине, и оценка остаётся согласованной с реальной обвязкой.
        var finalSpec = spec.TurnId is null
            ? spec with { TurnId = NewTurnId() }
            : spec;
        var dockerArgs = BuildDockerExecArgs(finalSpec);

        var psi = new ProcessStartInfo
        {
            FileName = _sandbox.Options.DockerPath,
            UseShellExecute = false,
            RedirectStandardInput = spec.RedirectStdin,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true,
        };
        if (spec.StdioEncoding is { } enc)
        {
            psi.StandardOutputEncoding = enc;
            psi.StandardErrorEncoding = enc;
            if (spec.RedirectStdin) psi.StandardInputEncoding = enc;
        }
        foreach (var a in dockerArgs) psi.ArgumentList.Add(a);

        var process = new Process { StartInfo = psi, EnableRaisingEvents = spec.EnableRaisingEvents };
        if (!process.Start())
            throw new InvalidOperationException($"Не удалось запустить docker exec для {spec.FileName}");
        if (spec.Track) ProcessRegistry.Register(process);
        return process;
    }

    // Уникальный 12-символьный turnId для docker exec без заданного TurnId. Длина жёстко
    // привязана к плейсхолдеру из BuildDockerExecArgs (new string('0', 12)) — иначе Estimate
    // и Start разъедутся по длине, и docker-владельцы снова поймают блокер dc641949. Вынесен
    // отдельным internal-методом, чтобы тест-сторож проверял РЕАЛЬНУЮ генерацию, а не свою
    // копию формулы (та дыра, на которой раньше проходили мутации «подменить Guid на
    // константу» и «растянуть Guid до 24 символов»).
    internal static string NewTurnId() => ProcessTurnIds.New();

    public int EstimateCommandLineLength(ProcessSpec spec)
    {
        if (spec.RawArguments is not null)
            throw new NotSupportedException("RawArguments — только local-раннер (cmd /s /c); песочница всегда Linux");

        // Симметрично Start: тот же BuildDockerExecArgs даёт ровно ту argv, что соберёт .NET.
        // ВЕРХНЯЯ оценка считается через ArgCost по каждому элементу (с пробелом-разделителем
        // и экранированием). Здесь она ОБЯЗАНА совпадать с реальной сборкой .NET, иначе
        // ревью dc641949 (волна 3): оценка 20 347, реальная cmdline docker-раннера 20 710 —
        // незамеченные 401 символ обвязки docker exec проходили наш гейт и ловили Win32 206.
        //
        // ToRuntime может бросить (путь вне песочницы — ревью ClaudeSessionBareArgsTests).
        // На этапе оценки это означает «всё равно не стартанём», и лучше вернуть нижнюю
        // границу (cli + args), чем уронить ход сбросом BareMode ещё до сборки args.
        try
        {
            var total = CmdlineEstimate.ArgCost(_sandbox.Options.DockerPath);
            foreach (var a in BuildDockerExecArgs(spec)) total += CmdlineEstimate.ArgCost(a);
            return total;
        }
        catch (InvalidOperationException)
        {
            // Фолбэк: cli + args без обвязки. Реальный Start всё равно бросит, и
            // ClaudeSession catch в BuildArgs снимет BareMode. Главное — не уронить
            // ApplyBudget ДО того, как аргументы хода будут собраны.
            var total = CmdlineEstimate.ArgCost(spec.FileName);
            foreach (var a in spec.Args) total += CmdlineEstimate.ArgCost(a);
            return total;
        }
    }

    // Сборка аргументов docker exec — ЕДИНСТВЕННАЯ точка для Start и оценки.
    // Если правила расходятся (новый флаг, иной порядок, доп. переменные) — это место
    // правится ровно один раз, и оценка автоматически последует за реальным запуском.
    // turnId: реальный (TurnId задан ClaudeSession ДО ApplyBudget, см. ClaudeSession.cs:2463);
    // null в Estimate — берём 12-символьный плейсхолдер (длина реального Guid[..12] из Start),
    // в Start — Start генерирует реальный Guid и передаёт сюда через spec with { TurnId = ... }.
    // Эстетически Estimate и Start используют разные turnId, но оба 12 символов —
    // длина не разъезжается, и шов «ClaudeSession → раннер» остаётся согласованным.
    // Симметрия Start↔Estimate по составу обвязки проверяется косвенно через
    // DockerProcessRunnerCmdlineEstimationTests (см. тест «УчитываетОбвязкуDockerExec»).
    // Public ради прямой проверки из тестов: единственный способ гарантировать,
    // что добавленный флаг не пройдёт мимо оценки (ревью dc641949, волна 3).
    public List<string> BuildDockerExecArgs(ProcessSpec spec)
    {
        var env = BuildTurnEnv(spec.Env);
        // Контейнер общий на всех владельцев и scope в нём нет: узлы сборки инструмента —
        // только свои (ProcessSpec.PrivateBuildNodes)
        foreach (var (k, v) in LocalProcessRunner.PrivateBuildNodeEnv(spec)) env[k] = v;
        var turnId = spec.TurnId ?? new string('0', 12);

        var dockerArgs = new List<string> { "exec" };
        if (spec.RedirectStdin) dockerArgs.Add("-i");
        if (spec.WorkingDirectory is not null)
        {
            dockerArgs.Add("-w");
            dockerArgs.Add(_paths.ToRuntime(spec.WorkingDirectory));
        }
        foreach (var (k, v) in env)
        {
            dockerArgs.Add("-e");
            dockerArgs.Add($"{k}={v}");
        }
        dockerArgs.Add(_sandbox.Options.ContainerName);
        // Обвязка убиваемости: setsid-группа + pid-файл /tmp/turns/{turnId}.pid
        dockerArgs.Add("/app/run-turn.sh");
        dockerArgs.Add(turnId);
        dockerArgs.Add(spec.FileName);
        dockerArgs.AddRange(spec.Args);
        return dockerArgs;
    }

    public void Kill(Process process, string? turnId = null)
    {
        // Сначала добиваем группу процессов внутри контейнера (docker-клиент её не убьёт)
        if (turnId is not null)
        {
            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = _sandbox.Options.DockerPath,
                    UseShellExecute = false,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    CreateNoWindow = true,
                };
                foreach (var a in new[]
                {
                    "exec", _sandbox.Options.ContainerName, "sh", "-c", KillTurnScript($"/tmp/turns/{turnId}.pid"),
                })
                    psi.ArgumentList.Add(a);
                using var killer = Process.Start(psi);
                killer?.WaitForExit(5000);
            }
            catch { /* контейнер мог уже остановиться */ }
        }
        // Затем клиентский docker-процесс на хосте (освобождает пайпы)
        try { process.Kill(entireProcessTree: true); }
        catch { /* процесс уже завершился */ }
    }

    // Скрипт гашения хода внутри контейнера (dash + mawk + /proc, всё есть в bookworm).
    // Одной группы из setsid мало: потомок, ушедший в СВОЮ группу и сессию (webServer
    // Playwright'а с detached: true), её сигнал не получает и остаётся сиротой в общем
    // контейнере. Поэтому гасим как local-раннер (Kill(entireProcessTree) идёт по ppid):
    //  1. STOP группе хода — она больше не плодит потомков, пока мы обходим дерево;
    //  2. по /proc собираем всех потомков группы по ppid — ДО гашения, иначе осиротевшие
    //     уедут к pid 1 и связь с ходом потеряется;
    //  3. KILL каждой их группе и каждому процессу; в конце — KILL группе хода без условий,
    //     чтобы сбой обхода не оставил её остановленной навсегда.
    // Мягкую остановку (SIGTERM и пауза) намеренно не берём: она полагается на обработчик
    // самого процесса и задерживает каждое гашение, включая обычные ходы claude.
    // dash-builtin kill не поддерживает "--"; отрицательный аргумент = группа процессов.
    // Пустой pid-файл — выходим молча. pid и группу 1 не трогаем никогда.
    // Одной строкой: аргумент едет через командную строку docker-клиента на Windows-хосте.
    internal static string KillTurnScript(string pidFile) =>
        $"P=$(cat '{pidFile}' 2>/dev/null); [ -n \"$P\" ] || exit 0; "
        + "kill -STOP \"-$P\" 2>/dev/null; "
        + "for f in /proc/[0-9]*/stat; do read -r L 2>/dev/null < \"$f\" || continue; "
        + "R=\"${L##*) }\"; set -- $R; echo \"${L%% *} $2 $3\"; done "
        + "| awk -v P=\"$P\" '{ pid[NR] = $1; pp[NR] = $2; pg[NR] = $3 } END { "
        + "for (i = 1; i <= NR; i++) if (pg[i] == P) t[pid[i]] = 1; "
        + "do { c = 0; for (i = 1; i <= NR; i++) if (!(pid[i] in t) && (pp[i] in t)) { t[pid[i]] = 1; c = 1 } } while (c); "
        + "for (i = 1; i <= NR; i++) if ((pid[i] in t) && pg[i] > 1) g[pg[i]] = 1; "
        + "for (k in g) print \"-\" k; for (k in t) if (k != \"1\") print k }' "
        + "| while read -r X; do kill -KILL \"$X\" 2>/dev/null; done; "
        + "kill -KILL \"-$P\" 2>/dev/null; exit 0";

    // Сборка env хода: копия spec.Env + песочный CLAUDE_CONFIG_DIR + адрес провайдера
    // на шлюзе + фолбэк токена подписки.
    // Вынесено из Start, чтобы правило сборки можно было проверить тестом без запуска
    // процессов (как LocalProcessRunner.BuildStartInfo) — тесты гоняются и на linux-раннере CI.
    // ClearEnv здесь намеренно не применяется: окружение хода собирается с нуля и уезжает
    // в контейнер через -e, хостовые переменные в него не наследуются — вычищать нечего.
    // Изоляция от системных ANTHROPIC_* получается сама собой.
    internal Dictionary<string, string> BuildTurnEnv(IReadOnlyDictionary<string, string>? specEnv)
    {
        var env = specEnv is null
            ? new Dictionary<string, string>()
            : new Dictionary<string, string>(specEnv);
        RewriteProfileEnv(env);

        // Р28 (блокер Р12): адрес провайдера на loopback хоста изнутри песочницы недостижим —
        // переписывается на шлюз в ЕДИНОЙ точке подмены (SandboxGatewayRewriter); внешние
        // адреса и local-владельцы не затрагиваются.
        SandboxGatewayRewriter.RewriteProviderEnv(env);

        // Единая точка правды для токена подписки в песочнице: раньше он клался только
        // при docker run (SandboxManager.BuildRunArgs), поэтому контейнер, созданный ДО
        // появления токена, жил без него навсегда. Докладываем на каждый exec, кроме ходов
        // на чужой эндпоинт/аккаунт пула — токен подписки не должен уезжать чужому эндпоинту.
        // Ход ребёнка (И2): метку ставит ClaudeSession — токен подписки ему не доставляется никогда.
        if (!env.ContainsKey(Services.ChildMode.ChildTurnMarker.EnvKey)
            && !env.ContainsKey("CLAUDE_CODE_OAUTH_TOKEN")
            && !env.ContainsKey("ANTHROPIC_AUTH_TOKEN")
            && !env.ContainsKey("ANTHROPIC_API_KEY")
            && Environment.GetEnvironmentVariable("CLAUDE_CODE_OAUTH_TOKEN") is { Length: > 0 } token)
            env["CLAUDE_CODE_OAUTH_TOKEN"] = token;

        return env;
    }

    // CLAUDE_CONFIG_DIR: хостовый путь профиля (BuildCliEnv кладёт data/claude-profiles/{key})
    // переписывается на профиль песочницы /sandbox-profiles/{userId}/{key}; без явного
    // профиля — {userId}/default. Хостовая сторона создаётся и регистрируется как корень
    // транскриптов (SubagentStreamWatcher/WorkflowController читают её напрямую).
    private void RewriteProfileEnv(Dictionary<string, string> env)
    {
        var key = "default";
        if (env.TryGetValue("CLAUDE_CONFIG_DIR", out var hostProfile)
            && Path.GetFileName(hostProfile.TrimEnd('\\', '/')) is { Length: > 0 } name)
            key = name;

        var profileHostDir = Path.Combine(_sandbox.ProfilesHostDir, _ownerId, key);
        EnsureProfile(profileHostDir);
        env["CLAUDE_CONFIG_DIR"] = $"{SandboxManager.ProfilesMount}/{_ownerId}/{key}";
    }

    private static void EnsureProfile(string profileHostDir)
    {
        lock (_seedLock)
        {
            if (_profileSeeded.TryGetValue(profileHostDir, out var at)
                && DateTime.UtcNow - at < TimeSpan.FromMinutes(5)) return;

            var projectsDir = Path.Combine(profileHostDir, "projects");
            Directory.CreateDirectory(projectsDir);
            TranscriptRoots.AddAllowedRoot(projectsDir);

            // Сидинг поставляемых workflow-скриптов (как entrypoint основного контейнера).
            // ЛИЧНЫЕ настройки админа (~/.claude) в профили изолированных пользователей
            // сознательно НЕ синкаются — чистый профиль.
            var defaults = Path.Combine(AppContext.BaseDirectory, "claude-defaults", "workflows");
            if (Directory.Exists(defaults))
            {
                var target = Path.Combine(profileHostDir, "workflows");
                Directory.CreateDirectory(target);
                foreach (var file in Directory.GetFiles(defaults, "*.js"))
                    File.Copy(file, Path.Combine(target, Path.GetFileName(file)), overwrite: true);
            }
            _profileSeeded[profileHostDir] = DateTime.UtcNow;
        }
    }
}
