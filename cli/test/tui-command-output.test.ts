// Отчётность команд в TUI (доработка CLI-TUI-9: «печать команд ломает кадр»).
// Прямая запись в stdout в alternate screen сдвигает строки терминала мимо кадра:
// diff-кадр рассинхронизируется, панель/статус/композер остаются разъехатыми.
// Теперь отчётность команд — строки ленты (FeedBackedRenderer → presentExternal),
// и их рисует кадр. Тест держит: после команды кадр цел (sidebar/статус/композер на
// своих строках, дублей нет), текст команды виден — в ленте, а не потерян; отказ
// команды — тоже строка ленты. Реального TTY нет: буфер — записи TuiScreen, реестр и
// писатель контекста — настоящие (тот же путь, что ставит runTui).

import test from 'node:test';
import assert from 'node:assert/strict';

import { feedRowsOf, makeHarness, type Harness } from './helpers/tui-harness.ts';

const KEY_ENTER = '\r';

/** Пропустить микротask'ы: команды идут async-путём (тот же, что у REPL). */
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
 * Последовательность живой приёмки (Вера): проект → чат → команда. Выбор — кликом по
 * строке списка (путь мыши), команда — через композер (путь клавиатуры).
 */
async function sequence(width: number, height: number): Promise<Harness> {
  const h = makeHarness({ width, height, realRegistry: true, feedOutput: true });

  const projectAt = h.buffer().find('AI Home')!;
  h.sgr(0, projectAt.col + 1, projectAt.row + 1); // /use p1
  await tick();

  const chatAt = h.buffer().find('Проектный чат')!;
  h.sgr(0, chatAt.col + 1, chatAt.row + 1); // /open c10
  await tick();

  h.feed('/history');
  h.feed(KEY_ENTER); // команда из композера
  await tick();
  return h;
}

for (const [width, height] of [[120, 36], [80, 24]] as const) {
  test(`команды не ломают кадр на ${width}×${height}: панель/статус/композер целы, дублей нет`, async () => {
    const h = await sequence(width, height);
    const b = h.buffer();

    // Структура кадра — на своих местах после всей последовательности.
    assert.ok(b.find('▸ Проекты'), 'после команд нет заголовка Проекты');
    assert.ok(b.find('▸ Чаты'), 'после команд нет заголовка Чаты');
    assert.ok(b.find('aih ›'), 'после команд нет composer');
    // Строка статуса — на своей строке (у Веры «уехала с 39-й на 33-ю»): её метка —
    // размер экрана, он печатается только в status. Ниже неё — разделительная линия,
    // под ней — композер (row height-1).
    const statusAt = b.find(`${width}×${height}`)!;
    assert.equal(statusAt.row, height - 3, 'status не на своей строке');
    assert.ok((b.lines[height - 2] ?? '').startsWith('─'), 'перед композером нет разделительной линии');
    assert.ok((b.lines[height - 1] ?? '').includes('aih ›'), 'композер не на последней строке');

    // Отчётность выбора — ровно один раз на экране (дублей нет).
    assert.equal(occurrences(b, 'Проект выбран'), 1, '«Проект выбран» продублирован');
  });
}

test('текст команды и её отчётность — в ленте кадра, а не потеряны мимо него', async () => {
  const h = await sequence(120, 36);
  const feed = feedRowsOf(h.raw(), 120, 36);
  // Эхо набранной команды и её ответ — строки ленты (тот же слот, что живые сообщения).
  assert.ok(feed.some((line) => line.includes('/history')), 'эхо команды не в ленте');
  assert.ok(feed.some((line) => line.includes('История пуста')), 'отчётность /history не в ленте');
  assert.ok(feed.some((line) => line.includes('Проект выбран')), 'отчётность /use не в ленте');
});

