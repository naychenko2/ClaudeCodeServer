// Кламп groupBy в SessionList (Минор 1 по R4): недоступный режим
// сохранённый в localStorage groupBy='features' не должен уводить список в режим фич
// (иначе — EmptyState «Фич пока нет» без пункта «Фичи» в тулбаре). Клампим к 'days',
// как 'subjects' в глобальном списке (ChatList.tsx); при включённом флаге значение
// из хранилища снова работает.
//
// Окружение node (без jsdom): renderToStaticMarkup (SSR) — effects не идут, поэтому
// sessions остаются пустыми; различие режимов ловим по строке «Фич пока нет», которая
// есть ТОЛЬКО в режиме фич (и зависит от индекса фич, а не от sessions).
// После FI-1 reset() стора = «ещё не загружено» (в режиме фич — строка «Загружаем
// фичи…»); «Фич пока нет» даёт только явный пустой ГОТОВЫЙ индекс (EMPTY_READY).

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __builds, reportNewChatError, SessionList } from './SessionList';
import { markChatRead } from '../lib/chatReadState';
import { setAllFlags } from '../lib/featureFlags';
import { __test as featuresIndexTest } from '../lib/featuresIndex';
import { ALL_FEATURE_KINDS, type FeatureKind } from '../lib/chatFilters';
import type { Project } from '../types';

// useSubjectRun — useSyncExternalStore БЕЗ getServerSnapshot: legacy-SSR-рендерер
// (renderToStaticMarkup) его роняет. В моих кейсах subjectsMode всегда false, поэтому
// значение хука не потребляется — достаточно заглушки (остальные экспорты сохраняем).
vi.mock('../lib/chatSubjects', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../lib/chatSubjects')>();
  return { ...orig, useSubjectRun: () => null as never };
});

// signalr: подписки не открывают соединение (HttpConnection роняет resolveUrl('/hubs/session')
// без полного window.location), но onMessage ЗАХВАТЫВАЕТ обработчики: кейс S2d-F2 сам
// зовёт их с событием — реакция проверяется на настоящем сторе списка
const { msgHandlers } = vi.hoisted(() => ({ msgHandlers: [] as ((msg: unknown) => void)[] }));
const toastMock = vi.hoisted(() => vi.fn());
vi.mock('../lib/signalr', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../lib/signalr')>();
  const noop = () => () => {};
  const capture = (fn: (msg: unknown) => void) => { msgHandlers.push(fn); return () => { const i = msgHandlers.indexOf(fn); if (i >= 0) msgHandlers.splice(i, 1); }; };
  return { ...orig, onMessage: capture, onReconnected: noop, onGitStatusChanged: noop, onFilesChanged: noop, joinUser: noop };
});
// toast: мокаем целиком — нейтральное сообщение об уходе приватного чата проверяется по вызову
vi.mock('../lib/toast', () => ({ showToast: toastMock }));

// Окружение node — localStorage нет; минимальная реализация на Map (как в chatFilters.test.ts)
const store = new Map<string, string>();
globalThis.localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, String(v)); },
  removeItem: (k: string) => { store.delete(k); },
  clear: () => store.clear(),
  key: () => null,
  get length() { return store.size; },
} as Storage;
// sessionStorage — как localStorage (git.ts:joinUserGroup читает/пишет в него)
const sstore = new Map<string, string>();
(globalThis as any).sessionStorage = {
  getItem: (k: string) => sstore.get(k) ?? null,
  setItem: (k: string, v: string) => { sstore.set(k, String(v)); },
  removeItem: (k: string) => { sstore.delete(k); },
  clear: () => sstore.clear(),
  key: () => null,
  get length() { return sstore.size; },
} as Storage;

// Минимальный проект: SessionList в рендере читает id, tagRegistry, subjectRegistry,
// subjectsSweepSince (остальные поля эффектов — в SSR не идут).
const project: Project = {
  id: 'p1', name: 'Проект', rootPath: '/p', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  tagRegistry: [], subjectRegistry: [], subjectsSweepSince: null,
} as Project;

// Пустой ГОТОВЫЙ индекс: ответ «фич нет» — отличается от «ещё не загружено» (reset()).
const EMPTY_READY: import('../types/featureIndex').FeaturesIndex = { features: [], chats: {} };

// Рендер списка: groupBy, сохранённый в хранилище.
// Индекс фич: без index — сброшен («ещё не загружено», в режиме фич — «Загружаем
// фичи…»); с index — положен явный срез (пустой даёт «Фич пока нет»).
function renderList(
  _featuresOn: boolean,
  storedGroupBy: string,
  index?: import('../types/featureIndex').FeaturesIndex,
): string {
  store.clear();
  featuresIndexTest.reset();
  if (index) featuresIndexTest.setIndex('p1', index);
  store.set('cc_chat_filters:p1', JSON.stringify({ groupBy: storedGroupBy, sortOrder: 'newest' }));
  return renderToStaticMarkup(
    createElement(SessionList, { project, activeSession: null, onSelect: () => {} }),
  );
}

// Монтажи, которые кейс оставил живым (не вызвал unmount), снимаются после каждого
// теста: живой монтаж подписан на readState/agentsPresence/SignalR и перечитывается
// на чужих тестах — чужой пересчёт портит любой счётчик пересчётов (L3-кейсы)
const leakedRoots: ReturnType<typeof createRoot>[] = [];
afterEach(() => {
  for (const r of leakedRoots.splice(0).reverse()) r.unmount();
});

beforeEach(() => {
  store.clear();
  setAllFlags({});
  featuresIndexTest.reset();
  indexGate = null;
});

describe('SessionList: groupBy из хранилища', () => {
  it('groupBy=features → режим фич («Фич пока нет» при пустом индексе)', () => {
    // Пустой ГОТОВЫЙ индекс: после FI-1 его надо положить явно (reset() = «не готово»)
    const html = renderList(true, 'features', EMPTY_READY);
    // Режим фичи включился: пустой индекс → её пустое состояние
    expect(html).toContain('Фич пока нет');
  });

  it('groupBy=days (обычное значение) → режим «Дни», без «Фич пока нет»', () => {
    const html = renderList(true, 'days');
    expect(html).not.toContain('Фич пока нет');
  });
});

// M1′: «Фич пока нет» — по содержимому (inline), не height:100%.
// До фикса EmptyState тянулся на всю высоту панели, а под ним (в «Без фичи»)
// стояли обычные чаты. inline — контейнер по содержимому.
describe('SessionList: M1′ «Фич пока нет» по содержимому', () => {
  it('пустой индекс: «Фич пока нет» без height:100% (inline)', () => {
    const html = renderList(true, 'features', EMPTY_READY);
    expect(html).toContain('Фич пока нет');
    expect(html).not.toContain('height:100%');
  });
});

// === FI-2: строка загрузки вместо «Без фичи» ===
// Первый вход в проект (индекс ещё не готов): режим «Фичи» рисует одну строку
// «Загружаем фичи…» — ни «Без фичи», ни «Фич пока нет», ни ветки «Дни» ниже.
// Иначе приход индекса переносит все карточки из контейнера «no-feature» в группы
// и весь список монтируется заново (баг Андрея). Мутация: убрать featuresReady из
// условия featureGroups → вместо null — пустой массив групп (sessions в SSR пусты,
// «Без фичи» нет) → вместо строки загрузки рисуется «Фич пока нет» (пустой индекс) →
// первый кейс красный по assert’у на «Фич пока нет».
describe('SessionList: FI-2 строка загрузки, пока индекс не готов', () => {
  it('индекс не готов (reset без setIndex): «Загружаем фичи…», без «Без фичи» и «Фич пока нет»', () => {
    const html = renderList(true, 'features');
    expect(html).toContain('Загружаем фичи…');
    expect(html).not.toContain('Без фичи');
    expect(html).not.toContain('Фич пока нет');
  });

  it('пустой ГОТОВЫЙ индекс: «Загружаем фичи…» нет, «Фич пока нет» есть', () => {
    const html = renderList(true, 'features', EMPTY_READY);
    expect(html).not.toContain('Загружаем фичи…');
    expect(html).toContain('Фич пока нет');
  });
});

// n3 (волна 2, «Показывать закрытые фичи · N» в тумблере FilterBar) — тест снят в Ф-2.2:
// тумблера больше нет (Ф-2.1), его место заняла ось featureKinds. Число «Закрытые»
// проверяется тестом заголовка секции (data-closed-count) в блоке Ф-2.2 ниже.

// === M4: закрытые фичи раскрываются (по featureId через expandedFeatureGroups) ===
// До фикса закрытая фича была статичной строкой (expanded={false}, onToggle={() => {}}).
// Теперь — как открытые группы: раскрытие по featureId через общий expandedFeatureGroups,
// дерево buildGroupTree. SSR (renderToStaticMarkup) effects не гоняет → sessions пусты и
// группа закрытой фичи не рисуется; для раскрытия нужен createRoot (effects идут):
// минимальный DOM-шим + mock api.sessions.list.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Session } from '../types';

class _FakeNode {
  nodeType = 1;
  nodeName = 'div';
  childNodes: _FakeNode[] = [];
  parentElement: _FakeNode | null = null;
  _attrs: Record<string, string> = {};
  style: any = { setProperty: () => {} };
  textContent = '';
  // Рамка для позиционирования поповера FilterBar (toggleOpen → getBoundingClientRect)
  getBoundingClientRect() { return { top: 0, left: 0, right: 100, bottom: 30, width: 100, height: 30, x: 0, y: 0, toJSON() { return {}; } }; }
  // Поповер FilterBar фокусирует поле поиска (useListAutoFocus) — focus/blur на узле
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
    else { const i = this.childNodes.indexOf(ref); this.childNodes.splice(i < 0 ? this.childNodes.length : i, 0, c); }
    return c;
  }
  removeChild(c: _FakeNode) { const i = this.childNodes.indexOf(c); if (i >= 0) this.childNodes.splice(i, 1); c.parentElement = null; return c; }
  _listeners: Record<string, ((e: any) => void)[]> = {};
  get ownerDocument() { return _doc; }
  get tagName() { return this.nodeName.toUpperCase(); }
  addEventListener = (type: string, h: (e: any) => void) => { (this._listeners[type] ??= []).push(h); };
  removeEventListener = (type: string, h: (e: any) => void) => { const a = this._listeners[type]; if (a) { const i = a.indexOf(h); if (i >= 0) a.splice(i, 1); } };
  // React 19 вешает слушатели на корневой контейнер: «клик» = вызов их с событием,
  // чей target — кликнутый узел (синтетическая диспетчеризация идёт по target)
  fireClick(target: _FakeNode) {
    const ev: any = { type: 'click', target, currentTarget: this, bubbles: true, cancelable: true,
      preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {}, nativeEvent: null };
    ev.nativeEvent = ev;
    for (const h of this._listeners['click'] ?? []) h(ev);
  }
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
  // useHoverWarm (useSession.ts:461) в cleanup зовёт window.clearTimeout — в node его нет
  setTimeout: () => 0, clearTimeout: () => {},
  // useIsTouch (breakpoints.ts) — matchMedia при открытии поповера FilterBar (useListAutoFocus)
  matchMedia: (q: string) => ({ matches: false, media: q, addEventListener: () => {}, removeEventListener: () => {}, onchange: null, dispatchEvent: () => true }),
};
_doc.defaultView = (globalThis as any).window;
// К1: openChatById диспатчит cc-open-url/cc-open-chat на window — без dispatchEvent
// клик по строке ключевого чата падал бы; рекордер событий позволяет проверить переход.
const windowEvents: { type: string; detail?: unknown }[] = [];
(globalThis as any).window.dispatchEvent = (e: { type: string; detail?: unknown }) => {
  windowEvents.push({ type: e.type, detail: e.detail });
  return true;
};

let mockSessions: Session[] = [];
// api.chats.get для кейса S2d-F2: поведение задаёт сам кейс (404 — «чата для тебя нет»,
// 200 — свежая копия с privateToUserId)
let getImpl: (id: string) => Promise<Session> = async () => { throw { status: 404 }; };
// useFeaturesIndex (effects) сам зовёт api.tasks.featuresIndex и setIndex-ит результат:
// без мока он падает (нет сервера) → сброс в EMPTY, и группа фичи не рисуется
let mockIndex: import('../types/featureIndex').FeaturesIndex = { features: [], chats: {} };
// Гейт запроса индекса: когда положен — fetch не возвращается, стор держит состояние
// «индекс не готов» (кейс FI-4 «Чатов пока нет» рядом со строкой загрузки)
let indexGate: Promise<void> | null = null;
// Счётчик запросов индекса: «один запрос на проект» — секция FilterBar фич не
// должна плодить второй fetch (индекс приходит из SessionList, не из FilterBar)
let indexCalls = 0;
vi.mock('../lib/api', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../lib/api')>();
  return { ...orig, api: { ...orig.api,
    sessions: { ...orig.api.sessions, list: async () => mockSessions },
    tasks: { ...orig.api.tasks, featuresIndex: async () => { indexCalls++; if (indexGate) await indexGate; return mockIndex; } },
    chats: { ...orig.api.chats, get: (id: string) => getImpl(id) },
  } };
});

// Сериализованное дерево fake-DOM → строка (для проверок aria-expanded/содержимого)
function _serialize(n: _FakeNode): string {
  let out = n.nodeType === 3 ? n.textContent : `<${n.nodeName} aria-expanded="${n._attrs['aria-expanded'] ?? ''}" data-feature-state="${n._attrs['data-feature-state'] ?? ''}">`;
  for (const c of n.childNodes) out += _serialize(c);
  if (n.nodeType === 1) out += `</${n.nodeName}>`;
  return out;
}

describe('SessionList: M4 закрытые фичи раскрываются', () => {
  const closedFeat = (id: string) => ({
    featureId: id, title: `Закрыта ${id}`, projectId: 'p1', bucket: 'closed' as const,
    kind: 'closed' as const, attention: null, rail: [], chips: ['closed' as const],
    stepsAccepted: 0, stepsTotal: 0, loops: 0, now0: null, lastActivityAt: null, summary: null,
    keySessionId: null, keyArchived: false, keyProjectId: null, chatCount: 1,
  });
  const sess = (id: string): Session => ({
    id, projectId: 'p1', mode: 'auto', status: 'finished', messageCount: 0,
    createdAt: '2026-10-18T10:00:00Z', updatedAt: '2026-10-18T10:00:00Z',
    origin: 'manual',
  } as Session);

  it('закрытая фича: по умолчанию свёрнута, после toggle — раскрыта (aria-expanded)', async () => {
    featuresIndexTest.reset();
    const idx = { features: [closedFeat('c1')], chats: { 'c1-chat': [{ featureId: 'c1', kind: 'executor', taskRole: null, stepRef: null, lane: null }] } };
    featuresIndexTest.setIndex('p1', idx);
    mockIndex = idx; // эффект useFeaturesIndex не сбрасывает индекс в EMPTY
    mockSessions = [sess('c1-chat')];
    store.clear();
    store.set('cc_chat_filters:p1', JSON.stringify({ groupBy: 'features', sortOrder: 'newest' }));

    const container = new _FakeNode();
    const root = createRoot(container);
    await act(async () => { root.render(createElement(SessionList, { project, activeSession: null, onSelect: () => {} })); });

    // Раскрытие группы — кнопка-шеврон (data-testid="feature-group-chevron"): после Ф1.3
    // data-testid="feature-group-header" — обёртка div (без aria-expanded/onClick), а
    // aria-expanded и клик живут на шевроне. Ищем шеврон, а не обёртку.
    const findChevron = (): _FakeNode | null => {
      const walk = (n: _FakeNode): _FakeNode | null => {
        if (n._attrs['data-testid'] === 'feature-group-chevron') return n;
        for (const c of n.childNodes) { const r = walk(c); if (r) return r; }
        return null;
      };
      return walk(container);
    };
    // FS-FL2b: секция «Закрытые · N ›» свёрнута — раскрываем её строку-переключатель
    const closedToggle = (function find(n: _FakeNode): _FakeNode | null {
      if (n._attrs['data-testid'] === 'closed-section-toggle') return n;
      for (const c of n.childNodes) { const r = find(c); if (r) return r; }
      return null;
    })(container);
    expect(closedToggle, 'строки «Закрытые · N ›» нет').not.toBeNull();
    await act(async () => { container.fireClick(closedToggle!); });
    // По умолчанию свёрнута (aria-expanded="false" на шевроне)
    let chevron = findChevron();
    expect(chevron).not.toBeNull();
    expect(chevron!._attrs['aria-expanded']).toBe('false');
    // Клик по шеврону: до фикса onToggle был no-op (aria-expanded не менялся)
    await act(async () => { container.fireClick(chevron!); });
    // После клика — раскрыта: React может пересоздать узел, ищем заново
    chevron = findChevron();
    expect(chevron).not.toBeNull();
    expect(chevron!._attrs['aria-expanded']).toBe('true');
    root.unmount();
  });
});

