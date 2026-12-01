// TuiScreen (CLI-TUI-6): владелец stdout и терминальных режимов на fake-потоках.
// Тест держит: точечная правка — diff, resize — full redraw и отмена устаревшего
// окна, два schedule за окно — один кадр из актуальных снимников, exit идемпотентен,
// synchronized output — только capability с fallback. Реальный TTY и Ink/React — нет.

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';
import test from 'node:test';

import { FrameBuffer } from '../src/tui/frame.ts';
import { layoutRegions, type Rect } from '../src/tui/layout.ts';
import { COALESCE_MAX_MS, COALESCE_MIN_MS, TuiScreen } from '../src/tui/screen.ts';

class FakeOut extends Writable {
  chunks: string[] = [];
  isTTY = false;
  override _write(chunk: unknown, _enc: unknown, done: (error?: Error | null) => void): void {
    this.chunks.push(String(chunk));
    done();
  }
  get text(): string {
    return this.chunks.join('');
  }
}

/**
 * Ручное окно коалесинга: тест сам решает, когда «истекли 16 мс», без реальных пауз.
 * fireLate — окно, которое уже шло, когда пришла invalidation: clear его не снял
 * (так же настоящий таймер успевает сгореть между resize и clearTimeout).
 */
class FakeClock {
  pending: (() => void) | null = null;
  late: (() => void) | null = null;
  ms = 0;
  schedule = (callback: () => void, ms: number): unknown => {
    this.pending = callback;
    this.ms = ms;
    return 'timer';
  };
  clear = (_handle: unknown): void => {
    this.pending = null;
  };
  fire(): void {
    const callback = this.pending;
    this.pending = null;
    if (callback !== null) callback();
  }
  fireLate(): void {
    const callback = this.late;
    this.late = null;
    if (callback !== null) callback();
  }
}

type HarnessOptions = { width?: number; height?: number; coalesceMs?: number; synchronizedOutput?: boolean; color?: boolean };

function harness(options: HarnessOptions = {}) {
  const out = new FakeOut();
  const signals = new EventEmitter();
  const clock = new FakeClock();
  let size = { columns: options.width ?? 80, rows: options.height ?? 24 };
  const screen = new TuiScreen({
    out,
    getSize: () => size,
    signalSource: signals,
    scheduleFn: (callback, ms) => clock.schedule(callback, ms),
    clearTimeoutFn: (handle) => clock.clear(handle),
    coalesceMs: options.coalesceMs,
    synchronizedOutput: options.synchronizedOutput ?? false,
    color: options.color,
  });
  const resizeTo = (columns: number, rows: number): void => {
    size = { columns, rows };
  };
  return { out, signals, clock, screen, resizeTo };
}

/** Снимник whole-screen: покрывает все области layout заданными строками. */
function wholeScreenPainter(size: { width: number; height: number }, lines: Map<number, string>): () => ReturnType<FrameBuffer['snapshot']> {
  return () => {
    const buffer = new FrameBuffer(size.width, size.height);
    for (const [row, text] of lines) {
      buffer.paintText({ id: 'main', x: 0, y: row, width: size.width, height: 1 }, text);
    }
    return buffer.snapshot();
  };
}

test('screen: enter на не-TTY не печатает режимов; exit идемпотентен и на TTY выводит exit-последовательности один раз', () => {
  const { out, screen } = harness();
  screen.enter();
  screen.exit();
  screen.exit();
  assert.equal(out.text, ''); // не-TTY: служебных последовательностей нет

  const tty = new FakeOut();
  tty.isTTY = true;
  const signals = new EventEmitter();
  const screen2 = new TuiScreen({ out: tty, getSize: () => ({ columns: 80, rows: 24 }), signalSource: signals, scheduleFn: () => 't', clearTimeoutFn: () => {} });
  screen2.enter();
  screen2.exit();
  screen2.exit(); // повторный выход — ни одного символа больше
  const written = tty.text;
  const countOf = (needle: string): number => written.split(needle).length - 1;
  assert.equal(countOf('\x1b[?1049h'), 1);
  assert.equal(countOf('\x1b[?1049l'), 1);
  assert.equal(countOf('\x1b[?25l'), 1);
  assert.equal(countOf('\x1b[?25h'), 1);
});

