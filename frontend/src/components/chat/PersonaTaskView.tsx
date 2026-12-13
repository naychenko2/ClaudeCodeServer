import { memo, useContext, useEffect, useMemo, useState } from 'react';
import { Bot, ChevronRight, ChevronUp } from 'lucide-react';
import type { ChatItem, Persona } from '../../types';
import { C, FONT, FS, R, SHADOW, SP } from '../../lib/design';
import { ICON_SIZE, ICON_STROKE } from '../ui/icons';
import { useIsMobile } from '../../lib/breakpoints';
import { usePersonas, ensurePersonasLoaded } from '../../lib/personas';
import { personaLabel } from '../../lib/personaDisplay';
import { splitAgentResultTail, formatTailTokens, formatTailDuration, isAsyncLaunchAck, bgEmptyAnswerNote } from '../../lib/agentTail';
import { PersonaAvatar } from '../../components/personas/PersonaAvatar';
import { AGENT_COLORS } from '../AgentSelector';
import { ToolUseView, toolWord } from './ToolUseView';
import { AgentTextBlock, AgentThinkingBlock, CollapsibleMarkdownBody, NEUTRAL_AGENT_ACCENT } from './AgentContentBlocks';
import { MarkdownContent } from './MarkdownContent';
import { markdownToPlain } from '../../lib/markdownPlain';
import { itemKey, type ActivityEntry } from './timeline';
import { ChatProjectContext, ChatSessionContext } from './contexts';
import { useSubagentModelChip } from '../../lib/presets';
import { useSphereOf } from '../../lib/useSphereOf';
import { isZonedPersona, visibleIn, type SphereOf } from '../../lib/personaZone';

type ToolUseItem = Extract<ChatItem, { kind: 'tool_use' }>;

// Вызов сабагента (встроенный Task/Agent) — сравнение без регистра, как AGENT_TOOLS
// в useSessionArtifacts
export function isAgentToolUse(name: string): boolean {
  const n = name.toLowerCase();
  return n === 'task' || n === 'agent';
}

// Персона по типу сабагента (handle): общий резолв и для Task-вызовов чата
// (subagent_type), и для агентов Workflow (agentType из meta.json)
// projectId — контекст чата: handle уникален только в контексте (глобальные + персоны
// одного проекта), тёзки из ЧУЖИХ проектов не матчатся (зеркало PersonaManager.GetByHandle).
// Страховка на случай остаточных дублей: проектная и сферная приоритетнее глобальной.
export function findPersonaByAgentType(agentType: string | undefined, personas: Persona[], projectId: string | null, sphereOf?: SphereOf): Persona | null {
  const handle = agentType?.trim().toLowerCase();
  if (!handle) return null;
  const inContext = personas.filter(p => p.handle?.toLowerCase() === handle
    && visibleIn(p, projectId ?? undefined, sphereOf));
  return inContext.find(isZonedPersona) ?? inContext[0] ?? null;
}

// Персона, с которой консультируется этот Task-вызов (по input.subagent_type == handle);
// null — обычный сабагент (Explore/general-purpose/кастомный). Используется и здесь
// (фолбэк на ToolUseView), и в ChatPanel (передать вложенную активность внутрь карточки).
export function findConsultedPersona(item: ToolUseItem, personas: Persona[], projectId: string | null, sphereOf?: SphereOf): Persona | null {
  if (!isAgentToolUse(item.name)) return null;
  const inp = (item.input ?? {}) as { subagent_type?: unknown; agentType?: unknown };
  const handle = typeof inp.subagent_type === 'string' ? inp.subagent_type
    : typeof inp.agentType === 'string' ? inp.agentType : '';
  return findPersonaByAgentType(handle, personas, projectId, sphereOf);
}

