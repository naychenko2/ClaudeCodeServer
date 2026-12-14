// Шаг H волны personas-rail (макет М2 docs/mockups/personas-rail/proposal.md):
// выдвижной ящик каталога на мобиле — общий CatalogDrawer (оболочка ui/SideDrawer),
// строка-«карман» 48 под шапкой хаба, старт-обзор раздела, шторка действий
// MobileSheet (те же действия, что меню десктопа, шаги F и G). Покрыто:
// — c1: у студии нет собственного заголовка — ноль [data-mobile-toolbar] и ноль
//   <header> в её дереве (единственный владелец заголовка маршрута — шапка хаба
//   MobileToolbarHeader, её атрибут сторожит ui/mobileTargets.test; в дереве
//   студии счётчик обязан быть нулевым), нет studio-back и «Назад к списку».
//   Мутация «вернуть собственный ряд студии» → краснеют кейсы маршрутов;
// — c2: выбор строки закрывает ящик и открывает запись (имя — в кармане),
//   Esc и тап по затемнению закрывают; старт-обзор без «Выберите специальность».
//   Мутация «не закрывать ящик после выбора» → краснеет кейс выбора;
// — c3: долгое нажатие — шторка действий, отпускание запись не открывает
//   (подавление клика после long-press в ListRow); два быстрых тапа — побеждает
//   последний. Мутация «снять подавление клика» → краснеет кейс долгого нажатия;
// — геометрия М2: ширина «экран − 48» (312 на 360, 342 на 390), шапка 56,
//   крестик 40 «Закрыть каталог», строка 56, «⋮» 40;
// — И1: права шторки — как в F и G (матрица canPersona / isAdmin): у читателя
//   проекта и не-админа «⋮» нет вовсе. Мутация «снять проверку права» →
//   краснеет кейс читателя.
//
// Окружение — fakeDom: порталы SideDrawer/MobileSheet живут в document.body,
// все диалоги ищем от тела. Долгое нажатие: vi.useFakeTimers ДО installFakeDom —
// окно fakeDom берёт window.setTimeout при установке, и таймер ListRow обязан
// быть поддельным.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';

const m = vi.hoisted(() => ({
  personasCreate: vi.fn(),
  personasUpdate: vi.fn(),
  specialtiesList: vi.fn(),
  specialtiesCreateCustom: vi.fn(),
  specialtiesUpdateCustom: vi.fn(),
  specialtiesDeleteCustom: vi.fn(),
  toast: vi.fn(),
  navPush: vi.fn(),
  bump: vi.fn(),
  mobile: false,
  width: 360,
  role: 'admin' as string,
  specialtyCatalog: [] as { key: string; label: string }[],
  personas: [] as Record<string, unknown>[],
  projects: [] as Record<string, unknown>[],
}));

