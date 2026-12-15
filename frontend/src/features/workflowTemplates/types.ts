// Типы домена «Шаблоны процесса фичи» (фича feature-workflows, разрез
// docs/research/ai-fabrika-workflow-cut-2026-11.md §1; граф маршрута — разрез 2
// docs/research/ai-fabrika-workflow-2-cut-2026-11.md §1.1–1.2). Зеркалят серверные
// WorkflowTemplate/WorkflowStage/RouteStage (backend/ClaudeHomeServer.Core/Models/WorkflowTemplate.cs;
// контракт ручки — WorkflowTemplatesController.cs, B1c): поля — camelCase, как их отдаёт сервер.
// Правила и клампы — не здесь, а в workflowTemplateModel.ts (то же деление, что на бэке:
// правила в WorkflowRules, не в моделях).
// role/presence/stallPolicy — строки, а не union полей: тот же выбор, что на бэке
// («строки, а не enum» — урок TaskRoles/McpCatalogRef): незнакомая строка при чтении
// просто игнорируется, а не ломает чтение. Белые списки — STAGE_ROLES/… в модели,
// их проверяет stageErrors.

import type { ModelTierValue } from '../../types';
// ConfirmedRoute — тип подтверждённого маршрута модели блока (FeatureWorkflowConfirmModel):
// ответ GET workflow несёт его же. Импорт type-only: в рантайме связь размыкается компилятором.
import type { ConfirmedRoute } from '../../components/feature/FeatureWorkflowConfirmModel';

// Область шаблона: без projectId — глобальная, с projectId — проектная (ScopeOf в контроллере).
export type WorkflowTemplateScope = 'global' | 'project';

// Значения белых списков (серверные WorkflowRules.StageRoles / WorkflowStagePresence.All /
// WorkflowStallPolicies.All). Поля этапов типизированы строкой — см. комментарий в начале файла.
// interview (разрез d605d245 §1.1) — осознанное расширение §0.3: новый вид работы, этап
// «Бриф интервью»; задачу interview создаёт только сервер (P2-2), в маршруте не больше одного.
export type WorkflowStageRole = 'cut' | 'design' | 'plan' | 'step' | 'review' | 'qa' | 'final' | 'merge' | 'interview';
export type WorkflowStagePresence = 'on' | 'optional' | 'off';
export type WorkflowStallPolicy = 'nudge-alert' | 'alert' | 'stop-alert';

// Источник подтверждения маршрута (серверный WorkflowConfirmationSources, B3/разрез 6c51a42a §1):
// human — ручное подтверждение (ручка confirm), model — авто-выбор пригодного предложения модели,
// default — авто-выбор кодового «Полного цикла», когда пригодного ответа не было, agent —
// агентская смена по мандату (M2, разрез 6fa30f10 §1). Строки, а не
// union значений: поле source типизировано строкой (тот же приём, что role/presence) — незнакомая
// строка при чтении не ломает показ, её источник выводится из autoConfirmed (фолбэк, как на бэке).
export const CONFIRMATION_SOURCES = ['human', 'model', 'default', 'agent'] as const;
export type ConfirmationSource = (typeof CONFIRMATION_SOURCES)[number];

// Ссылка на версию шаблона: у проектного шаблона — от какого глобального он форкнут (BasedOn).
export interface WorkflowTemplateRef {
  templateId: string;
  version: number;
}

