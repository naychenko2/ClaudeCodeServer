// Чистая модель редактора шаблонов процесса (feature-workflows, C1a): ни DOM, ни запросов.
// Зеркало серверных WorkflowRules (backend/ClaudeHomeServer.Tasks/WorkflowRules.cs): те же
// белые списки, тот же кламп, те же тексты подсказок. Истина при этом остаётся серверным
// валидатором: stageErrors только показывает картину ДО отправки (редактор правит за один
// проход, а не по одной ошибке на сохранение), сервер проверяет сам и при несогласии
// отвечает 400 со своим списком.
// Порядок stages = порядок маршрута (по позиции) — модель порядок не меняет.

import type { WorkflowStage, WorkflowStagePresence, WorkflowStageRole, WorkflowTemplate } from './types';

// Роли этапов: ключи TaskRoles без feature/rework/consult (разрез §0.3) — шаблон не вводит
// новых видов работ; rework берёт этап step, эпик и consult вне маршрута. interview
// (разрез d605d245 §1.1) — осознанное расширение §0.3: этап «Бриф интервью», задачу
// создаёт только сервер; в маршруте не больше одного (SINGLE_ROLES).
export const STAGE_ROLES: readonly WorkflowStageRole[] =
  ['cut', 'design', 'plan', 'step', 'review', 'qa', 'final', 'merge', 'interview'];

// Несъёмные роли (разрез §1): step — сама работа, merge — закрытие фичи, final — единственная
// проверка решения целиком, а его скрытый пропуск — уже названный риск эпика.
// final несъёмный ВРЕМЕННО — открытый вопрос 1 Андрею; его ответ правит эту строку,
// а не логику ниже (на бэке — та же строка в WorkflowRules.NonSkippable).
export const NON_SKIPPABLE: readonly WorkflowStageRole[] = ['step', 'merge', 'final'];

// Роли, которых в маршруте не больше одного (разрез 2 §1.6, на бэке — WorkflowRules.SingleRoles):
// cut, final и merge — по одному на фичу; interview тоже (разрез d605d245 §1.1: интервью
// у фичи одно). Повторяться могут design, plan, step, review и qa — у каждого свой id
// (дублем на бэке считается id, не роль).
export const SINGLE_ROLES: readonly WorkflowStageRole[] = ['cut', 'final', 'merge', 'interview'];

// Роли, которым допустимы атрибуты интерактивных этапов Show/Approval/Executor
// (разрез d605d245 §2.1, на бэке — WorkflowRules.GatesRoles): у прочих ролей любое из
// трёх — ошибка валидации.
export const GATES_ROLES: readonly string[] = ['interview', 'plan', 'design'];

// Роли, которым допустим флаг требований фичи RequireRequirements (шаг 2A фичи «требования
// фичи и сходимость», на бэке — WorkflowRules.RequirementsRoles): interview и cut — два этапа,
// где список R1…Rn рождается (интервью предлагает, нарезка уточняет). Флаг не привязан к
// включению этапа (Presence) и не подменяет Show/Approval — это отдельный флаг состава
// результата; у прочих ролей любое значение (и true, и false) — ошибка валидации.
export const REQUIREMENTS_ROLES: readonly string[] = ['interview', 'cut'];

// Белый список исполнителей плана (на бэке — WorkflowStageExecutors.All).
export const STAGE_EXECUTORS: readonly string[] = ['staff', 'task'];

// Присутствие этапа (разрез §1 «Пропуск») и политика простоя (серверные WorkflowStagePresence.All /
// WorkflowStallPolicies.All).
export const STAGE_PRESENCES: readonly WorkflowStagePresence[] = ['on', 'optional', 'off'];
export const STALL_POLICIES: readonly string[] = ['nudge-alert', 'alert', 'stop-alert'];

// Лимит текста промпта этапа (серверный WorkflowRules.PromptLimit).
export const PROMPT_LIMIT = 4000;

// Лимит текста «Оркестратору после доклада» (серверный WorkflowRules.OnReportPromptLimit,
// фича 446f75cc): жёсткий, проверяется в stageErrors. Длина считается после обрезки краёв —
// так же, как при сохранении (WorkflowTemplateStore.Normalize) и в счётчике поля.
export const ON_REPORT_PROMPT_LIMIT = 600;

