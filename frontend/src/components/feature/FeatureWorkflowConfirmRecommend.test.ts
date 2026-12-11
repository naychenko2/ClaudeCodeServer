// Тесты стыка «Подобрать маршрут» (дефект приёмки QA f55676aa, сценарий 4б; с B3 — разрез
// 6c51a42a): бэкенд отвечает на recommend состоянием эпика { proposal, confirmed }
// (TaskWorkflowController.WorkflowState), api.ts разворачивает её на границе в RecommendAnswer —
// компонент не знает про обёртку. Мок здесь на уровень ниже, чем в FeatureWorkflowConfirm.test.ts
// (тот подменяет весь модуль api): мокнут только lib/offline.request, живой код api.ts проходит,
// ответ — в реальной форме. Без разворота в api.ts тесты краснеют: компонент получает обёртку и
// кладёт её в localProposal — «Предложение модели» без шаблона, пустой Select, «не найден в
// каталоге»; авто-выбор default из confirmed не доезжает вовсе.

import { act, createElement } from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { FeatureWorkflowConfirm } from './FeatureWorkflowConfirm';
import { mount, installFakeDom, uninstallFakeDom, findNodeByAttr, reactProps, textNodes } from '../chat/__tests__/fakeDom';
import type { ConfirmedRoute } from './FeatureWorkflowConfirmModel';
import type { WorkflowProposal, WorkflowStage, WorkflowTemplate, WorkflowTemplateEntry } from '../../features/workflowTemplates/types';

// Сеть подменена на уровне request: ответ — в фактической форме ручек (обёртка для
// recommend, список для listTemplates). Остальное — настоящее (та же схема, что
// features/workflowTemplates/workflowTemplateModel.test.ts).
const net = vi.hoisted(() => ({
  entries: [] as WorkflowTemplateEntry[],
  recommend: (() => Promise.resolve({ proposal: null })) as () => Promise<unknown>,
}));
vi.mock('../../lib/offline', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/offline')>();
  return {
    ...orig,
    request: (url: string) =>
      url.includes('/workflow/recommend') ? net.recommend() : Promise.resolve(net.entries),
  };
});

const st = (over: Partial<WorkflowStage> & { role: string }): WorkflowStage => ({ presence: 'on', ...over });

const tpl = (id: string, version: number, stages: WorkflowStage[]): WorkflowTemplate => ({ id, name: id, version, stages });

const fullCycle = (): WorkflowTemplate =>
  tpl('full-cycle', 3, [
    st({ role: 'cut', presence: 'optional' }),
    st({ role: 'plan' }),
    st({ role: 'step', lane: 'back' }),
    st({ role: 'review', presence: 'optional' }),
    st({ role: 'qa', presence: 'optional' }),
    st({ role: 'final' }),
    st({ role: 'merge' }),
  ]);

const fastTrack = (): WorkflowTemplate =>
  tpl('fast-track', 5, [
    st({ role: 'cut', presence: 'optional' }),
    st({ role: 'plan' }),
    st({ role: 'step', lane: 'back' }),
    st({ role: 'review', presence: 'optional' }),
    st({ role: 'merge' }),
  ]);

const entry = (template: WorkflowTemplate): WorkflowTemplateEntry => ({ scope: 'global', projectId: null, template });

// Предложение с шаблоном из каталога: с обоснованием и моделью — их показ и проверяем.
const PROPOSED_FULL: WorkflowProposal = {
  templateId: 'full-cycle', scope: 'global', skipped: ['qa'],
  rationale: 'по описанию фичи', model: 'test-model',
};
const PROPOSED_FAST: WorkflowProposal = { templateId: 'fast-track', scope: 'global', skipped: [] };

async function renderBlock(props: {
  proposal?: WorkflowProposal | null;
  confirmed?: ConfirmedRoute | null;
  routeRequired?: boolean;
}) {
  const { container } = mount(createElement(FeatureWorkflowConfirm, {
    featureId: 'f1',
    proposal: props.proposal,
    confirmed: props.confirmed ?? null,
    isMobile: false,
    routeRequired: props.routeRequired,
  }));
  await act(async () => { await new Promise(r => setTimeout(r, 0)); });
  return container;
}

const text = (container: ReturnType<typeof mount>['container']): string => textNodes(container).join(' ');

const selectOf = (container: ReturnType<typeof mount>['container']) => findNodeByAttr(container, 'title', 'Шаблон маршрута');

async function clickRecommend(container: ReturnType<typeof mount>['container']) {
  const btn = findNodeByAttr(container, 'data-testid', 'feature-workflow-confirm-recommend');
  expect(btn).not.toBeNull();
  await act(async () => {
    (reactProps(btn!)!.onClick as () => void)();
    await new Promise(r => setTimeout(r, 0));
  });
}

