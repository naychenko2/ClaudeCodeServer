// Дизайн-блокеры 6a167b19 (сверка b33eef43, пункт 2): в хабе на «Доске» при первом
// отказе без сохранённых задач флаги загрузки и ошибки достались списку (TasksHubList),
// но не доске — она показывала «Доска пуста». Кроме того, пустая офлайн-копия стора
// не доказывает пустую доску: офлайн-гидрация завершается разрешением промиса, но
// стор из сети не загружен (tasksLoaded()===false). Теперь CalendarPage передаёт
// доске loading/error/onRetry — те же флаги, что у списка.
//
// Окружение — linkedom + реальный TaskBoard (в отличие от CalendarTaskScreen, где
// доска замокана): проба проверяет склейку «хаб → доска», а не только состояния
// самой доски (они — в mobileBoard.test.tsx).
//
// Мутации (вывод прогона — в отчёте задачи):
// (1) убрать у <TaskBoard> в CalendarPage проп error → кейсы отказа краснеют
//     (вместо ошибки — «Доска пуста»);
// (2) убрать boardUnprovenEmpty (офлайн-пустая копия) → краснеет кейс «офлайн»;
// (3) вернуть в boardUnprovenEmpty пустоту ВСЕГО кэша (tasks.length → allTasks.length,
//     вердикт 1a5a0e5a п.1) → краснеет кейс «чужой кэш»: срез группы пуст, а стор
//     не доказан, но «Доска пуста» без повтора.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import type { Project, ProjectGroup, Task } from '../../../types';
// Токены дизайн-системы — цвет мок-группы по правилу design/no-raw-color
import { C } from '../../../lib/design';

const m = vi.hoisted(() => ({
  tasks: [] as Task[],
  loaded: false,                       // tasksLoaded(): стор из сети загружен?
  ensure: vi.fn<() => Promise<void>>(async () => {}),
  // Вердикт 1a5a0e5a п.1: проекты и группы управляемые по кейсу (чипы фильтров)
  projects: [] as Project[],
  groups: [] as ProjectGroup[],
}));

const VIEW = {
  owner: { userId: 'u1', username: 'andrey', displayName: 'Андрей' },
  members: [] as unknown[],
  myRole: 'owner',
};

vi.mock('../../../lib/api', () => ({
  api: {
    projects: { list: async () => m.projects, members: { list: async () => VIEW } },
    projectGroups: { list: async () => m.groups },
    tasks: { listAll: async () => m.tasks, search: async () => [] },
  },
}));
// Зависимости TaskCard/useProjectPeople на границе сети — как в соседних harness'ах
vi.mock('../../projects/members/MessageAuthorLine', () => ({ loadView: () => Promise.resolve(VIEW) }));
vi.mock('../../chatContext/useContextButton', () => ({
  useContextButton: () => ({ available: false, inContext: false, title: '', toggle: () => {} }),
}));
vi.mock('../../../lib/tasks', async (orig) => ({
  ...(await orig<typeof import('../../../lib/tasks')>()),
  useTasks: () => m.tasks,
  ensureTasksLoaded: () => m.ensure(),
  tasksLoaded: () => m.loaded,
}));
vi.mock('../../../components/HubHeader', () => ({ HubHeader: () => null }));
vi.mock('../NewTaskDialog', () => ({ NewTaskDialog: () => null }));
vi.mock('../CalendarMonth', () => ({ CalendarMonth: () => null }));
vi.mock('../CalendarWeek', () => ({ CalendarWeek: () => null }));
vi.mock('../CalendarAgenda', () => ({ CalendarAgenda: () => null }));
vi.mock('../TaskDetailsModal', () => ({ TaskDetailsModal: () => null }));
// TaskBoard — НАСТОЯЩИЙ: проба про склейку «CalendarPage → доска»

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
// 360 — телефонный портрет: мобильная ветка доски с «Доска пуста»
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
  location: { origin: 'http://localhost:5000', href: 'http://localhost:5000/#/calendar/board', hash: '#/calendar/board' },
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
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { CalendarPage } = await import('../CalendarPage');

let root: ReturnType<typeof createRoot> | null = null;

async function mountCalendar() {
  root = createRoot(doc.getElementById('root')!);
  await act(async () => {
    root!.render(createElement(CalendarPage, {
      auth: { user: 'u', token: 't' } as never,
      onLogout: () => {},
      onHubTab: () => {},
      onOpenTask: () => {},
    }));
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });
}

function findButtonByText(text: string) {
  return [...doc.querySelectorAll('button')].find(b => (b.textContent ?? '').includes(text));
}

