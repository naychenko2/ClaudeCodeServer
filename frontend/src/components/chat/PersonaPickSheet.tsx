// Шторка «С кем поговорим?» (В5, screens-chat.md Г5.1): вход НОВОГО чата, а не настройка
// начатого — поэтому свой заголовок и поиск, без вкладок композера. Состав по задаче:
// поиск 44 («Имя или роль»), персоны строками 56 (аватар 32, «Роль (Имя)», выбранная —
// фон + галочка, руководитель подписан «· по умолчанию»), мультивыбор группового чата
// (строки-флажки с номером порядка, первая отмеченная ведёт), подвал «Начать» 48.
//
// Выбор строкой только ОТМЕЧАЕТ персону; подтверждение — «Начать» (onPick → ряд
// сериализует запрос цепочкой промисов, шторка закрывается). «Групповой чат…» — режим
// мультивыбора 2–8: onCreateGroup(personaIds), порядок — по отметкам, первая — ведущая.

import { useState } from 'react';
import { Check, Search, Users } from 'lucide-react';
import type { Persona } from '../../types';
import { C, FONT, FS, R, SP } from '../../lib/design';
import { MobileSheet } from '../ui/MobileSheet';
import { Button } from '../ui';
import { ICON_SIZE, ICON_STROKE } from '../ui/icons';
import { buildPersonaNumbers, personaLabel } from '../../lib/personaDisplay';
import { isZonedPersona } from '../../lib/personaZone';
import { PersonaAvatar } from '../../components/personas/PersonaAvatar';

// Групповой чат: от двух до восьми участников (тот же предел, что у CompanionSelector)
const GROUP_MAX = 8;

