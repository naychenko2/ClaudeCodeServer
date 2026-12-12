// Ч3 (фича b1bbcf43, шаг Ч3): шторка «+» «Добавить и ход» — вложения, фото и файл
// проекта в разделе «В сообщение», раздел «Ход»: тумблер цикла «до готово» и те же
// строки режимов ModeRows, что в шторке «Режим прав» (два входа — один блок выбора,
// подтверждение «Без ограничений» на обоих). Пункт «Генерация» (Ч6) и пункт «Голос»
// (Ч7) — в разделе «Ход»; «Голос» открывает шторку «Голос» (голосовой режим, голос
// озвучки, вход в «Разговор без рук»).
// M2-B2: раздел «Действия» между «В сообщение» и «Ход» — «Быстрые фразы» (пояснение
// немедленной отправки), «Команды» (каталог скиллов через «/»), «Отдельное дерево»
// (переключение через onToggleWorktree, подтверждение — на стороне Composer) и
// «Настроить кнопки» (шторка MobileButtonsConfigSheet). Видимость и порядок записей
// «Действия» — мобильный стор lib/mobileComposerActions.ts, отдельно от десктопа.
// У цикла при включении — подпись «Цикл включён».
import { Fragment, useRef, type ReactNode } from 'react';
import { C, FONT, FS, SP } from '../../lib/design';
import { type Mode } from '../../lib/modes';
import { MobileSheet } from '../ui/MobileSheet';
import { ModeRows } from './PermissionModeSheet';
import { Button, IconButton } from '../ui';
import { ICON_SIZE, ICON_STROKE } from '../ui/icons';
import {
  ArrowDown, ArrowUp, AudioLines, Check, ChevronRight, Eye, EyeOff, FolderGit2, FolderOpen,
  Image as ImageIcon, MessageSquareText, Paperclip, RefreshCw, SlidersHorizontal, Sparkles,
} from 'lucide-react';
import {
  MOBILE_ACTION_KEYS, MOBILE_ACTION_LABELS, useMobileComposerActions,
  type MobileActionKey,
} from '../../lib/mobileComposerActions';

// Заголовок раздела шторки — стиль групп меню «＋» композера (plusGroupTitleStyle):
// моно, uppercase, приглушённый. Своего — файл не тянет приватное из Composer.tsx.
const groupTitle: React.CSSProperties = {
  fontFamily: FONT.mono, fontSize: 10.5, textTransform: 'uppercase', letterSpacing: 0.6,
  color: C.textMuted, padding: `10px ${SP.lg}px 4px`,
};

// Строка шторки: цель ≥40 (мин-высота 48 у действий, 56 не ставим — «+» открывается
// до половины, длинный список режимов едет скроллом), значок 16 слева, подпись.
// С M2-B2 подпись может нести вторую строку (sub) — пояснение действия
const rowStyle: React.CSSProperties = {
  width: '100%', minHeight: 48, display: 'flex', alignItems: 'center', gap: SP.md,
  padding: `0 ${SP.lg}px`, border: 'none', background: 'transparent',
  cursor: 'pointer', textAlign: 'left', fontFamily: FONT.sans, boxSizing: 'border-box',
  color: C.textHeading, fontSize: FS.base,
};

const rowIcon: React.CSSProperties = { flexShrink: 0, color: C.textSecondary };

const rowLabel: React.CSSProperties = { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 };

// Вторая строка подписи: приглушённая, на всю ширину колонки с эллипсисом
const rowSub: React.CSSProperties = {
  fontSize: FS.xs, color: C.textMuted, fontWeight: 400,
  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
};

// Строка-действие шторки: иконка, подпись (+ пояснение), опционально — галочка/стрелка.
// disabled — видимая причина в sub (подсказку-пояснение вызывающий передаёт в sub)
function PlusRow({ dataAttr, icon, label, sub, onClick, disabled, pressed, trailing }: {
  dataAttr: string;
  icon: ReactNode;
  label: string;
  sub?: string;
  onClick?: () => void;
  disabled?: boolean;
  pressed?: boolean;
  trailing?: ReactNode;
}) {
  return (
    <button
      type="button"
      {...{ [dataAttr]: '' }}
      aria-pressed={pressed}
      onClick={disabled ? undefined : onClick}
      disabled={disabled}
      title={disabled && sub ? sub : undefined}
      style={{
        ...rowStyle,
        ...(disabled ? { opacity: 0.5, cursor: 'default' } : {}),
        ...(pressed ? { color: C.accent } : {}),
      }}
    >
      <span style={{ ...rowIcon, ...(pressed ? { color: C.accent } : {}) }}>{icon}</span>
      <span style={rowLabel}>
        <span>{label}</span>
        {sub && <span style={rowSub}>{sub}</span>}
      </span>
      {trailing}
    </button>
  );
}

