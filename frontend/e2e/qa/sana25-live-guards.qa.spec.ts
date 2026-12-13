import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { api, collectConsoleErrors, login, type Api } from './helpers';

// SANA-Video 2.5 (QA-3, фаза А): гейты без съёмки — пункты 2, 7, 8 чек-листа.
//
//   2) кадр A / кадр B / оба: чип «Снять» серый с причиной «только по тексту», запусков 0
//      (/history ComfyUI до/после), агентский video_shoot с кадром — адресный отказ;
//   7) «Авто»: autoModelId=auto, SANA в «Авто» не выбирается, префы не меняются;
//   8) интерфейс: каталог и тексты отказов как в QA-2, соседи на месте, консоль без pageerror.
//
// Агентская ветка зовётся настоящим MCP стенда: POST /mcp/video-editor/{sessionId} с сервисным JWT
// владельца (typ=svc, ключ — data/jwt-secret.txt дерева стенда) — как это делает CLI хода.
//
//   PLAYWRIGHT_BASE_URL=http://127.0.0.1:5691 E2E_USER=admin E2E_PASS=<пароль стенда> \
//   npx playwright test --config=e2e/qa/playwright.config.ts e2e/qa/sana25-live-guards.qa.spec.ts

const PROJECT_NAME = 'SANA QA';
const PREFIX = 'qa-sana25g-';
const OUT = '/home/an/Sources/ClaudeCodeServer/.cc-attachments/sana25-live';
const SANA = 'sana-video-2.5';
const TEXT = 'лиса бежит по заснеженному полю, зимний солнечный день';
const HINT = 'Экспериментальная, только по тексту. Качество против H3/LTX не сравнивалось';
const LICENSE = 'MiniMax H3 + LTX-2: коммерция до $10 млн выручки, вне ЕС/UK/KR/US';
const REFUSAL = 'SANA-Video 2.5 снимает только по тексту: уберите кадры A и B или выберите другую модель';
const COMFY = 'http://127.0.0.1:18191';
// Стенд поднят Артёмом из этого дерева (README /home/an/sana-live0/README.md): ключ подписи svc-JWT.
const STAND_DATA = '/home/an/Sources/ClaudeCodeServer-wt/qa~sana25-cand/data';
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

let request: APIRequestContext;
let token: string;
let client: Api;
let ownerId: string;
let projectId: string;
let projectRoot: string;
let sessionId: string;
let sceneId: string;
let sceneAutoId: string;
let frameA: string;
let frameB: string;
let prefsBefore: unknown;

const vidBase = () => `/api/projects/${projectId}/video-editor`;
const sessVid = () => `${vidBase()}/sessions/${sessionId}`;
const ctxBase = () => `/api/chats/${sessionId}/context`;

const scenesState = () => client.get<any>(`${sessVid()}/scenes`);
const sceneOf = async (id: string) => (await scenesState()).scenes.find((s: any) => s.sceneId === id);
const putSettings = async (id: string, patch: Record<string, unknown>) => {
  const st = await scenesState();
  const scene = st.scenes.find((s: any) => s.sceneId === id);
  const settings = { ...scene.settings, ...patch };
  return client.put<any>(`${sessVid()}/scenes/${id}/settings`, { revision: st.revision, settings });
};
const ctxState = () => client.get<any>(ctxBase());
const addRef = async (role: 'frame-a' | 'frame-b', file: string) => {
  const c = await ctxState();
  return client.post<any>(`${ctxBase()}/refs`, { kind: 'project-file', ref: { path: file }, role, revision: c.revision });
};
const clearRefs = async () => {
  let c = await ctxState();
  for (const ref of c.refs ?? []) {
    if (ref.role === 'frame-a' || ref.role === 'frame-b') {
      await client.del(`${ctxBase()}/refs/${ref.id}?revision=${c.revision}`);
      c = await ctxState();
    }
  }
};

const shot = async (page: Page, name: string) => {
  fs.mkdirSync(OUT, { recursive: true });
  await page.screenshot({ path: path.join(OUT, name) });
};

const comfyGet = async <T = any>(p: string): Promise<T | null> => {
  const r = await request.get(`${COMFY}${p}`, { timeout: 15_000 }).catch(() => null);
  if (!r || !r.ok()) return null;
  return (await r.json()) as T;
};

