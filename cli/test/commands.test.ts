// Каркас S1: границы argv и санитизации вывода. Разбор slash-команд каталогов
// (/projects, /chats…) и маппинг событий появятся в S2/S3.

import test from 'node:test';
import assert from 'node:assert/strict';

import { ArgumentError, DEFAULT_SERVER_URL, normalizeServerUrl, parseArgs } from '../src/args.ts';
import { sanitizeForTerminal } from '../src/terminal/renderer.ts';

test('args: --help/-h/help и версия', () => {
  assert.deepEqual(parseArgs(['--help']), { kind: 'help' });
  assert.deepEqual(parseArgs(['-h']), { kind: 'help' });
  assert.deepEqual(parseArgs(['help']), { kind: 'help' });
  assert.deepEqual(parseArgs(['--version']), { kind: 'version' });
});

test('args: пустые argv — обычный запуск, login/logout — свои команды', () => {
  assert.deepEqual(parseArgs([]), { kind: 'run', serverUrl: null });
  assert.deepEqual(parseArgs(['login']), { kind: 'login', serverUrl: null });
  assert.deepEqual(parseArgs(['logout']), { kind: 'logout' });
});

test('args: --server нормализуется, чужой протокол и висящий флаг — ArgumentError', () => {
  assert.deepEqual(parseArgs(['login', '--server', 'https://home.test/']), { kind: 'login', serverUrl: 'https://home.test' });
  assert.equal(normalizeServerUrl('http://a.test///'), 'http://a.test');
  assert.throws(() => normalizeServerUrl('ftp://a.test'), ArgumentError);
  assert.throws(() => normalizeServerUrl('не url'), ArgumentError);
  assert.throws(() => parseArgs(['login', '--server']), ArgumentError);
  assert.throws(() => parseArgs(['logout', '--server', 'http://a.test']), ArgumentError);
  assert.throws(() => parseArgs(['чаты']), ArgumentError);
});

test('args: пароль и JWT не имеют места в argv — ни флага, ни поля для них', () => {
  // Скрытый prompt и тело POST живут в auth.ts; args.ts знает только команды и --server.
  assert.throws(() => parseArgs(['login', '--password', 'секрет']), ArgumentError);
  assert.throws(() => parseArgs(['login', '--token', 'jwt']), ArgumentError);
  assert.throws(() => parseArgs(['run', '-p', 'секрет']), ArgumentError);
  assert.equal(DEFAULT_SERVER_URL, 'http://localhost:5000');
});

test('renderer: ANSI/OSC/DCS вырезаются, текст и перевод строк остаются', () => {
  assert.equal(sanitizeForTerminal('\x1b[31mкрасный\x1b[0m текст'), 'красный текст');
  assert.equal(sanitizeForTerminal('\x1b]0;заголовок\x07метка'), 'метка');
  assert.equal(sanitizeForTerminal('\x1b]52;c;YQ==\x1b\\буфер'), 'буфер');
  assert.equal(sanitizeForTerminal('\x1bP1;данные\x1b\\остаток'), 'остаток');
  assert.equal(sanitizeForTerminal('строка\nвторая\tтаб'), 'строка\nвторая\tтаб');
  assert.equal(sanitizeForTerminal('x\x00y\x0bz\x1f\x7fw'), 'xyzw');
  // Одиночный ESC без последовательности не остаётся в выводе.
  assert.equal(sanitizeForTerminal('a\x1bb'), 'ab');
});
