using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Tasks.Journal;

namespace ClaudeHomeServer.Services.Tasks.Projector;

// Агрегат фичи: собирает <see cref="FeatureRun"/> из задач трекера (разрез §3: «чистая функция
// в вертикали Tasks», от сессий нужны только поля задачи — нового шва нет).
//
// <see cref="Build"/> — чистое ядро (эпик + дочерние → конвейер), на нём золотые тесты.
// <see cref="Project"/>/<see cref="ProjectAll"/>/<see cref="ProjectForSession"/> — обёртки над
// <see cref="TaskManager"/> для REST: без второго источника правды, только выборка задач.
public sealed class FeatureProjector(TaskManager tasks, FeatureStartStore? starts = null)
{
    // W4-ANB (разрез §4, решение Андрея 24.10): порог «тихо» — 24 часа без активности. Та же
    // длительность, что у NudgeWindow сторожа зависшего исполнителя (TaskExecutionService):
    // страница и уведомления не расходятся. Порог константа, не конфиг: это решение продукта,
    // а не настройка машины.
    internal static readonly TimeSpan QuietThreshold = TimeSpan.FromHours(24);

    // Чистая проекция: эпик + ВСЕ задачи фичи (эпик + дочерние) → конвейер.
    // featureTasks — в порядке, в котором их отдал вызывающий (фикстура/трекер): шаги/ревью/
    // проверки сохраняют этот порядок, финал/мерж берутся как последние по этому порядку.
    // now — «сейчас» для длительностей идущих задач (null = DateTime.UtcNow); тесты фиксируют.
    // Выход — облегчённые копии задач (Slim, контракт master для списков/ответа:
    // Project/ProjectAll/ProjectForSession/BuildIndexCore). Полный (необлегчённый) run —
    // BuildCore: страница фичи (GetFeature) считает на нём ленту событий (BuildEvents:
    // reason вердикта = Verification.Notes, который Slim обнуляет) и облегчает run для ответа.
    // sessions — снимок сессий владельца (Б7): LinkedSessionId наружу (chatId/reviewChatId)
    // только если в нём (fail-closed); null — снимка нет, все чаты null (как в BuildIndexCore).
    public static FeatureRun Build(TaskItem epic, IEnumerable<TaskItem> featureTasks, DateTime? now = null,
        IReadOnlyCollection<FeatureIndexSession>? sessions = null,
        Func<FeatureIndexSession, (string? Label, string? Full)>? modelResolver = null,
        Func<string, string?>? personaName = null,
        Func<TaskItem, IReadOnlyDictionary<string, string>?>? proposalPresence = null,
        Func<TaskItem, IReadOnlyList<RouteStage>?>? proposalRoute = null)
        => SlimRun(BuildCore(epic, featureTasks, now, sessions, modelResolver, personaName, proposalPresence, proposalRoute));

