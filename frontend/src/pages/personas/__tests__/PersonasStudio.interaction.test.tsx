// Клики студии: выбор персоны открывает её визитку, переход к специальности
// уходит маршрутом, «Поговорить» создаёт чат и отдаёт его интеграции.
// Окружение node: фейк-DOM (createRoot + act), атрибутный поиск узлов.
//
// Мутации, на которых кейсы краснеют:
// — PersonaRow перестаёт звать onOpen (клик не открывает профиль);
// — строка «Специальность» теряет переход к разделу специальностей;
// — «Поговорить» перестаёт создавать чат персоны;
// — у мобильного старта centerBody снят гейт activeTab === 'overview'
//   («Активность»/«Память» ящика не открывают ленту и память);
// — у centerBody снята ветка team без проекта (вместо EmptyState — обзор).
import { act, createElement } from 'react';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Persona, Project } from '../../../types';

const m = vi.hoisted(() => ({
  personas: [] as Persona[],
  me: { defaultPersonaId: null as string | null, userId: 'me', role: 'admin' },
  projects: [] as Project[],
  activity: [] as unknown[],
  createChat: vi.fn(),
  navPush: vi.fn(),
  mobile: false,
  width: 1280,
}));

vi.mock('../../../lib/personas', () => ({
  usePersonas: () => m.personas,
  ensurePersonasLoaded: () => Promise.resolve(),
  bumpPersonas: () => {},
  personaInitials: (name: string) => name.slice(0, 2).toUpperCase(),
}));
vi.mock('../../../lib/defaultPersona', () => ({ useMe: () => m.me }));
vi.mock('../../../features/projects/useAllProjects', () => ({ useAllProjects: () => m.projects }));
vi.mock('../../../lib/breakpoints', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/breakpoints')>();
  return { ...orig, useIsMobile: () => m.mobile, useWindowWidth: () => m.width };
});
vi.mock('../../../features/personas/personasActivity', () => ({
  usePersonasActivity: () => ({ items: m.activity, loading: false }),
}));
// Маркеры веток-представлений (доработка H, К3): кейсы ящика проверяют, что
// строка «Активность» ведёт в ленту, а «Память» — в TeamMemoryView
vi.mock('../../../features/personas/PersonaActivityFeed', () => ({
  PersonaActivityFeed: () => createElement('div', { 'data-testid': 'activity-feed' }),
}));
vi.mock('../team/TeamMemoryView', () => ({
  TeamMemoryView: () => createElement('div', { 'data-testid': 'team-memory' }),
}));
vi.mock('../wizard', () => ({ PersonaWizard: () => null }));
vi.mock('../../../features/personas/TeamCommandCenter', () => ({ makeLead: () => Promise.resolve() }));
vi.mock('../../../features/workflowTemplates/WorkflowTemplatesEditor', () => ({ WorkflowTemplatesEditor: () => null }));
vi.mock('../../../features/tasks/NewTaskDialog', () => ({ NewTaskDialog: () => null }));
vi.mock('../../../lib/nav', () => ({ navPush: m.navPush, getNav: () => null }));
vi.mock('../../../lib/api', () => ({
  api: {
    personas: {
      createChat: m.createChat,
      makeDefault: vi.fn(),
      avatarUrl: () => null,
    },
    chats: { createGroup: vi.fn() },
    // CanvasBackdrop спрашивает тайл фона проекта; в тесте фона нет
    projects: { backgroundTileUrl: () => null },
    // Визитка спрашивает каталог специальностей: пустой список, без сети
    specialties: { list: async () => [] },
  },
}));

const { installFakeDom, uninstallFakeDom, mount, findNodeByAttr, reactProps, textNodes } =
  await import('../../../components/chat/__tests__/fakeDom');

