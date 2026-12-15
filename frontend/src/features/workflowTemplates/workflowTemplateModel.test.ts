import { describe, it, expect, vi, beforeEach } from 'vitest';

// Тесты модели редактора шаблонов (feature-workflows, C1a). Случаи — зеркало
// backend/ClaudeHomeServer.Tasks.Tests/WorkflowRulesTests.cs: фронт не должен противоречить
// серверу ни в клампе, ни в белых списках, ни в несъёмных ролях.
// Часть api (разбор 409) мокает настоящий lib/offline — та же схема, что
// features/files/__tests__/apiFilesConflict.test.ts; живёт в этом файле, потому что
// список файлов C1a — четыре, тест домена стоит рядом с его моделью.

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
// request() мокаем: тест задаёт поведение сервера. Остальное — настоящее.
vi.mock('../../lib/offline', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/offline')>();
  return { ...orig, request };
});

import {
  NON_SKIPPABLE,
  SINGLE_ROLES,
  STAGE_ROLES,
  TITLE_LIMIT,
  isNonSkippable,
  reportOutcomeKeys,
  setPresence,
  stageErrors,
  titleRequired,
} from './workflowTemplateModel';
import { workflowTemplatesApi } from './api';
import { canSave } from './workflowEditorLogic';
import type { WorkflowStage, WorkflowTemplate } from './types';

beforeEach(() => {
  request.mockReset();
});

const stage = (over: Partial<WorkflowStage> = {}): WorkflowStage => ({
  role: 'step',
  presence: 'on',
  ...over,
});

const tpl = (stages: WorkflowStage[], over: Partial<WorkflowTemplate> = {}): WorkflowTemplate => ({
  id: 't1',
  name: 'Тестовый шаблон',
  version: 1,
  stages,
  ...over,
});

describe('порог молчания (И3): вне [5..240] — ошибка, а не молчаливый кламп', () => {
  const err = (n: number | null | undefined) =>
    stageErrors(tpl([{ role: 'plan', presence: 'on', stallMinutes: n }])).filter(e => e.includes('От 5 до 240 минут'));

  it('null/undefined и границы 5, 60, 240 — без ошибки', () => {
    for (const n of [null, undefined, 5, 60, 240]) expect(err(n)).toEqual([]);
  });

  it('0, 1..4, 241, отрицательное, NaN, Infinity — «От 5 до 240 минут» с меткой этапа', () => {
    for (const n of [0, 1, 4, 241, 999, -5, NaN, Infinity]) {
      expect(err(n)).toEqual(['этап «plan»: От 5 до 240 минут']);
    }
  });
});

describe('setPresence — несъёмная роль не снимается', () => {
  // Мутация «снять проверку isNonSkippable в setPresence» красит ровно этот случай (c2).
  it.each([
    ['step', 'off'],
    ['step', 'optional'],
    ['merge', 'off'],
    ['merge', 'optional'],
    ['final', 'off'],
    ['final', 'optional'],
  ] as const)('несъёмная %s: Presence «%s» → шаблон без изменений', (role, presence) => {
    const t = tpl([stage({ role, presence: 'on' })]);
    const r = setPresence(t, role, presence);
    expect(r).toBe(t); // тот же объект: отказ, а не «тихая правка»
    expect(r.stages[0].presence).toBe('on');
  });

  it('несъёмную роль можно выставить в on (явного запрета нет)', () => {
    const t = tpl([stage({ role: 'merge', presence: 'on' })]);
    const r = setPresence(t, 'merge', 'on');
    expect(r.stages[0].presence).toBe('on');
  });

  it('съёмный этап: optional→off и on→optional применяются; исходный шаблон не тронут (несущность)', () => {
    const t = tpl([
      stage({ role: 'design', presence: 'on' }),
      stage({ role: 'qa', presence: 'optional' }),
    ]);
    const offQa = setPresence(t, 'qa', 'off');
    expect(offQa.stages[1].presence).toBe('off');
    const optDesign = setPresence(t, 'design', 'optional');
    expect(optDesign.stages[0].presence).toBe('optional');
    // оригинал — без изменений: копия, а не мутация (состояние редактора в React)
    expect(t.stages[0].presence).toBe('on');
    expect(t.stages[1].presence).toBe('optional');
  });

  it('роли нет в шаблоне — без изменений: ставить некуда', () => {
    const t = tpl([stage({ role: 'plan' })]);
    expect(setPresence(t, 'qa', 'off')).toBe(t);
  });

  it('белый список несъёмных — step/merge/final (временная final, вопрос 1 Андрею)', () => {
    expect([...NON_SKIPPABLE]).toEqual(['step', 'merge', 'final']);
    expect(isNonSkippable('final')).toBe(true);
    expect(isNonSkippable('qa')).toBe(false);
    // роли этапов — закрытый набор TaskRoles без feature/rework/consult (разрез §0.3);
    // interview (разрез d605d245 §1.1) — осознанное расширение набора
    expect([...STAGE_ROLES]).toEqual(['cut', 'design', 'plan', 'step', 'review', 'qa', 'final', 'merge', 'interview']);
    // одиночные роли — тот же список, что WorkflowRules.SingleRoles на бэке (разрез 2 §1.6);
    // interview тоже одиночный: интервью у фичи одно
    expect([...SINGLE_ROLES]).toEqual(['cut', 'final', 'merge', 'interview']);
  });
});

