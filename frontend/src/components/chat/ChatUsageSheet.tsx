// Шторка «Контекст и расход» (Ч1, screens-chat.md `usage`): открывается тапом по
// объединённому чипу контекста в мобильной шапке. В половину экрана: кольцо 96 с
// процентом окна, «N из M токенов», строки «ключ — значение» (модель, кэш, стоимость
// чата, ходы) и кнопка «Сжать контекст» 48 во всю ширину.
//
// Двойной тап «Сжать контекст» — ОДИН запрос: локальный замок busy держится, пока
// владелец не подтвердит сжатие (isCompacting стал true и затем снова false) либо
// не вернётся отказ. Повторный тап в это окно игнорируется.
import { useEffect, useRef, useState } from 'react';
import { MobileSheet } from '../ui/MobileSheet';
import { Button } from '../ui';
import { C, FONT, FS, R, SP } from '../../lib/design';
import { RATE_COLORS } from '../../lib/rateLimit';
import { modelLabel } from '../../lib/models';
import { prunedSummaryText } from '../../lib/contextPruned';
import type { ContextEstimate } from '../../lib/context';
// Очередь локальной модели (M2-B3): те же живые данные и тот же текст ожидания,
// что в поповере кольцевой пилюли — шторка открывает их на мобиле, где поповера нет
import { useLocalModelLive } from '../../features/localModel/useLocalModelLive';
import { localModelQueueText } from '../../features/localModel/localModelTail';

// Накопительная статистика чата — тот же контракт, что CostStats в ChatHeaderBar
// (структурно совместим; отдельный тип нужен, чтобы не замкнуть импорт шапки и шторки)
export interface UsageCostStats {
  cost: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheCreate: number;
  turns: number;
  results: number;
}

interface ChatUsageSheetProps {
  onClose: () => void;
  estimate: ContextEstimate;
  cost: UsageCostStats;
  // Модель чата — запасной источник, если в оценке окна её ещё нет
  model?: string;
  isWaiting: boolean;
  isCompacting: boolean;
  canCompact: boolean;
  compactNote?: string;
  onCompact: () => void;
  online: boolean;
  assistantName?: string;
  // ДР-2 (К2): в чип шапки втянуты срок жизни чата и расход токенов — их цифры
  // живут здесь, в шторке: отдельных часов срока и плашки расхода в мобильной шапке нет
  expiryText?: string | null;
  // Суммарные токены чата (вход + выход + кэш) — те же цифры, что давал бейдж «Аналитики»
  tokens?: number;
  // Переход в «Аналитику токенов» с фильтром по этому чату; нет — строки-ссылки нет
  onOpenSpend?: () => void;
  // id чата — живая очередь локальной модели (строка «Ожидание» появляется только
  // у чатов на локальной модели: у остальных хук не видит событий и молчит)
  sessionId?: string | null;
}

const fmtUsd = (c: number) => '$' + (c < 0.01 ? c.toFixed(4) : c < 1 ? c.toFixed(3) : c.toFixed(2));
const fmtTokens = (n: number) =>
  n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n);

// Кольцо 96 (макет `usage`): дорожка токеном и дуга по проценту, цвет — уровень окна
const RING = 96;
const RING_R = 42;
const RING_STROKE = 8;
const RING_L = 2 * Math.PI * RING_R;

