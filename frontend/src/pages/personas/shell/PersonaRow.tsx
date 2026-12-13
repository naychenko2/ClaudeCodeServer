// Строка персоны в каталоге студии и в составе команды: аватар, две строки подписи
// (роль сверху, имя ниже) и машиный адрес. Номер приходит готовым из
// buildPersonaNumbers — здесь «№» не собирается.
import { useState } from 'react';
import { CheckCircle2 } from 'lucide-react';
import type { Persona } from '../../../types';
import { C, FONT, FS, R, SP } from '../../../lib/design';
import { ICON_STROKE } from '../../../components/ui/icons';
import { personaTitleLines } from '../../../lib/personaDisplay';
import { PersonaAvatar } from '../../../components/personas/PersonaAvatar';

export function PersonaRow({ persona, number, lead, current, subtitle, onOpen }: {
  persona: Persona;
  number?: number | null;
  // Руководитель команды / ассистент по умолчанию — галочка в строке.
  lead?: boolean;
  current?: boolean;
  // Вторая подпись вместо имени (например, зона персоны в режиме «Все»).
  subtitle?: string;
  onOpen?: () => void;
}) {
  const [hover, setHover] = useState(false);
  const lines = personaTitleLines(persona, number);
  const handle = persona.handle.startsWith('@') ? persona.handle : `@${persona.handle}`;
  const active = !!current;
  return (
    <button
      type="button"
      onClick={onOpen}
      data-persona-id={persona.id}
      aria-current={active ? 'true' : undefined}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        display: 'flex', alignItems: 'center', gap: SP.sm, width: '100%',
        padding: `${SP.sm}px ${SP.sm}px`, textAlign: 'left', fontFamily: FONT.sans,
        background: active ? C.accentMuted : hover ? C.accentLight : 'transparent',
        border: 'none', borderRadius: R.lg, cursor: 'pointer', color: C.textPrimary,
        boxSizing: 'border-box',
      }}
    >
      <PersonaAvatar persona={persona} size={32} />
      <span style={{ minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column', gap: 1 }}>
        <b style={{
          fontSize: FS.md, fontWeight: 600, color: C.textHeading,
          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        }}>{lines.primary}</b>
        <small style={{
          fontSize: FS.sm, color: C.textSecondary,
          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        }}>{subtitle ?? lines.secondary ?? handle}</small>
        {!subtitle && lines.secondary && (
          <code style={{ fontFamily: FONT.mono, fontSize: FS.xs, color: C.textMuted }}>{handle}</code>
        )}
      </span>
      {lead && (
        <CheckCircle2 size={16} strokeWidth={ICON_STROKE} color={C.successText}
          aria-label="Руководитель" style={{ flexShrink: 0 }} />
      )}
    </button>
  );
}
