// Хвосты R-П5д (ревю, minor-3/4/5): интеграция мобильной панели «Изменения» с НАСТОЯЩИМ
// lib/git. CommitMobile.test.tsx мокает lib/git целиком — связку «loadGitRemote пишет в
// общий стор → useGitState читает его на экране коммита» она не проверяла (закрыта только
// чтением кода). Здесь lib/git настоящий, моки — только lib/api и lib/signalr:
//   • маунт панели (взрослый) → loadGitRemote → remote в сторе → MobileCommitScreen видит
//     origin и рисует тумблер push (minor-5);
//   • ребёнок (Me.isChild) → ни /git/remote, ни /git/status не опрашиваются (minor-3,
//     GitController без [ChildAllowed], решение 77 — гейт как у GitChangesRail, X-W4-60);
//   • повторный маунт панели (шторку открыли дважды) → /git/remote не перезапрашивается
//     (minor-4, кэш-guard remoteLoaded в loadGitRemote).
//
// Мутации:
//   • снять `patch(projectId, { remote, remoteLoaded: true })` в loadGitRemote (lib/git.ts)
//     → remote не доезжает до стора → тумблер не появляется → первый кейс краснеет;
//   • убрать `if (!force && get(projectId).remoteLoaded) return;` в loadGitRemote →
//     второй маунт перезапрашивает → третий кейс краснеет;
//   • убрать гейт `if (me.isChild) return;` в mount-эффектах ChangesPanelMobile
//     (GitCommitView.tsx) → ребёнок опрашивает git → второй кейс краснеет.
//
// Окружение — linkedom (приём CommitMobile.test.tsx): matchMedia включает мобильную ветку,
// localStorage — общий Map. Стор git — модульный без сброса: каждый кейс берёт свой projectId.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { parseHTML } from 'linkedom';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body></body></html>');
Object.assign(win, {
  matchMedia: (query: string) => {
    const m = /max-width:\s*(\d+)px/.exec(query);
    return {
      matches: m ? true : true,
      addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {},
    };
  },
  location: { origin: 'http://localhost:5000', href: 'http://localhost:5000/', hash: '' },
  history: { back: () => {} },
});
(doc as unknown as { oninput?: unknown }).oninput = null;
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('CustomEvent', win.CustomEvent);
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const lsStore = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => lsStore.get(k) ?? null,
  setItem: (k: string, v: string) => { lsStore.set(k, String(v)); },
  removeItem: (k: string) => { lsStore.delete(k); },
});
vi.stubGlobal('sessionStorage', {
  getItem: () => null, setItem: () => {}, removeItem: () => {},
});

// Вызовы api.git.* на маунте панели — и есть проверяемое: считаем их и отдаем заготовки
const h = vi.hoisted(() => ({
  remoteCalls: [] as string[],
  statusCalls: [] as string[],
}));

vi.mock('../../lib/api', () => ({
  getGitSessionContext: () => null,
  api: {
    git: {
      remote: (id: string) => {
        h.remoteCalls.push(id);
        return Promise.resolve({
          serverEnabled: true, remoteUrl: 'git@host:p1.git', originUrl: 'git@host:p1.git',
          htmlUrl: null, autoCommit: false, autoPush: false,
        });
      },
      status: (id: string) => {
        h.statusCalls.push(id);
        return Promise.resolve({
          isRepo: true, branch: 'main', upstream: null, ahead: 0, behind: 0, detached: false,
          staged: [],
          unstaged: [{ path: 'src/a.ts', status: 'M', added: 5, deleted: 2 }],
          untracked: [], isWorktree: false,
        });
      },
      branches: () => Promise.resolve([]),
      stashList: () => Promise.resolve([]),
      unpushed: () => Promise.resolve([]),
      log: () => Promise.resolve([]),
      commit: vi.fn(() => Promise.resolve({})),
      aiCommitMessage: vi.fn(() => Promise.resolve({ summary: '', description: '' })),
    },
    files: {
      changedBy: () => Promise.resolve({ files: {} }),
    },
  },
}));