// Среда рельса (шаг F): панель на PanelZone монтирует PanelShell с rAF-анимацией
// и Zone пишет CSS-переменные в documentElement — стабы как у SpecialtiesRail.test
function stubRailEnvironment() {
  const g = globalThis as Record<string, unknown>;
  if (typeof g.requestAnimationFrame !== 'function') {
    g.requestAnimationFrame = (cb: (t: number) => void) => { cb(0); return 1; };
    g.cancelAnimationFrame = () => {};
  }
  if (typeof g.ResizeObserver !== 'function') {
    g.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  }
  const doc = g.document as { documentElement?: unknown } | undefined;
  if (doc && doc.documentElement == null) {
    doc.documentElement = { style: { setProperty: () => {}, removeProperty: () => {} } };
  }
  const win = g.window as Record<string, unknown> | undefined;
  if (win) { win.innerWidth = 1280; win.innerHeight = 800; }
}

const { PersonasStudio } = await import('../index');

const textOf = (container: unknown): string =>
  (textNodes(container as never) as string[]).join('');

function persona(over: Partial<Persona> & Pick<Persona, 'id'>): Persona {
  return {
    ownerId: 'me', name: 'Имя', handle: over.id, scope: 'global',
    avatar: { kind: 'initials' }, memoryEnabled: true,
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    ...over,
  } as Persona;
}

const PROJECT = {
  id: 'p1', name: 'Мастерская', rootPath: '/p/m',
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  defaultPersonaId: 't1', mcpServersOn: [],
} as Project;

const T1 = persona({
  id: 't1', role: 'Дизайнер', name: 'Светлана', handle: 'sveta', scope: 'project',
  projectId: 'p1', specialtyKey: 'designer',
});

// Клик по узлу. Строка каталога — обёртка [data-persona-id] (шаг F): клик-обработчик
// живёт на внутреннем [data-testid="list-row"] примитива — если у узла нет onClick,
// клик уходит внутрь (в браузере так же: тап приходит в координатах строки-ребёнка)
const click = (node: { getAttribute: (n: string) => string | null } | null) => {
  let target = node;
  let props = target ? reactProps(target as never) : null;
  if (target && !props?.onClick) {
    const inner = findNodeByAttr(target as never, 'data-testid', 'list-row');
    if (inner) { target = inner; props = reactProps(inner as never); }
  }
  const onClick = props?.onClick as (() => void) | undefined;
  if (!onClick) throw new Error('у узла нет onClick');
  act(() => { onClick(); });
};

// Esc ящика: слушатель SideDrawer висит на document — зовём его напрямую
// (у fakeDom своей системы событий document, dispatchEvent у неё нет;
// образец — CatalogDrawer.test)
const pressEscape = () => {
  const doc = globalThis as unknown as {
    document: { listeners?: Record<string, Set<unknown>> };
  };
  const handlers = [...(doc.document.listeners?.keydown ?? new Set())];
  act(() => {
    for (const h of handlers) {
      (h as (e: Record<string, unknown>) => void)({
        key: 'Escape', defaultPrevented: false,
        preventDefault: () => {}, stopPropagation: () => {},
      });
    }
  });
};