    internal static FeatureRun BuildCore(TaskItem epic, IEnumerable<TaskItem> featureTasks, DateTime? now = null,
        IReadOnlyCollection<FeatureIndexSession>? sessions = null,
        Func<FeatureIndexSession, (string? Label, string? Full)>? modelResolver = null,
        Func<string, string?>? personaName = null,
        Func<TaskItem, IReadOnlyDictionary<string, string>?>? proposalPresence = null,
        Func<TaskItem, IReadOnlyList<RouteStage>?>? proposalRoute = null)
    {
        var nowUtc = now ?? DateTime.UtcNow;
        ArgumentNullException.ThrowIfNull(epic);
        ArgumentNullException.ThrowIfNull(featureTasks);

        // Б7: снимок сессий владельца → lookup по id: LinkedSessionId наружу (chatId/reviewChatId)
        // только если в снимке (fail-closed, как SessionOf/KeySession: чужой/удалённый/неизвестный
        // чат → null). sessions null → пустой lookup (все чаты null).
        var sessionById = sessions is null
            ? new Dictionary<string, FeatureIndexSession>()
            : sessions.ToDictionary(s => s.Id);
        FeatureIndexSession? LiveSession(string? chatId) =>
            chatId is not null && sessionById.TryGetValue(chatId, out var s) ? s : null;

        // Вход обещает «эпик + дочерние»: дочерние обязаны иметь FeatureId == epic.Id.
        // Эпик сам — единственный, у кого FeatureId может отличаться (у него null: он и есть фича).
        // Чужая задача (FeatureId ≠ epic.Id, и не сам эпик) — падаем явно, не фильтруем молча.
        var foreign = featureTasks.FirstOrDefault(t => !ReferenceEquals(t, epic) && t.FeatureId != epic.Id);
        if (foreign is not null)
            throw new ArgumentException(
                $"В Build попал чужой эпик: задача {foreign.Id} с FeatureId={foreign.FeatureId} ≠ {epic.Id}",
                nameof(featureTasks));

        var children = featureTasks
            .Where(t => t.FeatureId == epic.Id)
            .ToList();

        var steps = children.Where(t => t.Role is TaskRoles.Step or TaskRoles.Rework).ToList();
        var reviews = children.Where(t => t.Role == TaskRoles.Review).ToList();
        // B1: id задач-поисков (ревью-пара «Поиск → Проверка», явный флаг NoVerdict в слепке
        // этапа — SearchReviewPair). Этап поиска не выносит суждения о коде: в знаменатель
        // вердиктов (verdictBearing/прогресс), в витки (verdictTasks → FeatureStepAccounting),
        // в возвраты по источникам и в исход стадии он не входит. Признак — флаг, а не имя и
        // не структура рёбер: записи без слепка и слепки до фичи поиском не считаются
        // (легаси-семантика цела, старые accepted перечитываются как раньше).
        var searchIds = reviews
            .Where(t => SearchReviewPair.IsSearchStage(t))
            .Select(t => t.Id)
            .ToHashSet(StringComparer.Ordinal);
        var qa = children.Where(t => t.Role == TaskRoles.Qa).ToList();
        var final = children.LastOrDefault(t => t.Role == TaskRoles.Final);
        var merge = children.LastOrDefault(t => t.Role == TaskRoles.Merge);
        var cut = children.Where(t => t.Role is TaskRoles.Cut or TaskRoles.Consult).ToList();
        // Интервью (S-DL): артефакт брифа — в списке документов фичи наравне с design/plan.
        var interview = children.Where(t => t.Role == TaskRoles.Interview).ToList();
        var design = children.Where(t => t.Role == TaskRoles.Design).ToList();
        var plan = children.Where(t => t.Role == TaskRoles.Plan).ToList();
        // Безролевые задачи (role=null): ни в одну стадию не попадают, но обязаны быть в
        // ленте событий (W4-DES-B: хронология — ВСЕ задачи с featureId).
        var unroled = children.Where(t => t.Role is null).ToList();

        // GC-B4: терминальное состояние (merged/closed) считается ДО тревоги. merged/closed —
        // первые ветви ComputeState, от тревоги они не зависят, поэтому формула та же, что
        // в ComputeState (:1648/:1653) — одна правда в двух местах не разойдётся.
        bool finalAccepted = IsFinalAccepted(final);
        // Закрытые мержи по моменту закрытия; волна после мержа снимает merged (см. WaveAfterMerge).
        var closedMerges = children
            .Where(t => t.Role == TaskRoles.Merge && t.Status == TaskItemStatus.Done && t.CompletedAt is not null)
            .OrderBy(t => t.CompletedAt!.Value)
            .ToList();
        bool waveAfterMerge = WaveAfterMerge(steps, closedMerges);
        bool terminalState = TerminalState(epic, merge, finalAccepted, waveAfterMerge) is not null;

        // GC-B4: «хвосты после мержа» — ЛЮБАЯ незакрытая дочерняя задача фичи, кроме merge
        // (решение Софьи, вопрос 1 плана GC-B4). Порядок — по CreatedAt. Хвосты не участвуют
        // ни в waitTask, ни в stoppedTask (см. ниже) — из-за них тревога не поднимается;
        // тревога «мерж» (kind=merge) — не хвост, её не трогаем.
        var postMergeTails = terminalState
            ? children
                .Where(t => t.Status != TaskItemStatus.Done && !ReferenceEquals(t, merge))
                .OrderBy(t => t.CreatedAt)
                .Select(t => t.Id)
                .ToList()
            : new List<string>();
        var tailIds = postMergeTails.ToHashSet();

        // Вердикты — только по задачам, которые их несут (ревью/проверка/финал).
        // Финалов может быть несколько (круги): счётчики считают ВСЕ, как и цепочки шагов, —
        // одна правда о возвратах; «последний финал» нужен только состоянию и текущей стадии.
        var allFinals = children.Where(t => t.Role == TaskRoles.Final).ToList();
        // B1: поиск — не виток-вердикт: в счётчики и прогресс (знаменатель вердиктов) не входит.
        var verdictBearing = reviews.Where(t => !searchIds.Contains(t.Id)).Concat(qa).Concat(allFinals).ToList();
        var verdicts = new FeatureVerdicts
        {
            Accepted = verdictBearing.Count(t => t.Verification?.Verdict == TaskVerdicts.Accepted),
            AcceptedWithRemarks = verdictBearing.Count(t => t.Verification?.Verdict == TaskVerdicts.AcceptedWithRemarks),
            Returned = verdictBearing.Count(t => t.Verification?.Verdict == TaskVerdicts.Returned),
            Withdrawn = verdictBearing.Count(t => t.Verification?.Verdict == TaskVerdicts.Withdrawn),
        };
        // Прогресс: доля решённых витков (с вердиктом) от всех ревью/проверок/финалов.
        int total = verdictBearing.Count;
        int decided = verdictBearing.Count(t => !string.IsNullOrEmpty(t.Verification?.Verdict));
        double progress = total == 0 ? 0 : Math.Round((double)decided / total, 4);

        // Ready (готовность к мержу, фича «История решений» шаг 1): финал ЗАКРЫТ (Done) и принят
        // (accepted/accepted_with_remarks — IsFinalAccepted не меняется), И его снимок
        // (final.Acceptance, R-копии) содержит все требования эпика с тем же текстом. Устаревание
        // считается только у нетерминальных фич: merged/closed поля не несут (там finalAccepted —
        // история, см. TerminalState). FinalStaleRequirements пустого списка не даёт (null — актуален);
        // потребители ready: тревога «мерж» и merge_pending (ComputeState, параметр ready).
        var finalStale = finalAccepted && !terminalState
            ? FinalStaleRequirements(epic, final)
            : null;
        bool ready = finalStale is null && IsFinalAccepted(final);

        // ─── Б2: цепочки шагов, источники возврата, линии ─────────────────────────────────
        // Задачи, несущие вердикт витка (ревью/проверка/финал) — для витков и возвратов.
        // Финалов может быть несколько (круги): в учёт шагов идут все — прошлый возврат тоже виток.
        // B1: этап поиска витком не считается — у цепочки шагов витков поиска нет (0 лишних кругов).
        var verdictTasks = reviews.Where(t => !searchIds.Contains(t.Id))
            .Concat(qa).Concat(children.Where(t => t.Role == TaskRoles.Final)).ToList();

        // Цепочки: по одной на шаг (stepRef). Шаг = stepRef; в цепочку входят задача шага
        // (role=step) и её доработки (role=rework, тот же stepRef), в порядке времени.
        var accounting = FeatureStepAccounting.Build(steps, verdictTasks, plan, nowUtc, sessions,
            children.Where(t => t.Role == TaskRoles.Merge).ToList(), epic.BaselineSteps);
        var stepChains = accounting.Chains;

        // TR-B1c: сверка трекера — один вызов на том же проходе, что и учёт шагов.
        var tracker = FeatureTracker.Build(epic, children, accounting, nowUtc, sessions);

        // Возвраты по источникам (ревью/проверка/финал): число возвратов и сколько открыто.
        // B1: поиск возвратов не даёт — в источниках он не участвует.
        var returnsBySource = BuildReturnsBySource(
            reviews.Where(t => !searchIds.Contains(t.Id)).ToList(), qa, allFinals, steps);

        // Линии (back/front/прочее): исполнители и счётчики.
        var lanes = accounting.Lanes;

        // ─── Б3: «Сейчас», тревоги, итог ───────────────────────────────────────────────────
        // Attention вычисляется ДО цикла стадий: тон активной стадии — производное от него
        // (MAJOR-1 финального ревью: тон и Attention не должны расхождаться).

        // Тревога: приоритет stopped → wait явный → merge.
        FeatureAttention? attention = null;

        // waitTask — явный wait (AwaitingHumanSince, ждущий дольше всех); ready/finalAccepted —
        // для merge (attention) и для state (merge_pending — ready; merged — finalAccepted).
        // Вынесены в scope метода: используются и в attention, и в расчёте state. IsHeld тут не нужен:
        // AwaitingHumanSince сам делает задачу held.
        // GC-B4: хвосты после мержа в waitTask не участвуют — они не «ждут вас», а висят
        // отдельной строкой (postMergeTails).
        var waitTask = featureTasks
            .Where(t => t.AwaitingHumanSince is not null && !tailIds.Contains(t.Id))
            .OrderBy(t => t.AwaitingHumanSince)
            .FirstOrDefault();

        // 1. stopped: InProgress-задача с валидной пометкой остановки (HasValidStopMark) —
        //    «остановленная» половина IsHeld. Задача с обоими маркерами (ещё и ждёт человека)
        //    остаётся stopped: приоритет stopped → wait (:113), причина остановки видна.
        //    Тот же guard «позже ClaudeStartedAt» (HasValidStopMark) — защита от stale-пометки:
        //    если исполнитель перезапустили (MarkClaudeStarted сбрасывает ExecutorStoppedAt),
        //    но пометка не успела сброситься, ClaudeStartedAt будет позже → stopped не показываем.
        //    GC-B4: хвосты после мержа сюда не попадают — остановленный хвост не тревога.
        var stoppedTask = featureTasks
            .Where(t => t.Status == TaskItemStatus.InProgress && HasValidStopMark(t)
                && !tailIds.Contains(t.Id))
            .OrderByDescending(t => t.ExecutorStoppedAt)
            .FirstOrDefault();
        if (stoppedTask is not null)
        {
            attention = new FeatureAttention
            {
                Kind = "stopped",
                TaskId = stoppedTask.Id,
                Since = stoppedTask.ExecutorStoppedAt,
                Reason = stoppedTask.ExecutorStopReason,
                PersonaId = stoppedTask.PersonaId,
                LinkedSessionId = LiveSession(stoppedTask.LinkedSessionId)?.Id, // Б7: fail-closed (только если в снимке)
            };
        }

        // 2. wait явный: AwaitingHumanSince у эпика или задачи (ждущий дольше всех).
        if (attention is null && waitTask is not null)
        {
            attention = new FeatureAttention
            {
                Kind = "wait",
                TaskId = waitTask.Id,
                Since = waitTask.AwaitingHumanSince,
                Reason = waitTask.AwaitingHumanReason,
                PersonaId = waitTask.PersonaId,
                LinkedSessionId = LiveSession(waitTask.LinkedSessionId)?.Id, // Б7: fail-closed (только если в снимке)
            };
        }

        // 3. merge — вычисляется, не хранится: финал принят и снимок актуален (ready — устаревший
        //    финал тревогу не поднимает), а merge-задачи НЕТ или она создана, но не запущена
        //    (Todo, merge_pending). since = CompletedAt финала. У идущего мержа (merge-задача
        //    InProgress) тревоги нет: state = merging.
        if (attention is null && ready && (merge is null || merge.Status == TaskItemStatus.Todo))
        {
            attention = new FeatureAttention
            {
                Kind = "merge",
                TaskId = final!.Id,
                Since = final.CompletedAt,
                Reason = "мерж",
                PersonaId = final.PersonaId,
                LinkedSessionId = LiveSession(final.LinkedSessionId)?.Id, // Б7: fail-closed (только если в снимке)
                MergeRisks = BuildMergeRisks(accounting.Progress, tracker.Count),
            };
        }

        // Конвейер: стадии в порядке жизненного цикла. Без подтверждённого маршрута
        // (epic.Workflow == null) — фиксированный список легаси (W4-DES-B: «design» —
        // необязательный этап после «cut»; без дизайн-задач — состояние skipped, на готовность
        // не влияет). С маршрутом — этапы из графа epic.Workflow.Stages (G3, разрез 2 §1.7):
        // вид стадии — по Role этапа, колонки — WorkflowGraph.Columns, состояния —
        // WorkflowGraph.States; своей реализации «пройден ли этап» и «какой этап у задачи»
        // здесь нет. Снятые маршрутом стадии в проекцию не попадают (решение Андрея,
        // разрез workflow §3, шаг B5) — BuildStageDefs.
        // Определения строятся ДО «Сейчас»: стадия задачи в Now — ключ стадии (RoleToStage),
        // та же величина, что ключ стадии в run.Stages (FS-V1: одна «текущая стадия», R-G3);
        // id этапа — в отдельном поле StageId.
        // B11: «по решению» — только у предложенного (не подтверждённого) маршрута; Presence этапов
        // берётся из шаблона предложения вызывающим (проектор шаблонов не видит), ключ — ключ стадии.
        bool proposedRoute = epic.WorkflowProposal is not null && epic.Workflow is null;
        var proposalPresenceByKey = proposedRoute ? proposalPresence?.Invoke(epic) : null;

        var stageDefs = FilterProposalStages(
            BuildStageDefs(epic, cut, design, plan, steps, reviews, qa, final, merge,
                proposedRoute ? proposalRoute?.Invoke(epic) : null),
            proposedRoute, proposalPresenceByKey);
        var graph = epic.Workflow is { } confirmed ? confirmed.Stages : null;

        // «Сейчас»: только действительно идущие InProgress-задачи фичи (эпик + дочерние),
        // по убыванию ClaudeStartedAt. «Держатся» (ждёт человека / исполнитель встал) — не
        // «Сейчас» (дефект 4a241bee): их ловит Attention и ветки state выше, единое правило —
        // IsHeld (рядом с IsTurnRunning). Эпик — контейнер фичи, не стадия конвейера: идущий
        // эпик в «Сейчас» не показываем. У закрытой фичи список пуст (ни одна задача не
        // InProgress). Вынесено до цикла стадий: nowCount нужен для ComputeState, а state —
        // для гашения тревоги при паузе (R-HOLD-B1).
        var nowList = featureTasks
            .Where(t => !ReferenceEquals(t, epic) && IsRunning(t))
            .OrderByDescending(t => t.ClaudeStartedAt ?? t.CreatedAt)
            .Select(t => new FeatureNow
            {
                TaskId = t.Id,
                // Стадия задачи — ключ по таблице RoleToStage и для легаси, и для фичи с маршрутом
                // (R-G3): та же величина, что ключ стадии в run.Stages и вторая половина
                // CurrentStageOf. Роль задачи отображается в тот же ключ, что и роль её этапа
                // (rework→prod = RoleToStage(step), consult→cut = RoleToStage(cut)).
                Stage = FeatureTimeMath.RoleToStage(t.Role),
                // Id этапа для различения параллельных этапов одного вида (R-G3) — отдельное поле,
                // не через Stage. У легаси графа нет (ключ и есть id) — null; задача вне проекции — null.
                StageId = graph is not null ? TaskStageId(graph, t) : null,
                PersonaId = t.PersonaId,
                StepRef = t.StepRef,
                Title = t.Title,
                StartedAt = t.ClaudeStartedAt,
                LinkedSessionId = LiveSession(t.LinkedSessionId)?.Id, // Б7: fail-closed (только если в снимке)
                // W4-ANB (разрез §4): отметки сторожа как есть — тот же источник, что уведомления
                // («зависла» = StaleAlertedAt, предупреждение = NudgedAt); второй порог не заводим.
                NudgedAt = t.ExecutorNudgedAt,
                StaleAlertedAt = t.ExecutorStaleAlertedAt,
            })
            .ToList();

        // Состояние фичи (единая точка правды; из него bucket строки и порядок OrderRuns —
        // см. FeatureStates). Приоритет: merged → closed → paused → stopped → waiting → merging →
        // merge_pending → running → not_started → idle. finalAccepted/waitTask — выше (scope метода).
        // Считается ДО цикла стадий: тон активной стадии — производное от Attention, а пауза гасит
        // Attention — значит state должен быть известен раньше тона (R-HOLD-B1).
        string featureState = ComputeState(
            epic, merge, finalAccepted, ready,
            hasStopped: stoppedTask is not null,
            hasExplicitWait: waitTask is not null,
            nowCount: nowList.Count,
            anyStarted: featureTasks.Any(t => t.ClaudeStartedAt is not null),
            waveAfterMerge: waveAfterMerge);

        // W4-HOLD-B1 (R-HOLD-B1): пауза — решение человека («фичу не вести»), а не тревога: при
        // state=paused Attention гасится — иначе фича на паузе показывает «stopped» (тон, чипы,
        // тревога). Для draft не гасим: state=draft только когда остановленных задач нет (stopped
        // стоит выше), и упавший исполнитель разреза в черновике должен быть виден.
        if (featureState == FeatureStates.Paused) attention = null;

        // Ш9 (QA-1 a18999b3): у терминальной фичи (closed/merged) тревоги нет вовсе — закрытая без
        // мержа фича иначе показывала «Ждёт согласия на мерж» (финал принят, merge-задачи нет).
        // Видов тревоги три (stopped/wait/merge), информационных среди них нет. merge_pending не
        // трогаем: там тревога merge законна. Состояние — та же featureState, что идёт в run.state.
        if (featureState is FeatureStates.Closed or FeatureStates.Merged) attention = null;

        // W4-HOLD-D: на паузе никто не идёт — «Сейчас» пустой. SetHold прервал исполнителей
        // (feature_held), но статус остаётся InProgress: без гашения строка показывала бы
        // «Сейчас: <исполнитель>», а Now0Of/NowPersonaIds отдавали бы прерванную задачу.
        if (featureState == FeatureStates.Paused) nowList.Clear();

        // W4-HOLD-D2 (контракт §1, :364): прерванные ИМЕННО текущей паузой (R-HOLE-D находка 2):
        // пометка feature_held и стоп не раньше начала действующего удержания — «все когда-либо
        // помеченные» не годится: после ClearHold и новой паузы старые пометки — не прерванные
        // этой паузой. Без Hold поля нет вовсе. Ответ ручки POST hold и блок «на паузе» читают
        // это поле, а не Now: Now на паузе пуст. Закрытая после прервания задача из списка
        // выпадает — её ход завершён.
        var interrupted = epic.Hold is null
            ? new List<string>()
            : featureTasks
                .Where(t => t.Status != TaskItemStatus.Done
                    && t.ExecutorStopReason == ExecutorStopClassifier.FeatureHeldReason
                    && t.ExecutorStoppedAt >= epic.Hold!.Since)
                .Select(t => t.Id)
                .ToList();

        // Состояния стадий (G3): у фичи с маршрутом — WorkflowGraph.States по DAG графа
        // (done/active/pending/absent; активным этап делает ИДУЩАЯ по Status задача — держащая
        // человека тоже InProgress, её ловит Attention, как в легаси). У легаси-фичи — прежние
        // isDone/activeIndex (п.7 задачи, без изменений).
        Dictionary<string, string>? graphStates = null;
        string? readyId = null; // «готовая» стадия графа — только когда нигде нет активной, см. ниже
        if (graph is not null)
        {
            // Вход States — задачи с id разрешённого этапа (G3): States читает только Stage.StageId
            // слепка, а проектор распределяет и задачи без слепка (TaskStageId) — для них передаётся
            // минимальная копия с resolved StageId (снимок стора не мутируется: Build — чистая
            // функция). Поле Stage здесь — единственное, что States читает из TaskItem вместе
            // со Status; копия намеренно тонкая, под сигнатуру G1.
            var stateInput = new List<TaskItem>();
            foreach (var def in stageDefs)
                foreach (var t in def.tasks)
                    if (t.Stage?.StageId == def.id) stateInput.Add(t);
                    else stateInput.Add(new TaskItem { Id = t.Id, Status = t.Status, Stage = new StageSnapshot { StageId = def.id } });
            graphStates = WorkflowGraph.States(graph, stateInput, epic.Workflow!.Skipped);
            // «Готовый» этап (разрез 2 §1.7): если идущих задач нет нигде (ни одного active по графу),
            // активен первый в топологическом порядке pending-этап, у которого все предшественники
            // done: фича «дошла» и ждёт следующий этап — та же семантика, что «следующая после
            // последней заполненной» в легаси (тест B5 «честный мерж» зелёный без правки ожиданий).
            // absent в кандидаты не входит: «нет в трекере» — не «ждёт работы» (п.5).
            if (!graphStates.Values.Contains(WorkflowGraph.StageStates.Active))
            {
                var doneByGraph = new HashSet<string>(StringComparer.Ordinal);
                foreach (var stage in graph)
                {
                    var st = graphStates[stage.Id];
                    if (st == WorkflowGraph.StageStates.Done) { doneByGraph.Add(stage.Id); continue; }
                    if (st == WorkflowGraph.StageStates.Pending && stage.After.All(doneByGraph.Contains))
                    {
                        readyId = stage.Id;
                        break;
                    }
                }
            }
        }

        bool[] isDone = [];
        int activeIndex = -1;
        if (graph is null)
        {
            // isDone[i]: стадия имеет ≥1 задачи И все они Done.
            // Мерж done ТОЛЬКО при merge.Status == Done (финал зелёный, а мержа нет → мерж active).
            isDone = stageDefs
                .Select((_, i) => stageDefs[i].tasks.Count > 0
                    && stageDefs[i].tasks.All(t => t.Status == TaskItemStatus.Done))
                .ToArray();

            // activeIndex: ТЕКУЩАЯ стадия фичи — та же величина, что FeatureBrief.CurrentStageOf
            // (FS-V1, разрез §2.1 П2): стадия первой ИДУЩЕЙ задачи, иначе — первая непройденная
            // стадия с работой. До FS-V1 здесь жила только вторая половина, а brief.now и row.now0
            // брали первую: два разных ответа на один вопрос, и Гант с шапкой расходились.
            // nowList построен выше и пуст там, где идущих нет намеренно (пауза — W4-HOLD-D, гашение
            // nowList в BuildCore), поэтому «первая идущая задача» здесь ровно та, что станет run.Now[0].
            if (nowList.Count > 0)
            {
                // Стадия идущей задачи — ключ из stageDefs (RoleToStage отдаёт только их). Задача без
                // роли даёт «prod»: по ней активной может стать стадия без своих задач — тот же
                // случай, что «фича дошла и ждёт следующую» ниже.
                for (int i = 0; i < stageDefs.Length; i++)
                {
                    if (stageDefs[i].key == nowList[0].Stage) { activeIndex = i; break; }
                }
            }
            if (activeIndex == -1)
            {
                // Идущих задач нет.
                // 1) Первая стадия, которая ИМЕТ задачи и НЕ пройдена (есть работа).
                // 2) Если таких нет (все стадии с задачами пройдены) и merge не пройдена —
                //    активной считается стадия СРАЗУ ПОСЛЕДНЕЙ стадии, у которой есть задачи
                //    (все стадии с задачами пройдены, merge ещё нет): фича «дошла» до последней
                //    заполненной стадии и ждёт следующую. Задач нет вообще (все стадии пусты) →
                //    cut (Разрез) — фича ещё не стартовала. Честный мерж (финал принят, merge-задачи
                //    нет) — частный случай: последняя с задачами = final → active = merge.
                //    Ложного «Мерж · сейчас» нет: cut done + пусто дальше → plan, plan done + пусто → prod.
                // 3) -1 — все стадии пройдены (merge done).
                for (int i = 0; i < isDone.Length; i++)
                {
                    if (!isDone[i] && stageDefs[i].tasks.Count > 0) { activeIndex = i; break; }
                }
                // isDone.Length == 0 — маршрут без стадий (пустой граф, битые данные): активной
                // стадии нет, activeIndex остаётся -1 (список пуст, [^1] не брать).
                if (activeIndex == -1 && isDone.Length > 0 && !isDone[^1])
                {
                    int lastWithTasks = -1;
                    for (int i = 0; i < stageDefs.Length; i++)
                        if (stageDefs[i].tasks.Count > 0) lastWithTasks = i;
                    activeIndex = lastWithTasks < 0 ? 0 : lastWithTasks + 1;
                    // Пустая необязательная «design» не может быть активной: активность
                    // уходит на следующую стадию (W4-DES-B). В маршруте design может стоять
                    // последней (порядок задаёт шаблон) — следующей стадии нет, остаёмся на
                    // design: расчёт состояния даёт ей skipped, ложного «active» не будет.
                    if (activeIndex + 1 < stageDefs.Length
                        && stageDefs[activeIndex].key == "design" && stageDefs[activeIndex].tasks.Count == 0)
                        activeIndex++;
                }
            }
        }

        // W4-3B: множество id этого run — фильтр связи «оценивает →» у исполнителей стадии.
        // В Build попадают только задачи фичи (чужой эпик — throw выше), поэтому всё, чего
        // нет здесь, — висящий или чужой id: наружу не выходит, считается в ReviewOfOutside.
        var runIds = new HashSet<string>(featureTasks.Select(t => t.Id));

        var stages = new List<FeatureStage>(stageDefs.Length);
        for (int i = 0; i < stageDefs.Length; i++)
        {
            var (key, id, role, lane, title, after, column, tasks) = stageDefs[i];

            // Состояние стадии.
            string state;
            if (graphStates is not null)
            {
                // Фича с маршрутом (G3): состояние — из WorkflowGraph.States по DAG (единственная
                // реализация); «readyId» — исключение проекции «нет идущих нигде → ждём следующий
                // этап» (разрез 2 §1.7), ставится вместо pending у первого готового этапа.
                state = graphStates[id];
                if (id == readyId) state = "active";
            }
            else if (key == "design" && tasks.Count == 0)
            {
                // Необязательный «Дизайн» без задач: skipped — никогда не активна,
                // на готовность фичи не влияет (W4-DES-B).
                state = "skipped";
            }
            else if (i == activeIndex)
                state = "active";
            else if (isDone[i])
                state = "done";
            else
            {
                // Не пройдена, не активная: ноль задач → «нет в трекере»,
                // если какая-либо последующая стадия уже начата (имеет задачи).
                if (tasks.Count == 0)
                {
                    bool laterStarted = stageDefs
                        .Skip(i + 1).Any(d => d.tasks.Count > 0);
                    state = laterStarted ? "absent" : "pending";
                }
                else
                {
                    state = "pending";
                }
            }

            // Тон (только у active, иначе null): stopped/wait из Attention, иначе loop/run.
            // Принцип: тон стадии — производное от Attention, отдельного расчёта быть не должно.
            string? tone = null;
            if (state == "active")
            {
                // loop: активная prod, куда вернули работу (финал или проверка вернули, доработка идёт).
                bool isLoop = key == "prod"
                    && ((final is not null
                        && final.Verification?.Verdict is TaskVerdicts.Returned or TaskVerdicts.AcceptedWithRemarks)
                        || qa.Any(t => t.Verification?.Verdict is TaskVerdicts.Returned or TaskVerdicts.AcceptedWithRemarks));

                if (attention is not null && attention.Kind == "stopped") tone = "stopped";
                else if (attention is not null && attention.Kind is "wait" or "merge") tone = "wait";
                else if (isLoop) tone = "loop";
                else tone = "run";
            }

            // Число проходов: у prod — 1 + возвраты (returned/awr у review/qa/final),
            // у остальных — число задач.
            int passes;
            switch (key)
            {
                case "prod":
                    // B1: возвраты поиска в число проходов не входят (поиск не возвращает код).
                    int returns = reviews.Count(t => !searchIds.Contains(t.Id)
                            && t.Verification?.Verdict is TaskVerdicts.Returned or TaskVerdicts.AcceptedWithRemarks)
                        + qa.Count(t => t.Verification?.Verdict is TaskVerdicts.Returned or TaskVerdicts.AcceptedWithRemarks);
                    returns += allFinals.Count(t => t.Verification?.Verdict is TaskVerdicts.Returned or TaskVerdicts.AcceptedWithRemarks);
                    passes = 1 + returns;
                    break;
                case "review":
                    passes = reviews.Count;
                    break;
                case "qa":
                    passes = qa.Count;
                    break;
                case "final":
                    passes = final is not null ? 1 : 0;
                    break;
                case "cut":
                    passes = cut.Count;
                    break;
                case "plan":
                    passes = plan.Count;
                    break;
                case "merge":
                    passes = merge is not null ? 1 : 0;
                    break;
                default:
                    passes = tasks.Count;
                    break;
            }

            // RunningSince: ClaudeStartedAt идущей задачи стадии при любом State (тот же
            // предикат IsRunning, что у run.now); держащиеся (held) в расчёт не входят.
            DateTime? runningSince = tasks.FirstOrDefault(IsRunning)?.ClaudeStartedAt;

            // Витки стадии: у qa/final каждая задача стадии — виток (формат как у цепочки шагов).
            // У review — шаг с наибольшим числом витков (строка «дольше всех D1c»).
            var stageRounds = key is "qa" or "final"
                ? tasks.Select((t, i) => new FeatureRound
                {
                    N = i + 1,
                    Verdict = RoundVerdict(t),
                    ReviewTaskId = t.Id,
                    PersonaId = t.PersonaId,
                    ReviewChatId = LiveSession(t.LinkedSessionId)?.Id, // Б7: чат витка (fail-closed)
                    StartedAt = TaskStart(t),
                    CompletedAt = t.CompletedAt,
                    Reason = t.Verification?.Notes,
                }).ToList()
                : [];
            string? longestStepRef = key == "review" ? LongestStepRef(stepChains) : null;

            // Б2: границы, длительность, пересечение с идущим, исполнители.
            var firstStartedAt = StageFirstStartedAt(tasks);
            // Конец ЗАКРЫТОЙ стадии — для длительности и пересечения: у незакрытой конца нет,
            // её интервалы открыты до now. Край полосы Ганта — StageBarEnd (W5-DEF).
            var closedStageEnd = StageLastCompletedAt(tasks);
            var approxMinutes = StageApproxMinutes(tasks, nowUtc, closedStageEnd);
            var overlapsActive = StageOverlapsActive(i, stageDefs, nowUtc);
            var executors = tasks.Select(t =>
            {
                var chat = LiveSession(t.LinkedSessionId); // Б7: чат исполнителя (fail-closed)
                // Б4: модель чата (label/full) — готовая функция от контроллера: резолв слота
                // «Авто» — только UserModelTierResolver (инвариант CLAUDE.md), проектор в Main не
                // лезет. chat null (чужой/удалённый) или modelResolver null (тесты) → null.
                (string? label, string? full) = (null, null);
                if (chat is not null && modelResolver is not null)
                    (label, full) = modelResolver(chat);
                // W4-3B: «оценивает →»: ReviewOf только по задачам этого run; висящие и чужие
                // id наружу не выходят, их число — ReviewOfOutside.
                List<string> reviewOf = t.ReviewOf is null
                    ? []
                    : t.ReviewOf.Where(id => runIds.Contains(id)).ToList();
                int reviewOfOutside = t.ReviewOf is null ? 0 : t.ReviewOf.Count(id => !runIds.Contains(id));
                return new FeatureStageExecutor
                {
                    PersonaId = t.PersonaId,
                    TaskId = t.Id,
                    TaskRole = t.Role,
                    StepRef = t.StepRef,
                    Lane = t.Lane,
                    Status = ExecutorStatus(t),
                    ChatId = chat?.Id,               // Б7: LinkedSessionId, только если в снимке владельца (иначе null)
                    ChatArchived = chat?.Archived ?? false, // Б7: чат исполнителя в архиве
                    ModelLabel = label,    // Б4
                    ModelFull = full,    // Б4
                    ReviewOf = reviewOf,   // W4-3B
                    ReviewOfOutside = reviewOfOutside, // W4-3B
                };
            }).ToList();

            // B01: данные узла графа процесса — только у фичи с маршрутом (graphStates), у легаси — пусто.
            bool routed = graphStates is not null;
            var personaIds = StagePersonaIds(tasks);
            List<string> personaNames = !routed ? [] : personaIds
                .Select(pid => personaName?.Invoke(pid))
                .Where(n => !string.IsNullOrWhiteSpace(n)).Select(n => n!).ToList();
            string? waiting = null;
            if (routed && state != "done")
            {
                if (tasks.Any(t => t.Status != TaskItemStatus.Done && t.AwaitingHumanSince is not null))
                    waiting = "human";
                else if (after.Count >= 2 && !tasks.Any(IsRunning)
                    && after.Any(a => graphStates!.TryGetValue(a, out var ps) && ps is not ("done" or "skipped" or "absent")))
                    waiting = "branches";
            }
            int stageReturns = routed ? tasks.Count(t => t.Role == TaskRoles.Rework) : 0;
            FeatureStageSegments? taskSegments = routed && key == "prod" && tasks.Count > 1
                ? new FeatureStageSegments
                {
                    Done = tasks.Count(t => t.Status == TaskItemStatus.Done),
                    Running = tasks.Count(IsRunning),
                    Total = tasks.Count,
                }
                : null;

            stages.Add(new FeatureStage
            {
                PersonaNames = personaNames,
                ElapsedMinutes = routed && firstStartedAt is not null ? approxMinutes : null,
                Waiting = waiting,
                Returns = stageReturns,
                TaskSegments = taskSegments,
                Line = routed && lane is "back" or "front" ? lane : null,
                Proposed = epic.WorkflowProposal is not null && epic.Workflow is null,
                ByDecision = ByDecisionOf(proposedRoute, proposalPresenceByKey, key),
                Key = key,
                // G3 (разрез 2 §1.7): id/роль/линия/предшественники/колонка — из графа маршрута;
                // у легаси-стадии id = ключ, роль — роль её задач, After/Column пустые (графа нет).
                Id = id,
                Role = role,
                Lane = lane,
                // G7: имя — из замороженного RouteStage.Title; у легаси-стадии — null.
                Title = title,
                After = after,
                Column = column,
                State = state,
                Tone = tone,
                Passes = passes,
                TaskIds = tasks.Select(t => t.Id).ToList(),
                RunningSince = runningSince,
                Rounds = stageRounds,
                LongestStepRef = longestStepRef,
                // Б5: исполнители, число задач и исход последней по времени закрытой задачи стадии.
                PersonaIds = personaIds,
                TaskCount = tasks.Count,
                Verdict = StageVerdict(tasks, searchIds),
                // Б2: границы, длительность (объединение интервалов), пересечение, исполнители.
                FirstStartedAt = firstStartedAt,
                // Конец стадии — только у закрытой (для минут/пересечений); край полосы Ганта
                // — отдельное поле (W5-DEF-хвост): у незакрытой стадии тоже есть, иначе Гант
                // не рисует строку-полосу у стадии, которая шла параллельно.
                LastCompletedAt = closedStageEnd,
                BarEnd = StageBarEnd(tasks, nowUtc),
                ApproxMinutes = approxMinutes,
                OverlapsActive = overlapsActive,
                Executors = executors,
            });
        }

        // ─── Б3: итог ────────────────────────────────────────────────────────────────────────
        // «Сейчас» (nowList) и featureState — выше, до цикла стадий (R-HOLD-B1: тон стадии выводится
        // из Attention, а пауза гасит Attention — state нужен раньше тона).

        // Счётчик шагов: принятые ревью / знаменатель (план ∪ заведённые) — из StepProgress.
        var stepProgress = accounting.Progress;
        int stepsTotal = stepProgress.Total;
        int stepsAccepted = stepProgress.Accepted;

        // Счётчик этапов «пройдено N из M» (G3, разрез 2 §1.7): отдельная ось от процента по
        // шагам (StepProgress не трогается): M = число этапов подтверждённого маршрута (у легаси-
        // фичи — 0: графа нет), N = стадии с состоянием done (active/pending/absent не входят).
        int stagesTotal = graph?.Count ?? 0;
        int stagesPassed = graphStates is not null ? stages.Count(s => s.State == "done") : 0;
        var meta = BuildMeta(graphStates is not null ? stages : null);

        // Последняя активность: максимум по CompletedAt/ClaudeStartedAt задач фичи
        // (время мержа — это CompletedAt merge-задачи, уже учтено).
        DateTime? lastActivityAt = null;
        foreach (var t in featureTasks)
        {
            if (t.CompletedAt is not null && (lastActivityAt is null || t.CompletedAt > lastActivityAt))
                lastActivityAt = t.CompletedAt;
            if (t.ClaudeStartedAt is not null && (lastActivityAt is null || t.ClaudeStartedAt > lastActivityAt))
                lastActivityAt = t.ClaudeStartedAt;
        }

        // Итог (summary) и нормализация рельсы считаются для state ∈ {merged, closed}: у «смержена,
        // ждёт закрытия» mergedAt виден. Частичный мерж (merge Done, финал не принят, эпик открыт)
        // сюда не попадает (инцидент 21.10).
        bool terminal = terminalState; // merged/closed — та же формула (TerminalState), что и выше
        // Закрыта = эпик Done (state closed, либо merged с эпиком Done). Смержена с открытым
        // эпиком — «merged», но не закрыта (своя группа, Р1-A).
        bool closed = featureState == FeatureStates.Closed
            || (featureState == FeatureStates.Merged && epic.Status == TaskItemStatus.Done);

        // W4-ANB (разрез §4, решение Андрея 24.10): «тихо» — фича стоит и не двигается ≥ 24 часов.
        // Якорь: LastActivityAt; активности не было никогда — создание эпика (свежий черновик
        // не «тихо», а молчание с момента создания — тоже тишина). Завершённая фича (merged/closed) не «тихо»:
        // она закрыта или смержена, сигнал не про стояние. Идущая задача (nowList) — не тишина: работа
        // идёт, её зависание — отдельный признак (NudgedAt/StaleAlertedAt выше). nowList уже
        // гашён паузой (R-HOLD-D): фича на паузе без движения — «тихо»: сам факт простоя
        // не прячется его причиной, state=paused различает их на фронте.
        var quietAnchor = lastActivityAt ?? epic.CreatedAt;
        bool quiet = !terminal && nowList.Count == 0 && nowUtc - quietAnchor >= QuietThreshold;

        // Итог смерженной фичи (у закрытой и у смерженной с открытым эпиком); иначе null.
        FeatureSummary? summary = null;
        if (terminal)
        {
            // MergedAt: CompletedAt merge-задачи — только когда State == merged (полный мерж
            // после принятого финала, либо мерж через epic Done). Закрытая эпиком Done БЕЗ
            // смерженной merge-задачи («честный мерж») → mergedAt = null: фронт читает «закрыта»
            // (bucket=closed && mergedAt=null), а не «смержена». (Раньше сюда падал CompletedAt
            // эпика — дефект n4: закрытая без мержа показывалась «смержена <дата закрытия эпика>».)
            var mergedAt = featureState == FeatureStates.Merged
                && merge is not null && merge.Status == TaskItemStatus.Done
                ? merge.CompletedAt
                : null;
            // Длительность: от старта первой задачи (ClaudeStartedAt, иначе CreatedAt) до mergedAt.
            // Конец — nowUtc того же расчёта, а не отдельный DateTime.UtcNow: значение уходит
            // в кэш stats.typical и не должно «застывать» между запросами (п.4 хвостов ST-R-B1).
            var firstStart = featureTasks
                .Min(t => t.ClaudeStartedAt ?? t.CreatedAt);
            var end = mergedAt ?? lastActivityAt ?? nowUtc;
            var duration = Math.Max(0, Math.Round((end - firstStart).TotalMinutes));
            summary = new FeatureSummary
            {
                MergedAt = mergedAt,
                DurationMinutes = duration,
                Tasks = featureTasks.Count(),
                Steps = stepsTotal,
                StepsOpen = stepsTotal - stepsAccepted,
                Loops = verdicts.Loops,
            };
        }

        // Все расчёты выше идут по исходным задачам. BuildCore возвращает ПОЛНЫЙ (необлегчённый)
        // run: на нём страница фичи (GetFeature) считает ленту событий (BuildEvents: reason
        // вердикта = Verification.Notes, который Slim обнуляет). Облегчение для списков/ответа
        // (контракт master) — SlimRun: тексты (Description/ResultMarkdown), Verification.Notes,
        // Repro, подзадачи и файлы пульту фичи не нужны (причина витка уже лежит в Rounds[].Reason),
        // а на фиче из десятков задач именно они делали ответ в сотни КБ.
        return new FeatureRun
        {
            FeatureId = epic.Id,
            Epic = epic,
            Steps = steps,
            Reviews = reviews,
            Qa = qa,
            Final = final,
            Merge = merge,
            Merges = closedMerges
                .Select(m => new FeatureMergeMark
                {
                    TaskId = m.Id,
                    At = m.CompletedAt!.Value,
                    StepRefs = stepChains.Where(c => c.InMaster && c.MergedAt == m.CompletedAt).Select(c => c.StepRef).ToList(),
                })
                .ToList(),
            WaveAfterMerge = waveAfterMerge,
            AwaitingHumanSince = epic.AwaitingHumanSince,
            AwaitingHumanReason = epic.AwaitingHumanReason,
            Hold = epic.Hold,
            Verdicts = verdicts,
            Progress = progress,
            Ready = ready,
            Cut = cut,
            Interview = interview,
            Design = design,
            Plan = plan,
            ActivePlanIds = accounting.ActivePlanIds,
            Unroled = unroled,
            Stages = stages,
            StepChains = stepChains,
            ReturnsBySource = returnsBySource,
            Lanes = lanes,
            Now = nowList,
            Interrupted = interrupted,
            State = featureState,
            Attention = attention,
            StepsAccepted = stepsAccepted,
            StepsTotal = stepsTotal,
            StepProgress = stepProgress,
            StagesPassed = stagesPassed,
            StagesTotal = stagesTotal,
            LastActivityAt = lastActivityAt,
            Quiet = quiet,
            Closed = closed,
            Summary = summary,
            PostMergeTails = postMergeTails,
            // Ключи закрытого хвоста — из того же прохода учёта (FeatureStepAccounting), что и
            // корзины: второй предикат «что такое хвост» не заводится, список только переносится.
            ClosedTailKeys = accounting.ClosedTailKeys,
            Tracker = tracker,
            // Покрытие требованиями (разрез «требования фичи и сходимость» §2.3, шаг 3A):
            // требования эпика минус объединение Covers шагов (step/rework — та же выборка,
            // что в знаменатель прогресса). Считается ДО Slim (FeatureCoverage.Of — чистая
            // функция); без требований — null (поля нет). Условия Run не меняются.
            UncoveredRequirementIds = FeatureCoverage.Of(epic, steps),
            // Устаревание финала (фича «История решений» шаг 1): посчитано в BuildCore до Slim;
            // null — снимок актуален / финал не принят / фича терминальна (поля в JSON нет).
            FinalStaleRequirements = finalStale,
        }.WithMeta(meta);
    }

