// Доступные модели для выбора в чате. Актуальный список приходит с бэка
// (/api/models — сервер спрашивает claude CLI и кэширует), до загрузки или при
// ошибке — статический fallback. Паттерн стора — как у featureFlags.ts.
// Пустое value → флаг --model не передаётся (дефолтная модель CLI).

import { useEffect, useSyncExternalStore } from 'react';
import { api } from './api';
import { getMeSnapshot } from './defaultPersona';
import { getProjectCapabilities } from './projectCapabilities';
import { PROJECT_CATALOG_LOADING, providerKeyOf, type ModelCatalog } from './modelCatalog';
import type { Project } from '../types';

export interface ModelOption {
  value: string;
  label: string;
  description?: string;
  provider?: string;       // "claude" | ключ CLI-провайдера (deepseek/glm/…); отсутствует у fallback = claude
  contextWindow?: number;  // точное окно с бэка (модели CLI-провайдеров); иначе regex-фолбэк
  curated?: boolean;       // false — модель из опроса API провайдера (без карточки/описания)
  resolvedVersion?: string; // Claude: какая версия сейчас стоит за семейством («Opus 5.5»)
  supportsImages?: boolean; // зрение модели поверх провайдера; нет — как у провайдера
  // Короткое собственное имя модели из каталога бэка («Opus», «MiniMax M4») — точка правды
  // для строки пикера (Андрей, 08.12.2026). Пусто (старые конфиги, модели из опроса API) —
  // modelRowLabel берёт прежнюю эвристику.
  name?: string;
  // Ценовой класс модели (free|cheap|expensive) — берётся из capabilities её провайдера
  // при загрузке каталога (правило класса живёт в бэке, SpendCostTiers). Строка модели в
  // пикере называет цену по этому полю; null — класс не посчитан, слова о цене нет.
  costTier?: string | null;
}

// Возможности провайдера (блок providers из /api/models) — UI скрывает недоступное
export interface ProviderCapabilities {
  provider: string;
  displayName: string;
  supportsPlanMode: boolean;
  supportsCompact: boolean;
  supportsMcp: boolean;
  supportsEffort: boolean;
  supportsPermissionModes: boolean;
  supportsImages: boolean;
  supportsAgents: boolean;
  hasBalance?: boolean; // провайдер отдаёт баланс аккаунта (/api/providers/{key}/balance)
  // Настроен ли (ключ задан ≠ пустой). /api/models отдаёт ВСЕ провайдеры, включая
  // ненастроенные, — флаг нужен плитке «Подключённые модели» диалога поставщиков.
  configured?: boolean;
  // Предустановленная тройка моделей для слотов сильная/средняя/слабая (если провайдер
  // охвачен алиасами/картой моделей); null — нет готовой тройки, чипс не рисуем.
  tierStrong?: string | null;
  tierMedium?: string | null;
  tierWeak?: string | null;
  // Ценовой класс провайдера (free|cheap|expensive) — приходит с бэка
  costTier?: string | null;
  // Признак локальности провайдера (свой движок на машине) — с бэка (/api/models,
  // LlmCapabilities.IsLocal). Машин-специфичные локальные ключи фронту неизвестны,
  // поэтому признак локальности берём с бэка, а не угадываем по ключу.
  isLocal?: boolean;
  // Провайдер может провести ход (available=false — ход упадёт: у CLI-провайдера нет
  // ключа/включённости, у claude нет подписки). Р29 отдаёт его в /api/models; поле
  // отсутствует (старый бэк, fallback-каталог) — считаем провайдера доступным.
  available?: boolean;
  // Аккаунты провайдера (несколько подписок одного провайдера) — только когда их больше
  // одного. Ключ аккаунта «opencode-go#2», у основного — ключ провайдера. У каждого свои
  // лимиты: «Расход» рисует по карточке на аккаунт (/api/providers/{ключ аккаунта}/usage).
  accounts?: { key: string; label: string }[] | null;
}

// У Claude доступно всё — это и дефолт до загрузки списка с бэка
const CLAUDE_CAPS: ProviderCapabilities = {
  provider: 'claude',
  displayName: 'Claude',
  supportsPlanMode: true,
  supportsCompact: true,
  supportsMcp: true,
  supportsEffort: true,
  supportsPermissionModes: true,
  supportsImages: true,
  supportsAgents: true,
};