// Рекомендуемая длина подсказки (300–500 знаков). Выше 500 — предупреждение, а не ошибка:
// сохранение и предпросмотр разрешены (ниже 300 — тоже без предупреждений).
export const ON_REPORT_PROMPT_RECOMMENDED = 500;

// ─── Исходы доклада (фича 446f75cc, контракт v1 §2): ключи вариантов реакции ───
// Полный набор ключей (семь) — для разбора «неизвестный ключ» в stageErrors.
export const REPORT_OUTCOME_KEYS_ALL: readonly string[] =
  ['done', 'rework_done', 'search', 'accepted', 'accepted_with_remarks', 'returned', 'no_verdict'];

// Ключи вердикта: review не-поиск, qa (включая qa-plan) и final. Порядок — как в таблице
// контракта (значим только для показа списка; сравнение словаря — по ключам).
const VERDICT_OUTCOME_KEYS: readonly string[] =
  ['accepted', 'accepted_with_remarks', 'returned', 'no_verdict'];

// Названия вариантов в интерфейсе (таблица §2, колонка «Названия в интерфейсе»).
export const REPORT_OUTCOME_NAMES: Readonly<Record<string, string>> = {
  done: 'Сдан шаг',
  rework_done: 'Сдана доработка',
  search: 'Поиск завершён',
  accepted: 'Принято',
  accepted_with_remarks: 'Принято с замечаниями',
  returned: 'Возвращено',
  no_verdict: 'Закрыто без решения',
};

export function reportOutcomeName(key: string): string {
  return REPORT_OUTCOME_NAMES[key] ?? key;
}

// Ключи вариантов реакции для этапа (таблица контракта §2): step (все линии) → done и
// rework_done; review-поиск (NoVerdict=true) → только search; review с вердиктом, qa
// (включая qa-plan) и final → четыре ключа вердикта; у cut, design, plan, interview
// и merge ключей нет (любой ключ → 400). Режим поиска — только у review: NoVerdict
// на прочих ролях ошибка разметки (то же правило валидирует сервер, WorkflowRules).
export function reportOutcomeKeys(role: string, noVerdict?: boolean | null): readonly string[] {
  const r = (role ?? '').trim();
  if (r === 'step') return ['done', 'rework_done'];
  if (r === 'review') return noVerdict === true ? ['search'] : VERDICT_OUTCOME_KEYS;
  if (r === 'qa' || r === 'final') return VERDICT_OUTCOME_KEYS;
  return [];
}

// Лимит имени этапа (G7, решение контракта a5d0c76e; серверный WorkflowRules.TitleLimit).
export const TITLE_LIMIT = 40;

// Адресная метка этапа (Р-Ф-2.39, правило единое с бэком): Title этапа, если задан; иначе роль;
// если роль встречается в маршруте больше одного раза и Title нет — роль + id этапа.
// name — то, что стоит в кавычках, suffix — «(id)» после них; key — name + suffix без кавычек
// (ключ привязки ошибки к строке и ключ SaveFailure.stageErrors).
export function stageLabelParts(stages: WorkflowStage[], index: number): { name: string; suffix: string; key: string } {
  const st = stages[index];
  const title = (st?.title ?? '').trim();
  const role = (st?.role ?? '').trim();
  if (title) return { name: title, suffix: '', key: title };
  const repeated = stages.filter(s => s && (s.role ?? '').trim() === role).length > 1;
  if (!repeated) return { name: role, suffix: '', key: role };
  const id = (st?.id ?? '').trim() || role;
  return { name: role, suffix: ` (${id})`, key: `${role} (${id})` };
}

// Закрывающая кавычка " » " внутри имени удваивается («a»b» → «a»»b»): так метку можно
// разобрать однозначно (в имени «»» встречается только парами). Тот же приём — на бэке (StageLabel).
const escapeName = (name: string): string => name.replace(/»/g, '»»');

export function stageLabel(stages: WorkflowStage[], index: number): string {
  const { name, suffix } = stageLabelParts(stages, index);
  return `этап «${escapeName(name)}»${suffix}`;
}

const STAGE_LABEL_RE = /^этап «((?:[^»]|»»)+)»( \([^()]+\))?:\s*(.*)$/;