    // B02: метастрока шапки. stages == null — легаси (графа нет). Снятые (skipped) этапы в
    // знаменатель не входят; ветки = макс. число оставшихся этапов в одной колонке.
    internal static FeatureRunMeta BuildMeta(IReadOnlyList<FeatureStage>? stages)
    {
        if (stages is null) return new FeatureRunMeta();
        var live = stages.Where(s => s.State != "skipped").ToList();
        int total = live.Count;
        int done = live.Count(s => s.State == "done");
        return new FeatureRunMeta
        {
            StagesDone = done,
            StagesTotal = total,
            ParallelBranches = total == 0 ? 1 : live.GroupBy(s => s.Column).Max(g => g.Count()),
            ProgressPct = total == 0 ? 0 : (int)Math.Round(done * 100.0 / total, MidpointRounding.AwayFromZero),
            Approx = false,
        };
    }

    // ─── G3 (разрез 2 §1.7): список стадий конвейера (B5, расширенный до графа) ────────────
    // Без подтверждённого маршрута (epic.Workflow == null) — фиксированный список легаси
    // (байт в байт к прежнему stageDefs): старые фичи не ломаются; новые поля легаси-стадии
    // описывают существующую цепь: id = ключ, роль = роль её задач, After/Column пусты
    // (графа нет). С маршрутом — стадии из графа Workflow.Stages в топологическом порядке.
    // Вид стадии — по Role этапа (вердикт R-B5 (a): после G1 id этапа — не роль, и проверка id
    // через StageRoles молча выбрасывала графовые этапы): ключ — ОДНА таблица
    // FeatureTimeMath.RoleToStage (step → prod, остальные — собой), второй таблицы здесь нет;
    // параллельные этапы одной роли имеют общий ключ и различаются Id/Column/After (граф C3a).
    // Задачи распределяются по этапам: по слепку Stage.StageId, без слепка — WorkflowGraph.
    // StageFor (TaskStageId); своей реализации «какой этап у задачи» здесь нет. Снятые маршрутом
    // стадии в проекцию НЕ попадают (решение Андрея: пропуски в графе не показываем, данные о
    // пропуске — в Workflow.Skipped). Роль вне StageRoles — вне проекции: валидатор шаблона
    // (WorkflowRules.Validate) не пропускает её на записи, здесь — защита от битых данных.
    // Повтор id этапа (битые данные) не даёт второй копии стадии (правило B5 «повтор роли →
    // одна стадия prod»: в линейном маршруте id = роль, повтор роли = повтор id). Пустой граф —
    // пустой список (проектор не падает; activeIndex для пустого списка — -1, см. BuildCore).
    private static (string key, string id, string role, string? lane, string? title, List<string> after, int column,
        List<TaskItem> tasks)[] BuildStageDefs(
        TaskItem epic,
        List<TaskItem> cut, List<TaskItem> design, List<TaskItem> plan, List<TaskItem> steps,
        List<TaskItem> reviews, List<TaskItem> qa, TaskItem? final, TaskItem? merge,
        IReadOnlyList<RouteStage>? proposedStages = null)
    {
        var byKey = new Dictionary<string, List<TaskItem>>(StringComparer.Ordinal)
        {
            ["cut"] = cut,
            ["design"] = design,
            ["plan"] = plan,
            ["prod"] = steps,
            ["review"] = reviews,
            ["qa"] = qa,
            ["final"] = final is not null ? [final] : [],
            ["merge"] = merge is not null ? [merge] : [],
        };

        // Подтверждённый маршрут читаем буквально: пустой (или null) граф — пустой
        // конвейер, не откат к легаси: легаси — только отсутствие Workflow.
        // Предложение (Workflow == null) с известным составом шаблона рисуется настоящим
        // маршрутом: колонки и After — из графа шаблона (WorkflowGraph.Resolve), а не легаси-цепью
        // в одной колонке, которую фронт читает как «параллельно» (дефект a5bca2c5). Без состава
        // шаблона (шаблон не найден) — прежний легаси-список.
        var routeStages = epic.Workflow?.Stages ?? (proposedStages is { Count: > 0 } ? proposedStages : null);
        if (routeStages is not null)
        {
            var route = routeStages;
            var columns = WorkflowGraph.Columns(route);
            // Задача → этап (разрез 2 §1.7): id этапа; null — роль вне графа, задача вне
            // проекции (как раньше).
            var stageIdByTask = new Dictionary<string, string>(StringComparer.Ordinal);
            foreach (var bucket in byKey.Values)
                foreach (var t in bucket)
                    if (TaskStageId(route, t) is { } sid)
                        stageIdByTask[t.Id] = sid;

            var defs = new List<(string, string, string, string?, string?, List<string>, int, List<TaskItem>)>();
            var seen = new HashSet<string>(StringComparer.Ordinal);
            foreach (var stage in route)
            {
                if (!WorkflowRules.StageRoles.Contains(stage.Role)) continue;
                if (!seen.Add(stage.Id)) continue;
                var key = FeatureTimeMath.RoleToStage(stage.Role);
                // Имя — из RouteStage.Title (G7): из шаблона на лету не берём (И7).
                defs.Add((key, stage.Id, stage.Role, stage.Lane, stage.Title, stage.After, columns[stage.Id],
                    byKey[key].Where(t => stageIdByTask.TryGetValue(t.Id, out var tid) && tid == stage.Id).ToList()));
            }
            return defs.ToArray();
        }

        // Легаси: порядок жизненного цикла, «design» — необязательный этап после «cut» (W4-DES-B).
        // Новые поля описывают существующую цепь: id = ключ, роль — роль задач стадии
        // (TaskStageRole отображает её обратно); After/Column пусты — графа нет;
        // имени нет — оно живёт только в маршруте (G7).
        return new (string, string, string, string?, string?, List<string>, int, List<TaskItem>)[]
        {
            ("cut", "cut", TaskRoles.Cut, null, null, [], 0, cut),
            ("design", "design", TaskRoles.Design, null, null, [], 0, design),
            ("plan", "plan", TaskRoles.Plan, null, null, [], 0, plan),
            ("prod", "prod", TaskRoles.Step, null, null, [], 0, steps),
            ("review", "review", TaskRoles.Review, null, null, [], 0, reviews),
            ("qa", "qa", TaskRoles.Qa, null, null, [], 0, qa),
            ("final", "final", TaskRoles.Final, null, null, [], 0, byKey["final"]),
            ("merge", "merge", TaskRoles.Merge, null, null, [], 0, byKey["merge"]),
        };
    }

    // B11b: в графе ПРЕДЛОЖЕНИЯ стадии, выключенные в шаблоне (off), быть не должно — узел
    // исчезает, а не просто теряет признак. Словарь ProposalPresence содержит ровно стадии
    // шаблона предложения (off в него не входит), поэтому фильтр — по его ключам.
    // Применяется только к предложению с непустым словарём: легаси-фича и подтверждённый
    // маршрут словаря не имеют (словарь зовётся только при proposedRoute), их состав стадий
    // не меняется. Пустой словарь — фильтр не включаем (шаблон не найден: оставляем как было).
    private static (string key, string id, string role, string? lane, string? title, List<string> after, int column,
        List<TaskItem> tasks)[] FilterProposalStages(
        (string key, string id, string role, string? lane, string? title, List<string> after, int column,
            List<TaskItem> tasks)[] stageDefs,
        bool proposedRoute, IReadOnlyDictionary<string, string>? presenceByKey)
        => proposedRoute && presenceByKey is { Count: > 0 }
            ? stageDefs.Where(d => presenceByKey.ContainsKey(d.key)).ToArray()
            : stageDefs;

