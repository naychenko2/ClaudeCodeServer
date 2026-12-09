// Ч3 (фича b1bbcf43, шаг Ч3): шторка «+» «Добавить и ход» — вложения, фото и файл
// проекта в разделе «В сообщение», раздел «Ход»: тумблер цикла «до готово» и те же
// строки режимов ModeRows, что в шторке «Режим прав» (два входа — один блок выбора,
// подтверждение «Без ограничений» на обоих). Пункт «Генерация» (Ч6) и пункт «Голос»
// (Ч7) — в разделе «Ход»; «Голос» открывает шторку «Голос» (голосовой режим, голос
// озвучки, вход в «Разговор без рук»).
import { useRef } from 'react';
import { C, FONT, FS, SP } from '../../lib/design';
import { type Mode } from '../../lib/modes';
import { MobileSheet } from '../ui/MobileSheet';
import { ModeRows } from './PermissionModeSheet';
import { ICON_SIZE, ICON_STROKE } from '../ui/icons';
import { AudioLines, Check, ChevronRight, FolderOpen, Image as ImageIcon, Paperclip, RefreshCw, Sparkles } from 'lucide-react';

// Заголовок раздела шторки — стиль групп меню «＋» композера (plusGroupTitleStyle):
// моно, uppercase, приглушённый. Своего — файл не тянет приватное из Composer.tsx.
const groupTitle: React.CSSProperties = {
  fontFamily: FONT.mono, fontSize: 10.5, textTransform: 'uppercase', letterSpacing: 0.6,
  color: C.textMuted, padding: `10px ${SP.lg}px 4px`,
};

// Строка шторки: цель ≥40 (мин-высота 48 у действий, 56 не ставим — «+» открывается
// до половины, длинный список режимов едет скроллом), значок 16 слева, подпись.
const rowStyle: React.CSSProperties = {
  width: '100%', minHeight: 48, display: 'flex', alignItems: 'center', gap: SP.md,
  padding: `0 ${SP.lg}px`, border: 'none', background: 'transparent',
  cursor: 'pointer', textAlign: 'left', fontFamily: FONT.sans, boxSizing: 'border-box',
  color: C.textHeading, fontSize: FS.base,
};

const rowIcon: React.CSSProperties = { flexShrink: 0, color: C.textSecondary };

const rowLabel: React.CSSProperties = { flex: 1, minWidth: 0 };

export interface ComposerPlusSheetProps {
  // «Файл проекта» показывается только у чата в проекте
  projectId?: string | null;
  // Цикл «до готово»: активный тумблер подсвечен, «+» в ряду несёт точку-индикатор
  loopActive?: boolean;
  onToggleLoop?: () => void;
  // «Файл с телефона» — тот же onAttach, что и у десктопа (пикер устройства)
  onAttach: () => void;
  // «Фото или камера» — файлы устройства через скрытый input accept="image/*"
  onPickPhoto: (files: File[]) => void;
  // «Файл проекта» — пикер файлов проекта (AttachPicker) открывает вызывающий
  onPickProjectFile: () => void;
  // Строки режимов в разделе «Ход» — общий блок с шторкой «Режим прав»
  mode: Mode;
  modeLocked?: boolean;
  planAvailable?: boolean;
  onModePick: (m: Mode) => void;
  // Ч6: пункт «Генерация» — открывает шторку «Генерация» (GenerationSheet). Не задан —
  // пункта нет (вызывающий не умеет генерировать)
  onOpenGeneration?: () => void;
  // Ч7: пункт «Голос» — открывает шторку «Голос» (VoiceSheet). Не задан — пункта нет
  onOpenVoice?: () => void;
  onClose: () => void;
}

export function ComposerPlusSheet({
  projectId, loopActive, onToggleLoop, onAttach, onPickPhoto, onPickProjectFile,
  mode, modeLocked, planAvailable, onModePick, onOpenGeneration, onOpenVoice, onClose,
}: ComposerPlusSheetProps) {
  // Скрытый input «Фото или камера»: accept="image/*" + multiple — системный пикер
  // на телефоне предлагает и камеру, и галерею
  const photoInputRef = useRef<HTMLInputElement>(null);
  return (
    <MobileSheet title="Добавить" onClose={onClose} ariaLabel="Добавить" defaultHeight="half">
      {/* Раздел «В сообщение» */}
      <div style={{ paddingBottom: SP.sm }}>
        <div style={groupTitle}>В сообщение</div>
        {/* Фото или камера: строка-обёртка над скрытым input accept="image/*" */}
        <input
          ref={photoInputRef}
          type="file"
          accept="image/*"
          multiple
          data-plus-photo-input
          style={{ display: 'none' }}
          onChange={e => {
            const picked = Array.from(e.target.files ?? []);
            e.target.value = '';
            if (picked.length) onPickPhoto(picked);
          }}
        />
        <button type="button" data-plus-attach onClick={onAttach} style={rowStyle}>
          <Paperclip size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={rowIcon} />
          <span style={rowLabel}>Файл с телефона</span>
        </button>
        <button type="button" data-plus-photo onClick={() => photoInputRef.current?.click()} style={rowStyle}>
          <ImageIcon size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={rowIcon} />
          <span style={rowLabel}>Фото или камера</span>
        </button>
        {projectId && (
          <button type="button" data-plus-project-file onClick={onPickProjectFile} style={rowStyle}>
            <FolderOpen size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={rowIcon} />
            <span style={rowLabel}>Файл проекта</span>
          </button>
        )}
      </div>
      {/* Раздел «Ход»: генерация (Ч6), «Голос» (Ч7), цикл «до готово» + строки режимов
          (общий блок ModeRows) */}
      <div style={{ paddingBottom: SP.sm }}>
        <div style={groupTitle}>Ход</div>
        {onOpenGeneration && (
          <button type="button" data-plus-generation onClick={onOpenGeneration} style={rowStyle}>
            <Sparkles size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={rowIcon} />
            <span style={rowLabel}>Генерация</span>
          </button>
        )}
        {/* Ч7: «Голос» — шторка голосовых настроек чата (голосовой режим, голос озвучки,
            вход в «Разговор без рук»). Стрелка — пункт открывает следующую шторку */}
        {onOpenVoice && (
          <button type="button" data-plus-voice onClick={onOpenVoice} style={rowStyle}>
            <AudioLines size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={rowIcon} />
            <span style={rowLabel}>Голос</span>
            <ChevronRight size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={{ flexShrink: 0, color: C.textMuted }} />
          </button>
        )}
        {onToggleLoop && (
          <button
            type="button"
            data-plus-loop
            aria-pressed={!!loopActive}
            onClick={onToggleLoop}
            style={{ ...rowStyle, ...(loopActive ? { color: C.accent } : {}) }}
          >
            <RefreshCw size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={{ ...rowIcon, ...(loopActive ? { color: C.accent } : {}) }} />
            <span style={rowLabel}>Цикл «до готово»</span>
            {loopActive && <Check size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} color={C.accent} style={{ flexShrink: 0 }} />}
          </button>
        )}
        <ModeRows value={mode} onPick={onModePick} planAvailable={planAvailable} locked={modeLocked} />
      </div>
    </MobileSheet>
  );
}
