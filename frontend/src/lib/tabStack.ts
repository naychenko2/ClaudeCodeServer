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
// ридер, редактор заметки, картинка, MIDI, «Разговор без рук», новый проект (В3).
// Единый список: каждый соседний шаг (П4/П5/П6/Х6/П6/Ч6/Ч7/В2/В3) дописывает свой
// маршрут и тест здесь.
// «#/chats/» и «#/notes/» с трейлинг-слэшем: списки `#/chats` и `#/notes` остаются
// разделами с таббаром, а конкретный чат `#/chats/{id}` и редактор заметки
// `#/notes/{id}` — экранами без него (инвариант Ф3: таббара нет в редакторе заметки).
// «#/new-project» (В3, screens-onboarding.md «Новый проект»): ТОЧНЫЙ маршрут экрана
// создания проекта — подпутей у него нет, поэтому без трейлинг-слэша. Разбирается
// parseHash в null (не раздел хаба): App-навигацию не трогает, таббар гасит только
// shouldHideTabbar. Открыт диалог — hash стоит, закрыт — history.back() на прежний.
export const NEW_PROJECT_HASH = '#/new-project';
// П6 (screens-project.md «Документ» и «Ридер»): документ и ридер — экраны без таббара
// (инвариант Ф3). Маршруты-префиксы с трейлинг-слэшем: адрес несёт ключ экрана
// (путь документа — существующий; URL статьи). parseHash их не разбирает (неизвестный
// первый сегмент → null): App-навигацию не трогает, таббар гасит только
// shouldHideTabbar — тот же приём, что у #/new-project (В3).
export const DOC_HASH_PREFIX = '#/doc/';
export const READER_HASH_PREFIX = '#/reader/';
// Ч6 (screens-chat.md «Картинка экраном» и «MIDI-редактор»): тап по картинке в ленте
// и MIDI-редактор — экраны без таббара. Маршруты-префиксы с трейлинг-слэшем: адрес
// несёт ключ экрана (адрес картинки; имя MIDI-файла — encodeURIComponent). parseHash
// их не разбирает (неизвестный первый сегмент → null): App-навигацию не трогает,
// таббар гасит только shouldHideTabbar — тот же приём, что у #/doc (П6).
export const IMAGE_HASH_PREFIX = '#/image/';
export const MIDI_HASH_PREFIX = '#/midi/';
// «#/diff» и «#/commit» (П5, screens-project.md «Дифф файла» и «Коммит»): дифф и коммит —
// экраны без таббара (инвариант Ф3). ТОЧНЫЕ маршруты (подпутей нет) — parseHash их не
// разбирает (неизвестный первый сегмент → null): App-навигацию не трогает, таббар гасит
// только shouldHideTabbar — тот же приём, что у #/new-project (В3). Открыт экран — hash
// стоит, закрыт — history.back() на прежний адрес.
export const DIFF_HASH = '#/diff';
export const COMMIT_HASH = '#/commit';
// В2 (screens-onboarding.md «Знакомство»): экран знакомства — overlay без таббара.
// Hash '#/intro' пушит в историю App при открытии оверлея (OPEN_INTRO_EVENT).
// ТОЧНЫЙ маршрут — подпутей нет, тот же приём, что у #/diff и #/commit (П5).
export const INTRO_HASH = '#/intro';
// Ч7 (screens-chat.md «Разговор без рук»): разговор без рук — отдельный экран без
// таббара (решение Андрея). ТОЧНЫЙ маршрут — подпутей нет, тот же приём, что у #/diff
// и #/commit (П5): parseHash его не разбирает, App-навигацию не трогает, таббар гасит
// только shouldHideTabbar. Открыт экран — hash стоит, закрыт — history.back() на прежний.
export const HANDS_FREE_HASH = '#/hands-free';
export const HIDE_TABBAR: string[] = ['#/chats/', '#/notes/', NEW_PROJECT_HASH, DOC_HASH_PREFIX, READER_HASH_PREFIX, IMAGE_HASH_PREFIX, MIDI_HASH_PREFIX, DIFF_HASH, COMMIT_HASH, INTRO_HASH, HANDS_FREE_HASH];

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

// Повторный тап по активному табу — стек к корню раздела (в макете: stacks[v] = [stacks[v][0]]):
// основание стека остаётся, глубины снимаются. Пустой стек остаётся пустым.
export function resetTabStack(tab: TabKey): void {
  const stack = readTabStack(tab);
  writeTabStack(tab, stack.length ? [stack[0]] : []);
}

// Зеркало стека по nav-событию (Ф3д): App-слушатель NAV_CHANGE_EVENT зовёт её на каждый
// navPush/navReplace, чтобы стек таба всегда описывал путь экранов текущего таба.
// hash — адрес открытого экрана (window.location.hash), rootHash — корень таба
// (например '#/chats'). Правила:
//   вершина стека == hash            → стек уже актуален;
//   hash == корень таба              → reset к основанию ([stack[0]]): backToList и
//                                      «назад» из more-раздела идут на корень/список «Ещё»,
//                                      глубины из стека снимаются;
//   предпоследний элемент == hash    → навигация вверх по стеку (заметка x → список заметок):
//                                      pop вершины;
//   иначе                            → push (дедуп подряд внутри pushTabRoute).
export function syncTabStack(tab: TabKey, hash: string, rootHash: string): void {
  const stack = readTabStack(tab);
  if (stack[stack.length - 1] === hash) return;
  if (hash === rootHash) { resetTabStack(tab); return; }
  if (stack[stack.length - 2] === hash) { popTabRoute(tab); return; }
  pushTabRoute(tab, hash);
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

// «#/project/{id}/file/{path}» (П4, screens-project.md «Просмотр файла»): просмотр
// файла — экран без таббара. Маршрут не префикс (посередине id проекта), поэтому
// совпадение по сегменту: путь файла в адресе encodeURIComponent'ен («/» → %2F),
// поэтому подстрока «/file/» встречается в хэше ровно один раз — как сегмент маршрута.
export const FILE_HASH_SEGMENT = '/file/';

// Чат проекта «#/project/{id}/chat/{chatId}» (screens-chat.md «Чат проекта»): в чате
// таббара нет — то же правило, что у `#/chats/{id}`. Префикс здесь не подходит: между
// «#/project/» и чатом стоит id проекта, поэтому совпадение по сегменту — приём FILE.
// Ложных срабатываний нет: id проекта и chatId в адресе encodeURIComponent'ены, а путь
// файла/документа/картинки тоже закодирован — «/» в них остаётся разделителем маршрута,
// и «/chat/» может быть только сегментом чата проекта.
export const CHAT_HASH_SEGMENT = '/chat/';

// Правило «таббара нет» (screens-hub.md): единый список маршрутов HIDE_TABBAR
// (префиксы) плюс сегменты маршрутов, где ключ стоит в середине адреса
// (FILE_HASH_SEGMENT — просмотр файла, CHAT_HASH_SEGMENT — чат проекта).
// Префиксное совпадение по hash: `#/chats/abc` — чат без таббара, `#/chats` — раздел.
export function shouldHideTabbar(hash: string): boolean {
  return HIDE_TABBAR.some(prefix => hash.startsWith(prefix))
    || hash.includes(FILE_HASH_SEGMENT)
    || hash.includes(CHAT_HASH_SEGMENT);
}