// Презентационная карточка «консультация персоны»: идентичность (аватар + «Роль (Имя)» +
// @handle + цвет), вопрос, слот активности (children) и ответ. Используется и для
// Task-вызовов чата (PersonaTaskView), и для агентов Workflow (WorkflowBlockView).
// Без persona — карточка «просто агента»: нейтральная серая шапка «Агент» + роль вызова
// (agentRole), остальная структура идентична.
// Системный хвост CLI в ответе (agentId + <usage>) вырезается и рендерится
// аккуратной строкой метрик «токены · действия · время».
export function PersonaConsultCard({ persona, agentRole, question, summary, running, isError, aborted, answer, children, badge = 'консультант', emptyAnswerNote, statusLine, metrics, runningLabel, collapsed, fallbackTitle = 'Агент', showModelChip = true, quiet = false, onCollapse }: {
  persona?: Persona | null;
  agentRole?: string;         // тип/роль обычного агента (не-персоны), если информативна
  question: string;           // полный вопрос (раскрывается кликом)
  summary?: string;           // короткое описание вопроса (description вызова)
  running: boolean;
  isError: boolean;
  aborted?: boolean;          // фоновый агент прерван — статус в шапке, иначе карточка молчит об обрыве
  answer: string;
  children?: React.ReactNode; // секция активности между вопросом и ответом
  // Чип роли вызова в шапке: 'консультант' у Task-консультаций чата; null — скрыть
  // (в Workflow персона — полноценный агент, «консультант» там неверен)
  badge?: string | null;
  // Пометка вместо пустого ответа (напр. «Выдача прервана — ответа нет»);
  // undefined — дефолтная «Ответ передан без текста»
  emptyAnswerNote?: string;
  // Строка состояния фазы вместо блока «Вопрос» — тот же слот и стиль, но без подписи
  // и без раскрытия (карточка хода координатора: «Разбирает доклады волны 2»)
  statusLine?: string;
  // Явные метрики футера, когда системного хвоста CLI в ответе нет (ход считает вызывающий)
  metrics?: { tokens?: number; toolUses?: number; durationMs?: number };
  // Подпись у спиннера в шапке вместо дефолтной «Консультируется…»
  runningLabel?: string;
  // Свёрнутый вид: вместо карточки одна строка-кнопка, клик разворачивает.
  // Состоянием владеет вызывающий — карточка только рисует
  collapsed?: { summary: string; onToggle: () => void };
  // Заголовок шапки, когда персоны нет; дефолт «Агент» (ход координатора без персоны —
  // «Координатор»: карточка обязана сказать, чей это ход)
  fallbackTitle?: string;
  // Чип модели сабагента в шапке. false — ход не сабагентский (собственный ход чата),
  // и «модель, если позвать эту персону сабагентом» там ввела бы в заблуждение
  showModelChip?: boolean;
  // Приглушённая поверхность: карточка не должна перекрикивать элементы, ждущие
  // человека (вопрос, эскалация) — фон уровня C.bgCard и почти прозрачная шапка
  quiet?: boolean;
  // Свернуть карточку кликом по шапке (шеврон справа). Без пропса шапка не кликабельна
  onCollapse?: () => void;
}) {
  const { body: answerBody, tail } = useMemo(() => splitAgentResultTail(answer), [answer]);

  // Чип модели сабагента: разрешённое состояние для пары (персона, эта сессия) —
  // label/hint готовые с бэкенда. До загрузки не рисуем; у обычного агента чипа нет.
  const sessionId = useContext(ChatSessionContext);
  const modelChip = useSubagentModelChip(persona?.id, sessionId);

  // Длинный вопрос — свёрнут до двух строк, клик раскрывает
  const questionLong = question.length > 140;
  const [questionOpen, setQuestionOpen] = useState(false);

  // Отклик свёрнутой строки: наведение и прожатие (главный повторяющийся элемент ленты)
  const [rowHover, setRowHover] = useState(false);
  const [rowPress, setRowPress] = useState(false);
  const isMobile = useIsMobile();

  const surface = quiet ? C.bgCard : C.bgWhite;

  const accent = persona
    ? (AGENT_COLORS[persona.avatar?.color ?? ''] ?? NEUTRAL_AGENT_ACCENT)
    : NEUTRAL_AGENT_ACCENT;
  const title = persona ? personaLabel(persona) : fallbackTitle;
  // Метрики футера: явные пропсы приоритетнее хвоста CLI (у хода координатора хвоста нет)
  const shownMetrics = metrics ?? tail ?? undefined;
  const hasMetrics = !!shownMetrics
    && (shownMetrics.tokens != null || shownMetrics.toolUses != null || shownMetrics.durationMs != null);

  // Свёрнутый вид — одна строка-кнопка в рамке карточки (лицо + сводка хода)
  if (collapsed) {
    return (
      <button
        onClick={collapsed.onToggle}
        title="Развернуть"
        onMouseEnter={() => setRowHover(true)}
        onMouseLeave={() => { setRowHover(false); setRowPress(false); }}
        onMouseDown={() => setRowPress(true)}
        onMouseUp={() => setRowPress(false)}
        style={{
          display: 'flex', alignItems: 'center', gap: SP.sm, width: '100%',
          border: `1px solid ${C.borderLight}`, borderLeft: `3px solid ${accent}`,
          borderRadius: R.xl, background: rowHover ? C.bgSelected : surface,
          boxShadow: rowPress ? SHADOW.press : SHADOW.card,
          padding: `${SP.sm}px ${SP.md}px`, cursor: 'pointer', textAlign: 'left', maxWidth: '100%',
          fontFamily: FONT.sans, fontSize: FS.sm, color: C.textSecondary,
        }}
      >
        <ChevronRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} color={C.textMuted} style={{ flexShrink: 0 }} />
        {persona && <PersonaAvatar persona={persona} size={20} />}
        {/* На мобиле строка живёт двумя строками: на 360 CSS обрыв в одну съедал бы хвост
            метрик вместе с самой сутью хода */}
        <span style={{
          flex: 1, minWidth: 0, overflow: 'hidden', wordBreak: 'break-word',
          display: '-webkit-box', WebkitLineClamp: isMobile ? 2 : 1, WebkitBoxOrient: 'vertical' as const,
        }}>
          {collapsed.summary}
        </span>
        {running && <div className="tool-spinner" style={{ width: SP.md, height: SP.md, flexShrink: 0 }} />}
        {!running && isError && <span style={{ fontSize: FS.xs, color: C.dangerText, flexShrink: 0 }}>ошибка</span>}
        {!running && !isError && aborted && <span style={{ fontSize: FS.xs, color: C.dangerText, flexShrink: 0 }}>прервано</span>}
      </button>
    );
  }

  return (
    <div style={{
      border: `1px solid ${C.borderLight}`, borderLeft: `3px solid ${accent}`,
      borderRadius: 12, background: surface, overflow: 'hidden',
      boxShadow: SHADOW.card, maxWidth: '100%',
    }}>
      {/* Шапка идентичности — лёгкая подложка цвета персоны (у обычного агента — серая);
          quiet ослабляет её до плотности полосы «Активность». С onCollapse шапка ещё и
          кнопка «свернуть» — отдельной кнопки снаружи карточки в ленте не заводим */}
      <div
        onClick={onCollapse}
        onKeyDown={onCollapse
          ? e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onCollapse(); } }
          : undefined}
        role={onCollapse ? 'button' : undefined}
        tabIndex={onCollapse ? 0 : undefined}
        title={onCollapse ? 'Свернуть' : undefined}
        style={{
          display: 'flex', alignItems: 'center', gap: 9, padding: '9px 12px',
          background: `${accent}${quiet ? '0d' : '17'}`, borderBottom: `1px solid ${C.divider}`,
          cursor: onCollapse ? 'pointer' : undefined,
        }}
      >
        {persona
          ? <PersonaAvatar persona={persona} size={30} />
          : (
            <div style={{
              width: 30, height: 30, borderRadius: '50%', flexShrink: 0,
              background: `${accent}22`, display: 'flex', alignItems: 'center', justifyContent: 'center',
            }}>
              <Bot size={17} color={C.textMuted} strokeWidth={2} />
            </div>
          )}
        <div style={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'baseline', gap: 7, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 13, fontWeight: 600, color: C.textHeading, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '100%' }}>
            {title}
          </span>
          {persona
            ? <span style={{ fontFamily: FONT.mono, fontSize: 11, color: C.textMuted }}>@{persona.handle}</span>
            : agentRole
              ? <span style={{ fontFamily: FONT.mono, fontSize: 11, color: C.textMuted }}>{agentRole}</span>
              : null}
          {/* Чип модели сабагента — показываем всегда, когда известен (даже «провайдер:
              …» — это диагноз «модель персоны не доехала», а не шум). Приглушённый моно
              с тонкой рамкой, без акцента: диагностика, а не действие */}
          {showModelChip && persona && modelChip && (
            <span
              title={modelChip.hint}
              style={{
                fontFamily: FONT.mono, fontSize: 11, color: C.textMuted, whiteSpace: 'nowrap',
                border: `1px solid ${C.border}`, borderRadius: 999, padding: '0 6px',
              }}
            >
              {modelChip.label}
            </span>
          )}
          {/* Отличие от one-shot persona_ask: работает с инструментами (файлы/заметки/память).
              К персоне чип не привязан: у безличного хода (координатор без персоны) роль
              назвать тем более надо */}
          {badge && (
            <span style={{
              fontSize: 10, fontWeight: 700, padding: '1px 7px', borderRadius: 999,
              background: `${accent}22`, color: C.textSecondary,
              textTransform: 'uppercase', letterSpacing: '0.05em',
            }}>
              {badge}
            </span>
          )}
        </div>
        {/* Со строкой состояния подпись у спиннера дублирует её строкой ниже и на 360
            отъедает правый край шапки — оставляем один спиннер */}
        {running && (statusLine ? (
          <div className="tool-spinner" style={{ flexShrink: 0 }} />
        ) : (
          <span style={{ display: 'flex', alignItems: 'center', gap: 7, flexShrink: 0 }}>
            <div className="tool-spinner" />
            <span style={{ fontSize: 11, color: C.textMuted }}>{runningLabel ?? 'Консультируется…'}</span>
          </span>
        ))}
        {!running && isError && (
          <span style={{ fontSize: 11, color: C.dangerText, flexShrink: 0 }}>ошибка</span>
        )}
        {!running && !isError && aborted && (
          <span style={{ fontSize: 11, color: C.dangerText, flexShrink: 0 }}>прервано</span>
        )}
        {onCollapse && (
          <ChevronUp size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} color={C.textMuted} style={{ flexShrink: 0 }} />
        )}
      </div>

      {/* Строка состояния фазы — тот же слот, что вопрос, но без подписи и раскрытия.
          Длинную усекаем двумя строками: на 360 CSS px фраза фазы легко переползает */}
      {statusLine ? (
        <div style={{
          padding: `${SP.sm}px ${SP.md}px`, fontSize: FS.sm, lineHeight: 1.5, color: C.textSecondary,
          borderBottom: `1px solid ${C.divider}`,
          display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical' as const,
          overflow: 'hidden', wordBreak: 'break-word',
        }}>
          {statusLine}
        </div>
      ) : null}

      {/* Вопрос: короткое описание + раскрываемый полный prompt */}
      {!statusLine && (summary || question) && (
        <div
          onClick={questionLong ? () => setQuestionOpen(o => !o) : undefined}
          title={questionLong && !questionOpen ? 'Показать вопрос целиком' : undefined}
          style={{
            padding: '8px 12px', fontSize: 12.5, lineHeight: 1.5, color: C.textSecondary,
            borderBottom: `1px solid ${C.divider}`,
            cursor: questionLong ? 'pointer' : 'default',
            ...(questionOpen ? {} : {
              display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical' as const,
              overflow: 'hidden',
            }),
          }}
        >
          {questionOpen ? (
            // Раскрыто — подпись отдельной строкой мини-заголовком секции, под ней вопрос
            // markdown-разметкой (как ответ). Нижний отступ последнего абзаца гасим,
            // чтобы не разъехался паддинг блока
            <>
              <div style={{ fontSize: FS.xs, fontWeight: 600, color: C.textMuted, marginBottom: SP.xs }}>Вопрос</div>
              <div style={{ marginBottom: -8 }}><MarkdownContent text={question || summary || ''} /></div>
            </>
          ) : (
            // Свёрнуто — инлайн-подпись и плоское превью: -webkit-line-clamp клампит
            // только строчный текст, отдельная строка подписи съела бы половину превью
            <>
              <span style={{ fontWeight: 600, color: C.textMuted }}>Вопрос: </span>
              {markdownToPlain(summary || question)}
            </>
          )}
        </div>
      )}

      {/* Слот активности консультанта (инструменты, файлы) */}
      {children}

      {/* Тело: ответ / ошибка / ожидание */}
      {running ? (
        // Со строкой состояния ожидание уже описано в шапке, а живой прогресс виден
        // в активности — второй italic-строки про «готовит ответ» там не нужно
        statusLine ? null : (
          <div style={{ padding: '10px 12px', fontSize: 12.5, color: C.textMuted, fontStyle: 'italic' }}>
            {title} изучает материалы и готовит ответ…
          </div>
        )
      ) : isError && !statusLine ? (
        // Со строкой состояния тело — не текст ошибки: у хода координатора это нормальная
        // сводка, персону никто не спрашивал, а признак сбоя несут шапка и отдельная
        // красная карточка ошибки в ленте. Метрики сорвавшегося хода как раз интересны
        <div style={{
          margin: 10, padding: '8px 11px', borderRadius: 8,
          background: C.dangerBg, border: `1px solid ${C.dangerBorder}`,
          fontSize: 12.5, color: C.dangerText, whiteSpace: 'pre-wrap', wordBreak: 'break-word',
          maxHeight: 200, overflow: 'auto',
        }}>
          {answerBody.trim() || 'Не удалось получить ответ персоны'}
        </div>
      ) : (
        <>
          <CollapsibleMarkdownBody
            text={answerBody}
            accent={accent}
            empty={<span style={{ fontSize: 12.5, color: C.textMuted, fontStyle: 'italic' }}>{emptyAnswerNote ?? 'Ответ передан без текста'}</span>}
          />
          {/* Метрики консультации из системного хвоста — вместо сырого текста CLI */}
          {hasMetrics && (
            <div style={{
              display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap',
              padding: '5px 12px 7px', borderTop: `1px solid ${C.divider}`,
              fontFamily: FONT.sans, fontSize: 11, color: C.textMuted,
            }}>
              {shownMetrics!.tokens != null && <span>{formatTailTokens(shownMetrics!.tokens!)} токенов</span>}
              {shownMetrics!.tokens != null && (shownMetrics!.toolUses != null || shownMetrics!.durationMs != null) && <span>·</span>}
              {shownMetrics!.toolUses != null && <span>{shownMetrics!.toolUses} {toolWord(shownMetrics!.toolUses!)}</span>}
              {shownMetrics!.toolUses != null && shownMetrics!.durationMs != null && <span>·</span>}
              {shownMetrics!.durationMs != null && <span>{formatTailDuration(shownMetrics!.durationMs!)}</span>}
            </div>
          )}
        </>
      )}
    </div>
  );
}

