import { describe, expect, it, vi } from 'vitest';
import {
  CONFLICT_MESSAGE, blankTemplate, classifySaveError, forkToProject, listOrNull, parseList,
  saveGuarded, templateSnapshot, normalizeForSave, presenceEditable, showWriteButton,
  canWriteProjectTemplates, splitEntries, toolbarSubtitle, conflictTitle, errorsHeading, errorSummaryItems, entryMetaMap, pluralRu, newTemplateDraft, takeComposition, saveAsNew, discardChanges, canSave, failureAfterEdit, itemMetaLine, draftMetaLine,
} from './workflowEditorLogic';
import { STAGE_ROLES } from './workflowTemplateModel';
import { buildPreviewRequest, createReportHintPreviewRunner } from './reportHintPreview';
import type { WorkflowTemplate } from './types';

const tpl = (over: Partial<WorkflowTemplate> = {}): WorkflowTemplate => ({
  id: 'builtin-full-cycle', name: 'Полный цикл', version: 3, builtInKey: 'full-cycle',
  stages: [{ role: 'step', presence: 'on', prompt: 'x' }], ...over,
});

describe('parseList / listOrNull', () => {
  it('режет по запятой, убирает пустые и повторы', () => {
    expect(parseList(' tasks, web ,, tasks')).toEqual(['tasks', 'web']);
  });
  it('пустой список — null (без сужения)', () => {
    expect(listOrNull([])).toBeNull();
    expect(listOrNull(['a'])).toEqual(['a']);
  });
});

describe('blankTemplate / forkToProject', () => {
  it('новый шаблон — все роли маршрута, version 0, id пустой', () => {
    const t = blankTemplate();
    expect(t.version).toBe(0);
    expect(t.id).toBe('');
    expect(t.stages.map(s => s.role)).toEqual([...STAGE_ROLES]);
  });
  it('копия в проект: basedOn на версию оригинала, version 0, не встроенный, этапы не общие', () => {
    const g = tpl();
    const p = forkToProject(g);
    expect(p.basedOn).toEqual({ templateId: 'builtin-full-cycle', version: 3 });
    expect(p.version).toBe(0);
    expect(p.id).toBe('');
    expect(p.builtInKey).toBeNull();
    p.stages[0].prompt = 'изменено';
    expect(g.stages[0].prompt).toBe('x');
  });
  // Дефект G7: копия обязана нести имена этапов — без них «Создать проектный» терял Title,
  // и в копии были бы две неотличимые «Проверки».
  it('копия в проект несёт имена этапов', () => {
    const g = tpl({ stages: [
      { role: 'qa', presence: 'optional', id: 'qa-plan', title: 'Проверка плана' },
      { role: 'qa', presence: 'optional', id: 'qa', title: 'Проверка' },
    ] });
    const p = forkToProject(g);
    expect(p.stages.map(s => s.title)).toEqual(['Проверка плана', 'Проверка']);
  });
});

describe('templateSnapshot', () => {
  it('одинаков у равных шаблонов и меняется от правки этапа', () => {
    expect(templateSnapshot(tpl())).toBe(templateSnapshot(tpl()));
    const edited = tpl({ stages: [{ role: 'step', presence: 'on', prompt: 'y' }] });
    expect(templateSnapshot(edited)).not.toBe(templateSnapshot(tpl()));
  });
  it('правка id, «после» и линии делает шаблон «грязным»; неявные значения — нет', () => {
    const two = (over: object) => tpl({ stages: [
      { role: 'plan', presence: 'on' },
      { role: 'step', presence: 'on', ...over },
    ] });
    const base = templateSnapshot(two({}));
    expect(templateSnapshot(two({ id: 'step', after: ['plan'] }))).toBe(base);
    expect(templateSnapshot(two({ id: 'step-b' }))).not.toBe(base);
    expect(templateSnapshot(two({ after: [] }))).not.toBe(base);
    expect(templateSnapshot(two({ lane: 'back' }))).not.toBe(base);
  });
  // Дефект G7: без имени в снимке правка одного Title не делала бы форму «грязной» —
  // её нельзя было бы сохранить.
  it('правка одного имени этапа делает шаблон «грязным»', () => {
    const two = (t: string | null) => tpl({ stages: [
      { role: 'qa', presence: 'optional', id: 'qa-plan', title: t },
      { role: 'qa', presence: 'optional', id: 'qa', title: 'Проверка' },
    ] });
    expect(templateSnapshot(two('Проверка плана'))).not.toBe(templateSnapshot(two(null)));
    expect(templateSnapshot(two('Проверка плана'))).not.toBe(templateSnapshot(two('Проверка плана2')));
    expect(templateSnapshot(two('Проверка плана'))).toBe(templateSnapshot(two('Проверка плана')));
  });
});

