// Логика карточки «Продолжить на …» (provider_limit): разложение опций на секции
// (аккаунты пула подписок первыми — продолжить на своей подписке дешевле и роднее,
// затем сторонние провайдеры), подписи кнопок и доступность провайдеров. Чистые
// функции — под vitest, рендер в chat/ChatItemView.tsx (ProviderLimitCard).
import type { ProviderBalanceInfo, ProviderFallbackOption, ProviderQuotaWindow } from '../types';
// Ключ провайдера из ключа аккаунта пула («claude#2» → «claude») — чистый хелпер из
// modelCatalog (без рантайм-зависимостей; lib/models реэкспортит его для стора):
// фильтр целей (filterFallbackOptions) сверяет по ней, не тяня api/signalr
import { providerKeyOf } from './modelCatalog';

export interface FallbackSections {
  // Аккаунты того же пула подписок Claude (kind='subscription')
  subscriptions: ProviderFallbackOption[];
  // Сторонние провайдеры (kind='provider' или поле не задано — старый контракт)
  providers: ProviderFallbackOption[];
}

export function splitFallbackOptions(options: ProviderFallbackOption[]): FallbackSections {
  const subscriptions: ProviderFallbackOption[] = [];
  const providers: ProviderFallbackOption[] = [];
  for (const o of options) {
    (o.kind === 'subscription' ? subscriptions : providers).push(o);
  }
  return { subscriptions, providers };
}

// Цели «Продолжить на…» из опций события, разрешённые проекту (F1/LimitOptions):
// в локальном проекте карточка не предлагает запрещённого провайдера даже по СТАРОМУ
// событию provider_limit (пришедшему до проекции или пережившему её). Провайдер
// сверяется по ключу; ключи аккаунтов пула подписок («claude#2») — по части провайдера.
// allowed null/undefined — фильтра нет (серверный/личный чат или проекция ещё не
// загружена: на записи цели держит серверный guard шага B3).
export function filterFallbackOptions(
  options: ProviderFallbackOption[],
  allowed: readonly string[] | null | undefined,
): ProviderFallbackOption[] {
  if (!allowed) return options;
  const set = new Set(allowed);
  return options.filter(o => set.has(providerKeyOf(o.key)));
}

// Подпись кнопки аккаунта пула: тариф и утилизация — «Max 5× · 41%».
// Поля опциональны: только тариф, только процент, либо пусто.
export function formatSubscriptionMeta(option: ProviderFallbackOption): string {
  const parts: string[] = [];
  if (option.tierLabel) parts.push(option.tierLabel);
  if (option.utilization != null) parts.push(`${Math.round(option.utilization * 100)}%`);
  return parts.join(' · ');
}

// Канонические формулировки причины автофолбэка для строки «Шаги: …» внутри маркера
// подмены (ModelSwitchedPill). Значения — wire-имена backend TurnErrorClassifier
// (rate_limit/usage_limit/provider_error/unreachable/context_overflow); rate_limit и usage_limit
// сведены к одной формулировке «Исчерпан лимит» — обе означают исчерпанную квоту, различие
// не для пользователя. provider_error — это в первую очередь 529/500 перегруженного
// эндпоинта, а не выключенный провайдер: формулировка согласована с текстом маркера.
// model_no_access и model_out_of_credits — отказы ПО МОДЕЛИ, а не по квоте подписки: сводить
// их к «Исчерпан лимит» нельзя, лечатся они по-разному (сменить подписку / пополнить кредиты).
const REASON_LABEL: Record<string, string> = {
  rate_limit: 'Исчерпан лимит',
  usage_limit: 'Исчерпан лимит',
  provider_error: 'Был перегружен',
  unreachable: 'Эндпоинт недоступен',
  context_overflow: 'Контекст не поместился',
  auth_failure: 'Ошибка авторизации',
  model_no_access: 'Нет доступа к модели',
  model_out_of_credits: 'Нужны кредиты',
};

export function providerSwitchReasonLabel(reason: string | undefined, fallback: string | undefined): string | undefined {
  if (reason && REASON_LABEL[reason]) return REASON_LABEL[reason];
  return fallback;
}

// Спокойная строка маркера подмены: «{старая модель} был перегружен — ответ продолжен на
// {новая модель}». Ход состоялся, извиняться и пугать красным незачем — сообщаем факт.
// Причина неизвестна/не распознана — нейтральное «был недоступен».
const SWITCH_CAUSE: Record<string, string> = {
  rate_limit: 'исчерпал лимит',
  usage_limit: 'исчерпал лимит',
  provider_error: 'был перегружен',
  unreachable: 'не отвечал',
  context_overflow: 'не вместил контекст',
  auth_failure: 'не пустил по авторизации',
  model_no_access: 'недоступен на этой подписке',
  model_out_of_credits: 'остался без кредитов',
};

