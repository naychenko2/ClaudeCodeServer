using System.Collections.Concurrent;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Files;
using ClaudeHomeServer.Services.Git;
using ClaudeHomeServer.Services.Tasks;

namespace ClaudeHomeServer.Services.Hygiene;

// Категории хвостов (разрез b3d57fd5 §2). Режим: Auto — чистится автоматически (S1/S3);
// ByButton — только по кнопке админа (S4/S5); Observe — только объём, действий нет;
// NotOurs — данные продукта, никогда.
public enum HygieneCategory
{
    TreeArtifacts = 1,
    MergedCleanTree = 2,
    TreesInsideProject = 3,
    DanglingEntries = 4,
    TmpDirs = 5,
    EmptySkeletons = 6,
    ReviewSlots = 7,
    MutationCopies = 8,
    AbandonedUnmerged = 9,
    OrphanCatalogs = 10,
    OldAttachments = 11,
    ToolCaches = 12,
    ForeignCatalogs = 13,
    ProductData = 14,
    // S25: артефакты деревьев с решением Skip (держат сессию/задачу/процесс, правки
    // моложе порога). План их не берёт — категория отдельная, чтобы кнопка не
    // обещала то, чего не уберёт, а место на диске не пропадало из снимка
    TreeArtifactsBlocked = 15,
}

public enum HygieneCategoryMode { Auto, ByButton, Observe, NotOurs }

public sealed record HygieneCategoryInfo(HygieneCategory Category, string Name, HygieneCategoryMode Mode)
{
    public int Id => (int)Category;
}

// Реестр категорий: снимок обязан нести запись на КАЖДУЮ (число, объём, режим),
// даже если детектор ничего не нашёл — панель строится по реестру, а не по находкам.
public static class HygieneCategories
{
    public static readonly IReadOnlyList<HygieneCategoryInfo> All =
    [
        new(HygieneCategory.TreeArtifacts, "Артефакты простаивающего дерева", HygieneCategoryMode.Auto),
        // S25: рядом с категорией 1 — строки артефактов стоят вместе; id при этом 15
        // (реестр дополняется в конец, прежние id не сдвигаются)
        new(HygieneCategory.TreeArtifactsBlocked, "Артефакты заблокированных деревьев", HygieneCategoryMode.Observe),
        new(HygieneCategory.MergedCleanTree, "Влитое чистое дерево", HygieneCategoryMode.Auto),
        new(HygieneCategory.TreesInsideProject, "Деревья внутри каталога проекта", HygieneCategoryMode.Auto),
        new(HygieneCategory.DanglingEntries, "Висячие записи", HygieneCategoryMode.Auto),
        new(HygieneCategory.TmpDirs, "/tmp по префиксам", HygieneCategoryMode.Auto),
        new(HygieneCategory.EmptySkeletons, "Пустые каталоги-скелеты", HygieneCategoryMode.Auto),
        new(HygieneCategory.ReviewSlots, "Слоты ревью без аренды", HygieneCategoryMode.Auto),
        new(HygieneCategory.MutationCopies, "Копии мутаций старше 24 ч", HygieneCategoryMode.Auto),
        new(HygieneCategory.AbandonedUnmerged, "Невлитое заброшенное дерево", HygieneCategoryMode.ByButton),
        new(HygieneCategory.OrphanCatalogs, "Каталоги-сироты", HygieneCategoryMode.ByButton),
        new(HygieneCategory.OldAttachments, ".cc-attachments старше 30 дн.", HygieneCategoryMode.ByButton),
        new(HygieneCategory.ToolCaches, "Кэши инструментов", HygieneCategoryMode.Observe),
        new(HygieneCategory.ForeignCatalogs, "Чужие каталоги", HygieneCategoryMode.Observe),
        new(HygieneCategory.ProductData, "Данные продукта", HygieneCategoryMode.NotOurs),
    ];

    public static HygieneCategoryInfo Info(HygieneCategory category) =>
        All.First(i => i.Category == category);
}

// Строки снимка инвентаря. Отдельные записи (не вложенные в InventorySnapshot): список
// параметров первичного конструктора record не видит его собственные вложенные типы.

// Категория в снимке: число объектов, объём, режим (авто/по кнопке/наблюдаем/не наша)
// и отметка точности размера («точно» — обход диска, «оценка» — бюджет исчерпан).
public sealed record InventoryCategoryEntry(int Id, string Name, string Mode, int Count, long Bytes,
    string SizePrecision);

