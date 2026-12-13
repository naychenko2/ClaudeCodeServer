// Тесты модели блока подтверждения маршрута (C2): confirmBody по id и только по съёмным
// (дубль роли 'qa' с id 'qa-plan' — снятие по id, не по роли; порядок skipped — порядок
// маршрута, вход намеренно обратный); «шаблон изменился» — только при смене набора id
// (правка промпта/версии тот же состав — не перемена; этапы 'off' вне сравнения);
// начальное снятие — только съёмное в показанном шаблоне, при подтверждённом маршруте — из его
// skipped, а не из предложения (F1); выбор стартового шаблона по id+scope, подтверждённый
// старше предложения (F1); гонка recommend/confirm по фиче И поколению запроса (B3): устаревший
// ответ — ни предложение, ни авто-выбор — не применяется; M4: состояние блока маршрута
// (none/proposal/confirmed/легаси-null) и строка о подтверждённом маршруте (имя шаблона · версия ·
// снятые этапы по title шаблона · кто выбрал). B3: источник маршрута (human/model/default) —
// фолбэк к autoConfirmed для старых записей, тексты источника, бейдж «авто» для model/default,
// rationale только у model/human, у default — детерминированное объяснение. Окружение node:
// модель чистая — ни DOM, ни запросов.

import { describe, it, expect } from 'vitest';
import {
  applyConfirmed, applyRecommend, confirmBodyOf, confirmedByText, confirmedLineText, confirmedRationaleOf,
  confirmationSourceOf, defaultExplainText, initialRemovedIds, isAutoSelection, isRemovableStage,
  lastChangeFromStore, mandateActive, onlyInterviewAdded, pickInitialTemplate, routeAgentBadgeText,
  routeBlockState, shownConfirmed, templateChanged, templateUpdateText, type ConfirmedRoute,
} from './FeatureWorkflowConfirmModel';
import type { WorkflowStage, WorkflowTemplate, WorkflowTemplateEntry } from '../../features/workflowTemplates/types';

const st = (over: Partial<WorkflowStage> & { role: string }): WorkflowStage => ({ presence: 'on', ...over });

const tpl = (stages: WorkflowStage[], over: Partial<WorkflowTemplate> = {}): WorkflowTemplate => ({
  id: 'full-cycle', name: 'Полный цикл', version: 3, stages, ...over,
});

// Маршрут, подтверждённый по шаблону ниже: снят optional 'qa', остальные этапы в маршруте.
const CONFIRMED: ConfirmedRoute = {
  templateId: 'full-cycle',
  scope: 'global',
  stages: [
    { id: 'cut', role: 'cut', after: [] },
    { id: 'plan', role: 'plan', after: ['cut'] },
    { id: 'step', role: 'step', lane: 'back', after: ['plan'] },
    { id: 'review', role: 'review', after: ['step'] },
    { id: 'final', role: 'final', after: ['review'] },
    { id: 'merge', role: 'merge', after: ['final'] },
  ],
  skipped: ['qa'],
  confirmedVersion: 3,
};

const baseTemplate = (over: Partial<WorkflowTemplate> = {}): WorkflowTemplate => tpl([
  st({ role: 'cut', presence: 'optional' }),
  st({ role: 'plan' }),
  st({ role: 'step', lane: 'back' }),
  st({ role: 'review', presence: 'optional' }),
  st({ role: 'qa', presence: 'optional' }),
  st({ role: 'final' }),
  st({ role: 'merge' }),
], over);

