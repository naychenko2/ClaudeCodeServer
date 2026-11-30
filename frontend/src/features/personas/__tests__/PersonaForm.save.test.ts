// A3b: тело сохранения формы персоны по режиму группы прав. «Как у специальности» —
// inheritsAccess:true без access/tools/disallowedTools (смена роли в другой вкладке не
// должна перезаписываться устаревшей копией); «Своё» — false вместе с полями прав.
// Пятая ось (КП-Ф1, доработка ревью e55d0865 п.2): куратор проекта-предмета — тело
// сохранения несёт модель и уровни (editModelTier — право куратора, ADR-041 ред. 72) и НЕ
// несёт полей зоны и прав (editZoneAccess — только владелец).
// Окружение node: фейк-DOM (createRoot + act), save() — через императивный ref формы.

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, createRef } from 'react';
import type { Persona, Project, ProjectRoleView } from '../../../types';
import type { PersonaFormHandle } from '../PersonaForm';

vi.mock('../../../lib/breakpoints', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/breakpoints')>();
  return { ...orig, useIsMobile: () => true };
});
vi.mock('../../../lib/aiJobStore', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/aiJobStore')>();
  return { ...orig, useAiJob: orig.getAiJob };
});

// bumpPersonas — заглушка: иначе после сохранения идёт реальный reloadPersonas
vi.mock('../../../lib/personas', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/personas')>();
  return { ...orig, bumpPersonas: vi.fn() };
});

const { api } = await import('../../../lib/api');
const { installFakeDom, mount, uninstallFakeDom } = await import('../../../components/chat/__tests__/fakeDom');
const { PersonaForm } = await import('../PersonaForm');

const BASE = {
  id: 'per-1', ownerId: 'o1', name: 'Светлана', role: 'Дизайнер', handle: 'designer',
  scope: 'global', memoryEnabled: false, specialty: 'frontend',
  access: 'readOnly', tools: ['tasks'], disallowedTools: null,
} as Persona;

// Проект с ролью вызывающего (и маркером предмета — проект-предмет): контекст матрицы прав
// формы. Образец — projectWith из PersonaForm.gate.test.ts (та же фикстура 'proj1')
function projectWith(myRole: ProjectRoleView, childSubjectId?: string): Project {
  return {
    id: 'proj1', name: 'Росмарафон', rootPath: '/p',
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    myRole, childSubjectId,
  } as Project;
}

// Тело PUT после save() формы этой персоны. projects — контекст матрицы (роль, маркер
// предмета); пусто = «нет роли» (обычный проект / старый бэк) — права как у владельца
async function saveBody(p: Partial<Persona>, projects: Project[] = []): Promise<Record<string, unknown>> {
  installFakeDom();
  const g = globalThis as { window?: Record<string, unknown>; localStorage?: unknown; sessionStorage?: unknown };
  if (g.window) {
    g.window.history = { state: null, pushState: () => {}, replaceState: () => {} };
    g.window.addEventListener ??= () => {};
    g.window.removeEventListener ??= () => {};
  }
  g.localStorage ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  g.sessionStorage ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  const update = vi.spyOn(api.personas, 'update').mockResolvedValue({ ...BASE, ...p } as Persona);
  vi.spyOn(api.personas, 'avatarCaps').mockResolvedValue({ generate: false } as never);
  vi.spyOn(api.personas, 'memory').mockResolvedValue([]);
  vi.spyOn(api.personas, 'focus').mockResolvedValue(null as never);
  const ref = createRef<PersonaFormHandle>();
  mount(createElement(PersonaForm, {
    ref, persona: { ...BASE, ...p } as Persona, projects, onSaved: () => {},
  }));
  await act(async () => { await new Promise(r => setTimeout(r, 0)); });
  await act(async () => { await ref.current!.save(); });
  expect(update).toHaveBeenCalledTimes(1);
  return update.mock.calls[0][1] as Record<string, unknown>;
}

beforeEach(() => { vi.restoreAllMocks(); });
afterAll(uninstallFakeDom);

describe('PersonaForm: тело сохранения по режиму прав (A3b)', () => {
  it('в режиме «как у специальности» тело сохранения не содержит access/tools/disallowedTools', async () => {
    const body = await saveBody({ inheritsAccess: true });
    expect(body.inheritsAccess).toBe(true);
    expect(body).not.toHaveProperty('access', 'readOnly');
    expect(body.access).toBeUndefined();
    expect(body.tools).toBeUndefined();
    expect(body.disallowedTools).toBeUndefined();
  });

  it('в режиме «Своё» уходит inheritsAccess:false вместе с полями прав', async () => {
    const body = await saveBody({ inheritsAccess: false });
    expect(body.inheritsAccess).toBe(false);
    expect(body.access).toBe('readOnly');
    expect(body.tools).toEqual(['tasks']);
    expect(body.disallowedTools).toEqual([]);
  });
});

describe('PersonaForm: тело сохранения куратора проекта-предмета (КП-Ф1)', () => {
  // Мутация, на которой краснеет ровно этот кейс: в PersonaForm.tsx:803-810 подменить гейт
  // модельных полей modelFieldsLocked на zoneFieldsLocked → у куратора модельные поля
  // уходят из тела как undefined. На кейсах выше не сказывается: там projects: [] →
  // «нет роли» → оба гейта false.
  it('куратор сохраняет модель и уровни и не шлёт поля зоны и прав', async () => {
    const body = await saveBody(
      {
        scope: 'project', projectId: 'proj1',
        model: 'claude-sonnet-4-5', modelTier: 'medium', effort: 'low',
        tierStrong: 'preset:strong', tierMedium: 'preset:medium', tierWeak: 'preset:weak',
      },
      [projectWith('editor', 'subj-1')],
    );
    // Модель и уровни — право куратора проекта-предмета (ADR-041 ред. 72): едут как есть
    expect(body.model).toBe('claude-sonnet-4-5');
    expect(body.modelTier).toBe('medium');
    expect(body.effort).toBe('low');
    expect(body.tierStrong).toBe('preset:strong');
    expect(body.tierMedium).toBe('preset:medium');
    expect(body.tierWeak).toBe('preset:weak');
    // Зона и права — только владелец (403 owner_settings на бэке): в теле их нет вовсе —
    // partial-update: отсутствие поля = «не менять» (undefined не уходит в JSON)
    expect(body.scope).toBeUndefined();
    expect(body.projectId).toBeUndefined();
    expect(body.sphereId).toBeUndefined();
    expect(body.access).toBeUndefined();
    expect(body.disallowedTools).toBeUndefined();
    expect(body.inheritsAccess).toBeUndefined();
  });
});