// === К1: ключевой чат вне среза группы (архив / чужой проект) ===
// Строка-ссылка рисуется в renderFeatureGroup по keySessionId (синтетический Session
// не создаётся): свёрнутая закрытая фича — одна строка под заголовком группы; строка
// не зависит от фильтров чата (F2) и от свёрнутости. Клик — openChatById (api.chats.get
// — мок выше; переход — событие на window).
describe('SessionList: K1 ключевой чат вне среза группы', () => {
  const closedFeat = (id: string, over: Record<string, unknown> = {}) => ({
    featureId: id, title: `Закрыта ${id}`, projectId: 'p1', bucket: 'closed' as const,
    kind: 'closed' as const, attention: null, rail: [], chips: ['closed' as const],
    stepsAccepted: 0, stepsTotal: 0, loops: 0, now0: null, lastActivityAt: null, summary: null,
    keySessionId: null, keyArchived: false, keyProjectId: null, chatCount: 1,
    ...over,
  });
  const sess = (id: string): Session => ({
    id, projectId: 'p1', mode: 'auto', status: 'finished', messageCount: 0,
    createdAt: '2026-10-18T10:00:00Z', updatedAt: '2026-10-18T10:00:00Z',
    origin: 'manual',
  } as Session);
  const link = (featureId: string, kind = 'executor') =>
    ({ featureId, kind, taskRole: null, stepRef: null, lane: null });

  function findByTestId(root: _FakeNode, testid: string): _FakeNode | null {
    const walk = (n: _FakeNode): _FakeNode | null => {
      if (n._attrs['data-testid'] === testid) return n;
      for (const c of n.childNodes) { const r = walk(c); if (r) return r; }
      return null;
    };
    return walk(root);
  }

  // Текст fake-DOM: React кладёт текст то в собственный textContent элемента
  // (одиночный текстовый ребёнок), то в текстовый узел (создание — textContent,
  // обновление — nodeValue); общий _serialize файла читает только textContent
  // узлов и текст не видит (тот же приём, что у textTree ниже и в FileViewer.test).
  const textOf = (n: _FakeNode): string => {
    let out = n.nodeType === 3
      ? String((n as unknown as { nodeValue?: string }).nodeValue ?? n.textContent ?? '')
      : (n.textContent || '');
    for (const c of n.childNodes) out += textOf(c);
    return out;
  };

  async function mountWith(
    idx: import('../types/featureIndex').FeaturesIndex,
    sessions: Session[],
    search = '',
  ) {
    featuresIndexTest.reset();
    featuresIndexTest.setIndex('p1', idx);
    mockIndex = idx; // эффект useFeaturesIndex не сбрасывает индекс в EMPTY
    mockSessions = sessions;
    store.clear();
    store.set('cc_chat_filters:p1', JSON.stringify({ groupBy: 'features', sortOrder: 'newest', search }));
    const container = new _FakeNode();
    const root = createRoot(container);
    await act(async () => { root.render(createElement(SessionList, { project, activeSession: null, onSelect: () => {} })); });
    leakedRoots.push(root); // кейс снимает сам; при падении теста — снимет afterEach
    return { container, root };
  }

  // Раскрыть секцию «Закрытые · N ›» (строка-переключатель).
  async function expandClosed(container: _FakeNode) {
    const toggle = findByTestId(container, 'closed-section-toggle');
    expect(toggle, 'строка «Закрытые · N ›» есть').not.toBeNull();
    await act(async () => { container.fireClick(toggle!); });
  }

  it('закрытая фича, свёрнута: строка ключевого чата видна («в архиве»), клик открывает чат', async () => {
    // Ключевой чат архивный и вне проектов (кейс «LLM-wiki»): в sessions группы его нет.
    const idx = {
      features: [closedFeat('c1', { keySessionId: 'key-archived', keyArchived: true, keyProjectId: null })],
      chats: { 'c1-chat': [link('c1')] },
    };
    const { container, root } = await mountWith(idx, [sess('c1-chat')]);
    await expandClosed(container);
    // Группа свёрнута: под заголовком — строка-ссылка с меткой «в архиве».
    const row = findByTestId(container, 'key-chat-link');
    expect(row, 'строка ключевого чата видна у свёрнутой закрытой фичи').not.toBeNull();
    expect(textOf(row!)).toContain('в архиве');
    // Клик — openChatById('key-archived'): api.chats.get зван с id ключевого, переход — событие.
    const got: string[] = [];
    getImpl = async (id: string) => { got.push(id); return sess(id); };
    windowEvents.length = 0;
    await act(async () => { container.fireClick(row!); });
    expect(got, 'openChatById зван с id ключевого чата').toEqual(['key-archived']);
    expect(windowEvents.some(e => e.type === 'cc-open-url'), 'переход в чат').toBe(true);
    root.unmount();
  });

  it('фильтр чатов строку ключевого чата не прячет (F2)', async () => {
    // Открытая фича с живым чатом: без фильтра карточка чата рисуется (живые выводятся
    // наружу и свёрнутой группой), с фильтром — прячется, а строка ключевого чата остаётся.
    const idx = {
      features: [{
        ...closedFeat('c1'), bucket: 'running' as const, kind: 'running' as const,
        chips: ['open' as const], keySessionId: 'key-archived', keyArchived: true,
      }],
      chats: { 'c1-chat': [link('c1')] },
    };
    const live = { ...sess('c1-chat'), status: 'working' as const };
    const a = await mountWith(idx, [live]);
    expect(textOf(a.container), 'карточка чата без фильтра').toContain('Чат #');
    a.root.unmount();
    // Поиск, который не совпадает ни с одним чатом: карточка скрыта…
    const b = await mountWith(idx, [live], 'zzz-нет-такого');
    expect(textOf(b.container), 'карточка чата под фильтром скрыта').not.toContain('Чат #');
    // …но строка ключевого чата на месте (фильтры её не отсекают).
    expect(findByTestId(b.container, 'key-chat-link'), 'строка ключевого чата не скрыта фильтром').not.toBeNull();
    b.root.unmount();
  });

  it('открытая фича: ключевой чат чужого проекта — строка-ссылка «в другом проекте»', async () => {
    const idx = {
      features: [{
        ...closedFeat('c1'), bucket: 'running' as const, kind: 'running' as const,
        chips: ['open' as const], keySessionId: 'key-other', keyProjectId: 'p2',
      }],
      chats: { 'c1-chat': [link('c1')] },
    };
    const { container, root } = await mountWith(idx, [sess('c1-chat')]);
    // Группа открыта и свёрнута по умолчанию: строка-ссылка над деревом.
    const row = findByTestId(container, 'key-chat-link');
    expect(row, 'строка-ссылка у открытой фичи').not.toBeNull();
    expect(textOf(row!)).toContain('в другом проекте');
    root.unmount();
  });

  it('свёрнутая закрытая фича с ключевым в срезе: строка — карточка чата с меткой «ключевой»', async () => {
    const idx = {
      features: [closedFeat('c1', { keySessionId: 'key-in' })],
      chats: { 'key-in': [link('c1', 'key')], 'c1-chat': [link('c1')] },
    };
    const { container, root } = await mountWith(idx, [sess('key-in'), sess('c1-chat')]);
    await expandClosed(container);
    // Строка-ссылка не нужна (чат в срезе): под заголовком — карточка ключевого чата.
    expect(findByTestId(container, 'key-chat-link'), 'строки-ссылки нет — чат в срезе').toBeNull();
    const role = findByTestId(container, 'chat-feature-role');
    expect(role, 'карточка ключевого чата с меткой').not.toBeNull();
    expect(textOf(role!)).toContain('ключевой');
    root.unmount();
  });
});

// === К2: фича с ключевым чатом, но БЕЗ чатов в срезе — группа всё равно рисуется ===
// groupByFeatures даёт такой фиче группу с пустым списком (chatGroups.ts, К2): секция
// рисует заголовок фичи и строку-ссылку ключевого чата, клик — openChatById. Фича без
// keySessionId и без чатов группы не даёт — пустых групп не плодим.
describe('SessionList: K2 фича без чатов в срезе, но с ключевым чатом', () => {
  const feat = (id: string, kind: FeatureKind, over: Record<string, unknown> = {}) => ({
    featureId: id, title: `Фича ${id}`, projectId: 'p1',
    bucket: kind === 'closed' ? 'closed' as const : 'running' as const,
    kind, attention: null, rail: [], chips: kind === 'closed' ? ['closed' as const] : ['open' as const],
    stepsAccepted: 0, stepsTotal: 0, loops: 0, now0: null, lastActivityAt: null, summary: null,
    keySessionId: null, keyArchived: false, keyProjectId: null, chatCount: 0,
    ...over,
  });
  const sess = (id: string, projectId = 'p1'): Session => ({
    id, projectId, mode: 'auto', status: 'finished', messageCount: 0,
    createdAt: '2026-10-18T10:00:00Z', updatedAt: '2026-10-18T10:00:00Z',
    origin: 'manual',
  } as Session);

  function findByTestId(root: _FakeNode, testid: string): _FakeNode | null {
    const walk = (n: _FakeNode): _FakeNode | null => {
      if (n._attrs['data-testid'] === testid) return n;
      for (const c of n.childNodes) { const r = walk(c); if (r) return r; }
      return null;
    };
    return walk(root);
  }

  // Текст fake-DOM — как в К1-блоке (React кладёт текст то в textContent, то в nodeValue)
  const textOf = (n: _FakeNode): string => {
    let out = n.nodeType === 3
      ? String((n as unknown as { nodeValue?: string }).nodeValue ?? n.textContent ?? '')
      : (n.textContent || '');
    for (const c of n.childNodes) out += textOf(c);
    return out;
  };

  async function mountWith(
    idx: import('../types/featureIndex').FeaturesIndex,
    sessions: Session[],
  ) {
    featuresIndexTest.reset();
    featuresIndexTest.setIndex('p1', idx);
    mockIndex = idx; // эффект useFeaturesIndex не сбрасывает индекс в EMPTY
    mockSessions = sessions;
    store.clear();
    store.set('cc_chat_filters:p1', JSON.stringify({ groupBy: 'features', sortOrder: 'newest' }));
    const container = new _FakeNode();
    const root = createRoot(container);
    await act(async () => { root.render(createElement(SessionList, { project, activeSession: null, onSelect: () => {} })); });
    leakedRoots.push(root); // кейс снимает сам; при падении теста — снимет afterEach
    return { container, root };
  }

  it('открытая фича без чатов в срезе: заголовок и строка-ссылка «в другом проекте», клик открывает чат', async () => {
    // Ключевой чат чужого проекта, своих чатов в срезе нет вовсе (чats индекса пуст)
    const idx = {
      features: [feat('c1', 'running', { keySessionId: 'key-other', keyProjectId: 'p2' })],
      chats: {},
    };
    const { container, root } = await mountWith(idx, [sess('other', 'p2')]);
    // Секция «В работе» рисуется (фича в ней), заголовок группы — имя фичи
    expect(textOf(container), 'заголовок фичи в секции «В работе»').toContain('Фича c1');
    const row = findByTestId(container, 'key-chat-link');
    expect(row, 'строка-ссылка ключевого чата').not.toBeNull();
    expect(textOf(row!)).toContain('в другом проекте');
    // Клик — openChatById('key-other'): api.chats.get зван с id ключевого, переход — событие.
    const got: string[] = [];
    getImpl = async (id: string) => { got.push(id); return sess(id, 'p2'); };
    windowEvents.length = 0;
    await act(async () => { container.fireClick(row!); });
    expect(got, 'openChatById зван с id ключевого чата').toEqual(['key-other']);
    expect(windowEvents.some(e => e.type === 'cc-open-url'), 'переход в чат').toBe(true);
    root.unmount();
  });

  it('закрытая фича без чатов в срезе: под «Закрытые» — заголовок и строка-ссылка «в архиве»', async () => {
    const idx = {
      features: [feat('c1', 'closed', { keySessionId: 'key-arch', keyArchived: true, keyProjectId: null })],
      chats: {},
    };
    const { container, root } = await mountWith(idx, []);
    // Строка «Закрытые · N ›» есть: фича без чатов в срезе всё равно в секции (К2)
    const toggle = findByTestId(container, 'closed-section-toggle');
    expect(toggle, 'строка «Закрытые · N ›» есть').not.toBeNull();
    expect(textOf(toggle!)).toContain('Закрытые');
    await act(async () => { container.fireClick(toggle!); });
    expect(textOf(container), 'заголовок закрытой фичи').toContain('Фича c1');
    const row = findByTestId(container, 'key-chat-link');
    expect(row, 'строка-ссылка под заголовком закрытой фичи').not.toBeNull();
    expect(textOf(row!)).toContain('в архиве');
    root.unmount();
  });

  it('фильтр чатов строку-ссылку пустой группы не прячет', async () => {
    const idx = {
      features: [feat('c1', 'running', { keySessionId: 'key-other', keyProjectId: 'p2' })],
      chats: {},
    };
    store.clear();
    featuresIndexTest.reset();
    featuresIndexTest.setIndex('p1', idx);
    mockIndex = idx;
    mockSessions = [];
    store.set('cc_chat_filters:p1', JSON.stringify({ groupBy: 'features', sortOrder: 'newest', search: 'zzz-нет-такого' }));
    const container = new _FakeNode();
    const root = createRoot(container);
    await act(async () => { root.render(createElement(SessionList, { project, activeSession: null, onSelect: () => {} })); });
    expect(findByTestId(container, 'key-chat-link'), 'строка ключевого чата не скрыта фильтром').not.toBeNull();
    root.unmount();
  });

  it('фича без keySessionId и без чатов: ни заголовка, ни строки-ссылки', async () => {
    const idx = { features: [feat('c1', 'running')], chats: {} };
    const { container, root } = await mountWith(idx, []);
    expect(textOf(container), 'заголовок фичи не рисуется').not.toContain('Фича c1');
    expect(findByTestId(container, 'key-chat-link'), 'строки-ссылки нет').toBeNull();
    // Пустая секция не рисуется: заголовка «В работе» в списке нет
    expect(textOf(container), 'секция «В работе» пуста и не рисуется').not.toContain('В работе');
    root.unmount();
  });
});

