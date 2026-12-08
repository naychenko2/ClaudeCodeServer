using System.Collections.Concurrent;
using System.Diagnostics;
using System.Diagnostics.CodeAnalysis;
using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Files;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Execution;

namespace ClaudeHomeServer.Services.Git;

// Результат запуска git-команды.
public sealed record GitResult(int ExitCode, string Stdout, string Stderr)
{
    public bool Ok => ExitCode == 0;
}

// git-фейл с текстом stderr — контроллер превращает его в 409/400.
public class GitCommandException(string message) : Exception(message);

// Частный случай: ветка разошлась с origin (push отклонён как non-fast-forward).
// Отдельным типом, потому что у него есть лекарство — «Подтянуть и опубликовать»
// (SyncAsync): контроллер отдаёт фронту флаг diverged, а тот предлагает действие
// вместо тупика с сырым текстом git.
public sealed class GitDivergedException(string message) : GitCommandException(message);

// Подтянуть автоматически не вышло: правки сторон конфликтуют. Список файлов собирается
// ДО отката rebase (после него признак конфликта исчезает) — UI показывает, что именно
// не сошлось, и предлагает разобрать это в чате.
public sealed class GitConflictException(string message, IReadOnlyList<string> files) : GitCommandException(message)
{
    public IReadOnlyList<string> Files { get; } = files;
}

// GitRepoSnapshot — переехал в Core (Services/Git/GitRepoSnapshot.cs), namespace тот же.

// Исход чтения файла из ветки по имени (FileAtBranchAsync). Имена статусов совпадают с
// reason в ответе ручки GET files/content?taskId= (FS-B2): «branch_deleted» — фронту подпись
// «удалён вместе с веткой», «binary» — не текст, Missing — обычный 404 без причины.
public enum GitBranchFileStatus { Found, BranchDeleted, Binary, Missing }
public sealed record GitBranchFile(GitBranchFileStatus Status, string? Content = null);

// Единая точка ЛОКАЛЬНЫХ git-операций над рабочим деревом проекта.
// Запуск — через слой Execution (ILauncherFactory.ForOwner): для container-пользователей
// git исполняется внутри песочницы cc-sandbox с маппингом путей, для local — на хосте.
// Работа с remote (Forgejo) вынесена в отдельный GitServerService.
// Логгер опционален: DI подставляет реальный, а тесты конструируют сервис напрямую.
// Реализует IGitRefSnapshotStore — generic plumbing произвольной ветки-паспорта
// (commit-on-plumbing): запись полного дерева, резолв рефа, чтение списка файлов и
// содержимого, tip с автором, push. Имя ветки и идентичность коммита — на стороне
// вызывающей вертикали (см. DossierBranch), GitService про конкретные ветки не знает.
public sealed class GitService(ILauncherFactory launchers, ILogger<GitService>? logger = null) : IGitRefSnapshotStore, IGitRepoChecker, IGitWorkingTree, IGitFileHistory
{
    // Сериализация write-операций одного репозитория: git из UI, авто-коммит хода и
    // сессия Claude могут столкнуться на .git/index.lock. Чтение (status/log/diff) — без блокировки.
    private readonly ConcurrentDictionary<string, SemaphoreSlim> _repoLocks = new();

    private const int DefaultTimeoutMs = 10_000;
    private const int NetworkTimeoutMs = 120_000;

    private SemaphoreSlim LockFor(string root) =>
        _repoLocks.GetOrAdd(root, _ => new SemaphoreSlim(1, 1));

    public bool IsGitRepo(string root) => Path.Exists(Path.Combine(root, ".git"));

    // Конвенция проекта: все относительные пути — через SafePath.Join (защита от
    // traversal) до передачи в git. Git и сам отвергает пути вне репо, но валидируем
    // единообразно через Core-примитив — иначе Git вертикали тянула бы FileService
    // только ради статической проверки путей. Возврат — с прямыми слэшами: git ждёт
    // POSIX-разделители, и на Linux путь с обратными молча даёт пустой вывод
    // (log --follow) вместо ошибки.
    // Все вызывающие — однофайловые операции, поэтому путь, сводящийся к корню («»,
    // «.», «./», «d/..»), — отказ (JoinBelowRoot): с «:(literal)» он совпадает со всем
    // деревом, и discard одного файла откатил бы всё в обход подтверждения discard-all.
    // Операции над целым репозиторием идут своими методами и сюда не попадают.
    private static string ValidateRel(string root, string relPath)
    {
        SafePath.JoinBelowRoot(root, relPath);
        return relPath.Replace('\\', '/');
    }

    // Путь для pathspec-команды (add, restore, clean, checkout, ls-files, rm, diff, log,
    // show): «:(literal)» — имя файла, а не маска. Без него «*», «?» и «[…]» в имени
    // задевают соседей: откат «n[ab].txt» сносил чужой неотслеживаемый «na.txt» (clean -fd).
    // Магия — только на нашем аргументе, а не глобальным флагом: тот утекал бы в хуки.
    // blame и diff --no-index принимают путь, а не pathspec: им префикс не нужен.
    private static string LiteralSpec(string rel) => ":(literal)" + rel;

    // Низкоуровневый запуск git. args передаются раздельно (ArgumentList — без shell,
    // защита от инъекций); stdin — для commit-сообщений и патчей (не через argv).
    // internal: всё, что можно захотеть от git снаружи Services/Git/, должно идти через
    // типизированные методы (см. IGitRefSnapshotStore и публичные методы GitService).
    // Тесты — через InternalsVisibleTo("ClaudeHomeServer.Tests").
    internal async Task<GitResult> RunAsync(
        string? ownerId, string root, IReadOnlyList<string> args,
        string? stdin = null, IReadOnlyDictionary<string, string>? env = null,
        int timeoutMs = DefaultTimeoutMs, CancellationToken ct = default)
    {
        var spec = new ProcessSpec
        {
            FileName = "git",
            // core.quotepath=false: иначе не-ASCII пути в выводе (--name-status и др.)
            // экранируются восьмеричными последовательностями («\320\232…» вместо кириллицы).
            // Глобального --literal-pathspecs здесь нет намеренно: он выставляет
            // GIT_LITERAL_PATHSPECS=1, его наследуют хуки пользователя (commit, push…), и хук
            // с маской «*.cs» молча получает пустой список. Буквальность путей — LiteralSpec.
            Args = ["-c", "core.quotepath=false", .. args],
            WorkingDirectory = root,
            Env = env,
            RedirectStdin = stdin is not null,
            // git выводит UTF-8; без явной кодировки .NET читает в системной (OEM/ANSI)
            // и кириллица в сообщениях коммитов превращается в кракозябры.
            StdioEncoding = new UTF8Encoding(false),
            TurnId = Guid.NewGuid().ToString("N"),
            // git короткоживущий и убивается по своему таймауту — реестру процессов
            // он не нужен (см. ProcessSpec.Track)
            Track = false,
        };

        var launcher = launchers.ForOwner(ownerId);
        Process proc;
        try { proc = launcher.Start(spec); }
        catch (Exception ex) { throw new GitCommandException($"Не удалось запустить git: {ex.Message}"); }

        try
        {
            // Читатели стартуют ДО записи stdin: hash-object --stdin-paths читает пути и
            // печатает блобы интерливингом — если сначала залить большой stdin, не читая
            // stdout, обе трубы забиваются и процессы встают в дедлок (коммит-сообщения
            // этому не подвержены: git там сначала вычитывает stdin целиком и лишь потом
            // отвечает). Конкурентное чтение снимает ограничение на объём в обе стороны.
            var stdoutTask = proc.StandardOutput.ReadToEndAsync(ct);
            var stderrTask = proc.StandardError.ReadToEndAsync(ct);
            if (stdin is not null)
            {
                await proc.StandardInput.WriteAsync(stdin);
                proc.StandardInput.Close();
            }

            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(timeoutMs);
            try { await proc.WaitForExitAsync(timeoutCts.Token); }
            catch (OperationCanceledException)
            {
                launcher.Kill(proc, spec.TurnId);
                throw new GitCommandException("git не ответил вовремя (таймаут)");
            }

            var stdout = await stdoutTask;
            var stderr = await stderrTask;
            return new GitResult(proc.ExitCode, stdout, stderr);
        }
        finally { proc.Dispose(); }
    }

    // Переменная, запрещающая git необязательные блокировки. Именно env, а не глобальный
    // флаг --no-optional-locks: оба появились в git 2.15, но старый git неизвестную
    // переменную молча проигнорирует, а неизвестный флаг уронит команду.
    internal const string OptionalLocksEnv = "GIT_OPTIONAL_LOCKS";

    // Запуск ЗАВЕДОМО читающей команды. Без запрета `git status`/`diff` вправе взять
    // .git/index.lock и переписать индекс (stat-cache, untrackedCache, fsmonitor) — а
    // ретранслятор чтения (ADR-016 §5) обязан не писать в репозиторий по построению.
    // Read-only помечается здесь, на месте вызова, а не угадывается по args[0]: внутри
    // write-операций те же ls-files/rev-parse идут обычным RunAsync под семафором.
    private Task<GitResult> RunReadAsync(
        string? ownerId, string root, IReadOnlyList<string> args,
        string? stdin = null,
        int timeoutMs = DefaultTimeoutMs, CancellationToken ct = default) =>
        RunAsync(ownerId, root, args, stdin: stdin,
            env: new Dictionary<string, string> { [OptionalLocksEnv] = "0" },
            timeoutMs: timeoutMs, ct: ct);

    // Бросает GitCommandException, если git завершился с ошибкой.
    private async Task<GitResult> RunOkAsync(
        string? ownerId, string root, IReadOnlyList<string> args,
        string? stdin = null, IReadOnlyDictionary<string, string>? env = null,
        int timeoutMs = DefaultTimeoutMs, CancellationToken ct = default)
    {
        var r = await RunAsync(ownerId, root, args, stdin, env: env, timeoutMs: timeoutMs, ct: ct);
        if (!r.Ok)
            throw new GitCommandException(FirstLine(r.Stderr) ?? "git завершился с ошибкой");
        return r;
    }

    // ---------- Чтение (без блокировки) ----------

    public async Task<GitStatusDto> StatusAsync(string? ownerId, string root, CancellationToken ct = default)
    {
        var dto = await StatusPathsAsync(ownerId, root, ct);
        if (!dto.IsRepo) return dto;

        // Обогащаем статистикой строк (+N/−M) только отслеживаемые файлы (суммарно vs HEAD).
        // Untracked остаются с Added/Deleted = null — осознанно, см. комментарий NumstatAsync.
        var stats = await NumstatAsync(ownerId, root, ct);
        if (stats.Count == 0) return dto;
        return dto with
        {
            Staged = ApplyStats(dto.Staged, stats),
            Unstaged = ApplyStats(dto.Unstaged, stats),
        };
    }

    // Лёгкий статус — те же множества путей (staged/unstaged/untracked), но БЕЗ построчной
    // статистики: ровно один запуск `git status`. Для горячих путей вроде листинга файловой
    // панели (FileService.GetGitStatus), которому числа не нужны. Панель «Изменения»
    // продолжает звать полный StatusAsync.
    public async Task<GitStatusDto> StatusPathsAsync(string? ownerId, string root, CancellationToken ct = default)
    {
        if (!IsGitRepo(root))
            return new GitStatusDto(false, null, null, 0, 0, false, [], [], []);

        // -uall обязателен: без него git сворачивает неотслеживаемую папку в ОДНУ запись с
        // завершающим слешем (`.claude/`), а панель изменений рисует её как файл — клик по
        // такой записи уходил в files/content с путём папки и валил чтение (500).
        var r = await RunReadAsync(ownerId, root, ["status", "--porcelain=v2", "--branch", "-z", "-uall"], ct: ct);
        if (!r.Ok)
            return new GitStatusDto(false, null, null, 0, 0, false, [], [], []);
        var dto = ParsePorcelainV2(r.Stdout);

        // Признак linked worktree: в его корне `.git` — файл-ссылка (`gitdir: …`), а не папка.
        // Ставим ДО раннего return в StatusAsync, иначе worktree с чистым деревом (но
        // незапушенными коммитами) вернётся без флага, и UI покажет ветку вместо имени worktree.
        return dto with { IsWorktree = File.Exists(Path.Combine(root, ".git")) };
    }

    // Статистика строк по ОТСЛЕЖИВАЕМЫМ файлам: `git diff-index HEAD --numstat` (staged+unstaged
    // суммарно vs HEAD). Пустой репо/нет HEAD → пусто (не кидаем: файлы всё равно untracked).
    // Ключ словаря — путь файла (для rename — новый путь).
    // Неотслеживаемые файлы чисел не получают осознанно: раньше каждый замерялся своим
    // запуском `git diff --no-index` (до 200 процессов git на один вызов — секунды на
    // проектах без .gitignore, а листинг файловой панели дёргал StatusAsync на каждую
    // папку). Согласовано: у untracked цифры «+N/−M» не показываем, Added/Deleted = null —
    // штатное значение контракта GitFileChange (int?), фронт его переживает.
    private async Task<Dictionary<string, (int add, int del, bool binary)>> NumstatAsync(
        string? ownerId, string root, CancellationToken ct)
    {
        var map = new Dictionary<string, (int, int, bool)>();
        var tracked = await RunReadAsync(ownerId, root, ["diff-index", "-M", "--numstat", "-z", "HEAD"], ct: ct);
        if (tracked.Ok) ParseNumstatZ(tracked.Stdout, map);
        return map;
    }


    // Парсер `--numstat -z`: записи `add\tdel\tpath\0`; для rename — `add\tdel\t\0old\0new\0`
    // (пустой path в первом токене → следующие два токена old/new, ключ — new). Бинарь: add/del = «-».
    private static void ParseNumstatZ(string stdout, Dictionary<string, (int, int, bool)> map)
    {
        var tokens = stdout.Split('\0');
        int i = 0;
        while (i < tokens.Length)
        {
            var tok = tokens[i];
            if (tok.Length == 0) { i++; continue; }
            int tab1 = tok.IndexOf('\t');
            int tab2 = tab1 >= 0 ? tok.IndexOf('\t', tab1 + 1) : -1;
            if (tab2 < 0) { i++; continue; }
            var addS = tok[..tab1];
            var delS = tok[(tab1 + 1)..tab2];
            var path = tok[(tab2 + 1)..];
            string key;
            if (path.Length == 0)
            {
                // rename: old/new в следующих токенах, ключуем по новому пути
                key = i + 2 < tokens.Length ? tokens[i + 2] : "";
                i += 3;
            }
            else { key = path; i += 1; }
            if (key.Length == 0) continue;
            bool binary = addS == "-" || delS == "-";
            int add = binary || !int.TryParse(addS, out var a) ? 0 : a;
            int del = binary || !int.TryParse(delS, out var d) ? 0 : d;
            map[key] = (add, del, binary);
        }
    }