describe('isRemovableStage / снятие этапов', () => {
  it('съёмный — только optional и несъёмная роль вне списка', () => {
    expect(isRemovableStage(st({ role: 'qa', presence: 'optional' }))).toBe(true);
    expect(isRemovableStage(st({ role: 'qa' }))).toBe(false);
    expect(isRemovableStage(st({ role: 'step', presence: 'optional' }))).toBe(false);
  });

  it('confirmBody: несъёмные этапы в skipped не попадают, порядок — как в маршруте', () => {
    // Входной порядок — ОБРАТНЫЙ порядку маршрута (qa раньше review): иначе тест
    // не отличает «порядок маршрута» от «порядка вызывающего» и вырождается.
    const body = confirmBodyOf(baseTemplate(), 'global', ['qa', 'review', 'merge', 'final', 'step', 'нет-такого']);
    expect(body).toEqual({
      templateId: 'full-cycle',
      scope: 'global',
      // 'step'/'final'/'merge' несъёмные, 'нет-такого' нет в шаблоне; 'cut' не снят человеком.
      skipped: ['review', 'qa'],
    });
  });

  it('дубль роли qa: снятие qa-plan даёт skipped=[qa-plan], а не [qa]', () => {
    const t = baseTemplate({
      stages: [
        st({ role: 'plan' }),
        st({ role: 'step' }),
        st({ id: 'qa-plan', role: 'qa', presence: 'optional' }),
        st({ role: 'qa', presence: 'optional' }), // id после нормализации — 'qa'
        st({ role: 'final' }),
      ],
    });
    expect(confirmBodyOf(t, 'global', ['qa-plan']).skipped).toEqual(['qa-plan']);
    expect(confirmBodyOf(t, 'global', ['qa']).skipped).toEqual(['qa']);
  });

  it('начальное снятие: только съёмные id предложения в ПОКАЗАННОМ шаблоне', () => {
    const proposal = { templateId: 'other', scope: 'global' as const, skipped: ['qa', 'step', 'чужой'] };
    // В показанном шаблоне 'qa' — optional (снимается), 'step' — нет, 'чужого' нет вовсе.
    expect(initialRemovedIds(baseTemplate(), proposal)).toEqual(['qa']);
    // Ничего не предложено — пустое снятие.
    expect(initialRemovedIds(baseTemplate(), null)).toEqual([]);
  });

  it('F1: при подтверждённом маршруте начало — его skipped, а не снятие предложения', () => {
    // Диагностическое предложение снимает review+qa; человек подтвердил с одним qa.
    const proposal = { templateId: 'full-cycle', scope: 'global' as const, skipped: ['review', 'qa'] };
    expect(initialRemovedIds(baseTemplate(), proposal, CONFIRMED)).toEqual(['qa']);
    // Подтверждённого нет — по-прежнему предложение (прежнее поведение).
    expect(initialRemovedIds(baseTemplate(), proposal, null)).toEqual(['review', 'qa']);
    // Снятие подтверждённого к другому шаблону — пустое: чужие id вслепую не снимаем.
    const other = baseTemplate({ id: 'other', stages: [st({ role: 'plan' }), st({ role: 'step' })] });
    expect(initialRemovedIds(other, null, CONFIRMED)).toEqual([]);
  });
});

