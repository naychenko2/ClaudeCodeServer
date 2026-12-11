// Редактор контракта роли по слотам — ОДИН на два места: форму персоны (P1) и
// админ-форму специальности-данных (F2b). Раньше блок жил прямо в PersonaForm;
// вынесен без смены разметки, чтобы вторая форма не заводила свою копию.
//
// В обычном режиме (форма персоны) — только поля и подсказки: пустой слот при
// непустом слоте специальности показывает «Наследуется от специальности».
// В режиме статусов (специальность-данные) у каждого слота плашка состояния и
// ссылка очистки. Подписи настраиваемые: у контракта наследования от базы НЕТ
// (встроенные отдают contract = null), поэтому форма специальности говорит
// «не задано/очистить», а не «от базы/вернуть к базе».
//
// Состояние инструкции «свёрнута» локальное: наружу оно не нужно ни одной форме.

import { useState } from 'react';
import type { ReactNode } from 'react';
import { Badge, Field, FieldLabel, TextArea, TextField } from '../../components/ui';
import { C, FONT, R } from '../../lib/design';

export type ContractSlotId =
  | 'character' | 'tone' | 'mustDo' | 'mustNot'
  | 'outputFormat' | 'speechExamples' | 'instructions';

// Значения слотов в том виде, в каком их держит форма: многострочные списки — строкой
// «строка = пункт», примеры реплик — массивом. В PersonaContract это превращается при
// сохранении (parseLines / join).
export interface ContractSlotsValue {
  character: string;
  tone: string;
  mustDo: string;
  mustNot: string;
  outputFormat: string;
  speechExamples: string[];
  instructions: string;
}

export interface ContractSlotsEditorProps {
  value: ContractSlotsValue;
  onChange: (patch: Partial<ContractSlotsValue>) => void;
  disabled?: boolean;
  isMobile: boolean;
  // Голосовой ввод в текстовых полях (форма персоны); админ-форме не нужен
  voice?: boolean;
  // true — слот наследуется (в форме статусов это пустое значение)
  inherited?: (slot: ContractSlotId) => boolean;
  // Текст плейсхолдера наследуемого слота
  inheritedHint?: string;
  // Плашки состояния слота (форма специальности-данных). Подписи настраиваемые:
  // у контракта наследования от базы НЕТ (у встроенных contract = null), поэтому
  // форма специальности говорит «не задано/очистить», а не «от базы».
  showSlotStatus?: boolean;
  onResetSlot?: (slot: ContractSlotId) => void;
  emptyStatusLabel?: string;
  resetSlotLabel?: string;
  // Содержимое над/под слотом «Характер» (панель AI-действий формы персоны)
  characterHeader?: ReactNode;
  characterFooter?: ReactNode;
  characterMinHeight?: number;
}

// Пресеты тона — single-select: выбор записывает текст в редактируемый слот «Тон»
const TONE_PRESETS: { label: string; text: string }[] = [
  { label: 'Дружелюбный', text: 'Общайся тепло и дружелюбно, на равных.' },
  { label: 'Деловой', text: 'Держи деловой, профессиональный тон. Формулируй чётко и по существу.' },
  { label: 'Краткий', text: 'Отвечай кратко и по делу, без воды.' },
  { label: 'Ментор', text: 'Выступай как наставник: объясняй причины, задавай наводящие вопросы, помогай разобраться.' },
  { label: 'С юмором', text: 'Добавляй лёгкий уместный юмор, но не в ущерб пользе ответа.' },
];

const presetChip: React.CSSProperties = {
  background: C.bgWhite, border: `1px solid ${C.border}`, borderRadius: R.pill,
  padding: '4px 11px', fontSize: 12, cursor: 'pointer', fontFamily: FONT.sans,
  color: C.textSecondary, whiteSpace: 'nowrap', transition: 'background 0.12s, border-color 0.12s',
};

