// Поиск по чатам на экране B (CS-6 → JSVision): мгновенный title-fallback, удалённый запрос
// с debounce, Ctrl+K/Ctrl+G/Ctrl+F, PgUp/PgDn и nextCursor, ↑/↓/Enter/Esc без потери
// черновика, честный футер (complete/contentSearched), underline ровно на совпадении и
// epoch+abort против поздних ответов. Сервер заменён очередью ответов: тест сам решает,
// когда и в каком порядке они придут.

import test from 'node:test';
import assert from 'node:assert/strict';

import { Attr } from '@jsvision/ui';

import type { FetchImpl } from '../src/api/client.ts';
import type { ChatSearchResponseDto } from '../src/api/types.ts';
import { relTimeText } from '../src/tui/jsvision/catalog-adapter.ts';
import { JV_NOW, makeJvHarness, type JvHarness } from './helpers/jsvision-harness.ts';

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
