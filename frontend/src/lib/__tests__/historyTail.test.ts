import { describe, it, expect } from 'vitest';
import { applyHistoryReply, cursorQuery } from '../historyTail';
import { normalizeHistory } from '../chatReducer';

// Фейковый сервер: тот же алгоритм, что ChatHistoryTail на бэке (образец — serverTail
// в hooks/__tests__/useSession.test.ts). Вес ответа — длина его JSON: так его мерит
// вызывающий, передавая в applyHistoryReply
type Rec = { kind: string; [k: string]: unknown };

function serverTail(history: Rec[], q: { after: number; fp?: string }) {
  let anchor = -1;
  history.forEach((r, i) => { if (r.kind === 'result' || r.kind === 'error' || r.kind === 'interrupted') anchor = i; });
  const fpOf = (i: number) => (i < 0 ? null : JSON.stringify(history.slice(0, i + 1)));
  const anchorFp = fpOf(anchor);
  if (q.after < 0 || q.after >= history.length || fpOf(q.after) !== q.fp)
    return { reset: true, messages: history, anchorIndex: anchor, anchorFp };
  return { reset: false, messages: history.slice(q.after + 1), anchorIndex: anchor, anchorFp };
}

const weight = (messages: unknown[]) => JSON.stringify(messages).length;

// Завершённый первый ход и завершённый второй (то, что приклеится хвостом)
const turn1 = (): Rec[] => [
  { kind: 'user_message', text: 'первый' },
  { kind: 'tool_use', id: 't1', name: 'Bash', input: {}, result: 'ok' },
  { kind: 'text', text: 'ответ 1' },
  { kind: 'result', subtype: 'success' },
];
const turn2 = (): Rec[] => [
  { kind: 'user_message', text: 'второй' },
  { kind: 'result', subtype: 'success' },
];

// --- Нормализованная лента и курсор (H4) ---