// Карточка «консультация персоны-сабагента»: Task tool_use, чей subagent_type совпал
// с handle персоны владельца. Идентичность (аватар + «Роль (Имя)» + @handle + цвет)
// вместо безликой строки инструмента; не совпал (Explore/general-purpose/кастомные
// агенты) — обычный ToolUseView (фолбэк здесь, а не в ChatItemView: usePersonas —
// хук, звать его условно нельзя).
export const PersonaTaskView = memo(function PersonaTaskView({ item, online, onOpenFile, activity, renderChild, badge }: {
  item: ToolUseItem;
  online: boolean;
  onOpenFile?: (path: string) => void;
  // Вложенная активность консультанта (дочерние tool_use/text/thinking по parentToolUseId
  // с их глобальными индексами) — рендерится раскрывающейся секцией внутри карточки
  activity?: ActivityEntry[];
  // Универсальный рендер элемента ленты (renderItem из ChatPanel): инструменты рисуются
  // ТЕМИ ЖЕ карточками, что и обычный чат (сворачивание тулов, TodoWrite-чек-лист и т.д.)
  renderChild?: (item: ChatItem, idx: number) => React.ReactNode;
  // Чип роли в шапке карточки (см. PersonaConsultCard.badge); undefined — дефолт «консультант»
  badge?: string | null;
}) {
  // В чатах без персоны стор мог быть ещё не загружен — подтягиваем список
  useEffect(() => { void ensurePersonasLoaded(); }, []);
  const personas = usePersonas();
  const sphereOf = useSphereOf();
  const project = useContext(ChatProjectContext);

  const inp = (item.input ?? {}) as { prompt?: unknown; description?: unknown };
  const persona = findConsultedPersona(item, personas, project?.id ?? null, sphereOf) ?? undefined;

  const question = typeof inp.prompt === 'string' ? inp.prompt : '';
  const summary = typeof inp.description === 'string' ? inp.description : '';

  // Фоновый запуск (run_in_background): tool_result — служебная квитанция CLI («Async
  // agent launched successfully… agentId… output_file…»), НЕ ответ — её не показываем.
  // Пока агент работает (до события bg_agent_done → item.bgDone), ВСЕ его тексты остаются
  // в «Активности» — промежуточные реплики не выдаём за ответ. После bgDone ответом
  // становится последний текст потока (из активности убираем, чтобы не дублировался);
  // прерван (bgAborted) — тексты остаются активностью, в теле честная пометка про обрыв
  // выдачи (см. bgEmptyAnswerNote). Категоричного «ответа не будет» не пишем: координатор
  // мог восстановить результат другим каналом (resume / чтение файла плана), а перехода
  // «прерван → ответ» в самой карточке нет — bgDone замораживается в chatReducer, и retry
  // координатора доезжает отдельными элементами ленты, а не текстом в этот tool_use.
  const asyncAck = item.result !== undefined && isAsyncLaunchAck(item.result);
  const running = item.result === undefined || (asyncAck && item.bgDone !== true);
  const settledBg = asyncAck && item.bgDone === true;
  const lastTextIdx = settledBg && item.bgAborted !== true && activity
    ? activity.reduce((last, e, i) => (e.item.kind === 'text' ? i : last), -1)
    : -1;
  const shownActivity = lastTextIdx >= 0 ? activity!.filter((_, i) => i !== lastTextIdx) : activity;
  const answer = asyncAck
    ? (lastTextIdx >= 0 ? (activity![lastTextIdx].item as { text: string }).text : '')
    : (item.result ?? '');
  // Локальный проект: текст фонового агента живёт в его транскрипте на устройстве и в ленту
  // не доходит — пустой ответ объясняем этим, а не молчим
  const emptyAnswerNote = settledBg && lastTextIdx < 0 && item.bgAborted !== true && project?.transcriptReason
    ? 'У локального проекта ответ фонового агента хранится на его устройстве и здесь не показывается'
    : bgEmptyAnswerNote({
      settledNoText: settledBg && lastTextIdx < 0,
      bgAborted: item.bgAborted,
      hasToolActivity: !!activity && activity.some(e => e.item.kind === 'tool_use'),
    });

  // Обычный сабагент (не персона) — стандартная карточка инструмента
  if (!persona) return <ToolUseView item={item} online={online} onOpenFile={onOpenFile} />;

  const accent = AGENT_COLORS[persona.avatar?.color ?? ''] ?? NEUTRAL_AGENT_ACCENT;

  return (
    <PersonaConsultCard
      persona={persona}
      question={question}
      summary={summary}
      running={running}
      isError={!!item.isError}
      aborted={settledBg && item.bgAborted === true}
      answer={answer}
      emptyAnswerNote={emptyAnswerNote}
      badge={badge}
    >
      {/* Активность консультанта: весь поток сабагента — инструменты, текст, размышления.
          Пока идёт работа — раскрыта (виден живой прогресс), по завершении сворачивается */}
      {shownActivity && shownActivity.length > 0 && (
        <ActivitySection activity={shownActivity} running={running} accent={accent}
          online={online} onOpenFile={onOpenFile} renderChild={renderChild} />
      )}
    </PersonaConsultCard>
  );
});

