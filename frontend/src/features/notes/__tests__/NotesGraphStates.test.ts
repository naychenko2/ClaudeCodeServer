// Дизайн-блокеры 6a167b19 (сверка b33eef43, пункт 2): первый запрос графа отклонялся,
// исключение проглатывалось (.catch(() => {})), graph оставался пустым — на экране
// «Загрузка графа…» без повтора, сбой был неотличим от ожидания. Теперь провал
// первого запроса — состояние ошибки с «Повторить» (primitives.md «EmptyState»:
// «Ошибка: красная плитка и „Повторить“»), «Повторить» перезапускает запрос.
//
// Окружение — fakeDom (как в NotesPage.test.ts): NotesGraph берёт api/useNotesVersion
// из aihome_shell/kit, и kit в fakeDom резолвится. Симуляция d3 замокана: реальный
// useForceSimulation заводит timer, которому в этих пробах делать нечего.
//
// Мутации (вывод прогона — в отчёте задачи):
// (1) вернуть в NotesGraph .catch(() => {}) без setGraphError → краснеет
//     «отказ графа → ошибка с повтором, не вечная загрузка»;
// (2) убрать retryKey из зависимостей эффекта → «Повторить» не перезапрашивает
//     (краснеет счётчик вызовов api.notes.graph).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, createElement } from 'react';
import {
  installFakeDom, mount, reactProps, textNodes, uninstallFakeDom,
} from '../../../components/chat/__tests__/fakeDom';

// Узел fakeDom в сужении этого файла (FNode не экспортируется как тип)
type AnyNode = {
  nodeType: number; nodeName: string; nodeValue?: string;
  childNodes: AnyNode[]; style: Record<string, string>;
};

const m = vi.hoisted(() => ({ graph: vi.fn<() => Promise<unknown>>() }));

vi.mock('../../../lib/api', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/api')>();
  return {
    ...orig,
    api: { ...orig.api, notes: { ...orig.api.notes, graph: () => m.graph() } },
  };
});
// Стор заметок: версия графа в этих пробах не меняется
vi.mock('../../../lib/notes', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/notes')>();
  return { ...orig, useNotesVersion: () => 0 };
});
// kit тянет подписки сторов через signalr — глушим, как в NotesPage.test.ts
vi.mock('../../../lib/signalr', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/signalr')>();
  return { ...orig, onMessage: () => () => {}, onPreviewMessage: () => () => {} };
});
// Симуляция графа — заглушка: без d3-timer'ов (доска/канвас в этих пробах не рисуется)
vi.mock('../graph/useForceSimulation', () => ({
  useForceSimulation: () => ({
    nodes: () => [], links: () => [],
    sim: () => ({}), refreshCollide: () => {},
  }),
}));

function textOf(n: AnyNode, out: string[] = []): string[] {
  if (n.nodeType === 3) out.push(n.nodeValue ?? '');
  for (const c of n.childNodes) textOf(c, out);
  return out;
}
function findButtonByText(container: AnyNode, text: string): AnyNode | null {
  let hit: AnyNode | null = null;
  const walk = (x: AnyNode) => {
    if (hit) return;
    if (x.nodeType === 1 && x.nodeName === 'BUTTON' && textOf(x).join(' ').includes(text)) { hit = x; return; }
    for (const c of x.childNodes) walk(c);
  };
  walk(container);
  return hit;
}
function clickNode(node: AnyNode) {
  const props = reactProps(node) as { onClick?: () => void } | null;
  if (!props?.onClick) throw new Error('у узла нет onClick');
  act(() => props.onClick());
}

async function settle() {
  await act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); });
}

function prepareEnv() {
  installFakeDom();
  // useGraphSettings персистит настройки в localStorage; useThemeColors вешает
  // MutationObserver на document.documentElement — в fakeDom их нет
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {}, clear: () => {} });
  vi.stubGlobal('MutationObserver', class { observe() {} disconnect() {} unobserve() {} });
  vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }));
  const w = (globalThis as { window: Record<string, unknown> }).window;
  if (typeof w.addEventListener !== 'function') { w.addEventListener = () => {}; w.removeEventListener = () => {}; }
}

const { NotesGraph } = await import('../NotesGraph');

function mountGraph() {
  return mount(createElement(NotesGraph, {
    selectedId: null,
    onSelectNode: () => {},
    hidePanel: true,
  }));
}

describe('NotesGraph: состояние отказа загрузки (дизайн-блокеры 6a167b19)', () => {
  beforeEach(() => {
    prepareEnv();
    m.graph.mockReset();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    uninstallFakeDom();
  });

  it('пока запрос в полёте — «Загрузка графа…», ошибки нет', async () => {
    m.graph.mockReturnValue(new Promise(() => {}));   // висящий запрос
    const { root, container } = mountGraph();
    await settle();
    const txt = textNodes(container).join(' ');
    expect(txt).toContain('Загрузка графа…');
    expect(txt).not.toContain('Не удалось загрузить граф');
    root.unmount();
  });

  it('отказ графа → ошибка с повтором, не вечная загрузка', async () => {
    m.graph.mockRejectedValue(new Error('сбой сети'));
    const { root, container } = mountGraph();
    await settle();
    const txt = textNodes(container).join(' ');
    expect(txt, 'сбой показан ошибкой').toContain('Не удалось загрузить граф');
    expect(txt, 'вечной загрузки нет').not.toContain('Загрузка графа…');
    const retry = findButtonByText(container, 'Повторить');
    expect(retry, 'кнопка «Повторить» есть').not.toBeNull();
    root.unmount();
  });

  it('«Повторить» перезапускает запрос графа', async () => {
    m.graph.mockRejectedValue(new Error('сбой сети'));
    const { root, container } = mountGraph();
    await settle();
    expect(m.graph, 'первый запрос ушёл').toHaveBeenCalledTimes(1);
    const retry = findButtonByText(container, 'Повторить');
    expect(retry).not.toBeNull();
    clickNode(retry!);
    await settle();
    expect(m.graph, '«Повторить» перезапросил граф').toHaveBeenCalledTimes(2);
    // повторный отказ — та же ошибка с повтором (состояние не залипает в загрузке)
    const txt = textNodes(container).join(' ');
    expect(txt).toContain('Не удалось загрузить граф');
    expect(txt).not.toContain('Загрузка графа…');
    root.unmount();
  });
});