vi.mock('../../../../lib/api', () => ({
  api: {
    personas: {
      create: m.personasCreate, update: m.personasUpdate, remove: vi.fn(async () => undefined),
      createChat: vi.fn(), makeDefault: vi.fn(), avatarUrl: () => null,
    },
    chats: { createGroup: vi.fn() },
    projects: { backgroundTileUrl: () => null },
    specialties: {
      list: m.specialtiesList,
      createCustom: m.specialtiesCreateCustom,
      updateCustom: m.specialtiesUpdateCustom,
      deleteCustom: m.specialtiesDeleteCustom,
    },
  },
}));
vi.mock('../../../../lib/personas', () => ({
  usePersonas: () => m.personas,
  ensurePersonasLoaded: () => Promise.resolve(),
  bumpPersonas: m.bump,
  personaInitials: (name: string) => name.slice(0, 2).toUpperCase(),
}));
vi.mock('../../../../lib/defaultPersona', () => ({
  useMe: () => ({ role: m.role, loaded: true, defaultPersonaId: null, userId: 'me' }),
}));
vi.mock('../../../../lib/breakpoints', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../../lib/breakpoints')>();
  return { ...orig, useIsMobile: () => m.mobile, useWindowWidth: () => m.width };
});
vi.mock('../../../../lib/toast', () => ({ showToast: m.toast }));
vi.mock('../../../../lib/nav', () => ({ navPush: m.navPush, getNav: () => null }));
vi.mock('../../../../lib/specialties', () => ({
  getPromptSectionsCatalog: () => null,
  loadPromptSectionsCatalog: async () => null,
  roleColorKey: (c: { color?: string } | null | undefined) => c?.color || 'brown',
  roleAvatarUrl: (k: string) => `/assets/specialties/${k}.jpg`,
  roleIconName: (c: { icon?: string } | null | undefined) => c?.icon || 'circle',
  specialtyOf: (p: { specialtyKey?: string | null; specialty?: string | null }) =>
    p.specialtyKey ?? p.specialty ?? 'none',
  specialtyLabel: (catalog: { key: string; label: string }[] | null, key: string) =>
    catalog?.find(e => e.key === key)?.label ?? key,
  useSpecialtyCatalog: () => m.specialtyCatalog,
}));
vi.mock('../../../../features/projects/useAllProjects', () => ({ useAllProjects: () => m.projects }));
vi.mock('../../../../features/personas/personasActivity', () => ({
  usePersonasActivity: () => ({ items: [], loading: false }),
}));
vi.mock('../../../../features/personas/PersonaActivityFeed', () => ({ PersonaActivityFeed: () => null }));
vi.mock('../../wizard', () => ({ PersonaWizard: () => null }));
vi.mock('../../../../features/personas/TeamCommandCenter', () => ({ makeLead: () => Promise.resolve() }));
vi.mock('../../../../features/workflowTemplates/WorkflowTemplatesEditor', () => ({ WorkflowTemplatesEditor: () => null }));
vi.mock('../../../../features/tasks/NewTaskDialog', () => ({ NewTaskDialog: () => null }));
// Аватар строки: файл не нужен, мок экономит импорт картинок
vi.mock('../../../../components/personas/PersonaAvatar', () => ({ PersonaAvatar: () => null }));
// Диалог удаления — заглушка с колбэками (как в PersonasRail.actions.test)
vi.mock('../../../../features/personas/DeletePersonaDialog', async () => {
  const { createElement: ce } = await import('react');
  return {
    DeletePersonaDialog: (p: { persona: { id: string }; onDeleted: () => void; onCancel: () => void }) =>
      ce('div', { 'data-testid': 'delete-dialog', 'data-persona': p.persona.id },
        ce('button', { 'data-testid': 'delete-confirm', onClick: p.onDeleted }, 'Удалить'),
        ce('button', { 'data-testid': 'delete-cancel', onClick: p.onCancel }, 'Отмена')),
  };
});
vi.mock('../../../../components/specialties/RoleBindingsBlock', () => ({
  RoleBindingsBlock: () => createElement('div', { 'data-testid': 'bindings-block-stub' }),
}));
vi.mock('../../../../components/specialties/RolePeopleSlice', () => ({
  RolePeopleSlice: () => createElement('div', { 'data-testid': 'people-slice-stub' }),
}));
vi.mock('../../../specialties/SpecialtyAvatarStudio', () => ({
  SpecialtyAvatarStudio: () => null,
}));
vi.mock('../../../specialties/specialtyAvatarApi', () => ({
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

const { installFakeDom, mount, reactProps, findNodeByAttr, textNodes, uninstallFakeDom } =
  await import('../../../../components/chat/__tests__/fakeDom');
const { PersonasStudio } = await import('../../index');
const { SpecialtiesStudioPage } = await import('../../../specialties/SpecialtiesStudioPage');
const { CatalogDrawer } = await import('../CatalogDrawer');
const { ListRow } = await import('../../../../components/ui/ListRow');

type WalkNode = {
  nodeType: number;
  nodeName: string;
  childNodes: WalkNode[];
  getAttribute(n: string): string | null;
  style: Record<string, string>;
};

const bodyRoot = (): WalkNode =>
  (globalThis as unknown as { document: { body: WalkNode } }).document.body;

function allText(node: WalkNode): string {
  return textNodes(node as never).join('');
}

// Все элемент-узлы поддерева по условию
function collect(from: WalkNode, pred: (n: WalkNode) => boolean): WalkNode[] {
  const out: WalkNode[] = [];
  const walk = (x: WalkNode) => {
    if (x.nodeType === 1) {
      if (pred(x)) out.push(x);
      for (const c of x.childNodes) walk(c);
    }
  };
  walk(from);
  return out;
}

const countByAttr = (from: WalkNode, attr: string, value: string): number =>
  collect(from, n => n.getAttribute(attr) === value).length;

const buttons = (from: WalkNode): WalkNode[] => collect(from, n => n.nodeName === 'BUTTON');

function buttonByText(from: WalkNode, text: string): WalkNode | null {
  return buttons(from).find(b => allText(b).trim() === text) ?? null;
}

// Пункт с hint-пометкой (F2, Del): текст кнопки = подпись + hint
function buttonByTextStart(from: WalkNode, text: string): WalkNode | null {
  return buttons(from).find(b => allText(b).trim().startsWith(text)) ?? null;
}

// Строки каталога персон: обёртка [data-persona-id]
const personaRowsIn = (from: WalkNode): WalkNode[] =>
  collect(from, n => n.getAttribute('data-persona-id') != null);

// Внутренний list-row обёртки строки (клик-обработчик живёт на примитиве)
const listRowOf = (wrap: WalkNode): WalkNode | null =>
  collect(wrap, n => n.getAttribute('data-testid') === 'list-row')[0] ?? null;

// Кнопка «⋮» строки (зона list-row-menu); null — строка read-only (И1)
const menuButtonOf = (wrap: WalkNode): WalkNode | null => {
  const zone = collect(wrap, n => n.getAttribute('data-testid') === 'list-row-menu')[0];
  return zone ? buttons(zone)[0] ?? null : null;
};

// Якоря диалогов-порталов
const dialogByLabel = (label: string): WalkNode | null =>
  findNodeByAttr(bodyRoot() as never, 'aria-label', label);

const styleOf = (n: WalkNode): Record<string, string> =>
  (n as unknown as { style: Record<string, string> }).style;

async function flush() {
  await act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); });
}

async function clickNode(node: WalkNode) {
  const onClick = reactProps(node as never)?.onClick as
    ((e?: unknown) => void) | undefined;
  expect(onClick, 'у узла нет onClick').toBeTruthy();
  await act(async () => {
    onClick?.({ currentTarget: node, stopPropagation: () => {}, preventDefault: () => {} });
  });
  await flush();
}

// Клик по строке каталога: у обёртки клика нет — зовём внутренний list-row
async function clickRow(wrap: WalkNode) {
  const row = listRowOf(wrap);
  expect(row, 'внутренней строки нет').toBeTruthy();
  await clickNode(row!);
}

