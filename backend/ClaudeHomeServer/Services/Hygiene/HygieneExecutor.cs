using System.Text.Json;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Files;
using ClaudeHomeServer.Services.Git;

namespace ClaudeHomeServer.Services.Hygiene;

// Кандидат на удаление/очистку: решение планировщика + всё, что нужно git для сноса
// и перепроверки (Head — sha кончика ветки дерева).
public sealed record HygieneCandidate(
    string ProjectId,
    string? OwnerId,
    string RootPath,
    string TreePath,
    string? Head,
    HygieneAction Action,
    string Reason);

// Курсор продолжения: когда проход упёрся в потолок или бюджет, следующая ночь продолжает
// не с начала, а сразу за этим объектом (порядок сортировки: ProjectId, затем TreePath).
// Полный проход без потолка курсор очищает.
public sealed record HygieneCursor(string ProjectId, string TreePath, DateTime UpdatedAtUtc)
{
    public static HygieneCursor? Load(string path)
    {
        try
        {
            if (!File.Exists(path)) return null;
            return JsonSerializer.Deserialize<HygieneCursor>(File.ReadAllText(path));
        }
        catch (Exception) { return null; }
    }

    public void Save(string path)
    {
        var dir = Path.GetDirectoryName(path);
        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
        File.WriteAllText(path, JsonSerializer.Serialize(this));
    }
}

// Пропуск объекта при исполнении плана: путь и причина (перепроверка гейтов, слот ревью,
// отказ git на снос) — уходит в ответ POST /clean (S4) как skipped[{path, reason}].
public sealed record HygieneSkip(string Path, string Reason);

// Единственная точка удаления гигиены. Инвариант: ни одно дерево не сносится, пока не
// пройдены все гейты — перепроверка (recheck) перед каждым объектом, снос ТОЛЬКО force:false
// (git сам откажет грязному или заблокированному дереву), слоты ревью — никогда (через пул).
// Потолки: MaxRemovalsPerPass (сносы), PassBudgetMinutes (время), PauseUntil (пауза до).
public sealed class HygieneExecutor(GitService git, ILogger<HygieneExecutor> log)
{
    // Skips/RemovedPaths/CleanedPaths — списки для ручного clean (S4): skipped[{path, reason}],
    // removed[] — только реально снесённые деревья, cleaned[] — деревья, у которых снесён
    // только мусор (артефакты). Дефолт null — существующие 6-арные вызовы new(...) ночного
    // прохода не ломаются.
    public record Outcome(int Removed, int Cleaned, int Skipped, long FreedBytes,
        string? Aborted, HygieneCursor? Cursor,
        IReadOnlyList<HygieneSkip>? Skips = null, IReadOnlyList<string>? RemovedPaths = null,
        IReadOnlyList<string>? CleanedPaths = null);

    // Шов тестов: часы прохода.
    internal Func<DateTime> UtcNow { get; set; } = () => DateTime.UtcNow;

    // Уступка тяжёлым сборкам: читаем ЕДИНСТВЕННЫЙ на процесс счётчик (BuildConcurrencyGate.Instance),
    // свой семафор не заводим (разрез §3.2). Дефолт null — уступка выключена: тесты не зависят
    // от глобального Instance (чужой занятый слот не должен ронять проходы, как в
    // WorktreeBuildWarmupTests), а бой передаёт глобальный гейт при подключении (после S2).
    internal const string BuildYield = "уступка тяжёлым сборкам (BuildConcurrencyGate)";
    internal BuildConcurrencyGate? Gate { get; set; }

