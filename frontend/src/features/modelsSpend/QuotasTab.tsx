// Вкладка «Квоты и деньги» раздела «Модели и расход» (макет docs/mockups/models-spend-v3.html §1).
// KPI-лента → переход в аналитику → единая сетка карточек (квоты, кошельки, заглушки планов)
// → все провайдеры. Состояния §4: скелетон, ошибка-баннер, протухшие данные, пусто,
// недоступная/исчерпанная квота.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { AlertTriangle, ArrowUpCircle, ExternalLink } from 'lucide-react';
import type { ProviderBalanceInfo, SpendOverviewResponse, SubscriptionUsage, UsageResponse, UsageSnapshot } from '../../types';
import { api } from '../../lib/api';
// Клиент планов зовём напрямую из features/spend: в lib/api.ts ключ api.plans занят
// доменом «карта плана» (features/plan, его spread идёт позже spendApi) — тот же
// приём, что в usePaymentReminder
import { spendApi } from '../spend/api';
import { C, FONT, FS, GROUP_COLORS, MODAL_W, R, SP } from '../../lib/design';
import { Button, ConfirmDialog, Dot, InlineSegmented, Notice } from '../../components/ui';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { MOBILE_MAX, useIsMobile, useWindowWidth } from '../../lib/breakpoints';
import {
  balanceAccountKeys, cliProviderKeys, getModels, getProviders, modelLabel, providerCapsByKey, providerKeyOf, providerLabel, useModels,
} from '../../lib/models';
import type { ProviderCapabilities } from '../../lib/models';
import { modelUnavailableText, unavailableModelName } from '../../lib/providerLimit';
import { fmtReset, latestPerWindow, snapshotFreshnessLabel, windowLabel, worstWindow } from '../../lib/rateLimit';
import { rotationBadgeState } from '../../lib/rotation';
import type { RotationBadgeState } from '../../lib/rotation';
import { plural } from '../../lib/plural';
import { addDaysUtc, openSpend, spendQuery, todayUtc } from '../../lib/spendContract';
import { isFreeProviderKey, providerFreeBadge } from '../../lib/spendSources';
import { COST_TIER_PILL } from '../../lib/costTiers';
import { isLocalEngineKey } from '../../lib/localEngine';
import { showToast } from '../../lib/toast';
import { CLI_CHANGELOG_URL, cliChangesSummary } from '../../lib/cliChangesSummary';
import { KpiRibbon } from './KpiRibbon';
import { ProviderCard } from './ProviderCard';
import type { FreshnessSpec, PillSpec, ProviderCardData, UnavailableModelRow } from './ProviderCard';
import { parseQuotaWindow, type QuotaWindowView } from './QuotaWindow';
import { BalanceChip, type BalanceChipData } from './BalanceChip';
import { ProviderPaymentDialog } from './ProviderPaymentDialog';
import type { PaymentDialogOpen } from './ProviderPaymentDialog';
import type { PaymentWalletView } from './ProviderPaymentSection';
import {
  apiCreditsView, applyBillingResult, applyPlanResult, BILLING_INITIAL, gridPlaceholders, isEmptyProvidersState,
  placeholderHint, planForCard, PLANS_INITIAL, quotaCardGrid, shouldLoadPlans,
} from './plans';
import type { BillingUiState, PlansUiState } from './plans';
import { applyClosePeriod, closePeriodErrorText, closePeriodToast } from './paymentReminder';
import { notifyPlansMutated } from './plansEvents';
import { useCardViewMode, type CardViewMode } from './useCardViewMode';
import { onLogoutReset } from '../../lib/logoutReset';
import type { PlanForecastDto, ProviderBillingRowDto, ProviderBillingSliceDto } from '../spend/types';

// === Локальные хелперы (не вынесены в lib — повторяем) ===

const STALE_MS = 30 * 60 * 1000;
// Каденс авто-ретрая упавших провайдеров (и обновления снимков): те же 60с, что и
// интервал опроса ниже. Счётчик «повтор через N сек» на карточке ошибки идёт от этого окна.
const RETRY_INTERVAL_MS = 60_000;
const fmtAgo = (iso: string) => {
  const t = new Date(iso).getTime();
  if (isNaN(t)) return null;
  const mins = Math.floor((Date.now() - t) / 60000);
  if (mins < 1) return 'только что';
  if (mins < 60) return `${mins} мин назад`;
  const h = Math.floor(mins / 60);
  return h < 24 ? `${h} ч назад` : `${Math.floor(h / 24)} дн назад`;
};
const fmtClock = (iso: string) => {
  const d = new Date(iso);
  return isNaN(d.getTime()) ? '' : d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
};
const isStale = (iso?: string | null) => {
  if (!iso) return false;
  const t = new Date(iso).getTime();
  return !isNaN(t) && Date.now() - t > STALE_MS;
};
// Кошелёк провайдера — из того же среза баланса, что и карточка (не второй запрос).
// Не деньги ('%') или нечисло — строки кошелька нет. Общая для карточки и диалога
// настройки (D1: диалог определяет доступность источника «Баланс провайдера» по
// данным среза провайдера, а не по сохранённому плану)
const walletOf = (bal: ProviderBalanceInfo): PaymentWalletView | null => {
  if (bal.currency === '%') return null;
  const amount = parseFloat(bal.totalBalance);
  if (!Number.isFinite(amount)) return null;
  return {
    amount,
    currency: bal.currency,
    freshnessText: bal.asOf
      ? (isStale(bal.asOf) ? `на ${fmtClock(bal.asOf)}` : fmtAgo(bal.asOf) ?? undefined)
      : undefined,
  };
};
const TOPUP_URL: Record<string, string> = {
  deepseek: 'https://platform.deepseek.com/top_up',
  openrouter: 'https://openrouter.ai/settings/credits',
};
const CABINET_URL: Record<string, string> = {
  glm: 'https://z.ai/manage-apikey/rate-limits',
  deepseek: 'https://platform.deepseek.com/usage',
  openrouter: 'https://openrouter.ai/activity',
  gpt: 'https://chatgpt.com/codex/settings/usage',
};

// Цвет точки провайдера — детерминированный из палитры групп (как на экране «Использование»)
const SOURCE_IDX: Record<string, number> = {
  glm: 0, minimax: 1, claude: 2, alibabacloud: 3, deepseek: 5, kimi: 6,
};
function sourceColor(accountKey: string): string {
  // Аккаунты одного провайдера («opencode-go#2») — цвета провайдера, различаются подписью
  const key = providerKeyOf(accountKey);
  const idx = SOURCE_IDX[key];
  if (idx != null) return GROUP_COLORS[idx];
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return GROUP_COLORS[h % GROUP_COLORS.length];
}

type ProvUsage = { balance: ProviderBalanceInfo | null; snapshots: { timestamp: string; balance: number; currency: string }[] };
type ProvState = ProvUsage | undefined | null;   // undefined=загрузка, null=ошибка

// Эпоха админского входа (К1, «поздние ответы отбрасывать по поколению загрузки/
// эпохе входа»): поднимается синхронно при выходе (тот же механизм, что у полосы-
// напоминания). Запрос планов или настроек, начатый до подъёма, принадлежит
// завершённой сессии: его поздний ответ не возвращает админские данные на экран и
// не пишет админские блоки карточек. Модульная переменная — переживает remount'ы
// вкладки внутри одной сессии и не переживает выход
let adminSessionEpoch = 0;
onLogoutReset(() => { adminSessionEpoch++; });

// === Заголовок полосы ===
function Lane({ title, hint, right }: { title: string; hint?: string; right?: ReactNode }) {
  return (
    <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: SP.sm, flexWrap: 'wrap', margin: `${SP.lg}px 0 ${SP.sm}px` }}>
      <div>
        <span style={{ fontFamily: FONT.serif, fontSize: FS.lg, fontWeight: 700, color: C.textHeading }}>{title}</span>
        {hint && <div style={{ marginTop: 2, fontSize: FS.xs, color: C.textMuted }}>{hint}</div>}
      </div>
      {right}
    </div>
  );
}

// === Чип провайдера в полосе «Все провайдеры» (.pchip) ===
function ProviderChip({ name, color, off, badge, count }: { name: string; color: string; off?: boolean; badge?: string | null; count?: string }) {
  return (
    <span style={{
      display: 'inline-flex', alignItems: 'center', gap: 7, padding: '6px 11px',
      background: C.bgWhite, border: off ? `1px dashed ${C.dashed}` : `1px solid ${C.border}`, borderRadius: 999,
      fontSize: FS.sm, color: off ? C.textMuted : C.textPrimary,
    }}>
      <Dot color={off ? C.textMuted : color} size={7} />
      {name}
      {badge && (
        <span style={{ background: C.successBg, border: `1px solid ${C.success}`, color: C.successText, padding: '1px 7px', borderRadius: R.md, fontSize: FS.xs, fontWeight: 600 }}>
          {badge}
        </span>
      )}
      {count && <span style={{ fontSize: FS.xs, color: C.textMuted }}>{count}</span>}
    </span>
  );
}

