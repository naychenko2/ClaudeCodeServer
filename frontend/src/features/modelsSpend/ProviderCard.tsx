// Карточка квоты в полосе «Квоты подписок» — единая оболочка для двух источников:
// CLI-провайдеров (GLM/Kimi/…) и аккаунтов подписок Claude. QuotasTab нормализует оба
// в общую вью-модель (см. ProviderCardData); здесь — только размещение и общие
// состояния: загрузка/ошибка/недоступно/готово. Поверхность — percent-окна и здоровье
// FreeLLM; count-окна, тренд, кабинет, тариф и подписка-специфика — в раскрытии.
import { Fragment, useEffect, useState } from 'react';
import type { CSSProperties, MouseEvent, ReactNode } from 'react';
import { AlertTriangle, Check, ChevronRight, Copy, ExternalLink, Info, RotateCw, Wallet } from 'lucide-react';
import { C, FONT, FS, R, SP } from '../../lib/design';
import { Button, Dot, IconButton } from '../../components/ui';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { fmtReset, fmtResetShort } from '../../lib/rateLimit';
import { COST_TIER_PILL } from '../../lib/costTiers';
import { providerKeyOf } from '../../lib/models';
import {
  QuotaWindow, CountSegments, ElapsedTick, ForecastLine, paceForecastText,
  windowBarTone, windowValueTone, EXHAUSTED_LABEL, type QuotaWindowView,
} from './QuotaWindow';
import { ProviderPaymentSection, type PaymentSectionSpec } from './ProviderPaymentSection';
import { formatAmount, walletRoleText } from './plans';
import { pickCompactBars, pickCompactNumbers, signalGuiltyKey, signalText, signalTone } from './compactCard';

export interface PillSpec { label: string; tone: 'plain' | 'danger' | 'free' | 'warn' | 'info' | 'expensive' }

// Пилюля ценового класса провайдера: класс приходит с бэка (/api/models, costTier).
// free → «бесплатный»: бесплатность на карточке называется ОДНОЙ пилюлей — классом.
// Если бесплатность уже выражена пилюлей «бесплатный», пилюля класса не рисуется
// вовсе (гард в ProviderCard — по оси «бесплатность уже названа», а не по значению
// класса). Неизвестный класс — тоже без пилюли: под класс не выдумываем.
export function costTierPill(costTier?: string | null): { label: string; tone: PillSpec['tone'] } | null {
  if (costTier === 'free') return { label: COST_TIER_PILL.free, tone: 'free' };
  if (costTier === 'cheap') return { label: COST_TIER_PILL.cheap, tone: 'info' };
  if (costTier === 'expensive') return { label: COST_TIER_PILL.expensive, tone: 'expensive' };
  return null;
}

// Текст карточки «недоступно» (Р38). Бэк причины отсутствия квоты не различает (в каталоге
// только hasBalance), поэтому текст выбирается по провайдеру. У Alibaba Cloud квоту отдаёт
// только веб-сессия консоли — это факт про провайдера, текст прежний. У остальных провайдеров
// эта карточка появляется лишь когда источник квоты не настроен (QuotasTab: hasBalance=false),
// и говорить человеку про чужую консольную сессию неверно — называем настоящую причину и что
// с ней делать.
export function unavailableQuotaText(key: string): string {
  if (providerKeyOf(key) === 'alibabacloud')
    return 'Квота недоступна — эндпоинт требует веб-сессию консоли. Расход виден в аналитике.';
  return 'Источник квоты не настроен. Чтобы квота появилась, задайте Balance и BalanceUrl провайдера в конфиге сервера.';
}

// Свежесть в углу шапки. Логику (канал данных, pollStatus, возраст) считает QuotasTab —
// здесь только размещение: точка + подпись.
export interface FreshnessSpec {
  dot: string;        // цвет точки: success/warning/textMuted
  text: string;       // «3 мин назад» / «на 14:20» / «по ходам · 2 ч назад»
  textTone?: string;  // цвет подписи (по умолчанию textMuted; при stale — warningText)
}

// Строка блока «Модели недоступны»: готовый человеческий текст пометки + сырой id модели
// (его ждёт эндпоинт досрочного сброса). Текст собирает QuotasTab — карточка остаётся
// разметкой без знания о причинах и сроках.
export interface UnavailableModelRow {
  model: string;
  text: string;
}

export interface HealthSpec {
  requests24h?: number | null;
  successRate?: number | null;
  platformsAlive?: number | null;
  platformsTotal?: number | null;
}

// Проп секции оплаты (Ф1): план (или null), режим из настройки оплаты, кошелёк провайдера,
// флаги ошибок/403 и обработчики. Карточка ничего не хранит — всё приходит одним срезом
// QuotasTab; секцию и строку кошелька рисует ProviderPaymentSection и оболочка ниже
export type { PaymentSectionSpec } from './ProviderPaymentSection';