describe('templateChanged / строка «шаблон изменился»', () => {
  it('та же версия и тот же состав — не перемена; правка промпта при том же составе — тоже нет', () => {
    expect(templateChanged(CONFIRMED, baseTemplate())).toBe(false);
    const promptOnly = baseTemplate({
      version: 4,
      stages: baseTemplate().stages.map(s => (s.role === 'step' ? { ...s, prompt: 'новые правила' } : s)),
    });
    expect(templateChanged(CONFIRMED, promptOnly)).toBe(false);
  });

  it('новый этап в составе — перемена; удалённый этап — перемена', () => {
    const withExtra = baseTemplate({
      stages: [...baseTemplate().stages, st({ id: 'audit', role: 'review', presence: 'optional' })],
    });
    expect(templateChanged(CONFIRMED, withExtra)).toBe(true);
    expect(templateChanged(CONFIRMED, baseTemplate({ stages: baseTemplate().stages.filter(s => s.role !== 'review') }))).toBe(true);
  });

  it('сравнение по id: переименованный id этапа — перемена, даже при том же наборе ролей', () => {
    const renamed = baseTemplate({
      stages: baseTemplate().stages.map(s => (s.role === 'review' ? { ...s, id: 'review-2' } : s)),
    });
    expect(templateChanged(CONFIRMED, renamed)).toBe(true);
  });

  it("этап 'off' вне сравнения: живой шаблон с выключенным этапом — не перемена", () => {
    // 'audit' с presence='off' не был в маршруте и не записан в skipped — считать его
    // в состав нельзя: при живом шаблоне с выключенным этапом это была бы ложная «перемена».
    const withOff = baseTemplate({
      stages: [...baseTemplate().stages, st({ id: 'audit', role: 'review', presence: 'off' })],
    });
    expect(templateChanged(CONFIRMED, withOff)).toBe(false);
    // Тот же этап, включённый ('on'), вошёл бы в состав — это перемена.
    const onAgain = baseTemplate({
      stages: [...baseTemplate().stages, st({ id: 'audit', role: 'review' })],
    });
    expect(templateChanged(CONFIRMED, onAgain)).toBe(true);
  });

  it('снятый при подтверждении optional-этап живёт в шаблоне optional — состава это не меняет', () => {
    // CONFIRMED снял 'qa'; шаблон как был ('qa' optional) → тот же состав маршрута.
    expect(templateChanged(CONFIRMED, baseTemplate())).toBe(false);
    // 'qa' стал несъёмным (on): при прежнем снятии он вошёл бы в маршрут — состав другой.
    const qaForced = baseTemplate({
      stages: baseTemplate().stages.map(s => (s.role === 'qa' ? { ...s, presence: 'on' } : s)),
    });
    expect(templateChanged(CONFIRMED, qaForced)).toBe(true);
  });

  it('строка — только при новой версии И смены состава; vN → vM по фактическим числам', () => {
    const changedV4 = baseTemplate({
      version: 4,
      stages: [...baseTemplate().stages, st({ id: 'audit', role: 'review', presence: 'optional' })],
    });
    expect(templateUpdateText(CONFIRMED, changedV4)).toBe('Шаблон изменился: v3 → v4, обновить маршрут?');
    // Версия новая, состав тот же — строки нет.
    expect(templateUpdateText(CONFIRMED, baseTemplate({ version: 4 }))).toBeNull();
    // Версия не продвинута (confirmedVersion >= version шаблона) — строки нет, даже
    // когда состав другой: сравнивать «vN → vM» не с чем.
    expect(templateUpdateText({ ...CONFIRMED, confirmedVersion: 4 }, changedV4)).toBeNull();
    // Та же версия — строки нет.
    expect(templateUpdateText(CONFIRMED, baseTemplate())).toBeNull();
    // Нечего сравнивать.
    expect(templateUpdateText(null, baseTemplate())).toBeNull();
    expect(templateUpdateText(CONFIRMED, null)).toBeNull();
  });

  // B03 (разрез d605d245 §1.7, доработка P2-1 пункт 2): подавление «добавлен только interview»
  // живёт в ВИДИМОМ пути — строку считает этот же предикат, а не мёртвое серверное поле.
  it('B03: добавлен только interview-этап — строка «шаблон изменился» не показывается', () => {
    const withInterview = baseTemplate({
      version: 4,
      stages: [...baseTemplate().stages, st({ id: 'interview', role: 'interview', presence: 'optional' })],
    });
    // Состав маршрута действительно другой (этап добавился) — но это ровно interview.
    expect(templateChanged(CONFIRMED, withInterview)).toBe(true);
    expect(onlyInterviewAdded(CONFIRMED, withInterview)).toBe(true);
    expect(templateUpdateText(CONFIRMED, withInterview)).toBeNull();
  });

  it('B03 не скрывает реальные изменения: не-interview или пропавший этап — строка есть', () => {
    // Добавлен не-interview этап — подавления нет.
    const withExtra = baseTemplate({
      version: 4,
      stages: [...baseTemplate().stages, st({ id: 'audit', role: 'review', presence: 'optional' })],
    });
    expect(onlyInterviewAdded(CONFIRMED, withExtra)).toBe(false);
    expect(templateUpdateText(CONFIRMED, withExtra)).toBe('Шаблон изменился: v3 → v4, обновить маршрут?');
    // interview добавлен, но этап маршрута пропал из шаблона — изменение настоящее.
    const interviewAndRemoved = baseTemplate({
      version: 4,
      stages: [
        ...baseTemplate().stages.filter(s => s.role !== 'review'),
        st({ id: 'interview', role: 'interview', presence: 'optional' }),
      ],
    });
    expect(onlyInterviewAdded(CONFIRMED, interviewAndRemoved)).toBe(false);
    expect(templateUpdateText(CONFIRMED, interviewAndRemoved)).toBe('Шаблон изменился: v3 → v4, обновить маршрут?');
  });
});

