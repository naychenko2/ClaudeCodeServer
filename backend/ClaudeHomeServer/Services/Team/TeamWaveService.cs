using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Tasks;

namespace ClaudeHomeServer.Services.Team;

// Живость волны «Командной реализации» для человека: бейдж «КР · волна N» различает
// работу и обвал (КР-наблюдаемость, этап 1). Wire-токен — TeamWaveService.LivenessToken.
internal enum WaveLiveness
{
    // Задачи двигаются (или молчат меньше QuietMinutes) — всё в порядке
    Alive,
    // Тишина дольше QuietMinutes — работы не видно, но порог зависания ещё не вышел
    Quiet,
    // Штаб заявляет работу (Working/Waiting), а живого прогона CLI нет — ход убит
    // сбоем, статус не разобран. Это обвал, а не тишина.
    Dead,
    // Тишина дольше StalledMinutes — до карточки сторожа остались минуты (или она
    // уже на подходе)
    Stalled,
}

// Раздача под-задач и запуск волн режима «Командная реализация» (Э3): по подтверждённому
// плану бэкенд создаёт задачи (personaId = исполнитель, SourceSessionId = чат-штаб,
// CreatedByPersonaId = координатор) и ПАКЕТНО стартует исполнителей волны. Дочерние чаты
// исполнения прикрепляются к штабу сами — Session.ParentSessionId вычисляется из
// Task.SourceSessionId, новой иерархии не заводим.
// Волны считает бэкенд, а не модель: волна = под-задачи, у которых нет невыполненных
// зависимостей (все под-задачи предыдущих волн закрыты).
// См. docs/architecture/team-implement-mode.md, раздел «Этапы → Э3».
public class TeamWaveService
{
    private readonly SessionManager _sessions;
    // Швы данных «штаб → ядро» (этап 4, шаг 2г-3б; объявления — TeamCoreSeams.cs). Пока
    // приходят upcast'ом из того же SessionManager: конструктор не меняется, чтобы шов не
    // потянул за собой правку тестов (их 116, и переезд их arrange — работа шага 2г). Через
    // швы идёт всё, что штаб спрашивает у ЯДРА; штабной API (WithTeamState, GetTeamPlanAsync
    // и компания) остаётся на _sessions и снимается переездом тела, а не швом.
    private readonly ITeamSessionDirectory _dir;
    private readonly ITeamRunState _run;
    private readonly ITeamTurnIntake _intake;
    // Шов 2 (история чата): карточки эскалации (публикация/чтение открытых/пометка оклика)
    // и карточки плана (сохранение, чтение по id). Общее у методов одно — развилка
    // «активный аккумулятор против диска», которая живёт в приватном состоянии ядра.
    private readonly ITeamHistoryStore _history;
    private readonly TaskManager _tasks;
    private readonly IProjectManager _projects;
    private readonly ISessionBroadcaster _broadcaster;
    private readonly TaskExecutionService? _exec;
    private readonly NotificationService? _notif;
    private readonly PersonaManager _personas;
    // B2 (ADR-043): свободные слоты локального движка для нарезки волны. null — локальных
    // исполнителей нет: волна по слотам не режется (SlotsFor возвращает null).
    private readonly ILocalExecutorRoster? _roster;
    private readonly ILogger<TeamWaveService> _log;
    // Таймаут волны (Э4): волна молчит дольше — эскалацию поднимает единый будильник
    // фичи (AlarmTickAsync через шов IFeatureEngineWake).
    private readonly TimeSpan _waveTimeout;
    // Пороги liveness пульса волны (КР-наблюдаемость, этап 1): quiet — тишина дольше
    // QuietMinutes (работа вроде жива, но давно не двигалась), stalled — дольше
    // StalledMinutes (похоже на зависание до карточки таймаута волны). stalled заведомо
    // тише таймаута волны: пульс должен предупредить РАНЬШЕ карточки, а не дублировать её.
    private readonly TimeSpan _quietThreshold;
    private readonly TimeSpan _stalledThreshold;
    // Переходы волны идут из двух независимых потоков (колбэк завершения задачи и единый
    // будильник фичи), поэтому «кто закрывает волну» решается под этим локом, а не
    // проверкой состояния на глаз.
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, SemaphoreSlim> _waveLocks = new();

    // Тестовое прерывание: подменить intake на фейк и проверить факт вызова
    // InterruptTurn (и порядок «прервать → дождаться → пометить»). В проде всегда null
    // и идёт через _sessions. Через свойство Intake ходят ВСЕ три точки прерывания
    // (снятие под-задачи, перезапуск задачи, остановка волны) — шов, покрывающий один
    // путь из трёх, сторожил бы треть инварианта (находка фикс-волны 4).
    internal ITeamTurnIntake? IntakeForTestOverride { get; set; }
    private ITeamTurnIntake Intake => IntakeForTestOverride ?? _intake;

    // Потолок ожидания простоя исполнителя после InterruptTurn. Поле, а не литерал в трёх
    // местах: тесты ставят миллисекунды, иначе каждый кейс «статус так и не ушёл» стоил бы
    // десять секунд прогона (фикс-волна 4 team-blocker-honest).
    internal TimeSpan ExecutorIdleTimeout { get; set; } = TimeSpan.FromSeconds(10);

    // Интервал опроса статуса в WaitExecutorIdleAsync. Поле с ПРЕЖНИМ дефолтом, а не литерал
    // в теле: кейсу, которому нужен именно выход по таймауту, не платить полным интервалом
    // на каждый прогон (паттерн «интервал — опция, ожидание — событие»,
    // docs/architecture/conventions.md, раздел тестов).
    internal TimeSpan ExecutorIdlePollInterval { get; set; } = TimeSpan.FromMilliseconds(200);

    public TeamWaveService(SessionManager sessions, TaskManager tasks, IProjectManager projects,
        ISessionBroadcaster broadcaster, ILogger<TeamWaveService> log,
        // Имя персоны-автора для текста уведомлений и push (Э8) — зависимость обязательная:
        // «карточки и уведомления от лица персоны» это требование фичи, а не украшение,
        // и молча деградировать до обезличенного текста из-за DI мы не хотим.
        PersonaManager personas,
        // Опционально (в тестах не передаётся): без исполнителя задачи создаются, но не стартуют
        TaskExecutionService? exec = null,
        // Опционально: уведомление + web push на каждую остановку (Э4)
        NotificationService? notif = null,
        IConfiguration? config = null,
        // Опционально (B2, ADR-043): реестр локальных исполнителей — свободные слоты движка
        // режут волну по лимиту машины. Нет шва в DI — волна не режется (как без локальных).
        ILocalExecutorRoster? roster = null)
    {
        _sessions = sessions;
        _dir = sessions;
        _run = sessions;
        _intake = sessions;
        _history = sessions;
        _tasks = tasks;
        _projects = projects;
        _broadcaster = broadcaster;
        _log = log;
        _exec = exec;
        _notif = notif;
        _personas = personas;
        _roster = roster;
        // Дефолт великоват намеренно: таймаут считается от ПОСЛЕДНЕЙ активности волны, и
        // срабатывать он должен на настоящем зависании, а не на длинной честной работе
        // (сборка + тесты у исполнителя легко занимают полчаса).
        _waveTimeout = TimeSpan.FromMinutes(
            int.TryParse(config?["TeamImplement:WaveTimeoutMinutes"], out var m) && m > 0 ? m : 90);
        _quietThreshold = TimeSpan.FromMinutes(
            int.TryParse(config?["TeamImplement:QuietMinutes"], out var q) && q > 0 ? q : 15);
        _stalledThreshold = TimeSpan.FromMinutes(
            int.TryParse(config?["TeamImplement:StalledMinutes"], out var st) && st > 0 ? st : 30);
        // Обработчики волны живут в TeamCoordinator — он принадлежит вертикали, а ядро лишь
        // отдаёт его ссылкой TeamHandlers (шаг 2г-4). Прежде это были Func-свойства ядра, и
        // объяснялись они «разрывом цикла TaskExecutionService → SessionManager»; разбор, почему
        // это был круговой маршрут внутри одной вертикали, а не цикл, —
        // docs/research/team-di-migration-2026-09.md §3.
        _sessions.TeamHandlers.WaveStarter = (session, plan, trigger) => StartWaveAsync(session, plan, trigger);
        // Э4: карточка остановки + уведомление с push — единая точка на все триггеры
        _sessions.TeamHandlers.EscalationRaiser = RaiseEscalationAsync;
        // Э8: ASK-вопрос интервью тоже будит человека уведомлением и push
        _sessions.TeamHandlers.QuestionNotifier = OnStabQuestionAsync;
        // Minor (волна 3): кнопки skip/drop карточки эскалации закрывают под-задачу тем же
        // путём, что доклад исполнителя — иначе волна не закрывалась до ручного tasks_complete
        _sessions.TeamHandlers.SubtaskDropHandler = DropSubtaskAsync;
        // C1b3 (доработка): человеческое решение по плану снимает устаревший гейт волны
        _sessions.TeamHandlers.WaveGateCloser = CloseStaleWaveGateCardsAsync;
        // Закрытие волны ловим на переходе задачи в Done — единственном пути в Done (Update)
        _tasks.TaskCompleted += OnTaskDone;
        // Провал хода исполнителя: одна перевыдача, второй провал — эскалация
        if (_exec is not null) _exec.TeamTaskFailed = OnTaskFailedAsync;
        // Под-задача так и не стартовала: устройство локального проекта не вышло в онлайн за
        // потолок ожидания (ADR-016, план §5) — карточка в ленте штаба, без перевыдачи
        if (_exec is not null) _exec.TeamTaskNotLaunched = OnTaskNotLaunchedAsync;
        // Волна 2 team-blocker-honest: страховка молчания исполнителя должна отличать
        // «молчит» от «ждёт ответа по блокеру» — для этого ей нужен признак открытой
        // карточки блокера по задаче. Резолв идёт по тому же ITeamHistoryStore, через
        // который штаб публикует/гасит карточки: единая точка правды, без нового шва.
        if (_exec is not null) _exec.OpenBlockerLookup = t => HasOpenBlockerAsync(t);
    }

    // Синхронно-выглядящий предикат под sync-сигнатурой крючка: TaskExecutionService.ClassifyStall
    // чистая функция, и её вызывающий дожидается результата в фоне (TaskSchedulerService тикает
    // раз в 30 с, единичный дополнительный roundtrip к диску истории не критичен). Снимок
    // открытых карточек по SourceSessionId задачи; блокер — единственный вид, что ищет
    // сторож молчания (TaskFailed/PlanDeviation/CheckFailed не блокируют исполнителя).
    private async Task<bool> HasOpenBlockerAsync(TaskItem task)
    {
        var sourceSessionId = task.SourceSessionId;
        if (sourceSessionId is null) return false;
        var open = await _history.GetOpenTeamEscalationsAsync(sourceSessionId);
        return open.Any(e => e.Kind == TeamEscalationKind.Blocker && e.TaskId == task.Id);
    }

    // Под-задачи очередной волны (B2, ADR-043): волна ВЫЧИСЛЯЕТСЯ, а не хранится. Источник —
    // граф `after` step-задач фичи (уровень = глубина в графе зависимостей) плюс нарезка по
    // свободным слотам локального движка. Вычисляемая ветка включается только при ПОЛНОМ
    // графе: у каждой под-задачи плана есть непустой After из step-задач (IsAfterGraphComplete).
    // Нерозданная под-задача step-задачи ещё не имеет — BuildAfterGraph даёт ей пустой After
    // (уровень 1), и вычисляемая ветка раздала бы все нерозданные разом (R-B2, major M).
    // При неполном графе — легаси-источник (номера Wave плана): штаб без step-задач (первая
    // волна), легаси-штаб без FeatureId либо волна в середине пути. Вычисление при этом
    // остаётся в тени (теневое сравнение в StartWaveCoreAsync). freeSlots == null — нарезки
    // нет (локальных исполнителей нет). Пустой результат — раздавать нечего либо предыдущая
    // волна ещё в работе. Зависимость `after` сильнее порядка карточек.
    internal static (int Wave, List<TeamImplementSubtask> Subtasks) SelectWave(
        TeamImplementPlan plan, Func<string, bool> isTaskDone,
        IReadOnlyDictionary<string, IReadOnlyList<string>>? afterGraph = null,
        int? freeSlots = null, IReadOnlyCollection<string>? routeStageIds = null)
    {
        var pending = plan.Subtasks.Where(s => s.TaskId is null).ToList();
        if (pending.Count == 0) return (0, []);

        int wave;
        List<TeamImplementSubtask> candidates;
        // C1b3 (дефект 5ebcfcdc): единый гейт вычисляемых уровней — ResolveWaveLevels
        // (полный граф → уровни по `after`, иначе null → легаси-номера Wave плана). Тот же
        // гейт у ComputedClosedLevel и CloseWaveIfDoneAsync: копия условия в трёх местах —
        // и снова дефект (закрытие расходилось с раздачей).
        var levels = ResolveWaveLevels(plan, afterGraph, routeStageIds);
        if (levels is null)
        {
            // Легаси-источник: минимальный номер Wave среди нерозданных; зависимость — все
            // под-задачи с меньшим номером (не роздана либо не закрыта = ждём).
            wave = pending.Min(s => s.Wave);
            var blockedLegacy = plan.Subtasks.Any(
                s => s.Wave < wave && (s.TaskId is null || !isTaskDone(s.TaskId)));
            if (blockedLegacy) return (wave, []);
            candidates = pending.Where(s => s.Wave == wave).ToList();
        }
        else
        {
            // Вычисляемый источник: уровни по графу `after` (гейт — ResolveWaveLevels).
            // Ветка достижима только при ПОЛНОМ графе, поэтому Незакрытый предшественник
            // (любого уровня глубже) держит всю волну: исполнители следующего уровня не
            // сели бы на неготовый результат предыдущего.
            int LevelOf(TeamImplementSubtask s) => levels.TryGetValue(s.Id, out var l) ? l : 1;
            wave = pending.Min(LevelOf);
            var blocked = plan.Subtasks.Any(
                s => LevelOf(s) < wave && (s.TaskId is null || !isTaskDone(s.TaskId)));
            if (blocked) return (wave, []);
            candidates = pending.Where(s => LevelOf(s) == wave).ToList();
        }

        // Нарезка по свободным слотам (B2): волна стартует в пределах лимита машины.
        // freeSlots == null — локальных исполнителей нет, нарезки нет (как раньше). Free = 0 —
        // запусков нет: волна не раздаётся, отказ без исключения.
        if (freeSlots is { } free && candidates.Count > free)
            candidates = [.. candidates.Take(Math.Max(0, free))];

        return (wave, candidates);
    }

    // Полнота графа `after` (доработка по R-B2, сужение C1b1): у КАЖДОЙ под-задачи плана
    // есть непустой After, содержащий id под-задач этого плана или id этапа маршрута
    // (routeStageIds — «plan», «step» и компания: ссылки на этапы маршрута легальны,
    // ComputeWaveLevels их игнорирует). ЧУЖОЙ id (под-задача другого плана, устаревший
    // StepRef) или чужой ключ графа — граф НЕПОЛОН: вычисляемая ветка по нему посчитала
    // бы уровни без этой зависимости и раздала волну раньше предшественника. Нерозданная
    // под-задача step-задачи ещё не имеет — BuildAfterGraph даёт ей пустой After (уровень 1),
    // и вычисляемая ветка раздала бы все нерозданные разом. Неполный граф — легаси-ветка
    // по номерам Wave плана. routeStageIds == null — маршрут неизвестен: id вне под-задач
    // принимаются (поведение прежних вызовов без маршрута).
    internal static bool IsAfterGraphComplete(TeamImplementPlan plan,
        IReadOnlyDictionary<string, IReadOnlyList<string>> afterGraph,
        IReadOnlyCollection<string>? routeStageIds = null) =>
        afterGraph.Count == plan.Subtasks.Count
        && plan.Subtasks.All(s => afterGraph.TryGetValue(s.Id, out var after) && after.Count > 0
            && after.All(a => plan.Subtasks.Any(p => p.Id == a)
                || routeStageIds is null || routeStageIds.Contains(a)));

