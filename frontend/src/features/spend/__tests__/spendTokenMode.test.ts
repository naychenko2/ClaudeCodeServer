// Стор режима токенов (Ф1): сид из /me, PUT с телом {mode}, защита от устаревшего
// ответа (_seq) и откат при отказе. Запрос идёт настоящим путём api.auth → request →
// fetch: мок стоит на fetch, поэтому проверяются и адрес ручки, и тело запроса.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, createElement } from 'react';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// navigator.onLine нужен offline.ts на импорте (иначе мутации запрещены как офлайн);
// fetch подменяем до импорта стора, чтобы request() шёл в мок.
const { fetchMock } = vi.hoisted(() => {
  vi.stubGlobal('navigator', { onLine: true });
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock };
});

import {
  getSpendTokenMode, normalizeSpendTokenMode, resetSpendTokenMode, saveSpendTokenMode,
  setSpendTokenModeFromServer, useSpendTokenMode,
} from '../spendTokenMode';
import {
  installFakeDom, uninstallFakeDom, mount,
} from '../../../components/chat/__tests__/fakeDom';
import { spendQuery } from '../../../lib/spendContract';

// Ответ ручки в форме, которую читает request(): JSON в text()
const response = (mode: string) => ({
  ok: true,
  status: 200,
  text: async () => JSON.stringify({ spendTokenMode: mode }),
});

type Gate = {
  p: Promise<unknown>;
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
};
function gate(): Gate {
  let resolve!: (v: unknown) => void;
  let reject!: (e: unknown) => void;
  const p = new Promise<unknown>((res, rej) => { resolve = res; reject = rej; });
  return { p, resolve, reject };
}

beforeEach(() => {
  fetchMock.mockReset();
  resetSpendTokenMode();
});

describe('spendQuery: режим в ключе запроса (Ф2)', () => {
  it('МеняетКлючЗапроса: effective уходит параметром, без режима параметра нет', () => {
    expect(spendQuery({ tokens: 'effective' })).toBe('?tokens=effective');
    expect(spendQuery({ tokens: 'full' })).toBe('?tokens=full');
    // Без опции — прежний ключ: старая сборка и офлайн-кэш не меняются
    expect(spendQuery({})).toBe('');
    expect(spendQuery({ from: '2026-12-01', to: '2026-12-06' })).not.toContain('tokens');
  });
});

describe('И12: режим в каждом запросе раздела (Ф4)', () => {
  // КладётРежим: каждый вызов spendQuery в файлах раздела несёт tokens. Новый
  // запрос без режима при effective в профиле молча считал бы полные токены —
  // цифры раздела разошлись бы с ключом offline-кэша и с тумблером.
  it('КладётРежим: все вызовы spendQuery в разделе передают tokens', () => {
    const files = ['SpendScreen.tsx', 'SpendAnalysis.tsx'];
    for (const file of files) {
      const src = readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), 'utf8');
      const calls = [...src.matchAll(/spendQuery\(([^)]*)\)/g)];
      // Пустой список не считается зелёным: проверка обязана видеть вызовы
      expect(calls.length).toBeGreaterThan(0);
      for (const [, args] of calls) {
        // В сообщении — файл: при падении видно, какой файл раздела потерял режим
        expect(`${file}: ${args}`).toContain('tokens:');
      }
    }
  });
});

describe('сид из /me (И8)', () => {
  it('effective применяется, без поля — full', () => {
    setSpendTokenModeFromServer('effective');
    expect(getSpendTokenMode()).toBe('effective');
    setSpendTokenModeFromServer(undefined);
    expect(getSpendTokenMode()).toBe('full');
    setSpendTokenModeFromServer(null);
    expect(getSpendTokenMode()).toBe('full');
  });

  it('неизвестное значение сервера нормализуется в full', () => {
    expect(normalizeSpendTokenMode('bogus')).toBe('full');
    expect(normalizeSpendTokenMode('Effective')).toBe('full');
    expect(normalizeSpendTokenMode('effective')).toBe('effective');
  });
});

describe('useSpendTokenMode', () => {
  beforeEach(installFakeDom);
  afterEach(uninstallFakeDom);

  it('отдаёт сид из /me и перерисовывается при смене стора', () => {
    setSpendTokenModeFromServer('effective');
    const Probe = () => createElement('span', { 'data-mode': useSpendTokenMode() });
    const { container } = mount(createElement(Probe));
    expect(container.firstChild?.getAttribute('data-mode')).toBe('effective');
    act(() => { setSpendTokenModeFromServer('full') });
    expect(container.firstChild?.getAttribute('data-mode')).toBe('full');
  });
});

