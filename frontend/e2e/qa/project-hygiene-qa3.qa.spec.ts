// QA-приёмка волны правок «Гигиены диска» (QA-3, задача 99542edc): гейт простоя (S11),
// персист режима/паузы (S12), панель источника режима (S13) и честная подпись DryRun
// с тач-целями (S10-д). Фикстура и стенд — те же, что в v1/v2 (project-hygiene*.qa.spec.ts):
// appsettings.Local.json стенда + setup-скрипт. Прогон — по invoking'ам с --grep:
// между «до рестарта» и «после рестарта» стенд перезапускается вне спеки (маркер-файл).
import fs from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, login, type Api } from './helpers';
import { D, SHOTS } from './project-hygiene-helpers';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:5642';
const IDLE_FILE = '/tmp/ccs-hygiene-qa3-idle.json';
const PLAN_FILE = '/tmp/ccs-hygiene-qa3-plan.json';
const RESTART_MARKER = '/tmp/ccs-hygiene-qa3-restart.pending';
const EXTRA_TREES = ['mx1', 'mx2', 'mx3', 'mx4', 'mx5', 'mx6'];
const TREE = (name: string) => `${D}/qa-trees/${name}`;

// ── Белый список гейта S17: спека ведёт OnlyProjects конфига стенда сама ────────
// PUT mode=on требует непустого WorktreeCleanup:OnlyProjects (иначе 409
// only_projects_required, решение R-S17). Id фикстурных проектов спека узнаёт
// только из API после их создания, поэтому заранее вписать список в конфиг нельзя —
// вписываем из кода. Id стабилен в рамках фазы (ensure находит проект по rootPath),
// но afterAll каждой фазы удаляет проекты, и следующая фаза создаёт их заново с
// новыми id — поэтому beforeAll каждой фазы актуализирует список. Файл конфига
// стенда перечитывается сервером на лету (reloadOnChange) — рестарт не нужен.
const STAND_CONFIG = path.resolve(HERE, '../../../backend/ClaudeHomeServer/appsettings.Local.json');

// Смена OnlyProjects в конфиге стенда; null — снять список (негативная сторона гейта)
function setWhitelist(ids: string[] | null): void {
  let cfg: { WorktreeCleanup?: Record<string, unknown> };
  try {
    cfg = JSON.parse(fs.readFileSync(STAND_CONFIG, 'utf8'));
  } catch (e) {
    throw new Error(`не читается конфиг стенда ${STAND_CONFIG}: ${e}`);
  }
  cfg.WorktreeCleanup = { ...cfg.WorktreeCleanup, OnlyProjects: ids };
  fs.writeFileSync(STAND_CONFIG, JSON.stringify(cfg, null, 2) + '\n');
}

// Опрос до перечитывания конфига сервером: единственный зонд состояния белого
// списка в памяти — сам PUT mode=on (DryRun/Off гейт не трогает). Промежуточные
// 200 безвредны: ставят тот же On, который финальный PUT и так поставит.
// blocked=true — ждём 409 (список снят), false — ждём 200 (список появился).
async function waitGate(blocked: boolean): Promise<{ status: number; body: Record<string, unknown> }> {
  for (let i = 0; i < 25; i++) {
    const r = await raw!.put('/api/admin/hygiene/settings', {
      headers: { Authorization: `Bearer ${token}` }, data: { mode: 'on' },
    });
    const text = await r.text();
    let body: Record<string, unknown> = {};
    try { body = text ? JSON.parse(text) : {}; } catch { /* не JSON — вернём пустое тело */ }
    const res = { status: r.status(), body };
    const done = blocked ? res.status === 409 : res.status === 200;
    if (done) return res;
    await new Promise(resolve => setTimeout(resolve, 600));
  }
  throw new Error(`конфиг стенда не перечитан: белый список ${blocked ? 'не снялся' : 'не появился'} в памяти сервера`);
}

const uiErrs = (errs: string[]): string[] =>
  errs.filter(e => !e.includes('503')
    && !/net::ERR_(QUIC_|NETWORK_CHANGED|TIMED_OUT|CONNECTION_RESET|INTERNET_DISCONNECTED)/.test(e)
    && !e.includes('Failed to complete negotiation with the server')
    && !e.includes('Failed to start the connection'));

let token = '';
let raw: APIRequestContext | null = null;
let client: Api;
let ctx: BrowserContext;
let shared: Page;
let demoId = '';
let brokenId = '';
let busyPid = 0;

// ── Фикстура: setup-скрипт + обогащение (6 влитых чистых деревьев для сверки плана) ──

function enrichFixture(): void {
  const repo = `${D}/qa-repo`;
  const env = {
    ...process.env,
    GIT_AUTHOR_DATE: '2026-11-20T11:10:00',
    GIT_COMMITTER_DATE: '2026-11-20T11:10:00',
  };
  // Ветки обогащения переживают setup-скрипт (он сносит только qa-trees) — сносим явно
  for (const name of EXTRA_TREES) {
    try { execFileSync('git', ['-C', repo, 'branch', '-D', `feature/${name}`], { stdio: 'pipe' }); } catch { /* не было */ }
  }
  for (const name of EXTRA_TREES) {
    if (fs.existsSync(TREE(name))) continue;
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '-b', `feature/${name}`, TREE(name)], { env });
    fs.writeFileSync(`${TREE(name)}/file.txt`, `${name}\n`);
    execFileSync('git', ['-C', TREE(name), 'add', 'file.txt'], { env });
    execFileSync('git', ['-C', TREE(name), '-c', 'user.name=QA', '-c', 'user.email=qa@local', 'commit', '-q', '-m', name], { env });
    // Merge в main фиксированной датой; reflog main не участвует в простое дерева
    // (S11 меряет по сигналам самого дерева — per-worktree gitDir)
    const mergeEnv = { ...process.env, GIT_AUTHOR_DATE: '2026-11-20T11:15:00', GIT_COMMITTER_DATE: '2026-11-20T11:15:00' };
    execFileSync('git', ['-C', repo, 'merge', '-q', '--no-ff', `feature/${name}`, '-m', `merge ${name}`], { env: mergeEnv });
  }
  // Старые mtime всем деревьям И их per-worktree gitdir'ам (repo/.git/worktrees/<имя>/):
  // без последнего HEAD/index свежесозданного gitdir дают простой = сейчас,
  // и дерево уходит в «правки моложе порога» вместо кандидата
  const touchOld = (root: string): void => {
    try { execFileSync('find', [root, '-exec', 'touch', '-d', '2026-11-20 12:00', '{}', '+'], { stdio: 'pipe' }); } catch { /* нет find */ }
  };
  touchOld(`${D}/qa-trees`);
  touchOld(`${D}/qa-repo/.git/worktrees`);
  // Новые записи reflog деревьев берутся из GIT_COMMITTER_DATE (11:10) — старше порога

}