const exampleRemoveBtn: React.CSSProperties = {
  flexShrink: 0, width: 28, height: 28, borderRadius: R.full,
  background: 'transparent', border: `1px solid ${C.border}`, color: C.textMuted,
  cursor: 'pointer', fontSize: 15, lineHeight: 1, fontFamily: FONT.sans,
  display: 'flex', alignItems: 'center', justifyContent: 'center',
};

const addExampleBtn: React.CSSProperties = {
  background: 'transparent', border: 'none', color: C.accent, cursor: 'pointer',
  fontSize: 13, fontWeight: 600, fontFamily: FONT.sans, padding: 0,
};

// Тач-цель 40 — только в форме специальности: плотность формы персоны не меняем.
const touchTarget: React.CSSProperties = {
  minHeight: 40, display: 'inline-flex', alignItems: 'center',
};

const resetSlotBtn: React.CSSProperties = {
  ...addExampleBtn, ...touchTarget, fontSize: 12, fontWeight: 500,
};

const slotHead: React.CSSProperties = {
  display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap',
};

// Плашка состояния слота и ссылка очистки — только в форме специальности.
// «свой» намеренно не accent: оранжевых пятен в форме и без него хватает.
function SlotStatus({ inherited, onReset, slot, emptyLabel, resetLabel }: {
  inherited: boolean; onReset?: (slot: ContractSlotId) => void; slot: ContractSlotId;
  emptyLabel: string; resetLabel: string;
}): React.ReactElement | null {
  if (!onReset) return null;
  return (
    <>
      <Badge tone={inherited ? 'neutral' : 'info'} size="xs">
        {inherited ? emptyLabel : 'свой'}
      </Badge>
      {!inherited && (
        <button type="button" onClick={() => onReset(slot)} style={resetSlotBtn}>
          {resetLabel}
        </button>
      )}
    </>
  );
}

const slotHint: React.CSSProperties = {
  fontSize: 11.5, color: C.textMuted, fontFamily: FONT.sans, lineHeight: 1.5,
};

