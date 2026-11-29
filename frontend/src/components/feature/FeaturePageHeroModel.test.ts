// Модель шапки страницы фичи (Ш4а + Ш4б, макет chat-redesign-2026-11/01 «стало»): один
// счётчик шагов, число этапов без оценки срока, одна полоса по шагам, ОДНО число срока из
// brief.eta и имя активной стадии (Ш4б — этап в метастроке, не в теге). Для завершённой —
// строка состояния («26 ноября · шла 9 дн 8 ч»), строка счётчиков и доработки (Ш4б).
// Отдельно — инвариант «один форматтер на страницу»: buildFeatureHeaderModel зовёт
// formatDuration ровно один раз и отдаёт готовую строку обоим потребителям.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  epicMetaLine, stagesMetaLine, stepsCountLine, stepsProgressWidth, featureEtaText, buildFeatureHeaderModel,
  closedStateLine, closedCountersLine,
} from './FeaturePageHeroModel';
import { formatDuration } from '../../lib/chatGroups';
import type { FeatureEta } from '../../lib/featurePage';
import type { StepProgress } from '../../lib/featureProgress';
import type { FeatureRunMeta, FeatureSummary } from '../../types/featureRun';

// formatDuration под наблюдением: мок обёртывает настоящий (поведение то же), счётчик
// вызовов нужен для доказательства «один раз».
vi.mock('../../lib/chatGroups', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/chatGroups')>();
  return { ...orig, formatDuration: vi.fn(orig.formatDuration) };
});

const meta = (o: Partial<FeatureRunMeta> = {}): FeatureRunMeta =>
  ({ stagesDone: 4, stagesTotal: 10, parallelBranches: 2, etaMinutes: 180, progressPct: 52, approx: false, ...o });

const sp = (o: Partial<StepProgress> = {}): StepProgress =>
  ({ planState: 'cut', total: 32, accepted: 22, review: 3, work: 5, notCreated: 2, withdrawn: 0, unlinkedReworks: 0, ...o });

const eta = (o: Partial<FeatureEta> = {}): FeatureEta => ({ minutes: 150, endsAt: null, source: 'history', clockStopped: null, ...o });

// Полоса по этапам (старый источник ширины) — чтобы сравнить с новой, по шагам.
const progressOf = (m: FeatureRunMeta): number => m.progressPct ?? -1;

describe('epicMetaLine', () => {
  it('короткий id и дд.мм', () => {
    expect(epicMetaLine('57dfe3b7-aaaa', '2026-11-13T10:00:00')).toBe('эпик 57dfe3b7 · 13.11');
  });
  it('без даты — только id; без id — null', () => {
    expect(epicMetaLine('57dfe3b7-aaaa', null)).toBe('эпик 57dfe3b7');
    expect(epicMetaLine(undefined, '2026-11-13T10:00:00')).toBeNull();
  });
});

describe('stagesMetaLine — этапы только числом', () => {
  it('оценка срока из метастроки убрана (аудит 2.3 п.2): ни «до финала», ни ≈', () => {
    expect(stagesMetaLine(meta())).toBe('4 из 10 этапов · 2 ветки идут параллельно');
    expect(stagesMetaLine(meta({ approx: true, etaMinutes: 120 }))).not.toContain('до финала');
    expect(stagesMetaLine(meta({ etaMinutes: 120 }))).not.toContain('2 ч');
  });
  it('склонение веток и отсутствие хвостов', () => {
    expect(stagesMetaLine(meta({ parallelBranches: 1 }))).toBe('4 из 10 этапов · 1 ветка идёт параллельно');
    expect(stagesMetaLine(meta({ parallelBranches: 5 }))).toBe('4 из 10 этапов · 5 веток идут параллельно');
    expect(stagesMetaLine(meta({ parallelBranches: 0, etaMinutes: null }))).toBe('4 из 10 этапов');
  });
  it('легаси (0 этапов) и без meta — строки нет', () => {
    expect(stagesMetaLine(meta({ stagesTotal: 0, stagesDone: 0 }))).toBeNull();
    expect(stagesMetaLine(undefined)).toBeNull();
  });
});

