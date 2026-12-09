import { useState, type ReactNode } from 'react';
import { Copy, Check, GitBranch, Volume2, ScrollText, RotateCcw } from 'lucide-react';
import { MobileSheet } from '../ui/MobileSheet';
import { C, FONT, FS, SP } from '../../lib/design';
import { useModelLabel } from '../../lib/models';
import { PromptSnapshotDialog } from '../../features/chat/PromptSnapshotDialog';
import { formatPostTimeFull } from '../../lib/postTime';

// Шторка «Ответ» (Ч2, screens-chat.md `msgmore`): редкие действия и мета уходят сюда,
// чтобы под ответом на телефоне оставались четыре цели по 40. Строки 48 — тач-размер
// каркаса Г; «ключ — значение» — модель, контекст и кэш хода.
interface AnswerMoreSheetProps {
  onClose: () => void;
  // Сырой markdown ответа — то, что кладётся в буфер по «копировать как markdown»
  text: string;
  model?: string;
  ts?: number;
  promptSnapshotId?: string;
  turnContextTokens?: number | null;
  turnCache?: { read: number; creation: number } | null;
  sessionId: string | null;
  projectId?: string | null;
  // Ветка от этого ответа (undefined — кнопки нет: нет фичи или нет якоря)
  onBranch?: () => Promise<unknown> | void;
  // Озвучка: переключатель «Озвучить/Остановить» — состояние держит вызывающий
  onSpeak?: () => void;
  speaking?: boolean;
  // Вклад слота «В заметку» (фича Notes) — рендерится, только если вклад есть
  saveNote?: ReactNode;
  // «Повторить последний запрос» — только когда кнопка была в строке действий (online)
  onRetry?: () => void;
}

// Строка шторки 48: иконка слева, подпись; нажатие — действие и тост/отметка на месте
function SheetRow({ icon, label, onClick, disabled, hint }: {
  icon: ReactNode; label: string; onClick?: () => void; disabled?: boolean; hint?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      data-answer-row={label}
      style={{
        display: 'flex', alignItems: 'center', gap: SP.md, width: '100%',
        minHeight: 48, padding: `0 ${SP.lg}px`, border: 'none', background: 'none',
        cursor: disabled ? 'default' : 'pointer', textAlign: 'left',
        fontFamily: FONT.sans, fontSize: FS.base, color: disabled ? C.textMuted : C.textHeading,
        opacity: disabled ? 0.6 : 1,
      }}
    >
      <span style={{ display: 'flex', color: C.textMuted, flexShrink: 0 }}>{icon}</span>
      <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>
      {hint && <span style={{ fontSize: FS.sm, color: C.textMuted, flexShrink: 0 }}>{hint}</span>}
    </button>
  );
}

// Строка «ключ — значение» мета-блока шторки
function MetaRow({ label, value }: { label: string; value: string }) {
  return (
    <div style={{
      display: 'flex', alignItems: 'baseline', gap: SP.md, padding: `0 ${SP.lg}px`,
      minHeight: 40, fontFamily: FONT.sans, fontSize: FS.base,
    }}>
      <span style={{ color: C.textMuted, flexShrink: 0 }}>{label}</span>
      <span style={{ flex: 1, minWidth: 0, color: C.textHeading, textAlign: 'right', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {value}
      </span>
    </div>
  );
}

export function AnswerMoreSheet({
  onClose, text, model, ts, promptSnapshotId, turnContextTokens, turnCache,
  sessionId, projectId, onBranch, onSpeak, speaking, saveNote, onRetry,
}: AnswerMoreSheetProps) {
  const modelLabel = useModelLabel(model);
  const [copied, setCopied] = useState(false);
  const [snapshotOpen, setSnapshotOpen] = useState(false);
  const canSnapshot = !!(promptSnapshotId && sessionId);
  const timeFull = formatPostTimeFull(ts);

  const copyMarkdown = () => {
    navigator.clipboard?.writeText(text)
      .then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); })
      .catch(() => {});
  };

  return (
    <MobileSheet onClose={onClose} defaultHeight="half" title="Ответ" ariaLabel="Действия с ответом">
      <div style={{ display: 'flex', flexDirection: 'column', paddingBottom: SP.md }}>
        <SheetRow
          icon={copied
            ? <Check size={18} color={C.success} strokeWidth={2.6} />
            : <Copy size={18} strokeWidth={2} />}
          label={copied ? 'Скопировано' : 'Копировать как markdown'}
          onClick={copyMarkdown}
        />
        {onBranch && (
          <SheetRow icon={<GitBranch size={18} strokeWidth={2} />} label="Ветка отсюда" onClick={() => { void onBranch(); onClose(); }} />
        )}
        {onSpeak && (
          <SheetRow
            icon={<Volume2 size={18} strokeWidth={2} />}
            label={speaking ? 'Остановить озвучку' : 'Озвучить'}
            onClick={onSpeak}
          />
        )}
        {canSnapshot && (
          <SheetRow icon={<ScrollText size={18} strokeWidth={2} />} label="Снимок промпта хода" onClick={() => setSnapshotOpen(true)} />
        )}
        {saveNote}
        {onRetry && (
          <SheetRow icon={<RotateCcw size={18} strokeWidth={2} />} label="Повторить последний запрос" onClick={() => { onRetry(); onClose(); }} />
        )}
        {/* Мета хода: модель, время, контекст и кэш — строки «ключ — значение» */}
        <div style={{
          marginTop: SP.sm, paddingTop: SP.sm, borderTop: `1px solid ${C.borderLight}`,
          display: 'flex', flexDirection: 'column',
        }}>
          {model && <MetaRow label="Модель" value={modelLabel} />}
          {timeFull && <MetaRow label="Время" value={timeFull} />}
          {typeof turnContextTokens === 'number' && turnContextTokens > 0 && (
            <MetaRow label="Контекст хода" value={`${turnContextTokens} токенов`} />
          )}
          {turnCache && (turnCache.read > 0 || turnCache.creation > 0) && (
            <MetaRow label="Кэш" value={`чтение ${turnCache.read} · запись ${turnCache.creation}`} />
          )}
        </div>
      </div>
      {snapshotOpen && sessionId && promptSnapshotId && (
        <PromptSnapshotDialog
          sessionId={sessionId}
          snapshotId={promptSnapshotId}
          projectId={projectId ?? null}
          contextTokens={turnContextTokens}
          turnCache={turnCache}
          onClose={() => setSnapshotOpen(false)}
        />
      )}
    </MobileSheet>
  );
}