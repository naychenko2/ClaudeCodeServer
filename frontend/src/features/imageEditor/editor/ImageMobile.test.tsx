// M2-W2I · мобильный холст «Редактора»: явные пометки, сравнение версий, формат, правки
// без ИИ и с ИИ, выбор доступного персонажа и видимое назначение сохранения
// (.cc-attachments/mobile-iteration-2-cc8284/proposal.md:52, макет index.html#media).
// Проверяются критерии приёмки c1–c3; транспорт подменён:
//  • comparePick — пометки на виду, оригинал и выбранная версия различимы, выбор только
//    смотрит (0 запросов); выбор доступного персонажа не запускает генерацию;
//  • transform без ИИ — новая картинка версии (шаг лёг в текущую версию — так сервер и
//    пишет правку без ИИ, threadsApi.ts «новой версии не создаёт»), 0 платных вызовов;
//    quick по явному действию — 1 котировка и 1 запуск с выбранной версией и форматом;
//    оригинал открывается;
//  • saveScope — до подтверждения видно «Личное» либо проект и папку; выбранная версия
//    сохраняется в свою область, 0 чужих записей; при запрете правки или недоступном
//    персонаже 0 запрещённых операций;
//  • imageRace — два тапа → 1 запуск; поздний A после A→B не меняет B; отказ показывает
//    причину, пометки и ввод сохраняются, повторов нет; нить, забранная из стора, не
//    получает запоздалую запись.
// Окружение — node + fakeDom (паттерн pages/workspace/mobileBodies/project.test.tsx):
// стор нитей через __applyThreads/get, REST —.spyOn на imageEditorApi()/threadsApi/prefsApi,
// findFaces и showToast — модульные моки, fetch — заглушка с журналом URL.
// Мутации (копия scripts/mutation-copy.sh, прогон тем же run_tests с tree=<копия>):
//  • EditorModal.tsx runQuick: убрать сверку поколения (genRef.current !== gen → return) →
//    краснеет «поздний A после A→B не меняет B» (окно закрыло поздний запуск);
//  • EditorModal.tsx runTransform: убрать проверку области после ожидания (stillOwned) →
//    краснеет «нить забрали из стора — запоздалая правка не пишет».
import { describe, it, expect, vi, beforeEach, afterEach, afterAll, type MockInstance } from 'vitest';
import { act, createElement } from 'react';
import { installFakeDom, mount, uninstallFakeDom, findNodeByAttr, reactProps, textNodes } from '../../../components/chat/__tests__/fakeDom';
// Порог мобильной раскладки — из единого источника (после сведения с master он 640,
// литерал 600 в фикстуре оставлял useIsMobile выключенным)
import { MOBILE_MAX } from '../../../lib/breakpoints';

// Хранилища браузера: ре-экспортируемым модулям нужны при импорте; в node-окружении
// их подкладывает fakeDom только после install — ставим до первых импортов.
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

// showToast — в мок leaf-модуля lib/toast (kit реэкспортирует оттуда): отказы видны в
// проверках, DOM-тосты не рисуются.
const { toastMock } = vi.hoisted(() => ({ toastMock: vi.fn() }));
vi.mock('../../../lib/toast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/toast')>()),
  showToast: toastMock,
}));

// findFaces — отдельная функция модуля api.ts (не метод liveApi): подменяем через vi.mock.
const { findFacesMock } = vi.hoisted(() => ({ findFacesMock: vi.fn() }));
vi.mock('../api', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../api')>();
  return {
    ...orig,
    findFaces: (...args: unknown[]) => (findFacesMock as (...a: unknown[]) => Promise<unknown>)(...args),
  };
});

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

