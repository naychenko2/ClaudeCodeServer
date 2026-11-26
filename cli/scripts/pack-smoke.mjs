#!/usr/bin/env node
// Smoke дистрибуции пакета (S5): проверяет, что tarball самодостаточен без исходников.
//
// Режимы (по одному запуску — свой изолированный temp-каталог):
//   --mode pack <pack.json> — сверка состава пакета по выводу `npm pack --json`
//                (allow-list: dist/**.js, package.json, README.md; при наличии — лицензия).
//                src/**, test/**, node_modules/**, *.tgz, coverage и учётные данные — провал.
//   --mode global <tarball> — установка tarball глобально (--prefix в temp-каталог) и запуск bin `aih --help`.
//   --mode npx <tarball>    — запуск `npx --package <tarball> -- aih --help` со своим npm-кэшем.
//
// Каждый запуск global/npx создаёт СВОЙ temp-каталог и подставляет в него HOME/XDG_CONFIG_HOME/
// LOCALAPPDATA/APPDATA и npm-кэш: два параллельных smoke с одним tarball не делят ни
// профилей (config/credentials), ни кэша. Живой стенд не нужен: `--help` не выходит в сеть.
// Успех — код 0 и строка `smoke <mode>=ok`; провал — код 1 с одной причиной.

import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const isWindows = process.platform === 'win32';
/** Префикс temp-каталога: по нему видно в логе, что запуски не пересекаются. */
const SANDBOX_PREFIX = 'aih-pack-smoke-';
/** Якорь справки `aih --help`: без неё smoke не считает запуск успешным. */
const HELP_MARKERS = ['aih', 'Использование'];

function fail(message) {
  console.error(`FAIL ${message}`);
  process.exit(1);
}

function readArgs(argv) {
  const index = argv.indexOf('--mode');
  if (index < 0) fail('нужен --mode pack|global|npx');
  const mode = argv[index + 1];
  if (mode !== 'pack' && mode !== 'global' && mode !== 'npx') {
    fail(`неизвестный режим «${mode ?? ''}»; нужен pack, global или npx`);
  }
  const rest = argv.filter((_, i) => i < index || i > index + 1);
  const arg = rest[0];
  if (!arg) fail(mode === 'pack' ? 'нужен путь к выводу npm pack --json' : 'нужен путь к tarball');
  return { mode, arg: path.resolve(arg) };
}

/**
 * Скрытый сегмент пути: имя файла или каталога начинается с точки.
 * tsc такого не порождает, значит `dist/.hidden.js` и `dist/api/.hidden.js` в
 * tarball — мусор, а не вывод сборки.
 */
function isHiddenSegment(p) {
  return p.split('/').some((segment) => segment.startsWith('.'));
}

/**
 * Allow-list пакета (c2): всё остальное в tarball — провал.
 *
 * Под `dist` лежит дерево вывода tsc КАК ЕСТЬ: `src` раскладывается по подкаталогам,
 * поэтому штатный tarball содержит `dist/api/client.js`, `dist/hub/client.js`,
 * `dist/terminal/*.js` и т.д. Вложенность поэтому разрешена — запрещать её значило бы
 * выкинуть из пакета почти все модули. Отсекаются только скрытые сегменты пути.
 */
const ALLOWED = [
  /^dist\/.*\.js$/,
  /^package\.json$/,
  /^README\.md$/,
  /^(LICENSE|LICENCE|LICENSE\.md)$/,
];

/** Путь допустим в tarball: входит в allow-list и не содержит скрытых сегментов. */
function isAllowedPackagePath(p) {
  return ALLOWED.some((rule) => rule.test(p)) && !isHiddenSegment(p);
}

