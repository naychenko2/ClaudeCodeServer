// П5 (фича b1bbcf43, screens-project.md `commit`): мобильный экран коммита.
//   • двойной тап «Закоммитить» — один коммит (single-flight по submittingRef);
//   • «Закоммитить» неактивна без сообщения и без файлов;
//   • ответ «Сгенерировать» не затирает текст, введённый после запроса;
//   • черновик сообщения по projectId переживает закрытие («назад» без коммита);
//   • после коммита — тост с хешем.
// Окружение — node + linkedom (приём AddProjectMobile.test.tsx): matchMedia включает
// мобильную ветку (360 ≤ 600), api.git и lib/git — моки.
//
// Мутация к «двойной тап — один коммит»: снять в commit строку
// `if (submittingRef.current) return;` → тест краснеет (два вызова API).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { parseHTML } from 'linkedom';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body></body></html>');
let viewportWidth = 360;
Object.assign(win, {
  matchMedia: (query: string) => {
    const m = /max-width:\s*(\d+)px/.exec(query);
    return {
      matches: m ? viewportWidth <= Number(m[1]) : true,
      addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {},
    };
  },
  // У linkedom нет location/history: экран пишет hash #/commit (маршрут в HIDE_TABBAR,
  // см. lib/tabStack.ts) и зовёт history.back() при закрытии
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
// toast-модуль шлёт тосты через new CustomEvent(...) из глодла; без стаба это Node-событие,
// которое linkedom-dispatch не разберёт — слушатель не позовётся
vi.stubGlobal('CustomEvent', win.CustomEvent);
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// localStorage — общий Map на тест (черновик сообщения по projectId персистится в него)
const lsStore = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => lsStore.get(k) ?? null,
  setItem: (k: string, v: string) => { lsStore.set(k, String(v)); },
  removeItem: (k: string) => { lsStore.delete(k); },
});
const ssStore = new Map<string, string>();
vi.stubGlobal('sessionStorage', {
  getItem: (k: string) => ssStore.get(k) ?? null,
  setItem: (k: string, v: string) => { ssStore.set(k, String(v)); },
  removeItem: (k: string) => { ssStore.delete(k); },
});

// Мок-состояние git-стора и отложенные ответы API. commit/aiCommitMessage держат
// промис in-flight до явного resolve теста; stage/unstage/loadGitStatus — зелёные заглушки.
const h = vi.hoisted(() => ({
  commitCalls: [] as unknown[][],
  pendingCommit: new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>(),
  genCalls: 0,
  pendingGen: new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>(),
  gitState: null as unknown,
  toasts: [] as { title: string; body: string; kind: string }[],
}));

vi.mock('../../lib/api', () => ({
  api: {
    git: {
      commit: (...args: unknown[]) => {
        h.commitCalls.push(args);
        const i = h.commitCalls.length - 1;
        return new Promise((res, rej) => { h.pendingCommit.set(i, { resolve: res, reject: rej }); });
      },
      aiCommitMessage: (...args: unknown[]) => {
        h.genCalls++;
        const i = h.genCalls;
        return new Promise((res, rej) => { h.pendingGen.set(i, { resolve: res, reject: rej }); });
      },
      push: vi.fn(() => Promise.resolve({})),
      discard: vi.fn(() => Promise.resolve({})),
      diff: vi.fn(() => Promise.resolve({ diff: null })),
      status: vi.fn(() => Promise.resolve((h.gitState as { status?: unknown })?.status ?? null)),
    },
  },
}));

vi.mock('../../lib/git', () => ({
  useGitState: () => h.gitState,
  ensureGit: () => {},
  loadGitStatus: vi.fn(() => Promise.resolve()),
  gitStage: vi.fn(() => Promise.resolve()),
  gitUnstage: vi.fn(() => Promise.resolve()),
  loadGitRemote: vi.fn(() => Promise.resolve()),
  loadGitBranches: vi.fn(() => Promise.resolve()),
  gitCheckout: vi.fn(() => Promise.resolve(true)),
  gitCreateBranch: vi.fn(() => Promise.resolve(true)),
  gitRevertCommit: vi.fn(() => Promise.resolve(null)),
  gitRestoreFile: vi.fn(() => Promise.resolve(true)),
}));

