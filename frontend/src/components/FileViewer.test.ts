// FileViewer — «просмотр в центре» (волна «страница как файл»). Минимальный набор,
// защищающий неизменность поведения (у FileViewer в frontend/ раньше не было НИ ОДНОГО
// теста — Глеб MAJOR-1: «вид и поведение не изменились» было нечем доказать):
//   • Esc закрывает ОДИН раз (MAJOR-1: дубль useEscapeClose убран — единственный слушатель
//     вешает оболочка CenterViewShell; мутация «вернуть второй useEscapeClose» красит);
//   • Esc не перехватывает, если печатают в поле (INPUT) — Escape нужнее ему;
//   • кнопка закрытия (X) закрывает;
//   • имя файла в шапке (mono 700) + ellipsis (п.4: осознанное улучшение, Майя на приёмке);
//   • скрытый центр (offsetParent === null, файл под открытой страницей фичи) — Esc не
//     закрывает файл (п.5: один Esc не должен закрыть и страницу, и файл).
//
// Окружение node (без jsdom): fakeDom (mount) + spyOn на api.files (getContent/getDiff/
// fileUrl) + toast no-op. Файл — простой .txt (isMarkdown=false → useDocProps не тянет
// api.docs; без медиа → streamUrl не зовётся).

import { act } from 'react';
import { createElement } from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { FileViewer, __test, type WriteActionHooks } from './FileViewer';
import { api } from '../lib/api';
import { getFileContext, subscribeFileContext } from '../lib/ai/fileContext';
import type { Project } from '../types';
import { installFakeDom, uninstallFakeDom, mount, findNodeByAttr, textNodes, reactProps } from './chat/__tests__/fakeDom';

vi.mock('../lib/toast', () => ({ showToast: () => {} }));
// В node navigator.onLine не определён → «офлайн», а в офлайне «Править» не рисуется
vi.mock('../hooks/useOnline', () => ({ useOnline: () => true }));
// signalr: ensureGit (wireRealtime) строит соединение и читает localStorage — в node без
// сервера/хранилища это падает. Все подписки — no-op (вернуты unsubscribe-fункции).
vi.mock('../lib/signalr', () => ({
  getConnection: () => ({ start: async () => {}, on: () => {}, stop: async () => {} }),
  onMessage: () => () => {},
  onPreviewMessage: () => () => {},
  onFilesChanged: () => () => {},
  onGitStatusChanged: () => () => {},
  onLocalModelMessage: () => () => {},
  onReconnected: () => () => {},
  joinUser: async () => {},
}));

// Минимальный проект (id/name/rootPath/createdAt/updatedAt — обязательные поля).
const project: Project = {
  id: 'p1', name: 'Проект', rootPath: '/home/an/proj',
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z',
};

// Установить window-слушатели (Esc-обработчик CenterViewShell вешает window.addEventListener)
// и document.querySelector (guard [role=dialog]/[role=menu]) — как в FeaturePage.test.ts.
function wireWindow() {
  const win = globalThis as any;
  const doc = (globalThis as any).document;
  if (!win.window.addEventListener) {
    const listeners: Record<string, Set<Function>> = {};
    win.window.addEventListener = (t: string, f: Function) => { (listeners[t] ??= new Set()).add(f); };
    win.window.removeEventListener = (t: string, f: Function) => { listeners[t]?.delete(f); };
    win.window.dispatchEvent = (e: { type: string }) => { listeners[e.type]?.forEach(f => f(e)); return true; };
    win.__winListeners = listeners;
  }
  if (!doc.querySelector) doc.querySelector = () => null;
  return { win, doc };
}

function mountViewer(onClose: () => void, isMobile = false, extra: Record<string, unknown> = {}) {
  installFakeDom();
  const { win, doc } = wireWindow();
  const { root, container } = mount(createElement(FileViewer, {
    project, filePath: 'docs/readme.txt', onClose, isMobile, ...extra,
  }));
  return { root, container, win, doc };
}

// Прогнать microtasks (api.files.getContent/getDiff — resolved-промисы) + таймеры.
async function flush() {
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
}

function esc(win: any, target: unknown = { tagName: 'DIV', isContentEditable: false }) {
  win.window.dispatchEvent({ type: 'keydown', key: 'Escape', defaultPrevented: false, target });
}

// Элемент role=button, чей потомок-текст равен `text` (BackButton: видимая подпись → кнопка).
function findButtonByText(container: unknown, text: string): { getAttribute: (k: string) => string | null } | null {
  let hit: { getAttribute: (k: string) => string | null } | null = null;
  const walk = (n: { nodeType?: number; nodeValue?: string; parentNode?: unknown; childNodes?: unknown[] }) => {
    if (hit) return;
    if (n.nodeType === 3 && n.nodeValue === text) {
      let p = n.parentNode as { getAttribute?: (k: string) => string | null; parentNode?: unknown } | null;
      while (p && p.getAttribute?.('role') !== 'button') p = p.parentNode ?? null;
      hit = p as { getAttribute: (k: string) => string | null } | null;
      return;
    }
    for (const c of n.childNodes ?? []) walk(c as never);
  };
  walk(container as never);
  return hit;
}

