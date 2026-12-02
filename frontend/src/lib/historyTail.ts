// Докачка истории чата по курсору (перф-2 B5) и окно первого кадра (W3 A2): вместо полной
// истории (до 2,5 МБ на каждое открытие чата) клиент держит СЫРОЕ ОКНО последних записей
// и просит у сервера только то, чего в окне нет.
//
// Курсор выдаёт СЕРВЕР: anchorIndex — индекс последней завершающей записи хода
// (result/error/interrupted), anchorFp — отпечаток префикса истории до неё включительно.
// Клиент отпечаток не вычисляет, а эхоит. Сервер сверяет его: совпал — отдаёт хвост, не
// совпал (что-то до курсора переписано) — reset и страница хвоста. Идущий ход лежит ПОСЛЕ
// якоря, поэтому хвост с ним отдаётся всегда.
//
// С A2 (W3) курсор хранит сырое окно [start..start+raw.length-1] вместо нормализованного
// префикса: второй полной ленты в памяти нет — items вызывающего есть нормализованная
// проекция ровно окна (normalizeHistory по raw). Окно всегда непрерывно: склейка либо
// заменяет его страницей (initial/reset), либо перестраивает из «хвоста окна до нового
// якоря + ответа» (ответ — авторитетен для всего после запрошенного after, включая
// перекрытие окна). Нормализация — левый свёртка по записям (lib/chatReducer), поэтому
// normalizeHistory по окну даёт ровно те элементы, что дала бы полная нормализация на
// тех же индексах: окно — его префикс. От якоря до конца окна записи переписываются
// заново (после якоря аккумулятор правит записи), раньше якоря — остаются как есть.
// Полный проход — только при reset, отсутствии курсора или плоском ответе. Смена
// deriveSpeakers сервера не спрашивает: окно перенормировывается локально
// (applyRenormalize) — сырых записей для этого достаточно.

import type { ChatItem } from '../types';
import { normalizeHistory } from './chatReducer';

// Лимит первого кадра (W3 A2, принято владельцем 01.12): сырых записей, не DOM-карточек.
// DOM-окно монтажа — дальше по ленте (50 карточек на ось); здесь — потолок ответа сервера.
export const INITIAL_FRAME_LIMIT = 100;

// Размер ранней страницы (W3 A3): тот же потолок, что у начального кадра (и backend
// ChatHistoryPaginator.DefaultLimit). В DOM она целиком не входит — там шаг WINDOW_STEP
// (lib/chatFeedWindow): серверное окно и DOM-окно разделены.
export const EARLIER_PAGE_LIMIT = 100;

// Оконный конверт history-ручки (W3 A1, backend/ChatHistoryTail.HistoryWindow):
// start — абсолютный индекс первой записи messages; total — сырая длина истории;
// hasMore — до start есть более ранние записи; cursor — эксклюзивный before следующей
// ранней страницы (null — дошли до начала). Поля start/total/cursor опциональны в типе:
// сервер даёт их всегда, тестовые мок-серверы старой формы — нет; тогда окно выводится
// из запроса (initial → [0..len], tail → [after+1..]) — ровно то, что дал бы сервер.
export interface HistoryWindowEnvelope {
  reset: boolean;
  messages: unknown[];
  anchorIndex: number;
  anchorFp: string | null;
  start?: number;
  total?: number;
  hasMore?: boolean;
  cursor?: number | null;
}

// Ответ ручки истории: плоский массив (без параметров, старый сервер) либо оконный конверт
export type HistoryReply = unknown[] | HistoryWindowEnvelope;