export interface ProviderCardData {
  key: string;
  name: string;
  color: string;
  state: 'loading' | 'error' | 'ready' | 'unavailable';
  isFree: boolean;
  // Ценовой класс провайдера (free | cheap | expensive) — с бэка (/api/models,
  // costTier). null/неизвестный — пилюли класса нет.
  costTier?: string | null;
  dim?: boolean;            // притушение: данные устарели при ошибке сводки
  retryAt?: number | null;
  onRetry: () => void;
  // === state === 'ready' ===
  windows: QuotaWindowView[];        // percent-окна на поверхности
  labelWidth?: number;               // подпись QuotaWindow (64 — провайдеры, 92 — подписки)
  pills: PillSpec[];                 // пилюли шапки (planLabel, «бесплатный», «Предел»)
  // Пилюли ограничений (plain «Без Opus и 1M»), дублирующиеся в раскрытии рядом со
  // строкой тарифа. На узких вьюпортах шапка читается хуже (перенос), а у карточек
  // без тарифа (tier: null) это единственное место, где ограничения видны вообще.
  // Тариф в этот список НЕ входит: он уже идёт отдельной строкой `<Pill>Тариф: …</Pill>`.
  expandedPills?: PillSpec[];
  routingBadge?: { tone: 'ok' | 'warn'; label: string };  // бейдж ротации — только карточка-цель
  freshness?: FreshnessSpec;         // свежесть в углу шапки
  hint?: ReactNode;                  // хинт-строка (подписки: сброс худшего окна + reason)
  health?: HealthSpec | null;        // здоровье FreeLLM (провайдеры)
  hasExhausted: boolean;             // исчерпано ли окно → янтарный бордер
  exhaustedResetAt?: string | null;  // когда отпустит исчерпанное окно (провайдеры, ISO)
  // Пометки «модель недоступна на этой подписке» — на поверхности, а не в раскрытии:
  // сама карточка при этом выглядит здоровой (в ротации, лимит не исчерпан), и без
  // строки человек не понимает, почему модель молча не выбирается. Пусто — блока нет
  unavailableModels?: UnavailableModelRow[];
  // Досрочный сброс пометки (админ); undefined — кнопки нет. Промис — чтобы кнопка
  // держала «загрузку» до фактического ответа сервера
  onRecheckModel?: (model: string) => Promise<void>;
  // Секция оплаты (Ф1): единый блок для всех режимов — под окнами, перед здоровьем.
  // Не-админу не передаётся вовсе; план уже соединён с карточкой (planForCard по
  // точному ключу аккаунта в QuotasTab). Строка кошелька — из того же пропа.
  payment?: PaymentSectionSpec;
  // «API-кредиты» (хотфикс SUB-2KEY §3): строка на ПОВЕРХНОСТИ карточки — остаток
  // ручного API-кошелька подписки с резервным ключом и провайдера gpt с API-ключом.
  // Собирает QuotasTab из ручного остатка плана (apiCreditsView): числа и валюта
  // только из записи, без выдуманного «$». null/нет — строки нет (до ответа планов
  // и не-админу деньги не показываются)
  apiCredits?: {
    entered: boolean;
    valueText: string;
    asOfText?: string;
    // «внести» — вход в диалог оплаты (без записи)
    onEnter?: () => void;
  } | null;
  // Пунктирная карточка-заглушка (Ф2): план аккаунта без карточки этого аккаунта,
  // кандидат подписки без карточки. Только чтение: действий сверх секции оплаты нет
  dashed?: boolean;
  // Денежный провайдер (Ф2): детали кошелька из снятой плитки «Деньги» — предел
  // ключа, подарочная часть, недельный расход, ссылка пополнения. Рядом с кабинетом
  // в раскрытии: ничего из плитки не теряется молча
  money?: {
    topupUrl?: string;
    keyLimit?: { remaining: number; total: number } | null;
    grantedBalance?: number | null;
    weeklySpend?: number | null;
  } | null;
  // === компактный режим (Ф3) ===
  // Режим ленты: compact — карточка свёрнута (если не в множестве развёрнутых);
  // expanded — эта карточка развёрнута (режим full или ключ в множестве устройства).
  // onToggleExpanded — переключает развёрнутость карточки (хук useCardViewMode)
  compact?: boolean;
  expanded?: boolean;
  onToggleExpanded?: () => void;
  // === раскрытие ===
  expandable: boolean;
  countWindows?: QuotaWindowView[];  // count-окна сегментами (провайдеры)
  trend?: { t: number; u: number }[]; // sparkline провайдера (по денежным снимкам)
  cabinetUrl?: string;               // кабинет (провайдеры)
  tier?: string | null;              // подписки: пилюля «Тариф: …» в раскрытии
  thresholdNote?: string;            // подписки: пояснение порога вывода из ротации
  freshnessDetail?: ReactNode;       // подписки: полная подпись свежести (из таблицы)
  copyCommand?: string | null;       // подписки: loginCommand — моно-блок + кнопка копирования
  loginCommand?: string | null;      // подписки: та же команда компактной ссылкой, когда моно-блок не нужен
}

const cardBase: CSSProperties = {
  background: C.bgWhite, border: `1px solid ${C.border}`, borderRadius: R.xl,
  padding: `${SP.sm + 2}px ${SP.md}px`,
};

const nameStyle: CSSProperties = { fontSize: FS.base, fontWeight: 600, color: C.textHeading };

// Пилюля шапки (planLabel, «бесплатный», «Предел», «Часть платформ недоступна») — один стиль
function Pill({ children, tone = 'plain' }: { children: ReactNode; tone?: PillSpec['tone'] }) {
  const styles: Record<string, CSSProperties> = {
    plain:  { background: C.bgCard, border: `1px solid ${C.border}`, color: C.textSecondary },
    free:   { background: C.successBg, border: `1px solid ${C.success}`, color: C.successText },
    danger: { background: C.dangerBg, border: `1px solid ${C.dangerBorder}`, color: C.dangerText },
    warn:    { background: C.warningBg, border: `1px solid ${C.warning}`, color: C.warningText },
    // Ценовой класс: дёшево — info, дорого — янтарь (как «дорого» в аналитике расхода).
    // У info нет парного текстового токена, а C.info мелким текстом на C.infoBg
    // светлой темы не дотягивает до контраста 4.5:1 — текст основной, тон держат
    // подложка и рамка (как в Notice)
    info:    { background: C.infoBg, border: `1px solid ${C.info}`, color: C.textPrimary },
    expensive: { background: C.warningBg, border: `1px solid ${C.warning}`, color: C.warningText },
  };
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', flexShrink: 0, whiteSpace: 'nowrap', padding: `${SP.xxs}px ${SP.sm}px`, borderRadius: R.md, fontSize: FS.xs, fontWeight: 600, ...styles[tone] }}>
      {children}
    </span>
  );
}

