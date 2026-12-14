// В4 · Карточка проекта и шторка «Руководитель проекта» (screens-onboarding.md `pstart`/`lead`):
//   • гонка двух быстрых выборов руководителя — побеждает последний (номер запроса reqRef),
//     поздний ответ первого отбрасывается, финал один (один тост, шторка закрыта один раз);
//   • шторка содержит ровно 4 пути; «Под ключ по типу» неактивна с подписью «Скоро»
//     (эндпоинт В2 не реализован — строка показана как в макете, но не кликабельна).
// Окружение — fake-DOM mount (приём ProjectModelsMobile.test.tsx): шторка — портал на document.body.
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  findNodeByAttr, installFakeDom, mount, reactProps, textNodes, uninstallFakeDom,
} from '../../../components/chat/__tests__/fakeDom';
import type { Persona, Project, Task } from '../../../types';
import { setAllSubsystems, SUBSYSTEMS } from '../../../lib/subsystems';
import { resetGitState } from '../../../lib/git';

const makeDefault = vi.hoisted(() => vi.fn());
const applyPreset = vi.hoisted(() => vi.fn());
// Р-6/Р-7: счётчики git-ручек и списки для живого рендера WorkspacePage
const branchesMock = vi.hoisted(() => vi.fn());
const statusMock = vi.hoisted(() => vi.fn());
const mockSessions = vi.hoisted(() => [] as unknown[]);
const mockTasks = vi.hoisted(() => [] as unknown[]);
// Срез индекса фич (сегмент «Фичи» и метки чатов): тот же приём, что mockTasks
const mockFeatures = vi.hoisted(() => [] as unknown[]);
// Мок api — Proxy-набор как у WorkspacePage.sheetNav.test: неизвестные ручка/неймспейс
// возвращают безопасный Promise.resolve(null), переопределённые — тестовые.
// makeDefault/applyPreset (кейсы В4 выше) сохранены.
vi.mock('../../../lib/api', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/api')>();
  const deep = (val: any): any => {
    const fn: any = () => Promise.resolve(val ?? null);
    return new Proxy(fn, {
      get: (_t, prop) => {
        if (prop === 'then' || prop === Symbol.toPrimitive || prop === Symbol.iterator) return undefined;
        if (prop === 'catch' || prop === 'finally') return () => Promise.resolve(val ?? null);
        return deep(val);
      },
      apply: () => Promise.resolve(val ?? null),
    });
  };
  const ns = (overrides: Record<string, () => any>): any => new Proxy({}, {
    get: (_t, prop) => {
      if (prop === 'then' || prop === Symbol.toPrimitive || prop === Symbol.iterator) return undefined;
      const o = overrides[prop as string];
      return o ?? (() => Promise.resolve(null));
    },
  });
  const api: any = new Proxy({}, {
    get: (_t, prop) => {
      if (prop === 'sessions') return ns({ list: () => Promise.resolve(mockSessions) });
      if (prop === 'tasks') return ns({
        listAll: () => Promise.resolve(mockTasks),
        boardColumns: () => Promise.resolve(null),
        featuresIndex: () => Promise.resolve({ features: mockFeatures, chats: {} }),
        getFeature: () => Promise.resolve(null),
      });
      if (prop === 'projects') return ns({ list: () => Promise.resolve([]), get: () => Promise.resolve(null), applyPreset, backgroundTileUrl: () => '' });
      if (prop === 'personas') return ns({ list: () => Promise.resolve([]), get: () => Promise.resolve(null), makeDefault });
      if (prop === 'knowledge') return ns({ getStatus: () => Promise.resolve({ datasetId: null, documents: [], total: 0 }) });
      if (prop === 'skills') return ns({ list: () => Promise.resolve(null) });
      if (prop === 'watchdogs') return ns({ snapshot: () => Promise.resolve({ sessions: [], projects: [] }) });
      // Р-6: git-стор РЕАЛЬНЫЙ (lib/git не мокнется) — loadGitBranches зовёт
      // api.git.branches, поэтому счётчик стоит на самой ручке
      if (prop === 'git') return ns({ branches: branchesMock, status: statusMock, unpushed: () => Promise.resolve([]) });
      return deep(null);
    },
  });
  return { ...orig, api };
});

const showToast = vi.hoisted(() => vi.fn());
vi.mock('../../../lib/toast', () => ({ showToast }));

