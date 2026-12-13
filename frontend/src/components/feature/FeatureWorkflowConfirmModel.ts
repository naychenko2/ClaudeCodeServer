// Модель блока подтверждения маршрута фичи (feature-workflows, C2; разрез docs/research/
// ai-fabrika-workflow-cut-2026-11.md §4–§5): чистые функции по шаблону, предложению и
// подтверждённому маршруту — ни DOM, ни запросов. Истина остаётся сервером (confirmWorkflow
// проверяет тело): здесь — форма запроса, начальное выбранное и строка «шаблон изменился».
//
// Этапы опознаются ПО ID, не по роли: в шаблоне бывает два этапа одной роли (например
// 'qa-plan' и 'qa' — повтор разрешён для design/plan/step/review/qa, SingleRoles на бэке).
// Нормализация id ??= role — из normalizeStages (G6a), своей здесь нет: любое сравнение
// составов и skipped строятся на id.

import { normalizeStages } from '../../features/workflowTemplates/workflowGraphModel';
import { GATES_ROLES, isNonSkippable } from '../../features/workflowTemplates/workflowTemplateModel';
import type {
  ConfirmWorkflowBody, ConfirmationSource, RouteStage, WorkflowChange, WorkflowChangeRequest,
  WorkflowMandate, WorkflowProposal, WorkflowStage,
  WorkflowTemplate, WorkflowTemplateEntry, WorkflowTemplateScope,
} from '../../features/workflowTemplates/types';

// Подтверждённый маршрут эпика — зеркало серверного FeatureWorkflow (TaskItem.Workflow),
// только поля блока. C3b несёт epic.workflow как есть; лишних полей (confirmedAt/confirmedByUser)
// здесь нет — они блоку не нужны.
export interface ConfirmedRoute {
  templateId: string;
  scope: WorkflowTemplateScope;
  // Этапы маршрута после Resolve (сняттых и 'off' в них уже нет); порядок — топологический.
  stages: RouteStage[];
  // Id этапов, снятых при подтверждении (среди них — только optional).
  skipped: string[];
  // Версия шаблона на момент подтверждения: с неё сравнивается «шаблон изменился».
  confirmedVersion: number;
  // «Оставить vN» (B03): версия шаблона, обновление до которой человек отклонил; предупреждение
  // «шаблон изменился» не возвращается, пока версия шаблона не вырастет выше.
  dismissedUpdateVersion?: number | null;
  // Подтверждение сделано моделью (бэк: `FeatureWorkflow.AutoConfirmed`): B3 остаётся для
  // старых записей и читателей — из него выводится источник, когда source нет (фолбэк ниже).
  autoConfirmed?: boolean;
  // Источник выбора (бэк: FeatureWorkflow.ConfirmationSource, B3): 'human' | 'model' | 'default' | 'agent'.
  // Нет поля — запись до B3: источник выводится из autoConfirmed (тот же фолбэк, что комментирует
  // бэк); сохранённые новые данные флагом авто-выбора не скрываются — читаются всегда.
  // Имя поля зависит от ручки (D1, QA 43fa6c1c): агрегат GET /api/tasks/features/{id} несёт
  // epic.workflow как есть — там источник в `confirmationSource` (FeatureWorkflow.ConfirmationSource);
  // `source` даёт только GET /api/tasks/{id}/workflow (ConfirmedDto.Source). Читает оба
  // confirmationSourceOf. Без confirmationSource-ветки агентская смена по мандату роняла строку
  // подтверждённого маршрута в «подтверждено человеком»: у agent-записи бэка AutoConfirmed=false
  // (TaskManager.cs:1484), и фолбэк по autoConfirmed спасал только model/default.
  source?: string | null;
  confirmationSource?: string | null;
  // Из предложения, которое сервер не стирает при подтверждении (TaskWorkflowController.ConfirmedDto):
  // обоснование относится к шаблону ПРЕДЛОЖЕНИЯ (proposedTemplateId), не обязательно подтверждённого.
  rationale?: string | null;
  proposedAt?: string | null;
  proposedTemplateId?: string | null;
  needsHuman?: boolean | null;
  doubtReason?: string | null;
  // Причины рекомендателя по optional-этапам (S-RC, разрез d605d245 §1.3): сервер несёт их
  // из предложения (TaskWorkflowController.ConfirmedDto), экран показывает и после
  // подтверждения. Нет поля или null — причин нет, строк нет.
  stageReasons?: Record<string, string> | null;
}

