import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Запуск, цена, «Чем» и параметры действий картинки: тонкий слой над существующими котировкой и запуском.
// Окружение node: мок API включается ключом localStorage
const storage = new Map<string, string>([['cc-image-editor-mock', 'all']]);
const fakeStorage = (m: Map<string, string>) => ({
  getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); },
  removeItem: (k: string) => { m.delete(k); }, clear: () => m.clear(), key: () => null, length: 0,
}) as Storage;
vi.stubGlobal('localStorage', fakeStorage(storage));
vi.stubGlobal('sessionStorage', fakeStorage(new Map()));
const win = Object.assign(new EventTarget(), {
  setTimeout, clearTimeout, setInterval, clearInterval, innerWidth: 1440, innerHeight: 900,
  matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
});
vi.stubGlobal('window', win);

vi.mock('../marks', async orig => ({
  ...(await orig<typeof import('../marks')>()),
  exportMask: async () => new Blob(['mask']),
  exportAnnotated: async () => new Blob(['annotated']),
}));
vi.stubGlobal('Image', class { onload: (() => void) | null = null; onerror: (() => void) | null = null; set src(_v: string) { queueMicrotask(() => this.onload?.()); } });

const { imageEditorApi } = await import('../api');
const { __resetPrefs, getPrefs, prefsApi, setModeSettings } = await import('../thread/prefs');
const { __applyThreads, __resetThreadStore, setThreadMarks } = await import('../thread/threadStore');
const { __applyChatContext, __resetChatContextStore } = await import('../../../lib/chatContext/store');
const { threadsApi } = await import('../thread/threadsApi');
const { loadCatalog } = await import('../thread/catalog');
const { __resetExecutorCache } = await import('./executors');
const { imageKindApi } = await import('./kind');
import type { ChatContextDto } from '../../../lib/chatContext/types';
import type { ImageEditCatalog } from '../api';
import type { ImageThread, ImageThreadsState } from '../thread/threadsApi';

const P = 'p1';
const S = 's1';
const CTX = { projectId: P, sessionId: S, isMobile: false };
const thread = (patch: Partial<ImageThread> = {}): ImageThread => ({
  id: 't1', file: 'images/hero.png', lineage: [], draftFolder: null, stacks: [], currentStackId: null,
  currentStepId: null, settings: null, pendingJobId: null, createdAt: '2026-10-01T00:00:00Z', ...patch,
});
const state = (t: ImageThread): ImageThreadsState => ({ focus: t.id, revision: 1, threads: [t] });
const context = (revision: number): ChatContextDto => ({
  revision, refs: [],
  primary: { id: 'i1', kind: 'image', ref: { threadId: 't1' }, by: 'human', addedAt: '2026-10-01T00:00:00Z', label: 'hero.png', version: null, thumb: null, missing: false, role: null },
});

let started: { op?: unknown; contextRevision?: number; aspectRatio?: string; style?: string; threadId?: string; marks?: string; mask?: boolean; annotated?: boolean }[];
let quoted: { op: string; count: number; hasMask: boolean; hasAnnotations?: boolean; sessionId?: string | null; contextRevision?: number | null }[];

beforeEach(async () => {
  storage.clear();
  storage.set('cc-image-editor-mock', 'all');
  __resetThreadStore(); __resetPrefs(); __resetChatContextStore(); __resetExecutorCache();
  started = []; quoted = [];
  localStorage.setItem(`cc-image-prefs-migrated:${P}`, '1');
  vi.spyOn(prefsApi, 'get').mockResolvedValue({ provider: null, model: null, count: 2, matchSourceSize: true, characterSlug: null });
  vi.spyOn(threadsApi, 'subscribe').mockImplementation(() => () => {});
  vi.spyOn(prefsApi, 'subscribe').mockImplementation(() => () => {});
  vi.spyOn(prefsApi, 'put').mockImplementation(async (_p, v) => ({ ...getPrefs(P), ...v }));
  const api = imageEditorApi();
  const realQuote = api.quote.bind(api);
  vi.spyOn(api, 'quote').mockImplementation(async (p, req) => { quoted.push(req); return realQuote(p, req); });
  vi.spyOn(api, 'startJob').mockImplementation(async (_p, req) => {
    started.push({ contextRevision: req.contextRevision, aspectRatio: req.aspectRatio, style: req.style, threadId: req.threadId, marks: req.marks, mask: !!req.mask, annotated: !!req.annotated });
    return { jobId: 'j1' } as never;
  });
  vi.stubGlobal('fetch', vi.fn(async () => ({ blob: async () => new Blob([]) })));
  __applyThreads(S, P, state(thread()));
  __applyChatContext(S, context(7));
  await loadCatalog(P);
});
afterEach(() => { vi.restoreAllMocks(); });

