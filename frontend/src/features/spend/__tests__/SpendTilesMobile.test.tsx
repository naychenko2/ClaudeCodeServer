// Х8 · расход плитками 2×2 (критерий c2): при ширине 360 ровно 4 плитки в сетке
// 2×2. Компонент мобильный по построению — рендерится только в мобильной ветке
// SpendOverview (десктоп и планшет получают прежний hero), поэтому ширина 360
// здесь не параметр, а условие применения. Геометрия сетки — в inline-стиле.
// Окружение — node + renderToStaticMarkup (как в FaceOverlay.test.tsx): DOM не нужен.

import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SpendTilesMobile } from '../SpendTilesMobile';
import type { SpendOverviewResponse } from '../types';

const data = (over: Partial<SpendOverviewResponse> = {}): SpendOverviewResponse => ({
  from: '2026-11-01', to: '2026-12-01', detailDays: 30, windowStart: '2026-11-01',
  allUsers: false,
  totals: { input: 100, output: 50, cacheRead: 400, cacheCreation: 50, total: 600 },
  turns: 312,
  falGenerations: 0,
  costUsd: 4.1,
  byDay: [],
  cards: { projects: [], models: [], chats: [], personas: [], sources: [], providers: [] },
  topTurns: [],
  ...over,
});

const html = (d: SpendOverviewResponse) => renderToStaticMarkup(createElement(SpendTilesMobile, { data: d }));

describe('SpendTilesMobile: сетка 2×2', () => {
  it('при ширине 360 ровно 4 плитки в сетке 2×2', () => {
    const h = html(data());
    // Сетка — ровно две равные колонки (2×2: четыре плитки, две в ряд).
    // Якорь снизу: «1fr 1fr 1fr» (три колонки) под строкой не считается
    expect(h).toMatch(/grid-template-columns:\s*1fr 1fr(?![\d\s])/);
    // Ровно четыре плитки — ни больше, ни меньше
    const tiles = h.match(/data-testid="spend-tile"/g) ?? [];
    expect(tiles.length).toBe(4);
    // Все четыре подписи на месте
    for (const label of ['Токены', 'Деньги', 'Кэш', 'Ходов']) {
      expect(h).toContain(label);
    }
  });

  it('значения плиток: токены, деньги, доля кэша, ходы', () => {
    const h = html(data());
    // Кэш: (400+50)/(100+50+400+50) = 75 %
    expect(h).toContain('75 %');
    expect(h).toContain('$4.10');
    expect(h).toContain('312');
  });

  it('деньги без поля costUsd — «—», бэк отдаёт не всегда', () => {
    const h = html(data({ costUsd: null }));
    expect(h).toContain('—');
    // Остальные три плитки на месте
    expect((h.match(/data-testid="spend-tile"/g) ?? []).length).toBe(4);
  });
});