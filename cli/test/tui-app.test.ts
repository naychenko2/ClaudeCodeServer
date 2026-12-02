// «Минимальный» экран (CLI-TUI-9): макетные области на 120/80/40, одинаковые вызовы
// клавиатуры и мыши, лента из снимника без второй копии, черновик, который никто не
// затирает. Реального TTY нет: буфер собирается из реальных записей TuiScreen,
// мышь — SGR-последовательности в подставный stdin.

import test from 'node:test';
import assert from 'node:assert/strict';

import { PERSONAL_SCOPE_KEY, projectScopeKey } from '../src/catalog/store.ts';
import { sidebarBudgets } from '../src/tui/view.ts';
import { makeHarness, type Harness } from './helpers/tui-harness.ts';

const KEY_DOWN = '\x1b[B';
const KEY_ENTER = '\r';
const KEY_TAB = '\t';
const KEY_SHIFT_TAB = '\x1b[Z';

/** Композер → … → projects: четыре Shift+Tab по циклу (край не оборачивается). */
function focusToProjects(h: Harness): void {
  for (let i = 0; i < 4; i += 1) h.feed(KEY_SHIFT_TAB);
}

/** Композер → feed → chats → recent: три Shift+Tab по FOCUS_CYCLE. */
function focusToRecent(h: Harness): void {
  for (let i = 0; i < 3; i += 1) h.feed(KEY_SHIFT_TAB);
}

/**
 * Пропустить микротask'ы: команды и открытия идут async-путём (тот же, что у REPL);
 * проверка вызовов — после его завершения.
 */
function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function occurrences(buffer: { lines: string[] }, needle: string): number {
  let count = 0;
  for (const line of buffer.lines) {
    let at = line.indexOf(needle);
    while (at >= 0) {
      count += 1;
      at = line.indexOf(needle, at + 1);
    }
  }
  return count;
}

/**
 * Поиск строки сайдбара: стартовое состояние центра называет те же чаты, что список
 * (это content контекста, а не окно списка), поэтому окно списка проверяется в его
 * границах — до правого края сайдбара этой ширины (layout.ts: 32 при 120).
 */
function findInSidebar(b: { lines: string[] }, pattern: string, sidebarWidth: number): { row: number; col: number } | null {
  for (let r = 0; r < b.lines.length; r += 1) {
    const c = b.lines[r]!.slice(0, sidebarWidth).indexOf(pattern);
    if (c >= 0) return { row: r, col: c };
  }
  return null;
}

// ── c1: макетные области и строки на трёх размерах ───────────────────────────

test('120×36: sidebar с проектами/личным/недавними/чатами, лента, composer — строки макета', () => {
  const h = makeHarness({ width: 120, height: 36 });
  const b = h.buffer();
  assert.ok(b.find('▸ Проекты'), 'нет заголовка Проекты');
  assert.ok(b.find('Личное'), 'нет строки «Личное»');
  // Число чатов — отдельная колонка у правого края сайдбара (col 31 при 120): строка
  // проверяется в границах сайдбара — стартовое состояние центра на той же строке
  // отсечкой не подтверждается и не опровергается.
  const projectAt = findInSidebar(b, 'AI Home', 32)!;
  assert.ok(b.lines[projectAt.row]!.slice(0, 32).trimEnd().endsWith(' 2'), 'число чатов не отдельной колонкой у правого края');
  assert.ok(b.find('▸ Недавние'), 'нет заголовка Недавние');
  assert.ok(b.find('Чат мастерской'), 'нет строки «Недавних»');
  assert.ok(b.find('Личный чат'), 'нет чата личного пространства');
  assert.ok(b.find('▸ Чаты'), 'нет заголовка Чаты');
  assert.ok(b.find('＋'), 'нет кнопки нового чата (wide-глиф не должен обрезаться)');
  assert.ok(b.find('Поиск · Ctrl+K'), 'нет кнопки поиска в header');
  assert.ok(b.find('Очередь · 0'), 'нет счётчика очереди в header');
  assert.ok(b.find('Фильтр · Ctrl+F'), 'нет строки фильтра');
  assert.ok(b.find('aih ›'), 'нет метки composer');
  assert.ok(b.find('сообщение или /команда'), 'нет placeholder composer');
  assert.ok(b.find('проектов и Личное'), 'нет начальной status-строки');
  // Начальный контекст существующего клиента — «Личное»: header говорит его, а не выдумку.
  assert.ok(b.find('Личное · чаты без проекта'), 'нет breadcrumb header');
});

test('80×24: те же области на узком полном экране', () => {
  const h = makeHarness({ width: 80, height: 24 });
  const b = h.buffer();
  assert.ok(b.find('▸ Проекты'));
  assert.ok(b.find('Личное'));
  assert.ok(b.find('▸ Недавние'));
  assert.ok(b.find('▸ Чаты'));
  assert.ok(b.find('aih ›'));
  assert.ok(b.find('Поиск · Ctrl+K'));
});

test('40×24: lists скрыты, ☰ в header; клик по ☰ открывает шторку с списками', () => {
  const h = makeHarness({ width: 40, height: 24 });
  const closed = h.buffer();
  assert.ok(closed.find('☰'), 'нет кнопки ☰ на узком экране');
  assert.equal(closed.find('▸ Проекты'), null, 'списки открыты без ☰');
  const at = closed.find('☰')!;
  h.sgr(0, at.col + 1, at.row + 1);
  const opened = h.buffer();
  assert.ok(opened.find('▸ Проекты'), 'шторка не открылась кликом');
  assert.ok(opened.find('Личное'));
});

// ── c2: клавиатура и мышь дают одинаковые вызовы, ровно один на intent ────────

type Case = {
  name: string;
  keyboard: (h: Harness) => Promise<void>;
  mouse: (h: Harness) => Promise<void>;
  /** Ожидаемые вызовы: ровно по одному на каждый intent кейса. */
  expect: { commands: Array<{ name: string; args: string[] }>; sends: string[]; answers: string[] };
};

const CASES: Case[] = [
  {
    name: 'проект: ↓+Enter и клик по строке → /use <id>',
    keyboard: async (h) => {
      focusToProjects(h);
      h.feed(KEY_DOWN); // «Личное» — первый пункт; ↓ на реальный проект
      h.feed(KEY_ENTER);
      await tick();
    },
    mouse: async (h) => {
      const at = h.buffer().find('AI Home')!;
      h.sgr(0, at.col + 1, at.row + 1);
      await tick();
    },
    expect: { commands: [{ name: '/use', args: ['p1'] }], sends: [], answers: [] },
  },
  {
    name: 'чат: Enter в focus chats и клик по строке → /open <id>',
    keyboard: async (h) => {
      focusToProjects(h);
      h.feed(KEY_DOWN);
      h.feed(KEY_ENTER); // /use p1 — список чатов проекта открыт
      await tick();
      h.feed(KEY_TAB); // projects → recent
      h.feed(KEY_TAB); // recent → chats
      h.feed(KEY_ENTER);
      await tick();
    },
    mouse: async (h) => {
      const projectAt = h.buffer().find('AI Home')!;
      h.sgr(0, projectAt.col + 1, projectAt.row + 1);
      await tick();
      const chatAt = h.buffer().find('Проектный чат')!;
      h.sgr(0, chatAt.col + 1, chatAt.row + 1);
      await tick();
    },
    // Кейс выбирает проект и открывает его чат: два intent'а — два вызова, по одному.
    expect: { commands: [{ name: '/use', args: ['p1'] }, { name: '/open', args: ['c10'] }], sends: [], answers: [] },
  },
  {
    name: 'recent: Enter в focus recent и клик по строке → /open <id> своего проекта',
    keyboard: async (h) => {
      focusToRecent(h);
      h.feed(KEY_ENTER);
      await tick();
    },
    mouse: async (h) => {
      const at = h.buffer().find('Чат мастерской')!;
      h.sgr(0, at.col + 1, at.row + 1);
      await tick();
    },
    expect: { commands: [{ name: '/open', args: ['c20'] }], sends: [], answers: [] },
  },
  {
    name: 'send: текст+Enter и клик по [Enter] → один send',
    keyboard: async (h) => {
      h.feed('привет');
      h.feed(KEY_ENTER);
      await tick();
    },
    mouse: async (h) => {
      h.feed('привет');
      const at = h.buffer().find('[Enter]')!;
      h.sgr(0, at.col + 1, at.row + 1);
      await tick();
    },
    expect: { commands: [], sends: ['привет'], answers: [] },
  },
  {
    name: 'permission: y и клик по [y · Разрешить] → один ответ',
    keyboard: async (h) => {
      h.live.publish({ permissionCount: 1 });
      h.feed('y');
      await tick();
    },
    mouse: async (h) => {
      h.live.publish({ permissionCount: 1 });
      const at = h.buffer().find('[y · Разрешить]')!;
      h.sgr(0, at.col + 1, at.row + 1);
      await tick();
    },
    expect: { commands: [], sends: [], answers: ['y'] },
  },
];

