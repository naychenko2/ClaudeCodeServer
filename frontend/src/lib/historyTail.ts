// Докачка истории чата по курсору (перф-2 B5): вместо полной истории (до 2,5 МБ на каждое
// открытие чата) клиент просит у сервера только записи после последней, что у него уже есть.
//
// Курсор выдаёт СЕРВЕР: anchorIndex — индекс последней завершающей запись хода
// (result/error/interrupted), anchorFp — отпечаток префикса истории до неё включительно.
// Клиент отпечаток не вычисляет, а эхоит. Сервер сверяет его: совпал — отдаёт хвост, не
// совпал (что-то до курсора переписано) — reset и полную историю. Идущий ход лежит ПОСЛЕ
// якоря, поэтому хвост с ним отдаётся всегда.
//
// С H4 курсор хранит нормализованный префикс [0..anchorIndex] и перенос нормализатора
// (lastPersonaId/sawText/lastTs) вместо сырой истории: при подтверждённом отпечатке
// нормализуется только хвост — продолжением префикса от его снимка. Нормализация — левый
// свёртка по записям (lib/chatReducer, createHistoryNormalizer), а состояние курсора —
// значение этого свёртки на якоре, поэтому результат applyHistoryReply структурно равен
// normalizeHistory по всей сырой истории. Сырой префикс больше не хранится: до якоря
// хватает нормализованного, после якоря — выбрасывается и приходит заново в хвосте.
// Полный проход — только при reset, отсутствии курсора, плоском ответе или смене
// deriveSpeakers (префикс построен по другому правилу, хвост с него не продолжит;
// вызывающий в этом случае просит у сервера полную историю).

import type { ChatItem } from '../types';
import { createHistoryNormalizer, normalizeHistory, type HistoryNormState } from './chatReducer';

// Ответ ручки с параметром after
export interface HistoryTailEnvelope {
  reset: boolean;
  messages: unknown[];
  anchorIndex: number;
  anchorFp: string | null;
}

// Ответ ручки истории: плоский массив (без after, старый сервер) либо конверт докачки
export type HistoryReply = unknown[] | HistoryTailEnvelope;

// Что клиент помнит о последней загрузке: нормализованный префикс и курсор для следующей
export interface HistoryCursor {
  // Нормализованный префикс [0..anchorIndex]: записи до якоря включительно, пропущенные
  // через normalizeHistory с флагом ниже. После якоря ничего не хранится: оно придёт
  // заново в хвосте следующей докачки
  normalized: ChatItem[];
  // Перенос нормализатора после префикса — те же поля, что HistoryNormState:
  // derive-разделитель на границе префикса и хвоста, фолбэк даты для ошибок без своей
  lastPersonaId?: string;
  sawText: boolean;
  lastTs?: number;
  // Флаг, с которым нормализован префикс. Текущий флаг сессии другой — префикс построен
  // по иному правилу и хвостом не продолжается: вызывающий просит полную историю
  deriveSpeakers: boolean;
  // Длина сырой истории на момент курсора: проверка здравого смысла якоря — запрос
  // after не должен указывать за пределы того, что у нас было
  rawLen: number;
  anchorIndex: number;
  anchorFp: string | null;
  // Счётчик полученного с сервера по этому курсору: сумма весов полученных ответов
  // (длина их JSON), накопленная applyHistoryReply. ≥ фактического веса ленты: при склейке
  // байты отброшенного хвоста остаются в счётчике (завышение растёт не больше, чем вес
  // отброшенного за загрузку). Сбрасывается полной загрузкой/reset. Потребители (S2a/S2b)
  // используют его как верхнюю оценку веса ленты.
  receivedBytes: number;
}

// Параметры запроса: after=-1 — «ленты нет, дай всё и якорь» (так клиент получает первый курсор)
export interface HistoryCursorQuery {
  after: number;
  fp?: string;
}

// Курсор годится для докачки, только если у сервера был завершённый ход (якорь есть)
export function cursorQuery(cursor: HistoryCursor | undefined): HistoryCursorQuery {
  if (cursor && cursor.anchorIndex >= 0 && cursor.anchorFp)
    return { after: cursor.anchorIndex, fp: cursor.anchorFp };
  return { after: -1 };
}

// Конверт ли это (а не плоский массив старого контракта)
const isEnvelope = (reply: HistoryReply): reply is HistoryTailEnvelope => !Array.isArray(reply);

// Пустое состояние нормализатора: префикса нет, перенос начальный
const EMPTY_STATE: HistoryNormState = { items: [], sawText: false };