// === К2-доработка (R4/R5 финала 20d51484) ===
// R4: раскрытая закрытая фича без чатов в срезе не теряет строку-ссылку ключевого чата
// (строка-ссылка рисуется и в раскрытом виде, когда чат вне среза).
// R5: пустые состояния списка («Все чаты в архиве» и др.) не рисуются рядом с группами,
// у которых есть строка-ссылка ключевого чата; без таких групп поведение прежнее.
describe('SessionList: K2-доработка R4/R5', () => {
  const feat = (id: string, kind: FeatureKind, over: Record<string, unknown> = {}) => ({
    featureId: id, title: `Фича ${id}`, projectId: 'p1',
    bucket: kind === 'closed' ? 'closed' as const : 'running' as const,
    kind, attention: null, rail: [], chips: kind === 'closed' ? ['closed' as const] : ['open' as const],
    stepsAccepted: 0, stepsTotal: 0, loops: 0, now0: null, lastActivityAt: null, summary: null,
    keySessionId: null, keyArchived: false, keyProjectId: null, chatCount: 0,
    ...over,
  });
  const sess = (id: string, over: Record<string, unknown> = {}): Session => ({
    id, projectId: 'p1', mode: 'auto', status: 'finished', messageCount: 0,
    createdAt: '2026-10-18T10:00:00Z', updatedAt: '2026-10-18T10:00:00Z',
    origin: 'manual',
    ...over,
  } as Session);

  function findByTestId(root: _FakeNode, testid: string): _FakeNode | null {
    const walk = (n: _FakeNode): _FakeNode | null => {
      if (n._attrs['data-testid'] === testid) return n;
      for (const c of n.childNodes) { const r = walk(c); if (r) return r; }
      return null;
    };
    return walk(root);
  }

  // Текст fake-DOM — как в К1/К2-блоках (React кладёт текст то в textContent, то в nodeValue)
  const textOf = (n: _FakeNode): string => {
    let out = n.nodeType === 3
      ? String((n as unknown as { nodeValue?: string }).nodeValue ?? n.textContent ?? '')
      : (n.textContent || '');
    for (const c of n.childNodes) out += textOf(c);
    return out;
  };

  async function mountWith(
    idx: import('../types/featureIndex').FeaturesIndex,
    sessions: Session[],
  ) {
    featuresIndexTest.reset();
    featuresIndexTest.setIndex('p1', idx);
    mockIndex = idx; // эффект useFeaturesIndex не сбрасывает индекс в EMPTY
    mockSessions = sessions;
    store.clear();
    store.set('cc_chat_filters:p1', JSON.stringify({ groupBy: 'features', sortOrder: 'newest' }));
    const container = new _FakeNode();
    const root = createRoot(container);
    await act(async () => { root.render(createElement(SessionList, { project, activeSession: null, onSelect: () => {} })); });
    leakedRoots.push(root); // кейс снимает сам; при падении теста — снимет afterEach
    return { container, root };
  }

  it('R4: раскрытая закрытая пустая группа показывает строку-ссылку, клик открывает чат', async () => {
    // Закрытая фича без чатов в срезе, ключевой чат архивный (вне среза группы)
    const idx = {
      features: [feat('c1', 'closed', { keySessionId: 'key-arch', keyArchived: true, keyProjectId: null })],
      chats: {},
    };
    const { container, root } = await mountWith(idx, []);
    // Раскрыть секцию «Закрытые · N ›» и саму группу (шеврон)
    const closedToggle = findByTestId(container, 'closed-section-toggle');
    expect(closedToggle, 'строка «Закрытые · N ›» есть').not.toBeNull();
    await act(async () => { container.fireClick(closedToggle!); });
    const findChevron = (): _FakeNode | null => findByTestId(container, 'feature-group-chevron');
    let chevron = findChevron();
    expect(chevron, 'шеврон группы').not.toBeNull();
    expect(chevron!._attrs['aria-expanded']).toBe('false');
    await act(async () => { container.fireClick(chevron!); });
    // React может пересоздать узел — ищем заново; группа раскрыта
    chevron = findChevron();
    expect(chevron, 'шеврон группы после клика').not.toBeNull();
    expect(chevron!._attrs['aria-expanded']).toBe('true');
    // R4: строка-ссылка осталась — тело раскрытой пустой группы не пустое
    const row = findByTestId(container, 'key-chat-link');
    expect(row, 'строка-ссылка в РАСКРЫТОЙ пустой группе').not.toBeNull();
    expect(textOf(row!)).toContain('в архиве');
    // Клик — openChatById('key-arch'): api.chats.get зван с id ключевого, переход — событие.
    const got: string[] = [];
    getImpl = async (id: string) => { got.push(id); return sess(id); };
    windowEvents.length = 0;
    await act(async () => { container.fireClick(row!); });
    expect(got, 'openChatById зван с id ключевого чата').toEqual(['key-arch']);
    expect(windowEvents.some(e => e.type === 'cc-open-url'), 'переход в чат').toBe(true);
    root.unmount();
  });

  it('R5: полностью архивный проект с группой К2 — группы видны, «Все чаты в архиве» не рисуется', async () => {
    // Единственный чат проекта архивный; фича К2 (ключевой чат архивный, чатов в срезе нет).
    // До фикса: EmptyState «Все чаты в архиве» в обёртке minHeight:100% выталкивал бы
    // группы за экран и противоречил живым строкам-ссылкам.
    const idx = {
      features: [feat('c1', 'running', { keySessionId: 'a1', keyArchived: true, keyProjectId: 'p1' })],
      chats: {},
    };
    const { container, root } = await mountWith(idx, [sess('a1', { isArchived: true })]);
    expect(textOf(container), '«Все чаты в архиве» не рисуется рядом с группой К2').not.toContain('Все чаты в архиве');
    expect(textOf(container), 'группа К2 видна').toContain('Фича c1');
    expect(findByTestId(container, 'key-chat-link'), 'строка-ссылка группы К2').not.toBeNull();
    root.unmount();
  });

  it('R5: без групп К2 пустые состояния прежнее — «Все чаты в архиве» на месте', async () => {
    // Полностью архивный проект, групп со строкой-ссылками нет: спокойное пустое
    // состояние рисуется как раньше (сохранение прежнего поведения).
    const { container, root } = await mountWith(EMPTY_READY, [sess('a1', { isArchived: true })]);
    expect(textOf(container), '«Все чаты в архиве» рисуется как раньше').toContain('Все чаты в архиве');
    expect(findByTestId(container, 'key-chat-link'), 'строк-ссылок нет').toBeNull();
    root.unmount();
  });
});

// === FS-FL2b: режим «Фичи» — секции вместо фильтра, «Закрытые · N ›» свёрнуты ===
// Раскладку даёт featureListSections (по kind, FS-FL2a): «Ждут тебя»/«Стоят» → «В работе» →
// «Закрытые» (closed). merged — в «В работе» (FS-AC3a, решение Андрея 11.11): после мержа
// фича открыта, пока человек сам не нажмёт «Закрыть». Фронт ничего не отбрасывает;
// сохранённый featureKinds не читается.
describe('SessionList: FS-FL2b режим фич секциями', () => {
  const feat = (id: string, kind: FeatureKind, title: string, projectId = 'p1') => ({
    featureId: id, title, projectId,
    bucket: kind === 'closed' ? 'closed' as const : kind === 'merged' ? 'merged' as const : 'running' as const,
    attention: null, rail: [], chips: [], kind,
    stepsAccepted: 0, stepsTotal: 0, loops: 0, now0: null, lastActivityAt: null, summary: null,
    keySessionId: null, keyArchived: false, keyProjectId: projectId, chatCount: 1,
  });
  // status 'waiting' (живой): карточка монтируется, как в реальном списке
  const s = (id: string, projectId = 'p1'): Session => ({
    id, projectId, mode: 'auto', status: 'waiting', messageCount: 0,
    createdAt: '2026-10-18T10:00:00Z', updatedAt: '2026-10-18T10:00:00Z',
    origin: 'manual',
  } as Session);
  const link = (featureId: string) => [{ featureId, kind: 'executor' as const, taskRole: null, stepRef: null, lane: null }];
  const f1 = feat('f1', 'waiting_you', 'FICH_W');
  const f2 = feat('f2', 'error', 'FICH_S');
  const f3 = feat('f3', 'queued', 'FICH_Q');
  const g1 = feat('g1', 'merged', 'FICH_G');
  const c1 = feat('c1', 'closed', 'FICH_C');
  const idx: import('../types/featureIndex').FeaturesIndex = {
    features: [f1, f2, f3, g1, c1],
    chats: { s1: link('f1'), s2: link('f2'), s3: link('f3'), s5: link('g1'), s4: link('c1') },
  };

  // root — чтобы каждый кейс снимал свой монтаж: оставленный живым, он подписан на
  // readState/agentsPresence/SignalR и перечитывается на чужих тестах (L3-кейсы
  // меряют число пересчётов — чужой живой монтаж добавил бы свой)
  async function renderFeatures(
    filters: Record<string, unknown> = {},
    opts: { features?: ReturnType<typeof feat>[]; sessions?: Session[]; isMobile?: boolean } = {},
  ): Promise<{ container: _FakeNode; root: ReturnType<typeof createRoot>; rerender: (p: Project) => Promise<void> }> {
    const idxNow = { ...idx, features: opts.features ?? idx.features };
    featuresIndexTest.reset();
    featuresIndexTest.setIndex('p1', idxNow);
    mockIndex = idxNow;
    mockSessions = opts.sessions ?? [s('s1'), s('s2'), s('s3'), s('s4'), s('s5')];
    store.clear();
    store.set('cc_chat_filters:p1', JSON.stringify({ groupBy: 'features', sortOrder: 'newest', ...filters }));
    const container = new _FakeNode();
    const root = createRoot(container);
    leakedRoots.push(root); // снимется в afterEach, если кейс сам не снимет
    const render = (pr: Project) => act(async () => {
      root.render(createElement(SessionList, { project: pr, activeSession: null, onSelect: () => {}, isMobile: opts.isMobile }));
    });
    await render(project);
    return { container, root, rerender: render };
  }

  function findTestId(n: _FakeNode, id: string): _FakeNode | null {
    if (n._attrs['data-testid'] === id) return n;
    for (const c of n.childNodes) { const r = findTestId(c, id); if (r) return r; }
    return null;
  }
  function allTestIds(n: _FakeNode, id: string, out: _FakeNode[] = []): _FakeNode[] {
    if (n._attrs['data-testid'] === id) out.push(n);
    for (const c of n.childNodes) allTestIds(c, id, out);
    return out;
  }
  function textOf(n: _FakeNode): string {
    let t = n.textContent ?? '';
    for (const c of n.childNodes) t += textOf(c);
    return t;
  }
  // Группа фичи рисуется заголовком с атрибутом title={feature.title} — ровно один на группу
  function countTitle(n: _FakeNode, title: string): number {
    let c = n._attrs['title'] === title ? 1 : 0;
    for (const ch of n.childNodes) c += countTitle(ch, title);
    return c;
  }
  function parentOfTextStart(n: _FakeNode, prefix: string): _FakeNode | null {
    if (n.nodeType === 3 && n.textContent.startsWith(prefix)) return n.parentElement;
    for (const c of n.childNodes) { const r = parentOfTextStart(c, prefix); if (r) return r; }
    return null;
  }

  it('секции по порядку: «Ждут тебя» → «В работе»; «Закрытые · 1 ›» свёрнуты, их фич на экране нет', async () => {
    const { container } = await renderFeatures();
    const titles = allTestIds(container, 'feature-section-title').map(textOf);
    expect(titles, 'подписи секций или их порядок').toEqual(['Ждут тебя', 'В работе']);
    for (const t of ['FICH_W', 'FICH_S', 'FICH_Q']) expect(countTitle(container, t), `${t} должна быть один раз`).toBe(1);
    // FS-AC3a: merged — в «В работе», видна без раскрытия
    expect(countTitle(container, 'FICH_G'), 'merged видна в «В работе»').toBe(1);
    const toggle = findTestId(container, 'closed-section-toggle');
    expect(toggle, 'строки «Закрытые · N ›» нет').not.toBeNull();
    expect(textOf(toggle!), 'число в строке «Закрытые»').toContain('1');
    expect(toggle!._attrs['aria-expanded']).toBe('false');
    expect(countTitle(container, 'FICH_C'), 'closed видна в свёрнутой секции').toBe(0);
  });

  // Сериализация fake-DOM с data-testid (для проверок порядка секций): текст react
  // кладёт ТО ВТЕКСТОВОМ УЗЛЕ, ТО в собственный textContent элемента (fake-DOM:
  // это разные поля) — учитываем оба места; testid-атрибут — для порядка секций.
  function serializeTextAndTestIds(n: _FakeNode): string {
    if (n.nodeType !== 1) return n.textContent ?? '';
    const tid = n._attrs['data-testid'];
    let out = tid ? `<${n.nodeName} data-testid="${tid}">` : `<${n.nodeName}>`;
    if (n.textContent) out += n.textContent;
    for (const c of n.childNodes) out += serializeTextAndTestIds(c);
    return out + `</${n.nodeName}>`;
  }

  // F2 (решение Андрея, 07.12, п. 1): секция «Закреплённые» — ПЕРВОЙ, над всеми
  // секциями фич; закреплённый неключевой исключён из групп (excludeIds) — карточка
  // рисуется ровно один раз. Мутация: переставить секцию после секций фич →
  // assert на порядок (indexOf) краснеет.
  it('г) «Закреплённые» первой, закреплённый чат рисуется ровно один раз', async () => {
    const pinnedSession: Session = { ...s('sp'), name: 'PINNED_ONE', isPinned: true };
    const { container } = await renderFeatures({}, {
      sessions: [s('s1'), s('s2'), s('s3'), s('s4'), s('s5'), pinnedSession],
    });
    const html = serializeTextAndTestIds(container);
    const iPin = html.indexOf('Закреплённые');
    const iSec = html.indexOf('data-testid="feature-section-title"');
    expect(iPin, 'секции «Закреплённые» нет').toBeGreaterThanOrEqual(0);
    expect(iSec, 'секций фич нет').toBeGreaterThanOrEqual(0);
    expect(iPin, '«Закреплённые» должна стоять раньше секций фич').toBeLessThan(iSec);
    // Закреплённый чат — ровно один раз (из групп исключён через excludeIds)
    expect(html.split('PINNED_ONE').length - 1, 'закреплённый чат задублирован').toBe(1);
  });

  // Инвариант: после раскрытия каждая из 5 фич — ровно один раз; повторный клик сворачивает.
  // Мутация 1: в closed-ветке не рисовать sec.groups при closedExpanded → тест красный.
  // Мутация 2 (FS-T12, минор ревью R-AC3a): вернуть merged в секцию «Закрытые»
  // (FEATURE_LIST_SECTION_OF_KIND в chatGroups.ts) → краснеет assert про FICH_G после сворачивания.
  it('клик по «Закрытые» раскрывает: все пять фич ровно по разу; повторный клик сворачивает', async () => {
    const { container } = await renderFeatures();
    await act(async () => { container.fireClick(findTestId(container, 'closed-section-toggle')!); });
    expect(findTestId(container, 'closed-section-toggle')!._attrs['aria-expanded']).toBe('true');
    for (const t of ['FICH_W', 'FICH_S', 'FICH_Q', 'FICH_G', 'FICH_C']) {
      expect(countTitle(container, t), `${t} должна быть ровно один раз`).toBe(1);
    }
    await act(async () => { container.fireClick(findTestId(container, 'closed-section-toggle')!); });
    expect(countTitle(container, 'FICH_C'), 'после повторного клика закрытая осталась').toBe(0);
    // FS-AC3a: merged не относится к «Закрытым» — она остаётся видимой и после сворачивания
    // закрытых (FS-T12).
    expect(countTitle(container, 'FICH_G'), 'смерженная пропала после сворачивания').toBe(1);
    expect(countTitle(container, 'FICH_W'), 'открытые пропали').toBe(1);
  });

  // Сохранённая ось не читается: фильтра нет, строки «Показаны» нет, FICH_Q виден.
  // Мутация: вернуть отбор по featureKinds → FICH_Q пропадёт, тест красный.
  it('сохранённый featureKinds=[waiting_you] не читается: показаны все открытые, строки «Показаны» нет', async () => {
    const { container } = await renderFeatures({ featureKinds: ['waiting_you'] });
    for (const t of ['FICH_W', 'FICH_S', 'FICH_Q']) expect(countTitle(container, t), t).toBe(1);
    expect(parentOfTextStart(container, 'Показаны'), 'строка «Показаны» осталась').toBeNull();
    expect(parentOfTextStart(container, 'Сбросить'), 'кнопка «Сбросить» оси осталась').toBeNull();
  });

  // Инвариант: индекс из 9 фич (по одной на каждый kind), «Закрытые» раскрыты → групп ровно 9.
  // Мутация: отбор по сохранённому featureKinds (старый featureMatchesKinds) → групп меньше, красный.
  it('инвариант: 9 фич по одной на каждый kind, «Закрытые» раскрыты → заголовков групп ровно 9, дублей нет', async () => {
    const all = ALL_FEATURE_KINDS.map((k, i) => feat(`k${i}`, k, `KIND_${k}`));
    const chats: Record<string, ReturnType<typeof link>> = {};
    all.forEach((f, i) => { chats[`c${i}`] = link(f.featureId); });
    featuresIndexTest.reset();
    const idx9 = { features: all, chats };
    featuresIndexTest.setIndex('p1', idx9);
    mockIndex = idx9;
    mockSessions = all.map((_, i) => s(`c${i}`));
    store.clear();
    // сохранённая ось, которая раньше сузила бы список до одной фичи
    store.set('cc_chat_filters:p1', JSON.stringify({ groupBy: 'features', sortOrder: 'newest', featureKinds: ['waiting_you'] }));
    const container = new _FakeNode();
    const root = createRoot(container);
    await act(async () => { root.render(createElement(SessionList, { project, activeSession: null, onSelect: () => {} })); });
    await act(async () => { container.fireClick(findTestId(container, 'closed-section-toggle')!); });
    expect(allTestIds(container, 'feature-group-header'), 'число заголовков групп').toHaveLength(9);
    for (const k of ALL_FEATURE_KINDS) expect(countTitle(container, `KIND_${k}`), `KIND_${k}`).toBe(1);
    root.unmount();
  });

  it('только error → подпись секции «Стоят», не «Ждут тебя»', async () => {
    const { container } = await renderFeatures({}, { features: [f2], sessions: [s('s2')] });
    expect(allTestIds(container, 'feature-section-title').map(textOf)).toEqual(['Стоят']);
  });

  it('все закрыты: calm «Открытых фич нет», строка «Закрытые · 1» свёрнута, клик показывает фичу', async () => {
    const { container } = await renderFeatures({}, { features: [c1], sessions: [s('s4')] });
    expect(parentOfTextStart(container, 'Открытых фич нет.'), 'плашки calm нет').not.toBeNull();
    expect(countTitle(container, 'FICH_C'), 'закрытая видна до клика').toBe(0);
    await act(async () => { container.fireClick(findTestId(container, 'closed-section-toggle')!); });
    expect(countTitle(container, 'FICH_C')).toBe(1);
  });

  it('нет закрытых — строки «Закрытые» нет вовсе', async () => {
    const { container } = await renderFeatures({}, { features: [f1, f3], sessions: [s('s1'), s('s3')] });
    expect(findTestId(container, 'closed-section-toggle')).toBeNull();
  });

  it('360: строка «Закрытые» высотой не меньше 44', async () => {
    const { container } = await renderFeatures({}, { isMobile: true });
    const toggle = findTestId(container, 'closed-section-toggle');
    expect(toggle, 'строки нет').not.toBeNull();
    expect(toggle!.style.minHeight, 'minHeight строки на мобиле').toBe('44px');
  });

  // Конкурентность: смена проекта при раскрытых «Закрытых». Индекс нового проекта приходит
  // асинхронно; после него секция свёрнута, строк старого проекта в DOM нет.
  // Мутация: хранить раскрытие булевым флагом (без привязки к project.id) → секция
  // остаётся раскрытой, FICH_X2 виден, тест красный.
  it('смена проекта при раскрытых «Закрытых»: секция снова свёрнута, строк старого проекта нет', async () => {
    const { container, rerender } = await renderFeatures();
    await act(async () => { container.fireClick(findTestId(container, 'closed-section-toggle')!); });
    expect(countTitle(container, 'FICH_C'), 'до смены проекта закрытая не раскрыта').toBe(1);

    const x1 = feat('x1', 'running', 'FICH_X1', 'p2');
    const x2 = feat('x2', 'closed', 'FICH_X2', 'p2');
    const idx2: import('../types/featureIndex').FeaturesIndex = { features: [x1, x2], chats: { t1: link('x1'), t2: link('x2') } };
    featuresIndexTest.setIndex('p2', idx2);
    mockIndex = idx2;
    mockSessions = [s('t1', 'p2'), s('t2', 'p2')];
    store.set('cc_chat_filters:p2', JSON.stringify({ groupBy: 'features', sortOrder: 'newest' }));
    await rerender({ ...project, id: 'p2' } as Project);

    for (const t of ['FICH_W', 'FICH_S', 'FICH_Q', 'FICH_G', 'FICH_C']) {
      expect(countTitle(container, t), `${t} старого проекта осталась в DOM`).toBe(0);
    }
    expect(countTitle(container, 'FICH_X1'), 'открытая фича нового проекта').toBe(1);
    const toggle = findTestId(container, 'closed-section-toggle');
    expect(toggle, 'строка «Закрытые» нового проекта').not.toBeNull();
    expect(toggle!._attrs['aria-expanded'], 'секция осталась раскрытой после смены проекта').toBe('false');
    expect(countTitle(container, 'FICH_X2'), 'закрытая нового проекта видна свёрнутой').toBe(0);
  });

  it('один запрос индекса на проект', async () => {
    indexCalls = 0;
    await renderFeatures();
    expect(indexCalls).toBe(1);
  });
});