// Бейдж ротации на карточке-цели: успех (цель в ротации) / предупреждение (спилл)
function RoutingPill({ tone, label }: { tone: 'ok' | 'warn'; label: string }) {
  const s = tone === 'ok'
    ? { background: C.successBg, border: C.success, color: C.successText }
    : { background: C.warningBg, border: C.warning, color: C.warningText };
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', flexShrink: 0, whiteSpace: 'nowrap', padding: `${SP.xxs}px ${SP.sm}px`, borderRadius: R.md, fontSize: FS.xs, fontWeight: 600, border: `1px solid ${s.border}`, background: s.background, color: s.color }}>
      {label}
    </span>
  );
}

// Простой спарклайн тренда расхода окна (точки {t,u}, u 0..1)
function Sparkline({ points, height = 30 }: { points: { t: number; u: number }[]; height?: number }) {
  if (points.length < 2) return null;
  const w = 560, pad = 3;
  const ts = points.map(p => p.t);
  const tmin = Math.min(...ts), tmax = Math.max(...ts), span = tmax - tmin || 1;
  const xy = points.map(p => {
    const x = pad + (w - 2 * pad) * (p.t - tmin) / span;
    const y = pad + (height - 2 * pad) * (1 - Math.min(1, Math.max(0, p.u)));
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
  return (
    <svg width="100%" height={height} viewBox={`0 0 ${w} ${height}`} preserveAspectRatio="none" style={{ display: 'block' }}>
      <polyline points={xy} fill="none" stroke={C.accent} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

// Компактный вид той же команды — когда опрос жив и чинить нечего, но перелогинить
// аккаунт всё равно может понадобиться (протух OAuth, сменили профиль). Ссылка вместо
// кнопки с моно-блоком: место в раскрытии дорогое, а действие здесь про запас
function CopyCommandLink({ cmd }: { cmd: string }) {
  const [copied, setCopied] = useState(false);
  const [hovered, setHovered] = useState(false);
  const copy = () => {
    navigator.clipboard?.writeText(cmd)
      .then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); })
      .catch(() => {});
  };
  return (
    <button onClick={copy} type="button"
      onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}
      style={{
        display: 'inline-flex', alignItems: 'center', gap: 5, padding: 0, border: 'none',
        background: 'none', font: 'inherit', fontSize: FS.xs, cursor: 'pointer',
        color: copied ? C.successText : C.textMuted,
        textDecoration: hovered && !copied ? 'underline' : 'none',
        alignSelf: 'flex-start',
      }}>
      {copied
        ? <Check size={12} color={C.successText} strokeWidth={ICON_STROKE} />
        : <Copy size={12} color={C.textMuted} strokeWidth={ICON_STROKE} />}
      {copied ? 'Команда скопирована' : 'Команда входа для PowerShell'}
    </button>
  );
}

// Кнопка «Скопировать команду» (loginCommand) — единственное действие на вкладке:
// аккаунт без полноценного входа чинится именно ею
function CopyCommandButton({ cmd }: { cmd: string }) {
  const [copied, setCopied] = useState(false);
  const [hovered, setHovered] = useState(false);
  const copy = () => {
    navigator.clipboard?.writeText(cmd)
      .then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); })
      .catch(() => {});
  };
  const hot = hovered && !copied;
  return (
    <button onClick={copy} type="button"
      onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}
      style={{
        display: 'inline-flex', alignItems: 'center', gap: 5, padding: '3px 9px', borderRadius: R.md,
        border: `1px solid ${hot ? C.accent : C.border}`, background: C.bgWhite, fontSize: FS.xs,
        color: copied ? C.successText : C.textSecondary, cursor: 'pointer', font: 'inherit',
        transition: 'border-color .12s',
      }}>
      {copied
        ? <Check size={12} color={C.successText} strokeWidth={ICON_STROKE} />
        : <Copy size={12} color={hot ? C.accent : C.textSecondary} strokeWidth={ICON_STROKE} />}
      {copied ? 'Скопировано' : 'Скопировать команду'}
    </button>
  );
}

// Строка «API-кредиты» на поверхности карточки (хотфикс SUB-2KEY §3): остаток
// ручного снимка API-кредитов подписки с резервным ключом. Без записи — «не внесены»
// и вход в диалог оплаты. Число и валюта — только из записи плана (apiCreditsView
// не выдумывает ни чисел, ни валюты): в секции оплаты тот же факт был Fact'ом,
// а в полосе квот его не было вовсе. Клик внутри не раскрывает карточку
function ApiCreditsRow({ credits }: { credits: NonNullable<ProviderCardData['apiCredits']> }) {
  return (
    <div
      onClick={e => e.stopPropagation()}
      style={{ marginTop: SP.sm, display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: SP.sm, fontSize: FS.xs }}
    >
      <span style={{ color: C.textSecondary }}>API-кредиты:</span>
      {credits.entered
        ? <>
            <span style={{ fontFamily: FONT.mono, fontWeight: 600, color: C.textHeading }}>{credits.valueText}</span>
            {credits.asOfText && <span style={{ color: C.textMuted }}>· {credits.asOfText}</span>}
          </>
        : <>
            <span style={{ color: C.textMuted }}>не внесены</span>
            {credits.onEnter && (
              <Button size="xs" variant="ghost" onClick={credits.onEnter}>Внести</Button>
            )}
          </>}
    </div>
  );
}