export function PersonaPickSheet({ personas, leaderId, selectedPersonaId, onClose, onPick, onCreateGroup }: {
  personas: Persona[];
  // Руководитель проекта (project.defaultPersonaId) — подпись «· по умолчанию»
  leaderId?: string | null;
  // Текущий собеседник чата — строка отмечена при открытии
  selectedPersonaId?: string;
  onClose: () => void;
  // Подтверждение выбора («Начать»): ряд применяет его с проверкой гонки
  onPick: (p: Persona) => void;
  // Создание группового чата (существующий API: api.chats.createGroup через ChatPanel)
  onCreateGroup?: (personaIds: string[]) => void;
}) {
  const [query, setQuery] = useState('');
  const [pickedId, setPickedId] = useState<string | undefined>(selectedPersonaId);
  const [groupMode, setGroupMode] = useState(false);
  const [groupSelected, setGroupSelected] = useState<string[]>([]);

  // Поиск по имени и роли (регистронезависимый)
  const q = query.trim().toLowerCase();
  const filtered = q
    ? personas.filter(p => p.name.toLowerCase().includes(q) || (p.role ?? '').toLowerCase().includes(q))
    : personas;
  // Группы: команда проекта → глобальные; заголовки — только когда групп больше одной
  const team = filtered.filter(isZonedPersona);
  const globals = filtered.filter(p => !isZonedPersona(p));
  const showHeaders = team.length > 0 && globals.length > 0;

  const picked = pickedId ? personas.find(p => p.id === pickedId) : undefined;
  // Номер внутри группы одинаковых ролей — по полному списку, не по отфильтрованному
  const personaNumbers = buildPersonaNumbers(personas);

  // Отметка в мультивыборе: повторный тап снимает; после восьми остальные выключены
  const toggleGroup = (id: string) => {
    setGroupSelected(prev => {
      if (prev.includes(id)) return prev.filter(x => x !== id);
      if (prev.length >= GROUP_MAX) return prev;
      return [...prev, id];
    });
  };

  const groupLabel = groupSelected.length === 0
    ? 'Создать групповой чат'
    : groupSelected.length === 1
      ? 'Отметьте ещё'
      : `Создать групповой чат (${groupSelected.length})`;

  return (
    <MobileSheet
      onClose={onClose}
      title={groupMode ? 'Групповой чат' : 'С кем поговорим?'}
      defaultHeight="full"
      headerSlot={
        <div style={{ padding: '0 16px 8px' }}>
          {/* Поиск 44: цель не меньше 40 (primitives.md) */}
          <div style={{
            display: 'flex', alignItems: 'center', gap: 8, height: 44, boxSizing: 'border-box',
            background: C.bgInset, border: `1px solid ${C.borderLight}`, borderRadius: R.lg,
            padding: '0 12px',
          }}>
            <Search size={ICON_SIZE.md} strokeWidth={ICON_STROKE} style={{ color: C.textMuted, flexShrink: 0 }} />
            <input
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="Имя или роль"
              aria-label="Поиск персоны"
              data-testid="persona-search"
              style={{
                flex: 1, minWidth: 0, border: 'none', outline: 'none', background: 'transparent',
                fontFamily: FONT.sans, fontSize: FS.base, color: C.textHeading,
              }}
            />
          </div>
        </div>
      }
      footer={groupMode ? (
        <div style={{ display: 'flex', gap: SP.sm }}>
          <Button variant="secondary" size="lg" onClick={() => { setGroupMode(false); setGroupSelected([]); }}>
            Отмена
          </Button>
          <Button
            variant="primary" size="lg" style={{ flex: 1 }}
            disabled={groupSelected.length < 2}
            onClick={() => { onCreateGroup?.(groupSelected); onClose(); }}
          >
            {groupLabel}
          </Button>
        </div>
      ) : (
        <Button
          variant="primary" size="lg" disabled={!picked}
          onClick={() => { if (picked) { onPick(picked); onClose(); } }}
        >
          Начать
        </Button>
      )}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: SP.xs, padding: `4px 16px ${SP.lg}px` }}>
        {groupMode && (
          <div style={{ fontSize: FS.sm, color: C.textSecondary, lineHeight: 1.5, padding: '4px 2px 8px' }}>
            Отметьте от двух до {GROUP_MAX}. Первая отмеченная ведёт разговор.
          </div>
        )}

        {personas.length === 0 && (
          <div style={emptyStyle}>Персон пока нет — сначала создайте персону в разделе «Персоны».</div>
        )}

        {personas.length > 0 && filtered.length === 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm, alignItems: 'center', padding: `${SP.lg}px 0` }}>
            <div style={{ fontSize: FS.sm, color: C.textMuted }}>Никого не нашлось</div>
            <Button variant="secondary" size="md" onClick={() => setQuery('')}>Сбросить поиск</Button>
          </div>
        )}

        {showHeaders && team.length > 0 && <GroupHeader text="Команда проекта" />}
        {team.map(p => groupMode
          ? <GroupRow key={p.id} p={p} number={personaNumbers.get(p.id)} order={groupSelected.indexOf(p.id)} disabled={groupSelected.indexOf(p.id) < 0 && groupSelected.length >= GROUP_MAX} onToggle={toggleGroup} />
          : <PickRow key={p.id} p={p} number={personaNumbers.get(p.id)} leaderId={leaderId} pickedId={pickedId} onPick={setPickedId} />)}
        {showHeaders && globals.length > 0 && <GroupHeader text="Глобальные" />}
        {globals.map(p => groupMode
          ? <GroupRow key={p.id} p={p} number={personaNumbers.get(p.id)} order={groupSelected.indexOf(p.id)} disabled={groupSelected.indexOf(p.id) < 0 && groupSelected.length >= GROUP_MAX} onToggle={toggleGroup} />
          : <PickRow key={p.id} p={p} number={personaNumbers.get(p.id)} leaderId={leaderId} pickedId={pickedId} onPick={setPickedId} />)}

        {/* Вход в мультивыбор группового чата: нужно ≥2 персоны (как у CompanionSelector) */}
        {!groupMode && onCreateGroup && personas.length >= 2 && (
          <button type="button" data-testid="group-entry" onClick={() => setGroupMode(true)} style={groupEntryStyle}>
            <Users size={ICON_SIZE.md} strokeWidth={ICON_STROKE} style={{ flexShrink: 0 }} />
            Групповой чат…
          </button>
        )}
      </div>
    </MobileSheet>
  );
}

