// Засев данных для браузерной приёмки второй фазы «Интерактивные этапы фичи»
// (QA 58026058, ветка fix/team-plan-once, кандидат 07364e213).
//
// Почему отдельный скрипт, а не beforeAll спека: карточки результата этапа (stage_result)
// в истории чата публикует сервер (TaskExecutionService/FeatureWatchService) только при
// реальном завершении хода. Здесь мы пишем историю напрямую — стенд перезапускается между
// засевом и прогоном (рецепт docs/operations/qa-stand.md), и карточки живут в ленте как
// настоящие, а решения по ним идут через боевой POST /api/tasks/{id}/stage-decision.
//
// Режимы:
//   node p2-seed.mjs            — API-засев, пишет ids.json (стенд запущен)
//   node p2-seed.mjs --history  — пишет history.json карточек (стенд ОСТАНОВЛЕН)
// Данные — префикс qa-p2-, уборка в afterAll спека (DELETE проектов каскадом).

import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

const BASE = process.env.BASE || 'http://127.0.0.1:5642';
const USER = process.env.E2E_USER || 'admin';
const PASS = process.env.E2E_PASS || 'qa-fa-2026';
// Каталог data стенда (DataPath в appsettings.Local.json): сюда ляжет история.
const DATA_DIR = process.env.QA_DATA_DIR || '/home/an/Sources/qa-fa-data';
const IDS_PATH = process.env.QA_IDS || '.cc-attachments/qa-p2/ids.json';
const READER = { username: 'qa-reader-p2', password: 'qa-reader-2026' };
const PREFIX = 'qa-p2';

