import { describe, it, expect } from 'vitest';
import {
  cacheFresh, parseCache, reminderTone, shouldApply, singleReminderView, visibleDue,
  REMINDER_CACHE_TTL_MS, type ReminderCache,
} from '../paymentReminder';
import type { ReminderDue } from '../../spend/types';

// Каркас полосы-напоминания (макет spend-payment-reminder.md §3–§5, §8): чистые
// функции — отбор видимых строк, тон, дословность текстов §5, разбор и свежесть кэша,
// отбрасывание устаревшего поколения. Дни приходят с сервера: здесь их не пересчитываем.

// неразрывный пробел «100 $» — как в форматтерах планов (formatAmount)
const NBSP = String.fromCharCode(0xA0);

const dueRow = (over: Partial<ReminderDue> = {}): ReminderDue => ({
  kind: 'provider', key: 'deepseek', displayName: 'DeepSeek',
  nextPaymentDate: '2026-12-15', period: 'month', autoRenew: true,
  amount: 100, currency: 'USD', daysUntil: 1,
  ...over,
});

describe('visibleDue — показываем только дни оплаты и просрочку', () => {
  it('завтра (1) и сегодня (0) остаются', () => {
    const rows = [dueRow({ daysUntil: 1 }), dueRow({ daysUntil: 0 })];
    expect(visibleDue(rows)).toEqual(rows);
  });

  it('просрочка (-1) остаётся: просрочка — состояние, а не повод спрятать', () => {
    const rows = [dueRow({ daysUntil: -1 })];
    expect(visibleDue(rows)).toEqual(rows);
  });

  it('через 2 дня — не показываем (граница ровно 1)', () => {
    expect(visibleDue([dueRow({ daysUntil: 2 })])).toEqual([]);
  });

  it('возрастающий кэш: вчерашняя «завтра» (daysUntil уже 2) отсекается на фронте', () => {
    const rows = [dueRow({ daysUntil: 2 }), dueRow({ daysUntil: 0 })];
    expect(visibleDue(rows)).toEqual([rows[1]]);
  });
});

describe('reminderTone — warning для сегодня/завтра, danger для просрочки', () => {
  it('завтра и сегодня — warning', () => {
    expect(reminderTone(1)).toBe('warning');
    expect(reminderTone(0)).toBe('warning');
  });

  it('просрочка — danger', () => {
    expect(reminderTone(-1)).toBe('danger');
    expect(reminderTone(-30)).toBe('danger');
  });
});

describe('singleReminderView — тексты §5 дословно', () => {
  it('завтра: «Оплата завтра», описание «DeepSeek · 100 $ / мес.», подтверждение возможно', () => {
    const v = singleReminderView(dueRow({ daysUntil: 1 }));
    expect(v.title).toBe('Оплата завтра');
    expect(v.description).toBe(`DeepSeek · 100${NBSP}$ / мес.`);
    expect(v.confirmable).toBe(true);
  });

  it('сегодня: «Оплата сегодня»', () => {
    const v = singleReminderView(dueRow({ daysUntil: 0, nextPaymentDate: '2026-12-03' }));
    expect(v.title).toBe('Оплата сегодня');
    expect(v.description).toBe(`DeepSeek · 100${NBSP}$ / мес.`);
  });

  it('просрочка 3: заголовок со склонением, описание с датой в плане (полный месяц)', () => {
    const v = singleReminderView(dueRow({ daysUntil: -3, nextPaymentDate: '2026-12-15' }));
    expect(v.title).toBe('Оплата просрочена на 3 дня');
    expect(v.description).toBe(`DeepSeek · 100${NBSP}$ / мес. · дата в плане — 15 декабря`);
  });

  it('склонения чисел: 1 день / 5 дней / 21 день (тот же plural, что везде в UI)', () => {
    expect(singleReminderView(dueRow({ daysUntil: -1 })).title).toBe('Оплата просрочена на 1 день');
    expect(singleReminderView(dueRow({ daysUntil: -5 })).title).toBe('Оплата просрочена на 5 дней');
    expect(singleReminderView(dueRow({ daysUntil: -21 })).title).toBe('Оплата просрочена на 21 день');
  });

  it('aria-label полной формы (§5): имя, сумма склонённо, когда', () => {
    const v = singleReminderView(dueRow({ daysUntil: 1 }));
    expect(v.ariaLabel).toBe('Напоминание об оплате: DeepSeek, 100 долларов в месяц, оплата завтра');
    expect(singleReminderView(dueRow({ daysUntil: 0, nextPaymentDate: '2026-12-03' })).ariaLabel)
      .toBe('Напоминание об оплате: DeepSeek, 100 долларов в месяц, оплата сегодня');
    expect(singleReminderView(dueRow({ daysUntil: -3 })).ariaLabel)
      .toBe('Напоминание об оплате: DeepSeek, 100 долларов в месяц, оплата просрочена на 3 дня');
  });

  it('без валюты сумма в озвучке не нужна, текст полосы остаётся', () => {
    const v = singleReminderView(dueRow({ daysUntil: 1, currency: null }));
    expect(v.ariaLabel).toBe('Напоминание об оплате: DeepSeek, оплата завтра');
    expect(v.description).toContain('DeepSeek');
  });
});

describe('parseCache — битая форма не роняет полосу', () => {
  const saved: ReminderCache = { asOf: '2026-12-03T10:00:00Z', due: [dueRow()], savedAt: 1_000 };

  it('валидная строка разбирается', () => {
    expect(parseCache(JSON.stringify(saved))).toEqual(saved);
  });

  it('пустая/отсутствующая строка — null', () => {
    expect(parseCache(null)).toBeNull();
    expect(parseCache('')).toBeNull();
  });

  it('битый JSON, не-объект, не-массив due, не-число savedAt — null без исключения', () => {
    expect(parseCache('{')).toBeNull();
    expect(parseCache('"строка"')).toBeNull();
    expect(parseCache(JSON.stringify({ due: 'не массив', savedAt: 1 }))).toBeNull();
    expect(parseCache(JSON.stringify({ due: [], savedAt: 'завтра' }))).toBeNull();
  });
});

describe('cacheFresh — TTL ровно 24 ч', () => {
  const NOW = 10_000_000;

  it('23:59 — свежий', () => {
    expect(cacheFresh(NOW - (24 * 3_600_000 - 60_000), NOW)).toBe(true);
  });

  it('24:01 — уже нет', () => {
    expect(cacheFresh(NOW - (24 * 3_600_000 + 60_000), NOW)).toBe(false);
  });

  it('граница ровно 24 ч — ещё свежий (TTL включительно)', () => {
    expect(cacheFresh(NOW - REMINDER_CACHE_TTL_MS, NOW)).toBe(true);
  });
});

describe('shouldApply — применяется только последнее поколение', () => {
  it('устаревшее поколение — false; текущее — true', () => {
    expect(shouldApply(1, 2)).toBe(false);
    expect(shouldApply(2, 2)).toBe(true);
  });

  it('опоздавший ответ первого запроса не пишет состояние: при генерации 2 он отброшен', () => {
    // гонка двух опросов: первый (gen=1) отвечает после второго (gen=2)
    expect(shouldApply(1, 2)).toBe(false);
    // сам второй — принят
    expect(shouldApply(2, 2)).toBe(true);
  });
});