    // Уровни графа `after` (B2): level(n) = 1 + max(level предшественников), предшественники =
    // After(n) ∩ узлы графа. Неизвестные ссылки (например «plan» — этап маршрута, а не
    // step-задача) уровня не создают. Цикл режется: обратное ребро игнорируется (граф — DAG,
    // но битый план не должен вешать вычисление).
    internal static IReadOnlyDictionary<string, int> ComputeWaveLevels(
        IReadOnlyDictionary<string, IReadOnlyList<string>> afterGraph)
    {
        var levels = new Dictionary<string, int>(StringComparer.Ordinal);
        var visiting = new HashSet<string>(StringComparer.Ordinal);
        foreach (var node in afterGraph.Keys) Visit(node);

        int Visit(string node)
        {
            if (levels.TryGetValue(node, out var cached)) return cached;
            // Цикл: узел уже вычисляется по этому пути — обратное ребро, уровень 0.
            if (!visiting.Add(node)) return 0;
            var max = 0;
            if (afterGraph.TryGetValue(node, out var after))
                foreach (var pred in after)
                    if (afterGraph.ContainsKey(pred))
                        max = Math.Max(max, Visit(pred));
            var level = max + 1;
            levels[node] = level;
            return level;
        }
        return levels;
    }

    // C1b3 (дефект 5ebcfcdc): ЕДИНЫЙ гейт вычисляемых уровней волн. Уровни по графу `after`
    // — только при ПОЛНОМ графе (IsAfterGraphComplete); иначе null — вызывающие идут по
    // номерам Wave плана (легаси-ветка). Неполный граф: нерозданная под-задача имеет пустой
    // After (уровень 1), и ComputeWaveLevels посчитал бы её и её предшественников уровнем 1 —
    // закрытый уровень застрял бы на 0 и промежуточная волна не закрывалась бы (гард
    // CloseWaveIfDoneAsync выходил бы раньше). Тот же гейт, что у SelectWave.
    //
    // При полном графе уровень под-задачи = max(глубина в графе, номер Wave плана). Флор
    // номерами плана держит закрытый уровень только растущим при переходе «номера Wave →
    // граф» (граф стал полным посередине плана): в проде у step-задач After = id этапа
    // маршрута, межподзадачных связей нет, и чистый граф схлопнул бы все уровни в 1 —
    // закрытый уровень «прыгнул» бы вниз (с 2 до 1), а повторный колбэк закрыл бы волну снова.
    internal static IReadOnlyDictionary<string, int>? ResolveWaveLevels(
        TeamImplementPlan plan,
        IReadOnlyDictionary<string, IReadOnlyList<string>>? afterGraph,
        IReadOnlyCollection<string>? routeStageIds)
    {
        if (afterGraph is null) return null;
        if (!IsAfterGraphComplete(plan, afterGraph, routeStageIds)) return null;
        var levels = ComputeWaveLevels(afterGraph);
        // Флор номерами Wave плана: уровень под-задачи не ниже её планового номера.
        var floored = new Dictionary<string, int>(StringComparer.Ordinal);
        foreach (var s in plan.Subtasks)
        {
            var level = levels.TryGetValue(s.Id, out var l) ? l : 1;
            floored[s.Id] = Math.Max(level, s.Wave);
        }
        return floored;
    }

    // C1b1: id этапов маршрута эпика — для сужения IsAfterGraphComplete (After, ссылающийся
    // на чужую под-задачу, делает граф неполным → легаси-ветка). Этапы маршрута («plan»,
    // «step» и компания) — легальные ссылки в After; ComputeWaveLevels их игнорирует.
    // Единственный источник routeStageIds для ResolveWaveLevels (раздача и закрытие волны).
    private IReadOnlyCollection<string>? GetRouteStageIds(SessionTeamImplement team) =>
        team.FeatureId is { } graphRouteId
        && _tasks.GetById(graphRouteId) is { Workflow: { } route }
            ? route.Stages.Select(s => s.Id).ToList()
            : null;

    // Граф `after` step-задач фичи (B2): StepRef → Stage.After каждого step-задачи. Граф
    // покрывает ВСЕ под-задачи плана: под-задача без step-задачи (ещё не роздана) получает
    // пустой After — известных зависимостей нет. Пока волна в середине пути, из-за этого граф
    // НЕПОЛОН, и SelectWave по нему вычисляемую ветку не включает (IsAfterGraphComplete) —
    // раздача идёт по легаси-номерам Wave плана. null — источника нет: легаси-штаб
    // (FeatureId null) либо step-задач ещё нет (первая волна — графу нечего сказать,
    // легаси-источник по номерам Wave плана).
    private IReadOnlyDictionary<string, IReadOnlyList<string>>? BuildAfterGraph(
        Session session, string? featureId, TeamImplementPlan plan)
    {
        if (featureId is null) return null;
        var stepAfter = new Dictionary<string, IReadOnlyList<string>>(StringComparer.Ordinal);
        foreach (var t in _tasks.GetBySourceSession(session.Id))
        {
            if (t.Role != TaskRoles.Step || t.FeatureId != featureId) continue;
            if (t.StepRef is not { Length: > 0 } stepRef) continue;
            stepAfter[stepRef] = t.Stage?.After ?? [];
        }
        // Step-задач нет — первая волна фичи: граф ещё не чем наполнить, легаси-источник.
        if (stepAfter.Count == 0) return null;
        var graph = new Dictionary<string, IReadOnlyList<string>>(StringComparer.Ordinal);
        foreach (var s in plan.Subtasks)
            graph[s.Id] = stepAfter.TryGetValue(s.Id, out var after) ? after : [];
        return graph;
    }

    // Закрытый уровень вычисленной модели (B2 → C1c): максимальный уровень L, у которого ВСЕ
    // под-задачи с уровнем ≤ L розданы и в Done. 0 — нечего закрыть. Единственный источник
    // истины о закрытости волны: в сессии волновые поля не хранятся (I5), идемпотентность
    // закрытия и текст гейт-карточки берут этот уровень из графа `after`.
    // C1b3 (дефект 5ebcfcdc): гейт — ResolveWaveLevels (полный граф → уровни по `after`,
    // иначе null). При null — легаси-номера Wave плана: раньше здесь стоял чистый
    // ComputeWaveLevels по НЕПОЛНОМУ графу, где нерозданная под-задача имела пустой After
    // (уровень 1), и закрытый уровень застревал на 0 — промежуточная волна не закрывалась.
    internal static int ComputedClosedLevel(TeamImplementPlan plan, Func<string, bool> isTaskDone,
        IReadOnlyDictionary<string, IReadOnlyList<string>>? afterGraph,
        IReadOnlyCollection<string>? routeStageIds = null)
    {
        var levels = ResolveWaveLevels(plan, afterGraph, routeStageIds);
        int LevelOf(TeamImplementSubtask s) =>
            levels is not null && levels.TryGetValue(s.Id, out var l) ? l : s.Wave;
        var closed = 0;
        foreach (var level in plan.Subtasks.Select(LevelOf).Distinct().OrderBy(l => l))
        {
            var allDone = plan.Subtasks.Where(s => LevelOf(s) <= level)
                .All(s => s.TaskId is not null && isTaskDone(s.TaskId!));
            if (!allDone) break;
            closed = level;
        }
        return closed;
    }

    // Раздача очередной волны плана: создание задач + пакетный запуск исполнителей.
    // Возвращает созданные задачи (пустой список — раздавать нечего или волна ждёт предыдущую).
    // Точек вызова три (подтверждение плана, авто-волна после закрытия предыдущей, кнопка
    // «Запустить» на карточке), и прийти они могут одновременно — поэтому раздача идёт под
    // per-session локом: две параллельные раздачи одной волны создали бы дубли задач.
    // trigger — повод вызова (D1, ревью 2026-08-17): явная кнопка человека раздаёт как есть,
    // докрут по состоянию при снятых авто-волнах заменяется гейт-карточкой. Дефолта нет
    // намеренно (круг 3): «забыли передать повод» деградировало бы в молчаливую раздачу
    // мимо гейта — ровно ту дверь, которую закрывали, поэтому каждый вызов называет повод явно.
    public async Task<IReadOnlyList<TaskItem>> StartWaveAsync(Session session, TeamImplementPlan plan,
        TeamWaveTrigger trigger)
    {
        var gate = _waveLocks.GetOrAdd(session.Id, _ => new SemaphoreSlim(1, 1));
        await gate.WaitAsync();
        try { return await StartWaveCoreAsync(session, plan, trigger); }
        finally { gate.Release(); }
    }

