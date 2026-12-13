import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { buildModules } from './build-modules.mjs';

const expected = ['notes', 'spend', 'image-editor', 'audio-editor', 'video-editor', 'architecture'];
for (const jobs of [1, 2, 3]) {
  test(`Все модули ровно по одному разу, параллелизм ${jobs}`, async () => {
    let active = 0;
    let peak = 0;
    const done = [];
    await buildModules(async name => {
      peak = Math.max(peak, ++active);
      await setImmediate();
      done.push(name);
      active--;
    }, jobs);
    assert.deepEqual(done.sort(), [...expected].sort());
    assert.equal(peak, jobs);
    assert.equal(active, 0);
  });
}

test('При ошибке ждём соседей, но не начинаем новые модули', async () => {
  const done = [];
  await assert.rejects(buildModules(async name => {
    if (name === 'notes') throw new Error('сбой notes');
    await setImmediate();
    done.push(name);
  }, 3), /сбой notes/);
  assert.deepEqual(done, ['spend', 'image-editor']);
});

test('Случайно снять потолок или пропустить сборку нельзя', async () => {
  for (const jobs of [0, 4, NaN]) await assert.rejects(buildModules(assert.fail, jobs), /CCS_MODULE_JOBS/);
});