// Съёмный ли этап: presence='optional' и роль съёмная. Несъёмные (step/merge/final) — без
// переключателя в UI и никогда в skipped, даже на битых данных (валидатор таких шаблонов
// не пропускает, но модель не полагается на это).
export function isRemovableStage(stage: WorkflowStage): boolean {
  return (stage?.presence ?? '').trim() === 'optional' && !isNonSkippable((stage?.role ?? '').trim());
}

// Id этапов, которые человек может снять в этом шаблоне (порядок — как в маршруте).
export function removableIds(template: WorkflowTemplate): string[] {
  return normalizeStages(template?.stages ?? []).filter(isRemovableStage).map(s => s.id ?? '');
}

// Источник подтверждения (B3): новая ручка-форма важнее; записи до B3 (без полей источника)
// выводятся из autoConfirmed — тот же фолбэк, что комментирует бэк (WorkflowConfirmationSources).
// Две формы бэка (D1, QA 43fa6c1c): `source` — ConfirmedDto GET /api/tasks/{id}/workflow,
// `confirmationSource` — FeatureWorkflow.ConfirmationSource в агрегате epic.workflow; читаются
// обе, source приоритетнее (он из отдельной ручки маршрута). Незнакомая строка (младший/
// старший сервер) трактуется как отсутствие поля — фолбэк, а не отказ.
// agent (M2, агентская смена по мандату) — известный источник: он не автоподбор, но и не
// «человек»: свой текст в CONFIRMED_BY_LABEL.
export function confirmationSourceOf(route: ConfirmedRoute): ConfirmationSource {
  for (const raw of [route.source, route.confirmationSource]) {
    const s = (raw ?? '').trim();
    if (s === 'human' || s === 'model' || s === 'default' || s === 'agent') return s;
  }
  return route.autoConfirmed === true ? 'model' : 'human';
}

// Авто-выбор ли это (бейдж «авто»): model или default. Ручное подтверждение — никогда.
// agent (M2) автоподбором НЕ считается: смену по мандату подтвердил человек, выдавший мандат.
export function isAutoSelection(route: ConfirmedRoute): boolean {
  const s = confirmationSourceOf(route);
  return s === 'model' || s === 'default';
}

// Начальное выбранное при показе шаблона: снятие подтверждённого маршрута, а если его нет —
// снятие предложения модели; только те id, которые действительно съёмны в ПОКАЗАННОМ шаблоне.
// Порядок силы — как в routeBlockState: подтверждённый старше диагностического предложения
// (F1): «Сменить» подтверждённого маршрута начинается с его снятий, а не с чужого подбора.
// Предложение к другому шаблону — пустое снятие: чужие id вслепую не снимаем.
export function initialRemovedIds(
  template: WorkflowTemplate,
  proposal: WorkflowProposal | null,
  confirmed?: ConfirmedRoute | null,
): string[] {
  const allowed = new Set(removableIds(template));
  return (confirmed?.skipped ?? proposal?.skipped ?? []).filter(id => allowed.has(id));
}

