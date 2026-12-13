import { beforeEach, describe, expect, it, vi } from 'vitest';

// Окружение node — ни localStorage, ни window нет; мокаем минимально и копим события показа панели
const ls = new Map<string, string>();
(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: (k: string) => ls.get(k) ?? null,
  setItem: (k: string, v: string) => { ls.set(k, String(v)); },
  removeItem: (k: string) => { ls.delete(k); },
  clear: () => ls.clear(),
  key: () => null,
  length: 0,
} as Storage;
const dispatched: { type: string; detail: unknown }[] = [];
(globalThis as unknown as { window: Pick<Window, 'dispatchEvent'> }).window = {
  dispatchEvent: (e: Event) => { dispatched.push({ type: e.type, detail: (e as CustomEvent).detail }); return true; },
};

import { __resetGenPanelOpen, holdGenPanelOpen } from '../../../lib/genPanelOpen';
import { REVEAL_PANEL_EVENT } from '../../../lib/subsystems/registryCore';
import { videoApi, type FilmBuildStatus, type FilmState } from '../api';
import { CATALOG, film, FILM_PATH, PREFS, scene, threads } from '../mocks';
import { saveTargetFor } from '../film/model';
import { startSceneSave } from '../feed/SceneCard';
import { saveScene, selectFilmByHuman, selectSceneByHuman } from '../scene/actions';
import {
  __applyThreads, __resetVideoStore, __setFilm, buildFilm, cancelBuild, clearAgentFrame, ensureVideoThreads, getAgentFrames, getFailure, getFilm, getFocusedScene, getJobsOf, handleEvent, mutate,
  patchFilm, sceneDraftKey, loadFilm, jobFraction,
} from './videoStore';

const reveals = () => dispatched.filter(d => d.type === REVEAL_PANEL_EVENT).map(d => d.detail);
const changed = (revision: number, st = threads(revision, [scene('s1'), scene('s2')])) =>
  ({ type: 'video_thread_changed' as const, sessionId: 'c1', scopeKey: 'p1', revision, state: st });

beforeEach(() => {
  ls.clear();
  dispatched.length = 0;
  __resetVideoStore();
  __resetGenPanelOpen();
  vi.restoreAllMocks();
});

describe('стор «Видео»: события → состояние', () => {
  it('загрузка берёт сцены, каталог и префы и выбирает сцену серверного фокуса', async () => {
    vi.spyOn(videoApi, 'state').mockResolvedValue({ threads: threads(3, [scene('s1')], { sceneId: 's1' }), catalog: CATALOG, prefs: PREFS });
    await ensureVideoThreads('p1', 'c1');
    expect(getFocusedScene('c1')?.sceneId).toBe('s1');
  });

  it('старая ревизия события пропускается', () => {
    __applyThreads('c1', 'p1', threads(5, [scene('s1')], { sceneId: 's1' }));
    handleEvent(changed(4, threads(4, [scene('s1')], {})));
    expect(getFocusedScene('c1')?.sceneId).toBe('s1');
  });

  it('ход съёмки: progress копится, failed уносит задачу и оставляет отказ с соседом', () => {
    handleEvent({ type: 'video_edit_progress', sessionId: 'c1', scopeKey: 'p1', jobId: 'j1', sceneId: 's1', stage: 'queued', queuePosition: 2, variant: 1, count: 2, initiator: 'human' });
    expect(getJobsOf('c1', 's1')).toHaveLength(1);
    handleEvent({ type: 'video_edit_failed', sessionId: 'c1', scopeKey: 'p1', jobId: 'j1', sceneId: 's1', error: 'fal недоступен', initiator: 'human' });
    expect(getJobsOf('c1', 's1')).toHaveLength(0);
    expect(getFailure('c1', 's1')?.text).toBe('fal недоступен');
  });
});