// Свёрнутая карточка (Ф3, вариант «Г · Гибрид»): шапка — кнопка разворота, до двух
// полосок, строка подписанных чисел, одна строка сигнала и кнопки только ненастроенных.
// Тон (кромка, точка, плитка числа-виновника) — ТОЛЬКО из plan.signal.tone: пороги
// серверные (Б1), фронт их не дублирует. Полоски и числа — чистый compactCard.ts.
function CompactCard({ data }: { data: ProviderCardData }) {
  const payment = data.payment;
  const plan = payment?.plan ?? null;
  const tone = signalTone(plan);
  const bars = pickCompactBars({ windows: data.windows, payment });
  const numbers = pickCompactNumbers({ windows: data.windows, payment, today: payment?.today ?? new Date() });
  const signal = plan?.signal ?? null;
  const signalBody = signalText(signal);
  const guiltyKey = signalGuiltyKey(signal);
  // Кромка: risk/warn — inset 3 px и рамка тона; info кромку НЕ красит (макет §«Компактный
  // режим»: info — «требует внимания, но не срочности»)
  const edge: CSSProperties = tone === 'risk'
    ? { borderColor: C.dangerBorder, boxShadow: `inset 3px 0 0 0 ${C.danger}` }
    : tone === 'warn'
      ? { borderColor: C.warning, boxShadow: `inset 3px 0 0 0 ${C.warning}` }
      : {};
  const dotColor = tone === 'risk' ? C.danger : tone === 'warn' ? C.warning : tone === 'info' ? C.info : data.color;
  // Кнопки только ненастроенных: «Настроить оплату» — модель оплаты известна и не выбрана;
  // «Задать план» — подписка без плана (по ответу планов). При неизвестном режиме оплаты
  // (ошибка настроек, modeKnown=false) кнопок нет вовсе
  const showConfigure = !!payment?.modeKnown && payment.mode === null && !payment.billingFailed && !!payment.onConfigure;
  const showNewPlan = !!payment?.modeKnown && payment.mode === 'subscription' && !!payment.plansKnown && !payment.plan && !!payment.onNewPlan;

  return (
    <div style={{ ...cardBase, ...edge, opacity: data.dim ? 0.55 : 1, minWidth: 0, overflow: 'hidden' }}>
      {/* Шапка целиком — кнопка разворота: точка · имя · свежесть · шеврон. Из пилюль
          не показывается ни одна; строка не ниже 40 px (тач-цель) */}
      <button
        type="button"
        aria-expanded={false}
        onClick={data.onToggleExpanded}
        style={{
          display: 'flex', alignItems: 'center', gap: 7, width: '100%', minHeight: 40,
          background: 'none', border: 'none', padding: 0, font: 'inherit',
          cursor: 'pointer', textAlign: 'left', color: 'inherit',
        }}
      >
        <Dot color={dotColor} size={7} />
        <span style={{ ...nameStyle, flex: '0 1 auto', minWidth: 80, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{data.name}</span>
        {data.freshness && (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: SP.xs, flexShrink: 0, fontSize: FS.xs, color: data.freshness.textTone ?? C.textMuted, whiteSpace: 'nowrap' }}>
            {data.freshness.text}
          </span>
        )}
        <span style={{ marginLeft: 'auto', flexShrink: 0, display: 'inline-flex', color: C.textMuted }}>
          <ChevronRight size={15} strokeWidth={ICON_STROKE} />
        </span>
      </button>

      {/* Полоски: подпись · шкала 8 px · значение моноширинным, одной сеткой 3 колонки.
          Сверху более загруженная (порядок задал compactCard.pickCompactBars) */}
      {bars.length > 0 && (
        <div style={{ display: 'grid', gridTemplateColumns: 'auto minmax(24px, 1fr) auto', gap: `${SP.xs}px ${SP.sm}px`, alignItems: 'center', marginTop: SP.xs }}>
          {bars.map((b, i) => {
            // Сброс исчерпанного окна — второй строкой ячейки значения, когда прогноза
            // нет: при прогнозе over сброс уже назван в строке (макет
            // spend-window-forecast-alarm-2026-12 §«Раскладка»). Только у оконных
            // полосок: у лимита плана сброса нет
            const resetShort = b.kind === 'window' && b.exhausted && !b.forecast ? fmtResetShort(b.resetsAt) : '';
            // Строка прогноза (П4) — КОРОТКАЯ (на любой ширине, ответ Андрея 07.12),
            // отдельной строкой ПОД полоской во всю ширину шкалы: в ячейке значения
            // длинный текст распирал колонку и сжимал шкалу до минимума. Текст из
            // серверного forecast через единый форматтер, своей арифметики нет.
            // Полная строка — в title (ответ Андрея 07.12, п.4)
            const forecastText = b.kind === 'window' && b.forecast
              ? paceForecastText(b.forecast, b.resetsAt ?? null, true)
              : null;
            const forecastTitle = forecastText && b.forecast
              ? paceForecastText(b.forecast, b.resetsAt ?? null)
              : null;
            // Черта «сейчас»: у окна — доля прошедшего окна (elapsedPct), у лимита —
            // доля прошедшего периода (periodElapsedPct). Разметка одна — ElapsedTick
            const tickPct = b.kind === 'window' ? b.elapsedPct : b.periodElapsedPct;
            return (
            <Fragment key={i}>
              <span style={{ fontSize: FS.xs, color: C.textSecondary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 120 }} title={b.label}>{b.label}</span>
              {/* Шкала 8 px; риска — вертикальная черта 2×14 px (ElapsedTick). Заливка
                  правее черты — расход опережает время */}
              <span style={{ position: 'relative', minWidth: 24 }}>
                <span role="progressbar" aria-label={b.ariaLabel} aria-valuenow={b.pct} aria-valuemin={0} aria-valuemax={100}
                  aria-valuetext={b.exhausted ? EXHAUSTED_LABEL : undefined}
                  style={{ display: 'block', height: 8, borderRadius: 4, background: C.track, overflow: 'hidden' }}>
                  <span style={{ display: 'block', width: `${Math.min(100, Math.max(2, b.pct))}%`, height: '100%', background: windowBarTone(b.pct, b.level, b.exhausted) }} />
                </span>
                {tickPct != null && <ElapsedTick pct={tickPct} tickHeight={14} barHeight={8} />}
              </span>
              <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', whiteSpace: 'nowrap', textAlign: 'right' }}>
                <span style={{ fontFamily: FONT.mono, fontSize: FS.xs, fontWeight: 700, color: windowValueTone(b.pct, b.level, b.exhausted) }}>{b.valueText}</span>
                {resetShort && (
                  <span style={{ fontFamily: FONT.mono, fontSize: FS.xs, color: C.textMuted }} title={`Сброс ${fmtReset(b.resetsAt ?? undefined)}`}>
                    ↻ {resetShort}
                  </span>
                )}
              </span>
              {/* Прогноз — своей строкой сетки под шкалой (колонки шкалы и значения),
                  переносится по словам и не участвует в подборе ширины колонок */}
              {forecastText && (
                <ForecastLine text={forecastText} level={b.level ?? null} title={forecastTitle ?? undefined} style={{ gridColumn: '2 / -1' }} />
              )}
              {/* Исчерпание читается без цвета: явная подпись под шкалой. При
                  level='over' не дублируем — строка прогноза уже говорит «Окно
                  исчерпано» (тон у неё тот же, C.exhausted) */}
              {b.exhausted && b.level !== 'over' && (
                <span style={{ gridColumn: '2 / -1', fontSize: FS.xs, fontWeight: 600, color: C.exhausted }}>
                  {EXHAUSTED_LABEL}
                </span>
              )}
            </Fragment>
            );
          })}
        </div>
      )}

      {/* Строка подписанных чисел — то, что не попало в полоски. Плитка числа-виновника
          окрашена тоном сигнала (risk → danger, warn → warning) */}
      {numbers.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: `${SP.xs}px ${SP.md}px`, marginTop: SP.sm }}>
          {numbers.map(n => {
            const guilty = guiltyKey != null && n.key === guiltyKey && tone !== 'info';
            const guiltyBg = tone === 'risk' ? C.dangerBg : C.warningBg;
            const guiltyFg = tone === 'risk' ? C.dangerText : C.warningText;
            return (
              <span key={n.key} style={{
                display: 'inline-flex', alignItems: 'baseline', gap: SP.xs,
                padding: guilty ? `1px ${SP.xs}px` : undefined,
                borderRadius: guilty ? R.md : undefined,
                background: guilty ? guiltyBg : undefined,
              }}>
                <span style={{ fontSize: FS.xs, color: C.textSecondary }}>{n.label}</span>
                <span style={{ fontFamily: FONT.mono, fontSize: FS.sm, fontWeight: 600, color: guilty ? guiltyFg : C.textHeading }}>{n.text}</span>
              </span>
            );
          })}
        </div>
      )}

      {/* «API-кредиты» (хотфикс SUB-2KEY §3) — видна и в свёрнутом виде: остаток
          ищут в полосе квот, не раскрывая секцию оплаты */}
      {data.apiCredits && <ApiCreditsRow credits={data.apiCredits} />}

      {/* Одна строка сигнала под числами: текст собирает фронт по коду сервера */}
      {signalBody && (
        <div style={{
          display: 'flex', alignItems: 'center', gap: SP.xs, marginTop: SP.sm,
          fontSize: FS.xs, fontWeight: 600,
          color: tone === 'risk' ? C.dangerText : tone === 'warn' ? C.warningText : C.textSecondary,
        }}>
          {tone === 'info'
            ? <Info size={12} strokeWidth={ICON_STROKE} style={{ flexShrink: 0 }} />
            : <AlertTriangle size={12} strokeWidth={ICON_STROKE} style={{ flexShrink: 0 }} />}
          {signalBody}
        </div>
      )}

      {/* Кнопки только ненастроенных — больше в свёрнутой карточке действий нет */}
      {(showConfigure || showNewPlan) && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: SP.sm, marginTop: SP.sm }}>
          {showConfigure && (
            <Button size="xs" variant="primary" onClick={payment!.onConfigure}>Настроить оплату</Button>
          )}
          {showNewPlan && (
            <Button size="xs" variant="ghost" onClick={payment!.onNewPlan}>Задать план</Button>
          )}
        </div>
      )}
    </div>
  );
}

