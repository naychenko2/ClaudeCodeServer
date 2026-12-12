// Видимость ключевого чата при свёрнутой ветке (решение владельца 12.12):
// ChatTreeBranch монтирует строку-исключение ВНЕ схлопывающегося контейнера —
// в DOM видны родитель и ТОЛЬКО ключевой ребёнок; остальные дети свёрнутой ветки
// не монтируются (D1), автосворачивание не тронуто. Шеврон на строке-исключении
// разворачивает ветку целиком (onToggleCollapse(id родителя, true)).
//
// Окружение node + linkedom (паттерн FeatureGroupHeader.quick.test.tsx): нужны
// настоящие клики по шеврону, SSR-рендер обработчиков не исполняет.
//
// Мутация, которая обязана краснить: в ChatTreeBranch `pinnedChildren`
// возвращает [] (ключевой тоже скрывается) → краснеют «ключевой виден» и
// «остальные дети скрыты».
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseHTML } from 'linkedom';

// Цепочка импортов ChatTreeRow → ChatCard может дёрнуть api при загрузке —
// безопасная заглушка (паттерн FeatureGroupHeader.quick.test.tsx)
vi.mock('../../lib/api', () => {
  const stub = (): unknown => new Proxy(function () { /* noop */ }, {
    get: (_t, p) => (p === 'then' ? undefined : stub()),
    apply: () => Promise.resolve([]),
  });
  return { api: new Proxy({} as Record<string, unknown>, { get: (_t, p) => (p in _t ? _t[p as string] : stub()) }) };
});

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(win, {
  matchMedia: (q: string) => ({
    matches: false,
    addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
  }),
  innerWidth: 1280,
  innerHeight: 800,
});
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('CustomEvent', win.CustomEvent);
vi.stubGlobal('localStorage', {
  getItem: () => null, setItem: () => {}, removeItem: () => {}, clear: () => {},
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { buildChatTreeRows } = await import('../../lib/chatTree');
const { ChatTreeBranch, nestTreeRows } = await import('../ChatTreeRow');
type Session = import('../../types').Session;

// Ветка: корень p + 6 прямых детей (AUTO_COLLAPSE_CHILDREN=5 → свёрнута сама)
function mkChats(): Session[] {
  const mk = (id: string, parent?: string): Session => ({
    id,
    mode: 'auto',
    status: 'finished',
    messageCount: 0,
    createdAt: '2026-07-20T10:00:00Z',
    updatedAt: '2026-07-20T10:00:00Z',
    origin: 'manual',
    parentSessionId: parent,
  } as Session);
  return [mk('p'), ...Array.from({ length: 6 }, (_, i) => mk(`c${i}`, 'p'))];
}

const toggles: [string, boolean][] = [];
const mounted: { root: ReturnType<typeof createRoot>; host: HTMLElement }[] = [];

// Карточка — заглушка: виден id чата и метка роли, которую передал ChatTreeBranch
const renderCard = (chat: Session, _inset: number, role?: string) =>
  createElement('div', { 'data-testid': `card-${chat.id}`, 'data-role': role }, chat.id);

async function render(opts: { keyChatIds?: ReadonlySet<string>; expandedIds?: Set<string> } = {}) {
  toggles.length = 0;
  const rows = buildChatTreeRows(mkChats(), {
    isVisible: () => true,
    collapsedIds: new Set(),
    expandedIds: opts.expandedIds,
    activeId: null,
    keyChatIds: opts.keyChatIds,
  }).rows;
  const roots = nestTreeRows(rows);
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  mounted.push({ root, host });
  await act(async () => {
    root.render(createElement(ChatTreeBranch, {
      node: roots[0],
      isMobile: false,
      onToggleCollapse: (id: string, collapsedNow: boolean) => { toggles.push([id, collapsedNow]); },
      renderCard,
    }));
  });
  return host as HTMLElement;
}

afterEach(() => {
  for (const { root, host } of mounted.splice(0, mounted.length)) {
    act(() => { root.unmount(); });
    host.remove();
  }
});

describe('ключевой чат при свёрнутой ветке (ChatTreeBranch)', () => {
  it('ветка с 6 детьми, один ключевой: видны родитель и ТОЛЬКО ключевой ребёнок', async () => {
    const host = await render({ keyChatIds: new Set(['c2']) });
    expect(host.querySelector('[data-testid="card-p"]')).toBeTruthy();
    const key = host.querySelector('[data-testid="card-c2"]');
    expect(key, 'ключевой ребёнок спрятался вместе с веткой').toBeTruthy();
    // Метка «ключевой» доехала до карточки (token-чип ChatCard получает role)
    expect(key!.getAttribute('data-role')).toBe('ключевой');
    // Остальные дети скрыты: автосворачивание не тронуто
    for (const id of ['c0', 'c1', 'c3', 'c4', 'c5']) {
      expect(host.querySelector(`[data-testid="card-${id}"]`), `скрытый ${id} примонтировался`).toBeFalsy();
    }
  });

  it('без keyChatIds: виден только родитель — поведение как раньше', async () => {
    const host = await render();
    expect(host.querySelector('[data-testid="card-p"]')).toBeTruthy();
    for (const id of ['c0', 'c1', 'c2', 'c3', 'c4', 'c5']) {
      expect(host.querySelector(`[data-testid="card-${id}"]`)).toBeFalsy();
    }
  });

  it('шеврон на строке-исключении разворачивает ВЕТКУ (onToggleCollapse(id родителя, true))', async () => {
    const host = await render({ keyChatIds: new Set(['c2']) });
    const chevron = host.querySelector('button[aria-label="Развернуть ветку: остальные чаты скрыты"]');
    expect(chevron, 'шеврон ветки у ключевой строки не нарисован').toBeTruthy();
    await act(async () => { chevron!.click(); });
    expect(toggles).toEqual([['p', true]]);
  });

  it('раскрытая ветка: видны все дети, метка-исключение не нужна', async () => {
    const host = await render({ expandedIds: new Set(['p']) });
    for (const id of ['c0', 'c1', 'c2', 'c3', 'c4', 'c5']) {
      expect(host.querySelector(`[data-testid="card-${id}"]`)).toBeTruthy();
    }
    expect(host.querySelector('button[aria-label="Развернуть ветку: остальные чаты скрыты"]')).toBeFalsy();
  });
});