import { memo, useState, useCallback, useContext, useEffect, useMemo, useRef, type ReactNode } from 'react';
import { TurnStartStatus } from '../ui/TurnStartStatus';
import { SquareCheck, SquarePen, Check, Copy, AlertCircle, RotateCcw, AlertTriangle, X, Brain, Clock, ScrollText, RefreshCw, ChevronDown, Ban, GitFork, GitBranch, Camera, MonitorSmartphone, Hourglass, MoreHorizontal, Volume2, Cpu } from 'lucide-react';
import type { ChatItem, Persona, ProviderFallbackOption } from '../../types';
import {
  splitFallbackOptions, formatSubscriptionMeta, providerSwitchReasonLabel, modelSwitchHeadline,
  providerAvailabilityFromBalance, splitByAvailability, nearestReturn,
  providersPlural, fmtReturnTime, invalidateExhaustedVerdict, filterFallbackOptions,
} from '../../lib/providerLimit';
import type { ProviderAvailabilityVerdict } from '../../lib/providerLimit';
import { api } from '../../lib/api';
import type { TodoItem } from '../../hooks/useSessionArtifacts';
import type { Mode } from '../../lib/modes';
import { TodoList } from './TodoList';
import { useFeatureRunsSnapshot } from '../../lib/featureRuns';
import { C, FONT, SHADOW, R, FS, SP, TB } from '../../lib/design';
import { ICON_SIZE, ICON_STROKE } from '../ui/icons';
import { useSpheres } from '../../lib/useSpheres';
import { isZoneRefusal, OPEN_COMPANION_PICKER_EVENT } from '../../lib/personaZone';
import { prunedHeadline, prunedDetails, prunedIcon } from '../../lib/contextPruned';
// Факты движка в ленте (H5F): подпись ключа харнесса — из общего каталога lib/harnessChoice
import { HARNESS_REFERENCE, harnessLabel } from '../../lib/harnessChoice';
import { Button } from '../ui/Button';
import { Notice } from '../ui/Notice';
import { authorTimeLabel } from '../../lib/feedDays';
import { useIsMobile } from '../../lib/breakpoints';
import { useModelLabel } from '../../lib/models';
import { MessageAuthorLine } from '../../features/projects/members/MessageAuthorLine';
import { formatPostTime, formatPostTimeFull } from '../../lib/postTime';
import { relPathTree, stripRootTree } from '../../lib/paths';
import { projectRouteOf } from '../../lib/deviceAgent';
import { hasUltraworkKeyword } from '../../lib/ultrawork';
import { detectTeamMechanic, describeTeamTurn } from '../../features/team/teamMechanics';
import { TeamTurnRequest } from '../../features/team/TeamTurnCard';
import { stripTeamMechanicMarkers, TeamMechanicOfferCard, type TeamMechanicOffer } from '../../features/team/TeamMechanicOffer';
import {
  stripProjectPresetMarkers, ProjectPresetOfferCard, type PresetCardState,
} from '../../features/onboarding/ProjectPresetOffer';
import { stripVoiceMarker, speak, stopSpeaking } from '../../lib/tts';
import { AnswerMoreSheet } from './AnswerMoreSheet';
import { VoiceDigestNote, parseVoiceDigest } from './VoiceDigestNote';
import { useContextPersona } from '../../lib/contextPersona';
import { useSlotItem } from '../../lib/subsystems/registry';
import type { ChatItemSaveNoteCtx, ChatItemFileChangedApi, ChatItemToolCtx } from '../../lib/subsystems/registryCore';
import { ChatProjectContext, ChatTreePathContext, ChatSessionContext, PersonaContext, SpeakingItemContext, useAssistantName } from './contexts';
import { PromptSnapshotDialog } from '../../features/chat/PromptSnapshotDialog';
import { PersonaAvatar } from '../../components/personas/PersonaAvatar';
import { RootsAddHint } from '../../features/desktop/AgentCommands';
import { isRootNotAllowed } from '../../lib/agentInstall';
import { AGENT_COLORS } from '../AgentSelector';
import { MessageOriginChip } from '../MessageOriginChip';
import { getPersonaById, usePersonasVersion, ensurePersonasLoaded } from '../../lib/personas';
import { personaLabel } from '../../lib/personaDisplay';
import { MarkdownContent } from './MarkdownContent';
import { CollapsibleMarkdownBody } from './AgentContentBlocks';
import { parseDelegationReport } from '../../lib/delegationReport';
import { detectAutoCommand, isCancelCommand } from '../../lib/autoCommand';
import { DelegationReportCard } from './DelegationReportCard';
import { AttachmentThumb } from './AttachmentThumb';
import { ToolUseView, HEAD_GAP, CHEVRON_W } from './ToolUseView';
import { PersonaAskView, isPersonaAsk } from './PersonaAskView';
import { PersonaTaskView, isAgentToolUse } from './PersonaTaskView';
import { WidgetView, isWidgetShow } from './WidgetView';
import { TaskRunExecutorView, isTasksCreate, isTasksRunExecutor } from './TaskCreatedView';
import { FeatureWorkflowConfirmedCard } from './FeatureWorkflowConfirmedCard';
import type { ActivityEntry } from './timeline';
import { AskQuestionView } from './AskQuestionView';
import { PlanReviewView } from './PlanReviewView';
import { TeamPlanView } from './TeamPlanView';
import { StageResultCard } from './StageResultCard';
import { TeamEscalationView } from './TeamEscalationView';
import { teamPlanningDoneText } from '../../lib/teamImplement';
import { FLAGS, useFeature } from '../../lib/featureFlags';
import { missReasonLabel } from '../../lib/promptCache';

// K-1/n-1 (360): поле справа у строки пилюли — по тач-размеру (TB.iconHitMobile, 40 px),
// чтобы правый край строки не заходил под плавающий аватар (FAB) на 4 px.
const PILL_ROW_RIGHT_PAD = TB.iconHitMobile;

// Единая высота строки «Размышления» (дефект «лента дёргается при исчезновении строки
// статуса хода», 6bf8053c): ряд точек (стриминг, текст ещё не накоплен) и строка-триггер
// «Размышление» всегда одной высоты — переход «точки → текст» не меняет высоту ленты,
// и в этот момент лента не теряет пиксели.
const THINKING_ROW_H = 24;

// Подвал хода: подтверждение в подсказке к строке про промах кэша (шаг F-2, кэш промпта). Формулировка — польза, не техника: человек понимает, что кэш
// пересобирается сам и следующий ход снова тёплый — промах не поломка. Ключи —
// те же причины, что в карте подписей lib/promptCache; незнакомая — общий текст.
const CACHE_MISS_HINT: Record<string, string> = {
  systemChanged: 'Системный промпт изменился — кэш собирается заново. Это нормально: следующий ход снова попадёт в кэш.',
  messagesChanged: 'История сообщений изменилась — кэш пересобирается. Это нормально: следующий ход снова попадёт в кэш.',
  previousMessageNotFound: 'Срок жизни кэша истёк — он соберётся заново на следующем ходе. Это нормально.',
  toolsChanged: 'Набор инструментов изменился — кэш пересобирается. Это нормально: следующий ход снова попадёт в кэш.',
  modelChanged: 'Сменилась модель — у каждой модели свой кэш. Это нормально: следующий ход соберёт его заново.',
  unavailable: 'Причина промаха не определена. Кэш пересобирается сам — следующий ход снова тёплый.',
};

// Разбор input инструмента TodoWrite → пункты чек-листа (каждый вызов несет полный список)
function parseTodoWriteInput(input: unknown): TodoItem[] {
  const t = (input as { todos?: unknown } | null)?.todos;
  return Array.isArray(t) ? (t as TodoItem[]) : [];
}

// Карточка плана задач. Решение Андрея 23.10: в чате с фичей живая карточка «План хода»
// не показывается вовсе — статус и сигналы даёт баннер; в ленте остаются только
// строки-снимки прошлых планов. Два вида:
// 1. Живая (isCurrentPlan) + есть фичи → ничего (карточки нет).
// 2. Живая (isCurrentPlan) + без фич → полный чек-лист (прежний вид, байт-в-байт).
// 3. Прошлые (!isCurrentPlan) → строка-снимок «› ☑ План хода N/M · HH:MM · снимок»,
//    раскрытие по клику (локальный state, aria-expanded), тело — TodoList того хода.
function TodoPlanView({ todos, isMobile, isCurrentPlan, ts }: {
  todos: TodoItem[];
  isMobile: boolean;
  isCurrentPlan: boolean;
  ts?: number;
}) {
  const sessionId = useContext(ChatSessionContext);
  const runs = useFeatureRunsSnapshot(sessionId);
  const [expanded, setExpanded] = useState(false);
  if (todos.length === 0) return null;
  const done = todos.filter(t => t.status === 'completed').length;
  const hasFeatures = runs.length > 0;

  // 1. Живая + фичи: живой карточки нет вовсе (решение Андрея 23.10): статус и сигналы
  //    даёт баннер; в ленте остаются только снимки прошлых планов (ветка 3 ниже).
  if (isCurrentPlan && hasFeatures) return null;

  // 2. Живая + без фич: прежний полный чек-лист (байт-в-байт).
  if (isCurrentPlan) {
    return (
      <div style={{
        border: `1px solid ${C.borderLight}`, borderRadius: 12, background: C.bgWhite,
        overflow: 'hidden', boxShadow: SHADOW.card,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '10px 13px', borderBottom: `1px solid ${C.divider}` }}>
          <SquareCheck size={15} color={C.accent} strokeWidth={2} style={{ flexShrink: 0 }} />
          <span style={{ fontFamily: FONT.serif, fontSize: 14, fontWeight: 700, color: C.textHeading }}>План хода</span>
          <span style={{ marginLeft: 'auto', fontFamily: FONT.mono, fontSize: 11, color: C.textMuted }}>
            {done}/{todos.length}
          </span>
        </div>
        <div style={{ padding: '7px 13px 10px' }}>
          <TodoList todos={todos} />
        </div>
      </div>
    );
  }

  // 3. Прошлая карточка: строка-снимок, раскрытие по клику. Выполненный план — свёрнутая
  //    строка «План выполнен · N из M» (находка 1.5 п.3): он больше не спорит с итогом
  //    полным чек-листом. Незавершённый — прежний снимок со временем и пометкой «снимок».
  //    Переключатель — Button с aria-expanded (самодельный <button> гайд запрещает).
  const timeLabel = authorTimeLabel(ts);
  const planDone = done === todos.length;
  return (
    <div style={{
      border: `1px solid ${C.borderLight}`, borderRadius: R.xl, background: C.bgWhite,
      overflow: 'hidden', boxShadow: SHADOW.card,
    }}>
      <Button
        variant="secondary"
        size="sm"
        fullWidth
        dataTestId="chat-plan-toggle"
        ariaExpanded={expanded}
        onClick={() => setExpanded(e => !e)}
        leftIcon={<SquareCheck size={ICON_SIZE.xs} color={planDone ? C.success : C.accent} strokeWidth={ICON_STROKE} style={{ flexShrink: 0 }} />}
        style={{
          justifyContent: 'flex-start', gap: SP.sm,
          padding: `${SP.md}px ${SP.lg}px`, background: 'transparent',
          minHeight: isMobile ? TB.iconHitMobile : undefined,
        }}
      >
        <span style={{ fontFamily: FONT.serif, fontSize: FS.base, fontWeight: 600, color: C.textHeading, whiteSpace: 'nowrap' }}>
          {planDone ? 'План выполнен' : 'План хода'}
        </span>
        <span style={{ fontFamily: FONT.mono, fontSize: FS.xs, color: C.textMuted, whiteSpace: 'nowrap' }}>
          {planDone ? `· ${done} из ${todos.length}` : `${done}/${todos.length}`}
        </span>
        {!planDone && timeLabel && (
          <span style={{ fontFamily: FONT.mono, fontSize: FS.xs, color: C.textMuted, whiteSpace: 'nowrap' }}>
            · {timeLabel}
          </span>
        )}
        {!planDone && (
          <span style={{ fontFamily: FONT.mono, fontSize: FS.xs, color: C.textMuted, whiteSpace: 'nowrap' }}>
            · снимок
          </span>
        )}
        <ChevronDown size={ICON_SIZE.xs} color={C.textMuted} style={{ marginLeft: 'auto', flexShrink: 0 }} />
      </Button>
      {expanded && (
        <div style={{ padding: `${SP.sm}px ${SP.lg}px ${SP.md}px`, borderTop: `1px solid ${C.divider}` }}>
          <TodoList todos={todos} />
        </div>
      )}
    </div>
  );
}

// Карточка запроса разрешения. Пока решения нет — акцентная карточка с кнопками
// (Ч2: на мобиле «Запретить» и «Разрешить» по 48, «Разрешать всегда» отдельной
// строкой); после решения сворачивается в компактную строку с вердиктом, содержимое
// (команда/путь) раскрывается по клику. Карточка, на которую уже ответили (в том
// числе с другого устройства — resolved пришёл событием хаба), кнопок не показывает.
// export — для теста гонки двойного тапа (FeedActionsMobile.test.tsx).
export function PermissionRequestView({ item, online, onAllow, onDeny, onAllowAlways }: {
  item: Extract<ChatItem, { kind: 'permission_request' }>;
  online: boolean;
  // Обработчики могут возвращать промис (useSession.allowPermission асинхронен):
  // карточка ждёт его, чтобы держать кнопки заблокированными до ответа сервера
  onAllow: (requestId: string) => void | Promise<unknown>;
  onDeny: (requestId: string) => void | Promise<unknown>;
  // Имя инструмента идёт вторым аргументом: скоуп разрешения — инструмент целиком,
  // и владелец списка постоянных разрешений узнаёт его только отсюда
  onAllowAlways: (requestId: string, toolName: string) => void | Promise<unknown>;
}) {
  const [open, setOpen] = useState(false);
  const project = useContext(ChatProjectContext);
  const treePath = useContext(ChatTreePathContext);
  const asstName = useAssistantName();
  const isMobile = useIsMobile();
  // Гонка двойного тапа (Ч2): гейт — ref, не state: два тапа приходят до перерендера,
  // state не успевает заблокировать второй. Блокировка снимается в finally — при
  // отказе кнопки снова активны (тост-ошибку показывает вызывающий, ChatPanel)
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const respond = async (act: () => void | Promise<unknown>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    // Отказ не гасим молча для человека — тост показывает вызывающий (ChatPanel/useSession);
    // здесь важно только снять блокировку, чтобы кнопки снова стали активны
    try { await act(); } catch { /* отказ обработан выше по стеку */ } finally { busyRef.current = false; setBusy(false); }
  };

  // Что именно собирается выполнить Claude — команда/путь/аргументы
  const detail = (() => {
    const inp = item.toolInput as Record<string, unknown> | null;
    if (!inp) return '';
    if (typeof inp.command === 'string') return stripRootTree(inp.command, project?.rootPath, treePath);
    if (typeof inp.file_path === 'string') return relPathTree(inp.file_path, project?.rootPath, treePath);
    if (typeof inp.path === 'string') return relPathTree(inp.path, project?.rootPath, treePath);
    try { const s = JSON.stringify(inp, null, 2); return s === '{}' ? '' : s; } catch { return ''; }
  })();
  // Консольная команда (Bash/shell) → тёмный «терминал»; прочее (путь файла и т.п.) → светлая панель
  const pn = item.toolName.toLowerCase();
  const isConsoleReq = pn.startsWith('bash') || pn.includes('shell');
  const detailBlock = (
    <div style={{
      background: isConsoleReq ? C.termBg : C.outputBg,
      border: isConsoleReq ? 'none' : `1px solid ${C.outputBorder}`,
      borderRadius: 7, padding: '8px 11px',
      color: isConsoleReq ? C.termText : C.textPrimary, fontFamily: FONT.mono,
      fontSize: 12, lineHeight: 1.5,
      whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: 180, overflow: 'auto',
    }}>
      {detail || item.toolName}
    </div>
  );

  if (item.resolved) {
    const denied = item.decision === 'denied';
    const verdict = item.decision === 'allowed' ? 'разрешено'
      : item.decision === 'always' ? 'разрешено всегда в этом чате'
      : denied ? 'отклонено' : 'решение принято';
    return (
      <div style={{ border: `1px solid ${C.borderLight}`, borderRadius: 12, background: C.bgWhite }}>
        <div
          onClick={() => setOpen(o => !o)}
          style={{ display: 'flex', alignItems: 'center', gap: 7, padding: '7px 12px', cursor: 'pointer', userSelect: 'none' as const }}
        >
          {denied
            ? <X size={13} color={C.danger} strokeWidth={2.5} style={{ flexShrink: 0 }} />
            : <Check size={13} color={item.decision ? C.success : C.textMuted} strokeWidth={2.5} style={{ flexShrink: 0 }} />}
          <span style={{ flex: 1, fontSize: 12, color: C.textSecondary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            Разрешение: <span style={{ fontWeight: 600, color: C.textPrimary }}>{item.toolName}</span>
            {' — '}{verdict}
          </span>
          <span style={{
            display: 'inline-block', fontSize: 10, color: C.textMuted, flexShrink: 0,
            transform: open ? 'rotate(0deg)' : 'rotate(-90deg)', transition: 'transform 0.15s',
          }}>▾</span>
        </div>
        {open && <div style={{ padding: '0 12px 10px' }}>{detailBlock}</div>}
      </div>
    );
  }

  return (
    <div style={{
      border: `1px solid ${C.accentMuted}`, borderLeft: `3px solid ${C.accent}`,
      borderRadius: 12, padding: '13px 14px', background: C.accentLight,
    }}>
      <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 4, color: C.textHeading }}>
        Запрос разрешения
      </div>
      <div style={{ fontSize: 12, color: C.textSecondary, marginBottom: 10 }}>
        {asstName} хочет выполнить <span style={{ fontWeight: 600 }}>{item.toolName}</span>:
      </div>
      <div style={{ marginBottom: 12 }}>{detailBlock}</div>
      {online ? (
        <>
          {/* Ч2: порядок действий — по спеке (screens-chat.md `ask`): сначала «Запретить»,
              затем «Разрешить»; на мобиле обе по 48 (Button lg), «Разрешать всегда» —
              отдельной строкой, чтобы не нажать его случайно рядом с главными */}
          <div style={{ display: 'flex', gap: 8 }}>
            <Button
              variant="secondary"
              size={isMobile ? 'lg' : 'md'}
              disabled={busy}
              dataTestId="perm-deny"
              style={{ flex: 1 }}
              onClick={() => void respond(() => onDeny(item.requestId))}
            >
              Запретить
            </Button>
            <Button
              variant="primary"
              size={isMobile ? 'lg' : 'md'}
              disabled={busy}
              dataTestId="perm-allow"
              style={{ flex: 1 }}
              onClick={() => void respond(() => onAllow(item.requestId))}
            >
              Разрешить
            </Button>
          </div>
          <Button
            variant="ghost"
            size={isMobile ? 'md' : 'xs'}
            fullWidth
            disabled={busy}
            dataTestId="perm-allow-always"
            // Разрешение постоянное (переживает перезапуск) — где его снять, говорим сразу,
            // чтобы «навсегда» не оказалось дорогой в один конец
            title={`«${item.toolName}» будет выполняться в этом чате без вопроса. Снять — в меню режима прав над полем ввода`}
            style={{ marginTop: 8, color: C.accent }}
            onClick={() => void respond(() => onAllowAlways(item.requestId, item.toolName))}
          >
            Всегда разрешать «{item.toolName}» в этом чате
          </Button>
        </>
      ) : (
        <div style={{ fontSize: 12, color: C.textMuted }}>Недоступно офлайн</div>
      )}
    </div>
  );
}

