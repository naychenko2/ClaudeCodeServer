// Форматирование планов и прогнозов (вариант Г, макет «Планы и прогнозы», разделы
// «Г · Как показать прогноз», «Г · Как дополнить карточку подписки», «Состояния и
// тексты»). ЧИСТЫЕ функции: ни DOM, ни сети — тексты и режимы рисуются по срезу
// GET /api/usage/plans.
//
// Правило разреза: фронт НЕ выводит диагноз из чисел и НЕ пересчитывает прогноз —
// статус, точки, crossingAt и pctAtReset приходят с сервера (PlanVerdicts /
// WindowForecast, шаг Б3–Б4). Проценты DTO — 0..100: повторного умножения здесь нет;
// единственное исключение по природе — unusedShare, доля 0..1 (серверная MoneyForecast.
// UnusedShare), перевод в проценты — ровно в этом месте.

import { MOBILE_MAX } from '../../lib/breakpoints';
import { providerKeyOf } from '../../lib/models';
import type {
  PlanCandidateDto, PlanForecastDto, PlanKind, PlanPeriod, PlanReasonCode, PlanRemainingSource, PlanUnit, PlanUpsertDto, PlanVerdictCode, PlansResponse,
  ProviderBillingModel, ProviderBillingRowDto, ProviderBillingSliceDto, WindowForecastDto,
} from '../spend/types';

// Неразрывный пробел между числом и единицей (макет: «100 $», «91 %»)
const NBSP = String.fromCharCode(0xA0);

const MONTHS_SHORT = ['янв.', 'фев.', 'мар.', 'апр.', 'мая', 'июн.', 'июл.', 'авг.', 'сент.', 'окт.', 'нояб.', 'дек.'];

// Единицы плана → подпись суммы/лимита. Деньги — символ валюты плана (макет: «100 $
// / мес.», выбор валюты USD c меткой «$»); неизвестный код — как есть, RUB зарезервирован
const CURRENCY_SYMBOL: Record<string, string> = { USD: '$' };
const UNIT_SUFFIX: Record<PlanUnit, string> = { money: '$', tokens: 'токенов', requests: 'запросов', quota: '' };
const PERIOD_SUFFIX: Record<string, string> = { week: ' / нед.', month: ' / мес.', year: ' / год' };

export type PlanTone = 'success' | 'danger' | 'warning' | 'neutral';

// Число-вердикт: текст + тон (иконка по тону — на стороне вёрстки, макет «Тон вердикта»).
// basis — основание («По снимкам за N дней»), отдельная подпись под вердиктом, не часть
// текста вердикта (примечание макета к «примерно наполовину»).
// note — сноска под оценкой («Прогноз — оценка, не гарантия.»): только у состояний, где
// сервер ДАЛ оценку (даты, сумма к оплате, средняя утилизация); у состояний без прогноза
// сноски нет — она обещала бы оценку, которой нет
export interface PlanVerdictView {
  text: string;
  tone: PlanTone;
  basis?: string;
  note?: string;
}

export type ForecastSummaryKind = 'dates' | 'remaining' | 'quota' | 'none';

// Сводка строки «Планы провайдеров» по варианту Г: даты исчерпания и оплаты, либо
// ожидаемый остаток к оплате, либо средняя утилизация квоты, либо ничего. Диагноз не
// выводится: kind берётся из серверного verdict.
export interface ForecastSummary {
  kind: ForecastSummaryKind;
  // dates: дата исчерпания (etaDate) и дата оплаты
  exhaustionDate?: string;
  paymentDate?: string;
  // «Не хватит примерно на N дней» — разница, которую дал сервер (etaDate→payment),
  // не пересчёт фронта; при отсутствии пары — полная строка вердикта без отметок
  gapText?: string;
  // remaining: «≈ 48 $» и «Около N % лимита» — только когда значения есть
  amountText?: string;
  shareText?: string;
  // quota: «91 %» и «в среднем за N дней»
  pctText?: string;
  avgText?: string;
  // fallback для состояний без графической сводки и для «без достоверной пары»
  verdictText?: string;
}

// Режим графика окна (макет «Г · Как показать прогноз»): none — без пунктира и даты
// исчерпания (показывается прежняя история дневных пиков); crossing — пунктир до
// пересечения 100%, точка обведена, «Предел ≈ 5 дек.»; enough — пунктир обрывается на
// сбросе, «Лимита должно хватить до сброса»; pointsOnly — только фактические снимки.
export type WindowForecastMode = 'crossing' | 'enough' | 'pointsOnly' | 'none';

export interface WindowForecastView {
  mode: WindowForecastMode;
  crossingDate: string | null;
  enoughText: string | null;
  resetDate: string | null;
}

// === Даты ===
// DateOnly-строка «ГГГГ-ММ-ДД» без времени: читаем полями, не Date — часовой пояс к
// календарной дате не применяем (макет: «брать календарный день цикла от сервера, не
// переводить DateOnly в пользовательский часовой пояс»).

function dateParts(iso: string): { y: number; m: number; d: number } {
  // DateOnly «ГГГГ-ММ-ДД» и ISO-момент «…T…Z» — дата всегда первые 10 символов
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  return { y, m, d };
}

function sameDay(a: { y: number; m: number; d: number }, b: Date): boolean {
  return a.y === b.getFullYear() && a.m === b.getMonth() + 1 && a.d === b.getDate();
}

// Календарная разница в днях через Date.UTC — без тиражей времени и без DST
function daysBetween(fromIso: string, toIso: string): number {
  const a = dateParts(fromIso);
  const b = dateParts(toIso);
  return Math.round((Date.UTC(b.y, b.m - 1, b.d) - Date.UTC(a.y, a.m - 1, a.d)) / 86_400_000);
}

// Полная форма для текстов вердикта (макет: «за 3 дня до платежа», «за последние
// 7 дней», «за 8 дней», «за 4 дня»)
function daysWord(n: number): string {
  const abs = Math.abs(n);
  const tens = abs % 100;
  const ones = tens % 10;
  if (tens >= 11 && tens <= 14) return 'дней';
  if (ones === 1) return 'день';
  if (ones >= 2 && ones <= 4) return 'дня';
  return 'дней';
}

// Сжатая форма для строки даты (макет: «через 12 дн.», «просрочено 3 дн.»);
// «1 день» не сжимается
function daysWordDate(n: number): string {
  const abs = Math.abs(n);
  return abs % 10 === 1 && abs % 100 !== 11 ? 'день' : 'дн.';
}

// «15 дек.»; год — только не текущий (текущий год в строке плана не нужен)
export function formatDate(iso: string, today: Date): string {
  const { y, m, d } = dateParts(iso);
  const base = `${d} ${MONTHS_SHORT[m - 1]}`;
  return y === today.getFullYear() ? base : `${base} ${y} г.`;
}

