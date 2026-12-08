// Хвосты П7 (ревью R-П7, задача 94c3626f): мобильный экран «Навыки» — составной ключ
// строки. Одинаковое имя проектного и глобального навыка — легальная ситуация
// (конкатенация projectSkills+skills+workflows+plugins): ключ по одному имени давал
// бы duplicate key. Здесь: оба одноимённых навыка отрисованы и React не предупреждает
// про дубликаты ключей.
//
// Мутация (вернуть key={skill.name} в SkillsPanel.tsx) → тест краснеет: React в dev
// пишет console.error «Encountered two children with the same key».
// Окружение — node + linkedom (приём ServicesMobile.test.tsx).

import { describe, it, expect, vi, afterEach } from 'vitest';
import { parseHTML } from 'linkedom';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body></body></html>');
Object.assign(win, {
  matchMedia: (query: string) => {
    const m = /max-width:\s*(\d+)px/.exec(query);
    return {
      matches: m ? 360 <= Number(m[1]) : true,
      addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {},
    };
  },
  location: { origin: 'http://localhost:5000', href: 'http://localhost:5000/', hash: '', protocol: 'http:' },
  history: { back: () => {} },
});
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('CustomEvent', win.CustomEvent);
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.stubGlobal('localStorage', {
  getItem: () => null, setItem: () => {}, removeItem: () => {},
});
vi.stubGlobal('sessionStorage', {
  getItem: () => null, setItem: () => {}, removeItem: () => {},
});

// Состав списка держим в hoisted-объекте: мок api читает его на вызове list()
const h = vi.hoisted(() => ({ data: null as unknown }));

vi.mock('../../lib/api', () => ({ api: { skills: { list: () => Promise.resolve(h.data) } } }));

// react/react-dom импортируются ПОСЛЕ стабов: canUseDOM вычисляется на загрузке react-dom
const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { SkillsMobileList } = await import('../SkillsPanel');
import type { SkillsData } from '../../types';

let root: ReturnType<typeof createRoot> | null = null;

// Проект не передаём — гейт DeviceAgentGate прозрачен, тело рисуется напрямую
async function renderList() {
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  root = createRoot(host as unknown as HTMLElement);
  await act(async () => {
    root!.render(createElement(SkillsMobileList, { projectId: 'p1' }));
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });
}

const skill = (name: string) => ({ name, description: `описание ${name}`, filePath: `/s/${name}.md` });

afterEach(() => {
  act(() => { root?.unmount(); });
  root = null;
  doc.body.innerHTML = '';
  h.data = null;
});

describe('SkillsMobileList', () => {
  it('одноимённые проектный и глобальный навыки — две строки без duplicate key', async () => {
    h.data = {
      skills: [skill('dup')],
      projectSkills: [skill('dup')],
      agents: [],
    } satisfies SkillsData;

    const errors: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(a => (typeof a === 'string' ? a : String(a))).join(' '));
    });
    try {
      await renderList();
      // Считаем строки по mono-имени «/dup»: и строка, и Toggle внутри несут
      // role="switch", поэтому по роли они не различимы; обёртка имени тоже имеет
      // textContent «/dup» — берём только листовые span'ы (без вложенных)
      const names = Array.from(doc.querySelectorAll('span'))
        .filter(s => !s.querySelector('span') && s.textContent === '/dup');
      expect(names.length, 'оба одноимённых навыка отрисованы').toBe(2);
      const dupWarnings = errors.filter(m => m.includes('same key'));
      expect(dupWarnings, 'React не предупредил про дубликаты ключей').toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });
});