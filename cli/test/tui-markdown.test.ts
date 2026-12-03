// Markdown-рендер ленты JSVision (CLI-W2-1): span'ы bold/italic/code, списки, fenced code,
// ссылки «текст <URL>»; HTML — plain text; дельты склеиваются до разбора; внешнее событие
// разрывает блок; старый revision не перетирает ленту. Прямой разбор — чистая функция:
// без состояния между вызовами и без исключения наружу.

import test from 'node:test';
import assert from 'node:assert/strict';

import { resolveCapabilities, type ScreenBuffer } from '@jsvision/core';
import { Attr, createEventLoop, Group, at, signal, stringWidth } from '@jsvision/ui';

import { createFeedScroller, feedRowText, feedRows } from '../src/tui/jsvision/feed-view.ts';
import type { FeedRow, FeedSpan } from '../src/tui/jsvision/feed-view.ts';
import { markdownSpans } from '../src/tui/jsvision/markdown.ts';
import { makeJvHarness } from './helpers/jsvision-harness.ts';
import type { FeedLine, SessionSnapshot } from '../src/session/snapshot.ts';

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

function rowsToAttrs(buffer: ScreenBuffer): number[][] {
  return buffer.rows().map((row) => row.map((c) => c.attrs));
}

function stand(width: number, height: number, snapshot: SessionSnapshot) {
  const snap = signal(snapshot);
  const scroller = createFeedScroller(snap);
  const root = new Group();
  root.add(at(scroller, 0, 0, width, height));
  const loop = createEventLoop({ width, height }, { caps });
  loop.mount(root);
  return {
    loop,
    scroller,
    snap,
    frame: (): string[] => rowsToText(loop.renderRoot.buffer()),
    attrs: (): number[][] => rowsToAttrs(loop.renderRoot.buffer()),
  };
}

/** Все span'ы всех строк: (текст, attrs) в порядке вывода. */
function spansOf(rows: FeedRow[]): Array<{ text: string; attrs: number }> {
  return rows.flatMap((row) => row.spans.map((span) => ({ text: span.text, attrs: span.attrs })));
}

/** Есть span с таким текстом и атрибутом. */
function hasStyled(spans: Array<{ text: string; attrs: number }>, text: string, attr: number): boolean {
  return spans.some((span) => span.text.includes(text) && (span.attrs & attr) === attr);
}

test("bold/italic/inline code дают span'ы с attrs; markdown-синтаксис из вывода опущен", () => {
  const rows = feedRows(snapshotOf([
    { kind: 'print', text: 'важно: **bold text** и _italic text_ и `code snippet`', style: 'plain' },
  ]), 60);
  const spans = spansOf(rows);
  const plain = rows.map(feedRowText).join('\n');
  assert.ok(hasStyled(spans, 'bold text', Attr.bold), 'bold не дал Attr.bold');
  assert.ok(hasStyled(spans, 'italic text', Attr.italic), 'italic не дал Attr.italic');
  assert.ok(hasStyled(spans, 'code snippet', Attr.reverse), 'inline code не дал Attr.reverse');
  assert.ok(!plain.includes('**'), 'синтаксис ** остался в выводе');
  assert.ok(!plain.includes('_italic_'), 'синтаксис _ остался в выводе');
  assert.ok(!plain.includes('`'), 'синтаксис ` остался в выводе');
});

test('списки, fenced code и ссылка «текст <URL>» без OSC8', () => {
  const rows = feedRows(snapshotOf([
    {
      kind: 'print',
      text: '- первый пункт\n- **второй** пункт\n\n```ts\nconst a = 1;\n```\n\nссылка: [документация](https://example.com/docs)',
      style: 'plain',
    },
  ]), 60);
  const lines = rows.map(feedRowText);
  const plain = lines.join('\n');
  // CLI-W3-3: print без маркера — строка начинается с содержимого.
  assert.ok(lines.some((line) => line.startsWith('- первый пункт')), `пункт списка с маркером: ${JSON.stringify(lines)}`);
  assert.ok(lines.some((line) => line.startsWith('- ')), 'второй пункт списка потерян');
  assert.ok(hasStyled(spansOf(rows), 'второй', Attr.bold), 'bold внутри списка не окрасился');
  assert.ok(plain.includes('const a = 1;'), 'fenced code потерян');
  assert.ok(!plain.includes('```'), 'рамки ``` остались в выводе');
  assert.ok(plain.includes('документация <https://example.com/docs>'), 'ссылка не дана как «текст <URL>»');
  assert.ok(!plain.includes('[') && !plain.includes(']'), 'синтаксис [] остался в выводе');
});

test('HTML не исполняется: теги остаются plain text без attrs', () => {
  const rows = feedRows(snapshotOf([
    { kind: 'print', text: 'абзац <b>bold</b> и <span>span</span>', style: 'plain' },
  ]), 60);
  const spans = spansOf(rows);
  const plain = rows.map(feedRowText).join('\n');
  assert.ok(plain.includes('<b>bold</b>'), 'HTML-тег исчез из вывода — его исполнили');
  assert.ok(plain.includes('<span>span</span>'), 'span-тег исчез из вывода');
  assert.ok(!spans.some((span) => span.text.includes('bold') && (span.attrs & Attr.bold) === Attr.bold), 'HTML дал Attr.bold');
});

