// Модель фичи для режима «Исполнение фичи» в «Плане хода».
//
// Источник правды — БЭК: агрегат `FeatureRun` считает `FeatureProjector.Build`
// (backend/ClaudeHomeServer.Tasks/Projector/FeatureRun.cs) и приходит готовым из
// REST `GET /api/tasks/features?sessionId=…`. Фронт НЕ пересчитывает конвейер —
// только отображает. Ниже — зеркало полей бэкового агрегата (camelCase, как
// сериализует MVC); задачи внутри — подмножество `TaskItem`, которое несёт ответ.
//
// Что считать источником: бэк. `progress` — `double 0..1` (доля решённых витков),
// `verdicts.loops` — СЧЁТЧИК (`returned + acceptedWithRemarks`), не boolean:
// UI-условие «были правки» = `loops > 0`.

// Задача в агрегате фичи: подмножество `TaskItem` бэка (camelCase), которое
// использует карточка. Все поля аддитивны и nullable — UI обязан пережить
// отсутствие любого (старые задачи без разметки не несут feature-полей).
import type { StepProgress } from '../lib/featureProgress';
import type { AcceptanceCriterion, AcceptanceEvidence } from './index';
import type { WorkflowChange, WorkflowChangeRequest, WorkflowMandate, WorkflowProposal } from '../features/workflowTemplates/types';
import type { ConfirmedRoute } from '../components/feature/FeatureWorkflowConfirmModel';

export interface FeatureTask {
  id: string;
  title: string;
  // Проект задачи (бэк шлёт полный TaskItem): нужен футеру карточки для openTaskInSection.
  projectId?: string | null;
  status?: 'todo' | 'inProgress' | 'done' | null;
  kind?: 'task' | 'defect' | null;
  // Роль в конвейере: feature · cut · plan · step · rework · review · qa · final · merge · consult.
  role?: string | null;
  featureId?: string | null;           // id эпика
  stepRef?: string | null;            // код шага («Ш1», «D1c»)
  lane?: string | null;               // линия («бэк», «фронт», «тест»)
  reviewOf?: string[] | null;         // id задач, которые оценивает это ревью/проверка/финал
  worktreeBranch?: string | null;
  personaId?: string | null;
  createdAt?: string | null;
  // Первые 8 знаков id (бэк: TaskItem.ShortId) — для шапки страницы фичи (B02).
  shortId?: string | null;
  completedAt?: string | null;
  // Запуск исполнителя: отметка старта Claude-исполнителя (у step/rework/финала).
  // Уже приходит в JSON — просто не было описано.
  claudeStartedAt?: string | null;
  // Остановка исполнителя: когда встал и почему (карточка «ждёт человека»).
  executorStoppedAt?: string | null;
  executorStopReason?: string | null;
  // Связанный чат исполнителя (по нему «Сейчас»/тревога открывают чат).
  linkedSessionId?: string | null;
  awaitingHumanSince?: string | null;
  awaitingHumanReason?: string | null;
  verification?: { verdict?: string | null; notes?: string | null } | null;
  // Критерии приёмки (бэк: `TaskItem.Acceptance`): id стабилен (на него ссылается
  // свидетельство), text — измеримая формулировка. Уже приходит в JSON — просто не
  // было описано.
  acceptance?: AcceptanceCriterion[];
  // Свидетельства по критериям (бэк: `TaskItem.Evidence`): связь по criterionId,
  // how/result — чем проверяли и что получилось.
  evidence?: AcceptanceEvidence[];
  // Структурный список шагов плана (бэк: `TaskItem.PlanSteps`): знаменатель «сколько
  // всего» для честного прогресса. На записи бэк допускает его только у role=plan
  // (валидация TaskManager); на выдаче по роли не фильтрует: null, если не заполнен.
  // Аддитивное: старые задачи поля не несут.
  // kind (B2): тип пункта плана — step | review | qa | final; отсутствие или null —
  // step (бэк: TaskItem.PlanStep.IsStep, TaskItem.cs:312, сравнение Ordinal). В
  // знаменатель бэка идут только исполняемые пункты (FeatureStepAccounting.cs:123);
  // «В очереди» фронта — подмножество ровно их же (FB2).
  planSteps?: { stepRef: string; title: string; lane?: string | null; kind?: string | null }[] | null;
  // «Голос фичи» (бэк: `TaskItem.Note`, только у эпика): текст оркестратора/человека
  // с оценкой. На wire — без bySessionId (ее снимает FeatureNoteJsonConverter на границе
  // сериализации). Аддитивное: старый answers и эпик без голоса — undefined/null.
  note?: FeatureTaskNote | null;
  // Срок первой оценки оркестратора после старта (бэк: `TaskItem.InitialEtaMinutes`,
  // пишется один раз, TaskManager.cs:1816): нужен карточке фичи в шапке чата (FS-FCb,
  // «обещали ≈ N»); бэк отдаёт его в run.epic — полном TaskItem. Аддитивное: старые
  // задачи его не несут.
  initialEtaMinutes?: number | null;
  // Предложение маршрута и подтверждённый маршрут (бэк: `TaskItem.WorkflowProposal` /
  // `TaskItem.Workflow`, только у эпика). Аддитивные: легаси-эпик не несёт ни того, ни
  // другого — блока подтверждения у него нет.
  workflowProposal?: WorkflowProposal | null;
  workflow?: ConfirmedRoute | null;
  // Мандат агентской смены маршрута, pending-заявка и журнал смен (бэк: TaskItem.
  // WorkflowMandate/WorkflowChangeRequest/WorkflowHistory, M2/M3). Журнал — в порядке стора
  // (старшие в начале), не как history в GET workflow. Аддитивные: старые записи не несут.
  workflowMandate?: WorkflowMandate | null;
  workflowChangeRequest?: WorkflowChangeRequest | null;
  workflowHistory?: WorkflowChange[] | null;
  // Режим маршрута (бэк: `TaskItem.RouteRequired`): true — блок маршрута показывается,
  // даже когда предложения нет (модель не ответила / ответ не разобран). У легаси-эпика
  // поля нет (undefined/null) — блока нет.
  routeRequired?: boolean | null;
}

