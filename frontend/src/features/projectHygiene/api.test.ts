// Панельный API гигиены (S4): план, скан и чистка — долгая работа над диском,
// все три уходят с ОДНИМ лимитом LONG_OP_TIMEOUT_MS (дефект f870313f: план без
// timeoutMs попадал под дефолтные 30 с lib/offline и обрывался на бою, а обрыв
// без явного таймаута трактовался бы как пропажа связи).
//
// Мутации, на которые тест краснеет:
//  • «вернуть плану дефолтный лимит» (убрать timeoutMs у plan) → первый тест;
//  • «вернуть 30 с в константе» (LONG_OP_TIMEOUT_MS = 30_000) → первый тест.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  request: vi.fn<(url: string, opts?: Record<string, unknown>) => Promise<unknown>>(
    async () => ({}),
  ),
}));
vi.mock('../../lib/offline', () => ({
  request: (url: string, opts?: Record<string, unknown>) => m.request(url, opts),
}));

const { hygieneApi } = await import('./api');

describe('hygieneApi: долгая работа над диском', () => {
  beforeEach(() => {
    m.request.mockClear();
    m.request.mockResolvedValue({});
  });

  it('scan, plan и clean уходят с одним длинным лимитом 300 с', async () => {
    await hygieneApi.scan();
    await hygieneApi.plan();
    await hygieneApi.clean('plan-1');
    expect(m.request).toHaveBeenCalledTimes(3);
    const timeouts = m.request.mock.calls.map(
      c => (c[1] as { timeoutMs?: number } | undefined)?.timeoutMs,
    );
    // Дефолт lib/offline — 30 с: план без своего таймаута сюда вернул бы undefined
    expect(timeouts).toEqual([300_000, 300_000, 300_000]);
  });

  it('план шлёт POST с телом projectIds', async () => {
    await hygieneApi.plan(['p1', 'p2']);
    const [url, opts] = m.request.mock.calls[0];
    expect(url).toBe('/admin/hygiene/plan');
    expect(opts?.method).toBe('POST');
    expect(JSON.parse(String(opts?.body))).toEqual({ projectIds: ['p1', 'p2'] });
  });
});