export interface ComposerPlusSheetProps {
  // «Файл проекта» показывается только у чата в проекте
  projectId?: string | null;
  // Цикл «до готово»: активный тумблер подсвечен, «+» в ряду несёт точку-индикатор
  loopActive?: boolean;
  onToggleLoop?: () => void;
  // «Файл с телефона» — тот же onAttach, что и у десктопа (пикер устройства)
  onAttach: () => void;
  // «Фото или камера» — файлы устройства через скрытый input accept="image/*"
  onPickPhoto: (files: File[]) => void;
  // «Файл проекта» — пикер файлов проекта (AttachPicker) открывает вызывающий
  onPickProjectFile: () => void;
  // Строки режимов в разделе «Ход» — общий блок с шторкой «Режим прав»
  mode: Mode;
  modeLocked?: boolean;
  planAvailable?: boolean;
  onModePick: (m: Mode) => void;
  // Ч6: пункт «Генерация» — открывает шторку «Генерация» (GenerationSheet). Не задан —
  // пункта нет (вызывающий не умеет генерировать)
  onOpenGeneration?: () => void;
  // Ч7: пункт «Голос» — открывает шторку «Голос» (VoiceSheet). Не задан — пункта нет
  onOpenVoice?: () => void;
  // M2-B2, раздел «Действия». Не задан — записи нет (право не дано)
  // «Быстрые фразы»: попап списка — выбор уходит в чат сразу, правка — отдельной шторкой
  onOpenPhrases?: () => void;
  // «Команды»: вставка «/» в поле и каталог скиллов (прежняя slashButton)
  onOpenCommands?: () => void;
  // «Отдельное дерево»: имя ветки (null — чат в проекте); обработчик — подтверждение
  // перехода живёт у вызывающего. worktreeBlockedReason — строка выключена с причиной;
  // worktreeBusy — запрос в полёте: строка активна (замок держит вызывающий), подпись
  // «Переключаем…»
  worktreeBranch?: string | null;
  worktreeBlockedReason?: string | null;
  worktreeBusy?: boolean;
  onToggleWorktree?: () => void;
  // «Настроить кнопки» — шторка настройки видимости и порядка «Действия»
  onOpenCustomize?: () => void;
  onClose: () => void;
}

