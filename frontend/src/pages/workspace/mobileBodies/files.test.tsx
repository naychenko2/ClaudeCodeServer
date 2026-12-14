// M2-W2F · тесты адаптера мобильных «Файлов» и «Изменений» (files.tsx):
//  • c1 — файловый поток серверного проекта: поиск → открыть/скачать →
//    создать/загрузить/перенесить/удалить — по 1 вызову; образец добавляется
//    БЕЗ смены объекта (attachRef ролью 'reference', setPrimary 0), явный выбор
//    меняет объект один раз; «назад» возвращает ту же папку и позицию;
//  • c2 — поток изменений: на двух изменённых файлах выбор одного, скоупы
//    («этот чат» отдельно от дерева), ветка, история и сравнение показывают
//    заданную область; откат — 0 вызовов до подтверждения, 1 после; при
//    выключенной автопубликации коммит выбранного даёт 0 публикаций,
//    отдельная кнопка — 1;
//  • c3 — Gates записи по четырём якорям (fileWrite/restore/pick/gitWrite):
//    у читателя и через ретранслятор 0 запрещённых записей, в личной области
//    0 проектных запросов, у ребёнка 0 запросов Git; офлайн у разрешённого
//    входа видна причина;
//  • c4 — filesRace: двойной тап → 1 запрос; поздний A после A→B → 0 изменений
//    B (в том числе завершение прежнего поколения не освобождает запись
//    свежего); отказ сохраняет ввод и перехватывает исключение.
// Окружение — node, чистые функции: поверхности API (files/git/контекст)
// внедряются моками напрямую, реальные модули в тесте не дёргаются.
import { describe, it, expect, vi } from 'vitest';
import type {
  Project, FileEntry, GitStatus, GitBranchInfo, GitLogEntry, GitCommitDetail, ChangedBySession,
} from '../../../types';
import { RELAY_ROUTE_REASON } from '../../../lib/projectCapabilities';
import { personalFilesId } from '../../../features/files/personalFiles';
import type { MobilePanelScope } from '../mobilePanels';
import {
  filesGate, filesGateTarget, filesScopeKey, filesWriteRights,
  createFilesRace, createFilesFlow, createChangesFlow,
} from './files';
import type { FilesApiSurface, GitApiSurface, FilesViewerInfo } from './files';

// ── Фикстуры ──────────────────────────────────────────────────────────────────

const NOW = '2026-01-01T00:00:00Z';

// Серверный проект без capabilities — «сервер, всё доступно» (старый бэк,
// getProjectCapabilities:83-91): маршрут 'server', запись разрешена
const SERVER: Project = { id: 'p-srv', name: 'Серверный', rootPath: '/home/an/proj', createdAt: NOW, updatedAt: NOW };
const READER: Project = { ...SERVER, id: 'p-reader', myRole: 'reader' };
const EDITOR: Project = { ...SERVER, id: 'p-editor', myRole: 'editor' };

// Локальный проект: маршрут 'agent'/'relay' выбирается только по матрице
// (host:'device' — projectCapabilities.ts:157-163), без неё проект вырождается
// в серверный даже с deviceId
const DEVICE_CAPS = {
  host: 'device' as const, deviceId: 'dev-1',
  files: { host: 'device' as const, available: true, reason: null, features: ['files', 'git', 'diff'] },
  platform: { host: 'server' as const, available: true, reason: null, features: ['chat'] },
  serverContent: { host: 'server' as const, available: false, reason: 'Серверный контент не доступен', features: [] },
  exec: { available: true, reason: null },
};
const DEVICE_ON: Project = {
  id: 'p-dev', name: 'Локальный', rootPath: '/home/an/proj-dev', createdAt: NOW, updatedAt: NOW,
  deviceId: 'dev-1', capabilities: DEVICE_CAPS,
  device: { id: 'dev-1', name: 'Машина', online: true, platform: 'win32', agentVersion: '1.0.0', harnessReady: true, harnessProblem: null },
};
const DEVICE_OFF: Project = {
  ...DEVICE_ON, id: 'p-dev-off',
  device: { ...DEVICE_ON.device!, id: 'dev-2', online: false },
};
const PERSONAL: Project = { id: personalFilesId('chat-1'), name: 'Мои файлы', rootPath: '/home/an/личное', createdAt: NOW, updatedAt: NOW };

// Матрица с выключенной группой files (локальный проект, возможность выключена)
const MATRIX_OFF: Project = {
  ...SERVER, id: 'p-matrix',
  capabilities: {
    host: 'server', deviceId: null,
    files: { host: 'server', available: false, reason: 'Файлы выключены', features: [] },
    platform: { host: 'server', available: true, reason: null, features: ['chat'] },
    serverContent: { host: 'server', available: true, reason: null, features: [] },
    exec: { available: true, reason: null },
  },
};

// Статус с ДВУМЯ изменёнными файлами: a.md — unstaged (M), b.md — staged (A)
const STATUS2: GitStatus = {
  isRepo: true, branch: 'main', upstream: null, ahead: 0, behind: 0, detached: false,
  staged: [{ path: 'b.md', status: 'A', added: 2, deleted: 0 }],
  unstaged: [{ path: 'a.md', status: 'M', added: 3, deleted: 1 }],
  untracked: [], isWorktree: false,
};

// «Только этот чат»: a.md менял активный чат, b.md — чужой
const CHAT_SESSION: ChangedBySession = { sessionId: 'chat-1', name: 'Активный чат', external: false };
const CHAT_OTHER: ChangedBySession = { sessionId: 'chat-2', name: 'Другой чат', external: false };
const CHAT_DATA = {
  changedBy: new Map<string, ChangedBySession[]>([
    ['a.md', [CHAT_SESSION]],
    ['b.md', [CHAT_OTHER]],
  ]),
  sessionFiles: new Set<string>(['a.md']),
};

const VIEWER: FilesViewerInfo = { isChild: false, sessionId: 'chat-1' };
const VIEWER_NO_CHAT: FilesViewerInfo = { isChild: false, sessionId: null };