// Окружение прогона: таймеры, storage, заглуки api.files. Ответ getContent по умолчанию
// БЕЗ branch/isAnchor — это и есть случай «источник неизвестен» (relay-путь, R-F1a);
// тесты метки дерева переопредивают его сами. contentSpy держится снаружи, чтобы их
// можно было переписать и посмотреть, что реально ушло в вызов.
let contentSpy: { mockResolvedValue: (v: unknown) => void; mock: { calls: unknown[][] } } | null = null;

function setupMocks() {
  vi.useFakeTimers();
  // localStorage/sessionStorage — node их не несёт; ensureGit → joinUserGroup их читает.
  const store: Record<string, string> = {};
  (globalThis as any).localStorage = {
    getItem: (k: string) => (k in store ? store[k] : null),
    setItem: (k: string, v: string) => { store[k] = String(v); },
    removeItem: (k: string) => { delete store[k]; },
    clear: () => { for (const k of Object.keys(store)) delete store[k]; },
    key: () => null, get length() { return Object.keys(store).length; },
  };
  (globalThis as any).sessionStorage = (globalThis as any).localStorage;
  contentSpy = vi.spyOn(api.files, 'getContent').mockResolvedValue({
    content: 'hello world', isBinary: false, isImage: false, mimeType: 'text/plain', fileSize: 11,
  }) as never;
  vi.spyOn(api.files, 'getDiff').mockResolvedValue({ diff: null });
  vi.spyOn(api.files, 'fileUrl').mockReturnValue('http://localhost:5000/files/x');
}

function teardown() {
  vi.useRealTimers();
  uninstallFakeDom();
  vi.restoreAllMocks();
  contentSpy = null;
}

