import type { Project } from '../types';

// Снимок навигационного положения. Хранится в history.state, чтобы кнопки
// «назад/вперёд» браузера могли восстановить экран. Дополнительно снапшот
// отражается в hash-части URL (#/calendar, #/project/{id}/task/{taskId}…) —
// адрес можно копировать/обновлять, серверного роутинга под пути не нужно.
export interface NavSnapshot {
  screen: 'home' | 'projects' | 'project' | 'chats' | 'wall' | 'modules' | 'calendar' | 'notes' | 'personas' | 'specialties' | 'knowledge' | 'notifications' | 'spend' | 'telemetry' | 'module' | 'more';
  moduleId?: string;              // когда screen === 'module' (внешний модуль платформы)
  project?: Project;              // когда screen === 'project'
  chatId?: string;                // активный чат: screen === 'chats' — глобальный, screen === 'project' — проектный
  view?: 'sidebar' | 'chat';     // мобильный вид внутри проекта / чатов
  file?: string | null;          // открытый файл (путь) или null
  // «Показать в дереве» (редактор картинок): вместе с файлом открыть панель файлов.
  // Живёт только в history.state, в адрес не попадает
  revealInTree?: boolean;
  task?: string | null;          // открытая задача (id) или null
  board?: boolean;               // режим Kanban-доски проекта (screen === 'project')
  feature?: string | null;       // страница фичи (id) в центральной области (screen === 'project')
  note?: string | null;          // открытая заметка (id) или null (screen === 'notes')
  persona?: string | null;       // открытая персона (id) или null (screen === 'personas')
  // Подвид раздела «Персоны»: 'automation' — открыть вкладку автоматизаций в студии
  personaView?: 'automation';
  knowledge?: string | null;     // открытая база знаний (id датасета Dify) или null
  // Раздел «Специальности» (screen === 'specialties'): открытая роль и режим правки.
  // Под-адрес живёт прямо в снимке — раздел свой, а не режим «Персон».
  specialty?: string | null;     // ключ роли или null (витрина списка)
  specialtyEdit?: boolean;       // экран настройки роли (только админу)
  // Создание специальности-данных (#/specialties/new, только админу). Отдельный
  // признак, а не ключ «new»: «new» — маршрут, а не запись реестра.
  specialtyCreate?: boolean;
  // Индекс записи истории (Z-1д): штампует navPush/navReplace (а также nextNavIdx —
  // записи, минущие эти функции). В адрес не попадает. Направление обхода popstate
  // определяется сравнением этого индекса с текущей позицией (navDirection) — сам
  // браузер направление в событии не несёт
  navIdx?: number;
}

// Hash-представление снапшота для адресной строки
function toHash(s: NavSnapshot): string {
  switch (s.screen) {
    case 'home': return '#/home';
    case 'chats': return s.chatId ? `#/chats/${encodeURIComponent(s.chatId)}` : '#/chats';
    case 'wall': return '#/wall';
    case 'modules': return '#/modules';
    case 'calendar': return s.board ? '#/calendar/board' : '#/calendar';
    case 'notes': return s.note ? `#/notes/${encodeURIComponent(s.note)}` : '#/notes';
    case 'personas': {
      // Вкладка «Проактивность» симметрична разбору в parseHash (parts[2] === 'automation'):
      // требует заданной персоны, без неё automation уходит в центральный экран.
      if (s.personaView === 'automation' && s.persona) return `#/personas/${encodeURIComponent(s.persona)}/automation`;
      return s.persona ? `#/personas/${encodeURIComponent(s.persona)}` : '#/personas';
    }
    case 'specialties': {
      if (s.specialtyCreate) return '#/specialties/new';
      if (!s.specialty) return '#/specialties';
      const base = `#/specialties/${encodeURIComponent(s.specialty)}`;
      return s.specialtyEdit ? `${base}/edit` : base;
    }
    case 'knowledge': return s.knowledge ? `#/knowledge/${encodeURIComponent(s.knowledge)}` : '#/knowledge';
    case 'spend': return '#/spend';
    case 'telemetry': return '#/telemetry';
    case 'module': return s.moduleId ? `#/module/${encodeURIComponent(s.moduleId)}` : '#/home';
    case 'notifications': return '#/notifications';
    case 'projects': return '#/projects';
    case 'more': return '#/more';
    case 'project': {
      if (!s.project) return '#/projects';
      let h = `#/project/${s.project.id}`;
      if (s.task) h += `/task/${s.task}`;
      else if (s.file) h += `/file/${encodeURIComponent(s.file)}`;
      else if (s.board) h += '/board';
      // Страница фичи — отдельная поверхность (не чат): сегмент в адресе
      else if (s.feature) h += `/feature/${encodeURIComponent(s.feature)}`;
      else if (s.chatId) h += `/chat/${encodeURIComponent(s.chatId)}`;
      else if (s.persona) h += `/persona/${encodeURIComponent(s.persona)}`;
      return h;
    }
  }
}

