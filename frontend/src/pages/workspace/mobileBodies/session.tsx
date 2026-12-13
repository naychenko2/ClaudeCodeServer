// M2-W1C (фича b1bbcf43, шаг M2-W1C): мобильные тела сессионных панелей (План,
// Агенты, Персона) — ОДИН модуль на обе области: личную (чат вне проекта,
// /#/chats) и проектную (чат проекта, /#/project/{pid}/chat/{id}).
//
// Ключи — SESSION_KEYS: 'plan', 'agents', 'context'. 'context' НЕ заменять на
// 'chatContext': последний — «Контекст» генерации (Ч4, ContextPanelHost), это
// другая панель; оба ключа хост подключает раздельно (сверка ключей — Полина).
//
// Контракты соседей (K1/K2):
//  • ключ: область + sessionId (sessionBodyKey) — тот же контракт, что у
//    panelSheetState: сессионная панель в другом чате не восстанавливается;
//  • данные: ТЕКУЩЕЩЕЕ артефакты (подписка хозяина useSessionPanels — второй
//    подписки нет) и personaId; без чата истории нет — sessionGate;
//  • события: переход к ходу (агент → onGoToTurn) и выбор собеседника
//    (штатный вызов assignPersona* текущей сессии + разделитель смены —
//    onCompanionSwitch, тот же вызов, что у ChatPanel); возврат из шторки — через
//    хозяина (requestReturn — только при СОСТОЯВШЕМСЯ переходе, семантика K2;
//    тап без перехода — closeSheet, без флага возврата);
//  • лимит: без второй подписки и без автоназначения — тело ничего не назначает
//    само, выбор собеседника только явным тапом.
//
// Мобила (3f5980bb proposal.md): цели ≥40 на 360 — строки 56, чипы 44, поле 44.
// Порядок историй — как у источника (артфакты в порядке ленты, без пересортировки).
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Check } from 'lucide-react';
import type { Persona, Project, ProjectFeatureKey, Session } from '../../../types';
import { ProjectFeature } from '../../../types';
import type { AgentArtifact, SessionArtifacts } from '../../../hooks/useSessionArtifacts';
import { featureReason, isFeatureAvailable } from '../../../lib/projectCapabilities';
import { api } from '../../../lib/api';
import { personaLabel } from '../../../lib/personas';
import { showToast } from '../../../lib/toast';
import { C, FONT, FS, R, SP } from '../../../lib/design';
import { ICON_SIZE, ICON_STROKE } from '../../../components/ui/icons';
import { SheetBody } from '../sheetScreenKit';
import { MarkdownViewer } from '../../../components/MarkdownViewer';
import { ContextSection } from '../../../components/artifacts/ContextSection';
import { PersonaAvatar } from '../../../features/personas/PersonaAvatar';
import { sessionCounters } from '../useSessionPanels';

// ── Область и допуск (sessionGate) ──

// Область тела: личная (чат вне проекта) либо проектная (сессия проекта)
export type SessionBodyArea =
  | { kind: 'personal' }
  | { kind: 'project'; project: Project };

// Ключи группы transcript — зеркало TRANSCRIPT_FEATURES (lib/projectCapabilities.ts:56).
// Доступность у группы общая (isFeatureAvailable: available && features.includes),
// поэтому достаточно, чтобы ХОТЯ БЫ ОДИН ключ был доступен; иначе (устройство с
// выключенным transcript, проект-предмет) сессионным телам история запрещена.
const TRANSCRIPT_KEYS: ProjectFeatureKey[] = [
  ProjectFeature.LiveSubagents, ProjectFeature.WorkflowView, ProjectFeature.ChatBranch,
];

export type SessionGateVerdict =
  | { ok: true; sessionId: string; projectId?: string }
  | { ok: false; reason: string };