describe('FileViewer: Esc / закрытие / имя в шапке', () => {
  beforeEach(setupMocks);
  afterEach(teardown);

  // MAJOR-1: один Esc → ровно один вызов onClose. Дубль useEscapeClose (старый локальный
  // Esc в FileViewer) звал handleClose ДВАЖДЫ; мутация «вернуть второй useEscapeClose»
  // даёт 2 вызова → тест краснеет.
  it('Esc: закрывает ровно один раз (один слушатель, не два)', async () => {
    const onClose = vi.fn();
    const { win } = mountViewer(onClose);
    await flush();
    esc(win);
    expect(onClose, 'один Esc → ровно один handleClose/onClose').toHaveBeenCalledTimes(1);
  });

  it('Esc, когда печатают в поле (INPUT): не перехватывает', async () => {
    const onClose = vi.fn();
    const { win } = mountViewer(onClose);
    await flush();
    esc(win, { tagName: 'INPUT', isContentEditable: false });
    expect(onClose, 'Escape нужнее полю — файл не закрыт').not.toHaveBeenCalled();
  });

  it('кнопка закрытия (X, desktop): закрывает', async () => {
    const onClose = vi.fn();
    const { container } = mountViewer(onClose);
    await flush();
    // X — ToolbarIconButton с title «Закрыть»; ищем по title и кликаем.
    const close = findCloseButton(container);
    expect(close, 'кнопка закрытия в шапке').not.toBeNull();
    // React держит onClick в reactProps узла; вызываем напрямую (fakeDom не диспатчит клики).
    const onClick = (reactProps(close as never) ?? {}) as { onClick?: () => void };
    expect(onClick.onClick, 'onClick на кнопке закрытия').toBeDefined();
    onClick.onClick!();
    expect(onClose, 'клик по X → handleClose').toHaveBeenCalledTimes(1);
  });

  // m2 (Майя): aria-label с полным текстом возврата (BackButton, мобила). Полный текст
  // «К списку файлов» — в title И aria-label; видимая подпись — короткая «Файлы».
  // Мутация «убрать aria-label из BackButton/CenterViewShell» красит.
  it('m2: aria-label «К списку файлов» (BackButton, мобила), видимая подпись «Файлы»', async () => {
    const onClose = vi.fn();
    const { container } = mountViewer(onClose, true);
    await flush();
    // aria-label — полный текст возврата.
    const back = findNodeByAttr(container, 'aria-label', 'К списку файлов');
    expect(back, 'aria-label «К списку файлов» (BackButton, мобила)').not.toBeNull();
    // Видимая подпись — короткая «Файлы» (текст внутри кнопки).
    expect(textNodes(back as never).join(''), 'видимая подпись «Файлы»').toContain('Файлы');
  });

  it('имя файла в шапке (mono 700): основа — ellipsis, расширение — отдельный flex-item (Глеб m1 = Майя m4)', async () => {
    const onClose = vi.fn();
    const { container } = mountViewer(onClose);
    await flush();
    // Имя — span[data-testid=file-name] (CenterViewShell): mono 700, flex-контейнер.
    const name = findNodeByAttr(container, 'data-testid', 'file-name');
    expect(name, 'имя файла в шапке (data-testid=file-name)').not.toBeNull();
    const style = (name as unknown as { style: Record<string, string> }).style;
    expect(style.fontWeight, 'имя — mono 700').toBe('700');
    // Обёртка (data-testid) — БЕЗ ellipsis (мутация: перенести стиль на обёртку → red).
    expect(style.textOverflow, 'ellipsis НЕ на обёртке (data-testid)').toBeUndefined();
    // Имя — flex-контейнер: дети = [основа, расширение] (readme.txt → 'readme' + '.txt').
    const kids = (name as unknown as { childNodes: { nodeType: number; style: Record<string, string> }[] })
      .childNodes.filter(c => c.nodeType === 1);
    // 1) Основа — первый flex-item: ellipsis (сжимается «…»). Мутация «убрать ellipsis» → red.
    const base = kids[0] as { style: Record<string, string> } | undefined;
    expect(base, 'основа имени (первый flex-item)').toBeDefined();
    expect(base!.style.overflow, 'ellipsis: overflow hidden').toBe('hidden');
    expect(base!.style.textOverflow, 'ellipsis: textOverflow ellipsis').toBe('ellipsis');
    expect(base!.style.whiteSpace, 'ellipsis: whiteSpace nowrap').toBe('nowrap');
    expect(textNodes(base! as never).join(''), 'основа содержит имя файла').toContain('readme');
    // 2) Расширение — ОТДЕЛЬНЫЙ flex-item с flexShrink:0 (не уходит под многоточие).
    // Мутация «вложить расширение внутрь обрезаемого span» → flexShrink:0 пропадает → red.
    const ext = kids[1] as { style: Record<string, string> } | undefined;
    expect(ext, 'расширение — отдельный элемент (второй flex-item)').toBeDefined();
    expect(ext!.style.flexShrink, 'расширение — flexShrink:0 (всегда видно)').toBe('0');
    expect(textNodes(ext! as never).join(''), 'расширение = .txt').toBe('.txt');
  });

  // m2 (Майя): у BackButton полный текст возврата — не только в title, но и в aria-label
  // (видимая подпись короткая, «Файлы»). Мутация «убрать ariaLabel» → aria-label пуст → red.
  it('m2: BackButton (мобила) — aria-label с полным текстом («К списку файлов»)', async () => {
    const onClose = vi.fn();
    const { container } = mountViewer(onClose, true);
    await flush();
    const btn = findButtonByText(container, 'Файлы');
    expect(btn, 'BackButton (role=button) с подписью «Файлы»').not.toBeNull();
    expect(btn!.getAttribute('aria-label'), 'aria-label = полный текст возврата').toBe('К списку файлов');
  });

  // п.5: скрытый центр (display:none → offsetParent === null) — Esc не закрывает файл.
  // Симуляция: ставим offsetParent=null на корень (как FeatureCenter прячет центр
  // display:none, когда открыта страница фичи). Мутация «убрать проверку offsetParent»
  // в useEscapeClose → тест краснеет.
  it('п.5: скрытый центр (offsetParent=null) — Esc не закрывает файл', async () => {
    const onClose = vi.fn();
    const { win, container } = mountViewer(onClose);
    await flush();
    // Корень CenterViewShell — div с background bgCard; ищем его по data-testid=file-name
    // (внутри) и поднимаемся до корня, либо ловим корень по ref. Проще: корень — первый
    // div контейнера. Ставим на нём offsetParent=null (display:none).
    const rootEl = (container as unknown as { childNodes: { childNodes: unknown[] }[] }).childNodes[0]
      ?? (container as unknown as { childNodes: unknown[] })[0];
    // Корень FileViewer = корень CenterViewShell (div). Находим его: у него data-testid нет,
    // но он — родитель span[data-testid=file-name].
    const name = findNodeByAttr(container, 'data-testid', 'file-name');
    let root: unknown = name;
    while (root && (root as { parentNode: unknown }).parentNode !== (container as unknown)) {
      root = (root as { parentNode: unknown }).parentNode;
    }
    // Корень — ближайший предок name, чей parentNode === container.
    const rootDiv = root as { offsetParent?: unknown; style?: Record<string, string> };
    rootDiv.offsetParent = null; // display:none (центр под открытой страницей фичи)
    esc(win);
    expect(onClose, 'скрытый центр — Esc не закрывает файл (п.5)').not.toHaveBeenCalled();
    // Контроль: видимый центр (offsetParent ≠ null) — Esc закрывает.
    rootDiv.offsetParent = { tagName: 'BODY' };
    esc(win);
    expect(onClose, 'видимый центр — Esc закрывает').toHaveBeenCalledTimes(1);
  });
});