// Интерактивные этапы (разрез d605d245 §2.1): зеркало WorkflowRules.Validate —
// Show/Approval/Executor только у interview|plan|design, Approval=true требует Show=true,
// неизвестный Executor — ошибка с меткой этапа.
describe('интерактивные этапы: Show/Approval/Executor (зеркало WorkflowRules)', () => {
  it('атрибуты у роли вне белого списка — ошибка с адресной меткой', () => {
    const e = stageErrors(tpl([stage({ role: 'step', show: true })]));
    expect(e).toEqual(['этап «step»: Show/Approval/Executor задаются только у этапов interview|plan|design.']);
    expect(stageErrors(tpl([stage({ role: 'qa', approval: false })])).some(x => x.includes('Show/Approval/Executor'))).toBe(true);
    expect(stageErrors(tpl([stage({ role: 'qa', executor: 'staff' })])).some(x => x.includes('Show/Approval/Executor'))).toBe(true);
  });

  it('атрибуты у interview/plan/design — валидны', () => {
    expect(stageErrors(tpl([
      stage({ role: 'interview', presence: 'optional', show: true, approval: false }),
      stage({ role: 'plan', show: true, approval: true, executor: 'staff' }),
      stage({ role: 'design', executor: 'task' }),
    ]))).toEqual([]);
  });

  it('Approval=true при Show=false — отказ (тот же текст, что у сервера)', () => {
    const e = stageErrors(tpl([stage({ role: 'plan', show: false, approval: true })]));
    expect(e).toEqual(['этап «plan»: Approval=true требует Show=true («Показать» включено автоматически).']);
  });

  it('неизвестный Executor — отказ со списком допустимых; staff/task — валидны', () => {
    const e = stageErrors(tpl([stage({ role: 'plan', executor: 'robot' as never })]));
    expect(e).toEqual(['этап «plan»: неизвестный Executor «robot». Допустимы: staff, task.']);
    expect(stageErrors(tpl([stage({ role: 'plan', executor: 'task' })]))).toEqual([]);
  });

  it('дубль interview — отказ «одиночная» (интервью у фичи одно)', () => {
    const e = stageErrors(tpl([stage({ role: 'interview' }), stage({ role: 'interview', id: 'iv2' })]));
    expect(e).toHaveLength(1);
    expect(e[0]).toContain('одиночная');
  });

  it('null-атрибуты не считаются заданными: роль вне белого списка без полей — валидна', () => {
    expect(stageErrors(tpl([stage({ role: 'step', show: null, approval: null, executor: null })]))).toEqual([]);
  });
});

