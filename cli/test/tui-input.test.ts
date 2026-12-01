// TuiInput: инкрементальный декодер stdin (CLI-TUI-7).
// Главный признак: произвольное дробление chunk'ов даёт те же события, что неделимый
// ввод — сравнение идёт по склейке текстовых событий и последовательности клавиш/мыши.
// Реального TTY нет: feed — прямые байты, таймер одиночного Esc — подставный.

import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';

import { ESCAPE_TIMEOUT_MS, TuiInput, type TuiEvent } from '../src/tui/input.ts';

type Harness = {
  input: TuiInput;
  events: TuiEvent[];
  feed: (...chunks: (string | Buffer)[]) => void;
  /** Вызвать отложенный таймер одиночного Esc (подставный setTimeout). */
  fireTimers: () => void;
  pendingTimers: () => number;
};

function harness(): Harness {
  const events: TuiEvent[] = [];
  const timers: Array<{ cb: () => void; cancelled: boolean }> = [];
  const input = new TuiInput({
    onEvent: (event) => { events.push(event); },
    setTimeoutFn: (cb) => { const handle = { cb, cancelled: false }; timers.push(handle); return handle; },
    clearTimeoutFn: (handle) => { (handle as { cancelled: boolean }).cancelled = true; },
  });
  return {
    input,
    events,
    feed: (...chunks) => { for (const chunk of chunks) input.push(chunk); },
    fireTimers: () => { for (const handle of timers) if (!handle.cancelled) handle.cb(); },
    pendingTimers: () => timers.filter((handle) => !handle.cancelled).length,
  };
}

/** События как сравнимая форма: текст склеивается, клавиши и мышь остаются по одному. */
function normalize(events: TuiEvent[]): string[] {
  const out: string[] = [];
  for (const event of events) {
    if (event.kind === 'text') {
      const last = out[out.length - 1];
      if (last !== undefined && last.startsWith('text:')) out[out.length - 1] = last + event.text;
      else out.push(`text:${event.text}`);
    } else if (event.kind === 'paste') {
      const last = out[out.length - 1];
      if (last !== undefined && last.startsWith('paste:')) out[out.length - 1] = last + event.text;
      else out.push(`paste:${event.text}`);
    } else if (event.kind === 'key') {
      out.push(`key:${event.key}`);
    } else if (event.kind === 'mouse') {
      out.push(`mouse:${event.button}:${event.x}:${event.y}`);
    } else {
      out.push(`wheel:${event.direction}:${event.x}:${event.y}`);
    }
  }
  return out;
}

/** Неделимый ввод против всех способов его разрезать: события обязаны совпасть. */
function assertSameAsWhole(whole: string, splits: string[][]): void {
  const wholeRun = harness();
  wholeRun.feed(whole);
  const expected = normalize(wholeRun.events);
  for (const split of splits) {
    const run = harness();
    run.feed(...split);
    assert.deepEqual(normalize(run.events), expected, `разрез ${JSON.stringify(split)} дал другие события`);
  }
}

test('обычный текст: дробление по байтам и по границам слов даёт тот же текст', () => {
  const whole = 'привет мир';
  assertSameAsWhole(whole, [
    ['привет ', 'мир'],
    ['при', 'вет ми', 'р'],
    whole.split('').map((ch) => ch),
  ]);
  const run = harness();
  run.feed(whole);
  assert.deepEqual(normalize(run.events), ['text:привет мир']);
});

test('«/» и «?» — обычный текст декодера: отдельных клавиш нет', () => {
  // Их смысл (completion/help) — у владельца строки (CompletionEditor); декодер их
  // не specialит: «/» и «?» в набранном тексте остаются символами, как любой другой.
  const run = harness();
  run.feed('/use');
  assert.deepEqual(normalize(run.events), ['text:/use']);
  run.feed(' ?');
  assert.deepEqual(normalize(run.events), ['text:/use ?']);
});

test('многобайтовый UTF-8, разорванный границей chunk’а, дописывается следующим', () => {
  const bytes = Buffer.from('ы😀ø', 'utf8');
  const run = harness();
  // По одному байту — худший разрез: каждая многобайтовая последовательность рвётся.
  for (const byte of bytes) run.input.push(Buffer.from([byte]));
  assert.deepEqual(normalize(run.events), ['text:ы😀ø']);

  // Тот же поток, разрезанный пополам.
  const half = harness();
  half.input.push(bytes.subarray(0, 3));
  half.input.push(bytes.subarray(3));
  assert.deepEqual(normalize(half.events), ['text:ы😀ø']);
});

test('битые байты — текст с U+FFFD, не падение ввода', () => {
  const run = harness();
  run.input.push(Buffer.from([0xc0, 0x20])); // невалидная последовательность + пробел
  const texts = run.events.filter((event) => event.kind === 'text');
  assert.equal(texts.length >= 1, true);
  assert.equal(run.events.some((event) => event.kind === 'key'), false);
});