describe('FeatureWorkflowConfirm: стык recommend с реальной формой ответа', () => {
  beforeEach(() => { installFakeDom(); });
  afterEach(() => { uninstallFakeDom(); net.entries = []; net.recommend = () => Promise.resolve({ proposal: null }); });

  it('ответ {proposal:null}: блок остаётся «предложения нет», кнопка «Подобрать ещё раз»', async () => {
    net.entries = [entry(fullCycle())];
    net.recommend = () => Promise.resolve({ proposal: null });
    const c = await renderBlock({ routeRequired: true });
    expect(text(c)).toContain('Модель не предложила маршрут');
    await clickRecommend(c);
    // Пустой ответ — то же состояние «нет предложения», а не «Предложение модели» без шаблона.
    expect(text(c)).toContain('Модель не предложила маршрут');
    expect(text(c)).not.toContain('Предложение модели');
    expect(text(c)).toContain('Подобрать ещё раз');
    expect(reactProps(selectOf(c))!.value).toBe('');
    expect(text(c)).not.toContain('не найден в каталоге');
  });

  it('ответ {proposal:P}: показаны шаблон и обоснование P, а не пустой Select', async () => {
    net.entries = [entry(fullCycle())];
    net.recommend = () => Promise.resolve({ proposal: PROPOSED_FULL });
    const c = await renderBlock({ routeRequired: true });
    await clickRecommend(c);
    // Предложение развёрнуто: его шаблон выбран, его обоснование видно.
    expect(reactProps(selectOf(c))!.value).toBe('global:full-cycle');
    expect(text(c)).toContain('по описанию фичи');
    expect(text(c)).not.toContain('Модель не предложила маршрут');
    expect(text(c)).not.toContain('не найден в каталоге');
  });

  it('новое предложение заменяет предложение эпика — как предложение с шаблоном, а не обёрткой', async () => {
    net.entries = [entry(fullCycle()), entry(fastTrack())];
    net.recommend = () => Promise.resolve({ proposal: PROPOSED_FULL });
    // До подбора показан эпик-пропosal: его шаблон выбран.
    const c = await renderBlock({ proposal: PROPOSED_FAST });
    expect(reactProps(selectOf(c))!.value).toBe('global:fast-track');
    await clickRecommend(c);
    // После подбора — новое предложение (full-cycle с обоснованием), а не обёртка без
    // templateId: без разворота в api она перекрывала бы всё (localProposal ?? proposal).
    expect(reactProps(selectOf(c))!.value).toBe('global:full-cycle');
    expect(text(c)).toContain('по описанию фичи');
    expect(text(c)).not.toContain('не найден в каталоге');
  });

  it('B3: ответ несёт confirmed (авто-выбор default) — строка подтверждённого сразу, без task_changed', async () => {
    net.entries = [entry(fullCycle())];
    // Форма WorkflowState на бэке: при авто-выборе proposal=null, confirmed=ConfirmedDto.
    net.recommend = () => Promise.resolve({
      proposal: null,
      confirmed: { templateId: 'full-cycle', scope: 'global', stages: [], skipped: [], confirmedVersion: 3, source: 'default' },
    });
    const c = await renderBlock({ routeRequired: true });
    await clickRecommend(c);
    // Ответ — состояние эпика на момент вызова: блок показывает записанный маршрут.
    expect(text(c)).toContain('full-cycle v3 · все этапы · по умолчанию');
    expect(text(c)).toContain('авто');
    expect(text(c)).not.toContain('Модель не предложила маршрут');
  });
});

// F-A (S-RC, разрез d605d245 §1.3): причины рекомендателя по optional-этапам доезжают
// строкой из stageReasons — на предложении и на подтверждённом маршруте. Мок только
// lib/offline.request: живой api.ts и живой компонент, ответ — в реальной форме ручек.
// Мутация «не прокинуть stageReasons через тип/ответ» краснит первый и второй тесты.
describe('FeatureWorkflowConfirm: stageReasons — причины строкой (S-RC)', () => {
  const REASON = 'поведение покрывают тесты и ревью';

  it('proposal.stageReasons на предложении: причина optional-этапа строкой', async () => {
    net.entries = [entry(fullCycle())];
    net.recommend = () => Promise.resolve({
      proposal: { ...PROPOSED_FULL, stageReasons: { qa: REASON } },
    });
    const c = await renderBlock({ routeRequired: true });
    await clickRecommend(c);
    const t = text(c);
    expect(t).toContain('Причины по этапам');
    // Имя этапа — подпись роли (qa → «Проверка»), решение модели и её причина.
    expect(t).toContain('Проверка');
    expect(t).toContain('модель: снять');
    expect(t).toContain(REASON);
  });

  it('человек вернул снятый этап: его выбор приоритетнее причины модели', async () => {
    net.entries = [entry(fullCycle())];
    net.recommend = () => Promise.resolve({
      proposal: { ...PROPOSED_FULL, stageReasons: { qa: REASON } },
    });
    const c = await renderBlock({ routeRequired: true });
    await clickRecommend(c);
    // Лестница: qa снят моделью; клик по чипу возвращает этап — оверрайд человека.
    const chip = findNodeByAttr(c, 'data-ladder-chip', 'qa');
    expect(chip).not.toBeNull();
    await act(async () => {
      (reactProps(chip!)!.onClick as () => void)();
      await new Promise(r => setTimeout(r, 0));
    });
    const t = text(c);
    expect(t).toContain('вы: оставить');
    expect(t).toContain('модель: снять');
    expect(t).toContain(REASON);
  });

  it('confirmed.stageReasons: те же причины строкой на подтверждённом маршруте', async () => {
    net.entries = [entry(fullCycle())];
    const c = await renderBlock({
      confirmed: {
        templateId: 'full-cycle', scope: 'global', stages: [], skipped: ['qa'],
        confirmedVersion: 3, source: 'human', stageReasons: { qa: REASON },
      },
    });
    const t = text(c);
    expect(t).toContain('Причины по этапам');
    expect(t).toContain(REASON);
  });

  it('ответ без stageReasons (null и отсутствие поля) — строк причин нет', async () => {
    net.entries = [entry(fullCycle())];
    net.recommend = () => Promise.resolve({ proposal: { ...PROPOSED_FULL, stageReasons: null } });
    const c1 = await renderBlock({ routeRequired: true });
    await clickRecommend(c1);
    expect(text(c1)).not.toContain('Причины по этапам');
    // Поля вовсе нет (старый сервер) — то же поведение.
    net.recommend = () => Promise.resolve({ proposal: PROPOSED_FULL });
    const c2 = await renderBlock({ routeRequired: true });
    await clickRecommend(c2);
    expect(text(c2)).not.toContain('Причины по этапам');
  });
});
