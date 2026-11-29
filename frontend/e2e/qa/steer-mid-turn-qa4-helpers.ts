// Хелперы QA-4: живые прогоны mid-turn steering на РЕАЛЬНЫХ моделях.
// Стенд — master (:5500), флаг mid-turn-steering включён только admin стенда.
// Ходы настоящие (Claude по подписке ~/.claude, GLM, локальный qwen, gpt-прокси),
// поэтому «окно хода» ловим поллингом статуса сессии, а не моком.

import { expect, type APIRequestContext, type Page } from '@playwright/test';

export const BASE = process.env.STAND_URL || 'http://127.0.0.1:5500';
export const USER = 'admin';
export const PASS = 'Qa4Vera!2026';
export const FLAG = 'mid-turn-steering';
export const SHOTS = '/home/an/Sources/ClaudeCodeServer/.cc-attachments/steer-qa4/shots';
export const DATA_LOGS = '/home/an/Sources/ClaudeCodeServer/.cc-attachments/steer-qa4/data/logs';

export async function login(request: APIRequestContext): Promise<string> {
  const r = await request.post(`${BASE}/api/auth/login`, { data: { username: USER, password: PASS } });
  expect(r.ok(), `логин ${USER} (${r.status()})`).toBeTruthy();
  return (await r.json()).token as string;
}

export async function setFlag(request: APIRequestContext, token: string, enabled: boolean) {
  const r = await request.put(`${BASE}/api/feature-flags/${FLAG}`, {
    headers: { Authorization: `Bearer ${token}` }, data: { enabled },
  });
  expect(r.ok(), `флаг ${FLAG} → ${enabled} (${r.status()})`).toBeTruthy();
}

export const ADMIN_ID = '8d55a384-a2d8-41f3-87ff-bbba15854149';
export const QA4_PRESET = 'preset:a4a6b120-0043-4316-9000-e2562bd994c2';

/** Слот Strong админа стенда: null — чаты без модели идут на нативный Claude по подписке. */
export async function setStrongTier(request: APIRequestContext, token: string, strong: string | null) {
  const r = await request.put(`${BASE}/api/admin/users/${ADMIN_ID}/model-tiers`, {
    headers: { Authorization: `Bearer ${token}` }, data: { strong, medium: null, weak: null },
  });
  expect(r.ok(), `тир Strong → ${strong} (${r.status()})`).toBeTruthy();
}

/** Проект с каталогом файлов-чисел и чат; модель — null (нативный Claude) или id модели провайдера. */
export async function makeProjectChat(request: APIRequestContext, token: string, tag: string,
  model?: string, seedFiles = true) {
  const H = { Authorization: `Bearer ${token}` };
  const stamp = Date.now();
  const root = `/tmp/qa4-${tag}-${stamp}`;
  const project = await (await request.post(`${BASE}/api/projects`, {
    headers: H, data: { name: `qa4-${tag}-${stamp}`, rootPath: root, createDirectory: true },
  })).json() as { id: string };
  const body: Record<string, unknown> = { name: `qa4-chat-${tag}` };
  if (model) body.model = model;
  const chat = await (await request.post(`${BASE}/api/projects/${project.id}/sessions`, {
    headers: H, data: body,
  })).json() as { id: string };
  if (seedFiles) await seedNumberFiles(root);
  return { projectId: project.id, chatId: chat.id, root };
}

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const ex = promisify(execFile);

/** Файлы с числами — пища для длинной цепочки tool-вызовов подряд. */
export async function seedNumberFiles(root: string) {
  await ex('mkdir', ['-p', root]);
  const letters = 'abcdefghij'.split('');
  for (let i = 0; i < letters.length; i++) {
    const nums = [(i + 1), (i + 2) * 3, (i + 3) * 5, '', (i + 4) * 7];
    const content = nums.join('\n') + '\n';
    await ex('sh', ['-c', `printf '%s' "${content.replace(/\n/g, '\\n')}" > ${root}/${letters[i]}.txt`]);
  }
}

