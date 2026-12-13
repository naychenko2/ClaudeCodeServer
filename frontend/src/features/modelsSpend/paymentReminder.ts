// Каркас глобальной полосы-напоминания об оплате (макет spend-payment-reminder.md,
// вариант А). ЧИСТЫЕ функции: ни DOM, ни сети — решение «показывать / каким тоном /
// какой текст» по лёгкому ответу GET /api/usage/plans?scope=reminder (Б5).
//
// Дни и «завтра/сегодня» приходят с сервера (daysUntil считает сервер в UTC-датах):
// локальные часы браузера «завтра/сегодня» не выводят. Отбор visibleDue на фронте —
// защита от возрастающего кэша: строка, вчерашняя «завтра», сегодня уже «через 2 дня»
// и показана не должна.

import { MOBILE_MAX, TABLET_MAX } from '../../lib/breakpoints';
import { plural } from '../../lib/plural';
import { formatAmount } from './plans';
import type { PlansResponse, ReminderDue } from '../spend/types';

export type ReminderTone = 'warning' | 'danger';

// Ключ кэша последнего успешного ответа (макет §8): { asOf, due, savedAt }.
// Ключ — по владельцу: имена, даты и суммы прежнего аккаунта не должны пережить
// выход и смену аккаунта (тот же приём, что пассивный кэш: id владельца кодируется,
// «:» в нём не сливает диапазоны двух владельцев). Нет владельца — нет кэша:
// читать и писать некому, чужой кэш под общим ключом не подменяет свой.
export const REMINDER_CACHE_BASE = 'cc_payment_reminder_v1';
export function reminderCacheKey(owner: string | null): string | null {
  return owner ? `${REMINDER_CACHE_BASE}:${encodeURIComponent(owner)}` : null;
}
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

