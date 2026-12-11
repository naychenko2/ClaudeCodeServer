// preemptForPending на уровне API-слоя (F1a): URL с messageId и без. lib/offline
// мокируется целиком: проверяется именно то, как метод строит путь и метод запроса.
// vi.hoisted: мок-фабрика живёт на этапе импортов, раньше тела модуля (TDZ).
const { calls } = vi.hoisted(() => ({
  calls: [] as Array<{ url: string; options?: Record<string, unknown> }>,
}));

vi.mock('../../../lib/offline', () => ({
  request: (url: string, options?: Record<string, unknown>) => {
    calls.push({ url, options });
    return Promise.resolve(undefined);
  },
}));

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionsApi } from '../api';

beforeEach(() => { calls.length = 0; });

describe('POST /api/sessions/{sid}/pending/preempt', () => {
  it('без messageId — URL прежний, метод POST', async () => {
    await sessionsApi.sessions.preemptForPending('s 1');
    // request() получает путь без BASE ('/api' он дописывает сам) — id сессии экранирован
    expect(calls[0].url).toBe('/sessions/s%201/pending/preempt');
    expect(calls[0].options).toMatchObject({ method: 'POST' });
  });

  it('с messageId — query-параметр доходит до URL и экранируется', async () => {
    await sessionsApi.sessions.preemptForPending('s1', 'msg/1');
    expect(calls[0].url).toBe('/sessions/s1/pending/preempt?messageId=msg%2F1');
    expect(calls[0].options).toMatchObject({ method: 'POST' });
  });
});