// Строка чипов действий над текстом поля ввода (ADR-023 §Д2, макет composer-actions-v1): «Чат» первым
// (его ставит хост), дальше действия вида. Режим (радио, сплошная рамка) решает, что сделает кнопка
// запуска; вход в редактор и меню (пунктир) выбор не меняют. Вопрос параметра — строкой под чипами.
// Здесь только отрисовка по готовой модели: операций и подписей вертикалей хост не знает, цену и подпись
// кнопки считает useActionRun.
import { useState, type KeyboardEvent, type ReactNode } from 'react';
import {
  Activity, Brush, ChevronDown, Expand, Film, Image as ImageIcon, Layers, Link, Maximize2, MessageSquare, Mic, Music, Pencil, Plus, Scissors,
  SlidersHorizontal, Sparkles, Users, type LucideIcon,
} from 'lucide-react';
import { type Mode, MODE_META, ModeIcon } from '../../lib/modes';
import { actionChips, chipSelectable, CHAT_CHIP_ID, type ActionChip } from '../../lib/chatContext/actionChips';
import type { ContextAction, ContextActionIcon } from '../../lib/chatContext/types';
import { C, FONT, FS, R, SP } from '../../lib/design';
import { InlineSegmented, Menu, MenuItem } from '../ui';
import { ICON_SIZE, ICON_STROKE } from '../ui/icons';

export const ACTION_CHIP_H = 26;

const CHIP_ICON: Readonly<Record<ContextActionIcon, LucideIcon>> = {
  spark: Sparkles, scissors: Scissors, maximize: Maximize2, expand: Expand, brush: Brush, image: ImageIcon, mic: Mic, users: Users,
  activity: Activity, layers: Layers, music: Music, link: Link, sliders: SlidersHorizontal, film: Film,
};

export interface ComposerActionRowProps {
  actions: readonly ContextAction[];
  // Выбранное run-действие; null — «Чат»
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  // Ответ на вопрос выбранного действия; null — вопроса нет
  question: { value: string; onChange: (v: string) => void } | null;
  isMobile: boolean;
}

const act = (fn: () => void) => (e: KeyboardEvent) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fn(); }
};

const CHIP_THUMB = 16;

function ChipThumb({ url }: { url: string | null }) {
  const box = { width: CHIP_THUMB, height: CHIP_THUMB, borderRadius: R.sm, flexShrink: 0, boxSizing: 'border-box' } as const;
  return url
    ? <img data-chip-thumb="" src={url} alt="" draggable={false} style={{ ...box, objectFit: 'cover', border: `1px solid ${C.border}` }} />
    : <span data-chip-thumb="empty" aria-hidden style={{ ...box, border: `1px dashed ${C.border}` }} />;
}

function Chip({ c, selected, onPick }: {
  c: ActionChip; selected: boolean; onPick: (rect: DOMRect | null) => void;
}) {
  const gray = c.kind === 'run' && !!c.action?.disabledReason;
  const solid = c.kind === 'chat' || c.kind === 'run';
  const click = (el: HTMLElement) => onPick(el.getBoundingClientRect());
  return (
    <span
      data-action-chip={c.id}
      data-kind={c.kind}
      {...(gray ? { 'data-gray': '' } : null)}
      role={solid ? 'radio' : 'button'}
      aria-checked={solid ? selected : undefined}
      aria-disabled={gray || undefined}
      tabIndex={0}
      title={c.hint}
      onClick={e => click(e.currentTarget)}
      onKeyDown={e => act(() => click(e.currentTarget as HTMLElement))(e)}
      style={{
        display: 'inline-flex', alignItems: 'center', gap: SP.xs, flexShrink: 0, boxSizing: 'border-box',
        height: ACTION_CHIP_H, padding: `0 ${SP.md - 2}px`, borderRadius: R.lg,
        border: `1px ${solid ? 'solid' : 'dashed'} ${selected ? C.accent : C.border}`,
        background: selected ? C.accentLight : C.bgCard, color: selected ? C.accent : C.textSecondary,
        fontSize: FS.sm, fontWeight: selected ? 600 : 400, fontFamily: FONT.sans, whiteSpace: 'nowrap',
        cursor: gray ? 'not-allowed' : 'pointer', opacity: gray ? 0.5 : 1,
      }}
    >
      {c.kind === 'chat' && <MessageSquare size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} style={{ flexShrink: 0 }} />}
      {(() => {
        const Icon = c.action?.icon ? CHIP_ICON[c.action.icon] : c.kind === 'editor' ? Pencil : null;
        return Icon ? <Icon size={ICON_SIZE.xs - 2} strokeWidth={ICON_STROKE} style={{ flexShrink: 0 }} /> : null;
      })()}
      {c.kind === 'menu' && c.action?.thumb !== undefined && <ChipThumb url={c.action.thumb} />}
      {c.label}
      {c.kind === 'menu' && <ChevronDown size={ICON_SIZE.xs - 2} strokeWidth={ICON_STROKE} style={{ flexShrink: 0 }} />}
    </span>
  );
}

