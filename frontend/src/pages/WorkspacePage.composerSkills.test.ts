// Хвосты П7 (ревью R-П7, задача 94c3626f): composerSkillsFor — список навыков
// «/»-команд композера. Выключенные в мобильном списке «Навыки» (mutedSkills) не
// должны попадать в подсказки: без .filter пометка у переключателя врала бы про
// поведение ходов. Фильтр живёт в WorkspacePage, но страница целиком в тест не
// рендерится — логика вынесена в чистую экспортируемую функцию (паттерн
// projectChatContextFor из WorkspacePage.chatContext.test.ts).
//
// Мутация (убрать .filter в composerSkillsFor) → первый кейс краснеет.

import { describe, expect, it, vi } from 'vitest';
import { composerSkillsFor } from './WorkspacePage';
import type { SkillInfo, SkillsData } from '../types';

// signalr — no-op: модули графа страницы читают его при импорте (как в chatContext-тесте)
vi.mock('../lib/signalr', () => ({ onMessage: () => () => {} }));

// localStorage — vi.hoisted: модули графа страницы читают его при импорте
vi.hoisted(() => {
  (globalThis as any).self = globalThis;
  const store = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => store.clear(),
    key: () => null,
    get length() { return store.size; },
  } as Storage;
});

const skill = (name: string): SkillInfo => ({ name, description: '', filePath: `/s/${name}.md` });

// Состав как у живого ответа: проектные, глобальные, workflow, плагины
const data: SkillsData = {
  skills: [skill('alpha'), skill('beta')],
  projectSkills: [skill('project-only')],
  agents: [],
  workflows: [skill('flow')],
  plugins: [skill('plug:one')],
};

describe('WorkspacePage: composerSkillsFor — mute-фильтр «/»-команд (R-П7)', () => {
  it('выключенный навык не попадает в подсказки: skills, workflows и плагины фильтруются', () => {
    const out = composerSkillsFor(data, new Set(['beta', 'flow', 'plug:one']));
    expect(out.map(s => s.name), 'остался только навык, не попавший в mute').toEqual(['alpha']);
  });

  it('пустая пометка — полный состав в порядке skills → workflows → plugins', () => {
    const out = composerSkillsFor(data, new Set());
    expect(out.map(s => s.name)).toEqual(['alpha', 'beta', 'flow', 'plug:one']);
  });

  it('projectSkills в композер не входят (поведение прежнее)', () => {
    const out = composerSkillsFor(data, new Set());
    expect(out.map(s => s.name)).not.toContain('project-only');
  });

  it('skillsData null — пустой список без падения', () => {
    expect(composerSkillsFor(null, new Set(['x']))).toEqual([]);
  });
});