for (const testCase of CASES) {
  test(`keyboard и mouse одинаково: ${testCase.name}`, async () => {
    const byKey = makeHarness({ width: 120, height: 36 });
    await testCase.keyboard(byKey);
    const byMouse = makeHarness({ width: 120, height: 36 });
    await testCase.mouse(byMouse);

    for (const [label, h] of [['keyboard', byKey], ['mouse', byMouse]] as const) {
      assert.deepEqual(h.log.commands, testCase.expect.commands, `${label}: не тот вызов реестра`);
      assert.deepEqual(h.log.sends, testCase.expect.sends, `${label}: не тот вызов send`);
      assert.deepEqual(h.log.permissionAnswers, testCase.expect.answers, `${label}: не тот ответ разрешения`);
    }
  });
}

test('один intent — ровно один вызов: два Enter подряд не открывают два запроса', async () => {
  const h = makeHarness({ width: 120, height: 36 });
  focusToProjects(h);
  h.feed(KEY_ENTER); // открытие «Личного» ещё в полёте (await на загрузке scope)
  h.feed(KEY_ENTER); // второй intent того же действия
  await tick();
  assert.equal(h.log.commands.length, 1, `открытий должно быть одно, есть ${h.log.commands.length}`);
});

test('физический клик (press+release) открывает один раз; пока первый в полёте, второй intent не становится вторым запросом', async () => {
  // sgr() посылает и «…M», и «…m» — как один клик под ?1000h: ровно один вызов.
  const h = makeHarness({ width: 120, height: 36 });
  const at = h.buffer().find('▸  Личное')!;
  h.sgr(0, at.col + 1, at.row + 1);
  await tick();
  assert.deepEqual(h.log.commands, [{ name: '/use', args: ['personal'] }], 'клик с отпусканием открыл дважды');
  assert.equal(h.log.setProject.length, 1, 'клик с отпусканием перечитал scope дважды');

  // Физическое нажатие и отпускание разделены удержанием клавиши: к моменту «m»
  // первый запрос уже завершён, guard здесь не при чём — только декодер не
  // превращает отпускание во второй intent.
  const delayed = makeHarness({ width: 120, height: 36 });
  const delayedAt = delayed.buffer().find('▸  Личное')!;
  delayed.input.push(`\x1b[<0;${delayedAt.col + 1};${delayedAt.row + 1}M`);
  await tick(); // первый запрос завершён: openInFlight снят
  delayed.input.push(`\x1b[<0;${delayedAt.col + 1};${delayedAt.row + 1}m`);
  await tick();
  assert.deepEqual(delayed.log.commands, [{ name: '/use', args: ['personal'] }], 'отложенное отпускание открыло второй раз');

  // Тот же guard на пути мыши, что у клавиатурного openSelected: пока первый
  // открытый запрос в полёте, второй intent реестра не начинает.
  const guard = makeHarness({ width: 120, height: 36 });
  const personalAt = guard.buffer().find('▸  Личное')!;
  const chatAt = guard.buffer().find('Личный чат')!;
  // Оба нажатия — до микротask'ов первого открытия: второй intent приходит,
  // когда первый ещё в полёте.
  guard.input.push(`\x1b[<0;${personalAt.col + 1};${personalAt.row + 1}M`);
  guard.input.push(`\x1b[<0;${chatAt.col + 1};${chatAt.row + 1}M`);
  await tick();
  assert.deepEqual(guard.log.commands, [{ name: '/use', args: ['personal'] }], 'пока первый в полёте, начался второй запрос');
});

test('клик не затирает набранный черновик и не отвечает на разрешение', async () => {
  const h = makeHarness({ width: 120, height: 36 });
  h.feed('мой черновик');
  const before = h.buffer();
  const at = before.find('Личное')!;
  h.sgr(0, at.col + 1, at.row + 1); // клик по списку при focus composer
  await tick();
  const after = h.buffer();
  assert.ok(after.find('мой черновик'), 'клик затёр черновик');

  h.live.publish({ permissionCount: 1 });
  const withPermission = h.buffer();
  const feedAt = withPermission.find('▸ Чаты')!;
  h.sgr(0, feedAt.col + 1, feedAt.row + 1); // клик мимо permission-кнопок
  await tick();
  assert.deepEqual(h.log.permissionAnswers, [], 'клик ответил на разрешение');
  assert.ok(h.buffer().find('мой черновик'), 'разрешение затёрло черновик');
});

test('колесо над списком листает окно, над лентой — прокручивает, мимо — игнор', async () => {
  const h = makeHarness({ width: 120, height: 36 });
  // Пять проектов: окно проектов на 120×36 — 8 строк; PgDn-колесо открывает хвост.
  h.catalog.setProjects([
    { id: 'p1', name: 'AI Home', count: 2 },
    { id: 'p2', name: 'Мастерская', count: 1 },
    { id: 'p3', name: 'Мастерская 3', count: 0 },
    { id: 'p4', name: 'Мастерская 4', count: 0 },
    { id: 'p5', name: 'Мастерская 5', count: 0 },
    { id: 'p6', name: 'Мастерская 6', count: 0 },
    { id: 'p7', name: 'Мастерская 7', count: 0 },
    { id: 'p8', name: 'Мастерская 8', count: 0 },
    { id: 'p9', name: 'Мастерская 9', count: 0 },
  ]);
  const at = h.buffer().find('AI Home')!;
  h.sgr(65, at.col + 1, at.row + 1); // SGR-колесо вниз (button 65) над списком
  await tick();
  // Окно проектов на 120×36 — 8 строк; страница вниз показывает хвост списка.
  assert.ok(h.buffer().find('Мастерская 8'), 'колесо нелистает список');
  assert.equal(h.log.commands.length, 0, 'колесо открыло проект');

  h.live.publish({ sessionId: 'c1', feed: Array.from({ length: 30 }, (_unused, i) => ({ kind: 'print' as const, text: `строка ${i}`, style: 'plain' as const })) });
  const feedAt = h.buffer().find('строка 29')!;
  h.sgr(64, feedAt.col + 1, feedAt.row + 1); // колесо вверх над лентой
  await tick();
  const scrolled = h.buffer();
  assert.ok(scrolled.find('строка 1'), 'колесо не прокручивает ленту');
  assert.equal(scrolled.find('строка 29'), null, 'лента осталась у конца');

  h.sgr(65, 119, 0); // header — вне списков и ленты: игнор
  await tick();
  assert.ok(h.buffer().find('строка 1'), 'колесо вне области сдвинуло ленту');
});