    // Роль для выбора этапа графа (G3): rework → step (как TaskManager.StageRoleOf),
    // consult → cut (задача консультации относится к стадии «Разрез», как в таблице
    // FeatureTimeMath.RoleToStage), feature/без роли — null (вне проекции).
    private static string? TaskStageRole(string? role) => role switch
    {
        TaskRoles.Rework => TaskRoles.Step,
        TaskRoles.Consult => TaskRoles.Cut,
        _ => role is not null && WorkflowRules.StageRoles.Contains(role) ? role : null,
    };

    // Задача → этап (G3, разрез 2 §1.7): по слепку Stage.StageId; без слепка (задача создана до
    // подтверждения) — WorkflowGraph.StageFor без исключения: проекция не роняет данные, которые
    // стор мог содержать. Неоднозначность или неудачный выбор (битый слепок этапа, снятого
    // маршрутом) — первый подходящий этап в порядке маршрута. Подходящих нет — null: задача
    // вне проекции (как раньше).
    // B11: true — этап шаблона предложения optional («по решению»), false — on; null — признака
    // нет (легаси/подтверждённый маршрут, шаблон не найден, этапа с таким ключом в шаблоне нет).
    private static bool? ByDecisionOf(bool proposedRoute, IReadOnlyDictionary<string, string>? presenceByKey, string key)
        => proposedRoute && presenceByKey is not null && presenceByKey.TryGetValue(key, out var presence)
            ? presence == WorkflowStagePresence.Optional
            : null;

    private static string? TaskStageId(IReadOnlyList<RouteStage> route, TaskItem t)
    {
        var role = TaskStageRole(t.Role);
        if (role is null) return null;
        var choice = WorkflowGraph.StageFor(route, role, t.Lane,
            t.Stage?.StageId is { Length: > 0 } sid ? sid : null);
        if (choice.Ok) return choice.StageId;
        return route.FirstOrDefault(s => s.Role == role)?.Id;
    }

    // ─── Б1.2: лента событий фичи (волна 2 «Обзор фич», разрез §2) ─────────────────────────
    // Чистая проекция FeatureRun → события БЕЗ хранилища: каждое событие выводится из полей
    // TaskItem/витков. На ней золотые тесты (FeatureEventsTests) — internal, как BuildIndexCore/
    // BuildRow. sessionId наружу только если в снимке сессий владельца (иначе null — fail-closed,
    // как KeySession/AttentionOf); reason ≤ 200 символов. Честное ограничение: видна ПОСЛЕДНЯЯ
    // пара старт/стоп задачи (TaskItem держит одно ClaudeStartedAt/ExecutorStoppedAt) — журнал
    // не заводим.
    internal static List<FeatureEvent> BuildEvents(
        FeatureRun run,
        IReadOnlyCollection<FeatureIndexSession> sessions,
        IReadOnlyList<FeatureJournalEntry>? journal = null)
    {
        ArgumentNullException.ThrowIfNull(run);
        ArgumentNullException.ThrowIfNull(sessions);

        // Живые сессии владельца: sessionId события наружу только если в этом множестве.
        var live = new HashSet<string>(sessions.Select(s => s.Id));

        // Номер витка: из УЖЕ вычисленных FeatureRound (цепочки шагов + стадии qa/final) —
        // N берём, арифметику (N = i + 1) не пересчитываем. Ревью, попавшее в несколько цепочек
        // (связка многие-ко-многие), даёт минимальный N (детерминизм).
        var roundByTask = new Dictionary<string, int>();
        void AddRound(FeatureRound r)
        {
            if (r.ReviewTaskId is null) return;
            if (roundByTask.TryGetValue(r.ReviewTaskId, out var cur))
                roundByTask[r.ReviewTaskId] = Math.Min(cur, r.N);
            else
                roundByTask[r.ReviewTaskId] = r.N;
        }
        foreach (var chain in run.StepChains)
            foreach (var r in chain.Rounds)
                AddRound(r);
        foreach (var stage in run.Stages)
            foreach (var r in stage.Rounds)
                AddRound(r);
        int? RoundOf(TaskItem t) => roundByTask.TryGetValue(t.Id, out var n) ? n : null;

        // Все задачи фичи: эпик + шаги/доработки + ревью + проверки + финал + мерж + cut +
        // design + plan + безролевые (W4-DES-B: хронология — ВСЕ задачи с featureId).
        var tasks = new List<TaskItem> { run.Epic };
        tasks.AddRange(run.Steps);
        tasks.AddRange(run.Reviews);
        tasks.AddRange(run.Qa);
        if (run.Final is not null) tasks.Add(run.Final);
        if (run.Merge is not null) tasks.Add(run.Merge);
        tasks.AddRange(run.Cut);
        tasks.AddRange(run.Design);
        tasks.AddRange(run.Plan);
        tasks.AddRange(run.Unroled);

        var events = new List<FeatureEvent>();
        // sessionId: LinkedSessionId задачи, наружу только если в снимке владельца (fail-closed).
        string? SessionOf(TaskItem t) => t.LinkedSessionId is not null && live.Contains(t.LinkedSessionId)
            ? t.LinkedSessionId : null;
        // Событие задачи: kind/at/reason/round задаёт вид, остальное (role/stepRef/personaId/
        // sessionId/projectId) — атрибуты самой задачи. Порядок аргументов — контракт §2:
        // at, kind, taskId, role, stepRef?, personaId?, sessionId?, round?, reason?, projectId?.
        void Add(TaskItem t, string kind, DateTime at, string? reason, int? round = null) =>
            events.Add(new FeatureEvent(at, kind, t.Id, t.Role, t.StepRef, t.PersonaId,
                SessionOf(t), round, reason, t.ProjectId));

        foreach (var t in tasks)
        {
            // created — всегда (момент создания задачи).
            Add(t, "created", t.CreatedAt, null);

            // started — последний старт исполнителя (ClaudeStartedAt); журнал не заводим.
            if (t.ClaudeStartedAt is not null)
                Add(t, "started", t.ClaudeStartedAt.Value, null);

            // stopped — только у незакрытой (InProgress) задачи с валидной пометкой остановки
            // (HasValidStopMark — то же правило, что у Attention: guard от stale-пометки).
            // reason = ExecutorStopReason.
            if (t.Status == TaskItemStatus.InProgress && HasValidStopMark(t))
                Add(t, "stopped", t.ExecutorStoppedAt!.Value, Truncate(t.ExecutorStopReason));

            // waiting — «ждёт вас» (AwaitingHumanSince); reason = AwaitingHumanReason.
            if (t.AwaitingHumanSince is not null)
                Add(t, "waiting", t.AwaitingHumanSince.Value, Truncate(t.AwaitingHumanReason));

            // dropped — снято человеком (DroppedByHumanAt); причины в модели нет.
            if (t.DroppedByHumanAt is not null)
                Add(t, "dropped", t.DroppedByHumanAt.Value, null);

            // Терминальное событие задачи — одно, по приоритету:
            //   вердикт (accepted/awr/returned/withdrawn) — ревью/проверка/финал с вердиктом
            //     (+ номер витка из FeatureRound);
            //   merged — мерж закрыт; closed — эпик закрыт; completed — прочая задача Done.
            if (t.CompletedAt is not null)
            {
                var verdict = t.Verification?.Verdict;
                if (verdict is TaskVerdicts.Accepted or TaskVerdicts.AcceptedWithRemarks
                    or TaskVerdicts.Returned or TaskVerdicts.Withdrawn)
                {
                    Add(t, verdict, t.CompletedAt.Value, Truncate(t.Verification!.Notes), RoundOf(t));
                }
                else if (t.Role == TaskRoles.Merge && run.State == FeatureStates.Merged)
                {
                    // «merged» — только когда фича реально смержена (State == merged). Частичный
                    // мерж (merge Done, финал не принят, эпик открыт) — не «merged», а обычное
                    // завершение задачи (else → completed): фича ещё открыта.
                    Add(t, "merged", t.CompletedAt.Value, null);
                }
                else if (t.Role == TaskRoles.Feature)
                {
                    Add(t, "closed", t.CompletedAt.Value, null);
                }
                else
                {
                    Add(t, "completed", t.CompletedAt.Value, null);
                }
            }
        }

        // «Запущена из очереди» (волна 6): автоснятие очереди пишет hold_cleared с by=queue —
        // в полях TaskItem следа нет, поэтому событие берётся из журнала (если он передан).
        if (journal is not null)
            foreach (var e in journal)
                if (e.Kind == "hold_cleared" && e.By == FeatureHoldBy.Queue)
                    Add(run.Epic, "started_from_queue", e.At, "Фича запущена из очереди");

        // Порядок: at desc, при равенстве — taskId (детерминизм).
        return events
            .OrderByDescending(e => e.At)
            .ThenBy(e => e.TaskId)
            .ToList();
    }

    // ─── Б-pl: документы фичи (волна 3 «Обзор фич», вкладка «Планы и макеты») ────────────────
    // Чистая проекция FeatureRun → List<FeaturePlan> БЕЗ хранилища: разрез (cut), дизайн (design),
    // план (plan) и консультация (consult) фичи — СПИСОК документов вкладки, без текста.
    // Text (ResultMarkdown) в ответ НЕ попадает: вкладка берёт список, текст подгружает по клику
    // (GET /api/tasks/{id}). Считается по ПОЛНОМУ (необлегчённому) run ДО SlimRun: Slim обнуляет
    // ResultMarkdown, а hasText/mockupPaths — из него.
    //
    // Источник: run.Cut (несёт cut И consult) + run.Design (design) + run.Plan (plan). Роль — из
    // TaskItem.Role как есть (step в документы не попадает, догадок по заголовку нет). hasText —
    // ResultMarkdown не пуст после Trim; mockupPaths — пути файлов документа: макеты из
    // ResultMarkdown (docs/mockups/….{html,md}) + файлы, которые задача сама приложила через
    // LinkedFiles (M5: ADR, спеки, записки вне docs/mockups не должны теряться в разделе).
    // FS-B0: в LinkedFiles берётся только материал или макет (FeatureMaterials.IsMaterial /
    // IsMockup) — код, тесты и файлы вне docs/ в «Прочие документы» не едут никогда.
    // distinct регистронезависимо, порядок появления (сначала текст, потом linkedFiles),
    // пути с «..» отброшены.
    //
    // Порядок списка: роль (cut → interview → design → plan → consult), внутри роли — по CreatedAt.
    // Общий потолок — 30 путей на фичу (FeatureMaterials.Cap), а не 20 на задачу: кандидаты
    // обходятся свежие-сверху (по CreatedAt desc) — пути свежих задач занимают бюджет первыми,
    // старые обрезаются. Внутри задачи порядок кандидатов сохраняется.
    public static List<FeaturePlan> BuildPlans(FeatureRun run)
    {
        ArgumentNullException.ThrowIfNull(run);

        // cut/consult — из run.Cut (там обе роли); interview — из run.Interview; design —
        // из run.Design; plan — из run.Plan. Роль — из TaskItem.Role как есть (у задач
        // run.Cut/run.Interview/run.Design/run.Plan она всегда non-null: cut/consult/
        // interview/design/plan).
        var cut = run.Cut.Where(t => t.Role == TaskRoles.Cut).ToList();
        var interview = run.Interview.Where(t => t.Role == TaskRoles.Interview).ToList();
        var design = run.Design.Where(t => t.Role == TaskRoles.Design).ToList();
        var consult = run.Cut.Where(t => t.Role == TaskRoles.Consult).ToList();
        var plan = run.Plan.Where(t => t.Role == TaskRoles.Plan).ToList();

        // Порядок: cut → interview → design → plan → consult; внутри роли — по CreatedAt
        // (OrderBy стабилен: равные CreatedAt сохраняют порядок, в котором задачи дал вызывающий).
        var ordered = new List<TaskItem>();
        ordered.AddRange(cut.OrderBy(t => t.CreatedAt));
        ordered.AddRange(interview.OrderBy(t => t.CreatedAt));
        ordered.AddRange(design.OrderBy(t => t.CreatedAt));
        ordered.AddRange(plan.OrderBy(t => t.CreatedAt));
        ordered.AddRange(consult.OrderBy(t => t.CreatedAt));

        // Бюджет на фичу (FS-B0): задачи обходятся свежие-сверху; дубли (в т.ч. между задачами)
        // схлопываются регистронезависимо; суммарно не более FeatureMaterials.Cap путей.
        var budget = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var pathsByTask = new Dictionary<string, List<string>>();
        foreach (var t in ordered.OrderByDescending(t => t.CreatedAt))
        {
            var kept = new List<string>();
            foreach (var p in MockupPaths(t))
            {
                if (budget.Count >= FeatureMaterials.Cap) break;
                if (budget.Add(p)) kept.Add(p);
            }
            pathsByTask[t.Id] = kept;
        }

        return ordered
            .Select(t => new FeaturePlan(
                t.Id,
                t.Role ?? "",
                t.Title,
                t.PersonaId,
                t.CreatedAt,
                t.CompletedAt,
                HasText(t),
                pathsByTask[t.Id],
                // S-DL: версия и состояние решения — с задачи-артефакта (единственный стор),
                // не из карточки в чате: страница фичи и карточка не могут разойтись.
                t.ResultVersion,
                t.StageDecision?.State,
                t.StageDecision?.By is { Length: > 0 } by ? by : null,
                t.StageDecision?.At))
            .ToList();
    }

    // hasText: ResultMarkdown не пуст после Trim (null/""/пробелы → false).
    private static bool HasText(TaskItem t) => !string.IsNullOrWhiteSpace(t.ResultMarkdown);

    // Пути файлов документа (M5): макеты из ResultMarkdown (docs/mockups/….{html,md}) + файлы,
    // которые задача приложила через LinkedFiles (ADR, спеки, записки — вне docs/mockups).
    // Порядок: сначала пути из текста (порядок появления), затем из LinkedFiles (как приложены).
    // FS-B0: из LinkedFiles берётся только материал или макет (FeatureMaterials.IsMaterial /
    // IsMockup): код, тесты и файлы вне docs/ — шум группы «Прочие документы», в список не
    // входят никогда; макеты остаются — их читает «Упомянут в» у карточки макета.
    // distinct регистронезависимо, пустые и пути с «..» (pathtraversal) отброшены.
    // Потолок — общий на фичу в BuildPlans (FeatureMaterials.Cap), не на задачу.
    // Пустой источник → []. internal — для карточки результата этапа (TaskExecutionService,
    // Main): те же пути, но без бюджета фичи (у карточки макеты только своей задачи).
    internal static List<string> MockupPaths(TaskItem t)
    {
        var paths = new List<string>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var text = t.ResultMarkdown;
        if (!string.IsNullOrEmpty(text))
        {
            foreach (System.Text.RegularExpressions.Match m in MockupPathRegex.Matches(text))
            {
                var p = m.Value;
                // «..» — выход за docs/mockups (pathtraversal) → отбрасываем.
                if (p.Contains("..")) continue;
                if (seen.Add(p)) paths.Add(p);
            }
        }
        // LinkedFiles — намеренные приложения задачи (контракт: пути от корня через /):
        // та же безопасность (пустые и с «..» отброшены), плюс правило материала (FS-B0).
        foreach (var p in t.LinkedFiles)
        {
            if (string.IsNullOrWhiteSpace(p) || p.Contains("..")) continue;
            if (!FeatureMaterials.IsMaterial(p) && !FeatureMaterials.IsMockup(p)) continue;
            if (seen.Add(p)) paths.Add(p);
        }
        return paths;
    }

    // docs/mockups/ + путь из [A-Za-z0-9._/-] + «.html»/«.md».
    private static readonly System.Text.RegularExpressions.Regex MockupPathRegex =
        new(@"docs/mockups/[A-Za-z0-9._/-]+\.(html|md)", System.Text.RegularExpressions.RegexOptions.Compiled);

    // reason ≤ 200 символов (обрезка по кодовым позициям; null — как есть). internal — для золотого
    // теста (ClaudeHomeServer.Tasks.Tests): кириллица (1 кодовая точка = 1 UTF-16-единица) и
    // суррогатные пары (эмодзи, 2 единицы) не рвутся — разорванный старший суррогат отбрасывается.
    internal static string? Truncate(string? s)
    {
        if (s is null) return null;
        if (s.Length <= 200) return s;
        var cut = s.AsSpan(0, 200);
        // s[..200] режет по UTF-16-единицам: если 200-я позиция — старший суррогат пары, пара
        // разорвана (висит без младшего) → отбрасываем его, чтобы не оставлять висячий суррогат.
        if (char.IsHighSurrogate(cut[^1])) cut = cut.Slice(0, cut.Length - 1);
        return cut.ToString();
    }

    // Облегчённая копия задачи для выхода агрегата: TaskListItem (без Description/ResultMarkdown,
    // с маркером listItem — фронт догрузит полную карточку по id) + без Verification.Notes,
    // Repro, подзадач, файлов и меток. Остальные поля — как есть (роль, статус, связи, времена).
    private static TaskItem Slim(TaskItem t)
    {
        var item = TaskListItem.From(t);
        item.Verification = t.Verification is null
            ? null
            : new TaskVerification
            {
                VerifiedAt = t.Verification.VerifiedAt,
                PersonaId = t.Verification.PersonaId,
                Verdict = t.Verification.Verdict,
            };
        item.Repro = null;
        item.LinkedFiles = [];
        item.Subtasks = [];
        item.Labels = [];
        return item;
    }

    private static List<TaskItem> SlimAll(List<TaskItem> tasks) => tasks.Select(Slim).ToList();