export function modelSwitchHeadline(reason: string | undefined, previousLabel: string, modelLabel: string): string {
  const cause = (reason && SWITCH_CAUSE[reason]) ?? 'был недоступен';
  return `${previousLabel} ${cause} — ответ продолжен на ${modelLabel}`;
}

// === Пометки «модель недоступна на подписке» (GET /api/usage → unavailableModels) ===
// Отдельные формулировки, а не SWITCH_CAUSE: там мужской род под склейку «{модель}
// {причина}», здесь строка идёт после тире и описывает состояние пары, а не действие.

const MODEL_UNAVAILABLE_REASON: Record<string, string> = {
  model_no_access: 'нет доступа на этом плане',
  model_out_of_credits: 'нет кредитов',
};

export function modelUnavailableReason(reason: string | undefined): string {
  return (reason && MODEL_UNAVAILABLE_REASON[reason]) ?? 'недоступна';
}

// Имя модели для пометки: id приходит нормализованным (нижний регистр, суффикс окна
// «opus[1m]»), а каталог знает такой id не всегда — суффикс проставляет CLI. Неизвестный
// id с суффиксом сводим к базовому алиасу и дописываем окно: «Opus 5 (1M)» вместо
// «opus[1m]». Резолвер передаётся параметром — функция остаётся чистой (тест без каталога).
export function unavailableModelName(model: string, resolve: (value: string) => string): string {
  const direct = resolve(model);
  if (direct !== model) return direct;
  const m = /^(.+)\[1m\]$/i.exec(model);
  if (!m) return model;
  const base = resolve(m[1]);
  return base === m[1] ? model : `${base} (1M)`;
}

// Момент следующей автопроверки пары: сегодня — «в 21:40», завтра — «завтра в 14:10»,
// дальше — «12 сент. в 14:10». Не fmtReturnTime: у пометок TTL до суток, поэтому «завтра» —
// самый частый случай, и голая дата вместо него читается хуже. Дата не разобралась — пусто.
export function fmtRecheckTime(until: string, now: number = Date.now()): string {
  const dt = new Date(until);
  if (isNaN(dt.getTime())) return '';
  const hhmm = dt.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  const today = new Date(now);
  if (dt.toDateString() === today.toDateString()) return `в ${hhmm}`;
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  if (dt.toDateString() === tomorrow.toDateString()) return `завтра в ${hhmm}`;
  return `${dt.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' })} в ${hhmm}`;
}

// Строка пометки целиком: «Fable 5.1 — нет кредитов, проверим снова в 21:40».
// Срок не разобрался — обещание автопроверки не дописываем: время неизвестно, и «проверим
// снова» без него превращается в пустой звук.
export function modelUnavailableText(
  name: string,
  reason: string | undefined,
  until: string | undefined,
  now: number = Date.now(),
): string {
  const head = `${name} — ${modelUnavailableReason(reason)}`;
  const when = until ? fmtRecheckTime(until, now) : '';
  return when ? `${head}, проверим снова ${when}` : head;
}

// === Доступность провайдеров для карточки ===
// Источник — уже имеющиеся в приложении данные о квотах: баланс CLI-провайдера
// (/api/providers/{key}/balance — тот же, что кормит экран «Использование»).
// Аккаунты пула подписок (kind='subscription') проверке не подлежат: backend
// кладёт в карточку только здоровые.

export interface ProviderAvailabilityVerdict {
  available: boolean;
  // Для недоступного — ожидаемый момент возврата (ISO); null — неизвестен
  resetsAt: string | null;
}

// Окно квоты исчерпано: 'percent' — остаток 0; count/consumed («N/M», числитель =
// занято/израсходовано) — только выбор лимита целиком (num >= den). Нуль числителя НЕ
// исчерпание: 0/30 у Kimi — ни одной активной сессии, 0/4000 у GLM — сразу после сброса.
// 'alive' («живых платформ из всех», FreeLLM) не исчерпывается ВООБЩЕ: чем больше, тем
// лучше, N=M — полное здоровье. Пул без живых платформ — единственный случай «ноль =
// беда» — закрыт флагом available, который проверяется выше окон
function quotaWindowExhausted(w: ProviderQuotaWindow): boolean {
  if (w.unit === 'alive') return false;
  if (w.unit === 'percent') {
    const v = parseFloat(w.value);
    return !isNaN(v) && v <= 0;
  }
  const m = /^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)/.exec(w.value);
  if (!m) return false;
  const num = parseFloat(m[1]);
  const den = parseFloat(m[2]);
  return den > 0 && num >= den;
}

function futureReset(iso: string | null | undefined, now: number): string | null {
  if (!iso) return null;
  const t = new Date(iso).getTime();
  return !isNaN(t) && t > now ? iso : null;
}