// Занятое дерево: держатель с cwd внутри (проба /proc считает дерево занятым).
// 2 ч — переживает все вызыва'ы приёмки; гасим только по своему PID.
function makeBusy(): void {
  const p = spawn('/bin/sleep', ['7200'], { cwd: TREE('busy'), detached: true, stdio: 'ignore' });
  busyPid = p.pid ?? 0;
}

function killBusy(): void {
  if (busyPid) { try { process.kill(-busyPid); } catch { /* уже умер */ } }
  busyPid = 0;
}

// ── UI-хелперы (из v2) ──────────────────────────────────────────────────────────

async function uiLogin(page: Page, user: string, pass: string): Promise<void> {
  await page.goto('/#/home');
  await page.waitForTimeout(1500);
  await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
  await page.reload();
  await page.waitForTimeout(2500);
  const userInput = page.locator('input[placeholder="Имя пользователя"]').first();
  await expect(userInput, 'форма входа видна').toBeVisible({ timeout: 20000 });
  for (let attempt = 1; attempt <= 4; attempt++) {
    await userInput.fill(user);
    await page.locator('input[placeholder="Пароль"]').first().fill(pass);
    const clicked = await page.getByRole('button', { name: /Войти|Вхожу/ }).first()
      .click({ force: true, timeout: 8000 }).then(() => true).catch(() => false);
    if (!clicked) { await page.reload(); await page.waitForTimeout(2500); continue; }
    await page.waitForTimeout(6000);
    if (await page.locator('input[placeholder="Имя пользователя"]').count() === 0) return;
    await page.waitForTimeout(15000);
  }
  throw new Error('вход не удался');
}

// После рестарта стенда: токен мог протухнуть — перелогин только если форма вернулась
async function ensureLogin(page: Page): Promise<void> {
  await page.goto('/#/home');
  await page.reload();
  await page.waitForTimeout(3000);
  if (await page.locator('input[placeholder="Имя пользователя"]').count() > 0) {
    await uiLogin(page, 'admin', 'qa-hygiene');
  }
}

async function dismissProjectOnboarding(page: Page): Promise<void> {
  const later = page.getByRole('button', { name: 'Позже' });
  if (await later.count() > 0 && await later.isVisible().catch(() => false)) {
    await later.click();
    await page.waitForTimeout(600);
  }
}

async function clickRailHygiene(page: Page): Promise<void> {
  await page.evaluate(() => {
    (document.querySelector('[data-rail-item="hygiene"] button') as HTMLElement | null)?.click();
  });
  await page.waitForTimeout(1500);
}

async function openRailPanel(page: Page, projectId: string): Promise<void> {
  await page.goto(`/#/project/${projectId}`);
  await page.reload();
  await page.waitForTimeout(4000);
  await dismissProjectOnboarding(page);
  if (!(await page.getByTestId('hygiene-panel').isVisible())) {
    await clickRailHygiene(page);
  }
  await expect(page.getByTestId('hygiene-panel'), 'панель в рельсе открылась').toBeVisible({ timeout: 15000 });
}

// Раскрытие «Режим уборки» по индексу 3 (четвёртое раскрытие)
async function openModeDisclosure(page: Page): Promise<void> {
  await page.getByRole('button', { name: /Режим уборки/ }).click();
  await page.waitForTimeout(400);
}

async function openMobileHygiene(page: Page): Promise<void> {
  await page.setViewportSize({ width: 360, height: 780 });
  // Мобильный каркас (mobile-unified-ui): у страницы проекта рельсы нет, а в шторке
  // панелей у «Гигиены» честная заглушка «Панель на компьютере» — прежний путь
  // (раздел «Ещё» → пункт меню, затем рельс проекта) удалён. Живой мобильный вход
  // в ту же панель — меню аватара хаба («Гигиена диска» → та же полноэкранная
  // оболочка HygieneModal и то же тело HygienePanel isMobile).
  // Раздел «Ещё» (а не «Главная» — там на телефоне вложенная шапка без аватара):
  // здесь живёт шапка хаба с меню пользователя
  await page.goto('/#/more');
  await page.reload();
  await page.waitForTimeout(4000);
  await page.locator('[aria-label^="Меню пользователя"]').first().click();
  const item = page.getByRole('menuitem', { name: 'Гигиена диска' });
  await expect(item, 'пункт «Гигиена диска» в меню аватара').toBeVisible({ timeout: 8000 });
  await item.click();
  await expect(page.getByTestId('hygiene-panel'), 'тело панели на 360').toBeVisible({ timeout: 15000 });
}

