// E (фича b2655510, п.5): «Команда» (ключ team) БОЛЬШЕ НЕ панель мобильной шторки —
// она стала четвёртой секцией проекта («Чаты · Фичи · Задачи · Команда», Q3: вход один).
// Пара ключ-тело удалена с обеих сторон (MOBILE_BODY_KEYS ниже и реестр
// mobilePanelBodies.tsx); сохранённый ключ 'team' откатывается resolveSheetPanel (К4),
// внешний показ по 'team' ведёт в секцию (WorkspacePage.ensureMobilePanel).
//
// K1 (M2-S0, разрез 63897123 §2): ЧИСТЫЙ резолвер разрешённых мобильных панелей —
// один источник правды для кнопки «Панели», рельса шторки, каталога «Все панели» и
// внешнего события REVEAL. Без React и без сторов: область приходит аргументом,
// доступность вкладов — предикатом (deps). Десктоп резолвер НЕ вызывает: его
// allowedKeys (WorkspacePage) и наборы ChatsPage не меняются.
//
// Инвариант: в набор попадает только РАЗРЕШЁННОЕ И ИМЕЮЩЕЕ ТЕЛО. Матрица
// ProjectCapabilities, вклад слота (isAvailable), детский снимок и реестр мобильных
// тел (mobilePanelBodies) пересекаются здесь; строки-заглушки «Панель на
// компьютере» больше не существует — у ключа без тела строки нет вовсе.
//
// Личная область (Л) — отдельная ось: CHAT_RIGHT_KEYS (тот же источник, что у
// десктопной правой зоны ChatsPage) с chatPanelDefAllowed. «Файлы» личного чата —
// ЛИЧНЫЕ (папка «Личного» пользователя), проектных ключей у Л нет. Проектных
// функций «на устройстве» (серверное содержимое) матрица отсекает; временная
// недоступность (устройство не в сети) — строка остаётся с причиной.
import type { Project, Session } from '../../types';
import type { ChildSurface } from '../../features/account/types';
import {
  workspaceKeysFor, childWorkspaceKeys,
  CHAT_RIGHT_KEYS, chatPanelDefAllowed, SESSION_KEYS, PROJECT_SHEET_TOOLS, TOOLS_KEYS,
  type PanelKey,
} from './panelCatalog';
import { deviceOfflineLabel, projectPanelKeysAllowed as allowedByMatrix } from '../../lib/projectCapabilities';

// Ключ панели: статический реестр либо динамический ключ плагина plugin:*
export type MobilePanelKey = PanelKey | `plugin:${string}`;

// Область шторки. fromChat — шторка открыта из чата проекта: к проектному набору
// добавляются сессионные панели (plan/agents/context) и «Контекст» чата, рельса —
// чатная (Контекст вместо Команды).
export type MobilePanelScope =
  | { kind: 'personal'; session: Session | null; isAdmin: boolean }
  | { kind: 'project'; project: Project; session: Session | null; fromChat: boolean; childSurface: ChildSurface | null };

// Строка набора: ключ, группа каталога, место на рельсе, способ показа.
// presentation: 'sheet' — тело в шторке; 'screen' — отдельный экран (шторка
// закрывается, возврат ставится); 'modal' — прежняя модалка (тот же гейт, что у
// меню «⋯ Ещё»). unavailableReason — строка остаётся, но недоступна сейчас
// (устройство не в сети): причина показывается рядом с пунктом.
export interface MobilePanelEntry {
  key: string;
  group: 'session' | 'project' | 'tools';
  onRail: boolean;
  presentation: 'sheet' | 'screen' | 'modal';
  unavailableReason?: string;
  // Заголовок для динамических ключей (у plugin:* нет меты реестра)
  title?: string;
}

// Установленная и разрешённая панель плагина (флаг plugins-mvp +
// ProjectFeature.Plugins проверяются вызывающим — резолвер доверять не может,
// но и не перепроверяет: deps собирает страница).
export interface PluginPanelEntry {
  key: string;
  title: string;
}

// Зависимости резолвера: состав подсистем, доступность вкладов слота
// (workspace-panel-def) и список панелей плагинов.
export interface MobilePanelDeps {
  isSubsystemEnabled(key: string): boolean;
  defAvailable(key: string, projectId: string | null): boolean;
  pluginPanels?: PluginPanelEntry[];
}