export function ProviderCard({ data }: { data: ProviderCardData }) {
  const [open, setOpen] = useState(false);
  const [pressed, setPressed] = useState(false);
  // Секция оплаты и её раскладка на мобиле — собственный компонент со своими хуками:
  // карточка, получившая срез оплаты после первого рендера, состав хуков не меняет
  const { name, color, state, isFree, retryAt, onRetry } = data;

  // Обратный отсчёт до авто-ретрая: тикает ежесекундно, только пока карточка в ошибке.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (state !== 'error' || !retryAt) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [state, retryAt]);

  // --- Загрузка: скелет (данные приходят разными запросами, мигающий текст мешал бы) ---
  if (state === 'loading') {
    return (
      <div style={{ ...cardBase, opacity: data.dim ? 0.55 : 1 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
          <span style={{ width: 7, height: 7, borderRadius: R.full, background: C.bgSelected, flexShrink: 0 }} />
          <span style={{ height: 11, width: '38%', borderRadius: R.sm, background: C.bgSelected }} />
        </div>
        <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
          <span style={{ height: 8, width: '70%', borderRadius: R.sm, background: C.bgSelected }} />
          <span style={{ height: 8, width: '54%', borderRadius: R.sm, background: C.bgSelected }} />
        </div>
      </div>
    );
  }

  // --- Ошибка: «не удалось получить» + обратный отсчёт до авто-ретрая + ручной повтор ---
  if (state === 'error') {
    const remaining = retryAt ? Math.max(0, Math.ceil((retryAt - now) / 1000)) : null;
    return (
      <div style={{ ...cardBase, cursor: 'default', opacity: data.dim ? 0.55 : 1 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
          <Dot color={color} size={7} />
          <span style={nameStyle}>{name}</span>
          <span style={{ marginLeft: 'auto' }} />
          <IconButton size="xs" onClick={onRetry} title="Повторить сейчас">
            <RotateCw size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          </IconButton>
        </div>
        <div style={{ marginTop: 6, fontSize: FS.xs, color: C.textMuted }}>
          {remaining == null
            ? 'не удалось получить данные'
            : remaining > 0
              ? `не удалось получить · повтор через ${remaining} сек`
              : 'повторяем…'}
        </div>
      </div>
    );
  }

  // --- Недоступно: настроен, но квоту не отдаёт — без выдуманных нулей; текст по
  // провайдеру (unavailableQuotaText): у Alibaba это веб-сессия консоли, у остальных
  // ненастроенный источник квоты ---
  if (state === 'unavailable') {
    return (
      <div style={{ ...cardBase, cursor: 'default', opacity: data.dim ? 0.55 : 1 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
          <Dot color={color} size={7} />
          <span style={nameStyle}>{name}</span>
          {isFree && <Pill tone="free">бесплатный</Pill>}
        </div>
        <div style={{ marginTop: 6, fontSize: FS.xs, color: C.textMuted }}>
          {unavailableQuotaText(data.key)}
        </div>
      </div>
    );
  }

  // --- Готово ---
  // Свёрнутый вид (Ф3): режим compact и карточка не в множестве развёрнутых — рисуется
  // CompactCard; разворот возвращает ту же полную карточку (ниже), кнопка «Свернуть»
  // в шапке сворачивает обратно
  if (data.compact && !data.expanded && data.onToggleExpanded) {
    return <CompactCard data={data} />;
  }
  const clickable = data.expandable;
  const pointerProps = clickable ? {
    onPointerDown: () => setPressed(true),
    onPointerUp: () => setPressed(false),
    onPointerLeave: () => setPressed(false),
    onPointerCancel: () => setPressed(false),
  } : {};
  const exhausted = data.hasExhausted;
  // Пилюля ценового класса. Гард — по оси «бесплатность уже названа»: если пилюля
  // «бесплатный» уже на карточке, цену второй раз не называем (иначе «бесплатный» и
  // «дёшево» рядом). Раньше гард стоял на значении класса (free → пилюли нет) — от того
  // локальное правило «бесплатный» успевало добавить свою пилюлю, и карточка показывала
  // две противоречащие.
  const freeNamed = data.pills.some(p => p.label === COST_TIER_PILL.free);
  const tierPill = freeNamed ? null : costTierPill(data.costTier);
  const hasCountTrend = !data.countWindows || data.countWindows.length === 0;
  // Денежный провайдер (Ф2): предел ключа «низкий» при остатке ≤20% или <1$ —
  // правило прежней плитки «Деньги», тон текста несёт тревогу
  const keyLimit = data.money?.keyLimit;
  const keyLimitLow = !!keyLimit && (keyLimit.remaining / Math.max(0.0001, keyLimit.total) <= 0.2 || keyLimit.remaining < 1);

  return (
    <div
      onClick={clickable ? () => setOpen(v => !v) : undefined}
      role={clickable ? 'button' : undefined}
      {...pointerProps}
      style={{
        ...cardBase,
        // Пунктирная заглушка (Ф2): рамка C.dashed вместо сплошной — карточка есть,
        // но данных провайдера за ней нет
        borderStyle: data.dashed ? 'dashed' : 'solid',
        background: pressed ? C.bgSelected : C.bgWhite,
        cursor: clickable ? 'pointer' : 'default',
        borderColor: exhausted ? C.warning : data.dashed ? C.dashed : C.border,
        opacity: data.dim ? 0.55 : 1,
        // Карточка живёт в grid-колонке: без этого её содержимое (шапка с пилюлями,
        // ряды окон) диктует ширину и выносит колонку за пределы модалки
        minWidth: 0, overflow: 'hidden',
      }}
    >
      {/* .top — имя, пилюли, бейдж ротации (левая группа, переносится на вторую строку)
          и свежесть+шеврон (правая группа, держится у правого края). Внешний ряд —
          flex-start, чтобы правая группа не съезжала в центр, когда левая ушла на
          вторую строку. Раньше пилюли скрывались гейтом !isMobile, но сетка уже
          двухколоночная от MOBILE_MAX — то есть пилюли пропадали именно там, где
          карточка уже самая узкая. Разрешаем перенос вместо того, чтобы прятать. */}
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 7, flexWrap: 'wrap', minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap', flex: '1 1 auto', minWidth: 0 }}>
          <Dot color={color} size={7} />
          {/* minWidth: 80 — иначе имя схлопнется раньше пилюль: имя — единственное, чем
              аккаунты подписок различаются (точка у всех подписок одного цвета) */}
          <span style={{ ...nameStyle, flex: '0 1 auto', minWidth: 80, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{name}</span>
          {data.pills.map((p, i) => <Pill key={i} tone={p.tone}>{p.label}</Pill>)}
          {/* Пилюля класса — рядом с «бесплатным»: бесплатность уже названа — второй
              пилюли нет (см. гард выше), у остальных виден сразу. */}
          {tierPill && <Pill tone={tierPill.tone}>{tierPill.label}</Pill>}
          {data.routingBadge && <RoutingPill tone={data.routingBadge.tone} label={data.routingBadge.label} />}
        </div>
        {/* «Свернуть» (Ф3): карточка в компактном режиме развёрнута — кнопка сворачивает
            её обратно; клик не должен заодно дёргать раскрытие полной карточки */}
        {(() => {
          const collapsible = !!data.compact && !!data.expanded && !!data.onToggleExpanded;
          if (!collapsible) return null;
          return (
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 7, flexShrink: 0, marginLeft: 'auto' }}>
              <Button size="xs" variant="ghost" ariaExpanded
                onClick={e => { e.stopPropagation(); data.onToggleExpanded!(); }}>
                Свернуть
              </Button>
            </div>
          );
        })()}
        {(data.freshness || clickable) && (
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 7, flexShrink: 0, marginLeft: 'auto' }}>
            {data.freshness && (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: SP.xs, flexShrink: 0, fontSize: FS.xs, color: data.freshness.textTone ?? C.textMuted, whiteSpace: 'nowrap' }}>
                <Dot color={data.freshness.dot} size={6} />
                {data.freshness.text}
              </span>
            )}
            {clickable && (
              <ChevronRight size={15} strokeWidth={ICON_STROKE} style={{
                flexShrink: 0, color: C.textMuted, transition: 'transform .15s', transform: open ? 'rotate(90deg)' : 'none',
              }} />
            )}
          </div>
        )}
      </div>

      {/* .wins — percent-окна на поверхности */}
      {data.windows.length > 0 && (
        <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 5 }}>
          {data.windows.map((w, i) => <QuotaWindow key={i} w={w} labelWidth={data.labelWidth} />)}
        </div>
      )}

      {/* Сброс исчерпанного окна (провайдеры) — когда именно отпустит. Сразу под окнами,
          а не в самом низу: под блоком оплаты строку не находили */}
      {exhausted && data.exhaustedResetAt && (
        <div style={{ marginTop: 6, fontFamily: FONT.mono, fontSize: FS.xs, color: C.textMuted }}>
          сброс {fmtReset(data.exhaustedResetAt ?? undefined)}
        </div>
      )}

      {/* «API-кредиты» (хотфикс SUB-2KEY §3) — на поверхности, между окнами и секцией
          оплаты: остаток виден, не раскрывая карточку */}
      {data.apiCredits && <ApiCreditsRow credits={data.apiCredits} />}

      {/* Секция оплаты (Ф1) — между окнами и здоровьем; клик внутри не раскрывает
          карточку. План, режим и кошелёк приходят одним срезом QuotasTab */}
      {data.payment && (
        <div onClick={e => e.stopPropagation()}>
          <ProviderPaymentSection spec={data.payment} />
        </div>
      )}

      {/* Строка кошелька провайдера (макет, п.5 «Анатомии карточки»): сумма, свежесть и
          роль кошелька — чтобы его не приняли за остаток подписки. Хвост ревью Ф1 (п.2):
          до ответа настроек (modeKnown=false) и при сбое (billingFailed) секция оплаты
          вернула null, а роль кошелька при неизвестном режиме читается как «не остаток
          подписки» — строку скрываем до ответа, а не подписываем вслепую */}
      {data.payment?.wallet && data.payment.modeKnown && !data.payment.billingFailed && (
        <div
          onClick={e => e.stopPropagation()}
          style={{
            marginTop: SP.sm, display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between',
            gap: `${SP.xs}px ${SP.sm}px`, padding: `${SP.sm}px ${SP.md}px`, borderRadius: R.lg,
            background: C.bgCard, border: `1px solid ${C.borderLight}`, fontSize: FS.sm,
          }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'flex-start', gap: SP.sm, minWidth: 0, flex: '1 1 auto' }}>
            <Wallet size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} style={{ color: C.textMuted, flexShrink: 0, marginTop: SP.xxs }} aria-hidden />
            <span style={{ display: 'grid', gap: SP.xxs, minWidth: 0 }}>
              <span style={{ color: C.textSecondary }}>
                Кошелёк провайдера
                {data.payment.wallet.freshnessText && <span style={{ color: C.textMuted }}> · {data.payment.wallet.freshnessText}</span>}
              </span>
              <span style={{ color: C.textMuted }}>{walletRoleText(data.payment.mode)}</span>
            </span>
          </span>
          <span style={{ fontFamily: FONT.mono, fontSize: FS.base, fontWeight: 600, color: C.textHeading, flexShrink: 0 }}>
            {formatAmount(data.payment.wallet.amount, { unit: 'money', currency: data.payment.wallet.currency })}
          </span>
        </div>
      )}

      {/* Здоровье FreeLLM — видное место на поверхности (провайдеры) */}
      {data.health && (data.health.platformsTotal ?? 0) > 0 && (
        <FreeLlmHealth health={data.health} />
      )}

      {/* Хинт-строка (подписки: сброс худшего окна + reason ротации) */}
      {data.hint && (
        <div style={{ marginTop: 6, fontSize: FS.xs, color: C.textMuted }}>{data.hint}</div>
      )}

      {/* Модели, недоступные на этой подписке (пометки пула) */}
      {!!data.unavailableModels?.length && (
        <UnavailableModels rows={data.unavailableModels} onRecheck={data.onRecheckModel} />
      )}

      {/* Раскрытие: count-окна/тренд/кабинет (провайдеры) + тариф/порог/свежесть/команда (подписки) */}
      {open && clickable && (
        <div style={{ marginTop: 10, borderTop: `1px dashed ${C.dashed}`, paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 10 }}>
          {(data.tier || !!data.expandedPills?.length) && (
            // Тариф и пилюли ограничений независимы: у аккаунта без тарифа (tier: null)
            // третья ось наблюдаемости должна быть видна всё равно. Приведение к boolean
            // обязательно: subscriptionExpandedPills возвращает [], а `[]` как ReactNode
            // рендерится цифрой 0, и при tier: null на экране появлялся лишний «0».
            // Оборачиваем в flex, чтобы пилюли не переносились под длинный тариф,
            // а ужимались.
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', minWidth: 0 }}>
              {data.tier && <Pill>Тариф: {data.tier}</Pill>}
              {data.expandedPills?.map((p, i) => <Pill key={i} tone={p.tone}>{p.label}</Pill>)}
            </div>
          )}
          {data.thresholdNote && <div style={{ fontSize: FS.xs, color: C.textMuted }}>{data.thresholdNote}</div>}
          {data.freshnessDetail && <div style={{ fontSize: FS.xs, color: C.textSecondary, lineHeight: 1.45 }}>{data.freshnessDetail}</div>}
          {data.copyCommand ? (
            // Опрос сломан — команда нужна прямо сейчас: показываем её целиком
            <>
              <span style={{ display: 'block', fontFamily: FONT.mono, fontSize: FS.xs, color: C.textSecondary, background: C.bgInset, padding: '5px 8px', borderRadius: R.md, whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>{data.copyCommand}</span>
              <CopyCommandButton cmd={data.copyCommand} />
            </>
          ) : data.loginCommand ? (
            // Всё в порядке — команда про запас, одной строкой без моно-блока
            <CopyCommandLink cmd={data.loginCommand} />
          ) : null}
          {data.countWindows?.map((w, i) => (
            <div key={i}>
              <QuotaWindow w={w} labelWidth={data.labelWidth} />
              <div style={{ marginTop: 4, fontSize: FS.xs, color: C.textMuted }}>моментальный снимок, не расход</div>
            </div>
          ))}
          {hasCountTrend && data.windows.length > 0 && data.trend && data.trend.length >= 2 && (
            <>
              <div style={{ fontSize: FS.xs, color: C.textSecondary }}>Расход окна во времени</div>
              <Sparkline points={data.trend} />
            </>
          )}
          {/* Денежный провайдер (Ф2): предел ключа, подарочная часть, недельный расход
              и ссылка пополнения — рядом с кабинетом. Это то, что показывала снятая
              плитка «Деньги»: факты не теряются при переезде в карточку */}
          {data.money && (
            <div style={{ display: 'grid', gap: SP.xs, fontSize: FS.xs }}>
              {keyLimit && (
                <span style={{ color: keyLimitLow ? C.dangerText : C.textMuted }}>
                  Лимит ключа: осталось {formatAmount(keyLimit.remaining, { unit: 'money' })} из {formatAmount(keyLimit.total, { unit: 'money' })}
                </span>
              )}
              {data.money.grantedBalance != null && data.money.grantedBalance > 0 && (
                <span style={{ color: C.textMuted }}>
                  Из них {formatAmount(data.money.grantedBalance, { unit: 'money' })} подарочных
                </span>
              )}
              {data.money.weeklySpend != null && (
                <span style={{ color: C.textMuted }}>
                  Расход за неделю: {formatAmount(data.money.weeklySpend, { unit: 'money' })}
                </span>
              )}
              {data.money.topupUrl && (
                <a href={data.money.topupUrl} target="_blank" rel="noreferrer"
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: FS.xs, color: C.accent, textDecoration: 'none' }}>
                  Пополнить <ExternalLink size={12} strokeWidth={ICON_STROKE} />
                </a>
              )}
            </div>
          )}
          {data.cabinetUrl && (
            <a href={data.cabinetUrl} target="_blank" rel="noreferrer"
              style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: FS.xs, color: C.accent, textDecoration: 'none' }}>
              кабинет {name} <ExternalLink size={12} strokeWidth={ICON_STROKE} />
            </a>
          )}
        </div>
      )}

    </div>
  );
}