// Esc: обработчик SideDrawer висит на document (capture) — зовём слушатели
// напрямую: у fakeDom своя система событий document, dispatchEvent у неё нет
function pressEscape() {
  const doc = globalThis as unknown as {
    document: { listeners?: Record<string, Set<unknown>> };
  };
  const handlers = [...(doc.document.listeners?.keydown ?? new Set())];
  for (const h of handlers) {
    (h as (e: Record<string, unknown>) => void)({
      key: 'Escape', defaultPrevented: false,
      preventDefault: () => {}, stopPropagation: () => {},
    });
  }
}

function stubEnv(width: number) {
  const g = globalThis as Record<string, unknown>;
  const win = g.window as Record<string, unknown>;
  win.innerWidth = width;
  win.innerHeight = 800;
  m.width = width;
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
}

type Persona = Record<string, unknown> & { id: string };

function mkPersona(id: string, over: Record<string, unknown> = {}): Persona {
  return {
    id, ownerId: 'me', name: 'Имя', handle: id, scope: 'global',
    avatar: { kind: 'initials' }, memoryEnabled: true,
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    ...over,
  } as Persona;
}

const G1 = mkPersona('g1', { name: 'Ольга', role: 'Ассистент', handle: 'olga' });
const G2 = mkPersona('g2', { name: 'Лев', role: 'Наставник', handle: 'lev' });

const OWNER = { id: 'pr1', name: 'Мастерская', myRole: 'owner' };
const READER = { id: 'pr1', name: 'Мастерская', myRole: 'reader' };

// Каталог, как его отдаёт GET /api/specialties
const LIST = [
  { key: 'none', label: 'Без специальности', executorFamily: false, template: null },
  {
    key: 'designer', label: 'Дизайнер', description: 'Делает макеты',
    executorFamily: false, template: null, icon: 'pen', color: 'blue',
  },
  {
    key: 'myEditor', label: 'Мой редактор', description: 'Своя запись реестра',
    executorFamily: false, template: null, custom: true, base: 'designer',
  },
];

let roots: { unmount: () => void }[] = [];

beforeEach(() => {
  m.personasCreate.mockReset();
  m.personasUpdate.mockReset();
  m.specialtiesList.mockReset();
  m.specialtiesCreateCustom.mockReset();
  m.specialtiesUpdateCustom.mockReset();
  m.specialtiesDeleteCustom.mockReset();
  m.toast.mockReset();
  m.navPush.mockReset();
  m.bump.mockReset();
  m.personasCreate.mockResolvedValue(undefined);
  m.personasUpdate.mockResolvedValue(undefined);
  m.specialtiesCreateCustom.mockResolvedValue(undefined);
  m.mobile = true;
  m.role = 'admin';
  m.specialtyCatalog = [];
  m.projects = [];
  m.personas = [G1, G2];
});

afterEach(() => {
  for (const r of roots) act(() => { r.unmount(); });
  roots = [];
  uninstallFakeDom();
});

// ——— Юнит: геометрия ящика М2 ———

describe('H · ящик каталога: геометрия М2', () => {
  async function mountDrawer(width: number) {
    installFakeDom();
    stubEnv(width);
    const mounted = mount(createElement(CatalogDrawer, {
      onClose: () => {},
      ariaLabel: 'Каталог персон',
      title: 'Персоны',
      searchPlaceholder: 'Роль, имя или адрес…',
      query: '',
      onQueryChange: () => {},
      rows: [{
        key: 'r1',
        name: 'Тестовая персона',
        render: (open: () => void, sheetOpen: boolean) => createElement(ListRow, {
          isMobile: true, name: 'Тестовая персона', subtitle: 'роль',
          menuOpen: sheetOpen, ariaLabel: 'Персона: Тест',
          onOpen: () => {}, onMenuOpen: open,
        }),
      }],
    }));
    roots.push(mounted.root);
    await flush();
    // Диалог — портал в document.body
    return findNodeByAttr(bodyRoot() as never, 'aria-label', 'Каталог персон');
  }

  it('ширина «экран − 48»: 312 на 360 и 342 на 390; role=dialog с aria-label', async () => {
    const d360 = await mountDrawer(360);
    expect(d360, 'диалог не найден').toBeTruthy();
    expect(d360!.getAttribute('role'), 'у ящика нет role=dialog').toBe('dialog');
    expect(styleOf(d360!).width).toBe('312px');
    for (const r of roots) act(() => { r.unmount(); });
    roots = [];
    const d390 = await mountDrawer(390);
    expect(styleOf(d390!).width).toBe('342px');
  });

  it('шапка 56, крестик 40 «Закрыть каталог», строка 56, «⋮» 40', async () => {
    const dialog = await mountDrawer(360);
    // Шапка — первый ребёнок диалога: высота 56 (TB.heightMobile)
    const header = dialog!.childNodes.find(n => n.nodeType === 1);
    expect(header, 'шапки нет').toBeTruthy();
    expect(styleOf(header as WalkNode).height).toBe('56px');
    // Крестик: тач-цель 40
    const close = findNodeByAttr(dialog as never, 'aria-label', 'Закрыть каталог');
    expect(close, 'крестика «Закрыть каталог» нет').toBeTruthy();
    expect(styleOf(close!).width).toBe('40px');
    // Строка: минимальная высота 56 (ROW_MIN_H_MOBILE)
    const row = collect(bodyRoot(), n => n.getAttribute('data-testid') === 'list-row')[0];
    expect(row, 'строки нет').toBeTruthy();
    expect(styleOf(row!).minHeight).toBe('56px');
    // «⋮»: тач-цель 40
    const zone = collect(bodyRoot(), n => n.getAttribute('data-testid') === 'list-row-menu')[0];
    expect(zone, 'зоны «⋮» нет').toBeTruthy();
    expect(styleOf(buttons(zone!)[0]).width).toBe('40px');
  });

  it('тап по затемнению и Esc зовут onClose', async () => {
    installFakeDom();
    stubEnv(360);
    let closes = 0;
    const mounted = mount(createElement(CatalogDrawer, {
      onClose: () => { closes += 1; },
      ariaLabel: 'Каталог персон', title: 'Персоны',
      searchPlaceholder: 'Поиск', query: '', onQueryChange: () => {},
      rows: [],
    }));
    roots.push(mounted.root);
    await flush();
    // Тап по затемнению (полоска слева от ящика): onPointerDown на корне
    const backdrop = findNodeByAttr(bodyRoot() as never, 'data-testid', 'side-drawer-backdrop');
    expect(backdrop, 'затемнения нет').toBeTruthy();
    await act(async () => {
      (reactProps(backdrop as never)?.onPointerDown as (e: unknown) => void)?.({
        target: backdrop, currentTarget: backdrop,
      });
    });
    await flush();
    expect(closes, 'тап по затемнению не позвал onClose').toBe(1);
    // Esc через стек слоёв SideDrawer
    pressEscape();
    await flush();
    expect(closes, 'Esc не позвал onClose').toBe(2);
  });
});