describe('запуск действия картинки', () => {
  it('«Изменить»: ревизия контекста уходит и в котировку, и в запуск; в нить основного объекта', async () => {
    const h = await imageKindApi.launch!(CTX, { op: 'edit', text: 'добавь шляпу', params: { variants: 3 }, contextRevision: 7 });
    expect(h.id).toBe('j1');
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ contextRevision: 7, aspectRatio: undefined, threadId: 't1', marks: undefined, mask: false });
    expect(quoted).toHaveLength(1);
    expect(quoted[0]).toMatchObject({ op: 'edit', count: 3, sessionId: S, contextRevision: 7 });
  });

  it('«Нарисовать» у черновика: пропорции не уходят, число вариантов — из параметров', async () => {
    __applyThreads(S, P, { focus: 'd1', revision: 2, threads: [thread({ id: 'd1', file: null, draftFolder: '' })] });
    __applyChatContext(S, { ...context(9), primary: { ...context(9).primary!, ref: { threadId: 'd1' } } });
    await imageKindApi.launch!(CTX, { op: 'generate', text: 'маяк', params: { variants: 2 }, contextRevision: 9 });
    expect(started[0]).toMatchObject({ contextRevision: 9, aspectRatio: undefined, threadId: 'd1' });
    expect(quoted[0]).toMatchObject({ op: 'generate', count: 2 });
  });

  it('нить пропала (контекст сменился) — запуск отказывает, ничего не уходит', async () => {
    __applyChatContext(S, { ...context(10), primary: { ...context(10).primary!, ref: { threadId: 'нет' } } });
    await expect(imageKindApi.launch!(CTX, { op: 'edit', text: 'x', params: {}, contextRevision: 10 })).rejects.toThrow();
    expect(started).toHaveLength(0);
  });
});

const BRUSH = { type: 'mask', points: [[1, 1], [9, 9]], width: 4 } as const;
const ARROW = { type: 'arrow', x1: 1, y1: 1, x2: 9, y2: 9 } as const;
const SIZE = { w: 100, h: 100 };

describe('запуск чипа с отметками: маска и аннотации уходят в котировку и запуск', () => {
  it('кисть и стрелка: «Изменить» становится инпейнтом, котировка и запуск несут маску и аннотации, отметки уходят в задачу', async () => {
    setThreadMarks('t1', [BRUSH, ARROW], SIZE);
    await imageKindApi.launch!(CTX, { op: 'inpaint', text: 'убери', params: { variants: 1 }, contextRevision: 7 });
    expect(quoted[0]).toMatchObject({ op: 'inpaint', hasMask: true, hasAnnotations: true });
    expect(JSON.parse(started[0].marks!)).toHaveLength(2);
    expect(started[0]).toMatchObject({ mask: true, annotated: true });
  });

  it('только стрелка: маски нет, аннотации есть, операция — правка', async () => {
    setThreadMarks('t1', [ARROW], SIZE);
    await imageKindApi.launch!(CTX, { op: 'edit', text: 'сюда', params: { variants: 1 }, contextRevision: 7 });
    expect(quoted[0]).toMatchObject({ op: 'edit', hasMask: false, hasAnnotations: true });
    expect(JSON.parse(started[0].marks!)).toHaveLength(1);
    expect(started[0]).toMatchObject({ mask: false, annotated: true });
  });

  it('цена и запуск быстрой операции совпадают: стрелки «Увеличить» не нужны ни там, ни там', async () => {
    setThreadMarks('t1', [ARROW], SIZE);
    await imageKindApi.quote!(CTX, { op: 'upscale', text: '', params: {}, contextRevision: 7 });
    await imageKindApi.launch!(CTX, { op: 'upscale', text: '', params: {}, contextRevision: 7 });
    expect(quoted).toHaveLength(2);
    expect(quoted[0]).toMatchObject({ op: 'upscale', hasMask: false, hasAnnotations: false });
    expect(quoted[1]).toEqual(quoted[0]);
    expect(started[0].marks).toBeUndefined();
  });

  it('ключ цены меняется от отметок: priceSalt различает пустой холст, стрелку и кисть', () => {
    const salt = () => imageKindApi.priceSalt!(CTX, 'edit');
    const empty = salt();
    setThreadMarks('t1', [ARROW], SIZE);
    const arrow = salt();
    setThreadMarks('t1', [ARROW, BRUSH], SIZE);
    const both = salt();
    expect(new Set([empty, arrow, both]).size).toBe(3);
  });
});

