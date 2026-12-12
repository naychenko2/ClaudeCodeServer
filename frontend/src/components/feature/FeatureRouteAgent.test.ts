// Тесты блока «Смена агентом» (M6, макет route-change-mandate): карточка заявки и журнал
// рендерят причины агента ПРОСТЫМ ТЕКСТОМ (markdown-ссылка «[x](http://a)» → узел «x»,
// ноль <a> в дереве); «Вернуть» только у первой записи журнала; пустой журнал — пояснение;
// гонка: ответ GET для другой epicId (смена фичи в полёте) не применяется; блокировка
// действия новой фичи держится до её собственного ответа, даже если в это время
// завершается записная операция старой фичи.
//
// Окружение node: mount (fakeDom), REST — заглушка workflowTemplatesApi.
//
// Мутации (в отчёте): снять проверку epicId в then-ветке загрузчика → краснеет ровно
// «ответ после смены epicId не применяется» (поздний ответ A перетирает B);
// снять привязку поколения в finally runAction (безусловный сброс) → краснеет ровно
// «переключение эпика во время записи…» (finally A снимает блокировку B).

import { act, createElement } from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { FeatureRouteAgent } from './FeatureRouteAgent';
import { C } from '../../lib/design';
import { mount, installFakeDom, uninstallFakeDom, findNodeByAttr, reactProps, textNodes } from '../chat/__tests__/fakeDom';
import type { ConfirmedRoute } from './FeatureWorkflowConfirmModel';
import type {
  WorkflowChange, WorkflowChangeRequest, WorkflowRouteState, WorkflowTemplateEntry,
} from '../../features/workflowTemplates/types';

// Каталог и ручки подменены: тест выставляет ответы перед рендером (vi.mock хойстится).
const net = vi.hoisted(() => ({
  entries: [] as WorkflowTemplateEntry[],
  get: (() => Promise.resolve({})) as () => Promise<unknown>,
  issue: (() => Promise.resolve({})) as () => Promise<unknown>,
  revoke: (() => Promise.resolve({})) as () => Promise<unknown>,
  approve: (() => Promise.resolve({})) as () => Promise<unknown>,
  reject: (() => Promise.resolve({})) as () => Promise<unknown>,
  rollback: (() => Promise.resolve({})) as () => Promise<unknown>,
  getStateCalls: [] as string[],
}));
vi.mock('../../features/workflowTemplates/api', () => ({
  workflowTemplatesApi: {
    listTemplates: () => Promise.resolve(net.entries),
    getWorkflowState: (id: string) => { net.getStateCalls.push(id); return net.get(); },
    issueMandate: () => net.issue(),
    revokeMandate: () => net.revoke(),
    approveRequest: () => net.approve(),
    rejectRequest: () => net.reject(),
    rollbackRoute: () => net.rollback(),
  },
}));

// Каталог: «Параллельный цикл» с optional-этапом «Проверка плана» (id qa-plan).
const ENTRY: WorkflowTemplateEntry = {
  scope: 'global', projectId: null,
  template: {
    id: 'parallel', name: 'Параллельный цикл', version: 2,
    stages: [
      { role: 'plan', presence: 'on' },
      { id: 'qa-plan', role: 'qa', presence: 'optional', title: 'Проверка плана' },
      { role: 'merge', presence: 'on' },
    ],
  },
};

const CONFIRMED: ConfirmedRoute = {
  templateId: 'parallel', scope: 'global',
  stages: [{ id: 'plan', role: 'plan', after: [] }, { id: 'merge', role: 'merge', after: ['plan'] }],
  skipped: [], confirmedVersion: 2,
};

const stateWith = (over: Partial<WorkflowRouteState> = {}): WorkflowRouteState => ({
  proposal: null, confirmed: CONFIRMED, mandate: null, pendingRequest: null,
  history: [], lastChange: null, ...over,
});

const pendingRequest = (over: Partial<WorkflowChangeRequest> = {}): WorkflowChangeRequest => ({
  id: 'r1', requestedAt: '2026-12-12T10:15:00Z', templateId: 'parallel', scope: 'global',
  skipped: ['qa-plan'], reason: 'План уже проверили.', baseFingerprint: 'a', fingerprint: 'b',
  state: 'pending', ...over,
});

const changeRec = (over: Partial<WorkflowChange> & { id: string }): WorkflowChange => ({
  at: '2026-12-12T10:15:00Z', source: 'agent', previous: { templateId: 'parallel', skipped: [] },
  kind: 'change', ...over,
});