describe('доля хода съёмки: Percent поставщика или оценка по времени', () => {
  const prog = (extra: Record<string, unknown>) =>
    handleEvent({ type: 'video_edit_progress', sessionId: 'c1', scopeKey: 'p1', jobId: 'j1', sceneId: 's1', stage: 'running', variant: 1, count: 1, initiator: 'human', ...extra } as never);
  const frac = (now = Date.now()) => jobFraction(getJobsOf('c1', 's1')[0], now);

  it('есть percent — показываем его, а не время; не откатывается назад в пределах варианта', () => {
    prog({ percent: 0.1 });
    expect(frac(Date.now() + 80_000)).toBeCloseTo(0.1);
    prog({ percent: 0.4 });
    expect(frac()).toBeCloseTo(0.4);
    prog({ percent: 0.8 });
    expect(frac()).toBeCloseTo(0.8);
    prog({ percent: 0.3 });
    expect(frac()).toBeCloseTo(0.8);
  });

  it('percent — доля варианта среди всех: второй вариант из двух с 0,5 даёт 0,75', () => {
    prog({ percent: 0.9, variant: 1, count: 2 });
    prog({ percent: 0.5, variant: 2, count: 2 });
    expect(frac()).toBeCloseTo(0.75);
  });

  it('нет percent — прежняя оценка по времени (запасные 90 с), потолок 95 %', () => {
    prog({});
    const t0 = getJobsOf('c1', 's1')[0].runStartedAt;
    expect(frac(t0 + 45_000)).toBeCloseTo(0.5);
    expect(frac(t0 + 900_000)).toBeCloseTo(0.95);
  });

  it('оценка по времени не откатывается, когда приходит меньший настоящий percent', () => {
    prog({});
    const t0 = getJobsOf('c1', 's1')[0].runStartedAt;
    const shown = jobFraction(getJobsOf('c1', 's1')[0], t0 + 45_000);
    vi.useFakeTimers({ now: t0 + 45_000 });
    try { prog({ percent: 0.1 }); } finally { vi.useRealTimers(); }
    expect(frac(t0 + 45_000)).toBeGreaterThanOrEqual(shown - 1e-9);
  });
});

describe('стадия upscaling: своя доля, свой отсчёт («Макс» local H3)', () => {
  const prog = (extra: Record<string, unknown>) =>
    handleEvent({ type: 'video_edit_progress', sessionId: 'c1', scopeKey: 'p1', jobId: 'j1', sceneId: 's1', stage: 'running', variant: 1, count: 1, initiator: 'human', ...extra } as never);
  const job = () => getJobsOf('c1', 's1')[0];

  it('во время съёмки приходит upscaleEtaSeconds, на увеличении — свои etaSeconds и percent', () => {
    prog({ etaSeconds: 330, upscaleEtaSeconds: 915, percent: 0.9 });
    expect(job().stage).toBe('running');
    expect(job().upscaleEtaSeconds).toBe(915);
    prog({ stage: 'upscaling', etaSeconds: 915, percent: 0.1 });
    expect(job().stage).toBe('upscaling');
    expect(job().etaSeconds).toBe(915);
    expect(jobFraction(job())).toBeCloseTo(0.1);
  });

  it('вход в увеличение начинает отсчёт заново: доля съёмки 90 % не тянется в полосу увеличения', () => {
    prog({ percent: 0.9 });
    expect(jobFraction(job())).toBeCloseTo(0.9);
    prog({ stage: 'upscaling', etaSeconds: 900 });
    const t0 = job().runStartedAt;
    expect(jobFraction(job(), t0 + 90_000)).toBeCloseTo(0.1);
  });
});

describe('стадия upscaling при нескольких вариантах', () => {
  it('count=2, percent=0,5 на увеличении — доля 0,5, а не 0,25 «среди вариантов»', () => {
    handleEvent({ type: 'video_edit_progress', sessionId: 'c1', scopeKey: 'p1', jobId: 'j1', sceneId: 's1', stage: 'upscaling', variant: 1, count: 2, percent: 0.5, initiator: 'human' } as never);
    expect(jobFraction(getJobsOf('c1', 's1')[0])).toBeCloseTo(0.5);
  });
});

