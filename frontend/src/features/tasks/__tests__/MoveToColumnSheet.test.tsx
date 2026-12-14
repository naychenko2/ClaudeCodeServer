// Х4 (фича мобильного UI, stepRef Х4): шторка «Переместить в…» — гонка двух
// быстрых выборов колонки. Сверка номера запроса: устаревший ответ первого не
// перетирает колонку второго; мутация «без сверки номера» обязана краснить кейс
// гонки. Плюс: текущая колонка отмечена и строка 56, выбор закрывает шторку и
// даёт тост «Перенесено»; смешанный исход (успех первого + отказ второго) —
// стор перечитывается из источника истины и остаётся на колонке сервера.
// Окружение — node + linkedom, как в MobileSheet.test.tsx (Ф2).
import { describe, expect, it, vi, afterEach } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import type { Task } from '../../../types';

const m = vi.hoisted(() => ({
  // Фейковый стор: шторка пишет колонку через upsertTaskLocal (оптимистично;
  // ответ в стор больше не пишется — M2-W2Tд-2, блокер 3: запись идёт через гейт updateTask)
  store: new Map<string, Task>(),
  // Отложенные ответы updateTask: порядок прихода задаёт тест
  deferreds: [] as { resolve: (t: Task) => void; reject: (e: Error) => void }[],
  toasts: [] as { title: string; kind: string }[],
  // Фактическое состояние сервера: reloadTasks перечитывает стор из него
  serverColumn: 'todo' as string,
  // Сколько раз шторка перезагрузила стор из источника истины
  reloadCalls: 0,
}));

vi.mock('../../../lib/tasks', async importOriginal => {
  const orig = await importOriginal<typeof import('../../../lib/tasks')>();
  return {
    ...orig,
    useTasks: () => [],
    upsertTaskLocal: (t: Task) => { m.store.set(t.id, t); },
    updateTask: vi.fn((_id: string, dto: { columnId?: string }) =>
      new Promise<Task>((resolve, reject) => {
        m.deferreds.push({ resolve: (t: Task) => resolve(t), reject });
      })),
    // Перечитывание из источника истины: стор получает фактическое состояние сервера
    reloadTasks: vi.fn(async () => {
      m.reloadCalls++;
      m.store.set('t1', { ...task(), columnId: m.serverColumn });
    }),
  };
});
vi.mock('../../../lib/toast', () => ({
  showToast: (title: string, _body: string, kind = 'info') => { m.toasts.push({ title, kind }); },
}));

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(win, {
  matchMedia: () => ({
    matches: false, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
  }),
});
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('KeyboardEvent', win.KeyboardEvent);
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { MoveToColumnSheet } = await import('../MoveToColumnSheet');

// Колонки в порядке доски (как DEFAULT_BOARD_COLUMNS: id = категория статуса)
const COLUMNS = [
  { id: 'todo', name: 'К выполнению', category: 'todo' as const },
  { id: 'inProgress', name: 'В работе', category: 'inProgress' as const },
  { id: 'done', name: 'Готово', category: 'done' as const },
];

const task = (over: Partial<Task> = {}): Task => ({
  id: 't1', title: 'Задача', status: 'todo', priority: 'medium', assignee: 'claude',
  projectId: 'p1', linkedFiles: [], subtasks: [], labels: [], order: 0,
  createdAt: '2026-12-01T10:00:00Z', updatedAt: '2026-12-01T10:00:00Z',
  ...over,
} as Task);

// Портал шторки живёт в doc.body — элементы ищем по документу
const row = (name: string) =>
  Array.from(doc.querySelectorAll('[role="radio"]'))
    .find(r => (r.textContent ?? '').includes(name)) as HTMLElement | undefined;

const styleOf = (el: Element | null): string => (el ? el.getAttribute('style') ?? '' : '');
const num = (style: string, prop: string): number =>
  Number(style.match(new RegExp(`(?:^|[^-])${prop}:\\s*([\\d.]+)px`))?.[1] ?? 0);

const roots: { unmount: () => void }[] = [];

async function mount(t: Task) {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  roots.push(root);
  const onClose = vi.fn();
  await act(async () => {
    root.render(createElement(MoveToColumnSheet, { task: t, columns: COLUMNS, onClose }));
  });
  return onClose;
}

