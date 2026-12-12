// Шаг 8 «Внешность»: цвет инициалов, генерация четырёх кандидатов, своё фото
// с кадрированием. Фото доступно, когда персона уже создана (к концу шага 2 она есть);
// до этого показываем инициалы из черновика.

import { useEffect, useRef, useState } from 'react';
import type { Persona } from '../../../../types';
import { C, FONT, FS, R, SP } from '../../../../lib/design';
import { api } from '../../../../lib/api';
import { bumpPersonas } from '../../../../lib/personas';
import { Button, FieldLabel, TextField } from '../../../../components/ui';
import { AGENT_COLORS, agentDotColor } from '../../../../components/AgentSelector';
import { PersonaAvatar } from '../../../../components/personas/PersonaAvatar';
import { ImageGenNote, isImageGenQueued } from '../../../../components/ImageGenNote';
import { AvatarCropDialog, type AvatarCropResult } from '../../../../features/personas/AvatarCropDialog';
import type { WizardDraftFields } from '../draft';
import { StepHead } from './StartStep';

interface AppearanceStepProps {
  fields: WizardDraftFields;
  persona: Persona | null;
  isMobile: boolean;
  onPatch: (patch: Partial<WizardDraftFields>) => void;
  /** Обновлённая запись после выбора/загрузки аватара. */
  onPersona: (persona: Persona) => void;
}

