// M2-W2G · мобильный «Граф кода» (критерий c1 + graphRace в части поиска):
//  • поиск типа: запрос фильтрует по label/FQN; последний ввод побеждает —
//    фильтрация синхронная от текущего ввода, гонки ответа нет по построению;
//  • полотно: «Показать схему» открывает отдельный экран с фокус-окрестностью
//    и масштабом — увеличение меняет viewBox (окно сжимается вокруг центра),
//    уменьшение возвращает ИСХОДНЫЙ «0 0 390 620», сброс восстанавливает его;
//  • карточка и связи: тап по строке открывает карточку типа; graphIn (входящие)
//    и graphOut (исходящие) открывают по одной ожидаемой паре путь:строка;
//    направление «источник → цель» не переворачивается;
//  • без допуска: подсистема выключена — 0 запросов и 0 открытий
//    («Раздел отключён», строки не отрисованы).
// Окружение — node + fakeDom (паттерн broadcast.test.tsx); стор lib/codeGraph —
// настоящий, управляемы api.projects.codeGraph и lib/subsystems.useSubsystem.
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { act, createElement } from 'react';
import {
  installFakeDom, mount, uninstallFakeDom, findNodeByAttr, textNodes, reactProps,
} from '../../../components/chat/__tests__/fakeDom';

// Хранилище браузера и управляемые счётчики: hoisted — переживают resetModules
const h = vi.hoisted(() => {
  const store = new Map<string, string>();
  (globalThis as { self?: unknown }).self = globalThis;
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => store.clear(),
    key: () => null,
    get length() { return store.size; },
  } as Storage;
  // rAF-полифилл: переход сцен холста (SceneTransition) просит кадр при монтировании
  const g = globalThis as {
    requestAnimationFrame?: (cb: (t: number) => void) => number;
    cancelAnimationFrame?: (id: number) => void;
  };
  if (!g.requestAnimationFrame) {
    g.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0) as unknown as number;
    g.cancelAnimationFrame = (id) => { clearTimeout(id); };
  }
  return {
    enabled: new Set<string>(['code-graph']),
    graph: null as unknown,
    graphCalls: 0,
    onOpenFile: vi.fn(),
    onBuild: vi.fn(),
  };
});

vi.mock('../../../lib/api', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/api')>();
  return {
    ...orig,
    api: {
      ...orig.api,
      projects: {
        ...orig.api.projects,
        codeGraph: () => {
          h.graphCalls++;
          return Promise.resolve(h.graph);
        },
      },
    },
  };
});

vi.mock('../../../lib/subsystems', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/subsystems')>();
  return {
    ...orig,
    useSubsystem: (key: string) => h.enabled.has(key),
    isSubsystemEnabled: (key: string) => h.enabled.has(key),
  };
});

// ── Фикстура графа: 4 типа, известные пути и строки ──
// n1 SessionManager — цель двух рёбер (graphIn: ChatPanel, TaskManager),
// источник одного (graphOut: ISessionStore). Строки — для проверок «до строки»
function fixtureGraph() {
  return {
    nodes: [
      { id: 'n1', label: 'SessionManager', fullyQualifiedName: 'ClaudeHomeServer.Services.SessionManager', sourceFile: 'backend/ClaudeHomeServer/Services/SessionManager.cs', sourceLocation: '10:1', kind: 'Class' },
      { id: 'n2', label: 'ISessionStore', fullyQualifiedName: 'ClaudeHomeServer.Core.Services.ISessionStore', sourceFile: 'backend/ClaudeHomeServer.Core/Services/ISessionStore.cs', sourceLocation: '20:1', kind: 'Interface' },
      { id: 'n3', label: 'ChatPanel', fullyQualifiedName: 'frontend/src/components/ChatPanel', sourceFile: 'frontend/src/components/ChatPanel.tsx', sourceLocation: '30:1', kind: 'Component' },
      { id: 'n4', label: 'TaskManager', fullyQualifiedName: 'ClaudeHomeServer.Tasks.TaskManager', sourceFile: 'backend/ClaudeHomeServer.Tasks/TaskManager.cs', sourceLocation: '40:1', kind: 'Class' },
    ],
    edges: [
      { source: 'n3', target: 'n1', relation: 'Calls', confidence: 'Extracted' },
      { source: 'n4', target: 'n1', relation: 'References', confidence: 'Inferred' },
      { source: 'n1', target: 'n2', relation: 'Calls', confidence: 'Extracted' },
    ],
    godNodes: ['n1'],
    metadata: { builtAt: null, nodeCount: 4, edgeCount: 3, fileCount: 4, isStale: false },
  };
}

