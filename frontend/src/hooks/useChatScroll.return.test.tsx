// Возврат в тот же чат (K5, M2-S1): восстановление позиции по билету —
// якорь + смещение, однократное погашение, чужой билет игнорируется, новый
// ответ не отматывает читающего, черновик не переносится, при потере прав
// сброс. Гарнизон — тот же, что у ChatPanel.branch.test.tsx: linkedom +
// createRoot, геометрия ленты подменяется accessors прототипа

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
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

  // Q0д (дефект 3, критерий c2): выделение в ленте, снятое при уходе, возвращается
  // вместе с позицией. Замер: fake-выделение (range по текстовому узлу ленты);
  // уход выдаёт билет при ЖИВОЙ панели — снятие происходит в подписке стора,
  // до прятания контейнера. Мутация «не снимать/не восстанавливать range» — кейс
  // краснеет на нуле вызовов addRange
  it('выделение ленты возвращается при возврате: тот же range, позиция на месте', async () => {
    await render({ sessionId: 's1', count: 3 });
    // Выделение: текст второго элемента ленты (данные harness'а: «t1»)
    const content = doc.querySelector('#content') as any;
    const textNode = content.children[1].firstChild;
    const fakeRange = {
      startContainer: textNode, startOffset: 0,
      endContainer: textNode, endOffset: 2,
      commonAncestorContainer: content,
    };
    const added: unknown[] = [];
    (win as unknown as { getSelection: () => unknown }).getSelection = () => ({
      isCollapsed: false, rangeCount: 1,
      getRangeAt: () => fakeRange,
      removeAllRanges() {},
      addRange(r: unknown) { added.push(r); },
    });
    // Уход в файл: билет выдан, панель ещё видима — range снят (но не применён)
    cr.issueReturnTicket({ sessionId: 's1', scope: 'project:p1', source: 'project', anchorMessageId: '1', scrollOffset: 120 });
    expect(added, 'на снятии выделение не прикладывает').toHaveLength(0);
    // Хозяин спрятал контейнер и вернул: позиция и выделение встают вместе
    setGeom({ scrollHeight: 0, clientHeight: 0 });
    fireContentRO();
    setGeom(GEOM);
    fireContentRO();
    expect(top(), 'позиция восстановлена').toBe(120);
    expect(added, 'выделение не восстановлено при возврате').toHaveLength(1);
    expect(added[0], 'восстановлен тот же range').toBe(fakeRange);
    // Повторный проход (RO) не дублирует выделение: билет погашен один раз
    fireContentRO();
    expect(added, 'выделение не задвоено').toHaveLength(1);
  });

  it('выделение вне ленты не снимается: возврат чист, чужой range не приложен', async () => {
    await render({ sessionId: 's1', count: 3 });
    // Выделение ВНЕ scroll-контейнера (например, в композере): при уходе не
    // снимается — возврат не трогает чужое выделение
    const outside = doc.createElement('div');
    doc.body.appendChild(outside);
    const textNode = outside.appendChild(doc.createTextNode('внешний текст'));
    const outsideRange = {
      startContainer: textNode, startOffset: 0,
      endContainer: textNode, endOffset: 5,
      commonAncestorContainer: outside,
    };
    const added: unknown[] = [];
    (win as unknown as { getSelection: () => unknown }).getSelection = () => ({
      isCollapsed: false, rangeCount: 1,
      getRangeAt: () => outsideRange,
      removeAllRanges() {},
      addRange(r: unknown) { added.push(r); },
    });
    cr.issueReturnTicket({ sessionId: 's1', scope: 'project:p1', source: 'project', anchorMessageId: '1', scrollOffset: 120 });
    setGeom({ scrollHeight: 0, clientHeight: 0 });
    fireContentRO();
    setGeom(GEOM);
    fireContentRO();
    expect(top(), 'позиция восстановлена').toBe(120);
    expect(added, 'чужое (вне ленты) выделение не тронуто').toHaveLength(0);
    outside.remove();
  });

  // Q0д2 (дефект 451b43b6, high): выделение не переживает РЕАЛЬНЫЙ mousedown по
  // элементу ухода. Браузер сбрасывает window.getSelection() на mousedown — раньше
  // выдачи билета (клик по «Панели»/строке файла), и живой снимок захвата приходит
  // пустым: 24 → 0 символов. Проба повторяет порядок браузера диспатчем
  // mousedown+mouseup+click по кнопке «Панели» (у linkedom нет настоящей Selection,
  // поэтому дефолтное действие браузера — сброс выделения — смоделировано
  // слушателем mousedown кнопки):
  // 1) selectionchange с непустым range ленты — слушатель хука запоминает range;
  // 2) диспатч mousedown+mouseup+click по «Панели»: выделение сброшено; повторный
  //    selectionchange (в браузере он приходит асинхронно, уже схлопнутым) не
  //    очищает память — хранится ПОСЛЕДНИЙ НЕПУСТОЙ range;
  // 3) уход в файл: билет выдан — захват видит живой выделение пустым и обязан
  //    взять range из памяти слушателя;
  // 4) прячем контейнер и возвращаем: позиция и тот же range встают вместе.
  // На коде до Q0д2 проба красная: захват пустого живого выделения оставлял
  // savedRangeRef null, и на возврате addRange не вызывается
  it('выделение переживает mousedown ухода: range берётся из памяти selectionchange', async () => {
    await render({ sessionId: 's1', count: 3 });
    const content = doc.querySelector('#content') as any;
    const textNode = content.children[1].firstChild;
    const feedRange = {
      startContainer: textNode, startOffset: 0,
      endContainer: textNode, endOffset: 24,
      commonAncestorContainer: content,
    };
    const setSel = (s: unknown) => {
      (win as unknown as { getSelection: () => unknown }).getSelection = () => s;
    };
    // 1) Пользователь выделил текст ленты: живое непустое выделение + selectionchange
    setSel({
      isCollapsed: false, rangeCount: 1,
      getRangeAt: () => feedRange,
      removeAllRanges() {}, addRange() {},
    });
    doc.dispatchEvent(new win.Event('selectionchange'));
    // 2) Реальный клик по «Панели»: mousedown+mouseup+click. Дефолт браузера на
    //    mousedown — сброс выделения; смоделирован слушателем самой кнопки
    const panelsBtn = doc.createElement('button');
    panelsBtn.textContent = 'Панели';
    panelsBtn.addEventListener('mousedown', () => {
      setSel({ isCollapsed: true, rangeCount: 0, getRangeAt: () => { throw new Error('пустое выделение'); } });
    });
    doc.body.appendChild(panelsBtn);
    for (const type of ['mousedown', 'mouseup', 'click']) panelsBtn.dispatchEvent(new win.Event(type));
    // Схлопнутый selectionchange браузера после сброса — память не очищается
    doc.dispatchEvent(new win.Event('selectionchange'));
    // 3) Уход в файл: билет выдан — захват видит живой выделение пустым
    cr.issueReturnTicket({ sessionId: 's1', scope: 'project:p1', source: 'project', anchorMessageId: '1', scrollOffset: 120 });
    // 4) Хозяин спрятал контейнер и вернул: позиция и выделение встают вместе
    const added: unknown[] = [];
    setSel({
      isCollapsed: false, rangeCount: 1,
      getRangeAt: () => feedRange,
      removeAllRanges() {}, addRange(r: unknown) { added.push(r); },
    });
    setGeom({ scrollHeight: 0, clientHeight: 0 });
    fireContentRO();
    setGeom(GEOM);
    fireContentRO();
    expect(top(), 'позиция восстановлена').toBe(120);
    expect(added, 'выделение пережило mousedown ухода').toHaveLength(1);
    expect(added[0], 'возвращён тот же range').toBe(feedRange);
    panelsBtn.remove();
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

describe('K5 · потолок билета из подписки (S1д2)', () => {
  // Потолок 5 с и для билета, выданного смонтированному чату: уход в ридер
  // прячет панель display:none, reset-эффект и основной эффект потолка не
  // перезапускаются — часы запускает подписка стора (S1д2). Таймеры: потолок
  // хука — window.setTimeout(…, 5000), а харнес перебрасывает win.setTimeout
  // на nodeSetTimeout — на время этих тестов перезаписываю на ручной шедулер
  // (fakeTimersList ниже), afterEach возвращает node-версии
  let fakeTimersList: Array<{ fn: () => void; at: number } | null> = [];
  let fakeNow = 0;
  function advanceTimers(dt: number): void {
    fakeNow += dt;
    const due: Array<{ fn: () => void; i: number }> = [];
    fakeTimersList.forEach((t, i) => { if (t != null && t.at <= fakeNow) due.push({ fn: t.fn, i }); });
    for (const { i, fn } of due) { fakeTimersList[i] = null; fn(); }
  }
  beforeEach(() => {
    // Ручной шедулер вместо vi.useFakeTimers: лямбда «win.setTimeout →
    // globalThis.setTimeout» при фейковых таймерах витеста зацикливается
    // (globalThis.setTimeout резолвится в сам win.setTimeout). Шедулер помнит
    // (fn, дедлайн) и запускает досрочно вызовом advanceTimers(мс)
    fakeTimersList = [];
    fakeNow = 0;
    (win as unknown as { setTimeout: unknown }).setTimeout = (fn: () => void, ms?: number) => { fakeTimersList.push({ fn, at: fakeNow + (ms ?? 0) }); return fakeTimersList.length; };
    (win as unknown as { clearTimeout: unknown }).clearTimeout = (id: number) => { if (id >= 1 && id <= fakeTimersList.length) fakeTimersList[id - 1] = null; };
  });
  afterEach(() => {
    (win as unknown as { setTimeout: unknown }).setTimeout = (fn: () => void, ms?: number) => nodeSetTimeout(fn, ms);
    (win as unknown as { clearTimeout: unknown }).clearTimeout = (id: number) => { nodeClearTimeout(id); };
  });

  // В браузере этот колбэк будит ResizeObserver контента при смене бокса
  // 0×0 ↔ живая (уход/возврат через display:none)
  function fireContentRO(): void {
    const el = doc.querySelector('#content');
    for (const p of roPairs) if (el != null && p.el === el) p.cb();
  }

  it('билет из подписки с несуществующим якорем погашен потолком 5 с, лента следует за хвостом', async () => {
    const root = await render({ sessionId: 's1', count: 3 });
    expect(top()).toBe(GEOM.scrollHeight);
    // Уход в ридер: билет выдан смонтированному чату — подписка подхватывает
    // и запускает часы гашения
    cr.issueReturnTicket({ sessionId: 's1', scope: 'project:p1', source: 'project', anchorMessageId: '999', scrollOffset: 120 });
    // Хозяин спрятал контейнер: геометрия нулевая, scrollTop браузер сбросил
    const sc = scroller() as unknown as Record<string, number>;
    sc.__scrollHeight = 0;
    sc.__clientHeight = 0;
    sc.__scrollTop = 0;
    fireContentRO();
    expect(cr.findReturnTicket('s1'), 'пока чат спрятан — билет цел').not.toBeNull();
    // Возврат: геометрия живая, но якорь 999 в ленте не появится (окно ленты
    // выгрузило старые сообщения) — applyReturn ждёт, потолок должен погасить
    sc.__scrollHeight = GEOM.scrollHeight;
    sc.__clientHeight = GEOM.clientHeight;
    fireContentRO();
    expect(top()).toBe(0);
    // Потолок 5 с: билет погашен, ленту ведём в конец
    await act(async () => { advanceTimers(5200); });
    expect(cr.findReturnTicket('s1'), 'билет погашен потолком').toBeNull();
    expect(top(), 'лента в конце, а не на 0').toBe(GEOM.scrollHeight);
    // Новые сообщения: лента снова следует за хвостом (без потолка билет стоял
    // стеной в applyReturn, и лента оставалась на 0 до перезагрузки)
    await reroot(root, { sessionId: 's1', count: 4 });
    expect(top()).toBe(GEOM.scrollHeight);
  });

  // Проба ревьюера A2 (S1д3): потолок из выдачи истекает, пока чат скрыт, —
  // страж видимой геометрии гасит билет только при живой геометрии, и часы
  // сгорают вхолостую. Без перевзвода после возврата билет остаётся без потолка:
  // applyReturn ждёт несуществующий якорь вечно, лента стоит стеной до перезагрузки
  it('часы, истёкшие вхолостую в скрытом чате, перевзводятся: после возврата билет погашен, лента следует за хвостом', async () => {
    const root = await render({ sessionId: 's1', count: 3 });
    expect(top()).toBe(GEOM.scrollHeight);
    // Уход в ридер: билет с якорем, которого в ленте нет (999), — подхват подпиской, часы идут
    cr.issueReturnTicket({ sessionId: 's1', scope: 'project:p1', source: 'project', anchorMessageId: '999', scrollOffset: 120 });
    // Хозяин спрятал контейнер: геометрия 0×0, scrollTop браузер сбросил
    const sc = scroller() as unknown as Record<string, number>;
    sc.__scrollHeight = 0;
    sc.__clientHeight = 0;
    sc.__scrollTop = 0;
    fireContentRO();
    expect(cr.findReturnTicket('s1'), 'пока чат спрятан — билет цел').not.toBeNull();
    // Чат спрятан дольше потолка: часы истекают вхолостую — при верном коде
    // перевзвод держит билет живым, при прежнем потолок сгорает именно здесь
    await act(async () => { advanceTimers(6000); });
    expect(cr.findReturnTicket('s1'), 'скрытый чат дольше потолка — билет цел').not.toBeNull();
    // Возврат: геометрия живая, но якорь 999 в ленте не появится — потолок должен погасить
    sc.__scrollHeight = GEOM.scrollHeight;
    sc.__clientHeight = GEOM.clientHeight;
    fireContentRO();
    expect(top(), 'применения нет: якоря в ленте нет').toBe(0);
    // Перевзведённый потолок: ещё 5 с — билет погашен, ленту ведём в конец
    await act(async () => { advanceTimers(5200); });
    expect(cr.findReturnTicket('s1'), 'билет погашен перевзведённым потолком').toBeNull();
    // Новые сообщения: лента снова следует за хвостом (стоящий returnPendingRef
    // блокирует прилипание в layout-эффекте — до перезагрузки)
    await reroot(root, { sessionId: 's1', count: 4 });
    expect(top(), 'лента в конце, а не на 0').toBe(GEOM.scrollHeight);
  });

  it('скрытый чат дольше потолка: билет цел, возврат встаёт на записанную позицию', async () => {
    await render({ sessionId: 's1', count: 3 });
    cr.issueReturnTicket({ sessionId: 's1', scope: 'project:p1', source: 'project', anchorMessageId: '1', scrollOffset: 120 });
    // Хозяин спрятал контейнер: геометрия 0×0, scrollTop браузер сбросил
    const sc = scroller() as unknown as Record<string, number>;
    sc.__scrollHeight = 0;
    sc.__clientHeight = 0;
    sc.__scrollTop = 0;
    fireContentRO();
    // Потолок истекает при скрытом контейнере: билет НЕ гасится (страж видимой
    // геометрии) — позиция ждёт возврата, иначе возврат потеряет записанное место
    await act(async () => { advanceTimers(6000); });
    expect(cr.findReturnTicket('s1'), 'билет не гасится по нулевой геометрии').not.toBeNull();
    expect(sc.__scrollTop, 'скрытая прокрутка не тронута').toBe(0);
    // Возврат: RO контента зовёт applyReturn с живой геометрией — позиция применена
    sc.__scrollHeight = GEOM.scrollHeight;
    sc.__clientHeight = GEOM.clientHeight;
    fireContentRO();
    expect(top(), 'возврат встал на записанное смещение').toBe(120);
    expect(cr.findReturnTicket('s1'), 'билет погашен применением').toBeNull();
  });

  it('поздний якорь применяется, пока билет жив; потолок применённую позицию не перебивает', async () => {
    await render({ sessionId: 's1', count: 3 });
    cr.issueReturnTicket({ sessionId: 's1', scope: 'project:p1', source: 'project', anchorMessageId: '5', scrollOffset: 80 });
    // Якоря 5 в ленте ещё нет (в DOM 0..2) — applyReturn ждёт появления
    // Поздний якорь: сообщение дорисовано — RO контента зовёт applyReturn
    const content = doc.querySelector('#content');
    const anchor = doc.createElement('div');
    anchor.setAttribute('data-feed-index', '5');
    content?.appendChild(anchor);
    fireContentRO();
    expect(top(), 'поздний якорь применён').toBe(80);
    expect(cr.findReturnTicket('s1'), 'билет погашен применением').toBeNull();
    // Часы сняты применением: после их истечения применённая позиция на месте
    await act(async () => { advanceTimers(6000); });
    expect(top(), 'применённая позиция не сбрасывается в конец').toBe(80);
  });
});
