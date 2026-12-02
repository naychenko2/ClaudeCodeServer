// FeedView (CLI-TUI-16): два контракта санитизации, ширина/CJK/эмодзи и wheel→parent.
// Стенд headless, как в прототипе: настоящий EventLoop на фальшивых потоках, кадр
// читается через loop.renderRoot.buffer().

import test from 'node:test';
import assert from 'node:assert/strict';

import { resolveCapabilities, type ScreenBuffer } from '@jsvision/core';
import { at, createEventLoop, Group, signal, stringWidth } from '@jsvision/ui';

import type { StoredMessage } from '../src/protocol/storedMessages.ts';
import { createFeedScroller, feedRowText, feedRows } from '../src/tui/jsvision/feed-view.ts';
import type { FeedLine, SessionSnapshot } from '../src/session/snapshot.ts';
import { makeJvHarness } from './helpers/jsvision-harness.ts';

const caps = resolveCapabilities({ env: {}, platform: 'linux' }).profile;

function snapshotOf(feed: FeedLine[], extra: Partial<SessionSnapshot> = {}): SessionSnapshot {
  return {
    sessionId: 's1', revision: 1, epoch: 1, feed,
    streaming: false, streamTail: '', pending: [], permissionCount: 0, permission: null,
    model: null, mode: null, personaId: null, activity: null,
    ...extra,
  };
}

function rowsToText(buffer: ScreenBuffer): string[] {
  return buffer.rows().map((row) => {
    let s = '';
    for (const c of row) if (c.width !== 0) s += c.char;
    return s;
  });
}

function stand(width: number, height: number, snapshot: SessionSnapshot) {
  const snap = signal(snapshot);
  const scroller = createFeedScroller(snap);
  const root = new Group();
  root.add(at(scroller, 0, 0, width, height));
  const loop = createEventLoop({ width, height }, { caps });
  loop.mount(root);
  return { loop, scroller, snap, frame: (): string[] => rowsToText(loop.renderRoot.buffer()) };
}

test('строка ленты не оставляет OSC/CSI-мусора в кадре: report.txt, а не report]0;owned.txt', () => {
  const s = snapshotOf([
    { kind: 'print', text: 'report\x1b]0;owned\x07.txt', style: 'plain' },
    { kind: 'print', text: 'warn \x1b[31mred\x1b[0m', style: 'plain' },
  ]);
  const frame = stand(40, 10, s).frame().join('\n');
  assert.ok(frame.includes('report.txt'), `report.txt не в кадре: ${JSON.stringify(frame)}`);
  assert.ok(frame.includes('warn red'), `«warn red» не в кадре: ${JSON.stringify(frame)}`);
  assert.ok(!frame.includes(']0;owned'), 'виден остаток OSC');
  assert.ok(!frame.includes('[31m'), 'виден остаток CSI — наш sanitize не вызван');
  assert.ok(!frame.includes('\x1b'), 'в кадре остался ESC');
});

test('оставшиеся C1 снимает библиотечный буфер: до кадра они не доходят', () => {
  // sanitizeForTerminal C1 не трогает (это не наш инвариант) — буфер дописывает чистку.
  const s = snapshotOf([{ kind: 'print', text: 'a\u0085b\u009fc', style: 'plain' }]);
  const frame = stand(40, 10, s).frame().join('\n');
  assert.ok(!frame.includes('\u0085'), 'NEL дошёл до кадра');
  assert.ok(!frame.includes('\u009f'), 'APC дошёл до кадра');
  assert.ok(frame.includes('abc'), 'текст вокруг C1 должен остаться');
});

test('51 строка длинного текста/CJK/эмодзи при ширине 40: max ширина ровно 40, всё перенесено', () => {
  const feed: FeedLine[] = [];
  for (let i = 0; i < 51; i += 1) {
    const text = i % 3 === 0
      ? 'многобуквенноесловобезпробелов'.repeat(6) // длинная без пробелов
      : i % 3 === 1
        ? '全角テスト漢字テスト'.repeat(6) // CJK: ширина 2 за глиф
        : '🙂🚀'.repeat(40); // эмодзи
    feed.push({ kind: 'print', text, style: 'plain' });
  }
  const rows = feedRows(snapshotOf(feed), 40);
  const widths = rows.map((row) => stringWidth(feedRowText(row)));
  const max = Math.max(...widths);
  assert.ok(max === 40, `max ширина ${max} — должна быть ровно 40`);
  assert.ok(widths.every((w) => w <= 40), 'есть строка шире области');
  assert.ok(rows.length > 51, 'длинные строки не перенесены');
  assert.ok(rows.some((row) => feedRowText(row).includes('全角テスト')), 'CJK потерян');
});

test('колесо прокручивает ленту: без передачи события родителю delta не двигается', () => {
  const feed: FeedLine[] = [];
  for (let i = 0; i < 51; i += 1) feed.push({ kind: 'print', text: `строка ${i + 1}`, style: 'plain' });
  const st = stand(40, 10, snapshotOf(feed));
  const before = st.frame();
  assert.equal(st.scroller.delta.y, 0);
  for (let i = 0; i < 3; i += 1) {
    st.loop.dispatch({ type: 'wheel', dir: 'down', x: 10, y: 5, shift: false, alt: false, ctrl: false });
  }
  const after = st.frame();
  assert.ok(st.scroller.delta.y > 0, `delta.y=${st.scroller.delta.y} — колесо не дошло до Scroller`);
  assert.notDeepStrictEqual(after, before, 'прокрутка ленты не изменилась');
});