// Семейства моделей Claude — единственный список в продукте. Модели Claude храним и
// показываем только семейством: версию выбирает CLI, окно 1M ставит сервер при запуске.
export const CLAUDE_FAMILIES = ['opus', 'fable', 'sonnet', 'haiku'] as const;
export type ClaudeFamily = typeof CLAUDE_FAMILIES[number];

const FAMILY_LABELS: Record<ClaudeFamily, string> = {
  opus: 'Opus', fable: 'Fable', sonnet: 'Sonnet', haiku: 'Haiku',
};

// id модели Claude → семейство: «claude-opus-4-8», «opus[1m]», «claude-fable-5-1[1m]»,
// «claude-haiku-4-5-20251001» → opus/fable/haiku. Сторонние модели возвращаются как есть.
export function modelFamily(value: string): string {
  const m = /^(?:claude-)?(opus|fable|sonnet|haiku)(?:[-.\d]*)(?:\[1m\])?$/i.exec(value.trim());
  return m ? m[1].toLowerCase() : value;
}

function isClaudeFamily(value: string): value is ClaudeFamily {
  return (CLAUDE_FAMILIES as readonly string[]).includes(value);
}

export const FALLBACK_MODELS: ModelOption[] = [
  { value: '', label: 'По умолчанию' },
  ...CLAUDE_FAMILIES.map(f => ({ value: f, label: FAMILY_LABELS[f] })),
];

let _models: ModelOption[] = FALLBACK_MODELS;
let _providers: Record<string, ProviderCapabilities> = { claude: CLAUDE_CAPS };
// Резолвнутые модели агентных мест из /api/models (ключ каталога → модель или null).
// Пункт «По умолчанию» в пикере означает модель СВОЕГО места, поэтому значение нужно всем
// экранам. Бэкенд уже применил цепочку «назначение → слот тира», фронт слоты не знает.
let _assignments: Record<string, string | null> = {};
const _listeners = new Set<() => void>();

// Ключи агентных мест (LocalActionCatalog): по ним подписывается пункт «По умолчанию»
export const USAGE = {
  chatNew: 'chat-new',
  chatPersona: 'chat-persona',
  tasksExecutor: 'tasks-executor',
} as const;
export type UsageKey = typeof USAGE[keyof typeof USAGE];

function emit() {
  _listeners.forEach(fn => fn());
}

// Русские описания моделей Claude по семейству: описания из CLI приходят на английском,
// а UI русский. Формулировки без номеров версий; незнакомое значение → описание из CLI.
const CLAUDE_DESC_RU: Record<string, string> = {
  'default': 'Универсальная · сложные повседневные задачи',
  'opus': 'Универсальная · сложные повседневные задачи',
  'fable': 'Самая мощная · трудные и долгие задачи',
  'sonnet': 'Экономичная · рутинные задачи',
  'haiku': 'Самая быстрая · короткие ответы',
};

// Форма ответа GET /api/models (глобального и проектного — контракт один, проекция
// отличается лишь составом строк): разбор строк в пикерные общий для обоих каталогов
interface CatalogResponse {
  models: { value: string; displayName: string; description?: string | null; provider?: string | null; contextWindow?: number | null; isCurated?: boolean; resolvedVersion?: string | null; supportsImages?: boolean | null; name?: string | null }[];
  providers?: Record<string, ProviderCapabilities>;
  assignments?: Record<string, string | null>;
}

// Строки каталога в пикерный вид. value 'default' у CLI означает «модель по умолчанию»
// — маппим в '' (не передавать --model). Карта провайдеров нужна ДО разбора моделей:
// ценовой класс модели берётся из capabilities её провайдера из этого же ответа.
function toModelOptions(res: CatalogResponse, providers: Record<string, ProviderCapabilities>): ModelOption[] {
  return res.models.map(m => ({
    value: m.value === 'default' ? '' : m.value,
    label: m.value === 'default' ? 'По умолчанию' : m.displayName,
    // Claude: русский перевод по алиасу, иначе описание из CLI как есть
    description: (m.provider ?? 'claude') === 'claude'
      ? (CLAUDE_DESC_RU[modelFamily(m.value)] ?? m.description ?? undefined)
      : (m.description ?? undefined),
    provider: m.provider ?? undefined,
    contextWindow: m.contextWindow ?? undefined,
    curated: m.isCurated ?? true,
    resolvedVersion: m.resolvedVersion ?? undefined,
    supportsImages: m.supportsImages ?? undefined,
    name: m.name ?? undefined,
    // Цена модели — класс её провайдера (класс считает бэк, SpendCostTiers)
    costTier: providers[m.provider ?? 'claude']?.costTier ?? null,
  }));
}

