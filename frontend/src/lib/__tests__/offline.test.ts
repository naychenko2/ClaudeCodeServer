import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Мокаем IndexedDB-обёртку целиком: офлайн-пути этого файла работают с ней через
// idbGet/idbSet/idbDelete (idbDelete нужен и классу содержимого файлов — снимает
// противоположную пометку)
const { idbGet, idbSet, idbDelete } = vi.hoisted(() => ({
  idbGet: vi.fn(),
  idbSet: vi.fn(),
  idbDelete: vi.fn(),
}));
vi.mock('../idb', () => ({ idbGet, idbSet, idbDelete }));

// Простая замена Web Storage
function storageStub(init: Record<string, string> = {}) {
  const m = new Map(Object.entries(init));
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => { m.set(k, v); },
    removeItem: (k: string) => { m.delete(k); },
  };
}

// Ответ fetch с телом-JSON
function jsonResponse(data: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: `HTTP ${status}`,
    // Форма реального Response: request() читает заголовок ETag на каждом успешном GET
    headers: { get: () => null },
    json: async () => data,
    text: async () => JSON.stringify(data),
  };
}

// Ответ /api/health — NoContent, как реальный HealthController
function healthResponse(status = 204) {
  return { ok: status >= 200 && status < 300, status, statusText: `HTTP ${status}`, json: async () => ({}), text: async () => '' };
}

let offline: typeof import('../offline');
let fetchMock: ReturnType<typeof vi.fn>;
let dispatched: string[];

beforeEach(async () => {
  // Состояние offline.ts (флаг _online) — модульное, поэтому свежий импорт на каждый тест
  vi.resetModules();
  vi.useFakeTimers();
  idbGet.mockReset();
  idbSet.mockReset();
  idbSet.mockResolvedValue('key');
  idbDelete.mockReset();
  idbDelete.mockResolvedValue(undefined);

  fetchMock = vi.fn();
  dispatched = [];
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('navigator', { onLine: true });
  vi.stubGlobal('window', {
    addEventListener: vi.fn(),
    dispatchEvent: (e: Event) => { dispatched.push(e.type); return true; },
  });
  vi.stubGlobal('localStorage', storageStub({ cc_token: 'tok', cc_user_id: 'u1' }));
  vi.stubGlobal('sessionStorage', storageStub());

  offline = await import('../offline');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('request: network-first', () => {
  it('успешный GET возвращает данные и кладёт их в IDB-кэш', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ items: [1, 2] }));

    const data = await offline.request<{ items: number[] }>('/projects');

    expect(data).toEqual({ items: [1, 2] });
    expect(fetchMock).toHaveBeenCalledWith('/api/projects', expect.objectContaining({
      headers: expect.objectContaining({ Authorization: 'Bearer tok' }),
    }));
    // Запись в кэш идёт в фоне: ответ сети её не ждёт — дожидаемся сами
    await offline.flushPassiveWrites();
    expect(idbSet).toHaveBeenCalledWith('offline:u1:/projects', expect.objectContaining({ data: { items: [1, 2] } }));
    expect(offline.isOnline()).toBe(true);
  });

  it('GET при сетевой ошибке отдаёт данные из кэша и уходит в offline', async () => {
    fetchMock.mockRejectedValue(new TypeError('failed to fetch'));
    idbGet.mockResolvedValue({ data: { cached: true }, savedAt: 1 });

    const data = await offline.request('/projects');

    expect(data).toEqual({ cached: true });
    expect(idbGet).toHaveBeenCalledWith('offline:u1:/projects');
    // Сеть молчит и на запросе, и на подтверждающем пинге → офлайн
    expect(offline.isOnline()).toBe(false);
  });

  it('GET при сетевой ошибке без кэша → OfflineError', async () => {
    fetchMock.mockRejectedValue(new TypeError('failed to fetch'));
    idbGet.mockResolvedValue(undefined);

    await expect(offline.request('/projects')).rejects.toThrowError(offline.OfflineError);
    await expect(offline.request('/projects')).rejects.toThrow('Нет сохранённых данных');
  });

  it('204 → undefined, пустое тело не парсится как JSON', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 204, statusText: 'No Content', json: async () => ({}), text: async () => '' });
    await expect(offline.request('/tasks/1', { method: 'DELETE' })).resolves.toBeUndefined();
  });
});

describe('request: etagRef (K8 — ETag успешного ответа вызывающему)', () => {
  it('сервер прислал ETag — sink заполнен', async () => {
    fetchMock.mockResolvedValue({
      ...jsonResponse({ content: 'текст' }),
      headers: { get: (k: string) => (k === 'ETag' ? '"deadbeef"' : null) },
    });

    const sink: { etag?: string } = {};
    const data = await offline.request<{ content: string }>('/projects/p1/files/content?path=a.md', { etagRef: sink });

    expect(data.content).toBe('текст');
    expect(sink.etag).toBe('"deadbeef"');
  });

  it('без заголовка ETag (бинарник, документ, сверх потолка) — sink пустой', async () => {
    fetchMock.mockResolvedValue({
      ...jsonResponse({ content: null, isBinary: true }),
      headers: { get: () => null },
    });

    const sink: { etag?: string } = {};
    await offline.request('/projects/p1/files/content?path=v.mp4', { etagRef: sink });
    expect(sink.etag).toBeUndefined();
  });

  it('на ошибке sink не заполняется: заголовок и так в error.responseHeaders', async () => {
    fetchMock.mockResolvedValue({
      ...jsonResponse({ code: 'file_changed' }, 409),
      headers: { get: (k: string) => (k === 'ETag' ? '"e"' : null) },
    });

    const sink: { etag?: string } = {};
    await expect(offline.request('/x', { method: 'PUT', body: '{}', etagRef: sink }))
      .rejects.toMatchObject({ status: 409 });
    expect(sink.etag).toBeUndefined();
  });

  it('etagRef не уходит в init fetch (лишним полем запроса)', async () => {
    fetchMock.mockResolvedValue({ ...jsonResponse({ ok: true }), headers: { get: () => null } });
    await offline.request('/projects/p1/files', { etagRef: {} });
    const init = fetchMock.mock.calls[0][1] as Record<string, unknown>;
    expect(init).not.toHaveProperty('etagRef');
  });
});