export function ComposerActionRow({ actions, selectedId, onSelect, question, isMobile }: ComposerActionRowProps) {
  // Бросает в dev на седьмом действии: вид обязан отдавать не больше пяти
  const chips = actionChips(actions);
  const [menu, setMenu] = useState<{ action: ContextAction; rect: DOMRect } | null>(null);
  const picked = selectedId ?? CHAT_CHIP_ID;
  const pick = (c: ActionChip, rect: DOMRect | null) => {
    if (c.kind === 'editor') { c.action?.open?.(); return; }
    if (c.kind === 'menu') { if (c.action && rect) setMenu({ action: c.action, rect }); return; }
    // Серое действие не выбирается: причина — в тултипе чипа
    if (!chipSelectable(c)) return;
    onSelect(c.kind === 'chat' ? null : c.id);
  };
  const items = menu?.action.items?.() ?? [];
  const q = selectedId ? actions.find(a => a.id === selectedId)?.question : undefined;
  return (
    <div data-composer-actions="" style={{ display: 'flex', flexDirection: 'column', gap: SP.xs, minWidth: 0, padding: `0 ${SP.xxs}px ${SP.xs}px` }}>
      <div
        role="radiogroup" aria-label="Что сделает запуск"
        style={{ display: 'flex', alignItems: 'center', gap: SP.sm - 2, minWidth: 0, overflowX: 'auto', scrollbarWidth: 'none' }}
      >
        {chips.map(c => <Chip key={c.id} c={c} selected={c.id === picked} onPick={rect => pick(c, rect)} />)}
      </div>
      {q && question && (
        <div data-action-question="" style={{ display: 'flex', alignItems: 'center', gap: SP.sm, minWidth: 0, flexWrap: isMobile ? 'wrap' : 'nowrap' }}>
          <span style={{ fontSize: FS.sm, color: C.textMuted, flexShrink: 0 }}>{q.title}:</span>
          <InlineSegmented isMobile={isMobile} value={question.value} onChange={question.onChange}
            options={q.options.map(o => ({ value: o.value, label: o.label, title: `${q.title}: ${o.label}` }))} />
        </div>
      )}
      {menu && (
        <Menu anchor={menu.rect} onClose={() => setMenu(null)} minWidth={220} maxWidth={320} preferUp anchorAlign="start">
          {items.map(it => (
            <MenuItem key={it.id} label={it.label} hint={it.disabledReason} disabled={!!it.disabledReason}
              onClick={() => { setMenu(null); it.run(); }} />
          ))}
        </Menu>
      )}
    </div>
  );
}

// === Нижний ряд композера-острова (Ч3, каркас В) ===

// Цель ряда — 40 (primitives.md «Общие правила»): визуал 40×40, тач-цель вся кнопка.
export const COMPOSER_ROW_BTN = 40;

export interface ComposerBottomRowProps {
  onPlus: () => void;
  // Точка-индикатор на «+»: включён цикл «до готово» (Ч5/Ч6 добавят свои признаки)
  plusDot?: boolean;
  // Кнопка режима прав: значок + подпись; «Без ограничений» красит в danger
  mode: Mode;
  modeLocked: boolean;
  onMode: () => void;
  // Правый слот ряда: «Отправить / Стоп / Отправить следом» — логика общая с десктопом,
  // готовый узел передаёт Composer
  right: ReactNode;
  // Кнопка «Команда» (Ч5): видна только в проектном чате с командой — вызывающий
  // решает видимость; null/нет — кнопки в ряду нет. active — механика выбрана:
  // заливка accentLight и значок accent (screens-composer.md, пункт teamon)
  team?: { active: boolean; onClick: () => void } | null;
  // ДР-2 (К3): «Разговор без рук» (наушники) — готовый узел от Composer; нет — цели нет
  talk?: ReactNode;
  // ДР-2 (К3): микрофон — своя цель ряда, а не подмена «Отправить» при пустом поле
  mic?: ReactNode;
}

