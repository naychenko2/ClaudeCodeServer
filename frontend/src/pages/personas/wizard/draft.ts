// Черновик мастера персоны: всё, что человек ввёл по шагам, живёт здесь и переживает
// смену вкладки студии. Модуль ЧИСТЫЙ: сериализация, разбор, валидация и ключ хранилища —
// без React и без сетевых вызовов.
//
// Почему sessionStorage, а не состояние компонента: студия — вкладки, и переход на
// соседнюю размонтирует мастер. sessionStorage живёт столько же, сколько вкладка
// браузера, и переживает такое размонтирование, но не утекает в следующую сессию.
// В node (тесты, SSR) хранилище подменяется памятью — тот же интерфейс.
//
// `dirty` — не производная от сравнения с сервером, а честный флаг «в полях есть
// несохранённое»: его ставит любая правка полей и снимает успешное сохранение шага.
// Поэтому подтверждение выхода не срабатывает на черновик, только что поднятый из
// хранилища, и срабатывает, если человек успел что-то поменять до переключения вкладки.

import type { Persona, PersonaAccess, PersonaContract, PersonaGender, PersonaScope } from '../../../types';

/** Версия схемы черновика. Несовпадение — черновик не поднимаем (лучше пустой, чем кривой). */
export const WIZARD_DRAFT_VERSION = 1;

/** Ключи инструментов, которые персона может использовать (как в PersonaForm). */
export const ALL_TOOL_KEYS = ['tasks', 'notes', 'web'];

/** Цвет инициалов по умолчанию — ключ палитры AGENT_COLORS. */
export const DEFAULT_COLOR = 'orange';

/** Способ начать создание: пустые поля, готовый шаблон или описание для ИИ. */
export type WizardMethod = 'blank' | 'template' | 'ai';

/** Все редактируемые поля мастера — одним объектом, чтобы правка и сохранение были атомарны. */
export interface WizardDraftFields {
  name: string;
  role: string;
  description: string;
  character: string;
  tone: string;
  /** Правила «всегда», по строке на правило (как в форме). */
  mustDo: string;
  /** Правила «никогда», по строке на правило. */
  mustNot: string;
  outputFormat: string;
  speechExamples: string[];
  instructions: string;
  modelTier: '' | 'strong' | 'medium' | 'weak';
  effort: string;
  lightContext: boolean;
  tierStrong: string;
  tierMedium: string;
  tierWeak: string;
  effortStrong: string;
  effortMedium: string;
  effortWeak: string;
  specialty: string;
  greeting: string;
  gender: PersonaGender;
  tools: string[];
  access: PersonaAccess;
  /** Права правил человек вручную: при специальности это выключает наследование прав. */
  rightsTouched: boolean;
  /** Свой список запрещённых инструментов — текстом через запятую. */
  disallowedText: string;
  memoryEnabled: boolean;
  color: string;
  avatarPrompt: string;
}

/** Полная запись черновика: шаг, способ старта, зона, созданная запись и поля. */
export interface WizardDraftRecord {
  v: number;
  /** Момент последнего сохранения — для диагностики, на логику не влияет. */
  savedAt: string;
  /** Текущий шаг мастера, 1..9. */
  step: number;
  method: WizardMethod;
  aiPrompt: string;
  templateKey: string | null;
  scope: PersonaScope;
  projectId: string;
  sphereId: string;
  /** id персоны, созданной по ходу мастера или редактируемой. */
  personaId: string | null;
  /** Персона создана в этом проходе мастера — при выходе её черновик удаляем. */
  createdHere: boolean;
  /** Есть несохранённые правки полей. */
  dirty: boolean;
  fields: WizardDraftFields;
}

/** Минимальный интерфейс хранилища — sessionStorage, память или фейк в тестах. */
export interface WizardDraftStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const METHODS: readonly WizardMethod[] = ['blank', 'template', 'ai'];
const SCOPES: readonly PersonaScope[] = ['global', 'project', 'sphere'];

/** Пустые поля нового черновика. */
export function emptyFields(): WizardDraftFields {
  return {
    name: '',
    role: '',
    description: '',
    character: '',
    tone: '',
    mustDo: '',
    mustNot: '',
    outputFormat: '',
    speechExamples: [],
    instructions: '',
    modelTier: '',
    effort: '',
    lightContext: false,
    tierStrong: '',
    tierMedium: '',
    tierWeak: '',
    effortStrong: '',
    effortMedium: '',
    effortWeak: '',
    specialty: 'none',
    greeting: '',
    gender: 'unspecified',
    tools: [...ALL_TOOL_KEYS],
    access: 'full',
    rightsTouched: false,
    disallowedText: '',
    memoryEnabled: true,
    color: DEFAULT_COLOR,
    avatarPrompt: '',
  };
}

