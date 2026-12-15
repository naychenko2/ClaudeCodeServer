// Студия специальностей: витрина списка (поиск, фильтр «Свои», без ключа
// «Не задана»), визитка с фактами, камера аватара — только админу; мобильная
// ветка (шаг H, М2): карман каталога, старт-обзор, запись открывается из
// выдвижного ящика. Окружение node: fakeDom (createRoot+act).
// Контент редактора аватара — портал Modal в document.body: его ищем от body;
// root-ы размонтируются в afterEach (порталы не копятся между тестами).
//
// Мутации, на которых краснеют кейсы:
// — HIDDEN_KEYS не скрывает «Не задана» → кейс каталога падает;
// — фильтр/поиск игнорируются → кейсы фильтрации падают;
// — камера рисуется не-админу → кейс прав падает (и это дыра, не косметика);
// — ящик не закрывается после выбора → кейс мобильной раскладки падает;
// — заголовок возвращается в titleRow на мобиле → падает кейс шапки про
//  единственный заголовок (Н1, вердикт 1cf94d0d).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';

const { uiRef } = vi.hoisted(() => ({
  uiRef: { isMobile: false, role: 'admin' as string },
}));

vi.mock('../../../lib/breakpoints', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/breakpoints')>();
  return { ...orig, useIsMobile: () => uiRef.isMobile };
});
vi.mock('../../../lib/defaultPersona', () => ({
  useMe: () => ({ role: uiRef.role, loaded: true }),
}));
// Наследники роли и типовой профиль умений (вердикт 2b2205d7, п.2): стор персон
// и каталоги застаблены — доказуема фильтрация по эффективному ключу и вызов хоста
const hm = vi.hoisted(() => ({
  personas: [] as { id: string; name: string; specialtyKey?: string | null }[],
}));
vi.mock('../../../lib/personas', () => ({
  usePersonas: () => hm.personas,
  bumpPersonas: () => {},
}));
// lib/specialties застаблен ПОЛНОСТЬЮ: RoleAvatar берёт отсюда roleAvatarUrl/
// roleIconName, иначе мок «съест» и их
vi.mock('../../../lib/specialties', () => ({
  getPromptSectionsCatalog: () => null,
  loadPromptSectionsCatalog: async () => null,
  roleColorKey: (c: { color?: string } | null | undefined) => c?.color || 'brown',
  roleAvatarUrl: (k: string) => `/assets/specialties/${k}.jpg`,
  roleIconName: (c: { icon?: string } | null | undefined) => c?.icon || 'circle',
  specialtyOf: (p: { specialtyKey?: string | null; specialty?: string | null }) =>
    p.specialtyKey ?? p.specialty ?? 'none',
}));
vi.mock('../../../components/specialties/RoleBindingsBlock', () => ({
  RoleBindingsBlock: () => createElement('div', { 'data-testid': 'bindings-block-stub' }),
}));
vi.mock('../../../components/specialties/RolePeopleSlice', () => ({
  RolePeopleSlice: (props: Record<string, unknown>) => createElement('div', {
    'data-testid': 'people-slice-stub',
    'data-count': String((props.personas as unknown[]).length),
    'data-role': String(props.roleKey ?? ''),
  }),
}));
vi.mock('../../../lib/api', () => ({
  api: { specialties: { list: vi.fn() } },
}));
// Админ-панель «Процессы фичи» (задача 98ae1ccf): в кейсах шапки застаблена —
// доказуемы кнопка, её админ-гейт и открытие окна; монтаж самой панели —
// её собственные тесты (WorkflowTemplatesEditor)
vi.mock('../../../features/workflowTemplates/WorkflowTemplatesAdminPanel', () => ({
  WorkflowTemplatesAdminPanel: () => createElement('div', { 'data-testid': 'admin-panel-stub' }),
}));
vi.mock('../specialtyAvatarApi', () => ({
  specialtyAvatarUrl: (k: string, f: string) => `/api/specialties/${k}/avatar?access_token=t&v=${f}`,
  specialtyAvatarOriginalUrl: (k: string) => `/api/specialties/${k}/avatar/original?access_token=t`,
  specialtyAvatarCandidateUrl: (k: string, f: string) =>
    `/api/specialties/${k}/avatar/candidate/${encodeURIComponent(f)}?access_token=t`,
  uploadSpecialtyAvatar: vi.fn(),
  recropSpecialtyAvatar: vi.fn(),
  generateSpecialtyAvatarCandidates: vi.fn(),
  selectSpecialtyAvatar: vi.fn(),
  resetSpecialtyAvatar: vi.fn(),
}));

