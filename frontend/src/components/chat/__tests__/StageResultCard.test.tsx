// Карточка результата этапа (S-DL/S-AP): состояния pending/approved/returned/superseded
// и «только показ» (state='' — 0 кнопок, Show ≠ Approval); права (403 feature_owner_only →
// кнопки disabled + «решает владелец»); конкурентность (deferred-ответ v1 разрешается
// после stage_result v2 → карточка показывает v2; мутация «убрать сравнение version»
// красит этот тест); 409 stale_version → вызван GET /api/tasks/{id} и карточка
// перерисовывается по состоянию задачи; 200 outcome=unchanged — состояние не изменилось.
//
// Окружение node (без jsdom): fakeDom (mount) + mock api.tasks.stageDecision/get
// (единый шов lib/stageDecisionApi) + mock стора задач (useTasks → []).

import { act, createElement } from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { StageResultCard } from '../StageResultCard';
import { ChatProjectContext } from '../contexts';
import { mount, installFakeDom, uninstallFakeDom, findNodeByAttr, textNodes, reactProps } from './fakeDom';
import type { ChatItem } from '../../../types';

type StageItem = Extract<ChatItem, { kind: 'stage_result' }>;
type FNode = ReturnType<typeof findNodeByAttr> extends infer T ? (T extends null ? never : NonNullable<T>) : never;

// Управляемый ответ api.tasks.stageDecision / api.tasks.get: impl + журнал вызовов
const mockApi = vi.hoisted(() => ({
  stageImpl: null as null | ((taskId: string, body: { version: number; decision: string; comment?: string }) => Promise<unknown>),
  getImpl: null as null | ((taskId: string) => Promise<unknown>),
  stageCalls: [] as { taskId: string; body: { version: number; decision: string; comment?: string } }[],
  getCalls: [] as string[],
}));
vi.mock('../../../lib/api', () => ({
  api: {
    tasks: {
      stageDecision: (taskId: string, body: { version: number; decision: string; comment?: string }) => {
        mockApi.stageCalls.push({ taskId, body });
        return mockApi.stageImpl
          ? mockApi.stageImpl(taskId, body)
          : Promise.reject(new Error('stageDecision: нет мока'));
      },
      get: (taskId: string) => {
        mockApi.getCalls.push(taskId);
        return mockApi.getImpl ? mockApi.getImpl(taskId) : Promise.reject(new Error('get: нет мока'));
      },
    },
    // Индекс файлов проекта (MarkdownContent): контекст с id проекта запускает загрузку
    // дерева — мок обязан его отвечать, иначе TypeError в эффекте
    files: { tree: () => Promise.resolve([]) },
  },
}));
// Stor задач в тесте пуст: карточка живёт снимком ленты (сверка по стор — отдельный путь)
vi.mock('../../../lib/tasks', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/tasks')>();
  return { ...orig, useTasks: () => [] };
});

function item(over: Partial<StageItem> = {}): StageItem {
  return {
    kind: 'stage_result', id: 'stage-result:t1:v1', taskId: 't1', stageId: 'design',
    role: 'design', version: 1, state: 'pending',
    summary: 'Итог этапа.', mockupPaths: [], decidedBy: null, comment: null,
    ...over,
  };
}

function allText(container: FNode): string { return textNodes(container).join(' '); }
function buttonDisabled(container: FNode, testId: string): boolean | null {
  const n = findNodeByAttr(container, 'data-testid', testId);
  return n ? (reactProps(n)?.disabled as boolean | undefined) ?? null : null;
}
function click(testId: string, container: FNode): void {
  const n = findNodeByAttr(container, 'data-testid', testId);
  if (!n) throw new Error(`Кнопка ${testId} не найдена`);
  act(() => { reactProps(n)!.onClick?.({} as never); });
}

beforeEach(() => {
  installFakeDom();
  mockApi.stageImpl = null;
  mockApi.getImpl = null;
  mockApi.stageCalls.length = 0;
  mockApi.getCalls.length = 0;
});
afterEach(() => { uninstallFakeDom(); });