function contractOf(p: Persona): PersonaContract {
  return p.contract ?? {
    character: p.systemPrompt ?? '',
    tone: '',
    mustDo: [],
    mustNot: [],
    outputFormat: '',
    speechExamples: [],
    instructions: '',
  };
}

/** Поля мастера из существующей персоны — режим редактирования и восстановление записи. */
export function hydrateFields(p: Persona): WizardDraftFields {
  const c = contractOf(p);
  return {
    ...emptyFields(),
    name: p.name ?? '',
    role: p.role ?? '',
    description: p.description ?? '',
    character: c.character ?? '',
    tone: c.tone ?? '',
    mustDo: (c.mustDo ?? []).join('\n'),
    mustNot: (c.mustNot ?? []).join('\n'),
    outputFormat: c.outputFormat ?? '',
    speechExamples: [...(c.speechExamples ?? [])],
    instructions: c.instructions ?? '',
    modelTier: p.modelTier === 'strong' || p.modelTier === 'medium' || p.modelTier === 'weak' ? p.modelTier : '',
    effort: p.effort ?? '',
    lightContext: p.lightContext === true,
    tierStrong: p.tierStrong ?? '',
    tierMedium: p.tierMedium ?? '',
    tierWeak: p.tierWeak ?? '',
    effortStrong: p.effortStrong ?? '',
    effortMedium: p.effortMedium ?? '',
    effortWeak: p.effortWeak ?? '',
    specialty: p.specialty ?? 'none',
    greeting: p.greeting ?? '',
    gender: p.gender ?? 'unspecified',
    tools: p.tools ?? [...ALL_TOOL_KEYS],
    access: p.access ?? 'full',
    // Свои права у персоны со специальностью — не превращаем их обратно в наследование
    rightsTouched: !!p.specialty && p.specialty !== 'none' && p.inheritsAccess === false,
    disallowedText: (p.disallowedTools ?? []).join(', '),
    memoryEnabled: p.memoryEnabled ?? true,
    color: p.avatar?.color ?? DEFAULT_COLOR,
    avatarPrompt: '',
  };
}

/** Новый черновик для точки входа: редактирование — из персоны, создание — пустой. */
export function createDraft(entry: {
  scope: PersonaScope;
  projectId?: string;
  sphereId?: string;
  persona?: Persona | null;
}): WizardDraftRecord {
  const persona = entry.persona ?? null;
  return {
    v: WIZARD_DRAFT_VERSION,
    savedAt: new Date().toISOString(),
    step: 1,
    method: 'blank',
    aiPrompt: '',
    templateKey: null,
    scope: persona?.scope ?? entry.scope,
    projectId: persona?.projectId ?? entry.projectId ?? '',
    sphereId: persona?.sphereId ?? entry.sphereId ?? '',
    personaId: persona?.id ?? null,
    createdHere: false,
    dirty: false,
    fields: persona ? hydrateFields(persona) : emptyFields(),
  };
}

/**
 * Ключ черновика стабилен на весь проход мастера: id созданной по ходу персоны в него
 * не входит, иначе после создания записи переключение вкладки «теряло» бы черновик.
 */
export function draftKey(entry: {
  scope: PersonaScope;
  projectId?: string;
  sphereId?: string;
  personaId?: string | null;
}): string {
  const part = (v?: string | null) => (v && v.trim() ? v.trim() : '-');
  return [
    'cc_persona_wizard',
    `v${WIZARD_DRAFT_VERSION}`,
    entry.scope,
    part(entry.projectId),
    part(entry.sphereId),
    part(entry.personaId),
  ].join(':');
}

function asString(v: unknown, fallback: string): string {
  return typeof v === 'string' ? v : fallback;
}

function asBool(v: unknown, fallback: boolean): boolean {
  return typeof v === 'boolean' ? v : fallback;
}

function asStringArray(v: unknown, fallback: string[]): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : fallback;
}

/**
 * Разбор полей из JSON: недостающие ключи берутся из пустых полей, чужие типы — отбрасываются.
 * Так черновик старой версии не роняет мастер, а новая схема получает разумные значения.
 */