// Тело POST /api/tasks/{id}/workflow/confirm (B4b): skipped — только id снятых optional-этапов.
// Несъёмные и чужие id не попадают ни при каком входе вызывающего (тот же отсев, что на бэке:
// «id несъёмного или неизвестного этапа игнорируется»).
// gates (F-A2, ADR-045 §2): оверрайды Show/Approval — только отличия от шаблона (считает
// gatesDiff). Вызова нет (или пустой результат) — поле в тело НЕ кладётся вовсе: тело байт
// в байт прежнее, старый сервер его просто игнорирует.
export function confirmBodyOf(
  template: WorkflowTemplate,
  scope: WorkflowTemplateScope,
  removedIds: readonly string[],
  gates?: Record<string, { show?: boolean; approval?: boolean }> | null,
): ConfirmWorkflowBody {
  // Порядок skipped — как в маршруте (removableIds), а не как их принёс вызывающий:
  // тело запроса не зависит от порядка кликов в UI.
  const removed = new Set(removedIds);
  const body: ConfirmWorkflowBody = {
    templateId: template.id, scope, skipped: removableIds(template).filter(id => removed.has(id)),
  };
  if (gates && Object.keys(gates).length > 0) body.gates = gates;
  return body;
}

// ─── «Результаты этапов» (Show/Approval) в диалоге подтверждения (F-A2, ADR-045 §2,
// макет route-confirm-reasons.html) ───

// Выбор человека по одному этапу: действительные значения ОБЕИХ полей (в блок попадают
// только этапы, у которых шаблон задал оба — null означает «не задано», и такой этап
// в блок не идёт: оверрайда не над чем).
export interface StageGateChoice { show: boolean; approval: boolean }

// Этапы блока «Результаты этапов»: роли interview/plan/design (GATES_ROLES — тот же
// белый список, что у полей show/approval в шаблоне), не снятые человеком, и у которых
// в шаблоне заданы ОБА поля show и approval. Этап с null-полями (старый сервер, v1-
// шаблон) в блок не попадает; нет ни одного такого этапа — блока нет.
export function gateStagesOf(template: WorkflowTemplate, removedIds: readonly string[]): WorkflowStage[] {
  const removed = new Set(removedIds);
  return normalizeStages(template?.stages ?? []).filter(s =>
    GATES_ROLES.includes((s.role ?? '').trim())
    && !removed.has(s.id ?? '')
    && s.show != null && s.approval != null);
}

// Клик тумблера с замком (то же правило, что у StageGatesFields в редакторе —
// WorkflowStageFields.tsx:332–345, но файл редактора не импортируется):
// approval=true запирает show=true; show=false при approval=true невозможен.
// choice — карта действительных значений гейтов (шаблон, наложенный выбором человека);
// возвращается новая карта. stageId — этап, который правят.
export function toggleGate(
  choice: Record<string, StageGateChoice> | null | undefined,
  stageId: string,
  field: 'show' | 'approval',
  value: boolean,
): Record<string, StageGateChoice> {
  const cur = choice?.[stageId] ?? { show: false, approval: false };
  const next: StageGateChoice = field === 'approval'
    // Замок: согласование требует показа — включение approval включает show.
    ? (value ? { show: true, approval: true } : { show: cur.show, approval: false })
    // Замок: при включённом согласовании show выключить нельзя.
    : (!value && cur.approval ? cur : { show: value, approval: cur.approval });
  return { ...(choice ?? {}), [stageId]: next };
}

// Отличия выбора человека от шаблона — только для этапов блока (gateStagesOf: роли,
// не снятые, оба поля заданы). Пустой результат → undefined: тело confirm идёт без
// поля gates (байт в байт прежнее).
export function gatesDiff(
  template: WorkflowTemplate,
  removedIds: readonly string[],
  choice: Record<string, StageGateChoice> | null | undefined,
): Record<string, { show?: boolean; approval?: boolean }> | undefined {
  if (!choice) return undefined;
  const diff: Record<string, { show?: boolean; approval?: boolean }> = {};
  for (const s of gateStagesOf(template, removedIds)) {
    const id = s.id ?? '';
    const c = choice[id];
    if (!c) continue;
    const d: { show?: boolean; approval?: boolean } = {};
    if (c.show !== (s.show === true)) d.show = c.show;
    if (c.approval !== (s.approval === true)) d.approval = c.approval;
    if (d.show !== undefined || d.approval !== undefined) diff[id] = d;
  }
  return Object.keys(diff).length > 0 ? diff : undefined;
}