describe('classifySaveError', () => {
  it('409 — «перечитать»', () => {
    const r = classifySaveError(Object.assign(new Error('x'), { status: 409 }));
    expect(r.kind).toBe('conflict');
    expect(r.message).toBe(CONFLICT_MESSAGE);
  });
  it('400 — ошибки валидатора раскладываются по ролям этапов, прочее — общие', () => {
    const r = classifySaveError(Object.assign(new Error('bad'), {
      status: 400,
      body: { error: 'bad', errors: ['этап «final»: роль несъёмная, Presence «off» запрещён.', 'шаблон: список этапов не задан.'] },
    }));
    expect(r.kind).toBe('invalid');
    expect(r.stageErrors.final).toEqual(['роль несъёмная, Presence «off» запрещён.']);
    expect(r.generalErrors).toEqual(['шаблон: список этапов не задан.']);
  });
  it('400 без списка — текст ошибки общим', () => {
    const r = classifySaveError(Object.assign(new Error('Шаблон не задан.'), { status: 400, body: { error: 'Шаблон не задан.' } }));
    expect(r.generalErrors).toEqual(['Шаблон не задан.']);
  });
  it('прочее (в том числе не Error) — failed, без исключения', () => {
    expect(classifySaveError(new Error('сеть')).kind).toBe('failed');
    expect(classifySaveError('строка').message).toBe('Не удалось сохранить шаблон');
  });
});

describe('saveGuarded', () => {
  it('форма та же — applied', async () => {
    const saved = tpl({ version: 4 });
    const r = await saveGuarded({ tpl: tpl(), save: async () => saved, activeKey: () => 'a' });
    expect(r).toEqual({ kind: 'applied', saved });
  });

  it('форму переключили во время сохранения — stale: ответ старого не применяется к форме нового', async () => {
    let key = 'a';
    const saved = tpl({ version: 4 });
    const r = await saveGuarded({
      tpl: tpl(),
      save: async () => { key = 'b'; return saved; },
      activeKey: () => key,
    });
    expect(r.kind).toBe('stale');
  });

  it('отказ превращается в значение, а не в rejection', async () => {
    const save = vi.fn().mockRejectedValue(Object.assign(new Error('c'), { status: 409 }));
    const r = await saveGuarded({ tpl: tpl(), save, activeKey: () => 'a' });
    expect(r.kind).toBe('conflict');
  });
});

describe('права и нормализация', () => {
  it('переключатель присутствия: у step/merge/final недоступен, у остальных — да', () => {
    for (const r of ['step', 'merge', 'final']) expect(presenceEditable(r)).toBe(false);
    for (const r of ['cut', 'design', 'plan', 'review', 'qa']) expect(presenceEditable(r)).toBe(true);
  });
  it('кнопка записи: не-владелец проекта её не видит', () => {
    expect(canWriteProjectTemplates('u1', 'u2')).toBe(false);
    expect(canWriteProjectTemplates('u1', undefined)).toBe(false);
    expect(canWriteProjectTemplates('u1', 'u1')).toBe(true);
    expect(showWriteButton(false, false)).toBe(false);
    expect(showWriteButton(true, true)).toBe(false);
    expect(showWriteButton(true, false)).toBe(true);
  });
  it('перед отправкой порог молчания не клампится: вне диапазона его не «чинят» молча', () => {
    const t = normalizeForSave(tpl({ stages: [
      { role: 'plan', presence: 'on', stallMinutes: 2 },
      { role: 'qa', presence: 'on' },
      { role: 'review', presence: 'on', stallMinutes: 999 },
    ] }));
    expect(t.stages.map(s => s.stallMinutes)).toEqual([2, null, 999]);
  });
  // Та же нормализация имени, что на сторе (WorkflowTemplateStore.Normalize: trim, «пустая → null»).
  it('перед отправкой имя этапа триммится; из одних пробелов — null', () => {
    const t = normalizeForSave(tpl({ stages: [
      { role: 'qa', presence: 'on', id: 'qa-plan', title: '  Проверка плана ' },
      { role: 'qa', presence: 'on', id: 'qa', title: '   ' },
      { role: 'final', presence: 'on' },
    ] }));
    expect(t.stages.map(s => s.title)).toEqual(['Проверка плана', null, null]);
  });
});