// GitCommitView (ChangesPanelMobile) гейтит git-опросы по Me.isChild (ревю R-П5д, minor-3):
// useMe — из стора defaultPersona, который тянул бы signalr в это окружение. Заменяем на
// взрослого пользователя; детский кейс — в CommitRemoteIntegration.test.tsx (настоящий lib/git).
vi.mock('../../lib/defaultPersona', () => ({ useMe: () => ({ isChild: false }) }));

// react/react-dom импортируются ПОСЛЕ стабов: canUseDOM вычисляется на загрузке react-dom
const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { MobileCommitScreen, ChangesPanelMobile } = await import('../GitCommitView');
// Замоченный lib/git: loadGitRemote — vi.fn из фабрики выше; по нему ChangesPanelMobile
// сверяет загрузку remote на маунте (P5d, MAJOR: тумблер push на свежей сессии)
const gitMock = await import('../../lib/git');
import type { Project } from '../../types';
import type { GitProjectState } from '../../types';

// Единственный слушатель тостов на весь прогон: showToast шлёт 'cc-local-toast' на window;
// h.toasts чистится в beforeEach, слушатель один — без дублей между тестами
const toastHandler = (e: CustomEvent) => { h.toasts.push(e.detail); };
win.addEventListener('cc-local-toast', toastHandler as EventListener);

const project = { id: 'p1', name: 'Тест', rootPath: '/tmp/p1', createdAt: '', updatedAt: '' } as Project;

// Полное git-состояние: одно unstaged-изменение (M, +5 −2), ветка main, origin не подключён
function gitStateWithFiles(): GitProjectState {
  return {
    status: {
      isRepo: true, branch: 'main', upstream: null, ahead: 0, behind: 0, detached: false,
      staged: [],
      unstaged: [{ path: 'src/a.ts', status: 'M', added: 5, deleted: 2 }],
      untracked: [],
      isWorktree: false,
    },
    statusLoaded: true,
    log: [], logLoaded: false,
    unpushed: [], unpushedLoaded: false,
    branches: [{ name: 'main', current: true, upstream: null }],
    stashes: [],
    remote: { serverEnabled: false, remoteUrl: null, originUrl: null, htmlUrl: null, autoCommit: false, autoPush: false },
    remoteLoaded: true,
    error: null, diverged: false, conflictFiles: [], busy: false,
    changedBy: undefined, myChangedPaths: undefined, dirtySessionIds: undefined,
  };
}

let root: ReturnType<typeof createRoot> | null = null;

async function renderScreen(onCommitted?: (sha: string) => void) {
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  root = createRoot(host as unknown as HTMLElement);
  await act(async () => {
    root!.render(createElement(MobileCommitScreen, { project, onClose: () => {}, onCommitted }));
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });
}

const btn = (text: string) =>
  Array.from(doc.querySelectorAll('button')).find((b) => (b.textContent ?? '').includes(text)) as HTMLButtonElement | undefined;
const btnCommit = () => btn('Закоммитить');
const btnGenerate = () => btn('Сгенерировать сообщение');
const textarea = () => doc.querySelector('textarea') as HTMLTextAreaElement;

// Ввод в controlled-поле: сеттер прототипа, а не el.value — React оборачивает аксессор
// экземпляра своим value-tracker (приём typeIn из AddProjectMobile.test); для textarea —
// прототип HTMLTextAreaElement
async function typeIn(el: HTMLTextAreaElement, value: string) {
  const desc = Object.getOwnPropertyDescriptor(
    (win as unknown as { HTMLTextAreaElement: { prototype: object } }).HTMLTextAreaElement.prototype, 'value');
  if (desc?.set) desc.set.call(el, value); else el.value = value;
  await act(async () => { el.dispatchEvent(new win.Event('input', { bubbles: true })); });
}

async function clickSettle(el: HTMLElement) {
  await act(async () => {
    el.click();
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });
}

