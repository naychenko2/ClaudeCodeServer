// Разбор argv headless-запуска (CLI-HL-1): positional-текст запроса и флаги
// --json/--quiet/--timeout/--mode/--model. Чистая функция: здесь нет сети, терминала и
// раннера — весь отказ разбора случается до всякого сетевого вызова.

import test from 'node:test';
import assert from 'node:assert/strict';

import { ArgumentError, parseArgs } from '../src/args.ts';
import { SESSION_MODES } from '../src/api/types.ts';

type RunArgs = Extract<ReturnType<typeof parseArgs>, { kind: 'run' }>;

/** Проверка по полям headless-вида: old-поля этих тестов не проверяют — их держат commands/mode. */
function runFields(argv: string[]): Omit<RunArgs, 'kind' | 'serverUrl' | 'projectId' | 'personaId' | 'verbose'> {
  const parsed = parseArgs(argv);
  assert.equal(parsed.kind, 'run');
  const { kind: _k, serverUrl: _s, projectId: _p, personaId: _pe, verbose: _v, ...fields } = parsed as RunArgs;
  return fields;
}

const NO_SETTINGS = { text: null, json: false, quiet: false, timeoutSec: null, mode: null, model: null };

test('headless: positional-текст после команды и без неё склеивается пробелами', () => {
  assert.deepEqual(runFields(['run', 'привет', 'мир']), { ...NO_SETTINGS, text: 'привет мир' });
  assert.deepEqual(runFields(['привет', 'мир']), { ...NO_SETTINGS, text: 'привет мир' });
  // Текст и флаги в одном argv: порядок не важен, текст остаётся текстом.
  assert.deepEqual(runFields(['run', 'привет', '--json', 'мир']), { ...NO_SETTINGS, text: 'привет мир', json: true });
  // Пустой argv — текст null: запуск без текста идёт как раньше (REPL/TUI решает mode.ts).
  assert.deepEqual(runFields([]), NO_SETTINGS);
});

// Явный «run» без непустого запроса — отказ разбора: он случается до всякой сети и до
// всякого чата (интерактивный путь раньше успевал создать чат до своего отказа).
// Без слова «run» те же формы остаются прежним запуском без текста.
test('headless: явный run без текста — отказ с использованием', () => {
  for (const argv of [['run'], ['run', '--json'], ['run', '--'], ['run', ''], ['run', '   '], ['run', '--project', 'p1']]) {
    let err: unknown = null;
    try {
      parseArgs(argv);
    } catch (e) {
      err = e;
    }
    assert.ok(err instanceof ArgumentError, `argv: ${argv.join(' ')}`);
    assert.ok(err.message.includes('Использование:'), `нет строки использования: ${err.message}`);
  }
});

// Открытие чата по id не поддерживается (решение 03.12): '--chat' — обычный
// неизвестный флаг, та же форма отказа, что у '--private', без новой логики.
test('headless: --chat — неизвестный флаг, штатный отказ без новой логики', () => {
  for (const argv of [['--chat', 'c1'], ['--chat'], ['run', 'привет', '--chat', 'c1']]) {
    let err: unknown = null;
    try {
      parseArgs(argv);
    } catch (e) {
      err = e;
    }
    assert.ok(err instanceof ArgumentError, `argv: ${argv.join(' ')}`);
    assert.ok(err.message.includes('Неизвестный флаг: --chat'), `не штатная форма отказа: ${err.message}`);
  }
});

test('headless: «--» завершает разбор флагов, текст может начинаться с «-»', () => {
  assert.deepEqual(runFields(['run', '--', '--json']), { ...NO_SETTINGS, text: '--json' });
  assert.deepEqual(runFields(['--', 'привет', '--мир']), { ...NO_SETTINGS, text: 'привет --мир' });
  // Одиночная «-» — positional-токен, не флаг.
  assert.deepEqual(runFields(['run', '-', 'x']), { ...NO_SETTINGS, text: '- x' });
});