describe('splitEntries: форма ответа списка — обёртки с областью', () => {
  const entries = [
    { scope: 'global' as const, projectId: null, template: tpl({ id: 'g1', name: 'Глобальный' }) },
    { scope: 'project' as const, projectId: 'p1', template: tpl({ id: 'l1', name: 'Свой' }) },
  ];

  it('в проекте: глобальные отдельно, «Проектные» без глобальных', () => {
    const r = splitEntries(entries, true);
    expect(r.globals.map(t => t.id)).toEqual(['g1']);
    expect(r.locals.map(t => t.id)).toEqual(['l1']);
  });

  it('админская вкладка: раскрывает шаблоны, а не обёртки', () => {
    const r = splitEntries([entries[0]], false);
    expect(r.locals[0].name).toBe('Глобальный');
    expect(r.locals[0].stages).toBeDefined();
  });

  it('глобальный с тем же id, что у проектного, не прячет проектный', () => {
    const r = splitEntries([entries[0], { ...entries[1], template: tpl({ id: 'g1', name: 'Копия' }) }], true);
    expect(r.locals.map(t => t.name)).toEqual(['Копия']);
  });
});

describe('черновик: пустой, «Взять состав», копия, откат', () => {
  it('newTemplateDraft — без этапов, version 0', () => {
    const d = newTemplateDraft();
    expect(d.stages).toEqual([]);
    expect(d).toMatchObject({ id: '', version: 0 });
  });
  it('takeComposition копирует этапы пресета, имя черновика остаётся, пресет не трогается', () => {
    const preset = tpl({ stages: [{ role: 'cut', presence: 'on', after: [] }, { role: 'step', presence: 'on' }] });
    const d = takeComposition(preset, newTemplateDraft('Мой'));
    expect(d.name).toBe('Мой');
    expect(d.stages).toEqual(preset.stages);
    d.stages[0].presence = 'off';
    expect(preset.stages[0].presence).toBe('on');
  });
  it('saveAsNew — новый ключ, version 0, без встроенности и basedOn, этапы — копия', () => {
    const src = tpl({ basedOn: { templateId: 'g', version: 2 } });
    const c = saveAsNew(src);
    expect(c).toMatchObject({ id: '', version: 0, builtInKey: null, basedOn: null, name: 'Полный цикл (копия)' });
    expect(saveAsNew(src, '  Свой ').name).toBe('Свой');
    c.stages[0].prompt = 'y';
    expect(src.stages[0].prompt).toBe('x');
  });
  it('discardChanges возвращает копию сохранённого, правки черновика её не задевают', () => {
    const saved = tpl();
    const d = discardChanges(saved);
    expect(d).toEqual(saved);
    d.stages[0].prompt = 'changed';
    expect(saved.stages[0].prompt).toBe('x');
  });
});