// Разбор hash при загрузке страницы (диплинк/обновление)
export interface HashTarget {
  screen: 'home' | 'projects' | 'chats' | 'wall' | 'modules' | 'calendar' | 'project' | 'notes' | 'personas' | 'specialties' | 'knowledge' | 'notifications' | 'spend' | 'telemetry' | 'module' | 'more';
  projectId?: string;
  moduleId?: string;             // #/module/{id}
  taskId?: string;
  file?: string;
  board?: boolean;
  featureId?: string;   // #/project/{id}/feature/{featureId} — страница фичи
  noteId?: string;
  personaId?: string;
  personaView?: 'automation'; // вкладка студии персоны (бэйдж автоматизации в чате)
  knowledgeId?: string;
  specialtyKey?: string;     // #/specialties/{roleKey}
  specialtyEdit?: boolean;   // #/specialties/{roleKey}/edit
  specialtyCreate?: boolean; // #/specialties/new — создание специальности-данных
  chatId?: string;   // диплинк на конкретный чат: #/chats/{id} — глобальный, #/project/{id}/chat/{chatId} — проектный
  // #/telemetry/incident/{fingerprint} — карточка инцидента (уведомление об алерте);
  // #/telemetry/incidents — вкладка со списком (сводное уведомление о лавине)
  incidentFingerprint?: string;
  telemetryIncidents?: boolean;
  history?: boolean; // #/history — открыть overlay «Что нового» (поверх дашборда)
  intro?: boolean;   // #/intro — открыть overlay знакомства
  modelsSpend?: boolean; // #/models — открыть «Модели и расход» на вкладке «Расход» (уведомление об обновлении claude CLI)
}