// Голос фичи на wire (зеркало бэкового `FeatureNote`, camelCase; bySessionId наружу
// не отдаётся — FeatureNoteJsonConverter). stageAtWrite/stateAtWrite — штамп момента
// записи; оценка — ниже.
export interface FeatureTaskNote {
  text: string;
  at: string;
  byUser: boolean;
  stageAtWrite: string;
  stateAtWrite: string;
  estimate?: FeatureTaskEstimate | null;
}

// Оценка оркестратора (бэк: `FeatureEstimate`, `FeatureNote.Estimate`): срок до готовности (etaMinutes, null — не оценивался) и «что дальше». Процента в оценке
// нет: готовность — только stepProgress. Считает автор оценки (оркестратор).
export interface FeatureTaskEstimate {
  remaining?: string[] | null;
  etaMinutes?: number | null;
  why?: string | null;
}

// Исход витка: строго пять значений (бэк: `FeatureRound.Verdict`).
// `running` — виток открыт, вердикта ещё нет. «Принял с правками»
// (accepted_with_remarks) считается возвратом: работа вернулась к исполнителю.
export type FeatureRoundVerdict =
  | 'returned'
  | 'accepted_with_remarks'
  | 'accepted'
  | 'withdrawn'
  | 'running';

// Один виток ревью/проверки/финала (бэк: `FeatureRound`). Живёт в цепочке шагов
// (`FeatureStepChain.rounds`) и в стадиях qa/final (`FeatureStage.rounds`).
// Порядок витков в цепочке даёт бэк — по завершению (CompletedAt, при равенстве —
// по старту задачи); `startedAt` здесь только для показа, по нему НЕ сортировать
// (решение Александра, шов 2б: старты внутри цепочки могут идти не по возрастанию).
export interface FeatureRound {
  n: number;
  verdict: FeatureRoundVerdict;
  // Id задачи ревью/проверки/финала, которая и есть этот виток.
  reviewTaskId?: string | null;
  // Исполнитель витка (PersonaId задачи).
  personaId?: string | null;
  // Старт витка: ClaudeStartedAt задачи, иначе CreatedAt.
  startedAt?: string | null;
  // Закрытие витка: CompletedAt задачи; null — ещё идёт.
  completedAt?: string | null;
  // Причина: Verification.Notes.
  reason?: string | null;
  // Б7: чат витка (LinkedSessionId задачи ревью/проверки/финала, fail-closed); null — нет.
  reviewChatId: string | null;
}

// Счётчики исходов витков (бэк: `FeatureVerdicts`). `loops` — СЧЁТЧИК
// (`returned + acceptedWithRemarks`), не boolean: «были правки» = `loops > 0`.
export interface FeatureVerdicts {
  accepted: number;
  acceptedWithRemarks: number;
  returned: number;
  withdrawn: number;
  loops: number;
}

