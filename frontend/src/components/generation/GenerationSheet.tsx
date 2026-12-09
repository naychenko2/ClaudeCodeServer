// Ч6 (фича b1bbcf43, шаг Ч6): шторка «Генерация» на телефоне (screens-chat.md, genpanel).
// Вход — пункт «Генерация» в шторке «+» композера. Состав по макету: вид (картинка, звук,
// видео) сегментами, описание, внизу «Сгенерировать» 48. Цена на кнопке не показана:
// расчёт цены — quote-цепочка контекстной панели (ensureQuote), отдельного источника
// цены у шторки нет; запуск отдаётся вызывающему через onGenerate.
//
// Конкурентность (карточка Ч6): двойной тап «Сгенерировать» — один запуск, запуск тратит
// деньги. Замок — ref, а не state: два клика в одном батче state ещё не видят, а ref
// занят синхронно в первом же обработчике. Пока запуск в полёте, кнопка выключена.
import { useRef, useState } from 'react';
import { C, FONT, FS, R, SP } from '../../lib/design';
import { MobileSheet } from '../ui/MobileSheet';
import { SegmentedControl } from '../ui/Segmented';
import { Button } from '../ui/Button';

export type GenKind = 'image' | 'audio' | 'video';

// Порядок по макету: картинка, звук, видео
const KIND_OPTIONS: { value: GenKind; label: string }[] = [
  { value: 'image', label: 'Картинка' },
  { value: 'audio', label: 'Звук' },
  { value: 'video', label: 'Видео' },
];

export interface GenerationSheetProps {
  onClose: () => void;
  // Запуск вида с промптом: promise-прогресс держит замок до конца запуска
  onGenerate: (kind: GenKind, prompt: string) => Promise<void> | void;
  initialKind?: GenKind;
}

export function GenerationSheet({ onClose, onGenerate, initialKind = 'image' }: GenerationSheetProps) {
  const [kind, setKind] = useState<GenKind>(initialKind);
  const [prompt, setPrompt] = useState('');
  const [running, setRunning] = useState(false);
  // Замок от повторного запуска: синхронный, снимается в finally после промиса
  const lockRef = useRef(false);

  const text = prompt.trim();
  const canRun = text.length > 0 && !running;

  const handleGenerate = async () => {
    if (!text || lockRef.current) return;
    lockRef.current = true;
    setRunning(true);
    try {
      await onGenerate(kind, text);
    } finally {
      lockRef.current = false;
      setRunning(false);
    }
  };

  return (
    <MobileSheet
      title="Генерация"
      onClose={onClose}
      ariaLabel="Генерация"
      defaultHeight="full"
      footer={
        <Button
          size="lg"
          fullWidth
          disabled={!canRun}
          loading={running}
          dataTestId="gen-sheet-run"
          onClick={() => { void handleGenerate(); }}
        >
          {running ? 'Генерация…' : 'Сгенерировать'}
        </Button>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: SP.lg, padding: `4px ${SP.lg}px ${SP.lg}px` }}>
        {/* Вид: сегменты (макет genpanel — «вид сегментами») */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: SP.xs }}>
          <div style={{
            fontFamily: FONT.mono, fontSize: 10.5, textTransform: 'uppercase',
            letterSpacing: 0.6, color: C.textMuted,
          }}>Вид</div>
          <SegmentedControl
            value={kind}
            options={KIND_OPTIONS}
            onChange={v => { if (!running) setKind(v); }}
          />
        </div>
        {/* Описание: промпт запуска */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: SP.xs }}>
          <label htmlFor="gen-sheet-prompt" style={{
            fontFamily: FONT.mono, fontSize: 10.5, textTransform: 'uppercase',
            letterSpacing: 0.6, color: C.textMuted,
          }}>Описание</label>
          <textarea
            id="gen-sheet-prompt"
            value={prompt}
            onChange={e => setPrompt(e.target.value)}
            disabled={running}
            placeholder="Что сгенерировать…"
            rows={4}
            style={{
              width: '100%', boxSizing: 'border-box',
              minHeight: 96, resize: 'vertical',
              padding: `${SP.sm}px ${SP.md}px`,
              border: `1.5px solid ${C.border}`, borderRadius: R.md,
              background: C.bgMain, color: C.textPrimary,
              fontFamily: FONT.sans, fontSize: FS.base, lineHeight: 1.45,
              outline: 'none',
            }}
          />
        </div>
      </div>
    </MobileSheet>
  );
}