// Загрузить список с сервера (вызывается при старте после проверки auth).
export async function loadModels(): Promise<void> {
  try {
    const res = await api.models.list();
    const providers = res.providers ? { claude: CLAUDE_CAPS, ...res.providers } : _providers;
    const opts = toModelOptions(res, providers);
    if (opts.length > 0) {
      _models = opts;
      _providers = providers;
      if (res.assignments) _assignments = res.assignments;
      emit();
    }
  } catch {
    // сервер недоступен/ошибка — остаёмся на fallback
  }
}

// ===== Проектный каталог (B4 → F1) =====
// Ключ — владелец + projectId; глобальный каталог — отдельный слот (без ключа,
// загрузка выше). Конкурентность (постановка F1): два проекта — отдельные запросы;
// на ключ актуальна ПОСЛЕДНЯЯ версия запроса, поздний (старой версии) ответ
// отбрасывается проверкой версии ниже. Пока грузится или при отказе — пустая
// проекция: глобальные варианты не подставляются, исключение не улетает.

const _projectCatalogs = new Map<string, ModelCatalog>();
// Версия каждого начатого запроса по ключу: последняя — актуальная
const _catalogVersions = new Map<string, number>();
const _projectListeners = new Set<() => void>();

function emitProjectCatalogs(): void {
  _projectListeners.forEach(fn => fn());
}

// Ключ кэша проекции: владелец + projectId (снимок /auth/me — тот же человек, чьи
// данные показывает вкладка; до прихода /me владелец пуст, ключ стабилен в рамках
// сессии). Глобальный каталог ключа не имеет — слот отдельный.
export function projectCatalogKey(projectId: string): string {
  return `${getMeSnapshot().userId ?? ''}#${projectId}`;
}

export function getProjectCatalog(projectId: string): ModelCatalog | undefined {
  return _projectCatalogs.get(projectCatalogKey(projectId));
}

export function subscribeProjectCatalogs(fn: () => void): () => void {
  _projectListeners.add(fn);
  return () => _projectListeners.delete(fn);
}

// Запросить проекцию проекта (GET /api/models?projectId=). Готовую (ready) не
// перечитываем — запрос на каждый рендер не уходит. Версия: на ключ актуальна
// последняя начатая версия запроса — поздний ответ старой версии отбрасывается
// (мутация-сторож: убрать проверку версии в apply — ProjectCatalogRace краснеет).
// Отказ — status 'error' и пустая проекция: промис не бросает.
export function loadProjectCatalog(projectId: string): Promise<void> {
  const key = projectCatalogKey(projectId);
  if (_projectCatalogs.get(key)?.status === 'ready') return Promise.resolve();
  const version = (_catalogVersions.get(key) ?? 0) + 1;
  _catalogVersions.set(key, version);
  _projectCatalogs.set(key, PROJECT_CATALOG_LOADING);
  emitProjectCatalogs();
  return (async () => {
    let result: ModelCatalog;
    try {
      const res = await api.models.list(projectId);
      const providers = { claude: CLAUDE_CAPS, ...(res.providers ?? {}) };
      result = {
        models: toModelOptions(res, providers),
        providers,
        assignments: res.assignments ?? {},
        status: 'ready',
      };
    } catch {
      result = { models: [], providers: {}, assignments: {}, status: 'error' };
    }
    // Проверка версии ответа: пока запрос шёл, по ключу могла начаться более новая
    // версия — этот ответ поздний и стор НЕ трогает (иначе чужой/устаревший снимок).
    if (_catalogVersions.get(key) !== version) return;
    _projectCatalogs.set(key, result);
    emitProjectCatalogs();
  })();
}

