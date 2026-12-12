// Вкладки студии персоны (макет docs/mockups/personas-canvas): контейнер вкладок
// «Модели и цепочки / Память / Задачи / Проактивность / Права» для страницы персоны.
//
// ДВЕ инварианты контейнера:
// 1. СМЕНА ВКЛАДКИ НЕ СБРАСЫВАЕТ ЧЕРНОВИК — все вкладки смонтированы одновременно,
//    неактивная просто скрыта (display:none). Состояние полей, фильтров и поиска
//    переживает переключение в обе стороны без общего стора черновиков.
// 2. ПРАВА — per-action. Здесь ОДИН раз строится карта buildStudioRights
//    (personaRights.canPersona), каждая вкладка гейтит свой контрол своим действием;
//    единого флага «читатель/админ» в студии нет.
//
// Оболочка (какие вкладки показывать, куда вести точки входа) — решение вызывающего
// экрана студии: контейнер рендерит переданный список вкладок и пробрасывает колбэки.

import { useMemo, useState, type ReactNode } from 'react';
import type { Persona, Project, ProjectRoleView } from '../../../types';
import { C, FONT, FS, R, SP } from '../../../lib/design';
import { specialtyLabel, specialtyOf, useSpecialtyCatalog } from '../../../lib/specialties';
import { personaLabel } from '../../../lib/personas';
import { PersonaAvatar } from '../../../features/personas/PersonaAvatar';
import {
  STUDIO_TABS, STUDIO_TAB_ORDER, buildStudioRights, studioProject, type StudioTabId,
} from './studioTabsModel';
import { PersonaBindingsPanel } from '../../../features/personas/PersonaBindingsPanel';
import { PersonaModelsTab } from './PersonaModelsTab';
import { PersonaMemoryTab } from './PersonaMemoryTab';
import { PersonaTasksTab } from './PersonaTasksTab';
import { PersonaAutomationTab } from './PersonaAutomationTab';
import { PersonaRightsTab } from './PersonaRightsTab';

export interface StudioTabCallbacks {
  // Модели: вход в настройки моделей персоны (форма) и в редактор расходов
  onOpenModelsEditor?: () => void;
  onOpenSpend?: () => void;
  // Память: общая память команды, заметки
  onOpenTeamMemory?: () => void;
  onOpenNotes?: () => void;
  // Права: редактор прав формы, MCP-реестр, навыки
  onOpenEditRights?: () => void;
  onOpenMcp?: () => void;
  onOpenSkills?: () => void;
}

