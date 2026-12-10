import { test, expect, type APIRequestContext } from '@playwright/test';
import { api, login, type Api } from './helpers';

// Засев фикстуры QA-К1 (ветка feat/key-chat-access, задача d09284d2).
// Часть 1 из двух: создаём проект, чаты и эпики через REST. Связи «эпик → ключевой чат»
// (SourceSessionId) и ожидание человека (AwaitingHumanSince) REST не принимает —
// их вписывает скрипт в data/tasks.json при ОСТАНОВЛЕННОМ стенде, затем стенд стартует заново.
// Главный спек — key-chat-k1.qa.spec.ts; он же убирает засеянное.

const PROJECT = 'QA-К1 · ключевой чат';
const EPIC_CLOSED = 'LLM-wiki — база знаний, которую ведёт ИИ';
const EPIC_ALERT = 'QA-К1 фича с тревогой без чата';
const EPIC_OPEN = 'QA-К1 открытая фича с ключевым в проекте';
const CHAT_CLOSED_RUNNER = 'QA-К1 чат-исполнитель закрытой';
const CHAT_ALERT_RUNNER = 'QA-К1 чат-исполнитель тревоги';
const CHAT_OPEN_RUNNER = 'QA-К1 чат-исполнитель открытой';
const CHAT_OPEN_KEY = 'QA-К1 ключевой чат в проекте';
const CHAT_CLOSED_KEY = 'Фича LLM-wiki — ведение (Софья)';
const CHAT_ALERT_KEY = 'QA-К1 ключевой чат тревоги';

test.describe.configure({ mode: 'serial' });

let request: APIRequestContext;
let client: Api;
let projectId: string;

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  const token = await login(request);
  client = api(request, token);
});

test.afterAll(async () => {
  await request?.dispose();
});

test('засев: проект, чаты и эпики для К1', async () => {
  const project = await client.post<{ id: string; name: string }>('/api/projects', {
    name: PROJECT,
    rootPath: '/home/an/qa-k1-2026-12/proj',
    createDirectory: true,
  });
  projectId = project.id;

  const mkSession = (name: string) =>
    client.post<{ id: string; status?: string }>(`/api/projects/${projectId}/sessions`, { name });
  const chatClosedRunner = await mkSession(CHAT_CLOSED_RUNNER);
  const chatAlertRunner = await mkSession(CHAT_ALERT_RUNNER);
  const chatOpenRunner = await mkSession(CHAT_OPEN_RUNNER);
  const chatOpenKey = await mkSession(CHAT_OPEN_KEY);

  const mkProjectless = (name: string) =>
    client.post<{ id: string; projectId?: string | null }>('/api/chats', { name });
  const chatClosedKey = await mkProjectless(CHAT_CLOSED_KEY);
  const chatAlertKey = await mkProjectless(CHAT_ALERT_KEY);

  // Ключевые чаты закрытой и тревожной фич — архивные и вне проекта (сценарий задачи).
  await client.put(`/api/chats/${chatClosedKey.id}/archived`, { archived: true });
  await client.put(`/api/chats/${chatAlertKey.id}/archived`, { archived: true });

  const mkEpic = (title: string) =>
    client.post<{ id: string; role?: string; status?: unknown }>(`/api/projects/${projectId}/tasks`, {
      title,
      role: 'feature',
    });
  const epicClosed = await mkEpic(EPIC_CLOSED);
  const epicAlert = await mkEpic(EPIC_ALERT);
  const epicOpen = await mkEpic(EPIC_OPEN);

  // Диагностика: id и статусы чатов нужны патчу и следующей части прогона.
  console.log(JSON.stringify({
    projectId,
    chats: {
      closedRunner: chatClosedRunner, alertRunner: chatAlertRunner, openRunner: chatOpenRunner,
      openKey: chatOpenKey, closedKey: chatClosedKey, alertKey: chatAlertKey,
    },
    epics: { closed: epicClosed, alert: epicAlert, open: epicOpen },
  }, null, 2));

  expect(chatClosedKey.projectId ?? null, 'ключевой чат закрытой фичи — вне проекта').toBeNull();
  expect(chatAlertKey.projectId ?? null, 'ключевой чат тревожной фичи — вне проекта').toBeNull();
});