// === Нормализация в общую вью-модель (провайдеры + подписки → ProviderCardData) ===

// Последний снимок по времени (любой, не только с долей) — для возраста свежести.
// latestWithUtilization не подходит: аккаунт может приносить только resets-события ходов.
function lastSnapshot(snaps: UsageSnapshot[]): UsageSnapshot | null {
  let best: UsageSnapshot | null = null;
  let bestT = -Infinity;
  for (const s of snaps) {
    const t = new Date(s.timestamp).getTime();
    if (isNaN(t) || t <= bestT) continue;
    best = s; bestT = t;
  }
  return best;
}

function providerFreshness(asOf?: string | null): FreshnessSpec | undefined {
  if (!asOf || !fmtAgo(asOf)) return undefined;
  const stale = isStale(asOf);
  return {
    dot: stale ? C.warning : C.success,
    text: stale ? `на ${fmtClock(asOf)}` : fmtAgo(asOf)!,
    textTone: stale ? C.warningText : undefined,
  };
}

// Префикс сброса худшего окна для хинта: пятичасовое — «сброс окна», недельное — «сброс недели»
const isFiveHourReset = (t: string) => /5|five|hour/i.test(t);

// Хинт подписки: «сброс недели 11 авг, 03:00 · новые чаты направляются сюда».
// Время опасного окна подсвечено dangerText; reason — из rotationBadgeState.
function buildSubHint(worst: ReturnType<typeof worstWindow>, rot: RotationBadgeState): ReactNode {
  if (!worst || !worst.resetsAt) return <>{rot.reason}</>;
  const prefix = isFiveHourReset(worst.limitType)
    ? 'сброс окна'
    : worst.limitType.includes('extra') ? 'сброс перерасхода' : 'сброс недели';
  const resetStr = fmtReset(worst.resetsAt);
  const danger = worst.level === 'danger';
  return <>
    {prefix}{' '}
    <span style={danger ? { color: C.dangerText } : undefined}>{resetStr}</span>
    {' · '}{rot.reason}
  </>;
}

interface SubFreshness { corner: FreshnessSpec; detail: ReactNode; copyCommand: string | null }

// Свежесть подписки по каналу данных (таблица из архитектурного решения): точка/текст в
// углу шапки + полная подпись в раскрытии. Не возраст, а состояние опроса OAuth.
function subFreshness(sub: SubscriptionUsage, pollStatus: string | undefined, lastSnap: UsageSnapshot): SubFreshness {
  const ts = lastSnap.timestamp;
  if (pollStatus === 'unauthorized') {
    return {
      corner: { dot: C.textMuted, text: `по ходам · ${fmtAgo(ts) ?? ''}`, textTone: C.textMuted },
      detail: <>Опрос лимитов недоступен: в профиле аккаунта setup-токен, а не полноценный вход. Цифры обновляются только когда в этом аккаунте идёт чат.</>,
      copyCommand: sub.loginCommand ?? null,
    };
  }
  if (pollStatus === 'rate_limited') {
    return {
      corner: { dot: C.warning, text: `на ${fmtClock(ts)}`, textTone: C.warningText },
      detail: <>Опрос лимитов упёрся в ограничение частоты: у setup-токена оно около раза в час. Показаны последние снимки. Полноценный вход в профиль аккаунта снимает ограничение.</>,
      copyCommand: sub.loginCommand ?? null,
    };
  }
  // 429 на продлении access-токена: вход в профиле живой, повтор идёт сам — команду
  // входа не предлагаем, иначе вкладка гоняла бы человека логиниться впустую
  if (pollStatus === 'refresh_rate_limited') {
    return {
      corner: { dot: C.warning, text: `на ${fmtClock(ts)}`, textTone: C.warningText },
      detail: <>Продление токена профиля упёрлось в ограничение частоты — повторим автоматически. Показаны последние снимки.</>,
      copyCommand: null,
    };
  }
  if (pollStatus === 'error') {
    return {
      corner: { dot: C.warning, text: `на ${fmtClock(ts)}`, textTone: C.warningText },
      detail: <>Опрос лимитов не отвечает — показаны последние снимки.</>,
      copyCommand: null,
    };
  }
  if (isStale(ts)) {
    return {
      corner: { dot: C.warning, text: `на ${fmtClock(ts)}`, textTone: C.warningText },
      detail: <>Опрос лимитов не приносит свежих цифр дольше получаса.</>,
      copyCommand: null,
    };
  }
  return {
    corner: { dot: C.success, text: fmtAgo(ts) ?? '' },
    detail: <>Откуда цифры: {snapshotFreshnessLabel(lastSnap.source, ts)}</>,
    copyCommand: null,
  };
}

interface SubCtx {
  rotationThreshold: number;
  weeklyThreshold: number;
  routingTarget?: string;
  pollStatuses: Record<string, string>;
  freeAvailable: boolean;
  subs: Record<string, SubscriptionUsage>;
  usageError: boolean;
  // Класс цены карточки подписки — из caps ПРОВАЙДЕРА этой карточки (/api/models,
  // costTier). Ключ карточки ведёт в общий производитель пилюли, поэтому класс и
  // пилюля берутся одного провайдера: подписка любого другого провайдера не должна
  // называться чужой ценой. Нет класса — каталог не пришёл: пилюли класса нет,
  // карточка не врёт.
  caps?: (key: string) => Pick<ProviderCapabilities, 'costTier'>;
  // Досрочный сброс пометки «модель недоступна» — эндпоинт админский, поэтому у остальных
  // строки пометок остаются, а кнопки нет
  onRecheckModel?: (key: string, model: string) => Promise<void>;
}

// Пометки подписки → строки карточки: человеческий текст плюс сырой id для сброса.
// Имя модели резолвится каталогом (id приходит нормализованным, «fable[1m]»).
function unavailableModelRows(sub: SubscriptionUsage): UnavailableModelRow[] {
  return (sub.unavailableModels ?? []).map(m => ({
    model: m.model,
    text: modelUnavailableText(unavailableModelName(m.model, modelLabel), m.reason, m.until),
  }));
}

// Ранг тарифа по ярлыку с бэка ("Max 20×", "Max 5×", "Max", "Pro") — копия
// ClaudeSubscriptionTier.Rank: пул срезает всё, кроме высшего тарифа набора (TopTier),
// и без ранга карточка не может отличить резерв от рабочего аккаунта. 0 — тариф не
// пришёл или не распознан.
function tierRank(tier: string | null | undefined): number {
  const t = (tier ?? '').toLowerCase().replace(/[^a-zа-я0-9]/gi, '');
  if (!t) return 0;
  if (t.includes('20')) return 4;
  if (t.includes('max') && t.includes('5')) return 3;
  if (t.includes('max')) return 2;
  if (t.includes('pro')) return 1;
  return 0;
}

// Пилюли шапки карточки подписки: тариф + ограничения. Третья ось наблюдаемости рядом
// с бейджем «в ротации»: false → «Без Opus и 1M» (объединяем в одну пилюлю, минус
// ширина и одна ложная «тревога»), null/undefined — поле не пришло со старого бэка
// (обратная совместимость снимков), дефолт true неинформативен и пилюлю не рисует.
// Тон plain: ограничение — постоянное свойство тарифа, а не «сейчас что-то не так»;
// янтарь остаётся только у бейджа ротации.
export function subscriptionPills(sub: SubscriptionUsage): PillSpec[] {
  const pills: PillSpec[] = [];
  if (sub.tier) pills.push({ label: `Тариф: ${sub.tier}`, tone: 'plain' });
  const limits = limitsLabel(sub);
  if (limits) pills.push({ label: limits, tone: 'plain' });
  // Маршруты аутентификации (SUB-2KEY, требование A9): по какому маршруту идёт ход
  // сейчас и состояние резервного API-маршрута. Поля приходят только с нового бэка —
  // у старых снимков (undefined) пилюль нет, карточка не врёт.
  // Хвост ревью b5ef6e28: «(резерв)» — только у записей с резервным ключом. У легаси
  // «только API» (ApiKey без OAuth) резерва нет, и подпись про резерв врала бы.
  if (sub.authRoute === 'api') {
    pills.push({
      label: sub.apiRouteDown
        ? 'Маршрут: API-ключ недоступен'
        : sub.hasFallbackApiKey
          ? 'Ход идёт по API-ключу (резерв)'
          : 'Ход идёт по API-ключу',
      tone: sub.apiRouteDown ? 'warn' : 'info',
    });
  } else if (sub.authRoute === null && sub.hasFallbackApiKey) {
    // Оба маршрута записи мертвы: OAuth-окно/токен и API-ключ
    pills.push({ label: 'Оба маршрута недоступны', tone: 'danger' });
  } else if (sub.hasFallbackApiKey) {
    pills.push({ label: 'Резерв: API-ключ', tone: 'plain' });
  }
  return pills;
}