describe('canSave', () => {
  const ok = tpl({ stages: [{ role: 'step', presence: 'on' }] });
  const fail = (kind: 'conflict' | 'invalid' | 'failed') =>
    ({ kind, message: '', stageErrors: {}, generalErrors: [] });
  it('чистый шаблон без отказа — можно', () => {
    expect(canSave(ok)).toBe(true);
    expect(canSave(ok, null)).toBe(true);
  });
  it('клиентская ошибка этапа (порог молчания вне диапазона) блокирует', () => {
    expect(canSave(tpl({ stages: [{ role: 'plan', presence: 'on', stallMinutes: 3 }] }))).toBe(false);
  });
  it('409 и 400 блокируют, сетевой отказ — нет', () => {
    expect(canSave(ok, fail('conflict'))).toBe(false);
    expect(canSave(ok, fail('invalid'))).toBe(false);
    expect(canSave(ok, fail('failed'))).toBe(true);
  });
});

describe('failureAfterEdit', () => {
  const fail = (kind: 'conflict' | 'invalid' | 'failed') =>
    ({ kind, message: '', stageErrors: {}, generalErrors: [] });
  const ok = tpl({ stages: [{ role: 'step', presence: 'on' }] });
  it('после 400 правка снова включает Сохранить', () => {
    expect(canSave(ok, failureAfterEdit(fail('invalid')))).toBe(true);
  });
  it('409 блокирует и после правки — до перечитывания', () => {
    expect(canSave(ok, failureAfterEdit(fail('conflict')))).toBe(false);
  });
  it('без отказа и при сетевом отказе ничего не меняется', () => {
    expect(failureAfterEdit(null)).toBeNull();
    expect(failureAfterEdit(fail('failed'))?.kind).toBe('failed');
  });
});

describe('saveGuarded: конкурентность', () => {
  it('два одновременных save одного шаблона — одна отправка; после неё можно снова', async () => {
    let release: (t: WorkflowTemplate) => void = () => {};
    const save = vi.fn(() => new Promise<WorkflowTemplate>(r => { release = r; }));
    const a = saveGuarded({ tpl: tpl(), save, activeKey: () => 'a' });
    const b = saveGuarded({ tpl: tpl(), save, activeKey: () => 'a' });
    release(tpl({ version: 4 }));
    expect((await a).kind).toBe('applied');
    expect(await b).toEqual(await a);
    expect(save).toHaveBeenCalledTimes(1);
    const c = saveGuarded({ tpl: tpl(), save: async () => tpl({ version: 5 }), activeKey: () => 'a' });
    expect((await c).kind).toBe('applied');
  });
  it('разные шаблоны не блокируют друг друга', async () => {
    const save = vi.fn(async (t: WorkflowTemplate) => t);
    await Promise.all([
      saveGuarded({ tpl: tpl({ id: 'x' }), save, activeKey: () => 'a' }),
      saveGuarded({ tpl: tpl({ id: 'y' }), save, activeKey: () => 'a' }),
    ]);
    expect(save).toHaveBeenCalledTimes(2);
  });
  it('синхронный сбой save не выбрасывается наружу и снимает блокировку', async () => {
    const r = await saveGuarded({ tpl: tpl(), save: () => { throw new Error('boom'); }, activeKey: () => 'a' });
    expect(r.kind).toBe('failed');
    const r2 = await saveGuarded({ tpl: tpl(), save: async () => tpl(), activeKey: () => 'a' });
    expect(r2.kind).toBe('applied');
  });
});