describe('stepsCountLine — «N из M шагов» по корзинам трекера', () => {
  it('числа как у бэка, ничего не досчитывается', () => {
    expect(stepsCountLine(sp())).toBe('22 из 32 шагов');
  });
  it('«шагов» — родительный после пары «N из M», от знаменателя не зависит', () => {
    for (const total of [1, 2, 5, 11, 21, 22, 32]) {
      expect(stepsCountLine(sp({ total, accepted: 0 })), `total=${total}`).toBe(`0 из ${total} шагов`);
    }
  });
  it('нет stepProgress или total 0 — строки нет', () => {
    expect(stepsCountLine(sp({ total: 0, accepted: 0 }))).toBeNull();
    expect(stepsCountLine(undefined)).toBeNull();
  });
});

describe('stepsProgressWidth — единственная полоса по шагам', () => {
  it('принято/всего, %, зажато в 0..100', () => {
    expect(stepsProgressWidth(sp())).toBe(69); // 22/32 = 68.75 → 69
    expect(stepsProgressWidth(sp({ accepted: 5, total: 5 }))).toBe(100);
    expect(stepsProgressWidth(sp({ accepted: 0 }))).toBe(0);
  });
  it('это НЕ meta.progressPct (тот считался по этапам)', () => {
    expect(stepsProgressWidth(sp())).not.toBe(progressOf(meta()));
  });
  it('нет данных — null (полосы нет)', () => {
    expect(stepsProgressWidth(sp({ total: 0, accepted: 0 }))).toBeNull();
    expect(stepsProgressWidth(undefined)).toBeNull();
  });
});

describe('featureEtaText — единственный форматтер срока', () => {
  it('«меньше минуты» при <1, иначе ≈ и общая длительность', () => {
    expect(featureEtaText(eta({ minutes: 0.4 }))).toBe('меньше минуты');
    expect(featureEtaText(eta({ minutes: 150 }))).toBe('≈ 2 ч 30 мин');
    expect(featureEtaText(eta({ minutes: 240 }))).toBe('≈ 4 ч');
  });
  it('нет eta — null', () => {
    expect(featureEtaText(null)).toBeNull();
    expect(featureEtaText(undefined)).toBeNull();
  });
});

describe('buildFeatureHeaderModel — одна сборка на страницу', () => {
  it('собирает строку шагов, число этапов, полосу по шагам и текст срока; этап — отдельным полем (Ш4б)', () => {
    const m = buildFeatureHeaderModel(meta(), sp(), eta({ minutes: 150 }), 'Производство');
    expect(m).toEqual({
      stepsLine: '22 из 32 шагов',
      stagesLine: '4 из 10 этапов · 2 ветки идут параллельно',
      activeStageLine: 'Производство',
      progressPct: 69,
      etaText: '≈ 2 ч 30 мин',
      closedStateLine: null,
      countersLine: null,
      followUpLine: null,
    });
  });
  it('formatDuration для срока — ровно один вызов (шапка и карточка читают одно значение)', () => {
    const spy = formatDuration as unknown as { mockClear?: () => void; mock?: { calls: unknown[][] } };
    spy.mockClear?.();
    buildFeatureHeaderModel(meta({ etaMinutes: 180 }), sp(), eta({ minutes: 150 }));
    // Единственный вызов — про срок (150 из brief.eta); run.meta.etaMinutes (180) в расчёт
    // не шёл: при нём был бы второй вызов или другое значение.
    expect(spy.mock?.calls).toEqual([[150]]);
  });
  it('без данных — пустая модель: ни строк, ни полосы, ни числа', () => {
    expect(buildFeatureHeaderModel(undefined, undefined, null)).toEqual({
      stepsLine: null, stagesLine: null, activeStageLine: null, progressPct: null, etaText: null,
      closedStateLine: null, countersLine: null, followUpLine: null,
    });
  });
  // Ш4б: завершённая фича — модель собрана по summary: работающих полей нет, есть строка
  // состояния, строка счётчиков и доработки. Мутация «оставить работающие поля и у
  // завершённой» краснит этот тест.
  it('завершённая: только строка состояния, счётчики и доработки — ни шагов, ни срока, ни полосы', () => {
    const m = buildFeatureHeaderModel(meta(), sp(), eta({ minutes: 150 }), 'Производство', {
      summary: { mergedAt: '2026-11-26T12:00:00Z', durationMinutes: 13440, tasks: 40, steps: 319, loops: 63 },
      verdicts: { accepted: 319, acceptedWithRemarks: 0, returned: 63, withdrawn: 0, loops: 63 },
      tailsCount: 22,
      followUp: { total: 2, accepted: 2 },
    });
    expect(m).toEqual({
      stepsLine: null, stagesLine: null, activeStageLine: null, progressPct: null, etaText: null,
      closedStateLine: '26 ноября · шла 9 дн 8 ч',
      countersLine: '319 шагов · 63 возврата · 22 открыто после мержа',
      followUpLine: 'доработки: 2 из 2',
    });
  });
});