function modePack(jsonPath) {
  let info;
  try {
    // BOM возможен: на Windows перенаправление `>` в некоторых оболочках его добавляет,
    // и JSON.parse на нём падает. Снимаем первый символ, если это BOM.
    const raw = readFileSync(jsonPath, 'utf8');
    const parsed = JSON.parse(raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw);
    info = Array.isArray(parsed) ? parsed[0] : parsed;
  } catch (err) {
    fail(`${jsonPath} не читается как вывод npm pack --json: ${err.message}`);
  }
  const files = (info.files ?? []).map((file) => file.path);
  if (files.length === 0) fail('в пакете нет ни одного файла');
  const foreign = files.filter((p) => !isAllowedPackagePath(p));
  if (foreign.length > 0) fail(`вне allow-list: ${foreign.join(', ')}`);
  if (!files.includes('package.json')) fail('в пакете нет package.json');
  if (!files.some((p) => isAllowedPackagePath(p) && p.startsWith('dist/') && p.endsWith('.js'))) {
    fail('в пакете нет dist/**/*.js');
  }
  console.log(`smoke pack=ok files=${files.length} tarball=${info.filename ?? ''}`);
}

/**
 * Путь к npm-cli.js установленного npm.
 *
 * На Windows `npm.cmd` исполняется только через ComSpec, а тот разбирает строку и
 * ломает аргументы с cmd-метасимволами: `&`, `|`, `<`, `>` рвут команду, `%` раскрывается
 * как переменная, а `^` теряется внутри кавычек, которые Node добавляет к путям с
 * пробелами. Поэтому npm на Windows запускается node-процессом напрямую.
 *
 * Путь не хардкодим: сначала `npm_execpath`, который npm сам ставит запущенному скрипту,
 * затем штатные места установки рядом с текущим node — `<node>/node_modules/npm/bin`
 * (официальный установщик Windows) и `<node>/lib/node_modules/npm/bin` (Unix/архив).
 */
