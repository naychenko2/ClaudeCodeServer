// К4-rework (вердикт R-К4, п.1) + F1-фронт (вердикт 5afa1462, п.1): ПОВЕДЕНИЕ хука опроса
// полосы — раньше были покрыты только чистые функции paymentReminder.ts, сам usePaymentReminder — нет.
// Проверяем: успех пишет кэш; ошибка показывает свежий кэш (fromCache) и молчит при
// старом (TTL 24 ч); 403 останавливает опрос полностью и чистит ключ; опоздавший ответ —
// ни состояние, ни кэш — не пишет (ни устаревшее поколение, ни размонтированный хук); порог
// возврата в видимую вкладку — ровно 5 минут.
// Кэш — по владельцу (F1-фронт п.1): смена аккаунта → чужой кэш не читается; 403 → ключ
// удалён; выход (runLogoutResets, та же точка, что у сторов модулей) → ключ удалён.
// F2-фронт (вердикт cc7a2728 п.1): ключ регистрируется при определении владельца, а не
// только при записи — читающая без сети вкладка тоже отдаёт кэш очистке: после выхода
// данных оплат этого владельца в хранилище нет (и свежих, и устаревших).
//
// Мутации этого прогона (вывод — в отчёт задачи):
// (1) перенести запись кэша (setItem) ПЕРЕД проверкой поколения в usePaymentReminder.ts
//     → «опоздавший ответ… не пишет кэш» краснеет: устаревший ответ затёр бы свежий;
// (2) порог visibilitychange `>=` → `<=`
//     → «возврат в видимую вкладку: ровно 5 минут» краснеет: на границе опроса бы не было;
// (3) снять `!aliveRef`
//     → «размонтированный хук… не пишет кэш» краснеет: поздний ответ записал бы кэш;
// (4) заменить `reminderCacheKey(readStoredUserId())` на общий ключ 'cc_payment_reminder_v1'
//     → «успех… в кэш владельца», «свежий кэш», «интервал», «опоздавший ответ» краснеют:
//     свой кэш не находится и пишется в общий;
// (5) снять removeItem в ветке 403 → «403 … ключ кэша удалён» красный;
// (6) снять removeItem в onLogoutReset → «выход … ключ удалён» красный;
// (7) перенести регистрацию ключа из начала fetchNow в ветку записи (регистрировать
//     только при записи) → «читающая вкладка… удалён при выходе» красный: прочитанный
//     без сети кэш пережил бы выход;
// (8) регистрировать только при удачном (свежем) чтении → «устаревший кэш… тоже удалён»
//     красный: данные старше TTL остались бы в хранилище после выхода.
// (9) не поднимать эпоху сессии в onLogoutReset (sessionEpoch++)
//     → «выход с незавершённым запросом… не восстанавливает кэш» красный: поздний ответ
//     завершённой сессии вернул бы ключ в хранилище и применил состояние (F3-фронт, п.3).

import { act, createElement } from 'react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { installFakeDom, mount, uninstallFakeDom } from '../../../components/chat/__tests__/fakeDom';

const { reminder } = vi.hoisted(() => ({ reminder: vi.fn() }));
// Окружение node не несёт localStorage (хук читает/пишет кэш напрямую) — минимальная
// реализация на Map, как в ChatList.memo.test.ts
const { lsStore } = vi.hoisted(() => {
  const lsStore = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => lsStore.get(k) ?? null,
    setItem: (k: string, v: string) => { lsStore.set(k, String(v)); },
    removeItem: (k: string) => { lsStore.delete(k); },
  } as Storage);
  return { lsStore };
});

// Клиент — мок: хук зовёт только spendApi.plans.reminder(); остальное в spendApi полосе не нужно
vi.mock('../../spend/api', () => ({
  __esModule: true,
  spendApi: { plans: { reminder: () => reminder() } },
}));

import { usePaymentReminder, type PaymentReminderData } from '../usePaymentReminder';
import { reminderCacheKey, type ReminderCache } from '../paymentReminder';
import { runLogoutResets } from '../../../lib/logoutReset';
import type { ReminderDue, ReminderResponse } from '../../spend/types';

// Момент «сейчас» фиксирован: TTL кэша и порог visibilitychange меряются Date.now()
const T0 = Date.UTC(2026, 11, 3, 12, 0, 0);
const AS_OF = '2026-12-03T12:00:00Z';
const CACHED_AS_OF = '2026-12-03T11:00:00Z';

// Владелец вкладки: readStoredUserId (реальный, из lib/offline) читает пару
// «cc_token + cc_user_id» из одного хранилища — без токена владельца нет вовсе
const ME = 'u1';
const OTHER = 'u2';
const keyOf = (owner: string) => reminderCacheKey(owner)!;