    // Тело раздачи БЕЗ лока: зовётся из StartWaveAsync (взял лок) и из закрытия волны
    // (оно уже держит тот же лок — SemaphoreSlim не реентрантен, повторный захват = дедлок).
    private async Task<IReadOnlyList<TaskItem>> StartWaveCoreAsync(Session session, TeamImplementPlan plan,
        TeamWaveTrigger trigger)
    {
        if (session.TeamImplement is not { } team) return [];
        var ownerId = session.OwnerId
            ?? (session.ProjectId is { } pid ? _projects.GetById(pid)?.OwnerId : null);
        if (ownerId is null) return [];

        // m1/m2 (второй проход Глеба): у чата БЕЗ аккумулятора GetTeamPlanAsync каждый раз
        // десериализует НОВЫЙ объект плана — аргумент мог быть прочитан ДО того, как сюда же
        // (под тем же per-session семафором волны) записался снимок соседнего вызова. Раз мы
        // уже держим семафор (StartWaveAsync/CloseWaveIfDoneAsync), перечитываем канонический
        // план прямо тут: любой предыдущий держатель лока успел дописать его на диск, прежде
        // чем освободить семафор (SavePlanCardAsync ниже — синхронно до return/release).
        plan = await _history.GetTeamPlanAsync(session.Id, plan.Id) ?? plan;

        // B2 (ADR-043): волна вычисляется — уровни по графу `after` step-задач фичи плюс
        // нарезка по свободным слотам локального движка. Снимок задач читается здесь, перед
        // раздачей (под тем же семафором), — закрытая волна второй раз не раздаётся.
        var afterGraph = BuildAfterGraph(session, team.FeatureId, plan);
        var freeSlots = _roster?.SlotsFor(ownerId, session.ProjectId)?.Free;
        Func<string, bool> isTaskDone = id => _tasks.GetById(id)?.Status == TaskItemStatus.Done;
        // C1b1: id этапов маршрута эпика — для сужения IsAfterGraphComplete (GetRouteStageIds).
        var routeStageIds = GetRouteStageIds(team);
        var (wave, subtasks) = SelectWave(plan, isTaskDone, afterGraph, freeSlots, routeStageIds);
        if (subtasks.Count == 0)
        {
            _log.LogInformation("Волна {Wave} плана {PlanId} не стартовала: нечего раздавать или предыдущая волна не закрыта",
                wave, plan.Id);
            return [];
        }

        // Гейты раздачи (Э4-наследие; бюджет итерации снят — фича «Снять бюджетные
        // лимиты», решение Андрея 12.12.2026): резерв под волну и списание по факту
        // удалены вместе с бюджетом. Остались гейты состояний: «остановлено человеком»,
        // стадии, ждущие человека, и версия подтверждённого плана.
        // C1c (I5): номер волны, плановое число и отсечки сторожа не хранятся —
        // волна вычисляется из step-задач.
        // Reserved=false у сессии без режима: WithTeamState отдаёт default, и молчаливое
        // «резерв прошёл» на выключенном режиме было бы худшим исходом.
        // C1b1: стадия — через единый читатель (проекция от фазы и фактов). Читается ДО
        // транзакции: швы читателя синхронны.
        var stage = TeamStageReader.Read(session.Id, team, _history, _run, _tasks, _log);
        var gate = _run.WithTeamState(session.Id, t =>
        {
            // Человек нажал «Остановить»: текущие исполнители дорабатывают, новые не стартуют
            if (t.Stopped) return (Reserved: false, Stopped: true, Held: (string?)null, Gate: false, Closed: 0);
            // M2: волна не стартует поверх стадий, которые ждут человека. Окно clarify→vN+1:
            // координатор объявил тупик (версия плана ещё та же, гард версий пропускает), а
            // доехавшие задачи волны запускали следующую — стадия затиралась в Wave, интервью
            // сбито. То же с «ждёт решения»: конвейер, идущий поверх нерешённой карточки,
            // и есть «практика ждёт решения», которая на самом деле не ждёт.
            if (stage is TeamImplementStage.Interview or TeamImplementStage.AwaitingDecision)
                return (Reserved: false, Stopped: false,
                    Held: $"практика в стадии «{stage.ToWireToken()}» и ждёт человека", Gate: false, Closed: 0);
            // Э8: волна идёт ТОЛЬКО по подтверждённой последней версии плана. Два случая:
            // план устарел (после интервью опубликован vN+1 — старый доигрывать нельзя) либо
            // новая версия ещё не подтверждена человеком (авто-волны смену плана не покрывают).
            // Нули — состояние или карточка из до-Э8: гард выключен, прежнее поведение цело.
            if (t.PlanVersion > 0 && plan.Version < t.PlanVersion)
                return (Reserved: false, Stopped: false,
                    Held: $"план версии {plan.Version} устарел: актуальна версия {t.PlanVersion}",
                    Gate: false, Closed: 0);
            // S-AP (отрицательный сценарий, уточнение 10.12): гард Э8 ниже держит волну, пока
            // версия плана НЕ подтверждена человеком (ApprovedPlanVersion > 0, plan.Version
            // старше). Факт авторизованного Run по точной версии (ApprovedPlanVersion ==
            // plan.Version) использует и атрибуция решения ниже (автор-человек только по
            // этому факту + UserCommand). Отдельный гард «явный Approval ⇒ версия должна быть
            // подтверждена» здесь НЕ ставится: легаси-штаб (ApprovedPlanVersion=0, маршрут
            // builtin-team подтверждается авто-подтверждением на первом «Запустить») доигрывает
            // свои волны — гард по явному Approval запёр бы их (производственный баг, падало
            // 25 тестов TeamWaveServiceTests). Сценарий «новый штаб, план в Confirming» в проде
            // недостижим для раздачи: предикат WaveStartPendingAfterDecision ложен (шагов ещё
            // нет), а UserCommand-кнопки мёртвой зоны к Confirming-плану не привязаны.
            if (t.ApprovedPlanVersion > 0 && plan.Version > t.ApprovedPlanVersion)
                return (Reserved: false, Stopped: false,
                    Held: $"версия плана {plan.Version} ещё не подтверждена человеком",
                    Gate: false, Closed: 0);
            // D1 (ревью 2026-08-17): докрут конвейера по состоянию при снятых авто-волнах —
            // не раздача, а гейт-карточка: следующая волна идёт только по явной кнопке
            // человека. Явная кнопка (runNext/resume, подтверждение плана) сюда не попадает:
            // у неё trigger=UserCommand.
            if (trigger == TeamWaveTrigger.StateCatchUp && !t.AutoWaves)
                return (Reserved: false, Stopped: false, Held: null, Gate: true,
                    ComputedClosedLevel(plan, isTaskDone, afterGraph, routeStageIds));

            // C1c (I5): номер волны и плановое число не записываются — их вычисляет
            // TeamStageReader.ReadWave из step-задач; отсечки сторожа не хранятся
            // (активность волны — UpdatedAt задач и ходов, BuildWaveSnapshot).
            // Волна — не разговорная фаза: None.
            t.Phase = TeamImplementPhase.None;
            return (Reserved: true, Stopped: false, Held: (string?)null, Gate: false, Closed: 0);
        });
        if (gate.Stopped)
        {
            _log.LogInformation("Волна {Wave} плана {PlanId} не стартовала: практика остановлена человеком", wave, plan.Id);
            return [];
        }
        // Волна придержана: устаревшая/неподтверждённая версия плана (Э8) либо стадия, ждущая
        // человека (M2). Молчим намеренно — карточка (плана, уточнений или остановки) уже висит
        // в ленте и ждёт его ответа, вторая карточка про то же только мешала бы.
        if (gate.Held is { } held)
        {
            _log.LogInformation("Волна {Wave} плана {PlanId} не стартовала: {Reason}", wave, plan.Id, held);
            return [];
        }
        // Гейт авто-волн (D1): снятые авто-волны + докрут по состоянию — вместо раздачи
        // карточка «Волна N закрыта. Запустить следующую?», той же сборкой, что у закрытия
        // волны. Публикация уводит практику в «ждёт решения» — работу вернёт кнопка
        // «Запустить» на самой карточке (trigger=UserCommand, повторного гейта не будет).
        if (gate.Gate)
        {
            await RaiseWaveGateAsync(session, plan, gate.Closed, wave);
            return [];
        }
        // Режим успели выключить между проверкой в начале и транзакцией — раздавать некуда
        if (!gate.Reserved) return [];

        // Сверка ссылок трассировки (разрез «требования фичи и сходимость» §1, шаг 2B;
        // M1 ревью 037b932c): id требований (R1…Rn) сверяются с эпиком ДО первой записи —
        // по ВСЕМУ плану (все под-задачи канонической версии), а не только по текущей волне.
        // Объём именно плановый: RecordStaffPlan пишет Acceptance ВСЕХ под-задач в артефакт
        // плана, и артефакт идемпотентен по маркеру plan.Id:version — неизвестный id будущей
        // волны (R9) залип бы в сторе навсегда. Невалидная ссылка (планировщик выдумал id,
        // требование удалено из эпика после планирования) — штатный отказ волны: лог и
        // пустой возврат, БЕЗ частичной записи — ни артефакта плана, ни step-задач (сверка
        // TaskManager.ValidateCovers срабатывает уже на Create, но к этому моменту step-задачи
        // предыдущих волн были бы в сторе). Легаси-штаб без FeatureId ссылками не несёт:
        // без эпика сверять не с чем — отказ.
        if (plan.Subtasks.Any(s => s.Acceptance is { Count: > 0 }))
        {
            var known = team.FeatureId is { } linkFeatureId
                ? _tasks.GetById(linkFeatureId)?.Acceptance.Select(c => c.Id)
                      .ToHashSet(StringComparer.Ordinal)
                : null;
            if (known is null)
            {
                _log.LogWarning("Волна {Wave} плана {PlanId} не стартовала: у под-задач есть ссылки на " +
                    "требования, но фича-эпик не найден — раздача отклонена без записи", wave, plan.Id);
                return [];
            }
            var dangling = plan.Subtasks
                .SelectMany(s => (s.Acceptance ?? [])
                    .Where(r => !known.Contains(r)).Select(r => $"{s.Id}→{r}"))
                .ToList();
            if (dangling.Count > 0)
            {
                _log.LogWarning("Волна {Wave} плана {PlanId} не стартовала: план ссылается на неизвестные " +
                    "требования эпика ({Links}) — раздача отклонена без записи", wave, plan.Id,
                    string.Join(", ", dangling));
                return [];
            }
        }

        // Доработка B1 (ревью R-B1D1 M1): штаб-фича получает маршрут builtin-team штатным
        // механизмом подтверждения — ConfirmWorkflow (единственный писатель epic.Workflow) с
        // onlyIfUnconfirmed, до создания step-задач: они получают Stage из маршрута при Create.
        // Это НЕ обход гейта: FeatureRouteLaunchRefusal остаётся как есть, step-задача просто
        // видит подтверждённый маршрут. Легаси-штаб (эпик, созданный до правки, без маршрута)
        // получает маршрут на первом «Запустить»; повторный запуск его не переподтверждает.
        if (team.FeatureId is { } routeFeatureId)
            ConfirmTeamRouteIfNeeded(routeFeatureId);

        // P2-3 (F2): артефакт согласованной версии плана пишет TaskManager.RecordStaffPlan —
        // единственный писатель plan-артефактов штаб-фичи (идемпотентность по маркеру
        // <!-- ccs-team-plan:{plan.Id}:v{plan.Version} --> в сторе задач, поиск и вставка под
        // замком задач; переживает рестарт и повторную волну). Вызывается ДО step-задач
        // (порядок контракта: план → шаги), под тем же семафором волны. План — перечитанный
        // канонический (строка выше), а не аргумент вызова: устаревший ответ не породит
        // артефакт чужой версии. Отказ — лог и пустой возврат волны: полураздачи (step-задачи
        // без плана) не будет, полузаписанного артефакта нет (создание и снятие прошлых
        // атомарны под замком), наружу исключение не уходит.
        if (team.FeatureId is { } artifactFeatureId && session.ProjectId is { } artifactProjectId)
        {
            try
            {
                // S-AP (уточнение по блокеру + отрицательный сценарий 10.12): штабной артефакт
                // рождается УЖЕ approved — «Запустить» на карточке есть решение человека по
                // версии, волна зовётся после клика и пишет артефакт в той же транзакции.
                // Автор решения — ФАКТ авторизованного Run по ТОЧНОЙ версии (Э8:
                // ApprovedPlanVersion == plan.Version ставит RespondTeamPlanAsync(Run)), а не
                // одно название триггера: гард выше пропустил волну только по авторизованной
                // версии, поэтому здесь факт + UserCommand (явная кнопка человека) дают
                // корректную атрибуцию — человек (актор чата-штаба). StateCatchUp
                // (авто-утверждённый добавочный план старого маршрута, докрут по состоянию) →
                // "auto". Повтор той же версии находит артефакт по маркеру и НЕ переписывает
                // сохранённое решение (идемпотентность RecordStaffPlan). pending у штабного
                // артефакта не ставится никогда.
                var authorizedRun = team.ApprovedPlanVersion == plan.Version;
                var decisionBy = authorizedRun && trigger == TeamWaveTrigger.UserCommand
                    ? session.CreatedByUserId ?? ownerId
                    : "auto";
                // Связи трассировки (разрез §1, шаг 2B) едут в артефакт плана: PlannedStep.Acceptance
                // — id требований эпика (R1…Rn) каждого шага. Привязка к StepRef (=id под-задачи),
                // а не к позиции списка.
                var artifact = _tasks.RecordStaffPlan(artifactFeatureId, plan.Id, plan.Version,
                    [.. plan.Subtasks.Select(s => new PlannedStep
                        { StepRef = s.Id, Title = s.Title, Acceptance = s.Acceptance })],
                    sourceSessionId: session.Id,
                    createdByPersonaId: team.CoordinatorPersonaId ?? session.PersonaId,
                    createdByActorUserId: session.CreatedByUserId ?? ownerId,
                    // Проект и владелец записи — как у прежнего инлайн-кода (P1-2): сессия
                    // штаба, а не эпик (в тестовом хосте эпик заводится вне проекта штаба).
                    projectId: artifactProjectId,
                    ownerId: ownerId,
                    approvedBy: decisionBy);
                if (artifact is null)
                {
                    _log.LogInformation("Артефакт плана {PlanId} версии {Version} не записан: фича «{FeatureId}» не найдена — волна {Wave} не раздаётся",
                        plan.Id, plan.Version, artifactFeatureId, wave);
                    return [];
                }
                // «created» для найденного артефакта — тот же приём, что у POST /api/tasks:
                // Create идемпотентен по клиентскому id и возвращает существующую задачу,
                // а рассылка «created» уходит на неё (TasksController.cs:194).
                await _broadcaster.ToTaskBoard(ownerId, artifactProjectId, new TaskChangedMessage("created", artifact));
            }
            catch (Exception ex)
            {
                _log.LogError(ex, "Артефакт плана {PlanId} версии {Version} не создан — волна {Wave} не раздаётся",
                    plan.Id, plan.Version, wave);
                return [];
            }
        }

        // Step-задача несёт Covers (разрез §3 таблица: «step из плана несёт Covers», шаг 2B):
        // на каждый R-связь плана — один критерий приёмки, id/text как у эпика (единый источник
        // истины — текст требования берётся из эпика, а не копируется планировщиком),
        // Covers=[свой id] — тот же маркер, что у автокритериев финала (модельное свойство
        // AcceptanceCriterion.IsEpicCopy).
        // Гейт критериев единый: закрыть шаг без свидетельств по требованиям нельзя. Ссылок нет —
        // критерии не ставятся, задача рождается как раньше (фичи без требований не затронуты).
        // Ссылки сверены с эпиком выше — ValidateCovers на стороне TaskManager их не отклонит.
        var epicReqById = team.FeatureId is { } coversEpicId
            ? (_tasks.GetById(coversEpicId)?.Acceptance ?? [])
                .GroupBy(c => c.Id, StringComparer.Ordinal)
                .ToDictionary(g => g.Key, g => g.First().Text, StringComparer.Ordinal)
            : null;

        var created = new List<TaskItem>();
        foreach (var subtask in subtasks)
        {
            // R-SA1 (M2): дедуп по идентичности «план+шаг» (FeatureId, StepRef = id
            // под-задачи плана), НЕ по названию. Ссылка на созданную задачу (subtask.TaskId)
            // живёт в памяти карточки и сохраняется на диск ОДНИМ махом после цикла —
            // обрыв между Create и этим сохранением (падение процесса, исключение рассылки)
            // оставляет задачи в сторе без ссылок, и повторный SelectWave берёт их как
            // pending снова. Дедуп склеивает под-задачу с уже созданной задачей вместо
            // дубля. Легаси-штаб (FeatureId null): step-задачи без StepRef — дедуп не нужен.
            var task = team.FeatureId is { } dedupFeatureId
                ? _tasks.FindStepTaskByRef(dedupFeatureId, subtask.Id)
                : null;
            if (task is not null)
            {
                // Найденная задача — продукт прерванной раздачи этого же плана: склейка без
                // создания и без повторной рассылки «created» (она уже была при первом проходе).
                _run.WithTeamState(session.Id, _ =>
                {
                    subtask.TaskId = task.Id;
                    subtask.Attempts = 1;
                    return true;
                });
                created.Add(task);
                continue;
            }
            task = _tasks.Create(session.ProjectId, ownerId, new CreateTaskRequest(
                Title: subtask.Title,
                Description: TeamImplementPrompts.SubtaskDescription(plan, subtask,
                    session.WorktreePath, session.WorktreeBranch),
                // Дерево штаба — источником правды полем: чат-исполнитель стартует прямо в нём
                // (TaskExecutionService), подсказка в описании остаётся человеку и модели
                WorktreePath: session.WorktreePath,
                WorktreeBranch: session.WorktreeBranch,
                // Исполнитель — персона плана; PersonaId подразумевает Assignee=Claude
                PersonaId: subtask.ExecutorPersonaId,
                // Происхождение: чат-штаб как источник (из него же вычисляется
                // Session.ParentSessionId дочернего чата) и координатор как постановщик
                SourceSessionId: session.Id,
                CreatedByPersonaId: team.CoordinatorPersonaId ?? session.PersonaId,
                // Создатель под-задачи — автор чата-штаба (Session.CreatedByUserId): волну запускает
                // он, и автозапуск исполнителей наследует его актора (F-9). Автор не записан —
                // старый чат, ход шёл с правами владельца
                CreatedByActorUserId: session.CreatedByUserId ?? ownerId,
                // B1 (ADR-043 §3): штаб привязан к фиче — step-задача несёт фичу и свою роль;
                // StepRef — id под-задачи плана (стабилен и уникален между перепланированиями:
                // доработка склеивается со своим шагом по нему). Легаси-штаб (FeatureId null):
                // роль не ставится — роль step требует featureId (ValidateFeatureFields).
                // Stage.After («после») подставит TaskManager из маршрута эпика при Create.
                FeatureId: team.FeatureId,
                Role: team.FeatureId is null ? null : TaskRoles.Step,
                StepRef: team.FeatureId is null ? null : subtask.Id,
                // Трассировка (разрез §1, шаг 2B): R-копии ссылок плана — критерии с Covers
                // (см. epicReqById выше). Дедуп повторной раздачи находит задачу по StepRef
                // и не пересоздаёт критерии: id, текст и Covers сохранены.
                Acceptance: subtask.Acceptance is { Count: > 0 } links && epicReqById is not null
                    ? [.. links.Select(r => new AcceptanceCriterion(r, epicReqById.GetValueOrDefault(r, r), [r]))]
                    : null,
                Labels: ["Командная реализация", $"волна {subtask.Wave}"]));
            // Поля под-задачи правит и перевыдача (OnTaskFailedAsync) — держим их под тем же
            // локом состояния, иначе на одном объекте плана было бы два разных лока
            _run.WithTeamState(session.Id, _ =>
            {
                subtask.TaskId = task.Id;
                // Первая попытка по под-задаче: провал даст ровно одну перевыдачу (Э4)
                subtask.Attempts = 1;
                return true;
            });
            created.Add(task);
            await _broadcaster.ToTaskBoard(ownerId, task.ProjectId, new TaskChangedMessage("created", task));
        }

        // Фаза уже записана транзакцией гейтов выше — здесь остаётся сохранить и разослать.
        await _history.SavePlanCardAsync(session.Id, new PlanCardWriteRequest(plan,
                Resolved: false, Approved: null, SupersededBy: null));
        await _dir.PersistAndBroadcastAsync(session.Id);

        _log.LogInformation("Волна {Wave} плана {PlanId} роздана: {Count} задач (чат-штаб {SessionId})",
            wave, plan.Id, created.Count, session.Id);

        // Пакетный запуск исполнителей — фоном: старт CLI-процессов долгий, а карточки задач
        // и состояние волны человек должен увидеть сразу после клика «Запустить».
        if (_exec is not null) _ = Task.Run(() => LaunchAllAsync(session, created));
        return created;
    }

    // Автоподтверждение маршрута штаб-фичи (доработка B1, ревью R-B1D1 M1): пресет builtin-team
    // из кода (BuiltInPreset — статика, от каталога шаблонов не зависит) подтверждается с той же
    // пометкой автоподтверждения, что и у других дверей (AutoConfirmed=true, ConfirmedByUser
    // =false — образец M3, WorkflowRecommender.TryAutoConfirm). onlyIfUnconfirmed: маршрут,
    // подтверждённый человеком или прежним авто-выбором, не затирается — повторный «Запустить»
    // не переподтверждает (проверка «маршрута ещё нет» внутри замка ConfirmWorkflow).
    private void ConfirmTeamRouteIfNeeded(string epicId)
    {
        var epic = _tasks.GetById(epicId);
        if (epic is null || epic.Workflow is not null) return;
        var preset = WorkflowTemplateStore.BuiltInPreset(WorkflowTemplateStore.TeamKey);
        var written = _tasks.ConfirmWorkflow(epicId, new FeatureWorkflow
        {
            TemplateId = preset.Id,
            Scope = "global",
            Stages = WorkflowGraph.Resolve(preset, []),
            Skipped = [],
            ConfirmedVersion = preset.Version,
            ConfirmedAt = DateTime.UtcNow,
            ConfirmedByUser = false,
            AutoConfirmed = true,
        }, onlyIfUnconfirmed: true);
        if (written is not null)
            _log.LogInformation("Фича штаба {Epic}: маршрут {Template} подтверждён автоматически (R-B1D1 M1)",
                epicId, preset.Id);
    }

    // Пакетный старт исполнителей волны: провал одного не отменяет остальных —
    // такая задача остаётся в Todo и подхватывается перевыдачей координатора (Э4).
    // Молчаливым провал быть не должен (правило спеки «молчаливых пауз не бывает»): раньше
    // непойманный старт уходил только в лог, а человек видел лишь исчезнувшую задачу — так и
    // выглядел B3 приёмки (исполнитель упал на лимите провайдера ещё до первого хода).
    private async Task LaunchAllAsync(Session session, IReadOnlyList<TaskItem> tasks)
    {
        foreach (var task in tasks)
        {
            try
            {
                // Устройство локального проекта офлайн — под-задача не падает, а ждёт его:
                // состояние «ждёт устройство» на самой задаче, запуск — по выходу в онлайн
                var launched = await _exec!.ExecuteAsync(task, auto: true, actorUserId: TaskLaunchActor.For(task));
                if (launched.DeviceWaitSince is not null)
                    _log.LogInformation("Под-задача {TaskId} «{Title}» ждёт устройство: {Reason}",
                        task.Id, task.Title, launched.DeviceWaitReason);
            }
            catch (FeatureHoldException ex)
            {
                // Удержание фичи (пауза или черновик) — штатный отказ правила, а не поломка
                // провайдера: тихий лог без трейса (тот же приём, что у автозапуска —
                // TaskSchedulerService.IsHoldRefusal), иначе штатные отказы тонят реальные
                // провалы. Карточка — со своей причиной.
                _log.LogInformation("Запуск исполнителя по задаче {TaskId} «{Title}» закрыт удержанием фичи: {Reason}",
                    task.Id, task.Title, ex.Message);
                await RaiseFeatureHoldRefusedAsync(session, task, ex);
            }
            catch (FeatureRouteLaunchException ex)
            {
                // Гейт маршрута — штатный отказ правила, а не поломка провайдера: тихий лог
                // без трейса (тот же приём, что у автозапуска — TaskSchedulerService.IsHoldRefusal),
                // иначе штатные отказы тонят реальные провалы. Карточка — со своей причиной.
                _log.LogInformation("Запуск исполнителя по задаче {TaskId} «{Title}» закрыт гейтом маршрута: {Reason}",
                    task.Id, task.Title, ex.Message);
                await RaiseRouteRefusedAsync(session, task, ex);
            }
            catch (Exception ex)
            {
                _log.LogError(ex, "Запуск исполнителя по задаче {TaskId} «{Title}» не удался", task.Id, task.Title);
                await RaiseLaunchFailedAsync(session, task, ex);
            }
        }
    }