let Comp: typeof import('../CodeGraphPanel');
let liveRoot: { unmount: () => void } | null = null;

const flush = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });

function mountList() {
  const { root, container } = mount(createElement(Comp.CodeGraphMobileList, {
    projectId: 'p-graph',
    onOpenFile: h.onOpenFile,
    onBuild: h.onBuild,
  }));
  liveRoot = root;
  return container;
}

// клик по узлу с data-testid (обработчик — reactProps узла, как в broadcast.test.tsx)
function clickTestId(container: ReturnType<typeof mount>['container'], testId: string) {
  const n = findNodeByAttr(container, 'data-testid', testId);
  if (!n) throw new Error(`не найден узел data-testid=${testId}`);
  act(() => { (reactProps(n)!.onClick as () => void)(); });
}

// первый input в дереве (поле поиска — единственный input на экране списка)
function firstInput(container: ReturnType<typeof mount>['container']) {
  const walk = (x: { nodeType: number; nodeName: string; childNodes: unknown[] }): unknown => {
    if (x.nodeType === 1 && x.nodeName === 'INPUT') return x;
    for (const c of x.childNodes) {
      const hit = walk(c as { nodeType: number; nodeName: string; childNodes: unknown[] });
      if (hit) return hit;
    }
    return null;
  };
  const n = walk(container as never);
  if (!n) throw new Error('не найдено поле поиска');
  return n as Parameters<typeof reactProps>[0];
}

function typeSearch(container: ReturnType<typeof mount>['container'], value: string) {
  const input = firstInput(container);
  act(() => {
    (reactProps(input)!.onChange as (e: { target: { value: string } }) => void)({ target: { value } });
  });
}

// viewBox холста: единственный svg с preserveAspectRatio (у иконок lucide его нет,
// а viewBox у всех 24×24 — искали бы не тот узел)
function canvasViewBox(container: ReturnType<typeof mount>['container']): string | null {
  const n = findNodeByAttr(container, 'preserveAspectRatio', 'xMidYMid meet');
  return n ? n.getAttribute('viewBox') : null;
}

// текстовые узлы склеиваем БЕЗ разделителя: React рендерит {выражение} и литерал рядом
// отдельными узлами ('Документы · ' + '1', '125' + '%')
const allText = (c: ReturnType<typeof mount>['container']) => textNodes(c as never).join('');

beforeEach(async () => {
  installFakeDom();
  h.enabled = new Set(['code-graph']);
  h.graphCalls = 0;
  h.graph = fixtureGraph();
  h.onOpenFile.mockClear();
  h.onBuild.mockClear();
  vi.resetModules();
  Comp = await import('../CodeGraphPanel');
});

afterEach(() => {
  if (liveRoot) { act(() => { liveRoot!.unmount(); }); liveRoot = null; }
});

afterAll(() => { uninstallFakeDom(); });

describe('GraphMobile — поиск типа (c1)', () => {
  it('хабы без запроса; запрос находит по label и FQN', async () => {
    const c = mountList();
    await flush();
    // без запроса — god-узлы (n1)
    expect(findNodeByAttr(c, 'data-testid', 'graph-node-n1')).not.toBeNull();
    // поиск по label
    typeSearch(c, 'Chat');
    await flush();
    expect(findNodeByAttr(c, 'data-testid', 'graph-node-n3')).not.toBeNull();
    expect(findNodeByAttr(c, 'data-testid', 'graph-node-n1')).toBeNull();
    // поиск по части FQN
    typeSearch(c, 'core.services');
    await flush();
    expect(findNodeByAttr(c, 'data-testid', 'graph-node-n2')).not.toBeNull();
    expect(allText(c)).not.toContain('Ничего не нашлось.');
  });

  it('graphRace: последний ввод побеждает — результаты отвечает на ПОСЛЕДНИЙ запрос', async () => {
    const c = mountList();
    await flush();
    typeSearch(c, 'Chat');
    await flush();
    typeSearch(c, 'Session');
    await flush();
    // «Session» находит SessionManager и ISessionStore; ChatPanel — уже нет
    expect(findNodeByAttr(c, 'data-testid', 'graph-node-n1')).not.toBeNull();
    expect(findNodeByAttr(c, 'data-testid', 'graph-node-n2')).not.toBeNull();
    expect(findNodeByAttr(c, 'data-testid', 'graph-node-n3')).toBeNull();
  });
});

