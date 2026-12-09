// Р-1 (фича b1bbcf43, шаг Р-1): мобильный хаб «Задачи» — сегменты «Список · Доска ·
// Календарь» и «Список» по умолчанию. Проверяем все пути к инварианту «на мобиле
// ровно три вида»: чистый профиль, сохранённые list|board|month, старые week|agenda
// (ведут в «Календарь»), диплинк-доска и десктоп (контр-кейс — не тронут).
//
// Мутации к c1 («дефолт = Календарь»): в CalendarPage.tsx в resolveSavedView вернуть
// 'month' вместо 'list' в мобильном дефолте (строка `return isMobile ? 'list' : 'month'`)
// → тест «чистый профиль» краснеет (hub-list нет, месяц вместо списка).
//
// Окружение — node + linkedom, как в CalendarTaskScreen.test.tsx: matchMedia включает
// мобильную ветку честно (360 ≤ 600), не константой.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import type { Task } from '../../../types';

const m = vi.hoisted(() => ({
  tasks: [] as unknown[],
  // Сохранённый вид cc_cal_view — тесты переключают на месте
  calView: null as string | null,
}));
vi.mock('../../../lib/api', () => ({
  api: {
    projects: { list: () => Promise.resolve([]) },
    projectGroups: { list: () => Promise.resolve([]) },
    tasks: { listAll: () => Promise.resolve(m.tasks) },
    history: { newCount: () => Promise.resolve({ count: 0 }) },
    deploy: { status: () => Promise.resolve({ enabled: false }) },
    power: { status: () => Promise.resolve({ enabled: false }) },
    remoteCommands: { status: () => Promise.resolve({ enabled: false }) },
  },
}));
vi.mock('../../../lib/tasks', async (orig) => ({
  ...(await orig<typeof import('../../../lib/tasks')>()),
  useTasks: () => m.tasks,
  ensureTasksLoaded: () => Promise.resolve(),
}));
// Живой HubHeader — ради проверки мобильного заголовка «Задачи» (Р-1). Мокаются
// только его тяжёлые зависимости: шапка на мобиле рендерит MobileToolbarHeader
// (живой, из Toolbar) — заголовок попадает в DOM текстом.
vi.mock('../../../lib/notifications', () => ({
  getUnreadCount: () => 0,
  subscribeToNotifications: () => () => {},
  ensureNotificationsSubscribed: () => {},
  ensureUnreadCountLoaded: () => Promise.resolve({ count: 0 }),
}));
vi.mock('../../../lib/modules', () => ({ useModules: () => [] }));
vi.mock('../../../lib/subsystems/registry', () => ({ useRegisteredSubsystems: () => [] }));
vi.mock('../../../lib/subsystems', async (orig) => ({
  ...(await orig<typeof import('../../../lib/subsystems')>()),
  isSubsystemEnabled: () => true,
}));
vi.mock('../../../features/desktop/deviceOptions', () => ({ useDevicesMenuVisible: () => false }));
vi.mock('../../../lib/modelProvidersNav', () => ({
  hasPendingOpen: false,
  subscribeModelProvidersNav: () => () => {},
}));
vi.mock('../../../features/telemetry/incidentBadge', () => ({
  loadIncidentBadge: () => Promise.resolve(0),
  BADGE_EVENT: 'cc-incident-badge',
}));
vi.mock('../../../components/NotificationsSheet', () => ({ NotificationsBell: () => null }));
vi.mock('../../../features/projects/AvatarMenu', () => ({ AvatarMenu: () => null }));
vi.mock('../TaskDetailsModal', () => ({ TaskDetailsModal: () => null }));
vi.mock('../NewTaskDialog', () => ({ NewTaskDialog: () => null }));
vi.mock('../TaskDetailsPane', () => ({ TaskDetailsPane: () => null }));
// Маркеры видов: появляется в DOM, только если CalendarPage отрендерил этот вид
vi.mock('../CalendarMonth', async () => {
  const { createElement: h } = await import('react');
  return { CalendarMonth: () => h('div', { 'data-testid': 'cal-month' }) };
});
vi.mock('../board/TaskBoard', async () => {
  const { createElement: h } = await import('react');
  return { TaskBoard: () => h('div', { 'data-testid': 'cal-board' }) };
});
vi.mock('../CalendarWeek', () => ({ CalendarWeek: () => null }));
vi.mock('../CalendarAgenda', () => ({ CalendarAgenda: () => null }));

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
// Ширина вьюпорта задаёт ветку useIsMobile честно: 360 ≤ 600 — телефон, 1280 — десктоп
let viewportWidth = 360;
Object.assign(win, {
  matchMedia: (query: string) => {
    const mm = /max-width:\s*(\d+)px/.exec(query);
    return {
      matches: mm ? viewportWidth <= Number(mm[1]) : true,
      media: query,
      addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {},
    };
  },
  innerWidth: 360,
  innerHeight: 740,
  location: { origin: 'http://localhost:5000', href: 'http://localhost:5000/#/calendar', hash: '#/calendar' },
  history: { pushState: () => {}, replaceState: () => {}, state: null },
});
(doc as unknown as { oninput?: unknown }).oninput = null;
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('KeyboardEvent', win.KeyboardEvent);
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
vi.stubGlobal('localStorage', {
  getItem: (k: string) => (k === 'cc_cal_view' ? m.calView : null),
  setItem: () => {}, removeItem: () => {},
});
vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { CalendarPage } = await import('../CalendarPage');
// todayIso/addDaysIso — оригинальные (мок lib/tasks их не подменял): фикстура дат
// относительно «сегодня» испытывает группировку daysFromToday без хрупких констант
const { todayIso, addDaysIso } = await import('../../../lib/tasks');

