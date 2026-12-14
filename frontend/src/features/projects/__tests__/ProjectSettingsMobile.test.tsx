// P8д · Экран настроек проекта. Два инварианта из вердикта R-П8:
//   • «Сохранить» не затирает промпт, применённый вложенным экраном (c1/c2): промпт живёт
//     во вложенном экране («Применить»), а «Сохранить» пишет только имя и цвет значка;
//   • выбранный цвет значка сохраняется (c3, M2): «Сохранить» пишет color, перезагрузка
//     проекта показывает тот же цвет (свотч выбран).
// Окружение — fake-DOM mount (приём ProjectModelsMobile.test.tsx): шторка значка и её меню —
// порталы/инлайн-карточки на document.body.
import { useState } from 'react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  installFakeDom, mount, reactProps, textNodes, uninstallFakeDom,
} from '../../../components/chat/__tests__/fakeDom';
import { ProjectSettingsScreen } from '../ProjectSettingsScreen';
import type { Project } from '../../../types';

const groupsMock = vi.hoisted(() => vi.fn());
const updateMock = vi.hoisted(() => vi.fn());
const syncListMock = vi.hoisted(() => vi.fn());
vi.mock('../../../lib/api', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/api')>();
  return {
    ...orig,
    api: {
      ...orig.api,
      projectGroups: { ...orig.api.projectGroups, list: groupsMock },
      projects: { ...orig.api.projects, update: updateMock },
      sync: { ...orig.api.sync, list: syncListMock },
    },
  };
});

// «Процессы» (задача 98ae1ccf): строка экрана открывает полноэкранную модалку
// с редактором шаблонов. Редактор застаблен стабом (его монтаж проверяют
// тесты редактора); useMe переопределён на владельца проекта — canWrite true.
const edRef = vi.hoisted(() => ({ props: null as Record<string, unknown> | null }));
vi.mock('../../../lib/defaultPersona', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/defaultPersona')>();
  return { ...orig, useMe: () => ({ ...orig.useMe(), userId: 'owner-1', role: 'admin' }) };
});
vi.mock('../../workflowTemplates/WorkflowTemplatesEditor', () => ({
  WorkflowTemplatesEditor: (props: Record<string, unknown>) => {
    edRef.props = props;
    return <div data-testid="editor-stub" />;
  },
}));

type Node = Parameters<typeof reactProps>[0];

// «Сервер»: update мержит DTO в текущий проект и возвращает его — как частичный PUT.
// color кладётся в icon.color (как ProjectManager.Update: '' — сброс, иначе — ключ палитры).
let serverProject: Project;
function applyUpdate(data: Record<string, unknown>): Project {
  serverProject = { ...serverProject, ...data } as Project;
  if ('color' in data) {
    const c = data.color as string;
    serverProject = {
      ...serverProject,
      icon: { ...(serverProject.icon ?? { kind: 'initials' }), color: c === '' ? undefined : c },
    } as Project;
  }
  return serverProject;
}
updateMock.mockImplementation(async (_id: string, data: Record<string, unknown>) => applyUpdate(data));

// Воркспейс-обвязка: обновлённый проект возвращается пропом (как projectForEdit в WorkspacePage)
function Harness({ initial }: { initial: Project }) {
  const [project, setProject] = useState(initial);
  return (
    <ProjectSettingsScreen
      project={project}
      onClose={() => {}}
      onProjectUpdated={setProject}
      onDeleted={() => {}}
    />
  );
}

const doc = () => (globalThis as unknown as { document: Node }).document;
const body = () => doc().body;

function allByTag(root: Node, tag: string): Node[] {
  const out: Node[] = [];
  const walk = (x: Node) => {
    if (x.nodeType === 1 && x.nodeName === tag) out.push(x);
    for (const c of x.childNodes) walk(c);
  };
  walk(root);
  return out;
}