// Вердикт доступности провайдера по его балансу. Нет баланса (источник не
// настроен, запрос не удался) — провайдер НЕ скрывается: отсутствие данных
// о квоте не доказательство паузы.
export function providerAvailabilityFromBalance(
  balance: ProviderBalanceInfo | null | undefined,
  now: number = Date.now(),
): ProviderAvailabilityVerdict {
  if (!balance) return { available: true, resetsAt: null };
  // Провайдер сам сообщает, что аккаунт недоступен
  if (!balance.available) return { available: false, resetsAt: futureReset(balance.resetsAt, now) };
  // Квотные провайдеры (GLM/Kimi/MiniMax): любое исчерпанное окно ставит на паузу.
  // Возврат — ближайший сброс среди исчерпанных; все сбросы в прошлом = данные
  // протухли (окно уже обновилось) и провайдер снова доступен
  const exhausted = (balance.windows ?? []).filter(quotaWindowExhausted);
  if (exhausted.length > 0) {
    const future = exhausted
      .map(w => futureReset(w.resetsAt, now))
      .filter((r): r is string => r !== null)
      .sort((a, b) => new Date(a).getTime() - new Date(b).getTime());
    if (future.length > 0) return { available: false, resetsAt: future[0] };
    const unknown = exhausted.some(w => futureReset(w.resetsAt, now) === null && !isPastReset(w.resetsAt, now));
    return unknown ? { available: false, resetsAt: null } : { available: true, resetsAt: null };
  }
  // Денежные провайдеры без окон квоты: нулевой баланс не даст выполнить ход
  const money = parseFloat(balance.totalBalance);
  if (!isNaN(money) && money <= 0) return { available: false, resetsAt: null };
  return { available: true, resetsAt: null };
}

function isPastReset(iso: string | null | undefined, now: number): boolean {
  if (!iso) return false;
  const t = new Date(iso).getTime();
  return !isNaN(t) && t <= now;
}

export interface HiddenProvider {
  option: ProviderFallbackOption;
  resetsAt: string | null;
}

// Провайдер, чья попытка миграции только что вернула ответ об исчерпании лимита —
// именно он вызвал(-порождает) карточку `provider_limit`, поэтому его кэшированный
// вердикт (баланс живёт 5 минут) forcibly перекрывается: splitByAvailability больше
// не поверит устаревшему available=true и не предложит ту же кнопку повторно
export function invalidateExhaustedVerdict<T extends Record<string, ProviderAvailabilityVerdict | undefined>>(
  verdicts: T,
  key: string,
  resetsAt: string | null = null,
): T {
  return { ...verdicts, [key]: { available: false, resetsAt } };
}

// Разводит сторонние провайдеры на доступные (кнопки) и скрытые (сноска).
// Опция без вердикта считается доступной — решение о скрытии принимается
// только по данным, а не по их отсутствию
export function splitByAvailability(
  providers: ProviderFallbackOption[],
  verdicts: Record<string, ProviderAvailabilityVerdict | undefined>,
): { available: ProviderFallbackOption[]; hidden: HiddenProvider[] } {
  const available: ProviderFallbackOption[] = [];
  const hidden: HiddenProvider[] = [];
  for (const p of providers) {
    const v = verdicts[p.key];
    if (v && !v.available) hidden.push({ option: p, resetsAt: v.resetsAt });
    else available.push(p);
  }
  return { available, hidden };
}

// Ближайший по времени возврата из скрытых провайдеров; без известного
// времени — null (сноска/пустое состояние идут вариантом без времени)
export function nearestReturn(hidden: HiddenProvider[]): HiddenProvider | null {
  let best: HiddenProvider | null = null;
  let bestT = Infinity;
  for (const h of hidden) {
    if (!h.resetsAt) continue;
    const t = new Date(h.resetsAt).getTime();
    if (isNaN(t) || t >= bestT) continue;
    bestT = t;
    best = h;
  }
  return best;
}

// «провайдер(а/ов)» для числа скрытых
export function providersPlural(n: number): string {
  const d10 = n % 10;
  const d100 = n % 100;
  if (d10 === 1 && d100 !== 11) return 'провайдер';
  if (d10 >= 2 && d10 <= 4 && (d100 < 12 || d100 > 14)) return 'провайдера';
  return 'провайдеров';
}

// Время возврата для фраз «вернётся …» / «освободится …»: тот же день —
// «в 14:30», другой день — «12 авг. в 14:30»
export function fmtReturnTime(resetsAt: string, now: number = Date.now()): string {
  const dt = new Date(resetsAt);
  if (isNaN(dt.getTime())) return '';
  const hhmm = dt.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  if (dt.toDateString() === new Date(now).toDateString()) return `в ${hhmm}`;
  return `${dt.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' })} в ${hhmm}`;
}