export function ComposerPlusSheet({
  projectId, loopActive, onToggleLoop, onAttach, onPickPhoto, onPickProjectFile,
  mode, modeLocked, planAvailable, onModePick, onOpenGeneration, onOpenVoice,
  onOpenPhrases, onOpenCommands, worktreeBranch, worktreeBlockedReason, worktreeBusy,
  onToggleWorktree, onOpenCustomize, onClose,
}: ComposerPlusSheetProps) {
  // Скрытый input «Фото или камера»: accept="image/*" + multiple — системный пикер
  // на телефоне предлагает и камеру, и галерею
  const photoInputRef = useRef<HTMLInputElement>(null);
  // Видимость и порядок записей «Действия» — мобильный стор (M2-B2). Хук живёт
  // в самой шторке: чтение при каждом открытии, чужие записи подхватываются событием
  const actions = useMobileComposerActions();
  // Записи раздела по правам: ключ → строка. Нет права — записи нет вовсе
  const actionEntries = new Map<MobileActionKey, ReactNode>();
  if (onOpenPhrases && actions.isVisible('phrases')) {
    actionEntries.set('phrases', (
      <PlusRow
        dataAttr="data-plus-phrases"
        icon={<MessageSquareText size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />}
        label="Быстрые фразы"
        sub="Уходит в чат сразу, мимо поля ввода"
        onClick={onOpenPhrases}
      />
    ));
  }
  if (onOpenCommands && actions.isVisible('commands')) {
    actionEntries.set('commands', (
      <PlusRow
        dataAttr="data-plus-commands"
        icon={(
          <span style={{ fontFamily: FONT.mono, fontSize: 15, fontWeight: 700, lineHeight: 1 }}>
            /
          </span>
        )}
        label="Команды"
        sub="Список навыков через «/»"
        onClick={onOpenCommands}
      />
    ));
  }
  if (onToggleWorktree && actions.isVisible('worktree')) {
    actionEntries.set('worktree', (
      <PlusRow
        dataAttr="data-plus-worktree"
        icon={<FolderGit2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />}
        label="Отдельное дерево"
        sub={worktreeBlockedReason ?? (worktreeBusy
          ? 'Переключаем дерево…'
          : worktreeBranch
            ? `Включено · ${worktreeBranch}`
            : 'Чат в изолированном git worktree')}
        disabled={!!worktreeBlockedReason}
        onClick={onToggleWorktree}
      />
    ));
  }
  // Порядок — из мобильного стора; права уже отфильтрованы выше
  const orderedActionKeys = actions.ordered.filter(k => actionEntries.has(k));
  const showActionsSection = orderedActionKeys.length > 0 || !!onOpenCustomize;

  return (
    <MobileSheet title="Добавить" onClose={onClose} ariaLabel="Добавить" defaultHeight="half">
      {/* Раздел «В сообщение» */}
      <div style={{ paddingBottom: SP.sm }}>
        <div style={groupTitle}>В сообщение</div>
        {/* Фото или камера: строка-обёртка над скрытым input accept="image/*" */}
        <input
          ref={photoInputRef}
          type="file"
          accept="image/*"
          multiple
          data-plus-photo-input
          style={{ display: 'none' }}
          onChange={e => {
            const picked = Array.from(e.target.files ?? []);
            e.target.value = '';
            if (picked.length) onPickPhoto(picked);
          }}
        />
        <button type="button" data-plus-attach onClick={onAttach} style={rowStyle}>
          <Paperclip size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={rowIcon} />
          <span style={rowLabel}>Файл с телефона</span>
        </button>
        <button type="button" data-plus-photo onClick={() => photoInputRef.current?.click()} style={rowStyle}>
          <ImageIcon size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={rowIcon} />
          <span style={rowLabel}>Фото или камера</span>
        </button>
        {projectId && (
          <button type="button" data-plus-project-file onClick={onPickProjectFile} style={rowStyle}>
            <FolderOpen size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={rowIcon} />
            <span style={rowLabel}>Файл проекта</span>
          </button>
        )}
      </div>
      {/* Раздел «Действия» (M2-B2): фразы, команды, дерево — видимость и порядок
          настраиваются («Настроить кнопки»), полный список настройки не скрывают */}
      {showActionsSection && (
        <div style={{ paddingBottom: SP.sm }}>
          <div style={groupTitle}>Действия</div>
          {orderedActionKeys.map(k => <Fragment key={k}>{actionEntries.get(k)}</Fragment>)}
          {onOpenCustomize && (
            <PlusRow
              dataAttr="data-plus-customize"
              icon={<SlidersHorizontal size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />}
              label="Настроить кнопки"
              sub="Что показывать в разделе «Действия»"
              onClick={onOpenCustomize}
            />
          )}
        </div>
      )}
      {/* Раздел «Ход»: генерация (Ч6), «Голос» (Ч7), цикл «до готово» + строки режимов
          (общий блок ModeRows) */}
      <div style={{ paddingBottom: SP.sm }}>
        <div style={groupTitle}>Ход</div>
        {onOpenGeneration && (
          <button type="button" data-plus-generation onClick={onOpenGeneration} style={rowStyle}>
            <Sparkles size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={rowIcon} />
            <span style={rowLabel}>Генерация</span>
          </button>
        )}
        {/* Ч7: «Голос» — шторка голосовых настроек чата (голосовой режим, голос озвучки,
            вход в «Разговор без рук»). Стрелка — пункт открывает следующую шторку */}
        {onOpenVoice && (
          <button type="button" data-plus-voice onClick={onOpenVoice} style={rowStyle}>
            <AudioLines size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={rowIcon} />
            <span style={rowLabel}>Голос</span>
            <ChevronRight size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={{ flexShrink: 0, color: C.textMuted }} />
          </button>
        )}
        {onToggleLoop && (
          <PlusRow
            dataAttr="data-plus-loop"
            icon={<RefreshCw size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />}
            label="Цикл «до готово»"
            // Точная подпись включённого цикла (M2-B2): не «галочка без слов»,
            // а прямое состояние тумблера
            sub={loopActive ? 'Цикл включён' : undefined}
            pressed={!!loopActive}
            onClick={onToggleLoop}
            trailing={loopActive
              ? <Check size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} color={C.accent} style={{ flexShrink: 0 }} />
              : undefined}
          />
        )}
        <ModeRows value={mode} onPick={onModePick} planAvailable={planAvailable} locked={modeLocked} />
      </div>
    </MobileSheet>
  );
}