// Пилюли ограничений для раскрытия карточки — то же, что в шапке, без тарифа. Тариф НЕ
// включаем: он уже отдельной строкой `<Pill>Тариф: …</Pill>` рядом. Дубль нужен в двух
// случаях: на узких вьюпортах шапка переносится на две строки и читается хуже, и для
// карточек без тарифа (tier: null) — там это единственное место, где ограничения видны.
export function subscriptionExpandedPills(sub: SubscriptionUsage): PillSpec[] {
  const limits = limitsLabel(sub);
  return limits ? [{ label: limits, tone: 'plain' }] : [];
}

// Собираем «Без Opus» / «Без 1M» / «Без Opus и 1M». false на обоих → одна пилюля, не
// две — иначе на узких вьюпортах две warn-плашки съедают место и обесценивают янтарь
// бейджа ротации рядом.
function limitsLabel(sub: SubscriptionUsage): string | null {
  const parts: string[] = [];
  if (sub.supportsOpus === false) parts.push('Opus');
  if (sub.supports1M === false) parts.push('1M');
  return parts.length ? `Без ${parts.join(' и ')}` : null;
}

// Подписка Claude → общая вью-модель. Окна — напрямую из latestPerWindow: при !hasUtil
// не выдумываем «0%», а пишем «в пределах нормы» (как UsageWidget.WindowRow).
export function buildSubscriptionCard(key: string, sub: SubscriptionUsage, ctx: SubCtx): ProviderCardData {
  const name = sub.name ?? key;
  const color = sourceColor('claude');   // оба аккаунта пула — один цвет, различаются именем
  const pollStatus = ctx.pollStatuses[key];
  const lastSnap = lastSnapshot(sub.snapshots);
  // Ценовой класс карточки подписки — из caps ПРОВАЙДЕРА этой карточки (/api/models,
  // costTier): ключ карточки ведёт в общий производитель пилюли, поэтому класс и пилюля
  // берутся одного провайдера — подписка любого другого провайдера не должна называться
  // чужой ценой. У Claude нет квотной карточки, поэтому класс виден только здесь:
  // приезжает «expensive» (дорого). null (каталог не пришёл) — пилюли нет, карточка не врёт.
  const costTier = ctx.caps?.(key).costTier ?? null;
  // Пометки живут независимо от снимков: аккаунт без единого снимка тоже может не пускать
  // модель, поэтому блок нужен обеим веткам возврата
  const unavailableModels = unavailableModelRows(sub);
  const onRecheckModel = ctx.onRecheckModel
    ? (model: string) => ctx.onRecheckModel!(key, model)
    : undefined;

  // Нет снимков совсем — «пустая» карточка: имя + тариф + хинт, без нулевых шкал (не ошибка)
  if (!lastSnap) {
    const unauthorized = pollStatus === 'unauthorized';
    return {
      key, name, color, state: 'ready', isFree: false, dim: ctx.usageError, onRetry: () => {},
      windows: [], labelWidth: 92,
      // Тариф и ограничения (объединённая «Без Opus и 1M») — в шапке; раскрытия у
      // пустой карточки нет, кроме unauthorized с loginCommand. На карточке без тарифа
      // (tier: null) ограничения попадают только в expandedPills — ProviderCard
      // рендерит их в раскрытии гейтом `data.tier || data.expandedPills?.length`.
      pills: [...subscriptionPills(sub), ...providerPricePills(key, costTier)],
      costTier,
      expandedPills: subscriptionExpandedPills(sub),
      hint: unauthorized
        ? 'Опрос лимитов недоступен — в профиле нет полноценного входа'
        : pollStatus === 'rate_limited'
          ? 'Опрос лимитов упёрся в ограничение частоты — повторим позже'
          : pollStatus === 'refresh_rate_limited'
            ? 'Продление токена упёрлось в ограничение частоты — повторим автоматически'
            : 'Данных пока нет — цифры появятся после первого хода или ближайшего опроса',
      hasExhausted: false,
      unavailableModels,
      onRecheckModel,
      expandable: !!(unauthorized && sub.loginCommand),
      tier: sub.tier ?? null,
      freshnessDetail: unauthorized && sub.loginCommand
        ? <>Опрос лимитов недоступен: в профиле аккаунта setup-токен. Войдите в профиль аккаунта командой ниже — тогда опрос заработает.</>
        : undefined,
      copyCommand: unauthorized ? (sub.loginCommand ?? null) : null,
    };
  }

  const windows = latestPerWindow(sub.snapshots);
  const winViews: QuotaWindowView[] = windows.map(w => ({
    label: windowLabel(w.limitType),
    kind: 'percent',
    usedPct: w.hasUtil ? w.pct : null,
    usedCount: null, totalCount: null,
    valueText: w.hasUtil ? `${w.pct}%` : 'в пределах нормы',
    resetsAt: w.resetsAt ?? null,
    exhausted: w.level === 'danger',
    // Прогноз окна (П4) — из windowPaces /api/usage по типу лимита; лёгкий scope=limits
    // приходит без прогноза (null) — строки тогда нет
    forecast: sub.windowPaces?.[w.limitType] ?? null,
  }));
  const worst = worstWindow(windows);
  const hasExhausted = winViews.some(w => w.exhausted);
  const fresh = subFreshness(sub, pollStatus, lastSnap);

  const isTarget = ctx.routingTarget === key;
  const targetSub = ctx.routingTarget ? ctx.subs[ctx.routingTarget] : undefined;
  // Тариф ниже цели — Pick сюда не придёт (TopTier). Считаем только при ДВУХ известных
  // тарифах: нераспознанный ярлык (rank 0) — незнание, а не «ниже», врать бейджем нельзя.
  const ownRank = tierRank(sub.tier);
  const targetRank = tierRank(targetSub?.tier);
  const tierBelowTarget = !isTarget && ownRank > 0 && targetRank > 0 && ownRank < targetRank;
  const rot = rotationBadgeState({
    inRotation: sub.inRotation,
    utilization: sub.utilization,
    threshold: ctx.rotationThreshold,
    weeklyUtilization: sub.weeklyUtilization,
    weeklyThreshold: ctx.weeklyThreshold,
    exhausted: sub.exhausted,
    isTarget,
    targetName: ctx.routingTarget ? (targetSub?.name ?? ctx.routingTarget) : undefined,
    freeAvailable: ctx.freeAvailable,
    // Ограничения тарифа — третья ось: не ломают бейдж, но подмешиваются в reason
    // («, кроме ходов Opus и 1M»). Подробнее — lib/rotation.ts.
    supportsOpus: sub.supportsOpus ?? undefined,
    supports1M: sub.supports1M ?? undefined,
    tierBelowTarget,
  });
  return {
    key, name, color, state: 'ready', isFree: false, dim: ctx.usageError, onRetry: () => {},
    windows: winViews, labelWidth: 92,
    pills: [...subscriptionPills(sub), ...providerPricePills(key, costTier)],
    costTier,
    expandedPills: subscriptionExpandedPills(sub),
    routingBadge: isTarget ? { tone: rot.tone, label: rot.label } : undefined,
    freshness: fresh.corner,
    hint: buildSubHint(worst, rot),
    hasExhausted,
    unavailableModels,
    onRecheckModel,
    expandable: true,
    tier: sub.tier ?? null,
    // Оба окна: пул выводит аккаунт по любому из них (IsOverloaded), и подпись про одно
    // только 5ч противоречила бы причине в бейдже («нагрузка 7д 99% ≥ порога 95%»)
    thresholdNote: `Из ротации выводит нагрузка 5-часового окна выше ${Math.round((ctx.rotationThreshold || 0.8) * 100)}%`
      + ` или недельного выше ${Math.round((ctx.weeklyThreshold || 0.95) * 100)}%`,
    freshnessDetail: fresh.detail,
    // Команда входа доступна всегда, а не только при сломанном опросе: перелогинить
    // аккаунт бывает нужно и с живым токеном (протух OAuth, сменили профиль). При
    // unauthorized она подана крупно, в остальных случаях — компактной ссылкой
    copyCommand: fresh.copyCommand,
    loginCommand: sub.loginCommand ?? null,
  };
}

// Бесплатность провайдера — по классу с бэка (costTier), как и пилюля на карточке.
// При неизвестном классе (каталог /api/models не пришёл) — признак локальности с бэка
// (isLocal) и откат на локальное правило по ключу (lib/spendSources), чтобы карточка
// и бейдж полосы не противоречили друг другу.
function isFreeProvider(accountKey: string): boolean {
  const key = providerKeyOf(accountKey);
  const caps = providerCapsByKey(key);
  return isFreeProviderKey(key, caps.costTier, caps.isLocal);
}

// Пилюли цены карточки провайдера — чистая функция (её дергает providerReadyCard).
// Признак «бесплатный» — по классу с бэка; при неизвестном классе — признак
// локальности с бэка и откат на локальное правило по ключу. Класс бесплатного
// провайдера приезжает как free — тогда и пилюля одна, цену карточка называет один раз.
export function providerPricePills(key: string, costTier: string | null, isLocal?: boolean): PillSpec[] {
  return isFreeProviderKey(key, costTier, isLocal)
    ? [{ label: COST_TIER_PILL.free, tone: 'free' }]
    : [];
}