// Round-trip полей интерактивных этапов через сохранение (F-A, пункт 1): поля, которые
// пришли от сервера, уходят обратно как есть; поля, которых в ответе нет, в тело не
// попадают — «ответ без полей — переключателей нет, поля не отправляются».
describe('round-trip show/approval/executor/interview через saveTemplate', () => {
  type ReqOpts = { method?: string; body?: string };

  it('поля есть — сохраняются дословно (включая этап interview)', async () => {
    request.mockResolvedValue(undefined);
    const t = tpl([
      stage({ role: 'interview', presence: 'optional', show: true, approval: false }),
      stage({ role: 'plan', show: true, approval: true, executor: 'task' }),
    ], { version: 3 });
    await workflowTemplatesApi.saveTemplate(t);
    const body = JSON.parse((request.mock.calls[0]![1] as ReqOpts).body!);
    expect(body.stages[0]).toMatchObject({ role: 'interview', presence: 'optional', show: true, approval: false });
    expect(body.stages[1]).toMatchObject({ role: 'plan', show: true, approval: true, executor: 'task' });
  });

  it('поля нет (старый ответ сервера) — ключей show/approval/executor в теле нет', async () => {
    request.mockResolvedValue(undefined);
    // Этап собран как его отдаёт старый сервер: ни одного из новых полей.
    const t = tpl([{ role: 'plan', presence: 'on' }], { version: 1 });
    await workflowTemplatesApi.saveTemplate(t);
    const body = JSON.parse((request.mock.calls[0]![1] as ReqOpts).body!);
    expect(Object.keys(body.stages[0])).not.toContain('show');
    expect(Object.keys(body.stages[0])).not.toContain('approval');
    expect(Object.keys(body.stages[0])).not.toContain('executor');
  });

  // Фича 446f75cc: сохранение и повторное открытие сохраняют оба разных текста —
  // тело PUT несёт prompt и onReportPrompt независимо друг от друга.
  it('prompt и onReportPrompt round-trip: оба разных текста уходят в тело (после normalizeForSave)', async () => {
    request.mockResolvedValue(undefined);
    const { normalizeForSave } = await import('./workflowEditorLogic');
    const t = tpl([stage({ role: 'step', prompt: 'исполнителю', onReportPrompt: 'оркестратору' })], { version: 2 });
    await workflowTemplatesApi.saveTemplate(normalizeForSave(t));
    const body = JSON.parse((request.mock.calls[0]![1] as ReqOpts).body!);
    expect(body.stages[0]).toMatchObject({ prompt: 'исполнителю', onReportPrompt: 'оркестратору' });
    // очистка подсказки → null: поле в тело уходит пустым, соседний prompt цел
    const cleared = tpl([stage({ role: 'step', prompt: 'исполнителю', onReportPrompt: '   ' })], { version: 2 });
    await workflowTemplatesApi.saveTemplate(normalizeForSave(cleared));
    const body2 = JSON.parse((request.mock.calls[1]![1] as ReqOpts).body!);
    expect(body2.stages[0]).toMatchObject({ prompt: 'исполнителю', onReportPrompt: null });
  });
});

