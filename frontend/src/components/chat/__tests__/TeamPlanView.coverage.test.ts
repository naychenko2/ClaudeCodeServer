// 3F (разрез «требования фичи и сходимость» §2.3, шаг 3A), интерактивная часть:
// плашка «Нет шага для требований: …» на карточке плана НЕ меняет поведение
// «Запустить» — один клик даёт ровно один run, без диалога подтверждения, кнопка
// остаётся доступной (критерий c1: мутация «блокировать кнопку при непокрытых R»
// в копии делает этот тест красным). Смена версии плана: старые id не переживают
// новую версию — плашка перерисовывается от текущих данных, кэша нет.
// Окружение — fakeDom (приём FeaturePage.test.ts): клик через reactProps(...).onClick.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { ChatItem, TeamPlan } from '../../../types';

// MarkdownContent тянет react-markdown/mermaid/подсветку — карточке нужен только
// плоский текст (приём TeamEscalationView.unknownKind.test.tsx)
vi.mock('../MarkdownContent', () => ({
  MarkdownContent: (props: { text: string }) => createElement('div', null, props.text),
  FileLink: (props: { children?: unknown }) => createElement('span', null, props.children as never),
}));
// Персоны и проекты к делу не относятся: стор пуст, список проектов пуст
vi.mock('../../../lib/personas', () => ({
  getPersonaById: () => undefined,
  ensurePersonasLoaded: async () => {},
  usePersonas: () => [],
  usePersonasVersion: () => 0,
}));
vi.mock('../../../components/personas/PersonaAvatar', () => ({ PersonaAvatar: () => null }));
// useSphereOf → useAllProjects → api.projects.list; на signalr подписан imageBackfill
vi.mock('../../../lib/api', () => ({
  api: { projects: { list: async () => [] } },
}));
vi.mock('../../../lib/signalr', () => {
  const sub = () => () => {};
  const act2 = () => Promise.resolve();
  return {
    __esModule: true,
    onMessage: sub, onReconnected: sub, onFilesChanged: sub, onPreviewMessage: sub,
    onLocalModelMessage: sub, onGitStatusChanged: sub, onAgentHubMessage: sub,
    joinProject: act2, leaveProject: act2, joinSession: act2, leaveSession: act2,
    joinUser: act2, leaveUser: act2, sendMessage: act2, respondPermission: act2,
  };
});

import { installFakeDom, uninstallFakeDom, mount, findNodeByAttr, reactProps, textNodes } from './fakeDom';

// react/react-dom — после регистрации моков: фабрики моков срабатывают лениво (при
// импорте компонента), к этому моменту createElement уже инициализирован
const { act, createElement } = await import('react');
const { TeamPlanView } = await import('../TeamPlanView');
const { TeamPlanContext } = await import('../contexts');

type PlanItem = Extract<ChatItem, { kind: 'team_plan' }>;

// Узел fakeDom для обхода: тип как в FeaturePage.test.ts
type AnyNode = { nodeType: number; nodeName: string; childNodes: AnyNode[] };
type AttnNode = AnyNode & { getAttribute(a: string): string | null };

function planWithIds(ids: string[] | null, version = 1): TeamPlan {
  return {
    id: 'plan1', request: 'экспорт трат', summary: 'Экспорт трат в XLSX',
    createdAt: '2026-12-13T10:00:00Z', waveCount: 1, executorCount: 1,
    subtasks: [{
      id: 'st1', title: 'Эндпоинт экспорта', goal: '', executorPersonaId: 'p1',
      executorRationale: 'Бэкенд — его зона', files: [], wave: 1, doneCriteria: '',
    }],
    version, assumptions: [], changes: [],
    uncoveredRequirementIds: ids,
  };
}

function cardWithIds(ids: string[] | null, version = 1): PlanItem {
  return { kind: 'team_plan', planId: 'plan1', plan: planWithIds(ids, version), resolved: false, approved: null };
}

// Журнал решений человека: критерий c1 — «один клик вызывает run ОДИН раз»
const respondCalls: Array<[string, string]> = [];
function planCtx(): import('../contexts').TeamPlanChatContext {
  return {
    autoWaves: false, waveNumber: 0, planCardId: 'plan1', executorPersonaIds: [],
    onRespond: (planId, decision) => { respondCalls.push([planId, decision]); },
  };
}

function cardElement(item: PlanItem, withCtx = true) {
  return withCtx
    ? createElement(TeamPlanContext.Provider, { value: planCtx() },
        createElement(TeamPlanView, { item, online: true }))
    : createElement(TeamPlanView, { item, online: true });
}

// Кнопка по видимому тексту: обход дерева (findNodeByAttr ищет только по атрибутам)
function findButtonByText(c: AnyNode, text: string): AttnNode | null {
  let hit: AttnNode | null = null;
  const walk = (x: AnyNode) => {
    if (hit) return;
    if (x.nodeType === 1 && x.nodeName === 'BUTTON' && textNodes(x as never).join('').includes(text)) {
      hit = x as unknown as AttnNode; return;
    }
    for (const ch of x.childNodes) walk(ch);
  };
  walk(c as unknown as AnyNode);
  return hit;
}

