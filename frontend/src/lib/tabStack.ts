// Стек таба каркаса Г (screens-hub.md, «Правила переходов»): у каждого таба свой стек
// экранов — переключение на другой таб и обратно возвращает на тот же экран, повторный
// тап по активному табу ведёт к корню раздела. Хранение — sessionStorage `cc_tabstack`:
// ОДИН ключ, внутри объект по ключам табов — { [tabKey]: string[] }.
//
// Почему не ключ на весь набор: быстрые тапы по двум табам — два read-modify-write
// подряд, и общий массив «стек всех табов» при такой гонке теряет экран: второй тап
// перезаписывает стек первого. Раздельная запись по ключу таба (свежий объект читается
// ПЕРЕД записью, обновляется ровно свой ключ) — чужие стеки не перезаписываются.

// Ключи табов таббара каркаса Г. «Задачи» — это раздел calendar (сегменты
// «Список · Доска · Календарь» — волна экранов задач); AI — заглушка входа без стека.
export type TabKey = 'chats' | 'projects' | 'tasks' | 'more';

// Ключ sessionStorage
export const TAB_STACK_STORAGE_KEY = 'cc_tabstack';

// Маршруты, где таббара нет (экран отдан целиком): чат, файл, дифф, коммит, документ,
// ридер, редактор заметки, картинка, MIDI, «Разговор без рук». Единый список: каждый
// соседний шаг (П4/П5/П6/Х6/П6/Ч6/Ч7) дописывает свой маршрут и тест здесь.
// «#/chats/» с трейлинг-слэшем: список чатов `#/chats` остаётся разделом с таббаром,
// а конкретный чат `#/chats/{id}` — экраном без него.
export const HIDE_TABBAR: string[] = ['#/chats/'];

// Читает стек таба. Битый JSON → пустой стек, отказ хранилища → пустой стек, без
// исключений: приложение не должно падать на старте из-за хранилища.
export function readTabStack(tab: TabKey): string[] {
  return readAll()[tab] ?? [];
}

// Записывает стек таба. Перед записью читает СВЕЖИЙ объект из sessionStorage и
// обновляет ровно свой ключ — быстрые тапы по двум табам не теряют экраны друг друга.
export function writeTabStack(tab: TabKey, stack: string[]): void {
  const all = readAll();
  all[tab] = stack;
  writeAll(all);
}

// Повторный тап по активному табу — стек к корню (в макете: stacks[v] = [stacks[v][0]]).
export function resetTabStack(tab: TabKey): void {
  writeTabStack(tab, []);
}

// Записывает маршрут вглубь в стек таба
export function pushTabRoute(tab: TabKey, route: string): void {
  const stack = readTabStack(tab);
  // Дубль подряд не плодим: повторный push того же экрана не растит стек
  if (stack[stack.length - 1] === route) return;
  stack.push(route);
  writeTabStack(tab, stack);
}

// Снимает верх экрана таба (возврат «назад» по стеку таба). Пустой стек → null:
// навигации нет — вызывающий остаётся на корне.
export function popTabRoute(tab: TabKey): string | null {
  const stack = readTabStack(tab);
  if (stack.length === 0) return null;
  const top = stack.pop()!;
  writeTabStack(tab, stack);
  return top;
}

// Читает весь объект стеков. Всё в try/catch: sessionStorage кидает при отключённом
// хранилище (приватный режим iOS), JSON.parse — на битом JSON.
function readAll(): Record<TabKey, string[]> | Record<string, string[]> {
  try {
    const raw = sessionStorage.getItem(TAB_STACK_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    // Не-объект (число, массив, строка) — как отсутствие данных
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Record<string, string[]>;
  } catch {
    return {};
  }
}

// Пишет весь объект стеков. Отказ хранилища (приватный режим) глушим — стек
// необязателен для работы навигации.
function writeAll(all: Record<string, string[]>): void {
  try {
    sessionStorage.setItem(TAB_STACK_STORAGE_KEY, JSON.stringify(all));
  } catch { /* хранилище недоступно — стек не сохранится, навигация работает */ }
}

// Правило «таббара нет» (screens-hub.md): единый список маршрутов HIDE_TABBAR.
// Префиксное совпадение по hash: `#/chats/abc` — чат без таббара, `#/chats` — раздел.
export function shouldHideTabbar(hash: string): boolean {
  return HIDE_TABBAR.some(prefix => hash.startsWith(prefix));
}
