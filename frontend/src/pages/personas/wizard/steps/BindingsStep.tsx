// Шаг 5 «Умения и правила»: единый редактор привязок студии как есть.
// Все девять типов (проект, папка или файл, знания проекта, заметки, инструмент,
// навык, плагин, команда проекта, задачи проекта) доступны из степпера
// «Добавить привязку» — мастер не урезает редактор и не пересобирает его заново.

import type { Persona, Project } from '../../../../types';
import { SP } from '../../../../lib/design';
import { PersonaBindingsPanel } from '../../../../features/personas/PersonaBindingsPanel';
import { StepHead } from './StartStep';

export interface BindingsStepProps {
  persona: Persona;
  projects: Project[];
  accent: string;
  isMobile: boolean;
}

export function BindingsStep({ persona, projects, accent, isMobile }: BindingsStepProps) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: SP.lg }}>
      <StepHead
        title="Умения и правила"
        subtitle="Что персона знает и к каким источникам обращается — можно пропустить и настроить позже."
      />
      <PersonaBindingsPanel persona={persona} projects={projects} accent={accent} isMobile={isMobile} />
    </div>
  );
}
