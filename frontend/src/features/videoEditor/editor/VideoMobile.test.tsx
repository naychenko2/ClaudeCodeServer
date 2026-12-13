// M2-W2V (фича b1bbcf43, stepRef M2-W2V): мобильный путь «Видео» на телефоне 360 —
// от кадров и сценария сцены до выбранной версии и фильма.
// Сценарии приёмки:
//   • c1: два кадра, сценарий, звук и параметры НЕ запускают съёмку; shootOnce по подтверждению
//     даёт 1 запуск; cancelJob — 1 отмену его id; voiceScale: озвучка и увеличение выбранной
//     версии по 1 вызову при допуске, исходная версия доступна;
//   • c2: два клипа меняются местами кнопками без жеста; подрезка, порядок, стык и музыка после
//     сохранения совпадают с заданными, передана текущая ревизия;
//   • c3: buildScope для личной и проектной областей: адрес сохранения виден, разрешённое
//     действие даёт 1 вызов в свою область, при запрете операции или отключённой сборке 0 вызовов;
//     смена области не подставляет проект;
//   • c4: videoRace: двойное нажатие → 1 запрос, поздний A не меняет B; отказ, конфликт и
//     повторное открытие → 0 автоматических повторов, текст сохранён; сбой чтения при кеша →
//     причина видна во вкладке, повтор перечитывает фильм (force, 1 запрос).
// Окружение — node + linkedom (как mobileBoard.test.tsx): ширина 360, мобильная ветка.
// Подмена транспорта: методы videoApi — счётчики-спайы; kit.request — маршрутизатор с логом
// (озвучка зовёт ручки «Звука» напрямую); fake-сервер фильма держит ревизию и отказывает 409
// на устаревшей.
//
// Мутации (в копии, scripts/mutation-copy.sh):
//   • убрать проверку поколения в filmApply (store/videoStore.ts) → красный «поздний A не меняет B»;
//   • убрать дубль-блокировку в filmBegin (if (_filmOps.has(k)) return null) → красный «двойное нажатие»;
//   • убрать сверку поколения из успешного ответа loadFilm → красные пробы видеоRace-чтения (store/videoStore.test.ts);
//   • убрать force из retry-таймера сбоя чтения → красный «повтор перечитывает фильм при кеша»;
//   • убрать баннер film.error из FilmTab → красный «причина видна во вкладке».

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { parseHTML } from 'linkedom';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body></body></html>');
// Ширина вьюпорта: 360 — телефонный портрет; useIsMobile/useIsMobileModal читают matchMedia
Object.assign(win, {
  matchMedia: (query: string) => {
    const m = /max-width:\s*(\d+)px/.exec(query);
    return {
      matches: m ? 360 <= Number(m[1]) : true,
      media: query,
      addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {},
    };
  },
  innerWidth: 360,
  innerHeight: 740,
  location: { origin: 'http://localhost:5000', href: 'http://localhost:5000/#/chat' },
});
// React решает навешивать ли слушателя «input» по isEventSupported: 'oninput' in document
(doc as unknown as { oninput?: unknown }).oninput = null;
// linkedom может не дать getBoundingClientRect — меню строки берёт его у кнопки-триггера
if (typeof (win.Element.prototype as { getBoundingClientRect?: unknown }).getBoundingClientRect !== 'function') {
  (win.Element.prototype as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect =
    () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) });
}
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('HTMLTextAreaElement', win.HTMLTextAreaElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Транспорт: kit.request — маршрутизатор с логом всех вызовов, тосты — счётчики
const m = vi.hoisted(() => ({
  request: vi.fn(),
  toast: vi.fn(),
  log: [] as { url: string; init?: { method?: string; body?: unknown } }[],
}));
vi.mock('aihome_shell/kit', async orig => {
  const kit = await orig<Record<string, unknown>>();
  return {
    ...kit,
    request: (...args: [string, { method?: string; body?: unknown }?]) => {
      m.log.push({ url: String(args[0]), ...(args[1] ? { init: args[1] } : {}) });
      return m.request(...args);
    },
    showToast: (...args: unknown[]) => { m.toast(...args); },
  };
});

import type { ReactNode } from 'react';

// react/react-dom импортируются ПОСЛЕ стабов (тот же порядок, что в mobileBoard.test.tsx)
const { act, createElement } = await import('react');
import type { Root } from 'react-dom/client';
const { createRoot } = await import('react-dom/client');
import type { FilmDocument, FilmPatchOp, FilmState } from '../api';
const { videoApi, ERR } = await import('../api');
const { CATALOG, FILM_PATH, PREFS, QUOTE, film, scene, threads, version } = await import('../mocks');
const {
  __resetVideoStore, __applyThreads, __setFilm, __setScopeData, getFilm, getThreadsState,
  patchFilm, loadFilm, getPendingAny,
} = await import('../store/videoStore');
const { __applyChatContext, __resetChatContextStore } = await import('../../../lib/chatContext/store');
const { __resetGenDrafts } = await import('../../../lib/genDrafts');
const { changeSettings, flushSettings, enhanceVersion, takeVersion, currentResolved } = await import('../scene/actions');
const { sceneOfPrimary } = await import('../context/state');
const { getChatContextState } = await import('aihome_shell/kit');
const { launchAction } = await import('../context/run');
const { voiceScene, soundOptions } = await import('../sound/sceneSound');
const { SceneEditor } = await import('./SceneEditor');
const { MontageEditor } = await import('./MontageEditor');
const { FilmTab } = await import('./montage/FilmTab');

const SID = 's1';
const PID = 'p1';
const PERSONAL_FILM = 'video/личное.film';

type Ctx = { projectId: string | null; sessionId: string | null; isMobile: boolean; onClose: () => void };

let root: Root | null = null;
function mount() {
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  root = createRoot(host as unknown as HTMLElement);
  return root;
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function render(node: ReactNode) {
  const r = mount();
  await act(async () => {
    r.render(node);
    for (let i = 0; i < 12; i++) await Promise.resolve();
  });
  return r;
}
function unmount() {
  act(() => { root?.unmount(); });
  root = null;
  doc.body.innerHTML = '';
}

// Элемент по тексту (кнопки, пункты меню, сегменты) в пределах scope
function byText(text: string, scope: ParentNode = doc): HTMLElement {
  const all = [...scope.querySelectorAll('button, [role="switch"], [role="menuitem"]')] as HTMLElement[];
  const hit = all.find(b => (b.textContent ?? '').includes(text));
  if (!hit) throw new Error(`нет элемента с текстом «${text}»`);
  return hit;
}
async function click(el: HTMLElement) {
  await act(async () => { el.click(); for (let i = 0; i < 8; i++) await Promise.resolve(); });
  await act(async () => { await sleep(0); });
}
// Ввод в controlled-поле: сеттер прототипа, а не el.value (value-tracker React)
async function typeIn(el: HTMLTextAreaElement, value: string) {
  const desc = Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, 'value');
  if (desc?.set) desc.set.call(el, value); else el.value = value;
  await act(async () => { el.dispatchEvent(new win.Event('input', { bubbles: true })); });
}

// ── Транспорт: счётчики videoApi ──

type Spy = ReturnType<typeof vi.fn>;

function stubs() {
  const out: Record<string, Spy> = {};
  const def = (k: string, impl: (...args: never[]) => unknown): Spy => {
    const spy = vi.spyOn(videoApi, k as never) as unknown as Spy;
    spy.mockImplementation(impl as never);
    out[k] = spy;
    return spy;
  };
  // По умолчанию: состояние чата — из стора; список фильмов пуст; фильм не прочитан (404)
  def('state', async () => ({ threads: getThreadsState(SID), catalog: CATALOG, prefs: PREFS }));
  def('films', async () => []);
  def('filmState', async () => { throw Object.assign(new Error('нет фильма'), { status: 404, body: { code: 'file_not_found' } }); });
  def('quote', async () => QUOTE);
  def('startJob', async () => ({ jobId: 'job-7' }));
  def('cancelJob', async () => ({}));
  def('enhance', async () => ({ jobId: 'jx', sourceVersionId: 'ver-2', scale: 2 }));
  def('enhanceQuote', async () => ({ versionId: 'ver-2', options: [{ scale: 2 as const, available: true, etaSeconds: 400 }] }));
  def('current', async () => getThreadsState(SID));
  def('settings', async (_s: string, _sid: string, _sc: string, st: unknown, rev: number) =>
    threads(rev + 1, [scene('sc1', { settings: st as never })], { sceneId: 'sc1' }));
  def('addScene', async () => getThreadsState(SID));
  def('focus', async () => getThreadsState(SID));
  def('putPrefs', async (_s: string, _sid: string | null, p: unknown) => p);
  def('patchFilm', async () => { throw new Error('patchFilm не задан тестом'); });
  def('buildFilm', async () => ({ state: 'running' as const, progress: 0.1 }));
  def('cancelBuild', async () => ({ state: 'cancelled' as const, progress: 0 }));
  def('save', async () => ({ path: 'video/утро/scene-01.mp4', framePaths: [], addedToFilm: false }));
  def('createFilm', async () => film());
  def('subscribe', () => () => {});
  return out;
}

// ── Fake-сервер фильма: ревизия и операции с семантикой FilmPatcher ──

function fakeFilmServer(state: FilmState) {
  let cur: FilmState = structuredClone(state);
  let n = 0;
  const calls: FilmPatchOp[][] = [];
  const revisions: string[] = [];
  const apply = (ops: FilmPatchOp[]) => {
    const d: FilmDocument = structuredClone(cur.document);
    for (const op of ops) {
      if (op.op === 'move') {
        const [moved] = d.items.splice(op.from, 1);
        d.items.splice(op.to, 0, moved);
      } else if (op.op === 'remove') {
        d.items.splice(op.index, 1);
        if (d.cuts.length > 0) d.cuts.splice(Math.min(op.index, d.cuts.length - 1), 1);
      } else if (op.op === 'cut') {
        d.cuts[op.index] = { type: op.cutType, sec: op.cutType === 'butt' ? 0 : (op.sec ?? 1) };
      } else if (op.op === 'trim') {
        d.items[op.index].trim = op.trim;
      } else if (op.op === 'music') {
        d.music = op.music ?? undefined;
      }
    }
    cur = { ...cur, document: d };
  };
  const impl = async (_scope: string, _sid: string, _path: string, patch: { expectedRevision: string; ops: FilmPatchOp[] }) => {
    calls.push(patch.ops);
    revisions.push(patch.expectedRevision);
    // Устаревшая ревизия — 409: если тест передал не текущую, правка не применяется
    if (patch.expectedRevision !== cur.revision) {
      throw Object.assign(new Error('конфликт ревизий'), { status: 409, body: { code: ERR.revisionConflict, state: structuredClone(cur) } });
    }
    apply(patch.ops);
    n += 1;
    cur = { ...cur, revision: `rev${n}` };
    return structuredClone(cur);
  };
  return { impl, calls, revisions, doc: () => cur.document, state: () => cur };
}

// ── Сиды ──

const scenePrimary = (sceneId: string) => ({
  id: `prim-${sceneId}`, kind: 'video-scene', ref: { sceneId }, by: 'human' as const, addedAt: '', label: 'Сцена',
  version: null, thumb: null, missing: false, role: null,
});
const filmPrimary = (filmPath: string) => ({
  id: 'prim-film', kind: 'video-film', ref: { filmPath }, by: 'human' as const, addedAt: '', label: filmPath.split('/').pop() ?? '',
  version: null, thumb: null, missing: false, role: null,
});

function seedScene(scopeKey: string, sid: string, withVersions = false) {
  const sc = scene('sc1', withVersions ? { versions: [version(1), version(2)], currentVersionId: 'ver-2' } : {});
  __applyThreads(sid, scopeKey, threads(3, [sc], { sceneId: 'sc1' }));
  __setScopeData(scopeKey, CATALOG, PREFS);
}

beforeEach(() => {
  __resetVideoStore();
  __resetChatContextStore();
  __resetGenDrafts();
  vi.restoreAllMocks();
  m.log.length = 0;
  m.toast.mockReset();
  m.request.mockReset();
  m.request.mockImplementation(async (url: string) => { throw new Error(`неожиданный запрос транспорта: ${url}`); });
});

afterEach(() => {
  unmount();
});

// ═══ c1: съёмка — только по явному подтверждению ═══

describe('c1 · VideoMobile: кадры, сценарий, звук и параметры без запуска', () => {
  it('правка сценария, звука и параметров в редакторе сцены не запускает съёмку', async () => {
    seedScene(PID, SID);
    __applyChatContext(SID, { revision: 3, primary: scenePrimary('sc1'), refs: [] });
    const s = stubs();
    await render(createElement(SceneEditor, { projectId: PID, sessionId: SID }));

    // Сценарий: правка текста уходит в настройки (PUT), съёмку не запускает
    const area = doc.querySelector('textarea') as HTMLTextAreaElement;
    expect(area).toBeTruthy();
    await typeIn(area, 'Камера объезжает причал и поднимается к маяку');
    await act(async () => { await sleep(650); });

    // Звук клипа: тумблер — та же цепочка настроек
    const sound = doc.querySelector('[role="switch"][aria-label="Звук клипа"]') as HTMLElement;
    expect(sound).toBeTruthy();
    await click(sound);

    // Параметры (число вариантов, длительность): changeSettings — тоже только правка сцены
    await act(async () => { changeSettings(PID, SID, { count: 3, durationSec: 5 }, false, 'sc1'); });
    await act(async () => { await sleep(650); });
    await act(async () => { await flushSettings(PID, SID); });

    // Съёмка не запускалась ни разу, котировка не запрошена
    expect(s.startJob).not.toHaveBeenCalled();
    expect(s.quote).not.toHaveBeenCalled();
    // Правки при этом ДОШЛИ до сервера: настройки сохраняются сами
    expect(s.settings.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('shootOnce: подтверждённый запуск — 1 котировка и 1 запуск; cancelJob — 1 отмена его id', async () => {
    seedScene(PID, SID);
    __applyChatContext(SID, { revision: 3, primary: scenePrimary('sc1'), refs: [] });
    const s = stubs();
    const ctx = { projectId: PID, sessionId: SID, isMobile: true };
    let handle!: { id: string; cancel: () => Promise<void> };
    await act(async () => {
      handle = await launchAction(ctx, { op: 'shoot', text: '', params: {}, contextRevision: 3 }) as never;
    });

    expect(s.quote).toHaveBeenCalledTimes(1);
    expect(s.startJob).toHaveBeenCalledTimes(1);
    const launch = s.startJob.mock.calls[0][2] as { quoteId: string; sceneId: string; contextRevision: number };
    expect(launch.quoteId).toBe('q-1');
    expect(launch.contextRevision).toBe(3);
    expect(handle.id).toBe('job-7');

    // Отмена хода — ровно один cancelJob с id запущенной задачи
    await act(async () => { await handle.cancel(); });
    expect(s.cancelJob).toHaveBeenCalledTimes(1);
    expect(s.cancelJob.mock.calls[0].slice(0, 3)).toEqual([PID, SID, 'job-7']);
  });

  it('voiceScale: озвучка и увеличение выбранной версии — по 1 вызову; исходная версия доступна', async () => {
    seedScene(PID, SID, true);
    const s = stubs();
    // Увеличение выбранной версии (currentVersionId = ver-2): 1 вызов enhance
    expect(await enhanceVersion(PID, SID, 'sc1', 'ver-2', 2)).toBe(true);
    expect(s.enhance).toHaveBeenCalledTimes(1);
    expect(s.enhance.mock.calls[0].slice(0, 4)).toEqual([PID, SID, 'sc1', 'ver-2']);

    // Отказ сервера (версия уже увеличена): вызов остался один, отказ обработан, повтора нет
    s.enhance.mockRejectedValueOnce(Object.assign(new Error('уже увеличена'), { status: 409 }));
    expect(await enhanceVersion(PID, SID, 'sc1', 'ver-2', 2)).toBe(false);
    expect(s.enhance).toHaveBeenCalledTimes(2);
    expect(m.toast).toHaveBeenCalledWith('уже увеличена', '', 'error');
    await act(async () => { await sleep(30); });
    expect(s.enhance).toHaveBeenCalledTimes(2);

    // Итог увеличения — НОВАЯ версия; исходная (ver-1) не тронута и доступна:
    // событие сервера с [ver-1, ver-2, ver-3×2], исходную можно выбрать текущей
    const enhanced = version(3, { versionId: 'ver-3', enhanceScale: 2, jobId: 'j-enh', width: 2560, height: 1440 });
    __applyThreads(SID, PID, threads(4, [scene('sc1', { versions: [version(1), version(2), enhanced], currentVersionId: 'ver-3' })], { sceneId: 'sc1' }));
    expect(getThreadsState(SID).scenes[0].versions.map(v => v.versionId)).toEqual(['ver-1', 'ver-2', 'ver-3']);
    expect(await takeVersion(PID, SID, 'sc1', 'ver-1')).toBe(true);
    expect(s.current).toHaveBeenCalledTimes(1);
    expect(s.current.mock.calls[0].slice(0, 4)).toEqual([PID, SID, 'sc1', 'ver-1']);

    // Озвучка выбранной версии: запуск в «Звуке» — 1 вызов /jobs с этой версией сцены
    m.request.mockImplementation(async (url: string, init?: { method?: string; body?: unknown }) => {
      if (url.endsWith('/threads') && init?.method !== 'POST') return { revision: 1, focus: null, threads: [] };
      if (url.endsWith('/threads') && init?.method === 'POST') return { revision: 2, focus: 'th-1', threads: [{ id: 'th-1' }] };
      if (url.endsWith('/quote')) return { quoteId: 'qa-1', price: { eta: 40 } };
      if (url.endsWith('/jobs')) return { jobId: 'vjob-1' };
      throw new Error(`неожиданный запрос транспорта: ${url}`);
    });
    const voiced = await voiceScene({ scope: PID, sessionId: SID, sceneId: 'sc1', versionId: 'ver-2', modelId: 'hunyuanvideo-foley-xl', durationSec: 8, prompt: '' });
    expect(voiced.jobId).toBe('vjob-1');
    const jobs = m.log.filter(c => c.url.endsWith('/jobs'));
    expect(jobs.length).toBe(1);
    const form = jobs[0].init?.body as FormData;
    expect(form.get('videoVersionId')).toBe('ver-2');
    expect(form.get('videoSceneId')).toBe('sc1');
    expect(form.get('pasteIntoScene')).toBe('true');

    // Без допуска озвучивать нечем: каталог без доступных локальных моделей пуст
    expect(soundOptions({ providers: [{ key: 'local', available: false, reason: 'ферма занята', models: [] }] } as never).models).toHaveLength(0);
  });
});

// ═══ c2: editFilm — порядок, подрезка, стык, музыка кнопками ═══

describe('c2 · VideoMobile: editFilm — клипы кнопками, правки под ревизией', () => {
  it('два клипа меняются местами кнопками без жеста; подрезка, порядок, стык и музыка совпадают с заданными', async () => {
    seedScene(PID, SID);
    const server = fakeFilmServer(film());
    __setFilm(SID, FILM_PATH, film());
    const s = stubs();
    s.patchFilm.mockImplementation(server.impl);

    const ctx: Ctx = { projectId: PID, sessionId: SID, isMobile: true, onClose: () => {} };
    await render(createElement(FilmTab, { ctx, path: FILM_PATH, editor: { workWith: () => {}, afterNewScene: () => {} } }));

    // На телефоне жеста нет: ручка перетаскивания не рисуется, порядок — только кнопками
    expect(doc.querySelector('[data-video-drag]')).toBeNull();

    // Строки фильма в исходном порядке
    const rowText = (i: number) => (doc.querySelector(`[data-video-film-row="${i}"]`)?.textContent ?? '');
    expect(rowText(0)).toContain('scene-01.mp4');
    expect(rowText(1)).toContain('scene-02.mp4');

    // Перестановка кнопками: меню строки 0 → «Позже»
    const menuBtn = doc.querySelector('[data-video-film-row="0"] [aria-label="Действия со сценой"]') as HTMLElement;
    await click(menuBtn);
    await click(byText('Позже'));
    // Порядок строк поменялся: два клипа — местами
    expect(rowText(0)).toContain('scene-02.mp4');
    expect(rowText(1)).toContain('scene-01.mp4');

    // Подрезка строки 0 (теперь scene-02): «+ 0,5 с» у начала → «Готово»
    const trimBtn = doc.querySelector('[data-video-film-row="0"] button[title="Подрезать"]') as HTMLElement;
    await click(trimBtn);
    const trim = doc.querySelector('[data-video-trim]') as HTMLElement;
    await click(trim.querySelector('button[title="Начало + 0,5 с"]') as HTMLElement);
    await click(byText('Готово', trim));

    // Стык между строками 0 и 1: «наплыв»
    const cutBox = doc.querySelector('[data-video-cut="0"]') as HTMLElement;
    const cutBtn = cutBox.querySelector('button') as HTMLElement;
    expect(cutBtn.textContent ?? '').toContain('встык');
    await click(cutBtn);
    await click(byText('наплыв', cutBox));

    // Музыка: затухание «2 с» (сегмент в блоке музыки, не в панели стыка)
    const music = doc.querySelector('[data-video-music]') as HTMLElement;
    await click(byText('2 с', music));

    // Финальный документ fake-сервера совпадает с заданным
    const d = server.doc();
    expect(d.items.map(i => i.file)).toEqual(['video/утро/scene-02.mp4', 'video/утро/scene-01.mp4', 'video/утро/scene-03.mp4']);
    expect(d.items[0].trim).toEqual([0.5, 8]);
    expect(d.cuts[0]).toEqual({ type: 'dissolve', sec: 1 });
    expect(d.music).toEqual({ file: 'music/утро.mp3', volume: 60, fadeOut: 2 });
    // Каждой правке передана ТЕКУЩАЯ ревизия: fake-сервер отказал бы 409 на устаревшей
    expect(server.revisions).toEqual(['9f2c', 'rev1', 'rev2', 'rev3']);
    expect(s.patchFilm).toHaveBeenCalledTimes(4);
    // Стор синхронен серверу; порядок строк и стыков в DOM — после перестановки
    expect(getFilm(SID, FILM_PATH).state?.revision).toBe('rev4');
    expect(rowText(0)).toContain('scene-02.mp4');
    expect((doc.querySelector('[data-video-cut="0"] button')?.textContent ?? '')).toContain('наплыв');
  });
});

// ═══ c3: buildScope — сборка в своей области ═══

describe('c3 · VideoMobile: buildScope — адрес сохранения и область вызова', () => {
  it('проектная область: адрес сохранения виден, «Собрать» — 1 вызов в свою область', async () => {
    seedScene(PID, SID);
    __setFilm(SID, FILM_PATH, film());
    __applyChatContext(SID, { revision: 3, primary: filmPrimary(FILM_PATH), refs: [] });
    const s = stubs();
    await render(createElement(MontageEditor, { projectId: PID, sessionId: SID }));

    // Адрес сохранения виден (подсказка вкладки «Фильм»)
    expect(doc.body.textContent ?? '').toContain(FILM_PATH);
    await click(byText('Собрать'));
    expect(s.buildFilm).toHaveBeenCalledTimes(1);
    expect(s.buildFilm.mock.calls[0][0]).toBe(PID);
    expect(s.buildFilm.mock.calls[0][2]).toBe(FILM_PATH);
  });

  it('личная область: 1 вызов в свою область, проект не подставляется', async () => {
    seedScene('personal', SID);
    __setFilm(SID, PERSONAL_FILM, film({ path: PERSONAL_FILM }));
    __applyChatContext(SID, { revision: 3, primary: filmPrimary(PERSONAL_FILM), refs: [] });
    const s = stubs();
    await render(createElement(MontageEditor, { projectId: null, sessionId: SID }));

    expect(doc.body.textContent ?? '').toContain(PERSONAL_FILM);
    await click(byText('Собрать'));
    expect(s.buildFilm).toHaveBeenCalledTimes(1);
    // Область personal, не id проекта: смена области не подставляет проект
    expect(s.buildFilm.mock.calls[0][0]).toBe('personal');
    expect(JSON.stringify(s.buildFilm.mock.calls)).not.toContain(PID);
  });

  it('запрет операции: личный чат без папки «Личного» — «Собрать» серая, 0 вызовов', async () => {
    seedScene('personal', SID);
    __applyChatContext(SID, { revision: 3, primary: filmPrimary(PERSONAL_FILM), refs: [] });
    const s = stubs(); // filmState по умолчанию отказывает 404 file_not_found
    await render(createElement(MontageEditor, { projectId: null, sessionId: SID }));
    // Даём загрузке фильма отказаться и прийти в состояние «не прочитался»
    await act(async () => { await sleep(20); });
    expect(doc.body.textContent ?? '').toContain('Фильм не прочитался');
    const build = byText('Собрать') as HTMLButtonElement;
    expect(build.disabled || build.getAttribute('aria-disabled') === 'true').toBe(true);
    expect(s.buildFilm).not.toHaveBeenCalled();
  });

  it('отключённая сборка: 503 dsp_unavailable — причина видна, кнопка серая, повтор — 0 вызовов', async () => {
    seedScene(PID, SID);
    __setFilm(SID, FILM_PATH, film());
    __applyChatContext(SID, { revision: 3, primary: filmPrimary(FILM_PATH), refs: [] });
    const s = stubs();
    s.buildFilm.mockRejectedValue(Object.assign(new Error('выключено'), { status: 503, body: { code: ERR.dspUnavailable } }));
    await render(createElement(MontageEditor, { projectId: PID, sessionId: SID }));
    await click(byText('Собрать'));
    expect(s.buildFilm).toHaveBeenCalledTimes(1);
    expect(doc.body.textContent ?? '').toContain('Сборка фильмов на этом сервере выключена');
    // Кнопка серая с причиной: новых вызовов нет
    const again = byText('Собрать') as HTMLButtonElement;
    expect(again.disabled || again.getAttribute('aria-disabled') === 'true').toBe(true);
    expect(s.buildFilm).toHaveBeenCalledTimes(1);
  });
});

// ═══ c4: videoRace — дубль, поколение, отказ, конфликт, повторное открытие ═══

describe('c4 · VideoMobile: videoRace', () => {
  it('двойное нажатие → 1 запрос: и правка фильма, и «Собрать»', async () => {
    __setFilm(SID, FILM_PATH, film());
    const s = stubs();
    let releasePatch: (v: FilmState) => void = () => {};
    const patchGate = new Promise<FilmState>(res => { releasePatch = res; });
    s.patchFilm.mockImplementation(() => patchGate);

    // Двойное нажатие одной и той же правки в полёте — второй вызов запроса не заводит.
    // Отвечаем сразу: без блокировки p2 висел бы на запросе и тест упал бы таймаутом,
    // а не честным счётчиком вызовов
    const ops: FilmPatchOp[] = [{ op: 'trim', index: 0, trim: [0.5, 8] }];
    const p1 = patchFilm(PID, SID, FILM_PATH, ops);
    const p2 = patchFilm(PID, SID, FILM_PATH, ops);
    releasePatch(film({ revision: 'revX' }));
    expect(await p2).toBe(true); // дубль: операция уже идёт
    expect(s.patchFilm).toHaveBeenCalledTimes(1);
    await p1;
    expect(getFilm(SID, FILM_PATH).state?.revision).toBe('revX');

    // Двойное нажатие «Собрать» в интерфейсе — 1 запрос сборки
    let releaseBuild: (v: { state: string; progress: number }) => void = () => {};
    const buildGate = new Promise<{ state: string; progress: number }>(res => { releaseBuild = res; });
    s.buildFilm.mockImplementation(() => buildGate);
    __applyChatContext(SID, { revision: 3, primary: filmPrimary(FILM_PATH), refs: [] });
    await render(createElement(MontageEditor, { projectId: PID, sessionId: SID }));
    await act(async () => { (byText('Собрать') as HTMLButtonElement).click(); });
    await act(async () => { (byText('Собрать') as HTMLButtonElement).click(); });
    expect(s.buildFilm).toHaveBeenCalledTimes(1);
    releaseBuild({ state: 'running', progress: 0.1 });
    await act(async () => { await sleep(10); });
  });

  it('поздний ответ A не меняет B: состояние — у свежей операции', async () => {
    __setFilm(SID, FILM_PATH, film());
    const s = stubs();
    let resolveA: (v: FilmState) => void = () => {};
    let resolveB: (v: FilmState) => void = () => {};
    s.patchFilm
      .mockImplementationOnce(() => new Promise(res => { resolveA = res; })) // A — медленная
      .mockImplementationOnce(() => new Promise(res => { resolveB = res; })); // B — быстрая

    // A в полёте; затем B (другая операция) — обе заведены, запрос ушли обе
    const pa = patchFilm(PID, SID, FILM_PATH, [{ op: 'trim', index: 0, trim: [1, 8] }]);
    const pb = patchFilm(PID, SID, FILM_PATH, [{ op: 'move', from: 0, to: 1 }]);
    // B отвечает первым и ложится в стор
    resolveB(film({ revision: 'revB' }));
    expect(await pb).toBe(true);
    expect(getFilm(SID, FILM_PATH).state?.revision).toBe('revB');
    // Поздний ответ A прежнего поколения приходит — состояние B не меняет
    resolveA(film({ revision: 'revA' }));
    expect(await pa).toBe(true);
    expect(getFilm(SID, FILM_PATH).state?.revision).toBe('revB');
    expect(s.patchFilm).toHaveBeenCalledTimes(2); // обе правки ушли, автоповторов нет
  });

  it('отказ и конфликт — 0 автоматических повторов, операция освобождается для повтора руками', async () => {
    __setFilm(SID, FILM_PATH, film());
    const s = stubs();
    // Сбой сети: 1 вызов, тост, автоповтора нет
    s.patchFilm.mockRejectedValueOnce(new Error('сеть отвалилась'));
    expect(await patchFilm(PID, SID, FILM_PATH, [{ op: 'trim', index: 0, trim: [0.5, 8] }])).toBe(false);
    expect(s.patchFilm).toHaveBeenCalledTimes(1);
    expect(m.toast).toHaveBeenCalledWith('сеть отвалилась', '', 'error');
    await act(async () => { await sleep(30); });
    expect(s.patchFilm).toHaveBeenCalledTimes(1);
    // Повтор руками возможен: операцию сбой освободил
    s.patchFilm.mockResolvedValueOnce(film({ revision: 'revR' }));
    expect(await patchFilm(PID, SID, FILM_PATH, [{ op: 'trim', index: 0, trim: [0.5, 8] }])).toBe(true);
    expect(s.patchFilm).toHaveBeenCalledTimes(2);

    // Конфликт ревизии: 1 вызов, свежий стейт из тела 409 показан, автоповтора нет
    s.patchFilm.mockRejectedValueOnce(Object.assign(new Error('конфликт'), { status: 409, body: { code: ERR.revisionConflict, state: film({ revision: 'fresh' }) } }));
    expect(await patchFilm(PID, SID, FILM_PATH, [{ op: 'music', music: { file: 'music/иной.mp3', volume: 50, fadeOut: 2 } }])).toBe(false);
    expect(s.patchFilm).toHaveBeenCalledTimes(3);
    expect(getFilm(SID, FILM_PATH).state?.revision).toBe('fresh');
    expect(m.toast).toHaveBeenCalledWith(expect.stringContaining('поменяли в другом месте'), '', 'info');
    await act(async () => { await sleep(30); });
    expect(s.patchFilm).toHaveBeenCalledTimes(3);
  });

  it('повторное открытие: 0 автоматических повторов, введённый текст сохранён', async () => {
    seedScene(PID, SID);
    __applyChatContext(SID, { revision: 3, primary: scenePrimary('sc1'), refs: [] });
    const s = stubs();
    // Правка сцены не проходит (сеть): черновик правки не теряется
    s.settings.mockRejectedValue(new Error('сеть отвалилась'));
    await render(createElement(SceneEditor, { projectId: PID, sessionId: SID }));
    const area = doc.querySelector('textarea') as HTMLTextAreaElement;
    await typeIn(area, 'Реплика у маяка: «Ветер с моря»');
    await act(async () => { await sleep(650); }); // дебаунс-отправка → отказ
    expect(s.settings).toHaveBeenCalled();
    // Черновик пережил отказ и остаётся стоящей правкой
    expect(getPendingAny(SID)?.patch.text).toBe('Реплика у маяка: «Ветер с моря»');

    // Повторное открытие: закрыли окно и открыли заново — черновик на месте.
    // Поле контрольное, а linkedom не воспроизводит запись value в DOM (даже при первом
    // маунте value пуст) — проверяем то, чем поле питается в проде: currentResolved
    // накладывает несохранённую правку поверх настроек сцены
    unmount();
    await render(createElement(SceneEditor, { projectId: PID, sessionId: SID }));
    expect(doc.querySelector('textarea')).toBeTruthy();
    expect(getPendingAny(SID)?.patch.text).toBe('Реплика у маяка: «Ветер с моря»');
    const scene = sceneOfPrimary(SID, getChatContextState(SID).primary);
    expect(scene?.sceneId).toBe('sc1');
    expect(currentResolved(SID, PID, scene).text).toBe('Реплика у маяка: «Ветер с моря»');
    // Автоматического повтора при открытии нет: число отправки настроек не выросло
    const before = s.settings.mock.calls.length;
    await act(async () => { await sleep(700); });
    expect(s.settings.mock.calls.length).toBe(before);
  });

  it('сбой чтения при кеша: причина видна во вкладке, повтор перечитывает фильм', async () => {
    seedScene(PID, SID);
    __setFilm(SID, FILM_PATH, film());
    const s = stubs();
    s.filmState.mockRejectedValue(Object.assign(new Error('сервер недоступен'), { status: 503 }));
    // Принудительное чтение (например, переподключение) упало: кеш пережил сбой
    await loadFilm(PID, SID, FILM_PATH, true);
    expect(getFilm(SID, FILM_PATH).state?.revision).toBe('9f2c');
    expect(getFilm(SID, FILM_PATH).error).toContain('сервер недоступен');
    const ctx: Ctx = { projectId: PID, sessionId: SID, isMobile: true, onClose: () => {} };
    await render(createElement(FilmTab, { ctx, path: FILM_PATH, editor: { workWith: () => {}, afterNewScene: () => {} } }));
    // Отказ при наличии кеша не тихий: вкладка показывает, что данные из кеша, и причину
    expect((doc.querySelector('[data-video-film-read-error]')?.textContent ?? '')).toContain('сервер недоступен');
    // Повтор по таймеру идёт с force — реальный запрос, а не ранний выход; успех снимает отказ
    s.filmState.mockResolvedValue(film({ revision: 'after-retry' }));
    await act(async () => { await sleep(2100); });
    expect(s.filmState).toHaveBeenCalledTimes(2);
    expect(getFilm(SID, FILM_PATH).state?.revision).toBe('after-retry');
    expect(doc.querySelector('[data-video-film-read-error]')).toBeNull();
  });
});