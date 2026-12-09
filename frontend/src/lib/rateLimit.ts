import type { RateLimitInfo, UsageSnapshot } from '../types';
import { C } from './design';

// Окно лимита подписки с вычисленными процентом и уровнем тревоги
export interface RateWindow extends RateLimitInfo {
  pct: number;                          // 0..100 (0 если процент неизвестен)
  hasUtil: boolean;                     // пришёл ли реальный utilization (при низком расходе его нет)
  level: 'normal' | 'warn' | 'danger';
  stale?: boolean;                      // окно сброшено, а свежего снимка нет — данные устарели
}

const WINDOW_LABELS: Record<string, string> = {
  five_hour: '5 часов',
  rolling_5h: '5 часов',
  seven_day: 'Неделя',
  weekly: 'Неделя',
  seven_day_opus: 'Неделя · Opus',
  seven_day_sonnet: 'Неделя · Sonnet',
  seven_day_fable: 'Неделя · Fable',
  extra_usage: 'Перерасход · месяц',
};

export function windowLabel(type: string): string {
  if (WINDOW_LABELS[type]) return WINDOW_LABELS[type];
  // Незнакомое per-model окно (seven_day_<модель>) — читаемая подпись из ключа:
  // новые недельные окна Anthropic подхватываются без правок словаря
  const m = /^seven_day_(.+)$/i.exec(type);
  if (m) return `Неделя · ${m[1].charAt(0).toUpperCase()}${m[1].slice(1).replace(/_/g, ' ')}`;
  if (/5|five|hour/i.test(type)) return '5 часов';
  if (/week|seven|day/i.test(type)) return 'Неделя';
  return type || 'Лимит';
}

// Русские подписи статуса перерасхода — сырой статус API в UI не показываем
const OVERAGE_LABELS: Record<string, string> = {
  rejected: 'перерасход недоступен',
  allowed_warning: 'перерасход почти исчерпан',
};

export function overageLabel(status?: string): string {
  return OVERAGE_LABELS[status ?? ''] ?? 'перерасход ограничен';
}

// Цвета по уровню (из палитры design.ts): норма — нейтральный, внимание — янтарь, лимит — красный
export const RATE_COLORS: Record<RateWindow['level'], { fill: string; text: string; bg: string; border: string }> = {
  normal: { fill: C.textMuted, text: C.textSecondary, bg: C.bgWhite, border: C.border },
  warn:   { fill: C.warning, text: C.warningText, bg: C.warningBg, border: C.warning },
  danger: { fill: C.danger, text: C.dangerText, bg: C.dangerBg, border: C.dangerBorder },
};

function rateLevel(w: RateLimitInfo): RateWindow['level'] {
  const u = w.utilization ?? 0;
  if (w.status === 'rejected' || w.isUsingOverage || u >= 1) return 'danger';
  if (w.status === 'allowed_warning' || u >= 0.6) return 'warn';
  return 'normal';
}

// Служебные события Anthropic, а не отдельные лимиты: seven_day_overage_included дублирует
// недельное окно (сброс тот же), а общее правило seven_day_<модель> сделало бы из него
// окно «Overage included». Режем здесь — единственная точка, через которую идут и пилюля,
// и поповер (latestPerWindow и withAccountFallback сводятся к toRateWindows).
// nimbus_quill — недокументированный объект ответа oauth/usage (кодовое имя Anthropic, 0% без
// сброса): бэк его больше не пишет, но уже записанный снимок без сброса сам не протухнет
const NON_WINDOW_TYPES = new Set(['seven_day_overage_included', 'nimbus_quill']);

// Преобразует карту окон в отсортированный (по использованию, убыв.) массив
export function toRateWindows(rateLimits: Record<string, RateLimitInfo>): RateWindow[] {
  return Object.values(rateLimits)
    .filter(w => !NON_WINDOW_TYPES.has(w.limitType))
    .filter(w => typeof w.utilization === 'number' || !!w.status)
    .map(w => ({
      ...w,
      pct: Math.round(Math.min(1, Math.max(0, w.utilization ?? 0)) * 100),
      hasUtil: typeof w.utilization === 'number',
      level: rateLevel(w),
    }))
    .sort((a, b) => (b.utilization ?? 0) - (a.utilization ?? 0));
}

