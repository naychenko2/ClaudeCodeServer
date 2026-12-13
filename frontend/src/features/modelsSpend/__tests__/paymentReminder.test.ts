import { describe, it, expect } from 'vitest';
import {
  applyClosePeriod, barLayout, cacheCaption, cacheFresh, closePeriodErrorText, multiReminderView,
  nextPeriodDate, parseCache, reminderCaption, reminderTone, shouldApply, singleReminderView,
  visibleDue, worstTone, REMINDER_CACHE_TTL_MS, type ReminderCache,
} from '../paymentReminder';
import type { PlanForecastDto, PlansResponse, ReminderDue } from '../../spend/types';
import { MOBILE_MAX, TABLET_MAX } from '../../../lib/breakpoints';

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

  it('подпись аккаунта: описание и aria-label берут accountLabel — две строки одного провайдера различаются', () => {
    const first = dueRow({ key: 'glm', displayName: 'z.ai', accountLabel: 'z.ai · основной' });
    const second = dueRow({ key: 'glm#2', displayName: 'z.ai', accountLabel: 'z.ai · ночные задачи' });
    expect(singleReminderView(first).description).toBe(`z.ai · основной · 100${NBSP}$ / мес.`);
    expect(singleReminderView(second).description).toBe(`z.ai · ночные задачи · 100${NBSP}$ / мес.`);
    expect(singleReminderView(first).description).not.toBe(singleReminderView(second).description);
    expect(singleReminderView(second).ariaLabel)
      .toBe('Напоминание об оплате: z.ai · ночные задачи, 100 долларов в месяц, оплата завтра');
    // сводка нескольких оплат остаётся без имён, как раньше
    expect(multiReminderView([first, second]).description).toBe('завтра 2');
  });

  it('accountLabel пустой или отсутствует — прежний displayName', () => {
    expect(singleReminderView(dueRow({ accountLabel: null })).description).toBe(`DeepSeek · 100${NBSP}$ / мес.`);
    expect(singleReminderView(dueRow({ accountLabel: '  ' })).description).toBe(`DeepSeek · 100${NBSP}$ / мес.`);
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

describe('worstTone — тон сводки по худшей строке', () => {
  it('сегодня/завтра — warning; просрочка в любой строке — danger', () => {
    expect(worstTone([dueRow({ daysUntil: 1 }), dueRow({ daysUntil: 0 })])).toBe('warning');
    expect(worstTone([dueRow({ daysUntil: 1 }), dueRow({ daysUntil: -4 })])).toBe('danger');
  });

  it('порядок входа не важен: худший daysUntil ищется по всем строкам', () => {
    expect(worstTone([dueRow({ daysUntil: -4 }), dueRow({ daysUntil: 1 })])).toBe('danger');
  });
});

describe('multiReminderView — сводка нескольких оплат (§5)', () => {
  const many = (days: number[]) => days.map((d, i) => dueRow({ daysUntil: d, key: `p${i}` }));

  it('«3 оплаты ждут подтверждения» + «просрочена 1 · сегодня 1 · завтра 1», подтверждения нет', () => {
    const v = multiReminderView(many([-2, 0, 1]));
    expect(v.title).toBe('3 оплаты ждут подтверждения');
    expect(v.description).toBe('просрочена 1 · сегодня 1 · завтра 1');
    expect(v.confirmable).toBe(false);
  });

  it('счёт по тонам, а не по входу: порядок групп фиксирован при любом порядке строк', () => {
    expect(multiReminderView(many([1, -1, 0])).description).toBe('просрочена 1 · сегодня 1 · завтра 1');
    expect(multiReminderView(many([0, 1])).description).toBe('сегодня 1 · завтра 1');
  });

  it('нулевых групп нет: только завтра — «завтра 2»', () => {
    const v = multiReminderView(many([1, 1]));
    expect(v.title).toBe('2 оплаты ждут подтверждения');
    expect(v.description).toBe('завтра 2');
  });

  it('несколько просроченных считаются одной группой', () => {
    expect(multiReminderView(many([-1, -3])).description).toBe('просрочена 2');
  });

  it('склонение числа: 5 оплат / 21 оплата', () => {
    expect(multiReminderView(many(Array.from({ length: 5 }, () => 0))).title).toBe('5 оплат ждут подтверждения');
    expect(multiReminderView(many(Array.from({ length: 21 }, () => 0))).title).toBe('21 оплата ждут подтверждения');
  });

  it('aria-label: заголовок и перечисление через запятую (не «·», который читается паузой)', () => {
    expect(multiReminderView(many([-1, 1])).ariaLabel)
      .toBe('Напоминание об оплате: 2 оплаты ждут подтверждения: просрочена 1, завтра 1');
  });
});

describe('cacheCaption — «данные на HH:MM» (§5)', () => {
  const p = (n: number) => String(n).padStart(2, '0');

  it('asOf (ISO-UTC) показывается локальным временем браузера, с ведущим нулём', () => {
    const iso = '2026-12-03T10:07:00Z';
    const d = new Date(iso);
    expect(cacheCaption(iso)).toBe(`данные на ${p(d.getHours())}:${p(d.getMinutes())}`);
  });

  it('нечитаемый asOf — пустая строка: подписи нет, полосу не роняем', () => {
    expect(cacheCaption('')).toBe('');
    expect(cacheCaption('не дата')).toBe('');
  });

  it('подпись — только при показе из кэша: живой ответ подписи не имеет (§3)', () => {
    const iso = '2026-12-03T10:07:00Z';
    const d = new Date(iso);
    expect(reminderCaption(true, iso)).toBe(`данные на ${p(d.getHours())}:${p(d.getMinutes())}`);
    expect(reminderCaption(false, iso)).toBe('');
  });
});

describe('barLayout — раскладка по ширине (§7)', () => {
  it('1280 — одна строка и широкая подпись «Оплачено — новый период»', () => {
    expect(barLayout(1280)).toEqual({ twoLine: false, confirmLabel: 'Оплачено — новый период', ghostAsIcon: false, confirmFullWidth: false });
  });

  it('планшетная полоса — одна строка, короткая «Оплачено», текстовый ghost', () => {
    expect(barLayout(MOBILE_MAX + 1)).toEqual({ twoLine: false, confirmLabel: 'Оплачено', ghostAsIcon: false, confirmFullWidth: false });
    expect(barLayout(TABLET_MAX)).toEqual({ twoLine: false, confirmLabel: 'Оплачено', ghostAsIcon: false, confirmFullWidth: false });
  });

  it('360 — две строки, кнопка на всю ширину, ghost — квадратная иконка', () => {
    expect(barLayout(360)).toEqual({ twoLine: true, confirmLabel: 'Оплачено', ghostAsIcon: true, confirmFullWidth: true });
  });

  it('границы — по токенам раскладки оболочки: MOBILE_MAX/MOBILE_MAX+1 и TABLET_MAX/TABLET_MAX+1', () => {
    expect(barLayout(MOBILE_MAX).twoLine).toBe(true);
    expect(barLayout(MOBILE_MAX + 1).twoLine).toBe(false);
    expect(barLayout(TABLET_MAX).confirmLabel).toBe('Оплачено');
    expect(barLayout(TABLET_MAX + 1).confirmLabel).toBe('Оплачено — новый период');
  });
});

describe('nextPeriodDate — предварительная дата для подписи диалога (§5)', () => {
  it('месяц: 15 декабря → 15 января следующего года', () => {
    expect(nextPeriodDate('2026-12-15', 'month')).toBe('2027-01-15');
  });

  it('неделя и год: +7 дней и +1 год', () => {
    expect(nextPeriodDate('2026-12-28', 'week')).toBe('2027-01-04');
    expect(nextPeriodDate('2026-12-15', 'year')).toBe('2027-12-15');
  });

  it('клиппинг дня на конец месяца, как AddMonths/AddYears в бэке', () => {
    expect(nextPeriodDate('2026-01-31', 'month')).toBe('2026-02-28');
    expect(nextPeriodDate('2024-02-29', 'year')).toBe('2025-02-28');
  });

  it('неизвестный период и битая дата — null: дату не выдумываем', () => {
    expect(nextPeriodDate('2026-12-15', 'десятилетие')).toBeNull();
    expect(nextPeriodDate('не дата', 'month')).toBeNull();
  });
});

describe('applyClosePeriod — дата тоста из ответа close-period (§5)', () => {
  const row = (over: Partial<PlanForecastDto> = {}): PlanForecastDto => ({
    kind: 'provider', key: 'deepseek', displayName: 'DeepSeek', hasPlan: true,
    autoRenew: true, nextPaymentDate: '2027-01-15', ...over,
  });
  const resp = (plans: PlanForecastDto[]): PlansResponse => ({ analyticsAvailable: true, plans, candidates: [] });

  it('дата того же плана (kind+key), а не первой строки ответа', () => {
    const r = resp([row({ key: 'other', nextPaymentDate: '2026-12-20' }), row()]);
    expect(applyClosePeriod(r, 'provider', 'deepseek')).toBe('2027-01-15');
  });

  it('плана другого kind в своей строке нет — берётся совпадение по kind и key', () => {
    const r = resp([row({ kind: 'subscription' }), row()]);
    expect(applyClosePeriod(r, 'provider', 'deepseek')).toBe('2027-01-15');
  });

  it('плана в ответе нет (его сняли) или даты нет — null: тост без даты', () => {
    expect(applyClosePeriod(resp([]), 'provider', 'deepseek')).toBeNull();
    expect(applyClosePeriod(resp([row({ nextPaymentDate: null })]), 'provider', 'deepseek')).toBeNull();
  });

  it('гонка подтверждений: опоздавший ответ раннего close-period не применяется — тот же shouldApply', () => {
    // первое подтверждение (gen=1) отвечает после второго (gen=2): его дата не идёт в тост
    const gen = 2;
    const late = applyClosePeriod(resp([row({ nextPaymentDate: '2026-12-20' })]), 'provider', 'deepseek');
    expect(shouldApply(1, gen)).toBe(false);
    // принятое поколение — своё
    expect(shouldApply(2, gen)).toBe(true);
    expect(shouldApply(1, gen) ? late : null).toBeNull();
  });
});

describe('closePeriodErrorText — человечный текст ошибки (§4)', () => {
  it('plan_not_found → «план уже удалён или недоступен», машинного кода в тексте нет', () => {
    const t = closePeriodErrorText('plan_not_found');
    expect(t).toBe('Не удалось отметить оплату: план уже удалён или недоступен. Данные не изменились.');
    expect(t).not.toContain('plan_not_found');
  });

  it('plan_conflict → «данные изменились — перечитайте планы», кода в тексте нет', () => {
    const t = closePeriodErrorText('plan_conflict');
    expect(t).toBe('Не удалось отметить оплату: данные изменились — перечитайте планы. Данные не изменились.');
    expect(t).not.toContain('plan_conflict');
  });

  it('billing_conflict → «модель оплаты изменилась — перечитайте планы» (Ф4, хвост 902eae43)', () => {
    const t = closePeriodErrorText('billing_conflict');
    expect(t).toBe('Не удалось отметить оплату: модель оплаты изменилась — перечитайте планы. Данные не изменились.');
    expect(t).toContain('модель оплаты');
    expect(t).not.toContain('сервер не ответил');
    expect(t).not.toContain('billing_conflict');
  });

  it('неизвестный код и пусто — общий «сервер не ответил»: чужой код в текст не просачивается', () => {
    expect(closePeriodErrorText('weird_code')).toBe('Не удалось отметить оплату: сервер не ответил. Данные не изменились.');
    expect(closePeriodErrorText('')).toBe('Не удалось отметить оплату: сервер не ответил. Данные не изменились.');
    expect(closePeriodErrorText(undefined)).toBe('Не удалось отметить оплату: сервер не ответил. Данные не изменились.');
    expect(closePeriodErrorText(null)).toBe('Не удалось отметить оплату: сервер не ответил. Данные не изменились.');
  });

  it('инвариант фразы: любой код заканчивается «Данные не изменились.» — диалог открыт, данные целы', () => {
    for (const code of ['plan_not_found', 'plan_conflict', 'weird', '', undefined, null]) {
      expect(closePeriodErrorText(code).endsWith('Данные не изменились.')).toBe(true);
    }
  });
});
