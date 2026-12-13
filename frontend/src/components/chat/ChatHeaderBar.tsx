import { useState, useEffect, useRef, useMemo, Fragment, type ReactNode } from 'react';
import { Plus, Menu as MenuIcon, Tags, Layers, Bell, BellOff, History, Hourglass, ListChecks, Pencil, Pin, Columns3, Trash2, Eye, EyeOff, MoreHorizontal, Archive, ArchiveRestore, HardDrive, ChevronLeft, ChevronRight, ChevronDown, Sparkles, SlidersHorizontal, BookOpen, GitBranch, LayoutGrid, Lock, Unlock } from 'lucide-react';
import { OPEN_AI_EVENT } from '../../lib/ai/openAiEvent';
import type { Project, Session, Persona, ProjectTag, ProjectSubject, ChatItem } from '../../types';
import { api } from '../../lib/api';
import { chatFieldsErrorText } from '../../features/chat/api';
import { togglePinned } from '../../features/chat/pinToggle';
import { isArchivedChat } from '../../lib/chatFilters';
import { TagAssignMenu } from '../TagChip';
import { modelLabel, modelProvider, assistantName, useProviders } from '../../lib/models';
import { effortLabel } from '../../lib/effort';
import { ExpiryButton } from './ExpiryButton';
import { ExpiryPicker } from './ExpiryPicker';
import { DossierOptOutButton } from './DossierOptOutButton';
import { PrivateChatToggle } from './PrivateChatToggle';
import { NotifyButton } from './NotifyButton';
import { updateChatFields } from '../../lib/chatUpdate';
import { isNotifySupported, setChatNotifyEnabled, useChatNotifyOn } from '../../lib/notify';
import { onMessage } from '../../lib/signalr';
import { remapSessionAttachedPaths } from '../../hooks/useSession';
import { ChatVisibilityError } from '../../features/chat/api';
import { canShowPrivateChatToggle, isPrivateChatTo, PRIVATE_CHAT_NEEDS_EMPTY } from './PrivateChatToggle';
import { expiresAt, formatTimeLeft, formatExpiryDate } from '../../lib/expiry';
import { PersonaAvatar } from '../../components/personas/PersonaAvatar';
import { PersonaFace } from '../../features/personas/PersonaFace';
import { GroupParticipantsPopover } from '../../features/personas/GroupParticipantsPopover';
import { useTitleTone } from '../../lib/projectTone';
import { useWikiChatAvailable } from '../../hooks/useWikiChatAvailable';
import { useLocalModelLive, type LocalModelLiveState } from '../../features/localModel/useLocalModelLive';
import { useLocalModelAdmin } from '../../features/localModel/useLocalModelStats';
import { localModelTail, localModelQueueText, formatTps } from '../../features/localModel/localModelTail';
import { revealWorkspacePanel } from '../../lib/subsystems/registryCore';
import { LOCAL_MODEL_PANEL } from '../../features/localModel/manifest';
import { AGENT_COLORS, agentDotColor } from '../AgentSelector';
import { type RateWindow, type RatePillSegment, type RingPillCandidate, CTX_PILL_LABEL, RATE_COLORS, RING_WINDOWS, windowLabel, fmtReset, worstWindow, withAccountFallback, ratePillSegments, ratePillVisible, windowCandidates, ringPillHead, ringArcLength } from '../../lib/rateLimit';
import { useAccountUsage, accountSnapshotsFor } from '../../lib/accountUsage';
import { type ContextEstimate } from '../../lib/context';
import { prunedSummaryText } from '../../lib/contextPruned';
import { ContextThresholdsDialog } from '../ContextThresholdsDialog';
import { ICON_SIZE, ICON_STROKE } from '../ui/icons';
import { C, FONT, FS, R, SP, SHADOW, TB, CHAT_MAX_W, MODAL_W, GROUP_COLORS } from '../../lib/design';
import { useWindowWidth, MOBILE_MAX, TABLET_WIDE_MIN } from '../../lib/breakpoints';
import { Toolbar, ToolbarIconButton } from '../Toolbar';
import { ToolbarOverflowMenu, type OverflowItem } from '../ToolbarOverflowMenu';
import { MenuModeContext } from '../ui/Menu';
import { Badge, Button, CountBadge, Dot, IconButton, ChatTopicIcon, Modal, ModalActions, TextField, Menu, MenuItem, MenuSep, Tooltip } from '../ui';
import { PressableArea } from '../ui/PressableArea';
import { ChatPocket } from '../ChatPocket';
import { ChatUsageSheet } from './ChatUsageSheet';
import { openSpend } from '../../lib/spendContract';
import type { FeatureIndexFeature } from '../../types/featureIndex';
import { FeatureBackChip } from './FeatureBackChip';
import { clearFeatureLinkFocus, useFeatureLinkFocus } from '../../lib/featurePage';
import { TITLE_LINK_CLASS, type FeatureHeaderParts } from './feature/FeatureChatCard';
import { RENAME_FEATURE_UI, isSameRenamePair, requestFeatureChatRename, type FeatureChatRenameKey } from './feature/featureChatRename';
import { createTask, projectColor } from '../../lib/tasks';
import { showToast } from '../../lib/toast';
import { chatActionDeniedReason, isNotChatAuthorError } from '../../features/projects/members/participantGate';
import { readStoredUserId } from '../../lib/offline';
import { beginAiBusy, endAiBusy } from '../../lib/ai/busy';
import { useSlotItem } from '../../lib/subsystems/registry';
import type { ChatHeaderSummaryCtx, ChatHeaderMenuItemCtx, ChatHeaderBadgeCtx, ChatWikiMenuCtx } from '../../lib/subsystems/registryCore';
import type { ExtractedTaskCandidate } from '../../types';
import { ChatOriginBadge } from '../ChatOriginBadge';
import { CHAT_SWITCHER_MIN_W, ChatSwitcherTrigger } from '../../features/home/ChatSwitcherSheet';
import { TeamMechanicBadge } from '../../features/team/TeamMechanicBadge';
import type { TeamMechanicId } from '../../features/team/teamMechanics';
import { resolveChatOrigin } from '../../lib/chatOrigin';
import { projectDeviceBadge } from '../../lib/projectCapabilities';
import { type GlifGenStats, fmtCredits } from './glifStats';
import { useActionVisibility } from '../../hooks/useActionVisibility';
import { usePrefersReducedMotion } from '../../hooks/usePrefersReducedMotion';
import { usePromptCache, usePromptCacheItems } from '../../hooks/usePromptCache';
import { CacheDial, CacheDialPip, CacheSpokenText, cacheLeftText, cacheStaticLabel, dialFrac } from '../ui/CacheDial';
import { useLiveNow } from '../../hooks/useLiveNow';
import { liveState, type PromptCacheState } from '../../lib/promptCache';
import { useCacheWarnThresholds } from '../../lib/cacheWarnPrefs';
import { CacheWarnDialog } from './CacheWarnDialog';
import { useMediaQuery } from '../../hooks/useMediaQuery';
import { CHAT_ACTION_ORDER, CHAT_BADGE_ORDER, CHAT_BADGE_LABELS, HEADER_ACTIONS_HIDDEN_BY_DEFAULT, HEADER_COMPACT_HIDDEN_BY_DEFAULT, WALL_ACTIONS_HIDDEN_BY_DEFAULT, allowedChatActionKeys, createSubjectMoveGuard, type ChatActionKey, type ChatBadgeKey, type SubjectMoveBody } from '../../lib/chatActions';
import { SubjectPickMenu, subjectHint } from '../ChatSubjects';
import { ChatDeleteDialog } from './ChatDeleteDialog';
import { addEdits, createdSubjectOrThrow, replaceSubjectsSerial } from '../../lib/chatSubjects';
import { turnAlreadyEnded } from '../../lib/chatReducer';
import { plural } from '../../lib/plural';
import { chatFilterScope, leaveChatArchiveView } from '../../lib/chatFilters';

// Узкая шапка: < 340 CSS px «срок» уходит из ряда в меню «⋯», освобождая ~40 px
// контейнеру бейджей — пилюля Ctx на 320 встаёт целиком, а не срезается. Порог —
// matchMedia по ширине ОКНА, а не useIsMobile: мобильная раскладка начинается
// на MOBILE_MAX, а срез пилюли — уже на 340.
const NARROW_QUERY = '(max-width: 339px)';
// Меньше часа до конца срока — тревога: «срок» в «⋯» получает warning-цвет и точку
const ONE_HOUR_MS = 3600_000;
function useNarrowHeader(): boolean {
  return useMediaQuery(NARROW_QUERY);
}

// Аватар персоны в тулбарной шапке (слот идентичности) — он же входит в бюджет
// мета-строки ниже, поэтому держается здесь, а не как литерал в identity()
const PERSONA_AVATAR_TB = 28;
// Возврат R-Ф1 (Major 1): 40-px тач-цель слота идентичности создаётся паддингом
// кнопки с компенсирующим отрицательным маргином, а не размером аватара: визуальный
// аватар остаётся 28 px в обеих ширинах (тот же приём, что аватар 28 в кнопке с
// minHeight: 40). В ширину ряда идентичность берёт только свою видимую ширину.
const IDENTITY_TARGET_PAD = (TB.iconHitMobile - PERSONA_AVATAR_TB) / 2; // 6
// Зазор между тач-зоной «Назад» и зоной имени (дефект e20cf9d5): цель «Назад» заканчивается
// ровно на левом краю зоны имени, а тач-цель аватара выступает за него на IDENTITY_TARGET_PAD
// (отрицательный маргин, identity ниже) — без этого зазора цели пересекаются ровно на него.
// Зазор = величине выступа: цели стоят граница к границе, пересечение 0 px; ряд растёт ровно
// на зазор, бюджеты META_* и страж k6.6 не тронуты (мета-строка ограничена шириной самой
// зоны имени, а не соседями слева от неё).
const NAME_ZONE_GAP = IDENTITY_TARGET_PAD; // 6
// Зазор ряда titleContent (идентичность ↔ текстовый блок) — один в разметке и в бюджете
const TITLE_GAP = 9;
// Кромка-трекер фичи — нижние 2 px шапки (макет chat-header-2026-12/feature .v5-edge:
// position:absolute; inset:auto 0 0; pointer-events:none), а не строка в потоке: она стоит
// на нижней кромке последнего ряда шапки внутри её же высоты (дефект 04277468: отдельная
// строка под тулбаром делала блок 80.5/58 px вместо 76/56). Клик через неё не ловится.
const EDGE_ABS = { position: 'absolute' as const, left: 0, right: 0, bottom: 0, pointerEvents: 'none' as const };
// Аватар compact-стека группы (participantsStack): в отличие от персоны, аватары
// группы занимают ряд целиком (стек перекрывается) — он же входит в её бюджет
const GROUP_AVATAR_COMPACT = 24;
// Ширина, которую правый кластер оставляет мета-строке МОБИЛЬНОЙ шапки (≤ MOBILE_MAX):
// строка живёт внутри тач-зоны имени, т.е. ограничена её минимумом (CHAT_SWITCHER_MIN_W)
// за вычетом шеврона зоны и зазора: 96 − 4 − 16 = 76 px без слота идентичности,
// 39 px с персоной и 49 px с группой (см. META_COMPACT_W_PERSONA / _GROUP ниже). Это сходится
// с замером Веры на 360 (нулевая ширина индикатора при x=171.6): на мобиле мета-строка
// шире не бывает ни при каком составе шапки. Поэтому её состав там собирается по
// этому бюджету, а не по ширине окна: иначе несжимаемые подписи съедают всё и
// индикатор хода сжимается в нуль (дефект 7921835b).
// На узком планшете (MOBILE_MAX+1 – TABLET_WIDE_MIN−1) тач-зоны имени нет: там нет
// и «назад», поэтому имя — обычный flex:1 блок без ChatSwitcherTrigger (titleEl
// ниже), и строка получает фактическую ширину шапки. Бюджет тач-зоны её лишь ложно
// ограничивал: мета активного чата резалась на 800 при пустой половине экрана
// (возврат e9bfbccd).
export const META_COMPACT_W = CHAT_SWITCHER_MIN_W - SP.xs - ICON_SIZE.sm;
// Слот идентичности на мобиле (V5+, Д5; возврат R-Ф1):
//  • персона — визуальный аватар 28 + зазор: 40-px тач-цель — вне ширины ряда
//    (паддинг кнопки с отрицательным маргином, identity ниже). Прежний резерв по
//    тач-цели (49) оставлял строке 27 px — меньше несжимаемой формы индикатора
//    (37), и та выходила за ряд поверх Ctx и «Расхода» (тот же дефект 7921835b).
//  • группа — аватары в ряду: два 24-px со смещением −8 = 40 + зазор. Для группы
//    это нижняя оценка: реальный стек участников шире (плюс «+» управления) —
//    та же оговорка Р0, что раньше: значения это расчёт, живой замер за Верой.
//    Открытый случай (не эта доработка, о нём доложено Софье): в группе строка
//    остаётся 27 px при несжимаемой форме индикатора 37 — та же граница, что
//    Major 1 для персоны, но аватары группы визуальны и в ряд, и в цель сразу;
//    решения (компактнее стек или форма без слова) вне вердикта R-Ф1.
export const META_COMPACT_W_PERSONA = PERSONA_AVATAR_TB + TITLE_GAP; // 37
export const META_COMPACT_W_GROUP = GROUP_AVATAR_COMPACT * 2 - Math.round(GROUP_AVATAR_COMPACT / 3) + TITLE_GAP; // 49

// Оценка ширины текста: живую раскладку в тесте мерить нечем (layout в jsdom нет),
// поэтому состав мета-строки и форма статуса считаются приближением — 0.56 кегля
// на знак (по метру Веры: 11 px → ~6.2 px на знак). Живую видимость проверяет Вера.
// Экспортируется: целевой тест меряет той же оценкой, что и раскладка (к6.6)
export const textW = (s: string, fs: number): number => Math.ceil(s.length * fs * 0.56);
// Собственная ширина индикатора хода, кроме текста: точка + зазор до текста
// (те же значения, что в разметке ChatTurnStatus ниже)
export const TURN_DOT_W = 6;
export const TURN_TEXT_GAP = SP.xs + 2;

// Накопительная статистика стоимости/токенов по всем result-элементам ленты
export interface CostStats {
  cost: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheCreate: number;
  turns: number;
  results: number;
}

// Накопительная стоимость генераций fal.ai (фактически списанная, приходит с backend).
// byModel — разбивка по endpoint_id: число генераций и сумма.
export interface FalCostStats {
  total: number;
  count: number;
  byModel: Map<string, { count: number; cost: number }>;
}

// Баланс аккаунта CLI-провайдера (GET /api/providers/{key}/balance)
export interface ProviderBalance { available: boolean; currency: string; totalBalance: string }

const fmtUsd = (c: number) => '$' + (c < 0.01 ? c.toFixed(4) : c < 1 ? c.toFixed(3) : c.toFixed(2));
const fmtTokens = (n: number) =>
  n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n);

// Строка разбивки в выпадашке бейджа
const badgeRowStyle: React.CSSProperties = {
  display: 'flex', justifyContent: 'space-between', gap: 16,
  fontFamily: FONT.mono, fontSize: 12, color: C.textSecondary, padding: '2px 0',
};
const badgeTitleStyle: React.CSSProperties = {
  fontFamily: FONT.sans, fontSize: 13, fontWeight: 700, color: C.textHeading, marginBottom: 8,
};
function BadgeRow({ k, v }: { k: string; v: string }) {
  return <div style={badgeRowStyle}><span style={{ color: C.textMuted }}>{k}</span><span style={{ fontWeight: 600 }}>{v}</span></div>;
}
const badgeSectionStyle: React.CSSProperties = {
  fontFamily: FONT.sans, fontSize: 11, fontWeight: 700, color: C.textMuted,
  textTransform: 'uppercase', letterSpacing: 0.4, margin: '10px 0 4px',
};

// Строка-«метр» поповера кольцевой пилюли: пип кольца + метка + значение справа, под ними
// полоса и приглушённые подписи. Одна грамматика у контекста и у окон лимитов — строки
// поповера идут в порядке колец пилюли. pct undefined — полосы нет (нет оценки/утилизации)
const meterSubStyle: React.CSSProperties = { fontFamily: FONT.sans, fontSize: FS.xs, color: C.textMuted, lineHeight: 1.4 };
function MeterRow({ pip, label, value, valueColor, pct, fill, sub }: {
  pip?: ReactNode; label: ReactNode; value: ReactNode; valueColor: string;
  pct?: number; fill: string; sub?: ReactNode;
}) {
  return (
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: SP.xs + 2, padding: `${SP.xs}px 0` }}>
      <span style={{ display: 'flex', width: 12, height: 12, flexShrink: 0, marginTop: SP.xxs }}>{pip}</span>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: SP.sm }}>
          <span style={{ fontFamily: FONT.sans, fontSize: FS.base, color: C.textSecondary }}>{label}</span>
          <span style={{ fontFamily: FONT.mono, fontSize: FS.sm, fontWeight: 700, color: valueColor, whiteSpace: 'nowrap' }}>{value}</span>
        </div>
        {pct !== undefined && (
          <div style={{ height: 4, borderRadius: R.max, background: C.track, overflow: 'hidden', margin: `${SP.xs}px 0 ${SP.xxs}px` }}>
            <div style={{ width: `${Math.min(100, pct)}%`, height: '100%', background: fill }} />
          </div>
        )}
        {sub}
      </div>
    </div>
  );
}

// Строка одного окна лимита в выпадашке. pip — мини-иконка кольца этой строки;
// у окон без кольца — пустое место той же ширины
function RateRow({ w, pip }: { w: RateWindow; pip?: ReactNode }) {
  const c = RATE_COLORS[w.level];
  const reset = fmtReset(w.resetsAt);
  return (
    <MeterRow pip={pip} fill={c.fill} valueColor={c.text}
      label={<>{windowLabel(w.limitType)}{w.isUsingOverage ? ' · перерасход' : ''}</>}
      // Процента нет (событие хода без utilization) — не «0%», а «в пределах нормы», как на экране «Использование»
      value={w.stale ? '—' : w.hasUtil ? `${w.pct}%${w.isUsingOverage ? '+' : ''}` : 'в пределах нормы'}
      pct={!w.stale && w.hasUtil ? w.pct : undefined}
      sub={w.stale
        ? <div style={meterSubStyle}>данные устарели</div>
        : reset && <div style={meterSubStyle}>сброс {reset}</div>} />
  );
}

// Общая оболочка бейджа стоимости: пилюля с подписью + суммой и выпадающая разбивка по клику.
// tone окрашивает пилюлю при приближении к лимиту (warn/danger).
// ring — кольцевая пилюля (капсула высотой как соседние, иконка колец слева, поповер шире).
// wide — более широкий поповер на узких раскладках (мобил/планшет: для объединённого
// чипа с несколькими секциями — шире → меньше переносов → ниже по высоте, помещается на экран).
// isCompact — планшет (использует мобильную механику поповера wide).
function BadgeShell({ label, amount, title, tip, ariaLabel, isMobile, isCompact, tone, ring, wide, pulse, resetKey, onOpen, children }: {
  label?: string; amount: React.ReactNode; title: string; ariaLabel?: string; isMobile?: boolean; isCompact?: boolean;
  // Оформленная подсказка вместо нативного title (тот тогда не ставится — иначе две подсказки)
  tip?: React.ReactNode;
  tone?: 'warn' | 'danger'; ring?: boolean; wide?: boolean; pulse?: boolean;
  // Попап показывает данные конкретного чата — при смене чата закрываем
  resetKey?: string;
  // Задан — тап зовёт внешнее действие (мобильная шторка «Контекст и расход»)
  // вместо поповера; сам поповер в этом режиме не открывается
  onOpen?: () => void;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  // Сброс при смене чата: попап не переживает переключение сессии
  useEffect(() => { setOpen(false); }, [resetKey]);
  const toneBg = tone === 'danger' ? RATE_COLORS.danger.bg : tone === 'warn' ? RATE_COLORS.warn.bg : C.bgWhite;
  const toneBorder = tone === 'danger' ? RATE_COLORS.danger.border : tone === 'warn' ? RATE_COLORS.warn.border : C.border;
  // На планшете поповер следует той же мобильной геометрии — wide крепится fixed к краю
  // экрана, иначе absolute+right:0 уезжает влево за экран.
  const compact = isCompact || isMobile;
  const button = (
      <button
        type="button"
        onClick={() => { if (onOpen) onOpen(); else setOpen(o => !o); }}
        title={tip ? undefined : title}
        aria-label={ariaLabel}
        style={{
          display: 'flex', alignItems: 'center',
          gap: SP.xs,
          // Кольцевая — той же высоты, что соседние: вертикальный padding общий, высоту
          // задаёт строка текста (иконка её не раздувает, см. RingIcon); слева 2 — иконка
          // прижата к скруглению
          padding: ring ? '3px 9px 3px 2px' : '3px 9px',
          boxSizing: 'border-box',
          // Ч1 (гейт ui_probe 40): тач-цель чипа на мобиле — 40 по высоте: minHeight
          // достраивает цель, отрицательный маргин возвращает ряду фактическую высоту
          // (тот же приём, что у тач-зоны имени; визуал чипа не растёт)
          ...(isMobile ? { minHeight: TB.iconHitMobile, margin: '-7px 0' } : {}),
          background: toneBg, border: `1px solid ${toneBorder}`, borderRadius: ring ? R.max : R.lg,
          cursor: 'pointer', fontFamily: FONT.mono, fontSize: FS.sm, fontWeight: 700, color: C.accent,
          whiteSpace: 'nowrap',
        }}
      >
        {label && <span style={{ fontFamily: FONT.sans, fontSize: 10, fontWeight: 700, color: C.textMuted, textTransform: 'uppercase', letterSpacing: 0.3 }}>{label}</span>}
        {amount}
      </button>
  );
  return (
    // flex: inline-flex обёртка Tooltip в блочном div получала строку 27px и
    // поднимала пилюлю на 1.5px над соседними
    <div style={{ position: 'relative', flexShrink: 0, display: 'flex' }}>
      {/* Пилюли стоят у правой кромки шапки — плашка прижата к правому краю. Пока открыт
          поповер, подсказка про то же самое не нужна */}
      {tip ? <Tooltip content={tip} align="end" disabled={open}>{button}</Tooltip> : button}
      {/* Пульс-индикатор «на бегу» — сигнал активного workflow без отдельного чипа в ряду */}
      {pulse && <span style={{ position: 'absolute', top: -3, right: -3, width: 9, height: 9, borderRadius: '50%', background: C.accent, border: `2px solid ${C.bgPanel}`, animation: 'pulsedot 1.2s ease-in-out infinite', pointerEvents: 'none' }} />}
      {open && (
        <>
          <div onClick={() => setOpen(false)} style={{ position: 'fixed', inset: 0, zIndex: 40 }} />
          <div style={
            // Широкий мобильный поповер: absolute+right:0 привязан к правому краю чипа,
            // а чип не у края экрана (справа кнопки) → широкий блок уезжал влево за экран.
            // Крепим fixed к правому краю ВЬЮПОРТА под тулбаром — всегда на экране.
            wide && compact
              ? {
                  // На планшете шапка — десктопная (TB.heightDesktop), а на мобиле —
                  // мобильная. Используем высоту тулбара чата по факту, чтобы поповер не
                  // прилипал к неверной кромке после поворота экрана.
                  position: 'fixed', top: (isMobile ? TB.heightMobile : TB.heightDesktop) + 6, right: 8, zIndex: 41,
                  width: 'min(340px, calc(100vw - 16px))',
                  maxHeight: 'calc(100dvh - 130px)', overflowY: 'auto',
                  padding: '12px 14px',
                  background: C.bgWhite, border: `1px solid ${C.border}`, borderRadius: R.lg, boxShadow: SHADOW.dropdown,
                }
              : {
                  position: 'absolute', top: '100%', right: 0, marginTop: 6, zIndex: 41,
                  minWidth: compact ? 200 : ring ? 280 : 240,
                  maxWidth: 'calc(100vw - 24px)',
                  maxHeight: compact ? 'calc(100dvh - 130px)' : undefined,
                  overflowY: compact ? 'auto' : undefined,
                  padding: '12px 14px',
                  background: C.bgWhite, border: `1px solid ${C.border}`, borderRadius: R.lg, boxShadow: SHADOW.dropdown,
                }
          }>
            {children}
          </div>
        </>
      )}
    </div>
  );
}

// Есть ли что показывать в Claude-cost бейдже (стоимость или активный лимит)
function hasClaudeCostInfo(stats: CostStats, windows: RateWindow[]): boolean {
  return stats.cost > 0 || !!worstWindow(windows);
}

// Тело поповера стоимости Claude (лимиты подписки + свёрнутая разбивка токенов/ходов).
// Вынесено отдельно: секция поповера кольцевой пилюли. Оплата всегда подписочная:
// стоимость — справочный API-эквивалент, покрытый абонплатой.
function ClaudeCostPopoverBody({ stats, windows }: {
  stats: CostStats; windows: RateWindow[];
}) {
  const [costOpen, setCostOpen] = useState(false);
  const costBody = <>
    <div style={{ ...meterSubStyle, margin: `${SP.xxs}px 0 ${SP.xs}px` }}>
      Эквивалент на pay-as-you-go API. По подписке покрыто абонплатой — отдельно не списывается.
    </div>
    {stats.cost > 0 && <>
      <BadgeRow k="≈ Всего" v={fmtUsd(stats.cost)} />
      <BadgeRow k="Ходов" v={String(stats.turns || stats.results)} />
      <BadgeRow k="Входные токены" v={fmtTokens(stats.input)} />
      <BadgeRow k="Выходные токены" v={fmtTokens(stats.output)} />
      <BadgeRow k="Кэш (чтение)" v={fmtTokens(stats.cacheRead)} />
      <BadgeRow k="Кэш (запись)" v={fmtTokens(stats.cacheCreate)} />
    </>}
  </>;
  // Лимитов нет — расход и есть содержимое, без сворачивания
  if (windows.length === 0) {
    return <>
      <div style={badgeTitleStyle}>Claude · ≈ по API-тарифу</div>
      {costBody}
    </>;
  }
  return (
    <>
      {/* Порядок — как у колец на пилюле (5 часов → неделя → по моделям), а не по
          проценту: иначе строки попапа не совпадали бы с кольцами и прыгали местами.
          Первые RING_WINDOWS окон — с пипом своего кольца (mid, inner), остальные без */}
      {ratePillSegments(windows).map(s => windows.find(w => w.limitType === s.limitType)!)
        .map((w, i) => (
          <RateRow key={w.limitType} w={w}
            pip={i < RING_WINDOWS ? <RingPip slot={(i + 1) as 1 | 2} level={w.level} /> : undefined} />
        ))}
      {/* Расход по API-тарифу — справка, свёрнута одной строкой под лимитами; расхода нет — нет и строки */}
      {stats.cost > 0 && <button type="button" onClick={() => setCostOpen(o => !o)} aria-expanded={costOpen}
        style={{
          ...meterSubStyle, display: 'flex', alignItems: 'center', gap: SP.xs, width: '100%',
          marginTop: SP.xs, border: 'none', background: 'none', padding: 0, cursor: 'pointer',
        }}>
        <ChevronRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} style={{ transform: costOpen ? 'rotate(90deg)' : undefined, transition: 'transform 120ms' }} />
        ≈ по API-тарифу
        <span style={{ marginLeft: 'auto', fontFamily: FONT.mono }}>{fmtUsd(stats.cost)}</span>
      </button>}
      {costOpen && stats.cost > 0 && costBody}
    </>
  );
}

