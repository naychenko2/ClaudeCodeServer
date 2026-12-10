import { test, expect, type APIRequestContext } from '@playwright/test';
import { api, login, type Api } from './helpers';

// Засев повторной проверки QA-2 (R4/R5) ветки feat/key-chat-access, доработка e0cedad84.
// Часть 1 из двух: проекты, чаты и эпики через REST. Связи «эпик → ключевой чат»
// (SourceSessionId) и статус закрытой фичи REST не принимает — их вписывает patch-tasks.py
// в data/tasks.json при ОСТАНОВЛЕННОМ стенде, затем стенд стартует заново.
// Главный спек — key-chat-k2-recheck.qa.spec.ts; он же убирает засеянное.
//
// Мир фикстуры (префикс QA-K2R):
//  · «QA-K2R4 ...» — проект без живых чатов; закрытая фича с ключевым чатом вне проекта
//    и в архиве. R4: раскрытая закрытая группа обязана показать строку-ссылку.
//  · «QA-K2R5 ...» — проект, где все чаты в архиве; у фичи ключевой чат вне проекта
//    (архивный) — ветка К2: пустая группа со строкой-ссылкой. R5: группа видна,
//    «Все чаты в архиве» не рисуется.
//  · «QA-K2R5N ...» — проект, где все чаты в архиве, фичи без ключевого чата.
//    R5-негатив: «Все чаты в архиве» показывается как раньше.

const PREFIX = 'QA-K2R';
const PROJECT_R4 = `${PREFIX}4 · закрытая фича с ключевым в архиве`;
const PROJECT_R5 = `${PREFIX}5 · всё в архиве, фича с ключевым`;
const PROJECT_R5N = `${PREFIX}5N · всё в архиве, без ключевого`;
const EPIC_R4 = `${PREFIX}4 закрытая фича без чатов в срезе`;
const EPIC_R5 = `${PREFIX}5 фича с ключевым чатом в архиве`;
const EPIC_R5N = `${PREFIX}5N фича без ключевого чата`;
const CHAT_R4_KEY = `${PREFIX}4 ключевой чат другого проекта`;
const CHAT_R5_ARCH = `${PREFIX}5 архивный чат проекта`;
const CHAT_R5_KEY = `${PREFIX}5 ключевой чат другого проекта`;
const CHAT_R5N_ARCH = `${PREFIX}5N архивный чат`;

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

test('засев: три проекта, чаты и эпики для R4/R5', async () => {
  // Проект R4: ни одного живого чата; ключевой чат — вне проектов и в архиве.
  const p4 = await client.post<{ id: string; name: string }>('/api/projects', {
    name: PROJECT_R4,
    rootPath: '/home/an/qa-k2-recheck/proj-r4',
    createDirectory: true,
  });
  const keyOther = await client.post<{ id: string; projectId?: string | null }>('/api/chats', { name: CHAT_R4_KEY });
  await client.put(`/api/chats/${keyOther.id}/archived`, { archived: true });

  // Проект R5: все чаты проекта в архиве; ключевой чат фичи — вне проекта и в архиве,
  // чтобы попала именно ветка К2 (пустая группа со строкой-ссылкой).
  const p5 = await client.post<{ id: string; name: string }>('/api/projects', {
    name: PROJECT_R5,
    rootPath: '/home/an/qa-k2-recheck/proj-r5',
    createDirectory: true,
  });
  const archProjectChat = await client.post<{ id: string }>(`/api/projects/${p5.id}/sessions`, { name: CHAT_R5_ARCH });
  await client.put(`/api/chats/${archProjectChat.id}/archived`, { archived: true });
  const keyArch = await client.post<{ id: string; projectId?: string | null }>('/api/chats', { name: CHAT_R5_KEY });
  await client.put(`/api/chats/${keyArch.id}/archived`, { archived: true });

  // Проект R5-негатив: чат в архиве, у фичи ключевого чата нет.
  const p5n = await client.post<{ id: string; name: string }>('/api/projects', {
    name: PROJECT_R5N,
    rootPath: '/home/an/qa-k2-recheck/proj-r5n',
    createDirectory: true,
  });
  const archOnly = await client.post<{ id: string }>(`/api/projects/${p5n.id}/sessions`, { name: CHAT_R5N_ARCH });
  await client.put(`/api/chats/${archOnly.id}/archived`, { archived: true });

  const mkEpic = (projectId: string, title: string) =>
    client.post<{ id: string; role?: string }>(`/api/projects/${projectId}/tasks`, {
      title,
      role: 'feature',
    });
  const epicR4 = await mkEpic(p4.id, EPIC_R4);
  const epicR5 = await mkEpic(p5.id, EPIC_R5);
  const epicR5N = await mkEpic(p5n.id, EPIC_R5N);

  // Диагностика: id нужны патчу data/tasks.json и следующему спеку.
  console.log(JSON.stringify({
    r4: { projectId: p4.id, epicId: epicR4.id, keyChatId: keyOther.id },
    r5: { projectId: p5.id, epicId: epicR5.id, keyChatId: keyArch.id, projectArchChatId: archProjectChat.id },
    r5n: { projectId: p5n.id, epicId: epicR5N.id, archChatId: archOnly.id },
  }, null, 2));

  expect(keyOther.projectId ?? null, 'ключевой чат R4 — вне проектов').toBeNull();
  expect(keyArch.projectId ?? null, 'ключевой чат R5 — вне проектов').toBeNull();
});
