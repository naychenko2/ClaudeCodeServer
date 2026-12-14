// Секция «Процессы» карточки проекта (задача 98ae1ccf): сводка аккордеона
// «N шаблон/шаблона/шаблонов», компактный пикер (listTemplates(projectId),
// имена и мета B08, выбор строки — подсветка data-selected) и окно правки: до
// клика редактора нет, после — смонтирован с пропсами проекта; закрытие окна
// перечитывает список. Редактор застаблен стабом (его монтаж проверяют
// тесты самого редактора). Окно — портал Modal в document.body.
//
// Мутации, на которых краснеют кейсы:
// — summary не считается или форма множества неверна → падает кейс сводки;
// — listTemplates зовётся без projectId → падает кейс пикера (область);
// — кнопка «Открыть в окне» не монтирует редактор → падает кейс окна;
// — onClose без перечитывания → падает счётчик запросов в кейсе окна;
// — снять setLoadError(null) при успешной загрузке → падает кейс ретрая
//   (вердикт 9847e6d0, кандидат 1);
// — сохранять устаревший selectedKey после исчезновения строки → падает
//   кейс отката выбора;
// — всегда сбрасывать выбор на первую строку (return first) → падает кейс
//   «строка есть — выбор пережил перезагрузку» (ревью f8fa8ffc, хвост).
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import type { Project } from '../../types';
import type { WorkflowTemplateEntry } from './types';

const meRef = vi.hoisted(() => ({ role: 'admin', userId: 'u1' }));
const edRef = vi.hoisted(() => ({ props: null as Record<string, unknown> | null }));

vi.mock('./api', () => ({
  workflowTemplatesApi: {
    listTemplates: vi.fn(), saveTemplate: vi.fn(), deleteTemplate: vi.fn(), resetBuiltIn: vi.fn(),
  },
}));
vi.mock('./WorkflowTemplatesEditor', () => ({
  WorkflowTemplatesEditor: (props: Record<string, unknown>) => {
    edRef.props = props;
    return createElement('div', { 'data-testid': 'editor-stub' });
  },
}));
vi.mock('../../lib/defaultPersona', () => ({
  useMe: () => ({ role: meRef.role, userId: meRef.userId, loaded: true }),
}));

const { installFakeDom, mount, reactProps, findNodeByAttr, textNodes, uninstallFakeDom } = await import(
  '../../components/chat/__tests__/fakeDom');
const { workflowTemplatesApi } = await import('./api');
const { WorkflowTemplatesProjectSection } = await import('./WorkflowTemplatesProjectSection');

type FNode = Parameters<typeof reactProps>[0];
type Root = { unmount: () => void };

const stages = (n: number) => Array.from({ length: n }, () => ({ role: 'step', presence: 'on' as const }));

// Как в WorkflowTemplatesEditor.list.test: глобальный встроенный + проектная копия
const globalFull: WorkflowTemplateEntry = {
  scope: 'global', projectId: null,
  template: { id: 'g1', name: 'Полный цикл', version: 4, builtInKey: 'full-cycle', stages: stages(8) },
  stageCount: 8, usageCount: 14,
};
const projectOwn: WorkflowTemplateEntry = {
  scope: 'project', projectId: 'p1',
  template: { id: 'p1t', name: 'Бэк без дизайна', version: 5, basedOn: { templateId: 'g1', version: 3 }, stages: stages(7) },
  stageCount: 7, basedOn: { templateId: 'g1', name: 'Полный цикл', version: 3 },
};
const many: WorkflowTemplateEntry[] = Array.from({ length: 5 }, (_, i) => ({
  scope: 'project' as const, projectId: 'p1',
  template: { id: `t${i}`, name: `Шаблон ${i}`, version: 1, stages: stages(1) },
  stageCount: 1,
}));

const project = { id: 'p1', name: 'AI Home', ownerId: 'u1', mcpServersOn: ['fs'] } as unknown as Project;

let roots: Root[] = [];

const mountSection = () => {
  installFakeDom();
  const m = mount(createElement(WorkflowTemplatesProjectSection, { project }));
  roots.push(m.root);
  return m.container as FNode;
};

// Тело документа: порталы Modal живут здесь
const bodyRoot = (): FNode =>
  (globalThis as unknown as { document: { body: FNode } }).document.body;

const allText = (n: FNode) => textNodes(n).join('');

