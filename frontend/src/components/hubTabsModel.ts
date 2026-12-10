// Чистая модель таббара хаба: типы значений вкладок, порядок и сборка набора.
// Отделена от компонента HubTabs (тот тянет lucide/PillSwitch/реестр) — чтобы
// порядок и фильтрацию подсистемных вкладок можно было покрыть тестом без DOM.
//
// Подсистемы сюда приходят уже как список манифестов: фильтрация по показателю
// включённости (isSubsystemEnabled) — забота вызывающего (HubTabs/HubHeader).

import type { SubsystemManifest } from '../lib/subsystems/registryCore';
import type { TabKey } from '../lib/tabStack';

// Фиксированные (ядровые) разделы хаба. Подсистемные вкладки (например, «Заметки»)
// в этот union НЕ входят — они приходят из реестра как динамические значения
// `subsystem:{key}` (см. SubsystemTab) и вставляются по manifest.order.
export type HubTab = 'home' | 'chats' | 'wall' | 'modules' | 'projects' | 'calendar' | 'personas' | 'specialties' | 'knowledge' | 'notifications' | 'telemetry' | 'more';

// Значение таба хаба: фиксированный раздел ЛИБО внешний модуль (`module:{id}`, ТЗ R6)
// ЛИБО раздел подсистемы (`subsystem:{key}`).
export type SubsystemTab = `subsystem:${string}`;
export type HubTabValue = HubTab | `module:${string}` | SubsystemTab;

export function isModuleTab(v: HubTabValue): v is `module:${string}` {
  return typeof v === 'string' && v.startsWith('module:');
}
export function moduleIdOf(v: HubTabValue): string | null {
  return isModuleTab(v) ? v.slice('module:'.length) : null;
}
export function isSubsystemTab(v: HubTabValue): v is SubsystemTab {
  return typeof v === 'string' && v.startsWith('subsystem:');
}
export function subsystemKeyOf(v: HubTabValue): string | null {
  return isSubsystemTab(v) ? v.slice('subsystem:'.length) : null;
}
export function subsystemTabValue(key: string): SubsystemTab {
  return `subsystem:${key}`;
}

// Порядок разделов таббара — общий для фиксированных и подсистемных вкладок
// (у подсистемы — её manifest.order). Задаёт ПОЗИЦИЮ: «Заметки» (order 35) встают
// между «Календарём» (30) и «Персонами» (50).
const FIXED_TABBAR_ORDER: Record<HubTab, number> = {
  home: 0, chats: 10, projects: 20, wall: 25, modules: 26, calendar: 30,
  personas: 50, specialties: 60, knowledge: 70, notifications: 80, telemetry: 100, more: 105,
};
// Фиксированные разделы, получающие вкладку в таббаре. «Домой», «Знания»,
// «Уведомления», «Специальности», «Аналитика» и «Телеметрия» вкладок не имеют —
// вход к ним живёт в шапке (логотип, колокольчик, меню аватара). «Стена» — рабочий
// режим раздела проектов (подсвечивает пилюлю «Проекты»), «Модули» — раздел из
// группы «Рабочее место» экрана «Ещё»: своей вкладки таббара тоже нет.
const FIXED_TABBAR: HubTab[] = ['chats', 'projects', 'calendar', 'personas'];

// Полный набор вкладок таббара: фиксированные разделы + вкладки подсистем,
// отсортированные по order. Подсистема БЕЗ `tab` в таббар не попадает вовсе
// (иначе пилюля вела бы в раздел, которого нет). Подсистема с `noPill` —
// аналогично: раздел существует, но пилюля в таббаре ему не положена.
// Структурный набор без гейта включённости — фильтр по isSubsystemEnabled
// на стороне вызывающего.
export function defaultHubTabs(subs: SubsystemManifest[]): HubTabValue[] {
  const fixed = FIXED_TABBAR.map(t => ({ v: t as HubTabValue, o: FIXED_TABBAR_ORDER[t] }));
  const sub = subs
    .filter(m => m.tab && !m.noPill)
    .map(m => ({ v: subsystemTabValue(m.key) as HubTabValue, o: m.order }));
  return [...fixed, ...sub].sort((a, b) => a.o - b.o).map(x => x.v);
}