    // Облегчённая копия агрегата (контракт master для списков/ответа): коллекции задач заменяются
    // облегчёнными копиями (Slim), вычисленные поля (стадии/цепочки/счётчики/«сейчас»/тревога)
    // передаются по ссылке — они уже вычислены по исходным задачам. Страница фичи (GetFeature)
    // сначала считает ленту событий (BuildEvents) по ПОЛНОМУ run, а в ответ run облегчает SlimRun.
    internal static FeatureRun SlimRun(FeatureRun run) => new FeatureRun
    {
        FeatureId = run.FeatureId,
        Epic = Slim(run.Epic),
        Steps = SlimAll(run.Steps),
        Reviews = SlimAll(run.Reviews),
        Qa = SlimAll(run.Qa),
        Final = run.Final is null ? null : Slim(run.Final),
        Merge = run.Merge is null ? null : Slim(run.Merge),
        Merges = run.Merges,
        WaveAfterMerge = run.WaveAfterMerge,
        AwaitingHumanSince = run.AwaitingHumanSince,
        AwaitingHumanReason = run.AwaitingHumanReason,
        Hold = run.Hold,
        Verdicts = run.Verdicts,
        Progress = run.Progress,
        Ready = run.Ready,
        Cut = SlimAll(run.Cut),
        Interview = SlimAll(run.Interview),
        Design = SlimAll(run.Design),
        Plan = SlimAll(run.Plan),
        ActivePlanIds = run.ActivePlanIds,
        Unroled = SlimAll(run.Unroled),
        Stages = run.Stages,
        StepChains = run.StepChains,
        ReturnsBySource = run.ReturnsBySource,
        Lanes = run.Lanes,
        Now = run.Now,
        Interrupted = run.Interrupted,
        State = run.State,
        Attention = run.Attention,
        Queue = run.Queue,
        StepsAccepted = run.StepsAccepted,
        StepsTotal = run.StepsTotal,
        StepProgress = run.StepProgress,
        StagesPassed = run.StagesPassed,
        StagesTotal = run.StagesTotal,
        LastActivityAt = run.LastActivityAt,
        Quiet = run.Quiet,
        Closed = run.Closed,
        Summary = run.Summary,
        PostMergeTails = run.PostMergeTails,
        // Диалог мержа показывает хвост поимённо и отправляет решение по этим ключам: список
        // обязан пережить облегчение (тот же смысл, что с PostMergeTails).
        ClosedTailKeys = run.ClosedTailKeys,
        Tracker = run.Tracker,
        // Покрытие требованиями переживает облегчение (шаг 3A): страницу фичи ответ читает
        // из облегчённого run, расчёт уже сделан в BuildCore до Slim.
        UncoveredRequirementIds = run.UncoveredRequirementIds,
        // Устаревание финала переживает облегчение (та же семантика, что UncoveredRequirementIds):
        // расчёт сделан в BuildCore до Slim, диалог мержа и отказ (шаг 2) читают из облегчённого run.
        FinalStaleRequirements = run.FinalStaleRequirements,
    }.WithMeta(run.Meta);

    // ─── Б2: хелперы и вычислители цепочек/возвратов/линий ─────────────────────────────────

    // Старт задачи: ClaudeStartedAt (запуск исполнителя), иначе CreatedAt.
    internal static DateTime TaskStart(TaskItem t) => t.ClaudeStartedAt ?? t.CreatedAt;

    // Исход витка: вердикт задачи, если он один из четырёх; иначе «running» (открыт, вердикта нет).
    internal static string RoundVerdict(TaskItem t)
    {
        var v = t.Verification?.Verdict;
        return v is TaskVerdicts.Returned or TaskVerdicts.AcceptedWithRemarks
            or TaskVerdicts.Accepted or TaskVerdicts.Withdrawn
            ? v
            : "running";
    }

    // Виток-возврат: returned или accepted_with_remarks (работа вернулась к исполнителю).
    internal static bool IsReturn(string verdict) =>
        verdict is TaskVerdicts.Returned or TaskVerdicts.AcceptedWithRemarks;

    // Источник возврата: роль задачи → review | qa | final; прочее → null.
    internal static string? RoleToSource(string? role) => role switch
    {
        TaskRoles.Review => "review",
        TaskRoles.Qa => "qa",
        TaskRoles.Final => "final",
        _ => null,
    };

    // Нормализация линии как laneOf во фронтовом PipelineFlow.tsx:
    // back/backend/бэк/бэкенд → back; front/frontend/фронт/фронтенд → front; прочее → other.
    internal static string NormalizeLane(string? lane)
    {
        var l = (lane ?? "").Trim().ToLowerInvariant();
        if (l is "back" or "backend" or "бэк" or "бэкенд") return "back";
        if (l is "front" or "frontend" or "фронт" or "фронтенд") return "front";
        return "other";
    }

    // (Роль → ключ стадии — общий FeatureTimeMath.RoleToStage, дедуп с FeatureTimeline, минор 8.
    // Эпик (feature) в «Сейчас» не доходит: он контейнер фичи и исключён из Now, см. Build.)

    // Возвраты по источникам: для каждого источника (ревью/проверка/финал) — число возвратов
    // (витки — задачи-носители вердикта returned), сколько из них открыто (их доработка
    // ещё не done) и сколько виток принято с замечаниями (accepted_with_remarks: принято, работа
    // к исполнителю не возвращалась — в Count и в Open не входит). «Доработка» — rework-задача,
    // чей ReviewOf ссылается на задачу-источник.
    // Риски мержа из уже посчитанных учёта шагов и сверки трекера; порядок фиксирован, нули не кладём.
    // «open» — живое (Work + Review минус закрытый хвост), «tail» — закрытый хвост (§8.3): сданные,
    // но не принятые шаги. Деление точное: ClosedTail ⊆ Review + Work, поэтому open + tail равен
    // прежнему open (сторож FeatureStepProgressTests) — диалог мержа видит то же число, что и раньше,
    // но разделённым на «ещё можно вести» и «решение о снятии».
    internal static List<FeatureMergeRisk> BuildMergeRisks(FeatureStepProgress progress, int trackerCount)
    {
        var risks = new List<FeatureMergeRisk>();
        if (progress.NotCreated > 0) risks.Add(new(FeatureMergeRiskKinds.NotCreated, progress.NotCreated));
        // Открытые доработки после мержа вне корзин, но мерж они держат так же (FS-PB2).
        int open = progress.Work + progress.Review - progress.ClosedTail
            + (progress.FollowUpTotal - progress.FollowUpAccepted);
        if (open > 0) risks.Add(new(FeatureMergeRiskKinds.Open, open));
        if (progress.ClosedTail > 0) risks.Add(new(FeatureMergeRiskKinds.Tail, progress.ClosedTail));
        if (trackerCount > 0) risks.Add(new(FeatureMergeRiskKinds.Tracker, trackerCount));
        return risks;
    }

    private static FeatureReturnsBySource BuildReturnsBySource(
        List<TaskItem> reviews, List<TaskItem> qa, List<TaskItem> finals, List<TaskItem> steps)
    {
        var reworks = steps.Where(t => t.Role == TaskRoles.Rework).ToList();
        FeatureSourceReturns Count(List<TaskItem> tasks)
        {
            int count = 0, remarks = 0, open = 0;
            foreach (var t in tasks)
            {
                var verdict = RoundVerdict(t);
                // Открыто: есть доработка, ссылающаяся на эту задачу, и она ещё не done.
                bool reworkOpen = reworks.Any(r => r.ReviewOf is not null && r.ReviewOf.Contains(t.Id) && r.Status != TaskItemStatus.Done);
                if (verdict == TaskVerdicts.Returned)
                {
                    count++;
                    if (reworkOpen) open++;
                }
                else if (verdict == TaskVerdicts.AcceptedWithRemarks)
                {
                    // Замечания — отдельная ось: ни в Count, ни в Open (доработки по ним нет).
                    remarks++;
                }
            }
            return new FeatureSourceReturns { Count = count, Remarks = remarks, Open = open };
        }
        return new FeatureReturnsBySource
        {
            Review = Count(reviews),
            Qa = Count(qa),
            Final = Count(finals),
        };
    }

    // Шаг с наибольшим числом витков (для стадии review: строка «дольше всех D1c»).
    // Равные числа — первый по порядку; витков нет ни у кого → null.
    private static string? LongestStepRef(List<FeatureStepChain> chains)
    {
        string? best = null;
        int bestCount = 0;
        foreach (var c in chains)
            if (c.Rounds.Count > bestCount)
            {
                bestCount = c.Rounds.Count;
                best = c.StepRef;
            }
        return best;
    }

    // Б5: исполнители стадии — уникальные PersonaId задач в порядке первого появления;
    // пустые (null/"") id не включаются.
    private static List<string> StagePersonaIds(List<TaskItem> tasks)
    {
        var ids = new List<string>();
        foreach (var t in tasks)
            if (!string.IsNullOrEmpty(t.PersonaId) && !ids.Contains(t.PersonaId))
                ids.Add(t.PersonaId);
        return ids;
    }

    // Б5: исход стадии — исход последней по времени закрытой (Done) задачи стадии.
    // Порядок: 1) стадия без задач → null; 2) любая задача стадии идёт (InProgress) → "running";
    // 3) иначе — Verification.Verdict последней по CompletedAt закрытой задачи, если он один из
    //    четырёх (returned/accepted_with_remarks/accepted/withdrawn), иначе null.
    // У стадий без вердиктов (cut/plan/merge/prod) это даёт null, кроме случая, когда у задачи
    // есть Verification.Verdict (тогда он же) — ровно как требует постановка.
    // B1: задачи-поиски (searchIds — структурный признак, не имя) исход стадии не дают: даже
    // у исторической записи с accepted вердикт поиска — не суждение о коде, стадия его не показывает.
    private static string? StageVerdict(List<TaskItem> tasks, HashSet<string>? searchIds = null)
    {
        if (tasks.Count == 0)
            return null;
        if (tasks.Any(t => t.Status == TaskItemStatus.InProgress))
            return "running";

        var last = tasks
            .Where(t => searchIds is null || !searchIds.Contains(t.Id))
            .Where(t => t.Status == TaskItemStatus.Done)
            .OrderByDescending(t => t.CompletedAt ?? t.CreatedAt)
            .FirstOrDefault();
        if (last is null)
            return null;

        var v = last.Verification?.Verdict;
        return v is TaskVerdicts.Returned or TaskVerdicts.AcceptedWithRemarks
            or TaskVerdicts.Accepted or TaskVerdicts.Withdrawn
            ? v
            : null;
    }

    // ─── Б2: границы, длительность, пересечение, исполнители стадий ───────────────────────────

    // Б2: начало стадии — минимальный ClaudeStartedAt задач стадии; null — ни одна не стартовала.
    private static DateTime? StageFirstStartedAt(List<TaskItem> tasks)
        => tasks.Where(t => t.ClaudeStartedAt is not null).Min(t => t.ClaudeStartedAt);

    // Б2: конец ЗАКРЫТОЙ стадии — максимальный CompletedAt, ТОЛЬКО если все задачи стадии
    // закрыты (Done), иначе null. Это stageEnd для длительности и пересечения: у незакрытой
    // стадии конца нет, её интервалы открыты до now. Край полосы Ганта — StageBarEnd.
    // Done-задача без CompletedAt (аномалия данных) в max не входит (ранее подставлялся
    // CreatedAt — конец мог оказаться позже реального: новая задача, созданная позже
    // закрытия старой).
    private static DateTime? StageLastCompletedAt(List<TaskItem> tasks)
    {
        if (tasks.Count == 0 || !tasks.All(t => t.Status == TaskItemStatus.Done))
            return null;
        var completed = tasks
            .Where(t => t.CompletedAt is not null)
            .Select(t => t.CompletedAt!.Value)
            .ToList();
        return completed.Count > 0 ? completed.Max() : null;
    }

    // Пометка остановки валидна, только если позже старта — тот же guard, что у Attention
    // (:132) и журнала (:649): после перезапуска MarkClaudeStarted сбрасывает пометку, но
    // она может не успеть сброситься; «устаревшая» пометка (раньше ClaudeStartedAt) — не остановка.
    internal static bool HasValidStopMark(TaskItem t)
        => t.ExecutorStoppedAt is not null
        && (t.ClaudeStartedAt is null || t.ExecutorStoppedAt > t.ClaudeStartedAt);

    // W5-DEF (правый край полосы Ганта; хвост ревью 4aea41632 п.5). Край покрывает интервал,
    // в котором стадия была в работе. Стадия в работе — есть незакрытая (не Done) задача без
    // валидной пометки остановки (в том числе с «устаревшей» пометкой — она не остановка):
    // ход реально идёт, ждёт человека/устройства или дал результат и не закрыт — тот же верх
    // минуты, что у IntervalOf (интервал незакрытой задачи открыт до now): край = now. Вставшая
    // стадия — край по моменту остановки (последняя активность). Не в работе — max CompletedAt
    // закрытых (совпадает с концом стадии). Активности не было — null. Длительность не
    // затрагивается: её stageEnd — конец закрытой стадии (StageLastCompletedAt), край полосы
    // интервалы не растягивает.
    private static DateTime? StageBarEnd(List<TaskItem> tasks, DateTime now)
    {
        if (tasks.Count == 0)
            return null;
        if (tasks.Any(t => t.Status == TaskItemStatus.InProgress && !HasValidStopMark(t)))
            return now;
        DateTime? end = null;
        foreach (var t in tasks)
        {
            var e = t.Status == TaskItemStatus.Done ? t.CompletedAt
                : HasValidStopMark(t) ? t.ExecutorStoppedAt : null;
            if (e is not null && (end is null || e > end)) end = e;
        }
        return end;
    }

    // Б2: интервал задачи: [ClaudeStartedAt, конец]. Не стартовала (нет ClaudeStartedAt) →
    // интервала нет. Конец: CompletedAt; у вставшей (InProgress с валидной пометкой остановки)
    // — момент остановки (минуты вставшей стадии не растут до now); иначе — now (задача идёт)
    // или конец стадии (stageEnd: Done-задача без CompletedAt в закрытой стадии не растягивает
    // интервал до now, иначе длительность закрытой стадии росла со временем). Конец раньше
    // начала (аномалия) → нулевая длительность.
    private static (DateTime start, DateTime end)? IntervalOf(TaskItem t, DateTime now, DateTime? stageEnd = null)
    {
        if (t.ClaudeStartedAt is null) return null;
        var end = t.CompletedAt
            ?? (t.Status == TaskItemStatus.Done ? stageEnd : null)
            ?? (t.Status == TaskItemStatus.InProgress && HasValidStopMark(t) ? t.ExecutorStoppedAt!.Value : now);
        return (t.ClaudeStartedAt.Value, end < t.ClaudeStartedAt.Value ? t.ClaudeStartedAt.Value : end);
    }

    // Б2: длительность по часам стены (минуты): ОБЪЕДИНЕНИЕ интервалов задач стадии —
    // параллельные задачи не складываются (объединение, не сумма). Округление вверх до минуты;
    // стадия без интервалов → 0. stageEnd (конец стадии, null — стадия не закрыта) — конец
    // интервала Done-задачи без CompletedAt (не растягивается до now).
    private static int StageApproxMinutes(List<TaskItem> tasks, DateTime now, DateTime? stageEnd = null)
    {
        var intervals = tasks
            .Select(t => IntervalOf(t, now, stageEnd))
            .Where(iv => iv is not null)
            .Select(iv => iv!.Value)
            .OrderBy(iv => iv.start)
            .ToList();
        if (intervals.Count == 0)
            return 0;

        var total = TimeSpan.Zero;
        var (curStart, curEnd) = intervals[0];
        foreach (var (start, end) in intervals.Skip(1))
        {
            if (start <= curEnd)
            {
                if (end > curEnd) curEnd = end;
            }
            else
            {
                total += curEnd - curStart;
                (curStart, curEnd) = (start, end);
            }
        }
        total += curEnd - curStart;
        return (int)Math.Ceiling(total.TotalMinutes);
    }

    // Б2: пересечение с идущим — интервалы стадии пересекаются с интервалами задач ДРУГОЙ стадии,
    // которая ещё идёт (имеет ≥1 задачу, не все Done). Стадия без интервалов → false.
    // Пересечение строгое (положительный нахлёст): касание «подряд» (конец одного = старт
    // другого) пересечением не считается.
    private static bool StageOverlapsActive(
        int index, (string key, string id, string role, string? lane, string? title, List<string> after, int column,
            List<TaskItem> tasks)[] stageDefs, DateTime now)
    {
        var selfEnd = StageLastCompletedAt(stageDefs[index].tasks);
        var selfIntervals = stageDefs[index].tasks
            .Select(t => IntervalOf(t, now, selfEnd))
            .Where(iv => iv is not null)
            .Select(iv => iv!.Value)
            .ToList();
        if (selfIntervals.Count == 0)
            return false;

        for (int j = 0; j < stageDefs.Length; j++)
        {
            if (j == index) continue;
            var other = stageDefs[j].tasks;
            // «Ещё идёт»: задачи есть и хотя бы одна не закрыта (Done).
            if (other.Count == 0 || other.All(t => t.Status == TaskItemStatus.Done))
                continue;
            if (other.Any(t =>
                    IntervalOf(t, now, StageLastCompletedAt(other)) is { } o
                    && selfIntervals.Any(iv => iv.start < o.end && o.start < iv.end)))
                return true;
        }
        return false;
    }

    // «Ход идёт сейчас» (W4-HOLD-D2, R-HOLE-D находка 4): единый критерий running — его
    // используют и статус стадии, и выборка прерывания в SetHold, чтобы «running» в двух
    // местах не расходился. Контракт §1 (:199): «Status != Done, есть LinkedSessionId и в этой
    // сессии сейчас идёт ход», а не «запускался когда-то»: у задачи, чей ход закончился
    // результатом (ClaudeResult) и ещё не закрыт, прерывать нечего — feature_held рисовал бы
    // ложный «остановлен» в ленте.
    public static bool IsTurnRunning(TaskItem t) =>
        t.Status == TaskItemStatus.InProgress
        && t.ClaudeStartedAt is not null
        && t.ExecutorStoppedAt is null
        && t.AwaitingHumanSince is null
        && t.ClaudeResult is null;

    // «Задача держится, не идёт» (дефект 4a241bee, консалт f5edf92c): её держит человек
    // (AwaitingHumanSince) или исполнитель встал (валидная пометка остановки). Статус здесь
    // НЕ проверяется: зовущие сами ограничивают InProgress (nowList, ветки ExecutorStatus),
    // закрытые отсекаются CompletedAt/Done раньше (LongestNow). Защита от устаревшей
    // пометки — та же, что у тревоги (HasValidStopMark): «устаревшая» пометка (раньше
    // ClaudeStartedAt) — не остановка, задача идёт. Единая точка правды «держится»: её
    // зовут nowList, LongestNow (FeatureBreakdown) и ветки ExecutorStatus; stoppedTask и
    // waitTask её не зовут — их половины расписаны прямо (:118–119, :133). Своей копии
    // правила нигде нет.
    internal static bool IsHeld(TaskItem t)
        => t.AwaitingHumanSince is not null || HasValidStopMark(t);