// Компактная строка изменённого файла — для использования внутри общего контура
// блока действий (рядом с карточками инструментов). Один ритм со строкой ToolUseView.
// Справа — откуда правка: «в чате» (этот чат) или «вне чата» (дерево поменяли снаружи). Кнопки
// «Откатить» в строке нет — откат в просмотрщике файла. Правый край — как у шапки карточки
// инструмента: метка прижата вправо в слоте по «вне чата», за ней пустое место шеврона и запас
// под полосу прокрутки, так что «в чате» кончается на одной вертикали с «готово»/«идёт»
const FILE_ORIGIN_W = '8.5ch';

export const FileChangedRow = memo(function FileChangedRow({ item, onOpenFile }: {
  item: Extract<ChatItem, { kind: 'file_changed' }>;
  online: boolean;
  onOpenFile?: (path: string) => void;
}) {
  const project = useContext(ChatProjectContext);
  const treePath = useContext(ChatTreePathContext);
  const relativePath = relPathTree(item.path, project?.rootPath, treePath);
  return (
    <div style={{ padding: `3px ${SP.sm}px 3px 0`, display: 'flex', alignItems: 'center', gap: HEAD_GAP }}>
      <span style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0, color: C.accent }}>
        <SquarePen size={13} strokeWidth={2} style={{ flexShrink: 0 }} />
      </span>
      <span onClick={() => onOpenFile?.(item.path)}
        style={{ fontFamily: FONT.mono, fontSize: 12.5, flex: 1, color: C.textPrimary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', cursor: onOpenFile ? 'pointer' : 'default', direction: 'rtl', textAlign: 'left' }}>
        {relativePath}
      </span>
      <span style={{ fontSize: 11.5, color: C.diffAddText, fontFamily: FONT.mono, flexShrink: 0 }}>+{item.added}</span>
      <span style={{ fontSize: 11.5, color: C.diffRemText, fontFamily: FONT.mono, flexShrink: 0 }}>-{item.removed}</span>
      <span style={{ fontSize: 11, color: C.textMuted, flexShrink: 0, minWidth: FILE_ORIGIN_W, textAlign: 'right' }}>
        {item.external ? 'вне чата' : 'в чате'}
      </span>
      <span aria-hidden style={{ width: CHEVRON_W, flexShrink: 0 }} />
    </div>
  );
});

// Насколько строка действий опущена под пузырь. Тем же числом посты с этой строкой
// раздвигаются по вертикали (POST_BAR_GAP), иначе всплывающая строка ложилась бы
// на следующий пост — лента идёт с gap 2px.
const POST_BAR_H = 20;
// Зазор чуть меньше высоты строки: она заезжает в поле соседнего поста на пару
// пикселей, но всплывает поверх (zIndex) и читаться это не мешает
const POST_BAR_GAP = POST_BAR_H - 5;

// Строка под постом: сначала действия, потом модель, потом время. Ни фона, ни рамки —
// это подпись к посту, а не элемент управления: заметной она становится только под
// курсором. Держится оверлеем (`position:absolute` ПОД пузырём), поэтому места в ленте
// не занимает и посты не раздвигает.
// align — с какой стороны прижата: ответы ассистента идут слева, пузыри человека справа.
function PostActionBar({ align = 'left', children }: {
  align?: 'left' | 'right'; children?: React.ReactNode;
}) {
  return (
    <div className="cc-actions" style={{
      position: 'absolute', bottom: -POST_BAR_H, [align]: 4, zIndex: 2,
      display: 'flex', alignItems: 'center', gap: 7,
      // Ширина по содержимому, а не по пузырю: панель — оверлей, места в ленте не
      // занимает, а «100%» резало подпись у коротких сообщений («16 мин наз…»).
      // Прижата к своему краю, поэтому растёт внутрь ленты, а не за её пределы.
      width: 'max-content', maxWidth: '92vw', whiteSpace: 'nowrap',
    }}>
      {children}
    </div>
  );
}

// Мета поста — модель и время простым текстом. Оба слагаемых необязательны: старая
// история их не несёт, и тогда под постом остаются одни действия.
// Имя модели — вход в шторку «что она получила»: отдельная иконка в панели действий
// была лишней, а связка «модель → её контекст» читается сама собой. Без имени модели
// (старая история) вместо него показывается иконка.
function PostMeta({ model, ts, promptSnapshotId, turnContextTokens, turnCache }: {
  model?: string; ts?: number; promptSnapshotId?: string;
  turnContextTokens?: number | null;
  turnCache?: { read: number; creation: number } | null;
}) {
  const label = useModelLabel(model);
  const time = formatPostTime(ts);
  const timeFull = formatPostTimeFull(ts);
  const sessionId = useContext(ChatSessionContext);
  const project = useContext(ChatProjectContext);
  const [snapshotOpen, setSnapshotOpen] = useState(false);
  const canOpen = !!(promptSnapshotId && sessionId);
  if (!model && !time && !canOpen) return null;
  return (
    <span style={{
      display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0,
      fontFamily: FONT.sans, fontSize: 11, color: C.textMuted, whiteSpace: 'nowrap',
    }}>
      {model && (canOpen ? (
        <button onClick={() => setSnapshotOpen(true)}
          title={`${label} — показать, что она получила`}
          style={{
            display: 'inline-flex', alignItems: 'center', gap: 3, minWidth: 0,
            background: 'none', border: 'none', padding: 0, cursor: 'pointer',
            fontFamily: 'inherit', fontSize: 'inherit', color: 'inherit',
          }}
          {...postIconHover}>
          <Brain size={12} strokeWidth={2} style={{ flexShrink: 0 }} />
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{label}</span>
        </button>
      ) : (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3, minWidth: 0 }}
          title={`Модель этого ответа: ${label}`}>
          <Brain size={12} strokeWidth={2} style={{ flexShrink: 0 }} />
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{label}</span>
        </span>
      ))}
      {/* Модель неизвестна (история до появления поля) — вход остаётся иконкой */}
      {!model && canOpen && (
        <button onClick={() => setSnapshotOpen(true)} style={postIconBtn}
          title="Что получила модель" aria-label="Что получила модель" {...postIconHover}>
          <ScrollText size={13} strokeWidth={2} style={{ flexShrink: 0 }} />
        </button>
      )}
      {snapshotOpen && sessionId && promptSnapshotId && (
        <PromptSnapshotDialog sessionId={sessionId} snapshotId={promptSnapshotId}
          projectId={project?.id ?? null}
          contextTokens={turnContextTokens} turnCache={turnCache}
          onClose={() => setSnapshotOpen(false)} />
      )}
      {time && (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}
          title={timeFull ?? undefined}>
          <Clock size={12} strokeWidth={2} style={{ flexShrink: 0 }} />
          {time}
        </span>
      )}
    </span>
  );
}

// Кнопка в строке действий поста — общая для ответа ассистента и пузыря человека.
// Без заливки и рамки: подсветка только цветом иконки, чтобы строка читалась как
// подпись, а не как ряд кнопок.
// Тап-цель 40×40 (дефект 3e02c624): визуальные иконки 13–14 px (Copy 13, Check 14,
// GitBranch 13), 20 был footprint'ом прежней кнопки в ряду; зона нажатия расширена
// до 40 отрицательным margin — footprint в ряду прежний (20 + gap 7), а палец попадает.
// Верхние 10 px зоны отрезаны clip-path (хвост R-QA4): панель действий стоит на
// bottom:-20 при высоте 20 — её верх совпадает с низом пузыря, а кнопка с margin:-10
// на 10 px заходила бы на пузырь, и тап по этой полосе после тап-раскрытия вызывал
// копирование вместо тапа по пузырю. Срез невидим: иконки 13–14 px по центру 40-px
// кнопки начинаются ниже 10-px полосы. На тач панель действий скрыта до тапа по
// посту (pointer-events:none, index.css .cc-actions), так что расширенная зона не
// перехватывает нажатия до раскрытия; на десктопе панель проявляется по hover,
// центр иконки по-прежнему приходит своей кнопке.
const postIconBtn: React.CSSProperties = {
  display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
  width: 40, height: 40, margin: -10, borderRadius: 5, border: 'none', background: 'none',
  color: C.textMuted, cursor: 'pointer', fontFamily: 'inherit', padding: 0,
  clipPath: 'inset(10px 0 0 0)',
};

// Наведение подсвечивает саму иконку (заливки нет)
const postIconHover = {
  onMouseEnter: (e: React.MouseEvent<HTMLButtonElement>) => { e.currentTarget.style.color = C.textHeading; },
  onMouseLeave: (e: React.MouseEvent<HTMLButtonElement>) => { e.currentTarget.style.color = C.textMuted; },
};

// Тап по посту на мобиле раскрывает панель действий (на десктопе — hover, это CSS).
// Тап по ссылке/кнопке/коду и тап, завершающий выделение текста, не считаем — иначе
// панель дёргалась бы при обычном чтении и копировании.
function usePostTap() {
  const [tapped, setTapped] = useState(false);
  const handleTap = (e: React.MouseEvent) => {
    if ((e.target as HTMLElement).closest('a, button, input, textarea, pre, code')) return;
    if (window.getSelection()?.toString()) return;
    setTapped(t => !t);
  };
  return { tapped, handleTap };
}

// Кнопка «Скопировать» с отметкой об успехе — одинаково нужна обоим видам постов
function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    navigator.clipboard?.writeText(text)
      .then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); })
      .catch(() => {});
  };
  return (
    <button onClick={copy} style={postIconBtn} title={copied ? 'Скопировано' : label} aria-label={label}
      {...postIconHover}>
      {copied
        ? <Check size={14} color={C.success} strokeWidth={3} style={{ flexShrink: 0 }} />
        : <Copy size={13} strokeWidth={2} style={{ flexShrink: 0 }} />}
    </button>
  );
}

// Кнопка «Ветвление» (фича chat-branch). Заводит новый чат с копией истории до якорного
// user_message: под ответом ассистента — include='turn' (ветка с ходом целиком), под
// сообщением человека — include='beforePrompt' (ветка без него, его текст ляжет в композер
// новой ветки черновиком). Локальный pending держит disabled на время запроса, чтобы двойной
// клик не заводил две ветки с двумя копиями транскрипта — серверной идемпотентности нет.
// onClick обязан сам показывать ошибки пользователю (тостом); исключение из onClick кнопка
// не обрабатывает, чтобы ChatPanel держал единый поток сообщений об отказе.
function BranchButton({ onClick, label }: { onClick: () => Promise<unknown>; label: string }) {
  const [pending, setPending] = useState(false);
  const handleClick = useCallback(async () => {
    if (pending) return;
    setPending(true);
    try {
      await onClick();
    } finally {
      setPending(false);
    }
  }, [pending, onClick]);
  return (
    <button onClick={handleClick} disabled={pending}
      style={{ ...postIconBtn, opacity: pending ? 0.5 : 1, cursor: pending ? 'default' : 'pointer' }}
      title={label} aria-label={label} {...postIconHover}>
      <GitBranch size={13} strokeWidth={2} style={{ flexShrink: 0 }} />
    </button>
  );
}

// Пузырь сообщения человека: та же панель по hover, но короче — копирование и время
// (модель к своему сообщению отношения не имеет). Вынесен из switch, потому что
// копирование и тап держат состояние, а хуки внутри case недопустимы.
// Кнопки «что получила модель» тут нет намеренно: она описывает ход целиком и живёт
// под ответом — там вопрос «на основании чего это написано» и возникает
// Экспортирован для слоя «Отправляется…» (LS-1, LocalSendList): неподтверждённая реплика
// рисуется тем же пузырём, чтобы после исхода она не «меняла облик».
export function UserMessageBubble({ text, ts, onBranch, children, actions = true }: {
  text: string; ts?: number;
  // Заводит ветку ДО этого сообщения пользователя; undefined = кнопка скрыта
  // (нет фичи или чат без user_messages)
  onBranch?: () => Promise<unknown>;
  children: React.ReactNode;
  // Строка действий под пузырём (копирование, ветвление, время). false — слой
  // «Отправляется…»: реплика ещё не отправлена, копировать и ветвиться не от чего
  actions?: boolean;
}) {
  const { tapped, handleTap } = usePostTap();
  return (
    <div className={`cc-msg${tapped ? ' cc-msg--tapped' : ''}`} onClick={handleTap}
      style={{
        position: 'relative', maxWidth: '100%', marginBottom: actions ? POST_BAR_GAP : 0,
        background: C.bgWhite, color: C.textPrimary,
        border: `1px solid ${C.borderLight}`, boxShadow: SHADOW.card,
        borderRadius: '18px 18px 4px 18px', padding: '12px 17px', fontSize: 14,
      }}>
      {children}
      {/* Прижата вправо — по стороне, с которой стоит сам пузырь человека */}
      {actions && (
        <PostActionBar align="right">
          {onBranch && (
            <BranchButton onClick={onBranch} label="Ветвление от этого сообщения" />
          )}
          <CopyButton text={text} label="Скопировать сообщение" />
          <PostMeta ts={ts} />
        </PostActionBar>
      )}
    </div>
  );
}

// Кнопка мобильного ряда действий под ответом (Ч2): цель 40×40, иконка по центру.
// Бокс задан явно (width/height 40) — тесты читают его из style (c2: каждое ≥ 40×40)
function MobileActionBtn({ label, onClick, active, children }: {
  label: string; onClick: () => void; active?: boolean; children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      style={{
        width: 40, height: 40, flexShrink: 0, padding: 0,
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        border: 'none', borderRadius: R.md, background: 'none',
        color: active ? C.accent : C.textMuted, cursor: 'pointer',
      }}
    >
      {children}
    </button>
  );
}