function findByText(root: Node, tag: string, text: string): Node {
  const hit = allByTag(root, tag).find(n => textNodes(n).join('').includes(text));
  if (!hit) throw new Error(`нет ${tag} с текстом «${text}»`);
  return hit;
}

function findByAttr(root: Node, attr: string, value: string): Node {
  let hit: Node | null = null;
  const walk = (x: Node) => {
    if (hit) return;
    if (x.nodeType === 1 && x.getAttribute(attr) === value) { hit = x; return; }
    for (const c of x.childNodes) walk(c);
  };
  walk(root);
  if (!hit) throw new Error(`нет узла ${attr}="${value}"`);
  return hit;
}

// Клик по асинхронному обработчику: вся цепочка (await api → setState) — внутри act
async function clickAsync(n: Node) {
  await act(async () => {
    (reactProps(n) as { onClick: () => void }).onClick();
  });
}

async function flush() {
  await act(async () => { await Promise.resolve(); });
}

// Открыть шторку «Значок» → меню иконки → вернуть тело шторки (портал на body)
async function openIconMenu(container: Node): Promise<Node> {
  await clickAsync(findByText(container, 'BUTTON', 'Значок'));
  await flush();
  await clickAsync(findByAttr(body(), 'aria-label', 'Изменить иконку'));
  await flush();
  return body();
}

beforeEach(() => {
  installFakeDom();
  groupsMock.mockReset();
  updateMock.mockReset();
  syncListMock.mockReset();
  groupsMock.mockResolvedValue([]);
  syncListMock.mockResolvedValue([]);
  updateMock.mockImplementation(async (_id: string, data: Record<string, unknown>) => applyUpdate(data));
  globalThis.requestAnimationFrame = (() => 0) as unknown as (cb: FrameRequestCallback) => number;
  globalThis.cancelAnimationFrame = (() => {}) as unknown as (id: number) => void;
});
afterEach(() => { uninstallFakeDom(); vi.restoreAllMocks(); });