// Разбор строки ошибки с адресной меткой: label — метка как её строит stageLabel (точное
// сравнение при привязке к строке), key — имя + «(id)» без кавычек (ключ SaveFailure.stageErrors),
// message — текст после двоеточия. Не метка — null.
export function parseStageLabel(line: string): { label: string; key: string; message: string } | null {
  const m = STAGE_LABEL_RE.exec(line);
  if (!m) return null;
  const suffix = m[2] ?? '';
  return { label: `этап «${m[1]}»${suffix}`, key: m[1].replace(/»»/g, '»') + suffix, message: m[3] };
}

export function isNonSkippable(role: string): boolean {
  return (NON_SKIPPABLE as readonly string[]).includes(role);
}

// Ключ группы имён — тот же, что ValidateTitleGroups на бэке (WorkflowRules.cs:199): роль + линия;
// линия есть только у step, поэтому группы прочих ролей — по одной роли. Роль вне белого списка
// группы не даёт (на бэке та же отсечка).
function titleGroupKey(stage: WorkflowStage): string {
  return `${(stage?.role ?? '').trim()} ${(stage?.lane ?? '').trim()}`;
}

// Нужен ли этому этапу Title (G7): он делит пару (Role, Lane) с другим этапом — без имени
// граф показал бы две неотличимые «Проверки» (qa-plan и qa). Это ПОДСКАЗКА для поля редактора
// до отправки; истина — за серверным валидатором (его тексты приходят с 400 с той же адресной
// меткой этапа: Title → роль → «роль (id)» при повторе роли, см. stageLabelParts).
export function titleRequired(stages: WorkflowStage[], index: number): boolean {
  const cur = stages[index];
  if (!cur || !(STAGE_ROLES as readonly string[]).includes((cur.role ?? '').trim())) return false;
  const key = titleGroupKey(cur);
  return stages.some((s, i) => i !== index && s
    && (STAGE_ROLES as readonly string[]).includes((s.role ?? '').trim())
    && titleGroupKey(s) === key);
}

// Присутствие этапа: возвращает КОПИЮ шаблона с новым presence этапа роли (несущность —
// состояние редактора в React). Несъёмную роль снять нельзя: 'off'/'optional' для неё —
// шаблон возвращается без изменений (тот же запрет, что у серверного валидатора).
// Роли нет в шаблоне — без изменений: ставить некуда.
export function setPresence(
  tpl: WorkflowTemplate,
  role: string,
  presence: WorkflowStagePresence,
): WorkflowTemplate {
  const idx = tpl.stages.findIndex(s => s.role === role);
  if (idx < 0) return tpl;
  if (isNonSkippable(role) && presence !== 'on') return tpl;
  const stages = [...tpl.stages];
  stages[idx] = { ...stages[idx], presence };
  return { ...tpl, stages };
}

// Порог молчания этапа (И3 «таймаут обойти нельзя»): null — дефолт конфига; число обязано
// лежать в [5..240] минут. Молча клампить нельзя — человек не увидит, что сохранилось другое
// число, поэтому вне диапазона (и нечисло) — ошибка в stageErrors, а «Сохранить» заблокирован.
export const STALL_MIN = 5;
export const STALL_MAX = 240;
export const STALL_RANGE_ERROR = 'От 5 до 240 минут';

export function stallInRange(n: number | null | undefined): boolean {
  if (n === null || n === undefined) return true;
  return typeof n === 'number' && Number.isFinite(n) && n >= STALL_MIN && n <= STALL_MAX;
}

// Ячейка матрицы — та же проверка, что серверной ModelCellRules.ValidateModelCell:
// пустая валидна; "tier:*" запрещён (ячейка уже адресована уровнем). Без trim: сервер
// тоже триммит не ячейку, а только пустоту — " tier:strong " для него валидная строка-id.
function modelCellError(cell: string | null | undefined, label: string): string | null {
  if (cell === null || cell === undefined || cell.trim() === '') return null;
  if (['tier:strong', 'tier:medium', 'tier:weak'].includes(cell.toLowerCase())) {
    return `${label}: в ячейке уровня не может быть tier:* — уровень уже выбран строкой`;
  }
  return null;
}

