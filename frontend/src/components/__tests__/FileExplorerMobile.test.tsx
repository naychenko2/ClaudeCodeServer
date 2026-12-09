// П4 (фича b1bbcf43, stepRef П4): мобильный проход по папкам панели «Файлы»
// (screens-project.md «files»). Гонка «быстрый проход по двум папкам»: ответ
// ушедшей папки, пришедший позже, отбрасывается сверкой пути в loadDir — экран
// показывает последнюю папку. Мутация «без сверки пути» (убрать проверку
// mobileDirRef.current === path в loadDir) краснит ровно тест гонки: поздний
// ответ затирает мобильный список.
// Окружение — node + linkedom, как в AvatarMenuMobile.test.tsx: клики — el.click(),
// поиск — по документу.
import { describe, expect, it, vi, afterEach } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import type { Project, FileEntry } from '../../types';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(win, {
  matchMedia: () => ({
    matches: false, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
  }),
  // linkedom-окно без location: пустое состояние корня читает window.location.origin
  location: { origin: 'http://localhost:5000', hash: '', href: 'http://localhost:5000/' },
});
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('KeyboardEvent', win.KeyboardEvent);
vi.stubGlobal('CustomEvent', win.CustomEvent);
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Отложенные ответы api.files.list: порядок вызовов и разрешение — вручную,
// чтобы устроить гонку «ответ первой папки приехал позже»
const { listCalls, deferreds } = vi.hoisted(() => ({
  listCalls: [] as string[],
  deferreds: [] as { path: string; resolve: (e: FileEntry[]) => void }[],
}));

