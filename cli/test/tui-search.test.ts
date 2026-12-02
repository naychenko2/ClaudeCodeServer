// Быстрый поиск в TUI (CS-6): мгновенный title-fallback, удалённый запрос с debounce,
// Ctrl+K/Ctrl+G, PgUp/PgDn, ↑/↓/Enter/Esc и epoch-защита от поздних ответов.
// Сервер заменён очередью ответов: тест сам решает, когда и в каком порядке они придут.

import test from 'node:test';
import assert from 'node:assert/strict';

import type { FetchImpl } from '../src/api/client.ts';
import type { ChatSearchResponseDto } from '../src/api/types.ts';
import { searchPageSize, type SearchRow } from '../src/tui/view.ts';
import { makeHarness, type Harness } from './helpers/tui-harness.ts';

const KEY_CTRL_K = '\x0b';
const KEY_CTRL_G = '\x07';
const KEY_CTRL_F = '\x06';
const KEY_DOWN = '\x1b[B';
const KEY_PGUP = '\x1b[5~';
const KEY_PGDN = '\x1b[6~';
const KEY_ENTER = '\r';

const DEBOUNCE = 1; // мс — тест не ждёт реальных 250

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Пауза debounce + микротаски: запрос гарантированно ушёл. */
async function settle(): Promise<void> {
  await wait(DEBOUNCE + 4);
  await tick();
}

type Pending = {
  url: string;
  init: RequestInit;
  resolve: (body: unknown) => void;
  reject: (err: unknown) => void;
};

/**
 * Очередь ответов. Abort сигналом подстава намеренно НЕ отклоняет: реальная сеть
 * может доставить уже начатый ответ, и именно этот случай проверяет epoch-защита.
 */
function queuedFetch(): { fetchImpl: FetchImpl; pending: Pending[] } {
  const pending: Pending[] = [];
  const fetchImpl: FetchImpl = (url: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
    pending.push({
      url: String(url),
      init: init ?? {},
      resolve: (body) => resolve({
        ok: true,
        status: 200,
        text: () => Promise.resolve(JSON.stringify(body)),
        headers: new Headers(),
      } as Response),
      reject,
    });
  });
  return { fetchImpl, pending };
}

function response(
  items: Array<{ id: string; name: string; projectId?: string | null; parts?: Array<{ text: string; match: boolean }> }>,
  patch: Partial<ChatSearchResponseDto> = {},
): ChatSearchResponseDto {
  return {
    items: items.map((item) => ({
      chat: {
        id: item.id,
        name: item.name,
        projectId: item.projectId ?? null,
        status: 'active',
        updatedAt: '2026-11-29T10:00:00Z',
      },
      projectName: item.projectId === undefined || item.projectId === null ? null : 'AI Home',
      match: item.parts === undefined
        ? null
        : { kind: 'human', messageIndex: 1, timestamp: null, parts: item.parts },
    })),
    nextCursor: null,
    complete: true,
    indexState: 'ready',
    contentSearched: true,
    ...patch,
  };
}

/**
 * Эмулятор терминала по сырым записям: только подчёркивание. Курсорные CSI двигают
 * позицию, SGR 0/4/24 включают и гасят атрибут — всё остальное (цвет, фон) для пробы
 * не важно. Так проверяется то, что реально увидел бы терминал: ячейка помнит
 * последний активный на момент записи атрибут.
 */
