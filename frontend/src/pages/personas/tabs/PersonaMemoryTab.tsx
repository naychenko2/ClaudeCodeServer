// Вкладка «Память» студии персоны (макет personas-canvas, memories): рабочий фокус,
// личная память и точки входа в смежные подсистемы (общая память команды, заметки).
//
// Редактор памяти НЕ заменяется: список, фильтры, добавление/правка/забывание и
// «в заметку» живёт в действующем PersonaMemoryPanel (features/personas) — вкладка
// встраивает его как есть и передаёт роль/проект, чтобы его собственные per-action
// гейты (memoryWrite/memoryNote) работали. Здесь добавлены только фокус и входы.

import { useCallback, useEffect, useState } from 'react';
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
  // Рабочий фокус: 204 без фокуса → null (контракт api.personas.focus)
  const [focus, setFocus] = useState<PersonaWorkingFocus | null | undefined>(undefined);

  const loadFocus = useCallback(async () => {
    try {
      const f = await api.personas.focus(persona.id);
      setFocus(f ?? null);
    } catch {
      setFocus(null);
    }
  }, [persona.id]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- начальная загрузка фокуса персоны
    setFocus(undefined);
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
      {focus === undefined ? (
        <div style={{ fontSize: FS.base, color: C.textMuted, fontFamily: FONT.sans, marginTop: SP.xs }}>Загружаю…</div>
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