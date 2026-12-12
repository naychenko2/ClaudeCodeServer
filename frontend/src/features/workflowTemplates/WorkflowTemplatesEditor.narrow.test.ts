// Дефект 3c6e9ac6: в настройках проекта (модалка 500px, контент ~418px) двухколоночный
// редактор сжимался — кнопка этапа получала ширину 0 и настройка этапа не открывалась.
// Исправление: при узком КОНТЕЙЕРЕ колонки складываются в стопку (список и редактор по
// одному, как на мобиле); широкий контейнер (глобальный редактор) остаётся двухколоночным.
// Окружение node: fakeDom (createRoot + act). У FNode нет clientWidth — useContainerWidth
// читает undefined и считает контейнер широким; для теста про замер подменяем значение
// через createElement (единственный читаемый узел — корень редактора, его ref).

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import type { WorkflowTemplateEntry } from './types';

vi.mock('./api', () => ({
  workflowTemplatesApi: {
    listTemplates: vi.fn(), saveTemplate: vi.fn(), deleteTemplate: vi.fn(), resetBuiltIn: vi.fn(),
  },
}));
vi.mock('../../lib/specialties', () => ({ useSpecialtyCatalog: () => [] }));
vi.mock('../../lib/personas', () => ({ usePersonas: () => [] }));
vi.mock('../../lib/toast', () => ({ showToast: vi.fn() }));

const { installFakeDom, mount, textNodes, findNodeByAttr, reactProps, uninstallFakeDom } = await import(
  '../../components/chat/__tests__/fakeDom');
const { WorkflowTemplatesEditor } = await import('./WorkflowTemplatesEditor');
const { workflowTemplatesApi } = await import('./api');

// Проектный шаблон с этапом «Интервью» — критерий приёмки: настройка «Интервью» открывается.
const projectTpl: WorkflowTemplateEntry = {
  scope: 'project', projectId: 'p1',
  template: {
    id: 'p1t', name: 'qa-p2-T1', version: 1,
    stages: [
      { role: 'interview', presence: 'on' },
      { role: 'step', presence: 'on' },
    ],
  },
  stageCount: 2,
};

// Ширина контейнера для теста замера; null — без подмены (fakeDom: undefined → широкая).
let stubWidth: number | null = null;

let mounted: { root: ReturnType<typeof mount>['root'] } | null = null;

const mountEditor = (props: Record<string, unknown>) => {
  const m = mount(createElement(WorkflowTemplatesEditor, { canWrite: true, isAdmin: false, mcpChoices: [], ...props }));
  mounted = m;
  return m;
};
// Прогнать цепочку then/catch/finally у load() внутри act — иначе setState после теста.
const flush = async () => { await act(async () => { await new Promise(r => setTimeout(r, 0)); }); };
const allText = (container: ReturnType<typeof mount>['container']) => textNodes(container).join('');
type Node = NonNullable<ReturnType<typeof findNodeByAttr>>;
// Кнопка по тексту внутри (у строк списка нет data-testid — искать иначе нечем).
const buttonByText = (root: Node, text: string): Node | null => {
  let hit: Node | null = null;
  const walk = (x: Node) => {
    if (hit) return;
    if (x.nodeName === 'BUTTON' && textNodes(x).join('').includes(text)) { hit = x; return; }
    for (const c of x.childNodes) walk(c);
  };
  walk(root);
  return hit;
};

beforeAll(() => {
  installFakeDom();
  // Подмена clientWidth на всех создаваемых узлах: читается только корень редактора
  // (ref useContainerWidth), остальным значение безразлично.
  const doc = (globalThis as unknown as { document: { createElement: (tag: string) => object } }).document;
  const orig = doc.createElement;
  doc.createElement = (tag: string) => {
    const el = orig.call(doc, tag) as Record<string, unknown>;
    if (stubWidth !== null) {
      Object.defineProperty(el, 'clientWidth', { get: () => stubWidth, configurable: true });
    }
    return el;
  };
});

afterEach(() => {
  stubWidth = null;
  if (mounted) act(() => mounted!.root.unmount());
  mounted = null;
});
afterAll(() => { uninstallFakeDom(); });

describe('дефект 3c6e9ac6: узкий контейнер — стопочная раскладка', () => {
  it('настройки проекта (контейнер 418px): открытие шаблона заменяет список редактором, есть кнопка «‹ Процессы»', async () => {
    stubWidth = 418;
    vi.mocked(workflowTemplatesApi.listTemplates).mockResolvedValue([projectTpl]);
    const { container } = mountEditor({ projectId: 'p1', projectName: 'AI Home' });
    await flush();
    // До открытия виден список шаблонов проекта.
    expect(allText(container)).toContain('qa-p2-T1');
    const item = buttonByText(container, 'qa-p2-T1');
    expect(item).not.toBeNull();
    act(() => { (reactProps(item!)?.onClick as (e: unknown) => void)({}); });
    await flush();
    // Стопка: список ушёл (в двух колонках он остался бы слева), редактор открыт,
    // кнопка возврата на месте.
    expect(allText(container)).not.toContain('Глобальные · правит админ');
    expect(buttonByText(container, '‹ Процессы')).not.toBeNull();
  });

  it('узкий контейнер: строка этапа на месте, клик по кнопке «Интервью» открывает настройку', async () => {
    stubWidth = 418;
    vi.mocked(workflowTemplatesApi.listTemplates).mockResolvedValue([projectTpl]);
    const { container } = mountEditor({ projectId: 'p1', projectName: 'AI Home' });
    await flush();
    const item = buttonByText(container, 'qa-p2-T1');
    expect(item).not.toBeNull();
    act(() => { (reactProps(item!)?.onClick as (e: unknown) => void)({}); });
    await flush();
    // Строка этапа в редакторе: контейнер больше не отнят колонкой списка 260px.
    expect(findNodeByAttr(container, 'data-stage-index', '0')).not.toBeNull();
    // До клика настройки нет.
    expect(findNodeByAttr(container, 'data-stage-settings', '')).toBeNull();
    // Клик по кнопке имени этапа — настройка открывается (имя без title — подпись роли).
    const stageBtn = findNodeByAttr(container, 'aria-label', 'Этап «Интервью»');
    expect(stageBtn).not.toBeNull();
    act(() => { (reactProps(stageBtn!)?.onClick as (e: unknown) => void)({}); });
    await flush();
    expect(findNodeByAttr(container, 'data-stage-settings', '')).not.toBeNull();
    expect(findNodeByAttr(container, 'aria-label', 'Настройка этапа «Интервью»')).not.toBeNull();
  });
});

describe('дефект 3c6e9ac6: широкий контейнер — штатная двухколоночная раскладка', () => {
  it('контейнер 1000px: список и редактор сосуществуют, кнопка «‹ Процессы» не нужна', async () => {
    stubWidth = 1000;
    vi.mocked(workflowTemplatesApi.listTemplates).mockResolvedValue([projectTpl]);
    const { container } = mountEditor({ projectId: 'p1', projectName: 'AI Home' });
    await flush();
    const item = buttonByText(container, 'qa-p2-T1');
    expect(item).not.toBeNull();
    act(() => { (reactProps(item!)?.onClick as (e: unknown) => void)({}); });
    await flush();
    // Список остался слева (две колонки), редактор открыт справа.
    expect(allText(container)).toContain('qa-p2-T1');
    expect(allText(container)).toContain('Глобальные · правит админ');
    expect(findNodeByAttr(container, 'data-stage-index', '0')).not.toBeNull();
    // Возврат не рисуется: список виден без него.
    expect(buttonByText(container, '‹ Процессы')).toBeNull();
  });
});