// Ключи с СТАТИЧНЫМ мобильным телом (реестр mobilePanelBodies.tsx). У ключа
// вне трёх нижних таблиц строки в мобильном наборе нет: нет тела — нет строки.
// M2-W3: подключены швы W1 — notes (W1P, mobileBodies/project), video (W1V,
// mobileBodies/broadcast) и сессионные plan/agents/context (W1C,
// mobileBodies/session — одно тело на обе области: проектную ветку рисует
// реестр K2, личную — хост ChatsPage).
// J (фича b2655510, возврат доступа, вариант 1): 'overview' — псевдоключ
// «Обзора проекта» в шторке (как __tools__): в WORKSPACE_KEYS (десктопный
// набор) НЕ входит — десктоп не трогаем, в набор взрослого проекта ключ
// добавляется вручную в projectEntries (пункт ниже)
export const MOBILE_BODY_KEYS: readonly string[] = [
  'files', 'tasks', 'changes', 'skills', 'graph', 'arch', 'knowledge', 'docs',
  'dossiers', 'chatContext', 'terminal', 'preview', 'notes', 'video',
  'plan', 'agents', 'context', 'overview', PROJECT_SHEET_TOOLS,
];

// Ключи-модалки: тело — прежняя модалка меню «⋯ Ещё» (тот же гейт isAvailable).
// Из каталога строка ведёт В ту же модалку, а не в заглушку.
export const MOBILE_MODAL_KEYS: readonly string[] = ['localModel', 'hygiene'];

// Ключи-вклады слота: тело рисует подсистема через def.render (как
// ContextSheet.LibrarySheet), доступность — у вклада (isAvailable).
// «Звук из Личного» (W1L): вклад audioEditor (isAvailable: projectId === null),
// в наборе только личной области — проектного ключа у него нет.
export const MOBILE_SLOT_KEYS: readonly string[] = ['characters', 'voices', 'personal-sound'];

// Сессионные ключи: панель принадлежит чату. В store (panelSheetState) они
// пишутся с sessionId; в другом чате не восстанавливаются.
export const SESSION_PANEL_KEYS: readonly string[] = [...SESSION_KEYS, 'chatContext'];

// Ключи, исключённые из проектного набора (как у прежнего projectPanelCatalogKeys):
// «Чаты» — сегмент проекта, chatContext/сессионные — живут в чате (возвращаются
// при fromChat), «Оглавление» — центральная зона, pluginPanels — маркер семейства.
// 'team' (E, Q3) — секция проекта, не панель шторки: исключён из набора явно,
// чтобы возвращение тела в реестр не поднимало ключ в каталог само собой.
const PROJECT_CATALOG_EXCLUDED: readonly string[] = ['chats', 'team', 'chatContext', ...SESSION_KEYS, 'toc', 'pluginPanels'];

// Панели, чьи запросы идут на файловую группу устройства: при «устройство не в
// сети» строка остаётся, но с причиной (featureReason/deviceOfflineLabel).
const FILE_GROUP_KEYS: readonly string[] = ['files', 'changes', 'terminal', 'preview', 'skills'];

// Фиксированные места рельса (развилка Q2 — фиксированные, не персональные):
// П-проект, П-чат, Л-чат. Порядок — по постановке; на рельсе остаются только
// разрешённые ключи (пересечение с набором делает mobileRailKeys).
// E (Q3): «Команда» с рельса убрана — вход в неё один, секцией проекта; рельс
// П-проекта и П-чата совпадают по трём первым местам.
export const MOBILE_RAIL_KEYS: {
  project: readonly string[];
  chat: readonly string[];
  personal: readonly string[];
} = {
  project: ['files', 'tasks', 'changes'],
  chat: ['files', 'tasks', 'changes', 'chatContext'],
  personal: ['files', 'chatContext', 'plan', 'agents'],
};

// Порядок ключей личной области в наборе: «Файлы» первыми — дефолт возврата
// resolveSheetPanel (первый разрешённый), дальше контекст разговора и серверное.
const PERSONAL_ORDER: readonly string[] = ['files', 'chatContext', 'plan', 'agents', 'context', 'localModel', 'personal-sound'];