describe('stageErrors — подсказки до отправки (зеркало WorkflowRules.Validate)', () => {
  it('пустой список и валидный шаблон — без ошибок', () => {
    expect(stageErrors(tpl([]))).toEqual([]);
    expect(stageErrors(tpl([
      stage({ role: 'cut', presence: 'optional' }),
      stage({ role: 'step', presence: 'on', prompt: 'текст', stallMinutes: 30, stallPolicy: 'nudge-alert' }),
      stage({ role: 'review', presence: 'optional', specialty: 'reviewer' }),
      stage({ role: 'merge', presence: 'on' }),
    ]))).toEqual([]);
  });

  it('неизвестная роль и дубль одиночной роли — каждая названа; метка неизвестной — по номеру', () => {
    const e = stageErrors(tpl([
      stage({ role: 'deploy' }),
      stage({ role: 'merge' }),
      stage({ role: 'merge' }),
    ]));
    expect(e.some(x => x.includes('этап #1') && x.includes('неизвестная роль этапа «deploy»'))).toBe(true);
    expect(e.some(x => x.includes('этап «merge»') && x.includes('роль «merge» одиночная'))).toBe(true);
  });

  // Зеркало бэка (WorkflowRulesTests.ПовторяемаяРольСРазнымиId_Допустима): повтор не-одиночной
  // роли легален (дублем на бэке считается id, не роль) — редактор не подсвечивает валидный
  // шаблон красным до отправки (дефект: был отказ на паре qa).
  it.each(['design', 'plan', 'step', 'review', 'qa'])('повтор не-одиночной роли %s — не ошибка', (role) => {
    expect(stageErrors(tpl([stage({ role }), stage({ role })]))).toEqual([]);
  });

  // Зеркало бэка (WorkflowRulesTests.ОдиночнаяРольДваждыСРазнымиId_Ошибка): cut/final/merge —
  // по одному на маршрут, повтор назван явно («одиночная»).
  it.each(['cut', 'final', 'merge'])('дубль одиночной роли %s — отказ с текстом про одиночность', (role) => {
    const e = stageErrors(tpl([stage({ role }), stage({ role })]));
    expect(e).toHaveLength(1);
    expect(e[0]).toContain('одиночная');
    expect(e[0]).toContain(role);
  });

  it('несъёмная роль в off/optional — отказ (тот же, что у сервера)', () => {
    const e = stageErrors(tpl([stage({ role: 'final', presence: 'off' })]));
    expect(e.some(x => x.includes('этап «final»') && x.includes('роль несъёмная'))).toBe(true);
  });

  it('неизвестное Presence — отказ со списком допустимых', () => {
    const e = stageErrors(tpl([stage({ role: 'qa', presence: 'maybe' })]));
    expect(e.some(x => x.includes('неизвестное Presence «maybe»'))).toBe(true);
  });

  it('Specialty и PersonaId взаимоисключающи; specialty=none с personaId — нет конфликта', () => {
    const both = stageErrors(tpl([stage({ role: 'step', specialty: 'tester', personaId: 'p1' })]));
    expect(both.some(x => x.includes('взаимоисключающи'))).toBe(true);
    const nonePlus = stageErrors(tpl([stage({ role: 'step', specialty: 'none', personaId: 'p1' })]));
    expect(nonePlus).toEqual([]);
  });

  it('промпт длиннее 4000 — отказ; ровно 4000 — нет', () => {
    expect(stageErrors(tpl([stage({ role: 'step', prompt: 'а'.repeat(4001) })]))
      .some(x => x.includes('длиннее 4000'))).toBe(true);
    expect(stageErrors(tpl([stage({ role: 'step', prompt: 'а'.repeat(4000) })]))).toEqual([]);
  });

  it('ячейка матрицы tier:* — отказ (зеркало ModelCellRules); id модели и preset:* — валидны', () => {
    const e = stageErrors(tpl([stage({ role: 'step', tierStrong: 'tier:strong' })]));
    expect(e.some(x => x.includes('в ячейке уровня не может быть tier:*'))).toBe(true);
    expect(stageErrors(tpl([stage({ role: 'step', tierMedium: 'model-1', tierWeak: 'preset:p1' })]))).toEqual([]);
  });

  // Зеркало бэка (WorkflowRules.cs:153): длина имени после обрезки, лимит TitleLimit=40.
  it('имя этапа длиннее 40 — отказ; ровно 40 и крающие пробелы внутри 40 — нет', () => {
    expect(TITLE_LIMIT).toBe(40);
    expect(stageErrors(tpl([stage({ role: 'step', title: 'а'.repeat(41) })]))
      .some(x => x.includes('имя этапа длиннее 40'))).toBe(true);
    expect(stageErrors(tpl([stage({ role: 'step', title: 'а'.repeat(40) })]))).toEqual([]);
    expect(stageErrors(tpl([stage({ role: 'step', title: `  ${'а'.repeat(40)}  ` })]))).toEqual([]);
    expect(stageErrors(tpl([stage({ role: 'step', title: null })]))).toEqual([]);
  });

  it('неизвестная политика простоя — отказ; пустая/известная — нет', () => {
    expect(stageErrors(tpl([stage({ role: 'step', stallPolicy: 'shout' })]))
      .some(x => x.includes('неизвестная политика простоя'))).toBe(true);
    expect(stageErrors(tpl([stage({ role: 'step', stallPolicy: 'stop-alert' })]))).toEqual([]);
    expect(stageErrors(tpl([stage({ role: 'step', stallPolicy: null })]))).toEqual([]);
  });

  it('контракт «все ошибки, не первая»: две ошибки в одном этапе — обе в списке', () => {
    const e = stageErrors(tpl([stage({ role: 'merge', presence: 'off', stallPolicy: 'shout' })]));
    expect(e.filter(x => x.includes('этап «merge»')).length).toBe(2);
  });

  it('null-шаблон, не-массив stages, null-этап — ошибка в списке, а не исключение', () => {
    expect(stageErrors(null).length).toBe(1);
    expect(stageErrors(undefined).length).toBe(1);
    const broken = { id: 't', name: '', version: 0, stages: null as unknown as WorkflowStage[] };
    expect(stageErrors(broken).some(x => x.includes('список этапов не задан'))).toBe(true);
    expect(stageErrors(tpl([null as unknown as WorkflowStage]))
      .some(x => x.includes('этап #1: пустая запись'))).toBe(true);
  });
});

