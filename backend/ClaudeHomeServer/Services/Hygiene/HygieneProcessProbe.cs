using System.Text.Json;
using ClaudeHomeServer.Services.Execution;

namespace ClaudeHomeServer.Services.Hygiene;

// Снимок процессов машины: «держит ли кто-то это дерево». Процесс держит дерево, если его
// рабочий каталог внутри него либо в командной строке есть путь внутри (dotnet bin/x.dll,
// дев-сервер, MSBuild). Строится ОДИН раз за проход — обход /proc дорог.
public interface IWorktreeProcessProbe
{
    /// <summary>false — снимок не построен (не Linux / нет /proc): уборка fail-closed.</summary>
    bool Available { get; }
    bool IsBusy(string worktreePath);
}

public sealed class ProcWorktreeProcessProbe : IWorktreeProcessProbe
{
    private readonly List<(string? Cwd, string Cmdline)> _procs = [];

    public bool Available { get; }

    /// <summary>Процессов, чей cwd не удалось прочитать (чужой пользователь): остаточный риск.</summary>
    public int Unreadable { get; private set; }

    public ProcWorktreeProcessProbe(string procRoot = "/proc")
    {
        if (!Directory.Exists(procRoot)) return;
        Available = true;
        var self = Environment.ProcessId.ToString();
        foreach (var dir in Directory.EnumerateDirectories(procRoot))
        {
            var pid = Path.GetFileName(dir);
            if (pid.Length == 0 || !pid.All(char.IsAsciiDigit) || pid == self) continue;
            string? cwd = null;
            try { cwd = new DirectoryInfo(Path.Combine(dir, "cwd")).LinkTarget; }
            catch (Exception) { /* процесс завершился или чужой */ }
            if (cwd is null) Unreadable++;

            var cmd = "";
            try { cmd = File.ReadAllText(Path.Combine(dir, "cmdline")).Replace('\0', ' '); }
            catch (Exception) { /* то же */ }
            if (cwd is not null || cmd.Length > 0) _procs.Add((cwd, cmd));
        }
    }

    public bool IsBusy(string worktreePath) =>
        Matches(_procs, worktreePath);

    // Совпадение по границе компонента пути: «…/Server-a» не должен ловить «…/Server-ab».
    public static bool Matches(IEnumerable<(string? Cwd, string Cmdline)> procs, string worktreePath)
    {
        var root = worktreePath.TrimEnd('/');
        var prefix = root + "/";
        foreach (var (cwd, cmd) in procs)
        {
            if (cwd is not null && (cwd == root || cwd.StartsWith(prefix, StringComparison.Ordinal))) return true;
            if (cmd.Contains(prefix, StringComparison.Ordinal) || cmd.EndsWith(root, StringComparison.Ordinal)
                || cmd.Contains(root + " ", StringComparison.Ordinal)) return true;
        }
        return false;
    }
}

// Монтирования ЗАПУЩЕННЫХ docker-контейнеров: bind-mount стенда (rs-*) или песочницы
// держит хостовое дерево, хотя процессы внутри контейнера видны с путями контейнера
// и пробой /proc не ловятся. Снимок строится один раз за проход (docker ps + inspect).
public interface IDockerMountProbe
{
    /// <summary>false — docker CLI/демон недоступны: контейнеров нет, монтирования не нужны.</summary>
    bool Available { get; }
    /// <summary>false — контейнер есть, но его монтирования не прочитаны: проект fail-closed
    /// (разрешена только категория 1 — очистка артефактов).</summary>
    bool Complete { get; }
    bool IsBusy(string worktreePath);
}

public sealed class DockerMountProbe : IDockerMountProbe
{
    private readonly List<string> _mounts = [];

    public bool Available { get; private set; }
    public bool Complete { get; private set; } = true;

    public DockerMountProbe(ILauncherFactory launchers)
    {
        try
        {
            var ids = Run(launchers, ["ps", "-q"]);
            if (ids is null) return;   // docker недоступен: контейнеров нет
            Available = true;
            foreach (var id in ids.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
            {
                var mounts = Run(launchers, ["inspect", "--format", "{{json .Mounts}}", id]);
                if (mounts is null) { Complete = false; continue; }
                _mounts.AddRange(ParseMounts(mounts));
            }
        }
        catch (Exception) { Complete = false; }
    }

    // Вывод `docker inspect --format '{{json .Mounts}}'`: [{"Type":"bind","Source":"/host/...",...}].
    // Пустой/битый JSON — пустой список монтирования (не ошибка: у контейнера их может не быть).
    public static IReadOnlyList<string> ParseMounts(string json)
    {
        var result = new List<string>();
        try
        {
            using var doc = JsonDocument.Parse(json);
            if (doc.RootElement.ValueKind != JsonValueKind.Array) return result;
            foreach (var el in doc.RootElement.EnumerateArray())
            {
                if (el.TryGetProperty("Source", out var src) && src.ValueKind == JsonValueKind.String)
                {
                    var path = src.GetString();
                    if (!string.IsNullOrEmpty(path)) result.Add(path);
                }
            }
        }
        catch (JsonException) { /* не разобрали — считаем, что монтирования не видны */ }
        return result;
    }

    public bool IsBusy(string worktreePath) => MountMatches(_mounts, worktreePath);

    // Совпадение по границе компонента пути — как у пробы процессов.
    public static bool MountMatches(IEnumerable<string> mounts, string worktreePath)
    {
        var root = worktreePath.TrimEnd('/');
        var prefix = root + "/";
        foreach (var mount in mounts)
        {
            var m = mount.TrimEnd('/');
            if (m == root || m.StartsWith(prefix, StringComparison.Ordinal)) return true;
        }
        return false;
    }

    private static string? Run(ILauncherFactory launchers, IReadOnlyList<string> args)
    {
        var process = launchers.Local.Start(new ProcessSpec
        {
            FileName = "docker",
            Args = args,
            Track = false,
        });
        try
        {
            var stdout = process.StandardOutput.ReadToEnd();
            if (!process.WaitForExit(10_000))
            {
                try { process.Kill(entireProcessTree: true); } catch (Exception) { /* уже мёртв */ }
                return null;
            }
            return process.ExitCode == 0 ? stdout : null;
        }
        finally
        {
            process.Dispose();
        }
    }
}