// Подсчёт узлов по data-testid и по имени тега (в(fake)Dom нет querySelectorAll).
const walk = (n: { nodeType: number; nodeName?: string; attributes?: Record<string, string>; childNodes: unknown[] },
  fn: (n: { nodeType: number; nodeName?: string; attributes?: Record<string, string> }) => void) => {
  if (n.nodeType === 1) fn(n as never);
  for (const c of n.childNodes as never[]) walk(c, fn);
};
const countByTestid = (container: ReturnType<typeof mount>['container'], testid: string) => {
  let count = 0;
  walk(container, n => { if (n.attributes?.['data-testid'] === testid) count++; });
  return count;
};
const countTags = (container: ReturnType<typeof mount>['container'], tag: string) => {
  let count = 0;
  walk(container, n => { if ((n.nodeName ?? '') === tag.toUpperCase()) count++; });
  return count;
};

async function renderAgent(featureId = 'f1') {
  const { root, container } = mount(createElement(FeatureRouteAgent, { featureId, isMobile: false, entries: [ENTRY] }));
  // GET-загрузка догорает на микрозадачах: act-цикл с сетевым промисом-заглушкой.
  await act(async () => { await new Promise(r => setTimeout(r, 0)); });
  return { root, container };
}

const text = (c: ReturnType<typeof mount>['container']) => textNodes(c).join(' ');