// Ключ стадии конвейера (бэк: `FeatureStage.Key`), в порядке жизненного цикла.
// design — необязательный этап после cut (W4-DES-B): без задач — state 'skipped'.
export type StageKey = 'cut' | 'design' | 'plan' | 'prod' | 'review' | 'qa' | 'final' | 'merge';
// Состояние стадии (бэк: `FeatureStage.State`).
// `skipped` — необязательный этап, которого фича не проходила (design без задач,
// W4-DES-B); бэк отдаёт его для этапа design (дефект a2155c1b).
export type StageState = 'done' | 'active' | 'pending' | 'absent' | 'skipped';
// Тон активной стадии (бэк: `FeatureStage.Tone`): run — идёт; wait — ждёт человека;
// stopped — исполнитель встал; loop — работа вернулась (доработка идёт).
export type StageTone = 'run' | 'wait' | 'stopped' | 'loop';

// Состояние фичи (бэк: `FeatureRun.State`, константы `FeatureStates`; 11 значений,
// camelCase как в JSON). Единая точка правды: из неё бэк выводит bucket строки
// индекса и порядок OrderRuns. Приоритет (первое совпавшее побеждает):
// merged → closed → paused → stopped → waiting → draft → merging → merge_pending →
// running → not_started → idle (W4-HOLD-B1).
export type FeatureState =
  | 'not_started'
  | 'running'
  | 'waiting'
  | 'stopped'
  | 'merge_pending'
  | 'merging'
  | 'merged'
  | 'closed'
  | 'idle'
  | 'paused'
  | 'draft';

// Исполнитель стадии (бэк: `FeatureStageExecutor`): одна запись на задачу стадии.
// Бэк отдаёт сырые данные (TaskRole/StepRef/Lane, статус, исполнителя) — подпись роли
// (roleLabel) строит фронт. Статус выведен из полей задачи: running — идёт; waiting — ждёт
// человека; stopped — исполнитель встал; done — закрыта; pending — не стартовала.
export interface FeatureStageExecutor {
  // Исполнитель (PersonaId задачи); null — нет.
  personaId: string | null;
  // Id задачи.
  taskId: string;
  // Роль задачи как есть (step/rework/review/qa/final/merge/cut/plan/consult); null — нет.
  taskRole: string | null;
  // Код шага (у step/rework); null — нет.
  stepRef: string | null;
  // Линия как есть (back/front/…); null — нет.
  lane: string | null;
  // Статус: running | waiting | stopped | done | pending.
  status: 'running' | 'waiting' | 'stopped' | 'done' | 'pending';
  // Чат исполнителя (LinkedSessionId, fail-closed); null — нет.
  chatId: string | null;
  // true — чат исполнителя в архиве.
  chatArchived: boolean;
  // Короткая подпись модели; null — нет.
  modelLabel: string | null;
  // Полное имя модели; null — нет.
  modelFull: string | null;
  // W4-3B: связь «оценивает →»: task.reviewOf, отфильтрованный по задачам этого run.
  // Висящие (задачи нет) и чужые id наружу не выходят — их число в reviewOfOutside.
  // Аддитивное: старые ответы их не несут — UI обязан пережить отсутствие.
  reviewOf?: string[] | null;
  reviewOfOutside?: number;
}

