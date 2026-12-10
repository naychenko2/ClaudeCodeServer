// Р-8/Р-7 (волна мобильного редизайна, screens-hub.md «Чаты · раздел»):
// мобильный хаб «Чаты» — строки во всю ширину холста и карточка приглашения
// в потоке списка. Проверяется конечное состояние мобильного рендера ChatList:
//   • c1: контейнер списка (data-testid="chats-scroll") — боковые поля 0;
//     мобильная строка ChatCard — без фона карточки-острова и без скругления,
//     активная строка сохраняет заливку состояния;
//   • c2: scrollHeader (карточка приглашения) — потомок chats-scroll и стоит
//     до первой строки чата в порядке обхода: список и карточка в одном потоке,
//     карточка уезжает вместе со списком.
// Десктопная ветка — «вне шага» (mobileRow только мобила).
//
// Окружение — fake-DOM из ChatList.memo.test.ts (в репозитории общего шва нет:
// каждый файл держит свой). Текст ищется по текстовым узлам в обход: у fake-узлов
// textContent элемента не выводится автоматически — React кладёт текст отдельными
// текстовыми узлами (nodeType 3).

import { act, createElement } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { ChatList } from '../ChatList';
import { IntroInviteCard } from '../../features/onboarding/IntroInviteCard';
import { C } from '../../lib/design';
import type { Persona, Session } from '../../types';

// signalr: как в ChatList.memo.test.ts — подписки не открывают соединение
vi.mock('../../lib/signalr', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/signalr')>();
  const noop = () => () => {};
  return { ...orig, onMessage: noop, onReconnected: noop, onGitStatusChanged: noop, onFilesChanged: noop, joinUser: noop };
});
// PersonaAvatar тянет lib/api и AgentSelector; в карточке приглашения он —
// чистая декорация (как в OnboardingMobile.test.tsx)
vi.mock('../../features/personas/PersonaAvatar', () => ({
  PersonaAvatar: () => null,
}));

// === fake-DOM (паттерн ChatList.memo.test.ts) ===
const store = new Map<string, string>();
globalThis.localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, String(v)); },
  removeItem: (k: string) => { store.delete(k); },
  clear: () => store.clear(),
  key: () => null,
  get length() { return store.size; },
} as Storage;
const sstore = new Map<string, string>();
(globalThis as any).sessionStorage = {
  getItem: (k: string) => sstore.get(k) ?? null,
  setItem: (k: string, v: string) => { sstore.set(k, String(v)); },
  removeItem: (k: string) => { sstore.delete(k); },
  clear: () => sstore.clear(),
  key: () => null,
  get length() { return sstore.size; },
} as Storage;