export function PersonaStudioTabs({ persona, accent, projects, role, isMobile, tabs, activeTab, onActiveTab, callbacks }: {
  persona: Persona;
  // Цвет персоны (разрезолвленный) — пробрасывается в панель проактивности
  accent: string;
  // Список проектов контекста: из него берутся myRole-матрица и маркер проекта-предмета
  projects: Project[];
  // Роль зрителя в проекте персоны (personaRole вызывающего); null — как владелец
  role: ProjectRoleView | null;
  isMobile?: boolean;
  // Какие вкладки показывать (по умолчанию — все по порядку макета)
  tabs?: StudioTabId[];
  // Управляемая вкладка (маршруты студии: диплинк /automation, кнопки «Разделы
  // персоны» визитки): если задана — активна она, клики по стрипу отдаются вызывающему
  activeTab?: StudioTabId;
  onActiveTab?: (id: StudioTabId) => void;
  callbacks?: StudioTabCallbacks;
}) {
  const cb = callbacks ?? {};
  const [internal, setActive] = useState<StudioTabId>(activeTab ?? tabs?.[0] ?? 'models');

  // Права — одна карта на студию (per-action), пересчёт при смене персоны/роли
  const project = useMemo(() => studioProject(persona, projects), [persona.projectId, projects]);
  const rights = useMemo(() => buildStudioRights(role, project), [role, project]);

  // Имя роли персоны для подписей источников превью («от специальности «…»»)
  const specialtyCatalog = useSpecialtyCatalog();
  const specialtyKey = specialtyOf(persona);
  const specialtyName = specialtyKey !== 'none' ? specialtyLabel(specialtyCatalog, specialtyKey) : undefined;

  const visible = (tabs ?? STUDIO_TAB_ORDER).filter(id => STUDIO_TABS[id]);
  const desired = activeTab ?? internal;
  const current = visible.includes(desired) ? desired : visible[0];

  return (
    <div data-testid="studio-tabs" style={{ display: 'flex', flexDirection: 'column', gap: SP.lg, minWidth: 0 }}>
      {/* Визитка вкладки-контейнера: кто и где */}
      <div style={{ display: 'flex', alignItems: 'center', gap: SP.md }}>
        <PersonaAvatar persona={persona} size={isMobile ? 44 : 52} />
        <div style={{ minWidth: 0 }}>
          <div style={{
            fontFamily: FONT.serif, fontSize: isMobile ? FS.lg : FS.xl, fontWeight: 600,
            color: C.textHeading, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          }}>
            {personaLabel(persona)}
          </div>
          <div style={{ fontSize: FS.sm, color: C.textMuted, fontFamily: FONT.sans }}>@{persona.handle}</div>
        </div>
      </div>

      {/* Стрип вкладок */}
      <div role="tablist" aria-label="Разделы персоны" style={{
        display: 'flex', gap: 0, flexWrap: 'wrap',
        background: C.bgSelected, borderRadius: R.lg, padding: 3,
      }}>
        {visible.map(id => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={current === id}
            data-testid={STUDIO_TABS[id].testId}
            onClick={() => { if (onActiveTab) onActiveTab(id); else setActive(id); }}
            style={{
              flex: '1 1 auto', minHeight: isMobile ? 40 : 28,
              border: 'none', borderRadius: R.md, cursor: 'pointer',
              background: current === id ? C.bgWhite : 'transparent',
              color: current === id ? C.textHeading : C.textSecondary,
              boxShadow: current === id ? '0 1px 3px rgba(60, 50, 35, 0.12)' : 'none',
              fontFamily: FONT.sans, fontSize: isMobile ? FS.sm : FS.base, fontWeight: 600,
              padding: `${SP.xs}px ${SP.md}px`, whiteSpace: 'nowrap',
            }}
          >
            {STUDIO_TABS[id].label}
          </button>
        ))}
      </div>

      {/* Тело: ВСЕ вкладки смонтированы, неактивные скрыты — черновик переживает смену.
          aria-hidden скрывает неактивные от скринридера, но не размонтирует */}
      <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
        {visible.map(id => (
          <div
            key={id}
            role="tabpanel"
            aria-label={STUDIO_TABS[id].label}
            hidden={current !== id}
            style={current === id ? { display: 'flex', flexDirection: 'column', gap: SP.lg, minWidth: 0 } : { display: 'none' }}
          >
            {renderTab(id, persona, accent, projects, role, project, isMobile, rights, specialtyName, cb)}
          </div>
        ))}
      </div>
    </div>
  );
}

function renderTab(
  id: StudioTabId,
  persona: Persona,
  accent: string,
  projects: Project[],
  role: ProjectRoleView | null,
  project: Pick<Project, 'childSubjectId'> | null,
  isMobile: boolean | undefined,
  rights: ReturnType<typeof buildStudioRights>,
  specialtyName: string | undefined,
  cb: StudioTabCallbacks,
): ReactNode {
  switch (id) {
    case 'bindings':
      // «Умения и привязки» — действующая панель студии персоны (вкладки-маршруты
      // визитки студии): карточки привязок «источник + правило»
      return <PersonaBindingsPanel persona={persona} projects={projects} accent={accent} isMobile={isMobile ?? false} />;
    case 'models':
      return (
        <PersonaModelsTab
          persona={persona}
          specialtyName={specialtyName}
          isMobile={isMobile}
          rights={rights}
          onOpenModelsEditor={cb.onOpenModelsEditor}
          onOpenSpend={cb.onOpenSpend}
        />
      );
    case 'memory':
      return (
        <PersonaMemoryTab
          persona={persona}
          role={role}
          project={project}
          isMobile={isMobile}
          rights={rights}
          onOpenTeamMemory={cb.onOpenTeamMemory}
          onOpenNotes={cb.onOpenNotes}
        />
      );
    case 'tasks':
      return <PersonaTasksTab persona={persona} isMobile={isMobile} />;
    case 'automation':
      return (
        <PersonaAutomationTab
          persona={persona}
          projects={projects}
          accent={accent}
          isMobile={isMobile}
          rights={rights}
        />
      );
    case 'rights':
      return (
        <PersonaRightsTab
          persona={persona}
          isMobile={isMobile}
          rights={rights}
          onOpenEditRights={cb.onOpenEditRights}
          onOpenMcp={cb.onOpenMcp}
          onOpenSkills={cb.onOpenSkills}
        />
      );
  }
}