describe('saveSpendTokenMode', () => {
  it('шлёт PUT /auth/spend-token-mode с телом {"mode":"effective"} и применяет ответ', async () => {
    // Сервер — правда: ответ 'full' перекрывает оптимистичный 'effective'
    fetchMock.mockResolvedValueOnce(response('full'));
    await saveSpendTokenMode('effective');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/auth/spend-token-mode');
    expect(init.method).toBe('PUT');
    expect(init.body).toBe('{"mode":"effective"}');
    expect(getSpendTokenMode()).toBe('full');
  });

  it('УстаревшийОтветНеЗатираетСвежий: первый PUT резолвится позже — хранится значение второго', async () => {
    const first = gate();
    const second = gate();
    fetchMock.mockReturnValueOnce(first.p).mockReturnValueOnce(second.p);
    const p1 = saveSpendTokenMode('effective');
    const p2 = saveSpendTokenMode('full');
    second.resolve(response('full'));
    await p2;
    expect(getSpendTokenMode()).toBe('full');
    first.resolve(response('effective'));
    await p1;
    // Мутация «убрать проверку _seq»: поздний ответ первого вызова дал бы 'effective'
    expect(getSpendTokenMode()).toBe('full');
  });

  it('отказ реджектится наружу и откатывает режим к прежнему', async () => {
    fetchMock.mockRejectedValueOnce(new Error('сбой сети'));
    await expect(saveSpendTokenMode('effective')).rejects.toThrow('сбой сети');
    expect(getSpendTokenMode()).toBe('full');
  });

  it('устаревший отказ не откатывает более свежий выбор', async () => {
    const first = gate();
    const second = gate();
    fetchMock.mockReturnValueOnce(first.p).mockReturnValueOnce(second.p);
    const p1 = saveSpendTokenMode('effective');
    const p2 = saveSpendTokenMode('effective');
    const expectP1 = expect(p1).rejects.toThrow('поздний сбой');
    second.resolve(response('effective'));
    await p2;
    first.reject(new Error('поздний сбой'));
    await expectP1;
    expect(getSpendTokenMode()).toBe('effective');
  });
});

describe('хвосты ревью R-Ф1: сид и откат участвуют в гонке', () => {
  it('сид после подтверждённого PUT не затирает сохранённый режим', async () => {
    fetchMock.mockResolvedValueOnce(response('effective'));
    await saveSpendTokenMode('effective');
    setSpendTokenModeFromServer('full');
    expect(getSpendTokenMode()).toBe('effective');
  });

  it('сид во время идущего PUT пропускается', async () => {
    const inFlight = gate();
    fetchMock.mockReturnValueOnce(inFlight.p);
    const p = saveSpendTokenMode('effective');
    setSpendTokenModeFromServer('full');
    expect(getSpendTokenMode()).toBe('effective');
    inFlight.resolve(response('effective'));
    await p;
    expect(getSpendTokenMode()).toBe('effective');
  });

  it('откат упавшего вызова — к подтверждённому значению, не к оптимистичному', async () => {
    setSpendTokenModeFromServer('effective');   // подтверждённый сервером сид
    const first = gate();
    const second = gate();
    fetchMock.mockReturnValueOnce(first.p).mockReturnValueOnce(second.p);
    const p1 = saveSpendTokenMode('full');      // оптимистично 'full', ещё не подтверждён
    const p2 = saveSpendTokenMode('effective');
    const expectP2 = expect(p2).rejects.toThrow('сбой');
    second.reject(new Error('сбой'));
    await expectP2;
    // Откат к prev-оптимистичному дал бы 'full' — значение, которого сервер не знает
    expect(getSpendTokenMode()).toBe('effective');
    first.resolve(response('effective'));
    await p1;
    expect(getSpendTokenMode()).toBe('effective');
  });

  it('признак применён/отброшен: устаревший успех возвращает false', async () => {
    const first = gate();
    const second = gate();
    fetchMock.mockReturnValueOnce(first.p).mockReturnValueOnce(second.p);
    const p1 = saveSpendTokenMode('effective');
    const p2 = saveSpendTokenMode('full');
    second.resolve(response('full'));
    expect(await p2).toBe(true);
    first.resolve(response('effective'));
    expect(await p1).toBe(false);
    expect(getSpendTokenMode()).toBe('full');
  });
});

describe('resetSpendTokenMode', () => {
  it('возвращает full и гасит ответ PUT прежнего владельца', async () => {
    setSpendTokenModeFromServer('effective');
    const inFlight = gate();
    fetchMock.mockReturnValueOnce(inFlight.p);
    const p = saveSpendTokenMode('effective');
    resetSpendTokenMode();
    expect(getSpendTokenMode()).toBe('full');
    inFlight.resolve(response('effective'));
    await p;
    // Без ++_seq в сбросе поздний ответ вернул бы режим прежнего владельца
    expect(getSpendTokenMode()).toBe('full');
  });
});