// Что ТЕКУЩИЙ шаблон дал бы маршруту при ТОМ ЖЕ снятии, что подтвердил человек: без 'off'
// и без optional-этапов из подтверждённого skipped. Именно состав маршрута (какие этапы в
// него войдут), а не список шаблона: правка промпта/модели/названия состава не меняет.
// Этапы presence='off' с обеих сверки вне: они не были в маршруте и не записаны в skipped —
// считать их было бы ложная «перемена» при живом шаблоне с выключенным этапом.
function activeIdsOfTemplate(template: WorkflowTemplate, skipped: string[]): Set<string> {
  const skippedSet = new Set(skipped ?? []);
  return new Set(
    normalizeStages(template?.stages ?? [])
      .filter(s => (s.presence ?? '').trim() !== 'off' && !((s.presence ?? '').trim() === 'optional' && skippedSet.has(s.id ?? '')))
      .map(s => s.id ?? ''),
  );
}

// Состав маршрута изменился — только когда наборы id различаются (§4: состав фиксируется
// подтверждением человека, правка шаблона сам его не меняет). С левой стороны — id
// подтверждённого маршрута (его stages — уже после Resolve), с правой — что дал бы текущий
// шаблон при том же снятии. Та же версия с теми же id — не перемена.
export function templateChanged(route: ConfirmedRoute, template: WorkflowTemplate): boolean {
  const confirmed = new Set((route.stages ?? []).map(s => s.id));
  const current = activeIdsOfTemplate(template, route.skipped);
  if (confirmed.size !== current.size) return true;
  for (const id of confirmed) if (!current.has(id)) return true;
  return false;
}

// Подавление B03 «шаблон изменился» (разрез d605d245 §1.7, доработка P2-1 пункт 2): между
// подтверждённым маршрутом и текущей версией шаблона добавлен ТОЛЬКО interview-этап — состав
// остальных этапов не менялся, предупреждение на живых фичах с v1 не показывается. Условие —
// зеркало серверного WorkflowTemplateMeta.OnlyInterviewAdded: все id маршрута присутствуют в
// текущем составе шаблона, а добавившиеся id — этапы роли interview. Любое другое расхождение
// (пропал, переименован, добавлен не-interview) — false: B03 работает как прежде, реальные
// изменения не скрываются.
export function onlyInterviewAdded(route: ConfirmedRoute, template: WorkflowTemplate): boolean {
  const confirmedIds = new Set((route.stages ?? []).map(s => s.id));
  const current = activeIdsOfTemplate(template, route.skipped);
  for (const id of confirmedIds) if (!current.has(id)) return false;
  const added = [...current].filter(id => !confirmedIds.has(id));
  if (added.length === 0) return false;
  const roleById = new Map(
    normalizeStages(template?.stages ?? []).map(s => [(s.id ?? '').trim(), (s.role ?? '').trim()] as const),
  );
  return added.every(id => roleById.get(id) === 'interview');
}

// Строка «обновить маршрут» (§4): подтверждённая версия старше текущей И состав правда
// другой. Иначе null — блок не намекает на перемену без причины. Добавление только
// interview-этапа (B03) строку не даёт — см. onlyInterviewAdded.
export function templateUpdateText(route: ConfirmedRoute | null, template: WorkflowTemplate | null): string | null {
  if (!route || !template) return null;
  if (!(route.confirmedVersion < template.version)) return null;
  if ((route.dismissedUpdateVersion ?? 0) >= template.version) return null;
  if (!templateChanged(route, template)) return null;
  if (onlyInterviewAdded(route, template)) return null;
  return `Шаблон изменился: v${route.confirmedVersion} → v${template.version}, обновить маршрут?`;
}