const chip = (page: Page) => page.locator('[data-action-chip="shoot"]');
const chipState = async (page: Page) => {
  const c = chip(page);
  const exists = (await c.count()) > 0;
  if (!exists) return { exists, gray: false, title: '' };
  return { exists, gray: (await c.getAttribute('data-gray')) !== null, title: (await c.getAttribute('title')) ?? '' };
};
const footRoot = (page: Page) => page.locator('[aria-label="Контекст"] [data-ctx-section="foot"]');
const footButton = (page: Page) => footRoot(page).locator('[data-ctx-run] button').first();
const textIf = async (l: ReturnType<Page['locator']>) => ((await l.count()) ? l.first().innerText() : '');

async function openChat(page: Page) {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.addInitScript(t => localStorage.setItem('cc_token', t as string), token);
  const open = async () => {
    await page.goto(`/#/project/${projectId}/chat/${sessionId}`);
    await page.locator('[data-context-row]').waitFor({ state: 'visible', timeout: 45_000 });
    await expect(page.locator('[data-context-row] [data-chip="primary"]')).toContainText('Сцена', { timeout: 25_000 });
  };
  await open().catch(() => open());
  await page.waitForTimeout(800);
}

async function openPanel(page: Page) {
  const panel = page.locator('[data-context-panel]');
  if (!(await panel.isVisible().catch(() => false))) {
    await page.locator('[data-context-row] [data-chip="primary"]').click({ timeout: 20_000 });
    const raise = page.getByRole('button', { name: 'Поднять шторку' });
    if (await raise.count()) await raise.first().click({ timeout: 10_000 });
  }
  await expect(panel).toBeVisible({ timeout: 15_000 });
  return panel;
}

// Сервисный JWT владельца как у JwtService.IssueServiceToken: typ=svc, HS256, iss=aud=ClaudeHomeServer
function serviceToken(userId: string): string {
  const secret = fs.readFileSync(path.join(STAND_DATA, 'jwt-secret.txt'), 'utf8').trim();
  const b64u = (b: Buffer) => b.toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  const head = b64u(Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const now = Math.floor(Date.now() / 1000);
  const body = b64u(Buffer.from(JSON.stringify({
    sub: userId, typ: 'svc', iss: 'ClaudeHomeServer', aud: 'ClaudeHomeServer', iat: now, exp: now + 3600,
  })));
  const sig = b64u(crypto.createHmac('sha256', secret).update(`${head}.${body}`).digest());
  return `${head}.${body}.${sig}`;
}

test.describe.configure({ mode: 'serial' });
test.skip(!process.env.E2E_PASS, 'нужен E2E_PASS с паролем стенда :5691');

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  ownerId = (await client.get<{ userId: string }>('/api/auth/me')).userId;

  const projects = await client.get<Array<{ id: string; name: string; rootPath: string }>>('/api/projects');
  const project = projects.find(p => p.name === PROJECT_NAME);
  expect(project, `на стенде есть проект «${PROJECT_NAME}»`).toBeTruthy();
  projectId = project!.id;
  projectRoot = project!.rootPath;

  const stamp = Date.now();
  frameA = `video/кадры/${PREFIX}${stamp}-A.png`;
  frameB = `video/кадры/${PREFIX}${stamp}-B.png`;
  fs.mkdirSync(path.join(projectRoot, 'video/кадры'), { recursive: true });
  fs.writeFileSync(path.join(projectRoot, frameA), PNG);
  fs.writeFileSync(path.join(projectRoot, frameB), PNG);

  const session = await client.post<{ id: string }>(`/api/projects/${projectId}/sessions`, { name: `${PREFIX}chat-${stamp}` });
  sessionId = session.id;

  const st = await scenesState();
  const created = await client.post<any>(`${sessVid()}/scenes`, { revision: st.revision, name: `Сцена SANA guards ${stamp}` });
  sceneId = created.scenes[created.scenes.length - 1].sceneId;
  await putSettings(sceneId, { provider: 'local', model: SANA, text: TEXT, durationSec: 5, aspect: '16:9', sound: true, count: 1 });

  prefsBefore = await client.get<any>(`${vidBase()}/prefs`);
  await clearRefs();
});

test.afterAll(async () => {
  try { if (sessionId) await client.del(`/api/projects/${projectId}/sessions/${sessionId}`); } catch { /* best-effort */ }
  for (const f of [frameA, frameB]) {
    try { fs.rmSync(path.join(projectRoot, f), { force: true }); } catch { /* best-effort */ }
  }
  await request?.dispose();
});