// Блок «Модели недоступны»: живые пометки пары «подписка × модель». Тон нейтральный
// (пунктирный разделитель, приглушённый текст), без янтаря и красного: это не поломка
// подписки, а свойство пары — остальные модели на ней работают.
function UnavailableModels({ rows, onRecheck }: {
  rows: UnavailableModelRow[];
  onRecheck?: (model: string) => Promise<void>;
}) {
  // Кнопка живёт внутри кликабельной карточки: без stopPropagation каждое «Проверить
  // сейчас» заодно сворачивало бы её раскрытие. Проверки идут независимо друг от друга
  // (список занятых моделей, а не один флаг на блок): пометок у подписки бывает две, и
  // общий флаг превращал бы клик по второй строке в молчаливый no-op при живой кнопке.
  const [busy, setBusy] = useState<readonly string[]>([]);
  const recheck = (e: MouseEvent, model: string) => {
    e.stopPropagation();
    if (!onRecheck || busy.includes(model)) return;
    setBusy(b => [...b, model]);
    onRecheck(model).finally(() => setBusy(b => b.filter(m => m !== model)));
  };
  return (
    <div style={{ marginTop: SP.sm, borderTop: `1px dashed ${C.dashed}`, paddingTop: SP.sm, display: 'flex', flexDirection: 'column', gap: SP.xs }}>
      <span style={{ fontSize: FS.xs, fontWeight: 600, color: C.textSecondary }}>Модели недоступны</span>
      {rows.map(r => (
        // flexWrap: на 360 CSS-пикселях строка пометки и кнопка в один ряд не помещаются —
        // кнопка уезжает на вторую строку вместо того, чтобы сжимать текст до многоточия
        <div key={r.model} style={{ display: 'flex', alignItems: 'center', gap: SP.sm, flexWrap: 'wrap', minWidth: 0 }}>
          <span style={{ flex: '1 1 140px', minWidth: 0, fontSize: FS.xs, color: C.textMuted }}>{r.text}</span>
          {onRecheck && (
            <Button size="xs" variant="ghost" loading={busy.includes(r.model)}
              onClick={e => recheck(e, r.model)}
              style={{ flexShrink: 0 }}
              title="Снять пометку и попробовать модель на этой подписке прямо сейчас">
              Проверить сейчас
            </Button>
          )}
        </div>
      ))}
    </div>
  );
}

