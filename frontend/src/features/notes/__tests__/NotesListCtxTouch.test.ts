// NotesList: контекстное меню на таче (R-М2, минор 1). Меню закрывается по
// window-mousedown+touchstart (NotesList.tsx:170-171); у карточки меню stopPropagation
// был только на mousedown — на таче touchstart доходил до window и закрывал меню
// до pointerdown по пункту, и тап по «Переместить в…» не выполнял действие.
// Инвариант: тап по пункту меню выполняет действие.
// Проба: touchstart эмулируется как всплытие от пункта через карточку меню —
// синтетический обработчик карточки зовёт stopPropagation, и событие до window
// НЕ доходит (семантика реального DOM); без стопа (мутация: снять onTouchStart
// с карточки, NotesList.tsx:760) тест краснеет на «меню живо после touchstart».
// Окружение — по образцу NotesListRole.test.ts: node + fakeDom + мок signalr.
import { act, createElement } from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NotesList } from '../NotesList';
import { api } from '../../../lib/api';
import { invalidateProjectsCache } from '../../projects/useAllProjects';
import type { NoteSummary, Project, ProjectRoleView } from '../../../types';
import { installFakeDom, uninstallFakeDom, mount, reactProps, textNodes } from '../../../components/chat/__tests__/fakeDom';

// signalr: цепочка импортов кита (lib/notes) тянет модуль; в node реальное
// соединение и localStorage не нужны — все подписки no-op
vi.mock('../../../lib/signalr', () => ({
  getConnection: () => ({ start: async () => {}, on: () => {}, stop: async () => {} }),
  onMessage: () => () => {},
  onPreviewMessage: () => () => {},
  onFilesChanged: () => () => {},
  onGitStatusChanged: () => () => {},
  onLocalModelMessage: () => () => {},
  onReconnected: () => () => {},
  joinUser: async () => {},
}));

const NOTE: NoteSummary = {
  id: 'n1', title: 'Заметка', source: 'p1', sourceLabel: 'Проект', path: 'docs/Заметка.md',
  tags: [], createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-11-01T08:00:00Z',
};

function projectWith(role?: ProjectRoleView): Project {
  return {
    id: 'p1', name: 'Проект', rootPath: '/home/an/proj',
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-11-02T00:00:00Z',
    myRole: role,
  };
}

let root: { unmount: () => void } | null = null;
let container: any = null;

function teardown() {
  act(() => { root?.unmount(); });
  root = null; container = null;
  vi.useRealTimers();
  uninstallFakeDom();
  vi.restoreAllMocks();
}

async function mountList(projects: Project[]) {
  installFakeDom();
  vi.useFakeTimers();
  vi.spyOn(api.projects, 'list').mockResolvedValue(projects);
  // bumpNotes → reloadNotes ходит в api.notes.list/folders: мок, чтобы перенос
  // не дёргал сеть из node-окружения
  vi.spyOn(api.notes, 'list').mockResolvedValue([NOTE]);
  vi.spyOn(api.notes, 'folders').mockResolvedValue([]);
  invalidateProjectsCache();
  const r = mount(createElement(NotesList, {
    notes: [NOTE],
    selectedId: null,
    onSelect: () => {},
    sourceFilter: 'p1',
    onCreateInFolder: () => {}, onMoved: () => {}, onDeleted: () => {}, onIdsRemapped: () => {},
  }));
  root = r.root; container = r.container;
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
}

const hasText = (t: string) => textNodes(container).some(n => n.includes(t));

// Найти строку по тексту и подняться до предка с нужным React-пропом
function rowWith(text: string, prop: string): any {
  let hit: any = null;
  const walk = (n: any): void => {
    if (hit) return;
    if (n.nodeType === 3 && (n.nodeValue ?? '').includes(text)) { hit = n; return; }
    for (const c of n.childNodes ?? []) walk(c);
  };
  walk(container);
  let el = hit;
  while (el && !((reactProps(el) ?? {})[prop])) el = el.parentNode;
  return el;
}

async function openCtx(text: string) {
  const row = rowWith(text, 'onContextMenu');
  expect(row, `строка «${text}» с onContextMenu`).not.toBeNull();
  await act(async () => {
    const fn = (reactProps(row) as any).onContextMenu as (e: unknown) => void;
    fn({ preventDefault: () => {}, stopPropagation: () => {}, clientX: 10, clientY: 10 });
  });
}

// Контейнер контекстного меню: единственный узел с пропом onMouseDown
const menuEl = (): any => {
  let hit: any = null;
  const walk = (n: any): void => {
    if (hit) return;
    if (n.nodeType === 1 && (reactProps(n) ?? {}).onMouseDown) { hit = n; return; }
    for (const c of n.childNodes ?? []) walk(c);
  };
  walk(container);
  return hit;
};

describe('NotesList: контекстное меню на таче (R-М2)', () => {
  afterEach(teardown);

  it('тап по пункту: touchstart не закрывает меню, «Переместить в…» → цель выполняет move', async () => {
    const move = vi.spyOn(api.notes, 'move').mockResolvedValue({ ...NOTE, path: 'Заметка.md' });
    await mountList([projectWith('editor')]);
    await openCtx('Заметка');
    // window-слушатели меню регистрируются через setTimeout(0) в эффекте (:169)
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    expect(menuEl(), 'меню открыто').not.toBeNull();

    // Тап по пункту = touchstart (всплытие от пункта через карточку; стоп на
    // карточке — событие до window не доходит) + pointerdown по пункту
    const tapItem = async (text: string) => {
      const item = rowWith(text, 'onPointerDown');
      expect(item, `пункт «${text}» найден`).not.toBeNull();
      const ev: any = { type: 'touchstart', stopped: false, stopPropagation() { ev.stopped = true; } };
      for (const el of [item, menuEl()]) {
        (reactProps(el) ?? {}).onTouchStart?.(ev);
        if (ev.stopped) break;
      }
      if (!ev.stopped) {
        // Событие дошло до window — close-обработчик закрывает меню (сценарий дефекта)
        await act(async () => { window.dispatchEvent(ev); });
      }
      expect(menuEl(), `меню живо после touchstart на «${text}»`).not.toBeNull();
      await act(async () => { (reactProps(item) as any).onPointerDown({ stopPropagation: () => {} }); });
      await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    };

    await tapItem('Переместить в...');
    expect(hasText('Корень'), 'список целей переноса открылся').toBe(true);

    await tapItem('Корень');
    expect(move, 'действие выполнено: api.notes.move(id, null)').toHaveBeenCalledWith('n1', null);
  });
});