// Модель студии персон: зоны, поиск, группировка каталога, номера ролей и факты
// визитки. Чистые функции — проверяются без DOM.
//
// Мутации, на которых кейсы краснеют:
// — catalogGroups перестаёт исключать пустые группы (в «Все» появился бы заголовок
//   «Проект» без единой строки);
// — personaNumbers считается по отфильтрованному списку, а не по всему набору:
//   после поиска «№2» съезжает на «№1»;
// — teamLead игнорирует дефолт-персону проекта и берёт первого в списке;
// — accessText не учитывает inheritsAccess и показывает «Полный» вместо «От специальности».
import { describe, expect, it } from 'vitest';
import type { Persona, Project } from '../../../../types';
import {
  accessText, catalogGroups, defaultAssistant, globalPersonas, matchesQuery, personaFacts,
  personaNumbers, personaZoneText, personasCount, searchPersonas, teamCatalog, teamLead,
  teamPersonas, toolsText, voiceText,
} from '../studioModel';

function persona(over: Partial<Persona> & Pick<Persona, 'id'>): Persona {
  return {
    ownerId: 'me',
    name: 'Имя',
    handle: over.id,
    scope: 'global',
    avatar: { kind: 'initials' },
    memoryEnabled: true,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...over,
  } as Persona;
}

const project = (id: string, name: string): Project => ({
  id, name, rootPath: `/p/${id}`,
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
} as Project);

const GLOBAL_A = persona({ id: 'g1', role: 'Дизайнер', name: 'Ольга', handle: 'olga' });
const GLOBAL_B = persona({ id: 'g2', role: 'Дизайнер', name: 'Иван', handle: 'ivan' });
const TEAM_A = persona({ id: 't1', role: 'Дизайнер', name: 'Светлана', handle: 'sveta', scope: 'project', projectId: 'p1' });
const SPHERE_A = persona({ id: 's1', role: 'Ревьюер', name: 'Глеб', handle: 'gleb', scope: 'sphere', sphereId: 'sp1' });

const ALL = [GLOBAL_A, GLOBAL_B, TEAM_A, SPHERE_A];
const PROJECTS = [project('p1', 'Мастерская'), project('p2', 'Другой')];

describe('зоны и поиск', () => {
  it('глобальные и команда проекта не смешиваются', () => {
    expect(globalPersonas(ALL).map(p => p.id)).toEqual(['g1', 'g2']);
    expect(teamPersonas(ALL, 'p1').map(p => p.id)).toEqual(['t1']);
    expect(teamPersonas(ALL, 'p2')).toEqual([]);
    expect(teamPersonas(ALL, undefined)).toEqual([]);
  });

  it('поиск идёт по роли, имени и адресу (без учёта регистра)', () => {
    expect(matchesQuery(GLOBAL_A, 'дизай')).toBe(true);
    expect(matchesQuery(GLOBAL_A, 'ольга')).toBe(true);
    expect(matchesQuery(GLOBAL_A, 'OLGA')).toBe(true);
    expect(matchesQuery(GLOBAL_A, 'ревью')).toBe(false);
    expect(searchPersonas(ALL, '  ').length).toBe(ALL.length);
  });
});

describe('каталог «Глобальные/Все»', () => {
  it('режим «Глобальные» — одна группа без проектных', () => {
    const groups = catalogGroups(ALL, 'global', PROJECTS, '');
    expect(groups.map(g => g.title)).toEqual(['Глобальные']);
    expect(groups[0].personas.map(p => p.id)).toEqual(['g1', 'g2']);
  });

  it('режим «Все» — глобальные, проектные по проектам и сферные; пустые группы не рисуются', () => {
    const groups = catalogGroups(ALL, 'all', PROJECTS, '');
    expect(groups.map(g => g.title)).toEqual(['Глобальные', 'Проект «Мастерская»', 'Сфера']);
    const second = groups.find(g => g.key === 'project:p1');
    expect(second?.personas.map(p => p.id)).toEqual(['t1']);
    // Проект p2 есть в списке проектов, но персон в нём нет — группы нет
    expect(groups.some(g => g.key === 'project:p2')).toBe(false);
  });

  it('поиск прячет пустые группы, но номера остаются по всему набору', () => {
    const groups = catalogGroups(ALL, 'all', PROJECTS, 'светлана');
    expect(groups.map(g => g.title)).toEqual(['Проект «Мастерская»']);
    const numbers = personaNumbers(ALL);
    // Порядок внутри роли — по handle (ivan, olga, sveta), а не по фильтру
    expect(numbers.get('g1')).toBe(2);
    expect(numbers.get('t1')).toBe(3);
  });
});

