// Строка персоны в каталоге студии: примитив ui/ListRow (шаг D, М1) — аватар 32,
// имя FS.base/600, подпись (роль) FS.sm. Действия строки (шаг F): меню «⋮» /
// правый клик / Shift+F10 (триггеры сам примитив) — «Новая персона»,
// «Дублировать», «Переименовать» (F2, поле на месте), «Удалить…». Права
// пунктов закрыты ТОЙ ЖЕ матрицей canPersona (personaRights, И1): у читателя
// проекта без 'editCard' «⋮» не рисуется вовсе (readOnly строки).
//
// Обёртка с data-persona-id — якорь выбора строки (e2e и тесты студии кликают
// узел по нему): в настоящем браузере клик по обёртке приходит в координатах
// строки-ребёнка и всплывает до её onClick — второй обработчик не дублируем.
import { useRef, useState } from 'react';
import { CheckCircle2, Copy, Pencil, Plus, Trash2 } from 'lucide-react';
import type { Persona } from '../../../types';
import { C, FONT, FS, R, SHADOW, SP } from '../../../lib/design';
import { ICON_SIZE, ICON_STROKE } from '../../../components/ui/icons';
import { ListRow } from '../../../components/ui/ListRow';
import { Menu, MenuItem, MenuSep } from '../../../components/ui/Menu';
import { personaTitleLines } from '../../../lib/personaDisplay';
import { PersonaAvatar } from '../../../components/personas/PersonaAvatar';

// Права действий строки — результат canPersona по матрице personaRights (И1)
export interface PersonaRowRights {
  // '⋮', правый клик, Shift+F10 и F2 — право 'editCard'
  edit: boolean;
  // «Дублировать» — 'createPersona'
  duplicate: boolean;
  // «Удалить…» — 'delete'
  remove: boolean;
  // «Новая персона» — как «+» студии (глобальные | canCreateTeam)
  create: boolean;
}

export interface PersonaRowActions {
  rights: PersonaRowRights;
  // Пункт меню выбран: 'new' — мастер, 'duplicate' — копия, 'rename' — поле
  // на месте, 'delete' — диалог удаления. Обработчики живут в теле панели.
  onAction: (a: 'new' | 'duplicate' | 'rename' | 'delete', p: Persona) => void;
  // Переименование: true — сохранено (стор обновлён), false — ошибка показана,
  // имя возвращается из стора. Promise не отбрасывается наружу.
  onRename: (p: Persona, name: string) => Promise<boolean>;
  // Правка закрыта без сохранения (Esc или запрос с тем же/пустым именем)
  onRenameCancel: (p: Persona) => void;
  // Идёт правка этой строки (панель держит renamingId и включает его у строки)
  renaming: boolean;
}

// Поле правки имени: встаёт РОВНО на место имени (editSlot ListRow).
// Enter — сохранить, Esc — отменить, потеря фокуса — сохранить (М1).
function RenameField({ initial, onCancel, onCommit }: {
  initial: string;
  onCancel: () => void;
  onCommit: (name: string) => void;
}) {
  const [draft, setDraft] = useState(initial);
  // Хвост F (doneRef): одно завершение на правку. Запрос в полёте поле ещё
  // не размонтировано — blur (или второй Enter) после первого завершения
  // не должен повторять commit; образец — RenameField SpecialtiesStudioPage
  const done = useRef(false);
  const finish = (fn: () => void) => {
    if (done.current) return;
    done.current = true;
    fn();
  };
  return (
    <input
      type="text"
      autoFocus
      value={draft}
      onChange={e => setDraft(e.target.value)}
      onClick={e => e.stopPropagation()}
      onKeyDown={e => {
        // Enter/Escape до строки-родителя не должны доходить: гасим здесь
        if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); finish(() => onCommit(draft.trim())); }
        else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(onCancel); }
      }}
      onBlur={() => finish(() => onCommit(draft.trim()))}
      aria-label="Имя персоны"
      style={{
        width: '100%', minWidth: 0, boxSizing: 'border-box',
        fontFamily: FONT.sans, fontSize: FS.base, fontWeight: 600, color: C.textHeading,
        background: C.bgWhite, border: `1px solid ${C.accent}`, borderRadius: R.sm,
        boxShadow: SHADOW.focus, outline: 'none', padding: `0 ${SP.xs}px`,
      }}
    />
  );
}

