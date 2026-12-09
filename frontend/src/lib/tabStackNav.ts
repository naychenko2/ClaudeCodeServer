// Мост «стек таба ↔ nav-снимки» (Ф3д, ревью R-Ф3 п.1): экранная сторона стека таба.
// Стек на каждый таб (lib/tabStack) подключается к навигации App: глубина таба
// зеркалится в стек, возврат на таб открывает вершину стека, повторный тап —
// к основанию стека [stack[0]] (корню раздела). Здесь — чистые функции моста,
// App зовёт их из слушателя NAV_CHANGE_EVENT и switchHubTab.

import { readTabStack, resetTabStack, syncTabStack, type TabKey } from './tabStack';
import { snapshotFromHash } from './nav';
import { isModuleTab, MORE_ROW_TABS, type HubTabValue } from '../components/hubTabsModel';
import type { NavSnapshot } from './nav';

// Таб стека для значения хаб-вкладки: chats → chats; projects/wall → projects (стек
// для проектов НЕ ведём — свои механизмы памяти: wallReturn/OPEN_PROJECT_KEY, двойная
// система со стеком дала бы расхождение); calendar → tasks; «Ещё»-группа (GROUPS +
// module:*) → more; specialties/notifications — вне стека, возврат — корень.
export function tabKeyOf(v: HubTabValue): TabKey | null {
  switch (v) {
    case 'chats': return 'chats';
    case 'projects':
    case 'wall': return 'projects';
    case 'calendar': return 'tasks';
    case 'more': return 'more';
    case 'specialties': case 'notifications': return null;
    default: return MORE_ROW_TABS.includes(v) || isModuleTab(v) ? 'more' : null;
  }
}

// Корень таба — hash, с которого стек начинается: «назад» с последней глубины
// открывает его; reset к основанию сохраняет stack[0]
export const TAB_ROOT_HASH: Record<TabKey, string> = {
  chats: '#/chats',
  projects: '#/projects',
  tasks: '#/calendar',
  more: '#/more',
};

// Значение хаб-вкладки от снимка (восстановление вершины стека): экраны «Ещё»-группы
// несут свои значения вкладки (notes/spend — `subsystem:{key}`), остальное — фиксированные.
export function hubTabOfSnapshot(s: NavSnapshot): HubTabValue {
  switch (s.screen) {
    case 'notes': return 'subsystem:notes';
    case 'spend': return 'subsystem:spend';
    case 'module': return s.moduleId ? `module:${s.moduleId}` : 'more';
    case 'project': return 'projects'; // недостижимо: project-маршруты в стек не пишутся
    default: return s.screen;
  }
}

// Навигация по стеку для switchHubTab. toRoot — повторный тап по активному табу:
// стек к основанию [stack[0]] (п.2 вердикта R-Ф3), открываем основание — корень
// раздела, в котором человек был. Иначе при смене таба стека — вершина стека
// целевого таба (≠ корень таба): «возврат на таб открывает тот же экран» (п.1).
// null — стек не участвует: раздел вне стека, стек пуст или вершина — корень таба;
// вызывающий строит dest по-старому.
export function stackDestForTab(
  t: HubTabValue,
  hubTab: HubTabValue,
  toRoot: boolean,
): { dest: NavSnapshot; tab: HubTabValue } | null {
  const key = tabKeyOf(t);
  if (!key || key === 'projects') return null;
  if (toRoot) {
    resetTabStack(key);
    const base = readTabStack(key)[0];
    const snap = base ? snapshotFromHash(base) : null;
    return snap ? { dest: snap, tab: hubTabOfSnapshot(snap) } : null;
  }
  if (t === hubTab) return null;
  const stack = readTabStack(key);
  const top = stack[stack.length - 1];
  if (!top || top === TAB_ROOT_HASH[key]) return null;
  const snap = snapshotFromHash(top);
  return snap ? { dest: snap, tab: hubTabOfSnapshot(snap) } : null;
}

// Зеркало стека по адресу (Ф3д): таб берётся из САМОГО hash, а не из текущего раздела.
// Причина — навигационное событие приходит синхронно, РАНЬШЕ перерисовки смены таба:
// таб из замыкания App оказался бы старым, и адрес нового раздела записался бы в стек
// покинутого (возврат на таб открывал бы чужой экран). Адрес чужого таба или раздела
// вне стека (проекты, «Уведомления», «Специальности») стек не трогает — уход с таба
// экран сохраняет. Сюда же идут браузерные «назад/вперёд» (popstate): hash уже новый,
// поэтому «навигация вверх» снимает вершину стека.
export function syncTabStackFromHash(hash: string): void {
  const snap = snapshotFromHash(hash);
  if (!snap) return;
  const tab = tabKeyOf(hubTabOfSnapshot(snap));
  if (!tab || tab === 'projects') return;
  syncTabStack(tab, hash, TAB_ROOT_HASH[tab]);
}
