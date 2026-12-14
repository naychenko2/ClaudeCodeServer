// Вкладка «Проактивность» студии персоны (макет personas-canvas, panelP active===2):
// правила «событие → действие» (шесть событий, действие, условие, время жизни чата,
// пауза). Полный редактор живёт в действующем PersonaAutomationPanel (features/personas)
// со своими per-action гейтами (W3-F1g) — вкладка не заменяет его, а встраивает;
// права map'а студии (rights.automation) используются оболочкой для подписи-предупреждения.

import type { Persona, Project } from '../../../types';
import { C, FONT, FS, R, SP } from '../../../lib/design';
import { PersonaAutomationPanel } from '../../../features/personas/PersonaAutomationPanel';
import type { StudioRights } from './studioTabsModel';

export function PersonaAutomationTab({ persona, projects, accent, isMobile, rights }: {
  persona: Persona;
  projects: Project[];
  accent: string;
  isMobile?: boolean;
  rights: StudioRights;
}) {
  return (
    <div data-testid="automation-tab" style={{ display: 'flex', flexDirection: 'column', gap: SP.sm, height: '100%', minHeight: 0 }}>
      {/* Подпись-предупреждение, когда действие закрыто этой роли (бэк откажет сам —
          409/403; фронт лишь не обещает контроля, который провалится) */}
      {!rights.automation && (
        <div data-testid="automation-readonly-hint" style={{
          border: `1px solid ${C.border}`, background: C.bgPanel, borderRadius: R.xl,
          padding: `${SP.sm}px ${SP.md}px`, fontFamily: FONT.sans, fontSize: FS.sm, color: C.textSecondary,
        }}>
          Проактивность этой персоны правит владелец (или куратор проекта-предмета) —
          вы видите правила, но не можете их менять.
        </div>
      )}
      <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        <PersonaAutomationPanel persona={persona} projects={projects} accent={accent} isMobile={isMobile} />
      </div>
    </div>
  );
}