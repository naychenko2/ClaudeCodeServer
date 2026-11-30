// TuiFrame (CLI-TUI-6): кадр как сетка ячеек и его diff. Тест держит: CJK/emoji/ZWJ
// занимают расчётные display cells; server-ESC/OSC не попадают в логические ячейки
// (sanitize — единственный вход в кадр); первый кадр и смена размера — full;
// точечная правка — один run от первой differing ячейки.

import assert from 'node:assert/strict';
import test from 'node:test';

import { cellWidth } from '../src/tui/cells.ts';
import { diffFrames, FrameBuffer } from '../src/tui/frame.ts';
import { sanitizeForTerminal } from '../src/terminal/renderer.ts';

function textOf(frame: { rows: { ch: string }[][] }, row: number): string {
  return (frame.rows[row] ?? []).map((cell) => cell.ch).join('');
}

test('frame: paintText рисует по ячейкам, wide-символ занимает две', () => {
  const buffer = new FrameBuffer(10, 1);
  buffer.paintText({ id: 'main', x: 0, y: 0, width: 10, height: 1 }, '你好');
  const frame = buffer.snapshot();
  assert.equal(textOf(frame, 0), '你好      '); // 2+2 wide + 6 пробелов
  assert.equal(frame.rows[0]![1]!.width, 0); // продолжение wide-символа — пустая ячейка
  assert.equal(frame.rows[0]![3]!.ch, ''); // продолжение второго wide-символа
  assert.equal(frame.rows[0]![4]!.ch, ' '); // следующая после wide — чистая
});

test('frame: правый край Rect обрезает по ячейкам, не по code unit', () => {
  const buffer = new FrameBuffer(4, 1);
  buffer.paintText({ id: 'main', x: 0, y: 0, width: 4, height: 1 }, '🎨abcd');
  const line = textOf(buffer.snapshot(), 0);
  assert.equal(cellWidth(line), 4);
  assert.ok(line.includes('🎨')); // emoji целиком или ничего
  assert.ok(line.endsWith('…'));
});

test('frame: ESC/OSC из ответа сервера не занимают ячеек (sanitize — вход в кадр)', () => {
  const serverText = 'привет\x1b]0;заголовок\x07\x1b[31mкрасный\x1b[0m';
  const clean = sanitizeForTerminal(serverText);
  assert.ok(!clean.includes('\x1b'));
  const buffer = new FrameBuffer(20, 1);
  buffer.paintText({ id: 'main', x: 0, y: 0, width: 20, height: 1 }, clean);
  const line = textOf(buffer.snapshot(), 0);
  assert.equal(line.trimEnd(), 'приветкрасный');
  assert.ok(!line.includes('\x1b')); // управляющих в кадре нет никогда
});

test('frame: первый кадр — full, все строки включая пробельные', () => {
  const buffer = new FrameBuffer(8, 2);
  buffer.paintText({ id: 'main', x: 0, y: 0, width: 8, height: 1 }, 'кадр');
  const diff = diffFrames(null, buffer.snapshot());
  assert.equal(diff.full, true);
  // Пробельная строка — запись затирания, а не пропуск: full-кадр случается и после
  // resize, когда на экране старое содержимое (доработка CLI-TUI-9: «мусор не затирается
  // даже на resize»). На первом кадре лишние пробелы безвредны — экран чист.
  assert.deepEqual(diff.writes, [
    { row: 0, col: 0, text: 'кадр    ' },
    { row: 1, col: 0, text: '        ' },
  ]);
});

test('frame: точечная правка — один run от первой differing ячейки до конца строки', () => {
  const buffer = new FrameBuffer(10, 2);
  buffer.paintText({ id: 'main', x: 0, y: 0, width: 10, height: 1 }, 'абвгд');
  const previous = buffer.snapshot();
  buffer.paintText({ id: 'main', x: 2, y: 0, width: 10, height: 1 }, 'XX');
  const diff = diffFrames(previous, buffer.snapshot());
  assert.equal(diff.full, false);
  assert.deepEqual(diff.writes, [{ row: 0, col: 2, text: 'XXд     ' }]);
  // вторая строка не изменилась — записей нет.
  assert.ok(!diff.writes.some((w) => w.row === 1));
});

test('frame: укорочение/очистка строки до пробелов даёт запись-затирание', () => {
  const previous = new FrameBuffer(10, 1);
  previous.paintText({ id: 'main', x: 0, y: 0, width: 10, height: 1 }, 'абвгд');
  // Укорочение «абвгд» → «аб»: хвост строки стал пробелами — diff обязан затереть
  // старый «вгд», иначе он останется на экране до ближайшего resize.
  const shortened = new FrameBuffer(10, 1);
  shortened.paintText({ id: 'main', x: 0, y: 0, width: 10, height: 1 }, 'аб');
  const diff = diffFrames(previous.snapshot(), shortened.snapshot());
  assert.equal(diff.full, false);
  assert.deepEqual(diff.writes, [{ row: 0, col: 2, text: '        ' }]);
  // Полная очистка строки: весь ряд — пробелы, затирание от первой ячейки.
  const cleared = new FrameBuffer(10, 1);
  const clearDiff = diffFrames(previous.snapshot(), cleared.snapshot());
  assert.equal(clearDiff.full, false);
  assert.deepEqual(clearDiff.writes, [{ row: 0, col: 0, text: '          ' }]);
});

test('frame: правка wide-символа на пробел затерает обе его ячейки', () => {
  const buffer = new FrameBuffer(6, 1);
  buffer.paintText({ id: 'main', x: 0, y: 0, width: 6, height: 1 }, 'x你好y');
  const previous = buffer.snapshot();
  const cleared = new FrameBuffer(6, 1);
  cleared.paintText({ id: 'main', x: 0, y: 0, width: 6, height: 1 }, 'x  y');
  const diff = diffFrames(previous, cleared.snapshot());
  assert.equal(diff.writes.length, 1);
  const write = diff.writes[0]!;
  assert.equal(write.col, 1); // с первой differing ячейки — до конца строки
  assert.equal(textOf(cleared.snapshot(), 0), 'x  y  ');
});

test('frame: смена размера делает кадр несравнимым (full)', () => {
  const small = new FrameBuffer(4, 1);
  small.paintText({ id: 'main', x: 0, y: 0, width: 4, height: 1 }, 'abc');
  const big = new FrameBuffer(8, 1);
  big.paintText({ id: 'main', x: 0, y: 0, width: 8, height: 1 }, 'abc');
  const diff = diffFrames(small.snapshot(), big.snapshot());
  assert.equal(diff.full, true);
});

test('frame: ZWJ-цепка занимает расчётные ячейки и остаётся одним кластером', () => {
  const buffer = new FrameBuffer(4, 1);
  buffer.paintText({ id: 'main', x: 0, y: 0, width: 4, height: 1 }, '👩‍💻');
  const frame = buffer.snapshot();
  // ZWJ прилипает к base: 👩‍ — одна графема ширины 2, 💻 — следующая.
  assert.equal(frame.rows[0]![0]!.ch, '👩‍');
  assert.equal(frame.rows[0]![0]!.width, 2);
  assert.equal(frame.rows[0]![1]!.ch, ''); // продолжение первой wide-графемы
  assert.equal(frame.rows[0]![2]!.ch, '💻');
  assert.equal(frame.rows[0]![2]!.width, 2);
  assert.equal(textOf(frame, 0), '👩‍💻'); // строка читается обратно целой цепкой
});
