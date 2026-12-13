// Профиль персоны в студии: визитка, обзор моделей и цепочек, специальность,
// факты и характер. Вкладки настроек (умения, проактивность, память, задачи,
// права) не переписаны — строки «Разделы персоны» ведут в действующие панели
// студии с нужной вкладкой; правка карточки открывается на месте (PersonaForm).
import { BookOpen, Brain, ChevronRight, ListChecks, MessageCircle, ShieldCheck, Sparkles, User, Users } from 'lucide-react';
import type { Persona, Project } from '../../../types';
import { C, FONT, FS, R, SP } from '../../../lib/design';
import { Button } from '../../../components/ui/Button';
import { ICON_STROKE } from '../../../components/ui/icons';
import { PersonaAvatar } from '../../../components/personas/PersonaAvatar';
import { personaTitleLines } from '../../../lib/personaDisplay';
import { isProjectPersona } from '../../../lib/personaZone';
import { specialtyLabel, specialtyOf, useSpecialtyCatalog } from '../../../lib/specialties';
import { PersonaModelsTab } from '../tabs/PersonaModelsTab';
import type { StudioRights } from '../tabs/studioTabsModel';
import { Hint, Section } from './parts';
import { personaCharacter, personaFacts, personaTone, personaZoneText } from './studioModel';

export type PersonaTab = 'bindings' | 'automation' | 'memory' | 'tasks' | 'rights';

export interface PersonaProfileProps {
  persona: Persona;
  projects: Project[];
  number?: number | null;
  // Подпись выбранного лица команды: «Руководитель проекта» или «Ассистент по умолчанию».
  badge?: string | null;
  wide: boolean;
  canChat: boolean;
  // Право править карточку (canPersona 'editCard'): без него кнопки правки нет —
  // обещать действие, которое сервер отвергнет, нельзя (вердикт 2b2205d7, п.1)
  canEdit: boolean;
  isMobile: boolean;
  // Карта прав студии для обзора цепочек («Настроить» виден только при editModelTier)
  modelsRights: StudioRights;
  onOpenSpecialty: (key: string) => void;
  // «Открыть студию персоны» и «Настроить» в обзоре: открыть ПРАВКУ персоны
  // (форма PersonaForm). Вердикт 2b2205d7, п.1: раньше кнопка лишь переписывала
  // тот же адрес и оставляла визитку — правки в студии не было.
  onOpenStudio: () => void;
  onOpenTab: (p: Persona, tab: PersonaTab) => void;
  onTalk: (p: Persona) => void;
}

