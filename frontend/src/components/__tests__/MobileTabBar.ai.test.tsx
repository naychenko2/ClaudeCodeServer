// Доработка 98b7a34e, пункт 2: AI-кнопка таббара вернула состояния плавающей FAB
// («Claude ждёт ответа», «работает», точка знакомства) и развилку тапа onFabClick.
// Окружение — fake-DOM mount (приём ProjectIntroMobile.test.tsx): шторка ждущих —
// портал на document.body.
//
// Мутации, которые обязан краснить этот набор:
//   • убрать чтение useAiAwaiting из AiButton → состояние не «awaiting»;
//   • убрать чтение useAiBusy → состояние не «busy»;
//   • убрать развилку тапа (всегда 'cc-open-ai') → ждущий чат не открывается;
//   • убрать условие знакомства → aria-label без точки и IntroDot не рисуется.
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  findNodeByAttr, installFakeDom, mount, reactProps, textNodes, uninstallFakeDom,
} from '../chat/__tests__/fakeDom';

// Состояния, которые тест выставляет на каждый кейс
const state = vi.hoisted(() => ({
  busy: false,
  awaiting: [] as { chatId: string; name: string; projectId?: string | null }[],
  me: { loaded: true, userId: 'u1', needsOnboarding: false, defaultPersonaId: null as string | null },
  face: null as { id: string } | null,
}));

vi.mock('../../lib/ai/busy', () => ({ useAiBusy: () => state.busy }));
vi.mock('../../lib/ai/awaiting', () => ({ useAiAwaiting: () => state.awaiting }));
vi.mock('../../lib/defaultPersona', () => ({ useMe: () => state.me }));
vi.mock('../../lib/contextPersona', () => ({ useContextPersona: () => state.face }));
// Навигация в ждущий чат — spy: проверяем, что тап ведёт именно туда
const openWaitingChat = vi.hoisted(() => vi.fn());
vi.mock('../../lib/ai/openWaitingChat', () => ({ openWaitingChat }));
// Препятствие плавающей кнопке (navRef таббара) — в тесте no-op
vi.mock('../../lib/ai/fabObstacle', () => ({ setFabObstacle: () => () => {} }));

const { MobileTabBar } = await import('../MobileTabBar');

type Node = Parameters<typeof findNodeByAttr>[0];

// Узел по НАЛИЧИЮ атрибута (data-state у окружности AI-кнопка принимает разные значения)
function findByAttrPresence(root: Node, attr: string): Node | null {
  let hit: Node | null = null;
  const walk = (x: Node) => {
    if (hit) return;
    if (x.nodeType === 1 && x.getAttribute(attr) !== null) { hit = x; return; }
    for (const c of x.childNodes) walk(c);
  };
  walk(root);
  return hit;
}

// Все узлы дерева, удовлетворяющие предикату (строки шторки-портала)
function findAll(root: Node, pred: (n: Node) => boolean): Node[] {
  const out: Node[] = [];
  const walk = (x: Node) => {
    if (x.nodeType === 1 && pred(x)) out.push(x);
    for (const c of x.childNodes) walk(c);
  };
  walk(root);
  return out;
}

const doc = () => (globalThis as unknown as { document: Node }).document;

function click(n: Node) {
  act(() => {
    (reactProps(n) as { onClick: () => void }).onClick();
  });
}

async function flush() {
  await act(async () => { await Promise.resolve(); });
}

// Окружность AI-кнопки (span.cc-fab с data-state) и её кнопка-родитель
function aiParts(container: Node) {
  const circle = findByAttrPresence(container, 'data-state');
  return { circle, button: circle?.parentElement ?? null };
}

let openedEvents: string[] = [];
function onOpenAi() { openedEvents.push('cc-open-ai'); }

beforeEach(() => {
  installFakeDom();
  state.busy = false;
  state.awaiting = [];
  state.me = { loaded: true, userId: 'u1', needsOnboarding: false, defaultPersonaId: null };
  state.face = null;
  openWaitingChat.mockReset();
  openedEvents = [];
  (globalThis as unknown as { window: { addEventListener: (t: string, f: () => void) => void } })
    .window.addEventListener('cc-open-ai', onOpenAi);
  globalThis.requestAnimationFrame = (() => 0) as unknown as (cb: FrameRequestCallback) => number;
  globalThis.cancelAnimationFrame = (() => {}) as unknown as (id: number) => void;
});
afterEach(() => {
  (globalThis as unknown as { window: { removeEventListener: (t: string, f: () => void) => void } })
    .window.removeEventListener('cc-open-ai', onOpenAi);
  uninstallFakeDom();
  vi.restoreAllMocks();
});

const mountBar = () => mount(<MobileTabBar value="chats" onTab={() => {}} />);