// === Общий ключевой чат фич — в каждой своей группе (решение Андрея 24.10, вариант 1) ===
// Ф3.3 (ссылка «+N чат — в группе «X»») снята: мультифичевый чат теперь рисуется в
// группе каждой своей фичы напрямую, с пометкой «общий с <другая фича>» в строке.
// Здесь: обе группы содержат общий чат ровно по одному разу, метка «общий с …» видна
// в каждой из них, ссылки «+N чат» больше нет. Мутация (в отчёте): groupOf по первой
// фиче (старое правило) — группа одна, метка не находится → тест красный.
describe('SessionList: общий чат фич — в обеих группах с меткой «общий с»', () => {
  const feat = (id: string, title: string) => ({
    featureId: id, title, projectId: 'p1', bucket: 'running' as const,
    attention: null, rail: [], chips: ['open' as const],
    stepsAccepted: 0, stepsTotal: 0, loops: 0, now0: null, lastActivityAt: null, summary: null,
    keySessionId: null, keyArchived: false, keyProjectId: 'p1', chatCount: 2,
  });
  // p.1: статус 'waiting' (живой) — карточка монтируется и метку «общий с» видно
  // даже в свёрнутой группе (живые чаты выводятся наружу).
  const sess = (id: string): Session => ({
    id, projectId: 'p1', mode: 'auto', status: 'waiting', messageCount: 0,
    createdAt: '2026-10-18T10:00:00Z', updatedAt: '2026-10-18T10:00:00Z',
    origin: 'manual',
  } as Session);
  const link = (featureId: string) => ({ featureId, kind: 'executor' as const, taskRole: null, stepRef: null, lane: null });
  // А и B — открытые фичи; chat-shared связан с обеими → общий чат в обеих группах
  const idx = {
    features: [feat('fa', 'Фича A'), feat('fb', 'Фича B')],
    chats: {
      'chat-a': [link('fa')],
      'chat-b': [link('fb')],
      'chat-shared': [link('fa'), link('fb')],
    },
  };

  const findAllAttr = (c: _FakeNode, attr: string, value: string): _FakeNode[] => {
    const out: _FakeNode[] = [];
    const walk = (n: _FakeNode) => {
      if (n._attrs[attr] === value) out.push(n);
      for (const ch of n.childNodes) walk(ch);
    };
    walk(c);
    return out;
  };
  // Заголовок группы фичи: span несёт атрибут title={feature.title} (текстовые узлы
  // в fake-DOM ненадёжны) — по нему и проверяем, что группа на экране
  const hasFeatureTitle = (n: _FakeNode, title: string): boolean => {
    if (n._attrs['title'] === title) return true;
    for (const c of n.childNodes) if (hasFeatureTitle(c, title)) return true;
    return false;
  };
  // Текст узла: React может ставить textContent прямо на элемент (без дочерних
  // текстовых узлов) — берём и текст самого узла, и текст детей.
  const textOf = (n: _FakeNode): string => {
    let out = n.textContent || '';
    for (const c of n.childNodes) out += textOf(c);
    return out;
  };

  // Рендер режима «Фичи» и раскрытие обеих групп (общий чат «живой» — выведен наружу)
  const renderAndExpandAll = async () => {
    featuresIndexTest.reset();
    featuresIndexTest.setIndex('p1', idx);
    mockIndex = idx;
    mockSessions = [sess('chat-a'), sess('chat-b'), sess('chat-shared')];
    store.clear();
    store.set('cc_chat_filters:p1', JSON.stringify({ groupBy: 'features', sortOrder: 'newest' }));
    const container = new _FakeNode();
    const root = createRoot(container);
    await act(async () => { root.render(createElement(SessionList, { project, activeSession: null, onSelect: vi.fn() })); });
    for (const chevron of findAllAttr(container, 'data-testid', 'feature-group-chevron')) {
      await act(async () => { container.fireClick(chevron); });
    }
    return { container, root };
  };

  it('общий чат — в каждой группе ровно один раз; метка «общий с …» в обеих', async () => {
    const { container, root } = await renderAndExpandAll();
    // Обе группы на экране
    expect(hasFeatureTitle(container, 'Фича A'), 'группа A есть').toBe(true);
    expect(hasFeatureTitle(container, 'Фича B'), 'группа B есть').toBe(true);
    // Метка «общий с» — ровно одна в каждой группе: в A — «общий с Фича B», в B — «общий с Фича A»
    const marks = findAllAttr(container, 'data-testid', 'chat-feature-role').map(m => textOf(m));
    expect(marks.filter(t => t === 'общий с Фича B').length, 'метка в группе A').toBe(1);
    expect(marks.filter(t => t === 'общий с Фича A').length, 'метка в группе B').toBe(1);
    // Ссылки F3.3 «+N чат — в группе …» больше нет
    expect(findAllAttr(container, 'data-testid', 'other-group-link-fb').length, 'ссылки «+N чат» нет').toBe(0);
    root.unmount();
  });

  it('однотематический чат — метки «общий с» не имеет', async () => {
    const { container, root } = await renderAndExpandAll();
    // chat-a связан только с A: его строка не несёт метки (общих меток ровно две — на shared)
    const marks = findAllAttr(container, 'data-testid', 'chat-feature-role').map(m => textOf(m));
    expect(marks.length).toBe(2);
    root.unmount();
  });
});

// === S2d-F2: chat_visibility_changed — реакция настоящего стора списка ===
// Событие шлётся в project-группу после того, как сервер снял чужие соединения с группы
// чата. Различение — по ответу GET (он сильнее локальной копии): автору чат виден
// (200 с privateToUserId — копия обновляется), неавтору 404 (чат убирается, открытый
// уводится на соседа, нейтральное сообщение).
describe('SessionList: chat_visibility_changed (S2d-F2)', () => {
  const s2 = (id: string, over: Partial<Session> = {}): Session => ({
    id, projectId: 'p1', name: `Чат ${id}`, mode: 'auto', status: 'finished', messageCount: 0,
    createdAt: '2026-11-01T10:00:00Z', updatedAt: '2026-11-01T10:00:00Z', origin: 'manual', ...over,
  } as Session);

  async function mountList(active: Session | null) {
    const lists: Session[][] = [];
    const onActiveDeleted = vi.fn();
    const container = new _FakeNode();
    const root = createRoot(container);
    const startIdx = msgHandlers.length; // только обработчики ЭТОГО монтажа (чужие уже сняты unmount)
    await act(async () => {
      root.render(createElement(SessionList, {
        project, activeSession: active, onSelect: () => {}, onActiveDeleted,
        onSessionsListChanged: (l: Session[]) => lists.push(l),
      }));
    });
    return { lists, onActiveDeleted, root, startIdx };
  }

  it('неавтору (GET 404): чат убран из списка, открытый уведён на соседа, нейтральное сообщение', async () => {
    setAllFlags({}); featuresIndexTest.reset(); store.clear();
    mockSessions = [s2('c1'), s2('c2')];
    getImpl = async () => { throw { status: 404 }; };
    toastMock.mockReset();
    const { lists, onActiveDeleted, root, startIdx } = await mountList(s2('c1'));
    expect(lists.at(-1)?.map(s => s.id)).toEqual(['c1', 'c2']);
    await act(async () => {
      for (const h of msgHandlers.slice(startIdx)) h({ type: 'chat_visibility_changed', sessionId: 'c1', private: true });
      await Promise.resolve();
    });
    expect(lists.at(-1)?.map(s => s.id)).toEqual(['c2']);
    expect(onActiveDeleted).toHaveBeenCalledTimes(1);
    expect((onActiveDeleted.mock.calls[0] as [Session | null])[0]?.id).toBe('c2');
    expect(toastMock).toHaveBeenCalledTimes(1);
    const [title, text] = toastMock.mock.calls[0] as [string, string];
    expect(title).toBe('Видимость чата');
    expect(text).toBe('Чат стал приватным — вы его больше не видите');
    root.unmount();
  });

  it('автору (GET 200 с privateToUserId): чат остаётся, его копия обновлена; сосед и тоста нет', async () => {
    setAllFlags({}); featuresIndexTest.reset(); store.clear();
    mockSessions = [s2('c1', { createdByUserId: 'me-1' })];
    getImpl = async (id: string) => ({ ...s2(id, { createdByUserId: 'me-1' }), privateToUserId: 'me-1' });
    toastMock.mockReset();
    const { lists, onActiveDeleted, root, startIdx } = await mountList(null);
    await act(async () => {
      for (const h of msgHandlers.slice(startIdx)) h({ type: 'chat_visibility_changed', sessionId: 'c1', private: true });
      await Promise.resolve();
    });
    const kept = lists.at(-1)?.find(s => s.id === 'c1');
    expect(kept?.privateToUserId).toBe('me-1');
    expect(onActiveDeleted).not.toHaveBeenCalled();
    expect(toastMock).not.toHaveBeenCalled();
    root.unmount();
  });

  it('сбой сети (не 404) — список не тронут: на реконнекте он перечитается сам', async () => {
    setAllFlags({}); featuresIndexTest.reset(); store.clear();
    mockSessions = [s2('c1'), s2('c2')];
    getImpl = async () => { throw { status: 0 }; };
    toastMock.mockReset();
    const { lists, onActiveDeleted, root, startIdx } = await mountList(s2('c1'));
    await act(async () => {
      for (const h of msgHandlers.slice(startIdx)) h({ type: 'chat_visibility_changed', sessionId: 'c1', private: true });
      await Promise.resolve();
    });
    expect(lists.at(-1)?.map(s => s.id)).toEqual(['c1', 'c2']);
    expect(onActiveDeleted).not.toHaveBeenCalled();
    expect(toastMock).not.toHaveBeenCalled();
    root.unmount();
  });
});

