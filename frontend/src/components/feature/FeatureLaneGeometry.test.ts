// Геометрия дорожек/оси (FeatureLaneGeometry) — числа перенесены из теста
// «Хронологии» (FeatureTimelineTab.test.ts, GC-F5cR): ось обязана лежать ровно над
// дорожкой, а порог плотного режима меряет ту же шкалу. Числа закреплены здесь —
// это единственный оставшийся потребитель геометрии (дорожки в «Времени и сроке»).
// Мутации: поменять COL_NAME/GRID_GAP в модуле → краснеют десктопные 286/116 и 878;
// поднять MIN_SCALE_W → краснеет «порог».

import { describe, it, expect } from 'vitest';
import { laneAxisInsets, laneScaleWidth, MIN_SCALE_W } from './FeatureLaneGeometry';

describe('FeatureLaneGeometry: ось по колонке дорожек (GC-F5cR)', () => {
  it('десктоп: отступы оси = отступ строки + колонки сетки (24 + 250 + 12 | 104 + 12)', () => {
    // Числа — для опознания сдвига: 24 (отступ строки) + 250 (имя) + 12 (зазор).
    expect(laneAxisInsets(false)).toEqual({ left: 286, right: 116 });
  });

  it('360: ось встаёт по отступу строки, во всю ширину дорожки', () => {
    expect(laneAxisInsets(true)).toEqual({ left: 24, right: 0 });
  });

  it('ширина шкалы = ширина дорожки (порог плотного режима меряет ту же шкалу)', () => {
    // 1280: дорожка 878 px (286 | … | 116), шкала — та же ширина.
    expect(laneScaleWidth(1280, false)).toBe(878);
    // 360: дорожка 336 px (24 | … | 0).
    expect(laneScaleWidth(360, true)).toBe(336);
  });

  it('порог плотного режима — 690 px самой шкалы (не окна)', () => {
    expect(MIN_SCALE_W).toBe(690);
    // 1280: шкала 878 — не плотная; контейнер уже порога по ширине шкалы — плотная.
    expect(laneScaleWidth(1280, false) >= MIN_SCALE_W).toBe(true);
    expect(laneScaleWidth(900, false) < MIN_SCALE_W).toBe(true);
  });
});