// Аудит ширины 360 внутри панели: переполнения, обрезка, цели < 40 px
async function audit360(page: Page): Promise<{ issues: string[]; overflow: number; small: string[]; statusHeight: number }> {
  return page.evaluate(() => {
    const root = document.querySelector('[data-testid="hygiene-panel"]');
    if (!root) return { issues: ['панель не найдена'], overflow: -1, small: [] as string[], statusHeight: -1 };
    const issues: string[] = [];
    const small: string[] = [];
    let maxOverflow = 0;
    const all = root.querySelectorAll<HTMLElement>('button, [role="button"], a, input, select');
    for (const el of Array.from(all)) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (r.height < 40 || r.width < 40) {
        small.push(`${el.tagName}:${(el.textContent ?? '').slice(0, 20)} = ${Math.round(r.width)}x${Math.round(r.height)}`);
      }
      if (r.right > window.innerWidth + 1) maxOverflow = Math.max(maxOverflow, r.right - window.innerWidth);
    }
    if (document.documentElement.scrollWidth > window.innerWidth + 1) {
      issues.push(`документ шире окна: ${document.documentElement.scrollWidth} > ${window.innerWidth}`);
    }
    const pr = root.getBoundingClientRect();
    if (pr.right > window.innerWidth + 1) issues.push(`панель шире окна: ${Math.round(pr.right)} > ${window.innerWidth}`);
    let clipped = 0;
    for (const el of Array.from(root.querySelectorAll<HTMLElement>('span, div'))) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (el.scrollWidth > el.clientWidth + 2 && r.right > window.innerWidth + 1) clipped++;
    }
    if (clipped > 0) issues.push(`обрезанных листьев за краем: ${clipped}`);
    const status = root.querySelector('[data-testid="hygiene-status"]');
    return { issues, overflow: maxOverflow, small, statusHeight: status ? Math.round(status.getBoundingClientRect().height) : -1 };
  });
}

async function getSnapshot(): Promise<Record<string, unknown>> {
  return client.get<Record<string, unknown>>('/api/admin/hygiene');
}

// ── Прогон ─────────────────────────────────────────────────────────────────────

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ request, playwright, browser }) => {
  test.setTimeout(300_000);
  execFileSync('bash', [path.join(HERE, 'project-hygiene-setup.sh')], { stdio: 'pipe' });
  enrichFixture();
  makeBusy();

  token = await login(request);
  raw = await playwright.request.newContext({ baseURL: BASE });
  client = api(raw, token);
  fs.mkdirSync(SHOTS, { recursive: true });

  const ensure = async (name: string, rootPath: string, create: boolean): Promise<string> => {
    const list = await client.get<Array<{ id: string; rootPath: string }>>('/api/projects');
    const found = list.find(p => p.rootPath === rootPath);
    if (found) return found.id;
    await client.post('/api/projects', { name, rootPath, createDirectory: create });
    const list2 = await client.get<Array<{ id: string; rootPath: string }>>('/api/projects');
    return list2.find(p => p.rootPath === rootPath)!.id;
  };
  demoId = await ensure('qa-hygiene-demo', `${D}/qa-repo`, false);
  brokenId = await ensure('qa-hygiene-broken', `${D}/qa-broken`, true);
  // R-S17: спека ведёт белый список сама — актуализирует OnlyProjects текущим id
  setWhitelist([demoId]);

  ctx = await browser.newContext({ viewport: { width: 1280, height: 2200 }, baseURL: BASE });
  shared = await ctx.newPage();
  await uiLogin(shared, 'admin', 'qa-hygiene');
});

test.afterAll(async ({ request }) => {
  killBusy();
  const cleanup = api(request, token);
  // Между «до рестарта» и «сразу после рестарта» панельный оверрайд (режим On из панели)
  // должен пережить конец вызыва'а — сброс только когда маркера рестарта нет
  const keepSettings = fs.existsSync(RESTART_MARKER);
  if (!keepSettings) {
    try { await cleanup.del('/api/admin/hygiene/settings'); } catch { /* best effort */ }
  }
  if (demoId) try { await cleanup.del(`/api/projects/${demoId}`); } catch { /* best effort */ }
  if (brokenId) try { await cleanup.del(`/api/projects/${brokenId}`); } catch { /* best effort */ }
  if (!keepSettings) try { fs.rmSync(RESTART_MARKER, { force: true }); } catch { /* нет файла */ }
  await ctx?.close();
  await raw?.dispose();
});

// ── 1а. Скан №1: гейт простоя — «Влитое чистое дерево» > 0 ──────────────────────

test('Гейт простоя: скан №1 — категория «Влитое чистое дерево» больше нуля', async () => {
  test.setTimeout(590_000);
  // Свежий скан перезаписывает inventory.json
  const scanResp = await raw!.post('/api/admin/hygiene/scan', {
    headers: { Authorization: `Bearer ${token}` }, timeout: 590_000,
  });
  expect(scanResp.status(), 'POST scan → 200').toBe(200);
  const scanBody = await scanResp.json() as {
    projects: Array<{ projectName: string; ownerName: string | null; trees: Array<{ path: string; lastActivityUtc: string | null; reason: string | null; decision: string | null }> }>;
    categories: Array<{ id: number; name: string; count: number }>;
  };
  const demo = scanBody.projects.find(p => p.projectName === 'qa-hygiene-demo');
  expect(demo, 'demo в снимке').toBeTruthy();
  expect(demo!.ownerName, 'ownerName у demo = admin').toBe('admin');

  // Главное: влитые чистые деревья появились в категории 2 (до правки — 0:
  // свежий коммит в main держал все влитые деревья через время коммита основного дерева)
  const merged = scanBody.categories.find(c => c.id === 2);
  expect(merged, 'категория 2 в ответе').toBeTruthy();
  expect(merged!.count, `«Влитое чистое дерево» > 0 (показано ${merged!.count})`).toBeGreaterThan(0);
  const artifactsCat = scanBody.categories.find(c => c.id === 1);
  expect(artifactsCat!.count, 'категория «Артефакты» тоже с кандидатами').toBeGreaterThan(0);

  // Причины: влитые деревья — «ветка влита, дерево чистое»
  const mergedTrees = demo!.trees.filter(t => t.reason === 'ветка влита, дерево чистое');
  expect(mergedTrees.length, 'влитых деревьев в снимке ≥ 7 (6 обогащения + merged)').toBeGreaterThanOrEqual(7);

  // Снимок простоя для сравнения со сканом №2 (простой не должен «молодеть»)
  const idleMap: Record<string, string | null> = {};
  for (const t of demo!.trees) idleMap[t.path] = t.lastActivityUtc;
  fs.writeFileSync(IDLE_FILE, JSON.stringify(idleMap));
});