// Раскрывающаяся секция активности консультанта внутри карточки: ВЕСЬ поток сабагента.
// Инструменты рендерятся универсальным renderChild (renderItem из ChatPanel) — те же
// карточки и возможности, что в обычной ленте (фолбэк — компактный ToolUseView); текст —
// AgentTextBlock (markdown как в чате, в расцветке персоны), thinking — AgentThinkingBlock.
// Автораскрытие, пока идёт работа (живой прогресс без клика); по завершении сворачивается —
// ручной клик пользователя приоритетнее автоповедения до следующей смены running.
export function ActivitySection({ activity, running, accent, online, onOpenFile, renderChild }: {
  activity: ActivityEntry[];
  running: boolean;
  accent: string;
  online: boolean;
  onOpenFile?: (path: string) => void;
  renderChild?: (item: ChatItem, idx: number) => React.ReactNode;
}) {
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  // Смена фазы running сбрасывает ручной выбор — секция снова следует автоповедению
  // eslint-disable-next-line react-hooks/set-state-in-effect -- сброс ручного раскрытия при завершении фазы
  useEffect(() => { setUserOpen(null); }, [running]);
  const open = userOpen ?? running;
  // «Действия» — только вызовы инструментов; текст/thinking считать действиями странно
  const toolCount = activity.filter(e => e.item.kind === 'tool_use').length;
  const label = `${toolCount} ${toolWord(toolCount)}`;

  return (
    <div style={{ borderBottom: `1px solid ${C.divider}` }}>
      <button
        onClick={() => setUserOpen(o => !(o ?? running))}
        style={{
          display: 'flex', alignItems: 'center', gap: 6, width: '100%',
          padding: '6px 12px', border: 'none', background: `${accent}0d`,
          cursor: 'pointer', textAlign: 'left',
          fontFamily: FONT.sans, fontSize: 11.5, color: C.textSecondary,
        }}
      >
        <span style={{
          display: 'inline-block', fontSize: 10, color: C.textMuted,
          transform: open ? 'rotate(0deg)' : 'rotate(-90deg)', transition: 'transform 0.15s',
        }}>▾</span>
        <span style={{ fontWeight: 600 }}>Активность</span>
        {toolCount > 0 && <span style={{ color: C.textMuted }}>· {label}</span>}
        {running && <div className="tool-spinner" style={{ width: 10, height: 10, marginLeft: 4 }} />}
      </button>
      {open && (
        <div style={{ padding: '2px 10px 8px', maxHeight: 360, overflowY: 'auto' }}>
          {activity.map((e, ci) => (
            <div key={itemKey(e.item, e.idx)} style={ci === 0 ? undefined : { borderTop: `1px solid ${C.bgInset}` }}>
              {e.item.kind === 'text'
                ? <AgentTextBlock text={e.item.text} accent={accent} />
                : e.item.kind === 'thinking'
                  ? <AgentThinkingBlock text={e.item.text} />
                  : renderChild
                    ? renderChild(e.item, e.idx)
                    : <ToolUseView item={e.item as ToolUseItem} online={online} onOpenFile={onOpenFile} />}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