// ── Моки поверхностей (инъекция в потоки; реальные модули не зовутся) ────────

function filesMock(): FilesApiSurface {
  const entry = (path: string): FileEntry => ({
    name: path.split('/').pop() ?? path, path, isDirectory: false,
    modified: NOW, isModified: false,
  });
  return {
    search: vi.fn(async () => [entry('docs/a.md')]),
    getContent: vi.fn(async () => ({ content: 'тело' })),
    downloadUrl: vi.fn((_p: string, path: string) => `/api/projects/p/files/download?path=${path}`),
    createFile: vi.fn(async () => undefined),
    mkdir: vi.fn(async () => undefined),
    upload: vi.fn(async () => undefined),
    rename: vi.fn(async () => undefined),
    delete: vi.fn(async () => undefined),
  };
}

function gitMock(): GitApiSurface {
  const branch = (name: string, current = false): GitBranchInfo => ({ name, current, upstream: null });
  const logEntry = (sha: string): GitLogEntry => ({
    sha, shortSha: sha.slice(0, 7), author: 'А', email: 'a@b.c', date: NOW, subject: 'коммит',
  });
  const detail = (sha: string): GitCommitDetail => ({
    sha, shortSha: sha.slice(0, 7), author: 'А', email: 'a@b.c', date: NOW,
    subject: 'коммит', body: '', files: [{ path: 'c.md', status: 'M' }],
  });
  return {
    status: vi.fn(async () => STATUS2),
    diff: vi.fn(async () => ({ diff: 'diff a.md' })),
    commitFileDiff: vi.fn(async () => ({ diff: 'diff commit' })),
    fileLog: vi.fn(async () => [logEntry('sha-file')]),
    log: vi.fn(async () => [logEntry('sha-log')]),
    branches: vi.fn(async () => [branch('main', true), branch('feature/x')]),
    commitDetail: vi.fn(async (sha: string) => detail(sha)),
    checkout: vi.fn(async () => undefined),
    stage: vi.fn(async () => undefined),
    unstage: vi.fn(async () => undefined),
    commit: vi.fn(async () => ({ sha: 'sha-commit' })),
    push: vi.fn(async () => undefined),
    discard: vi.fn(async () => undefined),
    revertCommit: vi.fn(async () => 'sha-revert'),
  };
}

type CtxState = { primary: null; refs: { kind: string; ref: Record<string, unknown>; role: string | null }[] };

function contextMock() {
  return {
    getState: vi.fn((): CtxState => ({ primary: null, refs: [] })),
    attachRef: vi.fn(async (): Promise<unknown> => 'ok'),
    setPrimary: vi.fn(async (): Promise<unknown> => 'ok'),
  };
}

const AS_FILE = { name: 'photo.png' } as unknown as File;

function projectScope(project: Project): MobilePanelScope {
  return { kind: 'project', project, session: null, fromChat: false, childSurface: null };
}

// ── Адаптер допуска (filesGate) ───────────────────────────────────────────────

describe('filesGate', () => {
  it('личная область — 0 целей (проектных ключей у Л нет, файлы Л — M2-W1L)', () => {
    const scope: MobilePanelScope = { kind: 'personal', session: null, isAdmin: false };
    expect(filesGate([{ key: 'files' }, { key: 'changes' }], scope)).toEqual([]);
  });

  it('проектная область: порядок строк, дубли схлопываются, чужие ключи игнорируются', () => {
    const targets = filesGate(
      [{ key: 'changes' }, { key: 'files' }, { key: 'files' }, { key: 'team' }, { key: 'files' }],
      projectScope(SERVER),
    );
    expect(targets.map(t => t.key)).toEqual(['changes', 'files']);
    expect(targets[0]).toMatchObject({ projectId: 'p-srv', title: 'Изменения' });
    expect(targets[1].title).toBe('Файлы');
  });

  it('матрица: выключенная группа files — нет ни «Файлов», ни «Изменений» (git в той же группе)', () => {
    const targets = filesGate([{ key: 'files' }, { key: 'changes' }], projectScope(MATRIX_OFF));
    // files и git — одна группа FILE_FEATURES (projectCapabilities.ts:28-37):
    // выключена группа — пропадают оба ключа
    expect(targets).toEqual([]);
  });

  it('офлайн у разрешённого входа видна причина (unavailableReason сквозной)', () => {
    const rows = [{ key: 'files', unavailableReason: 'Устройство проекта не в сети' }];
    const targets = filesGate(rows, projectScope(DEVICE_OFF));
    expect(targets).toHaveLength(1);
    expect(targets[0].unavailableReason).toBe('Устройство проекта не в сети');
  });

  it('filesGateTarget — точное совпадение, чужой ключ — null (отката нет)', () => {
    const targets = filesGate([{ key: 'files' }, { key: 'changes' }], projectScope(SERVER));
    expect(filesGateTarget(targets, 'changes')?.key).toBe('changes');
    expect(filesGateTarget(targets, 'team')).toBeNull();
    expect(filesGateTarget(targets, null)).toBeNull();
  });

  it('filesScopeKey — проект+чат: в другом чате состояние не восстанавливается', () => {
    expect(filesScopeKey('p-1', null)).toBe('project:p-1');
    expect(filesScopeKey('p-1', 'chat-9')).toBe('project:p-1@chat:chat-9');
  });
});

// ── Права записи (якоря fileWrite/restore/pick/gitWrite) ─────────────────────

