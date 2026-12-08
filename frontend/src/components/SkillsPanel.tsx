import { useState, useEffect, useCallback, useRef } from 'react';
import type { CSSProperties } from 'react';
import { Search, Trash2, Puzzle } from 'lucide-react';
import type { AgentInfo, Project, SkillInfo, SkillsData } from '../types';
import { ProjectFeature } from '../types';
import { C, R, FONT, FS, SP } from '../lib/design';
import { api } from '../lib/api';
import { useProjectFeature, featureReason } from '../lib/projectCapabilities';
import { agentDotColor } from './AgentSelector';
import { SkillSearchDialog } from './SkillSearchDialog';
import { SkillGenerateDialog } from './SkillGenerateDialog';
import { ConfirmDialog, Toggle, EmptyState as UiEmptyState } from './ui';
import { DeviceAgentGate } from './DeviceAgentGate';
import { CapabilityUnavailable } from './CapabilityGate';
import { ICON_SIZE, ICON_STROKE } from './ui/icons';
import { showToast } from '../lib/toast';
// Мобильный экран «Навыки» (П7): пометка «скрыт» и её потребители
import { useSkillMuted, setSkillMuted } from '../lib/skillsMute';
import { SkeletonRows, ScreenErrorTile, ListCaption } from '../pages/workspace/sheetScreenKit';

interface Props {
  projectId: string;
  // Опциональный проект для гейта по capabilities (ADR-016 §3.4): у локального
  // проекта с офлайн-устройством чтение скиллов недоступно. Если не передан —
  // гейт отключён (старый путь вызова), панель всегда показывается
  project?: Project | null;
  // Состав навыков/агентов перечитан (загрузка, установка, удаление). Панель живёт
  // рядом с композером, который держит СВОЙ снимок того же списка для «/»-команд:
  // без этого сигнала установленный навык не появлялся бы в подсказке до перезагрузки.
  onChanged?: (data: SkillsData) => void;
}

// Кнопки в шапке панели навыков (Найти навык / Создать по промпту) — общий стиль
const skillHeadBtn: CSSProperties = {
  display: 'inline-flex', alignItems: 'center', gap: 6,
  border: `1px solid ${C.border}`, background: C.bgWhite, color: C.textSecondary,
  borderRadius: R.lg, padding: '6px 12px', fontSize: 12.5, fontWeight: 600,
  cursor: 'pointer', fontFamily: FONT.sans, transition: 'border-color 0.15s, color 0.15s',
};

// Навыки локального проекта читаются у агента устройства на этой машине: пока он не ответил,
// DeviceAgentGate показывает состояние связи. Недоступную группу объясняет само тело панели
export function SkillsPanel(props: Props) {
  const skillsGate = useProjectFeature(props.project, ProjectFeature.Skills);
  if (!props.project || !skillsGate) return <SkillsPanelBody {...props} />;
  return <DeviceAgentGate project={props.project}><SkillsPanelBody {...props} /></DeviceAgentGate>;
}