test('колесо по заголовку секции листает свою секцию; по строке фильтра — не листает ничего', async () => {
  const h = makeHarness({ width: 120, height: 36 });
  h.catalog.setProjects([
    { id: 'p1', name: 'AI Home', count: 2 },
    { id: 'p2', name: 'Мастерская', count: 1 },
    { id: 'p3', name: 'Мастерская 3', count: 0 },
    { id: 'p4', name: 'Мастерская 4', count: 0 },
    { id: 'p5', name: 'Мастерская 5', count: 0 },
    { id: 'p6', name: 'Мастерская 6', count: 0 },
    { id: 'p7', name: 'Мастерская 7', count: 0 },
    { id: 'p8', name: 'Мастерская 8', count: 0 },
    { id: 'p9', name: 'Мастерская 9', count: 0 },
  ]);
  // Сид чатов длиннее окна: на 120×36 окно чатов — 18 строк (sidebarBudgets, view.ts).
  // Без хвоста за границей окна «не листает ничего» ненаблюдаемо: page() клампится на
  // последний пункт (list-navigator.ts), и в буфере не меняется ничего. «Хвостовой 19» —
  // ровно за последней строкой окна: первый же сдвиг окна выносит его в кадр.
  const chatTail = Array.from({ length: 23 }, (_unused, i) => ({
    id: `x${i + 3}`,
    name: `Хвостовой ${String(i + 3).padStart(2, '0')}`,
    updatedAt: `2026-11-${String(27 - i).padStart(2, '0')}T09:00:00.000Z`,
  }));
  h.catalog.setChats(PERSONAL_SCOPE_KEY, [
    { id: 'c1', name: 'Личный чат', updatedAt: '2026-11-29T10:00:00.000Z' },
    { id: 'c2', name: 'Другой личный', updatedAt: '2026-11-28T10:00:00.000Z' },
    ...chatTail,
  ]);

  // Окно проектов на 120×36 — 8 строк: «Мастерская 8» (девятая строка списка вместе
  // с «Личным») появляется только после сдвига окна.
  assert.equal(h.buffer().find('Мастерская 8'), null, 'хвост списка виден до колеса');

  // «Что под курсором, то и листается»: курсор над заголовком «▸ Проекты» —
  // листается окно проектов, а не список чатов.
  const headAt = h.buffer().find('▸ Проекты')!;
  h.sgr(65, headAt.col + 1, headAt.row + 1);
  await tick();
  assert.ok(h.buffer().find('Мастерская 8'), 'колесо по заголовку проектов не листает проекты');
  assert.ok(h.buffer().find('Личный чат'), 'колесо по проектам сдвинуло выбор в чатах');
  // Кадр после сдвига проектов рисуется уже с полным сидом чатов: их хвост за окном —
  // базис для проверок ниже. Хвост окна — в границах сайдбара: стартовое состояние
  // центра называет те же чаты (это content, а не окно списка).
  assert.equal(findInSidebar(h.buffer(), 'Хвостовой 19', 32), null, 'хвост чатов виден до сдвига окна чатов');
  assert.equal(h.log.commands.length, 0, 'колесо открыла проект');

  // Индикатор страницы — часть своей секции: колесо по нему листает проекты дальше.
  const indicatorAt = h.buffer().find('из 10')!;
  h.sgr(65, indicatorAt.col + 1, indicatorAt.row + 1);
  await tick();
  assert.ok(h.buffer().find('Мастерская 9'), 'колесо по индикатору проектов не листает проекты');
  assert.ok(h.buffer().find('Личный чат'), 'колесо по индикатору сдвинуло окна чатов');
  assert.equal(findInSidebar(h.buffer(), 'Хвостовой 19', 32), null, 'колесо по индикатору сдвинуло окно чатов');

  // Строка фильтра — не список: колесо по ней не двигает ни один список.
  const filterAt = h.buffer().find('Фильтр · Ctrl+F')!;
  h.sgr(65, filterAt.col + 1, filterAt.row + 1);
  await tick();
  assert.ok(h.buffer().find('Мастерская 8'), 'колесо по фильтру откатило окно проектов');
  assert.ok(h.buffer().find('Личный чат'), 'колесо по фильтру сдвинуло окно чатов');
  // Если строка фильтра стала «своей секцией» — page() чатов привёл бы хвост в окно.
  assert.equal(findInSidebar(h.buffer(), 'Хвостовой 19', 32), null, 'колесо по строке фильтра листает чаты');
});

// ── c3: лента из SessionSnapshot ──────────────────────────────────────────────

test('feed: streaming tail — склейка кусков потока в одну строку той же ленты, без второй копии', () => {
  const h = makeHarness({ width: 120, height: 36 });
  h.live.setBusy(true);
  h.live.publish({
    sessionId: 'c1',
    feed: [
      { kind: 'print', text: 'Вы: вопрос', style: 'plain' },
      { kind: 'stream', text: 'печат' },
      { kind: 'stream', text: 'ается…' },
    ],
    streaming: true,
    streamTail: 'печатается…',
  });
  const b = h.buffer();
  assert.equal(occurrences(b, 'Вы: вопрос'), 1, 'реплика продублирована в ленте');
  // Куски потока — одна строка с каретой на конце; streamTail (тот же текст) не рисуется вторично.
  assert.equal(occurrences(b, 'печатается…'), 1, 'поток продублирован в ленте');
  assert.ok(b.find('печатается…▌'), 'нет stream tail с каретой');
  assert.ok(b.find('[работает]'), 'нет badge занятого хода');
});

test('feed: событие состояния хода — строка ленты; транзиентный прогресс — нет, и поток не расщепляет', () => {
  const h = makeHarness({ width: 120, height: 36 });
  h.live.publish({
    sessionId: 'c1',
    feed: [
      { kind: 'print', text: 'Вы: вопрос', style: 'plain' },
      { kind: 'status', text: 'Запускаю ход…', style: 'muted' },
      { kind: 'status', text: 'Размышление…', style: 'muted' },
      { kind: 'stream', text: 'половина' },
      { kind: 'status', text: 'Инструмент: Read…', style: 'muted' },
      { kind: 'stream', text: ' ответа' },
      { kind: 'endStream' },
      { kind: 'status', text: 'Итог: success · 1.2 с', style: 'success', event: true },
    ],
  });
  const b = h.buffer();
  // Конец хода виден: он — звено той же ленты, в своём порядке после потока.
  assert.ok(b.find('Итог: success · 1.2 с'), 'итог хода не в ленте');
  assert.equal(occurrences(b, 'Итог:'), 1, 'итог хода продублирован в кадре');
  // Прогресс описывал момент, а не событие: в ленте его нет…
  assert.equal(occurrences(b, 'Запускаю ход…'), 0, 'транзиентный прогресс вошёл в ленту');
  assert.equal(occurrences(b, 'Размышление…'), 0, 'транзиентный прогресс вошёл в ленту');
  assert.equal(occurrences(b, 'Инструмент: Read…'), 0, 'транзиентный прогресс вошёл в ленту');
  // …и он не расщепляет ответ: куски вокруг него — одна строка той же ленты.
  assert.ok(b.find('половина ответа'), 'прогресс разорвал поток или потерял его часть');
});

test('feed: обрыв и восстановление связи и orphaned — событийные строки в ленте', () => {
  const h = makeHarness({ width: 120, height: 36 });
  h.live.publish({
    sessionId: 'c1',
    feed: [
      { kind: 'print', text: 'Вы: вопрос', style: 'plain' },
      { kind: 'stream', text: 'половина потока' },
      { kind: 'status', text: 'Связь с сервером потеряна; восстанавливаю…', style: 'muted', event: true },
      { kind: 'status', text: 'Связь восстановлена; сверяю ленту с историей…', style: 'muted', event: true },
    ],
  });
  const b = h.buffer();
  assert.ok(b.find('Связь с сервером потеряна; восстанавливаю…'), 'обрыв связи не в ленте');
  assert.ok(b.find('Связь восстановлена'), 'восстановление связи не в ленте');
  // Поток перед строкой обрыва закрыт как обычная строка: каретка открытого потока
  // на оборванной связи была бы неправдой.
  assert.ok(b.find('половина потока'), 'часть потока до обрыва потеряна');
  assert.equal(b.find('половина потока▌'), null, 'обрванный поток остался открытым');

  h.live.publish({
    sessionId: 'c1',
    feed: [
      {
        kind: 'status',
        text: 'Состояние чата — orphaned: хода сейчас нет, и автоматически он не начинается. Статус виден в /chats.',
        style: 'muted',
        event: true,
      },
    ],
  });
  assert.ok(h.buffer().find('Состояние чата — orphaned'), 'orphaned не в ленте');
});

test('feed: сырой server-текст в ленте не исполняется терминалом — OSC/CSI не доходят до stdout', () => {
  const h = makeHarness({ width: 120, height: 36 });
  h.live.publish({
    sessionId: 'c1',
    feed: [
      { kind: 'stream', text: 'safe\x1b]0;owned\x07text' },
      { kind: 'endStream' },
    ],
  });
  const raw = h.raw().join('');
  assert.ok(!raw.includes('\x1b]0;owned'), 'OSC-заголовок ушёл в терминал');
  assert.ok(!raw.includes('\x1b[31m'), 'CSI из содержимого ушёл в терминал');
  assert.ok(raw.includes('safetext'), 'видимое содержимое потеряно');
  assert.ok(h.buffer().find('safetext'), 'текст не в кадре');
});

test('feed: stream с \n раскладывается в display-строки до покраски — две строки внутри ленты', () => {
  const h = makeHarness({ width: 200, height: 36 });
  h.live.publish({
    sessionId: 'c1',
    feed: [
      { kind: 'stream', text: 'первая строка\nвторая строка' },
      { kind: 'endStream' },
    ],
  });
  const b = h.buffer();
  const first = b.find('первая строка');
  const second = b.find('вторая строка');
  assert.ok(first, 'первая часть не в кадре');
  assert.ok(second, 'вторая часть не в кадре');
  assert.notEqual(first.row, second.row, '\n из потока не разбил строку');
  const raw = h.raw().join('');
  assert.ok(!raw.includes('\n'), 'сырой \n дошёл до записей экрана');
});