test('screen: первый кадр — full redraw, точечная правка — только diff', () => {
  const { out, clock, screen } = harness({ width: 10, height: 2 });
  const size = { width: 10, height: 2 };
  screen.enter();
  screen.resize();
  const lines = new Map<number, string>([[0, 'абвгд']]);
  screen.setPainter('main', wholeScreenPainter(size, lines));
  screen.schedule();
  clock.fire();
  const first = out.text;
  assert.ok(first.includes('\x1b[1;1H')); // full: строка с первой ячейки
  assert.ok(first.includes('абвгд'));

  out.chunks = [];
  lines.set(0, 'абвгд'); // тот же текст — кадр не изменился
  screen.setPainter('main', wholeScreenPainter(size, lines));
  screen.schedule();
  clock.fire();
  assert.equal(out.text, ''); // несменившийся кадр не пишет ничего

  out.chunks = [];
  lines.set(0, 'абXд'); // правка одной ячейки
  screen.setPainter('main', wholeScreenPainter(size, lines));
  screen.schedule();
  clock.fire();
  assert.ok(!out.text.includes('\x1b[1;1H')); // не full: начало строки не трогается
  assert.ok(out.text.includes('\x1b[1;3H')); // diff: с первой differing ячейки
  assert.ok(out.text.includes('Xд'));
});

test('screen: сырой server-текст painter-а не исполняется терминалом — OSC/CSI не доходят до stdout', () => {
  const { out, clock, screen } = harness({ width: 20, height: 2 });
  screen.enter();
  screen.resize();
  const lines = new Map<number, string>([[0, 'safe\x1b]0;owned\x07text\x1b[31mкрасный\x1b[0m']]);
  screen.setPainter('main', wholeScreenPainter({ width: 20, height: 2 }, lines));
  screen.schedule();
  clock.fire();
  const raw = out.text;
  assert.ok(!raw.includes('\x1b]0;owned'), 'OSC-заголовок ушёл в stdout');
  assert.ok(!raw.includes('\x1b[31m'), 'CSI из содержимого ушёл в stdout');
  assert.ok(raw.includes('safetextкрасный'), 'видимое содержимое потеряно');
});

test('screen: гонка schedule+resize — устаревший кадр не пишется, новый приходит full', () => {
  const { out, clock, screen, resizeTo } = harness({ width: 10, height: 2 });
  const oldSize = { width: 10, height: 2 };
  screen.enter();
  screen.resize();
  screen.setPainter('main', wholeScreenPainter(oldSize, new Map([[0, 'старое']])));
  screen.schedule(); // окно A открыто
  resizeTo(12, 2);
  screen.resize(); // размер пришёл за окном: A снято, открыто новое
  screen.setPainter('main', wholeScreenPainter({ width: 12, height: 2 }, new Map([[0, 'новое']])));
  screen.schedule(); // открытое окно не переоткрывается
  clock.fire(); // одно окно — один кадр из актуального снимника
  assert.ok(!out.text.includes('старое')); // устаревший кадр не написан никогда
  assert.ok(out.text.includes('новое'));
  assert.ok(out.text.includes('\x1b[1;1H')); // после resize — только full redraw
});

test('screen: окно, дошедшее после invalidation (generation), не пишет кадр — пишет следующее окно', () => {
  const { out, clock, screen, resizeTo } = harness({ width: 10, height: 2 });
  screen.enter();
  screen.resize();
  screen.setPainter('main', wholeScreenPainter({ width: 10, height: 2 }, new Map([[0, 'старое']])));
  clock.fire(); // первый кадр — «старое» на старом размере
  assert.ok(out.text.includes('старое'));
  out.chunks = [];

  // Отложенный clear: окно уже идёт и дойдёт, несмотря на снятие (реальная гонка).
  clock.clear = (_handle) => {
    clock.late = clock.pending;
    clock.pending = null;
  };
  screen.schedule(); // окно W1
  resizeTo(12, 2);
  screen.resize(); // invalidation: W1 «не дошёл», открыто W2
  screen.setPainter('main', wholeScreenPainter({ width: 12, height: 2 }, new Map([[0, 'новое']])));
  clock.fireLate(); // callback W1 дошёл после invalidation
  assert.equal(out.text, ''); // без поколения кадра здесь написался бы новый кадр раньше окна
  clock.fire(); // W2 — единственный, кто пишет новый кадр
  assert.ok(out.text.includes('новое'));
  assert.ok(out.text.includes('\x1b[1;1H')); // после resize — full redraw
});

