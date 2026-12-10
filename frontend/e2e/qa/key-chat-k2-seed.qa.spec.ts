import { test, expect, type APIRequestContext } from '@playwright/test';
import { api, login, type Api } from './helpers';

// Засев фикстуры QA-К2 (ветка feat/key-chat-access, шаг К2).
// Часть 1 из двух: проект, чаты и эпики через REST. Связи «эпик → ключевой чат»
// (SourceSessionId/ExecutorLaunchedBySessionId) и статус закрытой фичи REST не принимает —
// их вписывает скрипт в data/tasks.json при ОСТАНОВЛЕННОМ стенде, затем стенд стартует заново.
// Главный спек — key-chat-k2.qa.spec.ts; он же убирает засеянное.
//
// Мир фикстуры (все имена — с префиксом QA-К2):
//  · «QA-К2 открытая фича без чатов в срезе» — открыта, ключевой чат вне проектов;
//    других чатов у фичи нет вовсе → К2: пустая группа с одной строкой-ссылкой «в другом проекте».
//  · «QA-К2 закрытая фича без чатов в срезе» — закрыта, ключевой чат вне проектов и в архиве;
//    других чатов нет → под «Закрытые», строка «в архиве».
//  · «QA-К2 обычная фича с чатами» — открыта, ключевой чат и исполнитель в проекте:
//    обычная группа не должна сломаться, закреплённый исполнитель — в «Закреплённых».
//  · «QA-К2 фича без ключевого и без чатов» — не рисуется вовсе (ни заголовка, ни группы).

const PROJECT = 'QA-К2 · ключевой чат вне среза';
const EPIC_OPEN = 'QA-К2 открытая фича без чатов в срезе';
const EPIC_CLOSED = 'QA-К2 закрытая фича без чатов в срезе';
const EPIC_NORMAL = 'QA-К2 обычная фича с чатами';
const EPIC_EMPTY = 'QA-К2 фича без ключевого и без чатов';
const CHAT_KEY_OTHER = 'QA-К2 ключевой чат другого проекта';
const CHAT_KEY_ARCH = 'QA-К2 ключевой чат в архиве';
const CHAT_KEY_OWN = 'QA-К2 ключевой чат в проекте';
const CHAT_RUNNER_OWN = 'QA-К2 чат-исполнитель обычной фичи';

test.describe.configure({ mode: 'serial' });

let request: APIRequestContext;
let client: Api;

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  const token = await login(request);
  client = api(request, token);
});

test.afterAll(async () => {
  await request?.dispose();
});

test('засев: проект, чаты и эпики для К2', async () => {
  const project = await client.post<{ id: string; name: string }>('/api/projects', {
    name: PROJECT,
    rootPath: '/home/an/qa-k2-2026-12/proj',
    createDirectory: true,
  });
  const projectId = project.id;

  const mkSession = (name: string) =>
    client.post<{ id: string; status?: string; projectId?: string | null }>(
      `/api/projects/${projectId}/sessions`, { name });
  const keyOwn = await mkSession(CHAT_KEY_OWN);
  const runnerOwn = await mkSession(CHAT_RUNNER_OWN);

  // Ключевые чаты вне проектов: у открытой фичи живой, у закрытой — архивный.
  const mkProjectless = (name: string) =>
    client.post<{ id: string; projectId?: string | null }>('/api/chats', { name });
  const keyOther = await mkProjectless(CHAT_KEY_OTHER);
  const keyArch = await mkProjectless(CHAT_KEY_ARCH);
  await client.put(`/api/chats/${keyArch.id}/archived`, { archived: true });

  // Закреплённый чат обычной фичи — секция «Закреплённые» режима «Фичи».
  await client.put(`/api/chats/${runnerOwn.id}/user-state`, { pinned: true });

  const mkEpic = (title: string) =>
    client.post<{ id: string; role?: string }>(`/api/projects/${projectId}/tasks`, {
      title,
      role: 'feature',
    });
  const epicOpen = await mkEpic(EPIC_OPEN);
  const epicClosed = await mkEpic(EPIC_CLOSED);
  const epicNormal = await mkEpic(EPIC_NORMAL);
  const epicEmpty = await mkEpic(EPIC_EMPTY);

  // Диагностика: id нужны патчу next-шага и следующему прогону.
  console.log(JSON.stringify({
    projectId,
    chats: {
      keyOwn, runnerOwn, keyOther, keyArch,
    },
    epics: { open: epicOpen, closed: epicClosed, normal: epicNormal, empty: epicEmpty },
  }, null, 2));

  expect(keyOther.projectId ?? null, 'ключевой чат открытой фичи — вне проектов').toBeNull();
  expect(keyArch.projectId ?? null, 'ключевой чат закрытой фичи — вне проектов').toBeNull();
});