// Реактивный проектный каталог для компонентов: подписка на стор и запуск загрузки
// (один раз на ключ — повторные рендеры запрос не плодят, ready не перечитывается).
// projectId null/undefined — чат вне проекции (серверный проект, личный чат):
// null — пикер остаётся на глобальном каталоге без projectId.
export function useProjectCatalog(projectId: string | null | undefined): ModelCatalog | null {
  useEffect(() => {
    if (projectId) void loadProjectCatalog(projectId);
  }, [projectId]);
  return useSyncExternalStore(
    subscribeProjectCatalogs,
    () => (projectId ? getProjectCatalog(projectId) ?? PROJECT_CATALOG_LOADING : null),
    () => null,
  );
}

// Область каталога пикера чата (F1): ЛОКАЛЬНЫЙ проект (host='device' в матрице
// capabilities, ADR-016 §4 — не deviceId и не isLocal движка) запрашивает проекцию
// GET /api/models?projectId=; серверный проект и личный чат (проекта нет) — глобальный
// каталог без projectId.
export function localProjectCatalogId(project: Project | null | undefined): string | null {
  return project?.id && getProjectCapabilities(project).host === 'device' ? project.id : null;
}

// Модель, которая стоит за пунктом «По умолчанию» для места. Пусто — назначение ведёт
// на незаданный слот, решение остаётся за CLI.
export function assignedModel(usage: UsageKey = USAGE.chatNew): string {
  return _assignments[usage] ?? '';
}

// Подпись пункта «По умолчанию» с расшифровкой, какая модель за ним стоит для этого места.
// Назначение ведёт на незаданный слот → без уточнения (за модель отвечает CLI).
export function defaultModelLabel(usage: UsageKey = USAGE.chatNew): string {
  const m = assignedModel(usage);
  return m ? `По умолчанию (${modelLabel(m)})` : 'По умолчанию';
}

// Готовая строка-опция «По умолчанию» для пикеров — одна на весь продукт: подпись, описание
// и окно контекста собираются здесь, чтобы формулировка не разъезжалась по экранам.
export function defaultModelOption(usage: UsageKey = USAGE.chatNew): ModelOption {
  const m = assignedModel(usage);
  return {
    value: '',
    label: defaultModelLabel(usage),
    description: m
      ? 'Модель из настроек — назначена этому виду чатов'
      : 'Не задана — модель выбирает CLI',
    contextWindow: m ? contextWindowFor(m) : undefined,
    // Цена пункта — класс провайдера назначенной модели; назначение не задано —
    // за модель отвечает CLI, класса нет
    costTier: m ? providerCapsByKey(modelProvider(m, usage)).costTier ?? null : null,
  };
}

// Провайдер модели: из динамического списка, иначе по префиксу id
// (ключи известных провайдеров: deepseek-* → deepseek, glm-* → glm).
// Пустая модель = «по умолчанию» → провайдер берётся у назначения места: иначе смена модели
// чата на этот пункт выглядела бы как «остаёмся у claude» и упиралась в guard смены провайдера.
export function modelProvider(value?: string | null, usage: UsageKey = USAGE.chatNew): string {
  if (!value) {
    const assigned = assignedModel(usage);
    return assigned ? modelProvider(assigned) : 'claude';
  }
  const fromCatalog = _models.find(m => m.value === value)?.provider;
  if (fromCatalog) return fromCatalog;
  const v = value.toLowerCase();
  return Object.keys(_providers).find(key => key !== 'claude' && v.startsWith(key)) ?? 'claude';
}

// Зрение модели, если запись каталога задаёт его поверх провайдера. Модель с суффиксом окна
// («glm-5.3-flash[1m]») отдельной записи не имеет — берём запись без суффикса.
function modelImagesOverride(value: string): boolean | undefined {
  const own = (v: string) => _models.find(m => m.value === v)?.supportsImages;
  return own(value) ?? (value.endsWith('[1m]') ? own(value.slice(0, -4)) : undefined);
}

// Возможности провайдера выбранной модели (зрение — с поправкой на саму модель);
// неизвестный провайдер = как Claude
export function modelCaps(value?: string | null): ProviderCapabilities {
  const caps = _providers[modelProvider(value)] ?? CLAUDE_CAPS;
  const model = value || assignedModel();
  const own = model ? modelImagesOverride(model) : undefined;
  return own === undefined || own === caps.supportsImages ? caps : { ...caps, supportsImages: own };
}

