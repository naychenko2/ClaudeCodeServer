// Возврат в тот же чат (K5, M2-S1): восстановление позиции по билету —
// якорь + смещение, однократное погашение, чужой билет игнорируется, новый
// ответ не отматывает читающего, черновик не переносится, при потере прав
// сброс. Гарнизон — тот же, что у ChatPanel.branch.test.tsx: linkedom +
// createRoot, геометрия ленты подменяется accessors прототипа

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';

vi.hoisted(() => {
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true, writable: true,
    value: { language: 'ru-RU', onLine: true, userAgent: 'node' },
  });
});

const { window: win, document: doc } = parseHTML('<!doctype html><html><body></body></html>');
const nodeSetTimeout = globalThis.setTimeout.bind(globalThis);
const nodeClearTimeout = globalThis.clearTimeout.bind(globalThis);
Object.assign(win, {
  innerWidth: 360,
  matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }),
  setTimeout: (fn: () => void, ms?: number) => nodeSetTimeout(fn, ms),
  clearTimeout: (id: number) => { nodeClearTimeout(id); },
  requestAnimationFrame: (cb: (t: number) => void) => { cb(0); return 1; },
  cancelAnimationFrame: () => {},
  getSelection: () => null,
});
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
// RO-мок записывает пары (наблюдаемый элемент, колбэк): тест возврата дёргает
// колбэк контента — в браузере его будит смена бокса 0×0 ↔ живая, когда хозяин
// экрана прячет и снова показывает контейнер чата (display:none)
const roPairs: Array<{ el: unknown; cb: () => void }> = [];
vi.stubGlobal('ResizeObserver', class {
  cb: () => void;
  constructor(cb: () => void) { this.cb = cb; }
  observe(el: unknown) { roPairs.push({ el, cb: this.cb }); }
  unobserve() {}
  disconnect() {}
});
vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
vi.stubGlobal('requestAnimationFrame', (cb: (t: number) => void) => { cb(0); return 1; });
vi.stubGlobal('cancelAnimationFrame', () => {});
const lsStore: Record<string, string> = {};
vi.stubGlobal('localStorage', {
  length: 0, key: () => null,
  getItem: (k: string) => lsStore[k] ?? null,
  setItem: (k: string, v: string) => { lsStore[k] = v; },
  removeItem: (k: string) => { delete lsStore[k]; },
});
const ssWrites: Array<[string, string]> = [];
vi.stubGlobal('sessionStorage', {
  getItem: () => null,
  setItem: (k: string, v: string) => { ssWrites.push([k, v]); },
  removeItem: () => {},
});
vi.stubGlobal('getComputedStyle', () => ({ overflowY: 'visible', lineHeight: '', font: '', paddingLeft: '0px', paddingRight: '0px', getPropertyValue: () => '' }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Геометрия ленты: js-аксессоры прототипа, данные — в own-свойствах элемента
// (__scrollHeight и т.п.), которые выставляет ref-колбэк harness'а до layout-эффектов
for (const [prop, key] of [['scrollHeight', '__scrollHeight'], ['clientHeight', '__clientHeight'], ['scrollTop', '__scrollTop']]) {
  Object.defineProperty(win.HTMLElement.prototype, prop, {
    configurable: true,
    get(this: Record<string, unknown>) { return (this[key] as number) ?? 0; },
    set(this: Record<string, unknown>, v: number) { this[key] = v; },
  });
}

// Импорт после глобалов: граф хука не должен читать сторы до подстановки
const { useChatScroll } = await import('./useChatScroll');
const cr = await import('../lib/chatReturn');
const drafts = await import('../lib/drafts');

type Geom = { scrollHeight: number; clientHeight: number };

function Harness({ sessionId, count, geom, isHistoryLoading = false }: {
  sessionId: string; count: number; geom: Geom; isHistoryLoading?: boolean;
}) {
  const s = useChatScroll(sessionId, Array.from({ length: count }, (_, i) => ({ kind: 'text', text: `t${i}` }) as never), isHistoryLoading, true);
  return createElement('div', {
    id: 'scroller',
    ref: (el: HTMLDivElement | null) => {
      s.scrollRef.current = el;
      if (el) { (el as unknown as Record<string, number>).__scrollHeight = geom.scrollHeight; (el as unknown as Record<string, number>).__clientHeight = geom.clientHeight; }
    },
    onScroll: s.handleMessagesScroll,
  },
    createElement('div', { id: 'content', ref: s.contentRef },
      Array.from({ length: count }, (_, i) =>
        createElement('div', { key: i, 'data-feed-index': i }, `t${i}`))),
    createElement('div', { ref: s.bottomRef }),
  );
}

const GEOM: Geom = { scrollHeight: 1000, clientHeight: 500 };

function scroller(): HTMLDivElement {
  const el = doc.querySelector('#scroller') as unknown as HTMLDivElement | null;
  if (!el) throw new Error('лента не смонтирована');
  return el;
}
function top(): number { return (scroller() as unknown as Record<string, number>).__scrollTop ?? 0; }

let liveRoot: { unmount: () => void } | null = null;
async function render(p: { sessionId: string; count: number; geom?: Geom }) {
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  const root = createRoot(host as never);
  liveRoot = root;
  await act(async () => {
    root.render(createElement(Harness, { sessionId: p.sessionId, count: p.count, geom: p.geom ?? GEOM } as never));
  });
  return root;
}
async function reroot(root: { render: (n: ReturnType<typeof createElement>) => void }, p: { sessionId: string; count: number; geom?: Geom }) {
  await act(async () => {
    root.render(createElement(Harness, { sessionId: p.sessionId, count: p.count, geom: p.geom ?? GEOM }));
  });
}

beforeEach(() => {
  liveRoot?.unmount();
  liveRoot = null;
  cr.__test.clearAll();
  roPairs.length = 0;
  for (const el of Array.from(doc.querySelectorAll('#scroller'))) el.remove();
  ssWrites.length = 0;
  drafts.setDraft('s1', '');
  drafts.setDraft('s2', '');
  (win as unknown as { getSelection: () => unknown }).getSelection = () => null;
});

describe('K5 · restore — возврат по билету', () => {
  it('якорь и смещение: лента встаёт на записанную позицию, билет гасится', async () => {
    drafts.setDraft('s1', 'А если пойдём от причала?');
    cr.issueReturnTicket({ sessionId: 's1', scope: 'personal', source: 'hub', anchorMessageId: '1', scrollOffset: 120 });
    // Записи черновика (сетап теста) копим отдельно: смотрим, что во время
    // открытия чата никто ничего не пишет
    ssWrites.length = 0;
    await render({ sessionId: 's1', count: 3 });
    // Позиция применена: не конец (1000) и не ноль, а записанные 120
    expect(top()).toBe(120);
    // Погашение однократное: билета в сторе больше нет
    expect(cr.findReturnTicket('s1')).toBeNull();
    // Черновик не переносился и не очищается: живёт в своём чате, как и был
    expect(drafts.getDraft('s1')).toBe('А если пойдём от причала?');
    // Открытие чата не трогает хранилище черновиков
    expect(ssWrites.some(([k]) => k === 'cc_chat_drafts')).toBe(false);
  });

  it('без билета — обычное открытие в конце ленты', async () => {
    await render({ sessionId: 's1', count: 3 });
    expect(top()).toBe(GEOM.scrollHeight);
  });

  it('чужой билет не восстанавливается и не гасится', async () => {
    cr.issueReturnTicket({ sessionId: 's2', scope: 'personal', source: 'hub', anchorMessageId: '2', scrollOffset: 300 });
    await render({ sessionId: 's1', count: 3 });
    // Чат s1 открылся в конце: чужая позиция не применена
    expect(top()).toBe(GEOM.scrollHeight);
    // Билет s2 цел — его дождётся свой чат
    expect(cr.findReturnTicket('s2')?.scrollOffset).toBe(300);
  });

  it('смена чата: билет не применяется задним числом, свой чат восстанавливается', async () => {
    cr.issueReturnTicket({ sessionId: 's2', scope: 'personal', source: 'hub', anchorMessageId: '1', scrollOffset: 400 });
    const root = await render({ sessionId: 's1', count: 3 });
    expect(top()).toBe(GEOM.scrollHeight);
    // Переход в s2: билет этого чата находится при открытии и применяётся
    await reroot(root, { sessionId: 's2', count: 3 });
    expect(top()).toBe(400);
    expect(cr.findReturnTicket('s2')).toBeNull();
  });

  it('отзыв при потере прав: билета нет — чат в конце, без исключения', async () => {
    cr.issueReturnTicket({ sessionId: 's1', scope: 'personal', source: 'hub', anchorMessageId: '1', scrollOffset: 200 });
    cr.revokeReturnTickets();
    await render({ sessionId: 's1', count: 3 });
    expect(top()).toBe(GEOM.scrollHeight);
    expect(cr.findReturnTicket('s1')).toBeNull();
  });
});

describe('K5 · не отматывать читающего', () => {
  it('новый ответ после возврата сохраняет позицию и якорь', async () => {
    cr.issueReturnTicket({ sessionId: 's1', scope: 'personal', source: 'hub', anchorMessageId: '1', scrollOffset: 120 });
    const root = await render({ sessionId: 's1', count: 3 });
    expect(top()).toBe(120);
    // Пришёл новый ответ: лента в середине — Position держится, авто-докрутки нет
    await reroot(root, { sessionId: 's1', count: 4 });
    expect(top()).toBe(120);
  });

  it('выделение внутри ленты: новый ответ не уводит позицию под маркеры', async () => {
    // Без билета чат открыт в конце ленты (1000)
    const root = await render({ sessionId: 's1', count: 3 });
    expect(top()).toBe(GEOM.scrollHeight);
    // Выделение стоит внутри контента ленты (long-press на мобиле)
    const content = doc.querySelector('#content');
    (win as unknown as { getSelection: () => unknown }).getSelection = () => ({
      isCollapsed: false, rangeCount: 1,
      getRangeAt: () => ({ commonAncestorContainer: content }),
    });
    // Лента выросла (1400): при живом выделении программный сдвиг к низу запрещён —
    // позиция держится под маркерами (без стража hasSelectionIn тут стало бы 1400)
    await reroot(root, { sessionId: 's1', count: 4, geom: { scrollHeight: 1400, clientHeight: 500 } });
    expect(top()).toBe(GEOM.scrollHeight);
  });
});

describe('K5 · факт возврата — подхват билета спрятанным чатом (S1д)', () => {
  // Основной мобильный поток: уход в файл/ридер/задачу панель НЕ размонтирует —
  // хозяин экрана (WorkspacePage.tsx:3588) прячет контейнер display:none, и
  // reset-эффект хука (deps [scrollKey, sessionId]) при возврате не перезапустится.
  // Билет подхватывает подписка стора (lib/chatReturn), применение ждёт видимой
  // геометрии: страж в applyReturn. Браузер под display:none «забывает» позицию
  // прокрутки — тест моделирует это обнулением scrollTop
  function setGeom(g: Geom): void {
    const el = scroller() as unknown as Record<string, number>;
    el.__scrollHeight = g.scrollHeight;
    el.__clientHeight = g.clientHeight;
  }
  // В браузере этот колбэк будит ResizeObserver контента при смене бокса
  // 0×0 ↔ живая (уход/возврат через display:none)
  function fireContentRO(): void {
    const el = doc.querySelector('#content');
    for (const p of roPairs) if (el != null && p.el === el) p.cb();
  }

  it('уйти в файл и вернуться: лента встаёт на записанный якорь, билет погашен', async () => {
    await render({ sessionId: 's1', count: 3 });
    expect(top(), 'чат открыт в конце ленты').toBe(GEOM.scrollHeight);
    // Уход в файл: позиция измерена и билет выдан, пока панель ещё видима
    cr.issueReturnTicket({ sessionId: 's1', scope: 'project:p1', source: 'project', anchorMessageId: '1', scrollOffset: 120 });
    // Хозяин спрятал контейнер: геометрия нулевая, позиция в браузере сброшена
    setGeom({ scrollHeight: 0, clientHeight: 0 });
    (scroller() as unknown as Record<string, number>).__scrollTop = 0;
    // RO срабатывает на скрытии — билет НЕ гасится: по нулевой геометрии
    // позиция невосстановима, подхват откладывается до факта возврата
    fireContentRO();
    expect(cr.findReturnTicket('s1'), 'пока чат спрятан — билет цел').not.toBeNull();
    expect(top(), 'скрытая прокрутка не тронута').toBe(0);
    // Возврат: контейнер снова показан — RO контента зовёт applyReturn с живой геометрией
    setGeom(GEOM);
    fireContentRO();
    expect(top(), 'лента встала на записанное смещение').toBe(120);
    expect(cr.findReturnTicket('s1'), 'билет погашен однократно').toBeNull();
  });

  it('чужой билет спрятанный чат не подхватывает: возврат чист, чат в конце', async () => {
    await render({ sessionId: 's1', count: 3 });
    // Билет выдан уходу из ДРУГОГО чата (тот же хозяин — personal)
    cr.issueReturnTicket({ sessionId: 's2', scope: 'personal', source: 'hub', anchorMessageId: '1', scrollOffset: 300 });
    setGeom({ scrollHeight: 0, clientHeight: 0 });
    fireContentRO();
    setGeom(GEOM);
    fireContentRO();
    // Чужая позиция не применена: лента не встала на записанные у чата s2 300px
    expect(top(), 'позиция чужого чата не применена').not.toBe(300);
    // Чужой билет цел — его дождётся свой чат
    expect(cr.findReturnTicket('s2')?.scrollOffset).toBe(300);
  });
});