// Этапы, которых не было в подтверждённом маршруте, а текущий шаблон при том же снятии их
// включил бы (порядок — как в шаблоне). Состав прежнего снятия берётся из route.skipped,
// а не из предложения модели.
export function newStageIds(route: ConfirmedRoute, template: WorkflowTemplate): string[] {
  const confirmed = new Set((route.stages ?? []).map(s => s.id));
  const current = activeIdsOfTemplate(template, route.skipped);
  return normalizeStages(template?.stages ?? []).map(s => s.id ?? '').filter(id => current.has(id) && !confirmed.has(id));
}

// Пояснение карточки «шаблон изменился»: какие этапы v2 стали обязательными (presence 'on'),
// какие добавлены «по решению». Названия — title этапа, иначе подпись роли, иначе id.
export function updateExplainText(
  route: ConfirmedRoute,
  template: WorkflowTemplate,
  roleLabel: (role: string) => string,
): string {
  const ids = new Set(newStageIds(route, template));
  const stages = normalizeStages(template?.stages ?? []).filter(s => ids.has(s.id ?? ''));
  const name = (s: WorkflowStage) => `«${(s.title ?? '').trim() || roleLabel(s.role) || s.id}»`;
  const required = stages.filter(s => (s.presence ?? '').trim() !== 'optional');
  const optional = stages.filter(s => (s.presence ?? '').trim() === 'optional');
  const v = `v${template.version}`;
  const parts: string[] = [];
  if (required.length === 1) parts.push(`В ${v} ${name(required[0])} стала обязательной.`);
  else if (required.length > 1) parts.push(`В ${v} обязательными стали ${required.map(name).join(', ')}.`);
  if (optional.length > 0) parts.push(`В ${v} добавлено по решению: ${optional.map(name).join(', ')}.`);
  if (parts.length === 0) parts.push(`В ${v} состав этапов изменился.`);
  parts.push('Настройки этапов действуют со следующего шага без подтверждения.');
  return parts.join(' ');
}

// Какой шаблон показать первым: шаблон подтверждённого маршрута, затем предложение модели
// (F1: подтверждённый старше диагностического предложения — «Сменить» открывается на своём
// маршруте, а не на чужом подборе; предложения мог не быть вовсе). Искать — по id+scope:
// один id может жить в обеих областях. Ничего не предложено и не подтверждено — null:
// шаблон выбирает человек.
export function pickInitialTemplate(
  entries: WorkflowTemplateEntry[],
  proposal: WorkflowProposal | null,
  confirmed: ConfirmedRoute | null,
): WorkflowTemplateEntry | null {
  const wanted = [
    confirmed ? { id: confirmed.templateId, scope: confirmed.scope } : null,
    proposal ? { id: proposal.templateId, scope: proposal.scope } : null,
  ].filter((w): w is { id: string; scope: WorkflowTemplateScope } => w !== null);
  for (const w of wanted) {
    const hit = entries.find(e => e.template?.id === w.id && e.scope === w.scope);
    if (hit) return hit;
  }
  return null;
}

// Ответ ручки подбора (B3, TaskWorkflowController.WorkflowState): состояние эпика на момент
// вызова — предложение ИЛИ записанный маршрут (авто-выбор model/default). Форма границы api.ts;
// вызывающий применяет её целиком, а не только предложение.
export interface RecommendAnswer {
  proposal: WorkflowProposal | null;
  confirmed: ConfirmedRoute | null;
}

// Ссылка запроса: фича + поколение. Поколение живёт вместе с запросом: любое действие,
// меняющее маршрут (ручное подтверждение, новый «Подобрать», смена фичи), его поднимает.
// Поздний ответ запроса старого поколения — устаревший, независимо от того, что в нём.
export interface RequestRef { featureId: string; generation: number }

