// Каркас глобальной полосы-напоминания об оплате (макет spend-payment-reminder.md,
// вариант А). ЧИСТЫЕ функции: ни DOM, ни сети — решение «показывать / каким тоном /
// какой текст» по лёгкому ответу GET /api/usage/plans?scope=reminder (Б5).
//
// Дни и «завтра/сегодня» приходят с сервера (daysUntil считает сервер в UTC-датах):
// локальные часы браузера «завтра/сегодня» не выводят. Отбор visibleDue на фронте —
// защита от возрастающего кэша: строка, вчерашняя «завтра», сегодня уже «через 2 дня»
// и показана не должна.

import { plural } from '../../lib/plural';
import { formatAmount } from './plans';
import type { ReminderDue } from '../spend/types';

export type ReminderTone = 'warning' | 'danger';

// Ключ кэша последнего успешного ответа (макет §8): { asOf, due, savedAt }
export const REMINDER_CACHE_KEY = 'cc_payment_reminder_v1';
// TTL кэша: при ошибке показываем кэш младше 24 ч, старше — молчим
export const REMINDER_CACHE_TTL_MS = 24 * 3_600_000;

// Строка кэша: due — те же ReminderDue, savedAt — момент записи (epoch мс, локальное
// время хранения: TTL меряется разницей moment - savedAt и не зависит от часов)
export interface ReminderCache {
  asOf: string;
  due: ReminderDue[];
  savedAt: number;
}

// Что показываем: только строки с daysUntil ≤ 1 (сегодня/завтра/просрочка).
// autoRenew=false сервер не отдаёт вовсе (платежа не будет — напоминать не о чем)
export function visibleDue(due: ReminderDue[]): ReminderDue[] {
  return due.filter(d => d.daysUntil <= 1);
}

// Тон по одной строке: сегодня/завтра — warning, просрочка — danger.
// Для нескольких — тон по худшей (есть просрочка → danger): худший daysUntil первый
// в сортировке сервера по дате, берём первую строку
export function reminderTone(daysUntil: number): ReminderTone {
  return daysUntil < 0 ? 'danger' : 'warning';
}

// «Оплата просрочена на 3 дня» — склоняющее число всегда положительное (|daysUntil|)
function overdueTitle(daysUntil: number): string {
  const n = Math.abs(daysUntil);
  return `Оплата просрочена на ${n} ${plural(n, 'день', 'дня', 'дней')}`;
}

// Полная родительная форма месяца для «дата в плане — 15 декабря» (макет §5):
// короткая форма formatDate («15 дек.») здесь не годится — текст дословный
const MONTHS_FULL = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];

function formatDateFull(iso: string): string {
  // DateOnly «ГГГГ-ММ-ДД»: читаем полями, без Date и часового пояса (как в plans.ts)
  const [, m, d] = iso.slice(0, 10).split('-').map(Number);
  return `${d} ${MONTHS_FULL[m - 1]}`;
}

// «100 долларов в месяц» для aria-label (макет §5): USD склоняем, другая валюта —
// код как есть; без валюты сумма в озвучке не нужна (число без единицы не читается)
function ariaAmount(d: ReminderDue): string | null {
  if (!d.currency) return null;
  const unitWord = d.currency === 'USD' ? plural(d.amount, 'доллар', 'доллара', 'долларов') : d.currency;
  const periodWord = { week: 'в неделю', month: 'в месяц', year: 'в год' }[d.period] ?? 'в период';
  return `${d.amount} ${unitWord} ${periodWord}`;
}

function whenText(daysUntil: number): string {
  if (daysUntil === 1) return 'оплата завтра';
  if (daysUntil === 0) return 'оплата сегодня';
  const n = Math.abs(daysUntil);
  return `оплата просрочена на ${n} ${plural(n, 'день', 'дня', 'дней')}`;
}

export interface SingleReminderView {
  title: string;
  description: string;
  ariaLabel: string;
  // Подтверждение «Оплачено — новый период» возможно только для одиночной оплаты;
  // при нескольких подтверждение — в разделе (макет §4), в К4 одиночный случай
  confirmable: boolean;
}

// Тексты одиночной оплаты по таблице §5 (дословно). Описание: «DeepSeek · 100 $ / мес.»;
// при просрочке дописывается «· дата в плане — 15 декабря». Сумма и период — тот же
// форматAmount, что в карточках планов (NBSP, «/ мес.»).
export function singleReminderView(due: ReminderDue): SingleReminderView {
  const title = due.daysUntil === 1 ? 'Оплата завтра' : due.daysUntil === 0 ? 'Оплата сегодня' : overdueTitle(due.daysUntil);
  const amountText = formatAmount(due.amount, { currency: due.currency, period: due.period });
  const description = due.daysUntil < 0
    ? `${due.displayName} · ${amountText} · дата в плане — ${formatDateFull(due.nextPaymentDate)}`
    : `${due.displayName} · ${amountText}`;
  const aria = ariaAmount(due);
  const ariaLabel = aria
    ? `Напоминание об оплате: ${due.displayName}, ${aria}, ${whenText(due.daysUntil)}`
    : `Напоминание об оплате: ${due.displayName}, ${whenText(due.daysUntil)}`;
  return { title, description, ariaLabel, confirmable: true };
}

// Разбор кэша: строка/не-объект/не-массив due/не-число savedAt → null без исключения
// (битый кэш не должен ронять полосу и весь экран)
export function parseCache(raw: string | null): ReminderCache | null {
  if (!raw) return null;
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object') return null;
  const o = obj as Partial<ReminderCache>;
  if (!Array.isArray(o.due) || typeof o.savedAt !== 'number' || !Number.isFinite(o.savedAt)) return null;
  return { asOf: typeof o.asOf === 'string' ? o.asOf : '', due: o.due, savedAt: o.savedAt };
}

// Свежесть кэша: TTL 24 ч строго; ровно на границе ещё свежий, за границей — нет
export function cacheFresh(savedAt: number, nowMs: number): boolean {
  return nowMs - savedAt <= REMINDER_CACHE_TTL_MS;
}

// Конкурентность опроса: каждый запрос получает номер поколения; применяется только
// ответ последнего поколения — устаревший не пишет ни состояние, ни кэш
export function shouldApply(generation: number, current: number): boolean {
  return generation === current;
}
