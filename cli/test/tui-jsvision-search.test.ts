// Поиск по чатам на экране B (CS-6 → JSVision): мгновенный title-fallback, удалённый запрос
// с debounce, Ctrl+K/Ctrl+G/Ctrl+F, PgUp/PgDn и nextCursor, ↑/↓/Enter/Esc без потери
// черновика, клик и колесо (один выбор, догрузка по краю), честный футер
// (complete/contentSearched), underline ровно на совпадении, потолок меты строки и
// epoch+abort против поздних ответов. Сервер заменён очередью ответов: тест сам решает,
// когда и в каком порядке они придут.

import test from 'node:test';
import assert from 'node:assert/strict';

import { Attr } from '@jsvision/ui';

import type { FetchImpl } from '../src/api/client.ts';
import type { ChatSearchResponseDto } from '../src/api/types.ts';
import { relTimeText } from '../src/tui/jsvision/catalog-adapter.ts';
import { SearchSession } from '../src/tui/jsvision/search.ts';
import { JV_NOW, makeJvHarness, makeJvStore, type JvHarness } from './helpers/jsvision-harness.ts';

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

function respond(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: () => Promise.resolve(JSON.stringify(body)),
    headers: new Headers(),
  } as Response;
}

/**
 * Очередь ответов поиска. Прочие ручки (GET чата после Enter) отвечают сразу: иначе
 * открытие выбранной строки ждало бы ответа, которого тест не собирается давать.
 * Abort сигналом подстава намеренно НЕ отклоняет: реальная сеть может доставить уже
 * начатый ответ, и именно этот случай проверяет epoch-защита.
 */
function queuedFetch(): { fetchImpl: FetchImpl; pending: Pending[] } {
  const pending: Pending[] = [];
  const fetchImpl: FetchImpl = (url: RequestInfo | URL, init?: RequestInit) => {
    const target = String(url);
    if (target.includes('/api/chats/search')) {
      return new Promise<Response>((resolve, reject) => {
        pending.push({ url: target, init: init ?? {}, resolve: (body) => resolve(respond(body)), reject });
      });
    }
    const chatMatch = /\/api\/chats\/([^/?]+)$/.exec(target);
    const id = chatMatch?.[1] ?? 'chat';
    return Promise.resolve(respond({ id, name: `Чат ${id}`, projectId: null, status: 'active', updatedAt: '2026-11-29T10:00:00Z' }));
  };
  return { fetchImpl, pending };
}