test('клавиши CSI: неделимые и разрезанные дают одну и ту же клавишу', () => {
  const keys: Array<[string, string]> = [
    ['\x1b[A', 'up'], ['\x1b[B', 'down'], ['\x1b[C', 'right'], ['\x1b[D', 'left'],
    ['\x1b[Z', 'shiftTab'],
    ['\x1b[H', 'home'], ['\x1b[1~', 'home'], ['\x1bOH', 'home'],
    ['\x1b[F', 'end'], ['\x1b[4~', 'end'], ['\x1bOF', 'end'],
    ['\x1b[5~', 'pageUp'], ['\x1b[6~', 'pageDown'], ['\x1b[3~', 'delete'],
  ];
  for (const [seq, key] of keys) {
    assertSameAsWhole(seq, [
      [seq.slice(0, 2), seq.slice(2)],
      seq.split('').map((ch) => ch),
    ]);
    const run = harness();
    run.feed(seq);
    assert.deepEqual(normalize(run.events), [`key:${key}`], `${JSON.stringify(seq)} → ${key}`);
  }
});

test('два chunk’а одной escape-последовательности — ровно одно событие', () => {
  const run = harness();
  run.feed('\x1b[', 'A');
  assert.deepEqual(run.events, [{ kind: 'key', key: 'up' }]);
  run.feed('\x1b[5', '~');
  assert.equal(run.events.length, 2);
  assert.deepEqual(run.events[1], { kind: 'key', key: 'pageUp' });
});

test('управляющие клавиши без escape: Enter/Tab/Backspace/Ctrl+C/D/K/F', () => {
  const run = harness();
  run.feed('\r'); assert.deepEqual(run.events.at(-1), { kind: 'key', key: 'enter' });
  run.feed('\n'); assert.deepEqual(run.events.at(-1), { kind: 'key', key: 'enter' });
  run.feed('\t'); assert.deepEqual(run.events.at(-1), { kind: 'key', key: 'tab' });
  run.feed('\x7f'); assert.deepEqual(run.events.at(-1), { kind: 'key', key: 'backspace' });
  run.feed('\x08'); assert.deepEqual(run.events.at(-1), { kind: 'key', key: 'backspace' });
  run.feed('\x03'); assert.deepEqual(run.events.at(-1), { kind: 'key', key: 'ctrlC' });
  run.feed('\x04'); assert.deepEqual(run.events.at(-1), { kind: 'key', key: 'ctrlD' });
  run.feed('\x0b'); assert.deepEqual(run.events.at(-1), { kind: 'key', key: 'ctrlK' });
  run.feed('\x06'); assert.deepEqual(run.events.at(-1), { kind: 'key', key: 'ctrlF' });
});

test('одиночный Esc опознаётся по таймауту; пришедшая продолжающая — уже не Esc', () => {
  const lone = harness();
  lone.feed('\x1b');
  assert.deepEqual(lone.events, []); // ждём: неопознанный префикс
  assert.equal(lone.pendingTimers(), 1);
  lone.fireTimers();
  assert.deepEqual(lone.events, [{ kind: 'key', key: 'escape' }]);

  // Та же задержка для ESC + текст: это escape и следующий ввод, не одна последовательность.
  const after = harness();
  after.feed('\x1b', 'x');
  assert.deepEqual(normalize(after.events), ['key:escape', 'text:x']);
  after.fireTimers(); // таймер снят пришедшей байтовой частью — второго escape нет
  assert.deepEqual(normalize(after.events), ['key:escape', 'text:x']);

  // ESC + начало CSI: таймер не должен выстрелить посреди стрелки.
  const mid = harness();
  mid.feed('\x1b[', '1');
  mid.fireTimers(); // «\x1b[1» ждёт продолжения — одиночным Esc не становится
  assert.deepEqual(mid.events, []);
  mid.feed('~');
  assert.deepEqual(mid.events, [{ kind: 'key', key: 'home' }]);
});

test('задержка одиночного Esc — константа 30 мс (тот же порог, что escapeCodeTimeout)', () => {
  assert.equal(ESCAPE_TIMEOUT_MS, 30);
});

