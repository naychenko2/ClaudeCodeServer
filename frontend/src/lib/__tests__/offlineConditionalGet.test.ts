import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Клиентский условный GET (L2) в request() (дефект «кэш браузера не создаётся»).
// Chromium не сохраняет в HTTP-кэш ответы на запросы с Authorization — условность
// реализуем сами: тег 200-ответа хранится рядом с телом (память вкладки + пассивная
// запись idb), повторный GET идёт с If-None-Match, 304 применяется телом из кэша.
//
// idb заменён Map-хранилищем с теми же диапазонными операциями, что у настоящего.
// Форма записи idb — часть проверки: etag кладётся рядом с телом, чужие владельцы
// не подхватываются.

const fake = vi.hoisted(() => {
  const store = new Map<string, { data: unknown; savedAt: number; usedAt?: number; bytes?: number; etag?: string }>();
  return {
    store,
    idbGet: async (k: string) => store.get(k),
    idbSet: async (k: string, v: { data: unknown; savedAt: number; usedAt?: number; bytes?: number; etag?: string }) => { store.set(k, v); return k; },
    idbDelete: async (k: string) => { store.delete(k); return undefined; },
    idbKeys: async () => [...store.keys()],
    idbCountRange: async (lo: string, hi: string) => [...store.keys()].filter(k => k >= lo && k <= hi).length,
    idbRangeStamps: async (lo: string, hi: string) => { return [...store.entries()].filter(([k]) => k >= lo && k <= hi)
      .map(([key, v]) => ({ key, savedAt: v.savedAt, usedAt: v.usedAt, bytes: v.bytes })); },
  };
});
vi.mock('../idb', () => ({
  idbGet: fake.idbGet, idbSet: fake.idbSet, idbDelete: fake.idbDelete, idbKeys: fake.idbKeys,
  idbCountRange: fake.idbCountRange, idbRangeStamps: fake.idbRangeStamps,
}));

// Простая замена Web Storage
function storageStub(init: Record<string, string> = {}) {
  const m = new Map(Object.entries(init));
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => { m.set(k, v); },
    removeItem: (k: string) => { m.delete(k); },
  };
}

// 200-ответ с опциональным тегом (формат ETagJsonResult — тег в кавычках)
function json200(data: unknown, etag?: string) {
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: { get: (name: string) => (name.toLowerCase() === 'etag' && etag ? `"${etag}"` : null) },
    json: async () => data,
    text: async () => JSON.stringify(data),
  };
}

// 304 без тела (ok=false: fetch-спека считает 304 не-ok)
function notModified() {
  return {
    ok: false,
    status: 304,
    statusText: 'Not Modified',
    headers: { get: () => null },
    json: async () => ({}),
    text: vi.fn(async () => ''),
  };
}

let offline: typeof import('../offline');
let fetchMock: ReturnType<typeof vi.fn>;

const CHATS_URL = '/chats';
const OWNER = 'u1';
// Пассивный ключ общего класса: offline:<owner>:/chats
const PASSIVE_KEY = `offline:${OWNER}:${CHATS_URL}`;