function underlineGrid(chunks: string[], width: number, height: number): boolean[][] {
  const grid: boolean[][] = [];
  for (let row = 0; row < height; row += 1) grid.push(new Array<boolean>(width).fill(false));
  const stream = chunks.join('');
  let row = 0;
  let col = 0;
  let underline = false;
  let i = 0;
  while (i < stream.length) {
    const rest = stream.slice(i);
    // eslint-disable-next-line no-control-regex
    const cursor = /^\x1b\[(\d+);(\d+)H/.exec(rest);
    if (cursor !== null) {
      row = Number(cursor[1]) - 1;
      col = Number(cursor[2]) - 1;
      i += cursor[0].length;
      continue;
    }
    if (rest.startsWith('\x1b[?2026h') || rest.startsWith('\x1b[?2026l')) {
      i += 7;
      continue;
    }
    if (rest.startsWith('\x1b[')) {
      // eslint-disable-next-line no-control-regex
      const sgr = /^\x1b\[([0-9;]*)m/.exec(rest);
      if (sgr !== null) {
        for (const raw of sgr[1]!.split(';')) {
          const code = Number(raw === '' ? '0' : raw);
          if (code === 0 || code === 24) underline = false;
          else if (code === 4) underline = true;
        }
        i += sgr[0].length;
        continue;
      }
      // eslint-disable-next-line no-control-regex
      const other = /^\x1b\[[0-9;?]*[a-zA-Z]/.exec(rest);
      i += other === null ? 2 : other[0].length;
      continue;
    }
    const ch = rest[0]!;
    if (ch === '\n') {
      row += 1;
      col = 0;
      i += 1;
      continue;
    }
    if (row >= 0 && row < height && col >= 0 && col < width) grid[row]![col] = underline;
    col += 1;
    i += 1;
  }
  return grid;
}

/** Строка выдачи для юнит-тестов searchPageSize: имя, проект и необязательный фрагмент. */
function searchRow(id: string, scopeName: string, snippet: boolean): SearchRow {
  return {
    chatId: id,
    name: id,
    scopeName,
    dateText: '',
    nameMatch: null,
    snippet: snippet ? [{ text: 'фрагмент', match: false }] : null,
  };
}

/** Независимая от реализации проверка: ЛЮБЫЕ n подряд идущих строк помещаются в available. */
function anyPageFits(rows: readonly SearchRow[], available: number, size: number): boolean {
  for (let start = 0; start + size <= rows.length; start += 1) {
    let lines = 0;
    let scope: string | null = null;
    for (let at = start; at < start + size; at += 1) {
      const row = rows[at]!;
      lines += 1 + (row.snippet !== null && row.snippet.length > 0 ? 1 : 0) + (row.scopeName === scope ? 0 : 1);
      scope = row.scopeName;
    }
    if (lines > available) return false;
  }
  return true;
}

function openSearch(h: Harness): void {
  h.feed(KEY_CTRL_K);
}

test('Ctrl+K: оверлей в текущем контексте, title-fallback виден до сети', async () => {
  const { fetchImpl } = queuedFetch();
  // Пауза длиннее теста: проверяется именно fallback ДО сети, а не «загрузка».
  const h = makeHarness({ width: 120, height: 36, fetchImpl, searchDebounceMs: 10_000 });
  openSearch(h);
  h.feed('Личный');
  await tick();

  const buffer = h.buffer();
  assert.ok(buffer.find('Поиск чатов · Личное'), 'нет заголовка поиска в текущем контексте');
  // Каталог уже знает «Личный чат»: совпадение по названию видно сразу, без ответа сервера.
  assert.ok(buffer.find('Личный чат'), 'title-fallback не показан до удалённого ответа');
  assert.ok(buffer.find('↑↓ выбор · Enter открыть · Ctrl+G охват · Esc закрыть'), 'нет подсказки клавиш');
  // Сети ещё не было: футер не имеет права обещать поиск по сообщениям.
  assert.ok(buffer.find('· по названиям'), 'футер fallback не сказал «по названиям»');
  assert.equal(buffer.find('названия и сообщения'), null, 'футер fallback обещает content-поиск');
});

test('удалённый ответ: фрагмент сообщения plain-text с подсветкой, без markup', async () => {
  const { fetchImpl, pending } = queuedFetch();
  const h = makeHarness({ width: 120, height: 36, fetchImpl, searchDebounceMs: DEBOUNCE });
  openSearch(h);
  h.feed('поиск');
  await settle();
  assert.equal(pending.length, 1, 'один запрос после debounce');
  assert.equal(new URL(pending[0]!.url).searchParams.get('q'), 'поиск');

  pending[0]!.resolve(response([
    {
      id: 'r1',
      name: 'Быстрый поиск по чатам',
      projectId: 'p1',
      parts: [{ text: 'до ', match: false }, { text: 'поиск', match: true }, { text: ' после', match: false }],
    },
  ]));
  await tick();

  const buffer = h.buffer();
  assert.ok(buffer.find('Быстрый поиск по чатам'), 'нет строки выдачи');
  assert.ok(buffer.find('AI HOME · 1'), 'нет группы проекта');
  assert.ok(buffer.find('до поиск после'), 'фрагмент сообщения не нарисован plain-текстом');
  assert.equal(buffer.find('<mark>'), null, 'в кадр попал сырой markup');
  assert.ok(buffer.find('1 чат · названия и сообщения'), 'нет честного футера выдачи');
});

test('Ctrl+G: охват переключается на «все проекты» и запрос уходит с global=true', async () => {
  const { fetchImpl, pending } = queuedFetch();
  const h = makeHarness({ width: 120, height: 36, fetchImpl, searchDebounceMs: DEBOUNCE });
  openSearch(h);
  h.feed('кот');
  await settle();
  assert.equal(pending.length, 1);

  h.feed(KEY_CTRL_G);
  await settle();
  assert.equal(pending.length, 2, 'смена охвата перезапросила выдачу');
  const second = new URL(pending[1]!.url);
  assert.equal(second.searchParams.get('global'), 'true');
  assert.equal(second.searchParams.get('projectId'), null);
  assert.ok(h.buffer().find('Поиск чатов · все проекты'), 'заголовок не переключился');

  pending[1]!.resolve(response([{ id: 'g1', name: 'Дом и железо', projectId: 'p2' }]));
  await tick();
  assert.ok(h.buffer().find('Дом и железо'), 'глобальная выдача не показана');
});

test('↑/↓ и Enter: выбранный чат открывается, композер сохраняет текст, Esc закрывает слой', async () => {
  const { fetchImpl, pending } = queuedFetch();
  const h = makeHarness({ width: 120, height: 36, fetchImpl, searchDebounceMs: DEBOUNCE });
  h.feed('черновик');
  openSearch(h);
  h.feed('кот');
  await settle();
  pending[0]!.resolve(response([
    { id: 'a1', name: 'Первый кот', projectId: 'p1' },
    { id: 'a2', name: 'Второй кот', projectId: 'p1' },
  ]));
  await tick();

  h.feed(KEY_DOWN); // выбор со второго пункта — первый
  h.feed(KEY_ENTER);
  await tick();
  assert.deepEqual(h.log.commands.at(-1), { name: '/open', args: ['a2'] }, 'Enter открыл не выбранный чат');

  h.feed(KEY_CTRL_K);
  await tick();
  h.esc(); // закрыть поиск
  await tick();
  const buffer = h.buffer();
  assert.equal(buffer.find('Поиск чатов ·'), null, 'слой поиска не закрылся по Esc');
  assert.ok(buffer.find('черновик'), 'черновик композера потерян');
  // Фокус вернулся в композер: продолжение набора идёт туда, а не в закрытый поиск.
  h.feed('!');
  await tick();
  assert.ok(h.buffer().find('черновик!'), 'композер потерял фокус после закрытия поиска');
});

test('Ctrl+F остаётся локальным фильтром и не открывает поиск', async () => {
  const { fetchImpl, pending } = queuedFetch();
  const h = makeHarness({ width: 120, height: 36, fetchImpl, searchDebounceMs: DEBOUNCE });
  h.feed(KEY_CTRL_F);
  h.feed('Личный');
  await tick();

  const buffer = h.buffer();
  assert.equal(buffer.find('Поиск чатов ·'), null, 'Ctrl+F открыл поиск');
  assert.ok(buffer.find('Фильтр · Ctrl+F: Личный'), 'фильтр не принял текст');
  assert.equal(pending.length, 0, 'локальный фильтр ходил в сеть');
});

test('PgDn на краю загруженного догружает следующую страницу по cursor', async () => {
  const { fetchImpl, pending } = queuedFetch();
  const h = makeHarness({ width: 120, height: 36, fetchImpl, searchDebounceMs: DEBOUNCE });
  openSearch(h);
  h.feed('чат');
  await settle();
  const firstPage = Array.from({ length: 40 }, (_unused, index) => ({
    id: `p-${index + 1}`,
    name: `Первый список ${index + 1}`,
    projectId: 'p1',
  }));
  pending[0]!.resolve(response(firstPage, { nextCursor: 'cursor-2', complete: false }));
  await tick();

  h.feed(KEY_PGDN);
  h.feed(KEY_PGDN);
  await settle();
  assert.equal(pending.length, 2, 'PgDn на краю не догрузил страницу');
  assert.equal(new URL(pending[1]!.url).searchParams.get('cursor'), 'cursor-2');

  pending[1]!.resolve(response([{ id: 'p-41', name: 'Вторая страница', projectId: 'p1' }], { complete: true }));
  await tick();
  assert.ok(h.buffer().find('Вторая страница'), 'догруженная строка не попала в окно выдачи');

  // PgUp — страница назад: первая страница снова в окне, догрузки нет.
  h.feed(KEY_PGUP);
  await tick();
  assert.ok(h.buffer().find('Первый список 1'), 'PgUp не вернул предыдущую страницу');
  assert.equal(pending.length, 2, 'PgUp зачем-то ходил в сеть');
});

test('окно выдачи в строках: 20 фрагментов, ↓ до последнего — он виден и открывается', async () => {
  const { fetchImpl, pending } = queuedFetch();
  const h = makeHarness({ width: 120, height: 36, fetchImpl, searchDebounceMs: DEBOUNCE });
  openSearch(h);
  h.feed('поиск');
  await settle();
  const items = Array.from({ length: 20 }, (_unused, index) => ({
    id: `f-${index + 1}`,
    name: `Результат ${index + 1}`,
    projectId: 'p1',
    // Фрагмент у каждой строки: чат занимает две строки кадра, а не одну.
    parts: [{ text: 'до ', match: false }, { text: 'поиск', match: true }, { text: ' после', match: false }],
  }));
  pending[0]!.resolve(response(items));
  await tick();

  for (let step = 0; step < 19; step += 1) h.feed(KEY_DOWN);
  await tick();

  const buffer = h.buffer();
  // Выбранная строка обязана быть в кадре: страница навигатора считается по строкам.
  assert.ok(buffer.find('Результат 20'), 'выбранная строка ушла за нижний край кадра');
  h.feed(KEY_ENTER);
  await tick();
  assert.deepEqual(h.log.commands.at(-1), { name: '/open', args: ['f-20'] }, 'Enter открыл не видимый чат');
});

test('футер честен: complete=false — «результаты неполные», complete=true — полнота', async () => {
  const { fetchImpl, pending } = queuedFetch();
  const h = makeHarness({ width: 120, height: 36, fetchImpl, searchDebounceMs: DEBOUNCE });
  openSearch(h);
  h.feed('кот');
  await settle();

  // Сервер прямо сказал, что выдача усечена: футер не имеет права обещать полноту.
  pending[0]!.resolve(response([{ id: 'x1', name: 'Первый кот', projectId: 'p1' }], { complete: false }));
  await tick();
  assert.ok(h.buffer().find('1 чат · результаты неполные'), 'неполнота выдачи не показана');

  // Новый запрос (смена охвата) — полный ответ по контракту CS-4.
  h.feed(KEY_CTRL_G);
  await settle();
  pending[1]!.resolve(response([{ id: 'x1', name: 'Первый кот', projectId: 'p1' }], { complete: true }));
  await tick();
  const buffer = h.buffer();
  assert.ok(buffer.find('1 чат · названия и сообщения'), 'полнота выдачи не показана');
  assert.equal(buffer.find('результаты неполные'), null, 'complete=true назван неполным');
});

test('неполный ответ сервера — «Некорректный ответ поиска», а не «Нет связи»', async () => {
  const fetchImpl: FetchImpl = () => Promise.resolve({
    ok: true,
    status: 200,
    text: () => Promise.resolve(JSON.stringify({ items: [], indexState: 'ready' })),
    headers: new Headers(),
  } as Response);
  const h = makeHarness({ width: 120, height: 36, fetchImpl, searchDebounceMs: DEBOUNCE });
  openSearch(h);
  h.feed('Личный');
  await settle();
  await tick();

  const buffer = h.buffer();
  assert.ok(buffer.find('! Некорректный ответ поиска'), 'нет отдельного текста для неполного ответа');
  assert.equal(buffer.find('Нет связи'), null, 'ответ сервера назван «Нет связи»');
  assert.ok(buffer.find('Личный чат'), 'title-fallback потерян при неполном ответе');
});

test('отказ сервера сохраняет title-fallback без unhandled rejection', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    const fetchImpl: FetchImpl = () => Promise.resolve({
      ok: false,
      status: 503,
      text: () => Promise.resolve(JSON.stringify({ error: 'Поиск временно недоступен', code: 'search_unavailable' })),
      headers: new Headers(),
    } as Response);
    const h = makeHarness({ width: 120, height: 36, fetchImpl, searchDebounceMs: DEBOUNCE });
    openSearch(h);
    h.feed('Личный');
    await settle();
    await tick();

    const buffer = h.buffer();
    assert.ok(buffer.find('Личный чат'), 'fallback потерян при отказе сервера');
    assert.ok(buffer.find('! Поиск временно недоступен'), 'отказ не показан честно');
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('SearchEpoch_LateResponseIgnored: два ответа в обратном порядке и смена scope', async () => {
  const { fetchImpl, pending } = queuedFetch();
  const h = makeHarness({ width: 120, height: 36, fetchImpl, searchDebounceMs: DEBOUNCE });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    openSearch(h);
    h.feed('к');
    await settle();
    assert.equal(pending.length, 1, 'первый запрос (текущий контекст) не ушёл');

    // Ctrl+G до ответа первого запроса: новый epoch и abort первого сигнала.
    h.feed(KEY_CTRL_G);
    await settle();
    assert.equal(pending.length, 2, 'второй запрос (все проекты) не ушёл');
    assert.equal(pending[0]!.init.signal?.aborted, true, 'abort не дошёл до сети');

    // Свежий ответ (global) приходит первым…
    pending[1]!.resolve(response([{ id: 'g1', name: 'Глобальный чат', projectId: 'p2' }]));
    await tick();
    assert.ok(h.buffer().find('Глобальный чат'), 'свежая выдача не показана');

    // …поздний ответ старого scope (project) — игнор: выдача не перетирается.
    pending[0]!.resolve(response([{ id: 'p1', name: 'Проектный чат', projectId: 'p1' }]));
    await tick();
    const afterLate = h.buffer();
    assert.ok(afterLate.find('Глобальный чат'), 'поздний ответ стёр свежую выдачу');
    assert.equal(afterLate.find('Проектный чат'), null, 'поздний ответ старого epoch применён');

    // Поздняя ошибка прежнего запроса — тоже тихо, без замечания в футере.
    h.feed(KEY_CTRL_G); // global → current
    await settle();
    h.feed(KEY_CTRL_G); // current → global
    await settle();
    assert.equal(pending.length, 4);
    pending[3]!.resolve(response([{ id: 'g2', name: 'Глобальный чат 2', projectId: 'p2' }]));
    await tick();
    pending[2]!.reject(new Error('сеть упала'));
    await tick();
    const afterError = h.buffer();
    assert.equal(afterError.find('! сеть упала'), null, 'поздняя ошибка перетёрла свежую выдачу');
    assert.ok(afterError.find('Глобальный чат 2'), 'свежая выдача потеряна после поздней ошибки');
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('подчёркивание несёт смысл только на совпадении: хвост фрагмента и дата — без 4', async () => {
  const { fetchImpl, pending } = queuedFetch();
  const h = makeHarness({ width: 120, height: 36, fetchImpl, searchDebounceMs: DEBOUNCE, color: true });
  openSearch(h);
  h.feed('поиск');
  await settle();
  pending[0]!.resolve(response([
    {
      id: 'u1',
      name: 'Чат про погоду',
      projectId: 'p1',
      parts: [{ text: 'до ', match: false }, { text: 'поиск', match: true }, { text: ' после', match: false }],
    },
  ]));
  await tick();

  const buffer = h.buffer();
  const at = buffer.find('до поиск после');
  assert.ok(at, 'фрагмент выдачи не нарисован');
  // Подчёркнут ровно сегмент «поиск»: хвост « после» и дата выбранной строки — нет.
  const expected = Array.from({ length: 'поиск'.length }, (_unused, i) => `${at!.row}:${at!.col + 3 + i}`);
  const grid = underlineGrid(h.raw(), 120, 36);
  const actual: string[] = [];
  for (let row = 0; row < 36; row += 1) {
    for (let col = 0; col < 120; col += 1) {
      if (grid[row]![col]) actual.push(`${row}:${col}`);
    }
  }
  assert.deepEqual(actual, expected, 'подчёркивание протекло за пределы совпадения');
});

test('Ctrl+G вне открытого поиска задаёт охват следующего Ctrl+K', async () => {
  const { fetchImpl, pending } = queuedFetch();
  const h = makeHarness({ width: 120, height: 36, fetchImpl, searchDebounceMs: DEBOUNCE });
  assert.ok(h.buffer().find('Ctrl+G → все'), 'нет подсказки охвата до поиска');

  h.feed(KEY_CTRL_G);
  await tick();
  assert.ok(h.buffer().find('Все проекты · Ctrl+G → проект'), 'Ctrl+G вне поиска не сменил надпись');

  openSearch(h);
  h.feed('кот');
  await settle();
  assert.equal(pending.length, 1, 'запрос не ушёл');
  const url = new URL(pending[0]!.url);
  assert.equal(url.searchParams.get('global'), 'true', 'Ctrl+K сбросил охват в «текущий»');
  assert.equal(url.searchParams.get('projectId'), null);
  assert.ok(h.buffer().find('Поиск чатов · все проекты'), 'заголовок поиска не в глобальном охвате');
});

test('усечение страницей: complete=false с непустым nextCursor не обещает полноту', async () => {
  const { fetchImpl, pending } = queuedFetch();
  const h = makeHarness({ width: 120, height: 36, fetchImpl, searchDebounceMs: DEBOUNCE });
  openSearch(h);
  h.feed('кот');
  await settle();

  pending[0]!.resolve(response([{ id: 't1', name: 'Первый кот', projectId: 'p1' }], {
    complete: false,
    nextCursor: 'cursor-2',
  }));
  await tick();

  const buffer = h.buffer();
  assert.ok(buffer.find('1 чат · результаты неполные'), 'усечение по курсору не показано');
  assert.equal(buffer.find('названия и сообщения'), null, 'неполная выдача обещает content-поиск');
});

test('searchPageSize: ни одна полная страница не превышает available строк кадра', () => {
  const rows: SearchRow[] = [
    searchRow('a', 'AI Home', true),
    searchRow('b', 'AI Home', false),
    searchRow('c', 'AI Home', true),
    searchRow('d', 'Мастерская', true),
    searchRow('e', 'Мастерская', false),
    searchRow('f', 'Личное', true),
    searchRow('g', 'Личное', true),
  ];
  for (const available of [1, 2, 3, 4, 5, 6, 7, 8, 12, 40]) {
    const size = searchPageSize(rows, available);
    assert.ok(size >= 1, `available=${available}: размер страницы меньше 1`);
    assert.ok(size <= rows.length, `available=${available}: страница больше выдачи`);
    // 1 — минимум функции: если даже одиночная строка не влезает (фрагмент + заголовок
    // группы дороже available), возвращается 1 — это предел метода, не нарушение.
    const fits = anyPageFits(rows, available, size) || (size === 1 && !anyPageFits(rows, available, 1));
    assert.ok(fits, `available=${available}: страница ${size} не помещается`);
  }
  // Смешанные цены в одной странице: имя+фрагмент (3 строки) + имя (1) влезают в 4.
  const mixed = [searchRow('a', 'AI Home', true), searchRow('b', 'AI Home', false)];
  assert.equal(searchPageSize(mixed, 3), 1);
  assert.equal(searchPageSize(mixed, 4), 2);
  // available ≤ 0 — минимум одна строка.
  assert.equal(searchPageSize(rows, 0), 1);
  assert.equal(searchPageSize(rows, -5), 1);
});