const { EditorModal } = await import('./EditorModal');
const {
  getEditor, openEditor, showEditorVersion, useThreads,
  setThreadMarks, getThreadMarks, getThreadsState,
  __resetThreadStore, __applyThreads,
} = await import('../thread/threadStore');
import type { EditorTool } from '../thread/threadStore';
const { enterScope, __resetScope } = await import('../scope');
const { threadsApi } = await import('../thread/threadsApi');
const { imageEditorApi, AUTO_MODEL } = await import('../api');
const { prefsApi, __resetPrefs } = await import('../thread/prefs');
const { resetCharactersCache } = await import('../characters/useCharacters');
import type { Mark } from '../marks';
import type { ImageThread, ImageThreadsState, ImageThreadVersion } from '../thread/threadsApi';
import type { ImageEditCatalog, ImageEditCaps, ImageEditCharacter, ImageEditQuote, FacesResponse } from '../api';

type FNode = Parameters<typeof textNodes>[0];

// ── Фикстуры ──
const CAPS: ImageEditCaps = {
  ops: ['generate', 'edit', 'inpaint', 'outpaint', 'removeBackground', 'upscale', 'enhanceFaces'],
  mask: 'native', maxReferences: 6, maxCount: 4, faceByReferences: true,
};
// Каталог без personal-модуля 'local': подстановка на лицо невозможна, тихой подмены
// поставщика нет — «Улучшить лица» и faceSwap запуск не находят
const CATALOG: ImageEditCatalog = {
  default: { provider: 'fal', model: AUTO_MODEL },
  providers: [{
    key: 'fal', label: 'fal', priceUnit: 'USD',
    models: [
      { id: AUTO_MODEL, label: 'Авто', caps: CAPS, priceHint: { amount: 0.04, unit: 'USD', per: 'image' } },
      { id: 'flux-kontext', label: 'FLUX Kontext', caps: CAPS },
    ],
  }],
  limits: { maxFileMb: 20, maxReferences: 6, maxCount: 4 },
  reason: null,
};
const QUOTE: ImageEditQuote = {
  quoteId: 'q1', provider: 'fal', model: 'flux-kontext',
  estimate: { amount: 0.04, unit: 'USD', approx: false, source: 'provider' },
  expiresAt: '2026-12-01T00:10:00Z',
};
const FACES: FacesResponse = {
  facesKey: 'fk1', width: 800, height: 600,
  faces: [{ n: 1, bbox: [100, 80, 120, 160], score: 0.93, small: false }],
};
const ANNA: ImageEditCharacter = {
  slug: 'anna', name: 'Анна', path: 'characters/anna',
  photos: [{ file: 'photo-1.jpg' }], createdAt: '2026-12-01T00:00:00Z',
};
const MARKS: Mark[] = [
  { type: 'arrow', x1: 10, y1: 10, x2: 60, y2: 60 },
  { type: 'text', x: 20, y: 20, text: 'лампа' },
];

const VER = (id: string, patch: Partial<ImageThreadVersion> = {}): ImageThreadVersion => ({
  id, number: 0, jobId: null, variant: null, baseVersionId: null, baseStepId: null,
  steps: [], currentStepId: null, createdAt: '2026-12-01T00:00:00Z', ...patch,
});
// Нить с версиями (не legacy: стопки пусты, задачи нет): оригинал + две версии
const mkThread = (patch: Partial<ImageThread> = {}): ImageThread => ({
  id: 'th1', file: 'images/hero.png', lineage: ['images/hero.png'], draftFolder: null,
  stacks: [], currentStackId: null, currentStepId: null,
  settings: { provider: 'fal', model: AUTO_MODEL, count: 2, matchSourceSize: true },
  pendingJobId: null, createdAt: '2026-12-01T00:00:00Z',
  versions: [
    VER('origin'),
    VER('v1', { number: 1, jobId: 'j1', variant: 0, baseVersionId: 'origin', steps: ['s1'], currentStepId: 's1' }),
    VER('v2', { number: 2, jobId: 'j2', variant: 0, baseVersionId: 'origin', steps: ['s2'], currentStepId: 's2' }),
  ],
  currentVersionId: 'v2', launches: [], ...patch,
});
const mkState = (t: ImageThread = mkThread(), revision = 3): ImageThreadsState =>
  ({ focus: 'th1', revision, threads: [t] });

