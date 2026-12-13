// Х7 (фича b1bbcf43, stepRef Х7): мобильный профиль персоны — «Написать» с
// single-flight на двойной тап (один чат, не два) и разделы профиля строками 48.
//
// Окружение — node + linkedom, как в LoginPageMobile.test.tsx: matchMedia включает
// мобильную ветку (360 ≤ порог), api — мок с промисом in-flight, тест сам разрешает.
// Сеть в эффектах профиля (привязки, чаты, память, голоса) — моки с пустыми ответами.
//
// Мутация к «двойной тап Написать — один чат»: снять в PersonaPreview.handleTalk
// строку `if (talkInFlight.current) return;` → тест краснеет (два вызова createChat).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { parseHTML } from 'linkedom';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body></body></html>');
// Ширина вьюпорта: 360 — телефонный портрет; Button/Chip решают мобильную ветку через useIsMobile
let viewportWidth = 360;
Object.assign(win, {
  matchMedia: (query: string) => {
    const m = /max-width:\s*(\d+)px/.exec(query);
    return {
      matches: m ? viewportWidth <= Number(m[1]) : true,
      addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {},
    };
  },
  location: { origin: 'http://localhost:5000', href: 'http://localhost:5000/' },
});
(doc as unknown as { oninput?: unknown }).oninput = null;
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function storageStub() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => { m.set(k, v); },
    removeItem: (k: string) => { m.delete(k); },
  };
}
vi.stubGlobal('localStorage', storageStub());
vi.stubGlobal('sessionStorage', storageStub());

// api.personas.createChat: каждый вызов держит промис in-flight; тест разрешает сам
const h = vi.hoisted(() => ({
  createChatCalls: [] as string[],
  pending: new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>(),
  idx: { n: 0 },
}));
vi.mock('../../../lib/api', () => ({
  api: {
    personas: {
      createChat: (id: string) => {
        h.createChatCalls.push(id);
        const i = h.idx.n++;
        return new Promise((res, rej) => { h.pending.set(i, { resolve: res, reject: rej }); });
      },
      bindings: () => Promise.resolve([]),
      chats: () => Promise.resolve([]),
      memory: () => Promise.resolve([]),
    },
    tts: { voices: () => Promise.resolve({ voices: [], configured: true }) },
    projects: { backgroundTileUrl: () => null },
    // Превью «Сейчас пойдёт» (обзор персоны, Ш6): пустой промис — резолв не
    // доезжает, карточка показывает модель персоны (фолбэк без сети)
    models: { preview: () => new Promise(() => {}) },
  },
}));
// Сторы студии: пустые и без сети
vi.mock('../../../lib/tasks', () => ({
  useTasks: () => [],
  ensureTasksLoaded: () => Promise.resolve(),
}));
vi.mock('../../../lib/models', () => ({
  modelProvider: (m?: string) => (m && m.startsWith('local') ? 'local-x' : 'cloud-x'),
  useModelLabel: () => 'Тест-модель',
  // Ключи мест — читает toQuery стора превью (lib/presets.ts)
  USAGE: { chatNew: 'chat-new', chatPersona: 'chat-persona', tasksExecutor: 'tasks-executor' },
}));
vi.mock('../../../lib/specialties', () => ({
  useSpecialtyCatalog: () => null,
  specialtyLabel: (_catalog: unknown, key?: string) => key ?? '',
  // Зеркало настоящего хелпера: ключ реестра сильнее встроенной специальности
  specialtyOf: (p: { specialtyKey?: string | null; specialty?: string | null }) =>
    p.specialtyKey ?? p.specialty ?? 'none',
}));
vi.mock('../../../lib/tts', () => ({
  previewVoice: () => Promise.resolve(),
  isSpeaking: () => false,
  VoicePreviewError: class VoicePreviewError extends Error {},
}));
// Лента активности на мобиле не рендерится, но импорт жив — глушим модуль
vi.mock('../PersonaActivityFeed', () => ({ PersonaActivityFeed: () => null }));
vi.mock('../personasActivity', () => ({ usePersonasActivity: () => ({ items: [], loading: false }) }));

// react/react-dom импортируются ПОСЛЕ стабов (canUseDOM вычисляется на загрузке)
const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { PersonaPreview } = await import('../PersonaPreview');
const { C } = await import('../../../lib/design');
const { api } = await import('../../../lib/api');
const persona = {
  id: 'per-1', ownerId: 'o1', name: 'Светлана', role: 'Дизайнер', handle: 'designer',
  scope: 'global', access: 'full', memoryEnabled: false,
  avatar: { kind: 'initials' }, tools: ['tasks', 'notes', 'web'],
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z',
} as unknown as import('../types').Persona;

let root: ReturnType<typeof createRoot> | null = null;

async function renderProfile() {
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  root = createRoot(host as unknown as HTMLElement);
  await act(async () => {
    root!.render(createElement(PersonaPreview, {
      persona,
      accent: C.accent,
      isMobile: true,
      onOpenSession: () => {},
      // Тот же контракт, что у студии: «Написать» зовёт старт чата с personaId
      onTalk: () => (api.personas.createChat(persona.id, {}) as Promise<unknown>),
    }));
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });
}

const buttons = () => Array.from(doc.querySelectorAll('button')) as HTMLButtonElement[];
const btnTalk = () => buttons().find(b => (b.textContent ?? '').includes('Написать'));
const btnRow = (label: string) => buttons().find(b => (b.textContent ?? '').includes(label));

beforeEach(() => {
  h.createChatCalls = [];
  h.pending.clear();
  h.idx.n = 0;
});

afterEach(() => {
  act(() => { root?.unmount(); });
  root = null;
  doc.body.innerHTML = '';
});

describe('PersonaProfileMobile (Х7)', () => {
  it('двойной тап Написать — один чат', async () => {
    await renderProfile();
    const btn = btnTalk();
    expect(btn, 'кнопка «Написать» на мобильном профиле есть').toBeTruthy();

    // Двойной тап до ответа сервера: второй клик отбрасывается блокировкой handleTalk
    await act(async () => {
      btn!.click();
      btn!.click();
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    expect(h.createChatCalls, 'двойной тап — ровно один чат').toHaveLength(1);
    expect(h.createChatCalls[0]).toBe('per-1');

    // Отпускаем запрос — блокировка снимается (после неё тап снова проходит)
    await act(async () => {
      h.pending.get(0)!.resolve({ id: 'chat-1' });
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
  });

  it('мобильный профиль: «Написать» — цель 48, разделы — строки 48', async () => {
    await renderProfile();
    const talk = btnTalk();
    expect(talk!.style.minHeight, 'главная кнопка «Написать» не ниже 48').toBe('48px');
    // Разделы профиля вместо вкладок: строки 48 со счётчиком
    const memory = btnRow('Память');
    expect(memory, 'строка раздела «Память» есть').toBeTruthy();
    expect(memory!.style.minHeight, 'строка раздела не ниже 48').toBe('48px');
    const tasks = btnRow('Задачи');
    expect(tasks, 'строка раздела «Задачи» есть').toBeTruthy();
    expect(tasks!.style.minHeight).toBe('48px');
  });
});