function SkillsPanelBody({ projectId, project, onChanged }: Props) {
  // Гейт по матрице (ADR-016 §3.4): скиллы лежат в .claude/skills проекта; у
  // локального с офлайн-устройством чтение недоступно. Все хуки ВЫШЕ раннего return
  const skillsGate = useProjectFeature(project, ProjectFeature.Skills);
  const skillsGateReason = featureReason(project, ProjectFeature.Skills);
  const [data, setData] = useState<SkillsData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showSearch, setShowSearch] = useState(false);
  const [showGenerate, setShowGenerate] = useState(false);
  // Подтверждение удаления навыка проекта — через ConfirmDialog вместо window.confirm
  const [pendingDelete, setPendingDelete] = useState<SkillInfo | null>(null);

  // Колбэк через ref: он приходит инлайн-функцией, и попади он в зависимости load —
  // ответ родителя на onChanged пересоздавал бы load, а тот дёргал бы загрузку по кругу
  const onChangedRef = useRef(onChanged);
  useEffect(() => { onChangedRef.current = onChanged; });

  const load = useCallback(() => {
    setLoading(true);
    return api.skills.list(projectId)
      .then(d => { setData(d); setError(null); onChangedRef.current?.(d); })
      .catch(() => setError('Не удалось загрузить скиллы и агенты'))
      .finally(() => setLoading(false));
  }, [projectId]);

  // eslint-disable-next-line react-hooks/set-state-in-effect -- начальная загрузка списка скиллов
  useEffect(() => { void load(); }, [load]);

  // Ранний return для гейта (ADR-016 §3.4). Порядок хуков выше не нарушен
  if (project && !skillsGate) {
    return <CapabilityUnavailable feature="skills" title="Навыки недоступны" reason={skillsGateReason} />;
  }

  const confirmRemoveSkill = async () => {
    if (!pendingDelete) return;
    try { await api.skills.uninstall(pendingDelete.name, 'project', projectId); await load(); }
    catch { showToast('Навыки', 'Не удалось удалить навык'); }
    setPendingDelete(null);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden' }}>
      {/* Шапка с кнопками поиска и генерации навыка */}
      <div style={{
        display: 'flex', justifyContent: 'flex-end', gap: 8, padding: '8px 12px 4px', flexShrink: 0,
      }}>
        <button
          onClick={() => setShowSearch(true)}
          onMouseEnter={e => { e.currentTarget.style.borderColor = C.accent; e.currentTarget.style.color = C.accent; }}
          onMouseLeave={e => { e.currentTarget.style.borderColor = C.border; e.currentTarget.style.color = C.textSecondary; }}
          style={skillHeadBtn}
        >
          <Search size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          Найти навык
        </button>
        <button
          onClick={() => setShowGenerate(true)}
          onMouseEnter={e => { e.currentTarget.style.borderColor = C.accent; e.currentTarget.style.color = C.accent; }}
          onMouseLeave={e => { e.currentTarget.style.borderColor = C.border; e.currentTarget.style.color = C.textSecondary; }}
          style={skillHeadBtn}
        >
          ✨ Создать по промпту
        </button>
      </div>

      {showSearch && (
        <SkillSearchDialog
          projectId={projectId}
          onClose={() => setShowSearch(false)}
          onInstalled={() => void load()}
        />
      )}

      {showGenerate && (
        <SkillGenerateDialog
          projectId={projectId}
          onClose={() => setShowGenerate(false)}
          onSaved={() => void load()}
        />
      )}

      {pendingDelete && (
        <ConfirmDialog
          title="Удалить навык?"
          subtitle={`Навык «${pendingDelete.name}» будет удалён из проекта.`}
          confirmLabel="Удалить"
          confirmVariant="danger"
          onConfirm={confirmRemoveSkill}
          onCancel={() => setPendingDelete(null)}
        />
      )}

      {/* Тело */}
      <div style={{ flex: 1, overflowY: 'auto', padding: '8px 0' }}>
        {loading && <LoadingSkeleton />}

        {!loading && error && (
          <div style={{
            margin: '20px 16px',
            padding: '12px 14px',
            background: C.dangerBg,
            border: `1px solid ${C.dangerBorder}`,
            borderRadius: R.lg,
            fontSize: 13,
            color: C.dangerText,
            fontFamily: FONT.sans,
          }}>
            {error}
          </div>
        )}

        {!loading && !error && data && (
          <>
            {/* Скиллы проекта (.claude/skills) — с удалением */}
            {data.projectSkills.length > 0 && (
              <Section label="Скиллы проекта">
                {data.projectSkills.map(skill => (
                  <SkillCard
                    key={skill.name}
                    skill={skill}
                    onRemove={() => setPendingDelete(skill)}
                  />
                ))}
              </Section>
            )}

            {/* Глобальные скиллы */}
            {data.skills.length > 0 && (
              <Section label="Глобальные скиллы">
                {data.skills.map(skill => (
                  <SkillCard key={skill.name} skill={skill} />
                ))}
              </Section>
            )}

            {/* Workflow-скрипты (многоагентные оркестрации) */}
            {(data.workflows?.length ?? 0) > 0 && (
              <Section label="Workflow-скрипты">
                {data.workflows!.map(wf => (
                  <SkillCard key={wf.name} skill={wf} />
                ))}
              </Section>
            )}

            {/* Скиллы установленных плагинов Claude Code */}
            {(data.plugins?.length ?? 0) > 0 && (
              <Section label="Плагины">
                {data.plugins!.map(pl => (
                  <SkillCard key={pl.name} skill={pl} />
                ))}
              </Section>
            )}

            {/* Агенты проекта */}
            {data.agents.length > 0 && (
              <Section label="Агенты проекта">
                {data.agents.map(agent => (
                  <AgentCard key={agent.fileName} agent={agent} />
                ))}
              </Section>
            )}

            {/* Пустое состояние */}
            {data.skills.length === 0 && data.projectSkills.length === 0 && data.agents.length === 0
              && (data.workflows?.length ?? 0) === 0 && (data.plugins?.length ?? 0) === 0 && (
              <EmptyState />
            )}
          </>
        )}
      </div>
    </div>
  );
}