// === Кольцевая пилюля шапки (вариант C2) ===
// Спецификация — заметка «Шапка чата — пилюля «кольца» (C2), спецификация».
// Три кольца снаружи внутрь: контекст, 1-е окно, 2-е окно. Слоты не сдвигаются: нет
// окна — его кольца нет вовсе, нет оценки контекста — внешнее кольцо одной дорожкой,
// поэтому кольца не прыгают, когда появляется оценка.
interface RingSlot { pct: number | null; level: RateWindow['level'] }

// Радиусы колец (outer, mid, inner) в viewBox 20×20: полоса 2, зазор 1px, дырка Ø4
const RING_BOX = 20;
const RING_C = RING_BOX / 2;
const RING_GEOMETRY = [9, 6, 3].map(r => ({ r, L: 2 * Math.PI * r }));
const RING_STROKE = 2;

// Цвета — через style: C.* это var(--…), а в атрибутах stroke/fill CSS-переменные не резолвятся.
// round — скруглённые концы дуги; animate — дуга плавно дорастает до нового значения
function RingCircle({ r, stroke, dash, round, animate }: { r: number; stroke: string; dash?: string; round?: boolean; animate?: boolean }) {
  return (
    <circle cx={RING_C} cy={RING_C} r={r} fill="none" strokeWidth={RING_STROKE} strokeLinecap={round ? 'round' : 'butt'}
      strokeDasharray={dash} style={{ stroke, transition: animate ? 'stroke-dasharray 600ms cubic-bezier(.2,.8,.2,1)' : undefined }} />
  );
}

// Дуга со скруглёнными концами: каждый конец выступает на полтолщины, поэтому штрих
// короче на толщину — видимая длина остаётся ровно arc (и минимум 3px из ringArcLength)
const roundArcDash = (arc: number, L: number) => `${Math.max(arc - RING_STROKE, 0.01)} ${L}`;

const levelRank = (l: RateWindow['level']) => (l === 'danger' ? 2 : l === 'warn' ? 1 : 0);

// Иконка пилюли 20×20. slots — [outer, mid, inner]; undefined — слота нет (не рисуется),
// pct null — только дорожка. spinOuter — идёт сжатие: внешнее кольцо становится спиннером.
// forceReducedMotion — только для витрины (5.2r), в продукте решает настройка ОС.
// Обёртка нулевой высоты: иконка центрируется по строке текста, но высоту пилюли не
// задаёт — её задаёт текст, ровно как у соседних пилюль, и ряд стоит на одной высоте
function RingIcon({ slots, spinOuter, forceReducedMotion, resetKey }: {
  slots: [RingSlot, RingSlot | undefined, RingSlot | undefined]; spinOuter?: boolean; forceReducedMotion?: boolean;
  resetKey?: string;
}) {
  const reducedMotion = usePrefersReducedMotion() || !!forceReducedMotion;
  const outer = RING_GEOMETRY[0];
  // Толчок — только когда уровень вырос в ЭТОМ чате; смена чата лишь запоминает новый уровень
  const rank = Math.max(...slots.map(s => (s && s.pct !== null ? levelRank(s.level) : 0)));
  const prev = useRef({ rank, resetKey });
  const [bump, setBump] = useState(false);
  useEffect(() => {
    if (rank > prev.current.rank && resetKey === prev.current.resetKey && !reducedMotion) setBump(true);
    prev.current = { rank, resetKey };
  }, [rank, resetKey, reducedMotion]);
  return (
    <span style={{ display: 'flex', alignItems: 'center', width: RING_BOX, height: 0, flexShrink: 0 }}>
    <svg width={RING_BOX} height={RING_BOX} viewBox={`0 0 ${RING_BOX} ${RING_BOX}`} aria-hidden shapeRendering="geometricPrecision"
      onAnimationEnd={() => setBump(false)}
      style={{ flexShrink: 0, display: 'block', transformOrigin: 'center', animation: bump ? 'cc-ring-bump 500ms ease-out' : undefined }}>
      {/* Старт дуг сверху, по часовой */}
      <g transform={`rotate(-90 ${RING_C} ${RING_C})`}>
        {slots.map((s, i) => {
          if (!s || (i === 0 && spinOuter)) return null;
          const { r, L } = RING_GEOMETRY[i];
          const arc = ringArcLength(s.pct, L);
          return (
            <g key={i}>
              <RingCircle r={r} stroke={C.progressTrack} />
              {arc > 0 && <RingCircle r={r} stroke={RATE_COLORS[s.level].fill} dash={roundArcDash(arc, L)} round animate={!reducedMotion} />}
            </g>
          );
        })}
      </g>
      {spinOuter && (
        // Вращается только внешнее кольцо; при reduced-motion — неподвижная четверть
        // поверх пунктирной дорожки, чтобы «идёт работа» читалось и без анимации
        <g style={{ transformOrigin: `${RING_C}px ${RING_C}px`, animation: reducedMotion ? undefined : 'cc-spin 0.9s linear infinite' }}>
          <RingCircle r={outer.r} stroke={C.progressTrack} dash={reducedMotion ? '2 2' : undefined} />
          <RingCircle r={outer.r} stroke={C.accent} dash={roundArcDash(outer.L * 0.25, outer.L)} round />
        </g>
      )}
    </svg>
    </span>
  );
}

// Пип строки поповера — мини-копия иконки 12×12 (та же геометрия в масштабе 0.6): все три
// слота дорожками, слот этой строки залит целиком цветом уровня. Просто цветная точка не
// годится: все окна в норме дали бы одинаковые серые точки, а по месту в мини-иконке
// кольцо узнаётся всегда
function RingPip({ slot, level }: { slot: 0 | 1 | 2; level: RateWindow['level'] }) {
  return (
    <svg width={12} height={12} viewBox={`0 0 ${RING_BOX} ${RING_BOX}`} aria-hidden shapeRendering="geometricPrecision"
      style={{ flexShrink: 0, display: 'block' }}>
      {RING_GEOMETRY.map(({ r }, i) => (
        <RingCircle key={i} r={r} stroke={i === slot ? RATE_COLORS[level].fill : C.progressTrack} />
      ))}
    </svg>
  );
}

// Сторонний провайдер (DeepSeek/GLM): у него нет лимитов подписки Claude — вместо окон
// квота подписки или остаток средств с подсветкой при низком уровне; провайдер без цен
// и баланса — расход в токенах. Есть ли что показывать (активность или баланс):
function hasProviderCostInfo(stats: CostStats, balance: ProviderBalance | null): boolean {
  return stats.results > 0 || !!balance;
}

// Подсветка по балансу CLI-провайдера. Деньги (<$1 warn, <$0.2 danger) и квота
// подписки в процентах (currency='%', остаток; <10% warn, <3% danger) — разные шкалы.
function providerBalanceTone(balance: ProviderBalance | null): 'warn' | 'danger' | undefined {
  if (!balance) return undefined;
  const balNum = parseFloat(balance.totalBalance);
  if (isNaN(balNum)) return undefined;
  if (balance.currency === '%')
    return balNum < 3 ? 'danger' : balNum < 10 ? 'warn' : undefined;
  return balNum < 0.2 ? 'danger' : balNum < 1 ? 'warn' : undefined;
}

// Квоту подписки бэкенд отдаёт остатком окна, а шапка и раздел «Модели и расход» говорят
// языком расхода — переводим остаток в израсходованное (как в карточках квот).
function quotaUsedPct(balance: ProviderBalance | null): number | null {
  if (!balance) return null;
  const remaining = parseFloat(balance.totalBalance);
  if (isNaN(remaining)) return null;
  return Math.round(Math.min(100, Math.max(0, 100 - remaining)));
}

// Тело поповера статистики CLI-провайдера (стоимость/токены/ходы + баланс аккаунта).
// quotaPip — метка mid-кольца у строки квоты (у GLM квота занимает это кольцо).
function ProviderCostPopoverBody({ providerName, stats, balance, quotaPip }: {
  providerName: string; stats: CostStats; balance: ProviderBalance | null; quotaPip?: ReactNode;
}) {
  const tone = providerBalanceTone(balance);
  const hasCost = stats.cost > 0;
  const isQuota = balance?.currency === '%';
  const usedPct = isQuota ? quotaUsedPct(balance) : null;
  return (
    <>
      <div style={badgeTitleStyle}>{hasCost ? 'Стоимость' : 'Расход'} {providerName}</div>
      {stats.results > 0 && <>
        {hasCost && <BadgeRow k="Всего" v={fmtUsd(stats.cost)} />}
        <BadgeRow k="Ходов" v={String(stats.turns || stats.results)} />
        <BadgeRow k="Входные токены" v={fmtTokens(stats.input)} />
        <BadgeRow k="Выходные токены" v={fmtTokens(stats.output)} />
        <BadgeRow k="Кэш (чтение)" v={fmtTokens(stats.cacheRead)} />
      </>}
      {balance && (
        <>
          <div style={{ ...badgeSectionStyle, display: 'flex', alignItems: 'center', gap: SP.xs + 2 }}>
            {quotaPip}{isQuota ? 'Квота подписки' : 'Баланс аккаунта'}
          </div>
          <BadgeRow k={isQuota ? 'Израсходовано' : 'Остаток'}
            v={isQuota ? (usedPct !== null ? `${usedPct}%` : '—') : `${balance.totalBalance} ${balance.currency}`} />
          {tone && (
            <div style={{ fontFamily: FONT.sans, fontSize: 11, color: RATE_COLORS[tone].text, marginTop: 4, lineHeight: 1.4 }}>
              {isQuota
                ? (tone === 'danger' ? 'Квота почти исчерпана — дождитесь сброса окна.' : 'Квота на исходе.')
                : (tone === 'danger' ? 'Баланс почти исчерпан — пополните аккаунт.' : 'Баланс на исходе.')}
            </div>
          )}
        </>
      )}
      <div style={{ fontFamily: FONT.sans, fontSize: 10.5, color: C.textMuted, marginTop: 8, lineHeight: 1.4 }}>
        {hasCost
          ? `${providerName} работает по балансовой модели — стоимость списывается с аккаунта по факту.`
          : isQuota
            ? `${providerName} работает по подписке — показываем, сколько квоты израсходовано; расход в токенах для справки.`
            : `${providerName} не отдаёт цены через API — показываем расход в токенах. Квоты смотрите в кабинете провайдера.`}
      </div>
    </>
  );
}

// Значение квоты или баланса стороннего провайдера (для подсказки пилюли): квота
// подписки (GLM) — израсходованный процент, денежный баланс (DeepSeek) — остаток.
function providerPillLabel(balance: ProviderBalance | null): string {
  if (!balance) return '—';
  if (balance.currency === '%') {
    const used = quotaUsedPct(balance);
    return used !== null ? `${used}%` : '—';
  }
  return `${balance.totalBalance} ${balance.currency}`;
}

// Показывать ли контекст-пилюлю: в начале сессии (нет оценки и не свёрнут) — нет
function hasContextInfo(estimate: ContextEstimate): boolean {
  return estimate.pct !== undefined || estimate.fresh;
}

// Строка контекста в поповере кольцевой пилюли — такая же, как строки окон лимитов
// (внешнее кольцо → первая строка). Токены, модель и итоги сжатия — приглушёнными подписями.
function ContextRow({ estimate, assistantName = 'Ассистент' }: { estimate: ContextEstimate; assistantName?: string }) {
  const c = RATE_COLORS[estimate.level];
  const hasPct = estimate.pct !== undefined;
  return (
    <MeterRow pip={<RingPip slot={0} level={estimate.level} />} label="Контекст"
      fill={c.fill} valueColor={hasPct ? c.text : C.textMuted}
      value={hasPct ? `${estimate.pct}%` : estimate.fresh ? 'сжат' : '—'}
      pct={estimate.pct}
      sub={<>
        <div style={meterSubStyle}>
          {hasPct
            ? `${fmtTokens(estimate.tokens!)} из ${fmtTokens(estimate.window)}${estimate.model ? ` · ${modelLabel(estimate.model)}` : ''}`
            : estimate.fresh
              ? 'Точная оценка появится после следующего хода'
              : `${assistantName}: оценка появится после первого ответа`}
        </div>
        {estimate.lastCompact?.post !== undefined && (
          // Итог последнего сжатия — про объём ИСТОРИИ, а не про окно (системный промпт и
          // инструменты в это число не входят)
          <div style={meterSubStyle}>
            сжатие истории {estimate.lastCompact.pre !== undefined
              ? `${fmtTokens(estimate.lastCompact.pre)} → ${fmtTokens(estimate.lastCompact.post)}`
              : fmtTokens(estimate.lastCompact.post)}
          </div>
        )}
        {estimate.pruned && (
          // Итог обрезок прокси локальной модели за чат: каждый сдвиг отмечен карточкой в
          // ленте, здесь — сумма
          <div style={meterSubStyle}>обрезка контекста {prunedSummaryText(estimate.pruned)}</div>
        )}
      </>} />
  );
}

// Действия с контекстом — один ряд под чертой в конце поповера: «Сжать контекст» и «Пороги».
// Пояснение к сжатию — подсказкой кнопки, а не абзацем над ней.
function ContextActions({ estimate, isWaiting, isCompacting, canCompact, compactNote, onCompact, online, assistantName = 'Ассистент' }: {
  estimate: ContextEstimate; isWaiting: boolean; isCompacting: boolean;
  canCompact: boolean; compactNote?: string; onCompact: () => void; online: boolean;
  assistantName?: string;
}) {
  const [showThresholds, setShowThresholds] = useState(false);
  const hasPct = estimate.pct !== undefined;

  // Кнопка сжатия недоступна: ход идёт, компакт идёт, оценки нет, контекст только что сжат,
  // или сжимать ещё нечего (слишком мало ходов — CLI вернёт «not enough messages»)
  const compactDisabled = isWaiting || isCompacting || !hasPct || estimate.fresh || !canCompact || !online;
  const compactTitle = !canCompact && !isWaiting && !isCompacting
    ? 'Пока нечего сжимать — слишком мало сообщений'
    : isWaiting && !isCompacting ? 'Дождитесь завершения текущего хода'
    : `Заменит историю кратким пересказом. При заполнении ${assistantName} сожмёт сам`;

  return (
    <div style={{ marginTop: SP.sm, paddingTop: SP.sm, borderTop: `1px solid ${C.bgInset}` }}>
      {compactNote && (
        <div style={{ ...meterSubStyle, marginBottom: SP.sm, padding: `${SP.xs + 2}px ${SP.sm}px`, background: C.bgInset, borderRadius: R.md }}>
          {compactNote}
        </div>
      )}
      <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm }}>
        <Button variant="ghost" size="xs" disabled={compactDisabled} loading={isCompacting} onClick={onCompact} title={compactTitle}>
          {isCompacting ? 'Сжимаю…' : 'Сжать контекст'}
        </Button>
        <Button variant="ghost" size="xs" onClick={() => setShowThresholds(true)} style={{ marginLeft: 'auto' }}
          leftIcon={<SlidersHorizontal size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}>
          Пороги
        </Button>
      </div>
      {showThresholds && <ContextThresholdsDialog onClose={() => setShowThresholds(false)} />}
    </div>
  );
}

// Секция «Кэш промпта» в поповере кольцевой пилюли (шаг F-1b): после контекста и его
// действий, перед fal/glif — порядок секций по макету prompt-cache-dial-v1. Состояние
// берётся из хука usePromptCache, здесь только тексты и полоска. Секция монтируется,
// когда поповер открыт: остаток и статус пересчитываются на момент открытия (тик
// не перерисовывает всю пилюлю, F-1b-r), доля — готовая dialFrac, не свой счёт (F-1b-r).
// Личный порог «остывает» (F-3): здесь он нужен — статус пересчитывается на момент
// открытия поповера и на тике своих часов, по тому же личному порогу, что и на пилюле.
function PromptCacheSection({ state, isWaiting }: { state: PromptCacheState; isWaiting: boolean }) {
  const warn = useCacheWarnThresholds();
  const [showWarn, setShowWarn] = useState(false);
  // Те же часы, что у циферблата: пока поповер открыт, остаток живёт своей строкой,
  // не перерисовывая всю пилюлю (F-1b-r)
  const live = liveState(state, useLiveNow(state), warn);
  const st = isWaiting ? 'turn' : live.status;
  const ttlText = live.ttl === '1h' ? '1 час' : '5 минут';
  const frac = dialFrac(live);
  const val = st === 'turn' ? 'идёт ход' : st === 'cold' ? 'остыл' : cacheLeftText(live.remainingMs);
  const valColor = st === 'turn' ? C.textMuted : st === 'cold' ? C.dangerText : st === 'cooling' ? C.warningText : C.textSecondary;
  // Цена перезаписи кэша по фронту не известна (тарифов нет) — по предложению макета
  // без цены sub холодный сокращается до короткой фразы
  const sub = st === 'warm' ? `Срок ${ttlText}, каждый ход продлевает его заново.`
    : st === 'cooling' ? `Ответьте до ${new Date(live.expiresAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })} — иначе следующий ход перепишет кэш по полной цене записи.`
    : st === 'cold' ? 'Следующий ход перепишет кэш.'
    : 'Срок продлится, когда придёт ответ.';
  const miss = state.lastMiss
    ? `${state.lastMiss.label}${state.lastMiss.tokens ? ` · ${fmtTokens(state.lastMiss.tokens)} ток.` : ''}`
    : 'не было';
  return (
    <>
      <div style={badgeTitleStyle}>Кэш промпта</div>
      <MeterRow pip={<CacheDialPip state={state} isWaiting={isWaiting} warnThresholds={warn} />}
        label={st === 'cold' ? 'Состояние' : 'Осталось'}
        value={val} valueColor={valColor}
        pct={st === 'warm' || st === 'cooling' ? Math.round(frac * 100) : undefined}
        fill={st === 'warm' ? C.success : C.warning}
        sub={<div style={{ ...meterSubStyle, ...(st === 'cold' ? { color: C.dangerText } : {}) }}>{sub}</div>} />
      <BadgeRow k="В кэше" v={`${fmtTokens(live.readTokens)} токенов`} />
      <BadgeRow k="Срок кэша" v={ttlText} />
      <BadgeRow k="Последний промах" v={miss} />
      <div style={{ marginTop: SP.sm, display: 'flex', alignItems: 'center', gap: SP.sm, flexWrap: 'wrap' }}>
        <Button variant="ghost" size="xs" onClick={() => setShowWarn(true)} style={{ marginLeft: 'auto' }}
          leftIcon={<SlidersHorizontal size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}>
          Когда предупреждать об остывании
        </Button>
      </div>
      {showWarn && <CacheWarnDialog onClose={() => setShowWarn(false)} />}
    </>
  );
}