export function ContractSlotsEditor({
  value, onChange, disabled, isMobile, voice,
  inherited = () => false,
  inheritedHint = 'Наследуется от специальности',
  showSlotStatus, onResetSlot,
  emptyStatusLabel = 'от базы', resetSlotLabel = 'вернуть к базе',
  characterHeader, characterFooter, characterMinHeight,
}: ContractSlotsEditorProps): React.ReactElement {
  const [instructionsOpen, setInstructionsOpen] = useState(false);
  const inheritedPlaceholder = (slot: ContractSlotId, fallback: string) =>
    inherited(slot) ? inheritedHint : fallback;

  const status = (slot: ContractSlotId) => showSlotStatus
    ? <SlotStatus inherited={inherited(slot)} onReset={onResetSlot} slot={slot}
        emptyLabel={emptyStatusLabel} resetLabel={resetSlotLabel} />
    : null;

  return (
    <>
      {showSlotStatus && (
        <div style={{ ...slotHead, marginBottom: 8 }}>
          <FieldLabel>Характер</FieldLabel>
          {status('character')}
        </div>
      )}
      {characterHeader}
      <div style={{ position: 'relative' }}>
        <TextArea value={value.character} onChange={v => onChange({ character: v })}
          ariaLabel="Характер"
          autoGrow
          minHeight={characterMinHeight ?? (isMobile ? 160 : 200)}
          voice={voice}
          disabled={disabled}
          style={{ fontSize: 14.5, lineHeight: 1.6 }} />
        {!value.character && (
          <div style={{
            position: 'absolute', top: 10, left: 13, right: 13, pointerEvents: 'none',
            fontSize: 14.5, lineHeight: 1.6, color: C.textMuted, fontFamily: FONT.sans,
            display: 'flex', flexDirection: 'column', gap: 10,
          }}>
            <span>Ты — …</span>
            <span style={{ opacity: 0.75 }}>Общаешься …</span>
            {inherited('character') && (
              <span style={{ opacity: 0.75 }}>{inheritedHint}</span>
            )}
          </div>
        )}
      </div>
      {characterFooter}

      {/* Слот «Тон»: пресеты как single-select — выбор пишет текст в редактируемое поле */}
      <div style={{ marginTop: 18, display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={slotHead}>
          <FieldLabel>Тон</FieldLabel>
          {status('tone')}
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          {TONE_PRESETS.map(p => {
            const active = value.tone === p.text;
            return (
              <button
                key={p.label}
                type="button"
                onClick={() => onChange({ tone: active ? '' : p.text })}
                title={p.text}
                disabled={disabled}
                style={{
                  ...presetChip,
                  ...(showSlotStatus ? touchTarget : null),
                  background: active ? C.accentLight : C.bgWhite,
                  borderColor: active ? C.accent : C.border,
                  color: active ? C.accent : C.textSecondary,
                }}
                onMouseEnter={e => { e.currentTarget.style.background = C.accentLight; e.currentTarget.style.borderColor = C.accent; }}
                onMouseLeave={e => {
                  e.currentTarget.style.background = active ? C.accentLight : C.bgWhite;
                  e.currentTarget.style.borderColor = active ? C.accent : C.border;
                }}
              >
                {p.label}
              </button>
            );
          })}
        </div>
        <TextField value={value.tone} onChange={v => onChange({ tone: v })}
          ariaLabel="Тон"
          placeholder={inheritedPlaceholder('tone', 'Например: тепло и на равных')}
          disabled={disabled} voice={voice} />
      </div>

      {/* Слоты «Всегда»/«Никогда»: textarea «строка = пункт» */}
      <div style={{ marginTop: 18, display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: 18 }}>
        {showSlotStatus ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={slotHead}><FieldLabel>Всегда</FieldLabel>{status('mustDo')}</div>
            <span style={slotHint}>Каждая строка — отдельное правило</span>
            <TextArea value={value.mustDo} onChange={v => onChange({ mustDo: v })} autoGrow minHeight={88}
              ariaLabel="Всегда"
              voice={voice} disabled={disabled}
              placeholder={inheritedPlaceholder('mustDo', 'Выноси вывод первым\nУточняй при неясности')} />
          </div>
        ) : (
          <Field label="Всегда" hint="Каждая строка — отдельное правило">
            <TextArea value={value.mustDo} onChange={v => onChange({ mustDo: v })} autoGrow minHeight={88}
              ariaLabel="Всегда"
              voice={voice} disabled={disabled}
              placeholder={inheritedPlaceholder('mustDo', 'Выноси вывод первым\nУточняй при неясности')} />
          </Field>
        )}
        {showSlotStatus ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={slotHead}><FieldLabel>Никогда</FieldLabel>{status('mustNot')}</div>
            <span style={slotHint}>Каждая строка — отдельное правило</span>
            <TextArea value={value.mustNot} onChange={v => onChange({ mustNot: v })} autoGrow minHeight={88}
              ariaLabel="Никогда"
              voice={voice} disabled={disabled}
              placeholder={inheritedPlaceholder('mustNot', 'Не отвечай наугад\nНе хвали из вежливости')} />
          </div>
        ) : (
          <Field label="Никогда" hint="Каждая строка — отдельное правило">
            <TextArea value={value.mustNot} onChange={v => onChange({ mustNot: v })} autoGrow minHeight={88}
              ariaLabel="Никогда"
              voice={voice} disabled={disabled}
              placeholder={inheritedPlaceholder('mustNot', 'Не отвечай наугад\nНе хвали из вежливости')} />
          </Field>
        )}
      </div>

      {/* Слот «Формат ответов» */}
      <div style={{ marginTop: 18 }}>
        {showSlotStatus ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={slotHead}><FieldLabel>Формат ответов</FieldLabel>{status('outputFormat')}</div>
            <span style={slotHint}>Структура и объём типового ответа</span>
            <TextArea value={value.outputFormat} onChange={v => onChange({ outputFormat: v })}
              ariaLabel="Формат ответов"
              autoGrow minHeight={56} voice={voice} disabled={disabled}
              placeholder={inheritedPlaceholder('outputFormat', 'Краткий вывод, затем аргументы; списки — только где они уместны')} />
          </div>
        ) : (
          <Field label="Формат ответов" hint="Структура и объём типового ответа">
            <TextArea value={value.outputFormat} onChange={v => onChange({ outputFormat: v })}
              ariaLabel="Формат ответов"
              autoGrow minHeight={56} voice={voice} disabled={disabled}
              placeholder={inheritedPlaceholder('outputFormat', 'Краткий вывод, затем аргументы; списки — только где они уместны')} />
          </Field>
        )}
      </div>

      {/* Слот «Примеры реплик»: до 3 образцов стиля */}
      <div style={{ marginTop: 18, display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={slotHead}>
          <FieldLabel>Примеры реплик</FieldLabel>
          {status('speechExamples')}
        </div>
        {value.speechExamples.map((example, i) => (
          <div key={i} style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <TextField
                value={example}
                onChange={v => onChange({
                  speechExamples: value.speechExamples.map((p, j) => (j === i ? v : p)),
                })}
                ariaLabel={`Пример реплики ${i + 1}`}
                placeholder={inheritedPlaceholder('speechExamples', 'Реплика от лица персоны')}
                voice={voice}
                disabled={disabled}
              />
            </div>
            <button
              type="button"
              onClick={() => onChange({
                speechExamples: value.speechExamples.filter((_, j) => j !== i),
              })}
              aria-label="Убрать пример"
              title="Убрать пример"
              disabled={disabled}
              style={showSlotStatus ? { ...exampleRemoveBtn, width: 40, height: 40 } : exampleRemoveBtn}
            >
              ×
            </button>
          </div>
        ))}
        {value.speechExamples.length < 3 && (
          <div>
            <button
              type="button"
              onClick={() => onChange({ speechExamples: [...value.speechExamples, ''] })}
              style={showSlotStatus ? { ...addExampleBtn, ...touchTarget } : addExampleBtn}
              disabled={disabled}
            >
              + пример
            </button>
          </div>
        )}
      </div>

      {/* Слот «Инструкция»: полный регламент роли. Показываем свёрнуто, если пусто —
          обычным персонам он не нужен, а у «тяжёлых» ролей (пантеон) приходит из шаблона */}
      <div style={{ marginTop: 18 }}>
        {/* Статус «не задано/свой» виден и у свёрнутого регламента: именно у него
            наследование/пустое состояние чаще всего и есть */}
        {showSlotStatus && !value.instructions.trim() && (
          <div style={{ ...slotHead, marginBottom: 8 }}>
            <FieldLabel>Инструкция</FieldLabel>{status('instructions')}
          </div>
        )}
        {value.instructions.trim() || instructionsOpen ? (
          showSlotStatus ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={slotHead}><FieldLabel>Инструкция</FieldLabel>{status('instructions')}</div>
              <TextArea value={value.instructions} onChange={v => onChange({ instructions: v })}
                ariaLabel="Инструкция (регламент роли)"
                autoGrow minHeight={120} maxHeight={360} voice={voice} disabled={disabled}
                placeholder={inheritedPlaceholder('instructions', 'Развёрнутый регламент: протоколы работы, критерии готовности, примеры…')} />
            </div>
          ) : (
            <Field label="Инструкция" hint="Полный регламент роли (markdown) — попадает в системный промпт после остальных уровней">
              <TextArea value={value.instructions} onChange={v => onChange({ instructions: v })}
                ariaLabel="Инструкция (регламент роли)"
                autoGrow minHeight={120} maxHeight={360} voice={voice} disabled={disabled}
                placeholder={inheritedPlaceholder('instructions', 'Развёрнутый регламент: протоколы работы, критерии готовности, примеры…')} />
            </Field>
          )
        ) : (
          <button type="button" onClick={() => setInstructionsOpen(true)}
            style={showSlotStatus ? { ...addExampleBtn, ...touchTarget } : addExampleBtn}
            disabled={disabled}>
            + инструкция (полный регламент роли)
          </button>
        )}
      </div>
    </>
  );
}