// F2b (фича «Резолвинг ссылок по worktree»): проп sessionId доходит до эндпоинта, а файл,
// пришедший НЕ из заявленного дерева, помечен в шапке чипом «из дерева <ветка>» — фолбэк
// по worktree есть, но он не тихий (разрез bc27cbee §1). Мутации:
//   • вернуть `fileContent?.isAnchor === false` в treeChipVisible → тесты «при undefined
//     isAnchor и branch чип есть» и «при isAnchor=true и branch чип есть» краснеют;
//   • не передать sessionId в getContent → тест про аргумент краснеет.
describe('FileViewer: проп sessionId и чип «из дерева <ветка>»', () => {
  beforeEach(setupMocks);
  afterEach(teardown);

  const contentWith = (tree: { branch?: string; isAnchor?: boolean }) => ({
    content: 'hello world', isBinary: false, isImage: false, mimeType: 'text/plain', fileSize: 11, ...tree,
  });

  it('при isAnchor=false виден чип с именем ветки, sessionId ушёл в getContent', async () => {
    contentSpy!.mockResolvedValue(contentWith({ branch: 'feat/worktree-material-links', isAnchor: false }));
    const { container } = mountViewer(vi.fn(), false, { sessionId: 'sess-1' });
    await flush();
    // Проп доходит до эндпоинта: 4-й аргумент getContent — { sessionId }
    expect(contentSpy!.mock.calls[0][3], 'sessionId передан opts-аргументом getContent').toEqual({ sessionId: 'sess-1' });
    const chip = findNodeByAttr(container, 'data-testid', 'file-tree-chip');
    expect(chip, 'чип «из дерева <ветка>» в шапке').not.toBeNull();
    expect(textNodes(chip as never).join(''), 'в чипе имя ветки').toContain('из дерева feat/worktree-material-links');
  });

  // Хвост R-F1a: для relay-пути branch есть, а isAnchor может отсутствовать — файл всё равно
  // не из корня, чип нужен.
  it('при undefined isAnchor и branch чип есть (файл не из корня — только чтение)', async () => {
    contentSpy!.mockResolvedValue(contentWith({ branch: 'feat/worktree-material-links' }));
    const { container } = mountViewer(vi.fn(), false, { sessionId: 'sess-1' });
    await flush();
    expect(findNodeByAttr(container, 'data-testid', 'file-tree-chip'), 'файл не из корня — метка есть').not.toBeNull();
  });

  // Файл из дерева-анкера (чат с привязкой к дереву) тоже открыт только для чтения —
  // чип с объяснением обязателен, текст подсказки — про «дерево вашего чата»
  it('при isAnchor=true и branch чип есть, подсказка про дерево вашего чата', async () => {
    contentSpy!.mockResolvedValue(contentWith({ branch: 'main', isAnchor: true }));
    const { container } = mountViewer(vi.fn(), false, { sessionId: 'sess-1' });
    await flush();
    const chip = findNodeByAttr(container, 'data-testid', 'file-tree-chip');
    expect(chip, 'файл из анкера — метка есть').not.toBeNull();
    expect(findNodeByAttr(container, 'title', 'Файл открыт из дерева вашего чата (main), только чтение. Правка и дифф доступны для файла из основного дерева'), 'своя подсказка').not.toBeNull();
  });

  it('при branch=null (файл из корня) чипа нет', async () => {
    contentSpy!.mockResolvedValue(contentWith({ branch: null as never, isAnchor: true }));
    const { container } = mountViewer(vi.fn(), false, { sessionId: 'sess-1' });
    await flush();
    expect(findNodeByAttr(container, 'data-testid', 'file-tree-chip'), 'файл из корня — метки нет').toBeNull();
  });

  // Без пропа вызов остаётся прежним (старые вызывающие не меняются)
  it('без sessionId в getContent нет opts-аргумента', async () => {
    const { container } = mountViewer(vi.fn());
    await flush();
    expect(contentSpy!.mock.calls[0][3], 'без пропа — старая сигнатура вызова').toBeUndefined();
    expect(findNodeByAttr(container, 'data-testid', 'file-tree-chip'), 'без дерева-метки').toBeNull();
  });
});