// Каким запросом менять модель чата: обычным update или миграцией к другому провайдеру.
// У НАЧАТОГО чата смена провайдера обычным update упирается в guard (транскрипт живёт
// у эндпоинта провайдера), поэтому идёт миграцией. Логика вынесена из ChatPanel чистой
// функцией: связка «пункт „По умолчанию“ × сменившееся назначение места» уже давала баг
// с тостом «Не указана модель», и её надо держать под тестом.
export type ModelChangePlan =
  | { kind: 'migrate'; model: string }
  | { kind: 'update' };

export function planModelChange(
  model: string,
  chat: { model?: string | null; claudeSessionId?: string | null },
  usage: UsageKey = USAGE.chatNew,
): ModelChangePlan {
  // «По умолчанию» — пустой value каталога, а миграции нужна КОНКРЕТНАЯ модель целевого
  // провайдера (она перевозит транскрипт и продолжает через --resume). Разворачиваем
  // пустую в модель назначения места ДО решения.
  const effective = model || assignedModel(usage);
  const crossProvider = modelProvider(effective, usage) !== modelProvider(chat.model, usage);
  // Пустая модель в миграцию не уходит НИКОГДА: назначение места может быть не задано
  // (слот пуст — модель выбирает CLI), и тогда migrateProvider ответил бы
  // «Не указана модель» тостом в чат. Такой выбор — сброс, его место в update.
  if (crossProvider && chat.claudeSessionId && effective) return { kind: 'migrate', model: effective };
  return { kind: 'update' };
}

// Отображаемое имя ассистента по модели сессии — для строк в UI («… закончил», «Спросите …»).
// Каждого провайдера называем его именем: Claude — «Claude», сторонние — их собственным.
// Неопознанная модель остаётся нейтральным «AI»: провайдер неизвестен, честнее не гадать.
export function assistantName(value?: string | null): string {
  const caps = modelCaps(value);
  return caps.provider === 'claude' ? 'Claude' : (caps.displayName || 'AI');
}

// Метки виртуальных «провайдеров» — групп, которых нет в реестре LlmProviders, но которые
// появляются в каталоге моделей отдельной группой (напр. прямой HTTP-адаптер OpenRouter).
const VIRTUAL_PROVIDER_LABELS: Record<string, string> = {
  'openrouter-direct': 'OpenRouter · прямой вызов',
};

// Ключ провайдера из ключа аккаунта («opencode-go#2» → «opencode-go»); прочее — как есть.
// Реализация переехала в чистый модуль modelCatalog (хелперы providerLimit не тянут
// тяжёлые зависимости этого файла); здесь — реэкспорт для существующих потребителей
export { providerKeyOf };

// Ключи, по которым запрашиваются лимиты провайдера: по ключу на аккаунт, если подписок
// несколько, иначе сам провайдер
export function balanceAccountKeys(key: string): string[] {
  const accounts = _providers[key]?.accounts;
  return accounts && accounts.length > 1 ? accounts.map(a => a.key) : [key];
}

// Подпись провайдера по ключу (для группировки в ModelPicker, вкладок и т.п.).
// Ключ аккаунта («opencode-go#2») получает подпись аккаунта («OpenCode Go · 2»).
export function providerLabel(key: string): string {
  const base = providerKeyOf(key);
  if (base !== key) {
    return _providers[base]?.accounts?.find(a => a.key === key)?.label ?? key;
  }
  return VIRTUAL_PROVIDER_LABELS[key]
    ?? _providers[key]?.displayName
    ?? (key === 'claude' ? 'Claude' : key.charAt(0).toUpperCase() + key.slice(1));
}

// Возможности провайдера по ключу (для вкладок «Использования» и т.п.)
export function providerCapsByKey(key: string): ProviderCapabilities {
  return _providers[key] ?? CLAUDE_CAPS;
}

// Провайдер может провести ход? available=false с бэка (Р29: ключ не задан или
// выключен, у claude нет подписки) — нет. Флаг отсутствует (старый бэк,
// fallback-каталог, ключ вне каталога) — считаем доступным: фронт не должен
// скрывать то, о чём не знает.
export function providerAvailable(key: string): boolean {
  return providerCapsByKey(key).available !== false;
}

// Ключи CLI-провайдеров (без claude) — для generic-обвязки (вкладки «Использования»).
// ВСЕ из каталога, включая ненастроенные: у тех caps.configured === false, отсеивать их
// (или показывать подсказку про ключ) — дело потребителя
export function cliProviderKeys(): string[] {
  return Object.keys(_providers).filter(k => k !== 'claude');
}

