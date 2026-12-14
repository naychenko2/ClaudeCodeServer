// Минимальный фейк-DOM для createRoot в окружении node (без jsdom). React в клиентском
// рендере вызывает только то, что нужно для монтирования и делегирования событий: nodeType,
// связи родитель/потомок, add/removeEventListener, style, атрибуты, текст. Паттерн — как в
// gpuCard.test.ts; здесь — attribute-based поиск узлов (data-testid/aria-label), а не по тексту.
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

class FNode {
  nodeType = 3 as 1 | 3;
  nodeName = '#text';
  nodeValue = '';
  id = '';
  _tc = '';
  get textContent() { return this._tc; }
  set textContent(v: string) {
    this._tc = v;
    for (const c of [...this.childNodes]) this.removeChild(c);
    if (v) this.appendChild(this.ownerDocument.createTextNode(v));
  }
  parentElement: FNode | null = null;
  parentNode: FNode | null = null;
  childNodes: FNode[] = [];
  // children — только элементы (Array.from(probe.children) в WorkspacePage); childNodes — все
  get children(): FNode[] { return this.childNodes.filter(c => c.nodeType === 1); }
  firstChild: FNode | null = null;
  lastChild: FNode | null = null;
  nextSibling: FNode | null = null;
  previousSibling: FNode | null = null;
  ownerDocument: FDoc;
  // style — как в реальном DOM: объект с setProperty/removeProperty (chatGutter и др.
  // пишут CSS-переменные через них); plain-объект без методов роняет useLayoutEffect.
  style: Record<string, string> & { setProperty: (k: string, v: string) => void; removeProperty: (k: string) => void } = {
    setProperty: (k: string, v: string) => { (this.style as Record<string, string>)[k] = v; },
    removeProperty: (k: string) => { delete (this.style as Record<string, string>)[k]; },
  } as any;
  attributes: Record<string, string> = {};
  listeners: Record<string, Set<unknown>> = {};
  // :focus-visible (M1'): управляемое тестом — true = фокус пришёл с клавиатуры (Tab).
  // matches(':focus-visible') читает его; прочие селекторы — false (как в реальном DOM
  // для простого div: :focus-visible не совпадает без фокуса с клавиатуры).
  focusVisible = false;
  matches(selector: string): boolean {
    return selector === ':focus-visible' ? this.focusVisible : false;
  }

  constructor(doc: FDoc) { this.ownerDocument = doc; }

