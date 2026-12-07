import { forwardRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { C, R, SHADOW, TB } from '../../lib/design';
import { useIsMobile } from '../../lib/breakpoints';

interface ToggleProps {
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  width?: number;
  height?: number;
  /** Делает тумблер фокусируемым с клавиатуры (Tab) и включает управление стрелками ←/→. */
  focusable?: boolean;
  /** Вызывается при нажатии Enter, когда тумблер в фокусе (например, отправка формы). */
  onEnter?: () => void;
  /** Доступное имя переключателя: без него скринридер читает безымянный «switch». */
  ariaLabel?: string;
  // Мобильная ветка каркаса Г: цель ≥40×40 (корень 56×40), дорожка 40×24 (спека
  // «дорожка 40×24»), сама цель прозрачна. width/height на мобиле игнорируются —
  // их диктует каркас. Не задан — тумблер решает сам через useIsMobile.
  isMobile?: boolean;
}

// === Переключатель-тумблер (on/off) ===
export const Toggle = forwardRef<HTMLDivElement, ToggleProps>(function Toggle(
  { checked, onChange, disabled, width = 42, height = 25, focusable, onEnter, ariaLabel, isMobile },
  ref,
) {
  const detected = useIsMobile();
  const mobile = isMobile ?? detected;
  const [focused, setFocused] = useState(false);

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    switch (e.key) {
      case 'ArrowRight':
      case 'ArrowUp':
        e.preventDefault();
        onChange(true);
        break;
      case 'ArrowLeft':
      case 'ArrowDown':
        e.preventDefault();
        onChange(false);
        break;
      case ' ': // Пробел — переключить (стандартное поведение switch)
        e.preventDefault();
        onChange(!checked);
        break;
      case 'Enter':
        e.preventDefault();
        if (onEnter) onEnter();
        else onChange(!checked);
        break;
    }
  };

  // Мобильная ветка: корень — прозрачная цель 56×40 (padding 8), дорожка 40×24
  // внутри; role=switch, фокус-кольцо и клавиатура живут на цели, как у Checkbox.
  if (mobile) {
    const pad = 8;
    const trackW = TB.iconHitMobile;   // 40 — дорожка по спеке «дорожка 40×24»
    const trackH = 24;
    const thumb = trackH - 3 * 2;      // бегунок — как десктопный height−2×3
    return (
      <div
        ref={ref}
        role="switch"
        aria-checked={checked}
        aria-label={ariaLabel}
        tabIndex={focusable && !disabled ? 0 : undefined}
        onClick={() => !disabled && onChange(!checked)}
        onKeyDown={focusable ? handleKeyDown : undefined}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        style={{
          width: trackW + pad * 2, height: trackH + pad * 2,
          padding: pad, boxSizing: 'border-box',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          background: 'transparent', borderRadius: R.max, flexShrink: 0,
          cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.7 : 1,
          outline: 'none',
          boxShadow: focusable && focused ? SHADOW.focus : undefined,
        }}
      >
        <div style={{
          width: trackW, height: trackH, borderRadius: trackH,
          background: checked ? C.accent : C.track,
          display: 'flex', alignItems: 'center', padding: 3, boxSizing: 'border-box',
          transition: 'background .2s', flexShrink: 0,
        }}>
          <div style={{
            width: thumb, height: thumb, borderRadius: '50%',
            background: C.bgWhite, boxShadow: SHADOW.thumb,
            marginLeft: checked ? trackW - 6 - thumb : 0,
            transition: 'margin .2s',
          }} />
        </div>
      </div>
    );
  }

  const pad = 3;
  const thumb = height - pad * 2;

  return (
    <div
      ref={ref}
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      tabIndex={focusable && !disabled ? 0 : undefined}
      onClick={() => !disabled && onChange(!checked)}
      onKeyDown={focusable ? handleKeyDown : undefined}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      style={{
        width, height, borderRadius: height, padding: pad,
        background: checked ? C.accent : C.track,
        display: 'flex', alignItems: 'center',
        transition: 'background .2s', flexShrink: 0,
        cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.7 : 1,
        outline: 'none',
        // Включённый тумблер залит accent: обычное ядро кольца — того же тона (1.00:1 в
        // тёмной теме — кольца не видно вовсе). На accent-фоне ядро — фон темы
        // (SHADOW.focusOnAccent), ореол остаётся accent: он за границей элемента.
        boxShadow: focusable && focused ? (checked ? SHADOW.focusOnAccent : SHADOW.focus) : undefined,
      }}
    >
      <div style={{
        width: thumb, height: thumb, borderRadius: '50%',
        background: C.bgWhite, boxShadow: SHADOW.thumb,
        marginLeft: checked ? width - thumb - pad * 2 : 0,
        transition: 'margin .2s',
      }} />
    </div>
  );
});
