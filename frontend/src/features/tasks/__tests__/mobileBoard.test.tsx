// Х3 (фича b1bbcf43, stepRef Х3): мобильная доска — ОДНА колонка за раз (чипы со
// счётчиком, тап по чипу меняет список на месте) и шторка «Новая задача» —
// single-flight на двойной тап «Создать» и неактивная кнопка без названия.
// Окружение — node + linkedom, как в LoginPageMobile.test.tsx: matchMedia включает
// мобильную ветку (ширина 360 ≤ 600), createTask — мок-счётчик вызовов.
//
// Мутация к «двойной тап Создать — одна задача»: снять в handleCreate строку
// `if (!canCreate || submittingRef.current) return;` блокировку submittingRef
// (оставить только `if (!canCreate) return;`) → тест краснеет (два вызова).
// Мутация к StrictMode-провам (Х3д): вернуть в NewTaskDialog пустой setup
// `useEffect(() => () => { mountedRef.current = false; }, [])` → тест успеха
// краснеет (onCreated: expected 1, got 0), тест отказа — кнопка не разблокируется.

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
  // Индекс фич — счётчик вызовов: гейт isChild (дефект cc43582b) меряется вызовами
  featuresIndex: vi.fn(async () => ({ features: [], chats: {} })),
  showToast: vi.fn(),
  // Состояние /me для мока getMeSnapshot: тесты переключают isChild на месте
  meState: { isChild: false },
}));

