// Хвост пары «модель · усилие» в строке-итоге (Ш6 фичи tier-effort, макет
// docs/mockups/tier-effort-cell-v1-proposal.md, разделы «Превью» и «Тексты»):
// усилие и его источник берутся из ответа превью (effort/effortSource) —
// на клиенте ячейки не пересчитываются.

import { describe, it, expect, vi } from 'vitest';

// api мокается по образцу presets.test.ts: стор пресетов импортируется, но
// запросы из этих тестов не дёргаются
vi.mock('../api', () => ({
  api: {
    specialties: { getSettings: vi.fn(), getUserLayer: vi.fn() },
    models: { preview: vi.fn() },
  },
}));

import { formatEffectiveLine, effortSourceLabel } from '../presets';
import type { ModelPreviewResponse } from '../../types';

function preview(over: Partial<ModelPreviewResponse> = {}): ModelPreviewResponse {
  return {
    model: 'opus-5-5',
    source: 'persona-cell',
    tier: null,
    tierOrigin: null,
    preset: null,
    chain: [],
    effort: null,
    effortSource: null,
    effortApplied: null,
    ...over,
  };
}

describe('formatEffectiveLine — хвост «модель · усилие» (Ш6)', () => {
  it('persona-cell: усилие из ячейки персоны', () => {
    const line = formatEffectiveLine(preview({ effort: 'high', effortSource: 'persona-cell' }));
    expect(line).toMatch(/^Сейчас пойдёт: .+ · усилие «Высокий» — усилие из ячейки персоны$/);
  });

  it('specialty-cell: усилие из ячейки специальности с именем роли', () => {
    const line = formatEffectiveLine(preview({ effort: 'medium', effortSource: 'specialty-cell' }),
      { specialtyName: 'Код-ревьюер' });
    expect(line).toMatch(/ · усилие «Средний» — усилие из ячейки специальности «Код-ревьюер»$/);
  });

  it('specialty-cell без имени роли: имя не выдумывается', () => {
    const line = formatEffectiveLine(preview({ effort: 'medium', effortSource: 'specialty-cell' }));
    expect(line).toMatch(/ · усилие «Средний» — усилие из ячейки специальности$/);
    expect(line).not.toContain('«Код');
  });

  it('persona-effort: усилие по умолчанию персоны', () => {
    const line = formatEffectiveLine(preview({ effort: 'xhigh', effortSource: 'persona-effort' }));
    expect(line).toMatch(/ · усилие «Очень высокий» — усилие по умолчанию персоны$/);
  });

  it('пустой источник и пустое усилие: дефолт CLI', () => {
    const line = formatEffectiveLine(preview({ effort: null, effortSource: null }));
    expect(line).toMatch(/ · усилие «По умолчанию» — усилие по умолчанию CLI$/);
  });

  it('хвост добавляется к строке с tierText и своим префиксом', () => {
    const line = formatEffectiveLine(preview({ effort: 'max', effortSource: 'persona-cell' }),
      { tierText: 'уровень «сильная»', prefix: 'Наследуется: ' });
    expect(line).toMatch(/^Наследуется: .+ · уровень «сильная», модель — из ячейки персоны · усилие «Максимум» — усилие из ячейки персоны$/);
  });

  it('битый пресет: короткая пометка без хвоста усилия', () => {
    const line = formatEffectiveLine(preview({
      model: null,
      preset: { id: 'p1', name: 'Старая', steps: ['opus'], broken: true },
      effort: 'high',
      effortSource: 'persona-cell',
    }));
    expect(line).toBe('Сейчас пойдёт: модель по умолчанию — цепочка «Старая» удалена');
  });

  it('пустой резолв (model=null): строки нет', () => {
    expect(formatEffectiveLine(preview({ model: null }))).toBeNull();
  });

  it('известный tierOrigin: часть «уровень …» в строке есть', () => {
    const line = formatEffectiveLine(preview({ tier: 'medium', tierOrigin: 'persona' }));
    expect(line).toContain('уровень «Средняя» у персоны');
  });

  it('неизвестный tierOrigin (значение вне словаря): часть «уровень» не включается, «null» не интерполируется', () => {
    const line = formatEffectiveLine(preview({
      tier: 'medium',
      // Приведение — имитация ответа сервера источником вне union-типа
      tierOrigin: 'stage-cell' as unknown as ModelPreviewResponse['tierOrigin'],
    }));
    expect(line).not.toContain('null');
    expect(line).not.toContain('уровень');
    expect(line).toMatch(/^Сейчас пойдёт: .+ · модель — из ячейки персоны · усилие/);
  });
});

describe('effortSourceLabel — единый словарь источников', () => {
  it('четыре источника и пустое значение', () => {
    expect(effortSourceLabel('persona-cell')).toBe('из ячейки персоны');
    expect(effortSourceLabel('specialty-cell', 'Код-ревьюер')).toBe('из ячейки специальности «Код-ревьюер»');
    expect(effortSourceLabel('specialty-cell')).toBe('из ячейки специальности');
    expect(effortSourceLabel('persona-effort')).toBe('по умолчанию персоны');
    expect(effortSourceLabel(null)).toBe('по умолчанию CLI');
    expect(effortSourceLabel(undefined)).toBe('по умолчанию CLI');
    expect(effortSourceLabel('stage-cell')).toBe('по умолчанию CLI');
  });
});