// Шаг П (FINAL Б1): файл из неосновного дерева — только чтение. Правка, откат и дифф пишут
// и читают КОРЕНЬ проекта, а не показанную версию worktree, поэтому при branch != null их нет.
// Инвариант: branch == null ⇔ файл из корня. Мутации:
//   • убрать `&& fromRoot` из canEdit → «Править» появляется при branch → тест краснеет;
//   • убрать `sessionId && r.branch != null` из условия загрузки diff → getDiff зовётся
//     при branch → тест про getDiff краснеет.
describe('FileViewer: файл не из корня — только чтение (fromRoot)', () => {
  beforeEach(setupMocks);
  afterEach(teardown);

  const diffSpy = () => vi.spyOn(api.files, 'getDiff').mockResolvedValue({ diff: '+a\n-b' });
  const contentWith = (tree: { branch?: string | null }) => ({
    content: 'hello world', isBinary: false, isImage: false, mimeType: 'text/plain', fileSize: 11, ...tree,
  });

  it('branch задан: нет «Править» и вкладки Diff, getDiff не вызван, чип подсказывает про основное дерево', async () => {
    const spy = diffSpy();
    contentSpy!.mockResolvedValue(contentWith({ branch: 'feat/x', isAnchor: false } as never));
    const { container } = mountViewer(vi.fn(), false, { sessionId: 'sess-1' });
    await flush();
    expect(findNodeByAttr(container as never, 'title', 'Править'), 'правка скрыта').toBeNull();
    expect((textNodes(container as never).includes('Diff') ? {} : null), 'вкладка Diff скрыта').toBeNull();
    expect(spy, 'дифф корня не запрашивается').not.toHaveBeenCalled();
    expect(findNodeByAttr(container, 'data-testid', 'file-tree-chip'), 'чип дерева на месте').not.toBeNull();
  });

  it('branch=null: «Править» и дифф есть', async () => {
    const spy = diffSpy();
    contentSpy!.mockResolvedValue(contentWith({ branch: null }));
    const { container } = mountViewer(vi.fn(), false, { sessionId: 'sess-1' });
    await flush();
    expect(findNodeByAttr(container as never, 'title', 'Править'), 'правка доступна').not.toBeNull();
    expect(spy, 'дифф запрошен').toHaveBeenCalled();
  });

  it('без sessionId (и relay без ветки) — как из корня', async () => {
    const spy = diffSpy();
    const { container } = mountViewer(vi.fn());
    await flush();
    expect(findNodeByAttr(container as never, 'title', 'Править')).not.toBeNull();
    expect(spy).toHaveBeenCalled();
  });

  // Бэк to-markdown читает и пишет КОРЕНЬ проекта: для файла из дерева чата действие недоступно.
  // Мутация: убрать `&& fromRoot` из ветки file.toMarkdown → первый тест краснеет.
  const runToMarkdown = async (tree: { branch?: string | null } | null, extra: Record<string, unknown>) => {
    const md = vi.spyOn(api.files, 'toMarkdown').mockResolvedValue({ savedPath: 'docs/readme.md' } as never);
    if (tree) contentSpy!.mockResolvedValue(contentWith(tree));
    const { win } = mountViewer(vi.fn(), false, extra);
    await flush();
    await act(async () => { win.window.dispatchEvent({ type: 'cc-ai-run', detail: { action: 'file.toMarkdown' } }); });
    await flush();
    return md;
  };

  it('branch задан: «Сохранить как Markdown» не доходит до api.files.toMarkdown', async () => {
    const md = await runToMarkdown({ branch: 'feat/x' }, { sessionId: 'sess-1' });
    expect(md).not.toHaveBeenCalled();
  });

  it('branch=null: действие доходит до toMarkdown', async () => {
    const md = await runToMarkdown({ branch: null }, { sessionId: 'sess-1' });
    expect(md).toHaveBeenCalledWith('p1', 'docs/readme.txt');
  });

  it('без sessionId: как раньше, доходит до toMarkdown', async () => {
    const md = await runToMarkdown(null, {});
    expect(md).toHaveBeenCalledWith('p1', 'docs/readme.txt');
  });
});

// Признак для AI-палитры (lib/ai/fileContext): FileViewer сообщает fromRoot и снимает его при
// размонтировании, оповещая подписчиков — открытая палитра пересчитает список.
// Мутация: убрать `return () => clearFileContext(filePath)` из эффекта → тест краснеет.
describe('FileViewer: признак fromRoot для AI-палитры', () => {
  beforeEach(setupMocks);
  afterEach(teardown);

  it('публикует признак, а при размонтировании снимает его и оповещает подписчиков', async () => {
    contentSpy!.mockResolvedValue({ content: 'x', isBinary: false, isImage: false, mimeType: 'text/plain', fileSize: 1, branch: 'feat/x' });
    const { root } = mountViewer(vi.fn(), false, { sessionId: 'sess-1' });
    await flush();
    expect(getFileContext(), 'файл из дерева чата — не из корня').toEqual({ path: 'docs/readme.txt', fromRoot: false });
    const fn = vi.fn();
    const off = subscribeFileContext(fn);
    await act(async () => { root.unmount(); });
    off();
    expect(fn, 'подписчики оповещены о сбросе').toHaveBeenCalled();
    expect(getFileContext(), 'признак снят').toBeUndefined();
  });
});

