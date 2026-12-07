// Ч3 (фича b1bbcf43, шаг Ч3): шторка «Режим прав» — шесть режимов строками 56,
// «Без ограничений» — только через диалог подтверждения (DangerModeConfirm у вызывающего,
// шторка остаётся открытой поверх неё). Раздел «Без вопроса» — постоянные разрешения чата.
// Один и тот же блок ModeRows живёт и здесь, и в шторке «+» (раздел «Ход»): два входа —
// один блок выбора, поэтому инвариант «Без ограничений — только через подтверждение»
// держится одним куском кода.
import { C, FONT, FS, R, SP } from '../../lib/design';
import { type Mode, MODES, MODE_META, ModeIcon, isDangerMode } from '../../lib/modes';
import { IconButton } from '../ui/IconButton';
import { MobileSheet } from '../ui/MobileSheet';
import { ICON_SIZE, ICON_STROKE } from '../ui/icons';
import { AlertTriangle, Check, Lock, ShieldCheck, X } from 'lucide-react';

export interface ModeRowsProps {
  value: Mode;
  onPick: (m: Mode) => void;
  planAvailable?: boolean;
  locked?: boolean;
  lockedReason?: string;
}

// Строка 56: значок 16, имя и описание, чек у активной. Опасный режим строка
// НЕ включает сама: тап по «Без ограничений» только зовёт onPick('bypass').
export function ModeRows({ value, onPick, planAvailable, locked, lockedReason }: ModeRowsProps) {
  const modes = MODES.filter(m => m !== 'plan' || planAvailable);
  return (
    <div role="radiogroup" aria-label="Режим прав">
      {locked && (
        <div data-mode-locked style={{
          display: 'flex', alignItems: 'center', gap: SP.sm, minHeight: 56, padding: `0 ${SP.lg}px`,
          background: C.bgInset, borderRadius: R.md, margin: `0 ${SP.lg}px ${SP.xxs}px`,
          fontSize: FS.sm, color: C.textMuted,
        }}>
          <Lock size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={{ flexShrink: 0, opacity: 0.7 }} />
          <span style={{ flex: 1, minWidth: 0 }}>{lockedReason ?? 'Режим зафиксирован: штаб планирует'}</span>
        </div>
      )}
      {modes.map(m => {
        const active = !locked && m === value;
        const danger = isDangerMode(m);
        return (
          <button
            key={m}
            type="button"
            data-mode-row={m}
            role="radio"
            aria-checked={active}
            disabled={locked}
            onClick={() => { if (locked) return; onPick(m); }}
            style={{
              width: '100%', minHeight: 56, display: 'flex', alignItems: 'flex-start', gap: SP.md,
              padding: `10px ${SP.lg}px`, border: 'none',
              background: active ? C.bgSelected : 'transparent',
              cursor: locked ? 'default' : 'pointer', textAlign: 'left',
              fontFamily: FONT.sans, boxSizing: 'border-box',
              opacity: locked ? 0.5 : 1,
            }}
          >
            <span style={{ display: 'flex', flexShrink: 0, marginTop: 2, color: danger ? C.danger : active ? C.accent : C.textSecondary }}>
              <ModeIcon mode={m} size={16} />
            </span>
            <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
              <span style={{
                fontSize: FS.base, fontWeight: 600, color: danger ? C.danger : C.textHeading,
                display: 'flex', alignItems: 'center', gap: 5,
              }}>
                {MODE_META[m].label}
                {danger && <AlertTriangle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
              </span>
              <span style={{ fontSize: FS.sm, color: C.textMuted, lineHeight: 1.35 }}>
                {MODE_META[m].desc}
              </span>
            </span>
            {active && <Check size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} color={C.accent} style={{ flexShrink: 0, marginTop: 2 }} />}
          </button>
        );
      })}
    </div>
  );
}

// Шторка «Режим прав»: MobileSheet почти на весь экран. onPick — решение вызывающего:
// неопасный режим включается сразу, опасный открывает подтверждение, не закрывая шторку.
export interface PermissionModeSheetProps {
  value: Mode;
  onPick: (m: Mode) => void;
  planAvailable?: boolean;
  locked?: boolean;
  lockedReason?: string;
  // Постоянные разрешения чата («без вопроса») — раздел под строками режимов
  autoAllow?: string[];
  onRevoke?: (tool: string) => void;
  onClose: () => void;
}

export function PermissionModeSheet({
  value, onPick, planAvailable, locked, lockedReason, autoAllow = [], onRevoke, onClose,
}: PermissionModeSheetProps) {
  return (
    <MobileSheet title="Режим прав" onClose={onClose} ariaLabel="Режим прав">
      <ModeRows value={value} onPick={onPick} planAvailable={planAvailable} locked={locked} lockedReason={lockedReason} />
      {/* Раздел «Без вопроса»: постоянные разрешения чата. Пусто — строка-пояснение,
          раздел не прячем: человек ищет его именно здесь */}
      <div style={{ borderTop: `1px solid ${C.borderLight}`, marginTop: SP.xs, paddingTop: SP.sm, paddingBottom: SP.lg }}>
        <div style={{
          display: 'flex', alignItems: 'center', gap: 5, padding: `0 ${SP.lg}px ${SP.xxs}px`,
          fontFamily: FONT.mono, fontSize: FS.xs, fontWeight: 700, color: C.textMuted,
          textTransform: 'uppercase', letterSpacing: 0.4,
        }}>
          <ShieldCheck size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} style={{ flexShrink: 0 }} />
          Без вопроса
        </div>
        <div style={{ padding: `0 ${SP.lg}px`, fontSize: FS.sm, color: C.textMuted, lineHeight: 1.35 }}>
          {autoAllow.length === 0
            ? 'Разрешений без вопроса нет: о рискованном ассистент спросит.'
            : 'Эти инструменты выполняются без вопроса, пока разрешение не снять.'}
        </div>
        {autoAllow.length > 0 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: SP.sm, padding: `${SP.sm}px ${SP.lg}px 0` }}>
            {autoAllow.map(tool => (
              <span key={tool} style={{
                display: 'inline-flex', alignItems: 'center', gap: SP.xs, maxWidth: '100%',
                padding: '2px 3px 2px 9px', borderRadius: R.max,
                background: C.bgPanel, border: `1px solid ${C.border}`,
              }}>
                <span style={{
                  minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                  fontFamily: FONT.mono, fontSize: FS.sm, color: C.textPrimary,
                }}>
                  {tool}
                </span>
                <IconButton size="md" isMobile tone="danger" title={`Снять разрешение для «${tool}»`} onClick={() => onRevoke?.(tool)}>
                  <X size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                </IconButton>
              </span>
            ))}
          </div>
        )}
      </div>
    </MobileSheet>
  );
}