class _FakeNode {
  nodeType = 1;
  nodeName = 'div';
  childNodes: _FakeNode[] = [];
  parentElement: _FakeNode | null = null;
  _attrs: Record<string, string> = {};
  style: any = { setProperty: () => {} };
  textContent = '';
  getBoundingClientRect() { return { top: 0, left: 0, right: 100, bottom: 30, width: 100, height: 30, x: 0, y: 0, toJSON() { return {}; } }; }
  focus() {}
  blur() {}
  setAttribute(k: string, v: string) { this._attrs[k] = String(v); }
  getAttribute(k: string) { return this._attrs[k] ?? null; }
  removeAttribute(k: string) { delete this._attrs[k]; }
  get firstChild() { return this.childNodes[0] ?? null; }
  appendChild(c: _FakeNode) { c.parentElement = this; this.childNodes.push(c); return c; }
  insertBefore(c: _FakeNode, ref: _FakeNode | null) {
    c.parentElement = this;
    if (ref == null) this.childNodes.push(c);
    else { const i = this.childNodes.indexOf(ref); if (i >= 0) this.childNodes.splice(i, 0, c); else this.childNodes.push(c); }
    return c;
  }
  removeChild(c: _FakeNode) { const i = this.childNodes.indexOf(c); if (i >= 0) this.childNodes.splice(i, 1); c.parentElement = null; return c; }
  _listeners: Record<string, ((e: any) => void)[]> = {};
  get ownerDocument() { return _doc; }
  get tagName() { return this.nodeName.toUpperCase(); }
  addEventListener = (type: string, h: (e: any) => void) => { (this._listeners[type] ??= []).push(h); };
  removeEventListener = (type: string, h: (e: any) => void) => { const a = this._listeners[type]; if (a) { const i = a.indexOf(h); if (i >= 0) a.splice(i, 1); } };
}
class _FakeIframe {}
const _doc: any = {
  createElement: (t: string) => { const n = new _FakeNode(); n.nodeName = t; return n; },
  createElementNS: (_ns: string, t: string) => { const n = new _FakeNode(); n.nodeName = t; return n; },
  createTextNode: (t: string) => { const n = new _FakeNode(); n.nodeType = 3; n.textContent = t; return n; },
  createComment: (t: string) => { const n = new _FakeNode(); n.nodeType = 8; n.textContent = t; return n; },
  body: new _FakeNode(),
  documentElement: new _FakeNode(),
  getElementById: () => null,
  addEventListener: () => {},
  removeEventListener: () => {},
};
(globalThis as any).document = _doc;
(globalThis as any).window = {
  document: _doc, defaultView: null,
  HTMLIFrameElement: _FakeIframe, HTMLInputElement: class {}, HTMLSelectElement: class {}, HTMLTextAreaElement: class {},
  addEventListener: () => {}, removeEventListener: () => {}, location: { href: '' }, navigator: { userAgent: 'test' },
  setTimeout: () => 0, clearTimeout: () => {},
  matchMedia: (q: string) => ({ matches: false, media: q, addEventListener: () => {}, removeEventListener: () => {}, onchange: null, dispatchEvent: () => true }),
};
_doc.defaultView = (globalThis as any).window;
globalThis.requestAnimationFrame = (() => 0) as unknown as (cb: FrameRequestCallback) => number;
globalThis.cancelAnimationFrame = (() => {}) as unknown as (id: number) => void;

// === обход дерева ===

// Все узлы поддерева в порядке обхода (pre-order) — для сверки «кто раньше в потоке»
function collect(n: _FakeNode, out: _FakeNode[] = []): _FakeNode[] {
  out.push(n);
  for (const c of n.childNodes) collect(c, out);
  return out;
}

function findByAttr(root: _FakeNode, name: string, value: string): _FakeNode | null {
  for (const n of collect(root)) if (n._attrs[name] === value) return n;
  return null;
}

// Узел, несущий подстроку текста. React в fake-DOM кладёт ОДИНОЧНЫЙ текст
// прямо в textContent хост-элемента (паттерн ChatList.memo.test.ts), а у
// многодетных узлов (кнопка с иконкой) текст едет отдельным текстовым узлом —
// поэтому ищем по textContent у ЛЮБОГО узла, не отбирая по nodeType.
function findText(root: _FakeNode, sub: string): _FakeNode | null {
  for (const n of collect(root)) if (n.textContent.includes(sub)) return n;
  return null;
}

function findSpanByTitle(root: _FakeNode, title: string): _FakeNode | null {
  for (const n of collect(root)) if (n._attrs['title'] === title) return n;
  return null;
}

// Внутренний слой карточки: от span с title вверх до первого предка с
// cursor:'pointer' и заданным paddingRight (паттерн ChatList.memo.test.ts)
function cardInnerLayer(root: _FakeNode, title: string): _FakeNode | null {
  let n = findSpanByTitle(root, title);
  while (n) {
    if (n.style && n.style.cursor === 'pointer' && n.style.paddingRight !== undefined) return n;
    n = n.parentElement!;
  }
  return null;
}

// === фикстуры ===

const sChat = (id: string, over: Partial<Session> = {}): Session => ({
  id, projectId: '', name: `CL ${id}`, mode: 'auto', status: 'waiting', messageCount: 0,
  createdAt: '2026-10-18T10:00:00Z', updatedAt: '2026-10-18T10:00:00Z', origin: 'manual', ...over,
} as Session);

const persona = (over: Partial<Persona> = {}): Persona => ({
  id: 'p-1', ownerId: 'u-1', name: 'Ника', role: 'Личный помощник',
  handle: 'nika', scope: 'global',
  avatar: { kind: 'initials', color: 'orange' },
  memoryEnabled: false,
  ...over,
} as Persona);

