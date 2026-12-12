// Модель новой студии персон: зоны, поиск, группировка каталога и факты визитки.
// Чистые функции без React — их проверяют юнит-тесты, а компоненты только рисуют.
//
// Номера персон («Дизайнер №2») НЕ собираются здесь: единственное место сборки —
// lib/personaDisplay.ts (buildPersonaNumbers). Студия передаёт готовую карту в строки,
// поэтому номер не зависит от фильтра, поиска и позиции в списке.
import type { Persona, Project } from '../../../types';
import { buildPersonaNumbers } from '../../../lib/personaDisplay';
import { isProjectPersona, isProjectTeam, isSpherePersona } from '../../../lib/personaZone';

// Области студии. «Специальности» — не внутренний экран, а переход в свой раздел:
// редактор ролей не переписывается, студия только ведёт туда.
export type StudioArea = 'global' | 'team';
export type GlobalListMode = 'global' | 'all';
export type GlobalTab = 'overview' | 'activity';
export type TeamTab = 'overview' | 'memory' | 'activity';

// Одна персона доступна команде проекта (scope/projectId — через personaZone).
export function teamPersonas(all: readonly Persona[], projectId: string | undefined): Persona[] {
  if (!projectId) return [];
  return all.filter(p => isProjectTeam(p, projectId));
}

export function globalPersonas(all: readonly Persona[]): Persona[] {
  return all.filter(p => p.scope === 'global');
}

// Поиск по роли, имени и адресу — то, что человек видит в строке каталога.
export function matchesQuery(p: Persona, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [p.name, p.role ?? '', p.handle].some(v => v.toLowerCase().includes(q));
}

export function searchPersonas(list: readonly Persona[], query: string): Persona[] {
  return list.filter(p => matchesQuery(p, query));
}

// Карта номеров по ВСЕМУ списку области, а не по отфильтрованному: номер не должен
// прыгать, когда человек ищет или переключает «Глобальные/Все».
export function personaNumbers(all: readonly Persona[]): ReadonlyMap<string, number> {
  return buildPersonaNumbers(all);
}

export interface PersonaGroup {
  key: string;
  title: string;
  personas: Persona[];
}

function byTitle(a: Persona, b: Persona): number {
  return (a.role || a.name).localeCompare(b.role || b.name, 'ru') || a.id.localeCompare(b.id);
}

