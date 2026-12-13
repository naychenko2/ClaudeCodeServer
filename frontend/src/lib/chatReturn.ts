// Билет возврата в чат (K5, мобильная итерация 2, спека 3f5980bb proposal.md):
// в момент ухода из чата в шторку или экран (файл, документ, задача, редактор)
// чат запоминается — куда вернуться: тот же чат, тот же якорь сообщения, то же
// смещение прокрутки, источник списка и его фильтр.
//
// Стор модульный, только в памяти (как panelSheetState.ts): возврат нужен в
// пределах жизни страницы. Текст в билете НЕ хранится — только указатель на
// сообщение (якорь) и числа, поэтому список билетов после потери прав безопасен:
// в нём нет ни чужих сообщений, ни черновиков. Черновик живёт отдельно
// (lib/drafts.ts, per-session) и сюда не переносится: «экран, открытый из чата,
// черновик не очищает» — этот контракт держат тесты, стор его не нарушает.
//
// Хозяин билета — область (scope): 'personal' или `project:{id}`. Два ухода в
// пределах одного хозяина — побеждает ПОСЛЕДНИЙ билет (тест returnRace).
// generation — монотонный счётчик модуля: позднее измерение, применённое после
// нового ухода (или после смены чата), потребитель отбрасывает по покою
// (isTicketCurrent), и «новый ответ не отматывает читающего».

export interface ChatReturnTicket {
  // Чат, в который возвращаются
  sessionId: string;
  // Область хозяина: 'personal' или `project:{id}`
  scope: string;
  // Источник списка, куда ведёт «назад»: хаб «Чаты» или рабочее пространство проекта
  source: 'hub' | 'project';
  // Фильтр списка-источника на момент ухода (поиск, сегмент) — «возврат без сброса поиска»
  listFilter?: string;
  // Якорь сообщения: data-feed-index верхнего видимого элемента ленты. У записей чата
  // нет стабильного id, индекс стабилен, пока реплики добавляются в хвост. Формат
  // проверяется при выдаче: в селектор querySelector попадает только число
  anchorMessageId?: string;
  // scrollTop ленты в момент ухода — абсолютная позиция чтения
  scrollOffset?: number;
  // Поколение выдачи: монотонно растёт на каждый уход
  generation: number;
  createdAt: number;
}

// Ввод выдачи: generation и createdAt проставляет стор
export type ChatReturnTicketInput = Omit<ChatReturnTicket, 'generation' | 'createdAt'>;

const store = new Map<string, ChatReturnTicket>();
let generation = 0;

// Подписка на изменения стора: билет выдаётся, когда панель чата ЕЩЁ смонтирована
// (уход в файл/ридер/задачу прячет контейнер display:none, но не размонтирует —
// WorkspacePage), поэтому потребитель (useChatScroll) не сможет перечитать стор
// при монтировании. Уведомление синхронное, после мутации; отписка — возвратом
// subscribeReturnStore.
type StoreListener = () => void;
const listeners = new Set<StoreListener>();

export function subscribeReturnStore(listener: StoreListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function notifyStore(): void {
  for (const l of Array.from(listeners)) l();
}

// Ограничения полей: битая или чужеродная запись не становится адресом и не ломает
// селектор якоря (в [data-feed-index="…"] идут только цифры)
const SCOPE_MAX = 300;
const ID_MAX = 200;
const FILTER_MAX = 500;

// Ключ-область или null: 'personal' либо `project:{непустой id}`. Прототипные ключи
// и брак отсекаются здесь же — store это Map, но ключ может быть невалидным
function scopeKey(scope: unknown): string | null {
  if (scope === 'personal') return 'personal';
  if (typeof scope === 'string' && scope.startsWith('project:')
    && scope.length > 'project:'.length && scope.length <= SCOPE_MAX) return scope;
  return null;
}

// Выдача билета в момент ухода из чата. Невалидный ввод — null, запись не делаем
// (исключений наружу нет: вызывающий не обязан проверять). Два ухода по одному
// хозяину — последний билет затирает прежний.
export function issueReturnTicket(input: ChatReturnTicketInput | null | undefined): ChatReturnTicket | null {
  if (input == null || typeof input !== 'object') return null;
  const key = scopeKey(input.scope);
  if (key == null) return null;
  if (typeof input.sessionId !== 'string' || input.sessionId.length === 0 || input.sessionId.length > ID_MAX) return null;
  if (input.source !== 'hub' && input.source !== 'project') return null;
  generation += 1;
  const ticket: ChatReturnTicket = {
    sessionId: input.sessionId,
    scope: key,
    source: input.source,
    listFilter: typeof input.listFilter === 'string' && input.listFilter.length > 0 && input.listFilter.length <= FILTER_MAX
      ? input.listFilter : undefined,
    anchorMessageId: typeof input.anchorMessageId === 'string' && /^[0-9]{1,9}$/.test(input.anchorMessageId)
      ? input.anchorMessageId : undefined,
    scrollOffset: typeof input.scrollOffset === 'number' && Number.isFinite(input.scrollOffset)
      ? Math.round(input.scrollOffset) : undefined,
    generation,
    createdAt: Date.now(),
  };
  store.set(key, ticket);
  notifyStore();
  return ticket;
}

// Билет, живущий в сторе, для ЭТОГО чата: чужих билетов не отдаём — «позднее
// измерение после смены чата игнорируется», чужое восстановление невозможно.
// Перебор по Values: билет хранится по хозяину, сессия внутри него
export function findReturnTicket(sessionId: string): ChatReturnTicket | null {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
  for (const t of store.values()) if (t.sessionId === sessionId) return t;
  return null;
}

// Билет ещё текущий: в сторе по его хозяину лежит запись ТОГО ЖЕ поколения.
// позднее измерение (снятое до нового ухода) так отсеивается без исключения
export function isTicketCurrent(ticket: ChatReturnTicket | null | undefined): boolean {
  if (ticket == null || typeof ticket !== 'object') return false;
  const key = scopeKey(ticket.scope);
  if (key == null) return false;
  const cur = store.get(key);
  return cur != null && cur.generation === ticket.generation;
}

// Погасить билет ОДНОКРАТНО после восстановления: снимаем только текущего —
// если пока ждали применения уже выписали новый билет, чужую запись не трогаем
export function consumeReturnTicket(ticket: ChatReturnTicket | null | undefined): boolean {
  if (!isTicketCurrent(ticket)) return false;
  store.delete(scopeKey((ticket as ChatReturnTicket).scope) as string);
  notifyStore();
  return true;
}

// Потеря прав: сброс. Без аргумента — все билеты, с областью — только её.
// После сброса ни один билет не находится и не показывается: плашки не будет
export function revokeReturnTickets(scope?: string): void {
  if (scope === undefined) { store.clear(); notifyStore(); return; }
  const key = scopeKey(scope);
  if (key != null) { store.delete(key); notifyStore(); }
}

// Безопасный список: билеты не содержат текста, поэтому список не утеччивает
// ни черновиков, ни сообщений — только указатели (для отладки и будущих плашек)
export function listReturnTickets(): ChatReturnTicket[] {
  return Array.from(store.values());
}

// Тестовый доступ к внутренностям (прогон и мутационные пробы)
export const __test = {
  store,
  clearAll: () => { store.clear(); },
};