const task = (over: Partial<Task> = {}): Task => ({
  id: 't', title: 'Задача', status: 'todo', priority: 'medium',
  assignee: 'me', projectId: '', linkedFiles: [], subtasks: [], labels: [], order: 0,
  createdAt: '2026-12-01T10:00:00Z', updatedAt: '2026-12-01T10:00:00Z',
  ...over,
} as Task);

const roots: { unmount: () => void }[] = [];

async function mount(width: number) {
  viewportWidth = width;
  win.innerWidth = width;
  const host = doc.createElement('div') as unknown as HTMLElement;
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(createElement(CalendarPage, {
      auth: {} as never, onLogout: () => {}, onHubTab: () => {}, onOpenTask: () => {},
    }));
  });
  return host;
}

const listMarker = () => doc.querySelector('[data-testid="hub-list"]');
const monthMarker = () => doc.querySelector('[data-testid="cal-month"]');
const boardMarker = () => doc.querySelector('[data-testid="cal-board"]');
// Сегменты вида — кнопки с текстами из множества подписей видов (чипы фильтра и FAB
// в него не попадают). Порядок — DOM-порядок, как на экране.
const VIEW_LABELS = ['Список', 'Доска', 'Календарь', 'Месяц', 'Неделя', 'Агенда'];
const viewSegments = (host: HTMLElement) =>
  Array.from(host.querySelectorAll('button'))
    .map(b => (b.textContent ?? '').trim())
    .filter(t => VIEW_LABELS.includes(t));
const group = (key: string) => doc.querySelector(`[data-testid="hub-group-${key}"]`);

beforeEach(() => { m.tasks = []; m.calView = null; });
afterEach(() => {
  roots.splice(0).forEach(r => act(() => { r.unmount(); }));
  doc.getElementById('root')!.innerHTML = '';
});

