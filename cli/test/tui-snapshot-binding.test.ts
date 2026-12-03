// SnapshotBinding (CLI-TUI-15): единственное место, где снимник входит в экран,
// и единственный revision-guard экрана. Тесты — без кадров: проверяется
// принятое состояние и число вызовов, а не то, как оно нарисовано.

import test from 'node:test';
import assert from 'node:assert/strict';

import type { SessionSnapshot } from '../src/session/snapshot.ts';
import { SnapshotBinding } from '../src/tui/snapshot-binding.ts';
import { FakeLive, type CallLog } from './helpers/jsvision-harness.ts';

type Fixture = {
  binding: SnapshotBinding;
  live: FakeLive;
  received: SessionSnapshot[];
};

function makeFixture(): Fixture {
  const log: CallLog = {
    commands: [], sends: [], interrupts: 0, permissionAnswers: [], opened: [], sent: [],
    deniedOnEof: 0, closed: 0, setProject: [], requests: [],
  };
  const live = new FakeLive(log);
  const received: SessionSnapshot[] = [];
  const binding = new SnapshotBinding({ live, onSnapshot: (snapshot) => { received.push(snapshot); } });
  return { binding, live, received };
}

test('снимник после subscribe: принят в current и дошёл до владельца ровно один раз', () => {
  const f = makeFixture();
  f.binding.subscribe();
  f.live.publish({ sessionId: 'c1', feed: [{ kind: 'print', text: 'СВЕЖИЙ', style: 'plain' }] });
  assert.equal(f.binding.snapshot().sessionId, 'c1');
  assert.equal(f.received.length, 1);
  assert.equal(f.received[0]!.sessionId, 'c1');
});

test('поздний снимник с меньшей revision для того же чата не меняет current и не зовёт владельца', () => {
  const f = makeFixture();
  f.binding.subscribe();
  f.live.publish({ sessionId: 'c1' });
  f.live.publish({ sessionId: 'c1', feed: [{ kind: 'print', text: 'НОВЫЙ', style: 'plain' }] }); // revision выше
  assert.equal(f.binding.snapshot().feed.length, 1, 'свежий снимник не применён');
  f.live.publishStale(); // кадр старого поколения (revision ниже принятого)
  assert.equal(f.binding.snapshot().feed.length, 1, 'старый revision изменил снимок');
  assert.notEqual(f.binding.snapshot().sessionId, 'чужой-старый', 'старый чат вошёл в current');
  assert.equal(f.received.length, 2, 'владелец позван и на старом снимнике');
});

test('без подписки снимники не приходят; subscribe идемпотентен: второй не даёт второго слушателя', () => {
  const f = makeFixture();
  f.live.publish({ sessionId: 'c1' });
  assert.equal(f.received.length, 0, 'без subscribe владелец позван');
  assert.equal(f.binding.snapshot().sessionId, null, 'текущий снимник не читается без подписки');

  const off1 = f.binding.subscribe();
  const off2 = f.binding.subscribe();
  assert.equal(off1, off2, 'второй subscribe вернул не существующую отписку');
  f.live.publish({ sessionId: 'c2' });
  assert.equal(f.received.length, 1, 'двойная подписка дала двойной вызов');
});

test('unsubscribeNow отписывает один раз: поздние publish не доходят; повторный — без эффекта', () => {
  const f = makeFixture();
  const off = f.binding.subscribe();
  f.live.publish({ sessionId: 'c1' });
  assert.equal(f.received.length, 1);
  f.binding.unsubscribeNow();
  off(); // повторная отписка самой функции
  f.live.publish({ sessionId: 'c2' });
  assert.equal(f.received.length, 1, 'после отписки снимник дошёл до владельца');
  assert.equal(f.binding.snapshot().sessionId, 'c1', 'отписка сбросила принянный снимник');
  f.binding.unsubscribeNow(); // повторный вызов идемпотентен
});

test('CLI-W4-ACTIVITY: новый кадр заменяет шаг целиком, поздний кадр не возвращает старый путь', () => {
  const f = makeFixture();
  f.binding.subscribe();
  f.live.publish({ sessionId: 'c1', activity: { phase: 'tool', toolName: 'Read', toolPath: 'cli/README.md' } });
  const withPath = f.live.snapshot();
  assert.deepEqual(f.binding.snapshot().activity, { phase: 'tool', toolName: 'Read', toolPath: 'cli/README.md' }, 'binding потерял путь текущего вызова');

  // Новый вызов без пути: current заменяется целиком — старого пути в нём нет.
  f.live.publish({ sessionId: 'c1', activity: { phase: 'tool', toolName: 'Read' } });
  assert.deepEqual(f.binding.snapshot().activity, { phase: 'tool', toolName: 'Read' }, 'старый путь перешёл в новый вызов');

  // Поздний кадр того же чата с прежним путём: revision-guard его не пропускает.
  f.live.publishLate(withPath);
  assert.deepEqual(f.binding.snapshot().activity, { phase: 'tool', toolName: 'Read' }, 'поздний кадр вернул старый путь');
});

test('начальный current — снимник live на момент создания: первый кадр не пустой', () => {
  const log: CallLog = {
    commands: [], sends: [], interrupts: 0, permissionAnswers: [], opened: [], sent: [],
    deniedOnEof: 0, closed: 0, setProject: [], requests: [],
  };
  const live = new FakeLive(log);
  live.publish({ sessionId: 'c1', feed: [{ kind: 'print', text: 'ДО СТАРТА', style: 'plain' }] });
  const binding = new SnapshotBinding({ live, onSnapshot: () => {} });
  assert.equal(binding.snapshot().sessionId, 'c1', 'binding не взял текущий снимник при создании');
});