const dueRow = (over: Partial<ReminderDue> = {}): ReminderDue => ({
  kind: 'provider', key: 'deepseek', displayName: 'DeepSeek',
  nextPaymentDate: '2026-12-15', period: 'month', autoRenew: true,
  amount: 100, currency: 'USD', daysUntil: 1,
  ...over,
});

const resp = (over: Partial<ReminderResponse> = {}): ReminderResponse => ({
  asOf: AS_OF, today: '2026-12-03', due: [], totalDue: 0, hasMore: false, ...over,
});

const cacheOf = (over: Partial<ReminderCache> = {}): ReminderCache => ({
  asOf: CACHED_AS_OF, due: [dueRow({ key: 'glm', displayName: 'GLM', daysUntil: 0, nextPaymentDate: '2026-12-03' })],
  savedAt: T0 - 3_600_000, ...over,
});

const err = (status?: number): Error => Object.assign(new Error(status ? `HTTP ${status}` : 'offline'), { status });

// Состояние хука снимается на каждом рендере пробы: проверяем последнее показанное
let shown: PaymentReminderData | null | undefined;
function Probe() {
  shown = usePaymentReminder().data;
  return null;
}

function mountProbe() {
  installFakeDom();
  return mount(createElement(Probe));
}

async function settle(times = 20): Promise<void> {
  for (let i = 0; i < times; i++) await act(async () => { await Promise.resolve(); });
}

async function advance(ms: number): Promise<void> {
  await act(async () => { vi.advanceTimersByTime(ms); });
  await settle();
}

// Порог visibilitychange читает document.visibilityState: в фейк-DOM его нет вовсе —
// ставим явно (в реальном браузере его держит сам браузер)
function setVisibility(state: 'visible' | 'hidden'): void {
  (globalThis.document as unknown as { visibilityState: string }).visibilityState = state;
}

async function fireVisibility(): Promise<void> {
  await act(async () => {
    const listeners = (globalThis.document as unknown as { listeners: Record<string, Set<Function>> }).listeners['visibilitychange'];
    for (const fn of listeners ?? []) fn();
  });
}

const storedCache = (key = keyOf(ME)): ReminderCache | null => {
  const raw = lsStore.get(key);
  return raw ? (JSON.parse(raw) as ReminderCache) : null;
};

beforeEach(() => {
  shown = undefined;
  lsStore.clear();
  // Вход админа: токен и владелец в storage (без них readStoredUserId — null, кэша нет)
  lsStore.set('cc_token', 't');
  lsStore.set('cc_user_id', ME);
  // Сброс меж тестами: модульный lastCacheKey хука переживает тест — снимаем его тем же
  // путём, что и реальный выход из аккаунта (App зовёт runLogoutResets на logout)
  runLogoutResets();
  reminder.mockReset();
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});

afterEach(() => {
  vi.useRealTimers();
  uninstallFakeDom();
});

