// Обзор команды проекта: руководитель, состав, работа команды и недавняя
// активность. Действия ведут в действующие механизмы (задача, память, процессы
// редактора шаблонов), а глубокие настройки персоны открывает студия персоны.
import { useState } from 'react';
import { Brain, ChevronRight, Plus, Sparkles, UserPlus, Users, Workflow } from 'lucide-react';
import type { Persona, Project, Session } from '../../../types';
import type { ActivityItem } from '../../../features/personas/personasActivity';
import { C, FONT, FS, R, SP } from '../../../lib/design';
import { Button } from '../../../components/ui/Button';
import { EmptyState } from '../../../components/ui/EmptyState';
import { Menu, MenuItem } from '../../../components/ui/Menu';
import { ICON_STROKE } from '../../../components/ui/icons';
import { PersonaAvatar } from '../../../components/personas/PersonaAvatar';
import { personaLabel, personaTitleLines } from '../../../lib/personaDisplay';
import { PersonaRow } from '../shell/PersonaRow';
import { Hint, Section } from '../shell/parts';
import { activityLine } from '../global/GlobalHub';

export interface TeamHubProps {
  project: Project;
  team: Persona[];
  lead: Persona | null;
  numbers: ReadonlyMap<string, number>;
  wide: boolean;
  canCreate: boolean;
  canChat: boolean;
  canAssemble: boolean;
  canLead: boolean;
  onOpenPersona: (p: Persona) => void;
  onNewPersona: () => void;
  onAssemble: () => void;
  onGroupChat: () => void;
  onChangeLead: (p: Persona) => void;
  onNewTask: () => void;
  onOpenMemory: () => void;
  onOpenProcesses: () => void;
  onOpenSession: (s: Session) => void;
  onOpenPersonaActivity: (p: Persona) => void;
  personaById: (id: string) => Persona | undefined;
  activity: ActivityItem[];
  activityLoading: boolean;
}