// === W3-F2b: отказ «Нового чата» показывается тостом (дефект 05.11) ===
// До фикса onNew был `void createNew()`: rejection createChatWithContextPersona
// (например no_project_persona) оставался необработанным, в UI тишина.
// reportNewChatError — обработчик .catch: тост с текстом сервера (Error.message)
// или общий текст для не-Error. Мутация: убрать вызов showToast из reportNewChatError
// → оба кейса красные (мокаемый toast не вызывается ни разу).
describe('SessionList: reportNewChatError — отказ «Нового чата» как тост', () => {
  it('Error: тост «Новый чат» с текстом сервера ровно один раз', () => {
    toastMock.mockReset();
    reportNewChatError(new Error('В проекте нет руководителя — попросите владельца назначить'));
    expect(toastMock).toHaveBeenCalledTimes(1);
    const [title, text] = toastMock.mock.calls[0] as [string, string];
    expect(title).toBe('Новый чат');
    expect(text).toBe('В проекте нет руководителя — попросите владельца назначить');
  });

  it('не-Error: тост с общим текстом «Не удалось создать чат»', () => {
    toastMock.mockReset();
    reportNewChatError({ status: 500 });
    expect(toastMock).toHaveBeenCalledTimes(1);
    const [title, text] = toastMock.mock.calls[0] as [string, string];
    expect(title).toBe('Новый чат');
    expect(text).toBe('Не удалось создать чат');
  });
});

// === W4-FB3: «Приватный чат» при создании в общем проекте ===
// В общем проекте (myRole owner/editor) тулбар получает onNewPrivate: его вызов создаёт
// чат одним запросом с private: true (W4-FB1) и сразу открывает его. В обычном проекте
// (myRole нет) проп не передаётся — кнопка ведёт себя как раньше. Читателю «Новый»
// скрыт (hideNew) и onNewPrivate не передаётся. Мутация (c2): заменить privateAllowed
// на `true` → кейс «без myRole» красный (onNewPrivate становится функцией), читатель — тоже.
const toolbarProps = vi.hoisted(() => [] as { onNew?: () => void; onNewPrivate?: () => void; hideNew?: boolean; creating?: boolean }[]);
const createChatMock = vi.hoisted(() => vi.fn());
// Обёртка настоящего тулбара: рендерит как он (кейсы файла ниже зависят от его разметки),
// но записывает пропсы — признак готовности именно в них (меню внутри тулбара проверено
// его тестом, W4-FB2)
vi.mock('./ChatListToolbar', async (importOriginal) => {
  const orig = await importOriginal<typeof import('./ChatListToolbar')>();
  return { ...orig, ChatListToolbar: (props: Parameters<typeof orig.ChatListToolbar>[0]) => {
    toolbarProps.push(props);
    return createElement(orig.ChatListToolbar, props);
  } };
});
// Хелпер создания: аргументы проверяются (mode + private), реальный запрос не идёт;
// остальные экспорты остаются как есть
vi.mock('../lib/defaultPersona', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../lib/defaultPersona')>();
  return { ...orig, createChatWithContextPersona: createChatMock };
});

describe('SessionList: W4-FB3 «Приватный чат» при создании в общем проекте', () => {
  const createdChat = (): Session => ({
    id: 'new-private', projectId: 'p1', name: 'Приватный чат', mode: 'auto', status: 'waiting',
    messageCount: 0, createdAt: '2026-11-12T10:00:00Z', updatedAt: '2026-11-12T10:00:00Z',
    origin: 'manual', privateToUserId: 'u1',
  } as Session);

  // Рендер списка с данным проектом → пропсы последнего рендера тулбара + onSelect
  async function renderToolbar(pr: Project) {
    featuresIndexTest.reset();
    mockIndex = { features: [], chats: {} };
    mockSessions = [];
    store.clear();
    toolbarProps.length = 0;
    createChatMock.mockReset();
    const container = new _FakeNode();
    const root = createRoot(container);
    const onSelect = vi.fn();
    await act(async () => { root.render(createElement(SessionList, { project: pr, activeSession: null, onSelect })); });
    return { props: toolbarProps[toolbarProps.length - 1], onSelect, unmount: () => root.unmount() };
  }

  it('общий проект (owner): тулбар получает onNewPrivate; вызов → один запрос с private: true и открытие чата', async () => {
    const pr = { ...project, myRole: 'owner' as const };
    const { props, onSelect, unmount } = await renderToolbar(pr);
    expect(typeof props.onNewPrivate, 'тулбар общего проекта обязан получить onNewPrivate').toBe('function');
    const created = createdChat();
    createChatMock.mockImplementation(async () => created);
    await act(async () => { props.onNewPrivate!(); });
    expect(createChatMock, 'приватный чат создаётся одним запросом').toHaveBeenCalledTimes(1);
    // Режим не передаём — применяется серверное умолчание (AcceptEdits)
    expect(createChatMock).toHaveBeenCalledWith(pr, { private: true });
    expect(onSelect, 'созданный чат сразу открывается').toHaveBeenCalledWith(created);
    unmount();
  });

  it('общий проект (editor): тулбар получает onNewPrivate', async () => {
    const { props, unmount } = await renderToolbar({ ...project, myRole: 'editor' as const });
    expect(typeof props.onNewPrivate, 'редактору доступен приватный чат').toBe('function');
    unmount();
  });

  it('читатель: «Новый» скрыт (hideNew), onNewPrivate не передаётся', async () => {
    const { props, unmount } = await renderToolbar({ ...project, myRole: 'reader' as const });
    expect(props.onNewPrivate, 'читателю приватный чат не предлагается').toBeUndefined();
    expect(props.hideNew, 'кнопка «Новый» читателю скрыта').toBe(true);
    unmount();
  });

  it('обычный проект (myRole нет): onNewPrivate не передаётся, onNew прежний', async () => {
    const { props, unmount } = await renderToolbar(project);
    expect(props.onNewPrivate, 'в обычном проекте создание прежнее — без выбора вида').toBeUndefined();
    expect(typeof props.onNew, 'обычная кнопка «Новый» остаётся').toBe('function');
    unmount();
  });
});

// === W4-T1 (ревью R-W4-FB3): «Новый» блокируется на время запроса ===
// До фикса второй клик по «Новому» до ответа сервера заводил второй чат: SessionList
// не держал creating и не передавал его в ChatListToolbar (тот умеет: Button loading).
// Порядок тот же, что в ChatsPage.newChat: ранний выход по creating → setCreating(true)
// → снятие в finally (и при отказе). Мутации: убрать creating={creating} у
// <ChatListToolbar> → первый кейс красный (после клика creating не приходит);
// убрать ранний выход в createNew → красный по счёту createChatMock (2 вместо 1).
describe('SessionList: W4-T1 «Новый» блокируется на время запроса', () => {
  const newChatFixture = (): Session => ({
    id: 'new-chat', projectId: 'p1', name: 'Новый чат', mode: 'auto', status: 'waiting',
    messageCount: 0, createdAt: '2026-11-12T12:00:00Z', updatedAt: '2026-11-12T12:00:00Z',
    origin: 'manual',
  } as Session);

  // Рендер списка с ОТЛОЖЕННЫМ созданием: ответ/отказ приносит сам кейс (settle/fail),
  // поэтому «запрос ещё идёт» — реальное состояние между кликом и ответом
  async function renderWithDeferredCreate(pr: Project = project) {
    featuresIndexTest.reset();
    mockIndex = { features: [], chats: {} };
    mockSessions = [];
    store.clear();
    toolbarProps.length = 0;
    createChatMock.mockReset();
    toastMock.mockReset();
    let settle!: (s: Session) => void;
    let fail!: (e: unknown) => void;
    createChatMock.mockImplementation(() => new Promise<Session>((res, rej) => { settle = res; fail = rej; }));
    const container = new _FakeNode();
    const root = createRoot(container);
    const onSelect = vi.fn();
    await act(async () => { root.render(createElement(SessionList, { project: pr, activeSession: null, onSelect })); });
    return {
      // пропсы тулбара ПОСЛЕДНЕГО рендера: клик пользователя идёт актуальным замыканием
      latest: () => toolbarProps[toolbarProps.length - 1],
      settle: (s: Session) => settle(s),
      failWith: (e: unknown) => fail(e),
      onSelect,
      unmount: () => root.unmount(),
    };
  }

  it('клик ставит creating; второй клик до ответа — no-op; ответ открывает чат и снимает блок', async () => {
    const r = await renderWithDeferredCreate();
    expect(r.latest().creating, 'в покое кнопка не заблокирована').toBeFalsy();
    await act(async () => { r.latest().onNew!(); });
    expect(createChatMock).toHaveBeenCalledTimes(1);
    expect(r.latest().creating, 'на время запроса тулбар получает creating (Button loading)').toBe(true);
    await act(async () => { r.latest().onNew!(); });
    expect(createChatMock, 'повторный клик до ответа ничего не создаёт').toHaveBeenCalledTimes(1);
    await act(async () => { r.settle(newChatFixture()); });
    expect(r.onSelect, 'созданный чат открывается один раз').toHaveBeenCalledTimes(1);
    expect(r.latest().creating, 'после ответа блок снят').toBeFalsy();
    r.unmount();
  });

  it('приватный путь держит тот же блок: обычный клик во время приватного запроса — no-op', async () => {
    const r = await renderWithDeferredCreate({ ...project, myRole: 'owner' as const });
    await act(async () => { r.latest().onNewPrivate!(); });
    expect(createChatMock).toHaveBeenCalledTimes(1);
    expect(r.latest().creating, 'приватный запрос тоже блокирует «Новый»').toBe(true);
    await act(async () => { r.latest().onNew!(); });
    expect(createChatMock, 'обычный клик во время приватного запроса — no-op').toHaveBeenCalledTimes(1);
    await act(async () => { r.settle(newChatFixture()); });
    expect(r.latest().creating).toBeFalsy();
    r.unmount();
  });

  it('отказ API снимает блок: тост с текстом сервера, следующий клик снова создаёт', async () => {
    const r = await renderWithDeferredCreate();
    await act(async () => { r.latest().onNew!(); });
    expect(r.latest().creating).toBe(true);
    await act(async () => { r.failWith(new Error('В проекте нет руководителя — попросите владельца назначить')); });
    expect(r.onSelect, 'несозданный чат не открывается').not.toHaveBeenCalled();
    expect(toastMock).toHaveBeenCalledTimes(1);
    expect((toastMock.mock.calls[0] as [string, string])[1]).toBe('В проекте нет руководителя — попросите владельца назначить');
    expect(r.latest().creating, 'отказ снимает блок').toBeFalsy();
    await act(async () => { r.latest().onNew!(); });
    expect(createChatMock, 'после отказа кнопка снова работает').toHaveBeenCalledTimes(2);
    await act(async () => { r.settle(newChatFixture()); });
    r.unmount();
  });

  it('ответ после размонтирования — без исключения наружу и без тоста', async () => {
    const r = await renderWithDeferredCreate();
    await act(async () => { r.latest().onNew!(); });
    r.unmount();
    await act(async () => { r.settle(newChatFixture()); });
    expect(toastMock, 'несмонтированное дерево не роняет ответ в отказ').not.toHaveBeenCalled();
  });
});

// === FI-4 (хвосты ревью FI-2): отсев чатов чужого проекта + «Чатов пока нет» рядом со строкой загрузки ===
describe('SessionList: FI-4 отсев чатов чужого проекта', () => {
  // Форма индекса — как в Ф-2.2: kind — единственный признак состояния; «живой» чат
  // (status 'waiting') видим и в свёрнутой группе — карточку видно без клика шеврона.
  const feat = (id: string, title: string) => ({
    featureId: id, title, projectId: 'p1', bucket: 'running' as const,
    attention: null, rail: [], chips: [], kind: 'waiting_you' as const,
    stepsAccepted: 0, stepsTotal: 0, loops: 0, now0: null, lastActivityAt: null, summary: null,
    keySessionId: null, keyArchived: false, keyProjectId: 'p1', chatCount: 1,
  });
  const sess = (id: string, projectId: string, name: string): Session => ({
    id, projectId, name, mode: 'auto', status: 'waiting', messageCount: 0,
    createdAt: '2026-10-18T10:00:00Z', updatedAt: '2026-10-18T10:00:00Z', origin: 'manual',
  } as Session);
  const link = (featureId: string) => ({ featureId, kind: 'executor' as const, taskRole: null, stepRef: null, lane: null });
  const idx: import('../types/featureIndex').FeaturesIndex = {
    features: [feat('f1', 'ФИЧА_A')],
    chats: { 'p1-linked': [link('f1')] },
  };

  // Узел с данным title-атрибутом: заголовок группы (FeatureGroupHeader.tsx:268,
  // title={feature.title}) и название чата (ChatCard.tsx:1137, span title={displayName})
  // — по нему и видим, что группа/карточка на экране (текстовые узлы в fake-DOM ненадёжны)
  const hasTitle = (n: _FakeNode, title: string): boolean => {
    if (n._attrs['title'] === title) return true;
    for (const c of n.childNodes) if (hasTitle(c, title)) return true;
    return false;
  };

  // Состояние смены проекта (SessionList.tsx:845-852): в sessions ещё лежат чаты
  // прежнего проекта (их подмешивает кэш idb), в индексе нового — их нет. Без фильтра
  // по project.id в projectSessions (SessionList.tsx:849-851) чат чужого проекта
  // всплыл бы в «Без фичи» до прихода своего списка. Мутация «убрать фильтр» → красный.
  it('индекс p1 готов, в sessions чат p2: его нет ни в «Без фичи», ни в группах', async () => {
    featuresIndexTest.reset();
    featuresIndexTest.setIndex('p1', idx);
    mockIndex = idx; // эффект useFeaturesIndex не сбрасывает индекс в EMPTY
    mockSessions = [
      sess('p1-linked', 'p1', 'ЧАТ_P1_СВЯЗАН'), // связан с f1 → группа A
      sess('p1-free', 'p1', 'ЧАТ_P1_БЕЗФИ'), // своего проекта, без связи → «Без фичи»
      sess('p2-foreign', 'p2', 'ЧАТ_P2_ЧУЖОЙ'), // чат другого проекта → нигде
    ];
    store.clear();
    store.set('cc_chat_filters:p1', JSON.stringify({ groupBy: 'features', sortOrder: 'newest' }));
    const container = new _FakeNode();
    const root = createRoot(container);
    await act(async () => { root.render(createElement(SessionList, { project, activeSession: null, onSelect: vi.fn() })); });
    // Оба чата своего проекта на экране: связанный — в группе, без связи — в «Без фичи»
    expect(hasTitle(container, 'ФИЧА_A'), 'группа A есть').toBe(true);
    expect(hasTitle(container, 'ЧАТ_P1_СВЯЗАН'), 'связанный чат в группе').toBe(true);
    expect(hasTitle(container, 'ЧАТ_P1_БЕЗФИ'), 'чат без связи в «Без фичи»').toBe(true);
    // Чат p2 — ни в «Без фичи», ни в какой-либо группе: его карточки нет вовсе
    expect(hasTitle(container, 'ЧАТ_P2_ЧУЖОЙ'), 'чата чужого проекта нет').toBe(false);
    root.unmount();
  });
});