describe('F21: тулбар, 409 и сводка ошибок', () => {
  it('подпись проектного: версия, оригинал и «глобальный уже vN»', () => {
    const t = tpl({ builtInKey: null, version: 5, basedOn: { templateId: 'g', version: 3 } });
    const sub = toolbarSubtitle(t, { basedOn: { templateId: 'g', name: 'Полный цикл', version: 3 }, basedOnLatestVersion: 4, diffFromPreset: null });
    expect(sub).toEqual({ text: 'v5 · от «Полный цикл» v3', staleNote: 'глобальный уже v4' });
  });
  it('встроенный: «как исходный» и «в N местах»', () => {
    expect(toolbarSubtitle(tpl({ version: 4 }), { diffFromPreset: 0 })?.text).toBe('v4 · как исходный');
    expect(toolbarSubtitle(tpl({ version: 4 }), { diffFromPreset: 2 })?.text).toBe('v4 · отличается от исходного в 2 местах');
  });
  it('новый шаблон — без подписи; оригинал не устарел — без staleNote', () => {
    expect(toolbarSubtitle(tpl({ version: 0 }), undefined)).toBeNull();
    const sub = toolbarSubtitle(tpl({ builtInKey: null, version: 2 }), { basedOn: { templateId: 'g', name: 'X', version: 3 }, basedOnLatestVersion: 3 });
    expect(sub?.staleNote).toBeNull();
  });
  it('409: номер версии и «в другом окне» ровно один раз', () => {
    const t = conflictTitle(7);
    expect(t).toBe('Шаблон изменён в другом окне — теперь это v7. Ваши правки не записаны.');
    expect(t.split('в другом окне')).toHaveLength(2);
    expect(conflictTitle(null)).not.toContain('v');
  });
  it('склонения', () => {
    expect([1, 2, 5, 11, 21].map(n => pluralRu(n, 'ошибка', 'ошибки', 'ошибок'))).toEqual(['ошибка', 'ошибки', 'ошибок', 'ошибок', 'ошибка']);
    expect(errorsHeading(2)).toBe('Сохранить нельзя — 2 ошибки');
  });
  it('сводка: ошибка этапа ссылается на его индекс, общая — без ссылки, дубли схлопнуты', () => {
    const draft = tpl({ stages: [
      { role: 'cut', presence: 'on' },
      { role: 'step', presence: 'on', stallMinutes: 1 },
    ] });
    const items = errorSummaryItems(draft, {
      kind: 'invalid', message: 'x', stageErrors: {}, generalErrors: ['что-то общее', 'что-то общее'],
    });
    expect(items.find(i => i.text === 'что-то общее')?.stageIndex).toBeNull();
    expect(items.filter(i => i.text === 'что-то общее')).toHaveLength(1);
    const stall = items.find(i => i.text.startsWith('этап «step»'));
    expect(stall?.stageIndex).toBe(1);
  });
  it('мета списка по ключу «область:id» — и счётчики B08, и поля тулбара', () => {
    const m = entryMetaMap([{
      scope: 'global', projectId: null, template: tpl(), diffFromPreset: 3,
      stageCount: 8, parallelColumns: 2, usageCount: 14,
    }]);
    expect(m['global:builtin-full-cycle'].diffFromPreset).toBe(3);
    expect(m['global:builtin-full-cycle'].stageCount).toBe(8);
    expect(m['global:builtin-full-cycle'].parallelColumns).toBe(2);
    expect(m['global:builtin-full-cycle'].usageCount).toBe(14);
  });
});

describe('F22: мета-строка элемента списка (T7, поля B08)', () => {
  const eight = Array.from({ length: 8 }, () => ({ role: 'step', presence: 'on' as const }));

  it('«8 этапов · v4 · 14 фич» при stageCount=8, version=4, usageCount=14', () => {
    const t = tpl({ id: 'g1', version: 4, builtInKey: null, stages: eight });
    expect(itemMetaLine(t, { stageCount: 8, usageCount: 14 })).toBe('8 этапов · v4 · 14 фич');
  });

  it('параллельные колонки — при >1; при 0/1 их нет; фичи при 0 — нет', () => {
    const t = tpl({ id: 'g2', version: 1, builtInKey: null, stages: Array.from({ length: 10 }, () => ({ role: 'step', presence: 'on' as const })) });
    expect(itemMetaLine(t, { stageCount: 10, parallelColumns: 2 })).toBe('10 этапов · v1 · 2 параллельные колонки');
    expect(itemMetaLine(t, { stageCount: 10, parallelColumns: 1, usageCount: 0 })).toBe('10 этапов · v1');
  });

  it('копия: «от «Имя» v3» — только когда мета дала имя оригинала', () => {
    const t = tpl({ id: 'p1', version: 5, builtInKey: null, basedOn: { templateId: 'g1', version: 3 }, stages: Array.from({ length: 7 }, () => ({ role: 'step', presence: 'on' as const })) });
    expect(itemMetaLine(t, { stageCount: 7, basedOn: { templateId: 'g1', name: 'Полный цикл', version: 3 } }))
      .toBe('7 этапов · v5 · от «Полный цикл» v3');
    // старого формата basedOn (id без имени) в строке нет — для происхождения есть бейдж «копия»
    expect(itemMetaLine(t, undefined)).toBe('7 этапов · v5');
  });

  it('без меты B08 (старый сервер): stageCount — длина своего списка, остального нет', () => {
    const t = tpl({ id: 'g3', version: 2, builtInKey: null, stages: [1, 2, 3].map(() => ({ role: 'step', presence: 'on' as const })) });
    expect(itemMetaLine(t, undefined)).toBe('3 этапа · v2');
  });

  it('черновик: «этапов пока нет» / локальный счёт', () => {
    expect(draftMetaLine([])).toBe('этапов пока нет');
    expect(draftMetaLine([1, 2].map(() => ({ role: 'step', presence: 'on' as const })))).toBe('2 этапа');
  });
});

