// Сид M2-Q0 (Вера). Две команды — порядок важен, потому что остановка стенда
// сбрасывает историю живых чатов пустым снимком:
//
//   1) node m2-access-return.seed.mjs          # на ЖИВОМ стенде: проекты, чаты, фикстура
//   2) <погасить стенд>
//   3) node m2-access-return.seed.mjs histories # после остановки: длинная история в data/
//   4) <поднять стенд>
//   5) playwright-прогон m2-access-return.qa.spec.ts (читает /tmp/qa-m2q0-fixture.json)
//
// Стенд: BASE_URL (по умолчанию http://127.0.0.1:5501), учётка E2E_USER/E2E_PASS.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:5501';
const USER = process.env.E2E_USER || 'admin';
const PASS = process.env.E2E_PASS || '12345';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.resolve(HERE, '../../../backend/ClaudeHomeServer/bin/Debug/net10.0/data');
const FIXTURE = '/tmp/qa-m2q0-fixture.json';
const PREFIX = 'qa-m2q0-';

async function apiSeed() {
  const login = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: USER, password: PASS }),
  });
  if (!login.ok) throw new Error(`логин: ${login.status}`);
  const { token } = await login.json();
  const H = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const post = async (url, body) => {
    const r = await fetch(`${BASE}${url}`, { method: 'POST', headers: H, body: JSON.stringify(body) });
    if (!r.ok) throw new Error(`POST ${url} → ${r.status} ${await r.text()}`);
    return r.json();
  };

  const stamp = Date.now();
  const projectName = `${PREFIX}проект-${stamp}`;
  const emptyProjectName = `${PREFIX}безчатов-${stamp}`;
  const chatName = `${PREFIX}чат-${stamp}`;
  const emptyChatName = `${PREFIX}пустой-${stamp}`;
  const personalName = `${PREFIX}личный-${stamp}`;
  const projectRoot = `/tmp/${PREFIX}p-${stamp}`;
  const emptyProjectRoot = `/tmp/${PREFIX}e-${stamp}`;

  const p = await post('/api/projects', { name: projectName, rootPath: projectRoot, createDirectory: true });
  const ep = await post('/api/projects', { name: emptyProjectName, rootPath: emptyProjectRoot, createDirectory: true });
  mkdirSync(projectRoot, { recursive: true });
  writeFileSync(path.join(projectRoot, 'readme.md'), `# ${projectName}\n\nФайл для проверки возврата в чат.\n`);
  writeFileSync(path.join(projectRoot, 'notes.txt'), 'Заметка проекта Q0\n');

  const c1 = await post(`/api/projects/${p.id}/sessions`, { name: chatName });
  const c2 = await post(`/api/projects/${p.id}/sessions`, { name: emptyChatName });
  const pc = await post('/api/chats', { name: personalName });

  const fx = {
    projectId: p.id, emptyProjectId: ep.id, chatId: c1.id, emptyChatId: c2.id, personalChatId: pc.id,
    projectName, chatName, emptyChatName, personalName,
    projectRoot, emptyProjectRoot, stamp,
  };
  writeFileSync(FIXTURE, JSON.stringify(fx, null, 2));
  console.log('фикстура записана:', FIXTURE);
  console.log(JSON.stringify(fx, null, 2));
  console.log('\nДальше: погасить стенд → histories → поднять стенд → прогон спека.');
}

function writeHistories() {
  const fx = JSON.parse(readFileSyncSafe(FIXTURE));
  const t0 = Date.now() - 6 * 60 * 60 * 1000;
  for (const [name, cid] of [['project', fx.chatId], ['personal', fx.personalChatId]]) {
    const events = [{ kind: 'session_started', model: 'claude-opus-5', mode: 'acceptEdits', turnWorktree: null }];
    for (let i = 0; i < 34; i++) {
      events.push({
        kind: 'user_message', timestamp: t0 + i * 60_000,
        text: `Вопрос ${i + 1}: как продвигается шаг волны M2? Расскажи подробно про доступ и возврат.`,
        attachedPaths: null, senderPersonaId: null, systemDirective: null,
      });
      events.push({
        kind: 'text', timestamp: t0 + i * 60_000 + 2_000,
        text: `Ответ ${i + 1}. Панели собраны из одного допуска, возврат держит тот же чат, якорь и смещение. `
          + 'Это длинная реплика для проверки прокрутки: текст занимает несколько строк на телефоне, '
          + 'поэтому середина ленты измерима, а прокрутка к середине даёт стабильный якорь.',
        personaId: null, model: 'claude-opus-5', parentToolUseId: null,
      });
    }
    const dir = path.join(DATA, 'sessions', cid);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'history.json'), JSON.stringify(events));
    console.log(`история ${name}: ${dir}/history.json`);
  }
}

function readFileSyncSafe(file) {
  return readFileSync(file, 'utf8');
}

const mode = process.argv[2];
if (mode === 'histories') writeHistories();
else await apiSeed();
