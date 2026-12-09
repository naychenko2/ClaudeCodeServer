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
// null — стек не участвует: раздел вне стека, стек пуст, вершина — корень таба
// либо вершина/основание принадлежат ДРУГОМУ разделу того же таба («Ещё» — группа
// разных разделов: выбранный раздел сильнее памяти стека); вызывающий строит dest
// по-старому. Возврат на таб «Ещё» с ЧУЖОГО таба — не «выбор раздела», а память
// таба: вершина группы принимается любой (t === 'more' при hubTab вне группы).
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
    if (!snap) return null;
    // Основание стека — либо корень самого таба (#/more), либо экран того же
    // раздела, что и цель. Группа «Ещё» — разные разделы на одном табе: основание
    // '#/notes' не должно подменять собой «Ещё» (дефект b4033d4a — тап по табу
    // «Ещё» из «Заметок» reset'ил стек к «Заметкам» и оставлял на них).
    if (base !== TAB_ROOT_HASH[key] && hubTabOfSnapshot(snap) !== t) return null;
    return { dest: snap, tab: hubTabOfSnapshot(snap) };
  }
  if (t === hubTab) return null;
  const stack = readTabStack(key);
  const top = stack[stack.length - 1];
  if (!top || top === TAB_ROOT_HASH[key]) return null;
  const snap = snapshotFromHash(top);
  // Вершину чужого раздела не подставляем: «Заметки» и «Персоны» живут на одном
  // табе «Ещё», но выбранный раздел сильнее памяти стека (b4033d4a: тап «Персоны»
  // из «Заметок» открывал «Заметки»). Глубина СВОЕГО раздела восстанавливается.
  // Исключение — возврат на таб «Ещё» с ДРУГОГО таба (t === 'more', а текущий раздел
  // вне группы): это и есть память таба — «переключение на другой таб и обратно
  // возвращает на тот же экран» (screens-hub.md). Ветку не путать с тапом по табу
  // «Ещё» изнутри группы: там hubTab из группы, и остаётся меню «Ещё» (симптом b4033d4a).
  const backToGroupTab = t === 'more' && tabKeyOf(hubTab) !== 'more';
  if (snap && hubTabOfSnapshot(snap) !== t && !backToGroupTab) return null;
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
