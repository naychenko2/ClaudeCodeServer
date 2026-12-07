// Х3 (фича b1bbcf43, stepRef Х3): мобильная доска — ОДНА колонка за раз (чипы со
// счётчиком, тап по чипу меняет список на месте) и шторка «Новая задача» —
// single-flight на двойной тап «Создать» и неактивная кнопка без названия.
// Окружение — node + linkedom, как в LoginPageMobile.test.tsx: matchMedia включает
// мобильную ветку (ширина 360 ≤ 600), createTask — мок-счётчик вызовов.
//
// Мутация к «двойной тап Создать — одна задача»: снять в handleCreate строку
// `if (!canCreate || submittingRef.current) return;` блокировку submittingRef
// (оставить только `if (!canCreate) return;`) → тест краснеет (два вызова).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { parseHTML } from 'linkedom';
import type { Task } from '../../../types';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body></body></html>');
// Ширина вьюпорта: 360 — телефонный портрет. useIsMobile читает matchMedia при mount;
// стаб отвечает на (max-width: Npx) по этой ширине, так что мобильная ветка включена
// честно (360 ≤ 600), а не константой.
let viewportWidth = 360;
Object.assign(win, {
  matchMedia: (query: string) => {
    const m = /max-width:\s*(\d+)px/.exec(query);
    return {
      matches: m ? viewportWidth <= Number(m[1]) : true,
      media: query,
      addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {},
    };
  },
  innerWidth: 360,
  innerHeight: 740,
  location: { origin: 'http://localhost:5000', href: 'http://localhost:5000/#/calendar/board' },
});
// React решает, навешивать ли слушателя «input», по isEventSupported: 'oninput' in document.
// В linkedom его нет — без этого шима onChange не срабатывает ни на одном поле
(doc as unknown as { oninput?: unknown }).oninput = null;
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

const m = vi.hoisted(() => ({
  createTask: vi.fn(),
  listAll: vi.fn<() => Promise<unknown[]>>(async () => []),
}));

vi.mock('../../../lib/api', () => ({
  api: {
    tasks: {
      listAll: () => m.listAll(),
      search: async () => [],
      featuresIndex: async () => ({ features: [], chats: {} }),
    },
    projects: { list: async () => [] },
    personas: { list: async () => [] },
  },
}));
vi.mock('../../../lib/signalr', () => ({
  joinUser: async () => {}, onMessage: () => () => {}, onReconnected: () => () => {},
}));
vi.mock('../../../lib/idb', () => ({
  idbGet: async () => undefined, idbSet: async () => {}, idbClear: async () => {},
  idbKeys: async () => [], idbDelete: async () => {},
  outboxAll: async () => [], outboxGet: async () => undefined,
  outboxPut: async () => {}, outboxDelete: async () => {},
}));
// createTask — счётчик вызовов: тест двойного тапа меряет, сколько задач ушло
vi.mock('../../../lib/tasks', async importOriginal => {
  const orig = await importOriginal<typeof import('../../../lib/tasks')>();
  return {
    ...orig,
    createTask: (...args: unknown[]) => m.createTask(...args),
  };
});
vi.mock('../../chatContext/useContextButton', () => ({
  useContextButton: () => ({ available: false, inContext: false, title: '', toggle: () => {} }),
}));

// react/react-dom импортируются ПОСЛЕ стабов: canUseDOM и isInputEventSupported
// вычисляются на загрузке react-dom (тот же порядок, что в LoginPageMobile.test.tsx)
const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { TaskBoard } = await import('../board/TaskBoard');
const { NewTaskDialog } = await import('../NewTaskDialog');

function task(i: number, over: Partial<Task> = {}): Task {
  return {
    id: `t${i}`, title: `Задача ${i}`, status: 'todo', priority: 'medium', assignee: 'claude',
    projectId: 'p1', linkedFiles: [], subtasks: [], labels: [], order: i,
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', ...over,
  } as Task;
}

// Колонки доски в порядке boards (контракт Х3: чипы идут в порядке доски)
const COLUMNS = [
  { id: 'todo', name: 'Сделать', category: 'todo' as const },
  { id: 'doing', name: 'В работе', category: 'inProgress' as const },
  { id: 'done', name: 'Готово', category: 'done' as const },
];

let root: ReturnType<typeof createRoot> | null = null;