function response(
  items: Array<{
    id: string;
    name: string;
    projectId?: string | null;
    /** Имя проекта из ответа: у одноимённых проектов оно одинаковое. */
    projectName?: string | null;
    updatedAt?: string | null;
    parts?: Array<{ text: string; match: boolean }>;
  }>,
  patch: Partial<ChatSearchResponseDto> = {},
): ChatSearchResponseDto {
  return {
    items: items.map((item) => ({
      chat: {
        id: item.id,
        name: item.name,
        projectId: item.projectId ?? null,
        status: 'active',
        updatedAt: item.updatedAt ?? '2026-11-29T10:00:00Z',
      },
      projectName: item.projectName !== undefined
        ? item.projectName
        : item.projectId === undefined || item.projectId === null ? null : 'AI Home',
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
 * Фон ячейки текста в строке кадра: выбор (listSelected) красит строку целиком —
 * «сколько строк подсвечено» меряется им, а не глазами в кадр. Ячейка берётся ровно
 * на начале текста: первая видимая ячейка строки — рамка окна, а не выдача.
 */
function rowBackgrounds(h: JvHarness, needles: string[]): string[] {
  const buffer = h.app.loop.renderRoot.buffer();
  const frame = h.frame();
  return needles.map((needle) => {
    const lineIndex = frame.findIndex((text) => text.includes(needle));
    assert.ok(lineIndex >= 0, `строка выдачи «${needle}» не найдена в кадре`);
    const target = frame[lineIndex]!.indexOf(needle);
    let visible = -1;
    for (const cell of buffer.rows()[lineIndex]!) {
      if (cell.width === 0) continue;
      visible += 1;
      if (visible === target) return String(cell.bg);
    }
    throw new Error(`колонка ${target} не найдена в строке`);
  });
}

/** Подчёркнутые колонки строки кадра, где встречается needle (проверка атрибута в буфере). */
function underlineColumns(h: JvHarness, needle: string): { rowText: string; underlined: number[] } {
  const lines = h.frameText().split('\n');
  const row = lines.findIndex((line) => line.includes(needle));
  assert.ok(row >= 0, `строка с «${needle}» не найдена в кадре`);
  const cells = h.app.loop.renderRoot.buffer().rows()[row]!;
  const underlined: number[] = [];
  cells.forEach((cell, index) => {
    if (((cell.attrs ?? 0) & Attr.underline) !== 0) underlined.push(index);
  });
  return { rowText: lines[row]!, underlined };
}

function openSearch(h: JvHarness): void {
  h.key('k', { ctrl: true });
}

test('Ctrl+K: поиск в текущем контексте, title-fallback виден до сети', async () => {
  const { fetchImpl, pending } = queuedFetch();
  // Пауза длиннее теста: проверяется именно fallback ДО сети.
  const h = makeJvHarness({ width: 120, height: 36, fetchImpl, searchDebounceMs: 10_000 });
  try {
    openSearch(h);
    await tick();
    assert.ok(h.frameText().includes('Поиск чатов · Личное'), 'нет заголовка поиска в текущем контексте');

    // Каталог уже знает «Личный чат»: совпадение видно сразу, без ответа сервера.
    h.typeText('Личный');
    await tick();
    const frame = h.frameText();
    assert.ok(frame.includes('Личный чат'), 'title-fallback не показан до удалённого ответа');
    assert.ok(frame.includes('↑↓ выбор'), 'нет подсказки клавиш');
    // Сети ещё не было: футер не имеет права обещать поиск по сообщениям.
    assert.ok(frame.includes('· по названиям'), 'футер fallback не сказал «по названиям»');
    assert.ok(!frame.includes('названия и сообщения'), 'футер fallback обещает content-поиск');
    assert.equal(pending.length, 0, 'fallback сходил в сеть');
  } finally {
    h.app.stop();
  }
});

test('удалённый ответ: фрагмент plain-text с подсветкой, без markup, честный футер', async () => {
  const { fetchImpl, pending } = queuedFetch();
  const h = makeJvHarness({ width: 120, height: 36, fetchImpl, searchDebounceMs: DEBOUNCE });
  try {
    openSearch(h);
    await tick();
    h.typeText('поиск');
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
    await settle();

    const frame = h.frameText();
    assert.ok(frame.includes('Быстрый поиск по чатам'), 'нет строки выдачи');
    assert.ok(frame.includes('до поиск после'), 'фрагмент сообщения не нарисован plain-текстом');
    assert.ok(!frame.includes('<mark>'), 'в кадр попал сырой markup');
    assert.ok(frame.includes('1 чат · названия и сообщения'), 'нет честного футера выдачи');
  } finally {
    h.app.stop();
  }
});

test('Ctrl+G: охват переключается на «все проекты» и запрос уходит с global=true', async () => {
  const { fetchImpl, pending } = queuedFetch();
  const h = makeJvHarness({ width: 120, height: 36, fetchImpl, searchDebounceMs: DEBOUNCE });
  try {
    openSearch(h);
    await tick();
    h.typeText('кот');
    await settle();
    assert.equal(pending.length, 1);

    h.key('g', { ctrl: true });
    await settle();
    assert.equal(pending.length, 2, 'смена охвата перезапросила выдачу');
    const second = new URL(pending[1]!.url);
    assert.equal(second.searchParams.get('global'), 'true');
    assert.equal(second.searchParams.get('projectId'), null);
    assert.ok(h.frameText().includes('Поиск чатов · все проекты'), 'заголовок не переключился');

    pending[1]!.resolve(response([{ id: 'g1', name: 'Дом и железо', projectId: 'p2' }]));
    await settle();
    assert.ok(h.frameText().includes('Дом и железо'), 'глобальная выдача не показана');
  } finally {
    h.app.stop();
  }
});

test('проект виден в глобальной выдаче: одноимённые проекты различимы, Enter открывает чат своей строки', async () => {
  const { fetchImpl, pending } = queuedFetch();
  const h = makeJvHarness({ width: 120, height: 36, fetchImpl, searchDebounceMs: DEBOUNCE });
  // Сценарий поломки: глобальный поиск «лиза» по стору с двумя проектами «Лиза» —
  // строки с фрагментом обязаны нести проект и дату, иначе их не отличить.
  const firstDate = relTimeText('2026-11-29T10:00:00Z', JV_NOW);
  const secondDate = relTimeText('2026-11-20T10:00:00Z', JV_NOW);
  const items = [
    {
      id: 'liza-a',
      name: 'Лиза',
      projectId: 'p1',
      projectName: 'Лиза',
      updatedAt: '2026-11-29T10:00:00Z',
      parts: [{ text: 'письмо ', match: false }, { text: 'лиза', match: true }],
    },
    {
      id: 'liza-b',
      name: 'Лиза',
      projectId: 'p2',
      projectName: 'Лиза',
      updatedAt: '2026-11-20T10:00:00Z',
      parts: [{ text: 'письмо ', match: false }, { text: 'лиза', match: true }],
    },
  ];
  try {
    h.key('g', { ctrl: true }); // следующий Ctrl+K сразу ищет по всем проектам
    await tick();
    openSearch(h);
    await tick();
    h.typeText('лиза');
    await settle();
    assert.equal(pending.length, 1, 'запрос не ушёл');
    assert.equal(new URL(pending[0]!.url).searchParams.get('global'), 'true', 'поиск не глобальный');
    pending[0]!.resolve(response(items));
    await settle();

    // У каждой строки (первая линия чата) — свой проект и своя дата.
    const lines = h.frameText().split('\n');
    const nameLines = lines.filter((line) => line.includes('Лиза · '));
    assert.equal(nameLines.length, 2, 'мета проекта и даты не на каждой строке выдачи');
    assert.ok(nameLines[0]!.includes(`Лиза · ${firstDate}`), 'у первой строки нет проекта и даты');
    assert.ok(nameLines[1]!.includes(`Лиза · ${secondDate}`), 'у второй строки нет проекта и даты');
    assert.notEqual(nameLines[0], nameLines[1], 'строки одноимённых проектов неразличимы');
    assert.ok(lines.some((line) => line.includes('письмо лиза')), 'фрагмент сообщения не показан');

    // Enter открывает чат первой строки…
    h.key('enter');
    await settle();
    assert.deepEqual(h.log.opened, ['liza-a'], 'Enter открыл чат не той строки');

    // …а ↓ и Enter — чат второй.
    openSearch(h);
    await tick();
    h.typeText('лиза');
    await settle();
    assert.equal(pending.length, 2, 'повторный запрос не ушёл');
    pending[1]!.resolve(response(items));
    await settle();
    h.key('down');
    h.key('enter');
    await settle();
    assert.deepEqual(h.log.opened, ['liza-a', 'liza-b'], 'Enter открыл чат не той строки');
  } finally {
    h.app.stop();
  }
});


test('↑/↓ и Enter открывают выбранный чат; Esc закрывает поиск, черновик и фокус целы', async () => {
  const { fetchImpl, pending } = queuedFetch();
  const h = makeJvHarness({ width: 120, height: 36, fetchImpl, searchDebounceMs: DEBOUNCE });
  try {
    h.typeText('черновик');
    await tick();
    openSearch(h);
    await tick();
    h.typeText('кот');
    await settle();
    pending[0]!.resolve(response([
      { id: 'a1', name: 'Первый кот', projectId: 'p1' },
      { id: 'a2', name: 'Второй кот', projectId: 'p1' },
    ]));
    await settle();

    h.key('down'); // выбор со второй строки
    h.key('enter');
    await settle();
    assert.deepEqual(h.log.opened, ['a2'], 'Enter открыл не выбранный чат');

    openSearch(h);
    await tick();
    h.key('escape');
    await tick();
    const frame = h.frameText();
    assert.ok(!frame.includes('Поиск чатов ·'), 'слой поиска не закрылся по Esc');
    assert.ok(frame.includes('черновик'), 'черновик композера потерян');
    // Фокус вернулся в композер: продолжение набора идёт туда, а не в закрытый поиск.
    h.typeText('!');
    await tick();
    assert.ok(h.frameText().includes('черновик!'), 'композер потерял фокус после закрытия поиска');
  } finally {
    h.app.stop();
  }
});

test('Ctrl+F остаётся локальным фильтром и не открывает поиск', async () => {
  const { fetchImpl, pending } = queuedFetch();
  const h = makeJvHarness({ width: 120, height: 36, fetchImpl, searchDebounceMs: DEBOUNCE });
  try {
    h.key('f', { ctrl: true });
    await tick();
    h.typeText('Другой');
    await tick();
    const frame = h.frameText();
    assert.ok(!frame.includes('Поиск чатов ·'), 'Ctrl+F открыл поиск');
    assert.ok(frame.includes('Другой'), 'фильтр не принял текст');
    assert.ok(!frame.includes('Личный чат'), 'фильтр не сузил список чатов');
    assert.equal(pending.length, 0, 'локальный фильтр ходил в сеть');
  } finally {
    h.app.stop();
  }
});

test('PgDn на краю загруженного догружает страницу по cursor, PgUp — обратно без сети', async () => {
  const { fetchImpl, pending } = queuedFetch();
  const h = makeJvHarness({ width: 120, height: 36, fetchImpl, searchDebounceMs: DEBOUNCE });
  try {
    openSearch(h);
    await tick();
    h.typeText('чат');
    await settle();
    const firstPage = Array.from({ length: 40 }, (_unused, index) => ({
      id: `p-${index + 1}`,
      name: `Первый список ${index + 1}`,
      projectId: 'p1',
    }));
    pending[0]!.resolve(response(firstPage, { nextCursor: 'cursor-2', complete: false }));
    await settle();

    // Страница списка — высота окна выдачи; до последней загруженной строки несколько PgDn.
    for (let step = 0; step < 10 && pending.length < 2; step += 1) {
      h.key('pagedown');
      await settle();
    }
    assert.equal(pending.length, 2, 'PgDn на краю не догрузил страницу');
    assert.equal(new URL(pending[1]!.url).searchParams.get('cursor'), 'cursor-2');

    pending[1]!.resolve(response([{ id: 'p-41', name: 'Вторая страница', projectId: 'p1' }], { complete: true }));
    await settle();
    assert.ok(h.frameText().includes('Вторая страница'), 'догруженная строка не попала в окно выдачи');

    // PgUp — страница назад: первая страница снова в окне, догрузки нет.
    for (let step = 0; step < 10; step += 1) h.key('pageup');
    await settle();
    assert.ok(h.frameText().includes('Первый список 1'), 'PgUp не вернул предыдущую страницу');
    assert.equal(pending.length, 2, 'PgUp зачем-то ходил в сеть');
  } finally {
    h.app.stop();
  }
});

test('футер честен: complete=false — «результаты неполные», complete=true — полнота', async () => {
  const { fetchImpl, pending } = queuedFetch();
  const h = makeJvHarness({ width: 120, height: 36, fetchImpl, searchDebounceMs: DEBOUNCE });
  try {
    openSearch(h);
    await tick();
    h.typeText('кот');
    await settle();

    pending[0]!.resolve(response([{ id: 'x1', name: 'Первый кот', projectId: 'p1' }], { complete: false }));
    await settle();
    assert.ok(h.frameText().includes('1 чат · результаты неполные'), 'неполнота выдачи не показана');

    h.key('g', { ctrl: true });
    await settle();
    pending[1]!.resolve(response([{ id: 'x1', name: 'Первый кот', projectId: 'p1' }], { complete: true }));
    await settle();
    const frame = h.frameText();
    assert.ok(frame.includes('1 чат · названия и сообщения'), 'полнота выдачи не показана');
    assert.ok(!frame.includes('результаты неполные'), 'complete=true назван неполным');
  } finally {
    h.app.stop();
  }
});

test('неполный ответ сервера — «Некорректный ответ поиска», а не «Нет связи»', async () => {
  const fetchImpl: FetchImpl = (url: RequestInfo | URL) => {
    if (String(url).includes('/api/chats/search')) {
      return Promise.resolve(respond({ items: [], indexState: 'ready' }));
    }
    return Promise.resolve(respond({ id: 'c1', name: 'Личный чат', projectId: null, status: 'active' }));
  };
  const h = makeJvHarness({ width: 120, height: 36, fetchImpl, searchDebounceMs: DEBOUNCE });
  try {
    openSearch(h);
    await tick();
    h.typeText('Личный');
    await settle();
    await tick();
    const frame = h.frameText();
    assert.ok(frame.includes('Некорректный ответ поиска'), 'нет отдельного текста для неполного ответа');
    assert.ok(!frame.includes('Нет связи'), 'ответ сервера назван «Нет связи»');
    assert.ok(frame.includes('Личный чат'), 'title-fallback потерян при неполном ответе');
  } finally {
    h.app.stop();
  }
});

test('отказ сервера сохраняет title-fallback без unhandled rejection', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    const fetchImpl: FetchImpl = (url: RequestInfo | URL) => {
      if (String(url).includes('/api/chats/search')) {
        return Promise.resolve(respond({ error: 'Поиск временно недоступен', code: 'search_unavailable' }, 503));
      }
      return Promise.resolve(respond({ id: 'c1', name: 'Личный чат', projectId: null, status: 'active' }));
    };
    const h = makeJvHarness({ width: 120, height: 36, fetchImpl, searchDebounceMs: DEBOUNCE });
    try {
      openSearch(h);
      await tick();
      h.typeText('Личный');
      await settle();
      await tick();
      const frame = h.frameText();
      assert.ok(frame.includes('Личный чат'), 'fallback потерян при отказе сервера');
      assert.ok(frame.includes('Поиск временно недоступен'), 'отказ не показан честно');
      assert.deepEqual(unhandled, []);
    } finally {
      h.app.stop();
    }
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('SearchEpoch_LateResponseIgnored: ответы в обратном порядке и смена охвата', async () => {
  const { fetchImpl, pending } = queuedFetch();
  const h = makeJvHarness({ width: 120, height: 36, fetchImpl, searchDebounceMs: DEBOUNCE });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    openSearch(h);
    await tick();
    h.typeText('к');
    await settle();
    assert.equal(pending.length, 1, 'первый запрос (текущий контекст) не ушёл');

    // Ctrl+G до ответа первого запроса: новый epoch и abort первого сигнала.
    h.key('g', { ctrl: true });
    await settle();
    assert.equal(pending.length, 2, 'второй запрос (все проекты) не ушёл');
    assert.equal(pending[0]!.init.signal?.aborted, true, 'abort не дошёл до сети');

    // Свежий ответ (global) приходит первым…
    pending[1]!.resolve(response([{ id: 'g1', name: 'Глобальный чат', projectId: 'p2' }]));
    await settle();
    assert.ok(h.frameText().includes('Глобальный чат'), 'свежая выдача не показана');

    // …поздний ответ старого scope (project) — игнор: выдача не перетирается.
    pending[0]!.resolve(response([{ id: 'p9', name: 'Проектный чат', projectId: 'p1' }]));
    await settle();
    const afterLate = h.frameText();
    assert.ok(afterLate.includes('Глобальный чат'), 'поздний ответ стёр свежую выдачу');
    assert.ok(!afterLate.includes('Проектный чат'), 'поздний ответ старого epoch применён');

    // Поздняя ошибка прежнего запроса — тоже тихо, без замечания в футере.
    h.key('g', { ctrl: true });
    await settle();
    h.key('g', { ctrl: true });
    await settle();
    assert.equal(pending.length, 4);
    pending[3]!.resolve(response([{ id: 'g2', name: 'Глобальный чат 2', projectId: 'p2' }]));
    await settle();
    pending[2]!.reject(new Error('сеть упала'));
    await settle();
    const afterError = h.frameText();
    assert.ok(!afterError.includes('сеть упала'), 'поздняя ошибка перетёрла свежую выдачу');
    assert.ok(afterError.includes('Глобальный чат 2'), 'свежая выдача потеряна после поздней ошибки');
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    h.app.stop();
  }
});

test('подчёркивание несёт смысл только на совпадении: хвост фрагмента — без 4', async () => {
  const { fetchImpl, pending } = queuedFetch();
  const h = makeJvHarness({ width: 120, height: 36, fetchImpl, searchDebounceMs: DEBOUNCE });
  try {
    openSearch(h);
    await tick();
    h.typeText('поиск');
    await settle();
    pending[0]!.resolve(response([
      {
        id: 'u1',
        name: 'Чат про погоду',
        projectId: 'p1',
        parts: [{ text: 'до ', match: false }, { text: 'поиск', match: true }, { text: ' после', match: false }],
      },
    ]));
    await settle();

    const { rowText, underlined } = underlineColumns(h, 'до поиск после');
    const start = rowText.indexOf('поиск');
    assert.ok(start >= 0, 'совпадение не найдено в строке');
    const expected = Array.from({ length: 'поиск'.length }, (_unused, index) => start + index);
    assert.deepEqual(underlined, expected, 'подчёркивание протекло за пределы совпадения');
  } finally {
    h.app.stop();
  }
});

test('Ctrl+G вне открытого поиска задаёт охват следующего Ctrl+K', async () => {
  const { fetchImpl, pending } = queuedFetch();
  const h = makeJvHarness({ width: 120, height: 36, fetchImpl, searchDebounceMs: DEBOUNCE });
  try {
    h.key('g', { ctrl: true });
    await tick();
    openSearch(h);
    await tick();
    h.typeText('кот');
    await settle();
    assert.equal(pending.length, 1, 'запрос не ушёл');
    const url = new URL(pending[0]!.url);
    assert.equal(url.searchParams.get('global'), 'true', 'Ctrl+K сбросил охват в «текущий»');
    assert.equal(url.searchParams.get('projectId'), null);
    assert.ok(h.frameText().includes('Поиск чатов · все проекты'), 'заголовок поиска не в глобальном охвате');
  } finally {
    h.app.stop();
  }
});

test('усечение страницей: complete=false с непустым nextCursor не обещает полноту', async () => {
  const { fetchImpl, pending } = queuedFetch();
  const h = makeJvHarness({ width: 120, height: 36, fetchImpl, searchDebounceMs: DEBOUNCE });
  try {
    openSearch(h);
    await tick();
    h.typeText('кот');
    await settle();
    pending[0]!.resolve(response([{ id: 't1', name: 'Первый кот', projectId: 'p1' }], {
      complete: false,
      nextCursor: 'cursor-2',
    }));
    await settle();
    const frame = h.frameText();
    assert.ok(frame.includes('1 чат · результаты неполные'), 'усечение по курсору не показано');
    assert.ok(!frame.includes('названия и сообщения'), 'неполная выдача обещает content-поиск');
  } finally {
    h.app.stop();
  }
});

test('клик + стрелка: выбор один — Enter открывает цель стрелки, кликнутая строка не подсвечена', async () => {
  const { fetchImpl, pending } = queuedFetch();
  const h = makeJvHarness({ width: 120, height: 36, fetchImpl, searchDebounceMs: DEBOUNCE });
  try {
    openSearch(h);
    await tick();
    h.typeText('кот');
    await settle();
    pending[0]!.resolve(response([
      { id: 'k1', name: 'Первый кот', projectId: 'p1' },
      { id: 'k2', name: 'Второй кот', projectId: 'p1' },
    ]));
    await settle();
    const first = h.locate('Первый кот');
    assert.ok(first !== null, 'первая строка не найдена в кадре');
    h.click(first.x, first.y);
    await tick();
    h.key('down');
    await tick();
    // До правки клик ставил вторую метку (selected), и после стрелки подсвечивались обе строки.
    const backgrounds = rowBackgrounds(h, ['Первый кот', 'Второй кот']);
    assert.notEqual(backgrounds[0], backgrounds[1], 'кликнутая строка подсвечена вместе с focused');
    h.key('enter');
    await settle();
    assert.deepEqual(h.log.opened, ['k2'], 'Enter открыл не цель стрелки');
  } finally {
    h.app.stop();
  }
});

test('клик по двухлинейной строке: фрагмент и имя — один чат', async () => {
  const { fetchImpl, pending } = queuedFetch();
  const h = makeJvHarness({ width: 120, height: 36, fetchImpl, searchDebounceMs: DEBOUNCE });
  try {
    openSearch(h);
    await tick();
    h.typeText('фраза');
    await settle();
    pending[0]!.resolve(response([
      { id: 'm1', name: 'Первый с фрагментом', projectId: 'p1', parts: [{ text: 'до ', match: false }, { text: 'фраза', match: true }] },
      { id: 'm2', name: 'Второй без фрагмента', projectId: 'p1' },
    ]));
    await settle();
    const snippetLine = h.locate('до фраза');
    assert.ok(snippetLine !== null, 'линия фрагмента не найдена в кадре');
    h.click(snippetLine.x, snippetLine.y);
    await tick();
    h.key('enter');
    await settle();
    assert.deepEqual(h.log.opened, ['m1'], 'клик по фрагменту не выбрал его чат');
  } finally {
    h.app.stop();
  }
});

test('PgDn по двухлинейным строкам: страница считается чатами, на краю — догрузка по cursor', async () => {
  const { fetchImpl, pending } = queuedFetch();
  const h = makeJvHarness({ width: 120, height: 36, fetchImpl, searchDebounceMs: DEBOUNCE });
  try {
    openSearch(h);
    await tick();
    h.typeText('фраза');
    await settle();
    const firstPage = Array.from({ length: 8 }, (_unused, index) => ({
      id: `f-${index + 1}`,
      name: `Двухлинейный ${index + 1}`,
      projectId: 'p1',
      parts: [{ text: `до ${index + 1} `, match: false }, { text: 'фраза', match: true }],
    }));
    pending[0]!.resolve(response(firstPage, { nextCursor: 'cursor-2', complete: false }));
    await settle();
    // Восемь строк — шестнадцать линий окна: до последней загруженной строки несколько PgDn.
    for (let step = 0; step < 10 && pending.length < 2; step += 1) {
      h.key('pagedown');
      await settle();
    }
    assert.equal(pending.length, 2, 'PgDn на краю двухлинейных строк не догрузил страницу');
    assert.equal(new URL(pending[1]!.url).searchParams.get('cursor'), 'cursor-2');
    pending[1]!.resolve(response([{ id: 'f-9', name: 'Догрузка', projectId: 'p1' }], { complete: true }));
    await settle();
    assert.ok(h.frameText().includes('Догрузка'), 'догруженная строка не в окне выдачи');
  } finally {
    h.app.stop();
  }
});

test('колесо на краю выдачи догружает страницу, как PgDn; в середине — только двигает выбор', async () => {
  const { fetchImpl, pending } = queuedFetch();
  const h = makeJvHarness({ width: 120, height: 36, fetchImpl, searchDebounceMs: DEBOUNCE });
  try {
    openSearch(h);
    await tick();
    h.typeText('кот');
    await settle();
    const firstPage = Array.from({ length: 40 }, (_unused, index) => ({
      id: `w-${index + 1}`,
      name: `Первый список ${index + 1}`,
      projectId: 'p1',
    }));
    pending[0]!.resolve(response(firstPage, { nextCursor: 'cursor-2', complete: false }));
    await settle();
    // Цель колеса — любая точка внутри окна выдачи: hit-test ведёт событие в список,
    // какая именно строка под курсором, колесу безразлично (как в живом терминале).
    const target = h.locate('Первый список 1');
    assert.ok(target !== null, 'первая строка не найдена в кадре');
    // Колесо до последней строки: выбор идёт по строкам, как стрелкой.
    for (let step = 0; step < 39; step += 1) {
      h.wheel(target.x, target.y, 'down');
      await tick();
    }
    // На последней загруженной строке колесо вниз — тот же путь, что PgDn: догрузка по cursor.
    h.wheel(target.x, target.y, 'down');
    await settle();
    assert.equal(pending.length, 2, 'колесо на краю не догрузило страницу');
    assert.equal(new URL(pending[1]!.url).searchParams.get('cursor'), 'cursor-2');
    pending[1]!.resolve(response([{ id: 'w-41', name: 'Вторая страница', projectId: 'p1' }], { complete: true }));
    await settle();
    assert.ok(h.frameText().includes('Вторая страница'), 'догруженная строка не в окне выдачи');
  } finally {
    h.app.stop();
  }
});

test('мета под потолком: длинное имя проекта не режет имя чата, дата остаётся', async () => {
  const { fetchImpl, pending } = queuedFetch();
  const h = makeJvHarness({ width: 120, height: 36, fetchImpl, searchDebounceMs: DEBOUNCE });
  const longProject = 'Проект с очень длинным именем для проверки меты';
  try {
    h.key('g', { ctrl: true }); // глобальный охват: мета строки несёт имя проекта из ответа
    await tick();
    openSearch(h);
    await tick();
    h.typeText('короткий');
    await settle();
    pending[0]!.resolve(response([
      { id: 'mt1', name: 'Короткий чат', projectId: 'p1', projectName: longProject },
    ]));
    await settle();
    const line = h.frame().find((text) => text.includes('Короткий чат'));
    assert.ok(line !== undefined, 'имя чата обрезано длинной метой');
    assert.ok(line.includes('· вчера'), 'дата не осталась в обрезанной мете');
    assert.ok(line.includes('…'), 'обрезка проекта не помечена многоточием');
    assert.ok(!line.includes(longProject), 'мета не ограничена: проект занял всю строку');
  } finally {
    h.app.stop();
  }
});

test('подсветка по сырому имени: «Без названия» — подстановка кадра, запрос её не подчёркивает', async () => {
  const { fetchImpl, pending } = queuedFetch();
  const h = makeJvHarness({ width: 120, height: 36, fetchImpl, searchDebounceMs: DEBOUNCE });
  try {
    openSearch(h);
    await tick();
    h.typeText('без');
    await settle();
    pending[0]!.resolve(response([{ id: 'n1', name: '', projectId: 'p1' }]));
    await settle();
    const frame = h.frame();
    const lineIndex = frame.findIndex((text) => text.includes('Без названия'));
    assert.ok(lineIndex >= 0, 'строка чата без имени не показана');
    const underlined = h.app.loop.renderRoot.buffer().rows()[lineIndex]!
      .filter((cell) => ((cell.attrs ?? 0) & Attr.underline) !== 0);
    assert.equal(underlined.length, 0, 'подстановка «Без названия» подчёркнута запросом');
  } finally {
    h.app.stop();
  }
});

test('SearchSession: явная ветка отмены — AbortError из транспорта не отказ и не «Ищу…»', async () => {
  // Транспорт сам снял свой запрос: сигнала внешняя отмена не касалась. Через app этот
  // путь закрыт ApiClient (он оборачивает не-отменённый отказ в ConnectionError), поэтому
  // явная ветка меряется unit-ом прямо на SearchSession.
  const session = new SearchSession({
    catalog: makeJvStore(),
    context: () => ({ projectId: null, projectName: '' }),
    transport: async () => { throw new DOMException('The operation was aborted.', 'AbortError'); },
    debounceMs: DEBOUNCE,
    now: () => JV_NOW,
  });
  try {
    session.setQuery('кот');
    await settle();
    const footer = session.footer.peek();
    assert.ok(!footer.startsWith('!'), `отмена показана как отказ: ${footer}`);
    assert.ok(!footer.includes('Ищу'), 'отменённый запрос оставил «Ищу…»');
    assert.ok(footer.includes('По «кот» ничего не найдено'), 'футер после отмены не честен');
    assert.deepEqual(session.rows.peek(), [], 'отменённый запрос оставил выдачу');
  } finally {
    session.dispose();
  }
});

test('реальная отмена прежнего запроса правку не рвёт: ни отказа, ни «Ищу…» от позднего AbortError', async () => {
  const { fetchImpl, pending } = queuedFetch();
  const h = makeJvHarness({ width: 120, height: 36, fetchImpl, searchDebounceMs: DEBOUNCE });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    openSearch(h);
    await tick();
    h.typeText('кот');
    await settle();
    assert.equal(pending.length, 1, 'первый запрос не ушёл');
    // Правка запроса: прежний снят на своём сигнале, его AbortError приходит поздно.
    h.typeText('а');
    await settle();
    assert.equal(pending.length, 2, 'правка не перезапросила выдачу');
    assert.equal(pending[0]!.init.signal?.aborted, true, 'abort не дошёл до сети');
    pending[0]!.reject(new DOMException('The operation was aborted.', 'AbortError'));
    await settle();
    const frame = h.frameText();
    assert.ok(!frame.includes('!'), `отмена показана как отказ: ${frame.split('\n').find((line) => line.includes('!')) ?? ''}`);
    assert.ok(frame.includes('кота'), 'правка запроса не в поле ввода');
    assert.deepEqual(unhandled, [], 'AbortError стал unhandled rejection');
  } finally {
    process.off('unhandledRejection', onUnhandled);
    h.app.stop();
  }
});

test('подчёркивание на неселектированной строке: ровно на совпадении, без сдвига', async () => {
  const { fetchImpl, pending } = queuedFetch();
  const h = makeJvHarness({ width: 120, height: 36, fetchImpl, searchDebounceMs: DEBOUNCE });
  try {
    openSearch(h);
    await tick();
    h.typeText('погода');
    await settle();
    pending[0]!.resolve(response([
      { id: 's1', name: 'Первый чат', projectId: 'p1', parts: [{ text: 'о погоде', match: true }, { text: ' дальше', match: false }] },
      { id: 's2', name: 'Второй чат', projectId: 'p1', parts: [{ text: 'о погоде', match: true }, { text: ' дальше', match: false }] },
    ]));
    await settle();
    // Первая строка — focused; проверяем вторую: она не выбрана и рисуется без сдвига на метку.
    const hits = h.frame().map((text, index) => ({ text, index })).filter((line) => line.text.includes('о погоде дальше'));
    assert.equal(hits.length, 2, 'фрагмент не на обеих строках выдачи');
    const second = hits[1]!;
    const underlined: number[] = [];
    h.app.loop.renderRoot.buffer().rows()[second.index]!.forEach((cell, col) => {
      if (((cell.attrs ?? 0) & Attr.underline) !== 0) underlined.push(col);
    });
    const at = second.text.indexOf('о погоде');
    assert.ok(at >= 0, 'фрагмент второй строки не найден');
    const expected = Array.from({ length: 'о погоде'.length }, (_unused, index) => at + index);
    assert.deepEqual(underlined, expected, 'подчёркивание неселектированной строки сдвинуто');
  } finally {
    h.app.stop();
  }
});