export function TeamHub(props: TeamHubProps) {
  const {
    project, team, lead, numbers, wide, canCreate, canChat, canAssemble, canLead,
    onOpenPersona, onNewPersona, onAssemble, onGroupChat, onChangeLead, onNewTask,
    onOpenMemory, onOpenProcesses, onOpenSession, onOpenPersonaActivity,
    personaById, activity, activityLoading,
  } = props;
  const [leadMenu, setLeadMenu] = useState(false);
  const leadLines = lead ? personaTitleLines(lead, numbers.get(lead.id)) : null;
  const recent = activity.slice(0, 4);

  return (
    <div style={{
      display: 'grid', gap: SP.xxl,
      gridTemplateColumns: wide ? 'minmax(0,1fr) minmax(280px,34%)' : 'minmax(0,1fr)',
      alignItems: 'start',
    }}>
      <div style={{ minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: SP.md, flexWrap: 'wrap' }}>
          <h2 style={{
            margin: 0, fontFamily: FONT.serif, fontSize: wide ? FS.h1 : FS.h2,
            fontWeight: 600, color: C.textHeading, lineHeight: 1.2,
          }}>Команда «{project.name}»</h2>
          {canChat && (
            <Button variant="primary" size="sm" onClick={onGroupChat}
              disabled={team.length < 2}
              title={team.length < 2 ? 'Нужно минимум 2 персоны в команде' : undefined}
              leftIcon={<Users size={15} strokeWidth={ICON_STROKE} />}
              style={{ marginLeft: 'auto' }}>
              Созвать команду
            </Button>
          )}
        </div>

        {team.length === 0 ? (
          <EmptyState
            icon={<Users size={22} strokeWidth={ICON_STROKE} />}
            title="В проекте ещё нет команды"
            subtitle="Добавьте персон — у каждой будет своя роль и картинка от специальности."
            inline
            isMobile={!wide}
            action={canCreate ? (
              <Button variant="primary" size="sm" onClick={onNewPersona}
                leftIcon={<UserPlus size={15} strokeWidth={ICON_STROKE} />}>Новая персона</Button>
            ) : undefined}
          />
        ) : (
          <>
            {lead && (
              <div data-lead-id={lead.id} style={{
                display: 'flex', alignItems: 'flex-start', gap: SP.lg, marginTop: SP.xl,
                padding: SP.lg, borderRadius: R.xxl,
                background: C.bgWhite, border: `1px solid ${C.borderLight}`,
              }}>
                <PersonaAvatar persona={lead} size={72} />
                <div style={{ minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column', gap: SP.xs }}>
                  <small style={{ fontFamily: FONT.sans, fontSize: FS.xs, color: C.textMuted, letterSpacing: '0.03em' }}>
                    Руководитель проекта
                  </small>
                  <h3 style={{
                    margin: 0, fontFamily: FONT.serif, fontSize: FS.h2, fontWeight: 600,
                    color: C.textHeading, lineHeight: 1.25,
                  }}>{leadLines?.primary}</h3>
                  <p style={{ margin: 0, fontFamily: FONT.sans, fontSize: FS.base, color: C.textSecondary, lineHeight: 1.5 }}>
                    {lead.description?.trim() || (leadLines?.secondary ?? '')}
                  </p>
                  <div style={{ display: 'flex', gap: SP.sm, flexWrap: 'wrap', marginTop: SP.xs }}>
                    <Button variant="ghost" size="sm" onClick={() => onOpenPersona(lead)}
                      leftIcon={<ChevronRight size={15} strokeWidth={ICON_STROKE} />}>
                      Открыть профиль
                    </Button>
                    {canLead && team.length > 1 && (
                      <div style={{ position: 'relative' }}>
                        <Button variant="ghost" size="sm" onClick={() => setLeadMenu(v => !v)}>Сменить</Button>
                        {leadMenu && (
                          <Menu onClose={() => setLeadMenu(false)} top={32} minWidth={230}>
                            {team.filter(p => p.id !== lead.id).map(p => (
                              <MenuItem key={p.id} label={personaLabel(p, numbers.get(p.id))}
                                onClick={() => { setLeadMenu(false); onChangeLead(p); }} />
                            ))}
                          </Menu>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}

            <Section title="Состав команды"
              action={(
                <>
                  {canAssemble && (
                    <Button variant="ghost" size="xs" onClick={onAssemble}
                      leftIcon={<Sparkles size={13} strokeWidth={ICON_STROKE} />}>Подобрать</Button>
                  )}
                  {canCreate && (
                    <Button variant="ghost" size="xs" onClick={onNewPersona}
                      leftIcon={<Plus size={13} strokeWidth={ICON_STROKE} />}>Персона</Button>
                  )}
                </>
              )}
              style={{ marginTop: SP.xl }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                {team.map(p => (
                  <PersonaRow
                    key={p.id}
                    persona={p}
                    number={numbers.get(p.id)}
                    lead={p.id === lead?.id}
                    onOpen={() => onOpenPersona(p)}
                  />
                ))}
              </div>
              <Hint style={{ marginTop: SP.sm }}>Выберите персону, чтобы открыть её профиль и настройки.</Hint>
            </Section>
          </>
        )}
      </div>

      <div style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: SP.xl }}>
        <div style={{
          display: 'flex', flexDirection: 'column', gap: SP.sm, padding: SP.lg,
          background: C.bgWhite, border: `1px solid ${C.borderLight}`, borderRadius: R.xxl,
        }}>
          <h3 style={{ margin: 0, fontFamily: FONT.serif, fontSize: FS.lg, fontWeight: 600, color: C.textHeading }}>
            Работа команды
          </h3>
          <Button variant="ghostFilled" size="sm" fullWidth onClick={onNewTask}
            leftIcon={<Plus size={15} strokeWidth={ICON_STROKE} />}>Новая задача</Button>
          <Button variant="ghost" size="sm" fullWidth onClick={onOpenMemory}
            leftIcon={<Brain size={15} strokeWidth={ICON_STROKE} />}>Память команды</Button>
          <Button variant="ghost" size="sm" fullWidth onClick={onOpenProcesses}
            leftIcon={<Workflow size={15} strokeWidth={ICON_STROKE} />}>Процессы фичи</Button>
        </div>

        <Section title="Недавняя активность" style={{ borderTop: 'none', paddingTop: 0 }}>
          {activityLoading ? (
            <Hint>Собираю активность…</Hint>
          ) : recent.length === 0 ? (
            <Hint>Событий пока нет — начните разговор или поручите задачу.</Hint>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              {recent.map(item => {
                const p = personaById(item.personaId);
                if (!p) return null;
                return (
                  <button key={item.id} type="button"
                    onClick={() => item.session ? onOpenSession(item.session) : onOpenPersonaActivity(p)}
                    style={{
                      display: 'flex', alignItems: 'center', gap: SP.sm, width: '100%',
                      padding: `${SP.xs}px ${SP.sm}px`, background: 'transparent', border: 'none',
                      borderRadius: R.lg, cursor: 'pointer', textAlign: 'left', fontFamily: FONT.sans,
                    }}>
                    <PersonaAvatar persona={p} size={28} />
                    <span style={{ minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column', gap: 1 }}>
                      <b style={{ fontSize: FS.sm, fontWeight: 600, color: C.textHeading, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {personaTitleLines(p, numbers.get(p.id)).primary}
                      </b>
                      <small style={{ fontSize: FS.xs, color: C.textSecondary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {activityLine(item)}
                      </small>
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </Section>
      </div>
    </div>
  );
}