// Проект в снимке: деревья с решением и причиной; Error — текст ошибки (список деревьев
// не получен), тогда Trees пуст и панель покажет проект плашкой. OwnerName — имя владельца
// (DisplayName, иначе Username; неизвестный владелец — null). Новые поля — параметрами в
// КОНЕЦ: старый inventory.json читается без миграции (STJ: нет поля — значение по умолчанию).
public sealed record InventoryProjectEntry(string ProjectId, string ProjectName, string? Error,
    IReadOnlyList<InventoryTreeEntry> Trees, string? OwnerName = null);

// Дерево в снимке: путь, HEAD, решение планировщика с причиной, размер с точностью,
// признаки «основное» и «вложено в каталог основного». LastActivityUtc — активность
// дерева (reflog, HEAD/index, корень, артефакты), по которой гейт меряет простой
// (HygienePlanner.SkipReason); у несуществующего дерева (висячая запис) — null.
public sealed record InventoryTreeEntry(string Path, string? Head, string Decision, string Reason,
    long SizeBytes, string SizePrecision, bool IsPrimary, bool Nested, DateTime? LastActivityUtc = null)
{
    // Диагностика вне категорий и плана: байты не входят в оценку «Освободить».
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public BuildAuditReport? BuildAudit { get; init; }
}

// Снимок инвентаря: когда собран (scannedAt), состояние скана, разбивка по 14 категориям
// и по проектам. Читателями: панель (S5) через HygieneInventoryStore и запись прохода.
public sealed record InventorySnapshot(
    DateTime ScannedAt,
    string ScanState,
    string Trigger,
    IReadOnlyList<InventoryCategoryEntry> Categories,
    IReadOnlyList<InventoryProjectEntry> Projects)
{
    public const string StateDone = "done";
}

