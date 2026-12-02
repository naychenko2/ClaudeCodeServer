// Удалённый поиск по чатам (CS-5): клиентская форма контракта GET /api/chats/search
// (сервер — ChatSearchContracts.cs, CS-4) и чистые функции вокруг неё: ключ запроса для
// конкуренции, границы ввода, ось архива, отбор строк выдачей и дедуп по chatId.
// Здесь нет React и сети: хук (useChatSearch.ts) и выдача (ChatSearchResults.tsx) строят
// поведение на этих функциях, поэтому их можно проверить без монтирования.
import { matchChatAxes } from '../../lib/chatFilters';
import type { ChatFilters } from '../../lib/chatFilters';
import type { Session } from '../../types';

// Форма ответа — та же, что сериализует ChatSearchResponse/ChatSearchItem/ChatSearchMatch.
// `chat` — полная серверная проекция Session (её читают остальные оси фильтра), а не id+name.
export interface SearchPart { text: string; match: boolean }
export interface ChatSearchMatch {
  kind: string;
  messageIndex: number;
  // Серверное long? (ChatSearchContracts.cs) — в JSON это число, не строка
  timestamp: number | null;
  parts: SearchPart[];
}
export interface ChatSearchItem {
  chat: Session;
  projectName: string | null;
  match: ChatSearchMatch | null;
}
export interface ChatSearchResponse {
  items: ChatSearchItem[];
  nextCursor: string | null;
  complete: boolean;
  indexState: string;
  contentSearched: boolean;
}

// Охват запроса — три возможности, ровно как у серверного контракта:
//   { projectId } — список своего проекта;
//   {}            — только личные чаты владельца (глобальный список по умолчанию);
//   { global }    — явно все доступные проекты плюс личное.
// projectId вместе с global никогда: сервер ответил бы 400 (взаимоисключающи).
export type SearchScope = { projectId?: string; global?: boolean };
export const PERSONAL_SCOPE: SearchScope = {};

export type ArchivedAxis = 'exclude' | 'include' | 'only';

export interface SearchRequest {
  q: string;
  scope: SearchScope;
  archived: ArchivedAxis;
  limit: number;
  cursor?: string | null;
}

// Границы — контракт разреза §4/§5: меньше 2 символов серверный поиск не запускается
// (один Unicode-символ — только живой title), потолок страницы 50, бюджет запроса 2 с,
// debounce 250 мс. Значения держим здесь, а не в двух местах клиента.
export const SEARCH_MIN_Q = 2;
export const SEARCH_MAX_Q = 200;
export const SEARCH_LIMIT = 50;
export const SEARCH_TIMEOUT_MS = 2000;
export const SEARCH_DEBOUNCE_MS = 250;

// Длина запроса в Unicode-точках, а не в code units: эмодзи и combining-акценты
// не должны давать «2 символа» из одной буквы.
export function queryLength(q: string): number {
  return Array.from(q.trim()).length;
}

// Запускать ли сетевой поиск: пустое поле — нет запроса вовсе, 1 символ — только
// локальный title (его делает список), от 2 — удалённый поиск.
export function shouldRunRemote(q: string): boolean {
  return queryLength(q) >= SEARCH_MIN_Q;
}

// Ключ конкуренции: q + охват + ось архива. Смена любого из них — новый запрос,
// старый ответ по этому ключу отбрасывается (см. epoch в useChatSearch).
export function searchKey(q: string, scope: SearchScope, archived: ArchivedAxis): string {
  const scopeKey = scope.global ? 'global' : scope.projectId ? `p:${scope.projectId}` : 'personal';
  return `${q.trim()}\u0000${scopeKey}\u0000${archived}`;
}

// Ось архива для сервера — ТОЛЬКО из режима списка (archivedOnly), чип статуса на неё
// не влияет. Причина: вне режима архива клиентская ось (matchChatAxes) гарантированно
// выбрасывает каждую архивную строку — просить у сервера 'include' означало бы
// забить архивом серверную страницу (limit) и утопить живые совпадения за ней:
// ложные «ничего не найдено»/«скрыто фильтрами» при живых совпадениях за пределом.
// Чип «Завершён» работает и без архива: живые чаты выполненной задачи (taskDone) не
// архивны, сервер отдаёт их при 'exclude'; в режиме архива чип работает через
// клиентскую ось (ловушка статуса описана в matchChatAxes).
export function archivedAxisOf(filters: ChatFilters): ArchivedAxis {
  return filters.archivedOnly ? 'only' : 'exclude';
}

// Отбор строк выдачей: ВСЕ оси обычного списка, кроме title-предиката по q.
// Content-hit не обязан совпадать по имени — иначе половина смысла поиска терялась бы:
// чат находят по фразе в сообщении, а не по названию. Остальные оси (тип, состояние,
// персона, «показать только», теги, архив) работают как в списке — права решает клиент
// по живому chat из ответа, а не индекс.
export function matchSearchItem(filters: ChatFilters): (item: ChatSearchItem) => boolean {
  const axes = matchChatAxes(filters);
  return (item) => axes(item.chat);
}

// Дедуп по chatId: первый вход побеждает. Порядок ответа НЕ пересортировывается —
// он серверный (title → content, bm25, recency, chatId); страница по cursor может
// повторить чат (weak consistency), и это единственная правка порядка.
export function dedupeByChatId(items: ChatSearchItem[]): ChatSearchItem[] {
  const seen = new Set<string>();
  const out: ChatSearchItem[] = [];
  for (const item of items) {
    if (seen.has(item.chat.id)) continue;
    seen.add(item.chat.id);
    out.push(item);
  }
  return out;
}

// Отказ поиска → title-only fallback: запрос остаётся в поле, список чатит по нему сам
// (прежний предикат matchChatFilter). Текст — только про результат поиска, без кода и
// статуса: человек видит, что поиска нет, и что список живой.
export const SEARCH_FALLBACK_TEXT = 'Поиск по содержимому сейчас недоступен — список чатит только по названию.';

// Ровный текст сниппета: части склеиваются как есть (сервер уже разобрал маркеры
// snippet() в parts), без своей разметки — её рисует выдача.
export function snippetText(item: ChatSearchItem): string {
  return item.match?.parts.map(p => p.text).join('') ?? '';
}

// Строка запроса к /api/chats/search. Ключи — только контрактные (q/охват/archived/
// limit/cursor): остальные оси фильтра на сервер не уезжают и применяются к ответу
// здесь (matchSearchItem). Пустой q сюда не приходит: хук не запускает поиск короче 2
// символов, а сервер на пустой всё равно ответил бы пустым.
export function searchParamsOf(req: SearchRequest): string {
  const p = new URLSearchParams();
  p.set('q', req.q.trim());
  // Личный охват — без обоих ключей: та же семантика, что у существующего /chats
  if (req.scope.projectId) p.set('projectId', req.scope.projectId);
  if (req.scope.global) p.set('global', 'true');
  p.set('archived', req.archived);
  p.set('limit', String(req.limit));
  if (req.cursor) p.set('cursor', req.cursor);
  return p.toString();
}