// Ответ ассистента. Десктоп: панель «мета + Копировать/В заметку/Повторить» — оверлеем
// у нижней кромки, fade-in по hover. Мобайл (Ч2, screens-chat.md `feed`): статический
// ряд под ответом — четыре цели по 40 (копировать, ветка, озвучить, «⋯»), мета
// «модель · время» справа и режется первой; редкое (markdown, снимок промпта,
// стоимость) — в шторке «Ответ» (AnswerMoreSheet).
function TextMessageView({ text, online, onRetry, onBranch, streaming, model, ts, promptSnapshotId, turnContextTokens, turnCache, lead, footer }: {
  text: string; online: boolean; onRetry: () => void; onBranch?: () => Promise<unknown>;
  streaming?: boolean;
  model?: string; ts?: number; promptSnapshotId?: string; turnContextTokens?: number | null;
  turnCache?: { read: number; creation: number } | null;
  // Плавающий элемент над текстом (аватар автора в персон-чате): первые строки ответа
  // обтекают его справа, дальше текст идёт полной шириной — под аватаром не копится
  // пустая полоса на всю высоту длинного сообщения
  lead?: ReactNode;
  // Хвост ВНУТРИ пузыря (выжимка для озвучки). Не сиблингом снаружи: у обёртки снизу
  // marginBottom под абсолютную строку действий, и блок за ней читался бы отдельной
  // карточкой ленты, а не концом этого ответа
  footer?: ReactNode;
}) {
  // «В заметку» — вклад слота chat-item-action (фича Notes). Нет вклада — кнопки нет.
  const saveNoteC = useSlotItem<ChatItemSaveNoteCtx>('chat-item-action', 'save-note');
  const project = useContext(ChatProjectContext);
  const iconBtn = postIconBtn;
  const { tapped, handleTap } = usePostTap();
  // Мобильный ряд (Ч2): состояние шторки «Ответ», озвучка и отметка копирования
  const isMobile = useIsMobile();
  const sessionId = useContext(ChatSessionContext);
  const persona = useContext(PersonaContext);
  const [moreOpen, setMoreOpen] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [copiedMobile, setCopiedMobile] = useState(false);
  const toggleSpeak = useCallback(() => {
    if (speaking) { stopSpeaking(); setSpeaking(false); return; }
    setSpeaking(true);
    void speak(text, persona?.id, sessionId ?? undefined).finally(() => setSpeaking(false));
  }, [speaking, text, persona?.id, sessionId]);
  const copyMobile = useCallback(() => {
    navigator.clipboard?.writeText(text)
      .then(() => { setCopiedMobile(true); setTimeout(() => setCopiedMobile(false), 1500); })
      .catch(() => {});
  }, [text]);
  return (
    // Обёртка нужна, чтобы строка действий висела ПОД пузырём: у самого пузыря
    // overflow:hidden (обрезает контент), и вылезающую наружу строку он бы срезал.
    // Мобайл-ряд стоит в потоке — запас под оверлей ему не нужен
    <div className={`cc-msg${tapped ? ' cc-msg--tapped' : ''}`} onClick={handleTap}
      style={{ position: 'relative', maxWidth: '100%', marginBottom: streaming || isMobile ? 0 : POST_BAR_GAP }}>
      <div style={{
        display: 'flex', flexDirection: 'column', gap: 6, maxWidth: '100%', overflow: 'hidden',
        // Полупрозрачный «лист» под ответом: лента лежит на фоне с дудл-паттерном,
        // и без подложки рисунок лез бы прямо под текст
        background: C.msgBg, borderRadius: R.xl, padding: '9px 12px',
      }}>
        {/* data-selection-doc: Ctrl+A в чате выделяет последний ответ ассистента (см. selectionScope) */}
        <div data-selection-doc="" style={{ fontSize: 14, color: C.textHeading, wordBreak: 'break-word' }}>
          {/* Аватар-«лид»: float слева внутри пузыря — короткий ответ стоит рядом с лицом,
              длинный обтекает его и продолжается под аватаром полной шириной */}
          {lead && <div style={{ float: 'left', margin: '1px 9px 2px -3px' }}>{lead}</div>}
          <MarkdownContent text={text} />
          {/* Мигающая каретка стриминга (B2) */}
          {streaming && <span style={{ display: 'inline-block', width: 7, height: 15, marginTop: 3, borderRadius: 1, background: C.accent, animation: 'blink 1s step-start infinite', verticalAlign: 'text-bottom' }} />}
        </div>
        {footer}
      </div>
      {/* Мобайл (Ч2): статический ряд под ответом — четыре цели по 40 (копировать,
          ветка, озвучить, «⋯»); мета «модель · время» справа и режется первой;
          редкое (markdown, снимок промпта, стоимость) — в шторке «Ответ» */}
      {isMobile && !streaming && (
        <div data-testid="post-actions-mobile" style={{ display: 'flex', alignItems: 'center', gap: 2, marginTop: 2, maxWidth: '100%' }}>
          <MobileActionBtn label={copiedMobile ? 'Скопировано' : 'Скопировать ответ'} onClick={copyMobile}>
            {copiedMobile
              ? <Check size={16} color={C.success} strokeWidth={3} />
              : <Copy size={16} strokeWidth={2} />}
          </MobileActionBtn>
          {onBranch && (
            <MobileActionBtn label="Ветвление от этого ответа" onClick={() => { void onBranch(); }}>
              <GitBranch size={16} strokeWidth={2} />
            </MobileActionBtn>
          )}
          <MobileActionBtn label={speaking ? 'Остановить озвучку' : 'Озвучить ответ'} onClick={toggleSpeak} active={speaking}>
            <Volume2 size={16} strokeWidth={2} />
          </MobileActionBtn>
          <MobileActionBtn label="Ещё" onClick={() => setMoreOpen(true)}>
            <MoreHorizontal size={16} strokeWidth={2} />
          </MobileActionBtn>
          {/* Мета — в правой части ряда; снимок промпта на мобиле не здесь, а в шторке */}
          <span style={{ flex: 1, minWidth: 0, display: 'flex', justifyContent: 'flex-end', overflow: 'hidden' }}>
            <PostMeta model={model} ts={ts}
              turnContextTokens={turnContextTokens} turnCache={turnCache} />
          </span>
          {moreOpen && (
            <AnswerMoreSheet
              onClose={() => setMoreOpen(false)}
              text={text}
              model={model}
              ts={ts}
              promptSnapshotId={promptSnapshotId}
              turnContextTokens={turnContextTokens}
              turnCache={turnCache}
              sessionId={sessionId}
              projectId={project?.id ?? null}
              onBranch={onBranch}
              onSpeak={toggleSpeak}
              speaking={speaking}
              saveNote={saveNoteC?.render?.({ text, projectId: project?.id, online })}
              onRetry={online ? onRetry : undefined}
            />
          )}
        </div>
      )}
      {/* Десктоп: строка под постом — действия, затем модель и время. Оверлей, места не занимает */}
      {!streaming && !isMobile && (
        <PostActionBar>
          <CopyButton text={text} label="Скопировать ответ" />
          {saveNoteC?.render?.({ text, projectId: project?.id, online })}
          {onBranch && (
            <BranchButton onClick={onBranch} label="Ветвление от этого ответа" />
          )}
          {online && (
            <button onClick={onRetry} style={iconBtn} title="Повторить последний запрос" aria-label="Повторить последний запрос"
              {...postIconHover}>
              <RotateCcw size={13} strokeWidth={2} style={{ flexShrink: 0 }} />
            </button>
          )}
          {/* Модель и время — после действий, как подпись к посту */}
          <PostMeta model={model} ts={ts} promptSnapshotId={promptSnapshotId}
            turnContextTokens={turnContextTokens} turnCache={turnCache} />
        </PostActionBar>
      )}
    </div>
  );
}

// Бейдж гостевой реплики-доклада (модель Z): в чате с собеседником A появляется реплика
// от лица персоны-исполнителя B — маркер, чтобы чужое лицо не спуталось с ответом A
// (ADR-001, инвариант-риск гостевой реплики).
function DelegationReportBadge({ title }: { title: string }) {
  return (
    <div style={{
      display: 'inline-flex', alignItems: 'center', gap: 6, alignSelf: 'flex-start',
      maxWidth: '100%', background: C.accentLight, border: `1px solid ${C.accentMuted}`,
      borderRadius: R.max, padding: '3px 11px', fontSize: 11, fontWeight: 600, color: C.accent,
    }}>
      <span style={{ flexShrink: 0 }}>↩</span>
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        Отчёт по делегированной задаче: <span style={{ color: C.textHeading }}>{title}</span>
      </span>
    </div>
  );
}

// Нейтральный акцент для агента без персоны (как в PersonaAskView)
// eslint-disable-next-line design/no-raw-color -- значение клеится с альфой (`${accent}17`)
const AGENT_NEUTRAL = '#8A8070';

// Сообщение с источником (не от человека): входящее от персоны через chats_send, либо
// авто-публикация — совещание/конвейер/задача. Карточка с лицом автора (персона или
// стандартный значок) и телом в Markdown — вместо безликого пузыря пользователя.
function AgentMessageView({ text, persona, neutralTitle = 'Агент', note, origin }: {
  text: string; persona: Persona | null; neutralTitle?: string; note?: string;
  // Откуда прилетело, если из другого места (чужой проект / вне проектов) — чип в шапке.
  // Считает сервер: у сообщения из того же контекста поля нет и чип не рисуется.
  origin?: string;
}) {
  // В не-персон-чате стор мог быть не загружен — подтягиваем, чтобы резолвить лицо автора
  useEffect(() => { void ensurePersonasLoaded(); }, []);
  // Лицо продукта (фича default-personas-onboarding): без персоны-автора аватаром идёт
  // релевантная персона контекста; серый робот — только когда резолвер не дал никого
  const ctxPersona = useContextPersona();
  const face = persona ?? ctxPersona;
  const accent = persona ? (AGENT_COLORS[persona.avatar?.color ?? ''] ?? AGENT_NEUTRAL) : AGENT_NEUTRAL;
  const title = persona ? personaLabel(persona) : neutralTitle;
  return (
    <div style={{
      border: `1px solid ${C.borderLight}`, borderLeft: `3px solid ${accent}`,
      borderRadius: 12, background: C.bgWhite, overflow: 'hidden',
      boxShadow: SHADOW.card, maxWidth: '100%',
    }}>
      {/* Шапка идентичности — лёгкая подложка цвета отправителя */}
      <div style={{
        display: 'flex', alignItems: 'center', gap: 9, padding: '9px 12px',
        background: `${accent}17`, borderBottom: `1px solid ${C.divider}`,
      }}>
        {face ? (
          <PersonaAvatar persona={face} size={28} />
        ) : (
          <div aria-hidden style={{
            width: 28, height: 28, borderRadius: '50%', flexShrink: 0,
            background: AGENT_NEUTRAL, color: C.onDark,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="3" y="11" width="18" height="10" rx="2" /><circle cx="12" cy="5" r="2" /><path d="M12 7v4" /><path d="M8 16h.01M16 16h.01" />
            </svg>
          </div>
        )}
        <div style={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'baseline', gap: 7, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 13, fontWeight: 600, color: C.textHeading, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '100%' }}>
            {title}
          </span>
          {persona?.handle && (
            <span style={{ fontFamily: FONT.mono, fontSize: 11, color: C.textMuted }}>@{persona.handle}</span>
          )}
          {/* Чип-источник: сообщение пришло из другого проекта либо вне проектов */}
          {origin && <MessageOriginChip origin={origin} />}
        </div>
        {note && <span style={{ fontSize: 11, color: C.textMuted, flexShrink: 0 }}>{note}</span>}
      </div>
      {/* Тело — Markdown; длинная постановка задачи сворачивается тем же механизмом,
          что и ответ консультации, иначе карточка хоронит ленту под инструкциями */}
      <CollapsibleMarkdownBody text={text} accent={accent} padding="10px 12px" />
    </div>
  );
}

interface ItemProps {
  item: ChatItem;
  index: number;
  online: boolean;
  streaming?: boolean;
  isLastResult?: boolean;
  // Для kind='interrupted': отметка ещё хвост разговора (после неё не было сообщения
  // пользователя) — только тогда показываем «Повторить». Считает ChatPanel
  canRetryInterrupted?: boolean;
  // Красный баннер обрыва хода (kind='error') избыточен, если сразу за ним в ленте идёт
  // карточка work_loop_stopped с reason='server_restart' (авто-продолжение): синяя пилюля
  // уже сообщает об обрыве и говорит, что ход продолжается. Соседство решает ChatPanel.
  hideAbortBanner?: boolean;
  onToggleThinking: (i: number) => void;
  // Обработчики решения/вопроса могут возвращать промис (useSession асинхронен):
  // карточки держат кнопки заблокированными до ответа сервера (гонка двойного тапа, Ч2)
  onAllowPermission: (id: string) => void | Promise<unknown>;
  onDenyPermission: (id: string) => void | Promise<unknown>;
  onAllowAlways: (id: string, toolName: string) => void | Promise<unknown>;
  onAnswerQuestion: (toolUseId: string, answerText: string) => void | Promise<unknown>;
  onRespondPlan: (requestId: string, approve: boolean, feedback?: string) => void | Promise<unknown>;
  planVersion?: number;
  planShowBadge?: boolean;
  planShowSwitch?: boolean;
  onSwitchMode: (mode: Mode) => void;
  onOpenFile?: (path: string) => void;
  onRevert?: (path: string) => void;
  onRetry: () => void;
  onInterrupt: () => void;
  // Миграция чата на другого провайдера (карточка «Продолжить на …» при исчерпании лимита)
  onMigrateProvider?: (model: string, subscriptionKey?: string) => Promise<void>;
  // Цели «Продолжить на…», разрешённые проекту чата (F1/LimitOptions): ключи провайдеров
  // проекции локального проекта. null — фильтра нет (глобальный чат). Передаётся
  // только карточке provider_limit
  allowedProviders?: readonly string[] | null;
  // «Продолжить в стандартном окне 200K» под карточкой отказа Window1MUnavailable:
  // снимает суффикс [1m] с чата и возвращает обновлённую сессию (по ней перерисовывается
  // выбранная модель). Возвращает ok=false + текст ошибки при 400/404 — карточка показывает
  // его под кнопкой, не молчит. undefined — обычная ошибка, кнопки нет
  onDropWindow1M?: () => Promise<{ ok: boolean; error?: string }>;
  // Ветвление чата от этого шага (фича chat-branch): заводит новый чат с копией истории
  // до якорного user_message. Под сообщением пользователя — include='beforePrompt', под
  // ответом ассистента — include='turn'. undefined — кнопки нет (нет фичи, либо выше
  // этого элемента нет user_message, на который можно опереться)
  onBranch?: () => Promise<unknown>;
  // Множество id чатов, загруженных на фронте — для плашки «Ветка от …». Если передан
  // и id оригинала НЕ в нём — плашка деградирует в обычный текст, без ссылки и без
  // клика: иначе клик по битой ссылке меняет URL-хеш на несуществующий чат молча
  // (тихий битый переход). Не передан — поведение прежнее (ссылка); для случаев, где
  // список на этом уровне ещё не доступен
  availableChatIds?: Set<string>;
  // Агрегированный чек-лист TaskCreate/TaskUpdate — приходит только на последний task-вызов ленты
  taskPlan?: TodoItem[];
  // Текущая карточка плана (последняя пачка): живое тело (переключатель + выбор фичи +
  // FeatureRunView/TodoList) рисуется только на ней; прошлые карточки — снимок TodoList.
  isCurrentPlan?: boolean;
  // Пилюля прогресса плана: приходит на ПОСЛЕДНИЙ result, когда ход уже закончился, —
  // тогда она встаёт в один ряд с итогом хода, а не висит отдельной строкой ниже.
  // Пока ход идёт, пилюлю рисует ChatPanel рядом с индикатором ожидания.
  planPill?: ReactNode;
  // Короткая сводная подпись плана для одной плашки на 360 (находка 1.8 п.1): «план 2/2».
  // Считает ChatPanel из тех же данных, что и planPill; без неё мобильная раскладка
  // остаётся прежней (мета + пилюля) — сводить нечего
  planSummary?: string;
  // Снимок промпта хода, к которому относится этот пост, и размер контекста его запроса —
  // оба считает ChatPanel скользящим окном по ленте (у поста ассистента своего id нет).
  // undefined — история до появления снимков либо пост сабагента: кнопки не будет
  promptSnapshotId?: string;
  turnContextTokens?: number | null;
  turnCache?: { read: number; creation: number } | null;
  // Вложенная активность сабагента-персоны (дочерние tool_use/text/thinking с индексами) —
  // рендерится секцией внутри карточки консультации (передаёт ChatPanel только для
  // персона-вызовов Task)
  agentActivity?: ActivityEntry[];
  // Универсальный рендер элементов активности (renderItem из ChatPanel) —
  // чтобы внутри секции работали ВСЕ возможности обычной ленты
  agentRenderChild?: (item: ChatItem, idx: number) => React.ReactNode;
  // Для kind='session_started': считает ChatPanel (sessionStartedBoundaries) — 'entered'
  // рисует разделитель «ход в дереве агента», 'returned' — «ход вернулся в проект»;
  // undefined — этот session_started прозрачен, рендерится в null (как сегодня)
  turnBoundaryKind?: 'entered' | 'returned';
  // Предложение командной механики (маркер <team-mechanic/> в этом тексте; фича
  // default-personas-onboarding): карточка с кнопкой запуска. Дедуп «одна механика —
  // одна карточка на чат» и launched считает ChatPanel; сам маркер из текста стрижётся всегда.
  // В состоянии «Запущено» карточка даёт действие: onScrollToLaunch скроллит к ходу запуска,
  // onRerun (если есть) — кнопка «Повторить» для провалившегося хода.
  teamMechanicOffer?: {
    offer: TeamMechanicOffer;
    launched: boolean;
    failed?: boolean;
    declined?: boolean;
    onRun: () => void;
    onScrollToLaunch?: () => void;
    onRerun?: () => void;
  };
  // Предложение каркаса (маркер <project-preset key="…"/>; знакомство v2, п.4): карточка
  // с кнопками «Создать» / «Не нужно». Внутри решает, что рисовать — pending/применён/
  // отклонён/null — по переданному состоянию (берётся с DTO проекта, не из ленты).
  // Маркер из текста стрижётся всегда; карточка встраивается под стриженым текстом.
  projectPresetOffer?: {
    state: PresetCardState;
    // Ключ пресета из текущего маркера — в pending нужен карточке, чтобы вывести
    // описание ровно того каркаса, который бэкенд применит, и передать ключ в onApply.
    pendingKey?: string | null;
    appliedNote?: string | null;
    error?: string | null;
    busy?: boolean;
    onApply: (key: string) => void;
    onDecline: () => void;
  };
}

// React.memo: переключатель по kind — самый массовый компонент ленты. Элементы ChatItem
// иммутабельны по ссылке (обновление элемента = новый объект), пропсы-функции стабильны
// (useCallback в ChatPanel) — при дописывании ленты старые элементы не перерендериваются.
// Карточка «Лимит исчерпан — продолжить чат»: две секции опций — сначала здоровые
// аккаунты того же пула подписок (kind='subscription', та же модель, своя предоплата),
// затем сторонние провайдеры (модель сменится, оплата с их баланса). Клик мигрирует чат
// (транскрипт переезжает, контекст сохраняется); у опции пула передаём её key как
// subscriptionKey — явный выбор вместо автовыбора пулом. После миграции карточка
// гаснет по provider_switched (resolved в chatReducer).
// Кнопки рисуются ТОЛЬКО для доступных прямо сейчас провайдеров: доступность берётся
// из уже имеющихся данных о квотах (баланс /api/providers/{key}/balance). Недоступные
// уходят в серую некликабельную сноску («Ещё N на паузе» + ближайший возврат), а когда
// доступных не осталось вовсе — карточка становится нейтральным пустым состоянием
// (не warning: нажимать нечего, это не авария). Раскладка — макет
// docs/mockups/provider-limit-reader-header-v1.html.
// export — для dev-витрины UiKitPage (демо обеих секций без живого лимита)
export function ProviderLimitCard({ item, online, onMigrate, allowedProviders }: {
  item: Extract<ChatItem, { kind: 'provider_limit' }>;
  online: boolean;
  onMigrate?: (model: string, subscriptionKey?: string) => Promise<void>;
  // Цели, разрешённые проекту чата (F1/LimitOptions): ключи провайдеров проекции
  // ЛОКАЛЬНОГО проекта. Фильтр действует и на СТАРОЕ событие (пришедшее до проекции
  // или пережившее её): запрещённый провайдер не становится кнопкой. Ключи аккаунтов
  // пула сверяются по части провайдера («claude#2» → «claude»). null/undefined —
  // фильтра нет (серверный/личный чат или проекция не загружена; на записи цели
  // держит серверный guard шага B3)
  allowedProviders?: readonly string[] | null;
}) {
  // Busy по ключу опции, не по модели: у аккаунтов пула модель одна и та же
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Список опций ПОСЛЕ фильтра проекта: стабилен по ссылкам (item.providers и
  // allowedProviders иммутабельны), вердикты и рендер читают только его
  const options = useMemo(
    () => filterFallbackOptions(item.providers, allowedProviders),
    [item.providers, allowedProviders]);
  // Вердикты доступности сторонних провайдеров + ссылка на список опций, для
  // которого они собраны: список сменился — вердикты считаются заново. Нет
  // вердикта — запрос баланса ещё в полёте и кнопки провайдеров не рисуются:
  // провайдер на паузе не должен мелькнуть в кнопках ни на мгновение
  const [verdicts, setVerdicts] = useState<{
    source: ProviderFallbackOption[] | null;
    map: Record<string, ProviderAvailabilityVerdict>;
  }>({ source: null, map: {} });

  useEffect(() => {
    const { providers: providerOptions } = splitFallbackOptions(options);
    if (providerOptions.length === 0) return;
    let cancelled = false;
    for (const p of providerOptions) {
      const apply = (v: ProviderAvailabilityVerdict) => {
        if (cancelled) return;
        // Первый ответ для нового списка опций начинает карту заново —
        // устаревшие вердикты от прежней карточки не подмешиваются
        setVerdicts(prev => ({
          source: options,
          map: { ...(prev.source === options ? prev.map : {}), [p.key]: v },
        }));
      };
      // Сбой/404 (баланс не настроен) — не повод прятать провайдера
      api.providers.balance(p.key)
        .then(b => apply(providerAvailabilityFromBalance(b)))
        .catch(() => apply({ available: true, resetsAt: null }));
    }
    return () => { cancelled = true; };
  }, [options]);

  // Карточка гаснет, если событие разрешено или допустимых целей не осталось вовсе
  // (все запрещены проекцией) — кнопок миграции в этом случае 0, и пустое состояние
  // «провайдеры на паузе» было бы неправдой: причина не в паузе
  if (item.resolved || options.length === 0) return null;

  const { subscriptions, providers } = splitFallbackOptions(options);
  const verdictMap = verdicts.source === options ? verdicts.map : {};
  const verdictsReady = providers.every(p => p.key in verdictMap);
  const { available: availableProviders, hidden } = splitByAvailability(providers, verdictMap);
  const nearest = nearestReturn(hidden);
  const hasButtons = subscriptions.length > 0 || availableProviders.length > 0;

  let when = '';
  if (item.resetsAt) {
    const dt = new Date(item.resetsAt);
    if (!isNaN(dt.getTime())) {
      const sameDay = dt.toDateString() === new Date().toDateString();
      const hhmm = dt.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
      when = sameDay
        ? `сбросится в ${hhmm}`
        : `сбросится ${dt.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' })} в ${hhmm}`;
    }
  }

  const migrate = async (option: ProviderFallbackOption) => {
    if (!onMigrate || busyKey) return;
    setBusyKey(option.key);
    setError(null);
    try {
      await onMigrate(option.model, option.kind === 'subscription' ? option.key : undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось переключить чат');
      // Ответ об исчерпании лимита у именно этого провайдера — источника новой попытки:
      // его кэшированный /balance ещё до 5 минут будет врать «доступен», поэтому вердикт
      // перекрывается на месте, и кнопка не предлагается повторно в этой же карточке
      if (option.kind !== 'subscription') {
        setVerdicts(prev => ({ source: prev.source, map: invalidateExhaustedVerdict(prev.map, option.key) }));
      }
    } finally {
      setBusyKey(null);
    }
  };

  const optionButtonStyle = (key: string): React.CSSProperties => ({
    padding: '5px 12px', borderRadius: 8, border: `1px solid ${C.warning}`,
    background: C.bgWhite, color: C.textHeading, fontSize: 12.5, fontWeight: 600,
    cursor: !online || busyKey ? 'default' : 'pointer',
    opacity: !online || (busyKey !== null && busyKey !== key) ? 0.55 : 1,
    fontFamily: 'inherit',
  });

  // Доступных не осталось — вместо кнопок пустое состояние в нейтральном тоне
  // (C.bgCard/C.border вместо warning): действия для человека сейчас нет,
  // алармировать нечем. Текст объясняет причину и зовёт вернуться к сроку
  // ближайшего возврата, если он известен
  if (verdictsReady && !hasButtons) {
    const emptyBold: React.CSSProperties = { color: C.textHeading, fontWeight: 600 };
    return (
      <div style={{
        alignSelf: 'center', maxWidth: '100%',
        background: C.bgCard, border: `1px solid ${C.border}`, borderRadius: 10,
        padding: '10px 14px', fontSize: 12.5, color: C.textPrimary,
        display: 'flex', flexDirection: 'column', gap: 8,
      }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 15, lineHeight: 1.4, color: C.textMuted }}>⏸</span>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <span style={{ fontWeight: 600, color: C.textHeading }}>Продолжить пока не на чем</span>
            <span style={{ color: C.textSecondary }}>
              {nearest && nearest.resetsAt
                ? <>Лимит подписки исчерпан, а все остальные провайдеры сейчас тоже на паузе. Ближайший — <b style={emptyBold}>{nearest.option.displayName}</b> — освободится {fmtReturnTime(nearest.resetsAt)}.</>
                : <>Лимит подписки исчерпан, а остальные провайдеры сейчас на паузе — когда освободится ближайший, пока неизвестно. Как только один из них станет доступен, этот чат можно будет продолжить с сохранением контекста.</>}
            </span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div style={{
      alignSelf: 'center', maxWidth: '100%',
      background: C.warningBg, border: `1px solid ${C.warning}`, borderRadius: 10,
      padding: '10px 14px', fontSize: 12.5, color: C.warningText,
      display: 'flex', flexDirection: 'column', gap: 8,
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span>⏳</span>
        <span>
          Лимит подписки исчерпан{when ? <span style={{ opacity: 0.75 }}> · {when}</span> : null}.
          {subscriptions.length > 0
            ? ' Можно продолжить этот чат на другом аккаунте пула или стороннем провайдере — контекст сохранится.'
            : ' Можно продолжить этот чат на другом провайдере — контекст сохранится.'}
        </span>
      </div>
      {subscriptions.length > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {subscriptions.map(p => {
            const meta = formatSubscriptionMeta(p);
            return (
              <button
                key={p.key}
                onClick={() => void migrate(p)}
                disabled={!online || !onMigrate || busyKey !== null}
                style={{ ...optionButtonStyle(p.key), display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 1 }}
              >
                {busyKey === p.key ? 'Переключаю…' : (
                  <>
                    <span>Продолжить на «{p.displayName}»</span>
                    {meta && <span style={{ fontSize: 11, fontWeight: 400, opacity: 0.7 }}>{meta}</span>}
                  </>
                )}
              </button>
            );
          })}
          <span style={{ fontSize: 11.5, color: C.textMuted }}>
            Та же модель — расходуется выбранный аккаунт
          </span>
        </div>
      )}
      {/* Балансы сторонних провайдеров в полёте — заглушка вместо пустого места: без неё
          карточка на медленном соединении секунду-другую выглядит как «вариантов нет» */}
      {!verdictsReady && providers.length > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, color: C.textMuted }}>
          <span style={{ display: 'inline-block', animation: 'cc-provider-limit-pulse 1.2s ease-in-out infinite' }}>⏳</span>
          <span>Проверяем, где можно продолжить…</span>
          <style>{'@keyframes cc-provider-limit-pulse{0%,100%{opacity:.4}50%{opacity:1}}'}</style>
        </div>
      )}
      {verdictsReady && availableProviders.length > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {availableProviders.map(p => (
            <button
              key={p.key}
              onClick={() => void migrate(p)}
              disabled={!online || !onMigrate || busyKey !== null}
              style={optionButtonStyle(p.key)}
            >
              {busyKey === p.key ? 'Переключаю…' : `Продолжить на ${p.displayName}`}
            </button>
          ))}
          <span style={{ fontSize: 11.5, color: C.textMuted }}>
            Оплата — с баланса провайдера, модель сменится
          </span>
        </div>
      )}
      {/* Сноска о скрытых (недоступных) провайдерах: справочная строка, не кнопка —
          без onClick и hover. Рендерится только при наличии скрытых, иначе узла нет */}
      {verdictsReady && hidden.length > 0 && (
        <div style={{
          display: 'flex', alignItems: 'center', gap: 6,
          fontSize: 11.5, color: C.textMuted,
          paddingTop: 6, borderTop: `1px dashed ${C.border}`,
        }}>
          <span>⏸</span>
          <span>
            {`Ещё ${hidden.length} ${providersPlural(hidden.length)} на паузе`}
            {nearest && nearest.resetsAt
              ? ` · ${nearest.option.displayName} вернётся ${fmtReturnTime(nearest.resetsAt)}`
              : ''}
          </span>
        </div>
      )}
      {error && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: C.dangerText, fontSize: 12 }}>
          <AlertCircle size={13} style={{ flexShrink: 0 }} />
          {error}
        </div>
      )}
    </div>
  );
}