// Что клиент помнит о своей ленте: сырое окно, якорь докачки и курсор ранней страницы.
export interface HistoryCursor {
  // Сырые записи окна [start..start+raw.length-1] — единственный полный экземпляр этих
  // записей в памяти; items стора — их нормализованная проекция
  raw: unknown[];
  // Абсолютный индекс первой записи окна в сырой истории сервера
  start: number;
  // Сырая длина истории на момент курсора (total из ответа): проверка здравого смысла
  // якоря — запрос after не должен указывать за пределы того, что было
  rawLen: number;
  // Якорь докачки: последняя завершающая запись хода и отпечаток её префикса (от сервера).
  // -1/null — завершённого хода нет: следующая загрузка — начальный кадр (after=-1&limit)
  anchorIndex: number;
  anchorFp: string | null;
  // Флаг, с которым нормализована проекция окна. Текущий флаг сессии другой — окно
  // перенормировывается локально (applyRenormalize), сервера это не касается
  deriveSpeakers: boolean;
  // Счётчик полученного с сервера по этому окну: сумма весов полученных ответов (длина их
  // JSON), накопленный applyHistoryReply. ≥ фактического веса окна: при склейке байты
  // отброшенного перекрытия остаются в счётчике (завышение растёт не больше, чем вес
  // отброшенного за загрузку). Сбрасывается initial/reset (окно заменено целиком).
  // Потребители (S2a/S2b) используют его как верхнюю оценку веса ленты.
  receivedBytes: number;
  // Эксклюзивный before следующей ранней страницы (cursor ответа): null — до начала
  // истории дошли или окно построено без оконного курсора (старый формат)
  pageCursor: number | null;
  // До начала истории ещё не дошли: ранняя страница запросаема (W3 A3 — признак кнопки
  // «Показать предыдущие» при пустом DOM-окне). Равен hasMore ответа, а при старом формате
  // без этого поля — «cursor есть» (по контракту сервера это то же самое: cursor=null
  // ровно когда hasMore=false). Живёт вместе с pageCursor: хвостовая склейка начала окна
  // не двигает — остаётся прежним, замена окна — из нового ответа.
  hasMore: boolean;
}

// Запрос к history-ручке. after=-1 — «начала окна нет, дай начальный кадр» (с limit);
// after≥0 — хвост после якоря с эхом его отпечатка; before — ранняя страница (с fp своего
// якоря: сервер сверяет его со своим текущим). after≥0 и before в одном запросе сервер
// исключает (400) — их и не бывает: ранняя страница строится от start окна, а не от якоря.
export interface HistoryCursorQuery {
  after: number;
  fp?: string;
  limit?: number;
  before?: number;
}

// Начальный кадр или хвост по якорю. Якоря нет (завершённого хода ещё не было, курсора
// нет, старый формат) — начальный кадр: after=-1 с лимитом окна
export function cursorQuery(cursor: HistoryCursor | undefined): HistoryCursorQuery {
  if (cursor && cursor.anchorIndex >= 0 && cursor.anchorFp)
    return { after: cursor.anchorIndex, fp: cursor.anchorFp };
  return { after: -1, limit: INITIAL_FRAME_LIMIT };
}

// Есть ли ранняя страница: hasMore ответа, а для старого формата без этого поля — наличие
// курсора (по контракту сервера это одно и то же: cursor=null ровно когда hasMore=false)
const hasMoreOf = (reply: HistoryWindowEnvelope): boolean => reply.hasMore ?? (reply.cursor ?? null) !== null;

// Ранняя страница окна: before — начало текущего окна, limit — размер страницы (A3),
// fp — эхо своего якоря (сервер сверяет его со своим текущим anchorFp: не совпал — ответ
// reset с хвостовой страницей). Без якоря раннюю страницу просить нечем: нечем сверять
// абсолютные индексы — сначала начальный кадр. Тот же признак — «запросимость» контрола
// «Показать ранее» (доработка A3): null здесь — неактивный контрол в ChatPanel,
// бесполезного клика и запроса нет
export function earlierQuery(cursor: HistoryCursor | undefined): HistoryCursorQuery | null {
  if (!cursor || cursor.pageCursor === null || !cursor.hasMore || !cursor.anchorFp) return null;
  return { after: -1, before: cursor.pageCursor, limit: EARLIER_PAGE_LIMIT, fp: cursor.anchorFp };
}

// Конверт ли это (а не плоский массив старого контракта)
const isEnvelope = (reply: HistoryReply): reply is HistoryWindowEnvelope => !Array.isArray(reply);

// Абсолютная позиция и длина окна ответа: из конверта; старый формат (без полей) —
// ровно то, что дал бы сервер на этом запросе: initial/reset начинается с 0, хвост — с after+1
function windowOf(reply: HistoryWindowEnvelope, sent: HistoryCursorQuery): { start: number; total: number } {
  const start = reply.start ?? (sent.after >= 0 ? sent.after + 1 : 0);
  return { start, total: reply.total ?? start + reply.messages.length };
}