    // Карточка в ленту штаба: исполнитель не стартовал вовсе (модель недоступна, лимит
    // провайдера, задача удалена). Kind — TaskFailed: для человека это ровно тот же случай
    // «работа по под-задаче не идёт», и кнопки карточки те же. Отказ гейта маршрута и удержание
    // фичи — не сюда: они штатные отказы правила, у каждого своя карточка
    // (RaiseRouteRefusedAsync, RaiseFeatureHoldRefusedAsync).
    internal Task RaiseLaunchFailedAsync(Session session, TaskItem task, Exception ex) =>
        RaiseLaunchFailedAsync(session, task, $"Исполнитель по под-задаче «{task.Title}» не запустился: {ex.Message}.\n\n"
            + "Работа по ней не идёт. Проверьте модель исполнителя и доступность провайдера, "
            + "затем перевыдайте задачу.");

    // Отказ по удержанию фичи (хвост Ф-2.23, та же природа, что у отказа гейта маршрута):
    // это отказ состояния самой фичи («фича на паузе», «фича — черновик»), а не сбой
    // модели/провайдера — прежняя общая карточка врала и уводила человека проверять модель.
    // Причина доходит дословно из FeatureHoldException (FeatureHoldRefusal уже называет, что
    // именно заблокировано и что с этим делать), совет — про фичу. Карточка та же
    // (TaskFailed): для человека это по-прежнему «работа по под-задаче не идёт».
    internal Task RaiseFeatureHoldRefusedAsync(Session session, TaskItem task, FeatureHoldException ex) =>
        RaiseLaunchFailedAsync(session, task, $"Исполнитель по под-задаче «{task.Title}» не запустился: {ex.Message.TrimEnd('.')}.\n\n"
            + "Работа по ней не идёт: её запуск закрыт удержанием самой фичи (паузой или черновиком). "
            + "Снимите паузу или запустите её на странице фичи, затем перевыдайте задачу.");

    // Отказ гейта маршрута (B3, хвост Ф-2.22): это отказ правила («маршрут не подтверждён»,
    // «ветка не завершена»), а не сбой модели/провайдера — прежняя общая карточка врала и
    // уводила человека не туда. Причина гейта доходит дословно из FeatureRouteLaunchException
    // (там же сказано, что именно заблокировано), совет — про маршрут. Карточка та же
    // (TaskFailed): для человека это по-прежнему «работа по под-задаче не идёт».
    internal Task RaiseRouteRefusedAsync(Session session, TaskItem task, FeatureRouteLaunchException ex) =>
        RaiseLaunchFailedAsync(session, task, $"Исполнитель по под-задаче «{task.Title}» не запустился: {ex.Message.TrimEnd('.')}.\n\n"
            + "Работа по ней не идёт: её запуск закрыт гейтом маршрута фичи. Приведите в порядок маршрут "
            + "(подтвердите его на странице фичи или дождитесь завершения предшествующих веток), "
            + "затем перевыдайте задачу.");

    // Под-задача ждала устройство локального проекта и не дождалась (хук
    // TaskExecutionService.TeamTaskNotLaunched). Перевыдачи нет: она упёрлась бы в то же устройство.
    internal async Task OnTaskNotLaunchedAsync(TaskItem task, string reason)
    {
        var (session, _, _) = await ResolveContextAsync(task);
        if (session is null) return;
        await RaiseLaunchFailedAsync(session, task,
            $"Исполнитель по под-задаче «{task.Title}» не запустился: {reason}.\n\n"
            + "Работа по ней не идёт. Включите устройство проекта (агент локальных проектов в сети), "
            + "затем перевыдайте задачу.");
    }

    private async Task RaiseLaunchFailedAsync(Session session, TaskItem task, string details)
    {
        // C1b1: номер волны в карточке — вычисленный (WaveView); C1c: хранимого номера нет.
        var wave = session.TeamImplement is { } team ? WaveView(session, team).Wave : 0;
        try
        {
            await RaiseEscalationAsync(session, new TeamEscalation
            {
                Kind = TeamEscalationKind.TaskFailed,
                Title = TeamImplementPrompts.EscalationTitle(TeamEscalationKind.TaskFailed, task.Title),
                Details = details,
                TaskId = task.Id,
                Wave = wave,
                Actions = TeamEscalationActions.For(TeamEscalationKind.TaskFailed),
            });
        }
        catch (Exception publishEx)
        {
            // Карточка — страховка, а не критичный путь: её провал не должен ронять раздачу
            _log.LogError(publishEx, "Карточка о несостоявшемся запуске задачи {TaskId} не опубликована", task.Id);
        }
    }

    // Кнопки skip (TaskFailed)/drop (Blocker) карточки эскалации (Minor, волна 3): под-задача
    // помечается Done с пояснением — тем же путём, что и обычный доклад исполнителя
    // (TaskManager.TaskCompleted → OnTaskDone → CloseWaveIfDoneAsync), иначе волна не могла
    // закрыться до ручного tasks_complete, а «Пропустить»/«Снять» на карточке ничего не делали.
    //
    // Волна 1 team-blocker-honest, дефект f3965801: после снятия по карточке обязательно
    // а) останавливаем ход исполнителя (InterruptTurn + WaitExecutorIdle, чтобы «исполнитель
    // получит отбой» из диалога не было враньём; доработка f3965801 в фикс-волне 4 — прежняя
    // версия звала только MarkExecutorStopped, и ход CLI исполнителя жил дальше, пока
    // HasLiveDelegatedTask уже ложен — расхождение состояния), и б) ставим DroppedByHumanAt,
    // который блокирует поздний tasks_complete от затирания пометки снятия штатным отчётом.
    internal async Task DropSubtaskAsync(string taskId, string reason)
    {
        var task = _tasks.GetById(taskId);
        if (task is null) return;
        // Реальное прерывание хода: если исполнитель ещё жив (LinkedSessionId и сессия в
        // стартовом/рабочем/ждущем состоянии) — Intake.InterruptTurn шлёт сигнал остановки,
        // WaitExecutorIdle дожидается, пока статус уйдёт. Порядок обязателен: сначала
        // дождаться простоя, и только потом MarkExecutorStopped/Update — иначе остаётся
        // окно, где штаб уже не ждёт, а исполнитель ещё правит файлы общего worktree.
        // Не запускавшийся исполнитель не числится занятым — пропускаем (штатный случай,
        // пометка ExecutorStoppedAt всё равно встанет через MarkExecutorStopped ниже).
        if (task.LinkedSessionId is { } linkedId && IsExecutorBusy(task))
        {
            Intake.InterruptTurn(linkedId);
            await WaitExecutorIdleAsync(() => IsExecutorBusy(task), $"снятие под-задачи {taskId}");
        }
        // Деградация дефекта: снятие волной штаба закрывает карточку без отдельной проверки —
        // Outcome=ClosedWithoutCheck снимает гейт DefectRules.EnsureVerificationOnClose
        var updated = _tasks.Update(taskId, new UpdateTaskRequest(
            Status: TaskItemStatus.Done,
            ResultMarkdown: reason,
            Outcome: DefectOutcome.ClosedWithoutCheck));
        if (updated is null) return;
        // Маркер снятия человеком — ПОСЛЕ Update, иначе Update применил бы Status/Outcome
        // штаба, а пометка снятия осталась бы не выста влена (TaskManager.Update видит
        // только своё состояние). MarkDroppedByHuman двигает UpdatedAt и бьёт Save.
        var markedDropped = _tasks.MarkDroppedByHuman(taskId, DateTime.UtcNow) ?? updated;
        // Отбой исполнителя: ставим ExecutorStoppedAt/Reason тем же путём, что
        // TaskExecutionService.HandleExecutorStoppedAsync. Причина — терминальная
        // (ExecutorStopClassifier.IsTerminal=true), значит MarkExecutorStopped примет.
        var stopReason = "Снято решением человека по карточке блокера (drop)";
        var stopped = _tasks.MarkExecutorStopped(taskId, DateTime.UtcNow, stopReason)
            ?? markedDropped;
        if (stopped.OwnerId is { } ownerId)
            await _broadcaster.ToTaskBoard(ownerId, stopped.ProjectId, new TaskChangedMessage("updated", stopped));
        // Волна 1 team-blocker-honest: сняли под-задачу, на которую был открыт блокер —
        // гасим карточку штаба по факту (стадия возвращается в работу).
        if (stopped.SourceSessionId is { } sourceSessionId)
        {
            var src = _sessions.GetById(sourceSessionId);
            // Эффективный родитель — через SessionManager: он сам держит lookup
            // (SessionTaskLinks внутри), и Team не нужно тащить свой ITaskLookup.
            var srcParent = src is null ? null : _sessions.EffectiveParentSessionId(src);
            string? stabId = src?.TeamImplement != null ? sourceSessionId : srcParent;
            if (stabId is not null)
                await _sessions.TryResolveBlockerByFactAsync(stabId, taskId,
                    "штаб снял подзадачу — блокер снят");
        }
    }

    // --- Э4: автономный цикл волн ---

    // Задача закрыта (единственный путь в Done — TaskManager.Update): возможно, это была
    // последняя задача волны. Событие синхронное, поэтому работу уводим в фон, как это
    // делает TaskExecutionService.OnTaskCompleted.
    private void OnTaskDone(TaskItem task) => _ = Task.Run(async () =>
    {
        try { await OnTeamTaskDoneAsync(task); }
        catch (Exception ex)
        {
            _log.LogError(ex, "Закрытие волны по задаче {TaskId} не удалось", task.Id);
        }
    });

    internal async Task OnTeamTaskDoneAsync(TaskItem task)
    {
        // P2-6: режим «план ведёт задача» — plan-задача фичи штаба (Executor=task)
        // превращается в карточку плана. Ветка стоит ДО ResolveContextAsync намеренно:
        // тот отбрасывает задачи, которых нет в plan.Subtasks, а plan-задачи там нет —
        // карточка плана ещё не опубликована.
        if (await TryAdaptPlanTaskAsync(task)) return;

        var (session, team, plan) = await ResolveContextAsync(task);
        if (session is null || team is null || plan is null) return;
        // C1c (I5): активность волны не отсечается в сессии — сторож считает её из
        // UpdatedAt задач и ходов (BuildWaveSnapshot), закрывающаяся задача двигает
        // её сама.
        await CloseWaveIfDoneAsync(session, team, plan, task);
    }

    // ─── P2-6: адаптер «закрытая plan-задача → карточка плана» ─────────────────────────
    //
    // Режим Executor=task у этапа plan маршрута фичи штаба: план строит не встроенный
    // планировщик (он отказывает в TeamPlanService.RunTeamPlanningAsync), а plan-задача
    // с PlanSteps. По её завершении адаптер собирает TeamImplementPlan из шагов и
    // публикует карточку тем же путём, что и план штаба (PublishTeamPlanAsync): карточка
    // в чате и страница фичи рисуют один read-only вид, второго формата и второго
    // адаптера нет.
    //
    // Возврат: true — задача разобрана адаптером (опубликована карточка, пропущена как
    // повтор, проигнорирована как устаревшая или упала с карточкой отказа); false — задача
    // не из режима (обычная задача, штаб без режима, режим выключен) — дальше идёт
    // обычная волновая логика.
    private async Task<bool> TryAdaptPlanTaskAsync(TaskItem task)
    {
        if (task.Role != TaskRoles.Plan || task.Status != TaskItemStatus.Done) return false;

        // Штаб по фиче задачи: источник — чат-штаб, создавший plan-задачу (координатор
        // заводит её из своего чата); фолбэк — обход штабов по FeatureId (plan-задачу
        // мог завести планировщик из своего чата).
        var stab = FindStabForFeature(task.FeatureId, task.SourceSessionId);
        if (stab is null) return false;
        var team = stab.TeamImplement!;
        if (!TeamPlanService.PlanLedByTask(_tasks, task.FeatureId)) return false;

        // Устаревшая задача (P2-6): plan-задача уже снята (withdrawn) — игнорируется с логом.
        if (task.Verification?.Verdict == TaskVerdicts.Withdrawn)
        {
            _log.LogInformation("Plan-задача {TaskId} (фича {FeatureId}) проигнорирована: уже снята",
                task.Id, task.FeatureId);
            return true;
        }

        // Режим включён — задача разобрана адаптером при любом исходе дальше.
        var steps = task.PlanSteps?.Where(s => s.IsStep).ToList();
        if (steps is null || steps.Count == 0)
        {
            _log.LogInformation("Plan-задача {TaskId} (фича {FeatureId}) без исполняемых шагов — " +
                "карточка плана не публикуется", task.Id, task.FeatureId);
            return true;
        }

        // P2-6 (пункт 5, совместимость): у штаба уже есть карточка плана этой итерации
        // и она подтверждена — режим task НЕ включается посреди итерации: план доигрывается
        // как staff (P1-2). Переключение — только со следующей итерации/перепланирования.
        if (team.PlanCardId is not null && team.ApprovedPlanVersion > 0 && !team.Replanning)
        {
            _log.LogInformation("Plan-задача {TaskId} (фича {FeatureId}) проигнорирована: итерация " +
                "идёт — карточка плана {PlanCardId} подтверждена (v{Version})",
                task.Id, task.FeatureId, team.PlanCardId, team.ApprovedPlanVersion);
            return true;
        }

        var gate = _waveLocks.GetOrAdd(stab.Id, _ => new SemaphoreSlim(1, 1));
        await gate.WaitAsync();
        try
        {
            // Состояние перечитано ПОД замком: параллельное завершение той же plan-задачи
            // (resume, повторный доклад) публикует первую карточку, второе видит маркер
            // и версию и пропускается.
            var current = _sessions.GetById(stab.Id)?.TeamImplement;
            if (current is null) return true;
            var marker = TaskManager.PlanTaskMarker(task.Id);
            if (!current.Replanning
                && (current.PlanVersion >= 1
                    || _tasks.GetById(task.Id)?.Description?.Contains(marker, StringComparison.Ordinal) == true))
            {
                _log.LogInformation("Plan-задача {TaskId}: карточка плана уже опубликована " +
                    "(v{Version}) — повторная доставка не публикует вторую", task.Id, current.PlanVersion);
                return true;
            }

            var plan = BuildPlanFromPlanTask(stab, current, task, steps);
            try
            {
                await _sessions.PublishTeamPlanAsync(stab.Id, stab, plan, fromHuman: false);
            }
            catch (Exception ex)
            {
                // Ошибка адаптера не теряется: карточка с причиной и советом, как у отказа
                // планировщика — молчаливого тупика нет. Состояние полузаписанным не остаётся:
                // публикация атомарна внутри PublishTeamPlanAsync.
                _log.LogError(ex, "Карточка плана из plan-задачи {TaskId} (фича {FeatureId}) " +
                    "не опубликована", task.Id, task.FeatureId);
                await RaiseAdapterFailedAsync(stab, task, ex);
                return true;
            }

            // Маркер «одна карточка на задачу» — ПОСЛЕ публикации: при сбое записи маркера
            // повтор всё равно закрыт CAS по PlanVersion (публикация его двигает).
            try
            {
                var updated = _tasks.GetById(task.Id);
                if (updated is not null
                    && updated.Description?.Contains(marker, StringComparison.Ordinal) != true)
                    _tasks.Update(task.Id, new UpdateTaskRequest(
                        Description: (updated.Description ?? "").TrimEnd() + "\n\n" + marker));
            }
            catch (Exception ex)
            {
                _log.LogWarning(ex, "Маркер {Marker} не записан в описание plan-задачи {TaskId} — " +
                    "повтор закрыт версией плана", marker, task.Id);
            }
            return true;
        }
        finally
        {
            gate.Release();
        }
    }