function mount() {
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  root = createRoot(host as unknown as HTMLElement);
  return root;
}

afterEach(() => {
  act(() => { root?.unmount(); });
  root = null;
  doc.body.innerHTML = '';
});

const cards = () => [...doc.querySelectorAll('[data-testid="board-card"]')] as HTMLElement[];
const chips = () => [...doc.querySelectorAll('[role="group"][aria-label="Колонки доски"] button')] as HTMLElement[];
const createBtn = () => [...doc.querySelectorAll('button')].find(b => (b.textContent ?? '').includes('Создать задачу')) as HTMLButtonElement | undefined;

// Ввод в controlled-поле: сеттер прототипа, а не el.value — React оборачивает
// аксессор экземпляра своим value-tracker (приём LoginPageMobile.test.tsx)
async function typeIn(el: HTMLInputElement, value: string) {
  const desc = Object.getOwnPropertyDescriptor(
    (win as unknown as { HTMLInputElement: { prototype: object } }).HTMLInputElement.prototype, 'value');
  if (desc?.set) desc.set.call(el, value); else el.value = value;
  await act(async () => { el.dispatchEvent(new win.Event('input', { bubbles: true })); });
}

describe('мобильная доска (Х3, ширина 360)', () => {
  it('в DOM карточки ровно одной колонки; тап по чипу другой колонки меняет список', async () => {
    const tasks = [
      task(1, { columnId: 'todo' }),
      task(2, { columnId: 'todo' }),
      task(3, { columnId: 'doing', status: 'inProgress' }),
    ];
    const r = mount();
    await act(async () => {
      r.render(createElement(TaskBoard, {
        tasks,
        columns: COLUMNS,
        projectsById: new Map(),
        onOpenTask: () => {},
        isMobile: true,
        quickAddProjectId: 'p1',
        scope: 'project' as const,
        inlineToolbar: false,
      }));
      for (let i = 0; i < 8; i++) await Promise.resolve();
    });

    // Дефолт — первая колонка доски («Сделать»): две карточки, карточки «В работе» нет
    expect(cards().length).toBe(2);
    expect(doc.body.textContent).toContain('Задача 1');
    expect(doc.body.textContent).not.toContain('Задача 3');

    // Чипы со счётчиком — в порядке доски
    const ch = chips();
    expect(ch.length).toBe(3);
    expect(ch[0].textContent).toContain('Сделать');
    expect(ch[0].textContent).toContain('2');
    expect(ch[1].textContent).toContain('В работе');
    expect(ch[1].textContent).toContain('1');

    // Тап по чипу «В работе» — список меняется на месте, горизонтальной доски нет
    await act(async () => { ch[1].click(); });
    expect(cards().length).toBe(1);
    expect(doc.body.textContent).toContain('Задача 3');
    expect(doc.body.textContent).not.toContain('Задача 1');
  });
});

describe('шторка «Новая задача» (Х3)', () => {
  beforeEach(() => { m.createTask.mockReset(); });

  it('двойной тап Создать — одна задача', async () => {
    m.createTask.mockResolvedValue(task(9));
    const r = mount();
    await act(async () => {
      r.render(createElement(NewTaskDialog, { onCreated: () => {}, onClose: () => {} }));
      for (let i = 0; i < 8; i++) await Promise.resolve();
    });
    const input = doc.querySelector('input') as HTMLInputElement;
    await typeIn(input, 'Двойной тап');
    const btn = createBtn();
    expect(btn).toBeTruthy();
    // Два тапа подряд в одном тике: второй гасит блокировка submittingRef
    await act(async () => {
      btn!.click();
      btn!.click();
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    expect(m.createTask).toHaveBeenCalledTimes(1);
  });

  it('«Создать задачу» неактивна при пустом названии', async () => {
    const r = mount();
    await act(async () => {
      r.render(createElement(NewTaskDialog, { onCreated: () => {}, onClose: () => {} }));
      for (let i = 0; i < 8; i++) await Promise.resolve();
    });
    const btn = createBtn();
    expect(btn).toBeTruthy();
    expect(btn!.disabled).toBe(true);
    const input = doc.querySelector('input') as HTMLInputElement;
    await typeIn(input, 'Есть название');
    expect(createBtn()!.disabled).toBe(false);
  });
});