// signalr: ensureGit (wireRealtime, joinUserGroup) строит через него соединения — в node
// без сервера это падает. Все подписки — no-op (тот же приём, что в GitChangesRailChildGit).
vi.mock('../../lib/signalr', () => {
  const sub = () => () => {};
  return {
    getConnection: () => ({ start: async () => {}, on: () => {}, stop: async () => {} }),
    onMessage: sub, onPreviewMessage: sub, onFilesChanged: sub,
    onGitStatusChanged: sub, onLocalModelMessage: sub, onReconnected: sub,
    joinUser: async () => {},
  };
});

// react/react-dom импортируются ПОСЛЕ стабов
const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { ChangesPanelMobile, MobileCommitScreen } = await import('../GitCommitView');
// Настоящие стор и стор Me — проверяемая связка
const git = await import('../../lib/git');
const { setMeFromServer, clearMe } = await import('../../lib/defaultPersona');
import type { Project, Me } from '../../types';

const project = (id: string): Project =>
  ({ id, name: 'Тест', rootPath: `/tmp/${id}`, createdAt: '', updatedAt: '' } as Project);

let root: ReturnType<typeof createRoot> | null = null;

async function renderPanel(p: Project) {
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  root = createRoot(host as unknown as HTMLElement);
  await act(async () => {
    root!.render(createElement(ChangesPanelMobile, { project: p, onOpenDiff: () => {}, onOpenCommit: () => {} }));
    for (let i = 0; i < 30; i++) await Promise.resolve();
  });
}

async function renderCommitScreen() {
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  const r = createRoot(host as unknown as HTMLElement);
  await act(async () => {
    r.render(createElement(MobileCommitScreen, { project: project('p1'), onClose: () => {}, onCommitted: undefined }));
    for (let i = 0; i < 30; i++) await Promise.resolve();
  });
  return r;
}

beforeEach(() => {
  h.remoteCalls = [];
  h.statusCalls = [];
  lsStore.clear();
  (win.location as { hash: string }).hash = '';
});

afterEach(() => {
  act(() => { root?.unmount(); });
  root = null;
  doc.body.innerHTML = '';
  clearMe();
});

describe('ChangesPanelMobile × настоящий lib/git (интеграция R-П5д)', () => {
  it('взрослый: панель загрузила remote → экран коммита увидел origin (тумблер push)', async () => {
    clearMe(); // взрослый по умолчанию
    await renderPanel(project('p1'));
    // Стор: loadGitRemote доехал до общего стора
    expect(git.getGitState('p1').remote?.originUrl, 'remote в сторе после маунта панели').toBe('git@host:p1.git');
    expect(git.getGitState('p1').remoteLoaded, 'remoteLoaded поднят').toBe(true);
    // Экран коммита читает тот же стор: origin есть → тумблер push на месте
    const screenRoot = await renderCommitScreen();
    expect(doc.body.textContent, 'тумблер push виден — связка «панель загрузила → экран увидел»').toContain('Сразу отправить (push)');
    act(() => { screenRoot.unmount(); });
  });

  it('ребёнок: ни /git/remote, ни /git/status не опрашиваются', async () => {
    setMeFromServer({ userId: 'u1', username: 'kid', role: 'user', isChild: true } as Me);
    await renderPanel(project('p2'));
    expect(h.remoteCalls, 'ребёнок не зовёт /git/remote').not.toContain('p2');
    expect(h.statusCalls, 'ребёнок не зовёт /git/status').not.toContain('p2');
  });

  it('шторку открыли дважды: /git/remote не перезапрашивается (кэш-guard)', async () => {
    clearMe();
    await renderPanel(project('p3'));
    expect(h.remoteCalls.filter(id => id === 'p3'), 'первый маунт запросил remote').toHaveLength(1);
    // Закрытие и повторное открытие — панель перемонтируется, кэш-guard держит запрос
    act(() => { root?.unmount(); });
    root = null;
    await renderPanel(project('p3'));
    expect(h.remoteCalls.filter(id => id === 'p3'), 'второй маунт — без повторного запроса').toHaveLength(1);
  });
});