test('feed: длинная строка переносится по ширине ленты', () => {
  const h = makeHarness({ width: 120, height: 36 });
  // Лента 120×36: main.width = 120 − 32 (sidebar) = 88 ячеек; строка 106 ячеек → 88 + 18.
  h.live.publish({
    sessionId: 'c1',
    feed: [
      { kind: 'stream', text: 'a'.repeat(100) + 'ХВОСТ' },
      { kind: 'endStream' },
    ],
  });
  const b = h.buffer();
  assert.ok(b.find('a'.repeat(88)), 'первая display-строка не по ширине ленты');
  assert.ok(b.find('a'.repeat(12) + 'ХВОСТ▌'), 'хвост потерялся при переносе');
  assert.ok(!h.raw().join('').includes('\n'), 'сырой \n дошёл до записей экрана');
});

test('feed: CJK/emoji через продуктовый путь — перенос по ячейкам, \n в записях нет', () => {
  const h = makeHarness({ width: 120, height: 36 });
  const cluster = '👩‍💻';
  h.live.publish({
    sessionId: 'c1',
    feed: [
      { kind: 'stream', text: '你'.repeat(50) + '\n' + cluster.repeat(6) },
      { kind: 'endStream' },
    ],
  });
  const b = h.buffer();
  // 50 CJK = 100 ячеек + карета → 88 + 12: первая display-строка 44 символа, хвост на следующей.
  // 50 CJK = 100 ячеек → 88 + 12: первая display-строка 44 символа, хвост на следующей.
  // Карета открытого потока — на конце всего потока (после emoji), не на каждом куске.
  assert.ok(b.find('你'.repeat(44)), 'первая display-строка CJK не в кадре');
  assert.ok(b.find('你'.repeat(6)), 'хвост CJK-строки потерян');
  assert.ok(b.find(cluster.repeat(6) + '▌'), 'emoji-строка не в кадре');
  assert.ok(!h.raw().join('').includes('\n'), 'сырой \n дошёл до записей экрана');
});

test('feed: прокрутка многострочной ленты — колесо листает display-строки, границы от раскладки', async () => {
  const h = makeHarness({ width: 120, height: 36 });
  const lines: Array<{ kind: 'print'; text: string; style: 'plain' }> = [];
  for (let i = 0; i < 40; i += 1) lines.push({ kind: 'print', text: 'строка-' + String(i).padStart(2, '0'), style: 'plain' });
  h.live.publish({ sessionId: 'c1', feed: lines });
  const b0 = h.buffer();
  assert.ok(b0.find('строка-10'), 'низ ленты не виден'); // окно ленты 30 строк (main 31 минус titlebar): видны 10..39
  assert.equal(b0.find('строка-09'), null, 'верх ленты виден без прокрутки');
  // Колесо вверх над центром ленты: x=76 (main: 32..119), y=18 (лента: rows 3..32).
  h.sgr(64, 76, 18);
  await tick();
  const b1 = h.buffer();
  assert.ok(b1.find('строка-07'), 'колесо не листает display-строки');
  assert.equal(b1.find('строка-05'), null, 'строка за верхним краем окна видна');
  assert.equal(b1.find('строка-39'), null, 'низ ленты не ушёл при прокрутке');
  // Колесо вниз — назад к концу ленты, граница прокрутки не уезжает за верх.
  h.sgr(65, 76, 18);
  await tick();
  const b2 = h.buffer();
  assert.ok(b2.find('строка-39'), 'прокрутка вниз не вернула низ ленты');
  assert.equal(b2.find('строка-00'), null, 'прокрутка уехала за верх');
});

test('нет двойного рассказа: строка истории — одна, кадр и статус не добавляют своего итога', async () => {
  const h = makeHarness({
    width: 120,
    height: 36,
    realRegistry: true,
    feedOutput: true,
    // Открытие по id читает GET чата (runOpen): подстава даёт ему имя и проект —
    // иначе status-строка говорила бы «Чат по id», и её строку не проверить.
    fetch: (url) =>
      url.includes('/api/chats/')
        ? { id: 'c10', name: 'Проектный чат', projectId: 'p1', status: 'active' }
        : url.includes('/api/projects')
          ? [
              { id: 'p1', name: 'AI Home', sessionCount: 2 },
              { id: 'p2', name: 'Мастерская', sessionCount: 1 },
            ]
          : [],
  });
  const projectAt = h.buffer().find('AI Home')!;
  h.sgr(0, projectAt.col + 1, projectAt.row + 1); // /use p1
  await tick();
  const chatAt = h.buffer().find('Проектный чат')!;
  h.sgr(0, chatAt.col + 1, chatAt.row + 1); // /open c10
  await tick();

  // Строка истории открытого чата — ровно та, что печатает printOpened для result-записи.
  h.live.presentExternal({ kind: 'print', text: '· итог: success', style: 'muted' });
  const b = h.buffer();
  assert.equal(occurrences(b, '· итог: success'), 1, 'строка истории продублирована в кадре');
  // Живой «Итог:» — только за наблюдаемый result-кадр: из истории его не выдумываем.
  assert.equal(occurrences(b, 'Итог:'), 0, 'к истории добавлен живой итог, которого не было');
  // Status-строка об исходе не рассказывает: она говорит текущий момент — открытый
  // чат — и остаётся на своей строке (height−2), не наезжает на ленту.
  const statusAt = b.find('120×36');
  assert.notEqual(statusAt, null, 'метка размера экрана потерялась');
  const statusLine = b.lines[statusAt!.row]!;
  assert.ok(statusLine.includes('Проектный чат'), 'status не говорит об открытом чате');
  assert.ok(!statusLine.includes('итог'), 'status-строка рассказывает об исходе хода');
});

test('feed: поздний снимник с older revision не перетирает вид', () => {
  const h = makeHarness({ width: 120, height: 36 });
  h.live.publish({ sessionId: 'c1', feed: [{ kind: 'print', text: 'СВЕЖИЙ КАДР', style: 'plain' }] });
  assert.ok(h.buffer().find('СВЕЖИЙ КАДР'));
  h.live.publishStale(); // кадр старого поколения (revision ниже текущего)
  assert.equal(h.buffer().find('СТАРЫЙ-КАДР'), null, 'старый revision применился к экрану');
  h.feed(KEY_TAB); // любое действие рисует из свежего снимника
  assert.ok(h.buffer().find('СВЕЖИЙ КАДР'), 'свежий кадр потерян после старого');
});

// ── c4: черновик, restore, NO_LINE, Ctrl+C ────────────────────────────────────

test('черновик живёт при permission, help и очереди; его ничто не затирает', async () => {
  const h = makeHarness({ width: 120, height: 36 });
  h.feed('мой черновик');

  h.live.publish({ permissionCount: 1 });
  assert.ok(h.buffer().find('мой черновик'), 'permission затёрла черновик');
  h.feed('n');
  await tick();
  assert.deepEqual(h.log.permissionAnswers, ['n']);

  const helpAt = h.buffer().find('?')!;
  h.sgr(0, helpAt.col + 1, helpAt.row + 1);
  await tick();
  assert.ok(h.buffer().find('Команды:'), 'справка не открылась');
  assert.ok(h.buffer().find('мой черновик'), 'help затёрла черновик');
  h.esc();
  assert.equal(h.buffer().find('Команды:'), null, 'Esc не закрыл справку');

  const queueAt = h.buffer().find('Очередь · 0')!;
  h.sgr(0, queueAt.col + 1, queueAt.row + 1);
  await tick();
  assert.ok(h.buffer().find('мой черновик'), 'очередь затёрла черновик');
});

test('composer_restore: только в пустой composer; занятый черновик не затёрт', () => {
  const h = makeHarness({ width: 120, height: 36 });
  h.feed('мой черновик');
  h.live.restoreText = 'сохранённый стоп-текст';

  // Текст вернулся, пока строка занята: prefill отказывает, черновик цел.
  assert.equal(h.live.restoreComposer(), false, 'restore затёр занятый черновик');
  assert.ok(h.buffer().find('мой черновик'));

  // Очистили строку — /restore вставляет сохранённое в пустой composer.
  for (let i = 0; i < 'мой черновик'.length; i += 1) h.feed('\x7f');
  h.feed('/restore');
  h.feed(KEY_ENTER);
  assert.ok(h.buffer().find('сохранённый стоп-текст'), '/restore не вставил текст в пустой composer');
  assert.deepEqual(h.log.commands, [{ name: '/restore', args: [] }]);
});