// Применяет ответ к тому, что было: возвращает нормализованную ленту (ChatItem[],
// структурно равную normalizeHistory по полной сырой истории), новый курсор и его
// счётчик полученного. replyBytes — вес этого ответа (мера тела ответа, как её мерит api через
// onBytes; обязательный — вызывающий обязан передать реальное значение, нуль — тоже значение);
// в курсоре и результате — накопленный receivedBytes (≥ веса ленты).
// deriveSpeakers — текущий флаг сессии (derive разделителей группового чата): лентой
// правится он; курсор построен с другим флагом — полный проход.
// cursor=undefined — сервер курсора не дал (плоский массив): следующая загрузка снова полная.
export function applyHistoryReply(
  prev: HistoryCursor | undefined,
  sent: HistoryCursorQuery,
  reply: HistoryReply,
  replyBytes: number,
  deriveSpeakers: boolean,
): { items: ChatItem[]; cursor: HistoryCursor | undefined; receivedBytes: number } {
  if (!isEnvelope(reply))
    return { items: normalizeHistory(reply, { deriveSpeakers }), cursor: undefined, receivedBytes: replyBytes };

  // Склейка возможна, только если: сервер не велит заменить всё, у нас есть курсор, мы просили
  // хвост, якорь не указывает за пределы того, что у нас было, и префикс курсора построен
  // с тем же deriveSpeakers, что правит ленту сейчас
  const joinable = !reply.reset && !!prev && sent.after >= 0 && sent.after < prev.rawLen
    && prev.deriveSpeakers === deriveSpeakers;

  if (!joinable) {
    // Смещение ответа относительно полной истории: полная выдача (after=-1 или reset)
    // начинается с нуля; хвостовой ответ (смена deriveSpeakers в полёте запроса —
    // снимок просили старым флагом, applying новым склейку запрещает) начинается с
    // запрошенного after+1. Позиция якоря внутри ответа — с этим смещением
    const off = reply.reset || sent.after < 0 ? 0 : sent.after + 1;
    const norm = createHistoryNormalizer({ deriveSpeakers });
    let atAnchor: HistoryNormState | undefined;
    reply.messages.forEach((m, i) => {
      norm.feed(m);
      if (i === reply.anchorIndex - off) atAnchor = norm.snapshot();
    });
    // Якоря в ответе нет (завершённого хода ещё не было) или он остался за пределами
    // ответа (хвостовой ответ без нового завершённого хода — продолжения нет): курсор
    // без префикса и без якоря, следующая загрузка снова полная (cursorQuery → after=-1)
    const prefix = atAnchor ?? EMPTY_STATE;
    const anchored = !!atAnchor;
    return {
      items: norm.result(),
      cursor: {
        normalized: prefix.items, lastPersonaId: prefix.lastPersonaId, sawText: prefix.sawText, lastTs: prefix.lastTs,
        deriveSpeakers, rawLen: off + reply.messages.length,
        anchorIndex: anchored ? reply.anchorIndex : -1, anchorFp: anchored ? reply.anchorFp : null,
        receivedBytes: replyBytes,
      },
      receivedBytes: replyBytes,
    };
  }

  // Префикс [0..after] у нас и у сервера общий (отпечаток совпал): нормализуется только
  // хвост — продолжением префикса от переноса курсора. Записи после старого якоря из
  // ленты выбрасываются (придут заново в хвосте), но их байты остаются в счётчике —
  // завышение не больше веса отброшенного
  const norm = createHistoryNormalizer({ deriveSpeakers });
  norm.seed({ items: prev.normalized, lastPersonaId: prev.lastPersonaId, sawText: prev.sawText, lastTs: prev.lastTs });
  // Позиция в хвосте, соответствующая новому якорю. Якорь не сдвинулся (ответ
  // подтверждает наш префикс без нового завершённого хода) — префикс и перенос те же
  const snapAt = reply.anchorIndex - (sent.after + 1);
  let atAnchor: HistoryNormState | undefined;
  reply.messages.forEach((m, i) => {
    norm.feed(m);
    if (i === snapAt) atAnchor = norm.snapshot();
  });
  const prefix = atAnchor ?? { items: prev.normalized, lastPersonaId: prev.lastPersonaId, sawText: prev.sawText, lastTs: prev.lastTs };
  const totalBytes = prev.receivedBytes + replyBytes;
  return {
    items: norm.result(),
    cursor: {
      normalized: prefix.items, lastPersonaId: prefix.lastPersonaId, sawText: prefix.sawText, lastTs: prefix.lastTs,
      deriveSpeakers, rawLen: sent.after + 1 + reply.messages.length,
      anchorIndex: reply.anchorIndex, anchorFp: reply.anchorFp, receivedBytes: totalBytes,
    },
    receivedBytes: totalBytes,
  };
}