beforeEach(async () => {
  // Состояние offline.ts (_etagCache/_etagChecked — модульное) — свежий импорт на каждый тест
  vi.resetModules();
  fake.store.clear();
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('navigator', { onLine: true });
  vi.stubGlobal('window', { addEventListener: vi.fn(), dispatchEvent: vi.fn() });
  vi.stubGlobal('localStorage', storageStub({ cc_token: 'tok', cc_user_id: OWNER }));
  vi.stubGlobal('sessionStorage', storageStub());

  offline = await import('../offline');
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// Очередь фоновых записей общего класса дожидается: проверки формы пассивной записи —
// после неё.
const flush = () => offline.flushPassiveWrites();

describe('клиентский условный GET (L2)', () => {
  it('200 с ETag — тег в пассивной записи; повторный GET шлёт If-None-Match', async () => {
    fetchMock.mockResolvedValueOnce(json200([{ id: 'c1' }], 't1'));
    await offline.request(CHATS_URL);
    await flush();

    const stored = fake.store.get(PASSIVE_KEY);
    expect(stored?.etag).toBe('"t1"');
    expect(stored?.data).toEqual([{ id: 'c1' }]);

    fetchMock.mockResolvedValueOnce(notModified());
    await offline.request(CHATS_URL);
    const second = fetchMock.mock.calls[1] as unknown as [string, { headers: Record<string, string> }];
    expect(second[1].headers['If-None-Match']).toBe('"t1"');
  });

  it('304 применяется телом из кэша: данные те же, сетевое тело не читается', async () => {
    fetchMock.mockResolvedValueOnce(json200([{ id: 'c1' }], 't1'));
    const first = await offline.request(CHATS_URL);
    await flush();

    fetchMock.mockResolvedValueOnce(notModified());
    const second = await offline.request(CHATS_URL);
    expect(second).toEqual([{ id: 'c1' }]);
    expect(second).toEqual(first);
    // Сетевое тело 304 не читается
    expect((await fetchMock.mock.results[1].value).text).not.toHaveBeenCalled();
  });

  it('304 без кэша → повтор без If-None-Match → полный 200 (дефект «пустой экран при 304»)', async () => {
    // Кэша нет (пассивная запись пуста), сервер/перехват отвечает 304
    fetchMock.mockResolvedValueOnce(notModified());
    fetchMock.mockResolvedValueOnce(json200([{ id: 'c1' }], 't1'));
    const data = await offline.request(CHATS_URL);
    expect(data).toEqual([{ id: 'c1' }]);
    // Второй fetch — повтор БЕЗ If-None-Match
    const retry = fetchMock.mock.calls[1] as unknown as [string, { headers: Record<string, string> }];
    expect(retry[1].headers['If-None-Match']).toBeUndefined();
    expect(retry[1].headers['Authorization']).toBe('Bearer tok');
  });

  it('чужой владелец не подхватывает тег и тело первого', async () => {
    fetchMock.mockResolvedValueOnce(json200([{ id: 'c1' }], 't1'));
    await offline.request(CHATS_URL);
    await flush();
    expect(fake.store.get(PASSIVE_KEY)?.etag).toBe('"t1"');

    // Смена владельца в storage: ключ etag-кэша содержит владельца — чужое не читается
    (localStorage as unknown as { setItem: (k: string, v: string) => void }).setItem('cc_user_id', 'u2');
    fetchMock.mockResolvedValueOnce(json200([{ id: 'u2-chat' }], 't2'));
    await offline.request(CHATS_URL);
    const second = fetchMock.mock.calls[1] as unknown as [string, { headers: Record<string, string> }];
    expect(second[1].headers['If-None-Match']).toBeUndefined();
  });

  it('live-запрос — мимо условного GET: без If-None-Match и без сохранения тега', async () => {
    fetchMock.mockResolvedValueOnce(json200([{ id: 'c1' }], 't1'));
    await offline.request(CHATS_URL, { live: true });
    await flush();
    // live — мимо пассивного кэша: записи нет
    expect(fake.store.get(PASSIVE_KEY)).toBeUndefined();

    fetchMock.mockResolvedValueOnce(json200([{ id: 'c1' }], 't1'));
    await offline.request(CHATS_URL, { live: true });
    const second = fetchMock.mock.calls[1] as unknown as [string, { headers: Record<string, string> }];
    expect(second[1].headers['If-None-Match']).toBeUndefined();
  });

  it('содержимое файла — мимо условного GET: If-None-Match не шлётся и тег не сохраняется', async () => {
    const fileUrl = '/projects/p1/files/content?path=a.ts';
    fetchMock.mockResolvedValueOnce(json200({ content: 'x' }, 'ftag'));
    await offline.request(fileUrl);
    await flush();
    // Файловая запись — в файловом классе, без etag (мимо слоя)
    const keys = [...fake.store.keys()].filter(k => k.startsWith('offlinefile:'));
    expect(keys).toHaveLength(1);
    expect((fake.store.get(keys[0]) as { etag?: string }).etag).toBeUndefined();

    fetchMock.mockResolvedValueOnce(json200({ content: 'x' }, 'ftag'));
    await offline.request(fileUrl);
    const second = fetchMock.mock.calls[1] as unknown as [string, { headers: Record<string, string> }];
    expect(second[1].headers['If-None-Match']).toBeUndefined();
  });

  it('200 без тега снимает условность: следующий GET без If-None-Match', async () => {
    // Ручка слала тег, потом перестала: первый GET — тег сохранён
    fetchMock.mockResolvedValueOnce(json200([{ id: 'c1' }], 't1'));
    await offline.request(CHATS_URL);
    await flush();
    expect(fake.store.get(PASSIVE_KEY)?.etag).toBe('"t1"');

    // Второй GET conditional → сервер вернул 200 уже без тега (ручка перестала быть условной)
    fetchMock.mockResolvedValueOnce(json200([{ id: 'c2' }]));
    await offline.request(CHATS_URL);
    await flush();
    // Пассивная запись перезаписана без etag
    expect(fake.store.get(PASSIVE_KEY)?.etag).toBeUndefined();

    // Третий GET — без If-None-Match (кэш-запись etag-слоя снята)
    fetchMock.mockResolvedValueOnce(json200([{ id: 'c3' }], 't3'));
    await offline.request(CHATS_URL);
    const third = fetchMock.mock.calls[2] as unknown as [string, { headers: Record<string, string> }];
    expect(third[1].headers['If-None-Match']).toBeUndefined();
  });
});