describe('usePaymentReminder — кэш, деградация и остановка опроса (R-К4)', () => {
  it('успех: показывает только видимые строки и пишет полный ответ в кэш владельца', async () => {
    reminder.mockResolvedValue(resp({ due: [dueRow({ daysUntil: 1 }), dueRow({ key: 'far', daysUntil: 2 })] }));
    const { root } = mountProbe();
    await settle();

    // «через 2 дня» в показ не идёт (visibleDue), в кэше остаётся: видимость пересчитывается при чтении
    expect(shown).toEqual({ due: [dueRow({ daysUntil: 1 })], fromCache: false, asOf: AS_OF });
    const stored = storedCache();
    expect(stored?.asOf).toBe(AS_OF);
    expect(stored?.due.map(d => d.key)).toEqual(['deepseek', 'far']);
    expect(stored?.savedAt).toBe(T0); // момент записи — «сейчас», из него меряется TTL
    void root.unmount();
  });

  it('ошибка сети при свежем кэше: показ из кэша с fromCache и его asOf', async () => {
    lsStore.set(keyOf(ME), JSON.stringify(cacheOf()));
    reminder.mockRejectedValue(err());
    const { root } = mountProbe();
    await settle();

    expect(shown).toEqual({ due: [dueRow({ key: 'glm', displayName: 'GLM', daysUntil: 0, nextPaymentDate: '2026-12-03' })], fromCache: true, asOf: CACHED_AS_OF });
    void root.unmount();
  });

  it('ошибка сети при кэше старше 24 ч: молчим (полосы нет, а не вчерашние данные)', async () => {
    lsStore.set(keyOf(ME), JSON.stringify(cacheOf({ savedAt: T0 - 24 * 3_600_000 - 60_000 })));
    reminder.mockRejectedValue(err());
    const { root } = mountProbe();
    await settle();

    expect(shown).toBe(null);
    void root.unmount();
  });

  it('403 (не админ / доступ снят): полосы нет, дальнейших запросов нет и ключ кэша удалён', async () => {
    // Кэш прежнего профиля есть — при снятом доступе он не должен остаться в хранилище
    lsStore.set(keyOf(ME), JSON.stringify(cacheOf()));
    reminder.mockRejectedValue(err(403));
    const { root } = mountProbe();
    await settle();
    expect(shown).toBe(null);
    expect(reminder).toHaveBeenCalledTimes(1);
    expect(lsStore.has(keyOf(ME)), '403 оставил кэш в хранилище').toBe(false);

    await advance(15 * 60_000); // плановый опрос по интервалу
    setVisibility('visible');
    await fireVisibility(); // и возврат в видимую вкладку
    expect(reminder).toHaveBeenCalledTimes(1);
    void root.unmount();
  });

  it('возврат в видимую вкладку: раньше 5 минут — не опрашиваем, ровно 5 минут — опрашиваем', async () => {
    reminder.mockResolvedValue(resp());
    const { root } = mountProbe();
    await settle();
    expect(reminder).toHaveBeenCalledTimes(1);

    setVisibility('visible');
    await advance(4 * 60_000 + 59_000); // 4:59 с момента последнего запроса
    await fireVisibility();
    expect(reminder).toHaveBeenCalledTimes(1);

    await advance(61_000); // стало 5:00 — порог достигнут
    await fireVisibility();
    expect(reminder).toHaveBeenCalledTimes(2);
    void root.unmount();
  });

  it('скрытую вкладку не опрашиваем даже после порога', async () => {
    reminder.mockResolvedValue(resp());
    const { root } = mountProbe();
    await settle();
    expect(reminder).toHaveBeenCalledTimes(1);

    setVisibility('hidden');
    await advance(10 * 60_000);
    await fireVisibility();
    expect(reminder).toHaveBeenCalledTimes(1);
    void root.unmount();
  });

  it('плановый опрос по интервалу 15 минут обновляет показ и кэш', async () => {
    reminder.mockResolvedValueOnce(resp({ due: [dueRow({ daysUntil: 1 })] }));
    reminder.mockResolvedValueOnce(resp({ asOf: '2026-12-03T12:15:00Z', due: [dueRow({ key: 'glm', displayName: 'GLM', daysUntil: 0, nextPaymentDate: '2026-12-03' })] }));
    const { root } = mountProbe();
    await settle();
    expect(shown?.asOf).toBe(AS_OF);

    await advance(15 * 60_000);
    expect(reminder).toHaveBeenCalledTimes(2);
    expect(shown).toEqual({ due: [dueRow({ key: 'glm', displayName: 'GLM', daysUntil: 0, nextPaymentDate: '2026-12-03' })], fromCache: false, asOf: '2026-12-03T12:15:00Z' });
    expect(storedCache()?.savedAt).toBe(T0 + 15 * 60_000);
    void root.unmount();
  });

  it('опоздавший ответ устаревшего поколения: ни состояния, ни кэша', async () => {
    let resolve1!: (v: ReminderResponse) => void;
    let resolve2!: (v: ReminderResponse) => void;
    reminder
      .mockImplementationOnce(() => new Promise<ReminderResponse>((r) => { resolve1 = r; }))
      .mockImplementationOnce(() => new Promise<ReminderResponse>((r) => { resolve2 = r; }));

    const { root } = mountProbe();
    await settle();
    expect(reminder).toHaveBeenCalledTimes(1);

    await advance(15 * 60_000); // новый запрос: поколение 1 устарело
    expect(reminder).toHaveBeenCalledTimes(2);

    resolve2(resp({ asOf: '2026-12-03T12:15:00Z', due: [dueRow({ key: 'live', displayName: 'Живой', daysUntil: 1 })] }));
    await settle();
    expect(shown?.due.map(d => d.key)).toEqual(['live']);

    resolve1(resp({ due: [dueRow({ key: 'stale', displayName: 'Устаревший', daysUntil: 1 })] })); // ответ первого запроса приходит ПОСЛЕ второго
    await settle();
    expect(shown?.due.map(d => d.key)).toEqual(['live']);
    expect(storedCache()?.due.map(d => d.key)).toEqual(['live']); // и кэш не затёрт опоздавшим
    void root.unmount();
  });

  it('размонтированный хук: поздний ответ не пишет ни состояния, ни кэша', async () => {
    let resolve1!: (v: ReminderResponse) => void;
    reminder.mockImplementationOnce(() => new Promise<ReminderResponse>((r) => { resolve1 = r; }));

    const { root } = mountProbe();
    await settle();
    expect(reminder).toHaveBeenCalledTimes(1);
    expect(shown).toBe(null);

    await act(async () => { root.unmount(); });
    resolve1(resp({ due: [dueRow({ key: 'late', displayName: 'Поздний', daysUntil: 1 })] }));
    await settle();
    expect(shown).toBe(null);
    expect(storedCache()).toBe(null);
  });
});