// Подсказки по шаблону до отправки — зеркало WorkflowRules.Validate, включая контракт
// «собрать ВСЕ ошибки, не первую» и поведение против пустых записей (null-этап — ошибка
// в списке, а не исключение). Метки те же: роль, если она известна, иначе порядковый номер.
export function stageErrors(tpl: WorkflowTemplate | null | undefined): string[] {
  const errors: string[] = [];
  if (!tpl) {
    errors.push('шаблон не задан.');
    return errors;
  }
  const stages = tpl.stages;
  if (!Array.isArray(stages)) {
    errors.push('шаблон: список этапов не задан.');
    return errors;
  }

  // Только одиночные роли (SINGLE_ROLES): повтор не-одиночной здесь молчит, как на бэке
  // (singleRoleSeen в WorkflowRules.Validate держит лишь их).
  const seenSingleRoles = new Set<string>();

  stages.forEach((stage, i) => {
    // Метка: роль, если она известна; иначе порядковый номер — «неизвестную роль»
    // именем этапа не назвать.
    const labelUnknown = `этап #${i + 1}`;
    if (!stage) {
      errors.push(`${labelUnknown}: пустая запись`);
      return;
    }

    const role = (stage.role ?? '').trim();
    // Presence и StallPolicy триммятся так же, как роль (R-B1a, п.3): строка из UI
    // с крающими пробелами — та же запись, а не «неизвестное значение».
    const presence = (stage.presence ?? '').trim();
    const stallPolicy = (stage.stallPolicy ?? '').trim();
    const known = (STAGE_ROLES as readonly string[]).includes(role);
    const label = known ? stageLabel(stages, i) : labelUnknown;

    if (!known) {
      errors.push(`${label}: неизвестная роль этапа «${role}». Допустимы: ${STAGE_ROLES.join(', ')}.`);
    } else if ((SINGLE_ROLES as readonly string[]).includes(role)) {
      // Та же граница, что у серверного `SingleRoles.Contains(role) && !singleRoleSeen.Add(role)`
      // (WorkflowRules.cs): проверка и запись — вместе. Повтор design/plan/step/review/qa
      // легален (у этапа свой id) — редактор не подсвечивает валидный шаблон красным.
      if (seenSingleRoles.has(role)) {
        errors.push(`${label}: роль «${role}» одиночная — в маршруте она встречается дважды.`);
      } else {
        seenSingleRoles.add(role);
      }
    }

    if (!(STAGE_PRESENCES as readonly string[]).includes(presence)) {
      errors.push(`${label}: неизвестное Presence «${presence}». Допустимы: ${STAGE_PRESENCES.join(', ')}.`);
    } else if (isNonSkippable(role) && (presence === 'off' || presence === 'optional')) {
      // Несъёмную роль нельзя ни снять, ни сделать опциональной: пропуск должен быть
      // виден, а не исчезать тихо (риск эпика «скрытый пропуск финала»).
      errors.push(`${label}: роль несъёмная, Presence «${presence}» запрещён.`);
    }

    // Атрибуты интерактивных этапов (разрез d605d245 §2.1): Show/Approval/Executor
    // допустимы только у interview|plan|design; Approval=true требует Show=true;
    // неизвестное значение Executor — ошибка с адресной меткой этапа (те же тексты,
    // что у серверного WorkflowRules.Validate).
    if (!GATES_ROLES.includes(role)
      && (stage.show !== null && stage.show !== undefined
        || stage.approval !== null && stage.approval !== undefined
        || stage.executor !== null && stage.executor !== undefined)) {
      errors.push(`${label}: Show/Approval/Executor задаются только у этапов interview|plan|design.`);
    }
    if (stage.approval === true && stage.show === false) {
      errors.push(`${label}: Approval=true требует Show=true («Показать» включено автоматически).`);
    }
    const executor = (stage.executor ?? '').trim();
    if (executor !== '' && !STAGE_EXECUTORS.includes(executor)) {
      errors.push(`${label}: неизвестный Executor «${executor}». Допустимы: ${STAGE_EXECUTORS.join(', ')}.`);
    }

    // Флаг требований фичи (шаг 2A): только interview|cut; у прочих ролей любое значение
    // (и true, и false) — ошибка. Текст тот же, что у серверного WorkflowRules.Validate
    // (имя из UI + назначение: «Требования» — запросить список R1…Rn в результате).
    if (stage.requireRequirements !== null && stage.requireRequirements !== undefined
      && !REQUIREMENTS_ROLES.includes(role)) {
      errors.push(`${label}: флаг «Требования» (RequireRequirements — запросить список R1…Rn в результате этапа) задаётся только у этапов interview|cut.`);
    }

    // Кого звать — одно: специальность ИЛИ конкретная персона (разрез §1).
    // specialty='none' — «не задана», не выбор, с personaId не конфликтует.
    if (stage.specialty && stage.specialty !== 'none' && (stage.personaId ?? '').trim() !== '') {
      errors.push(`${label}: Specialty и PersonaId взаимоисключающи: укажите что-то одно.`);
    }

    if ((stage.prompt ?? '').length > PROMPT_LIMIT) {
      errors.push(`${label}: текст промпта этапа длиннее ${PROMPT_LIMIT} символов`);
    }

    // Подсказка оркестратору после доклада (фича 446f75cc): длина считается после обрезки
    // краёв — тот же Normalize, что у сервера, и тот же счётчик у поля. Выше 500 (но не выше
    // 600) — предупреждение UI, сюда не попадает: сохранение при этом разрешено.
    if ((stage.onReportPrompt ?? '').trim().length > ON_REPORT_PROMPT_LIMIT) {
      errors.push(`${label}: текст подсказки оркестратору длиннее ${ON_REPORT_PROMPT_LIMIT} символов`);
    }

    // Режим поиска (NoVerdict): допустим только у review — текст тот же, что у серверного
    // валидатора (WorkflowRules: «NoVerdict задаётся только у этапа review»); ошибка
    // разметки молча не отбрасывается.
    if (stage.noVerdict === true && role !== 'review') {
      errors.push(`${label}: NoVerdict задаётся только у этапа review.`);
    }

    // Варианты реакции по исходам (контракт v1 §2, §4): неизвестный ключ; ключ не допустим
    // для роли или режима (в том числе любой ключ у cut, design, plan, interview, merge);
    // длина после trim больше 600 — ошибки с названием варианта, как и остальные отказы
    // с адресной меткой этапа. Истина при этом — серверный валидатор (тот же список).
    const outcomes = stage.onReportPromptsByOutcome;
    if (outcomes && typeof outcomes === 'object') {
      const allowed = reportOutcomeKeys(role, stage.noVerdict);
      for (const [key, value] of Object.entries(outcomes)) {
        const name = reportOutcomeName(key);
        if (!REPORT_OUTCOME_KEYS_ALL.includes(key)) {
          errors.push(`${label}: неизвестный исход «${key}» в вариантах по исходам.`);
        } else if (!allowed.includes(key)) {
          errors.push(`${label}: исход «${name}» не настраивается для этапа роли «${role}».`);
        }
        if (typeof value === 'string' && value.trim().length > ON_REPORT_PROMPT_LIMIT) {
          errors.push(`${label}: исход «${name}» — текст подсказки длиннее ${ON_REPORT_PROMPT_LIMIT} символов`);
        }
      }
    }

    // Имя этапа (G7): длина — по каждому этапу, как на бэке (WorkflowRules.cs:153, трим перед
    // сравнением). Требование группы (обязательность и различность) по одному этапу ответить
    // нельзя — его скажет сервер (ValidateTitleGroups), редактор покажет отказ у поля.
    if ((stage.title ?? '').trim().length > TITLE_LIMIT) {
      errors.push(`${label}: имя этапа длиннее ${TITLE_LIMIT} символов`);
    }

    for (const cell of [stage.tierStrong, stage.tierMedium, stage.tierWeak]) {
      const cellError = modelCellError(cell, label);
      if (cellError) errors.push(cellError);
    }

    if (!stallInRange(stage.stallMinutes)) {
      errors.push(`${label}: ${STALL_RANGE_ERROR}`);
    }

    if (stallPolicy !== '' && !(STALL_POLICIES as readonly string[]).includes(stallPolicy)) {
      errors.push(`${label}: неизвестная политика простоя «${stallPolicy}». Допустимы: ${STALL_POLICIES.join(', ')}.`);
    }
  });

  return errors;
}