describe('AI-кнопка таббара · состояния (возврат после Ф4)', () => {
  it('покой: data-state="idle", без точки знакомства', () => {
    const { container } = mountBar();
    const { circle, button } = aiParts(container);
    expect(circle, 'окружность AI-кнопки не найдена').toBeTruthy();
    expect(circle!.getAttribute('data-state')).toBe('idle');
    expect(button!.getAttribute('aria-label')).toBe('AI-действия');
  });

  it('«Claude ждёт ответа»: data-state="awaiting" и правдивый aria-label', () => {
    state.awaiting = [{ chatId: 'c1', name: 'Ревью PR', projectId: null }];
    const { container } = mountBar();
    const { circle, button } = aiParts(container);
    expect(circle!.getAttribute('data-state')).toBe('awaiting');
    expect(button!.getAttribute('aria-label')).toContain('Claude ждёт ответа');
    expect(button!.getAttribute('aria-label')).toContain('Ревью PR');
  });

  it('«работает»: data-state="busy"', () => {
    state.busy = true;
    const { container } = mountBar();
    const { circle } = aiParts(container);
    expect(circle!.getAttribute('data-state')).toBe('busy');
  });

  it('приоритет состояний: awaitive важнее busy', () => {
    state.busy = true;
    state.awaiting = [{ chatId: 'c1', name: 'Чат', projectId: null }];
    const { container } = mountBar();
    const { circle } = aiParts(container);
    expect(circle!.getAttribute('data-state')).toBe('awaiting');
  });

  // Мутация «убрать условие знакомства» красит этот кейс: aria-label теряет суффикс
  it('знакомство не пройдено: суффикс в aria-label и точка IntroDot', () => {
    state.me = { loaded: true, userId: 'u1', needsOnboarding: true, defaultPersonaId: 'p1' };
    state.face = { id: 'p1' };
    const { container } = mountBar();
    const { circle, button } = aiParts(container);
    expect(button!.getAttribute('aria-label')).toContain('знакомство с ассистентом не пройдено');
    // IntroDot — сиблинг оправы внутри окружности: считаем aria-hidden-дети с фоном accent.
    // Проверяем косвенно но надёжно: внутри окружности есть узел с position:absolute и
    // border из C.bgMain (обводка точки) — у оправы/дуги обводки нет.
    const dot = [...circle!.childNodes].find(c =>
      c.nodeType === 1 && (c as Node).getAttribute('aria-hidden') !== null
      && String((c as Node).style?.border ?? '').includes('solid'));
    expect(dot, 'IntroDot не отрисован внутри окружности').toBeTruthy();
  });

  it('чужая дефолт-персона: точки знакомства нет (гейт лица)', () => {
    state.me = { loaded: true, userId: 'u1', needsOnboarding: true, defaultPersonaId: 'p1' };
    state.face = { id: 'other' };
    const { container } = mountBar();
    const { button } = aiParts(container);
    expect(button!.getAttribute('aria-label')).not.toContain('знакомство');
  });
});

describe('AI-кнопка таббара · развилка тапа (onFabClick)', () => {
  it('покой: тап шлёт cc-open-ai (палитру открывает AiLauncher)', () => {
    const { container } = mountBar();
    const { button } = aiParts(container);
    click(button!);
    expect(openWaitingChat).not.toHaveBeenCalled();
    expect(openedEvents).toContain('cc-open-ai');
  });

  // Мутация «убрать развилку (всегда cc-open-ai)» красит этот кейс
  it('ждёт один чат: тап ведёт в чат, палитру не открывает', () => {
    state.awaiting = [{ chatId: 'c1', name: 'Ревью PR', projectId: 'p1' }];
    const { container } = mountBar();
    const { button } = aiParts(container);
    click(button!);
    expect(openWaitingChat).toHaveBeenCalledTimes(1);
    expect(openWaitingChat.mock.calls[0][0]).toMatchObject({ chatId: 'c1', projectId: 'p1' });
    expect(openedEvents).not.toContain('cc-open-ai');
  });

  it('ждут несколько: тап поднимает шторку со списком, в чат не ведёт', async () => {
    state.awaiting = [
      { chatId: 'c1', name: 'Первый', projectId: null },
      { chatId: 'c2', name: 'Второй', projectId: null },
    ];
    const { container } = mountBar();
    const { button } = aiParts(container);
    click(button!);
    await flush();
    expect(openWaitingChat).not.toHaveBeenCalled();
    expect(openedEvents).not.toContain('cc-open-ai');
    // Шторка — портал на body: заголовок и обе строки списка
    const bodyText = textNodes(doc().body).join(' ');
    expect(bodyText).toContain('Ждут вашего ответа');
    expect(bodyText).toContain('Первый');
    expect(bodyText).toContain('Второй');
  });

  it('строка шторки: тап ведёт в чат и закрывает шторку', async () => {
    state.awaiting = [
      { chatId: 'c1', name: 'Первый', projectId: null },
      { chatId: 'c2', name: 'Второй', projectId: 'p2' },
    ];
    const { container } = mountBar();
    const { button } = aiParts(container);
    click(button!);
    await flush();
    // В шторке (портал на body) две строки; тап по второй — ведёт в чат c2
    const rows = findAll(doc().body, n =>
      n.nodeType === 1 && n.nodeName === 'BUTTON' && textNodes(n).join(' ').includes('Второй'));
    expect(rows.length, 'строка «Второй» в шторке не найдена').toBeGreaterThanOrEqual(1);
    click(rows[0]);
    await flush();
    expect(openWaitingChat).toHaveBeenCalledTimes(1);
    expect(openWaitingChat.mock.calls[0][0]).toMatchObject({ chatId: 'c2', projectId: 'p2' });
    // Шторка закрыта: заголовок исчез из body
    expect(textNodes(doc().body).join(' ')).not.toContain('Ждут вашего ответа');
  });
});