test('screen: два schedule за окно дают один кадр из актуальных снимников', () => {
  const { out, clock, screen } = harness({ width: 10, height: 2 });
  const size = { width: 10, height: 2 };
  screen.enter();
  screen.resize();
  const lines = new Map<number, string>([[0, 'первый']]);
  screen.setPainter('main', wholeScreenPainter(size, lines));
  screen.schedule();
  lines.set(0, 'второй'); // обновление после планирования
  screen.setPainter('main', wholeScreenPainter(size, lines));
  screen.schedule(); // второе планирование окна не открывает
  clock.fire();
  assert.ok(out.text.includes('второй'));
  assert.ok(!out.text.includes('первый')); // кадр собран из актуального снимника
  assert.ok(clock.pending === null); // ровно одно окно на один кадр
});

test('screen: окно коалесинга в бюджете 16…33 мс, вынесенное за пределы берётся границей', () => {
  const { clock, screen } = harness({ coalesceMs: undefined });
  screen.enter();
  screen.resize();
  screen.setPainter('main', wholeScreenPainter({ width: 80, height: 24 }, new Map()));
  screen.schedule();
  assert.ok(clock.ms >= COALESCE_MIN_MS && clock.ms <= COALESCE_MAX_MS, `окно ${clock.ms} мс вне бюджета`);
  const wide = harness({ coalesceMs: 500 });
  wide.screen.enter();
  wide.screen.resize();
  wide.screen.schedule();
  assert.equal(wide.clock.ms, COALESCE_MAX_MS);
});

test('screen: закрытие снимника отменяет устаревший кадр и следующий кадр — без него', () => {
  const { out, clock, screen } = harness({ width: 10, height: 2 });
  const size = { width: 10, height: 2 };
  screen.enter();
  screen.resize();
  screen.setPainter('panel', wholeScreenPainter(size, new Map([[1, 'панель']])));
  screen.schedule();
  screen.clearPainter('panel');
  clock.fire(); // устаревший кадр не пишется
  assert.equal(out.text, '');
  screen.schedule();
  clock.fire();
  assert.ok(!out.text.includes('панель'));
});

test('screen: SIGINT закрывает экран один раз; повторный сигнал и явный exit — без повтора', () => {
  const tty = new FakeOut();
  tty.isTTY = true;
  const signals = new EventEmitter();
  const screen = new TuiScreen({ out: tty, getSize: () => ({ columns: 80, rows: 24 }), signalSource: signals, scheduleFn: () => 't', clearTimeoutFn: () => {} });
  screen.enter();
  signals.emit('SIGINT');
  signals.emit('SIGTERM');
  screen.exit();
  const countOf = (needle: string): number => tty.text.split(needle).length - 1;
  assert.equal(countOf('\x1b[?1049l'), 1); // exit-последовательности — ровно один раз
  assert.equal(countOf('\x1b[?25h'), 1);
  assert.equal(screen.isEntered, false);
});

test('screen: synchronized output — capability с fallback', () => {
  const withSync = harness({ width: 10, height: 2, synchronizedOutput: true });
  withSync.screen.enter();
  withSync.screen.resize();
  withSync.screen.setPainter('main', wholeScreenPainter({ width: 10, height: 2 }, new Map([[0, 'кадр']])));
  withSync.screen.schedule();
  withSync.clock.fire();
  assert.ok(withSync.out.text.startsWith('\x1b[?2026h'));
  assert.ok(withSync.out.text.endsWith('\x1b[?2026l'));

  const plain = harness({ width: 10, height: 2 }); // capability false — fallback
  plain.screen.enter();
  plain.screen.resize();
  plain.screen.setPainter('main', wholeScreenPainter({ width: 10, height: 2 }, new Map([[0, 'кадр']])));
  plain.screen.schedule();
  plain.clock.fire();
  assert.ok(!plain.out.text.includes('2026'));
});