describe('клик по карточке: панель следует за выбором с явной вкладкой', () => {
  it('открытая панель переключается на «Сцену» с ключом элемента', async () => {
    __applyThreads('c1', 'p1', threads(1, [scene('s1'), scene('s2')], { sceneId: 's1' }));
    vi.spyOn(videoApi, 'focus').mockResolvedValue(threads(2, [scene('s1'), scene('s2')], { sceneId: 's2' }));
    holdGenPanelOpen('chatContext', 'column');
    await selectSceneByHuman('p1', 'c1', 's2');
    expect(reveals()).toEqual([{ key: 'chatContext', tab: 'scene', sessionId: 'c1', target: sceneDraftKey('s2') }]);
  });

  it('закрытая панель не открывается — выбор просто запомнен', async () => {
    __applyThreads('c1', 'p1', threads(1, [scene('s1'), scene('s2')], { sceneId: 's1' }));
    vi.spyOn(videoApi, 'focus').mockResolvedValue(threads(2, [scene('s1'), scene('s2')], { sceneId: 's2' }));
    await selectSceneByHuman('p1', 'c1', 's2');
    expect(reveals()).toEqual([]);
    expect(getFocusedScene('c1')?.sceneId).toBe('s2');
  });

  it('строка «Фильм собран» уводит на вкладку «Фильм»', async () => {
    __applyThreads('c1', 'p1', threads(1, [scene('s1')], {}));
    vi.spyOn(videoApi, 'focus').mockResolvedValue(threads(2, [scene('s1')], { filmPath: FILM_PATH }));
    holdGenPanelOpen('chatContext', 'column');
    await selectFilmByHuman('p1', 'c1', FILM_PATH);
    expect(reveals()).toEqual([{ key: 'chatContext', tab: 'film', sessionId: 'c1', target: FILM_PATH }]);
  });
});

describe('фильм: событие без sessionId', () => {
  it('сервер шлёт scopeKey + path — состояние применяется без перезагрузки', () => {
    __applyThreads('c1', 'p1', threads(1, [scene('s1')]));
    __setFilm('c1', FILM_PATH, film());
    const building = film({ build: { state: 'waiting', progress: 0 } });
    handleEvent({ type: 'video_film_changed', scopeKey: 'p1', path: FILM_PATH, state: building } as never);
    expect(getFilm('c1', FILM_PATH).state?.build?.state).toBe('waiting');
    handleEvent({ type: 'video_film_changed', scopeKey: 'p1', path: FILM_PATH, state: film({ build: { state: 'running', progress: 0.4 } }) } as never);
    expect(getFilm('c1', FILM_PATH).state?.build?.progress).toBe(0.4);
  });

  it('фильм чужой области событием не трогается', () => {
    __applyThreads('c1', 'p1', threads(1, [scene('s1')]));
    __setFilm('c1', FILM_PATH, film());
    handleEvent({ type: 'video_film_changed', scopeKey: 'other', path: FILM_PATH, state: film({ revision: 'zz' }) } as never);
    expect(getFilm('c1', FILM_PATH).state?.revision).toBe('9f2c');
  });
});

describe('фильм: правка под ревизией', () => {
  it('409 revision_conflict — фильм перечитан и показан свежим', async () => {
    __setFilm('c1', FILM_PATH, film());
    const fresh = film({ revision: 'aa11' });
    vi.spyOn(videoApi, 'patchFilm').mockRejectedValue(Object.assign(new Error('конфликт'), { status: 409, body: { code: 'revision_conflict' } }));
    vi.spyOn(videoApi, 'filmState').mockResolvedValue(fresh);
    expect(await patchFilm('p1', 'c1', FILM_PATH, [{ op: 'move', from: 0, to: 1 }])).toBe(false);
    expect(getFilm('c1', FILM_PATH).state?.revision).toBe('aa11');
  });

  it('правка уходит с ревизией, ответ ложится в стор', async () => {
    __setFilm('c1', FILM_PATH, film());
    const spy = vi.spyOn(videoApi, 'patchFilm').mockResolvedValue(film({ revision: 'bb22' }));
    expect(await patchFilm('p1', 'c1', FILM_PATH, [{ op: 'cut', index: 1, cutType: 'fade', sec: 2 }])).toBe(true);
    expect(spy.mock.calls[0][3]).toEqual({ expectedRevision: '9f2c', ops: [{ op: 'cut', index: 1, cutType: 'fade', sec: 2 }] });
    expect(getFilm('c1', FILM_PATH).state?.revision).toBe('bb22');
  });
});

