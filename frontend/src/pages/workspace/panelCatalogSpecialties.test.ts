// R · Реестр под рельс (шаги F, G): разделу хаба «Специальности» заведён ключ
// specialtiesList — он стоит везде, где personasList (PANEL_KEYS, PANEL_META,
// PANEL_HOME, собственный набор ключей), и свой стор specialtiesPanels. Экраны
// на этом шаге не меняются: монтаж панелей — F, G.
import { describe, it, expect, vi } from 'vitest';
import {
  PANEL_KEYS, PANEL_META, PANEL_HOME, SPECIALTIES_KEYS, isPanelKey, panelHome, panelMetaResolved,
} from './panelCatalog';

describe('R: ключ specialtiesList заведён везде, где personasList', () => {
  it('стоит в PANEL_KEYS, isPanelKey его узнаёт', () => {
    expect(PANEL_KEYS as readonly string[]).toContain('specialtiesList');
    expect(isPanelKey('specialtiesList')).toBe(true);
  });

  it('PANEL_META: заголовок «Специальности», иконка не занята другой панелью', () => {
    const meta = PANEL_META.specialtiesList;
    expect(meta.title).toBe('Специальности');
    expect(meta.Icon).toBeDefined();
    // Дубль иконки сделал бы две разные панели рельсы похожими одна на другую
    const sameIcon = Object.entries(PANEL_META).filter(([, m]) => m.Icon === meta.Icon);
    expect(sameIcon.map(([k]) => k)).toEqual(['specialtiesList']);
  });

  it('PANEL_HOME: домашняя зона — left (как у personasList)', () => {
    expect(PANEL_HOME.specialtiesList).toBe('left');
    expect(panelHome('specialtiesList')).toBe('left');
  });

  it('SPECIALTIES_KEYS — ровно один ключ', () => {
    expect(SPECIALTIES_KEYS).toEqual(['specialtiesList']);
  });

  it('мету читают через panelMetaResolved: заголовок из реестра, не fallback', () => {
    expect(panelMetaResolved('specialtiesList').title).toBe('Специальности');
  });
});

describe('R: стор specialtiesPanels при чистом localStorage', () => {
  it('открывает specialtiesList слева', async () => {
    // Сторы создаются на уровне модуля и читают localStorage при импорте, а тесты
    // гоняются в среде node — каждый случай переимпортирует модуль со своим
    // стабом хранилища (здесь — пустое, «чистый localStorage»)
    vi.resetModules();
    vi.stubGlobal('localStorage', {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
      clear: () => {},
      key: () => null,
      get length() { return 0; },
    });
    try {
      const mod = await import('./panelStackState');
      const zones = mod.specialtiesPanels.getZones();
      expect(zones.left.layout.flat()).toContain('specialtiesList');
      expect(zones.right.layout.flat()).not.toContain('specialtiesList');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});