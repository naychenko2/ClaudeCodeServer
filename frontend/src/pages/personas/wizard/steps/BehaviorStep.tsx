// Шаг 4 «Поведение»: уровень и усилие по умолчанию, облегчённый контекст,
// модель и усилие каждого из трёх уровней, приветствие и специальность.
// Пустая ячейка — наследование: сначала от специальности, затем от слотов владельца.

import { useState } from 'react';
import { C, FONT, FS, SP } from '../../../../lib/design';
import { useModels } from '../../../../lib/models';
import { useTierModels, TIER_ORDER, TIER_TITLE, type ModelTierKey } from '../../../../lib/modelTiers';
import { routeDisplayLabel, usePresets } from '../../../../lib/presets';
import { useSpecialtyCatalog, specialtyLabel } from '../../../../lib/specialties';
import { Button, ConfirmDialog, EffortPicker, Field, Select, TextField, Toggle } from '../../../../components/ui';
import { RoutePicker } from '../../../../components/RoutePicker';
import { ALL_TOOL_KEYS, type WizardDraftFields } from '../draft';
import { StepHead } from './StartStep';

const LEVEL_OPTIONS = [
  { value: '', label: 'Как у специальности' },
  { value: 'strong', label: TIER_TITLE.strong },
  { value: 'medium', label: TIER_TITLE.medium },
  { value: 'weak', label: TIER_TITLE.weak },
];

const TIER_CELL: Record<ModelTierKey, keyof WizardDraftFields> = {
  strong: 'tierStrong', medium: 'tierMedium', weak: 'tierWeak',
};
const TIER_EFFORT: Record<ModelTierKey, keyof WizardDraftFields> = {
  strong: 'effortStrong', medium: 'effortMedium', weak: 'effortWeak',
};

interface BehaviorStepProps {
  fields: WizardDraftFields;
  isMobile: boolean;
  onPatch: (patch: Partial<WizardDraftFields>) => void;
}