// ── 1б. Скан №2: гигиена сама не двигает простой ───────────────────────────────

test('Гейт простоя: скан №2 — простой деревьев не «молодеет» после скана', async () => {
  test.setTimeout(590_000);
  const before = JSON.parse(fs.readFileSync(IDLE_FILE, 'utf8')) as Record<string, string | null>;
  const scanResp = await raw!.post('/api/admin/hygiene/scan', {
    headers: { Authorization: `Bearer ${token}` }, timeout: 590_000,
  });
  expect(scanResp.status(), 'POST scan → 200').toBe(200);
  const scanBody = await scanResp.json() as {
    projects: Array<{ projectName: string; trees: Array<{ path: string; lastActivityUtc: string | null }> }>;
  };
  const demo = scanBody.projects.find(p => p.projectName === 'qa-hygiene-demo');
  expect(demo, 'demo в снимке').toBeTruthy();
  const after: Record<string, string | null> = {};
  for (const t of demo!.trees) after[t.path] = t.lastActivityUtc;
  expect(Object.keys(after).sort(), 'набор деревьев тот же').toEqual(Object.keys(before).sort());
  const drifted = Object.keys(before).filter(k => before[k] !== after[k]);
  expect(drifted, `простой не изменился ни на одном дереве (уехали: ${drifted.join(', ')})`).toEqual([]);
});

// ── 2. План: только влитые чистые деревья без держателей; сверка по 4 условиям ──

test('План: непустой, без держателей; сверка кандидатов по 4 условиям', async () => {
  const planResp = await raw!.post('/api/admin/hygiene/plan', {
    headers: { Authorization: `Bearer ${token}` }, data: { projectIds: null }, timeout: 120_000,
  });
  expect(planResp.status(), 'POST plan → 200').toBe(200);
  const plan = await planResp.json() as {
    planId: string;
    items: Array<{ projectId: string; treePath: string; head: string; action: string; reason: string }>;
  };
  expect(plan.items.length, 'план непустой').toBeGreaterThan(0);

  // Занятое дерево в плане НЕТ (держатель — процесс с cwd внутри)
  const busyInPlan = plan.items.filter(i => i.treePath === TREE('busy'));
  expect(busyInPlan, 'занятое дерево не в плане').toEqual([]);

  // Всё остальное — по действию
  const removes = plan.items.filter(i => i.action === 'RemoveWorktree');
  const cleans = plan.items.filter(i => i.action === 'CleanArtifacts');
  expect(removes.length, 'в плане есть влитые чистые деревья').toBeGreaterThanOrEqual(7);
  expect(cleans.length, 'артефактное дерево — кандидатом очистки').toBe(1);

  // Сверка каждого RemoveWorktree-кандидата по четырём условиям
  const repo = `${D}/qa-repo`;
  const whitelist = ['bin', 'obj', 'node_modules', 'dist', 'TestResults', '.vs'];
  const holdersOf = (treePath: string): string[] => {
    const found: string[] = [];
    for (const pidDir of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(pidDir)) continue;
      try {
        const cwd = fs.readlinkSync(`/proc/${pidDir}/cwd`);
        if (cwd === treePath || cwd.startsWith(`${treePath}/`)) found.push(pidDir);
      } catch { /* процесс умер или не дал */ }
    }
    return found;
  };
  const rows: string[] = [];
  for (const item of removes.slice(0, 10)) {
    const statusRun = execFileSync('git', ['--no-optional-locks', '-C', item.treePath, 'status', '--porcelain'], { stdio: 'pipe' }).toString();
    const ignoredRun = execFileSync('git', ['--no-optional-locks', '-C', item.treePath, 'status', '--porcelain', '--ignored=matching'], { stdio: 'pipe' }).toString()
      .split('\n').filter(l => l.startsWith('!!')).map(l => l.slice(3).replace(/\/$/, ''));
    const outside = ignoredRun.filter(p => !p.split('/').slice(0, -1).some(seg => whitelist.includes(seg)));
    const holders = holdersOf(item.treePath);
    // merge-base --is-ancestor: execFileSync бросает при ненулевом коде — успех = «влито»
    execFileSync('git', ['-C', repo, 'merge-base', '--is-ancestor', item.head, 'main'], { stdio: 'pipe' });
    expect(true, `${item.treePath}: влито в main`).toBe(true);
    expect(statusRun, `${item.treePath}: чисто`).toBe('');
    expect(outside, `${item.treePath}: ignored вне белого списка`).toEqual([]);
    expect(holders, `${item.treePath}: держателей нет`).toEqual([]);
    rows.push(`${item.treePath} | ${item.head.slice(0, 7)} | влито ✓ | чисто ✓ | ignored ${ignoredRun.length === 0 ? '∅' : ignoredRun.length} ⊆ белый список | держателей нет ✓ | ${item.reason}`);
  }
  for (const r of rows) console.log(`[сверка] ${r}`);
  console.log(`[сверка] CleanArtifacts: ${cleans.map(c => `${c.treePath} (${c.reason})`).join('; ')}`);
  fs.writeFileSync(PLAN_FILE, JSON.stringify(plan));
});

// ── 3. GET: старые поля и новые modeSource/pauseSource/configMode ──────────────

