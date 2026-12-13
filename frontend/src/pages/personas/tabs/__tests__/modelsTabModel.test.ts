// Вкладка «Модели и цепочки»: строка-модель из серверного превью — все поля
// (tierOrigin, effortSource, effortApplied, preset) показываются как есть,
// при ошибке маршрут не угадывается.

import { describe, expect, it } from 'vitest';
import type { ModelPreviewResponse } from '../../../../features/specialties/types';
import { buildChainRow, HOW_MODEL_CHOSEN, PREVIEW_ERROR_TEXT } from '../modelsTabModel';

// Полный ответ превью: модель от ячейки персоны, уровень у персоны, усилие из ячейки,
// значение — пресет «Основная» из трёх шагов
const FULL: ModelPreviewResponse = {
  model: 'claude-sonnet-4-5',
  source: 'persona-cell',
  tier: 'medium',
  tierOrigin: 'persona',
  preset: { id: 'pr1', name: 'Основная', steps: ['m1', 'm2', 'm3'], broken: false },
  chain: ['m1', 'm2', 'm3'],
  effort: 'high',
  effortSource: 'persona-cell',
  effortApplied: 'high',
};

describe('buildChainRow: состояния запроса', () => {
  it('загрузка — строка loading, маршрут пуст', () => {
    const row = buildChainRow('loading', null, { title: 'Новый чат' });
    expect(row.status).toBe('loading');
    expect(row.steps).toEqual([]);
  });

  it('ошибка — статус error, маршрут НЕ угадывается (пусто), текст честный', () => {
    const row = buildChainRow('error', null, { title: 'Новый чат' });
    expect(row.status).toBe('error');
    expect(row.steps).toEqual([]);
    expect(PREVIEW_ERROR_TEXT).toContain('не показан');
  });

  it('пустой резолв (model=null) — статус empty', () => {
    const row = buildChainRow('data', { ...FULL, model: null }, { title: 'Новый чат' });
    expect(row.status).toBe('empty');
  });
});

describe('buildChainRow: данные превью', () => {
  it('tierOrigin показывает источник уровня («у персоны»)', () => {
    const row = buildChainRow('data', FULL, { title: 'Средняя' });
    expect(row.status).toBe('ok');
    expect(row.tierOriginLine).toBe('Уровень: у персоны');
  });

  it('неизвестный tierOrigin — строки уровня нет, «null» никуда не интерполируется', () => {
    const row = buildChainRow('data', { ...FULL, tierOrigin: 'martian' as never }, { title: 'Средняя' });
    expect(row.tierOriginLine).toBeNull();
    // В показываемых строках «null» не интерполируется
    expect(`${row.tierOriginLine ?? ''}${row.sourceLine ?? ''}${row.headline ?? ''}`).not.toContain('null');
  });

  it('effortApplied даёт тег усилия, effortSource — источник в строке «Модель/Усилие»', () => {
    const row = buildChainRow('data', FULL, { title: 'Средняя' });
    expect(row.effortTag).toBe('Усилие: Высокий');
    expect(row.sourceLine).toContain('Модель: из ячейки персоны');
    expect(row.sourceLine).toContain('Усилие: из ячейки персоны');
  });

  it('пустое effortApplied — «Усилие по умолчанию»', () => {
    const row = buildChainRow('data', { ...FULL, effortApplied: null, effortSource: null }, { title: 'Средняя' });
    expect(row.effortTag).toBe('Усилие по умолчанию');
    expect(row.sourceLine).toContain('по умолчанию CLI');
  });

  it('пресет раскрывается: имя, порядок шагов, резерв есть', () => {
    const row = buildChainRow('data', FULL, { title: 'Средняя' });
    expect(row.presetName).toBe('Основная');
    expect(row.steps.map(s => s.id)).toEqual(['m1', 'm2', 'm3']);
    expect(row.noReserve).toBe(false);
    expect(row.presetBroken).toBe(false);
  });

  it('цепочки нет — одна модель и пометка «Без резерва»', () => {
    const row = buildChainRow('data', { ...FULL, chain: [], preset: null }, { title: 'Средняя' });
    expect(row.steps).toHaveLength(1);
    expect(row.noReserve).toBe(true);
    expect(row.presetName).toBeNull();
  });

  it('битый пресет — заголовок «цепочка удалена», маршрут не показывается', () => {
    const row = buildChainRow('data', {
      ...FULL, model: null, preset: { id: 'gone', name: 'Старая', steps: [], broken: true },
    }, { title: 'Средняя' });
    expect(row.status).toBe('ok');
    expect(row.presetBroken).toBe(true);
    expect(row.headline).toContain('Старая');
    expect(row.headline).toContain('удалена');
    expect(row.steps).toEqual([]);
  });

  it('источник модели «от специальности» несёт имя роли, без имени — без скобок', () => {
    const named = buildChainRow('data', { ...FULL, source: 'specialty-cell' }, { title: 'Средняя', specialtyName: 'Дизайнер' });
    expect(named.sourceLine).toContain('от специальности «Дизайнер»');
    const bare = buildChainRow('data', { ...FULL, source: 'specialty-cell' }, { title: 'Средняя' });
    expect(bare.sourceLine).toContain('от специальности');
    expect(bare.sourceLine).not.toContain('«');
  });

  it('строка-итог «Сейчас пойдёт» собирается из полей превью', () => {
    const row = buildChainRow('data', FULL, { title: 'Средняя' });
    expect(row.headline).toContain('Сейчас пойдёт');
    expect(row.headline).toContain('уровень «Средняя» у персоны');
    expect(row.headline).toContain('усилие из ячейки персоны');
  });
});

describe('подписи вкладки', () => {
  it('блок «Как выбирается модель» — текст из макета', () => {
    expect(HOW_MODEL_CHOSEN.summary).toBe('Как выбирается модель');
    expect(HOW_MODEL_CHOSEN.text).toContain('уровень этапа, персоны, специальности');
  });
});