// Подсказка поля «Имя этапа»: тот же критерий группы, что ValidateTitleGroups на бэке
// (WorkflowRules.cs:191-221) — роль+линия, только известные роли, группа от двух этапов.
describe('titleRequired — имя обязательно этапу группы (Role, Lane)', () => {
  const qaPair = (): WorkflowStage[] => [
    { role: 'qa', presence: 'optional', id: 'qa-plan', after: ['design'] },
    { role: 'qa', presence: 'optional', id: 'qa', after: ['review', 'qa-plan'] },
  ];

  it('два этапа одной роли (qa-plan и qa): имя требуется каждому', () => {
    expect(titleRequired(qaPair(), 0)).toBe(true);
    expect(titleRequired(qaPair(), 1)).toBe(true);
  });

  it('одиночный этап своей роли — имя не требуется', () => {
    expect(titleRequired([stage({ role: 'qa', id: 'qa' })], 0)).toBe(false);
  });

  it('этапы step разных линий — не группа: имена не требуются; одной линии — требуются', () => {
    const diffLanes = [
      stage({ role: 'step', id: 'step-back', lane: 'back' }),
      stage({ role: 'step', id: 'step-front', lane: 'front' }),
    ];
    expect(titleRequired(diffLanes, 0)).toBe(false);
    expect(titleRequired(diffLanes, 1)).toBe(false);
    const sameLane = [
      stage({ role: 'step', id: 'step-a', lane: 'back' }),
      stage({ role: 'step', id: 'step-b', lane: 'back' }),
    ];
    expect(titleRequired(sameLane, 0)).toBe(true);
    expect(titleRequired(sameLane, 1)).toBe(true);
  });

  it('роль вне белого списка группы не даёт; индекса нет — false', () => {
    const withUnknown = [stage({ role: 'deploy' }), stage({ role: 'deploy' })];
    expect(titleRequired(withUnknown, 0)).toBe(false);
    expect(titleRequired([stage({ role: 'qa' })], 5)).toBe(false);
  });

  it('роль и линия триммятся перед сравнением (тот же Normalize, что на бэке)', () => {
    const padded = [
      stage({ role: ' qa ', id: 'qa-a' }),
      stage({ role: 'qa', id: 'qa-b' }),
    ];
    expect(titleRequired(padded, 0)).toBe(true);
  });
});