// Полная дата месяца для текстов §5; withYear — для диалога и тоста («15 января 2027»)
export function formatDateFull(iso: string, withYear = false): string {
  // DateOnly «ГГГГ-ММ-ДД»: читаем полями, без Date и часового пояса (как в plans.ts)
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  return withYear ? `${d} ${MONTHS_FULL[m - 1]} ${y}` : `${d} ${MONTHS_FULL[m - 1]}`;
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

// Подпись строки — подпись АККАУНТА (accountLabel из реестра — готовая человеческая
// подпись вида «z.ai · ночные задачи»); у старого бэка её нет — displayName плана.
// Склейки с именем провайдера нет: иначе у двух аккаунтов одного провайдера подпись
// задвоилась бы, а строку напоминания нужно различать по подписи
export function reminderAccountName(d: ReminderDue): string {
  return d.accountLabel?.trim() || d.displayName;
}

// Тексты одиночной оплаты по таблице §5 (дословно). Описание: «DeepSeek · 100 $ / мес.»;
// при просрочке дописывается «· дата в плане — 15 декабря». Сумма и период — тот же
// форматAmount, что в карточках планов (NBSP, «/ мес.»).
export function singleReminderView(due: ReminderDue): SingleReminderView {
  const title = due.daysUntil === 1 ? 'Оплата завтра' : due.daysUntil === 0 ? 'Оплата сегодня' : overdueTitle(due.daysUntil);
  const amountText = formatAmount(due.amount, { currency: due.currency, period: due.period });
  const name = reminderAccountName(due);
  const description = due.daysUntil < 0
    ? `${name} · ${amountText} · дата в плане — ${formatDateFull(due.nextPaymentDate)}`
    : `${name} · ${amountText}`;
  const aria = ariaAmount(due);
  const ariaLabel = aria
    ? `Напоминание об оплате: ${name}, ${aria}, ${whenText(due.daysUntil)}`
    : `Напоминание об оплате: ${name}, ${whenText(due.daysUntil)}`;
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

// === К5: сводка нескольких оплат, подпись кэша, раскладка по ширине, close-period ===

// Тон по худшей строке (макет §4): есть просрочка → danger. Худшая — минимальный
// daysUntil: порядок сортировки сервера (по дате) не предполагаем — берём минимум
export function worstTone(due: ReminderDue[]): ReminderTone {
  return reminderTone(due.reduce((min, d) => Math.min(min, d.daysUntil), 0));
}

export interface MultiReminderView {
  title: string;
  description: string;
  ariaLabel: string;
  // Подтверждение — только в разделе (макет §4): полоса-сводка кнопки «Оплачено» не даёт
  confirmable: false;
}

// Группы сводки §5 в фиксированном порядке: «просрочена · сегодня · завтра». Нулевые
// группы не пишутся: «просрочена 0» — шум, а не факт; порядок оставшихся не меняется
const MULTI_GROUPS: { label: string; test: (d: ReminderDue) => boolean }[] = [
  { label: 'просрочена', test: d => d.daysUntil < 0 },
  { label: 'сегодня', test: d => d.daysUntil === 0 },
  { label: 'завтра', test: d => d.daysUntil === 1 },
];

// «3 оплаты ждут подтверждения» + «просрочена 1 · сегодня 1 · завтра 1» (макет §5).
// Счётчик — по строкам due (их уже отобрал visibleDue): просроченных, сегодняшних и
// завтрашних. В озвучке перечисление через запятую: «·» скринридер читает как паузу
export function multiReminderView(due: ReminderDue[]): MultiReminderView {
  const n = due.length;
  const title = `${n} ${plural(n, 'оплата', 'оплаты', 'оплат')} ждут подтверждения`;
  const parts = MULTI_GROUPS
    .map(g => ({ label: g.label, count: due.filter(g.test).length }))
    .filter(g => g.count > 0)
    .map(g => `${g.label} ${g.count}`);
  return {
    title,
    description: parts.join(' · '),
    ariaLabel: `Напоминание об оплате: ${title}: ${parts.join(', ')}`,
    confirmable: false,
  };
}

// Подпись — только при показе из кэша (макет §3): живой ответ подписи не имеет, «старые»
// данные за свежие не выдаются и в строке живого ответа не появляются
export function reminderCaption(fromCache: boolean, asOf: string): string {
  return fromCache ? cacheCaption(asOf) : '';
}

// «данные на 10:12» (макет §5): asOf — ISO-UTC момента расчёта сервером, показываем
// локальное время браузера (админу важно, когда данные были у него), HH:MM с ведущим нулём.
// Нечитаемый asOf — пустая строка: подписи нет, полоса остаётся
export function cacheCaption(asOf: string): string {
  const t = Date.parse(asOf);
  if (!Number.isFinite(t)) return '';
  const d = new Date(t);
  return `данные на ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export interface BarLayout {
  // ≤ MOBILE_MAX: две строки — «лампа + текст», ниже действия (макет §7)
  twoLine: boolean;
  // Широкая подпись кнопки — только выше TABLET_MAX; ниже — «Оплачено» с полным aria-label
  confirmLabel: string;
  // ≤ MOBILE_MAX: «Открыть планы» — квадратная IconButton (тач-цель 40)
  ghostAsIcon: boolean;
  // ≤ MOBILE_MAX: кнопка подтверждения на всю ширину строки
  confirmFullWidth: boolean;
}

// Раскладка по ширине окна (§7): полосы — те же токены, что у раскладки оболочки
// (≤ MOBILE_MAX | ≤ TABLET_MAX | выше), своих чисел нет: иначе на 601–700 полоса
// рисовалась бы «планшетной» при мобильной оболочке.
export function barLayout(width: number): BarLayout {
  if (width <= MOBILE_MAX) return { twoLine: true, confirmLabel: 'Оплачено', ghostAsIcon: true, confirmFullWidth: true };
  if (width <= TABLET_MAX) return { twoLine: false, confirmLabel: 'Оплачено', ghostAsIcon: false, confirmFullWidth: false };
  return { twoLine: false, confirmLabel: 'Оплачено — новый период', ghostAsIcon: false, confirmFullWidth: false };
}

function lastDayOfUTC(y: number, monthIndex: number): number {
  // день 0 следующего месяца = последний день этого (тот же приём, что Date.UTC без часовых поясов)
  return new Date(Date.UTC(y, monthIndex + 1, 0)).getUTCDate();
}

// Предварительная дата следующей оплаты для подписи диалога (§5): календарный сдвиг на
// период на клиенте от даты плана (DateOnly читаем полями, без часовых поясов, как в
// plans.ts) — тот же цикл, что считает бэк (PlanForecast: AddMonths/AddYears/AddDays, а не
// «30 дней»; 31-е клипует на конец месяца). Авторитетна дата, которую вернул close-period:
// разошлись — тост показывает серверную
export function nextPeriodDate(iso: string, period: string): string | null {
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) return null;
  if (m < 1 || m > 12 || d < 1 || d > lastDayOfUTC(y, m - 1)) return null;
  if (period === 'week') {
    const dt = new Date(Date.UTC(y, m - 1, d));
    dt.setUTCDate(dt.getUTCDate() + 7); // перенос через месяц считает Date, а не «30 дней»
    const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(dt.getUTCDate()).padStart(2, '0');
    return `${dt.getUTCFullYear()}-${mm}-${dd}`;
  }
  let ny = y;
  let mi = m - 1;
  if (period === 'month') {
    mi += 1;
    if (mi === 12) { mi = 0; ny += 1; }
  } else if (period === 'year') {
    ny += 1;
  } else {
    return null; // неизвестный период — дату не выдумываем
  }
  const dd = String(Math.min(d, lastDayOfUTC(ny, mi))).padStart(2, '0');
  return `${ny}-${String(mi + 1).padStart(2, '0')}-${dd}`;
}

// Дата следующей оплаты из ответа close-period (тост §5): строка того же плана (kind+key).
// Плана в ответе нет (его сняли) — null: тост без даты, выдумывать нечего
export function applyClosePeriod(resp: PlansResponse, kind: string, key: string): string | null {
  const row = (resp.plans ?? []).find(p => p.kind === kind && p.key === key);
  return row?.nextPaymentDate ?? null;
}

// Тост об успешном close-period (§5): один текст для полосы и для диалога плана —
// подтверждение оплаты в любом месте раздела выглядит одинаково (дефект 05bf1231).
// Дата — авторитетная из ответа close-period; её нет (план снят) — про направление,
// дату не выдумываем.
export function closePeriodToast(nextDate: string | null): { title: string; body: string } {
  return {
    title: 'Оплата отмечена',
    body: nextDate ? `Следующая — ${formatDateFull(nextDate, true)}.` : 'Следующая дата — в планах провайдеров.',
  };
}

// Текст ошибки close-period для диалога (§4): машинный код сервера (plan_not_found,
// plan_conflict) в текст не идёт — человек читает, что произошло и что делать. Диалог
// остаётся открытым, данные не меняются: конец фразы об этом говорит прямо.
// Неизвестный код (пусто/чужой) — общий текст: машинный код в интерфейс не просачивается.
export function closePeriodErrorText(code?: string | null): string {
  // billing_conflict — не «сервер не ответил»: модель оплаты изменилась, и причина
  // называется (хвост 902eae43)
  const reason = code === 'plan_not_found' ? 'план уже удалён или недоступен'
    : code === 'plan_conflict' ? 'данные изменились — перечитайте планы'
    : code === 'billing_conflict' ? 'модель оплаты изменилась — перечитайте планы'
    : 'сервер не ответил';
  return `Не удалось отметить оплату: ${reason}. Данные не изменились.`;
}
