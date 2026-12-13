// Дизайн-блокеры 6a167b19 (сверка b33eef43, пункт 2): в проекте доска обходила
// listBody с его флагами — взрослая ветка TasksPanel проглатывала отказ
// (ensureTasksLoaded().finally(...)) и при первом отказе показывала «Задач пока нет»
// / «Доска пуста» вместо ошибки. Теперь: отказ стора — loadError, «Повторить»
// перезапускает загрузку; пустая офлайн-копия стора (tasksLoaded()===false) не
// доказывает пустой проект. Доска получает те же флаги, что и список.
//
// Окружение — как tasksPanelChild.test.ts: реальный TasksPanel поверх linkedom,
// чистый граф модулей на кейс (vi.resetModules: стор задач — модульное состояние,
// _loaded от кейса к кейсу не течёт).
//
// Мутации (вывод прогона — в отчёте задачи):
// (1) вернуть в TasksPanel ensureTasksLoaded().finally(...) без catch → краснеют
//     кейсы отказа (вместо ошибки — «Задач пока нет»/«Доска пуста»);
// (2) убрать unprovenEmpty (офлайн-пустая копия) → краснеет офлайн-кейс.
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import type { Me, Project, Task } from '../../../types';

const m = vi.hoisted(() => ({
  listAll: vi.fn<() => Promise<Task[]>>(async () => []),
  listChild: vi.fn<(id: string) => Promise<{ tasks: Task[]; viewers: string[] }>>(async () => ({ tasks: [], viewers: [] })),
}));

vi.mock('../../../lib/api', () => ({
  api: {
    tasks: { listAll: () => m.listAll(), listByProjectForChild: (id: string) => m.listChild(id) },
    projects: { members: { list: async () => VIEW } },
  },
}));
vi.mock('../NewTaskDialog', () => ({
  NewTaskDialog: () => createElement('button', { id: 'dlg-create' }, 'Создать'),
}));
vi.mock('../../../lib/signalr', () => ({
  joinUser: async () => {}, onMessage: () => () => {},
  onReconnected: () => () => {}, onProjectMembersChanged: () => () => {},
}));
vi.mock('../../../lib/idb', () => ({
  idbGet: async () => undefined, idbSet: async () => {}, idbClear: async () => {},
  idbKeys: async () => [], idbDelete: async () => {},
  outboxAll: async () => [], outboxGet: async () => undefined,
  outboxPut: async () => {}, outboxDelete: async () => {},
}));
vi.mock('../../projects/members/MessageAuthorLine', () => ({ loadView: () => Promise.resolve(VIEW) }));
vi.mock('../../projects/useAllProjects', () => ({ getCachedProject: () => undefined }));
vi.mock('../../chatContext/useContextButton', () => ({
  useContextButton: () => ({ available: false, inContext: false, title: '', toggle: () => {} }),
}));

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(win, {
  matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
  requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
  cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
});
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const VIEW = {
  owner: { userId: 'u-adult', username: 'andrey', displayName: 'Андрей' },
  members: [] as unknown[],
  myRole: 'owner',
};

const project = { id: 'p1', name: 'Отчёт', ownerId: 'u-adult' } as Project;

// Чистый граф модулей на кейс: стор задач (_loaded) и OfflineError — из ОДНОГО
// резолва, иначе instanceof в reloadTasks не совпадёт с классом из теста
async function freshModules() {
  vi.resetModules();
  const { TasksPanel } = await import('../TasksPanel');
  const { setMeFromServer } = await import('../../../lib/defaultPersona');
  const { OfflineError } = await import('../../../lib/offline');
  return { TasksPanel, setMeFromServer, OfflineError };
}

let mountedRoot: ReturnType<typeof createRoot> | null = null;
async function unmountPanel() {
  const root = mountedRoot;
  mountedRoot = null;
  if (root) await act(async () => { root.unmount(); });
}
afterEach(async () => { await unmountPanel().catch(() => {}); });