    // Штаб по фиче plan-задачи: сначала чат-источник задачи, затем обход штабов стора
    // по FeatureId. null — фичи за штабом нет (задача не из режима).
    private Session? FindStabForFeature(string? featureId, string? sourceSessionId)
    {
        if (featureId is null) return null;
        if (sourceSessionId is { } stabId && _sessions.GetById(stabId) is { } stab
            && stab.TeamImplement?.FeatureId == featureId)
            return stab;
        return _sessions.GetTeamImplementSessions()
            .FirstOrDefault(s => s.TeamImplement?.FeatureId == featureId);
    }

    // TeamImplementPlan из PlanSteps plan-задачи: та же структура, что у плана штаба
    // (карточка в чате и страница фичи рисуют один read-only вид). Идентичность под-задачи
    // — StepRef шага (Id под-задачи становится StepRef step-задачи при раздаче волны).
    // Исполнитель детерминирован по линии шага, без вызова модели: back → бэкенд-персона
    // состава, front → фронтенд-персона, иначе — по кругу из состава.
    private TeamImplementPlan BuildPlanFromPlanTask(Session session, SessionTeamImplement team,
        TaskItem task, List<PlannedStep> steps)
    {
        var composition = ResolveComposition(session, team);
        var subtasks = new List<TeamImplementSubtask>(steps.Count);
        for (var i = 0; i < steps.Count; i++)
        {
            var step = steps[i];
            var executor = PickExecutor(composition, session, step.Lane, i);
            subtasks.Add(new TeamImplementSubtask
            {
                Id = step.StepRef,
                Title = step.Title,
                Goal = step.Title,
                Wave = 1,
                ExecutorPersonaId = executor,
                ExecutorRationale = executor is null ? "" : "подобрано по линии",
                // Трассировка (разрез «требования фичи и сходимость» §1, шаг 2B): связи шага
                // плана на требования эпика (R1…Rn) едут в под-задачу — волна несёт их в
                // step-задачу (критерии с Covers) и в артефакт плана. Привязка к StepRef
                // (Id под-задачи), а не к позиции: перестановка шагов не меняет соответствие.
                Acceptance = step.Acceptance is { Count: > 0 } ? [.. step.Acceptance] : null,
            });
        }
        return new TeamImplementPlan
        {
            // R-SA1 (M3): связь «карточка → plan-задача» — хаб «Запустить» адресует
            // plan-задачу НАЖАТОЙ карточки по ней, а не первой plan-задаче фичи.
            SourceTaskId = task.Id,
            Request = string.IsNullOrWhiteSpace(task.Description) ? task.Title : task.Description.Trim(),
            Summary = task.Title,
            Subtasks = subtasks,
        };
    }

    // Состав исполнителей: явный список режима, иначе вся команда проекта. Координатор
    // ИСКЛЮЧЁН из фолбэка — как в ResolveCandidates планировщика (TeamPlanningService.cs:104-106):
    // координатор ведёт штаб, исполнителем под-задач адаптера не назначается; явный список
    // не фильтруется — выбор человека не переигрывается (тот же образец, что у планировщика).
    private IReadOnlyList<string> ResolveComposition(Session session, SessionTeamImplement team)
    {
        if (team.ExecutorPersonaIds.Count > 0) return team.ExecutorPersonaIds;
        var ownerId = _sessions.ResolveOwnerId(session);
        if (ownerId is null || session.ProjectId is null) return [];
        return [.. _personas.GetForContext(ownerId, session.ProjectId)
            .Where(p => p.Id != team.CoordinatorPersonaId)
            .Select(p => p.Id)];
    }

    // Исполнитель под-задачи по линии шага: back → BackendExecutor состава,
    // front → FrontendExecutor состава, иначе — по кругу из состава (детерминированно,
    // без вызова модели). null — состав пуст (исполнитель будет назначен до запуска).
    private string? PickExecutor(IReadOnlyList<string> composition, Session session,
        string? lane, int index)
    {
        if (composition.Count == 0) return null;
        var ownerId = _sessions.ResolveOwnerId(session) ?? "";
        var normalized = NormalizeLane(lane);
        if (normalized == "back")
        {
            var back = composition.FirstOrDefault(id =>
                _personas.Get(id, ownerId)?.Specialty == PersonaSpecialty.BackendExecutor);
            if (back is not null) return back;
        }
        else if (normalized == "front")
        {
            var front = composition.FirstOrDefault(id =>
                _personas.Get(id, ownerId)?.Specialty == PersonaSpecialty.FrontendExecutor);
            if (front is not null) return front;
        }
        return composition[index % composition.Count];
    }

    // Нормализация линии шага (back/front/other). Копия FeatureProjector.NormalizeLane
    // (internal в вертикали Tasks, из Services.Team не виден) — набор значений те же.
    private static string NormalizeLane(string? lane)
    {
        var l = (lane ?? "").Trim().ToLowerInvariant();
        if (l is "back" or "backend" or "бэк" or "бэкенд") return "back";
        if (l is "front" or "frontend" or "фронт" or "фронтенд") return "front";
        return "other";
    }

    // Карточка отказа адаптера: plan-задача завершена, но карточка плана не опубликована.
    // Kind — ProductDecision (решение человека: что делать с планом), кнопки нет —
    // повтор делается reopen'ом plan-задачи, отдельного действия у карточки нет.
    private async Task RaiseAdapterFailedAsync(Session session, TaskItem task, Exception ex)
    {
        var card = new TeamEscalation
        {
            Kind = TeamEscalationKind.ProductDecision,
            Title = "Карточка плана не опубликована",
            Details = $"Plan-задача «{task.Title}» завершена, но карточка плана не опубликована: "
                + $"{ex.Message}.\n\nПлана в ленте нет: верни plan-задачу в работу и заверши её "
                + "заново — карточка плана публикуется по её завершении.",
            TaskId = task.Id,
            Actions = [],
        };
        try
        {
            if (_sessions.TeamHandlers.EscalationRaiser is { } raise) await raise(session, card);
            else await _history.PublishTeamEscalationAsync(session.Id, card);
        }
        catch (Exception publishEx)
        {
            // Карточка — страховка, а не критичный путь: её провал не должен ронять адаптер
            _log.LogError(publishEx, "Карточка отказа адаптера по задаче {TaskId} не опубликована",
                task.Id);
        }
    }

    // Штаб, состояние режима и план по задаче волны. null-кортеж — задача не из режима
    // (обычная задача пользователя), дальше идти незачем.
    private async Task<(Session? Session, SessionTeamImplement? Team, TeamImplementPlan? Plan)> ResolveContextAsync(TaskItem task)
    {
        if (task.SourceSessionId is not { } stabId) return (null, null, null);
        if (_sessions.GetById(stabId) is not { } session) return (null, null, null);
        if (session.TeamImplement is not { } team) return (null, null, null);
        if (team.PlanCardId is not { } planId) return (null, null, null);
        var plan = await _history.GetTeamPlanAsync(stabId, planId);
        // Задача могла прийти из этого же чата, но мимо плана (координатор завёл её руками)
        if (plan is null || !plan.Subtasks.Any(s => s.TaskId == task.Id)) return (null, null, null);
        return (session, team, plan);
    }

    // Волна закрывается, когда все её розданные под-задачи в Done. Дальше — по флагу авто:
    // либо следующая волна стартует сама (карточек согласования между волнами нет), либо
    // человек получает карточку «Волна N закрыта. Запустить следующую?».
    private async Task CloseWaveIfDoneAsync(Session session, SessionTeamImplement team, TeamImplementPlan plan,
        TaskItem closedTask)
    {
        // Ход-сводка координатору уходит ПОСЛЕ освобождения лока: запуск хода поднимает
        // процесс CLI (секунды), и держать на это время закрытие волны незачем.
        string? summaryTurn = null;
        string? summaryNote = null;
        var gate = _waveLocks.GetOrAdd(session.Id, _ => new SemaphoreSlim(1, 1));
        await gate.WaitAsync();
        try
        {
            // C1b1 доработка (R-C1b1 major, решение Александра — вариант «а»): final-задачу
            // штаб-фичи заводит сам штаб при закрытии последней волны. Проверка стоит ПЕРЕД
            // гардом закрытого уровня намеренно: для прод-фичи со всеми уже закрытыми волнами
            // тот же идемпотентный чек срабатывает на ближайшем событии задачи (сверка).
            var finalTask = await EnsureFinalTaskAsync(session, team, plan);

            // C1b1: волна ВЫЧИСЛЯЕТСЯ — уровень закрываемой волны берётся из графа `after`
            // (легаси-штаб — из номера Wave плана). C1b3 (дефект 5ebcfcdc): гейт —
            // ResolveWaveLevels (полный граф → уровни по `after`, иначе null → номера Wave
            // плана); тот же гейт, что у SelectWave и ComputedClosedLevel.
            var afterGraph = BuildAfterGraph(session, team.FeatureId, plan);
            var routeStageIds = GetRouteStageIds(team);
            var levels = ResolveWaveLevels(plan, afterGraph, routeStageIds);
            var closedSubtask = plan.Subtasks.FirstOrDefault(s => s.TaskId == closedTask.Id);
            var wave = closedSubtask is null ? 0
                : levels is not null && levels.TryGetValue(closedSubtask.Id, out var l) ? l : closedSubtask.Wave;
            // Гард закрытия (C1c, I5 — хранимой ClosedWave больше нет): идём дальше, только
            // если ЭТО завершение закрыло именно этот уровень — вычисленный закрытый уровень
            // (ComputedClosedLevel по графу `after`) совпал с закрываемым. Гард покрывает оба
            // прежних назначения:
            // • порядок колбэков: TaskCompleted стреляет на переход в Done
            //   (TaskManager.cs:1954), колбэки приходят из разных потоков — завершение
            //   более раннего уровня отклонится, пока не закрыт этот;
            // • повторный прямой вызов OnTeamTaskDoneAsync того же уровня: TaskCompleted
            //   на повторный переход не стреляет, а прямой вызов упрётся в тот же гард,
            //   пока уровень не поднят следующей раздачей.
            // Стадия между колбэками (блокер исполнителя → «ждёт решения») закрытию не
            // мешает: работа доделана, waitsHuman ниже решит, двигать ли конвейер.
            Func<string, bool> isTaskDone = id => _tasks.GetById(id)?.Status == TaskItemStatus.Done;
            // C1b3 (дефект 5ebcfcdc): неполный граф + план без номеров Wave (все ≤ 0 — парсер
            // плана даёт ≥ 1, так только ручная сборка): легаси-ветка молча считала бы всё
            // одним «нулевым» уровнем. Волну не закрываем — закрывать нечего, но и не молчим.
            if (levels is null && closedSubtask is not null && wave <= 0)
            {
                _log.LogInformation("Волна чата-штаба {SessionId} не закрывается по задаче {TaskId}: " +
                    "граф `after` неполон, а план без номеров Wave", session.Id, closedTask.Id);
                return;
            }
            if (wave == 0) return;
            if (ComputedClosedLevel(plan, isTaskDone, afterGraph, routeStageIds) != wave) return;

            int LevelOf(TeamImplementSubtask s) =>
                levels is not null && levels.TryGetValue(s.Id, out var lv) ? lv : s.Wave;
            var current = plan.Subtasks.Where(s => LevelOf(s) == wave && s.TaskId is not null).ToList();
            if (current.Count == 0) return;
            if (!current.All(s => IsDone(s.TaskId!))) return;

            // C1c (I5): закрывать нечего записывать — факт закрытия держат сами задачи
            // (все Done), а его вычисляет ComputedClosedLevel; бродкаст состояния не нужен,
            // состояние сессии не менялось.
            var hasNext = plan.Subtasks.Any(s => s.TaskId is null);
            var nextWave = hasNext ? plan.Subtasks.Where(s => s.TaskId is null).Min(s => LevelOf(s)) : (int?)null;
            _log.LogInformation("Волна {Wave} чата-штаба {SessionId} закрыта: {Count} задач, следующая — {Next}",
                wave, session.Id, current.Count, nextWave?.ToString() ?? "нет");

            // M2: закрытие волны — факт (работа доделана), а вот двигать конвейер дальше
            // поверх стадий, ждущих человека, нельзя: следующая волна затирала бы интервью,
            // гейт-карточка и «проверка» подменяли бы стадию, в которой человек как раз
            // отвечает. Дождёмся его — он вернёт практику в работу (кнопкой или сообщением).
            // C1c (I5): стадия — через единый читатель (проекция от фазы и фактов).
            var waitsHuman = TeamStageReader.Read(session.Id, team, _history, _run, _tasks, _log)
                is TeamImplementStage.Interview or TeamImplementStage.AwaitingDecision;
            if (waitsHuman)
                _log.LogInformation("Волна {Wave} чата-штаба {SessionId} закрыта, но конвейер стоит: " +
                    "практика ждёт человека", wave, session.Id);

            var started = false;
            if (waitsHuman)
            {
                // Ничего не двигаем: ни следующей волны, ни гейт-карточки, ни «проверки»
            }
            else if (hasNext && !team.Stopped && team.AutoWaves)
            {
                // Авто: следующая волна идёт сама. Зовём Core: лок волны уже наш,
                // повторный захват семафора здесь означал бы дедлок. Повод UserCommand:
                // авто-волны уже проверены здесь, гейта в раздаче не нужно.
                started = (await StartWaveCoreAsync(session, plan, TeamWaveTrigger.UserCommand)).Count > 0;
            }
            else if (hasNext && !team.Stopped)
            {
                // C1b3 (доработка по блокеру, решение Александра): человек в интервью или на
                // подтверждении плана решает план сам — авто-гейт-карточка «Запустить
                // следующую?» пришла бы поверх его собственного решения (вторая карточка в
                // ленте, конвейер мимо плана). Phase читается транзакцией — под тем же локом,
                // которым её пишут EnterInterviewAsync/RespondTeamEscalationAsync (I5: фаза —
                // единственное хранимое поле); публикация карточки ниже идёт под локом волны,
                // а гашение из TeamDecisionService берёт тот же лок — карточка-сирота между
                // проверкой и публикацией не остаётся.
                var phase = _run.WithTeamState(session.Id, t => t.Phase);
                if (phase is TeamImplementPhase.Interview or TeamImplementPhase.Confirming)
                    _log.LogInformation("Волна {Wave} чата-штаба {SessionId} закрыта, гейт-карточка не поднята: " +
                        "практика в фазе {Phase} (человек решает план)", wave, session.Id, phase);
                else
                    await RaiseWaveGateAsync(session, plan, wave, nextWave!.Value);
            }
            else if (!hasNext)
            {
                // Волны кончились — стадия проверки: сборка/тесты и итоговый отчёт.
                // C1c (I5): «проверка» даёт проекция (final/review-задача не Done,
                // правило 6) — в хранилище пишется только фаза.
                _run.WithTeamState(session.Id, t =>
                {
                    t.Phase = TeamImplementPhase.None;
                    return true;
                });
                await _dir.PersistAndBroadcastAsync(session.Id);
            }

            // Сводку волны публикует координатор — ему и уходит ход с фактами закрытия.
            // finalTaskId — id final-задачи, заведённой при закрытии последней волны: текст
            // хода не велит координатору заводить финал сам, он уже заведён (C1b1 доработка).
            summaryTurn = TeamImplementPrompts.WaveClosedTurn(wave, current.Count, current.Count,
                started, nextWave, finalTask?.Id);
            summaryNote = TeamStaffNotes.WaveClosed(wave);
        }
        finally { gate.Release(); }

        if (summaryTurn is not null)
            await _intake.SendOrEnqueueAsync(session.Id, summaryTurn,
                senderPersonaId: null, silent: true, suppressTasksExecute: true,
                staffNote: summaryNote);
    }