const { installFakeDom, mount, reactProps, findNodeByAttr, uninstallFakeDom, textNodes } =
  await import('../../../components/chat/__tests__/fakeDom');
const { api } = await import('../../../lib/api');
const { SpecialtiesStudioPage } = await import('../SpecialtiesStudioPage');

// Каталог, как его отдаёт GET /api/specialties (шаг 3 добавил поле avatar):
// встроенная роль с переопределением, своя запись с базой и «Не задана» —
// последняя в витрине студии не нужна.
const LIST = [
  { key: 'none', label: 'Без специальности', executorFamily: false, template: null },
  {
    key: 'designer', label: 'Дизайнер', description: 'Делает макеты',
    executorFamily: false, template: null, icon: 'pen', color: 'blue',
    avatar: { key: 'designer', custom: true, file: 'avatar-7.jpg', hasOriginal: true },
  },
  {
    key: 'myEditor', label: 'Мой редактор', description: 'Своя запись реестра',
    executorFamily: false, template: null, custom: true, base: 'designer',
  },
];

type WalkNode = {
  nodeType: number;
  nodeName: string;
  childNodes: WalkNode[];
  getAttribute(n: string): string | null;
};

// Тело документа: порталы Modal живут здесь
function bodyRoot(): WalkNode {
  return (globalThis as unknown as { document: { body: WalkNode } }).document.body;
}

function collect(testid: string, from: WalkNode): WalkNode[] {
  const out: WalkNode[] = [];
  const walk = (x: WalkNode) => {
    if (x.nodeType === 1 && x.getAttribute('data-testid') === testid) out.push(x);
    for (const c of x.childNodes) walk(c);
  };
  walk(from);
  return out;
}

function rows(container: WalkNode): WalkNode[] {
  return collect('specialty-row', container);
}

function rowKey(node: WalkNode): string | null {
  return node.getAttribute('data-key');
}

// Все тексты дерева одной строкой: подпись строки «Своя · база …» в JSX
// рвётся на несколько текстовых узлов, по отдельным узлам не ищется
function allText(node: WalkNode): string {
  return textNodes(node as never).join('');
}

async function flush() {
  await act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); });
}

async function click(node: WalkNode) {
  // Десктоп (шаг G): строку каталога рисует обёртка specialty-row вокруг
  // list-row примитива — у обёртки клика нет, зовём внутренний list-row.
  // Мобильная строка — сама кнопка со своим onClick, fallback её не трогает
  let target = node;
  let props = reactProps(target as never);
  if (!props?.onClick) {
    const inner = collect('list-row', node)[0];
    if (inner) { target = inner; props = reactProps(target as never); }
  }
  await act(async () => { (props?.onClick as () => void)?.(); });
  await flush();
}

// Поповер фильтра в шапке панели (М1): открывается иконкой, пункты-якоря
// studio-filter-* живут порталом в document.body
async function openFilter(container: WalkNode) {
  const trigger = findNodeByAttr(container as never, 'aria-label', 'Фильтр каталога');
  expect(trigger, 'нет иконки фильтра').toBeTruthy();
  await act(async () => {
    (reactProps(trigger as never)?.onClick as (e: { currentTarget: WalkNode }) => void)?.({ currentTarget: trigger });
  });
  await flush();
}

let roots: { unmount: () => void }[] = [];