// «Худшее» окно: сначала по уровню тревоги, затем по использованию
export function worstWindow(windows: RateWindow[]): RateWindow | undefined {
  const rank = { danger: 2, warn: 1, normal: 0 };
  return [...windows].sort((a, b) => (rank[b.level] - rank[a.level]) || ((b.utilization ?? 0) - (a.utilization ?? 0)))[0];
}

// Последний снимок по каждому окну (для колец на экране usage), с временем снимка.
// Если самый свежий снимок окна без процента (live-события шлют utilization только у
// лимита), а раньше в ТОМ ЖЕ окне (сброс совпадает с точностью до пары минут) процент
// был — берём его: точная цифра опроса не должна затираться событием «в пределах нормы».
const SAME_WINDOW_MS = 5 * 60_000;

export function latestPerWindow(snapshots: UsageSnapshot[]): Array<RateWindow & { timestamp?: string }> {
  const latest = new Map<string, UsageSnapshot>();
  const latestWithUtil = new Map<string, UsageSnapshot>();
  for (const s of snapshots) {
    const ts = new Date(s.timestamp).getTime();
    const prev = latest.get(s.limitType);
    if (!prev || ts > new Date(prev.timestamp).getTime()) latest.set(s.limitType, s);
    if (typeof s.utilization === 'number') {
      const prevU = latestWithUtil.get(s.limitType);
      if (!prevU || ts > new Date(prevU.timestamp).getTime()) latestWithUtil.set(s.limitType, s);
    }
  }
  const map: Record<string, RateLimitInfo> = {};
  latest.forEach((s, k) => {
    let utilization = s.utilization;
    if (typeof utilization !== 'number') {
      const withUtil = latestWithUtil.get(k);
      const sameWindow = withUtil?.resetsAt && s.resetsAt
        && Math.abs(new Date(withUtil.resetsAt).getTime() - new Date(s.resetsAt).getTime()) < SAME_WINDOW_MS;
      if (sameWindow) utilization = withUtil!.utilization;
    }
    map[k] = { limitType: s.limitType, utilization, status: s.status, isUsingOverage: s.isUsingOverage, resetsAt: s.resetsAt, overageStatus: s.overageStatus, overageResetsAt: s.overageResetsAt };
  });
  return toRateWindows(map).map(w => ({ ...w, timestamp: latest.get(w.limitType)?.timestamp }));
}

// Окна чата поверх снимков аккаунта: живое событие чата — самое свежее, а если оно пришло
// без процента (в нормальном режиме так почти всегда), latestPerWindow подставит процент
// того же окна из снимка. Окна, которых в чате нет вовсе, приходят из снимка — так цифры
// видны с открытия чата, до первого хода.
// Событие чата помечается временем «сейчас», поэтому устаревшее отбрасываем, иначе оно
// перебило бы свежий снимок: окно уже сброшено (resetsAt в прошлом) или событие без процента
// и без сброса, а у аккаунта это окно есть (такому событию нечем уточнить снимок).
// Снимки аккаунта из уже сброшенного окна отбрасываются по тому же условию: старый «90%»
// после сброса — неправда. Но окно при этом не пропадает: если свежих данных о нём нет
// (опрос лимитов лёг), оно остаётся прочерком с пометкой stale — «данные устарели».
// Снимок БЕЗ сброса сам протухнуть не может, поэтому живёт не дольше NO_RESET_MAX_AGE_MS и
// после этого отбрасывается целиком, без прочерка: окна, о котором так давно нет вестей, может
// уже не быть. Прод 08.11: Anthropic снял 5-часовой лимит с тарифа, five_hour из ответов
// пропал, а снимок oauth «0% без сброса» от 31.10 неделю висел на пилюле строкой «5 часов 0%».
const NO_RESET_MAX_AGE_MS = 6 * 3600_000;