// Квотный CLI-провайдер → общая вью-модель (готовое состояние)
function providerReadyCard(
  key: string, name: string, color: string,
  bal: ProviderBalanceInfo,
  snapshots: { timestamp: string; balance: number; currency: string }[],
): ProviderCardData {
  const windows = (bal.windows ?? []).map(parseQuotaWindow);
  // На поверхность — percent и consumed (со сбросом, как токен-окна); count (моментальная
  // занятость) живёт в раскрытии со своей подписью. alive (живые платформы FreeLLM) —
  // состояние пула, а не квота: когда здоровье разобралось, его рисует блок FreeLlmHealth
  // и окно дублировало бы его; без здоровья — рисуем окном на поверхности
  const hasPlatformHealth = (bal.health?.platformsTotal ?? 0) > 0;
  const surfaceWindows = windows.filter(w => w.kind !== 'count' && (w.kind !== 'alive' || !hasPlatformHealth));
  const countWindows = windows.filter(w => w.kind === 'count');
  const hasExhausted = windows.some(w => w.exhausted);
  // Ценовой класс провайдера — с бэка (/api/models, costTier): по нему карточка называет
  // цену (бесплатно / дёшево / дорого) и по нему же определяется бесплатность.
  // Признак локальности — тоже с бэка (isLocal): машин-специфичные локальные ключи
  // фронту неизвестны, свой список на фронте не заводим.
  const caps = providerCapsByKey(providerKeyOf(key));
  const costTier = caps.costTier ?? null;
  const isLocal = caps.isLocal ?? false;
  const pills: PillSpec[] = [];
  if (bal.planLabel) pills.push({ label: bal.planLabel, tone: 'plain' });
  // Состояние пула FreeLLM по живым платформам: всё лежит — danger, частичная
  // деградация — warn; полному здоровью аларм не положен («бесплатный» уже есть)
  const alive = bal.health?.platformsAlive;
  const total = bal.health?.platformsTotal;
  if (alive != null && total != null && total > 0) {
    if (alive === 0) pills.push({ label: 'Недоступен', tone: 'danger' });
    else if (alive < total) pills.push({ label: 'Часть платформ недоступна', tone: 'warn' });
  }
  // Бесплатность карточки — по классу с бэка (/api/models, costTier); при неизвестном
  // классе — откат на локальное правило ключа (lib/spendSources). Правило freellm*
  // живёт в Core (SpendCostTiers), фронт его не дублирует: карточка называет цену один
  // раз («бесплатный» вместо «бесплатный» + «дёшево»).
  pills.push(...providerPricePills(key, costTier, isLocal));
  if (hasExhausted) pills.push({ label: 'Предел', tone: 'danger' });
  const trend = snapshots.length
    ? snapshots
        .filter(s => !isNaN(s.balance))
        .map(s => ({ t: new Date(s.timestamp).getTime(), u: Math.max(0, Math.min(1, (100 - s.balance) / 100)) }))
        .filter(p => !isNaN(p.t))
        .sort((a, b) => a.t - b.t)
    : [];
  const cabinetUrl = CABINET_URL[key];
  const expandable = countWindows.length > 0 || trend.length >= 2 || !!cabinetUrl;
  return {
    key, name, color, state: 'ready', isFree: isFreeProviderKey(key, costTier, isLocal), dim: false, onRetry: () => {},
    costTier,
    windows: surfaceWindows, labelWidth: 64, pills,
    freshness: providerFreshness(bal.asOf),
    health: bal.health ?? null, hasExhausted,
    exhaustedResetAt: windows.find(w => w.exhausted)?.resetsAt ?? null,
    expandable,
    countWindows: countWindows.length ? countWindows : undefined,
    trend: trend.length >= 2 ? trend : undefined,
    cabinetUrl,
  };
}

