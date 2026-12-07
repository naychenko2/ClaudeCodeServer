import type { CSSProperties } from 'react';
import { X } from 'lucide-react';
import { C, FONT, FS, R, SP, WAVE_BAR_DELAYS } from '../../lib/design';
import { TOUCH_CALLOUT_GUARD } from '../../lib/pointer';
import { ICON_SIZE, ICON_STROKE } from '../ui/icons';

// Ряд индикации записи голоса — [пульсирующая точка, mm:ss, «волна», ✕] — ровно тот,
// что композер рисует на месте своей textarea (Composer.inputArea). Карточки чата
// (уточняющий вопрос, доработка плана, ответ на эскалацию) прячут своё поле и ставят
// сюда этот ряд, поэтому он живёт одним компонентом: три копии разъехались бы.

// mm:ss с ведущим нулём — секундомер записи
export function fmtRecTime(s: number): string {
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

// Дорожка-«волна» (псевдо: SpeechRecognition не даёт амплитуду — анимируем полоски)
export function Waveform() {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 3, flex: 1, height: 22, overflow: 'hidden' }}>
      {WAVE_BAR_DELAYS.map((d, i) => (
        <span key={i} className="cc-wave-bar" style={{ height: 22, animationDelay: `${d}s` }} />
      ))}
    </div>
  );
}

// В композере рядом с ✕ (отменить) стоит ✓ (готово — вставить текст): там распознанное
// копится в буфере и до подтверждения в поле не попадает. Здесь пары нет ОСОЗНАННО:
// VoiceMicButton дописывает каждый распознанный кусок в поле сразу, «отменить» уже
// нечего — остаётся одно действие, «остановить». Вид кнопки при этом эталонный
// (cancelRecBtn композера), чтобы одно и то же действие выглядело одинаково.
//
// Ч7 (screens-composer.md «Голосовой ввод»): мобильный композер целиком становится
// строкой записи — во всю ширину, с таймером и парой «Отмена»/«Готово» по 48. Пара
// включается пропсами onCancel/onDone: одиночный ✕ (VoiceMicButton) и мобильная
// строка — один компонент, две раскладки, разъезжаться не могут.
export function VoiceRecordingRow({ seconds, onStop, onCancel, onDone, isMobile, style }: {
  seconds: number;
  onStop?: () => void;
  // Ч7: пара «Отмена»/«Готово» по 48 — задан ли onCancel, включается парный вид
  onCancel?: () => void;
  onDone?: () => void;
  isMobile?: boolean;
  // Место, куда ряд встаёт, бывает разным (блок формы, ячейка flex-строки) —
  // раскладку задаёт хозяин места, вид ряда остаётся его собственным
  style?: CSSProperties;
}) {
  const paired = !!onCancel || !!onDone;
  return (
    <div style={{
      display: 'flex', alignItems: 'center', gap: 10,
      minHeight: 44, padding: '8px 10px',
      borderRadius: R.md, border: `1px solid ${C.border}`,
      background: C.bgWhite,
      ...style,
    }}>
      <span style={{
        width: 9, height: 9, borderRadius: R.full,
        background: C.danger,
        animation: 'pulsedot 1s ease-in-out infinite',
        flexShrink: 0,
      }} />
      <span style={{
        fontSize: FS.base, color: C.dangerText, fontWeight: 600,
        fontFamily: FONT.mono, flexShrink: 0, minWidth: 34,
      }}>
        {fmtRecTime(seconds)}
      </span>
      <Waveform />
      {paired ? (
        <>
          {/* Ч7: «Отмена» — гасит движок и выбрасывает распознанное (stopMic(false)),
              «Готово» — подтверждает вставку в поле (stopMic(true)). Цели по 48:
              это единственные действия записи на телефоне, промах рядом стоит дорого */}
          <button
            type="button"
            onClick={onCancel}
            onContextMenu={(e) => e.preventDefault()}
            title="Отменить запись"
            style={{
              ...TOUCH_CALLOUT_GUARD,
              minHeight: 48, padding: `0 ${SP.md}px`,
              borderRadius: R.xl, border: `1px solid ${C.border}`,
              background: 'transparent', color: C.textSecondary,
              cursor: 'pointer', fontFamily: FONT.sans, fontSize: FS.base,
              flexShrink: 0,
            }}
          >
            Отмена
          </button>
          <button
            type="button"
            onClick={onDone}
            onContextMenu={(e) => e.preventDefault()}
            title="Готово — вставить текст в поле"
            style={{
              ...TOUCH_CALLOUT_GUARD,
              minHeight: 48, padding: `0 ${SP.md}px`,
              borderRadius: R.xl, border: 'none',
              background: C.success, color: C.onAccent,
              cursor: 'pointer', fontFamily: FONT.sans, fontSize: FS.base,
              flexShrink: 0,
            }}
          >
            Готово
          </button>
        </>
      ) : (
        <button
          type="button"
          onClick={onStop}
          onContextMenu={(e) => e.preventDefault()}
          title="Остановить запись"
          style={{
            ...TOUCH_CALLOUT_GUARD,
            width: isMobile ? 36 : 32, height: isMobile ? 36 : 32,
            borderRadius: R.pill, border: 'none',
            background: C.dangerBg, color: C.danger, cursor: 'pointer',
            display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
          }}
        >
          <X size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
        </button>
      )}
    </div>
  );
}