describe('GraphMobile — карточка и связи до строки (c1)', () => {
  it('тап по строке открывает карточку; исходник ведёт в путь:строку', async () => {
    const c = mountList();
    await flush();
    clickTestId(c, 'graph-node-n1');
    await flush();
    expect(allText(c)).toContain('Карточка типа');
    expect(allText(c)).toContain('ClaudeHomeServer.Services.SessionManager');
    // переход к исходнику типа — путь и строка
    clickTestId(c, 'graph-source');
    expect(h.onOpenFile).toHaveBeenCalledTimes(1);
    expect(h.onOpenFile).toHaveBeenCalledWith('backend/ClaudeHomeServer/Services/SessionManager.cs', 10);
  });

  it('graphIn и graphOut открывают по 1 ожидаемой паре путь:строка', async () => {
    const c = mountList();
    await flush();
    clickTestId(c, 'graph-node-n1');
    await flush();
    // входящие (graphIn): n3→n1 (ChatPanel, 30:1) и n4→n1; direction не переворачивается
    expect(findNodeByAttr(c, 'data-testid', 'graph-in')).not.toBeNull();
    clickTestId(c, 'graph-link-in-n3-0');
    expect(h.onOpenFile).toHaveBeenCalledTimes(1);
    expect(h.onOpenFile).toHaveBeenCalledWith('frontend/src/components/ChatPanel.tsx', 30);
    // исходящие (graphOut): n1→n2 (ISessionStore, 20:1)
    expect(findNodeByAttr(c, 'data-testid', 'graph-out')).not.toBeNull();
    clickTestId(c, 'graph-link-out-n2-0');
    expect(h.onOpenFile).toHaveBeenCalledTimes(2);
    expect(h.onOpenFile).toHaveBeenLastCalledWith('backend/ClaudeHomeServer.Core/Services/ISessionStore.cs', 20);
  });
});

describe('GraphMobile — полотно и масштаб (c1)', () => {
  it('увеличить и уменьшить масштаб с возвратом к исходному', async () => {
    const c = mountList();
    await flush();
    clickTestId(c, 'graph-node-n1');
    await flush();
    clickTestId(c, 'graph-canvas-open');
    await flush();
    // мобильная раскладка фокуса: 390×620
    expect(canvasViewBox(c)).toBe('0 0 390 620');
    // увеличение: окно сжимается вокруг центра (390/1.25=312, 620/1.25=496)
    clickTestId(c, 'zoom-in');
    await flush();
    expect(canvasViewBox(c)).toBe('39 62 312 496');
    expect(allText(c)).toContain('125%');
    // уменьшение — возврат к ИСХОДНОму масштабу
    clickTestId(c, 'zoom-out');
    await flush();
    expect(canvasViewBox(c)).toBe('0 0 390 620');
    // после увеличения сброс возвращает исходный масштаб
    clickTestId(c, 'zoom-in');
    await flush();
    expect(canvasViewBox(c)).toBe('39 62 312 496');
    clickTestId(c, 'zoom-reset');
    await flush();
    expect(canvasViewBox(c)).toBe('0 0 390 620');
    expect(allText(c)).toContain('100%');
  });
});

describe('GraphMobile — без допуска (c1)', () => {
  it('выключенная подсистема: 0 запросов и 0 открытий', async () => {
    h.enabled.clear();
    const c = mountList();
    await flush();
    expect(allText(c)).toContain('Раздел отключён');
    // ни графа не запрашивали, ни в файл никто не водил
    expect(h.graphCalls).toBe(0);
    expect(h.onOpenFile).not.toHaveBeenCalled();
    // и строк для перехода нет
    expect(findNodeByAttr(c, 'data-testid', 'graph-node-n1')).toBeNull();
  });
});