test('открытый поток в ленте: ответ ровно один раз, гостевая строка между частями (CLI-TUI-16)', () => {
  // Снимок живого ответа: feed несёт куски потока И streamTail с тем же текстом
  // (controller.ts:673-675), а print гостя пришёл между кусками (controller.ts:1607-1608).
  const s = snapshotOf([
    { kind: 'stream', text: 'первая ' },
    { kind: 'print', text: 'Гость: привет', style: 'plain' },
    { kind: 'stream', text: 'вторая часть' },
  ], { streaming: true, streamTail: 'первая вторая часть' });
  const frame = stand(40, 10, s).frame();
  const text = frame.join('\n');
  const count = (needle: string): number => text.split(needle).length - 1;
  assert.equal(count('первая'), 1, `«первая» в кадре ${count('первая')} раза — дубль открытого потока`);
  assert.equal(count('вторая часть'), 1, `«вторая часть» в кадре ${count('вторая часть')} раза`);
  const idx = (needle: string): number => frame.findIndex((row) => row.includes(needle));
  assert.ok(idx('первая') >= 0, 'первая часть ответа не в кадре');
  assert.ok(idx('Гость: привет') > idx('первая'), 'гостевая строка не после первой части ответа');
  assert.ok(idx('вторая часть') > idx('Гость: привет'), 'вторая часть не после гостевой строки');
  // Открытая часть помечена каретой на конце строки (эталон view.ts:231-235),
  // а не отдельной строкой «▌ …» поверх слитых кусков.
  // В конце строки кадра может быть глиф прокрутки Scroller'а — проверка по вхождению.
  assert.ok(frame.some((row) => row.includes('первая ▌')), 'открытая часть не помечена каретой');
  assert.ok(!frame.some((row) => row.trimStart().startsWith('▌')), 'открытый поток дан отдельной строкой «▌ …»');
});

test('status-событие закрывает открытый поток без каретки: «Итог:» после конца потока', () => {
  const s = snapshotOf([
    { kind: 'stream', text: 'часть ответа' },
    { kind: 'status', text: 'итог хода', style: 'muted', event: true },
  ], { streaming: true, streamTail: 'часть ответа' });
  const frame = stand(40, 10, s).frame();
  const idxStream = frame.findIndex((row) => row.includes('часть ответа'));
  const idxEvent = frame.findIndex((row) => row.includes('· итог хода'));
  assert.ok(idxStream >= 0 && idxEvent > idxStream, '«итог хода» не после части ответа');
  assert.ok(!frame[idxStream]!.includes('▌'), 'поток перед status-событием помечен кареткой');
  assert.equal(frame.join('\n').split('часть ответа').length - 1, 1, 'ответ задублирован');
});

test('stream-куски склеиваются в один блок ответа; транзиентный status в ленту не попадает', () => {
  const s = snapshotOf([
    { kind: 'stream', text: 'первая ' },
    { kind: 'stream', text: 'половина ответа' },
    { kind: 'endStream' },
    { kind: 'status', text: 'Размышление…', style: 'muted' },
    { kind: 'status', text: 'итог хода', style: 'muted', event: true },
  ]);
  const frame = stand(40, 10, s).frame().join('\n');
  assert.ok(frame.includes('│ первая половина ответа'), 'поток не склеен в один блок');
  assert.ok(!frame.includes('Размышление…'), 'транзиентный status попал в ленту');
  assert.ok(frame.includes('· итог хода'), 'status-событие пропало из ленты');
});

// ── Репро дефекта CLI-W3-1 (обрезка истории при открытии). Продуктовый код здесь
// не правится: тест измеряет фактическое число записей в ленте на настоящем пути
// команды /open (реальный реестр → printOpened → FeedBackedRenderer → снимник).

/** Запись истории той же формы, что приносит GET …/history (StoredUserMessage). */
function userRecord(i: number): StoredMessage {
  return {
    kind: 'user_message', text: `запись ${i}`, attachedPaths: null, viaAgent: null,
    senderPersonaId: null, systemDirective: null, auto: null, senderOrigin: null,
    senderChatName: null, staffNote: null, timestamp: null, delegationTaskId: null,
    senderUserId: null, promptSnapshotId: null, imageSnapshot: null,
  };
}

/** Дать завершиться цепочке промисов (fetch → команда → снимник) и deferred-пейнту цикла. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

test('репро CLI-W3-1: открытие чата с 60 записями — в ленте должны быть все 60, а не хвост', async () => {
  const h = makeJvHarness({ width: 80, height: 24 });
  try {
    // Живой канал «прочитал» 60 записей — тот же контракт, что controller.open
    // (controller.ts:1036-1043: readHistory → { history, sameChat }).
    h.live.setHistoryForTest(Array.from({ length: 60 }, (_, i) => userRecord(i + 1)));
    // Настоящий путь пользователя: набрал команду в композере — выполнил.
    h.typeText('/open c1');
    h.key('enter');
    await settle();
    const inFeed = h.live.snapshot().feed.filter(
      (line) => line.kind === 'print' && typeof line.text === 'string' && line.text.startsWith('Вы: запись '),
    ).length;
    // Требование: лента = открытый чат целиком. Факт сейчас: printOpened печатает
    // только хвост OPEN_HISTORY_COUNT (commands.ts:44, printHistory в printOpened — :422),
    // а controller.open кладёт полную историю лишь в ключи дедупликации (controller.ts:1038).
    assert.equal(inFeed, 60, `в ленте ${inFeed} записей из 60 — открытая история в ленту не попала целиком`);
  } finally {
    h.app.stop();
  }
});