async function mountMobile(opts: { chats?: Session[]; activeId?: string | null; scrollHeader?: ReactNode; groupBy?: string; truncated?: boolean } = {}) {
  store.clear();
  // По умолчанию плоский список (groupBy 'none') — строки без группировки по дням
  store.set('cc_chat_filters:global', JSON.stringify({ groupBy: opts.groupBy ?? 'none', sortOrder: 'newest' }));
  const container = new _FakeNode();
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(ChatList, {
      chats: opts.chats ?? [sChat('c1'), sChat('c2')],
      activeId: opts.activeId ?? null,
      onSelect: () => {}, onNew: () => {},
      onEdited: () => {}, onDeleted: () => {}, onArchive: () => {},
      isMobile: true,
      scrollHeader: opts.scrollHeader,
      truncated: opts.truncated,
    }));
  });
  return { container, root };
}

describe('Р-8: мобильные строки чатов — во всю ширину холста', () => {
  it('контейнер списка: боковые поля 0 (строка = ширине вьюпорта)', async () => {
    const { container, root } = await mountMobile();
    const scroll = findByAttr(container, 'data-testid', 'chats-scroll');
    expect(scroll, 'контейнер прокрутки с testid есть').toBeTruthy();
    // Мутация «вернуть поля 8px» краснит: контейнер возвращает боковые поля.
    // React пишет шортхенд 'padding' целиком — сверяем его значение
    expect(scroll!.style.padding).toBe('4px 0 8px');
    root.unmount();
  });

  it('строка в покое: без фона карточки и без скругления', async () => {
    // Покой — спокойный статус (finished, alpha=0): без перелива строка
    // прозрачна и стоит на холсте. 'waiting' светится (STATUS_GLOW.alpha=55) —
    // под переливом фон зеркалит cardBg десктопа и непрозрачен (см. ниже)
    const { container, root } = await mountMobile({
      chats: [sChat('c1', { status: 'finished' }), sChat('c2', { status: 'finished' })],
    });
    const row = cardInnerLayer(container, 'CL c1');
    expect(row, 'внутренний слой строки найден').toBeTruthy();
    // Мутация «вернуть cardBg/ROW_R» краснит: строка снова остров.
    // React записывает нулевой radius как '0' (px не добавляется к нулю)
    expect(row!.style.background).toBe('transparent');
    expect(row!.style.borderRadius).toBe('0');
    root.unmount();
  });

  it('активная строка сохраняет заливку состояния', async () => {
    // Спокойный статус (finished, alpha=0): заливка активного показывается.
    // Под переливом (hasGlow) её гасит правило R-Р8х 2 — см. ниже
    const { container, root } = await mountMobile({
      chats: [sChat('c1', { status: 'finished' }), sChat('c2', { status: 'finished' })],
      activeId: 'c1',
    });
    const row = cardInnerLayer(container, 'CL c1');
    expect(row).toBeTruthy();
    // Активное состояние — не фон-остров, а заливка выбора (accentMuted)
    expect(row!.style.background).toContain('accent-muted');
    root.unmount();
  });
});

