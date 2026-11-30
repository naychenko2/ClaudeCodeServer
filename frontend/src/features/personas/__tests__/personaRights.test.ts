import { describe, expect, it } from 'vitest';
import type { Persona, Project, ProjectRoleView, Session } from '../../../types';
import { type PersonaAction, canChangeCompanion, canPersona, personaProject, personaRole } from '../personaRights';

// Ожидаемая матрица §2 разреза, как данные: нет роли/владелец — всё; читатель — ничего;
// редактор обычного проекта — только чат (решение Андрея 12.11). Пятая колонка —
// редактор проекта-предмета (тот же myRole='editor', но проект с маркером childSubjectId):
// надбавка куратора по ADR-041 ред. 7, решение 72 — карточка, модель и уровни, память,
// привязки, умения; зона/права, удаление, руководитель, автоматика и ИИ-команда — нет
// (бэк: 409 child_subject_persona и гейт тела owner_settings).
// Таблица — 5 ролей × 15 действий = 75 проверок; новое действие в PersonaAction без
// строки здесь не скомпилируется.
const ACTIONS: PersonaAction[] = [
  'chat', 'editCard', 'createPersona', 'editModelTier', 'editZoneAccess', 'delete', 'makeLead', 'automation',
  'memoryWrite', 'memoryNote', 'bindingWrite', 'bindingMcpPlugin', 'skills', 'aiTeam',
  'bindingForeignTarget',
];

type RoleKey = 'none' | 'owner' | 'editor' | 'reader' | 'editorSubject';

const EXPECTED: Record<PersonaAction, Record<RoleKey, boolean>> = {
  chat: { none: true, owner: true, editor: true, reader: false, editorSubject: true },
  editCard: { none: true, owner: true, editor: false, reader: false, editorSubject: true },
  // Создание проектной персоны — WriteContent (§2): читателю бэк откажет; в проекте-предмете
  // состав команды задаёт владелец (провижн предмета), куратору не открыто.
  createPersona: { none: true, owner: true, editor: false, reader: false, editorSubject: false },
  // Модель и уровни — право куратора проекта-предмета (КП-Б1, ADR-041 ред. 72)
  editModelTier: { none: true, owner: true, editor: false, reader: false, editorSubject: true },
  // Зона и права (Scope/ProjectId/SphereId, профиль доступа, специальность, инструменты) —
  // только владелец, и в обычном, и в детском проекте (гейт тела owner_settings)
  editZoneAccess: { none: true, owner: true, editor: false, reader: false, editorSubject: false },
  // Удаление репетитора — 409 child_subject_persona (решение 69); инертные персоны бэк
  // разрешает, но в матрице без признака руководителя — держим за владельцем
  delete: { none: true, owner: true, editor: false, reader: false, editorSubject: false },
  makeLead: { none: true, owner: true, editor: false, reader: false, editorSubject: false },
  automation: { none: true, owner: true, editor: false, reader: false, editorSubject: false },
  memoryWrite: { none: true, owner: true, editor: false, reader: false, editorSubject: true },
  memoryNote: { none: true, owner: true, editor: false, reader: false, editorSubject: true },
  bindingWrite: { none: true, owner: true, editor: false, reader: false, editorSubject: true },
  // mcp/плагин-цели — личное пространство владельца, в детском проекте куратору не открыто
  bindingMcpPlugin: { none: true, owner: true, editor: false, reader: false, editorSubject: false },
  skills: { none: true, owner: true, editor: false, reader: false, editorSubject: true },
  aiTeam: { none: true, owner: true, editor: false, reader: false, editorSubject: false },
  // Правка привязки к цели вне этого проекта — за владельцем (И-4). Различения своей и
  // чужой цели в панели больше нет: после решения 12.11 (W4-FA1) не осталось роли с
  // bindingWrite без этого права. Ключ держит паритет с бэком, а не гейт панели.
  bindingForeignTarget: { none: true, owner: true, editor: false, reader: false, editorSubject: false },
};

const ROLE_KEYS: RoleKey[] = ['none', 'owner', 'editor', 'reader', 'editorSubject'];
// Роль и контекст проекта на каждую колонку: 'editor' — обычный общий проект (маркера
// нет), 'editorSubject' — проект-предмет (тот же editor, маркер задан).
const ROLE_VALUE: Record<RoleKey, { role: ProjectRoleView | null; project: Pick<Project, 'childSubjectId'> | null }> = {
  none: { role: null, project: null },
  owner: { role: 'owner', project: null },
  editor: { role: 'editor', project: { childSubjectId: null } },
  reader: { role: 'reader', project: null },
  editorSubject: { role: 'editor', project: { childSubjectId: 'subj-1' } },
};

describe('canPersona — матрица §2 + ось проекта-предмета: 5 ролей × 15 действий', () => {
  for (const roleKey of ROLE_KEYS) {
    for (const action of ACTIONS) {
      it(`${roleKey} × ${action} → ${EXPECTED[action][roleKey]}`, () => {
        const { role, project } = ROLE_VALUE[roleKey];
        expect(canPersona(role, action, project)).toBe(EXPECTED[action][roleKey]);
      });
    }
  }
});