  appendChild(child: FNode): FNode { this._link(child, this.childNodes.length); return child; }
  insertBefore(child: FNode, ref: FNode | null): FNode {
    // Как в настоящем DOM: сначала узел снимается, потом вставляется перед ref. Если узел
    // уже стоял перед ref, его снятие сдвигает ref влево на один — без этой
    // поправки перестановка детей с ключами (React двигает их через insertBefore)
    // даёт неверный порядок.
    let i = ref ? this.childNodes.indexOf(ref) : this.childNodes.length;
    if (child.parentNode === this && this.childNodes.indexOf(child) < i) i -= 1;
    this._link(child, Math.max(0, i));
    return child;
  }
  removeChild(child: FNode): FNode {
    const i = this.childNodes.indexOf(child);
    if (i >= 0) this.childNodes.splice(i, 1);
    this._unlink(child);
    return child;
  }
  replaceChild(next: FNode, prev: FNode): FNode {
    this.insertBefore(next, prev);
    this.removeChild(prev);
    return prev;
  }
  contains(n: FNode): boolean {
    for (let c: FNode | null = n; c; c = c.parentNode) if (c === this) return true;
    return false;
  }
  addEventListener(t: string, f: unknown) { (this.listeners[t] ??= new Set()).add(f); }
  removeEventListener(t: string, f: unknown) { this.listeners[t]?.delete(f); }
  // select() у поля ввода (inline-редактор карточки чата выделяет текст при входе
  // в правку): в fakeDom выделения нет — метод нужен, чтобы эффект правки не падал
  select() {}
  // scrollTo у контейнеров-скроллеров (сброс прокрутки при переходах экранов):
  // прокрутки в fakeDom нет — no-op, чтобы mount-эффекты не падали
  scrollTo() {}
  setAttribute(n: string, v: unknown) { this.attributes[n] = String(v); }
  setAttributeNS() {}
  removeAttribute(n: string) { delete this.attributes[n]; }
  getAttribute(n: string) { return this.attributes[n] ?? null; }
  // focus() двигает document.activeElement (как в настоящем DOM): тестам фокуса
  // (перенос внутрь панели сносок, focus-trap шторки) нужно знать, кто сейчас фокуса
  focus() { this.ownerDocument.activeElement = this; }
  blur() { if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null; }
  scrollIntoView() {}
  // querySelector: атрибутные селекторы [attr="value"], в том числе составные —
  // несколько сразу ([role="tab"][aria-selected="true"] — экран этапа ищет активную
  // вкладку полосы); прочие формы — null (как раньше).
  querySelector(sel: string): FNode | null {
    const conds = [...sel.matchAll(/\[([a-zA-Z-]+)="([^"]*)"\]/g)];
    if (!conds.length || sel.replace(/\[[a-zA-Z-]+="[^"]*"\]/g, '').trim()) return null;
    let hit: FNode | null = null;
    const walk = (x: FNode) => {
      if (hit) return;
      if (x.nodeType === 1 && conds.every(([, attr, value]) => x.getAttribute(attr) === value)) { hit = x; return; }
      for (const c of x.childNodes) walk(c);
    };
    walk(this);
    return hit;
  }
  // querySelectorAll: тег-селекторы (через запятую: 'h1,h2,...') — useHeadings/FileViewer.
  // Прочие формы (атрибуты, классы) — пусто, как в реальном DOM для простого div.
  querySelectorAll(sel: string): FNode[] {
    const tags = sel.split(',').map(s => s.trim()).filter(Boolean);
    const out: FNode[] = [];
    const walk = (x: FNode) => {
      if (x.nodeType === 1 && tags.includes(x.nodeName.toLowerCase())) out.push(x);
      for (const c of x.childNodes) walk(c);
    };
    walk(this);
    return out;
  }
  // options <select> — option-потомки в порядке документа: React updateOptions перебирает
  // их при установке выбранного значения (setInitialProperties/updateWrapper), и без этого
  // геттера любой Select падает в тесте на «reading 'length' of undefined». .value/.selected
  // у option React читает/пишет как свойства — на FNode это обычные поля, не DOM-геттеры
  get options(): FNode[] { return this.childNodes.filter(c => c.nodeType === 1 && c.nodeName === 'OPTION'); }
  getBoundingClientRect() { return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 }; }

  _link(child: FNode, at: number) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    child.parentElement = this;
    this.childNodes.splice(at, 0, child);
    child.previousSibling = this.childNodes[at - 1] ?? null;
    child.nextSibling = this.childNodes[at + 1] ?? null;
    if (child.previousSibling) child.previousSibling.nextSibling = child;
    if (child.nextSibling) child.nextSibling.previousSibling = child;
    this._fixEdges();
  }
  _unlink(child: FNode) {
    if (child.previousSibling) child.previousSibling.nextSibling = child.nextSibling;
    if (child.nextSibling) child.nextSibling.previousSibling = child.previousSibling;
    child.parentNode = null;
    child.parentElement = null;
    this._fixEdges();
  }
  _fixEdges() {
    this.firstChild = this.childNodes[0] ?? null;
    this.lastChild = this.childNodes[this.childNodes.length - 1] ?? null;
  }
}

class FDoc {
  nodeType = 9;
  activeElement: FNode | null = null;
  documentElement: FNode | null = null;
  body: FNode;
  head: FNode;
  constructor() { this.body = this.createElement('body'); this.head = this.createElement('head'); this.body.appendChild(this.head); }
  // getElementById: по свойству id (RowNotice ставит el.id = 'cc-rownotice-style') или атрибуту
  getElementById(id: string): FNode | null {
    let hit: FNode | null = null;
    const walk = (x: FNode) => {
      if (hit) return;
      if (x.nodeType === 1 && (x.id === id || x.getAttribute('id') === id)) { hit = x; return; }
      for (const c of x.childNodes) walk(c);
    };
    walk(this.body);
    return hit;
  }
  createElement(tag: string) {
    const el = new FNode(this) as FNode;
    el.nodeType = 1;
    el.nodeName = tag.toUpperCase();
    (el as FNode & { tagName?: string }).tagName = tag.toUpperCase();
    return el;
  }
  // SVG-иконки (lucide): React создаёт их через createElementNS
  createElementNS(ns: string, tag: string) {
    const el = this.createElement(tag);
    (el as FNode & { namespaceURI?: string | null }).namespaceURI = ns;
    return el;
  }
  createTextNode(text: string) {
    const t = new FNode(this);
    t.nodeType = 3;
    t.nodeValue = text;
    t._tc = text;
    return t;
  }
  createComment(text: string) { return this.createTextNode(text); }
  // Подписка document — настоящая, не no-op: обработчик Esc у Modal (ui/Modal.tsx)
  // и ключевые слушатели ⋯-шторки висят именно на document. С no-op здесь тесты про
  // Esc проверяли бы вакуум: «не закрылась» верно и без всякого обработчика.
  listeners: Record<string, Set<unknown>> = {};
  addEventListener(t: string, f: unknown) { (this.listeners[t] ??= new Set()).add(f); }
  removeEventListener(t: string, f: unknown) { this.listeners[t]?.delete(f); }
}

// ── Глобальные: window (matchMedia для useIsMobile, dispatchEvent) + document (порталы) ──
let installed = false;
export function installFakeDom() {
  if (installed) return;
  installed = true;
  const fdoc = new FDoc();
  // Простая система событий window: addEventListener/removeEventListener/dispatchEvent
  // работают как в реальном DOM (раньше были no-op — достаточно, чтобы не падало).
  const winListeners: Record<string, Set<Function>> = {};
  const fwindow = {
    // window.event — react-dom читает его в отложенном колбэке scheduler; undefined не бросает
    event: undefined,
    dispatchEvent: (e: { type: string }) => {
      winListeners[e.type]?.forEach(fn => fn(e));
      return true;
    },
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    HTMLIFrameElement: class {},
    // WaitingIndicator и др. таймеры зовут window.setTimeout/clearTimeout — глобалы node
    setTimeout,
    clearTimeout,
    // PluginFrame и др. слушают window 'message' (postMessage моста); cc-draft-reply и
    // другие CustomEvent-подписки тоже вешаются сюда.
    addEventListener: (type: string, fn: Function) => { (winListeners[type] ??= new Set()).add(fn); },
    removeEventListener: (type: string, fn: Function) => { winListeners[type]?.delete(fn); },
  };
  (globalThis as { window?: unknown }).window = fwindow;
  (globalThis as { document?: unknown }).document = fdoc;
  // document.defaultView — окно, «в котором» живёт документ: без него @module-federation
  // runtime (kit → HubHeader → lib/modules) падает на evaluation: nativeGlobal = undefined
  // (паттерн — как в ownerLimitHint.test.ts: _doc.defaultView = _win)
  (fdoc as { defaultView?: unknown }).defaultView = fwindow;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
}
export function uninstallFakeDom() {
  if (!installed) return;
  installed = false;
  // window и document НЕ удаляем: асинхронный колбэк scheduler (window.event) может сработать
  // после afterAll, и «window is not defined» упал бы unhandled. Worker vitest изолирован — утечки нет.
  delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
}

// ── Рендер + поиск узлов ──
export function mount(node: ReactElement): { root: Root; container: FNode } {
  const doc = (globalThis as unknown as { document: FDoc }).document;
  const container = doc.createElement('div');
  const root = createRoot(container as unknown as Parameters<typeof createRoot>[0]);
  act(() => { root.render(node); });
  return { root, container };
}

// React держит props на узле под ключом __reactProps$<random>; возвращаем его (или null)
export function reactProps(n: FNode): Record<string, unknown> | null {
  const key = Object.keys(n).find(k => k.startsWith('__reactProps$'));
  return key ? (n as unknown as Record<string, unknown>)[key] as Record<string, unknown> : null;
}

// Узел по data-атрибуту (data-testid, aria-label и т. п.); обход дерева от контейнера
export function findNodeByAttr(container: FNode, attr: string, value: string): FNode | null {
  let hit: FNode | null = null;
  const walk = (x: FNode) => {
    if (hit) return;
    if (x.nodeType === 1 && x.getAttribute(attr) === value) { hit = x; return; }
    for (const c of x.childNodes) walk(c);
  };
  walk(container);
  return hit;
}

// Все текстовые ноды дерева (для проверок подписей)
export function textNodes(n: FNode, out: string[] = []): string[] {
  if (n.nodeType === 3) out.push(n.nodeValue);
  for (const c of n.childNodes) textNodes(c, out);
  return out;
}
