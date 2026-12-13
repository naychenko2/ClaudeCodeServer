// Шаг 6 «Проактивность»: панель автоматизации студии как есть — шесть событий,
// действие, условие и срок жизни чата. Шаг можно пропустить: правила настраиваются позже.

import type { Persona, Project } from '../../../../types';
import { SP } from '../../../../lib/design';
import { PersonaAutomationPanel } from '../../../../features/personas/PersonaAutomationPanel';
import { StepHead } from './StartStep';

export interface AutomationStepProps {
  persona: Persona;
  projects: Project[];
  accent: string;
  isMobile: boolean;
}

export function AutomationStep({ persona, projects, accent, isMobile }: AutomationStepProps) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: SP.lg }}>
      <StepHead
        title="Проактивность"
        subtitle="Персона сама реагирует на события — можно пропустить и настроить позже."
      />
      <PersonaAutomationPanel persona={persona} projects={projects} accent={accent} isMobile={isMobile} />
    </div>
  );
}