export function withAccountFallback(chat: RateLimitInfo[], accountSnapshots: UsageSnapshot[], now: string = new Date().toISOString()): RateWindow[] {
  const nowMs = new Date(now).getTime();
  const expired = (resetsAt?: string) => !!resetsAt && new Date(resetsAt).getTime() <= nowMs;
  const outdated = (s: UsageSnapshot) => !s.resetsAt && nowMs - new Date(s.timestamp).getTime() > NO_RESET_MAX_AGE_MS;
  const account = accountSnapshots.filter(s => !expired(s.resetsAt) && !outdated(s));
  const accountTypes = new Set(account.map(s => s.limitType));
  const live = chat.filter(w =>
    !expired(w.resetsAt)
    && (typeof w.utilization === 'number' || !!w.resetsAt || !accountTypes.has(w.limitType)));
  const fresh = latestPerWindow([
    ...account,
    ...live.map(w => ({
      timestamp: now, limitType: w.limitType, utilization: w.utilization, status: w.status,
      isUsingOverage: w.isUsingOverage, resetsAt: w.resetsAt, overageStatus: w.overageStatus, overageResetsAt: w.overageResetsAt,
    })),
  ]);
  const seen = new Set(fresh.map(w => w.limitType));
  const staleByType = new Map<string, UsageSnapshot>();
  for (const s of accountSnapshots) {
    if (seen.has(s.limitType) || NON_WINDOW_TYPES.has(s.limitType) || !expired(s.resetsAt)) continue;
    const prev = staleByType.get(s.limitType);
    if (!prev || new Date(s.timestamp).getTime() > new Date(prev.timestamp).getTime()) staleByType.set(s.limitType, s);
  }
  const stale: RateWindow[] = [...staleByType.values()].map(s => ({
    limitType: s.limitType, resetsAt: s.resetsAt, pct: 0, hasUtil: false, level: 'normal', stale: true,
  }));
  return [...fresh, ...stale];
}

// Короткие подписи окон для пилюли шапки (полные — windowLabel, в поповере)
const SHORT_WINDOW_LABELS: Record<string, string> = {
  five_hour: '5ч',
  rolling_5h: '5ч',
  seven_day: 'Нед',
  weekly: 'Нед',
  extra_usage: 'Доп',
};

export function shortWindowLabel(type: string): string {
  if (SHORT_WINDOW_LABELS[type]) return SHORT_WINDOW_LABELS[type];
  const m = /^seven_day_(.+)$/i.exec(type);
  if (m) return `${m[1].charAt(0).toUpperCase()}${m[1].slice(1).replace(/_/g, ' ')}`;
  if (/5|five|hour/i.test(type)) return '5ч';
  if (/week|seven|day/i.test(type)) return 'Нед';
  // Незнакомый ключ сырым идентификатором на пилюлю не пускаем — полное имя в подсказке и поповере
  return 'Др.';
}

// Порядок окон на пилюле — постоянный (5ч → неделя → по моделям → перерасход), а не по
// проценту: иначе окна прыгали бы местами по ходу разговора
function pillRank(type: string): number {
  if (/^seven_day_/i.test(type)) return 2;
  if (type === 'extra_usage') return 3;
  const s = shortWindowLabel(type);
  return s === '5ч' ? 0 : s === 'Нед' ? 1 : 4;
}

export interface RatePillSegment {
  limitType: string;
  label: string;                        // «5ч», «Нед», «Opus»
  text: string;                         // «41%», «100%+» (перерасход), «—» (процент неизвестен)
  pct: number | null;                   // 0..100 для мини-бара; null — процент неизвестен
  level: RateWindow['level'];
  stale?: boolean;                      // данные окна устарели (прочерк без мини-бара)
}

function toSegment(w: RateWindow): RatePillSegment {
  return {
    limitType: w.limitType,
    label: shortWindowLabel(w.limitType),
    text: w.hasUtil ? `${w.pct}%${w.isUsingOverage ? '+' : ''}` : '—',
    pct: w.hasUtil ? w.pct : null,
    level: w.level,
    stale: w.stale,
  };
}

// Все окна для пилюли шапки: «5ч 41% · Нед 12% · Opus 30%»
export function ratePillSegments(windows: RateWindow[]): RatePillSegment[] {
  return [...windows]
    .sort((a, b) => (pillRank(a.limitType) - pillRank(b.limitType)) || a.limitType.localeCompare(b.limitType))
    .map(toSegment);
}

// Не больше max окон в постоянном порядке; more — сколько не влезло (у кольцевой пилюли
// эти окна живут только строками поповера, счётчика на лицевой стороне нет)
export const PILL_MAX_WINDOWS = 3;

export function ratePillVisible(windows: RateWindow[], max: number = PILL_MAX_WINDOWS): { segments: RatePillSegment[]; more: number } {
  const all = ratePillSegments(windows);
  return { segments: all.slice(0, max), more: Math.max(0, all.length - max) };
}

// Колец под окна на пилюле шапки два (mid и inner), внешнее — контекст
export const RING_WINDOWS = 2;

