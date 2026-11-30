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

  const projectAt = h.buffer().find('AI Home 2')!;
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
    // размер экрана, он печатается только в status.
    const statusAt = b.find(`${width}×${height}`)!;
    assert.equal(statusAt.row, height - 2, 'status не на своей строке');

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
