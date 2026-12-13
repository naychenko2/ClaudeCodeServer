// Тесты блока «Результаты этапов» (F-A2, ADR-045 §2, макет route-confirm-reasons.html):
// раздельные тумблеры «Показать в чате» и «Требовать согласования» у этапов
// interview/plan/design, у которых шаблон задал ОБА поля; замок «Согласование требует
// показа»; тело confirm с gates — только отличия от шаблона, без изменений человека поле
// не кладётся вовсе (тело байт в байт прежнее); отказ 409 route_gates_frozen — текст
// сервера, перечитывание состояния эпика, без автоповтора; гонка «поздний recommend после
// confirm» — гейты и подтверждённое состояние остаются за человеком (гард sameRequest).
// Окружение node: mount (fakeDom), каталог и confirm подменены; lib/featurePage тоже
// подменён — перечитывание состояния проверяется вызовом, а не сетью.

import { act, createElement } from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { FeatureWorkflowConfirm } from './FeatureWorkflowConfirm';
import { confirmBodyOf, gateStagesOf, gatesDiff, toggleGate, type ConfirmedRoute } from './FeatureWorkflowConfirmModel';
import { mount, installFakeDom, uninstallFakeDom, findNodeByAttr, reactProps, textNodes } from '../chat/__tests__/fakeDom';
import type { WorkflowProposal, WorkflowStage, WorkflowTemplate, WorkflowTemplateEntry } from '../../features/workflowTemplates/types';

const catalog = vi.hoisted(() => ({
  entries: [] as WorkflowTemplateEntry[],
  // Тела confirm, которые блок отправил (для проверок «с gates / без gates»).
  bodies: [] as Array<{ featureId: string; body: Record<string, unknown> }>,
  // Ответ «Подтвердить»: по умолчанию — «тела нет» (старый сервер); тест гонки держит промис.
  confirm: (() => Promise.resolve(null)) as () => Promise<unknown>,
  // Ответ «Подобрать»: по умолчанию не завершается.
  recommend: (() => new Promise<never>(() => {})) as () => Promise<unknown>,
}));
const refetch = vi.hoisted(() => vi.fn());
vi.mock('../../features/workflowTemplates/api', () => ({
  workflowTemplatesApi: {
    getWorkflowState: () => Promise.resolve({ mandate: null, pendingRequest: null, history: [], lastChange: null }),
    listTemplates: () => Promise.resolve(catalog.entries),
    confirmWorkflow: (featureId: string, body: Record<string, unknown>) => {
      catalog.bodies.push({ featureId, body });
      return catalog.confirm();
    },
    recommendWorkflow: () => catalog.recommend(),
    keepVersion: () => Promise.resolve(),
  },
}));
vi.mock('../../lib/featurePage', () => ({ refetchFeaturePage: (...args: unknown[]) => refetch(...args) }));
vi.mock('./WorkflowRouteSheet', async () => {
  const { createElement: h } = await import('react');
  return {
    WorkflowRouteSheet: ({ children, footer }: { children: unknown; footer: unknown }) =>
      h('div', { 'data-testid': 'sheet' },
        h('div', { 'data-testid': 'sheet-body' }, children as never),
        h('div', { 'data-testid': 'sheet-footer' }, footer as never)),
  };
});

const st = (over: Partial<WorkflowStage> & { role: string }): WorkflowStage => ({ presence: 'on', ...over });
const tpl = (id: string, version: number, stages: WorkflowStage[]): WorkflowTemplate => ({ id, name: id, version, stages });
const entry = (template: WorkflowTemplate): WorkflowTemplateEntry => ({ scope: 'global', projectId: null, template });

