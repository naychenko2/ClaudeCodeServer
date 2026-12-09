// Чип строки контекста хода (ADR-023): общий корпус для чипов ветки, объекта, «Чем», референсов и «Формата».
// Вынесен из ContextRowView, чтобы чип «Формат» (components/generation/format) не тянул строку циклом импорта.
import { createContext, useContext, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { C, FONT, FS, R, SP } from '../../lib/design';

export const CHIP_H = 22;

// Тап-цель 40×40 (хвост QA-5, карточка 849bcfe3): визуальный чип высотой 28 — малая цель
// для пальца (порог ui_probe — 40). Зона нажатия расширена внешним слоем: box наружного
// span — 40 по высоте с отрицательным margin, footprint в ряду прежний (28), а визуальный
// облик чипа (рамка, фон, кегль) несёт внутренний слой высотой chipH. По горизонтали —
// 3 px padding с margin −3: footprint прежний, зона шире на 6 (git-чип 34 — зона дотягивает
// до 40). Неинтерактивные чипы (без onClick) не расширяются: они не тап-цели.
const TAP_MIN = 40;
const TAP_PAD_X = 3;

// Чипы внутри губы плоские: рамку держит сама губа, вторая рамка у каждого чипа — «рамка в рамке».
// Остаются только рамки-сигналы: пунктир серого референса и цвет borderColor
export const FlatChips = createContext(false);
// Высота чипа: на телефоне крупнее — это тач-цель под палец
export const ChipHeight = createContext(CHIP_H);
// Телефон, строки «Где» и «С чем»: чип ужимается по ширине строки (имя — многоточием), а не уезжает за край
export const ShrinkChips = createContext(false);

const act = (fn: () => void) => (e: KeyboardEvent) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fn(); }
};

export function RowChip({ kind, max, title, ariaLabel, onClick, borderColor, dim, dashed, mono, warn, children }: {
  kind: string;
  max: number;
  title?: string;
  // Доступное имя (R-Ш10): когда содержимое чипа его не несёт (имя срезано или не показывается),
  // вызывающий задаёт его явно; title — отдельная подсказка, она остаётся сама по себе
  ariaLabel?: string;
  onClick?: (e: { currentTarget: HTMLElement }) => void;
  borderColor?: string;
  dim?: boolean;
  dashed?: boolean;
  mono?: boolean;
  // Предупреждение: жёлтая плашка (округлённый размер, сцена не в формате фильма)
  warn?: boolean;
  children: ReactNode;
}) {
  const flat = useContext(FlatChips);
  const chipH = useContext(ChipHeight);
  const shrink = useContext(ShrinkChips);
  const framed = !flat || dashed || borderColor != null || warn;
  // Визуальный облик чипа: рамка, фон, кегль. В тап-слое это внутренний span, иначе — сам чип
  const visual: CSSProperties = {
    display: 'inline-flex', alignItems: 'center', gap: SP.xs + 1, boxSizing: 'border-box',
    height: chipH, maxWidth: '100%', minWidth: 0,
    padding: `0 ${SP.sm - 1}px`, borderRadius: R.md,
    border: framed ? `1px ${dashed ? 'dashed' : 'solid'} ${warn ? 'transparent' : borderColor ?? C.border}` : '1px solid transparent',
    background: warn ? C.warningBg : (flat ? 'transparent' : C.bgCard),
    color: warn ? C.warningText : C.textSecondary, fontSize: FS.sm, fontFamily: mono ? FONT.mono : FONT.sans, whiteSpace: 'nowrap',
    cursor: onClick ? 'pointer' : 'default', opacity: dim ? 0.55 : 1,
  };
  const interactive = {
    title,
    ...(ariaLabel != null ? { 'aria-label': ariaLabel } : null),
    role: onClick ? 'button' : undefined,
    tabIndex: onClick ? 0 : undefined,
    onClick: onClick ? (e: { currentTarget: HTMLElement }) => onClick(e) : undefined,
    onKeyDown: onClick ? (e: KeyboardEvent) => act(() => onClick({ currentTarget: e.currentTarget as HTMLElement }))(e) : undefined,
  };
  // Интерактивный чип ниже 40 — тап-слой: box 40×≥40 с отрицательным margin (footprint
  // в ряду прежний), визуал — внутри. Неинтерактивный — прежний одиночный span
  if (onClick && chipH < TAP_MIN) {
    const tapY = (TAP_MIN - chipH) / 2;
    return (
      <span
        data-chip={kind}
        {...(dashed ? { 'data-gray': '' } : null)}
        {...interactive}
        style={{
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center', boxSizing: 'border-box',
          height: TAP_MIN, minWidth: TAP_MIN,
          padding: `0 ${TAP_PAD_X}px`, margin: `-${tapY}px -${TAP_PAD_X}px`,
          flexShrink: shrink ? 1 : 0,
          maxWidth: shrink ? `min(${max + 2 * TAP_PAD_X}px, 100%)` : max + 2 * TAP_PAD_X,
        }}
      >
        <span style={visual}>{children}</span>
      </span>
    );
  }
  return (
    <span
      data-chip={kind}
      {...(dashed ? { 'data-gray': '' } : null)}
      {...interactive}
      style={{
        display: 'inline-flex', alignItems: 'center', gap: SP.xs + 1, flexShrink: shrink ? 1 : 0, boxSizing: 'border-box',
        ...visual,
        maxWidth: shrink ? `min(${max}px, 100%)` : max,
      }}
    >
      {children}
    </span>
  );
}

export const ellipsis = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 } as const;