// ——— c1: маршрут /#/personas ———

describe('H · /#/personas: инвариант заголовка и старт (c1)', () => {
  async function mountStudio(over: Record<string, unknown> = {}, personas: Persona[] = [G1, G2]) {
    installFakeDom();
    stubEnv(360);
    m.personas = personas;
    const mounted = mount(createElement(PersonasStudio, {
      project: OWNER, initialArea: 'global', ...over,
    }));
    roots.push(mounted.root);
    await flush();
    return mounted.container as unknown as WalkNode;
  }

  const openPocket = async (container: WalkNode) => {
    const pocket = findNodeByAttr(container as never, 'aria-label', 'Открыть каталог персон');
    expect(pocket, 'кнопки-«кармана» нет').toBeTruthy();
    await clickNode(pocket!);
    return pocket!;
  };

  it('у студии нет своей шапки: ноль [data-mobile-toolbar], ноль <header>, нет studio-back', async () => {
    const container = await mountStudio();
    // Единственный заголовок маршрута — шапка хаба (MobileToolbarHeader,
    // её data-mobile-toolbar сторожит ui/mobileTargets.test); студия не дублирует
    expect(countByAttr(container, 'data-mobile-toolbar', 'true'),
      'студия нарисовала собственный заголовок — И3 нарушен').toBe(0);
    expect(collect(container, n => n.nodeName === 'HEADER'),
      'у студии появился <header> — второй заголовок').toHaveLength(0);
    expect(findNodeByAttr(container as never, 'data-testid', 'studio-back'),
      'якорь studio-back жив на мобиле').toBeNull();
    expect(findNodeByAttr(container as never, 'aria-label', 'Назад к списку'),
      '«Назад к списку» осталось').toBeNull();
  });

  it('кнопка-«карман» 40 в строке 48; справа «+» 40 зовёт мастер', async () => {
    const container = await mountStudio();
    const pocket = findNodeByAttr(container as never, 'aria-label', 'Открыть каталог персон');
    expect(pocket, 'кнопки-«кармана» нет').toBeTruthy();
    expect(styleOf(pocket!).height).toBe('40px');
    const bar = (pocket as unknown as { parentElement: WalkNode }).parentElement;
    expect(styleOf(bar).height).toBe('48px');
    // «+» — тач-цель 40, клик открывает мастер создания (портал Modal в body)
    const plus = findNodeByAttr(container as never, 'aria-label', 'Новая персона');
    expect(plus, '«+» в строке экрана нет').toBeTruthy();
    expect(styleOf(plus!).width).toBe('40px');
    await clickNode(plus!);
    expect(allText(bodyRoot())).toContain('Новая персона');
  });

  it('старт без выбранной записи — обзор раздела: сводка, «Недавние», без «Выберите специальность»', async () => {
    m.specialtyCatalog = [
      { key: 'designer', label: 'Дизайнер' },
      { key: 'planner', label: 'Планировщик' },
    ];
    const container = await mountStudio();
    const text = allText(container);
    expect(text).toContain('Ваши персоны');
    expect(text).toContain('глобальных');
    expect(text).toContain('Недавние');
    expect(text).toContain('Роли не закрыты');
    expect(text, 'карточка «Выберите специальность» вернулась').not.toContain('Выберите специальность');
  });

  it('выбор строки закрывает ящик и открывает запись; имя — в кармане (c2)', async () => {
    const container = await mountStudio();
    await openPocket(container);
    const dialog = dialogByLabel('Каталог персон');
    expect(dialog, 'ящик не открылся').toBeTruthy();
    const row = personaRowsIn(dialog!)[0];
    expect(row, 'строк каталога нет').toBeTruthy();
    await clickRow(row);
    // Запись открыта: визитка на месте
    expect(allText(container)).toContain('Разделы персоны');
    // Ящик закрыт
    expect(dialogByLabel('Каталог персон'), 'ящик не закрылся после выбора').toBeNull();
    // Имя записи — в кармане
    expect(allText(findNodeByAttr(container as never, 'aria-label', 'Открыть каталог персон')!))
      .toContain('Ольга');
  });

  it('Esc закрывает ящик; крестик «Закрыть каталог» закрывает', async () => {
    const container = await mountStudio();
    await openPocket(container);
    expect(dialogByLabel('Каталог персон'), 'ящик не открылся').toBeTruthy();
    pressEscape();
    await flush();
    expect(dialogByLabel('Каталог персон'), 'Esc не закрыл ящик').toBeNull();
    await openPocket(container);
    const close = findNodeByAttr(bodyRoot() as never, 'aria-label', 'Закрыть каталог');
    expect(close, 'крестика нет').toBeTruthy();
    await clickNode(close!);
    expect(dialogByLabel('Каталог персон'), 'крестик не закрыл ящик').toBeNull();
  });
});