describe('request: onBytes', () => {
  it('онлайн GET с onBytes — колбэк получает ровно длину тела ответа', async () => {
    const body = { items: [1, 2] };
    const text = JSON.stringify(body);
    fetchMock.mockResolvedValue(jsonResponse(body));
    const onBytes = vi.fn();

    const data = await offline.request<{ items: number[] }>('/projects', { onBytes });

    expect(data).toEqual(body);
    expect(onBytes).toHaveBeenCalledTimes(1);
    // Мера та же, что идёт в кэш: длина текста ответа, второй меры нет
    expect(onBytes).toHaveBeenCalledWith(text.length);
    // …и то же число лежит в bytes записи кэша — оценка вызывающего и учёт кэша сходятся
    await offline.flushPassiveWrites();
    expect(idbSet).toHaveBeenCalledWith('offline:u1:/projects', expect.objectContaining({ bytes: text.length }));
  });

  it('сетевой обрыв + запись кэша с bytes — данные из кэша, колбэк получает вес записи', async () => {
    fetchMock.mockRejectedValue(new TypeError('failed to fetch'));
    idbGet.mockResolvedValue({ data: { cached: true }, savedAt: 1, bytes: 1234 });
    const onBytes = vi.fn();

    const data = await offline.request<{ cached: boolean }>('/projects', { onBytes });

    expect(data).toEqual({ cached: true });
    expect(onBytes).toHaveBeenCalledWith(1234);
  });

  it('onBytes — поле слоя offline: в fetch не уходит', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ items: [1, 2] }));
    const onBytes = vi.fn();

    const data = await offline.request<{ items: number[] }>('/projects', { onBytes });

    expect(data).toEqual({ items: [1, 2] });
    // Колбэк потребляет сам слой: в опции fetch его быть не должно — лишний ключ
    // на сетевой стороне нарушает контракт (objectContaining его не увидел бы)
    expect(fetchMock).toHaveBeenCalledWith('/api/projects', expect.not.objectContaining({ onBytes: expect.anything() }));
  });

  it('запись кэша без bytes — веса нет: колбэк не зовётся, данные отдаются', async () => {
    fetchMock.mockRejectedValue(new TypeError('failed to fetch'));
    // Запись, написанная до появления поля bytes: веса у неё нет
    idbGet.mockResolvedValue({ data: { cached: true }, savedAt: 1 });
    const onBytes = vi.fn();

    const data = await offline.request<{ cached: boolean }>('/projects', { onBytes });

    // Данные из кэша отдаются как обычно, но вызывающий веса не получает:
    // undefined в бюджете лент S2b стал бы NaN
    expect(data).toEqual({ cached: true });
    expect(onBytes).not.toHaveBeenCalled();
  });
});