// Стадия конвейера фичи (бэк: `FeatureStage`). Арифметику считает бэк, фронт
// только показывает (шаг Ф5).
export interface FeatureStage {
  key: StageKey;
  // Графовые поля стадии (G3, разрез 2 §1.7, бэк: FeatureRun.cs:279-292). Аддитивные:
  // старые ответы их не несут — UI обязан пережить отсутствие; фолбэк модели зеркалит
  // бэка (id → ключ, after → [], column → 0 — FeatureProjector.cs:804-814), ничего не
  // пересчитывает (C3a).
  // Id этапа: у фичи с маршрутом — id этапа маршрута (уникален в графе), у легаси-стадии —
  // её ключ (бэк: FeatureStage.Id). Выбор стадии — по нему, не по индексу.
  id?: string;
  // Роль этапа (ключ TaskRoles): у фичи с маршрутом — из RouteStage.Role, у легаси — роль
  // её задач (бэк: FeatureStage.Role).
  role?: string;
  // Линия этапа (back | front | other) — только у графового этапа роли step, иначе null
  // (бэк: FeatureStage.Lane).
  lane?: string | null;
  // Имя этапа (G7, a5d0c76e): замороженный RouteStage.Title подтверждённого маршрута; бэк
  // гарантирует различимость имён у этапов с общей парой (role, lane) — «Параллельный цикл»
  // даёт qa-plan «Проверка плана» / qa «Проверка». У легаси-стадии и этапа без имени — null:
  // фронт тогда подписывает узел именем роли и линией (своей таблицы имён фронт не ведёт).
  title?: string | null;
  // Предшественники в графе — id этапов (бэк: FeatureStage.After): у легаси пусто, графа нет.
  after?: string[];
  // Колонка графа = длиннейший путь от корня (бэк: WorkflowGraph.Columns, FeatureRun.cs:290-292);
  // у легаси-стадии — 0. Фронт группирует строго по этому полю и НЕ пересчитывает колонки.
  column?: number;
  state: StageState;
  // Тон — только у active, иначе null.
  tone?: StageTone | null;
  // Число проходов через стадию (у prod — 1 + возвраты, у остальных — число задач).
  passes: number;
  // Id задач стадии (в порядке, в котором их дал вызывающий).
  taskIds: string[];
  // ClaudeStartedAt идущей (InProgress) задачи стадии; null — не идёт.
  runningSince?: string | null;
  // Витки стадии (только у стадий qa/final); у остальных — пусто.
  rounds: FeatureRound[];
  // Шаг с наибольшим числом витков (только у стадии review); null — витков нет.
  longestStepRef?: string | null;
  // F8: исполнители стадии (имена для подписи-мета), число задач стадии (склонение
  // «N задач» в мета) и исход стадии (returned/accepted_with_remarks/accepted/withdrawn/
  // running → слово в мета). Аддитивные и nullable: старые ответы их не несут — UI обязан
  // пережить отсутствие (без подписи-мета).
  personaIds?: string[];
  taskCount?: number;
  verdict?: FeatureRoundVerdict | null;
  // Б2: начало стадии (мин. ClaudeStartedAt задач стадии); null — ни одна не стартовала.
  firstStartedAt: string | null;
  // Б2: конец стадии — макс. CompletedAt, только если все задачи Done; незакрытая стадия —
  // null. Семантика для минут/пересечений; край полосы Ганта — отдельное поле barEnd.
  lastCompletedAt: string | null;
  // Правый край полосы Ганта (W5-DEF): стадия в работе — «сейчас»; вставшая — момент
  // остановки; закрытая — макс. CompletedAt; null — активности не было.
  barEnd: string | null;
  // Б2: длительность по часам стены (минуты): объединение интервалов задач стадии
  // (параллельные не складываются); пустая стадия → 0.
  approxMinutes: number;
  // Б2: пересекается ли стадия с идущей (интервалы пересекаются с задачами ДРУГОЙ стадии,
  // которая ещё идёт); стадия без интервалов → false.
  overlapsActive: boolean;
  // Б2: исполнители стадии (по одному на задачу стадии, в порядке, в котором задачи дал
  // вызывающий). Сырые данные — подпись роли строит фронт (roleLabel).
  executors: FeatureStageExecutor[];
  // B01 (узел графа процесса). Аддитивные: старые ответы их не несут — UI переживает отсутствие.
  // Имена исполнителей по порядку personaIds; минуты работы (null — не начат);
  // чего ждёт этап (human — вопрос человеку, branches — ветки-предшественники);
  // число возвратов на доработку; полоска задач ветки; линия узла (back | front).
  personaNames?: string[];
  elapsedMinutes?: number | null;
  waiting?: 'human' | 'branches' | null;
  returns?: number;
  taskSegments?: FeatureStageSegments | null;
  line?: 'back' | 'front' | null;
  // B10: маршрут ещё не подтверждён человеком — узел показывает пометку «предложено».
  proposed?: boolean;
  // B11: этап предложенного маршрута включён «по решению» (presence=optional): true — по решению,
  // false — обязательный; null/отсутствует — признака нет (легаси, подтверждённый маршрут).
  byDecision?: boolean | null;
}

// Полоска задач этапа (B01, бэк: FeatureStageSegments): закрытые / идущие / всего.
export interface FeatureStageSegments {
  done: number;
  running: number;
  total: number;
}