// Кандидат на текст кольцевой пилюли: контекст, окно лимита или квота провайдера
export interface RingPillCandidate {
  label: string;                        // «Ctx», «5ч», «GLM»; пусто — без подписи (баланс DeepSeek)
  text: string;                         // «62%», «100%+», «4.20 USD»
  pct: number | null;                   // null — процента нет (окно без utilization, баланс)
  level: RateWindow['level'];
  stale?: boolean;                      // окно с устаревшими данными
}

// Что написать на пилюле: одно значение, без «+N»
export interface RingPillHead {
  label: string;
  text: string;
  level: RateWindow['level'];
  // value — обычное значение; fresh — «Ctx ✦» после сжатия; calm — «в норме» (процентов
  // нет ни у кого); unknown — «—» (все окна устарели)
  kind: 'value' | 'fresh' | 'calm' | 'unknown';
  // Подпись принадлежит контексту (минор R-Z3х, пункт 1): «это контекст» — свойство
  // кандидата, проставляемое ringPillHead, а не вычисление по списку others. Маркер
  // data-pill-label="ctx" в ChatHeaderBar ставится только по нему: новый источник
  // подписей в others маркер автоматически не получает.
  ctx: boolean;
}

const LEVEL_RANK: Record<RateWindow['level'], number> = { danger: 2, warn: 1, normal: 0 };

// Подпись контекста на кольцевой пилюле. Единый источник для компонента (мобильный guard
// прячет именно её) и тестов: при переименовании метки мобильная защита следует за константой,
// а не за устаревшим литералом (минор R-М5, задача 7af08c6e)
export const CTX_PILL_LABEL = 'Ctx';

// Оценка контекста как кандидат: подпись «Ctx», процент, если он есть
export function contextCandidate(estimate: { pct?: number; level: RateWindow['level'] }): RingPillCandidate {
  return {
    label: CTX_PILL_LABEL,
    text: estimate.pct !== undefined ? `${estimate.pct}%` : '—',
    pct: estimate.pct ?? null,
    level: estimate.level,
  };
}

// Окна лимитов как кандидаты — в порядке колец (pillRank), включая окна вне колец
export function windowCandidates(windows: RateWindow[]): RingPillCandidate[] {
  return ratePillSegments(windows).map(s => ({ label: s.label, text: s.text, pct: s.pct, level: s.level, stale: s.stale }));
}

// Худший кандидат: выше уровень → больший процент → с процентом важнее, чем без →
// порядок кандидатов (контекст, затем кольца). Сортировка стабильная — ничья держит порядок
export function worstRingCandidate(candidates: RingPillCandidate[]): RingPillCandidate | undefined {
  return [...candidates].sort((a, b) =>
    (LEVEL_RANK[b.level] - LEVEL_RANK[a.level]) || ((b.pct ?? -1) - (a.pct ?? -1)))[0];
}

// Текст кольцевой пилюли. ctx — оценка контекста (null — её нет вовсе), others — окна
// или квота провайдера в порядке колец. idle — что написать, когда сказать больше нечего:
// баланс DeepSeek в норме в начале сессии, пока оценки контекста нет (спека 5.8b).
// null — показывать нечего
export function ringPillHead(
  ctx: { pct?: number; level: RateWindow['level']; fresh?: boolean } | null,
  others: RingPillCandidate[],
  idle?: RingPillCandidate,
): RingPillHead | null {
  // Только что сжатый контекст без оценки — «Ctx ✦», пока ни одно окно не тревожит
  if (ctx && ctx.pct === undefined && ctx.fresh && !others.some(o => o.level !== 'normal'))
    return { label: CTX_PILL_LABEL, text: '✦', level: 'normal', kind: 'fresh', ctx: true };
  // Кандидат контекста держим по ссылке: признак ctx в head — равенство именно с ним,
  // а не сравнение подписей со списком others (минор R-Z3х, пункт 1)
  const ctxCand = ctx ? contextCandidate(ctx) : undefined;
  const worst = worstRingCandidate([...(ctxCand ? [ctxCand] : []), ...others]);
  if (!worst) return idle ? { label: idle.label, text: idle.text, level: idle.level, kind: 'value', ctx: false } : null;
  if (worst.pct === null && worst.level === 'normal') {
    // Процентов нет ни у кого: «худшее» выбралось бы наугад, его подпись ничего не значит
    const allStale = others.length > 0 && others.every(o => o.stale);
    return allStale
      ? { label: '', text: '—', level: 'normal', kind: 'unknown', ctx: false }
      : { label: '', text: 'в норме', level: 'normal', kind: 'calm', ctx: false };
  }
  return { label: worst.label, text: worst.text, level: worst.level, kind: 'value', ctx: worst === ctxCand };
}