// Этап шаблона = роль задачи из закрытого набора TaskRoles (разрез §0.3: новых видов работ
// шаблон не вводит; rework берёт этап step). Порядок этапов — порядок маршрута (топологический:
// after ссылается только на стоящие раньше).
export interface WorkflowStage {
  // Id этапа (разрез 2 §1.1): slug [a-z0-9-]{1,32}, уникален в шаблоне; null → роль.
  // Ключ всех ссылок графа: после normalizeStages этапы опознаются по id, не по индексу и не по роли.
  id?: string | null;
  // Имя этапа (G7, решение контракта a5d0c76e по возврату R-C3a): необязательное, 1..40 после
  // обрезки, пустая → null. Обязательно и различно в группе этапов с общей парой (Role, Lane) —
  // без него граф показал бы две неотличимые «Проверки» (qa-plan и qa). Проверяет сервер
  // (WorkflowRules.ValidateTitleGroups); здесь — показ и правка, необходимость подсказывает
  // titleRequired. В подтверждённом маршруте имя заморожено (серверный RouteStage.Title).
  title?: string | null;
  // Id этапов, стоящих раньше в списке; null → [предыдущий в списке], для первого — [].
  // Ссылка на себя или вперёд — ошибка сервера (разрез 2 §1.6), здесь она не проверяется.
  after?: string[] | null;
  // Только у role=step: 'back' | 'front' | 'other' (лексика FeatureProjector.NormalizeLane);
  // у прочих ролей и неизвестное значение — отказ сервера.
  lane?: string | null;
  // Значение из STAGE_ROLES; незнакомая строка возможная (младший/старший сервер) —
  // модель назовёт её в stageErrors, сервер откажет при сохранении.
  role: string;
  // 'on' | 'optional' | 'off' (разрез §1 «Пропуск»): пропуск выражен полем, а не
  // отсутствием этапа — состав маршрута остаётся видимым в шаблоне.
  presence: string;
  // ─── Интерактивные этапы (разрез d605d245 §2.1) ───
  // Показ результата этапа (ключевой чат, страница фичи). Допустимы только у ролей
  // interview|plan|design (GATES_ROLES в модели); null — дефолт резолвера StageGates
  // (Show=true). Аддитивное nullable-поле: нет поля — переключатель его не отправляет.
  show?: boolean | null;
  // Требование согласования результата человеком (S-AP). Approval=true ⇒ Show=true
  // (проверяет и stageErrors, и сервер). null — дефолт StageGates (Approval у plan штаб-фичи).
  approval?: boolean | null;
  // Кто ведёт план: 'staff' — штаб (план пишет координатор чата-штаба), 'task' — обычная
  // plan-задача. Допустим только у interview|plan|design; null — дефолт StageGates.
  executor?: 'staff' | 'task' | null;
  // Флаг требований фичи (шаг 2A фичи «требования фичи и сходимость»): true — результат этапа
  // (бриф интервью / нарезка) предлагает нумерованный список проверяемых требований R1…Rn;
  // false/нет — «по ситуации». НЕ привязан к включению этапа (Presence) и не подменяет
  // Show/Approval — отдельный флаг состава результата. Допустим только у ролей interview|cut
  // (REQUIREMENTS_ROLES в модели; на бэке — WorkflowRules.RequirementsRoles), у прочих любое
  // значение — ошибка валидации (stageErrors подсказывает до отправки). Сервер копирует флаг
  // в RouteStage и в слепок задачи как заморозку: подтверждённый маршрут не читает свежую
  // настройку задним числом. Пустое значение (нет поля / null) при чтении — «по ситуации».
  requireRequirements?: boolean | null;
  // Кого звать: подсказка оркестратору и предзаполнение personaId. Взаимоисключимо с
  // personaId (валидирует сервер; stageErrors подсказывает до отправки). 'none' — не задана.
  // Строкой: встроенный ключ каталога или ключ записи реестра (как Persona.specialty).
  specialty?: string | null;
  personaId?: string | null;
  // Доп. текст этапа, ≤4000 символов, только ДОБАВЛЯЕТСЯ к правилам хода (И6), никогда не вытесняет.
  prompt?: string | null;
  // Текст оркестратору после доклада (фича 446f75cc, разрез f7f0b82b §1): подсказка к реакции
  // делегатора в ключевом чате. ≤600 символов после обрезки краёв (серверный
  // WorkflowRules.OnReportPromptLimit), рекомендация 300–500 — предупреждение, не отказ;
  // null/пусто — остаётся стандартная подсказка. Маршрут и права не меняет.
  onReportPrompt?: string | null;
  // Варианты реакции по исходам доклада (фича 446f75cc, контракт v1 §1–§2): объект
  // «ключ исхода → текст». Допустимость ключей — по роли и режиму этапа
  // (workflowTemplateModel.reportOutcomeKeys); значение ≤600 единиц UTF-16 после trim;
  // порядок ключей в JSON не значим. PUT: поле отсутствует (или null) → сервер сохраняет
  // прежде полученные варианты этапа; {} → явная очистка; новый клиент всегда шлёт поле
  // объектом, хотя бы {} (normalizeForSave). В RouteStage не переносится.
  onReportPromptsByOutcome?: Record<string, string> | null;
  // Этап поиска (ревью-пара «поиск → проверка»): review-этап сдаёт кандидатов ревью и
  // закрывается без вердикта — единственный исход подсказки у него «search». Допустим
  // только у review (серверный WorkflowRules; stageErrors подсказывает до отправки);
  // null/нет — не задано. Замораживается в RouteStage при подтверждении (бэк).
  noVerdict?: boolean | null;
  // Ячейки матрицы моделей в той же лексике ADR-007: id модели | "preset:{id}".
  // "tier:*" в ячейке запрещён (ячейка уже адресована уровнем).
  tierStrong?: string | null;
  tierMedium?: string | null;
  tierWeak?: string | null;
  // Ячейки усилия по уровням (та же шкала ModelCellRules.EffortScale, что у персоны и
  // специальности): этап закрепляет усилие выбранного тира независимо от ячейки модели.
  // Пустая ячейка = «не задано» — усилие берётся у исполнителя как раньше.
  // Значения даёт EffortPicker (шкала не настраивается), валидирует сервер (WorkflowRules).
  effortStrong?: string | null;
  effortMedium?: string | null;
  effortWeak?: string | null;
  // Уровень этапа: null — не задан (дальше персона → специальность → слоты).
  defaultTier?: ModelTierValue | null;
  // Только СУЖЕНИЕ прав поверх персоны (И5), никогда не расширение.
  disallowedTools?: string[] | null;
  // Подмножество ключей MCP, уже выданных персоне; null — без сужения.
  mcpAllow?: string[] | null;
  // Порог молчания [5..240] минут; null — дефолт конфига (Tasks:ExecutorStaleMinutes).
  // Обойти таймаут нельзя: clampStall клампит, а не пропускает (И3).
  stallMinutes?: number | null;
  // null — политика не задана (дефолт берёт исполнение).
  stallPolicy?: string | null;
}

