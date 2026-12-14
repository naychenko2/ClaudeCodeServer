// Подготовка стенда для ui_probe по блоку очереди (QA-B1F1).
//
// ui_probe — отдельный инструмент: он не умеет засевать данные, только открывать маршрут.
// Поэтому P1 создаёт проект, чат и детерминированное окно «идёт ход» (ответ модели держит
// мок steer-b2-mock.mjs), ставит в очередь две агентские записи и пишет файл probe.json.
// Затем ui_probe открывает маршрут на 360 и 1280, после чего P2 убирает фикстуру.
//
// Запуск группой: --grep "P1" → ui_probe → --grep "P2". Мок поднимается СНАРУЖИ (Bash):
// иначе он умрёт вместе с процессом спека между P1 и ui_probe.

import { existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { test, expect, type APIRequestContext } from '@playwright/test';
import { api, login, seed, type Api } from './helpers';

const PREFIX = 'qa-b1f1-probe-';
const MOCK = process.env.MOCK_URL || 'http://127.0.0.1:18131';
const STATE = '/home/an/Sources/ClaudeCodeServer-inter-chat-steer/.cc-attachments/qa-b1f1/probe.json';
const BASE = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:5522';
const MODEL = 'qa-mock-model';

let request: APIRequestContext;
let client: Api;
let seeded: ReturnType<typeof seed>;

const hdr = () => ({ Authorization: `Bearer ${token}` });
let token: string;

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function mockPost(path: string, body: unknown = {}): Promise<void> {
  const r = await fetch(`${MOCK}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  expect(r.ok, `мок ${path} → ${r.status}`).toBeTruthy();
}

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  seeded = seed(client);
  mkdirSync('/home/an/Sources/ClaudeCodeServer-inter-chat-steer/.cc-attachments/qa-b1f1', { recursive: true });
  // Мок должен быть поднят снаружи: ui_probe работает между P1 и P2
  const up = await fetch(`${MOCK}/mock/state`).then(r => r.ok).catch(() => false);
  expect(up, 'мок steer-b2-mock.mjs поднят снаружи (:18131)').toBeTruthy();
});

test.afterAll(async () => {
  if (!existsSync(STATE)) await seeded?.cleanup();
  await request?.dispose();
});

test('P1 — фикстура для ui_probe: идёт ход, в очереди две записи', async () => {
  test.setTimeout(180_000);
  const stamp = `${Date.now()}`.slice(-6);
  const name = `${PREFIX}${stamp}`;
  const project = await seeded.project(name, `/tmp/${name}`);
  const r = await request.post(`/api/projects/${project.id}/sessions`, {
    headers: hdr(), data: { name: `${name}-цель`, model: MODEL },
  });
  expect(r.ok(), `чат (${r.status()})`).toBeTruthy();
  const chatId = (await r.json() as { id: string }).id;

  // Окно «идёт ход»: ответ на запрос с маркером держит мок.
  await mockPost('/mock/hold', { on: false });
  await mockPost('/mock/release');
  await mockPost('/mock/hold', { next: 1, contains: 'PROBE-ХОД-ЦЕЛИ' });
  const started = await request.post(`/api/sessions/${chatId}/messages`, {
    headers: hdr(), data: { text: 'PROBE-ХОД-ЦЕЛИ: посчитай числа', wait: 'none' },
  });
  expect(started.ok(), `ход цели (${started.status()})`).toBeTruthy();

  for (let i = 0; i < 60; i++) {
    const list = await request.get(`/api/projects/${project.id}/sessions`, { headers: hdr() });
    const sessions = await list.json() as Array<{ id: string; status?: string }>;
    if (sessions.find(s => s.id === chatId)?.status === 'working') break;
    await sleep(500);
  }

  // Две агентские записи в очередь (REST-канал агентов, та же точка SessionMessagingService).
  for (const mark of ['PROBE-A первая запись', 'PROBE-B вторая запись']) {
    const q = await request.post(`/api/sessions/${chatId}/messages`, {
      headers: { ...hdr(), 'X-Agent-Depth': '1' },
      data: { text: mark, wait: 'none', deliver: 'queue' },
    });
    expect(q.ok(), `очередь «${mark}» (${q.status()})`).toBeTruthy();
  }
  const pend = await client.get<Array<{ text: string; preemptable?: boolean }>>(`/api/sessions/${chatId}/pending`);
  expect(pend.map(p => p.text), 'очередь: A и B').toEqual(['PROBE-A первая запись', 'PROBE-B вторая запись']);
  expect(pend.every(p => p.preemptable === true), 'обе записи допущены к перебою').toBeTruthy();

  writeFileSync(STATE, JSON.stringify({
    url: BASE, path: `/#/project/${project.id}/chat/${chatId}`, projectId: project.id, chatId,
  }, null, 1));
  console.log('PROBE-STATE', readFileSync(STATE, 'utf8'));
});

test('P2 — убрать фикстуру после ui_probe', async () => {
  test.setTimeout(120_000);
  expect(existsSync(STATE), 'probe.json от P1').toBeTruthy();
  const state = JSON.parse(readFileSync(STATE, 'utf8')) as { projectId: string };
  await mockPost('/mock/hold', { on: false });
  await mockPost('/mock/release');
  const del = await request.delete(`/api/projects/${state.projectId}`, { headers: hdr() });
  expect(del.ok() || del.status() === 404, `проект удалён (${del.status()})`).toBeTruthy();
  rmSync(STATE, { force: true });
  await seeded?.cleanup();
});