// Длина дуги кольца: доля окружности L, но не короче 3px (малая доля на внутреннем
// кольце иначе становится точкой) и, пока не 100%, не длиннее L − 1.5 (99% ≠ 100%).
// Пороги — в экранных пикселях: иконка 20×20 рисуется в viewBox 20, единица = 1px.
// При r 9 / 6 / 3 минимум 3px — это ≈5.3% outer, ≈8% mid, ≈15.9% inner
export function ringArcLength(pct: number | null, circumference: number): number {
  if (pct === null || pct <= 0) return 0;
  const arc = Math.max((Math.min(100, pct) / 100) * circumference, 3);
  return pct < 100 ? Math.min(arc, circumference - 1.5) : arc;
}


// Ярлыки источника снимка (UsageSnapshot.source) для подписи свежести на вкладке аккаунта
const SNAPSHOT_SOURCE_LABELS: Record<string, string> = {
  turn: 'Живой ход',
  probe: 'Пинг',
  oauth: 'OAuth-опрос',
};

// Последний по времени снимок С ПРОЦЕНТОМ — именно он говорит, насколько свежи цифры
// (rate_limit_event ходов шлёт одни resets, без utilization такой снимок не считается)
export function latestWithUtilization(snapshots: UsageSnapshot[]): UsageSnapshot | null {
  let best: UsageSnapshot | null = null;
  let bestT = 0;
  for (const s of snapshots) {
    if (typeof s.utilization !== 'number') continue;
    const t = new Date(s.timestamp).getTime();
    if (isNaN(t)) continue;
    if (!best || t > bestT) { best = s; bestT = t; }
  }
  return best;
}

// Подпись свежести данных аккаунта: «Пинг · 3 мин назад», «Живой ход · только что»;
// снимок без источника (записи до фичи) — только возраст: «12 мин назад»
export function snapshotFreshnessLabel(source: UsageSnapshot['source'], timestamp: string, now: number = Date.now()): string | null {
  const t = new Date(timestamp).getTime();
  if (isNaN(t)) return null;
  const mins = Math.max(0, Math.floor((now - t) / 60000));
  const age = mins < 1 ? 'только что' : mins < 60 ? `${mins} мин назад` : `${Math.floor(mins / 60)} ч назад`;
  const src = source ? SNAPSHOT_SOURCE_LABELS[source] : undefined;
  return src ? `${src} · ${age}` : age;
}

// Время сброса окна: относительное (<6ч) либо абсолютное
export function fmtReset(resetsAt?: string): string {
  if (!resetsAt) return '';
  const t = new Date(resetsAt).getTime();
  if (isNaN(t)) return '';
  const diff = t - Date.now();
  if (diff <= 0) return 'скоро';
  if (diff < 6 * 3600_000) {
    const h = Math.floor(diff / 3600_000);
    const m = Math.floor((diff % 3600_000) / 60_000);
    return h > 0 ? `через ${h}ч ${m}м` : `через ${m}м`;
  }
  const d = new Date(t);
  const hhmm = d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString()
    ? `в ${hhmm}`
    : `${d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' })}, ${hhmm}`;
}

// Короткий остаток до сброса окна для строки квоты: «45м», «3ч 20м», «2д 11ч»; прошло — «скоро».
// Пусто — срока нет или не разобрать. Полную дату даёт fmtReset (подсказка строки)
export function fmtResetShort(resetsAt?: string | null, now: number = Date.now()): string {
  if (!resetsAt) return '';
  const t = new Date(resetsAt).getTime();
  if (isNaN(t)) return '';
  const diff = t - now;
  if (diff <= 0) return 'скоро';
  const totalMin = Math.max(1, Math.floor(diff / 60_000));
  const d = Math.floor(totalMin / 1440);
  const h = Math.floor((totalMin % 1440) / 60);
  const m = totalMin % 60;
  if (d > 0) return h > 0 ? `${d}д ${h}ч` : `${d}д`;
  if (h > 0) return m > 0 ? `${h}ч ${m}м` : `${h}ч`;
  return `${m}м`;
}