// Шаблон с гейтами (v2): у interview/plan/design заданы ОБА поля show/approval.
const gatesTemplate = (): WorkflowTemplate => tpl('gates-tpl', 2, [
  st({ role: 'interview', title: 'Интервью', show: false, approval: false }),
  st({ role: 'plan', title: 'План', show: true, approval: false }),
  st({ role: 'design', title: 'Дизайн', show: true, approval: false }),
  st({ role: 'step', lane: 'back' }),
  st({ role: 'qa', presence: 'optional' }),
  st({ role: 'final' }),
  st({ role: 'merge' }),
]);

// v1-шаблон (старый сервер): полей show/approval нет вовсе — блока «Результаты этапов» нет.
const v1Template = (): WorkflowTemplate => tpl('v1-tpl', 1, [
  st({ role: 'interview', title: 'Интервью' }),
  st({ role: 'plan', title: 'План' }),
  st({ role: 'step', lane: 'back' }),
  st({ role: 'final' }),
  st({ role: 'merge' }),
]);

// Шаблон с plan.show=false: включение согласования у plan добавляет в дифф ОБА поля
// (замок: show становится true) — точная форма тела из критерия c1.
const planShowOffTemplate = (): WorkflowTemplate => tpl('plan-off-tpl', 2, [
  st({ role: 'interview', title: 'Интервью', show: false, approval: false }),
  st({ role: 'plan', title: 'План', show: false, approval: false }),
  st({ role: 'step', lane: 'back' }),
  st({ role: 'final' }),
  st({ role: 'merge' }),
]);

const PROPOSED: WorkflowProposal = { templateId: 'gates-tpl', scope: 'global', skipped: [] };

// Маршрут, подтверждённый по gates-tpl v2 (без снятий).
const CONFIRMED: ConfirmedRoute = {
  templateId: 'gates-tpl',
  scope: 'global',
  stages: [
    { id: 'interview', role: 'interview', after: [] },
    { id: 'plan', role: 'plan', after: ['interview'] },
    { id: 'design', role: 'design', after: ['plan'] },
    { id: 'step', role: 'step', lane: 'back', after: ['design'] },
    { id: 'final', role: 'final', after: ['step'] },
    { id: 'merge', role: 'merge', after: ['final'] },
  ],
  skipped: [],
  confirmedVersion: 2,
};

type C = ReturnType<typeof mount>['container'];
const text = (c: C): string => textNodes(c).join(' ');
const byId = (c: C, id: string) => findNodeByAttr(c, 'data-testid', id);

async function renderBlock(props: {
  proposal?: WorkflowProposal | null; confirmed?: ConfirmedRoute | null;
  routeRequired?: boolean; quiet?: boolean; isMobile?: boolean; sheetOpenRequest?: boolean;
}) {
  const { container } = mount(createElement(FeatureWorkflowConfirm, {
    featureId: 'f1',
    proposal: props.proposal,
    confirmed: props.confirmed ?? null,
    routeRequired: props.routeRequired,
    quiet: props.quiet,
    isMobile: props.isMobile ?? false,
    sheetOpenRequest: props.sheetOpenRequest,
  }));
  await act(async () => { await new Promise(r => setTimeout(r, 0)); });
  return container;
}

// Тумблер по доступному имени (aria-label ставит компонент).
const toggleOf = (c: C, ariaLabel: string) => findNodeByAttr(c, 'aria-label', ariaLabel);
const clickToggle = async (node: NonNullable<ReturnType<typeof toggleOf>>) => {
  await act(async () => {
    (reactProps(node)!.onClick as () => void)();
    await new Promise(r => setTimeout(r, 0));
  });
};

// ─── Модель: чистые функции гейтов ───