vi.mock('../../lib/api', () => ({
  api: {
    files: {
      list: (_projectId: string, path: string) => {
        listCalls.push(path);
        return new Promise<FileEntry[]>((resolve) => { deferreds.push({ path, resolve }); });
      },
      search: vi.fn(async () => []),
      createFile: vi.fn(), mkdir: vi.fn(), upload: vi.fn(), rename: vi.fn(),
      remove: vi.fn(), toMarkdown: vi.fn(), getContent: vi.fn(),
    },
  },
}));
vi.mock('../../lib/projectCapabilities', () => ({ useProjectFeature: () => true, featureReason: () => '' }));
vi.mock('../../lib/deviceAgent', () => ({ useProjectRoutes: () => ({ route: {}, can: () => true }) }));
vi.mock('../../lib/sync', () => ({
  toggleSyncMark: vi.fn(), useSyncMarks: () => new Map(), computeSyncState: () => null,
  isSyncing: () => false, isDownloaded: () => false, loadSyncMarks: () => {}, loadDownloadedSet: () => {},
}));
vi.mock('../../lib/notes', () => ({ bumpNotes: vi.fn(), getNotesSnapshot: () => ({}), useNotesByFile: () => new Map() }));
vi.mock('../../lib/signalr', () => ({ onFilesChanged: () => () => {} }));
vi.mock('../../lib/toast', () => ({ showToast: vi.fn() }));
vi.mock('../../lib/fileDownload', () => ({ downloadProjectFile: vi.fn(), downloadProjectFolder: vi.fn() }));
vi.mock('../../lib/ai/busy', () => ({ beginAiBusy: vi.fn(), endAiBusy: vi.fn() }));
vi.mock('../../lib/subsystems', () => ({ useSubsystem: () => true }));
vi.mock('../../lib/subsystems/registry', () => ({ useSlotItem: () => null }));
vi.mock('../../lib/git', () => ({ useGitState: () => ({ status: null }), ensureGit: vi.fn() }));
vi.mock('../../lib/defaultPersona', () => ({ useMe: () => ({ isChild: false }) }));
vi.mock('../../hooks/useOnline', () => ({ useOnline: () => true }));
vi.mock('../../features/chatContext/useContextButton', () => ({
  useContextButton: () => ({ available: false, on: false, inContext: false, title: '', toggle: vi.fn() }),
}));
vi.mock('../../features/chatContext/useFileContextMenu', () => ({ useFileContextMenu: () => ({ items: [], on: false }) }));
vi.mock('../../features/projects/members/contentRights', () => ({ canWriteContent: () => true }));
vi.mock('../../lib/selectionScope', () => ({ copyMarkdown: vi.fn() }));
vi.mock('../DeviceAgentGate', () => ({ DeviceAgentGate: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('../CapabilityGate', () => ({ CapabilityUnavailable: () => null }));
// ui-кит заменён заглушками: тесту нужны кнопки и поле, не вёрстка контролов
vi.mock('../ui', () => ({
  Modal: () => null,
  ModalActions: () => null,
  TextField: (p: { value: string; placeholder?: string }) =>
    createElement('input', { value: p.value, placeholder: p.placeholder, onChange: () => {}, 'data-testid': 'search-field' }),
  IconButton: (p: { title?: string; disabled?: boolean; onClick?: () => void; children?: React.ReactNode }) =>
    createElement('button', {
      title: p.title, disabled: p.disabled, onClick: p.onClick,
      'data-testid': p.title === 'На уровень вверх' ? 'up-btn' : undefined,
    }, p.children),
  Button: (p: { onClick?: () => void; children?: React.ReactNode }) => createElement('button', { onClick: p.onClick }, p.children),
  Menu: () => null,
  MenuItem: () => null,
  PanelHeaderSlot: () => null,
  FileTypeTile: () => null,
  FileStatusBadge: ({ status }: { status: string }) => createElement('span', null, status),
  SegmentedControl: () => null,
  SkeletonRow: () => null,
  useHasPanelHeader: () => false,
  usePanelHeaderHold: () => {},
}));

const { FileExplorer } = await import('../FileExplorer');

const dir = (name: string): FileEntry => ({ name, path: name, isDirectory: true, modified: '', isModified: false });
const file = (name: string, size: number): FileEntry => ({ name, path: name, isDirectory: false, size, modified: '', isModified: false });

// Свой project.id на тест: стор проводника (_explorerStore) живёт на уровне модуля
// и переживает размонтирование — общий id восстановил бы состояние прошлого теста.
// Свой контейнер на каждый mount: createRoot на том же контейнере React ругается
let seq = 0;
const roots: { unmount: () => void }[] = [];
function mount() {
  const project = { id: `p-mobile-${seq++}`, name: 'Тест' } as unknown as Project;
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  act(() => { root.render(createElement(FileExplorer, { project, isMobile: true, onOpenFile: vi.fn() })); });
  return root;
}
afterEach(() => {
  act(() => { roots.forEach(r => r.unmount()); });
  roots.length = 0;
});
const row = (path: string) => doc.querySelector(`[data-testid="file-row-${path}"]`) as HTMLElement | null;
const upBtn = () => doc.querySelector('[data-testid="up-btn"]') as HTMLButtonElement | null;

describe('мобильный проход по папкам (П4)', () => {
  it('поздний ответ первой папки отброшен', async () => {
    mount();
    // Корень: папки a и b, файл
    await act(async () => { deferreds[0].resolve([dir('a'), dir('b'), file('readme.md', 2048)]); });
    // Быстрый проход: в папку a, на уровень вверх, в папку b
    await act(async () => { row('a')!.click(); });
    await act(async () => { upBtn()!.click(); });
    await act(async () => { row('b')!.click(); });
    expect(listCalls).toEqual(['', 'a', 'b']);
    // Ответ папки b — экран показывает её
    await act(async () => { deferreds[2].resolve([file('b-file.md', 100)]); });
    expect(doc.body.textContent).toContain('b-file.md');
    // Поздний ответ папки a приезжает после — отбрасывается сверкой пути
    await act(async () => { deferreds[1].resolve([file('a-file.md', 200)]); });
    expect(doc.body.textContent).toContain('b-file.md');
    expect(doc.body.textContent).not.toContain('a-file.md');
  });

  it('строка 56 с размером, «на уровень вверх» неактивна в корне, поиск на месте', async () => {
    mount();
    await act(async () => { deferreds[deferreds.length - 1].resolve([dir('a'), file('readme.md', 2048)]); });
    const readme = row('readme.md');
    expect(readme).toBeTruthy();
    // Высота строки прохода — 56 (макет «files»), размер второй строкой
    expect(readme!.getAttribute('style')).toContain('height:56px');
    expect(readme!.textContent).toContain('2 КБ');
    // В корне «на уровень вверх» неактивна
    expect(upBtn()!.disabled).toBe(true);
    // Поиск файла — постоянное поле на мобиле
    expect(doc.querySelector('[data-testid="search-field"]')).toBeTruthy();
  });
});