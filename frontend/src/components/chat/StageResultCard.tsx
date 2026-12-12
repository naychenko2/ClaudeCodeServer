// Карточка результата этапа (S-DL, макет stage-result-card.html): выжимка итога
// интерактивного этапа (interview/plan/design) + ссылки на макеты + решение владельца.
// Не копирует результат, а ссылается на ту же версию, что видна на странице фичи:
// источник правды — задача (TaskItem.ResultVersion / StageDecision), карточка — снимок.
//
// Состояния (state из ленты/сверки с задачей):
//   pending    — ждёт решения: «Согласовать» / «На доработку» (комментарий 1–4000);
//   approved   — согласовано владельцем; кнопок нет;
//   returned   — возвращено на доработку; комментарий возврата виден; кнопок нет;
//   superseded — версию вытеснила новая («смотрите vN ниже»); кнопок нет;
//   '' (пусто) — только показ: согласование выключено в маршруте (Show ≠ Approval);
//                кнопок нет.
// Права: решение принимает только владелец проекта (403 feature_owner_only) — не
// владелец видит карточку, кнопки disabled с подписью «решает владелец».
//
// Конкурентность: состояние применяется, только если версия больше текущей или та же
// при текущем pending (гард — lib/stageDecision.canApplyStageState). Запоздалый ответ
// vN не откатывает vN+1 и решение другой поверхности. Снимок state в истории после
// решения НЕ обновляется — карточка сверяется с задачей: стор задач (task_changed)
// и GET /api/tasks/{id} после 409 stale_version.
// Read-only план — только TeamPlanView (второго вида нет): карточка план не рендерит,
// у неё выжимка и ссылки; подтверждение маршрута и ревью — другие компоненты.

import { useContext, useMemo, useRef, useState } from 'react';
import { ArrowRight, Check, RotateCcw, Info } from 'lucide-react';
import type { ChatItem } from '../../types';
import type { Task } from '../../features/tasks/types';
import { C, FS, FONT, R, SHADOW, SP } from '../../lib/design';
import { basename } from '../../lib/paths';
import { useIsMobile } from '../../lib/breakpoints';
import { useTasks } from '../../lib/tasks';
import { Button } from '../ui/Button';
import { Badge, type BadgeTone } from '../ui/Badge';
import { MarkdownContent, FileLink } from './MarkdownContent';
import { ChatOpenFileContext, ChatProjectContext } from './contexts';
import {
  STAGE_PENDING, STAGE_APPROVED, STAGE_RETURNED, STAGE_SUPERSEDED,
  stageDecisionSnapshotOf, resolveCardState,
} from '../../lib/stageDecision';
import {
  submitStageDecision, fetchStageTask,
  type StageContinuation, type StageContinuationReason,
} from '../../lib/stageDecisionApi';
import { isParticipant } from '../../features/projects/members/participantGate';

type StageResultItem = Extract<ChatItem, { kind: 'stage_result' }>;

// Подписи ролей этапа-артефакта (как есть с бэка: interview | plan | design)
const ROLE_LABEL: Record<string, string> = { interview: 'интервью', plan: 'план', design: 'дизайн' };
const ROLE_TONE: Record<string, BadgeTone> = { interview: 'info', plan: 'plan', design: 'accent' };

// Бейдж состояния решения: текст + тон. Пустое состояние (только показ) — отдельная ветка.
const STATE_BADGE: Record<string, { text: string; tone: BadgeTone }> = {
  [STAGE_PENDING]: { text: 'ждёт согласования', tone: 'warning' },
  [STAGE_APPROVED]: { text: 'согласовано', tone: 'success' },
  [STAGE_RETURNED]: { text: 'возвращено', tone: 'danger' },
  [STAGE_SUPERSEDED]: { text: 'заменена', tone: 'neutral' },
};

// Акцентная полоса карточки по состоянию
const STATE_ACCENT: Record<string, string> = {
  [STAGE_PENDING]: C.accent,
  [STAGE_APPROVED]: C.success,
  [STAGE_RETURNED]: C.warning,
  [STAGE_SUPERSEDED]: C.textMuted,
};

// Комментарий возврата: 1–4000 символов после trim (валидирует и бэк, DecideStageResult)
const COMMENT_MIN = 1;
const COMMENT_MAX = 4000;