// Мобильная раскладка панели: isMobile пропом (mobileLayout = isMobile && !inHeader)
async function mountPanel(TasksPanel: typeof import('../TasksPanel').TasksPanel) {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  mountedRoot = root;
  await act(async () => {
    root.render(createElement(TasksPanel, {
      project, selectedTaskId: null, onSelect: () => {}, isMobile: true,
    }));
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });
  await act(async () => { await Promise.resolve(); });
  return { host };
}

function byText(host: HTMLElement, text: string) {
  return [...host.querySelectorAll('button')].find(b => (b.textContent ?? '').includes(text));
}

async function clickBtn(host: HTMLElement, btn: Element) {
  await act(async () => { btn.dispatchEvent(new win.Event('click', { bubbles: true })); });
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

describe('панель «Задачи» в проекте: отказ стора — ошибка с повтором (дизайн-блокеры 6a167b19)', { timeout: 60_000 }, () => {
  // Прогрев графа импорта до кейсов (приём tasksPanelChild.test.ts): холодный
  // импорт TasksPanel под нагрузкой не укладывается в дефолтные 5 с
  beforeAll(async () => { await import('../TasksPanel'); }, 60_000);

  it('взрослый: первый отказ → ошибка списка с «Повторить», повтор перезапрашивает', async () => {
    const { TasksPanel, setMeFromServer } = await freshModules();
    setMeFromServer({ userId: 'u-adult', isChild: false } as Me);
    m.listAll.mockRejectedValue(new Error('500 сбой сети'));
    m.listAll.mockClear();

    const { host } = await mountPanel(TasksPanel);
    try {
      expect(m.listAll, 'стор запросил задачи').toHaveBeenCalledTimes(1);
      expect(host.textContent).toContain('Не удалось загрузить задачи');
      expect(host.textContent, 'пустой список при отказе — ложь').not.toContain('Задач пока нет');
      const retry = byText(host, 'Повторить');
      expect(retry, 'кнопка «Повторить» есть').toBeTruthy();
      await clickBtn(host, retry!);
      expect(m.listAll, '«Повторить» перезапросил стор').toHaveBeenCalledTimes(2);
    } finally {
      await unmountPanel();
    }
  });

  it('взрослый: при отказе сегмент «Доска» показывает ошибку, не «Доска пуста»', async () => {
    const { TasksPanel, setMeFromServer } = await freshModules();
    setMeFromServer({ userId: 'u-adult', isChild: false } as Me);
    m.listAll.mockRejectedValue(new Error('500 сбой сети'));
    m.listAll.mockClear();

    const { host } = await mountPanel(TasksPanel);
    try {
      // внутренний сегмент «Список / Доска» (мобильная раскладка, Х3)
      const boardSeg = byText(host, 'Доска');
      expect(boardSeg, 'сегмент «Доска» есть').toBeTruthy();
      await clickBtn(host, boardSeg!);
      expect(host.querySelector('[data-testid="board-error"]'), 'доска в ошибке').not.toBeNull();
      expect(host.textContent).toContain('Не удалось загрузить задачи');
      expect(host.textContent, 'пустая доска при отказе — ложь').not.toContain('Доска пуста');
    } finally {
      await unmountPanel();
    }
  });

  it('офлайн с пустой локальной копией → ошибка, не «Задач пока нет»', async () => {
    const { TasksPanel, setMeFromServer, OfflineError } = await freshModules();
    setMeFromServer({ userId: 'u-adult', isChild: false } as Me);
    // офлайн-путь reloadTasks: OfflineError проглатывается, стор гидратируется из
    // снапшота (здесь пуст), промис РАЗРЕШЁН, но _loaded остаётся false
    m.listAll.mockRejectedValue(new OfflineError());
    m.listAll.mockClear();

    const { host } = await mountPanel(TasksPanel);
    try {
      expect(host.textContent).toContain('Не удалось загрузить задачи');
      expect(host.textContent, 'пустая копия — не пустой проект').not.toContain('Задач пока нет');
      // и доска при том же состоянии — не «Доска пуста»
      const boardSeg = byText(host, 'Доска');
      await clickBtn(host, boardSeg!);
      expect(host.querySelector('[data-testid="board-error"]')).not.toBeNull();
      expect(host.textContent).not.toContain('Доска пуста');
    } finally {
      await unmountPanel();
    }
  });
});