// FI-4, минор 4: при пустом списке и НЕГОТОВОМ индексе состояния два — «Чатов пока нет»
// (empty-block до цепочки групп) и «Загружаем фичи…» (в цепочке) — и второе
// противоречит первому. Правка: пустой empty-state подавляется, пока индекс не приехал.
// Мутация: убрать из его условия !(featuresMode && !featuresReady) → «Чатов пока нет»
// возвращается → кейс красный.
describe('SessionList: FI-4 «Чатов пока нет» не рядом со строкой загрузки', () => {
  // Текст всего дерева: React кладёт одиночный текстовый ребёнок в textContent самого
  // элемента, нескольких детей — в text-ноды; берём и то, и другое (как textOf выше)
  const allText = (n: _FakeNode): string => {
    let out = n.textContent || '';
    for (const c of n.childNodes) out += allText(c);
    return out;
  };

  it('пустой проект, индекс не готов: только «Загружаем фичи…», без «Чатов пока нет»', async () => {
    featuresIndexTest.reset();
    indexGate = new Promise<void>(() => {}); // запрос индекса не возвращается: состояние «не готов»
    mockSessions = []; // список приехал пустой: loaded=true, чатов нет
    store.clear();
    store.set('cc_chat_filters:p1', JSON.stringify({ groupBy: 'features', sortOrder: 'newest' }));
    const container = new _FakeNode();
    const root = createRoot(container);
    await act(async () => { root.render(createElement(SessionList, { project, activeSession: null, onSelect: vi.fn() })); });
    indexGate = null;
    const text = allText(container);
    expect(text, 'строка загрузки есть').toContain('Загружаем фичи…');
    expect(text, 'второго empty-state рядом нет').not.toContain('Чатов пока нет');
    root.unmount();
  });
});

// === L3: мемоизация производных и деревьев списка (волна 2 «Обзор фич») ===
// filteredSessions/scoped/numberById и деревья групп (groupTrees) мемоизированы:
// рендер с неизменными зависимостями их не пересчитывает; смена зависимости
// даёт ровно один пересчёт соответствующего среза. Измерение:
//   • счётчик построений производных — тестовый шов __builds (SessionList.tsx);
//   • число замеров L1 (cpw2:group-tree / cpw2:group-features / cpw2:group-gtree) —
//     ровно один на каждое исполнение соответствующего useMemo (SessionList.tsx).
// Доказательство самого ререндера — смена isMobile: она не является зависимостью
// ни одного мемо, но видна в DOM (строка «Закрытые» становится 44px, кейс '360').
describe('SessionList: L3 мемоизация производных и деревьев', () => {
  const featL3 = (id: string, title: string, kind: 'running' | 'closed') => ({
    featureId: id, title, projectId: 'p1',
    bucket: kind === 'closed' ? 'closed' as const : 'running' as const,
    attention: null, rail: [], chips: kind === 'closed' ? ['closed' as const] : [], kind,
    stepsAccepted: 0, stepsTotal: 0, loops: 0, now0: null, lastActivityAt: null, summary: null,
    keySessionId: null, keyArchived: false, keyProjectId: 'p1', chatCount: 1,
  });
  const sL3 = (id: string, over: Partial<Session> = {}): Session => ({
    id, projectId: 'p1', name: `L3 ${id}`, mode: 'auto', status: 'waiting', messageCount: 0,
    createdAt: '2026-10-18T10:00:00Z', updatedAt: '2026-10-18T10:00:00Z', origin: 'manual', ...over,
  } as Session);
  const linkL3 = (featureId: string) => [{ featureId, kind: 'executor' as const, taskRole: null, stepRef: null, lane: null }];
  const IDX_L3: import('../types/featureIndex').FeaturesIndex = {
    features: [featL3('L3F', 'L3_GROUP', 'running'), featL3('L3C', 'L3_CLOSED', 'closed')],
    chats: { s1: linkL3('L3F'), s2: linkL3('L3F'), s3: linkL3('L3F'), s4: linkL3('L3C') },
  };

  const measureCount = (name: string) => performance.getEntriesByName(name).filter(e => e.entryType === 'measure').length;
  const snap = () => ({
    filtered: __builds.filtered, scoped: __builds.scoped, numbers: __builds.numbers,
    tree: measureCount('cpw2:group-tree'), features: measureCount('cpw2:group-features'), gtree: measureCount('cpw2:group-gtree'),
  });

  // Монтаж режима «Фичи» с фикстурой: открытая группа L3F (3 живых чата) + закрытая L3C.
  // Возвращает сним счётчиков после стабилизации первого монтажа и render с новыми пропсами.
  async function mountL3(opts: { filters?: Record<string, unknown>; sessions?: Session[]; index?: import('../types/featureIndex').FeaturesIndex } = {}) {
    performance.clearMarks(); performance.clearMeasures();
    __builds.filtered = 0; __builds.scoped = 0; __builds.numbers = 0;
    setAllFlags({});
    featuresIndexTest.reset();
    const idx = opts.index ?? IDX_L3;
    featuresIndexTest.setIndex('p1', idx);
    mockIndex = idx;
    mockSessions = opts.sessions ?? [sL3('s1'), sL3('s2'), sL3('s3'), sL3('s4')];
    store.clear();
    store.set('cc_chat_filters:p1', JSON.stringify({ groupBy: 'features', sortOrder: 'newest', ...(opts.filters ?? {}) }));
    const startIdx = msgHandlers.length; // только обработчики ЭТОГО монтажа (паттерн S2d-F2)
    const container = new _FakeNode();
    const root = createRoot(container);
    leakedRoots.push(root); // кейс снимает сам; при падении теста — снимет afterEach
    const render = (p: { activeSession?: Session | null; isMobile?: boolean } = {}) => act(async () => {
      root.render(createElement(SessionList, { project, activeSession: p.activeSession ?? null, onSelect: () => {}, isMobile: p.isMobile }));
    });
    await render();
    return { container, root, render, startIdx };
  }

  const findAll = (c: _FakeNode, attr: string, value: string): _FakeNode[] => {
    const out: _FakeNode[] = [];
    const walk = (n: _FakeNode) => {
      if (n._attrs[attr] === value) out.push(n);
      for (const ch of n.childNodes) walk(ch);
    };
    walk(c);
    return out;
  };
  const parentOfText = (n: _FakeNode, prefix: string): _FakeNode | null => {
    if (n.nodeType === 3 && (n.textContent || '').startsWith(prefix)) return n.parentElement;
    for (const c of n.childNodes) { const r = parentOfText(c, prefix); if (r) return r; }
    return null;
  };

  it('рендер с неизменными зависимостями: ни одного пересчёта производных и деревьев', async () => {
    const { container, root, render } = await mountL3();
    const base = snap();
    // sanity: первый монтаж построил всё — без этого «ноль пересчётов» была бы пустой проверкой
    expect(base.filtered, 'filteredSessions построен').toBeGreaterThanOrEqual(1);
    expect(base.scoped, 'scoped построен').toBeGreaterThanOrEqual(1);
    expect(base.numbers, 'numberById построен').toBeGreaterThanOrEqual(1);
    expect(base.tree, 'дерево списка построено').toBeGreaterThanOrEqual(1);
    expect(base.features, 'группировка по фичам построена').toBeGreaterThanOrEqual(1);
    expect(base.gtree, 'деревья групп построены').toBeGreaterThanOrEqual(1);

    // Ререндер без смены зависимостей любого мемо (isMobile — только разметка).
    // Доказательство, что рендер случился: мобильный стиль строки «Закрытые» (44px).
    await render({ isMobile: true });
    const toggle = findAll(container, 'data-testid', 'closed-section-toggle')[0];
    expect(toggle, 'строка «Закрытые» на месте').toBeTruthy();
    expect(toggle!.style.minHeight, 'ререндер произошёл: мобильная высота появилась').toBe('44px');
    const after = snap();
    expect(after, 'с теми же зависимостями не пересчитано ничего').toEqual(base);
    root.unmount();
  });

  it('смена activeId: ровно один пересчёт дерева списка и деревьев групп; производные и группировка не тронуты', async () => {
    const { root, render } = await mountL3();
    const base = snap();
    await render({ activeSession: sL3('s1') });
    const after = snap();
    expect(after.tree - base.tree, 'дерево списка — ровно один пересчёт').toBe(1);
    expect(after.gtree - base.gtree, 'деревья групп — ровно один пересчёт').toBe(1);
    expect(after.features - base.features, 'группировка не зависит от activeId').toBe(0);
    expect(after.filtered - base.filtered, 'filteredSessions не зависит от activeId').toBe(0);
    expect(after.scoped - base.scoped).toBe(0);
    expect(after.numbers - base.numbers).toBe(0);
    root.unmount();
  });

  it('смена фильтров (поиск): ровно один пересчёт filtered + дерева + деревьев групп; scoped и номера не тронуты', async () => {
    const { root } = await mountL3();
    const base = snap();
    // Тот же patch, что зовёт тулбар при вводе в поле поиска (мок тулбара пишет пропсы
    // каждого рендера — берём актуальный, паттерн W4-FB3)
    const patch = (toolbarProps[toolbarProps.length - 1] as { patch?: (p: { search: string }) => void }).patch;
    expect(patch, 'тулбар получил patch').toBeTruthy();
    await act(async () => { patch!({ search: 'zzz-нет-таких' }); });
    const after = snap();
    expect(after.filtered - base.filtered, 'filteredSessions — ровно один пересчёт').toBe(1);
    expect(after.tree - base.tree, 'дерево списка — ровно один пересчёт').toBe(1);
    expect(after.gtree - base.gtree, 'деревья групп — ровно один пересчёт').toBe(1);
    expect(after.scoped - base.scoped, 'scoped зависит только от archivedOnly').toBe(0);
    expect(after.numbers - base.numbers).toBe(0);
    expect(after.features - base.features, 'группировка не зависит от фильтров').toBe(0);
    root.unmount();
  });

  it('отметка прочтения (readVersion): ровно один пересчёт дерева и деревьев групп; производные не тронуты', async () => {
    const { root } = await mountL3();
    const base = snap();
    // Счётчик непрочитанных свёрнутых веток живёт в сборке дерева (hasUnread внутри
    // buildChatTreeRows) — его пересчёт вызывает именно readVersion-зависимость
    await act(async () => { markChatRead('s1'); });
    const after = snap();
    expect(after.tree - base.tree, 'дерево списка — ровно один пересчёт').toBe(1);
    expect(after.gtree - base.gtree, 'деревья групп — ровно один пересчёт').toBe(1);
    expect(after.filtered - base.filtered).toBe(0);
    expect(after.scoped - base.scoped).toBe(0);
    expect(after.numbers - base.numbers).toBe(0);
    expect(after.features - base.features).toBe(0);
    root.unmount();
  });

  it('смена bgWorkIds (bg_agents_presence): ровно один пересчёт дерева и деревьев групп; производные не тронуты', async () => {
    const { root, startIdx } = await mountL3();
    const base = snap();
    // Живое событие фоновой работы — через тот же канал SignalR, что ловит мок
    // (обработчик agentsPresence подписан на монтаже, паттерн S2d-F2)
    await act(async () => {
      for (const h of msgHandlers.slice(startIdx)) h({ type: 'bg_agents_presence', sessionId: 's1', active: true });
      await Promise.resolve();
    });
    const after = snap();
    expect(after.tree - base.tree, 'дерево списка — ровно один пересчёт').toBe(1);
    expect(after.gtree - base.gtree, 'деревья групп — ровно один пересчёт').toBe(1);
    expect(after.filtered - base.filtered).toBe(0);
    expect(after.scoped - base.scoped).toBe(0);
    expect(after.numbers - base.numbers).toBe(0);
    expect(after.features - base.features).toBe(0);
    root.unmount();
  });

  it('раскрытие группы и секции «Закрытые»: ровно один пересчёт деревьев групп; дерево списка и производные не тронуты', async () => {
    const { container, root } = await mountL3();
    const base = snap();
    // Шеврон открытой группы L3F (закрытая L3C не отрисована — секция свёрнута)
    const chevron = findAll(container, 'data-testid', 'feature-group-chevron')[0];
    expect(chevron, 'шеврон группы есть').toBeTruthy();
    await act(async () => { container.fireClick(chevron); });
    let after = snap();
    expect(after.gtree - base.gtree, 'раскрытие группы L3F').toBe(1);
    expect(after.tree - base.tree, 'дерево списка не зависит от раскрытия групп').toBe(0);
    expect(after.filtered - base.filtered).toBe(0);
    // Раскрытие секции «Закрытые» — тоже только деревья групп (их closed-ветка)
    const toggle = findAll(container, 'data-testid', 'closed-section-toggle')[0];
    expect(toggle, 'строка «Закрытые» на месте').toBeTruthy();
    await act(async () => { container.fireClick(toggle!); });
    after = snap();
    expect(after.gtree - base.gtree, 'раскрытие «Закрытых» — второй и последний').toBe(2);
    expect(after.tree - base.tree).toBe(0);
    expect(after.filtered - base.filtered).toBe(0);
    root.unmount();
  });

  it('порция архива «Показать ещё»: ни одного пересчёта дерева и деревьев групп; производные не тронуты', async () => {
    // Архивных 41 > порции 40 — под списком кнопка «Показать ещё 1 из 1».
    // Инвариант после правки по вердикту ревью D1: дерево и деревья групп строятся на
    // matchesFilters без окна (окно — только этап монтажа), догрузка порции их не
    // пересчитывает. Мутация «окно внутри isVisible» (isVisible в tree/groupTreeOpts
    // снова с windowShownIds): кейс красный на assert'е дерева «пересчёта нет».
    const archived = Array.from({ length: 41 }, (_, i) => sL3(`a${i}`, { isArchived: true }));
    const { container, root } = await mountL3({
      filters: { archivedOnly: true },
      sessions: archived,
      index: { features: [], chats: {} }, // групп фич нет; дерево строится в группе «Без фичи»
    });
    const base = snap();
    expect(base.tree, 'дерево построено').toBeGreaterThanOrEqual(1);
    const btn = parentOfText(container, 'Показать ещё');
    expect(btn, 'кнопки «Показать ещё» нет').toBeTruthy();
    await act(async () => { container.fireClick(btn!); });
    const after = snap();
    expect(after.tree - base.tree, 'дерево не зависит от окна — пересчёта нет').toBe(0);
    expect(after.gtree - base.gtree, 'деревья групп не зависят от окна — пересчёта нет').toBe(0);
    expect(after.filtered - base.filtered, 'состав filtered не изменился (порция — не фильтр)').toBe(0);
    expect(after.scoped - base.scoped).toBe(0);
    expect(after.numbers - base.numbers).toBe(0);
    expect(after.features - base.features).toBe(0);
    expect(parentOfText(container, 'Показать ещё'), 'после раскрытия порции кнопки нет').toBeNull();
    root.unmount();
  });

  // === X-3 (хвост ревью R-H4): ветка «нечего подхватывать» в подхвате activeSession
  // (SessionList.tsx:697). Кейсы выше доказывали только мемо списка; сам эффект
  // подхвата не был покрыт: переименование активной сессии обязано подхватиться
  // в список (не дожидаясь 5-секундного поллинга), а при равных name/model/mode —
  // вернуться тот же массив (без обновления состояния и пересчёта производных).
  // Режим 'days' здесь не случаен: в 'features' группа свёрнута, и карточка с
  // именем в DOM до клика шеврона — имя проверяем по открытой карточке.
  const hasTitleL3 = (n: _FakeNode, title: string): boolean => {
    if (n._attrs['title'] === title) return true;
    for (const c of n.childNodes) if (hasTitleL3(c, title)) return true;
    return false;
  };

  it('переименование активной сессии: подхвачено в список, производные пересобраны ровно раз', async () => {
    const { container, root, render } = await mountL3({ filters: { groupBy: 'days' } });
    const base = snap();
    expect(hasTitleL3(container, 'L3 s1'), 'старое имя в списке').toBe(true);
    await render({ activeSession: sL3('s1', { name: 'НОВОЕ ИМЯ' }) });
    expect(hasTitleL3(container, 'НОВОЕ ИМЯ'), 'новое имя в списке').toBe(true);
    expect(hasTitleL3(container, 'L3 s1'), 'старого имени в списке нет').toBe(false);
    const after = snap();
    // Состояние заменено → производные пересобраны ровно один раз (эффект сработал один)
    expect(after.filtered - base.filtered).toBe(1);
    expect(after.scoped - base.scoped).toBe(1);
    expect(after.numbers - base.numbers).toBe(1);
    root.unmount();
  });

  it('активная сессия с равными полями: тот же массив, производные не тронуты', async () => {
    const { container, root, render } = await mountL3({ filters: { groupBy: 'days' } });
    const base = snap();
    // sL3('s1') равен копии в списке (name/model/mode) — ветка «нечего подхватывать»:
    // setSessions получает prev, React не обновляет состояние, мемо не переживаются
    await render({ activeSession: sL3('s1') });
    const after = snap();
    expect(after.filtered - base.filtered, 'нового массива нет → пересчёта нет').toBe(0);
    expect(after.scoped - base.scoped).toBe(0);
    expect(after.numbers - base.numbers).toBe(0);
    expect(hasTitleL3(container, 'L3 s1'), 'список держит то же имя').toBe(true);
    root.unmount();
  });
});