describe('Р-Ф-2.39: привязка ошибок к строке по адресной метке', () => {
  const long = 'x'.repeat(4001);
  const twoQa = (): WorkflowTemplate => tpl({ stages: [
    { role: 'qa', id: 'qa-a', presence: 'on' },
    { role: 'qa', id: 'qa-b', presence: 'on', prompt: long },
  ] });

  it('локальная ошибка второго qa попадает в его строку, а не в первую по роли', () => {
    const items = errorSummaryItems(twoQa());
    const hit = items.find(i => i.text.startsWith('этап «qa» (qa-b)'));
    expect(hit?.stageIndex).toBe(1);
  });

  it('ответ сервера с меткой «роль (id)» привязывается к своей строке', () => {
    const failure = classifySaveError(Object.assign(new Error('bad'), {
      status: 400, body: { errors: ['этап «qa» (qa-b): ошибка'] },
    }));
    expect(failure.stageErrors['qa (qa-b)']).toEqual(['ошибка']);
    const items = errorSummaryItems(twoQa(), failure);
    expect(items.find(i => i.text === 'этап «qa» (qa-b): ошибка')?.stageIndex).toBe(1);
  });

  it('голая роль при повторе роли никуда не привязывается (старого фолбэка «первый этап роли» нет)', () => {
    const failure = { kind: 'invalid' as const, message: 'x', stageErrors: { qa: ['ошибка'] },
      stageLines: [{ label: 'этап «qa»', message: 'ошибка' }], generalErrors: [] };
    const items = errorSummaryItems(twoQa(), failure);
    expect(items.find(i => i.text === 'этап «qa»: ошибка')?.stageIndex).toBeNull();
  });

  it('одинаковые по тексту ошибки с разными метками остаются двумя', () => {
    const draft = tpl({ stages: [
      { role: 'qa', id: 'qa-a', presence: 'on', prompt: long },
      { role: 'qa', id: 'qa-b', presence: 'on', prompt: long },
    ] });
    const items = errorSummaryItems(draft).filter(i => i.text.includes('текст промпта'));
    expect(items.map(i => i.stageIndex)).toEqual([0, 1]);
    expect(new Set(items.map(i => i.text)).size).toBe(2);
  });
  it('Title с «»» внутри: ошибка (локальная и от сервера) привязана к своей строке', () => {
    const draft = tpl({ stages: [
      { role: 'plan', id: 'plan', presence: 'on' },
      { role: 'step', id: 'step', title: 'a»b', presence: 'on', prompt: long },
    ] });
    const local = errorSummaryItems(draft).find(i => i.text.includes('текст промпта'));
    expect(local?.text.startsWith('этап «a»»b»: ')).toBe(true);
    expect(local?.stageIndex).toBe(1);

    const failure = classifySaveError(Object.assign(new Error('bad'), {
      status: 400, body: { errors: ['этап «a»»b»: ошибка'] },
    }));
    expect(failure.generalErrors).toEqual([]);
    expect(failure.stageErrors['a»b']).toEqual(['ошибка']);
    expect(errorSummaryItems(draft, failure).find(i => i.text === 'этап «a»»b»: ошибка')?.stageIndex).toBe(1);
  });

  it('Title «qa (b)» и этап роли qa с id b: ошибка привязана к своей строке, а не к первой', () => {
    const draft = tpl({ stages: [
      { role: 'qa', id: 'qa-x', title: 'qa (b)', presence: 'on', prompt: long },
      { role: 'qa', id: 'b', presence: 'on', prompt: long },
    ] });
    const items = errorSummaryItems(draft).filter(i => i.text.includes('текст промпта'));
    expect(items.map(i => [i.text.split(':')[0], i.stageIndex])).toEqual([
      ['этап «qa (b)»', 0], ['этап «qa» (b)', 1],
    ]);

    const failure = classifySaveError(Object.assign(new Error('bad'), {
      status: 400, body: { errors: ['этап «qa» (b): ошибка', 'этап «qa (b)»: другая'] },
    }));
    const srv = errorSummaryItems(draft, failure);
    expect(srv.find(i => i.text === 'этап «qa» (b): ошибка')?.stageIndex).toBe(1);
    expect(srv.find(i => i.text === 'этап «qa (b)»: другая')?.stageIndex).toBe(0);
  });
});

