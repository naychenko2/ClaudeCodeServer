// DisplayCells (CLI-TUI-6): общая мера ширины — та, на которую перешли
// context-line и списки команд (REPL-путь terminal/commands.ts, context-line.ts).
// Тест держит контракт: кириллица 1, combining 0, CJK/emoji 2, ZWJ-сцепки считаются
// как одно целое, половина surrogate pair не появляется никогда.

import assert from 'node:assert/strict';
import test from 'node:test';

import { cellWidth, fitLine, graphemes, splitAtCells, truncateToCells } from '../src/tui/cells.ts';

test('cells: кириллица и ASCII — по одной ячейке', () => {
  assert.equal(cellWidth('привет'), 6);
  assert.equal(cellWidth('hello'), 5);
  assert.equal(cellWidth(''), 0);
});

test('cells: CJK и emoji — две ячейки', () => {
  assert.equal(cellWidth('你好'), 4);
  assert.equal(cellWidth('🎨'), 2);
  assert.equal(cellWidth('한글'), 4);
});

test('cells: combining и ZWJ своей ячейки не занимают', () => {
  assert.equal(cellWidth('é'), 1);
  assert.equal(cellWidth('é'), 1); // base + combining acute — одна ячейка
  assert.equal(cellWidth('‍'), 0);
  // 👩‍💻: две wide-графемы через ZWJ — 4 ячейки, одна цепка.
  assert.equal(cellWidth('👩‍💻'), 4);
});

test('cells: графемные кластеры — base с прилипшими продолжениями', () => {
  const clusters = graphemes('👩‍💻é你好');
  assert.deepEqual(clusters.map((c) => c.width), [2, 2, 1, 2, 2]);
  // Кластер никогда не начинается с combining/ZWJ.
  for (const cluster of clusters) {
    assert.notEqual(cluster.text.charCodeAt(0), 0x200D);
    assert.ok(cluster.text.charCodeAt(0) < 0x0300 || cluster.text.charCodeAt(0) > 0x036f);
  }
  assert.equal(clusters.map((c) => c.text).join(''), '👩‍💻é你好');
});

test('cells: truncate не рвёт surrogate pair и добавляет «…»', () => {
  // wide не влезает в остаток одной ячейки — он выпадает целиком, строка ≤ max.
  const cut = truncateToCells('a🎨b', 3);
  assert.ok(cellWidth(cut) <= 3);
  assert.ok(cut.endsWith('…'));
  const kept = truncateToCells('🎨ab', 4);
  assert.ok(kept.includes('🎨')); // emoji целиком или никак
  assert.ok(cellWidth(kept) <= 4);
  assert.equal(truncateToCells('абвгд', 3), 'аб…');
  assert.equal(truncateToCells('аб', 5), 'аб');
  // Существующий контракт: max < 2 — одна «…» (пустая строка ничего не сказала бы);
  // отрицательный max — пусто.
  assert.equal(truncateToCells('abc', 1), '…');
  assert.equal(truncateToCells('abc', 0), '…');
  assert.equal(truncateToCells('abc', -1), '');
});

test('cells: splitAtCells не режет кластер пополам', () => {
  // e+combining: граница на 1 ячейке забирает кластер целиком.
  const accented = splitAtCells('éx', 1);
  assert.equal(accented.head, 'é');
  assert.equal(accented.tail, 'x');

  const emoji = splitAtCells('🎨ab', 3);
  assert.equal(emoji.head, '🎨a');
  assert.equal(emoji.tail, 'b');

  const tooWide = splitAtCells('你好', 1);
  assert.equal(tooWide.head, '');
  assert.equal(tooWide.tail, '你好');

  // head+tail сохраняет текст целиком — разрез ничего не теряет.
  const whole = splitAtCells('👩‍💻мир', 3);
  assert.equal(whole.head + whole.tail, '👩‍💻мир');
});

test('cells: fitLine занимает ровно width ячеек', () => {
  assert.equal(cellWidth(fitLine('аб', 5)), 5);
  assert.equal(fitLine('аб', 5), 'аб   ');
  assert.equal(cellWidth(fitLine('你好世界', 5)), 5); // обрезка с «…» по ячейкам
  assert.equal(fitLine('abc', 0), '');
});