// === D1: окно монтажа (волна 3 «Быстродействие чатов») ===
// Замер W3-0b: первый кадр списка 215 чатов монтировал ВСЕ 215 карточек на обеих
// ширинах. Окно: первый монтаж ≤40 карточек на ось, «Показать ещё» догружает
// следующие 40; свёрнутые ветки и закрытые фичи скрытых карточек не монтируют.
// Полный массив — источник счётчиков (это держат L3-кейс «порция» и существующие
// тесты фильтров); окно решает только DOM. Мутация «монтаж без окна»
// (ARCHIVE_PAGE → 10_000 в SessionList.tsx): первый кейс краснеет на assert'е 40.
describe('SessionList: D1 окно монтажа', () => {
  const sD1 = (n: number, over: Partial<Session> = {}): Session => ({
    id: `d${n}`, projectId: 'p1', name: `D1 ${n}`, mode: 'auto', status: 'waiting', messageCount: 0,
    createdAt: '2026-10-18T10:00:00Z', updatedAt: '2026-10-18T10:00:00Z', origin: 'manual', ...over,
  } as Session);
  const featD1 = (id: string, title: string, kind: 'running' | 'closed') => ({
    featureId: id, title, projectId: 'p1',
    bucket: kind === 'closed' ? 'closed' as const : 'running' as const,
    attention: null, rail: [], chips: kind === 'closed' ? ['closed' as const] : [], kind,
    stepsAccepted: 0, stepsTotal: 0, loops: 0, now0: null, lastActivityAt: null, summary: null,
    keySessionId: null, keyArchived: false, keyProjectId: 'p1', chatCount: 1,
  });

  async function mountD1(opts: {
    sessions: Session[]; groupBy: string; isMobile?: boolean;
    index?: import('../types/featureIndex').FeaturesIndex;
  }) {
    featuresIndexTest.reset();
    const idx = opts.index ?? { features: [], chats: {} };
    featuresIndexTest.setIndex('p1', idx);
    mockIndex = idx;
    mockSessions = opts.sessions;
    store.clear();
    store.set('cc_chat_filters:p1', JSON.stringify({ groupBy: opts.groupBy, sortOrder: 'newest' }));
    const container = new _FakeNode();
    const root = createRoot(container);
    leakedRoots.push(root); // кейс снимает сам; при падении — снимет afterEach
    await act(async () => {
      root.render(createElement(SessionList, { project, activeSession: null, onSelect: () => {}, isMobile: opts.isMobile }));
    });
    return { container, root };
  }

  // Карточка в fake-DOM — span с title={displayName} (тот же признак, что hasTitleL3)
  const countCards = (n: _FakeNode, prefix = 'D1 '): number => {
    let c = 0;
    const walk = (x: _FakeNode) => {
      const t = x._attrs['title'];
      if (typeof t === 'string' && t.startsWith(prefix)) c++;
      for (const ch of x.childNodes) walk(ch);
    };
    walk(n);
    return c;
  };
  const hasCardTitle = (n: _FakeNode, title: string): boolean => {
    if (n._attrs['title'] === title) return true;
    for (const c of n.childNodes) if (hasCardTitle(c, title)) return true;
    return false;
  };
  // Актуальный текст узла: React создаёт текстовый узел через createTextNode
  // (textContent), а обновляет через nodeValue — после перерисовки свеже значение
  // только в nodeValue (тот же приём, что в FileViewer.test.ts)
  const textValue = (n: _FakeNode): string =>
    (n as { nodeValue?: string }).nodeValue ?? n.textContent ?? '';
  const btnMore = (c: _FakeNode): _FakeNode | null => {
    const walk = (n: _FakeNode): _FakeNode | null => {
      if (n.nodeType === 3 && textValue(n).startsWith('Показать ещё')) return n.parentElement;
      for (const ch of n.childNodes) { const r = walk(ch); if (r) return r; }
      return null;
    };
    return walk(c);
  };
  const textOfNode = (n: _FakeNode): string => {
    let out = n.nodeType === 3 ? textValue(n) : '';
    for (const c of n.childNodes) out += textOfNode(c);
    return out;
  };

  const manyD1 = (n: number) => Array.from({ length: n }, (_, i) => sD1(i + 1));

  it('215 чатов, ось «Дни»: первый монтаж ровно 40 карточек и кнопка «Показать ещё 40 из 175»', async () => {
    const { container, root } = await mountD1({ sessions: manyD1(215), groupBy: 'days' });
    expect(countCards(container), 'карточек в первом кадре').toBe(40);
    const btn = btnMore(container);
    expect(btn, 'кнопки «Показать ещё» нет').toBeTruthy();
    expect(textOfNode(btn!), 'подписи кнопки').toContain('40 из 175');
    root.unmount();
  });

  it('215 чатов, плоская ось: первый монтаж ровно 40 карточек', async () => {
    const { container, root } = await mountD1({ sessions: manyD1(215), groupBy: 'none' });
    expect(countCards(container), 'карточек в первом кадре').toBe(40);
    expect(btnMore(container), 'кнопки «Показать ещё» нет').toBeTruthy();
    root.unmount();
  });

  it('215 чатов одной фичи, ось «Фичи»: первый монтаж ровно 40 карточек группы', async () => {
    const idx: import('../types/featureIndex').FeaturesIndex = {
      features: [featD1('DF', 'D1_GROUP', 'running')],
      chats: Object.fromEntries(Array.from({ length: 215 }, (_, i) => [`d${i + 1}`, [{ featureId: 'DF', kind: 'executor' as const, taskRole: null, stepRef: null, lane: null }]])),
    };
    const { container, root } = await mountD1({ sessions: manyD1(215), groupBy: 'features', index: idx });
    expect(countCards(container), 'карточек в первом кадре').toBe(40);
    expect(btnMore(container), 'кнопки «Показать ещё» нет').toBeTruthy();
    root.unmount();
  });

  it('«Показать ещё» догружает ровно +40 и доводит до полного списка', async () => {
    const { container, root } = await mountD1({ sessions: manyD1(100), groupBy: 'days' });
    expect(countCards(container)).toBe(40);
    let btn = btnMore(container);
    expect(btn, 'кнопки нет').toBeTruthy();
    await act(async () => { container.fireClick(btn!); });
    expect(countCards(container), 'первая догрузка').toBe(80);
    btn = btnMore(container);
    expect(btn, 'кнопки второй порции нет').toBeTruthy();
    // Подписка собрана из нескольких текстовых узлов («{min} из {rest}» — выражения) —
    // склеиваем текст кнопки целиком, как её видит пользователь
    expect(textOfNode(btn!), 'остаток в подписи').toContain('из 20');
    await act(async () => { container.fireClick(btn!); });
    expect(countCards(container), 'полный список').toBe(100);
    expect(btnMore(container), 'кнопки после полной догрузки нет').toBeNull();
    root.unmount();
  });

  it('двойной клик «Показать ещё»: один прирост (+40), не двойной', async () => {
    const { container, root } = await mountD1({ sessions: manyD1(100), groupBy: 'days' });
    expect(countCards(container)).toBe(40);
    const btn = btnMore(container);
    expect(btn, 'кнопки нет').toBeTruthy();
    // Оба клика до флша act: DOM ещё не пересобран, второй клик гарантированно
    // доходит до обработчика и упирается в single-flight флаг
    await act(async () => { container.fireClick(btn!); container.fireClick(btn!); });
    expect(countCards(container), 'прироста ровно одна порция').toBe(80);
    root.unmount();
  });

  // Проба вердикта ревью (D1, major): окно не входит в видимость дерева — метрики
  // свёрнутых веток считаются по полному видимому составу; окно применяется только на
  // этапе монтажа. Фикстура: 31 филлер + корень + 10 детей (42 > порции 40) — по
  // плоской сортировке окно закрывает корень и первых 8 детей (k9, k10 — вне).
  // Мутация «окно внутри isVisible» (windowShownIds обратно в предикате дерева и его
  // deps): первый кейс красный на счётчике (chevron даёт 8), L3-кейс «порция архива» —
  // на пересчёте дерева. Второй кейс держит этап монтажа: его мутация — отсутствие
  // mountNodes (краснеют уже существующие кейсы «ровно 40 карточек»).
  const d1TreeFix = () => {
    const ts = (min: number) => new Date(Date.parse('2026-10-18T18:00:00Z') - min * 60000).toISOString();
    const fillers = Array.from({ length: 31 }, (_, i) => sD1(i + 1, { updatedAt: ts(i + 1) }));
    const treeRoot = sD1(101, { name: 'TREE root', updatedAt: ts(32) });
    const kids = Array.from({ length: 10 }, (_, i) => sD1(102 + i, { name: `TREE k${i + 1}`, parentSessionId: 'd101', updatedAt: ts(33 + i) }));
    return [...fillers, treeRoot, ...kids];
  };
  const d1Chevrons = (container: _FakeNode): _FakeNode[] => {
    const out: _FakeNode[] = [];
    const walk = (n: _FakeNode) => {
      const a = n._attrs['aria-label'];
      if (typeof a === 'string' && a.startsWith('Развернуть:')) out.push(n);
      for (const c of n.childNodes) walk(c);
    };
    walk(container);
    return out;
  };

  it('окно и дерево: chevron свёрнутой ветки — полный состав детей, не оконный', async () => {
    const { container, root } = await mountD1({ sessions: d1TreeFix(), groupBy: 'days' });
    expect(btnMore(container), 'окно режет состав — кнопки «Показать ещё» нет').toBeTruthy();
    const before = d1Chevrons(container);
    expect(before.length, 'один контроль свёрнутой ветки').toBe(1);
    expect(String(before[0]._attrs['aria-label']), 'счётчик до догрузки — по полному составу').toContain('вложенных чатов 10');
    // Догрузка без раскрытия ветки: счётчик тот же (дерево на окно не пересобирается)
    const btn = btnMore(container);
    expect(btn, 'кнопки «Показать ещё» нет').toBeTruthy();
    await act(async () => { container.fireClick(btn!); });
    const after = d1Chevrons(container);
    expect(after.length, 'после догрузки тот же один контроль').toBe(1);
    expect(String(after[0]._attrs['aria-label']), 'счётчик после догрузки не изменился').toContain('вложенных чатов 10');
    // Раскрытие ветки (окно уже снято): все 10 детей в DOM
    await act(async () => { container.fireClick(after[0]); });
    for (let i = 1; i <= 10; i++) expect(hasCardTitle(container, `TREE k${i}`), `после раскрытия k${i} нет в DOM`).toBe(true);
    root.unmount();
  });

  it('окно и рендер: раскрытая ветка монтирует только детей в окне, догрузка их показывает', async () => {
    const { container, root } = await mountD1({ sessions: d1TreeFix(), groupBy: 'days' });
    const chevrons = d1Chevrons(container);
    expect(chevrons.length, 'один контроль свёрнутой ветки').toBe(1);
    await act(async () => { container.fireClick(chevrons[0]); });
    for (let i = 1; i <= 8; i++) expect(hasCardTitle(container, `TREE k${i}`), `ребёнок в окне k${i}`).toBe(true);
    for (let i = 9; i <= 10; i++) expect(hasCardTitle(container, `TREE k${i}`), `ребёнок вне окна k${i} в DOM`).toBe(false);
    const btn = btnMore(container);
    expect(btn, 'кнопки «Показать ещё» нет').toBeTruthy();
    await act(async () => { container.fireClick(btn!); });
    for (let i = 9; i <= 10; i++) expect(hasCardTitle(container, `TREE k${i}`), `после догрузки k${i} нет в DOM`).toBe(true);
    root.unmount();
  });

  // ui_probe-замер D1 на 360: кнопка «Показать ещё» вышла 34 px при пороге 40.
  // Тач-высота text-кнопки на мобиле — тот же паттерн, что «Сбросить всё» в FilterBar.
  // Мутация: убрать isMobile-ветку style у кнопки → кейс красный на assert'е minHeight.
  it('360: кнопка «Показать ещё» высотой не меньше 40', async () => {
    const { container, root } = await mountD1({ sessions: manyD1(100), groupBy: 'days', isMobile: true });
    const btn = btnMore(container);
    expect(btn, 'кнопки «Показать ещё» нет').toBeTruthy();
    expect((btn!.style as { minHeight?: string }).minHeight, 'минимальной высоты кнопки на мобиле').toBe('40px');
    root.unmount();
  });

  // C2: свёрнутая ветка не монтирует скрытых карточек (их нет в DOM). Ветка из 6
  // детей свёрнута по умолчанию (AUTO_COLLAPSE_CHILDREN=5). Мутация: вернуть
  // монтирование детей при collapsed в ChatTreeBranch → кейс красный на assert'е 0.
  it('свёрнутая ветка: детей нет в DOM; раскрытие chevron’ом их показывает', async () => {
    const sessions = [sD1(1, { name: 'TREE root' }),
      ...Array.from({ length: 6 }, (_, i) => sD1(i + 2, { name: `TREE k${i + 1}`, parentSessionId: 'd1' }))];
    const { container, root } = await mountD1({ sessions, groupBy: 'days' });
    expect(hasCardTitle(container, 'TREE root'), 'корня в списке нет').toBe(true);
    for (let i = 1; i <= 6; i++) expect(hasCardTitle(container, `TREE k${i}`), `скрытый ребёнок k${i} в DOM`).toBe(false);
    // Контрол свёрнутой ветки — кнопка с aria-label «Развернуть: …»
    const chevrons: _FakeNode[] = [];
    const walkChevron = (n: _FakeNode) => {
      const a = n._attrs['aria-label'];
      if (typeof a === 'string' && a.startsWith('Развернуть:')) chevrons.push(n);
      for (const c of n.childNodes) walkChevron(c);
    };
    walkChevron(container);
    expect(chevrons.length, 'контрола свёрнутой ветки нет').toBe(1);
    await act(async () => { container.fireClick(chevrons[0]); });
    for (let i = 1; i <= 6; i++) expect(hasCardTitle(container, `TREE k${i}`), `после раскрытия k${i} нет в DOM`).toBe(true);
    root.unmount();
  });

  // C2: закрытая фича не монтирует своих чатов — ни свёрнутая секция «Закрытые»,
  // ни раскрытая секция со свёрнутой группой (дерево группы строится только при
  // раскрытии группы). Мутация: давать rows закрытой группе без expanded
  // (groupTrees в SessionList.tsx) — кейс красный на assert'е 0.
  it('закрытая фича: её чат не в DOM ни при свёрнутой секции, ни при раскрытой секции', async () => {
    const idx: import('../types/featureIndex').FeaturesIndex = {
      features: [featD1('DC', 'D1_CLOSED', 'closed')],
      chats: { d1: [{ featureId: 'DC', kind: 'executor' as const, taskRole: null, stepRef: null, lane: null }] },
    };
    const { container, root } = await mountD1({ sessions: [sD1(1, { name: 'D1 closed chat' })], groupBy: 'features', index: idx });
    expect(hasCardTitle(container, 'D1 closed chat'), 'чата закрытой фичи в DOM').toBe(false);
    const toggle = (() => {
      const walk = (n: _FakeNode): _FakeNode | null => {
        if (n._attrs['data-testid'] === 'closed-section-toggle') return n;
        for (const c of n.childNodes) { const r = walk(c); if (r) return r; }
        return null;
      };
      return walk(container);
    })();
    expect(toggle, 'строки «Закрытые» нет').toBeTruthy();
    await act(async () => { container.fireClick(toggle!); });
    expect(hasCardTitle(container, 'D1_CLOSED'), 'закрытой группы после раскрытия секции нет').toBe(true);
    expect(hasCardTitle(container, 'D1 closed chat'), 'чата закрытой фичи в DOM после раскрытия секции').toBe(false);
    root.unmount();
  });
});