describe('цена следует за «Чем»', () => {
  it('смена исполнителя меняет ключ цены (priceSalt) без единого символа текста', async () => {
    await loadCatalog(P);
    const salt = () => imageKindApi.priceSalt!(CTX, 'edit');
    const before = salt();
    const m = imageKindApi.executors!(CTX, 'edit')!;
    const other = m.rows.find(r => r.id !== 'auto' && !r.disabled && r.group !== 'auto');
    expect(other).toBeTruthy();
    m.onChange(other!.id);
    expect(salt()).not.toBe(before);
  });
});

describe('цена, «Чем» и параметры', () => {
  it('цена по op действия: подпись из котировки, ревизия в запросе', async () => {
    const q = await imageKindApi.quote!(CTX, { op: 'edit', text: 'x', params: { variants: 2 }, contextRevision: 7 });
    expect(q.price).toBeTruthy();
    expect(quoted[0]).toMatchObject({ op: 'edit', count: 2, sessionId: S, contextRevision: 7 });
  });

  it('«Чем»: строки под операцию выбранного действия, «Авто» выбран; модель не умеет — серая', () => {
    const m = imageKindApi.executors!(CTX, 'edit')!;
    expect(m.rows[0]).toMatchObject({ id: 'auto', group: 'auto' });
    expect(m.value).toBe('auto');
    // Тот же набор — одна и та же модель: хост зовёт на каждый рендер
    expect(imageKindApi.executors!(CTX, 'edit')).toBe(m);
    expect(imageKindApi.executors!(CTX, 'нет-такого')).toBeNull();
  });

  it('параметры: варианты у «Изменить» и «Дорисовать», у «Убрать фон» и «Увеличить» их нет; у «Нарисовать» только варианты', () => {
    expect(imageKindApi.params!(CTX, 'edit').map(p => p.kind)).toEqual(['variants']);
    expect(imageKindApi.params!(CTX, 'outpaint').map(p => p.kind)).toEqual(['variants']);
    expect(imageKindApi.params!(CTX, 'removeBg')).toEqual([]);
    expect(imageKindApi.params!(CTX, 'upscale')).toEqual([]);
    __applyThreads(S, P, { focus: 'd1', revision: 2, threads: [thread({ id: 'd1', file: null, draftFolder: '' })] });
    __applyChatContext(S, { ...context(9), primary: { ...context(9).primary!, ref: { threadId: 'd1' } } });
    const draw = imageKindApi.params!(CTX, 'draw');
    expect(draw.map(p => p.kind)).toEqual(['variants']);
  });

  it('действия: у нити с файлом — пять чипов; нить не найдена — действий нет (остаётся «Чат | Картинка»)', () => {
    const primary = context(7).primary!;
    expect(imageKindApi.actions(CTX, { primary, refs: [] }).map(a => a.id)).toEqual(['edit', 'removeBg', 'upscale', 'outpaint', 'mark']);
    expect(imageKindApi.actions(CTX, { primary: { ...primary, ref: { threadId: 'нет' } }, refs: [] })).toEqual([]);
  });
  it('Krea 2 Turbo: «Нарисовать» несёт параметр style — «Без стиля» и девять плашек; у других моделей его нет', () => {
    const draw = (model: string) => {
      setModeSettings(P, 'create', { provider: 'local', model });
      __applyThreads(S, P, { focus: 'd1', revision: 2, threads: [thread({ id: 'd1', file: null, draftFolder: '' })] });
      __applyChatContext(S, { ...context(9), primary: { ...context(9).primary!, ref: { threadId: 'd1' } } });
      return imageKindApi.params!(CTX, 'draw');
    };
    const style = draw('krea2-turbo').find(p => p.kind === 'style');
    expect(style).toMatchObject({ kind: 'style', value: '' });
    const options = style!.kind === 'style' ? style!.options : [];
    expect(options).toHaveLength(10);
    expect(options[0]).toEqual({ value: '', label: 'Без стиля' });
    expect(options.map(o => o.value).slice(1)).toEqual(['darkbrush', 'dotmatrix', 'kidsdrawing', 'neondrip', 'rainywindow', 'retroanime', 'softwatercolor', 'sunsetblur', 'vintagetarot']);
    expect(draw('moss-image').some(p => p.kind === 'style')).toBe(false);
  });

  it('запуск с params.style: стиль уходит в startJob; пустой — поля нет', async () => {
    __applyThreads(S, P, { focus: 'd1', revision: 2, threads: [thread({ id: 'd1', file: null, draftFolder: '' })] });
    __applyChatContext(S, { ...context(9), primary: { ...context(9).primary!, ref: { threadId: 'd1' } } });
    await imageKindApi.launch!(CTX, { op: 'generate', text: 'кот', params: { variants: 1, style: 'darkbrush' }, contextRevision: 9 });
    await imageKindApi.launch!(CTX, { op: 'generate', text: 'кот', params: { variants: 1, style: '' }, contextRevision: 9 });
    expect(started.map(x => x.style)).toEqual(['darkbrush', undefined]);
  });
});