// SA3: исход продолжения после «Согласовать» — ОДНА строка состояния отдельно от факта
// сохранения решения (started — раздача задач волны, не подтверждение запуска
// исполнителей; штатный отказ при запуске виден на карточке step-задачи, не здесь).
// Обычный none — в том числе none/not_plan, none/no_staff и ответ старого сервера
// без полей (парсер гасит их в none без причины) — строки не даёт; явную пару
// none/no_chat (SA2) отличаем от такого ответа по причине. Отказ с незнакомой причиной
// трактуем как failed: «продолжить не удалось» — честная формулировка любого
// нераспознанного исхода отказа.
function continuationLine(
  continuation: StageContinuation,
  reason: StageContinuationReason | null,
): string | null {
  switch (continuation) {
    case 'started': return 'Решение сохранено, работа продолжена';
    case 'already': return 'Решение сохранено, работа уже идёт';
    case 'refused':
      if (reason === 'stopped') return 'Решение сохранено, продолжение не начато: штаб остановлен';
      if (reason === 'budget') return 'Решение сохранено, продолжение не начато: исчерпан бюджет';
      return 'Решение сохранено, продолжить работу не удалось. Напишите в чат';
    case 'none':
      return reason === 'no_chat'
        ? 'Решение сохранено, продолжение не начато: ключевой чат недоступен'
        : null;
  }
}

