// Точки входа студии в соседние подсистемы: каждая строка либо ведёт туда, где
// редактор уже живёт, либо честно остаётся подписью без перехода.
//
// Мутации, на которых кейсы краснеют:
// — у «Плагинов» без проекта появляется run (нажатие уходит в событие без projectId);
// — «Модели» перестают открывать #/models и уходят в navPush;
// — «Процессы» не зовут переданный обработчик редактора.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Project } from '../../../../types';

const navPush = vi.hoisted(() => vi.fn());
vi.mock('../../../../lib/nav', () => ({ navPush }));

const { installFakeDom, uninstallFakeDom } =
  await import('../../../../components/chat/__tests__/fakeDom');
const { relatedScreens } = await import('../relatedScreens');

const project = { id: 'p1', name: 'Мастерская' } as Project;

const win = () => globalThis as unknown as {
  window: { addEventListener: (t: string, fn: (e: { type: string; detail?: unknown }) => void) => void;
  removeEventListener: (t: string, fn: (e: { type: string; detail?: unknown }) => void) => void };
};

describe('реестр «Связанные экраны»', () => {
  beforeAll(() => { installFakeDom(); });
  afterAll(() => { uninstallFakeDom(); });

  it('состав и порядок строк — как в макете', () => {
    const ids = relatedScreens({ project: null }).map(s => s.id);
    expect(ids).toEqual(['specialties', 'processes', 'spheres', 'models', 'spend', 'mcp', 'plugins', 'notes', 'memory']);
  });

  it('без проекта «Процессы» и «Плагины» — подписи без перехода', () => {
    const screens = relatedScreens({ project: null });
    expect(screens.find(s => s.id === 'processes')?.run).toBeUndefined();
    expect(screens.find(s => s.id === 'plugins')?.run).toBeUndefined();
    // У MCP перехода нет всегда: реестр живёт в меню профиля
    expect(screens.find(s => s.id === 'mcp')?.run).toBeUndefined();
  });

  it('«Процессы» с проектом открывают переданный редактор', () => {
    const onOpenProcesses = vi.fn();
    const screens = relatedScreens({ project, onOpenProcesses });
    screens.find(s => s.id === 'processes')?.run?.();
    expect(onOpenProcesses).toHaveBeenCalledTimes(1);
  });

  it('«Плагины» с проектом шлют cc-open-plugins с его id', () => {
    const seen: unknown[] = [];
    const listener = (e: { detail?: unknown }) => seen.push(e.detail);
    win().window.addEventListener('cc-open-plugins', listener);
    relatedScreens({ project }).find(s => s.id === 'plugins')?.run?.();
    win().window.removeEventListener('cc-open-plugins', listener);
    expect(seen).toEqual([{ projectId: 'p1' }]);
  });

  it('специальности, сферы, расход и заметки уходят маршрутом', () => {
    navPush.mockClear();
    const screens = relatedScreens({ project: null });
    for (const id of ['specialties', 'spheres', 'spend', 'notes'] as const) {
      screens.find(s => s.id === id)?.run?.();
    }
    expect(navPush.mock.calls.map(c => (c[0] as { screen: string }).screen))
      .toEqual(['specialties', 'projects', 'spend', 'notes']);
  });

  it('«Модели» идут диплинком #/models (в NavSnapshot такого поля нет)', () => {
    const seen: unknown[] = [];
    const listener = (e: { detail?: unknown }) => seen.push(e.detail);
    win().window.addEventListener('cc-open-url', listener);
    relatedScreens({ project: null }).find(s => s.id === 'models')?.run?.();
    win().window.removeEventListener('cc-open-url', listener);
    expect(seen).toEqual([{ url: '#/models' }]);
  });

  it('«Память» без обработчика — подпись, с обработчиком — переход', () => {
    expect(relatedScreens({ project }).find(s => s.id === 'memory')?.run).toBeUndefined();
    const onOpenMemory = vi.fn();
    relatedScreens({ project, onOpenMemory }).find(s => s.id === 'memory')?.run?.();
    expect(onOpenMemory).toHaveBeenCalledTimes(1);
  });
});
