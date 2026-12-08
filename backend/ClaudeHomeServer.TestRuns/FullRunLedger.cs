using ClaudeHomeServer.Services.Execution;

namespace ClaudeHomeServer.Services.TestRuns;

// Цель полного решения (от корня дерева): полным прогоном считается ТОЛЬКО run_tests по ней
// без filter — affected.slnx предгейта, монолит и любой другой slnx полным не считаются (В2-G1).
// Прогон не запрещается; считаются только полные прогоны ДО L2 (полного CI на точном SHA)
public static class FullSolutionRun
{
    public const string SolutionTarget = "backend/ClaudeHomeServer.slnx";

    // Полный прогон: dotnet по решению без filter. Проверка строкой: target приходит
    // валидированным от вызывающего (TestsToolset), «..» внутри не скрывает смысл цели
    public static bool IsFull(TestRunRequest request) =>
        request.Kind == TestRunKind.Dotnet
        && string.Equals(request.Target, SolutionTarget, StringComparison.Ordinal)
        && string.IsNullOrWhiteSpace(request.Filter);
}

// Журнал полных прогонов до L2 (В2-G1): по data/test-runs/full-runs.jsonl видно, сколько
// полных прогонов было на ветке — так проверяется цель фичи «≤ 1,2 полных прогона на ветку».
// Прогон не запрещается и не страдает при сбое записи: журнал — учёт для метрики, исключение
// наружу не выходит. Запись — append-only JSONL под блокировкой НА ПУТЬ файла (статический
// словарь локов): два одновременных прогона в РАЗНЫХ деревьях дают обе строки целиком,
// без перемешивания; лок не на экземпляре сервиса, потому что сервисов на инстанс один,
// а деревьев — много.
public sealed class FullRunLedger(ILauncherFactory? launchers)
{
    public const string FileName = "full-runs.jsonl";

    // Потолок ожидания git-вызова: rev-parse мгновенен, потолок только от зависшего git
    private static readonly TimeSpan Timeout = TimeSpan.FromSeconds(5);

    private static readonly System.Text.Json.JsonSerializerOptions Json =
        new(System.Text.Json.JsonSerializerDefaults.Web);

    // Блокировки по полному пути файла: один лок на файл, общий для всех экземпляров
    private static readonly System.Collections.Concurrent.ConcurrentDictionary<string, SemaphoreSlim> Locks =
        new(StringComparer.Ordinal);

    // Швы для тестов: чтение ветки и SHA дерева и сама запись строки. Дефолт — git через
    // локальный launcher и append под блокировкой; сбой любой — строка не пишется, прогон не страдает
    internal Func<string, (string? Branch, string? Sha)>? GitHead { get; set; }
    internal Action<string>? Write { get; set; }

    // Строка журнала: {at, sessionId, tree, branch, headSha, target, outcome} (camelCase, Web-сериализация)
    private sealed record Entry(DateTimeOffset At, string SessionId, string Tree, string? Branch,
        string? HeadSha, string Target, string Outcome);

    // Исход прогона в строку журнала
    internal static string OutcomeOf(TestRunResult result) => result switch
    {
        _ when result.Refusal is not null => "refused",
        _ when result.Cancelled => "cancelled",
        _ when result.TimedOut => "timeout",
        _ when result.ExitCode == 0 => "success",
        _ => "failed",
    };

    public void Append(string? directory, string sessionId, string tree, string target, TestRunResult result)
    {
        // Каталог не задан (учёт выключен, тестовый сервис без опций) — записи нет
        if (directory is null) return;
        var (branch, sha) = ReadGitHead(tree);
        var line = System.Text.Json.JsonSerializer.Serialize(
            new Entry(DateTimeOffset.UtcNow, sessionId, tree, branch, sha, target, OutcomeOf(result)), Json);
        try
        {
            if (Write is { } hook)
            {
                hook(line);
                return;
            }
            var path = Path.Combine(directory, FileName);
            var gate = Locks.GetOrAdd(path, _ => new SemaphoreSlim(1, 1));
            gate.Wait();
            try
            {
                Directory.CreateDirectory(directory);
                File.AppendAllText(path, line + "\n", System.Text.Encoding.UTF8);
            }
            finally
            {
                gate.Release();
                // Лок на путь не удаляем из словаря: удаление вернуло бы гонку
                // remove-записи и re-create между одновременными аппендами
            }
            // append под блокировкой — строка целиком, без перемешивания; File.AppendAllText
            // в .NET на Linux/Windows пишет одну запись write() для короткой строки,
            // но без общего лока строки могут перемешаться на границе буферов
        }
        catch (Exception)
        {
            // Журнал — учёт: любой сбой (каталог недоступен, диск, шов бросил) прогон
            // и сводку не роняет, исключение наружу не выходит
        }
    }

    // Ветка и SHA дерева: git branch --show-current (detached HEAD → пусто → null) и
    // git rev-parse HEAD; любой сбой — null, запись всё равно пишется
    internal (string? Branch, string? Sha) ReadGitHead(string tree)
    {
        if (GitHead is { } hook) return hook(tree);
        var branch = Git(tree, "branch", "--show-current")?.Trim();
        var sha = Git(tree, "rev-parse", "HEAD")?.Trim();
        return (string.IsNullOrEmpty(branch) ? null : branch,
            sha is { Length: >= 7 } && sha.All(Uri.IsHexDigit) ? sha : null);
    }

    // Вывод git или null при любом сбое — тот же паттерн, что GitWorktreeHeadReader (Tasks):
    // короткоживущий процесс без регистрации в реестре (Track=false), свой TurnId
    private string? Git(string tree, params string[] args)
    {
        if (launchers is null || string.IsNullOrWhiteSpace(tree) || !Directory.Exists(tree)) return null;
        var spec = new ProcessSpec
        {
            FileName = "git",
            Args = args,
            WorkingDirectory = tree,
            RedirectStdin = false,
            StdioEncoding = new System.Text.UTF8Encoding(false),
            TurnId = Guid.NewGuid().ToString("N"),
            Track = false,
        };
        try
        {
            using var process = launchers.Local.Start(spec);
            var output = process.StandardOutput.ReadToEndAsync();
            process.StandardError.ReadToEndAsync();
            if (!process.WaitForExit(Timeout))
            {
                launchers.Local.Kill(process, spec.TurnId);
                return null;
            }
            return process.ExitCode == 0 ? output.GetAwaiter().GetResult() : null;
        }
        catch (Exception)
        {
            return null;
        }
    }
}