// Строка «контекст обрезан» — прокси локальной модели сдвинул контекст: обрезал историю
// хода либо увёл сжатие в облако; тот же вид у перехвата петли модели (↻). Тон и вид — как у карточки сжатия (compact_boundary):
// служебная строка-разделитель, а не сообщение ассистента. Пауза в полторы минуты, которую
// человек уже отсидел, объяснена задним числом; внимания строка не требует.
// Подробности идут ВТОРОЙ строкой под разделителем: в линию с ✂ они не влезают на мобиле,
// а перенос внутри nowrap-строки разделителя невозможен.
// export — для dev-витрины UiKitPage (демо обоих видов сдвига без живого прокси)
export function ContextPrunedRow({ item }: { item: Extract<ChatItem, { kind: 'context_pruned' }> }) {
  const details = prunedDetails(item);
  return (
    <div style={{ alignSelf: 'stretch', display: 'flex', flexDirection: 'column', gap: SP.xxs, margin: '2px 0' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm, color: C.textMuted, fontSize: FS.xs }}>
        <div style={{ flex: 1, height: 1, background: C.border }} />
        <span style={{ display: 'flex', alignItems: 'center', gap: SP.xs, whiteSpace: 'nowrap' }}>
          <span style={{ color: C.textMuted }}>{prunedIcon(item)}</span>
          {prunedHeadline(item)}
        </span>
        <div style={{ flex: 1, height: 1, background: C.border }} />
      </div>
      {details && (
        <div style={{
          textAlign: 'center', color: C.textMuted, fontSize: FS.xs, opacity: 0.7,
          lineHeight: 1.4, padding: `0 ${SP.sm}px`, wordBreak: 'break-word',
        }}>
          {details}
        </div>
      )}
    </div>
  );
}