describe('api — отказ различим по коду (Контракт конкурентности C1a)', () => {
  type ReqOpts = { method?: string; body?: string; signal?: AbortSignal };

  it('409 на saveTemplate (правка устаревшей версии) — ошибка request() как есть, status 409', async () => {
    request.mockRejectedValue(Object.assign(new Error('Версия шаблона устарела.'), {
      status: 409,
      body: { error: 'Версия шаблона устарела.' },
    }));

    const err = await workflowTemplatesApi
      .saveTemplate(tpl([stage({ role: 'step' })], { version: 3 }))
      .catch(e => e);
    expect(err.status).toBe(409);
    expect((err as Error).message).toBe('Версия шаблона устарела.');
  });

  it('правка (version>0) — PUT по id с expectedVersion; создание (version 0) — POST', async () => {
    request.mockResolvedValue(tpl([stage({ role: 'step' })], { version: 4 }));

    await workflowTemplatesApi.saveTemplate(tpl([stage({ role: 'step' })], { version: 3 }));
    const [urlPut, optsPut] = request.mock.calls[0] as [string, ReqOpts];
    expect(urlPut).toBe('/workflow-templates/t1');
    expect(optsPut.method).toBe('PUT');
    expect(JSON.parse(optsPut.body!).expectedVersion).toBe(3);

    request.mockResolvedValue(tpl([stage({ role: 'step' })], { version: 1 }));
    await workflowTemplatesApi.saveTemplate(tpl([stage({ role: 'step' })], { version: 0 }));
    const [urlPost, optsPost] = request.mock.calls[1] as [string, ReqOpts];
    expect(urlPost).toBe('/workflow-templates');
    expect(optsPost.method).toBe('POST');
    // expectedVersion: 0 — «существующего id быть не должно»: он даст 409, а не тихую перезапись
    expect(JSON.parse(optsPost.body!).expectedVersion).toBe(0);
  });

  it('область — наличием projectId: list/delete несут его параметром, reset — нет', async () => {
    request.mockResolvedValue([]);
    await workflowTemplatesApi.listTemplates('p1');
    expect(request.mock.calls[0][0]).toBe('/workflow-templates?projectId=p1');
    await workflowTemplatesApi.listTemplates();
    expect(request.mock.calls[1][0]).toBe('/workflow-templates');

    request.mockResolvedValue(undefined);
    await workflowTemplatesApi.deleteTemplate('t1', 'p1');
    expect(request.mock.calls[2][0]).toBe('/workflow-templates/t1?projectId=p1');
    expect((request.mock.calls[2][1] as ReqOpts).method).toBe('DELETE');

    request.mockResolvedValue(tpl([]));
    await workflowTemplatesApi.resetBuiltIn('builtin-full-cycle');
    expect(request.mock.calls[3][0]).toBe('/workflow-templates/builtin-full-cycle/reset');
    expect((request.mock.calls[3][1] as ReqOpts).method).toBe('POST');
  });

  it('обёртки B4b: confirm — POST с телом человека; recommend — POST с сигналом отмены', async () => {
    request.mockResolvedValue(undefined);
    await workflowTemplatesApi.confirmWorkflow('e1', {
      templateId: 't1',
      scope: 'project',
      skipped: ['design'],
    });
    const [urlC, optsC] = request.mock.calls[0] as [string, ReqOpts];
    expect(urlC).toBe('/tasks/e1/workflow/confirm');
    expect(optsC.method).toBe('POST');
    expect(JSON.parse(optsC.body!)).toEqual({ templateId: 't1', scope: 'project', skipped: ['design'] });

    const ctrl = new AbortController();
    // Ответ — в реальной форме ручки: обёртка { proposal } (TaskWorkflowController.Recommend).
    request.mockResolvedValue({ proposal: { templateId: 't1', scope: 'global', skipped: [] } });
    await workflowTemplatesApi.recommendWorkflow('e1', ctrl.signal);
    const [urlR, optsR] = request.mock.calls[1] as [string, ReqOpts];
    expect(urlR).toBe('/tasks/e1/workflow/recommend');
    expect(optsR.method).toBe('POST');
    expect(optsR.signal).toBe(ctrl.signal);
  });

  it('recommend разворачивает обёртку на границе в RecommendAnswer: P → {proposal:P, confirmed:null}', async () => {
    // Дефект приёмки QA (сценарий 4б): фронт клал обёртку в состояние как предложение —
    // блок показывал «Предложение модели» без шаблона. Разворот — только здесь, в api.
    const proposed = { templateId: 't1', scope: 'global' as const, skipped: ['design'], rationale: 'по описанию' };
    request.mockResolvedValue({ proposal: proposed });
    expect(await workflowTemplatesApi.recommendWorkflow('e1')).toEqual({ proposal: proposed, confirmed: null });
    request.mockResolvedValue({ proposal: null });
    expect(await workflowTemplatesApi.recommendWorkflow('e1')).toEqual({ proposal: null, confirmed: null });
  });

  it('recommend: state=none никогда не становится предложением, но confirmed ответа сохраняется (B3)', async () => {
    // B3 (WorkflowState на бэке): {state:'none'} + авто-выбранный default-маршрут — предложение
    // отбрасывается, доезжает состояние: вызывающий применит confirmed.
    const confirmed = { templateId: 'builtin-full-cycle', scope: 'global' as const, stages: [], skipped: [], confirmedVersion: 2, source: 'default' };
    request.mockResolvedValue({ proposal: { state: 'none', reason: 'invalid' }, confirmed });
    expect(await workflowTemplatesApi.recommendWorkflow('e1')).toEqual({ proposal: null, confirmed });
    const proposed = { state: 'proposed' as const, templateId: 'x', scope: 'global' as const, skipped: [] };
    request.mockResolvedValue({ proposal: proposed });
    expect(await workflowTemplatesApi.recommendWorkflow('e1')).toEqual({ proposal: proposed, confirmed: null });
  });

  it('confirm разворачивает обёртку { confirmed }: записанный маршрут наружу, без тела — null (Ф-2.15)', async () => {
    // Тот же приём, что у recommend: вызывающий (блок подтверждения) должен видеть версию,
    // которую записал сервер, сразу после подтверждения, а не ждать штатный task_changed.
    const written = { templateId: 't1', scope: 'project', skipped: ['design'], confirmedVersion: 3, confirmedByUser: true };
    request.mockResolvedValue({ confirmed: written });
    expect(await workflowTemplatesApi.confirmWorkflow('e1', { templateId: 't1', scope: 'project', skipped: ['design'] })).toBe(written);
    request.mockResolvedValue(undefined);
    expect(await workflowTemplatesApi.confirmWorkflow('e1', { templateId: 't1', scope: 'project', skipped: [] })).toBeNull();
    request.mockResolvedValue({ confirmed: null });
    expect(await workflowTemplatesApi.confirmWorkflow('e1', { templateId: 't1', scope: 'project', skipped: [] })).toBeNull();
  });
});