// ——— c3: конкурентность жестов ———

describe('H · конкурентность (c3)', () => {
  // Долгое нажатие живёт на таймере ListRow: поддельные таймеры ДО установки
  // fakeDom (окно берёт window.setTimeout при установке)
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  async function mountWithDrawer() {
    installFakeDom();
    stubEnv(360);
    const mounted = mount(createElement(PersonasStudio, {
      project: OWNER, initialArea: 'global',
    }));
    roots.push(mounted.root);
    await flush();
    const container = mounted.container as unknown as WalkNode;
    await clickNode(findNodeByAttr(container as never, 'aria-label', 'Открыть каталог персон')!);
    const dialog = dialogByLabel('Каталог персон');
    expect(dialog, 'ящик не открылся').toBeTruthy();
    return { container, dialog: dialog! };
  }

  it('долгое нажатие открыло шторку — отпускание запись не открывает', async () => {
    const { container, dialog } = await mountWithDrawer();
    const listRow = listRowOf(personaRowsIn(dialog)[0])!;
    // Долгое нажатие: touchstart + 500 мс
    await act(async () => {
      (reactProps(listRow as never)?.onTouchStart as (e: Record<string, unknown>) => void)?.({
        touches: [{ clientX: 10, clientY: 10 }], currentTarget: listRow,
      });
    });
    await act(async () => { vi.advanceTimersByTime(600); });
    // Шторка действий открыта (у админа — полный набор F)
    expect(buttonByText(bodyRoot(), 'Дублировать'), 'шторка не открылась').toBeTruthy();
    // Отпускание + клик: запись НЕ открывается (подавление клика после long-press)
    await act(async () => {
      (reactProps(listRow as never)?.onTouchEnd as () => void)?.();
    });
    await clickNode(listRow);
    expect(allText(container), 'отпускание после долгого нажатия открыло запись')
      .not.toContain('Разделы персоны');
  });

  it('два быстрых тапа по разным строкам — побеждает последний', async () => {
    const { container, dialog } = await mountWithDrawer();
    const rows = personaRowsIn(dialog);
    expect(rows).toHaveLength(2);
    const rowA = listRowOf(rows[0])!;
    const rowB = listRowOf(rows[1])!;
    // Оба тапа прихватаны до перерисовки — устаревший ответ не побеждает
    await act(async () => {
      (reactProps(rowA as never)?.onClick as () => void)?.();
      (reactProps(rowB as never)?.onClick as () => void)?.();
    });
    await flush();
    const pocket = findNodeByAttr(container as never, 'aria-label', 'Открыть каталог персон')!;
    // Побеждает последняя строка («Лев»): имя в кармане, ящик закрыт
    expect(allText(pocket)).toContain('Лев');
    expect(allText(pocket), 'карман показывает не последнюю строку').not.toContain('Ольга');
    expect(dialogByLabel('Каталог персон'), 'ящик не закрылся').toBeNull();
  });
});

// ——— хвост H, К5: фокус шторки действий ———