describe('Р-1: мобильный хаб «Задачи» — «Список» по умолчанию', () => {
  it('чистый профиль: открыт вид «Список», сегменты ровно «Список · Доска · Календарь»', async () => {
    m.tasks = [
      task({ id: 't-od', title: 'Просрочка', dueDate: addDaysIso(todayIso(), -1) }),
      task({ id: 't-today', title: 'На сегодня', dueDate: todayIso() }),
      task({ id: 't-week', title: 'На неделю', dueDate: addDaysIso(todayIso(), 2) }),
      task({ id: 't-later', title: 'На потом', dueDate: addDaysIso(todayIso(), 10) }),
      task({ id: 't-nodate', title: 'Без срока' }),
      task({ id: 't-done', title: 'Свершено', status: 'done', completedAt: '2026-12-01T10:00:00Z' }),
    ];
    const host = await mount(360);
    // Вид — «Список»
    expect(listMarker(), 'чистый профиль должен открывать «Список»').toBeTruthy();
    // Сегменты ровно три, в порядке макета
    expect(viewSegments(host)).toEqual(['Список', 'Доска', 'Календарь']);
    // Мобильный заголовок раздела — «Задачи» (Р-1), а не «Календарь»
    const toolbar = doc.querySelector('[data-mobile-toolbar]');
    expect(toolbar, 'мобильная шапка раздела на месте').toBeTruthy();
    expect(toolbar!.textContent).toContain('Задачи');
    expect(toolbar!.textContent).not.toContain('Календарь');
    // Группы: обязательные три из Р-1…
    expect(doc.body.textContent).toContain('Сегодня');
    expect(doc.body.textContent).toContain('На неделе');
    expect(doc.body.textContent).toContain('Готово');
    // …и полный разбор фикстуры по группам (класс группировки)
    expect(group('overdue')!.textContent).toContain('Просрочка');
    expect(group('today')!.textContent).toContain('На сегодня');
    expect(group('week')!.textContent).toContain('На неделю');
    expect(group('later')!.textContent).toContain('На потом');
    expect(group('nodate')!.textContent).toContain('Без срока');
    expect(group('done')!.textContent).toContain('Свершено');
    // Прочих видов нет
    expect(monthMarker()).toBeNull();
    expect(boardMarker()).toBeNull();
  });

  it('сохранённый cc_cal_view=list открывается списком', async () => {
    m.tasks = [task({ id: 'a', title: 'Любая', dueDate: todayIso() })];
    m.calView = 'list';
    const host = await mount(360);
    expect(listMarker()).toBeTruthy();
    expect(viewSegments(host)).toEqual(['Список', 'Доска', 'Календарь']);
  });

  it('старые week и agenda на мобиле ведут в «Календарь» (месяц); их подписей в сегментах нет', async () => {
    m.tasks = [task({ id: 'a', title: 'Любая' })];
    for (const saved of ['week', 'agenda']) {
      m.calView = saved;
      const host = await mount(360);
      expect(monthMarker(), `cc_cal_view=${saved} должен открыть «Календарь»`).toBeTruthy();
      expect(listMarker()).toBeNull();
      expect(boardMarker()).toBeNull();
      expect(viewSegments(host)).toEqual(['Список', 'Доска', 'Календарь']);
      roots.splice(0).forEach(r => act(() => { r.unmount(); }));
      doc.getElementById('root')!.innerHTML = '';
    }
  });

  it('сохранённый board открывает «Доску»', async () => {
    m.tasks = [task({ id: 'a', title: 'Любая' })];
    m.calView = 'board';
    await mount(360);
    expect(boardMarker()).toBeTruthy();
    expect(listMarker()).toBeNull();
    expect(monthMarker()).toBeNull();
  });

  it('диплинк #/calendar/board открывает доску на чистом профиле', async () => {
    m.tasks = [task({ id: 'a', title: 'Любая' })];
    win.location.hash = '#/calendar/board';
    Object.assign(win.location, { href: 'http://localhost:5000/#/calendar/board' });
    try {
      await mount(360);
      expect(boardMarker(), 'диплинк-доска должна открываться').toBeTruthy();
      expect(listMarker()).toBeNull();
    } finally {
      win.location.hash = '#/calendar';
      Object.assign(win.location, { href: 'http://localhost:5000/#/calendar' });
    }
  });

  it('десктоп не тронут: чистый профиль — «Месяц»', async () => {
    m.tasks = [task({ id: 'a', title: 'Любая' })];
    await mount(1280);
    expect(monthMarker(), 'десктопный дефолт — месяц').toBeTruthy();
    expect(listMarker()).toBeNull();
    // Десктопная шапка — не мобильная: заголовка-раздела в DOM нет
    expect(doc.querySelector('[data-mobile-toolbar]')).toBeNull();
  });

  it('десктоп: сохранённые week и agenda остаются собой', async () => {
    m.tasks = [task({ id: 'a', title: 'Любая' })];
    m.calView = 'agenda';
    await mount(1280);
    expect(monthMarker()).toBeNull();
    expect(listMarker()).toBeNull();
    expect(boardMarker()).toBeNull();
    // Агенда замокана null — факт «не месяц/не доска/не список» достаточно различим;
    // текст вида не проверить, поэтому опираемся на отсутствие прочих маркеров
  });
});