describe('request: потолок веса по-чатовой записи (F3-S4b)', () => {
  // Полные истории чата бывают по несколько МБ: такая запись одна исчерпала бы весь
  // бюджет по-чатового класса, а её чтение при загрузке снапшота раздувает вкладку.
  // Тяжелее CHAT_CLASS_MAX_BYTES — в кэш не пишется вовсе.

  const chatUrl = '/chats/c1';
  const chatKey = 'offlinechat:u1:c1:/chats/c1';

  it('запись тяжелее CHAT_CLASS_MAX_BYTES не пишется; офлайн-чтение — miss', async () => {
    const body = { blob: 'x'.repeat(offline.CHAT_CLASS_MAX_BYTES) };
    const text = JSON.stringify(body);
    expect(text.length).toBeGreaterThan(offline.CHAT_CLASS_MAX_BYTES);
    fetchMock.mockResolvedValue(jsonResponse(body));

    const data = await offline.request<typeof body>(chatUrl, { chatScope: 'c1' });

    // Сетевой ответ отдаётся как обычно — пропуск касается только записи в кэш
    expect(data).toEqual(body);
    expect(idbSet).not.toHaveBeenCalled();

    // Офлайн-чтение той же истории — miss: в кэше её нет
    fetchMock.mockRejectedValue(new TypeError('failed to fetch'));
    await expect(offline.request(chatUrl, { chatScope: 'c1' })).rejects.toThrowError(offline.OfflineError);
  });

  it('ответ тяжелее потолка удаляет прежнюю запись под тем же ключом; офлайн-чтение — miss', async () => {
    // Чат вырос за потолок: новый ответ в кэш не пишется, но и прежняя запись (раньше
    // влезала в стор) больше не отвечает текущему запросу — её удаляем, иначе офлайн
    // отдавал бы старую ленту вместо miss. Стор — фейковое хранилище: мок idbGet
    // отражает прежнюю запись, иначе дефект не ловится.
    const store = new Map<string, { data: unknown; savedAt: number; bytes?: number }>();
    store.set(chatKey, { data: { d: 'old' }, savedAt: 1, bytes: 2_500_000 });
    idbGet.mockImplementation((k: string) => Promise.resolve(store.get(k)));
    idbSet.mockImplementation((k: string, v: unknown) => { store.set(k, v as { data: unknown; savedAt: number; bytes?: number }); return Promise.resolve(k); });
    idbDelete.mockImplementation((k: string) => { store.delete(k); return Promise.resolve(undefined); });

    const body = { blob: 'x'.repeat(offline.CHAT_CLASS_MAX_BYTES) };
    expect(JSON.stringify(body).length).toBeGreaterThan(offline.CHAT_CLASS_MAX_BYTES);
    fetchMock.mockResolvedValue(jsonResponse(body));

    const data = await offline.request<typeof body>(chatUrl, { chatScope: 'c1' });

    // Сетевой ответ отдаётся как обычно; новая запись не пишется…
    expect(data).toEqual(body);
    const written = idbSet.mock.calls.find(c => c[0] === chatKey);
    expect(written).toBeUndefined();
    // …а прежняя — удалена из стора
    expect(idbDelete).toHaveBeenCalledWith(chatKey);
    expect(store.has(chatKey)).toBe(false);

    // Офлайн-чтение той же истории — miss, а не старая лента
    fetchMock.mockRejectedValue(new TypeError('failed to fetch'));
    await expect(offline.request(chatUrl, { chatScope: 'c1' })).rejects.toThrowError(offline.OfflineError);
  });

  it('запись ровно на пороге и легче — пишется', async () => {
    // Граница открыта «тяжелее — не пишем»: ровно на пороге — пишем. Длина текста ответа
    // подобрана ровно до CHAT_CLASS_MAX_BYTES (обёртка {"d":"…"} известной длины).
    const payload = 'x'.repeat(offline.CHAT_CLASS_MAX_BYTES - JSON.stringify({ d: '' }).length);
    const body = { d: payload };
    expect(JSON.stringify(body).length).toBe(offline.CHAT_CLASS_MAX_BYTES);
    fetchMock.mockResolvedValue(jsonResponse(body));

    await offline.request<typeof body>(chatUrl, { chatScope: 'c1' });

    const atLimit = idbSet.mock.calls.find(c => c[0] === chatKey);
    expect(atLimit).toBeDefined();
    expect((atLimit![1] as { bytes?: number }).bytes).toBe(offline.CHAT_CLASS_MAX_BYTES);

    // Легче порога — обычный путь класса, запись на месте
    idbSet.mockClear();
    fetchMock.mockResolvedValue(jsonResponse({ d: 'light' }));
    await offline.request('/chats/c2/history', { chatScope: 'c2' });
    expect(idbSet).toHaveBeenCalledWith('offlinechat:u1:c2:/chats/c2/history', expect.objectContaining({ data: { d: 'light' } }));
  });

  it('вес ответа неизвестен (у тела нет меры) — запись пишется как раньше', async () => {
    // Единственный путь request() сообщает длину текста ответа; «вес неизвестен» — это
    // bytes === undefined в passiveWrite. Достичимо только когда у тела нет .length:
    // тело-число (JSON от него валиден, меры у него нет). Отсутствие меры — не тяжесть:
    // guard такую запись пропускает в стор как раньше.
    fetchMock.mockResolvedValue({
      ok: true, status: 200, statusText: 'OK',
      json: async () => 1, text: async () => 12345 as unknown as string, headers: { get: () => null },
    });

    await offline.request<number>(chatUrl, { chatScope: 'c1' });

    const written = idbSet.mock.calls.find(c => c[0] === chatKey);
    expect(written).toBeDefined();
    expect((written![1] as { bytes?: number }).bytes).toBeUndefined();
  });
});