test('NO_LINE: пустой Enter не становится сообщением', () => {
  const h = makeHarness({ width: 120, height: 36 });
  h.feed(KEY_ENTER);
  h.feed(KEY_ENTER);
  assert.deepEqual(h.log.sends, []);
  assert.deepEqual(h.log.commands, []);
});

test('Ctrl+C: в покое первый снимает черновик, второй выходит; в ходе первый Interrupt', () => {
  const idle = makeHarness({ width: 120, height: 36 });
  idle.feed('черновик');
  idle.feed('\x03');
  assert.equal(idle.buffer().find('черновик'), null, 'первый Ctrl+C не снял черновик');
  assert.equal(idle.log.interrupts, 0);
  idle.feed('\x03');
  // Выход: экран и ввод закрыты; поздний ввод не действует.
  const before = idle.buffer().lines.join('|');
  idle.feed('после выхода');
  assert.equal(idle.buffer().lines.join('|'), before, 'выход не остановил экран');
  assert.deepEqual(idle.log.sends, []);

  const busy = makeHarness({ width: 120, height: 36 });
  busy.live.setBusy(true);
  busy.feed('\x03');
  assert.equal(busy.log.interrupts, 1, 'первый Ctrl+C в ходе не прервал ход');
  busy.feed('\x03');
  assert.equal(busy.log.interrupts, 1, 'второй Ctrl+C дал второй Interrupt');
  // Второй подряд — выход: поздний ввод не действует.
  const frozen = busy.buffer().lines.join('|');
  busy.feed('после выхода');
  assert.equal(busy.buffer().lines.join('|'), frozen, 'выход не остановил экран');
});

// ── мышь: hit-test на границах Rect ───────────────────────────────────────────

test('hit-test клика — ровно Rect строки: последний столбец области включён, следующий — нет', async () => {
  // На 80 колонках sidebar занимает cols 0…25. Тот же y строки: col 25 — ещё строка
  // списка, col 26 — уже main: действия реестра нет.
  const inside = makeHarness({ width: 80, height: 24 });
  const rowAt = inside.buffer().find('▸  Личное')!;
  inside.sgr(0, 26, rowAt.row + 1);
  await tick();
  assert.deepEqual(inside.log.commands, [{ name: '/use', args: ['personal'] }]);

  // Центр стартового состояния на той же высоте может нести свои кликабельные строки
  // чатов — для проверки границы области их убираем: интересует только сайдбар.
  const outside = makeHarness({ width: 80, height: 24 });
  outside.catalog.setChats(PERSONAL_SCOPE_KEY, []);
  outside.catalog.setChats(projectScopeKey('p1'), []);
  outside.catalog.setChats(projectScopeKey('p2'), []);
  outside.live.publish(); // новый кадр: hitmap строится по актуальным спискам
  await tick();
  const rowAt2 = outside.buffer().find('▸  Личное')!;
  outside.sgr(0, 27, rowAt2.row + 1);
  await tick();
  assert.deepEqual(outside.log.commands, [], 'клик за правым краем области списков открыл проект');
});

test('клик по ☰ на 40 колонках — тот же intent, что Ctrl+K-шторка: ровно одно действие', () => {
  const h = makeHarness({ width: 40, height: 24 });
  const at = h.buffer().find('☰')!;
  h.sgr(0, at.col + 1, at.row + 1);
  assert.ok(h.buffer().find('▸ Проекты'));
  // Повторный клик по ☰ закрывает шторку — действия реестра по-прежнему нет.
  const at2 = h.buffer().find('☰')!;
  h.sgr(0, at2.col + 1, at2.row + 1);
  assert.equal(h.buffer().find('▸ Проекты'), null, 'второй клик не закрыл шторку');
  assert.deepEqual(h.log.commands, []);
});

test('permission: Enter без строки — существующий безопасный ответ (пустая строка)', async () => {
  const h = makeHarness({ width: 120, height: 36 });
  h.live.publish({ permissionCount: 1 });
  assert.ok(h.buffer().find('Разрешить инструмент один раз?'), 'нет permission-панели');
  assert.ok(h.buffer().find('Жду разрешения'), 'нет status-строки разрешения');
  h.feed(KEY_ENTER);
  await tick();
  assert.deepEqual(h.log.permissionAnswers, [''], 'Enter ответил не пустой строкой');
  assert.equal(h.buffer().find('Разрешить инструмент один раз?'), null, 'панель осталась после ответа');
});

// ── CLI-TUI-11: цвет, раскладка, индикаторы ──────────────────────────────────

