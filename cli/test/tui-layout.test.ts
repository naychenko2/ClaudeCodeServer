// TuiLayout (CLI-TUI-6): точная геометрия иде-minimal на терминальных 120/80/40.
// Тест держит пороги постановки (>=100 → sidebar 32; 60…99 → 26; <60 → центр +
// drawer <= min(32, width-4)) и контракт одного массива: hit-test проверяет ровно
// те Rect, что вернул layout. selectedId в layout нет — геометрия не хранит выбор.

import assert from 'node:assert/strict';
import test from 'node:test';

import { hitTestRegion, layoutRegions, type Rect } from '../src/tui/layout.ts';

function region(regions: readonly Rect[], id: string): Rect {
  const found = regions.find((r) => r.id === id);
  assert.ok(found, `область ${id} отсутствует в layout`);
  return found;
}

function assertNoNegative(regions: readonly Rect[]): void {
  for (const r of regions) {
    assert.ok(r.width >= 0, `${r.id}: отрицательная ширина ${r.width}`);
    assert.ok(r.height >= 0, `${r.id}: отрицательная высота ${r.height}`);
  }
}

test('layout 120×36: sidebar 32, центр 88, обвязка header/status/composer', () => {
  const regions = layoutRegions({ width: 120, height: 36 });
  assertNoNegative(regions);
  assert.deepEqual(region(regions, 'header'), { id: 'header', x: 0, y: 0, width: 120, height: 1 });
  assert.deepEqual(region(regions, 'sidebar'), { id: 'sidebar', x: 0, y: 1, width: 32, height: 33 });
  assert.deepEqual(region(regions, 'main'), { id: 'main', x: 32, y: 1, width: 88, height: 33 });
  assert.deepEqual(region(regions, 'status'), { id: 'status', x: 0, y: 34, width: 120, height: 1 });
  assert.deepEqual(region(regions, 'composer'), { id: 'composer', x: 0, y: 35, width: 120, height: 1 });
  assert.ok(!regions.some((r) => r.id === 'drawer'), 'при 120 drawer не нужен');
});

test('layout 80×24: sidebar 26, центр 54', () => {
  const regions = layoutRegions({ width: 80, height: 24 });
  assertNoNegative(regions);
  assert.deepEqual(region(regions, 'sidebar'), { id: 'sidebar', x: 0, y: 1, width: 26, height: 21 });
  assert.deepEqual(region(regions, 'main'), { id: 'main', x: 26, y: 1, width: 54, height: 21 });
  assert.deepEqual(region(regions, 'status'), { id: 'status', x: 0, y: 22, width: 80, height: 1 });
  assert.deepEqual(region(regions, 'composer'), { id: 'composer', x: 0, y: 23, width: 80, height: 1 });
  assert.ok(!regions.some((r) => r.id === 'drawer'), 'при 80 drawer не нужен');
});

test('layout 40×24: центр на всю ширину + drawer 32 (min(32, 40-4))', () => {
  const regions = layoutRegions({ width: 40, height: 24 });
  assertNoNegative(regions);
  assert.ok(!regions.some((r) => r.id === 'sidebar'), 'при 40 sidebar нет');
  assert.deepEqual(region(regions, 'main'), { id: 'main', x: 0, y: 1, width: 40, height: 21 });
  assert.deepEqual(region(regions, 'drawer'), { id: 'drawer', x: 0, y: 1, width: 32, height: 21 });
  assert.deepEqual(region(regions, 'status'), { id: 'status', x: 0, y: 22, width: 40, height: 1 });
  assert.deepEqual(region(regions, 'composer'), { id: 'composer', x: 0, y: 23, width: 40, height: 1 });
});

test('layout: пороги 59/60 и 99/100 — ровно по постановке', () => {
  assert.ok(layoutRegions({ width: 59, height: 24 }).some((r) => r.id === 'drawer'));
  assert.equal(region(layoutRegions({ width: 60, height: 24 }), 'sidebar').width, 26);
  assert.equal(region(layoutRegions({ width: 99, height: 24 }), 'sidebar').width, 26);
  assert.equal(region(layoutRegions({ width: 100, height: 24 }), 'sidebar').width, 32);
  // drawer никогда не шире min(32, width-4).
  for (const width of [5, 10, 36, 39]) {
    const drawer = region(layoutRegions({ width, height: 24 }), 'drawer');
    assert.equal(drawer.width, Math.min(32, width - 4));
  }
});

test('layout: минимальные размеры не дают отрицательных Rect', () => {
  for (const size of [{ width: 4, height: 24 }, { width: 1, height: 3 }, { width: 0, height: 0 }, { width: 120, height: 2 }]) {
    const regions = layoutRegions(size);
    assertNoNegative(regions);
    for (const r of regions) {
      assert.ok(r.x >= 0 && r.y >= 0);
      // Всё, что nonzero, умещается в экран.
      if (r.width > 0 && r.height > 0) {
        assert.ok(r.x + r.width <= size.width, `${r.id}: выходит за правый край`);
        assert.ok(r.y + r.height <= size.height, `${r.id}: выходит за нижний край`);
      }
    }
  }
});

test('layout hit-test: тот же массив, что получили компоненты', () => {
  const regions = layoutRegions({ width: 120, height: 36 });
  assert.equal(hitTestRegion(regions, 0, 0)?.id, 'header');
  assert.equal(hitTestRegion(regions, 10, 10)?.id, 'sidebar');
  assert.equal(hitTestRegion(regions, 31, 33)?.id, 'sidebar');
  assert.equal(hitTestRegion(regions, 32, 1)?.id, 'main');
  assert.equal(hitTestRegion(regions, 119, 33)?.id, 'main');
  assert.equal(hitTestRegion(regions, 60, 34)?.id, 'status');
  assert.equal(hitTestRegion(regions, 60, 35)?.id, 'composer');
  assert.equal(hitTestRegion(regions, 120, 10), null);
  assert.equal(hitTestRegion(regions, 0, 36), null);

  // Узкий экран: наложение drawer поверх main — клик берёт верхний (последний в массиве).
  const narrow = layoutRegions({ width: 40, height: 24 });
  assert.equal(hitTestRegion(narrow, 10, 10)?.id, 'drawer');
  assert.equal(hitTestRegion(narrow, 35, 10)?.id, 'main');
});
