using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Files;
using ClaudeHomeServer.Services.Git;
using ClaudeHomeServer.Services.Tasks;

namespace ClaudeHomeServer.Services.Hygiene;

// Ночная уборка worktree и /tmp + тревога о нехватке места на корне (бывший WorktreeCleanupService).
//
// Зачем: каждый worktree исполнителя копит ~15 ГБ bin/obj, дерево закрытой задачи никто не
// чистит (25.10.2026 корень дошёл до 99 %, 352 ГБ сборок в 69 деревьях). Основная защита —
// вынос артефактов (CCS_BUILD_ROOT, WorktreeBuildArtifacts) и снос деревьев при закрытии
// (GitService.WorktreeRemoveAsync); этот сервис — страховка для тех, кто остался.
//
// Режим (секция WorktreeCleanup, перечитывается каждый тик): Off — только тревога о диске;
// DryRun — проход с решениями в журнал, без удаления; On — удаление через HygieneExecutor
// (единственная точка удаления, force:false, перепроверка гейтов на каждом объекте).
// Тревога о диске НЕ зависит от режима: выключив уборку, нельзя выключать уведомление о месте.
//
// Раз в час: проверка свободного места (тревога админам с кулдауном; ниже порога — срочный
// проход с триггером "disk"). Раз в сутки, в ночном окне: проход по worktree
// (busy/простой/влито → CleanArtifacts или RemoveWorktree) и /tmp.
// Итог каждого прохода — строка в журнале data/worktree-cleanup.log.
//
// Событийная очередь (S3): запросы от TaskCompleted/TaskDeleted кладёт только подписчик
// (HygieneTriggers, без I/O в потоке события); исполняет QueueLoopAsync — скоуп-проход
// одного проекта с отложенным запуском 2 ч и объёмом по триггеру (шаг — только артефакты).
public class HygieneService(
    IConfiguration config,
    ProjectManager projects,
    GitService git,
    TaskManager? tasks,
    UserStore users,
    NotificationService notifications,
    SessionManager sessions,
    ReviewTreePool? pool,
    ILauncherFactory launchers,
    HygieneExecutor executor,
    HygieneInventory inventory,
    HygieneInventoryStore inventoryStore,
    HygienePassHistory history,
    HygieneRuntimeSettings runtime,
    HygieneQueue queue,
    ILogger<HygieneService> log) : BackgroundService
{
    private static readonly TimeSpan Tick = TimeSpan.FromMinutes(30);
    private static readonly TimeSpan StartupDelay = TimeSpan.FromMinutes(5);

    private DateTime _lastPassLocalDate = DateTime.MinValue;
    private DateTime _lastInventoryLocalDate = DateTime.MinValue;
    private DateTime _lastAlertUtc = DateTime.MinValue;
    // Время последнего дневного лёгкого прохода (S7): проход идёт не чаще раза в час
    private DateTime _lastDayPassUtc = DateTime.MinValue;
    // Общий флаг «проход идёт» (S7): дневной лёгкий и ночной проходы не пересекаются —
    // второй не стартует, пока первый работает. 0/1 через Interlocked.
    private int _passRunning;
    // Последний снимок инвентаря: категории для записи прохода берутся из него
    private InventorySnapshot? _lastSnapshot;

    // Швы тестов общего флага (S7): удержать «проход идёт» — второй не стартует
    internal bool PassInProgress => Volatile.Read(ref _passRunning) == 1;
    internal bool TryBeginPass() => Interlocked.CompareExchange(ref _passRunning, 1, 0) == 0;
    private void EndPass() => Volatile.Write(ref _passRunning, 0);

    public record ProjectError(string ProjectId, string ProjectName, string Message);

    public record PassReport(int Scanned, int Cleaned, int Removed, int Skipped, long FreedBytes,
        TmpDirCleaner.Result Tmp, string? Aborted,
        IReadOnlyList<ProjectError>? Errors = null, HygieneMode Mode = HygieneMode.DryRun);

    // Швы тестов: источники фактов, пробы и отправка тревоги.
    internal Func<IReadOnlyList<Project>>? ProjectsProvider { get; set; }
    internal Func<Project, CancellationToken, Task<IReadOnlyList<GitWorktreeInfo>>>? TreesProvider { get; set; }
    internal Func<IWorktreeProcessProbe>? ProcessProbeFactory { get; set; }
    internal Func<IDockerMountProbe>? DockerProbeFactory { get; set; }
    internal Func<long>? FreeBytesProvider { get; set; }
    internal Func<IEnumerable<User>>? AdminsProvider { get; set; }
    internal Func<string, string, string, string, string, string, string?, bool, Task>? AlertSender { get; set; }
    // Шов тестов: каталог /tmp для уборки категории 5 (по умолчанию — системный tmp).
    internal Func<string>? TmpDirProvider { get; set; }
    // Шов тестов: дорогой git-этап (влито/чисто/ignored) — та же форма, что у
    // HygieneInventory.ExpandFactsAsync. Позволяет мерить потолок одновременности
    // без настоящих git-процессов (дефект 627d7933).
    internal Func<Project, GitWorktreeInfo, string?, HygieneFacts, CancellationToken, Task<HygieneFacts>>? ExpandFactsAsync { get; set; }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        // Очередь событий (S3): QueueLoopAsync идёт параллельно тикам — сам цикл завершается
        // по отмене (TakeReadyAsync смотрит stoppingToken), ошибки проходов логирует внутри.
        var queueLoop = QueueLoopAsync(stoppingToken);

        try
        {
            try { await Task.Delay(StartupDelay, stoppingToken); }
            catch (OperationCanceledException) { return; }

            // Старт сервера — только инвентарь, без удалений (урок миграции 25.11: первый проход
            // во время переноса данных снял 32 дерева). Инвентарь не удаляет ничего по построению.
            await RunInventorySafeAsync(CurrentOptions(), "startup", stoppingToken);

            while (!stoppingToken.IsCancellationRequested)
            {
                try
                {
                    // Режим и потолки перечитываются каждый тик: смена Mode в конфиге не требует рестарта.
                    // Поверх конфига применяются runtime-оверрайды админки (S4): режим и пауза с PUT /settings
                    var options = CurrentOptions();
                    await TickAsync(options, stoppingToken);
                }
                catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { break; }
                catch (Exception ex)
                {
                    log.LogError(ex, "Гигиена: проход не выполнен");
                }

                try { await Task.Delay(Tick, stoppingToken); }
                catch (OperationCanceledException) { break; }
            }
        }
        finally
        {
            // Цикл очереди завершается по отмене и ошибки пишет сам — ждём его без повторного броска
            try { await queueLoop; } catch (Exception) { /* уже залогирован */ }
        }
    }

    // Цикл очереди событий (S3): забирает готовую пачку запросов из HygieneQueue (склейка по
    // проекту, отложенный запуск 2 ч, устаревшие отброшены) и исполняет скоуп-проход на каждый.
    // Два вызова: подписчик (HygieneTriggers) только пишет в Channel, исполняет этот цикл.
    // Ошибка прохода — в лог и историю прохода (RunPassCoreAsync пишет историю), наружу исключений нет.
    internal async Task QueueLoopAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            IReadOnlyList<HygieneRequest> ready;
            try
            {
                ready = await queue.TakeReadyAsync(ct);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { return; }
            catch (Exception ex)
            {
                log.LogError(ex, "Гигиена: чтение очереди событий не удалось");
                continue;
            }

            // Пустая пачка — все запросы устарели: ситуация уже изменилась, хвосты доберёт ночной проход
            foreach (var req in ready)
            {
                if (ct.IsCancellationRequested) return;
                try
                {
                    await RunScopedPassAsync(req, CurrentOptions(), ct);
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested) { return; }
                catch (Exception ex)
                {
                    log.LogError(ex, "Гигиена: событийный проход по проекту {ProjectId} (триггер {Trigger}) не выполнен",
                        req.ProjectId, req.Trigger);
                }
            }
        }
    }

    // S17-d (R-S17 major 1): гейт по эффективному режиму — Mode=On при ПУСТОМ белом
    // списке (OnlyProjects=null значит «все серверные проекты»): автоматические проходы
    // по всему парку (ночной, дисковый, дневной лёгкий) не стартуют. Подтверждение
    // человека — белый список в конфиге. DryRun ничего не удаляет по построению —
    // проходы разрешены и без списка.
    // S23: событийный проход прикрыт тем же гейтом — инвариант «автоматический снос
    // не выходит за белый список» без исключений: событийный проход чистит деревья
    // задачи, а не только артефакты, и при снятом списке риск ровно тот же, что у
    // прохода по всему парку (гейт в RunScopedPassAsync).
    // S26: WorktreeCleanup:AllowAllProjects=true — осознанное разрешение (решение:
    // уборка должна работать по всем проектам) уборки по ВСЕМ серверным проектам при
    // пустом OnlyProjects: гейт не срабатывает. По умолчанию флаг false — защита S17
    // действует; гейты на объект (влито, чисто, не занято, ignored) не снимаются.
    private static bool BlockedByEmptyWhitelist(HygieneOptions options) =>
        options.Mode == HygieneMode.On
        && !options.AllowAllProjects
        && options.OnlyProjects is not { Count: > 0 };

    // S26: общая подсказка логов/тревоги о заблокированном проходе: пустой список —
    // блок, а не тупик: у админа два пути — белый список или явный флаг.
    internal const string EmptyWhitelistHint =
        "включите OnlyProjects (белый список Id проектов) или AllowAllProjects: true " +
        "(осознанное разрешение уборки по всем серверным проектам)";

    // Тик: тревога о диске — всегда, независимо от Mode; инвентарь — раз в сутки в ночном
    // окне при любом Mode (он ничего не удаляет, а панели данные нужны и при выключенной
    // уборке); проход — только при Mode != Off, без паузы, раз в сутки. Воскресная ночь —
    // недельная ревизия (тот же инвентарь, триггер "week"; сводка админу — S3/S5).
    internal async Task TickAsync(HygieneOptions options, CancellationToken ct)
    {
        var diskAlerted = await CheckFreeSpaceAsync(options);
        // Срочный проход (S3): диск ниже порога — уборочный проход с триггером "disk" (сразу,
        // кулдаун общий с тревогой — AlertCooldownHours). Mode Off — прохода нет (Off значит
        // только тревога); ошибка прохода — в лог, тик от неё не падает.
        // S17 (инцидент 09.12.2026): Mode=On при ПУСТОМ белом списке — дисковый проход по
        // всему парку не запускается: тело тревоги уже говорит админу, какие проходы не
        // запущены. Подтверждение человека — белый список в конфиге или ручная чистка
        // через панель. DryRun ничего не удаляет по построению — проход разрешён и без списка.
        if (diskAlerted && options.Mode != HygieneMode.Off)
        {
            if (BlockedByEmptyWhitelist(options))
                log.LogWarning("Гигиена: дисковый проход пропущен — Mode=On, белый список (OnlyProjects) пуст: " + EmptyWhitelistHint);
            else
            {
                try { await RunPassCoreAsync(options, ct, "disk", null, null, cleanTmp: true); }
                catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
                catch (Exception ex) { log.LogError(ex, "Гигиена: срочный дисковый проход не выполнен"); }
            }
        }
        var now = DateTime.Now;
        if (options.IsNight(now) && _lastInventoryLocalDate != now.Date)
        {
            _lastInventoryLocalDate = now.Date;
            await RunInventorySafeAsync(options,
                now.DayOfWeek == DayOfWeek.Sunday ? "week" : "night", ct);
        }
        // S17-d (R-S17 major 1): ночной проход — тот же гейт, что у дискового: Mode=On при
        // пустом белом списке не стартует (OnlyProjects=null значит «все серверные
        // проекты»). Гейт закрывает разом панельный, конфигный и «файл + позже
        // Enabled=true» пути. Дата помечается: предупреждение логируется раз за ночь.
        // Дата помечается ДО гейта — осознанно (S18-м): если белый список добавили в
        // середине ночи, ночной проход не перезапустится до следующей ночи. Повтор по
        // смене конфига не нужен: ночной проход — страховка (основная защита — вынос
        // артефактов и снос при закрытии задачи), админ, добавивший белый список, может
        // почистить через панель, а перезапуск по смене конфига потребовал бы отслеживать
        // дифф опций — они перечитываются каждый тик, уведомлений о смене нет.
        if (options.Mode != HygieneMode.Off && !options.IsPaused(DateTime.UtcNow)
            && options.IsNight(now) && _lastPassLocalDate != now.Date && TryBeginPass())
        {
            _lastPassLocalDate = now.Date;
            try
            {
                if (BlockedByEmptyWhitelist(options))
                    log.LogWarning("Гигиена: ночной проход пропущен — Mode=On, белый список (OnlyProjects) пуст: " + EmptyWhitelistHint);
                else
                    await RunPassAsync(options, ct);
            }
            finally { EndPass(); }
        }
        // Дневной лёгкий проход (S7): раз в час в дневном окне, только Mode On (Off/DryRun —
        // без работы), без паузы. Не пересекается с ночным: общий флаг «проход идёт» —
        // второй не стартует; если флаг занят, повтор на следующем тике (интервал не засчитан).
        // S17-d: тот же гейт, что у ночного — Mode=On при пустом белом списке не стартует.
        var nowUtc = DateTime.UtcNow;
        if (options.DayPassEnabled && options.Mode == HygieneMode.On && !options.IsPaused(nowUtc)
            && options.IsDay(now) && nowUtc - _lastDayPassUtc >= TimeSpan.FromHours(1)
            && TryBeginPass())
        {
            _lastDayPassUtc = nowUtc;
            try
            {
                if (BlockedByEmptyWhitelist(options))
                    log.LogWarning("Гигиена: дневной лёгкий проход пропущен — Mode=On, белый список (OnlyProjects) пуст: " + EmptyWhitelistHint);
                else
                    await RunDayPassAsync(options, ct);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
            catch (Exception ex) { log.LogError(ex, "Гигиена: дневной лёгкий проход не выполнен"); }
            finally { EndPass(); }
        }
    }

    // Инвентарь с защитой от сбоя: ошибка скана не роняет тик, снимок не затирает свежий.
    // internal — шов тестов записей прохода (снимок → категории в passes.jsonl).
    internal async Task<InventorySnapshot?> RunInventorySafeAsync(
        HygieneOptions options, string trigger, CancellationToken ct)
    {
        try
        {
            var snapshot = await inventory.ScanAsync(options, trigger, ct);
            _lastSnapshot = snapshot;
            if (!inventoryStore.Save(snapshot, InventoryPath()))
                log.LogInformation("Гигиена: снимок инвентаря не перезаписан — на диске свежее");
            return snapshot;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { return null; }
        catch (Exception ex)
        {
            log.LogWarning(ex, "Гигиена: инвентарь не собран");
            return null;
        }
    }

    public async Task<PassReport> RunPassAsync(HygieneOptions options, CancellationToken ct,
        string trigger = "night") =>
        await RunPassCoreAsync(options, ct, trigger, projectFilter: null, maxAction: null, cleanTmp: true);

    // Событийный проход (S3): скоуп — один проект из запроса; объём — по триггеру (закрытие
    // шага: ClampDecision внутри CollectCoreAsync понижает снос до очистки артефактов).
    // /tmp не трогаем: категория 5 — зона ночного и дискового проходов.
    // Курсор — СВОЙ файл на проект (S3-д, ревью 10c3e306, major 2): ночной курсор (cursor.json)
    // глобальный, фильтр AfterCursor исполнителя сравнивает ProjectId по Ordinal — общий файл
    // заставлял бы скоуп-проход отбрасывать кандидатов чужим ночным курсором и затирать его.
    // S23: тот же гейт белого списка, что у автоматических проходов (BlockedByEmptyWhitelist):
    // Mode=On при пустом OnlyProjects — проход не сносит, только запись в лог (LogWarning).
    // Инвариант «автоматический снос не выходит за белый список» без исключений.
    internal async Task<PassReport> RunScopedPassAsync(HygieneRequest req, HygieneOptions options,
        CancellationToken ct)
    {
        if (BlockedByEmptyWhitelist(options))
        {
            log.LogWarning("Гигиена: событийный проход по проекту {ProjectId} (триггер {Trigger}) пропущен — Mode=On, белый список (OnlyProjects) пуст: {Hint}",
                req.ProjectId, req.Trigger, EmptyWhitelistHint);
            return new PassReport(0, 0, 0, 0, 0, new TmpDirCleaner.Result(0, 0, 0),
                "Mode=On, белый список (OnlyProjects) пуст: " + EmptyWhitelistHint, null, options.Mode);
        }
        return await RunPassCoreAsync(options, ct, req.Trigger.ToString(), req.ProjectId,
            HygieneQueue.MaxActionFor(req.Trigger), cleanTmp: false,
            cursorPath: ScopedCursorPath(req.ProjectId));
    }

    // Дневной лёгкий проход (S7): дешёвый этап по деревьям серверных проектов — чистятся
    // только артефакты (категория 1: bin/obj/dist/node_modules) деревьев, простаивающих
    // ≥ IdleDayHours. Деревья НЕ сносим, /tmp не трогаем, дорогих git-этапов нет
    // (влито/чисто/ignored не проверяются). Потолки: MaxLightTreesPerPass (кандидаты режутся
    // в сервисе — потолок исполнителя считает только сносы) и LightBudgetMinutes (время —
    // через WithLightBudget, общий с исполнителем). Курсор — свой файл (cursor-daypass.json):
    // ночной и скоуп-курсоры не делим. История — триггер "daypass" с освобождённым объёмом
    // и ошибками проектов.
    internal async Task<PassReport> RunDayPassAsync(HygieneOptions options, CancellationToken ct)
    {
        var nowUtc = DateTime.UtcNow;
        var probe = (ProcessProbeFactory ?? DefaultProcessProbe)();
        if (!probe.Available)
        {
            // Не знаем, кто что держит, — ничего не делаем
            var abortedReport = new PassReport(0, 0, 0, 0, 0, new TmpDirCleaner.Result(0, 0, 0), "нет /proc", null, options.Mode);
            WriteJournal(abortedReport);
            WritePassRecord(abortedReport, "daypass", []);
            return abortedReport;
        }
        var docker = (DockerProbeFactory ?? DefaultDockerProbe)();
        var claims = new HygieneClaims(tasks, sessions, pool, probe, docker);

        var (candidates, errors, perProject, plannerSkipped) =
            await CollectLightAsync(options, nowUtc, probe, docker, claims, ct);

        // Потолок кандидатов: порядок сортировки — как у исполнителя (ProjectId, затем
        // TreePath), курсор отсекает отработанное, берём первые MaxLightTreesPerPass.
        var cursorPath = DayPassCursorPath();
        var cursor = HygieneCursor.Load(cursorPath);
        var ordered = candidates
            .OrderBy(c => c.ProjectId, StringComparer.Ordinal)
            .ThenBy(c => c.TreePath, StringComparer.Ordinal)
            .ToList();
        if (cursor is not null) ordered = ordered.Where(c => HygieneExecutor.AfterCursor(c, cursor)).ToList();
        var truncated = ordered.Count > options.MaxLightTreesPerPass;
        var batch = truncated ? ordered.Take(options.MaxLightTreesPerPass).ToList() : ordered;

        var outcome = await ExecuteAutomaticAsync(batch, options.WithLightBudget(), cursor,
            [], claims, probe, day: true, ct);

        // Курсор: исполнитель возвращает свой при прерывании (бюджет/уступка сборкам);
        // при упоре в потолок и дошедшем до конца проходе — последний объект пачки.
        // Полный проход без потолка курсор очищает.
        var finalCursor = outcome.Cursor
            ?? (outcome.Aborted is null && truncated && batch.Count > 0
                ? new HygieneCursor(batch[^1].ProjectId, batch[^1].TreePath, DateTime.UtcNow)
                : null);
        SaveCursor(cursorPath, finalCursor);

        var report = new PassReport(perProject.Sum(p => p.Scanned), outcome.Cleaned, 0,
            plannerSkipped + outcome.Skipped, outcome.FreedBytes,
            new TmpDirCleaner.Result(0, 0, 0), outcome.Aborted,
            errors.Count > 0 ? errors : null, options.Mode);
        WriteJournal(report);
        WritePassRecord(report, "daypass", perProject);
        return report;
    }

    // Лёгкий сбор кандидатов (S7): те же фильтры проектов, что у ночного прохода
    // (FilesOnServer, OnlyProjects), но только дешёвый этап: гейты SkipReason планировщика
    // с дневным порогом простоя (IdleDayHours), без git-проверок и разрешения кончика ветки.
    // Кандидат — только CleanArtifacts: снос деревьев в дневном проходе запрещён.
    private async Task<(List<HygieneCandidate> Candidates, List<ProjectError> Errors,
        List<HygienePassProjectCount> PerProject, int Skipped)>
        CollectLightAsync(HygieneOptions options, DateTime nowUtc,
            IWorktreeProcessProbe probe, IDockerMountProbe docker, HygieneClaims claims, CancellationToken ct)
    {
        var idle = TimeSpan.FromHours(options.IdleDayHours);
        int skipped = 0;
        var errors = new List<ProjectError>();
        var perProject = new List<HygienePassProjectCount>();
        var candidates = new List<HygieneCandidate>();
        var seen = new HashSet<string>(StringComparer.Ordinal);

        foreach (var project in ProjectsProvider?.Invoke() ?? projects.GetAll())
        {
            ct.ThrowIfCancellationRequested();
            // Worktree локального проекта лежат на его устройстве — сервер их не чистит (G10)
            if (!ProjectCapabilities.FilesOnServer(project) || string.IsNullOrEmpty(project.RootPath)) continue;
            if (options.OnlyProjects is { Count: > 0 } only
                && !only.Contains(project.Id, StringComparer.Ordinal)) continue;
            IReadOnlyList<GitWorktreeInfo> trees;
            try
            {
                trees = await (TreesProvider ?? DefaultTreesProvider)(project, ct);
            }
            catch (Exception ex)
            {
                // Ошибка проекта — в отчёте прохода (панель покажет проект как ошибку), не тихий continue
                log.LogWarning(ex, "Гигиена: список для {Root} не получен", project.RootPath);
                errors.Add(new ProjectError(project.Id, project.Name, ex.Message));
                perProject.Add(new HygienePassProjectCount(project.Id, project.Name, 0, ex.Message));
                continue;
            }
            if (trees.Count == 0)
            {
                perProject.Add(new HygienePassProjectCount(project.Id, project.Name, 0, null));
                continue;
            }

            var mainPath = PathNormalizer.NormalizePath(trees[0].Path);
            // Один репозиторий может быть проектом у нескольких владельцев — второй раз не идём
            if (!seen.Add(mainPath)) continue;

            int projectScanned = 0;
            foreach (var tree in trees)
            {
                ct.ThrowIfCancellationRequested();
                projectScanned++;
                var isPrimary = PathNormalizer.NormalizePath(tree.Path) == mainPath;
                var exists = Directory.Exists(tree.Path);
                var facts = new HygieneFacts(
                    tree.Path, isPrimary, exists, tree.Locked, exists && probe.IsBusy(tree.Path),
                    exists ? LastActivityUtc(tree.Path) : DateTime.MinValue,
                    exists && HasArtifacts(tree.Path, options),
                    Claim: claims.ReasonFor(project.Id, tree.Path));

                // Дешёвый этап: те же гейты пропуска, что у ночного, но порог простоя — дневной
                if (HygienePlanner.SkipReason(facts, nowUtc, idle) is not null) { skipped++; continue; }
                // Только категория 1: без артефактов чистить нечего, снос запрещён
                if (!facts.HasArtifacts) { skipped++; continue; }
                candidates.Add(new HygieneCandidate(project.Id, project.OwnerId, project.RootPath,
                    tree.Path, tree.Head, HygieneAction.CleanArtifacts, "дневной проход: простаивает, только артефакты"));
            }

            perProject.Add(new HygienePassProjectCount(project.Id, project.Name, projectScanned, null));
        }

        return (candidates, errors, perProject, skipped);
    }

    // cursorPath — файл курсора продолжения: глобальный (CursorPath) у ночного и дискового
    // проходов, свой на проект у скоуп-прохода (S3-д, ревью 10c3e306, major 2). null — глобальный.
    private async Task<PassReport> RunPassCoreAsync(HygieneOptions options, CancellationToken ct, string trigger,
        string? projectFilter, HygieneAction? maxAction, bool cleanTmp, string? cursorPath = null)
    {
        var nowUtc = DateTime.UtcNow;
        var probe = (ProcessProbeFactory ?? DefaultProcessProbe)();
        if (!probe.Available)
        {
            // Не знаем, кто что держит, — ничего не удаляем
            var abortedReport = new PassReport(0, 0, 0, 0, 0, new TmpDirCleaner.Result(0, 0, 0), "нет /proc", null, options.Mode);
            WriteJournal(abortedReport);
            WritePassRecord(abortedReport, trigger, []);
            return abortedReport;
        }
        var docker = (DockerProbeFactory ?? DefaultDockerProbe)();
        var claims = new HygieneClaims(tasks, sessions, pool, probe, docker);

        // Сбор кандидатов — общий с ручным планом S4 (POST /plan) и событийным проходом S3:
        // те же гейты планирования, что и у ночного прохода. errors/perProject нужны только
        // отчёту ночного прохода.
        var (candidates, branchTips, plannerSkipped, errors, perProject) =
            await CollectCoreAsync(options, nowUtc, probe, docker, claims, ct, projectFilter, maxAction);
        int scanned = perProject.Sum(p => p.Scanned);
        int cleaned = 0, removed = 0, skipped = plannerSkipped;
        long freed = 0;

        // Удаление — только через исполнитель: единственная точка сноса, перепроверка гейтов
        // на каждом объекте, потолки, бюджет, курсор. DryRun — решения в журнал, без удаления.
        string? aborted = null;
        if (options.Mode == HygieneMode.DryRun)
        {
            foreach (var c in candidates)
                log.LogInformation("Гигиена (DryRun): {Path} — {Action}: {Reason}", c.TreePath, c.Action, c.Reason);
        }
        else
        {
            var path = cursorPath ?? CursorPath();
            var cursor = HygieneCursor.Load(path);
            // Уступка тяжёлым сборкам здесь всегда (дефолт исполнителя): RunPassCoreAsync
            // зовётся только авто-проходами (ночь, диск, событийные, скоуп). Ручная чистка
            // сюда не приходит — контроллер зовёт исполнитель сам с yieldToHeavyBuilds: false.
            var outcome = await ExecuteAutomaticAsync(candidates, options, cursor,
                branchTips, claims, probe, day: false, ct);
            removed = outcome.Removed;
            cleaned = outcome.Cleaned;
            skipped += outcome.Skipped;
            freed += outcome.FreedBytes;
            aborted = outcome.Aborted;
            SaveCursor(path, outcome.Cursor);
        }

        // /tmp (категория 5): удаление — ровно при Mode=On. DryRun — только инвентаризация:
        // TmpRemoved означает «к удалению», Failed=0, Bytes=0 (дефект efc0cf1d — сухой проход
        // не должен реально чистить /tmp). Событийный проход (cleanTmp=false) /tmp не трогает.
        var tmpDir = TmpDirProvider?.Invoke() ?? Path.GetTempPath();
        // После уступки не начинаем ещё и чистку /tmp по устаревшим настройкам.
        var tmp = !cleanTmp || aborted == HygieneExecutor.BuildYield
            ? new TmpDirCleaner.Result(0, 0, 0)
            : options.Mode == HygieneMode.On
                ? TmpDirCleaner.Clean(tmpDir, DateTime.UtcNow, TimeSpan.FromHours(options.TmpMaxAgeHours))
                : TmpDirCleaner.Scan(tmpDir, DateTime.UtcNow, TimeSpan.FromHours(options.TmpMaxAgeHours));
        var report = new PassReport(scanned, cleaned, removed, skipped, freed + tmp.Bytes, tmp, aborted,
            errors.Count > 0 ? errors : null, options.Mode);
        WriteJournal(report, probe is ProcWorktreeProcessProbe p ? p.Unreadable : 0);
        WritePassRecord(report, trigger, perProject);
        return report;
    }

    // Сбор кандидатов ночного прохода, ручного плана (S4) и событийного прохода (S3):
    // один репозиторий — один проход, держатели (задачи/сессии/аренды/процессы/docker) через
    // HygieneClaims, влита — по кончику ветки main/master. projectFilter/maxAction — скоуп
    // событийного прохода: один проект и объём по триггеру (null/null — полный проход).
    // Возвращает кандидатов, кончики веток по проектам (для перепроверки), пропуски
    // планировщика, ошибки проектов и разбивку по проектам (для записи passes.jsonl).
    private async Task<(List<HygieneCandidate> Candidates, Dictionary<string, string?> BranchTips,
        int PlannerSkipped, List<ProjectError> Errors, List<HygienePassProjectCount> PerProject)>
        CollectCoreAsync(HygieneOptions options, DateTime nowUtc,
            IWorktreeProcessProbe probe, IDockerMountProbe docker, HygieneClaims claims, CancellationToken ct,
            string? projectFilter = null, HygieneAction? maxAction = null)
    {
        var idle = TimeSpan.FromHours(options.IdleHours);
        int skipped = 0;
        var errors = new List<ProjectError>();
        var perProject = new List<HygienePassProjectCount>();
        var candidates = new List<HygieneCandidate>();
        var branchTips = new Dictionary<string, string?>(StringComparer.Ordinal);
        var seen = new HashSet<string>(StringComparer.Ordinal);

        foreach (var project in ProjectsProvider?.Invoke() ?? projects.GetAll())
        {
            ct.ThrowIfCancellationRequested();
            // Worktree локального проекта лежат на его устройстве — сервер их не чистит (G10).
            if (!ProjectCapabilities.FilesOnServer(project) || string.IsNullOrEmpty(project.RootPath)) continue;
            if (options.OnlyProjects is { Count: > 0 } only
                && !only.Contains(project.Id, StringComparer.Ordinal)) continue;
            // Событийный проход (S3): скоуп — только проект из запроса
            if (projectFilter is not null && project.Id != projectFilter) continue;
            IReadOnlyList<GitWorktreeInfo> trees;
            try
            {
                trees = await (TreesProvider ?? DefaultTreesProvider)(project, ct);
            }
            catch (Exception ex)
            {
                // Ошибка проекта — не тихий continue (аномалия 21.11: «просмотрено 12» вместо ~800),
                // а запись в отчёте прохода: панель покажет проект как ошибку.
                log.LogWarning(ex, "Гигиена: список для {Root} не получен", project.RootPath);
                errors.Add(new ProjectError(project.Id, project.Name, ex.Message));
                perProject.Add(new HygienePassProjectCount(project.Id, project.Name, 0, ex.Message));
                continue;
            }
            if (trees.Count == 0)
            {
                perProject.Add(new HygienePassProjectCount(project.Id, project.Name, 0, null));
                continue;
            }

            var mainPath = PathNormalizer.NormalizePath(trees[0].Path);
            // Один репозиторий может быть проектом у нескольких владельцев — второй раз не идём
            if (!seen.Add(mainPath)) continue;

            // «Влита» — влита в ветку, на которой проект реально развивается (кончик main/master),
            // а не в HEAD основного дерева: там может быть чекаут фичи. Локальной main/master
            // нет — null («не знаем»), и такое дерево не сносится.
            var branchTip = await ResolveBranchTipAsync(project, ct);
            branchTips[project.Id] = branchTip;

            // Параллельный сбор фактов по деревьям (дефект 627d7933): дорогой git-этап
            // независим по деревьям, потолок — CollectParallelism. Порядок сохраняется:
            // кандидаты собираются в порядке списка деревьев, как при последовательном обходе.
            var treeResults = await HygieneFanout.MapAsync(trees, options.CollectParallelism, ct,
                async (tree, token) =>
                {
                    var isPrimary = PathNormalizer.NormalizePath(tree.Path) == mainPath;
                    var exists = Directory.Exists(tree.Path);
                    var facts = new HygieneFacts(
                        tree.Path, isPrimary, exists, tree.Locked, exists && probe.IsBusy(tree.Path),
                        exists ? LastActivityUtc(tree.Path) : DateTime.MinValue,
                        exists && HasArtifacts(tree.Path, options),
                        Claim: claims.ReasonFor(project.Id, tree.Path));

                    if (HygienePlanner.SkipReason(facts, nowUtc, idle) is not null) return null;

                    // Дорогой этап — только для доживших до него: git-проверки стоят секунды
                    // на больших репо
                    if (options.RemoveMergedWorktrees && !tree.Locked)
                        facts = await (ExpandFactsAsync ?? DefaultExpandAsync)(project, tree, branchTip, facts, token);

                    var decision = HygienePlanner.Decide(facts, nowUtc, idle, options.RemoveMergedWorktrees);
                    // Docker-монтирования не прочитаны: держателя исключить нельзя — fail-closed,
                    // разрешена только категория 1 (очистка артефакты).
                    if (!docker.Complete && decision.Action == HygieneAction.RemoveWorktree)
                        decision = facts.HasArtifacts
                            ? new HygieneDecision(HygieneAction.CleanArtifacts, "монтирования docker не прочитаны")
                            : new HygieneDecision(HygieneAction.Skip, "монтирования docker не прочитаны");
                    // Объём по триггеру (S3): закрытие шага понижает снос до очистки артефактов —
                    // дерево фичи общее для шагов, не сносим
                    decision = HygieneQueue.ClampDecision(decision, maxAction, facts.HasArtifacts);
                    return decision.Action is HygieneAction.RemoveWorktree or HygieneAction.CleanArtifacts
                        ? new HygieneCandidate(project.Id, project.OwnerId, project.RootPath,
                            tree.Path, tree.Head, decision.Action, decision.Reason)
                        : null;
                });

            foreach (var candidate in treeResults)
            {
                if (candidate is null) skipped++;
                else candidates.Add(candidate);
            }

            perProject.Add(new HygienePassProjectCount(project.Id, project.Name, trees.Count, null));
            try { await git.WorktreePruneAsync(project.OwnerId, project.RootPath, ct); }
            catch (Exception ex) { log.LogDebug(ex, "Гигиена: prune не удался"); }
        }

        return (candidates, branchTips, skipped, errors, perProject);
    }

    // Ручной план (S4, POST /plan): те же кандидаты, что собирает ночной проход, — план ничего
    // не удаляет, исполнитель на clean перепроверяет гейты свежо. Входной фильтр projectIds —
    // ДОПОЛНИТЕЛЬНОЕ сужение поверх белого списка OnlyProjects конфига (тот уважает CollectCoreAsync).
    public async Task<IReadOnlyList<HygieneCandidate>> CollectCandidatesAsync(
        HygieneOptions options, IReadOnlyList<string>? projectIds, CancellationToken ct)
    {
        var probe = (ProcessProbeFactory ?? DefaultProcessProbe)();
        var docker = (DockerProbeFactory ?? DefaultDockerProbe)();
        var claims = new HygieneClaims(tasks, sessions, pool, probe, docker);
        var (candidates, _, _, _, _) = await CollectCoreAsync(options, DateTime.UtcNow, probe, docker, claims, ct);
        return projectIds is { Count: > 0 } idList
            ? candidates.Where(c => idList.Contains(c.ProjectId, StringComparer.Ordinal)).ToList()
            : candidates;
    }

    // Быстрый ручной план (дефект «Почистить не даёт отклика»): кандидаты берутся из готового
    // снимка инвентаря (data/hygiene/inventory.json, обновляется сканами), а НЕ повторным
    // полным обходом всех проектов (CollectCoreAsync на парке ~2000 объектов шёл десятками
    // секунд — человек не видел ни загрузки, ни диалога). Решения снимка — утверждения на
    // момент скана: тяжёлую перепроверку гейтов (процессы, держатели, влитость, чистота,
    // ignored) оставляет clean — RecheckCandidateAsync перепроверяет каждый объект свежо
    // перед сносом. Проекты, исчезнувшие со скана, и не-серверные (G10) исключаются:
    // кандидат без OwnerId/RootPath не строится. projectIds — сужение ПОВЕРХ белого списка
    // OnlyProjects (те же семантика и порядок, что у CollectCandidatesAsync): белый список
    // сверяется с ТЕКУЩИМ конфигом — снимок мог быть собран до его изменения.
    public IReadOnlyList<HygieneCandidate> CandidatesFromSnapshot(
        InventorySnapshot snapshot, HygieneOptions options, IReadOnlyList<string>? projectIds)
    {
        var byId = new Dictionary<string, Project>(StringComparer.Ordinal);
        foreach (var p in ProjectsProvider?.Invoke() ?? projects.GetAll()) byId[p.Id] = p;
        var idSet = projectIds is { Count: > 0 } ids ? ids.ToHashSet(StringComparer.Ordinal) : null;
        var result = new List<HygieneCandidate>();
        foreach (var pe in snapshot.Projects)
        {
            // Проект с ошибкой скана: решений по деревьям в снимке нет (Trees пуст)
            if (pe.Error is not null) continue;
            // Проект исчез со скана (удалён/переехал) — RootPath/OwnerId неизвестны
            if (!byId.TryGetValue(pe.ProjectId, out var project)) continue;
            if (!ProjectCapabilities.FilesOnServer(project) || string.IsNullOrEmpty(project.RootPath)) continue;
            if (options.OnlyProjects is { Count: > 0 } only
                && !only.Contains(project.Id, StringComparer.Ordinal)) continue;
            if (idSet is not null && !idSet.Contains(project.Id)) continue;
            foreach (var t in pe.Trees)
            {
                if (!Enum.TryParse<HygieneAction>(t.Decision, out var action)
                    || action is not (HygieneAction.RemoveWorktree or HygieneAction.CleanArtifacts)) continue;
                // Конфиг-гейт (ревью 05541a60 major 1): решение снимка принято на момент скана.
                // Если текущий конфиг выключил снос влитых, RemoveWorktree снимка не действует —
                // понижение тем же контрактом, что HygienePlanner.Decide(removeMerged:false).
                // Снимок не несёт признак артефактов, поэтому допустимое действие —
                // CleanArtifacts: дерево без артефактов для clean — no-op (исполнитель снимает
                // только воспроизводимые артефакты), понижение никогда не удаляет.
                var reason = t.Reason;
                if (action == HygieneAction.RemoveWorktree && !options.RemoveMergedWorktrees)
                {
                    action = HygieneAction.CleanArtifacts;
                    reason = "снос влитых выключен конфигом (RemoveMergedWorktrees=false)";
                }
                result.Add(new HygieneCandidate(project.Id, project.OwnerId, project.RootPath,
                    t.Path, t.Head, action, reason));
            }
        }
        return result;
    }

    // Потолок свежести снимка (ревью 05541a60 major 2): решения снимка и HEAD замерли на
    // момент скана, гейт простоя по снимку не пересчитывается. Ночной снимок мог отметить
    // дерево влитым/чистым, днём в него закоммитили невлитое — план по протухшему снимку
    // привёл бы к сносу. Снимок старше порога план не строит: откат к полному сбору
    // (source=collect в HygieneController.Plan). Порог 12 ч: скан идёт ночью и по кнопке,
    // так что для живого парка снимок свеж; протухший — уже не про текущее состояние дисков.
    public static readonly TimeSpan SnapshotMaxAge = TimeSpan.FromHours(12);

    public static bool IsSnapshotFresh(InventorySnapshot snapshot, DateTime nowUtc) =>
        nowUtc - snapshot.ScannedAt <= SnapshotMaxAge;

    // Охват ручного плана (хвост R-S17-д, п.1): что именно покрывает план.
    // «all» — весь парк (OnlyProjects пуст): панель требует явного подтверждения
    // перед чисткой; «whitelist» — белый список конфига; «selected» — сужение
    // вызывающего (projectIds). Число проектов считается по тем же признакам,
    // что и в CollectCoreAsync (FilesOnServer, RootPath) — охват не врёт про
    // локальные деревья на устройстве (G10).
    // S23 (nit R-S17-пл): число сверяется с фактическим набором — «whitelist» и
    // «selected» считают реально существующие серверные проекты: id, не совпавшие
    // с проектом, не считаются; «selected» — сужение ПОВЕРХ белого списка
    // (CollectCoreAsync сначала фильтрует по OnlyProjects), id вне списка не
    // покрыты планом.
    public sealed record HygienePlanScope(string Kind, int Projects);

    public HygienePlanScope DescribePlanScope(HygieneOptions options, IReadOnlyList<string>? projectIds)
    {
        var serverProjects = (ProjectsProvider?.Invoke() ?? projects.GetAll())
            .Where(p => ProjectCapabilities.FilesOnServer(p) && !string.IsNullOrEmpty(p.RootPath))
            .ToList();
        if (projectIds is { Count: > 0 } ids)
        {
            var set = ids.ToHashSet(StringComparer.Ordinal);
            var covered = serverProjects.Where(p => set.Contains(p.Id));
            if (options.OnlyProjects is { Count: > 0 } only)
            {
                var whitelist = only.ToHashSet(StringComparer.Ordinal);
                covered = covered.Where(p => whitelist.Contains(p.Id));
            }
            return new HygienePlanScope("selected", covered.Count());
        }
        if (options.OnlyProjects is { Count: > 0 } onlyWhitelist)
        {
            var whitelist = onlyWhitelist.ToHashSet(StringComparer.Ordinal);
            return new HygienePlanScope("whitelist", serverProjects.Count(p => whitelist.Contains(p.Id)));
        }
        return new HygienePlanScope("all", serverProjects.Count);
    }

    // Структурная запись прохода в data/hygiene/passes.jsonl: счётчики — из PassReport,
    // разбивка по категориям — из последнего снимка инвентаря (если он был собран).
    // Сбой записи не роняет проход: журнал и отчёт уже готовы.
    private void WritePassRecord(PassReport r, string trigger, List<HygienePassProjectCount> perProject)
    {
        try
        {
            var record = new HygienePassRecord(
                DateTime.UtcNow, trigger, r.Mode.ToString(),
                r.Scanned, r.Cleaned, r.Removed, r.Skipped, r.FreedBytes,
                r.Tmp.Removed, r.Tmp.Failed, r.Aborted,
                r.Errors?.Select(e => new HygienePassError(e.ProjectId, e.ProjectName, e.Message)).ToList(),
                _lastSnapshot?.Categories
                    .Select(c => new HygienePassCategoryCount(c.Id, c.Name, c.Count, c.Bytes)).ToList(),
                perProject.Count > 0 ? perProject : null);
            history.Append(record, PassesPath());
        }
        catch (Exception ex) { log.LogDebug(ex, "История проходов гигиены не записана"); }
    }

    // Ручная чистка (S14, POST /clean): в журнал data/hygiene/passes.jsonl пишется запись
    // той же формы HygienePassRecord, что у ночного прохода, но trigger="manual". Счётчики —
    // из Outcome исполнителя (tmp-уборка ручному clean не свойственна — нули), разбивка по
    // категориям — из последнего снимка инвентаря. Сбой записи ответ clean не меняет —
    // так же глотается, как в WritePassRecord.
    public void AppendManualPass(HygieneExecutor.Outcome outcome, int scanned, string mode)
    {
        try
        {
            var record = new HygienePassRecord(
                DateTime.UtcNow, "manual", mode,
                scanned, outcome.Cleaned, outcome.Removed, outcome.Skipped, outcome.FreedBytes,
                TmpRemoved: 0, TmpFailed: 0, outcome.Aborted,
                Errors: null,
                Categories: _lastSnapshot?.Categories
                    .Select(c => new HygienePassCategoryCount(c.Id, c.Name, c.Count, c.Bytes)).ToList(),
                Projects: null);
            history.Append(record, PassesPath());
        }
        catch (Exception ex) { log.LogDebug(ex, "История ручной чистки не записана"); }
    }

    // Короткая уступка внутри прохода: не повторяем сбор кандидатов по всему парку.
    // После ожидания нельзя доверять старым снимкам /proc, Docker и кончикам веток.
    private Task<HygieneExecutor.Outcome> ExecuteAutomaticAsync(IReadOnlyList<HygieneCandidate> candidates,
        HygieneOptions options, HygieneCursor? cursor, Dictionary<string, string?> tips, HygieneClaims claims,
        IWorktreeProcessProbe probe, bool day, CancellationToken ct)
    {
        bool resumed = false;
        async Task<bool> Resume(CancellationToken token)
        {
            if (executor.Gate is not { } gate) return false;
            for (var i = 0; i < 15 && gate.Available < gate.Limit; i++)
                await Task.Delay(TimeSpan.FromSeconds(2), token);
            if (gate.Available < gate.Limit) return false;
            var current = CurrentOptions();
            if (current.Mode != HygieneMode.On || current.IsPaused(DateTime.UtcNow)
                || BlockedByEmptyWhitelist(current) || current.AllowAllProjects != options.AllowAllProjects
                || !(current.OnlyProjects ?? []).SequenceEqual(options.OnlyProjects ?? [])
                || current.CleanNodeModules != options.CleanNodeModules
                || current.RemoveMergedWorktrees != options.RemoveMergedWorktrees
                || current.MaxRemovalsPerPass != options.MaxRemovalsPerPass
                || current.IdleHours != options.IdleHours || current.IdleDayHours != options.IdleDayHours
                || (day && (!current.DayPassEnabled || !current.IsDay(DateTime.Now)))) return false;
            probe = (ProcessProbeFactory ?? DefaultProcessProbe)();
            var docker = (DockerProbeFactory ?? DefaultDockerProbe)();
            if (!probe.Available || !docker.Complete) return false;
            claims = new HygieneClaims(tasks, sessions, pool, probe, docker);
            tips.Clear();
            resumed = true;
            return true;
        }

        Task<string?> Check(HygieneCandidate candidate, CancellationToken token)
        {
            if (resumed && DateTime.UtcNow - LastActivityUtc(candidate.TreePath)
                < TimeSpan.FromHours(day ? options.IdleDayHours : options.IdleHours))
                return Task.FromResult<string?>("правки моложе порога");
            return RecheckAsync(candidate, tips, claims, probe, token);
        }
        return executor.ExecuteAsync(candidates, options, cursor, Check, ct, resumeAfterBuild: Resume);
    }

    // Перепроверка гейтов перед удалением: с момента планирования дерево могло занять,
    // привязать чат/задачу, погрязнуть, перестать быть влитым, сдвинуть HEAD или обрасти
    // ignored-файлами.
    // Кончик ветки берётся
    // лениво: нет в словаре — считается свежо (ночному проходу словарь уже заполнен при
    // сборе, ручному clean из REST факты считаются на каждый объект).
    private async Task<string?> RecheckAsync(HygieneCandidate c, Dictionary<string, string?> branchTips,
        HygieneClaims claims, IWorktreeProcessProbe probe, CancellationToken ct)
    {
        if (!Directory.Exists(c.TreePath)) return "каталога нет";
        if (probe.IsBusy(c.TreePath)) return "занят процессом";
        if (claims.ReasonFor(c.ProjectId, c.TreePath) is { } claim) return claim;
        if (c.Action != HygieneAction.RemoveWorktree) return null;

        // Идентичность дерева (дельта fd321d19, major): решение принималось по c.Head из
        // снимка/сбора, а в дерево после планирования мог закоммитить не-влитый коммит Y —
        // влитость и чистота старого X ничего не говорят про Y. Текущий HEAD сверяется по
        // СВЕЖЕМУ списку worktree: коммит не инвалидирует кэш списка (WorktreeCacheTtl в
        // GitService), кэшированный HEAD — не свежая сверка. При расхождении снос
        // запрещён: дерево сдвинулось — решение устарело.
        IReadOnlyList<GitWorktreeInfo> trees;
        try
        {
            trees = await git.WorktreeListAsync(c.OwnerId, c.RootPath, ct);
        }
        catch (GitCommandException)
        {
            return "HEAD не сверен"; // fail-closed: не подтвердили идентичность — не сносим
        }
        var wanted = PathNormalizer.NormalizePath(c.TreePath);
        var info = trees.FirstOrDefault(w => PathNormalizer.NormalizePath(w.Path) == wanted);
        if (info is null) return "нет в списке worktree";
        if (!string.Equals(info.Head, c.Head, StringComparison.OrdinalIgnoreCase))
            return "дерево сдвинулось";

        if (!branchTips.TryGetValue(c.ProjectId, out var tip))
            tip = await ResolveBranchTipForProjectAsync(c.ProjectId, ct);
        var merged = c.Head is { } head && tip is { } t
                     && await git.IsAncestorStrictAsync(c.OwnerId, c.RootPath, head, t, ct);
        if (!merged) return "ветка больше не влита";
        var st = await git.StatusPathsAsync(c.OwnerId, c.TreePath, ct);
        if (!st.IsRepo || st.Staged.Count > 0 || st.Unstaged.Count > 0 || st.Untracked.Count > 0)
            return "дерево погрязло";
        // Ignored-файлы перепроверяются ПЕРЕД сносом: git status их не видит, а worktree remove
        // уносит молча — между планом и чисткой в дерево мог приехать локальный конфиг.
        // null (сбой git) — fail-closed: снос запрещён.
        var ignored = await git.IgnoredFilePathsAsync(c.OwnerId, c.TreePath, ct);
        if (ignored is null) return "ignored не проверены";
        if (HygienePlanner.UnexpectedIgnored(ignored) is { } ignFile) return $"есть ignored: {ignFile}";
        return null;
    }

    // Свежая перепроверка одного кандидата для ручной чистки (S4, POST /clean): тот же recheck,
    // что у ночного прохода, но факты собираются В МОМЕНТ вызова — новые держатели, процессы,
    // влита-проверка с ленивым кончиком. Probe недоступна — отказ («нет /proc») на каждый объект:
    // не знаем, кто что держит, — ничего не удаляем.
    public async Task<string?> RecheckCandidateAsync(HygieneCandidate c, CancellationToken ct)
    {
        var probe = (ProcessProbeFactory ?? DefaultProcessProbe)();
        if (!probe.Available) return "нет /proc";
        var docker = (DockerProbeFactory ?? DefaultDockerProbe)();
        var claims = new HygieneClaims(tasks, sessions, pool, probe, docker);
        var tips = new Dictionary<string, string?>(StringComparer.Ordinal);
        return await RecheckAsync(c, tips, claims, probe, ct);
    }

    // Кончик ветки по id проекта (ленивый recheck ручного clean): проект ушел — null («не знаем»),
    // такое дерево не сносится.
    internal async Task<string?> ResolveBranchTipForProjectAsync(string projectId, CancellationToken ct)
    {
        var project = projects.GetAll().FirstOrDefault(p => p.Id == projectId);
        return project is null ? null : await ResolveBranchTipAsync(project, ct);
    }

    // Кончик ветки, на которой проект развивается: main, затем master. Ни одной локальной —
    // null («не знаем»): сравнение с HEAD основного дерева ровно то, что шаг устраняет — там
    // может быть чекаут фичи, и «влито» в него ни о чём не говорит. IsMerged == null →
    // Decide не даёт RemoveWorktree; ls-remote/fetch не нужен: отсутствие локальной ветки —
    // само по себе повод не сносить. Сравнение «влито» ведётся строгим IsAncestorStrictAsync:
    // любой сбой git — «не влита», то есть не удалять.
    //
    // Единая реализация для ночного прохода и инвентаря (ревью R-S2, major 2): две копии
    // разрешения кончика расходятся — инвентарь с фолбэком на HEAD основного дерева обещает
    // снос там, где проход ничего не снесёт. Инвентарь зовёт этот же метод.
    internal static async Task<string?> ResolveBranchTipAsync(GitService git, Project project, CancellationToken ct)
    {
        foreach (var branch in new[] { "refs/heads/main", "refs/heads/master" })
        {
            var tip = await git.LocalTipAsync(project.OwnerId, project.RootPath, branch, ct);
            if (tip is not null) return tip;
        }
        return null;
    }

    internal Task<string?> ResolveBranchTipAsync(Project project, CancellationToken ct) =>
        ResolveBranchTipAsync(git, project, ct);

    internal async Task<bool?> IsMergedAsync(Project project, GitWorktreeInfo tree, string? branchTip, CancellationToken ct)
    {
        if (string.IsNullOrEmpty(tree.Head) || string.IsNullOrEmpty(branchTip)) return null;
        return await git.IsAncestorStrictAsync(project.OwnerId, project.RootPath, tree.Head, branchTip, ct);
    }

    internal async Task<bool?> IsCleanAsync(Project project, GitWorktreeInfo tree, CancellationToken ct)
    {
        try
        {
            var st = await git.StatusPathsAsync(project.OwnerId, tree.Path, ct);
            return st.IsRepo && st.Staged.Count == 0 && st.Unstaged.Count == 0 && st.Untracked.Count == 0;
        }
        catch (Exception) { return null; }
    }

    // Дорогой git-этап (дефект 627d7933 — вынесен из цикла сбора, поведение прежнее):
    // влитость к кончику ветки, чистота, ignored. null (сбой git) НЕ подменяем []:
    // «ignored-файлов нет» и «проверить не смогли» — разные утверждения; Decide на null
    // снос запрещает (fail-closed)
    private async Task<HygieneFacts> DefaultExpandAsync(
        Project project, GitWorktreeInfo tree, string? branchTip, HygieneFacts facts, CancellationToken ct)
    {
        var merged = await IsMergedAsync(project, tree, branchTip, ct);
        var clean = merged == true ? await IsCleanAsync(project, tree, ct) : null;
        var ignored = await git.IgnoredFilePathsAsync(project.OwnerId, tree.Path, ct);
        return facts with { IsMerged = merged, IsClean = clean, IgnoredFiles = ignored };
    }

    private IWorktreeProcessProbe DefaultProcessProbe() => new ProcWorktreeProcessProbe();
    private IDockerMountProbe DefaultDockerProbe() => new DockerMountProbe(launchers);
    private Task<IReadOnlyList<GitWorktreeInfo>> DefaultTreesProvider(Project p, CancellationToken ct) =>
        git.WorktreeListAsync(p.OwnerId, p.RootPath, ct);

    private static bool HasArtifacts(string path, HygieneOptions options) =>
        WorktreeBuildArtifacts.InTreeDirs(path, options.CleanNodeModules).Count > 0
        || (WorktreeBuildArtifacts.ExternalDirFor(path) is { } ext && Directory.Exists(ext));

    // Последняя активность: сигналы САМОГО дерева (S11, разрез 17c307d3): время последней
    // записи reflog, mtime HEAD/index gitdir и мелкая выборка времён каталогов артефактов.
    // Обход всех файлов дерева слишком дорог. Время коммита основного checkout сюда не
    // входит: свежий коммит в main не должен держать все влитые деревья репозитория.
    public static DateTime LastActivityUtc(string worktreePath)
    {
        var newest = Directory.GetLastWriteTimeUtc(worktreePath);
        void Take(string p)
        {
            try
            {
                if (File.Exists(p)) newest = Max(newest, File.GetLastWriteTimeUtc(p));
                else if (Directory.Exists(p)) newest = Max(newest, Directory.GetLastWriteTimeUtc(p));
            }
            catch (Exception) { /* исчез */ }
        }

        var gitFile = Path.Combine(worktreePath, ".git");
        string? gitDir = null;
        try
        {
            if (File.Exists(gitFile))
            {
                var line = File.ReadLines(gitFile).FirstOrDefault(l => l.StartsWith("gitdir:", StringComparison.Ordinal));
                gitDir = line?["gitdir:".Length..].Trim();
            }
            else if (Directory.Exists(gitFile)) gitDir = gitFile;
        }
        catch (Exception) { /* без gitdir обойдёмся временем каталогов */ }
        if (gitDir is not null)
        {
            Take(Path.Combine(gitDir, "HEAD"));
            Take(Path.Combine(gitDir, "index"));
            // Reflog — по ВРЕМЕНИ из строки, не по mtime файла: gc/repack переписывает
            // logs/HEAD у всех деревьев разом и обнуляет всем простой (факт B разреза)
            newest = Max(newest, ReflogLastUtc(Path.Combine(gitDir, "logs", "HEAD")));
        }

        foreach (var dir in WorktreeBuildArtifacts.InTreeDirs(worktreePath, includeNodeModules: false))
        {
            Take(dir);
            try
            {
                foreach (var sub in Directory.EnumerateDirectories(dir))
                {
                    Take(sub);
                    foreach (var leaf in Directory.EnumerateDirectories(sub)) Take(leaf);
                }
            }
            catch (Exception) { /* исчез */ }
        }
        if (WorktreeBuildArtifacts.ExternalDirFor(worktreePath) is { } ext) Take(ext);
        return newest;
    }

    // Unix-время ПОСЛЕДНЕЙ полной записи reflog (gitdir/logs/HEAD). Читается хвост ≤ 4 КБ:
    // файл может быть большим, а нужна последняя строка. Время берётся из самой строки
    // (формат: <old> <new> <имя> <email> <unix> <tz>\t<сообщение> — токен перед таймзоной),
    // а НЕ из mtime файла: gc переписывает logs/HEAD и обнуляет простой (факт B разреза
    // 17c307d3). Reflog дописывает git параллельно: хвост может оборваться на середине
    // строки — незавершённую игнорируем. Нет файла / пусто / не разобралось → MinValue
    // только для этого сигнала; исключение наружу не выходит.
    private static DateTime ReflogLastUtc(string reflogPath)
    {
        try
        {
            var len = new FileInfo(reflogPath).Length;
            if (len == 0) return DateTime.MinValue;
            const int tailBytes = 4096;
            var read = (int)Math.Min(tailBytes, len);
            var truncated = len > tailBytes;
            byte[] buf;
            // FileShare.ReadWrite: git может держать файл открытым на дозапись
            using (var fs = new FileStream(reflogPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
            {
                fs.Seek(len - read, SeekOrigin.Begin);
                buf = new byte[read];
                var got = fs.Read(buf, 0, read);
                if (got == 0) return DateTime.MinValue;
                Array.Resize(ref buf, got);
            }
            var text = System.Text.Encoding.UTF8.GetString(buf);
            var parts = text.Split('\n');
            // При обрезке хвоста первая строка могла оборваться — отбрасываем. Последняя
            // полная строка — parts[^2]: если файл кончается '\n', parts[^1] пустой хвост,
            // если нет — parts[^1] незавершённая дозапись (обе — не строка).
            var start = truncated ? 1 : 0;
            var last = parts.Length - 2;
            if (last < start) return DateTime.MinValue;
            // Время — предпоследний токен части до табуляции (последний — таймзона)
            var meta = parts[last].Split('\t')[0];
            var tokens = meta.Split(' ', StringSplitOptions.RemoveEmptyEntries);
            if (tokens.Length < 2) return DateTime.MinValue;
            return long.TryParse(tokens[^2], out var unix) && unix > 0
                ? DateTimeOffset.FromUnixTimeSeconds(unix).UtcDateTime
                : DateTime.MinValue;
        }
        catch (Exception) { /* исчез между проверкой и чтением — сигнал не засчитывается */ }
        return DateTime.MinValue;
    }

    private static DateTime Max(DateTime a, DateTime b) => a > b ? a : b;

    // Тревога о диске — НЕ внутри if (options.Enabled): выключенная уборка не выключает
    // уведомление о нехватке места (дефект 25.11: свободно 78 ГБ при пороге 100 — тишина).
    // Возвращает true, если тревога отправлена (порог нарушен и кулдаун вышел) — тик по
    // этому флагам запускает срочный дисковый проход (S3).
    private async Task<bool> CheckFreeSpaceAsync(HygieneOptions options)
    {
        long free;
        try
        {
            free = FreeBytesProvider?.Invoke()
                   ?? new DriveInfo(Path.GetPathRoot(Path.GetFullPath(AppContext.BaseDirectory)) ?? "/").AvailableFreeSpace;
        }
        catch (Exception) { return false; }

        var freeGb = free / (1024L * 1024 * 1024);
        if (freeGb >= options.MinFreeGb) return false;
        if (DateTime.UtcNow - _lastAlertUtc < TimeSpan.FromHours(options.AlertCooldownHours)) return false;
        _lastAlertUtc = DateTime.UtcNow;

        log.LogWarning("На корневом диске свободно {Free} ГБ (порог {Min} ГБ)", freeGb, options.MinFreeGb);
        var admins = AdminsProvider?.Invoke() ?? users.GetAll().Where(u => u.Role == "admin");
        foreach (var admin in admins)
        {
            try
            {
                var title = $"Мало места на диске: свободно {freeGb} ГБ";
                var body = $"Свободно {freeGb} ГБ при пороге {options.MinFreeGb} ГБ. Обычно это сборки в worktree " +
                           "(bin/obj) и временные каталоги тестов в /tmp: ночная уборка чистит их по расписанию, " +
                           "а сейчас можно убрать вручную или закрыть неактивные worktree.";
                // S17-d (R-S17 major 2): дописка перечисляет, какие именно проходы не
                // запускаются (ночной, дисковый, дневной лёгкий) — безобщая «уборка не
                // запущена» успокаивала админа ровно перед сносом по всему парку
                if (BlockedByEmptyWhitelist(options))
                    body += " Ночной, дисковый и дневной лёгкий (только артефакты) проходы не " +
                            "запускаются: Mode=On при пустом белом списке (WorktreeCleanup:OnlyProjects). " +
                            EmptyWhitelistHint + " — или почистите вручную через панель (план → clean).";
                if (AlertSender is not null)
                    await AlertSender(admin.Id, title, body, "alert", "disk_low", "", "Система", true);
                else
                    await notifications.SendSystemEventAsync(admin.Id, title, body,
                        kind: "alert", type: "disk_low", url: "", tag: "Система", sendPush: true);
            }
            catch (Exception ex) { log.LogError(ex, "Не удалось разослать тревогу о месте"); }
        }
        return true;
    }

    // Текущие опции: конфиг + runtime-оверрайды админки (S4): режим и пауза с PUT /settings.
    private HygieneOptions CurrentOptions() => runtime.Apply(HygieneOptions.From(config));

    // Пути каталога гигиены public: REST-админка (S4) читает снимок и историю из тех же
    // файлов, что ночной проход — единые точки построения пути, дубликатов не заводить.
    public string HygieneDir() =>
        ClaudeHomeServer.Services.Composition.SubsystemHostingExtensions.ResolveDataDir(config, "hygiene");

    private string CursorPath() => Path.Combine(HygieneDir(), "cursor.json");

    // Курсор скоуп-прохода (S3-д, ревью 10c3e306, major 2): свой файл на проект. В боевом
    // сторе id проекта — GUID «N», но стор правится руками: небезопасные для имени файла
    // символы вычищаем, чтобы путь не вышел за каталог гигиены.
    internal string ScopedCursorPath(string projectId)
    {
        var safe = new string(projectId.Where(ch => !Path.GetInvalidFileNameChars().Contains(ch)).ToArray());
        return Path.Combine(HygieneDir(), $"cursor-{safe}.json");
    }

    // Курсор дневного лёгкого прохода (S7): свой файл — ни ночной (cursor.json), ни
    // скоуп-курсоры по проектам с ним не делятся: у дневного прохода свои потолок и бюджет.
    internal string DayPassCursorPath() => Path.Combine(HygieneDir(), "cursor-daypass.json");

    public string InventoryPath() => Path.Combine(HygieneDir(), "inventory.json");

    public string PassesPath() => Path.Combine(HygieneDir(), "passes.jsonl");

    private void SaveCursor(string path, HygieneCursor? cursor)
    {
        try
        {
            if (cursor is null) { File.Delete(path); return; }
            cursor.Save(path);
        }
        catch (Exception ex) { log.LogDebug(ex, "Курсор гигиены не сохранён"); }
    }

    private void WriteJournal(PassReport r, int unreadable = 0)
    {
        var gb = r.FreedBytes / 1024.0 / 1024 / 1024;
        var mode = r.Mode switch
        {
            HygieneMode.Off => "Off",
            HygieneMode.DryRun => "DryRun",
            _ => "On",
        };
        var line = r.Aborted is not null
            ? $"{DateTime.Now:yyyy-MM-dd HH:mm:ss} проход прерван: {r.Aborted}"
            : $"{DateTime.Now:yyyy-MM-dd HH:mm:ss} [{mode}] worktree: просмотрено {r.Scanned}, очищено {r.Cleaned}, " +
              $"снято {r.Removed}, пропущено {r.Skipped}; /tmp: удалено {r.Tmp.Removed}" +
              (r.Tmp.Failed > 0 ? $" (не удалось {r.Tmp.Failed})" : "") +
              $"; освобождено {gb:F1} ГБ" + (unreadable > 0 ? $"; процессов с нечитаемым cwd: {unreadable}" : "") +
              (r.Errors is { Count: > 0 }
                  ? $"; ошибок проектов: {r.Errors.Count} ({string.Join("; ", r.Errors.Select(e => e.ProjectName is { Length: > 0 } n ? n : e.ProjectId))})"
                  : "");
        log.LogInformation("Гигиена: {Line}", line);
        try
        {
            var dir = ClaudeHomeServer.Services.Composition.SubsystemHostingExtensions.ResolveDataDir(config);
            Directory.CreateDirectory(dir);
            File.AppendAllText(Path.Combine(dir, "worktree-cleanup.log"), line + Environment.NewLine);
        }
        catch (Exception ex) { log.LogDebug(ex, "Журнал уборки не записан"); }
    }
}