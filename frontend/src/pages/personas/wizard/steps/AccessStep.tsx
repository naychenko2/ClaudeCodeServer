// Шаг 7 «Доступ»: профиль доступа, свои запреты, сводка инструментов и MCP,
// долгая память. Ручная правка прав снимает наследование от специальности.

import { useEffect, useState } from 'react';
import type { Persona, PersonaAccess } from '../../../../types';
import { C, FONT, FS, SP } from '../../../../lib/design';
import { api } from '../../../../lib/api';
import { Button, Field, FieldLabel, SegmentedControl, TextArea, Toggle } from '../../../../components/ui';
import { fetchBindingTargets } from '../../../../features/personas/bindingMeta';
import type { WizardDraftFields } from '../draft';
import { StepHead } from './StartStep';

interface AccessStepProps {
  fields: WizardDraftFields;
  persona: Persona | null;
  isMobile: boolean;
  onPatch: (patch: Partial<WizardDraftFields>) => void;
  /** Переход к шагу «Умения» за тонкой настройкой инструментов. */
  onConfigureTools: () => void;
}

export function AccessStep({ fields, persona, isMobile, onPatch, onConfigureTools }: AccessStepProps) {
  const [toolSummary, setToolSummary] = useState<{ enabled: number; total: number } | null>(null);

  useEffect(() => {
    if (!persona) return;
    let alive = true;
    Promise.all([fetchBindingTargets('tool', undefined, persona.id), api.personas.bindings(persona.id)])
      .then(([catalog, personaBindings]) => {
        if (!alive) return;
        const lastMode = new Map<string, string>();
        for (const b of personaBindings) if (b.type === 'tool') lastMode.set(b.target.toLowerCase(), b.mode);
        const enabled = catalog.filter(t => {
          const mode = lastMode.get(t.id.toLowerCase());
          return mode ? mode !== 'off' : t.defaultEnabled !== false;
        }).length;
        setToolSummary({ enabled, total: catalog.length });
      })
      .catch(() => { if (alive) setToolSummary(null); });
    return () => { alive = false; };
  }, [persona]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: SP.lg }}>
      <StepHead
        title="Доступ и память"
        subtitle="Что персоне разрешено менять и запоминает ли она разговоры."
      />

      <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm }}>
        <FieldLabel>Профиль доступа</FieldLabel>
        <SegmentedControl<PersonaAccess>
          value={fields.access}
          onChange={access => onPatch({ access, rightsTouched: true })}
          columns={3}
          options={[
            { value: 'full', label: 'Полный' },
            { value: 'readOnly', label: 'Только чтение' },
            { value: 'custom', label: 'Свой' },
          ]}
        />
        {fields.access === 'readOnly' && (
          <span style={{ fontFamily: FONT.sans, fontSize: FS.sm, color: C.textSecondary, lineHeight: 1.5 }}>
            Смотрит и советует, но ничего не меняет: без правок файлов, Bash и мутаций задач/заметок
          </span>
        )}
        {fields.access === 'custom' && (
          <Field hint="Имена инструментов через запятую, напр. Bash, Edit, mcp__tasks__tasks_delete">
            <TextArea
              value={fields.disallowedText}
              onChange={disallowedText => onPatch({ disallowedText, rightsTouched: true })}
              autoGrow
              minHeight={56}
              placeholder="Bash, Edit, Write"
              voice
              isMobile={isMobile}
            />
          </Field>
        )}
      </div>

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: SP.md, borderTop: `1px solid ${C.borderLight}`, paddingTop: SP.lg }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontFamily: FONT.sans, fontSize: FS.base, fontWeight: 600, color: C.textHeading }}>Инструменты и MCP</div>
          <div style={{ fontFamily: FONT.sans, fontSize: FS.sm, color: C.textMuted, marginTop: SP.xxs }}>
            {toolSummary ? `${toolSummary.enabled} из ${toolSummary.total} включено` : 'Загрузка…'}
          </div>
        </div>
        <Button variant="ghost" size="sm" onClick={onConfigureTools}>Настроить</Button>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: SP.md, borderTop: `1px solid ${C.borderLight}`, paddingTop: SP.lg }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontFamily: FONT.sans, fontSize: FS.base, fontWeight: 600, color: C.textHeading }}>Долгая память</div>
          <div style={{ fontFamily: FONT.sans, fontSize: FS.sm, color: C.textMuted, marginTop: SP.xxs }}>
            {fields.memoryEnabled ? 'Персона запоминает факты между разговорами' : 'Память выключена'}
          </div>
        </div>
        <Toggle checked={fields.memoryEnabled} onChange={memoryEnabled => onPatch({ memoryEnabled })} />
      </div>
    </div>
  );
}