describe('H · К5: шторка действий возвращает фокус на «⋮»', () => {
  const activeElement = (): unknown =>
    (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement;

  async function mountStudioWithDrawer() {
    installFakeDom();
    stubEnv(360);
    const mounted = mount(createElement(PersonasStudio, {
      project: OWNER, initialArea: 'global',
    }));
    roots.push(mounted.root);
    await flush();
    const container = mounted.container as unknown as WalkNode;
    await clickNode(findNodeByAttr(container as never, 'aria-label', 'Открыть каталог персон')!);
    const dialog = dialogByLabel('Каталог персон')!;
    const row = personaRowsIn(dialog)[0];
    // Клавиатурный путь: Tab по строке включает «⋮» (подсказка :focus-visible,
    // гард К1) — фокус на кнопке в этой сцене легитимен
    const listRow = listRowOf(row)!;
    (listRow as unknown as { focusVisible: boolean }).focusVisible = true;
    await act(async () => {
      (reactProps(listRow as never)?.onFocus as (e: Record<string, unknown>) => void)?.({
        target: listRow, currentTarget: listRow,
      });
    });
    await flush();
    const trigger = menuButtonOf(row)!;
    expect(reactProps(trigger as never)?.disabled, '«⋮» не включилась от фокуса строки').toBeFalsy();
    return { container, trigger };
  }

  // Мутация «убрать opener.focus() из closeSheet» красит РОВНО этот кейс:
  // в момент закрытия фокус ВНУТРИ шторки, её узлы размонтированы — без
  // возврата activeElement остаётся на удалённом пункте (в браузере это
  // сброс в body), а не на «⋮»
  it('Esc закрывает шторку — фокус возвращается на «⋮»', async () => {
    const { trigger } = await mountStudioWithDrawer();
    trigger.focus();
    expect(activeElement()).toBe(trigger);
    await clickNode(trigger);
    expect(dialogByLabel('Действия: Ассистент (Ольга)'), 'шторка не открылась').toBeTruthy();
    // Фокус — внутри шторки (тап по пункту в браузере фокусит кнопку)
    buttonByText(bodyRoot(), 'Дублировать')!.focus();
    pressEscape();
    await flush();
    expect(dialogByLabel('Действия: Ассистент (Ольга)'), 'Esc не закрыл шторку').toBeNull();
    expect(activeElement(), 'после Esc фокус не вернулся на «⋮»').toBe(trigger);
  });

  it('после выбора пункта фокус на «⋮» и действие выполнено', async () => {
    const { trigger } = await mountStudioWithDrawer();
    trigger.focus();
    await clickNode(trigger);
    // Пункт под фокусом: выбор размонтирует шторку — возврат обязателен
    const item = buttonByText(bodyRoot(), 'Дублировать')!;
    item.focus();
    await clickNode(item);
    expect(dialogByLabel('Действия: Ассистент (Ольга)'), 'шторка не закрылась после выбора').toBeNull();
    expect(m.personasCreate).toHaveBeenCalledTimes(1);
    expect(activeElement(), 'после выбора фокус не вернулся на «⋮»').toBe(trigger);
  });

  // Дефект 3165961c (мышиный указатель на 360): после Esc/крестика фокус
  // уходил в body — при указателе с наведением коммит гасил «⋮» (disabled
  // на фокусированной кнопке браузер сбрасывает в body). Теперь focusin
  // от focus() в зоне ListRow держит кнопку включённой.
  it('мышный путь: Esc из шторки — «⋮» остаётся включённой, фокус не падает в body', async () => {
    installFakeDom();
    stubEnv(360);
    const mounted = mount(createElement(PersonasStudio, {
      project: OWNER, initialArea: 'global',
    }));
    roots.push(mounted.root);
    await flush();
    const container = mounted.container as unknown as WalkNode;
    await clickNode(findNodeByAttr(container as never, 'aria-label', 'Открыть каталог персон')!);
    const dialog = dialogByLabel('Каталог персон')!;
    const row = personaRowsIn(dialog)[0];
    const listRow = listRowOf(row)!;
    // Мышь на строке: «⋮» проявилась (hover, гард К1)
    await act(async () => {
      (reactProps(listRow as never)?.onMouseEnter as () => void)?.();
    });
    await flush();
    const trigger = menuButtonOf(row)!;
    expect(reactProps(trigger as never)?.disabled, '«⋮» не включилась от наведения').toBeFalsy();
    await clickNode(trigger);
    expect(dialogByLabel('Действия: Ассистент (Ольга)'), 'шторка не открылась').toBeTruthy();
    // Оверлей шторки накрыл строку — мышь ушла с неё
    await act(async () => {
      (reactProps(listRow as never)?.onMouseLeave as () => void)?.();
    });
    await flush();
    const item = buttonByText(bodyRoot(), 'Дублировать')!;
    item.focus();
    pressEscape();
    // Браузер: closeSheet зовёт opener.focus(), и focus() диспатчит focusin
    // в зону «⋮». fakeDom событий от focus() не шлёт — воспроизводим вызовом
    // обработчика зоны (тот же приём, что у клавиатурного пути выше)
    trigger.focus();
    const zone = collect(row, n => n.getAttribute('data-testid') === 'list-row-menu')[0]!;
    await act(async () => {
      (reactProps(zone as never)?.onFocus as (e: Record<string, unknown>) => void)?.({
        target: trigger, currentTarget: zone,
      });
    });
    await flush();
    expect(dialogByLabel('Действия: Ассистент (Ольга)'), 'Esc не закрыл шторку').toBeNull();
    expect(activeElement(), 'после Esc фокус не вернулся на «⋮»').toBe(trigger);
    expect(
      reactProps(trigger as never)?.disabled,
      'включённая «⋮» стала disabled — в браузере фокус упал бы в body (3165961c)',
    ).toBeFalsy();
  });
});

// ——— И1: права шторки (F, G) ———

describe('H · И1: права действий в ящике', () => {
  it('читатель проекта: «⋮» у строки нет — шторка не открывается', async () => {
    installFakeDom();
    stubEnv(360);
    m.projects = [READER];
    const reader = mkPersona('rp1', { name: 'Светлана', role: 'Дизайнер', scope: 'project', projectId: 'pr1' });
    m.personas = [reader];
    const mounted = mount(createElement(PersonasStudio, {
      project: READER, initialArea: 'team',
    }));
    roots.push(mounted.root);
    await flush();
    const container = mounted.container as unknown as WalkNode;
    await clickNode(findNodeByAttr(container as never, 'aria-label', 'Открыть каталог персон')!);
    const dialog = dialogByLabel('Каталог персон')!;
    const row = personaRowsIn(dialog).find(r => r.getAttribute('data-persona-id') === 'rp1');
    expect(row, 'строка не нарисована').toBeTruthy();
    expect(menuButtonOf(row!), '«⋮» рисуется читателю — И1 нарушен').toBeNull();
  });

  it('шторка строки: дублирование зовёт api, удаление — диалог', async () => {
    installFakeDom();
    stubEnv(360);
    const mounted = mount(createElement(PersonasStudio, {
      project: OWNER, initialArea: 'global',
    }));
    roots.push(mounted.root);
    await flush();
    const container = mounted.container as unknown as WalkNode;
    await clickNode(findNodeByAttr(container as never, 'aria-label', 'Открыть каталог персон')!);
    const dialog = dialogByLabel('Каталог персон')!;
    // Шторка: полный набор десктопного меню (F)
    await clickNode(menuButtonOf(personaRowsIn(dialog)[0])!);
    expect(buttonByText(bodyRoot(), 'Новая персона')).toBeTruthy();
    expect(buttonByText(bodyRoot(), 'Дублировать')).toBeTruthy();
    expect(buttonByTextStart(bodyRoot(), 'Переименовать')).toBeTruthy();
    expect(buttonByTextStart(bodyRoot(), 'Удалить…')).toBeTruthy();
    // Дублирование: запрос с копией
    await clickNode(buttonByText(bodyRoot(), 'Дублировать')!);
    expect(m.personasCreate).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Ассистент (Ольга) (копия)', scope: 'global',
    }));
    // Удаление: диалог с персоной (шторка после выбора закрылась)
    await clickNode(menuButtonOf(personaRowsIn(dialog)[0])!);
    await clickNode(buttonByTextStart(bodyRoot(), 'Удалить…')!);
    const dlg = findNodeByAttr(container as never, 'data-testid', 'delete-dialog');
    expect(dlg, 'диалог удаления не открылся').toBeTruthy();
    expect(dlg!.getAttribute('data-persona')).toBe('g1');
  });

  it('ошибка API — тост, rejection наружу не уходит', async () => {
    m.personasCreate.mockRejectedValue(new Error('имя занято'));
    installFakeDom();
    stubEnv(360);
    const mounted = mount(createElement(PersonasStudio, {
      project: OWNER, initialArea: 'global',
    }));
    roots.push(mounted.root);
    await flush();
    const container = mounted.container as unknown as WalkNode;
    await clickNode(findNodeByAttr(container as never, 'aria-label', 'Открыть каталог персон')!);
    const dialog = dialogByLabel('Каталог персон')!;
    await clickNode(menuButtonOf(personaRowsIn(dialog)[0])!);
    await clickNode(buttonByText(bodyRoot(), 'Дублировать')!);
    expect(m.toast).toHaveBeenCalledWith('Персоны', 'имя занято');
  });
});

