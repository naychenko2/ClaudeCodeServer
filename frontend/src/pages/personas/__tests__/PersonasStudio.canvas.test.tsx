// Студия на холсте с орнаментом (волна 3, п.1 и п.6): центральный остров
// прозрачный — без заливки, рамки и тени, дудл-фон виден сквозь основную
// область; список-рейл остаётся островом до шага F. Корень студии
// специальностей — так же прозрачный. Точка входа в реестр
// соседних подсистем убрана (п.6): кнопка в тулбаре (десктоп) и вход у
// рейла (мобиле) — диалога больше нет.
//
// Сентинель отсутствия — слово «Связанные»: полного словосочетания реестра
// в frontend/src не несёт ни один файл (включая тесты), а в разметке студии
// слово принадлежит только удалённым элементам.
//
// Мутации, на которых кейсы краснеют:
// — центр-остров снова получает заливку, рамку или тень (холст закрывается);
// — список-рейл становится прозрачным вместе с центром (острова нет вовсе);
// — у студии появляется кнопка/вход реестра.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Persona, Project } from '../../../types';

const m = vi.hoisted(() => ({
  personas: [] as Persona[],
  me: { defaultPersonaId: null as string | null, userId: 'me', role: 'admin' },
  projects: [] as Project[],
  mobile: false,
  width: 1280,
  activity: [] as unknown[],
}));

vi.mock('../../../lib/personas', () => ({
  usePersonas: () => m.personas,
  ensurePersonasLoaded: () => Promise.resolve(),
  bumpPersonas: () => {},
  personaInitials: (name: string) => name.slice(0, 2).toUpperCase(),
}));
vi.mock('../../../lib/defaultPersona', () => ({ useMe: () => m.me }));
vi.mock('../../../features/projects/useAllProjects', () => ({ useAllProjects: () => m.projects }));
vi.mock('../../../lib/breakpoints', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/breakpoints')>();
  return { ...orig, useIsMobile: () => m.mobile, useWindowWidth: () => m.width };
});
vi.mock('../../../features/personas/personasActivity', () => ({
  usePersonasActivity: () => ({ items: m.activity, loading: false }),
}));
vi.mock('../../../features/personas/PersonaActivityFeed', () => ({ PersonaActivityFeed: () => null }));
vi.mock('../wizard', () => ({ PersonaWizard: () => null }));
vi.mock('../../../features/personas/TeamCommandCenter', () => ({ makeLead: () => Promise.resolve() }));
vi.mock('../../../features/workflowTemplates/WorkflowTemplatesEditor', () => ({ WorkflowTemplatesEditor: () => null }));
vi.mock('../../../features/tasks/NewTaskDialog', () => ({ NewTaskDialog: () => null }));

import { PersonasStudio } from '../index';
import { SpecialtiesStudioPage } from '../../specialties/SpecialtiesStudioPage';

const PROJECT = {
  id: 'p1', name: 'Мастерская', rootPath: '/p/m',
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  defaultPersonaId: null, mcpServersOn: [],
} as Project;

const renderStudio = (props: Parameters<typeof PersonasStudio>[0] = {}) =>
  renderToStaticMarkup(createElement(PersonasStudio, props));

describe('студия на холсте', () => {
  beforeEach(() => {
    m.personas = [];
    m.projects = [PROJECT];
    m.me = { defaultPersonaId: null, userId: 'me', role: 'admin' };
    m.activity = [];
    m.mobile = false;
    m.width = 1280;
  });

  it('десктоп: центральный остров прозрачный — холст виден сквозь основную область', () => {
    const html = renderStudio({ initialArea: 'global' });
    // Island сериализует корневой стиль по порядку: background → border → radius → shadow
    expect(html).toMatch(/background:transparent;border:1px solid transparent;border-radius:\d+px;box-shadow:none/);
    // холст под экраном остаётся: корень PageCanvas красит C.bgMain
    expect(html).toContain('background:var(--c-bg-main)');
  });

  it('десктоп: список остаётся островом — у рейла по-прежнему есть заливка', () => {
    const html = renderStudio({ initialArea: 'global' });
    expect(html).toContain('background:var(--c-bg-panel)');
  });

  it('десктоп: кнопки реестра в тулбаре нет', () => {
    const html = renderStudio({ initialArea: 'global' });
    expect(html).not.toContain('Связанные');
  });

  // Шаг H (М2): экран-список ушёл — мобильный старт это обзор раздела,
  // единственный заголовок маршрута остаётся у шапки хаба
  it('мобиле: старт — обзор раздела; своей шапки у студии нет', () => {
    m.mobile = true;
    m.width = 360;
    m.personas = [{
      id: 'g1', ownerId: 'me', name: 'Ольга', handle: 'olga', scope: 'global',
      avatar: { kind: 'initials' }, memoryEnabled: true,
      createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    } as Persona];
    const html = renderStudio({ initialArea: 'global' });
    // Старт-обзор вместо списка: заголовок PT Serif и карман каталога
    expect(html).toContain('Ваши персоны');
    expect(html).toContain('aria-label="Открыть каталог персон"');
    // Своего заголовка у студии нет: <header> в её дереве не появляется
    expect(html).not.toContain('<header');
    // Входа в реестр по-прежнему нет
    expect(html).not.toContain('Связанные');
  });
});

describe('корень студии специальностей', () => {
  // useEffect в SSR не исполняется: каталог не запрашивается, список — скелетон.
  // Ветка задаётся явно: предыдущий кейс оставляет мобильный режим включённым,
  // а шаг H (М2) изменил мобильную ветку — список больше не остров,
  // ящик каталога портал и в SSR не рендерится.
  it('мобильная ветка: корень прозрачный — своей заливки нет; острова-рейла нет', () => {
    m.mobile = true;
    m.width = 360;
    const html = renderToStaticMarkup(createElement(SpecialtiesStudioPage, {}));
    // корневой div: flex:1;min-height:0;display:flex;flex-direction:column;background:transparent;…
    expect(html).toMatch(/display:flex;flex-direction:column;background:transparent/);
    // прежний остров-рейл списка (aside с заливкой C.bgPanel) на мобиле ушёл:
    // список — выдвижной ящик-портал (шаг H, М2), в SSR он не рендерится
    expect(html).not.toContain('<aside');
  });

  it('десктопная ветка: корень без собственной заливки', () => {
    m.mobile = false;
    m.width = 1280;
    const html = renderToStaticMarkup(createElement(SpecialtiesStudioPage, {}));
    expect(html).toMatch(/flex:1;min-height:0/);
  });
});