// Шаблон процесса фичи. Ключ — (scope, projectId, id); version — +1 при каждом сохранении,
// старые версии НЕ хранятся (разрез §4). Он не становится вторым рантаймом (разрез §0.2).
export interface WorkflowTemplate {
  id: string;
  name: string;
  // Описание читает рекомендатель маршрута (разрез §5).
  description?: string | null;
  version: number;
  // Встроенный пресет ("full-cycle" | "fast-track"): удалить нельзя, сбросить к коду можно
  // (сброс — только admin, ручка {id}/reset).
  builtInKey?: string | null;
  // У проектного шаблона: от какого глобального форкнут.
  basedOn?: WorkflowTemplateRef | null;
  // Порядок списка = порядок маршрута.
  stages: WorkflowStage[];
}

// Этап подтверждённого маршрута (разрез 2 §1.2, серверный RouteStage): замораживается при
// подтверждении и дальше не зависит от шаблона. after — уже после обхода снятых этапов
// (серверный WorkflowGraph.Resolve). Членство и порядок маршрута — это stages.map(s => s.id).
export interface RouteStage {
  id: string;
  role: string;
  lane?: string | null;
  after: string[];
  // Заморозка атрибутов этапа (разрез d605d245 §1.7): WorkflowGraph.Resolve копирует их
  // рядом с Id/Role/Lane/Title в момент подтверждения. null — записи до v2 (их дефолты
  // разворачивает серверный StageGates.For); фронт их только читает.
  presence?: string | null;
  show?: boolean | null;
  approval?: boolean | null;
  executor?: string | null;
  // Флаг требований фичи (шаг 2A): заморожен WorkflowGraph.Resolve в момент подтверждения
  // рядом с Show/Approval — правка шаблона после подтверждения маршрут не меняет. null —
  // записи до шага 2A: читаются как «по ситуации» без миграции. Фронт его только читает.
  requireRequirements?: boolean | null;
}