describe('клики студии', () => {
  beforeAll(() => { installFakeDom(); stubRailEnvironment(); });
  afterAll(() => { uninstallFakeDom(); });
  beforeEach(() => {
    m.personas = [T1];
    m.projects = [PROJECT];
    m.me = { defaultPersonaId: null, userId: 'me', role: 'admin' };
    m.activity = [];
    m.createChat.mockReset();
    m.navPush.mockReset();
    m.mobile = false;
    m.width = 1280;
  });

  it('клик по персоне открывает визитку с разделами', () => {
    const { root, container } = mount(
      <PersonasStudio project={PROJECT} initialArea="team" />);
    const row = findNodeByAttr(container, 'data-persona-id', 't1');
    expect(row).not.toBeNull();
    click(row);
    expect(textOf(container)).toContain('Разделы персоны');
    expect(textOf(container)).toContain('Специальность');
    act(() => root.unmount());
  });

  it('«Специальность» ведёт в свой раздел по ключу роли', () => {
    const { root, container } = mount(
      <PersonasStudio project={PROJECT} initialArea="team" initialPersonaId="t1" />);
    click(findNodeByAttr(container, 'data-testid', 'profile-specialty'));
    expect(m.navPush).toHaveBeenCalledWith({ screen: 'specialties', specialty: 'designer' });
    act(() => root.unmount());
  });

  // Шаг H (М2): экран-список и «Назад к списку» ушли — старт это обзор
  // раздела, запись открывается из выдвижного ящика и закрывает его
  it('мобильная раскладка: карман и обзор; строка из ящика открывает запись', () => {
    m.mobile = true;
    m.width = 360;
    const { root, container } = mount(<PersonasStudio project={PROJECT} initialArea="team" />);
    // Старт — обзор раздела (область команды с проектом), не список
    expect(textOf(container)).toContain('Команда «Мастерская»');
    expect(textOf(container)).not.toContain('Назад к списку');
    // Карман каталога в строке 48
    const pocket = findNodeByAttr(container, 'aria-label', 'Открыть каталог персон');
    expect(pocket).not.toBeNull();

    click(pocket!);
    // Ящик — портал в document.body
    const body = (globalThis as unknown as { document: { body: unknown } }).document.body;
    const dialog = findNodeByAttr(body as never, 'aria-label', 'Каталог персон');
    expect(dialog, 'ящик не открылся').not.toBeNull();
    const row = findNodeByAttr(dialog as never, 'data-persona-id', 't1');
    expect(row, 'строка каталога не нарисована').not.toBeNull();
    click(row!);

    // Запись открыта сразу, ящик закрыт, имя — в кармане
    expect(textOf(container)).toContain('Разделы персоны');
    expect(findNodeByAttr(body as never, 'aria-label', 'Каталог персон')).toBeNull();
    expect(textOf(pocket!)).toContain('Светлана');
    act(() => root.unmount());
  });

  // Доработка H, К3: вкладки-представления на мобиле живут строками ящика —
  // «Активность» открывает ленту, «Память» (team при проекте) — память команды,
  // «Обзор» возвращает в обзор раздела
  it('ящик ведёт в представления: «Активность» — лента, «Память» — память, «Обзор» возвращает', () => {
    m.mobile = true;
    m.width = 360;
    const { root, container } = mount(<PersonasStudio project={PROJECT} initialArea="team" />);
    const body = (globalThis as unknown as { document: { body: unknown } }).document.body;
    const pocket = findNodeByAttr(container, 'aria-label', 'Открыть каталог персон');
    expect(pocket).not.toBeNull();
    // Старт — обзор команды
    expect(textOf(container)).toContain('Команда «Мастерская»');

    // «Активность» — лента, ящик закрыт
    click(pocket!);
    const actRow = findNodeByAttr(
      findNodeByAttr(body as never, 'aria-label', 'Каталог персон') as never,
      'aria-label', 'Активность');
    expect(actRow, 'строка «Активность» не нарисована в ящике').not.toBeNull();
    click(actRow!);
    expect(findNodeByAttr(body as never, 'aria-label', 'Каталог персон')).toBeNull();
    expect(findNodeByAttr(container, 'data-testid', 'activity-feed'), 'лента не открылась').not.toBeNull();

    // «Память» — TeamMemoryView
    click(pocket!);
    const memRow = findNodeByAttr(
      findNodeByAttr(body as never, 'aria-label', 'Каталог персон') as never,
      'aria-label', 'Память');
    expect(memRow, 'строка «Память» не нарисована в ящике').not.toBeNull();
    click(memRow!);
    expect(findNodeByAttr(container, 'data-testid', 'team-memory'), 'память не открылась').not.toBeNull();
    expect(findNodeByAttr(container, 'data-testid', 'activity-feed')).toBeNull();

    // «Обзор» возвращает в обзор раздела
    click(pocket!);
    const homeRow = findNodeByAttr(
      findNodeByAttr(body as never, 'aria-label', 'Каталог персон') as never,
      'aria-label', 'Обзор');
    expect(homeRow, 'строка «Обзор» не нарисована в ящике').not.toBeNull();
    click(homeRow!);
    expect(textOf(container)).toContain('Команда «Мастерская»');
    expect(findNodeByAttr(container, 'data-testid', 'team-memory')).toBeNull();
    act(() => root.unmount());
  });

  // Доработка H, К3: та же строка в глобальной области ведёт в глобальную
  // ленту; «Память» у global нет — вкладка не существует
  it('ящик глобальной области: «Активность» открывает ленту, «Память» нет', () => {
    m.mobile = true;
    m.width = 360;
    const { root, container } = mount(<PersonasStudio initialArea="global" />);
    const body = (globalThis as unknown as { document: { body: unknown } }).document.body;
    const pocket = findNodeByAttr(container, 'aria-label', 'Открыть каталог персон');
    click(pocket!);
    const actRow = findNodeByAttr(
      findNodeByAttr(body as never, 'aria-label', 'Каталог персон') as never,
      'aria-label', 'Активность');
    expect(actRow).not.toBeNull();
    click(actRow!);
    expect(findNodeByAttr(container, 'data-testid', 'activity-feed')).not.toBeNull();
    // В глобальной области строки «Память» нет
    click(pocket!);
    const drawer = findNodeByAttr(body as never, 'aria-label', 'Каталог персон');
    expect(findNodeByAttr(drawer as never, 'aria-label', 'Память')).toBeNull();
    act(() => root.unmount());
  });

  // Хвост уборки H (покрытие П3): выбор персоны из ящика при открытой ленте —
  // визитка (ветка selected) подменяет ленту, ящик закрывается
  it('персона из ящика при открытой ленте: визитка подменяет ленту', () => {
    m.mobile = true;
    m.width = 360;
    const { root, container } = mount(<PersonasStudio project={PROJECT} initialArea="team" />);
    const body = (globalThis as unknown as { document: { body: unknown } }).document.body;
    const pocket = findNodeByAttr(container, 'aria-label', 'Открыть каталог персон');
    // Лента открыта через ящик
    click(pocket!);
    click(findNodeByAttr(
      findNodeByAttr(body as never, 'aria-label', 'Каталог персон') as never,
      'aria-label', 'Активность')!);
    expect(findNodeByAttr(container, 'data-testid', 'activity-feed'), 'лента не открылась').not.toBeNull();
    // Персона из ящика
    click(pocket!);
    const dialog = findNodeByAttr(body as never, 'aria-label', 'Каталог персон');
    expect(dialog, 'ящик не открылся').not.toBeNull();
    click(findNodeByAttr(dialog as never, 'data-persona-id', 't1')!);
    // Визитка на месте, лента вытеснена (ветка selected раньше гейта ленты),
    // ящик закрыт
    expect(textOf(container)).toContain('Разделы персоны');
    expect(findNodeByAttr(container, 'data-testid', 'activity-feed'),
      'визитка не вытеснила ленту').toBeNull();
    expect(findNodeByAttr(body as never, 'aria-label', 'Каталог персон'), 'ящик не закрылся').toBeNull();
    act(() => root.unmount());
  });

  // Хвост уборки H (порядок строк): view-строки ящика team идут как вкладки
  // десктопа — «Обзор, Память, Активность». Мутация «переставить Память после
  // Активности» красит РОВНО этот кейс
  it('ящик team: порядок view-строк «Обзор, Память, Активность»', () => {
    m.mobile = true;
    m.width = 360;
    const { root, container } = mount(<PersonasStudio project={PROJECT} initialArea="team" />);
    const body = (globalThis as unknown as { document: { body: unknown } }).document.body;
    click(findNodeByAttr(container, 'aria-label', 'Открыть каталог персон')!);
    const dialog = findNodeByAttr(body as never, 'aria-label', 'Каталог персон');
    expect(dialog, 'ящик не открылся').not.toBeNull();
    // View-строки в документном порядке (персоны отброшены — у них другие aria-label)
    const order: string[] = [];
    const walk = (n: unknown) => {
      const node = n as {
        nodeType?: number; getAttribute?: (a: string) => string | null; childNodes?: unknown[];
      };
      if (node.nodeType !== 1) return;
      const label = node.getAttribute?.('aria-label');
      if (label === 'Обзор' || label === 'Память' || label === 'Активность') order.push(label);
      for (const c of node.childNodes ?? []) walk(c);
    };
    walk(dialog);
    expect(order, 'порядок view-строк расходится с вкладками десктопа')
      .toEqual(['Обзор', 'Память', 'Активность']);
    act(() => root.unmount());
  });

  // Хвост уборки H (покрытие П3): Esc ящика при открытой ленте — закрывается
  // только ящик, вкладка ленты не сбрасывается
  it('Esc при открытой ленте закрывает ящик, лента сохраняется', () => {
    m.mobile = true;
    m.width = 360;
    const { root, container } = mount(<PersonasStudio project={PROJECT} initialArea="team" />);
    const body = (globalThis as unknown as { document: { body: unknown } }).document.body;
    const pocket = findNodeByAttr(container, 'aria-label', 'Открыть каталог персон');
    click(pocket!);
    click(findNodeByAttr(
      findNodeByAttr(body as never, 'aria-label', 'Каталог персон') as never,
      'aria-label', 'Активность')!);
    expect(findNodeByAttr(container, 'data-testid', 'activity-feed'), 'лента не открылась').not.toBeNull();
    // Ящик открыт поверх ленты — Esc снимает только его
    click(pocket!);
    expect(findNodeByAttr(body as never, 'aria-label', 'Каталог персон'), 'ящик не открылся').not.toBeNull();
    pressEscape();
    expect(findNodeByAttr(body as never, 'aria-label', 'Каталог персон'), 'Esc не закрыл ящик').toBeNull();
    expect(findNodeByAttr(container, 'data-testid', 'activity-feed'),
      'Esc сбросил вкладку ленты').not.toBeNull();
    act(() => root.unmount());
  });

  // Доработка H, К4: команда без проекта не открывается и на мобиле — тот же
  // EmptyState, что на десктопе, а не обзор с глобальными данными
  it('мобил, team без проекта — «Команда открывается в проекте»', () => {
    m.mobile = true;
    m.width = 360;
    const { root, container } = mount(<PersonasStudio initialArea="team" />);
    expect(textOf(container)).toContain('Команда открывается в проекте');
    expect(textOf(container)).not.toContain('Ваши персоны');
    act(() => root.unmount());
  });

  it('пустой список — приглашение создать, а не вечная загрузка', async () => {
    m.personas = [];
    const { root, container } = mount(<PersonasStudio initialArea="global" />);
    await act(async () => { await Promise.resolve(); });
    expect(textOf(container)).toContain('Пока нет ни одной персоны');
    act(() => root.unmount());
  });

  it('«Поговорить» создаёт чат персоны и отдаёт его интеграции', async () => {
    m.createChat.mockResolvedValue({ id: 's1', participants: null });
    const onOpenSession = vi.fn();
    const { root, container } = mount(
      <PersonasStudio project={PROJECT} initialArea="team" initialPersonaId="t1" onOpenSession={onOpenSession} />);
    await act(async () => {
      click(findNodeByAttr(container, 'data-testid', 'profile-talk'));
    });
    expect(m.createChat).toHaveBeenCalledWith('t1', {});
    expect(onOpenSession).toHaveBeenCalledWith(expect.objectContaining({ id: 's1' }));
    act(() => root.unmount());
  });
});
