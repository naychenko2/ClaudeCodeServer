// Плашка «Вернуться в чат» (K5, мобильная итерация 2): живёт внизу полноэкранного
// экрана, открытого из чата (файл, документ, задача, редактор), и возвращает туда же —
// к тому же ответу и тому же черновику. Показ только при живом билете возврата:
// «без чата нет ложного возврата» (спека 3f5980bb). Билет не несёт текста —
// плашка не может показать чужой черновик: подпись общая, тап не несёт данных.
//
// Тап-цель ≥ 40px (docs/design/guidelines.md: «Кнопки в плашке на таче — 40px»,
// порог ui_probe — 40). Навигация и погашение билета — не здесь: хозяин экрана
// закрывается по колбэку onReturn, а билет однократно гасит useChatScroll уже
// после восстановления позиции («открытие и возврат по колбэкам», без событий).
import type { CSSProperties } from 'react';
import { CornerLeftUp } from 'lucide-react';
import { C, FONT, FS, R, SP, SHADOW } from '../../lib/design';
import { ICON_PROPS, ICON_SIZE } from '../ui/icons';
import { findReturnTicket } from '../../lib/chatReturn';
import { getDraft } from '../../lib/drafts';

// Минимум тач-цели — 40px (гайдлайн «тач-цели не меньше 40px»)
const TAP_MIN = 40;

export function ReturnToChatChip({ sessionId, onReturn }: {
  sessionId: string;
  // Колбэк хозяина: закрыть экран и вернуться в чат. Позицию там восстановит
  // useChatScroll по билету — плашка её не считает и не гасит
  onReturn: () => void;
}) {
  // Без билета плашки нет вовсе: «не показывать без билета»
  const ticket = findReturnTicket(sessionId);
  if (ticket == null) return null;
  // Подпись различает «есть недописанная реплика» и «просто вернуться». Текст
  // черновика НИКОГДА не попадает в разметку — только факт его наличия
  const hasDraft = getDraft(sessionId).length > 0;
  const label = hasDraft ? 'К недописанной реплике' : 'Вернуться в чат';
  const style: CSSProperties = {
    display: 'inline-flex', alignItems: 'center', gap: SP.sm,
    boxSizing: 'border-box', minHeight: TAP_MIN,
    padding: `${SP.sm}px ${SP.lg}px`,
    background: C.bgPanel, color: C.textPrimary,
    border: `1px solid ${C.border}`, borderRadius: R.xl,
    boxShadow: SHADOW.island,
    fontFamily: FONT.sans, fontSize: FS.base, fontWeight: 600,
    cursor: 'pointer',
  };
  return (
    <button type="button" data-testid="return-to-chat-chip" onClick={onReturn}
      aria-label={label} style={style}>
      <CornerLeftUp {...ICON_PROPS} size={ICON_SIZE.md} aria-hidden />
      {label}
    </button>
  );
}