// Хвост п.28 (карточка 790595bd): гард `fromRoot` внутри handleSave/handleDelete/handleRevert.
// Из UI для файла из дерева чата эти обработчики не вызываются — их держат гейты рендера
// canEdit/canDelete/canRevert (см. describe выше). Гард — как раз против «нового вызова»:
// тест зовёт обработчики напрямую через тестовый хук __test.writeHooks — тот самый будущий
// вызывающий. Мутации:
//   • снять `if (!fromRoot) return false;` в handleSave → краснеет кейс save;
//   • снять `if (!fromRoot) return;` в handleDelete → кейс delete; в handleRevert → кейс revert;
//   • гард без условия (return всегда) → краснеет контрольный кейс «из корня».
describe('FileViewer: гард fromRoot внутри обработчиков записи (п.28)', () => {
  beforeEach(setupMocks);
  afterEach(teardown);

  const writeSpies = () => ({
    save: vi.spyOn(api.files, 'saveContent').mockResolvedValue(undefined),
    del: vi.spyOn(api.files, 'delete').mockResolvedValue(undefined),
    revert: vi.spyOn(api.files, 'revert').mockResolvedValue(undefined),
  });

  // Смонтировать вьюер и позвать обработчик записи через тестовый хук. tree=null — дефолтный
  // ответ getContent без branch (файл из корня); { branch } + sessionId — файл из дерева чата.
  const runWrite = async (
    tree: { branch?: string | null } | null,
    extra: Record<string, unknown>,
    call: (h: WriteActionHooks) => Promise<unknown>,
  ) => {
    const onClose = vi.fn();
    if (tree) contentSpy!.mockResolvedValue({ content: 'hello world', isBinary: false, isImage: false, mimeType: 'text/plain', fileSize: 11, ...tree } as never);
    mountViewer(onClose, false, extra);
    await flush();
    const hooks = __test.writeHooks.current;
    expect(hooks, 'тестовый хук не установлен — эффект FileViewer не держит обработчики').not.toBeNull();
    await act(async () => { await call(hooks!); });
    await flush();
    return { onClose };
  };

  it('файл из дерева чата: handleSave не доходит до api.files.saveContent', async () => {
    const spies = writeSpies();
    await runWrite({ branch: 'feat/x' }, { sessionId: 'sess-1' }, h => h.save());
    expect(spies.save, 'запись в корень недопустима для файла из дерева чата').not.toHaveBeenCalled();
  });

  it('файл из дерева чата: handleDelete не доходит до api.files.delete, файл не закрыт', async () => {
    const spies = writeSpies();
    const { onClose } = await runWrite({ branch: 'feat/x' }, { sessionId: 'sess-1' }, h => h.del());
    expect(spies.del, 'удаление корневого файла недопустимо').not.toHaveBeenCalled();
    expect(onClose, 'файл не закрыт').not.toHaveBeenCalled();
  });

  it('файл из дерева чата: handleRevert не доходит до api.files.revert', async () => {
    const spies = writeSpies();
    await runWrite({ branch: 'feat/x' }, { sessionId: 'sess-1' }, h => h.revert());
    expect(spies.revert, 'откат корневого файла недопустим').not.toHaveBeenCalled();
  });

  // Контроль: гард — не тотальный запрет. Файл из корня доходит до API (иначе три кейса
  // выше были бы зелёны и при безусловном return без условия).
  it('контроль: файл из корня — все три обработчика доходят до API', async () => {
    const spies = writeSpies();
    const { onClose } = await runWrite(null, {}, async h => { await h.save(); await h.del(); await h.revert(); });
    // Без etag (mock getContent его не отдаёт) — If-Match нет (4-й аргумент undefined),
    // etagOut — пустой sink: запрос ровно прежний (S2c-F2b)
    expect(spies.save, 'запись из корня проходит').toHaveBeenCalledWith('p1', 'docs/readme.txt', 'hello world', undefined, {});
    expect(spies.del, 'удаление из корня проходит').toHaveBeenCalledWith('p1', 'docs/readme.txt');
    expect(spies.revert, 'откат из корня проходит').toHaveBeenCalledWith('p1', 'docs/readme.txt');
    expect(onClose, 'удаление закрыло файл').toHaveBeenCalled();
  });
});