describe('StageResultCard — состояния', () => {
  it('pending: бейдж «ждёт согласования», кнопки активны; «Согласовать» шлёт POST с версией', () => {
    const { container } = mount(createElement(StageResultCard, { item: item() }));
    expect(allText(container)).toContain('ждёт согласования');
    expect(buttonDisabled(container, 'stage-result-approve')).toBe(false);
    expect(buttonDisabled(container, 'stage-result-rework')).toBe(false);
    click('stage-result-approve', container);
    expect(mockApi.stageCalls).toEqual([{ taskId: 't1', body: { version: 1, decision: 'approved' } }]);
  });

  it('approved: «согласовано» с автором, 0 кнопок', () => {
    const { container } = mount(createElement(StageResultCard, {
      item: item({ state: 'approved', decidedBy: 'Андрей' }),
    }));
    expect(allText(container)).toContain('согласовано');
    expect(allText(container)).toContain('Андрей');
    expect(findNodeByAttr(container, 'data-testid', 'stage-result-approve')).toBeNull();
    expect(findNodeByAttr(container, 'data-testid', 'stage-result-rework')).toBeNull();
  });

  it('returned: «возвращено» с комментарием, 0 кнопок', () => {
    const { container } = mount(createElement(StageResultCard, {
      item: item({ state: 'returned', decidedBy: 'Андрей', comment: 'Верните кнопку в подвал' }),
    }));
    expect(allText(container)).toContain('возвращено');
    expect(allText(container)).toContain('Верните кнопку в подвал');
    expect(findNodeByAttr(container, 'data-testid', 'stage-result-approve')).toBeNull();
    expect(findNodeByAttr(container, 'data-testid', 'stage-result-rework')).toBeNull();
  });

  it('superseded: «заменена», ссылка на новую версию, 0 кнопок', () => {
    const { container } = mount(createElement(StageResultCard, {
      item: item({ state: 'superseded', supersededBy: 2 }),
    }));
    expect(allText(container)).toContain('заменена');
    expect(allText(container)).toContain('v2');
    expect(findNodeByAttr(container, 'data-testid', 'stage-result-approve')).toBeNull();
    expect(findNodeByAttr(container, 'data-testid', 'stage-result-rework')).toBeNull();
  });

  it('state="": только показ — 0 кнопок (Show ≠ Approval)', () => {
    const { container } = mount(createElement(StageResultCard, { item: item({ state: '' }) }));
    expect(allText(container)).toContain('только показ');
    expect(allText(container)).toContain('Согласование выключено');
    expect(findNodeByAttr(container, 'data-testid', 'stage-result-approve')).toBeNull();
    expect(findNodeByAttr(container, 'data-testid', 'stage-result-rework')).toBeNull();
  });

  it('«На доработку» открывает форму; возврат шлёт comment и версию', async () => {
    mockApi.stageImpl = () => Promise.resolve({
      task: { id: 't1', resultVersion: 1, stageDecision: { version: 1, state: 'returned', by: 'u1', at: '2026-12-10T12:00:00Z', comment: 'ok' } },
      outcome: 'applied',
    });
    const { container } = mount(createElement(StageResultCard, { item: item() }));
    click('stage-result-rework', container);
    const ta = findNodeByAttr(container, 'data-testid', 'stage-result-comment');
    expect(ta).not.toBeNull();
    act(() => { reactProps(ta!)!.onChange?.({ target: { value: 'Верните кнопку' } } as never); });
    click('stage-result-submit-return', container);
    expect(mockApi.stageCalls).toEqual([
      { taskId: 't1', body: { version: 1, decision: 'returned', comment: 'Верните кнопку' } },
    ]);
  });
});

describe('StageResultCard — ответы двери', () => {
  it('409 stale_version → вызван GET /api/tasks/{id}, карточка перерисована по задаче (v2)', async () => {
    const err = Object.assign(new Error('Версия устарела'), {
      status: 409, body: { error: 'Версия результата устарела', code: 'stale_version' },
    });
    mockApi.stageImpl = () => Promise.reject(err);
    mockApi.getImpl = () => Promise.resolve({
      id: 't1', resultVersion: 2,
      stageDecision: { version: 2, state: 'pending', by: '', at: '2026-12-10T12:00:00Z' },
    });
    const { container } = mount(createElement(StageResultCard, { item: item() }));
    click('stage-result-approve', container);
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    // GET задачи вызван и карточка показывает версию задачи (v2 вытеснила v1)
    expect(mockApi.getCalls).toEqual(['t1']);
    expect(allText(container)).toContain('v2');
    expect(allText(container)).toContain('заменена');
  });

  it('200 outcome=unchanged — состояние не изменилось: карточка в состоянии задачи, без ошибки', async () => {
    mockApi.stageImpl = () => Promise.resolve({
      task: { id: 't1', resultVersion: 1, stageDecision: { version: 1, state: 'approved', by: 'u1', at: '2026-12-10T12:00:00Z' } },
      outcome: 'unchanged',
    });
    const { container } = mount(createElement(StageResultCard, { item: item() }));
    click('stage-result-approve', container);
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    expect(allText(container)).toContain('согласовано');
    expect(findNodeByAttr(container, 'data-testid', 'stage-result-error')).toBeNull();
  });

  it('403 feature_owner_only → кнопки disabled и текст «решает владелец»', async () => {
    const err = Object.assign(new Error('Отказ'), {
      status: 403, body: { error: 'Фичевые поля — только владелец проекта', code: 'feature_owner_only' },
    });
    mockApi.stageImpl = () => Promise.reject(err);
    const { container } = mount(createElement(StageResultCard, { item: item() }));
    click('stage-result-approve', container);
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    expect(buttonDisabled(container, 'stage-result-approve')).toBe(true);
    expect(buttonDisabled(container, 'stage-result-rework')).toBe(true);
    expect(allText(container).toLowerCase()).toContain('решает владелец');
  });

  it('400 — текст ошибки виден, состояние прежнее', async () => {
    const err = Object.assign(new Error('Плохой запрос'), { status: 400, body: { error: 'Нужно decision' } });
    mockApi.stageImpl = () => Promise.reject(err);
    const { container } = mount(createElement(StageResultCard, { item: item() }));
    click('stage-result-approve', container);
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    expect(allText(container)).toContain('Нужно decision');
    expect(allText(container)).toContain('ждёт согласования');
  });
});