// Окно + якорь из ответа-замены (initial, reset, плоский fallback): следующего запроса
// хвоста нет (якоря нет) — cursorQuery снова даст начальный кадр
function windowFromReply(
  reply: HistoryWindowEnvelope, sent: HistoryCursorQuery, deriveSpeakers: boolean, replyBytes: number,
): HistoryCursor {
  const { start, total } = windowOf(reply, sent);
  const anchored = reply.anchorIndex >= 0;
  return {
    raw: reply.messages, start, rawLen: total,
    anchorIndex: anchored ? reply.anchorIndex : -1, anchorFp: anchored ? reply.anchorFp : null,
    deriveSpeakers, receivedBytes: replyBytes,
    pageCursor: reply.cursor ?? null, hasMore: hasMoreOf(reply),
  };
}

// Применяет ответ к окну: возвращает НОРМАЛИЗОВАННУЮ ПРОЕКЦИЮ нового окна (ChatItem[],
// равная normalizeHistory по его сырым записям), новый курсор и его счётчик полученного.
// replyBytes — вес этого ответа (мера тела ответа, как её мерит api через onBytes;
// обязательный — вызывающий обязан передать реальное значение, нуль — тоже значение);
// в курсоре и результате — накопленный receivedBytes (≥ веса окна).
// deriveSpeakers — текущий флаг сессии (derive разделителей группового чата): окно
// нормализуется им. Флаг относительно курсора меняется ДО запроса (перенормировка
// локальна, applyRenormalize), поэтому applied-флаг равен запрошенному.
// cursor=undefined — сервер курсора не дал (плоский массив): следующая загрузка снова
// начальный кадр.
export function applyHistoryReply(
  prev: HistoryCursor | undefined,
  sent: HistoryCursorQuery,
  reply: HistoryReply,
  replyBytes: number,
  deriveSpeakers: boolean,
): { items: ChatItem[]; cursor: HistoryCursor | undefined; receivedBytes: number } {
  if (!isEnvelope(reply))
    return { items: normalizeHistory(reply, { deriveSpeakers }), cursor: undefined, receivedBytes: replyBytes };

  // Замена по требованию сервера (reset), начальный кадр (after=-1 без before) или
  // ранняя страница без окна/с другим флагом (запасный путь — их не бывает: при смене
  // флага окно перенормировается локально ДО запроса): окно = страница ответа целиком,
  // нормализация полная, счётчик начинается заново. serverHistoryNewer к этой ленте не
  // применяется — она авторитетна (вызывающий подменяет ею ленту без сверки)
  if (reply.reset || (sent.after < 0 && !prev)) {
    const cursor = windowFromReply(reply, sent, deriveSpeakers, replyBytes);
    return { items: normalizeHistory(cursor.raw, { deriveSpeakers }), cursor, receivedBytes: replyBytes };
  }
  if (sent.after < 0 && sent.before === undefined) {
    const cursor = windowFromReply(reply, sent, deriveSpeakers, replyBytes);
    return { items: normalizeHistory(cursor.raw, { deriveSpeakers }), cursor, receivedBytes: replyBytes };
  }

  // Ранняя страница (before): окно расширяется назад — raw = earlier + raw, start
  // уменьшается. Склейка возможна, только если окно есть и нормализовано с тем же
  // флагом; иначе — замена страницей (запасный путь). Дыры нет: страница заканчивается
  // ровно на start окна (before = start окна; не совпало — окно перестроено страницей)
  if (sent.before !== undefined) {
    if (!prev || prev.deriveSpeakers !== deriveSpeakers) {
      const cursor = windowFromReply(reply, sent, deriveSpeakers, replyBytes);
      return { items: normalizeHistory(cursor.raw, { deriveSpeakers }), cursor, receivedBytes: replyBytes };
    }
    const { start, total } = windowOf(reply, sent);
    // Страница заканчивается ровно на начале окна (before = start): совпало — склейка,
    // иначе окно перестроено страницей (состав окна изменился на сервере)
    const raw = start + reply.messages.length === prev.start ? [...reply.messages, ...prev.raw] : [...reply.messages];
    const anchored = reply.anchorIndex >= 0;
    const cursor: HistoryCursor = {
      raw, start, rawLen: total,
      anchorIndex: anchored ? reply.anchorIndex : -1, anchorFp: anchored ? reply.anchorFp : null,
      deriveSpeakers, receivedBytes: prev.receivedBytes + replyBytes,
      // Курсор следующей ранней страницы и признак «до начала не дошли» — из ответа
      pageCursor: reply.cursor ?? null, hasMore: hasMoreOf(reply),
    };
    return { items: normalizeHistory(raw, { deriveSpeakers }), cursor, receivedBytes: cursor.receivedBytes };
  }

  // Хвост. Склейка возможна, только если: окно есть, запрошенный after не указывает за
  // пределы того, что было (после начального кадра якорь может лежать РАНЬШЕ начала
  // окна — это легальный хвост: см. A<start ниже), и окно нормализовано с тем же
  // флагом. Иначе ответ — замена окна им (для корректного серверного ответа это редкие
  // пути: курсор снят посреди полёта — см. «поздний ответ» в useSession)
  const joinable = !!prev && prev.deriveSpeakers === deriveSpeakers
    && sent.after >= 0 && sent.after < prev.rawLen;
  if (!joinable) {
    const cursor = windowFromReply(reply, sent, deriveSpeakers, replyBytes);
    return { items: normalizeHistory(cursor.raw, { deriveSpeakers }), cursor, receivedBytes: replyBytes };
  }

  // after ∈ [start..start+raw.length-1] → ответ начинается ровно после after
  // (start = after+1 по контракту; старый формат — выводим из запроса). Новый якорь
  // не раньше запрошенного after: записи ≤ after не менялись (отпечаток совпал), а
  // запись after — терминальная, значит новый последний терминал не раньше неё.
  const after = sent.after;
  const { start, total } = windowOf(reply, sent);
  // Якорь внутри окна (after ≥ start): оставляем сырые записи [start..after] — до
  // запрошенного якоря содержимое подтверждено отпечатком, переиспользуем его как есть.
  // Записи окна после after — перекрытие с ответом — выбрасываются и приходят заново
  // из ответа: после якоря аккумулятор правит записи (дописывает result в tool_use),
  // наша копия могла устареть. Якорь раньше начала окна (после начального кадра long
  // running-turn): записей ≤ after в окне нет — keep пуст; начало ответа сдвигается к
  // началу окна: записи after+1..start-1 отбрасываются — окно остаётся хвостовым и не
  // расползается назад на хвостовой склейке. Дыры нет в обоих случаях.
  const keepLen = after >= prev.start ? Math.min(after - prev.start + 1, prev.raw.length) : 0;
  const raw = [...prev.raw.slice(0, keepLen), ...reply.messages.slice(Math.max(0, prev.start - start))];

  const anchored = reply.anchorIndex >= 0;
  const cursor: HistoryCursor = {
    raw, start: prev.start, rawLen: total,
    anchorIndex: anchored ? reply.anchorIndex : -1, anchorFp: anchored ? reply.anchorFp : null,
    deriveSpeakers, receivedBytes: prev.receivedBytes + replyBytes,
    // Курсор ранней страницы и признак «до начала не дошли» остаются прошлыми: начало
    // окна хвостовая склейка не двигает. cursor хвостового ответа описывает окно ответа
    // (after+1), а не наше (start ≤ after)
    pageCursor: prev.pageCursor, hasMore: prev.hasMore,
  };
  return {
    items: normalizeHistory(raw, { deriveSpeakers }),
    cursor,
    receivedBytes: cursor.receivedBytes,
  };
}

// Смена deriveSpeakers относительно окна: перенормировка локально — сырых записей
// достаточно, сервера не спрашиваем (хвостовой ответ с прежним флагом префикса не несёт,
// а ранний или начальный ради этого не нужны). Якорь и окно не меняются: меняется только
// проекция. Авторитетна без сверки «новее?»: старая нормализованная лента заведомо
// неверна, а сверкой по длине не ловится (derive-разделители не в PERSISTED_KINDS).
export function applyRenormalize(
  prev: HistoryCursor, deriveSpeakers: boolean,
): { items: ChatItem[]; cursor: HistoryCursor } {
  return {
    items: normalizeHistory(prev.raw, { deriveSpeakers }),
    cursor: { ...prev, deriveSpeakers },
  };
}
