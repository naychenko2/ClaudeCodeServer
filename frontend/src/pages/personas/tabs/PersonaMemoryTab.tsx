// Вкладка «Память» студии персоны (макет personas-canvas, memories): рабочий фокус,
// личная память и точки входа в смежные подсистемы (общая память команды, заметки).
//
// Редактор памяти НЕ заменяется: список, фильтры, добавление/правка/забывание и
// «в заметку» живёт в действующем PersonaMemoryPanel (features/personas) — вкладка
// встраивает его как есть и передаёт роль/проект, чтобы его собственные per-action
// гейты (memoryWrite/memoryNote) работали. Здесь добавлены только фокус и входы.

import { useCallback, useEffect, useRef, useState } from 'react';
import { NotebookPen, Users } from 'lucide-react';
import { ICON_SIZE, ICON_STROKE } from '../../../components/ui/icons';
import type { Persona, PersonaWorkingFocus, Project, ProjectRoleView } from '../../../types';
import { api } from '../../../lib/api';
import { C, FONT, FS, R, SP } from '../../../lib/design';
import { showToast } from '../../../lib/toast';
import { PersonaMemoryPanel } from '../../../features/personas/PersonaMemoryPanel';
import type { StudioRights } from './studioTabsModel';

export function PersonaMemoryTab({ persona, role, project, isMobile, rights, onOpenTeamMemory, onOpenNotes }: {
  persona: Persona;
  // Роль/проект просмотра — пробрасываются в PersonaMemoryPanel (его гейты per-action)
  role?: ProjectRoleView | null;
  project?: Pick<Project, 'childSubjectId'> | null;
  isMobile?: boolean;
  rights: StudioRights;
  // Точки входа в смежные подсистемы (не заменяются): память команды проекта, заметки
  onOpenTeamMemory?: () => void;
  onOpenNotes?: () => void;
}) {
  // Рабочий фокус: 204 без фокуса → null (контракт api.personas.focus). undefined —
  // ещё грузится; focusError (R2-5) — загрузка упала: это НЕ «фокус не задан»
  const [focus, setFocus] = useState<PersonaWorkingFocus | null | undefined>(undefined);
  const [focusError, setFocusError] = useState(false);
  // Поколение загрузки (R2-6): каждый loadFocus берёт снимок на входе; поздний ответ
  // прежней персоны приходит с другим поколением и отбрасывается — состояние новой
  // персоны не перетирается.
  const genRef = useRef(0);

  const loadFocus = useCallback(async () => {
    const gen = ++genRef.current;
    try {
      const f = await api.personas.focus(persona.id);
      if (genRef.current !== gen) return;
      setFocus(f ?? null);
      setFocusError(false);
    } catch {
      if (genRef.current !== gen) return;
      setFocusError(true);
    }
  }, [persona.id]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- начальная загрузка фокуса персоны
    setFocus(undefined);
    setFocusError(false);
    void loadFocus();
  }, [loadFocus]);

  // Сброс фокуса — запись в память персоны (WriteContent): гейт memoryWrite per-action
  const clearFocus = async () => {
    try {
      await api.personas.clearFocus(persona.id);
      setFocus(null);
    } catch {
      showToast('Память', 'Не удалось сбросить фокус.');
    }
  };

  const focusBlock = (
    <div data-testid="memory-focus" style={{
      border: `1px solid ${C.border}`, background: C.bgWhite, borderRadius: R.xl,
      padding: `${SP.md}px ${SP.lg}px`,
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm, flexWrap: 'wrap' }}>
        <span style={{ fontFamily: FONT.sans, fontSize: FS.sm, fontWeight: 700, color: C.textSecondary }}>
          Рабочий фокус
        </span>
        <span style={{ flex: 1 }} />
        {focus && rights.memoryWrite && (
          <button type="button" onClick={() => void clearFocus()} data-testid="memory-focus-clear" style={entryBtn(isMobile)}>
            Сбросить
          </button>
        )}
      </div>
      {focus === undefined && !focusError ? (
        <div style={{ fontSize: FS.base, color: C.textMuted, fontFamily: FONT.sans, marginTop: SP.xs }}>Загружаю…</div>
      ) : focusError ? (
        // Ошибка загрузки (R2-5) — своя строка с повтором, а не «фокус не задан»:
        // состояние неизвестно, а не пусто
        <div data-testid="memory-focus-error" style={{ marginTop: SP.xs, fontFamily: FONT.sans, fontSize: FS.base, color: C.textMuted }}>
          Не удалось загрузить фокус.
          <button type="button" onClick={() => void loadFocus()} data-testid="memory-focus-retry" style={retryBtn}>
            Повторить
          </button>
        </div>
      ) : focus ? (
        <div style={{ marginTop: SP.xs, fontFamily: FONT.sans }}>
          <div style={{ fontSize: FS.base, color: C.textPrimary, lineHeight: 1.5 }}>{focus.what}</div>
          {focus.nextStep && (
            <small style={{ display: 'block', fontSize: FS.sm, color: C.textSecondary, marginTop: 2 }}>
              Следующий шаг: {focus.nextStep}
            </small>
          )}
        </div>
      ) : (
        <div style={{ fontSize: FS.base, color: C.textMuted, fontFamily: FONT.sans, marginTop: SP.xs }}>
          Фокус не задан.
        </div>
      )}
    </div>
  );

  // Панель памяти выключена — честное состояние вместо пустого списка
  if (!persona.memoryEnabled) {
    return (
      <div data-testid="memory-tab" style={{ display: 'flex', flexDirection: 'column', gap: SP.lg }}>
        {focusBlock}
        <div data-testid="memory-disabled" style={{
          border: `1px dashed ${C.border}`, borderRadius: R.xl, padding: SP.xl,
          textAlign: 'center', fontFamily: FONT.sans, fontSize: FS.base, color: C.textMuted,
        }}>
          Долгая память выключена — персона не запоминает разговоры между сессиями.
          Включается в профиле персоны.
        </div>
      </div>
    );
  }

  return (
    <div data-testid="memory-tab" style={{ display: 'flex', flexDirection: 'column', gap: SP.lg, minWidth: 0 }}>
      {focusBlock}

      {/* Точки входа в смежные подсистемы — только входы и подписи, без замены */}
      <div style={{ display: 'flex', gap: SP.sm, flexWrap: 'wrap' }}>
        {persona.projectId && onOpenTeamMemory && (
          <button type="button" onClick={onOpenTeamMemory} data-testid="memory-open-team" style={entryBtn(isMobile)}>
            <Users size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
            Память команды
          </button>
        )}
        {onOpenNotes && (
          <button type="button" onClick={onOpenNotes} data-testid="memory-open-notes" style={entryBtn(isMobile)}>
            <NotebookPen size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
            Заметки
          </button>
        )}
      </div>

      {/* Действующий редактор памяти — встраивается как есть (гейты внутри, per-action) */}
      <div style={{ minHeight: 0, flex: 1 }}>
        <PersonaMemoryPanel
          persona={persona}
          embedded
          isMobile={!!isMobile}
          role={role ?? null}
          project={project ?? null}
        />
      </div>
    </div>
  );
}

const entryBtn = (isMobile?: boolean): React.CSSProperties => ({
  display: 'inline-flex', alignItems: 'center', gap: 6,
  border: `1px solid ${C.border}`, background: 'transparent', color: C.textHeading,
  borderRadius: R.lg, padding: isMobile ? '9px 12px' : '5px 11px',
  fontFamily: FONT.sans, fontSize: FS.sm, fontWeight: 600, cursor: 'pointer',
  minHeight: isMobile ? 40 : undefined,
});

// Ссылка-повтор в строке ошибки фокуса — тот же вид, что «Повторить» у строки превью
const retryBtn: React.CSSProperties = {
  display: 'inline-flex', alignItems: 'center', gap: 5,
  border: 'none', background: 'transparent', color: C.accent, cursor: 'pointer',
  fontFamily: FONT.sans, fontSize: FS.sm, fontWeight: 600, padding: 0, marginLeft: SP.sm,
};