// Все провайдеры из блока /api/models (включая ненастроенные, у тех configured=false) —
// для плитки «Подключённые модели». Claude всегда первая и configured=true.
export interface ProviderInfo { key: string; caps: ProviderCapabilities; }
export function getProviders(): ProviderInfo[] {
  return Object.entries(_providers).map(([key, caps]) => ({ key, caps }));
}

// Реактивные возможности: ре-рендер после догрузки списка моделей/провайдеров
export function useModelCaps(value?: string | null): ProviderCapabilities {
  useModels();
  return modelCaps(value);
}

// Реактивный список всех провайдеров (для плитки «Подключённые модели»): ре-рендер
// после догрузки каталога моделей. Claude всегда первая.
export function useProviders(): ProviderInfo[] {
  useModels();
  return getProviders();
}

// Подсказка к пункту-семейству: какая версия сейчас за ним стоит («сейчас Opus 5.5»)
export function versionHint(option: Pick<ModelOption, 'resolvedVersion'>): string | undefined {
  return option.resolvedVersion ? `сейчас ${option.resolvedVersion}` : undefined;
}

export function getModels(): ModelOption[] {
  return _models;
}

export function subscribeModels(fn: () => void): () => void {
  _listeners.add(fn);
  return () => _listeners.delete(fn);
}

// Реактивный список моделей для компонентов
export function useModels(): ModelOption[] {
  return useSyncExternalStore(subscribeModels, getModels, getModels);
}

// Реактивная подпись модели: ре-рендер, когда динамический список догрузился
export function useModelLabel(value?: string | null): string {
  useModels();
  return modelLabel(value);
}

// Реактивная опция «По умолчанию»: ре-рендер и при догрузке каталога,
// и при смене назначений из диалога поставщиков (оба зовут emit)
export function useDefaultModelOption(usage: UsageKey = USAGE.chatNew): ModelOption {
  useModels();
  return defaultModelOption(usage);
}

// Короткая подпись модели для отображения (id → label). Версионный id Claude (старые
// сессии, фактическая модель из session_started) подписываем семейством; незнакомый
// сторонний id показываем как есть.
// И2: у моделей ЛОКАЛЬНЫХ провайдеров (isLocal — признак с бэка, по ключу не угадываем)
// подпись сходится на поле Name каталога («Qwen 4 · 500K»): человекочитаемое имя без
// скобок и технического id. Облако не трогаем: у нелокальных подпись остаётся
// DisplayName («Роль (Провайдер)») — формат облачных подписей не менялся. Пустой Name
// у локальной — прежний путь (label, затем семейство).
export function modelLabel(value?: string | null): string {
  if (!value) return 'По умолчанию';
  const exact = _models.find(m => m.value === value);
  if (exact) {
    const localName = exact.name?.trim();
    if (localName && _providers[modelProvider(value)]?.isLocal) return localName;
    if (exact.label) return exact.label;
  }
  const family = modelFamily(value);
  if (!isClaudeFamily(family)) return value;
  return _models.find(m => m.value === family)?.label ?? FAMILY_LABELS[family];
}

// Имя модели для строки пикера (решение Андрея 07.12.2026, доработка 08.12.2026):
// точка правды — поле Name каталога бэка («Opus», «MiniMax M4», «GLM 5.3»): DisplayName
// занят ролью и провайдером («Роль (Провайдер)»), а описание — о задачах, не имя.
// Пусто (старые конфиги, модели из опроса API) — прежняя эвристика: из displayName
// срезается хвост « (Провайдер)», если он совпадает с ключом или именем провайдера
// модели либо начинается с имени провайдера с продолжением («(MiniMax M3)» при
// провайдере MiniMax), и слова типа — где бы они ни стояли («Прежняя сильная (…)»,
// а не только в начале подписи). Если после чистки не осталось ничего (подпись была
// только «Роль (Провайдер)» или тир-словом): у Claude семейство (Fable/Opus/Sonnet/Haiku),
// иначе — описание модели; id — только если описания нет вовсе. modelLabel не трогаем:
// он общий (чаты, персоны, пресеты) и продолжает показывать displayName как есть.
// Роль ищется как отдельное слово: «сильная» внутри «посильная» — не роль.
const ROLE_WORD_RE = /(?:^|[^а-яё])(ультра|сильная|универсальная|лёгкая)(?![а-яё])/gi;