describe('filesWriteRights', () => {
  it('серверный проект, владелец: запись открыта, причина не нужна', () => {
    const r = filesWriteRights(SERVER, VIEWER_NO_CHAT);
    expect(r.canRead && r.canSearch && r.canOpen && r.canDownload).toBe(true);
    expect(r.canCreate && r.canMkdir && r.canUpload && r.canRename && r.canDelete && r.canSave).toBe(true);
    expect(r.canRestore).toBe(true);
    expect(r.canGitWrite && r.canPublish && r.canRevert && r.canBranchMenu).toBe(true);
    expect(r.refusal).toBeNull();
  });

  it('читатель: 0 дверей записи (fileWrite/restore/gitWrite закрыты), чтение есть', () => {
    const r = filesWriteRights(READER, VIEWER_NO_CHAT);
    expect(r.canRead && r.canOpen && r.canSearch && r.canDownload).toBe(true);
    expect(r.canGitRead).toBe(true);
    expect(r.canCreate || r.canMkdir || r.canUpload || r.canRename || r.canDelete || r.canSave).toBe(false);
    expect(r.canRestore).toBe(false);
    expect(r.canGitWrite || r.canPublish || r.canRevert || r.canBranchMenu).toBe(false);
    expect(r.refusal).toContain('Чтение');
  });

  it('редактор: двери записи контента открыты, restore-дверь закрыта (contentRights.ts:26)', () => {
    const r = filesWriteRights(EDITOR, VIEWER_NO_CHAT);
    expect(r.canCreate && r.canRename && r.canDelete).toBe(true);
    // 'git.restoreVersion' в EDITOR_DOORS нет — редактору restore закрыт и здесь
    expect(r.canRestore).toBe(false);
    // git-запись (ProjectRight.Write) редактору открыта
    expect(r.canGitWrite && r.canPublish).toBe(true);
  });

  it('ретранслятор: чтение есть, записей нет вовсе (RELAY_ROUTES), причина — ретранслятор', () => {
    const r = filesWriteRights(DEVICE_ON, VIEWER_NO_CHAT, 'elsewhere');
    expect(r.canRead && r.canSearch && r.canOpen && r.canDownload).toBe(true);
    expect(r.canCreate || r.canUpload || r.canRename || r.canDelete).toBe(false);
    expect(r.canRestore || r.canGitWrite || r.canPublish || r.canRevert || r.canBranchMenu).toBe(false);
    expect(r.refusal).toBe(RELAY_ROUTE_REASON);
  });

  it('агент устройства: upload/push/checkout/branches у агента нет (DEVICE_AGENT_UNSUPPORTED)', () => {
    const r = filesWriteRights(DEVICE_ON, VIEWER_NO_CHAT, 'here');
    expect(r.canCreate && r.canMkdir && r.canRename && r.canDelete).toBe(true);
    expect(r.canUpload).toBe(false);       // 'POST files/upload' — unsupported
    expect(r.canGitWrite).toBe(true);      // 'POST git/commit' — shared
    expect(r.canPublish).toBe(false);      // 'POST git/push' — unsupported
    expect(r.canBranchMenu).toBe(false);   // 'POST git/checkout' — unsupported
    expect(r.canRestore).toBe(false);      // 'POST git/commits/{sha}/restore-file' — unsupported
  });

  it('ребёнок: 0 git-запросов (canGitRead/canGitWrite/canRestore/canPublish/canRevert/canBranchMenu — false)', () => {
    const r = filesWriteRights(SERVER, { isChild: true, sessionId: null });
    expect(r.canGitRead).toBe(false);
    expect(r.canGitWrite || r.canPublish || r.canRevert || r.canBranchMenu || r.canRestore).toBe(false);
    // файловые двери ребёнку не запрещаны адаптером — их сужает детский снимок K1
    expect(r.canCreate).toBe(true);
  });

  it('pick/attach: без чата и офлайн-контекст закрыты, с чатом и связью — открыты', () => {
    expect(filesWriteRights(SERVER, { isChild: false, sessionId: null }).canPick).toBe(false);
    expect(filesWriteRights(SERVER, { isChild: false, sessionId: null, online: false }).canAttach).toBe(false);
    expect(filesWriteRights(SERVER, VIEWER).canPick).toBe(true);
  });

  it('личная псевдо-область: все двери закрыты, причина — личный адаптер', () => {
    const r = filesWriteRights(PERSONAL, VIEWER);
    expect(r.canRead || r.canCreate || r.canGitWrite).toBe(false);
    expect(r.refusal).toContain('M2-W1L');
  });
});

// ── Гонка (filesRace) ─────────────────────────────────────────────────────────

describe('createFilesRace', () => {
  it('двойной тап по (ключ, действие) — вторая цель не получает', () => {
    const race = createFilesRace();
    race.enter('project:p');
    expect(race.begin('project:p', 'docs', 'a.md', 'open')).toBe(1);
    expect(race.begin('project:p', 'docs', 'a.md', 'open')).toBeNull();
    // другое действие над тем же файлом — не блокируется (ключ+действие)
    expect(race.begin('project:p', 'docs', 'a.md', 'download')).not.toBeNull();
  });

  it('чужая область — цели нет', () => {
    const race = createFilesRace();
    race.enter('project:p');
    expect(race.begin('project:other', 'docs', 'a.md', 'open')).toBeNull();
  });

  it('A→B: поздний apply A отбрасывается, finish прежнего поколения не освобождает запись B', () => {
    const race = createFilesRace();
    race.enter('A');
    const genA = race.begin('A', 'docs', 'a.md', 'open');
    race.enter('B');
    const genB = race.begin('B', 'docs', 'b.md', 'open');
    // поздний apply A — не проходит ни по поколению, ни по области
    expect(race.apply(genA!, 'A', 'docs', 'a.md', 'open', true)).toBe(false);
    // finish прежнего поколения НЕ трогает запись свежего поколения
    race.finish('B', 'docs', 'b.md', 'open', genA!);
    expect(race.begin('B', 'docs', 'b.md', 'open')).toBeNull(); // genB всё ещё в полёте
    // apply B проходит
    expect(race.apply(genB!, 'B', 'docs', 'b.md', 'open', true)).toBe(true);
    expect(race.begin('B', 'docs', 'b.md', 'open')).not.toBeNull(); // слот свободен для повтора
  });

  it('возврат A→B→A: старое поколение A не оживает', () => {
    const race = createFilesRace();
    race.enter('A');
    const genA = race.begin('A', 'docs', 'a.md', 'open');
    race.enter('B');
    race.enter('A');
    // чат/область совпали, но поколение прежнее — ответ A не применяется
    expect(race.apply(genA!, 'A', 'docs', 'a.md', 'open', true)).toBe(false);
  });

  it('отказ (ok=false) освобождает операцию: повтор возможен', () => {
    const race = createFilesRace();
    race.enter('A');
    const gen = race.begin('A', 'docs', 'a.md', 'open');
    expect(race.apply(gen!, 'A', 'docs', 'a.md', 'open', false)).toBe(false);
    expect(race.begin('A', 'docs', 'a.md', 'open')).not.toBeNull();
  });
});