// Цепочка шага (бэк: `FeatureStepChain`): задача шага + её доработки, в порядке времени.
export interface FeatureStepChain {
  // Код шага («Ш1», «D1c»).
  stepRef: string;
  // Линия шага как есть.
  lane?: string | null;
  // Название шага (первая задача цепочки).
  title: string;
  // Исполнитель шага (PersonaId первой задачи цепочки).
  personaId?: string | null;
  // Задачи цепочки (шаг + доработки) в порядке времени.
  taskIds: string[];
  // Исход: accepted | withdrawn | returned | running | pending.
  outcome: string;
  // Шапка деталей шага (строка по-русски).
  status: string;
  // Длительность (минуты): от старта первой задачи до закрытия последней.
  durationMinutes: number;
  // Откуда родилась доработка: review | qa | final | null.
  source?: string | null;
  // Число витков с возвратом (returned/accepted_with_remarks) по этому шагу.
  loops: number;
  // Витки цепочки: ревью/проверки/финалы, связанные через ReviewOf, в порядке времени.
  rounds: FeatureRound[];
  // Б7: чат исполнителя шага (LinkedSessionId, fail-closed); null — нет.
  chatId: string | null;
  // Когда шаг начал ждать ревью и когда принят (ISO). Поля делает бэк; пока их нет —
  // лента показывает только слово состояния без времени.
  waitingSince?: string | null;
  acceptedAt?: string | null;
  // Шаг «в master» (P1/F1, бэк: `FeatureStepChain.InMaster`, FeatureRun.cs:384): все задачи
  // цепочки сданы строго до закрытия мержа (у мержа с reviewOf — только перечисленные).
  // Ортогонален Outcome: принятость от него не зависит. Аддитивное: старые ответы не несут.
  inMaster?: boolean;
  // Момент мержа, в который шаг попал в master (первый подходящий; бэк: `MergedAt`,
  // FeatureRun.cs:386); null — не в master.
  mergedAt?: string | null;
  // Доработка после мержа (FS-PB2, бэк: `FeatureStepChain.FollowUp`, FeatureRun.cs:419): шаг
  // заведён позже первого мержа и вне действующего плана — в знаменатель, корзины и линии не
  // входит, цепочка в списке остаётся. Аддитивное: старые ответы не несут.
  followUp?: boolean;
}

// Метка мержа для ганта (P1/F1, бэк: `FeatureMergeMark`, FeatureRun.cs:118-123): id задачи
// мержа, момент закрытия и шаги, попавшие в master по этому мержу (шаг — в первом
// подходящем мерже: `FeatureStepChain.mergedAt == at`).
export interface FeatureMergeMark {
  taskId: string;
  at: string;
  stepRefs: string[];
}

// Возвраты одного источника (ревью/проверка/финал) (бэк: `FeatureSourceReturns`).
export interface FeatureSourceReturns {
  // Возвраты этого источника — витки только с вердиктом returned. Сумма по источникам = verdicts.returned.
  count: number;
  // Принято с замечаниями (accepted_with_remarks): в возвраты не входит. Сумма по источникам =
  // verdicts.acceptedWithRemarks. Необязательное: старые ответы поля не несут.
  remarks?: number;
  // Сколько из возвратов (count), чья доработка ещё не done (бейдж в тревожный тон).
  open: number;
}

// Возвраты по источникам: ревью/проверка/финал (бэк: `FeatureReturnsBySource`).
export interface FeatureReturnsBySource {
  review: FeatureSourceReturns;
  qa: FeatureSourceReturns;
  final: FeatureSourceReturns;
}

// Линия фичи (back/front/прочее) (бэк: `FeatureLane`): исполнители и счётчики.
export interface FeatureLane {
  // Нормализованная линия: back | front | other.
  lane: string;
  // Исполнители (уникальные, в порядке первого появления).
  personaIds: string[];
  // Всего шагов в линии.
  total: number;
  // Принятые (Done) шаги.
  accepted: number;
  // Шаги линии, у которых был хотя бы один виток returned («принято с замечаниями» здесь нет).
  returns: number;
}

// «Сейчас»: одна InProgress-задача фичи (бэк: `FeatureNow`).
export interface FeatureNow {
  taskId: string;
  // Стадия конвейера: cut | plan | prod | review | qa | final | merge.
  stage: string;
  // Исполнитель (PersonaId задачи).
  personaId?: string | null;
  // Код шага (у step/rework).
  stepRef?: string | null;
  title: string;
  // Старт: ClaudeStartedAt задачи; null — не запускалась.
  startedAt?: string | null;
  // Связанный чат исполнителя.
  linkedSessionId?: string | null;
  // W4-ANB: сторож окликнул исполнителя (NudgedAt бэка, FeatureRun.cs:143). Аддитивное.
  nudgedAt?: string | null;
  // W4-ANB: исполнитель не ответил на оклик, сторож позвал человека (StaleAlertedAt, FeatureRun.cs:144).
  staleAlertedAt?: string | null;
}