describe('gateStagesOf: состав блока «Результаты этапов»', () => {
  const t = gatesTemplate();

  it('только interview/plan/design, у которых заданы ОБА поля show и approval', () => {
    expect(gateStagesOf(t, []).map(s => s.id)).toEqual(['interview', 'plan', 'design']);
  });

  it('этап с null-полями (v1-шаблон, старый сервер) в блок не попадает', () => {
    expect(gateStagesOf(v1Template(), [])).toEqual([]);
    // Одно поле задано, второго нет — тоже нет: оверрайд не над чем.
    const half = tpl('half', 1, [st({ role: 'plan', show: true })]);
    expect(gateStagesOf(half, [])).toEqual([]);
  });

  it('снятый человеком этап в блок не попадает', () => {
    const withOptionalInterview = tpl('opt', 1, [
      st({ role: 'interview', title: 'Интервью', presence: 'optional', show: false, approval: false }),
      st({ role: 'plan', title: 'План', show: true, approval: false }),
    ]);
    expect(gateStagesOf(withOptionalInterview, ['interview']).map(s => s.id)).toEqual(['plan']);
  });

  it('роли вне GATES_ROLES в блок не попадают, даже с полями show/approval', () => {
    const wrong = tpl('wrong', 1, [st({ role: 'qa', show: true, approval: true })]);
    expect(gateStagesOf(wrong, [])).toEqual([]);
  });
});

describe('toggleGate: замок «Согласование требует показа»', () => {
  it('approval=true ставит show=true (замок включает показ)', () => {
    const next = toggleGate({ plan: { show: false, approval: false } }, 'plan', 'approval', true);
    expect(next.plan).toEqual({ show: true, approval: true });
  });

  it('show=false при approval=true невозможен: выбор не меняется', () => {
    const next = toggleGate({ plan: { show: true, approval: true } }, 'plan', 'show', false);
    expect(next.plan).toEqual({ show: true, approval: true });
  });

  it('approval=false сохраняет show; show=true без согласования — обычный клик', () => {
    const off = toggleGate({ plan: { show: true, approval: true } }, 'plan', 'approval', false);
    expect(off.plan).toEqual({ show: true, approval: false });
    const on = toggleGate({ plan: { show: false, approval: false } }, 'plan', 'show', true);
    expect(on.plan).toEqual({ show: true, approval: false });
  });

  it('другие этапы карты не затрагиваются', () => {
    const next = toggleGate({ plan: { show: true, approval: false }, design: { show: true, approval: false } },
      'plan', 'approval', true);
    expect(next.design).toEqual({ show: true, approval: false });
  });
});

describe('gatesDiff: только отличия от шаблона', () => {
  const t = gatesTemplate();

  it('в диффе только изменённые поля изменённых этапов', () => {
    // interview: show false→true; plan не тронут; design: approval false→true (show уже true).
    const diff = gatesDiff(t, [], {
      interview: { show: true, approval: false },
      plan: { show: true, approval: false },
      design: { show: true, approval: true },
    });
    expect(diff).toEqual({ interview: { show: true }, design: { approval: true } });
  });

  it('выбор совпадает с шаблоном — undefined; выбора нет — undefined', () => {
    expect(gatesDiff(t, [], { plan: { show: true, approval: false } })).toBeUndefined();
    expect(gatesDiff(t, [], null)).toBeUndefined();
    expect(gatesDiff(t, [], {})).toBeUndefined();
  });

  it('снятый этап в дифф не попадает, даже если выбор его меняет', () => {
    const withOptionalInterview = tpl('opt', 1, [
      st({ role: 'interview', title: 'Интервью', presence: 'optional', show: false, approval: false }),
      st({ role: 'plan', title: 'План', show: true, approval: false }),
    ]);
    expect(gatesDiff(withOptionalInterview, ['interview'], { interview: { show: true, approval: false } }))
      .toBeUndefined();
  });
});