describe('P8д · Настройки проекта', () => {
  it('c1/c2: применить промпт вложенным экраном → сменить имя → «Сохранить» НЕ шлёт промпт; строка показывает новый', async () => {
    serverProject = {
      id: 'p1', name: 'Старое имя', rootPath: '/srv/p1',
      createdAt: '', updatedAt: '', systemPrompt: 'P0',
    };
    const { container } = mount(<Harness initial={serverProject} />);
    await flush(); // группы загрузились — главный экран отрисован

    // Строка свойств показывает исходный промпт
    expect(textNodes(container).join('')).toContain('P0');

    // Открыть вложенный экран «Системный промпт» строкой «Промпт»
    await clickAsync(findByText(container, 'BUTTON', 'Промпт'));
    await flush();

    // Вписать новый промпт в TextArea и применить
    const ta = allByTag(container, 'TEXTAREA')[0];
    expect(ta, 'нет поля промпта во вложенном экране').toBeTruthy();
    await act(async () => {
      (reactProps(ta) as { onChange: (e: { target: { value: string } }) => void })
        .onChange({ target: { value: 'P1' } });
    });
    await clickAsync(findByText(container, 'BUTTON', 'Применить'));
    await flush();

    // Вложенный экран записал новый промпт частичным PUT
    expect(updateMock).toHaveBeenCalledWith('p1', { systemPrompt: 'P1' });

    // Вернулись на главный: строка свойств показывает НОВЫЙ промпт
    await flush(); // повторная загрузка групп после remont SettingsMain
    expect(textNodes(container).join('')).toContain('P1');

    // Сменить имя и нажать «Сохранить»
    const nameInput = findByAttr(container, 'aria-label', 'Название проекта');
    await act(async () => {
      (reactProps(nameInput) as { onChange: (e: { target: { value: string } }) => void })
        .onChange({ target: { value: 'Новое имя' } });
    });
    await clickAsync(findByText(container, 'BUTTON', 'Сохранить'));
    await flush();

    // Последний PUT — имя (+ цвет), но НЕ промпт: «Сохранить» не затирает правку вложенного
    // экрана. Мутация «вернуть замороженный systemPrompt в save()» красит этот тест.
    const last = updateMock.mock.calls.at(-1);
    expect(last?.[0]).toBe('p1');
    expect(last?.[1]).toMatchObject({ name: 'Новое имя' });
    expect(last?.[1]).not.toHaveProperty('systemPrompt');
    // На сервере промпт остался НОВЫМ (правку не стёрли)
    expect(serverProject.systemPrompt).toBe('P1');
  });

  it('c3: выбрать цвет значка → «Сохранить» шлёт color; перезагрузка показывает тот же цвет', async () => {
    serverProject = { id: 'p1', name: 'Имя', rootPath: '/srv/p1', createdAt: '', updatedAt: '' };
    const { root, container } = mount(<Harness initial={serverProject} />);
    await flush();

    // Шторка «Значок» → меню → свотч «blue»
    const b = await openIconMenu(container);
    await clickAsync(findByAttr(b, 'title', 'blue'));
    await flush();

    // «Сохранить» → PUT содержит выбранный цвет. Мутация «не писать color» красит.
    await clickAsync(findByText(container, 'BUTTON', 'Сохранить'));
    await flush();
    const last = updateMock.mock.calls.at(-1);
    expect(last?.[1]).toMatchObject({ color: 'blue' });

    // Сервер сохранил цвет в icon.color — перезагрузка вернёт его
    expect((serverProject.icon as { color?: string } | undefined)?.color).toBe('blue');

    // Перезагрузка: новый mount с серверным проектом → свотч «blue» выбран (рамка не прозрачна)
    act(() => { root.unmount(); });
    const reloaded = mount(
      <ProjectSettingsScreen project={serverProject} onClose={() => {}} onProjectUpdated={() => {}} onDeleted={() => {}} />,
    );
    await flush();
    const b2 = await openIconMenu(reloaded.container);
    const swatch = findByAttr(b2, 'title', 'blue');
    const border = (swatch as unknown as { style: { border?: string } }).style.border;
    expect(border, 'перезагрузка не показывает выбранный цвет').not.toBe('2px solid transparent');
  });
});

// ——— «Процессы» (задача 98ae1ccf): на телефоне секции процессов не было вовсе —
// строка экрана SettingsMain открывает полноэкранную модалку с редактором.
// Мутация, на которой краснеет кейс: строку убрать / пропсы окна собрать не из
// проекта (projectId, canWrite владельца, mcpServersOn).
describe('P8д · строка «Процессы»', () => {
  it('строка «Процессы» → полноэкранная модалка с редактором и пропсами проекта', async () => {
    serverProject = {
      id: 'p1', name: 'AI Home', rootPath: '/srv/p1', createdAt: '', updatedAt: '',
      ownerId: 'owner-1', mcpServersOn: ['fs'],
    };
    const { container } = mount(<Harness initial={serverProject} />);
    await flush();

    // Стаб редактора ищется от body: порталы Modal живут там
    const stubs = (): Node[] => {
      const out: Node[] = [];
      const walk = (x: Node) => {
        if (x.nodeType === 1 && x.getAttribute('data-testid') === 'editor-stub') out.push(x);
        for (const c of x.childNodes) walk(c);
      };
      walk(body());
      return out;
    };
    expect(stubs(), 'редактор смонтирован до открытия строки').toHaveLength(0);

    await clickAsync(findByText(container, 'BUTTON', 'Процессы'));
    await flush();
    expect(stubs(), 'строка «Процессы» не открыла модалку').toHaveLength(1);
    expect(edRef.props).toMatchObject({
      projectId: 'p1', projectName: 'AI Home', canWrite: true, isAdmin: true, mcpChoices: ['fs'],
    });
  });
});