// Риск мержа (бэк: `FeatureMergeRisk`): только у тревоги kind == 'merge' — что
// в трекере расходится с «финал принят» (Ш8). Фронт ничего не считает: печатает
// список как пришёл (нули бэк не кладёт, порядок даёт бэк). Виды (бэк:
// FeatureMergeRiskKinds, FeatureRun.cs:215-228):
// not_created — не заведено шагов; open — заведены, но не приняты и ЖИВЫЕ
// (работа или виток идут); tail — закрытый хвост: сданные, но не принятые шаги
// (FS-XT0, §8.3) — это риск РЕШЕНИЯ («снять или оставить»), он требует выбора
// человека в диалоге мержа и не печатается строкой, как живые;
// tracker — трекер расходится.
export interface FeatureMergeRisk {
  kind: 'not_created' | 'open' | 'tail' | 'tracker';
  count: number;
}

// Решение о закрытом хвосте при мерже (FS-XT1/FS-XF1, §8.3): тело POST merge
// { tail }. 'withdraw' — снять хвост и мержить (бэк: WithdrawMergeTail, Origin
// = merge_tail), 'keep' — мержить, оставив сданные непринятые шаги (запись
// журнала merge_with_tail). Без решения при непустом хвосте бэк отвечает 409
// tail_decision_required (TasksController.cs:1645-1652).
export type MergeTailDecision = 'withdraw' | 'keep';

// Тревога фичи (бэк: `FeatureAttention`): один элемент либо null.
// Приоритет: stopped → wait явный → wait «мерж».
export interface FeatureAttention {
  // wait | stopped | merge (merge — только пока merge-задачи нет, финал принят).
  kind: 'wait' | 'stopped' | 'merge';
  // Id задачи, к которой относится тревога (у «мерж» — финал).
  taskId?: string | null;
  // С какого момента: ExecutorStoppedAt / AwaitingHumanSince / CompletedAt финала.
  since?: string | null;
  // Причина: ExecutorStopReason / AwaitingHumanReason / "мерж".
  reason?: string | null;
  // Исполнитель (PersonaId задачи).
  personaId?: string | null;
  // Связанный чат исполнителя.
  linkedSessionId?: string | null;
  // Риски мержа (бэк: `FeatureRun.MergeRisks`): только у kind == 'merge' (Ш8).
  // Аддитивное: старые ответы поля не несут — UI обязан пережить отсутствие.
  mergeRisks?: FeatureMergeRisk[];
}

// Итог смерженной фичи (бэк: `FeatureSummary`): только у закрытой, иначе null.
export interface FeatureSummary {
  // Момент мержа: CompletedAt merge-задачи; null — мержа нет (итог по закрытию эпика).
  mergedAt?: string | null;
  // Длительность (минуты): от старта первой задачи до мержа/закрытия.
  durationMinutes: number;
  // Число задач фичи (эпик + дочерние).
  tasks: number;
  // Число шагов (из StepChains).
  steps: number;
  // Число возвратов (Loops).
  loops: number;
}

// Удержание фичи (бэк: `FeatureRun.Hold`, W4-HOLD-B1): копия поля эпика. reason —
// 'draft' | 'manual' | 'queue' (FeatureHoldReasons); since — момент постановки
// удержания (FeatureHold.Since). null/undefined — удержания нет, работа разрешена.
export interface FeatureHold {
  reason: string;
  since?: string | null;
}

// Место фичи в очереди проекта (волна 6): считает бэк (FeatureQueuePolicy), фронт не пересчитывает.
export interface FeatureQueue {
  position: number;
  length: number;
}

// Агрегат фичи — зеркало бэкового `FeatureRun`. `epic`/`steps`/`reviews`/`qa`/
// `final`/`merge` — задачи трекера, сгруппированные проектором по роли;
// `verdicts`/`progress`/`ready` вычисляет бэк, фронт только показывает.
// Старые поля (epic/steps/reviews/qa/final/merge/verdicts/progress/ready) пока
// использует `FeatureRunView` (страница фичи) — не удалять.
// Новые поля (cut/plan/stages/stepChains/now/attention/returnsBySource/lanes/
// stepsAccepted/stepsTotal/stagesPassed/stagesTotal/lastActivityAt/closed/summary) — аддитивные и
// nullable-терпимые: опциональны, UI обязан пережить их отсутствие (старые данные).
// Метастрока шапки страницы фичи (B02, бэк: FeatureRunMeta). Снятые этапы в stagesTotal не входят;
// у легаси-фичи: 0/0, parallelBranches 0, progressPct null, approx true («≈»).
export interface FeatureRunMeta {
  stagesDone: number;
  stagesTotal: number;
  parallelBranches: number;
  etaMinutes: number | null;
  progressPct: number | null;
  approx: boolean;
}

