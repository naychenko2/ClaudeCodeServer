// Вердикт 1a5a0e5a, п.3: эффект замера десктопной доски хаба (ширина контейнера
// для colMin и edge-fade) регистрировал ResizeObserver только при смене
// [columns.length, windowWidth]. Первый проход эффекта видит скелет или ошибку —
// контейнер прокрутки в этот момент не смонтирован (ветки возврата ниже рендера),
// el===null. Когда контейнер появляется (конец загрузки, восстановление после
// ошибки, смена платформы), зависимости не менялись — замер ширины и индикаторы
// не подключались до ресайза окна или смены числа колонок. Проба на 1280: после
// скелета → контента и ошибки → успеха наблюдатель обязан зарегистрировать
// скролл-контейнер БЕЗ ресайза окна. Окружение — linkedom, как у mobileBoard.test.tsx.
//
// Мутации (вывод прогона — в отчёте задачи): вернуть зависимости эффекта
// TaskBoard'а на [columns.length, windowWidth] → краснеют оба кейса
// (наблюдатель не регистрируется после появления контейнера).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { parseHTML } from 'linkedom';

// Журнал наблюдений: стаб ResizeObserver пишет, какие элементы у него на observe()
const observed: unknown[] = [];

const { window: win, document: doc } = parseHTML('<!doctype html><html><body></body></html>');
// 1280 — десктопная ширина хаба: мобильная ветка доски не включается
const viewportWidth = 1280;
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
  innerWidth: viewportWidth,
  innerHeight: 800,
  location: { origin: 'http://localhost:5000', href: 'http://localhost:5000/#/calendar/board' },
  // dnd-kit и skeleton-kit могут дёргать rAF; в linkedom его нет
  requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});
(doc as unknown as { oninput?: unknown }).oninput = null;
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('ResizeObserver', class {
  observe(el: unknown) { observed.push(el); }
  unobserve() {} disconnect() {}
});
vi.stubGlobal('requestAnimationFrame', (cb: () => void) => setTimeout(cb, 0) as unknown as number);
vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const VIEW = {
  owner: { userId: 'u1', username: 'andrey', displayName: 'Андрей' },
  members: [] as unknown[],
  myRole: 'owner',
};

vi.mock('../../../lib/api', () => ({
  api: {
    tasks: { listAll: async () => [], search: async () => [] },
    projects: { list: async () => [], members: { list: async () => VIEW } },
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
vi.mock('../../projects/members/MessageAuthorLine', () => ({ loadView: () => Promise.resolve(VIEW) }));
vi.mock('../../chatContext/useContextButton', () => ({
  useContextButton: () => ({ available: false, inContext: false, title: '', toggle: () => {} }),
}));

// react/react-dom после стабов (canUseDOM вычисляется на загрузке react-dom)
const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { TaskBoard } = await import('../board/TaskBoard');

const COLUMNS = [
  { id: 'todo', name: 'Сделать', category: 'todo' as const },
  { id: 'inProgress', name: 'В работе', category: 'inProgress' as const },
  { id: 'done', name: 'Готово', category: 'done' as const },
];

let root: ReturnType<typeof createRoot> | null = null;

// Один и тот же root и один и тот же набор пропсов, меняется только переданный
// флаг состояния: колонки (ссылка COLUMNS) и ширина окна постоянны — сменить
// columns.length или windowWidth проба не может
async function renderBoard(props: Record<string, unknown>) {
  if (!root) {
    const host = doc.createElement('div');
    doc.body.appendChild(host);
    root = createRoot(host as unknown as HTMLElement);
  }
  await act(async () => {
    root!.render(createElement(TaskBoard, {
      tasks: [],
      columns: COLUMNS,
      projectsById: new Map(),
      onOpenTask: () => {},
      isMobile: false,
      scope: 'hub' as const,
      // тулбар не при чём: проба про скролл-контейнер и наблюдатель
      inlineToolbar: false,
      ...props,
    }));
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });
}

afterEach(() => {
  act(() => { root?.unmount(); });
  root = null;
  observed.length = 0;
  doc.body.innerHTML = '';
});

// Наблюдатели именно скролл-контейнера доски (класс cc-board-scroll): чужие
// ResizeObserver (если появятся в дереве) в подсчёт не берём
const scrollObserved = () => observed.filter(el => (el as HTMLElement)?.className === 'cc-board-scroll');
const scrollContainer = () => doc.querySelector('.cc-board-scroll');

describe('наблюдатель десктопной доски: контейнер появляется — замер подключается (вердикт 1a5a0e5a, п.3)', { timeout: 60_000 }, () => {
  it('скелет (loading) → контент на 1280: ResizeObserver регистрирует контейнер без ресайза окна', async () => {
    await renderBoard({ loading: true });
    expect(doc.querySelector('[data-testid="board-loading"]')).not.toBeNull();
    expect(scrollContainer(), 'на скелете контейнера прокрутки нет').toBeNull();
    expect(scrollObserved(), 'на скелете наблюдателю нечего регистрировать').toHaveLength(0);

    // Единственное изменение — loading. Колонки и ширина окна те же
    await renderBoard({ loading: false });
    expect(scrollContainer(), 'контент — контейнер прокрутки появился').not.toBeNull();
    expect(scrollObserved(), 'замер подключён без ресайза окна').toHaveLength(1);
    expect(scrollObserved()[0]).toBe(scrollContainer());
  });

  it('ошибка → успех: после восстановления контейнер тоже получает наблюдателя', async () => {
    await renderBoard({ error: true });
    expect(doc.querySelector('[data-testid="board-error"]')).not.toBeNull();
    expect(scrollContainer(), 'в ошибке контейнера нет').toBeNull();
    expect(scrollObserved()).toHaveLength(0);

    await renderBoard({ error: false, loading: false });
    expect(scrollContainer()).not.toBeNull();
    expect(scrollObserved(), 'переход ошибка→успех зарегистрирован').toHaveLength(1);
    expect(scrollObserved()[0]).toBe(scrollContainer());
  });
});