test('SGR mouse: press и колесо; отпускание прочитывается и события не даёт; координаты 1-базные становятся 0-базными', () => {
  const run = harness();
  run.feed('\x1b[<0;12;7M');
  assert.deepEqual(run.events.at(-1), { kind: 'mouse', button: 0, x: 11, y: 6 });
  // Один физический клик приходит двумя последовательностями (?1000h трекет нажатие и
  // отпускание): «m» потребляется и второго события не порождает.
  run.feed('\x1b[<0;12;7m');
  assert.equal(run.events.length, 1);
  // Отпускание не оставляет хвоста в pending: следующий ввод читается чисто.
  run.feed('x');
  assert.deepEqual(normalize(run.events), ['mouse:0:11:6', 'text:x']);
  run.feed('\x1b[<64;5;3M');
  assert.deepEqual(run.events.at(-1), { kind: 'wheel', direction: 'up', x: 4, y: 2 });
  run.feed('\x1b[<65;5;3M');
  assert.deepEqual(run.events.at(-1), { kind: 'wheel', direction: 'down', x: 4, y: 2 });
});

test('SGR mouse, разрезанный в любом месте, — одно событие', () => {
  const whole = '\x1b[<0;123;45M';
  assertSameAsWhole(whole, [
    ['\x1b[<0;1', '23;45M'],
    ['\x1b[<0;123;4', '5M'],
    whole.split('').map((ch) => ch),
  ]);
});

test('bracketed paste: содержимое — один текст paste, границы резать можно', () => {
  const run = harness();
  run.feed('\x1b[200~pri', 'vet ', 'мир\x1b[201~');
  assert.deepEqual(normalize(run.events), ['paste:privet мир']);

  // Границы paste, разорванные по chunk’ам.
  const startSplit = harness();
  startSplit.feed('\x1b[20', '0~abc\x1b[201~');
  assert.deepEqual(normalize(startSplit.events), ['paste:abc']);
  const endSplit = harness();
  endSplit.feed('\x1b[200~abc\x1b[20', '1~');
  assert.deepEqual(normalize(endSplit.events), ['paste:abc']);

  // Paste, внутри которого мног байтовый символ разорван.
  const wide = harness();
  const bytes = Buffer.from('\x1b[200~ы\x1b[201~', 'utf8');
  wide.input.push(bytes.subarray(0, 7)); // «\x1b[200» + первый байт «ы»
  wide.input.push(bytes.subarray(7));
  assert.deepEqual(normalize(wide.events), ['paste:ы']);
});

test('после paste обычный ввод читается как раньше', () => {
  const run = harness();
  run.feed('\x1b[200~a\x1b[201~', '\x1b[A', 'b');
  assert.deepEqual(normalize(run.events), ['paste:a', 'key:up', 'text:b']);
});

test('нераспознанная последовательность — управляемый сброс: без события, без исключения', () => {
  const run = harness();
  assert.doesNotThrow(() => {
    run.feed('\x1b[zz'); // известная форма, неизвестная клавиша
    run.feed('\x1b[<abc;1;2M'); // SGR с нечисловыми параметрами
    run.feed('\x1bOQ'); // «ESC O» без Home/End
  });
  // Сброс касается только последовательности: текст за финальным байтом неизвестной
  // CSI жив (z — после «CSI z»), а оборванная форма («ESC O…», SGR с мусором) гасится целая.
  assert.deepEqual(normalize(run.events), ['text:z']);
  // Поток продолжается как ни в чём не бывало.
  run.feed('\x1b[A');
  assert.deepEqual(normalize(run.events), ['text:z', 'key:up']);
});

test('длиннее разумного — сброс, а не бесконечное ожидание', () => {
  const run = harness();
  run.feed('\x1b[' + '1'.repeat(100)); // параметр без конца
  assert.deepEqual(run.events, []);
  run.feed('\x1b[A');
  assert.deepEqual(run.events, [{ kind: 'key', key: 'up' }]);
});

test('смешанный поток: текст, стрелка, текст — порядок и состав сохранены при любом разрезе', () => {
  const whole = 'hi\x1b[A!';
  assertSameAsWhole(whole, [
    ['hi\x1b', '[A!'],
    ['h', 'i', '\x1b[A', '!'],
  ]);
});

test('attach к потоку: data → события, end → один eof; late байты после close не читаются', async () => {
  const events: TuiEvent[] = [];
  const input = new TuiInput({ onEvent: (event) => { events.push(event); } });
  const stream = new PassThrough();
  input.attach(stream);
  stream.write('hi');
  stream.write('\x1b[A');
  input.close();
  stream.write('x'); // после close — не этот вводиватель
  assert.deepEqual(normalize(events), ['text:hi', 'key:up']);

  const eofEvents: TuiEvent[] = [];
  const input2 = new TuiInput({ onEvent: (event) => { eofEvents.push(event); } });
  const stream2 = new PassThrough();
  input2.attach(stream2);
  stream2.end('abc');
  // 'end'/'close' потока асинхронны: ждём фактического закрытия, а не возврата end().
  await new Promise<void>((resolve) => { stream2.once('close', resolve); });
  assert.deepEqual(normalize(eofEvents), ['text:abc', 'key:ctrlD']);
});