// Группа каталога ключа проектного набора: сессионные — отдельно, инструменты
// запуска (RAIL_GROUPS[1]) — в «Инструменты», остальное — содержимое проекта.
function projectGroupOf(k: string): MobilePanelEntry['group'] {
  if (SESSION_KEYS.includes(k as PanelKey) || k === 'chatContext') return 'session';
  return TOOLS_KEYS.includes(k as PanelKey) ? 'tools' : 'project';
}

// Способ показа ключа: модалка / экран / шторка.
function presentationOf(k: string): MobilePanelEntry['presentation'] {
  if (MOBILE_MODAL_KEYS.includes(k)) return 'modal';
  // «История решений» — экран-оверлей (спека П6), не панель шторки
  if (k === 'dossiers') return 'screen';
  return 'sheet';
}

// Есть ли у ключа мобильное тело: статический реестр / модалка / вклад слота.
// Ключ без тела в набор не попадает (сторожа а–д, c1).
function hasMobileBody(k: string, deps: MobilePanelDeps, projectId: string | null): boolean {
  if (MOBILE_BODY_KEYS.includes(k)) return true;
  if (MOBILE_MODAL_KEYS.includes(k) || MOBILE_SLOT_KEYS.includes(k)) return deps.defAvailable(k, projectId);
  return false;
}

// Проектная область: набор рельса ∩ матрица проекта ∩ детский снимок ∩
// доступность вкладов ∩ наличие тела, плюс строки плагинов и «Инструменты».
function projectEntries(scope: Extract<MobilePanelScope, { kind: 'project' }>, deps: MobilePanelDeps): MobilePanelEntry[] {
  const excluded = new Set(PROJECT_CATALOG_EXCLUDED);
  let keys = workspaceKeysFor(deps.isSubsystemEnabled).filter(k => !excluded.has(k));
  // В чате — сессионные панели и «Контекст» (разрез §2 K1)
  if (scope.fromChat) keys = [...keys, ...SESSION_KEYS, 'chatContext'];
  // Матрица проекта — СЖЕНИЕ состава (и у взрослого, и у ребёнка): недоступная
  // возможность проекта в мобильном наборе отсутствует
  keys = allowedByMatrix(scope.project, keys);
  // Детский снимок (ADR-041): default-deny — ключа нет в снимке, панели нет
  if (scope.childSurface) keys = childWorkspaceKeys(keys, scope.childSurface);
  // Тело обязательно: ключ без мобильного тела строки не даёт
  keys = keys.filter(k => hasMobileBody(k, deps, scope.project.id));

  // Временная недоступность файловой группы (устройство не в сети): строка
  // остаётся, причина — из матрицы/статуса устройства
  const offlineReason = deviceOfflineLabel(scope.project);
  const rail = scope.fromChat ? MOBILE_RAIL_KEYS.chat : MOBILE_RAIL_KEYS.project;
  const out: MobilePanelEntry[] = keys.map(k => ({
    key: k,
    group: projectGroupOf(k),
    onRail: rail.includes(k),
    presentation: presentationOf(k),
    ...(offlineReason && FILE_GROUP_KEYS.includes(k) ? { unavailableReason: offlineReason } : {}),
  }));
  // J (фича b2655510, возврат доступа, вариант 1): «Обзор проекта» — панель
  // в шторке («Панели» в шапке проекта и каталог «Все панели»; сегмент «Обзор»
  // НЕ возвращается — п.5 утверждён, онбординг-карточки не дублируются: в
  // «Чатах» они первые, шаг E, Q1=А). Псевдоключ, как __tools__: в WORKSPACE_KEYS
  // не входит (десктопный набор не меняется), матрицу и снимок не проходит —
  // добавляется в набор ВЗРОСЛОГО проекта явно: детского ключа в снимке нет
  // (default-deny), у ребёнка сводки по задачам и чатам показывать нечего.
  // Порядок: после базовых ключей — первый разрешённый (keys[0]) не меняется,
  // дефолт возврата resolveSheetPanel (К4) остаётся прежним
  if (!scope.childSurface) {
    out.push({ key: 'overview', group: 'project', onRail: false, presentation: 'sheet', title: 'Обзор проекта' });
  }
  // Хвост 02b55948 (фича b2655510): «Настройки проекта» — строка каталога
  // ВЗРОСЛОГО проекта, ведущая в экран настроек (оверлей ProjectSettingsScreen),
  // а не панелью шторки: тап обрабатывает хост (WorkspacePage.onPanel закрывает
  // шторку и открывает экран — тот же путь editProjectOpen, что у пункта меню
  // «⋯ Ещё»). Псевдоключ того же класса, что 'overview': в WORKSPACE_KEYS
  // (десктопный набор) НЕ входит, матрицу и снимок не проходит — у ребёнка
  // строки нет (default-deny). Дефект 02b55948: у взрослого проекта вход в
  // настройки был только через меню «⋯ Ещё», а оно рисуется лишь в детской
  // ветке шапки — строка «Процессы» экрана настроек была недостижима
  if (!scope.childSurface) {
    out.push({ key: 'projectSettings', group: 'project', onRail: false, presentation: 'screen', title: 'Настройки проекта' });
  }

  // Детский снимок (ADR-041, ред. 8): строки plugin:* и псевдоключ «Инструменты»
  // добавляются ПОСЛЕ childWorkspaceKeys, поэтому без проверки снимка обходили бы
  // его: снимок фильтрует только ключи реестра, а маркер pluginPanels в детский
  // снимок не заводится. Десктопный допуск ребёнка устроен так же: keyAllowed
  // требует маркер pluginPanels в наборе (panelCatalog.ts:514-520), а у ребёнка
  // его в снимке нет. Default-deny: непустой childSurface даёт plugin:*/__tools__
  // только если снимок ЯВНО содержит маркер pluginPanels (решение владельца).
  if (!scope.childSurface || scope.childSurface.panels.includes('pluginPanels')) {
    // По строке на каждую установленную и разрешённую панель плагина
    for (const p of deps.pluginPanels ?? []) {
      out.push({ key: p.key, group: 'tools', onRail: false, presentation: 'sheet', title: p.title });
    }
    // Псевдоключ «Инструменты» (MCP-серверы) — экран из каталога, как раньше
    out.push({ key: PROJECT_SHEET_TOOLS, group: 'tools', onRail: false, presentation: 'sheet' });
  }
  return out;
}