export function parseHash(hash: string = window.location.hash): HashTarget | null {
  // Query внутри хеша срезаем ДО разбора: внешний сервис возвращает человека на
  // #/chats?connect=ok, и без этого первым сегментом становилось бы «chats?connect=ok» —
  // ни один case не совпадал, экран молча уезжал на дашборд, а сид истории затирал адрес.
  const parts = hash.replace(/^#\/?/, '').split('?')[0].split('/').filter(Boolean);
  if (parts.length === 0) return null;
  switch (parts[0]) {
    case 'home': return { screen: 'home' };
    // Overlay «Что нового»: открывается поверх дашборда (App диспатчит событие открытия)
    case 'history': return { screen: 'home', history: true };
    // Overlay знакомства: открывается поверх дашборда (App диспатчит событие открытия)
    case 'intro': return { screen: 'home', intro: true };
    // Модалка «Модели и расход» поверх текущего экрана (уведомление об обновлении claude CLI)
    case 'models': return { screen: 'home', modelsSpend: true };
    case 'chats': {
      const target: HashTarget = { screen: 'chats' };
      // #/chats/{id} — диплинк на конкретный чат (уведомления проактивных персон)
      if (parts[1]) target.chatId = decodeURIComponent(parts[1]);
      return target;
    }
    case 'calendar': {
      const target: HashTarget = { screen: 'calendar' };
      // #/calendar/task/{id} — диплинк на личную задачу (модал в календаре)
      if (parts[1] === 'task' && parts[2]) target.taskId = parts[2];
      else if (parts[1] === 'board') target.board = true;
      return target;
    }
    case 'notes': {
      const target: HashTarget = { screen: 'notes' };
      if (parts[1]) target.noteId = decodeURIComponent(parts[1]);
      return target;
    }
    // 'agents' — алиас старых диплинков: раздел переименован в «Персоны»
    case 'personas':
    case 'agents': {
      const target: HashTarget = { screen: 'personas' };
      if (parts[1]) target.personaId = decodeURIComponent(parts[1]);
      if (parts[2] === 'automation') target.personaView = 'automation';
      return target;
    }
    // Свой раздел, а не под-адрес «Персон»: #/specialties[/{roleKey}[/edit]]
    case 'specialties': {
      const target: HashTarget = { screen: 'specialties' };
      // #/specialties/new — создание записи реестра (маршрут, не ключ специальности)
      if (parts[1] === 'new' && !parts[2]) {
        target.specialtyCreate = true;
        return target;
      }
      if (parts[1]) target.specialtyKey = decodeURIComponent(parts[1]);
      if (parts[2] === 'edit') target.specialtyEdit = true;
      return target;
    }
    case 'knowledge': {
      const target: HashTarget = { screen: 'knowledge' };
      if (parts[1]) target.knowledgeId = decodeURIComponent(parts[1]);
      return target;
    }
    case 'notifications': return { screen: 'notifications' };
    // «Стена» — экран без параметров; гейт ширины стоит в самом WallPage
    case 'wall': return { screen: 'wall' };
    // «Модули» — экран без параметров (вход из «Ещё», группа «Рабочее место»)
    case 'modules': return { screen: 'modules' };
    case 'spend': return { screen: 'spend' };
    case 'telemetry': {
      const target: HashTarget = { screen: 'telemetry' };
      // #/telemetry/incident/{fingerprint} — карточка конкретного инцидента,
      // #/telemetry/incidents — просто вкладка со списком
      if (parts[1] === 'incident' && parts[2]) target.incidentFingerprint = decodeURIComponent(parts[2]);
      else if (parts[1] === 'incidents') target.telemetryIncidents = true;
      return target;
    }
    case 'module': {
      if (!parts[1]) return { screen: 'home' };
      return { screen: 'module', moduleId: decodeURIComponent(parts[1]) };
    }
    case 'projects': return { screen: 'projects' };
    case 'more': return { screen: 'more' };
    case 'project': {
      if (!parts[1]) return { screen: 'projects' };
      const target: HashTarget = { screen: 'project', projectId: parts[1] };
      // #/project/{id}/chat/{chatId} — диплинк на конкретный чат внутри проекта
      if (parts[2] === 'chat' && parts[3]) { target.chatId = decodeURIComponent(parts[3]); return target; }
      if (parts[2] === 'task' && parts[3]) target.taskId = parts[3];
      else if (parts[2] === 'file' && parts[3]) target.file = decodeURIComponent(parts.slice(3).join('/'));
      else if (parts[2] === 'board') target.board = true;
      // Сегмент фичи ВСЕГДА сохраняем (без гейта по флагу): разбор происходит при загрузке
      // модуля, когда флаги ещё не пришли из /me, и гейт здесь терял бы featureId. Гейт по
      // флагу стоит в toHash (схлопывает к проекту, когда «загружено и выключено») и в
      // WorkspacePage (показ страницы + привод адреса).
      else if (parts[2] === 'feature' && parts[3]) target.featureId = decodeURIComponent(parts[3]);
      else if (parts[2] === 'persona' && parts[3]) {
        target.personaId = parts[3];
        if (parts[4] === 'automation') target.personaView = 'automation';
      }
      return target;
    }
    default: return null;
  }
}

// Событие смены навигации — для потребителей, которым нужен немедленный отклик на переход
// (напр. AI-хаб сбрасывает свой статус сразу, не дожидаясь опросного тика). pushState/
// replaceState сами не шлют popstate/hashchange, поэтому уведомляем явно.
export const NAV_CHANGE_EVENT = 'cc-nav-change';
function notifyNavChange() { window.dispatchEvent(new Event(NAV_CHANGE_EVENT)); }

// ── Z-1д: направление обхода истории ──
// popstate направления не несёт, а состав снимка («есть файл») — не направление,
// а случайность содержимого. Каждая записанная отсюда запись получает монотонно
// растущий индекс (navIdx) в history.state; navPos помнит индекс текущей позиции.
// Направление обхода = сравнение пришедшего индекса с позицией: меньше — «назад»,
// больше — «вперёд», равно — повторная доставка текущей записи. Записи, минущие
// navPush/navReplace (overlay «Что нового»/знакомства в App), штампуются nextNavIdx.
//
// Z-1д-2 (блокер 62414a8f): history.state переживает перезагрузку страницы, а
// состояние модуля — нет (стартует с 0/null). Без согласования сид-эффект App
// (navPush уровня проекта) после F5 штамповал ++navSeq=1 поверх старых записей
// A(j), B(k) с прежними индексами: реальный «назад» на B(k) читался как
// «вперёд» (k>1) — и подъём шторки блокировался. Счётчик теперь персистится в
// sessionStorage, а при первом обращении модуль согласуется с историей:
// navSeq = max(сохранённый счётчик, navIdx текущей записи). Максимум по стеку
// браузерному API недоступен, но каждый индекс отштампован этим счётчиком, а
// sessionStorage переживает reload — поэтому новая запись получает индекс больше
// всех индексов, выставленных этим кодом во вкладке. Записи без navIdx
// (браузерные, старого формата) по-прежнему дают направлению «неизвестно».
const NAV_SEQ_STORAGE_KEY = 'cc-nav-seq';
let navSeq = 0;
let navPos: number | null = null;
let navSynced = false;

// Согласование счётчика и позиции с историей при старте модуля (первое обращение
// после загрузки страницы: читает то, что пережило reload)
function syncNavFromHistory(): void {
  if (navSynced) return;
  navSynced = true;
  let saved = 0;
  try {
    const raw = window.sessionStorage?.getItem(NAV_SEQ_STORAGE_KEY) ?? null;
    const n = raw === null ? 0 : Number.parseInt(raw, 10);
    if (Number.isFinite(n) && n > 0) saved = n;
  } catch { /* sessionStorage недоступен — согласуемся только по history.state */ }
  const cur = (window.history?.state as NavSnapshot | null)?.navIdx;
  const curIdx = typeof cur === 'number' ? cur : 0;
  navSeq = Math.max(saved, curIdx);
  // Позиция — из текущей записи: до первой новой записи направление считается
  // относительно неё же, а не остаётся «неизвестно»
  navPos = curIdx > 0 ? curIdx : null;
}

// Инкремент счётчика с персистом: переживает reload, новая запись всегда получает
// индекс больше всех прежних (Z-1д-2)
function bumpNavSeq(): number {
  const idx = ++navSeq;
  try { window.sessionStorage?.setItem(NAV_SEQ_STORAGE_KEY, String(idx)); } catch { /* ignore */ }
  return idx;
}

// Отметить текущей записью снимок обхода (popstate-слушатель зовёт ЭТО после вычисления
// направления). Снимок без индекса (запись браузера, старый формат) обнуляет позицию
// до «неизвестно» — направление не вычисляется, пока не будет следующей записи.
export function noteNavPop(s: NavSnapshot | null): void {
  syncNavFromHistory();
  navPos = typeof s?.navIdx === 'number' ? s.navIdx : null;
}

// Направление обхода к снимку s относительно текущей позиции: 'back' | 'forward' |
// 'same' (повторная доставка текущей записи) | 'unknown' (индекса нет у снимка или
// позиция неизвестна — вызывающий сохраняет прежнее поведение).
export function navDirection(s: NavSnapshot | null): 'back' | 'forward' | 'same' | 'unknown' {
  syncNavFromHistory();
  const idx = typeof s?.navIdx === 'number' ? s.navIdx : null;
  if (idx === null || navPos === null) return 'unknown';
  return idx < navPos ? 'back' : idx > navPos ? 'forward' : 'same';
}

// Индекс следующей записи — для записей, минущих navPush/navReplace. Штамповать
// обязательно: запись overlay, унаследовавшая индекс позиции под ней, превращает
// «назад» на исходную страницу в «тот же индекс» вместо «назад» (М-1).
export function nextNavIdx(): number {
  syncNavFromHistory();
  const idx = bumpNavSeq();
  navPos = idx;
  return idx;
}

// Новая запись истории (переход «вглубь»). Запись без снимка положил сам браузер —
// ручная смена hash в адресной строке: она и есть этот переход, поэтому её
// перезаписываем, а не кладём поверх дубль (иначе «назад» срабатывал со второго раза)
export function navPush(s: NavSnapshot) {
  syncNavFromHistory();
  const idx = bumpNavSeq();
  navPos = idx;
  const stamped: NavSnapshot = { ...s, navIdx: idx };
  if (window.history.state === null) { window.history.replaceState(stamped, '', toHash(s)); notifyNavChange(); return; }
  window.history.pushState(stamped, '', toHash(s));
  notifyNavChange();
}

// Перезапись текущей записи (сидирование/латеральные смены). Позиция не двигается:
// запись сохраняет индекс текущей позиции (Z-1д: новый индекс при replace прочёл бы
// последующий «вперёд» как «назад», если стек вперёд сохранён).
export function navReplace(s: NavSnapshot) {
  syncNavFromHistory();
  const idx = navPos !== null ? navPos : bumpNavSeq();
  navPos = idx;
  window.history.replaceState({ ...s, navIdx: idx }, '', toHash(s));
  notifyNavChange();
}

export function getNav(): NavSnapshot | null {
  return (window.history.state as NavSnapshot | null) ?? null;
}

// Nav-снимок из hash (Ф3д): восстановление экрана по вершине стека таба — обратная
// операция к parseHash + маппинг полей HashTarget → NavSnapshot. Экраны, чьи поля
// hash не отражает (project: снимок несёт полный объект Project — по id не собрать
// синхронно), не восстанавливаются — null: слушатель стека такие маршруты не пушит,
// а восстановление по такой вершине ведёт к корню таба.
export function snapshotFromHash(hash: string): NavSnapshot | null {
  const t = parseHash(hash);
  if (!t) return null;
  switch (t.screen) {
    case 'home': return { screen: 'home' };
    case 'chats': return { screen: 'chats', chatId: t.chatId };
    case 'wall': return { screen: 'wall' };
    case 'modules': return { screen: 'modules' };
    case 'calendar': return { screen: 'calendar', board: t.board };
    case 'notes': return { screen: 'notes', note: t.noteId };
    case 'personas': return { screen: 'personas', persona: t.personaId, personaView: t.personaView };
    case 'specialties': return {
      screen: 'specialties', specialty: t.specialtyKey, specialtyEdit: t.specialtyEdit,
      specialtyCreate: t.specialtyCreate,
    };
    case 'knowledge': return { screen: 'knowledge', knowledge: t.knowledgeId };
    case 'spend': return { screen: 'spend' };
    case 'telemetry': return { screen: 'telemetry' };
    case 'notifications': return { screen: 'notifications' };
    case 'projects': return { screen: 'projects' };
    case 'more': return { screen: 'more' };
    case 'module': return t.moduleId ? { screen: 'module', moduleId: t.moduleId } : null;
    case 'project': return null;
  }
}