// ── c1: файловый поток серверного проекта ─────────────────────────────────────

describe('createFilesFlow — от файла до образца и явного выбора', () => {
  it('поиск → открыть → скачать → создать → загрузить → перенести → удалить: по 1 вызову', async () => {
    const fm = filesMock();
    const flow = createFilesFlow({ project: SERVER, viewer: VIEWER_NO_CHAT, files: fm });
    flow.goto('docs');

    const s = await flow.search('a.md');
    expect(s.ok).toBe(true);
    expect(fm.search).toHaveBeenCalledTimes(1);
    expect(fm.search).toHaveBeenCalledWith('p-srv', 'a.md');
    expect(flow.state().searchResults).toHaveLength(1);

    const o = await flow.open('docs/a.md');
    expect(o.ok).toBe(true);
    expect(fm.getContent).toHaveBeenCalledTimes(1);
    expect(flow.state().openedPath).toBe('docs/a.md');

    const d = await flow.download('docs/a.md');
    expect(d.ok).toBe(true);
    expect(fm.downloadUrl).toHaveBeenCalledTimes(1);
    expect(d.value).toContain('docs/a.md');

    const c = await flow.create('docs/new.md', 'тело');
    expect(c.ok).toBe(true);
    expect(fm.createFile).toHaveBeenCalledTimes(1);
    expect(fm.createFile).toHaveBeenCalledWith('p-srv', 'docs/new.md', 'тело');

    const u = await flow.upload(AS_FILE, 'docs');
    expect(u.ok).toBe(true);
    expect(fm.upload).toHaveBeenCalledTimes(1);
    expect(fm.upload).toHaveBeenCalledWith('p-srv', AS_FILE, 'docs');

    const m = await flow.move('docs/a.md', 'docs/moved.md');
    expect(m.ok).toBe(true);
    expect(fm.rename).toHaveBeenCalledTimes(1);
    expect(fm.rename).toHaveBeenCalledWith('p-srv', 'docs/a.md', 'docs/moved.md');

    const del = await flow.remove('docs/a.md');
    expect(del.ok).toBe(true);
    expect(fm.delete).toHaveBeenCalledTimes(1);
    expect(fm.delete).toHaveBeenCalledWith('p-srv', 'docs/a.md');
  });

  it('образец добавляется без смены объекта: attachRef ролью «образец», setPrimary 0', async () => {
    const cm = contextMock();
    const flow = createFilesFlow({ project: SERVER, viewer: VIEWER, files: filesMock(), context: cm });
    const r = await flow.addSample('docs/a.md');
    expect(r.ok).toBe(true);
    expect(cm.attachRef).toHaveBeenCalledTimes(1);
    expect(cm.attachRef).toHaveBeenCalledWith('chat-1', {
      kind: 'project-file', ref: { path: 'docs/a.md' }, role: 'reference',
    });
    // основной объект не тронут
    expect(cm.setPrimary).not.toHaveBeenCalled();
  });

  it('образец, уже подключённый, — идемпотентно без второго вызова', async () => {
    const cm = contextMock();
    cm.getState.mockReturnValue({
      primary: null,
      refs: [{ kind: 'project-file', ref: { path: 'docs/a.md' }, role: 'reference' }],
    });
    const flow = createFilesFlow({ project: SERVER, viewer: VIEWER, files: filesMock(), context: cm });
    const r = await flow.addSample('docs/a.md');
    expect(r.ok).toBe(true);
    expect(cm.attachRef).not.toHaveBeenCalled();
  });

  it('явный выбор меняет объект один раз: setPrimary 1 вызов, attachRef 0', async () => {
    const cm = contextMock();
    const flow = createFilesFlow({ project: SERVER, viewer: VIEWER, files: filesMock(), context: cm });
    const r = await flow.pick('docs/a.md');
    expect(r.ok).toBe(true);
    expect(cm.setPrimary).toHaveBeenCalledTimes(1);
    expect(cm.setPrimary).toHaveBeenCalledWith('chat-1', { kind: 'project-file', ref: { path: 'docs/a.md' } });
    expect(cm.attachRef).not.toHaveBeenCalled();
  });

  it('без чата ни образец, ни выбор не делаются (0 вызовов стора)', async () => {
    const cm = contextMock();
    const flow = createFilesFlow({ project: SERVER, viewer: VIEWER_NO_CHAT, files: filesMock(), context: cm });
    expect((await flow.addSample('docs/a.md')).ok).toBe(false);
    expect((await flow.pick('docs/a.md')).ok).toBe(false);
    expect(cm.attachRef).not.toHaveBeenCalled();
    expect(cm.setPrimary).not.toHaveBeenCalled();
  });

  it('назад возвращает ту же папку и позицию', async () => {
    const flow = createFilesFlow({ project: SERVER, viewer: VIEWER_NO_CHAT, files: filesMock() });
    flow.goto('docs/sub');
    flow.setPosition(3);
    expect(flow.state().nav).toEqual({ dir: 'docs/sub', position: 3 });
    const r = await flow.open('docs/sub/a.md');
    expect(r.ok).toBe(true);
    // файл открыт — возврат возвращает папку И позицию прежними
    const back = flow.back();
    expect(back).toEqual({ dir: 'docs/sub', position: 3 });
    expect(flow.state().nav).toEqual({ dir: 'docs/sub', position: 3 });
    // второго возврата нет — снимок один
    expect(flow.back()).toBeNull();
  });
});