// Команда проекта p1: две проектные персоны (гейт isProjectTeam: scope==='project' && projectId)
const mkPersona = (id: string, name: string, role: string): Persona => ({
  id, ownerId: 'u1', name, role, handle: id, scope: 'project', projectId: 'p1',
  // Цвет аватара не задаём: agentDotColor фолбэчит на токен C.textMuted (без raw hex)
  avatar: { kind: 'initials' }, memoryEnabled: false,
  createdAt: '', updatedAt: '',
});
const TEAM: Persona[] = [mkPersona('pa', 'Ася', 'Архитектор'), mkPersona('pb', 'Борис', 'Аналитик')];
vi.mock('../../../lib/personas', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/personas')>();
  return { ...orig, usePersonas: () => TEAM };
});

// localStorage — in-memory стаб (fakeDom его не даёт): тест «Позже» проверяет запись прежнего ключа
const store = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, String(v)); },
  removeItem: (k: string) => { store.delete(k); },
});
// sessionStorage — тот же стаб: WorkspacePage при маунте читает cc_pending_project_chat
const sstore = new Map<string, string>();
vi.stubGlobal('sessionStorage', {
  getItem: (k: string) => sstore.get(k) ?? null,
  setItem: (k: string, v: string) => { sstore.set(k, String(v)); },
  removeItem: (k: string) => { sstore.delete(k); },
  clear: () => sstore.clear(),
});

// Владелец карточки: ProjectIntroCard показывает её только владельцу (me.userId === projectOwnerId)
const ME = {
  loaded: true, userId: 'u1', username: 'test', defaultPersonaId: null,
  role: 'user', needsOnboarding: false, onboardingSessionId: null,
  executionEnvironment: 'local' as const, isChild: false,
};
vi.mock('../../../lib/defaultPersona', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/defaultPersona')>();
  return { ...orig, useMe: () => ME };
});
// OnboardingPage тянет весь чат-стек — подменяем только константу события
vi.mock('../../onboarding/OnboardingPage', () => ({ OPEN_INTRO_EVENT: 'cc-open-intro' }));
// Препятствие плавающей AI-кнопке — в тесте no-op
vi.mock('../../../lib/ai/fabObstacle', () => ({ setFabObstacle: () => () => {} }));

// ── Стабы живого рендера WorkspacePage (Р-6/Р-7): тот же набор, что у
//    WorkspacePage.sheetNav.test — страница тяжёлая, тела панелей не предмет теста.
//    lib/git НЕ мокнется: стор веток реальный, loadGitBranches зовёт api.git.branches ──
vi.mock('../../../lib/signalr', () => {
  const sub = () => () => {};
  const act = () => Promise.resolve();
  return {
    __esModule: true,
    onMessage: sub, onReconnected: sub, onFilesChanged: sub, onPreviewMessage: sub,
    onLocalModelMessage: sub, onGitStatusChanged: sub, onAgentHubMessage: sub,
    joinProject: act, leaveProject: act, joinSession: act, leaveSession: act,
    joinUser: act, leaveUser: act, sendMessage: act, respondPermission: act,
    interruptSession: act, compactSession: act, answerQuestion: act, respondPlan: act,
    respondTeamPlan: act, respondTeamEscalation: act, setMode: act, resetConnection: act,
    joinPreviewLog: act, leavePreviewLog: act,
  };
});
vi.mock('../../../lib/terminalSignalr', () => {
  const p = () => Promise.resolve(null);
  return {
    resetTerminalConnection: p, createTerminal: p, connectTerminal: p,
    listTerminals: () => Promise.resolve([]), stopTerminal: p, renameTerminal: p,
    sendTerminalInput: p, resizeTerminal: p, onTerminalMessage: () => () => {},
  };
});
vi.mock('../../../hooks/useExternalPreviewLinks', () => ({
  __esModule: true,
  useExternalPreviewLinksState: () => ({ enabled: false, links: [] }),
  ensureExternalPreviewLinks: () => {},
}));
vi.mock('../../../hooks/useProjectServices', async () => {
  const { useState } = await import('react');
  return {
    __esModule: true,
    useProjectServices: () => {
      const [active, setActive] = useState<string | null>(null);
      return {
        services: [] as any[], activePreviewId: active, setActivePreviewId: setActive,
        activate: (id: string | null) => Promise.resolve().then(() => setActive(id)),
        refresh: () => Promise.resolve(), start: () => Promise.resolve(null), stop: () => Promise.resolve(),
        loading: false, error: null,
      };
    },
  };
});
// Реестр слотов: без реального модуля (тянет @module-federation — падает в node)
vi.mock('../../../lib/subsystems/registry', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/subsystems/registry')>();
  return { ...orig, useSlot: () => [], useSlotItem: () => null };
});
vi.mock('../../../pages/workspace/DesktopWorkspace', () => ({
  __esModule: true,
  DesktopWorkspace: () => null,
  pageYieldsCenterToFile: () => false,
}));
vi.mock('../../../components/FileExplorer', async () => {
  const React = await import('react');
  return {
    __esModule: true,
    FileExplorer: () => React.createElement('div', { 'data-testid': 'files-stub' }),
    getExplorerCreateInDir: () => '',
  };
});
vi.mock('../../../pages/workspace/DossierHistoryPanel', () => ({
  __esModule: true,
  DossierHistoryPanel: () => null,
  DossierMobileScreen: () => null,
}));
vi.mock('../../../pages/workspace/DocsPanel', () => ({
  __esModule: true,
  DocsPanel: () => null,
  DocsMobileList: () => null,
  DocMobileScreen: () => null,
}));
vi.mock('../../../pages/workspace/panels', () => ({
  __esModule: true,
  TerminalPanelContent: () => null,
  PreviewPanelContent: () => null,
}));
vi.mock('../../../components/preview/PreviewView', () => ({
  __esModule: true,
  PreviewView: () => null,
  ServicesMobileList: () => null,
}));
vi.mock('../../../components/terminal/TerminalView', () => ({
  __esModule: true,
  TerminalView: () => null,
}));

