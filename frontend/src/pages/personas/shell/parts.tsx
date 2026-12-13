// Мелкие блоки студии: секция с заголовком, строка-ссылка и подпись.
// Цвета, размеры и радиусы — только токены дизайн-системы; контролы — нативные
// button с фокусом кита (не div-«кнопки»).
import type { CSSProperties, ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { C, FONT, FS, R, SP } from '../../../lib/design';
import { ICON_STROKE } from '../../../components/ui/icons';

export function Section({ title, action, children, style }: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
  style?: CSSProperties;
}) {
  return (
    <section style={{ padding: `${SP.lg}px 0`, borderTop: `1px solid ${C.border}`, ...style }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm, marginBottom: SP.md }}>
        <h3 style={{
          margin: 0, fontFamily: FONT.serif, fontSize: FS.lg, fontWeight: 600,
          color: C.textHeading, lineHeight: 1.3,
        }}>{title}</h3>
        {action && <div style={{ marginLeft: 'auto', display: 'flex', gap: SP.sm }}>{action}</div>}
      </div>
      {children}
    </section>
  );
}

export function Hint({ children, style }: { children: ReactNode; style?: CSSProperties }) {
  return (
    <p style={{
      margin: 0, fontFamily: FONT.sans, fontSize: FS.sm, color: C.textSecondary,
      lineHeight: 1.5, ...style,
    }}>{children}</p>
  );
}

// Строка-ссылка: иконка, заголовок и подпись «где это живёт». onOpen не задан —
// строка остаётся подписью без действия (не мёртвая кнопка: клик ничего не обещает).
export function LinkRow({ icon, title, hint, onOpen, ariaCurrent, disabled }: {
  icon: ReactNode;
  title: string;
  hint?: string;
  onOpen?: () => void;
  ariaCurrent?: boolean;
  disabled?: boolean;
}) {
  const clickable = !!onOpen && !disabled;
  return (
    <button
      type="button"
      onClick={clickable ? onOpen : undefined}
      disabled={!clickable}
      aria-current={ariaCurrent ? 'true' : undefined}
      style={{
        display: 'flex', alignItems: 'center', gap: SP.md, width: '100%',
        padding: `${SP.md}px ${SP.sm}px`, textAlign: 'left',
        background: 'transparent', border: 'none', borderRadius: R.lg,
        cursor: clickable ? 'pointer' : 'default', fontFamily: FONT.sans,
        color: C.textPrimary, opacity: clickable ? 1 : 0.85,
      }}
    >
      <span style={{
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        width: 32, height: 32, flexShrink: 0, borderRadius: R.full,
        background: C.bgWhite, color: C.textSecondary,
      }}>{icon}</span>
      <span style={{ minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column', gap: 2 }}>
        <b style={{ fontSize: FS.md, fontWeight: 600, color: C.textHeading }}>{title}</b>
        {hint && <small style={{ fontSize: FS.sm, color: C.textSecondary, lineHeight: 1.45 }}>{hint}</small>}
      </span>
      {clickable && <ChevronRight size={16} strokeWidth={ICON_STROKE} color={C.textSecondary} />}
    </button>
  );
}