export function AppearanceStep({ fields, persona, isMobile, onPatch, onPersona }: AppearanceStepProps) {
  const [canGenerate, setCanGenerate] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [genError, setGenError] = useState<string | null>(null);
  const [genQueued, setGenQueued] = useState(false);
  const [candidates, setCandidates] = useState<string[]>([]);
  const [selecting, setSelecting] = useState<string | null>(null);
  const [cropState, setCropState] = useState<{ src: string; file: File } | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    let alive = true;
    api.personas.avatarCaps()
      .then(c => { if (alive) setCanGenerate(c.generate); })
      .catch(() => { if (alive) setCanGenerate(false); });
    return () => { alive = false; };
  }, []);

  // Превью до создания записи — из полей черновика
  const preview: Persona = persona ?? ({
    id: '', ownerId: '', handle: '', scope: 'global', memoryEnabled: fields.memoryEnabled,
    createdAt: '', updatedAt: '',
    name: fields.name.trim() || 'Персона',
    avatar: { kind: 'initials', color: fields.color },
  } as Persona);

  async function generateCandidates() {
    if (!persona || generating) return;
    setGenerating(true);
    setError(null);
    setGenError(null);
    setGenQueued(false);
    setCandidates([]);
    try {
      const { candidates: files } = await api.personas.generateAvatar(persona.id, { prompt: fields.avatarPrompt, count: 4 });
      setCandidates(files);
    } catch (e) {
      setGenQueued(isImageGenQueued(e));
      setGenError(e instanceof Error ? e.message : 'Не удалось сгенерировать аватар');
    } finally {
      setGenerating(false);
    }
  }

  async function chooseCandidate(file: string) {
    if (!persona || selecting) return;
    setSelecting(file);
    setError(null);
    try {
      const updated = await api.personas.selectAvatar(persona.id, file);
      onPersona(updated);
      bumpPersonas();
      setCandidates([]);
      onPatch({ avatarPrompt: '' });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось выбрать аватар');
    } finally {
      setSelecting(null);
    }
  }

  function onFileChosen(file: File | null) {
    if (!file) return;
    setCropState({ src: URL.createObjectURL(file), file });
  }

  async function applyCrop(result: AvatarCropResult) {
    if (!persona || !cropState) return;
    const updated = await api.personas.uploadAvatar(persona.id, cropState.file, result.blob, result.crop);
    onPersona(updated);
    bumpPersonas();
  }

  function closeCrop() {
    if (cropState) URL.revokeObjectURL(cropState.src);
    setCropState(null);
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: SP.lg }}>
      <StepHead
        title="Внешность"
        subtitle={persona ? 'Цвет инициалов и фото персоны.' : 'Цвет инициалов — фото станет доступно после сохранения.'}
      />

      <div style={{ display: 'flex', gap: SP.lg, alignItems: 'center', flexWrap: 'wrap' }}>
        <PersonaAvatar persona={preview} size={64} />
        <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm }}>
          <FieldLabel>Цвет инициалов</FieldLabel>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: SP.sm, maxWidth: 260 }}>
            {Object.keys(AGENT_COLORS).map(key => {
              const active = key === fields.color;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => onPatch({ color: key })}
                  aria-label={key}
                  aria-pressed={active}
                  style={{
                    width: 28, height: 28, borderRadius: R.full, cursor: 'pointer', background: agentDotColor(key),
                    border: active ? `2px solid ${C.textHeading}` : '2px solid transparent',
                    outline: active ? `2px solid ${C.bgMain}` : 'none', outlineOffset: -4,
                  }}
                />
              );
            })}
          </div>
        </div>
      </div>

      {persona && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm, borderTop: `1px solid ${C.borderLight}`, paddingTop: SP.lg }}>
          <FieldLabel>Фото-аватар</FieldLabel>
          {!canGenerate && <ImageGenNote kind="avatar" disabled />}
          {canGenerate && (
            <>
              <TextField
                value={fields.avatarPrompt}
                onChange={avatarPrompt => onPatch({ avatarPrompt })}
                placeholder="Опишите внешность (необязательно): рыжий кот в очках"
                voice
                isMobile={isMobile}
              />
              <div style={{ display: 'flex', gap: SP.sm, flexWrap: 'wrap' }}>
                <Button variant="ghostAccent" size="sm" loading={generating} disabled={generating} onClick={() => void generateCandidates()}>
                  {generating ? 'Генерирую 4 варианта…' : '✨ Сгенерировать 4 варианта'}
                </Button>
                <Button variant="ghost" size="sm" onClick={() => fileRef.current?.click()}>Загрузить своё фото…</Button>
                <input
                  ref={fileRef}
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  style={{ display: 'none' }}
                  onChange={e => { onFileChosen(e.target.files?.[0] ?? null); e.target.value = ''; }}
                />
              </div>
              <ImageGenNote
                kind="avatar"
                status={generating ? 'running' : genError ? 'error' : 'idle'}
                error={genError}
                queued={genQueued}
                onRetry={() => void generateCandidates()}
              />
              {candidates.length > 0 && !generating && (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: SP.md, maxWidth: 280 }}>
                  {candidates.map(file => {
                    const itemBusy = selecting === file;
                    return (
                      <button
                        key={file}
                        type="button"
                        onClick={() => void chooseCandidate(file)}
                        disabled={!!selecting}
                        title="Выбрать этот аватар"
                        style={{
                          position: 'relative', padding: 0, border: `2px solid ${C.border}`, background: C.bgWhite,
                          borderRadius: R.full, cursor: selecting ? 'default' : 'pointer', aspectRatio: '1 / 1',
                          overflow: 'hidden', opacity: selecting && !itemBusy ? 0.5 : 1,
                        }}
                      >
                        <img src={api.personas.avatarCandidateUrl(persona.id, file)} alt="Вариант аватара" style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
                        {itemBusy && (
                          <span style={{
                            position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center',
                            background: C.overlay, color: C.onDark, fontFamily: FONT.sans, fontSize: FS.xs,
                          }}>
                            Применяю…
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
              {error && <span style={{ fontFamily: FONT.sans, fontSize: FS.sm, color: C.dangerText }}>{error}</span>}
            </>
          )}
        </div>
      )}

      {cropState && (
        <AvatarCropDialog src={cropState.src} title="Кадрирование аватара" onApply={applyCrop} onClose={closeCrop} />
      )}
    </div>
  );
}
