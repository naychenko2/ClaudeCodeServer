// M2-W1P · шов проектной библиотеки на мобиле (единый вход каталога и события
// REVEAL, адаптер libraryGate, контроллер выбора libraryRace):
//  • libraryGate — строки K1 → цели проектной библиотеки (личная область — 0
//    целей; вклад недоступен — цели нет; чужие ключи отсеиваются);
//  • тело — заметки только текущего проекта (две одноимённые заметки — открывается
//    заметка ТЕКУЩЕГО projectId, хозяин зовётся один раз), characters/voices —
//    существующий путь вкладов (defRender), при запрете 0 запросов данных;
//  • libraryRace — двойной выбор → 1 запись; смена чата/проекта/ревизии —
//    запоздалый результат A не виден в B; 409 — причина, откат выбора, 0
//    автоматических повторов.
//  • 360: в шторке одна шапка библиотеки (тело своей шапки не рисует);
//    1280: прежние записи (реестр characters/voices → defRender, десктопная
//    панель заметок) сохранены.
// Окружение — node + fakeDom (паттерн plugin.test.tsx и ProjectNotesPanelRole.test.ts):
// стор заметок — мок на leaf-модуле lib/notes, signalr — no-op, api.projects.list — spy.
// Мутации (в копии scripts/mutation-copy.sh):
//  • project.tsx: в libraryGate убрать проверку scope.kind !== 'project' → краснеет
//    «личная область — 0 целей» и DOM-проба «при запрете 0 запросов»;
//  • project.tsx: в select убрать сверку поколения (generation !== gen → false) →
//    краснеют пробы libraryRace «поздний A не виден в B» (чат и ревизия);
//  • project.tsx: в catch select убрать сверку поколения перед onReject →
//    краснеет «запоздалый отказ A ... не зовёт onReject» (хвост п.1);
//  • project.tsx: в успешной ветке select вернуть безусловное selected = null →
//    краснеет «resolve A не стирает маркер B ...» (хвост п.2);
//  • project.tsx: в catch select вернуть безусловное selected = null (без
//    сверки selected === path) → краснеет «отказ A в том же поколении не
//    стирает чужой маркер B ...» (хвост R-M2-W1P-хвосты, зеркало п.2);
//  • project.tsx: в catch select заменить сверку номера попытки на сравнение
//    по пути (убрать строку attempt !== attemptSeq) → краснеет «A→B→A#2:
//    поздний отказ A#1 не стирает маркер A#2 и не зовёт onReject ...»
//    (блокер M2-W1Pд-2);
//  • project.tsx: в успешной ветке select убрать сверку номера попытки
//    (attempt === attemptSeq &&) → краснеет «зеркало: запоздалый успех A#1
//    не стирает маркер идущей A#2 ...» (блокер M2-W1Pд-2);
//  • project.tsx: убрать setReason(null) из эффекта смены области →
//    краснеет «старый баннер причины не переживает смену проекта» (хвост п.5).
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { act, createElement, type ReactElement, type ReactNode } from 'react';
import { installFakeDom, mount, uninstallFakeDom, findNodeByAttr, reactProps, textNodes } from '../../../components/chat/__tests__/fakeDom';

// Хранилища браузера: ре-экспортируемым модулям нужны при импорте; в node-окружении
// их подкладывает fakeDom только после install — ставим до первых импортов (паттерн
// plugin.test.tsx).
vi.hoisted(() => {
  const store = new Map<string, string>();
  (globalThis as { self?: unknown }).self = globalThis;
  const ls = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => store.clear(),
    key: () => null,
    get length() { return store.size; },
  } as Storage;
  const sstore = new Map<string, string>();
  const ss = {
    getItem: (k: string) => sstore.get(k) ?? null,
    setItem: (k: string, v: string) => { sstore.set(k, String(v)); },
    removeItem: (k: string) => { sstore.delete(k); },
    clear: () => sstore.clear(),
    key: () => null,
    get length() { return sstore.size; },
  } as Storage;
  (globalThis as { localStorage?: unknown }).localStorage = ls;
  (globalThis as { sessionStorage?: unknown }).sessionStorage = ss;
});

// kit: request — устойчивый промис (в node-окружении сети нет, а тело «Звука
// из Личного» от транспорта не зависит: проба проверяет проводку реестра K2).
vi.mock('aihome_shell/kit', async (importOriginal) => {
  const orig = await importOriginal<typeof import('aihome_shell/kit')>();
  return { ...orig, request: () => Promise.resolve([]) };
});

// Стор заметок и счётчик загрузки — управляемые через hoisted (моки ставятся до импортов).
const { notesMock, loaded } = vi.hoisted(() => ({
  notesMock: [] as { id: string; title: string; source: string; sourceLabel: string; path: string; tags: string[]; createdAt: string; updatedAt: string }[],
  loaded: { n: 0 },
}));

// signalr: цепочка импортов кита тянет модуль; в node реальное соединение не нужно.
vi.mock('../../../lib/signalr', () => ({
  getConnection: () => ({ start: async () => {}, on: () => {}, stop: async () => {} }),
  onMessage: () => () => {},
  onPreviewMessage: () => () => {},
  onFilesChanged: () => () => {},
  onGitStatusChanged: () => () => {},
  onLocalModelMessage: () => () => {},
  onReconnected: () => () => {},
  joinUser: async () => {},
}));