describe('B2: «Сохранить сцену» и «В фильм →» — открытый фильм старше папки сцены', () => {
  it('фильм открыт — уходит его полный путь, папка сцены игнорируется', () => {
    expect(saveTargetFor(FILM_PATH, scene('s1', { folder: '' }))).toEqual({ filmPath: FILM_PATH });
    expect(saveTargetFor(FILM_PATH, scene('s1', { folder: 'video/старая' }))).toEqual({ filmPath: FILM_PATH });
  });

  it('нет фильма: папка сцены, иначе null — тогда человека спрашивают, в какой фильм', () => {
    expect(saveTargetFor(null, scene('s1', { folder: 'video/утро' }))).toEqual({ folder: 'video/утро' });
    expect(saveTargetFor(null, scene('s1', { folder: '' }))).toBeNull();
  });

  it('saveScene отдаёт серверу путь открытого фильма (filmPath) без folder', async () => {
    const spy = vi.spyOn(videoApi, 'save').mockResolvedValue({ path: 'video/утро/scene-01.mp4', framePaths: [], addedToFilm: true });
    await saveScene('p1', 'c1', scene('s1', { folder: '' }), 'ver-1', saveTargetFor(FILM_PATH, scene('s1', { folder: '' })));
    expect(spy.mock.calls[0][3]).toEqual({ versionId: 'ver-1', filmPath: FILM_PATH });
  });
});