// ── Транспорт ──
// Пучок спитов транспорта: addStep навешивается ниже (ему нужен стор), поэтому без
// обязательного члена — Record допускает дописывание и читает любой ключ как MockInstance.
type SpyBag = Record<string, MockInstance>;
let sp: SpyBag;

function stubRest(opts: { state?: ImageThreadsState; characters?: ImageEditCharacter[] } = {}): void {
  const apiObj = imageEditorApi();
  sp = {
    catalog: vi.spyOn(apiObj, 'catalog').mockResolvedValue(CATALOG),
    quote: vi.spyOn(apiObj, 'quote').mockResolvedValue(QUOTE),
    startJob: vi.spyOn(apiObj, 'startJob').mockResolvedValue({ jobId: 'job-x' }),
    transform: vi.spyOn(apiObj, 'transform').mockImplementation(async (_p, _req, o) =>
      (o?.dryRun
        ? { stepId: null, width: 0, height: 0, bytes: 0 }
        : { stepId: 'step-t1', width: 800, height: 600, bytes: 900 })),
    save: vi.spyOn(apiObj, 'save').mockResolvedValue({ path: 'images/saved.png' }),
    saveCheck: vi.spyOn(apiObj, 'saveCheck').mockResolvedValue({ path: 'images/kartinka.png', taken: false, suggestion: null }),
    listCharacters: vi.spyOn(apiObj, 'listCharacters').mockResolvedValue(opts.characters ?? []),
    getJob: vi.spyOn(apiObj, 'getJob').mockRejectedValue(new Error('задачи нет')),
    subscribe: vi.spyOn(apiObj, 'subscribe').mockReturnValue(() => {}),
    stepUrl: vi.spyOn(apiObj, 'stepUrl').mockImplementation((_p, s) => `/fake/steps/${s}`),
    variantUrl: vi.spyOn(apiObj, 'variantUrl').mockImplementation((_p, _j, n) => `/fake/variants/${n}`),
    characterPhotoUrl: vi.spyOn(apiObj, 'characterPhotoUrl').mockImplementation((_p, _s, f) => `/fake/photos/${f}`),
  };
  const state = opts.state ?? mkState();
  vi.spyOn(threadsApi, 'get').mockResolvedValue(state);
  // Правка без ИИ: сервер кладёт шаг в ТЕКУЩУЮ версию (новой версии не создаёт)
  sp.addStep = vi.spyOn(threadsApi, 'addStep').mockImplementation(async (_pid, sid, tid, stepId, rev) => {
    const t = getThreadsState(sid).threads.find(x => x.id === tid) ?? mkThread();
    const cur = t.currentVersionId ?? '';
    const versions = (t.versions ?? []).map(v =>
      v.id === cur ? { ...v, steps: [...v.steps, stepId], currentStepId: stepId } : v);
    return { focus: t.id, revision: rev + 1, threads: [{ ...t, versions }] };
  });
  vi.spyOn(threadsApi, 'current').mockImplementation(async (_pid, sid, tid, versionId, rev) => {
    const t = getThreadsState(sid).threads.find(x => x.id === tid) ?? mkThread();
    return { focus: t.id, revision: rev + 1, threads: [{ ...t, currentVersionId: versionId }] };
  });
  vi.spyOn(threadsApi, 'take').mockResolvedValue(state);
  vi.spyOn(threadsApi, 'settings').mockResolvedValue(state);
  vi.spyOn(threadsApi, 'focus').mockResolvedValue(state);
  vi.spyOn(threadsApi, 'dismiss').mockResolvedValue(state);
  vi.spyOn(threadsApi, 'rollback').mockResolvedValue(state);
  vi.spyOn(threadsApi, 'crop').mockResolvedValue({ width: 800, height: 600, aspect: '4:3', versionId: null, state });
  // pref проекта — серверные умолчания (prefs.ts DEFAULTS)
  vi.spyOn(prefsApi, 'get').mockResolvedValue({ provider: null, model: null, count: 2, matchSourceSize: true, characterSlug: null });
  findFacesMock.mockResolvedValue(FACES);
}