// FS-F1b: проп taskId — чтение из дерева автора задачи, только просмотр. Бэк не пишет под
// taskId вовсе (FilesController.SaveContent → 400), поэтому кнопок правки нет при любом
// ответе; 404 с причиной (FS-B2) доходит до фронта полем reason (features/files/api.ts) —
// вьюер показывает состояние, а не ошибку загрузки. Мутации:
//   • не передать taskId в основной getContent (:778) → красный тест про аргументы;
//   • снять `!taskId` из fromRoot → красный тест про «Править»;
//   • снять проверку ключа перед setState в эффекте загрузки → красный тест-гонка.
describe('FileViewer: проп taskId — дерево автора, только просмотр', () => {
  beforeEach(setupMocks);
  afterEach(teardown);

  // Реалистичный ответ taskId-ветки бэка: локатор всегда несёт branch (и из коммита тоже).
  const taskTree = (content: string) => ({
    content, isBinary: false, isImage: false, mimeType: 'text/plain', fileSize: 12,
    branch: 'feat/x', isAnchor: true,
  });

  // Свой mount: не «readme.txt», а другой путь (для .mid — проверки fileUrl).
  function mountAt(filePath: string, extra: Record<string, unknown>) {
    installFakeDom();
    wireWindow();
    const { root, container } = mount(createElement(FileViewer, {
      project, filePath, onClose: vi.fn(), isMobile: false, ...extra,
    }));
    return { root, container };
  }

  it('при taskId getContent получает {taskId}; «Править» и Diff нет, diff корня не запрошен', async () => {
    const diffSpy = vi.spyOn(api.files, 'getDiff').mockResolvedValue({ diff: '+a\n-b' });
    contentSpy!.mockResolvedValue(taskTree('hello world'));
    const { container } = mountViewer(vi.fn(), false, { taskId: 't1' });
    await flush();
    expect(contentSpy!.mock.calls[0][3], 'taskId передан opts-аргументом getContent').toEqual({ taskId: 't1' });
    expect(findNodeByAttr(container as never, 'title', 'Править'), 'только просмотр: кнопки правки нет').toBeNull();
    expect((textNodes(container as never).includes('Diff') ? {} : null), 'вкладка Diff скрыта').toBeNull();
    expect(diffSpy, 'дифф корня не запрашивается для файла из дерева задачи').not.toHaveBeenCalled();
  });

  it('при taskId URL картинки внутри md получает taskId', async () => {
    // Картинки markdown резолвятся в том же дереве, что и документ (resolveMarkdownImage):
    // без якоря они ушли бы из main, а документ — из дерева задачи
    contentSpy!.mockResolvedValue({ content: '![pic](pic.png)', isBinary: false, isImage: false, mimeType: 'text/markdown', fileSize: 15 });
    mountAt('docs/report.md', { taskId: 't1' });
    await flush();
    expect(api.files.fileUrl as never, 'картинка md резолвится в дереве задачи').toHaveBeenCalledWith('p1', 'docs/pic.png', undefined, 't1');
  });

  it('404 reason=branch_deleted — состояние «Материал удалён вместе с веткой»', async () => {
    // Так выглядит ответ features/files/api.ts после 404 {reason}: поле, не исключение
    contentSpy!.mockResolvedValue({ content: null, isBinary: false, isImage: false, reason: 'branch_deleted' });
    const { container } = mountViewer(vi.fn(), false, { taskId: 't1' });
    await flush();
    const text = textNodes(container as never).join(' ');
    expect(text, 'текст удалённого состояния').toContain('Материал удалён вместе с веткой');
    expect(text, 'обычный текст файла не рендерится').not.toContain('hello world');
    expect(findNodeByAttr(container as never, 'title', 'Править'), 'кнопки правки нет').toBeNull();
  });

  it('404 reason=binary — «Файл из ветки можно открыть только как текст»', async () => {
    contentSpy!.mockResolvedValue({ content: null, isBinary: false, isImage: false, reason: 'binary' });
    const { container } = mountViewer(vi.fn(), false, { taskId: 't1' });
    await flush();
    const text = textNodes(container as never).join(' ');
    expect(text, 'текст состояния бинаря из коммита').toContain('Файл из ветки можно открыть только как текст');
  });

  // Контракт ключа (projectId, path, sessionId, taskId): смена taskId во время загрузки —
  // новая загрузка, и только её ответ применяется. Мутация «снять проверку ключа перед
  // setState» в эффекте загрузки FileViewer → старый ответ вытесняет новый → красный.
  it('смена taskId во время загрузки — показан файл нового ключа', async () => {
    let resolveFirst: (v: unknown) => void = () => {};
    const spy = contentSpy as unknown as {
      mockImplementationOnce: (fn: () => Promise<unknown>) => void;
      mockResolvedValue: (v: unknown) => void;
    };
    spy.mockImplementationOnce(() => new Promise(r => { resolveFirst = r; })); // запрос t1 висит
    spy.mockResolvedValue(taskTree('BBBB новый ключ'));                        // запрос t2 готов сразу
    const { root, container } = mountViewer(vi.fn(), false, { taskId: 't1' });
    act(() => {
      root.render(createElement(FileViewer, {
        project, filePath: 'docs/readme.txt', onClose: vi.fn(), isMobile: false, taskId: 't2',
      }));
    });
    await flush();
    expect(contentSpy!.mock.calls.map(c => c[3]), 'смена taskId — новая загрузка со своим якорем')
      .toEqual([{ taskId: 't1' }, { taskId: 't2' }]);
    resolveFirst(taskTree('AAAA старый ключ'));
    await flush();
    const text = textNodes(container as never).join('');
    expect(text, 'ответ нового ключа применён').toContain('BBBB новый ключ');
    expect(text, 'устаревший ответ отброшен').not.toContain('AAAA старый ключ');
  });
});

// Кнопка закрытия (X) — ToolbarIconButton с title «Закрыть»; ищем по title.
function findCloseButton(container: unknown): unknown {
  let hit: unknown = null;
  const walk = (n: unknown) => {
    if (hit) return;
    const el = n as { nodeType?: number; attributes?: Record<string, string>; childNodes?: unknown[] };
    if (el.nodeType === 1 && el.attributes?.title === 'Закрыть') { hit = n; return; }
    for (const c of el.childNodes ?? []) walk(c);
  };
  walk(container);
  return hit;
}