// === Состав «Ещё» (Ф3) — модель навигации хаба, страница только рендерит ===
// Группы и строки экрана «Ещё» (screens-hub.md «Ещё · раздел»). Единый источник
// подсветки таба «Ещё» (ревью R-Ф3, п.3): подсвечен таб, в списке которого есть
// раздел — MobileTabBar берёт состав из MORE_ROW_TABS (плоский список строк GROUPS),
// а не дефолтом. Гейты строк (выключенная подсистема, админ-only «Телеметрия») —
// забота вызывающего (MorePage).
export interface MoreRow {
  key: string;
  label: string;
  tab: HubTabValue;
}
export interface MoreGroup { title: string; rows: MoreRow[] }

export const GROUPS: MoreGroup[] = [
  {
    title: 'Каждый день',
    rows: [
      { key: 'home', label: 'Главная', tab: 'home' },
      { key: 'notes', label: 'Заметки', tab: subsystemTabValue('notes') },
      { key: 'personas', label: 'Персоны', tab: 'personas' },
    ],
  },
  {
    title: 'Данные',
    rows: [
      { key: 'knowledge', label: 'Знания', tab: 'knowledge' },
      { key: 'spend', label: 'Расход', tab: subsystemTabValue('spend') },
      { key: 'telemetry', label: 'Телеметрия', tab: 'telemetry' },
    ],
  },
  {
    title: 'Рабочее место',
    rows: [
      { key: 'wall', label: 'Стена', tab: 'wall' },
      // Экран «Модули» (список модулей + per-user тумблеры видимости): вход из
      // «Ещё» и диплинк #/modules (Х8д, вердикт R-Х8 п.2 — без строки ModulesList
      // оставался мёртвым кодом)
      { key: 'modules', label: 'Модули', tab: 'modules' },
    ],
  },
];

// Табы-разделы «Ещё» — плоский список строк GROUPS
export const MORE_ROW_TABS: HubTabValue[] = GROUPS.flatMap(g => g.rows.map(r => r.tab));

// === Вид мобильного хаба «Чаты»: список · по проектам · по фичам ===
// Выбор живёт отдельно от фильтров списка: фильтры (поиск, чип, архив) — про «какие
// чаты», вид — про «как их разложить». Поэтому смена вида не трогает search/чипы,
// а хранится своим ключом (переживает перезагрузку и не сбрасывается «Сбросить всё»).
export type ChatsHubView = 'list' | 'projects' | 'features';

// Порядок и подписи сегментов переключателя — один источник для UI и тестов.
export const CHATS_HUB_VIEWS: { key: ChatsHubView; label: string }[] = [
  { key: 'list', label: 'Список' },
  { key: 'projects', label: 'По проектам' },
  { key: 'features', label: 'По фичам' },
];

export const CHATS_HUB_VIEW_KEY = 'cc_chats_hub_view';

// Чтение выбора: мусор/незнакомое значение (в т.ч. с прошлых версий) — 'list'.
export function loadChatsHubView(): ChatsHubView {
  try {
    const raw = localStorage.getItem(CHATS_HUB_VIEW_KEY);
    return CHATS_HUB_VIEWS.some(v => v.key === raw) ? (raw as ChatsHubView) : 'list';
  } catch {
    return 'list';
  }
}

export function persistChatsHubView(view: ChatsHubView): void {
  try {
    localStorage.setItem(CHATS_HUB_VIEW_KEY, view);
  } catch { /* квота/приватный режим — вид просто не переживёт перезагрузку */ }
}

// Таб таббара для значения хаб-вкладки (Ф3д): прямые табы и «Задачи» (раздел calendar);
// «Ещё»-группа (GROUPS + внешние модули) подсвечивает таб «Ещё»;
// «Уведомления» и «Специальности» — вне списка «Ещё» — активного таба нет.
export function activeTabFor(value: HubTabValue): TabKey | null {
  if (value === 'chats') return 'chats';
  if (value === 'projects' || value === 'wall') return 'projects';
  if (value === 'calendar') return 'tasks';
  if (value === 'more') return 'more';
  if (value === 'specialties' || value === 'notifications') return null;
  return GROUPS.flatMap(g => g.rows).some(r => r.tab === value) || isModuleTab(value) ? 'more' : null;
}