describe('кэш по владельцу: выход и смена аккаунта (F1-фронт п.1)', () => {
  it('смена аккаунта: чужой свежий кэш не читается (полосы нет, а не данные прежнего профиля)', async () => {
    // Кэш u1 свежий; вкладка теперь принадлежит u2 (то же изменение storage, что за
    // реальным повторным входом) — при ошибке сети u1-кэш показан быть не может
    lsStore.set(keyOf(ME), JSON.stringify(cacheOf()));
    lsStore.set('cc_user_id', OTHER);
    reminder.mockRejectedValue(err());
    const { root } = mountProbe();
    await settle();

    expect(shown).toBe(null);
    // и не затирается: чужой ключ нетронут (запись шла бы под ключом u2)
    expect(storedCache()?.savedAt).toBe(T0 - 3_600_000);
    void root.unmount();
  });

  it('выход (runLogoutResets — тот же путь, что у сторов модулей): ключ удалён', async () => {
    reminder.mockResolvedValue(resp({ due: [dueRow({ daysUntil: 1 })] }));
    const { root } = mountProbe();
    await settle();
    expect(storedCache()).not.toBe(null); // фаза «до»: кэш этого владельца записан

    runLogoutResets(); // App: cc-unauthorized и logout зовут ровно это после чистки storage
    expect(lsStore.has(keyOf(ME)), 'после выхода кэш прежнего владельца остался').toBe(false);
    void root.unmount();
  });

  it('читающая вкладка: кэш, поднятый без сети, тоже удалён при выходе (F2-фронт п.1)', async () => {
    // Ничего не записано этой вкладкой: данные были в хранилище, полоса поднялась из кэша.
    // Выход не должен оставить оплаты этого владельца — даже прочитанные, не записанные
    lsStore.set(keyOf(ME), JSON.stringify(cacheOf()));
    reminder.mockRejectedValue(err());
    const { root } = mountProbe();
    await settle();
    expect(shown?.fromCache).toBe(true); // фаза «до»: полоса действительно из кэша

    runLogoutResets();
    expect(lsStore.has(keyOf(ME)), 'после выхода прочитанный кэш прежнего владельца остался').toBe(false);
    void root.unmount();
  });

  it('выход с незавершённым запросом: поздний ответ не восстанавливает кэш и не применяет состояние (F3-фронт п.3)', async () => {
    // Запрос стартовал ДО выхода и ещё в полёте. Выход чистит ключ — но и делает
    // завершённую сессию запретом для её ответов: резолв после сброса не должен ни
    // вернуть ключ в хранилище, ни поднять показ (хук при этом ещё смонтирован).
    let resolve1!: (v: ReminderResponse) => void;
    reminder.mockImplementationOnce(() => new Promise<ReminderResponse>((r) => { resolve1 = r; }));

    const { root } = mountProbe();
    await settle();
    expect(reminder).toHaveBeenCalledTimes(1);
    expect(storedCache()).toBe(null); // фаза «до»: ответ ещё не пришёл, ключа нет

    runLogoutResets(); // App: выход при незавершённом запросе
    expect(lsStore.has(keyOf(ME))).toBe(false);
    resolve1(resp({ due: [dueRow({ key: 'late', displayName: 'Поздний', daysUntil: 1 })] }));
    await settle();

    expect(lsStore.has(keyOf(ME)), 'поздний ответ завершённой сессии вернул кэш').toBe(false);
    expect(shown).toBe(null); // и состояние не применено
    void root.unmount();
  });

  it('устаревший кэш (полоса молчит) при выходе тоже удалён: данных владельца не остаётся', async () => {
    // Показ из него не поднимается (TTL), но это всё ещё данные оплат владельца —
    // регистрация идёт по владельцу, а не по удачному чтению
    lsStore.set(keyOf(ME), JSON.stringify(cacheOf({ savedAt: T0 - 24 * 3_600_000 - 60_000 })));
    reminder.mockRejectedValue(err());
    const { root } = mountProbe();
    await settle();
    expect(shown).toBe(null); // фаза «до»: полосы нет, данные в хранилище есть
    expect(lsStore.has(keyOf(ME))).toBe(true);

    runLogoutResets();
    expect(lsStore.has(keyOf(ME)), 'после выхода устаревший кэш прежнего владельца остался').toBe(false);
    void root.unmount();
  });
});