const { LeadPickSheet } = await import('../LeadPickSheet');
// Слияние с master (доработка 98b7a34e): карточка В4 переехала из ProjectIntroCard
// (там теперь баннер знакомства master) в отдельный компонент LeadCard
const { LeadCard } = await import('../LeadCard');
// Р-6/Р-7: живой рендер страницы — динамически, чтобы localStorage-стаб (выше)
// уже стоял: модули страницы читают его при импорте (workspaceState и др.)
const { WorkspacePage } = await import('../../../pages/WorkspacePage');

type Node = Parameters<typeof findNodeByAttr>[0];

function allByAttr(root: Node, attr: string, value: string): Node[] {
  const out: Node[] = [];
  const walk = (x: Node) => {
    if (x.nodeType === 1 && x.getAttribute(attr) === value) out.push(x);
    for (const c of x.childNodes) walk(c);
  };
  walk(root);
  return out;
}

function findByText(root: Node, tag: string, text: string): Node | null {
  let hit: Node | null = null;
  const walk = (x: Node) => {
    if (hit) return;
    if (x.nodeType === 1 && x.nodeName === tag && textNodes(x).join('').includes(text)) { hit = x; return; }
    for (const c of x.childNodes) walk(c);
  };
  walk(root);
  return hit;
}

const doc = () => (globalThis as unknown as { document: Node }).document;
const body = () => doc().body;

function click(n: Node) {
  act(() => {
    (reactProps(n) as { onClick: () => void }).onClick();
  });
}

async function flush() {
  await act(async () => { await Promise.resolve(); });
}

// Шторка — портал на body; пути ищем по документу
const paths = () => allByAttr(body(), 'data-testid', 'lead-path');
const pickRows = () => allByAttr(body(), 'data-testid', 'lead-pick-row');

function mountSheet(onClose: () => void) {
  return mount(
    <LeadPickSheet projectId="p1" onClose={onClose} onMeet={() => {}} onDecline={() => {}} />,
  );
}

beforeEach(() => {
  installFakeDom();
  store.clear();
  makeDefault.mockReset();
  applyPreset.mockReset();
  showToast.mockReset();
  globalThis.requestAnimationFrame = (() => 0) as unknown as (cb: FrameRequestCallback) => number;
  globalThis.cancelAnimationFrame = (() => {}) as unknown as (id: number) => void;
});
afterEach(() => { uninstallFakeDom(); vi.restoreAllMocks(); });

