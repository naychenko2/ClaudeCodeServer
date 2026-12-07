import { describe, it, expect } from 'vitest';
import { PROJECT_RAIL_KEYS, projectPanelCatalogKeys, PANEL_META } from './panelCatalog';

describe('Рельса мобильной шторки проекта (П1)', () => {
  it('на рельсе ровно 5 кнопок в порядке Файлы, Задачи, Изменения, Команда, «Все панели»', () => {
    // 4 панели рельсы; пятая «Все панели» — режим шторки, рисуется ею самой
    expect([ ...PROJECT_RAIL_KEYS, '__all__' ]).toEqual(['files', 'tasks', 'changes', 'team', '__all__']);
  });

  it('«Документы» и «История решений» есть в каталоге; выключенная подсистема пропадает', () => {
    const all = () => true;
    const catalog = projectPanelCatalogKeys(all);
    // Метки панелей — из общего реестра
    expect(PANEL_META.docs.title).toBe('Документация');
    expect(PANEL_META.dossiers.title).toBe('История решений');
    expect(catalog).toContain('docs');
    expect(catalog).toContain('dossiers');
    // Выключенная подсистема пропадает: у dossiers гейт dossiers, у changes — git
    const noDossiers = projectPanelCatalogKeys(k => k !== 'dossiers');
    expect(noDossiers).not.toContain('dossiers');
    const noGit = projectPanelCatalogKeys(k => k !== 'git');
    expect(noGit).not.toContain('changes');
  });
});