beforeEach(() => {
  h.commitCalls = [];
  h.pendingCommit.clear();
  h.genCalls = 0;
  h.pendingGen.clear();
  h.toasts = [];
  h.gitState = gitStateWithFiles();
  lsStore.clear();
  (win.location as { hash: string }).hash = '';
  vi.mocked(gitMock.loadGitRemote).mockClear();
});

afterEach(() => {
  act(() => { root?.unmount(); });
  root = null;
  doc.body.innerHTML = '';
});

describe('MobileCommitScreen', () => {
  it('двойной тап Закоммитить — один коммит', async () => {
    h.gitState = gitStateWithFiles();
    await renderScreen();
    await typeIn(textarea(), 'feat(ui): тест');
    const b = btnCommit()!;
    expect(b.disabled, 'с сообщением и файлом кнопка активна').toBe(false);

    // Двойной тап до ответа сервера: второй клик отбрасывается single-flight'ом (ref)
    await act(async () => {
      b.click();
      b.click();
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    expect(h.commitCalls.length, 'двойной тап — ровно один запрос').toBe(1);
    expect(h.commitCalls[0][1], 'сообщение доехало до API').toBe('feat(ui): тест');

    // Отпустить запрос: успех — тост с хешем, экран закрыт
    await act(async () => {
      h.pendingCommit.get(0)!.resolve({ sha: 'abcdef1234567890' });
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
    expect(h.toasts.some(t => t.kind === 'success' && t.body.includes('abcdef1')), 'тост с хешем').toBe(true);
  });

  it('«Закоммитить» неактивна без сообщения; без файлов — подвала нет', async () => {
    // Без сообщения: кнопка есть, но disabled
    h.gitState = gitStateWithFiles();
    await renderScreen();
    expect(btnCommit()!.disabled, 'без сообщения кнопка неактивна').toBe(true);

    // С сообщением — активна
    await typeIn(textarea(), 'feat: тест');
    expect(btnCommit()!.disabled, 'с сообщением и файлом активна').toBe(false);
    await act(async () => { root?.unmount(); });
    root = null;
    doc.body.innerHTML = '';

    // Без файлов: пустое состояние «Нечего коммитить», кнопки «Закоммитить» нет вовсе
    h.gitState = {
      ...gitStateWithFiles(),
      status: {
        isRepo: true, branch: 'main', upstream: null, ahead: 0, behind: 0, detached: false,
        staged: [], unstaged: [], untracked: [], isWorktree: false,
      },
    };
    await renderScreen();
    expect(doc.body.textContent, 'пусто — «Нечего коммитить»').toContain('Нечего коммитить');
    expect(btnCommit(), 'без файлов кнопки коммита нет').toBeUndefined();
  });

  it('ответ «Сгенерировать» не затирает текст, введённый после запроса', async () => {
    h.gitState = gitStateWithFiles();
    await renderScreen();

    // Запрос генерации (поле пусто — снимок пуст)
    await act(async () => {
      btnGenerate()!.click();
      for (let i = 0; i < 5; i++) await Promise.resolve();
    });
    expect(h.genCalls, 'запрос генерации отправлен').toBe(1);

    // Человек дописывает текст ПОСЛЕ запроса
    await typeIn(textarea(), 'мой текст');

    // Приезжает ответ генерации — не затирает введённое
    await act(async () => {
      h.pendingGen.get(1)!.resolve({ summary: 'сгенерированное', description: '' });
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    expect(textarea().value, 'введённый текст цел').toBe('мой текст');
  });

  it('«Сгенерировать» в пустое поле ставит сгенерированное сообщение', async () => {
    h.gitState = gitStateWithFiles();
    await renderScreen();
    await act(async () => {
      btnGenerate()!.click();
      for (let i = 0; i < 5; i++) await Promise.resolve();
    });
    await act(async () => {
      h.pendingGen.get(1)!.resolve({ summary: 'feat: сгенерировано', description: '' });
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    expect(textarea().value, 'поле пустое — ответ встал').toBe('feat: сгенерировано');
  });

  it('черновик сообщения по projectId переживает закрытие экрана', async () => {
    h.gitState = gitStateWithFiles();
    await renderScreen();
    await typeIn(textarea(), 'черновик сообщения');
    expect(lsStore.get('cc_commit_draft_p1'), 'черновик записан по projectId').toBe('черновик сообщения');

    // Закрытие и повторное открытие — сообщение на месте
    await act(async () => { root?.unmount(); });
    root = null;
    doc.body.innerHTML = '';
    await renderScreen();
    // linkedom не отражает defaultValue→value у textarea: React при initial mount ставит
    // element.defaultValue (react-dom initTextarea, value — лишь при textContent===defaultValue),
    // а в браузере getter value показала бы черновик. Проверяем defaultValue — то, что React
    // реально проставляет из прочитанного из localStorage черновика.
    expect(textarea().defaultValue, '«назад» без коммита сообщение не теряет').toBe('черновик сообщения');
    // Поведенческое подтверждение: черновик цел → «Закоммитить» активна (canCommit по message)
    expect(btnCommit()!.disabled, 'черновик цел — кнопка активна').toBe(false);
  });

  it('ошибка коммита — тост-ошибка, сообщение цело, экран открыт', async () => {
    h.gitState = gitStateWithFiles();
    await renderScreen();
    await typeIn(textarea(), 'feat: тест');
    await act(async () => {
      btnCommit()!.click();
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    await act(async () => {
      h.pendingCommit.get(0)!.reject(new Error('конфликт индекса'));
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    expect(h.toasts.some(t => t.kind === 'error'), 'тост-ошибка').toBe(true);
    expect(textarea().value, 'сообщение цело').toBe('feat: тест');
    expect(btnCommit(), 'экран открыт, кнопка на месте').toBeDefined();
  });
});

// P5d (ревю R-П5, MAJOR): push с телефона был недостижим на свежей мобильной сессии —
// remote в сторе null (ensureGit грузит только статус), loadGitRemote не звали, и
// hasOrigin на экране коммита всегда false. Панель «Изменения» теперь грузит remote
// сама; тумблер push появляется при origin и скрыт без него.
//
// Мутация к «loadGitRemote зовётся на маунте»: убрать эффект
// `useEffect(() => { void loadGitRemote(project.id); }, [project.id])` из
// ChangesPanelMobile (GitCommitView.tsx) → первый тест краснеет (вызова нет).
describe('ChangesPanelMobile: доступность push с телефона', () => {
  it('свежий стор без remote: loadGitRemote зовётся на маунте панели', async () => {
    // Свежая сессия: remote ещё не загружен (null) — панель обязана подтянуть его сама
    h.gitState = { ...gitStateWithFiles(), remote: null };
    const host = doc.createElement('div');
    doc.body.appendChild(host);
    root = createRoot(host as unknown as HTMLElement);
    await act(async () => {
      root!.render(createElement(ChangesPanelMobile, { project, onOpenDiff: () => {}, onOpenCommit: () => {} }));
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
    expect(gitMock.loadGitRemote, 'remote загружен на маунте панели — тумблер push достижим')
      .toHaveBeenCalledWith('p1');
  });

  it('тумблер push: есть при подключённом origin, скрыт без него', async () => {
    // Origin подключён — тумблер на экране коммита
    h.gitState = {
      ...gitStateWithFiles(),
      remote: { serverEnabled: true, remoteUrl: 'git@host:p1.git', originUrl: 'git@host:p1.git', htmlUrl: null, autoCommit: false, autoPush: false },
    };
    await renderScreen();
    expect(doc.body.textContent, 'с origin — тумблер на месте').toContain('Сразу отправить (push)');

    // Без origin (свежая сессия, remote не подтянут) — тумблера нет
    await act(async () => { root?.unmount(); });
    root = null;
    doc.body.innerHTML = '';
    h.gitState = gitStateWithFiles(); // originUrl: null
    await renderScreen();
    expect(doc.body.textContent, 'без origin — тумблера нет').not.toContain('Сразу отправить (push)');
  });
});