describe('pickInitialTemplate', () => {
  const globalEntry: WorkflowTemplateEntry = { scope: 'global', projectId: null, template: baseTemplate() };
  const projectEntry: WorkflowTemplateEntry = {
    scope: 'project', projectId: 'p1',
    template: baseTemplate({ id: 'full-cycle', name: 'Полный цикл (проект)' }),
  };
  const entries = [globalEntry, projectEntry];

  it('предложение — по id И scope: тот же id в двух областях не спутать', () => {
    const hit = pickInitialTemplate(entries, { templateId: 'full-cycle', scope: 'project', skipped: [] }, null);
    expect(hit?.scope).toBe('project');
  });

  it('предложения нет — берётся шаблон подтверждённого маршрута', () => {
    const hit = pickInitialTemplate(entries, null, CONFIRMED);
    expect(hit?.scope).toBe('global');
  });

  it('F1: подтверждённый и предложение — разные шаблоны: берётся подтверждённый', () => {
    // Диагностическое предложение указывает fast-track (проектная область): подтверждённый
    // маршрут старше — открывается свой, а не чужой подбор.
    const fast: WorkflowTemplateEntry = {
      scope: 'project', projectId: 'p1',
      template: { id: 'fast-track', name: 'Быстрый путь', version: 1, stages: [st({ role: 'step' })] },
    };
    const hit = pickInitialTemplate([...entries, fast], { templateId: 'fast-track', scope: 'project', skipped: [] }, CONFIRMED);
    expect(hit?.template.id).toBe('full-cycle');
    expect(hit?.scope).toBe('global');
  });

  it('ни предложения, ни подтверждения — null: шаблон выбирает человек', () => {
    expect(pickInitialTemplate(entries, null, null)).toBeNull();
  });

  it('предложенного шаблона нет в каталоге — фолбэк на подтверждённый; нет и его — null', () => {
    const gone = { templateId: 'removed', scope: 'global' as const, skipped: [] };
    expect(pickInitialTemplate(entries, gone, CONFIRMED)?.template.id).toBe('full-cycle');
    expect(pickInitialTemplate(entries, gone, null)).toBeNull();
  });
});

describe('гонка «Подобрать маршрут» и «Подтвердить» (B3: фича + поколение)', () => {
  const proposal = { templateId: 'full-cycle', scope: 'global' as const, skipped: ['qa'], rationale: 'по описанию' };
  const answer = { proposal, confirmed: null };

  it('ответ своей фичи своего поколения применяется', () => {
    expect(applyRecommend({ featureId: 'f1', generation: 0 }, { featureId: 'f1', generation: 0 }, answer)).toBe(answer);
  });

  it('устаревший ответ recommend после смены featureId не применяется', () => {
    expect(applyRecommend({ featureId: 'f1', generation: 0 }, { featureId: 'f2', generation: 1 }, answer)).toBeNull();
  });

  it('поздний ответ после ручного confirm не применяется — ни предложение, ни авто-выбор', () => {
    // Человек подтвердил (поколение поднято 0→1); в полёте оставался подбор, его ответ несёт
    // авто-выбранный default-маршрут — решение человека старше (F1, конкурентность).
    const late = { proposal: null, confirmed: { ...CONFIRMED, source: 'default' } };
    expect(applyRecommend({ featureId: 'f1', generation: 0 }, { featureId: 'f1', generation: 1 }, late)).toBeNull();
    // Тот же приём к ответу подтверждения: чужая фича и устаревшее поколение — null.
    expect(applyConfirmed({ featureId: 'f1', generation: 1 }, { featureId: 'f2', generation: 1 }, CONFIRMED)).toBeNull();
    expect(applyConfirmed({ featureId: 'f1', generation: 0 }, { featureId: 'f1', generation: 1 }, CONFIRMED)).toBeNull();
  });
});