// «оплата 15 дек. · через 12 дн.»; для завершённого срока — «просрочено 3 дн.» /
// «срок прошёл» (меньше суток просрочки — «срок прошёл», не «просрочено 0 дн.»)
export function formatPaymentDate(iso: string, today: Date): string {
  const date = formatDate(iso, today);
  if (sameDay(dateParts(iso), today)) return `оплата ${date} · сегодня`;
  const diff = daysBetween(ymd(today), iso);
  if (diff > 0) return `оплата ${date} · через ${diff} ${daysWordDate(diff)}`;
  const past = -diff;
  if (past >= 1) return `оплата ${date} · просрочено ${past} ${daysWordDate(past)}`;
  return `оплата ${date} · срок прошёл`;
}

function ymd(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// === Суммы и проценты ===

function trimNumber(v: number): string {
  return String(v);
}

// «100 $ / мес.», «≈ 48 $», «0 $»; отсутствующая сумма — «Сумма не задана».
// Ноль отличается от отсутствующей. Для money валюта — Currency плана (дефолт $);
// tokens/requests — свои единицы, знак валюты к ним не применяется.
export function formatAmount(value: number | null | undefined, opts: {
  unit?: PlanUnit | null;
  currency?: string | null;
  approx?: boolean;
  period?: string | null;
} = {}): string {
  if (value === null || value === undefined) return 'Сумма не задана';
  const unit = opts.unit ?? 'money';
  const suffix = unit === 'money' ? (opts.currency ? CURRENCY_SYMBOL[opts.currency] ?? opts.currency : '$') : UNIT_SUFFIX[unit];
  const approx = opts.approx ? '≈ ' : '';
  const period = opts.period ? PERIOD_SUFFIX[opts.period] ?? '' : '';
  return `${approx}${trimNumber(value)}${NBSP}${suffix}${period}`;
}

// «91 %» — вход уже проценты 0..100 из DTO; умножения нет
export function formatPct(value: number | null | undefined): string {
  if (value === null || value === undefined) return '';
  return `${Math.round(value)}${NBSP}%`;
}

// «Сброс 5 дек.» — дата сброса окна
export function formatResetDate(iso: string, today: Date): string {
  return `Сброс ${formatDate(iso, today)}`;
}

// === Вердикты ===

// Тон вердикта — по таблице «Тон вердикта» макета: success — «Хватит»; danger — «Кончится
// раньше» и просрочка; warning — «Впритык», неиспользованный лимит, непродление, высокая и
// низкая утилизация квоты, разошедшиеся валюты; neutral — нехватка данных и нейтральные
// случаи. Неизвестный статус — neutral: новый код на бэке не должен кричать проблемой.
// Иконка и цвет — на стороне вёрстки по тону; смысл несёт текст
export function planTone(verdict: PlanVerdictCode | string | null | undefined): PlanTone {
  switch (verdict) {
    case 'ok': return 'success';
    case 'exhaust_before_payment':
    case 'overdue': return 'danger';
    case 'tight':
    case 'unused_limit':
    case 'not_renewed':
    case 'currency_mismatch':
    case 'quota_high':
    case 'quota_low': return 'warning';
    default: return 'neutral';
  }
}

// 16 строк таблицы «Состояния и тексты» — шаблоны дословно, переменные подставляются.
// no_forecast для unit='quota' — строка «Подписка на окнах квоты»: к квотным планам
// «не задан лимит или остаток» не относится. Неизвестный статус — нейтральная строка,
// без падения и без выдуманного диагноза. Тон — planTone: единственный источник тона,
// вердикт и иконка не могут разойтись
export function planVerdict(row: PlanForecastDto, today: Date): PlanVerdictView {
  // Расход Spend ведётся по провайдеру, а не по аккаунту: у провайдера с несколькими
  // аккаунтами прогноза по расходу нет — вместо общей фразы «прогноз недоступен»
  // называем причину (спека «План и оплата — у каждого аккаунта свои»). Только режим
  // «по расходу»: в «подписке» прогноза по расходу нет вовсе, и текст вытеснял бы
  // вердикт про остаток (дефект 7c6212be)
  if (isUsageModel(row)
      && row.spendPerAccountUnavailable
      && (row.verdict === 'remaining_unknown' || row.verdict === 'insufficient_data' || row.verdict === 'no_forecast')) {
    return { text: 'Прогноз по расходу недоступен: расход ведётся по провайдеру, а не по аккаунту.', tone: 'neutral' };
  }
  // Режим «по расходу» — свой словарь текстов: ни слова «оплата», ни «до оплаты»,
  // ни сравнения с платежом (макет «Полоса и переходные состояния», волна 2)
  if (isUsageModel(row)) return usageVerdict(row, today);
  const payment = row.nextPaymentDate ? formatDate(row.nextPaymentDate, today) : null;
  const tone = planTone(row.verdict);
  switch (row.verdict) {
    case 'ok': {
      // «Хватит до оплаты — к 15 декабря останется ≈ 32 $.»
      if (row.remainingAtPayment === null || row.remainingAtPayment === undefined || !payment) {
        return { text: 'Хватит до оплаты.', tone, note: FORECAST_NOTE };
      }
      return {
        text: `Хватит до оплаты — к ${payment} останется ${formatAmount(row.remainingAtPayment, { unit: row.unit, currency: row.currency, approx: true })}.`,
        tone,
        note: FORECAST_NOTE,
      };
    }
    case 'exhaust_before_payment': {
      // «Кончится раньше оплаты: около 12 декабря, за 3 дня до платежа.» — дата и
      // разница из данных прогноза; без достоверной пары — полный вердикт без отметок
      if (row.etaDate && row.nextPaymentDate) {
        const gap = daysBetween(row.etaDate, row.nextPaymentDate);
        return {
          text: `Кончится раньше оплаты: около ${formatDate(row.etaDate, today)}, за ${gap} ${daysWord(gap)} до платежа.`,
          tone,
          note: FORECAST_NOTE,
        };
      }
      return { text: 'Кончится раньше оплаты.', tone, note: FORECAST_NOTE };
    }
    case 'tight':
      // Оценка «до дня оплаты» есть — даты исчерпания при этом нет («не получает
      // вымышленную дату»)
      return { text: 'Впритык: хватит примерно до дня оплаты.', tone, note: FORECAST_NOTE };
    case 'unused_limit': {
      // «К оплате останется неиспользованным ≈ 48 $ (около 24 % лимита).» — доля
      // неизвестна: вторая строка не дописывается
      const amount = formatAmount(row.remainingAtPayment, { unit: row.unit, currency: row.currency, approx: true });
      const share = row.unusedShare !== null && row.unusedShare !== undefined
        ? ` (около ${Math.round(row.unusedShare * 100)}${NBSP}% лимита)`
        : '';
      return { text: `К оплате останется неиспользованным ${amount}${share}.`, tone, note: FORECAST_NOTE };
    }
    case 'no_forecast':
      if (row.unit === 'quota') return { text: 'Ограничение — окна квоты провайдера, а не сумма.', tone };
      return { text: 'Прогноз недоступен: не задан лимит или остаток.', tone };
    case 'insufficient_data':
      return { text: 'Мало данных для прогноза — накопим ещё несколько дней.', tone };
    case 'overdue':
      return { text: 'Дата оплаты прошла. Обновите план, когда оплатите, — прогноз считается от неё.', tone };
    case 'not_renewed': {
      // «Подписка не продлевается: план действует до 15 декабря.» — дата из плана;
      // без неё — та же конструкция без даты (прошедший срок читается в строке даты)
      if (!payment) return { text: 'Подписка не продлевается.', tone };
      // дата месяца уже несёт точку («15 дек.») — конечная точка фразы не сдваивается
      return { text: `Подписка не продлевается: план действует до ${payment}`, tone };
    }
    case 'remaining_unknown':
      return { text: 'Остаток неизвестен: провайдер его не отдаёт, вручную он не задан.', tone };
    case 'analytics_off':
      return { text: 'Прогноз недоступен: аналитика расхода выключена на сервере.', tone };
    case 'currency_mismatch':
      return { text: 'Валюта баланса не совпадает с планом — прогноз не считаем.', tone };
    case 'quota_expected': {
      // Фиксированный текст; «По снимкам за N дней» — отдельная подпись рядом, не в
      // вердикте (примечание макета)
      const view: PlanVerdictView = { text: 'Недельная квота используется примерно наполовину — в пределах ожидаемого.', tone, note: QUOTA_NOTE };
      if (row.avgDays > 0) view.basis = `По снимкам за ${row.avgDays} ${daysWord(row.avgDays)}`;
      return view;
    }
    case 'quota_high':
      return { text: `Квота почти выбрана: в среднем ${formatPct(row.avgPct)} за последние ${row.avgDays} ${daysWord(row.avgDays)}.`, tone, note: QUOTA_NOTE };
    case 'quota_low':
      return { text: `Похоже, оплаченный период используется не полностью: в среднем ${formatPct(row.avgPct)} недельной квоты за последние ${row.avgDays} ${daysWord(row.avgDays)}.`, tone, note: QUOTA_NOTE };
    case 'quota_insufficient':
      return { text: `Мало данных: квоту видим только за ${row.avgDays} ${daysWord(row.avgDays)} — для вывода об оплаченном периоде этого мало.`, tone };
    default:
      // Неизвестный статус — нейтральная строка без падения: новый код на бэке не
      // должен ронять карточку
      return { text: 'Статус плана не распознан интерфейсом.', tone };
  }
}

// Что показать вместо вердикта: состояние, требующее явного шага админа, сервер даёт
// без прогноза (BuildStatusAsync ранний возврат) — строка несёт причину, а не
// выдуманный диагноз. Выбывший ключ — нейтральный тон («нет данных»), остальные —
// предупреждающий («нужен шаг админа»)
export function rowVerdictView(row: PlanForecastDto, today: Date): PlanVerdictView {
  if (row.requiresConfirmation) {
    return {
      text: planReasonText(row.reason),
      tone: row.reason === 'billing_key_gone' ? 'neutral' : 'warning',
    };
  }
  return planVerdict(row, today);
}

// === Сводка строки (вариант Г) ===

export function forecastSummary(row: PlanForecastDto, today: Date): ForecastSummary {
  // Состояние с запросом подтверждения: графической сводки нет вовсе — только причина
  if (row.requiresConfirmation) return { kind: 'none', verdictText: rowVerdictView(row, today).text };
  const verdictText = planVerdict(row, today).text;
  // Режим расхода: сводка — текстовая (остаток с источником и прогноз исчерпания),
  // без даты оплаты и без «≈ X останется к оплате» — этого показателя здесь нет
  if (isUsageModel(row)) return { kind: 'none', verdictText };
  switch (row.verdict) {
    case 'exhaust_before_payment': {
      if (row.etaDate && row.nextPaymentDate) {
        const gap = daysBetween(row.etaDate, row.nextPaymentDate);
        return {
          kind: 'dates',
          exhaustionDate: formatDate(row.etaDate, today),
          paymentDate: formatDate(row.nextPaymentDate, today),
          gapText: `Не хватит примерно на ${gap} ${daysWord(gap)}`,
        };
      }
      // Без достоверной пары — полный вердикт без отметок
      return { kind: 'none', verdictText };
    }
    case 'ok': {
      // «≈ 48 $ останется к оплате» + «Около 24 % лимита», только если доля известна
      if (row.remainingAtPayment !== null && row.remainingAtPayment !== undefined) {
        const s: ForecastSummary = { kind: 'remaining', amountText: formatAmount(row.remainingAtPayment, { unit: row.unit, currency: row.currency, approx: true }) };
        if (row.unusedShare !== null && row.unusedShare !== undefined) s.shareText = `Около ${Math.round(row.unusedShare * 100)}${NBSP}% лимита`;
        return s;
      }
      return { kind: 'none', verdictText };
    }
    case 'unused_limit': {
      if (row.remainingAtPayment !== null && row.remainingAtPayment !== undefined) {
        const s: ForecastSummary = { kind: 'remaining', amountText: formatAmount(row.remainingAtPayment, { unit: row.unit, currency: row.currency, approx: true }) };
        if (row.unusedShare !== null && row.unusedShare !== undefined) s.shareText = `Около ${Math.round(row.unusedShare * 100)}${NBSP}% лимита`;
        return s;
      }
      return { kind: 'none', verdictText };
    }
    case 'quota_high':
    case 'quota_low':
    case 'quota_expected': {
      // «91 %» крупно и «в среднем за 7 дней» рядом — средняя утилизация оплаченного
      // периода, отдельный показатель; с прогнозом окна не смешивается
      const s: ForecastSummary = { kind: 'quota', pctText: formatPct(row.avgPct) };
      if (row.avgDays > 0) s.avgText = `в среднем за ${row.avgDays} ${daysWord(row.avgDays)}`;
      return s;
    }
    default:
      // Остальные состояния — текстовые: без пустой шкалы и без подстановки нуля
      return { kind: 'none', verdictText };
  }
}

// === График окна ===

export function windowForecastView(w: WindowForecastDto | null | undefined, today: Date): WindowForecastView {
  if (!w) return { mode: 'none', crossingDate: null, enoughText: null, resetDate: null };
  const resetDate = formatDate(w.resetsAt, today);
  // Дата 100 % — только при пересечении СТРОГО до сброса, по ПОЛНЫМ меткам (не по датам:
  // «предел» в день сброса — уже не предел до сброса). Сервер обещает crossingAt раньше
  // resetsAt, но клиент не принимает это на веру: равная или поздняя метка — не дата
  // исчерпания, остаётся enough/pointsOnly без пунктира к 100 %
  if (w.crossingAt && Date.parse(w.crossingAt) < Date.parse(w.resetsAt)) {
    return { mode: 'crossing', crossingDate: `Предел ≈ ${formatDate(w.crossingAt, today)}`, enoughText: null, resetDate };
  }
  if (w.pctAtReset !== null && w.pctAtReset !== undefined) {
    return { mode: 'enough', crossingDate: null, enoughText: 'Лимита должно хватить до сброса', resetDate };
  }
  // Оба null — только фактические снимки: даты исчерпания нет
  return { mode: 'pointsOnly', crossingDate: null, enoughText: null, resetDate };
}

// === Остаток и темп (спецификация «Остаток и темп») ===
// Источник остатка и возраст ручного — РЯДОМ с вердиктом, не вместо него; основание темпа —
// по данным сервера, фронт его не догадывает. Сноска — нейтральная общая подпись: N стоит
// в основании темпа, а не в сноске (макет: «при разных окнах строка содержит основание,
// общая подпись нейтральная»)
export const FORECAST_NOTE = 'Прогноз — оценка, не гарантия.';
export const QUOTA_NOTE = 'Оценка квоты основана на снимках за указанные дни.';

const REMAINING_SOURCE_TEXT: Record<PlanRemainingSource, string> = {
  balance: 'Остаток по данным провайдера',
  manual: 'Указано вручную',
  computed: 'Остаток расчётный: лимит − расход',
};

export interface RemainingSourceView {
  text: string;
  // «остаток не обновлялся 43 дня» — отдельная подпись рядом с источником; вердикт она
  // не заменяет и в текст вердикта не входит
  ageText?: string;
}

// null — источника в строке нет (квотный план, лимит/остаток не заданы): источник не
// называется, ноль не подставляется
export function remainingSourceLabel(row: PlanForecastDto, today: Date): RemainingSourceView | null {
  const src = row.remainingSource;
  if (!src || !REMAINING_SOURCE_TEXT[src]) return null;
  const view: RemainingSourceView = { text: REMAINING_SOURCE_TEXT[src] };
  // Возраст — только у ручного: баланс и расчётный обновляет сам сервер. Строго больше
  // 30 дней («старше 30 дней»); ровно 30 — ещё не отмечается
  if (src === 'manual' && row.remainingAsOf) {
    const age = daysBetween(row.remainingAsOf.slice(0, 10), ymd(today));
    if (age > 30) view.ageText = `остаток не обновлялся ${age} ${daysWord(age)}`;
  }
  return view;
}

// Основание темпа — по данным сервера: «по темпу последних N дней» (по расходу) или «по
// темпу с начала цикла» (по падению баланса). Основания нет — строки нет: темп не выдумывается
export function rateBasisLabel(row: PlanForecastDto): string | null {
  if (row.rateBasis === 'spend' && row.rateDays > 0) return `по темпу последних ${row.rateDays} ${daysWord(row.rateDays)}`;
  if (row.rateBasis === 'balance') return 'по темпу с начала цикла';
  return null;
}

// === Раскладка по фактической ширине содержимого ===
// Граница — та же, что у мобильной раскладки (MOBILE_MAX): ориентироваться нужно на
// фактическую ширину содержимого полосы, а не на паспортное разрешение устройства
// (ширину содержимого считает QuotasTab: в модалке MODAL_W.wide это 664 CSS)

// Строка «Планов провайдеров» целиком в одну колонку (имя/дата/сумма → прогноз с
// основанием → кнопка на всю ширину) — только когда содержимее границы. При границе и
// шире вердикт всё равно уходит под верхний ряд (макет «1120»: метаданные и действие —
// верхний ряд, прогноз — на всю ширину под ним): в 664 CSS трёх читаемых колонок нет
// ни при какой ширине окна
export function shouldStackProviderRow(width: number): boolean {
  return width < MOBILE_MAX;
}

export interface QuotaGridLayout {
  columns: string;
  tiles: 1 | 2;
}

// Карточки квот: при границе и шире (≥601) — две плитки (дата и сумма могут перенестись);
// ниже — штатная одна колонка. Порог совпадает с useIsMobile и шторкой модалки
export function quotaCardGrid(width: number): QuotaGridLayout {
  return width > MOBILE_MAX
    ? { columns: 'minmax(0, 1fr) minmax(0, 1fr)', tiles: 2 }
    : { columns: 'minmax(0, 1fr)', tiles: 1 };
}

// === Заглушки сетки карточек (Ф2) ===
// Список карточек и заглушек — производная от трёх срезов (/usage, /usage/plans,
// /usage/provider-billing): собственного состояния и своих запросов нет. До ответа
// планов (plansKnown=false) заглушек нет и ни одна карточка не помечается «без
// плана»; ошибка планов не превращает заглушки в пустоту: applyPlanResult при сбое
// сохраняет прочитанный срез, и список перестраивается из него же

export type GridPlaceholderKind = 'orphanPlan' | 'noSnapshots' | 'candidate';

export interface GridPlaceholder {
  kind: GridPlaceholderKind;
  key: string;
  name: string;
  // orphanPlan / noSnapshots: план, ради которого заглушка нужна (только чтение + «Удалить план»)
  plan: PlanForecastDto | null;
  // candidate: кандидат подписки без карточки («Задать план»)
  candidate: PlanCandidateDto | null;
  // orphanPlan: провайдер плана выбыл из каталога. false — провайдер известен, а карточки
  // аккаунта в сетке нет: это разные случаи и разные тексты (placeholderHint)
  providerGone: boolean;
}

// Список заглушек сетки карточек:
// • orphanPlan — план аккаунта без карточки этого аккаунта: пунктирная заглушка,
//   только чтение + «Удалить план». Провайдер выбыл из каталога — «Провайдер
//   недоступен.», провайдер известен — «Нет карточки аккаунта…» (placeholderHint);
// • noSnapshots — план подписки без снимков квоты: карточка «Нет снимков квоты.»
//   и та же секция оплаты;
// • candidate — кандидат подписки без карточки (пустой пул): пунктирная с «Задать план».
// До ответа планов список пуст: карточку не помечаем «без плана» раньше ответа
export function gridPlaceholders(opts: {
  plansKnown: boolean;
  providerPlans: PlanForecastDto[];
  subscriptionPlans: PlanForecastDto[];
  candidates: PlanCandidateDto[];
  // есть ли карточка АККАУНТА плана в сетке — по точному ключу: ключ плана и ключ
  // карточки совпадают (план и настройка оплаты у каждого аккаунта свои)
  hasProviderCard: (plan: PlanForecastDto) => boolean;
  // известен ли провайдер каталогу: ключ провайдера плана (providerKey; у старого бэка —
  // ключ до «#»). Ложь — «Провайдер недоступен.», истина — «Нет карточки аккаунта…»
  hasProvider: (providerKey: string) => boolean;
  // есть ли у подписки карточка — по точному ключу аккаунта (карточки живут в
  // usage.subscriptions; displayName — отображаемый текст, не идентификатор)
  hasSubCard: (key: string) => boolean;
}): GridPlaceholder[] {
  if (!opts.plansKnown) return [];
  const out: GridPlaceholder[] = [];
  for (const p of opts.providerPlans) {
    if (opts.hasProviderCard(p)) continue;
    const providerKey = p.providerKey || providerKeyOf(p.key);
    out.push({
      kind: 'orphanPlan', key: p.key, name: p.displayName, plan: p, candidate: null,
      providerGone: !opts.hasProvider(providerKey),
    });
  }
  for (const p of opts.subscriptionPlans) {
    if (!opts.hasSubCard(p.key)) out.push({ kind: 'noSnapshots', key: p.key, name: p.displayName, plan: p, candidate: null, providerGone: false });
  }
  for (const c of opts.candidates) {
    if (c.kind === 'subscription' && !opts.hasSubCard(c.key)) out.push({ kind: 'candidate', key: c.key, name: c.displayName, plan: null, candidate: c, providerGone: false });
  }
  return out;
}

// Хинт заглушки плана аккаунта: «Провайдер недоступен.» — только когда выбыл сам
// провайдер; известному провайдеру без карточки аккаунта — текст спеки (план сохранён,
// дату и сумму оплаты показываем). Провайдер на месте — «Провайдер недоступен» врёт
export function placeholderHint(ph: GridPlaceholder): string | undefined {
  if (ph.kind !== 'orphanPlan') return undefined;
  return ph.providerGone
    ? 'Провайдер недоступен.'
    : 'Нет карточки аккаунта — по нему не пришли окна и баланс. План сохранён: дату и сумму оплаты показываем.';
}

// Соединение плана с карточкой квоты — только по точному ключу аккаунта. Ключ плана
// и настройки оплаты — аккаунт (основной = ключ провайдера, остальные — provider#id):
// карточки «opencode-go» и «opencode-go#2» показывают и правят ТОЛЬКО свои планы.
// displayName — отображаемый текст интерфейса, не идентификатор: две подписки могут
// называться одинаково, но это разные аккаунты; по имени план уехал бы не в свою карточку
export function planForCard(plans: PlanForecastDto[], key: string): PlanForecastDto | undefined {
  return plans.find(p => p.key === key);
}

// Подпись роли кошелька в карточке — чтобы его не приняли за остаток подписки: в режиме
// «по расходу» кошелёк и есть остаток, при подписке в план он не идёт (инвариант 4 разреза)
export function walletRoleText(mode: 'subscription' | 'usage' | null): string {
  return mode === 'usage'
    ? 'Идёт в остаток: режим «по расходу», источник — баланс провайдера'
    : 'Кошелёк провайдера — не остаток подписки: при подписке в план не идёт';
}

// === Ось графика окна ===

// Ось текущего окна плана: от первого снимка до известного сброса. Дата оплаты в ось
// НЕ входит (её наличие в сигнатуре — ловушка: её нельзя подставлять в конец): она не
// обнуляет окно, а прогноз через сброс не продолжают — два плана с одним windowForecast
// и разными датами оплаты дают одну и ту же ось
export function windowAxis(plan: PlanForecastDto): { from: string; to: string } | null {
  const w = plan.windowForecast;
  if (!w || !w.points.length) return null;
  return { from: w.points[0].timestamp, to: w.resetsAt };
}

// === Состояние запроса планов ===

// Планы — админская view: запрос уходит, только когда роль ровно admin — до ответа
// о роли и всем остальным /usage/plans не нужен (на бэке [Authorize(Roles="admin")])
export function shouldLoadPlans(isAdmin: boolean | null | undefined): boolean {
  return isAdmin === true;
}

export interface PlansUiState {
  data: PlansResponse | null;
  // Запрос не удался: «Не удалось загрузить планы» + «Повторить» вместо пустого состояния
  failed: boolean;
  // 403: блоки планов скрыты, диалог закрыт — не «пусто», а «запрещено»
  forbidden: boolean;
}

export const PLANS_INITIAL: PlansUiState = { data: null, failed: false, forbidden: false };

// Применение ответа по счётчику запросов: ответ на устаревший запрос (respSeq разошёлся
// с текущим) отбрасывается целиком — состояние как было, свежий запрос ещё ждут.
// status 0 — сетевой сбой без ответа. Успешный ответ — единственный, кто гасит failed
export function applyPlanResult(
  prev: PlansUiState,
  currentSeq: number,
  respSeq: number,
  result: { status: number; data?: PlansResponse },
): PlansUiState {
  if (respSeq !== currentSeq) return prev;
  if (result.status === 403) return { data: null, failed: false, forbidden: true };
  if (result.status !== 200 || !result.data) return { ...prev, failed: true };
  return { data: result.data, failed: false, forbidden: false };
}

// === Состояние запроса настроек оплаты (волна 2) ===
// Та же форма, что у планов: админский запрос до проверки роли не уходит; 403 гасит
// все админские блоки; ответ на устаревший запрос (seq разошёлся) отбрасывается.
// epoch — эпоха входа (adminSessionEpoch в QuotasTab, поднимается на выходе): ответ
// запроса, начатого до выхода, не возвращает админские данные на экран (К1, «поздние
// ответы отбрасывать по поколению загрузки/эпохе входа»)
export interface BillingUiState {
  data: ProviderBillingSliceDto | null;
  failed: boolean;
  forbidden: boolean;
}

export const BILLING_INITIAL: BillingUiState = { data: null, failed: false, forbidden: false };

export function applyBillingResult(
  prev: BillingUiState,
  currentSeq: number,
  respSeq: number,
  epoch: number,
  currentEpoch: number,
  result: { status: number; data?: ProviderBillingSliceDto },
): BillingUiState {
  if (respSeq !== currentSeq || epoch !== currentEpoch) return prev;
  if (result.status === 403) return { data: null, failed: false, forbidden: true };
  if (result.status !== 200 || !result.data) return { ...prev, failed: true };
  return { data: result.data, failed: false, forbidden: false };
}

// Метка режима оплаты для карточки провайдера: из строки среза; «Не подключён» —
// отдельная метка в диалоге, не здесь. null — «Модель оплаты не выбрана» рисует
// сама карточка (свой текст), не эта функция
export function billingCardModeText(row: ProviderBillingRowDto | undefined): string | null {
  if (!row) return null;
  return billingModeText(row.model);
}

// === Ранний возврат пустой вкладки ===

// «Ни один провайдер не подключён» не должен скрывать карточки сетки (Ф2): ни
// карточку квоты, ни карточку кошелька денежного провайдера, ни осиротевший план,
// ни кандидата подписки. Админскому экран не показываем, пока планы не ответили
// (до ответа заглушек нет и карточку не помечаем «без плана»), и только по ответу —
// если сетка пуста. Не-админу экран прежний: планов у него нет по построению
export function isEmptyProvidersState(opts: {
  isAdmin: boolean;
  hasAny: boolean;
  quotaCards: number;
  walletCards: number;
  plansLoaded: boolean;
  providerPlans: number;
  candidates: number;
}): boolean {
  if (opts.hasAny || opts.quotaCards > 0 || opts.walletCards > 0) return false;
  if (!opts.isAdmin) return true;
  if (!opts.plansLoaded) return false;
  return opts.providerPlans === 0 && opts.candidates === 0;
}

// ============================================================================
// Волна 2: модель оплаты провайдера (макет spend-plans.md «Г · Волна 2»).
// Режим берётся из model в ответе сервера, никогда из имени провайдера, ключа или
// наличия даты в плане. Фронт только форматирует: вердикт и источник задаёт сервер.
// ============================================================================

export type BillingModelCode = ProviderBillingModel;

// Метка режима в строке и в диалоге. null/неизвестный код — метки нет: режим не
// выдумывается (для «прежнего плана без модели» несёт текст причины)
export function billingModeText(model: string | null | undefined): string | null {
  switch (model) {
    case 'subscription': return 'Подписка';
    case 'usage': return 'По расходу';
    default: return null;
  }
}

// Словарь текстов «без цикла» (usage) применяется ровно там, где бэк берёт usage-
// арифметику (ProviderPlanService.BuildStatusAsync: cycle is null → WithUsage):
// модель «по расходу» — или план без даты и периода (их сохранённая пара не считается
// при model='usage'; «по расходу» их нет вовсе). Квотный план к этому не относится:
// его вердикты — снимки окон, не деньги. «до оплаты» в тексте бесциклового плана нет
export function isUsageModel(row: PlanForecastDto): boolean {
  if (row.model === 'usage') return true;
  return row.unit !== 'quota' && !row.nextPaymentDate && !row.period;
}

// Тексты причин (макет «Полоса и переходные состояния»). Причина — машинный код
// резолвера; текст — постоянный, без переменных. Unknown-код — общая формулировка:
// новый код на бэке не должен ронять строку и не может кричать выдуманным диагнозом
export const REASON_TEXT: Record<PlanReasonCode, string> = {
  billing_model_required: 'Модель оплаты не выбрана',
  billing_model_not_selected: 'Модель оплаты не выбрана',
  billing_key_gone: 'Провайдер недоступен',
  billing_unit_not_allowed: 'Проверьте условия плана: единица не совпадает с моделью оплаты',
  billing_cycle_incomplete: 'Проверьте дату, сумму и лимит',
};

export function planReasonText(reason: string | null | undefined): string {
  if (reason && REASON_TEXT[reason as PlanReasonCode]) return REASON_TEXT[reason as PlanReasonCode];
  return 'Проверьте условия плана';
}

// «Оплачено — новый период» — ровно то, что разрешает сервер (ProviderBillingResolver.
// ResolvePlanScope: CanClosePeriod = нет запроса подтверждения + действующий датированный
// цикл + модель не «по расходу»). Все три условия — поля ответа, матрицу клиент не повторяет:
// при 409 plan_close_not_allowed форма всё равно перечитает срез
export function canClosePeriod(row: PlanForecastDto): boolean {
  return !row.requiresConfirmation
    && !isUsageModel(row)
    && !!row.nextPaymentDate && !!row.period;
}

// === Словарь текстов режима «по расходу» ===
// Нулевой остаток — факт источника («исчерпан»), а не вывод из темпа: без темпа тоже
// исчерпание. Положительный без темпа/данных — «мало данных», даты не выдумываем.
// Остаток с датой старше порола стора (30 дн.) — не сегодняшний: «обновите остаток».
// Ни даты оплаты, ни даты пополнения здесь нет: дата фиксации — не дата платежа.
export function usageVerdict(row: PlanForecastDto, today: Date): PlanVerdictView {
  const tone = planTone(row.verdict);
  const has = (v: number | null | undefined): v is number => v !== null && v !== undefined;
  switch (row.verdict) {
    case 'exhaust_before_payment': {
      // нуль по источнику (eta == сегодня, остаток ≤ 0) — исчерпание без темпа
      if (has(row.remaining) && row.remaining <= 0) {
        return { text: row.remainingSource === 'balance' ? 'Баланс исчерпан.' : 'Лимит исчерпан.', tone };
      }
      // дата исчерпания по темпу — единственный случай режима с датой
      if (row.etaDate) {
        return {
          text: `При текущем темпе хватит примерно до ${formatDate(row.etaDate, today)}.`,
          tone,
          note: FORECAST_NOTE,
        };
      }
      return { text: 'Кончится раньше ожидаемого.', tone };
    }
    case 'insufficient_data':
      return { text: 'Мало данных для прогноза.', tone };
    case 'no_forecast': {
      // остаток есть, темпа или лимита нет: старый снимок — «обновите», свежий без темпа —
      // «мало данных»
      if (has(row.remaining) && row.remaining > 0) {
        if (row.remainingSource === 'manual' && row.remainingAsOf
          && daysBetween(row.remainingAsOf.slice(0, 10), ymd(today)) > 30) {
          return { text: 'Обновите остаток, чтобы получить прогноз.', tone };
        }
        return { text: 'Мало данных для прогноза.', tone };
      }
      return { text: 'Укажите баланс или лимит с датой начала.', tone };
    }
    case 'remaining_unknown':
      // «нет остатка» в режиме расхода — не «провайдер его не отдаёт», а «админ его не задал»
      return { text: 'Укажите баланс или лимит с датой начала.', tone };
    case 'currency_mismatch':
      return { text: 'Баланс не в долларах — прогноз недоступен.', tone };
    case 'analytics_off':
      return { text: 'Прогноз недоступен: аналитика расхода выключена на сервере.', tone };
    default:
      // Предсказуемых цикл-вердиктов (ok/tight/unused_limit/overdue/not_renewed) usage-
      // арифметика не даёт вовсе; неизвестный код — нейтральная строка без выдуманного
      // диагноза и без возврата в цикл-словарь (у бесциклового плана нет «оплаты»)
      return { text: 'Статус плана не распознан интерфейсом.', tone };
  }
}

// Остаток режима расхода — всегда деньги (единица этой волны USD); дата фиксации или
// начала отсчёта — часть источника, не дата платежа
export function usageRemainingText(row: PlanForecastDto, today: Date): string | null {
  if (row.remaining === null || row.remaining === undefined) return null;
  const amount = formatAmount(row.remaining, { unit: 'money', currency: row.currency ?? 'USD' });
  if (row.remainingSource === 'manual' && row.remainingAsOf) {
    return `${amount} · ручной остаток на ${formatDate(row.remainingAsOf, today)}`;
  }
  return amount;
}

// === Приоритеты выбора в редакторе режима расхода ===
// Повторное открытие: сохранённый ручной → сохранённый лимит расхода с датой → доступный
// баланс; ни одного — пустой выбор. Лимит здесь — своего режима (usageLimit): лимит за
// периода (limit) — условие подписки, к расходу оно не относится и в источник расхода
// не подставляется (вердикт F2 §2, контракт 6292a9155). Источник в форме выбирает, какие
// условия правит админ, а не переопределяет расчёт: «баланс провайдера» доступен только
// живому балансу
export type UsageSourceOption = 'balance' | 'manual' | 'limit';
export const USAGE_SOURCE_TEXT: Record<UsageSourceOption, string> = {
  balance: 'Баланс провайдера',
  manual: 'Ручной остаток',
  limit: 'Лимит с даты',
};

export function initialUsageSource(row: PlanForecastDto | undefined): UsageSourceOption | null {
  if (!row) return null;
  if (row.remainingSource === 'manual') return 'manual';
  if (row.usageLimit !== null && row.usageLimit !== undefined) return 'limit';
  if (row.remainingSource === 'balance') return 'balance';
  return null;
}

// === Предупреждения диалога настройки (макет §«Диалог „Модель оплаты провайдера“», п.3) ===
// Называются только те поля, которые есть в старом плане и станут неактивными;
// остальные условия и история не стираются, автоматических конвертаций нет
export function changeNoticeText(
  from: string | null | undefined, to: BillingModelCode, plan: PlanForecastDto | undefined,
): string | null {
  // «Применение первой настройки к старому плану» — это и from=null (план волны 1 без
  // модели): предупреждение нужно, если у старого плана есть поля, которые станут
  // неактивными. Без старого плана — нечего предупреждать (первый выбор сам подтверждает)
  if (from === to || !plan) return null;
  if (to === 'usage') {
    const parts: string[] = [];
    if (plan.nextPaymentDate || plan.period) parts.push('Дата оплаты, период');
    if (plan.amount !== null && plan.amount !== undefined) parts.push('сумма');
    if (plan.autoRenew) parts.push('автопродление');
    if (plan.limit !== null && plan.limit !== undefined) parts.push('лимит за период');
    if (plan.remainingSource === 'manual') parts.push('ручной остаток');
    if (!parts.length) return null;
    return `${parts.join(', ')} сохранятся, но не будут учитываться. Лимит подписки не станет балансом.`;
  }
  const parts: string[] = [];
  if (plan.remainingSource === 'manual' && plan.remainingAsOf) parts.push('Ручной баланс с датой фиксации');
  // Денежный лимит с датой начала — условие режима расхода (usageLimit): при переходе
  // в подписку неактивным становится именно оно, а не лимит за периода (вердикт F2 §2)
  if (plan.usageLimit !== null && plan.usageLimit !== undefined && plan.limitStartDate) parts.push('денежный лимит с датой начала');
  if (!parts.length) return null;
  return `${parts.join(', ')} сохранятся, но не будут учитываться. Баланс кошелька не заменяет остаток подписки.`;
}

// Предупреждение перед первым подтверждением (групповым или индивидуальным) — постоянное
export const ROLLBACK_WARNING = 'Перед включением сделайте резервную копию. При возврате к прежней версии новые настройки и правки планов не перенесутся.';

// Текст 409 в настройке модели: без автоповтора — перечитать и подтвердить заново
export const BILLING_CONFLICT_TEXT = 'Модель оплаты уже изменена';

// === Круг единиц редактора (единицы — ровно из ответа сервера, Б1) ===
// Круг берётся из строки плана (allowedUnits, PlanStatus с Б1), иначе из кандидата.
// Клиент матрицу не повторяет: имя провайдера и модель на круг не влияют. Пустой
// ответ (старый бэк) — единица волны: деньги; у подписки Claude круг фиксирован
// вёрсткой (окна квоты), до редактора он не доходит
export function allowedUnitsOf(
  plan: PlanForecastDto | undefined,
  candidate: PlanCandidateDto | undefined,
): PlanUnit[] {
  const fromPlan = plan?.allowedUnits;
  if (fromPlan && fromPlan.length) return fromPlan;
  const fromCand = candidate?.allowedUnits;
  if (fromCand && fromCand.length) return fromCand;
  return ['money'];
}

// Метка периода в теле плана расхода не ставится: там нет «/ мес.» — сумма там не
// платёж за период. Для формата суммы период — только у цикла
export function periodForAmount(row: PlanForecastDto): PlanPeriod | null {
  return isUsageModel(row) ? null : row.period ?? null;
}

// ============================================================================
// Тело записи плана (Ф4: перенесено из PlanEditorDialog — диалог настройки и
// редактор плана объединены в один, тело остаётся единственным сборщиком PUT)
// ============================================================================

const ACC_SEP = '|';
const accOf = (kind: PlanKind, key: string) => `${kind}${ACC_SEP}${key}`;
function parseAcc(v: string): { kind: PlanKind; key: string } | null {
  const i = v.indexOf(ACC_SEP);
  if (i <= 0) return null;
  const kind = v.slice(0, i);
  return kind === 'provider' || kind === 'subscription' ? { kind, key: v.slice(i + 1) } : null;
}

// '' → null (не задано); число → число; иначе undefined — не читается.
// Деньги допускают запятую; токены и запросы — целые (проверка в validate)
function parseNum(v: string): number | null | undefined {
  const t = v.trim().replace(',', '.');
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : undefined;
}

// Календарная дата «ГГГГ-ММ-ДД» из локальных часов — формат, который читает бэковый
// DateOnly? (полная ISO-строка на нём падает в JsonException → 400). Общая для
// границ пикера, даты фиксации ручного остатка и даты начала отсчёта лимита (R-К2).
const fmtDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// Календарные границы из разреза: сегодня минус год / плюс три года (тот же коридор,
// что валидирует сервер; native min/max держит пикер, validate — значение)
export function dateBounds(today: Date): { min: string; max: string } {
  const min = new Date(today); min.setFullYear(min.getFullYear() - 1);
  const max = new Date(today); max.setFullYear(max.getFullYear() + 3);
  return { min: fmtDay(min), max: fmtDay(max) };
}

// Черновик диалога — строки полей ровно как их держит форма (parseNum читает их же).
// Источник остатка режима расхода и две его даты — фиксации и начала отсчёта
// (пара выбранного источника, не скрытые поля)
export interface PlanDraft {
  account: string;
  unit: PlanUnit;
  currency: string;
  date: string;
  period: PlanPeriod;
  amount: string;
  limit: string;
  remaining: string;
  autoRenew: boolean;
  usageSource: UsageSourceOption | '';
  remainingDate: string;
  limitStartDate: string;
}

// Эффективная модель аккаунта: у правки — из строки плана, для нового плана — из
// кандидата. null — выбора нет: режим совместимости для существующего плана,
// «требуется выбор» для нового. Никогда не имя провайдера и не наличие даты
function effectiveModelOf(
  acc: { kind: PlanKind; key: string } | null,
  editing: PlanForecastDto | undefined,
  candidates: PlanCandidateDto[],
): { model: string | null; version: string | null; candidate: PlanCandidateDto | undefined } {
  if (!acc) return { model: null, version: null, candidate: undefined };
  if (editing) return { model: editing.model ?? null, version: editing.modelVersion ?? null, candidate: undefined };
  const cand = candidates.find(c => c.kind === acc.kind && c.key === acc.key);
  return { model: cand?.model ?? null, version: cand?.modelVersion ?? null, candidate: cand };
}

// Тело save/PUT. override — версия и модель, которые диалог увидел НЕ в срезе, а в
// ответе только что сделанной записи настройки (Ф4: смена режима пишет сначала
// provider-billing, затем план с modelUpdatedAt из этого ответа). Без override —
// модель и версия из среза (правка без смены режима)
export function planUpsertBody(
  draft: PlanDraft,
  editing: PlanForecastDto | undefined,
  initial: PlanDraft,
  candidates: PlanCandidateDto[],
  today: Date,
  override?: { model?: string | null; modelVersion?: string | null },
): PlanUpsertDto {
  const acc = parseAcc(draft.account);
  const seen = effectiveModelOf(acc, editing, candidates);
  const model = override?.model !== undefined ? override.model : seen.model;
  const version = override?.modelVersion !== undefined ? override.modelVersion : seen.version;
  const usageMode = acc?.kind === 'provider' && model === 'usage';

  if (usageMode) {
    // Режим «по расходу»: ни даты оплаты, ни периода, ни суммы, ни автопродления —
    // их отсутствие — режим, а не ошибка формы; сохранённые условия цикла сервер
    // держит сам (merge в сторе). Единица этой волны — только деньги (USD).
    // Несказанные поля другого источника сохраняются merge'ом: в теле идёт ровно
    // выбранная пара; untouched ручной — только сохранённый ручной (F1-фронт п.2)
    const untouchedRem = draft.remaining === initial.remaining && draft.remainingDate === initial.remainingDate && !!editing;
    const rem = untouchedRem
      ? (editing!.remainingSource === 'manual' ? editing!.remaining ?? null : null)
      : parseNum(draft.remaining) ?? null;
    const untouchedLimit = draft.limit === initial.limit && draft.limitStartDate === initial.limitStartDate;
    return {
      displayName: editing?.displayName ?? candidates.find(c => accOf(c.kind, c.key) === draft.account)?.displayName ?? null,
      unit: 'money',
      currency: 'USD',
      amount: null,
      period: null,
      nextPaymentDate: null,
      // Тело расхода несёт один лимит в прежнем поле limit (формат запроса не меняется):
      // untouched сохраняет значение своего режима (usageLimit), а не лимит за периода —
      // на бэке пришедший limit становится условием расхода (вердикт F2 §2)
      limit: draft.usageSource === 'limit' ? parseNum(draft.limit) ?? null
        : untouchedLimit ? editing?.usageLimit ?? null : null,
      limitStartDate: draft.usageSource === 'limit' ? draft.limitStartDate || null
        : untouchedLimit ? editing?.limitStartDate ?? null : null,
      remaining: draft.usageSource === 'manual' ? rem
        : untouchedRem ? (editing?.remainingSource === 'manual' ? editing?.remaining ?? null : null) : null,
      // дата — только при своём остатке-источнике: balance/computed untouched — не «ручной»,
      // и его дата в тело не едет (дата без своего остатка на бэке бессмысленна)
      remainingAsOf: draft.usageSource === 'manual' ? rem === null ? null : draft.remainingDate || null
        : untouchedRem && editing?.remainingSource === 'manual' ? editing?.remainingAsOf ?? null : null,
      autoRenew: null,
      updatedAt: editing?.updatedAt,
      modelUpdatedAt: version ?? null,
    };
  }

  // Подписка и режим совместимости — прежняя форма волны 1; дата и период — пара
  const isQuotaUnit = draft.unit === 'quota';
  const untouched = draft.remaining === initial.remaining && draft.remainingDate === initial.remainingDate && !!editing;
  // В поле предзаполнен остаток сервера — любого источника (баланс/расчётный).
  // Как ручное уходит только сохранённый ручной (remainingSource='manual') или то, что
  // ввёл человек; untouched computed/balance — null: правка только суммы не должна
  // замораживать расчётный остаток как ручной (он живёт до следующего расчёта).
  const rem = untouched
    ? (editing!.remainingSource === 'manual' ? editing!.remaining ?? null : null)
    : parseNum(draft.remaining) ?? null;
  return {
    // Имя аккаунта несёт кандидат/план; своего поля имени в диалоге нет (макет)
    displayName: editing?.displayName ?? candidates.find(c => accOf(c.kind, c.key) === draft.account)?.displayName ?? null,
    unit: draft.unit,
    currency: draft.unit === 'money' ? draft.currency : null,
    amount: parseNum(draft.amount) ?? null,
    period: draft.period,
    nextPaymentDate: draft.date,
    limit: isQuotaUnit ? null : parseNum(draft.limit) ?? null,
    limitStartDate: null,
    // Ноль отличается от пустого поля: parseNum('0') = 0 идёт как значение.
    // Дата фиксации — явное поле волны 2 (оба пустые либо заполнены вместе, validate);
    // untouched сохранённого ручного — его дата, не сегодняшняя
    remaining: isQuotaUnit ? null : rem,
    remainingAsOf: isQuotaUnit ? null
      : rem === null ? null
      : untouched ? editing!.remainingAsOf ?? null
      : draft.remainingDate || fmtDay(today),
    autoRenew: draft.autoRenew,
    updatedAt: editing?.updatedAt,
    modelUpdatedAt: version ?? null,
  };
}