// Тело поповера трат fal.ai: остаток баланса (асинхронно) + траты чата + ссылка на статистику.
// Вынесено для переиспользования в отдельном FalCostBadge и в секции поповера кольцевой пилюли (мобила).
function FalPopoverBody({ stats }: { stats: FalCostStats }) {
  // undefined = грузится, null = недоступно, number = баланс
  const [balance, setBalance] = useState<number | null | undefined>(undefined);
  useEffect(() => {
    let cancelled = false;
    api.fal.account(7)
      .then(d => { if (!cancelled) setBalance(d.enabled ? (d.balance ?? null) : null); })
      .catch(() => { if (!cancelled) setBalance(null); });
    return () => { cancelled = true; };
  }, []);
  const lowBal = typeof balance === 'number' && balance < 5;
  const balanceText = balance === undefined ? '…' : typeof balance === 'number' ? fmtUsd(balance) : '—';
  // Разбивка по моделям одной inline-строкой: топ-2 + «+N в статистике»
  const entries = [...stats.byModel.entries()].sort((a, b) => b[1].cost - a[1].cost);
  const topModels = entries.slice(0, 2);
  const moreCount = entries.length - topModels.length;
  const inline = topModels
    .map(([ep, m]) => `${ep.split('/').pop()}${m.count > 1 ? ` ×${m.count}` : ''} ${fmtUsd(m.cost)}`)
    .join('  ·  ');
  return (
    <>
      {/* Герой — траты этого чата (за этим и кликнули) */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', fontFamily: FONT.sans, fontSize: 11, fontWeight: 700, color: C.textMuted, textTransform: 'uppercase', letterSpacing: 0.4 }}>
        <span>Траты fal.ai · этот чат</span>
        <span style={{ letterSpacing: 0 }}>{stats.count} ген.</span>
      </div>
      <div style={{ fontFamily: FONT.mono, fontSize: 22, fontWeight: 700, color: C.accent, margin: '2px 0 4px' }}>{fmtUsd(stats.total)}</div>
      {inline && (
        <div style={{ fontFamily: FONT.mono, fontSize: 11, color: C.textSecondary, marginBottom: 4, lineHeight: 1.4 }}>
          {inline}{moreCount > 0 ? `  ·  +${moreCount} в статистике` : ''}
        </div>
      )}
      {/* Баланс аккаунта — отдельной плашкой (другая сущность). Краснеет при низком остатке. */}
      <div style={{
        marginTop: 8, padding: '8px 10px', borderRadius: R.lg,
        background: lowBal ? C.warningBg : C.bgInset, border: lowBal ? `1px solid ${C.warning}` : 'none',
        display: 'flex', justifyContent: 'space-between', alignItems: 'baseline',
        fontFamily: FONT.sans, fontSize: 12, color: lowBal ? C.warningText : C.textSecondary,
      }}>
        <span>Счёт fal.ai <span style={{ fontFamily: FONT.mono, fontWeight: 700, color: lowBal ? C.warningText : C.accent }}>{balanceText}</span></span>
        <a href="https://fal.ai/dashboard/billing" target="_blank" rel="noopener noreferrer"
          style={{ color: C.accent, fontWeight: 600, textDecoration: 'none', flexShrink: 0, marginLeft: 8 }}>пополнить ↗</a>
      </div>
      <div style={{ marginTop: 10 }}>
        <button type="button" onClick={() => window.dispatchEvent(new Event('open-fal-stats'))}
          style={{ border: 'none', background: 'none', cursor: 'pointer', padding: 0, fontFamily: FONT.sans, fontSize: 12, fontWeight: 600, color: C.accent }}>
          Подробная статистика →
        </button>
      </div>
    </>
  );
}

// Бейдж трат на fal.ai (медиа). Отдельная от Claude цифра. Разбивка по моделям.
export function FalCostBadge({ stats, isCompact, resetKey }: { stats: FalCostStats; isCompact?: boolean; resetKey?: string }) {
  if (stats.total <= 0) return null;
  return (
    <BadgeShell label="fal.ai" amount={fmtUsd(stats.total)} isCompact={isCompact} resetKey={resetKey}
      title="Траты на fal.ai (медиа) — нажмите для разбивки">
      <FalPopoverBody stats={stats} />
    </BadgeShell>
  );
}

// Тело поповера генераций glif: разбивка по типам медиа + кредиты (когда billing доехал)
// + баланс аккаунта (асинхронно) + ссылка на статистику.
// Вынесено для переиспользования в отдельном GlifCostBadge и в секции поповера кольцевой пилюли (мобила).
function GlifPopoverBody({ stats }: { stats: GlifGenStats }) {
  // undefined = грузится, null = недоступно, number = баланс кредитов
  const [balance, setBalance] = useState<number | null | undefined>(undefined);
  useEffect(() => {
    let cancelled = false;
    api.glif.account()
      .then(d => { if (!cancelled) setBalance(d.enabled ? (d.balance ?? null) : null); })
      .catch(() => { if (!cancelled) setBalance(null); });
    return () => { cancelled = true; };
  }, []);
  const balanceText = balance === undefined ? '…' : typeof balance === 'number' ? fmtCredits(balance) : '—';
  // Разбивка по типам одной inline-строкой: топ-2 + «+N в статистике» (как у fal по моделям)
  const entries = [...stats.byType.entries()].sort((a, b) => b[1] - a[1]);
  const topTypes = entries.slice(0, 2);
  const moreCount = entries.length - topTypes.length;
  const inline = topTypes
    .map(([t, n]) => `${t}${n > 1 ? ` ×${n}` : ''}`)
    .join('  ·  ');
  return (
    <>
      {/* Герой — генерации этого чата (за этим и кликнули) */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', fontFamily: FONT.sans, fontSize: 11, fontWeight: 700, color: C.textMuted, textTransform: 'uppercase', letterSpacing: 0.4 }}>
        <span>Генерации glif · этот чат</span>
        {stats.hasCredits && <span style={{ letterSpacing: 0 }}>{fmtCredits(stats.credits)}</span>}
      </div>
      <div style={{ fontFamily: FONT.mono, fontSize: 22, fontWeight: 700, color: C.accent, margin: '2px 0 4px' }}>{stats.count} ген.</div>
      {inline && (
        <div style={{ fontFamily: FONT.mono, fontSize: 11, color: C.textSecondary, marginBottom: 4, lineHeight: 1.4 }}>
          {inline}{moreCount > 0 ? `  ·  +${moreCount} в статистике` : ''}
        </div>
      )}
      {/* Баланс аккаунта — отдельной плашкой (другая сущность), в кредитах */}
      <div style={{
        marginTop: 8, padding: '8px 10px', borderRadius: R.lg,
        background: C.bgInset,
        display: 'flex', justifyContent: 'space-between', alignItems: 'baseline',
        fontFamily: FONT.sans, fontSize: 12, color: C.textSecondary,
      }}>
        <span>Счёт glif <span style={{ fontFamily: FONT.mono, fontWeight: 700, color: C.accent }}>{balanceText}</span></span>
      </div>
      <div style={{ marginTop: 10 }}>
        <button type="button" onClick={() => window.dispatchEvent(new Event('open-fal-stats'))}
          style={{ border: 'none', background: 'none', cursor: 'pointer', padding: 0, fontFamily: FONT.sans, fontSize: 12, fontWeight: 600, color: C.accent }}>
          Подробная статистика →
        </button>
      </div>
    </>
  );
}

// Бейдж генераций glif (медиа). Пер-кредитной цены нет — значение это счётчик
// генераций (+ сумма кредитов, когда billing приехал). Разбивка по типам медиа.
export function GlifCostBadge({ stats, isCompact, resetKey }: { stats: GlifGenStats; isCompact?: boolean; resetKey?: string }) {
  if (stats.count <= 0) return null;
  const amount = `${stats.count} ген.` + (stats.hasCredits ? ` · ${fmtCredits(stats.credits)}` : '');
  return (
    <BadgeShell label="glif" amount={amount} isCompact={isCompact} resetKey={resetKey}
      title="Генерации glif (медиа) — нажмите для разбивки">
      <GlifPopoverBody stats={stats} />
    </BadgeShell>
  );
}

// Приоритет tone: danger важнее warn (для объединения подсветок контекста и стоимости)
function worseTone(a?: 'warn' | 'danger', b?: 'warn' | 'danger'): 'warn' | 'danger' | undefined {
  if (a === 'danger' || b === 'danger') return 'danger';
  if (a === 'warn' || b === 'warn') return 'warn';
  return undefined;
}

// Тело поповера «Локальная модель»: живой статус (генерация/очередь) + итог последнего
// хода. Показывается ПЕРВЫМ в поповере кольцевой пилюли (перед workflow/контекстом).
// live=null — чат не на локальной модели (раздел не рисуется).
function LocalModelPopoverBody({ live, isAdmin, sessionId }: {
  live: LocalModelLiveState; isAdmin: boolean; sessionId?: string;
}) {
  // Генерация: живая скорость (если идёт), иначе скорость последнего хода, иначе «—»
  const gen = (live.phase === 'generating' && live.genTps != null && live.genTps > 0)
    ? live.genTps
    : (live.lastTurn?.genTps != null && live.lastTurn.genTps > 0 ? live.lastTurn.genTps : null);
  const genText = gen != null ? formatTps(gen) : '—';

  // Чтение промпта: скорость prefill последнего хода
  const prefill = live.lastTurn?.prefillTps != null && live.lastTurn.prefillTps > 0 ? live.lastTurn.prefillTps : null;
  const prefillText = prefill != null ? formatTps(prefill) : '—';

  // Попадание в кэш: доля 0..1 → процент (без пробела: «37%», как в RateRow)
  const cache = live.lastTurn?.cacheHitPerc != null ? live.lastTurn.cacheHitPerc : null;
  const cacheText = cache != null ? `${Math.round(cache * 100)}%` : '—';

  // Ожидание: время в очереди (мс → сек); < 500 мс округляется к «≈ 1 с», не «≈ 0 с»
  const queueMs = live.lastTurn?.queueMsApprox ?? null;
  const queueText = localModelQueueText(queueMs);
  const queueLabel = live.phase === 'queued' ? 'Ожидание' : 'Ждал в очереди';

  // Атрибуция (ADR-029): разрез «основной ход / субагенты / компакция» по подсказочным
  // заголовкам. Строки видны, когда в ходе были сабагенты или компакция; обычный ход
  // (только main) их не показывает, чтобы не засорять поповер.
  const lt = live.lastTurn;
  const subN = lt?.subagentRequests ?? 0;
  const compN = lt?.compactionRequests ?? 0;
  const hasBreakdown = lt != null && (subN > 0 || compN > 0 || lt.compactionKind != null);
  const breakdownText = lt
    ? `${lt.mainRequests ?? 0} ход · ${subN} сабаг. · ${compN} компакт.`
    : '';
  const agentTypesText = lt?.agentTypes && lt.agentTypes.length > 0 ? lt.agentTypes.join(', ') : '';

  // Утечки вызова инструмента в текст (vLLM qwen3_coder): одна строка, только когда в ходе
  // были (иначе поповер засоряется). «целиком» — вызов ушёл текстом (tool_use не было),
  // «хвост» — хвост после успешного tool_use (параметр мог потеряться).
  const leakWhole = lt?.toolCallLeakWholeCall ?? 0;
  const leakTail = lt?.toolCallLeakTail ?? 0;
  const leakText = leakWhole > 0 || leakTail > 0
    ? `${leakWhole} целиком · ${leakTail} хвост`
    : '';

  return (
    <>
      <div style={badgeTitleStyle}>Локальная модель</div>
      <BadgeRow k="Генерация" v={genText} />
      <BadgeRow k="Чтение промпта" v={prefillText} />
      <BadgeRow k="Попадание в кэш" v={cacheText} />
      <BadgeRow k={queueLabel} v={queueText} />
      {hasBreakdown && <BadgeRow k="Состав хода" v={breakdownText} />}
      {hasBreakdown && agentTypesText !== '' && <BadgeRow k="Сабагенты" v={agentTypesText} />}
      {leakText !== '' && <BadgeRow k="Утечки вызова" v={leakText} />}
      {isAdmin && (
        <button
          type="button"
          onClick={() => revealWorkspacePanel(LOCAL_MODEL_PANEL, undefined, { sessionId })}
          style={{
            fontFamily: FONT.sans, fontSize: 12, color: C.accent, background: 'none',
            border: 'none', padding: '4px 0', cursor: 'pointer', fontWeight: 600,
          }}
        >
          Открыть панель модели →
        </button>
      )}
    </>
  );
}

// Кольцевая пилюля шапки — одна на все раскладки (вариант C2): иконка из трёх колец
// (контекст, 1-е и 2-е окно) и текст ОДНОГО худшего показателя («5ч 81%», «Ctx 92%»),
// без счётчика «+N». Все окна, контекст и стоимость — в одном поповере.
// Провайдер: Claude → лимиты подписки; CLI (DeepSeek/GLM) → квота или баланс.
// На мобиле/планшете (isCompact) в неё же втянуты прогресс workflow и секции fal/glif,
// на десктопе они — отдельные бейджи.
export function RingPillBadge(props: {
  // контекст
  estimate: ContextEstimate; isWaiting: boolean; isCompacting: boolean;
  canCompact: boolean; compactNote?: string; onCompact: () => void; online: boolean; assistantName: string;
  // стоимость
  isCliProvider: boolean; providerName: string; cost: CostStats; falCost: FalCostStats; glifCost: GlifGenStats;
  balance: ProviderBalance | null;
  windows: RateWindow[];
  // workflow (только мобила/планшет): прогресс фаз втягивается в эту же пилюлю
  activeWorkflow?: { phasesDone: number; phasesTotal: number };
  isMobile?: boolean;
  // Узкая раскладка (мобила или планшет): широкий поповер, workflow и fal/glif внутри
  isCompact?: boolean;
  // Сброс поповера при смене чата
  resetKey?: string;
  // Лента чата для индикатора кэша промпта (F-1b): состояние считает хук usePromptCache
  items?: ChatItem[];
  // Только витрина: показать состояние 5.2r без смены настройки ОС
  forceReducedMotion?: boolean;
  // id чата: для живых данных локальной модели (хвост + поповер «Локальная модель»)
  sessionId?: string;
  // Только витрина: форсировать состояние локальной модели (обходит хук)
  forceLocalModel?: LocalModelLiveState;
  // Мобильная шапка Ч1: тап открывает шторку «Контекст и расход» вместо поповера
  onOpen?: () => void;
}) {
  const {
    estimate, isCompacting, isCliProvider, providerName, cost, falCost, glifCost, balance, windows, isMobile, isCompact,
  } = props;
  const activeWorkflow = isCompact ? props.activeWorkflow : undefined;
  const wfActive = !!activeWorkflow;

  // Кэш промпта (F-1b): состояние — целиком из хука F-1a, здесь ничего не пересчитывается.
  // Во время хода лента заморожена: якорь двигает только result. До первого result'а с
  // данными кэша state=null — циферблата и разделителя нет вовсе.
  // Личный порог «остывает» (F-3): сидируется App.tsx из /auth/me; не настроен — дефолты
  // индикатора. Стор подписочный — поздний засев сам обновит циферблат.
  const warn = useCacheWarnThresholds();
  const cache = usePromptCache(usePromptCacheItems(props.items, props.isWaiting), warn);

  // Живые данные локальной модели: хвост + поповер «Локальная модель». Хуки — до раннего
  // return (правило хуков). live=null — чат не на локальной модели (событий нет). Хвост —
  // только на десктопе (мобильный вариант А — шаг 22) и при включённом флаге.
  const hookLive = useLocalModelLive(props.sessionId ?? null);
  // Витрина: форсированное состояние обходит хук (в витрине нет живых событий)
  const live = props.forceLocalModel ?? hookLive;
  const isAdmin = useLocalModelAdmin();
  // Десктоп: хвост добавляется к лицу через « · »; мобила (вариант А): лицо
  // ЗАМЕНЯЕТСЯ компактным словом состояния (≤ 7 знаков), тревога контекста побеждает.
  const lmTail = !isMobile ? localModelTail(live) : null;
  const lmTailCompact = isMobile ? localModelTail(live, true) : null;
  // Мобила: лицо заменяется словом состояния, только пока контекст в норме (не тревога)
  const lmMobileFace = lmTailCompact != null && estimate.level === 'normal' ? lmTailCompact : null;
  // Раздел «Локальная модель» в поповере: живые данные есть и флаг включён
  const lmActive = live != null;
  // Что «озвучивается» в aria-label: на десктопе — хвост, на мобиле — слово-лицо
  // (только когда оно реально заменит лицо, т.е. контекст в норме). Нет активного
  // состояния — null (строку в aria-label не добавляем).
  const lmSpoken = isMobile ? lmMobileFace?.text : lmTail?.text;

  // Что доступно к показу в каждой секции
  const showCtx = hasContextInfo(estimate);
  const showCost = isCliProvider
    ? hasProviderCostInfo(cost, balance)
    : hasClaudeCostInfo(cost, windows);
  const hasFal = !!isCompact && !isCliProvider && falCost.total > 0;
  const hasGlif = !!isCompact && !isCliProvider && glifCost.count > 0;
  // Совсем нечего показывать — прячем пилюлю (но активный workflow или локальная модель
  // держат её на экране)
  if (!showCtx && !showCost && !hasFal && !hasGlif && !wfActive && !lmActive) return null;

  // Квота подписки (GLM) — процентом в mid-кольце; денежный баланс (DeepSeek) процента
  // не имеет и кольца не получает, но в тревожном тоне выходит текстом на пилюлю
  const provTone = isCliProvider ? providerBalanceTone(balance) : undefined;
  const provLevel: RateWindow['level'] = provTone ?? 'normal';
  const isQuota = isCliProvider && balance?.currency === '%';
  const quotaPct = isQuota ? quotaUsedPct(balance) : null;

  const segs = isCliProvider ? [] : ratePillVisible(windows, RING_WINDOWS).segments;
  const slot = (s?: RatePillSegment): RingSlot | undefined => s && { pct: s.pct, level: s.level };
  const slots: [RingSlot, RingSlot | undefined, RingSlot | undefined] = [
    { pct: showCtx ? estimate.pct ?? null : null, level: estimate.level },
    isCliProvider ? (isQuota ? { pct: quotaPct, level: provLevel } : undefined) : slot(segs[0]),
    isCliProvider ? undefined : slot(segs[1]),
  ];

  // Кандидаты на текст — контекст и ВСЕ окна (в том числе вне колец) либо квота/баланс провайдера
  const others: RingPillCandidate[] = !isCliProvider
    ? windowCandidates(windows)
    : isQuota
      ? (quotaPct !== null ? [{ label: providerName, text: `${quotaPct}%`, pct: quotaPct, level: provLevel }] : [])
      : (provTone && balance ? [{ label: '', text: `${balance.totalBalance} ${balance.currency}`, pct: null, level: provTone }] : []);
  // Денежный баланс в норме выходит на пилюлю, только пока оценки контекста нет (5.8b):
  // иначе в начале сессии DeepSeek на пилюле стояло бы «—»
  const idle: RingPillCandidate | undefined = isCliProvider && !isQuota && balance && !provTone
    ? { label: '', text: `${balance.totalBalance} ${balance.currency}`, pct: null, level: 'normal' }
    : undefined;
  const head = ringPillHead(showCtx ? estimate : null, others, showCtx ? undefined : idle);

  // Подсветка пилюли — худшая из контекста и ВСЕХ окон (или провайдера)
  const ctxTone = estimate.level !== 'normal' ? estimate.level : undefined;
  const worst = worstWindow(windows);
  const costTone = isCliProvider
    ? provTone
    : (worst && worst.level !== 'normal' ? worst.level : undefined);
  const tone = worseTone(ctxTone, costTone);

  const labelStyle: React.CSSProperties = { color: C.textMuted, fontWeight: 600 };
  // М-5 (мобил, дефект cbd15e75): подпись «Ctx» с лица пилюли убрана — на 360 пилюля
  // не помещалась в контейнер бейджей (обёртка flexShrink: 0), её обрезали слева, центр
  // тапа попадал в обрезанную часть и уходил в зону «Соседние чаты» вместо панели
  // «Контекст и расход». Кольцо и процент остаются; полная подпись — в aria-label и
  // поповере. Десктоп/планшет — лицо без изменений (критерий c4). Подписи окон и
  // провайдера («5ч», «GLM») не трогаем — решение касалось именно «Ctx». Метка берётся
  // из константы CTX_PILL_LABEL (минор R-М5): при переименовании метки в rateLimit.ts
  // мобильный guard следует за константой, а не за устаревшим литералом.
  const showCtxLabel = !isMobile;
  // Структурный признак подписи контекста (минор R-Z3 M1, уточнён R-Z3х, пункт 1):
  // «это контекст» — свойство кандидата от ringPillHead (RingPillHead.ctx), а не
  // вычисление по списку others. Маркер data-pill-label="ctx" ставится только подписи
  // контекста: новый источник подписей в others маркер автоматически не получает.
  // Мобильный тест ищет на лице отсутствие data-pill-label="ctx", а не font-weight.
  const face: ReactNode = wfActive ? (
    <span style={{ color: C.accent }}>
      WF{activeWorkflow!.phasesTotal > 0 ? ` ${activeWorkflow!.phasesDone}/${activeWorkflow!.phasesTotal}` : ''}
    </span>
  ) : isCompacting ? (
    // Идёт сжатие — пользователь ждёт именно контекст, он перебивает худшее окно
    showCtxLabel
      ? <><span style={labelStyle} data-pill-label="ctx">{CTX_PILL_LABEL}</span> <span style={{ color: C.accent }}>…</span></>
      : <span style={{ color: C.accent }}>…</span>
  ) : !head ? (
    <span style={{ color: C.textMuted }}>—</span>
  ) : head.kind === 'fresh' ? (
    // lineHeight 1: ✦ берётся из запасного шрифта с более высокой строкой и раздувал
    // пилюлю на 1px — высоту пилюли задаёт строка основного шрифта
    showCtxLabel
      ? <><span style={labelStyle} data-pill-label="ctx">{CTX_PILL_LABEL}</span> <span style={{ color: C.accent, lineHeight: 1 }}>✦</span></>
      : <span style={{ color: C.accent, lineHeight: 1 }}>✦</span>
  ) : head.kind === 'calm' ? (
    <span style={{ color: C.textSecondary }}>в норме</span>
  ) : head.kind === 'unknown' ? (
    <span style={{ color: C.textMuted }}>—</span>
  ) : (
    <>
      {head.label && (showCtxLabel || head.label !== CTX_PILL_LABEL) && <><span style={labelStyle} data-pill-label={head.ctx ? 'ctx' : undefined}>{head.label}</span>{' '}</>}
      <span style={{ color: head.level === 'normal' ? C.textSecondary : RATE_COLORS[head.level].text }}>{head.text}</span>
    </>
  );

  // Подсказка и aria-label — всё полными подписями, доступно без клика. У строк, за
  // которыми стоит кольцо, — пип этого кольца (как в поповере): так видно, что есть что.
  // Строка кэша — с мини-циферблатом вместо кольца (dial).
  const parts: { text: string; pip?: { slot: 0 | 1 | 2; level: RateWindow['level'] }; dial?: boolean }[] = [];
  if (wfActive) parts.push({ text: `Workflow ${activeWorkflow!.phasesTotal > 0 ? `${activeWorkflow!.phasesDone}/${activeWorkflow!.phasesTotal}` : 'идёт'}` });
  const ctxPip = { slot: 0 as const, level: estimate.level };
  if (isCompacting) parts.push({ text: 'Контекст: идёт сжатие', pip: ctxPip });
  else if (showCtx) parts.push({ text: estimate.pct !== undefined ? `Контекст ${estimate.pct}%` : 'Контекст сжат', pip: ctxPip });
  // Локальная модель: живой хвост (десктоп) или слово-лицо (мобила) — озвучиваем,
  // чтобы на мобиле скринридер не читал только «Ctx 61k», а и состояние модели.
  // Нет активного состояния (idle без скорости / не локальный чат) — строки нет.
  if (lmActive && lmSpoken) parts.push({ text: `Локальная модель: ${lmSpoken}` });
  if (isCliProvider) {
    if (balance) parts.push({
      text: `${providerName}: ${isQuota ? 'израсходовано' : 'остаток'} ${providerPillLabel(balance)}`,
      pip: isQuota ? { slot: 1, level: provLevel } : undefined,
    });
  } else {
    parts.push(...ratePillSegments(windows).map((s, i) => ({
      text: `${windowLabel(s.limitType)} ${s.text}${s.stale ? ' (данные устарели)' : ''}`,
      pip: i < RING_WINDOWS ? { slot: (i + 1) as 1 | 2, level: s.level } : undefined,
    })));
  }
  // Тон пилюли кэш не перекрашивает — у циферблата свой цвет, строка только в подсказке.
  if (cache) parts.push({ text: cacheStaticLabel(props.isWaiting), dial: true });
  const title = (parts.length > 0 ? parts.map(p => p.text).join(' · ') : 'Контекст и расход сессии') + ' — нажмите для деталей';
  const tip = (
    <div style={{ display: 'flex', flexDirection: 'column', gap: SP.xxs + 1 }}>
      {parts.length > 0 ? parts.map(p => (
        <div key={p.text} style={{ display: 'flex', alignItems: 'center', gap: SP.xs + 2 }}>
          {/* Строки без кольца — с пустым местом под пип, чтобы текст шёл одной колонкой */}
          {p.dial && cache ? <CacheDialPip state={cache} isWaiting={props.isWaiting} warnThresholds={warn} />
            : p.pip ? <RingPip slot={p.pip.slot} level={p.pip.level} /> : <span style={{ width: 12, flexShrink: 0 }} />}
          {/* Строка кэша — с живыми минутами на часах самой подсказки: тик циферблата
              не должен перерисовывать всю пилюлю (F-1b-r) */}
          {p.dial && cache ? <CacheSpokenText state={cache} isWaiting={props.isWaiting} warnThresholds={warn} /> : <span>{p.text}</span>}
        </div>
      )) : <div>Контекст и расход сессии</div>}
      <div style={{ color: C.textMuted, fontSize: FS.xs }}>Нажмите для деталей</div>
    </div>
  );

  const sectionDivider: React.CSSProperties = {
    marginTop: SP.md, paddingTop: SP.md, borderTop: `1px solid ${C.bgInset}`,
  };

  return (
    <BadgeShell
      ring
      amount={<>
        <RingIcon slots={slots} spinOuter={isCompacting} forceReducedMotion={props.forceReducedMotion} resetKey={props.resetKey} />
        <span>
          {lmMobileFace ? (
            // Мобила, вариант А: лицо заменено компактным словом состояния (≤ 7 знаков)
            <span style={{ color: lmMobileFace.tone === 'warn' ? C.warningText : C.textSecondary, fontWeight: 700 }}>
              {lmMobileFace.text}
            </span>
          ) : (
            <>
              {face}
              {lmTail && (
                <span style={{ color: lmTail.tone === 'warn' ? C.warningText : lmTail.tone === 'dim' ? C.textMuted : C.textSecondary, fontWeight: 400 }}>
                  {' '}· {lmTail.text}
                </span>
              )}
            </>
          )}
        </span>
        {/* Циферблат кэша — справа от лица, через разделитель; сам по себе не кнопка,
            цель клика — вся пилюля (F-1b). Только  (дефект QA) */}
        {cache && <CacheDial state={cache} isWaiting={props.isWaiting} isMobile={isMobile} warnThresholds={warn} />}
      </>}
      isMobile={isMobile}
      isCompact={isCompact}
      tone={tone}
      wide={isCompact}
      pulse={wfActive}
      resetKey={props.resetKey}
      onOpen={props.onOpen}
      title={title}
      tip={tip}
      ariaLabel={title}
    >
      {lmActive && (
        <div>
          <LocalModelPopoverBody live={live!} isAdmin={isAdmin} sessionId={props.sessionId} />
        </div>
      )}
      {wfActive && (
        <div style={lmActive ? sectionDivider : undefined}>
          <div style={badgeTitleStyle}>Workflow</div>
          <BadgeRow k="Фаза" v={activeWorkflow!.phasesTotal > 0 ? `${activeWorkflow!.phasesDone}/${activeWorkflow!.phasesTotal}` : 'идёт'} />
        </div>
      )}
      {/* Строки идут в порядке колец пилюли: контекст (внешнее) → окна лимитов. У Claude с
          лимитами это один список без заголовков секций; у CLI-провайдера ниже идёт своя
          секция расхода. Контекст — ContextRow (кольцо Ctx со slot 0),
          индикатор локальной модели (LocalModelPopoverBody) — отдельной секцией выше */}
      {(showCtx || (showCost && !isCliProvider && windows.length > 0)) && (
        <div style={wfActive ? sectionDivider : undefined}>
          {showCtx && <ContextRow estimate={estimate} assistantName={props.assistantName} />}
          {showCost && !isCliProvider && windows.length > 0 && <ClaudeCostPopoverBody stats={cost} windows={windows} />}
        </div>
      )}
      {showCost && (isCliProvider || windows.length === 0) && (
        <div style={(wfActive || showCtx) ? sectionDivider : undefined}>
          {isCliProvider
            ? <ProviderCostPopoverBody providerName={providerName} stats={cost} balance={balance}
                quotaPip={isQuota ? <RingPip slot={1} level={provLevel} /> : undefined} />
            : <ClaudeCostPopoverBody stats={cost} windows={windows} />}
        </div>
      )}
      {showCtx && <ContextActions {...props} />}
      {/* Секция «Кэш промпта» показывается всегда, когда с бэка пришли данные кэша (с кнопкой порогов) */}
      {cache && (
        <div style={(lmActive || wfActive || showCtx || showCost) ? sectionDivider : undefined}>
          <PromptCacheSection state={cache} isWaiting={props.isWaiting} />
        </div>
      )}
      {hasFal && (
        <div style={sectionDivider}>
          <FalPopoverBody stats={falCost} />
        </div>
      )}
      {hasGlif && (
        <div style={sectionDivider}>
          <GlifPopoverBody stats={glifCost} />
        </div>
      )}
    </BadgeShell>
  );
}

// Данные левого кармана (Ф5) для мобильной шапки: вызывающий экран отдаёт уже
// загруженные списки и переходы, своего кэша и запросов шапка не заводит.
// Не задано — названия-кармана в шапке нет (чат без владельца списка, стена).
export interface ChatPocketData {
  projectName: string;
  projectId: string;
  sessions: Session[];
  features?: FeatureIndexFeature[];
  onSelectChat: (chat: Session) => void;
  onNewChat?: () => void;
  onAllChats?: () => void;
}

interface ChatHeaderBarProps {
  session: Session;
  project?: Project;
  // Есть ли в чате переписка (из ленты) — показ кнопок «Итог сессии»/«Задачи из чата»
  hasMessages: boolean;
  online: boolean;
  cost: CostStats;
  falCost: FalCostStats;
  glifCost: GlifGenStats;
  rateWindows: RateWindow[];
  isMobile?: boolean;
  onBack?: () => void;
  activeWorkflow?: { phasesDone: number; phasesTotal: number };
  // Последняя запущенная в чате механика «Обсудить с командой» — компактный бейдж в шапке
  lastMechanic?: TeamMechanicId | null;
  onOpenSidebar?: () => void;
  ctxEstimate: ContextEstimate;
  isWaiting: boolean;
  // Лента чата для индикатора кэша промпта (F-1b): без неё циферблата просто нет
  items?: ChatItem[];
  isCompacting: boolean;
  canCompact: boolean;
  compactNote?: string;
  onCompact: () => void;
  // Персона чата — в шапке только её аватар: имя, роль и зона читаются в карточке
  // по нажатию (V5+), в строке шапки не занимают места
  persona?: Persona | null;
  /** Не используется с V5+: зона персоны — в её карточке, не в шапке */
  personaZoneName?: string | null;
  // .md-агент чата (когда персоны нет) — компактная точка + имя в подзаголовке
  agent?: { name: string; color?: string } | null;
  // Участники группового чата (2-8): стек аватаров вместо одиночного блока персоны;
  // активный спикер (= persona) — с цветным кольцом
  participants?: Persona[] | null;
  // Состав группы изменён через поповер участников — родитель обновляет session
  onSessionUpdated?: (s: Session) => void;
  // Карта переноса вложений (S2d-6b-4F3): тумблер приватности сообщает, какие пути бэк
  // перенёс в private/… — родитель переписывает ими черновик композера
  onAttachmentMoves?: (moves: Record<string, string>) => void;
  // «На стену» — набор стены живёт в воркспейсе; не задан — действия нет
  onAddToWall?: () => void;
  // Чат удалён из шапки: уйти из него и обновить список должен владелец экрана.
  // Не задан — действия «Удалить» в шапке нет вовсе
  onChatDeleted?: (sessionId: string) => void;
  // Ответ replace реестра тем (M2-B3д-4, блокер К3): владелец (ChatPanel) вносит его
  // в prop проекта, чтобы реестр у других входов (список, сегмент) не отстаёт и
  // следующий PUT не перестраивал серверный реестр без ранее созданных тем.
  // Не задан — prop остаётся как есть; базой PUT всё равно служит локальный реестр
  onSubjectsChanged?: (fresh: ProjectSubject[]) => void;
  // Шапка живёт в собственном острове (Islands): фон и нижнюю границу даёт
  // карточка-остров, тулбар рисуется прозрачным и без borderBottom
  island?: boolean;
  // Узкая колонка «Стены»: прячем кнопку настроек чата (её диалог шире колонки)
  compact?: boolean;
  // Полоса контекста чата (фича chat-context): отдельная строка ПОД заголовком —
  // и в hero-шапке, и в тулбарной. Не задана — шапка ровно такая, как была
  contextBar?: ReactNode;
  // Фича этого чата — часть шапки (Ф2, макет chat-header-2026-12/feature Д4–Д6): четыре
  // части от FeatureChatCard. titleFeature — заголовок ключевого чата становится именем
  // фичи-ссылкой (цвет — проект фичи, Д6); metaLink — тихая ссылка на фичу в ordinary-мете
  // для чата шага/исполнителя + переключатель «1/N ›»; edge — нижние 2 px шапки на всю
  // ширину колонки: абсолютная полоса на нижней кромке последнего ряда шапки (заменяет
  // линию «при прокрутке»; не отдельная строка — высота шапки от неё не растёт);
  // alarm — кнопка тревоги первой в правом кластере (только 1280).
  // Контракт «задано» = «у чата есть фича»: НЕ задано (undefined/null) — шапка ровно как без
  // фичи (решает FeatureChatCard: у чата без фичи он зовёт children(null)).
  feature?: FeatureHeaderParts | null;
  // П3д (Major 3): на мобиле под шапкой рисуется строка фичи (FeatureChatStrip) —
  // тихая ссылка на фичу в мета-строке становится дублем и гасится. Не задан —
  // metaLink рисуется как раньше (десктоп, стена, детский режим).
  hideFeatureMeta?: boolean;
  // Фичи карточки в слоте (FS-FC-chip): на них чип «к фиче» в тулбаре не рисуется — возврат ведёт кнопка «К фиче» карточки; список даёт ChatPanel (FS-FCi)
  featureBarFeatureIds?: readonly string[];
  // Лента прокручена от начала — только тогда шапку отделяет линия. В начале ленты
  // отделять нечего, и черта лежала бы поперёк пустого чата без причины
  scrolled?: boolean;
  // Ч1: мобильный карман чатов по тапу на название (ChatPocket). Не задан — кармана нет
  pocket?: ChatPocketData | null;
  // Ч1: «Панели» — шторка П1 владельца экрана; не задан — кнопки в шапке нет
  onOpenPanels?: () => void;
  // Бейдж «Панелей» — число незафиксированных изменений (тот же счётчик, что у рельсы)
  panelsBadge?: number;
  // Ч1: «Ветка чата» из шторки «⋯» — владелец экрана знает якорь последней реплики
  onBranchChat?: () => void;
}

// «Обновить название чата» — запускается через AI-палитру (действие chat.retitle).
// Невидимый слушатель cc-ai-run: перечитывает переписку и переименовывает чат по её смыслу.
function RetitleButton({ session, hasMessages, online, locked }: { session: Session; hasMessages: boolean; online: boolean; locked?: boolean }) {
  const [busy, setBusy] = useState(false);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- сброс busy при смене чата
  useEffect(() => { setBusy(false); }, [session.id]);
  const run = () => {
    if (busy) return;
    setBusy(true);
    beginAiBusy();
    api.chats.retitle(session.id)
      .then(s => showToast('Название обновлено', s.name ?? '', 'claude'))
      .catch(() => showToast('Название чата', 'Не удалось обновить название', 'info'))
      .finally(() => { setBusy(false); endAiBusy(); });
  };
  useEffect(() => {
    if (!online || !hasMessages || locked) return;
    const onRun = (e: Event) => { if ((e as CustomEvent<{ action?: string }>).detail?.action === 'chat.retitle') run(); };
    window.addEventListener('cc-ai-run', onRun);
    return () => window.removeEventListener('cc-ai-run', onRun);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [online, session.id, hasMessages, busy]);
  return null;
}

// Иконка «задачи из чата» — документ с плюсом
// «Задачи из чата» — запускаются ТОЛЬКО через AI-палитру (действие chat.extract).
// Кнопка убрана; компонент остаётся смонтированным ради слушателя cc-ai-run и
// показывает модалку выбора извлечённых кандидатов.
function ExtractTasksButton({ session, hasMessages, online }: { session: Session; hasMessages: boolean; online: boolean }) {
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [dialog, setDialog] = useState<{ projectId: string | null; items: (ExtractedTaskCandidate & { sel: boolean })[] } | null>(null);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- сброс модалки и busy при смене чата
  useEffect(() => { setDialog(null); setBusy(false); }, [session.id]);

  const run = () => {
    if (busy) return;
    setBusy(true);
    beginAiBusy();
    api.sessions.extractTasks(session.id)
      .then(r => {
        if (r.tasks.length === 0) {
          showToast('Задачи из чата', 'В этом чате задач-действий не нашлось', 'info');
          return;
        }
        setDialog({ projectId: r.projectId ?? null, items: r.tasks.map(t => ({ ...t, sel: true })) });
      })
      .catch(() => showToast('Задачи из чата', 'Не удалось извлечь задачи из чата', 'info'))
      .finally(() => { setBusy(false); endAiBusy(); });
  };
  // AI-хаб: запуск «Задачи из чата» из палитры/подсказки (тот же обработчик, что и кнопка)
  useEffect(() => {
    if (!online || !hasMessages) return;
    const onRun = (e: Event) => { if ((e as CustomEvent<{ action?: string }>).detail?.action === 'chat.extract') run(); };
    window.addEventListener('cc-ai-run', onRun);
    return () => window.removeEventListener('cc-ai-run', onRun);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [online, session.id, hasMessages, busy]);
  if (!online || !hasMessages) return null;
  const toggle = (i: number) =>
    setDialog(d => d && ({ ...d, items: d.items.map((t, idx) => idx === i ? { ...t, sel: !t.sel } : t) }));
  const create = async () => {
    if (!dialog) return;
    const chosen = dialog.items.filter(t => t.sel);
    if (chosen.length === 0) { setDialog(null); return; }
    setCreating(true);
    try {
      for (const t of chosen)
        await createTask(dialog.projectId, { title: t.title, dueDate: t.due ?? undefined, priority: t.priority ?? undefined });
      setDialog(null);
      showToast('Задачи из чата', `Создано задач: ${chosen.length}`, 'claude');
    } catch { showToast('Задачи из чата', 'Не удалось создать задачи', 'info'); }
    finally { setCreating(false); }
  };
  const selectedCount = dialog?.items.filter(t => t.sel).length ?? 0;

  return (
    <>
      {dialog && (
        <Modal width={460} title="Задачи из чата" subtitle="Отметьте, что добавить в трекер"
          onClose={() => setDialog(null)}
          footer={<ModalActions confirmLabel={`Создать (${selectedCount})`} confirmDisabled={selectedCount === 0}
            loading={creating} onConfirm={create} onCancel={() => setDialog(null)} />}>
          <div style={{ display: 'flex', flexDirection: 'column', maxHeight: 360, overflowY: 'auto' }}>
            {dialog.items.map((t, i) => (
              <label key={i} style={{ display: 'flex', alignItems: 'flex-start', gap: 10, padding: '9px 4px', cursor: 'pointer', borderBottom: `1px solid ${C.border}` }}>
                <input type="checkbox" checked={t.sel} onChange={() => toggle(i)} style={{ marginTop: 3, accentColor: C.accent }} />
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span style={{ display: 'block', fontSize: 13.5, fontFamily: FONT.sans, color: C.textPrimary }}>{t.title}</span>
                  {(t.due || t.priority) && (
                    <span style={{ display: 'flex', gap: 8, marginTop: 3 }}>
                      {t.due && <span style={{ fontSize: 11, color: C.textSecondary }}>📅 {t.due}</span>}
                      {t.priority && <span style={{ fontSize: 11, color: C.textMuted }}>{t.priority}</span>}
                    </span>
                  )}
                </span>
              </label>
            ))}
          </div>
        </Modal>
      )}
    </>
  );
}

// Ш5 (аудит 1.5 п.1): индикатор хода в шапке чата — точка + «идёт · N с · M действий».
// Единственное место, где видно в середине ленты, что она не финал: индикатор ленты живёт в
// хвосте и при прокрутке вверх уходит из виду. Рисуется только в обычном чате и только пока
// ход идёт: в чате фичи подзаголовок шапки занят строкой фичи (вариант А), и там второй
// строки нет — индикатор ленты остаётся как есть.
// Идентичность хода — последний user_message ленты (та же граница, что у derivePlanPhase и
// turnAlreadyEnded): новое сообщение — новый ход, на него ровно один интервал; поздний
// конец прежнего хода (reconcile, сброс после переподключения — терминального маркера в
// ленте нет) — не финал и не новый ход: статус остаётся, второго интервала не появляется.
// Финал хода — терминальный маркер после последнего user_message (result / error /
// interrupted / session_ended — turnAlreadyEnded): строка снимается, интервал чистится.
// Так же интервал снимается при unmount: он не должен переживать шапку.
// Состояние хода живёт в шапке (useTurnStatus), а не внутри индикатора: те же секунды
// и действия читаются в двух местах — в строке шапки (и её title) и в шторке переключателя
// чатов (решение Андрея «Шторка»: на мобиле в шапке видимое остаётся «идёт», секунды и число
// действий — в уже существующей шторке, открываемой тапом по заголовку; новой кнопки и
// нового таймера при этом нет).
type TurnSnapshot = {
  active: boolean;
  seconds: number;
  actions: number;
  // Полная форма «идёт · N с · M действий» — title индикатора и строка шторки: одно
  // форматирование на оба места
  full: string;
};

// Один источник состояния хода на всю шапку: идентичность, интервал, секунды, действия.
// Открытие шторки его не заводит и не обнуляет (шторка — нижестоящее дерево, состояние
// здесь). Смена чата шапку НЕ перемонтирует: ChatPanel и его шапка рендерятся без key по
// id сессии (WorkspacePage.tsx:3113, ChatPanel.tsx:2792) — при выборе другого чата живёт
// тот же экземпляр. Поэтому идентичность хода держится вместе с id чата: состояние,
// отсчёт и индекс реплики прежнего хода в новый чат не переходят (возврат QA-5).
function useTurnStatus(chatId: string, isWaiting: boolean, items: ChatItem[], enabled: boolean): TurnSnapshot {
  // Идентичность и состояние текущего хода — тем же счётом, что редьюсер ленты:
  // key — индекс последнего user_message (-1 — его нет), ended — терминальный маркер после него
  let key = -1;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].kind === 'user_message') { key = i; break; }
  }
  const ended = turnAlreadyEnded(items);
  // «M действий» — верхнеуровневые tool_use этого хода: сабагентские живут внутри карточки
  // родителя и действиями чата не считаются (тот же смысл, что «N действий» в ленте)
  const actions = items.slice(Math.max(key, 0))
    .filter(it => it.kind === 'tool_use' && !it.parentToolUseId).length;

  // Ход живёт в ref, а не в state: интервал обязан переживать перерисовки хода (стрим-дельты
  // меняют items постоянно), а проверка идентичности нужна в эффекте, а не в рендере
  const turnRef = useRef({ chatId: '', key: -2, startedAt: 0, interval: 0, started: false });
  const [seconds, setSeconds] = useState(0);
  const [active, setActive] = useState(false);

  useEffect(() => {
    const st = turnRef.current;
    if (st.chatId !== chatId) {
      // Смена чата на том же экземпляре шапки: прежний ход к новому чату не относится.
      // Снимается его интервал, обнуляется отсчёт, гасится статус; живой ход нового чата
      // заведёт свой интервал тем же путём «нового хода» ниже. Внутри одного чата этот
      // путь не идёт: расхождение (reconcile) ниже не тронуто — статус не сбрасывается.
      if (st.interval) clearInterval(st.interval);
      st.chatId = chatId;
      st.key = -2;
      st.interval = 0;
      st.started = false;
      setSeconds(0);
      setActive(false);
    }
    if (enabled && isWaiting && !ended) {
      if (!st.started || st.key !== key) {
        // Новый ход: сначала снимается прежний интервал (прежний ход мог не дожить до финала),
        // затем заводится ровно один — для нового хода
        if (st.interval) clearInterval(st.interval);
        st.key = key;
        st.startedAt = Date.now();
        st.started = true;
        st.interval = setInterval(() => setSeconds(Math.floor((Date.now() - st.startedAt) / 1000)), 1000);
        setSeconds(0);
        setActive(true);
      }
      return;
    }
    if (ended) {
      // Финал хода в ленте: строка снимается, её интервал чистится
      if (st.interval) clearInterval(st.interval);
      st.interval = 0;
      st.started = false;
      // eslint-disable-next-line react-hooks/set-state-in-effect -- реакция на событие ленты (финал хода), не синхронизация при монтировании
      setActive(false);
      return;
    }
    // isWaiting=false без терминального маркера — расхождение индикатора (reconcile, сброс
    // после переподключения): лента говорит, что ход не кончен. Статус остаётся, новый ход
    // не заводится: это не новый ход и не новый интервал.
  }, [chatId, enabled, isWaiting, key, ended]);

  // Unmount: интервал не должен переживать шапку (смена чата её не перемонтирует —
  // состояние снимается по id чата выше, этот путь — закрытие страницы/панели)
  useEffect(() => () => {
    const st = turnRef.current;
    if (st.interval) clearInterval(st.interval);
    st.interval = 0;
  }, []);

  const full = `идёт · ${seconds} с · ${actions} ${plural(actions, 'действие', 'действия', 'действий')}`;
  return { active, seconds, actions, full };
}

// Мобильный живой ход (Ч1): «думает · 0:42» в подзаголовке названия-кармана.
// Источник активности — события хода SignalR (status_changed/result/exited), и КАЖДОЕ
// сверяется с id чата: событие чужой сессии в эту шапку не попадает. isWaiting ленты —
// затравка на случай, когда ход начался до монтирования шапки, и гашение, когда лента
// уже знает финал (reconcile не заводит второе состояние).
const fmtTurnClock = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

function useMobileTurn(sessionId: string, isWaiting: boolean, enabled: boolean): { active: boolean; text: string } {
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [seconds, setSeconds] = useState(0);
  const startedRef = useRef<number | null>(null);

  useEffect(() => {
    if (!enabled) return;
    const off = onMessage(msg => {
      // Сверка id — иначе событие хода другого чата поднимет секундомер здесь
      if (msg.sessionId !== sessionId) return;
      if (msg.type === 'status_changed') {
        if (msg.status === 'active') {
          if (startedRef.current == null) {
            startedRef.current = Date.now();
            setStartedAt(startedRef.current);
          }
        } else if (startedRef.current != null) {
          startedRef.current = null;
          setStartedAt(null);
        }
        return;
      }
      if (msg.type === 'result' || msg.type === 'exited') {
        if (startedRef.current != null) {
          startedRef.current = null;
          setStartedAt(null);
        }
      }
    });
    return off;
  }, [sessionId, enabled]);

  // Затравка и гашение от ленты: ход уже идёт — отсчёт с этого момента; лента знает
  // финал — снимаем. Смена чата (Ч1д Major 2): затравка прошлого хода не переезжает —
  // сброс ДО проверки isWaiting, чтобы новый «думающий» чат заново засеялся с нуля.
  // Внутри одного хода повторные isWaiting не сбрасывают отсчёт.
  const seenSessionRef = useRef<string | null>(null);
  useEffect(() => {
    const chatChanged = seenSessionRef.current !== sessionId;
    seenSessionRef.current = sessionId;
    if (chatChanged && startedRef.current != null) {
      startedRef.current = null;
      setStartedAt(null);
    }
    if (!enabled) {
      startedRef.current = null;
      setStartedAt(null);
      return;
    }
    if (isWaiting && startedRef.current == null) {
      startedRef.current = Date.now();
      setStartedAt(startedRef.current);
    } else if (!isWaiting && startedRef.current != null) {
      startedRef.current = null;
      setStartedAt(null);
    }
  }, [sessionId, enabled, isWaiting]);

  // Секунды — один интервал на живой ход
  useEffect(() => {
    if (startedAt == null) { setSeconds(0); return; }
    setSeconds(0);
    const t = setInterval(() => setSeconds(Math.floor((Date.now() - startedAt) / 1000)), 1000);
    return () => clearInterval(t);
  }, [startedAt]);

  return { active: startedAt != null, text: `думает · ${fmtTurnClock(seconds)}` };
}

// Строка индикатора — только отрисовка: состояние и интервал — в useTurnStatus (один на
// шапку). Форма — по фактической ширине строки, а не по «худшему случаю» (возврат QA-3:
// резерв на 160 px при строке 39 px — несжимаемый текст в 120.8 px по замеру лёг
// поверх Ctx и «Расхода»). Полная форма — от ~160 px по этой же оценке (минимальная
// «идёт · 0 с · 0 действий», 24 знака; по замеру — 120.8 px); мобильная строка —
// ≤ 76 px (с персоной — 39: возврат R-Ф1, страж k6.6 — самая короткая несжимаемая
// форма индикатора, 37 px, обязана умещаться в неё), поэтому на мобиле остаётся
// «идёт»: секунды и действия — в title и в шторке переключателя (решение «Шторка»).
// На планшете и десктопе строка получает фактическую ширину шапки: там всегда полная
// форма. Читаемость короткой формы живая — Вера.
function ChatTurnStatus({ turn, isCompact, budgetW }: {
  turn: TurnSnapshot;
  isCompact: boolean;
  // Физическая ширина строки, в которой живёт индикатор: на мобиле — остаток
  // тач-зоны имени (39…76 px, см. META_COMPACT_W), на планшете и десктопе — не
  // ограничена (строка получает фактическую ширину шапки)
  budgetW: number;
}) {
  if (!turn.active) return null;
  const text = textW(turn.full, FS.xs) + TURN_DOT_W + TURN_TEXT_GAP <= budgetW ? turn.full : 'идёт';
  // Статус не интерактивен: кнопки нет, в Tab не попадает — фокус остаётся на существующих
  // контролах шапки. role=status + polite: скринридер объявляет строку как статус, а не как
  // поток чисел; тик — ровно раз в секунду (чаще нельзя по спецификации)
  return (
    <span
      data-testid="chat-turn-status"
      role="status"
      aria-live="polite"
      aria-atomic="true"
      title={turn.full}
      // Место в строке индикатор не уступает никогда: metaLine отдаёт ему всю строку,
      // а в flex'е он несжимаемый — иначе соседние подписи сжимали бы его в нуль
      style={{ display: 'inline-flex', alignItems: 'center', gap: TURN_TEXT_GAP, flexShrink: 0 }}
    >
      <Dot color={C.info} size={TURN_DOT_W} />
      <span style={{ fontSize: isCompact ? FS.xs : FS.sm, color: C.textSecondary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {text}
      </span>
    </span>
  );
}

// Порог мобильности шапки: телефон либо узкий планшет. Один источник и для самой шапки,
// и для провайдера режима меню (MenuModeContext) — расхождения порогов быть не может.
function useHeaderIsCompact(isMobile: boolean | undefined): boolean {
  const ww = useWindowWidth();
  return !!isMobile || (ww > MOBILE_MAX && ww < TABLET_WIDE_MIN);
}

// Все Menu шапки (теги, срок, приватность, контекстное, вики…) рисуются одной веткой по
// порогу шапки: провайдер задаёт режим тем Menu, где проп isMobile не передан.
export function ChatHeaderBar(props: ChatHeaderBarProps) {
  const isCompact = useHeaderIsCompact(!!props.isMobile);
  return (
    <MenuModeContext.Provider value={isCompact}>
      <ChatHeaderBarInner {...props} />
    </MenuModeContext.Provider>
  );
}

function ChatHeaderBarInner({ session, project, hasMessages, online, cost, falCost, glifCost, rateWindows, isMobile, onBack, activeWorkflow, lastMechanic, onOpenSidebar, ctxEstimate, isWaiting, items, isCompacting, canCompact, compactNote, onCompact, persona, agent, participants, onSessionUpdated, onAttachmentMoves, onAddToWall, onChatDeleted, onSubjectsChanged, island, compact, contextBar, feature, hideFeatureMeta, featureBarFeatureIds, scrolled, pocket, onOpenPanels, panelsBadge, onBranchChat }: ChatHeaderBarProps) {
  // Вклады слота chat-header-action: невидимый слушатель «Итог сессии в заметку»
  // и его пункт в правом клик-меню. Нет подсистемы — нет и вкладов, остальные
  // AI-действия чата к заметкам не относятся и остаются.
  const summaryAction = useSlotItem<ChatHeaderSummaryCtx>('chat-header-action', 'session-summary');
  const summaryMenuItem = useSlotItem<ChatHeaderMenuItemCtx>('chat-header-action', 'summary-menu-item');
  // Меню «Вики» — вклад «Заметок» (WM-2). Доступность («Вики» есть в шапке вообще) считает
  // useWikiChatAvailable; сам вклад — ОДИН экземпляр на шапку (в ряду либо headless у «⋯»)
  const wikiMenu = useSlotItem<ChatWikiMenuCtx>('chat-header-action', 'wiki-chat-menu');
  const spendBadgeSlot = useSlotItem<ChatHeaderBadgeCtx>('chat-header-badge', 'spend-badge');
  // УЗКИЙ планшет (MOBILE_MAX+1 – TABLET_WIDE_MIN): мобильная механика — объединённый чип,
  // wide-поповер, плотная группа кнопок, заголовок с многоточием. Объединяем с mobile
  // через `isCompact`, чтобы не дублировать ветки внутри costBadges / rightCluster /
  // actionBtns.
  //
  // Верхняя граница — TABLET_WIDE_MIN, а не TABLET_MAX: тулбарная ветка ниже
  // растягивается на всю ширину острова, тогда как лента и композер зажаты в
  // CHAT_MAX_W = 950 и центрированы. На широком планшете (1120 у MatePad) остров
  // шире — шапка вылезала за колонку сообщений на 37px с каждой стороны, и контролы
  // висели левее и правее всего остального. Hero-ветка такой ширины не имеет:
  // maxWidth: CHAT_MAX_W ставит её ровно над лентой.
  const isCompact = useHeaderIsCompact(isMobile);
  // Узкая шапка (< 340): «срок» уходит в «⋯», освобождая место пилюле Ctx
  const isNarrow = useNarrowHeader();

  // Теги чата: реестр проекта (для чата вне проекта тегов нет — кнопки тоже нет).
  // Локальная копия, чтобы создание тега сразу отражалось в меню без перезагрузки
  const [tagRegistry, setTagRegistry] = useState<ProjectTag[]>(() => project?.tagRegistry ?? []);
  useEffect(() => { setTagRegistry(project?.tagRegistry ?? []); }, [project?.id, project?.tagRegistry]);
  const [tagMenu, setTagMenu] = useState<DOMRect | null>(null);
  const projectId = project?.id;
  const canTag = online && !!projectId;

  // Переключить тег на чате: optimistic через onSessionUpdated, PUT, откат при сбое
  const toggleTag = (name: string) => {
    if (!projectId) return;
    const cur = session.tags ?? [];
    const has = cur.some(t => t.toLowerCase() === name.toLowerCase());
    const next = has ? cur.filter(t => t.toLowerCase() !== name.toLowerCase()) : [...cur, name];
    onSessionUpdated?.({ ...session, tags: next });
    api.sessions.update(projectId, session.id, { tags: next })
      .then(updated => onSessionUpdated?.(updated))
      .catch(() => onSessionUpdated?.({ ...session, tags: cur }));
  };

  // Новый тег: в реестр проекта (цвет — следующий из палитры по кругу) и сразу на чат
  const createTag = (name: string) => {
    if (!projectId) return;
    const color = GROUP_COLORS[tagRegistry.length % GROUP_COLORS.length];
    const nextReg = [...tagRegistry, { name, order: tagRegistry.length, color }];
    setTagRegistry(nextReg);
    api.projects.updateTags(projectId, nextReg)
      .then(p => setTagRegistry(p.tagRegistry ?? nextReg))
      .catch(() => setTagRegistry(tagRegistry));
    if (!(session.tags ?? []).some(t => t.toLowerCase() === name.toLowerCase())) {
      const next = [...(session.tags ?? []), name];
      onSessionUpdated?.({ ...session, tags: next });
      api.sessions.update(projectId, session.id, { tags: next }).catch(() => {});
    }
  };

  // Поповер управления участниками группового чата (клик по стеку аватаров)
  const [participantsOpen, setParticipantsOpen] = useState(false);
  // Right-click меню шапки: якорь — точка курсора (desktop). Состав — действия чата,
  // которые в ряду живут по отдельности (теги/уведомления/досье/срок) + AI-действия.
  // Здесь же живут тумблеры пинирования: «⋯» при активных пинах открывает это же меню
  const [ctxMenu, setCtxMenu] = useState<DOMRect | null>(null);
  // Пины шапки: пока список пуст — ряд дефолтный (все действия видны); первый пин
  // включает ручной режим (pinned в ряду, остальные в «⋯»)
  // Стена настраивается отдельно и разом для всех своих колонок; обычная шапка —
  // своим набором, у мобильной он ýже (ряд не переносится, место дорогое)
  const headerVis = useActionVisibility(
    compact ? 'chat-wall' : 'chat-header',
    compact ? WALL_ACTIONS_HIDDEN_BY_DEFAULT
      : isCompact ? HEADER_COMPACT_HIDDEN_BY_DEFAULT : HEADER_ACTIONS_HIDDEN_BY_DEFAULT,
  );
  // Пикер срока по якорю из right-click меню (паттерн expiryMenu из ChatCard)
  const [expiryMenu, setExpiryMenu] = useState<DOMRect | null>(null);
  // При смене чата попапы тулбара закрываются: данные привязаны к сессии, и
  // показывать стейт предыдущего чата в новом — дефект UX
  // eslint-disable-next-line react-hooks/set-state-in-effect -- сброс стейтов попапов тулбара при смене чата
  useEffect(() => { setTagMenu(null); setParticipantsOpen(false); setCtxMenu(null); setExpiryMenu(null); setSubjectMenu(null); }, [session.id]);
  // Клик по аватару — карточка персоны: в проектном чате открывается в контентной зоне
  // проекта (вкладка «Команда», #/project/{id}/persona/{pid}), в глобальном — раздел «Персоны».
  // Имя, роль и зона читаются там, а не в строке шапки (V5+, Д5).
  const openPersonaCard = persona
    ? () => {
        const url = project
          ? `#/project/${project.id}/persona/${encodeURIComponent(persona.id)}`
          : `#/personas/${encodeURIComponent(persona.id)}`;
        window.dispatchEvent(new CustomEvent('cc-open-url', { detail: { url } }));
      }
    : null;
  // compact (колонка стены): аватар персоны — просто лицо, без перехода. Уводить
  // с экрана из шапки колонки нельзя: единственный выход отсюда — кнопка перехода
  // в ярлыке колонки, и она ведёт к самому чату, а не в чужой раздел.
  const personaCardLink = openPersonaCard && !compact;
  const asstName = assistantName(session.model);
  const providerKey = session.provider ?? modelProvider(session.model);
  // Сторонний провайдер — только ключ из каталога провайдеров. Дополнительные подписки пула
  // Claude названы произвольно (claude-3, work-account) и остаются Claude.
  // useProviders — подписка на каталог: до его загрузки чат перерисуется, когда тот придёт
  const isCliProvider = useProviders().some(p => p.key !== 'claude' && p.key === providerKey);
  // Окна лимитов: живые события чата, а где процента нет — последний снимок аккаунта
  // этого чата (цифры видны с открытия, до первого хода)
  const accountUsage = useAccountUsage(!isCliProvider && !compact);
  const limitWindows = useMemo(
    () => isCliProvider ? rateWindows : withAccountFallback(rateWindows, accountSnapshotsFor(accountUsage, providerKey)),
    [isCliProvider, rateWindows, accountUsage, providerKey],
  );
  // Баланс провайдера — только для сессий сторонних провайдеров (для плашки статистики);
  // 404 (провайдер без источника баланса, напр. GLM) — просто без блока баланса
  const [provBalance, setProvBalance] = useState<ProviderBalance | null>(null);
  useEffect(() => {
    // Сброс всегда: при смене провайдера (deepseek → glm) 404 не перезаписал бы
    // стейт в catch — и в плашке остался бы чужой баланс
    // eslint-disable-next-line react-hooks/set-state-in-effect -- сброс устаревшего баланса провайдера перед загрузкой
    setProvBalance(null);
    if (!isCliProvider) return;
    let alive = true;
    api.providers.balance(providerKey)
      .then(b => { if (alive) setProvBalance(b); })
      .catch(() => { /* баланс — необязательная информация */ });
    return () => { alive = false; };
  }, [session.model, providerKey, isCliProvider]);
  // V5+ (Д6): цвет заголовка — тон проекта, доведённый подмешиванием C.textHeading
  // до 4,5:1 на фактическом фоне шапки; без проекта — C.textHeading. Цвет персоны
  // в идентичности больше не участвует: он живёт в её аватаре, а имя, роль и зона —
  // в карточке по нажатию на аватар.
  // Ф2 (Д6): в ключевом чате фичи источник — проект самой фичи; тихие ссылки шага/
  // исполнителя (metaLink) цвета не берут — остаются C.textSecondary. Формула одна на
  // весь продукт (R-Ф2, Major 3): проект фичи = текущий проект — тон берётся из его
  // палитры, как обычный заголовок (projectTone: icon.color, иначе projectColor(id));
  // иначе — чужой/невидимый проект: палитры его Project в шапке нет, тот же резерв
  // projectColor(id).main. Доводка до 4,5:1 общая — toneOverride не обходит её.
  const titleFeature = feature?.titleFeature ?? null;
  const featureTone = titleFeature?.projectId && titleFeature.projectId !== project?.id
    ? projectColor(titleFeature.projectId).main : null;
  const titleColor = useTitleTone(project, featureTone);
  // Ф2 (Д4): «Назад» со страницы фичи возвращает фокус на исходную ссылку; в ключевом
  // чате этой ссылкой является заголовок. Тот же one-shot, что metaLink в FeatureChatCard,
  // взаимно исключительный: ключевой чат — заголовок, шаг/исполнитель — мета.
  const titleElRef = useRef<HTMLButtonElement | null>(null);
  const linkFocus = useFeatureLinkFocus();
  useEffect(() => {
    if (!linkFocus || linkFocus.chatId !== session.id || !titleFeature || !titleElRef.current) return;
    titleElRef.current.focus();
    clearFeatureLinkFocus();
  }, [linkFocus, session.id, titleFeature]);
  // Происхождение чата (задача/автоматизация) — рисуется в мета-строке заголовка
  // (см. metaLine): на мобиле компактной иконкой, на десктопе коротким бейджем.
  const origin = resolveChatOrigin(session);
  const deviceBadge = projectDeviceBadge(project);
  // Блок названия чата. На мобиле он целиком открывает переключатель чатов.
  // Кликабельный стек аватаров группового чата (активный спикер — с цветным
  // кольцом) + поповер управления составом. Размер аватара параметром: компактный
  // в тулбарной шапке, крупнее в hero-шапке. stopPropagation — на мобиле стек
  // живёт внутри тач-зоны имени, клики не должны открывать шторку переключателя.
  // Доступное имя стека перечисляет участников (Д5: их имена не занимают заголовок);
  // цель — не меньше TB.iconHitMobile даже с компактным аватаром.
  const participantsStack = (avatarSize: number) => participants && participants.length > 1 ? (
    // Вертикальный маргин возвращает ряду разницу между тач-целью кнопки (minHeight 40) и видимым
    // стеком (аватар + рамка 2×2): в строку тулбара обёртка вносит только видимую высоту, как
    // аватар персоны (identity). Без этого цель 40 при бюджете содержимого мобильной шапки
    // 39 px (56 − паддинги 16 − кромка 1) раздувала шапку группы до 57 (дефект 43063f0a).
    // Сама кнопка остаётся 40 px: цель не уменьшается, маргин влияет только на раскладку.
    <div style={{ position: 'relative', flexShrink: 0, marginTop: -Math.max(0, (TB.iconHitMobile - (avatarSize + 4)) / 2), marginBottom: -Math.max(0, (TB.iconHitMobile - (avatarSize + 4)) / 2) }} onClick={e => e.stopPropagation()}>
      <button
        type="button"
        onClick={e => { e.stopPropagation(); setParticipantsOpen(o => !o); }}
        aria-label={`Участники чата: ${participants.map(p => p.name).join(', ')}`}
        title="Участники чата — нажмите, чтобы добавить или убрать"
        style={{ display: 'flex', alignItems: 'center', border: 'none', background: 'none', cursor: 'pointer', padding: 0, minHeight: TB.iconHitMobile }}
      >
        {participants.map((p, i) => {
          const active = p.id === persona?.id;
          const ring = active
            ? (AGENT_COLORS[p.avatar?.color ?? ''] ?? C.accent)
            : C.bgMain;
          return (
            <div key={p.id} style={{
              marginLeft: i === 0 ? 0 : -Math.round(avatarSize / 3),
              borderRadius: '50%',
              border: `2px solid ${ring}`,
              zIndex: active ? participants.length + 1 : participants.length - i,
              position: 'relative',
              background: C.bgMain,
            }}>
              <PersonaAvatar persona={p} size={avatarSize} />
            </div>
          );
        })}
        {/* «+» — явный вход в управление составом (до 4 участников) */}
        {participants.length < 4 && (
          <span style={{
            marginLeft: -Math.round(avatarSize / 4), zIndex: 0, width: avatarSize, height: avatarSize,
            borderRadius: '50%', border: `1.5px dashed ${C.border}`, background: C.bgWhite,
            display: 'flex', alignItems: 'center', justifyContent: 'center', color: C.textMuted,
          }}>
            <Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          </span>
        )}
      </button>
      {participantsOpen && (
        <GroupParticipantsPopover
          session={session}
          participants={participants}
          onUpdated={s => { onSessionUpdated?.(s); }}
          onClose={() => setParticipantsOpen(false)}
        />
      )}
    </div>
  ) : null;

  // Меню маркировки тегами (портал — рендерится в обоих return ниже)
  const tagMenuEl = tagMenu ? (
    <TagAssignMenu
      anchor={tagMenu}
      registry={tagRegistry}
      selected={session.tags ?? []}
      onToggle={toggleTag}
      onCreate={createTag}
      onClose={() => setTagMenu(null)}
    />
  ) : null;

  // На десктопе заголовок держит минимум ~20 символов (не ужимается в «З…»);
  // при нехватке места правый кластер бейджей уходит второй строкой (flexWrap ряда)
  const titleMinW = isCompact ? 0 : 180;

  // === Единая формула шапки (V5+, Д5–Д6): одна разметка на все типы чата и оба размера ===
  // Заголовок — имя чата; пустое или пробельное даёт «Новый чат», дефолтное «Новый чат»
  // остаётся как есть. Имя, роль и зона персоны строку не занимают: имя читается в
  // доступном имени и подсказке аватара, роль и зона — в карточке по нажатию. Группа:
  // заголовок — название чата, не список участников; состав — в стеке аватаров и поповере.
  // Мета-строка везде одного состава и порядка: проект → теги → служебные метки
  // (архив → устройство → происхождение) → усилие; название чата в ней не дублируется.
  const isGroup = !!participants && participants.length > 1;
  const chatName = session.name?.trim() || null;
  // Ф2 (Д4): в ключевом чате фичи заголовок и есть имя фичи (keyChat.title из индекса Б1) —
  // второго имени в шапке нет. До прихода индекса (titleFeature=null) — обычное имя чата.
  const titleText = titleFeature ? titleFeature.name : chatName ?? 'Новый чат';

  // Ш5: состояние хода — ОДНО на шапку (useTurnStatus: один интервал на текущий ход),
  // из него живут и индикатор шапки, и строка подробностей в шторке переключателя
  // (решение «Шторка»). В чате фичи индикатор не монтируется вовсе и интервала нет
  // (enabled=false): подзаголовок там занят строкой фичи (Ш10), и единственный признак
  // нефинальной ленты — индикатор в хвосте ленты, он остаётся как есть
  // turnLive — САМО состояние индикатора (его active), а не предсказание по ленте:
  // резерв в мета-строке отдаётся ровно тогда, когда строка действительно нарисована,
  // включая расхождение (isWaiting=false без терминального маркера — reconcile): там
  // индикатор остаётся активным по своему счёту — и остаётся владельцем строки
  const turn = useTurnStatus(session.id, isWaiting, items ?? [], !feature);
  const turnLive = turn.active;
  // Физическая ширина мета-строки на мобиле — остаток тач-зоны имени (39…76 px с
  // персоной, 49…76 с группой): во время живого хода строка принадлежит индикатору
  // (metaLine), поэтому его форма собирается по этому числу. Вне мобили строка
  // получает фактическую ширину шапки — ограничения нет (тот же предел, что у room ниже)
  const turnBudgetW = isMobile
    ? META_COMPACT_W - (isGroup ? META_COMPACT_W_GROUP : persona ? META_COMPACT_W_PERSONA : 0)
    : Number.POSITIVE_INFINITY;
  const turnStatus = feature ? null : <ChatTurnStatus turn={turn} isCompact={isCompact} budgetW={turnBudgetW} />;
  // Подробностей в шторке нет без живого хода и в чате фичи (тот же turn и тот же
  // feature-гейт, что у индикатора)
  const sheetTurnText = feature || !turn.active ? null : turn.full;

  // Ч1 (screens-chat.md `running`): мобильный подзаголовок во время живого хода —
  // спиннер и «думает · 0:42» вместо меты «проект · теги…»; мета возвращается сразу
  // после финала. Источник — события хода SignalR (useMobileTurn), и каждое из них
  // сверяется с id сессии: событие чужого чата не поднимает секундомер в этой шапке.
  // isWaiting ленты — затравка до первого события и гашение при финале, состояние
  // второго раза хук не заводит. В чате фичи подзаголовок прежний — ссылка фичи
  // видна всегда (Ф2).
  const mobileTurn = useMobileTurn(session.id, isWaiting, !!isMobile);

  // Ч1: слои мобильной шапки — карман по названию и шторка «Контекст и расход».
  // Шторку «⋯» на мобиле рисует ToolbarOverflowMenu (Ф2), своего состояния ей здесь нет.
  // Смена чата закрывает слои: они показывают данные своей сессии
  const [pocketOpen, setPocketOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  // Тумблеры шторки «⋯»: сохранение идёт запросом — второй тап ждёт ответа
  const [savingNotify, setSavingNotify] = useState(false);
  const [savingPrivate, setSavingPrivate] = useState(false);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- сброс слоёв при смене чата
  useEffect(() => { setPocketOpen(false); setUsageOpen(false); }, [session.id]);
  // Ч1: тап по названию открывает карман — только когда владелец отдал его данные.
  // Без кармана тап ведёт прежнюю шторку «Недавние» (ChatSwitcherTrigger)
  const openPocket = () => { if (pocket) setPocketOpen(true); };
  // Ч1: сохранение переключателя «Уведомить, когда готово» из шторки «⋯» — тот же путь,
  // что у кнопки NotifyButton: полный Session — истина шапки. Повторный тап в saving
  // ждёт ответа: двойной тап — один запрос
  const saveNotify = (enable: boolean) => {
    if (savingNotify) return;
    setSavingNotify(true);
    setChatNotifyEnabled(session, enable)
      .then(({ enabled, session: s }) => {
        if (s) onSessionUpdated?.(s);
        // Разрешение браузера не выдано — состояние чата не изменилось: скажем прямо
        if (enabled !== enable) showToast('Уведомления', 'Разрешение на уведомления не выдано', 'info');
      })
      .catch(() => showToast('Уведомления', 'Не удалось изменить уведомления чата', 'info'))
      .finally(() => setSavingNotify(false));
  };
  // Ч1: сохранение «Приватный чат» из шторки — тот же путь, что у PrivateChatToggle:
  // полный Session — истина шапки, карта переноса вложений уходит наверх (S2d-6b).
  // Двойной тап в saving — один запрос, отказ — тост без необработанного rejection
  const savePrivate = (next: boolean) => {
    if (savingPrivate) return;
    setSavingPrivate(true);
    api.chats.setChatVisibility(session.id, next)
      .then(({ attachmentMoves, ...updated }) => {
        onSessionUpdated?.(updated);
        if (attachmentMoves && Object.keys(attachmentMoves).length > 0) {
          remapSessionAttachedPaths(session.id, attachmentMoves);
          onAttachmentMoves?.(attachmentMoves);
        }
      })
      .catch(e => showToast('Приватный чат', e instanceof ChatVisibilityError ? e.message : 'Не удалось изменить видимость чата', 'info'))
      .finally(() => setSavingPrivate(false));
  };

  // Мета-строка шапки: слоты опциональны и схлопываются. На десктопе, планшете и в
  // hero их берут все — ряду хватает фактической ширины, а при тесноте имя режется
  // flex'ом (shrink 100). Только на мобиле (≤ MOBILE_MAX) свободной ширины нет:
  // строка ограничена остатком тач-зоны имени (META_COMPACT_W), и несжимаемые
  // подписи съедали его целиком — индикатор хода сжимался в нуль (дефект 7921835b:
  // «Глобальный» + имя ≈ 150 px при 39). Поэтому там слоты берутся по приоритету;
  // всё, что не вошло, остаётся в title строки (состав мета-строки — то, что она
  // сообщает). turnLive — тот же снимок состояния хода, что держит индикатор
  // (turn выше): строка уступает место ровно тогда, когда индикатор действительно
  // нарисован.
  const metaLine = (hero: boolean, turnLive: boolean) => {
    const fs = hero ? 12 : 11.5;
    // Во время живого хода на мобиле вся строка принадлежит индикатору: слоты меты
    // уступают ему всё. Резерва «на худший случай» нет — форма индикатора собрана по
    // ширине этой строки (ChatTurnStatus), поэтому он физически умещается в ней и
    // не выходит поверх Ctx и «Расхода» (возврат QA-3: резерв 160 px при строке
    // 39 px дал несжимаемый текст 120.8 px поверх пилюль; возврат R-Ф1: сам бюджет
    // стал 39, а не 27 — тач-цель идентичности больше не тратит ширину ряда, и
    // самая короткая форма индикатора, 37 px, умещается в него — страж k6.6).
    // Вне живого хода и вне мобили ограничение не действует: состав прежний.
    // Полоса действия — ровно мобил (isMobile, ≤ MOBILE_MAX): тач-зона имени
    // существует только там (titleEl с ChatSwitcherTrigger рисуется при
    // isMobile && onBack); на узком планшете (MOBILE_MAX+1 – TABLET_WIDE_MIN−1)
    // строка получает фактическую ширину шапки, и фиксированный бюджет резал бы
    // мету активного чата при пустом месте (возврат e9bfbccd)
    const room = isMobile && turnLive ? 0 : Number.POSITIVE_INFINITY;
    // Кандидаты строки — в её визуальном порядке; prio решает, кто берётся при
    // тесноте (меньше — раньше). Порядок Д5–Д6: проект → теги → служебные метки;
    // на мобиле лишние теги уступают первыми, при живом ходе строка целиком
    // принадлежит индикатору (room = 0 ниже)
    type MetaCand = { key: string; w: number; say?: string; prio: number; node: ReactNode };
    const cands: MetaCand[] = [];
    // Имя проекта — plain-текст в мета-строке в ОБОИХ ширинах (Д5: «мета: проект,
    // теги…»; макет держит его и на 390, при тесноте — с многоточием). Раньше на
    // мобиле его не было вовсе (Ш5/аудит 1.8 п.3) — с заголовком-именем чата
    // вопрос «какой чат» без проекта остаётся без ответа
    if (project) cands.push({
      key: 'project', prio: 2, w: 8 + textW(project.name, fs), say: project.name,
      node: <span data-testid="chat-project-id" title={project.name}
        style={{ flex: '0 1 auto', minWidth: 0, fontSize: fs, color: C.textMuted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {project.name}
      </span>,
    });
    // Теги чата — чипы в мета-строке (их назначает действие «Теги» в правом кластере).
    // Каждый тег — свой кандидат (Д5: «на 390 теги уступают»): первый с prio 4,
    // лишние с prio 5 — при тесноте тач-зоны лишние не берутся вовсе; вне тесноты
    // берутся все и режутся flex'ом
    const chatTags = session.tags ?? [];
    for (const [i, t] of chatTags.entries()) cands.push({
      key: `tag-${i}`, prio: i === 0 ? 4 : 5, w: 14 + textW(t, fs), say: t,
      node: <span data-testid="chat-tag" data-tag-extra={i > 0 ? '1' : undefined} style={{ display: 'inline-flex', flex: '0 1 auto', minWidth: 0 }}>
        <Badge size="xs" title={t} style={{ paddingInline: SP.xs, maxWidth: '100%' }}>{t}</Badge>
      </span>,
    });
    // Ф2 (Д4–Д6): тихая ссылка на фичу + переключатель «1/N ›» — часть ordinary-меты
    // после проекта и тегов (тот же порядок Д6: «проект, теги, связанная фича»). При
    // живом ходе на мобиле строка целиком принадлежит индикатору (room =0 ниже) —
    // ссылка уступает место, как теги (приоритет индикатора Ф1 сохранён).
    // П3д (Major 3): при строке фичи под шапкой (hideFeatureMeta) ссылка в мете — дубль.
    if (feature?.metaLink && !hideFeatureMeta) {
      const ml = feature.metaLink;
      cands.push({
        // Ширина пары целей: ссылка не уже 40 (имя обрезается), переключатель — свои 40.
        key: 'feature', prio: 2,
        w: Math.max(TB.iconHitMobile, 14 + textW(ml.title, fs)) + (ml.hasCycle ? TB.iconHitMobile : 0),
        say: ml.title,
        node: ml.node,
      });
    }
    // Архив — действующая служебная метка: чат убран из списка, и шапка открытого
    // архивного чата говорит об этом прямо (признак — isArchivedChat, не archivedAt)
    if (isArchivedChat(session)) cands.push({
      key: 'archived', prio: 1, w: 22, say: 'В архиве',
      node: <Badge size="xs" tone="neutral" icon={<Archive size={11} strokeWidth={ICON_STROKE} aria-hidden />}>В архиве</Badge>,
    });
    // Локальный проект (ADR-016): где живут файлы и в сети ли устройство — иначе
    // закрытый гейт хода и пропавшие панели выглядят поломкой
    if (deviceBadge) cands.push({
      key: 'device', prio: 1, w: 24 + textW(isCompact ? deviceBadge.short : deviceBadge.text, fs),
      node: <span data-project-device-badge style={{ display: 'inline-flex', minWidth: 0, maxWidth: 240 }}>
        <Badge size="xs" tone={deviceBadge.offline ? 'warning' : 'neutral'} title={deviceBadge.title}
          icon={<HardDrive size={11} strokeWidth={ICON_STROKE} aria-hidden />}>
          {isCompact ? deviceBadge.short : deviceBadge.text}
        </Badge>
      </span>,
    });
    // Происхождение живёт здесь в ОБОИХ размерах и на обеих платформах: в правом
    // ряду длинный заголовок задачи выдавливал чипы и резался на 220px
    if (origin) cands.push({
      key: 'origin', prio: 1, w: isCompact ? 26 : 60,
      // lineHeight — только в шапке: у общего бейджа 1.5 × 11 px + паддинг 2 = 18,5 держал
      // мета-строку выше 16 и блок шапки 78,5 вместо 76 (дефект 1c63b3de). 1.25 × 11 + 2 = 15,75.
      // Сам ChatOriginBadge общий (список чатов, панель артефактов) и не меняется.
      node: <ChatOriginBadge origin={origin} compact iconOnly={isCompact} style={{ flexShrink: 0, maxWidth: 260, lineHeight: 1.25 }} />,
    });
    // .md-агент чата — лёгкая пометка: цветная точка + имя (не персона-блок)
    if (agent && !persona && !isGroup) cands.push({
      key: 'agent', prio: 2, w: 11 + textW(agent.name, fs), say: agent.name,
      node: <span style={{ flexShrink: 0, display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: fs, fontWeight: 600, color: C.textSecondary, whiteSpace: 'nowrap' }}>
        <span style={{ width: 7, height: 7, borderRadius: '50%', background: agentDotColor(agent.color), display: 'inline-block', flexShrink: 0 }} />
        {agent.name}
      </span>,
    });
    // Только усилие, и только выбранное ЯВНО: метка «По умолчанию» ничего не сообщает.
    // Модель ушла к постам — в шапке она врала после смены модели по ходу разговора
    if (session.effort && !isCompact) cands.push({
      key: 'effort', prio: 2, w: 8 + textW(effortLabel(session.effort), 11),
      node: <span style={{ flexShrink: 0, fontFamily: FONT.mono, fontSize: 11, color: C.textMuted, whiteSpace: 'nowrap' }}>
        {effortLabel(session.effort)}
      </span>,
    });
    // Кого берём: по приоритету, пока хватает место. Вне мобили (десктоп, планшет,
    // hero) room неограничен — состав прежний, лишнее режется flex'ом в самих слотах
    const keep = new Set<string>();
    const hidden: string[] = [];
    let used = 0;
    for (const c of cands.slice().sort((a, b) => a.prio - b.prio)) {
      if (isCompact && used + c.w > room) {
        if (c.say) hidden.push(c.say);
        continue;
      }
      used += c.w;
      keep.add(c.key);
    }
    // Порядок на экране — порядок кандидатов, а не порядок выбора
    const side: ReactNode[] = cands.filter(c => keep.has(c.key)).map(c => <Fragment key={c.key}>{c.node}</Fragment>);
    // Ш5: индикатор хода — последний слот строки. Гейт по turn.active, а не по факту
    // JSX-элемента: элемент ChatTurnStatus «истинен» и при неактивном ходе (он сам
    // вернул бы null), и строка рождалась пустым div'ом — Д6: при пустом содержимом
    // второй строки нет вовсе (заголовок центрируется в шапке)
    if (turn.active && !feature) side.push(<Fragment key="turn">{turnStatus}</Fragment>);
    if (!side.length) return null;
    return (
      <div
        data-testid="chat-meta"
        // Состав строки целиком: то, что уступило место, читается по наведению
        title={hidden.length ? hidden.join(' · ') : undefined}
        style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, marginTop: hero ? 3 : 1 }}
      >
        {side}
      </div>
    );
  };

  // Подзаголовок блока заголовка — ordinary-мета во всех чатах, включая чат фичи
  // (Ф2/Д5: «во второй — только обычная мета, без повтора имени фичи»; фича в ней —
  // тихая ссылкой, если это чат шага/исполнителя). Строки-поповера фичи больше нет.
  // Отдельной мобильной строки хода больше нет: индикатор резервирует себе место в
  // мета-строке (см. metaLine), поэтому он в ней всегда, а не второй строкой под
  // заголовком — высота шапки (TB.heightMobile 56, с фичевой кромкой 58) не растёт.
  // Ч1: во время живого хода подзаголовок — статус «думает · 0:42»; в остальное время —
  // обычная мета. Полоса статуса — ровно мобил (isMobile), чат фичи не переключает
  // подзаголовок (ссылка фичи видна всегда — Ф2).
  // M2-B3: короткий статус — вход в подробности. Тап по «думает · 0:42» открывает
  // шторку «Контекст и расход»: детали расхода, очереди и сжатия — там же, где
  // цифры чипа. Внутренний клик гасится: зона имени (карман) не должна открываться
  // вместе с подробностями.
  // M2-B3д (блокер 3): тач-цель ≥40×40 (TB.iconHitMobile, design.ts) — при padding 0
  // высота клика была ~15–20 px (спиннер 10, текст 11.5). 40-я бокс достраивается
  // minHeight, отрицательный маргин (с учётом исходного marginTop) возвращает строке
  // фактическую высоту — приём чипа Ч1 и тач-зоны имени: видимый статус не двигается,
  // высота шапки не растёт
  const subtitleRow = (hero: boolean): ReactNode => (isMobile && mobileTurn.active && !feature)
    ? (
      <button
        type="button"
        data-testid="chat-mobile-turn"
        onClick={e => { e.stopPropagation(); setUsageOpen(true); }}
        title="Подробности статуса: расход, очередь, сжатие"
        aria-label="Подробности статуса: расход, очередь, сжатие"
        style={{
          display: 'flex', alignItems: 'center', gap: 6, minWidth: 0,
          border: 'none', background: 'none', cursor: 'pointer', textAlign: 'left',
          padding: '10px 0',
          marginTop: (hero ? 3 : 1) - 10,
          marginBottom: -10,
          boxSizing: 'border-box',
          minHeight: TB.iconHitMobile,
        }}
      >
        <span className="tool-spinner" style={{ width: 10, height: 10, flexShrink: 0 }} />
        <span style={{ fontFamily: FONT.sans, fontSize: 11.5, color: C.textMuted, whiteSpace: 'nowrap' }}>{mobileTurn.text}</span>
      </button>
    )
    : metaLine(hero, turnLive);

  // Слот идентичности слева: стек участников (группа), аватар персоны, иначе пусто.
  // В hero у персоны — фото скруглённым квадратом с чётким краем (вариант A).
  // Аватар — вход к карточке: персоны — её карточка, группы — поповер состава (Д5).
  // Доступное имя несёт имя персоны: в шапке её имени больше нет. Тач-цель —
  // не меньше 40×40 в обеих ширинах; на мобиле она создаётся паддингом кнопки с
  // отрицательным маргином (возврат R-Ф1), а не размером аватара: визуальный
  // аватар 28 и в ширину ряда слот берёт только его.
  const identity = (hero: boolean) => {
    if (isGroup) return participantsStack(hero ? 34 : (isCompact ? GROUP_AVATAR_COMPACT : 26));
    if (!persona) return null;
    const face = hero ? (
      <PersonaFace
        persona={persona} align="center" fontSize={24}
        style={{
          width: 52, height: 52, flexShrink: 0,
          borderRadius: R.xl, border: `1px solid ${C.borderLight}`, boxSizing: 'border-box',
        }}
      />
    ) : <PersonaAvatar persona={persona} size={PERSONA_AVATAR_TB} />;
    if (!personaCardLink) return face;
    // stopPropagation — на мобиле аватар живёт внутри тач-зоны имени (как стек группы):
    // клик по аватару открывает карточку, а не шторку переключателя.
    // Возврат R-Ф1 (Major 1): тач-цель 40×40 создаётся паддингом кнопки, а
    // отрицательный маргин возвращает его горизонталь соседним зазорам: в ширину
    // ряда слот берёт только видимую ширину аватара (28) — как и бюджет
    // META_COMPACT_W_PERSONA (дефект 7921835b: резерв по тач-цели оставлял
    // индикатору 27 px при несжимаемой форме 37 px).
    return (
      <button
        type="button"
        onClick={e => { e.stopPropagation(); openPersonaCard?.(); }}
        aria-label={`Карточка персоны: ${persona.name}`}
        title={`Карточка персоны: ${persona.name}`}
        style={{ display: 'flex', alignItems: 'center', border: 'none', background: 'none', cursor: 'pointer', padding: IDENTITY_TARGET_PAD, margin: -IDENTITY_TARGET_PAD, minHeight: TB.iconHitMobile, flexShrink: 0 }}
      >
        {face}
      </button>
    );
  };

  // Заголовок целиком. hero — крупная шапка-остров на холсте, иначе тулбарная строка.
  // V5+ (Д5): заголовок — имя чата, а не вход к карточке персоны: вход — аватар
  // (identity выше). В строке нет имени, роли и зоны персоны; мета — только данные
  // чата (metaLine). При пустой мета-строке второй строки нет: текстовый блок
  // однострочный, и alignItems: center шапки центрирует его по вертикали (Д6).
  const titleContent = (hero: boolean) => (
    <div style={{
      minWidth: hero ? 240 : titleMinW, flex: 1, display: 'flex', alignItems: 'center', gap: hero ? 12 : TITLE_GAP,
    }}>
      {identity(hero)}
      <div style={{ minWidth: 0, flex: 1 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: hero ? 8 : 6, minWidth: 0 }}>
          {/* Значок темы — атрибут чата, а заголовок теперь всегда имя чата */}
          <ChatTopicIcon topic={session.topic} size={hero ? 20 : 15} />
          {titleFeature ? (
            /* Ф2 (Д4): заголовок ключевого чата — ссылка на страницу фичи: Enter/тап
               открывает её без поповера. Тач-цель ≥40 создаётся паддингом с компенсирующим
               маргином (тот же приём, что аватар идентичности): раскладка не растёт.
               На мобиле заголовок живёт внутри тач-зоны переключателя чатов — клик по
               ссылке гасится (stopPropagation), шторка остаётся своей зоне (соседние цели,
               не вложенные). Полное имя — в aria (title не дублирует: макет v4). */
            <button
              ref={titleElRef}
              type="button"
              className={TITLE_LINK_CLASS}
              data-testid="chat-title"
              aria-label={titleFeature.ariaLabel}
              onClick={e => { e.stopPropagation(); titleFeature.open(); }}
              style={{
                appearance: 'none', border: 'none', background: 'none', cursor: 'pointer',
                font: 'inherit', textAlign: 'left',
                padding: `10px 0`, margin: `-10px 0`, boxSizing: 'border-box', minHeight: TB.iconHitMobile,
                fontFamily: FONT.serif, fontSize: hero ? 28 : 16, fontWeight: hero ? 500 : 600,
                color: titleColor, letterSpacing: '-0.01em', lineHeight: hero ? 1.25 : 1.3,
                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0,
              }}
            >
              {titleText}
            </button>
          ) : (
            <div
              data-testid="chat-title"
              title={titleText}
              style={{
                fontFamily: FONT.serif, fontSize: hero ? 28 : 16, fontWeight: hero ? 500 : 600,
                color: titleColor, letterSpacing: '-0.01em', lineHeight: hero ? 1.25 : 1.3,
                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0,
              }}
            >
              {titleText}
            </div>
          )}
        </div>
        {subtitleRow(hero)}
      </div>
    </div>
  );
  const titleBlock = titleContent(false);
  // Элементы шапки — выносим, чтобы отрендерить в двух раскладках (с центр. переключателем и без)
  const openBtn = onOpenSidebar && !isCompact ? (
    <ToolbarIconButton onClick={onOpenSidebar} title="Открыть панель" isMobile={isCompact}>
      <MenuIcon size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
    </ToolbarIconButton>
  ) : null;
  // Мобила: «назад» и имя чата — две раздельные цели. Стрелка уводит туда, откуда
  // пришли (стек таба Ф3 — дело владельца экрана, onBack). Тап по названию — второй
  // вход: открывает левый карман (Ч1, screens-chat.md `pocket`), когда владелец отдал
  // его данные (pocket). ChatSwitcherSheet в мобильной шапке чата больше не живёт —
  // его роль взял карман; триггер остаётся фолбэком для поверх без владельца списка
  // (стена, онбординг), где карман не предусмотрен. Дефект e20cf9d5: ряд несёт
  // NAME_ZONE_GAP между целями — тач-цель аватара выступает за левый край зоны имени
  // на IDENTITY_TARGET_PAD; без зазора она входила в цель «Назад» ровно на этот
  // выступ (пересечение 6 px на 390).
  const titleEl = isMobile && onBack ? (
    // Минимум ширины — тач-зона имени с зазором: правый кластер не вправе ужать её до нуля
    <div style={{ display: 'flex', alignItems: 'center', gap: NAME_ZONE_GAP, flex: 1, minWidth: TB.iconHitMobile - SP.sm + NAME_ZONE_GAP + CHAT_SWITCHER_MIN_W }}>
      <IconButton size="lg" onClick={onBack} title="Назад к списку" style={{ marginLeft: -SP.sm }}>
        <ChevronLeft size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
      </IconButton>
      {pocket ? (
        /* Ч1: тач-зона названия — вход в карман. Тот же примитив (PressableArea),
           что у прежнего переключателя: цель 40×40, отклик и кольцо фокуса.
           Метка cc-chat-switch — по ней зону находят e2e-сценарии. */
        <PressableArea
          aria-haspopup="dialog" aria-label="Соседние чаты" title="Соседние чаты"
          feedback className="cc-chat-switch"
          onPress={openPocket}
          style={{
            flex: 1, minWidth: CHAT_SWITCHER_MIN_W, minHeight: TB.iconHitMobile,
            display: 'flex', alignItems: 'center', gap: SP.xs, borderRadius: R.md,
          }}
        >
          <span style={{ display: 'flex', flex: '0 1 auto', minWidth: 0 }}>{titleBlock}</span>
          <span style={{ display: 'flex', flexShrink: 0, color: C.textMuted }}>
            <ChevronDown size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
          </span>
        </PressableArea>
      ) : (
        /* Фолбэк без кармана: прежняя шторка «Недавние» с подробностями живого хода
           (подробности туда проходят от того же turn выше, без второго таймера) */
        <ChatSwitcherTrigger currentId={session.id} turnDetails={sheetTurnText}>{titleBlock}</ChatSwitcherTrigger>
      )}
    </div>
  ) : titleBlock;
  // «← к фиче {название}» (Ф-pl-b): чат открыт переходом ИЗ страницы фичи — в шапке
  // кнопка возврата на страницу фичи (на ту же вкладку: стор страницы её держит).
  // Клик — cc-open-feature (fromChat=false: крошка страницы фичи ведёт в список, не в чат).
  // useFeatureBackNav — useSyncExternalStore: вызов неусловный, порядок хуков стабилен.
  const featureBackEl = <FeatureBackChip sessionId={session.id} projectId={session.projectId} isCompact={isCompact} hideForFeatureIds={featureBarFeatureIds} />;
  // Бейдж последней запущенной механики команды (только на десктопе)
  // Видимость пилюль (индикаторов) — тем же глазиком, что и кнопки действий, но
  // только в ОБЫЧНОЙ шапке: на стене пилюль нет вовсе. По умолчанию показаны все —
  // они и есть сводка состояния чата. На мобиле все пилюли склеены в одну
  // кольцевую (RingPillBadge), и ключ 'mobile-pills' гасит/возвращает её целиком:
  // прятать по частям внутри чипа нечего, а совсем без глазика мобильную шапку
  // распирающим чипом не освободить
  const badgeVisible = (key: ChatBadgeKey) => !compact && headerVis.isVisible(key);
  const mobilePillsVisible = !compact && headerVis.isVisible('mobile-pills');
  const mechanicBadge = lastMechanic && !isCompact ? <TeamMechanicBadge id={lastMechanic} size="sm" /> : null;

  // Время жизни чата: у временного — остаток до авто-удаления, у бессрочного —
  // приглушённая иконка. Клик открывает выбор срока прямо здесь (в офлайне менять
  // нечего — сохранение всё равно не пройдёт)
  // «Срок чата · осталось 2 ч»: значение и тревога для пункта «⋯» на узкой шапке.
  // formatTimeLeft отдаёт «через 2 ч» / «через 40 мин» / «скоро» — переводим в «осталось …»
  const expiryLeft = formatTimeLeft(session);
  const expiryValue = expiryLeft ? expiryLeft.replace(/^через /, 'осталось ') : null;
  const expAt = expiresAt(session);
  const expiryUrgent = !!expAt && expAt.getTime() - Date.now() < ONE_HOUR_MS;
  // ДР-2 (К2): расход чата для шторки чипа — сумма токенов того же счёта, что был
  // у плашки «Аналитики токенов» в шапке (она осталась на планшете и десктопе)
  const tokensSpent = cost.input + cost.output + cost.cacheRead + cost.cacheCreate;
  // project — ради owner-гейта (QA-P1F): срок и досье — настройки владельца, кнопка
  // гасится сама вне своей границы (тот же паттерн, что у PrivateChatToggle ниже)
  const expiryBadge = online ? (
    <ExpiryButton session={session} project={project} isMobile={isCompact} onSessionUpdated={onSessionUpdated} />
  ) : null;
  // Opt-out «не сохранять решения из этого чата» — только у проектных чатов, рядом со
  // «Временем жизни» (тем же паттерном кнопки в шапке)
  const dossierBtn = project && online ? (
    <DossierOptOutButton session={session} project={project} isMobile={isCompact} onSessionUpdated={onSessionUpdated} />
  ) : null;
  // Тумблер «Приватный чат» (S2d-F2): компонент сам гасится вне своей границы —
  // только автор чата в общем проекте, не читатель; в личном проекте — нет вовсе
  const privateBtn = <PrivateChatToggle session={session} project={project} hasMessages={hasMessages}
    online={online} isMobile={isCompact} onSessionUpdated={onSessionUpdated} onAttachmentMoves={onAttachmentMoves} />;
  // На узких раскладках (мобил/планшет) прогресс workflow втянут в объединённый чип
  // (costBadges) — отдельный бейдж рисуем только на десктопе, где ряду хватает места.
  const workflowBadge = activeWorkflow && !isCompact ? (
    <div style={{
      display: 'flex', alignItems: 'center', gap: 5, padding: '3px 8px',
      background: C.bgWhite, border: `1px solid ${C.border}`, borderRadius: R.lg, flexShrink: 0,
    }}>
      <div className="tool-spinner" style={{ width: 10, height: 10, flexShrink: 0 }} />
      <span style={{ fontFamily: FONT.sans, fontSize: 10, fontWeight: 700, color: C.accent, letterSpacing: 0.3, whiteSpace: 'nowrap' }}>WF</span>
      <span style={{ fontFamily: FONT.sans, fontSize: 11, fontWeight: 600, color: C.textMuted, whiteSpace: 'nowrap' }}>
        {activeWorkflow.phasesTotal > 0 ? `${activeWorkflow.phasesDone}/${activeWorkflow.phasesTotal} этапов` : 'Workflow'}
      </span>
    </div>
  ) : null;
  // Кольцевая пилюля (контекст + лимиты/квота) — одна на все раскладки. Превью в «⋯»
  // рисует её же и в том же состоянии (идущее сжатие видно и там), но кнопка «Сжать» в
  // его поповере ничего не делает, а ключ сброса поповера свой
  const ringPill = (preview?: boolean) => (
    <RingPillBadge
      estimate={ctxEstimate} isWaiting={isWaiting} isCompacting={isCompacting}
      canCompact={canCompact} compactNote={compactNote} onCompact={preview ? () => {} : onCompact}
      online={online} assistantName={asstName}
      isCliProvider={isCliProvider} providerName={asstName} cost={cost} falCost={falCost} glifCost={glifCost}
      balance={provBalance} windows={limitWindows}
      activeWorkflow={activeWorkflow} isMobile={isMobile} isCompact={isCompact}
      resetKey={preview ? `menu-${session.id}` : session.id}
      sessionId={session.id}
      items={items}
      // Ч1 (`usage`): на мобиле тап по чипу в ШАПКЕ открывает шторку «Контекст и
      // расход» вместо поповера; десктоп и планшет оставляют поповер (wide). Превью
      // чипа в меню «⋯» — не вход: его тап открывает поповер образца, не шторку
      onOpen={!preview && isMobile ? () => setUsageOpen(true) : undefined}
    />
  );
  // Бейдж расхода токенов чата (аналитика v2): обновляется по завершению хода —
  // триггер cost.results растёт вместе с result-сообщениями ленты
  const spendBadge = spendBadgeSlot?.render?.({ sessionId: session.id, chatName: session.name, resultCount: cost.results, isMobile: isCompact });
  // compact (колонка стены): плашек контекста, стоимости и расхода нет — в узкой
  // шапке они занимают всю ширину и переносят строку, а следить за деньгами и
  // контекстом уместнее в полном виде чата (открывается кнопкой из ярлыка колонки)
  const costBadges = compact ? null : isCompact ? (
    // Мобил/планшет: та же кольцевая пилюля, в неё же втянуты workflow и fal/glif — не
    // распирает шапку. Скрывается целиком глазиком «Пилюли в шапке» в «⋯» (ключ mobile-pills).
    // ДР-2 (К2, дизайн-сверка 87845a16): на телефоне справа ровно один чип — отдельная
    // плашка расхода из шапки убрана, её цифры и срок жизни чата живут в шторке
    // «Контекст и расход» по тапу на чип. Планшет (isCompact без isMobile) плашку
    // сохраняет: там шапка шире, а шторки «Контекст и расход» на нём нет
    <>
      {mobilePillsVisible && ringPill()}
      {!isMobile && badgeVisible('spend') && spendBadge}
    </>
  ) : (
    // Десктопная шапка: кольцевая пилюля (ключ cost — контекст в ней же) и отдельные
    // fal/glif/расход, каждую можно убрать глазиком
    <>
      {badgeVisible('cost') && ringPill()}
      {badgeVisible('fal') && <FalCostBadge stats={falCost} isCompact={isCompact} resetKey={session.id} />}
      {badgeVisible('glif') && <GlifCostBadge stats={glifCost} isCompact={isCompact} resetKey={session.id} />}
      {badgeVisible('spend') && spendBadge}
    </>
  );
  // Гейт контейнера уступания (rightCluster): он нужен только когда в ряду есть бейджи.
  // Пустой flex-элемент со своим gap'ом стоит перед действиями — фантомные 8px в «Стене»,
  // где costBadges всегда null (см. ветку выше). Условия — ровно те, что наполняют
  // мобильную ветку costBadges; для десктопа контейнер не рисуется в принципе.
  const hasCostBadges = isCompact && (mobilePillsVisible || (!isMobile && badgeVisible('spend') && !!spendBadge));
  // Причина недоступности действия ЭТОМУ участнику (QA-P1, доработка QA-P1F): решение
  // живёт в едином гейте (chatActionDeniedReason): rename/archive/tags — право записи
  // чата (отказано только читателю), delete — автор чата и владелец, срок/мьют/досье —
  // настройки владельца (отказаны и редактору, и читателю). myUserId — текущий человек
  // из stored-пары
  const myUserId = readStoredUserId();
  const actionDenied = (key: string): string | null => chatActionDeniedReason(key, project, session, myUserId);
  // Тумблер уведомлений ЭТОГО чата — сигнал о завершённом ходе, когда вкладка не в фокусе.
  // compact (колонка стены): не показываем — в тесной колонке хватает срока жизни,
  // а заглушить чат можно из меню его карточки в списке. Общий рубильник уведомлений
  // живёт в разделе «Уведомления»
  const notifyBtn = online
    ? <NotifyButton session={session} project={project} isMobile={isCompact} onSessionUpdated={onSessionUpdated} />
    : null;
  // На узких раскладках артефакты и настройки — плотная пара справа (gap 0 вместо
  // TB.gap), читаются как единая группа действий чата; на десктопе — как раньше, врозь.
  const summaryBtn = summaryAction?.render?.({ session, hasMessages, online });
  const extractBtn = <ExtractTasksButton session={session} hasMessages={hasMessages} online={online} />;
  const retitleBtn = <RetitleButton session={session} hasMessages={hasMessages} online={online} locked={!!actionDenied('rename')} />;

  // === Видимость ряда действий ===
  // «⋯» стоит в ряду ВСЕГДА, а тумблеры внутри решают, что показывать рядом с ним.
  // По умолчанию скрытых нет — ряд выглядит как раньше, плюс постоянная кнопка меню
  const notifyOn = useChatNotifyOn(session);
  // Набор действий — общий каталог чата (тот же, что у карточки в списке).
  // Доступность решает контекст: закрепление — личная отметка (user-state),
  // есть у любого онлайн-чата, досье — только у проектных, стена и
  // удаление — только там, где владелец экрана дал колбэк
  // Гейта по compact здесь больше нет: в узкой колонке «Стены» действия раньше
  // просто отключались, потому что ряд не вмещал их все. Теперь состав ряда
  // выбирает пользователь глазиком (по умолчанию наружу выведен только срок),
  // а «⋯» на месте всегда — значит прятать сами действия незачем
  const wikiAvailable = useWikiChatAvailable(project?.id, !!actionDenied('wiki')) && online;
  // Тема чата (M2-B3, «тема из строки и шапки»): у корневого чата проекта — те же
  // правила, что у списка (ветки темы не имеют; спека «Темы» §4 про v1 закрыта
  // задачей M2-B3). Реестр тем берётся из project.subjectRegistry; создание темы
  // из выбора — тем же PUT реестра, что у списка
  const subjectAvailable = !!project?.id && !session.parentSessionId;
  // Разрешённые действия — ЕДИНЫЙ гейт (lib/chatActions): онлайн, права роли и
  // авторства, колонка стены без удаления. Каналы — контекст ЭТОЙ шапки (какие
  // колбэки/данные дал владелец). Те же правила у карточки и сегмента: при
  // одинаковом контексте набор ключей у всех входов совпадает
  const headerChannels: Partial<Record<ChatActionKey, boolean>> = {
    tags: canTag,
    subject: subjectAvailable,
    wall: !!onAddToWall,
    notify: isNotifySupported(),
    dossier: !!project,
    wiki: wikiAvailable,
    // Архив доступен и в узкой колонке «Стены»: сетевой клиент
    // PUT /api/chats/{id}/archived есть в любом онлайн-чате, а ряд от него не распухнет —
    // на стене действие по умолчанию лежит в «⋯» (WALL_ACTIONS_HIDDEN_BY_DEFAULT)
    delete: !!onChatDeleted,
  };
  const headerAllowed = new Set(allowedChatActionKeys({
    entry: 'header', online, project, chat: session, myUserId, channels: headerChannels, compact,
  }));
  const headerActionAvailable = Object.fromEntries(
    CHAT_ACTION_ORDER.map(k => [k, headerAllowed.has(k)]),
  ) as Record<ChatActionKey, boolean>;
  const headerActions = CHAT_ACTION_ORDER.filter(k => headerActionAvailable[k]);
  // Порядок ряда — канонический: набор скрытых фильтрует ряд, сохраняя привычную
  // расстановку оставшихся действий относительно друг друга
  const visibleActions = headerActions.filter(k => headerVis.isVisible(k));
  // Узкая шапка: «срок» не в ряду, а первым пунктом «⋯» — освобождает ~40 px пилюле Ctx.
  // ДР-2 (К2): то же на телефоне — часы срока были третьим отдельным значком справа;
  // их значение теперь в шторке чипа и в строке «Срок чата» меню «⋯»
  const rowActions = isNarrow || isMobile ? visibleActions.filter(k => k !== 'expiry') : visibleActions;

  // Исполнение действий шапки. Часть уже живёт готовыми кнопками (у них свои
  // поповеры и состояния) — их узлы в rowNode; остальные исполняются здесь
  const [renameDialog, setRenameDialog] = useState<string | null>(null);
  // Запрос «открой меню «Вики» по якорю» из строки «⋯» и правого клика; counter растёт на каждый запрос
  // Запрос живёт один рендер: меню забирает его в своём эффекте, шапка тут же гасит — иначе
  // переезд экземпляра между рядом и «⋯» (глазик) открыл бы свежесмонтированное меню заново.
  // Номер запроса сквозной (ref): меню сравнивает его с последним обработанным
  const wikiReqSeq = useRef(0);
  const [wikiOpen, setWikiOpen] = useState<{ counter: number; anchor: DOMRect | null } | null>(null);
  useEffect(() => { if (wikiOpen) setWikiOpen(null); }, [wikiOpen]);
  const requestWikiOpen = (anchor: DOMRect | null) => setWikiOpen({ counter: ++wikiReqSeq.current, anchor });
  // Смена чата закрывает меню: чат меняет session во вкладе, его попап сбрасывается по session.id
  // ОДИН экземпляр вклада на шапку: рисуется либо в ряду (со своим триггером), либо headless
  // рядом с «⋯» — иначе два опроса analyze-status на один чат
  const wikiMenuNode = (headless: boolean): ReactNode => (
    // key по чату: смена чата размонтирует меню — открытое меню и его опрос прежнего чата закрываются
    <Fragment key={session.id}>
      {wikiMenu?.render?.({ session, hasMessages, online, isMobile: isCompact || !!compact, headless, open: wikiOpen ?? undefined })}
    </Fragment>
  );
  const wikiHeadless = wikiAvailable && !rowActions.includes('wiki') ? wikiMenuNode(true) : null;
  const [deleteAsk, setDeleteAsk] = useState(false);
  // Двойной тап «Удалить чат» — один запрос: замок держится до ответа
  const deleteBusyRef = useRef(false);
  // Спиннер кнопки подтверждения живёт в state (ref перерисовку не поднимает)
  const [deleteBusy, setDeleteBusy] = useState(false);
  // Сохранение имени — одна точка на кнопку «Сохранить» и на Enter в поле
  // Отказ бэка «только автор» (устаревшая роль на клиенте) показываем текстом ответа
  const failToast = (title: string, fallback: string) => (e: unknown) =>
    showToast(title, isNotChatAuthorError(e) ? (e as Error).message : fallback, 'info');
  // Ф2 (Д4, правило 3 + R-Б1) + Ф3: ключевой чат фичи переименовывает ФИЧУ — заголовок и
  // имя одной правды. Общая логика — в featureChatRename: одна подтверждённая команда
  // {chatId, featureId, expectedTitle, title} на пару, повторное подтверждение заблокировано
  // до ответа, отказ различается по коду бэка. Диалог живёт до ответа: успешный ответ его
  // закрывает (актуализация — через индекс по task_changed), при отказе диалог остаётся
  // открытым с причиной — прежнее имя на месте, диалог не закрыт как успех.
  const [renameBusy, setRenameBusy] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  // Ф3-д: поколение диалога. Пара (chatId/featureId) НЕ различает сам диалог: после
  // смены чата A→B→A экран снова несёт ту же пару, и поздний ответ оставленного заказа
  // вернулся бы отказом в новый диалог. Ответ принадлежит тому открытому диалогу, который
  // его заказал: закрытие диалога или смена чата делает заказ оставленным — его ответ
  // не применяется. Новый диалог открывается чистым: без старого отказа и чужого спиннера.
  const renameSeqRef = useRef(0);
  const openRenameDialog = (initial: string) => {
    renameSeqRef.current++; // прежний заказ, если ещё не отвечен, оставлен
    setRenameError(null);
    setRenameBusy(false);
    setRenameDialog(initial);
  };
  const closeRenameDialog = () => {
    renameSeqRef.current++;
    setRenameDialog(null);
  };
  // Текущая пара экрана (обновляется каждый рендер): ответ старой пары не применим к
  // новому чату — результат проверяется с тем, кто на экране СЕЙЧАС, а не с тем, кто заказал.
  const currentKey: FeatureChatRenameKey | null = titleFeature
    ? { chatId: session.id, featureId: titleFeature.featureId, expectedTitle: titleFeature.name }
    : null;
  const currentKeyRef = useRef(currentKey);
  useEffect(() => { currentKeyRef.current = currentKey; });
  // Смена чата закрывает диалог: начатое переименование принадлежит чату, в котором начато
  // (ChatPanel не перемонтирует шапку при смене сессии — состояние гасим здесь).
  // eslint-disable-next-line react-hooks/set-state-in-effect -- сброс диалога при смене чата
  useEffect(() => { renameSeqRef.current++; setRenameDialog(null); setRenameBusy(false); setRenameError(null); }, [session.id]);
  const saveRename = () => {
    if (renameBusy) return; // повторное подтверждение заблокировано до ответа
    const next = (renameDialog ?? '').trim();
    if (titleFeature) {
      if (!next || next === titleFeature.name) { closeRenameDialog(); return; }
      const key = { chatId: session.id, featureId: titleFeature.featureId, expectedTitle: titleFeature.name };
      const seq = renameSeqRef.current; // ответ применим, пока открыт этот же диалог
      setRenameError(null);
      setRenameBusy(true);
      void requestFeatureChatRename(key, next).then(r => {
        // Диалог к ответу закрыт или открыт заново — заказ оставлен: его ответ не льётся
        // на новый диалог (Ф3-д: «отказ видим, пока диалог открыт»).
        if (seq !== renameSeqRef.current) return;
        // Старая пара (смена чата или привязки) — ответ не применяется: диалог этого
        // чата уже закрыт его сменой, чужой результат на новый чат не льётся.
        if (!isSameRenamePair(key, currentKeyRef.current)) return;
        setRenameBusy(false);
        if (r.ok) closeRenameDialog();
        else setRenameError(r.error);
      });
      return;
    }
    // Обычный чат — прежний путь без нового гейта
    if (!next || next === (session.name ?? '')) { closeRenameDialog(); return; }
    closeRenameDialog();
    void updateChatFields(session, { name: next })
      .then(s => onSessionUpdated?.(s))
      .catch(failToast('Чат', 'Не удалось переименовать чат'));
  };
  // === Тема чата из шапки (M2-B3, «тема из строки и шапки») ===
  // Реестр — локальная копия project.subjectRegistry (как tagRegistry): создание
  // темы из выбора сразу видно в меню, без ожидания обновления проекта владельцем
  const [subjectReg, setSubjectReg] = useState<ProjectSubject[]>(() => project?.subjectRegistry ?? []);
  useEffect(() => { setSubjectReg(project?.subjectRegistry ?? []); }, [project?.id, project?.subjectRegistry]);
  // Меню выбора темы: якорь — «⋯» (из него rect взять неоткуда после закрытия)
  const [subjectMenu, setSubjectMenu] = useState<DOMRect | null>(null);
  // Гонка переноса: замок по чату и действию на время запроса (двойной тап — одна
  // запись), выбор другой темы замещает полёт, его поздний ответ строку не меняет
  const subjectGuardRef = useRef(createSubjectMoveGuard());
  const moveSubject = (body: SubjectMoveBody) => {
    if (!project) return;
    const token = subjectGuardRef.current.begin(session.id, body);
    if (!token) return; // тот же выбор уже в полёте — второй тап запрос не дублирует
    const before = session;
    const patch = 'release' in body
      ? { subjectId: null, subjectSource: null }
      : { subjectId: body.subjectId, subjectSource: 'human' as const };
    // Оптимистично: шапка — источник истины открытого чата, заголовок и меню
    // увидели выбор сразу; ответ сервера сверяет и уточняет
    onSessionUpdated?.({ ...before, ...patch });
    api.projects.subjects.moveSession(project.id, before.id, body)
      .then(updated => {
        // Выбор замещён более поздним — ответ принадлежит ему, не этому заказу
        if (!subjectGuardRef.current.isCurrent(before.id, token)) return;
        subjectGuardRef.current.end(before.id, token);
        onSessionUpdated?.(updated);
      })
      .catch(e => {
        // Отказ замещённого выбора не откатывает: строку держит более поздний перенос
        if (!subjectGuardRef.current.isCurrent(before.id, token)) return;
        subjectGuardRef.current.end(before.id, token);
        // Отказ: показать и вернуть исходную тему, без необработанного rejection
        onSessionUpdated?.(before);
        showToast('Тема чата', e instanceof Error ? e.message : 'Не удалось перенести чат', 'info');
      });
  };
  // Новая тема из выбора: заводится (PUT реестра проекта) и сразу принимает чат.
  // Отказ НЕ гасим (M2-B3д, блокер 2): промис уходит телу выбора — тост с серверным
  // текстом и ввод в открытом меню; выбор закрывается только успехом.
  // Соответствие созданной темы — по id из результата replace, не по дословному
  // имени (M2-B3д-3, блокер К4): серверный санитайзер перерисовывает имя
  // («Работа!» → «Работа»), find по имени не находил тему — чат оставался на
  // месте, а меню закрывалось «успехом»; при отсутствии соответствия
  // createdSubjectOrThrow бросает — меню не закрывается и ввод не теряется.
  // База PUT (M2-B3д-5, блокер 3) — очередь реестра проекта: правки строятся
  // в момент отправки по общему источнику (ответ предыдущей записи через
  // очередь; локальный subjectReg — страховка первой операции, M2-B3д-4, блокер К3).
  // Последовательное создание из ДРУГОГО входа до прихода ответа первого PUT
  // не стирает первую тему: её база уже несёт ответ. Ответ уходит владельцу
  // (onSubjectsChanged), чтобы prop не отставал от реестра, видимого человеку
  const createSubjectFor = (name: string): Promise<unknown> => {
    if (!project) return Promise.resolve();
    let before = subjectReg;
    return replaceSubjectsSerial(project.id, base => { before = base; return addEdits(base, name); }, subjectReg)
      .then(fresh => {
        setSubjectReg(fresh);
        onSubjectsChanged?.(fresh);
        moveSubject({ subjectId: createdSubjectOrThrow(fresh, before).id });
      });
  };
  const runAction = (key: ChatActionKey, anchor?: DOMRect) => {
    if (actionDenied(key)) return;
    switch (key) {
      // Ключевой чат: поле открывается текущим именем фичи (его показывает заголовок) —
      // expectedTitle команды сверяется с ним же. Новый диалог — чистый (Ф3-д).
      case 'rename': openRenameDialog(titleFeature ? titleFeature.name : (session.name ?? '')); break;
      case 'pin':
        // Единый путь: личная отметка user-state; тост и single-flight — внутри
        void togglePinned(session).then(u => u && onSessionUpdated?.(u));
        break;
      case 'tags': if (anchor) setTagMenu(anchor); break;
      // Тема: выбор открывается по якорю «⋯» (тот же приём, что у тегов и срока —
      // кнопка исчезнет вместе с меню, и её rect брать было бы неоткуда)
      case 'subject': if (anchor) setSubjectMenu(anchor); break;
      case 'wiki': requestWikiOpen(anchor ?? null); break;
      case 'wall': onAddToWall?.(); break;
      case 'notify':
        void updateChatFields(session, { notificationsMuted: notifyOn })
          .then(s => onSessionUpdated?.(s))
          .catch(() => showToast('Уведомления', 'Не удалось изменить уведомления чата', 'info'));
        break;
      case 'dossier':
        void updateChatFields(session, { excludeFromDossiers: !session.excludeFromDossiers })
          .then(s => onSessionUpdated?.(s))
          .catch(e => showToast('История решений', chatFieldsErrorText(e), 'info'));
        break;
      case 'expiry': if (anchor) setExpiryMenu(anchor); break;
      case 'archive':
        // Архивация из шапки: владелец экрана реагирует на onSessionUpdated сам — центр
        // воркспейса/«Чатов» уходит на соседа по списку, колонка стены убирается.
        // Здесь только запрос и тост.
        // Направление и итог читаем через isArchivedChat, а НЕ через archivedAt: признак
        // архива производный (IsArchived = ArchivedAt != null && UpdatedAt <= ArchivedAt),
        // и у чата с активностью после архивации archivedAt непустой, а чат — живой.
        void updateChatFields(session, { archived: !isArchivedChat(session) })
          .then(s => {
            onSessionUpdated?.(s);
            showToast('Архив', isArchivedChat(s) ? 'Чат убран в архив' : 'Чат вернулся в список', 'info');
            // Вернули из архива: список своей области выходит из архивного вида. Чат
            // и так открыт — переключать нечего, но оставлять список показывать архив,
            // где этого чата уже нет, значит прятать его от человека второй раз
            if (isArchivedChat(session) && !isArchivedChat(s)) leaveChatArchiveView(chatFilterScope(s));
          })
          .catch(failToast('Архив', 'Не удалось изменить архив чата'));
        break;
      case 'delete': setDeleteAsk(true); break;
    }
  };
  // Подпись и иконка действия — с текущим состоянием (мьют, срок, закрепление):
  // одна точка на ряд, «⋯» и меню правого клика
  const actionMeta = (key: ChatActionKey): { icon: ReactNode; label: string; sublabel?: string; active?: boolean; danger?: boolean } => {
    switch (key) {
      case 'rename': return { icon: <Pencil size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />, label: 'Переименовать' };
      // Состояние тумблеров показываем САМОЙ иконкой (Pin с заливкой, Bell/BellOff),
      // а не акцентной плашкой: у закреплённого временного чата с уведомлениями
      // подряд горели четыре оранжевых кнопки — рядом с «WF» и «Отправить» это
      // спорит за внимание с главным действием экрана (accent-дисциплина гайда).
      // Акцент оставлен одному индикатору — сроку хранения
      case 'pin': return {
        icon: <Pin size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} fill={session.isPinned ? 'currentColor' : 'none'} />,
        label: session.isPinned ? 'Открепить' : 'Закрепить',
      };
      case 'tags': return { icon: <Tags size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />, label: 'Теги чата', active: !!tagMenu };
      // Тема (M2-B3): в «⋯» под подписью — текущее состояние выбора («без темы»
      // или имя темы): путь «Тема → Без темы» виден, не открывая меню выбора
      case 'subject': return { icon: <Layers size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />, label: 'Тема', sublabel: subjectHint(session, subjectReg) };
      case 'wall': return { icon: <Columns3 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />, label: 'На стену' };
      case 'notify': return {
        icon: notifyOn ? <Bell size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} /> : <BellOff size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />,
        label: notifyOn ? 'Уведомления: включены' : 'Уведомления: выключены',
      };
      // Досье НЕ подсвечиваем: акцент в системе читается как «включено», а горело
      // бы отрицательное состояние («решения не сохраняются»)
      case 'dossier': return {
        icon: <History size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />,
        label: session.excludeFromDossiers ? 'Досье: не сохраняются' : 'Досье: сохраняются',
      };
      case 'wiki': return { icon: <BookOpen size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />, label: 'Вики' };
      case 'expiry': return {
        icon: <Hourglass size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />,
        label: session.expiresAfterMinutes != null ? `Хранить: ${formatTimeLeft(session) ?? 'по сроку'}` : 'Срок хранения',
        active: session.expiresAfterMinutes != null,
      };
      // Направление архива читаем через isArchivedChat (НЕ archivedAt) — наш
      // производный bool с бэка, иконка и подпись переключаются по нему. 409
      // «в чате идёт ход» приходит текстом сервера в e.message и уходит в тост
      // без нашей обёртки (как в ChatsPage.handleArchive и SessionList)
      case 'archive': return {
        icon: isArchivedChat(session)
          ? <ArchiveRestore size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
          : <Archive size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />,
        label: isArchivedChat(session) ? 'Вернуть из архива' : 'В архив',
      };
      case 'delete': return { icon: <Trash2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />, label: 'Удалить чат', danger: true };
    }
  };
  // Узел кнопки ряда: у досье и срока свои готовые компоненты (у них внутри
  // поповеры и собственная разметка), остальные — обычная icon-кнопка тулбара
  const rowNode = (key: ChatActionKey): ReactNode => {
    if (key === 'dossier') return dossierBtn;
    if (key === 'expiry') return expiryBadge;
    if (key === 'wiki') return wikiMenuNode(false);
    if (key === 'notify') return notifyBtn;
    const m = actionMeta(key);
    const denied = actionDenied(key);
    return (
      <ToolbarIconButton
        onClick={e => runAction(key, (e.currentTarget as HTMLElement).getBoundingClientRect())}
        title={denied ?? m.label}
        disabled={!!denied}
        isMobile={isCompact}
        active={m.active}
        color={m.danger ? C.danger : undefined}
        className={m.active ? 'cc-ghost-live' : undefined}
      >
        {m.icon}
      </ToolbarIconButton>
    );
  };
  // Якорь для поповеров, открываемых из «⋯» (теги/срок): rect триггера «⋯»,
  // обновляется при каждом рендере — в onClick он ещё живой
  const overflowAnchorRef = useRef<DOMRect | null>(null);
  // Меню «⋯» — постоянная кнопка ряда (не появляется и не исчезает по обстоятельствам).
  // Внутри — ВСЕ действия чата: клик по строке выполняет действие, глазик справа
  // показывает, стоит ли эта кнопка в самом ряду, и переключает её видимость
  // Строки пилюль в том же меню: у них нет «действия», клик по строке и есть
  // переключение видимости (keepOpen — меню не закрывается). Только в обычной
  // шапке: на стене пилюль нет, на мобиле они склеены в один чип
  // В меню попадают только те пилюли, которым в ЭТОМ чате есть что показать:
  // сами они рисуются условно (механика — если команда работала, workflow — пока
  // идёт прогон, fal/glif — если были генерации), и полный каталог в списке врал
  // бы про состав шапки. Скрытая глазиком пилюля из списка не исчезает — её
  // доступность считается по данным, а не по видимости
  const badgeAvailable: Record<ChatBadgeKey, boolean> = {
    mechanic: !!lastMechanic,
    workflow: !!activeWorkflow,
    // Контекст живёт в кольцевой пилюле вместе с лимитами — её ключ cost
    cost: hasContextInfo(ctxEstimate)
      || (isCliProvider ? hasProviderCostInfo(cost, provBalance) : hasClaudeCostInfo(cost, limitWindows)),
    fal: falCost.total > 0,
    glif: glifCost.count > 0,
    // У расхода собственный источник (SpendBadge грузит его сам), снаружи виден
    // только факт, что ходы в чате были
    spend: cost.results > 0,
    // Мобильный чип не раскладывается на части: его «доступность» решает не
    // данные, а сам факт мобильной шапки (см. availableBadges)
    'mobile-pills': true,
  };
  // Превью строки — САМА пилюля в том виде, в каком она стоит в шапке: узнать её
  // по картинке быстрее, чем по названию. Внутри меню превью неинтерактивно
  // (ItemRow гасит указатель), свои поповеры пилюли открывают только из шапки
  const badgePreview = (k: ChatBadgeKey): ReactNode => {
    switch (k) {
      case 'mechanic': return mechanicBadge;
      case 'workflow': return workflowBadge;
      case 'cost': return ringPill(true);
      case 'fal': return <FalCostBadge stats={falCost} isCompact={isCompact} resetKey={session.id} />;
      case 'glif': return <GlifCostBadge stats={glifCost} isCompact={isCompact} resetKey={session.id} />;
      case 'spend': return spendBadge;
    }
  };
  const availableBadges = compact ? [] : isCompact
    // Мобил/планшет: в шапке кольцевая пилюля (контекст+лимиты+медиа), на планшете —
    // ещё и отдельный «Расход токенов». Кольцевой — своя строка с превью (по названию не
    // понять, что внутри составной пилюли). Строка чипа всегда: он условен по данным,
    // но возможность его спрятать не должна зависеть от того, показался ли он в этом чате.
    // ДР-2 (К2): на телефоне плашки расхода в шапке нет — её цифры в шторке чипа,
    // поэтому и строки глазика для неё нет (переключать нечего)
    ? (isMobile
      ? ['mobile-pills'] as ChatBadgeKey[]
      : ['mobile-pills', ...(badgeAvailable.spend ? ['spend' as const] : [])] as ChatBadgeKey[])
    : CHAT_BADGE_ORDER.filter(k => badgeAvailable[k]);
  const badgeItems: OverflowItem[] = availableBadges.map((k, i) => {
    const visible = headerVis.isVisible(k);
    return {
      key: `badge-${k}`,
      // Подпись остаётся именем пилюли — она читается скринридером и служит
      // запасным вариантом, если превью почему-то пустое
      label: CHAT_BADGE_LABELS[k],
      preview: k === 'mobile-pills'
        ? ringPill(true)
        : visible ? undefined : badgePreview(k),
      // Линия перед первой пилюлей отбивает их от действий: выше — что чат умеет,
      // ниже — что показывать в шапке
      separator: i === 0,
      keepOpen: true,
      onClick: () => headerVis.toggle(k),
      action: {
        icon: visible ? <Eye size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} /> : <EyeOff size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />,
        title: visible ? 'Скрыть пилюлю' : 'Показать пилюлю',
        onClick: () => headerVis.toggle(k),
      },
    };
  });
  // Пункты «⋯»: все действия чата. Узкая шапка: «срок» — первым, со значением
  // «осталось 2 ч» (меньше часа — C.warningText); порядок остальных — канонический
  const overflowActionItems: OverflowItem[] = headerActions.map(k => {
    const m = actionMeta(k);
    const denied = actionDenied(k);
    const visible = headerVis.isVisible(k);
    const it: OverflowItem = {
      key: k,
      icon: m.icon,
      label: m.label,
      danger: m.danger,
      disabled: !!denied,
      // Подпись состояния действия (тема: «без темы»/имя) уступает место причине отказа
      sublabel: denied ?? m.sublabel ?? undefined,
      // Теги и срок открывают свои поповеры по якорю «⋯» — сама кнопка исчезнет
      // вместе с меню, и её rect брать было бы неоткуда
      onClick: () => runAction(k, overflowAnchorRef.current ?? undefined),
      action: {
        icon: visible ? <Eye size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} /> : <EyeOff size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />,
        title: visible ? 'Убрать в меню' : 'Показывать кнопкой в ряду',
        onClick: () => headerVis.toggle(k),
      },
    };
    // Ч1 (`menu`): на мобиле «Уведомить, когда готово» — строка-переключатель прямо
    // в шторке (меню не закрывается), сохранение — saveNotify с замком savingNotify.
    // Глазик видимости кнопки в ряду остаётся спутником строки.
    if (isMobile && k === 'notify' && isNotifySupported() && !denied) {
      return {
        key: 'notify',
        icon: notifyOn ? <Bell size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} /> : <BellOff size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />,
        label: 'Уведомить, когда готово',
        toggle: notifyOn,
        disabled: savingNotify,
        onClick: () => saveNotify(!notifyOn),
        action: {
          icon: visible ? <Eye size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} /> : <EyeOff size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />,
          title: visible ? 'Убрать в меню' : 'Показывать кнопкой в ряду',
          onClick: () => headerVis.toggle(k),
        },
      };
    }
    if ((isNarrow || isMobile) && k === 'expiry' && expiryValue) {
      it.label = 'Срок чата';
      it.value = <span style={{ color: expiryUrgent ? C.warningText : C.textSecondary }}>{expiryValue}</span>;
    }
    return it;
  });
  if (isNarrow) {
    const i = overflowActionItems.findIndex(x => x.key === 'expiry');
    if (i > 0) { const [e] = overflowActionItems.splice(i, 1); overflowActionItems.unshift(e); }
  }
  // Ч1 (`menu`): мобильные дополнения шторки «⋯». «Ветка чата» — сервер заводит ветку
  // от последней реплики (якорь знает владелец экрана, onBranchChat) — строкой сразу
  // после «Переименовать». «Приватный чат» — строкой-переключателем сразу после
  // «Уведомить» (границы те же, что у бэка: только автор в общем проекте, включение —
  // до первого сообщения). На десктопном дропдауне их нет: у десктопа ветка — в ленте
  // (кнопка под ответом), приватность — кнопка-тумблер в ряду.
  if (isMobile) {
    const renameIdx = overflowActionItems.findIndex(x => x.key === 'rename');
    if (onBranchChat && renameIdx >= 0) {
      overflowActionItems.splice(renameIdx + 1, 0, {
        key: 'branch', icon: <GitBranch size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />, label: 'Ветка чата',
        disabled: !online,
        sublabel: !online ? 'Нужен интернет' : undefined,
        onClick: () => onBranchChat(),
      });
    }
    if (canShowPrivateChatToggle(session, project, myUserId)) {
      const privateOn = isPrivateChatTo(session, myUserId);
      // Включить нельзя: переписка уже есть (бэк ответил бы 409). Выключить — можно всегда
      const privateBlocked = !privateOn && (hasMessages || (session.messageCount ?? 0) > 0 || !!session.lastMessage);
      // Вставка после «Уведомить» (если тот есть) — иначе сразу после ветки/переименования
      const notifyIdx = overflowActionItems.findIndex(x => x.key === 'notify');
      const at = notifyIdx >= 0 ? notifyIdx + 1 : renameIdx + 1;
      overflowActionItems.splice(at < 0 ? overflowActionItems.length : at, 0, {
        key: 'private', icon: privateOn ? <Lock size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} /> : <Unlock size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />,
        label: 'Приватный чат',
        toggle: privateOn,
        disabled: savingPrivate || privateBlocked,
        sublabel: privateBlocked ? PRIVATE_CHAT_NEEDS_EMPTY : undefined,
        onClick: () => savePrivate(!privateOn),
      });
    }
  }
  const headerOverflow = headerActions.length > 0 ? (
    <ToolbarOverflowMenu title="Ещё" isMobile={isCompact}
      items={[
      ...overflowActionItems,
      // Запасной вход в AI-палитру на телефоне: ⌘K там нет, а круглешок прячется, когда
      // композер растянут во весь экран и места ему не осталось (placeFab, hidden)
      ...(isMobile ? [{
        key: 'ai-hub', icon: <Sparkles size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />, label: 'AI-действия',
        disabled: !!actionDenied('rename'),
        sublabel: actionDenied('rename') ?? undefined,
        onClick: () => window.dispatchEvent(new Event(OPEN_AI_EVENT)),
      }] : []),
      ...badgeItems,
    ] as OverflowItem[]}
      // Триггер-обёртка фиксирует свой rect в ref: теги/срок из меню откроются
      // по нему (кнопка «⋯» скроется вместе с меню, rect из события был бы пуст)
      renderTrigger={({ toggle, ref }) => (
        <span ref={el => {
          ref(el);
          if (el) overflowAnchorRef.current = el.getBoundingClientRect();
        }} style={{ position: 'relative', display: 'inline-flex' }}>
          {/* Имя для скринридера явное: svg у lucide aria-hidden, а title — лишь тултип */}
          <ToolbarIconButton onClick={toggle} ariaLabel={(isNarrow || isMobile) && expiryUrgent ? 'Ещё действия, срок чата истекает' : 'Ещё действия'}>
            <MoreHorizontal size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
          </ToolbarIconButton>
          {/* Узкая шапка/телефон + срок < часа: точка 6 px C.warning — сигнал, что срок ушёл в «⋯» */}
          {(isNarrow || isMobile) && expiryUrgent && (
            <span aria-hidden style={{ position: 'absolute', top: 0, right: 0, width: 6, height: 6, borderRadius: R.full, background: C.warning, border: `1.5px solid ${C.bgPanel}`, pointerEvents: 'none' }} />
          )}
        </span>
      )} />
  ) : null;
  // Ghost-заглушение ряда действий — только на десктопе (класс сам гасится вне
  // hover-media): компактные раскладки получают полную непрозрачность
  // Ч1: «Панели» — вход в шторку панелей владельца экрана (П1) с бейджем числа
  // незафиксированных изменений (panelsBadge). Только мобила: на планшете панельную
  // рельсу ведёт drawer, и второго входа ему не нужно; без владельца (onOpenPanels
  // не задан) кнопки нет вовсе. Порядок ряда — «⋯», затем «Панели».
  const panelsBtn = isMobile && onOpenPanels ? (
    <span style={{ position: 'relative', display: 'inline-flex', flexShrink: 0 }}>
      <ToolbarIconButton onClick={onOpenPanels} ariaLabel="Панели">
        <LayoutGrid size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
      </ToolbarIconButton>
      {!!panelsBadge && panelsBadge > 0 && <CountBadge value={panelsBadge} />}
    </span>
  ) : null;
  const actionBtns = isCompact
    ? <div style={{ display: 'flex', alignItems: 'center', gap: 0, flexShrink: 0 }}>{retitleBtn}{extractBtn}{summaryBtn}{isMobile ? null : privateBtn}{rowActions.map(k => <span key={k} style={{ display: 'flex', flexShrink: 0 }}>{rowNode(k)}</span>)}{wikiHeadless}{headerOverflow}{panelsBtn}</div>
    // На десктопе кнопки — неразрывная группа: при переносе кластера уходят вниз целиком,
    // оставаясь последними у правого края (мышечная память на позицию). Ghost-класс
    // приглушает ряд в покое; «⋯» стоит ВНЕ него — это единственный путь к скрытым
    // действиям, и гасить его нельзя
    : (
      <div style={{ display: 'flex', alignItems: 'center', gap: TB.gap, flexShrink: 0 }}>
        <div className="cc-ghost-actions" style={{ display: 'flex', alignItems: 'center', gap: TB.gap }}>
          {retitleBtn}{extractBtn}{summaryBtn}{privateBtn}
          {rowActions.map(k => <span key={k} style={{ display: 'flex', flexShrink: 0 }}>{rowNode(k)}</span>)}
        </div>
        {wikiHeadless}
        {headerOverflow}
      </div>
    );

  // Правый кластер шапки (бейджи + кнопки) единым flex-элементом: при тесноте узкого
  // десктопа переносится под заголовок ЦЕЛИКОМ (два чистых состояния вместо рваных
  // промежуточных), прижат вправо; внутри себя тоже умеет переноситься. На узких
  // раскладках (мобил/планшет) — однорядный хвост без переноса.
  const rightCluster = (
    <div style={{
      display: 'flex', alignItems: 'center', gap: TB.gap, marginLeft: 'auto', minWidth: 0,
      ...(isCompact ? null : { flexWrap: 'wrap' as const, justifyContent: 'flex-end' as const }),
    }}>
      {feature?.alarm}
      {badgeVisible('mechanic') && mechanicBadge}{badgeVisible('workflow') && workflowBadge}
      {/* При тесноте уступают бейджи (обрезаются слева), а не кнопки действий и не тач-зона
          имени. Не только «мобила с переключателем»: без этого контейника несжимаемая
          пилюля входила в гипотетическую ширину кластера, и тулбар уводил весь кластер
          на вторую строку (дефект 98 px на 360) — уступание должно быть до pack'а. */}
      {hasCostBadges
        ? <div style={{ display: 'flex', alignItems: 'center', gap: TB.gap, minWidth: 0, overflow: 'hidden', justifyContent: 'flex-end' }}>{costBadges}</div>
        : costBadges}
      {actionBtns}
    </div>
  );

  // === Right-click меню шапки (desktop) ===
  // Якорь — точка курсора; состав повторяет ряд действий + AI-действия из палитры.
  // На компакте/таче не вешаем: там нет правой кнопки, а long-press в шапке не нужен
  // (ряд и так весь на экране). Гейт по online — как у кнопок ряда
  const dossierExcluded = !!session.excludeFromDossiers;
  const chatTemporary = session.expiresAfterMinutes != null;
  // AI-действия из палитры: слушатели уже смонтированы в шапке (cc-ai-run)
  const runAi = (action: string) =>
    window.dispatchEvent(new CustomEvent('cc-ai-run', { detail: { action } }));
  // Глазик-спутник строки: показывает, стоит ли эта кнопка в самом ряду шапки,
  // и переключает её видимость. Меню при этом не закрывается (клик гасит всплытие
  // внутри MenuItem.action) — весь набор выставляется одним заходом
  const visAction = (key: string) => ({
    icon: headerVis.isVisible(key)
      ? <Eye size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
      : <EyeOff size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />,
    title: headerVis.isVisible(key) ? 'Убрать в меню' : 'Показывать кнопкой в ряду',
    onClick: () => headerVis.toggle(key),
  });
  const ctxMenuEl = ctxMenu && !isCompact ? (
    <Menu anchor={ctxMenu} onClose={() => setCtxMenu(null)} minWidth={240} maxHeight={340}>
      {canTag && (
        <MenuItem
          icon={<Tags size={15} strokeWidth={2} />}
          label="Теги чата"
          hint={actionDenied('tags') ?? undefined}
          disabled={!!actionDenied('tags')}
          action={visAction('tags')}
          // Меню тегов открывается по тому же якорю: это меню уже закрылось бы,
          // и rect взять неоткуда — фиксируем якорь до закрытия (приём ChatCard)
          onClick={() => { const a = ctxMenu; setCtxMenu(null); setTagMenu(a); }}
        />
      )}
      {/* Тема (M2-B3): путь «Тема → Без темы» и из правого клика — под подписью
          текущее состояние выбора; якорь — у закрывающегося меню (приём тегов) */}
      {subjectAvailable && (
        <MenuItem
          icon={<Layers size={15} strokeWidth={2} />}
          label="Тема"
          hint={subjectHint(session, subjectReg)}
          action={visAction('subject')}
          onClick={() => { const a = ctxMenu; setCtxMenu(null); setSubjectMenu(a); }}
        />
      )}
      {isNotifySupported() && (
        <MenuItem
          icon={notifyOn ? <Bell size={15} strokeWidth={2} /> : <BellOff size={15} strokeWidth={2} />}
          label={notifyOn ? 'Уведомления: включены' : 'Уведомления: выключены'}
          hint={actionDenied('notify') ?? undefined}
          disabled={!!actionDenied('notify')}
          action={visAction('notify')}
          onClick={() => {
            setCtxMenu(null);
            void updateChatFields(session, { notificationsMuted: notifyOn })
              .then(s => onSessionUpdated?.(s))
              .catch(() => showToast('Уведомления', 'Не удалось изменить уведомления чата', 'info'));
          }}
        />
      )}
      {project && (
        <MenuItem
          icon={<History size={15} strokeWidth={2} />}
          label={dossierExcluded ? 'Досье: не сохраняются' : 'Досье: сохраняются'}
          hint={actionDenied('dossier') ?? undefined}
          disabled={!!actionDenied('dossier')}
          action={visAction('dossier')}
          onClick={() => {
            setCtxMenu(null);
            void updateChatFields(session, { excludeFromDossiers: !dossierExcluded })
              .then(s => onSessionUpdated?.(s))
              .catch(e => showToast('История решений', chatFieldsErrorText(e), 'info'));
          }}
        />
      )}
      <MenuItem
        icon={<Hourglass size={15} strokeWidth={2} />}
        label={chatTemporary ? `Хранить: ${formatTimeLeft(session) ?? 'по сроку'}` : 'Срок хранения…'}
        hint={actionDenied('expiry') ?? undefined}
        disabled={!!actionDenied('expiry')}
        action={visAction('expiry')}
        onClick={() => { const a = ctxMenu; setCtxMenu(null); setExpiryMenu(a); }}
      />
      {wikiAvailable && (
        <MenuItem
          icon={<BookOpen size={15} strokeWidth={2} />}
          label="Вики"
          action={visAction('wiki')}
          onClick={() => { const a = ctxMenu; setCtxMenu(null); requestWikiOpen(a); }}
        />
      )}
      {online && hasMessages && (
        <>
          <MenuSep />
          <div style={{ padding: '4px 10px', fontFamily: FONT.mono, fontSize: 10.5, textTransform: 'uppercase', letterSpacing: 0.6, color: C.textMuted }}>
            AI
          </div>
          <MenuItem
            icon={<Pencil size={15} strokeWidth={2} />}
            label="Переименовать по переписке"
            hint={actionDenied('rename') ?? undefined}
            disabled={!!actionDenied('rename')}
            onClick={() => { setCtxMenu(null); runAi('chat.retitle'); }}
          />
          <MenuItem
            icon={<ListChecks size={15} strokeWidth={2} />}
            label="Задачи из чата"
            onClick={() => { setCtxMenu(null); runAi('chat.extract'); }}
          />
          {summaryMenuItem?.render?.({ run: () => { setCtxMenu(null); runAi('chat.summary'); } })}
        </>
      )}
    </Menu>
  ) : null;
  // Пикер срока из right-click меню — по сохранённому якорю (тот же паттерн, что
  // ExpiryButton, но якорь приходит из ctx-меню, а не с собственной кнопки)
  const expiryAt = expiresAt(session);
  // Диалоги действий шапки: ручное переименование и подтверждение удаления.
  // Удаление необратимо, поэтому спрашиваем всегда — как в списке чатов
  const actionDialogsEl = (
    <>
      {renameDialog !== null && (
        <Modal
          width={MODAL_W.form}
          // Ф2 (Д4, правило 3) + Ф3: в ключевом чате действие меняет фичу — это явно и в
          // заголовке, и в пояснении, и в кнопке («Переименовать фичу»); тексты общие с
          // карточкой списка (featureChatRename) — одно подтверждение на оба входа.
          title={titleFeature ? RENAME_FEATURE_UI.title : 'Переименовать чат'}
          onClose={closeRenameDialog}
          footer={
            <ModalActions
              confirmLabel={titleFeature ? RENAME_FEATURE_UI.confirm : 'Сохранить'}
              confirmDisabled={!renameDialog.trim()}
              loading={renameBusy}
              onConfirm={saveRename}
              onCancel={closeRenameDialog}
            />
          }
        >
          {titleFeature && (
            <p style={{ margin: '0 0 10px', fontSize: 12.5, color: C.textSecondary, lineHeight: 1.45 }}>
              {RENAME_FEATURE_UI.explain}
            </p>
          )}
          {/* Enter сохраняет, Esc закрывает — в диалоге с кнопкой «Сохранить»
              клавиша обязана делать то же, что кнопка */}
          <TextField
            autoFocus
            value={renameDialog}
            onChange={setRenameDialog}
            onEnter={saveRename}
            onEscape={closeRenameDialog}
            title={titleFeature ? RENAME_FEATURE_UI.field : 'Название чата'}
          />
          {/* Видимый отказ (Ф3): диалог остаётся открытым с причиной — имя не изменено,
              диалог не закрыт как успех; человек правит и повторяет */}
          {renameError && (
            <p data-testid="chat-rename-error" role="alert"
              style={{ margin: '10px 0 0', fontSize: 12.5, color: C.dangerText, lineHeight: 1.45 }}>
              {renameError}
            </p>
          )}
        </Modal>
      )}
      {/* Выбор темы (M2-B3): десктоп — меню по якорю «⋯», мобила — шторка. Тот же
          примитив, что у списка проекта: «Без темы» и создание одной действие — из тела */}
      {subjectMenu && project && (
        <SubjectPickMenu
          anchor={subjectMenu}
          isMobile={isCompact}
          chat={session}
          registry={subjectReg}
          onClose={() => setSubjectMenu(null)}
          onPick={id => { setSubjectMenu(null); moveSubject({ subjectId: id }); }}
          // Закрытие — только успехом: на отказе выбор остаётся открытым с вводом
          onCreate={name => createSubjectFor(name).then(() => { setSubjectMenu(null); })}
          onRelease={() => { setSubjectMenu(null); moveSubject({ release: true }); }}
        />
      )}
      {deleteAsk && (
        // M2-B3: удаление — подтверждение вводом имени (ChatDeleteDialog, одно на
        // все входы). Промис — кнопка показывает спиннер, пока идёт запрос: удалить
        // чат с транскриптом не мгновенно, гасить диалог раньше ответа — врать про
        // результат. Двойной тап «Удалить» — один запрос: замок до ответа
        // (deleteBusyRef), второй тап в окно замка уходит впустую
        <ChatDeleteDialog
          displayName={session.name ?? 'Новый чат'}
          busy={deleteBusy}
          onConfirm={() => {
            if (deleteBusyRef.current) return Promise.resolve();
            deleteBusyRef.current = true;
            setDeleteBusy(true);
            const del = session.projectId
              ? api.sessions.delete(session.projectId, session.id)
              : api.chats.delete(session.id);
            // Уйти из удалённого чата и обновить список — дело владельца экрана
            return del
              .then(() => { setDeleteAsk(false); onChatDeleted?.(session.id); })
              .catch(e => { setDeleteAsk(false); failToast('Чат', 'Не удалось удалить чат')(e); })
              .finally(() => { deleteBusyRef.current = false; setDeleteBusy(false); });
          }}
          onCancel={() => setDeleteAsk(false)}
        />
      )}
      {/* Ч1: слои мобильной шапки — порталы. Карман по тапу на название: данные
          владельца экрана (pocket), своего списка у шапки нет. Шторка «Контекст и
          расход» по тапу на чип: те же данные, что у поповера чипа (estimate, cost,
          компакт), та же команда сжатия — но в половину экрана */}
      {pocketOpen && pocket && (
        <ChatPocket
          projectName={pocket.projectName}
          projectId={pocket.projectId}
          sessions={pocket.sessions}
          features={pocket.features}
          currentSessionId={session.id}
          onSelectChat={pocket.onSelectChat}
          onClose={() => setPocketOpen(false)}
          onNewChat={pocket.onNewChat}
          onAllChats={pocket.onAllChats}
        />
      )}
      {usageOpen && (
        <ChatUsageSheet
          onClose={() => setUsageOpen(false)}
          estimate={ctxEstimate}
          cost={cost}
          model={session.model}
          // Очередь локальной модели (M2-B3): шторка сама подписывается на живое
          // состояние чата — строка появляется только у чатов на локальной модели
          sessionId={session.id}
          isWaiting={isWaiting}
          isCompacting={isCompacting}
          canCompact={canCompact}
          compactNote={compactNote}
          onCompact={onCompact}
          online={online}
          assistantName={asstName}
          // ДР-2 (К2): срок и расход — в шторке чипа (в шапке их отдельных значков нет)
          expiryText={chatTemporary ? expiryValue ?? 'по сроку' : 'бессрочно'}
          tokens={tokensSpent}
          onOpenSpend={tokensSpent > 0 ? () => {
            setUsageOpen(false);
            openSpend({
              screen: 'analysis',
              filters: [{ dim: 'chat', val: session.id, label: session.name ?? 'этот чат' }],
            });
          } : undefined}
        />
      )}
    </>
  );
  // Меню срока: на мобиле <Menu> сам рендерит боттом-шторку (useIsMobile внутри,
  // Menu.tsx), поэтому гард !isCompact запрещал открытие на телефоне вовсе —
  // тап по «Срок хранения» из шторки «⋯» не открывал ничего (дефект 926cfaf9).
  // Мобильность — та же, что у шторки «⋯» (isCompact, ≤ TABLET_WIDE_MIN−1): иначе
  // на узком планшете (MOBILE_MAX+1 – TABLET_WIDE_MIN−1) «⋯» открывалась шторкой,
  // а срок — карточкой (порог Menu ≤ MOBILE_MAX). R-МОБ-6.
  const ctxExpiryMenuEl = expiryMenu ? (
    <Menu anchor={expiryMenu} onClose={() => setExpiryMenu(null)} minWidth={300} maxHeight={190} isMobile={isCompact}>
      <div style={{ padding: '6px 8px 8px' }}>
        <ExpiryPicker
          value={session.expiresAfterMinutes}
          columns={3}
          onChange={minutes => {
            setExpiryMenu(null);
            if (minutes === (session.expiresAfterMinutes ?? null)) return;
            void updateChatFields(session, { expiresAfterMinutes: minutes })
              .then(s => onSessionUpdated?.(s))
              .catch(() => showToast('Время жизни', 'Не удалось изменить срок жизни чата', 'info'));
          }}
        />
        {expiryAt && (
          <p style={{ margin: '8px 0 0', fontSize: 11.5, color: C.textMuted, lineHeight: 1.4 }}>
            Удалится ~{formatExpiryDate(expiryAt)}, если не будет активности.
          </p>
        )}
      </div>
    </Menu>
  ) : null;

  // Hero-шапка (Islands, десктоп): не тулбар в коробке, а заголовок раздела прямо
  // на холсте — как шапка «Календаря». У персоны слева фото скруглённым квадратом
  // с чётким краем (не в круге); рядом крупная serif-идентификация, справа контролы.
  if (island && !isCompact) {
    // Та же формула, что и в тулбарной шапке — крупным кеглем (minWidth 240:
    // serif-28 при меньшей ширине ломается)
    const heroTitle = titleContent(true);
    return (
      // Полоса снизу — мягкая граница шапки к ленте (как у тулбара, но на холсте).
      // Шапка не растягивается на всю зону: её ширина = колонке ленты чата
      // (CHAT_MAX_W по центру), заголовок стоит над сообщениями.
      // БЕЗ overflow:hidden — поповеры бейджей (контекст, стоимость, участники)
      // выпадают ниже шапки и не должны обрезаться её границей.
      // openBtn обязателен: без него свёрнутый сайдбар не вернуть при открытом чате
      // Подложки и тени нет — шапка стоит прямо на холсте, а границу к ленте держит
      // тонкая линия снизу, как у тулбарной шапки. Стекло мутило дудл-холст, тень
      // поверх него читалась тяжело, поэтому вернулись к простому разделителю.
      // Линия ПРОЗРАЧНАЯ, пока лента в начале: меняется только цвет, место под неё
      // занято всегда — иначе появление черты дёргало бы шапку на пиксель
      <div style={{
        position: 'relative', flexShrink: 0, width: '100%', maxWidth: CHAT_MAX_W, margin: '0 auto',
        boxSizing: 'border-box',
        // Кромка-трекер фичи (feature.edge) заменяет линию: две кромки разом не рисуем
        borderBottom: feature?.edge ? 'none' : `1px solid ${scrolled ? C.borderLight : 'transparent'}`,
        transition: 'border-color 0.18s ease-out',
      }}>
        {/* flexWrap: при узком окне правый кластер уходит второй строкой — остров подрастает */}
        <div
          onContextMenu={e => {
            e.preventDefault();
            setCtxMenu(new DOMRect(e.clientX, e.clientY, 0, 0));
          }}
          style={{ position: 'relative', display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: TB.gap, padding: '12px 18px 10px' }}>
          {openBtn}
          {featureBackEl}
          {heroTitle}
          {rightCluster}
        </div>
        {/* Контекст чата — своей строкой под заголовком, в том же острове: материалы
            стоят над лентой, а не сбоку от неё */}
        {contextBar && <div style={{ padding: '0 18px 10px' }}>{contextBar}</div>}
        {/* Кромка-трекер фичи: нижние 2 px шапки на всю ширину колонки (макет .v5-edge) —
            абсолютная полоса на нижней кромке контейнера (он уже position:relative), а не
            строка после строки контекста: высота шапки от неё не растёт (дефект 04277468) */}
        {feature?.edge && <div data-testid="chat-feature-edge" style={EDGE_ABS}>{feature.edge}</div>}
        {tagMenuEl}
        {ctxMenuEl}
        {ctxExpiryMenuEl}
      {actionDialogsEl}
      </div>
    );
  }

  // Кромка фичи — нижние 2 px шапки (EDGE_ABS): её якорь — последний элемент шапки,
  // тулбар (без строки контекста) или строка контекста. Отдельной строкой в потоке она
  // не становится: высота шапки от кромки не растёт (дефект 04277468).
  const edgeEl = feature?.edge
    ? <div data-testid="chat-feature-edge" style={EDGE_ABS}>{feature.edge}</div>
    : null;
  const toolbarEl = (
    // compact (колонка стены): фон прозрачный — подложку даёт стеклянный остров
    // колонки, плотный тулбар закрывал бы дудл-холст под шапкой. Линия снизу при этом
    // остаётся: она и отделяет шапку от ленты
    // Кромка-трекер фичи — на нижней кромке тулбара (внутри его же высоты), поэтому у тулбара
    // своя линия гасится: две кромки разом не рисуем.
    <Toolbar isMobile={isCompact} noBorder={island || feature?.edge != null} bg={island || compact ? 'transparent' : undefined}
      // Правый клик по шапке — меню действий у курсора (desktop, см. ctxMenuEl)
      onContextMenu={isCompact ? undefined : e => {
        e.preventDefault();
        setCtxMenu(new DOMRect(e.clientX, e.clientY, 0, 0));
      }}
      style={{
        // Цветной левого края больше нет: он был тоном персоны в идентичности,
        // а идентичность V5+ тонирована проектом (цвет — у заголовка, Д6).
        // Линия к ленте — только когда лента прокручена, и тоном мягче обычной границы:
        // это разделитель ВНУТРИ одной поверхности, а не край панели. Место под неё
        // занято всегда (прозрачный цвет), поэтому шапка не дёргается по высоте.
        // На острове (island) границу даёт сама карточка — там своей линии не рисуем;
        // при строке фичи линия переезжает на неё (нижняя кромка шапки — под строкой).
        ...(island || feature?.edge != null ? null : {
          borderBottom: `1px solid ${scrolled ? C.borderLight : 'transparent'}`,
          transition: 'border-color 0.18s ease-out',
        }),
        // Узкий десктоп: фиксированную высоту отпускаем, кластер переносится второй строкой.
        // Компакт (мобил/планшет): явный nowrap — дефолтный flexWrap тулбара (Toolbar.tsx)
        // ронял весь правый кластер на вторую строку при несжимаемой пилюле Ctx: 96+2=98 px
        // вместо 56+2=58 (дефект замера Веры на 360). Однорядность держится на pack'е,
        // уступание внутри ряда — контейником бейджей выше и тач-зоной имени.
        // Высота полной шапки чата (не колонки стены) — 76 px по утверждённому макету
        // V4/V5 (TB.heightDesktop + SP.xl): две строки с воздухом, без переноса.
        // Мобильная и планшетная ветки остаются своими (56, см. Toolbar.tsx).
        // Телефон (isMobile): высота держится жёстко, а не minHeight — тач-цели внутри
        // (переключатель 40, «Назад» 40, стек группы) стоят вплотную к бюджету содержимого,
        // и любой субпиксельный излишек (индикатор хода, стек группы) давал 57 вместо 56
        // (дефект 43063f0a). overflow не трогаем: содержимое не обрезается, а цели остаются
        // 40 px и центрируются. minHeight Toolbar'а остаётся — тест 56 живой.
        ...(isCompact
          ? { flexWrap: 'nowrap' as const, ...(isMobile ? { height: TB.heightMobile } : null) }
          : { flexWrap: 'wrap' as const, height: 'auto', minHeight: compact ? TB.heightDesktop : TB.heightDesktop + SP.xl, padding: `6px ${TB.padX}px` }),
        // Без строки контекста тулбар — последний элемент шапки и якорь абсолютной кромки.
        // С позиционирующим тулбаром работают только anchor-меню (position:fixed на rect
        // якоря) — их координатная система от этого не меняется.
        ...(feature?.edge && !contextBar ? { position: 'relative' as const } : null),
      }}>
      {openBtn}{featureBackEl}{titleEl}{rightCluster}
      {tagMenuEl}
      {ctxMenuEl}
      {ctxExpiryMenuEl}
      {actionDialogsEl}
      {!contextBar && edgeEl}
    </Toolbar>
  );
  if (!contextBar) return toolbarEl;
  // Контекст чата — строкой под тулбаром, до ленты. Кромка-трекер фичи — на нижней кромке
  // шапки: при строке контекста она внутри неё (последний элемент), и собственная линия
  // строки контекста гасится (иначе двойная).
  return (
    <>
      {toolbarEl}
      <div style={{
        position: 'relative', flexShrink: 0, display: 'flex', alignItems: 'center',
        padding: `${SP.xs}px ${isCompact ? TB.padXMobile : TB.padX}px`,
        borderBottom: feature?.edge ? 'none' : `1px solid ${C.border}`,
      }}>
        {contextBar}
        {edgeEl}
      </div>
    </>
  );
}
