// Видимость ключевого чата при свёрнутой ветке (решение владельца 12.12):
// ChatTreeBranch монтирует строку-исключение ВНЕ схлопывающегося контейнера —
// в DOM видны родитель и ТОЛЬКО ключевой ребёнок; остальные дети свёрнутой ветки
// не монтируются (D1), автосворачивание не тронуто. Шеврон на строке-исключении
// разворачивает ветку целиком (onToggleCollapse(id родителя, true)).
//
// Вложенность (дефект 8283d92f): ключевой чат виден на ЛЮБОЙ глубине — закреплённый
// предок наследуется вниз через раскрытые промежуточные узлы (chatTree emit), а если
// он сам спрятан другой свёрнутой веткой, строка поднимается к видимому свёрнутому
// узлу (hoisted в ChatTreeBranch), шеврон разворачивает ЭТУ ветку.
//
// Окружение node + linkedom (паттерн FeatureGroupHeader.quick.test.tsx): нужны
// настоящие клики по шеврону, SSR-рендер обработчиков не исполняет.
//
// Мутации, которые обязаны краснить:
//  - в ChatTreeBranch `pinnedChildren` возвращает [] (ключевой тоже скрывается)
//    → краснеют «ключевой виден» и «остальные дети скрыты»;
//  - в chatTree emit наследование pin убрано (только прямые дети свёрнутого)
//    → краснеют «внук виден» и «двойная свёртка: ключевой поднят к верхнему узлу».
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

// === Вложенность (дефект 8283d92f): ключевой чат глубже прямых детей ===

// Рендер произвольного леса целиком (все корни), как это делает список
async function renderForest(chats: Session[], keyChatIds: ReadonlySet<string>, expandedIds?: Set<string>) {
  toggles.length = 0;
  const rows = buildChatTreeRows(chats, {
    isVisible: () => true,
    collapsedIds: new Set(),
    expandedIds,
    activeId: null,
    keyChatIds,
  }).rows;
  const roots = nestTreeRows(rows);
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  mounted.push({ root, host });
  await act(async () => {
    root.render(createElement('div', null, roots.map(node => createElement(ChatTreeBranch, {
      key: node.row.chat.id, node, isMobile: false,
      onToggleCollapse: (id: string, collapsedNow: boolean) => { toggles.push([id, collapsedNow]); },
      renderCard,
    }))));
  });
  return { host: host as HTMLElement, rows };
}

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

describe('ключевой чат на глубине под свёрнутой веткой (8283d92f)', () => {
  // r + 6 прямых детей (AUTO_COLLAPSE → r свёрнута сам); m — раскрытый промежуточный
  // узел; g — ключевой внук под m (глубже прямых детей свёрнутого r)
  const nested = (): Session[] => [
    mk('r'), mk('m', 'r'), mk('g', 'm'),
    ...Array.from({ length: 5 }, (_, i) => mk(`c${i}`, 'r')),
  ];

  it('внук: ключевой чат глубже прямых детей виден, остальные спрятаны', async () => {
    const { host, rows } = await renderForest(nested(), new Set(['g']));
    // Слой данных: закреплённый предок — ближайший свёрнутый (r), наследован через m
    const gRow = rows.find(r => r.chat.id === 'g');
    expect(gRow?.pinnedParentId, 'у внука не проставлен закреплённый предок').toBe('r');
    // Слой рендера: r и ключевой g в DOM; промежуточный m и остальные дети — нет
    expect(host.querySelector('[data-testid="card-r"]')).toBeTruthy();
    const g = host.querySelector('[data-testid="card-g"]');
    expect(g, 'ключевой внук спрятался вместе с веткой').toBeTruthy();
    expect(g!.getAttribute('data-role')).toBe('ключевой');
    for (const id of ['m', 'c0', 'c1', 'c2', 'c3', 'c4']) {
      expect(host.querySelector(`[data-testid="card-${id}"]`), `скрытый ${id} примонтировался`).toBeFalsy();
    }
  });

  it('шеврон внука разворачивает свёрнутую ветку-предка', async () => {
    const { host } = await renderForest(nested(), new Set(['g']));
    const chevrons = host.querySelectorAll('button[aria-label="Развернуть ветку: остальные чаты скрыты"]');
    // Шеврон ровно один — на строке-исключении (у свёрнутого r строка своя не рисуется)
    expect(chevrons.length).toBe(1);
    await act(async () => { (chevrons[0] as HTMLButtonElement).click(); });
    expect(toggles).toEqual([['r', true]]);
  });

  it('двойная свёртка: закреплённый предок сам спрятан — ключевой поднят к видимому узлу', async () => {
    // r свёрнута (6 детей); m тоже свёрнута (6 детей); g0 — ключевой DIRECT-ребёнок m.
    // Ближайший закреплённый предок g0 — m, но m спрятан свёрнутым r → исключение
    // должно подняться к r: шеврон разворачивает r, а не невидимый m.
    const chats: Session[] = [
      mk('r'), mk('m', 'r'),
      ...Array.from({ length: 5 }, (_, i) => mk(`c${i}`, 'r')),
      ...Array.from({ length: 6 }, (_, i) => mk(`g${i}`, 'm')),
    ];
    const { host, rows } = await renderForest(chats, new Set(['g0']));
    // Слой данных: ближайший закреплённый предок g0 — m (неподнятый, сырой pin)
    expect(rows.find(r => r.chat.id === 'g0')?.pinnedParentId).toBe('m');
    // Слой рендера: под свёрнутым r виден r и g0; m и прочее — спрятаны
    expect(host.querySelector('[data-testid="card-r"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="card-g0"]'), 'ключевой под двойной свёрткой спрятался').toBeTruthy();
    for (const id of ['m', 'c0', 'g1', 'g2']) {
      expect(host.querySelector(`[data-testid="card-${id}"]`), `скрытый ${id} примонтировался`).toBeFalsy();
    }
    const chevron = host.querySelector('button[aria-label="Развернуть ветку: остальные чаты скрыты"]');
    expect(chevron, 'шеврон поднятой строки не нарисован').toBeTruthy();
    await act(async () => { (chevron as HTMLButtonElement).click(); });
    // Разворачивается ВИДИМЫЙ свёрнутый предок (r), а не спрятанный m
    expect(toggles).toEqual([['r', true]]);
  });

  it('после раскрытия верхнего узла ключевой рисуется под своим закреплённым предком', async () => {
    const chats: Session[] = [
      mk('r'), mk('m', 'r'),
      ...Array.from({ length: 5 }, (_, i) => mk(`c${i}`, 'r')),
      ...Array.from({ length: 6 }, (_, i) => mk(`g${i}`, 'm')),
    ];
    const { host } = await renderForest(chats, new Set(['g0']), new Set(['r']));
    // r раскрыт: m виден и сам свёрнут; ключевой g0 — его исключение
    expect(host.querySelector('[data-testid="card-r"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="card-m"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="card-g0"]'), 'ключевой пропал после раскрытия r').toBeTruthy();
    expect(host.querySelector('[data-testid="card-c0"]')).toBeTruthy();
  });
});