export function ComposerBottomRow({ onPlus, plusDot, mode, modeLocked, onMode, right, team, talk, mic }: ComposerBottomRowProps) {
  const dangerMode = mode === 'bypass';
  return (
    <div data-composer-row="" style={{
      display: 'flex', alignItems: 'center', gap: SP.xs,
      padding: `${SP.xs}px 4px ${SP.xs}px 2px`,
    }}>
      <button
        type="button"
        data-composer-row-plus=""
        aria-haspopup="dialog"
        aria-label="Добавить и ход"
        title="Добавить и ход"
        onClick={onPlus}
        style={{
          position: 'relative', width: COMPOSER_ROW_BTN, height: COMPOSER_ROW_BTN,
          flexShrink: 0, borderRadius: R.pill, border: 'none', background: 'none',
          cursor: 'pointer', color: C.textMuted, display: 'flex',
          alignItems: 'center', justifyContent: 'center',
        }}
      >
        <Plus size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
        {plusDot && <span data-plus-dot aria-hidden style={{
          position: 'absolute', top: 5, right: 5, width: 8, height: 8, borderRadius: '50%',
          background: C.accent,
        }} />}
      </button>
      {/* «Команда» (Ч5): сразу за «+» (screens-composer.md «Обсудить с командой: точка
          входа» — ряд «+ · Команда · режим · …»). Цель 40 — как весь ряд; с выбранной
          механикой залита accentLight, значок accent */}
      {team && (
        <button
          type="button"
          data-composer-row-team=""
          aria-haspopup="dialog"
          aria-pressed={team.active}
          aria-label={team.active ? 'Обсудить с командой: механика выбрана' : 'Обсудить с командой'}
          title={team.active ? 'Обсудить с командой: механика выбрана' : 'Обсудить с командой'}
          onClick={team.onClick}
          style={{
            width: COMPOSER_ROW_BTN, height: COMPOSER_ROW_BTN, flexShrink: 0,
            borderRadius: R.pill, border: 'none',
            background: team.active ? C.accentLight : 'none',
            cursor: 'pointer', color: team.active ? C.accent : C.textMuted,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            transition: 'color 0.15s, background 0.15s',
          }}
        >
          <Users size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
        </button>
      )}
      <button
        type="button"
        data-composer-row-mode=""
        aria-haspopup="dialog"
        aria-label={`Режим прав: ${MODE_META[mode].label}`}
        title={modeLocked ? 'Режим зафиксирован: штаб планирует' : `Режим прав: ${MODE_META[mode].label}`}
        onClick={onMode}
        style={{
          height: COMPOSER_ROW_BTN, minWidth: COMPOSER_ROW_BTN, maxWidth: 140,
          padding: '0 8px', borderRadius: R.pill, border: 'none', background: 'none',
          cursor: 'pointer', color: modeLocked ? C.textMuted : dangerMode ? C.danger : C.textSecondary,
          display: 'flex', alignItems: 'center', gap: 5, flexShrink: 1,
        }}
      >
        <ModeIcon mode={mode} size={16} />
        <span style={{
          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          fontSize: FS.sm, fontWeight: 600,
        }}>
          {modeLocked ? 'Заблокирован' : MODE_META[mode].label}
        </span>
      </button>
      {/* ДР-2 (К3): чипы строки контекста ушли в губу (Где · С чем · Чем) — ряд держит
          только цели. Распорка отдаёт свободное место подписи режима: прежде чипы
          отнимали его, и подпись пряталась под «Где» (замер 87845a16: перекрытие 22 px) */}
      <span data-composer-row-spacer="" style={{ flex: 1, minWidth: 0 }} />
      {talk}
      {mic}
      <span data-composer-row-send="" style={{ display: 'inline-flex', flexShrink: 0 }}>{right}</span>
    </div>
  );
}
