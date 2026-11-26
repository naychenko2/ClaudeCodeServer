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

/** npm на Windows — npm.cmd; на Unix — npm из PATH. */
function npmCommand() {
  return isWindows ? 'npm.cmd' : 'npm';
}

function runNpm(args, env, cwd) {
  // На Windows — через ComSpec с аргументами по отдельности (тот же рецепт, что в modeGlobal):
  // shell:true передаёт команду целиком одной строкой, путь с пробелом внутри неё не кавычится,
  // а cmd ещё и снимает внешние кавычки строки — путь temp-каталога разъезжается по пробелам.
  // На Unix — как было.
  const run = isWindows
    ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', npmCommand(), ...args], { encoding: 'utf8', env, cwd })
    : spawnSync(npmCommand(), args, { encoding: 'utf8', env, cwd });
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

function modeGlobal(tarball) {
  const { sandbox, env, prefix } = makeSandbox();
  if (!existsSync(tarball)) fail(`tarball не найден: ${tarball}`);
  const install = runNpm(['install', '-g', '--no-audit', '--no-fund', '--prefix', prefix, tarball], env, sandbox);
  if (install.status !== 0) fail(`глобальная установка tarball: ${install.stderr || install.stdout}`);
  const bin = findInstalledBin(prefix);
  if (bin === undefined) fail(`bin «aih» не создан установкой tarball (prefix ${prefix})`);
  // На Windows установленный bin — aih.cmd: Node 22 (после security-фикса .bat/.cmd)
  // не исполняет .cmd/.bat без шелла → ENOENT. Запускаем через ComSpec с аргументами:
  // сам путь бина — из нашего temp-каталога (внешних данных нет), Node сам экранирует
  // аргументы с пробелами, отдельного шелла для подстановки нет. На Unix — как было.
  const help = isWindows
    ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', bin, '--help'], { encoding: 'utf8', env, cwd: sandbox })
    : spawnSync(bin, ['--help'], { encoding: 'utf8', env, cwd: sandbox });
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

const { mode, arg } = readArgs(process.argv.slice(2));
if (mode === 'pack') modePack(arg);
else if (mode === 'global') modeGlobal(arg);
else modeNpx(arg);
