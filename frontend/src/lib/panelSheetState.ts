// Состояние шторки панелей на телефоне. С П1 волны мобильного редизайна — панель,
// высота и папка; с M2-S0 ключ области: `project:{projectId}` либо `personal`
// (личный чат — отдельная ось, проектных ключей у него нет). «назад» с экрана
// содержимого (файл, дифф, коммит) возвращает шторку туда же: та же панель, та же
// высота, та же папка (screens-project.md, «Правила переходов», п. 1).
//
// Стор модульный, не localStorage: возврат нужен в пределах жизни страницы —
// переход «файл → назад» это одна SPA-сессия. Перезагрузка страницы честно
// теряет состояние: шторка открывается на «Файлах» почти на весь экран.
//
// Запись по ключу области: два проекта (и проект с личным чатом) не делят
// шторку, запись в один не перетирает состояние другого (гон-тест «два проекта
// не делят шторку»).
//
// Сессионные ключи (plan/agents/context/chatContext — панель принадлежит чату):
// вместе с панелью хранится sessionId. В другом чате такая панель НЕ
// восстанавливается (правило Майи «на смене чата не восстанавливать чужую
// панель»): проверку актуальности выполняет вызывающий через resolveSheetPanel
// (pages/workspace/mobilePanels.ts) — стор реестр панелей не тянет.

// Высоты шторки — словарь каркаса Г (primitives.md «Шторка»): почти на весь экран
// или до половины. Дублируем union-тип строкой, чтобы lib не тянул компонент.
export type PanelSheetHeight = 'full' | 'half';

export interface PanelSheetState {
  // Панель, открытая в шторке. «Все панели» (каталог) сюда не попадает —
  // это режим шторки, а не панель.
  panel: string;
  height: PanelSheetHeight;
  // Текущее место панели. Для «Файлов» на телефоне папку помнит сам FileExplorer
  // (персистентный стор по projectId) — поле даёт вызывающему место для остальных
  // панелей и остаётся в контракте переходов («на ту же папку»).
  folder: string | null;
  // Чат, в котором открыта сессионная панель (plan/agents/context/chatContext).
  // null — панель не сессионная. Устаревание сверяет вызывающий.
  sessionId: string | null;
}

// Дефолт при отсутствии/порче записи: «Файлы» почти на весь экран.
const DEFAULT_PANEL = 'files';
const DEFAULT_HEIGHT: PanelSheetHeight = 'full';

// Ключ личной области: личный чат — отдельная ось (проектных ключей у него нет),
// запись личная не перетирается проектную.
export const PERSONAL_SHEET_KEY = 'personal';

// Ключ проектной области: «project:{id}» — префикс отсекает коллизию с личным
// ключом и с ключами-прототипами при чтении чужих записей.
const projectSheetKey = (projectId: string): string => `project:${projectId}`;

// Нормализация приходящего значения: битое (не строка, пустое, слишком длинное,
// неизвестная высота) → дефолт, исключений нет. Стор не знает реестра панелей
// (lib не тянет pages/workspace/panelCatalog) — синтаксис ключа проверяет вызывающий.
function normalize(v: unknown): PanelSheetState {
  const o = (typeof v === 'object' && v !== null ? v : {}) as Partial<PanelSheetState>;
  const okPanel = typeof o.panel === 'string' && o.panel.length > 0 && o.panel.length <= 200;
  const okHeight = o.height === 'full' || o.height === 'half';
  const okFolder = o.folder == null || (typeof o.folder === 'string' && o.folder.length <= 2048);
  const okSession = o.sessionId == null || (typeof o.sessionId === 'string' && o.sessionId.length > 0 && o.sessionId.length <= 200);
  return {
    panel: okPanel ? (o.panel as string) : DEFAULT_PANEL,
    height: okHeight ? (o.height as PanelSheetHeight) : DEFAULT_HEIGHT,
    folder: okFolder ? (o.folder ?? null) : null,
    sessionId: okSession ? (o.sessionId ?? null) : null,
  };
}

// Хранилище по ключу области. Map вместо объекта: ключи-прототипы и брак
// («__proto__», «constructor») не становятся адресами.
const store = new Map<string, PanelSheetState>();

// Состояние по ключу области: нет/битой записи — дефолт («Файлы», full, папки нет).
function getSheet(scopeKey: string): PanelSheetState {
  const raw = store.get(scopeKey);
  if (!raw) return { panel: DEFAULT_PANEL, height: DEFAULT_HEIGHT, folder: null, sessionId: null };
  return normalize(raw);
}

// Запись по ключу области: наливаем только переданные поля поверх текущего
// состояния. Невалидный ключ (не строка/пустой) — запись не делаем: чужая
// область не перетирается, исключений нет.
function setSheet(scopeKey: string, patch: Partial<PanelSheetState>): PanelSheetState {
  if (typeof scopeKey !== 'string' || scopeKey.length === 0) {
    return { panel: DEFAULT_PANEL, height: DEFAULT_HEIGHT, folder: null, sessionId: null };
  }
  const next = normalize({ ...getSheet(scopeKey), ...patch });
  store.set(scopeKey, next);
  return next;
}

// Состояние проекта (обёртка K4: прежний API сохранён — на нём держатся тесты
// и вызывающие WorkspacePage): ключ `project:{projectId}`.
export function getPanelSheet(projectId: string): PanelSheetState {
  return getSheet(projectSheetKey(projectId));
}

export function setPanelSheet(projectId: string, patch: Partial<PanelSheetState>): PanelSheetState {
  if (typeof projectId !== 'string' || projectId.length === 0) {
    return { panel: DEFAULT_PANEL, height: DEFAULT_HEIGHT, folder: null, sessionId: null };
  }
  return setSheet(projectSheetKey(projectId), patch);
}

// Стереть состояние проекта (удаление проекта) — заготовка на будущее.
export function clearPanelSheet(projectId: string): void {
  if (typeof projectId === 'string') store.delete(projectSheetKey(projectId));
}

// Состояние личной области (личный чат, M2-S0): отдельный ключ, проектные
// записи не трогает. Потребитель — хост личного чата (M2-E1).
export function getPersonalPanelSheet(): PanelSheetState {
  return getSheet(PERSONAL_SHEET_KEY);
}

export function setPersonalPanelSheet(patch: Partial<PanelSheetState>): PanelSheetState {
  return setSheet(PERSONAL_SHEET_KEY, patch);
}

export function clearPersonalPanelSheet(): void {
  store.delete(PERSONAL_SHEET_KEY);
}

// Тестовый доступ к внутренностям (панель-тесты и мутационные прогоны).
export const __test = { store };