// Подсказка оркестратору после доклада (фича 446f75cc): снимок «грязного» ловит правку
// одного поля, нормализация перед отправкой зеркалит стор, предпросмотр снимок не трогает.
describe('подсказка оркестратору: снимок и нормализация', () => {
  const withHint = (hint: string | null, prompt = 'x'): WorkflowTemplate =>
    tpl({ stages: [{ role: 'step', presence: 'on', prompt, onReportPrompt: hint }] });

  it('изменение одного onReportPrompt даёт «изменено»; возврат к тому же тексту снимает', () => {
    expect(templateSnapshot(withHint('сверь снимки'))).not.toBe(templateSnapshot(withHint('сверь что-то ещё')));
    expect(templateSnapshot(withHint('сверь снимки'))).toBe(templateSnapshot(withHint('сверь снимки')));
  });

  it('пустое после обрезки равно «не задано»: очистка поля, где и так ничего не было, не «грязнит»', () => {
    expect(templateSnapshot(withHint(null))).toBe(templateSnapshot(withHint('')));
    expect(templateSnapshot(withHint('   '))).toBe(templateSnapshot(withHint(null)));
    // а вот очистка заполненного поля — правка: «грязно»
    expect(templateSnapshot(withHint(null))).not.toBe(templateSnapshot(withHint('текст')));
  });

  it('исходный Prompt не меняется: правка подсказки трогает только своё поле', () => {
    const t = withHint('подсказка', 'оригинал');
    const edited = tpl({ stages: [{ ...t.stages[0]!, onReportPrompt: 'новая подсказка' }] });
    expect(edited.stages[0]!.prompt).toBe('оригинал');
    expect(templateSnapshot(edited)).not.toBe(templateSnapshot(t));
  });

  it('перед отправкой подсказка триммится; пустая и из пробелов → null; соседнее поле цело', () => {
    const t = normalizeForSave(tpl({ stages: [
      { role: 'step', presence: 'on', prompt: '  правила ', onReportPrompt: '  сверь текст  ' },
      { role: 'qa', presence: 'on', onReportPrompt: '   ' },
      { role: 'final', presence: 'on' },
    ] }));
    expect(t.stages.map(s => s.onReportPrompt)).toEqual(['сверь текст', null, null]);
    // исходный Prompt не тронут (нормализация подсказки его не задевает)
    expect(t.stages[0]!.prompt).toBe('  правила ');
  });

  it('предпросмотр не меняет снимок: запрос и ответ раннера не трогают черновик', async () => {
    const draft = withHint('сверь текст');
    const before = templateSnapshot(draft);
    const runner = createReportHintPreviewRunner(async () => ({ text: 'какая-то подсказка' }), () => {});
    runner.note('k1');
    runner.run(buildPreviewRequest(draft.stages[0]!, 'done'));
    await new Promise<void>(r => setTimeout(r, 0));
    // Ответ раннер несёт ЦЕЛИКОМ (контракт v1 §5): text для показа и response — все поля.
    expect(runner.view()).toEqual({
      status: 'ready', text: 'какая-то подсказка', response: { text: 'какая-то подсказка' },
    });
    expect(templateSnapshot(draft)).toBe(before);
    expect(canSave(draft)).toBe(true);
  });
});