export function PersonaRow({ persona, number, lead, current, subtitle, onOpen, isMobile, actions, onRequestActions, sheetOpen }: {
  persona: Persona;
  number?: number | null;
  // Руководитель команды / ассистент по умолчанию — галочка в строке.
  lead?: boolean;
  current?: boolean;
  // Вторая подпись вместо роли (например, зона персоны в режиме «Все»).
  subtitle?: string;
  onOpen?: () => void;
  isMobile?: boolean;
  // Действия строки (шаг F): без них строка — обычный выбор (хабы, мобильный рейл)
  actions?: PersonaRowActions;
  // Режим шторки (шаг H, М2): «⋮», правый клик, Shift+F10 и долгое нажатие зовут
  // этот колбэк вместо локального ui/Menu — экран открывает MobileSheet с теми же
  // действиями. Задан — Menu здесь не рисуется.
  onRequestActions?: () => void;
  // Шторка действий этой строки открыта (шаг H): строка подсвечена, «⋮» видна
  // и не выпадает из Tab-порядка (тот же гард К1, что у menuAnchor на десктопе)
  sheetOpen?: boolean;
}) {
  // Якорь открытого меню строки (anchor-режим ui/Menu — портал в body)
  const [menuAnchor, setMenuAnchor] = useState<DOMRect | null>(null);
  // Обёртка строки: фокус-возврат перед открытием меню (хвост D, см. onMenuOpen)
  const wrapRef = useRef<HTMLDivElement>(null);
  const lines = personaTitleLines(persona, number);
  const handle = persona.handle.startsWith('@') ? persona.handle : `@${persona.handle}`;
  const name = persona.name.trim();
  // М1: строка 1 — имя, строка 2 — роль. У персоны без имени на первое место
  // встаёт роль с номером («Дизайнер №3»), адрес — запасная подпись.
  const rowName = name || lines.primary || handle;
  // Хвост F: вторая строка — РОЛЬ. У персоны без роли personaTitleLines
  // кладёт в primary то же имя — не дублируем его, вторую строку занимает
  // адрес (у имени без роли primary === name)
  const roleLine = name && lines.primary !== name ? lines.primary : undefined;
  const rowSubtitle = subtitle ?? roleLine ?? handle;
  const renaming = actions?.renaming === true;

  const commitRename = (raw: string) => {
    if (!actions) return;
    const next = raw.trim();
    // Пустое имя или без изменения — правка закрывается без запроса
    if (!next || next === name) { actions.onRenameCancel(persona); return; }
    void actions.onRename(persona, next);
  };

  return (
    <div
      ref={wrapRef}
      data-persona-id={persona.id}
      onKeyDown={e => {
        // F2 — переименование на месте (И1: только при 'editCard'; в открытой
        // правке клавиатура работает в поле, не перехватываем)
        if (e.key === 'F2' && actions && actions.rights.edit && !actions.renaming) {
          e.preventDefault();
          actions.onAction('rename', persona);
        }
      }}
    >
      <ListRow
        avatar={<PersonaAvatar persona={persona} size={32} />}
        name={rowName}
        badge={lead ? (
          <CheckCircle2 size={16} strokeWidth={ICON_STROKE} color={C.successText} aria-label="Руководитель" />
        ) : undefined}
        subtitle={rowSubtitle}
        selected={!!current}
        // М1: открытое меню держит строку подсвеченной, а «⋮» — включённой,
        // пока мышь не вернулась к строке и меню не закрыто (эталон —
        // SpecialtiesStudioPage.tsx, menuOpen={rowMenu?.key === e.key}).
        // Шаге H к этому состоянию добавляется открытая шторка действий:
        // иначе «⋮» строки под шторкой выпадала бы из Tab-порядка (гард К1)
        menuOpen={(menuAnchor != null && !!actions) || sheetOpen === true}
        isMobile={isMobile}
        ariaLabel={`Персона: ${rowName}`}
        readOnly={!!actions && !actions.rights.edit}
        editing={renaming}
        editSlot={renaming && actions ? (
          <RenameField
            key={persona.id}
            initial={name}
            onCancel={() => { actions?.onRenameCancel(persona); }}
            onCommit={commitRename}
          />
        ) : undefined}
        onOpen={onOpen}
        // Режим шторки (шаг H): триггер меню зовёт колбэк экрана, якорь не нужен
        // (MobileSheet не позиционируется); иначе — локальный Menu с якорем.
        // Хвост D (возврат фокуса по Escape): перед открытием фокусим СТРОКУ —
        // Menu снимает opener в момент открытия и по Escape возвращает фокус
        // на него; кнопка «⋮» после коммита выключается, и фокус упал бы в
        // body, а строка — фокус-стоп (tabIndex=0), который не выключается
        onMenuOpen={actions
          ? (onRequestActions
            ? () => onRequestActions()
            : anchor => {
              const row = wrapRef.current?.querySelector('[data-testid="list-row"]') as HTMLElement | null;
              row?.focus();
              setMenuAnchor(anchor);
            })
          : undefined}
      />
      {menuAnchor && actions && !onRequestActions && (
        <Menu anchor={menuAnchor} onClose={() => setMenuAnchor(null)}>
          {actions.rights.create && (
            <MenuItem
              icon={<Plus size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />}
              label="Новая персона"
              onClick={() => { setMenuAnchor(null); actions.onAction('new', persona); }}
            />
          )}
          {actions.rights.duplicate && (
            <MenuItem
              icon={<Copy size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />}
              label="Дублировать"
              onClick={() => { setMenuAnchor(null); actions.onAction('duplicate', persona); }}
            />
          )}
          {actions.rights.edit && (
            <MenuItem
              icon={<Pencil size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />}
              label="Переименовать"
              onClick={() => { setMenuAnchor(null); actions.onAction('rename', persona); }}
            />
          )}
          {/* Разделитель — только если за ним есть пункт: у куратора проекта
              «Удалить» закрыто, висячая черта над пустотой смысла не несёт */}
          {actions.rights.remove && (
            <>
              <MenuSep />
              <MenuItem
                icon={<Trash2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />}
                label="Удалить…"
                danger
                onClick={() => { setMenuAnchor(null); actions.onAction('delete', persona); }}
              />
            </>
          )}
        </Menu>
      )}
    </div>
  );
}