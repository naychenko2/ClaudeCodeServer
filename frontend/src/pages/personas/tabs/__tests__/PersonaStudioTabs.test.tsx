// Контейнер вкладок студии персоны: SSR-рендер (окружение vitest — node, кликов нет).
// Проверяются два инварианта контейнера:
// 1. все вкладки смонтированы одновременно, неактивные скрыты (display:none) —
//    смена вкладки не размонтирует и не сбрасывает черновик;
// 2. права per-action доходят до вкладок: у читателя нет контролов записи,
//    у владельца — есть; единого флага в разметке нет.

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Persona, Project, ProjectRoleView } from '../../../../types';
import { C } from '../../../../lib/design';
import { PersonaStudioTabs } from '../PersonaStudioTabs';

const persona: Persona = {
  id: 'per-1',
  ownerId: 'user-1',
  name: 'Мария',
  role: 'Дизайнер',
  handle: 'maria',
  scope: 'project',
  projectId: 'p1',
  avatar: { kind: 'initials' },
  memoryEnabled: true,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-10T00:00:00Z',
};

const project: Project = { id: 'p1', name: 'Мастерская', myRole: 'owner' } as Project;
const subject: Project = { id: 'p1', name: 'Мастерская', myRole: 'editor', childSubjectId: 's1' } as Project;

function render(over: {
  role?: ProjectRoleView | null;
  projects?: Project[];
  tabs?: Array<'models' | 'memory' | 'tasks' | 'automation' | 'rights'>;
} = {}): string {
  return renderToStaticMarkup(createElement(PersonaStudioTabs, {
    persona,
    accent: C.accent,
    projects: over.projects ?? [project],
    role: over.role ?? null,
    isMobile: false,
    tabs: over.tabs,
    callbacks: {
      onOpenModelsEditor: () => {}, onOpenSpend: () => {},
      onOpenTeamMemory: () => {}, onOpenNotes: () => {},
      onOpenEditRights: () => {}, onOpenMcp: () => {}, onOpenSkills: () => {},
    },
  }));
}

describe('PersonaStudioTabs: смена вкладки не сбрасывает черновик', () => {
  it('все вкладки смонтированы; неактивные — скрыты (display:none), а не размонтированы', () => {
    const html = render({ tabs: ['models', 'rights'] });
    // Стрип: обе вкладки
    expect(html).toContain('data-testid="studio-tab-models"');
    expect(html).toContain('data-testid="studio-tab-rights"');
    // Активная (первая) видима, неактивная — в дереве, но скрыта
    expect(html).toContain('data-testid="models-tab"');
    expect(html).toContain('data-testid="rights-tab"');
    // Оболочка неактивной вкладки: hidden + display:none — элемент НЕ размонтирован
    expect(html).toMatch(/aria-label="Права"[^>]*hidden=""[^>]*display:none/);
    // Видимая вкладка-панель без скрытия
    expect(html).toMatch(/aria-label="Модели и цепочки"[^>]*display:flex/);
  });

  it('по умолчанию — все пять вкладок макета, каждая со своей панелью', () => {
    const html = render();
    for (const id of ['models', 'memory', 'tasks', 'automation', 'rights']) {
      expect(html).toContain(`data-testid="studio-tab-${id}"`);
    }
  });
});

describe('PersonaStudioTabs: права per-action, без единого флага', () => {
  it('владелец: вход «Настроить» в моделях есть, таблица «Что можно вам» — все «можно»', () => {
    const html = render({ role: null });
    expect(html).toContain('data-testid="models-open-editor"');
    expect(html).toContain('data-testid="rights-open-editor"');
    expect(html).toContain('>можно<');
    expect(html).not.toContain('>нет<');
  });

  it('читатель: контролов записи нет — ни «Настроить», ни «Изменить» права, ни сброса фокуса', () => {
    const html = render({ role: 'reader', projects: [{ id: 'p1', name: 'Мастерская', myRole: 'reader' } as Project] });
    expect(html).not.toContain('data-testid="models-open-editor"');
    expect(html).not.toContain('data-testid="rights-open-editor"');
    expect(html).not.toContain('memory-focus-clear');
    // В таблице прав все действия закрыты
    expect(html).toContain('data-testid="rights-action-memoryWrite-value"');
    expect((html.match(/>нет</g) ?? []).length).toBe(8);
  });

  it('куратор проекта-предмета: «Настроить» есть, но автоматика закрыта — Different по действиям видно в таблице', () => {
    const html = render({ role: 'editor', projects: [subject] });
    expect(html).toContain('data-testid="models-open-editor"');
    // editModelTier — можно, bindingMcpPlugin — нет: в одной таблице и «можно», и «нет»
    expect(html).toContain('data-testid="rights-action-editModelTier-value"');
    expect(html).toContain('data-testid="rights-action-bindingMcpPlugin-value"');
    expect(html).toContain('>можно<');
    expect(html).toContain('>нет<');
  });
});