export function normalizeFields(raw: unknown): WizardDraftFields {
  const base = emptyFields();
  if (!raw || typeof raw !== 'object') return base;
  const r = raw as Record<string, unknown>;
  const tier = r.modelTier === 'strong' || r.modelTier === 'medium' || r.modelTier === 'weak' ? r.modelTier : '';
  const access: PersonaAccess = r.access === 'readOnly' || r.access === 'custom' ? r.access : 'full';
  const gender: PersonaGender = r.gender === 'female' || r.gender === 'male' ? r.gender : 'unspecified';
  return {
    name: asString(r.name, base.name),
    role: asString(r.role, base.role),
    description: asString(r.description, base.description),
    character: asString(r.character, base.character),
    tone: asString(r.tone, base.tone),
    mustDo: asString(r.mustDo, base.mustDo),
    mustNot: asString(r.mustNot, base.mustNot),
    outputFormat: asString(r.outputFormat, base.outputFormat),
    speechExamples: asStringArray(r.speechExamples, base.speechExamples),
    instructions: asString(r.instructions, base.instructions),
    modelTier: tier,
    effort: asString(r.effort, base.effort),
    lightContext: asBool(r.lightContext, base.lightContext),
    tierStrong: asString(r.tierStrong, base.tierStrong),
    tierMedium: asString(r.tierMedium, base.tierMedium),
    tierWeak: asString(r.tierWeak, base.tierWeak),
    effortStrong: asString(r.effortStrong, base.effortStrong),
    effortMedium: asString(r.effortMedium, base.effortMedium),
    effortWeak: asString(r.effortWeak, base.effortWeak),
    specialty: asString(r.specialty, base.specialty),
    greeting: asString(r.greeting, base.greeting),
    gender,
    tools: asStringArray(r.tools, base.tools),
    access,
    rightsTouched: asBool(r.rightsTouched, base.rightsTouched),
    disallowedText: asString(r.disallowedText, base.disallowedText),
    memoryEnabled: asBool(r.memoryEnabled, base.memoryEnabled),
    color: asString(r.color, base.color),
    avatarPrompt: asString(r.avatarPrompt, base.avatarPrompt),
  };
}

/** Разбор записи черновика. Повреждённый JSON или чужая версия — null, а не исключение. */
export function parseDraft(raw: string | null): WizardDraftRecord | null {
  if (!raw) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object') return null;
  const r = data as Record<string, unknown>;
  if (r.v !== WIZARD_DRAFT_VERSION) return null;
  const step = typeof r.step === 'number' && Number.isInteger(r.step) ? r.step : 0;
  if (step < 1 || step > 9) return null;
  const method = METHODS.includes(r.method as WizardMethod) ? r.method as WizardMethod : null;
  if (!method) return null;
  const scope = SCOPES.includes(r.scope as PersonaScope) ? r.scope as PersonaScope : null;
  if (!scope) return null;
  return {
    v: WIZARD_DRAFT_VERSION,
    savedAt: asString(r.savedAt, ''),
    step,
    method,
    aiPrompt: asString(r.aiPrompt, ''),
    templateKey: typeof r.templateKey === 'string' ? r.templateKey : null,
    scope,
    projectId: asString(r.projectId, ''),
    sphereId: asString(r.sphereId, ''),
    personaId: typeof r.personaId === 'string' && r.personaId ? r.personaId : null,
    createdHere: asBool(r.createdHere, false),
    dirty: asBool(r.dirty, false),
    fields: normalizeFields(r.fields),
  };
}

const memory = new Map<string, string>();

/** Хранилище по умолчанию: sessionStorage браузера, в node — память процесса. */
export function resolveDraftStorage(): WizardDraftStorage {
  const s = (globalThis as { sessionStorage?: WizardDraftStorage }).sessionStorage;
  if (s && typeof s.getItem === 'function' && typeof s.setItem === 'function' && typeof s.removeItem === 'function') {
    return s;
  }
  return {
    getItem: key => memory.get(key) ?? null,
    setItem: (key, value) => { memory.set(key, value); },
    removeItem: key => { memory.delete(key); },
  };
}

/** Сбросить память-фолбэк (тесты между кейсами). */
export function resetMemoryDraftStorage(): void {
  memory.clear();
}

export function loadDraft(storage: WizardDraftStorage, key: string): WizardDraftRecord | null {
  try {
    return parseDraft(storage.getItem(key));
  } catch {
    return null;
  }
}

/** Сохранить черновик. Сбой хранилища (приватный режим, квота) не роняет мастер. */
export function saveDraft(storage: WizardDraftStorage, key: string, draft: WizardDraftRecord): boolean {
  try {
    storage.setItem(key, JSON.stringify({ ...draft, savedAt: new Date().toISOString() }));
    return true;
  } catch {
    return false;
  }
}

export function clearDraft(storage: WizardDraftStorage, key: string): void {
  try {
    storage.removeItem(key);
  } catch {
    // хранилище недоступно — и ладно, черновику там и места нет
  }
}