// Панели ЧАТА в личном наборе (не вклады слота workspace-panel-def): chatContext
// рисует оболочка (ContextPanelHost, ChatsPage.tsx:784-790 — вклад у него нет и
// из перечня вкладов он исключён намеренно), plan/agents/context — сессионные
// панели. Вклада у них нет, defAvailable для них false — доступность личной
// области у них берётся НЕ из вклада, а из реестра тел (W1C подключён:
// mobileBodies/session — тело одно на обе области): нет тела — нет строки.
const PERSONAL_CHAT_PANEL_KEYS: readonly string[] = ['chatContext', ...SESSION_KEYS];

// Личная область: CHAT_RIGHT_KEYS с chatPanelDefAllowed, «Файлы» — личная папка
// (доступна без вклада слота), вклады (localModel, personal-sound) — по isAvailable
// (projectId null: это сервер, не проект), панели чата (PERSONAL_CHAT_PANEL_KEYS) —
// по реестру тел. Проверка тела общая с проектной веткой: в набор попадает только
// РАЗРЕШЁННОЕ И ИМЕЮЩЕЕ ТЕЛО — строка без тела даёт пустую шторку. Проектных
// ключей нет по построению.
function personalEntries(scope: Extract<MobilePanelScope, { kind: 'personal' }>, deps: MobilePanelDeps): MobilePanelEntry[] {
  const allowed = new Set<string>(CHAT_RIGHT_KEYS.filter(k => chatPanelDefAllowed(k as PanelKey, scope.isAdmin)));
  const out: MobilePanelEntry[] = [];
  for (const k of PERSONAL_ORDER) {
    if (!allowed.has(k)) continue;
    // Вклад слота проверяется на isAvailable; «Файлы» личного чата — папка
    // «Личного» пользователя, вклад слота не нужен; панели чата вклада не имеют
    if (k !== 'files' && !PERSONAL_CHAT_PANEL_KEYS.includes(k) && !deps.defAvailable(k, null)) continue;
    // Тело обязательно: та же проверка, что в проектной ветке (вердикт 2e375b98).
    // personal-sound — вклад (audioEditor manifest, isAvailable: projectId === null)
    // есть, а мобильного тела ещё нет — строка без тела была бы пустой шторкой.
    if (!hasMobileBody(k, deps, null)) continue;
    out.push({
      key: k,
      group: SESSION_KEYS.includes(k as PanelKey) || k === 'chatContext' ? 'session' : k === 'files' ? 'project' : 'tools',
      onRail: MOBILE_RAIL_KEYS.personal.includes(k),
      presentation: presentationOf(k),
    });
  }
  return out;
}

