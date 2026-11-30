// === X-3 (хвост ревью R-L3): мемоизация производных глобального списка (L3-аналог
// кейсов SessionList) ===
// filteredChats/scoped мемоизированы (ChatList.tsx): рендер с неизменными зависимостями
// их не пересчитывает; смена зависимости даёт ровно один пересчёт соответствующего
// среза. До этого аналог был доказан только на SessionList — здесь он же для ChatList.
// Измерение:
//   • счётчик построений производных — тестовый шов __builds (ChatList.tsx);
//   • число замеров L1 (cpw2:group-tree) — ровно один на каждое исполнение useMemo
//     дерева (тот же маркер, что в SessionList).
// Доказательство самого ререндера — смена isMobile: она не является зависимостью
// ни одного мемо, но видна в DOM (отступ карточки 12px→16px, ChatCard.tsx:1005).

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatList, __builds } from '../ChatList';
import type { Session } from '../../types';

// signalr: как в SessionList.test.ts — подписки не открывают соединение (HttpConnection
// роняет resolveUrl без полного window.location), bgWork-присутность на монтаже
// подписывает через onMessage — мокаем, чтобы не тянуть настоящий транспорт
vi.mock('../../lib/signalr', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/signalr')>();
  const noop = () => () => {};
  return { ...orig, onMessage: noop, onReconnected: noop, onGitStatusChanged: noop, onFilesChanged: noop, joinUser: noop };
});

// Обёртка настоящего тулбара: рендерит как он, но записывает пропсы — смену фильтров
// кейс делает его patch (паттерн W4-FB3 из SessionList.test.ts)
const toolbarProps = vi.hoisted(() => [] as { patch?: (p: Record<string, unknown>) => void }[]);
vi.mock('../ChatListToolbar', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../ChatListToolbar')>();
  return { ...orig, ChatListToolbar: (props: Parameters<typeof orig.ChatListToolbar>[0]) => {
    toolbarProps.push(props);
    return createElement(orig.ChatListToolbar, props);
  } };
});

// Окружение node — localStorage нет; минимальная реализация на Map (как в SessionList.test.ts)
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

// _FakeNode — тот же минимальный fake-DOM, что в SessionList.test.ts (общего шва
// в репозитории нет: каждый файл держит свой)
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
  // useHoverWarm (useSession) в cleanup зовёт window.clearTimeout — в node его нет
  setTimeout: () => 0, clearTimeout: () => {},
  matchMedia: (q: string) => ({ matches: false, media: q, addEventListener: () => {}, removeEventListener: () => {}, onchange: null, dispatchEvent: () => true }),
};
_doc.defaultView = (globalThis as any).window;
// PanelShell (ui) в mount-эффекте зовёт голый requestAnimationFrame (PanelShell.tsx:139) —
// в node его нет; анимация появления на проверку мемоизации не влияет
globalThis.requestAnimationFrame = (() => 0) as unknown as (cb: FrameRequestCallback) => number;
globalThis.cancelAnimationFrame = (() => {}) as unknown as (id: number) => void;

// Живые монтажи, которые кейс оставил неснятыми, снимаются после каждого теста:
// живой монтаж подписан на чужие сторы и перечитывается на чужих тестах — его
// пересчёт портит любой счётчик (паттерн L3 из SessionList.test.ts)
const leakedRoots: ReturnType<typeof createRoot>[] = [];
afterEach(() => { for (const r of leakedRoots.splice(0).reverse()) r.unmount(); });

const sChat = (id: string, over: Partial<Session> = {}): Session => ({
  id, projectId: '', name: `CL ${id}`, mode: 'auto', status: 'waiting', messageCount: 0,
  createdAt: '2026-10-18T10:00:00Z', updatedAt: '2026-10-18T10:00:00Z', origin: 'manual', ...over,
} as Session);

const measureCount = (name: string) => performance.getEntriesByName(name).filter(e => e.entryType === 'measure').length;
const snap = () => ({ filtered: __builds.filtered, scoped: __builds.scoped, tree: measureCount('cpw2:group-tree') });

// Название чата в DOM — span title={displayName} (ChatCard.tsx:1137): по нему и видим
// карточку (текстовые узлы в fake-DOM ненадёжны — одиночный текст React кладёт в
// textContent самого элемента)
const hasTitle = (n: _FakeNode, title: string): boolean => {
  if (n._attrs['title'] === title) return true;
  for (const c of n.childNodes) if (hasTitle(c, title)) return true;
  return false;
};
// Отступ карточки по имени: от span с title вверх до корневого узла карточки —
// он единственный её предок с cursor:'pointer' и заданным paddingRight (внутренний
// слой текста тоже имеет paddingRight, но 0 и без курсора, ChatCard.tsx:1074).
// 12px обычный / 16px мобильный (ChatCard.tsx:1005) — доказательство, что ререндер
// с новой разметкой случился
const cardPadRight = (root: _FakeNode, title: string): string | undefined => {
  const findSpan = (n: _FakeNode): _FakeNode | null => {
    if (n._attrs['title'] === title) return n;
    for (const c of n.childNodes) { const r = findSpan(c); if (r) return r; }
    return null;
  };
  let n: _FakeNode | null = findSpan(root);
  while (n) {
    if (n.style && n.style.cursor === 'pointer' && n.style.paddingRight !== undefined) return n.style.paddingRight;
    n = n.parentElement;
  }
  return undefined;
};