// Требование, из-за которого принятый финал устарел (фича «История решений»
// b8e4874c, шаг 1; бэк: FeatureRun.FinalStaleRequirements / FeatureStaleRequirement):
// финал принят по прежнему списку требований, а с тех пор в эпике появилось новое
// требование (added) или изменился текст существующего (changed). Фронт не
// пересчитывает — показывает список сервера в серверном порядке (порядок эпика).
export interface FeatureFinalStaleRequirement {
  // Id требования (Acceptance эпика, R1…Rn).
  id: string;
  // Текущий текст требования (дословно показывается в плашке).
  text: string;
  // Как требование изменилось относительно снимка финала.
  change: 'added' | 'changed';
}

export interface FeatureRun {
  featureId: string;
  // B02: метастрока шапки. Аддитивное: старые ответы не несут.
  meta?: FeatureRunMeta;
  // Состояние фичи (бэк: `FeatureRun.State`, 11 значений, всегда отдаётся).
  // Единая точка правды: из неё выводится bucket строки индекса и порядок OrderRuns.
  state: FeatureState;
  // Удержание фичи (W4-HOLD-B1): null/undefined — удержания нет.
  hold?: FeatureHold | null;
  // Место в очереди: только у фичи в очереди (hold.reason = 'queue').
  queue?: FeatureQueue | null;
  // p.32: nullable-терпимо (опционально), как и остальные новые поля — UI обязан
  // пережить отсутствие epic (защита в taskCounters: run.epic ? [run.epic] : []).
  epic?: FeatureTask;
  steps: FeatureTask[];
  reviews: FeatureTask[];
  qa: FeatureTask[];
  final: FeatureTask | null;
  merge: FeatureTask | null;
  // Разрез (role=cut) и план (role=plan) фичи.
  cut?: FeatureTask[];
  plan?: FeatureTask[];
  // Id действующих планов (бэк: `FeatureRun.ActivePlanIds`, FeatureRun.cs:44-46 — результат того
  // же ActivePlans, что считает учёт шагов): не снятые и не вытесненные более поздним планом с
  // пересекающимися ключами. План вне списка — снят или замещён: его шаги не входят ни в
  // знаменатель, ни в «очередь» фронта. Пустой список — действующих планов нет (это НЕ то же
  // самое, что отсутствие поля). Аддитивное: старые ответы поля не несут — UI обязан пережить
  // отсутствие; своё правило вытеснения фронт не выводит (дефект 128fd73a).
  activePlanIds?: string[];
  awaitingHumanSince?: string | null;
  awaitingHumanReason?: string | null;
  verdicts: FeatureVerdicts;
  progress: number;   // доля решённых витков, 0..1
  // Финал принят И его снимок актуален: устаревший принятый финал в ready не входит
  // (b8e4874c, шаг 1; бэк: FeatureProjector.BuildCore — ready = finalStale is null
  // && IsFinalAccepted).
  ready: boolean;
  // «Финал устарел» (b8e4874c): снимок принятого финала (R-копии final.Acceptance)
  // отстал от требований эпика. null/поля нет — снимок актуален или финал не принят
  // (пустого списка бэк не даёт). Непустой — мерж закрыт до повторной приёмки: тег
  // страницы «финал устарел», плашка FeatureFinalStaleNotice, 409 final_stale на
  // попытку мержа. Порядок — как вернул сервер (по эпику), фронт не пересортировывает.
  // Аддитивное: старые ответы поля не несут — UI обязан пережить отсутствие.
  finalStaleRequirements?: FeatureFinalStaleRequirement[] | null;
  // Конвейер: 8 стадий в порядке жизненного цикла (cut → design → plan → prod → review → qa →
  // final → merge); design необязательна — без задач её сегмент skipped (W4-DES-B).
  stages?: FeatureStage[];
  // Цепочки шагов: по одной на шаг (stepRef) — задача шага + её доработки, по времени.
  stepChains?: FeatureStepChain[];
  // «Сейчас»: все InProgress-задачи фичи, по убыванию ClaudeStartedAt. У закрытой — пусто.
  now?: FeatureNow[];
  // Тревога: stopped → wait явный → wait «мерж»; один элемент либо null.
  attention?: FeatureAttention | null;
  // Возвраты по источникам (ревью/проверка/финал).
  returnsBySource?: FeatureReturnsBySource;
  // Линии (back/front/прочее): исполнители и счётчики.
  lanes?: FeatureLane[];
  // Счётчик шагов: принятые (Done) / все (из StepChains).
  stepsAccepted?: number;
  stepsTotal?: number;
  // Счётчик этапов «пройдено N из M» (G3, разрез 2 §1.7, бэк: FeatureRun.cs:91-95): отдельная
  // ось от процента по шагам (StepProgress не трогается). M — число этапов подтверждённого
  // маршрута (у легаси-фичи — 0, графа нет); N — стадии с состоянием done. Аддитивное:
  // старые ответы поля не несут — UI обязан пережить отсутствие.
  stagesPassed?: number;
  stagesTotal?: number;
  // Честный прогресс по шагам (волна 3, Ф-pr): planState/total/accepted/review/work/
  // notCreated/withdrawn/unlinkedReworks. Аддитивное: старые ответы не несут.
  stepProgress?: StepProgress;
  // Последняя активность: максимум по CompletedAt/ClaudeStartedAt задач фичи и времени мержа.
  lastActivityAt?: string | null;
  // W4-ANB: «тихо» — не закрыта, ни одна задача не идёт, ≥24 ч без активности (граница включена).
  // Считает бэк (FeatureProjector.cs:494); фронт только показывает. Аддитивное: старые ответы не несут.
  quiet?: boolean;
  // Закрыта: эпик Done (смерженная фича с открытым эпиком — не закрыта).
  closed?: boolean;
  // Итог смерженной фичи (у закрытой и у смерженной с открытым эпиком); иначе null.
  summary?: FeatureSummary | null;
  // «Хвосты после мержа» (GC-B4, бэк: `FeatureRun.PostMergeTails`): id любой незакрытой
  // дочерней задачи фичи, кроме merge, по CreatedAt. Тревогу не поднимают — висят
  // отдельной строкой. У недоведённой до терминального состояния фичи — пустой список.
  // Аддитивное: старые ответы поля не несут — UI обязан пережить отсутствие.
  postMergeTails?: string[];
  // Ключи закрытого хвоста (FS-XT1, §8.3, бэк: `FeatureRun.ClosedTailKeys`, FeatureRun.cs:113):
  // stepRef цепочек «сдано, но не принято», в том же порядке, что ленты шагов; учёт —
  // FeatureStepAccounting, второй точки правды нет. Нужен диалогу мержа: он показывает
  // хвост поимённо и отправляет решение по этим ключам (SlimRun список сохраняет,
  // FeatureProjector.cs:983). Пусто/отсутствует — хвоста нет (старые ответы).
  closedTailKeys?: string[];
  // Все закрытые мержи фичи (P1/F1, бэк: `FeatureRun.Merges`, FeatureRun.cs:110): метки для
  // ганта, по моменту закрытия. Не обрезают график: ClosureAt смотрит только на State.
  // Пусто/отсутствует — мержей не было (старые ответы).
  merges?: FeatureMergeMark[];
  // Волна после мержа (P1/F1, бэк: `FeatureRun.WaveAfterMerge`, FeatureRun.cs:113): после
  // последнего закрытого мержа заведён шаг/доработка (или к предыдущему мержу осталась
  // открытая работа) — на ганте это новая волна после последней метки мержа.
  waveAfterMerge?: boolean;
  // Покрытие требованиями (разрез «требования фичи и сходимость» §2.3, шаг 3A; бэк:
  // `FeatureRun.UncoveredRequirementIds`): id требований эпика (Acceptance, R1…Rn),
  // которые не закрыт ни один шаг (Covers). Считается до Slim — переживает в снимке
  // страницы. null/поля нет — у эпика нет требований (бэк: WhenWritingNull); [] — полное
  // покрытие. Только предупреждение (экран — шаг 3F): условия Run покрытием не гейтятся.
  // Порядок — как вернул сервер (по эпику, не по шагам).
  uncoveredRequirementIds?: string[] | null;
  // Расхождения трекера с реальностью (TR-B1c, бэк: `FeatureRun.Tracker`, FeatureRun.cs:107):
  // единая точка правды — индекс несёт только Count, список здесь. Kind — словарь
  // FeatureTracker (unreviewed | returned_no_rework | dead_verdict | reported_open |
  // orphans_in_closed | unplanned_step; epic_open_after_merge убран, FS-AC1); StepRef — ключ цепочки (у цепочечных
  // видов), иначе null. Аддитивное: старые ответы поля не несут — UI обязан пережить отсутствие.
  tracker?: FeatureTrackerIssue[];
}

// Одно расхождение трекера (бэк: `FeatureTrackerIssue`).
export interface FeatureTrackerIssue {
  kind: string;
  taskId?: string | null;
  stepRef?: string | null;
  since?: string | null;
}