test('screen: layout и hit-test — тот же массив Rect, что получает painter', () => {
  // Компонент рисует по Rect из layout; тот же массив отвечает на клик.
  const regions = layoutRegions({ width: 40, height: 24 });
  const drawer = regions.find((r) => r.id === 'drawer') as Rect;
  const buffer = new FrameBuffer(40, 24);
  buffer.paintText(drawer, 'список');
  const line = buffer.snapshot().rows[drawer.y]!.slice(0, drawer.width).map((c) => c.ch).join('');
  assert.ok(line.startsWith('список'));
  assert.ok(line.length <= drawer.width);
});

// ── CLI-TUI-11: стиль кадра доходит до терминала как SGR ──────────────────────

/** Снимник с разноцветной строкой: заливка + приглушённая meta. */
function styledPainter(size: { width: number; height: number }): () => ReturnType<FrameBuffer['snapshot']> {
  return () => {
    const buffer = new FrameBuffer(size.width, size.height);
    buffer.paintText({ id: 'main', x: 0, y: 0, width: 10, height: 1 }, 'выбранная ', 'selected');
    buffer.paintText({ id: 'main', x: 10, y: 0, width: 2, height: 1 }, 'meta', 'meta');
    return buffer.snapshot();
  };
}

test('screen: стиль доходит до stdout как SGR; тот же стиль не повторяется на каждом ряду', () => {
  const { out, clock, screen } = harness({ width: 12, height: 2, color: true });
  const size = { width: 12, height: 2 };
  screen.enter();
  screen.resize();
  screen.setPainter('main', styledPainter(size));
  screen.schedule();
  clock.fire();
  const raw = out.text;
  assert.ok(raw.includes('\x1b[48;5;237m'), 'залика выбранной строки не дошла до stdout');
  assert.ok(raw.includes('\x1b[38;5;255m'), 'цвет текста выбранной строки не дошёл до stdout');
  assert.ok(raw.includes('\x1b[38;5;249m'), 'приглушённая meta не дошла до stdout');
  // Одна смена стиля — одна SGR: следующий ряд того же стиля ничего не просит.
  assert.equal(raw.split('\x1b[38;5;249m').length - 1, 1, 'один и тот же стиль повторяется в выводе');
  // После цветного ряда следующий текст возвращается к терминальным цветам.
  assert.ok(raw.includes('\x1b[0m'), 'цветный ряд не сброшен перед следующим текстом');
});

test('screen: цвета нет (color:false) — ни одного SGR, и текст кадра тот же', () => {
  const { out, clock, screen } = harness({ width: 12, height: 1, color: false });
  screen.enter();
  screen.resize();
  screen.setPainter('main', styledPainter({ width: 12, height: 1 }));
  screen.schedule();
  clock.fire();
  const raw = out.text;
  // eslint-disable-next-line no-control-regex
  assert.ok(!/\x1b\[[0-9;]*m/.test(raw), 'в монохромном выводе есть SGR');
  assert.ok(raw.includes('выбранная '), 'без цвета текста кадра нет');
});

test('screen: NO_COLOR снимает capability цвета — SGR нет даже без явной опции', () => {
  const saved = process.env.NO_COLOR;
  process.env.NO_COLOR = '1';
  try {
    const { out, clock, screen } = harness({ width: 12, height: 1 });
    screen.enter();
    screen.resize();
    screen.setPainter('main', styledPainter({ width: 12, height: 1 }));
    screen.schedule();
    clock.fire();
    // eslint-disable-next-line no-control-regex
    assert.ok(!/\x1b\[[0-9;]*m/.test(out.text), 'при NO_COLOR в выводе есть SGR');
    assert.ok(out.text.includes('выбранная '), 'при NO_COLOR текста кадра нет');
  } finally {
    if (saved === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = saved;
  }
});