// fetch-заглушка: картинки и исходники «отвечают» PNG-байтами; URL журнала — для проверок,
// какой картинки холст добивается
const fetchCalls: string[] = [];
vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
  const url = typeof input === 'string' ? input : String((input as { url?: string })?.url ?? input);
  fetchCalls.push(url);
  return { ok: true, status: 200, blob: async () => new Blob(['img-bytes'], { type: 'image/png' }) };
}));
// ResizeObserver с измерением: в fakeDom разметки нет, но без измеренного stage у
// EditorCanvas fit = 0 — блок картинки (MarksLayer, рамки лиц) не рендерится вовсе.
// Даём сцене 400×300 — ровно то, что в браузе принёс бы наблюдатель.
vi.stubGlobal('ResizeObserver', class {
  #cb: () => void;
  constructor(cb: () => void) { this.#cb = cb; }
  observe(el: FNode): void {
    const box = el as FNode & { clientWidth: number; clientHeight: number };
    box.clientWidth = 400;
    box.clientHeight = 300;
    this.#cb();
  }
  unobserve(): void {}
  disconnect(): void {}
});

// ── Harness ──
// Хост повторяет боевой вход (composer/ComposerChip.tsx): enterScope + useThreads +
// getEditor → EditorModal. showEditorVersion в тесте ведёт себя как в проде: смена
// versionId прихода из стора.
function Host({ projectId, sessionId }: { projectId: string; sessionId: string }) {
  const scope = enterScope(projectId, sessionId);
  useThreads(scope, sessionId);
  const editor = getEditor();
  if (!editor || editor.sessionId !== sessionId) return null;
  return createElement(EditorModal, {
    projectId: scope, sessionId, threadId: editor.threadId, versionId: editor.versionId,
    startTool: editor.tool as EditorTool | undefined,
  });
}

let root: { unmount: () => void } | null = null;

// Modal порталит в document.body — у FNode поля body в типе нет, описываем его здесь
const body = (): FNode => (globalThis as unknown as { document: FNode & { body: FNode } }).document.body;

async function tick(): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
}

// Мобильная раскладка: fakeDom даёт matchMedia с matches=false — подменяем на телефон.
// Порог берём из MOBILE_MAX, а не литералом: после сведения с master он 640, и строка
// '600px' в запросе (max-width: 640px) не находилась — мобильная ветка не включалась.
function setMobile(on: boolean): void {
  (globalThis as unknown as { window: { matchMedia: (q: string) => unknown } }).window.matchMedia =
    (q: string) => ({ matches: on && q.includes(`${MOBILE_MAX}px`), media: q, addEventListener: () => {}, removeEventListener: () => {} });
}

async function mountEditor(opts: { projectId?: string; sessionId?: string; versionId?: string | null; startTool?: EditorTool } = {}): Promise<FNode> {
  const pid = opts.projectId ?? 'p1';
  const sid = opts.sessionId ?? 's1';
  installFakeDom();
  setMobile(true);
  openEditor(sid, 'th1', opts.versionId ?? null, opts.startTool ? { tool: opts.startTool } : undefined);
  const r = mount(createElement(Host, { projectId: pid, sessionId: sid }));
  root = r.root;
  await tick();
  return body();
}

function byTestId(id: string): FNode {
  const n = findNodeByAttr(body(), 'data-testid', id);
  if (!n) throw new Error(`нет узла data-testid=${id}`);
  return n;
}

async function tap(n: FNode): Promise<void> {
  const onClick = reactProps(n)?.['onClick'] as (() => void) | undefined;
  if (!onClick) throw new Error('у узла нет onClick');
  await act(async () => { onClick(); });
}

async function tapDouble(n: FNode): Promise<void> {
  const onClick = reactProps(n)?.['onClick'] as (() => void) | undefined;
  if (!onClick) throw new Error('у узла нет onClick');
  await act(async () => { onClick(); onClick(); });
}