function UsageRing({ pct, level }: { pct: number | undefined; level: ContextEstimate['level'] }) {
  const arc = pct === undefined ? 0 : Math.min(100, Math.max(0, pct)) / 100 * RING_L;
  return (
    <div style={{ position: 'relative', width: RING, height: RING, flexShrink: 0 }}>
      <svg width={RING} height={RING} viewBox={`0 0 ${RING} ${RING}`} aria-hidden shapeRendering="geometricPrecision">
        <circle cx={RING / 2} cy={RING / 2} r={RING_R} fill="none" stroke={C.progressTrack} strokeWidth={RING_STROKE} />
        {arc > 0 && (
          <circle
            cx={RING / 2} cy={RING / 2} r={RING_R} fill="none"
            strokeWidth={RING_STROKE} strokeLinecap="round"
            strokeDasharray={`${Math.max(arc - RING_STROKE, 0.01)} ${RING_L}`}
            transform={`rotate(-90 ${RING / 2} ${RING / 2})`}
            style={{ stroke: RATE_COLORS[level].fill }}
          />
        )}
      </svg>
      <div style={{
        position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column',
        alignItems: 'center', justifyContent: 'center', gap: SP.xxs,
      }}>
        <span style={{
          fontFamily: FONT.mono, fontSize: FS.h2, fontWeight: 700, lineHeight: 1,
          color: pct === undefined ? C.textMuted : RATE_COLORS[level].text,
        }}>
          {pct === undefined ? '—' : `${pct}%`}
        </span>
        <span style={{ fontFamily: FONT.sans, fontSize: FS.xxs, color: C.textMuted }}>окно</span>
      </div>
    </div>
  );
}

// Строка «ключ — значение» в теле шторки
function UsageRow({ label, value }: { label: string; value: string }) {
  return (
    <div style={{
      display: 'flex', alignItems: 'baseline', gap: SP.md, minHeight: 40,
      padding: `0 ${SP.lg}px`, fontFamily: FONT.sans, fontSize: FS.base,
    }}>
      <span style={{ color: C.textMuted, flexShrink: 0 }}>{label}</span>
      <span style={{
        flex: 1, minWidth: 0, textAlign: 'right', color: C.textHeading,
        fontFamily: FONT.mono, fontSize: FS.sm,
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      }}>
        {value}
      </span>
    </div>
  );
}

