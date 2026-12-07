import { describe, it, expect, beforeEach } from 'vitest';
import { defaultHubTabs, subsystemTabValue, activeTabFor, GROUPS } from '../../components/hubTabsModel';
import type { SubsystemManifest } from '../subsystems/registryCore';
import { isSubsystemEnabled, setAllSubsystems, __resetSubsystems } from '../subsystems';

// Минимальные манифесты: defaultHubTabs смотрит только на `tab`, `key`, `order`.
// Полноценный `tab.component` в модели не нужен — важно лишь его НАЛИЧИЕ.
const withTab = (key: string, order: number): SubsystemManifest => ({
  key, title: key, order, tab: {} as unknown as SubsystemManifest['tab'],
});
const withoutTab = (key: string, order: number): SubsystemManifest => ({ key, title: key, order });

describe('defaultHubTabs: набор вкладок таббара из реестра', () => {
  beforeEach(() => { __resetSubsystems(); });

  it('пустой реестр — только фиксированные вкладки, без падения', () => {
    expect(defaultHubTabs([])).toEqual(['chats', 'projects', 'calendar', 'personas']);
  });

  it('подсистемная вкладка встаёт по order — 35 между calendar (30) и personas (50)', () => {
    const tabs = defaultHubTabs([withTab('notes', 35)]);
    expect(tabs).toEqual(['chats', 'projects', 'calendar', 'subsystem:notes', 'personas']);
    expect(tabs.indexOf(subsystemTabValue('notes'))).toBe(3);
  });

  it('подсистема без `tab` пилюли не даёт', () => {
    expect(defaultHubTabs([withoutTab('hidden', 35)])).toEqual(['chats', 'projects', 'calendar', 'personas']);
  });

  it('подсистема с noPill: true не попадает в набор пилюль/таббара', () => {
    const noPill: SubsystemManifest = {
      key: 'spend', title: 'Аналитика', order: 90, noPill: true,
      tab: {} as unknown as SubsystemManifest['tab'],
    };
    const tabs = defaultHubTabs([noPill]);
    expect(tabs).not.toContain(subsystemTabValue('spend'));
    expect(tabs).toEqual(['chats', 'projects', 'calendar', 'personas']);
  });

  it('подсистема БЕЗ noPill (аналог Notes) попадает в таббар', () => {
    const normal: SubsystemManifest = {
      key: 'notes', title: 'Заметки', order: 35,
      tab: {} as unknown as SubsystemManifest['tab'],
    };
    const tabs = defaultHubTabs([normal]);
    expect(tabs).toContain(subsystemTabValue('notes'));
    expect(tabs).toEqual(['chats', 'projects', 'calendar', 'subsystem:notes', 'personas']);
  });

  it('выключенная подсистема не проходит гейт isSubsystemEnabled', () => {
    const subs = [withTab('notes', 35)];
    // выключена (стор пуст — fail-closed): активных подсистем нет
    const off = defaultHubTabs(subs.filter(m => isSubsystemEnabled(m.key)));
    expect(off).not.toContain(subsystemTabValue('notes'));
    expect(off).toEqual(['chats', 'projects', 'calendar', 'personas']);
    // включена — вкладка появляется
    setAllSubsystems(['notes']);
    const on = defaultHubTabs(subs.filter(m => isSubsystemEnabled(m.key)));
    expect(on).toContain(subsystemTabValue('notes'));
  });
});

// Ф3д, п.3 вердикта R-Ф3: подсветка таба «Ещё» берётся из списка строк GROUPS,
// а не дефолтом — раздел, которого нет в «Ещё», не подсвечивает таб.
describe('activeTabFor — подсветка таба из списка «Ещё»', () => {
  it('прямые табы мапятся сами, «Задачи» — calendar', () => {
    expect(activeTabFor('chats')).toBe('chats');
    expect(activeTabFor('projects')).toBe('projects');
    expect(activeTabFor('wall')).toBe('projects');
    expect(activeTabFor('calendar')).toBe('tasks');
    expect(activeTabFor('more')).toBe('more');
  });

  it('разделы «Ещё»-группы (GROUPS) подсвечивают таб «Ещё»', () => {
    expect(activeTabFor('home')).toBe('more');
    expect(activeTabFor('subsystem:notes')).toBe('more');
    expect(activeTabFor('subsystem:spend')).toBe('more');
    expect(activeTabFor('personas')).toBe('more');
    expect(activeTabFor('knowledge')).toBe('more');
    expect(activeTabFor('telemetry')).toBe('more');
    expect(activeTabFor('module:x')).toBe('more');
  });

  it('раздел вне «Ещё» (specialties, notifications) — активного таба нет', () => {
    expect(activeTabFor('specialties')).toBeNull();
    expect(activeTabFor('notifications')).toBeNull();
  });
});

// Х8д (вердикт R-Х8 п.2): строка «Модули» в группе «Рабочее место» — вход на экран
// #/modules из «Ещё». Без неё ModulesList (тумблеры per-user) недостижим.
describe('GROUPS: «Рабочее место» содержит «Модули»', () => {
  it('строка есть, таб «Ещё» подсвечивается', () => {
    const g = GROUPS.find(x => x.title === 'Рабочее место');
    expect(g?.rows.map(r => r.key)).toEqual(['wall', 'modules']);
    expect(g?.rows.find(r => r.key === 'modules')?.label).toBe('Модули');
    expect(activeTabFor('modules')).toBe('more');
  });
});