// ── c2: поток изменений — от изменений до отдельной публикации ───────────────

describe('createChangesFlow — выбор, область, откат, публикация', () => {
  it('на двух изменённых файлах: «этот чат» отдельно от дерева, выбор — один файл', async () => {
    const gm = gitMock();
    const flow = createChangesFlow({ project: SERVER, viewer: VIEWER, git: gm, chatData: CHAT_DATA });
    const r = await flow.load();
    expect(r.ok).toBe(true);
    expect(gm.status).toHaveBeenCalledTimes(1);
    // всё дерево — 2 файла
    expect(flow.rows().map(f => f.path)).toEqual(['a.md', 'b.md']);
    // «только этот чат» — ОТДЕЛЬНЫЙ скоуп: 1 файл (a.md менял активный чат)
    flow.setScope({ kind: 'chat' });
    expect(flow.rows().map(f => f.path)).toEqual(['a.md']);
    // выбор одного файла — compare/history бьют точно по нему
    flow.select('a.md');
    expect(flow.state().selected).toBe('a.md');
    const cmp = await flow.compare();
    expect(cmp.ok).toBe(true);
    expect(gm.diff).toHaveBeenCalledTimes(1);
    expect(gm.diff).toHaveBeenCalledWith('p-srv', 'a.md');
    expect(cmp.value).toBe('diff a.md');
  });

  it('сравнение и история скоуп-коммита и ветки показывают заданную область', async () => {
    const gm = gitMock();
    const flow = createChangesFlow({ project: SERVER, viewer: VIEWER, git: gm });
    await flow.load();
    // ветка: история — лог ветки (log с branch), не fileLog
    flow.setScope({ kind: 'branch', branch: 'feature/x' });
    const h = await flow.history();
    expect(h.ok).toBe(true);
    expect(gm.log).toHaveBeenCalledWith('p-srv', 100, 'feature/x');
    expect(gm.fileLog).not.toHaveBeenCalled();
    // история файла в дереве — fileLog выбранного
    flow.setScope({ kind: 'working' });
    flow.select('a.md');
    const hf = await flow.history();
    expect(hf.ok).toBe(true);
    expect(gm.fileLog).toHaveBeenCalledWith('p-srv', 'a.md');
    // скоуп-коммита: файлы из commitDetail, сравнение — commitFileDiff(sha, path)
    flow.setScope({ kind: 'commit', sha: 'sha1' });
    const oc = await flow.openCommitScope('sha1');
    expect(oc.ok).toBe(true);
    expect(gm.commitDetail).toHaveBeenCalledWith('p-srv', 'sha1');
    expect(flow.rows().map(f => f.path)).toEqual(['c.md']);
    flow.select('c.md');
    const cmp = await flow.compare();
    expect(cmp.ok).toBe(true);
    expect(gm.commitFileDiff).toHaveBeenCalledWith('p-srv', 'sha1', 'c.md');
    expect(gm.diff).not.toHaveBeenCalled();
  });

  it('меню веток (образец GitChangesRail:467): ленивая загрузка, список в состоянии', async () => {
    const gm = gitMock();
    const flow = createChangesFlow({ project: SERVER, viewer: VIEWER, git: gm });
    expect(flow.branchesList()).toBeNull();
    const r = await flow.openBranches();
    expect(r.ok).toBe(true);
    expect(gm.branches).toHaveBeenCalledTimes(1);
    expect(flow.branchesList()?.map(b => b.name)).toEqual(['main', 'feature/x']);
    // checkout — отдельное действие с тем же гейтом
    const co = await flow.checkout('feature/x');
    expect(co.ok).toBe(true);
    expect(gm.checkout).toHaveBeenCalledWith('p-srv', 'feature/x');
  });

  it('откат: до подтверждения 0 вызовов, после — 1 (файл), подтверждение снимает ожидание', async () => {
    const gm = gitMock();
    const flow = createChangesFlow({ project: SERVER, viewer: VIEWER, git: gm });
    await flow.load();
    flow.select('a.md');
    const req = await flow.requestRevert();
    expect(req.ok).toBe(true);
    expect(gm.discard).not.toHaveBeenCalled();
    expect(gm.revertCommit).not.toHaveBeenCalled();
    expect(flow.state().revertPending).toEqual({ kind: 'file', path: 'a.md' });
    const conf = await flow.confirmRevert();
    expect(conf.ok).toBe(true);
    expect(gm.discard).toHaveBeenCalledTimes(1);
    expect(gm.discard).toHaveBeenCalledWith('p-srv', 'a.md');
    expect(flow.state().revertPending).toBeNull();
    // без запроса подтверждение невозможно
    expect((await flow.confirmRevert()).ok).toBe(false);
  });

  it('отказ от отката и откат коммита-скоупа', async () => {
    const gm = gitMock();
    const flow = createChangesFlow({ project: SERVER, viewer: VIEWER, git: gm });
    await flow.load();
    flow.select('a.md');
    await flow.requestRevert();
    flow.cancelRevert();
    expect(flow.state().revertPending).toBeNull();
    expect((await flow.confirmRevert()).ok).toBe(false);
    expect(gm.discard).not.toHaveBeenCalled();
    // скоуп-коммита: откат — revertCommit(sha)
    flow.setScope({ kind: 'commit', sha: 'sha9' });
    await flow.requestRevert();
    expect(flow.state().revertPending).toEqual({ kind: 'commit', sha: 'sha9' });
    await flow.confirmRevert();
    expect(gm.revertCommit).toHaveBeenCalledWith('p-srv', 'sha9');
    expect(gm.discard).not.toHaveBeenCalled();
  });

  it('автопубликация выключена: коммит выбранного — 0 публикаций; отдельная кнопка — 1', async () => {
    const gm = gitMock();
    const flow = createChangesFlow({ project: SERVER, viewer: VIEWER, git: gm, autoPublish: false });
    await flow.load();
    flow.setMessage('Правки a.md');
    const c = await flow.commit();
    expect(c.ok).toBe(true);
    // индекс приведён к выбору: unstaged a.md застейджен, staged b.md не тронут
    expect(gm.stage).toHaveBeenCalledTimes(1);
    expect(gm.stage).toHaveBeenCalledWith('p-srv', 'a.md');
    expect(gm.unstage).not.toHaveBeenCalled();
    expect(gm.commit).toHaveBeenCalledTimes(1);
    expect(gm.commit).toHaveBeenCalledWith('p-srv', 'Правки a.md');
    // выключенная автопубликация — коммит НЕ публикует ничего
    expect(gm.push).not.toHaveBeenCalled();
    expect(flow.state().publishes).toBe(0);
    // отдельная кнопка публикации — ровно один push
    const p = await flow.publish();
    expect(p.ok).toBe(true);
    expect(gm.push).toHaveBeenCalledTimes(1);
    expect(flow.state().publishes).toBe(1);
  });

  it('автопубликация включена: коммит сразу публикует (1 push)', async () => {
    const gm = gitMock();
    const flow = createChangesFlow({ project: SERVER, viewer: VIEWER, git: gm, autoPublish: true });
    await flow.load();
    flow.setMessage('Авто');
    await flow.commit();
    expect(gm.push).toHaveBeenCalledTimes(1);
    expect(flow.state().publishes).toBe(1);
  });

  it('снятый флажок разстейдживается перед коммитом', async () => {
    const gm = gitMock();
    const flow = createChangesFlow({ project: SERVER, viewer: VIEWER, git: gm, autoPublish: false });
    await flow.load();
    flow.toggleCommitSelection('b.md');
    expect(flow.state().unchecked).toEqual(['b.md']);
    flow.setMessage('Без b.md');
    await flow.commit();
    expect(gm.unstage).toHaveBeenCalledTimes(1);
    expect(gm.unstage).toHaveBeenCalledWith('p-srv', 'b.md');
    expect(gm.stage).toHaveBeenCalledWith('p-srv', 'a.md');
  });
});

