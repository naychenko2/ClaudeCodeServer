import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Хвосты В5 (п.1 задачи 858298d9): проводка signal в assignPersonaToChat /
// assignPersonaToSession. request НЕ отдаёт сигнал вызывающего в fetch напрямую —
// он объединяет его с внутренним контроллером таймаута (lib/offline.ts:
// callerSignal → controller.abort), поэтому проверка не «тот же объект», а
// распространение отмены: вызывающий abort'ит → сигнал, доставшийся fetch, abort'ится.
// Мутация «убрать signal из опций request» (регресс Major 1: неотменяемый запрос
// держит HTTP-слой до 30 с) красит эти кейсы.

// offline.ts тянет idb на верхнем уровне; в окружении node (без indexedDB) стор
// не нужен — мутациям по signal IndexedDB не предмет, заглушаем на пустые операции
vi.mock('../../lib/idb', () => ({
  idbGet: async () => undefined,
  idbSet: async () => undefined,
  idbDelete: async () => undefined,
  idbKeys: async () => [],
  idbCountRange: async () => 0,
  idbRangeStamps: async () => [],
}));

const json = (data: unknown) => ({
  ok: true, status: 200, statusText: 'OK',
  headers: { get: () => null },
  json: async () => data, text: async () => JSON.stringify(data),
});

let personasApi: typeof import('../api').personasApi;
let fetchMock: ReturnType<typeof vi.fn>;
// fetch висит до явного «размораживания» (releaseFetch): abort вызывающего обязан
// произойти, пока request ещё ждёт ответа. После завершения request его finally
// снимает слушателя с сигнала вызывающего (offline.ts) — abort «после» запроса
// слушателя уже не нашёл бы, и проверка распространения отмены была бы ложно-красной
let releaseFetch: () => void;

beforeEach(async () => {
  vi.resetModules();
  const gate = new Promise<void>(res => { releaseFetch = res; });
  fetchMock = vi.fn().mockImplementation(() => gate.then(() => json({ id: 'sess-1' })));
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('navigator', { onLine: true });
  vi.stubGlobal('window', { addEventListener: vi.fn(), dispatchEvent: () => true });
  const ls = new Map<string, string>();
  const storage = {
    getItem: (k: string) => ls.get(k) ?? null,
    setItem: (k: string, v: string) => { ls.set(k, v); },
    removeItem: (k: string) => { ls.delete(k); },
  };
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('sessionStorage', { ...storage });
  ({ personasApi } = await import('../api'));
});

afterEach(() => { vi.unstubAllGlobals(); });

// fetch вызывается синхронно внутри request (до первого await у POST нет предшествующих
// ожиданий), но микротас на всякий случай: проверяем не момент, а состояние
async function capturedInit(): Promise<RequestInit> {
  await Promise.resolve();
  expect(fetchMock, 'fetch не вызван').toHaveBeenCalledTimes(1);
  return fetchMock.mock.calls[0][1] as RequestInit;
}

describe('personasApi: signal вызывающего доходит до fetch', () => {
  it("assignPersonaToChat: abort вызывающего abort'ит сигнал, доставшийся fetch", async () => {
    const ctrl = new AbortController();
    const p = personasApi.personas.assignPersonaToChat('chat-1', 'persona-1', null, ctrl.signal);
    const init = await capturedInit();
    expect(init.signal, 'fetch не получил сигнал').toBeInstanceOf(AbortSignal);
    expect((init.signal as AbortSignal).aborted, 'сигнал abort\'ился до отмены вызывающим').toBe(false);
    ctrl.abort();
    expect(
      (init.signal as AbortSignal).aborted,
      'abort вызывающего не дошёл до сигнала fetch (signal не передан в request)',
    ).toBe(true);
    releaseFetch();
    await p;
  });

  it('assignPersonaToSession: abort вызывающего abort\'ит сигнал, доставшийся fetch', async () => {
    const ctrl = new AbortController();
    const p = personasApi.personas.assignPersonaToSession('proj-1', 'sess-1', 'persona-1', null, ctrl.signal);
    const init = await capturedInit();
    expect(init.signal, 'fetch не получил сигнал').toBeInstanceOf(AbortSignal);
    expect((init.signal as AbortSignal).aborted, 'сигнал abort\'ился до отмены вызывающим').toBe(false);
    ctrl.abort();
    expect(
      (init.signal as AbortSignal).aborted,
      'abort вызывающего не дошёл до сигнала fetch (signal не передан в request)',
    ).toBe(true);
    releaseFetch();
    await p;
  });
});