    // «Задача идёт»: InProgress и не held. Единая точка правды для run.now и stage.runningSince.
    internal static bool IsRunning(TaskItem t)
        => t.Status == TaskItemStatus.InProgress && !IsHeld(t);

    // Б2: статус исполнителя из полей задачи. Приоритет: running (ход идёт сейчас —
    // IsTurnRunning) → stopped (валидная пометка остановки) → waiting (AwaitingHumanSince)
    // → done (Done) → pending (остальное, в том числе не стартовала). stopped раньше wait —
    // тот же приоритет, что у тревоги и state (хвост 4a241bee): у задачи с обоими маркерами
    // тон стадии и чип исполнителя не расходятся.
    // waiting/stopped — половины IsHeld (выше, рядом с IsTurnRunning), тот же guard, что у тревоги: только
    // InProgress-задачи с валидной пометкой; закрытая вручную (Done) задача со stale-пометками
    // не «stopped»/«waiting» (тревоги по ней тоже нет), как и у тревоги. InProgress-задача со
    // stale-пометкой тоже не «stopped» — попадает в «pending»: ход не идёт, остановки нет
    // (фиксировано тестом Build_Stage_УстаревшаяПометка_СтатусPending).
    private static string ExecutorStatus(TaskItem t)
    {
        if (IsTurnRunning(t))
            return "running";
        if (t.Status == TaskItemStatus.InProgress && IsHeld(t))
            return HasValidStopMark(t) ? "stopped" : "waiting";
        if (t.Status == TaskItemStatus.Done)
            return "done";
        return "pending";
    }

    // Одна фича по id эпика (владельца ownerId). null — эпика нет.
    // sessions (P2 «расхождения в хвост хода»): узкий снимок сессий владельца — без него
    // reported_open не выдаётся вовсе (FeatureTracker fail-closed, FeatureTracker.cs:166-186),
    // с ним — тот же состав шести видов, что у страницы фичи и блока «Сверка трекера» в MCP.
    public FeatureRun? Project(string featureId, string ownerId,
        IReadOnlyCollection<FeatureIndexSession>? sessions = null)
    {
        var owner = tasks.GetByOwner(ownerId).ToList();
        var epic = owner.FirstOrDefault(t => t.Id == featureId && t.Role == TaskRoles.Feature);
        return epic is null ? null : WithQueue(Build(epic, FeatureTasks(epic, owner), null, sessions, proposalPresence: tasks.ProposalPresence, proposalRoute: tasks.ProposalRoute), owner);
    }

    // Одна фича по id эпика — ПОЛНЫЙ (необлегчённый) run: для страницы фичи (GetFeature).
    // Лента событий (BuildEvents) считается по полным задачам (reason вердикта =
    // Verification.Notes, который Slim обнуляет для списков/ответа); run для ответа
    // облегчается отдельно (SlimRun, контракт master). null — эпика нет (как у Project).
    // modelResolver (Б4) — готовая функция модели чата от контроллера: исполнители получают
    // modelLabel/modelFull (оба маршрута GetFeatures/GetFeature — одна и та же функция).
    public FeatureRun? ProjectFull(string featureId, string ownerId,
        IReadOnlyCollection<FeatureIndexSession>? sessions = null,
        Func<FeatureIndexSession, (string? Label, string? Full)>? modelResolver = null,
        Func<string, string?>? personaName = null)
    {
        var owner = tasks.GetByOwner(ownerId).ToList();
        var epic = owner.FirstOrDefault(t => t.Id == featureId && t.Role == TaskRoles.Feature);
        return epic is null ? null : WithQueue(BuildCore(epic, FeatureTasks(epic, owner), null, sessions, modelResolver, personaName, tasks.ProposalPresence, tasks.ProposalRoute), owner);
    }

    // Все фичи владельца (REST без sessionId): каждый эпик → свой FeatureRun.
    // sessions (Б7) — снимок сессий владельца: исполнители (chatId/chatArchived) fail-closed,
    // как в ProjectForSession/ProjectFull — все ветвления GetFeatures дают одинаковых исполнителей.
    // modelResolver (Б4) — как в ProjectFull: одинаковые modelLabel/modelFull во всех ветвлениях.
    public IReadOnlyList<FeatureRun> ProjectAll(string ownerId,
        IReadOnlyCollection<FeatureIndexSession>? sessions = null,
        Func<FeatureIndexSession, (string? Label, string? Full)>? modelResolver = null,
        Func<string, string?>? personaName = null)
    {
        var owner = tasks.GetByOwner(ownerId).ToList();
        var runs = owner
            .Where(t => t.Role == TaskRoles.Feature)
            .Select(epic => Build(epic, FeatureTasks(epic, owner), null, sessions, modelResolver, personaName, tasks.ProposalPresence, tasks.ProposalRoute))
            .ToList();
        ApplyQueue(runs, owner);
        return runs;
    }

    // Фичи чата (REST ?sessionId=): правило членства ЕДИНОЕ — FeatureChatMembership (W4-CHT-B,
    // контракт §2): тот же набор фич, что у индекса и вкладки «Чаты» страницы. Без снимка
    // executor-ось пуста (остаётся curator/orchestrator — как была старая локальная копия).
    // Порядок (правило v2): 1) не закрытые с Attention — по since ascending (ждущая дольше всех);
    // 2) не закрытые идущие — по max ClaudeStartedAt descending; 3) не закрытые прочие —
    // по LastActivityAt descending; 4) закрытые — по LastActivityAt descending.
    // Пилюля показывает runs[0], поэтому порядок определяет бэк, фронт его не пересортирует.
    public IReadOnlyList<FeatureRun> ProjectForSession(string sessionId, string ownerId,
        IReadOnlyCollection<FeatureIndexSession>? sessions = null,
        Func<FeatureIndexSession, (string? Label, string? Full)>? modelResolver = null,
        Func<string, string?>? personaName = null)
    {
        var owner = tasks.GetByOwner(ownerId).ToList();
        // Набор фич чата — из единого правила, не из локального фильтра по эпику.
        var snapshot = sessions ?? Array.Empty<FeatureIndexSession>();
        var featureIds = new HashSet<string>(StringComparer.Ordinal);
        if (FeatureChatMembership.BuildDetailed(owner, snapshot).TryGetValue(sessionId, out var links))
            featureIds.UnionWith(links.Keys);
        var runs = owner
            .Where(t => t.Role == TaskRoles.Feature && featureIds.Contains(t.Id))
            .Select(epic => Build(epic, FeatureTasks(epic, owner), null, sessions, modelResolver, personaName, tasks.ProposalPresence, tasks.ProposalRoute))
            .ToList();
        ApplyQueue(runs, owner);
        var ordered = OrderRuns(runs);
        // Фича, чья задача — TaskId чата, первой ВНУЗИ своего класса (открытые/закрытые),
        // не поверх класса (W4-CHT-B §2): закрытая «своя» фича не прыгает выше открытых.
        var byId = owner.ToDictionary(t => t.Id);
        var own = OwnFeatureId(sessionId, snapshot, byId);
        var open = new List<FeatureRun>();
        var closed = new List<FeatureRun>();
        foreach (var r in ordered)
            (Bucket(r) == "closed" ? closed : open).Add(r);  // merged — среди открытых
        return PreferFirst(open, r => r.FeatureId, own)
            .Concat(PreferFirst(closed, r => r.FeatureId, own))
            .ToList();
    }

    // Порядок фич (правило v2): 4 группы, внутри каждой — свой ключ сортировки.
    // internal — для золотых тестов (InternalsVisibleTo ClaudeHomeServer.Tasks.Tests).
    internal static IReadOnlyList<FeatureRun> OrderRuns(List<FeatureRun> runs)
    {
        // 5 групп — по Bucket (единая точка правды, план С0 §2: bucket и OrderRuns не
        // расходятся): attention → running → merged → idle → closed, у каждой — свой ключ сортировки.

        // 1. Не закрытые с Attention: по since ascending (ждущая дольше всех — первая).
        var withAttention = runs
            .Where(r => Bucket(r) == "attention")
            .OrderBy(r => r.Attention!.Since ?? DateTime.MaxValue)
            .ToList();

        // 2. Не закрытые идущие (Now не пуст, Attention null): по max ClaudeStartedAt descending.
        //    Now[0] — задача с самым поздним ClaudeStartedAt (Now отсортирован по убыванию).
        //    Guard: Now пуст — один «отравленный» run не должен ронять весь список/индекс
        //    (до фикса машины состояний так попадал merge-задача в Todo: state=merging →
        //    bucket=running, Now пуст → r.Now[0] падал → 500). Пустой Now → последняя
        //    активность, затем MinValue.
        var running = runs
            .Where(r => Bucket(r) == "running")
            .OrderByDescending(r => r.Now.Count > 0
                ? r.Now[0].StartedAt ?? DateTime.MinValue
                : r.LastActivityAt ?? DateTime.MinValue)
            .ToList();

        // 2а. Смерженные с открытым эпиком: по LastActivityAt descending.
        var merged = runs
            .Where(r => Bucket(r) == "merged")
            .OrderByDescending(r => r.LastActivityAt ?? DateTime.MinValue)
            .ToList();

        // 3. Не закрытые прочие (без Attention, не идут): по LastActivityAt descending.
        var other = runs
            .Where(r => Bucket(r) == "idle")
            .OrderByDescending(r => r.LastActivityAt ?? DateTime.MinValue)
            .ToList();

        // 4. Закрытые: в конец, по LastActivityAt descending.
        var closed = runs
            .Where(r => Bucket(r) == "closed")
            .OrderByDescending(r => r.LastActivityAt ?? DateTime.MinValue)
            .ToList();

        var result = new List<FeatureRun>(runs.Count);
        result.AddRange(withAttention);
        result.AddRange(running);
        result.AddRange(merged);
        result.AddRange(other);
        result.AddRange(closed);
        return result;
    }

    // Фича, чья задача — TaskId чата (executor-членство): FeatureId задачи или id эпика.
    // null — чат не исполнитель задачи фичи (оркестратор/куратор/нет TaskId) → прежний порядок.
    // internal — для тестов (InternalsVisibleTo ClaudeHomeServer.Tasks.Tests).
    internal static string? OwnFeatureId(
        string sessionId,
        IReadOnlyCollection<FeatureIndexSession> sessions,
        IReadOnlyDictionary<string, TaskItem> byId)
    {
        var session = sessions.FirstOrDefault(s => s.Id == sessionId);
        if (session?.TaskId is null) return null;
        if (!byId.TryGetValue(session.TaskId, out var task)) return null;
        return task.FeatureId ?? (task.Role == TaskRoles.Feature ? task.Id : null);
    }

    // Общий сортировщик «своя фича первой»: элемент с preferredId — первым, остальное —
    // в исходном порядке. preferredId == null или не найден → исходный список.
    // internal — для тестов; используется и ProjectForSession, и BuildIndexCore (не две копии).
    internal static IReadOnlyList<T> PreferFirst<T>(
        IReadOnlyList<T> items,
        Func<T, string> featureIdOf,
        string? preferredId)
    {
        if (preferredId is null) return items;
        var idx = -1;
        for (var i = 0; i < items.Count; i++)
            if (featureIdOf(items[i]) == preferredId) { idx = i; break; }
        if (idx < 0) return items;
        var result = new List<T>(items.Count);
        result.Add(items[idx]);
        for (var i = 0; i < items.Count; i++)
            if (i != idx) result.Add(items[i]);
        return result;
    }

    // Очередь фич (волна 6): место в очереди проекта проставляется после сборки run, когда виден
    // весь набор. Очередь проекта может быть шире набора вызывающего (индекс чата, одна фича):
    // недостающие фичи в очереди достраиваются из задач владельца — позиция не зависит от того,
    // какую выборку показывают (иначе «вторая из трёх» расходилась бы с порядком, по которому
    // очередь снимает следующую).
    private static void ApplyQueue(IReadOnlyList<FeatureRun> runs, IReadOnlyList<TaskItem> owner)
    {
        if (!owner.Any(t => t.Role == TaskRoles.Feature && t.Hold?.Reason == FeatureHoldReasons.Queue)) return;
        var known = runs.Select(r => r.FeatureId).ToHashSet(StringComparer.Ordinal);
        var extra = owner
            .Where(t => t.Role == TaskRoles.Feature && t.Hold?.Reason == FeatureHoldReasons.Queue && !known.Contains(t.Id))
            .Select(epic => Build(epic, FeatureTasks(epic, owner)));
        var positions = FeatureQueuePolicy.Positions(runs.Concat(extra));
        foreach (var run in runs)
            run.Queue = positions.GetValueOrDefault(run.FeatureId);
    }

    private static FeatureRun WithQueue(FeatureRun run, IReadOnlyList<TaskItem> owner)
    {
        ApplyQueue([run], owner);
        return run;
    }

    // Эпик + все его дочерние (FeatureId == epic.Id) из уже отобранных задач владельца.
    private static List<TaskItem> FeatureTasks(TaskItem epic, IReadOnlyList<TaskItem> owner)
    {
        var all = new List<TaskItem> { epic };
        all.AddRange(owner.Where(t => t.FeatureId == epic.Id));
        return all;
    }

    // То же, но из lookup, сгруппированного по FeatureId (BuildIndexCore): эпик кладётся
    // первым (сторож Build), дочерние — по ключу lookup; полного скана owner на эпик нет.
    private static List<TaskItem> FeatureTasks(TaskItem epic, ILookup<string, TaskItem> byFeature)
    {
        var all = new List<TaskItem> { epic };
        all.AddRange(byFeature[epic.Id]);
        return all;
    }

    // ─── Б1: индекс «чат → фичи» (контракт С0, GET /api/tasks/features/index) ────────────────

    // Обёртка для REST (Б3): owner = задачи владельца (per-owner, fail-closed), сессии — узкий
    // снимок от контроллера (SessionManager). Ядро — чистая функция <see cref="BuildIndexCore"/>.
    // Задачи владельца приходят из owner-индекса TaskManager (волна 2, T2): тот же набор и
    // та же сортировка, что линейный фильтр, — без скана чужих владельцев. Правила
    // членства и порядок строк здесь не меняются: индекс только выбирает кандидатов.
    public FeatureIndex BuildIndex(
        string ownerId,
        IReadOnlyCollection<FeatureIndexSession> sessions,
        string? projectId = null,
        DateTime? now = null)
        => BuildIndexCore(tasks.GetByOwner(ownerId).ToList(), sessions, projectId, now, StartChatsFor(ownerId));

    // Б1: карта «эпик → явный чат старта» владельца; null — стор не подключён (прямая сборка).
    public IReadOnlyDictionary<string, string>? StartChatsFor(string ownerId) =>
        starts is null ? null : ConfirmedStartChats(starts.All(ownerId));

