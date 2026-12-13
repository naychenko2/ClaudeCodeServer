// Усилие в ячейке тира (макет docs/mockups/tier-effort-cell-v1.html): компактный
// выбор уровня --effort рядом с моделью. Один контрол на все места — ячейка
// специальности и ячейка персоны.
//
// Триггер — Button ghostFilled с габаритом поля: 32 px на десктопе, 44
// (FIELD.heightMobile) на мобиле. Внутри: иконка Gauge, капс «Усилие», значение,
// ChevronDown. Меню — Menu + MenuItem; на мобиле Menu isMobile открывает шторку
// MobileSheet, не выпадашку под триггером.
// Состояния: пусто — пунктир C.dashed и подпись inheritedLabel («Средний · спец.»
// или «По умолчанию»); своё — сплошная C.border, значение C.textHeading 600;
// наведение — рамка C.accentSoft; фокус — C.accent + SHADOW.focus; выключено —
// opacity .5 и disabled.
import { useState } from 'react';
import { Check, ChevronDown, Gauge } from 'lucide-react';
import { C, FIELD, FONT, FS, R, SHADOW } from '../../lib/design';
import { ICON_SIZE, ICON_STROKE } from './icons';
import { Button } from './Button';
import { Menu, MenuItem } from './Menu';
import { EFFORTS, effortLabel } from '../../lib/effort';

// Пояснения уровней — дословно из раздела «Тексты (язык пользы)» макета
// tier-effort-cell-v1. У EFFORTS.desc формулировки другие (они для ползунка
// композера) — здесь свои, из макета.
const EFFORT_HINTS: Record<string, string> = {
  low: 'Быстрее и дешевле, меньше рассуждений',
  medium: 'Баланс скорости и глубины',
  high: 'Глубже разбор сложных задач',
  xhigh: 'Заметно дольше, глубже разбор',
  max: 'Самый долгий и дорогой ход',
};

// Пять уровней шкалы. Пустого «По умолчанию» здесь нет: его роль играет стартовая
// опция меню (inheritLabel) — «Как у специальности» или «По умолчанию».
const LEVELS = EFFORTS.filter(e => e.value !== '');

export interface EffortPickerProps {
  // Значение ячейки: '' / null / undefined — пусто, усилие унаследовано
  value: string | null | undefined;
  onChange: (v: string) => void;
  // Подпись пустого состояния триггера: «Средний · спец.» или «По умолчанию»
  inheritedLabel?: string;
  // Текст стартовой опции меню: «Как у специальности» / «По умолчанию»
  inheritLabel: string;
  // Пояснение стартовой опции: «Возьмётся из ячейки «Код-ревьюер»»
  inheritHint?: string;
  // Доступное имя контрола: уровень, к которому относится ячейка
  ariaLabel: string;
  disabled?: boolean;
  isMobile?: boolean;
}

export function EffortPicker({
  value, onChange, inheritedLabel, inheritLabel, inheritHint, ariaLabel, disabled, isMobile,
}: EffortPickerProps) {
  const [open, setOpen] = useState(false);
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const mobile = isMobile ?? false;
  const empty = !value;

  // Рамка по состояниям: фокус > наведение > своё > пусто (пунктир)
  const borderColor = focus ? C.accent : hover ? C.accentSoft : empty ? C.dashed : C.border;
  const height = mobile ? FIELD.heightMobile : 32;
  const radius = mobile ? FIELD.radiusMobile : R.md;

  // Доступное имя триггера: уровень и текущее состояние (выбрано / наследуется / не задано)
  const stateText = empty
    ? (inheritedLabel ? `наследуется: ${inheritedLabel}` : 'не задано')
    : `выбрано: ${effortLabel(value)}`;

  return (
    <div
      style={{ position: 'relative', width: '100%', minWidth: 0 }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onFocus={() => setFocus(true)}
      onBlur={() => setFocus(false)}
    >
      <Button
        variant="ghostFilled"
        size="sm"
        disabled={disabled}
        ariaLabel={`${ariaLabel}, ${stateText}`}
        ariaExpanded={open}
        onClick={() => setOpen(v => !v)}
        style={{
          width: '100%', justifyContent: 'flex-start', gap: 6,
          padding: '0 9px', height, minHeight: height, borderRadius: radius,
          borderStyle: empty ? 'dashed' : 'solid',
          borderColor,
          background: empty ? 'transparent' : C.bgWhite,
          boxShadow: focus ? SHADOW.focus : 'none',
          opacity: disabled ? 0.5 : 1,
          fontFamily: FONT.sans,
          fontSize: mobile ? FIELD.fontSizeMobile : FS.xs,
          transition: 'border-color 0.15s, box-shadow 0.15s',
        }}
      >
        <Gauge size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} style={{ flexShrink: 0, color: C.textMuted }} />
        <span style={{
          flexShrink: 0, fontSize: mobile ? FS.sm : FS.xxs, color: C.textMuted,
          textTransform: 'uppercase', letterSpacing: '0.04em',
        }}>Усилие</span>
        <span style={{
          flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          fontSize: mobile ? FIELD.fontSizeMobile : FS.xs,
          color: empty ? C.textMuted : C.textHeading,
          fontWeight: empty ? 400 : 600,
          textAlign: 'left',
        }}>{empty ? (inheritedLabel ?? 'По умолчанию') : effortLabel(value)}</span>
        <ChevronDown size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} style={{ flexShrink: 0, color: C.textSecondary }} />
      </Button>
      {open && (
        <Menu
          onClose={() => setOpen(false)}
          isMobile={isMobile}
          align="right"
          top={height + 6}
          minWidth={280}
          maxWidth={340}
        >
          <MenuItem
            label={inheritLabel}
            hint={inheritHint}
            hintWrap
            selected={empty}
            onClick={() => { onChange(''); setOpen(false); }}
          />
          {LEVELS.map(l => (
            <MenuItem
              key={l.value}
              label={
                <span style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%' }}>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{l.label}</span>
                  {value === l.value && (
                    <Check size={ICON_SIZE.xs} strokeWidth={2.4} style={{ marginLeft: 'auto', flexShrink: 0, color: C.accent }} />
                  )}
                </span>
              }
              hint={EFFORT_HINTS[l.value]}
              hintWrap
              selected={value === l.value}
              onClick={() => { onChange(l.value); setOpen(false); }}
            />
          ))}
        </Menu>
      )}
    </div>
  );
}