export function sameRequest(requested: RequestRef, current: RequestRef): boolean {
  return requested.featureId === current.featureId && requested.generation === current.generation;
}

// Гонка «Подобрать маршрут» (B3): ответ применяется только если это та же фича И то же
// поколение запроса. Ручной confirm после начала подбора поднимает поколение — поздний ответ
// (в т.ч. авто-выбор default/model) не перетирает решение человека. Устаревший ответ — null.
export function applyRecommend(
  requested: RequestRef,
  current: RequestRef,
  answer: RecommendAnswer | null,
): RecommendAnswer | null {
  return sameRequest(requested, current) ? answer : null;
}

// Тот же приём для ответа подтверждения (Ф-2.15): он относится к фиче и действию, для которых
// его просили. Поздний ответ другой фичи или устаревшего поколения — null.
export function applyConfirmed(
  requested: RequestRef,
  current: RequestRef,
  answer: ConfirmedRoute | null,
): ConfirmedRoute | null {
  return sameRequest(requested, current) ? answer : null;
}

// Что блок считает подтверждённым маршрутом (Ф-2.15): ответ своего подтверждения — он и есть
// записанный сервером маршрут (ConfirmedDto на бэке), и показывать его надо сразу, а не после
// штатного task_changed. Ответа нет (отказ, старый сервер без тела, чужая фича) — прежний
// слепок состояния эпика.
export function shownConfirmed(state: ConfirmedRoute | null, applied: ConfirmedRoute | null): ConfirmedRoute | null {
  return applied ?? state;
}

// Состояние блока маршрута на экране фичи (M4): 'none' — режим маршрута, но предложения
// нет (модель не ответила / ответ не разобран); 'proposal' — предложение есть;
// 'confirmed' — маршрут подтверждён; null — не режим маршрута (легаси-эпик): блока нет.
// Порядок решения — по силе факта: подтверждённый важнее предложения, предложение важнее
// пустоты; routeRequired включает блок только когда ни того, ни другого нет.
export type RouteBlockState = 'none' | 'proposal' | 'confirmed';

export function routeBlockState(
  routeRequired: boolean | null | undefined,
  proposal: WorkflowProposal | null | undefined,
  confirmed: ConfirmedRoute | null | undefined,
): RouteBlockState | null {
  if (confirmed) return 'confirmed';
  // {state:'none'} — «модель не предложила»: предложением не считается, блок в режиме маршрута.
  if (proposal && proposal.state !== 'none') return 'proposal';
  if (proposal && proposal.state === 'none') return 'none';
  if (routeRequired === true) return 'none';
  return null;
}

// Вид маршрута фичи для страницы (F08): состояние блока маршрута либо 'legacy' — режима
// маршрута нет вовсе (эпик создан до шаблонов).
export type RunRouteKind = RouteBlockState | 'legacy';

export function runRouteKind(epic: {
  routeRequired?: boolean | null;
  workflowProposal?: WorkflowProposal | null;
  workflow?: ConfirmedRoute | null;
} | null | undefined): RunRouteKind {
  return routeBlockState(epic?.routeRequired, epic?.workflowProposal, epic?.workflow) ?? 'legacy';
}

// Сводка подтверждённого маршрута (R25): «Имя vN · снято: … / все этапы». Этапы маршрута
// в строку не перечисляются — они только в графе. Имя снятого этапа — title этапа шаблона
// с этим id (после нормализации id = роль), иначе сам id: замороженного RouteStage.Title
// здесь нет — строка строится по шаблону, он под рукой.
// Имя маршрута для короткой строки шапки (Ш4а, аудит 2.3 п.5): «Имя vN» — без снятых этапов
// и без «подтвердил человек». Имени в каталоге нет (шаблон удалён) — id, как в сводке.
export function routeNameText(route: ConfirmedRoute, template: WorkflowTemplate | null): string {
  return `${template?.name || route.templateId} v${route.confirmedVersion}`;
}