async function flush() {
  await act(async () => { await new Promise(r => setTimeout(r, 0)); });
}

async function click(n: FNode) {
  await act(async () => { (reactProps(n)?.onClick as () => void)?.(); });
  await flush();
}

function collect(testid: string, from: FNode): FNode[] {
  const out: FNode[] = [];
  const walk = (x: FNode) => {
    if (x.nodeType === 1 && x.getAttribute('data-testid') === testid) out.push(x);
    for (const c of x.childNodes) walk(c);
  };
  walk(from);
  return out;
}

beforeEach(() => {
  meRef.role = 'admin';
  meRef.userId = 'u1';
  edRef.props = null;
  vi.mocked(workflowTemplatesApi.listTemplates).mockReset();
});
afterEach(() => {
  // Порталы окна (document.body) не должны копиться между тестами
  for (const r of roots) act(() => r.unmount());
  roots = [];
});
afterAll(() => { uninstallFakeDom(); });

describe('секция «Процессы» карточки проекта: выбор в карточке, правка в окне', () => {
  it('пикер: listTemplates(projectId), строки областей с метой B08; выбор строки — data-selected', async () => {
    vi.mocked(workflowTemplatesApi.listTemplates).mockResolvedValue([globalFull, projectOwn]);
    const container = mountSection();
    await flush();
    // Область проектная: запрос с projectId
    expect(workflowTemplatesApi.listTemplates).toHaveBeenCalledWith('p1');
    const text = allText(container);
    expect(text).toContain('Полный цикл');
    expect(text).toContain('Бэк без дизайна');
    expect(text).toContain('8 этапов · v4 · 14 фич');
    expect(text).toContain('7 этапов · v5 · от «Полный цикл» v3');
    // Порядок секций — как у редактора: глобальные выше проектных
    expect(text.indexOf('Глобальные')).toBeLessThan(text.indexOf('Проект «AI Home»'));
    // Выбор: первая строка выбрана по умолчанию, клик переносит метку
    const rows = collect('project-template-row', container);
    expect(rows).toHaveLength(2);
    expect(rows[0].getAttribute('data-scope')).toBe('global');
    expect(rows[1].getAttribute('data-scope')).toBe('project');
    expect(rows[0].getAttribute('data-selected')).toBe('true');
    await click(rows[1]);
    expect(rows[0].getAttribute('data-selected')).toBe(null);
    expect(rows[1].getAttribute('data-selected')).toBe('true');
  });

  // Кейс ретрая — код дословно из вердикта 9847e6d0 (кандидат 1, major):
  // успешный ретрай обязан снимать ошибку загрузки.
  it('ретрай после ошибки показывает список', async () => {
    vi.mocked(workflowTemplatesApi.listTemplates)
      .mockRejectedValueOnce(new Error('сбой сети'))
      .mockResolvedValueOnce([globalFull, projectOwn]);
    const container = mountSection();
    await flush();
    expect(allText(container)).toContain('сбой сети');
    const retry = findNodeByAttr(container, 'data-testid', 'retry-templates');
    expect(retry, 'нет кнопки «Повторить»').toBeTruthy();
    await click(retry!);
    expect(allText(container)).toContain('Полный цикл');
    expect(allText(container)).not.toContain('сбой сети');
  });

  // Вердикт 9847e6d0 (кандидат 3, minor): после удаления шаблона строка
  // выбора исчезает — selectedKey откатывается на первую строку списка.
  it('после перезагрузки без строки выбор откатывается на первую', async () => {
    vi.mocked(workflowTemplatesApi.listTemplates).mockResolvedValue([globalFull, projectOwn]);
    const container = mountSection();
    await flush();
    const rows = collect('project-template-row', container);
    expect(rows).toHaveLength(2);
    await click(rows[1]);
    expect(rows[1].getAttribute('data-selected')).toBe('true');

    // Закрытие окна перечитывает список; проектной строки больше нет
    vi.mocked(workflowTemplatesApi.listTemplates).mockResolvedValue([globalFull]);
    const open = findNodeByAttr(container, 'data-testid', 'open-templates-window');
    expect(open, 'нет кнопки «Открыть в окне»').toBeTruthy();
    await click(open!);
    const close = findNodeByAttr(bodyRoot(), 'aria-label', 'Закрыть');
    expect(close, 'нет крестика окна').toBeTruthy();
    await click(close!);
    const fresh = collect('project-template-row', container);
    expect(fresh).toHaveLength(1);
    expect(fresh[0].getAttribute('data-scope')).toBe('global');
    expect(fresh[0].getAttribute('data-selected')).toBe('true');
    expect(allText(container)).toContain('Своих процессов в проекте пока нет');
  });

  // Ревью f8fa8ffc (minor, хвост): противоположный кейсу отката — строка НЕ
  // исчезла, и выбор обязан пережить перечитывание. Мутация `return first`
  // (всегда сбрасывать) краснит именно этот кейс.
  it('строка всё ещё в списке: выбор пережил перезагрузку', async () => {
    vi.mocked(workflowTemplatesApi.listTemplates).mockResolvedValue([globalFull, projectOwn]);
    const container = mountSection();
    await flush();
    const rows = collect('project-template-row', container);
    expect(rows).toHaveLength(2);
    await click(rows[1]);
    expect(rows[1].getAttribute('data-selected')).toBe('true');

    // Закрытие окна тихо перечитывает список (load(true)); строка никуда
    // не делась — подсветка остаётся на второй
    const open = findNodeByAttr(container, 'data-testid', 'open-templates-window');
    expect(open, 'нет кнопки «Открыть в окне»').toBeTruthy();
    await click(open!);
    const close = findNodeByAttr(bodyRoot(), 'aria-label', 'Закрыть');
    expect(close, 'нет крестика окна').toBeTruthy();
    await click(close!);
    const fresh = collect('project-template-row', container);
    expect(fresh).toHaveLength(2);
    expect(fresh[1].getAttribute('data-selected'), 'выбор пережил перезагрузку').toBe('true');
    expect(fresh[0].getAttribute('data-selected'), 'первая строка не подсвечена').toBe(null);
  });

  it('сводка аккордеона: «N шаблон/шаблона/шаблонов» по числу шаблонов области', async () => {
    vi.mocked(workflowTemplatesApi.listTemplates).mockResolvedValue([globalFull]);
    const c1 = mountSection();
    await flush();
    expect(allText(c1)).toContain('1 шаблон');

    vi.mocked(workflowTemplatesApi.listTemplates).mockResolvedValue([globalFull, projectOwn]);
    const c2 = mountSection();
    await flush();
    expect(allText(c2)).toContain('2 шаблона');

    vi.mocked(workflowTemplatesApi.listTemplates).mockResolvedValue(many);
    const c3 = mountSection();
    await flush();
    expect(allText(c3)).toContain('5 шаблонов');
  });

  it('«Открыть в окне»: до клика редактора нет, после — пропсы проекта; закрытие перечитывает список', async () => {
    vi.mocked(workflowTemplatesApi.listTemplates).mockResolvedValue([globalFull, projectOwn]);
    const container = mountSection();
    await flush();
    expect(collect('editor-stub', bodyRoot())).toHaveLength(0);

    const btn = findNodeByAttr(container, 'data-testid', 'open-templates-window');
    expect(btn, 'нет кнопки «Открыть в окне»').toBeTruthy();
    await click(btn!);
    expect(collect('editor-stub', bodyRoot())).toHaveLength(1);
    // Монтажные пропы — как у студии персон: projectId, canWrite владельца, mcpChoices проекта
    expect(edRef.props).toMatchObject({
      projectId: 'p1', projectName: 'AI Home', canWrite: true, isAdmin: true, mcpChoices: ['fs'],
    });

    // Закрытие окна (крестик в портале) гасит редактор и перечитывает список
    const close = findNodeByAttr(bodyRoot(), 'aria-label', 'Закрыть');
    expect(close, 'нет крестика окна').toBeTruthy();
    await click(close!);
    expect(collect('editor-stub', bodyRoot())).toHaveLength(0);
    expect(vi.mocked(workflowTemplatesApi.listTemplates).mock.calls.length).toBe(2);
  });

  it('не-владелец проекта: в окно уходит canWrite=false (править область нельзя)', async () => {
    meRef.userId = 'u2';
    vi.mocked(workflowTemplatesApi.listTemplates).mockResolvedValue([globalFull]);
    const container = mountSection();
    await flush();
    const btn = findNodeByAttr(container, 'data-testid', 'open-templates-window');
    expect(btn, 'нет кнопки «Открыть в окне»').toBeTruthy();
    await click(btn!);
    expect(edRef.props).toMatchObject({ canWrite: false, isAdmin: true });
  });
});