describe('«Чем» в «Чате»: «Править» и «Создать»', () => {
  const draft = () => {
    __applyThreads(S, P, { focus: 'd1', revision: 2, threads: [thread({ id: 'd1', file: null, draftFolder: '' })] });
    __applyChatContext(S, { ...context(9), primary: { ...context(9).primary!, ref: { threadId: 'd1' } } });
  };
  const other = (rows: readonly { id: string; group: string; disabled?: boolean }[]) =>
    rows.find(r => r.id !== 'auto' && !r.disabled && r.group !== 'auto')!;

  it('картинка с файлом: два раздела — правка этой и новая; та же модель на повторный вызов', () => {
    const s = imageKindApi.chatExecutors!(CTX);
    expect(s.map(x => [x.chip, x.head])).toEqual([['Править', 'Править эту картинку'], ['Создать', 'Новая картинка']]);
    expect(s.every(x => x.value === 'auto')).toBe(true);
    expect(imageKindApi.chatExecutors!(CTX)).toBe(s);
  });

  it('черновик: правки нет — только «Создать»', () => {
    draft();
    expect(imageKindApi.chatExecutors!(CTX).map(x => x.chip)).toEqual(['Создать']);
  });

  it('нить не найдена — разделов нет, «Чема» в «Чате» не будет', () => {
    __applyChatContext(S, { ...context(10), primary: { ...context(10).primary!, ref: { threadId: 'нет' } } });
    expect(imageKindApi.chatExecutors!(CTX)).toEqual([]);
  });

  it('выбор в «Новая картинка» пишет «Создать» и не трогает «Править»', () => {
    const [, create] = imageKindApi.chatExecutors!(CTX);
    const pick = other(create.rows);
    create.onChange(pick.id);
    expect(`${getPrefs(P).create?.provider}|${getPrefs(P).create?.model}`).toBe(pick.id);
    expect(getPrefs(P).edit?.model ?? null).toBeNull();
    const [edit2, create2] = imageKindApi.chatExecutors!(CTX);
    expect(create2.value).toBe(pick.id);
    expect(edit2.value).toBe('auto');
  });

  it('выбор в «Править эту картинку» пишет «Править» и не трогает «Создать»', () => {
    const [edit] = imageKindApi.chatExecutors!(CTX);
    const pick = other(edit.rows);
    edit.onChange(pick.id);
    expect(`${getPrefs(P).edit?.provider}|${getPrefs(P).edit?.model}`).toBe(pick.id);
    expect(getPrefs(P).create?.model ?? null).toBeNull();
    const [edit2, create2] = imageKindApi.chatExecutors!(CTX);
    expect(edit2.value).toBe(pick.id);
    expect(create2.value).toBe('auto');
  });
});

// Смоук e2e волны (context-row.spec, imageRemote): мок отдаёт нить с settings: null и каталог
// без `default` ({ providers: [] }). До нормализации effectiveProvider читал catalog.default.provider
// и TypeError ронял весь экран чата через ErrorBoundary. Вертикаль обязана деградировать чипом.
describe('неполный каталог и нить без settings: деградация, а не падение', () => {
  const P2 = 'p2';
  const S2 = 's2';
  const CTX2 = { projectId: P2, sessionId: S2, isMobile: false };
  // Нить как в моке e2e: версия v2 без шагов (картинки нет — состояние черновика), settings: null
  const hero = (): ImageThread => thread({
    versions: [{ id: 'v2', number: 2, jobId: 'j1', variant: 1, baseVersionId: 'origin', baseStepId: null, steps: [], currentStepId: null, createdAt: '2026-10-03T10:00:00Z' }],
    currentVersionId: 'v2',
  });

  it('каталог без default: format — null, «Чем» — пустые строки, исключений нет', async () => {
    vi.spyOn(imageEditorApi(), 'catalog').mockResolvedValue({ providers: [] } as unknown as ImageEditCatalog);
    __applyThreads(S2, P2, { focus: 't1', revision: 1, threads: [hero()] });
    __applyChatContext(S2, context(1));
    await loadCatalog(P2);
    // Хост зовёт format с действием черновика («Нарисовать») на каждый рендер строки
    expect(() => imageKindApi.format!(CTX2, 'draw')).not.toThrow();
    expect(imageKindApi.format!(CTX2, 'draw')).toBeNull();
    const m = imageKindApi.executors!(CTX2, 'draw');
    expect(m?.rows).toEqual([]);
    expect(imageKindApi.chatExecutors!(CTX2).every(s => s.rows.length === 0)).toBe(true);
  });
});