test('GET: старые поля на месте + новые modeSource/pauseSource/configMode', async () => {
  const s = await getSnapshot();
  for (const old of ['mode', 'enabled', 'disk', 'lastPass', 'nextPass', 'pauseUntil', 'categories', 'projects']) {
    expect(s[old] !== undefined, `старое поле ${old} на месте`).toBe(true);
  }
  for (const nw of ['configMode', 'modeSource', 'pauseSource', 'settingsUpdatedAt', 'settingsUpdatedBy']) {
    expect(s[nw] !== undefined, `новое поле ${nw} на месте`).toBe(true);
  }
  expect(s.mode, 'режим DryRun (конфиг)').toBe('DryRun');
  expect(s.configMode, 'configMode = DryRun').toBe('DryRun');
  expect(s.modeSource, 'источник режима — конфиг').toBe('config');
  expect(s.pauseSource, 'источник паузы — null (паузы нет)').toBeNull();
});

// ── 4. Панель DryRun: подпись «из конфига», «Почистить» недоступна без запросов ──

test('Панель DryRun: «из конфига», «Почистить» недоступна и клик не шлёт запросов', async () => {
  const page = shared;
  const errs = collectConsoleErrors(page);
  await openRailPanel(page, demoId);

  // Раскрытие «Режим уборки»: подпись источника «из конфига», кнопки сброса нет
  await openModeDisclosure(page);
  await expect(page.getByTestId('hygiene-mode-source'), 'подпись «из конфига»').toHaveText('из конфига');
  expect(await page.getByTestId('hygiene-reset-btn').count(), 'кнопки «Как в конфиге» нет — сбрасывать нечего').toBe(0);

  // Опасный блок: подпись честная, кнопка недоступна
  await expect(page.getByText('В сухом прогоне удаления нет — посмотрите план уборки'), 'честная подпись DryRun').toBeVisible();
  const cleanBtn = page.getByTestId('hygiene-clean-btn');
  await expect(cleanBtn, '«Почистить» недоступна в DryRun').toBeDisabled();

  // Клик по недоступной кнопке не шлёт ни plan, ни clean
  let hygieneWrites = 0;
  await page.route('**/api/admin/hygiene/*', route => {
    const m = route.request().method();
    if (m === 'POST' || m === 'PUT' || m === 'DELETE') hygieneWrites++;
    return route.fallback();
  });
  await cleanBtn.click({ force: true }).catch(() => { /* disabled */ });
  await page.waitForTimeout(1200);
  expect(hygieneWrites, 'клик по «Почистить» в DryRun не послал ни одного запроса').toBe(0);
  await page.unroute('**/api/admin/hygiene/*');

  // Диалога подтверждения нет
  expect(await page.getByText('Почистить хвосты?').count(), 'диалог подтверждения не открывался').toBe(0);

  expect(uiErrs(errs), 'нет ошибок консоли').toEqual([]);
  await page.screenshot({ path: `${SHOTS}/qa3-dryrun-1280.png` });
});

// ── 5. До рестарта: ставлю «Вкл» и пишу маркер (рестарт — вне спеки) ────────────

test('Персист: без списка On — 409, со списком — On «panel» (до перезапуска)', async () => {
  // (а) Гейт S17, негативная сторона: список снят → PUT mode=on — 409
  // only_projects_required, режим не меняется. waitGate подтверждает, что сервер
  // уже перечитал конфиг без списка, — свежая пара проб на достигнутом состоянии.
  setWhitelist(null);
  await waitGate(true);
  await client.del('/api/admin/hygiene/settings');
  const blocked = await raw!.put('/api/admin/hygiene/settings', {
    headers: { Authorization: `Bearer ${token}` }, data: { mode: 'on' },
  });
  expect(blocked.status(), 'PUT mode=on без белого списка → 409').toBe(409);
  const blockedBody = await blocked.json() as { error?: string };
  expect(blockedBody.error, 'код отказа — only_projects_required').toBe('only_projects_required');
  const after = await getSnapshot();
  expect(after.mode, 'режим при отказе не изменился').toBe('DryRun');
  expect(after.modeSource, 'источник режима — по-прежнему конфиг').toBe('config');

  // (б) Позитивная сторона: тот же PUT со списком-фикстурой — 200, On «panel»
  setWhitelist([demoId]);
  const allowed = await waitGate(false);
  expect(allowed.status, 'PUT mode=on с белым списком → 200').toBe(200);
  const s = await getSnapshot();
  expect(s.mode, 'режим On').toBe('On');
  expect(s.modeSource, 'источник — панель').toBe('panel');
  expect(s.configMode, 'конфиг всё ещё DryRun').toBe('DryRun');
  expect(s.settingsUpdatedBy, 'автор записи').toBe('admin');
  // Маркер для внешнего рестарта: между этим тестом и «После рестарта»
  // стенд перезапускается, конфигу добавляется PauseUntil (пауза из конфига)
  fs.writeFileSync(RESTART_MARKER, new Date().toISOString());
});

// ── 6. После рестарта: режим On пережил рестарт; пауза из конфига ───────────────

test('После рестарта: On из панели, подпись с датой и автором; пауза из конфига', async () => {
  const page = shared;
  const errs = collectConsoleErrors(page);
  const s = await getSnapshot();
  expect(s.mode, 'режим On после рестарта').toBe('On');
  expect(s.modeSource, 'источник — панель').toBe('panel');
  expect(s.settingsUpdatedBy, 'автор записи пережил рестарт').toBe('admin');
  expect(s.configMode, 'конфиг DryRun').toBe('DryRun');
  // Пауза из конфига: дата в будущем, источник config
  expect(s.pauseUntil, 'пауза из конфига присутствует').toBeTruthy();
  expect(s.pauseSource, 'источник паузы — конфиг').toBe('config');

  await ensureLogin(page);
  await openRailPanel(page, demoId);
  await openModeDisclosure(page);
  // Подпись «выбран в панели {дата}, admin» — дата живая (formatWhen: ДД.ММ, ЧЧ:ММ)
  const label = await page.getByTestId('hygiene-mode-source').textContent();
  expect(label, `подпись источника: «${label}»`).toMatch(/^выбран в панели \d{2}\.\d{2}, \d{2}:\d{2}, admin$/);
  await expect(page.getByTestId('hygiene-reset-btn'), 'кнопка «Как в конфиге» появилась').toBeVisible();

  // Строка состояния: пауза с подсказкой «снимается правкой конфига», кнопки «Снять» нет
  const status = page.getByTestId('hygiene-status');
  await expect(status).toContainText('Пауза до');
  await expect(page.getByTestId('hygiene-pause-config-hint'), 'подсказка конфиг-паузы').toBeVisible();
  await expect(status.getByRole('button', { name: 'Снять' }), 'кнопки «Снять» нет').toHaveCount(0);

  expect(uiErrs(errs), 'нет ошибок консоли').toEqual([]);
  await page.screenshot({ path: `${SHOTS}/qa3-restart-1280.png` });
});