// ── c3: запрещённые записи по ролям и маршрутам ───────────────────────────────

describe('гейты записи в потоках', () => {
  it('читатель: 0 запрещённых записей (fileWrite/restore/gitWrite) — вызовов к API нет', async () => {
    const fm = filesMock();
    const gm = gitMock();
    const ff = createFilesFlow({ project: READER, viewer: VIEWER_NO_CHAT, files: fm });
    expect((await ff.create('x.md')).ok).toBe(false);
    expect((await ff.upload(AS_FILE)).ok).toBe(false);
    expect((await ff.move('a', 'b')).ok).toBe(false);
    expect((await ff.remove('a')).ok).toBe(false);
    expect(fm.createFile).not.toHaveBeenCalled();
    expect(fm.upload).not.toHaveBeenCalled();
    expect(fm.rename).not.toHaveBeenCalled();
    expect(fm.delete).not.toHaveBeenCalled();
    // чтение читателю открыто — 1 вызов, не ноль
    expect((await ff.open('a.md')).ok).toBe(true);
    expect(fm.getContent).toHaveBeenCalledTimes(1);

    const cf = createChangesFlow({ project: READER, viewer: VIEWER_NO_CHAT, git: gm });
    expect((await cf.load()).ok).toBe(true); // git-чтение есть
    expect((await cf.commit()).ok).toBe(false); // без сообщения — отказ, но и без прав
    cf.setMessage('Коммит читателя');
    expect((await cf.commit()).ok).toBe(false);
    expect((await cf.publish()).ok).toBe(false);
    expect((await cf.openBranches()).ok).toBe(false);
    expect(gm.commit).not.toHaveBeenCalled();
    expect(gm.push).not.toHaveBeenCalled();
    expect(gm.branches).not.toHaveBeenCalled();
  });

  it('ретранслятор: 0 записей с обоих потоков, чтение через ретранслятор работает', async () => {
    const fm = filesMock();
    const gm = gitMock();
    const ff = createFilesFlow({ project: DEVICE_ON, viewer: VIEWER_NO_CHAT, presence: 'elsewhere', files: fm });
    const rights = ff.rights();
    expect(rights.refusal).toBe(RELAY_ROUTE_REASON);
    expect((await ff.create('x.md')).ok).toBe(false);
    expect((await ff.remove('a.md')).ok).toBe(false);
    expect(fm.createFile).not.toHaveBeenCalled();
    expect(fm.delete).not.toHaveBeenCalled();
    // чтение через ретранслятор — разрешено (GET files/content в RELAY_ROUTES)
    expect((await ff.open('a.md')).ok).toBe(true);
    expect(fm.getContent).toHaveBeenCalledTimes(1);

    const cf = createChangesFlow({ project: DEVICE_ON, viewer: VIEWER_NO_CHAT, presence: 'elsewhere', git: gm });
    expect((await cf.load()).ok).toBe(true);   // git status — чтение
    expect((await cf.publish()).ok).toBe(false);
    expect((await cf.checkout('feature/x')).ok).toBe(false);
    expect(gm.push).not.toHaveBeenCalled();
    expect(gm.checkout).not.toHaveBeenCalled();
  });

  it('личная область: 0 проектных запросов из этого адаптера', async () => {
    const fm = filesMock();
    const gm = gitMock();
    const ff = createFilesFlow({ project: PERSONAL, viewer: VIEWER, files: fm });
    expect((await ff.create('x.md')).ok).toBe(false);
    expect((await ff.open('a.md')).ok).toBe(false);
    expect((await ff.search('q')).ok).toBe(false);
    expect(fm.createFile).not.toHaveBeenCalled();
    expect(fm.getContent).not.toHaveBeenCalled();
    expect(fm.search).not.toHaveBeenCalled();
    const cf = createChangesFlow({ project: PERSONAL, viewer: VIEWER, git: gm });
    expect((await cf.load()).ok).toBe(false);
    expect((await cf.commit()).ok).toBe(false);
    expect((await cf.publish()).ok).toBe(false);
    expect(gm.status).not.toHaveBeenCalled();
    expect(gm.commit).not.toHaveBeenCalled();
    expect(gm.push).not.toHaveBeenCalled();
  });

  it('ребёнок: 0 запросов Git (ни чтение, ни запись)', async () => {
    const gm = gitMock();
    const cf = createChangesFlow({ project: SERVER, viewer: { isChild: true, sessionId: null }, git: gm });
    const child = cf.rights();
    expect(child.canGitRead).toBe(false);
    expect((await cf.load()).ok).toBe(false);
    expect((await cf.openBranches()).ok).toBe(false);
    expect((await cf.load()).ok).toBe(false);
    cf.setMessage('Коммит ребёнка');
    expect((await cf.commit()).ok).toBe(false);
    expect((await cf.publish()).ok).toBe(false);
    expect((await cf.compare()).ok).toBe(false);
    expect(gm.status).not.toHaveBeenCalled();
    expect(gm.branches).not.toHaveBeenCalled();
    expect(gm.commit).not.toHaveBeenCalled();
    expect(gm.push).not.toHaveBeenCalled();
    expect(gm.diff).not.toHaveBeenCalled();
    // причины видны: ребёнку git закрыт, не «нет связи»
    const r = await cf.load();
    expect(r.reason).toContain('Детский режим');
  });

  it('офлайн-устройство: причина видна у разрешённого входа (gate) и в отказе записи', () => {
    // K1 оставляет строку с причиной (deviceOfflineLabel) — адаптер её несёт дальше
    const rows = [{ key: 'files' as const, unavailableReason: 'Устройство проекта не в сети' }];
    const targets = filesGate(rows, projectScope(DEVICE_OFF));
    expect(targets[0].unavailableReason).toBe('Устройство проекта не в сети');
    // запись у офлайн-устройства закрыта с причиной
    const r = filesWriteRights(DEVICE_OFF, VIEWER_NO_CHAT, 'here');
    expect(r.refusal).toBe('Устройство проекта не в сети');
  });
});