export function BehaviorStep({ fields, isMobile, onPatch }: BehaviorStepProps) {
  const models = useModels();
  const tierModels = useTierModels();
  const presets = usePresets();
  const specialtyCatalog = useSpecialtyCatalog();
  const chainCtx = { tierModels, ollamaModel: undefined };
  const [pendingSpecialty, setPendingSpecialty] = useState<string | null>(null);
  const [templateNote, setTemplateNote] = useState<string | null>(null);

  const cell = (t: ModelTierKey) => fields[TIER_CELL[t]] as string;
  const effortCell = (t: ModelTierKey) => fields[TIER_EFFORT[t]] as string;
  const setCell = (t: ModelTierKey, v: string) => onPatch({ [TIER_CELL[t]]: v } as Partial<WizardDraftFields>);
  const setEffort = (t: ModelTierKey, v: string) => onPatch({ [TIER_EFFORT[t]]: v } as Partial<WizardDraftFields>);

  function applySpecialtyTemplate(next: string) {
    const template = specialtyCatalog?.find(e => e.key === next)?.template ?? null;
    if (template) {
      onPatch({
        specialty: next,
        access: template.access,
        tools: template.tools ?? ALL_TOOL_KEYS,
        disallowedText: (template.disallowedTools ?? []).join(', '),
        rightsTouched: false,
      });
      setTemplateNote('Права и инструменты подставлены из шаблона специальности — можно поправить');
    } else {
      onPatch({ specialty: next });
      setTemplateNote(null);
    }
  }

  function changeSpecialty(next: string) {
    if (next === fields.specialty) return;
    const template = specialtyCatalog?.find(e => e.key === next)?.template ?? null;
    if (!template) {
      onPatch({ specialty: next });
      setTemplateNote(null);
      return;
    }
    if (fields.rightsTouched) {
      setPendingSpecialty(next);
      return;
    }
    applySpecialtyTemplate(next);
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: SP.lg }}>
      <StepHead
        title="Поведение"
        subtitle="Модели по уровням, приветствие и специальность персоны."
      />

      <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: SP.lg }}>
        <Field label="Уровень по умолчанию" hint="Какой уровень модель выбирает для обычного хода">
          <Select
            value={fields.modelTier}
            onChange={v => onPatch({ modelTier: (v || '') as WizardDraftFields['modelTier'] })}
            options={LEVEL_OPTIONS}
            ariaLabel="Уровень по умолчанию"
            isMobile={isMobile}
          />
        </Field>
        <Field label="Усилие по умолчанию" hint="Глубина рассуждений, если ячейка уровня пуста">
          <EffortPicker
            value={fields.effort}
            onChange={effort => onPatch({ effort })}
            inheritLabel="Как у специальности"
            ariaLabel="Усилие по умолчанию"
            isMobile={isMobile}
          />
        </Field>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: SP.md, borderTop: `1px solid ${C.borderLight}`, paddingTop: SP.lg }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontFamily: FONT.sans, fontSize: FS.base, fontWeight: 600, color: C.textHeading }}>Облегчённый контекст</div>
          <div style={{ fontFamily: FONT.sans, fontSize: FS.sm, color: C.textMuted, marginTop: SP.xxs, lineHeight: 1.45 }}>
            Краткая карта вместо полного CLAUDE.md, урезанные инструменты и MCP — обязателен на локальной модели
          </div>
        </div>
        <Toggle checked={fields.lightContext} onChange={lightContext => onPatch({ lightContext })} />
      </div>

      <Field label="Модели по уровням" hint="Пустая ячейка наследуется от специальности, затем от ваших слотов по умолчанию.">
        <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm }}>
          {TIER_ORDER.map(t => (
            <div key={t} style={{ display: 'flex', alignItems: isMobile ? 'stretch' : 'center', flexDirection: isMobile ? 'column' : 'row', gap: SP.sm }}>
              <span style={{ width: isMobile ? 'auto' : 64, flexShrink: 0, fontFamily: FONT.sans, fontSize: FS.base, color: C.textSecondary }}>
                {TIER_TITLE[t]}
              </span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <RoutePicker
                  route={cell(t)}
                  label={cell(t) ? routeDisplayLabel(cell(t), presets, chainCtx) : ''}
                  models={models}
                  tierModels={tierModels}
                  placeholder={tierModels[t] ? `Как у всех · ${tierModels[t]}` : 'не задана'}
                  showTiers={false}
                  showPresets
                  onChange={v => setCell(t, v)}
                />
              </div>
              <div style={{ width: isMobile ? '100%' : 150, flexShrink: 0 }}>
                <EffortPicker
                  value={effortCell(t)}
                  onChange={v => setEffort(t, v)}
                  inheritLabel="Как у специальности"
                  ariaLabel={`Усилие уровня «${TIER_TITLE[t]}»`}
                  isMobile={isMobile}
                />
              </div>
              {(cell(t) || effortCell(t)) && (
                <Button variant="ghost" size="sm" onClick={() => onPatch({ [TIER_CELL[t]]: '', [TIER_EFFORT[t]]: '' } as Partial<WizardDraftFields>)}>
                  Сбросить
                </Button>
              )}
            </div>
          ))}
        </div>
      </Field>

      <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: SP.lg }}>
        <Field label="Приветствие" hint="С чего персона начинает разговор">
          <TextField value={fields.greeting} onChange={greeting => onPatch({ greeting })} placeholder="Привет! Чем помочь?" voice isMobile={isMobile} />
        </Field>
        <Field label="Специальность" hint="Необязательно. От специальности наследуются права и ячейки моделей.">
          <Select
            value={fields.specialty}
            onChange={v => changeSpecialty(v || 'none')}
            options={[
              { value: 'none', label: 'Не задана' },
              ...(specialtyCatalog ?? []).filter(e => e.key !== 'none').map(e => ({
                value: e.key,
                label: specialtyLabel(specialtyCatalog, e.key),
              })),
            ]}
            ariaLabel="Специальность"
            isMobile={isMobile}
          />
          {templateNote && (
            <span style={{ display: 'block', marginTop: SP.xs, fontFamily: FONT.sans, fontSize: FS.sm, color: C.info, lineHeight: 1.45 }}>
              {templateNote}
            </span>
          )}
        </Field>
      </div>

      {pendingSpecialty && (
        <ConfirmDialog
          title="Заменить права и инструменты?"
          subtitle="Вы уже настроили профиль доступа и инструменты вручную. Заменить их шаблоном новой специальности?"
          confirmLabel="Заменить"
          cancelLabel="Оставить как есть"
          onConfirm={() => { applySpecialtyTemplate(pendingSpecialty); setPendingSpecialty(null); }}
          onCancel={() => setPendingSpecialty(null)}
        />
      )}
    </div>
  );
}