describe('FeatureRouteAgent: заявка, журнал, гонка epicId', () => {
  beforeEach(() => {
    installFakeDom();
    net.entries = [ENTRY];
    net.getStateCalls = [];
    net.get = () => Promise.resolve(stateWith());
  });
  afterEach(() => uninstallFakeDom());

  it('причина агента «[x](http://a)» рендерится текстом: узел «x», ни одного <a>', async () => {
    net.get = () => Promise.resolve(stateWith({
      pendingRequest: pendingRequest({ reason: 'См. [x](http://a) и **жирный** текст.' }),
    }));
    const { container } = await renderAgent();
    const reason = findNodeByAttr(container, 'data-testid', 'feature-route-agent-request-reason');
    expect(reason).not.toBeNull();
    const reasonText = textNodes(reason!).join('');
    expect(reasonText).toContain('См. x и жирный текст.');
    expect(reasonText).not.toContain('http://a');
    // Ни в заявке, ни где-либо ещё в дереве — ни одной ссылки.
    expect(countTags(container, 'a')).toBe(0);
    // Карточка заявки и сравнение «Было → Стало» на месте.
    expect(findNodeByAttr(container, 'data-testid', 'feature-route-agent-request')).not.toBeNull();
    expect(text(container)).toContain('Проверка плана');
  });

  it('«Вернуть» только у первой записи журнала; причины журнала — тоже простой текст', async () => {
    net.get = () => Promise.resolve(stateWith({
      // Порядок сервера — новые первыми.
      history: [
        changeRec({ id: 'c2', source: 'agent', reason: 'Правка [x](http://a)', previous: { templateId: 'full', skipped: [] } }),
        changeRec({ id: 'c1', source: 'human', reason: null, previous: { templateId: 'full', skipped: [] } }),
      ],
      confirmed: { ...CONFIRMED, skipped: ['qa-plan'] },
    }));
    const { container } = await renderAgent();
    expect(countByTestid(container, 'feature-route-agent-history-entry')).toBe(2);
    // Кнопка возврата ровно одна — у самой свежей записи (history[0]).
    expect(countByTestid(container, 'feature-route-agent-rollback')).toBe(1);
    const t = text(container);
    expect(t).toContain('Агент · по разовому разрешению');
    expect(t).toContain('Человек');
    // Причина журнала без разметки и ссылок.
    const reason = findNodeByAttr(container, 'data-testid', 'feature-route-agent-history-reason');
    expect(reason).not.toBeNull();
    expect(textNodes(reason!).join('')).toContain('Правка x');
    expect(countTags(container, 'a')).toBe(0);
  });

  it('пустой журнал — пояснение, без кнопок', async () => {
    const { container } = await renderAgent();
    expect(text(container)).toContain('С подтверждения маршрута изменений не было.');
    expect(countByTestid(container, 'feature-route-agent-rollback')).toBe(0);
  });

  it('выбранный чип этапа в форме «Разрешить агенту…» помечен визуально и слышен скринридеру (D2)', async () => {
    const { container } = await renderAgent();
    // Форма закрыта — чипов нет. Открываем «Разрешить агенту…».
    const open = findNodeByAttr(container, 'data-testid', 'feature-route-agent-issue-open');
    expect(open).not.toBeNull();
    await act(async () => { (reactProps(open) as { onClick: () => void }).onClick(); });
    // Чип съёмного этапа «Проверка плана» (qa-plan) — кнопка-переключатель (десктопная
    // toggle-ветка Chip: isMobile=false в renderAgent).
    const wrap = findNodeByAttr(container, 'data-testid', 'feature-route-agent-skip-qa-plan');
    expect(wrap).not.toBeNull();
    const button = (wrap!.childNodes as Array<{ nodeName?: string; attributes?: Record<string, string>; style?: Record<string, string> }>)
      .find(n => n.nodeName === 'BUTTON');
    expect(button).toBeDefined();
    const btn = button!;
    // До выбора: состояния неотличимы от «не выбран» — без акцентных заливки и рамки,
    // но состояние «не выбрана» слышно (aria-pressed="false", не null — QA 43fa6c1c).
    expect(btn.attributes?.['aria-pressed']).toBe('false');
    expect(btn.style?.background).toBe('transparent');
    expect(btn.style?.border).not.toContain(C.accent);
    // Клик — выбор: мандат выдаётся с allowedSkips; чип помечен И визуально, И для скринридера.
    await act(async () => { (reactProps(btn) as { onClick: () => void }).onClick(); });
    expect(btn.attributes?.['aria-pressed']).toBe('true');
    expect(btn.style?.background).toBe(C.accent);
    expect(btn.style?.border).toContain(C.accent);
    // Повторный клик снимает выбор — и метка, и aria-pressed уходят обратно.
    await act(async () => { (reactProps(btn) as { onClick: () => void }).onClick(); });
    expect(btn.attributes?.['aria-pressed']).toBe('false');
    expect(btn.style?.background).toBe('transparent');
  });

  it('ответ после смены epicId не применяется', async () => {
    // f1: ответ в полёте (управляемый промис, не завершается сам).
    let resolveA!: (s: WorkflowRouteState) => void;
    net.get = () => new Promise<WorkflowRouteState>(res => { resolveA = res; });
    const { root, container } = mount(createElement(FeatureRouteAgent, { featureId: 'f1', isMobile: false, entries: [ENTRY] }));
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    expect(net.getStateCalls).toEqual(['f1']);
    // Смена фичи на f2: новый запрос и уже готовый ответ.
    net.get = () => Promise.resolve(stateWith({
      pendingRequest: pendingRequest({ id: 'r2', reason: 'B-причина' }),
    }));
    await act(async () => {
      root.render(createElement(FeatureRouteAgent, { featureId: 'f2', isMobile: false, entries: [ENTRY] }));
      await new Promise(r => setTimeout(r, 0));
    });
    expect(net.getStateCalls).toEqual(['f1', 'f2']);
    expect(text(container)).toContain('B-причина');
    // Поздний ответ f1 приезжает: он для другой epicId — не применяется.
    await act(async () => {
      resolveA(stateWith({ pendingRequest: pendingRequest({ id: 'r1', reason: 'A-причина' }) }));
      await new Promise(r => setTimeout(r, 0));
    });
    expect(text(container)).toContain('B-причина');
    expect(text(container)).not.toContain('A-причина');
  });

  it('переключение эпика во время записи: блокировка нового действия держится до его завершения', async () => {
    // f1: заявка есть, «Применить» нажато — записной запрос в полёте (управляемый промис).
    net.get = () => Promise.resolve(stateWith({ pendingRequest: pendingRequest({ id: 'r1' }) }));
    let resolveApproveA!: (v: unknown) => void;
    net.approve = () => new Promise(res => { resolveApproveA = res; });
    const { root, container } = mount(createElement(FeatureRouteAgent, { featureId: 'f1', isMobile: false, entries: [ENTRY] }));
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    const btnA = findNodeByAttr(container, 'data-testid', 'feature-route-agent-approve');
    expect(btnA).not.toBeNull();
    await act(async () => { (reactProps(btnA) as { onClick: () => void }).onClick(); });
    // Запрос f1 в полёте — его кнопка (и все контролы) заблокированы.
    expect((reactProps(btnA) as { disabled?: boolean }).disabled).toBe(true);

    // Смена эпика на f2: блокировка сброшена, у f2 снова заявка.
    net.get = () => Promise.resolve(stateWith({ pendingRequest: pendingRequest({ id: 'r2' }) }));
    await act(async () => {
      root.render(createElement(FeatureRouteAgent, { featureId: 'f2', isMobile: false, entries: [ENTRY] }));
      await new Promise(r => setTimeout(r, 0));
    });
    // Действие для f2 в полёте — новый управляемый промис.
    let resolveApproveB!: (v: unknown) => void;
    net.approve = () => new Promise(res => { resolveApproveB = res; });
    const btnB = findNodeByAttr(container, 'data-testid', 'feature-route-agent-approve');
    expect(btnB).not.toBeNull();
    await act(async () => { (reactProps(btnB) as { onClick: () => void }).onClick(); });
    expect((reactProps(btnB) as { disabled?: boolean }).disabled).toBe(true);

    // Старый запрос f1 завершается: его finally НЕ имеет права снимать блокировку f2.
    await act(async () => {
      resolveApproveA({});
      await new Promise(r => setTimeout(r, 0));
    });
    expect((reactProps(btnB) as { disabled?: boolean }).disabled).toBe(true);

    // Завершается сам запрос f2 — только тогда блокировка снимается.
    await act(async () => {
      resolveApproveB({});
      await new Promise(r => setTimeout(r, 0));
    });
    expect((reactProps(btnB) as { disabled?: boolean }).disabled).toBe(false);
  });
});