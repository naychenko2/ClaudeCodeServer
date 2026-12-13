// П7 (фича b1bbcf43, screens-project.md `codegraph` / `arch`): на телефоне нет полотна.
// Мобильные экраны «Граф кода» и «Архитектура» НЕ монтируют CodeGraphCanvas/мини-карту
// и Viaduct-iframe: в DOM нет ни <canvas>, ни <iframe>, а строки списка на месте
// (критерий c2 карточки). Сторы мокаются: граф готов с одним хабом, архитектура —
// JSON-аутлайн C4.
//
// Окружение — node + linkedom (приём CommitMobile.test.tsx).

import { describe, it, expect, vi, afterEach } from 'vitest';
import { parseHTML } from 'linkedom';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body></body></html>');
Object.assign(win, {
  matchMedia: (query: string) => {
    const m = /max-width:\s*(\d+)px/.exec(query);
    return {
      matches: m ? 360 <= Number(m[1]) : true,
      addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {},
    };
  },
  location: { origin: 'http://localhost:5000', href: 'http://localhost:5000/', hash: '', protocol: 'http:' },
  history: { back: () => {} },
});
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.stubGlobal('localStorage', {
  getItem: () => null, setItem: () => {}, removeItem: () => {},
});
vi.stubGlobal('sessionStorage', {
  getItem: () => null, setItem: () => {}, removeItem: () => {},
});

const h = vi.hoisted(() => ({
  graph: null as unknown,
  arch: null as unknown,
}));

// Сторы графа и архитектуры — моки; тяжёлые дочерние модули (мини-карта, диалог
// создания, Viaduct-обвязка сборки) в мобильные тела не попадают и заглушены
vi.mock('../../lib/codeGraph', () => ({
  useCodeGraph: () => h.graph,
  useCodeGraphActions: () => ({ load: vi.fn() }),
  GRAPH_RELATIONS: [],
}));
vi.mock('../../features/codegraph/CodeGraphMiniMap', () => ({ CodeGraphMiniMap: () => null }));
vi.mock('../../features/architecture/architectureStore', () => ({
  useArchitecture: () => h.arch,
  loadArchitecture: vi.fn(),
  generateArchitecture: vi.fn(),
  startBlank: vi.fn(),
  requestFocus: vi.fn(),
}));
vi.mock('../../features/architecture/ArchitectureBuild', () => ({
  agentBlockedHint: () => null,
  useAgentBuild: () => ({ blocked: false }),
  useAgentPref: () => ({ pref: null, setPref: () => {} }),
}));
vi.mock('../../features/architecture/ArchitectureCreateDialog', () => ({ ArchitectureCreateDialog: () => null }));
// Мобильные панели гейтятся useSubsystem: по умолчанию стор подсистем пуст
// (бэк передаёт `subsystems` на старте в App.tsx), и оба экрана отдают
// «Раздел отключён». Включаем целевые подсистемы — гейт «выключено» покрыт
// отдельно и не слабее: GraphMobile.test.tsx (code-graph, 0 запросов) и
// ArchMobile.test.tsx (architecture, 0 запросов)
vi.mock('../../lib/subsystems', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/subsystems')>();
  return {
    ...orig,
    useSubsystem: () => true,
    isSubsystemEnabled: () => true,
  };
});

// react/react-dom импортируются ПОСЛЕ стабов: canUseDOM вычисляется на загрузке react-dom
const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { CodeGraphMobileList } = await import('../../features/codegraph/CodeGraphPanel');
const { ArchitectureMobileTree } = await import('../../features/architecture/ArchitecturePanel');

let root: ReturnType<typeof createRoot> | null = null;

async function renderNode(node: ReturnType<typeof createElement>) {
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  root = createRoot(host as unknown as HTMLElement);
  await act(async () => {
    root!.render(node);
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });
}

afterEach(() => {
  act(() => { root?.unmount(); });
  root = null;
  doc.body.innerHTML = '';
});

describe('мобильные экраны без полотна', () => {
  it('Граф кода — ни canvas, ни iframe; строки хабов на месте', async () => {
    h.graph = {
      status: 'ready', error: null,
      data: {
        nodes: [{
          id: 'n1', label: 'ServerMessage',
          fullyQualifiedName: 'ClaudeHomeServer.Protocol.ServerMessage',
          sourceFile: 'src/Protocol/ServerMessage.cs', sourceLocation: '12:1', kind: 'class',
        }],
        edges: [],
        godNodes: ['n1'],
      },
    };
    await renderNode(createElement(CodeGraphMobileList, { projectId: 'p1', onOpenFile: () => {}, onBuild: () => {} }));
    expect(doc.querySelector('canvas'), 'полотно графа не монтируется').toBeNull();
    expect(doc.querySelector('iframe'), 'виджетов-фреймов нет').toBeNull();
    expect(doc.body.textContent, 'хаб отрисован строкой').toContain('ServerMessage');
    expect(doc.body.textContent).toContain('src/Protocol/ServerMessage.cs');
  });

  it('Архитектура — ни Viaduct-iframe; дерево C4 на месте', async () => {
    h.arch = {
      projectId: 'p1', status: 'ready', error: null, blank: false, content: null,
      localValue: JSON.stringify({ state: { model: {
        systems: [{ id: 'sys1', name: 'AI Home', technology: '.NET' }],
        containers: [{ id: 'c1', name: 'Бэк', systemId: 'sys1', technology: 'ASP.NET' }],
      } } }),
    };
    await renderNode(createElement(ArchitectureMobileTree, { projectId: 'p1' }));
    expect(doc.querySelector('iframe'), 'Viaduct на телефоне не открывается').toBeNull();
    expect(doc.querySelector('canvas'), 'холста нет').toBeNull();
    expect(doc.body.textContent, 'система отрисована строкой').toContain('AI Home');
    expect(doc.body.textContent).toContain('Схема (холст) рисуется на компьютере');
  });
});