export function confirmedSummaryText(route: ConfirmedRoute, template: WorkflowTemplate | null): string {
  const head = routeNameText(route, template);
  const skipped = route.skipped ?? [];
  if (skipped.length === 0) return `${head} · все этапы`;
  const titles = new Map(
    normalizeStages(template?.stages ?? [])
      .map(s => [(s.id ?? '').trim(), (s.title ?? '').trim()] as const)
      .filter(([id, title]) => id && title),
  );
  return `${head} · снято: ${skipped.map(id => titles.get(id) ?? id).join(', ')}`;
}

// Кто подтвердил (R25/R26, с B3 — три источника): модель пригодным предложением, кодовый
// «Полный цикл» по умолчанию, человек. Старые записи (без source) — тот же текст model/human,
// что и раньше: фолбэк confirmationSourceOf.
const CONFIRMED_BY_LABEL: Record<ConfirmationSource, string> = {
  model: 'выбрано моделью',
  default: 'по умолчанию',
  human: 'подтверждено человеком',
  agent: 'изменил агент',
};
export function confirmedByText(route: ConfirmedRoute): string {
  return CONFIRMED_BY_LABEL[confirmationSourceOf(route)];
}

// Обоснование подтверждённого маршрута (B3): model и human — rationale предложения (сервер его
// не стирает; он относится к шаблону предложения). default — пустое: rationale сомнительного
// ответа к кодовому «Полному циклу» не относится, его показывает defaultExplainText.
export function confirmedRationaleOf(route: ConfirmedRoute, proposal: WorkflowProposal | null): string {
  if (confirmationSourceOf(route) === 'default') return '';
  return (route.rationale ?? proposal?.rationale ?? '').trim();
}

// Детерминированное объяснение default-выбора (B3): оно не зависит от ответа модели — тот и есть
// причина выбора. Рационал предложения в нём не участвует.
export function defaultExplainText(): string {
  return 'Модель не дала пригодного предложения — по умолчанию выбран кодовый «Полный цикл»: все его этапы, без снятий.';
}

// ─── Причины по optional-этапам (S-RC, разрез d605d245 §1.3) ───

export interface StageReasonLine {
  stageId: string;
  // Отображаемое имя этапа: Title, если задан; иначе подпись роли (roleLabel), иначе id.
  name: string;
  // Причина модели — текст из stageReasons (после trim). Строка есть только когда причина есть.
  modelReason: string;
  // Модель сняла этот этап в предложении/подтверждении.
  modelSkipped: boolean;
  // Явный выбор человека, противоположный модели: 'removed' — человек снял этап, 'kept' —
  // вернул; null — выбор человека совпадает с моделью или его нет. Оверрайд человека
  // приоритетнее причины модели: строка показывает и решение, и причину модели.
  human: 'removed' | 'kept' | null;
}

// Строки причин по съёмным (optional) этапам шаблона: только те, по которым модель
// прислала причину (нет причины — строки нет, даже если человек этап трогал). Порядок —
// как в маршруте. modelSkippedIds — skipped предложения (в состоянии предложения) или
// подтверждённого маршрута (в состоянии подтверждено): из него видно, что предлагала модель.
export function stageReasonLines(
  template: WorkflowTemplate | null | undefined,
  stageReasons: Record<string, string> | null | undefined,
  removedIds: readonly string[],
  modelSkippedIds: readonly string[] | null | undefined,
  roleLabel: (role: string) => string,
): StageReasonLine[] {
  const reasons = stageReasons ?? {};
  const removed = new Set(removedIds);
  const modelSkipped = new Set(modelSkippedIds ?? []);
  const lines: StageReasonLine[] = [];
  for (const s of normalizeStages(template?.stages ?? [])) {
    if (!isRemovableStage(s)) continue;
    const id = s.id ?? '';
    const modelReason = (reasons[id] ?? '').trim();
    if (!modelReason) continue;
    const humanRemoved = removed.has(id);
    lines.push({
      stageId: id,
      name: (s.title ?? '').trim() || roleLabel(s.role) || id,
      modelReason,
      modelSkipped: modelSkipped.has(id),
      human: humanRemoved !== modelSkipped.has(id)
        ? (humanRemoved ? 'removed' as const : 'kept' as const)
        : null,
    });
  }
  return lines;
}