export function StageResultCard({ item, online = true }: {
  item: StageResultItem;
  online?: boolean;
}) {
  const isMobile = useIsMobile();
  const onOpenFile = useContext(ChatOpenFileContext);
  const projectCtx = useContext(ChatProjectContext);

  // Сверка с задачей (task_changed → стор задач): источник правды решения. Стор может
  // не быть загружен (чат без стора задач) — тогда карточка живёт снимком ленты.
  const tasks = useTasks();
  const storeTask = tasks.find(t => t.id === item.taskId);

  // Ответ POST / GET после 409 — свежее стора; хранится как снимок задачи
  const [responseTask, setResponseTask] = useState<Task | null>(null);
  const [ownerOnly, setOwnerOnly] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [returnForm, setReturnForm] = useState(false);
  const [comment, setComment] = useState('');
  // SA3: исход продолжения, привязанный к ВЕРСИИ карточки — строка показывается под
  // approved-карточкой только своей версии. Версию несёт сам снимок: поздний ответ для
  // vN не рисует строку на vN+1 (сравнение по версии, не по порядку прихода);
  // повтор (already/unchanged) той же версии обновляет строку — она отражает
  // последний актуальный ответ.
  const [continuation, setContinuation] = useState<{ version: number; line: string | null } | null>(null);
  // Номер запроса строки продолжения: внутри одной версии строку обновляет только
  // ответ на ПОСЛЕДНИЙ запрос — поздний ответ первого из двух быстрых кликов
  // (его волна claim'ом уже занята, пришёл бы started) не перекрашивает already
  const lastLineReq = useRef(0);

  // Эффективное состояние: лента — база, снимок задачи (ответ или стор) накладывается
  // через гард версий. Ответ свежее стора — он и берётся, когда есть.
  const view = useMemo(() => {
    const source = responseTask ?? storeTask;
    return resolveCardState(item, source ? stageDecisionSnapshotOf(source) : null);
  }, [item, storeTask, responseTask]);

  const roleLabel = ROLE_LABEL[item.role] ?? item.role;
  const roleTone = ROLE_TONE[item.role] ?? 'neutral';
  const title = storeTask?.title;
  const showOnly = view.state === '';
  const badge = STATE_BADGE[view.state];
  const accent = STATE_ACCENT[view.state] ?? C.border;

  // Кнопки решения активны, только пока карточка ждёт решения, чат онлайн и право есть.
  // Устаревшие кнопки не действуют (решение — по текущей версии).
  // Право считается ДО первого клика (образец ownerSettingsDeniedReason): участник общего
  // проекта (editor/reader по myRole контекста) не решает — кнопки disabled с подписью
  // «решает владелец»; серверный 403 feature_owner_only остаётся страховкой. Обычный
  // проект (myRole нет) и чат вне проекта — как раньше: myRole авторитетна только когда есть.
  const decideDenied = ownerOnly || isParticipant(projectCtx);
  const canDecide = view.state === STAGE_PENDING && online && !decideDenied && !busy;
  const commentLen = comment.trim().length;
  const commentValid = commentLen >= COMMENT_MIN && commentLen <= COMMENT_MAX;

  const decide = async (decision: 'approved' | 'returned') => {
    if (!canDecide) return;
    if (decision === 'returned' && !commentValid) return;
    const lineReq = ++lastLineReq.current;
    setBusy(true);
    setError(null);
    const res = await submitStageDecision(item.taskId, {
      version: view.version,
      decision,
      ...(decision === 'returned' ? { comment: comment.trim() } : {}),
    });
    if (res.kind === 'ok') {
      // Состояние — из task ответа (applied) либо без изменений (unchanged: повтор того
      // же решения той же версии — состояние не меняется, карточка уже в нём)
      setResponseTask(res.task);
      setReturnForm(false);
      setComment('');
      // SA3: исход продолжения — только у «Согласовать», привязан к версии запроса
      // (той же, что ушла в теле POST): поздний ответ v1 не тронет строку v2.
      // Внутри версии — только ответ на последний запрос (lastLineReq)
      if (decision === 'approved' && lineReq === lastLineReq.current)
        setContinuation({
          version: view.version,
          line: continuationLine(res.continuation, res.continuationReason),
        });
    } else if (res.kind === 'stale') {
      // Версия устарела: сверяемся с задачей и перерисовываемся (карточка покажет
      // текущую версию/решение); GET не удался — показываем текст, состояние прежнее
      try {
        setResponseTask(await fetchStageTask(item.taskId));
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    } else if (res.kind === 'owner-only') {
      // Решение принимает только владелец: кнопки гаснут с подписью
      setOwnerOnly(true);
    } else {
      setError(res.error);
    }
    setBusy(false);
  };

  const mockups = item.mockupPaths ?? [];
  const shownMockups = mockups.slice(0, 3);

  return (
    <div
      data-testid="stage-result-card"
      style={{
        border: `1px solid ${C.border}`, borderLeft: `3px solid ${accent}`,
        borderRadius: R.xl, padding: isMobile ? '11px 12px' : '12px 14px',
        background: C.bgCard, boxShadow: SHADOW.card,
        display: 'flex', flexDirection: 'column', gap: SP.sm,
      }}
    >
      {/* Шапка: тег роли · название · версия · бейдж состояния */}
      <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm, flexWrap: 'wrap', minWidth: 0 }}>
        <Badge size="xs" tone={roleTone}>{roleLabel}</Badge>
        {title && (
          <span style={{
            fontSize: FS.sm, fontWeight: 600, color: C.textHeading, minWidth: 0,
            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '100%',
          }} title={title}>
            {title}
          </span>
        )}
        <span data-testid="stage-result-version" style={{
          fontFamily: FONT.mono, fontSize: FS.xs, color: C.textMuted, flexShrink: 0,
        }}>
          v{view.version}
        </span>
        {/* Бейдж состояния: у Badge нет data-testid — обёртка span для тестов */}
        <span data-testid="stage-result-state" style={{ display: 'inline-flex' }}>
          {showOnly
            ? <Badge size="xs" tone="neutral">только показ</Badge>
            : badge && <Badge size="xs" tone={badge.tone}>{badge.text}</Badge>}
        </span>
      </div>

      {/* Выжимка: первый абзац ResultMarkdown (карточка — выжимка, полный текст у задачи) */}
      {item.summary && (
        <div style={{ fontSize: FS.sm, color: C.textSecondary, lineHeight: 1.5, minWidth: 0, overflowWrap: 'anywhere' }}>
          <MarkdownContent text={item.summary} />
        </div>
      )}

      {/* Макеты этапа: пути из ResultMarkdown + LinkedFiles (до трёх, остальные — счётчиком) */}
      {shownMockups.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
          {shownMockups.map(p => (
            <span key={p} style={{ fontFamily: FONT.mono, fontSize: FS.xs, color: C.textMuted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {onOpenFile
                ? <FileLink path={p} onOpen={onOpenFile} mono>{basename(p)}</FileLink>
                : basename(p)}
            </span>
          ))}
          {mockups.length > shownMockups.length && (
            <span style={{ fontSize: FS.xs, color: C.textMuted }}>
              + {mockups.length - shownMockups.length} на странице фичи
            </span>
          )}
        </div>
      )}

      {/* ─── Итог состояний ─── */}
      {view.state === STAGE_SUPERSEDED && (
        <div data-testid="stage-result-superseded" style={{
          display: 'flex', alignItems: 'flex-start', gap: 6, fontSize: FS.sm,
          color: C.textSecondary, lineHeight: 1.45,
        }}>
          <ArrowRight size={13} color={C.textMuted} strokeWidth={2} style={{ flexShrink: 0, marginTop: 2 }} />
          <span>
            Эта версия заменена{view.supersededBy != null ? ` — смотрите v${view.supersededBy} ниже` : ''}.
            Решение по v{view.version} не требуется.
          </span>
        </div>
      )}

      {view.state === STAGE_APPROVED && (
        <div data-testid="stage-result-approved" style={{
          display: 'flex', alignItems: 'flex-start', gap: 6, fontSize: FS.sm,
          color: C.successText, lineHeight: 1.45,
        }}>
          <Check size={13} strokeWidth={2.6} style={{ flexShrink: 0, marginTop: 2 }} />
          <span>
            Согласовано владельцем проекта
            {view.decidedBy ? ` · ${view.decidedBy}` : ''}. Следующие зависимые этапы могут стартовать.
          </span>
        </div>
      )}

      {/* SA3: исход продолжения — отдельная строка под фактом решения, не более одной.
          Показываем только версии, к которой привязан снимок (гард по версии, не по
          порядку прихода), и только у approved */}
      {view.state === STAGE_APPROVED && continuation && continuation.line != null
        && view.version === continuation.version && (
        <div data-testid="stage-result-continuation" style={{
          fontSize: FS.sm, color: C.textSecondary, lineHeight: 1.45, minWidth: 0,
        }}>
          {continuation.line}
        </div>
      )}

      {view.state === STAGE_RETURNED && (
        <div data-testid="stage-result-returned" style={{ display: 'flex', flexDirection: 'column', gap: SP.xs }}>
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6, fontSize: FS.sm, color: C.warningText, lineHeight: 1.45 }}>
            <RotateCcw size={13} strokeWidth={2.2} style={{ flexShrink: 0, marginTop: 2 }} />
            <span>
              Возвращено на доработку{view.decidedBy ? ` · ${view.decidedBy}` : ''}.
              Новый результат придёт этой же карточкой.
            </span>
          </div>
          {view.comment && (
            <div style={{
              borderLeft: `2px solid ${C.border}`, padding: '4px 8px',
              fontSize: FS.sm, color: C.textSecondary, lineHeight: 1.45, overflowWrap: 'anywhere',
            }}>
              «{view.comment}»
            </div>
          )}
        </div>
      )}

      {showOnly && (
        <div data-testid="stage-result-showonly" style={{
          display: 'flex', alignItems: 'flex-start', gap: 6, fontSize: FS.sm,
          color: C.textMuted, lineHeight: 1.45,
        }}>
          <Info size={13} strokeWidth={2} style={{ flexShrink: 0, marginTop: 2 }} />
          <span>
            Согласование выключено в маршруте. Карточка показывает результат — решать нечего,
            зависимые этапы идут дальше. Результат остаётся на странице фичи.
          </span>
        </div>
      )}

      {/* ─── Решение (только pending) ─── */}
      {view.state === STAGE_PENDING && (
        returnForm ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm }}>
            <div style={{ fontSize: FS.sm, color: C.textSecondary }}>
              Что вернуть на доработку — комментарий обязателен, 1–4000 символов
            </div>
            <textarea
              data-testid="stage-result-comment"
              value={comment}
              onChange={e => setComment(e.target.value)}
              rows={3}
              maxLength={COMMENT_MAX}
              placeholder="Например: в мобильной шторке потерялся шаг «Готово» — верните кнопку в липкий подвал"
              style={{
                width: '100%', boxSizing: 'border-box', borderRadius: R.lg,
                border: `1px solid ${C.border}`, background: C.bgWhite, padding: '8px 10px',
                fontSize: FS.base, color: C.textHeading, fontFamily: FONT.sans, resize: 'none', outline: 'none',
              }}
            />
            <div style={{ display: 'flex', gap: SP.sm, flexWrap: 'wrap' }}>
              <Button size="sm" disabled={!commentValid || !online || busy}
                dataTestId="stage-result-submit-return"
                onClick={() => void decide('returned')} style={{ flex: 1, minWidth: 130 }}>
                Отправить возврат · v{view.version}
              </Button>
              <Button size="sm" variant="ghost" disabled={busy}
                onClick={() => { setReturnForm(false); setComment(''); }}>
                Отмена
              </Button>
            </div>
            <div style={{ fontSize: FS.xs, color: C.textMuted, lineHeight: 1.45 }}>
              Комментарий уйдёт в чат исполнителя. Следующий результат станет v{view.version + 1},
              эта карточка — «заменена».
            </div>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: SP.xs }}>
            <div style={{ fontSize: FS.sm, color: C.textSecondary }}>
              Ждёт решения владельца проекта · версия v{view.version}
            </div>
            <div style={{ display: 'flex', gap: SP.sm, flexWrap: 'wrap' }}>
              <Button size="sm" disabled={!canDecide} dataTestId="stage-result-approve"
                loading={busy} onClick={() => void decide('approved')} style={{ flex: 1, minWidth: 130 }}>
                Согласовать
              </Button>
              <Button size="sm" variant="ghostFilled" disabled={!canDecide} dataTestId="stage-result-rework"
                onClick={() => setReturnForm(true)}>
                На доработку
              </Button>
            </div>
            {decideDenied && (
              <div data-testid="stage-result-owner-only" style={{ fontSize: FS.xs, color: C.textMuted }}>
                Решает владелец проекта. Вы видите результат и комментарии.
              </div>
            )}
          </div>
        )
      )}

      {error && (
        <div data-testid="stage-result-error" style={{ fontSize: FS.xs, color: C.dangerText }}>
          {error}
        </div>
      )}
    </div>
  );
}