describe('ответ подтверждения как вид блока (Ф-2.15)', () => {
  it('ответ своей фичи применяется, поздний ответ другой — нет', () => {
    expect(applyConfirmed({ featureId: 'f1', generation: 0 }, { featureId: 'f1', generation: 0 }, CONFIRMED)).toBe(CONFIRMED);
    expect(applyConfirmed({ featureId: 'f1', generation: 0 }, { featureId: 'f2', generation: 0 }, CONFIRMED)).toBeNull();
  });

  it('пока ответа нет — прежний слепок; пришёл — вид на нём (и на новой версии)', () => {
    expect(shownConfirmed(CONFIRMED, null)).toBe(CONFIRMED);
    expect(shownConfirmed(null, null)).toBeNull();
    const v4 = { ...CONFIRMED, confirmedVersion: 4 };
    expect(shownConfirmed(CONFIRMED, v4)).toBe(v4);
  });
});

describe('routeBlockState / состояние блока маршрута (M4)', () => {
  const proposal = { templateId: 'full-cycle', scope: 'global' as const, skipped: [] };

  it('режим маршрута без предложения — none', () => {
    expect(routeBlockState(true, null, null)).toBe('none');
    expect(routeBlockState(true, undefined, undefined)).toBe('none');
  });

  it('есть предложение — proposal', () => {
    expect(routeBlockState(true, proposal, null)).toBe('proposal');
    // routeRequired false при живом предложении — предложение важнее.
    expect(routeBlockState(false, proposal, null)).toBe('proposal');
  });

  it('подтверждённый маршрут — confirmed при любых остальных аргументах', () => {
    expect(routeBlockState(true, null, CONFIRMED)).toBe('confirmed');
    expect(routeBlockState(false, proposal, CONFIRMED)).toBe('confirmed');
    expect(routeBlockState(undefined, undefined, CONFIRMED)).toBe('confirmed');
  });

  it('не режим маршрута (легаси: routeRequired нет/false) — null, блока нет', () => {
    expect(routeBlockState(undefined, null, null)).toBeNull();
    expect(routeBlockState(null, null, null)).toBeNull();
    expect(routeBlockState(false, null, null)).toBeNull();
  });
});

describe('confirmedLineText / сводка и «кто подтвердил» (M4, F03)', () => {
  // Тот же шаблон, но у снятого optional-'qa' есть title — по нему строка называет этап.
  const titledTemplate = baseTemplate({
    stages: baseTemplate().stages.map(s => (s.role === 'qa' ? { ...s, title: 'Проверка' } : s)),
  });

  it('старый DTO без source, autoConfirmed=true: прежний смысл — «выбрано моделью» (фолбэк)', () => {
    expect(confirmedLineText({ ...CONFIRMED, autoConfirmed: true }, titledTemplate))
      .toBe('Полный цикл v3 · снято: Проверка · выбрано моделью');
  });

  it('autoConfirmed не задан, снятых нет: «все этапы · подтверждено человеком»', () => {
    const noSkipped = { ...CONFIRMED, skipped: [] };
    expect(confirmedLineText(noSkipped, baseTemplate()))
      .toBe('Полный цикл v3 · все этапы · подтверждено человеком');
    // autoConfirmed=false — то же, что не задан.
    expect(confirmedLineText({ ...noSkipped, autoConfirmed: false }, baseTemplate()))
      .toBe('Полный цикл v3 · все этапы · подтверждено человеком');
  });

  it('B3: текст по source — model «выбрано моделью», default «по умолчанию», human «подтверждено человеком»', () => {
    expect(confirmedLineText({ ...CONFIRMED, source: 'model' }, baseTemplate()))
      .toBe('Полный цикл v3 · снято: qa · выбрано моделью');
    expect(confirmedLineText({ ...CONFIRMED, source: 'default', skipped: [] }, baseTemplate()))
      .toBe('Полный цикл v3 · все этапы · по умолчанию');
    expect(confirmedLineText({ ...CONFIRMED, source: 'human' }, baseTemplate()))
      .toBe('Полный цикл v3 · снято: qa · подтверждено человеком');
    // Незнакомая строка — фолбэк по autoConfirmed, не отказ и не пустой текст.
    expect(confirmedLineText({ ...CONFIRMED, source: 'что-то-новое', autoConfirmed: true }, baseTemplate()))
      .toBe('Полный цикл v3 · снято: qa · выбрано моделью');
  });

  it('шаблона нет: имя = templateId, имя снятого этапа = его id', () => {
    expect(confirmedLineText(CONFIRMED, null))
      .toBe('full-cycle v3 · снято: qa · подтверждено человеком');
  });

  it('этап без title — его id; несколько снятых — через «, » в порядке skipped', () => {
    const twoSkipped = { ...CONFIRMED, skipped: ['review', 'qa'] };
    expect(confirmedLineText(twoSkipped, baseTemplate()))
      .toBe('Полный цикл v3 · снято: review, qa · подтверждено человеком');
    // review с title, qa без — смешанная подпись.
    const reviewTitled = baseTemplate({
      stages: baseTemplate().stages.map(s => (s.role === 'review' ? { ...s, title: 'Ревью плана' } : s)),
    });
    expect(confirmedLineText({ ...twoSkipped, autoConfirmed: true }, reviewTitled))
      .toBe('Полный цикл v3 · снято: Ревью плана, qa · выбрано моделью');
  });
});