// ——— «Показать ещё» и поиск в ящике ———

describe('H · окно строк и поиск ящика', () => {
  it('10 персон: 8 строк и «Показать ещё 2»; клик — 10 строк', async () => {
    installFakeDom();
    stubEnv(360);
    const many = Array.from({ length: 10 }, (_, i) =>
      mkPersona(`p${i + 1}`, { name: `Персона ${i + 1}`, role: 'Ассистент' }));
    m.personas = many;
    const mounted = mount(createElement(PersonasStudio, {
      project: OWNER, initialArea: 'global',
    }));
    roots.push(mounted.root);
    await flush();
    const container = mounted.container as unknown as WalkNode;
    await clickNode(findNodeByAttr(container as never, 'aria-label', 'Открыть каталог персон')!);
    const dialog = dialogByLabel('Каталог персон')!;
    expect(personaRowsIn(dialog), 'первая порция не 8 строк').toHaveLength(8);
    const more = buttons(dialog).find(b => allText(b).trim().startsWith('Показать ещё'));
    expect(more, 'кнопки «Показать ещё» нет').toBeTruthy();
    expect(allText(more!).trim()).toBe('Показать ещё 2');
    await clickNode(more!);
    expect(personaRowsIn(dialogByLabel('Каталог персон')!), 'клик не раскрыл остаток').toHaveLength(10);
  });

  it('поиск в ящике режет каталог на лету', async () => {
    installFakeDom();
    stubEnv(360);
    const mounted = mount(createElement(PersonasStudio, {
      project: OWNER, initialArea: 'global',
    }));
    roots.push(mounted.root);
    await flush();
    const container = mounted.container as unknown as WalkNode;
    await clickNode(findNodeByAttr(container as never, 'aria-label', 'Открыть каталог персон')!);
    const dialog = dialogByLabel('Каталог персон')!;
    const input = collect(dialog, n => n.nodeName === 'INPUT')[0];
    expect(input, 'поля поиска в ящике нет').toBeTruthy();
    await act(async () => {
      (reactProps(input as never)?.onChange as (e: { target: { value: string } }) => void)?.({ target: { value: 'лев' } });
    });
    await flush();
    const rows = personaRowsIn(dialogByLabel('Каталог персон')!);
    expect(rows, 'поиск не отфильтровал каталог').toHaveLength(1);
    expect(rows[0].getAttribute('data-persona-id')).toBe('g2');
  });
});

// ——— маршрут /#/specialties ———