// Узел с текстом (точное совпадение), поднятый до ближайшего предка с onClick
function clickableByText(rootEl: FNode, text: string, exact = true): FNode | null {
  let hit: FNode | null = null;
  const walk = (n: FNode): void => {
    if (hit) return;
    if (n.nodeType === 3) {
      const v = (n.nodeValue ?? '').trim();
      if (exact ? v === text : v.includes(text)) { hit = n; return; }
    }
    for (const c of n.childNodes) walk(c);
  };
  walk(rootEl);
  let el = hit as FNode | null;
  while (el && !(reactProps(el)?.['onClick'])) el = (el.parentNode ?? null) as FNode | null;
  return el;
}

async function clickText(rootEl: FNode, text: string, exact = true): Promise<FNode> {
  const n = clickableByText(rootEl, text, exact);
  if (!n) throw new Error(`нет кликабельного текста «${text}»`);
  await tap(n);
  return n;
}

// Картинка холста «загружается»: onLoad отдаёт натуральный размер (в fakeDom событий нет)
async function fireImageLoad(): Promise<void> {
  const img = body().querySelectorAll('img').find(i => reactProps(i)?.['onLoad']);
  if (!img) throw new Error('нет img с onLoad');
  const node = img as FNode & { naturalWidth: number; naturalHeight: number };
  node.naturalWidth = 800;
  node.naturalHeight = 600;
  await act(async () => {
    (reactProps(img)!['onLoad'] as (e: { currentTarget: FNode }) => void)({ currentTarget: img });
  });
}

const nonDryTransforms = (): unknown[][] => sp.transform.mock.calls.filter(c => !(c[2] as { dryRun?: boolean } | undefined)?.dryRun);
const joined = (n: FNode | null): string => (n ? textNodes(n).join('') : '');
const allText = (): string => textNodes(body()).join(' ');

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.useFakeTimers();
  (globalThis as { localStorage?: Storage }).localStorage?.clear();
  __resetThreadStore();
  __resetPrefs();
  __resetScope();
  // Кэш персонажей переживает тесты: пустой список одной пробы не должен открывать
  // следующую с «пустой библиотекой»
  resetCharactersCache();
  toastMock.mockClear();
  findFacesMock.mockReset();
  fetchCalls.length = 0;
});