    // Автозавод final-задачи штаб-фичи (C1b1 доработка, R-C1b1 major, решение Александра —
    // вариант «а» — автомат): при закрытии ПОСЛЕДНЕЙ волны штаб сам заводит final-задачу —
    // правило 6 проекции (review/qa/final не Done → Checking) становится достижимым в проде,
    // и обработка конца хода (TeamTurnCompletionService) распознаёт завершение итерации.
    // Директива координатору не нужна: стадия не должна зависеть от того, вспомнит ли модель.
    //
    // «Последняя волна» вычисляется из задач, хранимого флага нет: в плане нет шагов без
    // задачи (все розданы) и все step-задачи фичи в Done. Чек идемпотентен и дешёв и стоит
    // ПЕРЕД гардом закрытого уровня — для прод-фичи со всеми уже закрытыми волнами тот же чек
    // срабатывает на ближайшем событии задачи (сверка).
    //
    // Идемпотентность (R-C1b1 c2): если у итерации уже есть final — новую не заводим.
    // Returned-final «закрыл» свою итерацию: новая нужна лишь после того, как закроется
    // волна, открытая позже неё — порядок по времени (создание последней final против
    // самого свежего закрытия step-задач), новое поле не вводится. Живая final (не Done
    // и не Returned) блокирует завод при любом порядке — дубль идущей проверки не создаётся.
    //
    // reviewOf — step-задачи, закрытые после последней final (первая итерация — все
    // step-задачи фичи): список собирается из реестра задач в момент создания, а не из
    // плана (план мог устареть/быть заменён). Исполнитель — персона стадии final маршрута
    // эпика: её подставляет TaskManager.ApplyWorkflowStage (нет персоны у стадии — без
    // personaId, в код не зашито). Координатор final не исполняет (I3).
    //
    // Возвращает final-задачу итерации (созданную или уже существующую) — id уходит в текст
    // хода координатору (WaveClosedTurn). null — final не заводился и заводить не нужно.
    private async Task<TaskItem?> EnsureFinalTaskAsync(Session session, SessionTeamImplement team,
        TeamImplementPlan plan)
    {
        if (team.FeatureId is not { } featureId) return null;
        var ownerId = session.OwnerId
            ?? (session.ProjectId is { } pid ? _projects.GetById(pid)?.OwnerId : null);
        if (ownerId is null) return null;

        var own = _tasks.GetBySourceSession(session.Id);
        var steps = own.Where(t => t.Role == TaskRoles.Step && t.FeatureId == featureId).ToList();
        // Не последняя волна: в плане ещё есть нерозданные шаги либо не все step-задачи в Done.
        if (steps.Count == 0 || plan.Subtasks.Any(s => s.TaskId is null)) return null;
        if (!steps.All(t => t.Status == TaskItemStatus.Done)) return null;

        var finals = own.Where(t => t.Role == TaskRoles.Final && t.FeatureId == featureId).ToList();
        // Живая final (не Done и не returned) — дубль идущей проверки не создаём.
        var live = finals.FirstOrDefault(f => f.Status != TaskItemStatus.Done
            && f.Verification?.Verdict != TaskVerdicts.Returned);
        if (live is not null) return live;
        // Временной порядок (Александр): final, созданная после последнего закрытия step-задач,
        // уже покрывает это закрытие — новая не нужна. Так Returned-final «закрывает» свою
        // итерацию: без новой волны (открытой позже неё) дубль не заведётся.
        var lastStepClosedAt = steps.Max(t => t.CompletedAt ?? t.UpdatedAt);
        if (finals.Any(f => f.CreatedAt > lastStepClosedAt)) return null;

        // reviewOf — шаги, закрытые после последней final; первая итерация — все шаги.
        // Пустой результат (границы времени совпали) — все шаги: финал без ревью хуже.
        DateTime? lastFinalAt = finals.Count == 0 ? null : finals.Max(f => f.CreatedAt);
        var reviewed = steps.Where(t => lastFinalAt is null
            || (t.CompletedAt ?? t.UpdatedAt) > lastFinalAt).Select(t => t.Id).ToList();
        if (reviewed.Count == 0) reviewed = [.. steps.Select(t => t.Id)];

        var final = _tasks.Create(session.ProjectId, ownerId, new CreateTaskRequest(
            Title: "Финальная проверка",
            Description: "Итоговая проверка итерации штаб-фичи: сборка/тесты и итог. "
                + "Заведена автоматически при закрытии последней волны.",
            // Дерево штаба — источником правды полем: чат-исполнитель стартует прямо в нём
            WorktreePath: session.WorktreePath,
            WorktreeBranch: session.WorktreeBranch,
            // Исполнитель — персона стадии final маршрута эпика: подставит
            // TaskManager.ApplyWorkflowStage (нет персоны у стадии — без personaId).
            // Координатор final не исполняет (I3).
            PersonaId: null,
            SourceSessionId: session.Id,
            CreatedByPersonaId: team.CoordinatorPersonaId ?? session.PersonaId,
            CreatedByActorUserId: session.CreatedByUserId ?? ownerId,
            FeatureId: featureId,
            Role: TaskRoles.Final,
            ReviewOf: reviewed,
            Labels: ["Командная реализация"]));
        await _broadcaster.ToTaskBoard(ownerId, final.ProjectId, new TaskChangedMessage("created", final));
        _log.LogInformation("Финальная проверка {TaskId} заведена автоматически при закрытии " +
            "последней волны чата-штаба {SessionId} (reviewOf: {Count})",
            final.Id, session.Id, reviewed.Count);
        return final;
    }

    // Снятие устаревших гейт-карточек волны человеческим решением по плану (C1b3 доработка,
    // блокер снят Александром): «Изменить остаток плана» — решение
    // человека О ПЛАНЕ, и после него карточка «Волна N закрыта. Запустить следующую?»
    // устарела. Гасим штатным путём ResolveEscalationAsync — тем же, каким гасится ответ
    // человека, — с явной причиной в карточке. Под локом волны: публикация карточки
    // закрытием волны и гашение не пересекаются, иначе карточка-сирота.
    internal async Task CloseStaleWaveGateCardsAsync(string sessionId, string reason)
    {
        var gate = _waveLocks.GetOrAdd(sessionId, _ => new SemaphoreSlim(1, 1));
        await gate.WaitAsync();
        try
        {
            foreach (var card in await _history.GetOpenTeamEscalationsAsync(sessionId))
            {
                if (card.Kind != TeamEscalationKind.WaveGate) continue;
                var resolved = await _sessions.ResolveEscalationAsync(
                    sessionId, card.Id, "planAction", reason);
                if (resolved is null) continue;
                _log.LogInformation("Гейт-карточка волны {Wave} чата-штаба {SessionId} снята " +
                    "решением по плану: {Reason}", card.Wave, sessionId, reason);
                // Карточка живёт в ленте — гашение рассылаем, иначе подпись «снята» не дойдёт
                await _sessions.BroadcastAsync(sessionId, new TeamEscalationMessage(card.Id,
                    card.Kind.ToWireToken(), card.Title, card.Details, card.Actions,
                    card.TaskId, card.Wave, Resolved: true, ChosenActionId: "planAction",
                    card.PersonaId, ResolutionNote: reason, TaskTitle: card.TaskTitle));
            }
        }
        finally { gate.Release(); }
    }

    // Гейт-карточка следующей волны при снятых авто-волнах: единая сборка для закрытия
    // волны (CloseWaveIfDoneAsync) и докрута по состоянию (StartWaveCoreAsync с trigger=
    // StateCatchUp, D1 ревью 2026-08-17) — текст и кнопки одни, где бы волна ни ждала
    // решения человека. «Запустить» на карточке идёт trigger=UserCommand и гейт не повторяет.
    // Дедуп (D4, приёмка круга 2): каждое сообщение человека при висящем гейте снова зовёт
    // докрут по состоянию — без проверки в ленте росли одинаковые открытые гейты (каждый со
    // своим уведомлением, push и счётчиком напоминаний). Открытый гейт той же закрытой волны
    // уже ждёт ответа: карточку не дублируем. C1c (I5): возвращать стадию нечем и незачем —
    // открытая решающая карточка сама ставит проекцию в «ждёт решения» (правило 1),
    // докрут не оставит практику «в волне» без идущей волны.
    private async Task RaiseWaveGateAsync(Session session, TeamImplementPlan plan, int closedWave, int nextWave)
    {
        if ((await _history.GetOpenTeamEscalationsAsync(session.Id))
            .Any(c => c.Kind == TeamEscalationKind.WaveGate && c.Wave == closedWave))
            return;
        await RaiseEscalationAsync(session, new TeamEscalation
        {
            Kind = TeamEscalationKind.WaveGate,
            Title = $"Волна {closedWave} закрыта. Запустить волну {nextWave}?",
            Details = $"Закрыто под-задач: {plan.Subtasks.Count(s => s.Wave == closedWave && s.TaskId is not null)}. " +
                      $"Осталось волн по плану: {plan.Subtasks.Where(s => s.TaskId is null).Select(s => s.Wave).Distinct().Count()}. " +
                      "Авто-волны сняты, поэтому следующая ждёт вашего решения.",
            Wave = closedWave,
            Actions = TeamEscalationActions.For(TeamEscalationKind.WaveGate),
        });
    }

    // Провал хода исполнителя (хук TaskExecutionService.TeamTaskFailed): одна перевыдача
    // с учётом причины, второй провал той же под-задачи — эскалация человеку.
    internal async Task OnTaskFailedAsync(TaskItem task)
    {
        var (session, team, plan) = await ResolveContextAsync(task);
        if (session is null || team is null || plan is null) return;
        var decision = await DecideReissueAsync(session, task);
        if (decision is not { Allowed: true, Subtask: { } subtask }) return;
        await LaunchReissueAsync(task, subtask);
    }

    // Решение «перевыдача или человек» — ОДНА точка для провала хода (OnTaskFailedAsync)
    // и кнопки человека (RestartWaveTaskAsync/RestartWaveAsync, этап 3). Защита от
    // дефектного шага (Э4): ровно одна перевыдача на под-задачу — потолок Attempts.
    // Суммарный бюджетный потолок перевыдач (RetriesUsed/MaxRetries) снят вместе с бюджетом
    // (фича «Снять бюджетные лимиты», 12.12.2026): он блокировал перевыдачу ДРУГИХ шагов
    // из-за чужих провалов — теперь потолок живёт на самом дефектном шаге. Отказ поднимает
    // карточку эскалации — как при провале хода: для человека это один и тот же случай
    // «работа по под-задаче не идёт», и кнопки те же.
    internal sealed record ReissueDecision(bool Allowed, string? Refusal, TeamImplementSubtask? Subtask);

    private async Task<ReissueDecision> DecideReissueAsync(Session session, TaskItem task)
    {
        if (session.TeamImplement is not { PlanCardId: { } planId } team)
            return new ReissueDecision(false, "под-задача не принадлежит плану практики", null);

        // Гонка ревью этапа 3: задача закрылась (или её удалили), пока вызов добирался
        // сюда — остановка исполнителя ждёт до 10 с, и закрывшаяся за это время задача
        // успевала получить «Повторная попытку» в описание и впустую списать Attempts.
        // Отказ без карточки эскалации: закрытая задача — не проблема.
        var current = _tasks.GetById(task.Id);
        if (current is null || current.Status == TaskItemStatus.Done)
            return new ReissueDecision(false, "задача уже закрыта", null);

        // m2 (второй проход Глеба): без лока и перечитывания два параллельных провала волны
        // брали каждый свой (возможно устаревший) снимок плана и потом целиком перезаписывали
        // его на диск (SavePlanCardAsync ниже) — последняя запись затирала Attempts++
        // соседа, и вместо одной перевыдачи выходило две. Держим тот же per-session семафор,
        // что раздача (StartWaveAsync/CloseWaveIfDoneAsync), и перечитываем план под ним.
        var gate = _waveLocks.GetOrAdd(session.Id, _ => new SemaphoreSlim(1, 1));
        await gate.WaitAsync();
        TeamImplementSubtask subtask;
        bool retry;
        try
        {
            var plan = await _history.GetTeamPlanAsync(session.Id, planId)
                       ?? throw new InvalidOperationException("План практики не найден");
            subtask = plan.Subtasks.FirstOrDefault(s => s.TaskId == task.Id)
                      ?? throw new InvalidOperationException("Под-задача не найдена в плане практики");

            // Решение «перевыдать или звать человека» и расход перевыдачи — одной транзакцией:
            // иначе два параллельных провала волны прошли бы проверку потолка вдвоём и оба
            // перевыдали работу сверх квоты.
            retry = _run.WithTeamState(session.Id, t =>
            {
                // Потолок дефектного шага: ровно одна перевыдача (Attempts), плюс гейт
                // «практика остановлена человеком». Суммарных бюджетных потолков больше нет.
                if (t.Stopped || subtask.Attempts >= 2) return false;
                subtask.Attempts++;
                // C1c (I5): отсечки сторожа не хранятся — его активность вычисляется
                // из UpdatedAt задач и ходов (BuildWaveSnapshot), перевыдача двигает её сама.
                return true;
            });

            if (retry)
            {
                // Перевыдача: тому же исполнителю, но с причиной прошлого провала в описании —
                // «повтори то же самое» без контекста провала обычно даёт тот же результат.
                // Счётчики уже израсходованы транзакцией выше. Сохраняем ПЕРЕЧИТАННЫЙ план —
                // запись отражает актуальное состояние соседних под-задач, а не устаревший снимок.
                await _history.SavePlanCardAsync(session.Id, new PlanCardWriteRequest(plan,
                    Resolved: false, Approved: null, SupersededBy: null));
                await _dir.PersistAndBroadcastAsync(session.Id);
            }
        }
        finally { gate.Release(); }

        if (retry) return new ReissueDecision(true, null, subtask);

        var refusal = subtask.Attempts >= 2
            ? "под-задача провалилась дважды — перевыдача не помогла"
            : "практика остановлена человеком";
        await RaiseEscalationAsync(session, new TeamEscalation
        {
            Kind = TeamEscalationKind.TaskFailed,
            Title = TeamImplementPrompts.EscalationTitle(TeamEscalationKind.TaskFailed, task.Title),
            Details = subtask.Attempts >= 2
                ? $"Под-задача «{task.Title}» провалилась дважды — перевыдача не помогла."
                : $"Под-задача «{task.Title}» провалилась, а перевыдать её нельзя: "
                  + "практика остановлена человеком.",
            TaskId = task.Id,
            Wave = subtask.Wave,
            Actions = TeamEscalationActions.For(TeamEscalationKind.TaskFailed),
        });
        return new ReissueDecision(false, refusal, subtask);
    }

    // Запуск перевыдачи: причина прошлого запуска дописывается в описание, исполнитель
    // стартует заново. humanNote — пояснение вместо причины провала, когда человек
    // перезапускает ЗАВИСШУЮ задачу (провала хода у неё не было). Ошибка запуска
    // возвращается текстом: фоновый хук её только логирует, а человеку она нужна видимой.
    private async Task<(bool Ok, string? Error)> LaunchReissueAsync(
        TaskItem task, TeamImplementSubtask subtask, string? humanNote = null)
    {
        // Гонка ревью этапа 3: задача закрылась, пока запуск добирался сюда (решение о
        // перевыдаче и запись плана — свои await'ы). Готовую работу не трогаем: ни
        // «Повторная попытка» в описании, ни запуск исполнителя поверх закрытого.
        var live = _tasks.GetById(task.Id);
        if (live is null || live.Status == TaskItemStatus.Done)
            return (false, "задача уже закрыта");
        task = live;
        var reason = humanNote ?? (string.IsNullOrWhiteSpace(task.ClaudeResult)
            ? "ход завершился ошибкой" : task.ClaudeResult);
        var updated = _tasks.Update(task.Id, new UpdateTaskRequest(
            Description: task.Description + "\n\n## Повторная попытка\n" +
                $"Прошлый запуск не довёл задачу до конца ({reason}). Разберись, что пошло не так, " +
                "и доведи работу до фактической проверки — «почти готово» не считается."));
        if (updated is null) return (false, "задача удалена");
        await _broadcaster.ToTaskBoard(updated.OwnerId!, updated.ProjectId, new TaskChangedMessage("updated", updated));

        if (_exec is null) return (true, null);
        try
        {
            await _exec.ExecuteAsync(updated, auto: true, actorUserId: TaskLaunchActor.For(updated));
            _log.LogInformation("Под-задача {TaskId} «{Title}» перевыдана (попытка {Attempt})",
                updated.Id, updated.Title, subtask.Attempts);
            return (true, null);
        }
        catch (Exception ex)
        {
            _log.LogError(ex, "Перевыдача под-задачи {TaskId} не удалась", updated.Id);
            return (false, ex.Message);
        }
    }

    // --- КР-наблюдаемость, этап 3: перезапуск задачи/волны человеком ---