// --- Секция с заголовком ---

function Section({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div style={{ marginBottom: 8 }}>
      <div style={{
        padding: '6px 16px 4px',
        fontSize: 10.5,
        fontWeight: 700,
        color: C.textMuted,
        textTransform: 'uppercase',
        letterSpacing: '0.07em',
        fontFamily: FONT.sans,
      }}>
        {label}
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, padding: '0 8px' }}>
        {children}
      </div>
    </div>
  );
}

// --- Карточка скилла ---

function SkillCard({ skill, onRemove }: { skill: SkillInfo; onRemove?: () => void }) {
  const [hover, setHover] = useState(false);
  return (
    <div
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        padding: '9px 12px',
        borderRadius: R.lg,
        background: 'transparent',
        display: 'flex',
        flexDirection: 'column',
        gap: 3,
        position: 'relative',
      }}
    >
      {/* Команда */}
      <span style={{
        fontFamily: FONT.mono,
        fontSize: 12.5,
        fontWeight: 600,
        color: C.accent,
      }}>
        /{skill.name}
        {skill.argumentHint && (
          <span style={{ color: C.textMuted, fontWeight: 400 }}> {skill.argumentHint}</span>
        )}
      </span>
      {onRemove && hover && (
        <button
          onClick={onRemove}
          aria-label="Удалить навык"
          title="Удалить навык из проекта"
          style={{
            position: 'absolute', top: 6, right: 8, width: 26, height: 26, border: 'none',
            background: 'transparent', borderRadius: R.md, cursor: 'pointer',
            color: C.textMuted, display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}
        >
          <Trash2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
        </button>
      )}
      {/* Описание */}
      {skill.description && (
        <span style={{
          fontSize: 12,
          color: C.textSecondary,
          lineHeight: 1.5,
          fontFamily: FONT.sans,
        }}>
          {skill.description}
        </span>
      )}
    </div>
  );
}

// --- Карточка агента ---

