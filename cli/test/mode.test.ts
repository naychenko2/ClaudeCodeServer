// Решение о режиме (CLI-TUI-10, разрез §4 + доработка auto-default): таблица
// flag/profile/stdin/stdout/TERM. Без флага и профиля на поддержанном TTY — TUI;
// строковый — по --no-tui, по профилю repl и там, где полноэкранный невозможен.
// Чистая функция — реальных потоков и терминалов здесь нет: capabilities подставные,
// и весь список путей проверяется без TTY.

import test from 'node:test';
import assert from 'node:assert/strict';

import { parseArgs, ArgumentError } from '../src/args.ts';
import { capabilitiesOf, readModeFlag, resolveMode, supportsTuiTerminal, type TerminalCapabilities } from '../src/mode.ts';

function caps(overrides: Partial<TerminalCapabilities> = {}): TerminalCapabilities {
  return {
    stdinTty: true,
    stdoutTty: true,
    term: 'xterm-256color',
    termProgram: null,
    windowsTerminal: false,
    platform: 'linux',
    ...overrides,
  };
}

// ── таблица: флаг ─────────────────────────────────────────────────────────────

test('mode: без флага на живом TTY с поддержанным терминалом — TUI (auto-default)', () => {
  assert.deepEqual(resolveMode([], null, caps()), { kind: 'tui' });
});

test('mode: без флага на TTY с неопознанным терминалом — REPL без ошибки', () => {
  // Явной просьбы о TUI нет — молчаливый строковый путь корректен: здесь, в отличие
  // от явного --tui, человек не просил полноэкранный и не ждёт объяснения.
  assert.deepEqual(resolveMode([], null, caps({ term: 'dumb' })), { kind: 'repl' });
  assert.deepEqual(resolveMode([], null, caps({ term: 'linux' })), { kind: 'repl' });
  assert.deepEqual(resolveMode([], null, caps({ term: null })), { kind: 'repl' });
  // legacy conhost: Windows без Windows Terminal.
  assert.deepEqual(resolveMode([], null, caps({ term: null, platform: 'win32' })), { kind: 'repl' });
});

test('mode: без флага на Windows Terminal — TUI (поддержанный терминал без Unix TERM)', () => {
  assert.deepEqual(
    resolveMode([], null, caps({ term: null, termProgram: 'WT', windowsTerminal: true, platform: 'win32' })),
    { kind: 'tui' },
  );
});

test('mode: --no-tui — REPL даже при поддержанном терминале', () => {
  assert.deepEqual(resolveMode(['--no-tui'], null, caps()), { kind: 'repl' });
});

test('mode: --tui + два TTY + поддержанный TERM — TUI', () => {
  for (const term of ['xterm-256color', 'screen-256color', 'tmux-256color', 'vt100']) {
    assert.deepEqual(resolveMode(['--tui'], null, caps({ term })), { kind: 'tui' }, `TERM=${term}`);
  }
});

test('mode: не-TTY — headless, что бы ни просили флаги', () => {
  assert.deepEqual(resolveMode([], null, caps({ stdinTty: false })), { kind: 'headless' });
  assert.deepEqual(resolveMode([], null, caps({ stdoutTty: false })), { kind: 'headless' });
  assert.deepEqual(resolveMode(['--no-tui'], null, caps({ stdinTty: false })), { kind: 'headless' });
  assert.deepEqual(resolveMode(['--tui'], null, caps({ stdoutTty: false })), { kind: 'headless' });
});

test('mode: TTY проверяется по обоим потокам: один TTY — не живой режим', () => {
  // Только stdin TTY (stdout — pipe): headless. Этот же случай краснеет, если
  // решение смотрит только на stdin (мутация «игнорировать stdout TTY»).
  assert.deepEqual(resolveMode(['--tui'], null, caps({ stdoutTty: false })), { kind: 'headless' });
  assert.deepEqual(resolveMode(['--tui'], null, caps({ stdinTty: false, stdoutTty: true })), { kind: 'headless' });
});

test('mode: --tui при dumb/legacy терминале — управляемая ошибка, не молчаливый REPL', () => {
  const decision = resolveMode(['--tui'], null, caps({ term: 'dumb' }));
  assert.equal(decision.kind, 'error');
  assert.ok((decision as { message: string }).message.includes('без --tui'));

  // Linux console и «unknown» TERM — тот же путь: молчаливая ставка на «сработает» здесь дороже ошибки.
  assert.equal(resolveMode(['--tui'], null, caps({ term: 'linux' })).kind, 'error');
  assert.equal(resolveMode(['--tui'], null, caps({ term: null })).kind, 'error');

  // legacy conhost: Windows без Windows Terminal.
  assert.equal(resolveMode(['--tui'], null, caps({ term: null, platform: 'win32' })).kind, 'error');
});