    // Гейт повторных вызовов: перезапуск многошаговый (стоп исполнения → решение о
    // перевыдаче → запуск), второй параллельный вызов плодил бы дубли. Ключи —
    // "task:{taskId}" и "wave:{sessionId}".
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, byte> _restarts = new();

    // Тестовый стоп-кран: если установлен, перезапуск паркуется сразу после захвата гейта —
    // детерминированная проверка отказа повторного клика. В проде всегда null.
    internal TaskCompletionSource? TestHoldRestart;

    private async Task<bool> BeginRestartAsync(string key)
    {
        if (!_restarts.TryAdd(key, 0)) return false;
        if (TestHoldRestart is { } hold) await hold.Task;
        return true;
    }

    // Виден ли идущий перезапуск с этим ключом (тесты ждут true перед вторым вызовом)
    internal bool RestartInFlight(string key) => _restarts.ContainsKey(key);

    private void EndRestart(string key) => _restarts.TryRemove(key, out _);

    // Тишина задачи: время с последней активности — обновления задачи либо хода её чата
    // (живой прогон сюда не попадает: пока он идёт, гейт перезапуска отказывает раньше).
    private TimeSpan TaskQuiet(TaskItem task)
    {
        var last = task.UpdatedAt;
        if (task.LinkedSessionId is { } sid && _dir.Get(sid) is { } s && s.UpdatedAt > last)
            last = s.UpdatedAt;
        return DateTime.UtcNow - last;
    }

    // Занят ли чат-исполнитель задачи (статус хода/карточки; «занят» шире «живого прогона»:
    // зависший Working без процесса тоже занят — и его надо реанимировать перед перевыдачей)
    private bool IsExecutorBusy(TaskItem task) =>
        task.LinkedSessionId is { } sid
        && _dir.Get(sid) is { Status: SessionStatus.Starting or SessionStatus.Working or SessionStatus.Waiting };

    // Занят ли исполнитель задачи по id: задачу могли удалить за окно ожидания останова
    // (NRE ревью этапа 3) — удалённая задача занятым исполнителем не считается
    internal bool ExecutorBusyById(string taskId) =>
        _tasks.GetById(taskId) is { } t && IsExecutorBusy(t);

    // Дождаться, пока чат-исполнитель перестанет числиться занятым после Interrupt:
    // статус убирается асинхронно (реанимация зависшего / финализация убитого прогона),
    // а перевыдача сразу после стопа упиралась бы в гейт «по задаче уже работает сессия».
    // Вернёт false, если исполнитель не встал за ExecutorIdleTimeout. Молчать в этом
    // случае нельзя (фикс-волна 4 team-blocker-honest): именно тогда «исполнитель получит
    // отбой» снова становится неправдой — штаб идёт дальше, а ход ещё правит общее дерево,
    // и без записи в лог узнать об этом неоткуда.
    private async Task<bool> WaitExecutorIdleAsync(Func<bool> busy, string what)
    {
        var deadline = DateTime.UtcNow + ExecutorIdleTimeout;
        while (busy())
        {
            if (DateTime.UtcNow >= deadline)
            {
                _log.LogWarning(
                    "Исполнитель не встал за {Timeout} после прерывания ({What}) — идём дальше, " +
                    "ход может ещё править файлы общего worktree",
                    ExecutorIdleTimeout, what);
                return false;
            }
            await Task.Delay(ExecutorIdlePollInterval);
        }
        return true;
    }

    // Перезапуск одной под-задачи — строка задачи в поповере (этап 3). Тот же путь перевыдачи,
    // что у провала хода. Гейт: задача завершена → отказ; живое исполнение с недавней
    // активностью → отказ с объяснением; провалена, не стартовала или молчит дольше
    // StalledMinutes → перевыдача (зависшее исполнение перед этим останавливаем).
    public sealed record TaskRestartResult(string Outcome, string Message);

    public async Task<TaskRestartResult> RestartWaveTaskAsync(Session session, string taskId)
    {
        if (session.TeamImplement is null)
            throw new InvalidOperationException("Режим «Командная реализация» выключен");
        var task = _tasks.GetById(taskId)
                   ?? throw new InvalidOperationException("Задача не найдена");
        if (task.SourceSessionId != session.Id)
            throw new InvalidOperationException("Задача не относится к этой практике");
        if (task.Status == TaskItemStatus.Done)
            throw new InvalidOperationException("Задача уже завершена — перезапуск не нужен");
        if (!await BeginRestartAsync("task:" + taskId))
            throw new InvalidOperationException("Задача уже перезапускается — дождитесь результата");
        try
        {
            // Живой прогон CLI (или ход, вот-вот стартующий) с недавней активностью — это
            // работа, а не зависание: тот же порог тишины, что у пульса волны
            if (task.LinkedSessionId is { } sid && _run.HasLiveTurn(sid))
            {
                var quiet = TaskQuiet(task);
                if (quiet < _stalledThreshold)
                    throw new InvalidOperationException(
                        $"Задачу выполняет исполнитель — {(int)quiet.TotalMinutes} мин назад была активность. " +
                        "Дождитесь результата или остановите его чат кнопкой «Стоп»");
            }

            // Исполнение, числящееся занятым, прибираем: зависший статус реанимируется,
            // живой зависший прогон убивается — иначе перевыдача упрётся в гейт задачи
            if (IsExecutorBusy(task) && task.LinkedSessionId is { } linkedId)
            {
                Intake.InterruptTurn(linkedId);
                await WaitExecutorIdleAsync(() => IsExecutorBusy(task), $"перезапуск задачи {taskId}");
            }

            // Перепроверка перед перевыдачей (гонка ревью этапа 3): исполнитель мог
            // закрыть задачу, пока мы его останавливали (окно до 10 с). Отказ тем же
            // текстом, что и входной гейт, — без расхода Attempts
            var recheck = _tasks.GetById(taskId);
            if (recheck is null || recheck.Status == TaskItemStatus.Done)
                throw new InvalidOperationException("Задача уже завершена — перезапуск не нужен");

            var decision = await DecideReissueAsync(session, recheck);
            if (decision is not { Allowed: true, Subtask: { } subtask })
                return new TaskRestartResult("escalated",
                    $"Перевыдача не разрешена: {decision.Refusal}. Карточка с решением — в ленте штаба");
            var launch = await LaunchReissueAsync(task, subtask,
                humanNote: task.ClaudeResult == "error"
                    ? null : "исполнение не подавало признаков жизни и было остановлено");
            return launch.Ok
                ? new TaskRestartResult("reissued",
                    $"Задача перевыдана (попытка {subtask.Attempts}) — исполнитель стартует заново")
                : new TaskRestartResult("failed", $"Перевыдача не запустилась: {launch.Error}");
        }
        finally { EndRestart("task:" + taskId); }
    }

    // Перезапуск волны при зависании (этап 3): пере-раздача НЕсделанного — под-задачи в Done
    // не трогаем ни при каких условиях. Живые исполнения не перезаписываем молча: предупреждаем
    // списком и ждём подтверждения (confirm). Решение и расход — тем же путём, что перевыдача
    // после провала: потолок Attempts на под-задаче.
    public sealed record WaveRestartResult(
        bool RequiresConfirm, IReadOnlyList<string> LiveTasks,
        int Reissued, int Escalated, int Failed, string Message);

    public async Task<WaveRestartResult> RestartWaveAsync(Session session, bool confirm)
    {
        if (session.TeamImplement is not { PlanCardId: { } planId } team)
            throw new InvalidOperationException("Волна не идёт — перезапускать нечего");
        // Снапшот-гейт как у поповера: стадия обязана быть Wave/Checking, иначе кнопки нет
        if (BuildWaveSnapshot(session) is not { } snap)
            throw new InvalidOperationException("Волна не идёт — перезапускать нечего");
        // C1b1: номер текущей волны — вычисленный (WaveView); C1c: хранимого номера нет.
        var view = WaveView(session, team);
        if (view.Wave == 0)
            throw new InvalidOperationException("Волна не идёт — перезапускать нечего");
        if (!await BeginRestartAsync("wave:" + session.Id))
            throw new InvalidOperationException("Волна уже перезапускается — дождитесь результата");
        try
        {
            var plan = await _history.GetTeamPlanAsync(session.Id, planId)
                       ?? throw new InvalidOperationException("План практики не найден");

            // Несделанное текущей волны: розданные под-задачи не в Done
            var undone = view.Tasks.Where(t => t.Status != TaskItemStatus.Done).ToList();
            if (undone.Count == 0)
                return new WaveRestartResult(false, [], 0, 0, 0,
                    "Незакрытых задач в волне нет — перезапускать нечего");

            // Живые исполнения: чат-исполнитель числится занятым. Перезапуск остановит их —
            // предупреждаем и ждём подтверждения. Живая на вид волна (пульс alive/quiet)
            // без подтверждения тоже не перезапускается: состояние могло измениться после
            // открытия поповера
            var live = undone
                .Where(IsExecutorBusy)
                .Select(t => t.Title).ToList();
            if (!confirm && (live.Count > 0 || snap.Liveness is WaveLiveness.Alive or WaveLiveness.Quiet))
            {
                var who = live.Count > 0
                    ? "Ещё работают исполнения: " + string.Join(", ", live.Select(t => $"«{t}»")) + ". "
                    : "Волна выглядит живой — возможно, работа идёт. ";
                return new WaveRestartResult(true, live, 0, 0, 0,
                    who + "Перезапуск остановит их и выдаст незакрытые задачи заново. Закрытые задачи не пострадают");
            }

            // Подтверждено (или зависло без живых): занятые исполнения прибираем, затем
            // перевыдаём каждую незакрытую под-задачу
            foreach (var t in undone)
            {
                if (!IsExecutorBusy(t)) continue;
                Intake.InterruptTurn(t.LinkedSessionId!);
                await WaitExecutorIdleAsync(() => ExecutorBusyById(t.Id), $"перезапуск волны, задача {t.Id}");
            }

            var reissued = 0;
            var escalated = 0;
            var failed = 0;
            foreach (var t in undone)
            {
                // Перечитываем и пропуск закрывшегося (гонка ревью этапа 3): остановка
                // соседних исполнителей ждёт до 10 с на каждого, и закрывшаяся за это
                // время задача не должна получать ни «Повторную попытку», ни расход
                // Attempts/бюджета, ни счётчик эскалаций
                var task = _tasks.GetById(t.Id);
                if (task is null || task.Status == TaskItemStatus.Done) continue;
                var decision = await DecideReissueAsync(session, task);
                if (decision is not { Allowed: true, Subtask: { } subtask }) { escalated++; continue; }
                var launch = await LaunchReissueAsync(task, subtask,
                    humanNote: task.ClaudeResult == "error"
                        ? null : "исполнение не подавало признаков жизни и было остановлено");
                if (launch.Ok) reissued++; else failed++;
            }

            // C1c (I5): отсечки сторожа не хранятся — перезапуск двигает UpdatedAt
            // перевыданных задач, и вычисленная активность волны обновляется сама.

            var parts = new List<string> { $"перевыдано задач: {reissued}" };
            if (escalated > 0) parts.Add($"перевыдача не разрешена: {escalated} (карточки — в ленте штаба)");
            if (failed > 0) parts.Add($"не запустилось: {failed}");
            return new WaveRestartResult(false, [], reissued, escalated, failed,
                "Волна перезапущена — " + string.Join(", ", parts) + ". Закрытые задачи не тронуты");
        }
        finally { EndRestart("wave:" + session.Id); }
    }

    // ADR-043 §4 (шаг C2C3): карточку таймаута волны собирает единый будильник штаб-фичи
    // (AlarmTickAsync); прежний сторож зависших волн удалён (решение архитектора, дефект 823e0f41).
    private TeamEscalation BuildWaveStalledCard((int Wave, int Planned, List<TaskItem> Tasks) view,
        List<TaskItem> stalled)
    {
        return new TeamEscalation
        {
            Kind = TeamEscalationKind.WaveStalled,
            Title = TeamImplementPrompts.EscalationTitle(TeamEscalationKind.WaveStalled,
                stalled.FirstOrDefault()?.Title ?? $"волна {view.Wave}"),
            Details = $"Волна {view.Wave} идёт дольше {_waveTimeout.TotalMinutes:0} минут и не закрывается. " +
                      (stalled.Count > 0
                          ? "Молчат задачи: " + string.Join(", ", stalled.Select(t => $"«{t.Title}»")) + "."
                          : "Незакрытых задач волны не видно — возможно, они удалены."),
            // D3 (приёмка круга 2): «Снять» работает только с TaskId, а он честен лишь когда
            // молчит РОВНО ОДНА под-задача — иначе кнопка сняла бы первую попавшую, а не ту,
            // что выбрал человек. При нескольких (или ни одной) молчащих берём набор без «Снять».
            TaskId = stalled.Count == 1 ? stalled[0].Id : null,
            Wave = view.Wave,
            Actions = stalled.Count == 1
                ? TeamEscalationActions.For(TeamEscalationKind.WaveStalled)
                : TeamEscalationActions.WithoutDrop(),
        };
    }

    // ADR-043 §4 (шаг C2C3, доработка R-C2C3): единый будильник штаб-фичи — движок пробуждает
    // конвейер на тике сторожа фичи (FeatureWatchService), когда общий срок будильника вышел
    // (минимум из порога простоя и срока ожидания по маркеру <waiting>). Стадия Wave: таймаут
    // волны — активная волна молчит дольше TeamImplement:WaveTimeoutMinutes от последней
    // активности волны (BuildWaveSnapshot.LastActivityAt — задачи + ходы детей + живой прогон)
    // — карточка WaveStalled; выпуск карточки и перевод практики в «ждёт решения» — под локом
    // волны (одна карточка при параллельных тиках). Ветки «мёртвая зона» (волна закрыта,
    // следующая раздаваема) и сторожа зависших волн больше нет:
    // при вычисляемой стадии мёртвая зона недостижима (дефект 823e0f41, решение — удалить),
    // раздача следующей волны — зона StartWaveAsync и закрытия волны, а стоящий без работы
    // конвейер покрывает общее напоминание будильника и карточка FeatureStalled.
    // true — движок взял пробуждение (Mine), false — движку нечего делать (NotMine → напоминание).
    internal async Task<bool> AlarmTickAsync(Session session, DateTime now)
    {
        var team = session.TeamImplement!;
        // M2: движок не двигает конвейер поверх стадий, ждущих человека (интервью, подтверждение
        // плана, «ждёт решения») — тот же гард, что у раздачи внутри StartWaveCoreAsync.
        var stage = TeamStageReader.Read(session.Id, team, _history, _run, _tasks, _log);
        if (stage != TeamImplementStage.Wave) return false;
        var snap = BuildWaveSnapshot(session, _dir.ListChildren(session.Id));
        if (snap is null) return false;

        // Таймаут волны: активная волна молчит дольше _waveTimeout от последней активности.
        if (now - snap.LastActivityAt < _waveTimeout) return false;
        // Выпуск карточки и перевод практики в «ждёт решения» — под локом волны: параллельные
        // тики будильника не должны выпустить две карточки одной зависшей волны.
        var gate = _waveLocks.GetOrAdd(session.Id, _ => new SemaphoreSlim(1, 1));
        await gate.WaitAsync();
        try
        {
            // Состояние перечитывается под локом волны непосредственно перед публикацией:
            // параллельный тик успел выпустить карточку — стадия перешла в AwaitingDecision
            // (правило 1 проекции), вторая карточка была бы дублем.
            if (TeamStageReader.Read(session.Id, team, _history, _run, _tasks, _log)
                    != TeamImplementStage.Wave) return false;
            var stalled = snap.WaveTasks.Where(t => t.Status != TaskItemStatus.Done).ToList();
            await RaiseEscalationAsync(session, BuildWaveStalledCard(
                (snap.WaveNumber, snap.PlannedWaves, [.. snap.WaveTasks]), stalled));
            _log.LogWarning("Волна {Wave} штаб-фичи {SessionId} не двигается дольше таймаута — карточка будильника",
                snap.WaveNumber, session.Id);
            return true;
        }
        finally { gate.Release(); }
    }