function AgentCard({ agent }: { agent: AgentInfo }) {
  const dot = agentDotColor(agent.color);

  return (
    <div style={{
      padding: '10px 12px',
      borderRadius: R.lg,
      background: 'transparent',
      display: 'flex',
      flexDirection: 'column',
      gap: 4,
    }}>
      {/* Шапка: dot + имя */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <span style={{
          width: 8,
          height: 8,
          borderRadius: '50%',
          background: dot,
          flexShrink: 0,
          boxShadow: `0 0 0 2px ${dot}28`,
        }} />
        <span style={{
          fontSize: 13,
          fontWeight: 700,
          color: C.textHeading,
          fontFamily: FONT.sans,
        }}>
          {agent.name}
        </span>
      </div>

      {/* Описание */}
      {agent.description && (
        <span style={{
          fontSize: 12,
          color: C.textSecondary,
          lineHeight: 1.5,
          fontFamily: FONT.sans,
          paddingLeft: 16, // выравнивание под имя (8px dot + 8px gap)
        }}>
          {agent.description}
        </span>
      )}

      {/* Инструменты */}
      {agent.tools && agent.tools.length > 0 && (
        <div style={{
          paddingLeft: 16,
          display: 'flex',
          flexWrap: 'wrap',
          gap: 4,
          marginTop: 2,
        }}>
          {agent.tools.map(tool => (
            <span key={tool} style={{
              fontSize: 10.5,
              fontFamily: FONT.mono,
              color: C.textMuted,
              background: C.bgInset,
              border: `1px solid ${C.borderLight}`,
              borderRadius: R.sm,
              padding: '1px 6px',
              lineHeight: 1.6,
            }}>
              {tool}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

// --- Скелетон загрузки ---

function LoadingSkeleton() {
  const bar = (w: string, h = 11, mb = 0) => (
    <div style={{
      width: w,
      height: h,
      borderRadius: R.sm,
      background: C.bgInset,
      marginBottom: mb,
    }} />
  );

  return (
    <div style={{ padding: '8px 8px', display: 'flex', flexDirection: 'column', gap: 2 }}>
      {/* Заголовок секции */}
      <div style={{ padding: '6px 8px 4px' }}>{bar('60px', 9)}</div>

      {[1, 2, 3].map(i => (
        <div key={i} style={{
          padding: '10px 12px',
          borderRadius: R.lg,
          display: 'flex',
          flexDirection: 'column',
          gap: 6,
        }}>
          {bar('110px', 11)}
          {bar('75%', 9)}
        </div>
      ))}

      {/* Вторая секция */}
      <div style={{ padding: '14px 8px 4px' }}>{bar('80px', 9)}</div>

      {[1, 2].map(i => (
        <div key={i} style={{
          padding: '10px 12px',
          display: 'flex',
          alignItems: 'center',
          gap: 8,
        }}>
          <div style={{ width: 8, height: 8, borderRadius: '50%', background: C.bgInset, flexShrink: 0 }} />
          <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 5 }}>
            {bar('90px', 11)}
            {bar('60%', 9)}
          </div>
        </div>
      ))}
    </div>
  );
}

// --- Пустое состояние ---

function EmptyState() {
  return (
    <div style={{
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      justifyContent: 'center',
      padding: '40px 24px',
      gap: 8,
      textAlign: 'center',
    }}>
      <span style={{ fontSize: 28, lineHeight: 1 }}>✦</span>
      <span style={{ fontSize: 13, fontWeight: 600, color: C.textSecondary, fontFamily: FONT.sans }}>
        Скиллов и агентов пока нет
      </span>
      <span style={{ fontSize: 12, color: C.textMuted, fontFamily: FONT.sans, maxWidth: 240, lineHeight: 1.5 }}>
        Скиллы Claude Code добавляются в&nbsp;глобальную конфигурацию, агенты — в&nbsp;папку&nbsp;.claude/agents проекта
      </span>
    </div>
  );
}

// === Мобильный экран «Навыки» (П7, screens-project.md `skills`) ===
// Навыки строками 56, вся строка — переключатель: гасит навык в этом проекте (пометка
// персистентна, lib/skillsMute) — выключенный навык не подсказывается в «/»-командах
// чатов проекта. Агенты на экран не входят: это не навыки, а исполнители.
export function SkillsMobileList(props: Props) {
  const skillsGate = useProjectFeature(props.project, ProjectFeature.Skills);
  if (!props.project || !skillsGate) return <SkillsMobileBody {...props} />;
  return <DeviceAgentGate project={props.project}><SkillsMobileBody {...props} /></DeviceAgentGate>;
}

function SkillsMobileBody({ projectId, project, onChanged }: Props) {
  const skillsGate = useProjectFeature(project, ProjectFeature.Skills);
  const skillsGateReason = featureReason(project, ProjectFeature.Skills);
  const [data, setData] = useState<SkillsData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const muted = useSkillMuted(projectId);

  const onChangedRef = useRef(onChanged);
  useEffect(() => { onChangedRef.current = onChanged; });

  const load = useCallback(() => {
    setLoading(true);
    return api.skills.list(projectId)
      .then(d => { setData(d); setError(null); onChangedRef.current?.(d); })
      .catch(() => setError('Не удалось загрузить скиллы и агенты'))
      .finally(() => setLoading(false));
  }, [projectId]);

  // eslint-disable-next-line react-hooks/set-state-in-effect -- начальная загрузка списка навыков
  useEffect(() => { void load(); }, [load]);

  if (project && !skillsGate) {
    return <CapabilityUnavailable feature="skills" title="Навыки недоступны" reason={skillsGateReason} />;
  }

  if (loading) return <SkeletonRows count={4} height={56} />;
  if (error) return <ScreenErrorTile message={error} onRetry={() => void load()} />;

  // Порядок тот же, что у секций десктопной панели: проектные, глобальные, workflow, плагины.
  // Ключ составной (источник + имя, хвост R-П7): одноимённый проектный и глобальный навык —
  // легальная ситуация, ключ по одному имени давал бы duplicate key.
  const rows: { source: string; skill: SkillInfo }[] = [
    ...(data?.projectSkills ?? []).map(skill => ({ source: 'project', skill })),
    ...(data?.skills ?? []).map(skill => ({ source: 'global', skill })),
    ...(data?.workflows ?? []).map(skill => ({ source: 'workflow', skill })),
    ...(data?.plugins ?? []).map(skill => ({ source: 'plugin', skill })),
  ];
  if (rows.length === 0) {
    return (
      <UiEmptyState
        icon={<Puzzle size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />}
        title="Навыков нет"
        subtitle="Навыки ставятся плагином или папкой .claude/skills — тогда их можно включить здесь."
      />
    );
  }

  return (
    <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: `${SP.xs}px ${SP.sm}px ${SP.md}px` }}>
      {rows.map(({ source, skill }) => {
        const off = muted.has(skill.name);
        return (
          // Строка — переключатель целиком (роль switch на самой строке); тумблер справа
          // — визуальная дорожка из ui-кита, клики по ней не дублируются (pointer-events none)
          <div
            key={`${source}:${skill.name}`}
            role="switch"
            aria-checked={!off}
            aria-label={`${skill.name} в проекте`}
            tabIndex={0}
            onKeyDown={e => {
              if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSkillMuted(projectId, skill.name, !off); }
            }}
            onClick={() => setSkillMuted(projectId, skill.name, !off)}
            style={{
              width: '100%', minHeight: 56, display: 'flex', alignItems: 'center', gap: SP.sm,
              padding: `${SP.xs}px ${SP.sm}px`, borderRadius: R.lg, cursor: 'pointer',
              background: 'transparent', textAlign: 'left', fontFamily: FONT.sans,
              opacity: off ? 0.55 : 1,
            }}
          >
            <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
              <span style={{ display: 'flex', alignItems: 'center', gap: SP.xs, minWidth: 0 }}>
                <span style={{
                  fontFamily: FONT.mono, fontSize: FS.md, fontWeight: 600, color: C.textHeading,
                  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                }}>
                  /{skill.name}
                </span>
                {off && (
                  <span style={{ flexShrink: 0, fontSize: FS.xs, color: C.textMuted }}>скрыт</span>
                )}
              </span>
              {skill.description && (
                <span style={{
                  fontSize: FS.sm, color: C.textSecondary, lineHeight: 1.4,
                  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                }}>
                  {skill.description}
                </span>
              )}
            </span>
            <span aria-hidden="true" style={{ pointerEvents: 'none', flexShrink: 0, display: 'inline-flex' }}>
              <Toggle checked={!off} onChange={() => setSkillMuted(projectId, skill.name, !off)} ariaLabel={`${skill.name} в проекте`} isMobile />
            </span>
          </div>
        );
      })}
      <ListCaption>Пояснение</ListCaption>
      <p style={{ padding: `0 12px ${SP.sm}px`, margin: 0, fontSize: FS.sm, color: C.textMuted, fontFamily: FONT.sans, lineHeight: 1.5 }}>
        Навык подгружается в ход, когда задача подходит под его описание. Переключатель скрывает навык в этом
        проекте: он не подсказывается в «/»-командах чатов проекта.
      </p>
    </div>
  );
}