test('п.2, 7, 8: отказ по кадрам без запусков, агентский отказ, «Авто», каталог и консоль', async ({ page }) => {
  test.setTimeout(600_000);
  page.setDefaultTimeout(20_000);
  const errors = collectConsoleErrors(page, { withUrls: true });
  const log: string[] = [];
  const note = (s: string) => { log.push(s); console.log(`[QA] ${s}`); };

  // ── п.8: каталог — контракт SANA и соседей (как в QA-2) ─────────────────────
  const catalog = await client.get<any>(`${vidBase()}/catalog`);
  const local = catalog.providers.find((p: any) => p.key === 'local');
  expect(local, 'поставщик «Локальные модели» заведён').toBeTruthy();
  const sana = local.models.find((m: any) => m.id === SANA);
  expect(sana, 'SANA-Video 2.5 есть в каталоге').toBeTruthy();
  expect.soft(sana.label).toBe('SANA-Video 2.5');
  expect.soft(sana.experimental, 'manualOnly (experimental)').toBe(true);
  expect.soft(sana.textOnly, 'модель только по тексту').toBe(true);
  expect.soft(sana.hint).toBe(HINT);
  expect.soft(sana.license).toBe(LICENSE);
  expect.soft(sana.durations).toEqual([5]);
  expect.soft(sana.aspects).toEqual(['16:9']);
  expect.soft(sana.sound, 'звук есть').toBe(true);
  const tier = sana.format?.tiers?.[0];
  expect.soft(tier?.tier).toBe('standard');
  expect.soft(tier?.sizes?.['16:9']).toEqual({ w: 1344, h: 768 });
  const neighbours = ['minimax-h3', 'kandinsky-6-lite', 'ltx-2.5'].map((id: string) => {
    const m = local.models.find((x: any) => x.id === id);
    return `${id}: durations=${JSON.stringify(m?.durations)} aspects=${JSON.stringify(m?.aspects)} `
      + `lastFrame=${m?.lastFrame} firstFrameOptional=${!!m?.firstFrameOptional}`;
  });
  note(`поставщик local: available=${local.available}, reason=${local.reason ?? '—'}`);
  note(`соседи: ${neighbours.join(' | ')}`);
  expect(neighbours.every(s => !s.startsWith('undefined')), 'все три соседние модели на месте').toBe(true);

  // ── п.7: «Авто» не берёт SANA ───────────────────────────────────────────────
  note(`каталог: autoModelId=${catalog.autoModelId}, autoProviders=${JSON.stringify(catalog.autoProviders)}`);
  expect.soft(catalog.autoModelId, 'autoModelId остаётся auto').toBe('auto');

  // ── п.2: кадры у SANA — серый чип и дословная причина, запусков 0 ───────────
  const histBefore = await comfyGet<Record<string, unknown>>('/history');
  expect(histBefore, 'история ComfyUI читается (стенд :18191). Если нет — стенд лежит').toBeTruthy();
  const histBeforeCount = Object.keys(histBefore ?? {}).length;
  note(`до проверки кадров: history=${histBeforeCount}`);

  // Без кадров — «Снять» доступна (текста достаточно)
  await clearRefs();
  await openChat(page);
  let s = await chipState(page);
  note(`без кадров: exists=${s.exists}, gray=${s.gray}, title=${JSON.stringify(s.title)}`);
  expect.soft(s.exists, 'чип «Снять» есть').toBe(true);
  expect.soft(s.gray, 'без кадров «Снять» не серая').toBe(false);
  expect.soft(s.title, 'без кадров причина не про текст').not.toContain('только по тексту');
  await shot(page, '20-sana-no-frames-1280.png');

  // п.8: соседи в меню исполнителей — на сцене с активным чипом (у «Авто» без кадров меню не раскрыть)
  const chipSel = chip(page);
  if ((await chipSel.getAttribute('aria-checked')) !== 'true') await chipSel.click({ timeout: 20_000 });
  const panelExec = await openPanel(page);
  await panelExec.locator('[data-ctx-exec] button').first().click({ timeout: 15_000 });
  const list = page.getByRole('radiogroup', { name: 'Исполнитель' });
  await expect.soft(list, 'список исполнителей открылся').toBeVisible({ timeout: 10_000 });
  for (const label of ['MiniMax H3', 'Kandinsky 6 Lite', 'LTX-2.5', 'SANA-Video 2.5']) {
    const ok = await list.getByRole('radio', { name: new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) }).isVisible().catch(() => false);
    note(`строка ${label}: ${ok}`);
    expect.soft(ok, `строка ${label} на месте`).toBe(true);
  }
  await shot(page, '20b-executors-1280.png');
  await page.keyboard.press('Escape');

  const states: Array<{ name: string; a: boolean; b: boolean; shot: string }> = [
    { name: 'кадр A', a: true, b: false, shot: '21-sana-frame-a-1280.png' },
    { name: 'кадр B', a: false, b: true, shot: '22-sana-frame-b-1280.png' },
    { name: 'оба кадра', a: true, b: true, shot: '23-sana-both-frames-1280.png' },
  ];
  for (const st of states) {
    await clearRefs();
    if (st.a) await addRef('frame-a', frameA);
    if (st.b) await addRef('frame-b', frameB);
    await openChat(page);
    s = await chipState(page);
    const panel = await openPanel(page);
    const footText = (await textIf(footRoot(page))).replace(/\s+/g, ' ').trim();
    const footTitle = (await footButton(page).count()) ? (await footButton(page).getAttribute('title')) ?? '' : null;
    const byText = (await textIf(panel.locator('[data-ctx-section="by"]'))).replace(/\s+/g, ' ').trim();
    note(`2) ${st.name}: gray=${s.gray}, title=${JSON.stringify(s.title)}, «Чем»=${JSON.stringify(byText.slice(0, 90))}, `
      + `низ=${JSON.stringify(footText.slice(0, 160))}, низ-title=${JSON.stringify(footTitle)}`);
    expect.soft(s.exists, `${st.name}: чип «Снять» есть`).toBe(true);
    expect.soft(s.gray, `${st.name}: «Снять» серая`).toBe(true);
    expect.soft(s.title, `${st.name}: причина дословно про текст`).toContain(REFUSAL);
    // Запуска нет: кнопка низа панели либо отсутствует, либо выключена; полосы хода нет
    const btn = footButton(page);
    const disabled = (await btn.count()) === 0 || (await btn.isDisabled());
    note(`   кнопка запуска: ${(await btn.count()) === 0 ? 'нет' : disabled ? 'выключена' : 'ДОСТУПНА'}${footTitle ? ` (title=${JSON.stringify(footTitle)})` : ''}`);
    expect.soft(disabled, `${st.name}: запустить нельзя`).toBe(true);
    expect.soft(await page.locator('[data-ctx-running]').count(), `${st.name}: полосы хода нет`).toBe(0);
    await shot(page, st.shot);
  }

  const sceneAfterFrames = await sceneOf(sceneId);
  note(`2) запусков у сцены после кадров: ${(sceneAfterFrames.launches ?? []).length}, версий: ${(sceneAfterFrames.versions ?? []).length}`);
  expect.soft(sceneAfterFrames.launches ?? [], 'заданий не заведено').toHaveLength(0);
  expect.soft(sceneAfterFrames.versions ?? [], 'версий нет').toHaveLength(0);
  const histAfterUi = await comfyGet<Record<string, unknown>>('/history');
  expect(histAfterUi, 'история ComfyUI читается после UI-проверок').toBeTruthy();
  const histAfterUiCount = Object.keys(histAfterUi ?? {}).length;
  note(`после UI-отказов: history=${histAfterUiCount} (было ${histBeforeCount})`);
  expect.soft(histAfterUiCount, 'UI-отказы не поставили заданий на :8191').toBe(histBeforeCount);

  // ── п.2: агентский video_shoot с кадром — адресный отказ ────────────────────
  // Кадр кладём в настройки сцены (как его видит котировка агента), кадр B убираем
  await clearRefs();
  await putSettings(sceneId, { frameA: { kind: 'file', path: frameA }, frameB: null, text: TEXT });
  const mcpToken = serviceToken(ownerId);
  const rpc = await request.post(`/mcp/video-editor/${sessionId}`, {
    headers: { Authorization: `Bearer ${mcpToken}`, 'X-Caller-Session-Id': sessionId, 'Content-Type': 'application/json' },
    data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'video_shoot', arguments: { sceneId } } },
    timeout: 60_000,
  });
  const rpcText = await rpc.text();
  note(`агентский video_shoot с кадром A: HTTP ${rpc.status()}, тело=${JSON.stringify(rpcText.slice(0, 600))}`);
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'agent-video-shoot-refusal.json'), rpcText);
  expect.soft(rpc.ok(), 'MCP-вызов обслужен (отказ — в теле, а не 5xx)').toBe(true);
  const rpcJson = (() => { try { return JSON.parse(rpcText); } catch { return null; } })();
  const result = rpcJson?.result ?? rpcJson;
  const resultText = typeof result === 'string' ? result : JSON.stringify(result);
  expect.soft(resultText, 'агентский запуск отказан адресно: «только по тексту»').toContain('только по тексту');
  expect.soft(resultText, 'в отказе названы кадры A и B').toContain('уберите кадры A и B');
  expect.soft(rpcJson?.error, 'нет ошибки транспорта JSON-RPC').toBeFalsy();
  const sceneAfterAgent = await sceneOf(sceneId);
  note(`после агентского отказа: запусков=${(sceneAfterAgent.launches ?? []).length}, версий=${(sceneAfterAgent.versions ?? []).length}`);
  expect.soft(sceneAfterAgent.launches ?? [], 'агентский отказ не завёл задание').toHaveLength(0);
  await putSettings(sceneId, { frameA: null, frameB: null, text: TEXT });

  // ── п.7: сцена «Авто» с текстом — модель не SANA ────────────────────────────
  const st2 = await scenesState();
  const createdAuto = await client.post<any>(`${sessVid()}/scenes`, { revision: st2.revision, name: 'Сцена Авто' });
  sceneAutoId = createdAuto.scenes[createdAuto.scenes.length - 1].sceneId;
  await putSettings(sceneAutoId, { provider: null, model: null, text: TEXT, durationSec: 5, aspect: '16:9', sound: true, count: 1 });
  await clearRefs();

  await openChat(page);
  await openPanel(page);
  // У «Авто» без кадров чип «Снять» серый (нужны оба кадра), поэтому действие не выбрать и секция
  // «Чем» не раскрывается — разрешённую модель читаем из строки контекста («Чем: …») и котировки
  const rowAuto = (await page.locator('[data-context-row]').innerText()).replace(/\s+/g, ' ').trim();
  const footAuto = (await textIf(footRoot(page))).replace(/\s+/g, ' ').trim();
  note(`«Авто»: строка контекста=${JSON.stringify(rowAuto.slice(0, 260))}, низ=${JSON.stringify(footAuto.slice(0, 200))}`);
  expect.soft(rowAuto, 'строка контекста показывает «Чем: Авто»').toContain('Авто');
  await shot(page, '30-auto-scene-1280.png');

  const quote = await client.post<any>(`${vidBase()}/quote`, {
    sessionId, sceneId: sceneAutoId, count: 1, durationSec: 5, sound: true,
  }).catch((e: Error) => ({ error: e.message }));
  note(`котировка «Авто»: ${JSON.stringify(quote).slice(0, 500)}`);
  if (quote?.model) {
    expect.soft(quote.model, '«Авто» не выбрал SANA').not.toBe(SANA);
    expect.soft(['minimax-h3', 'ltx-2.5', 'kandinsky-6-lite'], '«Авто» взял соседнюю модель').toContain(quote.model);
  } else {
    // Отказ «Авто» тоже допустим по чек-листу — но не выбор SANA; фиксируем текст
    note(`«Авто» отказал: ${JSON.stringify(quote)}`);
    expect.soft(`${quote?.error ?? ''} ${footAuto}`, 'отказ не про выбор SANA').not.toContain('SANA-Video 2.5');
  }

  // Префы области не изменились от наших проверок
  const prefsAfter = await client.get<any>(`${vidBase()}/prefs`);
  note(`префы до=${JSON.stringify(prefsBefore)}, после=${JSON.stringify(prefsAfter)}`);
  expect.soft(prefsAfter, 'префы области не изменились').toEqual(prefsBefore);

  // ── п.8: консоль ────────────────────────────────────────────────────────────
  const hard = errors.filter(e => e.startsWith('[pageerror]'));
  note(`ошибки консоли (${errors.length}): ${JSON.stringify(errors)}`);
  expect.soft(hard, 'нет падений страницы (pageerror)').toEqual([]);
  console.log(`[QA] ИТОГ:\n${log.join('\n')}`);
});