// Допуск сессионного тела (путь к инварианту «0 чужих данных»):
//  • нет сессии — нет истории (ни записей, ни запросов);
//  • чужая область: проектный чат в личной области или сессия чужого проекта —
//    0 записей (повторное открытие из памяти сюда же: ключ области + id сверяются);
//  • проект на устройстве с запрещённым transcript — тело показывает причину,
//    0 записей и 0 запросов транскрипта, включая прямой переход (тело и действия
//    перепроверяют допуск на каждом тапе).
export function sessionGate(area: SessionBodyArea, session: Session | null): SessionGateVerdict {
  if (!session) return { ok: false, reason: 'Без чата истории нет' };
  if (area.kind === 'personal') {
    // Проектный чат в личной области — чужие данные: его история и артефакты
    // принадлежат проекту
    if (session.projectId) return { ok: false, reason: 'Нет доступа к этому чату' };
    return { ok: true, sessionId: session.id };
  }
  if (session.projectId !== area.project.id) return { ok: false, reason: 'Нет доступа к этому чату' };
  const allowed = TRANSCRIPT_KEYS.some(f => isFeatureAvailable(area.project, f));
  if (!allowed) {
    const why = TRANSCRIPT_KEYS.map(f => featureReason(area.project, f)).find(Boolean);
    return { ok: false, reason: why ?? 'Транскрипт запрещён в этом проекте' };
  }
  return { ok: true, sessionId: session.id, projectId: area.project.id };
}

// ── Поколение и сверка A→B (sessionRace) ──

// Замки и поколение перед показом/записью: при смене области или чата поколение
// растёт, и поздний ответ ушедшего чата (выбор, летевший до переключения)
// признаётся устаревшим и НЕ применяется. Двойной тап схлопывается замком busy —
// но замком ПО КЛЮЧУ: одно действие на чат, и зависший запрос одного чата не
// блокирует действия в других чатах.
export interface SessionRace {
  // Поставить текущий ключ (область+id): поколение растёт
  adopt(nextKey: string): void;
  // Текущее поколение — снимается ДО начала запроса
  generation(): number;
  // Ответ ещё текущий: совпали ли область, id и поколение
  isCurrent(gen: number, key: string): boolean;
  // Замок действия по ключу: повторный вызов того же ключа в полёте первого —
  // false (одно действие на чат); другой ключ проходит, даже если первый висит
  tryBegin(key: string): boolean;
  end(key: string): void;
}

export function createSessionRace(): SessionRace {
  let gen = 0;
  let key: string | null = null;
  // Ключи действий в полёте: замок по ключу, а не единственный слот на инстанс —
  // иначе тап в другом чате терялся бы, пока запрос первого чата в полёте
  const busy = new Set<string>();
  return {
    adopt(nextKey: string) { gen += 1; key = nextKey; },
    generation() { return gen; },
    isCurrent(g, k) { return g === gen && k === key; },
    tryBegin(k: string) { if (busy.has(k)) return false; busy.add(k); return true; },
    end(k: string) { busy.delete(k); },
  };
}

// ── Контекст тела ──

// Что тело берёт у хозяина. Данные — из подписи хозяина (второй подписки нет);
// события — штатные вызовы текущей сессии; возврат — через хозяина.
export interface SessionBodyCtx {
  area: SessionBodyArea;
  session: Session | null;
  // Текущие артефакты подписки хозяина (useSessionPanels); null — ещё не загружены
  artifacts: SessionArtifacts | null;
  // Список собеседников для ЯВНОГО выбора (проект → команда+глобальные, личная → глобальные)
  personas: Persona[];
  // Агент → ход: штатный вызов текущей сессии через хозяина (id агента — tool_use).
  // Нет у хозяев без публичного API прокрутки (WorkspacePage): тап по агенту тогда
  // лишь закрывает шторку через closeSheet — без флага возврата
  onGoToTurn?: (agentId: string) => void;
  // Применить ответ выбора собеседника (хост обновляет сессию, как ChatPanel.handleCompanionChange)
  onSessionUpdated?: (updated: Session) => void;
  // Разделитель смены «Теперь отвечает: …» + заморозка автора прежних live-реплик
  // (модульный noteCompanionSwitchIn хоста hooks/useSession) — тот же вызов, что
  // у ChatPanel.handleCompanionChange; без него live-реплики прежнего собеседника
  // перерисовываются аватаром новой персоны (M2-W3д, пункт 3)
  onCompanionSwitch?: (label: string, prevPersonaId?: string | null) => void;
  // Уйти из шторки с возвратом (семантика MobileBodyCtx.requestReturn): переход
  // СОСТОЯЛСЯ — флаг возврата у хозяина ставится
  requestReturn?: () => void;
  // Закрыть шторку БЕЗ возврата: тап, за которым перехода нет (M2-W3д, пункт 1) —
  // флаг возврата не ставится, «назад» не переоткрывает панель
  closeSheet?: () => void;
}