export function QuotasTab({ balances, onClose }: { balances?: BalanceChipData[]; onClose: () => void }) {
  const isMobile = useIsMobile();
  useModels();   // ре-рендер, когда каталог моделей догрузится (для pgrid-счётчика)
  // Режим ленты карточек (Ф3): по умолчанию compact; режим и развёрнутые карточки —
  // в localStorage устройства (хук читает в момент действия, две вкладки не затирают)
  const cardView = useCardViewMode();

  const [me, setMe] = useState<Awaited<ReturnType<typeof api.auth.me>> | null>(null);
  const [usage, setUsage] = useState<UsageResponse | null>(null);
  const [prov, setProv] = useState<Record<string, ProvState>>({});
  const [spend, setSpend] = useState<SpendOverviewResponse | null>(null);
  const [usageError, setUsageError] = useState(false);
  const [tick, setTick] = useState(0);
  // Момент (Date.now()) следующей авто-попытки дотянуть упавших провайдеров. Карточка
  // ошибки ведёт по нему обратный отсчёт «повтор через N сек», чтобы было видно, что
  // респроба идёт сама, а не ждёт ручного «Повторить». null — авто-ретрая нет на вкладке.
  const [retryAt, setRetryAt] = useState<number | null>(() => Date.now() + RETRY_INTERVAL_MS);
  // Предыдущий снимок состояний провайдеров — чтобы заметить переход ошибка → данные
  // (авто-ретрай вытянул упавшего) и коротко сообщить об этом тостом.
  const prevProvRef = useRef<Record<string, ProvState>>({});

  const isAdmin = me?.role === 'admin';

  // Версия claude CLI хоста (сторож обновлений): только админу. refresh при
  // открытии — после `claude update` строка сразу показывает актуальность.
  const [cli, setCli] = useState<Awaited<ReturnType<typeof api.models.claudeCli>> | null>(null);
  useEffect(() => {
    if (!isAdmin) return;
    let c = false;
    api.models.claudeCli(true).then(d => { if (!c) setCli(d); }).catch(() => {});
    return () => { c = true; };
  }, [isAdmin]);

  const providerKeys = useMemo(() => cliProviderKeys(), []);
  const balanceKeys = useMemo(
    // Несколько подписок одного провайдера — по ключу (и карточке) на аккаунт
    () => providerKeys
      .filter(k => { const c = providerCapsByKey(k); return c.hasBalance && c.configured !== false; })
      .flatMap(balanceAccountKeys),
    [providerKeys],
  );

  const loadUsage = useCallback(() => {
    setUsageError(false);
    // При ошибке прошлый usage не обнуляем: карточки подписок остаются на месте
    // (притушенными), а не исчезают под баннером «показаны последние значения».
    api.usage.get().then(setUsage).catch(() => { setUsageError(true); });
  }, []);
  const loadProvider = useCallback((key: string) => {
    setProv(prev => ({ ...prev, [key]: undefined }));
    api.providers.usage(key).then(d => setProv(prev => ({ ...prev, [key]: d }))).catch(() => setProv(prev => ({ ...prev, [key]: null })));
  }, []);
  // «Проверить сейчас»: снимаем пометку «модель недоступна на этой подписке» досрочно.
  // Ответ несёт обновлённый список — кладём его в стейт вместо перезапроса /usage
  // (тот идёт раз в минуту и вернул бы карточку к прежнему виду только к следующему тику).
  const recheckModel = useCallback(async (key: string, model: string) => {
    try {
      const res = await api.usage.clearModelAvailability(key, model);
      setUsage(prev => {
        const sub = prev?.subscriptions?.[key];
        if (!prev || !sub) return prev;
        return {
          ...prev,
          subscriptions: { ...prev.subscriptions, [key]: { ...sub, unavailableModels: res.unavailableModels } },
        };
      });
    } catch {
      showToast('Не удалось снять пометку', 'Сервер не ответил — попробуйте ещё раз', 'error');
    }
  }, []);

  const loadSpend = useCallback(() => {
    api.spend.overview(spendQuery({ from: addDaysUtc(todayUtc(), -4), to: todayUtc(), scope: 'all' }))
      .then(setSpend).catch(() => setSpend(null));
  }, []);

  useEffect(() => {
    let c = false;
    api.auth.me().then(d => { if (!c) setMe(d); }).catch(() => { if (!c) setMe(null); });
    loadUsage();
    for (const key of balanceKeys) loadProvider(key);
    return () => { c = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick]);

  // costUsd нужен только админу — грузим, когда роль известна
  useEffect(() => { if (isAdmin) loadSpend(); }, [isAdmin, loadSpend]);

  // === Планы (вариант Г) ===
  // Только админу и один раз на вход в вкладку (плюс ручной «Повторить» и перечитывание
  // после 409). Счётчик запросов: ответ на устаревший запрос отбрасывает applyPlanResult.
  // Не-админу запрос не уходит вовсе (на бэке [Authorize(Roles="admin")]).
  const [plansState, setPlansState] = useState<PlansUiState>(PLANS_INITIAL);
  const plansSeqRef = useRef(0);

  const loadPlans = useCallback(() => {
    const seq = ++plansSeqRef.current;
    spendApi.plans.list()
      .then(data => setPlansState(prev => applyPlanResult(prev, plansSeqRef.current, seq, { status: 200, data })))
      .catch((err: { status?: number }) => setPlansState(prev => applyPlanResult(prev, plansSeqRef.current, seq, { status: err?.status ?? 0 })));
  }, []);
  useEffect(() => { if (shouldLoadPlans(isAdmin)) loadPlans(); }, [isAdmin, loadPlans]);

  // === Модель оплаты провайдера (волна 2) ===
  // Тот же админский гейт и та же конкуренция, что у планов: до проверки роли запрос
  // не уходит; ответ устаревшего запроса и поздний ответ завершённой сессии
  // (adminSessionEpoch) отбрасываются; 403 гасит карточки, полосу и диалог.
  const [billingState, setBillingState] = useState<BillingUiState>(BILLING_INITIAL);
  const billingSeqRef = useRef(0);
  // Единый диалог настройки (Ф4): одно состояние на провайдера и подписку —
  // входы из карточек (настроить / задать / изменить) ведут сюда
  const [paymentOpen, setPaymentOpen] = useState<PaymentDialogOpen | null>(null);
  // Кошелёк для диалога (D1): из того же среза баланса, что и карточка. Диалог по
  // нему определяет доступность источника «Баланс провайдера» — не по сохранённому
  // плану (у нового плана его нет, и прежняя проверка всегда давала «недоступен»)
  const dialogWallet = useMemo(() => {
    if (!paymentOpen || paymentOpen.kind !== 'provider') return null;
    // Диалог открыт по ключу АККАУНТА — кошелёк берём только его, точным сравнением:
    // providerKeyOf здесь не совпал бы с ключом аккаунта «glm#2» и кошелёк пропал бы
    const data = prov[paymentOpen.key];
    return data?.balance ? walletOf(data.balance) : null;
  }, [prov, paymentOpen]);

  const loadBilling = useCallback(() => {
    const seq = ++billingSeqRef.current;
    const epoch = adminSessionEpoch;
    spendApi.providerBilling.get()
      .then(data => setBillingState(prev => applyBillingResult(prev, billingSeqRef.current, seq, epoch, adminSessionEpoch, { status: 200, data })))
      .catch((err: { status?: number }) => setBillingState(prev => applyBillingResult(prev, billingSeqRef.current, seq, epoch, adminSessionEpoch, { status: err?.status ?? 0 })));
  }, []);
  useEffect(() => { if (shouldLoadPlans(isAdmin)) loadBilling(); }, [isAdmin, loadBilling]);

  // Успешный PUT настройки — свежий срез целиком + перечитывание планов (модель меняет
  // их проекцию) + внеочередной сигнал полосе-напоминанию (дата могла уйти из цикла)
  const applyBillingSlice = useCallback((resp: ProviderBillingSliceDto) => {
    const seq = ++billingSeqRef.current;
    setBillingState(prev => applyBillingResult(prev, billingSeqRef.current, seq, adminSessionEpoch, adminSessionEpoch, { status: 200, data: resp }));
    loadPlans();
    notifyPlansMutated();
  }, [loadPlans]);
  const billingForbidden = useCallback(() => {
    const seq = ++billingSeqRef.current;
    setBillingState(prev => applyBillingResult(prev, billingSeqRef.current, seq, adminSessionEpoch, adminSessionEpoch, { status: 403 }));
  }, []);

  // Мутирующий ответ диалога — обновлённый срез целиком; 403 — блоки скрыты;
  // 409 — перечитать с серверных updatedAt, а не перезаписывать вслепую.
  // Мутация поднимает счётчик, как любой новый запрос: load, начатый до сохранения,
  // становится устаревщим и его поздний ответ не откатывает свежий срез (R-К2, п.2)
  const applyPlans = useCallback((resp: NonNullable<PlansUiState['data']>) => {
    const seq = ++plansSeqRef.current;
    setPlansState(prev => applyPlanResult(prev, plansSeqRef.current, seq, { status: 200, data: resp }));
    // Успешная мутация (save/close/delete) — единственный сигнал полосе-напоминанию:
    // она перечитывается внеочередно, а не показывает старое «Оплата завтра» до
    // планового опроса (дефект 58061fc1). Слушатель один — usePaymentReminder
    notifyPlansMutated();
  }, []);
  const plansForbidden = useCallback(() => {
    const seq = ++plansSeqRef.current;
    setPlansState(prev => applyPlanResult(prev, plansSeqRef.current, seq, { status: 403 }));
  }, []);

  // Разбор ответа по kind — производная среза планов (Ф2): план провайдера живёт
  // в карточке своего провайдера, план подписки — в карточке своей квоты; строка
  // попадает ровно в одну группу. Кандидатов разрез несёт тем же ответом
  const providerPlans = useMemo(
    () => (plansState.data?.plans ?? []).filter(p => p.kind === 'provider'),
    [plansState.data],
  );
  const subscriptionPlans = useMemo(
    () => (plansState.data?.plans ?? []).filter(p => p.kind !== 'provider'),
    [plansState.data],
  );
  const planCandidates = plansState.data?.candidates ?? [];
  // До ответа о планах карточки не помечаем «без плана»: блок рисуется только по ответу
  const plansKnown = !!plansState.data || plansState.failed || plansState.forbidden;
  const showPlans = isAdmin && !plansState.forbidden;
  // 403 настроек: карточки без админского блока, диалог закрыт («403 закрывает
  // соответствующий диалог и убирает недоступные данные и действия»)
  const showBilling = isAdmin && !billingState.forbidden;
  const billingByKey = useMemo(() => {
    const m = new Map<string, ProviderBillingRowDto>();
    for (const r of billingState.data?.providers ?? []) m.set(r.key.toLowerCase(), r);
    return m;
  }, [billingState.data]);
  const openSubscriptionPlan = useCallback((key: string) => setPaymentOpen({ kind: 'subscription', key }), []);

  // Дата секции оплаты — одна на открытие вкладки (не new Date() в рендере карточек)
  const today = useMemo(() => new Date(), []);

  // «Оплачено — новый период» и «Удалить план» с карточки: сначала подтверждение, затем
  // одна запись с обеими версиями (плана и настройки). Ответ — свежий срез целиком;
  // 409 — перечитываем планы и не повторяем запрос
  const [confirmPlan, setConfirmPlan] = useState<{ kind: 'close' | 'delete'; plan: PlanForecastDto } | null>(null);
  const runConfirmedPlan = useCallback(async () => {
    const action = confirmPlan;
    if (!action) return;
    const versions = { updatedAt: action.plan.updatedAt ?? null, modelUpdatedAt: action.plan.modelVersion ?? null };
    try {
      const resp = action.kind === 'close'
        ? await spendApi.plans.closePeriod(action.plan.kind, action.plan.key, versions)
        : await spendApi.plans.remove(action.plan.kind, action.plan.key, versions);
      applyPlans(resp);
      if (action.kind === 'close') {
        const t = closePeriodToast(applyClosePeriod(resp, action.plan.kind, action.plan.key));
        showToast(t.title, t.body, 'success');
      } else {
        showToast('План удалён', 'Модель оплаты провайдера осталась.', 'success');
      }
      setConfirmPlan(null);
    } catch (e) {
      const err = e as { status?: number; body?: { error?: string } };
      if (err.status === 403) { plansForbidden(); setConfirmPlan(null); return; }
      if (err.status === 409) {
        // Срез изменили в другой вкладке: перечитываем, автоповтора нет
        loadPlans();
        showToast('Модель или план изменились', 'Планы перечитаны — проверьте дату и повторите.', 'error');
        setConfirmPlan(null);
        return;
      }
      showToast('Не удалось выполнить', closePeriodErrorText(err.body?.error), 'error');
      setConfirmPlan(null);
    }
  }, [confirmPlan, applyPlans, plansForbidden, loadPlans]);

  // Ширина содержимого окна «Использование», а не паспортное разрешение: на мобиле
  // шторка во всю ширину минус паддинги её тела, на десктопе — карточка MODAL_W.wide
  // с телом 28 с каждой стороны. По этой ширине судят сетку карточек (quotaCardGrid) —
  // её контентный порог QUOTA_CONTENT_MIN_W (plans.ts), не оконный MOBILE_MAX
  const winW = useWindowWidth();
  const contentW = winW <= MOBILE_MAX ? winW - 32 : Math.min(MODAL_W.wide, winW - 32) - 56;

  // Раз в минуту — свежие снимки и повтор упавших (без визуала раньше выглядело, будто
  // ждёт ручного «Повторить»: теперь карточка ошибки ведёт обратный отсчёт до этого тика)
  useEffect(() => {
    const id = setInterval(() => {
      api.usage.get().then(setUsage).catch(() => {});
      setProv(prev => { for (const [k, v] of Object.entries(prev)) if (v === null) loadProvider(k); return prev; });
      setRetryAt(Date.now() + RETRY_INTERVAL_MS);
    }, RETRY_INTERVAL_MS);
    return () => clearInterval(id);
  }, [loadProvider]);

  // Восстановление упавшего провайдера (null → данные): авто-ретрай или ручной «Повторить»
  // вытянули баланс — короткий тост, чтобы человек понял, что связь вернулась сама.
  useEffect(() => {
    const prev = prevProvRef.current;
    const names: string[] = [];
    for (const [k, v] of Object.entries(prov)) {
      if (prev[k] === null && v) names.push(providerLabel(k));
    }
    prevProvRef.current = prov;
    if (names.length) showToast('Связь восстановлена', names.join(', '), 'info');
  }, [prov]);

  // === Вычисления ===

  // Пусто: ни квотных, ни денежных провайдеров, ни подписок Claude
  const hasAny = (usage?.subscriptions && Object.keys(usage.subscriptions).length > 0) || balanceKeys.length > 0;
  const loading = !me || (!usage && !usageError);

  // KPI «Ближе всего к пределу»: max usedPct среди percent-окон Claude (подписки) и CLI-провайдеров
  const hot = useMemo(() => {
    const cand: { usedPct: number; label: string }[] = [];
    for (const [key, sub] of Object.entries(usage?.subscriptions ?? {})) {
      for (const w of latestPerWindow(sub.snapshots)) {
        const name = sub.name ?? key;
        cand.push({ usedPct: w.pct, label: `${name} · ${windowLabel(w.limitType)}` });
      }
    }
    for (const [key, data] of Object.entries(prov)) {
      const bal = data?.balance;
      if (!bal) continue;
      for (const w of bal.windows ?? []) {
        if (w.unit !== 'percent') continue;
        const rem = parseFloat(w.value);
        if (isNaN(rem)) continue;
        cand.push({ usedPct: Math.round(Math.min(100, Math.max(0, 100 - rem))), label: `${providerLabel(key)} · ${w.label}` });
      }
    }
    return cand.sort((a, b) => b.usedPct - a.usedPct)[0] ?? null;
  }, [usage, prov]);

  // KPI «Деньги на счетах» (админ): сумма денежных балансов CLI-провайдеров
  const moneyKpi = useMemo(() => {
    if (!isAdmin) return null;
    let amount = 0, accounts = 0;
    for (const [, data] of Object.entries(prov)) {
      const bal = data?.balance;
      if (!bal) continue;
      const isQuota = bal.currency === '%' || (bal.windows?.length ?? 0) > 0;
      if (isQuota) continue;
      const num = parseFloat(bal.totalBalance);
      if (isNaN(num) || num <= 0) continue;
      amount += num; accounts++;
    }
    return accounts > 0 ? { amount, accounts } : null;
  }, [prov, isAdmin]);

  // KPI «По тарифам API · 5 дней» (админ): costUsd из SpendStore
  const costKpi = (isAdmin && spend?.costUsd != null) ? { amount: spend.costUsd } : null;

  // KPI «Бесплатно работают»: из здоровья FreeLLM
  const freeKpi = useMemo(() => {
    let alive = 0, total = 0, rate = 0; let found = false;
    for (const [, data] of Object.entries(prov)) {
      const h = data?.balance?.health;
      if (!h) continue;
      found = true;
      if (h.platformsAlive != null) alive += h.platformsAlive;
      if (h.platformsTotal != null) total += h.platformsTotal;
      if (h.successRate != null) rate = Math.max(rate, h.successRate);
    }
    return found && total > 0 ? { alive, total, successRate: rate } : null;
  }, [prov]);

  // Карточки квот (qgrid): подписки Claude + квотные провайдеры + ненастроенные-без-баланса (Alibaba)
  const quotaCards: ProviderCardData[] = useMemo(() => {
    const out: ProviderCardData[] = [];
    // Планы не ответили — карточки не помечаем «без плана»; ошибка — Notice в секции
    const plansFailed = plansState.failed;
    // --- Подписки Claude (данные из сводки usage, не из balanceKeys) ---
    const subs = usage?.subscriptions ?? {};
    const subCtx: SubCtx = {
      rotationThreshold: usage?.rotationThreshold ?? 0.8,
      weeklyThreshold: usage?.weeklyThreshold ?? 0.95,
      routingTarget: usage?.routingTarget,
      pollStatuses: usage?.pollStatuses ?? {},
      freeAvailable: Object.values(subs).some(s => s.inRotation !== false),
      subs,
      usageError,
      // Класс цены карточки подписки — из caps ПРОВАЙДЕРА карточки (/api/models,
      // costTier). Ключ карточки подписки — id аккаунта пула ('work'), а не ключ
      // провайдера: своего провайдера в каталоге у такого ключа нет, поэтому класс
      // берём у Claude — пул подписок это подписки Claude, и карточка не должна
      // терять цену. Ключ, который в каталоге есть как провайдер, — класс его.
      caps: (key: string) => {
        const caps = providerCapsByKey(key);
        return caps.provider === key ? caps : providerCapsByKey('claude');
      },
      onRecheckModel: isAdmin ? recheckModel : undefined,
    };
    for (const [key, sub] of Object.entries(subs)) {
      const card = buildSubscriptionCard(key, sub, subCtx);
      // Секция оплаты — только админу и только по ответу о планах (до ответа карточку
      // не помечаем «без плана»). Соединение — по точному ключу аккаунта (planForCard),
      // не по отображаемому имени
      if (showPlans && plansKnown) {
        const plan = planForCard(subscriptionPlans, key);
        card.payment = {
          modeKnown: true, mode: 'subscription',
          plansKnown, plansFailed, onRetryPlans: loadPlans,
          plan: plan ?? null,
          today,
          onNewPlan: () => openSubscriptionPlan(key),
          onEditPlan: () => openSubscriptionPlan(key),
          onClosePeriod: plan && !plansFailed ? () => setConfirmPlan({ kind: 'close', plan }) : undefined,
          onDeletePlan: plan && !plansFailed ? () => setConfirmPlan({ kind: 'delete', plan }) : undefined,
        };
        // Строка «API-кредиты» на поверхности карточки (хотфикс SUB-2KEY §3): остаток
        // виден в полосе квот, не только в раскрытой секции оплаты. Только записям с
        // резервным API-ключом: у легаси «только API» резерва нет, строка про резерв
        // врала бы (тот же гард, что у пилюль subscriptionPills). Блок оплаты
        // навешивается только админу — деньги остальным не показываются
        if (sub.hasFallbackApiKey) {
          card.apiCredits = {
            ...apiCreditsView(plan, today),
            onEnter: card.payment.onEditPlan ?? card.payment.onNewPlan,
          };
        }
      }
      out.push(card);
    }
    // Секция оплаты (Ф1): режим — из настройки оплаты ЭТОГО аккаунта, план — соединён по
    // точному ключу аккаунта (planForCard), кошелёк — из того же среза баланса. Срез
    // настроек ответил, а строки аккаунта в нём нет — модель оплаты ему не выбирается
    // (локальный/бесплатный): секции оплаты нет вовсе
    const attachPayment = (card: ProviderCardData, accountKey: string, bal: ProviderBalanceInfo) => {
      if (!showBilling) return;
      const row = billingByKey.get(accountKey.toLowerCase());
      const modeKnown = !!billingState.data;
      const mode = row?.model === 'subscription' || row?.model === 'usage' ? row.model : null;
      const eligible = !modeKnown || !!row;
      if (!eligible) return;
      const plan = plansState.data ? (planForCard(providerPlans, accountKey) ?? null) : null;
      card.payment = {
        modeKnown, mode,
        billingFailed: billingState.failed, onRetryBilling: loadBilling,
        plansKnown, plansFailed, onRetryPlans: loadPlans,
        plan,
        wallet: walletOf(bal),
        today,
        // Все входы ведут в единый диалог настройки (Ф4): и «Настроить оплату» у
        // ненастроенного, и «Задать план»/«Изменить условия»/«Изменить план» у
        // настроенного — смена сохранённой модели через карточку достижима. Ключ
        // диалога — ключ аккаунта: правка одной карточки не задевает соседнюю
        onConfigure: () => setPaymentOpen({ kind: 'provider', key: accountKey }),
        onNewPlan: () => setPaymentOpen({ kind: 'provider', key: accountKey }),
        onEditPlan: () => setPaymentOpen({ kind: 'provider', key: accountKey }),
        onClosePeriod: plan && !plansFailed ? () => setConfirmPlan({ kind: 'close', plan }) : undefined,
        onDeletePlan: plan && !plansFailed ? () => setConfirmPlan({ kind: 'delete', plan }) : undefined,
      };
    };

    // Строка «API-кредиты» на поверхности карточки провайдера (хотфикс SUB-2KEY §3):
    // только gpt с заданным API-ключом (признак — флаг каталога configured; карточка
    // есть лишь у настроенного провайдера, но проверка написана явно). Строка живёт
    // только при админском блоке оплаты (card.payment) — деньги остальным не показывают
    const attachApiCredits = (card: ProviderCardData, accountKey: string) => {
      if (!card.payment || providerKeyOf(accountKey) !== 'gpt') return;
      if (providerCapsByKey('gpt').configured === false) return;
      card.apiCredits = {
        ...apiCreditsView(card.payment.plan, today),
        onEnter: card.payment.onNewPlan ?? card.payment.onEditPlan,
      };
    };

    // --- CLI-провайдеры: квотные и денежные ---
    for (const key of balanceKeys) {
      const data = prov[key];
      const bal = data?.balance ?? null;
      const isQuota = bal?.currency === '%' || (bal?.windows?.length ?? 0) > 0;
      if (data === null) {
        out.push({ key, name: providerLabel(key), color: sourceColor(key), state: 'error', isFree: isFreeProvider(key), retryAt, onRetry: () => loadProvider(key), windows: [], pills: [], hasExhausted: false, expandable: false });
        continue;
      }
      if (data === undefined || !bal) {
        out.push({ key, name: providerLabel(key), color: sourceColor(key), state: 'loading', isFree: isFreeProvider(key), onRetry: () => loadProvider(key), windows: [], pills: [], hasExhausted: false, expandable: false });
        continue;
      }
      if (isQuota) {
        const card = providerReadyCard(key, providerLabel(key), sourceColor(key), bal, data.snapshots ?? []);
        attachPayment(card, key, bal);
        attachApiCredits(card, key);
        out.push(card);
      } else if (isAdmin) {
        // Денежный CLI-провайдер (Ф2): карточка со строкой кошелька вместо снятой
        // плитки «Деньги». Кошелёк и секция оплаты — из того же среза баланса;
        // ссылка пополнения и предел ключа — в раскрытии рядом с кабинетом (data.money)
        const num = parseFloat(bal.totalBalance);
        if (isNaN(num)) continue;
        const pkey = providerKeyOf(key);
        const caps = providerCapsByKey(pkey);
        const costTier = caps.costTier ?? null;
        const isLocal = caps.isLocal ?? false;
        const card: ProviderCardData = {
          key, name: providerLabel(key), color: sourceColor(key), state: 'ready',
          isFree: isFreeProviderKey(pkey, costTier, isLocal),
          costTier,
          windows: [], labelWidth: 64,
          pills: [...providerPricePills(key, costTier, isLocal)],
          freshness: providerFreshness(bal.asOf),
          hasExhausted: false,
          expandable: true,
          onRetry: () => loadProvider(key),
          cabinetUrl: CABINET_URL[pkey],
          money: {
            topupUrl: TOPUP_URL[pkey],
            keyLimit: bal.keyLimit ?? null,
            grantedBalance: bal.grantedBalance ?? null,
            weeklySpend: bal.spend?.weekly ?? null,
          },
        };
        attachPayment(card, key, bal);
        attachApiCredits(card, key);
        out.push(card);
      }
    }
    // Настроен, но квоту не отдаёт (Alibaba Cloud) — отдельная строка на КАЖДЫЙ аккаунт:
    // ключ строки — ключ аккаунта, а не провайдера, иначе план аккаунта (`provider#id`)
    // не нашёл бы свою карточку и уехал в заглушку
    for (const key of providerKeys) {
      const c = providerCapsByKey(key);
      if (c.hasBalance || c.configured === false) continue;
      for (const accountKey of balanceAccountKeys(key)) {
        if (balanceKeys.includes(accountKey)) continue;
        out.push({ key: accountKey, name: providerLabel(accountKey), color: sourceColor(key), state: 'unavailable', isFree: isFreeProvider(key), onRetry: () => {}, windows: [], pills: [], hasExhausted: false, expandable: false });
      }
    }

    // Заглушки той же сетки (Ф2): план живого провайдера без карточки аккаунта,
    // кандидат подписки без карточки (пустой пул). Планов без живого источника
    // (выключенный провайдер, выбывшая подписка пула) в полосе квот нет — хотфикс
    // SUB-2KEY §2. До ответа планов список пуст — карточку не помечаем «без плана»
    // раньше ответа; при ошибке планов прочитанный срез сохраняется (applyPlanResult),
    // заглушки не исчезают
    if (showPlans) {
      for (const ph of gridPlaceholders({
        plansKnown,
        providerPlans,
        candidates: planCandidates,
        // Карточка АККАУНТА есть, если его ключ среди балансовых: план и настройка оплаты
        // тоже на аккаунт — соединение только по точному ключу
        hasProviderCard: (p) => balanceKeys.includes(p.key),
        // Живой источник провайдера (хотфикс SUB-2KEY §2): в каталоге И настроен. План
        // выключенного провайдера (kimi, deepseek на проде — пустой ApiKey) или выбывшего
        // из каталога в полосу квот не идёт: аккаунтов у него нет, карточка была бы пустой
        isProviderLive: (k) => providerKeys.includes(k) && providerCapsByKey(k).configured !== false,
        hasSubCard: (k) => !!subs[k],
      })) {
        if (ph.kind === 'orphanPlan' && ph.plan) {
          const plan = ph.plan;
          out.push({
            key: `ph:plan:${ph.key}`, name: ph.name, color: sourceColor(ph.key),
            state: 'ready', isFree: false, onRetry: () => {},
            windows: [], pills: [], hasExhausted: false, expandable: false,
            dashed: true,
            hint: placeholderHint(ph),
            // Только чтение: ни изменения плана, ни закрытия периода — только удаление
            payment: {
              modeKnown: true,
              mode: plan.model === 'usage' ? 'usage' : 'subscription',
              plansKnown: true,
              plan,
              today,
              onDeletePlan: () => setConfirmPlan({ kind: 'delete', plan }),
            },
          });
        } else if (ph.kind === 'candidate' && ph.candidate) {
          const cand = ph.candidate;
          out.push({
            key: `ph:cand:${ph.key}`, name: ph.name, color: sourceColor('claude'),
            state: 'ready', isFree: false, onRetry: () => {},
            windows: [], pills: [], hasExhausted: false, expandable: false,
            dashed: true,
            hint: 'Подписки нет в пуле — задайте план, чтобы следить за оплатой.',
            payment: {
              modeKnown: true, mode: 'subscription', plansKnown: true, plan: null,
              today,
              onNewPlan: () => openSubscriptionPlan(cand.key),
            },
          });
        }
      }
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prov, balanceKeys, providerKeys, loadProvider, retryAt, usage, usageError, isAdmin, recheckModel, showPlans, plansKnown, subscriptionPlans, providerPlans, planCandidates, showBilling, billingByKey, billingState.data, billingState.failed, plansState.data, plansState.failed, loadPlans, loadBilling, today]);

  // Карточки кошельков (Ф2): денежные CLI-провайдеры живут в той же сетке квот —
  // считаем их для пустого состояния (плитка «Деньги» снята)
  const walletCards = quotaCards.filter(c => c.money).length;

  // Все провайдеры (pgrid) — счётчик моделей из каталога
  const allProviders = useMemo(() => {
    const models = getModels();
    return getProviders().map(({ key, caps }) => {
      let count: string | undefined;
      if (key === 'claude') {
        const n = usage?.subscriptions ? Object.keys(usage.subscriptions).length : 0;
        count = n > 0 ? plural(n, 'подписка', 'подписки', 'подписок') : undefined;
      } else if (isLocalEngineKey(key)) {
        count = 'каталог';
      } else {
        const n = models.filter(m => m.provider === key).length;
        count = n > 0 ? plural(n, 'модель', 'модели', 'моделей') : undefined;
      }
      return { key, name: providerLabel(key), color: sourceColor(key), off: caps.configured === false, badge: providerFreeBadge(key, caps.costTier ?? null, caps.isLocal ?? false), count };
    });
  }, [usage]);

  // minmax(0, 1fr), а не 1fr: у grid-колонки min-width по умолчанию auto, и длинное
  // неразрывное содержимое (пилюли + свежесть в шапке, «в пределах нормы» в ряду окна)
  // раздувает колонку за пределы контейнера вместо того, чтобы сжаться и обрезаться
  // Сетка квот — по фактической ширине содержимого: выше MOBILE_MAX — две плитки
  // (дата и сумма могут перенестись), на границе и ниже — штатная одна колонка
  const qGrid = quotaCardGrid(contentW);

  // === Рендер ===

  // Строка версии claude CLI — до раннего выхода пустой вкладки: видна и без провайдеров.
  // Сравнить нельзя (updateAvailable = null) — строки нет. Новые модели — в самой плашке,
  // изменения — одной строкой-сводкой под ней и ссылкой на полный CHANGELOG (поштучный
  // список из сотен пунктов, в основном исправлений, админу не нужен).
  const cliModels = cli?.newModels ?? [];
  const cliSummary = cliChangesSummary(cli?.changes ?? []);
  // «будет по умолчанию» — только когда в семействе несколько новых версий: иначе пометка
  // стояла бы у каждой модели и ничего не различала
  const familyOf = (name: string) => name.split(' ')[0];
  const modelLabel = (m: (typeof cliModels)[number]) =>
    `${m.name} (с ${m.cliVersion}${m.isFamilyDefault && cliModels.filter(o => familyOf(o.name) === familyOf(m.name)).length > 1 ? ', будет по умолчанию' : ''})`;
  const cliLine = !isAdmin || !cli || cli.updateAvailable == null ? null
    : cli.updateAvailable ? (
      <div style={{ marginBottom: SP.md }}>
        <Notice icon={ArrowUpCircle} title={`claude CLI ${cli.current} · доступна ${cli.latest}`}>
          Новые модели Claude приходят только с обновлением CLI — выполните claude update на сервере.
          {cliModels.length > 0 && (
            <div style={{ marginTop: SP.xs, fontWeight: 600 }}>
              Новые модели: {cliModels.map(modelLabel).join(', ')}
            </div>
          )}
        </Notice>
        {cliSummary && (
          <div style={{
            marginTop: SP.xs, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: SP.sm,
            fontSize: FS.xs, color: C.textSecondary,
          }}>
            <span>Что изменилось — {cliSummary}</span>
            <Button variant="ghost" size="xs" href={CLI_CHANGELOG_URL}
              leftIcon={<ExternalLink size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}>
              Полный список
            </Button>
          </div>
        )}
      </div>
    ) : (
      <div style={{ marginBottom: SP.md, fontSize: FS.xs, color: C.textSecondary }}>
        claude CLI {cli.current} · актуальна
      </div>
    );

  // Пустое состояние. Админское — только по ответу о планах: «Ни один провайдер не
  // подключён» не должен скрывать карточки сетки (Ф2) — ни карточку кошелька, ни
  // осиротевший план, ни кандидата claude при пустом пуле: данные сетки независимы
  // от ошибки загрузки общей сводки
  const emptyProvidersScreen = isEmptyProvidersState({
    isAdmin: !!isAdmin,
    hasAny,
    quotaCards: quotaCards.length,
    walletCards,
    plansLoaded: plansKnown,
    providerPlans: providerPlans.length,
    candidates: planCandidates.length,
  });
  if (!loading && emptyProvidersScreen) {
    return (
      <div style={{ paddingTop: SP.md }}>
        {cliLine}
        <div style={{ fontFamily: FONT.serif, fontSize: FS.xl, color: C.textHeading }}>Ни один провайдер не подключён</div>
        <div style={{ marginTop: SP.sm, fontSize: FS.sm, color: C.textSecondary, maxWidth: 460 }}>
          Ключи провайдеров задаются в файле настроек сервера. Добавьте ключ — и здесь появятся баланс, квоты и расход.
        </div>
        <div style={{ marginTop: SP.md, fontFamily: FONT.mono, fontSize: FS.xs, color: C.textMuted }}>
          appsettings.Local.json · LlmProviders
        </div>
      </div>
    );
  }

  return (
    <div style={{ paddingTop: SP.md }}>
      {cliLine}
      {/* Ошибка загрузки сводки — баннер + повтор (отдельные провайдер-ошибки видны в карточках) */}
      {usageError && (
        <div style={{
          display: 'flex', alignItems: 'center', gap: SP.sm,
          background: C.dangerBg, border: `1px solid ${C.dangerBorder}`, borderRadius: R.md, padding: `${SP.sm}px ${SP.md}px`,
          marginBottom: SP.md,
        }}>
          <AlertTriangle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={{ color: C.danger, flexShrink: 0 }} />
          <span style={{ flex: 1, fontSize: FS.sm, color: C.dangerText }}>
            Не удалось получить данные провайдеров — сервер не ответил. Показаны последние сохранённые значения.
          </span>
          <Button size="sm" onClick={() => { loadUsage(); setTick(t => t + 1); }}>Повторить</Button>
        </div>
      )}

      {/* KPI-лента */}
      <KpiRibbon
        hot={hot}
        money={moneyKpi}
        cost={costKpi}
        free={freeKpi}
        loading={loading}
        isMobile={isMobile}
      />

      {/* Расход — переход в подробную аналитику (диаграмма переехала туда) */}
      <Lane title="Расход" />
      <button
        type="button"
        onClick={() => { onClose(); openSpend(); }}
        style={{
          display: 'flex', alignItems: 'center', gap: SP.md, width: '100%', textAlign: 'left',
          background: C.bgCard, border: `1px solid ${C.border}`, borderRadius: R.xl, padding: `${SP.md}px ${SP.lg}px`,
          cursor: 'pointer', font: 'inherit',
        }}
      >
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: FS.base, fontWeight: 600, color: C.textHeading }}>Расход по дням и местам — в отдельной аналитике</div>
          <div style={{ marginTop: 3, fontSize: FS.xs, color: C.textMuted }}>Диаграмма переезжает в подробный разрез: дни, места, модели, стоимость по тарифам.</div>
        </div>
        <span style={{ flexShrink: 0, fontSize: FS.sm, color: C.accent, fontWeight: 600 }}>Подробная аналитика →</span>
      </button>

      {/* Единая сетка карточек (Ф2): квоты подписок и провайдеров, карточки кошельков
          денежных провайдеров и заглушки (план без карточки, кандидат без карточки).
          Полосы «Планы провайдеров» и «Деньги» сняты: всё, что они показывали, живёт
          в карточках той же сетки. Вход в план — из карточки, кнопка в шапке не нужна */}
      {quotaCards.length > 0 && (
        <>
          <Lane title="Квоты подписок · израсходовано"
            right={
              <InlineSegmented<CardViewMode> value={cardView.mode} onChange={cardView.setMode} isMobile={isMobile}
                options={[{ value: 'compact', label: 'Компактно' }, { value: 'full', label: 'Развёрнуто' }]} />
            } />
          <div style={{ display: 'grid', gridTemplateColumns: qGrid.columns, gap: SP.sm }}>
            {quotaCards.map(c => (
              <ProviderCard key={c.key} data={{
                ...c,
                compact: cardView.mode === 'compact',
                expanded: cardView.isExpanded(c.key),
                onToggleExpanded: () => cardView.toggleExpanded(c.key),
              }} />
            ))}
          </div>
        </>
      )}

      {/* Внешние сервисы — fal/glif/Yandex. Чипы приходят из виджета «Использование»
          (там же идёт единый фетч с таймером), отдельный запрос из модалки дал бы
          stale-данные и расхождение с главной. Если модалка открыта не из виджета,
          блок просто не рисуется */}
      {balances && balances.length > 0 && (
        <>
          <Lane title="Внешние сервисы" />
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {balances.map(b => <BalanceChip key={b.key} b={b} />)}
          </div>
        </>
      )}

      {/* Все провайдеры */}
      <Lane title="Все провайдеры" />
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
        {allProviders.map(p => (
          <ProviderChip key={p.key} name={p.name} color={p.color} off={p.off} badge={p.badge} count={p.count} />
        ))}
      </div>

      {/* Подсказка не-админу */}
      {!isAdmin && (
        <div style={{ marginTop: SP.lg, fontSize: FS.xs, color: C.textMuted }}>
          Балансы и расход показываются только администратору.
        </div>
      )}

      {/* Подтверждение действий секции оплаты на карточке: «Оплачено — новый период»
          и «Удалить план» (у выбывшего ключа). Одна запись с обеими версиями, 409 —
          перечитывание планов без автоповтора */}
      {confirmPlan && (
        <ConfirmDialog
          title={confirmPlan.kind === 'close' ? 'Оплачено — начать новый период?' : 'Удалить план?'}
          subtitle={confirmPlan.kind === 'close'
            ? 'Закроем текущий период и сдвинем дату следующей оплаты на период вперёд.'
            : 'План и история его периодов удалятся. Модель оплаты провайдера останется.'}
          confirmLabel={confirmPlan.kind === 'close' ? 'Начать новый период' : 'Удалить'}
          confirmVariant={confirmPlan.kind === 'close' ? 'primary' : 'danger'}
          onConfirm={runConfirmedPlan}
          onCancel={() => setConfirmPlan(null)}
        />
      )}

      {/* Единый диалог настройки (Ф4): один на провайдера и подписку — шаг «Как платите»
          и шаг «Условия». Вход из карточек сетки и заглушек; после успешной записи
          обновляются оба среза (планы и настройки) */}
      {paymentOpen && (
        <ProviderPaymentDialog
          open={paymentOpen}
          slice={billingState.data}
          wallet={dialogWallet}
          plans={[...providerPlans, ...subscriptionPlans]}
          candidates={planCandidates}
          today={today}
          onClose={() => setPaymentOpen(null)}
          onAppliedPlans={applyPlans}
          onAppliedBilling={applyBillingSlice}
          onForbidden={() => { plansForbidden(); billingForbidden(); }}
          onReload={() => { loadPlans(); loadBilling(); }}
        />
      )}
    </div>
  );
}