// === Шторка «Настроить кнопки» (M2-B2) ===

// Строка настройки: подпись + цели ≥40 (IconButton lg). Порядок — только среди
// видимых (перестановка меняет, что стоит в разделе «Действия» шторки «+»);
// скрытые живут отдельным блоком ниже — «полный список доступен независимо
// от скрытия»
const cfgRowStyle: React.CSSProperties = {
  width: '100%', minHeight: 48, display: 'flex', alignItems: 'center', gap: SP.sm,
  padding: `0 ${SP.lg}px`, boxSizing: 'border-box',
  fontFamily: FONT.sans, fontSize: FS.base, color: C.textHeading,
};

export function MobileButtonsConfigSheet({ onClose }: { onClose: () => void }) {
  const { ordered, isVisible, toggle, move, reset } = useMobileComposerActions();
  const hiddenKeys = MOBILE_ACTION_KEYS.filter(k => !isVisible(k));
  return (
    <MobileSheet title="Настроить кнопки" onClose={onClose} ariaLabel="Настроить кнопки" defaultHeight="half">
      <div style={{ paddingBottom: SP.sm }}>
        <div style={{ padding: `4px ${SP.lg}px 8px`, fontSize: FS.sm, color: C.textSecondary, lineHeight: 1.45 }}>
          Что показывать в разделе «Действия» шторки «+». Десктопные настройки не меняются;
          скрытая команда остаётся в этом списке.
        </div>
        <div style={groupTitle}>Показаны</div>
        {ordered.map((k, i) => (
          <div key={k} data-mc-row={k} style={cfgRowStyle}>
            <span style={{ flex: 1, minWidth: 0 }}>{MOBILE_ACTION_LABELS[k]}</span>
            <IconButton size="lg" title={`Выше: ${MOBILE_ACTION_LABELS[k]}`} disabled={i === 0} onClick={() => move(k, -1)}>
              <ArrowUp size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
            </IconButton>
            <IconButton size="lg" title={`Ниже: ${MOBILE_ACTION_LABELS[k]}`} disabled={i === ordered.length - 1} onClick={() => move(k, 1)}>
              <ArrowDown size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
            </IconButton>
            <IconButton size="lg" title={`Скрыть «${MOBILE_ACTION_LABELS[k]}»`} onClick={() => toggle(k)}>
              <EyeOff size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
            </IconButton>
          </div>
        ))}
        {ordered.length === 0 && (
          <div style={{ padding: `4px ${SP.lg}px`, fontSize: FS.sm, color: C.textMuted }}>
            Все команды скрыты — верните любую кнопкой «Показать» ниже.
          </div>
        )}
        {hiddenKeys.length > 0 && (
          <>
            <div style={groupTitle}>Скрытые</div>
            {hiddenKeys.map(k => (
              <div key={k} data-mc-row={k} style={cfgRowStyle}>
                <span style={{ flex: 1, minWidth: 0, color: C.textMuted }}>{MOBILE_ACTION_LABELS[k]}</span>
                <IconButton size="lg" title={`Показать «${MOBILE_ACTION_LABELS[k]}»`} onClick={() => toggle(k)}>
                  <Eye size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                </IconButton>
              </div>
            ))}
          </>
        )}
        <div style={{ display: 'flex', padding: `${SP.md}px ${SP.lg}px 0` }}>
          <Button variant="ghost" size="md" onClick={reset}>Показать всё и сбросить порядок</Button>
        </div>
      </div>
    </MobileSheet>
  );
}