describe('Р-Ф-2.39: адресная метка этапа в ошибках', () => {
  const longPrompt = 'x'.repeat(4001);

  it('Title задан — метка по Title', () => {
    const e = stageErrors(tpl([stage({ role: 'step', title: 'Бэк', prompt: longPrompt })]));
    expect(e[0]).toMatch(/^этап «Бэк»: /);
  });

  it('Title нет, роль одна — метка по роли', () => {
    const e = stageErrors(tpl([stage({ role: 'plan', prompt: longPrompt })]));
    expect(e[0]).toMatch(/^этап «plan»: /);
  });

  it('две роли qa без Title — «роль (id)», метки различаются', () => {
    const e = stageErrors(tpl([
      stage({ role: 'qa', id: 'qa-a', prompt: longPrompt }),
      stage({ role: 'qa', id: 'qa-b', prompt: longPrompt }),
    ]));
    expect(e).toHaveLength(2);
    expect(e[0]).toMatch(/^этап «qa» \(qa-a\): /);
    expect(e[1]).toMatch(/^этап «qa» \(qa-b\): /);
  });

  it('повтор роли, но у этапа есть Title — Title без id', () => {
    const e = stageErrors(tpl([
      stage({ role: 'qa', id: 'qa-a', title: 'Приёмка', prompt: longPrompt }),
      stage({ role: 'qa', id: 'qa-b', prompt: longPrompt }),
    ]));
    expect(e[0]).toMatch(/^этап «Приёмка»: /);
    expect(e[1]).toMatch(/^этап «qa» \(qa-b\): /);
  });
});

// Подсказка оркестратору после доклада (фича 446f75cc): лимит 600 после обрезки краёв —
// зеркала серверного WorkflowRules.OnReportPromptLimit (шаг back) и счётчика поля.
describe('подсказка оркестратору: лимит 600 (длина после trim)', () => {
  it('600 допустимо, в том числе с краевыми пробелами; 601 — ошибка с адресной меткой', () => {
    expect(stageErrors(tpl([stage({ role: 'step', onReportPrompt: 'а'.repeat(600) })]))).toEqual([]);
    expect(stageErrors(tpl([stage({ role: 'step', onReportPrompt: `  ${'а'.repeat(600)}  ` })]))).toEqual([]);
    expect(stageErrors(tpl([stage({ role: 'step', onReportPrompt: 'а'.repeat(601) })])))
      .toEqual(['этап «step»: текст подсказки оркестратору длиннее 600 символов']);
  });

  it('null, undefined, пустая строка и строка из пробелов — «поле не задано», без ошибки', () => {
    for (const v of [null, undefined, '', '   ', '\n\t ']) {
      expect(stageErrors(tpl([stage({ role: 'step', onReportPrompt: v as string | null })]))).toEqual([]);
    }
  });

  it('ошибка привязана к этапу так же, как ошибка промпта (Title, повтор роли)', () => {
    const long = 'а'.repeat(601);
    expect(stageErrors(tpl([stage({ role: 'step', title: 'Фронт', onReportPrompt: long })]))[0])
      .toMatch(/^этап «Фронт»: текст подсказки оркестратору/);
    const e = stageErrors(tpl([
      stage({ role: 'qa', id: 'qa-a', onReportPrompt: long }),
      stage({ role: 'qa', id: 'qa-b', onReportPrompt: long }),
    ]));
    expect(e.map(x => x.split(':')[0])).toEqual(['этап «qa» (qa-a)', 'этап «qa» (qa-b)']);
  });

  it('601 блокирует сохранение (canSave), 600 — нет', () => {
    const t = (v: string) => tpl([stage({ role: 'step', onReportPrompt: v })]);
    expect(canSave(t('а'.repeat(601)))).toBe(false);
    expect(canSave(t('а'.repeat(600)))).toBe(true);
  });
});