// Предложение маршрута на эпике (серверный WorkflowProposal, разрез §1): пишет только
// рекомендатель (B4a/B4b). Скип-лист — только этапы Presence=optional; skipped — id этапов
// (разрез 2 §1.2; у линейных шаблонов значения те же, что были ролями: там id = роль).
export interface WorkflowProposal {
  templateId: string;
  scope: WorkflowTemplateScope;
  skipped: string[];
  rationale?: string | null;
  proposedAt?: string | null;
  model?: string | null;
  // Состояние предложения: 'none' — модель не предложила маршрут (templateId тогда нет,
  // api.recommendWorkflow такой ответ отдаёт как null). Нет поля — предложение.
  state?: 'proposed' | 'none';
  reason?: string | null;
  needsHuman?: boolean;
  doubtReason?: string | null;
  // Причины рекомендателя по каждому optional-этапу (S-RC, разрез d605d245 §1.3):
  // id этапа → короткий текст (≤120). Нет поля или null — причин нет, экран строк не рисует.
  stageReasons?: Record<string, string> | null;
}

// Тело POST /api/tasks/{id}/workflow/confirm (B4b): человек может прислать шаблон и пропуски,
// отличные от предложения. Пишет маршрут только эта ручка (И7). skipped — id этапов
// (разрез 2 §1.2), как в WorkflowProposal.
export interface ConfirmWorkflowBody {
  templateId: string;
  scope: WorkflowTemplateScope;
  skipped: string[];
  // Гейты человека (F-A2, ADR-045 §2): оверрайды Show/Approval этапов interview/plan/design —
  // { [stageId]: { show?, approval? } }, только отличия от шаблона. Без изменений человека
  // поле в тело НЕ кладётся вовсе — тело байт в байт прежнее. Путь «Обновить маршрут до vN»
  // гейты не шлёт никогда.
  gates?: Record<string, { show?: boolean; approval?: boolean }> | null;
}

// Мета строки списка (B08, WorkflowTemplateListItem на бэке): считает сервер, фронт не пересчитывает.
export interface WorkflowTemplateBasedOn {
  templateId: string;
  // Имя глобального оригинала (нет оригинала — его id).
  name: string;
  version: number;
}

// Строка списка GET /api/workflow-templates (WorkflowTemplateEntry на бэке): шаблон с областью
// и метой B08. Поля меты необязательны: старый сервер их не отдаёт.
export interface WorkflowTemplateEntry {
  scope: 'global' | 'project';
  projectId: string | null;
  template: WorkflowTemplate;
  stageCount?: number;
  parallelColumns?: number;
  usageCount?: number;
  basedOn?: WorkflowTemplateBasedOn | null;
  // Текущая версия глобального оригинала (для «глобальный уже vN»); нет оригинала — null.
  basedOnLatestVersion?: number | null;
  // Встроенный: в скольких позициях отличается от кодового пресета (0 — как исходный); иначе null.
  diffFromPreset?: number | null;
}

// Мета строки списка для редактора: счётчики B08 — для мета-строки элемента
// (itemMetaLine), basedOn/…/diffFromPreset — для тулбара.
export type WorkflowEntryMeta = Pick<WorkflowTemplateEntry,
  'stageCount' | 'parallelColumns' | 'usageCount' | 'basedOn' | 'basedOnLatestVersion' | 'diffFromPreset'>;

// ─── Мандат агентской смены маршрута (M2/M3, разрез 6fa30f10 §1–§2) ───
// Зеркалят серверные FeatureWorkflowMandate/FeatureWorkflowChangeRequest/FeatureWorkflowChange
// (backend/ClaudeHomeServer.Core/Models/WorkflowTemplate.cs:266–336); поля — camelCase, как их
// отдаёт сервер. Состояния (state) — строки, не union (тот же приём, что role/presence):
// незнакомая строка при чтении не ломает показ.

