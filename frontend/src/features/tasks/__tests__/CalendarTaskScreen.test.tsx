// Х4 (фича b1bbcf43, stepRef Х4): личная задача из календаря на мобиле — вложенный
// ЭКРАН (TaskDetailsPane с «назад»), а не модалка: TaskDetailsModal в DOM — 0 узлов.
// Десктопу модалка остаётся (контр-кейс). TaskDetailsModal замокан с маркером:
// если CalendarPage отрендерит его на мобиле, маркер появится — тест покраснеет.
//
// Мутация к «модалки на мобиле нет»: снять в CalendarPage.tsx гейт `!isMobile`
// у <TaskDetailsModal> → маркер появляется в мобильном кейсе.
// Окружение — node + linkedom, как в calendarSharedFilterPage.test.ts.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import type { Task } from '../../../types';

const m = vi.hoisted(() => ({
  tasks: [] as unknown[],
}));
vi.mock('../../../lib/api', () => ({
  api: {
    projects: { list: () => Promise.resolve([]) },
    projectGroups: { list: () => Promise.resolve([]) },
    tasks: { listAll: () => Promise.resolve(m.tasks) },
  },
}));
vi.mock('../../../lib/tasks', async (orig) => ({
  ...(await orig<typeof import('../../../lib/tasks')>()),
  useTasks: () => m.tasks,
  ensureTasksLoaded: () => Promise.resolve(),
}));
vi.mock('../../../components/HubHeader', () => ({ HubHeader: () => null }));
vi.mock('../NewTaskDialog', () => ({ NewTaskDialog: () => null }));
vi.mock('../CalendarMonth', () => ({ CalendarMonth: () => null }));
vi.mock('../CalendarWeek', () => ({ CalendarWeek: () => null }));
vi.mock('../board/TaskBoard', () => ({ TaskBoard: () => null }));
vi.mock('../CalendarAgenda', () => ({ CalendarAgenda: () => null }));
// Маркер модалки: появляется в DOM, только если CalendarPage её отрендерил
vi.mock('../TaskDetailsModal', async () => {
  const { createElement: h } = await import('react');
  return { TaskDetailsModal: () => h('div', { 'data-testid': 'task-details-modal' }) };
});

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
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
// Диплинк #/calendar/task/{id}: CalendarPage читает sessionStorage при монтировании
let pendingTaskId: string | null = 't1';
vi.stubGlobal('sessionStorage', {
  getItem: (k: string) => (k === 'cc_pending_calendar_task' ? pendingTaskId : null),
  setItem: () => {}, removeItem: () => {},
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { CalendarPage } = await import('../CalendarPage');

const task = (over: Partial<Task> = {}): Task => ({
  id: 't1', title: 'Личная задача из календаря', status: 'todo', priority: 'medium',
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

const modalMarker = () => doc.querySelector('[data-testid="task-details-modal"]');

beforeEach(() => { m.tasks = [task()]; });
afterEach(() => {
  roots.splice(0).forEach(r => act(() => { r.unmount(); }));
  doc.getElementById('root')!.innerHTML = '';
});

describe('CalendarPage: личная задача на мобиле — экран, не модалка (Х4)', () => {
  it('на мобиле карточка рендерится экраном, TaskDetailsModal в DOM — 0 узлов', async () => {
    await mount(360);
    // Модалки нет
    expect(modalMarker(), 'TaskDetailsModal не рендерится на мобиле').toBeNull();
    // Карточка — вложенный экран: название задачи и «назад» на месте
    expect(doc.body.textContent).toContain('Личная задача из календаря');
    expect(doc.querySelector('[title="Назад"]')).toBeTruthy();
  });

  it('десктопу TaskDetailsModal остаётся (гейт — isMobile)', async () => {
    await mount(1280);
    expect(modalMarker(), 'на десктопе модалка рендерится').toBeTruthy();
  });
});