// Закрепление чата (Ф1) на уровне единого пути: togglePinned → PUT
// /chats/{id}/user-state с телом {pinned}. lib/offline и lib/toast мокируются
// целиком (как в chatSearchApi.test.ts): проверяются url, метод и тело запроса,
// single-flight по id чата и поведение при отказе.
// vi.hoisted: мок-фабрика живёт на этапе импортов, раньше тела модуля.
const { calls, failNext } = vi.hoisted(() => ({
  calls: [] as Array<{ url: string; options?: Record<string, unknown> }>,
  // одноразовый флаг: следующий запрос отклоняется (сценарий отказа)
  failNext: { value: false },
}));

vi.mock('../../../lib/offline', () => ({
  readStoredToken: () => 'token',
  request: (url: string, options?: Record<string, unknown>) => {
    calls.push({ url, options });
    if (failNext.value) {
      failNext.value = false;
      return Promise.reject(new Error('сеть упала'));
    }
    return Promise.resolve({ id: 'c1', isPinned: true });
  },
}));

const { toasts } = vi.hoisted(() => ({ toasts: [] as Array<unknown[]> }));
vi.mock('../../../lib/toast', () => ({
  showToast: (...args: unknown[]) => { toasts.push(args); },
}));

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { togglePinned } from '../pinToggle';
import type { Session } from '../../../types';

// Минимальная фикстура: togglePinned читает только id и isPinned
const chat = (over?: Partial<Session>): Session =>
  ({ id: 'c1', isPinned: false, ...over } as Session);

beforeEach(() => { calls.length = 0; toasts.length = 0; failNext.value = false; });

describe('togglePinned (PUT /chats/{id}/user-state)', () => {
  it('незакреплённый чат: ровно один запрос PUT /chats/c1/user-state с телом {"pinned":true}', async () => {
    const res = await togglePinned(chat());
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('/chats/c1/user-state');
    expect(calls[0].options).toMatchObject({ method: 'PUT' });
    expect(JSON.parse(String(calls[0].options?.body))).toEqual({ pinned: true });
    // источник правды — ответ ручки
    expect(res).toEqual({ id: 'c1', isPinned: true });
    expect(toasts).toHaveLength(0);
  });

  it('закреплённый чат: тело {"pinned":false}', async () => {
    await togglePinned(chat({ isPinned: true }));
    expect(calls).toHaveLength(1);
    expect(JSON.parse(String(calls[0].options?.body))).toEqual({ pinned: false });
  });

  it('гонка: два одновременных togglePinned одного чата — один запрос, второй получает null', async () => {
    const [a, b] = await Promise.all([togglePinned(chat()), togglePinned(chat())]);
    expect(calls).toHaveLength(1);
    // применяется только ответ единственного запроса
    expect(a).toEqual({ id: 'c1', isPinned: true });
    expect(b).toBeNull();
  });

  it('разные чаты не блокируют друг друга', async () => {
    const [a, b] = await Promise.all([togglePinned(chat()), togglePinned(chat({ id: 'c2' }))]);
    expect(calls).toHaveLength(2);
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
  });

  it('отказ: резолвится null с тостом без rejection; Set очищен — следующий вызов снова ходит', async () => {
    failNext.value = true;
    const res = await togglePinned(chat());
    expect(res).toBeNull();
    expect(toasts).toEqual([['Чат', 'Не удалось изменить закрепление', 'info']]);
    // finally очистил Set: следующий клик снова делает запрос
    const res2 = await togglePinned(chat());
    expect(calls).toHaveLength(2);
    expect(res2).toEqual({ id: 'c1', isPinned: true });
    expect(toasts).toHaveLength(1);
  });
});