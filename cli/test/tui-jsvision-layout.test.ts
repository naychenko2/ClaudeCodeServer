// Политика формы B (CLI-TUI-17): 120×40 и 80×24 — SplitView с навигатором, 50×24 —
// рабочая вкладка во всю ширину и Dialog'ы. Тесты — по чистой функции, без дерева
// контролов: форма и параметры, а не рендер.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  NAV_WIDTH_MEDIUM,
  NAV_WIDTH_WIDE,
  SPLIT_MIN_WIDTH,
  jvScreenShape,
} from '../src/tui/jsvision/layout.ts';

test('120×40: split, навигатор 32; сумма весов равна ширине экрана', () => {
  const shape = jvScreenShape({ width: 120, height: 40 });
  assert.equal(shape.mode, 'split');
  assert.equal(shape.navWidth, NAV_WIDTH_WIDE);
  assert.equal(shape.splitWeights[0] + 1 + shape.splitWeights[1], 120, 'навигатор + разделитель + рабочая должны давать ровно 120');
});

test('80×24: split, навигатор 26 (тот же порог узкого сайдбара)', () => {
  const shape = jvScreenShape({ width: 80, height: 24 });
  assert.equal(shape.mode, 'split');
  assert.equal(shape.navWidth, NAV_WIDTH_MEDIUM);
  assert.equal(shape.splitWeights[0] + 1 + shape.splitWeights[1], 80);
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

test('порог ширины навигатора: 99 — 26, 100 — 32', () => {
  assert.equal(jvScreenShape({ width: 99, height: 24 }).navWidth, NAV_WIDTH_MEDIUM);
  assert.equal(jvScreenShape({ width: 100, height: 24 }).navWidth, NAV_WIDTH_WIDE);
});
