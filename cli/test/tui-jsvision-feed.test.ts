// FeedView (CLI-TUI-16): два контракта санитизации, ширина/CJK/эмодзи и wheel→parent.
// Стенд headless, как в прототипе: настоящий EventLoop на фальшивых потоках, кадр
// читается через loop.renderRoot.buffer().

import test from 'node:test';
import assert from 'node:assert/strict';

import { resolveCapabilities, type Color, type ScreenBuffer, type Theme } from '@jsvision/core';
import { at, createEventLoop, Group, signal, stringWidth } from '@jsvision/ui';

import type { StoredMessage } from '../src/protocol/storedMessages.ts';
import { historyFeedLines } from '../src/session/controller.ts';
import { createFeedScroller, feedRowText, feedRows } from '../src/tui/jsvision/feed-view.ts';
import type { FeedLine, SessionSnapshot } from '../src/session/snapshot.ts';
import { aiHomeThemes } from '../src/tui/jsvision/theme.ts';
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

function stand(width: number, height: number, snapshot: SessionSnapshot, theme?: Theme) {
  const snap = signal(snapshot);
  const scroller = createFeedScroller(snap);
  const root = new Group();
  root.add(at(scroller, 0, 0, width, height));
  const loop = createEventLoop({ width, height }, { caps, theme });
  loop.mount(root);
  const buffer = (): ScreenBuffer => loop.renderRoot.buffer();
  return { loop, scroller, snap, buffer, frame: (): string[] => rowsToText(buffer()) };
}