// Ключ тела: область + sessionId (контракт «ключи: область + sessionId»)
export function sessionBodyKey(ctx: SessionBodyCtx): string {
  const pid = ctx.area.kind === 'project' ? ctx.area.project.id : '';
  return `${ctx.area.kind}|${pid}|${ctx.session?.id ?? ''}`;
}

// Отказ-тело: причина вместо записей (0 чужих данных, 0 запросов)
function SessionBodyDenied({ reason }: { reason: string }) {
  return <div style={centerNote}>{reason}</div>;
}

const centerNote: CSSProperties = {
  flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center',
  padding: SP.md, color: C.textMuted, fontFamily: FONT.sans, fontSize: FS.md, textAlign: 'center',
};

// ── «План»: история → полный текст ──

// Статус-чип плана — те же надписи, что у навигатора PlanSection (десктоп)
const PLAN_STATUS: Record<string, { label: string }> = {
  approved: { label: 'одобрен' },
  rejected: { label: 'отклонён' },
  pending:  { label: 'ожидает' },
};

// Полоса чипов истории + полный текст выбранного плана. По умолчанию открыт
// ПОСЛЕДНИЙ (как навигатор PlanSection: история — в порядке источника). При
// смене чата выбор сбрасывается. Цели чипов ≥40 (minHeight 44).
function SessionPlanBody({ ctx }: { ctx: SessionBodyCtx }) {
  const plans = ctx.artifacts?.plans ?? [];
  const sessionId = ctx.session?.id ?? null;
  const [selected, setSelected] = useState<number | null>(null);
  // A→B: в новом чате прежний индекс мог указать на чужой план
  useEffect(() => { setSelected(null); }, [sessionId]);
  if (!plans.length) return <div style={centerNote}>План появится после ExitPlanMode в чате</div>;
  const effIdx = selected == null ? plans.length - 1 : Math.min(selected, plans.length - 1);
  const cur = plans[effIdx];
  return (
    <SheetBody>
      {plans.length > 1 && (
        <div style={{
          flexShrink: 0, display: 'flex', gap: SP.xs, overflowX: 'auto',
          padding: `${SP.sm}px 12px`, borderBottom: `1px solid ${C.border}`,
        }}>
          {plans.map((p, i) => {
            const st = PLAN_STATUS[p.status] ?? PLAN_STATUS.pending;
            const active = i === effIdx;
            return (
              <button
                key={i}
                data-plan-chip={i}
                aria-pressed={active}
                onClick={() => setSelected(i)}
                style={{
                  flexShrink: 0, minHeight: 44, padding: '6px 12px', borderRadius: R.max,
                  border: `1px solid ${active ? C.accent : C.border}`,
                  background: active ? C.accentLight : C.bgWhite, cursor: 'pointer',
                  fontFamily: FONT.sans, fontSize: FS.sm, fontWeight: 600,
                  color: active ? C.accent : C.textHeading, whiteSpace: 'nowrap',
                }}
              >
                План {i + 1} · {st.label}
              </button>
            );
          })}
        </div>
      )}
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '12px 14px' }}>
        <MarkdownViewer content={cur.plan} />
      </div>
    </SheetBody>
  );
}

// ── «Агенты»: агент → ход ──