describe('каталог команды', () => {
  it('в области команды — только её состав, без глобальных персон', () => {
    const groups = teamCatalog(teamPersonas(ALL, 'p1'), '');
    expect(groups.length).toBe(1);
    expect(groups[0].title).toBe('');
    expect(groups[0].personas.map(p => p.id)).toEqual(['t1']);
  });

  it('поиск по команде и пустая выдача', () => {
    expect(teamCatalog(teamPersonas(ALL, 'p1'), 'свет')).toHaveLength(1);
    expect(teamCatalog(teamPersonas(ALL, 'p1'), 'нет такой')).toEqual([]);
  });
});

describe('номера ролей', () => {
  it('номер стабилен и не зависит от позиции в списке', () => {
    const numbers = personaNumbers(ALL);
    // Три «Дизайнера»: g1 (olga), g2 (ivan), t1 (sveta) — порядок по handle
    expect(numbers.get('g2')).toBe(1); // ivan
    expect(numbers.get('g1')).toBe(2); // olga
    expect(numbers.get('t1')).toBe(3); // sveta
  });
});

describe('лица команды', () => {
  it('ассистент по умолчанию — дефолт владельца, иначе первая глобальная', () => {
    expect(defaultAssistant(ALL, 'g2')?.id).toBe('g2');
    expect(defaultAssistant(ALL, 'unknown')?.id).toBe('g1');
    expect(defaultAssistant([TEAM_A], null)).toBeNull();
  });

  it('руководитель — дефолт проекта, иначе первый в составе', () => {
    expect(teamLead([TEAM_A, GLOBAL_A], 'g1')?.id).toBe('g1');
    expect(teamLead([TEAM_A], 'g1')?.id).toBe('t1');
    expect(teamLead([], 'g1')).toBeNull();
  });

  it('«2 персоны», «5 персон»', () => {
    expect(personasCount(1)).toBe('1 персона');
    expect(personasCount(2)).toBe('2 персоны');
    expect(personasCount(4)).toBe('4 персоны');
    expect(personasCount(5)).toBe('5 персон');
    expect(personasCount(11)).toBe('11 персон');
    expect(personasCount(21)).toBe('21 персона');
  });
});

describe('визитка', () => {
  it('зона — человеческим текстом, с именем проекта', () => {
    expect(personaZoneText(GLOBAL_A, PROJECTS)).toBe('Глобальная');
    expect(personaZoneText(TEAM_A, PROJECTS)).toBe('Проект «Мастерская»');
    expect(personaZoneText(SPHERE_A, PROJECTS)).toBe('Сфера');
    expect(personaZoneText({ ...TEAM_A, projectId: 'gone' } as Persona, PROJECTS)).toBe('Проект');
  });

  it('инструменты: пусто — без ограничений, полный набор — «Все инструменты»', () => {
    expect(toolsText(null)).toBe('Без ограничений');
    expect(toolsText([])).toBe('Без ограничений');
    expect(toolsText(['tasks'])).toBe('Задачи');
    expect(toolsText(['tasks', 'notes', 'web'])).toBe('Все инструменты');
  });

  it('доступ учитывает наследование от специальности', () => {
    expect(accessText(persona({ id: 'a', inheritsAccess: true }))).toBe('От специальности');
    expect(accessText(persona({ id: 'a', access: 'readOnly' }))).toBe('Только чтение');
    expect(accessText(persona({ id: 'a', access: 'custom' }))).toBe('Свой список');
    expect(accessText(persona({ id: 'a' }))).toBe('Полный');
  });

  it('голос и факты', () => {
    expect(voiceText(GLOBAL_A)).toBe('По умолчанию');
    expect(voiceText(persona({ id: 'a', voice: { voice: 'ermil' } }))).toBe('ermil');
    const facts = personaFacts(persona({ id: 'a', memoryEnabled: false }), PROJECTS);
    expect(facts.map(f => f.label)).toEqual(['Зона', 'Доступ', 'Голос', 'Память', 'Инструменты']);
    expect(facts.find(f => f.label === 'Память')?.value).toBe('Выключена');
  });
});