/** Строка кадра и её колонка по тексту строки; bg клетки — фактический фон кадра. */
function cellBg(buffer: ScreenBuffer, needle: string): Color {
  const rows = rowsToText(buffer);
  const y = rows.findIndex((row) => row.includes(needle));
  assert.ok(y >= 0, `«${needle}» не в кадре`);
  const x = rows[y]!.indexOf(needle);
  const cell = buffer.get(x, y);
  assert.ok(cell !== undefined, `клетка «${needle}» не найдена`);
  return cell.bg;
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
  // Лента открывается у нижнего края (CLI-W3-2): граница — extent−viewport = 51−10.
  assert.equal(st.scroller.delta.y, 41, `delta.y=${st.scroller.delta.y} — лента открылась не у конца`);
  assert.ok(before.some((row) => row.includes('строка 51')), 'первый кадр не показывает конец ленты');
  for (let i = 0; i < 3; i += 1) {
    st.loop.dispatch({ type: 'wheel', dir: 'up', x: 10, y: 5, shift: false, alt: false, ctrl: false });
  }
  const after = st.frame();
  assert.ok(st.scroller.delta.y < 41, `delta.y=${st.scroller.delta.y} — колесо не дошло до Scroller`);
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
  // Гостевая строка — print без маркера (CLI-W3-3): её имя несёт текст «Гость: ».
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

// CLI-W3-2 (закрыл репро CLI-W3-1): лента открытого чата = полная история, первый кадр
// — у её конца, Home в ленте — к началу. Печать хвоста (OPEN_HISTORY_COUNT) остаётся
// только в пути презентера (REPL), здесь её нет: seeded-снимок не печатается второй раз.

test('CLI-W3-2: /open с 60 записями — все 60 в ленте по одному разу и в порядке истории', async () => {
  const h = makeJvHarness({ width: 80, height: 24 });
  try {
    // Живой канал «прочитал» 60 записей — тот же контракт, что controller.open
    // (readHistory → { history, sameChat, seeded }).
    h.live.setHistoryForTest(Array.from({ length: 60 }, (_, i) => userRecord(i + 1)));
    // Настоящий путь пользователя: набрал команду в композере — выполнил.
    h.typeText('/open c1');
    h.key('enter');
    await settle();
    const inFeed = h.live.snapshot().feed.filter(
      (line): line is Extract<FeedLine, { kind: 'print' }> =>
        line.kind === 'print' && line.text.startsWith('Вы: запись '),
    );
    assert.equal(inFeed.length, 60, `в ленте ${inFeed.length} записей из 60 — полная история не пришла`);
    const texts = inFeed.map((line) => line.text);
    for (let i = 0; i < 60; i += 1) {
      assert.equal(texts[i], `Вы: запись ${i + 1}`, `запись ${i + 1} не на своём месте в ленте`);
    }
    // Дубля нет ни в начале, ни в хвосте: тот же текст ровно один раз.
    const dup = texts.filter((t, i) => texts.indexOf(t) !== i);
    assert.equal(dup.length, 0, `дубль в ленте: ${dup.join(', ')}`);
  } finally {
    h.app.stop();
  }
});

test('CLI-W3-2: строки seeded-истории при 40 колонках остаются внутри области ленты', () => {
  // Та же разметка и тот же перенос, что у живых строк: historyFeedLines → feedRows.
  const history: StoredMessage[] = [
    userRecord(1),
    { ...userRecord(2), text: 'запись с длинным текстом '.repeat(20) } as StoredMessage,
    { kind: 'text', text: 'ответ '.repeat(60) } as unknown as StoredMessage,
  ];
  const rows = feedRows(snapshotOf(historyFeedLines(history)), 40);
  const widths = rows.map((row) => stringWidth(feedRowText(row)));
  assert.ok(widths.every((w) => w <= 40), `есть строка шире области: max ${Math.max(...widths)}`);
  assert.ok(rows.length > history.length, 'длинные строки истории не перенесены');
});

// ── CLI-W3-3 (лента без «›», реплики — ролью, служебные — знаками).

test('CLI-W3-3: рядовые строки и ответ без декоративного префикса; служебные — ровно «! », «✓ », «· »', () => {
  const rows = feedRows(snapshotOf([
    { kind: 'print', text: 'обычная строка', style: 'plain' },
    { kind: 'print', text: 'Вы: реплика «›» в тексте остаётся', style: 'userMessage' },
    { kind: 'print', text: 'упал', style: 'error' },
    { kind: 'print', text: 'готово', style: 'success' },
    { kind: 'status', text: 'обрыв связи', style: 'error', event: true },
    { kind: 'stream', text: 'часть ответа' },
    { kind: 'endStream' },
  ]), 40);
  const texts = rows.map((row) => feedRowText(row));
  assert.ok(texts.includes('обычная строка'), 'рядовая строка получила префикс');
  // «›» в тексте — содержимое, а не маркер: он остаётся ровно там, где был.
  assert.ok(texts.includes('Вы: реплика «›» в тексте остаётся'), '«›» в тексте реплики вырезан');
  assert.ok(texts.includes('! упал'), 'ошибка потеряла «! »');
  assert.ok(texts.includes('✓ готово'), 'успех потерял «✓ »');
  assert.ok(texts.includes('· обрыв связи'), 'status-событие потеряло «· »');
  // Поток ответа — не print-строка: его маркер продолжения «│ » остаётся (он рисует
  // границу потока, а не украшает рядовую строку).
  assert.ok(texts.includes('│ часть ответа'), 'поток ответа потерял маркер продолжения');
  assert.ok(!texts.some((t) => t.startsWith('› ')), 'лента добавила декоративный «› »');
});

test('CLI-W3-3: перенос по фактической ширине префикса: без маркера — вся ширина, маркер занимает 2 колонки', () => {
  const text = 'а'.repeat(40);
  const plain = feedRows(snapshotOf([{ kind: 'print', text, style: 'plain' }]), 40);
  assert.equal(plain.length, 1, '40-символьная строка без маркера перенесена — замерил её по width-2');
  assert.equal(stringWidth(feedRowText(plain[0]!)), 40, 'строка без маркера заняла не всю область');
  const marked = feedRows(snapshotOf([{ kind: 'print', text, style: 'error' }]), 40);
  assert.equal(marked.length, 2, 'строка с маркером не перенесена на width минус маркер');
  assert.ok(marked.every((row) => stringWidth(feedRowText(row)) <= 40), 'строка с маркером вышла за область');
});

test('CLI-W3-3: реплика в кадре — «Вы:» текстом и фоном роли userMessage в обеих темах; доклады — без него', () => {
  for (const mode of ['light', 'dark'] as const) {
    const theme = aiHomeThemes[mode];
    // Живая и сохранённая реплика приходят в ленту стилем 'userMessage' от источника
    // (controller); доклады другого клиента и автосообщения — 'plain' (userMessageStyle).
    const s = snapshotOf([
      { kind: 'print', text: 'Вы: живая реплика', style: 'userMessage' },
      { kind: 'print', text: 'Вы: реплика из истории', style: 'userMessage' },
      { kind: 'print', text: 'Из «Задача: собрать».: доклад', style: 'plain' },
      { kind: 'print', text: 'Авто: служебный доклад', style: 'plain' },
      { kind: 'print', text: 'обычная строка', style: 'plain' },
    ]);
    const st = stand(40, 10, s, theme);
    const buf = st.buffer();
    assert.equal(cellBg(buf, 'Вы: живая реплика'), theme.userMessage.bg, `${mode}: живая реплика не получила фон роли userMessage`);
    assert.equal(cellBg(buf, 'Вы: реплика из истории'), theme.userMessage.bg, `${mode}: сохранённая реплика не получила фон роли userMessage`);
    for (const plain of ['Из «Задача: собрать».', 'Авто:', 'обычная строка']) {
      assert.equal(cellBg(buf, plain), theme.window.bg, `${mode}: «${plain}» получила фон реплики человека`);
    }
    // При одинаковых цветах текста (role fg = текст окна) типы строк различимы метками.
    const frame = st.frame();
    assert.ok(frame.some((row) => row.trimStart().startsWith('Вы: ')), 'метка «Вы: » не в кадре');
    assert.ok(frame.some((row) => row.trimStart().startsWith('Из «')), 'метка доклада «Из «…»» не в кадре');
    assert.ok(frame.some((row) => row.trimStart().startsWith('Авто:')), 'метка «Авто:» не в кадре');
  }
});

test('CLI-W3-2: первый кадр с историей показывает её конец; Home в ленте ведёт к началу', async () => {
  const h = makeJvHarness({ width: 80, height: 24 });
  try {
    h.live.setHistoryForTest(Array.from({ length: 60 }, (_, i) => userRecord(i + 1)));
    h.typeText('/open c1');
    h.key('enter');
    await settle();
    const frame = h.frame();
    assert.ok(frame.some((row) => row.includes('запись 60')), 'первый кадр не показывает последнюю запись');
    // Начало не видно: 'запись 1 ' с хвостовым пробелом — не подстрока «запись 10»…
    assert.ok(!frame.some((row) => row.includes('запись 1 ')), 'первый кадр показывает начало ленты');
    // Фокус на ленте: клик по видимой строке (hit-test → ближайший focusable — сам Scroller).
    const pos = h.locate('запись 60');
    assert.ok(pos !== null, 'последняя запись не найдена в кадре — клик негде поставить');
    h.click(pos.x, pos.y);
    h.key('home');
    await settle();
    const after = h.frame();
    assert.ok(after.some((row) => row.includes('запись 1 ')), 'Home в ленте не привёл к началу истории');
    assert.ok(!after.some((row) => row.includes('запись 60')), 'Home не ушёл от конца');
  } finally {
    h.app.stop();
  }
});