    // yieldToHeavyBuilds — уступать ли тяжёлым сборкам (BuildConcurrencyGate). Дефолт true:
    // авто-проходы (ночь, диск, событийные, скоуп, daypass) уступают как раньше. Ручная
    // чистка (POST /clean) передаёт false — человек нажал сам, непрерывные сборки не
    // должны вечно обрывать его проход. Решение об уступке остаётся здесь (инвариант
    // «удаляет только HygieneExecutor»): вызывающий лишь передаёт признак.
    public async Task<Outcome> ExecuteAsync(
        IReadOnlyList<HygieneCandidate> candidates,
        HygieneOptions options,
        HygieneCursor? cursor,
        Func<HygieneCandidate, CancellationToken, Task<string?>> recheck,
        CancellationToken ct,
        bool yieldToHeavyBuilds = true,
        Func<CancellationToken, Task<bool>>? resumeAfterBuild = null)
    {
        // Гейт режима В ТОЧКЕ УДАЛЕНИЯ: S3/S4 по контракту зовут исполнитель напрямую, а боевой
        // конфиг по умолчанию DryRun — снос возможен только при Mode On. Инвариант «удаляет
        // только HygieneExecutor» читается целиком: исполнитель — единственное место, где
        // решается, можно ли удалять, и режим здесь не зависит от вызывающего.
        if (options.Mode != HygieneMode.On)
            return new(0, 0, 0, 0, $"режим не On ({options.Mode})", cursor);

        var now = UtcNow();
        if (options.IsPaused(now))
            return new(0, 0, 0, 0, $"пауза до {options.PauseUntil:yyyy-MM-dd HH:mm} UTC", cursor);

        var ordered = candidates
            .OrderBy(c => c.ProjectId, StringComparer.Ordinal)
            .ThenBy(c => c.TreePath, StringComparer.Ordinal)
            .ToList();
        if (cursor is not null)
            ordered = ordered.Where(c => AfterCursor(c, cursor)).ToList();

        var budget = TimeSpan.FromMinutes(options.PassBudgetMinutes);
        var start = UtcNow();
        int removed = 0, cleaned = 0, skipped = 0;
        long freed = 0;
        var lastWorked = cursor;
        string? aborted = null;
        var skips = new List<HygieneSkip>();
        var removedPaths = new List<string>();
        var cleanedPaths = new List<string>();

        foreach (var cand in ordered)
        {
            ct.ThrowIfCancellationRequested();
            if (removed >= options.MaxRemovalsPerPass)
            {
                aborted = $"потолок сносов достигнут ({options.MaxRemovalsPerPass})";
                break;
            }
            if (UtcNow() - start >= budget)
            {
                aborted = $"бюджет прохода исчерпан ({options.PassBudgetMinutes} мин)";
                break;
            }
            // Ровно одна попытка продолжения в рамках ТОГО ЖЕ бюджета и курсора.
            // Ручной проход не ждёт и не вызывает callback. Слот сборки не занимаем.
            if (yieldToHeavyBuilds && Gate is { } gate && gate.Available < gate.Limit)
            {
                if (resumeAfterBuild is null || !await resumeAfterBuild(ct) || gate.Available < gate.Limit)
                {
                    aborted = BuildYield;
                    break;
                }
                resumeAfterBuild = null;
                ct.ThrowIfCancellationRequested();
                if (UtcNow() - start >= budget)
                {
                    aborted = $"бюджет прохода исчерпан ({options.PassBudgetMinutes} мин)";
                    break;
                }
            }

            if (await recheck(cand, ct) is { } reason)
            {
                log.LogInformation("Гигиена: {Path} пропущен при перепроверке: {Reason}", cand.TreePath, reason);
                skips.Add(new HygieneSkip(cand.TreePath, reason));
                skipped++;
                continue;
            }

            // Пока перечитывали git и держателей, могла начаться следующая сборка.
            ct.ThrowIfCancellationRequested();
            if (yieldToHeavyBuilds && Gate is { } active && active.Available < active.Limit)
            {
                aborted = BuildYield;
                break;
            }

            switch (cand.Action)
            {
                case HygieneAction.RemoveWorktree:
                    // Слоты ревью сносит только пул (RemoveSlotsOfWaveAsync): у слотов force:true
                    // и свой маркер — гигиена их не трогает.
                    if (File.Exists(cand.TreePath + ReviewTreePool.MarkerSuffix))
                    {
                        log.LogInformation("Гигиена: {Path} — слот ревью, снос через пул", cand.TreePath);
                        skips.Add(new HygieneSkip(cand.TreePath, "слот ревью, снос через пул"));
                        skipped++;
                        continue;
                    }
                    try
                    {
                        var size = WorktreeBuildArtifacts.SizeOf(cand.TreePath);
                        // force:false — единственный допустимый режим сноса гигиены
                        await git.WorktreeRemoveAsync(cand.OwnerId, cand.RootPath, cand.TreePath, force: false, ct);
                        freed += size;
                        removed++;
                        removedPaths.Add(cand.TreePath);
                        lastWorked = new HygieneCursor(cand.ProjectId, cand.TreePath, UtcNow());
                    }
                    catch (Exception ex)
                    {
                        log.LogWarning(ex, "Гигиена: {Path} не снят", cand.TreePath);
                        skips.Add(new HygieneSkip(cand.TreePath, ex.Message));
                        skipped++;
                    }
                    break;
                case HygieneAction.CleanArtifacts:
                    freed += WorktreeBuildArtifacts.Clean(cand.TreePath, options.CleanNodeModules);
                    cleaned++;
                    // Снесён только мусор, дерево живо — в removed[] не попадает (инвариант
                    // «removed[] — только реально снесённые деревья»), путь в отдельный cleaned[]
                    cleanedPaths.Add(cand.TreePath);
                    lastWorked = new HygieneCursor(cand.ProjectId, cand.TreePath, UtcNow());
                    break;
                default:
                    skipped++;
                    break;
            }
        }

        // Проход прошёл до конца — курсор не нужен, следующая ночь начнёт с начала
        if (aborted is null) lastWorked = null;
        return new(removed, cleaned, skipped, freed, aborted, lastWorked,
            skips, removedPaths, cleanedPaths);
    }

    // internal (InternalsVisibleTo): дневной лёгкий проход (S7) режет список кандидатов
    // потолком MaxLightTreesPerPass в том же порядке — фильтр курсора не дублируем.
    internal static bool AfterCursor(HygieneCandidate c, HygieneCursor cursor)
    {
        var byProject = StringComparer.Ordinal.Compare(c.ProjectId, cursor.ProjectId);
        return byProject > 0 || (byProject == 0 && StringComparer.Ordinal.Compare(c.TreePath, cursor.TreePath) > 0);
    }
}