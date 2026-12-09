// Панель разметки редактора заметки (макет hub.html#note, ряд «kbar»): кнопки 40
// над клавиатурой — H, список, чек-лист, ссылка, диктовка. На мобиле заменяет
// десктопный тулбар NoteEditor: палец диктует разметку, не поднимая клавиатуру.
//
// Вставка — в позицию курсора (selection.main.from): кнопка не двигает каретку,
// текст остаётся под пальцем. Диктовка — не вставка: её wiring живёт в NoteEditor
// (useVoiceInput), панели достаточно колбэка.
import { Heading, Link2, List, ListTodo, Mic } from 'lucide-react';
import type { ReactNode } from 'react';
import { C, R, TB } from 'aihome_shell/kit';

export type MarkupActionId = 'heading' | 'list' | 'checklist' | 'link' | 'dictation';

// Минимальный срез EditorView, который читает панель: позиция курсора и dispatch.
// Настоящий EditorView структурно совместим; тесты передают заглушку.
export interface MarkupView {
  state: {
    selection: { main: { from: number; to: number } };
    doc: { length: number };
  };
  dispatch(spec: MarkupDispatch): void;
  focus(): void;
}

export interface MarkupDispatch {
  changes: { from: number; insert: string };
  selection?: { anchor: number; head: number };
}

// Что вставит кнопка в позицию курсора. Чистая функция: тест проверяет её через
// клик по кнопке, мутация «вставка в конец» (from = doc.length) краснит тест.
export function markupInsertion(
  action: MarkupActionId,
  from: number,
): MarkupDispatch | null {
  switch (action) {
    case 'heading': return { changes: { from, insert: '### ' } };
    case 'list': return { changes: { from, insert: '- ' } };
    case 'checklist': return { changes: { from, insert: '- [ ] ' } };
    // Ссылка на заметку: пара скобок сразу, каретка — между ними
    case 'link': return { changes: { from, insert: '[[]]' }, selection: { anchor: from + 2, head: from + 2 } };
    // Диктовка текст не вставляет — её слушает вызывающий
    case 'dictation': return null;
  }
}

// Применить действие панели к редактору: вставка в курсор + возврат фокуса
// (иначе клавиатура закроется, а каретка — потеряется).
export function applyMarkup(view: MarkupView, action: MarkupActionId): void {
  const spec = markupInsertion(action, view.state.selection.main.from);
  if (!spec) return;
  view.dispatch(spec);
  view.focus();
}

const ICON = 18;

const btnStyle: React.CSSProperties = {
  width: TB.iconHitMobile, height: TB.iconHitMobile, flexShrink: 0,
  display: 'flex', alignItems: 'center', justifyContent: 'center',
  border: 'none', borderRadius: R.md, background: 'transparent',
  color: C.textSecondary, cursor: 'pointer', padding: 0,
};

interface BarButton {
  id: MarkupActionId;
  title: string;
  icon: ReactNode;
}

const BUTTONS: BarButton[] = [
  { id: 'heading', title: 'Заголовок', icon: <Heading size={ICON} strokeWidth={2} /> },
  { id: 'list', title: 'Список', icon: <List size={ICON} strokeWidth={2} /> },
  { id: 'checklist', title: 'Чек-лист', icon: <ListTodo size={ICON} strokeWidth={2} /> },
  { id: 'link', title: 'Вставить ссылку на заметку', icon: <Link2 size={ICON} strokeWidth={2} /> },
];

// Ряд кнопок 40 над клавиатурой. getView — геттер, а не снимок: view создаётся
// эффектом монтирования редактора, на первом рендере его ещё нет.
export function NoteMarkupBar({ getView, onDictation, listening }: {
  getView: () => MarkupView | null;
  onDictation?: () => void;
  // Идёт запись диктовки — кнопка-микрофон подсвечена и работает стопом
  listening?: boolean;
}) {
  return (
    <div
      role="toolbar"
      aria-label="Разметка"
      style={{
        display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0,
        padding: '4px 8px', paddingBottom: 'calc(4px + env(safe-area-inset-bottom))',
        borderTop: `1px solid ${C.borderLight}`, background: C.bgPanel,
      }}
    >
      {BUTTONS.map(b => (
        <button
          key={b.id}
          type="button"
          data-testid={`markup-${b.id}`}
          title={b.title}
          aria-label={b.title}
          // mousedown, не click: preventDefault сохраняет выделение и каретку
          // редактора под пальцем (тот же приём, что у тулбара NoteEditor)
          onMouseDown={e => { e.preventDefault(); const v = getView(); if (v) applyMarkup(v, b.id); }}
          style={btnStyle}
        >
          {b.icon}
        </button>
      ))}
      <span style={{ flex: 1 }} />
      <button
        type="button"
        data-testid="markup-dictation"
        title={listening ? 'Остановить диктовку' : 'Диктовать'}
        aria-label={listening ? 'Остановить диктовку' : 'Диктовать'}
        aria-pressed={!!listening}
        onMouseDown={e => { e.preventDefault(); onDictation?.(); }}
        style={{ ...btnStyle, color: listening ? C.accent : C.textSecondary }}
      >
        <Mic size={ICON} strokeWidth={2} />
      </button>
    </div>
  );
}