// Детекторы хвостов → снимок. Инвентарь НИЧЕГО не удаляет: только измеряет и помечает
// решением (HygienePlanner) — удаление остаётся за HygieneExecutor (S1/S3/S4).
//
// Дорогой git-этап (влито/чисто/ignored) запускается только для деревьев, доживших до него
// (дешёвый этап пройден) — тот же порядок, что в ночном проходе. Ошибка одного проекта
// не роняет скан: проект уходит в снимок с текстом ошибки. Два одновременных скана одного
// проекта сериализуются семафором по проекту (не по экземпляру).
public sealed class HygieneInventory(
    GitService git,
    ProjectManager projects,
    TaskManager? tasks,
    SessionManager? sessions,
    ReviewTreePool? pool,
    ILauncherFactory launchers,
    HygieneSizeCache sizes,
    IConfiguration config,
    ILogger<HygieneInventory> log,
    UserStore? users)
{
    // Семафор по проекту: два параллельных скана не обходят один проект дважды
    private static readonly ConcurrentDictionary<string, SemaphoreSlim> ProjectLocks = new(StringComparer.Ordinal);

    // Пороги категорий 8 и 11 (разрез: копии мутаций старше 24 ч; .cc-attachments старше N дн.)
    private static readonly TimeSpan MutationMaxAge = TimeSpan.FromHours(24);
    private static readonly TimeSpan AttachmentMaxAge = TimeSpan.FromDays(30);
    // Категория 9: простой > 30 дн.
    private static readonly TimeSpan AbandonedIdle = TimeSpan.FromDays(30);

    // Швы тестов: источники фактов, пробы и пути, не зависящие от машины.
    internal Func<IReadOnlyList<Project>>? ProjectsProvider { get; set; }
    internal Func<Project, CancellationToken, Task<IReadOnlyList<GitWorktreeInfo>>>? TreesProvider { get; set; }
    internal Func<IWorktreeProcessProbe>? ProcessProbeFactory { get; set; }
    internal Func<IDockerMountProbe>? DockerProbeFactory { get; set; }
    internal Func<Project, GitWorktreeInfo, string?, HygieneFacts, CancellationToken, Task<HygieneFacts>>? ExpandFactsAsync { get; set; }
    internal Func<string>? TmpDirProvider { get; set; }
    // Шов тестов категории 5: перечисление записей /tmp. По умолчанию — TmpDirCleaner.MatchesIn;
    // тесты подсовывают устаревшие записи (файл удалён после перечисления) для проверки
    // «исчезнувший элемент пропускается, скан не роняет» (дефект 3f488c8e).
    internal Func<string, IReadOnlyList<FileSystemInfo>>? TmpEntriesProvider { get; set; }
    internal Func<string?>? MutationRootProvider { get; set; }
    internal Func<Project, string?>? WorktreesBaseProvider { get; set; }
    internal Func<string>? DataDirProvider { get; set; }
    // Шов тестов: имя владельца проекта для снимка. По умолчанию — резолв через UserStore.
    internal Func<Project, string?>? OwnerNameProvider { get; set; }

    public async Task<InventorySnapshot> ScanAsync(HygieneOptions options, string trigger, CancellationToken ct)
    {
        var scannedAt = DateTime.UtcNow;
        var nowUtc = DateTime.UtcNow;
        var idle = TimeSpan.FromHours(options.IdleHours);
        var probe = (ProcessProbeFactory ?? DefaultProcessProbe)();
        var docker = (DockerProbeFactory ?? DefaultDockerProbe)();
        var claims = new HygieneClaims(tasks, sessions, pool, probe, docker);
        sizes.BeginScan(TimeSpan.FromMinutes(options.PassBudgetMinutes));

        var projectEntries = new List<InventoryProjectEntry>();
        var acc = new Dictionary<HygieneCategory, (int Count, long Bytes, bool Exact)>();

        foreach (var project in ProjectsProvider?.Invoke() ?? projects.GetAll())
        {
            ct.ThrowIfCancellationRequested();
            // Worktree локального проекта лежат на его устройстве — сервер их не измеряет (G10)
            if (!ProjectCapabilities.FilesOnServer(project) || string.IsNullOrEmpty(project.RootPath)) continue;
            if (options.OnlyProjects is { Count: > 0 } only
                && !only.Contains(project.Id, StringComparer.Ordinal)) continue;

            var sem = ProjectLocks.GetOrAdd(project.Id, _ => new SemaphoreSlim(1, 1));
            await sem.WaitAsync(ct);
            try
            {
                var entry = await ScanProjectAsync(project, options, nowUtc, idle, probe, docker, claims, acc, ct);
                if (trigger == "manual" && entry.Error is null && !string.IsNullOrWhiteSpace(project.Id)
                    && config["WorktreeCleanup:AuditProjectId"] == project.Id)
                {
                    // Один явный проект, последовательно, только крупнейшие деревья. Порядок
                    // строк исходного снимка и решения планировщика при этом не меняются.
                    var audit = new NestedBuildAudit();
                    var rows = entry.Trees.ToArray();
                    foreach (var i in Enumerable.Range(0, rows.Length).Where(i => !rows[i].IsPrimary)
                                 .OrderByDescending(i => rows[i].SizeBytes).ThenBy(i => rows[i].Path, StringComparer.Ordinal)
                                 .Take(NestedBuildAudit.SampleSize))
                        rows[i] = rows[i] with { BuildAudit = audit.Measure(rows[i].Path, ct) };
                    entry = entry with { Trees = rows };
                }
                projectEntries.Add(entry);
            }
            finally
            {
                sem.Release();
            }
        }

        ScanNonProjectCategories(options, nowUtc, acc);
        return new InventorySnapshot(scannedAt, InventorySnapshot.StateDone, trigger, BuildCategories(acc), projectEntries);
    }

    // Аккумулятор категории: +1 к числу, +байты к объёму; «оценка» липкая — если хоть
    // один объект посчитан без точного обхода, категория помечается «оценка»
    private static void AddAcc(Dictionary<HygieneCategory, (int Count, long Bytes, bool Exact)> acc,
        HygieneCategory category, long bytes, bool exact)
    {
        if (!acc.TryGetValue(category, out var cur)) cur = (0, 0, true);
        acc[category] = (cur.Count + 1, cur.Bytes + bytes, cur.Exact && exact);
    }

    // Проект: список деревьев (ошибка — запись с текстом, скан продолжается), по каждому
    // дереву — решение планировщика и размер; категории 1–4, 6, 7, 9–11 собираются здесь же.
    private async Task<InventoryProjectEntry> ScanProjectAsync(
        Project project, HygieneOptions options, DateTime nowUtc, TimeSpan idle,
        IWorktreeProcessProbe probe, IDockerMountProbe docker, HygieneClaims claims,
        Dictionary<HygieneCategory, (int Count, long Bytes, bool Exact)> acc, CancellationToken ct)
    {
        IReadOnlyList<GitWorktreeInfo> trees;
        try
        {
            trees = await (TreesProvider ?? DefaultTreesProvider)(project, ct);
        }
        catch (Exception ex)
        {
            // Ошибка проекта — не тихий continue (аномалия 21.11): проект уходит в снимок
            // с текстом ошибки, панель покажет его плашкой
            log.LogWarning(ex, "Гигиена: инвентарь — список для {Root} не получен", project.RootPath);
            return new InventoryProjectEntry(project.Id, project.Name, ex.Message, [], ResolveOwnerName(project));
        }
        if (trees.Count == 0) return new InventoryProjectEntry(project.Id, project.Name, null, [], ResolveOwnerName(project));

        var mainPath = PathNormalizer.NormalizePath(trees[0].Path);
        var registered = new HashSet<string>(
            trees.Select(t => PathNormalizer.NormalizePath(t.Path)), StringComparer.Ordinal);
        // Вложенные деревья (категория 3): путь строго внутри основного каталога.
        // Размер основного дерева считается БЕЗ них — иначе хвосты удвоились бы.
        var nestedPaths = trees
            .Where(t => PathNormalizer.NormalizePath(t.Path) != mainPath
                        && WorktreeBuildArtifacts.IsStrictlyInside(mainPath, PathNormalizer.NormalizePath(t.Path)))
            .Select(t => PathNormalizer.NormalizePath(t.Path))
            .ToList();

        // Git-прелюдия не должна ронять скан: сломанный репозиторий — «кончик неизвестен»,
        // решение деградирует до «не кандидат» (fail-safe)
        string? branchTip = null;
        try
        {
            // Кончик ветки — тем же контрактом, что у ночного прохода: null при отсутствии
            // локальных main/master, без фолбэка на HEAD основного дерева (ревью R-S2, major 2)
            branchTip = await HygieneService.ResolveBranchTipAsync(git, project, ct);
        }
        catch (Exception ex) { log.LogDebug(ex, "Гигиена: инвентарь — git-факты проекта не получены"); }
        // Параллельный сбор фактов и размеров по деревьям (дефект 627d7933): дорогой
        // git-этап независим по деревьям, потолок — CollectParallelism. Аккумулятор
        // категорий заполняется последовательно из результатов: порядок записей
        // снимка и суммарные значения те же, что при последовательном обходе.
        var treeResults = await HygieneFanout.MapAsync(trees, options.CollectParallelism, ct,
            async (tree, token) =>
            {
                var isPrimary = PathNormalizer.NormalizePath(tree.Path) == mainPath;
                var nested = !isPrimary
                             && WorktreeBuildArtifacts.IsStrictlyInside(mainPath, PathNormalizer.NormalizePath(tree.Path));
                var exists = Directory.Exists(tree.Path);
                var facts = new HygieneFacts(
                    tree.Path, isPrimary, exists, tree.Locked,
                    exists && probe.IsBusy(tree.Path),
                    exists ? HygieneService.LastActivityUtc(tree.Path) : DateTime.MinValue,
                    exists && HasArtifacts(tree.Path, options),
                    Claim: claims.ReasonFor(project.Id, tree.Path));

                var skip = HygienePlanner.SkipReason(facts, nowUtc, idle);
                HygieneDecision decision;
                if (skip is not null)
                {
                    decision = new HygieneDecision(HygieneAction.Skip, skip);
                }
                else
                {
                    // Дорогой этап — только для доживших до него
                    if (options.RemoveMergedWorktrees && !tree.Locked)
                        facts = await (ExpandFactsAsync ?? DefaultExpandAsync)(project, tree, branchTip, facts, token);
                    decision = HygienePlanner.Decide(facts, nowUtc, idle, options.RemoveMergedWorktrees);
                    // Docker-монтирования не прочитаны: держателя исключить нельзя — fail-closed
                    if (!docker.Complete && decision.Action == HygieneAction.RemoveWorktree)
                        decision = facts.HasArtifacts
                            ? new HygieneDecision(HygieneAction.CleanArtifacts, "монтирования docker не прочитаны")
                            : new HygieneDecision(HygieneAction.Skip, "монтирования docker не прочитаны");
                }

                // Размер: у основного — без вложенных деревьев; у висячей записи нет каталога
                long size = 0;
                var exact = true;
                if (exists)
                    (size, exact) = sizes.SizeOf(tree.Path, isPrimary ? nestedPaths : null);
                // Простой дерева — та же активность, по которой гейт SkipReason меряет простой
                var entry = new InventoryTreeEntry(
                    tree.Path, tree.Head, decision.Action.ToString(), decision.Reason,
                    size, exact ? "точно" : "оценка", isPrimary, nested,
                    exists ? facts.LastActivityUtc : null);

                // Категории по дереву
                var cats = new List<(HygieneCategory Category, long Bytes, bool Exact)>();
                if (!exists) cats.Add((HygieneCategory.DanglingEntries, 0, true));
                if (!isPrimary && facts.HasArtifacts)
                {
                    var (ab, ae) = ArtifactSize(tree.Path, options);
                    // S25: категория 1 — только деревья, которые план реально берёт
                    // (решение ≠ Skip). Заблокированные (держат сессию/задачу/процесс,
                    // правки моложе порога) уходят в категорию 15: кнопка их не берёт,
                    // но место на диске они занимают — отдельная строка объясняет
                    // расхождение между инвентарём и планом
                    cats.Add(decision.Action == HygieneAction.Skip
                        ? (HygieneCategory.TreeArtifactsBlocked, ab, ae)
                        : (HygieneCategory.TreeArtifacts, ab, ae));
                }
                if (decision.Action == HygieneAction.RemoveWorktree) cats.Add((HygieneCategory.MergedCleanTree, size, exact));
                if (nested) cats.Add((HygieneCategory.TreesInsideProject, size, exact));
                // Категория 9: гейты пройдены (дешёвый этап), дерево чистое, ветка НЕ влита,
                // простой > 30 дн. — по кнопке, ветка остаётся
                if (!isPrimary && exists && skip is null
                    && facts.IsMerged == false && facts.IsClean == true)
                {
                    if (nowUtc - facts.LastActivityUtc > AbandonedIdle) cats.Add((HygieneCategory.AbandonedUnmerged, size, exact));
                }
                return (entry, cats);
            });

        var treeEntries = new List<InventoryTreeEntry>();
        foreach (var (entry, cats) in treeResults)
        {
            treeEntries.Add(entry);
            foreach (var (category, bytes, exact) in cats) AddAcc(acc, category, bytes, exact);
        }

        // Категории 6, 7, 10: каталоги в базе деревьев проекта (WorktreesBase),
        // не зарегистрированные в git worktree list
        var baseDir = (WorktreesBaseProvider ?? DefaultWorktreesBase)(project);
        if (baseDir is { } bd && Directory.Exists(bd))
        {
            var leases = pool?.ActiveLeasePaths() ?? [];
            foreach (var dir in SafeEnumerateDirs(bd))
            {
                var norm = PathNormalizer.NormalizePath(dir);
                var (bytes, exact) = sizes.SizeOf(dir);
                // Категория 7: слот ревью — каталог с маркером, без активной аренды.
                // Проверяется ДО пропуска зарегистрированных: слоты — тоже worktree репозитория.
                if (File.Exists(dir + ReviewTreePool.MarkerSuffix)
                    && !leases.Any(l => PathNormalizer.NormalizePath(l) == norm))
                    AddAcc(acc, HygieneCategory.ReviewSlots, bytes, exact);
                if (registered.Contains(norm)) continue;
                var empty = !Directory.EnumerateFileSystemEntries(dir).Any();
                if (empty) AddAcc(acc, HygieneCategory.EmptySkeletons, bytes, exact);
                else AddAcc(acc, HygieneCategory.OrphanCatalogs, bytes, exact);
            }
        }

        // Категория 11: .cc-attachments старше 30 дн. (по кнопке; предупреждение — S5)
        var attachments = Path.Combine(project.RootPath, ".cc-attachments");
        if (Directory.Exists(attachments))
        {
            foreach (var file in SafeEnumerateFiles(attachments))
            {
                if (nowUtc - File.GetLastWriteTimeUtc(file) < AttachmentMaxAge) continue;
                AddAcc(acc, HygieneCategory.OldAttachments, new FileInfo(file).Length, true);
            }
        }

        return new InventoryProjectEntry(project.Id, project.Name, null, treeEntries, ResolveOwnerName(project));
    }

    // Категории 5, 8, 12–14: не привязаны к списку деревьев проектов.
    private void ScanNonProjectCategories(
        HygieneOptions options, DateTime nowUtc,
        Dictionary<HygieneCategory, (int Count, long Bytes, bool Exact)> acc)
    {
        // Категория 5: /tmp по префиксам (источник — TmpDirCleaner.MatchesIn). /tmp изменчив:
        // запись может исчезнуть между перечислением и чтением — f.Length бросает
        // FileNotFoundException, а SizeOf исчезнувшего каталога вернул бы (0, true) и завысил
        // число. Исчезнувший элемент пропускаем, весь скан не роняем (дефект 3f488c8e:
        // исключение → RunInventorySafeAsync → null → scan_failed → 503).
        var tmpDir = (TmpDirProvider ?? (() => Path.GetTempPath()))();
        foreach (var entry in (TmpEntriesProvider ?? TmpDirCleaner.MatchesIn)(tmpDir))
        {
            try
            {
                if (entry is DirectoryInfo dir && dir.LinkTarget is null)
                {
                    // Исчезнувший каталог пропускаем: SizeOf вернул бы (0, true) и завысил число
                    if (!Directory.Exists(dir.FullName)) continue;
                    var (b, e) = sizes.SizeOf(dir.FullName);
                    AddAcc(acc, HygieneCategory.TmpDirs, b, e);
                }
                else if (entry is FileInfo f && f.LinkTarget is null) AddAcc(acc, HygieneCategory.TmpDirs, f.Length, true);
                else AddAcc(acc, HygieneCategory.TmpDirs, 0, true);
            }
            catch (IOException) { /* исчез во время скана — пропуск */ }
            catch (UnauthorizedAccessException) { /* недоступен — пропуск */ }
        }

        // Категория 8: копии мутаций старше 24 ч (~/.cache/ccs-mutation)
        var mutRoot = (MutationRootProvider ?? DefaultMutationRoot)();
        if (mutRoot is { } mr && Directory.Exists(mr))
        {
            foreach (var dir in SafeEnumerateDirs(mr))
            {
                if (nowUtc - Directory.GetLastWriteTimeUtc(dir) < MutationMaxAge) continue;
                var (b, e) = sizes.SizeOf(dir);
                AddAcc(acc, HygieneCategory.MutationCopies, b, e);
            }
        }

        // Категории 12–13: пути наблюдения из конфига (WorktreeCleanup:ObservePaths) —
        // только объём, действий нет
        foreach (var observe in options.ObservePaths ?? [])
        {
            var category = observe.Category switch
            {
                (int)HygieneCategory.ToolCaches => HygieneCategory.ToolCaches,
                (int)HygieneCategory.ForeignCatalogs => HygieneCategory.ForeignCatalogs,
                _ => (HygieneCategory?)null,
            };
            if (category is null || !Directory.Exists(observe.Path)) continue;
            var (b, e) = sizes.SizeOf(observe.Path);
            AddAcc(acc, category.Value, b, e);
        }

        // Категория 14: данные продукта — никогда, в панели одна строка с объёмом
        var dataDir = (DataDirProvider ?? (() => ClaudeHomeServer.Services.Composition.SubsystemHostingExtensions
            .ResolveDataDir(config)))();
        if (Directory.Exists(dataDir))
        {
            var (b, e) = sizes.SizeOf(dataDir);
            AddAcc(acc, HygieneCategory.ProductData, b, e);
        }
    }

    private static IReadOnlyList<InventoryCategoryEntry> BuildCategories(
        Dictionary<HygieneCategory, (int Count, long Bytes, bool Exact)> acc) =>
        HygieneCategories.All.Select(info =>
        {
            var found = acc.TryGetValue(info.Category, out var cur);
            return new InventoryCategoryEntry(
                info.Id, info.Name, info.Mode.ToString(),
                found ? cur.Count : 0, found ? cur.Bytes : 0,
                !found || cur.Exact ? "точно" : "оценка");
        }).ToList();

    // Размер артефактов дерева: каталоги в дереве + вынесенный CCS_BUILD_ROOT/<имя>
    private (long Bytes, bool Exact) ArtifactSize(string treePath, HygieneOptions options)
    {
        long bytes = 0;
        var exact = true;
        foreach (var dir in WorktreeBuildArtifacts.InTreeDirs(treePath, options.CleanNodeModules))
        {
            var (b, e) = sizes.SizeOf(dir);
            bytes += b;
            exact &= e;
        }
        if (WorktreeBuildArtifacts.ExternalDirFor(treePath) is { } ext && Directory.Exists(ext))
        {
            var (b, e) = sizes.SizeOf(ext);
            bytes += b;
            exact &= e;
        }
        return (bytes, exact);
    }

    // Дорогой git-этап по образцу ночного прохода: влитость — к кончику ветки по умолчанию,
    // чистота и ignored — только для доживших до этапа
    private async Task<HygieneFacts> DefaultExpandAsync(
        Project project, GitWorktreeInfo tree, string? branchTip, HygieneFacts facts, CancellationToken ct)
    {
        bool? merged = tree.Head is { Length: > 0 } head && branchTip is { Length: > 0 } tip
            ? await git.IsAncestorStrictAsync(project.OwnerId, project.RootPath, head, tip, ct)
            : null;
        // Чистота — свойство дерева, а не следствие влитости: категория 9 («Невлитое
        // заброшенное дерево») требует IsClean == true при IsMerged == false. Считать её
        // только при merged == true делало категорию 9 недостижимой в проде (ревью R-S2, major 1).
        var clean = await IsCleanAsync(project, tree.Path, ct);
        var ignored = await git.IgnoredFilePathsAsync(project.OwnerId, tree.Path, ct);
        // null (сбой git) НЕ подменяем []: инвентарь обещал бы снос там, где проход его
        // не сделает — Decide на null снос запрещает (fail-closed, единый контракт с проходом)
        return facts with { IsMerged = merged, IsClean = clean, IgnoredFiles = ignored };
    }

    private async Task<bool?> IsCleanAsync(Project project, string treePath, CancellationToken ct)
    {
        try
        {
            var st = await git.StatusPathsAsync(project.OwnerId, treePath, ct);
            return st.IsRepo && st.Staged.Count == 0 && st.Unstaged.Count == 0 && st.Untracked.Count == 0;
        }
        catch (Exception) { return null; }
    }

    // Имя владельца проекта для снимка: шов тестов или продовый резолв через UserStore
    private string? ResolveOwnerName(Project project) =>
        (OwnerNameProvider ?? DefaultOwnerName)(project);

    // Боевой резолв: непустой DisplayName, иначе Username; неизвестный id — null
    private string? DefaultOwnerName(Project project)
    {
        var user = project.OwnerId is { } ownerId ? users?.GetById(ownerId) : null;
        if (user is null) return null;
        return string.IsNullOrEmpty(user.DisplayName) ? user.Username : user.DisplayName;
    }

    private IWorktreeProcessProbe DefaultProcessProbe() => new ProcWorktreeProcessProbe();
    private IDockerMountProbe DefaultDockerProbe() => new DockerMountProbe(launchers);
    private Task<IReadOnlyList<GitWorktreeInfo>> DefaultTreesProvider(Project p, CancellationToken ct) =>
        git.WorktreeListAsync(p.OwnerId, p.RootPath, ct);
    private string? DefaultWorktreesBase(Project p) => sessions?.WorktreesBase(p.OwnerId, p);
    private static string DefaultMutationRoot() =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".cache", "ccs-mutation");

    private static bool HasArtifacts(string path, HygieneOptions options) =>
        WorktreeBuildArtifacts.InTreeDirs(path, options.CleanNodeModules).Count > 0
        || (WorktreeBuildArtifacts.ExternalDirFor(path) is { } ext && Directory.Exists(ext));

    private static IEnumerable<string> SafeEnumerateDirs(string dir)
    {
        try { return Directory.EnumerateDirectories(dir).ToList(); }
        catch (Exception) { return []; }
    }

    private static IEnumerable<string> SafeEnumerateFiles(string dir)
    {
        try { return Directory.EnumerateFiles(dir, "*", SearchOption.AllDirectories).ToList(); }
        catch (Exception) { return []; }
    }
}