// Доработка b5361b00: повторное открытие того же чата не печатает историю заново.
// Лента принадлежит текущему чату и уже содержит её (снимок первого открытия и
// живой ход); повторный снимок дал бы «История: …» и «· итог: …» рядом с живым
// «Итог: …» того же хода — двойной рассказ. Вариант выбран и описан в
// openThroughLive (commands.ts); здесь его держит реальный путь реестра.
test('повторное открытие того же чата не печатает историю заново: живая лента остаётся', async () => {
  const h = makeHarness({
    width: 120,
    height: 36,
    realRegistry: true,
    feedOutput: true,
    // Открытие по id читает GET чата (runOpen): имя и проект — из подставы, чтобы
    // заголовок открытия и строка списка говорили один и тот же чат.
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
  h.sgr(0, chatAt.col + 1, chatAt.row + 1); // /open c10 — первое открытие: снимок в ленту
  await tick();
  assert.equal(occurrences(h.buffer(), 'История пуста'), 1, 'первое открытие не напечатал историю ровно один раз');

  // Тот же чат второй раз — клик по подсвеченной строке открытого чата (путь вердикта).
  const sameAt = h.buffer().find('▸  Проектный чат')!;
  h.sgr(0, sameAt.col + 1, sameAt.row + 1);
  await tick();

  assert.deepEqual(h.log.opened, ['c10', 'c10'], 'второй клик не дошёл до чата');
  const b = h.buffer();
  assert.equal(occurrences(b, 'История пуста'), 1, 'повторное открытие того же чата напечатал историю заново');
  assert.equal(occurrences(b, 'Проектный чат · c10'), 1, 'повторное открытие продублировал заголовок открытия');
  // Живая лента остаётся: отчётность первого открытия — в кадре и после второго.
  assert.ok(b.find('Напишите первое сообщение'), 'второе открытие сняло ленту первого');
});

test('отказ команды — строка ленты с маркером «!», кадр цел', async () => {
  const h = makeHarness({ width: 120, height: 36, realRegistry: true, feedOutput: true });
  h.feed('/stop'); // /stop в покое недоступен: отказ — строка отказа
  h.feed(KEY_ENTER);
  await tick();

  const feed = feedRowsOf(h.raw(), 120, 36);
  assert.ok(
    feed.some((line) => line.includes('!') && line.includes('недоступна')),
    'отказ команды не в ленте',
  );
  const b = h.buffer();
  assert.ok(b.find('▸ Проекты'), 'отказ команды сломал кадр');
  assert.ok(b.find('aih ›'), 'отказ команды сломал composer');
});

test('отчётность с control-последовательностями не исполняется терминалом: кадр цел', async () => {
  const h = makeHarness({ width: 120, height: 36, realRegistry: true, feedOutput: true });
  h.live.presentExternal({ kind: 'print', text: 'safe\x1b]0;owned\x07text', style: 'plain' });
  await tick();
  const raw = h.raw().join('');
  assert.ok(!raw.includes('\x1b]0;owned'), 'OSC ушёл в stdout мимо кадра');
  assert.ok(h.buffer().find('safetext'), 'текст не в кадре');
  assert.ok(h.buffer().find('▸ Проекты'), 'OSC-текст сломал кадр');
});

// Доработка возврата Веры (CLI-TUI-11): «Показать команды» в пустом чате (start-actions
// образца). Прежнее условие рисовало кнопку только при ОДНОЙ строке ленты — а в реальном
// открытом чате о его пустоте сообщает отчётность открытия, и на стенде кнопки не было.
// Кнопка обязана идти за состоянием «пустой чат» и исчезать, как только состояние кончилось.
test('пустой чат: «Показать команды» видна и кликабельна; после реплики её нет', async () => {
  const h = makeHarness({ width: 120, height: 36, realRegistry: true, feedOutput: true });

  const projectAt = h.buffer().find('AI Home')!;
  h.sgr(0, projectAt.col + 1, projectAt.row + 1); // /use p1
  await tick();
  const chatAt = h.buffer().find('Проектный чат')!;
  h.sgr(0, chatAt.col + 1, chatAt.row + 1); // /open c10: история этого чата — пустая
  await tick();

  const b = h.buffer();
  assert.ok(b.find('История пуста'), 'открытый пустой чат не сказал о себе');
  const buttonAt = b.find('Показать команды');
  assert.notEqual(buttonAt, null, 'в пустом чате нет «Показать команды»');
  // Кнопка — в ленте (main), а не на строках статуса/композера, и кадр от неё цел.
  assert.ok(buttonAt!.row > 0 && buttonAt!.row < 36 - 2, 'кнопка не в ленте');
  assert.ok(b.find('▸ Проекты'), 'кнопка сломала кадр');

  // Клик по ней — тот же вызов, что «?»: список команд текущего состояния.
  h.sgr(0, buttonAt!.col + 1, buttonAt!.row + 1);
  await tick();
  assert.ok(h.buffer().find('Команды:'), 'клик по «Показать команды» не открыл список команд');
  h.esc();
  await tick();

  // Состояние кончилось: лента текущего чата несёт реплику — пустого чата больше нет.
  h.live.presentExternal({ kind: 'print', text: 'Вы: первая реплика', style: 'plain' });
  await tick();
  assert.equal(occurrences(h.buffer(), 'Показать команды'), 0, 'кнопка осталась после первой реплики');
});