test('кадр 40 и 50 с CJK/emoji/combining и OSC в ответе: строки в ширину, мусора нет, attrs дошли до буфера', () => {
  const text = 'ответ \x1b]0;title\x07 с **жирным 漢字テスト** и эмодзи 🙂🚀 и é́ combining, '
    + 'длинная строка без пробелов '.repeat(3) + 'конец';
  for (const width of [40, 50]) {
    const st = stand(width, 12, snapshotOf([{ kind: 'print', text, style: 'plain' }]));
    const frame = st.frame();
    const attrs = st.attrs();
    const widths = frame.map((line) => stringWidth(line));
    assert.ok(widths.every((w) => w <= width), `кадр ${width}: строка шире области (${Math.max(...widths)})`);
    const joined = frame.join('\n');
    assert.ok(!joined.includes('\x1b'), `кадр ${width}: в кадре остался ESC`);
    assert.ok(!joined.includes(']0;'), `кадр ${width}: остаток OSC — без sanitizeForTerminal этот тест красный`);
    assert.ok(!joined.includes('**'), `кадр ${width}: синтаксис ** в кадре`);
    // Жирный CJK дошёл до буфера с Attr.bold (wide-глиф measure не сломал attrs).
    let boldWide = false;
    for (let r = 0; r < attrs.length; r += 1) {
      const row = attrs[r]!;
      const line = frame[r]!;
      for (let c = 0; c < row.length; c += 1) {
        if ((row[c]! & Attr.bold) === Attr.bold && line.includes('漢字')) boldWide = true;
      }
    }
    assert.ok(boldWide, `кадр ${width}: Attr.bold для CJK не дошёл до буфера`);
  }
});

test('дельта, разрезанная внутри ** и backticks, после склейки даёт тот же рендер без потерь и дублей', () => {
  const whole = feedRows(snapshotOf([
    { kind: 'print', text: 'текст **важный фрагмент** и `код внутри` конец', style: 'plain' },
  ]), 60);
  const parted = feedRows(snapshotOf([
    { kind: 'stream', text: 'текст **важ' },
    { kind: 'stream', text: 'ный фрагмент** и `ко' },
    { kind: 'stream', text: 'д внутри` конец' },
    { kind: 'endStream' },
  ]), 60);
  // Сравнение без префикса строки: у потока «│ », у print префикса нет (CLI-W3-3) —
  // span'ы с позиции 1 у обоих: разный тон, тот же рендер.
  const body = (rows: FeedRow[]): FeedSpan[][] => rows.map((row) => row.spans.slice(1));
  assert.deepEqual(body(parted), body(whole), "склейка дельт изменила span'ы (текст/attrs/границы)");
});

test('внешнее событие разрывает markdown-блок: несобранный ** не дотягивается через print', () => {
  const rows = feedRows(snapshotOf([
    { kind: 'stream', text: 'первая **открытая' },
    { kind: 'print', text: 'Гость: привет', style: 'plain' },
    { kind: 'stream', text: 'часть** вторая' },
    { kind: 'endStream' },
  ]), 60);
  const spans = spansOf(rows);
  const plain = rows.map(feedRowText).join('\n');
  assert.ok(plain.includes('**открытая'), 'левый ** первой части потерян — блок дотянулся через событие');
  assert.ok(plain.includes('часть**'), 'правый ** второй части потерян — блок дотянулся через событие');
  assert.ok(!spans.some((span) => (span.attrs & Attr.bold) === Attr.bold), 'несобранный ** окрасился через границу события');
});

test('быстрые чаты не делят состояние разбора: чистый текст после чужого ** без его следов', () => {
  const first = markdownSpans('несобранный **жирный');
  const clean = markdownSpans('обычный текст');
  assert.ok(clean.every((span) => span.attrs === Attr.none), 'чистый текст получил attrs после чужого разбора');
  assert.ok(clean.length === 1 && clean[0]!.text === 'обычный текст', "чистый текст не дан одним plain-span'ом");
  assert.ok(first.length >= 1 && first.map((s) => s.text).join('') === 'несобранный **жирный', 'несобранный ** потерял текст');
});

test('ошибка разбора даёт sanitized plain text без исключения наружу', () => {
  // marked не бросает на бытовых входах; подмену ошибки проверяем на самой контрактной форме:
  // markdownSpans обязана вернуть plain-span'ы для любого текста, а feed не должен бросать.
  const nasty = 'a'.repeat(2000) + ' \u0000 \u0085 **unclosed `unclosed [link(';
  const spans = markdownSpans(nasty);
  assert.ok(spans.length >= 1, 'пустой результат для бытового текста');
  const feed = (): FeedRow[] => feedRows(snapshotOf([{ kind: 'print', text: nasty, style: 'plain' }]), 30);
  assert.doesNotThrow(feed, 'feedRows бросает на разборе');
});

test('old revision не перетирает markdown-кадру: поздний снимок старого поколения отброшен', async () => {
  // Кадр поднимается через schedule цикла (queueMicrotask): между событием и чтением кадра — settle.
  const settle = async (): Promise<void> => { await new Promise((resolve) => setTimeout(resolve, 0)); };
  const h = makeJvHarness({ width: 60, height: 20 });
  try {
    h.live.publish({ feed: [{ kind: 'print', text: '**важный** ответ', style: 'plain' }] });
    await settle();
    const before = h.frame();
    assert.ok(before.some((line) => line.includes('важный')) && !before.join('\n').includes('**'), 'markdown-кадра не появилась');
    h.live.publishStale(); // кадр older revision с чужим содержимым
    await settle();
    const after = h.frame();
    assert.ok(!after.join('\n').includes('СТАРЫЙ-КАДР'), 'поздний кадр старого поколения попал в ленту');
    assert.deepEqual(after, before, 'old revision перетёр markdown-кадру');
  } finally {
    h.app.stop();
  }
});