describe('request: мутации офлайн', () => {
  it('мутация в офлайне отклоняется OfflineError без похода в сеть', async () => {
    offline.setOnline(false);

    await expect(offline.request('/projects', { method: 'POST', body: '{}' }))
      .rejects.toThrowError(offline.OfflineError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('мутация при сетевой ошибке → OfflineError, IDB-fallback не используется', async () => {
    fetchMock.mockRejectedValue(new TypeError('failed to fetch'));

    await expect(offline.request('/projects', { method: 'PUT', body: '{}' }))
      .rejects.toThrowError(offline.OfflineError);
    expect(idbGet).not.toHaveBeenCalled();
    expect(offline.isOnline()).toBe(false);
  });
});

describe('request: свой таймаут', () => {
  // fetch, который висит до отмены и реджектит по abort — как настоящий
  function hangUntilAbort() {
    return (_url: string, init: RequestInit) => new Promise<never>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    });
  }

  it('явный timeoutMs → RequestTimeoutError, связь не трогается', async () => {
    fetchMock.mockImplementation(hangUntilAbort());

    const promise = offline.request('/sessions/s1/prompt/p1/analyze', {
      method: 'POST', body: '{}', timeoutMs: 180_000,
    });
    // Ожидание вешаем ДО прокрутки таймеров: иначе реджект остаётся без обработчика
    const assertion = expect(promise).rejects.toThrowError(offline.RequestTimeoutError);
    await vi.advanceTimersByTimeAsync(180_000);
    await assertion;

    // Долгий ход модели — не улика против связи: приложение остаётся онлайн
    expect(offline.isOnline()).toBe(true);
  });

  it('дефолтный таймаут → прежнее поведение: OfflineError и уход в офлайн', async () => {
    fetchMock.mockImplementation(hangUntilAbort());

    const promise = offline.request('/projects', { method: 'POST', body: '{}' });
    const assertion = expect(promise).rejects.toThrowError(offline.OfflineError);
    await vi.advanceTimersByTimeAsync(30_000);
    // Подтверждающий пинг тоже висит до своего abort'а (PING_TIMEOUT_MS=3с) — сервер молчит
    await vi.advanceTimersByTimeAsync(3_000);
    await assertion;

    // 30-сек дефолтный таймаут без явного timeoutMs — зависший запрос это пропажа связи
    expect(offline.isOnline()).toBe(false);
  });
});

// --- Signal вызывающего: «Остановить» должен реально обрывать запрос (W5-F2b, вердикт W5-R-F2) ---
// Раньше внутренний контроллер таймаута перетирал переданный signal: отмена «Остановить»
// и смена fid доходили только до компонента, а fetch висел до своего таймаута.
describe('request: signal вызывающего', () => {
  // fetch, который висит до любой отмены и реджектит по abort — как настоящий
  function hangUntilAnyAbort() {
    return (_url: string, init: RequestInit) => new Promise<never>((_resolve, reject) => {
      if (init.signal?.aborted) { reject(new DOMException('Aborted', 'AbortError')); return; }
      init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    });
  }

  it('abort() вызывающего обрывает запрос AbortError, связь не трогается', async () => {
    fetchMock.mockImplementation(hangUntilAnyAbort());
    const ac = new AbortController();

    const promise = offline.request('/tasks/features/f1/summary', { method: 'POST', body: '{}', signal: ac.signal });
    ac.abort();
    await expect(promise).rejects.toThrow('Aborted');

    // Отмена человека — не сетевой сбой: приложение остаётся онлайн
    expect(offline.isOnline()).toBe(true);
  });

  it('signal вызывающего не глушит внутренний таймаут: timeoutMs по-прежнему срабатывает', async () => {
    fetchMock.mockImplementation(hangUntilAnyAbort());
    const ac = new AbortController();

    const promise = offline.request('/tasks/features/f1/summary', {
      method: 'POST', body: '{}', signal: ac.signal, timeoutMs: 180_000,
    });
    const assertion = expect(promise).rejects.toThrowError(offline.RequestTimeoutError);
    await vi.advanceTimersByTimeAsync(180_000);
    await assertion;
  });

  it('уже отменённый signal — сразу AbortError, без ожидания таймаута', async () => {
    fetchMock.mockImplementation(hangUntilAnyAbort());
    const ac = new AbortController();
    ac.abort();

    await expect(offline.request('/tasks/features/f1/summary', { method: 'POST', body: '{}', signal: ac.signal }))
      .rejects.toThrow('Aborted');
    expect(offline.isOnline()).toBe(true);
  });

  it('отмена судится по имени, не по типу: Error-подобный AbortError — тоже отмена', async () => {
    // Контракт по имени, как у потребителя (featurePage.ts:105 судит по e.name === 'AbortError'):
    // в ряде окружений abort приходит Error с именем 'AbortError', а не DOMException.
    fetchMock.mockImplementation((_url: string, init: RequestInit) => new Promise<never>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        reject(err);
      });
    }));

    // Наш таймаут, обрывающий fetch такой ошибкой, должен трактоваться как таймаут
    // (RequestTimeoutError), а не уходить в сырую ошибку или офлайн.
    const promise = offline.request('/tasks/features/f1/summary', { method: 'POST', body: '{}', timeoutMs: 180_000 });
    const assertion = expect(promise).rejects.toThrowError(offline.RequestTimeoutError);
    await vi.advanceTimersByTimeAsync(180_000);
    await assertion;
    expect(offline.isOnline()).toBe(true);
  });

  it('слушатель на signal вызывающего снимается: на долгоживущем signal не остаётся записи', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ ok: true }));
    // Сигнал, который переживает запрос: тот же signal передают в следующий вызов.
    // Считаем не вызовы add/remove, а состояние реестра слушателей: Map по типу,
    // и после каждого запроса запись 'abort' должна быть удалена по ключу.
    const handlers = new Map<string, () => void>();
    const longLivedSignal = {
      aborted: false,
      addEventListener: (type: string, handler: () => void) => { handlers.set(type, handler); },
      removeEventListener: (type: string, handler: () => void) => {
        if (handlers.get(type) === handler) handlers.delete(type);
      },
    } as unknown as AbortSignal;

    for (let i = 0; i < 3; i++) {
      await offline.request('/tasks/features/f1', { signal: longLivedSignal });
      // Каждый слушатель снят в finally: на сигнале не остаётся ни одного
      expect(handlers.has('abort')).toBe(false);
    }
    expect(handlers.size).toBe(0);
  });

  it('отмена вызывающим Error-подобным AbortError (не DOMException) возвращается как есть', async () => {
    // Ветка «отмена вызывающим» (offline.ts:477) закрыта name-контрактом: отмена,
    // пришедшая не как DOMException, тоже опознаётся по имени и не трактуется как пропажа связи.
    fetchMock.mockImplementation((_url: string, init: RequestInit) => new Promise<never>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        reject(err);
      });
    }));
    const ac = new AbortController();

    const promise = offline.request('/tasks/features/f1/summary', { method: 'POST', body: '{}', signal: ac.signal });
    ac.abort();

    const err = await promise.catch((e: unknown) => e);
    expect((err as Error).name).toBe('AbortError');
    // Намеренная отмена — не сетевой сбой: состояние не трогаем, OfflineError нет
    expect(offline.isOnline()).toBe(true);
  });

  it('isAbortError судит по имени без instanceof: объект с name="AbortError" — отмена', async () => {
    // Потребитель (featurePage.ts:105) судит по e.name === 'AbortError'; слой не должен
    // быть строже. Наш таймаут, обрывающий fetch объектом не-Error с именем 'AbortError',
    // обязан дать RequestTimeoutError, а не проткнуть сырой объект (с instanceof-гейтом
    // он проходил мимо обеих веток).
    fetchMock.mockImplementation((_url: string, init: RequestInit) => new Promise<never>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject({ name: 'AbortError', message: 'Aborted' }));
    }));

    const promise = offline.request('/tasks/features/f1/summary', { method: 'POST', body: '{}', timeoutMs: 180_000 });
    const assertion = expect(promise).rejects.toThrowError(offline.RequestTimeoutError);
    await vi.advanceTimersByTimeAsync(180_000);
    await assertion;
    expect(offline.isOnline()).toBe(true);
  });
});