async function mountPage(props: Record<string, unknown> = {}) {
  installFakeDom();
  // Десктоп (шаг G): список живёт в PanelZone/PanelShell — нужен стаб среды:
  // rAF (анимация панели), ResizeObserver (замеры высот), DOMRect (якоря меню),
  // documentElement (правая зона пишет CSS-переменные FAB)
  const g = globalThis as Record<string, unknown>;
  const win = g.window as Record<string, unknown> | undefined;
  if (win) { win.innerWidth = 1280; win.innerHeight = 800; }
  if (typeof g.requestAnimationFrame !== 'function') {
    g.requestAnimationFrame = (cb: (t: number) => void) => { cb(0); return 1; };
    g.cancelAnimationFrame = () => {};
  }
  if (typeof g.ResizeObserver !== 'function') {
    g.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  }
  if (typeof g.DOMRect !== 'function') {
    g.DOMRect = class DOMRect {
      x: number; y: number; width: number; height: number;
      left: number; top: number; right: number; bottom: number;
      constructor(x = 0, y = 0, w = 0, h = 0) {
        this.x = x; this.y = y; this.width = w; this.height = h;
        this.left = x; this.top = y; this.right = x + w; this.bottom = y + h;
      }
    };
  }
  const doc = g.document as { documentElement?: unknown } | undefined;
  if (doc && doc.documentElement == null) {
    doc.documentElement = { style: { setProperty: () => {}, removeProperty: () => {} } };
  }
  const m = mount(createElement(SpecialtiesStudioPage, props));
  roots.push(m.root);
  await flush();
  const container = m.container as unknown as WalkNode;
  // Тесты не зависят от дефолтной открытости панели (мутация «свернуть по
  // дефолту» краснит РОВНО кейс c1 в SpecialtiesRail): панель закрыта —
  // открываем её кнопкой рельса. Мобильная ветка без рельса — no-op
  if (!findNodeByAttr(container as never, 'aria-label', 'Каталог специальностей')) {
    const railBtn = findNodeByAttr(container as never, 'aria-label', 'Специальности');
    if (railBtn) {
      await act(async () => {
        (reactProps(railBtn as never)?.onClick as () => void)?.();
      });
      await flush();
    }
  }
  return { container };
}

// Кнопка с текстом подписи: в fakeDom поиска по тексту нет — обход дерева
function findByText(from: WalkNode, text: string): WalkNode | null {
  let hit: WalkNode | null = null;
  const walk = (x: WalkNode) => {
    if (hit) return;
    if (x.nodeType === 1) {
      if (x.nodeName === 'BUTTON' && allText(x).includes(text)) { hit = x; return; }
      for (const c of x.childNodes) walk(c);
    }
  };
  walk(from);
  return hit;
}

beforeEach(() => {
  uiRef.isMobile = false;
  uiRef.role = 'admin';
  hm.personas = [];
  vi.mocked(api.specialties.list).mockReset();
});
afterEach(() => {
  // Размонтируем: порталы редактора (document.body) не видны следующему тесту
  for (const r of roots) act(() => { r.unmount(); });
  roots = [];
  uninstallFakeDom();
});

