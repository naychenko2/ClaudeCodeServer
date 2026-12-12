// Вкладки студии персоны (макет docs/mockups/personas-canvas, раздел «Персоны»):
// чистая модель — состав вкладок и права per-action. Без React: проверяется юнит-тестами.
//
// Права — НЕ единый флаг «читатель/админ», а карта по каждому действию из матрицы
// personaRights.canPersona (фича shared-projects-personas-cut, §2 разреза). Каждая вкладка
// получает готовую карту и гейтирует свой контрол своим действием; новое действие над
// персоной добавляется в PersonaAction и сюда — второй точки нет.

import type { Persona, Project } from '../../../types';
import { canPersona } from '../../../features/personas/personaRights';

// Вкладки студии персоны по макету. 'models' — «Модели и цепочки» (серверное превью),
// 'memory' — «Память», 'tasks' — «Задачи», 'automation' — «Проактивность», 'rights' —
// effective-права и точки входа смежных редакторов. 'bindings' — «Умения и привязки»
// (действующая панель PersonaBindingsPanel): вкладка маршрутов студийной визитки —
// в STUDIO_TAB_ORDER макета не входит, контейнер рендерит только переданные id.
export type StudioTabId = 'bindings' | 'models' | 'memory' | 'tasks' | 'automation' | 'rights';

export interface StudioTabDef {
  id: StudioTabId;
  label: string;
  // data-testid вкладки — для сверки «смена вкладки не сбрасывает черновик»
  testId: string;
}

export const STUDIO_TABS: Record<StudioTabId, StudioTabDef> = {
  bindings: { id: 'bindings', label: 'Умения и привязки', testId: 'studio-tab-bindings' },
  models: { id: 'models', label: 'Модели и цепочки', testId: 'studio-tab-models' },
  memory: { id: 'memory', label: 'Память', testId: 'studio-tab-memory' },
  tasks: { id: 'tasks', label: 'Задачи', testId: 'studio-tab-tasks' },
  automation: { id: 'automation', label: 'Проактивность', testId: 'studio-tab-automation' },
  rights: { id: 'rights', label: 'Права', testId: 'studio-tab-rights' },
};

// Порядок вкладок студии (макет:sections) — контейнер рисует стрип по нему,
// пропуская id, которых не попросили.
export const STUDIO_TAB_ORDER: StudioTabId[] = ['models', 'memory', 'tasks', 'automation', 'rights'];

// Действия студии, по которым вкладка решает показывать контрол. Это ПОДМНОЖЕСТВО
// полного списка PersonaAction: студия не трогает удаление, makeLead и прочие действия
// оболочек — им место в соответствующих экранах.
export type StudioAction =
  | 'editCard' | 'editModelTier' | 'automation'
  | 'memoryWrite' | 'memoryNote'
  | 'bindingWrite' | 'skills' | 'bindingMcpPlugin';

export const STUDIO_ACTIONS: StudioAction[] = [
  'editCard', 'editModelTier', 'automation',
  'memoryWrite', 'memoryNote',
  'bindingWrite', 'skills', 'bindingMcpPlugin',
];

// Карта прав per-action для просмотрщика студии. Считается ОДИН раз в контейнере
// (единая точка — как и в остальной студии: все компоненты гейтят здесь, а не по своему
// признаку). Ключей ровно столько, сколько действий студии: единого `canEdit` нет.
export type StudioRights = Record<StudioAction, boolean>;

export function buildStudioRights(
  role: Parameters<typeof canPersona>[0],
  project: Pick<Project, 'childSubjectId'> | null,
): StudioRights {
  const out = {} as StudioRights;
  for (const a of STUDIO_ACTIONS) out[a] = canPersona(role, a, project);
  return out;
}

// Подпись действия для таблицы прав (вкладка «Права»): глагол от лица человека.
export const STUDIO_ACTION_LABELS: Record<StudioAction, string> = {
  editCard: 'Править карточку персоны',
  editModelTier: 'Менять модели и уровни',
  automation: 'Править проактивность',
  memoryWrite: 'Записывать в память персоны',
  memoryNote: 'Превращать записи памяти в заметки',
  bindingWrite: 'Править умения и привязки',
  skills: 'Устанавливать навыки',
  bindingMcpPlugin: 'Выдавать MCP-серверы и навыки плагинов',
};

// Читаемая зона персоны: у проектной — её проект (или null, если списка проектов нет:
// матрица тогда решается одной ролью), у глобальной — null.
export function studioProject(
  persona: Pick<Persona, 'projectId'>,
  projects: readonly Pick<Project, 'id' | 'childSubjectId'>[],
): Pick<Project, 'childSubjectId'> | null {
  return projects.find(p => p.id === persona.projectId) ?? null;
}