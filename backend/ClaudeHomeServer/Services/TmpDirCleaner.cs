using ClaudeHomeServer.Services.Files;
namespace ClaudeHomeServer.Services;

// Уборка /tmp от временных каталогов тестов и сборки CCS. Тесты не всегда прибирают за
// собой (26.10.2026: 284 тыс. записей, ~45 ГБ), поэтому страхуемся таймером. Чистится
// ТОЛЬКО по префиксам из списка и только то, что старше порога; симлинки не разыменовываются.
public static class TmpDirCleaner
{
    public static readonly string[] Prefixes =
    [
        "team_wave_tests_", "task_exec_join_tests_", "task_stall_tests_", "task_exec_hold_tests_",
        "sess_status_tests_", "tool_call_leak_tests_", "task_device_wait_", "team_blocker_resolve_",
        "hub_leave_tests_", "smgr_", "voice_tests_", "task_report_tests_",
        "ccs-pluginpkg-", "ccs-plugins-", "ccs-ocr-", "ccs-manifest-",
        "gw_", "gw-device-", "hands-", "cgpp_", "brancher_dst_",
    ];

    // S18-д: MSBuild* намеренно НЕ в списке — это общий артефакт .NET, не маркер CCS:
    // сокеты MSBuild<pid> привязаны к живым узлам сборки (снос рвёт сборку), MSBuildTemp*
    // — временные каталоги dotnet. Инвариант: чужой артефакт и сокет живого процесса
    // не сносятся.

    // Сокеты отладчика и диагностики привязаны к pid: у живого процесса они нужны сколько
    // бы ни жили, чистим только осиротевшие (pid мёртв).
    private static readonly string[] PidPrefixes = ["clr-debug-pipe-", "dotnet-diagnostic-"];

    public static bool Matches(string name) =>
        Prefixes.Any(p => name.StartsWith(p, StringComparison.Ordinal))
        || PidPrefixes.Any(p => name.StartsWith(p, StringComparison.Ordinal));

    // Записи tmpDir, подходящие под префиксы (источник данных инвентаря, категория 5):
    // только просмотр, ничего не удаляет.
    public static IReadOnlyList<FileSystemInfo> MatchesIn(string tmpDir)
    {
        try
        {
            return new DirectoryInfo(tmpDir).EnumerateFileSystemInfos()
                .Where(e => Matches(e.Name)).ToList();
        }
        catch (Exception) { return []; }
    }

    /// <summary>pid из имени сокета («dotnet-diagnostic-1234-…»); null — имя не такого вида.</summary>
    public static int? PidOf(string name)
    {
        foreach (var p in PidPrefixes)
        {
            if (!name.StartsWith(p, StringComparison.Ordinal)) continue;
            var digits = new string(name[p.Length..].TakeWhile(char.IsAsciiDigit).ToArray());
            return int.TryParse(digits, out var pid) ? pid : null;
        }
        return null;
    }

    public record Result(int Removed, int Failed, long Bytes);

    // Кандидаты на удаление: префиксы из списка, старше порога, pid-сокеты только осиротевшие.
    // Общий перечень для Clean (снос) и Scan (инвентаризация DryRun) — дефект efc0cf1d:
    // сухой режим обязан видеть то же, что снесло бы Mode=On.
    private static List<FileSystemInfo> CandidatesIn(string tmpDir, DateTime nowUtc, TimeSpan maxAge,
        Func<int, bool> pidAlive)
    {
        List<FileSystemInfo> entries;
        try { entries = new DirectoryInfo(tmpDir).EnumerateFileSystemInfos().ToList(); }
        catch (Exception) { return []; }

        var result = new List<FileSystemInfo>();
        foreach (var entry in entries)
        {
            if (!Matches(entry.Name)) continue;
            if (nowUtc - entry.LastWriteTimeUtc < maxAge) continue;
            if (PidOf(entry.Name) is { } pid && pidAlive(pid)) continue;
            result.Add(entry);
        }
        return result;
    }

    // Инвентаризация без удаления (Mode != On): сколько записей было бы снесено.
    // Failed всегда 0, Bytes 0 — FreedBytes от /tmp в сухом режиме равен нулю.
    public static Result Scan(string tmpDir, DateTime nowUtc, TimeSpan maxAge, Func<int, bool>? pidAlive = null)
    {
        pidAlive ??= pid => Directory.Exists("/proc/" + pid);
        return new Result(CandidatesIn(tmpDir, nowUtc, maxAge, pidAlive).Count, 0, 0);
    }

    public static Result Clean(string tmpDir, DateTime nowUtc, TimeSpan maxAge, Func<int, bool>? pidAlive = null)
    {
        pidAlive ??= pid => Directory.Exists("/proc/" + pid);
        int removed = 0, failed = 0;
        long bytes = 0;

        foreach (var entry in CandidatesIn(tmpDir, nowUtc, maxAge, pidAlive))
        {
            try
            {
                if (entry is DirectoryInfo dir && dir.LinkTarget is null)
                {
                    bytes += WorktreeBuildArtifacts.SizeOf(dir.FullName);
                    dir.Delete(true);
                }
                else
                {
                    if (entry is FileInfo f && f.LinkTarget is null) bytes += f.Length;
                    entry.Delete();
                }
                removed++;
            }
            catch (Exception) { failed++; }
        }
        return new Result(removed, failed, bytes);
    }
}