// === 0fa63f43: окно монтажа не режет ключевой чат группы ===
// Воспроизведение прода (QA-диаг, прод bcb2e12f): у ключевого чата фичи taskDone=true →
// чип 'done' (chatStatusOf), которого нет в DEFAULT_STATUSES — чат выбывает из
// filteredSessions, а окно монтажа строится только из filteredSessions, так что в окно
// такой ключ не попадает. Дерево группы ключ показывает принудительно (F2), но mountNodes
// резал строку: под заголовком — пусто и «ещё N» (N считает ключ показанным —
// противоречие «пусто + ещё 3»). Фикс: mountNodes(nodes, keyChatIds) — принудительные
// строки ключей живут вне окна.
describe('SessionList: 0fa63f43 — окно не режет ключевой чат группы', () => {
  const baseMs = Date.parse('2026-12-13T12:00:00Z');
  const minsAgo = (m: number) => new Date(baseMs - m * 60000).toISOString();
  // Филлеры — чаты «Без фичи»: свежие (занимают окно), статус waiting → чип 'active' (виден)
  const kwFill = (n: number): Session => ({
    id: `kwf${n}`, projectId: 'p1', name: `KW fill ${n}`, mode: 'auto', status: 'waiting', messageCount: 0,
    createdAt: minsAgo(n + 100), updatedAt: minsAgo(n), origin: 'manual',
  } as Session);
  // Ключевой чат прода: taskDone → чип 'done' — вне дефолтных фильтров и вне окна
  const kwDoneKey = (id: string, name: string): Session => ({
    id, projectId: 'p1', name, mode: 'auto', status: 'finished', taskDone: true, messageCount: 0,
    createdAt: minsAgo(2000), updatedAt: minsAgo(1000), origin: 'manual',
  } as Session);
  // Остальные члены группы: finished без taskDone → чип 'active' (виден фильтром),
  // но вне окна; не live/stuck → в свёрнутой группе не экспонируются
  const kwMember = (id: string, name: string): Session => ({
    id, projectId: 'p1', name, mode: 'auto', status: 'finished', messageCount: 0,
    createdAt: minsAgo(2000), updatedAt: minsAgo(1001), origin: 'manual',
  } as Session);
  const kwFeat = (featureId: string, title: string, kind: 'running' | 'closed', keySessionId: string) => ({
    featureId, title, projectId: 'p1',
    bucket: kind === 'closed' ? 'closed' as const : 'running' as const,
    attention: null, rail: [], chips: kind === 'closed' ? ['closed' as const] : [], kind,
    stepsAccepted: 0, stepsTotal: 0, loops: 0, now0: null, lastActivityAt: null, summary: null,
    keySessionId, keyArchived: false, keyProjectId: 'p1', chatCount: 4,
  });
  const edges = (fid: string) => [{ featureId: fid, kind: 'executor' as const, taskRole: null, stepRef: null, lane: null }];

  async function mountKW(sessions: Session[], index: import('../types/featureIndex').FeaturesIndex) {
    featuresIndexTest.reset();
    featuresIndexTest.setIndex('p1', index);
    mockIndex = index; // эффект useFeaturesIndex не сбрасывает индекс в EMPTY
    mockSessions = sessions;
    store.clear();
    store.set('cc_chat_filters:p1', JSON.stringify({ groupBy: 'features', sortOrder: 'newest' }));
    const container = new _FakeNode();
    const root = createRoot(container);
    leakedRoots.push(root); // кейс снимает сам; при падении — снимет afterEach
    await act(async () => {
      root.render(createElement(SessionList, { project, activeSession: null, onSelect: () => {} }));
    });
    return { container, root };
  }

  // Карточка — span с title={name} (тот же признак, что countCards в D1-блоке)
  const walkTitles = (n: _FakeNode, pred: (t: string) => boolean, hit: (n: _FakeNode) => void) => {
    const t = n._attrs['title'];
    if (typeof t === 'string' && pred(t)) hit(n);
    for (const c of n.childNodes) walkTitles(c, pred, hit);
  };
  const hasTitle = (c: _FakeNode, title: string): boolean => {
    let found = false;
    walkTitles(c, t => t === title, () => { found = true; });
    return found;
  };
  const countTitle = (c: _FakeNode, prefix: string): number => {
    let n = 0;
    walkTitles(c, t => t.startsWith(prefix), () => { n++; });
    return n;
  };
  // Кнопка по префиксу её текста («ещё N» — текст разбит на узлы, собираем целиком,
  // как textOfNode в D1-блоке); null — кнопки нет
  const textBtn = (c: _FakeNode, prefix: string): string | null => {
    const find = (n: _FakeNode): _FakeNode | null => {
      if (n.nodeType === 3) {
        const tv = (n as { nodeValue?: string }).nodeValue ?? n.textContent ?? '';
        if (tv.startsWith(prefix)) return n.parentElement;
      }
      for (const ch of n.childNodes) { const r = find(ch); if (r) return r; }
      return null;
    };
    const btn = find(c);
    if (!btn) return null;
    let out = '';
    const collect = (n: _FakeNode) => {
      if (n.nodeType === 3) out += (n as { nodeValue?: string }).nodeValue ?? n.textContent ?? '';
      for (const ch of n.childNodes) collect(ch);
    };
    collect(btn);
    return out;
  };
  // Шеврон группы фичи (data-testid из M4) и строка «Закрытые · N ›»
  const findByTestId = (c: _FakeNode, testid: string): _FakeNode | null => {
    const walk = (n: _FakeNode): _FakeNode | null => {
      if (n._attrs['data-testid'] === testid) return n;
      for (const ch of n.childNodes) { const r = walk(ch); if (r) return r; }
      return null;
    };
    return walk(c);
  };

  // Основной кейс (прод: секция «В работе», группа с ключом taskDone=true): окно
  // включено (48 видимых чатов > 40), ключ вне окна и выбит фильтром статусов.
  // Мутация: убрать keyChatIds в вызове mountNodes открытой группы (SessionList.tsx)
  // → кейс красный на первом assert'е карточки (под заголовком пусто при «ещё 3»).
  it('открытая фича, ключ «Готово» вне окна: карточка в DOM, «ещё N» под свёрнутой группой', async () => {
    const idx: import('../types/featureIndex').FeaturesIndex = {
      features: [kwFeat('KW', 'KW GROUP', 'running', 'kwk')],
      chats: { kwk: edges('KW'), kwm1: edges('KW'), kwm2: edges('KW'), kwm3: edges('KW') },
    };
    const sessions = Array.from({ length: 45 }, (_, i) => kwFill(i + 1))
      .concat([kwDoneKey('kwk', 'KW KEYCHAT'), kwMember('kwm1', 'KW MEMBER 1'), kwMember('kwm2', 'KW MEMBER 2'), kwMember('kwm3', 'KW MEMBER 3')]);
    const { container, root } = await mountKW(sessions, idx);
    // Окно включено: ровно 40 свежих филлеров; члены группы и ключ — вне окна
    expect(countTitle(container, 'KW fill '), 'окно: 40 филлеров').toBe(40);
    expect(hasTitle(container, 'KW KEYCHAT'), 'ключевой чат группы не в DOM').toBe(true);
    expect(textBtn(container, 'ещё '), 'кнопка «ещё N» под свёрнутой группой').toBe('ещё 3');
    // Раскрытая группа: ключ по-прежнему виден — карточку даёт дерево (окно его режет)
    const chevron = findByTestId(container, 'feature-group-chevron');
    expect(chevron, 'шеврон группы не найден').toBeTruthy();
    await act(async () => { container.fireClick(chevron!); });
    expect(hasTitle(container, 'KW KEYCHAT'), 'ключевой чат после раскрытия группы').toBe(true);
    expect(countTitle(container, 'KW MEMBER '), 'члены вне окна в DOM').toBe(0);
    root.unmount();
  });

  // Малый проект: видимых ≤ 40 — окно выключено (windowShownIds = null), mountNodes
  // нет-op: раскрытая группа монтирует ВСЕХ членов без кнопок догрузки. Свёрнутая —
  // экспозиция как всегда (ключ наружу, finished-член под «ещё 1»). Страж от регрессии
  // фикса на пути без окна (зелен и до фикса).
  it('малый проект (окно выключено): ключ виден свёрнутым, раскрытие монтирует всех без догрузки', async () => {
    const idx: import('../types/featureIndex').FeaturesIndex = {
      features: [kwFeat('KW2', 'KW2 GROUP', 'running', 'kwk2')],
      chats: { kwk2: edges('KW2'), kwn1: edges('KW2') },
    };
    const sessions = Array.from({ length: 3 }, (_, i) => kwFill(i + 1))
      .concat([kwDoneKey('kwk2', 'KW2 KEYCHAT'), kwMember('kwn1', 'KW2 MEMBER 1')]);
    const { container, root } = await mountKW(sessions, idx);
    expect(hasTitle(container, 'KW2 KEYCHAT'), 'ключ без окна не в DOM').toBe(true);
    expect(countTitle(container, 'KW2 MEMBER '), 'свёрнутая группа: член под «ещё»').toBe(0);
    expect(textBtn(container, 'ещё '), 'счётчик свёрнутой группы').toBe('ещё 1');
    // Раскрытие: окно выключено — член монтируется сразу, кнопки «Показать ещё» нет
    const chevron = findByTestId(container, 'feature-group-chevron');
    expect(chevron, 'шеврон группы не найден').toBeTruthy();
    await act(async () => { container.fireClick(chevron!); });
    expect(countTitle(container, 'KW2 MEMBER '), 'раскрытая группа без окна: член не смонтирован').toBe(1);
    expect(textBtn(container, 'Показать ещё'), 'кнопка догрузки при выключенном окне').toBeNull();
    root.unmount();
  });

  // Краевой случай постановки: закрытая фича, раскрытая пользователем, ключ «Готово»
  // вне окна. Свёрнутая — ключ рисует отдельная строка (мимо дерева); после раскрытия
  // группы строка снимается (expanded && !missing → null), карточку обязано дать
  // дерево группы — его монтаж режет ключ без forceIds.
  // Мутация: убрать keyChatIds в вызове mountNodes раскрытой закрытой группы → кейс
  // красный на assert'е после клика по шеврону.
  it('закрытая фича, раскрытая пользователем, ключ «Готово» вне окна: карточка в DOM', async () => {
    const idx: import('../types/featureIndex').FeaturesIndex = {
      features: [kwFeat('KWC', 'KWC GROUP', 'closed', 'kwc-key')],
      chats: { 'kwc-key': edges('KWC'), 'kwc-m1': edges('KWC') },
    };
    const sessions = Array.from({ length: 45 }, (_, i) => kwFill(i + 1))
      .concat([kwDoneKey('kwc-key', 'KWC KEY'), kwMember('kwc-m1', 'KWC MEMBER 1')]);
    const { container, root } = await mountKW(sessions, idx);
    // Секция «Закрытые»: раскрыта — свёрнутая группа показывает отдельную строку ключа
    const toggle = findByTestId(container, 'closed-section-toggle');
    expect(toggle, 'строка «Закрытые» не найдена').toBeTruthy();
    await act(async () => { container.fireClick(toggle!); });
    expect(hasTitle(container, 'KWC KEY'), 'ключ свёрнутой закрытой группы не в DOM').toBe(true);
    // Раскрытие группы: отдельная строка снимается, карточка обязана прийти из дерева
    const chevron = findByTestId(container, 'feature-group-chevron');
    expect(chevron, 'шеврон группы не найден').toBeTruthy();
    await act(async () => { container.fireClick(chevron!); });
    expect(findByTestId(container, 'feature-group-chevron')!._attrs['aria-expanded'], 'группа не раскрылась').toBe('true');
    expect(hasTitle(container, 'KWC KEY'), 'ключ раскрытой закрытой группы не в DOM').toBe(true);
    root.unmount();
  });
});