// ── 7. 360: аудит панели при On + панель-источник + пауза из конфига ─────────────

test('360: аудит панели — цели ≥ 40, «Как в конфиге» ≥ 40, строка паузы не ломается', async () => {
  const page = shared;
  const errs = collectConsoleErrors(page);
  await openMobileHygiene(page);

  // Раскрываю все четыре раскрытия, включая «Режим уборки» с сегментами и сбросом
  const disclosures = page.getByTestId('hygiene-disclosure');
  await expect(disclosures).toHaveCount(4);
  for (let i = 0; i < 4; i++) {
    await disclosures.nth(i).locator('button.cc-disclosure-head').click();
    await page.waitForTimeout(300);
  }
  await expect(page.getByTestId('hygiene-mode-source'), 'подпись источника на 360').toBeVisible();
  await expect(page.getByTestId('hygiene-reset-btn'), '«Как в конфиге» на 360').toBeVisible();
  await expect(page.getByRole('button', { name: 'Сухой прогон', exact: true }), 'сегменты режима').toBeVisible();
  await expect(page.getByTestId('hygiene-pause-config-hint'), 'подсказка паузы на 360').toBeVisible();

  const audit = await audit360(page);
  console.log(`[360] строка состояния с паузой: высота ${audit.statusHeight} px`);
  expect(audit.issues, 'нет переполнений и обрезанного текста (включая строку паузы)').toEqual([]);
  expect(audit.overflow, 'нет выхода за правый край').toBeLessThanOrEqual(1);
  // S10-д: тач-цели дотянуты до 40 — мелких целей нет ВООБЩЕ (v2 had «Показать план уборки» 32px)
  expect(audit.small, `мелких целей нет (найдено: ${audit.small.join('; ')})`).toEqual([]);

  expect(uiErrs(errs), 'нет ошибок консоли').toEqual([]);
  await page.screenshot({ path: `${SHOTS}/qa3-360-full.png` });
});

// ── 8. «Как в конфиге»: возврат к DryRun, подпись «из конфига» ──────────────────

test('«Как в конфиге»: режим вернулся к конфигу (DryRun), подпись «из конфига»', async () => {
  const page = shared;
  const errs = collectConsoleErrors(page);
  await page.setViewportSize({ width: 1280, height: 2200 });
  await openRailPanel(page, demoId);
  await openModeDisclosure(page);

  await page.getByTestId('hygiene-reset-btn').click();
  await page.waitForTimeout(1500);
  // Панель перечитывает снимок после сброса
  await expect(page.getByTestId('hygiene-mode-source'), 'подпись «из конфига» после сброса')
    .toHaveText('из конфига', { timeout: 15000 });
  expect(await page.getByTestId('hygiene-reset-btn').count(), 'кнопка сброса исчезла').toBe(0);

  const s = await getSnapshot();
  expect(s.mode, 'режим DryRun (конфиг)').toBe('DryRun');
  expect(s.modeSource, 'источник — конфиг').toBe('config');
  // Пауза из конфига остаётся: панель её не отменяет
  expect(s.pauseUntil, 'пауза из конфига жива').toBeTruthy();
  expect(s.pauseSource, 'источник паузы — конфиг').toBe('config');
  await expect(page.getByTestId('hygiene-pause-config-hint'), 'подсказка паузы на месте').toBeVisible();

  // Подсказка в раскрытии: «пауза из конфига снимается правкой конфига»
  await expect(page.getByText(/пауза из конфига снимается правкой конфига/)).toBeVisible();

  expect(uiErrs(errs), 'нет ошибок консоли').toEqual([]);
});

// ── 9. Чистка при On: удаляется ровно план, busy выживает, журнал и история ─────