    // Вычисленный вид волны (C1b1 → C1c): номер текущей волны, плановое число волн и задачи
    // волны — из графа `after` step-задач фичи (уровень = глубина в графе). Легаси-штаб
    // (FeatureId null) или фича ещё без step-задач — вычисленного источника нет: нули
    // (то же определение, что у TeamStageReader.ReadWave; легаси-штаб до первой вводной
    // в Idle, волна ему не показывается).
    // Читатель волны: только чтение, ни одной записи.
    private (int Wave, int Planned, List<TaskItem> Tasks) WaveView(Session session, SessionTeamImplement team)
    {
        if (team.FeatureId is not { } featureId) return (0, 0, []);
        var steps = _tasks.GetBySourceSession(session.Id)
            .Where(t => t.Role == TaskRoles.Step && t.FeatureId == featureId).ToList();
        if (steps.Count == 0) return (0, 0, []);
        var graph = new Dictionary<string, IReadOnlyList<string>>(StringComparer.Ordinal);
        foreach (var s in steps)
            graph[s.StepRef ?? s.Id] = s.Stage?.After ?? [];
        var levels = ComputeWaveLevels(graph);
        int LevelOf(TaskItem t) => levels.TryGetValue(t.StepRef ?? t.Id, out var l) ? l : 1;
        var active = steps.Where(t => t.Status != TaskItemStatus.Done).ToList();
        // Текущая волна — минимальный уровень среди незакрытых; всё закрыто (проверка) —
        // максимальный розданный уровень.
        var wave = active.Count > 0 ? active.Min(LevelOf) : steps.Max(LevelOf);
        return (wave, levels.Values.Distinct().Count(), [.. steps.Where(t => LevelOf(t) == wave)]);
    }

    // --- Пульс волны (КР-наблюдаемость, этап 1) ---

    // Снимок состояния волны: поля пульса (TeamWavePulseMessage) + задачи и пороги
    // для REST-снапшота поповера. Собирается ОДНИМ методом для обоих потребителей —
    // живой пульс и REST обязаны показывать одно и то же.
    internal sealed record WaveSnapshot(
        TeamImplementStage Stage,
        int WaveNumber,
        int PlannedWaves,
        int TasksActive,
        int TasksTotal,
        DateTime LastActivityAt,
        long QuietSeconds,
        WaveLiveness Liveness,
        IReadOnlyList<TaskItem> WaveTasks,
        int QuietMinutes,
        int StalledMinutes);

    // Составить снапшот текущей волны. null — пульса нет: режим выключен либо стадия
    // не в работе (Wave/Checking) — интервью и «ждёт решения» человек видит карточками,
    // пульс там добавил бы шум. Дочерние чаты-исполнители собирает вызывающий: тику
    // дешевле один проход по всем чатам на весь тик (SendWavePulsesAsync), одиночному
    // вызову (REST-снапшот) дешевле достать их самому.
    internal WaveSnapshot? BuildWaveSnapshot(Session session) =>
        BuildWaveSnapshot(session, _dir.ListChildren(session.Id));

    internal WaveSnapshot? BuildWaveSnapshot(Session session, IEnumerable<TeamSessionInfo> childSessions)
    {
        if (session.TeamImplement is not { } team) return null;
        // C1b1: стадия — через единый читатель; номер и плановое число волн — вычисленные
        // (WaveView); C1c: хранимых номера и планового числа нет.
        var stage = TeamStageReader.Read(session.Id, team, _history, _run, _tasks, _log);
        if (stage is not (TeamImplementStage.Wave or TeamImplementStage.Checking)) return null;

        var children = childSessions as IReadOnlyList<TeamSessionInfo> ?? childSessions.ToList();
        var view = WaveView(session, team);
        var waveTasks = view.Tasks;
        var now = DateTime.UtcNow;
        // Последняя активность волны: старт/закрытие/перевыдача её задач (их UpdatedAt —
        // TaskManager.Update двигает) плюс ходы дочерних чатов-исполнителей (ParentSessionId
        // вычисляется из Task.SourceSessionId). Max по всем точкам: двигалась ЛЮБАЯ часть
        // волны — волна жива. C1b1: якорь — UpdatedAt чата (C1c: отсечек сторожа нет): активность
        // берётся из задач и ходов, отсечки сторожа в расчёте не участвуют.
        // Живой прогон CLI — активность «сейчас»: все UpdatedAt-якоря двигаются только на
        // границах ходов (ApplyStatusAsync), и пока ход идёт, они статичны — честная
        // 35-минутная сборка исполнителя или длинный ход финальной проверки (Checking)
        // считался бы «зависло». Прогон может идти и в самом штабе, и у ребёнка-исполнителя
        // — смотрим обоих. C1b1: UpdatedAt чата — только запасной якорь (волна без задач):
        // активность волны берётся из задач и ходов, а не из отсечек сторожа.
        var anchors = waveTasks.Select(t => t.UpdatedAt)
            .Concat(children.Select(s => s.UpdatedAt))
            .ToList();
        if (anchors.Count == 0) anchors.Add(session.UpdatedAt);
        if (_run.HasLiveTurn(session.Id) || children.Any(c => _run.HasLiveTurn(c.Id)))
            anchors.Add(now);
        var lastActivityAt = anchors.Max();
        var quiet = now - lastActivityAt;

        var liveness = ClassifyLiveness(session, quiet);
        return new WaveSnapshot(
            Stage: stage,
            WaveNumber: view.Wave,
            PlannedWaves: view.Planned,
            TasksActive: waveTasks.Count(t => t.Status != TaskItemStatus.Done),
            TasksTotal: waveTasks.Count,
            LastActivityAt: lastActivityAt,
            QuietSeconds: Math.Max(0, (long)quiet.TotalSeconds),
            Liveness: liveness,
            WaveTasks: waveTasks.OrderBy(t => t.CreatedAt).ToList(),
            QuietMinutes: (int)_quietThreshold.TotalMinutes,
            StalledMinutes: (int)_stalledThreshold.TotalMinutes);
    }

    // Классификация живости. dead приоритетнее тишины: «штаб Working без живого прогона»
    // не зависит от quietSeconds и значит большее — обвал, а не пауза.
    private WaveLiveness ClassifyLiveness(Session session, TimeSpan quiet) =>
        session.Status is SessionStatus.Working or SessionStatus.Waiting
            && !_run.HasLiveTurn(session.Id)
            ? WaveLiveness.Dead
        : quiet > _stalledThreshold ? WaveLiveness.Stalled
        : quiet > _quietThreshold ? WaveLiveness.Quiet
        : WaveLiveness.Alive;

    internal static string LivenessToken(WaveLiveness liveness) => liveness switch
    {
        WaveLiveness.Quiet => "quiet",
        WaveLiveness.Dead => "dead",
        WaveLiveness.Stalled => "stalled",
        _ => "alive",
    };

    // Пульс всех живых волн (TeamWaveWatchdog, тот же тик раз в минуту): снапшот уходит
    // ТОЛЬКО в session-группу штаба — прямо в хаб, минуя историю и Session.UpdatedAt
    // (эфемерное событие, см. TeamWavePulseMessage). Порядок в тике: после проверки
    // зависаний — эскалация могла сменить стадию, и пульс должен честно замолчать.
    // Шлём каждый тик без дедупа: quietSeconds растёт ежеминутно, «изменения» есть
    // всегда, а дедуп — лишнее состояние; рассылка в одну пустую группу без зрителей
    // стоит копейки.
    public async Task SendWavePulsesAsync()
    {
        // Дети всех штабов — одним проходом на тик: собирать их внутри каждого снапшота
        // значило бы полный перебор чатов на каждый штаб (O(N×M), растёт с числом чатов).
        // ParentSessionId вычисляемый, поэтому фильтр живёт в реализации шва-каталога.
        var childrenByParent = _dir.ChildrenByParent();
        foreach (var session in _sessions.GetTeamImplementSessions())
        {
            try
            {
                if (BuildWaveSnapshot(session, childrenByParent[session.Id]) is not { } snap) continue;
                var msg = new Protocol.TeamWavePulseMessage(
                    Stage: snap.Stage.ToWireToken(),
                    WaveNumber: snap.WaveNumber,
                    PlannedWaves: snap.PlannedWaves,
                    TasksActive: snap.TasksActive,
                    TasksTotal: snap.TasksTotal,
                    LastActivityAt: snap.LastActivityAt,
                    QuietSeconds: snap.QuietSeconds,
                    Liveness: LivenessToken(snap.Liveness))
                    with { SessionId = session.Id };
                await _broadcaster.ToSession(session.Id, msg);
            }
            catch (Exception ex)
            {
                _log.LogError(ex, "Пульс волны чата-штаба {SessionId} не отправлен", session.Id);
            }
        }
    }

    // --- Повторные напоминания о висящей карточке ---

    // Первое напоминание — через час после публикации карточки, второе — через четыре часа
    // после первого. Максимум два на карточку: навязчивость хуже пропущенного сигнала.
    private static readonly TimeSpan FirstReminderAfter = TimeSpan.FromHours(1);
    private static readonly TimeSpan NextReminderAfter = TimeSpan.FromHours(4);
    private const int MaxReminders = 2;

    // Сторож ожидающих карточек (TeamWaveWatchdog, тот же тик, что и у зависших волн):
    // открытая карточка без ответа дольше порога — повторить уведомление. Первый оклик
    // уходил один раз, и пропущенная ночью карточка оставляла практику стоять до утра —
    // «молчаливых пауз не бывает» и здесь. Счётчик напоминаний живёт на карточке в истории
    // и переживает рестарт сервера.
    public async Task CheckAwaitingEscalationsAsync()
    {
        foreach (var session in _sessions.GetTeamImplementSessions())
        {
            if (session.TeamImplement is not { } team) continue;
            // Человек прямо сейчас в этом чате — он и так видит карточку в ленте
            if (_run.HasViewers(session.Id)) continue;

            // Адресат — по приватности чата (S2d-4f): приватный штаб — только автор
            var ownerId = ChatNotificationAudience.OwnerOf(_sessions, session);
            if (ownerId is null || _notif is null) continue;

            // C1b1: стадия — через единый читатель (штаб-фича — проекция, легаси — Stage).
            var stage = TeamStageReader.Read(session.Id, team, _history, _run, _tasks, _log);
            foreach (var card in await _history.GetOpenTeamEscalationsAsync(session.Id))
            {
                if (!AwaitsHuman(card, stage)) continue;
                if (card.RemindersSent >= MaxReminders) continue;
                // Порог первого напоминания — от публикации карточки, второго — от первого
                var anchor = card.RemindersSent == 0 ? card.CreatedAt : card.LastReminderAt ?? card.CreatedAt;
                var threshold = card.RemindersSent == 0 ? FirstReminderAfter : NextReminderAfter;
                if (DateTime.UtcNow - anchor < threshold) continue;

                var hours = (int)Math.Floor((DateTime.UtcNow - card.CreatedAt).TotalHours);
                var authorId = card.PersonaId ?? team.CoordinatorPersonaId ?? session.PersonaId;
                // Push — по тем же правилам, что у первого уведомления (только когда человека
                // нет в чате); зрителей мы выше отсекли, поэтому здесь он всегда уходит
                await _notif.SendNotificationMessageAsync(ownerId, new Protocol.NotificationMessage(
                    Title: TeamImplementPrompts.ReminderTitle(PersonaName(authorId, session)),
                    Body: TeamImplementPrompts.ReminderBody(card.Title, hours),
                    Url: ChatUrl(session),
                    Kind: "claude",
                    TaskId: card.TaskId,
                    ProjectId: session.ProjectId,
                    PersonaId: authorId,
                    Tag: "Командная реализация") { SessionId = session.Id }, sendPush: true);
                await _history.MarkTeamEscalationRemindedAsync(session.Id, card.Id);
                _log.LogInformation("Напоминание {Number} о карточке «{Title}» чата-штаба {SessionId} отправлено",
                    card.RemindersSent + 1, card.Title, session.Id);
            }
        }
    }

    // Карточка ждёт действия человека: не информационная (добавочная волна не ждёт клика)
    // и стадия режима всё ещё стоит в ожидании её ответа (тупик с уточнениями держит
    // интервью, остальные карточки — «ждёт решения»). Ответ сообщением возвращает стадию
    // в работу, НЕ гася карточку (ResumeTeamFromDecisionOnUserInput), и по такой
    // «карточке-призраку» будить нельзя.
    private static bool AwaitsHuman(TeamEscalation card, TeamImplementStage stage) =>
        !card.Kind.IsInformational()
        && (card.Kind != TeamEscalationKind.NeedsClarification
            ? stage == TeamImplementStage.AwaitingDecision
            : stage == TeamImplementStage.Interview);

    // Единая точка остановки: карточка в ленте + уведомление, а если человека нет в чате —
    // ещё и web push. Молчаливых остановок в режиме быть не должно.
    public async Task RaiseEscalationAsync(Session session, TeamEscalation escalation)
    {
        await _history.PublishTeamEscalationAsync(session.Id, escalation);

        // Адресат — по приватности чата (S2d-4f): приватный штаб — только автор
        var ownerId = ChatNotificationAudience.OwnerOf(_sessions, session);
        if (ownerId is null || _notif is null) return;

        // Push — только когда человека нет в этом чате: он и так видит карточку в ленте
        var away = !_run.HasViewers(session.Id);
        var authorId = escalation.PersonaId
            ?? session.TeamImplement?.CoordinatorPersonaId ?? session.PersonaId;
        // Заголовок от имени персоны (Э8) и по виду карточки: остановка, гейт волны и
        // вопросы различаются уже в списке уведомлений. Обезличенное «Команда ждёт…»
        // остаётся фолбэком, когда персоны у штаба нет.
        await _notif.SendNotificationMessageAsync(ownerId, new Protocol.NotificationMessage(
            Title: TeamImplementPrompts.WaitingTitle(PersonaName(authorId, session), escalation.Kind),
            Body: escalation.Title,
            Url: ChatUrl(session),
            Kind: "claude",
            TaskId: escalation.TaskId,
            ProjectId: session.ProjectId,
            PersonaId: authorId,
            // SessionId — унаследованное init-свойство базы ServerMessage, не параметр
            // конструктора: задаётся инициализатором (см. NotificationService и др.)
            Tag: "Командная реализация") { SessionId = session.Id }, sendPush: away);
    }

    // Вопрос интервью ждёт человека (Э8): ASK-карточка в ленте штаба — та же ситуация, что
    // permission-запрос у исполнителя задачи, поэтому и обвязка та же (ср.
    // TaskExecutionService.BuildWaitingNotification): уведомление всегда, push — когда
    // человека нет в чате. Иначе интервью молча ждало бы ответа, а «молчаливых пауз не бывает».
    internal async Task OnStabQuestionAsync(Session session)
    {
        if (_notif is null) return;
        // Адресат — по приватности чата (S2d-4f): приватный штаб — только автор
        var ownerId = ChatNotificationAudience.OwnerOf(_sessions, session);
        if (ownerId is null) return;

        var authorId = session.TeamImplement?.CoordinatorPersonaId ?? session.PersonaId;
        await _notif.SendNotificationMessageAsync(ownerId, new Protocol.NotificationMessage(
            // Вопрос интервью — тот же текст, что у карточки тупика с уточнениями
            Title: TeamImplementPrompts.WaitingTitle(PersonaName(authorId, session),
                TeamEscalationKind.NeedsClarification),
            Body: TeamImplementPrompts.QuestionNotificationBody,
            Url: ChatUrl(session),
            Kind: "claude",
            ProjectId: session.ProjectId,
            PersonaId: authorId,
            Tag: "Командная реализация") { SessionId = session.Id }, sendPush: !_run.HasViewers(session.Id));
    }

    private static string ChatUrl(Session session) => string.IsNullOrEmpty(session.ProjectId)
        ? $"/chats/{session.Id}"
        : $"/project/{session.ProjectId}/chat/{session.Id}";

    // Имя персоны для текста уведомления (S2d-4g). Скоуп поиска — владелец сессии
    // (ResolveOwnerId), а НЕ адресат уведомления: персона принадлежит владельцу проекта,
    // а в приватном штабе адресат — автор чата; поиск по адресату терял имя координатора
    // и заголовок деградировал до обезличенного. null — персоны нет, реестр не передан
    // или персона удалена: текст деградирует до обезличенного.
    private string? PersonaName(string? personaId, Session session) =>
        personaId is not null && _sessions.ResolveOwnerId(session) is { } scopeId
        && _personas.Get(personaId, scopeId) is { } p ? p.Name : null;

    private bool IsDone(string taskId) => _tasks.GetById(taskId)?.Status == TaskItemStatus.Done;
}
