// Точка прав по персоне общего проекта (W3-F1a): чистая логика «что можно этому человеку
// с этой персоной» по матрице §2 разреза docs/research/shared-projects-personas-cut-2026-11.md.
// Без React — проверяется юнит-тестами. Право решает бэк (ResolvePersona и [ProjectScope]
// с правом); фронт лишь не обещает того, что бэк откажет. Все компоненты F1b–F1i
// проверяют здесь, в одном месте, а не по своему контролу.

import type { Persona, Project, ProjectRoleView, Session } from '../../types';

// Роль текущего человека в проекте, к которому относится персона. Источник — только
// project.myRole (контракт соседей: своей логики «владелец ли» по ownerId не заводим).
// Нет проекта, нет projectId или нет myRole (обычный проект и старый бэк) → null,
// что читается как «как владелец»: старый бэк разрешал вызывающему всё.
export function personaRole(
  persona: Pick<Persona, 'projectId'>,
  projects: readonly Pick<Project, 'id' | 'myRole'>[],
): ProjectRoleView | null {
  return projects.find((p) => p.id === persona.projectId)?.myRole ?? null;
}

// Проект персоны — контекст матрицы прав: тот же поиск по persona.projectId, что у
// personaRole, но несёт маркер предмета. Нет проекта (своя персона / старый бэк) — null:
// обычное право строки роли, без надбавки куратора.
export function personaProject(
  persona: Pick<Persona, 'projectId'>,
  projects: readonly Pick<Project, 'id' | 'childSubjectId'>[],
): Pick<Project, 'childSubjectId'> | null {
  return projects.find((p) => p.id === persona.projectId) ?? null;
}

// Действия над персоной. Чат с персоной — RunTurn (открыт редактору); всё остальное —
// карточка, её память, привязки, ИИ-сборка команды, создание проектной персоны, поля
// зоны/доступа (отдельно от модели и уровней — с КП-Ф1 их права разошлись: бэк открывает
// куратору проекта-предмета модель и уровни, зону и права держит владельцем), удаление,
// руководитель проекта, автоматика, MCP/плагин-привязки, навыки, память↔заметка и правка
// привязки к цели вне проекта. Новое действие над персоной — сюда, а не в вызывающий
// компонент.
export type PersonaAction =
  | 'chat' | 'editCard' | 'createPersona' | 'editModelTier' | 'editZoneAccess' | 'delete' | 'makeLead' | 'automation'
  | 'memoryWrite' | 'memoryNote' | 'bindingWrite' | 'bindingMcpPlugin' | 'skills' | 'aiTeam'
  | 'bindingForeignTarget';

// Действия, открытые редактору: только чат с персоной (решение Андрея 12.11); правка
// карточки, памяти, привязок, ИИ-сборка команды и создание проектной персоны — владелец.
const EDITOR_ACTIONS: readonly PersonaAction[] = ['chat'];

// Надбавка проекта-предмета его куратору-редактору: карточка, модель и уровни, память,
// привязки и умения — ровно те двери, что на бэке под ConfigurePersonas проходят без
// границы И10 (PersonasController.Update/Remember/UpdateMemory/AddBinding,
// SkillsController; ADR-041 ред. 7, решение 72 + КП-Б1). Остальные действия закрыты по
// ДВУМ разным причинам, и различать их обязательно: «откажет бэк» и «держим сами» дают
// разные последствия для правки этой таблицы.
// Бэк отказывает сам: editZoneAccess — 403 owner_settings (PersonasController.cs:429-430);
// makeLead — 409: руководителя предмета ставит его профиль (там же, :562-564); automation —
// 409: проактивный ход репетитора шёл бы вне детского чата (там же, :1261-1263); delete —
// 409 только руководителю, инертные персоны бэк удаляет свободно (там же, :538-541;
// ADR-041 ред. 69); bindingMcpPlugin — 403: MCP-серверы и навыки плагинов выдаёт только
// владелец проекта (PersonaBindingsService.cs:1343-1344); bindingForeignTarget — 400:
// участник привязывает персону только к данным этого проекта (там же, :1346-1347).
// Бэк разрешает, но в детском проекте держим за владельцем (решение постановки КП):
// createPersona и aiTeam — состав команды задаёт провижн предмета; delete инертных персон —
// в матрице нет признака руководителя, поэтому за владельцем.
// Открыть куратору строку из первой группы — не «правка в одну строку»: UI предложит
// действие, а бэк ответит 403/400/409.
const CURATOR_ACTIONS: readonly PersonaAction[] = [
  'editCard', 'editModelTier', 'memoryWrite', 'memoryNote', 'bindingWrite', 'skills',
];

// Можно ли это действие над проектной персоной: нет роли (обычный проект и старый бэк)
// и владелец — всё; читатель — ничего (у него нет RunTurn); редактор — только чат.
// Третий параметр — проект персоны (целиком или { childSubjectId }): роль решает не всё —
// проект-предмет даёт куратору ConfigurePersonas (ADR-041 ред. 7, решение 72): его
// редактор правит персону-репетитора штатными дверями персон. Обычный общий проект
// (маркера нет) — как раньше.
export function canPersona(
  role: ProjectRoleView | null,
  action: PersonaAction,
  project?: Pick<Project, 'childSubjectId'> | null,
): boolean {
  if (!role || role === 'owner') return true;
  if (role === 'reader') return false;
  if (EDITOR_ACTIONS.includes(action)) return true;
  if (project?.childSubjectId) return CURATOR_ACTIONS.includes(action);
  return false;
}

// Смена собеседника в чате (матрица §3.2): владелец — в любом чате проекта; редактор —
// только в чате, который создал сам (автор — session.createdByUserId); читатель — ни в каком.
// Нет роли (обычный проект и старый бэк) — разрешено, как было.
export function canChangeCompanion(
  project: Pick<Project, 'myRole'> | null | undefined,
  session: Pick<Session, 'createdByUserId'> | null | undefined,
  meId: string,
): boolean {
  const role = project?.myRole;
  if (!role || role === 'owner') return true;
  if (role === 'reader') return false;
  return session?.createdByUserId === meId;
}