// === Право решения до первого клика (F-B, M1): участник общего проекта не
// отправляет POST вовсе — кнопки disabled с подписью «решает владелец» ещё до клика.
// Право — по myRole из ChatProjectContext (образец ownerSettingsDeniedReason):
// myRole авторитетна только когда есть; чат вне проекта — как раньше.
describe('StageResultCard — право решения до первого клика', () => {
  function mountWithRole(myRole?: 'owner' | 'editor' | 'reader') {
    const ctx = myRole != null ? { id: 'p1', rootPath: '/tmp/p1', myRole } : null;
    return mount(createElement(ChatProjectContext.Provider, { value: ctx },
      createElement(StageResultCard, { item: item() })));
  }

  it('Участник-редактор: кнопки disabled при первом рендере, подсказка «решает владелец», POST не уходил', () => {
    const { container } = mountWithRole('editor');
    expect(buttonDisabled(container, 'stage-result-approve')).toBe(true);
    expect(buttonDisabled(container, 'stage-result-rework')).toBe(true);
    expect(allText(container).toLowerCase()).toContain('решает владелец');
    // Клик не отправляет POST: право отсечено до запроса, серверный 403 не понадобился
    click('stage-result-approve', container);
    expect(mockApi.stageCalls).toEqual([]);
  });

  it('Читатель: то же — disabled, подсказка, без POST', () => {
    const { container } = mountWithRole('reader');
    expect(buttonDisabled(container, 'stage-result-approve')).toBe(true);
    expect(buttonDisabled(container, 'stage-result-rework')).toBe(true);
    expect(allText(container).toLowerCase()).toContain('решает владелец');
    expect(mockApi.stageCalls).toEqual([]);
  });

  it('Владелец общего проекта (myRole=owner): кнопки активны, подсказки нет', () => {
    const { container } = mountWithRole('owner');
    expect(buttonDisabled(container, 'stage-result-approve')).toBe(false);
    expect(buttonDisabled(container, 'stage-result-rework')).toBe(false);
    expect(findNodeByAttr(container, 'data-testid', 'stage-result-owner-only')).toBeNull();
  });

  it('Чат вне проекта (контекст null): как раньше — кнопки активны', () => {
    const { container } = mountWithRole(undefined);
    expect(buttonDisabled(container, 'stage-result-approve')).toBe(false);
    expect(findNodeByAttr(container, 'data-testid', 'stage-result-owner-only')).toBeNull();
  });
});

describe('StageResultCard — конкурентность', () => {
  it('deferred-ответ v1 разрешается после stage_result v2 → карточка показывает v2', async () => {
    // POST v1 отложен: ответ придёт позже, когда в ленте уже есть v2
    let resolvePost!: (v: unknown) => void;
    mockApi.stageImpl = () => new Promise(res => { resolvePost = res; });
    const { root, container } = mount(createElement(StageResultCard, { item: item() }));
    click('stage-result-approve', container);
    // Лента доставила stage_result v2: тот же экземпляр карточки получил новый элемент
    act(() => {
      root.render(createElement(StageResultCard, {
        item: item({ id: 'stage-result:t1:v2', version: 2, state: 'pending' }),
      }));
    });
    // Отложенный ответ v1 разрешается: задача на момент решения была v1 (approved)
    await act(async () => {
      resolvePost({
        task: { id: 't1', resultVersion: 1, stageDecision: { version: 1, state: 'approved', by: 'u1', at: '2026-12-10T12:00:00Z' } },
        outcome: 'applied',
      });
    });
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    // Карточка показывает v2: запоздалый ответ v1 не откатил версию и не наложил решение
    // (JSX «v{version}» рвёт подпись на два текстовых узла — склеиваем)
    expect(textNodes(findNodeByAttr(container, 'data-testid', 'stage-result-version')!).join('')).toBe('v2');
    expect(allText(container)).not.toContain('согласовано');
    expect(allText(container)).toContain('ждёт согласования');
  });
});