export async function history(request: APIRequestContext, token: string, chatId: string) {
  const r = await request.get(`${BASE}/api/sessions/${chatId}/history`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const body = await r.json();
  return (body.items ?? body) as Array<{ kind?: string; text?: string; status?: string }>;
}

export async function sessionInfo(request: APIRequestContext, token: string, projectId: string, chatId: string) {
  const r = await request.get(`${BASE}/api/projects/${projectId}/sessions`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!r.ok()) return null;
  const list = await r.json() as Array<{ id: string; status?: string; claudeSessionId?: string }>;
  return list.find((s) => s.id === chatId) ?? null;
}

export async function sessionStatus(request: APIRequestContext, token: string, projectId: string, chatId: string) {
  return (await sessionInfo(request, token, projectId, chatId))?.status ?? 'unknown';
}

/** Паспорта ходов сессии (в памяти стенда: {summary, recent:[…]}). */
export async function turnPassports(request: APIRequestContext, token: string, chatId: string) {
  const r = await request.get(`${BASE}/api/turns/runs`, { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok()) return [] as Array<Record<string, unknown>>;
  const body = await r.json();
  const runs = (body.recent ?? body.items ?? body.runs ?? []) as Array<Record<string, unknown>>;
  return runs.filter((x) => String(x.sessionId ?? '') === chatId);
}

export async function openChat(page: Page, token: string, projectId: string, chatId: string) {
  await page.addInitScript((tk) => localStorage.setItem('cc_token', tk as string), token);
  await page.goto(`/#/project/${projectId}/chat/${chatId}`);
  await page.waitForTimeout(4000);
}

/** Поллинг до truthy с логом попыток. */
export async function waitFor<T>(label: string, fn: () => Promise<T> | T, timeoutMs = 120000, stepMs = 3000) {
  const start = Date.now();
  for (let i = 0; ; i++) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor(${label}): не дождались за ${timeoutMs} мс`);
    await new Promise((res) => setTimeout(res, stepMs));
    if (i % 5 === 4) console.log(`wait ${label} ${(Date.now() - start) / 1000 | 0}s`);
  }
}

/** Композер чата. */
export function composer(page: Page) {
  return page.locator('[data-composer-input] textarea').first();
}

/** Отправить сообщение через композер (не через API — проверяем настоящий путь UI). */
export async function send(page: Page, text: string) {
  const c = composer(page);
  await c.fill(text);
  await c.press('Enter');
}

/** Статус хода: кнопка «Стоп» видна — ход идёт. */
export function stopButton(page: Page) {
  return page.locator('button', { hasText: /^Стоп$/ });
}

/** Карточки очереди (отложенные сообщения). */
export function pendingCards(page: Page) {
  return page.locator('button[title="Не доставлять это сообщение"]');
}

/** Баллоны уточнения ТОЛЬКО в ленте чата. */
export function steerBubbles(page: Page, text: string) {
  return page.locator(`[data-feed-index]:has-text("${text}")`);
}

/** Дождаться начала хода: статус starting/working (кнопка «Стоп» могла ещё не отрисоваться). */
export async function waitTurnRunning(_page: Page, request: APIRequestContext, token: string,
  projectId: string, chatId: string, timeoutMs = 60000) {
  return waitFor('turn-running', async () => {
    const st = (await sessionStatus(request, token, projectId, chatId)).toLowerCase();
    return st === 'starting' || st === 'working';
  }, timeoutMs);
}

/**
 * Дождаться, когда ход РЕАЛЬНО начал работать: в истории появилось первое событие CLI
 * (tool/assistant) ИЛИ в ленте уже три элемента (сообщение, плашка хода, событие).
 * К этому моменту run у адаптера существует и TrySteerCore не вернёт TurnEnded
 * «процесс ещё не создан».
 */
export async function waitTurnActivity(page: Page, request: APIRequestContext, token: string,
  chatId: string, timeoutMs = 120000) {
  return waitFor('turn-activity', async () => {
    const n = await page.locator('[data-feed-index]').count();
    if (n >= 3) return true;
    try {
      const hist = await history(request, token, chatId);
      return hist.some((h) => h.kind === 'tool' || h.kind === 'assistant');
    } catch { return false; }
  }, timeoutMs, 2000);
}

/** Дождаться окончания хода: после result статус active, после выхода CLI — finished. */
export async function waitTurnDone(page: Page, request: APIRequestContext, token: string,
  projectId: string, chatId: string, timeoutMs = 240000) {
  return waitFor('turn-done', async () => {
    const st = (await sessionStatus(request, token, projectId, chatId)).toLowerCase();
    const stopVisible = await stopButton(page).count();
    return (st === 'active' || st === 'finished') && stopVisible === 0;
  }, timeoutMs, 4000);
}