// Заголовок группы в списке
function GroupHeader({ text }: { text: string }) {
  return (
    <div style={{
      padding: '7px 2px 3px', fontSize: FS.xs, fontWeight: 700, color: C.textMuted,
      textTransform: 'uppercase', letterSpacing: '0.06em', fontFamily: FONT.sans,
    }}>{text}</div>
  );
}

// Строка выбора персоны 56: аватар 32, «Роль (Имя)», выбранная — фон и галочка;
// руководитель подписан «· по умолчанию». Тап только отмечает — подтверждение в подвале.
function PickRow({ p, number, leaderId, pickedId, onPick }: {
  p: Persona; number?: number; leaderId?: string | null; pickedId?: string; onPick: (id: string) => void;
}) {
  const active = p.id === pickedId;
  return (
    <button
      type="button"
      data-testid="persona-row"
      data-persona-id={p.id}
      aria-pressed={active}
      onClick={() => onPick(p.id)}
      style={{
        ...rowStyle,
        background: active ? C.bgSelected : 'transparent',
      }}
    >
      <PersonaAvatar persona={p} size={32} />
      <span style={{ flex: 1, minWidth: 0 }}>
        <span style={{
          display: 'block', fontSize: FS.base, fontWeight: active ? 700 : 600, color: C.textHeading,
          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        }}>
          {personaLabel(p, number)}
        </span>
      </span>
      {p.id === leaderId && (
        <span style={{ fontSize: FS.xs, color: C.textMuted, flexShrink: 0 }}>· по умолчанию</span>
      )}
      {active && <Check size={18} strokeWidth={2.5} style={{ color: C.accent, flexShrink: 0 }} />}
    </button>
  );
}

// Строка мультивыбора 56: номер порядка в круге 20 вместо галочки — видно, кто ведёт;
// у первой подписи «ведёт разговор». После восьми отметок остальные выключены.
function GroupRow({ p, number, order, disabled, onToggle }: {
  p: Persona; number?: number; order: number; disabled: boolean; onToggle: (id: string) => void;
}) {
  const marked = order >= 0;
  return (
    <button
      type="button"
      data-testid="persona-row"
      data-persona-id={p.id}
      aria-pressed={marked}
      disabled={disabled}
      onClick={() => onToggle(p.id)}
      style={{ ...rowStyle, opacity: disabled ? 0.5 : 1 }}
    >
      <span style={{
        width: 20, height: 20, borderRadius: R.full, flexShrink: 0,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        background: marked ? C.accent : 'transparent',
        border: marked ? 'none' : `1.5px solid ${C.border}`,
        color: C.onAccent, fontSize: FS.xs, fontWeight: 700, fontFamily: FONT.sans,
      }}>
        {marked ? order + 1 : ''}
      </span>
      <PersonaAvatar persona={p} size={32} />
      <span style={{
        flex: 1, minWidth: 0, fontSize: FS.base, fontWeight: marked ? 700 : 600, color: C.textHeading,
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      }}>
        {personaLabel(p, number)}
        {order === 0 && <span style={{ color: C.textMuted, fontWeight: 400 }}> · ведёт разговор</span>}
      </span>
    </button>
  );
}

// Строки 56 (primitives.md): цель не меньше 56, аватар слева, подпись в одну строку.
const rowStyle: React.CSSProperties = {
  display: 'flex', alignItems: 'center', gap: SP.md, width: '100%', textAlign: 'left',
  minHeight: 56, boxSizing: 'border-box',
  border: 'none', borderRadius: R.lg,
  padding: '8px 12px', cursor: 'pointer', fontFamily: FONT.sans,
};
const groupEntryStyle: React.CSSProperties = {
  ...rowStyle,
  marginTop: 2, borderTop: `1px solid ${C.divider}`, borderRadius: 0,
  color: C.textSecondary, fontSize: FS.base, fontWeight: 600,
};
const emptyStyle: React.CSSProperties = {
  fontSize: FS.sm, color: C.textMuted, lineHeight: 1.5, padding: `${SP.sm}px 4px`,
};
