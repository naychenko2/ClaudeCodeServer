// Шаг 3 «Характер»: контракт персоны — манера общения, правила, формат ответов,
// примеры реплик и регламент. Генерация и улучшение идут через бэкенд и работают
// до создания записи: сервер принимает имя/роль/описание как контекст.

import { useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { C, FONT, FS, R, SP } from '../../../../lib/design';
import { api } from '../../../../lib/api';
import { Button, Field, FieldLabel, TextArea, TextField } from '../../../../components/ui';
import { ICON_STROKE } from '../../../../components/ui/icons';
import type { PersonaContract } from '../../../../types';
import type { WizardDraftFields } from '../draft';
import { StepHead } from './StartStep';

const TONE_PRESETS: { label: string; text: string }[] = [
  { label: 'Дружелюбный', text: 'Общайся тепло и дружелюбно, на равных.' },
  { label: 'Деловой', text: 'Держи деловой, профессиональный тон. Формулируй чётко и по существу.' },
  { label: 'Краткий', text: 'Отвечай кратко и по делу, без воды.' },
  { label: 'Ментор', text: 'Выступай как наставник: объясняй причины, задавай наводящие вопросы, помогай разобраться.' },
  { label: 'С юмором', text: 'Добавляй лёгкий уместный юмор, но не в ущерб пользе ответа.' },
];

interface CharacterStepProps {
  fields: WizardDraftFields;
  isMobile: boolean;
  onPatch: (patch: Partial<WizardDraftFields>) => void;
}

export function CharacterStep({ fields, isMobile, onPatch }: CharacterStepProps) {
  const [aiAction, setAiAction] = useState<null | 'generate' | 'improve'>(null);
  const [aiError, setAiError] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const contractFilled = !!(
    fields.character.trim() || fields.tone.trim() || fields.mustDo.trim() || fields.mustNot.trim()
    || fields.outputFormat.trim() || fields.speechExamples.some(s => s.trim()) || fields.instructions.trim()
  );
  const wordCount = fields.character.trim() ? fields.character.trim().split(/\s+/).length : 0;

  function buildContract(): PersonaContract {
    return {
      character: fields.character.trim(),
      tone: fields.tone.trim(),
      mustDo: fields.mustDo.split('\n').map(l => l.trim()).filter(Boolean),
      mustNot: fields.mustNot.split('\n').map(l => l.trim()).filter(Boolean),
      outputFormat: fields.outputFormat.trim(),
      speechExamples: fields.speechExamples.map(s => s.trim()).filter(Boolean),
      instructions: fields.instructions.trim(),
    };
  }

  async function runAi(mode: 'generate' | 'improve') {
    if (aiAction) return;
    setAiAction(mode);
    setAiError(null);
    try {
      const { contract } = await api.personas.aiCharacter({
        name: fields.name.trim() || undefined,
        role: fields.role.trim() || undefined,
        description: fields.description.trim() || undefined,
        current: mode === 'improve' ? JSON.stringify(buildContract()) : undefined,
      });
      onPatch({
        character: contract.character ?? '',
        tone: contract.tone ?? '',
        mustDo: (contract.mustDo ?? []).join('\n'),
        mustNot: (contract.mustNot ?? []).join('\n'),
        outputFormat: contract.outputFormat ?? '',
        speechExamples: (contract.speechExamples ?? []).slice(0, 3),
      });
    } catch (e) {
      setAiError(e instanceof Error ? e.message : 'Не удалось получить характер');
    } finally {
      setAiAction(null);
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: SP.lg }}>
      <StepHead
        title="Характер"
        subtitle="Манера общения персоны — попадает в системный промпт каждого её хода."
      />

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: SP.sm, flexWrap: 'wrap' }}>
        <span style={{ fontFamily: FONT.sans, fontSize: FS.xs, color: C.textMuted, marginRight: 'auto' }}>
          {wordCount} {wordPlural(wordCount)}
        </span>
        <Button variant="ghostAccent" size="sm" loading={aiAction === 'generate'} disabled={!!aiAction} onClick={() => void runAi('generate')}>
          {aiAction === 'generate' ? 'Генерирую…' : '✨ Сгенерировать'}
        </Button>
        {contractFilled && (
          <Button variant="ghostAccent" size="sm" loading={aiAction === 'improve'} disabled={!!aiAction} onClick={() => void runAi('improve')}>
            {aiAction === 'improve' ? 'Улучшаю…' : '✨ Улучшить'}
          </Button>
        )}
      </div>

      <TextArea
        value={fields.character}
        onChange={character => onPatch({ character })}
        autoGrow
        minHeight={isMobile ? 140 : 180}
        placeholder={'Ты — …\nОбщаешься …'}
        voice
        isMobile={isMobile}
        style={{ fontSize: FS.md, lineHeight: 1.6 }}
      />
      {aiError && <span style={{ fontFamily: FONT.sans, fontSize: FS.sm, color: C.dangerText }}>{aiError}</span>}

      <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm }}>
        <FieldLabel>Тон</FieldLabel>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: SP.xs }}>
          {TONE_PRESETS.map(t => {
            const active = fields.tone === t.text;
            return (
              <button
                key={t.label}
                type="button"
                onClick={() => onPatch({ tone: active ? '' : t.text })}
                title={t.text}
                aria-pressed={active}
                style={{
                  background: active ? C.accentLight : C.bgWhite,
                  border: `1px solid ${active ? C.accent : C.border}`,
                  color: active ? C.accent : C.textSecondary,
                  borderRadius: R.pill, padding: `${SP.xxs}px ${SP.md - 1}px`, fontSize: FS.sm,
                  cursor: 'pointer', fontFamily: FONT.sans, whiteSpace: 'nowrap',
                }}
              >
                {t.label}
              </button>
            );
          })}
        </div>
        <TextField value={fields.tone} onChange={tone => onPatch({ tone })} placeholder="Например: тепло и на равных" voice isMobile={isMobile} />
      </div>

      <div>
        <button
          type="button"
          onClick={() => setAdvancedOpen(o => !o)}
          aria-expanded={advancedOpen}
          style={{
            display: 'flex', alignItems: 'center', gap: SP.xs, border: 'none', background: 'none',
            padding: `${SP.xxs}px 0`, cursor: 'pointer', fontFamily: FONT.sans, fontSize: FS.sm,
            color: C.textSecondary, fontWeight: 600, textAlign: 'left',
          }}
        >
          <ChevronRight size={13} strokeWidth={ICON_STROKE} style={{ transform: advancedOpen ? 'rotate(90deg)' : undefined, transition: 'transform 0.15s' }} />
          {advancedOpen ? 'Свернуть дополнительные поля' : 'Дополнительно — правила, формат ответов, примеры реплик, регламент'}
        </button>
        {advancedOpen && (
          <div style={{ marginTop: SP.lg, display: 'flex', flexDirection: 'column', gap: SP.lg }}>
            <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: SP.lg }}>
              <Field label="Всегда" hint="Каждая строка — отдельное правило">
                <TextArea value={fields.mustDo} onChange={mustDo => onPatch({ mustDo })} autoGrow minHeight={80} placeholder={'Выноси вывод первым\nУточняй при неясности'} voice isMobile={isMobile} />
              </Field>
              <Field label="Никогда" hint="Каждая строка — отдельное правило">
                <TextArea value={fields.mustNot} onChange={mustNot => onPatch({ mustNot })} autoGrow minHeight={80} placeholder={'Не отвечай наугад\nНе хвали из вежливости'} voice isMobile={isMobile} />
              </Field>
            </div>
            <Field label="Формат ответов" hint="Структура и объём типового ответа">
              <TextArea value={fields.outputFormat} onChange={outputFormat => onPatch({ outputFormat })} autoGrow minHeight={56} placeholder="Краткий вывод, затем аргументы" voice isMobile={isMobile} />
            </Field>
            <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm }}>
              <FieldLabel>Примеры реплик</FieldLabel>
              {fields.speechExamples.map((ex, i) => (
                <div key={i} style={{ display: 'flex', gap: SP.sm, alignItems: 'center' }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <TextField
                      value={ex}
                      onChange={v => onPatch({ speechExamples: fields.speechExamples.map((prev, j) => j === i ? v : prev) })}
                      placeholder="Реплика от лица персоны"
                      voice
                      isMobile={isMobile}
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => onPatch({ speechExamples: fields.speechExamples.filter((_, j) => j !== i) })}
                    aria-label="Убрать пример"
                    style={{
                      flexShrink: 0, width: 28, height: 28, borderRadius: R.full, background: 'transparent',
                      border: `1px solid ${C.border}`, color: C.textMuted, cursor: 'pointer', fontSize: FS.md,
                      lineHeight: 1, fontFamily: FONT.sans, display: 'flex', alignItems: 'center', justifyContent: 'center',
                    }}
                  >
                    ×
                  </button>
                </div>
              ))}
              {fields.speechExamples.length < 3 && (
                <div>
                  <button
                    type="button"
                    onClick={() => onPatch({ speechExamples: [...fields.speechExamples, ''] })}
                    style={{ background: 'transparent', border: 'none', color: C.accent, cursor: 'pointer', fontSize: FS.base, fontWeight: 600, fontFamily: FONT.sans, padding: 0 }}
                  >
                    + пример
                  </button>
                </div>
              )}
            </div>
            <Field label="Инструкция" hint="Полный регламент роли (markdown) — для «тяжёлых» ролей">
              <TextArea
                value={fields.instructions}
                onChange={instructions => onPatch({ instructions })}
                autoGrow
                minHeight={100}
                maxHeight={320}
                voice
                isMobile={isMobile}
                placeholder="Развёрнутый регламент: протоколы работы, критерии готовности, примеры…"
              />
            </Field>
          </div>
        )}
      </div>
    </div>
  );
}

function wordPlural(n: number): string {
  const mod10 = n % 10, mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return 'слово';
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return 'слова';
  return 'слов';
}
