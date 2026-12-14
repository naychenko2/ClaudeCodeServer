// Студия персон в SSR: оба экрана, визитка и пустые состояния. Проверяем то, что
// видит человек (заголовки, подписи, номер роли), без сети и без DOM.
//
// Мутации, на которых кейсы краснеют:
// — хаб команды перестаёт брать руководителя из defaultPersonaId проекта;
// — номер роли перестаёт попадать в строку («Дизайнер №2» → «Дизайнер»);
// — область «Команда» без проекта показывает пустой экран вместо подсказки.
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
  // PersonaAvatar рисует инициалы; в SSR-тесте картинок нет — хватает простой подписи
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

function persona(over: Partial<Persona> & Pick<Persona, 'id'>): Persona {
  return {
    ownerId: 'me', name: 'Имя', handle: over.id, scope: 'global',
    avatar: { kind: 'initials' }, memoryEnabled: true,
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    ...over,
  } as Persona;
}

const PROJECT = {
  id: 'p1', name: 'Мастерская', rootPath: '/p/m',
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  defaultPersonaId: 't1', mcpServersOn: [],
} as Project;

const G1 = persona({ id: 'g1', role: 'Ассистент', name: 'Ольга', handle: 'olga', description: 'Разбирает входящие весь день.' });
const G2 = persona({ id: 'g2', role: 'Наставник', name: 'Лев', handle: 'lev' });
const T1 = persona({ id: 't1', role: 'Дизайнер', name: 'Светлана', handle: 'sveta', scope: 'project', projectId: 'p1', specialtyKey: 'designer', greeting: 'С чего начнём?' });
const T2 = persona({ id: 't2', role: 'Дизайнер', name: 'Игорь', handle: 'igor', scope: 'project', projectId: 'p1' });

const renderStudio = (props: Parameters<typeof PersonasStudio>[0] = {}) =>
  renderToStaticMarkup(createElement(PersonasStudio, props));

describe('глобальная область', () => {
  beforeEach(() => {
    m.personas = [G1, G2];
    m.projects = [PROJECT];
    m.me = { defaultPersonaId: 'g1', userId: 'me', role: 'admin' };
    m.mobile = false;
    m.width = 1280;
    m.activity = [];
  });

  it('обзор: ассистент по умолчанию, помощники и быстрый старт', () => {
    const html = renderStudio({ initialArea: 'global' });
    expect(html).toContain('Мои помощники');
    expect(html).toContain('Ассистент по умолчанию');
    expect(html).toContain('Разбирает входящие весь день.');
    expect(html).toContain('Новая персона');
    expect(html).toContain('Помощники');
    expect(html).toContain('Поговорить');
    expect(html).toContain('Знакомство с ассистентом');
    expect(html).toContain('Каталог специальностей');
    expect(html).not.toContain('Связанные');
    // Каталог на рельсе (шаг F, М1): панель `personasList` на PanelZone — при
    // чистом localStorage ОТКРЫТА, строки рисует ui/ListRow (имя сверху; адрес
    // из строки ушёл — он живёт в визитке)
    expect(html).toContain('aria-label="Каталог персон"');
    expect(html).toContain('data-testid="list-row"');
    expect(html).toContain('aria-label="Персона: Ольга"');
    expect(html).toContain('aria-label="Персона: Лев"');
    expect(html).not.toContain('@olga');
    expect(html).not.toContain('@lev');
  });

  it('визитка персоны: специальность, факты и разделы', () => {
    m.personas = [G1, T1];
    const html = renderStudio({ initialArea: 'global', initialPersonaId: 'g1' });
    expect(html).toContain('Специальность');
    expect(html).toContain('Настройки');
    expect(html).toContain('Характер');
    expect(html).toContain('Разделы персоны');
    expect(html).toContain('Открыть студию персоны');
    expect(html).toContain('@olga');
  });

});

describe('область команды', () => {
  beforeEach(() => {
    m.personas = [G1, T1, T2];
    m.projects = [PROJECT];
    m.me = { defaultPersonaId: 'g1', userId: 'me', role: 'admin' };
    m.mobile = false;
    m.width = 1280;
    m.activity = [];
  });

  it('обзор: руководитель проекта, состав и работа команды', () => {
    const html = renderStudio({ project: PROJECT, initialArea: 'team' });
    expect(html).toContain('Команда «Мастерская»');
    expect(html).toContain('Руководитель проекта');
    expect(html).toContain('Созвать команду');
    expect(html).toContain('Состав команды');
    expect(html).toContain('Новая задача');
    expect(html).toContain('Память команды');
    expect(html).toContain('Процессы фичи');
    // Строка с аватаром показывает роль сверху и имя ниже (контракт personaTitleLines);
    // номер роли живёт в примитиве и появляется у персоны без имени.
    expect(html).toContain('Дизайнер');
    expect(html).toContain('Светлана');
    expect(html).toContain('Игорь');
  });

  it('номер роли виден в строке у персоны без имени (номер не собирается компонентом)', () => {
    // Третий «Дизайнер» без имени: порядок внутри роли — по handle (igor, sveta, zzz)
    m.personas = [T1, T2, persona({ id: 't3', role: 'Дизайнер', name: '', handle: 'zzz', scope: 'project', projectId: 'p1' })];
    const html = renderStudio({ project: PROJECT, initialArea: 'team' });
    expect(html).toContain('Дизайнер №3');
  });

  it('руководитель берётся из defaultPersonaId проекта, даже если он не первый', () => {
    m.personas = [T2, T1];
    const html = renderStudio({ project: PROJECT, initialArea: 'team' });
    // Светлана — руководитель (t1), Игорь — просто в составе
    expect(html).toContain('data-lead-id="t1"');
    expect(html).not.toContain('data-lead-id="t2"');
  });

  it('без проекта область команды объясняет, где она живёт', () => {
    const html = renderStudio({ initialArea: 'team' });
    expect(html).toContain('Команда открывается в проекте');
    expect(html).toContain('К проектам');
  });

  it('пустая команда проекта — приглашение добавить персону', () => {
    m.personas = [G1];
    const html = renderStudio({ project: PROJECT, initialArea: 'team' });
    expect(html).toContain('В проекте ещё нет команды');
  });
});
