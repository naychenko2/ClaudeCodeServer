// Общие приёмы прогона приёмки mid-turn steering (QA-3).
//
// Стенд — живой сервер ветки feat/mid-turn-steering с ФЕЙКОВЫМ Anthropic-движком
// (:18131). Мок удерживает ответ на ход человека (POST /mock/hold {next:1, marker}) —
// это окно «идёт ход», в которое QA отправляет уточнение.
//
// Файл служебный (для прогона), в продукт не идёт.

import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';

export const BASE = process.env.STAND_URL || 'http://127.0.0.1:5608';
export const MOCK = process.env.MOCK_URL || 'http://127.0.0.1:18131';
export const SHOTS = '/home/an/Sources/ClaudeCodeServer-mid-turn-steering/.cc-attachments/steer-qa/shots';
export const USER = 'admin';
export const PASS = '12345';
export const FLAG = 'mid-turn-steering';
export const STEER_TEXT = 'УТОЧНЕНИЕ-ТЕСТ: считай только чётные числа';
export const SESSIONS_ROOT =
  '/home/an/Sources/ClaudeCodeServer-mid-turn-steering/.cc-attachments/steer-stand/data/sessions';

export async function login(request: APIRequestContext): Promise<string> {
  const r = await request.post(`${BASE}/api/auth/login`, { data: { username: USER, password: PASS } });
  expect(r.ok(), `логин ${USER} должен пройти (${r.status()})`).toBeTruthy();
  return (await r.json()).token as string;
}

export async function setFlag(request: APIRequestContext, token: string, enabled: boolean) {
  const r = await request.put(`${BASE}/api/feature-flags/${FLAG}`, {
    headers: { Authorization: `Bearer ${token}` }, data: { enabled },
  });
  expect(r.ok(), `флаг ${FLAG} → ${enabled} (${r.status()})`).toBeTruthy();
}

export async function mockPost(path: string, body: unknown) {
  await fetch(`${MOCK}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
}

export async function mockLog(): Promise<Array<{ hasSteer: boolean; messages: unknown[] }>> {
  const r = await fetch(`${MOCK}/mock/log`);
  return (await r.json()).requests as Array<{ hasSteer: boolean; messages: unknown[] }>;
}

/** Проект и чат под фейкового провайдера (модель mock-model). */
export async function makeChat(request: APIRequestContext, token: string, tag: string) {
  const H = { Authorization: `Bearer ${token}` };
  const stamp = Date.now();
  const project = await (await request.post(`${BASE}/api/projects`, {
    headers: H, data: { name: `qa-steer-${tag}-${stamp}`, rootPath: `/tmp/qa-steer-${tag}-${stamp}`, createDirectory: true },
  })).json() as { id: string };
  const chat = await (await request.post(`${BASE}/api/projects/${project.id}/sessions`, {
    headers: H, data: { name: `qa-steer-chat-${tag}-${stamp}`, model: 'mock-model' },
  })).json() as { id: string };
  return { projectId: project.id, chatId: chat.id };
}

export async function history(request: APIRequestContext, token: string, chatId: string) {
  const r = await request.get(`${BASE}/api/sessions/${chatId}/history`, { headers: { Authorization: `Bearer ${token}` } });
  const body = await r.json();
  return (body.items ?? body) as Array<{ kind?: string; text?: string }>;
}

export async function sessionStatus(request: APIRequestContext, token: string,
  projectId: string, chatId: string): Promise<string> {
  const r = await request.get(`${BASE}/api/projects/${projectId}/sessions`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!r.ok()) return `http-${r.status()}`;
  const list = await r.json() as Array<{ id: string; status?: string }>;
  return list.find((s) => s.id === chatId)?.status ?? 'unknown';
}

export async function openChat(page: Page, token: string, projectId: string, chatId: string) {
  await page.addInitScript((tk) => localStorage.setItem('cc_token', tk as string), token);
  await page.goto(`/#/project/${projectId}/chat/${chatId}`);
  await page.waitForTimeout(4000);
}

/** Очередь чата: отложенные сообщения (кнопка отмены у карточки очереди). */
export function pendingCards(page: Page) {
  return page.locator('button[title="Не доставлять это сообщение"]');
}

/** Баллоны уточнения ТОЛЬКО в ленте чата (превью чата в сайдбаре не считается). */
export function steerBubbles(page: Page, text: string) {
  return page.locator(`[data-feed-index]:has-text("${text}")`);
}

/** csid чата (ключ истории) — он приходит не сразу, поэтому с ожиданием. */
export async function waitCsid(request: APIRequestContext, token: string,
  projectId: string, chatId: string, page: Page): Promise<string> {
  for (let i = 0; i < 20; i++) {
    const list = await (await request.get(`${BASE}/api/projects/${projectId}/sessions`, {
      headers: { Authorization: `Bearer ${token}` },
    })).json() as Array<{ id: string; claudeSessionId?: string }>;
    const csid = list.find((s) => s.id === chatId)?.claudeSessionId ?? '';
    if (csid) return csid;
    await page.waitForTimeout(1000);
  }
  return '';
}

/**
 * Сломать запись истории чата: history.json подменяется НЕПУСТЫМ каталогом
 * (файл-каталог не пишется). Каталог НЕ возвращается — сбой неизлечимый.
 */
export async function breakHistoryForever(histDirs: string[]) {
  const broken: string[] = [];
  for (const dir of histDirs) {
    const file = `${dir}/history.json`;
    if (!existsSync(dir)) await execFile('mkdir', ['-p', dir]);
    await execFile('rm', ['-rf', file]);
    await execFile('mkdir', [file]);
    await execFile('sh', ['-c', `echo blocker > ${file}/blocker`]);
    broken.push(file);
  }
  return broken;
}

/** Тот же сбой, но с сохранением исходника: его можно вернуть (сценарий «сбой истории»). */
export async function breakHistoryTemporarily(histDirs: string[]) {
  const broken: string[] = [];
  for (const dir of histDirs) {
    const file = `${dir}/history.json`;
    if (!existsSync(dir)) await execFile('mkdir', ['-p', dir]);
    if (existsSync(file) && statSync(file).isFile()) await execFile('mv', [file, `${file}.qa-orig`]);
    else await execFile('sh', ['-c', `: > ${file}.qa-orig`]);
    await execFile('rm', ['-rf', file]);
    await execFile('mkdir', [file]);
    await execFile('sh', ['-c', `echo blocker > ${file}/blocker`]);
    broken.push(file);
  }
  return broken;
}

export async function restoreHistory(histDirs: string[]) {
  for (const dir of histDirs) {
    const file = `${dir}/history.json`;
    await execFile('rm', ['-rf', file]);
    if (existsSync(`${file}.qa-orig`) && statSync(`${file}.qa-orig`).size > 0) {
      await execFile('mv', [`${file}.qa-orig`, file]);
    } else {
      await execFile('rm', ['-f', `${file}.qa-orig`]);
    }
  }
}
