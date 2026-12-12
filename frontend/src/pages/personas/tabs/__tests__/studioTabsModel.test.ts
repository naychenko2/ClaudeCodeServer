// Права студии персон per-action и состав вкладок (чистая логика, без React).

import { describe, expect, it } from 'vitest';
import {
  STUDIO_ACTIONS, STUDIO_TABS, STUDIO_TAB_ORDER, buildStudioRights, studioProject,
} from '../studioTabsModel';

const PERSONA_PROJECT = { id: 'p1' };
const SUBJECT = { id: 'p1', childSubjectId: 'subject-42' };

describe('buildStudioRights: per-action, а не единый флаг', () => {
  it('владелец (или роль не задана — обычный проект) — все действия студии открыты', () => {
    const rights = buildStudioRights(null, null);
    for (const a of STUDIO_ACTIONS) expect(rights[a], a).toBe(true);
    const ownerRights = buildStudioRights('owner', PERSONA_PROJECT);
    for (const a of STUDIO_ACTIONS) expect(ownerRights[a], a).toBe(true);
  });

  it('читатель — закрыто КАЖДОЕ действие, включая просмотр контролов записи', () => {
    const rights = buildStudioRights('reader', PERSONA_PROJECT);
    for (const a of STUDIO_ACTIONS) expect(rights[a], a).toBe(false);
  });

  it('редактор обычного проекта — студия закрыта: чат есть, но ни одного действия студии', () => {
    const rights = buildStudioRights('editor', PERSONA_PROJECT);
    for (const a of STUDIO_ACTIONS) expect(rights[a], a).toBe(false);
  });

  it('куратор проекта-предмета — РАЗНЫЕ ответы по действиям: карточка/модель/память открыты, '
    + 'автоматика и MCP-плагины закрыты (единого флага быть не может)', () => {
    const rights = buildStudioRights('editor', SUBJECT);
    // Открыты ровно CURATOR_ACTIONS из матрицы
    expect(rights.editCard).toBe(true);
    expect(rights.editModelTier).toBe(true);
    expect(rights.memoryWrite).toBe(true);
    expect(rights.memoryNote).toBe(true);
    expect(rights.bindingWrite).toBe(true);
    expect(rights.skills).toBe(true);
    // Закрыты и по разным причинам (бэк откажет сам)
    expect(rights.automation).toBe(false);
    expect(rights.bindingMcpPlugin).toBe(false);
    // Доказательство per-action: в одной и той же карте есть и «да», и «нет»
    const yes = STUDIO_ACTIONS.filter(a => rights[a]);
    const no = STUDIO_ACTIONS.filter(a => !rights[a]);
    expect(yes.length).toBeGreaterThan(0);
    expect(no.length).toBeGreaterThan(0);
  });

  it('карта покрывает ровно список действий студии — скрытых ключей и пропусков нет', () => {
    const rights = buildStudioRights('owner', null);
    expect(Object.keys(rights).sort()).toEqual([...STUDIO_ACTIONS].sort());
  });
});

describe('studioProject', () => {
  it('находит проект персоны в списке контекста', () => {
    const other = { id: 'p2', childSubjectId: null };
    expect(studioProject({ projectId: 'p2' }, [PERSONA_PROJECT, other])).toBe(other);
  });

  it('глобальная персона или проект вне списка — null (матрица решается ролью)', () => {
    expect(studioProject({ projectId: undefined }, [PERSONA_PROJECT])).toBeNull();
    expect(studioProject({ projectId: 'p9' }, [PERSONA_PROJECT])).toBeNull();
  });
});

describe('состав вкладок студии', () => {
  it('порядок по макету: модели, память, задачи, проактивность, права', () => {
    expect(STUDIO_TAB_ORDER).toEqual(['models', 'memory', 'tasks', 'automation', 'rights']);
    for (const id of STUDIO_TAB_ORDER) expect(STUDIO_TABS[id].id).toBe(id);
  });

  it('у каждой вкладки есть русская подпись и testid', () => {
    for (const id of STUDIO_TAB_ORDER) {
      expect(STUDIO_TABS[id].label.length).toBeGreaterThan(0);
      expect(STUDIO_TABS[id].testId).toMatch(/^studio-tab-/);
    }
  });
});