describe('canPersona — якорные кейсы оси «обычный проект / проект-предмет»', () => {
  const SUBJECT: Pick<Project, 'childSubjectId'> = { childSubjectId: 'subj-1' };

  // Мутация, на которой краснеет ровно этот кейс: вернуть в canPersona игнор
  // childSubjectId (не читать маркер проекта) — «куратор правит карточку» падает,
  // остальные строки матрицы — нет.
  it('editor проекта-предмета правит карточку репетитора', () => {
    expect(canPersona('editor', 'editCard', SUBJECT)).toBe(true);
  });

  // Регрессия обычного общего проекта: тот же editor без маркера — карточка закрыта
  it('editor обычного проекта карточку не правит', () => {
    expect(canPersona('editor', 'editCard', { childSubjectId: null })).toBe(false);
    expect(canPersona('editor', 'editCard')).toBe(false);
  });

  // Маркер есть, но роль не куратор: читатель предмета — ничего; owner — всё
  it('ось не меняет читателя и владельца', () => {
    expect(canPersona('reader', 'editCard', SUBJECT)).toBe(false);
    expect(canPersona('owner', 'delete', SUBJECT)).toBe(true);
    expect(canPersona(null, 'delete', SUBJECT)).toBe(true);
  });
});

describe('personaProject — контекст матрицы по проекту персоны', () => {
  const PROJECTS: Pick<Project, 'id' | 'childSubjectId'>[] = [
    { id: 'p-subject', childSubjectId: 'subj-1' },
    { id: 'p-plain' },
  ];

  it('проект персоны найден — маркер предмета идёт в матрицу', () => {
    expect(personaProject({ projectId: 'p-subject' }, PROJECTS)?.childSubjectId).toBe('subj-1');
  });

  it('обычный проект, нет проекта, глобальная персона — null (без надбавки)', () => {
    expect(personaProject({ projectId: 'p-plain' }, PROJECTS)).toEqual({ id: 'p-plain' });
    expect(personaProject({ projectId: 'p-plain' }, PROJECTS)?.childSubjectId ?? null).toBeNull();
    expect(personaProject({ projectId: 'нет-такого' }, PROJECTS)).toBeNull();
    const globalPersona: Pick<Persona, 'projectId'> = {};
    expect(personaProject(globalPersona, PROJECTS)).toBeNull();
  });
});

// Проекты — только id и myRole: роль берётся из myRole, ownerId здесь не читается никогда.
const PROJECTS: Pick<Project, 'id' | 'myRole'>[] = [
  { id: 'p-editor', myRole: 'editor' },
  { id: 'p-reader', myRole: 'reader' },
  { id: 'p-owner', myRole: 'owner' },
  { id: 'p-plain' }, // обычный проект / старый бэк: myRole нет
];

describe('personaRole', () => {
  it('роль — из myRole проекта персоны', () => {
    expect(personaRole({ projectId: 'p-editor' }, PROJECTS)).toBe('editor');
    expect(personaRole({ projectId: 'p-reader' }, PROJECTS)).toBe('reader');
    expect(personaRole({ projectId: 'p-owner' }, PROJECTS)).toBe('owner');
  });

  it('нет myRole, нет проекта, нет projectId — null (= как владелец, старый бэк)', () => {
    expect(personaRole({ projectId: 'p-plain' }, PROJECTS)).toBeNull();
    expect(personaRole({ projectId: 'нет-такого' }, PROJECTS)).toBeNull();
    expect(personaRole({ projectId: 'p-editor' }, [])).toBeNull();
    const globalPersona: Pick<Persona, 'projectId'> = {};
    expect(personaRole(globalPersona, PROJECTS)).toBeNull();
  });
});

describe('canChangeCompanion — смена собеседника в чате', () => {
  const own: Pick<Session, 'createdByUserId'> = { createdByUserId: 'me' };
  const someoneElses: Pick<Session, 'createdByUserId'> = { createdByUserId: 'other' };

  it('нет роли (обычный проект и старый бэк) — разрешено', () => {
    expect(canChangeCompanion({}, someoneElses, 'me')).toBe(true);
    expect(canChangeCompanion(undefined, undefined, 'me')).toBe(true);
    expect(canChangeCompanion(null, null, 'me')).toBe(true);
  });

  it('владелец — в любом чате', () => {
    expect(canChangeCompanion({ myRole: 'owner' }, someoneElses, 'me')).toBe(true);
    expect(canChangeCompanion({ myRole: 'owner' }, own, 'me')).toBe(true);
  });

  it('читатель — ни в каком, даже в своём', () => {
    expect(canChangeCompanion({ myRole: 'reader' }, own, 'me')).toBe(false);
  });

  it('редактор — только в чате, который создал сам', () => {
    expect(canChangeCompanion({ myRole: 'editor' }, own, 'me')).toBe(true);
    expect(canChangeCompanion({ myRole: 'editor' }, someoneElses, 'me')).toBe(false);
    // автор неизвестен (старая запись) — чужой чат
    expect(canChangeCompanion({ myRole: 'editor' }, { createdByUserId: null }, 'me')).toBe(false);
    expect(canChangeCompanion({ myRole: 'editor' }, undefined, 'me')).toBe(false);
  });
});
