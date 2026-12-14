using System.Text.Json.Serialization;
using ClaudeHomeServer.Services;

namespace ClaudeHomeServer.Models;

// Задача пользователя; может быть привязана к проекту или быть личной (ProjectId == null).
// Хранение — data/tasks.json (TaskManager).
// Полиморфная сериализация (без дискриминатора) нужна, чтобы поле, объявленное как TaskItem
// (TaskChangedMessage.Task), несло поля облегчённого TaskListItem; чтение всегда даёт TaskItem.
[JsonDerivedType(typeof(TaskListItem))]
public class TaskItem
{
    public string Id { get; init; } = Guid.NewGuid().ToString();
    public string? ProjectId { get; set; }
    public string? OwnerId { get; set; }
    public string Title { get; set; } = "";
    public string Description { get; set; } = "";   // markdown
    public TaskItemStatus Status { get; set; } = TaskItemStatus.Todo;
    // Колонка на доске проекта (BoardColumn.Id); null = дефолтная колонка своей категории.
    // Status остаётся категорией — за ним вся семантика; ColumnId лишь уточняет размещение.
    public string? ColumnId { get; set; }
    public TaskItemPriority Priority { get; set; } = TaskItemPriority.Medium;
    public string? DueDate { get; set; }   // ISO: YYYY-MM-DD
    public string? DueTime { get; set; }   // HH:MM
    // Напоминание: офсет до срока в минутах (0 = в момент срока); null — без напоминания
    public int? ReminderMinutes { get; set; }
    // UTC-отметка отправленного напоминания (идемпотентность планировщика);
    // сбрасывается при изменении срока или офсета
    public DateTime? ReminderSentAt { get; set; }
    public TaskItemAssignee? Assignee { get; set; }
    // ─── S2b-1 (общие проекты): человек-исполнитель и автор задачи ───
    // Участник общего проекта, на которого назначена задача. Смысл имеет только при
    // Assignee=Me: «Me» читается как это поле, а при его отсутствии — как владелец
    // (TaskManager.ResolveMeUserId). Путь записи — определение исполнителя (S2b-2),
    // здесь только модель и чтение. Инвариант «персона ⇒ Claude» не трогает поля:
    // у Claude-задачи человека-исполнителя нет. Аддитивные nullable-поля: старый
    // tasks.json без них читается как null, BackupSchema.Version не растёт
    // (прецедент ExecutorLaunchedBySessionId/ReportToSessionId). WhenWritingNull:
    // null не входит ни в файл стора, ни в ответ — формат старых записей не меняется.
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? AssigneeUserId { get; set; }
    // Кто поставил задачу: человек (UI/API, заметка — ни персоны-постановщика, ни чата-
    // источника) — id этого пользователя; агент (персона, чат) и сервер — null
    // (TaskManager.Create). Происхождение Update не переписывает. Для регулярной серии
    // — устойчивый атрибут (SpawnNextOccurrence, как CreatedByPersonaId).
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? CreatedByUserId { get; set; }
    // Правило повторения; при завершении экземпляра создаётся следующий (см. TaskManager)
    public TaskRecurrence? Recurrence { get; set; }
    // Общий id серии повторяющейся задачи (= id первого экземпляра)
    public string? SeriesId { get; set; }
    public string? LinkedSessionId { get; set; }
    // Исполнение от лица персоны: сессия-исполнитель ведётся с её характером,
    // моделью и памятью (null — обычный Claude)
    public string? PersonaId { get; set; }
    // Время жизни чата исполнения (мин от последней активности); null — бессрочно.
    // Применяется один раз при создании сессии в TaskExecutionService.ExecuteAsync;
    // имеет смысл только при Assignee=Claude. Дефолт 1440 (сутки) на новых задачах.
    public int? ExecutionExpiresAfterMinutes { get; set; } = 1440;
    // Уровень модели исполнителя: под что именно эта работа — проектирование (Strong),
    // реализация по плану (Medium), механическая правка (Weak). null — не задан: модель
    // возьмётся от персоны-исполнителя и назначения места (см. TaskExecutionService.ResolveExecutorModel).
    public ModelTier? ModelTier { get; set; }
    // Отдельное git worktree для чата-исполнителя: путь СУЩЕСТВУЮЩЕГО дерева (хостовый) и
    // его ветка. Дерево здесь не создаётся — поле означает «работай в этом дереве» (штаб
    // «Командной реализации» раздаёт исполнителям своё). null — исполнитель стартует в корне
    // проекта; у личной задачи (ProjectId == null) поля не хранятся — worktree без репы
    // проекта не бывает (TaskManager.NormalizeWorktree).
    public string? WorktreePath { get; set; }
    public string? WorktreeBranch { get; set; }
    // Claude-исполнитель: отметка запуска (идемпотентность автозапуска, переживает рестарт)
    public DateTime? ClaudeStartedAt { get; set; }
    // Итог последнего запуска: success | error; null — ещё выполняется или не запускалась
    public string? ClaudeResult { get; set; }
    // Исполнитель встал насовсем (не «ход упал», а «дальше работать нечем»): отметка времени
    // и причина на проводе (auth_failed — не удалось авторизоваться у провайдера модели).
    // Отдельного статуса нет намеренно — задача остаётся InProgress, признак лишь снимает
    // с «в работе» немой характер (уведомление владельцу + пометка в карточке).
    // Сбрасывается при повторном запуске исполнителя (TaskManager.MarkClaudeStarted).
    public DateTime? ExecutorStoppedAt { get; set; }
    public string? ExecutorStopReason { get; set; }
    // W4-SEAM2 (хвост R-SEAM2 п.1): признак «продолжение этой пометки уже отправлено». Ставится
    // перед доставкой продолжения, гасится вместе с пометкой (ClearExecutorStopped) или новой
    // пометкой (MarkExecutorStopped); при бое доставки — снимается, чтобы повторное снятие
    // паузы попробовал снова. Без него сбой между доставкой и снятием пометки заставлял
    // повторное снятие слать продолжение заново. Аддитивная nullable-поле: BackupSchema.Version
    // не растёт (прецедент ExecutorLaunchedBySessionId/ReportToSessionId).
    public DateTime? HoldResumeDeliveredAt { get; set; }
    // Исполнитель ждёт устройство локального проекта (ADR-016, вариант А плана §5): момент
    // постановки в ожидание и причина для человека. ClaudeStartedAt при этом пуст — запуска
    // не было. Стартует DeviceOnlineDispatcher при выходе устройства в онлайн; через 24 ч —
    // остановка с причиной device_wait_expired. Снимается запуском (MarkClaudeStarted).
    public DateTime? DeviceWaitSince { get; set; }
    public string? DeviceWaitReason { get; set; }
    // Пометка снятия человеком по карточке блокера (волна 1 team-blocker-honest, дефект
    // f3965801): «Задача будет закрыта как снятая, исполнитель получит отбой» — диалог
    // ОБЕЩАЕТ это. Поле делает пометку сильнее позднего tasks_complete: гонка
    // неустранима (исполнитель мог писать отчёт в момент снятия), но после того как
    // человек нажал «снять», задача НИКОГДА не должна выглядеть штатно выполненной.
    // TaskManager.Update проверяет поле и не меняет Status/Outcome/ResultMarkdown;
    // доклад исполнителя при желании дописывается отдельной строкой. Setter: ставит
    // DropSubtaskAsync после Update (init был бы слишком узким — Update сам ставит
    // Status=Done, и пометка идёт поверх).
    public DateTime? DroppedByHumanAt { get; set; }
    // Страховка «ход кончился, а задачу никто не закрыл» (TaskExecutionService.CheckStalledExecutorAsync):
    // отметки о напоминании исполнителю и об уведомлении человека. Ровно по одному на запуск —
    // обе сбрасываются перезапуском исполнителя (MarkClaudeStarted), а не каждым ходом:
    // иначе многошаговая задача получала бы напоминание после каждого своего хода.
    public DateTime? ExecutorNudgedAt { get; set; }
    public DateTime? ExecutorStaleAlertedAt { get; set; }
    // Идемпотентность join двух независимых сигналов завершения (CT-8): R — конец хода
    // (ClaudeResult) и D — Status=Done (tasks_complete/PUT). CAS TaskManager.TryMarkCompletionDelivered
    // гарантирует ровно одну доставку L0/Z-доклада вне зависимости от порядка их прихода.
    // НЕ переносится в SpawnNextOccurrence (как ClaudeResult — серия начинается заново).
    // Сбрасывается при штатном переоткрытии (уход из Done через TaskManager.Update,
    // расследование 88444536): переоткрытая для доработки карточка обязана исполняться снова.
    public bool CompletionDelivered { get; set; }
    // Ф2 orchestrator-guard: доклад задачи, положенный карточкой на паузе фичи (feature_paused),
    // обязан получить реакцию постановщика при снятии паузы. CAS CompletionDelivered при этом
    // НЕ откладывается: он защищает карточку (ШАГ 1) от дубля при двух сигналах R/D, а пометка
    // означает «ход ещё должен случиться». Ставится только для feature_paused — остальные
    // причины Ф1 нетранзитивны (parent_detached — «не докладывай»; без персоны карточка в ленте
    // и есть доставка). Снимается доставкой в карточке снятия паузы (TakeReportReactionsPending),
    // переоткрытием из Done и прямым ходом реакции при гонке «пауза снялась до записи пометки».
    // Аддитивные nullable — BackupSchema.Version не растёт (прецедент HoldResumeDeliveredAt).
    public DateTime? ReportReactionPendingAt { get; set; }
    public string? ReportReactionPendingReason { get; set; }
    // Markdown-описание итога выполнения (прикрепляет исполнитель через tasks_complete/
    // tasks_update). null — результата нет; "" — очищен. Не переносится в следующий
    // экземпляр регулярной задачи (как ClaudeResult/LinkedSessionId — серия начинается заново).
    public string? ResultMarkdown { get; set; }
    public List<string> LinkedFiles { get; set; } = [];
    public List<TaskSubtask> Subtasks { get; set; } = [];
    public List<string> Labels { get; set; } = [];
    // Связь с чекбоксом заметки (флаг notes-task-sync): задача создана из строки-чекбокса
    // заметки. Завершение задачи ставит галочку в заметке и наоборот. Line — 0-based
    // индекс строки в контенте заметки на момент промоута (best-effort при правках).
    public string? SourceNoteId { get; set; }
    public int? SourceNoteLine { get; set; }
    // Происхождение задачи: персона-постановщик (создала задачу через tasks_create из своего
    // чата) и чат, породивший задачу. Оба null у задач из UI/API без персоны (старые задачи —
    // тоже null, обратная совместимость). SourceSessionId — общее поле двух фич: уведомление
    // постановщика о завершении (L0) и иерархия чатов (Session.ParentSessionId вычисляется
    // из него — второй источник истины не заводим).
    public string? CreatedByPersonaId { get; set; }
    public string? SourceSessionId { get; set; }
    // Кто последним запустил исполнителя (tasks_run_executor из чата): доклад о
    // завершении идёт в эту сессию, а не только в SourceSessionId (создателя карточки). Повторный
    // запуск перезаписывает. Оба null — запуск человеком без чата (кнопка в UI не шлёт X-Caller-Session-Id и поля сбрасывает) или старые задачи: адресат
    // прежний. Аддитивные nullable-поля: tasks.json читается штатно, BackupSchema.Version не растёт.
    public string? ExecutorLaunchedBySessionId { get; set; }
    // Нужно только для аудита: персона авто-хода доклада берётся из сессии-адресата, это поле не читается.
    public string? ExecutorLaunchedByPersonaId { get; set; }
    // Адресат доклада, унаследованный от родительской задачи: если задачу создала сессия — чат-исполнитель
    // другой задачи T (планировщик, QA), доклад идёт туда, куда он сам докладывает по T (оркестратору),
    // а не этой молчаливой сессии. Ставит только tasks_create при создании; аддитивное nullable-поле,
    // BackupSchema.Version не растёт.
    public string? ReportToSessionId { get; set; }
    // ─── S2d-4b (К5): форма вместо чужого приватного чата ───
    // Ряд с каждым id-полем выше: null — id в своём поле виден как раньше (ссылки нет);
    // заполнено — id-поле обнулено, это чат, который зрителю не виден (решение — ChatRefs.For,
    // ставит только TaskView). Поля проекции: проецируемая копия в стор не кладётся, поэтому в
    // tasks.json они не появляются; WhenWritingNull — форма старых записей не меняется,
    // BackupSchema.Version не растёт (прецедент ExecutorLaunchedBySessionId/ReportToSessionId).
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public ChatRef? LinkedChat { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public ChatRef? SourceChat { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public ChatRef? ExecutorLaunchedByChat { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public ChatRef? ReportToChat { get; set; }
    // ─── Фича (режим «Исполнение фичи», docs/research/turn-plan-feature-mode-cut-2026-10.md) ───
    // Аддитивные nullable-поля: размеченные по-новому задачи получают их, старые — null.
    // BackupSchema.Version не растёт (прецедент ExecutorLaunchedBySessionId/ReportToSessionId).
    // Id задачи-эпика фичи; у эпика самого null.
    public string? FeatureId { get; set; }
    // Роль задачи в фиче: feature · cut · plan · step · rework · review · qa · final · merge · consult.
    public string? Role { get; set; }
    // Код шага из плана («B1», «F2»); у step/rework, по нему доработка склеивается со своим шагом.
    public string? StepRef { get; set; }
    // Линия («бэк», «фронт»); подпись берётся как есть.
    public string? Lane { get; set; }
    // Id задач, которые оценивает это ревью/проверка/финал. Пусто/у final,qa — вся фича.
    public List<string>? ReviewOf { get; set; }
    // Структурный список шагов плана (честный прогресс фичи, разрез Александра §2): знаменатель
    // «сколько всего» берётся из PlanSteps задач role=plan, а не из markdown-плана. Аддитивное
    // nullable-поле: допустимо ТОЛЬКО у role=plan (валидация — TaskManager), у прочих ролей и в
    // старых задачах — null. BackupSchema.Version не растёт (прецедент ReviewOf).
    public List<PlannedStep>? PlanSteps { get; set; }
    // «Ждёт вас»: с какого момента и почему. Пишет пара TaskManager.SetAwaitingHuman/ClearAwaitingHuman
    // у любой задачи (MCP tasks_update, report_up(blocker)); у эпика — merge/decision.
    public DateTime? AwaitingHumanSince { get; set; }
    public string? AwaitingHumanReason { get; set; }
    // Удержание фичи (волна 4, разрез §1): null — работа разрешена; иначе — причина (FeatureHoldReasons).
    // Ставится только на эпике (role=feature) и только человеком. Аддитивное nullable-поле: старый
    // tasks.json без «hold» читается как null, BackupSchema.Version не растёт.
    public FeatureHold? Hold { get; set; }
    // «Голос фичи» (волна 6, B3): короткий текст оркестратора/человека о состоянии фичи. Только у эпика
    // (role=feature), пишет TaskManager.SetFeatureNote. Аддитивное nullable-поле: старый tasks.json
    // без «note» читается как null, BackupSchema.Version не растёт.
    public FeatureNote? Note { get; set; }
    // Маршрут процесса фичи (разрез workflow §1, только у role=feature): предложение рекомендателя и
    // подтверждённый человеком маршрут. Пишут ТОЛЬКО TaskManager.SetWorkflowProposal / ConfirmWorkflow
    // (И7); через PUT/MCP не принимаются. Аддитивные nullable-поля: BackupSchema.Version не растёт.
    public WorkflowProposal? WorkflowProposal { get; set; }
    public FeatureWorkflow? Workflow { get; set; }
    // Отчёт об авто-выборе маршрута (разрез 6c51a42a §4, B1): пишется ТОЛЬКО TaskManager.ConfirmWorkflow
    // вместе с маршрутом авто-пути и только при непустом SourceSessionId эпика — карточка доставки
    // знает, в какой чат она идёт. Durable (в самом сторе задач), потому что идемпотентная доставка
    // одной карточки после краха (B2) читает состояние отчёта, а не флаг «отправлено».
    // Аддитивное nullable-поле: старый tasks.json без него читается как null, BackupSchema.Version
    // не растёт; null не пишется ни в файл, ни в ответ (WhenWritingNull — формат старых записей цел).
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public FeatureWorkflowReport? WorkflowReport { get; set; }
    // ─── Мандат агентской смены маршрута (разрез 6fa30f10 §1, M2) ───
    // Махимум один активный мандат (одноразовый), максимум одна pending-заявка, журнал последних
    // 10 смен (FIFO). Пишут ТОЛЬКО методы TaskManager (IssueMandate/RevokeMandate/
    // SubmitWorkflowChangeRequest/ConfirmWorkflow с контекстом); через PUT/MCP не принимаются.
    // Аддитивные nullable-поля: старый tasks.json без них читается как null, BackupSchema.Version
    // не растёт; WhenWritingNull — формат старых записей и бэкапа не меняется.
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public FeatureWorkflowMandate? WorkflowMandate { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public FeatureWorkflowChangeRequest? WorkflowChangeRequest { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public List<FeatureWorkflowChange>? WorkflowHistory { get; set; }
    // Маркер «фича в режиме маршрута» (M1, только у role=feature): true — эпик создан или переведён
    // в feature при подключённом сторе шаблонов с непустым каталогом; до подтверждения маршрута его
    // задачи стоят на гейте запуска (FeatureRouteLaunchRefusal). Ставит ТОЛЬКО TaskManager (Create и
    // переход роли в feature); через PUT/MCP не принимается. У легаси-эпиков (рождённых до M1) и при
    // пустом каталоге — null: при пустом каталоге подтвердить маршрут нечем, запирать фичу нельзя.
    // Аддитивное nullable-поле: старый tasks.json без «routeRequired» читается как null,
    // BackupSchema.Version не растёт.
    public bool? RouteRequired { get; set; }
    // Слепок этапа шаблона на задаче фичи (любая роль, кроме feature/consult): пишет ТОЛЬКО
    // TaskManager.Create (И3/И4), дальше неизменен. Эпик без Workflow — null (легаси).
    public StageSnapshot? Stage { get; set; }
    // ─── Версионные результаты этапов (разрез d605d245 §2.2) ───
    // Версия результата этапа-артефакта (plan/design/interview): ++ при каждом переходе в Done.
    // Поведение (переходы, гейты, карточки) пишут P2-2/P2-3/S-AP — здесь только поле.
    // Аддитивное nullable-поле: старый tasks.json читается как null, BackupSchema.Version не растёт.
    public int? ResultVersion { get; set; }
    // Решение человека по версии результата этапа (StageDecision): пишет только
    // TaskManager.DecideStageResult (S-AP). Аддитивное nullable-поле (WhenWritingNull —
    // формат старых записей не меняется).
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public StageDecision? StageDecision { get; set; }
    // Срок из первой оценки оркестратора после старта фичи (FeatureEstimate.EtaMinutes): пишется один раз
    // SetFeatureNote и не перезаписывается, снятие голоса его не трогает. Аддитивное nullable-поле.
    public int? InitialEtaMinutes { get; set; }
    // Знаменатель плана на момент первой оценки при нарезанном (или полностью принятом) плане
    // (FeatureEstimateContext.Total): пишется один раз SetFeatureNote и не меняется никогда —
    // «было N» для строки «план расширен: было N, стало M» (решение Андрея 11.11). Фичи без оценки
    // и старые задачи: null, ничего не мигрируем. Аддитивное nullable-поле.
    public int? BaselineSteps { get; set; }
    // Глубина цепочки делегирования: 0 — создана не из чата-исполнителя (обычный чат/UI/API);
    // из чата-исполнителя родительской задачи — её DelegationDepth + 1 (TaskManager.Create).
    // Анти-рекурсия делегирования проверяется гейтом по глубине хода (DelegatedTurnGate /
    // DenyOnDelegatedTurn, agentDepth), а не из этой модели; поле фиксирует длину цепочки.
    public int DelegationDepth { get; set; }
    // Порядок карточки на Kanban-доске (ручная сортировка внутри колонки).
    // double — чтобы вставлять между соседями через midpoint без перенумерации.
    // 0 = не назначен (миграция/сортировка по дефолту); задаётся в Create и при drag.
    public double Order { get; set; }
    // Вид карточки: обычная задача или дефект. Дефект обязан пройти правила DefectRules
    // (см. Services/DefectRules.cs): нельзя создать сразу в Done, требуются шаги Repro
    // на review-колонке и вердикт Verification (или ClosedWithoutCheck) при закрытии.
    public TaskKind Kind { get; set; } = TaskKind.Task;
    // Шаги воспроизведения дефекта. Steps обязателен только при попадании в review-колонку
    // (прочерчено в DefectRules.EnsureReproOnReview). Expected/Actual — свободные поля
    // постановщика для контекста.
    public DefectRepro? Repro { get; set; }
    // Вердикт проверки дефекта. VerifiedAt ставит сервер, PersonaId — из X-Caller-Session-Id
    // (заголовок подделываем — это гигиена атрибуции, не защита). What/Result присылает клиент.
    // Сбрасывается при уходе из Done вместе с Outcome.
    public TaskVerification? Verification { get; set; }
    // Итоговый исход дефекта. ClosedWithoutCheck — для внутренних путей закрытия (галочка
    // заметки, снятие волной), которые не оставляют системного Verification. Прочие значения
    // ставит человек/персона. Сбрасывается при уходе из Done.
    public DefectOutcome? Outcome { get; set; }
    // Критерии приёмки (измеримые) и свидетельства их выполнения. Аддитивные поля: старые
    // задачи читаются пустыми списками, BackupSchema.Version не растёт. Закрыть задачу с
    // непустым Acceptance можно, только когда на каждый критерий есть свидетельство
    // (гейт один — AcceptanceRules, вызывается из TaskManager на переходе в Done).
    // Явный "acceptance": null в JSON затирал бы инициализатор — сеттер возвращает пустой список
    public List<AcceptanceCriterion> Acceptance { get => _acceptance; set => _acceptance = value ?? []; }
    public List<AcceptanceEvidence> Evidence { get => _evidence; set => _evidence = value ?? []; }
    private List<AcceptanceCriterion> _acceptance = [];
    // Последний результат предгейта шага (NC-P1b): кладёт только TaskManager.RecordPregate по вердикту
    // ITaskPregate. Аддитивное поле: старые задачи читаются с null. Закрытие шага не блокирует — PregateRules
    public PregateRecord? Pregate { get; set; }
    private List<AcceptanceEvidence> _evidence = [];
    public DateTime CreatedAt { get; init; } = DateTime.UtcNow;
    // Короткий id (первые 8 знаков) для шапки страницы фичи (B02); вычисляемое, не хранится.
    public string ShortId => Id.Length <= 8 ? Id : Id[..8];
    public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;
    // Дата+время завершения: когда статус стал Done. null — не завершена.
    // Сбрасывается при переоткрытии (статус ≠ Done). Не переносится в следующий
    // экземпляр регулярной задачи (как ClaudeResult/ResultMarkdown — серия начинается заново).
    public DateTime? CompletedAt { get; set; }
}

// Удержание фичи (TaskItem.Hold, волна 4 §1): Reason — словарь FeatureHoldReasons (draft | manual |
// queue), Since — момент постановки, BySessionId — чат постановки (null — из UI без чата), ByUser —
// ставил человек (оркестратор только предлагает). Позиционная запись — как AcceptanceCriterion:
// round-trip через JSON без конвертера.
public record FeatureHold(string Reason, DateTime Since, string? BySessionId, bool ByUser);

// Голос фичи (TaskItem.Note): Text — не длиннее FeatureNote.MaxTextLength, At/StageAtWrite/StateAtWrite
// штампует сервер в момент записи (по ним считается «устарело»), BySessionId — чат автора (null — из UI
// без чата; наружу не отдаётся: поле живёт в сторе, с wire его снимает конвертер типа на границе
// сериализации — Main/Services/FeatureNoteJsonConverter.cs), ByUser — писал человек. Позиционная
// запись — как FeatureHold.
// StageAtWrite — стадия конвейера, StateAtWrite — КАТЕГОРИЯ фичи (brief.kind: running/waiting_you/
// error/paused/queued/draft/idle/merged/closed) на момент записи (B15, дефект 415c1c80; merged —
// девятая категория, «Фильтр фич по состоянию», R-Б1/2); имя поля и
// JSON-контракт прежние — голоса, записанные до B15, хранят СОСТОЯНИЕ («running», «paused»…), они
// достраиваются до категории таблицей FeatureBrief.KindByState (fail-closed для неизвестного).
// Estimate — срок и «что дальше» от оркестратора (макет 2 сводки фичи): пишется только вместе с голосом, штамп
// At/StageAtWrite/StateAtWrite общий; записи без оценки читаются с Estimate = null.
public record FeatureNote(string Text, DateTime At, string? BySessionId, bool ByUser,
    string StageAtWrite, string StateAtWrite, FeatureEstimate? Estimate = null)
{
    public const int MaxTextLength = 600;
}

// Оценка оркестратора (FeatureNote.Estimate): только срок и «что дальше». Процент готовности здесь не
// живёт — он один, из run.stepProgress (FeatureStepAccounting). Remaining — ещё не начатое (первый
// пункт — «дальше»), EtaMinutes — срок до готовности (null — не берётся оценить), Why — почему срок
// заметно отличается от обычного, ExpectedSteps — сколько всего шагов в фиче по оценке оркестатора,
// включая ещё не нарезанные (FS-O1; хранится как есть, нижней границы «не меньше трекерного total»
// нет; на экран не идёт — FeatureBrief.EstimateOfNote перечисляет поля явно). Старые записи с
// done/total/inProgress/percent читаются: лишние ключи JSON игнорируются. Ограничения — Validate.
public record FeatureEstimate(List<string>? Remaining, int? EtaMinutes, string? Why, int? ExpectedSteps = null)
{
    public const int MaxRemaining = 8;
    public const int MaxRemainingLength = 40;
    public const int MaxWhyLength = 160;
    public const int MaxExpectedSteps = 500;

    // Текст отказа или null. Remaining/Why вызывающий нормализует Normalize до проверки.
    public string? Validate()
    {
        var remaining = Remaining ?? [];
        if (remaining.Count > MaxRemaining) return $"featureEstimate.remaining: не больше {MaxRemaining} пунктов";
        if (remaining.Any(r => r.Length == 0 || r.Length > MaxRemainingLength))
            return $"featureEstimate.remaining: пункт непустой, не длиннее {MaxRemainingLength} символов";
        if (EtaMinutes is < 1) return "featureEstimate.etaMinutes: не меньше 1";
        if (Why is { Length: > MaxWhyLength }) return $"featureEstimate.why: не длиннее {MaxWhyLength} символов";
        if (ExpectedSteps is < 1 or > MaxExpectedSteps)
            return $"featureEstimate.expectedSteps: целое от 1 до {MaxExpectedSteps}";
        // Пустую оценку (ни срока, ни remaining) вызывающий отбрасывает через NullIfEmpty до Validate.
        return null;
    }

    // Без срока, без «что дальше» и без оценки итога шагов (в т.ч. {} и одни старые done/total) оценка
    // бессодержательна: её молча отбрасывают (null), а не отказывают — голос, с которым она пришла, при
    // этом сохраняется. ExpectedSteps — содержание: «значение хранится как есть» (FS-O1).
    // Вызывать после Normalize.
    public FeatureEstimate? NullIfEmpty() =>
        EtaMinutes is null && ExpectedSteps is null && (Remaining ?? []).Count == 0 ? null : this;

    // Trim пунктов и why; пустой why — null. Remaining null (ключа нет) — пустой список: после
    // Normalize Remaining не null.
    public FeatureEstimate Normalize() => this with
    {
        Remaining = (Remaining ?? []).Select(r => (r ?? "").Trim()).ToList(),
        Why = string.IsNullOrWhiteSpace(Why) ? null : Why.Trim(),
    };
}

// Состояния отчёта об авто-выборе маршрута (FeatureWorkflowReport.State). Строки, а не enum
// (урок WorkflowStagePresence): незнакомое значение старый код при чтении не ломает.
// pending — ждёт доставки; sending — занят доставщиком этого процесса (второй его не берёт);
// sent — карточка записана в чат; skipped — терминально не доставляется (чата нет/чужой/не его
// проект): без карточки и без нового чата.
public static class FeatureWorkflowReportStates
{
    public const string Pending = "pending";
    public const string Sending = "sending";
    public const string Sent = "sent";
    public const string Skipped = "skipped";

    public static readonly IReadOnlySet<string> All = new HashSet<string>(StringComparer.Ordinal)
    {
        Pending, Sending, Sent, Skipped,
    };
}

// Отчёт об авто-выборе маршрута фичи (TaskItem.WorkflowReport, разрез 6c51a42a §4): снимок того
// авто-выбора, который был сделан при создании, — он НЕ меняется, когда человек позже меняет
// маршрут (карточка в чате говорит про факт авто-выбора, а не про текущий маршрут).
// State — машинный ход доставки (FeatureWorkflowReportStates); Reason — последняя причина отказа
// записи (журнал повторов, терминального skipped — почему чат не подошёл). Пишет и правит только
// TaskManager; доставка — B2.
public class FeatureWorkflowReport
{
    public string State { get; set; } = FeatureWorkflowReportStates.Pending;
    public string SourceSessionId { get; set; } = "";
    // Снимок авто-выбора: тот же словарь источников, что у FeatureWorkflow.ConfirmationSource.
    public string ConfirmationSource { get; set; } = "";
    public string TemplateId { get; set; } = "";
    public string TemplateName { get; set; } = "";
    public List<string> Skipped { get; set; } = [];
    public DateTime ConfirmedAt { get; set; }
    public string? Reason { get; set; }
}

// Состояния решения по результату этапа (TaskItem.StageDecision.State, разрез d605d245 §2.2).
// Строки, а не enum (урок WorkflowStagePresence): незнакомое значение старый код при чтении
// не ломает. pending — ждёт решения человека; approved — согласовано; returned — «на доработку»
// (следующий Done даёт версию N+1, карточка старой версии помечается superseded);
// superseded — устаревшая версия (вытеснена новой).
public static class StageDecisionStates
{
    public const string Pending = "pending";
    public const string Approved = "approved";
    public const string Returned = "returned";
    public const string Superseded = "superseded";

    public static readonly IReadOnlySet<string> All = new HashSet<string>(StringComparer.Ordinal)
    {
        Pending, Approved, Returned, Superseded,
    };
}

// Решение по версии результата этапа (TaskItem.StageDecision, разрез d605d245 §2.2):
// Version — номер версии (TaskItem.ResultVersion), на которую принято решение; State —
// словарь StageDecisionStates; By — кто принял (id человека | "auto" при Approval=off |
// "human-input" для добавочного плана при AutoWaves); At — момент решения; Comment —
// комментарий («На доработку» обязателен при returned). Единственный писатель —
// TaskManager.DecideStageResult (S-AP); здесь только типы и константы состояний.
public class StageDecision
{
    public int Version { get; set; }
    public string State { get; set; } = StageDecisionStates.Pending;
    public string By { get; set; } = "";
    public DateTime At { get; set; }
    public string? Comment { get; set; }
}

// Критерий приёмки задачи: Id стабилен (на него ссылается свидетельство), Text — измеримая формулировка.
// Covers — id требований фичи (Acceptance-критерии эпика, R1…Rn), которые критерий закрывает
// (трассировка «требование → критерий», разрез «требования фичи и сходимость» §1). Nullable,
// WhenWritingNull: старые записи и старый JSON читаются как раньше, критерий без ссылок
// сериализуется без этого поля. Ссылки сверяются с эпиком в TaskManager (неизвестный/чужой R —
// отказ); у автокритериев финала Covers=[свой id] — копия требования эпика.
public record AcceptanceCriterion(string Id, string Text,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] List<string>? Covers = null)
{
    // Маркер «Covers содержит свой Id» — собирают два места: AcceptanceRules.AssembleFinal
    // вертикали Tasks (автокритерий финала) и TeamWaveService (критерий шага штаба), оба
    // с Covers=[свой id]. Единственный источник признака — здесь, в модели (спине):
    // root-сервисы читают его без ссылки на вертикаль (дефект 8fab024d). JsonIgnore —
    // признак производный, в хранении не появляется.
    [JsonIgnore]
    public bool IsEpicCopy => Covers?.Contains(Id) == true;
}

// Свидетельство по критерию: How — чем проверено, Result — что получилось (вывод, цифры).
public record AcceptanceEvidence(string CriterionId, string How, string Result);

// Результат предгейта: Sha — коммит дерева, по которому гнали проверки; Green — вердикт; Summary — вывод
// красных проверок (для зелёного пусто); RedKey — «отпечаток» причины красного (имена красных
// проверок), RedStreak — сколько красных подряд по одному RedKey (зелёный обнуляет).
// NothingApplicable — отдельный НЕЙТРАЛЬНЫЙ исход «ни одна проверка не применима» (Green при этом false: «зелёным» он
// не считается, ни одна проверка не выполнена), но и не красный: в серию красных и эскалацию не входит, серию прежнего
// красного переносит как есть (PregateRules.Next); закрытие шага он разрешает.
// Outcome — производный трёхзначный исход для читателей вне кода (карточка, выгрузка, статистика): по одному Green
// «нечего проверять» неотличим от провала. Хранится производно — формат записи и бэкапа не меняется.
public record PregateRecord(string Sha, bool Green, string Summary, DateTime At, int RedStreak = 0, string? RedKey = null,
    bool NothingApplicable = false)
{
    public const string OutcomeGreen = "green";
    public const string OutcomeRed = "red";
    public const string OutcomeNeutral = "neutral";

    public string Outcome => NothingApplicable ? OutcomeNeutral : Green ? OutcomeGreen : OutcomeRed;
}

public class TaskSubtask
{
    public string Id { get; init; } = Guid.NewGuid().ToString();
    public string Title { get; set; } = "";
    public bool IsDone { get; set; }
}

// Шаг плана (TaskItem.PlanSteps): код шага (StepRef), его название (Title) и линия (Lane).
// StepRef — ключ шага (тот же, что у step/rework): непуст и уникален внутри задачи.
// Title — человекочитаемое название шага; Lane — линия (бэк/фронт), как у шагов.
// Лимиты — константы (единая точка для валидации в TaskManager и для тестов).
public class PlannedStep
{
    // Потолок числа шагов плана на задачу: план — не таблица на тысячу строк.
    public const int MaxSteps = 200;
    // Максимальная длина кода шага (StepRef) и названия (Title). Длина — в UTF-16 code units
    // (string.Length): эмодзи/суперскрипты съедают по 2 единицы (минор 8, оговорено).
    public const int MaxStepRefLength = 40;
    public const int MaxTitleLength = 200;

    public string StepRef { get; set; } = "";
    public string Title { get; set; } = "";
    public string? Lane { get; set; }

    // Трассировка шага плана (разрез «требования фичи и сходимость» §1): id требований фичи
    // (Acceptance-критерии эпика, R1…Rn), которые step закрывает. Nullable: нет связей — null;
    // WhenWritingNull — старый план сериализуется без поля. Сверка ссылок с эпиком и разбор
    // plan-задач штаба — шаг 2B; здесь поле сохраняется при NormalizePlanSteps.
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public List<string>? Acceptance { get; set; }

    // Вид шага: строка, а не enum — откат кода с новым значением enum уносит стор в .corrupt
    // (урок McpCatalogRef). null = step; в знаменатель прогресса идут только шаги (null/step).
    public string? Kind { get; set; }

    public const string KindStep = "step";
    public const string KindReview = "review";
    public const string KindQa = "qa";
    public const string KindFinal = "final";
    public static readonly string[] Kinds = [KindStep, KindReview, KindQa, KindFinal];

    // Исполняемый шаг плана (учитывается в знаменателе): kind не задан или step.
    public bool IsStep => Kind is null || string.Equals(Kind, KindStep, StringComparison.Ordinal);
}

public enum TaskItemStatus { Todo, InProgress, Done }
public enum TaskItemPriority { Low, Medium, High, Urgent }
public enum TaskItemAssignee { Me, Claude }

// Правило повторения задачи. Weekdays — ISO-дни недели (1=Пн … 7=Вс), только для Weekly.
// Until — последняя допустимая дата серии (YYYY-MM-DD, включительно).
public class TaskRecurrence
{
    public TaskRecurrenceType Type { get; set; } = TaskRecurrenceType.Daily;
    public int Interval { get; set; } = 1;   // каждые N дней/недель/месяцев/лет
    public List<int>? Weekdays { get; set; }
    public string? Until { get; set; }
}

// None — wire-сентинел в UpdateTaskRequest: «убрать повторение» (аналог "" у строк)
public enum TaskRecurrenceType { None, Daily, Weekly, Monthly, Yearly }