vi.mock('../../../lib/api', () => ({
  api: {
    tasks: {
      listAll: () => m.listAll(),
      search: async () => [],
      featuresIndex: (...args: unknown[]) => m.featuresIndex(...args),
    },
    projects: { list: async () => [] },
    personas: { list: async () => [] },
  },
}));
vi.mock('../../../lib/signalr', () => ({
  joinUser: async () => {}, onMessage: () => () => {}, onReconnected: () => () => {},
}));
// Тост ошибки создания — счётчик: ветка ошибки на мобиле обязана тостнуть
vi.mock('../../../lib/toast', () => ({
  showToast: (...args: unknown[]) => m.showToast(...args),
}));
// Снимок /me: isChild переключается из теста (гейт индекса фич, дефект cc43582b)
vi.mock('../../../lib/defaultPersona', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/defaultPersona')>();
  return { ...orig, getMeSnapshot: () => ({ ...orig.getMeSnapshot(), isChild: m.meState.isChild }) };
});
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
const { act, createElement, StrictMode } = await import('react');
const { createRoot } = await import('react-dom/client');
const { TaskBoard } = await import('../board/TaskBoard');
const { NewTaskDialog } = await import('../NewTaskDialog');
const { PillViewSwitcher } = await import('../bits');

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
  beforeEach(() => {
    m.createTask.mockReset();
    m.featuresIndex.mockReset();
    m.featuresIndex.mockImplementation(async () => ({ features: [], chats: {} }));
    m.showToast.mockReset();
    m.meState.isChild = false;
  });

  // StrictMode-обёртка: приложение живёт в <StrictMode> (main.tsx:14), effects
  // прогоняются mount → cleanup → setup. mountedRef обязан восстанавливаться
  // в setup-фазе, иначе после remount onCreated теряется (вердикт Х3д, Major 1)
  it('двойной тап Создать — одна задача; успех под StrictMode зовёт onCreated', async () => {
    m.createTask.mockResolvedValue(task(9));
    const onCreated = vi.fn();
    const r = mount();
    await act(async () => {
      r.render(createElement(StrictMode, null,
        createElement(NewTaskDialog, { onCreated, onClose: () => {} })));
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
    // Успех доживает до колбэка даже после StrictMode-перемонтирования
    expect(onCreated).toHaveBeenCalledTimes(1);
  });

  it('отказ создания под StrictMode: тост-ошибка, кнопка разблокирована', async () => {
    m.createTask.mockRejectedValue(new Error('Сервер отклонил'));
    const r = mount();
    await act(async () => {
      r.render(createElement(StrictMode, null,
        createElement(NewTaskDialog, { onCreated: () => {}, onClose: () => {} })));
      for (let i = 0; i < 8; i++) await Promise.resolve();
    });
    const input = doc.querySelector('input') as HTMLInputElement;
    await typeIn(input, 'Отказ');
    await act(async () => {
      createBtn()!.click();
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    // Ветка ошибки на мобиле: тост, setSaving(null) — кнопка снова нажимается
    expect(m.showToast).toHaveBeenCalledWith('Не удалось создать задачу', 'Сервер отклонил', 'error');
    expect(createBtn()!.disabled).toBe(false);
  });

  it('ребёнок не зовёт api.tasks.featuresIndex; взрослый — зовёт', async () => {
    // Инвариант lib/featuresIndex.ts: ребёнок не стучится в взрослую ручку
    // индекса фич (дефект cc43582b) — гейт и в шторке NewTaskDialog
    m.meState.isChild = true;
    const r1 = mount();
    await act(async () => {
      r1.render(createElement(NewTaskDialog, { onCreated: () => {}, onClose: () => {} }));
      for (let i = 0; i < 8; i++) await Promise.resolve();
    });
    expect(m.featuresIndex).not.toHaveBeenCalled();
    act(() => { r1.unmount(); });
    m.featuresIndex.mockClear();

    m.meState.isChild = false;
    const r2 = mount();
    await act(async () => {
      r2.render(createElement(NewTaskDialog, { onCreated: () => {}, onClose: () => {} }));
      for (let i = 0; i < 8; i++) await Promise.resolve();
    });
    expect(m.featuresIndex).toHaveBeenCalledTimes(1);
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

// ─── Дизайн-блокеры 6a167b19 (сверка b33eef43) ───
// Пункт 2: доска не имела своих состояний загрузки — при первом отказе без
// сохранённых задач она показывала «Доска пуста» (сбой неотличим от пустоты).
// Теперь вызывающий (CalendarPage, TasksPanel) передаёт loading/error/onRetry.
// Пункт 1: сегменты «Список/Доска» (PillViewSwitcher, некомпактный вид) были
// целью ~31 (поля 7+7 при шрифте 12.5) — минимум приведён к TB.iconHitMobile.
//
// Мутации (вывод прогона — в отчёте задачи):
// (1) снять в TaskBoard ветку `if (error)` → «отказ доски» краснеет
//     (вместо ошибки — «Доска пуста»);
// (2) снять ветку `if (loading)` → «загрузка доски» краснеет;
// (3) убрать minHeight из PillViewSwitcher → сегменты-цели краснеют.
describe('дизайн-блокеры 6a167b19: доска — состояния отказа и загрузки', () => {
  // mount() пишет корень в модульный `root` — afterEach размонтирует его же
  const renderBoard = async (props: Record<string, unknown>) => {
    const r = mount();
    await act(async () => {
      r.render(createElement(TaskBoard, {
        tasks: [],
        columns: COLUMNS,
        projectsById: new Map(),
        onOpenTask: () => {},
        isMobile: true,
        quickAddProjectId: 'p1',
        scope: 'project' as const,
        inlineToolbar: false,
        ...props,
      }));
      for (let i = 0; i < 8; i++) await Promise.resolve();
    });
    return r;
  };

  it('отказ доски → ошибка с повтором, не «Доска пуста»', async () => {
    const onRetry = vi.fn();
    await renderBoard({ error: true, onRetry });
    expect(doc.body.textContent).toContain('Не удалось загрузить задачи');
    expect(doc.body.textContent, 'пустая доска при отказе — ложь').not.toContain('Доска пуста');
    expect(doc.querySelector('[data-testid="board-error"]')).not.toBeNull();
    // кнопка «Повторить» зовёт onRetry
    const retry = [...doc.querySelectorAll('button')].find(b => (b.textContent ?? '').includes('Повторить'));
    expect(retry, 'кнопка «Повторить» есть').toBeTruthy();
    await act(async () => { retry!.click(); });
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('загрузка доски → скелеты, не пустая доска', async () => {
    await renderBoard({ loading: true });
    expect(doc.querySelector('[data-testid="board-loading"]')).not.toBeNull();
    expect(doc.body.textContent, 'скелеты вместо «Доска пуста»').not.toContain('Доска пуста');
  });

  it('доказанно пустая доска (без отказов) — как прежде: «Доска пуста»', async () => {
    // контр-кейс перелечивания: без флагов loading/error доска остаётся прежней
    await renderBoard({});
    expect(doc.body.textContent).toContain('Доска пуста');
    expect(doc.querySelector('[data-testid="board-error"]')).toBeNull();
  });
});

describe('сегменты «Список/Доска»: тач-цель ≥ 40 (дизайн-блокеры 6a167b19)', () => {
  it('некомпактные сегменты PillViewSwitcher имеют minHeight по токену 40', async () => {
    const r = mount();
    await act(async () => {
      r.render(createElement(PillViewSwitcher, {
        value: 'status',
        options: [
          { value: 'status', label: 'Список', icon: null },
          { value: 'board', label: 'Доска', icon: null },
        ],
        onChange: () => {},
      }));
      for (let i = 0; i < 4; i++) await Promise.resolve();
    });
    const btns = [...doc.querySelectorAll('button')];
    expect(btns.length).toBe(2);
    for (const b of btns) {
      expect(b.style.minHeight, 'сегмент — тач-цель 40 (TB.iconHitMobile)').toBe('40px');
    }
  });
});