test('Чистка при On: удалено ровно по плану, занятое дерево выжило, журнал и история', async () => {
  const page = shared;
  const errs = collectConsoleErrors(page);
  await client.put('/api/admin/hygiene/settings', { mode: 'on' });

  // Гейт S17 к моменту включения — «список есть» (beforeAll актуализирует список
  // текущим id, поэтому PUT проходит). Для чистки список снимаем: охват плана при
  // пустом белом списке — все проекты, это проверяет подтверждение охвата ниже
  // (86c4c92fd). Опрос до 409 = сервер перечитал конфиг без списка; On уже стоит,
  // промежуточные пробы безвредны.
  setWhitelist(null);
  await waitGate(true);

  // Слежу за POST /clean — забираю итог для сверки с планом и считаю вызовы:
  // клик по недоступной кнопке не должен порождать ни одного запроса
  let cleanCalls = 0;
  let cleanOutcome: { removed: string[]; cleaned: string[]; skipped: Array<{ path: string; reason: string }>; freedBytes: number } | null = null;
  await page.route('**/api/admin/hygiene/clean', async route => {
    cleanCalls++;
    const resp = await route.fetch();
    cleanOutcome = await resp.json() as typeof cleanOutcome;
    await route.fulfill({ response: resp });
  });

  await openRailPanel(page, demoId);
  // Число строк истории ДО чистки: панель уже смонтирована, история загружена при
  // монтировании. Раскрытие «История» открываем — строки в DOM есть и свёрнуты,
  // но для честного сравнения считаем видимые.
  const histDisclosure = page.getByTestId('hygiene-disclosure').filter({ hasText: 'История' });
  const passRows = page.getByTestId('hygiene-pass');
  if (!(await passRows.first().isVisible().catch(() => false))) {
    await histDisclosure.locator('button.cc-disclosure-head').click();
    await page.waitForTimeout(800);
  }
  const rowsBefore = await passRows.count();
  console.log(`[история] строк до чистки: ${rowsBefore}`);

  await page.getByTestId('hygiene-clean-btn').click();
  await expect(page.getByText('Почистить хвосты?'), 'диалог подтверждения').toBeVisible({ timeout: 30000 });
  // В диалоге нет занятого дерева
  const dialog = page.locator('.cc-modal-card').last();
  const dialogText = await dialog.textContent();
  expect(dialogText, 'занятое дерево не в диалоге').not.toContain('/qa-trees/busy');

  // Охват «все проекты» (6d20a1907): в QA-стенде белого списка нет → scope=all,
  // подтверждение явное. Проверяем ОБЕ стороны гейта, иначе тест закрепит только
  // счастливый путь и промолчит, если гейт исчезнет.
  await expect(dialog.getByTestId('hygiene-clean-scope'), 'охват плана — все проекты')
    .toHaveText(/Охват: все проекты \(\d+\)/);
  await expect(dialog.getByTestId('hygiene-clean-scope-warning'), 'предупреждение об охвате').toBeVisible();
  const ack = dialog.getByRole('checkbox', { name: 'Понимаю: чистка пойдёт по всем проектам' });
  const confirmBtn = dialog.getByRole('button', { name: 'Почистить', exact: true });
  // (а) без галки кнопка недоступна и POST /clean не уходит
  await expect(ack, 'галка подтверждения не отмечена по умолчанию').not.toBeChecked();
  await expect(confirmBtn, 'без галки «Почистить» недоступна').toBeDisabled();
  await confirmBtn.click({ force: true }).catch(() => { /* disabled */ });
  await page.waitForTimeout(800);
  expect(cleanCalls, 'клик по недоступной «Почистить» не послал /clean').toBe(0);
  // (б) с галкой кнопка доступна и чистка проходит
  await ack.click();
  await expect(ack, 'галка отмечена').toBeChecked();
  await expect(confirmBtn, 'с галкой «Почистить» доступна').toBeEnabled();
  await confirmBtn.click();
  await expect(page.getByText('Итог чистки'), 'итог UI-чистки').toBeVisible({ timeout: 180_000 });
  // Локаторы — по модалке итога: в панели под модалкой есть строка истории с тем же
  // «пропущено N» (строка ручного прохода), а getByText без .last() даёт strict-mode.
  await expect(page.getByText(/Удалено \d+/).last(), 'в итоге — число удалённых').toBeVisible();
  await expect(page.getByText(/пропущено \d+/).last(), 'в итоге — число пропущенных').toBeVisible();
  await page.screenshot({ path: `${SHOTS}/qa3-clean-result.png` });
  await page.getByRole('button', { name: 'Закрыть' }).last().click();
  await page.waitForTimeout(1000);

  expect(cleanOutcome, 'POST clean выполнен и перехвачен').toBeTruthy();
  const outcome = cleanOutcome!;
  console.log(`[clean] removed=${outcome.removed.length} cleaned=${outcome.cleaned.length} skipped=${outcome.skipped.length} freedBytes=${outcome.freedBytes}`);
  expect(outcome.removed.length + outcome.cleaned.length, 'что-то удалено').toBeGreaterThan(0);
  expect(outcome.freedBytes, 'FreedBytes > 0').toBeGreaterThan(0);

  // Сверка с планом: каждое затронутое дерево было в плане; план был ⊇ влитые
  const plan = JSON.parse(fs.readFileSync(PLAN_FILE, 'utf8')) as {
    items: Array<{ treePath: string; action: string }>;
  };
  const planPaths = new Set(plan.items.map(i => i.treePath));
  const touched = [...outcome.removed, ...outcome.cleaned].filter(p => p.startsWith(`${D}/qa-trees/`));
  for (const p of touched) {
    expect(planPaths.has(p), `затронуто ровно то, что в плане: ${p}`).toBe(true);
  }
  const removes = plan.items.filter(i => i.action === 'RemoveWorktree').map(i => i.treePath);
  for (const p of removes) {
    expect(outcome.removed, `влитое дерево из плана удалено: ${p}`).toContain(p);
    expect(fs.existsSync(p), `каталог удалён с диска: ${p}`).toBe(false);
  }
  // Артефактное дерево: дерево на месте, артефакты убраны
  expect(fs.existsSync(TREE('artifacts')), 'артефактное дерево не сносилось').toBe(true);
  expect(fs.existsSync(`${TREE('artifacts')}/backend/Demo/bin/a.bin`), 'артефакты убраны').toBe(false);
  expect(fs.existsSync(`${TREE('artifacts')}/file.txt`), 'данные дерева живы').toBe(true);
  // Занятое дерево выжило целиком
  expect(fs.existsSync(TREE('busy')), 'занятое дерево живо').toBe(true);
  expect(fs.existsSync(`${TREE('busy')}/backend/Demo/bin/b.bin`), 'артефакты занятого живы').toBe(true);
  // В skips занятого дерева нет: оно исключено ещё НА ПЛАНИРОВАНИИ (держатель),
  // skipped[] в ответе — только перепроверка того, что вошло в план
  const busySkip = outcome.skipped.find(s => s.path === TREE('busy'));
  expect(busySkip, 'занятого дерева в skips нет (исключено на планировании)').toBeUndefined();

  // История (S14): ручная чистка ПИШЕТ запись прохода — trigger="manual", lastPass указывает
  // на неё, цифры совпадают с ответом clean. Прежний контракт v1 («ручной clean не пишет
  // историю») больше не действует — здесь закреплено новое поведение.
  const s = await getSnapshot();
  const lastPass = s.lastPass as {
    trigger?: string; removed?: number; cleaned?: number; skipped?: number; freedBytes?: number;
  } | null;
  expect(lastPass, 'lastPass после ручной чистки есть').toBeTruthy();
  expect(lastPass!.trigger, 'триггер последнего прохода — manual').toBe('manual');
  expect(lastPass!.removed, 'removed в lastPass совпадает с ответом clean').toBe(outcome.removed.length);
  expect(lastPass!.cleaned, 'cleaned в lastPass совпадает с ответом clean').toBe(outcome.cleaned.length);
  expect(lastPass!.skipped, 'skipped в lastPass совпадает с ответом clean').toBe(outcome.skipped.length);
  expect(lastPass!.freedBytes, 'freedBytes в lastPass совпадает с ответом clean').toBe(outcome.freedBytes);

  const hist = await client.get<{
    passes: Array<{ trigger: string; removed: number; cleaned: number; skipped: number; freedBytes: number }>;
  }>('/api/admin/hygiene/history?days=1');
  const manualPasses = hist.passes.filter(p => p.trigger === 'manual');
  expect(manualPasses.length, 'в passes.jsonl есть запись ручной чистки').toBeGreaterThan(0);
  const manualLast = manualPasses[manualPasses.length - 1];
  expect(manualLast.removed, 'removed в записи совпадает с ответом clean').toBe(outcome.removed.length);
  expect(manualLast.cleaned, 'cleaned в записи совпадает с ответом clean').toBe(outcome.cleaned.length);
  expect(manualLast.skipped, 'skipped в записи совпадает с ответом clean').toBe(outcome.skipped.length);
  expect(manualLast.freedBytes, 'freedBytes в записи совпадает с ответом clean').toBe(outcome.freedBytes);

  // Пометка «вручную» (S15): и в плитке «Проход», и в строке истории.
  // Плитка «Проход» обновляется сразу: doClean зовёт refresh() — снимок с lastPass=manual приезжает.
  await expect(page.getByTestId('hygiene-nums'), 'плитка «Проход» помечена «вручную»')
    .toContainText('вручную', { timeout: 15000 });

  // ── БЕЗ переоткрытия панели (S14-спк) ───────────────────────────────────────
  // Регресс 2c4eaefa: панель после чистки перечитывает историю сама (loadHistory
  // после clean). Проверяем это БЕЗ переоткрытия панели: число строк «hygiene-pass»
  // должно вырасти ровно на 1 (новая строка ручного прохода), а новая строка —
  // помечена «вручную» и показывает снятое число. Никаких goto/reload здесь:
  // панель остаётся смонтированной с момента подсчёта rowsBefore.
  await expect(passRows, 'без переоткрытия панели число строк истории выросло на 1')
    .toHaveCount(rowsBefore + 1, { timeout: 20000 });
  const rowsAfter = await passRows.count();
  console.log(`[история] строк после чистки: ${rowsAfter} (было ${rowsBefore})`);
  expect(rowsAfter - rowsBefore, 'прирост числа строк истории = 1').toBe(1);
  await expect(passRows.first(), 'новая строка истории видна без переоткрытия панели').toBeVisible({ timeout: 15000 });
  await expect(passRows.first(), 'новая строка истории помечена «вручную»').toContainText('вручную');
  await expect(passRows.first(), 'новая строка истории показывает снятое число')
    .toContainText(`снято ${outcome.removed.length}`);

  // ── С переоткрытием панели: та же строка на месте после перемонтирования ─────
  await openRailPanel(page, demoId);
  await expect(page.getByTestId('hygiene-nums'), 'плитка «Проход» после переоткрытия помечена «вручную»')
    .toContainText('вручную', { timeout: 15000 });
  // Раскрытие «История» по умолчанию свёрнуто: строки есть в DOM, но скрыты.
  if (!(await passRows.first().isVisible().catch(() => false))) {
    await histDisclosure.locator('button.cc-disclosure-head').click();
    await page.waitForTimeout(800);
  }
  await expect(passRows.first(), 'строка истории есть').toBeVisible({ timeout: 15000 });
  await expect(passRows.first(), 'строка истории помечена «вручную»').toContainText('вручную');
  await expect(passRows.first(), 'строка истории показывает снятое число').toContainText(`снято ${outcome.removed.length}`);

  await page.unroute('**/api/admin/hygiene/clean');
  expect(uiErrs(errs).filter(e => !e.includes('409')), 'нет ошибок консоли').toEqual([]);

  // Снимок отражает проход: повторный скан — влитых чистых деревьев больше нет
  const scanResp = await raw!.post('/api/admin/hygiene/scan', {
    headers: { Authorization: `Bearer ${token}` }, timeout: 590_000,
  });
  expect(scanResp.status(), 'POST scan → 200').toBe(200);
  const scanBody = await scanResp.json() as { categories: Array<{ id: number; count: number }> };
  expect(scanBody.categories.find(c => c.id === 2)!.count, 'после чистки влитых чистых деревьев 0').toBe(0);
});

// ── 10. Финал: после внешнего рестарта — DryRun из конфига, пауза снята ─────────

test('Финал: после рестарта с чистым конфигом — DryRun из конфига, паузы нет', async () => {
  const s = await getSnapshot();
  expect(s.mode, 'режим DryRun').toBe('DryRun');
  expect(s.modeSource, 'источник — конфиг').toBe('config');
  expect(s.pauseUntil, 'пауз нет').toBeFalsy();
  expect(s.pauseSource, 'источник паузы — null').toBeNull();
  expect(s.settingsUpdatedBy, 'панельных настроек нет').toBeNull();
});
