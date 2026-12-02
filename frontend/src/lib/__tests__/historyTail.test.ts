import { describe, it, expect } from 'vitest';
import {
  applyHistoryReply, applyRenormalize, cursorQuery, earlierQuery, EARLIER_PAGE_LIMIT, INITIAL_FRAME_LIMIT,
} from '../historyTail';
import { normalizeHistory } from '../chatReducer';

// Фейковый сервер: тот же алгоритм, что ChatHistoryTail.Compute на бэке (W3 A1: общий
// оконный конверт начального кадра, хвоста и ранней страницы; образец — serverWindow в
// hooks/__tests__/useSession.test.ts). Вес ответа — длина его JSON: так его мерит
// вызывающий, передавая в applyHistoryReply
type Rec = { kind: string; [k: string]: unknown };
type Q = { after: number; fp?: string; limit?: number; before?: number };
const MAX_LIMIT = 500; // backend ChatHistoryPaginator.MaxLimit

// Несвежий сервер: та же выдача, но сверку fp ранней страницы НЕ делает (ветка
// «before без fp — прежняя пагинация»). Для проверки того, что запрос fp обязателен:
// без него переписанная история склеилась бы с окном по протухшим абсолютным индексам
function serverWindowStale(history: Rec[], q: Q) {
  const s = serverWindow(history, { ...q, fp: undefined });
  return { ...s, anchorFp: q.fp ?? s.anchorFp };
}