describe('Р-Р8х: разделитель только между соседями и hasGlow под активным чатом', () => {
  it('плоский список: линия у соседей есть, у последней строки нет', async () => {
    const { container, root } = await mountMobile({ chats: [sChat('c1'), sChat('c2')] });
    const row1 = cardInnerLayer(container, 'CL c1');
    const row2 = cardInnerLayer(container, 'CL c2');
    expect(row1, 'первая строка найдена').toBeTruthy();
    expect(row2, 'последняя строка найдена').toBeTruthy();
    // Мутация «вернуть 'none' у последней строки» краснит: базовая рамка
    // карточки задаёт и низ, 'none' снимала бы сторону, и высота строки
    // отличалась бы от соседних на 1 px (хвосты R-Р8х 1). Мутация «вернуть
    // видимую черту на каждой строке» тоже краснит: хвостовая строка с чертой
    expect(row1!.style.borderBottom).toBe(`1px solid ${C.borderLight}`);
    expect(row2!.style.borderBottom).toBe('1px solid transparent');
    root.unmount();
  });

  it('группировка по дням: у последней строки каждой группы линии нет, между соседями — есть', async () => {
    const today = new Date();
    const yesterday = new Date(today.getTime() - 86_400_000);
    const iso = (d: Date) => d.toISOString();
    const { container, root } = await mountMobile({
      groupBy: 'days',
      chats: [
        // Два чата сегодняшнего дня (одна группа) + один вчерашний (вторая группа)
        sChat('c1', { createdAt: iso(today), updatedAt: iso(today) }),
        sChat('c2', { createdAt: iso(today), updatedAt: iso(today) }),
        sChat('c3', { createdAt: iso(yesterday), updatedAt: iso(yesterday) }),
      ],
    });
    const row1 = cardInnerLayer(container, 'CL c1');
    const row2 = cardInnerLayer(container, 'CL c2');
    const row3 = cardInnerLayer(container, 'CL c3');
    expect(row1).toBeTruthy();
    expect(row2).toBeTruthy();
    expect(row3).toBeTruthy();
    // Внутри группы дней линия между соседями
    expect(row1!.style.borderBottom).toBe(`1px solid ${C.borderLight}`);
    // У последней строки группы видимой черты нет (прозрачная линия — габарит,
    // см. тест плоского списка): она не соседствует с подписью следующего дня
    expect(row2!.style.borderBottom).toBe('1px solid transparent');
    expect(row3!.style.borderBottom).toBe('1px solid transparent');
    root.unmount();
  });

  it('hasGlow + активная строка: под переливом заливка не показывается, фон — bgWhite (зеркало cardBg)', async () => {
    // 'working' — статусный перелив (STATUS_GLOW.working.alpha=60, breath)
    const { container, root } = await mountMobile({
      chats: [sChat('c1', { status: 'working' }), sChat('c2', { status: 'finished' })],
      activeId: 'c1',
    });
    const row = cardInnerLayer(container, 'CL c1');
    expect(row).toBeTruthy();
    // Мутация «вернуть isActive ? accentMuted» краснит: заливка под переливом вернулась.
    // Мутация «вернуть 'transparent'» тоже краснит: слой перелива подмешался бы
    // к фону холста, и оттенок тинта отличался бы от десктопного (хвосты R-Р8х 2)
    expect(row!.style.background).toBe(C.bgWhite);
    root.unmount();
  });
});

describe('X-Chats-Truncated: пометка «показаны не все чаты»', () => {
  it('пришёл признак обрезки — пометка есть над списком', async () => {
    const { container, root } = await mountMobile({ truncated: true });
    const scroll = findByAttr(container, 'data-testid', 'chats-scroll');
    expect(findText(scroll!, 'Показаны не все чаты'), 'пометки об обрезке нет').toBeTruthy();
    root.unmount();
  });

  it('признака нет — пометки нет (тихо)', async () => {
    const { container, root } = await mountMobile();
    const scroll = findByAttr(container, 'data-testid', 'chats-scroll');
    expect(findText(scroll!, 'Показаны не все чаты')).toBeNull();
    root.unmount();
  });
});

describe('Р-7: карточка приглашения — в потоке списка', () => {
  const invite = () => createElement(IntroInviteCard, {
    persona: persona(), isMobile: true, onStart: () => {}, onPickAnother: () => {},
  });

  it('IntroInviteCard — потомок chats-scroll и стоит до первой строки чата', async () => {
    const { container, root } = await mountMobile({ scrollHeader: invite() });
    const scroll = findByAttr(container, 'data-testid', 'chats-scroll');
    expect(scroll).toBeTruthy();
    // Карточка — потомок контейнера прокрутки: ищется внутри него
    const inviteText = findText(scroll!, 'Ваш ассистент пока стандартный');
    expect(inviteText, 'карточка приглашения внутри chats-scroll').toBeTruthy();
    // Порядок потока: подпись карточки раньше первой строки чата
    const order = collect(scroll!);
    const inviteIdx = order.indexOf(inviteText!);
    const rowSpan = findSpanByTitle(scroll!, 'CL c1');
    expect(rowSpan, 'первая строка чата на месте').toBeTruthy();
    expect(order.indexOf(rowSpan!)).toBeGreaterThan(inviteIdx);
    root.unmount();
  });

  it('без приглашения контейнер начинается со списка: подписи карточки нет', async () => {
    const { container, root } = await mountMobile();
    const scroll = findByAttr(container, 'data-testid', 'chats-scroll');
    expect(findText(scroll!, 'Ваш ассистент пока стандартный')).toBeNull();
    expect(findSpanByTitle(scroll!, 'CL c1')).toBeTruthy();
    root.unmount();
  });
});