describe('B3: источник маршрута, бейдж «авто» и обоснование по источнику', () => {
  it('confirmationSourceOf: новое поле важнее; старые записи — фолбэк к autoConfirmed', () => {
    expect(confirmationSourceOf({ ...CONFIRMED, source: 'default' })).toBe('default');
    expect(confirmationSourceOf({ ...CONFIRMED, source: 'human' })).toBe('human');
    // source нет / пустой / незнакомый — тот же вывод, что комментирует бэк.
    expect(confirmationSourceOf({ ...CONFIRMED, autoConfirmed: true })).toBe('model');
    expect(confirmationSourceOf({ ...CONFIRMED, source: '', autoConfirmed: true })).toBe('model');
    expect(confirmationSourceOf({ ...CONFIRMED, source: 'новая-строка' })).toBe('human');
    expect(confirmationSourceOf(CONFIRMED)).toBe('human');
  });

  it('isAutoSelection: model/default — да, human и старый human — нет', () => {
    expect(isAutoSelection({ ...CONFIRMED, source: 'model' })).toBe(true);
    expect(isAutoSelection({ ...CONFIRMED, source: 'default' })).toBe(true);
    expect(isAutoSelection({ ...CONFIRMED, source: 'human' })).toBe(false);
    expect(isAutoSelection(CONFIRMED)).toBe(false);
    expect(isAutoSelection({ ...CONFIRMED, autoConfirmed: true })).toBe(true);
  });

  it('confirmedRationaleOf: model/human — rationale предложения; default — пустое', () => {
    const proposal = { templateId: 'other', scope: 'global' as const, skipped: [], rationale: 'по описанию фичи' };
    expect(confirmedRationaleOf({ ...CONFIRMED, rationale: 'из маршрута' }, proposal)).toBe('из маршрута');
    expect(confirmedRationaleOf(CONFIRMED, proposal)).toBe('по описанию фичи');
    // default: rationale сомнительного предложения к кодовому «Полному циклу» не относится.
    expect(confirmedRationaleOf({ ...CONFIRMED, source: 'default', rationale: 'из предложения' }, proposal)).toBe('');
    expect(confirmedRationaleOf({ ...CONFIRMED, source: 'default' }, proposal)).toBe('');
  });

  it('defaultExplainText — детерминированный, без данных предложения', () => {
    const t = defaultExplainText();
    expect(t).toContain('не дала пригодного предложения');
    expect(t).toContain('Полный цикл');
  });
});