// Варианты реакции по исходам доклада (фича 446f75cc, F1): таблица ключей контракта v1 §2
// и ошибки словаря с названием варианта. Истина при этом — серверный валидатор
// (WorkflowRules в другом дереве): stageErrors показывает картину ДО отправки.
describe('варианты по исходам доклада (контракт v1 §2, §4)', () => {
  // Мутация «переставить accepted и returned в таблице» красит ровно этот тест (c1).
  it('reportOutcomeKeys — таблица контракта', () => {
    // step, все линии: сдача и сдача доработки (исправление — не исходная сдача).
    expect(reportOutcomeKeys('step')).toEqual(['done', 'rework_done']);
    expect(reportOutcomeKeys(' step ')).toEqual(['done', 'rework_done']); // trim, как на бэке
    // review-поиск (NoVerdict=true): единственный ключ, даже если список пуст.
    expect(reportOutcomeKeys('review', true)).toEqual(['search']);
    // review с вердиктом (NoVerdict false или не задан): четыре ключа вердикта.
    const verdict = ['accepted', 'accepted_with_remarks', 'returned', 'no_verdict'];
    expect(reportOutcomeKeys('review')).toEqual(verdict);
    expect(reportOutcomeKeys('review', null)).toEqual(verdict);
    expect(reportOutcomeKeys('review', false)).toEqual(verdict);
    // qa (включая qa-plan — это роль qa) и final: те же четыре.
    expect(reportOutcomeKeys('qa')).toEqual(verdict);
    expect(reportOutcomeKeys('final')).toEqual(verdict);
    // cut, design, plan, interview, merge: ключей нет — любой ключ → 400.
    for (const role of ['cut', 'design', 'plan', 'interview', 'merge']) {
      expect(reportOutcomeKeys(role)).toEqual([]);
    }
  });

  it('stageErrors — ошибка варианта с названием', () => {
    const errs = (over: Partial<WorkflowStage>) =>
      stageErrors(tpl([stage({ role: 'step', ...over })]));
    // Неизвестный ключ — имя «варианта» сам ключ.
    expect(errs({ onReportPromptsByOutcome: { foo: 'текст' } }))
      .toContain('этап «step»: неизвестный исход «foo» в вариантах по исходам.');
    // Ключ не для роли (accepted — ключ вердикта, не step): ошибка с названием варианта.
    expect(errs({ onReportPromptsByOutcome: { accepted: 'принято' } }))
      .toContain('этап «step»: исход «Принято» не настраивается для этапа роли «step».');
    // 601 после trim — ошибка с названием варианта; 600 — без ошибки.
    expect(errs({ onReportPromptsByOutcome: { done: `  ${'а'.repeat(601)}  ` } }))
      .toContain('этап «step»: исход «Сдан шаг» — текст подсказки длиннее 600 символов');
    expect(errs({ onReportPromptsByOutcome: { done: 'а'.repeat(600) } })).toEqual([]);
    // NoVerdict у не-review — текст тот же, что у серверного валидатора.
    expect(stageErrors(tpl([stage({ role: 'qa', presence: 'on', noVerdict: true })])))
      .toContain('этап «qa»: NoVerdict задаётся только у этапа review.');
    // Допустимые словари молчат: review с вердиктом, review-поиск, step.
    expect(stageErrors(tpl([stage({ role: 'review', presence: 'on',
      onReportPromptsByOutcome: { accepted: 'принято', returned: 'верни' } })]))).toEqual([]);
    expect(stageErrors(tpl([stage({ role: 'review', presence: 'on', noVerdict: true,
      onReportPromptsByOutcome: { search: 'поиск завершён' } })]))).toEqual([]);
    expect(stageErrors(tpl([stage({ role: 'step', presence: 'on',
      onReportPromptsByOutcome: { done: 'сдан', rework_done: 'доработка' } })]))).toEqual([]);
    // Ключ вердикта у этапа поиска — не для режима: ошибка с названием варианта.
    expect(stageErrors(tpl([stage({ role: 'review', presence: 'on', noVerdict: true,
      onReportPromptsByOutcome: { accepted: 'принято' } })])))
      .toContain('этап «review»: исход «Принято» не настраивается для этапа роли «review».');
  });
});