test('mode: Windows Terminal не отбраковывается из-за отсутствия Unix TERM', () => {
  assert.deepEqual(
    resolveMode(['--tui'], null, caps({ term: null, termProgram: 'WT', windowsTerminal: true, platform: 'win32' })),
    { kind: 'tui' },
  );
});

test('mode: --tui и --no-tui вместе — противоречие, не «последний выиграл»', () => {
  const decision = resolveMode(['--tui', '--no-tui'], null, caps());
  assert.equal(decision.kind, 'error');
  assert.ok((decision as { message: string }).message.includes('противоречат'));
});

// ── таблица: профиль (без явного флага) ──────────────────────────────────────

test('mode: профиль tui — TUI без флага; при unsupported TERM — та же управляемая ошибка', () => {
  assert.deepEqual(resolveMode([], 'tui', caps()), { kind: 'tui' });
  assert.equal(resolveMode([], 'tui', caps({ term: 'dumb' })).kind, 'error');
});

test('mode: профиль repl — REPL даже при поддержанном терминале', () => {
  assert.deepEqual(resolveMode([], 'repl', caps()), { kind: 'repl' });
});

test('mode: профиль auto — TUI только при двух TTY и поддержанном TERM; иначе REPL без ошибки', () => {
  assert.deepEqual(resolveMode([], 'auto', caps()), { kind: 'tui' });
  assert.deepEqual(resolveMode([], 'auto', caps({ term: 'dumb' })), { kind: 'repl' });
  assert.deepEqual(resolveMode([], 'auto', caps({ stdoutTty: false })), { kind: 'headless' });
});

test('mode: приоритет — флаг сильнее профиля', () => {
  assert.deepEqual(resolveMode(['--no-tui'], 'tui', caps()), { kind: 'repl' });
  assert.deepEqual(resolveMode(['--tui'], 'repl', caps()), { kind: 'tui' });
  assert.deepEqual(resolveMode(['--no-tui'], 'auto', caps()), { kind: 'repl' });
});

// ── границы возможностей ──────────────────────────────────────────────────────

test('mode: NO_COLOR гасит цвет, а не TUI', () => {
  // capabilitiesOf не читает NO_COLOR: решение о режиме от него не меняется.
  const withColor = capabilitiesOf({ TERM: 'xterm-256color' }, {
    stdin: { isTTY: true } as NodeJS.ReadStream,
    stdout: { isTTY: true } as NodeJS.WriteStream,
  });
  const noColor = capabilitiesOf({ TERM: 'xterm-256color', NO_COLOR: '1' }, {
    stdin: { isTTY: true } as NodeJS.ReadStream,
    stdout: { isTTY: true } as NodeJS.WriteStream,
  });
  assert.equal(supportsTuiTerminal(noColor), supportsTuiTerminal(withColor));
  assert.deepEqual(resolveMode(['--tui'], null, noColor), { kind: 'tui' });
});

test('mode: capabilitiesOf берёт ровно объявленные поля (TERM_PROGRAM/WT_SESSION)', () => {
  const c = capabilitiesOf(
    { TERM: 'xterm', TERM_PROGRAM: 'WT', WT_SESSION: '42' },
    { stdin: { isTTY: true } as NodeJS.ReadStream, stdout: { isTTY: false } as NodeJS.WriteStream },
  );
  assert.equal(c.term, 'xterm');
  assert.equal(c.termProgram, 'WT');
  assert.equal(c.windowsTerminal, true);
  assert.equal(c.stdoutTty, false);
  assert.equal(resolveMode(['--tui'], null, c).kind, 'headless');
});

test('mode: readModeFlag не принимает подстроки и префиксы', () => {
  assert.deepEqual(readModeFlag(['--tui-ish']), { flag: null, conflict: false });
  assert.deepEqual(readModeFlag(['--no-tui']), { flag: 'no-tui', conflict: false });
});

// ── грамматика argv (args.ts): mode-флаг — не «неизвестный флаг» ──────────────

test('mode: флаги режима проходят грамматику run и не лезут в login', () => {
  assert.deepEqual(parseArgs(['--tui']), {
    kind: 'run', serverUrl: null, projectId: null, chatId: null, personaId: null,
    text: null, json: false, quiet: false, timeoutSec: null, mode: null, model: null,
  });
  const withChoice = parseArgs(['--no-tui', '--chat', 'c1']) as Extract<ReturnType<typeof parseArgs>, { kind: 'run' }>;
  assert.equal(withChoice.kind, 'run');
  assert.equal(withChoice.chatId, 'c1');
  assert.throws(() => parseArgs(['login', '--tui']), ArgumentError);
});
