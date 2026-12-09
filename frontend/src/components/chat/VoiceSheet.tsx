// Ч7 (фича b1bbcf43, screens-composer.md «Голос»): шторка «Голос» — вход в голосовые
// настройки чата с телефона. Пункт «Голос» в шторке «+» (раздел «Ход») открывает её:
// голосовой режим ответа (существующее поле сессии voiceMode), голос озвучки (стиль —
// выводится из устройства, не настраивается: lib/voiceStyle.ts) и вход в «Разговор без
// рук» — отдельный экран (решение Андрея).
import { AudioLines, ChevronRight, Mic } from 'lucide-react';
import { C, FONT, FS, SP } from '../../lib/design';
import { MobileSheet } from '../ui/MobileSheet';
import { Toggle } from '../ui/Toggle';
import { ICON_SIZE, ICON_STROKE } from '../ui/icons';

// Строка шторки: цель ≥40 (мин-высота 48), значок 16 слева, подпись — стиль раздела
// «Ход» шторки «+» (ComposerPlusSheet.rowStyle), чтобы голос не выпадал из языка
const rowStyle: React.CSSProperties = {
  width: '100%', minHeight: 48, display: 'flex', alignItems: 'center', gap: SP.md,
  padding: `0 ${SP.lg}px`, border: 'none', background: 'transparent',
  cursor: 'pointer', textAlign: 'left', fontFamily: FONT.sans, boxSizing: 'border-box',
  color: C.textHeading, fontSize: FS.base,
};

const rowIcon: React.CSSProperties = { flexShrink: 0, color: C.textSecondary };
const rowLabel: React.CSSProperties = { flex: 1, minWidth: 0 };

const groupTitle: React.CSSProperties = {
  fontFamily: FONT.mono, fontSize: 10.5, textTransform: 'uppercase', letterSpacing: 0.6,
  color: C.textMuted, padding: `10px ${SP.lg}px 4px`,
};

export interface VoiceSheetProps {
  voiceMode: boolean;
  // PUT голосового режима чата: тот же обработчик, что у кнопки разговора (ChatPanel)
  onToggleVoiceMode: (next: boolean) => void | Promise<void>;
  // «Голос» — настройка только владельца проекта: участнику тумблер выключен с причиной
  voiceDeniedReason?: string | null;
  // Голос озвучки: стиль выводится из устройства (телефон — короткий пересказ),
  // подпись показывает, что именно прозвучит; выбора здесь нет намеренно
  voiceStyleLabel: string;
  // Вход в «Разговор без рук»: экран закрывает шторку и открывает поверх чата
  onOpenHandsFree: () => void;
  onClose: () => void;
}

export function VoiceSheet({
  voiceMode, onToggleVoiceMode, voiceDeniedReason, voiceStyleLabel,
  onOpenHandsFree, onClose,
}: VoiceSheetProps) {
  return (
    <MobileSheet title="Голос" onClose={onClose} ariaLabel="Голос" defaultHeight="half">
      <div style={{ paddingBottom: SP.sm }}>
        <div style={groupTitle}>Ответ голосом</div>
        {/* Голосовой режим ответа: существующее поле сессии (voiceMode). Включён —
            ответы озвучиваются; петля разговора включается отдельно, из экрана */}
        <div style={rowStyle} role="switch" aria-checked={voiceMode} aria-disabled={!!voiceDeniedReason}
          title={voiceDeniedReason ?? undefined}>
          <Mic size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={rowIcon} />
          <span style={rowLabel}>
            Голосовой режим ответа
            {voiceDeniedReason && (
              <span style={{ display: 'block', fontSize: FS.sm, color: C.textMuted, marginTop: 2 }}>
                {voiceDeniedReason}
              </span>
            )}
          </span>
          <Toggle
            checked={voiceMode}
            onChange={next => { if (!voiceDeniedReason) void Promise.resolve(onToggleVoiceMode(next)).catch(() => {}); }}
            disabled={!!voiceDeniedReason}
            ariaLabel="Голосовой режим ответа"
            isMobile
          />
        </div>
        {/* Голос озвучки: стиль не настраивается — выводится из ширины экрана
            (lib/voiceStyle.ts). Строка-пояснение, не тумблер: выбирать нечего */}
        <div style={rowStyle}>
          <AudioLines size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={rowIcon} />
          <span style={rowLabel}>
            Голос озвучки
            <span style={{ display: 'block', fontSize: FS.sm, color: C.textMuted, marginTop: 2 }}>
              {voiceStyleLabel} · следует за устройством
            </span>
          </span>
        </div>
      </div>
      <div style={{ paddingBottom: SP.sm }}>
        <div style={groupTitle}>Разговор</div>
        {/* Вход в «Разговор без рук»: отдельный экран без таббара (решение Андрея) */}
        <button type="button" data-voice-handsfree onClick={onOpenHandsFree} style={rowStyle}>
          <AudioLines size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={rowIcon} />
          <span style={rowLabel}>
            Разговор без рук
            <span style={{ display: 'block', fontSize: FS.sm, color: C.textMuted, marginTop: 2 }}>
              Говорите — я отвечаю вслух, руки свободны
            </span>
          </span>
          <ChevronRight size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={{ flexShrink: 0, color: C.textMuted }} />
        </button>
      </div>
    </MobileSheet>
  );
}