    // Б1: карта «эпик → явный выделенный чат старта» из записей саги (FeatureStartStore).
    // Пара подтверждается в резолвере привязки: ReservedChatId обязан совпасть с
    // epic.SourceSessionId, а чат — быть живым в снимке владельца. Состояние записи не
    // фильтруем: пара материализуется вместе с эпиком (до его создания строки фичи нет),
    // а смена State не меняет ни чат, ни эпик — кэш индекса от неё не зависит.
    public static IReadOnlyDictionary<string, string> ConfirmedStartChats(IEnumerable<FeatureStartRecord> records)
    {
        var map = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var r in records)
            if (!string.IsNullOrEmpty(r.ReservedEpicId) && !string.IsNullOrEmpty(r.ReservedChatId))
                map.TryAdd(r.ReservedEpicId, r.ReservedChatId);
        return map;
    }

    // Б1: ключевая привязка одной пары для старых входов переименования (шов IFeatureChatLinks).
    // Тот же резолвер, что у строки индекса (второй копии правила нет): владелец — по задачам
    // и снимку его сессий (машинный снимок: членству нужны все чаты владельца).
    public static FeatureKeyChatBinding? KeyChatOf(
        TaskItem epic,
        IReadOnlyList<TaskItem> owner,
        IReadOnlyCollection<FeatureIndexSession> snapshot,
        IReadOnlyDictionary<string, string>? startChats)
    {
        var featureTasks = owner.Where(t => t.FeatureId == epic.Id).ToList();
        var membership = FeatureChatMembership.Build(owner, snapshot);
        return KeyChatBindingOf(epic, featureTasks, snapshot, membership, startChats);
    }

    // Чистое ядро индекса (на нём золотые тесты, как на <see cref="Build"/>): задачи владельца
    // (owner) + узкий снимок сессий (sessions) → карта членства (Chats) и строки-заготовки фич
    // (Features). Хранилище сессий внутри проектора НЕ трогает (шов решён в С0).
    //
    // Членство и вид связи — ЕДИНОЕ правило FeatureChatMembership (W4-CHT-B, контракт §2):
    // здесь нет локальной копии — индекс только фильтрует и упорядочивает членство.
    //
    // Задачи группируются по FeatureId ОДИН раз (ToLookup) — уходит O(E×T) старого FeatureTasks.
    internal static FeatureIndex BuildIndexCore(
        IReadOnlyList<TaskItem> owner,
        IReadOnlyCollection<FeatureIndexSession> sessions,
        string? projectId = null,
        DateTime? now = null,
        IReadOnlyDictionary<string, string>? startChats = null)
    {
        ArgumentNullException.ThrowIfNull(sessions);
        var nowUtc = now ?? DateTime.UtcNow; // «сейчас» — для длительностей (Б2) и устаревания голоса (FS-O2c)

        // Задача по id — для OwnFeatureId («своя» фича чата — первая в своём классе).
        var byId = owner.ToDictionary(t => t.Id);
        // Эпики (role=feature) — источники строк фич.
        var epics = owner.Where(t => t.Role == TaskRoles.Feature).ToList();
        // Задачи, сгруппированные по FeatureId, ОДИН раз (ToLookup): O(E×T) старого
        // FeatureTasks (полный скан owner на каждый эпик) уходит.
        var byFeature = owner.Where(t => t.FeatureId is not null).ToLookup(t => t.FeatureId!);

        // Область: сессии проекта (или все, если projectId не задан). Материализуем (List):
        // FeatureChatMembership ожидает IReadOnlyCollection, а .Where даёт IEnumerable.
        var inScope = (projectId is null
            ? sessions
            : sessions.Where(s => s.ProjectId == projectId)).ToList();

        // sessionId → featureId → сильнейший Link (вид и сила) — единая точка правды
        // FeatureChatMembership (W4-CHT-B): локальной копии правил здесь больше нет.
        var map = FeatureChatMembership.BuildDetailed(owner, inScope);
        // Б1: неоднозначность привязки имени судится по ВСЕМ чатам владельца, не по срезу
        // проекта — чат, ведущий вторую фичу в другом проекте, тоже общий (защитный случай).
        var bindingMembership = FeatureChatMembership.Build(owner, sessions);

        // Строки-заготовки фич (Features). Область фич: эпик в проекте ИЛИ хотя бы один чат
        // фичи в области (map). Эпик, которого нет в owner (удалён), строку не даёт — фича
        // исчезает целиком (висячий FeatureId дочерних не поднимает её).
        var featureIdsInScope = new HashSet<string>();
        foreach (var epic in epics)
            if (projectId is null || epic.ProjectId == projectId)
                featureIdsInScope.Add(epic.Id);
        foreach (var feats in map.Values)
            foreach (var f in feats.Keys)
                featureIdsInScope.Add(f);

        // Строки фич (контракт «Контракт индекса фич — утверждён»): bucket/rail/chips/attention/
        // summary/now0/ключевой чат/chatCount из FeatureRun; порядок — OrderRuns (фронт не
        // пересортировывает). Б1 держал заготовку (id/название/проект) по FeatureId.
        var survivingEpics = featureIdsInScope
            .Select(id => epics.FirstOrDefault(e => e.Id == id))
            .Where(e => e is not null)
            .Cast<TaskItem>()
            .ToList();
        // Снимок — и в Build (fail-closed полей run: now/attention/исполнители), и в BuildRow
        // (строка): один снимок — одна семантика, живые чаты не теряются, чужие не попадают.
        var runs = survivingEpics
            .Select(epic => Build(epic, FeatureTasks(epic, byFeature), nowUtc, sessions))
            .ToList();
        ApplyQueue(runs, owner);
        var rows = OrderRuns(runs)
            .Select(run => BuildRow(run, FeatureTasks(run.Epic, byFeature), sessions,
                ChatCount(map, run.FeatureId), nowUtc, bindingMembership, startChats))
            .ToList();
        var featureOrder = new Dictionary<string, int>();
        for (var i = 0; i < rows.Count; i++)
            featureOrder[rows[i].FeatureId] = i;

        // Chats: sessionId → записи. Членство в фичу, чей эпик исчез (удалён), не показываем —
        // фича «исчезает целиком», чат за ней не тянется. Порядок — в блоке ниже (W4-CHT-B):
        // открытые фичи перед закрытыми, внутри класса — по силе связи.
        var surviving = new HashSet<string>(rows.Select(r => r.FeatureId));
        // Порядок (W4-CHT-B, контракт §2): сначала открытые фичи, потом закрытые (bucket =
        // "closed" — из той же строки, единая точка правды); внутри класса — по силе связи,
        // при равенстве — по порядку фичи в Features.
        var closedFeature = new HashSet<string>(
            rows.Where(r => r.Bucket == "closed").Select(r => r.FeatureId), StringComparer.Ordinal);
        var chats = new Dictionary<string, List<FeatureIndexChatEntry>>();
        foreach (var (sessionId, links) in map)
        {
            // Порядок внутри класса задаётся сортировкой (сила, затем позиция фичи);
            // открытый/закрытый класс даёт разбиение ниже — OrderBy по closedFeature здесь
            // был бы мёртвым термином.
            var entries = links
                .Where(kv => surviving.Contains(kv.Key))
                .OrderBy(kv => kv.Value.Strength)
                .ThenBy(kv => featureOrder.TryGetValue(kv.Key, out var i) ? i : int.MaxValue)
                .Select(kv => new FeatureIndexChatEntry(
                    kv.Key, kv.Value.Kind, kv.Value.Role, kv.Value.StepRef, kv.Value.Lane))
                .ToList();
            // Фича, чья задача — TaskId чата, первой ВНУЗИ своего класса (PreferFirst), не
            // поверх него: закрытая «своя» фича не прыгает выше открытой.
            var own = OwnFeatureId(sessionId, sessions, byId);
            var open = new List<FeatureIndexChatEntry>();
            var closed = new List<FeatureIndexChatEntry>();
            foreach (var e in entries)
                (closedFeature.Contains(e.FeatureId) ? closed : open).Add(e);
            var ordered = PreferFirst(open, e => e.FeatureId, own)
                .Concat(PreferFirst(closed, e => e.FeatureId, own))
                .ToList();
            if (ordered.Count > 0)
                chats[sessionId] = ordered;
        }

        return new FeatureIndex { Chats = chats, Features = rows };
    }

    // Чаты фичи (GET /api/tasks/features/{id}, chats[]; Б4 + W4-CHT-B): правило членства
    // ЕДИНОЕ — FeatureChatMembership, тот же набор чатов, что у индекса и шторки. Членство
    // этой фичи полностью определяют её задачи (эпик + дочерние), поэтому область — список
    // задач фичи, не весь owner. Вид связи (curator/orchestrator/executor) определяет правило,
    // а не локальный фильтр по TaskId: «ключевой» чат помечает фронт по keySessionId
    // (FeatureChatsTab), второй копии «key» на бэке нет. Чужой/удалённый чат не в снимке
    // (fail-closed, как исполнители). modelLabel/modelFull — из modelResolver (как у
    // исполнителей). Только для features/{id}: в SlimRun/индекс chats не входит.
    internal static List<FeatureChat> BuildFeatureChats(
        TaskItem epic,
        IReadOnlyList<TaskItem> allFeatureTasks,
        IReadOnlyCollection<FeatureIndexSession> sessions,
        Func<FeatureIndexSession, (string? Label, string? Full)>? modelResolver = null)
    {
        var membership = FeatureChatMembership.BuildDetailed(allFeatureTasks, sessions);

        // taskId → задача фичи: данные исполнителя (personaId/role/stepRef/lane) для чата
        // с этим TaskId; у чистых curator/orchestrator-чатов TaskId нет → null.
        var byTaskId = allFeatureTasks.ToDictionary(t => t.Id);

        var chats = new List<FeatureChat>();
        foreach (var s in sessions)
        {
            if (!membership.TryGetValue(s.Id, out var links)) continue;
            if (!links.TryGetValue(epic.Id, out var link)) continue;
            TaskItem? task = s.TaskId is not null && byTaskId.TryGetValue(s.TaskId, out var t) ? t : null;
            (string? label, string? full) = (null, null);
            if (modelResolver is not null) (label, full) = modelResolver(s);
            // ProjectId — проект задачи этого чата (п.26 хвостов); у чистых curator/orchestrator
            // (TaskId нет / чужой id) — null, как прочие атрибуты задачи.
            chats.Add(new FeatureChat(
                s.Id, link.Kind, s.TaskId, s.Archived,
                task?.PersonaId, task?.Role, task?.StepRef, task?.Lane,
                label, full, task?.ProjectId));
        }
        return chats;
    }

    // Фичи, в которые входит чат (те же правила членства, что BuildIndexCore: executor/curator/
    // orchestrator). Для ключевого чата фичи: |set| == 1 и set == {эта фича} → чат исключителен
    // (его расход целиком фичи, Б9b); иначе общий (деление — Б9c). internal — для золотых тестов.
    // Доработка Б9c: правило вынесено в FeatureChatMembership (единая точка правды) — здесь
    // только lookup по чату, чтобы правило не жило в двух копиях.
    internal static HashSet<string> ChatFeatureIds(string chatId, IReadOnlyList<TaskItem> owner,
        IReadOnlyCollection<FeatureIndexSession> sessions)
    {
        var result = new HashSet<string>(StringComparer.Ordinal);
        if (string.IsNullOrEmpty(chatId)) return result;
        if (FeatureChatMembership.Build(owner, sessions).TryGetValue(chatId, out var features))
            result.UnionWith(features);
        return result;
    }

    // ─── Б2: строка фичи (контракт «Контракт индекса фич — утверждён») ─────────────────────
    // Значения bucket/rail/chips/attention/now0/summary/lastActivityAt/loops/steps* берутся
    // из FeatureRun (тон выводится из Attention, MAJOR-1) — проектор не пересчитывает.
    // internal — для золотых тестов (InternalsVisibleTo ClaudeHomeServer.Tasks.Tests).

    // Строка фичи: FeatureRun + задачи фичи (эпик + дочерние, для ключевого чата) + сессии
    // (ключевой чат: archived/project) + chatCount.
    // Чистая функция — на ней золотые тесты (FeatureIndexRowTests).
    // FS-O2c: now — «сейчас» для StaleOf в NoteOf (возраст голоса и вердикты после записи);
    // в BuildIndexCore — тот же nowUtc, что идёт в Build.
    internal static FeatureIndexRow BuildRow(
        FeatureRun run,
        IReadOnlyList<TaskItem> featureTasks,
        IReadOnlyCollection<FeatureIndexSession> sessions,
        int chatCount,
        DateTime now,
        IReadOnlyDictionary<string, HashSet<string>>? membership = null,
        IReadOnlyDictionary<string, string>? startChats = null)
    {
        // Ключевой чат: первое живое звено цепочки (удалённый/чужой чат → следующее звено).
        var key = KeySession(run.Epic, featureTasks, sessions);
        var keySession = key is null ? null : sessions.FirstOrDefault(s => s.Id == key);
        // Б1: привязка для отображения имени. Пустая карта членства — данных для проверки
        // неоднозначности нет (прямая сборка строки в тестах): fail-closed, привязки нет.
        var keyChat = membership is null
            ? null
            : KeyChatBindingOf(run.Epic, featureTasks, sessions, membership, startChats);
        // FS-V4: категория — одна величина для поля Kind и для штампа голоса в NoteOf (тот же
        // FeatureBrief.KindOf, что у brief.kind); вне таблицы — null (строка не роняет индекс, Б-1.2 к.3).
        var kind = FeatureBrief.KindByState.ContainsKey(run.State) ? FeatureBrief.KindOf(run) : null;
        return new FeatureIndexRow(
            run.FeatureId,
            run.Epic.Title,
            run.Epic.ProjectId,
            Bucket(run),
            run.State,
            AttentionOf(run, sessions),
            RailOf(run),
            ChipsOf(run),
            run.StepsAccepted,
            run.StepsTotal,
            run.Verdicts.Loops,
            Now0Of(run),
            run.LastActivityAt,
            SummaryOf(run),
            key,
            keySession?.Archived ?? false,
            keySession?.ProjectId,
            OrchestratorOf(run.Epic, sessions, key),
            chatCount,
            run.Epic.WorktreeBranch,
            run.Epic.CreatedAt,
            featureTasks.Count,
            NowPersonaIdsOf(run),
            run.StepProgress.Review,
            run.StepProgress.Work,
            run.StepProgress.NotCreated,
            run.StepProgress.PlanState,
            run.StepProgress.Withdrawn,
            run.StepProgress.UnlinkedReworks,
            run.Hold?.Reason,
            run.Hold?.Since,
            run.Quiet,
            run.Queue,
            // kind — из той же таблицы и той же функции, что brief.kind (FeatureBrief.KindOf, Б-1.1):
            // своего маппинга здесь нет. Отличие от brief: состояние вне таблицы — null, не исключение
            // (строка индекса не роняет индекс, Б-1.2 к.3).
            Kind: kind,
            TrackerIssues: run.Tracker.Count,
            // FS-V4 (макет v2 «Срок», карточка чата v5): ask/eta строки — те же функции, что у
            // страницы (FeatureBrief.AskOf/EtaOf), своего расчёта здесь нет. Eta — только оценка
            // оркестратора: history=null (срок по истории требует FeatureTypical и журналов; индекс
            // лёгкий, ADR-031 §3.4), note — тот же NoteOf с той же StaleOf, часы — тот же
            // ClockStoppedOf. Нет оценки оркестратора — null: карточка фронта срока не показывает.
            Ask: FeatureBrief.AskOf(run),
            // Состояние вне таблицы (только синтетический run) — категории нет: NoteOf без неё не
            // зовём, eta null (тот же fail-closed, что у Kind поля).
            Eta: kind is null ? null : FeatureBrief.EtaOf(FeatureBrief.NoteOf(run, kind, null, now), null,
                FeatureBrief.ClockStoppedOf(run)),
            KeyChat: keyChat);
    }

    // Б1: резолвер ключевой привязки имени (единственная точка правила, зовут и строка индекса,
    // и старые входы переименования через FeatureProjector.KeyChatOf).
    // Порядок источников: явный выделенный чат старта (пара подтверждена совпадением
    // ReservedChatId с epic.SourceSessionId и живым чатом) → иначе единственное живое звено
    // цепочки FeatureKeyChain (FeatureKeyChain не меняется: маршрут докладов прежний).
    // Защитный случай: чат, состоящий более чем в одной фиче (или не в этой вовсе), привязки
    // не даёт — у него обычное имя и связанные ссылки, эпик не переименовывается.
    internal static FeatureKeyChatBinding? KeyChatBindingOf(
        TaskItem epic,
        IReadOnlyList<TaskItem> featureTasks,
        IReadOnlyCollection<FeatureIndexSession> sessions,
        IReadOnlyDictionary<string, HashSet<string>> membership,
        IReadOnlyDictionary<string, string>? startChats)
    {
        // Повтор id в снимке не роняет индекс (прежний HashSet их терпел): берётся первая запись
        var live = new Dictionary<string, FeatureIndexSession>(StringComparer.Ordinal);
        foreach (var s in sessions) live.TryAdd(s.Id, s);
        bool IsLive(string id) => live.ContainsKey(id);

        string? chatId = null;
        var source = FeatureKeyChatBinding.SourceChain;
        if (startChats is not null && startChats.TryGetValue(epic.Id, out var startChat)
            && string.Equals(startChat, epic.SourceSessionId, StringComparison.Ordinal) && IsLive(startChat))
        {
            chatId = startChat;
            source = FeatureKeyChatBinding.SourceStart;
        }
        if (chatId is null)
            chatId = FeatureKeyChain.FirstLive(FeatureKeyChain.Of(epic, featureTasks), IsLive);
        if (chatId is null) return null;

        // Общий/неоднозначный чат (|M[chat]| ≠ 1) — защитный случай: имя не берём у эпика.
        if (!membership.TryGetValue(chatId, out var features)
            || features.Count != 1 || !features.Contains(epic.Id))
            return null;

        return new FeatureKeyChatBinding(chatId, epic.Id, epic.Title, source);
    }

    // Ключевой чат фичи (контракт §1): первое ЖИВОЕ звено цепочки
    // epic.SourceSessionId → epic.ExecutorLaunchedBySessionId → самый частый
    // ExecutorLaunchedBySessionId у дочерних. Удалённый/чужой чат (не в снимке владельца
    // sessions) пропускается — берётся следующее звено; живых звеньев нет → null.
    internal static string? KeySession(TaskItem epic, IReadOnlyList<TaskItem> featureTasks,
        IReadOnlyCollection<FeatureIndexSession> sessions)
    {
        // Повтор id в снимке не роняет индекс (прежний HashSet их терпел): берётся первая запись
        var live = new Dictionary<string, FeatureIndexSession>();
        foreach (var s in sessions) live.TryAdd(s.Id, s);
        // Цепочка звеньев и «первое живое» — в Core (FeatureKeyChain): второй копии правила здесь нет.
        return FeatureKeyChain.FirstLive(FeatureKeyChain.Of(epic, featureTasks), id => live.ContainsKey(id));
    }

    // Оркестратор фичи (W4-1B): персона, ведущая фичу. Ключевой чат приходит готовым из
    // BuildRow (одна точка правды: здесь он не пересчитывается — KeySession уже отфильтровал
    // чужой/удалённый по снимку владельца). Цепочка звеньев: персона ключевого чата →
    // персона, запустившая исполнителя эпика (ExecutorLaunchedByPersonaId) → персона,
    // создавшая эпик (CreatedByPersonaId). Каждое звено проверяется одинаково: пустое/пробельное
    // пропускается. Ничего нет → null. Чистая функция — на ней тесты (FeatureIndexRowTests).
    internal static string? OrchestratorOf(TaskItem epic,
        IReadOnlyCollection<FeatureIndexSession> sessions, string? key)
    {
        if (key is not null)
        {
            var persona = sessions.FirstOrDefault(s => s.Id == key)?.PersonaId;
            if (!string.IsNullOrWhiteSpace(persona)) return persona;
        }
        if (!string.IsNullOrWhiteSpace(epic.ExecutorLaunchedByPersonaId)) return epic.ExecutorLaunchedByPersonaId;
        if (!string.IsNullOrWhiteSpace(epic.CreatedByPersonaId)) return epic.CreatedByPersonaId;
        return null;
    }

    // «Финал принят»: задача финала ЗАКРЫТА (Done) и вердикт accepted/accepted_with_remarks.
    // Единая точка правды для Ready, merge_pending, merged (ComputeState) и гарда role=merge
    // (TaskManager.ValidateFeatureFields) — без копий условия «принят/принят с замечаниями».
    public static bool IsFinalAccepted(TaskItem? final) =>
        final is not null
        && final.Status == TaskItemStatus.Done
        && IsAcceptance(final.Verification?.Verdict);

    // ─── Устаревание финала (фича «История решений», шаг 1) ─────────────────────────────────
    // Мерж разрешён, когда финал принят И его снимок (final.Acceptance, R-копии AssembleFinal/
    // SyncOpenFinalRequirements) содержит каждое требование эпика (epic.Acceptance) с тем же
    // текстом. IsFinalAccepted не меняется: «принят» — единый предикат о вердикте, «снимок
    // актуален» — отдельная ось (устаревание), вторая правда о принятии здесь не заводится.

    // Отставшие требования: по каждому R эпика ищет в снимке R-копию с тем же Id (единственный
    // источник выражения копии — AcceptanceRules.EpicProjection): нет → Change="added"; есть,
    // но отличается от проекции (SameCriteria — текст или Covers) → Change="changed"; Id/Text —
    // актуальное требование эпика, порядок — порядок эпика. null — снимок актуален или финал не
    // принят. Пустого списка не бывает.
    public static List<FeatureStaleRequirement>? FinalStaleRequirements(TaskItem epic, TaskItem? final)
    {
        if (!IsFinalAccepted(final)) return null;
        List<FeatureStaleRequirement>? stale = null;
        foreach (var r in epic.Acceptance)
        {
            var copy = final!.Acceptance.FirstOrDefault(c => c.Id == r.Id);
            if (copy is not null && AcceptanceRules.SameCriteria([copy], [AcceptanceRules.EpicProjection(r)]))
                continue;
            (stale ??= []).Add(new FeatureStaleRequirement(r.Id, r.Text, copy is null ? "added" : "changed"));
        }
        return stale;
    }

    // «Готов к мержу»: финал принят И снимок актуален (устаревания нет). Единая точка правды
    // о готовности к мержу — гард запуска и диалог мержа (шаг 2) читают её, не копию условия.
    public static bool IsReadyToMerge(TaskItem epic, TaskItem? final) =>
        IsFinalAccepted(final) && FinalStaleRequirements(epic, final) is null;

    // Текст отказа (шаг 2 — гард мержа и диалог): Id через запятую; свыше 8 — первые 8 и
    // «и ещё N». Вызывается только при непустом устаревании (пустого списка не бывает).
    public static string FinalStaleText(IReadOnlyList<FeatureStaleRequirement> stale)
    {
        var ids = stale.Select(s => s.Id).ToList();
        var listed = ids.Count > 8 ? ids.Take(8).ToList() : ids;
        var idList = string.Join(", ", listed);
        if (ids.Count > 8) idList += $", и ещё {ids.Count - 8}";
        return $"Финал устарел: финальное ревью принято по другим требованиям — {idList} "
            + "в его приёмке нет или их текст изменился. Переоткройте финал и примите его заново "
            + "по текущим требованиям либо уберите лишнее из эпика.";
    }

    // ─── Пауза фичи (W4-HOLD-G, R-HOLD-G2) — единая точка правды ───────────────────────────
    // «Пауза» — явное удержание человека (manual/queue): фичу не вести. Формула одна — для
    // гейта запуска (TaskManager.FeatureHoldRefusal), состояния (ComputeState), сторожа
    // зависших и пробуждений по докладам (TaskManager.FeatureIsPaused, W4-HOLD-I). Явный
    // список причин, а не «любой не-draft»: словарь FeatureHoldReasons закрыт (reason
    // валидирует ручка REST, сам SetHold его не фильтрует), и «неизвестная причина = пауза»
    // больше не подразумевается. Причина вне словаря (старые/битые данные) трактуется как
    // черновик — IsDraft ниже. Так состояние и гейт говорят одно и то же: рабочие роли
    // закрыты, подготовка разрешена (R-HOLD-G2 находка 2).
    public static bool IsPaused(TaskItem epic) =>
        epic.Hold is not null && epic.Hold.Reason is FeatureHoldReasons.Manual or FeatureHoldReasons.Queue;

    // «Занимает ли фича слот очереди» (волна 6, разрез §1) — ЕДИНСТВЕННОЕ выражение правила. Явная
    // ветка на каждое значение FeatureStates (тест перечисляет константы): новое состояние без
    // решения здесь не пройдёт. Уступают слот закончившиеся фичи, мерж (merge_pending/merging —
    // решение 19.10 п. 5), пауза и черновик; stopped/waiting держат слот (ответ человека иначе
    // поднял бы лишнюю фичу). Неизвестное значение занимает слот (fail-closed).
    public static bool OccupiesSlot(FeatureRun run) => run.State switch
    {
        FeatureStates.Merged => false,
        FeatureStates.Closed => false,
        FeatureStates.MergePending => false,
        FeatureStates.Merging => false,
        FeatureStates.Paused => false,
        FeatureStates.Draft => false,
        FeatureStates.Stopped => true,
        FeatureStates.Waiting => true,
        FeatureStates.Running => true,
        FeatureStates.Idle => true,
        FeatureStates.NotStarted => true,
        _ => true,
    };

    // «Черновик»: любое удержание, не пауза — включая причину вне словаря (фоллбэк). Гейт для
    // такого Hold ведёт себя идентично: пропускает только роли подготовки (HoldPrepRoles).
    public static bool IsDraft(TaskItem epic) => epic.Hold is not null && !IsPaused(epic);

    // Роли, разрешённые на черновике: только подготовка (cut/design/plan/consult), рабочие — нет.
    public static readonly IReadOnlyList<string> HoldPrepRoles =
        [TaskRoles.Cut, TaskRoles.Design, TaskRoles.Plan, TaskRoles.Consult];

    // «Запуск разрешён»: Hold нет — разрешён; пауза (manual/queue) — ничего; draft — только
    // подготовка. Гейт зовёт этот предикат; состояние — IsPaused/IsDraft; сторож зависших и
    // пробуждения по докладам — IsPaused через TaskManager.FeatureIsPaused (та же сфера,
    // W4-HOLD-I). Второго выражения правила быть не должно (ср. IsFinalAccepted).
    public static bool HoldAllows(TaskItem task, TaskItem epic)
    {
        if (epic.Hold is null) return true;
        if (IsPaused(epic)) return false;
        return HoldPrepRoles.Contains(task.Role);
    }

    // «Принятие» — ОДИН предикат о вердикте: accepted ИЛИ accepted_with_remarks. На нём Ready,
    // merge_pending/merged, гард role=merge и «шаг принят» (FeatureStepAccounting): две правды о
    // принятии недопустимы. Счётчик петель ↺ (IsReturn: returned/awr) — отдельная ось «сколько раз
    // возвращали», она принятие не определяет.
    public static bool IsAcceptance(string? verdict) =>
        verdict is TaskVerdicts.Accepted or TaskVerdicts.AcceptedWithRemarks;

    // Терминальное состояние фичи (merged/closed) — общая формула проектора и ComputeState
    // (GC-B4): хвосты после мержа считаются ДО тревоги, а merged/closed — первые ветви
    // ComputeState, от тревоги они не зависят. null — фича не терминальна.
    internal static string? TerminalState(TaskItem epic, TaskItem? merge, bool finalAccepted, bool waveAfterMerge = false)
    {
        // merged: merge-задача Done И (финал принят ИЛИ эпик Done) — частичный мерж
        // (merge Done, финал не принят, эпик открыт) фичу не закрывает (инцидент 21.10).
        // Волна после мержа (новый шаг/доработка) снимает merged у открытого эпика; эпик Done —
        // решение человека, его волна не отменяет.
        if (merge is not null && merge.Status == TaskItemStatus.Done
            && ((finalAccepted && !waveAfterMerge) || epic.Status == TaskItemStatus.Done)) return FeatureStates.Merged;
        // closed: эпик Done и не merged (merged отфильтрован выше).
        if (epic.Status == TaskItemStatus.Done) return FeatureStates.Closed;
        return null;
    }

    // Состояние фичи (11 значений, приоритет сверху вниз; первое совпавшее побеждает):
    // merged → closed → paused → stopped → waiting → draft → merging → merge_pending → running →
    // not_started → idle (W4-HOLD-B1, разрез §1).
    // Чистая функция от полей эпика (в т.ч. Hold)/merge/тревог/«сейчас» — на ней золотые тесты
    // (FeatureProjectorTests). hasExplicitWait — явный wait (AwaitingHumanSince), КРОМЕ вычисленного
    // «мерж» (тот → merge_pending). ready — финал принят и снимок актуален: merge_pending читает
    // ready, TerminalState — finalAccepted (устаревание не переводит merged/closed в «не готовы»).
    // Волна после мержа: шаг/доработка (не снятые), заведённые строго после закрытия ПОСЛЕДНЕГО
    // мержа, либо — при двух и более мержах — любая незакрытая работа, заведённая после
    // предыдущего (повторный мерж с открытой работой фичу не смерживает).
    internal static bool WaveAfterMerge(IEnumerable<TaskItem> steps, IReadOnlyList<TaskItem> closedMerges)
    {
        if (closedMerges.Count == 0) return false;
        var work = steps.Where(t => t.Verification?.Verdict != TaskVerdicts.Withdrawn).ToList();
        var last = closedMerges[^1].CompletedAt!.Value;
        if (work.Any(t => t.CreatedAt > last)) return true;
        if (closedMerges.Count < 2) return false;
        var prev = closedMerges[^2].CompletedAt!.Value;
        return work.Any(t => t.CreatedAt > prev && t.Status != TaskItemStatus.Done);
    }

    internal static string ComputeState(
        TaskItem epic,
        TaskItem? merge,
        bool finalAccepted,
        bool ready,
        bool hasStopped,
        bool hasExplicitWait,
        int nowCount,
        bool anyStarted,
        bool waveAfterMerge = false)
    {
        // 1. merged / 2. closed: формула общая с проектором (TerminalState) — хвосты после
        //    мержа (GC-B4) считаются по той же формуле, второй раз её писать нельзя.
        //    Частичный мерж (merge Done, финал не принят, эпик открыт) фичу НЕ закрывает:
        //    инцидент 21.10 — фича с двенадцатью шагами в работе стала «смержена».
        //    Эпик Done — решение человека «фича закончена»: даже если работа ещё идёт
        //    (running/stopped/waiting) — фича закрыта (старое «и нет активной работы» убрано).
        string? terminal = TerminalState(epic, merge, finalAccepted, waveAfterMerge);
        if (terminal == FeatureStates.Merged) return FeatureStates.Merged;
        if (terminal == FeatureStates.Closed) return FeatureStates.Closed;
        // 3. paused: явное удержание человека — формула в FeatureProjector.IsPaused (общая с
        //    гейтом): «фичу не вести», решение человека, а не тревога. Стоит ДО stopped: пауза,
        //    прервавшая исполнителей, не должна показывать «ждёт вас» (W4-HOLD-B1).
        if (IsPaused(epic)) return FeatureStates.Paused;
        // 4. stopped: есть остановленная задача (как тревога kind=stopped).
        if (hasStopped) return FeatureStates.Stopped;
        // 5. waiting: явное ожидание человека (как тревога kind=wait, КРОМЕ «мерж»).
        if (hasExplicitWait) return FeatureStates.Waiting;
        // 6. draft: черновик — любое удержание, не пауза (Reason draft или фоллбэк вне
        //    словаря, IsDraft): фичу готовят, исполнять шаги нельзя — даже если разрез или
        //    план идут (nowCount > 0): человеку важнее «фича ещё не запущена».
        //    Тревоги stopped/waiting уже отсеются выше.
        if (IsDraft(epic)) return FeatureStates.Draft;
        // 7. merging: merge-задача запущена (InProgress) — мерж идёт.
        if (merge is not null && merge.Status == TaskItemStatus.InProgress) return FeatureStates.Merging;
        // 8. merge_pending: финал принят И снимок актуален (ready — устаревший финал в merge_pending
        //    не входит, фича «История решений» шаг 1), merge-задачи нет ИЛИ она создана, но не
        //    запущена (Todo) — ждёт согласия/запуска (тревога «мерж», как и у merge is null).
        //    TerminalState выше читает finalAccepted (merged/closed — история, не готовность).
        if (ready && (merge is null || merge.Status == TaskItemStatus.Todo)) return FeatureStates.MergePending;
        // 9. running: Now не пуст (идут задачи).
        if (nowCount > 0) return FeatureStates.Running;
        // 10. not_started: ни одна задача фичи не стартовала.
        if (!anyStarted) return FeatureStates.NotStarted;
        // 11. idle: иначе (ничего не идёт, ничего не ждёт, фича не закрыта).
        return FeatureStates.Idle;
    }

    // Группа фичи (контракт §1, план С0 §2 — единая точка правды: bucket строки и порядок
    // OrderRuns выводятся из state и эпика Done: bucket = f(state, эпик Done), не расходятся): closed → merged → attention → running → idle.
    // Изменение против старой версии: merging (идёт мерж) → running, а не attention —
    // «мерж идёт» теперь не «ждёт вас» (merge_pending — ждёт, merging — идёт).
    internal static string Bucket(FeatureRun run) => run.State switch
    {
        // merged: смержена, эпик открыт — своя группа; смержена с эпиком Done — закрыта.
        FeatureStates.Merged => run.Closed ? "closed" : "merged",
        FeatureStates.Closed => "closed",
        // paused и draft — не идут и внимания не требуют (W4-HOLD-B1): обе в idle.
        FeatureStates.Paused => "idle",
        FeatureStates.Stopped => "attention",
        FeatureStates.Waiting => "attention",
        FeatureStates.Draft => "idle",
        FeatureStates.MergePending => "attention",
        FeatureStates.Merging => "running",
        FeatureStates.Running => "running",
        FeatureStates.NotStarted => "idle",
        FeatureStates.Idle => "idle",
        _ => "idle", // неизвестное значение — как idle (фоллбэк не ронит индекс)
    };

    // Чипы-фильтры (контракт §1): open = bucket ≠ closed; closed = bucket = closed;
    // у открытой смерженной (bucket = merged) — ["open","merged"];
    // у тревоги — чип по attention: stopped → stopped, merge → merge, wait (явный) → waiting;
    // bucket = running (идёт, без тревоги) → чип «running».
    // (Чип «waiting» ≠ attention.kind «wait»: словарь чипов и словарь kind различаются.)
    internal static List<string> ChipsOf(FeatureRun run)
    {
        var chips = new List<string>();
        if (run.Closed)
        {
            chips.Add("closed");
        }
        else
        {
            chips.Add("open");
            if (run.State == FeatureStates.Merged)
            {
                chips.Add("merged");
            }
            else if (run.Attention is not null)
            {
                string chip = run.Attention.Kind switch
                {
                    "stopped" => "stopped",
                    "merge" => "merge",
                    _ => "waiting",
                };
                chips.Add(chip);
            }
            else if (Bucket(run) == "running")
            {
                // bucket = running (идёт, без тревоги) → чип «running». Выводится из bucket, а не из Now:
                // у фичи на паузе (bucket = idle) могут остаться InProgress-задачи — она не идёт (R-HOLD-B1).
                chips.Add("running");
            }
        }
        return chips;
    }

    // «Сейчас»: уникальные PersonaId идущих задач (Now, по убыванию ClaudeStartedAt) в порядке
    // их старта; null-персоны пропускаются. Пустой список — фича не идёт.
    internal static List<string> NowPersonaIdsOf(FeatureRun run)
    {
        var seen = new HashSet<string>();
        var ids = new List<string>();
        foreach (var n in run.Now)
            if (n.PersonaId is not null && seen.Add(n.PersonaId))
                ids.Add(n.PersonaId);
        return ids;
    }

    // Тревога строки: из FeatureRun.Attention; kind=merge → merge (reason у merge — null);
    // sessionId — LinkedSessionId, прошедший по снимку живых сессий владельца (иначе null,
    // как в KeySession: мёртвый/чужой чат наружу не уходит).
    internal static FeatureIndexAttention? AttentionOf(FeatureRun run, IReadOnlyCollection<FeatureIndexSession> sessions)
    {
        var a = run.Attention;
        if (a is null) return null;
        bool isMerge = a.Kind == "merge";
        var live = new HashSet<string>(sessions.Select(s => s.Id));
        string? sessionId = a.LinkedSessionId is not null && live.Contains(a.LinkedSessionId)
            ? a.LinkedSessionId : null;
        return new FeatureIndexAttention(
            isMerge ? "merge" : a.Kind,
            a.Since,
            isMerge ? null : a.Reason,
            a.PersonaId,
            sessionId,
            a.TaskId); // Б7: id задачи тревоги (FeatureAttention.TaskId)
    }

    // Рельса: все стадии FeatureRun.Stages (8, с необязательной «design») → сегменты {key, state, tone}.
    // Нормализация закрытой фичи (контракт С0): у closed active нет — все стадии, кроме absent,
    // приводятся к done, tone=null (merge в том числе: «честный мерж» epic Done без merge-задачи
    // иначе даёт merge=active, tone=run). absent остаётся absent.
    internal static List<FeatureIndexRailSegment> RailOf(FeatureRun run) =>
        run.Stages
            .Select(s =>
            {
                if (run.State is not (FeatureStates.Merged or FeatureStates.Closed))
                    return new FeatureIndexRailSegment(s.Key, s.State, s.Tone);
                // skipped (пустая необязательная «design») остаётся skipped: она не
                // «пройдена», даже когда фича закрыта (W4-DES-B).
                var state = s.State is "absent" or "skipped" ? s.State : "done";
                return new FeatureIndexRailSegment(s.Key, state, null);
            })
            .ToList();

    // «Сейчас» (now0): первая InProgress-задача (Now[0], по убыванию ClaudeStartedAt); null — не идёт.
    internal static FeatureIndexNow? Now0Of(FeatureRun run)
    {
        if (run.Now.Count == 0) return null;
        var n = run.Now[0];
        return new FeatureIndexNow(n.PersonaId, n.Stage, n.StepRef);
    }

    // Итог: из FeatureRun.Summary (mergedAt + durationMinutes); null — фича не смержена и не закрыта.
    internal static FeatureIndexSummary? SummaryOf(FeatureRun run)
    {
        var s = run.Summary;
        if (s is null) return null;
        return new FeatureIndexSummary(s.MergedAt, s.DurationMinutes, s.StepsOpen);
    }

    // Чатов фичи в этом ответе: число сессий в map, чья карта фич содержит featureId.
    private static int ChatCount(
        IReadOnlyDictionary<string, Dictionary<string, FeatureChatMembership.Link>> map,
        string featureId)
    {
        int count = 0;
        foreach (var feats in map.Values)
            if (feats.ContainsKey(featureId)) count++;
        return count;
    }
}
