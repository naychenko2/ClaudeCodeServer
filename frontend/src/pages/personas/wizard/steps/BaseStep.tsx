// Шаг 2 «Основа»: роль, имя, описание, пол. Роль — главная подпись персоны
// («Роль (Имя)»), поэтому вынесена первой и крупнее остальных подписей.

import type { PersonaGender } from '../../../../types';
import { C, FONT, FS, SP } from '../../../../lib/design';
import { Field, Select, TextField } from '../../../../components/ui';
import type { WizardDraftFields } from '../draft';
import { StepHead } from './StartStep';

interface BaseStepProps {
  fields: WizardDraftFields;
  isMobile: boolean;
  /** Черновик предзаполнен ИИ по описанию — подсказка над полями. */
  prefilled: boolean;
  onPatch: (patch: Partial<WizardDraftFields>) => void;
}

const GENDER_OPTIONS: { value: PersonaGender; label: string }[] = [
  { value: 'unspecified', label: 'Не указан' },
  { value: 'female', label: 'Женский' },
  { value: 'male', label: 'Мужской' },
];

export function BaseStep({ fields, isMobile, prefilled, onPatch }: BaseStepProps) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: SP.xl }}>
      <StepHead
        title="Основа"
        subtitle="Роль отображается как «Роль (Имя)» везде в интерфейсе."
      />
      {prefilled && (
        <span style={{
          alignSelf: 'flex-start', fontFamily: FONT.sans, fontSize: FS.xs, color: C.textMuted,
          background: C.bgSelected, borderRadius: 999, padding: `${SP.xxs}px ${SP.sm}px`,
        }}>
          ✨ предзаполнено ИИ — можно поправить
        </span>
      )}
      <Field label="Роль">
        <TextField
          value={fields.role}
          onChange={role => onPatch({ role })}
          placeholder="Дизайнер, PM, Тестировщик…"
          autoFocus
          voice
          isMobile={isMobile}
        />
      </Field>
      <div style={{ display: 'flex', gap: SP.md, flexDirection: isMobile ? 'column' : 'row' }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <Field label="Имя *" hint="Подпись в скобках рядом с ролью">
            <TextField value={fields.name} onChange={name => onPatch({ name })} placeholder="Например, Ассистент" voice isMobile={isMobile} />
          </Field>
        </div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <Field label="Описание" hint="Короткая подпись под именем в списке">
            <TextField value={fields.description} onChange={description => onPatch({ description })} placeholder="Чем занимается персона" voice isMobile={isMobile} />
          </Field>
        </div>
      </div>
      <Field label="Пол" hint="Влияет на согласование слов в ответах персоны">
        <Select<PersonaGender>
          value={fields.gender}
          onChange={v => onPatch({ gender: (v || 'unspecified') as PersonaGender })}
          options={GENDER_OPTIONS}
          ariaLabel="Пол"
          isMobile={isMobile}
        />
      </Field>
    </div>
  );
}