// ── c4: filesRace в потоках — двойной тап, поздний A, отказ ───────────────────

describe('filesRace в потоках', () => {
  it('двойной тап по открытию — 1 запрос, второй получает отказ «уже выполняется»', async () => {
    const fm = filesMock();
    let release: ((v: { content: string }) => void) | null = null;
    fm.getContent = vi.fn(() => new Promise(res => { release = res; }));
    const flow = createFilesFlow({ project: SERVER, viewer: VIEWER_NO_CHAT, files: fm });
    const first = flow.open('a.md');
    const second = flow.open('a.md');
    expect(fm.getContent).toHaveBeenCalledTimes(1);
    const r2 = await second;
    expect(r2.ok).toBe(false);
    expect(r2.reason).toContain('уже выполняется');
    release!({ content: 'тело' });
    const r1 = await first;
    expect(r1.ok).toBe(true);
    expect(flow.state().openedPath).toBe('a.md');
  });

  it('A→B: поздний ответ A и его завершение не меняют B', async () => {
    const fm = filesMock();
    let releaseA: ((v: { content: string }) => void) | null = null;
    fm.getContent = vi.fn(() => new Promise(res => { releaseA = res; }));
    const flow = createFilesFlow({ project: SERVER, viewer: VIEWER_NO_CHAT, files: fm });
    const openA = flow.open('a.md');           // в полёте, область A
    flow.enter('project:p-srv');               // A→B (смена области/поколения)
    fm.getContent = vi.fn(async () => ({ content: 'тело B' }));
    const openB = await flow.open('b.md');     // B открывается заново
    expect(openB.ok).toBe(true);
    // запоздалый A приходит после B: состояние B не меняется
    releaseA!({ content: 'тело A' });
    const rA = await openA;
    expect(rA.ok).toBe(false);
    expect(rA.reason).toContain('отброшен');
    expect(flow.state().openedPath).toBe('b.md');
    expect(flow.state().nav.dir).toBe('');
  });

  it('отказ сохраняет ввод: черновик сообщения цел, исключение перехвачено', async () => {
    const gm = gitMock();
    const cf = createChangesFlow({ project: SERVER, viewer: VIEWER, git: gm, autoPublish: false });
    await cf.load();
    cf.setMessage('Черновик, который нельзя потерять');
    vi.mocked(gm.commit).mockRejectedValueOnce(new Error('конфликт индекса'));
    const r = await cf.commit();
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('конфликт индекса');
    // ввод (черновик) не потерян, повтор возможен
    expect(cf.state().message).toBe('Черновик, который нельзя потерять');
    expect(gm.push).not.toHaveBeenCalled();
    // исключение обработано: повторный коммит на живом мок-ответе проходит
    const ok = await cf.commit();
    expect(ok.ok).toBe(true);
  });

  it('отказ операции освобождает слот: повтор после ошибки проходит', async () => {
    const fm = filesMock();
    vi.mocked(fm.createFile).mockRejectedValueOnce(new Error('папка не найдена'));
    const flow = createFilesFlow({ project: SERVER, viewer: VIEWER_NO_CHAT, files: fm });
    const bad = await flow.create('docs/x.md');
    expect(bad.ok).toBe(false);
    expect(bad.reason).toContain('папка не найдена');
    const good = await flow.create('docs/x.md');
    expect(good.ok).toBe(true);
    expect(fm.createFile).toHaveBeenCalledTimes(2);
  });

  it('enter сбрасывает состояние области: выбор, откат и поиск прежней области не доезжают', async () => {
    const fm = filesMock();
    const flow = createFilesFlow({ project: SERVER, viewer: VIEWER_NO_CHAT, files: fm });
    await flow.search('q');
    expect(flow.state().searchResults).not.toBeNull();
    flow.goto('docs');
    flow.enter('project:other');
    expect(flow.state().searchResults).toBeNull();
    expect(flow.state().nav).toEqual({ dir: '', position: 0 });
    expect(flow.state().openedPath).toBeNull();
  });
});