test('цвет кадра: SGR в выводе есть, выбранная строка залита, meta приглушена, заголовки отличимы', () => {
  const h = makeHarness({ width: 120, height: 36, color: true });
  const raw = h.raw().join('');
  // eslint-disable-next-line no-control-regex
  assert.ok((raw.match(/\x1b\[[0-9;]*m/g) ?? []).length > 0, 'в выводе TUI нет ни одной SGR-последовательности');
  // Заливка выбранной строки — фон стиля 'selected' (палитра: 48;5;237 по #3A2E27 эталона).
  assert.ok(raw.includes('\x1b[48;5;237m'), 'выбранная строка не залита фоном');
  // Приглушённая meta (249) и заголовки (255) — разные роли, разные кода одной палитры.
  assert.ok(raw.includes('\x1b[38;5;249m'), 'meta не приглушена');
  assert.ok(raw.includes('\x1b[38;5;255m'), 'заголовки не отличимы от текста');
  // Горизонтальные линейки эталона (─) — есть и своим цветом (238 по #454037).
  const b = h.buffer();
  assert.ok(b.find('─'.repeat(120)), 'нет разделительной линии');
  assert.ok(raw.includes('\x1b[38;5;238m'), 'линия не отличима');
});

test('монохром: цвета нет — ни одного SGR, и кадр остаётся читаемым', () => {
  const h = makeHarness({ width: 120, height: 36, color: false });
  const raw = h.raw().join('');
  // eslint-disable-next-line no-control-regex
  assert.ok(!/\x1b\[[0-9;]*m/.test(raw), 'в монохромном выводе есть SGR');
  const b = h.buffer();
  // Различимость несёт разметка текста, а не цвет: маркер выбора, глифы, метка композера.
  assert.ok(b.find('▸ Проекты'), 'без цвета заголовка списка не читается');
  assert.ok(b.find('▸  Личное'), 'без цвета выбранной строки не видно');
  assert.ok(b.find('aih ›'), 'без цвета композера не видно');
  assert.ok(b.find('─'.repeat(120)), 'без цвета линий нет');
});

test('B2: полная загрузка сайдбара — индикатор в своей секции, композер и статус чисты', () => {
  for (const [width, height] of [[120, 40], [80, 24]] as const) {
    const h = makeHarness({ width, height });
    // Боевой объём сверки: 39 проектов (38 + «Личное») и 336 чатов в «Личном».
    h.catalog.setProjects(Array.from({ length: 38 }, (_unused, i) => ({ id: `p${i + 1}`, name: `Проект ${i + 1}`, count: 3 })));
    h.catalog.setChats(PERSONAL_SCOPE_KEY, Array.from({ length: 336 }, (_unused, i) => ({
      id: `c${i + 1}`,
      name: `Чат ${String(i + 1).padStart(3, '0')}`,
      updatedAt: '2026-11-29T10:00:00.000Z',
    })));
    // Подстава каталога ни о чём не извещает: новый кадр рисует первый же жест.
    h.feed(KEY_SHIFT_TAB);
    const b = h.buffer();
    const composer = b.lines[height - 1] ?? '';
    // Строку статуса ищем по её же метке (её позиция знает layout, а не тест).
    const statusIndex = b.lines.findIndex((row) => row.includes(`${width}×${height}`));
    assert.ok(statusIndex >= 0, `${width}×${height}: строки статуса нет`);
    const status = b.lines[statusIndex] ?? '';
    assert.ok(composer.includes('сообщение или /команда'), `${width}×${height}: placeholder'а композера нет`);
    assert.ok(!composer.includes('PgDn'), `${width}×${height}: индикатор страниц вылез в композер`);
    // В статусе PgDn есть сам по себе (это подсказка клавиш) — ищем именно формат
    // индикатора списка: «N–M из K · стр p/q».
    const indicatorShape = /\d+–\d+ из \d+ · стр \d+\//;
    assert.ok(!indicatorShape.test(status), `${width}×${height}: индикатор страниц вылез в статус`);
    // Индикаторов ровно два (проекты и чаты) и оба — внутри своей области: лишний или
    // вынесший за нижний край сайдбара значит, что его строка не была зарезервирована.
    const indicatorRows = b.lines.map((row, index) => ({ row, index })).filter(({ row }) => indicatorShape.test(row));
    assert.equal(indicatorRows.length, 2, `${width}×${height}: индикаторов страницы не два (полная загрузка их теряет)`);
    for (const { index } of indicatorRows) {
      assert.ok(index < statusIndex, `${width}×${height}: индикатор вынесен за нижний край своей области`);
    }
    // И нигде вне сайдбара: строки правее его границы — чисты от индикатора.
    const sidebarRight = width >= 100 ? 32 : 26;
    for (let row = 2; row < statusIndex; row += 1) {
      const outside = (b.lines[row] ?? '').slice(sidebarRight);
      assert.ok(!indicatorShape.test(outside), `${width}×${height}: индикатор за пределами своей секции`);
    }
  }
});

test('M1: индикатор страницы совпадает с показанным окном до и после PgDn', () => {
  const h = makeHarness({ width: 120, height: 36 });
  const total = 25;
  h.catalog.setChats(PERSONAL_SCOPE_KEY, Array.from({ length: total }, (_unused, i) => ({
    id: `c${i + 1}`,
    name: `чат-${String(i + 1).padStart(2, '0')}`,
    updatedAt: '2026-11-29T10:00:00.000Z',
  })));
  const pad = (n: number): string => String(n).padStart(2, '0');
  const checkWindow = (): number => {
    const b = h.buffer();
    const line = b.lines.find((row) => new RegExp(`\\d+–\\d+ из ${total} · стр \\d+/`).test(row));
    assert.ok(line, 'индикатора списка чатов нет');
    const m = /(\d+)–(\d+) из (\d+) · стр (\d+)\/(\d+)/.exec(line.trim());
    assert.ok(m, `индикатор не читается: ${line.trim()}`);
    const from = Number(m[1]);
    const to = Number(m[2]);
    assert.equal(Number(m[3]), total, 'счёт списка неверен');
    assert.ok(Number(m[5]) >= 2, 'одна страница при 25 чатах');
    // Ровно те строки, что называет индикатор: ни одной лишней с краёв окна.
    // Окно списка — в границах сайдбара: стартовое состояние центра называет те же
    // чаты (это content контекста, а не окно), и его строки не относятся к окну.
    const inSidebar = (name: string) => findInSidebar(b, name, 32);
    assert.ok(inSidebar(`чат-${pad(from)}`), `окно не начинается с ${from}`);
    if (from > 1) assert.equal(inSidebar(`чат-${pad(from - 1)}`), null, `${from - 1} виден до начала окна`);
    assert.ok(inSidebar(`чат-${pad(to)}`), `окно не кончается на ${to}`);
    if (to < total) assert.equal(inSidebar(`чат-${pad(to + 1)}`), null, `${to + 1} виден за концом окна`);
    return Number(m[4]);
  };
  // Фокус на списке чатов текущего контекста: композер → feed → chats (два Shift+Tab).
  for (let i = 0; i < 2; i += 1) h.feed(KEY_SHIFT_TAB);
  const pageBefore = checkWindow();
  h.feed('\x1b[6~'); // PgDn
  const pageAfter = checkWindow();
  assert.ok(pageAfter > pageBefore, 'PgDn не открыл следующую страницу');
  // Выбор внутри страницы (не на её границе) — самый частый случай, на котором окно
  // и индикатор расходились: ↓ до середины второй страницы.
  for (let i = 0; i < 3; i += 1) h.feed(KEY_DOWN);
  checkWindow();
});

test('M2: на узком экране текст статуса обрезается до правых меток, а не наезжает на них', () => {
  const h = makeHarness({ width: 50, height: 24 });
  const b = h.buffer();
  const statusRow = (b.lines.find((row) => row.includes('50×24')) ?? '').replace(/\s+$/, '');
  assert.ok(statusRow.length > 0, 'строки статуса с меткой размера нет');
  assert.ok(statusRow.includes('? справка'), 'метки справки нет');
  // Текст статуса обрезан ДО меток: между ними и меткой размера — разделитель, а не
  // слитые глифы прежнего наезда («…↑↓ и Enter 50×24ли? справка»).
  const at = statusRow.indexOf('50×24');
  assert.ok(at > 0, 'метки не на правом краю');
  assert.ok(/\s/.test(statusRow[at - 1]!), 'текст статуса наезжает на метку размера');
  assert.ok(statusRow.includes('…'), 'длинный текст не обрезан до меток');
});

test('M3: панель разрешения называет инструмент и его аргумент', () => {
  const h = makeHarness({ width: 120, height: 36 });
  h.live.publish({
    permissionCount: 1,
    permission: { toolName: 'Bash', toolInput: { command: 'git status --short', description: 'статус дерева' } },
  });
  const b = h.buffer();
  assert.ok(b.find('Разрешить инструмент один раз?'), 'нет заголовка панели');
  assert.ok(b.find('Bash · command: git status --short'), 'панель не называет инструмент и его аргумент');
  assert.ok(b.find('[y · Разрешить]'), 'нет кнопки разрешения');
  assert.ok(b.find('[n · Отклонить]'), 'нет кнопки отказа');
});

test('счётчик секции — отдельный элемент у правого края, а не часть заголовка', () => {
  const h = makeHarness({ width: 120, height: 36 });
  const b = h.buffer();
  const at = b.find('▸ Проекты')!;
  // Счётчик живёт внутри сайдбара; правее начинается центр, и его текст к счётчику
  // секции отношения не имеет.
  const row = (b.lines[at.row] ?? '').slice(0, 32).trimEnd();
  assert.ok(!row.includes('▸ Проекты 2'), 'счётчик приклеен к заголовку');
  assert.ok(/\s\d+$/.test(row), 'счётчика секции у правого края нет');
});

test('кнопки композера: Esc рядом с Enter; клик по Esc — тот же closeModal, что клавиша', async () => {
  const h = makeHarness({ width: 120, height: 36 });
  const b = h.buffer();
  const composerRow = b.lines[b.lines.length - 1] ?? '';
  const escAt = composerRow.indexOf('[Esc]');
  const enterAt = composerRow.indexOf('[Enter]');
  assert.ok(escAt >= 0, 'кнопки Esc в композере нет');
  assert.ok(enterAt > escAt, 'Esc не рядом с Enter (слева от него)');
  h.sgr(0, escAt + 1, b.lines.length);
  await tick();
  // Верхнего слоя нет: клик по Esc ничего не открывает и не отправляет — как клавиша.
  assert.deepEqual(h.log.sends, [], 'клик по Esc отправил черновик');
});

test('кнопка «Очистить фильтр» пустого списка: клик снимает фильтр и список возвращается', async () => {
  const h = makeHarness({ width: 120, height: 36 });
  h.feed('\x06'); // Ctrl+F
  h.feed('нет-такого');
  const b = h.buffer();
  assert.ok(b.find('Ничего не найдено.'), 'пустого состояния фильтра нет');
  const at = b.find('[Очистить фильтр]');
  assert.ok(at, 'кнопки очистки фильтра нет');
  h.sgr(0, at.col + 1, at.row + 1);
  await tick();
  assert.ok(h.buffer().find('Личный чат'), 'клик по очистке не вернул список');
  assert.equal(h.buffer().find('[Очистить фильтр]'), null, 'кнопка осталась после очистки');
});

// ── c5: поведение клавиш по макету (CLI-TUI-12) ───────────────────────────────

test('Ctrl+F сужает проекты, чаты и «Недавние» тем же текстом; Esc закрывает слой фильтра', () => {
  const h = makeHarness({ width: 120, height: 36 });
  h.feed('\x06'); // Ctrl+F
  h.feed('ai');
  const b = h.buffer();
  assert.ok(b.find('▸  AI Home'), 'фильтр «ai» не оставил подходящий проект');
  // «Мастерская» исчезает и из проектов, и из «Недавних» (доработка CLI-TUI-12:
  // фильтр сужает и недавние — по имени чата и имени проекта). Строка проекта —
  // глиф + имя («МА Мастерская»); счётчик и meta — отдельной колонкой справа (вид CLI-TUI-11).
  assert.equal(b.find('МА Мастерская'), null, 'фильтр «ai» не сузил проекты');
  assert.equal(b.find('Чат мастерской'), null, 'фильтر «ai» не сузил «Недавние»');
  // Строка чата секции «Чаты» — имя слева, время («вчера») отдельной колонкой справа:
  // иначе find ловит строку «Недавних» (у недавних meta — проект, не время).
  assert.ok(!b.lines.some((line) => line.includes('Личный чат') && line.includes('вчера')), 'фильтр «ai» не сузил чаты текущего scope');
  // Esc закрывает слой фильтра: набранное продолжает сужать списки (семантика прежняя).
  h.esc();
  const after = h.buffer();
  assert.ok(after.find('Ctrl+F: ai'), 'Esc потерял набранный фильтр');
  assert.equal(after.find('МА Мастерская'), null, 'Esc вернул полный список проектов');
  assert.equal(after.find('Чат мастерской'), null, 'Esc вернул «Недавние» без фильтра');
  // Стирание фильтра в слое возвращает списки.
  h.feed('\x06');
  h.feed('\x7f\x7f');
  const cleared = h.buffer();
  assert.ok(cleared.find('МА Мастерская'), 'стирание фильтра не вернуло проекты');
  assert.ok(cleared.lines.some((line) => line.includes('Личный чат') && line.includes('вчера')), 'стирание фильтра не вернуло чаты');
  assert.ok(cleared.find('Чат мастерской'), 'стирание фильтра не вернуло «Недавние»');
});

test('←/→ переключают секции проекты ↔ чаты (макет); страницы остаются PgUp/PgDn', async () => {
  // → из проектов к чатам: Enter в чатах открывает выбранный чат текущего scope.
  const h = makeHarness({ width: 120, height: 36 });
  focusToProjects(h);
  h.feed('\x1b[C'); // → : проекты → чаты
  h.feed(KEY_ENTER);
  await tick();
  assert.deepEqual(h.log.commands, [{ name: '/open', args: ['c1'] }], '→ не перевёл фокус в чаты');

  // ← из чатов к проектам: Enter открывает выбранный проект («Личное»).
  const h2 = makeHarness({ width: 120, height: 36 });
  focusToProjects(h2);
  h2.feed('\x1b[C'); // → : к чатам
  h2.feed('\x1b[D'); // ← : назад к проектам
  h2.feed(KEY_ENTER);
  await tick();
  assert.deepEqual(h2.log.commands, [{ name: '/use', args: ['personal'] }], '← не вернул фокус в проекты');
});

test('? на пустой строке открывает справку; в непустом тексте остаётся символом', () => {
  const h = makeHarness({ width: 120, height: 36 });
  h.feed('?');
  assert.ok(h.buffer().find('Команды:'), '? не открыл справку на пустой строке');
  h.esc();
  assert.equal(h.buffer().find('Команды:'), null, 'Esc не закрыл справку');
  h.feed('abc');
  h.feed('?');
  assert.ok(h.buffer().find('abc?▏'), '? в непустом тексте не остался символом');
});

test('↑/↓ в стартовом фокусе двигают выбор в списке сразу, без Shift+Tab ×4; композер принимает текст и Enter', () => {
  const h = makeHarness({ width: 120, height: 36 });
  const b0 = h.buffer();
  // Строка выбора — глиф '▸ ' в двух ячейках + имя (вид CLI-TUI-11); счётчик — колонкой справа.
  assert.ok(b0.find('▸  Личное'), 'до стрелок выбор не на первой строке списка проектов');
  h.feed(KEY_DOWN); // ↓ — сразу выбор в списке проектов (макет)
  assert.ok(h.buffer().find('▸  AI Home'), '↓ из composer не двигал выбор в списке');
  h.feed(KEY_DOWN);
  assert.ok(h.buffer().find('▸  Мастерская'), 'второе ↓ не двигал выбор');
  h.feed('\x1b[A'); // ↑ — назад
  assert.ok(h.buffer().find('▸  AI Home'), '↑ не вернул выбор');
  // Фокус остаётся в composer: текст после ↓ продолжает попадать в строку ввода,
  // а Enter отправляет сообщение, а не «открывает» список (доработка CLI-TUI-12).
  h.feed('привет!');
  assert.ok(h.buffer().find('привет!▏'), 'фокус ушёл из composer: текст после ↓ не печатается');
  h.feed(KEY_ENTER);
  assert.ok(h.log.sends.includes('привет!'), 'Enter после ↓ не отправил сообщение');
  assert.deepEqual(h.log.commands, [], 'Enter после ↓ исполнил команду/открыл список вместо отправки');
});

test('цель ↑/↓ из composer переносится Tab-циклом и кликом по секции', async () => {
  const h = makeHarness({ width: 120, height: 36 });
  // composer → feed → chats, затем два Tab назад: chats → feed → composer.
  h.feed(KEY_SHIFT_TAB);
  h.feed(KEY_SHIFT_TAB);
  h.feed(KEY_TAB);
  h.feed(KEY_TAB);
  assert.ok(h.buffer().find('▸  Личный чат'), 'выбор чатов не виден до стрелок');
  h.feed(KEY_DOWN); // цель — последний активный список: чаты
  assert.ok(h.buffer().find('▸  Другой личный'), '↓ после возврата в composer не двигал чаты');
  // Клик по заголовку «Недавние» (секция, без открытия чата) переносит цель ↑/↓.
  const at = h.buffer().find('▸ Недавние')!;
  h.sgr(0, at.col + 1, at.row + 1);
  await tick();
  // Возврат в composer — кликом по строке composer (focusRegion), чтобы Tab-цикл
  // из recent (recent → chats → …) не перенёс цель на chats по пути.
  const composerAt = h.buffer().find('сообщение или /команда')!;
  h.sgr(0, composerAt.col + 1, composerAt.row + 1);
  await tick();
  assert.ok(h.buffer().find('▸  Чат мастерской'), 'выбор недавних не виден до стрелок');
  h.feed(KEY_DOWN);
  // Выбор недавних = «Личный чат» с meta «Личное» справа на той же строке (вид CLI-TUI-11):
  // строка чатов несёт время, не проект, поэтому пара «имя + Личное» однозначна секции недавних.
  assert.ok(h.buffer().lines.some((line) => line.includes('▸  Личный чат') && line.includes('Личное')), 'клик по секции не перенёс цель ↑/↓ на недавние');
  assert.deepEqual(h.log.commands, [], 'клик по секции открыл элемент списка');
});

test('Esc в композере очищает черновик', () => {
  const h = makeHarness({ width: 120, height: 36 });
  h.feed('abc');
  assert.ok(h.buffer().find('abc▏'), 'черновик не набран');
  h.esc();
  assert.equal(h.buffer().find('abc'), null, 'Esc не очистил черновик');
  assert.ok(h.buffer().find('сообщение или /команда'), 'placeholder не вернулся');
});

// ── доработка возврата Веры (CLI-TUI-11): оверлей справки обязан залить свою область ──
// Прежний рисовал только текст строк справки: там, где строка короче ширины, оставались
// ячейки ряда, и строка читалась склейкой с хвостом строки сайдбара («список
// проектовоекты» — кадр qa/tui-capture/repeat-9603c039f). Тест держит обратное: ни
// одного маркера и ни одного имени списка внутри области справки.

/**
 * Кадр до открытия справки и после него: тот же путь, что «?»: клик по марке в шапке.
 * filled=true — заполненный сайдбар (каждый список на всё своё окно, как на стенде
 * Веры: 39 проектов); filled=false — тот же экран без содержимого списков.
 */
async function helpFrame(width: number, height: number, filled: boolean): Promise<{ before: string[]; after: string[] }> {
  const h = makeHarness({ width, height, realRegistry: true });
  if (filled) {
    // Имена короткие намеренно: на узком экране длинное имя обрезается с «…», и тест
    // проверял бы не список, а его обрезку.
    const budgets = sidebarBudgets(height - 4);
    h.catalog.setProjects(Array.from({ length: Math.max(2, budgets.projects) }, (_, i) => ({
      id: `p${i}`, name: `Проект ${i}`, count: 100 + i,
    })));
    h.catalog.setChats(PERSONAL_SCOPE_KEY, Array.from({ length: Math.max(2, budgets.chats) }, (_, i) => ({
      id: `c${i}`, name: `Личный чат ${i}`, updatedAt: `2026-11-29T10:0${i}:00.000Z`,
    })));
    h.recent.records = Array.from({ length: Math.max(1, budgets.recent) }, (_, i) => ({
      serverUrl: 'http://srv.test', userId: 'u1', chatId: `c${i}`, projectId: null, openedAt: `2026-11-29T12:0${i}:00.000Z`,
    }));
    h.live.publish(); // новый кадр: заполненные списки видны до оверлея
    await tick();
  }
  const before = h.buffer();
  const helpAt = before.find('?')!;
  h.sgr(0, helpAt.col + 1, helpAt.row + 1);
  await tick();
  return { before: before.lines, after: h.buffer().lines };
}

for (const [width, height] of [[120, 40], [80, 24]] as const) {
  test(`справка затирает свой прямоугольник на ${width}×${height}: сквозь неё нет ни одной строки сайдбара`, async () => {
    const filled = await helpFrame(width, height, true);
    const empty = await helpFrame(width, height, false);

    // Фон действительно был: все три списка заполнены до открытия справки.
    assert.ok(filled.before.some((line) => line.includes('▸ Проекты')), 'до справки нет заголовка Проекты');
    assert.ok(filled.before.some((line) => line.includes('Проект 2')), 'до справки нет заполненного списка проектов');
    assert.ok(filled.before.some((line) => line.includes('▸ Недавние')), 'до справки нет заголовка Недавние');
    assert.ok(filled.before.some((line) => line.includes('Личный чат 1')), 'до справки нет заполненного списка чатов');

    // Справка открылась, и её обвязка цела: шапка, верхняя линия, строка статуса, композер.
    assert.ok(filled.after.some((line) => line.includes('Команды:')), 'справка не открылась');
    assert.ok(filled.after[0]!.includes('aih'), 'справка затёрла шапку');
    assert.ok(filled.after[1]!.startsWith('─'), 'справка затёрла верхнюю разделительную линию');
    assert.ok(filled.after[height - 3]!.includes(`${width}×${height}`), 'справка сдвинула строку статуса');
    assert.ok(filled.after[height - 1]!.includes('aih ›'), 'справка затёрла композер');

    // Область оверлея (rows 2…height−4) — одна и та же при заполненном и пустом фоне:
    // оверлей не просвечивает, склейки «список проектовоекты» в нём быть не может.
    assert.deepEqual(
      filled.after.slice(2, height - 3),
      empty.after.slice(2, height - 3),
      'сквозь область справки просвечивает сайдбар',
    );
  });
}

// ── CLI-TUI-13: сверка с живым скриншотом 116×30 (39 проектов, 336 чатов) ──────

/** Кадр сверки: 38 проектов + «Личное» и 336 чатов личного — тот объём, что на снимке.
 * Подстава ни о чём не извещает: новый кадр рисует первый жест (тот же приём, что B2). */
function screenshotFrame(): Harness {
  const h = makeHarness({ width: 116, height: 30 });
  h.catalog.setProjects(Array.from({ length: 38 }, (_unused, i) => ({ id: `p${i + 1}`, name: `Проект ${i + 1}`, count: 3 })));
  // Id'ы с префиксом s- — чтобы не перекрывать дефолтный сид подставы (c1/c10/c20):
  // перекрывшийся id переименовал бы и строку «Недавних», и проверка перестала бы
  // про recent-путь.
  h.catalog.setChats(PERSONAL_SCOPE_KEY, Array.from({ length: 336 }, (_unused, i) => ({
    id: `s${i + 1}`,
    name: `Чат ${String(i + 1).padStart(3, '0')}`,
    updatedAt: '2026-11-29T10:00:00.000Z',
  })));
  h.feed(KEY_SHIFT_TAB);
  return h;
}

test('116×30 с 39 проектами и 336 чатами: заголовки секций со счётчиками в границах сайдбара, справа от него — ни второго заголовка, ни [выбор]', () => {
  const h = screenshotFrame();
  const b = h.buffer();
  // Заголовок — слева над своим списком (col 0), счётчик — у правого края сайдбара (col 31).
  const projectsAt = b.find('▸ Проекты')!;
  assert.equal(projectsAt.col, 0, 'заголовок секции уехал из-под своего списка');
  assert.ok(b.lines[projectsAt.row]!.slice(0, 32).trimEnd().endsWith('38'), 'счётчик проектов не у правого края сайдбара');
  const recentAt = b.find('▸ Недавние')!;
  assert.equal(recentAt.col, 0, 'заголовок «Недавних» уехал из-под своего списка');
  assert.ok(b.find('▸ Чаты'), 'заголовок «Чатов» потерян');
  // Справа от сайдбара нет ни заголовка списка, ни висящего [выбор]: центр не дублирует
  // шапки списков и не держит badge при неоткрытом чате.
  for (let row = 2; row < b.lines.length - 2; row += 1) {
    const outside = b.lines[row]!.slice(32);
    assert.ok(!outside.includes('Проекты'), `строка ${row}: второй «Проекты» справа от сайдбара`);
    assert.ok(!outside.includes('Недавние'), `строка ${row}: вторая «Недавние» справа от сайдбара`);
    assert.ok(!outside.includes('[выбор]'), `строка ${row}: висящий [выбор]`);
  }
});

test('116×30: счётчик «Личного» — реальное число чатов, а центр — стартовое состояние, не чёрная область', () => {
  const h = screenshotFrame();
  const b = h.buffer();
  // «Личное» — первая строка списка проектов; её счётчик — число личных чатов, не 0
  // (дефект adb58346: прежний счётчик искал `project:` и на живом каталоге давал 0).
  const personalAt = findInSidebar(b, '▸  Личное', 32)!;
  assert.ok(b.lines[personalAt.row]!.slice(0, 32).trimEnd().endsWith('336'), 'счётчик «Личного» не показывает реальное число чатов');
  // Центр при неоткрытом чате — start-screen макета: заголовок контекста, строка
  // состояния, строки чатов. Проверка — в границах центра (col ≥ 32): за пределами
  // центра те же слова живут в шапке и в метках списка.
  const center = (needle: string): boolean => b.lines.some((row) => row.slice(32).includes(needle));
  assert.ok(center('Личное'), 'нет заголовка контекста в центре');
  assert.ok(center('Полный список — в панели слева'), 'нет строки состояния в центре');
  assert.ok(center('Чат 001'), 'первого чата в центре нет');
  assert.ok(center('Чат 020'), 'строки центра обрываются раньше границы его области');
  assert.equal(b.find('Чат 021'), null, 'строки центра лезут за границу его области');
});

test('метка проекта в «Недавних» — отдельная колонка у правого края сайдбара, не приклеена к имени', () => {
  const h = screenshotFrame();
  const b = h.buffer();
  const at = findInSidebar(b, 'Чат мастерской', 32)!;
  const row = b.lines[at.row]!.slice(0, 32);
  // Meta — у правого края (col 31), как счётчик своей секции; между именем и меткой —
  // разделитель: приклеенная метка («Сборка сервера AI Home Личное») читалась частью имени.
  assert.ok(row.endsWith('Проект 2'), 'метка проекта не у правого края сайдбара');
  assert.ok(row[row.length - 1 - 'Проект 2'.length] === ' ', 'метка приклеена к имени без разделителя');
});

test('заливка выбранной строки непрерывна: её meta — часть того же ряда, без разрыва и незаписанного зазора', () => {
  const h = makeHarness({ width: 116, height: 30, color: true });
  const raw = h.raw().join('');
  // Тело и meta выбранной строки — один ряд стиля 'selected': между ними нет сброса и
  // нет пробельной ячейки 'default' (прежний зазор рвал заливку: «Мышь в терминале»
  // залит, «Личное» — нет).
  // eslint-disable-next-line no-control-regex
  for (const m of raw.matchAll(/\x1b\[38;5;255m\x1b\[48;5;237m([^\x1b]*)/g)) {
    assert.ok(m[1]!.trimEnd().length > 0, 'ряд заливки пуст');
  }
  // Выбранная recent-строка: имя и его meta — в одном залитом ряду.
  // eslint-disable-next-line no-control-regex
  assert.ok(/\x1b\[38;5;255m\x1b\[48;5;237m▸ {2}Чат мастерской\s+Мастерская/.test(raw), 'заливка рвётся перед meta');
});

test('клик по строке чата в центре — тот же /open, что клик по строке списка', async () => {
  const h = screenshotFrame();
  const at = h.buffer().find('Чат 005')!;
  assert.ok(at.col >= 32, 'строка центра найдена в сайдбаре, а не в центре');
  h.sgr(0, at.col + 1, at.row + 1);
  await tick();
  assert.deepEqual(h.log.commands, [{ name: '/open', args: ['s5'] }], 'клик по строке центра не открыл чат');
});