describe('SpecialtiesStudioPage · каталог', () => {
  it('список: встроенные и свои, без «Не задана»', async () => {
    vi.mocked(api.specialties.list).mockResolvedValue(LIST as never);
    const { container } = await mountPage();
    const keys = rows(container).map(rowKey);
    expect(keys).toEqual(['designer', 'myEditor']);
  });

  it('поиск по подписи срезает список; пустая выдача — empty-state', async () => {
    vi.mocked(api.specialties.list).mockResolvedValue(LIST as never);
    const { container } = await mountPage();
    // Десктоп (шаг G): поле поиска живёт в зоне под шапкой панели и открывается
    // иконкой лупы в шапке
    const trigger = findNodeByAttr(container as never, 'aria-label', 'Поиск по специальностям');
    expect(trigger, 'нет иконки поиска').toBeTruthy();
    await click(trigger!);
    // Внутренний input TextField берёт значение из события: e.target.value
    const search = allInputs(container).find(i => i.getAttribute('aria-label') === 'Найти специальность');
    expect(search).toBeDefined();
    const typeQuery = async (v: string) => {
      await act(async () => {
        (reactProps(search as never)?.onChange as (e: { target: { value: string } }) => void)({ target: { value: v } });
      });
    };
    await typeQuery('редактор');
    expect(rows(container).map(rowKey)).toEqual(['myEditor']);
    await typeQuery('нет такой');
    expect(rows(container)).toHaveLength(0);
    expect(allText(container)).toContain('Ничего не найдено');
  });

  it('фильтр «Свои» оставляет только записи реестра; своя строка помечена базой', async () => {
    vi.mocked(api.specialties.list).mockResolvedValue(LIST as never);
    const { container } = await mountPage();
    await openFilter(container);
    await click(collect('studio-filter-custom', bodyRoot())[0]);
    expect(rows(container).map(rowKey)).toEqual(['myEditor']);
    expect(allText(container)).toContain('Своя · база «Дизайнер»');
    await openFilter(container);
    await click(collect('studio-filter-all', bodyRoot())[0]);
    expect(rows(container)).toHaveLength(2);
  });

  it('ошибка загрузки: empty-state с текстом ошибки', async () => {
    vi.mocked(api.specialties.list).mockRejectedValue(new Error('Сервер недоступен'));
    const { container } = await mountPage();
    expect(allText(container)).toContain('Сервер недоступен');
  });

  // Остаток 3e17a8a0 (возврат QA-2, п.2): кнопка создания в каталоге — только
  // админу (тот же админ-гейт, что у «Редактировать роль»); клик отдаёт хосту
  it('админ видит кнопку создания, не-админу — нет; клик → хост', async () => {
    vi.mocked(api.specialties.list).mockResolvedValue(LIST as never);
    const onCreateSpecialty = vi.fn();
    const { container } = await mountPage({ onCreateSpecialty });
    // Десктоп (шаг G): «+» — иконка 24 в закреплённом слоте шапки; якорь
    // studio-create-button несёт обёртка, клик зовёт кнопку внутри
    expect(collect('studio-create-button', container), 'кнопка создания не видна админу').toHaveLength(1);
    const plus = findNodeByAttr(container as never, 'aria-label', 'Новая специальность');
    expect(plus, 'иконка «+» не найдена').toBeTruthy();
    await click(plus!);
    expect(onCreateSpecialty, 'клик не позвал хост').toHaveBeenCalledTimes(1);

    uiRef.role = 'user';
    const second = await mountPage();
    expect(collect('studio-create-button', second.container), 'кнопка создания видна не-админу').toHaveLength(0);
  });
});

