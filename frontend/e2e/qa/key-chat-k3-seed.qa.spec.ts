import { test, expect, type APIRequestContext } from '@playwright/test';
import { api, login, type Api } from './helpers';

// Засев повторной проверки QA-3 (дефект e059de6d, доработка 1af03ec2) ветки
// feat/key-chat-access. Часть 1 из двух: проекты, чаты и эпики через REST. Связи
// «эпик → ключевой чат» (SourceSessionId) и статус закрытой фичи REST не принимает —
// их вписывает patch-tasks.py в data/tasks.json при ОСТАНОВЛЕННОМ стенде, затем стенд
// стартует заново. Главный спек — key-chat-k3.qa.spec.ts; он же убирает засеянное.
//
// Мир фикстуры (префикс QA-K3), два проекта:
//  · «QA-K3 · проект с фичами» (P1):
//      – фича «с живым чатом»: ключевой чат — живой чат ЭТОГО проекта, он виден хабу.
//        Контроль: группа в хабе «По фичам» рисуется как раньше.
//      – фича «без чатов, ключевой в архиве»: ключевой чат вне проектов и в архиве,
//        других чатов нет. Дефект: под фильтром хаб не должен дать ей пустой заголовок.
//        Список проекта при этом обязан показать пустую группу со строкой-ссылкой К2.
//      – «закрытая фича с ключевым»: эпик Done, ключевой чат в архиве, чатов нет.
//        Тоже не должна давать заголовка в хабе.
//  · «QA-K3 · второй проект» (P2): «чужая фича с ключевым» — эпик другого проекта,
//    ключевой чат в архиве, чатов нет. Хабу (scope=all) она видна как фича индекса,
//    но заголовка под фильтром давать не должна.

const PREFIX = 'QA-K3';
const PROJECT_1 = `${PREFIX} · проект с фичами`;
const PROJECT_2 = `${PREFIX} · второй проект`;
const EPIC_LIVE = `${PREFIX} фича с живым чатом`;
const EPIC_KEYONLY = `${PREFIX} фича без чатов, ключевой в архиве`;
const EPIC_CLOSED = `${PREFIX} закрытая фича с ключевым`;
const EPIC_OTHER = `${PREFIX} чужая фича с ключевым`;
const CHAT_LIVE = `${PREFIX} живой чат фичи`;
const CHAT_NO_FEATURE = `${PREFIX} чат без фичи`;
const CHAT_KEY_ARCH = `${PREFIX} ключевой чат в архиве`;
const CHAT_KEY_CLOSED = `${PREFIX} ключевой чат закрытой`;
const CHAT_KEY_OTHER = `${PREFIX} ключевой чат чужой фичи`;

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

test('засев: два проекта, чаты и эпики для QA-3', async () => {
  const p1 = await client.post<{ id: string; name: string }>('/api/projects', {
    name: PROJECT_1,
    rootPath: '/home/an/qa-k3-2026-12/proj1',
    createDirectory: true,
  });
  const p2 = await client.post<{ id: string; name: string }>('/api/projects', {
    name: PROJECT_2,
    rootPath: '/home/an/qa-k3-2026-12/proj2',
    createDirectory: true,
  });

  // Живой чат фичи — в проекте P1, он и есть ключевой чат «живой» фичи.
  const live = await client.post<{ id: string }>(`/api/projects/${p1.id}/sessions`, { name: CHAT_LIVE });

  // Чат без фичи — хвост «Без фичи» хаба «По фичам» (порядок групп: фича → хвост).
  const noFeature = await client.post<{ id: string; projectId?: string | null }>('/api/chats', { name: CHAT_NO_FEATURE });
  expect(noFeature.projectId ?? null, 'чат без фичи — вне проектов').toBeNull();

  // Ключевые чаты без чатов в срезе — вне проектов и в архиве.
  const mkProjectless = async (name: string) => {
    const c = await client.post<{ id: string; projectId?: string | null }>('/api/chats', { name });
    await client.put(`/api/chats/${c.id}/archived`, { archived: true });
    expect(c.projectId ?? null, `«${name}» — вне проектов`).toBeNull();
    return c;
  };
  const keyArch = await mkProjectless(CHAT_KEY_ARCH);
  const keyClosed = await mkProjectless(CHAT_KEY_CLOSED);
  const keyOther = await mkProjectless(CHAT_KEY_OTHER);

  const mkEpic = (projectId: string, title: string) =>
    client.post<{ id: string; role?: string }>(`/api/projects/${projectId}/tasks`, {
      title,
      role: 'feature',
    });
  const epicLive = await mkEpic(p1.id, EPIC_LIVE);
  const epicKeyonly = await mkEpic(p1.id, EPIC_KEYONLY);
  const epicClosed = await mkEpic(p1.id, EPIC_CLOSED);
  const epicOther = await mkEpic(p2.id, EPIC_OTHER);

  // Диагностика: id нужны патчу data/tasks.json и следующему спеку.
  console.log(JSON.stringify({
    p1: p1.id,
    p2: p2.id,
    chats: { live: live.id, keyArch: keyArch.id, keyClosed: keyClosed.id, keyOther: keyOther.id },
    epics: {
      live: epicLive.id, keyonly: epicKeyonly.id, closed: epicClosed.id, other: epicOther.id,
    },
  }, null, 2));
});