// --- Подтверждающий пинг перед уходом в офлайн ---
// Раньше ЛЮБОЙ единичный провал fetch единолично ставил офлайн, а зонд через
// секунды возвращал онлайн — на планшете это давало мигание индикатора при
// разморозке вкладки (браузер реджектит все in-flight запросы разом).
describe('request: подтверждение офлайна пингом', () => {
  // /api/health отвечает, всё остальное — сетевая ошибка
  function serverAliveButRequestFails() {
    fetchMock.mockImplementation((url: string) =>
      url === '/api/health'
        ? Promise.resolve(healthResponse(204))
        : Promise.reject(new TypeError('failed to fetch')));
  }

  it('одиночный провал fetch при живом сервере НЕ уводит в офлайн', async () => {
    serverAliveButRequestFails();
    idbGet.mockResolvedValue({ data: { cached: true }, savedAt: 1 });

    const data = await offline.request('/projects');

    // Кэш всё равно выручает (ответа-то не было), но состояние связи не мигает
    expect(data).toEqual({ cached: true });
    expect(fetchMock).toHaveBeenCalledWith('/api/health', expect.objectContaining({ method: 'GET' }));
    expect(offline.isOnline()).toBe(true);
  });

  it('мутация при живом сервере: OfflineError отдаётся, но офлайн не включается', async () => {
    serverAliveButRequestFails();

    await expect(offline.request('/projects', { method: 'POST', body: '{}' }))
      .rejects.toThrowError(offline.OfflineError);
    expect(offline.isOnline()).toBe(true);
  });

  it('пачка параллельных провалов даёт ОДИН пинг (общий полёт)', async () => {
    let pings = 0;
    fetchMock.mockImplementation((url: string) => {
      if (url === '/api/health') { pings++; return Promise.resolve(healthResponse(204)); }
      return Promise.reject(new TypeError('failed to fetch'));
    });
    idbGet.mockResolvedValue({ data: {}, savedAt: 1 });

    await Promise.all([offline.request('/a'), offline.request('/b'), offline.request('/c')]);

    expect(pings).toBe(1);
    expect(offline.isOnline()).toBe(true);
  });

  it('молчит и пинг — уходим в офлайн (прежнее поведение при реальном разрыве)', async () => {
    fetchMock.mockRejectedValue(new TypeError('failed to fetch'));
    idbGet.mockResolvedValue(undefined);

    await expect(offline.request('/projects')).rejects.toThrowError(offline.OfflineError);
    expect(offline.isOnline()).toBe(false);
  });

  it('502 от прокси на пинге = бэкенд мёртв → офлайн', async () => {
    fetchMock.mockImplementation((url: string) =>
      url === '/api/health'
        ? Promise.resolve(healthResponse(502))
        : Promise.reject(new TypeError('failed to fetch')));
    idbGet.mockResolvedValue(undefined);

    await expect(offline.request('/projects')).rejects.toThrowError(offline.OfflineError);
    expect(offline.isOnline()).toBe(false);
  });

  it('в офлайне провалившийся GET пинг не шлёт (подтверждать нечего)', async () => {
    offline.setOnline(false);
    fetchMock.mockRejectedValue(new TypeError('failed to fetch'));
    idbGet.mockResolvedValue({ data: { cached: true }, savedAt: 1 });

    await offline.request('/projects');

    // Ровно один fetch — сам запрос; /api/health не дёргался
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('request: HTTP-ошибки', () => {
  it('401 с токеном → событие cc-unauthorized (логаут) и Error с текстом сервера', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: 'ключ отозван' }, 401));

    await expect(offline.request('/projects')).rejects.toThrow('ключ отозван');
    expect(dispatched).toContain('cc-unauthorized');
    // Сервер ответил → мы онлайн, это не сетевой сбой
    expect(offline.isOnline()).toBe(true);
  });

  it('401 без токена (экран логина) — событие логаута не шлётся', async () => {
    vi.stubGlobal('localStorage', storageStub());
    fetchMock.mockResolvedValue(jsonResponse({ error: 'нет ключа' }, 401));

    await expect(offline.request('/auth/me')).rejects.toThrow('нет ключа');
    expect(dispatched).not.toContain('cc-unauthorized');
  });

  it('500 пробрасывается как обычная ошибка, офлайн-режим не включается', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: 'внутренняя ошибка' }, 500));

    await expect(offline.request('/projects')).rejects.toThrow('внутренняя ошибка');
    expect(offline.isOnline()).toBe(true);
    // Чтение стора до fetch — легитимно (поиск тега условного GET на первом GET вкладки),
    // инвариант прежний в своей сути: ошибочный ответ в кэш не пишется
    expect(idbSet).not.toHaveBeenCalled();
  });
});