// Стор заметок — leaf lib/notes (кит реэкспортирует из того же модуля): список из
// мока, загрузка считается, папки — пусто (панель не ходит в сеть).
vi.mock('../../../lib/notes', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/notes')>();
  return {
    ...orig,
    useNotes: () => notesMock,
    ensureNotesLoaded: async () => { loaded.n++; },
    useNoteFolders: () => [],
  };
});

const { api } = await import('../../../lib/api');
const { invalidateProjectsCache } = await import('../../../features/projects/useAllProjects');
const { REVEAL_PANEL_EVENT } = await import('../../../lib/subsystems/registryCore');
const {
  libraryGate, libraryGateTarget, createLibrarySelection, projectLibraryBody, PROJECT_LIBRARY_KEYS,
} = await import('./project');
const { MobilePanelSheet } = await import('../MobilePanelSheet');
const { MOBILE_BODIES } = await import('../mobilePanelBodies');

// Типы — статически (только типы, рантайм-цикла нет).
import type { MobileBodyCtx } from '../mobilePanelBodies';
import type { MobilePanelScope } from '../mobilePanels';
import type { ProjectLibraryKey, ProjectLibraryGateDeps, ProjectLibraryRow } from './project';
import type { Session, Persona } from '../../../types';
import type { SessionArtifacts } from '../../../hooks/useSessionArtifacts';