function serverWindow(history: Rec[], q: Q) {
  let anchor = -1;
  history.forEach((r, i) => { if (r.kind === 'result' || r.kind === 'error' || r.kind === 'interrupted') anchor = i; });
  const fpOf = (i: number) => (i < 0 ? null : JSON.stringify(history.slice(0, i + 1)));
  const anchorFp = fpOf(anchor);
  const total = history.length;
  // Ответ-замена: без limit — прежняя полная выдача; с limit — хвостовая страница
  const resetWindow = () => {
    if (q.limit === undefined)
      return { reset: true, messages: [...history], anchorIndex: anchor, anchorFp, start: 0, total, hasMore: false, cursor: null as number | null };
    const take = Math.max(1, Math.min(q.limit, MAX_LIMIT));
    const start = Math.max(0, total - take);
    return { reset: true, messages: history.slice(start), anchorIndex: anchor, anchorFp, start, total, hasMore: start > 0, cursor: start > 0 ? start : null };
  };
  if (q.after >= 0) {
    const at = q.after;
    if (at >= total || fpOf(at) !== q.fp) return resetWindow();
    // Успешный хвост limit не режет (потерял бы новые события)
    return { reset: false, messages: history.slice(at + 1), anchorIndex: anchor, anchorFp, start: at + 1, total, hasMore: at + 1 > 0, cursor: at + 1 };
  }
  if (q.before !== undefined) {
    // Ранняя страница [before-size..before-1]; с fp — сверка текущего якоря: не совпал — reset
    if (q.fp !== undefined && q.fp !== anchorFp) return resetWindow();
    const size = q.limit ?? 20;
    const start = Math.max(0, q.before - size);
    const cursor = start > 0 ? start : null;
    return { reset: false, messages: history.slice(start, q.before), anchorIndex: anchor, anchorFp, start, total, hasMore: start > 0, cursor };
  }
  return resetWindow(); // after=-1 без before — начальный кадр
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

// --- Сырое окно и курсор (W3 A2) ---

describe('applyHistoryReply: сырое окно и курсор (W3 A2)', () => {
  it('начальный кадр с limit: raw = хвостовая страница, items = её нормализация, окно и якорь в курсоре', () => {
    const full1 = turn1();
    const q1 = { after: -1, limit: 3 };
    const r1 = serverWindow(full1, q1);
    const a1 = applyHistoryReply(undefined, q1, r1, weight(r1.messages), false);

    // Окно — последние 3 записи; первой (user_message) в ленте нет
    const c = a1.cursor!;
    expect(c.raw).toEqual(full1.slice(1));
    expect(c.raw.length).toBeLessThan(full1.length); // второй полной ленты в памяти нет
    expect(c.start).toBe(1);
    expect(c.rawLen).toBe(4);
    expect(c.anchorIndex).toBe(3);
    expect(c.deriveSpeakers).toBe(false);
    // Проекция окна структурно равна полной нормализации на тех же индексах
    expect(a1.items).toEqual(normalizeHistory(full1.slice(1)));
    // Курсор ранней страницы — эксклюзивный before следующей страницы
    expect(c.pageCursor).toBe(1);
  });

  it('начальный кадр без limit (старый формат): окно = вся выдача, курсор тот же контракт', () => {
    const full1 = turn1();
    const q1 = { after: -1 };
    const r1 = serverWindow(full1, q1);
    const a1 = applyHistoryReply(undefined, q1, r1, weight(r1.messages), false);
    expect(a1.items).toEqual(normalizeHistory(full1));
    const c = a1.cursor!;
    expect(c.raw).toEqual(full1);
    expect(c.start).toBe(0);
    expect(c.rawLen).toBe(4);
    expect(c.anchorIndex).toBe(3);
    expect(c.pageCursor).toBeNull(); // до начала истории дошли
  });

  it('хвост при якоря внутри окна (A≥start): сырые записи до якоря переиспользуются, после — из ответа; items равны полной нормализации', () => {
    const full1 = turn1();
    const a1 = applyHistoryReply(undefined, { after: -1 }, serverWindow(full1, { after: -1 }), weight(full1), false);
    const q2 = cursorQuery(a1.cursor);
    expect(q2).toEqual({ after: 3, fp: expect.any(String) }); // страховка: запрос — хвост от якоря
    const server2 = [...full1, ...turn2()];
    const r2 = serverWindow(server2, q2);
    expect(r2.reset).toBe(false); // страховка: сценарий именно склейка
    const a2 = applyHistoryReply(a1.cursor, q2, r2, weight(r2.messages), false);

    // Эталон — нормализация объединённого raw целиком: ни одного расхождения (c1)
    const combined = [...a2.cursor!.raw];
    expect(a2.items).toEqual(normalizeHistory(combined));
    expect(combined).toEqual(server2); // окно совпало с историей сервера целиком
    // Записи до якоря — те же объекты (переиспользованы, не переписаны); после якоря — из ответа
    for (let i = 0; i < 4; i++) expect(a2.cursor!.raw[i]).toBe(a1.cursor!.raw[i]);
    expect(a2.cursor!.raw[4]).toBe(r2.messages[0]);
    expect(a2.cursor!.start).toBe(0);
    expect(a2.cursor!.rawLen).toBe(6);
    expect(a2.cursor!.anchorIndex).toBe(5);
  });

  it('записи после якоря обрабатываются заново: перекрытие окна из ответа заменяется, старое не переиспользуется', () => {
    // Первая загрузка посреди идущего хода: после якоря — частичные записи
    const partial: Rec[] = [{ kind: 'text', text: 'ответ 2, идёт ход' }];
    const history1 = [...turn1(), ...partial];
    const a1 = applyHistoryReply(undefined, { after: -1 }, serverWindow(history1, { after: -1 }), weight(history1), false);
    expect(a1.items[4]).toMatchObject({ kind: 'text', text: 'ответ 2, идёт ход' });

    // Ход завершился: та же запись после якоря переписана. Докачка приносит новый хвост —
    // старая запись после якоря выбрасывается, её место занимает ответ
    const doneTurn2: Rec[] = [{ kind: 'text', text: 'ответ 2, готово' }, { kind: 'result', subtype: 'success' }];
    const history2 = [...turn1(), ...doneTurn2];
    const q2 = cursorQuery(a1.cursor);
    const r2 = serverWindow(history2, q2);
    expect(r2.reset).toBe(false); // страховка: префикс совпал, приклеивается хвост
    const a2 = applyHistoryReply(a1.cursor, q2, r2, weight(r2.messages), false);

    expect(a2.items).toEqual(normalizeHistory(history2));
    expect(a2.items.some(it => it.kind === 'text' && it.text === 'ответ 2, идёт ход')).toBe(false);
    expect(a2.cursor!.raw[4]).not.toBe(a1.cursor!.raw[4]);
  });

  it('якорь раньше начала окна (A<start): записи ответа до начала окна отбрасываются, окно остаётся хвостовым', () => {
    // Длинный идущий ход: первый ход завершён (якорь 3), после него 5 незавершённых
    // записей; начальный кадр limit=2 → окно [7..8] — начало окна ПОЗДЕ якоря
    const running: Rec[] = [
      { kind: 'user_message', text: 'второй' },
      { kind: 'tool_use', id: 't2', name: 'Bash', input: {} },
      { kind: 'text', text: 'печатает' },
      { kind: 'tool_use', id: 't3', name: 'Read', input: {} },
      { kind: 'text', text: 'дочитывает' },
    ];
    const hist1: Rec[] = [...turn1(), ...running]; // total 9, anchor 3
    const q1 = { after: -1, limit: 2 };
    const a1 = applyHistoryReply(undefined, q1, serverWindow(hist1, q1), weight(hist1.slice(7)), false);
    expect(a1.cursor!.start).toBe(7); // страховка: окно — последние 2 записи
    expect(a1.cursor!.anchorIndex).toBe(3); // страховка: якорь раньше начала окна

    // Ход продолжается (терминальной записи нет — якорь не сдвигается), сервер дописывает
    // ещё записи. Хвостовой ответ начинается с after+1=4 — раньше нашего окна
    const hist2 = [...hist1, { kind: 'text', text: 'ещё печатает' }]; // total 10
    const q2 = cursorQuery(a1.cursor);
    expect(q2.after).toBe(3); // страховка: запрос — от якоря раньше окна
    const r2 = serverWindow(hist2, q2);
    expect(r2.reset).toBe(false); // страховка: префикс [0..3] совпал
    expect(r2.start).toBe(4); // страховка: ответ начинается раньше окна
    const a2 = applyHistoryReply(a1.cursor, q2, r2, weight(r2.messages), false);

    // Записи ответа 4..6 (до начала окна) отброшены: окно не расползается назад на
    // хвостовой склейке. Всё с 7 — из ответа (он авторитетен для всего после after)
    expect(a2.cursor!.start).toBe(7);
    expect(a2.cursor!.raw).toEqual(hist2.slice(7));
    expect(a2.cursor!.raw[0]).toBe(hist2[7]);
    expect(a2.cursor!.anchorIndex).toBe(3); // якорь не сдвинулся: новых терминальных записей нет
    expect(a2.items).toEqual(normalizeHistory(hist2.slice(7)));
  });

  it('ранняя страница: raw = earlier + raw, start уменьшается, items равны полной нормализации объединённого raw', () => {
    // 12 записей: начальный кадр limit=4 → окно [8..11]; ранняя страница before=8 limit=8 → [0..7]
    const hist: Rec[] = [...turn1(), ...turn2(), ...turn1(), ...turn2()];
    const q1 = { after: -1, limit: 4 };
    const a1 = applyHistoryReply(undefined, q1, serverWindow(hist, q1), weight(hist.slice(8)), false);
    expect(a1.cursor!.start).toBe(8); // страховка: окно — последние 4 записи
    expect(a1.cursor!.hasMore).toBe(true); // страховка: до начала ещё не дошли (A3 — признак запроса)
    const q2 = earlierQuery(a1.cursor);
    // A3: запрос ранней страницы — before&limit&fp якоря, параметры зафиксированы (c1)
    expect(q2).toEqual({ after: -1, before: 8, limit: EARLIER_PAGE_LIMIT, fp: expect.any(String) });
    const r2 = serverWindow(hist, { ...q2!, limit: 8 });
    expect(r2.reset).toBe(false); // страховка: якорь совпал — это страница, не reset
    const a2 = applyHistoryReply(a1.cursor, { ...q2!, limit: 8 }, r2, weight(r2.messages), false);

    // Окно расширено назад: earlier + прежнее raw, start — у начала страницы
    expect(a2.cursor!.raw).toEqual(hist);
    expect(a2.cursor!.start).toBe(0);
    expect(a2.cursor!.rawLen).toBe(12);
    // c1: после prepend результат структурно равен normalizeHistory по объединённому raw
    expect(a2.items).toEqual(normalizeHistory(hist));
    // Дальше назад уже некуда: курсор ранней страницы погас вместе с признаком
    expect(a2.cursor!.pageCursor).toBeNull();
    expect(a2.cursor!.hasMore).toBe(false);
    expect(earlierQuery(a2.cursor)).toBeNull();
  });

  it('ранняя страница с fp якоря: история переписана — сервер отвечает reset, окно не склеивается с протухшим', () => {
    const hist: Rec[] = [...turn1(), ...turn2(), ...turn1(), ...turn2()]; // 12 записей
    const q1 = { after: -1, limit: 4 };
    const a1 = applyHistoryReply(undefined, q1, serverWindow(hist, q1), weight(hist.slice(8)), false);
    const q2 = earlierQuery(a1.cursor)!;
    expect(q2.fp).toBeTruthy(); // страховка: запрос ранней страницы всегда с эхом своего якоря

    // Сервер переписал начало истории (откат/правка): отпечаток якоря другой,
    // абсолютные индексы склеивать нельзя — ответ reset с хвостовой страницей
    const rewritten: Rec[] = [{ kind: 'user_message', text: 'ПЕРЕПИСАНО' }, ...hist.slice(1)];
    const r2 = serverWindow(rewritten, { ...q2, limit: 4 });
    expect(r2.reset).toBe(true); // страховка: fp не совпал — это замена
    const a2 = applyHistoryReply(a1.cursor, { ...q2, limit: 4 }, r2, weight(r2.messages), false);
    expect(a2.cursor!.raw).toEqual(rewritten.slice(8)); // замена окна, не prepend

    // Мутация «убрать fp у prepend»: без эха якоря сервер не видит, что история
    // переписана, и отдаёт прежнюю страницу — склейка дала бы окно из протухших записей
    const rNoFp = serverWindowStale(rewritten, { ...q2, limit: 4 });
    expect(rNoFp.reset).toBe(false); // страховка: без сверки это была бы «страница»
    const aNoFp = applyHistoryReply(a1.cursor, { ...q2, limit: 4, fp: undefined }, rNoFp, weight(rNoFp.messages), false);
    expect(aNoFp.cursor!.raw).toEqual([...rewritten.slice(4, 8), ...hist.slice(8)]); // протухшая склейка: старое начало + свежий хвост
  });

  it('якоря нет (anchorIndex=-1): следующий запрос — начальный кадр after=-1&limit', () => {
    const running = [{ kind: 'user_message', text: 'идёт ход' }];
    const a1 = applyHistoryReply(undefined, { after: -1 }, serverWindow(running, { after: -1 }), weight(running), false);
    expect(a1.cursor!.anchorIndex).toBe(-1);
    expect(a1.cursor!.anchorFp).toBeNull();
    expect(cursorQuery(a1.cursor)).toEqual({ after: -1, limit: INITIAL_FRAME_LIMIT });

    // Ход завершился: запрос снова начальный кадр, сервер отдаёт окно — якорь появляется
    const done = [...running, { kind: 'result', subtype: 'success' }];
    const q2 = cursorQuery(a1.cursor);
    const a2 = applyHistoryReply(a1.cursor, q2, serverWindow(done, q2), weight(done), false);
    expect(a2.cursor!.anchorIndex).toBe(1);
  });

  it('якоря нет при hasMore (первый незавершённый ход на длинной истории): ранняя страница нечем запросима', () => {
    // Доработка A3: 102 записи идущего хода, терминальной нет. Начальный кадр limit=100 →
    // окно [2..101]: до начала не дошли (hasMore, курсор 2), но якоря нет — нечем сверять
    // абсолютные индексы. Тот же признак, что гейтит контрол «Показать ранее»: запроса
    // нет — неактивного контрола и бесполезного клика нет
    const running: Rec[] = [
      { kind: 'user_message', text: 'живой ход' },
      ...Array.from({ length: 101 }, (_, i) => ({ kind: 'tool_use', id: `r${i}`, name: 'Bash', input: {} })),
    ];
    const q1 = { after: -1, limit: INITIAL_FRAME_LIMIT };
    const a1 = applyHistoryReply(undefined, q1, serverWindow(running, q1), weight(running.slice(2)), false);
    expect(a1.cursor!.start).toBe(2); // страховка: окно не у начала
    expect(a1.cursor!.hasMore).toBe(true); // страховка: ранние записи есть
    expect(a1.cursor!.anchorFp).toBeNull(); // страховка: якоря нет
    expect(earlierQuery(a1.cursor)).toBeNull();

    // Ход завершился: следующий начальный кадр (якоря же нет) даёт окно с якорем — окно
    // всё ещё не у начала, ранняя страница запросима без пересоздания чата
    const done = [...running, { kind: 'result', subtype: 'success' }]; // total 103
    const q2 = cursorQuery(a1.cursor);
    const a2 = applyHistoryReply(a1.cursor, q2, serverWindow(done, q2), weight(done.slice(3)), false);
    expect(a2.cursor!.anchorFp).not.toBeNull(); // страховка: якорь есть
    expect(earlierQuery(a2.cursor)).toEqual({ after: -1, before: 3, limit: EARLIER_PAGE_LIMIT, fp: expect.any(String) });
  });

  it('reset от сервера (отпечаток не совпал): окно заменено хвостовой страницей, счётчик заново', () => {
    const full1 = turn1();
    const a1 = applyHistoryReply(undefined, { after: -1 }, serverWindow(full1, { after: -1 }), weight(full1), false);

    // Что-то до курсора переписано: сервер отвечает reset с хвостовой страницей (limit из запроса)
    const rewritten = [{ kind: 'user_message', text: 'первый (переписан)' }, ...full1.slice(1)];
    const q2 = { ...cursorQuery(a1.cursor), limit: 2 };
    const r2 = serverWindow(rewritten, q2);
    expect(r2.reset).toBe(true); // страховка: сценарий именно reset
    const a2 = applyHistoryReply(a1.cursor, q2, r2, weight(r2.messages), false);

    expect(a2.cursor!.raw).toEqual(rewritten.slice(2));
    expect(a2.cursor!.start).toBe(2);
    expect(a2.items).toEqual(normalizeHistory(rewritten.slice(2)));
    expect(a2.receivedBytes).toBe(weight(rewritten.slice(2))); // прошлый счётчик не прибавляется
  });

  it('плоский массив (старый сервер): нормализованный ответ, курсора нет', () => {
    const full1 = turn1();
    const a1 = applyHistoryReply(undefined, { after: -1 }, serverWindow(full1, { after: -1 }), weight(full1), false);
    const flat = [...full1, ...turn2()];
    const a2 = applyHistoryReply(a1.cursor, cursorQuery(a1.cursor), flat, weight(flat), false);
    expect(a2.items).toEqual(normalizeHistory(flat));
    expect(a2.cursor).toBeUndefined();
  });

  it('перенос через границу окна: derive-разделитель на стыке, как при полной нормализации', () => {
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

    const r1 = serverWindow(raw.slice(0, 3), { after: -1 });
    const a1 = applyHistoryReply(undefined, { after: -1 }, r1, weight(r1.messages), true);
    expect(a1.cursor!.deriveSpeakers).toBe(true);

    const q2 = cursorQuery(a1.cursor);
    const r2 = serverWindow(raw, q2);
    const a2 = applyHistoryReply(a1.cursor, q2, r2, weight(r2.messages), true);
    expect(a2.items).toEqual(full); // граница не рвёт derive: ровно тот же массив, что целиком
  });

  it('фолбэк даты ошибки через границу: error без своей даты в хвосте берёт lastTs из записей окна', () => {
    const raw: Rec[] = [
      { kind: 'user_message', text: 'вопрос', timestamp: 100 },
      { kind: 'text', text: 'ответ', timestamp: 200 },
      { kind: 'result', subtype: 'success' },
      { kind: 'error', text: 'сорвалось на следующем ходу' }, // своей даты нет
      { kind: 'result', subtype: 'success' },
    ];
    const full = normalizeHistory(raw);
    expect(full[3]).toMatchObject({ kind: 'error', ts: 200 }); // страховка: эталон фолбэчит на 200

    const r1 = serverWindow(raw.slice(0, 3), { after: -1 });
    const a1 = applyHistoryReply(undefined, { after: -1 }, r1, weight(r1.messages), false);
    const q2 = cursorQuery(a1.cursor);
    const r2 = serverWindow(raw, q2);
    const a2 = applyHistoryReply(a1.cursor, q2, r2, weight(r2.messages), false);
    expect(a2.items).toEqual(full); // хвостовой error фолбэчится на дату записи окна, как целиком
  });

  it('якорь не сдвинулся (пустой хвост): окно и якорь остаются, лента та же', () => {
    const full1 = [...turn1(), ...turn2()];
    const a1 = applyHistoryReply(undefined, { after: -1 }, serverWindow(full1, { after: -1 }), weight(full1), false);
    const q2 = cursorQuery(a1.cursor);
    const r2 = serverWindow(full1, q2);
    expect(r2.messages).toHaveLength(0); // страховка: история не менялась, хвост пуст
    const a2 = applyHistoryReply(a1.cursor, q2, r2, weight(r2.messages), false);

    expect(a2.cursor!.raw).toEqual(full1);
    expect(a2.cursor!.anchorIndex).toBe(a1.cursor!.anchorIndex);
    expect(a2.items).toEqual(normalizeHistory(full1));
  });
});

// --- Перенормировка окна локально (W3 A2) ---

describe('applyRenormalize: смена deriveSpeakers — перенормировка окна локально (c2)', () => {
  const groupRaw: Rec[] = [
    { kind: 'user_message', text: 'привет' },
    { kind: 'text', text: 'ответ первой', personaId: 'p1' },
    { kind: 'result', subtype: 'success' },
    { kind: 'user_message', text: 'а вторая?' },
    { kind: 'text', text: 'ответ второй', personaId: 'p2' },
    { kind: 'result', subtype: 'success' },
  ];

  it('окно перенормировано новым флагом; якорь, окно и счётчик не тронуты; сервер не спрашивается', () => {
    const a1 = applyHistoryReply(undefined, { after: -1 }, serverWindow(groupRaw, { after: -1 }), weight(groupRaw), false);
    expect(a1.items.some(it => it.kind === 'companion_switched')).toBe(false); // страховка: без разделителей

    const r = applyRenormalize(a1.cursor!, true);
    expect(r.items).toEqual(normalizeHistory(groupRaw, { deriveSpeakers: true }));
    expect(r.items.some(it => it.kind === 'companion_switched')).toBe(true);
    // Окно, якорь, вес — те же: изменилась только проекция и её флаг
    expect(r.cursor.raw).toBe(a1.cursor!.raw);
    expect(r.cursor.start).toBe(a1.cursor!.start);
    expect(r.cursor.rawLen).toBe(a1.cursor!.rawLen);
    expect(r.cursor.anchorIndex).toBe(a1.cursor!.anchorIndex);
    expect(r.cursor.anchorFp).toBe(a1.cursor!.anchorFp);
    expect(r.cursor.receivedBytes).toBe(a1.cursor!.receivedBytes);
    expect(r.cursor.deriveSpeakers).toBe(true);

    // Обратная смена — тоже локально: сырых записей достаточно в обе стороны
    const back = applyRenormalize(r.cursor, false);
    expect(back.items).toEqual(normalizeHistory(groupRaw));
  });

  it('второй полной ленты нет: и курсор, и проекция живут ровно размером окна', () => {
    // 8 записей, окно — последние 4: ни raw, ни items не больше окна
    const hist: Rec[] = [...turn1(), ...turn2(), ...turn1(), ...turn2()];
    const q1 = { after: -1, limit: 4 };
    const a1 = applyHistoryReply(undefined, q1, serverWindow(hist, q1), weight(hist.slice(4)), false);
    const r = applyRenormalize(a1.cursor!, true);
    expect(r.cursor.raw.length).toBe(4);
    expect(r.items.length).toBeLessThanOrEqual(4); // проекция окна, а не полной ленты
    expect(r.items.length).toBe(r.cursor.raw.length); // ни одной лишней записи за окном
  });
});

// --- Счётчик полученного ---

describe('applyHistoryReply: счётчик полученного receivedBytes в курсоре (F3-S1b)', () => {
  it('полный цикл (начальный кадр + хвост): счётчик = сумма весов ответов', () => {
    const full1 = turn1();
    const q1 = { after: -1 };
    const r1 = serverWindow(full1, q1);
    const a1 = applyHistoryReply(undefined, q1, r1, weight(r1.messages), false);
    expect(a1.receivedBytes).toBe(weight(full1));
    expect(a1.cursor?.receivedBytes).toBe(weight(full1));

    const q2 = cursorQuery(a1.cursor);
    const server2 = [...full1, ...turn2()];
    const r2 = serverWindow(server2, q2);
    expect(r2.reset).toBe(false); // страховка: сценарий именно склейка
    const a2 = applyHistoryReply(a1.cursor, q2, r2, weight(r2.messages), false);
    expect(a2.items).toEqual(normalizeHistory(server2));
    expect(a2.receivedBytes).toBe(weight(full1) + weight(turn2()));
    expect(a2.cursor?.receivedBytes).toBe(weight(full1) + weight(turn2()));
  });

  it('якорь в середине окна (загрузка во время идущего хода): завышение = вес отброшенного перекрытия', () => {
    const partial2: Rec[] = [{ kind: 'text', text: 'ответ 2, идёт ход' }];
    const history1 = [...turn1(), ...partial2];
    const a1 = applyHistoryReply(undefined, { after: -1 }, serverWindow(history1, { after: -1 }), weight(history1), false);
    expect(a1.receivedBytes).toBe(weight(history1)); // отбрасывать пока нечего: счётчик == вес окна

    // Ход 2 завершился, начался ход 3. Докачка: перекрытие окна после якоря выбрасывается,
    // его байты остаются в счётчике
    const done2: Rec[] = [{ kind: 'result', subtype: 'success' }];
    const partial3: Rec[] = [{ kind: 'text', text: 'ответ 3, идёт ход' }];
    const history2 = [...history1, ...done2, ...partial3];
    const q2 = cursorQuery(a1.cursor);
    expect(q2.after).toBe(3); // страховка: запрос именно хвост от старого якоря
    const r2 = serverWindow(history2, q2);
    expect(r2.reset).toBe(false); // страховка: сценарий именно склейка
    const a2 = applyHistoryReply(a1.cursor, q2, r2, weight(r2.messages), false);
    expect(a2.items).toEqual(normalizeHistory(history2));
    expect(a2.receivedBytes).toBe(weight(history1) + weight(r2.messages)); // сумма весов ответов
    expect(a2.receivedBytes).toBeGreaterThan(weight(history2)); // верхняя оценка веса окна
    expect(a2.receivedBytes - weight(history2)).toBe(weight(partial2)); // завышение = вес отброшенного перекрытия

    // Докачка №2: завышение накапливается на вес новых отброшенных записей
    const done3: Rec[] = [{ kind: 'result', subtype: 'success' }];
    const partial4: Rec[] = [{ kind: 'text', text: 'ответ 4, идёт ход' }];
    const history3 = [...history2, ...done3, ...partial4];
    const q3 = cursorQuery(a2.cursor);
    expect(q3.after).toBe(5); // страховка: якорь сдвинулся на конец завершённого хода 2
    const r3 = serverWindow(history3, q3);
    expect(r3.reset).toBe(false); // страховка: снова склейка, не reset
    const a3 = applyHistoryReply(a2.cursor, q3, r3, weight(r3.messages), false);
    expect(a3.items).toEqual(normalizeHistory(history3));
    expect(a3.receivedBytes).toBe(weight(history1) + weight(r2.messages) + weight(r3.messages));
    expect(a3.receivedBytes - weight(history3)).toBe(weight(partial2) + weight(partial3));
  });

  it('reset от сервера: счётчик только нового ответа, прошлый не прибавляется', () => {
    const full1 = turn1();
    const a1 = applyHistoryReply(undefined, { after: -1 }, serverWindow(full1, { after: -1 }), weight(full1), false);
    const rewritten = [{ kind: 'user_message', text: 'первый (переписан)' }, ...full1.slice(1)];
    const q2 = cursorQuery(a1.cursor);
    const r2 = serverWindow(rewritten, q2);
    expect(r2.reset).toBe(true); // страховка: сценарий именно reset
    const a2 = applyHistoryReply(a1.cursor, q2, r2, weight(r2.messages), false);
    expect(a2.receivedBytes).toBe(weight(rewritten));
    expect(a2.cursor?.receivedBytes).toBe(weight(rewritten));
  });

  it('начальный кадр при курсоре без якоря: счётчик начинается заново', () => {
    const running = [{ kind: 'user_message', text: 'идёт ход' }];
    const a1 = applyHistoryReply(undefined, { after: -1 }, serverWindow(running, { after: -1 }), weight(running), false);
    expect(a1.cursor!.anchorIndex).toBe(-1);

    const done = [...running, { kind: 'result', subtype: 'success' }];
    const q2 = cursorQuery(a1.cursor);
    expect(q2.after).toBe(-1); // страховка: запрос действительно начальный
    const a2 = applyHistoryReply(a1.cursor, q2, serverWindow(done, q2), weight(done), false);
    expect(a2.receivedBytes).toBe(weight(done));
    expect(a2.cursor?.receivedBytes).toBe(weight(done));
  });

  it('вес обязателен: явный нуль — тоже значение, счётчик 0', () => {
    const full1 = turn1();
    const a1 = applyHistoryReply(undefined, { after: -1 }, serverWindow(full1, { after: -1 }), 0, false);
    expect(a1.receivedBytes).toBe(0);
    expect(a1.cursor?.receivedBytes).toBe(0);

    const a2 = applyHistoryReply(a1.cursor, cursorQuery(a1.cursor), [...full1], 0, false); // плоский, вес 0
    expect(a2.receivedBytes).toBe(0);
    expect(a2.cursor).toBeUndefined();
  });
});