describe('SpecialtiesStudioPage · визитка и права', () => {
  it('выбор строки открывает карточку: подпись, описание, факты, ?v= у лица', async () => {
    vi.mocked(api.specialties.list).mockResolvedValue(LIST as never);
    const { container } = await mountPage();
    await click(rows(container).find(r => rowKey(r) === 'designer')!);
    expect(allText(container)).toContain('Дизайнер');
    expect(allText(container)).toContain('Делает макеты');
    // Переопределение из каталога: лицо по ?v=avatar-7.jpg и факт «Своя»
    expect(imgSrcs(container).some(s => s.includes('v=avatar-7.jpg'))).toBe(true);
    expect(allText(container)).toContain('Своя (админ-переопределение)');
  });

  it('админ видит камеру и кнопку «Изменить картинку»; не-админу — ни того, ни другого', async () => {
    vi.mocked(api.specialties.list).mockResolvedValue(LIST as never);
    const { container } = await mountPage();
    await click(rows(container).find(r => rowKey(r) === 'designer')!);
    expect(findNodeByAttr(container as never, 'data-testid', 'avatar-camera')).not.toBeNull();
    expect(findNodeByAttr(container as never, 'data-testid', 'avatar-edit-button')).not.toBeNull();

    uiRef.role = 'user';
    const second = await mountPage();
    await click(rows(second.container).find(r => rowKey(r) === 'designer')!);
    expect(findNodeByAttr(second.container as never, 'data-testid', 'avatar-camera')).toBeNull();
    expect(findNodeByAttr(second.container as never, 'data-testid', 'avatar-edit-button')).toBeNull();
  });

  it('камера админа открывает редактор аватара', async () => {
    vi.mocked(api.specialties.list).mockResolvedValue(LIST as never);
    const { container } = await mountPage();
    await click(rows(container).find(r => rowKey(r) === 'designer')!);
    await click(collect('avatar-camera', container)[0]);
    // Контент редактора — портал Modal: ищем от document.body
    const body = bodyRoot();
    expect(findNodeByAttr(body as never, 'data-testid', 'avatar-upload')).not.toBeNull();
    expect(findNodeByAttr(body as never, 'data-testid', 'avatar-reset')).not.toBeNull();
    expect(allText(body)).toContain('Текущий вариант');
  });
});

// Шаг H (М2): экран-список и «Назад» ушли — старт это обзор раздела,
// запись открывается из выдвижного ящика (портал в body) и закрывает его
describe('SpecialtiesStudioPage · мобильная раскладка', () => {
  it('≤600px: карман и обзор; выбор строки открывает карточку и закрывает ящик', async () => {
    uiRef.isMobile = true;
    vi.mocked(api.specialties.list).mockResolvedValue(LIST as never);
    const { container } = await mountPage();
    // Старт — обзор раздела, без карточки «Выберите специальность»
    expect(allText(container)).toContain('Ваши специальности');
    expect(allText(container)).toContain('Недавние');
    expect(allText(container), 'карточка «Выберите специальность» вернулась')
      .not.toContain('Выберите специальность');
    expect(findNodeByAttr(container as never, 'data-testid', 'studio-back')).toBeNull();

    // Карман каталога: строка 48 под шапкой хаба
    const pocket = findNodeByAttr(container as never, 'aria-label', 'Открыть каталог специальностей');
    expect(pocket, 'кнопки-«кармана» нет').not.toBeNull();
    await click(pocket!);

    // Ящик — портал в document.body: строки каталога внутри него
    const body = bodyRoot();
    const dialog = findNodeByAttr(body as never, 'aria-label', 'Каталог специальностей');
    expect(dialog, 'ящик не открылся').not.toBeNull();
    const drawerRows = rows(dialog!);
    expect(drawerRows.length).toBe(2);

    // Выбор строки: карточка открывается сразу, ящик закрывается
    await click(drawerRows.find(r => rowKey(r) === 'designer')!);
    expect(findNodeByAttr(container as never, 'aria-label', 'Карточка специальности')).not.toBeNull();
    expect(allText(container)).toContain('Дизайнер');
    expect(findNodeByAttr(body as never, 'aria-label', 'Каталог специальностей'),
      'ящик не закрылся после выбора').toBeNull();

    // Возврат к обзору — строка «Обзор» ящика
    await click(pocket!);
    const dialog2 = findNodeByAttr(body as never, 'aria-label', 'Каталог специальностей')!;
    const home = findNodeByAttr(dialog2 as never, 'aria-label', 'Обзор');
    expect(home, 'строки «Обзор» в ящике нет').not.toBeNull();
    await click(home!);
    expect(allText(container)).toContain('Ваши специальности');
    expect(findNodeByAttr(body as never, 'aria-label', 'Каталог специальностей')).toBeNull();
  });
});