// Мандат: максимум один активный на эпик, одноразовый. Действует, только пока отпечаток
// текущего маршрута равен baseFingerprint (смена маршрута гасит его автоматически) и не
// истёк expiresAt (expired — производный, в state не входит).
export interface WorkflowMandate {
  id: string;
  issuedAt: string;
  issuedByUserId: string;
  // Абсолютное время истечения (1..168 ч от выдачи, по умолчанию 24 ч).
  expiresAt: string;
  baseFingerprint: string;
  // Целевой шаблон и его область; null — тот же шаблон, что в маршруте, разрешены только пропуски.
  targetTemplateId?: string | null;
  targetScope?: string | null;
  // Что агент МОЖЕТ снять: подмножество optional-этапов цели.
  allowedSkips: string[];
  requestId?: string | null;
  requestFingerprint?: string | null;
  // Текст человека (≤200) — зачем выдан.
  reason?: string | null;
  // 'active' | 'used' | 'revoked' (FeatureWorkflowMandateStates).
  state: string;
  usedAt?: string | null;
  usedChangeId?: string | null;
}

// Заявка агентской смены маршрута: максимум одна pending на эпик. reason — НЕдоверенный
// текст агента (≤500): показывается простым текстом, серверным диффом не заменяется.
export interface WorkflowChangeRequest {
  id: string;
  requestedAt: string;
  bySessionId?: string | null;
  actorUserId?: string | null;
  personaId?: string | null;
  templateId: string;
  scope: string;
  skipped: string[];
  reason: string;
  // Отпечатки маршрута на момент подачи (CAS при одобрении) и ЦЕЛЕВОГО маршрута заявки.
  baseFingerprint: string;
  fingerprint: string;
  // 'pending' | 'approved' | 'rejected' | 'superseded' (FeatureWorkflowChangeRequestStates).
  state: string;
}

// Снимок маршрута в записях журнала: подмножество FeatureWorkflow, нужное фронту
// (описание «что изменилось» и откат). Полный серверный объект шире.
export interface RouteSnapshot {
  templateId: string;
  scope?: string;
  stages?: RouteStage[];
  skipped?: string[];
  confirmedVersion?: number;
}

// Запись журнала смены маршрута: последние 10. previous — маршрут, что действовал ДО записи.
export interface WorkflowChange {
  id: string;
  at: string;
  // WorkflowConfirmationSources: 'human' — подтверждение/откат/одобрение человека;
  // 'agent' — применение мандата агентом.
  source: string;
  actorUserId?: string | null;
  sessionId?: string | null;
  personaId?: string | null;
  mandateId?: string | null;
  requestId?: string | null;
  reason?: string | null;
  previous: RouteSnapshot;
  // 'change' | 'rollback' (FeatureWorkflowChangeKinds).
  kind: string;
}

// Тело POST /api/tasks/{id}/workflow/mandate (M3, TaskWorkflowController.MandateRequest):
// templateId — целевой шаблон (null/пусто — тот же, что в маршруте); skipped — этапы, которые
// человек РАЗРЕШАЕТ снять агенту; expiresInHours 1..168 (по умолчанию 24); reason ≤200.
export interface MandateIssueBody {
  templateId?: string | null;
  skipped?: string[] | null;
  expiresInHours?: number | null;
  reason?: string | null;
}

// Ответ GET /api/tasks/{id}/workflow (TaskWorkflowController.WorkflowState, M3): состояние
// эпика на момент вызова. history — НОВЫЕ ПЕРВЫМИ (порядок сервера, ≤10); в агрегате эпика
// (workflowHistory) порядок обратный — старшие в начале.
export interface WorkflowRouteState {
  proposal?: WorkflowProposal | null;
  confirmed?: ConfirmedRoute | null;
  templateUpdate?: unknown;
  updateAvailable?: boolean;
  mandate?: WorkflowMandate | null;
  // Только актуальная pending-заявка (решённые/вытесненные сервер не отдаёт).
  pendingRequest?: WorkflowChangeRequest | null;
  history?: WorkflowChange[] | null;
  lastChange?: WorkflowChange | null;
}