export function resolveNpmCli(env = process.env, execPath = process.execPath) {
  const candidates = [];
  if (typeof env.npm_execpath === 'string' && /npm-cli\.js$/i.test(env.npm_execpath)) {
    candidates.push(env.npm_execpath);
  }
  const nodeDir = path.dirname(execPath);
  candidates.push(path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  candidates.push(path.join(nodeDir, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  return candidates.find((candidate) => existsSync(candidate));
}

/**
 * Спецификация запуска npm. Windows — `node <npm-cli.js> …`: cmd и его метасимволы
 * не участвуют, аргументы доходят до npm как есть. Unix — npm из PATH.
 *
 * Экспорт — ради теста: ветку Windows на Linux исполнить нечем, проверяется форма команды.
 */
export function npmSpawnSpec(args, env = process.env, platform = process.platform, execPath = process.execPath) {
  if (platform !== 'win32') return { command: 'npm', args: [...args] };
  const cli = resolveNpmCli(env, execPath);
  if (cli === undefined) {
    throw new Error(
      `не найден npm-cli.js (npm_execpath=${env.npm_execpath ?? 'не задан'}, ` +
        `искали рядом с ${path.dirname(execPath)})`,
    );
  }
  return { command: execPath, args: [cli, ...args] };
}

function runNpm(args, env, cwd) {
  let spec;
  try {
    spec = npmSpawnSpec(args, env);
  } catch (err) {
    fail(err.message);
  }
  const run = spawnSync(spec.command, spec.args, { encoding: 'utf8', env, cwd });
  if (run.error) fail(`npm ${args.join(' ')}: ${run.error.message}`);
  return run;
}

/** Чистый temp-каталог со своими HOME/XDG/LocalAppData и npm-кэшем. */
function makeSandbox() {
  const sandbox = mkdtempSync(path.join(os.tmpdir(), SANDBOX_PREFIX));
  const dirs = {
    xdg: path.join(sandbox, 'xdg'),
    appdata: path.join(sandbox, 'appdata'),
    npmCache: path.join(sandbox, 'npm-cache'),
    prefix: path.join(sandbox, 'prefix'),
  };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  const env = {
    ...process.env,
    HOME: sandbox,
    USERPROFILE: sandbox,
    XDG_CONFIG_HOME: dirs.xdg,
    LOCALAPPDATA: dirs.appdata,
    APPDATA: dirs.appdata,
    npm_config_cache: dirs.npmCache,
    npm_config_userconfig: path.join(sandbox, 'npmrc'),
    npm_config_prefix: dirs.prefix,
  };
  return { sandbox, env, prefix: dirs.prefix };
}

/** Путь bin после глобальной установки: Unix — prefix/bin, Windows — шимы у prefix. */
function findInstalledBin(prefix) {
  const candidates = isWindows
    ? [path.join(prefix, 'aih.cmd'), path.join(prefix, 'aih')]
    : [path.join(prefix, 'bin', 'aih')];
  return candidates.find((candidate) => existsSync(candidate));
}

function checkHelpText(stdout) {
  const missing = HELP_MARKERS.filter((marker) => !stdout.includes(marker));
  if (missing.length > 0) fail(`в выводе --help нет «${missing.join('», «')}»`);
}

/**
 * Командная строка для запуска установленного бина на Windows.
 *
 * Установка tarball создаёт `prefix/aih.cmd`, а Node 22 (после security-фикса
 * `.bat`/`.cmd`) не исполняет его без шелла → ENOENT. Запускаем через ComSpec.
 *
 * `cmd /d /s /c` снимает ПЕРВУЮ и ПОСЛЕДНЮЮ кавычки строки всегда (исключение
 * «кавычки вокруг имени исполняемого файла сохраняются» со `/s` не действует),
 * поэтому путь бина оборачивается ДВОЙНОЙ парой: внешнюю снимает cmd, внутренняя
 * держит путь одним токеном. Без этого путь с пробелом — а temp-каталог
 * пользователя Windows вполне может его содержать — разъезжается по пробелам.
 * Обычное экранирование Node здесь не годится: оно
 * экранирует вложенные кавычки обратной косой, которой cmd не понимает,
 * поэтому флаг `windowsVerbatimArguments` выключает его и строку собираем сами.
 *
 * Экспорт — ради теста формы команды: на Linux ветку cmd исполнить нечем.
 */
export function windowsBinSpawn(command, args) {
  const inner = args
    .map((arg) => (/[\s"&|<>^()%!]/.test(arg) ? `"${arg.replaceAll('"', '""')}"` : arg))
    .join(' ');
  return {
    command: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', `""${command}"${inner ? ` ${inner}` : ''}"`],
    options: { windowsVerbatimArguments: true },
  };
}

/** Запуск бина: Windows — через ComSpec (см. windowsBinSpawn), Unix — напрямую. */
function runBin(bin, args, env, cwd) {
  if (!isWindows) return spawnSync(bin, args, { encoding: 'utf8', env, cwd });
  const spec = windowsBinSpawn(bin, args);
  return spawnSync(spec.command, spec.args, { ...spec.options, encoding: 'utf8', env, cwd });
}

function modeGlobal(tarball) {
  const { sandbox, env, prefix } = makeSandbox();
  if (!existsSync(tarball)) fail(`tarball не найден: ${tarball}`);
  const install = runNpm(['install', '-g', '--no-audit', '--no-fund', '--prefix', prefix, tarball], env, sandbox);
  if (install.status !== 0) fail(`глобальная установка tarball: ${install.stderr || install.stdout}`);
  const bin = findInstalledBin(prefix);
  if (bin === undefined) fail(`bin «aih» не создан установкой tarball (prefix ${prefix})`);
  const help = runBin(bin, ['--help'], env, sandbox);
  if (help.error) fail(`запуск bin: ${help.error.message}`);
  if (help.status !== 0) fail(`aih --help вернул код ${help.status}: ${help.stderr}`);
  checkHelpText(help.stdout);
  console.log(`smoke global=ok bin=${bin} sandbox=${sandbox}`);
}

function modeNpx(tarball) {
  const { sandbox, env } = makeSandbox();
  if (!existsSync(tarball)) fail(`tarball не найден: ${tarball}`);
  const run = runNpm(['exec', '--yes', '--package', tarball, '--', 'aih', '--help'], env, sandbox);
  if (run.status !== 0) fail(`npx по tarball вернул код ${run.status}: ${run.stderr || run.stdout}`);
  checkHelpText(run.stdout);
  console.log(`smoke npx=ok sandbox=${sandbox}`);
}

// Запуск только при прямом вызове: модуль импортируется тестом формы Windows-команды.
const isEntryPoint =
  process.argv[1] !== undefined && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isEntryPoint) {
  const { mode, arg } = readArgs(process.argv.slice(2));
  if (mode === 'pack') modePack(arg);
  else if (mode === 'global') modeGlobal(arg);
  else modeNpx(arg);
}