// Вердикт 2b2205d7, п.2: карточка роли несёт вкладки, список тех, кто работает
// по роли, и вход в общую правку (прежняя карточка знала только картинку)
describe('SpecialtiesStudioPage · карточка роли (вердикт 2b2205d7, п.2)', () => {
  it('вкладка «Умения» показывает типовой профиль привязок; «Профиль» — сведения', async () => {
    vi.mocked(api.specialties.list).mockResolvedValue(LIST as never);
    const { container } = await mountPage();
    await click(rows(container).find(r => rowKey(r) === 'designer')!);
    expect(findNodeByAttr(container as never, 'data-testid', 'bindings-block-stub'),
      'блок умений виден на вкладке «Профиль»').toBeNull();
    expect(allText(container)).toContain('Своя (админ-переопределение)');
    await click(findByText(container, 'Умения')!);
    expect(findNodeByAttr(container as never, 'data-testid', 'bindings-block-stub')).not.toBeNull();
    expect(allText(container), 'сведения видны под вкладкой «Умения»').not.toContain('Своя (админ-переопределение)');
    await click(findByText(container, 'Профиль')!);
    expect(allText(container)).toContain('Своя (админ-переопределение)');
  });

  it('наследники: срез содержит только персон с эффективным ключом роли', async () => {
    hm.personas = [
      { id: 'p1', name: 'Светлана', specialtyKey: 'designer' },
      { id: 'p2', name: 'Лев', specialtyKey: 'myEditor' },
      { id: 'p3', name: 'Ольга' },
    ];
    vi.mocked(api.specialties.list).mockResolvedValue(LIST as never);
    const { container } = await mountPage();
    await click(rows(container).find(r => rowKey(r) === 'designer')!);
    const slice = findNodeByAttr(container as never, 'data-testid', 'people-slice-stub');
    expect(slice, 'списка наследников нет').not.toBeNull();
    expect(slice?.getAttribute('data-count'), 'фильтр по ключу не сработал').toBe('1');
    expect(slice?.getAttribute('data-role')).toBe('designer');
  });

  it('без персон по роли — честная подсказка, а не пустой срез', async () => {
    vi.mocked(api.specialties.list).mockResolvedValue(LIST as never);
    const { container } = await mountPage();
    await click(rows(container).find(r => rowKey(r) === 'designer')!);
    expect(findNodeByAttr(container as never, 'data-testid', 'people-slice-stub')).toBeNull();
    expect(allText(container)).toContain('Пока никто не работает по этой роли.');
  });

  it('админ: «Редактировать роль» зовёт хост с ключом; не-админу кнопки нет', async () => {
    vi.mocked(api.specialties.list).mockResolvedValue(LIST as never);
    const onEditRole = vi.fn();
    const { container } = await mountPage({ onEditRole });
    await click(rows(container).find(r => rowKey(r) === 'designer')!);
    const editBtn = findNodeByAttr(container as never, 'data-testid', 'role-edit-button');
    expect(editBtn, 'входа в общую правку нет').not.toBeNull();
    await click(editBtn!);
    expect(onEditRole).toHaveBeenCalledWith('designer');

    uiRef.role = 'user';
    const second = await mountPage();
    await click(rows(second.container).find(r => rowKey(r) === 'designer')!);
    expect(findNodeByAttr(second.container as never, 'data-testid', 'role-edit-button'),
      'кнопка правки видна не-админу').toBeNull();
  });
});

// Все input-узлы поддерева (поле поиска ищется по aria-label)
function allInputs(from: WalkNode): WalkNode[] {
  const out: WalkNode[] = [];
  const walk = (x: WalkNode) => {
    if (x.nodeType === 1 && x.nodeName === 'INPUT') out.push(x);
    for (const c of x.childNodes) walk(c);
  };
  walk(from);
  return out;
}

// Все src картинок поддерева
function imgSrcs(from: WalkNode): string[] {
  return collectImages(from).map(i => i.getAttribute('src') ?? '');
}