// Статус-точка агента — палитра AgentStatusIcon (десктоп): готов / ошибка / в работе
function AgentDot({ status }: { status: AgentArtifact['status'] }) {
  if (status === 'done') return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" style={{ flexShrink: 0 }}>
      <circle cx="8" cy="8" r="8" fill={C.success} />
      <path d="M4.5 8.2l2.2 2.2 4.8-4.8" stroke={C.onAccent} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
  if (status === 'error') return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" style={{ flexShrink: 0 }}>
      <circle cx="8" cy="8" r="8" fill={C.danger} />
      <path d="M5.5 5.5l5 5M10.5 5.5l-5 5" stroke={C.onAccent} strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" style={{ flexShrink: 0 }}>
      <circle cx="8" cy="8" r="6.5" stroke={C.accentMuted} strokeWidth="2" />
      <path d="M8 1.5a6.5 6.5 0 0 1 6.5 6.5" stroke={C.accent} strokeWidth="2" strokeLinecap="round">
        <animateTransform attributeName="transform" type="rotate" from="0 8 8" to="360 8 8" dur="0.9s" repeatCount="indefinite" />
      </path>
    </svg>
  );
}

// Строка агента 56: статус, подпись, детали. Тап — переход к ходу, где агент
// запущен (цель строки ≥40 — minHeight 56).
function AgentMobileRow({ agent, onOpen }: { agent: AgentArtifact; onOpen: (a: AgentArtifact) => void }) {
  const details: string[] = [];
  details.push(agent.kind === 'workflow' ? 'workflow' : agent.type ?? 'субагент');
  if (agent.toolCount > 0) details.push(`${agent.toolCount} инстр.`);
  if (agent.status === 'running' && agent.lastTool) details.push(`сейчас: ${agent.lastTool}`);
  return (
    <button
      data-agent-row={agent.id}
      onClick={() => onOpen(agent)}
      style={{
        width: '100%', minHeight: 56, display: 'flex', alignItems: 'center', gap: SP.sm,
        padding: '8px 12px', border: 'none', borderBottom: `1px solid ${C.borderLight}`,
        background: 'transparent', cursor: 'pointer', textAlign: 'left',
      }}
    >
      <AgentDot status={agent.status} />
      <span style={{ minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column', gap: 2 }}>
        <span style={{
          fontFamily: FONT.sans, fontSize: FS.md, fontWeight: 600, color: C.textHeading,
          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        }}>
          {agent.label}
        </span>
        <span style={{
          fontFamily: FONT.mono, fontSize: 10.5, color: C.textMuted,
          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        }}>
          {details.join(' · ')}
        </span>
      </span>
    </button>
  );
}

// Список агентов: одиночные первыми, затем workflow-группы (порядок источника).
// Сводка «Выполняется: N» берёт счётчик хоста (sessionCounters) — то же число,
// что в кружке рельсы. Тап проходит через допуск: прямой переход после смены
// чата или в запрещённой области — 0 действий.
function SessionAgentsBody({ ctx }: { ctx: SessionBodyCtx }) {
  const agents = ctx.artifacts?.agents ?? [];
  const workflows = ctx.artifacts?.workflows ?? [];
  const counters = ctx.artifacts ? sessionCounters(ctx.artifacts) : null;
  const total = agents.length + workflows.reduce((s, w) => s + w.agents.length, 0);
  if (!total) return <div style={centerNote}>В чате нет агентов</div>;
  const open = (agent: AgentArtifact) => {
    // Переход к ходу — через тот же допуск, что и показ тела
    if (!sessionGate(ctx.area, ctx.session).ok) return;
    if (!ctx.onGoToTurn) {
      // Хоста без штатного перехода к ходу (у ChatPanel нет публичного API прокрутки):
      // тап лишь ЗАКРЫВАЕТ шторку — пользователь остаётся в чате. Перехода не было —
      // флага возврата не ставим: иначе следующий «назад» из чата переоткрывает
      // «Агенты» вместо возврата, а протухший флаг перехватывает и возвраты
      // из файла и из задачи (M2-W3д, пункт 1)
      ctx.closeSheet?.();
      return;
    }
    ctx.requestReturn?.();
    ctx.onGoToTurn(agent.id);
  };
  return (
    <SheetBody>
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
        {counters && counters.runningAgents > 0 && (
          <div style={{
            padding: '8px 12px 0', fontFamily: FONT.sans, fontSize: FS.sm,
            fontWeight: 600, color: C.accent,
          }}>
            Выполняется: {counters.runningAgents}
          </div>
        )}
        {agents.map(a => <AgentMobileRow key={a.id} agent={a} onOpen={open} />)}
        {workflows.map(w => (
          <div key={w.id}>
            <div style={{
              padding: '10px 12px 4px', fontFamily: FONT.sans, fontSize: FS.xs, fontWeight: 700,
              letterSpacing: 0.5, textTransform: 'uppercase', color: C.textSecondary,
            }}>
              {w.name}
            </div>
            {w.agents.map(a => <AgentMobileRow key={a.id} agent={a} onOpen={open} />)}
          </div>
        ))}
      </div>
    </SheetBody>
  );
}

// ── «Персона» (собеседник разговора): явный выбор ──

// Явный выбор собеседника: строки 56 с галочкой у текущего. Тап — штатный вызов
// assignPersona* ТЕКУЩЕЙ сессии (одно действие на чат: замок race). Ответ
// применяется только после сверки области, id и поколения — поздний ответ A не
// меняет B. Отказ: тост с причиной; выбор и ввод сохраняются. Автоназначения
// нет: тело ничего не назначает само. Ниже — контекст текущего собеседника
// (переиспользование секции ContextSection).
function SessionPersonaBody({ ctx }: { ctx: SessionBodyCtx }) {
  const raceRef = useRef<SessionRace | null>(null);
  if (!raceRef.current) raceRef.current = createSessionRace();
  const bodyKey = sessionBodyKey(ctx);
  // A→B: смена области/чата поднимает поколение — до применения любого ответа
  useEffect(() => { raceRef.current?.adopt(bodyKey); }, [bodyKey]);
  const [query, setQuery] = useState('');
  const currentId = ctx.session?.personaId ?? null;
  const personas = ctx.personas ?? [];
  const q = query.trim().toLowerCase();
  const filtered = q
    ? personas.filter(p => p.name.toLowerCase().includes(q) || (p.role ?? '').toLowerCase().includes(q))
    : personas;

  async function pick(p: Persona) {
    const gate = sessionGate(ctx.area, ctx.session);
    if (!gate.ok) return; // без чата/допуска — 0 действий
    const race = raceRef.current!;
    const busyKey = `${bodyKey}|persona`;
    // Двойной тап — одно действие в текущем чате
    if (!race.tryBegin(busyKey)) return;
    const gen = race.generation();
    const atKey = bodyKey;
    try {
      // Штатный вызов текущей сессии: проектная сессия ↔ чат вне проекта
      const updated = gate.projectId
        ? await api.personas.assignPersonaToSession(gate.projectId, gate.sessionId, p.id, null)
        : await api.personas.assignPersonaToChat(gate.sessionId, p.id, null);
      // Сверка области, id и поколения перед записью: поздний ответ A не меняет B
      if (!race.isCurrent(gen, atKey)) return;
      ctx.onSessionUpdated?.(updated);
      // Разделитель «Теперь отвечает: …» и заморозка автора прежних live-реплик —
      // тот же вызов, что у ChatPanel.handleCompanionChange (M2-W3д, пункт 3):
      // без него реплики прежнего собеседника перерисовываются аватаром новой
      // персоны. Прежняя персона — personaId сессии НА МОМЕНТ ВЫБОРА (ctx — замыкание
      // рендера клика, обновление сессии его не подменяет)
      ctx.onCompanionSwitch?.(personaLabel(p), ctx.session?.personaId ?? null);
    } catch (e) {
      // Отказ: показать причину; выбор и ввод НЕ трогаем. Поздний отказ после
      // ухода из чата молчим — чат уже ушёл, тост был бы про несуществующий экран
      if (!race.isCurrent(gen, atKey)) return;
      showToast('Собеседник', e instanceof Error ? e.message : 'Не удалось сменить собеседника', 'info');
    } finally {
      race.end(busyKey);
    }
  }

  return (
    <SheetBody>
      {personas.length > 0 && (
        <div style={{ flexShrink: 0, padding: `${SP.sm}px 12px`, borderBottom: `1px solid ${C.border}` }}>
          {/* Поле 44: цель не меньше 40 */}
          <div style={{
            display: 'flex', alignItems: 'center', height: 44, boxSizing: 'border-box',
            background: C.bgInset, border: `1px solid ${C.borderLight}`, borderRadius: R.lg, padding: '0 12px',
          }}>
            <input
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="Имя или роль"
              style={{
                flex: 1, minWidth: 0, border: 'none', outline: 'none', background: 'transparent',
                fontFamily: FONT.sans, fontSize: FS.md, color: C.textHeading,
              }}
            />
          </div>
        </div>
      )}
      <div style={{ flexShrink: 0, maxHeight: '45%', overflowY: 'auto' }}>
        {filtered.map(p => {
          const active = p.id === currentId;
          return (
            <button
              key={p.id}
              data-persona-row={p.id}
              aria-pressed={active}
              onClick={() => { void pick(p); }}
              style={{
                width: '100%', minHeight: 56, display: 'flex', alignItems: 'center', gap: SP.sm,
                padding: '8px 12px', border: 'none', borderBottom: `1px solid ${C.borderLight}`,
                background: active ? C.accentLight : 'transparent', cursor: 'pointer', textAlign: 'left',
              }}
            >
              <PersonaAvatar persona={p} size={32} />
              <span style={{
                flex: 1, minWidth: 0, fontFamily: FONT.sans, fontSize: FS.md, fontWeight: 600,
                color: C.textHeading, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
              }}>
                {personaLabel(p)}
              </span>
              {active && <Check size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} color={C.accent} />}
            </button>
          );
        })}
        {!personas.length && (
          <div style={{ padding: 12, fontFamily: FONT.sans, fontSize: FS.sm, color: C.textMuted }}>
            Собеседники не настроены
          </div>
        )}
        {!!personas.length && !filtered.length && (
          <div style={{ padding: 12, fontFamily: FONT.sans, fontSize: FS.sm, color: C.textMuted }}>
            Никого не найдено
          </div>
        )}
      </div>
      {/* Контекст текущего собеседника — секция десктопа (PersonaContextTab) */}
      {currentId && (
        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
          <ContextSection personaId={currentId} sessionId={ctx.session?.id ?? null} />
        </div>
      )}
    </SheetBody>
  );
}

// ── Вход для хоста (K2-форма) ──

export type SessionPanelBodyKey = 'plan' | 'agents' | 'context';

// Ключи сессионных тел (SESSION_KEYS). 'context' — панель персоны разговора,
// НЕ 'chatContext' (генерация, Ч4).
export const SESSION_BODY_KEYS: readonly SessionPanelBodyKey[] = ['plan', 'agents', 'context'];

// Тело по ключу. Допуск (sessionGate) проверяется здесь (показ) И внутри действий
// (прямой переход к ходу, выбор) — повторное открытие из памяти и прямой переход
// его не обходят.
export function sessionPanelBody(key: SessionPanelBodyKey, ctx: SessionBodyCtx): ReactNode {
  const gate = sessionGate(ctx.area, ctx.session);
  if (!gate.ok) return <SessionBodyDenied reason={gate.reason} />;
  if (key === 'plan') return <SessionPlanBody ctx={ctx} />;
  if (key === 'agents') return <SessionAgentsBody ctx={ctx} />;
  return <SessionPersonaBody ctx={ctx} />;
}