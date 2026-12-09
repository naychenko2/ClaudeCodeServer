// Состояние шторки панелей проекта на телефоне (П1 волны мобильного редизайна):
// панель, высота и папка по ключу projectId. «назад» с экрана содержимого (файл,
// дифф, коммит) возвращает шторку туда же: та же панель, та же высота, та же папка
// (screens-project.md, «Правила переходов», п. 1).
//
// Стор модульный, не localStorage: возврат нужен в пределах жизни страницы —
// переход «файл → назад» это одна SPA-сессия. Перезагрузка страницы честно
// теряет состояние: шторка открывается на «Файлах» почти на весь экран.
//
// Запись по ключу projectId: два проекта не делят шторку, запись в один не
// перетирает состояние другого (гон-тест «два проекта не делят шторку»).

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
}

// Дефолт при отсутствии/порче записи: «Файлы» почти на весь экран.
const DEFAULT_PANEL = 'files';
const DEFAULT_HEIGHT: PanelSheetHeight = 'full';

// Нормализация приходящего значения: битое (не строка, пустое, слишком длинное,
// неизвестная высота) → дефолт, исключений нет. Стор не знает реестра панелей
// (lib не тянет pages/workspace/panelCatalog) — синтаксис ключа проверяет вызывающий.
function normalize(v: unknown): PanelSheetState {
  const o = (typeof v === 'object' && v !== null ? v : {}) as Partial<PanelSheetState>;
  const okPanel = typeof o.panel === 'string' && o.panel.length > 0 && o.panel.length <= 200;
  const okHeight = o.height === 'full' || o.height === 'half';
  const okFolder = o.folder == null || (typeof o.folder === 'string' && o.folder.length <= 2048);
  return {
    panel: okPanel ? (o.panel as string) : DEFAULT_PANEL,
    height: okHeight ? (o.height as PanelSheetHeight) : DEFAULT_HEIGHT,
    folder: okFolder ? (o.folder ?? null) : null,
  };
}

// Хранилище по ключу projectId. Map вместо объекта: ключи-прототипы и брак
// («__proto__», «constructor») не становятся адресами.
const store = new Map<string, PanelSheetState>();

// Состояние проекта: нет/битой записи — дефолт («Файлы», full, папки нет).
export function getPanelSheet(projectId: string): PanelSheetState {
  const raw = store.get(projectId);
  if (!raw) return { panel: DEFAULT_PANEL, height: DEFAULT_HEIGHT, folder: null };
  return normalize(raw);
}

// Запись: наливаем только переданные поля поверх текущего состояния.
// Невалидный projectId (не строка/пустой) — запись не делаем: чужой проект
// не перетирается, исключений нет.
export function setPanelSheet(projectId: string, patch: Partial<PanelSheetState>): PanelSheetState {
  if (typeof projectId !== 'string' || projectId.length === 0) {
    return { panel: DEFAULT_PANEL, height: DEFAULT_HEIGHT, folder: null };
  }
  const next = normalize({ ...getPanelSheet(projectId), ...patch });
  store.set(projectId, next);
  return next;
}

// Стереть состояние проекта (удаление проекта) — заготовка на будущее.
export function clearPanelSheet(projectId: string): void {
  if (typeof projectId === 'string') store.delete(projectId);
}

// Тестовый доступ к внутренностям (панель-тесты и мутационные прогоны).
export const __test = { store };