describe('applyHistoryReply: нормализованная лента и курсор (H4)', () => {
  it('полная загрузка: items = normalizeHistory, normalized курсора — префикс до якоря с переносом', () => {
    const full1 = turn1();
    const r1 = serverTail(full1, { after: -1 });
    const a1 = applyHistoryReply(undefined, { after: -1 }, r1, weight(r1.messages), false);

    expect(a1.items).toEqual(normalizeHistory(full1));
    const c = a1.cursor!;
    expect(c.anchorIndex).toBe(3);
    // Префикс — ровно записи до якоря, нормализованные; перенос — после них
    expect(c.normalized).toEqual(normalizeHistory(full1));
    expect(c.rawLen).toBe(4);
    expect(c.deriveSpeakers).toBe(false);
  });

  it('склейка при подтверждённом fp: items равны полному normalizeHistory; префикс переиспользуется как есть', () => {
    const full1 = turn1();
    const a1 = applyHistoryReply(undefined, { after: -1 }, serverTail(full1, { after: -1 }), weight(full1), false);
    const q2 = cursorQuery(a1.cursor);
    const server2 = [...full1, ...turn2()];
    const r2 = serverTail(server2, q2);
    expect(r2.reset).toBe(false); // страховка: сценарий именно склейка
    const a2 = applyHistoryReply(a1.cursor, q2, r2, weight(r2.messages), false);

    // Эталон — нормализация всей истории целиком: ни одного расхождения
    expect(a2.items).toEqual(normalizeHistory(server2));
    // Префикс [0..after] не перенормализован: его элементы — те же объекты, что в
    // курсоре прошлой загрузки (нормализован только хвост)
    const prefixLen = q2.after + 1;
    for (let i = 0; i < prefixLen; i++) expect(a2.items[i]).toBe(a1.cursor!.normalized[i]);
    // Новый курсор: префикс [0..новому якорю] и перенос после него
    expect(a2.cursor!.normalized).toEqual(normalizeHistory(server2.slice(0, a2.cursor!.anchorIndex + 1)));
    expect(a2.cursor!.rawLen).toBe(server2.length);
  });

  it('записи после якоря обрабатываются заново: нормализованный хвост прошлой загрузки не остаётся в ленте', () => {
    // Первая загрузка посреди идущего хода: после якоря — частичные записи
    const partial: Rec[] = [{ kind: 'text', text: 'ответ 2, идёт ход' }];
    const history1 = [...turn1(), ...partial];
    const a1 = applyHistoryReply(undefined, { after: -1 }, serverTail(history1, { after: -1 }), weight(history1), false);
    expect(a1.items[4]).toMatchObject({ kind: 'text', text: 'ответ 2, идёт ход' });

    // Ход завершился: та же запись после якоря переписана. Докачка приносит новый хвост —
    // старая нормализованная запись после якоря выбрасывается, новая нормализуется заново
    const doneTurn2: Rec[] = [{ kind: 'text', text: 'ответ 2, готово' }, { kind: 'result', subtype: 'success' }];
    const history2 = [...turn1(), ...doneTurn2];
    const q2 = cursorQuery(a1.cursor);
    const r2 = serverTail(history2, q2);
    expect(r2.reset).toBe(false); // страховка: префикс совпал, приклеивается хвост
    const a2 = applyHistoryReply(a1.cursor, q2, r2, weight(r2.messages), false);

    expect(a2.items).toEqual(normalizeHistory(history2));
    expect(a2.items.some(it => it.kind === 'text' && it.text === 'ответ 2, идёт ход')).toBe(false);
    // Элементы после якоря — новые: прошлые (после якоря) не переиспользуются
    expect(a2.items[4]).not.toBe(a1.items[4]);
  });

  it('перенос через границу: derive-разделитель на стыке префикса и хвоста, как при полной нормализации', () => {
    // Групповой чат: первый ход отвечает p1, второй — p2. Якорь первого — между ними
    const raw: Rec[] = [
      { kind: 'user_message', text: 'привет' },
      { kind: 'text', text: 'ответ первой', personaId: 'p1' },
      { kind: 'result', subtype: 'success' },
      { kind: 'user_message', text: 'а вторая?' },
      { kind: 'text', text: 'ответ второй', personaId: 'p2' },
      { kind: 'result', subtype: 'success' },
    ];
    const full = normalizeHistory(raw, { deriveSpeakers: true });
    expect(full.some(it => it.kind === 'companion_switched')).toBe(true); // страховка: эталон с разделителем

    const r1 = serverTail(raw.slice(0, 3), { after: -1 });
    const a1 = applyHistoryReply(undefined, { after: -1 }, r1, weight(r1.messages), true);
    expect(a1.cursor!.lastPersonaId).toBe('p1'); // перенос снят на якоре
    expect(a1.cursor!.sawText).toBe(true);

    const q2 = cursorQuery(a1.cursor);
    const r2 = serverTail(raw, q2);
    const a2 = applyHistoryReply(a1.cursor, q2, r2, weight(r2.messages), true);
    expect(a2.items).toEqual(full); // граница не рвёт derive: ровно тот же массив, что целиком
  });

  it('якорь не сдвинулся (пустой хвост): префикс и перенос курсора остаются', () => {
    const full1 = [...turn1(), ...turn2()];
    const a1 = applyHistoryReply(undefined, { after: -1 }, serverTail(full1, { after: -1 }), weight(full1), false);
    const q2 = cursorQuery(a1.cursor);
    const r2 = serverTail(full1, q2);
    expect(r2.messages).toHaveLength(0); // страховка: история не менялась, хвост пуст
    const a2 = applyHistoryReply(a1.cursor, q2, r2, weight(r2.messages), false);

    expect(a2.items).toEqual(normalizeHistory(full1));
    expect(a2.cursor!.normalized).toEqual(a1.cursor!.normalized);
    expect(a2.cursor!.anchorIndex).toBe(a1.cursor!.anchorIndex);
  });

  it('reset от сервера: полный проход, курсор с новым префиксом', () => {
    const full1 = turn1();
    const a1 = applyHistoryReply(undefined, { after: -1 }, serverTail(full1, { after: -1 }), weight(full1), false);

    // Что-то до курсора переписано: сервер отвечает reset и полной лентой
    const rewritten = [{ kind: 'user_message', text: 'первый (переписан)' }, ...full1.slice(1)];
    const r2 = serverTail(rewritten, cursorQuery(a1.cursor));
    expect(r2.reset).toBe(true); // страховка: сценарий именно reset
    const a2 = applyHistoryReply(a1.cursor, cursorQuery(a1.cursor), r2, weight(r2.messages), false);

    expect(a2.items).toEqual(normalizeHistory(rewritten));
    expect(a2.cursor!.normalized).toEqual(normalizeHistory(rewritten.slice(0, a2.cursor!.anchorIndex + 1)));
  });

  it('плоский массив (старый сервер): нормализованный ответ, курсора нет', () => {
    const full1 = turn1();
    const a1 = applyHistoryReply(undefined, { after: -1 }, serverTail(full1, { after: -1 }), weight(full1), false);

    const flat = [...full1, ...turn2()];
    const a2 = applyHistoryReply(a1.cursor, cursorQuery(a1.cursor), flat, weight(flat), false);
    expect(a2.items).toEqual(normalizeHistory(flat));
    expect(a2.cursor).toBeUndefined();
  });

  it('смена deriveSpeakers: не склейка, а полный проход с новым флагом (префикс старого правила не тянется)', () => {
    const full1 = turn1();
    const a1 = applyHistoryReply(undefined, { after: -1 }, serverTail(full1, { after: -1 }), weight(full1), false);

    // Сессия стала групповой: хвостовой ответ с прежним флагом не продолжит префикс
    // старого правила — вызывающий обязан просить полную историю (useSession), а здесь —
    // полный проход по тому, что есть в ответе
    const groupTurn: Rec[] = [
      { kind: 'user_message', text: 'второй' },
      { kind: 'text', text: 'ответ второй', personaId: 'p2' },
      { kind: 'result', subtype: 'success' },
    ];
    const server2 = [...full1, ...groupTurn];
    const q2 = cursorQuery(a1.cursor);
    const r2 = serverTail(server2, q2);
    const a2 = applyHistoryReply(a1.cursor, q2, r2, weight(r2.messages), true);

    expect(a2.items).toEqual(normalizeHistory(groupTurn, { deriveSpeakers: true })); // без префикса старого правила
    expect(a2.cursor!.deriveSpeakers).toBe(true);
    // Якорь ответа — индекс в полной истории; позиция внутри хвостового ответа —
    // со смещением на запрошенный after+1. Префикс курсора — то, что есть, с новым флагом
    expect(a2.cursor!.anchorIndex).toBe(6);
    expect(a2.cursor!.normalized).toEqual(normalizeHistory(groupTurn, { deriveSpeakers: true }));
    expect(a2.cursor!.rawLen).toBe(7);

    // Тот же флаг, но якорь не сдвинулся (пустой хвост): продолжения нет — курсор без
    // якоря, следующая загрузка полная
    const q3 = cursorQuery(a2.cursor);
    const r3 = serverTail(server2, q3);
    expect(r3.messages).toHaveLength(0); // страховка: история не менялась
    const a3 = applyHistoryReply(a2.cursor, q3, r3, weight(r3.messages), false);
    expect(a3.cursor!.anchorIndex).toBe(-1);
    expect(a3.cursor!.anchorFp).toBeNull();
    expect(cursorQuery(a3.cursor)).toEqual({ after: -1 });
  });

  // Контрактная ловушка (X-3, хвост ревью R-L3): хвостовой запрос + флаг, не совпавший
  // с курсором (флаг сменился в полёте запроса). Склейка запрещена, и items здесь —
  // только нормализованный хвост, НЕ полная история: вызывающий не вправе читать её
  // как ленту целиком. Реальный вызывающий (useSession.loadHistory) этой комбинации
  // не производит — при смене флага просит полную историю (after=-1, renormalize);
  // тест фиксирует, что случится, если комбинация всё же придёт.
  it('хвостовой запрос + несовпавший флаг: items — только хвост без префикса, не полная история', () => {
    const full1 = turn1();
    const a1 = applyHistoryReply(undefined, { after: -1 }, serverTail(full1, { after: -1 }), weight(full1), false);
    const tail: Rec[] = [{ kind: 'user_message', text: 'второй' }, { kind: 'result', subtype: 'success' }];
    const q = cursorQuery(a1.cursor); // хвостовой запрос старого флага
    expect(q.after).toBe(3);
    const r = serverTail([...full1, ...tail], q);
    const a = applyHistoryReply(a1.cursor, q, r, weight(r.messages), true); // применение с новым флагом

    // Ловушка: в items нет префикса — только то, что пришло в хвосте. Полной историей
    // этот ответ не является (с префиксом было бы 6 записей)
    expect(a.items).toEqual(normalizeHistory(tail, { deriveSpeakers: true }));
    expect(a.items.length).toBe(tail.length);
    // Курсор перестроен по ответу: rawLen — позиция хвоста в полной истории, якорь его ответа
    expect(a.cursor!.rawLen).toBe(6);
    expect(a.cursor!.anchorIndex).toBe(5);
    expect(a.cursor!.deriveSpeakers).toBe(true);
  });

  it('фолбэк даты ошибки через границу: error без своей даты в хвосте берёт lastTs из переноса', () => {
    // Эталон полной нормализации: error без timestamp получает ts последнего текста префикса
    const raw: Rec[] = [
      { kind: 'user_message', text: 'вопрос', timestamp: 100 },
      { kind: 'text', text: 'ответ', timestamp: 200 },
      { kind: 'result', subtype: 'success' },
      { kind: 'error', text: 'сорвалось на следующем ходу' }, // своей даты нет
      { kind: 'result', subtype: 'success' },
    ];
    const full = normalizeHistory(raw);
    expect(full[3]).toMatchObject({ kind: 'error', ts: 200 }); // страховка: эталон фолбэчит на 200

    const r1 = serverTail(raw.slice(0, 3), { after: -1 });
    const a1 = applyHistoryReply(undefined, { after: -1 }, r1, weight(r1.messages), false);
    expect(a1.cursor!.lastTs).toBe(200); // перенос даты снят на якоре

    const q2 = cursorQuery(a1.cursor);
    const r2 = serverTail(raw, q2);
    const a2 = applyHistoryReply(a1.cursor, q2, r2, weight(r2.messages), false);
    expect(a2.items).toEqual(full); // хвостовой error фолбэчится на дату из переноса, как целиком
  });
});