// Здоровье FreeLLM — состояние пула на поверхности карточки: сегменты живых платформ
// и сводка трафика за 24ч. Тексты состояний согласованы с продактом: норма — «N из M
// живы» без алармов; деградация и «всё лежит» маркируются пилюлей в шапке (QuotasTab)
function FreeLlmHealth({ health }: { health: HealthSpec }) {
  const alive = health.platformsAlive ?? 0;
  const total = health.platformsTotal ?? 0;
  const rate = health.successRate;
  const req = health.requests24h;
  return (
    <>
      {/* Сегменты платформ: живые — C.info, остальные — C.track. Разметка общая с квотами:
          CountSegments даёт и плашки, и потолок MAX_SEGMENTS в одной точке */}
      <div style={{ marginTop: 6, display: 'flex', alignItems: 'center', gap: SP.sm }}>
        <span style={{ width: 64, flexShrink: 0, fontSize: FS.xs, color: C.textMuted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>Платформы</span>
        <CountSegments used={alive} total={total} label="Живых" />
        <span style={{ flexShrink: 0, minWidth: 34, textAlign: 'right', fontFamily: FONT.mono, fontSize: FS.xs, fontWeight: 700, color: C.textHeading }}>
          {alive} из {total} живы
        </span>
      </div>
      <div style={{ marginTop: 5, fontSize: FS.xs, color: C.textSecondary }}>
        {req != null
          ? <>за 24ч {req.toLocaleString('ru-RU')} запросов{rate != null ? ` · успех ${Math.round(rate)}%` : ''}</>
          : 'Статистика за 24 часа пока не пришла'}
      </div>
    </>
  );
}
