// Вкладка «Задачи» студии персоны (макет personas-canvas, panelP active===4):
// назначить, выбрать исполнителя, отметить выполнение. Своего хранилища и своей
// вёрстки карточек нет — вкладка открывает ДЕЙСТВУЮЩИЙ PersonaTasksPanel
// (реальные TaskCard, NewTaskDialog, группировка по статусам). Действия над задачами
// гейтятся подсистемой задач (трекер и его права), не матрицей персон: здесь
// per-action-гейт не дублируется, чтобы не было второй точки истины.

import type { Persona } from '../../../types';
import { PersonaTasksPanel } from '../../../features/personas/PersonaTasksPanel';

export function PersonaTasksTab({ persona, isMobile }: { persona: Persona; isMobile?: boolean }) {
  return (
    <div data-testid="tasks-tab" style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <PersonaTasksPanel persona={persona} isMobile={isMobile} />
    </div>
  );
}