async function clickBtn(btn: Element) {
  await act(async () => { btn.dispatchEvent(new win.Event('click', { bubbles: true })); });
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

beforeEach(() => {
  m.tasks = [];
  m.loaded = false;
  m.projects = [];
  m.groups = [];
  m.ensure.mockReset();
  m.ensure.mockResolvedValue(undefined);
  viewportWidth = 360;
});
afterEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  root = null;
  doc.getElementById('root')!.innerHTML = '';
});

describe('хаб-доска: состояния отказа и офлайн-пустоты (дизайн-блокеры 6a167b19)', { timeout: 60_000 }, () => {
  it('первый отказ → доска показывает ошибку с повтором, не «Доска пуста»', async () => {
    m.ensure.mockRejectedValue(new Error('сбой сети'));
    await mountCalendar();
    expect(doc.body.textContent).toContain('Не удалось загрузить задачи');
    expect(doc.body.textContent, 'пустая доска при отказе — ложь').not.toContain('Доска пуста');
    expect(doc.querySelector('[data-testid="board-error"]')).not.toBeNull();
    // «Повторить» перезапускает загрузку
    const retry = findButtonByText('Повторить');
    expect(retry, 'кнопка «Повторить» есть').toBeTruthy();
    await clickBtn(retry!);
    expect(m.ensure, 'повтор перезапустил загрузку').toHaveBeenCalledTimes(2);
  });

  it('офлайн с пустой локальной копией → ошибка, не «Доска пуста»', async () => {
    // офлайн-путь reloadTasks: промис РАЗРЕШЁН (гидрация из снапшота), но стор
    // из сети не загружен — tasksLoaded()===false, пустая копия не доказывает пустоту
    m.ensure.mockResolvedValue(undefined);
    m.tasks = [];
    m.loaded = false;
    await mountCalendar();
    expect(doc.body.textContent).toContain('Не удалось загрузить задачи');
    expect(doc.body.textContent, 'пустая копия — не «Доска пуста»').not.toContain('Доска пуста');
    expect(doc.querySelector('[data-testid="board-error"]')).not.toBeNull();
  });

  it('доказанно пустой стор (загружен, задач нет) → «Доска пуста» как прежде', async () => {
    // контр-кейс перелечивания: стор УСПЕШНО загружен с сети и пуст
    m.ensure.mockResolvedValue(undefined);
    m.tasks = [];
    m.loaded = true;
    await mountCalendar();
    expect(doc.body.textContent).toContain('Доска пуста');
    expect(doc.querySelector('[data-testid="board-error"]')).toBeNull();
  });

  // Вердикт 1a5a0e5a, п.1: пустота доски считалась по ВСЕМУ кэшу (allTasks.length===0).
  // Офлайн в кэше есть задача другого проекта — срез выбранной группы пуст, но стор
  // из сети не доказан: «Доска пуста» без повтора — ложь. И наоборот: задачи среза
  // из кэша не прячем — непустой срез доска показывает даже при tasksLoaded()===false.
  it('офлайн, в кэше чужая задача: срез её показывает; тап по чужой группе — ошибка с повтором', async () => {
    m.projects = [
      { id: 'pA', name: 'Отчёт', ownerId: 'u1', groupId: 'g1' } as Project,
      { id: 'pB', name: 'Дом', ownerId: 'u1' } as Project,
    ];
    m.groups = [{ id: 'g1', name: 'Работа', color: C.accent, order: 0 } as ProjectGroup];
    // Задача проекта pB (без группы): в срез «Работа» не входит
    m.tasks = [{
      id: 't-other', title: 'Задача чужого проекта', projectId: 'pB',
      status: 'todo', priority: 'medium', assignee: 'claude',
      linkedFiles: [], subtasks: [], labels: [], order: 0,
      createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    } as Task];
    // офлайн-гидрация: промис разрешён, стор из сети не загружен
    m.ensure.mockResolvedValue(undefined);
    m.loaded = false;
    await mountCalendar();
    // Фильтр «Все» — срез непустой: доска показывает задачу из кэша, без ошибки
    expect(doc.body.textContent).toContain('Задача чужого проекта');
    expect(doc.querySelector('[data-testid="board-error"]')).toBeNull();
    // Тап по чипу «Работа»: задача в эту группу не входит → срез пуст, но не доказан
    const chip = findButtonByText('Работа');
    expect(chip, 'чип группы есть').toBeTruthy();
    await clickBtn(chip!);
    expect(doc.body.textContent).toContain('Не удалось загрузить задачи');
    expect(doc.body.textContent, 'чужой кэш — не «Доска пуста»').not.toContain('Доска пуста');
    expect(doc.querySelector('[data-testid="board-error"]')).not.toBeNull();
    const retry = findButtonByText('Повторить');
    expect(retry, '«Повторить» есть').toBeTruthy();
    await clickBtn(retry!);
    expect(m.ensure, 'повтор перезапустил загрузку').toHaveBeenCalledTimes(2);
  });
});