function collectImages(from: WalkNode): WalkNode[] {
  const out: WalkNode[] = [];
  const walk = (x: WalkNode) => {
    if (x.nodeType === 1 && x.nodeName === 'IMG') out.push(x);
    for (const c of x.childNodes) walk(c);
  };
  walk(from);
  return out;
}
// ——— Шапка студии: вход в ГЛОБАЛЬНУЮ панель «Процессы фичи» (задача 98ae1ccf) ———
// После переезда #/specialties на студию (832bb45be) панель осиротела; строка
// шапки (макет workflow-entry-v1) возвращает вход: кнопка только у админа,
// открывает широкое окно с панелью. Портал Modal — в document.body.
describe('SpecialtiesStudioPage · шапка: «Процессы фичи»', () => {
  it('админ: кнопка в шапке открывает глобальную панель за один клик', async () => {
    vi.mocked(api.specialties.list).mockResolvedValue(LIST as never);
    const { container } = await mountPage();
    const btn = findNodeByAttr(container as never, 'data-testid', 'studio-workflows-button');
    expect(btn, 'в шапке студии нет кнопки «Процессы фичи»').toBeTruthy();
    await click(btn!);
    expect(collect('admin-panel-stub', bodyRoot())).toHaveLength(1);
  });

  it('не-админ: кнопки «Процессы фичи» нет — панель админская', async () => {
    uiRef.role = 'user';
    vi.mocked(api.specialties.list).mockResolvedValue(LIST as never);
    const { container } = await mountPage();
    expect(
      findNodeByAttr(container as never, 'data-testid', 'studio-workflows-button'),
      'кнопка видна не-админу',
    ).toBeNull();
    expect(allText(container)).not.toContain('Процессы фичи');
  });

  it('мобильная ветка: строка шапки с кнопкой на месте (гейт админа тот же)', async () => {
    uiRef.isMobile = true;
    vi.mocked(api.specialties.list).mockResolvedValue(LIST as never);
    const { container } = await mountPage();
    const btn = findNodeByAttr(container as never, 'data-testid', 'studio-workflows-button');
    expect(btn, 'на мобиле кнопки «Процессы фичи» нет').toBeTruthy();
    await click(btn!);
    expect(collect('admin-panel-stub', bodyRoot())).toHaveLength(1);
  });

  // Финал Н1 (вердикт 1cf94d0d): на мобиле заголовок «Специальности» в строке
  // студии дублировал шапку хаба (MobileToolbarHeader несёт то же слово).
  // Точный текст «Специальности» в мобильном старте — подпись-карман
  // (имя области, дефолт «Специальности»); заголовок titleRow был вторым.
  // У не-админа строка не рисуется вовсе — счётчик тот же, кнопки нет, и
  // пустой полосы с фоном и рамкой тоже: её проверяет якорь studio-title-row
  // (минор 1 дельты 1d218b94 — текстовый счётчик пустую полосу не ловит).
  it('мобильная ветка: заголовок «Специальности» рисуется один раз — без дубля в строке шапки', async () => {
    uiRef.isMobile = true;
    vi.mocked(api.specialties.list).mockResolvedValue(LIST as never);
    const sheetTitles = (c: WalkNode) =>
      textNodes(c as never).filter(t => t.trim() === 'Специальности').length;
    const { container } = await mountPage();
    expect(sheetTitles(container), 'заголовок продублирован в строке шапки (Н1)').toBe(1);
    // Якорь жив у админа — иначе проверка его отсутствия ниже пустая
    expect(
      findNodeByAttr(container as never, 'data-testid', 'studio-title-row'),
      'у админа на мобиле строка шапки студии пропала',
    ).toBeTruthy();

    uiRef.role = 'user';
    const second = await mountPage();
    expect(sheetTitles(second.container), 'у не-админа строка исчезла, карман на месте').toBe(1);
    expect(
      findNodeByAttr(second.container as never, 'data-testid', 'studio-title-row'),
      'у не-админа на мобиле рисуется пустая полоса шапки — null-гейт не работает',
    ).toBeNull();
    expect(
      findNodeByAttr(second.container as never, 'data-testid', 'studio-workflows-button'),
      'кнопка видна не-админу',
    ).toBeNull();
  });
});