// Каталог глобальной области. «Глобальные» — только личные персоны; «Все» добавляет
// проектные по проектам и сферные. Группы пустые не показываем — заголовок без строк
// в макете не встречается.
export function catalogGroups(
  all: readonly Persona[],
  mode: GlobalListMode,
  projects: readonly Project[],
  query: string,
): PersonaGroup[] {
  const globals = searchPersonas(globalPersonas(all), query).sort(byTitle);
  const groups: PersonaGroup[] = [{ key: 'global', title: 'Глобальные', personas: globals }];
  if (mode === 'all') {
    const byProject = new Map<string, Persona[]>();
    const bySphere = new Map<string, Persona[]>();
    for (const p of all) {
      if (!matchesQuery(p, query)) continue;
      if (isProjectPersona(p) && p.projectId) {
        const list = byProject.get(p.projectId);
        if (list) list.push(p);
        else byProject.set(p.projectId, [p]);
      } else if (isSpherePersona(p) && p.sphereId) {
        const list = bySphere.get(p.sphereId);
        if (list) list.push(p);
        else bySphere.set(p.sphereId, [p]);
      }
    }
    for (const [id, list] of [...byProject.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const name = projects.find(x => x.id === id)?.name;
      groups.push({ key: `project:${id}`, title: name ? `Проект «${name}»` : 'Проект', personas: list.sort(byTitle) });
    }
    for (const [id, list] of [...bySphere.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      groups.push({ key: `sphere:${id}`, title: 'Сфера', personas: list.sort(byTitle) });
    }
  }
  return groups.filter(g => g.personas.length > 0);
}

// Каталог области команды: только персоны этого проекта (с поиском). Заголовок группы
// пустой — имя проекта уже стоит заголовком рейла, дублировать его не нужно.
export function teamCatalog(team: readonly Persona[], query: string): PersonaGroup[] {
  const personas = searchPersonas(team, query).sort(byTitle);
  return personas.length ? [{ key: 'team', title: '', personas }] : [];
}

// «Ассистент по умолчанию» хаба: сначала явный дефолт владельца, иначе первая
// глобальная персона. null — глобальных персон нет вовсе.
export function defaultAssistant(all: readonly Persona[], defaultPersonaId: string | null): Persona | null {
  if (defaultPersonaId) {
    const chosen = all.find(p => p.id === defaultPersonaId);
    if (chosen) return chosen;
  }
  return globalPersonas(all)[0] ?? null;
}

// Руководитель команды: дефолт-персона проекта, а если её нет/она не в команде —
// первая персона состава. Ровно то, что показывает макет первым лицом команды.
export function teamLead(team: readonly Persona[], defaultPersonaId: string | null | undefined): Persona | null {
  if (defaultPersonaId) {
    const chosen = team.find(p => p.id === defaultPersonaId);
    if (chosen) return chosen;
  }
  return team[0] ?? null;
}

// «2 персоны», «5 персон» — подпись состава (макет: «Мастерская · 3 персоны»).
export function personasCount(n: number): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return `${n} персона`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${n} персоны`;
  return `${n} персон`;
}

// Зона персоны человеческим текстом — для визитки и строки каталога.
export function personaZoneText(p: Persona, projects: readonly Project[]): string {
  switch (p.scope) {
    case 'project': {
      const name = projects.find(x => x.id === p.projectId)?.name;
      return name ? `Проект «${name}»` : 'Проект';
    }
    case 'sphere':
      return 'Сфера';
    default:
      return 'Глобальная';
  }
}

const TOOL_LABEL: Record<string, string> = { tasks: 'Задачи', notes: 'Заметки', web: 'Веб' };

// Инструменты персоны: null/пусто — ограничений нет (это не «только чат»:
// пустой список означает «без сужения», что и показывает подпись).
export function toolsText(tools: readonly string[] | null | undefined): string {
  if (!tools || tools.length === 0) return 'Без ограничений';
  const known = tools.map(t => TOOL_LABEL[t] ?? t);
  return known.length === 3 && Object.keys(TOOL_LABEL).every(k => tools.includes(k))
    ? 'Все инструменты'
    : known.join(', ');
}

export function accessText(p: Persona): string {
  if (p.inheritsAccess) return 'От специальности';
  switch (p.access) {
    case 'readOnly': return 'Только чтение';
    case 'custom': return 'Свой список';
    default: return 'Полный';
  }
}

export function voiceText(p: Persona): string {
  return p.voice?.voice?.trim() || 'По умолчанию';
}

export interface PersonaFact {
  label: string;
  value: string;
}

// Факты визитки: то, что в макете стоит в блоке «Настройки». Модели и промпт сюда
// не входят — их редакторы живут в вкладках студии персоны (другой объём).
export function personaFacts(p: Persona, projects: readonly Project[]): PersonaFact[] {
  return [
    { label: 'Зона', value: personaZoneText(p, projects) },
    { label: 'Доступ', value: accessText(p) },
    { label: 'Голос', value: voiceText(p) },
    { label: 'Память', value: p.memoryEnabled ? 'Включена' : 'Выключена' },
    { label: 'Инструменты', value: toolsText(p.tools) },
  ];
}

// Характер для визитки: контракт, а у старых записей — единый systemPrompt.
export function personaCharacter(p: Persona): string {
  return p.contract?.character?.trim() || p.systemPrompt?.trim() || '';
}

export function personaTone(p: Persona): string {
  return p.contract?.tone?.trim() || '';
}