export function PersonaProfile(props: PersonaProfileProps) {
  const {
    persona, projects, number, badge, wide, canChat, canEdit, isMobile,
    modelsRights, onOpenSpecialty, onOpenStudio, onOpenTab, onTalk,
  } = props;
  const catalog = useSpecialtyCatalog();
  const lines = personaTitleLines(persona, number);
  const key = specialtyOf(persona);
  const hasSpecialty = key !== 'none';
  const facts = personaFacts(persona, projects);
  const character = personaCharacter(persona);
  const tone = personaTone(persona);
  const handle = persona.handle.startsWith('@') ? persona.handle : `@${persona.handle}`;
  const about = persona.description?.trim() || lines.secondary || '';

  return (
    <div style={{
      display: 'grid', gap: SP.xxl,
      gridTemplateColumns: wide ? 'minmax(0,1fr) minmax(260px,32%)' : 'minmax(0,1fr)',
      alignItems: 'start',
    }}>
      <div style={{ minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: SP.lg }}>
          <PersonaAvatar persona={persona} size={80} />
          <div style={{ minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column', gap: SP.xs }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm, flexWrap: 'wrap' }}>
              <h2 style={{
                margin: 0, fontFamily: FONT.serif, fontSize: wide ? FS.h1 : FS.h2,
                fontWeight: 600, color: C.textHeading, lineHeight: 1.2,
              }}>{lines.primary}</h2>
              {badge && (
                <span style={tag}>{badge}</span>
              )}
            </div>
            <small style={{ fontFamily: FONT.mono, fontSize: FS.xs, color: C.textSecondary }}>
              {handle} · {personaZoneText(persona, projects)}
            </small>
            {about && (
              <p style={{ margin: 0, fontFamily: FONT.sans, fontSize: FS.md, color: C.textSecondary, lineHeight: 1.5 }}>
                {about}
              </p>
            )}
          </div>
        </div>

        {persona.greeting?.trim() && (
          <div style={{
            marginTop: SP.lg, padding: `${SP.md}px ${SP.lg}px`, borderRadius: R.xl,
            background: C.bgPanel, fontFamily: FONT.serif, fontSize: FS.lg, fontStyle: 'italic',
            color: C.textPrimary, lineHeight: 1.45,
          }}>{persona.greeting.trim()}</div>
        )}

        {/* Обзор моделей и цепочек — раздел над остальными настройками
            (proposal.md §4, coverage 109–115): уровень, первая модель, порядок
            попыток цепочки — из серверного превью, клиент не пересчитывает */}
        <div style={{ marginTop: SP.xl }}>
          <PersonaModelsTab
            persona={persona}
            specialtyName={hasSpecialty ? specialtyLabel(catalog, key) : undefined}
            isMobile={isMobile}
            rights={modelsRights}
            onOpenModelsEditor={onOpenStudio}
          />
        </div>

        <Section title="Специальность" style={{ marginTop: SP.xl }}>
          {hasSpecialty ? (
            <button type="button" data-testid="profile-specialty" onClick={() => onOpenSpecialty(key)} style={rowButton}>
              <span style={rowGlyph}><BookOpen size={16} strokeWidth={ICON_STROKE} /></span>
              <span style={{ minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column', gap: 1 }}>
                <b style={rowTitle}>{specialtyLabel(catalog, key)}</b>
                <small style={rowHint}>
                  {isProjectPersona(persona)
                    ? 'Роль и картинка могут наследоваться от специальности или быть своими.'
                    : 'Открыть общую роль: правки там затрагивают всех её носителей.'}
                </small>
              </span>
              <ChevronRight size={16} strokeWidth={ICON_STROKE} color={C.textSecondary} />
            </button>
          ) : (
            <Hint>Специальность не задана — роль персоны задаётся в её настройках.</Hint>
          )}
        </Section>

        <Section title="Настройки">
          <div style={{ display: 'grid', gridTemplateColumns: wide ? 'repeat(3, minmax(0,1fr))' : 'repeat(2, minmax(0,1fr))', gap: SP.md }}>
            {facts.map(f => (
              <div key={f.label} style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                <small style={{ fontFamily: FONT.sans, fontSize: FS.xs, color: C.textMuted }}>{f.label}</small>
                <b style={{ fontFamily: FONT.sans, fontSize: FS.base, color: C.textPrimary, fontWeight: 600 }}>{f.value}</b>
              </div>
            ))}
          </div>
        </Section>

        <Section title="Характер">
          {character ? (
            <p style={{ margin: 0, fontFamily: FONT.sans, fontSize: FS.md, color: C.textPrimary, lineHeight: 1.55 }}>
              {character}
            </p>
          ) : (
            <Hint>Характер не задан — персона работает по умолчаниям специальности.</Hint>
          )}
          {tone && (
            <Hint style={{ marginTop: SP.sm }}>Тон: {tone}</Hint>
          )}
        </Section>
      </div>

      <div style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: SP.xl }}>
        <div style={{
          display: 'flex', flexDirection: 'column', gap: SP.sm, padding: SP.lg,
          background: C.bgWhite, border: `1px solid ${C.borderLight}`, borderRadius: R.xxl,
        }}>
          <h3 style={{ margin: 0, fontFamily: FONT.serif, fontSize: FS.lg, fontWeight: 600, color: C.textHeading }}>
            Разделы персоны
          </h3>
          <ProfileTab icon={<Sparkles size={15} strokeWidth={ICON_STROKE} />} label="Умения и привязки"
            onOpen={() => onOpenTab(persona, 'bindings')} />
          <ProfileTab icon={<ListChecks size={15} strokeWidth={ICON_STROKE} />} label="Проактивность"
            onOpen={() => onOpenTab(persona, 'automation')} />
          <ProfileTab icon={<Brain size={15} strokeWidth={ICON_STROKE} />} label="Личная память"
            onOpen={() => onOpenTab(persona, 'memory')} />
          <ProfileTab icon={<Users size={15} strokeWidth={ICON_STROKE} />} label="Задачи"
            onOpen={() => onOpenTab(persona, 'tasks')} />
          <ProfileTab icon={<ShieldCheck size={15} strokeWidth={ICON_STROKE} />} label="Права"
            onOpen={() => onOpenTab(persona, 'rights')} />
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm }}>
          {canEdit && (
            <Button variant="ghost" size="sm" fullWidth onClick={onOpenStudio}
              dataTestId="profile-studio"
              leftIcon={<User size={15} strokeWidth={ICON_STROKE} />}>
              Открыть студию персоны
            </Button>
          )}
          {canChat && (
            <Button variant="primary" size="sm" fullWidth onClick={() => onTalk(persona)}
              dataTestId="profile-talk"
              leftIcon={<MessageCircle size={15} strokeWidth={ICON_STROKE} />}>
              Поговорить
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

function ProfileTab({ icon, label, onOpen }: { icon: React.ReactNode; label: string; onOpen: () => void }) {
  return (
    <button type="button" onClick={onOpen} style={{
      display: 'flex', alignItems: 'center', gap: SP.sm, width: '100%',
      padding: `${SP.sm}px ${SP.xs}px`, background: 'transparent', border: 'none',
      borderRadius: R.lg, cursor: 'pointer', fontFamily: FONT.sans, fontSize: FS.base,
      color: C.textPrimary, textAlign: 'left',
    }}>
      <span style={{ display: 'inline-flex', color: C.textSecondary }}>{icon}</span>
      <span style={{ flex: 1 }}>{label}</span>
      <ChevronRight size={15} strokeWidth={ICON_STROKE} color={C.textMuted} />
    </button>
  );
}

const tag: React.CSSProperties = {
  fontFamily: FONT.sans, fontSize: FS.xs, color: C.textSecondary,
  background: C.bgSelected, borderRadius: R.max, padding: '2px 8px',
};

const rowButton: React.CSSProperties = {
  display: 'flex', alignItems: 'center', gap: SP.md, width: '100%',
  padding: `${SP.md}px ${SP.sm}px`, background: 'transparent', border: 'none',
  borderRadius: R.lg, cursor: 'pointer', textAlign: 'left', fontFamily: FONT.sans,
};

const rowGlyph: React.CSSProperties = {
  display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
  width: 32, height: 32, flexShrink: 0, borderRadius: R.full,
  background: C.bgWhite, color: C.textSecondary,
};

const rowTitle: React.CSSProperties = {
  fontSize: FS.md, fontWeight: 600, color: C.textHeading,
};

const rowHint: React.CSSProperties = {
  fontSize: FS.sm, color: C.textSecondary, lineHeight: 1.45,
};