describe('subscribeOnline', () => {
  it('подписчики уведомляются о смене состояния, отписка работает', () => {
    const fn = vi.fn();
    const unsub = offline.subscribeOnline(fn);

    offline.setOnline(false);
    expect(fn).toHaveBeenCalledTimes(1);

    offline.setOnline(false); // без смены значения — не уведомляем
    expect(fn).toHaveBeenCalledTimes(1);

    unsub();
    offline.setOnline(true);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe('setOnline: идемпотентность', () => {
  it('повторный вызов с тем же значением не дёргает подписчиков', () => {
    const fn = vi.fn();
    offline.subscribeOnline(fn);

    expect(offline.isOnline()).toBe(true);
    offline.setOnline(true);
    expect(fn).not.toHaveBeenCalled();

    offline.setOnline(false);
    expect(fn).toHaveBeenCalledTimes(1);
    offline.setOnline(false);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe('setConnectionState: совместимость с signalr.ts', () => {
  // signalr.ts зовёт setConnectionState('online' | 'offline') — проверяем, что
  // старый контракт жив и подписчики получают нотификации
  it('setConnectionState("online") из offline поднимает флаг', () => {
    offline.setConnectionState('offline');
    expect(offline.isOnline()).toBe(false);

    const fn = vi.fn();
    offline.subscribeOnline(fn);
    offline.setConnectionState('online');
    expect(offline.isOnline()).toBe(true);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe('becameVisibleRecently: удалён (тост упразднён)', () => {
  // В задаче «Заменить тост „Связь восстановлена" маркером связи» (60c98a33)
  // утилита больше не нужна: нижестоящий потребитель (App.tsx) убран. Сам
  // паттерн «тихое окно» больше не востребован — display-состояние само
  // гасит блипы через гистерезис 3с. Тест-страховка на случай регрессии:
  // экспорт из offline.ts убран, и попытка вызвать должна падать по TS.
  it('утилита не экспортируется — ожидаем TS-ошибку компиляции', () => {
    // @ts-expect-error — намеренно: экспорт удалён
    expect((offline as { becameVisibleRecently?: () => boolean }).becameVisibleRecently).toBeUndefined();
  });
});

describe('initConnectivity: ОС-события без пинга', () => {
  function handlerFor(event: string): () => void {
    const calls = (window.addEventListener as ReturnType<typeof vi.fn>).mock.calls;
    const call = calls.find(([ev]) => ev === event);
    expect(call).toBeDefined();
    return call![1] as () => void;
  }

  it('window "online" — setOnline(true) сразу, без fetch', () => {
    offline.setOnline(false);
    expect(offline.isOnline()).toBe(false);

    offline.initConnectivity();
    handlerFor('online')();

    expect(offline.isOnline()).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('window "offline" — setOnline(false) сразу', () => {
    expect(offline.isOnline()).toBe(true);

    offline.initConnectivity();
    handlerFor('offline')();

    expect(offline.isOnline()).toBe(false);
  });
});

// --- Односторонний зонд возврата (offline → online) ---
// На этой логике держится вся живучесть выхода из офлайна: эвристика вырезана,
// а единственный автоматический путь подъёма флага — это ОС-событие online,
// SignalR onreconnected и успешный ответ сервера в request(). Когда ни одно
// из них не сработало (хаб не стартован, экран логина, авиарежим включился
// без window-события) — поднимает флаг зонд.
describe('зонд возврата', () => {
  it('из офлайна успешный GET через request() поднимает флаг', async () => {
    offline.setOnline(false);
    expect(offline.isOnline()).toBe(false);

    fetchMock.mockResolvedValue(jsonResponse({ items: [] }));
    await offline.request('/projects');

    expect(offline.isOnline()).toBe(true);
  });

  it('зонд в офлайне: ответ /api/health поднимает флаг и гасит таймер', async () => {
    offline.setOnline(false);
    fetchMock.mockResolvedValue(healthResponse(204));

    offline.initConnectivity();
    // Один тик (PROBE_INTERVAL_MS) — fetch должен вызваться на /api/health
    await vi.advanceTimersByTimeAsync(4_000);

    expect(fetchMock).toHaveBeenCalledWith('/api/health', expect.objectContaining({
      method: 'GET', cache: 'no-store',
    }));
    expect(offline.isOnline()).toBe(true);

    // Поднялись — таймер больше не тикает
    fetchMock.mockClear();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('зонд в офлайне: провал зонда НЕ меняет состояние, таймер продолжает тикать', async () => {
    offline.setOnline(false);
    fetchMock.mockRejectedValue(new TypeError('failed to fetch'));

    offline.initConnectivity();

    // Несколько тиков подряд — каждый проваливается, но флаг остаётся offline
    await vi.advanceTimersByTimeAsync(4_000);
    expect(offline.isOnline()).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(4_000);
    expect(offline.isOnline()).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Теперь ответил — флаг поднялся
    fetchMock.mockResolvedValue(healthResponse(204));
    await vi.advanceTimersByTimeAsync(4_000);
    expect(offline.isOnline()).toBe(true);
  });

  it('зонд в офлайне: 502/503/504 = недостижим, флаг НЕ поднимается', async () => {
    offline.setOnline(false);
    fetchMock.mockResolvedValue(healthResponse(503));

    offline.initConnectivity();
    await vi.advanceTimersByTimeAsync(4_000);

    expect(fetchMock).toHaveBeenCalled();
    expect(offline.isOnline()).toBe(false);
  });

  it('зонд в онлайне не запускается вообще (инвариант односторонности)', async () => {
    expect(offline.isOnline()).toBe(true);
    offline.initConnectivity();

    // Сколько угодно времени — fetch не должен зваться
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('провал зонда не может увести из online в offline (нет мигания)', async () => {
    // На старте мы онлайн — зонд не должен тикать
    expect(offline.isOnline()).toBe(true);
    offline.initConnectivity();

    fetchMock.mockRejectedValue(new TypeError('network down'));
    await vi.advanceTimersByTimeAsync(20_000);

    // Зонд не дёргался — флаг остался online
    expect(fetchMock).not.toHaveBeenCalled();
    expect(offline.isOnline()).toBe(true);
  });

  it('при visibilityState === "hidden" тик пропускается', async () => {
    const doc = { visibilityState: 'hidden', addEventListener: vi.fn() };
    vi.stubGlobal('document', doc);

    offline.setOnline(false);
    fetchMock.mockResolvedValue(healthResponse(204));
    offline.initConnectivity();

    await vi.advanceTimersByTimeAsync(20_000);
    expect(fetchMock).not.toHaveBeenCalled();

    // Вернулись на вкладку — сразу тикаем (форсированный тик)
    doc.visibilityState = 'visible';
    const visibilityHandler = doc.addEventListener.mock.calls.find(([ev]) => ev === 'visibilitychange')![1] as () => void;
    visibilityHandler();
    await vi.advanceTimersByTimeAsync(0);

    expect(fetchMock).toHaveBeenCalled();
  });

  it('идемпотентность setOnline(false): повторный вход в offline не плодит таймеры', async () => {
    offline.setOnline(false);
    offline.setOnline(false);
    offline.setOnline(false);

    fetchMock.mockResolvedValue(healthResponse(204));
    await vi.advanceTimersByTimeAsync(4_000);

    // Один пинг — не три
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('fireProbeNow троттлится: 5 visibilitychange за <2с → один пинг, не пять', async () => {
    // На мобиле visibilitychange → visible летит пачками (клавиатура, шторка,
    // уведомления). Без троттла fetch к мёртвому серверу реджектит мгновенно
    // и пять раз зовёт /api/health. Троттл MIN_FORCED_PROBE_INTERVAL_MS=2с.
    // Провал зонда (TypeError) — состояние не меняется, иначе после первого
    // успеха флаг стал бы online и следующий fireProbeNow тихо вернул бы из
    // _online-проверки (минуя троттл — маскируя баг).
    // advanceTimersByTimeAsync — обязателен: fireProbeNow зовёт runProbeTick через
    // `void`, и обычный advanceTimersByTime не промывает микрозадачу, на которой
    // finally() сбрасывает _probeInFlight. Без async-прогонки _probeInFlight
    // остаётся не-null и блокирует второй тик.
    const doc = { visibilityState: 'hidden', addEventListener: vi.fn() };
    vi.stubGlobal('document', doc);

    offline.setOnline(false);
    fetchMock.mockRejectedValue(new TypeError('failed to fetch'));
    offline.initConnectivity();
    const handler = doc.addEventListener.mock.calls.find(([ev]) => ev === 'visibilitychange')![1] as () => void;

    doc.visibilityState = 'visible';
    handler();
    handler();
    handler();
    handler();
    handler();
    await vi.advanceTimersByTimeAsync(0);

    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Спустя >2с следующий возврат вкладки — снова пинг. Ровно 2с ещё блокируется
    // (условие `< 2_000`, не `<=`), берём с запасом.
    await vi.advanceTimersByTimeAsync(2_500);
    handler();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

// --- Display-состояние (с гистерезисом) ---
// Бинарный isOnline() реагирует мгновенно, а UI-маркер у аватарки
// (useConnectionDisplayState) — с задержкой, чтобы короткий блип (разморозка
// вкладки на планшете) не красил интерфейс. Маркер заменил тост «Связь
// восстановлена», который вылетал на каждый блип и раздражал.
//
// Переходы:
//   online → offline:   3с устойчивой потери → 'unstable' (пунктир warning)
//   unstable → offline: ещё 7с (10с от потери) → 'offline' (grayscale+черта)
//   * → online:         мгновенно (возврат тихий)
describe('display-состояние: гистерезис и тихий возврат', () => {
  it('на старте — online', () => {
    expect(offline.getConnectionDisplayState()).toBe('online');
  });

  it('setOnline(false): 3с удерживаем online визуально (блип не красит)', () => {
    offline.setOnline(false);
    // Бинарный isOnline() падает сразу, а display-состояние — нет
    expect(offline.isOnline()).toBe(false);
    expect(offline.getConnectionDisplayState()).toBe('online');

    // 2.9с — всё ещё online
    vi.advanceTimersByTime(2_900);
    expect(offline.getConnectionDisplayState()).toBe('online');

    // 3.1с — переход в unstable
    vi.advanceTimersByTime(200);
    expect(offline.getConnectionDisplayState()).toBe('unstable');
  });

  it('блип online→offline→online за <3с: display-состояние не успело смениться', () => {
    offline.setOnline(false);
    expect(offline.getConnectionDisplayState()).toBe('online');

    vi.advanceTimersByTime(1_000);
    offline.setOnline(true);
    // Никаких промежуточных переходов: возврат в online отменил таймер
    expect(offline.getConnectionDisplayState()).toBe('online');

    // До 3с с момента ухода в offline: даже если дойдёт таймер, ничего не произойдёт
    vi.advanceTimersByTime(5_000);
    expect(offline.getConnectionDisplayState()).toBe('online');
  });

  it('unstable продолжается 7с → переход в offline (10с от потери)', () => {
    offline.setOnline(false);
    vi.advanceTimersByTime(3_000);
    expect(offline.getConnectionDisplayState()).toBe('unstable');

    vi.advanceTimersByTime(6_900);
    expect(offline.getConnectionDisplayState()).toBe('unstable');

    vi.advanceTimersByTime(200);
    expect(offline.getConnectionDisplayState()).toBe('offline');
  });

  it('возврат online из unstable: мгновенный, таймер эскалации отменяется', () => {
    offline.setOnline(false);
    vi.advanceTimersByTime(3_000);
    expect(offline.getConnectionDisplayState()).toBe('unstable');

    // Возврат на отметке 5с (до эскалации в offline)
    vi.advanceTimersByTime(2_000);
    offline.setOnline(true);
    expect(offline.getConnectionDisplayState()).toBe('online');

    // Если бы таймер эскалации не отменился, на 10с был бы скачок в offline
    vi.advanceTimersByTime(20_000);
    expect(offline.getConnectionDisplayState()).toBe('online');
  });

  it('возврат online из offline: мгновенный (без промежуточного unstable)', () => {
    offline.setOnline(false);
    vi.advanceTimersByTime(10_100);
    expect(offline.getConnectionDisplayState()).toBe('offline');

    offline.setOnline(true);
    expect(offline.getConnectionDisplayState()).toBe('online');
  });

  it('повторный setOnline(false) во время таймера не сбрасывает отсчёт (идемпотентность)', () => {
    offline.setOnline(false);
    vi.advanceTimersByTime(1_000);
    // Дубль входа в offline: _online не меняется, но и таймер гистерезиса не перезапускается
    offline.setOnline(false);
    vi.advanceTimersByTime(2_100);
    // С момента ПЕРВОГО setOnline(false) прошло 3.1с → должно сработать
    expect(offline.getConnectionDisplayState()).toBe('unstable');
  });

  it('подписчики display-состояния уведомляются о переходах', () => {
    const fn = vi.fn();
    const unsub = offline.subscribeConnectionDisplayState(fn);

    offline.setOnline(false);
    expect(fn).toHaveBeenCalledTimes(0); // мгновенного перехода display нет (гистерезис)
    vi.advanceTimersByTime(3_000);
    expect(fn).toHaveBeenCalledTimes(1); // → unstable
    vi.advanceTimersByTime(7_000);
    expect(fn).toHaveBeenCalledTimes(2); // → offline

    offline.setOnline(true);
    expect(fn).toHaveBeenCalledTimes(3); // → online

    // Дубль значения — не уведомляем
    offline.setOnline(true);
    expect(fn).toHaveBeenCalledTimes(3);

    unsub();
    offline.setOnline(false);
    vi.advanceTimersByTime(3_000);
    expect(fn).toHaveBeenCalledTimes(3); // отписались — уведомлений нет
  });
});

describe('readStoredToken / readStoredUserId: «сначала своё»', () => {
  it('свой токен в sessionStorage побеждает чужой в localStorage', () => {
    vi.stubGlobal('localStorage', storageStub({ cc_token: 'чужой', cc_user_id: 'u-b' }));
    vi.stubGlobal('sessionStorage', storageStub({ cc_token: 'свой', cc_user_id: 'u-a' }));

    expect(offline.readStoredToken()).toBe('свой');
    expect(offline.readStoredUserId()).toBe('u-a');
  });

  it('нет своего — читается общий localStorage («запомнить меня»)', () => {
    vi.stubGlobal('localStorage', storageStub({ cc_token: 'общий', cc_user_id: 'u-b' }));
    vi.stubGlobal('sessionStorage', storageStub());

    expect(offline.readStoredToken()).toBe('общий');
    expect(offline.readStoredUserId()).toBe('u-b');
  });

  it('мусорный id ("null") приравнивается к отсутствию', () => {
    vi.stubGlobal('sessionStorage', storageStub({ cc_token: 'свой', cc_user_id: 'null' }));
    vi.stubGlobal('localStorage', storageStub());

    expect(offline.readStoredUserId()).toBeNull();
  });

  it('токен в sessionStorage без id там же, id в localStorage — id неизвестен, не чужой', () => {
    vi.stubGlobal('sessionStorage', storageStub({ cc_token: 'токен-A' }));
    vi.stubGlobal('localStorage', storageStub({ cc_token: 'токен-B', cc_user_id: 'u-b' }));

    expect(offline.readStoredToken()).toBe('токен-A');
    expect(offline.readStoredUserId()).toBeNull();
  });

  it('окружение без sessionStorage — токен читается из localStorage', () => {
    vi.stubGlobal('localStorage', storageStub({ cc_token: 'общий' }));
    vi.stubGlobal('sessionStorage', undefined);

    expect(offline.readStoredToken()).toBe('общий');
  });

  it('окружение без localStorage — токен читается из sessionStorage', () => {
    vi.stubGlobal('localStorage', undefined);
    vi.stubGlobal('sessionStorage', storageStub({ cc_token: 'свой' }));

    expect(offline.readStoredToken()).toBe('свой');
  });

  it('sessionStorage бросает SecurityError — localStorage всё равно читается', () => {
    vi.stubGlobal('localStorage', storageStub({ cc_token: 'общий' }));
    vi.stubGlobal('sessionStorage', { getItem: () => { throw new Error('SecurityError'); } });

    expect(offline.readStoredToken()).toBe('общий');
  });
});

describe('writeStoredToken: пишет туда, откуда читает readStoredToken', () => {
  it('заняты оба хранилища — новый токен в sessionStorage, localStorage не тронут', () => {
    const local = storageStub({ cc_token: 'чужой' });
    const session = storageStub({ cc_token: 'старый' });
    vi.stubGlobal('localStorage', local);
    vi.stubGlobal('sessionStorage', session);

    offline.writeStoredToken('новый');

    expect(session.getItem('cc_token')).toBe('новый');
    expect(local.getItem('cc_token')).toBe('чужой');
    expect(offline.readStoredToken()).toBe('новый');
  });

  it('токен только в localStorage («запомнить меня») — обновляется он', () => {
    const local = storageStub({ cc_token: 'старый' });
    const session = storageStub();
    vi.stubGlobal('localStorage', local);
    vi.stubGlobal('sessionStorage', session);

    offline.writeStoredToken('новый');

    expect(local.getItem('cc_token')).toBe('новый');
    expect(session.getItem('cc_token')).toBeNull();
  });

  it('токена нет нигде — пишется в sessionStorage', () => {
    const local = storageStub();
    const session = storageStub();
    vi.stubGlobal('localStorage', local);
    vi.stubGlobal('sessionStorage', session);

    offline.writeStoredToken('новый');

    expect(session.getItem('cc_token')).toBe('новый');
    expect(local.getItem('cc_token')).toBeNull();
  });
});
