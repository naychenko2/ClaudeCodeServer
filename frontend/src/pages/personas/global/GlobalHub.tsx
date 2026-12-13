// Обзор глобальной области студии: ассистент по умолчанию, витрина помощников,
// быстрый старт и недавняя активность. Глубокие настройки (умения, характер,
// модели, память) не переписаны — студия ведёт в действующий профиль персоны.
import { useState } from 'react';
import { BookOpen, ChevronRight, MessageCircle, Plus, Sparkles } from 'lucide-react';
import type { Persona, Session } from '../../../types';
import type { ActivityItem } from '../../../features/personas/personasActivity';
import { C, FONT, FS, R, SP } from '../../../lib/design';
import { Button } from '../../../components/ui/Button';
import { EmptyState } from '../../../components/ui/EmptyState';
import { ICON_STROKE } from '../../../components/ui/icons';
import { PersonaAvatar } from '../../../components/personas/PersonaAvatar';
import { personaTitleLines } from '../../../lib/personaDisplay';
import { PersonaRow } from '../shell/PersonaRow';
import { Hint, Section } from '../shell/parts';

export interface GlobalHubProps {
  personas: Persona[];
  defaultPersona: Persona | null;
  numbers: ReadonlyMap<string, number>;
  canCreate: boolean;
  wide: boolean;
  onNew: () => void;
  onOpenPersona: (p: Persona) => void;
  onTalk: (p: Persona) => void;
  onChangeDefault: () => void;
  onIntro: () => void;
  onOpenSpecialties: () => void;
  onOpenSession: (s: Session) => void;
  onOpenActivity: () => void;
  personaById: (id: string) => Persona | undefined;
  activity: ActivityItem[];
  activityLoading: boolean;
}