export function ChatUsageSheet({
  onClose, estimate, cost, model, isWaiting, isCompacting, canCompact, compactNote, onCompact, online, assistantName = 'Ассистент',
  expiryText, tokens = 0, onOpenSpend, sessionId = null,
}: ChatUsageSheetProps) {
  const [busy, setBusy] = useState(false);
  // Живое состояние локальной модели: шторка монтируется на открытии — подписка и
  // REST-восстановление живут ровно время шторки (тот же хук, что у пилюли Ctx)
  const live = useLocalModelLive(sessionId);
  // Переход isCompacting true→false — сжатие закончилось, замок снимается.
  // Первый запуск (false→true) замок НЕ снимает: он и был поставлен тапом.
  const wasCompacting = useRef(isCompacting);
  useEffect(() => {
    if (wasCompacting.current && !isCompacting) setBusy(false);
    wasCompacting.current = isCompacting;
  }, [isCompacting]);

  const hasPct = estimate.pct !== undefined;
  const compactDisabled = busy || isCompacting || isWaiting || !hasPct || estimate.fresh || !canCompact || !online;
  const compactTitle = !canCompact && !isWaiting && !isCompacting
    ? 'Пока нечего сжимать — слишком мало сообщений'
    : isWaiting && !isCompacting ? 'Дождитесь завершения текущего хода'
    : `Заменит историю кратким пересказом. При заполнении ${assistantName} сожмёт сама`;

  const doCompact = () => {
    if (compactDisabled) return;
    // Замок ставится ДО вызова: второй тап в том же кадре не отправит второй запрос
    setBusy(true);
    onCompact();
  };

  const tokensText = hasPct
    ? `${fmtTokens(estimate.tokens ?? 0)} из ${fmtTokens(estimate.window)}`
    : estimate.fresh
      ? 'Оценка появится после следующего хода'
      : `${assistantName}: оценка появится после первого ответа`;
  const modelValue = modelLabel(estimate.model ?? model ?? '') || '—';
  const cacheValue = cost.cacheRead > 0 || cost.cacheCreate > 0
    ? `чтение ${fmtTokens(cost.cacheRead)} · запись ${fmtTokens(cost.cacheCreate)}`
    : '—';

  return (
    <MobileSheet onClose={onClose} defaultHeight="half" title="Контекст и расход" ariaLabel="Контекст и расход сессии">
      <div style={{ display: 'flex', flexDirection: 'column', paddingBottom: SP.md }}>
        <div style={{
          display: 'flex', alignItems: 'center', gap: SP.lg,
          padding: `${SP.sm}px ${SP.lg}px`,
        }}>
          <UsageRing pct={estimate.pct} level={estimate.level} />
          <div style={{ display: 'flex', flexDirection: 'column', gap: SP.xs, minWidth: 0 }}>
            <span style={{ fontFamily: FONT.sans, fontSize: FS.sm, color: C.textSecondary }}>
              {tokensText}
            </span>
            {estimate.lastCompact?.post !== undefined && (
              <span style={{ fontFamily: FONT.sans, fontSize: FS.xs, color: C.textMuted }}>
                Последнее сжатие {estimate.lastCompact.pre !== undefined
                  ? `${fmtTokens(estimate.lastCompact.pre)} → ${fmtTokens(estimate.lastCompact.post)}`
                  : fmtTokens(estimate.lastCompact.post)}
              </span>
            )}
            {estimate.pruned && (
              <span style={{ fontFamily: FONT.sans, fontSize: FS.xs, color: C.textMuted }}>
                обрезка контекста {prunedSummaryText(estimate.pruned)}
              </span>
            )}
          </div>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', borderTop: `1px solid ${C.borderLight}`, paddingTop: SP.xs }}>
          <UsageRow label="Модель" value={modelValue} />
          <UsageRow label="Кэш" value={cacheValue} />
          {/* ДР-2 (К2): срок жизни чата и расход токенов — здесь, а не отдельными
              значками справа в шапке. Строки есть, только когда есть что сказать */}
          {expiryText && <UsageRow label="Срок чата" value={expiryText} />}
          {tokens > 0 && <UsageRow label="Токены чата" value={fmtTokens(tokens)} />}
          <UsageRow label="Стоимость чата" value={cost.cost > 0 ? fmtUsd(cost.cost) : '—'} />
          <UsageRow label="Ходов" value={String(cost.turns || cost.results)} />
          {/* Очередь (M2-B3): только у чатов на локальной модели (live.seen). Та же
              формула, что в поповере пилюли: живая очередь — «ждёт», иначе время
              ожидания последнего хода */}
          {live?.seen && (
            <UsageRow
              label={live.phase === 'queued' ? 'Ожидание' : 'Ждал в очереди'}
              value={live.phase === 'queued'
                ? (live.waitingTotal != null ? `ждёт · ${live.waitingTotal}-я в очереди` : 'ждёт')
                : localModelQueueText(live.lastTurn?.queueMsApprox ?? null)}
            />
          )}
        </div>
        {tokens > 0 && onOpenSpend && (
          <div style={{ padding: `${SP.xxs}px ${SP.lg}px 0` }}>
            <button
              type="button"
              onClick={onOpenSpend}
              data-usage-spend=""
              style={{
                display: 'flex', alignItems: 'center', minHeight: 40, width: '100%',
                padding: `0 ${SP.sm}px`, border: 'none', background: 'none', cursor: 'pointer',
                fontFamily: FONT.sans, fontSize: FS.base, fontWeight: 600, color: C.accent, textAlign: 'left',
              }}
            >
              Открыть аналитику токенов →
            </button>
          </div>
        )}
        {compactNote && (
          <div style={{
            margin: `${SP.sm}px ${SP.lg}px 0`, padding: `${SP.sm}px`, borderRadius: R.md,
            background: C.bgInset, fontFamily: FONT.sans, fontSize: FS.sm, color: C.textSecondary, lineHeight: 1.4,
          }}>
            {compactNote}
          </div>
        )}
        <div style={{ padding: `${SP.sm}px ${SP.lg}px 0` }}>
          <Button
            variant="secondary"
            size="lg"
            fullWidth
            disabled={compactDisabled}
            loading={isCompacting}
            onClick={doCompact}
            title={compactTitle}
            dataTestId="chat-usage-compact"
          >
            {isCompacting ? 'Сжимаю…' : 'Сжать контекст'}
          </Button>
        </div>
      </div>
    </MobileSheet>
  );
}