async function mountCL(chats: Session[]) {
  performance.clearMarks(); performance.clearMeasures();
  __builds.filtered = 0; __builds.scoped = 0;
  toolbarProps.length = 0;
  store.clear();
  store.set('cc_chat_filters:global', JSON.stringify({ groupBy: 'days', sortOrder: 'newest' }));
  const container = new _FakeNode();
  const root = createRoot(container);
  leakedRoots.push(root); // кейс снимает сам; при падении — снимет afterEach
  const render = (p: { chats?: Session[]; isMobile?: boolean } = {}) => act(async () => {
    root.render(createElement(ChatList, {
      chats: p.chats ?? chats, activeId: null, onSelect: () => {}, onNew: () => {},
      onEdited: () => {}, onDeleted: () => {}, onArchive: () => {}, isMobile: p.isMobile,
    }));
  });
  await render();
  return { container, root, render };
}

describe('ChatList: L3 мемоизация производных (аналог SessionList)', () => {
  it('рендер с неизменными зависимостями: ни одного пересчёта производных и дерева', async () => {
    const { container, root, render } = await mountCL([sChat('c1'), sChat('c2'), sChat('c3')]);
    const base = snap();
    // sanity: первый монтаж построил всё — без этого «ноль пересчётов» была бы пустой проверкой
    expect(base.filtered, 'filteredChats построен').toBeGreaterThanOrEqual(1);
    expect(base.scoped, 'scoped построен').toBeGreaterThanOrEqual(1);
    expect(base.tree, 'дерево списка построено').toBeGreaterThanOrEqual(1);
    expect(hasTitle(container, 'CL c1'), 'карточка на экране').toBe(true);

    // Ререндер без смены зависимостей любого мемо (isMobile — только разметка).
    // Доказательство, что рендер случился: мобильный отступ карточки (16px).
    await render({ isMobile: true });
    expect(cardPadRight(container, 'CL c1'), 'ререндер произошёл: мобильный отступ карточки появился').toBe('16px');
    const after = snap();
    expect(after, 'с теми же зависимостями не пересчитано ничего').toEqual(base);
    root.unmount();
  });

  it('смена фильтров (поиск): ровно один пересчёт filtered и дерева; scoped не тронут', async () => {
    const { root, render } = await mountCL([sChat('c1'), sChat('c2'), sChat('c3')]);
    const base = snap();
    const patch = (toolbarProps[toolbarProps.length - 1] as { patch?: (p: { search: string }) => void }).patch;
    expect(patch, 'тулбар получил patch').toBeTruthy();
    await act(async () => { patch!({ search: 'zzz-нет-таких' }); });
    const after = snap();
    expect(after.filtered - base.filtered, 'filteredChats — ровно один пересчёт').toBe(1);
    expect(after.tree - base.tree, 'дерево — ровно один пересчёт (зависит от фильтров)').toBe(1);
    expect(after.scoped - base.scoped, 'scoped зависит только от archivedOnly').toBe(0);
    root.unmount();
  });

  it('смена оси «Архивные»: ровно один пересчёт scoped; он же у filtered и дерева', async () => {
    const { root } = await mountCL([sChat('c1'), sChat('c2', { isArchived: true }), sChat('c3')]);
    const base = snap();
    const patch = (toolbarProps[toolbarProps.length - 1] as { patch?: (p: { archivedOnly: boolean }) => void }).patch;
    expect(patch, 'тулбар получил patch').toBeTruthy();
    await act(async () => { patch!({ archivedOnly: true }); });
    const after = snap();
    expect(after.scoped - base.scoped, 'scoped — ровно один пересчёт на свою ось').toBe(1);
    // filtered и дерево зависят от filters целиком — смена archivedOnly их тоже касается
    expect(after.filtered - base.filtered).toBe(1);
    expect(after.tree - base.tree).toBe(1);
    root.unmount();
  });

  it('новый массив chats: ровно один пересчёт filtered, scoped и дерева', async () => {
    const base0 = [sChat('c1'), sChat('c2'), sChat('c3')];
    const { root, render } = await mountCL(base0);
    const base = snap();
    // Тот же состав, но новый массив — новый источник данных: пересчёт обязан быть,
    // ровно один на каждый мемо (ссылочная сверка зависимостей React)
    await render({ chats: [...base0] });
    const after = snap();
    expect(after.filtered - base.filtered).toBe(1);
    expect(after.scoped - base.scoped).toBe(1);
    expect(after.tree - base.tree).toBe(1);
    root.unmount();
  });
});