afterEach(() => {
  act(() => { root?.unmount(); root = null; });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

afterAll(() => { uninstallFakeDom(); });

// ── c1: comparePick — пометки, две версии, персонаж, transform, quick, оригинал ──
describe('ImageMobile · comparePick: пометки и две версии', () => {
  it('сравнение показывает пометки и две различимые версии; выбор — только просмотр (c1)', async () => {
    stubRest();
    setThreadMarks('th1', MARKS, null);
    await mountEditor();
    // Явные пометки на мобильном холсте
    expect(joined(findNodeByAttr(body(), 'data-marks-count', ''))).toContain('Пометки · 2');
    // Сравнение: оригинал и выбранная версия — две подписанные панели
    await tap(byTestId('compare-toggle'));
    expect(findNodeByAttr(body(), 'data-compare-view', ''), 'вид сравнения').not.toBeNull();
    const originPane = findNodeByAttr(body(), 'data-compare-pane', 'origin');
    const pickPane = findNodeByAttr(body(), 'data-compare-pane', 'pick');
    expect(joined(originPane)).toContain('исходник');
    expect(joined(pickPane)).toContain('версия 2');
    // Выбор — только просмотр: ни запросов, ни записей в стор
    await tap(byTestId('compare-pick-v1'));
    expect(joined(findNodeByAttr(body(), 'data-compare-pane', 'pick'))).toContain('версия 1');
    expect(sp.quote).not.toHaveBeenCalled();
    expect(sp.startJob).not.toHaveBeenCalled();
    expect(sp.transform).not.toHaveBeenCalled();
    expect(sp.save).not.toHaveBeenCalled();
    expect(sp.addStep).not.toHaveBeenCalled();
    expect(getThreadsState('s1').revision).toBe(3);
    // Пометки видны и в сравнении; очистка явная
    expect(joined(findNodeByAttr(body(), 'data-marks-count', ''))).toContain('Пометки · 2');
    await tap(byTestId('marks-clear'));
    expect(getThreadMarks('th1').marks.length).toBe(0);
    expect(joined(findNodeByAttr(body(), 'data-marks-count', ''))).toContain('Пометки · 0');
    // Выход из сравнения — холст на месте
    await tap(byTestId('compare-toggle'));
    expect(findNodeByAttr(body(), 'data-compare-view', '')).toBeNull();
    expect(findNodeByAttr(body(), 'data-marks-bar', '')).not.toBeNull();
  });

  it('выбор доступного персонажа не запускает генерацию (c1)', async () => {
    stubRest({ characters: [ANNA] });
    await mountEditor({ startTool: 'faceSwap', versionId: 'v2' });
    await fireImageLoad();
    await tick();
    // Лицо найдено: рамка на холсте
    const face = findNodeByAttr(body(), 'aria-label', 'Лицо 1: назначить персонажа');
    expect(face, 'рамка лица на холсте').not.toBeNull();
    await tap(face!);
    const tile = findNodeByAttr(body(), 'role', 'radio');
    expect(tile, 'плитка персонажа библиотеки').not.toBeNull();
    await tap(tile!);
    // Назначение видно (кнопка снятия), но генерация не запущена: ни котировки, ни старта
    expect(findNodeByAttr(body(), 'aria-label', 'Снять назначение с лица 1')).not.toBeNull();
    expect(sp.quote).not.toHaveBeenCalled();
    expect(sp.startJob).not.toHaveBeenCalled();
  });

  it('transform без ИИ: новая картинка версии (шаг лёг в текущую), 0 платных вызовов (c1)', async () => {
    stubRest();
    setThreadMarks('th1', MARKS, null);
    await mountEditor();
    await fireImageLoad();
    await tick();
    await tap(findNodeByAttr(body(), 'aria-label', 'Повернуть вправо')!);
    // Ровно один платный вызов не сделан: transform один, quote/startJob нет
    expect(nonDryTransforms()).toHaveLength(1);
    expect(nonDryTransforms()[0][1]).toMatchObject({ base: { stepId: 's2' }, ops: [{ type: 'rotate', degrees: 90 }] });
    expect(sp.quote).not.toHaveBeenCalled();
    expect(sp.startJob).not.toHaveBeenCalled();
    // Конечное состояние после полного цикла: шаг лёг в текущую версию v2 —
    // новая картинка версии, пометки ушли с правкой
    expect(sp.addStep).toHaveBeenCalledTimes(1);
    expect(sp.addStep.mock.calls[0][3]).toBe('step-t1');
    const v2 = getThreadsState('s1').threads[0].versions!.find(v => v.id === 'v2')!;
    expect(v2.steps).toContain('step-t1');
    expect(v2.currentStepId).toBe('step-t1');
    expect(getThreadMarks('th1').marks.length).toBe(0);
  });

  it('quick по явному действию: 1 котировка и 1 запуск с выбранной версией и форматом (c1)', async () => {
    stubRest();
    await mountEditor();
    await tick();
    // Формат на мобильном холсте: пропорции дорисовки 9:16
    const fmt = findNodeByAttr(body(), 'data-format-section', '');
    expect(fmt, 'секция «Формат»').not.toBeNull();
    await clickText(fmt!, '9:16');
    // Явное действие: «Дорисовать за края» → панель → «Дорисовать»
    await clickText(body(), 'Дорисовать за края');
    await clickText(body(), 'Дорисовать');
    expect(sp.quote).toHaveBeenCalledTimes(1);
    expect(sp.startJob).toHaveBeenCalledTimes(1);
    // Запуск ушёл с выбранной версией и форматом
    expect(sp.startJob.mock.calls[0][1]).toMatchObject({
      aspectRatio: '9:16', versionId: 'v2', sessionId: 's1', threadId: 'th1', quoteId: 'q1',
    });
  });

  it('оригинал открывается: холст берёт файл-исходник (c1)', async () => {
    stubRest();
    await mountEditor();
    await tick();
    const versions = findNodeByAttr(body(), 'data-editor-versions', '');
    expect(versions).not.toBeNull();
    fetchCalls.length = 0;
    const chip = clickableByText(versions!, 'исходник', false);
    expect(chip, 'чип «исходник»').not.toBeNull();
    await tap(chip!);
    await tick();
    // Картинка оригинала — файл проекта (origin → fileUrl), не шаг версии
    expect(fetchCalls.join(' ')).toContain('hero.png');
    expect(allText()).toContain('исходник · в проекте');
  });
});

// ── c2: saveScope — область и видимость назначения ──
describe('ImageMobile · saveScope: область сохранения', () => {
  it('до подтверждения видно проект и папку (c2)', async () => {
    stubRest();
    await mountEditor();
    const scope = findNodeByAttr(body(), 'data-save-scope', '');
    expect(scope, 'подпись назначения').not.toBeNull();
    expect(joined(scope)).toContain('в проект');
    expect(joined(scope)).toContain('images');
    expect(sp.save).not.toHaveBeenCalled();
  });

  it('личный чат: «Личное» и images, выбранная версия, 0 чужих записей (c2)', async () => {
    stubRest({ state: mkState(mkThread({ file: null, lineage: [] })) });
    await mountEditor({ projectId: 'personal', sessionId: 'sp' });
    const scope = findNodeByAttr(body(), 'data-save-scope', '');
    expect(joined(scope)).toContain('Личное');
    expect(joined(scope)).toContain('images');
    await clickText(body(), 'Сохранить в Личное');
    await tick();
    expect(sp.saveCheck).toHaveBeenCalledTimes(1);
    expect(sp.saveCheck.mock.calls[0][0]).toBe('personal');
    expect(sp.saveCheck.mock.calls[0][1]).toMatchObject({ folder: 'images' });
    expect(sp.save).toHaveBeenCalledTimes(1);
    expect(sp.save.mock.calls[0][0]).toBe('personal');
    expect(sp.save.mock.calls[0][1]).toMatchObject({ folder: 'images', stepId: 's2', mode: 'as', threadId: 'th1', sessionId: 'sp' });
    // 0 чужих записей: все вызовы save — к области personal
    expect(sp.save.mock.calls.every(c => c[0] === 'personal')).toBe(true);
  });

  it('проект: выбранная версия сохраняется в проект, 0 чужих записей (c2)', async () => {
    stubRest();
    // Открыта версия v1 (не текущая): сохраняется именно она
    await mountEditor({ versionId: 'v1' });
    await clickText(body(), 'Сохранить в проект');
    await tick();
    expect(sp.save).toHaveBeenCalledTimes(1);
    expect(sp.save.mock.calls[0][0]).toBe('p1');
    expect(sp.save.mock.calls[0][1]).toMatchObject({
      stepId: 's1', sourcePath: 'images/hero.png', mode: 'next-version', threadId: 'th1', sessionId: 's1',
    });
    expect(sp.save.mock.calls.every(c => c[0] === 'p1')).toBe(true);
  });

  it('запрет правки: операции заблокированы с причиной, 0 запрещённых операций (c2)', async () => {
    stubRest({ state: mkState(mkThread({ pendingJobId: 'job-1', currentStepId: 's0' })) });
    sp.getJob.mockResolvedValue({
      jobId: 'job-1', projectId: 'p1', status: 'running', provider: 'fal', model: 'flux-kontext',
      variants: [], createdAt: '2026-12-01T00:00:00Z',
    });
    await mountEditor();
    await fireImageLoad();
    await tick();
    // Быстрое действие заблокировано с причиной
    const btn = clickableByText(body(), 'Убрать фон');
    expect(btn, 'кнопка действия есть').not.toBeNull();
    expect(reactProps(btn!)?.disabled, 'заблокирована').toBe(true);
    expect(reactProps(btn!)?.title).toBe('Идёт генерация');
    // Правка без ИИ тоже
    const rot = findNodeByAttr(body(), 'aria-label', 'Повернуть вправо');
    expect(rot).not.toBeNull();
    expect(reactProps(rot!)?.disabled).toBe(true);
    // 0 запрещённых операций
    expect(sp.startJob).not.toHaveBeenCalled();
    expect(sp.quote).not.toHaveBeenCalled();
    expect(nonDryTransforms()).toHaveLength(0);
  });

  it('персонаж недоступен: выбора нет и 0 запусков (c2)', async () => {
    stubRest({ characters: [] });
    await mountEditor({ startTool: 'faceSwap', versionId: 'v2' });
    await fireImageLoad();
    await tick();
    expect(findNodeByAttr(body(), 'role', 'radio'), 'плиток персонажей нет').toBeNull();
    expect(sp.startJob).not.toHaveBeenCalled();
    expect(sp.quote).not.toHaveBeenCalled();
  });
});

// ── c3: imageRace — конкурентность ──
describe('ImageMobile · imageRace: конкурентность', () => {
  it('два тапа → 1 запуск (замок по нити и действию, c3)', async () => {
    stubRest();
    await mountEditor();
    await tick();
    await tapDouble(clickableByText(body(), 'Убрать фон')!);
    expect(sp.quote).toHaveBeenCalledTimes(1);
    expect(sp.startJob).toHaveBeenCalledTimes(1);
  });

  it('поздний A после A→B не меняет B (сверка поколения, c3)', async () => {
    stubRest();
    const d = deferred<{ jobId: string }>();
    sp.startJob.mockReturnValue(d.promise);
    await mountEditor();
    await tick();
    await tap(clickableByText(body(), 'Убрать фон')!);
    await tick();
    expect(sp.startJob).toHaveBeenCalledTimes(1);
    // Человек переключился A→B, пока запуск в полёте
    await act(async () => { showEditorVersion('v1'); });
    await tick();
    await act(async () => { d.resolve({ jobId: 'job-x' }); });
    await tick();
    // Интерфейс B не тронут поздним A: окно открыто, показана версия 1
    expect(getEditor(), 'поздний запуск не закрыл окно B').not.toBeNull();
    expect(allText()).toContain('версия 1');
    expect(sp.startJob).toHaveBeenCalledTimes(1);
  });

  it('отказ: причина показана, пометки и ввод сохранены, без повтора (c3)', async () => {
    stubRest();
    setThreadMarks('th1', MARKS, null);
    sp.startJob.mockRejectedValue(new Error('Сервис отказал'));
    await mountEditor();
    // Картинка «загружается»: MarksLayer с пометкой-текстом на холсте виден
    await fireImageLoad();
    await tick();
    await tap(clickableByText(body(), 'Убрать фон')!);
    await tick();
    // Отказ показан причиной
    expect(toastMock.mock.calls.some(c => String(c[0]).includes('Генерация не запущена') && String(c[0]).includes('Сервис отказал'))).toBe(true);
    // Без повтора: ровно один запуск
    expect(sp.startJob).toHaveBeenCalledTimes(1);
    // Пометки и их текст сохранены, окно открыто
    expect(getThreadMarks('th1').marks).toHaveLength(2);
    expect(joined(findNodeByAttr(body(), 'data-marks-count', ''))).toContain('Пометки · 2');
    expect(allText()).toContain('лампа');
    expect(getEditor()).not.toBeNull();
  });

  it('нить забрали из стора: запоздалая правка не пишет (проверка области, c3)', async () => {
    stubRest();
    const d = deferred<{ stepId: string | null; width: number; height: number; bytes: number }>();
    sp.transform.mockReturnValue(d.promise);
    await mountEditor();
    await fireImageLoad();
    await tick();
    await tap(findNodeByAttr(body(), 'aria-label', 'Повернуть вправо')!);
    await tick();
    expect(nonDryTransforms()).toHaveLength(1);
    // Store-событие забрало нить (чат сменился/нить удалена)
    __applyThreads('s1', 'p1', { focus: null, revision: 9, threads: [] });
    await tick();
    await act(async () => { d.resolve({ stepId: 'step-x', width: 800, height: 600, bytes: 1 }); });
    await tick();
    // Запоздалый шаг не записан: 0 вызовов addStep
    expect(sp.addStep, 'запоздалая правка не пишет').not.toHaveBeenCalled();
  });
});