// --- Счётчик полученного ---

describe('applyHistoryReply: счётчик полученного receivedBytes в курсоре (F3-S1b)', () => {
  it('полный цикл (полная загрузка + хвост): счётчик = сумма весов ответов', () => {
    const full1 = turn1();
    // 1. Первая загрузка after=-1: сервер отдаёт всё — счётчик = вес ответа
    const q1 = { after: -1 };
    const r1 = serverTail(full1, q1);
    const a1 = applyHistoryReply(undefined, q1, r1, weight(r1.messages), false);
    expect(a1.receivedBytes).toBe(weight(full1));
    expect(a1.cursor?.receivedBytes).toBe(weight(full1));

    // 2. Вторая загрузка: курсор на якоре первого хода, сервер отдаёт только хвост.
    // Счётчик = прошлый + вес этого ответа — это сумма весов ответов, а НЕ вес ленты:
    // здесь отброшенных записей нет, и разница с весом ленты — только склейка JSON
    const q2 = cursorQuery(a1.cursor);
    const server2 = [...full1, ...turn2()];
    const r2 = serverTail(server2, q2);
    expect(r2.reset).toBe(false); // страховка: сценарий именно склейка
    const a2 = applyHistoryReply(a1.cursor, q2, r2, weight(r2.messages), false);
    expect(a2.items).toEqual(normalizeHistory(server2));
    expect(a2.receivedBytes).toBe(weight(full1) + weight(turn2()));
    expect(a2.cursor?.receivedBytes).toBe(weight(full1) + weight(turn2()));
  });

  it('якорь в середине префикса (загрузка во время идущего хода): счётчик = полученное, завышение = вес отброшенного хвоста', () => {
    // Первая загрузка случилась во время идущего хода: после якоря в полной выдаче лежат
    // частичные записи незавершённого ответа — они попадут в ленту клиента
    const partial2: Rec[] = [{ kind: 'text', text: 'ответ 2, идёт ход' }];
    const history1 = [...turn1(), ...partial2];
    const q1 = { after: -1 };
    const r1 = serverTail(history1, q1);
    expect(r1.anchorIndex).toBe(3); // страховка: якорь на конце завершённого хода, частичные — после него
    const a1 = applyHistoryReply(undefined, q1, r1, weight(history1), false);
    expect(a1.receivedBytes).toBe(weight(history1)); // отбрасывать пока нечего: счётчик == вес ленты

    // Ход 2 завершился, начался ход 3. Докачка №1: сервер отдаёт всё после якоря — снова с
    // частичными записями, что уже лежат в нашей ленте после якоря. Из ленты они отброшены
    // (придут заново в хвосте), но их вес остаётся в счётчике
    const done2: Rec[] = [{ kind: 'result', subtype: 'success' }];
    const partial3: Rec[] = [{ kind: 'text', text: 'ответ 3, идёт ход' }];
    const history2 = [...history1, ...done2, ...partial3];
    const q2 = cursorQuery(a1.cursor);
    expect(q2.after).toBe(3); // страховка: запрос именно хвост от старого якоря
    const r2 = serverTail(history2, q2);
    expect(r2.reset).toBe(false); // страховка: сценарий именно склейка
    const a2 = applyHistoryReply(a1.cursor, q2, r2, weight(r2.messages), false);
    expect(a2.items).toEqual(normalizeHistory(history2)); // лента правильная: отброшенные частичные пришли заново в хвосте
    expect(a2.receivedBytes).toBe(weight(history1) + weight(r2.messages)); // сумма весов ответов
    expect(a2.receivedBytes).toBeGreaterThan(weight(history2)); // верхняя оценка веса ленты
    expect(a2.receivedBytes - weight(history2)).toBe(weight(partial2)); // завышение = вес отброшенного хвоста

    // Докачка №2: ход 3 завершился, начался ход 4 — завышение накапливается на вес новых
    // отброшенных записей (склейки подряд, без сброса)
    const done3: Rec[] = [{ kind: 'result', subtype: 'success' }];
    const partial4: Rec[] = [{ kind: 'text', text: 'ответ 4, идёт ход' }];
    const history3 = [...history2, ...done3, ...partial4];
    const q3 = cursorQuery(a2.cursor);
    expect(q3.after).toBe(5); // страховка: якорь сдвинулся на конец завершённого хода 2
    const r3 = serverTail(history3, q3);
    expect(r3.reset).toBe(false); // страховка: снова склейка, не reset
    const a3 = applyHistoryReply(a2.cursor, q3, r3, weight(r3.messages), false);
    expect(a3.items).toEqual(normalizeHistory(history3));
    expect(a3.receivedBytes).toBe(weight(history1) + weight(r2.messages) + weight(r3.messages));
    expect(a3.receivedBytes).toBeGreaterThan(weight(history3));
    expect(a3.receivedBytes - weight(history3)).toBe(weight(partial2) + weight(partial3)); // накопление отброшенного
  });

  it('reset от сервера (отпечаток не совпал): счётчик только нового ответа, прошлый не прибавляется', () => {
    const full1 = turn1();
    const q1 = { after: -1 };
    const r1 = serverTail(full1, q1);
    const a1 = applyHistoryReply(undefined, q1, r1, weight(r1.messages), false);

    // Что-то до курсора переписано: сервер отвечает reset и полной лентой
    const rewritten = [{ kind: 'user_message', text: 'первый (переписан)' }, ...full1.slice(1)];
    const q2 = cursorQuery(a1.cursor);
    const r2 = serverTail(rewritten, q2);
    expect(r2.reset).toBe(true); // страховка: сценарий именно reset
    const a2 = applyHistoryReply(a1.cursor, q2, r2, weight(r2.messages), false);
    expect(a2.receivedBytes).toBe(weight(rewritten));
    expect(a2.cursor?.receivedBytes).toBe(weight(rewritten));
  });

  it('полная выдача после after=-1 при курсоре без якоря: счётчик только ответа', () => {
    // Курсор без якоря: у чата был только идущий ход — следующая загрузка снова полная
    const running = [{ kind: 'user_message', text: 'идёт ход' }];
    const q1 = { after: -1 };
    const r1 = serverTail(running, q1);
    expect(r1.anchorIndex).toBe(-1); // страховка: якоря правда нет
    const a1 = applyHistoryReply(undefined, q1, r1, weight(running), false);
    expect(a1.receivedBytes).toBe(weight(running));

    // Ход завершился: запрос снова after=-1, сервер отдаёт полную ленту —
    // счётчик начинается заново, прошлый к нему не прибавляется
    const done = [...running, { kind: 'result', subtype: 'success' }];
    const q2 = cursorQuery(a1.cursor);
    expect(q2).toEqual({ after: -1 }); // страховка: запрос действительно полный
    const r2 = serverTail(done, q2);
    const a2 = applyHistoryReply(a1.cursor, q2, r2, weight(r2.messages), false);
    expect(a2.receivedBytes).toBe(weight(done));
    expect(a2.cursor?.receivedBytes).toBe(weight(done));
  });

  it('плоский массив (старый сервер): счётчик возвращён, курсора нет', () => {
    const full1 = turn1();
    const q1 = { after: -1 };
    const r1 = serverTail(full1, q1);
    const a1 = applyHistoryReply(undefined, q1, r1, weight(r1.messages), false);

    // Старый сервер отвечает плоским массивом: следующая загрузка снова полная,
    // курсор сбрасывается — накопленный счётчик с ним уходит
    const flat = [...full1, ...turn2()];
    const a2 = applyHistoryReply(a1.cursor, cursorQuery(a1.cursor), flat, weight(flat), false);
    expect(a2.items).toEqual(normalizeHistory(flat));
    expect(a2.receivedBytes).toBe(weight(flat));
    expect(a2.cursor).toBeUndefined();
  });

  it('вес обязателен: явный нуль — тоже значение, счётчик 0 (дефолта replyBytes=0 больше нет)', () => {
    const full1 = turn1();
    const q1 = { after: -1 };
    const r1 = serverTail(full1, q1);
    const a1 = applyHistoryReply(undefined, q1, r1, 0, false);
    expect(a1.receivedBytes).toBe(0);
    expect(a1.cursor?.receivedBytes).toBe(0);

    const a2 = applyHistoryReply(a1.cursor, cursorQuery(a1.cursor), [...full1], 0, false); // плоский, вес 0
    expect(a2.receivedBytes).toBe(0);
    expect(a2.cursor).toBeUndefined();
  });
});
