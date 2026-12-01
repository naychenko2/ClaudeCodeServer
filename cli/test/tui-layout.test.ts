// TuiLayout (CLI-TUI-6, пороги и обвязка поправлены CLI-TUI-11): точная геометрия
// иде-minimal на терминальных 120/80/40. Тест держит пороги постановки (>=100 → sidebar 32;
// 41…99 → 26; ≤40 → центр + drawer <= min(32, width-4)), обвязку с разделительными
// линиями (header, линия под ней, линия перед нижним блоком, status, композер) и контракт
// одного массива: hit-test проверяет ровно те Rect, что вернул layout. selectedId в layout
// нет — геометрия не хранит выбор.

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

test('layout 120×36: sidebar 32, центр 88, обвязка header/линия/линия/status/composer', () => {
  const regions = layoutRegions({ width: 120, height: 36 });
  assertNoNegative(regions);
  assert.deepEqual(region(regions, 'header'), { id: 'header', x: 0, y: 0, width: 120, height: 1 });
  assert.deepEqual(region(regions, 'ruleTop'), { id: 'ruleTop', x: 0, y: 1, width: 120, height: 1 });
  assert.deepEqual(region(regions, 'sidebar'), { id: 'sidebar', x: 0, y: 2, width: 32, height: 31 });
  assert.deepEqual(region(regions, 'main'), { id: 'main', x: 32, y: 2, width: 88, height: 31 });
  // Линия — последний ряд перед нижним блоком: она отделяет содержимое от статуса и композера.
  assert.deepEqual(region(regions, 'status'), { id: 'status', x: 0, y: 33, width: 120, height: 1 });
  assert.deepEqual(region(regions, 'ruleBottom'), { id: 'ruleBottom', x: 0, y: 34, width: 120, height: 1 });
  assert.deepEqual(region(regions, 'composer'), { id: 'composer', x: 0, y: 35, width: 120, height: 1 });
  assert.ok(!regions.some((r) => r.id === 'drawer'), 'при 120 drawer не нужен');
});

test('layout 80×24: sidebar 26, центр 54', () => {
  const regions = layoutRegions({ width: 80, height: 24 });
  assertNoNegative(regions);
  assert.deepEqual(region(regions, 'sidebar'), { id: 'sidebar', x: 0, y: 2, width: 26, height: 19 });
  assert.deepEqual(region(regions, 'main'), { id: 'main', x: 26, y: 2, width: 54, height: 19 });
  assert.deepEqual(region(regions, 'status'), { id: 'status', x: 0, y: 21, width: 80, height: 1 });
  assert.deepEqual(region(regions, 'ruleBottom'), { id: 'ruleBottom', x: 0, y: 22, width: 80, height: 1 });
  assert.deepEqual(region(regions, 'composer'), { id: 'composer', x: 0, y: 23, width: 80, height: 1 });
  assert.ok(!regions.some((r) => r.id === 'drawer'), 'при 80 drawer не нужен');
});

test('layout 40×24: центр на всю ширину + drawer 32 (min(32, 40-4))', () => {
  const regions = layoutRegions({ width: 40, height: 24 });
  assertNoNegative(regions);
  // 40 колонок — ровно тот размер, на котором эталон показывает шторку ☰, а не сайдбар.
  assert.ok(!regions.some((r) => r.id === 'sidebar'), 'при 40 sidebar нет');
  assert.deepEqual(region(regions, 'main'), { id: 'main', x: 0, y: 2, width: 40, height: 19 });
  assert.deepEqual(region(regions, 'drawer'), { id: 'drawer', x: 0, y: 2, width: 32, height: 19 });
  assert.deepEqual(region(regions, 'status'), { id: 'status', x: 0, y: 21, width: 40, height: 1 });
  assert.deepEqual(region(regions, 'ruleBottom'), { id: 'ruleBottom', x: 0, y: 22, width: 40, height: 1 });
  assert.deepEqual(region(regions, 'composer'), { id: 'composer', x: 0, y: 23, width: 40, height: 1 });
});

test('layout: пороги 40/41 и 99/100 — ровно по постановке', () => {
  // Прежний порог 60 уходил в оверлей там, где эталон ещё держал сайдбар (п.2 сверки).
  assert.ok(layoutRegions({ width: 40, height: 24 }).some((r) => r.id === 'drawer'));
  assert.ok(!layoutRegions({ width: 40, height: 24 }).some((r) => r.id === 'sidebar'));
  assert.equal(region(layoutRegions({ width: 41, height: 24 }), 'sidebar').width, 26);
  assert.equal(region(layoutRegions({ width: 50, height: 24 }), 'sidebar').width, 26);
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
  assert.equal(hitTestRegion(regions, 0, 1)?.id, 'ruleTop');
  assert.equal(hitTestRegion(regions, 10, 10)?.id, 'sidebar');
  assert.equal(hitTestRegion(regions, 31, 32)?.id, 'sidebar');
  assert.equal(hitTestRegion(regions, 32, 2)?.id, 'main');
  assert.equal(hitTestRegion(regions, 119, 32)?.id, 'main');
  assert.equal(hitTestRegion(regions, 60, 33)?.id, 'status');
  assert.equal(hitTestRegion(regions, 60, 34)?.id, 'ruleBottom');
  assert.equal(hitTestRegion(regions, 60, 35)?.id, 'composer');
  assert.equal(hitTestRegion(regions, 120, 10), null);
  assert.equal(hitTestRegion(regions, 0, 36), null);

  // Узкий экран: наложение drawer поверх main — клик берёт верхний (последний в массиве).
  const narrow = layoutRegions({ width: 40, height: 24 });
  assert.equal(hitTestRegion(narrow, 10, 10)?.id, 'drawer');
  assert.equal(hitTestRegion(narrow, 35, 10)?.id, 'main');
});