// Постоянная строка о подтверждённом маршруте (M4): сводка и кто подтвердил одной строкой.
export function confirmedLineText(route: ConfirmedRoute, template: WorkflowTemplate | null): string {
  return `${confirmedSummaryText(route, template)} · ${confirmedByText(route)}`;
}

// Причины сомнения модели (серверный WorkflowDoubtReasons): человеческая подпись к тегу
// «ждёт вас»; незнакомое значение показывается как есть, пустое — без пояснения.
const DOUBT_LABEL: Record<string, string> = {
  'no-fit': 'ни один шаблон не подходит под описание',
  'ambiguous': 'несколько шаблонов подходят одинаково',
  'custom-route': 'нужен маршрут сложнее, чем снятие этапов',
  'low-confidence': 'выбор неочевиден',
};
export function doubtReasonText(reason: string | null | undefined): string | null {
  const r = (reason ?? '').trim();
  return r ? DOUBT_LABEL[r] ?? r : null;
}

// ─── Мандат агентской смены маршрута (M6, разрез 6fa30f10 §2) ───

// Метка строки «Маршрут» (макет route-change-mandate): ожидающая заявка ВАЖНЕЕ метки
// «изменил агент» (макет: «Ожидающая заявка важнее»). null — метку не показывать
// (ручная смена или журнал пуст).
export function routeAgentBadgeText(
  pendingRequest: WorkflowChangeRequest | null | undefined,
  lastChange: WorkflowChange | null | undefined,
): string | null {
  if ((pendingRequest?.state ?? '').trim() === 'pending') return 'заявка агента';
  if ((lastChange?.source ?? '').trim() === 'agent') return 'изменил агент';
  return null;
}

// Последняя смена в журнале ЭПИКАГРЕГАТА: workflowHistory хранит старшие записи в начале
// (порядок стора), последняя — в конце. Журнал GET-а приходит новыми первыми — там
// последняя это history[0], отдельной функции не нужно.
export function lastChangeFromStore(history: WorkflowChange[] | null | undefined): WorkflowChange | null {
  return history && history.length > 0 ? history[history.length - 1] : null;
}

// Мандат действует прямо сейчас: state='active' и срок ещё не истёк (expired — производный:
// now > expiresAt, в state не входит; сервер его тоже не гасит по времени — фронт не показываем
// истёкший как активный). now — аргумент, не Date.now(): функция чистая, тесты детерминированы.
export function mandateActive(
  mandate: WorkflowMandate | null | undefined,
  now: Date,
): boolean {
  if (!mandate || (mandate.state ?? '').trim() !== 'active') return false;
  const until = new Date(mandate.expiresAt);
  if (Number.isNaN(until.getTime())) return false;
  return until.getTime() > now.getTime();
}

// Подпись автора обоснования: «Flash · 12.11 18:02 · обоснование модели». Нет даты или
// модели — без них; даты нет в данных — не выдумываем.
export function rationaleByText(model: string | null | undefined, proposedAt: string | null | undefined, suffix: string): string {
  const parts: string[] = [];
  if ((model ?? '').trim()) parts.push(model!.trim());
  const d = proposedAt ? new Date(proposedAt) : null;
  if (d && !Number.isNaN(d.getTime())) {
    const pad = (n: number) => String(n).padStart(2, '0');
    parts.push(`${pad(d.getDate())}.${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}`);
  }
  if (suffix) parts.push(suffix);
  return parts.join(' · ');
}
