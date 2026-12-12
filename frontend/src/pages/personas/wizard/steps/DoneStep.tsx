// Шаг 9 «Готово»: карточка созданной персоны, сводка фактов и переходы дальше.
// Живые счётчики умений и правил читаются с сервера — локальный снимок персоны
// их не знает (панели шагов 5–6 сохраняют сами).

import { useEffect, useState } from 'react';
import type { Persona } from '../../../../types';
import { C, FONT, FS, R, SP } from '../../../../lib/design';
import { api } from '../../../../lib/api';
import { Button } from '../../../../components/ui';
import { PersonaAvatar } from '../../../../components/personas/PersonaAvatar';
import type { WizardDraftFields } from '../draft';
import { StepHead } from './StartStep';

interface DoneStepProps {
  persona: Persona;
  fields: WizardDraftFields;
  zoneLabel: string;
  onOpenStudio?: (persona: Persona) => void;
  onStartChat?: (persona: Persona) => void;
}

export function DoneStep({ persona, fields, zoneLabel, onOpenStudio, onStartChat }: DoneStepProps) {
  const [bindingsCount, setBindingsCount] = useState<number | null>(null);
  const [automationCount, setAutomationCount] = useState<number | null>(null);

  useEffect(() => {
    let alive = true;
    api.personas.bindings(persona.id)
      .then(l => { if (alive) setBindingsCount(l.length); })
      .catch(() => {});
    api.personas.automation(persona.id)
      .then(l => { if (alive) setAutomationCount(l.length); })
      .catch(() => {});
    return () => { alive = false; };
  }, [persona.id]);

  const accessLabel = fields.access === 'full' ? 'Полный доступ'
    : fields.access === 'readOnly' ? 'Только чтение' : 'Свой доступ';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: SP.lg }}>
      <StepHead
        title="Готово"
        subtitle="Персона создана. Всё это можно изменить позже в её профиле."
      />

      <div style={{
        background: C.bgWhite, border: `1px solid ${C.border}`, borderRadius: R.xl,
        padding: SP.lg, display: 'flex', gap: SP.md, alignItems: 'flex-start',
      }}>
        <PersonaAvatar persona={persona} size={56} />
        <div style={{ minWidth: 0 }}>
          <div style={{ fontFamily: FONT.serif, fontSize: FS.xl, fontWeight: 600, color: C.textHeading }}>
            {persona.role || persona.name}
            {persona.role && (
              <span style={{ fontFamily: FONT.sans, fontSize: FS.md, fontWeight: 400, color: C.textSecondary }}> ({persona.name})</span>
            )}
          </div>
          {persona.description && (
            <div style={{ fontFamily: FONT.sans, fontSize: FS.sm, color: C.textSecondary, marginTop: SP.xxs }}>{persona.description}</div>
          )}
          {fields.character.trim() && (
            <div style={{ fontFamily: FONT.sans, fontSize: FS.sm, color: C.textMuted, marginTop: SP.sm, lineHeight: 1.5, fontStyle: 'italic' }}>
              «{fields.character.trim().slice(0, 140)}{fields.character.trim().length > 140 ? '…' : ''}»
            </div>
          )}
          <div style={{ display: 'flex', gap: SP.xs, flexWrap: 'wrap', marginTop: SP.md }}>
            <Tag>{zoneLabel}</Tag>
            <Tag>{accessLabel}</Tag>
            <Tag>{fields.memoryEnabled ? 'Память включена' : 'Память выключена'}</Tag>
            {bindingsCount != null && <Tag>{bindingsCount} {bindingsCount === 1 ? 'умение' : 'умений'}</Tag>}
            {automationCount != null && <Tag>{automationCount} {automationCount === 1 ? 'автоправило' : 'автоправил'}</Tag>}
          </div>
        </div>
      </div>

      {(onOpenStudio || onStartChat) && (
        <div style={{ display: 'flex', gap: SP.sm, flexWrap: 'wrap' }}>
          {onOpenStudio && <Button variant="ghost" onClick={() => onOpenStudio(persona)}>Открыть студию персоны →</Button>}
          {onStartChat && <Button variant="primary" onClick={() => onStartChat(persona)}>Начать чат</Button>}
        </div>
      )}
    </div>
  );
}

function Tag({ children }: { children: React.ReactNode }) {
  return (
    <span style={{
      fontFamily: FONT.sans, fontSize: FS.xs, fontWeight: 600, background: C.bgSelected,
      color: C.textSecondary, borderRadius: R.pill, padding: `${SP.xxs}px ${SP.sm}px`,
    }}>
      {children}
    </span>
  );
}
