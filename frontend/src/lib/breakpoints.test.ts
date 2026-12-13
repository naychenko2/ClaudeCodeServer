// Единый порог мобильной раскладки — источник выбора «мобильная/десктопная» версия
// оболочки для всех потребителей (App, хабы, WorkspacePage, PanelZone, Modal и т.д.).
// Политика (docs/tablet-layout-decision.md §6, продуктовое решение 13.12.2026):
// полоса ширин складных устройств (Galaxy Z Fold 8, ~570–620 CSS по расчёту
// docs/design/target-devices.md) не должна разрезаться порогом — иначе
// складывание/разворот и хром браузера перещёлкивают версии оболочки
// («то десктопная, то мобильная»); вторая граница — Galaxy Z Fold 7: живой
// замер 673 CSS остаётся десктопной (решение 4150c038a), поэтому порог — 640.
// Тест фиксирует оба края решения: 620 — мобильная, 673 — десктопная.
import { describe, expect, it } from 'vitest';
import { GEN_PANEL_INLINE_MIN, MOBILE_MAX, MOBILE_QUERY, TABLET_MAX, TABLET_WIDE_MIN } from './breakpoints';

// Полоса Fold 8 в развороте: расчёт ~570–620 CSS при неопределённом DPR 3–3.25
// (target-devices.md: живой замер восьмёрки — открытый вопрос; порог 640
// закрывает полосу при любом исходе замера).
const FOLD8_BAND = Array.from({ length: 51 }, (_, i) => 570 + i); // 570..620

// Семантика matchMedia-запроса «(max-width: Npx)»: условие width ≤ N. Читаем само
// строковое значение запроса — подмена запроса ловится, а не только число MOBILE_MAX.
function matchesMobileQuery(query: string, width: number): boolean {
  const m = /^\(max-width: (\d+)px\)$/.exec(query);
  if (!m) throw new Error(`неизвестный формат запроса: ${query}`);
  return width <= Number(m[1]);
}

describe('MOBILE_MAX — единый порог мобильной раскладки', () => {
  it('полоса Fold 8 (570–620) целиком в мобильной зоне: при любой ширине полосы раскладка одна', () => {
    for (const w of FOLD8_BAND) {
      expect(matchesMobileQuery(MOBILE_QUERY, w), `ширина ${w} — внутри полосы Fold 8`).toBe(true);
    }
  });

  it('оба края продукта: 620 — мобильная (Fold 8), 673 — десктопная (Fold 7, живой замер)', () => {
    // Возврат порога к 700 краснит этот тест на второй проверке: Fold 7
    // (решение 4150c038a) обязан остаться в десктопной зоне.
    expect(matchesMobileQuery(MOBILE_QUERY, 620)).toBe(true);
    expect(matchesMobileQuery(MOBILE_QUERY, 673)).toBe(false);
  });

  it('граница включительная: ровно MOBILE_MAX — мобильная, MOBILE_MAX+1 — десктопная', () => {
    expect(matchesMobileQuery(MOBILE_QUERY, MOBILE_MAX)).toBe(true);
    expect(matchesMobileQuery(MOBILE_QUERY, MOBILE_MAX + 1)).toBe(false);
  });

  it('запрос строится из порога — единый источник, без отдельных чисел у потребителей', () => {
    expect(MOBILE_QUERY).toBe(`(max-width: ${MOBILE_MAX}px)`);
  });

  it('полосы порогов не пересекаются: mobile < широкий планшет ≤ планшет, ген-панель выше mobile', () => {
    expect(MOBILE_MAX).toBeLessThan(TABLET_WIDE_MIN);
    expect(TABLET_WIDE_MIN).toBeLessThanOrEqual(TABLET_MAX);
    expect(GEN_PANEL_INLINE_MIN).toBeGreaterThan(MOBILE_MAX);
  });
});