describe('H · /#/specialties: карман, обзор, чипы (c1, c2)', () => {
  async function mountSpec(props: Record<string, unknown> = {}) {
    installFakeDom();
    stubEnv(360);
    m.specialtiesList.mockResolvedValue(LIST as never);
    const mounted = mount(createElement(SpecialtiesStudioPage, props));
    roots.push(mounted.root);
    await flush();
    return mounted.container as unknown as WalkNode;
  }

  const pocketOf = (container: WalkNode): WalkNode => {
    const pocket = findNodeByAttr(container as never, 'aria-label', 'Открыть каталог специальностей');
    expect(pocket, 'кнопки-«кармана» нет').toBeTruthy();
    return pocket!;
  };

  const specRows = (dialog: WalkNode): WalkNode[] =>
    collect(dialog, n => n.getAttribute('data-testid') === 'specialty-row');

  it('у студии нет своей шапки и studio-back; карман и «+» на месте', async () => {
    const container = await mountSpec();
    expect(countByAttr(container, 'data-mobile-toolbar', 'true')).toBe(0);
    expect(collect(container, n => n.nodeName === 'HEADER')).toHaveLength(0);
    expect(findNodeByAttr(container as never, 'data-testid', 'studio-back')).toBeNull();
    pocketOf(container);
    expect(findNodeByAttr(container as never, 'aria-label', 'Новая специальность')).toBeTruthy();
  });

  it('старт — обзор раздела: сводка, «Недавние», без «Выберите специальность» (c2)', async () => {
    const container = await mountSpec();
    const text = allText(container);
    expect(text).toContain('Ваши специальности');
    expect(text).toContain('Недавние');
    expect(text).toContain('встроенных');
    expect(text, 'карточка «Выберите специальность» вернулась').not.toContain('Выберите специальность');
  });

  it('чипы Все / Встроенные / Свои: состояние filter не режет список без индикатора', async () => {
    const container = await mountSpec();
    await clickNode(pocketOf(container));
    const dialog = dialogByLabel('Каталог специальностей')!;
    const chip = (v: string) =>
      collect(dialog, n => n.getAttribute('data-testid') === `studio-filter-${v}`)[0];
    expect(chip('all'), 'чипа «Все» нет').toBeTruthy();
    expect(chip('builtin'), 'чипа «Встроенные» нет').toBeTruthy();
    expect(chip('custom'), 'чипа «Свои» нет').toBeTruthy();
    // Чип «Встроенные» оставляет только встроенные записи и сам активен
    await clickNode(chip('builtin')!);
    const rows = specRows(dialogByLabel('Каталог специальностей')!);
    expect(rows.map(r => r.getAttribute('data-key'))).toEqual(['designer']);
    const builtinChip = collect(dialogByLabel('Каталог специальностей')!,
      n => n.getAttribute('data-testid') === 'studio-filter-builtin')[0];
    expect(builtinChip.getAttribute('aria-pressed')).toBe('true');
  });

  it('выбор строки закрывает ящик и открывает карточку; возврат — «Обзор» ящика', async () => {
    const container = await mountSpec();
    const pocket = pocketOf(container);
    await clickNode(pocket);
    const dialog = dialogByLabel('Каталог специальностей')!;
    const rows = specRows(dialog);
    expect(rows).toHaveLength(2);
    await clickNode(listRowOf(rows.find(r => r.getAttribute('data-key') === 'designer')!)!);
    // Карточка открыта, ящик закрыт, имя — в кармане
    expect(findNodeByAttr(container as never, 'aria-label', 'Карточка специальности'),
      'карточка не открылась').toBeTruthy();
    expect(allText(pocket)).toContain('Дизайнер');
    // Возврат к обзору: строка «Обзор» ящика снимает выбор
    await clickNode(pocket);
    const dialog2 = dialogByLabel('Каталог специальностей')!;
    const home = collect(dialog2, n => n.getAttribute('aria-label') === 'Обзор')[0];
    expect(home, 'строки «Обзор» в ящике нет').toBeTruthy();
    await clickNode(listRowOf(home)!);
    expect(allText(container)).toContain('Ваши специальности');
    expect(dialogByLabel('Каталог специальностей'), 'ящик не закрылся').toBeNull();
  });

  it('шторка записей: у встроенной — подзаголовок и выключенные пункты; своя — дублирование зовёт api', async () => {
    const container = await mountSpec();
    await clickNode(pocketOf(container));
    const dialog = dialogByLabel('Каталог специальностей')!;
    const rows = specRows(dialog);
    // Встроенная: шторка с подзаголовком и выключенными переименованием/удалением (И1, G)
    await clickNode(menuButtonOf(rows.find(r => r.getAttribute('data-key') === 'designer')!)!);
    expect(allText(bodyRoot())).toContain('Встроенная специальность');
    const rename = buttonByTextStart(bodyRoot(), 'Переименовать');
    expect(rename, 'пункта «Переименовать» нет').toBeTruthy();
    expect(rename!.getAttribute('aria-disabled'), 'выключенный пункт не помечен').toBe('true');
    expect(buttonByTextStart(bodyRoot(), 'Удалить…')!.getAttribute('aria-disabled')).toBe('true');
    // Своя запись: «Дублировать» зовёт createCustom
    await clickNode(menuButtonOf(rows.find(r => r.getAttribute('data-key') === 'myEditor')!)!);
    expect(buttonByText(bodyRoot(), 'Дублировать'), 'у своей нет «Дублировать»').toBeTruthy();
    await clickNode(buttonByText(bodyRoot(), 'Дублировать')!);
    expect(m.specialtiesCreateCustom).toHaveBeenCalledTimes(1);
    expect(m.specialtiesCreateCustom.mock.calls[0][0]).toContain('myEditor-copy');
    void container;
  });

  it('не-админ: «⋮» нет, «+» нет, шторка не открывается', async () => {
    m.role = 'user';
    const container = await mountSpec();
    expect(findNodeByAttr(container as never, 'aria-label', 'Новая специальность'),
      '«+» виден не-админу').toBeNull();
    await clickNode(pocketOf(container));
    const rows = specRows(dialogByLabel('Каталог специальностей')!);
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(menuButtonOf(r), '«⋮» рисуется не-админу — И1 нарушен').toBeNull();
    }
  });
});