// Варианты по исходам доклада (фича 446f75cc, F1, контракт v1 §1, §4): словарь входит
// в снимок парами по отсортированным ключам (перестановка ключей — не «правка»),
// перед отправкой всегда нормализуется в объект (хотя бы {}), проектная копия получает
// отдельный объект словаря.
describe('варианты по исходам: снимок, нормализация, форк', () => {
  const dictTpl = (dict: Record<string, string> | null | undefined, noVerdict: boolean | null = null) =>
    tpl({ stages: [{ role: 'review', presence: 'on', noVerdict, onReportPromptsByOutcome: dict }] });

  // Мутация «не класть словарь в templateSnapshot» красит ровно этот тест (c2).
  it('templateSnapshot — варианты и noVerdict', () => {
    // Правка варианта и его очистка делают форму «грязной».
    expect(templateSnapshot(dictTpl({ accepted: 'принято', returned: 'верни' })))
      .not.toBe(templateSnapshot(dictTpl({ accepted: 'принято с замечаниями', returned: 'верни' })));
    expect(templateSnapshot(dictTpl({ accepted: 'принято', returned: 'верни' })))
      .not.toBe(templateSnapshot(dictTpl({ accepted: 'принято' })));
    // Очистка всего словаря ({}) — тоже правка, а не «как не было».
    expect(templateSnapshot(dictTpl({ accepted: 'принято' })))
      .not.toBe(templateSnapshot(dictTpl({})));
    // Переключение NoVerdict делает форму «грязной».
    expect(templateSnapshot(dictTpl(null))).not.toBe(templateSnapshot(dictTpl(null, true)));
    // Перестановка ключей — НЕ правка: порядок ключей в JSON не значим (контракт §1).
    expect(templateSnapshot(dictTpl({ accepted: 'а', returned: 'б' })))
      .toBe(templateSnapshot(dictTpl({ returned: 'б', accepted: 'а' })));
    // Словаря нет и null — одно и то же «поле не задано».
    expect(templateSnapshot(dictTpl(null))).toBe(templateSnapshot(dictTpl(undefined)));
  });

  it('normalizeForSave — словарь объектом', () => {
    const t = normalizeForSave(tpl({ stages: [
      { role: 'review', presence: 'on', onReportPromptsByOutcome: { accepted: '  принято  ', returned: '   ', no_verdict: 'ок' } },
      { role: 'step', presence: 'on' },
    ] }));
    // Поле всегда объектом, хотя бы {}: PUT {} — явная очистка, отсутствие поля —
    // «сохранить прежде полученные» (контракт §4), новый клиент шлёт объектом всегда.
    expect(t.stages[1]!.onReportPromptsByOutcome).toEqual({});
    // Значения триммятся; пустые и пробельные записи убираются.
    expect(t.stages[0]!.onReportPromptsByOutcome).toEqual({ accepted: 'принято', no_verdict: 'ок' });
  });

  it('forkToProject — словарь вариантов копируется отдельным объектом', () => {
    const g = tpl({ stages: [{ role: 'review', presence: 'on', onReportPromptsByOutcome: { accepted: 'принято' } }] });
    const p = forkToProject(g);
    expect(p.stages[0]!.onReportPromptsByOutcome).toEqual({ accepted: 'принято' });
    expect(p.stages[0]!.onReportPromptsByOutcome).not.toBe(g.stages[0]!.onReportPromptsByOutcome);
    p.stages[0]!.onReportPromptsByOutcome!['accepted'] = 'изменено';
    expect(g.stages[0]!.onReportPromptsByOutcome).toEqual({ accepted: 'принято' });
  });
});