// Ш4б: чистые форматтеры завершённой шапки. Дата мержа — в местном поясе (пояма пиним,
// как в FeatureClosedSummary.test).
describe('closedStateLine / closedCountersLine — строки завершённой шапки (Ш4б)', () => {
  const ORIGINAL_TZ = process.env.TZ;
  beforeEach(() => { process.env.TZ = 'Europe/Moscow'; });
  afterEach(() => { if (ORIGINAL_TZ === undefined) delete process.env.TZ; else process.env.TZ = ORIGINAL_TZ; });

  const sum = (o: Partial<FeatureSummary> = {}): FeatureSummary =>
    ({ mergedAt: null, durationMinutes: 12600, tasks: 10, steps: 28, loops: 8, ...o });

  it('смерженной: «26 ноября · шла 9 дн 8 ч» — без слова состояния (его говорит тег)', () => {
    expect(closedStateLine(sum({ mergedAt: '2026-11-26T12:00:00Z', durationMinutes: 13440 })))
      .toBe('26 ноября · шла 9 дн 8 ч');
  });
  it('закрытой без мержа: только «шла 8 дн 18 ч» — «без мержа» уже в теге', () => {
    expect(closedStateLine(sum())).toBe('шла 8 дн 18 ч');
  });
  it('нет summary или нет длительности («шла 0 мин» не пишем) — строки нет', () => {
    expect(closedStateLine(undefined)).toBeNull();
    expect(closedStateLine(sum({ durationMinutes: 0 }))).toBeNull();
  });
  it('смерженной: «28 шагов · 8 возвратов · 0 открыто после мержа» — склонение по числу, подпись неизменяемая (FP-R3)', () => {
    expect(closedCountersLine(
      sum({ mergedAt: '2026-11-26T12:00:00Z' }),
      { accepted: 28, acceptedWithRemarks: 0, returned: 8, withdrawn: 0, loops: 8 },
      0,
    )).toBe('28 шагов · 8 возвратов · 0 открыто после мержа');
  });
  it('закрытой без мержа: «открыто», без ложного «после мержа»', () => {
    expect(closedCountersLine(sum(), { accepted: 28, acceptedWithRemarks: 0, returned: 8, withdrawn: 0, loops: 8 }, 0))
      .toBe('28 шагов · 8 возвратов · 0 открыто');
  });
  it('«возвраты» — только verdicts.returned (FP-H1): нет verdicts (старый ответ) — сегмента нет, не падаем', () => {
    expect(closedCountersLine(sum(), null, 0)).toBe('28 шагов · 0 открыто');
    expect(closedCountersLine(undefined, null, 0)).toBeNull();
  });
  it('склонение по числу: 1 шаг, 2 возврата, 5 возвратов', () => {
    const v = (returned: number) => ({ accepted: 1, acceptedWithRemarks: 0, returned, withdrawn: 0, loops: returned });
    expect(closedCountersLine(sum({ steps: 1 }), v(1), 0)).toBe('1 шаг · 1 возврат · 0 открыто');
    expect(closedCountersLine(sum({ steps: 2 }), v(2), 0)).toBe('2 шага · 2 возврата · 0 открыто');
    expect(closedCountersLine(sum({ steps: 5 }), v(5), 0)).toBe('5 шагов · 5 возвратов · 0 открыто');
  });
});