    // Проставить Added/Deleted файлам из словаря numstat (бинарь → null/null)
    private static List<GitFileChange> ApplyStats(
        IReadOnlyList<GitFileChange> files, Dictionary<string, (int add, int del, bool binary)> stats) =>
        files.Select(f => stats.TryGetValue(f.Path, out var s) && !s.binary
            ? f with { Added = s.add, Deleted = s.del }
            : f).ToList();

    // Дифф рабочего дерева — плюмбингом diff-files/diff-index, а не `git diff`: порцелан
    // при сравнении с деревом освежает stat-cache и переписывает .git/index, НЕ глядя на
    // GIT_OPTIONAL_LOCKS и --no-optional-locks (проверено на git 2.53). Плюмбинг индекс не
    // трогает, файл лишь с изменённым mtime в патч не попадает. `-M` у numstat сохраняет
    // детект переименований, который у порцелана включён по умолчанию.
    public async Task<string?> DiffFileAsync(string? ownerId, string root, string relPath, bool staged, CancellationToken ct = default)
    {
        if (!IsGitRepo(root)) return null;
        var spec = LiteralSpec(ValidateRel(root, relPath));
        string[] args = staged
            ? ["diff", "--cached", "--", spec]
            : ["diff-files", "-p", "--", spec];
        var r = await RunReadAsync(ownerId, root, args, ct: ct);
        if (r.Ok && !string.IsNullOrWhiteSpace(r.Stdout)) return r.Stdout;
        // Для нового (untracked) файла обычный diff пуст — показываем содержимое как добавление
        if (!staged)
        {
            var untracked = await RunReadAsync(ownerId, root,
                ["diff", "--no-index", "--", "/dev/null", relPath], ct: ct);
            if (!string.IsNullOrWhiteSpace(untracked.Stdout)) return untracked.Stdout;
        }
        return string.IsNullOrWhiteSpace(r.Stdout) ? null : r.Stdout;
    }

    // Diff файла vs HEAD: «что изменилось с последнего коммита». Сначала рабочее дерево
    // vs HEAD, пусто — фолбэк на индекс vs HEAD (только что `git add`, ещё не коммит).
    // Для FileService.GetDiff — сценарий «показать юзеру изменения в файле» (на UI
    // нужен полный унифицированный diff, а не per-commit выборка).
    public async Task<string?> DiffFileVsHeadAsync(string? ownerId, string root, string relPath, CancellationToken ct = default)
    {
        if (!IsGitRepo(root)) return null;
        var spec = LiteralSpec(ValidateRel(root, relPath));
        var head = await RunReadAsync(ownerId, root, ["diff-index", "-p", "HEAD", "--", spec], ct: ct);
        if (head.Ok && !string.IsNullOrWhiteSpace(head.Stdout)) return head.Stdout;
        var cached = await RunReadAsync(ownerId, root, ["diff", "--cached", "--", spec], ct: ct);
        return cached.Ok && !string.IsNullOrWhiteSpace(cached.Stdout) ? cached.Stdout : null;
    }

    // numstat по диапазону коммитов (since..HEAD) с фильтром по путям: для восстановления
    // статистики строк «как менялся файл между {sha} и HEAD». Формат сырого вывода
    // (<sha>\n<+N>\t<-N>\t<path> на коммит) сохраняем: потребитель парсит построчно,
    // без структурной перекодировки — иначе теряем точность (binary, rename).
    // Для DossierRecallService.GitLogNumstatAsync.
    public async Task<string?> LogNumstatRangeAsync(string? ownerId, string root, string since,
        IReadOnlyList<string> files, CancellationToken ct = default)
    {
        if (!IsGitRepo(root)) return null;
        ValidateRevision(since);
        var validated = files.Select(f => LiteralSpec(ValidateRel(root, f))).ToArray();
        var r = await RunReadAsync(ownerId, root,
            ["log", "--format=%H", "--numstat", $"{since}..HEAD", "--", .. validated], ct: ct);
        return r.Ok ? r.Stdout : null;
    }

    public async Task<IReadOnlyList<GitLogEntry>> LogAsync(string? ownerId, string root, int limit = 100, string? branch = null, CancellationToken ct = default)
    {
        if (!IsGitRepo(root)) return [];
        ValidateRevision(branch);
        // %x1f/%x1e — unit/record separators: subject может содержать что угодно
        var args = new List<string> { "log", "-n", limit.ToString(),
            "--pretty=format:%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%s%x1e" };
        if (!string.IsNullOrWhiteSpace(branch)) args.Add(branch);
        var r = await RunReadAsync(ownerId, root, args, ct: ct);
        return r.Ok ? ParseLog(r.Stdout) : [];
    }

    // Незапушенные коммиты (впереди upstream): `git log @{u}..HEAD`. Счастливый путь — один
    // запуск git. Ветка не отслеживает ничего (@{u} не резолвится) — фолбэк считает «чего нет
    // НИ НА ОДНОЙ ветке origin»: `log HEAD --not --remotes=origin`. Ступень с origin/<branch>
    // тут не годилась бы — новая ветка без upstream падает на несуществующем origin/<branch>,
    // а detached HEAD не даёт имени ветки вовсе, и обе ситуации проваливались в «весь HEAD»,
    // выдавая давно опубликованное за неотправленное. Origin не подключён вовсе — шаблон не
    // матчит ничего, и остаётся вся история ветки: без remote «неопубликовано» это и есть она,
    // иначе кнопка публикации не появилась бы никогда. Шаблон точный: `origin2` не цепляется.
    // Репозиторий без коммитов даёт пустой список: `log HEAD` там падает.
    public async Task<IReadOnlyList<GitLogEntry>> UnpushedLogAsync(string? ownerId, string root, int limit = 100, CancellationToken ct = default)
    {
        if (!IsGitRepo(root)) return [];
        if (await LogRangeAsync(ownerId, root, limit, ["@{u}..HEAD"], ct) is { } tracked) return tracked;
        return await LogRangeAsync(ownerId, root, limit, ["HEAD", "--not", "--remotes=origin"], ct) ?? [];
    }

    // Лог по диапазону ревизий; null — git отказал (диапазон не резолвится)
    private async Task<IReadOnlyList<GitLogEntry>?> LogRangeAsync(
        string? ownerId, string root, int limit, string[] range, CancellationToken ct)
    {
        var r = await RunReadAsync(ownerId, root,
            ["log", "-n", limit.ToString(),
             "--pretty=format:%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%s%x1e", .. range], ct: ct);
        return r.Ok ? ParseLog(r.Stdout) : null;
    }

    // История одного файла (--follow: переживает переименования). Путь буквальный
    // (LiteralSpec): «*», «?» и «[…]» не подсовывают историю чужого файла
    public async Task<IReadOnlyList<GitLogEntry>> FileLogAsync(string? ownerId, string root, string relPath, int limit = 100, CancellationToken ct = default)
    {
        if (!IsGitRepo(root)) return [];
        var spec = LiteralSpec(ValidateRel(root, relPath));
        var r = await RunReadAsync(ownerId, root,
            ["log", "--follow", "-n", limit.ToString(),
             "--pretty=format:%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%s%x1e", "--", spec], ct: ct);
        return r.Ok ? ParseLog(r.Stdout) : [];
    }

    public async Task<GitLogEntry?> LastCommitAsync(string? ownerId, string root, string relPath, CancellationToken ct = default) =>
        (await FileLogAsync(ownerId, root, relPath, 1, ct)).FirstOrDefault();

    // Число коммитов за последние days суток — знаменатель метрики охвата паспортами
    // (GET /dossiers). Без пути — весь HEAD через rev-list --count; с путём — история
    // одного файла через log --follow (переживает переименования, как FileLogAsync);
    // путь буквальный (LiteralSpec), «[ab].txt» не считает коммиты a.txt.
    // --since фильтрует по committer date. Не-репозиторий и любой сбой git — 0:
    // листинг паспортов не должен падать из-за метрики. Сюда же — путь, который
    // ValidateRel отвергает («.», «/», «..»): это не повод для 500 на GET /dossiers.
    public async Task<int> CountRecentCommitsAsync(
        string? ownerId, string root, int days, string? relPath = null, CancellationToken ct = default)
    {
        if (!IsGitRepo(root)) return 0;
        var since = "--since=" + DateTimeOffset.UtcNow.AddDays(-days)
            .ToString("yyyy-MM-ddTHH:mm:sszzz", CultureInfo.InvariantCulture);
        try
        {
            if (string.IsNullOrWhiteSpace(relPath))
            {
                var r = await RunReadAsync(ownerId, root, ["rev-list", "--count", since, "HEAD"], ct: ct);
                return r.Ok && int.TryParse(r.Stdout.Trim(), out var n) ? n : 0;
            }
            var log = await RunReadAsync(ownerId, root,
                ["log", "--follow", since, "--format=%H", "--", LiteralSpec(ValidateRel(root, relPath))], ct: ct);
            return log.Ok
                ? log.Stdout.Split('\n', StringSplitOptions.RemoveEmptyEntries).Length
                : 0;
        }
        catch (Exception ex) when (ex is UnauthorizedAccessException or GitCommandException)
        {
            logger?.LogDebug(ex, "CountRecentCommits: путь {Path} не посчитан", relPath);
            return 0;
        }
    }

    private static List<GitLogEntry> ParseLog(string stdout)
    {
        var list = new List<GitLogEntry>();
        foreach (var rec in stdout.Split('\x1e', StringSplitOptions.RemoveEmptyEntries))
        {
            var f = rec.Trim('\n', '\r').Split('\x1f');
            if (f.Length < 6) continue;
            if (!DateTimeOffset.TryParse(f[4], out var date)) continue;
            list.Add(new GitLogEntry(f[0], f[1], f[2], f[3], date, f[5]));
        }
        return list;
    }

    // Срез репозитория для гейта «можно ли выкатить как есть»: short HEAD (для журнала
    // выкатки) + список грязных путей. Два дешёвых вызова, без блокировки. Пустой репо
    // или сбой rev-parse → ShortHeadSha = null; сбой status → Error заполнен stderr'ом,
    // а DirtyPaths остаётся пустым — это «команда не выполнилась», а не «дерево чистое»,
    // и DeployHost обязан различать эти два состояния (иначе гейт грязного дерева
    // пропустит выкатку с битым .git, локом или диском). Строка porcelain — «XY путь»:
    // статус фиксированной ширины 2 + пробел. Переименование приходит как «old -> new» —
    // оставляем как есть, читать это человеку.
    public async Task<GitRepoSnapshot> RepoSnapshotAsync(string? ownerId, string root, CancellationToken ct = default)
    {
        if (!IsGitRepo(root)) return new GitRepoSnapshot(null, [], null);
        var status = await RunReadAsync(ownerId, root, ["status", "--porcelain"], ct: ct);
        if (!status.Ok)
            return new GitRepoSnapshot(null, [], FirstLine(status.Stderr) ?? "git status --porcelain завершился с ошибкой");
        var dirty = ParseDirty(status.Stdout);
        var head = await RunReadAsync(ownerId, root, ["rev-parse", "--short", "HEAD"], ct: ct);
        var sha = head.Ok && head.Stdout.Length > 0 ? head.Stdout.Trim() : null;
        return new GitRepoSnapshot(sha, dirty, null);
    }

    // «ancestorSha» — предок «revOrSha» (merge-base --is-ancestor). Используется для
    // достижимости коммита паспорта от текущего HEAD. Несуществующий объект даёт exit 1
    // (= false), таймаут/сеть — GitCommandException: на нём возвращаем true, ложный отказ
    // безопаснее ложного слияния двух паспортов (конвенция DossierCaptureService).
    // Валидация ревизий под try: некорректный ввод — тоже GitCommandException, и наружу
    // он уходить не должен, иначе вызывающий получит «не удалось» вместо безопасного true.
    public async Task<bool> IsAncestorAsync(string? ownerId, string root, string ancestorSha, string revOrSha, CancellationToken ct = default)
    {
        if (!IsGitRepo(root)) return true;
        try
        {
            ValidateRevision(ancestorSha);
            ValidateRevision(revOrSha);
            var r = await RunReadAsync(ownerId, root, ["merge-base", "--is-ancestor", ancestorSha, revOrSha], ct: ct);
            return r.Ok;
        }
        catch (GitCommandException ex)
        {
            logger?.LogDebug(ex, "IsAncestor: git merge-base --is-ancestor {Ancestor} {Rev} не удался", ancestorSha, revOrSha);
            return true;
        }
    }

    // Строгий вариант IsAncestorAsync для решений об УДАЛЕНИИ: любой сбой (не репозиторий,
    // плохая ревизия, таймаут) — false. Нестрогий отвечает true «на всякий случай», и для
    // «ветка влита, можно снести worktree» это было бы ровно обратное.
    public async Task<bool> IsAncestorStrictAsync(string? ownerId, string root, string ancestorSha, string revOrSha, CancellationToken ct = default)
    {
        if (!IsGitRepo(root)) return false;
        try
        {
            ValidateRevision(ancestorSha);
            ValidateRevision(revOrSha);
            var r = await RunReadAsync(ownerId, root, ["merge-base", "--is-ancestor", ancestorSha, revOrSha], ct: ct);
            return r.Ok;
        }
        catch (GitCommandException) { return false; }
    }

    // Сводка изменений коммита (--stat) — снапшот diff'а в паспорт. Ошибка → пустая строка:
    // листинг паспорта не должен падать из-за метрики diff'а, как и CountRecentCommitsAsync.
    public async Task<string> CommitStatAsync(string? ownerId, string root, string sha, CancellationToken ct = default)
    {
        if (!IsGitRepo(root) || !IsValidSha(sha)) return "";
        try
        {
            var r = await RunReadAsync(ownerId, root, ["show", "--stat", "--pretty=format:", sha], ct: ct);
            return r.Ok ? r.Stdout.Trim() : "";
        }
        catch (GitCommandException ex)
        {
            logger?.LogDebug(ex, "CommitStat: git show --stat {Sha} не удался", sha);
            return "";
        }
    }