// FS-F1g: плашка «Из ветки … · только просмотр» — только при taskId; подпись возврата — backLabel.
// Мутации: убрать `taskId &&` у Notice → «без taskId» краснеет; closeLabel вернуть "Файлы" → тест backLabel краснеет.
describe('FileViewer: плашка ветки и подпись возврата (FS-F1g)', () => {
  beforeEach(setupMocks);
  afterEach(teardown);

  it('taskId + branch — плашка с именем ветки', async () => {
    const { container } = mountViewer(vi.fn(), true, { taskId: 't1', branch: 'feat/x' });
    await flush();
    expect(textNodes(container as never).join(' ')).toContain('Из ветки feat/x · только просмотр');
  });

  it('taskId без branch — «Из ветки задачи · только просмотр»', async () => {
    const { container } = mountViewer(vi.fn(), true, { taskId: 't1' });
    await flush();
    expect(textNodes(container as never).join(' ')).toContain('Из ветки задачи · только просмотр');
  });

  it('без taskId плашки нет, даже если передан branch', async () => {
    const { container } = mountViewer(vi.fn(), true, { branch: 'feat/x' });
    await flush();
    expect(textNodes(container as never).join(' ')).not.toContain('только просмотр');
  });

  it('мобила: backLabel подменяет «Файлы», по умолчанию — «Файлы»', async () => {
    const a = mountViewer(vi.fn(), true, { backLabel: 'К фиче' });
    await flush();
    expect(findButtonByText(a.container, 'К фиче'), 'кнопка «К фиче»').not.toBeNull();
    expect(findButtonByText(a.container, 'Файлы'), '«Файлы» заменена').toBeNull();
  });
  // title и aria-label кнопки — из одного выражения mobileTitle (CenterViewShell.tsx:79),
  // поэтому проверяются на одном узле: title того же узла, что найден по aria-label.
  // Мутации: снять `title={mobileTitle}` у BackButton (CenterViewShell) → assert title краснеет
  // (BackButton подставит «Назад»); вернуть mobileTitle="К списку файлов" → краснеет assert «К фиче».
  it('мобила: backLabel задаёт title и aria-label кнопки; без него — «К списку файлов»', async () => {
    const a = mountViewer(vi.fn(), true, { backLabel: 'К фиче' });
    await flush();
    const backA = findNodeByAttr(a.container, 'aria-label', 'К фиче');
    expect(backA, 'aria-label «К фиче»').not.toBeNull();
    expect(backA.getAttribute('title'), 'title — тот же текст, что aria-label').toBe('К фиче');
    expect(findNodeByAttr(a.container, 'aria-label', 'К списку файлов')).toBeNull();
    const b = mountViewer(vi.fn(), true);
    await flush();
    const backB = findNodeByAttr(b.container, 'aria-label', 'К списку файлов');
    expect(backB, 'aria-label «К списку файлов»').not.toBeNull();
    expect(backB.getAttribute('title'), 'title — тот же текст, что aria-label').toBe('К списку файлов');
  });
  it('мобила: без backLabel — «Файлы»', async () => {
    const { container } = mountViewer(vi.fn(), true);
    await flush();
    expect(findButtonByText(container, 'Файлы')).not.toBeNull();
  });
});

// Хвост R-Z6 (8be04edb, п.1): десктопная ступень зазора шапки не была закреплена тестом —
// мутация в константу TB.gap (потеря tight → SP.xs на десктопе) не краснила ни одного
// теста. Мобильная ветка закреплена в FileViewerMobile.test.ts («R-Z6 минор 2»).
// rowGap = !isMobile && tier === 'tight' ? SP.xs : TB.gap (FileViewer.tsx:1566); ступень
// берётся из ширины ПАНЕЛИ (FileViewer.tsx:1552-1555), а panelWidth FileViewer меряет
// через ResizeObserver (FileViewer.tsx:698-705) — в node его нет, тест даёт свой стаб:
// observe() выдаёт узлу clientWidth и дёргает колбэк (эффект читает el.clientWidth
// сразу после observe — синхронно). getComputedStyle нужен useToolbarOverflow.measure
// (useToolbarOverflow.ts:62), в fakeDom его нет.
// Мутации: «rowGap = TB.gap» (применить мобильную ступень на десктопе) → tight станет
// 8px → краснеет; «вернуть isMobile || tier === 'tight'» → краснеет мобильный тест.
describe('FileViewer: ступени зазора шапки на десктопе (хвост R-Z6)', () => {
  beforeEach(setupMocks);
  afterEach(() => {
    // Стабы ResizeObserver/getComputedStyle живут только внутри этого describe
    delete (globalThis as any).ResizeObserver;
    delete (globalThis as any).getComputedStyle;
    teardown();
  });

  function stubResizeObserver(width: number) {
    (globalThis as any).getComputedStyle = () => ({ paddingLeft: '0px', paddingRight: '0px' });
    (globalThis as any).ResizeObserver = class {
      cb: () => void;
      constructor(cb: () => void) { this.cb = cb; }
      observe(el: { clientWidth?: number }) { el.clientWidth = width; this.cb(); }
      unobserve() {}
      disconnect() {}
    };
  }

  // Смонтировать десктопный FileViewer с шириной панели `width` и вернуть gap strip'а
  // шапки: имя (data-testid="file-name") — прямой ребёнок strip'а (CenterViewShell.tsx:77),
  // у которого gap = rowGap.
  async function stripGapAt(width: number): Promise<string> {
    stubResizeObserver(width);
    const { container } = mountViewer(vi.fn());
    await flush();
    const name = findNodeByAttr(container, 'data-testid', 'file-name');
    expect(name, 'имя файла в шапке').not.toBeNull();
    const strip = (name as unknown as { parentNode?: { style: Record<string, string> } }).parentNode;
    expect(strip, 'родитель имени — strip шапки').toBeTruthy();
    return strip!.style.gap;
  }

  // Десктопная tight-ступень: панель < 400 → SP.xs (4). Мутация «rowGap = TB.gap» → 8px → red.
  it('R-Z6 хвост: десктоп tight (панель 380) — зазор SP.xs (4px)', async () => {
    expect(await stripGapAt(380), 'tight-ступень = SP.xs').toBe('4px');
  });

  // Ступень меняется с шириной: панель ≥ 840 → comfort → TB.gap (8).
  it('R-Z6 хвост: десктоп comfort (панель 900) — зазор TB.gap (8px)', async () => {
    expect(await stripGapAt(900), 'comfort-ступень = TB.gap').toBe('8px');
  });
});