// Разрешённый мобильный набор области (K1).
export function resolveMobilePanels(scope: MobilePanelScope, deps: MobilePanelDeps): MobilePanelEntry[] {
  return scope.kind === 'personal' ? personalEntries(scope, deps) : projectEntries(scope, deps);
}

// Рельса (K3): фиксированные места области, пересечённые с разрешённым набором.
// Порядок — порядок фиксированного списка.
export function mobileRailKeys(scope: MobilePanelScope, entries: readonly MobilePanelEntry[]): string[] {
  const fixed = scope.kind === 'personal'
    ? MOBILE_RAIL_KEYS.personal
    : scope.fromChat ? MOBILE_RAIL_KEYS.chat : MOBILE_RAIL_KEYS.project;
  return fixed.filter(k => entries.some(e => e.key === k));
}

// Актуальность сохранённой панели (K4 + конкурентность): сохранённый ключ
// открывается, только если он в разрешённом наборе; сессионная панель — ещё и в
// ТОМ ЖЕ чате (поздний ответ ушедшей области отбрасывается на первый разрешённый).
// Пустой набор — '' (вызывающий слой не открывает).
export function resolveSheetPanel(
  savedKey: string | null,
  savedSessionId: string | null,
  entries: readonly Pick<MobilePanelEntry, 'key'>[],
  currentSessionId: string | null,
): string {
  const keys = entries.map(e => e.key);
  if (savedKey && keys.includes(savedKey)) {
    // Проверка актуальности сессионной панели: чужой чат — отбросить
    if (!SESSION_PANEL_KEYS.includes(savedKey) || savedSessionId === currentSessionId) return savedKey;
  }
  return keys[0] ?? '';
}

// K6 (один слушатель): флаг «шторку держит страница воркспейса». Пока он поднят
// (мобильная ветка WorkspacePage смонтирована), ContextSheet своих слушателей
// REVEAL_PANEL_EVENT не обрабатывает — иначе два слушателя дают двойное открытие.
let sheetHostActive = false;
export function setMobileSheetHost(active: boolean): void { sheetHostActive = active; }
export function mobileSheetHostActive(): boolean { return sheetHostActive; }

// Конкурентность шторки (sheetRace, M2-W3): один замок на действие по ключу
// «область|чат|панель», поколение области для отбрасывания запоздалых ответов.
// Образец — createSessionRace (mobileBodies/session.tsx): двойной тап схлопывается
// в одно действие; смена области/чата поднимает поколение, и поздний результат
// ушедшей области не применяется; отказ освобождает замок — повтор делает человек.
export interface SheetRace {
  // Поставить текущий ключ области (область|чат): поколение растёт
  adopt(nextKey: string): void;
  // Текущее поколение — снимается ДО начала запроса
  generation(): number;
  // Ответ ещё текущий: совпали ключ и поколение
  isCurrent(gen: number, key: string): boolean;
  // Замок действия по ключу: повторный вызов того же ключа в полёте первого —
  // false (одно действие на область); другой ключ проходит
  tryBegin(key: string): boolean;
  end(key: string): void;
}

export function createSheetRace(): SheetRace {
  let gen = 0;
  let key: string | null = null;
  const busy = new Set<string>();
  return {
    adopt(nextKey: string) { gen += 1; key = nextKey; },
    generation() { return gen; },
    isCurrent(g, k) { return g === gen && k === key; },
    tryBegin(k: string) { if (busy.has(k)) return false; busy.add(k); return true; },
    end(k: string) { busy.delete(k); },
  };
}