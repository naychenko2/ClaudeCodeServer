// Полоса шагов (В2, screens-onboarding.md решение 2): отрезок 4 px на шаг,
// пройденные и текущий — C.accent, текущий подписан FS.xxs жирным и несёт
// aria-current="step" (макет onboarding.html, .steps). Примитив намеренно
// презентационный: состав шагов и номер текущего приходят пропсами — знакомство
// (личное и проектное) и другие мастера собирают ленту сами.
import type { CSSProperties } from 'react';
import { C, FS, R, SP } from '../../lib/design';

export interface StepsProps {
  // Названия шагов по порядку: личное знакомство — «О вас · Имя и характер · Готово»
  steps: readonly string[];
  // Индекс текущего шага (0-база); за пределами списка прижимается к краям
  current: number;
  // Подпись для скринридеров; по умолчанию «Шаги: N из M»
  ariaLabel?: string;
  style?: CSSProperties;
}

export function Steps({ steps, current, ariaLabel, style }: StepsProps) {
  if (steps.length === 0) return null;
  const cur = Math.min(Math.max(current, 0), steps.length - 1);
  return (
    <ol
      aria-label={ariaLabel ?? `Шаги: ${Math.min(cur + 1, steps.length)} из ${steps.length}`}
      style={{
        display: 'flex', gap: SP.xs, margin: 0,
        padding: `${SP.sm}px ${SP.lg}px`,
        background: C.bgCard, borderBottom: `1px solid ${C.borderLight}`,
        flexShrink: 0, minWidth: 0, listStyle: 'none', ...style,
      }}
    >
      {steps.map((label, i) => {
        const done = i < cur;
        const isCurrent = i === cur;
        return (
          <li
            key={label}
            aria-current={isCurrent ? 'step' : undefined}
            style={{
              flex: '1 1 0', minWidth: 0,
              display: 'flex', flexDirection: 'column', gap: SP.xs,
              fontSize: FS.xxs,
              color: isCurrent ? C.textHeading : C.textMuted,
              fontWeight: isCurrent ? 600 : 400,
            }}
          >
            <i style={{
              display: 'block', height: 4, borderRadius: R.max,
              background: (done || isCurrent) ? C.accent : C.progressTrack,
            }} />
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>
          </li>
        );
      })}
    </ol>
  );
}