// ── M2-W2Fд (доработка по ревью 400c74de): четыре блокера ────────────────────

describe('M2-W2Fд: гонка скоупа, коммит из истории, push, conflict', () => {
  // detail с РАЗНЫМИ файлами под разные sha: подмена commitFiles запоздалым
  // ответом иначе не видна
  const detailFor = (sha: string, paths: string[]): GitCommitDetail => ({
    sha, shortSha: sha.slice(0, 7), author: 'А', email: 'a@b.c', date: NOW,
    subject: 'коммит', body: '', files: paths.map(p => ({ path: p, status: 'M' as const })),
  });

  it('M2-W2F-1: запоздалый ответ sha1 после setScope(sha2) не меняет commitFiles и строки', async () => {
    const gm = gitMock();
    let release1: (() => void) | null = null;
    const gate1 = new Promise<void>(resolve => { release1 = () => resolve(); });
    // первая позиция — projectId, sha — ВТОРАЯ (мок gitMock-а повторяет порядок)
    gm.commitDetail = vi.fn(async (_projectId: string, sha: string) => {
      if (sha === 'sha-1') { await gate1; return detailFor('sha-1', ['old.md']); }
      return detailFor('sha-2', ['new.md']);
    });
    const flow = createChangesFlow({ project: SERVER, viewer: VIEWER_NO_CHAT, git: gm });
    const p1 = flow.openCommitScope('sha-1');         // медленный — в полёте
    flow.setScope({ kind: 'commit', sha: 'sha-2' });  // смена скоупа (поколение НЕ поднимается)
    const r2 = await flow.openCommitScope('sha-2');
    expect(r2.ok).toBe(true);
    expect(flow.state().commitFiles?.map(f => f.path)).toEqual(['new.md']);
    release1!();
    await p1;                                          // запоздалый ответ sha1
    // скоуп sha-2 не тронут: ни commitFiles, ни строки
    expect(flow.state().commitFiles?.map(f => f.path)).toEqual(['new.md']);
    expect(flow.rows().map(f => f.path)).toEqual(['new.md']);
  });

  it('M2-W2F-2: commit() в скоупе истории ничего не трогает: 0 stage/unstage/commit, ok:false', async () => {
    const gm = gitMock();
    const flow = createChangesFlow({ project: SERVER, viewer: VIEWER, git: gm });
    await flow.load();
    flow.setMessage('Коммит из истории');
    // скоуп-коммита: строки — файлы ИСТОРИИ (staged по mergeChanges)
    flow.setScope({ kind: 'commit', sha: 'sha1' });
    await flow.openCommitScope('sha1');
    expect(flow.rows().map(f => f.path)).toEqual(['c.md']);
    const r = await flow.commit();
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('истории');
    // индекс и коммит не тронуты вовсе
    expect(gm.stage).not.toHaveBeenCalled();
    expect(gm.unstage).not.toHaveBeenCalled();
    expect(gm.commit).not.toHaveBeenCalled();
    expect(gm.push).not.toHaveBeenCalled();
    // снятый флажок в commit-скоупе не разстейджит реальный индекс
    flow.toggleCommitSelection('c.md');
    expect((await flow.commit()).ok).toBe(false);
    expect(gm.unstage).not.toHaveBeenCalled();
    expect(gm.commit).not.toHaveBeenCalled();
    // ветка — тоже история
    flow.setScope({ kind: 'branch', branch: 'main' });
    expect((await flow.commit()).ok).toBe(false);
    expect(gm.commit).not.toHaveBeenCalled();
  });

  it('M2-W2F-3: ошибка push не делает успешный коммит ошибкой; повтор не коммитит дважды', async () => {
    const gm = gitMock();
    vi.mocked(gm.push).mockRejectedValueOnce(new Error('нет связи с origin'));
    const flow = createChangesFlow({ project: SERVER, viewer: VIEWER, git: gm, autoPublish: true });
    await flow.load();
    flow.setMessage('Коммит с падающим push');
    const c = await flow.commit();
    // коммит создан — успех не зависит от push (эталон GitCommitView.tsx:730-731)
    expect(c.ok).toBe(true);
    expect(gm.commit).toHaveBeenCalledTimes(1);
    expect(gm.push).toHaveBeenCalledTimes(1);
    // неуспешная публикация не считается
    expect(flow.state().publishes).toBe(0);
    // повтор: список после успешного коммита пуст — ни второго коммита, ни повторного стейджа
    const retry = await flow.commit();
    expect(retry.ok).toBe(false);
    expect(gm.commit).toHaveBeenCalledTimes(1);
    expect(gm.stage).toHaveBeenCalledTimes(1);
  });

  it('M2-W2F-4: «conflict» стора (409) — не успех: addSample/pick откатываются с причиной', async () => {
    const cm = contextMock();
    cm.attachRef.mockResolvedValueOnce('conflict');
    const flow = createFilesFlow({ project: SERVER, viewer: VIEWER, files: filesMock(), context: cm });
    const r = await flow.addSample('docs/a.md');
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('образец не добавлен');
    // отвергнутая мутация не посчитана применённой: повтор зовёт стор заново
    cm.attachRef.mockResolvedValueOnce('ok');
    const r2 = await flow.addSample('docs/a.md');
    expect(r2.ok).toBe(true);
    expect(cm.attachRef).toHaveBeenCalledTimes(2);
    // pick: 'conflict' — тоже не успех
    cm.setPrimary.mockResolvedValueOnce('conflict');
    const p = await flow.pick('docs/a.md');
    expect(p.ok).toBe(false);
    expect(p.reason).toContain('объект не выбран');
  });
});