export function GlobalHub(props: GlobalHubProps) {
  const {
    personas, defaultPersona, numbers, canCreate, wide, onNew, onOpenPersona,
    onTalk, onChangeDefault, onIntro, onOpenSpecialties, onOpenSession, onOpenActivity,
    personaById, activity, activityLoading,
  } = props;
  const [hoverDefault, setHoverDefault] = useState(false);
  const boss = defaultPersona;
  const bossLines = boss ? personaTitleLines(boss, numbers.get(boss.id)) : null;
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
          }}>Мои помощники</h2>
          {canCreate && (
            <Button variant="primary" size="sm" onClick={onNew}
              leftIcon={<Plus size={15} strokeWidth={ICON_STROKE} />} style={{ marginLeft: 'auto' }}>
              Новая персона
            </Button>
          )}
        </div>

        {boss ? (
          <div
            data-default-id={boss.id}
            onMouseEnter={() => setHoverDefault(true)}
            onMouseLeave={() => setHoverDefault(false)}
            style={{
              display: 'flex', alignItems: 'flex-start', gap: SP.lg, marginTop: SP.xl,
              padding: SP.lg, borderRadius: R.xxl,
              background: hoverDefault ? C.accentLight : C.bgWhite,
              border: `1px solid ${C.borderLight}`,
            }}
          >
            <PersonaAvatar persona={boss} size={72} />
            <div style={{ minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column', gap: SP.xs }}>
              <small style={{ fontFamily: FONT.sans, fontSize: FS.xs, color: C.textMuted, letterSpacing: '0.03em' }}>
                Ассистент по умолчанию
              </small>
              <h3 style={{
                margin: 0, fontFamily: FONT.serif, fontSize: FS.h2, fontWeight: 600,
                color: C.textHeading, lineHeight: 1.25,
              }}>{bossLines?.primary}</h3>
              <p style={{ margin: 0, fontFamily: FONT.sans, fontSize: FS.base, color: C.textSecondary, lineHeight: 1.5 }}>
                {boss.description?.trim() || (bossLines?.secondary ?? '')}
              </p>
              <div style={{ display: 'flex', gap: SP.sm, flexWrap: 'wrap', marginTop: SP.xs }}>
                <Button variant="ghost" size="sm" onClick={() => onOpenPersona(boss)}
                  leftIcon={<ChevronRight size={15} strokeWidth={ICON_STROKE} />}>
                  Открыть профиль
                </Button>
                <Button variant="ghost" size="sm" onClick={onChangeDefault}>Сменить</Button>
              </div>
            </div>
          </div>
        ) : (
          <EmptyState
            icon={<Sparkles size={22} strokeWidth={ICON_STROKE} />}
            title="Пока нет ни одной персоны"
            subtitle="Создайте помощника — у него будет роль, характер и память о разговорах."
            inline
            isMobile={!wide}
            action={canCreate ? (
              <Button variant="primary" size="sm" onClick={onNew}
                leftIcon={<Plus size={15} strokeWidth={ICON_STROKE} />}>Новая персона</Button>
            ) : undefined}
          />
        )}

        <Section title={personas.length === 1 ? 'Помощник' : 'Помощники'}
          style={{ marginTop: SP.xl }}>
          {personas.length === 0 ? (
            <Hint>Глобальных персон пока нет.</Hint>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              {personas.map(p => (
                <PersonaRow
                  key={p.id}
                  persona={p}
                  number={numbers.get(p.id)}
                  lead={p.id === boss?.id}
                  onOpen={() => onOpenPersona(p)}
                />
              ))}
            </div>
          )}
        </Section>
      </div>

      <div style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: SP.xl }}>
        <SideCard title="Быстрый старт">
          {boss && (
            <Button variant="ghostFilled" size="sm" fullWidth onClick={() => onTalk(boss)}
              leftIcon={<MessageCircle size={15} strokeWidth={ICON_STROKE} />}>
              Поговорить
            </Button>
          )}
          <Button variant="ghostFilled" size="sm" fullWidth onClick={onIntro}
            leftIcon={<Sparkles size={15} strokeWidth={ICON_STROKE} />}>
            Знакомство с ассистентом
          </Button>
          <Button variant="ghost" size="sm" fullWidth onClick={onOpenSpecialties}
            leftIcon={<BookOpen size={15} strokeWidth={ICON_STROKE} />}>
            Каталог специальностей
          </Button>
        </SideCard>

        <div>
          <Section title="Недавняя активность" style={{ borderTop: 'none', paddingTop: 0 }}>
            {activityLoading ? (
              <Hint>Собираю активность…</Hint>
            ) : recent.length === 0 ? (
              <Hint>Событий пока нет — начните разговор с помощником.</Hint>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                {recent.map(item => {
                  const p = personaById(item.personaId);
                  if (!p) return null;
                  return (
                    <button key={item.id} type="button"
                      onClick={() => item.session ? onOpenSession(item.session) : onOpenPersona(p)}
                      style={activityRow}>
                      <PersonaAvatar persona={p} size={28} />
                      <span style={{ minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column', gap: 1 }}>
                        <b style={activityTitle}>{personaTitleLines(p, numbers.get(p.id)).primary}</b>
                        <small style={activityHint}>{activityLine(item)}</small>
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
            <div style={{ marginTop: SP.sm }}>
              <Button variant="ghost" size="xs" onClick={onOpenActivity}>Вся активность</Button>
            </div>
          </Section>
        </div>
      </div>
    </div>
  );
}

export function activityLine(item: ActivityItem): string {
  switch (item.kind) {
    case 'chat': return item.session?.name?.trim() || 'Разговор';
    case 'task': return item.task?.title?.trim() || 'Задача выполнена';
    case 'memory': return item.memoryEntry?.text?.trim() || 'Новый факт памяти';
    case 'created': return 'Новая персона';
    default: return '';
  }
}

function SideCard({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div style={{
      display: 'flex', flexDirection: 'column', gap: SP.sm, padding: SP.lg,
      background: C.bgWhite, border: `1px solid ${C.borderLight}`, borderRadius: R.xxl,
    }}>
      <h3 style={{
        margin: 0, fontFamily: FONT.serif, fontSize: FS.lg, fontWeight: 600,
        color: C.textHeading,
      }}>{title}</h3>
      {children}
    </div>
  );
}

const activityRow = {
  display: 'flex', alignItems: 'center', gap: SP.sm, width: '100%',
  padding: `${SP.xs}px ${SP.sm}px`, background: 'transparent', border: 'none',
  borderRadius: R.lg, cursor: 'pointer', textAlign: 'left', fontFamily: FONT.sans,
} as const;

const activityTitle = {
  fontSize: FS.sm, fontWeight: 600, color: C.textHeading,
  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
} as const;

const activityHint = {
  fontSize: FS.xs, color: C.textSecondary,
  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
} as const;