describe('В4 · Шторка «Руководитель проекта»', () => {
  it('шторка содержит ровно 4 пути, «Под ключ по типу» — неактивна с «Скоро»', async () => {
    mountSheet(() => {});
    await flush();
    // Ровно четыре пути, в порядке спеки: познакомиться → под ключ по типу →
    // выбрать из команды → не нужно
    expect(paths()).toHaveLength(4);
    const pathTexts = paths().map(p => textNodes(p).join(' '));
    expect(pathTexts[0]).toContain('Познакомиться с проектом');
    expect(pathTexts[1]).toContain('Под ключ по типу');
    expect(pathTexts[2]).toContain('Выбрать из команды');
    expect(pathTexts[3]).toContain('Не нужно — пусть ведёт ассистент');
    // В4д (minor вердикта): путь 2 не кликабельна — aria-disabled="true" и нет onClick.
    // Мутация «сделать строку кликабельной» (добавить onClick к div пути 2) красит кейс
    const path2 = paths()[1];
    expect(path2.getAttribute('aria-disabled'), 'у пути 2 нет aria-disabled="true"').toBe('true');
    expect((reactProps(path2) as { onClick?: unknown } | null)?.onClick,
      'у пути 2 появился onClick — строка кликабельна').toBeUndefined();
    const text = textNodes(body()).join(' ');
    // «Под ключ по типу» показана как в макете (чипы), но неактивна: эндпоинта В2 нет
    expect(text).toContain('Скоро');
    expect(text).toContain('Документы');
    expect(text).toContain('Разработка');
    expect(text).toContain('Личное дело');
  });

  it('два выбора подряд — назначен последний', async () => {
    // Оба запроса в полёте: промисы не резолвятся до конца кейса
    const deferreds: { resolve: (v: unknown) => void }[] = [];
    makeDefault.mockImplementation(() => new Promise(resolve => { deferreds.push({ resolve }); }));
    const onClose = vi.fn();
    mountSheet(onClose);
    await flush();

    // Путь 3 «Выбрать из команды» (index 2) — раскрывает список персон
    click(paths()[2]);
    await flush();
    expect(pickRows()).toHaveLength(2);

    // Два быстрых выбора подряд: Ася, затем Борис
    click(pickRows()[0]);
    click(pickRows()[1]);
    expect(makeDefault).toHaveBeenCalledTimes(2);
    expect(makeDefault).toHaveBeenNthCalledWith(1, 'pa');
    expect(makeDefault).toHaveBeenNthCalledWith(2, 'pb');

    // Ответ второго (Борис) приходит ПЕРВЫМ — он под текущим номером запроса, финал его.
    // Поздний ответ первого (Ася) устарел номером и отбрасывается: тост один, шторка закрыта один раз.
    await act(async () => { deferreds[1].resolve({}); });
    await act(async () => { deferreds[0].resolve({}); });

    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast.mock.calls[0][1]).toContain('Борис');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('ошибка назначения — шторка открыта, тост-ошибка', async () => {
    makeDefault.mockRejectedValue(new Error('нет связи'));
    const onClose = vi.fn();
    mountSheet(onClose);
    await flush();

    click(paths()[2]);
    await flush();
    click(pickRows()[0]);
    await flush();

    // Ошибка: тост-ошибка есть, шторка НЕ закрыта (человек может выбрать снова)
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast.mock.calls[0][2]).toBe('error');
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('В4 · Карточка проекта (сегмент П1)', () => {
  // Слияние с master: состояние «нет руководителя» карточка LeadCard занимает только
  // при introState='declined' (баннер ProjectIntroCard скрыт). При introState=null
  // баннер показывает вариант А — карточка молчит, чтобы не дублировать его.
  it('«Позже» пишет прежний ключ localStorage и прячет карточку', async () => {
    const { container } = mount(
      <LeadCard projectId="p1" projectOwnerId="u1" defaultPersonaId={null} presetKey="pending" introState="declined" isMobile />,
    );
    await flush();
    // Карточка видна: владелец, руководителя нет, знакомство отклонено (баннер скрыт)
    expect(textNodes(container).join(' ')).toContain('У проекта пока нет руководителя');
    // Клик «Позже»
    const later = findByText(container, 'BUTTON', 'Позже');
    expect(later, 'кнопка «Позже» не найдена').toBeTruthy();
    click(later as Node);
    await flush();
    // Прежний ключ записан (формат не меняли: ключ на проект, значение '1')
    expect(store.get('cc_project_intro_dismissed:p1')).toBe('1');
    // Карточка спрятана
    expect(textNodes(container).join(' ')).not.toContain('У проекта пока нет руководителя');
  });

  it('карточка не показывается, если «Позже» уже стоит в localStorage', async () => {
    store.set('cc_project_intro_dismissed:p1', '1');
    const { container } = mount(
      <LeadCard projectId="p1" projectOwnerId="u1" defaultPersonaId={null} presetKey="pending" introState="declined" isMobile />,
    );
    await flush();
    // Reload не должен показывать карточку обратно (чтение прежнего ключа при монтировании)
    expect(textNodes(container).join(' ')).not.toContain('У проекта пока нет руководителя');
  });

  // Гейт слияния: при introState=null (баннер говорит вариант А) карточка молчит —
  // иначе две карточки в одном слоте. Мутация «убрать introState==='declined' из
  // showNoLead» красит этот кейс.
  it('без руководителя и без declined знакомство — карточка молчит (слот у баннера)', async () => {
    const { container } = mount(
      <LeadCard projectId="p1" projectOwnerId="u1" defaultPersonaId={null} presetKey="pending" isMobile />,
    );
    await flush();
    expect(textNodes(container).join(' ')).toBe('');
  });
});

// Решение Андрея 10.12: финальная карточка «Руководитель готов» не показывается
// НИКОГДА — подсказку о готовности оставляет только строка «Проект готов к работе»
// (IntroDoneStrip). Старый дефект 394a6914 (готовая карточка не закрывалась «Позже»)
// утратил смысл — карточки больше нет; кейсы переписаны сторожем на её возвращение.
describe('Решение 10.12 · карточка «Руководитель готов» не показывается', () => {
  // Сторож: при назначенном руководителе LeadCard молчит при любом introState
  // и presetKey, в обеих раскладках. Мутация «вернуть ветку showReady» красит кейс
  it('руководитель есть — карточка молчит при любом introState и presetKey (мобилка и десктоп)', async () => {
    for (const isMobile of [true, false]) {
      for (const introState of [null, 'done', 'declined']) {
        for (const presetKey of ['docs', 'pending', 'none']) {
          const { container } = mount(
            <LeadCard projectId="p1" projectOwnerId="u1" defaultPersonaId="pa" presetKey={presetKey} introState={introState} isMobile={isMobile} />,
          );
          await flush();
          const text = textNodes(container).join(' ');
          const ctx = `isMobile=${isMobile}, introState=${introState}, presetKey=${presetKey}`;
          // Карточка молчит ЦЕЛИКОМ: ни заголовка, ни кнопок (в т.ч. «Открыть чат»)
          expect(text, `карточка с руководителем отрисована (${ctx})`).toBe('');
        }
      }
    }
  });

  // Разведение с баннером ProjectIntroCard не сломано: dismissed не поднимает
  // карточку с руководителем в слот баннера — слот остаётся за баннером знакомства.
  it('dismissed не поднимает карточку с руководителем в слот баннера (introState=done)', async () => {
    store.set('cc_project_intro_dismissed:p1', '1');
    const { container } = mount(
      <LeadCard projectId="p1" projectOwnerId="u1" defaultPersonaId="pa" presetKey="docs" introState="done" isMobile />,
    );
    await flush();
    expect(textNodes(container).join(' ')).toBe('');
  });
});

// ── Р-6/Р-7: живой рендер WorkspacePage (мобильный 360) ──
// Каркас — как у WorkspacePage.sheetNav.test: страница тяжёлая, тела панелей
// застаблены моками выше; git-стор РЕАЛЬНЫЙ (loadGitBranches зовёт api.git.branches
// из мока), поэтому между кейсами resetGitState — стор module-level и переживает
// кейсы файла.
const auth = { serverUrl: 'http://x', token: 't', username: 'an', displayName: 'Ан' } as any;

// Git-проект: карточки онбординга молчат (introState='done', руководителя нет) —
// в кейсах ветки важна только шапка
const projectGit: Project = {
  id: 'p1g', name: 'Проект Р-6', rootPath: '/projects/an/p1g',
  ownerId: 'u1', introState: 'done', presetKey: 'docs', defaultPersonaId: null,
  createdAt: '', updatedAt: '',
} as Project;

// Проект с баннером знакомства (owner=u1, знакомство не закрыто, руководителя нет):
// ProjectIntroCard видна (вариант 'lead', маркер data-testid="intro-primary")
const projectIntro: Project = {
  id: 'p1i', name: 'Проект Р-7', rootPath: '/projects/an/p1i',
  ownerId: 'u1', introState: null, presetKey: 'pending', defaultPersonaId: null,
  createdAt: '', updatedAt: '',
} as Project;

// Задача с ожиданием человека — фоновый состав стора задач (кейсы секций)
const taskWaiting: Task = {
  id: 'taskW', title: 'Ждёт человека', projectId: 'p1i', status: 'todo', priority: 'medium',
  assignee: 'me', labels: [], subtasks: [], linkedFiles: [], acceptance: [],
  awaitingHumanSince: '2026-12-01T00:00:00Z',
  createdAt: '', updatedAt: '',
} as Task;

// E (п.5): фикстуры кейсов «Обзора» (состав блоков «Ждёт вас»/фичи/ветки,
// projectOverview*, taskWaitO, defectOpen, defectStopped, chatWaitingO,
// chatActiveO, featureOpen) удалены осознанно вместе с тестами обзора —
// компонент ProjectOverviewMobile удалён (таблица 7.3 разреза, путь 7)

// Полный состав активных подсистем (тот же, что у sheetNav.test)
const SUBSET = [SUBSYSTEMS.tasks, SUBSYSTEMS.git, SUBSYSTEMS.dossiers, SUBSYSTEMS.projectServices, SUBSYSTEMS.knowledge, SUBSYSTEMS.notes];

// Сегмент шапки 56 («Чаты · Фичи · Задачи · Команда»): кнопка с aria-label заголовка
function clickSegment(container: Node, label: string) {
  const btn = allByAttr(container, 'aria-label', label).find(n => n.nodeName === 'BUTTON');
  expect(btn, `сегмент «${label}» не найден`).toBeTruthy();
  act(() => { (reactProps(btn!) as { onClick: () => void }).onClick(); });
}

async function mountProject(project: Project) {
  const win = globalThis as any;
  win.window.innerWidth = 360;
  win.window.innerHeight = 800;
  const props = {
    project, onGoToProjects: () => {}, onSwitchHub: () => {}, auth, onLogout: () => {},
    onOpenSubjectProject: () => {}, childSurface: undefined,
  } as any;
  const { root, container } = mount(<WorkspacePage {...props} />);
  await act(async () => { vi.advanceTimersByTime(300); });
  return { root, container };
}

describe('Р-6/E · Проект на телефоне: ветка в шапке, карточки онбординга в потоке «Чатов»', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    const win = globalThis as any;
    win.window.location = { hash: '', href: 'http://x/', origin: 'http://x', protocol: 'http:', host: 'x', pathname: '/', search: '' };
    // История пишет адрес, как живая: parseHash при маунте читает hash
    win.window.history = {
      state: null, back: () => {}, go: () => {}, forward: () => {}, length: 1,
      pushState: (st: any, _t: string, h: string) => { win.window.history.state = st; if (h != null) win.window.location.hash = h; },
      replaceState: (st: any, _t: string, h: string) => { win.window.history.state = st; if (h != null) win.window.location.hash = h; },
    };
    win.window.setInterval = (cb: any, ms?: number) => setInterval(cb, ms);
    win.window.clearInterval = (id: any) => clearInterval(id);
    win.window.setTimeout = (cb: any, ms?: number) => setTimeout(cb, ms);
    win.window.clearTimeout = (id: any) => clearTimeout(id);
    win.window.requestAnimationFrame = (cb: any) => { cb(0); return 1; };
    win.window.cancelAnimationFrame = () => {};
    win.requestAnimationFrame = win.window.requestAnimationFrame;
    win.cancelAnimationFrame = win.window.cancelAnimationFrame;
    win.window.getSelection = () => null;
    win.window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
    win.ResizeObserver = win.window.ResizeObserver;
    win.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
    win.MutationObserver = class { observe() {} disconnect() {} takeRecords() { return []; } };
    win.window.getComputedStyle = () => ({ overflowY: 'visible', paddingLeft: '0px', paddingRight: '0px', getPropertyValue: () => '' });
    win.getComputedStyle = win.window.getComputedStyle;
    win.Image = class { set src(_v: string) {} onload: any; onerror: any; width = 0; height = 0; };
    if (!win.document.documentElement) win.document.documentElement = { style: { setProperty: () => {}, removeProperty: () => {} } };
    store.clear();
    sstore.clear();
    branchesMock.mockReset();
    statusMock.mockReset();
    statusMock.mockResolvedValue({ isRepo: true, staged: [], unstaged: [], untracked: [] });
    branchesMock.mockResolvedValue([]);
    mockSessions.length = 0;
    mockTasks.length = 0;
    mockTasks.push(taskWaiting);
    mockFeatures.length = 0;
    setAllSubsystems(SUBSET);
    // Git-стор module-level: записали проекты прошлых кейсов — чистим
    resetGitState();
  });
  afterEach(() => { vi.useRealTimers(); });

  // Критерий c1, путь 1: git-проект — вторая строка шапки с текущей веткой.
  // Мутация «убрать loadGitBranches из эффекта Р-6» → ветки не грузятся, второй
  // строки нет, кейс краснеет
  it('git-проект: шапка показывает текущую ветку, запрос веток один (Р-6)', async () => {
    branchesMock.mockResolvedValue([{ name: 'feat/wave2', current: true }]);
    const { root, container } = await mountProject(projectGit);
    try {
      await flush();
      const header = findNodeByAttr(container, 'data-testid', 'mobile-header');
      expect(header, 'мобильной шапки проекта нет').not.toBeNull();
      expect(textNodes(header).join(' '), 'ветка не показана во второй строке шапки').toContain('feat/wave2');
      expect(branchesMock, 'api.git.branches вызван не один раз').toHaveBeenCalledTimes(1);
    } finally { root.unmount(); }
  });

  // Критерий c1, путь 2: не-git проект — ветки нет, второй строки нет, шапка жива.
  // Мок = поведение бэкенда: на не-git GET git/branches отвечает 200 пустым списком
  // (GitService.BranchesAsync: !IsGitRepo → []), а не отказом — флаг загруженности
  // ставится, кэш-гард работает: РОВНО ОДИН запрос на проект, второй маунт его не
  // повторяет (хвост R-Р6х, минор 2: перезапросов на каждом маунте нет). Отказ-путь
  // (сетевой сбой) покрыт кейсом «отказ загрузки веток» ниже.
  // Мутация «не ставить branchesLoaded при успехе» → второй маунт дёргает branches,
  // кейс краснеет на числе вызовов.
  it('не-git проект: второй строки нет, шапка жива, запрос веток один на проект (Р-6)', async () => {
    branchesMock.mockResolvedValue([]);
    statusMock.mockResolvedValue({ isRepo: false, staged: [], unstaged: [], untracked: [] });
    const first = await mountProject(projectGit);
    await flush();
    const header = findNodeByAttr(first.container, 'data-testid', 'mobile-header');
    expect(header, 'мобильной шапки проекта нет').not.toBeNull();
    const text = textNodes(header).join(' ');
    expect(text, 'имя проекта потеряно — шапка сломана').toContain(projectGit.name);
    expect(text, 'у не-git проекта появилась строка ветки').not.toContain('feat/wave2');
    expect(branchesMock, 'api.git.branches вызван не один раз на первом маунте').toHaveBeenCalledTimes(1);
    first.root.unmount();
    const second = await mountProject(projectGit);
    try {
      await flush();
      expect(branchesMock, 'не-git проект перезапрашивает ветки на каждом маунте').toHaveBeenCalledTimes(1);
    } finally { second.root.unmount(); }
  });

  // Конкурентность из постановки: два рендера подряд — один вызов api.git.branches.
  // Ветки держим В ПОЛЁТЕ (не резолвятся): единственный источник повторных рендеров
  // в кейсе — ответ статуса (patch стора → emit → ререндер → эффект снова проходит).
  // Мутация «снять guard» (branchesLoadedForRef в эффекте Р-6) → каждый такой
  // рендер дёргает загрузку заново, кейс краснеет на числе вызовов. (Если бы ветки
  // резолвились сразу, снятый guard зацикливался бы на собственном ответе —
  // прогон висел бы вместо красного.)
  it('два рендера подряд — один вызов api.git.branches (guard Р-6)', async () => {
    let resolveBranches: ((v: unknown) => void) | null = null;
    branchesMock.mockImplementation(() => new Promise(res => { resolveBranches = res; }));
    let resolveStatus: ((v: unknown) => void) | null = null;
    statusMock.mockImplementation(() => new Promise(res => { resolveStatus = res; }));
    const { root, container } = await mountProject(projectGit);
    try {
      await flush();
      expect(branchesMock).toHaveBeenCalledTimes(1);
      // Рендер №2: ответ статуса — patch стора, emit, ререндер, эффект снова проходит
      await act(async () => {
        resolveStatus!({ isRepo: true, staged: [], unstaged: [], untracked: [] });
        await Promise.resolve();
        vi.advanceTimersByTime(100);
      });
      expect(branchesMock, 'guard пропущен — ветки запрошены повторно').toHaveBeenCalledTimes(1);
      // Завершаем висящие промисы, чтобы размонтирование было чистым
      await act(async () => {
        resolveBranches!([{ name: 'main', current: true }]);
        await Promise.resolve();
      });
    } finally { root.unmount(); }
  });

  // Хвост R-Р6 (минор 1): сетевой отказ веток не должен запечатлевать шапку без
  // ветки до смены проекта. Флаг загруженности в стор пишется ТОЛЬКО при успехе
  // (как remoteLoaded, lib/git.ts) — второй маунт проекта повторяет запрос.
  // Мутация «ставить branchesLoaded и в catch» → второй маунт не дёргает branches,
  // кейс краснеет на числе вызовов.
  it('отказ загрузки веток: второй маунт проекта повторяет запрос (Р-Р6 хвост 1)', async () => {
    branchesMock.mockRejectedValue(new Error('network down'));
    const first = await mountProject(projectGit);
    await flush();
    first.root.unmount();
    const second = await mountProject(projectGit);
    try {
      await flush();
      expect(branchesMock, 'после отказа ветки не перезапрошены на втором маунте').toHaveBeenCalledTimes(2);
    } finally { second.root.unmount(); }
  });

  // Хвост R-Р6 (минор 1), вторая проба: после успеха флаг стоит — кэш-гард
  // (как у remoteLoaded) не даёт перезапрашивать ветки на следующем маунте.
  // Мутация «убрать кэш-гард loadGitBranches» → второй маунт дёргает branches,
  // кейс краснеет на числе вызовов.
  it('ветки уже загружены: второй маунт проекта не перезапрашивает (Р-Р6 хвост 1)', async () => {
    branchesMock.mockResolvedValue([{ name: 'feat/wave2', current: true }]);
    const first = await mountProject(projectGit);
    await flush();
    first.root.unmount();
    const second = await mountProject(projectGit);
    try {
      await flush();
      expect(branchesMock, 'кэш-гард веток сломан — повторный запрос на втором маунте').toHaveBeenCalledTimes(1);
    } finally { second.root.unmount(); }
  });

  // E (фича b2655510, п.5, Q1=А): секции «Обзор» больше нет — карточки онбординга
  // переехали в поток «Чатов» (критерий c5 задачи E). В остальных секциях
  // («Задачи», «Фичи», «Команда») их 0. Старый кейс Р-7 («только в «Обзоре»»)
  // переписан осознанно: он охранял карточки В обзоре, компонент удалён (таблица
  // 7.3 разреза, путь 7). Мутация «оставить карточки в старом месте (братьями
  // под контентной зоной)» → они видны в любой секции, кейс краснеет
  it('карточки онбординга — в потоке «Чатов», в других секциях их 0 (E, c5)', async () => {
    const { root, container } = await mountProject(projectIntro);
    try {
      await flush();
      // Стартовая секция — «Чаты» (Е-п.5): карточки видны сразу
      expect(findNodeByAttr(container, 'data-testid', 'intro-primary'), 'карточки онбординга в потоке «Чатов» нет').not.toBeNull();
      for (const section of ['Задачи', 'Фичи', 'Команда']) {
        clickSegment(container, section);
        await flush();
        expect(findNodeByAttr(container, 'data-testid', 'intro-primary'), `карточка осталась в секции «${section}»`).toBeNull();
      }
      clickSegment(container, 'Чаты');
      await flush();
      expect(findNodeByAttr(container, 'data-testid', 'intro-primary'), 'карточка не вернулась в «Чаты»').not.toBeNull();
    } finally { root.unmount(); }
  });

  // E, c5, часть DOM: карточка — ПЕРВАЯ прокручиваемая карточка потока «Чатов»
  // (макет М3, слот по образцу ChatList.scrollHeader): первый элемент
  // скролл-контейнера сегмента, уезжает вместе со списком. Старый кейс Р-7
  // («первый блок содержимого обзора») переписан осознанно: обзора нет.
  // Мутация «{intro} второй позицией» (после подписи «Чаты · N») → первый блок
  // скролла — чужой узел, кейс краснеет
  it('карточка онбординга — первая прокручиваемая карточка потока «Чатов» (E, c5)', async () => {
    const { root, container } = await mountProject(projectIntro);
    try {
      await flush();
      const scroll = findNodeByAttr(container, 'data-testid', 'segment-chats-scroll');
      expect(scroll, 'scroll-контейнер сегмента «Чаты» не найден').not.toBeNull();
      const intro = findNodeByAttr(scroll, 'data-testid', 'intro-primary');
      expect(intro, 'карточки онбординга внутри потока «Чатов» нет').not.toBeNull();
      // Первый элемент-ребёнок скролл-контейнера — карточка онбординга
      const firstBlock = scroll.children[0];
      expect(firstBlock, 'scroll-контейнер «Чатов» пуст — первого блока нет').toBeTruthy();
      expect(firstBlock.contains(intro), 'карточка онбординга — не первая прокручиваемая карточка (макет М3)').toBe(true);
      // И карточка внутри сегмента «Чаты» (не рядом с ним)
      const segment = findNodeByAttr(container, 'data-testid', 'segment-chats');
      expect(segment, 'сегмент «Чаты» не найден').not.toBeNull();
      expect(segment!.contains(intro), 'карточка вне сегмента «Чаты»').toBe(true);
    } finally { root.unmount(); }
  });
});