    // Число родителей коммита — надёжный признак merge (2+), в отличие от текста subject.
    // %P — родительские sha через пробел. Ошибка → 1 (обычный): ложный merge-фильтр безопаснее
    // потери коммита (конвенция DossierCaptureService).
    //
    // ПОВЕДЕНЧЕСКИЙ ФИКС относительно старого DossierCaptureService.GetParentCountAsync:
    // там стоял «r.Stdout.Split(' ')» без Trim, и на root-коммите git отдаёт «\n» — Split
    // давал массив из одного пустого элемента и метод возвращал 1 вместо корректного 0.
    // Здесь — Trim перед Split, поэтому root-коммит даёт 0. Наблюдаемое поведение прода не
    // меняется: единственный потребитель (ShouldSkipCommit) трактует 0 и 1 одинаково,
    // но семантика «merge vs не-merge» теперь корректна с самого первого коммита.
    public async Task<int> ParentCountAsync(string? ownerId, string root, string sha, CancellationToken ct = default)
    {
        if (!IsGitRepo(root) || !IsValidSha(sha)) return 1;
        try
        {
            var r = await RunReadAsync(ownerId, root, ["show", "-s", "--format=%P", sha], ct: ct);
            if (!r.Ok) return 1;
            // git всегда печатает трейлинг-перевод строки: для root-коммита stdout = "\n",
            // и без Trim Split даст 1 лишний элемент. CommitStatAsync использует тот же
            // приём (Trim) — единый подход к хвостовому \n.
            return r.Stdout.Trim().Split(' ', StringSplitOptions.RemoveEmptyEntries).Length;
        }
        catch (GitCommandException ex)
        {
            logger?.LogDebug(ex, "ParentCount: git show {Sha} не удался", sha);
            return 1;
        }
    }

    // Парсер «грязных» путей из porcelain-вывода status: «XY путь», «?? путь», «R old -> new».
    // Префикс XY (или ??) — фиксированной ширины 2 + пробел (= 3 символа), дальше путь.
    internal static IReadOnlyList<string> ParseDirty(string stdout) =>
        [.. stdout.Split('\n', StringSplitOptions.RemoveEmptyEntries)
            .Select(l => l.TrimEnd('\r'))
            .Where(l => l.Length > 3)
            .Select(l => l[3..].Trim())
            .Where(p => p.Length > 0)];

    // sha валидируем формально (hex 6-40) — защита от передачи опций/ссылок вместо хеша
    private static bool IsValidSha(string sha) =>
        sha.Length is >= 6 and <= 40 && sha.All(c => c is (>= '0' and <= '9') or (>= 'a' and <= 'f') or (>= 'A' and <= 'F'));

    // Ревизия из пользовательского ввода (ветка/тег/sha) перед попаданием в argv. ArgumentList
    // защищает от shell-инъекции, но НЕ от инъекции опции: элемент argv, начинающийся с «-»,
    // git разбирает как ФЛАГ — «--output=…» в git log перезаписывала произвольный файл мимо
    // SafeJoin и границ проекта (находка приёмки волны 3.1). Отвергаем всё, что не похоже на
    // ref по правилам git check-ref-format: ведущий «-», пробелы/управляющие, спецсимволы
    // ревизий (~ ^ : ? * [ \), «..» внутри. Имена веток (feature/x), теги, HEAD и sha проходят.
    private static void ValidateRevision(string? rev)
    {
        if (string.IsNullOrWhiteSpace(rev)) return;
        if (rev.Length > 255
            || rev[0] == '-'
            || rev.Contains("..", StringComparison.Ordinal)
            || rev.Any(c => char.IsControl(c) || c is ' ' or '~' or '^' or ':' or '?' or '*' or '[' or '\\'))
            throw new GitCommandException(
                $"Некорректная ревизия «{rev}»: ожидается имя ветки/тега или sha без опций");
    }

    // Пути файлов, затронутых ОДНИМ коммитом (git show --name-only) — якорение паспортов
    // (DossierCaptureService). Оговорка: на merge-коммите --name-only файлов не печатает
    // (дифф к родителям неоднозначен) — его пути в выдачу не попадают. Для диапазона
    // ревизий — ChangedFilePathsBetweenAsync (диапазонный diff, merge не слепой).
    public async Task<IReadOnlyList<string>> ChangedFilePathsAsync(
        string? ownerId, string root, string sha, CancellationToken ct = default)
    {
        if (!IsGitRepo(root)) return [];
        var r = await RunReadAsync(ownerId, root, ["show", "--name-only", "--pretty=format:", sha], ct: ct);
        if (!r.Ok) return [];
        return [.. r.Stdout
            .Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            .Distinct()];
    }