async function call(method, path, body, token, okCodes = []) {
  const r = await fetch(BASE + path, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json;
  try { json = text ? JSON.parse(text) : undefined; } catch { json = text; }
  if (!r.ok && !okCodes.includes(r.status)) {
    throw new Error(`${method} ${path} → ${r.status}: ${text.slice(0, 500)}`);
  }
  return { status: r.status, json };
}

async function seed() {
  const login = await call('POST', '/api/auth/login', { username: USER, password: PASS });
  const token = login.json.token;

  // Общие проекты: рубильник включён в appsettings.Local.json стенда, здесь — флаг админа.
  await call('PUT', '/api/feature-flags/shared-projects', { enabled: true }, token, [400]);

  // Читатель общего проекта (409 — уже есть).
  await call('POST', '/api/users', { username: READER.username, password: READER.password, role: 'user' }, token, [409]);

  const stamp = Date.now();
  const projectA = (await call('POST', '/api/projects', {
    name: `${PREFIX}-A-${stamp}`, rootPath: `/tmp/${PREFIX}-A-${stamp}`, createDirectory: true,
  }, token)).json;
  const projectB = (await call('POST', '/api/projects', {
    name: `${PREFIX}-B-${stamp}`, rootPath: `/tmp/${PREFIX}-B-${stamp}`, createDirectory: true,
  }, token)).json;
  await call('POST', `/api/projects/${projectB.id}/members`, { username: READER.username, role: 'reader' }, token);

  // Руководитель проекта: без него проектный чат не заводится (400 no_project_persona).
  async function ensureLead(projectId, name) {
    const p = (await call('POST', '/api/personas', {
      name, role: 'Руководитель', description: 'фикстура QA-приёмки', scope: 'project', projectId,
    }, token)).json;
    await call('POST', `/api/personas/${p.id}/make-default`, undefined, token);
    return p.id;
  }
  const leadA = await ensureLead(projectA.id, `${PREFIX} · Руководитель A`);
  const leadB = await ensureLead(projectB.id, `${PREFIX} · Руководитель B`);

  const chatA = (await call('POST', `/api/projects/${projectA.id}/sessions`, { name: `${PREFIX}-чат-A-${stamp}` }, token)).json;
  const chatB = (await call('POST', `/api/projects/${projectB.id}/sessions`, { name: `${PREFIX}-чат-B-${stamp}` }, token)).json;
  const chatBpriv = (await call('POST', `/api/projects/${projectB.id}/sessions`, { name: `${PREFIX}-приват-${stamp}`, private: true }, token)).json;

  // Шаблоны проекта: копия «Полного цикла» с нужными гейтами.
  const tpls = (await call('GET', '/api/workflow-templates', undefined, token)).json;
  const full = tpls.find(e => e.template.id === 'builtin-full-cycle').template;
  const cloneStages = () => JSON.parse(JSON.stringify(full.stages));
  const byRole = (stages, role) => stages.find(s => s.role === role);

  function buildStages({ planApproval }) {
    const stages = cloneStages();
    const interview = byRole(stages, 'interview');
    if (interview) Object.assign(interview, { presence: 'optional', show: true });
    if (interview) { delete interview.approval; delete interview.executor; }
    const design = byRole(stages, 'design');
    if (design) Object.assign(design, { presence: 'optional', show: true, approval: false });
    if (design) delete design.executor;
    const plan = byRole(stages, 'plan');
    if (plan) Object.assign(plan, { presence: 'on', show: true, executor: 'task' });
    if (plan) {
      if (planApproval) plan.approval = true; else delete plan.approval;
    }
    return stages;
  }

  async function createTemplate(projectId, name, planApproval) {
    const created = (await call('POST', `/api/workflow-templates?projectId=${projectId}`, {
      id: '', name, description: 'фикстура QA-приёмки второй фазы', version: 0,
      stages: buildStages({ planApproval }),
    }, token)).json;
    return created.template?.id ?? created.id;
  }

  const tplA1 = await createTemplate(projectA.id, `${PREFIX}-T1-${stamp}`, true);
  const tplA2 = await createTemplate(projectA.id, `${PREFIX}-T2-${stamp}`, false);
  const tplB = await createTemplate(projectB.id, `${PREFIX}-TB-${stamp}`, true);

  async function createEpic(projectId, title) {
    return (await call('POST', `/api/projects/${projectId}/tasks`, { title, role: 'feature' }, token)).json;
  }
  async function confirmRoute(epicId, templateId) {
    const r = await call('POST', `/api/tasks/${epicId}/workflow/confirm`, { templateId }, token);
    return r.json;
  }
  async function createArtifact(projectId, epicId, role, title) {
    return (await call('POST', `/api/projects/${projectId}/tasks`, {
      title, featureId: epicId, role,
    }, token)).json;
  }
  async function done(taskId, resultMarkdown) {
    return (await call('PUT', `/api/tasks/${taskId}`, { status: 'done', resultMarkdown }, token)).json;
  }

  // ── A1: план с согласованием + дизайн «только показ» (approval=false) ──
  const epicA1 = await createEpic(projectA.id, `${PREFIX} · фича A1 · согласование плана`);
  await confirmRoute(epicA1.id, tplA1);
  const planA1 = await createArtifact(projectA.id, epicA1.id, 'plan', `${PREFIX} · План A1`);
  const doneA1 = await done(planA1.id,
    `# План A1\n\nПервый абзац итога — выжимка для карточки.\n\n## Раздел\n\nТекст плана для читалки.`);
  const designA1 = await createArtifact(projectA.id, epicA1.id, 'design', `${PREFIX} · Дизайн A1`);
  const doneD1 = await done(designA1.id,
    `# Дизайн A1\n\nДизайн-результат: согласование выключено в маршруте.\n\n## Экран\n\nТекст дизайна.`);

  // ── A2: план без поля Approval — решение не требуется (только показ) ──
  const epicA2 = await createEpic(projectA.id, `${PREFIX} · фича A2 · только показ`);
  await confirmRoute(epicA2.id, tplA2);
  const planA2 = await createArtifact(projectA.id, epicA2.id, 'plan', `${PREFIX} · План A2`);
  const doneA2 = await done(planA2.id,
    `# План A2\n\nВыжимка плана без согласования: решение не требуется.`);

  // ── A3: две версии плана — v1 вытеснена, v2 ждёт решения ──
  const epicA3 = await createEpic(projectA.id, `${PREFIX} · фича A3 · две версии`);
  await confirmRoute(epicA3.id, tplA1);
  const planA3 = await createArtifact(projectA.id, epicA3.id, 'plan', `${PREFIX} · План A3`);
  await done(planA3.id, `# План A3 v1\n\nПервая версия плана.`);
  await call('PUT', `/api/tasks/${planA3.id}`, { status: 'inProgress' }, token);
  const doneA3 = await done(planA3.id, `# План A3 v2\n\nВторая версия плана после доработки.`);

  // ── B: общий проект, план ждёт согласования (для взгляда участника) ──
  const epicB = await createEpic(projectB.id, `${PREFIX} · фича B · общий проект`);
  await confirmRoute(epicB.id, tplB);
  const planB = await createArtifact(projectB.id, epicB.id, 'plan', `${PREFIX} · План B`);
  const doneB = await done(planB.id, `# План B\n\nПлан общего проекта ждёт решения владельца.`);

  // Сверка: то, что увидит фронт.
  const wf = (await call('GET', `/api/tasks/${epicA1.id}/workflow`, undefined, token)).json;
  const pageA1 = (await call('GET', `/api/tasks/features/${epicA1.id}`, undefined, token)).json;
  const ids = {
    stamp, projectA: projectA.id, projectB: projectB.id,
    // Ключ истории до первого хода агента — id чата (SessionHistory.HistoryKeyOf).
    chatA: { id: chatA.id, csid: chatA.claudeSessionId ?? chatA.id },
    chatB: { id: chatB.id, csid: chatB.claudeSessionId ?? chatB.id },
    chatBpriv: { id: chatBpriv.id, csid: chatBpriv.claudeSessionId ?? chatBpriv.id },
    reader: READER,
    templates: { tplA1, tplA2, tplB },
    epics: { A1: epicA1.id, A2: epicA2.id, A3: epicA3.id, B: epicB.id },
    tasks: {
      planA1: { id: planA1.id, version: doneA1.resultVersion, decision: doneA1.stageDecision?.state },
      designA1: { id: designA1.id, version: doneD1.resultVersion, decision: doneD1.stageDecision?.state },
      planA2: { id: planA2.id, version: doneA2.resultVersion, decision: doneA2.stageDecision?.state },
      planA3: { id: planA3.id, version: doneA3.resultVersion, decision: doneA3.stageDecision?.state },
      planB: { id: planB.id, version: doneB.resultVersion, decision: doneB.stageDecision?.state },
    },
    routeStages: wf.workflow?.stages?.map(s => ({ id: s.id, role: s.role, show: s.show, approval: s.approval, executor: s.executor })),
    pagePlans: pageA1.run?.plans?.map(p => ({ taskId: p.taskId, role: p.role, version: p.version, decisionState: p.decisionState })),
  };
  mkdirSync(dirname(IDS_PATH), { recursive: true });
  writeFileSync(IDS_PATH, JSON.stringify(ids, null, 2));
  console.log(JSON.stringify(ids, null, 2));
}

function historyCard(ids, { task, role, version, state, summary, decidedBy = null, comment = null }) {
  return {
    kind: 'stage_result',
    id: `stage-result:${task}:v${version}`,
    taskId: task,
    stageId: role,
    role,
    version,
    state,
    summary,
    mockupPaths: [],
    decidedBy,
    comment,
  };
}

function writeHistory() {
  const ids = JSON.parse(readFileSync(IDS_PATH, 'utf8'));
  const t = ids.tasks;
  const chatA = [
    { kind: 'user_message', text: 'QA второй фазы: карточки результатов этапов в этом чате.', timestamp: ids.stamp },
    historyCard(ids, { task: t.planA1.id, role: 'plan', version: 1, state: 'pending', summary: 'Первый абзац итога — выжимка для карточки.' }),
    historyCard(ids, { task: t.designA1.id, role: 'design', version: 1, state: 'approved', summary: 'Дизайн-результат: согласование выключено в маршруте.', decidedBy: 'auto' }),
    historyCard(ids, { task: t.planA2.id, role: 'plan', version: 1, state: '', summary: 'Выжимка плана без согласования: решение не требуется.' }),
    historyCard(ids, { task: t.planA3.id, role: 'plan', version: 1, state: 'pending', summary: 'Первая версия плана.' }),
    historyCard(ids, { task: t.planA3.id, role: 'plan', version: 2, state: 'pending', summary: 'Вторая версия плана после доработки.' }),
  ];
  const chatB = [
    { kind: 'user_message', text: 'QA второй фазы: общий проект, взгляд участника.', timestamp: ids.stamp },
    historyCard(ids, { task: t.planB.id, role: 'plan', version: 1, state: 'pending', summary: 'План общего проекта ждёт решения владельца.' }),
  ];
  const write = (csid, list) => {
    const dir = `${DATA_DIR}/sessions/${csid}`;
    mkdirSync(dir, { recursive: true });
    writeFileSync(`${dir}/history.json`, JSON.stringify(list, null, 2));
    console.log('история:', `${dir}/history.json`, list.length);
  };
  write(ids.chatA.csid, chatA);
  write(ids.chatB.csid, chatB);
}

if (process.argv.includes('--history')) writeHistory();
else await seed();
