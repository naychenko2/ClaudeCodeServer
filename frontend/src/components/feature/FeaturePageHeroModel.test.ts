// Модель шапки страницы фичи (Ш4а, макет chat-redesign-2026-11/01 «стало»): один счётчик
// шагов, число этапов без оценки срока, одна полоса по шагам и ОДНО число срока из brief.eta.
// Отдельно — инвариант «один форматтер на страницу»: buildFeatureHeaderModel зовёт
// formatDuration ровно один раз и отдаёт готовую строку обоим потребителям.

import { describe, it, expect, vi } from 'vitest';
import {
  epicMetaLine, stagesMetaLine, stepsCountLine, stepsProgressWidth, featureEtaText, buildFeatureHeaderModel,
} from './FeaturePageHeroModel';
import { formatDuration } from '../../lib/chatGroups';
import type { FeatureEta } from '../../lib/featurePage';
import type { StepProgress } from '../../lib/featureProgress';
import type { FeatureRunMeta } from '../../types/featureRun';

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
  it('собирает строку шагов, число этапов, полосу по шагам и текст срока', () => {
    const m = buildFeatureHeaderModel(meta(), sp(), eta({ minutes: 150 }));
    expect(m).toEqual({
      stepsLine: '22 из 32 шагов',
      stagesLine: '4 из 10 этапов · 2 ветки идут параллельно',
      progressPct: 69,
      etaText: '≈ 2 ч 30 мин',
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
      stepsLine: null, stagesLine: null, progressPct: null, etaText: null,
    });
  });
});