    // Пути файлов, изменённых МЕЖДУ двумя ревизиями (git diff --name-only old new), — детект
    // коммита для атрибуции файлов чатам (CommitAttributionService). Именно диапазонный diff,
    // а не git show по old..new: show обходит КАЖДЫЙ коммит диапазона (статус сразу после
    // большого pull упирался бы в таймаут) и слеп на merge-коммитах. null — дифф не построить
    // (old больше не существует: переписанная история, добитая gc) — вызывающий решает,
    // ретраить ли; пустой список — различий нет. Таймаут длиннее дефолта: дифф большого pull.
    public async Task<IReadOnlyList<string>?> ChangedFilePathsBetweenAsync(
        string? ownerId, string root, string oldSha, string newSha, CancellationToken ct = default)
    {
        if (!IsGitRepo(root) || !IsValidSha(oldSha) || !IsValidSha(newSha)) return null;
        var r = await RunReadAsync(ownerId, root, ["diff", "--name-only", oldSha, newSha],
            timeoutMs: 30_000, ct: ct);
        if (!r.Ok) return null;
        return [.. r.Stdout
            .Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)];
    }

    public async Task<GitCommitDetail?> CommitDetailAsync(string? ownerId, string root, string sha, CancellationToken ct = default)
    {
        if (!IsGitRepo(root) || !IsValidSha(sha)) return null;
        var meta = await RunReadAsync(ownerId, root,
            ["show", "--no-patch", "--format=%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%s%x1f%b", sha], ct: ct);
        if (!meta.Ok) return null;
        var f = meta.Stdout.TrimEnd('\n', '\r').Split('\x1f');
        if (f.Length < 7 || !DateTimeOffset.TryParse(f[4], out var date)) return null;

        // Список файлов коммита: -m + --first-parent, чтобы merge-коммиты тоже давали дифф к первому родителю
        var names = await RunReadAsync(ownerId, root,
            ["show", "--name-status", "--format=", "--first-parent", "-m", sha], ct: ct);
        var files = new List<GitFileChange>();
        foreach (var line in names.Stdout.Split('\n', StringSplitOptions.RemoveEmptyEntries))
        {
            var parts = line.Trim('\r').Split('\t');
            if (parts.Length < 2) continue;
            var status = parts[0].Trim();
            if (status.Length == 0) continue;
            // R100/C75 → R/C с oldPath
            if ((status[0] == 'R' || status[0] == 'C') && parts.Length >= 3)
                files.Add(new GitFileChange(parts[2], status[0].ToString(), parts[1]));
            else
                files.Add(new GitFileChange(parts[1], status[0].ToString()));
        }

        // Статистика строк файлов коммита (+N/−M)
        var stat = await RunReadAsync(ownerId, root,
            ["show", "--numstat", "--format=", "--first-parent", "-m", "-z", sha], ct: ct);
        if (stat.Ok)
        {
            var stats = new Dictionary<string, (int, int, bool)>();
            ParseNumstatZ(stat.Stdout, stats);
            if (stats.Count > 0) files = ApplyStats(files, stats);
        }
        return new GitCommitDetail(f[0], f[1], f[2], f[3], date, f[5], f[6].Trim(), files);
    }

    public async Task<string?> CommitFileDiffAsync(string? ownerId, string root, string sha, string relPath, CancellationToken ct = default)
    {
        if (!IsGitRepo(root) || !IsValidSha(sha)) return null;
        var spec = LiteralSpec(ValidateRel(root, relPath));
        var r = await RunReadAsync(ownerId, root,
            ["show", "--format=", "--first-parent", "-m", sha, "--", spec], ct: ct);
        return r.Ok && !string.IsNullOrWhiteSpace(r.Stdout) ? r.Stdout : null;
    }

    public async Task<IReadOnlyList<GitBranchInfo>> BranchesAsync(string? ownerId, string root, CancellationToken ct = default)
    {
        if (!IsGitRepo(root)) return [];
        // %00 — NUL-разделитель полей внутри строки ветки
        var r = await RunReadAsync(ownerId, root,
            ["branch", "--format=%(HEAD)%00%(refname:short)%00%(upstream:short)"], ct: ct);
        if (!r.Ok) return [];

        var list = new List<GitBranchInfo>();
        foreach (var line in r.Stdout.Split('\n', StringSplitOptions.RemoveEmptyEntries))
        {
            var f = line.Trim('\r').Split('\0');
            if (f.Length < 2) continue;
            var current = f[0].Trim() == "*";
            var name = f[1];
            var upstream = f.Length > 2 && !string.IsNullOrWhiteSpace(f[2]) ? f[2] : null;
            if (!string.IsNullOrWhiteSpace(name)) list.Add(new GitBranchInfo(name, current, upstream));
        }
        return list;
    }

    // Текущая ветка (HEAD) корня: git symbolic-ref --short HEAD. В отличие от `git branch`
    // работает и до первого коммита; null — detached HEAD, не репо или сбой git.
    public async Task<string?> CurrentBranchAsync(string? ownerId, string root, CancellationToken ct = default)
    {
        if (!IsGitRepo(root)) return null;
        var r = await RunReadAsync(ownerId, root, ["symbolic-ref", "--short", "HEAD"], ct: ct);
        if (!r.Ok) return null;
        var name = r.Stdout.Trim();
        return string.IsNullOrWhiteSpace(name) ? null : name;
    }

    // ---------- Запись (под per-repo семафором) ----------

    public Task StageAsync(string? ownerId, string root, string relPath, CancellationToken ct = default) =>
        WriteOp(ownerId, root, ["add", "--", LiteralSpec(ValidateRel(root, relPath))], ct: ct);

    public Task UnstageAsync(string? ownerId, string root, string relPath, CancellationToken ct = default) =>
        WriteOp(ownerId, root, ["restore", "--staged", "--", LiteralSpec(ValidateRel(root, relPath))], ct: ct);

    public Task StageAllAsync(string? ownerId, string root, CancellationToken ct = default) =>
        WriteOp(ownerId, root, ["add", "-A"], ct: ct);

    // Откат правок файла к HEAD (теряет несохранённые изменения — вызывающий гейтит опасность).
    // Откат ОДНОГО файла. Для отслеживаемого — вернуть содержимое из HEAD; для нового
    // (untracked) вернуть нечего, его откат — удаление. Раньше здесь был только
    // checkout HEAD --, и на новом файле git отвечал «pathspec did not match», а
    // пользователь видел лишь то, что кнопка «Отменить» ничего не делает.
    public async Task DiscardAsync(string? ownerId, string root, string relPath, CancellationToken ct = default)
    {
        var rel = LiteralSpec(ValidateRel(root, relPath));
        var sem = LockFor(root);
        await sem.WaitAsync(ct);
        try
        {
            // Пустой вывод ls-files = файл git-у неизвестен
            var tracked = await RunAsync(ownerId, root, ["ls-files", "--", rel], ct: ct);
            if (string.IsNullOrWhiteSpace(tracked.Stdout))
                // -f обязательно (иначе clean откажется), -d — если это новая папка.
                // .gitignore уважается: игнорируемое чистится только с -x, его не даём
                await RunOkAsync(ownerId, root, ["clean", "-fd", "--", rel], ct: ct);
            else
                await RunOkAsync(ownerId, root, ["checkout", "HEAD", "--", rel], ct: ct);
        }
        finally { sem.Release(); }
    }

    // Откат ВСЕХ изменений рабочего дерева: отслеживаемые (индекс+дерево) к HEAD +
    // удаление неотслеживаемых файлов/папок (clean -fd уважает .gitignore — сборки/артефакты
    // не трогаем). Оба шага под одним локом. Вызывающий гейтит опасность подтверждением.
    public async Task DiscardAllAsync(string? ownerId, string root, CancellationToken ct = default)
    {
        var sem = LockFor(root);
        await sem.WaitAsync(ct);
        try
        {
            // reset --hard: отслеживаемые (индекс+дерево, включая staged-new) к HEAD;
            // clean -fd: удалить оставшиеся неотслеживаемые файлы/папки
            await RunOkAsync(ownerId, root, ["reset", "--hard", "HEAD"], ct: ct);
            await RunOkAsync(ownerId, root, ["clean", "-fd"], ct: ct);
        }
        finally { sem.Release(); }
    }

    // Зернистый stage: патч (целый хунк или синтезированный из выбранных строк) — через stdin,
    // в индекс без изменения рабочего дерева. --recount: фронт мог пересчитать заголовки неточно.
    public async Task StageHunkAsync(string? ownerId, string root, string patch, CancellationToken ct = default)
    {
        var sem = LockFor(root);
        await sem.WaitAsync(ct);
        try { await RunOkAsync(ownerId, root, ["apply", "--cached", "--recount", "--whitespace=nowarn", "-"], stdin: patch, ct: ct); }
        finally { sem.Release(); }
    }

    public async Task UnstageHunkAsync(string? ownerId, string root, string patch, CancellationToken ct = default)
    {
        var sem = LockFor(root);
        await sem.WaitAsync(ct);
        try { await RunOkAsync(ownerId, root, ["apply", "--cached", "--reverse", "--recount", "--whitespace=nowarn", "-"], stdin: patch, ct: ct); }
        finally { sem.Release(); }
    }

    // ---------- Stash ----------

    public async Task<IReadOnlyList<GitStashEntry>> StashListAsync(string? ownerId, string root, CancellationToken ct = default)
    {
        if (!IsGitRepo(root)) return [];
        var r = await RunReadAsync(ownerId, root, ["stash", "list", "--format=%gd%x1f%s%x1f%cI"], ct: ct);
        if (!r.Ok) return [];
        var list = new List<GitStashEntry>();
        foreach (var line in r.Stdout.Split('\n', StringSplitOptions.RemoveEmptyEntries))
        {
            var f = line.Trim('\r').Split('\x1f');
            if (f.Length < 3) continue;
            DateTimeOffset.TryParse(f[2], out var date);
            list.Add(new GitStashEntry(list.Count, f[1], date));
        }
        return list;
    }

    // Файлы отложенного (stash@{index}) — дифф стэша к его родителю. Аналог CommitDetailAsync,
    // но для стэша: --include-untracked, т.к. пушим стэши с ним (иначе новые файлы не видны).
    public async Task<IReadOnlyList<GitFileChange>> StashShowAsync(string? ownerId, string root, int index, CancellationToken ct = default)
    {
        if (!IsGitRepo(root) || index < 0) return [];
        var stashRef = $"stash@{{{index}}}";
        var names = await RunReadAsync(ownerId, root,
            ["stash", "show", "--name-status", "--include-untracked", stashRef], ct: ct);
        if (!names.Ok) return [];
        var files = new List<GitFileChange>();
        foreach (var line in names.Stdout.Split('\n', StringSplitOptions.RemoveEmptyEntries))
        {
            var parts = line.Trim('\r').Split('\t');
            if (parts.Length < 2) continue;
            var status = parts[0].Trim();
            if (status.Length == 0) continue;
            if ((status[0] == 'R' || status[0] == 'C') && parts.Length >= 3)
                files.Add(new GitFileChange(parts[2], status[0].ToString(), parts[1]));
            else
                files.Add(new GitFileChange(parts[1], status[0].ToString()));
        }
        // Статистика строк (+N/−M); при неудаче — просто список файлов без чисел
        var stat = await RunReadAsync(ownerId, root,
            ["stash", "show", "--numstat", "--include-untracked", "-z", stashRef], ct: ct);
        if (stat.Ok)
        {
            var stats = new Dictionary<string, (int, int, bool)>();
            ParseNumstatZ(stat.Stdout, stats);
            if (stats.Count > 0) files = ApplyStats(files, stats);
        }
        return files;
    }

    public Task StashPushAsync(string? ownerId, string root, string? message, CancellationToken ct = default) =>
        WriteOp(ownerId, root,
            string.IsNullOrWhiteSpace(message)
                ? ["stash", "push", "--include-untracked"]
                : ["stash", "push", "--include-untracked", "-m", message],
            ct: ct);

    public Task StashPopAsync(string? ownerId, string root, int index, CancellationToken ct = default) =>
        WriteOp(ownerId, root, ["stash", "pop", $"stash@{{{index}}}"], ct: ct);

    // Удаление стэша необратимо — вызывающий гейтит подтверждением
    public Task StashDropAsync(string? ownerId, string root, int index, CancellationToken ct = default) =>
        WriteOp(ownerId, root, ["stash", "drop", $"stash@{{{index}}}"], ct: ct);

    // ---------- Revert (безопасная отмена — новый коммит, история не переписывается) ----------

    public async Task RevertCommitAsync(string? ownerId, string root, string sha, CancellationToken ct = default)
    {
        if (!IsValidSha(sha)) throw new GitCommandException("Некорректный sha");
        var sem = LockFor(root);
        await sem.WaitAsync(ct);
        try
        {
            var r = await RunAsync(ownerId, root, ["revert", "--no-edit", sha], ct: ct);
            if (!r.Ok)
            {
                // Конфликт — откатываем попытку, дерево остаётся чистым
                await RunAsync(ownerId, root, ["revert", "--abort"], ct: ct);
                throw new GitCommandException(FirstLine(r.Stderr) ?? "Не удалось откатить коммит (конфликт)");
            }
        }
        finally { sem.Release(); }
    }

    // Содержимое файла в конкретной версии (git show sha:path); null — нет файла/бинарь
    public async Task<string?> FileAtCommitAsync(string? ownerId, string root, string sha, string relPath, CancellationToken ct = default)
    {
        if (!IsGitRepo(root) || !IsValidSha(sha)) return null;
        ValidateRel(root, relPath);
        var spec = relPath.Replace('\\', '/');
        var r = await RunReadAsync(ownerId, root, ["show", $"{sha}:{spec}"], ct: ct);
        if (!r.Ok) return null;
        // Бинарь не показываем как текст
        return r.Stdout.Contains('\0') ? null : r.Stdout;
    }

    // Содержимое файла из ветки ПО ИМЕНИ: tip refs/heads/<ветка> → его коммент → тот же
    // show, что у FileAtCommitAsync. Запасной путь для чтения, когда рабочего дерева уже
    // нет, а файл остался в коммите ветки, пока жива сама ветка (FS-B2: worktree снесли
    // после мержа или отказа от ветки). Статус различает исходы для ручки: «ветки нет»,
    // «файла в ветке нет», «бинарь» — FileAtCommitAsync для этого не годится: он сводит
    // отсутствие файла и бинарь к одному null.
    // Имя ветки берётся из записи задачи, от клиента не принимается: ref собираем сами
    // («refs/heads/» + ValidateRevision имени) — иначе «--upload-pack=x» git прочёл бы как
    // флаг, а «a..b» и «../x» — как диапазон ревизий. Валидация — до любого запуска git.
    // Гонка «ветку снесли между rev-parse и show» закрыта самим порядком: show идёт по
    // резолвленному sha (объект живёт и без рефа), несуществующий ref в него попасть не
    // может — отказа 500 нет по построению. Читающий запуск и таймаут — как у FileAtCommitAsync.
    public async Task<GitBranchFile> FileAtBranchAsync(
        string? ownerId, string root, string branch, string relPath, CancellationToken ct = default)
    {
        if (!IsGitRepo(root)) return new GitBranchFile(GitBranchFileStatus.Missing);
        ValidateRevision(branch);
        ValidateRel(root, relPath);
        var fullRef = "refs/heads/" + branch;
        GitResult show;
        try
        {
            var probe = await RunReadAsync(ownerId, root, ["rev-parse", "--verify", "--quiet", fullRef], ct: ct);
            var sha = probe.Stdout.Trim();
            // Тот же признак «рефа нет», что у LocalTipAsync: --verify --quiet на отсутствующий
            // реф — exit 1 и пустой stdout; без --verify rev-parse эхом вернул бы имя как
            // свободный аргумент, поэтому ещё и IsValidSha.
            if (!probe.Ok || !IsValidSha(sha)) return new GitBranchFile(GitBranchFileStatus.BranchDeleted);
            show = await RunReadAsync(ownerId, root, ["show", $"{sha}:{relPath.Replace('\\', '/')}"], ct: ct);
        }
        catch (GitCommandException ex)
        {
            // Незапуск/таймаут git — не статус файла: обычный 404, не 500 (тот же приём,
            // что у RefExistsAsync: «незапуск — не ошибка статуса»)
            logger?.LogWarning(ex, "FileAtBranch: git-чтение {Ref}:{Path} не удалась (root='{Root}')", fullRef, relPath, root);
            return new GitBranchFile(GitBranchFileStatus.Missing);
        }
        if (!show.Ok) return new GitBranchFile(GitBranchFileStatus.Missing); // файла в этом коммите нет
        // Бинарь не показываем как текст (тот же признак, что у FileAtCommitAsync)
        return show.Stdout.Contains('\0')
            ? new GitBranchFile(GitBranchFileStatus.Binary)
            : new GitBranchFile(GitBranchFileStatus.Found, show.Stdout);
    }

    // Вернуть файл к версии из коммита (рабочее дерево; фиксацию решает вызывающий)
    public async Task RestoreFileFromCommitAsync(string? ownerId, string root, string sha, string relPath, CancellationToken ct = default)
    {
        if (!IsValidSha(sha)) throw new GitCommandException("Некорректный sha");
        var spec = LiteralSpec(ValidateRel(root, relPath));
        var sem = LockFor(root);
        await sem.WaitAsync(ct);
        try { await RunOkAsync(ownerId, root, ["checkout", sha, "--", spec], ct: ct); }
        finally { sem.Release(); }
    }

    // ---------- Blame ----------

    public async Task<IReadOnlyList<GitBlameLine>> BlameAsync(string? ownerId, string root, string relPath, CancellationToken ct = default)
    {
        if (!IsGitRepo(root)) return [];
        ValidateRel(root, relPath);
        var r = await RunReadAsync(ownerId, root, ["blame", "--line-porcelain", "--", relPath], timeoutMs: 30_000, ct: ct);
        if (!r.Ok) throw new GitCommandException(FirstLine(r.Stderr) ?? "blame не удался");

        var lines = new List<GitBlameLine>();
        string sha = "", author = "";
        DateTimeOffset date = default;
        foreach (var raw in r.Stdout.Split('\n'))
        {
            var line = raw.TrimEnd('\r');
            if (line.Length == 0) continue;
            if (line[0] == '\t')
            {
                lines.Add(new GitBlameLine(lines.Count + 1, sha, sha.Length >= 7 ? sha[..7] : sha, author, date, line[1..]));
            }
            else if (line.StartsWith("author "))
                author = line["author ".Length..];
            else if (line.StartsWith("author-time "))
            {
                if (long.TryParse(line["author-time ".Length..], out var unix))
                    date = DateTimeOffset.FromUnixTimeSeconds(unix);
            }
            else
            {
                // Заголовок записи: "<40-hex sha> <строка-в-оригинале> <строка-в-файле> [<кол-во>]"
                var first = line.Split(' ')[0];
                if (first.Length == 40 && IsValidSha(first)) sha = first;
            }
        }
        return lines;
    }

    // author (S3-1) — человек-автор коммита: тогда git берёт автора из env GIT_AUTHOR_*,
    // а коммиттер остаётся прежний (конфиг репозитория — GIT_COMMITTER_* не ставим). Без автора
    // — ровно как раньше: ни env, ни трейлера. Параметр после ct сознательно: все существующие
    // вызовы должны оставаться валидными без правки, включая позиционный
    // (DeviceAgent/Composition/LocalApi.cs передаёт amend и ct позиционно).
    // paths (S3-3) — коммит только этих путей (pathspec), StageAll не нужен; пустой результат —
    // коммитить было нечего.
    public async Task<string> CommitAsync(
        string? ownerId, string root, string message, bool amend = false,
        CancellationToken ct = default, GitCommitAuthor? author = null,
        IReadOnlyList<string>? paths = null)
    {
        var sem = LockFor(root);
        await sem.WaitAsync(ct);
        try
        {
            // Сообщение — через stdin (-F -), не в argv: избегаем экранирования кавычек/переводов строк
            var args = new List<string> { "commit", "-F", "-" };
            if (amend) args.Add("--amend");
            if (paths is not null)
            {
                // Коммит ТОЛЬКО перечисленных путей (S3-3): сначала в индекс идут именно они
                // (новые файлы без add в --only не попали бы), потом `commit --only -- пути`
                // игнорирует всё остальное, что лежит в индексе (staged агента). Всё под
                // одним замком репозитория; пути, где нечего коммитить (содержимое совпало с
                // HEAD, создан и удалён до коммита), отсеиваются — иначе `add` по несовпавшему
                // pathspec валит весь вызов. Нечего коммитить вовсе — пустая строка вместо sha.
                var specs = new List<string>();
                foreach (var p in paths)
                {
                    var spec = LiteralSpec(ValidateRel(root, p));
                    var st = await RunAsync(ownerId, root, ["status", "--porcelain", "--", spec], ct: ct);
                    if (st.Ok && !string.IsNullOrWhiteSpace(st.Stdout)) specs.Add(spec);
                }
                if (specs.Count == 0) return "";
                await RunOkAsync(ownerId, root, ["add", "-A", "--", .. specs], ct: ct);
                args.Add("--only");
                args.Add("--");
                args.AddRange(specs);
            }
            var body = message;
            IReadOnlyDictionary<string, string>? authorEnv = null;
            if (author is not null)
            {
                // Идентичность автора — env-подменой на вызов, по образцу WriteSnapshotAsync:
                // без этого конфигурационный user.name/user.email репозитория ушёл бы в
                // коммит, и человек в истории коммитов не появился бы.
                authorEnv = new Dictionary<string, string>
                {
                    ["GIT_AUTHOR_NAME"] = author.DisplayName,
                    ["GIT_AUTHOR_EMAIL"] = $"{author.Username}@users.invalid",
                };
                body = WithUserTrailer(message, author.UserId);
            }
            await RunOkAsync(ownerId, root, args, stdin: body, env: authorEnv, ct: ct);
            var head = await RunAsync(ownerId, root, ["rev-parse", "HEAD"], ct: ct);
            return head.Stdout.Trim();
        }
        finally { sem.Release(); }
    }

    // Строка `CCS-User:` в начале строки — тот же формат, что читает разбор чужих трейлеров
    // (CommitTrailers: `^CCS-Session:`), поэтому и проверка дубля — по началу строки, а не
    // по вхождению в текст: «CCS-User:» внутри абзаца трейлером не является.
    private static readonly Regex UserTrailerLineRx = new(@"(?m)^CCS-User:", RegexOptions.Compiled);

    // Строка git-трейлера: `Токен: значение`. Токен — латинские буквы, цифры и дефис;
    // пробел после двоеточия не обязателен. Так же, как определяет git (пробы
    // `git interpret-trailers --parse` на git 2.53: «Key:value» — трейлер, «Key:» — трейлер).
    private static readonly Regex TrailerLineRx = new(@"^[A-Za-z0-9-]+:.*$", RegexOptions.Compiled);

    // Трейлер автора — в конец тела. Если в сообщении уже есть строка `CCS-User:`,
    // не добавляем: источник правды о человеке — существующий трейлер, ровно один.
    private static string WithUserTrailer(string message, string userId) =>
        UserTrailerLineRx.IsMatch(message) ? message : AppendTrailerBlock(message, $"CCS-User: {userId}");

    // Дописать серверные трейлерные строки в конец тела ОДНИМ блоком (S3-1b, ревью R-S3-1):
    // если тело уже заканчивается блоком трейлеров — дописываем в него одной строкой, иначе
    // отдельным абзацем через пустую строку. Отдельный абзац вывел бы существующие трейлеры
    // (Co-Authored-By, CCS-Session, CCS-Task) из блока — git читает трейлеры только в
    // последнем абзаце. Общая точка для всех, кто дописывает трейлеры к чужому сообщению
    // (здесь и AppendDossierTrailer у вызывающих из Main), — чтобы блок не рвался нигде.
    public static string AppendTrailerBlock(string message, string trailerLines)
    {
        var trimmed = message.TrimEnd();
        return EndsInTrailerBlock(trimmed)
            ? trimmed + "\n" + trailerLines
            : trimmed + "\n\n" + trailerLines;
    }

    // Блок трейлеров — непустой абзац после последней пустой строки, целиком из строк-
    // трейлеров. Пустая строка обязательна: одноабзацное сообщение (даже из одних
    // `Токен: значение`) git блока не видит — проба p2 на git 2.53. Пустые строки —
    // и состоящие из пробелов/табов: git разделяет абзацы и ими (пробы w1/w2).
    private static bool EndsInTrailerBlock(string message)
    {
        var lines = message.Split('\n');
        var start = -1;
        for (var i = lines.Length - 1; i >= 0; i--)
        {
            if (string.IsNullOrWhiteSpace(lines[i])) { start = i + 1; break; }
        }
        if (start < 0 || start >= lines.Length) return false;
        for (var i = start; i < lines.Length; i++)
        {
            if (!TrailerLineRx.IsMatch(lines[i])) return false;
        }
        return true;
    }

    public Task CheckoutAsync(string? ownerId, string root, string branch, CancellationToken ct = default)
    {
        ValidateRevision(branch);
        return WriteOp(ownerId, root, ["checkout", branch], ct: ct);
    }

    // ---------- Ветка-паспорт (generic plumbing через IGitRefSnapshotStore) ----------

    // Записать ПОЛНЫЙ снапшот файлов в произвольную ветку строго через плюминг:
    // hash-object -w → временный индекс (GIT_INDEX_FILE) → write-tree → commit-tree
    // → update-ref. Рабочее дерево, индекс и HEAD пользователя не затрагиваются:
    // ни переключения веток, ни временного worktree — цепочка идёт в том репозитории,
    // откуда вызвали (main или linked worktree). Первый коммит ветки — без родителя.
    // Реализация IGitRefSnapshotStore.WriteSnapshotAsync — generic plumbing, имя ветки
    // и идентичность коммита приходят от вызывающей вертикали (см. DossierBranch).
    public async Task<GitRefSnapshotResult> WriteSnapshotAsync(
        string? ownerId, string root, string fullRef,
        IReadOnlyList<GitSnapshotFile> files, string message, GitRefIdentity identity,
        CancellationToken ct = default)
    {
        if (!IsGitRepo(root)) throw new GitCommandException("Каталог не является git-репозиторием");
        ValidateRevision(fullRef);

        var identityEnv = new Dictionary<string, string>
        {
            ["GIT_AUTHOR_NAME"] = identity.AuthorName,
            ["GIT_AUTHOR_EMAIL"] = identity.AuthorEmail,
            ["GIT_COMMITTER_NAME"] = identity.CommitterName,
            ["GIT_COMMITTER_EMAIL"] = identity.CommitterEmail,
        };

        var sem = LockFor(root);
        await sem.WaitAsync(ct);
        try
        {
            // Tip ветки и его дерево. Отсутствующая ветка (--quiet, exit 1) — норма, это
            // первый экспорт. sha валидируем: rev-parse превращает опечатку в refname
            // в свободный аргумент и может «резолвнуть» её во что-то неожиданное.
            var tipRes = await RunAsync(ownerId, root, ["rev-parse", "--quiet", fullRef], ct: ct);
            var tipSha = tipRes.Stdout.Trim();
            string? tip = tipRes.Ok && IsValidSha(tipSha) ? tipSha : null;
            string? tipTree = null;
            if (tip is not null)
            {
                var treeRes = await RunAsync(ownerId, root,
                    ["rev-parse", "--quiet", $"{fullRef}^{{tree}}"], ct: ct);
                if (treeRes.Ok) tipTree = treeRes.Stdout.Trim();
            }

            // Временный индекс — в git-dir. --git-path возвращает путь в среде исполнения
            // git, поэтому его же отдаём в GIT_INDEX_FILE без транляций (для container-
            // пользователей это контейнерный путь, и он же валиден для контейнерного git).
            // Уникальное имя не нужно: лок per-root сериализует экспорты одного дерева,
            // а git-path разносит main и worktree в разные файлы. Перед цепочкой сносим
            // огрызок незавершённого запуска: update-index добавляет к существующему
            // индексу, и stale-записи утащили бы в дерево чужие файлы.
            var idxPath = (await RunOkAsync(ownerId, root,
                ["rev-parse", "--git-path", "index.refsnapshot-tmp"], ct: ct)).Stdout.Trim();
            var hostIdx = HostGitPath(ownerId, root, idxPath);
            try { File.Delete(hostIdx); } catch { /* файла нет — норма */ }
            var idxEnv = new Dictionary<string, string> { ["GIT_INDEX_FILE"] = idxPath };

            // Батчинг экспорта: прежде запускалось по ~2 git-процесса на файл
            // (hash-object --stdin + update-index), на 217 паспортах ~38 с. Теперь файлы
            // раскладываются во временную папку ВНУТРИ git-dir (git её не видит в status,
            // а маппинг container/local — тот же, что у индекса), блобы пишет один
            // hash-object -w --stdin-paths (пути из stdin, без лимита argv), индекс
            // собирается порциями update-index с несколькими --cacheinfo. Порции, а не
            // один вызов: строка аргументов процесса на Windows ограничена ~32К символов,
            // 5000 паспортов в один вызов не влезут (217 → ~4-5 вызовов вместо ~434).
            // --no-filters обязателен: пофайловый hash-object по умолчанию применяет
            // атрибуты (core.autocrlf, .gitattributes) — блобы разъехались бы с прежним
            // «сырым» содержимым из stdin, и то же дерево перестало бы совпадать с tip.
            var tmpPath = (await RunOkAsync(ownerId, root,
                ["rev-parse", "--git-path", "refsnapshot-export-tmp"], ct: ct)).Stdout.Trim();
            var hostTmp = HostGitPath(ownerId, root, tmpPath);
            try { Directory.Delete(hostTmp, recursive: true); } catch { /* папки нет — норма */ }
            Directory.CreateDirectory(hostTmp);
            var tmpPosix = tmpPath.Replace('\\', '/');

            try
            {
                // Раскладка: имена по порядковому индексу (чистый ASCII — безопасно для
                // stdin); исходные пути в git не участвуют, они уходят только в update-index.
                var utf8 = new UTF8Encoding(false);   // как прежний stdin: UTF-8 без BOM
                var stdinPaths = new StringBuilder();
                var rels = new List<string>(files.Count);
                for (var i = 0; i < files.Count; i++)
                {
                    rels.Add(ValidateRel(root, files[i].Path));
                    var tmpName = i.ToString("00000000", CultureInfo.InvariantCulture);
                    await File.WriteAllTextAsync(Path.Combine(hostTmp, tmpName), files[i].Content, utf8, ct);
                    stdinPaths.Append(tmpPosix).Append('/').Append(tmpName).AppendLine();
                }

                string[] shas = [];
                if (files.Count > 0)
                {
                    var blobs = await RunOkAsync(ownerId, root,
                        ["hash-object", "-w", "--no-filters", "--stdin-paths"],
                        stdin: stdinPaths.ToString(), timeoutMs: 60_000, ct: ct);
                    shas = blobs.Stdout.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
                    if (shas.Length != files.Count)
                        throw new GitCommandException(
                            $"hash-object вернул {shas.Length} блобов вместо {files.Count}");
                }

                // update-index чанками по бюджету символов аргументов
                const int argvBudget = 12_000;
                var chunk = new List<string>();
                var chunkLen = 0;
                for (var i = 0; i < shas.Length; i++)
                {
                    var entry = $"100644,{shas[i]},{rels[i]}";
                    if (chunk.Count > 0 && chunkLen + entry.Length > argvBudget)
                    {
                        await RunOkAsync(ownerId, root, BuildUpdateIndexArgs(chunk), env: idxEnv, ct: ct);
                        chunk.Clear();
                        chunkLen = 0;
                    }
                    chunk.Add(entry);
                    chunkLen += entry.Length;
                }
                if (chunk.Count > 0)
                    await RunOkAsync(ownerId, root, BuildUpdateIndexArgs(chunk), env: idxEnv, ct: ct);

                var tree = (await RunOkAsync(ownerId, root, ["write-tree"], env: idxEnv, ct: ct))
                    .Stdout.Trim();

                // Снапшот не изменился — новый коммит не создаём
                if (tip is not null && tree == tipTree)
                    return new GitRefSnapshotResult(false, tip);

                var commitArgs = new List<string> { "commit-tree", tree };
                if (tip is not null) commitArgs.AddRange(["-p", tip]);
                var commit = await RunOkAsync(ownerId, root, commitArgs,
                    stdin: message, env: identityEnv, ct: ct);
                var sha = commit.Stdout.Trim();

                // Старое значение передаём (tip или нулевой sha для создания) — это CAS:
                // параллельный экспорт из другого дерева того же репо не будет молча
                // перезаписан; проигравший получит ошибку git и повторит вызов.
                await RunOkAsync(ownerId, root,
                    ["update-ref", fullRef, sha, tip ?? new string('0', 40)], ct: ct);
                return new GitRefSnapshotResult(true, sha);
            }
            finally
            {
                // Чистим за собой; неудача удаления не критична: оба пути в git-dir (не
                // мусорят статус рабочего дерева), следующий запуск сносит их перед собой
                try { File.Delete(hostIdx); } catch { }
                try { Directory.Delete(hostTmp, recursive: true); } catch { }
            }
        }
        finally { sem.Release(); }
    }

    // Одна порция update-index временного индекса: несколько --cacheinfo за вызов.
    // Запись — форма «mode,sha,path» одним аргументом (документированная, неустаревшая).
    private static List<string> BuildUpdateIndexArgs(IReadOnlyList<string> entries)
    {
        var args = new List<string>(entries.Count * 2 + 2) { "update-index", "--add" };
        foreach (var e in entries) { args.Add("--cacheinfo"); args.Add(e); }
        return args;
    }

    // Путь из вывода git (--git-path) в хостовый: относительный резолвим от корня репо,
    // абсолютный живёт в среде исполнения (у container-пользователей — контейнерный) —
    // переводим через IPathMapper, чтобы File.Delete достал до файла на хосте.
    private string HostGitPath(string? ownerId, string root, string gitPath)
    {
        if (!Path.IsPathRooted(gitPath)) return Path.Combine(root, gitPath);
        try { return launchers.ForOwner(ownerId).Paths.ToHost(gitPath); }
        catch { return gitPath; /* вне маппинга — удалим best effort по сырому пути */ }
    }

    // Ручная публикация ветки-паспорта в origin — только по явной команде пользователя.
    // Полный ref (а не короткое имя ветки): уезжает ровно эта ветка, upstream текущей
    // ветки рабочего дерева не трогаем. Реализация IGitRefSnapshotStore.PushRefAsync.
    public Task PushRefAsync(
        string? ownerId, string root, string fullRef, GitCredentials? creds = null, CancellationToken ct = default)
    {
        ValidateRevision(fullRef);
        return NetworkOp(ownerId, root, ["push", "origin", fullRef], creds, ct);
    }

    // ---------- Чтение ветки-паспорта (generic plumbing через IGitRefSnapshotStore) ----------

    // Существует ли реф: один дешёвый вызов проверки (rev-parse --verify --quiet).
    // Ветка считается существующей ТОЛЬКО при нулевом exit code И непустом stdout
    // с валидным sha: без --verify rev-parse эхом вернул бы имя рефа как свободный
    // аргумент, а потеря кода возврата в цепочке запуска не превратит отказ в «ветка
    // есть». Факты вызова (root, exit code, stdout) пишем в лог на Information —
    // при инцидентах вида «кнопка есть, а ветки нет» это единственный способ увидеть,
    // что именно видел git. Незапуск/таймаут git — не ошибка статуса, а «ветки нет»
    // (кнопка скрыта): иначе гейт лишился бы весь эндпоинт ответом 500.
    public async Task<bool> RefExistsAsync(string? ownerId, string root, string fullRef, CancellationToken ct = default)
    {
        if (!IsGitRepo(root)) return false;
        ValidateRevision(fullRef);
        try
        {
            var r = await RunReadAsync(ownerId, root, ["rev-parse", "--verify", "--quiet", fullRef], ct: ct);
            var sha = r.Stdout.Trim();
            logger?.LogInformation(
                "RefExists: root='{Root}' ref='{Ref}' exit={ExitCode} stdout='{Stdout}' stderr='{Stderr}'",
                root, fullRef, r.ExitCode, sha, FirstLine(r.Stderr) ?? "");
            return r.Ok && sha.Length > 0 && IsValidSha(sha);
        }
        catch (GitCommandException ex)
        {
            logger?.LogWarning(ex, "RefExists: git-проверка {Ref} не удалась, считаем ветку отсутствующей (root='{Root}')", fullRef, root);
            return false;
        }
    }

    // Резолв рефа из списка: возвращает имя первого существующего, либо null (нигде нет).
    // --verify --quiet: отсутствующий реф — exit 1 без вывода (без --verify rev-parse
    // эхом вернул бы имя как свободный аргумент — поэтому ещё и IsValidSha).
    public async Task<string?> ResolveRefAsync(string? ownerId, string root, IReadOnlyList<string> candidates, CancellationToken ct = default)
    {
        if (!IsGitRepo(root)) return null;
        // Валидация всех кандидатов ДО первого git-вызова: битый элемент в любой позиции
        // списка роняет вызов, даже если перед ним стоял валидный (порядок «битый после
        // валидного» не прикрывает инъекцию)
        foreach (var refName in candidates) ValidateRevision(refName);
        foreach (var refName in candidates)
        {
            var r = await RunReadAsync(ownerId, root, ["rev-parse", "--verify", "--quiet", refName], ct: ct);
            if (r.Ok && IsValidSha(r.Stdout.Trim())) return refName;
        }
        return null;
    }

    // Локальный tip полного локального рефа (null — локальной ветки нет; remote-tracking
    // мог остаться). Для гейта автовыгрузки «ветка заведомо наша» (разбор консилиума
    // 23.08): фон обязан отличать собственный tip от чужого. Тот же вызов, что у
    // RefExistsAsync, но возвращает sha, а не признак.
    public async Task<string?> LocalTipAsync(string? ownerId, string root, string fullRef, CancellationToken ct = default)
    {
        if (!IsGitRepo(root)) return null;
        ValidateRevision(fullRef);
        try
        {
            var r = await RunReadAsync(ownerId, root, ["rev-parse", "--verify", "--quiet", fullRef], ct: ct);
            var sha = r.Stdout.Trim();
            return r.Ok && IsValidSha(sha) ? sha : null;
        }
        catch (GitCommandException) { return null; }
    }

    // Список blob-файлов дерева ветки (рекурсивно, пути от корня ветки).
    // Ветка отсутствует либо дерево пустое — пустой список, без ошибки.
    public async Task<IReadOnlyList<string>> ListFilesAsync(
        string? ownerId, string root, string resolvedRef, CancellationToken ct = default)
    {
        // Полный формат ls-tree ("<mode> <type> <sha>\t<path>"), не --name-only:
        // фильтруем только blob — записи subtree/submodule не нужны
        var r = await RunReadAsync(ownerId, root, ["ls-tree", "-r", resolvedRef], ct: ct);
        if (!r.Ok) return [];
        var files = new List<string>();
        foreach (var raw in r.Stdout.Split('\n'))
        {
            var line = raw.TrimEnd('\r');
            var tab = line.IndexOf('\t');
            if (tab < 0) continue;
            var meta = line[..tab].Split(' ');
            if (meta is [_, "blob", _]) files.Add(line[(tab + 1)..]);
        }
        return files;
    }

    // Содержимое файла ветки по пути. null — файла нет, или содержимое бинарное.
    // Спека "ref:path" читает по рефу: рабочее дерево, индекс и HEAD не участвуют.
    // refName должен быть уже резолвленным (ResolveRefAsync).
    public async Task<string?> ReadFileAsync(
        string? ownerId, string root, string resolvedRef, string relPath, CancellationToken ct = default)
    {
        ValidateRel(root, relPath);
        var spec = relPath.Replace('\\', '/');
        var r = await RunReadAsync(ownerId, root, ["cat-file", "blob", $"{resolvedRef}:{spec}"], ct: ct);
        if (!r.Ok) return null;
        // Бинарь не показываем как текст
        return r.Stdout.Contains('\0') ? null : r.Stdout;
    }

    // Tip ветки: автор и дата последнего коммита (для пометки происхождения при импорте).
    // null — реф не резолвился в валидный sha, либо log провалился. Формат тот же, что
    // в LogAsync (%x1f между полями). refName должен быть уже резолвленным (ResolveRefAsync).
    public async Task<GitRefTip?> TipAsync(string? ownerId, string root, string resolvedRef, CancellationToken ct = default)
    {
        var r = await RunReadAsync(ownerId, root,
            ["log", "-1", "--pretty=format:%H%x1f%an%x1f%aI", resolvedRef], ct: ct);
        if (!r.Ok) return null;
        var parts = r.Stdout.Trim().Split('\x1f');
        if (parts.Length < 3 || !IsValidSha(parts[0])) return null;
        return DateTimeOffset.TryParse(parts[2], CultureInfo.InvariantCulture, DateTimeStyles.None, out var date)
            ? new GitRefTip(resolvedRef, parts[0], parts[1], date)
            : null;
    }

    // ---------- Сетевые операции (remote; таймаут длиннее) ----------

    // Токен НЕ в remote URL (утёк бы в .git/config и логи) и НЕ в argv (виден в списке
    // процессов): inline credential helper читает его из env процесса. Первый пустой
    // helper сбрасывает системные (Windows Credential Manager и т.п.).
    private static (string[] preArgs, Dictionary<string, string>? env) CredArgs(GitCredentials? creds)
    {
        if (creds is null) return ([], null);
        return (
            ["-c", "credential.helper=",
             "-c", $"credential.helper=!f() {{ echo username={creds.Username}; echo \"password=$GIT_REMOTE_TOKEN\"; }}; f"],
            new Dictionary<string, string> { ["GIT_REMOTE_TOKEN"] = creds.Token });
    }

    // LC_ALL=C: stderr git на английском — по нему классифицируем отказ (IsDivergedStderr).
    // Мержим в словарь кред, а не задаём отдельным: там уже живёт GIT_REMOTE_TOKEN,
    // и подмена словаря целиком стоила бы токена (push по HTTP спросил бы пароль).
    private static Dictionary<string, string> WithCLocale(Dictionary<string, string>? env)
    {
        var result = env is null ? [] : new Dictionary<string, string>(env);
        result["LC_ALL"] = "C";
        return result;
    }

    // Признаки отказа из-за расхождения с origin: на сервере есть коммиты, которых нет
    // локально. Матчим английский stderr — его гарантирует LC_ALL=C выше.
    private static bool IsDivergedStderr(string stderr) =>
        stderr.Contains("non-fast-forward", StringComparison.OrdinalIgnoreCase)
        || stderr.Contains("[rejected]", StringComparison.OrdinalIgnoreCase)
        || stderr.Contains("fetch first", StringComparison.OrdinalIgnoreCase)
        || stderr.Contains("Not possible to fast-forward", StringComparison.OrdinalIgnoreCase);

    // Отказ git → исключение нужного типа: расхождение лечится «Подтянуть и опубликовать»,
    // всё остальное — обычная ошибка с первой строкой stderr.
    private static GitCommandException Fail(string stderr) =>
        IsDivergedStderr(stderr)
            ? new GitDivergedException("Ветка разошлась с origin: на сервере есть коммиты, которых нет локально. Подтяни изменения и опубликуй снова")
            : new GitCommandException(FirstLine(stderr) ?? "git завершился с ошибкой");

    public Task FetchAsync(string? ownerId, string root, GitCredentials? creds = null, CancellationToken ct = default) =>
        NetworkOp(ownerId, root, ["fetch", "--prune"], creds, ct);

    // Только fast-forward: при расхождении веток git вернёт ошибку (409 наружу),
    // авто-merge/rebase не делаем — ручной разбор.
    public Task PullAsync(string? ownerId, string root, GitCredentials? creds = null, CancellationToken ct = default) =>
        NetworkOp(ownerId, root, ["pull", "--ff-only"], creds, ct);

    public Task PushAsync(string? ownerId, string root, GitCredentials? creds = null, CancellationToken ct = default) =>
        NetworkOp(ownerId, root, ["push"], creds, ct);

    // Первый push новой ветки: выставить upstream (origin/<branch>)
    public Task PushSetUpstreamAsync(string? ownerId, string root, string branch, GitCredentials? creds = null, CancellationToken ct = default)
    {
        ValidateRevision(branch);
        return NetworkOp(ownerId, root, ["push", "-u", "origin", branch], creds, ct);
    }

    private async Task NetworkOp(string? ownerId, string root, string[] args, GitCredentials? creds, CancellationToken ct)
    {
        var (pre, credEnv) = CredArgs(creds);
        var sem = LockFor(root);
        await sem.WaitAsync(ct);
        try
        {
            var r = await RunAsync(ownerId, root, [.. pre, .. args], env: WithCLocale(credEnv), timeoutMs: NetworkTimeoutMs, ct: ct);
            if (!r.Ok) throw Fail(r.Stderr);
        }
        finally { sem.Release(); }
    }

    // «Подтянуть и опубликовать» одним действием: линеаризовать свои коммиты поверх origin
    // и сразу отправить. Отдельно от PullAsync, потому что тот --ff-only и на разошедшейся
    // ветке отказывает — а расхождение и есть наш случай (свои коммиты есть И origin ушёл вперёд).
    //
    // Оба шага под ОДНИМ локом и через сырой RunAsync, а не через NetworkOp/PushAsync:
    // NetworkOp берёт тот же семафор, а он не реентрантный — вложенный вызов повесил бы
    // себя сам. Ветку и наличие upstream вызывающий резолвит статусом ДО входа сюда
    // (чтение статуса лока не берёт).
    public async Task SyncAsync(
        string? ownerId, string root, string? branch, bool hasUpstream,
        GitCredentials? creds = null, CancellationToken ct = default)
    {
        if (!hasUpstream && string.IsNullOrWhiteSpace(branch))
            throw new GitCommandException("Не удалось определить ветку для публикации");
        ValidateRevision(branch);

        var (pre, credEnv) = CredArgs(creds);
        var env = WithCLocale(credEnv);
        var sem = LockFor(root);
        await sem.WaitAsync(ct);
        try
        {
            // Ветка без upstream — подтягивать нечего (расхождению неоткуда взяться): сразу push -u
            if (hasUpstream)
            {
                // --rebase, а не merge: история остаётся линейной (конвенция проекта).
                // --autostash: публикуют и с непустым рабочим деревом — незафиксированные
                // правки не должны блокировать rebase.
                var pull = await RunAsync(ownerId, root, [.. pre, "pull", "--rebase", "--autostash"],
                    env: env, timeoutMs: NetworkTimeoutMs, ct: ct);
                if (!pull.Ok)
                {
                    // Какие файлы не сошлись — спрашиваем ДО отката: после rebase --abort
                    // unmerged-пометки исчезают, и сказать пользователю будет уже нечего
                    var unmerged = await RunAsync(ownerId, root, ["diff", "--name-only", "--diff-filter=U"], ct: ct);
                    var files = unmerged.Stdout
                        .Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
                        .Distinct()
                        .ToArray();

                    // Откатываем незавершённый rebase. Если он УСПЕЛ завершиться, а споткнулся
                    // возврат автостэша, abort здесь — no-op («no rebase in progress»), и правки
                    // остаются в стэше. Отличить случаи здесь нечем, поэтому текст нейтральный
                    // и честный для обоих.
                    await RunAsync(ownerId, root, ["rebase", "--abort"], ct: ct);
                    throw new GitConflictException(
                        "Не удалось автоматически подтянуть изменения с сервера: правки конфликтуют", files);
                }
            }

            string[] pushArgs = hasUpstream ? ["push"] : ["push", "-u", "origin", branch!];
            var push = await RunAsync(ownerId, root, [.. pre, .. pushArgs],
                env: env, timeoutMs: NetworkTimeoutMs, ct: ct);
            if (!push.Ok) throw Fail(push.Stderr);
        }
        finally { sem.Release(); }
    }

    // ---------- Инициализация и remote ----------

    // Технический мусор, который не должен попадать в историю (особенно в документных
    // проектах с авто-`git add -A`): служебные папки ассистента (.claude, .omc — состояние
    // oh-my-claudecode), локи офисных редакторов, ОС-мусор, node_modules
    private const string DefaultGitignore = """
        # Служебное ассистента
        .claude/
        .omc/
        .playwright-mcp/
        # Вложения чата (FileService.AttachmentsDir) — файлы сообщений, не история проекта
        .cc-attachments/
        # Заметки и комментарии проекта — живут в приложении, не в истории документов
        /notes/
        # Временные файлы офисных редакторов
        ~$*
        *.tmp
        .~lock.*
        # Мусор ОС
        Thumbs.db
        desktop.ini
        .DS_Store
        # Зависимости/сборка (если появится код)
        node_modules/
        __pycache__/

        """;

    // Строки нашего блока в DefaultGitignore: комментарий и строка игнора заметок.
    // EnsureNotesVersionedAsync удаляет ТОЛЬКО их (см. WithoutOurNotesBlock). Текст обязан
    // совпадать с DefaultGitignore: расход ловит тест HumanEditCommitterTests «Заметки общего
    // проекта после Ensure…» — его .gitignore пишет InitAsync, и без совпадения заметки не
    // доезжают до коммита. Строки, а не склеенный блок: файл мог быть записан с CRLF
    // (Windows-чекаут до *.cs text eol=lf в .gitattributes), склейка с «\n» тогда не
    // совпадала никогда и Ensure молча ничего не делал (возврат ревью bc33193f, MAJOR).
    private const string NotesIgnoreComment = "# Заметки и комментарии проекта — живут в приложении, не в истории документов";
    private const string NotesIgnoreRule = "/notes/";

    public async Task InitAsync(string? ownerId, string root, CancellationToken ct = default)
    {
        // Дефолтный .gitignore кладём и в уже существующий репозиторий, если файла нет:
        // авто-режим иначе утащит в историю .claude/.omc и офисные локи
        var gitignore = Path.Combine(root, ".gitignore");
        var isRepo = IsGitRepo(root);
        if (!isRepo)
            await RunOkAsync(ownerId, root, ["init", "-b", "main"], ct: ct);
        if (!File.Exists(gitignore))
        {
            await File.WriteAllTextAsync(gitignore, DefaultGitignore, ct);
            // .gitignore не действует на уже отслеживаемые файлы: если репо существовал и
            // служебное успело попасть в историю (авто-add -A) — убираем из отслеживания
            if (isRepo) await UntrackIgnoredAsync(ownerId, root, ct);
        }
    }

    // Убрать из индекса отслеживаемые файлы, которые теперь под .gitignore
    // (сами файлы на диске остаются). Список даёт git ls-files -ci --exclude-standard.
    public async Task UntrackIgnoredAsync(string? ownerId, string root, CancellationToken ct = default)
    {
        var r = await RunAsync(ownerId, root, ["ls-files", "-ci", "--exclude-standard"], ct: ct);
        var files = r.Stdout.Split('\n', StringSplitOptions.RemoveEmptyEntries)
            .Select(f => f.Trim('\r')).Where(f => f.Length > 0).ToList();
        foreach (var batch in files.Chunk(50))
            await RunAsync(ownerId, root, ["rm", "-r", "--cached", "--ignore-unmatch", "--", .. batch.Select(LiteralSpec)], ct: ct);
    }

    // Снятие игнора заметок в общем проекте (QA-D1, решение (б) разреза 2cc7578d): в общем
    // проекте notes/ версионируются наравне с файлами — иначе журнал правок человека
    // (HumanEditCommitter) молча теряет каждую правку заметки: git не берёт игнорируемый
    // путь в index, и коммит по pathspec выходит пустым. Идемпотентно: нет точного блока —
    // no-op без коммита. Свой .gitignore пользователя правится ТОЛЬКО совпадением строк
    // нашего блока (с любым переводом строки, см. WithoutOurNotesBlock): его «notes/» без
    // нашего комментария — его правило, оно остаётся (для такого проекта журнала заметок
    // не будет — это видно по Warning в журнале). Чужие правила файла не трогать — ни
    // содержимого, ни их перевода строки. Личные проекты этот метод не вызывает: у них
    // остаётся DefaultGitignore.
    // Коммит .gitignore отдельный, по pathspec [".gitignore"], автор — владелец (приходит
    // явным author: серверный git-конфиг может не иметь user.name, см. DossierBranch.cs).
    // Чтение-проверка-запись — под замком репозитория: две гонящиеся Ensure дают один коммит
    // (вторая видит уже очищенный файл и выходит no-op). Коммит — вне замка: CommitAsync
    // берёт тот же семафор, а он не реентрантный. Возврат — sha; "" — нечего коммитить
    // (нет файла, нет совпадения, содержимое совпало с HEAD).
    public async Task<string> EnsureNotesVersionedAsync(
        string? ownerId, string root, CancellationToken ct = default, GitCommitAuthor? author = null)
    {
        var sem = LockFor(root);
        await sem.WaitAsync(ct);
        try
        {
            var gitignore = Path.Combine(root, ".gitignore");
            // Файла нет — заметки не игнорируются, удалять нечего. InitAsync пишет шаблон
            // всегда; отсутствие — руками заведённый репозиторий, его не заводим к своему.
            if (!File.Exists(gitignore)) return "";
            var text = await File.ReadAllTextAsync(gitignore, ct);
            var cleaned = WithoutOurNotesBlock(text);
            if (cleaned is null) return "";
            await File.WriteAllTextAsync(gitignore, cleaned, ct);
        }
        finally { sem.Release(); }
        return await CommitAsync(ownerId, root, "Настройка .gitignore: проектные заметки версионируются",
            ct: ct, author: author, paths: [".gitignore"]);
    }

    // Удаление нашего блока; нет совпадения — null (файл не трогается). Блок ищется по
    // тексту его строк (комментарий, следом «/notes/») с любым переводом строки: файл мог
    // быть записан и с \n (наш шаблон), и с \r\n (InitAsync на Windows-чекауте до
    // *.cs text eol=lf) — побайтовая склейка с \n на CRLF-файле не совпадала никогда,
    // и Ensure на таких репозиториях молча ничего не делал (возврат ревью bc33193f).
    // Всё остальное остаётся байт-в-байт: чужие правила сохраняют свой перевод строки.
    // Удаляются все вхождения: блок попал в файл дважды — оба раза он наш. Перевод строки
    // блока убирается вместе с ним, пустой строки на его месте не остаётся.
    private static string? WithoutOurNotesBlock(string text)
    {
        var sb = new StringBuilder();
        var removed = false;
        var i = 0;
        while (i < text.Length)
        {
            var end = EndOfLine(text, i);
            if (LineEquals(text, i, end, NotesIgnoreComment) && end < text.Length)
            {
                var end2 = EndOfLine(text, end);
                if (LineEquals(text, end, end2, NotesIgnoreRule))
                {
                    removed = true;
                    i = end2;
                    continue;
                }
            }
            sb.Append(text, i, end - i);
            i = end;
        }
        return removed ? sb.ToString() : null;
    }

    // Конец строки, начинающейся в i: позиция за '\n' или конец текста ('\r' перед '\n'
    // принадлежит строке — LineEquals его не считает содержимым).
    private static int EndOfLine(string text, int i)
    {
        var nl = text.IndexOf('\n', i);
        return nl < 0 ? text.Length : nl + 1;
    }

    // Сравнение содержимого строки text[from..end) (без её перевода строки) с текстом
    // блока. Посимвольно и без аллокаций: содержимое обязано совпасть точно — «наш
    // комментарий с хвостом» или «/notes/ с отступом» уже не наш блок.
    private static bool LineEquals(string text, int from, int end, string content)
    {
        var len = end - from;
        if (len > 0 && text[end - 1] == '\n') len--;
        if (len > 0 && text[from + len - 1] == '\r') len--;
        return len == content.Length && text.AsSpan(from, len).SequenceEqual(content.AsSpan());
    }

    // Пути, которые .gitignore не пускает в индекс (QA-D1): git check-ignore, пути через
    // stdin под NUL (с -z и вход, и вывод с NUL-разделителями — проверено пробой). Уже
    // отслеживаемые пути не возвращаются (их git коммитит и под маской): тихая потеря
    // журнала — ровно не-отслеживаемый случай. Коды возврата check-ignore: 0 — хотя бы
    // один путь игнорируется, 1 — ни одного (не ошибка), прочее — ошибка git.
    // Проверка защитная (её зовёт журнал правок человека): сбой git — НЕ исключение
    // вертикали наружу, а признак: null = проверка не состоялась (сбой назван Warning
    // здесь, с текстом stderr), [] = проверено, ничего не игнорируется. Вызывающий сам
    // решает, что значит сбой (для журнала — Warning и обычный коммит). Так корень не
    // ссылается на GitCommandException (сторож RootSubsystemBoundary, доработка QA-D1);
    // тот же образец, что у RefExists в этом классе: защитная проверка гасится внутри вертикали.
    // Отказ запуска процесса и таймаут — GitCommandException из RunAsync, а не exit-код:
    // они гасятся здесь же (возврат ревью e706043c: иначе корень ловил бы их только общим
    // catch журнала и терял группу правок без попытки коммита).
    public async Task<List<string>?> TryIgnoredPathsAsync(
        string? ownerId, string root, IReadOnlyList<string> relPaths, CancellationToken ct = default)
    {
        if (relPaths.Count == 0 || !IsGitRepo(root)) return [];
        try
        {
            var specs = relPaths.Select(p => ValidateRel(root, p)).ToList();
            var stdin = string.Join('\0', specs) + '\0';
            var r = await RunReadAsync(ownerId, root, ["check-ignore", "-z", "--stdin"], stdin: stdin, ct: ct);
            if (r.ExitCode == 1) return [];
            if (!r.Ok)
            {
                logger?.LogWarning("git check-ignore для {Root} завершился с ошибкой: {Error}",
                    root, FirstLine(r.Stderr) ?? "текста в stderr нет");
                return null;
            }
            return r.Stdout.Split('\0', StringSplitOptions.RemoveEmptyEntries)
                .Select(p => p.Trim()).Where(p => p.Length > 0).ToList();
        }
        catch (GitCommandException ex)
        {
            logger?.LogWarning(ex, "git check-ignore для {Root} не состоялся: {Error}", root, ex.Message);
            return null;
        }
    }

    // Игнорируемые файлы рабочего дерева (git ls-files --others --ignored --exclude-standard),
    // пути относительно корня репозитория. Нужно гигиене: git status игнорируемые не видит,
    // а git worktree remove уносит их молча — перед сносом дерево должно быть проверено на
    // уникальные ignored-данные. null — сбой git (вызывающий решает, что это значит);
    // [] — проверено, игнорируемых нет. Образец защитной проверки — TryIgnoredPathsAsync.
    public async Task<IReadOnlyList<string>?> IgnoredFilePathsAsync(
        string? ownerId, string root, CancellationToken ct = default)
    {
        if (!IsGitRepo(root)) return [];
        try
        {
            var r = await RunReadAsync(ownerId, root,
                ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"], ct: ct);
            if (!r.Ok)
            {
                logger?.LogWarning("git ls-files --ignored для {Root} завершился с ошибкой: {Error}",
                    root, FirstLine(r.Stderr) ?? "текста в stderr нет");
                return null;
            }
            return r.Stdout.Split('\0', StringSplitOptions.RemoveEmptyEntries)
                .Select(p => p.Trim()).Where(p => p.Length > 0).ToList();
        }
        catch (GitCommandException ex)
        {
            logger?.LogWarning(ex, "git ls-files --ignored для {Root} не состоялся: {Error}", root, ex.Message);
            return null;
        }
    }

    // Время последнего коммита HEAD репозитория (UTC). null — коммитов нет либо git не ответил.
    // Гигиена меряет простой по более позднему из mtime-активности и этого времени: копия
    // с сохранёнными mtime (миграция) выглядит забытой, но свежий коммит репозитория опровергает.
    public async Task<DateTime?> LastCommitTimeAsync(string? ownerId, string root, CancellationToken ct = default)
    {
        if (!IsGitRepo(root)) return null;
        try
        {
            var r = await RunReadAsync(ownerId, root, ["log", "-1", "--format=%ct"], ct: ct);
            if (!r.Ok) return null;
            var s = r.Stdout.Trim();
            return long.TryParse(s, out var unix) && unix > 0
                ? DateTimeOffset.FromUnixTimeSeconds(unix).UtcDateTime
                : null;
        }
        catch (GitCommandException) { return null; }
    }

    // Подключить/обновить origin (идемпотентно)
    public async Task SetRemoteAsync(string? ownerId, string root, string url, CancellationToken ct = default)
    {
        var existing = await RunAsync(ownerId, root, ["remote", "get-url", "origin"], ct: ct);
        if (existing.Ok)
            await RunOkAsync(ownerId, root, ["remote", "set-url", "origin", url], ct: ct);
        else
            await RunOkAsync(ownerId, root, ["remote", "add", "origin", url], ct: ct);
    }

    // Фактический адрес origin (null — origin не подключён). Не путать с Project.GitRemoteUrl:
    // та настройка проекта пуста, если origin добавляли руками мимо продукта.
    // push: true — адрес, по которому реально уйдёт push (remote.origin.pushurl, если задан):
    // в чужом .git/config fetch и push могут вести на РАЗНЫЕ серверы.
    public async Task<string?> GetRemoteUrlAsync(string? ownerId, string root, bool push = false, CancellationToken ct = default)
    {
        if (!IsGitRepo(root)) return null;
        string[] args = push
            ? ["remote", "get-url", "--push", "origin"]
            : ["remote", "get-url", "origin"];
        var r = await RunReadAsync(ownerId, root, args, ct: ct);
        var url = r.Stdout.Trim();
        return r.Ok && url.Length > 0 ? url : null;
    }

    public Task CreateBranchAsync(string? ownerId, string root, string name, string? from, CancellationToken ct = default)
    {
        ValidateRevision(name);
        ValidateRevision(from);
        return WriteOp(ownerId, root, from is null ? ["checkout", "-b", name] : ["checkout", "-b", name, from], ct: ct);
    }

    // ---------- Worktree ----------
    // Пути worktree в API — всегда ХОСТОВЫЕ. Git в args принимает пути ЦЕЛЕВОЙ среды
    // (DockerProcessRunner транслирует только WorkingDirectory, не аргументы), поэтому
    // абсолютные пути гоняем через IPathMapper (ToRuntime в args, ToHost из вывода list).
    // Лок — по ГЛАВНОЙ репе (mainRoot): add/remove меняют общий .git/worktrees/.

    // Создать linked worktree на новой ветке от текущего HEAD главной репы.
    // Checkout большой репы небыстрый — таймаут сетевого класса.
    public async Task WorktreeAddAsync(string? ownerId, string mainRoot, string worktreePath, string branch, CancellationToken ct = default)
    {
        ValidateRevision(branch);
        var paths = launchers.ForOwner(ownerId).Paths;
        var runtimePath = paths.ToRuntime(worktreePath);
        var sem = LockFor(mainRoot);
        await sem.WaitAsync(ct);
        InvalidateWorktreeCache(ownerId, mainRoot);
        try
        {
            await RunOkAsync(ownerId, mainRoot, ["worktree", "add", "-b", branch, runtimePath],
                timeoutMs: NetworkTimeoutMs, ct: ct);
        }
        finally
        {
            // Инвалидация ПОСЛЕ операции обязательна: читатель, стартовавший после
            // первой инвалидации и успевший прогнать list до конца команды, кладёт в кэш
            // довоперационный снимок — проверка поколения этого не ловит (оно уже
            // зафиксировано). Повторная инвалидация снимает этот снимок.
            InvalidateWorktreeCache(ownerId, mainRoot);
            sem.Release();
        }
    }

    // Создать linked worktree с detached HEAD на указанном sha (слот ревью: ветки нет).
    public async Task WorktreeAddDetachedAsync(string? ownerId, string mainRoot, string worktreePath, string sha, CancellationToken ct = default)
    {
        ValidateRevision(sha);
        var paths = launchers.ForOwner(ownerId).Paths;
        var runtimePath = paths.ToRuntime(worktreePath);
        var sem = LockFor(mainRoot);
        await sem.WaitAsync(ct);
        InvalidateWorktreeCache(ownerId, mainRoot);
        try
        {
            await RunOkAsync(ownerId, mainRoot, ["worktree", "add", "--detach", runtimePath, sha],
                timeoutMs: NetworkTimeoutMs, ct: ct);
        }
        finally
        {
            // См. WorktreeAddAsync: кэш инвалидируется и после команды — иначе читатель,
            // стартовавший между инвалидацией и концом операции, оставит довоперационный снимок.
            InvalidateWorktreeCache(ownerId, mainRoot);
            sem.Release();
        }
    }

    // Защищённый сброс слота ревью на sha. До записи проверяем: путь числится в `worktree list`,
    // это не основное дерево, не locked и HEAD detached — иначе отказ без единой записи на диск.
    // clean БЕЗ -x: игнорируемое (obj/, bin/, node_modules) выживает, сборка остаётся инкрементальной.
    // detachBranched: слот заведомо наш, и ревьюер заветвился в нём — возвращаем в detached вместо отказа.
    public async Task ResetReviewWorktreeAsync(string? ownerId, string mainRoot, string path, string sha,
        bool detachBranched = false, CancellationToken ct = default)
    {
        ValidateRevision(sha);
        var wanted = PathNormalizer.NormalizePath(path);
        if (wanted == PathNormalizer.NormalizePath(mainRoot))
            throw new GitCommandException("Сброс основного дерева запрещён");
        // Проверка и запись под одним локом: иначе параллельный worktree add/remove
        // успевает изменить список между чтением и сбросом
        var sem = LockFor(mainRoot);
        await sem.WaitAsync(ct);
        // Сброс меняет HEAD слота — кэш списка обязан быть инвалидирован, иначе локатор
        // резолвил бы ссылки по прежнему HEAD.
        InvalidateWorktreeCache(ownerId, mainRoot);
        try
        {
            var list = await WorktreeListAsync(ownerId, mainRoot, ct);
            var info = list.FirstOrDefault(w => PathNormalizer.NormalizePath(w.Path) == wanted)
                ?? throw new GitCommandException("Путь не числится среди worktree репозитория");
            if (info.Branch is not null && !detachBranched)
                throw new GitCommandException("Дерево стоит на ветке — это не слот ревью");
            if (info.Locked)
                throw new GitCommandException("Дерево заблокировано (locked)");

            await RunOkAsync(ownerId, path, ["checkout", "--detach", "-f", sha], timeoutMs: NetworkTimeoutMs, ct: ct);
            await RunOkAsync(ownerId, path, ["clean", "-fd"], ct: ct);
            // Сброс меняет HEAD — кэш инвалидируется ПОСЛЕ записи: читатель, стартовавший
            // во время операции, иначе оставил бы в кэше довоперационный HEAD (см. WorktreeAddAsync).
            InvalidateWorktreeCache(ownerId, mainRoot);
        }
        finally { sem.Release(); }
    }

    public async Task<IReadOnlyList<GitWorktreeInfo>> WorktreeListAsync(string? ownerId, string mainRoot, CancellationToken ct = default)
    {
        if (!IsGitRepo(mainRoot)) return [];
        var r = await RunReadAsync(ownerId, mainRoot, ["worktree", "list", "--porcelain"], ct: ct);
        if (!r.Ok) return [];

        var paths = launchers.ForOwner(ownerId).Paths;
        var list = new List<GitWorktreeInfo>();
        // Записи разделены пустой строкой; поля — токен-префиксы в начале строки
        foreach (var block in r.Stdout.Replace("\r\n", "\n").Split("\n\n", StringSplitOptions.RemoveEmptyEntries))
        {
            string? path = null, head = null, branch = null;
            bool locked = false, prunable = false;
            foreach (var line in block.Split('\n', StringSplitOptions.RemoveEmptyEntries))
            {
                if (line.StartsWith("worktree ")) path = line["worktree ".Length..];
                else if (line.StartsWith("HEAD ")) head = line["HEAD ".Length..];
                else if (line.StartsWith("branch ")) branch = line["branch ".Length..].Replace("refs/heads/", "");
                else if (line == "locked" || line.StartsWith("locked ")) locked = true;
                else if (line == "prunable" || line.StartsWith("prunable ")) prunable = true;
            }
            if (path is null) continue;
            // Вывод git — в путях целевой среды; наружу отдаём хостовые
            string hostPath;
            try { hostPath = paths.ToHost(path); }
            catch { hostPath = path; /* путь вне маппинга (главная репа в контейнере) — как есть */ }
            list.Add(new GitWorktreeInfo(hostPath, head, branch, locked, prunable));
        }
        return list;
    }

    // ---------- Кэш списка worktree (шаг B1a фичы «резолвинг ссылок по worktree») ----------
    // Локатор ссылок (ProjectTreeLocator, B1b) читает список worktree на каждую картинку
    // ленты: без кэша — отдельный прогон git на чтение, у container-владельцев — exec в
    // песочницу. Кэш на (owner, mainRoot) с TTL 20 с (в коридоре 15–30 из разреза) и
    // single-flight: параллельные вызовы одного ключа дают один прогон git. Существующие
    // вызывающие (ReviewTreePool, гард мержа) зовют перегрузку без кэша — им обязано
    // текущее состояние, их не переключаем. Чтение не берёт LockFor(mainRoot): картинка
    // не должна вставать за долгим worktree add (п.2 «Инвариантов и рисков» разреза).

    private static readonly TimeSpan WorktreeCacheTtl = TimeSpan.FromSeconds(20);

    // Seam для тестов: момент, по которому проверяется TTL. Продукция — UtcNow; тесты
    // ставят управляемые часы, чтобы проверить истечение без сна на длину TTL.
    internal Func<DateTimeOffset> Clock = () => DateTimeOffset.UtcNow;

    private sealed record WorktreeCacheEntry(IReadOnlyList<GitWorktreeInfo> List, DateTimeOffset ExpiresAt);

    private readonly ConcurrentDictionary<(string?, string), WorktreeCacheEntry> _worktreeCache = new();

    // Поколение кэша ключа: меняется на любой операции, правящей список. Прогон, начатый
    // до смены поколения, не пишет свой снимок — иначе чтение, пересекшееся с add/remove,
    // оставило бы в кэше довоперационный список на всю TTL.
    private readonly ConcurrentDictionary<(string?, string), int> _worktreeGeneration = new();

    // Single-flight по ключу — НЕ репозиторный лок: кэшированное чтение не должно
    // ждать длинный worktree add.
    private readonly ConcurrentDictionary<(string?, string), SemaphoreSlim> _worktreeFlights = new();

    // Ключ по нормализованному mainRoot: одно и то же дерево могут назвать с разным
    // слэшем/трейлинг-косой — кэш не должен плодить для него две записи.
    private static (string?, string) WorktreeCacheKey(string? ownerId, string mainRoot) =>
        (ownerId, PathNormalizer.NormalizePath(mainRoot));

    private bool TryCached((string?, string) key, [NotNullWhen(true)] out IReadOnlyList<GitWorktreeInfo>? list)
    {
        if (_worktreeCache.TryGetValue(key, out var entry) && entry.ExpiresAt > Clock())
        {
            list = entry.List;
            return true;
        }
        list = null;
        return false;
    }

    private void InvalidateWorktreeCache(string? ownerId, string mainRoot)
    {
        var key = WorktreeCacheKey(ownerId, mainRoot);
        _worktreeGeneration[key] = _worktreeGeneration.GetOrAdd(key, 0) + 1;
        _worktreeCache.TryRemove(key, out _);
    }

    // Опциональная перегрузка: useCache: true — кэшированный путь; без неё (все текущие
    // вызывающие) — свежий список.
    public Task<IReadOnlyList<GitWorktreeInfo>> WorktreeListAsync(
        string? ownerId, string mainRoot, bool useCache, CancellationToken ct = default) =>
        useCache ? WorktreeListCachedAsync(ownerId, mainRoot, ct) : WorktreeListAsync(ownerId, mainRoot, ct);

    private async Task<IReadOnlyList<GitWorktreeInfo>> WorktreeListCachedAsync(
        string? ownerId, string mainRoot, CancellationToken ct)
    {
        var key = WorktreeCacheKey(ownerId, mainRoot);
        if (TryCached(key, out var hit)) return hit;

        var flight = _worktreeFlights.GetOrAdd(key, _ => new SemaphoreSlim(1, 1));
        await flight.WaitAsync(ct);
        try
        {
            // Double-check: пока ждали, соседний полёт мог уже закончить и наполнить кэш.
            if (TryCached(key, out hit)) return hit;

            var generation = _worktreeGeneration.GetOrAdd(key, 0);
            var list = await WorktreeListAsync(ownerId, mainRoot, ct);
            // Если во время прогона список меняли — поколение ушло, не пишем снимок:
            // следующее чтение возьмёт свежий.
            if (_worktreeGeneration.GetOrAdd(key, 0) == generation)
                _worktreeCache[key] = new WorktreeCacheEntry(list, Clock() + WorktreeCacheTtl);
            return list;
        }
        finally { flight.Release(); }
    }

    // W4-5 (п.5.1)/W4-5B2 (п.5.2): проверенное дерево фичи — тот же предикат, что гард мержа
    // (TasksController.FeatureWorktreeErrorAsync) и SessionManager.AttachWorktreeAsync: путь
    // непустой, существует на диске и числится в `git worktree list` главной репы. Основное
    // дерево само — не «дерево фичи». Не прошёл — null: смысл решает вызывающий (гард мержа
    // даёт 409, каталог макетов фолбэкается на main, читатель файлов — 404). Сбой git —
    // fail-closed null, не 500.
    public async Task<string?> VerifiedFeatureTreeAsync(string? ownerId, string mainRoot,
        string? worktreePath, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(worktreePath)) return null;
        string path;
        try
        {
            path = Path.GetFullPath(worktreePath.Trim());
        }
        catch (Exception)
        {
            return null;
        }
        if (!Directory.Exists(path)) return null;
        if (PathNormalizer.NormalizePath(path) == PathNormalizer.NormalizePath(mainRoot))
            return null;
        IReadOnlyList<GitWorktreeInfo> list;
        try
        {
            list = await WorktreeListAsync(ownerId, mainRoot, ct);
        }
        catch (Exception)
        {
            return null;
        }
        var wanted = PathNormalizer.NormalizePath(path);
        return list.Any(w => PathNormalizer.NormalizePath(w.Path) == wanted) ? path : null;
    }

    // Удалить worktree. Без force git откажет при незакоммиченных изменениях в дереве —
    // вызывающий гейтит подтверждением. prune подчищает запись, если папку снесли руками.
    public async Task WorktreeRemoveAsync(string? ownerId, string mainRoot, string worktreePath, bool force = false, CancellationToken ct = default)
    {
        var paths = launchers.ForOwner(ownerId).Paths;
        var runtimePath = paths.ToRuntime(worktreePath);
        var sem = LockFor(mainRoot);
        await sem.WaitAsync(ct);
        InvalidateWorktreeCache(ownerId, mainRoot);
        try
        {
            var args = force
                ? new[] { "worktree", "remove", "--force", runtimePath }
                : new[] { "worktree", "remove", runtimePath };
            var r = await RunAsync(ownerId, mainRoot, args, timeoutMs: NetworkTimeoutMs, ct: ct);
            if (!r.Ok)
            {
                // Папка уже снесена руками → git видит «missing but locked/registered»: prune решает
                if (!Directory.Exists(worktreePath))
                    await RunAsync(ownerId, mainRoot, ["worktree", "prune"], ct: ct);
                else
                    throw new GitCommandException(FirstLine(r.Stderr) ?? "Не удалось удалить worktree");
            }

            // Вынесенные артефакты (CCS_BUILD_ROOT) лежат вне дерева и сами не уйдут
            try { WorktreeBuildArtifacts.CleanExternal(worktreePath); }
            catch (Exception) { /* уборка артефактов не должна ронять закрытие worktree */ }
        }
        finally
        {
            // См. WorktreeAddAsync: и remove, и prune меняют список — инвалидация после
            // операции снимает довоперационный снимок, который мог успеть лечь в кэш.
            InvalidateWorktreeCache(ownerId, mainRoot);
            sem.Release();
        }
    }

    // Забыть записи о worktree, чьи каталоги исчезли (снесены руками или уборщиком).
    public async Task WorktreePruneAsync(string? ownerId, string mainRoot, CancellationToken ct = default)
    {
        var sem = LockFor(mainRoot);
        await sem.WaitAsync(ct);
        try { await RunAsync(ownerId, mainRoot, ["worktree", "prune"], ct: ct); }
        finally
        {
            InvalidateWorktreeCache(ownerId, mainRoot);
            sem.Release();
        }
    }

    private async Task WriteOp(string? ownerId, string root, IReadOnlyList<string> args, int timeoutMs = DefaultTimeoutMs, CancellationToken ct = default)
    {
        var sem = LockFor(root);
        await sem.WaitAsync(ct);
        try { await RunOkAsync(ownerId, root, args, timeoutMs: timeoutMs, ct: ct); }
        finally { sem.Release(); }
    }

    // ---------- Парсер porcelain v2 ----------

    private static GitStatusDto ParsePorcelainV2(string output)
    {
        string? branch = null, upstream = null, headSha = null;
        int ahead = 0, behind = 0;
        bool detached = false;
        var staged = new List<GitFileChange>();
        var unstaged = new List<GitFileChange>();
        var untracked = new List<GitFileChange>();

        var tokens = output.Split('\0');
        for (int i = 0; i < tokens.Length; i++)
        {
            var t = tokens[i];
            if (t.Length == 0) continue;

            if (t.StartsWith("# branch.head "))
            {
                var head = t["# branch.head ".Length..];
                if (head == "(detached)") detached = true; else branch = head;
            }
            else if (t.StartsWith("# branch.oid "))
            {
                // sha HEAD уже есть в статусе — детекту коммитов не нужен отдельный rev-parse
                var oid = t["# branch.oid ".Length..];
                if (oid != "(initial)") headSha = oid;
            }
            else if (t.StartsWith("# branch.upstream "))
                upstream = t["# branch.upstream ".Length..];
            else if (t.StartsWith("# branch.ab "))
            {
                foreach (var part in t["# branch.ab ".Length..].Split(' '))
                {
                    if (part.StartsWith('+') && int.TryParse(part[1..], out var a)) ahead = a;
                    else if (part.StartsWith('-') && int.TryParse(part[1..], out var b)) behind = b;
                }
            }
            else if (t[0] == '1')
            {
                // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
                var f = t.Split(' ', 9);
                if (f.Length < 9) continue;
                AddXy(f[1], f[8], null, staged, unstaged);
            }
            else if (t[0] == '2')
            {
                // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <Xscore> <path>\0<origPath>
                var f = t.Split(' ', 10);
                if (f.Length < 10) continue;
                var origPath = (i + 1 < tokens.Length) ? tokens[++i] : null;
                AddXy(f[1], f[9], origPath, staged, unstaged);
            }
            else if (t[0] == 'u')
            {
                // Конфликт слияния: показываем в unstaged со статусом U
                var f = t.Split(' ', 11);
                var path = f.Length > 0 ? f[^1] : t;
                unstaged.Add(new GitFileChange(path, "U"));
            }
            else if (t[0] == '?')
                untracked.Add(new GitFileChange(t[2..], "?"));
        }

        return new GitStatusDto(true, branch, upstream, ahead, behind, detached, staged, unstaged, untracked,
            HeadSha: headSha);
    }

    // X — статус в индексе (staged), Y — в рабочем дереве (unstaged). '.' = без изменений.
    private static void AddXy(string xy, string path, string? origPath, List<GitFileChange> staged, List<GitFileChange> unstaged)
    {
        if (xy.Length < 2) return;
        char x = xy[0], y = xy[1];
        if (x != '.') staged.Add(new GitFileChange(path, x.ToString(), origPath));
        if (y != '.') unstaged.Add(new GitFileChange(path, y.ToString(), origPath));
    }

    private static string? FirstLine(string? s)
    {
        if (string.IsNullOrWhiteSpace(s)) return null;
        var nl = s.IndexOf('\n');
        return (nl < 0 ? s : s[..nl]).Trim();
    }
}