describe('confirmBodyOf с gates (контракт F-A2)', () => {
  const t = gatesTemplate();

  it('без gates тело байт в байт прежнее: ключа gates нет вовсе', () => {
    const body = confirmBodyOf(t, 'global', ['qa']);
    expect(body).toEqual({ templateId: 'gates-tpl', scope: 'global', skipped: ['qa'] });
    expect(Object.keys(body)).not.toContain('gates');
  });

  it('пустой gates (undefined/null/{} — результат gatesDiff) ключа не даёт', () => {
    expect(Object.keys(confirmBodyOf(t, 'global', [], null))).not.toContain('gates');
    expect(Object.keys(confirmBodyOf(t, 'global', [], {}))).not.toContain('gates');
  });

  it('с gates поле присутствует как есть', () => {
    const body = confirmBodyOf(t, 'global', [], { plan: { approval: true } });
    expect(body.gates).toEqual({ plan: { approval: true } });
  });
});

// ─── Компонент: блок, замок, тело confirm, 409, гонка ───

describe('FeatureWorkflowConfirm: блок «Результаты этапов» (F-A2)', () => {
  beforeEach(() => { installFakeDom(); catalog.bodies = []; });
  afterEach(() => {
    uninstallFakeDom();
    catalog.entries = [];
    catalog.confirm = () => Promise.resolve(null);
    catalog.recommend = () => new Promise<never>(() => {});
    refetch.mockClear();
  });

  it('предложение: блок есть, три этапа, тумблеры показывают значения шаблона', async () => {
    catalog.entries = [entry(gatesTemplate())];
    const c = await renderBlock({ proposal: PROPOSED });
    expect(byId(c, 'feature-workflow-confirm-gates')).not.toBeNull();
    expect(text(c)).toContain('Результаты этапов');
    // Интервью: шаблон show=false → выключен; План: show=true → включён.
    expect(toggleOf(c, 'Показать «Интервью» в чате')!.getAttribute('aria-checked')).toBe('false');
    expect(toggleOf(c, 'Показать «План» в чате')!.getAttribute('aria-checked')).toBe('true');
    expect(toggleOf(c, 'Требовать согласование «План»')!.getAttribute('aria-checked')).toBe('false');
    // Подписи по макету — обе фразы у каждого этапа.
    expect(text(c)).toContain('Показать в чате');
    expect(text(c)).toContain('Требовать согласования');
  });

  it('v1-шаблон (поля не заданы) и подтверждённый маршрут: блока нет', async () => {
    catalog.entries = [entry(v1Template())];
    const c1 = await renderBlock({ proposal: { templateId: 'v1-tpl', scope: 'global', skipped: [] } });
    expect(byId(c1, 'feature-workflow-confirm-gates')).toBeNull();
    const c2 = await renderBlock({ confirmed: CONFIRMED });
    expect(byId(c2, 'feature-workflow-confirm-gates')).toBeNull();
  });

  it('включённое согласование запирает «Показать»: выключенный показ включается замком', async () => {
    catalog.entries = [entry(gatesTemplate())];
    const c = await renderBlock({ proposal: PROPOSED });
    expect(byId(c, 'feature-workflow-confirm-gate-lock')).toBeNull();
    // Интервью: у шаблона show=false. Включаем согласование — замок включает показ.
    expect(toggleOf(c, 'Показать «Интервью» в чате')!.getAttribute('aria-checked')).toBe('false');
    await clickToggle(toggleOf(c, 'Требовать согласование «Интервью»')!);
    // Замок: «Показать» заперт включённым (заблокированный тумблер клика не отвечает —
    // проверка ниже), заметка замка на месте.
    expect(toggleOf(c, 'Показать «Интервью» в чате')!.getAttribute('aria-checked')).toBe('true');
    await clickToggle(toggleOf(c, 'Показать «Интервью» в чате')!);
    expect(toggleOf(c, 'Показать «Интервью» в чате')!.getAttribute('aria-checked')).toBe('true');
    expect(text(c)).toContain('Согласование требует показа');
    // Снятие согласования открывает замок: «Показать» снова кликабелен.
    await clickToggle(toggleOf(c, 'Требовать согласование «Интервью»')!);
    expect(byId(c, 'feature-workflow-confirm-gate-lock')).toBeNull();
    await clickToggle(toggleOf(c, 'Показать «Интервью» в чате')!);
    expect(toggleOf(c, 'Показать «Интервью» в чате')!.getAttribute('aria-checked')).toBe('false');
  });

  it('confirm без тумблеров: тело без ключа gates (байт в байт прежнее)', async () => {
    catalog.entries = [entry(gatesTemplate())];
    const c = await renderBlock({ proposal: PROPOSED });
    await act(async () => {
      (reactProps(byId(c, 'feature-workflow-confirm-submit')!)!.onClick as () => void)();
      await new Promise(r => setTimeout(r, 0));
    });
    expect(catalog.bodies).toHaveLength(1);
    expect(catalog.bodies[0]!.body).toEqual({ templateId: 'gates-tpl', scope: 'global', skipped: [] });
    expect(Object.keys(catalog.bodies[0]!.body)).not.toContain('gates');
  });

  it('confirm после тумблеров: в теле только отличия от шаблона', async () => {
    catalog.entries = [entry(gatesTemplate())];
    const c = await renderBlock({ proposal: PROPOSED });
    // Интервью: show false→true. План: approval false→true (show уже true — в диффе его нет).
    await clickToggle(toggleOf(c, 'Показать «Интервью» в чате')!);
    await clickToggle(toggleOf(c, 'Требовать согласование «План»')!);
    await act(async () => {
      (reactProps(byId(c, 'feature-workflow-confirm-submit')!)!.onClick as () => void)();
      await new Promise(r => setTimeout(r, 0));
    });
    expect(catalog.bodies[0]!.body.gates).toEqual({ interview: { show: true }, plan: { approval: true } });
  });

  it('согласование у plan с show=false: тело gates = {plan:{approval:true, show:true}} (замок в диффе)', async () => {
    catalog.entries = [entry(planShowOffTemplate())];
    const c = await renderBlock({ proposal: { templateId: 'plan-off-tpl', scope: 'global', skipped: [] } });
    // У шаблона plan.show=false — до клика показ выключен.
    expect(toggleOf(c, 'Показать «План» в чате')!.getAttribute('aria-checked')).toBe('false');
    await clickToggle(toggleOf(c, 'Требовать согласование «План»')!);
    // Замок включил показ и запер его: клик по «Показать» ничего не меняет.
    expect(toggleOf(c, 'Показать «План» в чате')!.getAttribute('aria-checked')).toBe('true');
    await clickToggle(toggleOf(c, 'Показать «План» в чате')!);
    expect(toggleOf(c, 'Показать «План» в чате')!.getAttribute('aria-checked')).toBe('true');
    expect(text(c)).toContain('Согласование требует показа');
    await act(async () => {
      (reactProps(byId(c, 'feature-workflow-confirm-submit')!)!.onClick as () => void)();
      await new Promise(r => setTimeout(r, 0));
    });
    expect(catalog.bodies[0]!.body).toEqual({
      templateId: 'plan-off-tpl', scope: 'global', skipped: [],
      gates: { plan: { approval: true, show: true } },
    });
  });

  it('409 route_gates_frozen: текст сервера, перечитывание состояния, без автоповтора', async () => {
    catalog.entries = [entry(gatesTemplate())];
    const err = new Error('route_gates_frozen') as Error & { status?: number; body?: unknown };
    err.status = 409;
    err.body = { error: 'route_gates_frozen', message: 'Маршрут уже подтверждён: показ и согласование этапов больше не меняются.' };
    catalog.confirm = () => Promise.reject(err);
    const c = await renderBlock({ proposal: PROPOSED });
    await clickToggle(toggleOf(c, 'Требовать согласование «План»')!);
    await act(async () => {
      (reactProps(byId(c, 'feature-workflow-confirm-submit')!)!.onClick as () => void)();
      await new Promise(r => setTimeout(r, 0));
    });
    expect(text(c)).toContain('Маршрут уже подтверждён: показ и согласование этапов больше не меняются.');
    // Состояние маршрута перечитано РОВНО ОДИН раз; запрос с гейтами НЕ повторён.
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(refetch).toHaveBeenCalledWith('f1');
    expect(catalog.bodies).toHaveLength(1);
    // Форма жива: кнопка подтверждения не выключена.
    expect(reactProps(byId(c, 'feature-workflow-confirm-submit')!)!.disabled).toBeFalsy();
  });

  it('409 без message: фолбэк-текст про подтверждение до маршрута', async () => {
    catalog.entries = [entry(gatesTemplate())];
    const err = new Error('route_gates_frozen') as Error & { status?: number; body?: unknown };
    err.status = 409;
    err.body = { error: 'route_gates_frozen' };
    catalog.confirm = () => Promise.reject(err);
    const c = await renderBlock({ proposal: PROPOSED });
    await act(async () => {
      (reactProps(byId(c, 'feature-workflow-confirm-submit')!)!.onClick as () => void)();
      await new Promise(r => setTimeout(r, 0));
    });
    expect(text(c)).toContain('Маршрут уже подтверждён — показ и согласование меняются только до подтверждения.');
    expect(refetch).toHaveBeenCalledWith('f1');
  });

  it('карточка «Обновить до vN»: блока гейтов нет, тело обновления без ключа gates', async () => {
    // Подтверждён gates-tpl v2; в каталоге v3 с изменённым составом (+optional audit).
    const v3 = tpl('gates-tpl', 3, [
      ...gatesTemplate().stages,
      st({ id: 'audit', role: 'review', presence: 'optional' }),
    ]);
    catalog.entries = [entry(v3)];
    const c = await renderBlock({ confirmed: CONFIRMED });
    expect(text(c)).toContain('шаблон изменился');
    // Блок «Результаты этапов» в подтверждённом состоянии и в карточке обновления — не рисуется.
    expect(byId(c, 'feature-workflow-confirm-gates')).toBeNull();
    await act(async () => {
      (reactProps(byId(c, 'feature-workflow-confirm-update-apply')!)!.onClick as () => void)();
      await new Promise(r => setTimeout(r, 0));
    });
    expect(catalog.bodies).toHaveLength(1);
    expect(Object.keys(catalog.bodies[0]!.body)).not.toContain('gates');
    expect(catalog.bodies[0]!.body).toEqual({ templateId: 'gates-tpl', scope: 'global', skipped: [] });
  });

  it('поздний recommend (без confirm) не меняет тронутые тумблеры', async () => {
    catalog.entries = [entry(gatesTemplate())];
    let resolveRecommend!: (a: { proposal: WorkflowProposal | null; confirmed: ConfirmedRoute | null }) => void;
    catalog.recommend = () => new Promise(r => { resolveRecommend = r; });
    const c = await renderBlock({ proposal: PROPOSED });
    // Подбор запущен и «в полёте»; человек трогает тумблер, не подтверждая.
    await act(async () => {
      (reactProps(byId(c, 'feature-workflow-confirm-recommend')!)!.onClick as () => void)();
      await new Promise(r => setTimeout(r, 0));
    });
    await clickToggle(toggleOf(c, 'Требовать согласование «План»')!);
    expect(toggleOf(c, 'Требовать согласование «План»')!.getAttribute('aria-checked')).toBe('true');
    // Ответ подбора приходит (то же поколение — применяется), но гейты человека целы:
    // ответ подбора gatesTouched не сбрасывает.
    await act(async () => {
      resolveRecommend({ proposal: PROPOSED, confirmed: null });
      await new Promise(r => setTimeout(r, 0));
    });
    expect(toggleOf(c, 'Требовать согласование «План»')!.getAttribute('aria-checked')).toBe('true');
    expect(text(c)).toContain('Согласование требует показа');
  });

  it('поздний recommend после confirm с гейтами: тело, гейты и подтверждённое состояние — за человеком', async () => {
    catalog.entries = [entry(gatesTemplate()), entry(tpl('other-tpl', 1, [st({ role: 'plan' }), st({ role: 'final' })]))];
    // TCS: подбор и подтверждение — отложенные промисы, тест решает порядок их ответов.
    let resolveRecommend!: (a: { proposal: WorkflowProposal | null; confirmed: ConfirmedRoute | null }) => void;
    catalog.recommend = () => new Promise(r => { resolveRecommend = r; });
    let resolveConfirm!: (r: ConfirmedRoute | null) => void;
    catalog.confirm = () => new Promise(r => { resolveConfirm = r; });
    // Без предложения эпика: состояние «предложения нет», подбор запускается кнопкой.
    const c = await renderBlock({ routeRequired: true });
    // Подбор запущен и «в полёте».
    await act(async () => {
      (reactProps(byId(c, 'feature-workflow-confirm-recommend')!)!.onClick as () => void)();
      await new Promise(r => setTimeout(r, 0));
    });
    expect(text(c)).toContain('Подбираем маршрут');
    // Человек не ждёт: «Выбрать вручную» → шаблон с гейтами → трогает гейты и
    // подтверждает — confirm поднимает поколение запроса.
    await act(async () => {
      (reactProps(byId(c, 'feature-workflow-confirm-manual')!)!.onClick as () => void)();
      await new Promise(r => setTimeout(r, 0));
    });
    const sel = findNodeByAttr(c, 'title', 'Шаблон маршрута');
    expect(sel).not.toBeNull();
    await act(async () => {
      (reactProps(sel!)!.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'global:gates-tpl' } });
      await new Promise(r => setTimeout(r, 0));
    });
    await clickToggle(toggleOf(c, 'Требовать согласование «План»')!);
    await act(async () => {
      (reactProps(byId(c, 'feature-workflow-confirm-submit')!)!.onClick as () => void)();
      await new Promise(r => setTimeout(r, 0));
    });
    expect(catalog.bodies[0]!.body.gates).toEqual({ plan: { approval: true } });
    await act(async () => {
      resolveConfirm({ ...CONFIRMED, source: 'human' });
      await new Promise(r => setTimeout(r, 0));
    });
    expect(text(c)).toContain('подтверждено человеком');
    // Поздний recommend (запущен до confirm) устарел по поколению: шаблон, гейты и
    // подтверждённое состояние не меняются.
    await act(async () => {
      resolveRecommend({ proposal: { templateId: 'other-tpl', scope: 'global', skipped: [] }, confirmed: null });
      await new Promise(r => setTimeout(r, 0));
    });
    // Маршрут человека цел: строка подтверждённого — gates-tpl, а не чужой подбор.
    expect(text(c)).toContain('gates-tpl v2');
    expect(text(c)).toContain('подтверждено человеком');
    expect(text(c)).not.toContain('Подбираем маршрут');
    // Блок гейтов в подтверждённом состоянии не рисуется.
    expect(byId(c, 'feature-workflow-confirm-gates')).toBeNull();
  });
});

describe('FeatureWorkflowConfirm: гейты на мобильной ширине (F05)', () => {
  beforeEach(() => { installFakeDom(); catalog.bodies = []; });
  afterEach(() => { uninstallFakeDom(); catalog.entries = []; catalog.bodies = []; });

  it('шторка: цель тумблера не меньше 40 CSS px', async () => {
    catalog.entries = [entry(gatesTemplate())];
    const c = await renderBlock({
      proposal: PROPOSED, isMobile: true, quiet: true, sheetOpenRequest: true,
    });
    const show = toggleOf(c, 'Показать «План» в чате');
    expect(show).not.toBeNull();
    const style = reactProps(show)!.style as { height?: number; width?: number };
    expect(style.height).toBeGreaterThanOrEqual(40);
    expect(style.width).toBeGreaterThanOrEqual(40);
  });
});