describe('B2: место вызова — карточка сцены', () => {
  const saved = { path: 'video/утро/scene-01.mp4', framePaths: [], addedToFilm: true };

  it('открыт фильм — в запрос уходит filmPath, а не папка сцены', async () => {
    __applyThreads('c1', 'p1', threads(1, [scene('s1', { folder: 'video/старая' })], { sceneId: 's1', filmPath: FILM_PATH }));
    const spy = vi.spyOn(videoApi, 'save').mockResolvedValue(saved);
    vi.spyOn(videoApi, 'films').mockResolvedValue([]);
    expect(startSceneSave('p1', 'c1', scene('s1', { folder: 'video/старая' }), 'ver-1', 'save')).toBe(true);
    await vi.waitFor(() => expect(spy).toHaveBeenCalled());
    expect(spy.mock.calls[0][3]).toEqual({ versionId: 'ver-1', filmPath: FILM_PATH });
  });

  it('фильм не открыт — папка сцены; нет и её — запрос не уходит, человека спросят', async () => {
    __applyThreads('c1', 'p1', threads(1, [scene('s1')], { sceneId: 's1' }));
    const spy = vi.spyOn(videoApi, 'save').mockResolvedValue(saved);
    vi.spyOn(videoApi, 'films').mockResolvedValue([]);
    expect(startSceneSave('p1', 'c1', scene('s1', { folder: 'video/утро' }), 'ver-1', 'save')).toBe(true);
    await vi.waitFor(() => expect(spy).toHaveBeenCalled());
    expect(spy.mock.calls[0][3]).toEqual({ versionId: 'ver-1', folder: 'video/утро' });
    expect(startSceneSave('p1', 'c1', scene('s1', { folder: '' }), 'ver-1', 'save')).toBe(false);
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe('Ф2-6/Ф2-7: личный чат — «Сохранить сцену» и фильмы «Личного»', () => {
  const saved = { path: 'video/scene-01.mp4', framePaths: [], addedToFilm: false };

  it('нет открытого фильма и папки — плоский клип без folder/filmPath, спрашивать нечего', async () => {
    __applyThreads('c1', 'personal', threads(1, [scene('s1')], { sceneId: 's1' }));
    const spy = vi.spyOn(videoApi, 'save').mockResolvedValue(saved);
    expect(startSceneSave('personal', 'c1', scene('s1', { folder: '' }), 'ver-1', 'save')).toBe(true);
    await vi.waitFor(() => expect(spy).toHaveBeenCalled());
    expect(spy.mock.calls[0][0]).toBe('personal');
    expect(spy.mock.calls[0][3]).toEqual({ versionId: 'ver-1' });
  });

  it('«В фильм →» без фильма — человека спросят (список фильмов «Личного»)', () => {
    __applyThreads('c1', 'personal', threads(1, [scene('s1')], { sceneId: 's1' }));
    const spy = vi.spyOn(videoApi, 'save').mockResolvedValue(saved);
    expect(startSceneSave('personal', 'c1', scene('s1', { folder: '' }), 'ver-1', 'film')).toBe(false);
    expect(spy).not.toHaveBeenCalled();
  });

  it('открыт фильм «Личного» — уходит filmPath', async () => {
    __applyThreads('c1', 'personal', threads(1, [scene('s1')], { sceneId: 's1', filmPath: FILM_PATH }));
    const spy = vi.spyOn(videoApi, 'save').mockResolvedValue({ ...saved, addedToFilm: true });
    vi.spyOn(videoApi, 'films').mockResolvedValue([]);
    expect(startSceneSave('personal', 'c1', scene('s1', { folder: '' }), 'ver-1', 'save')).toBe(true);
    await vi.waitFor(() => expect(spy).toHaveBeenCalled());
    expect(spy.mock.calls[0][3]).toEqual({ versionId: 'ver-1', filmPath: FILM_PATH });
  });

  it('список фильмов и состояние фильма личной области грузятся с сервера, а не отсекаются', async () => {
    const films = vi.spyOn(videoApi, 'films').mockResolvedValue([]);
    const state = vi.spyOn(videoApi, 'filmState').mockResolvedValue(film());
    await loadFilm('personal', 'c1', FILM_PATH);
    expect(state).toHaveBeenCalledWith('personal', 'c1', FILM_PATH);
    expect(getFilm('c1', FILM_PATH).state).not.toBeNull();
    const { loadFilmList } = await import('./videoStore');
    await loadFilmList('personal', 'c1');
    expect(films).toHaveBeenCalledWith('personal', 'c1');
  });
});

describe('B21: кадр, поставленный агентом, — метка «✦ Claude»', () => {
  const withFrame = (path: string) => scene('s1', { settings: { ...scene('s1').settings, frameA: { kind: 'file', path } } });
  it('событие без своей мутации, сменившее кадр, ставит метку; человек её снимает', () => {
    __applyThreads('c1', 'p1', threads(1, [withFrame('a.png')], { sceneId: 's1' }));
    handleEvent(changed(2, threads(2, [withFrame('b.png')], { sceneId: 's1' })));
    expect(getAgentFrames('c1', 's1')?.has('A')).toBe(true);
    clearAgentFrame('c1', 's1', 'A');
    expect(getAgentFrames('c1', 's1')?.has('A')).toBe(false);
  });
  it('эхо своей мутации метку не ставит', async () => {
    __applyThreads('c1', 'p1', threads(1, [withFrame('a.png')], { sceneId: 's1' }));
    vi.spyOn(videoApi, 'settings').mockImplementation(async () => {
      handleEvent(changed(2, threads(2, [withFrame('b.png')], { sceneId: 's1' })));
      return threads(3, [withFrame('b.png')], { sceneId: 's1' });
    });
    await mutate('p1', 'c1', rev => videoApi.settings('p1', 'c1', 's1', withFrame('b.png').settings, rev));
    expect(getAgentFrames('c1', 's1')).toBeNull();
  });
  describe('initiator версии, на которую кадр перешёл', () => {
    const img = (versionId: string, initiator?: 'human' | 'agent') =>
      scene('s1', { settings: { ...scene('s1').settings, frameA: { kind: 'image', threadId: 't1', versionId, follow: true, ...(initiator ? { initiator } : {}) } } });
    const run = (initiator?: 'human' | 'agent') => {
      __applyThreads('c1', 'p1', threads(1, [img('v1')], { sceneId: 's1' }));
      handleEvent(changed(2, threads(2, [img('v2', initiator)], { sceneId: 's1' })));
      return getAgentFrames('c1', 's1')?.has('A') ?? false;
    };
    it('human — правка человека в «Картинках», метки нет', () => expect(run('human')).toBe(false));
    it('agent — метка есть', () => expect(run('agent')).toBe(true));
    it('undefined — прежняя эвристика, метка есть', () => expect(run(undefined)).toBe(true));
  });
});

describe('загрузка фильма: отказ не крутится в цикле', () => {
  it('4xx не повторяется, пока нет явной пересинхронизации; причина остаётся в записи', async () => {
    const spy = vi.spyOn(videoApi, 'filmState').mockRejectedValue(Object.assign(new Error('Фильм — файл .film в папке video/<фильм>/'), { status: 400 }));
    for (let i = 0; i < 20; i++) await loadFilm('p1', 'c1', 'video/Тест.film');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(getFilm('c1', 'video/Тест.film').error).toContain('.film');
    await loadFilm('p1', 'c1', 'video/Тест.film', true);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('сбой сети повторяется с нарастающей паузой, а не на каждый вызов', async () => {
    vi.useFakeTimers();
    try {
      const spy = vi.spyOn(videoApi, 'filmState').mockRejectedValue(new TypeError('fetch failed'));
      for (let i = 0; i < 20; i++) await loadFilm('p1', 'c1', 'video/Тест.film');
      expect(spy).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2100);
      expect(spy).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(2100);
      expect(spy).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(2000);
      expect(spy).toHaveBeenCalledTimes(3);
    } finally {
      __resetVideoStore();
      vi.useRealTimers();
    }
  });
});

// Блокеры ревью 3725a8fe: запоздалое чтение не затирает состояние, записанное за время чтения,
// и сбой чтения не откатывает применённую правку. Трассы — без перестановок ответов
describe('videoRace: чтение фильма и правки за время его полёта', () => {
  // Чтение висит в полёте: тест сам «отвечает» ему (или «роняет» ошибкой) в нужной точке
  const heldRead = () => {
    let respond!: (v: FilmState) => void;
    vi.spyOn(videoApi, 'filmState').mockImplementation(() => new Promise<FilmState>(res => { respond = res; }));
    return (v: FilmState) => respond(v);
  };

  it('событие агента за время чтения: поздний ответ не затирает применённое событие', async () => {
    __applyThreads('c1', 'p1', threads(1, [scene('s1')]));
    __setFilm('c1', FILM_PATH, film());
    const respond = heldRead();
    const p = loadFilm('p1', 'c1', FILM_PATH, true); // принудительное чтение, например при переподключении
    // Агент поправил фильм: событие пришло за время чтения и уже применено
    handleEvent({ type: 'video_film_changed', scopeKey: 'p1', path: FILM_PATH, state: film({ revision: 'agent' }) } as never);
    expect(getFilm('c1', FILM_PATH).state?.revision).toBe('agent');
    // Ответ приходит поздно и несёт состояние, снятое на старте чтения
    respond(film({ revision: 'stale' }));
    await p;
    expect(getFilm('c1', FILM_PATH).state?.revision).toBe('agent');
  });

  it('правка за время чтения: ответ чтения не затирает применённую правку', async () => {
    __setFilm('c1', FILM_PATH, film());
    const respond = heldRead();
    vi.spyOn(videoApi, 'patchFilm').mockResolvedValue(film({ revision: 'patched' }));
    const p = loadFilm('p1', 'c1', FILM_PATH, true);
    expect(await patchFilm('p1', 'c1', FILM_PATH, [{ op: 'trim', index: 0, trim: [1, 8] }])).toBe(true);
    expect(getFilm('c1', FILM_PATH).state?.revision).toBe('patched');
    respond(film({ revision: 'stale' }));
    await p;
    expect(getFilm('c1', FILM_PATH).state?.revision).toBe('patched');
  });

  it('чтение, начатое в полёте правки, не затирает ответ правки: поколение поднимает запись', async () => {
    __setFilm('c1', FILM_PATH, film());
    const respond = heldRead();
    let resolvePatch!: (v: FilmState) => void;
    vi.spyOn(videoApi, 'patchFilm').mockImplementation(() => new Promise<FilmState>(res => { resolvePatch = res; }));
    const pp = patchFilm('p1', 'c1', FILM_PATH, [{ op: 'trim', index: 0, trim: [1, 8] }]);
    // Чтение заведено ПОСЛЕ начала правки (хост перерисовал вкладку): снимок уже с её поколением
    const p = loadFilm('p1', 'c1', FILM_PATH, true);
    // Правка отвечает раньше чтения и ложится в стор
    resolvePatch(film({ revision: 'patched' }));
    expect(await pp).toBe(true);
    respond(film({ revision: 'stale' }));
    await p;
    expect(getFilm('c1', FILM_PATH).state?.revision).toBe('patched');
  });

  // Финал-д, пункт 2 (вердикт bf75cd86): асимметрия поколения в ветке 409. Запоздалый
  // конфликт со старым снимком не пишет в стор и не поднимает поколение: filmTouch
  // поднял бы поколение выше успешного ответа более новой правки B — и тот был бы
  // отбракован filmApply. Мутация «игнорировать проверку» (fresh=true вместо результата
  // filmApply) краснит этот сценарий: стор оседает в снимке конфликт-ответа
  it('запоздалый 409 со старым снимком: не затирает состояние и не отбрасывает ответ нового поколения', async () => {
    __setFilm('c1', FILM_PATH, film());
    let rejectA!: (e: unknown) => void;
    let resolveB!: (v: FilmState) => void;
    vi.spyOn(videoApi, 'patchFilm')
      .mockImplementationOnce(() => new Promise<FilmState>((_res, rej) => { rejectA = rej; }))
      .mockImplementationOnce(() => new Promise<FilmState>(res => { resolveB = res; }));
    // Две разные правки в полёте: A (старшее поколение) и B (новее)
    const pA = patchFilm('p1', 'c1', FILM_PATH, [{ op: 'trim', index: 0, trim: [1, 8] }]);
    const pB = patchFilm('p1', 'c1', FILM_PATH, [{ op: 'move', from: 0, to: 1 }]);
    // A получает запоздалый 409: конфликт несёт снимок сервера на момент обработки
    rejectA(Object.assign(new Error('конфликт'), { status: 409, body: { code: 'revision_conflict', state: film({ revision: 'stale-snapshot' }) } }));
    expect(await pA).toBe(false);
    // Проба: устаревший конфликт не записался — стор остаётся доредакционном
    expect(getFilm('c1', FILM_PATH).state?.revision).toBe('9f2c');
    // B (новее поколение) отвечает следом: его результат должен лечь в стор, а не быть отброшен
    resolveB(film({ revision: 'patched-B' }));
    expect(await pB).toBe(true);
    expect(getFilm('c1', FILM_PATH).state?.revision).toBe('patched-B');
  });

  it('сбой чтения не пишет устаревшее состояние поверх правки, применённой за время чтения', async () => {
    __applyThreads('c1', 'p1', threads(1, [scene('s1')]));
    __setFilm('c1', FILM_PATH, film());
    let failRead!: (e: unknown) => void;
    vi.spyOn(videoApi, 'filmState').mockImplementation(() => new Promise<FilmState>((_res, rej) => { failRead = rej; }));
    vi.spyOn(videoApi, 'patchFilm').mockResolvedValue(film({ revision: 'R1' }));
    const p = loadFilm('p1', 'c1', FILM_PATH, true); // трасса ревью: кеш R0 → переподключение → принудительное чтение
    // За время чтения правка применена (R1 в сторе)
    expect(await patchFilm('p1', 'c1', FILM_PATH, [{ op: 'trim', index: 0, trim: [1, 8] }])).toBe(true);
    // Чтение падает: устаревший R0 из начала чтения не должен лечь в стор
    failRead(Object.assign(new Error('сеть отвалилась'), { status: 503 }));
    await p;
    expect(getFilm('c1', FILM_PATH).state?.revision).toBe('R1');
    // Отказ зафиксирован с причиной — он виден потребителям
    expect(getFilm('c1', FILM_PATH).error).toContain('сеть отвалилась');
  });

  it('повтор сбоя сети перечитывает фильм при наличии кеша: таймер шлёт реальный запрос', async () => {
    vi.useFakeTimers();
    try {
      __setFilm('c1', FILM_PATH, film());
      const spy = vi.spyOn(videoApi, 'filmState')
        .mockRejectedValueOnce(new TypeError('fetch failed'))
        .mockResolvedValue(film({ revision: 'after-retry' }));
      await loadFilm('p1', 'c1', FILM_PATH, true); // принудительное чтение (например, переподключение) падает
      expect(spy).toHaveBeenCalledTimes(1);
      expect(getFilm('c1', FILM_PATH).error).toContain('fetch failed');
      expect(getFilm('c1', FILM_PATH).state?.revision).toBe('9f2c'); // кеш пережил сбой
      await vi.advanceTimersByTimeAsync(2100);
      // Без force повтор обрывался бы ранним выходом «state есть — не читаем» — и запроса не было бы
      expect(spy).toHaveBeenCalledTimes(2);
      expect(getFilm('c1', FILM_PATH).state?.revision).toBe('after-retry');
      expect(getFilm('c1', FILM_PATH).error).toBeNull();
    } finally {
      __resetVideoStore();
      vi.useRealTimers();
    }
  });

  it('поздний ответ сборки прежнего поколения не затирает свежее событие build-статуса', async () => {
    __applyThreads('c1', 'p1', threads(1, [scene('s1')]));
    __setFilm('c1', FILM_PATH, film());
    let resolveBuild!: (v: FilmBuildStatus) => void;
    vi.spyOn(videoApi, 'buildFilm').mockImplementation(() => new Promise<FilmBuildStatus>(res => { resolveBuild = res; }));
    const pb = buildFilm('p1', 'c1', FILM_PATH);
    // За время сборки приходит событие с более свежим статусом сборки
    handleEvent({ type: 'video_film_changed', scopeKey: 'p1', path: FILM_PATH, state: film({ build: { state: 'running', progress: 0.5 } }) } as never);
    expect(getFilm('c1', FILM_PATH).state?.build?.progress).toBe(0.5);
    // Поздний ответ сборки прежнего поколения
    resolveBuild({ state: 'running', progress: 0.1 });
    expect(await pb).toEqual({ ok: true, code: null, text: '' });
    // Статус сборки не откатывается запоздалым ответом
    expect(getFilm('c1', FILM_PATH).state?.build?.progress).toBe(0.5);
  });

  it('отмена сборки в полёте чтения: поздний ответ не возвращает старый прогресс и не затирает статус отмены', async () => {
    __setFilm('c1', FILM_PATH, film({ build: { state: 'running', progress: 0.4 } }));
    const respond = heldRead();
    const p = loadFilm('p1', 'c1', FILM_PATH, true); // force-чтение в полёте (например, после retry-таймера)
    // Человек жмёт отмену сборки, пока чтение ещё не ответило
    vi.spyOn(videoApi, 'cancelBuild').mockResolvedValue({ state: 'cancelled', progress: 0.4 });
    await cancelBuild('p1', 'c1', FILM_PATH);
    expect(getFilm('c1', FILM_PATH).state?.build?.state).toBe('cancelled');
    // Поздний ответ чтения приходит со старым снимком и старым прогрессом
    respond(film({ revision: 'stale', build: { state: 'running', progress: 0.4 } }));
    await p;
    // Статус отмены остаётся, старый прогресс сборки не возвращается
    expect(getFilm('c1', FILM_PATH).state?.build?.state).toBe('cancelled');
    expect(getFilm('c1', FILM_PATH).state?.revision).toBe('9f2c');
  });
});