// ── Фикстуры ──
const PROJECT_A = { id: 'p1', name: 'Проект A', rootPath: '/a', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' };
const PROJECT_B = { id: 'p2', name: 'Проект B', rootPath: '/b', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' };

// Две одноимённые заметки разных проектов: список обязан показывать только
// заметку текущего projectId (фильтр source), а не «безымянный общий список».
// Заголовок намеренно НЕ «Заметка»: с ним рифмуется текст кнопки создания
// (панель при неизвестном проекте дверь не закрывает), и поиск строки по
// тексту цеплялся бы не туда.
const NOTE_A = { id: 'n1', title: 'Смета проекта', source: 'p1', sourceLabel: 'Проект', path: 'a.md', tags: [], createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z' };
const NOTE_B = { id: 'n2', title: 'Смета проекта', source: 'p2', sourceLabel: 'Проект', path: 'b.md', tags: [], createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z' };

const SCOPE_A: MobilePanelScope = { kind: 'project', project: PROJECT_A, session: null, fromChat: false, childSurface: null };
const SCOPE_PERSONAL: MobilePanelScope = { kind: 'personal', session: null, isAdmin: false };

const DEPS_ALL: ProjectLibraryGateDeps = { defAvailable: () => true };
const depsOf = (available: string[]): ProjectLibraryGateDeps => ({ defAvailable: (key) => available.includes(key) });

// Полные MobileBodyCtx с мок-колбэками хозяина (переопределяются точечно).
function makeCtx(over: Partial<MobileBodyCtx> = {}): MobileBodyCtx {
  const base: MobileBodyCtx = {
    project: PROJECT_A, session: null, auth: {} as MobileBodyCtx['auth'],
    // Сессионные тела (W1C): данные хозяина — в пробах W1P/W1V не используются
    sessionArtifacts: null, sessionPersonas: [],
    openFile: null, openCommitFile: null, fileFullscreen: false, isTablet: false,
    indexedFileNames: new Set<string>(), indexingFiles: new Set<string>(), indexingFolders: new Set<string>(),
    selectedTaskId: null, projectBoard: false, projectGroupTab: 'status',
    setProjectGroupTab: () => {}, taskListFilters: {} as MobileBodyCtx['taskListFilters'],
    setTaskListFilters: () => {}, openColumnsEditor: () => {}, onBoardMode: () => {},
    terminals: [], activeTerminalId: null, setTerminalBusy: () => {},
    previewServices: [], servicesLoading: false, servicesError: null,
    startService: () => {}, stopService: () => {}, refreshServices: () => {}, setSkillsData: () => {},
    defRender: () => null,
    openFileFromTree: () => {}, addFileToKnowledge: async () => {},
    addFolderToKnowledge: async () => {}, removeFromKnowledge: async () => {},
    // E: teamOpenChat/personaNew удалены из MobileBodyCtx вместе с телом 'team'
    attachToChat: undefined, selectTask: () => {},
    openDocScreen: () => {}, openDossierScreen: () => {},
    openDiff: () => {}, openCommitForm: () => {}, openCommitView: () => {},
    openTaskSession: async () => {}, openDossierTask: () => {}, selectTerminal: () => {},
    createTerminal: () => {}, stopTerminal: () => {}, selectPreview: async () => {},
    requestReturn: () => {}, closeSheet: () => {}, enterTools: () => {},
  };
  return { ...base, ...over };
}

type FNode = Parameters<typeof textNodes>[0];

// Harness — сквозная цепочка интеграции: строки K1 → libraryGate → libraryGateTarget → тело.
function GateHarness({ scope, rows, deps, ctx, key }: {
  scope: MobilePanelScope; rows: readonly ProjectLibraryRow[]; deps: ProjectLibraryGateDeps;
  ctx: MobileBodyCtx; key: string;
}) {
  const targets = libraryGate(rows, scope, deps);
  const target = libraryGateTarget(targets, key);
  return target ? projectLibraryBody(target.key, ctx) : null;
}

// Дождаться промикрозадач и таймеров (загрузка заметок и проектов — обещания).
async function tick(): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
}

// render — перерендер того же тела с новым ctx (смена области в смонтированном теле).
let root: { unmount: () => void; render: (el: ReactNode) => void } | null = null;

// Смонтировать элемент и запомнить root для выгрузки. Тела projectLibraryBody
// возвращают ReactNode по контракту K2 — для mount приводим к элементу.
function mountEl(el: ReactNode): FNode {
  const r = mount(el as ReactElement);
  root = r.root;
  return r.container;
}

// Все узлы по data-атрибуту (обход поддерева).
function allByAttr(n: FNode, attr: string, value: string, out: FNode[] = []): FNode[] {
  if (n.nodeType === 1 && n.getAttribute(attr) === value) out.push(n);
  for (const c of n.childNodes) allByAttr(c, attr, value, out);
  return out;
}

// Строка списка по тексту заголовка: от текстового узла вверх до предка с onClick.
function rowByTitle(container: FNode, title: string): FNode | null {
  let hit: FNode | null = null;
  const walk = (n: FNode): void => {
    if (hit) return;
    if (n.nodeType === 3 && (n.nodeValue ?? '').includes(title)) { hit = n; return; }
    for (const c of n.childNodes) walk(c);
  };
  walk(container);
  // hit заполняется внутри walk — сужение до null здесь не учитывается.
  let el = hit as FNode | null;
  while (el && !((reactProps(el) ?? {})['onClick'])) el = el.parentNode ?? null;
  return el;
}

// Тап по строке заметки (тот же приём, что в ProjectNotesPanelRole.test.ts).
async function tapRow(container: FNode, title: string): Promise<FNode | null> {
  const row = rowByTitle(container, title);
  expect(row, `строка «${title}» с onClick найдена`).not.toBeNull();
  await act(async () => { (reactProps(row!)!['onClick'] as () => void)(); });
  return row;
}

// Отложенное обещание — для гонок с запоздалым результатом.
function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// Счётчик слушателей 'cc-reveal-panel' на window: «0 дополнительных слушателей».
function trackRevealListeners(): { count(): number } {
  const w = (globalThis as { window: { addEventListener: Function } }).window;
  const origAdd = w.addEventListener;
  let adds = 0;
  w.addEventListener = (t: string, f: Function) => {
    if (t === REVEAL_PANEL_EVENT) adds++;
    return origAdd(t, f);
  };
  return { count: () => adds };
}

beforeEach(() => {
  vi.useFakeTimers();
  notesMock.length = 0;
  loaded.n = 0;
  // Проекты не в кэше: canCreate панели — false (кнопка «Заметка» не рисует
  // одноимённый текст, проверка «одна строка списка» не рифмуется с заголовком).
  vi.spyOn(api.projects, 'list').mockResolvedValue([]);
  invalidateProjectsCache();
});

afterEach(() => {
  act(() => { root?.unmount(); });
  root = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

afterAll(() => { uninstallFakeDom(); });

// ── libraryGate: адаптер строк K1 ──
describe('libraryGate: адаптер разрешённых строк', () => {
  it('личная область — 0 целей даже при строках заметок и вкладов (проверка области)', () => {
    const rows: ProjectLibraryRow[] = [{ key: 'notes' }, { key: 'characters' }, { key: 'voices' }];
    expect(libraryGate(rows, SCOPE_PERSONAL, DEPS_ALL)).toEqual([]);
  });

  it('проектная область: порядок строк исходный, дубли схлопнуты, чужие ключи отсеяны', () => {
    const rows: ProjectLibraryRow[] = [
      { key: 'files' }, { key: 'notes' }, { key: 'characters' },
      { key: 'notes' }, { key: 'voices' }, { key: 'pluginPanels' }, { key: '__tools__' },
    ];
    const targets = libraryGate(rows, SCOPE_A, DEPS_ALL);
    // Независимый ожидаемый список — литералы, не выход адаптера.
    expect(targets.map(t => t.key)).toEqual(['notes', 'characters', 'voices']);
    expect(targets.every(t => t.projectId === 'p1')).toBe(true);
    expect(PROJECT_LIBRARY_KEYS).toEqual(['notes', 'characters', 'voices']);
  });

  it('вклад недоступен (роль/модуль) — цели characters нет, voices есть', () => {
    const rows: ProjectLibraryRow[] = [{ key: 'characters' }, { key: 'voices' }];
    const targets = libraryGate(rows, SCOPE_A, depsOf(['voices']));
    expect(targets.map(t => t.key)).toEqual(['voices']);
  });

  it('libraryGateTarget: второй ключ — вторая цель; чужой ключ — null, отката на первую нет', () => {
    const targets = libraryGate([{ key: 'notes' }, { key: 'characters' }], SCOPE_A, DEPS_ALL);
    expect(libraryGateTarget(targets, 'characters')?.key).toBe('characters');
    expect(libraryGateTarget(targets, 'voices')).toBeNull();
    expect(libraryGateTarget([], 'notes')).toBeNull();
    expect(libraryGateTarget(targets, null)).toBeNull();
  });
});

// ── Тело и запросы данных ──
describe('projectLibraryBody: единый вход, данные текущего проекта, 0 запросов при запрете', () => {
  it('две одноимённые заметки — открывается заметка текущего projectId, хозяин зовётся 1 раз (c1)', async () => {
    installFakeDom();
    notesMock.push(NOTE_A, NOTE_B);
    const openFileFromTree = vi.fn();
    const requestReturn = vi.fn();
    const container = mountEl(projectLibraryBody('notes', makeCtx({ openFileFromTree, requestReturn })));
    await tick();
    // Список — только заметка проекта A: заголовок один (вторая одноимённая — из p2).
    expect(textNodes(container).filter(t => t.includes('Смета проекта')).length, 'строка одна').toBe(1);
    // Тап по заметке: уход в центр — шторка закрывается и возврат ставится ОДИН раз,
    // путь — заметка проекта A (notes/a.md), не безымянный общий список.
    await tapRow(container, 'Смета проекта');
    expect(openFileFromTree).toHaveBeenCalledTimes(1);
    expect(openFileFromTree).toHaveBeenCalledWith('notes/a.md');
    expect(requestReturn).toHaveBeenCalledTimes(1);
  });

  it('characters и voices — тело существующего вклада (defRender), библиотека не копируется', async () => {
    installFakeDom();
    const defRender = vi.fn((key: string) => createElement('div', null, `вклад ${key}`));
    const c1 = mountEl(projectLibraryBody('characters', makeCtx({ defRender })));
    expect(textNodes(c1).join(' ')).toContain('вклад characters');
    expect(defRender).toHaveBeenLastCalledWith('characters');
    act(() => { root?.unmount(); });
    root = null;
    const c2 = mountEl(projectLibraryBody('voices', makeCtx({ defRender })));
    expect(textNodes(c2).join(' ')).toContain('вклад voices');
    expect(defRender).toHaveBeenLastCalledWith('voices');
  });

  it('каталог и событие дают одно и то же тело каждой библиотеки, слушателей 0 (c1)', async () => {
    installFakeDom();
    notesMock.push(NOTE_A);
    const reveal = trackRevealListeners();
    const defRender = vi.fn((key: string) => createElement('div', null, `вклад ${key}`));
    // Путь каталога: строка K1 → цель → тело. Путь события: REVEAL с тем же ключом
    // (слушатель K6 — у хозяина) → тот же вход с тем же ключом.
    const rows: ProjectLibraryRow[] = PROJECT_LIBRARY_KEYS.map(k => ({ key: k }));
    const targets = libraryGate(rows, SCOPE_A, depsOf(['characters', 'voices']));
    const catalogKey = libraryGateTarget(targets, 'notes')!.key;
    const eventKey = 'notes'; // detail.key события REVEAL
    expect(catalogKey).toBe(eventKey);
    const c1 = mountEl(projectLibraryBody(catalogKey, makeCtx()));
    const c2 = mountEl(createElement('div', null, projectLibraryBody(eventKey, makeCtx())));
    // Событие не должно порождать ни одного нового слушателя показа панели.
    const w = (globalThis as { window: { dispatchEvent: (e: unknown) => boolean } }).window;
    w.dispatchEvent({ type: REVEAL_PANEL_EVENT, detail: { key: 'notes', sessionId: null } });
    await tick();
    expect(reveal.count(), 'слушателей REVEAL у модуля 0').toBe(0);
    // Тела каталога и события — одно и то же (сравнение текстов при одном ключе).
    expect(textNodes(c2).join('|')).toBe(textNodes(c1).join('|'));
    // Для вкладов единый вход тоже даёт defRender, а не копию:
    const c3 = mountEl(createElement('div', null,
      projectLibraryBody(libraryGateTarget(targets, 'characters')!.key, makeCtx({ defRender }))));
    expect(textNodes(c3).join(' ')).toContain('вклад characters');
  });

  it('при запрете 0 запросов данных панели: личная область, недоступный вклад, чужой ключ (c2)', async () => {
    installFakeDom();
    notesMock.push(NOTE_A);
    const defRender = vi.fn(() => null);
    const ctx = makeCtx({ defRender });
    // Личная область: ни одной цели — ни тела, ни загрузки стора.
    const personal = mountEl(createElement(GateHarness, { scope: SCOPE_PERSONAL, rows: [{ key: 'notes' }], deps: DEPS_ALL, ctx, key: 'notes' }));
    await tick();
    expect(personal.childNodes.length, 'личная область — пустое тело').toBe(0);
    expect(loaded.n, 'стор заметок не грузится').toBe(0);
    // Проект, но вклад недоступен: characters не цель — defRender (и запрос вклада) 0.
    const noDef = mountEl(createElement(GateHarness, {
      scope: SCOPE_A, rows: [{ key: 'characters' }], deps: depsOf([]), ctx, key: 'characters',
    }));
    await tick();
    expect(noDef.childNodes.length).toBe(0);
    expect(defRender).not.toHaveBeenCalled();
    // Чужой ключ (files) среди целей библиотеки — тела нет.
    const foreign = mountEl(createElement(GateHarness, {
      scope: SCOPE_A, rows: [{ key: 'files' }], deps: DEPS_ALL, ctx, key: 'files',
    }));
    expect(foreign.childNodes.length).toBe(0);
    expect(loaded.n, 'загрузка так же 0').toBe(0);
  });

  it('смена области в том же теле: старый баннер причины не переживает смену проекта (хвост п.5)', async () => {
    installFakeDom();
    notesMock.push(NOTE_A);
    // Хозяин отклоняет открытие — баннер причины появляется в теле проекта A.
    const openFileFromTree = vi.fn(() => {
      throw Object.assign(new Error('Заметка недоступна'), {});
    });
    const container = mountEl(projectLibraryBody('notes', makeCtx({ openFileFromTree })));
    await tick();
    await tapRow(container, 'Смета проекта');
    expect(findNodeByAttr(container, 'data-library-reason', ''), 'баннер на отказе').not.toBeNull();
    // Смена области (проект A → B) в том же смонтированном теле.
    act(() => { root!.render(projectLibraryBody('notes', makeCtx({ project: PROJECT_B, openFileFromTree }))); });
    await tick();
    expect(findNodeByAttr(container, 'data-library-reason', ''), 'баннер старой области сброшен').toBeNull();
  });

  it('прослушивание события не выбор: REVEAL не двигает состояние и не зовёт хозяина (c2)', async () => {
    installFakeDom();
    notesMock.push(NOTE_A);
    const openFileFromTree = vi.fn();
    const requestReturn = vi.fn();
    const container = mountEl(projectLibraryBody('notes', makeCtx({ openFileFromTree, requestReturn })));
    await tick();
    const w = (globalThis as { window: { dispatchEvent: (e: unknown) => boolean } }).window;
    w.dispatchEvent({ type: REVEAL_PANEL_EVENT, detail: { key: 'notes', sessionId: 's1' } });
    await tick();
    expect(requestReturn, 'хозяин не зван').toHaveBeenCalledTimes(0);
    expect(openFileFromTree, 'заметка не открыта').toHaveBeenCalledTimes(0);
    expect(allByAttr(container, 'data-library-reason', '').length, 'строки причины нет').toBe(0);
  });
});

// ── libraryRace: конкурентность выбора ──
describe('libraryRace: конкурентность выбора', () => {
  it('двойной выбор — 1 запись (слияние по объекту)', async () => {
    const d = deferred();
    const open = vi.fn(() => d.promise);
    const sel = createLibrarySelection({ open });
    sel.retarget({ projectId: 'p1', sessionId: 's1' });
    const p1 = sel.select('notes/a.md');
    const p2 = sel.select('notes/a.md');
    expect(p2, 'второй тап — слияние').resolves.toBe(false);
    d.resolve();
    expect(await p1).toBe(true);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('после смены чата результат A не виден в B (сверка области и поколения)', async () => {
    const d = deferred();
    const open = vi.fn(() => d.promise);
    const sel = createLibrarySelection({ open });
    sel.retarget({ projectId: 'p1', sessionId: 's1' });
    const pA = sel.select('notes/a.md');
    // Смена чата — новое поколение; выбор не переносится.
    sel.retarget({ projectId: 'p1', sessionId: 's2' });
    expect(sel.selected, 'выбор A в B не перенесён').toBe(null);
    d.resolve();
    expect(await pA, 'запоздалый результат A отброшен').toBe(false);
    // В B свой выбор работает.
    const pB = sel.select('notes/b.md');
    expect(await pB).toBe(true);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('после смены проекта и ревизии результат A не виден в B', async () => {
    const d = deferred();
    const open = vi.fn(() => d.promise);
    const sel = createLibrarySelection({ open });
    sel.retarget({ projectId: 'p1', sessionId: 's1', revision: 1 });
    const pA = sel.select('notes/a.md');
    sel.retarget({ projectId: 'p2', sessionId: 's1', revision: 2 });
    d.resolve();
    expect(await pA).toBe(false);
    // Смена только ревизии (тот же проект/чат) тоже обесценивает запоздалый результат.
    const d2 = deferred();
    const open2 = vi.fn(() => d2.promise);
    const sel2 = createLibrarySelection({ open: open2 });
    sel2.retarget({ projectId: 'p1', sessionId: 's1', revision: 'r1' });
    const pA2 = sel2.select('notes/a.md');
    sel2.retarget({ projectId: 'p1', sessionId: 's1', revision: 'r2' });
    d2.resolve();
    expect(await pA2).toBe(false);
  });

  it('запоздалый отказ A после смены области не зовёт onReject — чужой баннер не появляется (хвост п.1)', async () => {
    const onReject = vi.fn();
    const d = deferred();
    const open = vi.fn(() => d.promise);
    const sel = createLibrarySelection({ open, onReject });
    sel.retarget({ projectId: 'p1', sessionId: 's1' });
    const pA = sel.select('notes/a.md');
    // Смена области, пока открытие A в полёте: отказ придёт уже в новом поколении.
    sel.retarget({ projectId: 'p1', sessionId: 's2' });
    d.reject(Object.assign(new Error('старый отказ'), { status: 409 }));
    expect(await pA, 'запоздалый отказ отброшен').toBe(false);
    expect(onReject, 'баннер старой области не появляется в новом теле').not.toHaveBeenCalled();
  });

  it('resolve A не стирает маркер B при двух одновременных открытиях (хвост п.2)', async () => {
    const dA = deferred();
    const dB = deferred();
    const open = vi.fn()
      .mockImplementationOnce(() => dA.promise)
      .mockImplementationOnce(() => dB.promise);
    const sel = createLibrarySelection({ open });
    sel.retarget({ projectId: 'p1', sessionId: 's1' });
    const pA = sel.select('notes/a.md');
    const pB = sel.select('notes/b.md');
    dA.resolve();
    expect(await pA).toBe(true);
    expect(sel.selected, 'маркер B цел — запоздалый resolve A его не тронул').toBe('notes/b.md');
    dB.resolve();
    expect(await pB).toBe(true);
    expect(sel.selected).toBe(null);
    expect(open, 'хозяин зван по разу на каждый объект').toHaveBeenCalledTimes(2);
  });

  it('отказ A в том же поколении не стирает чужой маркер B и не зовёт onReject — повтор по B сливается (хвост R-M2-W1P-хвосты)', async () => {
    const onReject = vi.fn();
    const dA = deferred();
    const dB = deferred();
    const open = vi.fn()
      .mockImplementationOnce(() => dA.promise)
      .mockImplementationOnce(() => dB.promise);
    const sel = createLibrarySelection({ open, onReject });
    sel.retarget({ projectId: 'p1', sessionId: 's1' });
    const pA = sel.select('notes/a.md');
    // В том же поколении начался выбор B — маркер переключён на B.
    const pB = sel.select('notes/b.md');
    // Запоздалый отказ A приходит в ТОМ ЖЕ поколении (сверка поколения проходит).
    dA.reject(Object.assign(new Error('Заметку изменили, пока вы правили'), { status: 409 }));
    expect(await pA, 'отказ A обработан в текущей области').toBe(false);
    expect(sel.selected, 'маркер B цел — откат не тронул чужой выбор').toBe('notes/b.md');
    // Замещённый отказ отбрасывается молча: баннер поверх чужого выбора не появляется.
    expect(onReject, 'onReject не зван — баннера поверх успеха B нет').not.toHaveBeenCalled();
    // Повторный тап по B сливается в первую запись: host.open(B) повторно не зовётся.
    expect(await sel.select('notes/b.md'), 'повтор по B — слияние').toBe(false);
    expect(open, 'host.open(B) вызван один раз').toHaveBeenCalledTimes(2);
    dB.resolve();
    expect(await pB).toBe(true);
    expect(sel.selected, 'после успеха B маркер снят').toBe(null);
  });

  it('A→B→A#2: поздний отказ A#1 не стирает маркер A#2 и не зовёт onReject; успех A#2 открывает заметку без баннера (блокер M2-W1Pд-2)', async () => {
    const onReject = vi.fn();
    const dA1 = deferred();
    const dB = deferred();
    const dA2 = deferred();
    const open = vi.fn()
      .mockImplementationOnce(() => dA1.promise)  // попытка A#1
      .mockImplementationOnce(() => dB.promise)   // объект B
      .mockImplementationOnce(() => dA2.promise); // попытка A#2 — тот же путь
    const sel = createLibrarySelection({ open, onReject });
    sel.retarget({ projectId: 'p1', sessionId: 's1' });
    const pA1 = sel.select('notes/a.md');
    const pB = sel.select('notes/b.md');
    // Повторный выбор того же пути — НЕ слияние (маркер переключён на B),
    // а новая попытка A#2.
    const pA2 = sel.select('notes/a.md');
    expect(sel.selected, 'маркер A#2 жив').toBe('notes/a.md');
    // Запоздалый отказ A#1: то же поколение, и путь совпадает с маркером —
    // гейт по пути пропустил бы его.
    dA1.reject(Object.assign(new Error('Заметку изменили, пока вы правили'), { status: 409 }));
    expect(await pA1, 'отказ A#1 отброшен молча').toBe(false);
    expect(sel.selected, 'маркер A#2 цел — отказ поздней попытки не трогает свежую').toBe('notes/a.md');
    expect(onReject, 'onReject не зван — баннера поверх заметки нет').not.toHaveBeenCalled();
    // Успех A#2: хозяин зван для этой попытки, маркер снят, баннера нет.
    dA2.resolve();
    expect(await pA2, 'A#2 применён').toBe(true);
    expect(sel.selected, 'после успеха A#2 маркер снят').toBe(null);
    expect(onReject, 'успех A#2 — баннер так и не появился').not.toHaveBeenCalled();
    expect(open.mock.calls.map(c => c[0]), 'хозяин зван по разу на каждую попытку').toEqual(['notes/a.md', 'notes/b.md', 'notes/a.md']);
    // Запоздалый успех B (замещён A#2) ничего не стирает, булев возврат как прежде.
    dB.resolve();
    expect(await pB).toBe(true);
    expect(sel.selected).toBe(null);
  });

  it('зеркало: запоздалый успех A#1 не стирает маркер идущей A#2 — гейт по номеру попытки, а не по пути (блокер M2-W1Pд-2)', async () => {
    const onReject = vi.fn();
    const dA1 = deferred();
    const dB = deferred();
    const dA2 = deferred();
    const open = vi.fn()
      .mockImplementationOnce(() => dA1.promise)
      .mockImplementationOnce(() => dB.promise)
      .mockImplementationOnce(() => dA2.promise);
    const sel = createLibrarySelection({ open, onReject });
    sel.retarget({ projectId: 'p1', sessionId: 's1' });
    const pA1 = sel.select('notes/a.md');
    const pB = sel.select('notes/b.md');
    const pA2 = sel.select('notes/a.md');
    // Запоздалый УСПЕХ A#1 приходит, пока A#2 ещё в полёте: путь тот же —
    // гейт по пути стёр бы маркер A#2.
    dA1.resolve();
    expect(await pA1, 'замещённый успех — молча, булев возврат как прежде').toBe(true);
    expect(sel.selected, 'маркер A#2 цел — чужой маркер не стёрт').toBe('notes/a.md');
    dA2.resolve();
    expect(await pA2).toBe(true);
    expect(sel.selected, 'после успеха A#2 маркер снят').toBe(null);
    expect(onReject, 'отказов не было вовсе — баннер не появлялся').not.toHaveBeenCalled();
    dB.resolve();
    expect(await pB).toBe(true);
  });

  it('отказ (409): причина передана, выбор откатан, автоматических повторов 0; повтор — человек (c3)', async () => {
    const onReject = vi.fn();
    const open = vi.fn((): Promise<void> => Promise.reject(Object.assign(
      new Error('Заметку изменили, пока вы правили'), { status: 409, name: 'NoteConflictError' },
    )));
    const sel = createLibrarySelection({ open, onReject });
    sel.retarget({ projectId: 'p1', sessionId: 's1' });
    expect(await sel.select('notes/a.md')).toBe(false);
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onReject.mock.calls[0][0]).toMatchObject({ conflict: true, reason: 'Заметку изменили, пока вы правили' });
    expect(sel.selected, 'выбор откатан — повтор возможен').toBe(null);
    expect(open, 'автоматических повторов 0').toHaveBeenCalledTimes(1);
    // Ввод не потерян: ручной повтор после отказа проходит штатно.
    open.mockResolvedValue(undefined);
    expect(await sel.select('notes/a.md')).toBe(true);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('выбор и снятие: по изменению только своего объекта, снятие хозяина не зовёт (c2)', async () => {
    const open = vi.fn();
    const sel = createLibrarySelection({ open });
    sel.retarget({ projectId: 'p1', sessionId: 's1' });
    // Выбор объекта A — ровно одно изменение, по объекту A.
    expect(await sel.select('notes/a.md')).toBe(true);
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0][0]).toBe('notes/a.md');
    // Снятие выбора: состояние чистое, вызовов хозяину нет (чужих сбросов нет).
    sel.deselect();
    expect(sel.selected).toBe(null);
    expect(open, 'снятие не зовёт хозяина').toHaveBeenCalledTimes(1);
    // Выбор объекта B — одно изменение, только по объекту B.
    expect(await sel.select('notes/b.md')).toBe(true);
    expect(open).toHaveBeenCalledTimes(2);
    expect(open.mock.calls[1][0]).toBe('notes/b.md');
  });

  it('двойной тап по заметке в теле — хозяин зовётся один раз (c3)', async () => {
    installFakeDom();
    notesMock.push(NOTE_A);
    const openFileFromTree = vi.fn();
    const requestReturn = vi.fn();
    const container = mountEl(projectLibraryBody('notes', makeCtx({ openFileFromTree, requestReturn })));
    await tick();
    const row = rowByTitle(container, 'Смета проекта');
    expect(row).not.toBeNull();
    // Два тапа подряд — один уход в заметку.
    await act(async () => {
      (reactProps(row!)!['onClick'] as () => void)();
      (reactProps(row!)!['onClick'] as () => void)();
    });
    expect(openFileFromTree).toHaveBeenCalledTimes(1);
    expect(requestReturn).toHaveBeenCalledTimes(1);
  });
});

// ── Вьюпорт и соседи ──
describe('вьюпорт и прежние входы', () => {
  it('при 360 в шторке одна шапка библиотеки: тело своей шапки не рисует (c4)', async () => {
    installFakeDom();
    notesMock.push(NOTE_A);
    (globalThis as { window: { innerWidth: number } }).window.innerWidth = 360;
    const ctx = makeCtx();
    const container = mountEl(createElement(MobilePanelSheet, {
      entries: [{ key: 'notes', group: 'project', onRail: false, presentation: 'sheet' }],
      railKeys: [], mode: 'panel' as const, onMode: () => {}, panel: 'notes', onPanel: () => {},
      onClose: () => {}, badges: {}, defaultHeight: 'full' as const, onHeightChange: () => {},
      renderBody: (k: string) => projectLibraryBody(k as ProjectLibraryKey, ctx),
    }));
    await tick();
    // Шторка порталится в document.body: шапка ищем во всём дереве fakeDom.
    const doc = globalThis as unknown as { document: FNode & { body: FNode } };
    const headers = allByAttr(doc.document.body, 'data-testid', 'sheet-header');
    expect(headers.length, 'шапка одна — общая, у тела шапки нет').toBe(1);
    expect(findNodeByAttr(container, 'data-library-reason', '')).toBeNull();
  });

  it('при 1280 прежний вход сохранён: реестр characters/voices — defRender, панель заметок цела (c4)', async () => {
    installFakeDom();
    notesMock.push(NOTE_A);
    (globalThis as { window: { innerWidth: number } }).window.innerWidth = 1280;
    // Реестр K2 (не тронут шагом): вклады слота по-прежнему через defRender.
    const defRender = vi.fn((key: string) => createElement('div', null, `вклад ${key}`));
    const ctx = makeCtx({ defRender });
    const c1 = mountEl(MOBILE_BODIES.characters!(ctx));
    expect(textNodes(c1).join(' ')).toContain('вклад characters');
    expect(defRender).toHaveBeenLastCalledWith('characters');
    act(() => { root?.unmount(); });
    root = null;
    const c2 = mountEl(MOBILE_BODIES.voices!(ctx));
    expect(textNodes(c2).join(' ')).toContain('вклад voices');
    // Десктопная панель заметок (прежний вход) рендерится как раньше.
    act(() => { root?.unmount(); });
    root = null;
    // eslint-disable-next-line module/no-cross-feature-import -- проба прежнего входа тестит ТОТ ЖЕ модуль, что и тело K2 (см. disable в project.tsx)
    const { ProjectNotesPanel } = await import('../../../features/notes/ProjectNotesPanel');
    const c3 = mountEl(createElement(ProjectNotesPanel, { projectId: 'p1', onOpenFile: () => {} }));
    await tick();
    expect(textNodes(c3).some(t => t.includes('Смета проекта')), 'десктопный список на месте').toBe(true);
  });
});
// ── M2-W3: сессионные тела W1C и «Звук из Личного» W1L в реестре K2 ──
describe('M2-W3 реестр K2: сессионные тела W1C и звук W1L', () => {
  // Артефакты хозяина — минимальная форма контракта useSessionArtifacts
  const ARTIFACTS = {
    files: [], todos: [], links: [], notes: [], comments: [], executingTask: null,
    plans: [{ plan: '# План разведки', status: 'pending' }],
    agents: [{ id: 'ag-1', kind: 'subagent', label: 'Разведчик', status: 'running', toolCount: 2 }],
    workflows: [],
  } as unknown as SessionArtifacts;
  const projSession = { id: 'sessP', projectId: 'p1' } as Session;

  it('plan/agents: тело реестра — гейт, артефакты хозяина и сводка счётчика', async () => {
    installFakeDom();
    // Без чата истории нет: гейт внутри тела, хозяин его не дублирует
    const c0 = mountEl(MOBILE_BODIES.plan!(makeCtx()));
    expect(textNodes(c0).join(' ')).toContain('Без чата истории нет');
    // Проектная сессия + артефакты хозяина: тело рисуется из данных подписки
    const ctx = makeCtx({ session: projSession, sessionArtifacts: ARTIFACTS });
    const c1 = mountEl(MOBILE_BODIES.plan!(ctx));
    await tick();
    expect(textNodes(c1).join(' ')).toContain('План разведки');
    act(() => { root?.unmount(); }); root = null;
    const c2 = mountEl(MOBILE_BODIES.agents!(ctx));
    await tick();
    const text = textNodes(c2).join('');
    expect(text).toContain('Разведчик');
    // Сводка тела — счётчик хозяина (то же число, что в кружке рельсы)
    expect(text).toContain('Выполняется: 1');
  });

  it('Персона (context): явный выбор собеседника и поиск', async () => {
    installFakeDom();
    const persona = { id: 'per-1', name: 'Ника', role: 'Ревьюер', scope: 'global' } as Persona;
    // Без personaId сессии: секция контекста не рисуется — внешних запросов нет
    const ctx = makeCtx({ session: projSession, sessionPersonas: [persona] });
    const c = mountEl(MOBILE_BODIES.context!(ctx));
    await tick();
    expect(textNodes(c).join(' ')).toContain('Ника');
    expect(findNodeByAttr(c, 'data-persona-row', 'per-1')).not.toBeNull();
    // Поле поиска — цель не меньше 40 (строка 44 в теле)
    expect(findNodeByAttr(c, 'placeholder', 'Имя или роль')).not.toBeNull();
  });

  it('«Звук из Личного»: тело реестра — мобильная раскладка панели (W1L)', async () => {
    installFakeDom();
    const personal = { id: 'chatA', projectId: null } as unknown as Session;
    const c = mountEl(MOBILE_BODIES['personal-sound']!(makeCtx({ session: personal })));
    await tick();
    // GenerationPanel приподнятая рисует порталом в document.body — ищем в обоих местах
    const doc = globalThis as unknown as { document: FNode & { body: FNode } };
    const found = allByAttr(c, 'data-personal-sound', '').length
      + allByAttr(doc.document.body, 'data-personal-sound', '').length;
    expect(found, 'тело «Звука из Личного» не смонтировалось').toBeGreaterThan(0);
    const text = textNodes(c).join(' ') + textNodes(doc.document.body).join(' ');
    // Пустой список — различимое пустое состояние, а не пустое тело
    expect(text).toContain('Звуковых файлов нет');
  });
});