describe('M6: источник agent, метка строки «Маршрут», срок мандата', () => {
  it('confirmationSourceOf: source=agent — известный источник, не автоподбор', () => {
    const r: ConfirmedRoute = { ...CONFIRMED, source: 'agent' };
    expect(confirmationSourceOf(r)).toBe('agent');
    // агентская смена по мандату — НЕ авто-выбор (autoConfirmed=false у записи бэка):
    expect(isAutoSelection(r)).toBe(false);
    expect(confirmedByText(r)).toBe('изменил агент');
    // человеческий источник агентом не считается:
    expect(isAutoSelection({ ...CONFIRMED, source: 'human' })).toBe(false);
  });

  it('confirmationSourceOf: агрегат epic.workflow (confirmationSource) читается — строка после агентской смены «изменил агент» (D1)', () => {
    // GET /api/tasks/features/{id} отдаёт epic.workflow как есть: источник в confirmationSource
    // (FeatureWorkflow.ConfirmationSource), а source даёт только GET /api/tasks/{id}/workflow.
    // У agent-записи бэка AutoConfirmed=false (TaskManager.cs:1484) — без этой ветки фолбэк
    // ронял раскрытый блок в «подтверждено человеком» при шапке «изменил агент» (QA 43fa6c1c).
    const r: ConfirmedRoute = { ...CONFIRMED, confirmationSource: 'agent' };
    expect(confirmationSourceOf(r)).toBe('agent');
    expect(confirmedByText(r)).toBe('изменил агент');
    expect(confirmedLineText(r, baseTemplate())).toContain('изменил агент');
    expect(confirmedLineText(r, baseTemplate())).not.toContain('подтверждено человеком');
    expect(isAutoSelection(r)).toBe(false);
    // model/default из агрегата читаются так же; при наличии обоих полей source приоритетнее.
    expect(confirmationSourceOf({ ...CONFIRMED, confirmationSource: 'default' })).toBe('default');
    expect(confirmationSourceOf({ ...CONFIRMED, source: 'human', confirmationSource: 'agent' })).toBe('human');
    // Незнакомая строка в агрегатном поле — тот же фолбэк, что и для source.
    expect(confirmationSourceOf({ ...CONFIRMED, confirmationSource: 'robot', autoConfirmed: true })).toBe('model');
  });

  it('confirmationSourceOf: неизвестный source → как human, без падения', () => {
    // Незнакомая строка (младший/старший сервер) — фолбэк, не отказ и не авто-выбор:
    expect(confirmationSourceOf({ ...CONFIRMED, source: 'robot', autoConfirmed: true })).toBe('model');
    expect(confirmationSourceOf({ ...CONFIRMED, source: 'robot' })).toBe('human');
    expect(isAutoSelection({ ...CONFIRMED, source: 'robot' })).toBe(false);
  });

  it('routeAgentBadgeText: заявка важнее «изменил агент»; без метки — null', () => {
    const pending = { state: 'pending' } as never;
    const agentChange = { source: 'agent' } as never;
    const humanChange = { source: 'human' } as never;
    expect(routeAgentBadgeText(pending, agentChange)).toBe('заявка агента');
    expect(routeAgentBadgeText(null, agentChange)).toBe('изменил агент');
    expect(routeAgentBadgeText(null, humanChange)).toBeNull();
    expect(routeAgentBadgeText(null, null)).toBeNull();
    // Решённая заявка (не pending) метки не даёт:
    expect(routeAgentBadgeText({ state: 'approved' } as never, null)).toBeNull();
  });

  it('lastChangeFromStore: журнал эпика — старые в начале, последняя в конце', () => {
    const old = { id: 'a', source: 'human' } as never;
    const latest = { id: 'b', source: 'agent' } as never;
    expect(lastChangeFromStore([old, latest])).toEqual(latest);
    expect(lastChangeFromStore([])).toBeNull();
    expect(lastChangeFromStore(null)).toBeNull();
  });

  it('mandateActive: active и не истёк — да; истёк/revoked/битая дата — нет', () => {
    const now = new Date('2026-12-12T12:00:00Z');
    const base = {
      id: 'm', issuedAt: '', issuedByUserId: 'u', baseFingerprint: '',
      allowedSkips: [], state: 'active',
    } as never;
    expect(mandateActive({ ...base, expiresAt: '2026-12-13T12:00:00Z' } as never, now)).toBe(true);
    // expired — производный: now > expiresAt.
    expect(mandateActive({ ...base, expiresAt: '2026-12-12T11:00:00Z' } as never, now)).toBe(false);
    expect(mandateActive({ ...base, state: 'revoked', expiresAt: '2026-12-13T12:00:00Z' } as never, now)).toBe(false);
    expect(mandateActive({ ...base, expiresAt: 'не-дата' } as never, now)).toBe(false);
    expect(mandateActive(null, now)).toBe(false);
  });
});