// Разделитель «X был перегружен — ответ продолжен на Y»: автоматическая подмена МОДЕЛИ
// рантайм-фолбэком (см. chatReducer — отдельно от provider_switched, который остаётся тихим
// или на пилюле «Продолжено на подписке» при ротации внутри провайдера). Ход состоялся,
// поэтому строка спокойная, а не красная карточка ошибки. По клику разворачивается краткое
// объяснение причины и куска цепочки: «Шаги: {oldLabel} — {reason} → {newLabel}», пометка,
// что подмена действует только на этот ход, и «Подробности» — сырой текст погашенной
// ошибки провайдера (item.details) для разбора инцидентов
function ModelSwitchedPill({ item }: { item: Extract<ChatItem, { kind: 'model_switched' }> }) {
  const newLabel = useModelLabel(item.model);
  const oldLabel = useModelLabel(item.previousModel);
  const [open, setOpen] = useState(false);
  const reason = providerSwitchReasonLabel(item.reason, item.rawLabel);
  const headline = modelSwitchHeadline(item.reason, oldLabel, newLabel);
  // Кликабельная пилюля — кнопка, а не div: фокус с клавиатуры и a11y без отдельной обвязки
  return (
    <div style={{ alignSelf: 'center', display: 'flex', flexDirection: 'column', alignItems: 'stretch', gap: 6, maxWidth: '100%', width: '100%' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, maxWidth: '100%' }}>
        <div style={{ flex: 1, minWidth: 24, height: 1, background: C.border }} />
        <button
          type="button"
          onClick={() => setOpen(o => !o)}
          aria-expanded={open}
          style={{
            display: 'inline-flex', alignItems: 'center', gap: 5,
            fontFamily: FONT.sans, fontSize: 12, color: C.warningText,
            whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
            padding: '3px 10px', borderRadius: 999, cursor: 'pointer',
            background: C.warningBg, border: `1px solid ${C.warning}`,
          }}
          // строка в одну линию с многоточием — полный текст и причина доступны в подсказке
          title={reason ? `${headline} · ${reason}` : headline}
        >
          <RefreshCw size={12} strokeWidth={2} style={{ flexShrink: 0 }} />
          {headline}
          <ChevronDown
            size={11} strokeWidth={2}
            style={{ flexShrink: 0, transition: 'transform 0.15s', transform: open ? 'rotate(180deg)' : 'none', color: C.warningText }}
          />
        </button>
        <div style={{ flex: 1, minWidth: 24, height: 1, background: C.border }} />
      </div>
      {open && (
        <div style={{
          alignSelf: 'center', maxWidth: 520, width: '100%',
          padding: '8px 12px', borderRadius: R.lg,
          background: C.bgPanel, border: `1px solid ${C.border}`,
          fontFamily: FONT.sans, fontSize: 11.5, color: C.textSecondary, lineHeight: 1.5,
          textAlign: 'left',
        }}>
          <div>
            <span style={{ fontWeight: 600, color: C.textHeading }}>Шаги:</span>{' '}
            {oldLabel} — {reason} → {newLabel} — ответила.
          </div>
          <div style={{ marginTop: 4, color: C.textMuted }}>
            Подмена действует только на этот ход: следующие — снова с выбранной моделью.
          </div>
          {item.details && (
            <div style={{ marginTop: 8 }}>
              <div style={{ fontWeight: 600, color: C.textHeading, marginBottom: 4 }}>Подробности</div>
              {/* Сырой ответ провайдера — моноширинно и с тем же потолком 180px, что у
                  карточки ошибки: многострочный JSON/HTML не растягивает ленту */}
              <div style={{
                fontFamily: FONT.mono, fontSize: 11, color: C.textSecondary,
                whiteSpace: 'pre-wrap', overflowWrap: 'break-word',
                maxHeight: 180, overflow: 'auto',
                padding: '6px 8px', borderRadius: R.md,
                background: C.bgWhite, border: `1px solid ${C.borderLight}`,
              }}>{item.details}</div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// Красный баннер обрыва хода (kind='error') избыточен, если сразу за ним в ленте идёт
// карточка work_loop_stopped с reason='server_restart' (авто-продолжение): синяя пилюля уже
// сообщает об обрыве и говорит, что ход продолжается. Решение — по соседству записей, не по
// тексту баннера (тексты могут меняться). next — следующая запись ленты (undefined — конец).
export function shouldHideAbortBanner(item: ChatItem, next: ChatItem | undefined): boolean {
  return item.kind === 'error'
    && next?.kind === 'work_loop_stopped'
    && next.reason === 'server_restart';
}

export const ChatItemView = memo(function ChatItemView({ item, index, online, streaming, isLastResult, canRetryInterrupted, hideAbortBanner, onToggleThinking, onAllowPermission, onDenyPermission, onAllowAlways, onAnswerQuestion, onRespondPlan, planVersion, planShowBadge, planShowSwitch, onSwitchMode, onOpenFile, onRevert, onRetry, onInterrupt, onMigrateProvider, allowedProviders, onDropWindow1M, onBranch, availableChatIds, taskPlan, isCurrentPlan, planPill, planSummary, agentActivity, agentRenderChild, turnBoundaryKind, teamMechanicOffer, projectPresetOffer, promptSnapshotId, turnContextTokens, turnCache }: ItemProps) {
  const project = useContext(ChatProjectContext);
  const treePath = useContext(ChatTreePathContext);
  const persona = useContext(PersonaContext);
  // Мобильная раскладка: тач-цель переключателя 40, заголовок «План хода» скрыт на 360 px.
  const isMobile = useIsMobile();
  // Кто сейчас звучит (индекс реплики + цвет персоны) — им подсвечивается аватар
  const speakingItem = useContext(SpeakingItemContext);
  const asstName = useAssistantName();
  // Подписка на стор персон: авторские аватары реплик (personaId) обновятся после загрузки стора
  usePersonasVersion();
  // Вклад карточки изменённого файла-заметки: заметка ли это (match) и как её
  // открыть/нарисовать. Нет вклада — обычная карточка изменённого файла.
  const fileChangedNote = useSlotItem<never, ChatItemFileChangedApi>('chat-item-action', 'file-changed');
  // Своя карточка записи от подсистемы (редактор картинок: image_generate, image_launch…):
  // ключ — имя инструмента у tool_use, иначе kind. Прямых веток по именам модулей в ядре нет
  const chatSessionId = useContext(ChatSessionContext);
  // Запись модуля (module_record) — по ключу `${module}:${recordType}`
  const ownKey = item.kind === 'tool_use' ? item.name
    : item.kind === 'module_record' ? `${item.module}:${item.recordType}` : item.kind;
  const ownView = useSlotItem<ChatItemToolCtx>('chat-item-tool', ownKey);
  if (ownView?.render) {
    return <>{ownView.render({ item, online, projectId: project?.id ?? null, sessionId: chatSessionId, persona })}</>;
  }
  switch (item.kind) {
    case 'module_record':
      // Модуль выключен или не знает записи — готовый текст строки от сервера
      return item.fallback ? (
        <div data-module-record={ownKey} style={{
          alignSelf: 'center', maxWidth: 420, textAlign: 'center', overflowWrap: 'anywhere',
          fontSize: FS.xs, color: C.textMuted, lineHeight: 1.45,
        }}>
          {item.fallback}
        </div>
      ) : null;
    case 'user_message': {
      // Служебный ход механики штаба (ответ на карточку, возврат в интервью, сводка волны) —
      // компактная плашка-разделитель вместо пузыря «Автоматически» с сырым текстом директивы
      if (item.staffNote) {
        return (
          <div style={{ alignSelf: 'center', display: 'flex', alignItems: 'center', gap: 8, maxWidth: '100%' }}>
            <div style={{ flex: 1, minWidth: 24, height: 1, background: C.border }} />
            <span style={{
              fontSize: 12, color: C.textSecondary, whiteSpace: 'nowrap', overflow: 'hidden',
              textOverflow: 'ellipsis', padding: '3px 10px', borderRadius: 999,
              background: C.bgSelected, border: `1px solid ${C.border}`,
            }}>
              ⚑ {item.staffNote}
            </span>
            <div style={{ flex: 1, minWidth: 24, height: 1, background: C.border }} />
          </div>
        );
      }
      // Служебная директива цикла «до готово» (continuation/verification) — компактная
      // плашка-разделитель вместо сырого текста в пузыре пользователя
      if (item.systemDirective) {
        const mm = /(\d+)\s*\/\s*(\d+)/.exec(item.text);
        const label = /ВЕРИФИКАЦ/i.test(item.text)
          ? 'Цикл: финальная верификация'
          : mm ? `Цикл: продолжение ${mm[1]}/${mm[2]}` : 'Цикл: системная директива';
        return (
          <div style={{ alignSelf: 'center', display: 'flex', alignItems: 'center', gap: 8, maxWidth: '100%' }}>
            <div style={{ flex: 1, minWidth: 24, height: 1, background: C.border }} />
            <span style={{
              fontSize: 12, color: C.textSecondary, whiteSpace: 'nowrap', overflow: 'hidden',
              textOverflow: 'ellipsis', padding: '3px 10px', borderRadius: 999,
              background: C.bgSelected, border: `1px solid ${C.border}`,
            }}>
              ⟳ {label}
            </span>
            <div style={{ flex: 1, minWidth: 24, height: 1, background: C.border }} />
          </div>
        );
      }
      // Командный ход из раскрывашки «Обсудить с командой»: текст — скилл-команда или
      // промпт-обвязка, поэтому даже auto-отправленный рендерим пузырём пользователя
      // с бейджем механики (пользователь сам его инициировал темой из композера)
      const teamMech = detectTeamMechanic(item.text);
      const teamInfo = teamMech ? describeTeamTurn(item.text) : null;
      // QA Fold 8: авто-слэш-команды (`item.auto && !teamMech`, текст начинается с `/`)
      // больше не рисуем тяжёлой карточкой AgentMessageView — рендерим компактным
      // разделителем по образцу ветки systemDirective. Команда — только текст с `/`
      // в начале: прочие авто-сообщения (промпт задачи «## ЗАДАЧА…», доклад «↩ Отчёт…»)
      // чипом не являются и идут карточкой ниже. Отличаем cancel от прочих команд по
      // подстроке (cancel-варианты семейства oh-my-claudecode:cancel*).
      const cmd = item.auto && !teamMech ? detectAutoCommand(item.text) : null;
      const isCancelCmd = cmd !== null && isCancelCommand(cmd);
      if (cmd !== null) {
        const label = isCancelCmd ? `Цикл прерван · команда «${cmd}»` : `Команда · «${cmd}»`;
        return (
          <div style={{ alignSelf: 'center', display: 'flex', alignItems: 'center', gap: 8, maxWidth: '100%' }}>
            <div style={{ flex: 1, minWidth: 24, height: 1, background: C.border }} />
            <span style={{
              fontSize: 12, color: C.textSecondary, whiteSpace: 'nowrap', overflow: 'hidden',
              textOverflow: 'ellipsis', padding: '3px 10px', borderRadius: 999,
              background: C.bgSelected, border: `1px solid ${C.border}`,
            }}>
              {isCancelCmd ? '⟳' : '⚙'} {label}
            </span>
            <div style={{ flex: 1, minWidth: 24, height: 1, background: C.border }} />
          </div>
        );
      }
      // Сообщение не от человека — показываем источник карточкой с лицом автора:
      //  • viaAgent — прислано персоной/агентом из другого чата (chats_send)
      //  • auto — авто-публикация (задача, автоматизация)
      // Персона резолвится по senderPersonaId; иначе — стандартный значок.
      if (item.viaAgent || (item.auto && !teamMech)) {
        const sender = item.senderPersonaId ? (getPersonaById(item.senderPersonaId) ?? null) : null;
        // Без персоны заголовком идёт имя чата-отправителя («Задача: починить билд») —
        // безликие «Агент»/«Автоматически» не отвечали на вопрос «кто пишет»
        const agentView = item.viaAgent
          ? <AgentMessageView text={item.text} persona={sender} note="прислал(а) в чат"
              origin={item.senderOrigin} neutralTitle={item.senderChatName ?? 'Агент'} />
          : <AgentMessageView text={item.text} persona={sender}
              origin={item.senderOrigin} neutralTitle={item.senderChatName ?? 'Автоматически'} />;
        // Второй путь доклада: исполнитель без персоны — доклад приезжает user_message'ом
        // (viaAgent + имя чата-исполнителя). Тот же id задачи структурным полем, значит и
        // здесь карточка с действиями, а не безымянная реплика с маркером в тексте
        const umReport = item.delegationTaskId ? parseDelegationReport(item.text) : null;
        if (umReport && item.delegationTaskId) {
          return (
            <DelegationReportCard
              report={umReport}
              taskId={item.delegationTaskId}
              persona={sender}
              neutralTitle={item.senderChatName}
              origin={item.senderOrigin}
              onOpenFile={onOpenFile}
            />
          );
        }
        return agentView;
      }
      return (
        <div style={{ alignSelf: 'flex-end', maxWidth: '80%', display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 3 }}>
          <MessageAuthorLine senderUserId={item.senderUserId} ts={item.ts} />
          <UserMessageBubble text={item.text} ts={item.ts} onBranch={onBranch}
          >
            {teamInfo ? (
              /* Командный ход механики: вместо сырой слэш-команды/JSON — карточка
                 запроса (механика + тема + чипы параметров). Сырой текст остаётся
                 в истории для модели, здесь только слой отображения. */
              <TeamTurnRequest info={teamInfo} ultra={hasUltraworkKeyword(item.text)} />
            ) : (
              <>
                {hasUltraworkKeyword(item.text) && (
                  <div style={{ marginBottom: 5, display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                    <span style={{
                      display: 'inline-flex', alignItems: 'center', gap: 3,
                      background: C.accent, color: C.onAccent, borderRadius: R.pill,
                      padding: '2px 8px', fontSize: 9.5, fontWeight: 700,
                      letterSpacing: 0.6, textTransform: 'uppercase',
                    }}>
                      ⚡ ультра
                    </span>
                  </div>
                )}
                {/* Markdown и в пузыре пользователя: авто-публикуемые сообщения (задачи)
                    приходят в MD — форматируем их; обычный текст рендерится идентично */}
                <div className="cc-user-md">
                  <MarkdownContent text={item.text} />
                </div>
              </>
            )}
            {item.attachedPaths && item.attachedPaths.length > 0 && (
              <div style={{ marginTop: 6, display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                {item.attachedPaths.map(p => (
                  /* Миниатюра картинки-вложения (ADR-041, KM-F13b): не-картинка, чат без
                     sessionId, файлы локального проекта (на маршруте агента их здесь нет)
                     и любая ошибка загрузки — тот же ярлык, что был до миниатюр.
                     В проекте — путь относительно корня; в чате без проекта — только имя файла */
                  <AttachmentThumb
                    key={p}
                    sessionId={chatSessionId}
                    path={p}
                    agentRoute={project ? projectRouteOf(project.id) === 'agent' : false}
                    label={project ? relPathTree(p, project.rootPath, treePath) : (p.replace(/\\/g, '/').split('/').pop() ?? p)}
                  />
                ))}
              </div>
            )}
            {/* Чат картинки: холст не менялся с прошлого сообщения — снимок не приложили,
                агент его уже видел (ADR-018 §3) */}
            {item.imageSnapshot && !item.imageSnapshot.attached && (
              <div style={{ marginTop: 6, display: 'flex', alignItems: 'center', gap: 4, fontSize: FS.xs, color: C.textMuted }}>
                <Camera size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                холст не менялся — снимок не приложен
              </div>
            )}
          </UserMessageBubble>
        </div>
      );
    }

    case 'session_started': {
      // Факты движка (H5F, фича «Сменные харнессы CCS»): НЕэталонный движок стоит показать
      // в ленте — факты ДВИЖКА старта, заявленные самим движком (ключ, версия контракта,
      // модель, поставщик), а не запрошенные при создании: при расхождении «запрошен ↔
      // фактический» лента говорит фактический (критерий c2). Эталонный claude-code не
      // рисуем: факт есть у всех чатов — шум. Строка служебная: шкала FS.xs, C.textMuted,
      // перенос на узкой ширине (flexWrap) — горизонтального переполнения на 360 нет (c2)
      // D-H5F (блокеры 1-2): плашка фактов и разделитель worktree собираются в один
      // возврат. Плашка раньше уходила ранним return и проглатывала разделитель у
      // пилотного чата, входящего в дерево агента, — теперь при заданных обоих
      // рисуются вместе (fragment)
      const facts = item.harnessKey && item.harnessKey !== HARNESS_REFERENCE ? (
        <div
          data-testid="harness-route-facts"
          style={{
            alignSelf: 'stretch', display: 'flex', alignItems: 'center', flexWrap: 'wrap',
            gap: 6, minWidth: 0, margin: '2px 0',
            fontFamily: FONT.sans, fontSize: FS.xs, color: C.textMuted,
          }}
        >
          <Cpu size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} style={{ flexShrink: 0 }} />
          {/* overflowWrap: 'anywhere' — модель/поставщик без пробелов длиннее строки
              не переполнят колонку на 360 (c2: ноль горизонтального переполнения) */}
          <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
            движок: <span style={{ fontFamily: FONT.mono, color: C.textSecondary }}>{harnessLabel(item.harnessKey)}</span>
            {item.contractVersion && <> · контракт <span style={{ fontFamily: FONT.mono }}>{item.contractVersion}</span></>}
            {item.model && <> · модель <span style={{ fontFamily: FONT.mono }}>{item.model}</span></>}
            {item.provider && <> · поставщик <span style={{ fontFamily: FONT.mono }}>{item.provider}</span></>}
          </span>
        </div>
      ) : null;
      // Старт чата обычно не показываем — тех-инфа (модель/режим/cwd/MCP) дублирует шапку
      // и раздувает ленту. Исключение — «граница» дерева хода (turnBoundaryKind, считает
      // ChatPanel): агент внутри хода ушёл в свой git worktree мимо Session.worktreePath,
      // и это стоит отметить в ленте, как и возврат обратно. По образцу compact_boundary
      if (!turnBoundaryKind) return facts;
      const entered = turnBoundaryKind === 'entered';
      // Нейтральное время: разделитель — отметка о прошедшем событии истории, а не
      // индикатор текущего состояния (тем занят git-бар, см. ProjectGitBar.turnTree)
      const title = entered
        ? `Дерево агента: ${item.turnWorktree!.path}`
        : (project ? `Корень проекта: ${project.rootPath}` : 'Ход вернулся в корень проекта');
      return (
        <>
          {facts}
          <div style={{ alignSelf: 'stretch', display: 'flex', alignItems: 'center', gap: 10, color: C.textMuted, fontSize: 11, margin: '2px 0' }} title={title}>
            <div style={{ flex: 1, height: 1, background: C.border }} />
            <span style={{ display: 'flex', alignItems: 'center', gap: 5, whiteSpace: 'nowrap' }}>
              <span style={{ color: C.textMuted }}>⎇</span>
              {entered
                ? <>ход в дереве агента · <span style={{ fontFamily: FONT.mono }}>{item.turnWorktree!.name}</span></>
                : 'ход вернулся в корень проекта'}
            </span>
            <div style={{ flex: 1, height: 1, background: C.border }} />
          </div>
        </>
      );
    }

    case 'text': {
      // Доклад делегированной задачи (модель Z) — гостевая реплика несёт маркер первой
      // строкой; распознаём его и рендерим бейджем, а в тело идёт только сам доклад
      const report = parseDelegationReport(item.text);
      // Маркер предложения механики <team-mechanic/> из отображаемого текста стрижём всегда
      // (вместе с незакрытым префиксом в хвосте стрима); карточку рендерит проп ниже
      // Маркер выжимки для озвучки стрижём БЕЗУСЛОВНО — тем же правилом, что санитайзер
      // речи (stripVoiceMarker): всё от первого `<voice` до конца текста. «До конца», а не
      // «до закрывающего тега», потому что на стриме тег приезжает по кусочкам и
      // полуоткрытый `<voi` иначе мигал бы в ленте. Само содержимое показывает плашка ниже
      const bodyText = stripVoiceMarker(stripProjectPresetMarkers(
        stripTeamMechanicMarkers(report ? report.body : item.text, streaming),
        streaming,
      ));
      const voiceDigestNote = parseVoiceDigest(report ? report.body : item.text);
      // Пост сабагента кнопки «какой промпт ушёл» не получает: его промпт собирал CLI,
      // а наш снимок описывает ход основного агента
      //
      // В персон-чате у реплики ассистента — аватар автора (главный сигнал «говорит она»).
      // Авторство реплики (personaId из истории) главнее текущей персоны чата: после
      // смены собеседника старые реплики сохраняют аватар прежней персоны. Аватар всплывает
      // лидом ВНУТРЬ пузыря (lead в TextMessageView): текст обтекает его, и под ним не
      // тянется пустая полоса на всю высоту длинного ответа.
      const author = item.personaId ? (getPersonaById(item.personaId) ?? persona) : persona;
      // Её голосом сейчас читают ход — аватар пульсирует цветом персоны (кто говорит).
      // Индекс, а не id: у text-реплики ленты идентичности нет, место в items и есть её адрес
      const speaking = speakingItem?.index === index ? speakingItem.color : undefined;
      const msg = (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {report && <DelegationReportBadge title={report.title} />}
          <TextMessageView text={bodyText} online={online} onRetry={onRetry} onBranch={onBranch}
            streaming={streaming}
            model={item.model} ts={item.ts}
            promptSnapshotId={item.parentToolUseId ? undefined : promptSnapshotId}
            turnContextTokens={turnContextTokens} turnCache={turnCache}
            lead={author ? <PersonaAvatar persona={author} size={28} speaking={speaking} /> : undefined}
            // Выжимка для озвучки — она же краткое содержание ответа для глаз. Внутри
            // пузыря: это хвост ЭТОГО ответа, а не отдельная карточка ленты
            footer={voiceDigestNote
              ? <VoiceDigestNote text={voiceDigestNote} personaId={author?.id} />
              : undefined} />
          {/* Карточка предложения командной механики — запуск только по кнопке */}
          {teamMechanicOffer && (
            <TeamMechanicOfferCard
              offer={teamMechanicOffer.offer}
              launched={teamMechanicOffer.launched}
              failed={teamMechanicOffer.failed}
              declined={teamMechanicOffer.declined}
              onRun={teamMechanicOffer.onRun}
              onScrollToLaunch={teamMechanicOffer.onScrollToLaunch}
              onRerun={teamMechanicOffer.onRerun}
            />
          )}
          {/* Карточка предложения каркаса проекта — «Создать» / «Не нужно» */}
          {projectPresetOffer && (
            <ProjectPresetOfferCard
              state={projectPresetOffer.state}
              pendingKey={projectPresetOffer.pendingKey}
              appliedNote={projectPresetOffer.appliedNote}
              error={projectPresetOffer.error}
              busy={projectPresetOffer.busy}
              onApply={projectPresetOffer.onApply}
              onDecline={projectPresetOffer.onDecline}
            />
          )}
        </div>
      );
      // F1/F2: доклад с id задачи — карточка с путём к результату. Лицом идёт
      // персона-исполнитель (автор реплики), а не персона чата: доклад пишет она.
      // Нет id (старая история, F5) — прежний рендер бейджем.
      if (report && item.delegationTaskId) {
        return (
          <DelegationReportCard
            report={report}
            taskId={item.delegationTaskId}
            persona={item.personaId ? (getPersonaById(item.personaId) ?? null) : null}
            onOpenFile={onOpenFile}
          />
        );
      }
      return msg;
    }

    case 'thinking': {
      const hasText = item.text.trim().length > 0;

      // Завершён без текста — не рендерить
      if (!streaming && !hasText) return null;

      // Стриминг, текст ещё не накоплен — тихий индикатор «клод думает».
      // Высота — THINKING_ROW_H, как у строки-триггера ниже: на переходе «точки → текст»
      // лента не меняет высоту (6bf8053c). Атрибут — якорь тестов и замера высоты.
      if (streaming && !hasText) {
        return (
          <div data-thinking-dots style={{ display: 'flex', alignItems: 'center', gap: 5, height: THINKING_ROW_H, paddingLeft: 2 }}>
            {[0, 1, 2].map(i => (
              <span
                key={i}
                style={{
                  display: 'inline-block', width: 5, height: 5, borderRadius: '50%',
                  background: C.textMuted,
                  animation: `thinkingDot 1.2s ease-in-out ${i * 0.2}s infinite`,
                }}
              />
            ))}
          </div>
        );
      }

      // Есть текст (стриминг или завершён) — компактная collapsible строка
      return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 0 }}>
          {/* Триггер-строка — одна строчка, без фона/рамки. Высота зафиксирована
              (THINKING_ROW_H): строка точек до накопления текста — той же высоты,
              переход «точки → текст» не роняет ленту (6bf8053c) */}
          <div
            style={{
              display: 'inline-flex', alignItems: 'center', gap: 5,
              cursor: 'pointer', userSelect: 'none',
              padding: '2px 0',
              height: THINKING_ROW_H, boxSizing: 'border-box',
              width: 'fit-content',
            }}
            onClick={() => onToggleThinking(index)}
          >
            <span style={{ color: C.textMuted, display: 'flex', alignItems: 'center', flexShrink: 0 }}>
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 3a6 6 0 0 0-4 10.5V17h8v-3.5A6 6 0 0 0 12 3z" />
                <path d="M9 20h6M10 22h4" />
              </svg>
            </span>
            <span style={{ fontSize: 11, color: C.textMuted, fontFamily: FONT.sans }}>
              Размышление
            </span>
            {streaming && (
              <span style={{
                width: 5, height: 5, borderRadius: '50%', background: C.textMuted,
                animation: 'thinkingDot 1.2s ease-in-out infinite', flexShrink: 0,
              }} />
            )}
            {!streaming && (
              <span title="приблизительно, по объёму текста" style={{ fontSize: 10, color: C.textMuted, fontFamily: FONT.mono, opacity: 0.7 }}>
                ~{Math.max(1, Math.round(item.text.length / 4))} ток.
              </span>
            )}
            <span style={{
              color: C.textMuted, fontSize: 10, opacity: 0.7,
              transform: item.expanded ? 'rotate(180deg)' : 'rotate(0deg)',
              transition: 'transform 0.2s',
              display: 'inline-block',
            }}>▾</span>
          </div>
          {/* Раскрытое содержимое — левая полоска как у цитаты */}
          {item.expanded && (
            <div style={{
              marginTop: 4,
              paddingLeft: 10,
              borderLeft: `2px solid ${C.borderLight}`,
              fontSize: 11.5, fontStyle: 'italic', lineHeight: 1.65,
              color: C.textMuted,
              whiteSpace: 'pre-wrap',
              fontFamily: FONT.sans,
            }}>
              {item.text}
            </div>
          )}
        </div>
      );
    }

    case 'tool_use':
      // План задач рисуем отдельной карточкой-чек-листом: TodoWrite несет полный список
      // в своем input, для инкрементальных TaskCreate/TaskUpdate агрегат (taskPlan)
      // прокидывает ChatPanel — только на последний task-вызов ленты. Линию-коннектор для
      // дочерних вызовов субагента (parentToolUseId) рисует renderItems — единой полосой.
      if (item.name === 'TodoWrite') return <TodoPlanView todos={parseTodoWriteInput(item.input)} isMobile={isMobile} isCurrentPlan={!!isCurrentPlan} ts={item.startedAt} />;
      if (taskPlan) return <TodoPlanView todos={taskPlan} isMobile={isMobile} isCurrentPlan={!!isCurrentPlan} ts={item.startedAt} />;
      // Вопрос другой персоне (persona_ask) — фирменная карточка с идентичностью персоны
      if (isPersonaAsk(item.name)) return <PersonaAskView item={item} />;
      // HTML-виджет (widget_show) — рендер в sandbox-iframe
      if (isWidgetShow(item.name)) return <WidgetView item={item} />;
      // Создание задачи (tasks_create) — карточку НЕ рисуем: задачи создаются заранее (все
      // шаги фичи сразу в todo), и карточка засоряла ленту. Оставляем стандартную строку
      // инструмента; карточка появится, когда задача будет отдана в исполнение (tasks_run_executor).
      if (isTasksCreate(item.name)) return <ToolUseView item={item} online={online} onOpenFile={onOpenFile} />;
      // Задача отдана в исполнение (tasks_run_executor) — карточка «Задача создана» по задаче:
      // полная задача добирается по id; пока грузится/ошибка/404 — обычная строка инструмента.
      if (isTasksRunExecutor(item.name)) return <TaskRunExecutorView item={item} online={online} onOpenFile={onOpenFile} />;
      // Сабагент Task/Agent: subagent_type = handle персоны → карточка консультации
      // (несовпадение — обычный ToolUseView, фолбэк внутри PersonaTaskView)
      if (isAgentToolUse(item.name))
        return <PersonaTaskView item={item} online={online} onOpenFile={onOpenFile}
          activity={agentActivity} renderChild={agentRenderChild} />;
      return <ToolUseView item={item} online={online} onOpenFile={onOpenFile} />;

    case 'ask_question':
      return <AskQuestionView item={item} online={online} onAnswer={onAnswerQuestion} onInterrupt={onInterrupt} />;

    case 'plan_review':
      return <PlanReviewView item={item} online={online} onRespond={onRespondPlan} version={planVersion} showBadge={planShowBadge} showSwitch={planShowSwitch} onSwitchMode={onSwitchMode} />;

    case 'team_plan':
      // Действия и состояние режима карточка берёт из TeamPlanContext (провайдит ChatPanel)
      return <TeamPlanView item={item} online={online} />;

    case 'stage_result':
      // Карточка результата этапа (S-DL): решение уходит прямым POST (lib/stageDecisionApi),
      // сверка с задачей — стор задач (task_changed) и GET после 409; контекст чата не нужен
      return <StageResultCard item={item} online={online} />;

    case 'team_escalation':
      // Карточка остановки: решение уходит через TeamEscalationContext (провайдит ChatPanel)
      return <TeamEscalationView item={item} online={online} />;

    case 'permission_request':
      return <PermissionRequestView item={item} online={online}
        onAllow={onAllowPermission} onDeny={onDenyPermission} onAllowAlways={onAllowAlways} />;

    case 'git_turn_commit':
      // Документный режим: ход сохранён авто-коммитом — компактная плашка со ссылкой
      return (
        <div
          onClick={() => window.dispatchEvent(new CustomEvent('cc-open-commit', { detail: { projectId: item.projectId, sha: item.sha } }))}
          title="Открыть изменения этого хода"
          style={{
            display: 'flex', alignItems: 'center', gap: 8, padding: '6px 11px',
            borderRadius: 10, cursor: 'pointer', alignSelf: 'flex-start',
            background: C.successBg, color: C.successText,
            fontSize: 12.5, fontFamily: FONT.sans,
          }}
        >
          <span style={{ fontWeight: 600 }}>✓ Изменения сохранены в историю</span>
          <span style={{ fontFamily: FONT.mono, fontSize: 11, opacity: 0.85 }}>{item.sha.slice(0, 7)}</span>
          <span style={{ textDecoration: 'underline' }}>посмотреть</span>
        </div>
      );

    case 'file_changed': {
      const fileName = relPathTree(item.path, project?.rootPath, treePath);
      // Заметка (notes/*.md): подпись «Заметка · …», клик ведёт в раздел «Заметки».
      // Распознавание и переход — вклад слота chat-item-action (фича Notes).
      const noteApi = fileChangedNote?.action;
      const isNote = noteApi ? noteApi.match(item.path) : false;
      const noteTitle = item.path.split(/[\\/]/).pop()!.replace(/\.md$/i, '');
      const openAction = isNote && noteApi
        ? () => noteApi.open(item.path)
        : (onOpenFile ? () => onOpenFile(item.path) : undefined);
      return (
        <div style={{
          border: `1px solid ${C.borderLight}`, borderRadius: 14, overflow: 'hidden',
          background: C.bgWhite, boxShadow: SHADOW.card,
        }}>
          <div style={{
            display: 'flex', alignItems: 'center', gap: 11,
            padding: '12px 13px', cursor: openAction ? 'pointer' : 'default',
            borderBottom: `1px solid ${C.divider}`,
          }}
            onClick={openAction}
          >
            <div style={{
              width: 28, height: 28, borderRadius: 8,
              background: C.accentLight, color: C.accent,
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              flexShrink: 0,
            }}>
              {isNote && noteApi
                ? noteApi.icon
                : <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                    <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                  </svg>}
            </div>
            <span style={{ fontSize: 13, fontWeight: 600, color: C.textHeading, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {isNote ? `Заметка · ${noteTitle}` : fileName}
            </span>
            {item.external && (
              <span style={{
                fontSize: 11, fontWeight: 500, color: C.textMuted, background: C.bgInset,
                borderRadius: 6, padding: '2px 7px', flexShrink: 0,
              }}>
                Изменение вне чата
              </span>
            )}
            <span style={{ fontSize: 11.5, color: C.diffAddText, fontFamily: FONT.mono }}>
              +{item.added}
            </span>
            <span style={{ fontSize: 11.5, color: C.diffRemText, fontFamily: FONT.mono }}>
              -{item.removed}
            </span>
          </div>
          <div style={{ padding: '8px 13px', display: 'flex', gap: 6 }}>
            {openAction && (
              <button
                onClick={openAction}
                style={{
                  fontSize: 12, padding: '4px 10px', borderRadius: 6,
                  border: `1px solid ${C.borderLight}`, background: C.bgWhite, cursor: 'pointer', color: C.textPrimary,
                }}
              >
                {isNote ? 'Открыть заметку' : 'Открыть'}
              </button>
            )}
            {!item.external && online && onRevert && (
              <button
                onClick={() => onRevert(item.path)}
                style={{
                  fontSize: 12, padding: '4px 10px', borderRadius: 6,
                  border: `1px solid ${C.border}`, background: C.bgWhite,
                  cursor: 'pointer', color: C.dangerText,
                }}
              >
                Откатить
              </button>
            )}
          </div>
        </div>
      );
    }

    case 'result': {
      const ok = item.subtype === 'success';
      // Склонение числительного: 1 шаг, 2 шага, 5 шагов
      const stepWord = (n: number) => {
        const m10 = n % 10, m100 = n % 100;
        if (m10 === 1 && m100 !== 11) return 'шаг';
        if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return 'шага';
        return 'шагов';
      };
      const fmtTok = (n: number) => n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1) + 'k' : String(n);
      const fmtCost = (c: number) => '$' + (c < 0.01 ? c.toFixed(4) : c < 1 ? c.toFixed(3) : c.toFixed(2));
      const u = item.usage;
      // Скорость генерации: выходные токены на время В API (durationApiMs), а не на полное
      // время хода — durationMs включает работу инструментов и ожидание подтверждений, и у
      // хода с тул-лупом занижает скорость кратно. Поля нет (старая история, локальный
      // движок мимо CLI) — считаем по durationMs: там тул-лупа нет и разница невелика.
      const speedMs = item.durationApiMs && item.durationApiMs > 0 ? item.durationApiMs : item.durationMs;
      const speed = u && u.outputTokens > 0 && speedMs > 0 ? (u.outputTokens * 1000) / speedMs : null;
      const fmtSpeed = (v: number) => v >= 10 ? String(Math.round(v)) : v.toFixed(1);
      const sep = <span style={{ opacity: 0.45 }}>·</span>;

      // Ошибочный итог хода — показываем причину и предлагаем повторить
      if (!ok) {
        const REASONS: Record<string, string> = {
          error_max_turns: 'достигнут лимит ходов',
          error_during_execution: 'сбой во время выполнения',
          error_max_budget_usd: 'исчерпан бюджет',
          error_max_structured_output_retries: 'не удалось получить структурированный ответ',
        };
        // Конкретная причина по api_error_status имеет приоритет над общим subtype
        const apiReason = (status?: string): string | null => {
          if (!status) return null;
          const s = status.toLowerCase();
          if (s.includes('overload')) return 'серверы Anthropic перегружены';
          if (s.includes('rate') || s.includes('429')) return 'превышен лимит запросов к API';
          if (s.includes('credit') || s.includes('billing') || s.includes('payment') || s.includes('402')) return 'проблема с биллингом или кредитами';
          if (s.includes('401') || s.includes('authentication')) return 'ошибка авторизации — проверьте API-ключ';
          if (s.includes('403') || s.includes('permission')) return 'доступ запрещён (403)';
          if (s.includes('404') || s.includes('not_found')) return 'ресурс не найден (404)';
          if (s.includes('529')) return 'сервис временно перегружен (529)';
          if (s.includes('500') || s.includes('internal')) return 'внутренняя ошибка сервера';
          if (s.includes('timeout')) return 'таймаут запроса к API';
          return `ошибка API: ${status}`;
        };
        // Неизвестный подтип — сырой ключ не в тексте (находка 1.6 п.2): «ход завершился
        // с ошибкой» без скобок, ключ — в title заголовка, для разбора, а не для чтения.
        const reason = apiReason(item.apiErrorStatus) ?? REASONS[item.subtype] ?? 'ход завершился с ошибкой';
        // Дефект e4d80cb1: на 360 тач-цель «Повторить» была 24 px — ниже порога 40
        // (docs/design/guidelines.md, п.4). На мобиле — Button md (минимум 40 по шкале
        // размеров Button), на десктопе остаётся xs: ряд в шапке карточки не меняется.
        return (
          <Notice
            tone="danger"
            icon={AlertTriangle}
            data-testid="chat-error-card"
            title={<span title={item.subtype}>{reason}</span>}
            action={online ? <Button size={isMobile ? 'md' : 'xs'} variant="ghostFilled" onClick={onRetry}>Повторить</Button> : undefined}
          >
            <span style={{ fontFamily: FONT.mono, fontSize: FS.xs, color: C.textMuted }}>
              {item.numTurns} {stepWord(item.numTurns)} · {(item.durationMs / 1000).toFixed(1)}с
            </span>
          </Notice>
        );
      }

      // Плашка токенов/времени — только у последнего хода (экономия места); у прошлых скрываем
      if (!isLastResult) return null;

      const meta = (
        <div style={{
          fontSize: FS.xs, color: C.textMuted,
          background: C.bgSelected, borderRadius: R.md, padding: `${SP.xs}px ${SP.md}px`,
          fontFamily: FONT.mono,
          display: 'flex', alignItems: 'center', gap: SP.sm, flexWrap: 'wrap', justifyContent: 'center',
        }}>
          <span style={{ color: ok ? C.success : C.dangerText, fontWeight: 700 }}>{ok ? '✓' : '✗'}</span>
          <span>{item.numTurns} {stepWord(item.numTurns)}</span>
          {sep}
          <span>{(item.durationMs / 1000).toFixed(1)}с</span>
          {u && (u.inputTokens > 0 || u.outputTokens > 0) && (
            <>
              {sep}
              <span title="входные · выходные токены">↑{fmtTok(u.inputTokens)} ↓{fmtTok(u.outputTokens)}</span>
            </>
          )}
          {/* Промах кэша этого хода (F-2): короткая причина по карте
              подписей lib/promptCache, в подсказке — что это нормально. Нет данных кэша
              (сторонний провайдер, локальный движок) или промаха — строки нет вовсе.
              Незнакомая причина в строке — «другая причина», сырой код — в подсказке
              (минор ревью F-2). */}
          {item.promptCache && item.promptCache.missReason !== 'none' && (
            <>
              {sep}
              <span title={CACHE_MISS_HINT[item.promptCache.missReason]
                ?? `Причина не распознана (${item.promptCache.missReason}). Кэш пересобирается сам — это нормально.`}>
                кэш не помог: {missReasonLabel(item.promptCache.missReason)}
              </span>
            </>
          )}
          {speed !== null && (
            <>
              {sep}
              <span title={item.durationApiMs
                ? 'Скорость генерации: выходных токенов в секунду за время запросов к API (без работы инструментов)'
                : 'Скорость: выходных токенов в секунду за всё время хода'}>
                {fmtSpeed(speed)} т/с
              </span>
            </>
          )}
          {typeof item.totalCostUsd === 'number' && item.totalCostUsd > 0 && (
            <>
              {sep}
              <span style={{ color: C.accent, fontWeight: 700 }}>{fmtCost(item.totalCostUsd)}</span>
            </>
          )}
          {item.permissionDenials && item.permissionDenials.length > 0 && (
            <>
              {sep}
              <span title={`Запрещено: ${item.permissionDenials.join(', ')}`} style={{ color: C.dangerText, fontWeight: 700 }}>
                ⊘ {item.permissionDenials.length} {item.permissionDenials.length === 1 ? 'запрет' : 'запрета(ов)'}
              </span>
            </>
          )}
        </div>
      );
      // Пилюля плана — в ОДНОМ ряду с итогом (десктоп): обе служебные, и держать их на
      // разных строках значит гонять взгляд по вертикали за состоянием одного и того же хода.
      // На мобиле (K-1) — пилюля отдельной строкой ПОД мета-строкой: мета-строка занимает
      // всю ширину, и пилюля в правой распорке сжималась до 22 px под плавающим аватаром.
      // K-1 (360) → находка 1.8 п.1: вместо мета-строки и пилюли плана — ОДНА сводная
      // плашка на реплику: «✓ 1 шаг · 5.1с · план 2/2». Служебное на телефоне не должно
      // есть ленту тремя строками на каждый ход. Десктоп-раскладка не меняется.
      if (isMobile && planPill && planSummary) {
        return (
          <div
            data-testid="turn-meta"
            style={{
              alignSelf: 'center', maxWidth: '100%',
              fontSize: FS.xs, color: C.textMuted, fontFamily: FONT.mono,
              background: C.bgSelected, borderRadius: R.md, padding: `${SP.xs}px ${SP.md}px`,
              display: 'flex', alignItems: 'center', gap: SP.sm, flexWrap: 'wrap', justifyContent: 'center',
            }}
          >
            <span style={{ color: ok ? C.successText : C.dangerText, fontWeight: 700 }}>{ok ? '✓' : '✗'}</span>
            <span>{item.numTurns} {stepWord(item.numTurns)}</span>
            {sep}
            <span>{(item.durationMs / 1000).toFixed(1)}с</span>
            {sep}
            <span>{planSummary}</span>
          </div>
        );
      }
      return planPill
        ? (isMobile ? (
          // Прежняя мобильная раскладка — резерв без сводных данных (planSummary нет):
          // пилюля отдельной строкой под мета-строкой, прижата вправо; правый
          // край строки не заходит под плавающий аватар (поле справа — не меньше его ширины).
          <div style={{ display: 'flex', flexDirection: 'column', width: '100%' }}>
            <div style={{ alignSelf: 'center' }}>{meta}</div>
            <div style={{
              display: 'flex', justifyContent: 'flex-end', marginTop: SP.xs, maxWidth: '100%',
              paddingRight: PILL_ROW_RIGHT_PAD,
            }}>
              {planPill}
            </div>
          </div>
        ) : (
          // Итог хода остаётся ТОЧНО по центру ленты, как и без пилюли: держат его две
          // равные распорки по краям, а не justifyContent — иначе центр съезжал бы влево
          // ровно на ширину пилюли, и мета-строка «прыгала» бы при её появлении.
          // Пилюля живёт в правой распорке, прижатая к краю.
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%' }}>
            <div style={{ flex: 1, minWidth: 0 }} />
            {meta}
            <div style={{ flex: 1, minWidth: 0, display: 'flex', justifyContent: 'flex-end' }}>
              {planPill}
            </div>
          </div>
        ))
        : <div style={{ alignSelf: 'center' }}>{meta}</div>;
    }

    case 'rate_limit': {
      // Мягкий лимит API: ход не упал, claude ждёт сброса окна — янтарный информационный баннер
      const TYPES: Record<string, string> = {
        five_hour: '5-часовой лимит',
        seven_day: 'недельный лимит',
        weekly: 'недельный лимит',
      };
      const label = TYPES[item.limitType] ?? (item.limitType ? `лимит (${item.limitType})` : 'лимит запросов');
      // "rejected" — лимит реально достигнут; всё прочее (allowed_warning) — приближение
      const reached = !item.status || item.status === 'rejected';
      const verb = reached ? 'Достигнут' : 'Приближается';
      let when = '';
      if (item.resetsAt) {
        const dt = new Date(item.resetsAt);
        if (!isNaN(dt.getTime())) {
          const sameDay = dt.toDateString() === new Date().toDateString();
          const hhmm = dt.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
          when = sameDay
            ? `сбросится в ${hhmm}`
            : `сбросится ${dt.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' })} в ${hhmm}`;
        }
      }
      return (
        <div style={{
          alignSelf: 'center', maxWidth: '100%',
          background: C.warningBg, border: `1px solid ${C.warning}`, borderRadius: 8,
          padding: '7px 12px', fontSize: 12.5, color: C.warningText,
          display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', justifyContent: 'center',
        }}>
          <span>⏳</span>
          <span>{verb} {label}{when ? <span style={{ opacity: 0.75 }}> · {when}</span> : null}</span>
        </div>
      );
    }

    case 'compact_boundary': {
      const fmtTok = (nn: number) => nn >= 1000 ? (nn / 1000).toFixed(nn >= 10000 ? 0 : 1) + 'k' : String(nn);
      return (
        <div style={{ alignSelf: 'stretch', display: 'flex', alignItems: 'center', gap: 10, color: C.textMuted, fontSize: 11, margin: '2px 0' }}>
          <div style={{ flex: 1, height: 1, background: C.border }} />
          <span style={{ display: 'flex', alignItems: 'center', gap: 5, whiteSpace: 'nowrap' }}>
            <span style={{ color: C.textMuted }}>✦</span>
            контекст сжат{item.trigger === 'manual' ? ' вручную' : ''}
            {typeof item.preTokens === 'number' && item.preTokens > 0 && (
              <span style={{ opacity: 0.7 }}>
                · {typeof item.postTokens === 'number' && item.postTokens > 0
                  ? `${fmtTok(item.preTokens)} → ${fmtTok(item.postTokens)} токенов`
                  : `было ${fmtTok(item.preTokens)} токенов`}
              </span>
            )}
          </span>
          <div style={{ flex: 1, height: 1, background: C.border }} />
        </div>
      );
    }

    case 'context_pruned':
      return <ContextPrunedRow item={item} />;

    case 'resumed':
      // Разделитель «продолжение чата» убран — декоративный, без полезной нагрузки
      return null;

    case 'companion_switched': {
      // Разделитель смены собеседника/спикера. label задан явно (ручная смена,
      // speaker_changed) либо резолвится по personaId (derived из истории группового чата)
      const switchedTo = item.label
        || (item.personaId ? (() => { const p = getPersonaById(item.personaId!); return p ? personaLabel(p) : null; })() : null)
        || 'другой собеседник';
      return (
        <div style={{ alignSelf: 'center', display: 'flex', alignItems: 'center', gap: 8, maxWidth: '100%' }}>
          <div style={{ flex: 1, minWidth: 24, height: 1, background: C.border }} />
          <span style={{
            fontSize: 12, color: C.textSecondary, whiteSpace: 'nowrap', overflow: 'hidden',
            textOverflow: 'ellipsis', padding: '3px 10px', borderRadius: 999,
            background: C.bgSelected, border: `1px solid ${C.border}`,
          }}>
            Теперь отвечает: {switchedTo}
          </span>
          <div style={{ flex: 1, minWidth: 24, height: 1, background: C.border }} />
        </div>
      );
    }

    case 'team_planning_done':
      // Итог планировщика — короткая строка в потоке (та же плашка-разделитель, что у смены
      // собеседника/провайдера): план целиком покажет карточка team_plan следом, тут только
      // факт и время, которых у карточки нет
      return (
        <div style={{ alignSelf: 'center', display: 'flex', alignItems: 'center', gap: 8, maxWidth: '100%' }}>
          <div style={{ flex: 1, minWidth: 24, height: 1, background: C.border }} />
          <span style={{
            display: 'flex', alignItems: 'center', gap: 5,
            fontSize: 12, color: C.textSecondary, whiteSpace: 'nowrap', overflow: 'hidden',
            textOverflow: 'ellipsis', padding: '3px 10px', borderRadius: 999,
            background: C.bgSelected, border: `1px solid ${C.border}`,
          }}>
            <Check size={11} strokeWidth={2.6} color={C.success} style={{ flexShrink: 0 }} />
            {teamPlanningDoneText(item.subtaskCount, item.waveCount, item.elapsedMs)}
          </span>
          <div style={{ flex: 1, minWidth: 24, height: 1, background: C.border }} />
        </div>
      );

    case 'provider_switched':
      // Разделитель «Продолжено на …» — явная миграция чата на другого провайдера
      return (
        <div style={{ alignSelf: 'center', display: 'flex', alignItems: 'center', gap: 8, maxWidth: '100%' }}>
          <div style={{ flex: 1, minWidth: 24, height: 1, background: C.border }} />
          <span style={{
            fontSize: 12, color: C.textSecondary, whiteSpace: 'nowrap', overflow: 'hidden',
            textOverflow: 'ellipsis', padding: '3px 10px', borderRadius: 999,
            background: C.bgSelected, border: `1px solid ${C.border}`,
          }}>
            {item.label}
          </span>
          <div style={{ flex: 1, minWidth: 24, height: 1, background: C.border }} />
        </div>
      );

    case 'branched_from': {
      // Плашка «Ветка от {sourceName}» (фича chat-branch). В отличие от provider_switched
      // (live-only), приезжает из истории — поэтому обязана переживать F5. Клик ведёт
      // в оригинальный чат: hash строится из ChatProjectContext (ветка наследует ProjectId
      // оригинала по §11 документа, так что наличие project у текущей ветки почти всегда
      // равно наличию project у оригинала). Вне проекта — глобальный #/chats/{id}. Хеш
      // проходит через parseHash/App как обычный диплинк; переход на chat/проект = тот же
      // канал, что и проактивные уведомления и форк чата.
      // «Жив ли оригинал»: определяем по уже загруженному на фронте списку чатов
      // (availableChatIds — прокидывает ChatPanel из ChatsPage/WorkspacePage и т. п.).
      // Оригинал удалён → плашка деградирует в текст, иначе клик по битой ссылке
      // меняет URL-хеш на несуществующий чат молча. Список ещё не передан — fallback
      // к ссылке для совместимости со старыми местами монтирования
      const sourceHash = project
        ? `#/project/${encodeURIComponent(project.id)}/chat/${encodeURIComponent(item.sourceSessionId)}`
        : `#/chats/${encodeURIComponent(item.sourceSessionId)}`;
      const sourceAlive = !availableChatIds || availableChatIds.has(item.sourceSessionId);
      const openSource = () => { window.location.hash = sourceHash; };
      return (
        <div style={{ alignSelf: 'center', display: 'flex', alignItems: 'center', gap: 8, maxWidth: '100%' }}>
          <div style={{ flex: 1, minWidth: 24, height: 1, background: C.border }} />
          {sourceAlive ? (
            <a
              href={sourceHash}
              onClick={(e) => { e.preventDefault(); openSource(); }}
              style={{
                display: 'flex', alignItems: 'center', gap: 6,
                fontSize: 12, color: C.textSecondary, whiteSpace: 'nowrap', overflow: 'hidden',
                textOverflow: 'ellipsis', padding: '3px 10px', borderRadius: 999,
                background: C.bgSelected, border: `1px solid ${C.border}`,
                textDecoration: 'none', cursor: 'pointer',
              }}
              title={`Открыть оригинал: ${item.sourceName}`}
            >
              <GitFork size={11} strokeWidth={2.4} color={C.textMuted} style={{ flexShrink: 0 }} />
              Ветка от {item.sourceName}
            </a>
          ) : (
            // Оригинал уже удалён: обычная плашка-текст без ссылки и без клика —
            // иначе клик по битой ссылке молча менял бы URL-хеш
            <span
              style={{
                display: 'flex', alignItems: 'center', gap: 6,
                fontSize: 12, color: C.textSecondary, whiteSpace: 'nowrap', overflow: 'hidden',
                textOverflow: 'ellipsis', padding: '3px 10px', borderRadius: 999,
                background: C.bgSelected, border: `1px solid ${C.border}`,
              }}
              title={`Оригинал удалён: ${item.sourceName}`}
            >
              <GitFork size={11} strokeWidth={2.4} color={C.textMuted} style={{ flexShrink: 0 }} />
              Ветка от {item.sourceName}
            </span>
          )}
          <div style={{ flex: 1, minWidth: 24, height: 1, background: C.border }} />
        </div>
      );
    }

    case 'model_switched':
      return <ModelSwitchedPill item={item} />;

    case 'provider_limit':
      return <ProviderLimitCard item={item} online={online} onMigrate={onMigrateProvider} allowedProviders={allowedProviders} />;

    case 'interrupted':
      // Пилюля прерывания с сырыми числами → Notice (находка 1.6 п.4): вид остаётся
      // служебной спокойной плашкой, меняется реализация — на примитив. «Повторить» —
      // Button, не самодельная кнопка.
      // Дефект e4d80cb1: «Повторить» на мобиле — Button md (тач-цель 40), на десктопе — xs
      return (
        <Notice
          tone="info"
          icon={Ban}
          data-testid="chat-interrupt-pill"
          action={online && canRetryInterrupted ? <Button size={isMobile ? 'md' : 'xs'} variant="ghostFilled" onClick={onRetry}>Повторить</Button> : undefined}
        >
          Ход остановлен пользователем
        </Notice>
      );

    case 'work_loop_stopped': {
      // Остановка цикла «до готово» — вид зависит от причины (SessionManager.
      // AddWorkLoopStoppedNoticeAsync шлёт reason ∈ manual|error|blocked|limit|
      // waiting_timeout|stuck_reset|team_restart|server_restart), текст готов с сервера, не пересобираем.
      // manual (и технические stuck_reset/team_restart) — нейтральное ожидаемое действие,
      // та же пилюля, что «Ход остановлен пользователем» (case 'interrupted')
      if (item.reason === 'server_restart') {
        // Сервер перезапустился, ход продолжен с того же места — штатная ситуация,
        // информационная пилюля без кнопок
        return (
          <div style={{
            alignSelf: 'center', maxWidth: '100%', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', justifyContent: 'center',
            background: C.infoBg, border: `1px solid ${C.info}`, borderRadius: 8, padding: '6px 12px',
            fontSize: 12, color: C.info, textAlign: 'center',
          }}>
            <RotateCcw size={13} strokeWidth={2} style={{ flexShrink: 0 }} />
            <span>{item.text}</span>
          </div>
        );
      }

      if (item.reason === 'limit') {
        // Мягкое предупреждение — не критично, но стоит проверить результат.
        // Та же янтарная гамма, что rate_limit/truncated, — теперь через Notice (находка 1.6 п.3-4)
        return (
          <Notice tone="warning" icon={AlertCircle} data-testid="chat-limit-pill">
            {item.text}
          </Notice>
        );
      }

      if (item.reason === 'blocked' || item.reason === 'waiting_timeout') {
        // Координатор сам встал и ждёт решения человека — не поломка, но требует внимания.
        // Карточка на всю ширину (не пилюля-чип — длинный текст блокера, до ~300 символов,
        // в чипе смотрелся бы криво), тот же потолок высоты со скроллом, что у case 'error'
        const Icon = item.reason === 'blocked' ? Ban : Clock;
        return (
          <div style={{
            background: C.infoBg, border: `1px solid ${C.info}`, borderRadius: 8, padding: '8px 12px',
            fontSize: 13, color: C.info, display: 'flex', alignItems: 'flex-start', gap: 8,
          }}>
            <Icon size={13} strokeWidth={2} style={{ flexShrink: 0, marginTop: 1 }} />
            <span style={{ whiteSpace: 'pre-wrap', overflowWrap: 'break-word', maxHeight: 180, overflow: 'auto' }}>{item.text}</span>
          </div>
        );
      }

      if (item.reason === 'error') {
        // Ход цикла завершился ошибкой — та же карточка, что у обычной ошибки хода (case 'error'),
        // без кнопки «Повторить»: цикл остановлен окончательно, повторять тут нечего
        return (
          <div style={{
            background: C.dangerBg, borderRadius: 8, padding: '8px 12px',
            fontSize: 13, color: C.dangerText, border: `1px solid ${C.dangerBorder}`,
            display: 'flex', alignItems: 'flex-start', gap: 6,
          }}>
            <AlertTriangle size={13} strokeWidth={2} style={{ flexShrink: 0, marginTop: 1 }} />
            <span style={{ whiteSpace: 'pre-wrap', overflowWrap: 'break-word', maxHeight: 180, overflow: 'auto' }}>{item.text}</span>
          </div>
        );
      }

      return (
        <div style={{
          alignSelf: 'center', display: 'flex', alignItems: 'center', gap: 9, flexWrap: 'wrap', justifyContent: 'center',
          background: C.bgSelected, border: `1px solid ${C.border}`, borderRadius: 8, padding: '6px 12px', fontSize: 12, color: C.textSecondary,
          maxWidth: '100%', textAlign: 'center',
        }}>
          <svg width="11" height="11" viewBox="0 0 24 24" fill={C.textMuted} style={{ flexShrink: 0 }}><rect x="5" y="5" width="14" height="14" rx="2" /></svg>
          <span>{item.text}</span>
        </div>
      );
    }

    case 'feature_workflow_confirmed':
      // Снимок авто-выбора маршрута при создании фичи (B2): отдельная компактная карточка,
      // без кнопок и действий — она ничего не запускает
      return <FeatureWorkflowConfirmedCard item={item} />;

    case 'hands_notice': {
      // Строка о руках локального проекта: остановка на устройстве — янтарная, как
      // остальные предупреждения ленты; справочная (понижение режима) — нейтральная
      const warn = item.tone === 'warning';
      return (
        <div style={{
          alignSelf: 'center', maxWidth: '100%', display: 'flex', alignItems: 'center', gap: 8,
          justifyContent: 'center', textAlign: 'center', borderRadius: 8, padding: '6px 12px', fontSize: 12.5,
          background: warn ? C.warningBg : C.bgSelected,
          border: `1px solid ${warn ? C.warning : C.border}`,
          color: warn ? C.warningText : C.textSecondary,
        }}>
          <MonitorSmartphone size={13} strokeWidth={2} style={{ flexShrink: 0 }} />
          <span>{item.text}</span>
        </div>
      );
    }

    case 'turn_start_phase':
      // Заглушка (retired) — та же разметка с visibility:hidden: место в ленте зарезервировано,
      // подпись невидима (дефект 6bf8053c)
      return <TurnStartStatus phase={item.phase} retired={item.retired} />;

    case 'local_turn_queue': {
      // Ход ждёт свободный слот локальной модели (гейт допуска). Янтарная предупреждающая
      // строка — намеренно НЕ красная карточка отказа (case 'error'): «занято» — нормальное
      // ожидание очереди, «движок не отвечает» — поломка, и её тон остаётся за ошибкой.
      // Снимается сама: position=0 или конец хода (редьюсер). «Стоп» — та же остановка хода,
      // что кнопка композера (onInterrupt); после неё бэк шлёт position=0 и строка уходит.
      return (
        <div data-testid="local-turn-queue" style={{
          alignSelf: 'center', maxWidth: '100%', display: 'flex', alignItems: 'center', gap: SP.sm,
          justifyContent: 'center', flexWrap: 'wrap', textAlign: 'center', borderRadius: R.md,
          padding: `${SP.sm}px ${SP.md}px`, fontSize: FS.base,
          background: C.warningBg, border: `1px solid ${C.warning}`, color: C.warningText,
        }}>
          <Hourglass size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} style={{ flexShrink: 0 }} />
          <span>Ход ждёт свободный слот локальной модели: {item.position}-й в очереди (заняты {item.active} из {item.limit})</span>
          <Button variant="ghostFilled" size="md" dataTestId="local-turn-queue-stop" onClick={onInterrupt} style={{
            border: `1px solid ${C.warning}`, color: C.warningText, whiteSpace: 'nowrap', flexShrink: 0,
          }}>Стоп</Button>
        </div>
      );
    }

    case 'truncated':
      return (
        <div style={{
          alignSelf: 'center', maxWidth: '100%', display: 'flex', alignItems: 'center', gap: 8,
          background: C.warningBg, border: `1px solid ${C.warning}`, borderRadius: 8, padding: '6px 12px',
          fontSize: 12.5, color: C.warningText,
        }}>
          <span>✂</span>
          <span>Ответ обрезан — достигнут лимит токенов в ответе</span>
        </div>
      );

    case 'redacted_thinking':
      return (
        <div style={{
          display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px',
          background: C.bgSelected, border: `1px solid ${C.border}`, borderRadius: 10,
          fontSize: 12.5, fontStyle: 'italic', color: C.textMuted,
        }}>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" /><path d="M7 11V7a5 5 0 0 1 10 0v4" /></svg>
          Размышление скрыто (зашифровано провайдером)
        </div>
      );

    case 'session_ended':
      return (
        <div style={{
          alignSelf: 'center', maxWidth: '100%', display: 'flex', alignItems: 'center', gap: 9, flexWrap: 'wrap', justifyContent: 'center',
          background: C.dangerBg, border: `1px solid ${C.dangerBorder}`, borderRadius: 8, padding: '7px 12px', fontSize: 12.5, color: C.dangerText,
        }}>
          <AlertTriangle size={13} strokeWidth={2} style={{ flexShrink: 0 }} /><span>{asstName}: сессия прервана неожиданно</span>
          {online && (
            <button onClick={onRetry} style={{ fontSize: 12, padding: '3px 10px', borderRadius: 6, border: `1px solid ${C.dangerBorder}`, background: C.bgWhite, cursor: 'pointer', color: C.dangerText, whiteSpace: 'nowrap' }}>Повторить</button>
          )}
        </div>
      );

    case 'error_group': {
      // QA Fold 8: «Завершённые с ошибкой (N)» с катом по дням. Локальный стейт
      // раскрытия — useState по индексу (item не имеет id, и по ref на сам объект
      // состояние пережило бы перерисовки ленты). Кат показывает число ошибок в
      // группе; внутри — строки-компакты с `↻` при canRetry && online.
      return <ErrorGroupView item={item} online={online} onRetry={onRetry} />;
    }

    case 'error':
      // Обрыв хода, за которым сразу идёт карточка server_restart (авто-продолжение):
      // красный баннер «отправьте ещё раз» избыточен — синяя пилюля уже сообщает об
      // обрыве и говорит, что ход продолжается. Соседство решает ChatPanel (hideAbortBanner).
      if (hideAbortBanner) return null;
      return (
        <ErrorCard
          item={item}
          online={online}
          onRetry={onRetry}
          onDropWindow1M={onDropWindow1M}
        />
      );

    default:
      return null;
  }
});

// Кат «Завершённые с ошибкой (N)» (QA Fold 8): список прошлых ошибок под катом. Локальный
// useState раскрытия — на весь жизненный цикл компонента, переживает ремоунт чата.
// Одиночная ошибка прошлого дня ката не получает: раскрывать нечего, показываем сразу
// ту же компактную строку (по критерию приёмки — строка, а не полный баннер).
function ErrorGroupView({ item, online, onRetry }: {
  item: Extract<ChatItem, { kind: 'error_group' }>;
  online: boolean;
  onRetry: () => void;
}) {
  const [open, setOpen] = useState(false);
  const dateLabel = formatErrorGroupDate(item.date);
  const rows = (
    <div style={{ display: 'flex', flexDirection: 'column' }}>
      {item.items.map((err, i) => (
        <ErrorGroupRow key={i} err={err} online={online} onRetry={onRetry} topBorder={i > 0} />
      ))}
    </div>
  );

  if (item.items.length === 1) {
    return (
      <div style={{
        display: 'flex', alignItems: 'center', gap: 10,
        background: C.dangerBg, border: `1px solid ${C.dangerBorder}`,
        borderRadius: R.lg, padding: '5px 12px', fontFamily: FONT.sans,
      }}>
        <AlertTriangle size={13} strokeWidth={2} style={{ flexShrink: 0, color: C.dangerText }} />
        <span
          style={{ flex: 1, minWidth: 0, fontSize: 12.5, color: C.dangerText, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
          title={item.items[0].text}
        >
          {item.items[0].text}
        </span>
        <span style={{ flexShrink: 0, fontSize: 11.5, color: C.textMuted }}>{dateLabel}</span>
        {!!item.items[0].canRetry && online && (
          <ErrorRetryButton onRetry={onRetry} />
        )}
      </div>
    );
  }

  return (
    <div style={{
      background: C.bgCard, border: `1px solid ${C.borderLight}`,
      borderRadius: R.lg, overflow: 'hidden',
    }}>
      <button
        type="button"
        onClick={() => setOpen(v => !v)}
        aria-expanded={open}
        style={{
          width: '100%', display: 'flex', alignItems: 'center', gap: 10,
          padding: '8px 12px', background: 'transparent', border: 'none',
          cursor: 'pointer', textAlign: 'left', fontFamily: FONT.sans,
        }}
      >
        <ChevronDown
          size={14} strokeWidth={2}
          style={{ transform: open ? 'rotate(0deg)' : 'rotate(-90deg)', transition: 'transform 0.15s ease', flexShrink: 0, color: C.textSecondary }}
        />
        <span style={{ fontSize: 13, color: C.textHeading, fontWeight: 600 }}>
          Завершённые с ошибкой
        </span>
        <span style={{
          flexShrink: 0, fontFamily: FONT.mono, fontSize: 10.5, fontWeight: 600,
          letterSpacing: '0.04em', textTransform: 'uppercase',
          color: C.dangerText, background: C.dangerBg,
          border: `1px solid ${C.dangerBorder}`,
          borderRadius: 999, padding: '1px 7px',
        }}>{item.items.length}</span>
        <span style={{ marginLeft: 'auto', fontSize: 11.5, color: C.textMuted, flexShrink: 0 }}>
          {dateLabel}
        </span>
      </button>
      {open && (
        <div style={{ borderTop: `1px solid ${C.borderLight}` }}>{rows}</div>
      )}
    </div>
  );
}

// Строка ошибки внутри группы: текст с ellipsis + тихое «↻», если повтор ещё возможен
function ErrorGroupRow({ err, online, onRetry, topBorder }: {
  err: Extract<ChatItem, { kind: 'error' }>;
  online: boolean;
  onRetry: () => void;
  topBorder: boolean;
}) {
  return (
    <div style={{
      display: 'flex', alignItems: 'center', gap: 10,
      padding: '6px 12px',
      background: C.dangerBg, borderTop: topBorder ? `1px solid ${C.dangerBorder}` : 'none',
      fontFamily: FONT.sans,
    }}>
      <span style={{ flex: 1, minWidth: 0, fontSize: 12.5, color: C.dangerText, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={err.text}>
        {err.text}
      </span>
      {!!err.canRetry && online && <ErrorRetryButton onRetry={onRetry} />}
    </div>
  );
}

function ErrorRetryButton({ onRetry }: { onRetry: () => void }) {
  return (
    <button
      type="button"
      onClick={onRetry}
      aria-label="Повторить"
      style={{
        width: 26, height: 26, flexShrink: 0,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        background: C.bgWhite, color: C.dangerText,
        border: `1px solid ${C.dangerBorder}`,
        borderRadius: R.md, cursor: 'pointer', padding: 0,
      }}
    >
      <RotateCcw size={13} strokeWidth={2.2} />
    </button>
  );
}

// Отказ хода: проект вышел из сферы персоны чата. Не ошибка сбоя, а требование решения —
// warning-карточка с единственным действием «Сменить собеседника» (откроет выбор в композере).
// Повтор бессмыслен, «Вернуть проект в сферу» намеренно нет (решение владельца).
function ZoneRefusalCard({ text }: { text: string }) {
  // Имя персоны и сферы — из данных чата, а не из текста ошибки; нет данных — короткая подпись
  const persona = useContext(PersonaContext);
  const spheresOn = useFeature(FLAGS.spheres);
  const spheres = useSpheres(spheresOn);
  const sphereName = persona?.sphereId ? spheres.find(s => s.id === persona.sphereId)?.name : undefined;
  const caption = persona && sphereName
    ? `${persona.name} работает только в проектах сферы «${sphereName}». Сообщение сохранено в поле ввода — отправится новому собеседнику.`
    : 'Сообщение сохранено в поле ввода — отправится новому собеседнику.';
  return (
    <div role="alert" style={{
      background: C.warningBg, borderRadius: R.lg, padding: `${SP.md}px ${SP.lg}px`,
      border: `1px solid ${C.warning}`, color: C.warningText, fontFamily: FONT.sans,
      display: 'flex', alignItems: 'flex-start', gap: SP.sm,
    }}>
      <AlertTriangle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={{ flexShrink: 0, marginTop: 2 }} />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: FS.base, fontWeight: 600, overflowWrap: 'break-word' }}>{text}</div>
        <div style={{ fontSize: FS.sm, color: C.textSecondary, marginTop: 2 }}>
          {caption}
        </div>
        <div style={{ marginTop: SP.md }}>
          <Button
            size="xs"
            onClick={() => window.dispatchEvent(new Event(OPEN_COMPANION_PICKER_EVENT))}
          >
            Сменить собеседника
          </Button>
        </div>
      </div>
    </div>
  );
}

// Потолок высоты текста ошибки: ≈10 строк — та же высота, что у detail-блока
// PermissionRequestView. Аккуратный текст фолбэка (заголовок + поставщики + подсказка)
// в лимит помещается целиком, без скролла
const ERROR_TEXT_MAX_H = 180;

// Карточка ошибки хода. Три возможных действия: «Повторить» (canRetry, inline справа от
// текста), «Продолжить в стандартном окне» (item.action === 'window-1m-drop', вторичная
// кнопка под текстом — отказ по окну 1M, единственный путь снять суффикс [1m] с чата),
// и текст ошибки запроса (если сервер вернул 400/404). Локальный useState держит фазу
// ожидания и текст отказа: после успеха кнопка исчезает сама (без parent-перерендера),
// повторные клики блокируются пока loading, иначе двойной POST снимет суффикс дважды.
// canRetry-вариант и кнопка окна не пересекаются по смыслу (повтор хода против смены
// модели), но физически могут жить рядом — поэтому Retry рисуется inline, а drop-кнопка
// строкой ниже, на своей полосе. Под 360 CSS «Продолжить в стандартном окне» помещается
// в одну строку (Button size xs, fontSize 12) — оборачивать в свою полку не пришлось.
function ErrorCard({ item, online, onRetry, onDropWindow1M }: {
  item: Extract<ChatItem, { kind: 'error' }>;
  online: boolean;
  onRetry: () => void;
  onDropWindow1M?: () => Promise<{ ok: boolean; error?: string }>;
}) {
  const [dropLoading, setDropLoading] = useState(false);
  // После успешного drop кнопка уходит — модель в шапке чата уже без [1m], это и есть
  // подтверждение. Отдельной плашки не надо (требование задачи)
  const [dropResolved, setDropResolved] = useState(false);
  const [dropError, setDropError] = useState<string | null>(null);
  // useIsMobile: тач-цель «Повторить» на мобиле — Button md (40 px, дефект e4d80cb1).
  // «Продолжить в стандартном окне» на 360 влезает в Button xs без переноса — та кнопка
  // остаётся xs (замер из исходной задачи)
  const isMobile = useIsMobile();
  const showDrop = item.action === 'window-1m-drop' && !!onDropWindow1M && !dropResolved;
  // Ход локального проекта отказан: папка не под разрешёнными корнями агента — команда для машины
  const projectCtx = useContext(ChatProjectContext);
  const rootsHint = !!projectCtx?.local && isRootNotAllowed(item.text);

  const handleDrop = useCallback(async () => {
    if (!onDropWindow1M || dropLoading) return;
    setDropLoading(true);
    setDropError(null);
    try {
      const res = await onDropWindow1M();
      if (res.ok) {
        setDropResolved(true);
      } else {
        // 400 «переключать нечего» / 404 — отдаём человеческий текст с сервера, не молчим.
        // Если error пустой (нештатный случай) — показываем общий фолбэк
        setDropError(res.error ?? 'Не удалось переключить чат на стандартное окно.');
      }
    } catch (err) {
      // Сетевой сбой / парсинг — request() бросает Error с message
      setDropError(err instanceof Error ? err.message : 'Не удалось переключить чат на стандартное окно.');
    } finally {
      setDropLoading(false);
    }
  }, [onDropWindow1M, dropLoading]);

  if (isZoneRefusal(item)) return <ZoneRefusalCard text={item.text} />;

  // Карточка ошибки → Notice tone="danger" + Button (находка 1.6 п.3): рамка и «Повторить»
  // были самодельными; теперь — примитивы. Потолок высоты текста держим: сырая
  // многострочная ошибка (JSON/HTML от сломанного прокси) не должна растягивать ленту
  return (
    <Notice
      tone="danger"
      icon={AlertTriangle}
      data-testid="chat-error-card"
      action={item.canRetry && online ? <Button size={isMobile ? 'md' : 'xs'} variant="ghostFilled" onClick={onRetry}>Повторить</Button> : undefined}
    >
      <div style={{
        whiteSpace: 'pre-wrap', overflowWrap: 'break-word',
        maxHeight: ERROR_TEXT_MAX_H, overflow: 'auto',
      }}>{item.text}</div>
      {showDrop && (
        <div style={{ marginTop: SP.sm, display: 'flex', flexDirection: 'column', gap: SP.sm }}>
          <Button
            variant="ghostFilled"
            size="xs"
            loading={dropLoading}
            onClick={handleDrop}
            // Подпись: предупреждаем про 200K, длинный разговор может не поместиться —
            // именно та формулировка, которой раньше не хватало в тексте ошибки (теперь
            // тут, чтобы не врать «поместится» для всех чатов одинаково)
            title="Окно чата станет 200 тысяч токенов — длинный разговор может не поместиться"
          >
            Продолжить в стандартном окне
          </Button>
          {dropError && (
            <div style={{
              fontSize: FS.sm, color: C.dangerText, opacity: 0.85,
              whiteSpace: 'pre-wrap', overflowWrap: 'break-word',
            }}>
              {dropError}
            </div>
          )}
        </div>
      )}
      {rootsHint && projectCtx && (
        <div style={{ marginTop: SP.sm }}>
          <RootsAddHint rootPath={projectCtx.rootPath} platform={projectCtx.devicePlatform} />
        </div>
      )}
    </Notice>
  );
}

// Метка даты в шапке error_group: «сегодня» (такого быть не может — сегодняшние идут
// баннерами), «вчера», «12 авг» (в этом году), иначе «12.08.2026». Дробление по дням
// идёт в ChatPanel, а тут только человеческое представление.
function formatErrorGroupDate(dayStart: number): string {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const dayMs = 24 * 60 * 60 * 1000;
  const diff = Math.round((today.getTime() - dayStart) / dayMs);
  if (diff === 0) return 'сегодня';
  if (diff === 1) return 'вчера';
  if (diff > 1 && diff < 7) return `${diff} дн назад`;
  const d = new Date(dayStart);
  const months = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
  const sameYear = d.getFullYear() === today.getFullYear();
  const day = d.getDate();
  const month = months[d.getMonth()];
  return sameYear ? `${day} ${month}` : `${day}.${String(d.getMonth() + 1).padStart(2, '0')}.${d.getFullYear()}`;
}

// Экспорт для тестов (TodoPlanCard.test.ts).
export { TodoPlanView as TodoPlanViewForTest };