const clickRow = async (name: string) => {
  const r = row(name);
  expect(r, `строка «${name}» есть`).toBeTruthy();
  await act(async () => { r!.click(); });
};

const resolveReq = async (i: number, t: Task) => {
  await act(async () => { m.deferreds[i].resolve(t); });
};
const rejectReq = async (i: number, e: Error) => {
  await act(async () => { m.deferreds[i].reject(e); });
};

afterEach(() => {
  roots.splice(0).forEach(r => act(() => { r.unmount(); }));
  m.store.clear();
  m.deferreds.length = 0;
  m.toasts.length = 0;
  m.serverColumn = 'todo';
  m.reloadCalls = 0;
});

describe('шторка «Переместить в…» (Х4)', () => {
  it('поздний ответ первого не перетирает второй', async () => {
    await mount(task());
    // Два быстрых выбора: «В работе», затем «Готово» — оба запроса в полёте
    await clickRow('В работе');
    await clickRow('Готово');
    expect(m.deferreds).toHaveLength(2);
    // Оптимистично стор уже на последнем выборе
    expect(m.store.get('t1')?.columnId).toBe('done');
    // Ответ второго приходит первым — он и побеждает
    await resolveReq(1, { ...task(), columnId: 'done' });
    expect(m.store.get('t1')?.columnId).toBe('done');
    // Устаревший ответ первого приходит позже — не перетирает колонку второго
    await resolveReq(0, { ...task(), columnId: 'inProgress' });
    expect(m.store.get('t1')?.columnId).toBe('done');
    // Тост «Перенесено» ровно один: у устаревшего ответа его нет
    expect(m.toasts.filter(t => t.title === 'Перенесено')).toHaveLength(1);
  });

  it('текущая колонка отмечена, строка 56; выбор закрывает шторку и даёт тост', async () => {
    const onClose = await mount(task({ columnId: 'todo' }));
    const todoRow = row('К выполнению');
    const inProgressRow = row('В работе');
    expect(todoRow?.getAttribute('aria-checked')).toBe('true');
    expect(inProgressRow?.getAttribute('aria-checked')).toBe('false');
    // Колонки — строки 56 (screens-project.md `move`)
    expect(num(styleOf(todoRow), 'min-height')).toBe(56);
    await clickRow('В работе');
    await resolveReq(0, { ...task(), columnId: 'inProgress' });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(m.toasts.some(t => t.title === 'Перенесено')).toBe(true);
  });

  it('успех первого + отказ второго: UI остаётся в колонке серверно подтверждённого первого', async () => {
    await mount(task());
    // «К выполнению» → тап «В работе» (seq=1), тап «Готово» (seq=2)
    await clickRow('В работе');
    await clickRow('Готово');
    // Сервер применил первый перенос; его ответ приходит устаревшим (seq=1 ≠ 2)
    m.serverColumn = 'inProgress';
    await resolveReq(0, { ...task(), columnId: 'inProgress' });
    // Второй перенос сервер отклонил
    await rejectReq(1, new Error('500'));
    // Отказ не откатывает карточку снимком пропса, а перечитывает из источника истины
    expect(m.reloadCalls).toBe(1);
    // Стор на фактическом состоянии сервера — «В работе», а не «К выполнению»
    expect(m.store.get('t1')?.columnId).toBe('inProgress');
    expect(m.toasts.some(t => t.kind === 'error')).toBe(true);
    expect(m.toasts.some(t => t.title === 'Перенесено')).toBe(false);
  });

  it('ошибка — стор перезагружается из источника истины, тост-ошибка, без необработанного rejection', async () => {
    await mount(task());
    await clickRow('В работе');
    // Оптимистичная запись уже в сторе
    expect(m.store.get('t1')?.columnId).toBe('inProgress');
    await rejectReq(0, new Error('403'));
    // Откат — перечитыванием из источника истины (сервер отклонил — колонка исходная)
    expect(m.reloadCalls).toBe(1);
    expect(m.store.get('t1')?.columnId).toBe('todo');
    expect(m.toasts.some(t => t.kind === 'error')).toBe(true);
    // Шторка не закрывается — пользователь может повторить выбор
    expect(m.toasts.some(t => t.title === 'Перенесено')).toBe(false);
  });
});