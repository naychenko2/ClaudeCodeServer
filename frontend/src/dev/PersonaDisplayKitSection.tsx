import { Users } from 'lucide-react';
import { Island, IslandHeader } from '../components/ui';
import { ICON_SIZE, ICON_STROKE } from '../components/ui/icons';
import { C, FONT, FS, ISLAND, SP } from '../lib/design';
import { PersonaAvatar } from '../components/personas/PersonaAvatar';
import { buildPersonaNumbers, personaLabel, personaTitleLines } from '../lib/personaDisplay';
import type { Persona } from '../types';

// Пилот общих примитивов персоны: подпись, две строки и аватар в одном месте.
// Номер собирает только buildPersonaNumbers — внешние компоненты «№» не склеивают.
// Сетка сама перестраивается на 360/390/820/1280, ширина строки не задаётся
// жёстко, поэтому подписи не выпирают за контейнер.

const GLOBAL: Persona[] = [
  {
    id: 'pilot-olya', ownerId: 'kit', name: 'Оля', role: 'Дизайнер', handle: '@olya',
    scope: 'global', avatar: { kind: 'initials', color: 'pink' },
  } as Persona,
];

const TEAM: Persona[] = [
  {
    id: 'pilot-sveta', ownerId: 'kit', name: 'Светлана', role: 'Дизайнер', handle: '@designer-a',
    scope: 'project', avatar: { kind: 'initials', color: 'purple' },
  } as Persona,
  {
    id: 'pilot-artem', ownerId: 'kit', name: '', role: 'Дизайнер', handle: '@designer-b',
    scope: 'project', avatar: { kind: 'initials', color: 'blue' },
  } as Persona,
  {
    id: 'pilot-kira', ownerId: 'kit', name: '', role: 'Дизайнер', handle: '@designer-c',
    scope: 'project', avatar: { kind: 'initials', color: 'green' },
  } as Persona,
  {
    id: 'pilot-timur', ownerId: 'kit', name: 'Тимур', role: 'Инженер', handle: '@engineer',
    scope: 'project', avatar: { kind: 'initials', color: 'orange' },
  } as Persona,
];

function PersonSample({ persona, number }: { persona: Persona; number?: number }) {
  const lines = personaTitleLines(persona, number);
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: SP.md, minWidth: 0 }}>
      <PersonaAvatar persona={persona} size={40} />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
        <b style={{
          fontFamily: FONT.sans, fontSize: FS.md, fontWeight: 600, color: C.textHeading,
          overflowWrap: 'anywhere',
        }}>
          {lines.primary}
        </b>
        {lines.secondary && (
          <span style={{ fontFamily: FONT.sans, fontSize: FS.sm, color: C.textSecondary }}>
            {lines.secondary}
          </span>
        )}
        <span
          data-testid="persona-label"
          style={{
            fontFamily: FONT.mono, fontSize: FS.xs, color: C.textMuted,
            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          }}
        >
          {personaLabel(persona, number)}
        </span>
      </div>
    </div>
  );
}

export function PersonaDisplayKitSection() {
  // Номер считается в группе той зоны, где показываем: глобальная персона и
  // команда проекта не делят нумерацию.
  const globalNumbers = buildPersonaNumbers(GLOBAL);
  const teamNumbers = buildPersonaNumbers(TEAM);

  return (
    <Island>
      <IslandHeader
        icon={<Users size={ICON_SIZE.md} strokeWidth={ICON_STROKE} style={{ color: C.accent, flexShrink: 0 }} />}
        title="Персоны: подпись, номер и аватар"
        badge="personaLabel · personaTitleLines · PersonaAvatar"
      />
      <div style={{
        padding: ISLAND.pad,
        display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(240px, 100%), 1fr))',
        gap: ISLAND.gap,
      }}>
        <div style={{ gridColumn: '1 / -1', fontSize: FS.sm, color: C.textMuted }}>
          глобальная персона — номер не нужен, подпись «Роль (Имя)»
        </div>
        {GLOBAL.map(p => (
          <PersonSample key={p.id} persona={p} number={globalNumbers.get(p.id)} />
        ))}

        <div style={{ gridColumn: '1 / -1', fontSize: FS.sm, color: C.textMuted }}>
          команда проекта — одна роль с несколькими персонами нумеруется: «Дизайнер», «Дизайнер №2»…
        </div>
        {TEAM.map(p => (
          <PersonSample key={p.id} persona={p} number={teamNumbers.get(p.id)} />
        ))}
      </div>
    </Island>
  );
}