// Диалоги/шторки подтверждения (role=dialog, aria-modal): плашка их не добавляет
function countDialogs(c: AnyNode): number {
  let n = 0;
  const walk = (x: AnyNode) => {
    const g = (x as unknown as { getAttribute?: (a: string) => string | null }).getAttribute;
    if (x.nodeType === 1 && g) {
      if (g.call(x, 'role') === 'dialog' || g.call(x, 'aria-modal') === 'true') n += 1;
    }
    for (const ch of x.childNodes) walk(ch);
  };
  walk(c as unknown as AnyNode);
  return n;
}

// Позиция узла в обходе дерева (порядок DOM): плашка обязана стоять ПЕРЕД кнопкой
function orderIndex(c: AnyNode, node: AnyNode): number {
  let i = -1;
  let k = 0;
  const walk = (x: AnyNode) => {
    if (x === node && i < 0) i = k;
    k += 1;
    for (const ch of x.childNodes) walk(ch);
  };
  walk(c as unknown as AnyNode);
  return i;
}

const mounted: Array<{ unmount: () => void }> = [];
let container: AnyNode | null = null;

beforeEach(() => {
  installFakeDom();
  respondCalls.length = 0;
});
afterEach(async () => {
  while (mounted.length) {
    const r = mounted.pop()!;
    await act(async () => { r.unmount(); });
  }
  uninstallFakeDom();
  container = null;
});

function mountCard(item: PlanItem, withCtx = true) {
  const { container: c, root } = mount(cardElement(item, withCtx));
  mounted.push(root);
  container = c as unknown as AnyNode;
  return c as unknown as AnyNode;
}

const noticeText = (): string | null => {
  const n = noticeNode();
  return n ? textNodes(n).join('') : null;
};
const noticeNode = () => findNodeByAttr(container as never, 'data-testid', 'feature-coverage-notice');

describe('TeamPlanView 3F: предупреждение не гейтит запуск', () => {
  it('один клик по «Запустить» — ровно один run, без диалога; кнопка не заблокирована', async () => {
    const c = mountCard(cardWithIds(['R2', 'R3']));
    // Плашка: точный текст и позиция перед кнопкой
    expect(noticeText(), 'плашка непокрытых требований отрендерилась')
      .toBe('Нет шага для требований: R2, R3');
    const btn = findButtonByText(c, 'Запустить');
    expect(btn, 'кнопка «Запустить» на месте').not.toBeNull();
    expect(orderIndex(c, noticeNode()!), 'плашка стоит перед «Запустить»')
      .toBeLessThan(orderIndex(c, btn!));
    // Доступность кнопки не меняется: предупреждение — не блокировка
    expect(btn!.getAttribute('disabled'), 'кнопка активна при непокрытых R').toBeNull();
    const dialogsBefore = countDialogs(c);
    await act(async () => { (reactProps(btn as never)!.onClick as () => void)(); });
    expect(respondCalls, 'ровно один run по одному клику').toEqual([['plan1', 'run']]);
    expect(countDialogs(c), 'дополнительный диалог не вводится').toBe(dialogsBefore);
  });

  it('read-only (без контекста режима) — плашка на месте, кнопка «Запустить» заблокирована', async () => {
    // Ветка без TeamPlanContext: canAct=false. Предупреждение о покрытии — отдельная
    // история и в read-only видна; само поведение кнопки здесь НЕ меняется (disabled
    // был и без 3F) — проверяем, что плашка его не подменяет
    const c = mountCard(cardWithIds(['R2', 'R3']), false);
    expect(noticeText(), 'плашка в read-only на месте').toBe('Нет шага для требований: R2, R3');
    expect(findButtonByText(c, 'Запустить')!.getAttribute('disabled'),
      'read-only: кнопка по-прежнему заблокирована').not.toBeNull();
  });

  it('смена версии плана: старые id не переживают новую версию; [] — плашки нет', async () => {
    const { container: c, root } = mount(cardElement(cardWithIds(['R2', 'R3'], 1)));
    mounted.push(root);
    container = c as unknown as AnyNode;
    expect(noticeText(), 'v1: R2, R3').toBe('Нет шага для требований: R2, R3');
    // v2 — другой снимок покрытия (перепланирование: сервер пересчитал, id другие)
    await act(async () => { root.render(cardElement(cardWithIds(['R5'], 2))); });
    expect(noticeText(), 'v2: только новые id, старые исчезли')
      .toBe('Нет шага для требования: R5');
    // v3 — полное покрытие: плашки нет вовсе (состояние от текущих данных, не от закешированной строки)
    await act(async () => { root.render(cardElement(cardWithIds([], 3))); });
    expect(findNodeByAttr(c as never, 'data-testid', 'feature-coverage-notice'),
      'полное покрытие — плашки нет').toBeNull();
  });
});
