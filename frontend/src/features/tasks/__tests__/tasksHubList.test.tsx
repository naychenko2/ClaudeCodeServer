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
import { act, createElement, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import type { Task } from '../../../types';

const m = vi.hoisted(() => ({
  tasks: [] as unknown[],
  // Сохранённый вид cc_cal_view — тесты переключают на месте
  calView: null as string | null,
  // R-Р1хд: фиксирующий сторадж — все записи setItem наблюдаются здесь
  writes: [] as [string, string][],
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
// change-слушатели matchMedia (useIsMobile подписывается на них): ресайз-тесты
// меняют viewportWidth и будят слушателей — как реальный resize окна
const changeListeners: (() => void)[] = [];
Object.assign(win, {
  matchMedia: (query: string) => {
    const mm = /max-width:\s*(\d+)px/.exec(query);
    return {
      // Геттер, а не значение: resize меняет viewportWidth ПОСЛЕ создания
      // mq-объекта, а живой matchMedia всегда отдаёт актуальное состояние
      get matches() { return mm ? viewportWidth <= Number(mm[1]) : true; },
      media: query,
      addEventListener: (_: string, h: () => void) => { changeListeners.push(h); },
      removeEventListener: (_: string, h: () => void) => {
        const i = changeListeners.indexOf(h); if (i >= 0) changeListeners.splice(i, 1);
      },
      addListener: (h: () => void) => { changeListeners.push(h); },
      removeListener: () => {},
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
  // R-Р1хд: запись фиксируется — тесты стораджа проверяют, ЧТО уехало в хранилище
  setItem: (k: string, v: string) => { m.writes.push([k, String(v)]); },
  removeItem: () => {},
});
vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { CalendarPage } = await import('../CalendarPage');
// Прямой рендер списка хаба — для проверок высот (56) без PageCanvas-окружения
const { TasksHubList } = await import('../TasksHubList');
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

// strict — рендер под <StrictMode>: приложение живёт в <StrictMode> (main.tsx:14),
// effects прогоняются setup→cleanup→setup. Стражи стораджа вида монтируют строго —
// иначе двойной setup-цикл dev-режима мимо теста (вердикт 0cf3acd6, major 2)
async function mount(width: number, strict = false) {
  viewportWidth = width;
  win.innerWidth = width;
  const host = doc.createElement('div') as unknown as HTMLElement;
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  const page = createElement(CalendarPage, {
    auth: {} as never, onLogout: () => {}, onHubTab: () => {}, onOpenTask: () => {},
  });
  await act(async () => {
    root.render(strict ? createElement(StrictMode, null, page) : page);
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
// Десктопные сегменты — PillSwitch подписывает кнопки aria-label'ом (мобильный
// IconViewSwitcher — только текстом), поэтому «Календарь» из навигации HubHeader
// в эту выборку не попадает
const deskSegments = (host: HTMLElement) =>
  Array.from(host.querySelectorAll('button[aria-label]'))
    .map(b => (b.getAttribute('aria-label') ?? '').trim())
    .filter(t => VIEW_LABELS.includes(t));
const group = (key: string) => doc.querySelector(`[data-testid="hub-group-${key}"]`);

// R-Р1хд: клик по сегменту вида — пользовательский выбор (React слушает на контейнере,
// событие должно всплывать; linkedom диспатчит с bubble как в браузере)
function clickSegment(host: HTMLElement, label: string) {
  const btn = Array.from(host.querySelectorAll('button'))
    .find(b => (b.textContent ?? '').trim() === label);
  expect(btn, `сегмент «${label}» найден`).toBeTruthy();
  act(() => {
    // linkedom не выставляет MouseEvent на window — React'у для onClick достаточно
    // события типа 'click' с всплытием
    btn!.dispatchEvent(new win.Event('click', { bubbles: true, cancelable: true }));
  });
}

// Записи вида в сторадж (sessionStorage-записи в выборку не попадают — другой ключ)
const viewWrites = () => m.writes.filter(([k]) => k === 'cc_cal_view');

// Прямой рендер TasksHubList: высоты строк/скелета (56) проверяются на списке без
// PageCanvas-окружения CalendarPage
async function mountList(props: {
  tasks: Task[]; total?: number; loading?: boolean; error?: boolean;
}) {
  const host = doc.createElement('div') as unknown as HTMLElement;
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(createElement(TasksHubList, {
      tasks: props.tasks,
      total: props.total ?? props.tasks.length,
      loading: props.loading ?? false,
      error: props.error ?? false,
      projectsById: new Map(),
      onOpenTask: () => {}, onCreate: () => {}, onRetry: () => {}, onResetFilter: () => {},
    }));
  });
  return host;
}

// Ресайз вьюпорта на живом дереве: меняю ширину и будлю подписчиков matchMedia
// (useIsMobile подписывается на 'change' — как реальный resize окна)
async function resize(width: number) {
  await act(async () => {
    viewportWidth = width;
    win.innerWidth = width;
    [...changeListeners].forEach(h => h());
  });
}

beforeEach(() => { m.tasks = []; m.calView = null; m.writes.length = 0; });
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

describe('Р-1х (51914af3): высота строк и скелетов — 56 (screens-hub.md «tasks»)', () => {
  it('скелеты загрузки — строки 56', async () => {
    const host = await mountList({ tasks: [], loading: true });
    const rows = host.querySelectorAll('[data-testid="hub-list-skeleton"] [aria-label="Загрузка"] > div');
    expect(rows.length, 'скелетных строк — 5').toBe(5);
    rows.forEach(r => expect((r as HTMLElement).getAttribute('style')).toMatch(/min-height:\s*56px/));
  });

  it('строки списка — minHeight 56, карточка с чипами растёт выше по контенту', async () => {
    const host = await mountList({
      tasks: [
        // Явные order: порядок в группе задаёт byDue (dueDate, затем order —
        // TasksHubList.tsx:52-56); ассерты ниже не должны от него зависеть
        task({ id: 'a', title: 'С чипом срока', dueDate: todayIso(), order: 0 }),
        // R-Р1х минор 3: карточка с горой чипов (срок + 4 метки + подзадачи) — строка
        // чипов переносится (flexWrap), в браузере сумма заведомо выше 56. Пиксельную
        // сумму linkedom не меряет, поэтому рост подтверждается структурно: min-height
        // 56 как пол И отсутствие потолка (max-height) с обрезкой (overflow) — контент
        // может растить карточку.
        task({
          id: 'b', title: 'С горой чипов', dueDate: todayIso(), order: 1,
          labels: ['дизайн', 'мобила', 'волна-2', 'календарь'],
          subtasks: [{ id: 's1', title: 'Подзадача', isDone: false }],
        }),
      ],
    });
    const groupEl = host.querySelector('[data-testid="hub-group-today"]');
    expect(groupEl, 'группа «Сегодня» на месте').toBeTruthy();
    const cards = Array.from((groupEl!.children[1] as HTMLElement).children) as HTMLElement[];
    expect(cards.length, 'в группе две карточки').toBe(2);
    // Карточки ищутся по тексту, а не по индексу: порядок в группе — деталь
    // сортировки (byDue), индексная привязка упала бы при смене order фикстур
    const bareCard = cards.find(c => (c.textContent ?? '').includes('С чипом срока'));
    const chipCard = cards.find(c => (c.textContent ?? '').includes('С горой чипов'));
    expect(bareCard, 'голая карточка найдена').toBeTruthy();
    expect(chipCard, 'карточка с горой чипов найдена').toBeTruthy();
    // Голая карточка: минимум 56
    expect(bareCard!.getAttribute('style')).toMatch(/min-height:\s*56px/);
    // Карточка с чипами: пол 56 на месте, потолка (max-height) и обрезки (overflow) нет
    const chipCardStyle = chipCard!.getAttribute('style') ?? '';
    expect(chipCardStyle, 'min-height 56 на месте').toMatch(/min-height:\s*56px/);
    expect(chipCardStyle, 'нет max-height — контент может растить карточку').not.toMatch(/max-height/);
    expect(chipCardStyle, 'нет overflow-обрезки — чипы не обрезаются').not.toMatch(/overflow/);
    // Строка чипов — в том же узле карточки: самый глубокий элемент с всеми метками
    // и счётчиком подзадач (querySelectorAll отдаёт в документном порядке, последний
    // совпавший — самый глубокий). Перенос (flexWrap) проверяется стилем этого же узла
    const chipRow = Array.from(chipCard!.querySelectorAll('*'))
      .filter(el => {
        const t = el.textContent ?? '';
        return t.includes('дизайн') && t.includes('календарь') && t.includes('0/1');
      })
      .pop();
    expect(chipRow, 'строка чипов отрисована').toBeTruthy();
    expect(chipRow!.getAttribute('style') ?? '', 'строка чипов переносится (flexWrap)')
      .toMatch(/flex-wrap/);
    expect(chipRow!.textContent).toContain('дизайн');
    expect(chipRow!.textContent).toContain('календарь');
    expect(chipRow!.textContent, 'счётчик подзадач 0/1').toContain('0/1');
  });
});

describe('Р-1х (51914af3): ресайз сессии — вид перерезолвится по платформе', () => {
  it('мобила → десктоп при виде «Список»: перерезолвится в «Месяц», сегмент без активного не остаётся', async () => {
    m.tasks = [task({ id: 'a', title: 'Любая', dueDate: todayIso() })];
    m.calView = 'list';
    const host = await mount(360);
    expect(listMarker(), 'до ресайза открыт «Список»').toBeTruthy();
    expect(viewSegments(host)).toEqual(['Список', 'Доска', 'Календарь']);
    await resize(1280);
    expect(listMarker(), '«Список» на десктопе перерезолвился в «Месяц»').toBeNull();
    expect(monthMarker(), 'вид после ресайза — «Месяц»').toBeTruthy();
    const deskSegs = deskSegments(host);
    expect(deskSegs, 'PillSwitch десктопа на месте').toContain('Месяц');
    expect(deskSegs, 'опции «Список» у десктопного переключателя нет').not.toContain('Список');
    // Обратный ресайз не сбрасывает в мобильный дефолт: месяц на мобиле валиден — остаётся
    await resize(360);
    expect(monthMarker(), 'месяц на мобиле валиден — не сбрасывается в «Список»').toBeTruthy();
    const mobileSegs = viewSegments(host);
    expect(mobileSegs, 'мобильные сегменты вернулись').toContain('Список');
    expect(mobileSegs, 'десктопных «Неделя»/«Агенда» на мобиле нет').not.toContain('Неделя');
    expect(mobileSegs).not.toContain('Агенда');
  });

  it('десктоп → мобила при виде «Неделя»: перерезолвится в «Календарь»', async () => {
    m.tasks = [task({ id: 'a', title: 'Любая' })];
    m.calView = 'week';
    const host = await mount(1280);
    expect(monthMarker(), 'на десктопе «Неделя» — не месяц').toBeNull();
    expect(deskSegments(host), 'десктопная ветка: «Неделя» и «Агенда» на месте').toContain('Неделя');
    await resize(360);
    expect(monthMarker(), '«Неделя» на мобиле перерезолвилась в «Календарь»').toBeTruthy();
    expect(listMarker()).toBeNull();
    const mobileSegs = viewSegments(host);
    expect(mobileSegs, 'мобильные сегменты: «Список» есть, десктопных видов нет').toContain('Список');
    expect(mobileSegs).not.toContain('Неделя');
    expect(mobileSegs).not.toContain('Агенда');
  });
});

// R-Р1хд (дельта-ревью 0cf3acd6): сторадж вида пишется ТОЛЬКО по пользовательскому
// изменению — монтирование (включая цикл setup→cleanup→setup под StrictMode) и
// платформенный перерезолв в cc_cal_view не пишут. Все монтирования этого describe —
// под StrictMode: без обёртки двойной setup-цикл dev-режима мимо теста.
// Мутация «эффект записи пишет всегда» (CalendarPage.tsx: `} else if (true) {` вместо
// ветки userChangedRef) → краснеет тест «монтирование» (StrictMode-запись month).
// «Платформенный цикл» на этой мутации остаётся зелёным: его пишет reResolvedRef.
describe('Р-Р1хд: сторадж cc_cal_view — монтирование и перерезолв не затирают сохранённый вид', () => {
  it('десктопный week → монтирование на 360: setItem не получает month', async () => {
    m.tasks = [task({ id: 'a', title: 'Любая' })];
    m.calView = 'week';
    await mount(360, true);
    // Сохранённый week на мобиле открылся как «Календарь» (месяц) — но в сторадж
    // при монтировании ничего не уехало: сохранённый week переживёт сессию
    expect(monthMarker(), 'сохранённый week на мобиле — «Календарь»').toBeTruthy();
    expect(viewWrites(), 'монтирование не пишет cc_cal_view').toEqual([]);
  });

  it('тап пользователя по сегменту: запись идёт', async () => {
    m.tasks = [task({ id: 'a', title: 'Любая' })];
    m.calView = null;
    const host = await mount(360, true);
    m.writes.length = 0;
    clickSegment(host, 'Доска');
    expect(boardMarker(), 'тап открыл «Доску»').toBeTruthy();
    expect(viewWrites(), 'пользовательский выбор записан').toEqual([['cc_cal_view', 'board']]);
    m.writes.length = 0;
    clickSegment(host, 'Список');
    expect(listMarker(), 'тап вернул «Список»').toBeTruthy();
    expect(viewWrites(), 'возврат к «Списку» тоже записан').toEqual([['cc_cal_view', 'list']]);
  });

  it('платформенный цикл (десктопный week → мобила → десктоп): в сторадж не пишет', async () => {
    m.tasks = [task({ id: 'a', title: 'Любая' })];
    m.calView = 'week';
    await mount(1280, true);
    m.writes.length = 0;
    // Ресайз на мобилу: вид перерезолвится week → month, но это платформенный
    // перерезолв, не выбор — запись пропускается
    await resize(360);
    expect(monthMarker(), 'на мобиле week перерезолвился в «Календарь»').toBeTruthy();
    // Обратный ресайз: month валиден и на десктопе — вид не меняется
    await resize(1280);
    expect(monthMarker(), 'месяц валиден на десктопе — остаётся').toBeTruthy();
    expect(viewWrites(), 'перерезолв в сторадж не пишет').toEqual([]);
  });
});