test('headless: --json/--quiet — булевы флаги, совместимы между собой', () => {
  assert.deepEqual(runFields(['run', 'привет', '--json']), { ...NO_SETTINGS, text: 'привет', json: true });
  assert.deepEqual(runFields(['run', 'привет', '--quiet']), { ...NO_SETTINGS, text: 'привет', quiet: true });
  assert.deepEqual(runFields(['run', 'привет', '--json', '--quiet']), { ...NO_SETTINGS, text: 'привет', json: true, quiet: true });
});

test('headless: --timeout — целое секунд в границах таймера Node', () => {
  assert.equal(runFields(['run', 'привет', '--timeout', '30']).timeoutSec, 30);
  // Верхняя граница — 2^31−1 мс: 2_147_483 с ещё помещаются в интервал setTimeout.
  assert.equal(runFields(['run', 'привет', '--timeout', '2147483']).timeoutSec, 2147483);
  for (const bad of ['0', '-1', 'abc', '1.5', '']) {
    assert.throws(() => parseArgs(['run', 'привет', '--timeout', bad]), ArgumentError, `--timeout ${bad}`);
  }
  // За пределом таймера Node задержка превращается примерно в 1 мс: «2147484» — не
  // «почти месяц», а почти мгновенный обрыв; длинное число (/^\d+$/ пропускает и 10^20) — там же.
  for (const over of ['2147484', '99999999999999999999']) {
    assert.throws(() => parseArgs(['run', 'привет', '--timeout', over]), ArgumentError, `--timeout ${over}`);
  }
  assert.throws(() => parseArgs(['run', '--timeout']), ArgumentError, '--timeout без значения');
});

test('headless: --mode — только режим из SESSION_MODES', () => {
  for (const mode of SESSION_MODES) {
    assert.equal(runFields(['run', 'привет', '--mode', mode]).mode, mode);
  }
  assert.throws(() => parseArgs(['run', 'привет', '--mode', 'turbo']), ArgumentError);
  assert.throws(() => parseArgs(['run', '--mode']), ArgumentError);
});

test('headless: --model принимает строку без сетевой проверки, --model без значения — отказ', () => {
  assert.equal(runFields(['run', 'привет', '--model', 'opus']).model, 'opus');
  assert.throws(() => parseArgs(['run', '--model']), ArgumentError);
  assert.throws(() => parseArgs(['run', '--model', '']), ArgumentError);
});

test('headless: отказ разбора — с текстом использования и до всякой сети', () => {
  // ArgsError поднимается синхронно из чистого разбора: сетевого клиента здесь нет вовсе.
  for (const argv of [['--timeout', '0'], ['--timeout', 'abc'], ['--mode', 'turbo']]) {
    let err: unknown = null;
    try {
      parseArgs(argv);
    } catch (e) {
      err = e;
    }
    assert.ok(err instanceof ArgumentError, `argv: ${argv.join(' ')}`);
    assert.ok(err.message.includes('Использование:'), `нет строки использования: ${err.message}`);
  }
});

test('headless: существующие ветки не изменились', () => {
  assert.deepEqual(parseArgs(['login']), { kind: 'login', serverUrl: null });
  assert.deepEqual(parseArgs(['logout']), { kind: 'logout' });
  assert.deepEqual(parseArgs(['--help']), { kind: 'help' });
  assert.deepEqual(parseArgs(['-h']), { kind: 'help' });
  assert.deepEqual(parseArgs(['help']), { kind: 'help' });
  assert.deepEqual(parseArgs(['--version']), { kind: 'version' });
  assert.deepEqual(parseArgs(['-v']), { kind: 'version' });
  // Запуск без текста: прежние поля плюс пустой headless-вид; --tui/--no-tui по-прежнему пропускаются.
  assert.deepEqual(
    parseArgs(['--no-tui', '--project', 'p1']),
    { kind: 'run', serverUrl: null, projectId: 'p1', personaId: null, ...NO_SETTINGS },
  );
  // --verbose по-прежнему появляется только когда задан.
  const verbose = parseArgs(['--verbose']) as RunArgs;
  assert.equal(verbose.verbose, true);
  assert.ok(!('verbose' in (parseArgs([]) as RunArgs)));
});
