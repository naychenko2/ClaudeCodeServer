// Политика формы B (CLI-TUI-17) по образцу «Синяя классика» (CLI-W4): 120×40 и 80×24 —
// SplitView с навигатором слева (29/26 колонок, как в w4-borland.html), окно отставлено
// на ячейку — в этом зазоре крапинка; 40×24 — рабочая вкладка во всю ширину (отступа и
// крапинки нет) и Dialog'ы 38 ячеек. Тесты — по чистой функции, без дерева контролов:
// форма и параметры, а не рендер. Значения — ровно числа образца (wide 120 → 29/54,
// medium 80 → 26/48, narrow 40 → 38), не имена констант.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  NAV_WIDTH_MEDIUM,
  NAV_WIDTH_WIDE,
  SPLIT_MIN_WIDTH,
  jvScreenShape,
} from '../src/tui/jsvision/layout.ts';

test('120×40: split, навигатор 29 (образец wide); сумма весов равна ширине экрана', () => {
  const shape = jvScreenShape({ width: 120, height: 40 });
  assert.equal(shape.mode, 'split');
  assert.equal(shape.navWidth, 29, 'навигатор образца на 120 — 29 колонок');
  assert.equal(shape.splitWeights[0] + 1 + shape.splitWeights[1], 120, 'навигатор + разделитель + рабочая должны давать ровно 120');
});

test('80×24: split, навигатор 26 (образец medium); окно с отступом 1 под крапинку', () => {
  const shape = jvScreenShape({ width: 80, height: 24 });
  assert.equal(shape.mode, 'split');
  assert.equal(shape.navWidth, 26, 'навигатор образца на 80 — 26 колонок');
  assert.equal(shape.splitWeights[0] + 1 + shape.splitWeights[1], 80);
  assert.equal(shape.windowInset, 1, 'на 80 окно отставлено на ячейку — в зазоре крапинка (рамка образца x=1)');
});

test('40×24: compact — ни панели, ни отступа (нет ни тени, ни крапинки); Alt+1 Dialog 38 ячеек', () => {
  const shape = jvScreenShape({ width: 40, height: 24 });
  assert.equal(shape.mode, 'compact');
  assert.equal(shape.navWidth, 0);
  assert.equal(shape.windowInset, 0, 'на 40 окно во всю ширину: крапинки нет (образец narrow: rail=0)');
  // «При 40×24 в макете диалог 38 ячеек» — и все строки кадра не выходят за 40.
  for (const [name, d] of Object.entries({
    dialog: shape.dialog, permissionDialog: shape.permissionDialog,
    settingsDialog: shape.settingsDialog, pickerDialog: shape.pickerDialog,
  })) {
    assert.equal(d.width, 38, `${name}: ширина диалога на 40 — 38 (образец narrow)`);
    assert.ok(d.height <= 24, `${name}: диалог не умещается по высоте`);
  }
});

test('размеры диалогов по образцу: 120 → 54, 80 → 48; высота — на 10 ниже экрана', () => {
  const wide = jvScreenShape({ width: 120, height: 40 });
  const medium = jvScreenShape({ width: 80, height: 24 });
  assert.equal(wide.dialog.width, 54, 'диалог образца на 120 — 54');
  assert.equal(wide.settingsDialog.height, 11, 'settings на 120×40 — 11 строк (образец)');
  assert.equal(wide.pickerDialog.height, 14, 'picker на 120×40 — 14 строк (образец)');
  assert.equal(wide.permissionDialog.height, 10, 'permission на 120×40 — 10 строк (образец)');
  assert.equal(medium.dialog.width, 48, 'диалог образца на 80 — 48');
  assert.equal(medium.settingsDialog.height, 11, 'settings на 80×24 — 11 строк (образец)');
  assert.equal(medium.pickerDialog.height, 14, 'picker на 80×24 — 14 строк (образец)');
  assert.equal(medium.permissionDialog.height, 10, 'permission на 80×24 — 10 строк (образец)');
  assert.equal(medium.dialog.height, 14, 'общая модалка на 80×24 — 14 (10 ниже экрана)');
});

test('50×24: compact — SplitView нет; Dialog-и умещаются в экран', () => {
  const shape = jvScreenShape({ width: 50, height: 24 });
  assert.equal(shape.mode, 'compact');
  assert.equal(shape.navWidth, 0);
  assert.ok(shape.dialog.width <= 50 && shape.dialog.height <= 24, 'Dialog навигатора не должен выходить за кадр');
  assert.ok(shape.permissionDialog.width <= 50 && shape.permissionDialog.height <= 24);
});

test('порог split: 59 — compact, 60 — split с навигатором 26', () => {
  assert.equal(jvScreenShape({ width: SPLIT_MIN_WIDTH - 1, height: 24 }).mode, 'compact');
  const shape = jvScreenShape({ width: SPLIT_MIN_WIDTH, height: 24 });
  assert.equal(shape.mode, 'split');
  assert.equal(shape.navWidth, NAV_WIDTH_MEDIUM);
});

test('порог ширины навигатора: 99 — 26, 100 — 29', () => {
  assert.equal(jvScreenShape({ width: 99, height: 24 }).navWidth, NAV_WIDTH_MEDIUM);
  assert.equal(jvScreenShape({ width: 100, height: 24 }).navWidth, NAV_WIDTH_WIDE);
});