export function modelRowLabel(value: string, label: string, description?: string, name?: string): string {
  // Имя из каталога — сильнее эвристики по подписи
  const catalogName = (name ?? '').trim();
  if (catalogName) return catalogName;

  let rowName = label.trim();
  // Хвост « (X)» — имя провайдера, если X совпадает с ключом провайдера или его именем
  // либо начинается с имени провайдера с продолжением («(MiniMax M3)»)
  const provider = modelProvider(value);
  const suffix = /\s*\(([^)]+)\)\s*$/.exec(rowName);
  if (suffix) {
    const inner = suffix[1].trim().toLowerCase();
    const names = [provider, providerLabel(provider)]
      .filter((p): p is string => !!p)
      .map(p => p.toLowerCase());
    if (names.some(p => inner === p || inner.startsWith(p + ' '))) {
      rowName = rowName.slice(0, suffix.index).trim();
    }
  }
  // Слова типа вычищаются где бы ни стояли, а не только в начале подписи
  rowName = rowName.replace(ROLE_WORD_RE, '').replace(/\s{2,}/g, ' ').trim();
  if (!rowName) {
    const family = modelFamily(value);
    if (isClaudeFamily(family)) return FAMILY_LABELS[family];
    // Голый технический id — не имя: описание модели читаемее. Оно чистится от слов
    // типа так же («Лёгкая и быстрая · …» → «быстрая · …»), иначе тип вернётся в имя,
    // и с заглавной — имя строки, а не обрывок фразы.
    const desc = (description ?? '')
      .replace(ROLE_WORD_RE, '')
      .replace(/^\s*(и|а|но|или)\s+/i, '')
      .trim();
    if (desc) return desc.charAt(0).toUpperCase() + desc.slice(1);
    return value;
  }
  return rowName;
}

// Короткое имя модели для кнопки композера и чипа «Чем» мобильной губы (R-МОБ-2,
// R-МОБ-2-д): тот же источник, что и строки меню пикера — modelRowLabel по каталогу
// (поле Name, иначе эвристика по подписи/описанию), для моделей не из каталога —
// modelLabel (DisplayName). Чип и меню должны называть модель одинаково: «Opus»,
// а не «Сильная» — репро d0274363. Пустое значение (модель не выбрана) — «Модель»,
// как плашка десктопа.
export function modelNameFor(value: string | null | undefined, models: ModelOption[]): string {
  if (!value) return 'Модель';
  const m = models.find(x => x.value === value);
  return m ? modelRowLabel(m.value, m.label, m.description, m.name) : modelLabel(value);
}

// Размер контекстного окна модели (токены) для индикатора заполнения.
// Фактическое окно хода бэкенд не присылает, поэтому у Claude окно берётся по семейству:
// окно 1M ставит сервер при запуске, суффикса [1m] в значении нет. ВАЖНО: это спека модели;
// эффективное окно, от которого claude CLI считает авто-компакт, может быть меньше —
// если проценты разойдутся с реальным компактом, свериться.
export const DEFAULT_CONTEXT_WINDOW = 200_000;
const CONTEXT_1M = 1_000_000;

const FAMILY_WINDOWS: Record<ClaudeFamily, number> = {
  opus: CONTEXT_1M, fable: CONTEXT_1M, sonnet: CONTEXT_1M, haiku: 200_000,
};

// Сторонние модели без точного окна из каталога
const CONTEXT_WINDOWS: Array<{ match: RegExp; window: number }> = [
  { match: /mythos/i, window: CONTEXT_1M },
  { match: /deepseek/i, window: CONTEXT_1M }, // V4-модели — 1M (точное окно приходит с бэка)
  { match: /glm.*\[1m\]/i, window: CONTEXT_1M }, // glm-5.2[1m] — окно 1M
];

export function contextWindowFor(model?: string | null): number {
  if (!model) return DEFAULT_CONTEXT_WINDOW;
  // Точное значение из каталога (модели CLI-провайдеров несут окно с бэка) приоритетнее
  const exact = _models.find(m => m.value === model)?.contextWindow;
  if (exact) return exact;
  const family = modelFamily(model);
  if (isClaudeFamily(family)) return FAMILY_WINDOWS[family];
  return CONTEXT_WINDOWS.find(m => m.match.test(model))?.window ?? DEFAULT_CONTEXT_WINDOW;
}
