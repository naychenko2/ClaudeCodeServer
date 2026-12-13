// M2-W2D · мобильные «Документы», «История решений» и «Знания» (фича b1bbcf43):
// права и гонки — четыре набора критериев приёмки:
// - docRights (c1): редактор создаёт, правит и переносит документ (по 1 вызову),
//   видит доступные типы, области и вложение; переход по оглавлению путь не меняет,
//   ссылка открывает по 1 верной цели (документ — onNavigate, код — onOpenFile);
//   у читателя пунктов записи нет вовсе (contentRights прячет, не отключает) и
//   0 вызовов записи; индекс после переименования живёт — ссылка на новое имя
//   остаётся переходом на месте (M2-W2Dд, блокер 3);
// - dossierRights (c2): чат/задача/коммит открывают по 1 верной цели по исходному
//   id; у устаревших ссылок кнопок открытия нет (0 вызовов); обмен досье —
//   разрешённые импорт и экспорт по 1 вызову, у не-git проекта кнопок и вызовов 0;
// - baseRights (c3): в разрешённой базе видны документы, результат поиска и
//   переход индексации из ожидания в готовность (knowledge_changed); у чужого id
//   (выключенная возможность) — 0 запросов и 0 строк (дверь kbGate);
// - docsRace (c4): двойной тап → 1 запрос (защита saving диалогов); A→B с поздним
//   A — 0 изменений B (поколение KnowledgePanel); отказ сохраняет ввод; гонка
//   «первичное открытие + silent в полёте» не запирает панель на «Загрузка…»
//   (M2-W2Dд, блокер 2).
// Окружение — node + linkedom (приём DossierMobile.test.tsx).
//
// Мутации (c4 — в копии scripts/mutation-copy.sh, прогон только именованного теста):
// 1. KnowledgePanel.loadStatus: снять `if (gen !== genRef.current) return;` (обе
//    ветки) → docsRace «A→B с поздним A» краснеет: поздний ответ проекта A
//    перезаписывает базу B — в теле появляется «a.md» вместо одного «b.md».
// 2. KnowledgePanel: снять `if (!kbGate) return <CapabilityUnavailable …/>;` →
//    baseRights «чужой id — 0 запросов» краснеет: getStatus вызывается для
//    выключенной возможности.
// 3. DocMobileScreen.followMove: не применять res.index и не перепрашивать индекс
//    → docRights «индекс после переименования» краснеет: ссылка на свежий
//    документ уходит в кодовый просмотрщик (openFileCalls).
// 4. KnowledgePanel.loadStatus: вернуть старое условие finally
//    (!silent && gen===current) → docsRace «первичное открытие + silent»
//    краснеет: панель остаётся на «Загрузка…».
// Проводку пропа onAttachToChat от хоста (WorkspacePage) проверяет кейс
// WorkspacePage.sheetNav.test.tsx: прямой проп экрану отсутствие проводки
// маскировал (ревью 7dec647d, блокер 1).
// Откат — наборы зелёные (базовый прогон до мутаций и после отката).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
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
  location: { origin: 'http://localhost:5000', href: 'http://localhost:5000/', hash: '' },
  history: { back: () => {}, replaceState: () => {}, pushState: () => {} },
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

// ── Мутируемое состояние тестов ──
const h = vi.hoisted(() => ({
  // docRights/docsRace
  docCalls: { create: [] as any[], rename: [] as any[], move: [] as any[] },
  scopeCalls: 0,
  createDefer: false,
  createPending: [] as { res: (v: unknown) => void }[],
  renameError: null as string | null,
  // Серверная правда индекса (M2-W2Dд, блокер 3): create/rename/move меняют
  // корпус и возвращают свежий индекс — экран обязан его применять, иначе
  // ссылка на свежий документ уходит в кодовый просмотрщик
  serverDocs: [] as any[],
  linkHref: 'b.md',
  // dossierRights
  dossiers: { exportRun: [] as unknown[], importRun: [] as unknown[] },
  exportStatus: { isGitRepo: false, sharedFolder: false, hasDossierBranch: false, autoExport: null } as any,
  entryStale: false,
  // baseRights/docsRace
  kb: {
    calls: [] as string[],
    defer: false,
    pending: [] as { pid: string; res: (v: unknown) => void }[],
    statusByProject: {} as Record<string, any>,
    onMsg: null as null | ((m: any) => void),
  },
  // оглавление (мок useHeadings)
  headings: [] as any[],
  scrollCalls: [] as unknown[],
}));

const folderOf = (p: string) => { const i = p.lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i); };

vi.mock('../../../lib/api', () => ({
  api: {
    docs: {
      // Индекс — серверная правда из h.serverDocs: моки записи ниже его меняют,
      // как настоящий бэкенд (ответы create/rename/move несут свежий индекс)
      index: () => Promise.resolve(h.serverDocs),
      doc: (_pid: string, path: string) => Promise.resolve({
        path, title: path, content: '# Заголовок\n\ntекст', links: [], backlinks: [],
      }),
      // Область: папки-кандидаты (current-папка документа 'docs' исключается из
      // целей переноса панелью) и схема типов — «доступные типы, области»
      scope: () => {
        h.scopeCalls++;
        return Promise.resolve({
          selected: { folders: ['docs'], rootFiles: [], types: ['markdown'] },
          folderCandidates: [
            { path: 'docs', count: 1, exists: true },
            { path: 'docs/guides', count: 2, exists: true },
          ],
          rootFileCandidates: [{ name: 'README.md', exists: true }],
          typeGroups: [],
          defaults: { folders: ['docs'], rootFiles: [], types: ['markdown'] },
          documents: [],
          home: null,
          scopeSource: 'project',
          docTypes: [{ id: 'adr', title: 'ADR', folders: ['docs'], match: null, badgeProperty: null, properties: [] }],
          propertyColors: null,
        });
      },
      create: (_pid: string, folder: string, name: string, kind: string) => {
        h.docCalls.create.push({ folder, name, kind });
        const path = `${folder ? `${folder}/` : ''}${name.trim().replace(/ /g, '-')}.md`;
        // Серверная правда: созданный документ входит в индекс
        h.serverDocs = [...h.serverDocs, { path, title: name.trim(), modified: '', size: 0, headings: [] }];
        if (h.createDefer) return new Promise(res => { h.createPending.push({ res: res as (v: unknown) => void }); });
        return Promise.resolve({ path, index: h.serverDocs });
      },
      rename: (_pid: string, path: string, name: string, updateLinks: boolean) => {
        h.docCalls.rename.push({ path, name, updateLinks });
        if (h.renameError) return Promise.reject(new Error(h.renameError));
        const base = name.trim().replace(/ /g, '-');
        const dir = folderOf(path);
        const next = `${dir ? `${dir}/` : ''}${base}.md`;
        // Серверная правда: запись переезжает на новый путь — ответ несёт свежий индекс
        h.serverDocs = h.serverDocs.map(d => (d.path === path ? { ...d, path: next } : d));
        return Promise.resolve({ path: next, updatedDocs: 0, brokenLinks: 0, moved: {}, index: h.serverDocs });
      },
      move: (_pid: string, path: string, targetFolder: string, updateLinks: boolean) => {
        h.docCalls.move.push({ path, target: targetFolder, updateLinks });
        const base = path.slice(path.lastIndexOf('/') + 1);
        const next = `${targetFolder ? `${targetFolder}/` : ''}${base}`;
        h.serverDocs = h.serverDocs.map(d => (d.path === path ? { ...d, path: next } : d));
        return Promise.resolve({ path: next, updatedDocs: 0, brokenLinks: 0, moved: {}, index: h.serverDocs });
      },
    },
    dossiers: {
      list: () => Promise.resolve({ entries: [dossierEntry()], coverage: null }),
      exportStatus: () => Promise.resolve(h.exportStatus),
      exportRun: (_pid: string, push: boolean) => { h.dossiers.exportRun.push(push); return Promise.resolve({ status: 'exported', count: 1 }); },
      importRun: (_pid: string) => { h.dossiers.importRun.push(1); return Promise.resolve({ status: 'ok', added: 1, skipped: 0 }); },
    },
    personas: { list: () => Promise.resolve([]) },
    knowledge: {
      getStatus: (pid: string) => {
        h.kb.calls.push(pid);
        if (h.kb.defer) return new Promise(res => { h.kb.pending.push({ pid, res: res as (v: unknown) => void }); });
        return Promise.resolve(h.kb.statusByProject[pid] ?? { datasetId: null, documents: [], total: 0 });
      },
    },
    files: { fileUrl: () => '' },
  },
}));

// Запись-образец досье: все три цели — чат, задача, коммит (с файлом)
function dossierEntry() {
  return {
    id: 'e1', commitSha: 'abc1237def', commitSubject: 'subject', committedAt: '2026-12-01T10:00:00Z',
    capturedAt: '2026-12-01T10:05:00Z',
    sessionId: 'sid1', taskId: 'tid1', personaId: null,
    files: ['docs/a.md'], symbols: [],
    why: 'Причина', decisions: ['Решение'], rejected: [], pitfalls: [], invariants: [],
    status: 'active', summaryFailed: false,
    linksStale: h.entryStale, origin: 'own', importedAuthor: null,
  };
}

// Сигналр: onMessage перехватывается (триггер knowledge_changed индексации),
// остальное — как есть (DocsPanel берёт у модуля onFilesChanged)
vi.mock('../../../lib/signalr', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/signalr')>();
  return {
    ...orig,
    onMessage: (cb: (m: any) => void) => { h.kb.onMsg = cb; return () => {}; },
  };
});

// MarkdownViewer — стаб проводки: две ссылки (документ корпуса и файл кода вне
// корпуса). Разбор ссылок — resolveDocLink, на него тест не заходит. href ссылки
// на документ — из h.linkHref (дефолт 'b.md'; проиндекс-проба направляет её на
// новое имя после переименования)
vi.mock('../../../components/MarkdownViewer', async () => {
  const React = await import('react');
  return {
    __esModule: true,
    MarkdownViewer: (p: { onDocLink?: (href: string) => void }) =>
      React.createElement('div', {}, [
        React.createElement('button', { key: 'd', 'data-testid': 'link-doc', onClick: () => p.onDocLink?.(h.linkHref) }, 'на B'),
        React.createElement('button', { key: 'f', 'data-testid': 'link-file', onClick: () => p.onDocLink?.('../src/app.ts') }, 'на код'),
      ]),
  };
});

// Оглавление: сбор заголовков и прокрутка — предмет hooks/useHeadings (свой тест);
// здесь важен проводок мобильного экрана: строка → прокрутка + закрытие шторки +
// путь не меняется
vi.mock('../../../hooks/useHeadings', () => ({
  useHeadings: () => h.headings,
  scrollToHeading: (_root: unknown, hd: unknown) => { h.scrollCalls.push(hd); return true; },
}));

// react/react-dom импортируются ПОСЛЕ стабов: canUseDOM вычисляется на загрузке
const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { DocMobileScreen } = await import('../DocsPanel');
const { DossierMobileScreen } = await import('../DossierHistoryPanel');
const { KnowledgePanel } = await import('../../../components/KnowledgePanel');

// ── Фикстуры проектов ──
// Без myRole — обычный проект (старый бэк): все двери записи открыты
const projectEditor: any = { id: 'p1' };
// Читатель: contentRights прячет все двери записи
const projectReader: any = { id: 'p1', myRole: 'reader' };
// Чужая база: возможность Knowledge выключена матрицей (ADR-016 §3.4)
const projectDenied: any = {
  id: 'pDenied',
  capabilities: {
    host: 'server', deviceId: null,
    files: { host: 'server', available: true, reason: null, features: [] },
    platform: { host: 'server', available: true, reason: null, features: [] },
    serverContent: { host: 'server', available: false, reason: 'Контент проекта не хранится на сервере', features: [] },
    transcript: { host: 'server', available: true, reason: null, features: [] },
    exec: { available: true, reason: null },
  },
};
const projectA: any = { id: 'pA' };
const projectB: any = { id: 'pB' };

// ── Обвязка рендера ──
let root: ReturnType<typeof createRoot> | null = null;
const navCalls: string[] = [];
const openFileCalls: string[] = [];
const attachCalls: string[] = [];
const chatCalls: string[] = [];
const taskCalls: string[] = [];
const commitCalls: { sha: string; file?: string }[] = [];

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

function mountNew() {
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  root = createRoot(host as unknown as HTMLElement);
}

function docEl(project: any, path = 'docs/a.md') {
  return createElement(DocMobileScreen, {
    project, path,
    onBack: () => {},
    onOpenDossiers: () => {},
    onOpenFile: (p: string) => { openFileCalls.push(p); },
    onNavigate: (p: string) => { navCalls.push(p); },
    onAttachToChat: (p: string) => { attachCalls.push(p); },
  });
}

async function renderDoc(project: any = projectEditor, path = 'docs/a.md') {
  mountNew();
  await act(async () => {
    root!.render(docEl(project, path));
    await flush();
  });
}

function dossierEl() {
  return createElement(DossierMobileScreen, {
    project: { id: 'p1' }, auth: { user: { name: 'Андрей' }, isAdmin: true } as never,
    onBack: () => {},
    onOpenChat: (s: string) => { chatCalls.push(s); },
    onOpenTask: (t: string) => { taskCalls.push(t); },
    onOpenCommit: (sha: string, f?: string) => { commitCalls.push({ sha, file: f }); },
  });
}

async function renderDossier() {
  mountNew();
  await act(async () => {
    root!.render(dossierEl());
    await flush();
  });
}

async function renderKnowledge(project: any) {
  mountNew();
  await act(async () => {
    root!.render(createElement(KnowledgePanel, { project }));
    await flush();
  });
}

const bodyText = () => doc.body.textContent ?? '';
function byAttr(attr: string, value: string): HTMLElement | null {
  return doc.querySelector(`[${attr}="${value}"]`) as HTMLElement | null;
}
// Элемент по точному тексту. Из узлов с одинаковым textContent берём тот, у чего
// меньше узлов-потомков: кнопка с иконкой (svg текста не несёт) или лист-подпись —
// но не обёртка (у обёртки тот же текст, но потомков больше). Клик по найденному
// всплывает до обработчика предка — нажимается и лист, и кнопка
function byText(text: string): HTMLElement | null {
  const all = Array.from(doc.querySelectorAll('*')) as HTMLElement[];
  let best: HTMLElement | null = null;
  let bestKids = Infinity;
  for (const el of all) {
    if ((el.textContent ?? '') !== text) continue;
    const kids = el.querySelectorAll('*').length;
    if (kids < bestKids) { bestKids = kids; best = el; }
  }
  return best;
}

// Ввод в controlled-поле: сеттер прототипа, а не el.value (приём DossierMobile.test)
async function typeIn(el: HTMLInputElement, value: string) {
  const desc = Object.getOwnPropertyDescriptor(
    (win as unknown as { HTMLInputElement: { prototype: object } }).HTMLInputElement.prototype, 'value');
  if (desc?.set) desc.set.call(el, value); else el.value = value;
  await act(async () => { el.dispatchEvent(new win.Event('input', { bubbles: true })); });
}

async function clickSettle(el: HTMLElement) {
  await act(async () => {
    el.click();
    await flush();
  });
}

async function openMenu() {
  const btn = byAttr('aria-label', 'Меню документа');
  expect(btn, 'кнопки «⋮» (меню документа) нет').toBeTruthy();
  await clickSettle(btn!);
}

const resetH = () => {
  h.docCalls = { create: [], rename: [], move: [] };
  h.scopeCalls = 0;
  h.createDefer = false;
  h.createPending = [];
  h.renameError = null;
  h.serverDocs = [
    { path: 'docs/a.md', title: 'A', modified: '', size: 0, headings: [], sectionFolder: null },
    { path: 'docs/b.md', title: 'B', modified: '', size: 0, headings: [] },
  ];
  h.linkHref = 'b.md';
  h.dossiers = { exportRun: [], importRun: [] };
  h.exportStatus = { isGitRepo: false, sharedFolder: false, hasDossierBranch: false, autoExport: null };
  h.entryStale = false;
  h.kb.calls = [];
  h.kb.defer = false;
  h.kb.pending = [];
  h.kb.statusByProject = {};
  h.kb.onMsg = null;
  h.headings = [];
  h.scrollCalls = [];
  navCalls.length = 0;
  openFileCalls.length = 0;
  attachCalls.length = 0;
  chatCalls.length = 0;
  taskCalls.length = 0;
  commitCalls.length = 0;
};

beforeEach(() => {
  resetH();
  (win.location as { hash: string }).hash = '';
  doc.body.innerHTML = '';
});
// Стабы window/document не снимаем: react-dom ссылается на них в рендере каждого
// следующего теста (приём DossierMobile.test.tsx)
afterEach(() => {
  act(() => { root?.unmount(); });
  root = null;
  doc.body.innerHTML = '';
});

// ═══ docRights (c1) ═══

describe('docRights — управление документом на телефоне', () => {
  it('редактор видит создание/правку/перенос/типы/вложение; создание — 1 вызов', async () => {
    await renderDoc();
    await openMenu();
    // состав меню редактора (proposal.md:79 — «меню создания, правки, типов,
    // областей, переносов и вложения по правам»)
    expect(bodyText()).toContain('Оглавление');
    expect(bodyText()).toContain('Создать документ');
    expect(bodyText()).toContain('Создать раздел');
    expect(bodyText()).toContain('Переименовать');
    expect(bodyText()).toContain('Перенести');
    expect(bodyText()).toContain('В чат (вложением)');
    expect(bodyText()).toContain('Типы и области');
    // область спросил ленивый один вызов (на открытии меню), не при каждом действии
    expect(h.scopeCalls).toBe(1);

    // создание: диалог, имя, подтверждение — ровно 1 вызов в папке документа
    await clickSettle(byText('Создать документ')!);
    const input = doc.querySelector('input[placeholder="Бизнес-описание"]') as HTMLInputElement;
    expect(input, 'поля имени в диалоге создания нет').toBeTruthy();
    await typeIn(input, 'Тестовый документ');
    await clickSettle(byText('Создать')!);
    expect(h.docCalls.create).toEqual([{ folder: 'docs', name: 'Тестовый документ', kind: 'doc' }]);
    // созданный документ открылся на месте (путь переехал в вызывающего)
    expect(navCalls).toEqual(['docs/Тестовый-документ.md']);
  });

  it('редактор правит: переименование — 1 вызов, экран следует новым путём', async () => {
    await renderDoc();
    await openMenu();
    await clickSettle(byText('Переименовать')!);
    const input = doc.querySelector('input') as HTMLInputElement;
    expect(input, 'поля имени в диалоге переименования нет').toBeTruthy();
    // поле предзаполнено именем файла без расширения
    expect(input.value).toBe('a');
    await typeIn(input, 'новая ссылка');
    await clickSettle(byText('Переименовать')!);
    expect(h.docCalls.rename).toEqual([{ path: 'docs/a.md', name: 'новая ссылка', updateLinks: true }]);
    expect(navCalls).toEqual(['docs/новая-ссылка.md']);
  });

  it('редактор переносит: выбор папки → диалог → 1 вызов, новый путь', async () => {
    await renderDoc();
    await openMenu();
    await clickSettle(byText('Перенести')!);
    // шторка выбора папки: корень + папки области (текущая 'docs' исключена)
    expect(bodyText()).toContain('Корень репозитория');
    expect(bodyText()).toContain('docs/guides');
    await clickSettle(byText('docs/guides')!);
    // подтверждение переноса — тот же диалог, что у перетаскивания на десктопе
    expect(bodyText()).toContain('Перенести документ?');
    await clickSettle(byText('Перенести')!);
    expect(h.docCalls.move).toEqual([{ path: 'docs/a.md', target: 'docs/guides', updateLinks: true }]);
    expect(navCalls).toEqual(['docs/guides/a.md']);
  });

  // M2-W2Dд (блокер 3): разовый индекс устаревал после переименования — ссылка
  // на новое имя уходила в кодовый просмотрщик (resolveDocLink судит по knownDocs).
  // Проба — сам сценарий вердикта: переименовать → ссылка на новое имя → переход
  // на месте. Мутация: не применять res.index в followMove и не перепрашивать
  // индекс — кейс краснеет на openFileCalls
  it('индекс после переименования: ссылка на новое имя — переход на месте, не кодовый просмотрщик', async () => {
    // ссылка в теле ведёт на НОВОЕ имя: резолвится из docs/a.md в docs/новая-ссылка.md
    h.linkHref = 'новая-ссылка.md';
    await renderDoc();
    await openMenu();
    await clickSettle(byText('Переименовать')!);
    await typeIn(doc.querySelector('input') as HTMLInputElement, 'новая ссылка');
    await clickSettle(byText('Переименовать')!);
    expect(navCalls).toEqual(['docs/новая-ссылка.md']);
    // тап по ссылке на новое имя: индекс свежий — это ДОКУМЕНТ, переход на месте
    await clickSettle(doc.querySelector('[data-testid="link-doc"]') as HTMLElement);
    expect(openFileCalls, 'ссылка на свежий документ ушла в кодовый просмотрщик').toEqual([]);
    expect(navCalls).toEqual(['docs/новая-ссылка.md', 'docs/новая-ссылка.md']);
  });

  it('редактор видит доступные типы, области и вложение по пути', async () => {
    await renderDoc();
    await openMenu();
    await clickSettle(byText('Типы и области')!);
    expect(bodyText()).toContain('ADR'); // тип из схемы .docs
    expect(bodyText()).toContain('docs/guides/'); // папка области
    expect(bodyText()).toContain('docs/');
    // вложение: пункт меню зовёт вызывающий по исходному пути
    await clickSettle(byAttr('aria-label', 'Закрыть')!); // шторка типов закрыта
    await openMenu();
    await clickSettle(byText('В чат (вложением)')!);
    expect(attachCalls).toEqual(['docs/a.md']);
  });

  it('читатель: пунктов записи нет, вызовов записи 0', async () => {
    await renderDoc(projectReader);
    await openMenu();
    // чтение доступно
    expect(bodyText()).toContain('Оглавление');
    expect(bodyText()).toContain('Типы и области');
    // записи — нет вовсе: contentRights прячет закрытые двери (S2c-F4b)
    expect(bodyText()).not.toContain('Создать документ');
    expect(bodyText()).not.toContain('Создать раздел');
    expect(bodyText()).not.toContain('Переименовать');
    expect(bodyText()).not.toContain('Перенести');
    expect(h.docCalls.create.length + h.docCalls.rename.length + h.docCalls.move.length).toBe(0);
  });

  it('переход по оглавлению: прокрутка запрошена, шторка закрыта, путь исходный', async () => {
    h.headings = [{ level: 1, text: 'Раздел', el: null, occurrence: 0 }];
    await renderDoc();
    const hashBefore = (win.location as { hash: string }).hash;
    expect(hashBefore).toBe(`#/doc/${encodeURIComponent('docs/a.md')}`);
    await openMenu();
    await clickSettle(byText('Оглавление')!);
    // шторка оглавления со строкой заголовка
    expect(byAttr('aria-label', 'Оглавление документа'), 'шторка оглавления не открылась').not.toBeNull();
    await clickSettle(byAttr('aria-label', 'Раздел')!);
    expect(h.scrollCalls.length, 'прокрутка к заголовку не запрошена').toBe(1);
    expect(byAttr('aria-label', 'Оглавление документа'), 'шторка оглавления не закрылась').toBeNull();
    // путь исходный: оглавление — прокрутка внутри документа, не навигация
    expect((win.location as { hash: string }).hash).toBe(hashBefore);
    expect(navCalls).toEqual([]);
  });

  it('ссылки: документ — onNavigate 1 раз, файл кода — onOpenFile 1 раз', async () => {
    await renderDoc();
    await clickSettle(doc.querySelector('[data-testid="link-doc"]') as HTMLElement);
    expect(navCalls).toEqual(['docs/b.md']);
    await clickSettle(doc.querySelector('[data-testid="link-file"]') as HTMLElement);
    expect(openFileCalls).toEqual(['src/app.ts']);
  });
});

// ═══ dossierRights (c2) ═══

describe('dossierRights — переходы и обмен досье', () => {
  it('чат/задача/коммит открывают по 1 верной цели по исходному id', async () => {
    await renderDossier();
    const row = doc.querySelector('[aria-label="Причина"]') as HTMLElement;
    expect(row, 'строка записи не отрисована').toBeTruthy();
    await clickSettle(row);
    await clickSettle(byText('Открыть чат')!);
    expect(chatCalls).toEqual(['sid1']);
    await clickSettle(byText('Открыть задачу')!);
    expect(taskCalls).toEqual(['tid1']);
    await clickSettle(byText('Показать изменения')!);
    expect(commitCalls).toEqual([{ sha: 'abc1237def', file: 'docs/a.md' }]);
  });

  it('устаревшие ссылки: кнопок открытия нет — 0 вызовов', async () => {
    h.entryStale = true;
    await renderDossier();
    await clickSettle(doc.querySelector('[aria-label="Причина"]') as HTMLElement);
    // мобильный экран устаревшие ссылки не предлагает вовсе (кнопок «Открыть чат»
    // и «Открыть задачу» нет — в отличие от десктопной карточки со StaleLink)
    expect(bodyText()).not.toContain('Открыть чат');
    expect(bodyText()).not.toContain('Открыть задачу');
    expect(chatCalls.length + taskCalls.length).toBe(0);
    // коммит остаётся доступным (sha всегда есть) — и по-прежнему 1 вызов
    await clickSettle(byText('Показать изменения')!);
    expect(commitCalls).toEqual([{ sha: 'abc1237def', file: 'docs/a.md' }]);
  });

  it('обмен разрешён: экспорт — 1 вызов, импорт — 1 вызов', async () => {
    h.exportStatus = { isGitRepo: true, sharedFolder: false, hasDossierBranch: true, autoExport: null };
    await renderDossier();
    const actions = byAttr('aria-label', 'Действия');
    expect(actions, 'кнопка «⋮» действий у git-проекта есть').toBeTruthy();
    await clickSettle(actions!);
    expect(bodyText()).toContain('Загрузить из репозитория');
    expect(bodyText()).toContain('Выгрузить в репозиторий');
    // экспорт: диалог подтверждения → «Выгрузить» — ровно 1 вызов
    await clickSettle(byText('Выгрузить в репозиторий')!);
    expect(bodyText()).toContain('Выгрузить историю решений в репозиторий');
    await clickSettle(byText('Выгрузить')!);
    expect(h.dossiers.exportRun.length).toBe(1);
    expect(h.dossiers.importRun.length).toBe(0);
  });

  it('обмен разрешён: импорт — диалог → 1 вызов', async () => {
    h.exportStatus = { isGitRepo: true, sharedFolder: false, hasDossierBranch: true, autoExport: null };
    await renderDossier();
    await clickSettle(byAttr('aria-label', 'Действия')!);
    await clickSettle(byText('Загрузить из репозитория')!);
    expect(bodyText()).toContain('Загрузить историю решений из репозитория');
    await clickSettle(byText('Загрузить')!);
    expect(h.dossiers.importRun.length).toBe(1);
    expect(h.dossiers.exportRun.length).toBe(0);
  });

  it('без Git: «⋮» нет, диалогов 0, вызовов обмена 0', async () => {
    h.exportStatus = { isGitRepo: false, sharedFolder: false, hasDossierBranch: false, autoExport: null };
    await renderDossier();
    expect(byAttr('aria-label', 'Действия'), '«⋮» не должна появляться у не-git проекта').toBeNull();
    expect(bodyText()).not.toContain('Выгрузить в репозиторий');
    expect(h.dossiers.exportRun.length + h.dossiers.importRun.length).toBe(0);
  });
});

// ═══ baseRights (c3) ═══

describe('baseRights — знания разрешённой базы', () => {
  it('видны документы, результат поиска и переход индексации из ожидания в готовность', async () => {
    h.kb.statusByProject.pB = {
      datasetId: 'ds1',
      documents: [
        { id: 'd1', name: 'docs/guide.md', indexingStatus: 'completed', tags: [] },
        { id: 'd2', name: 'docs/notes.md', indexingStatus: 'completed', tags: [] },
      ],
      total: 2,
    };
    await renderKnowledge(projectB);
    expect(bodyText()).toContain('База знаний');
    expect(bodyText()).toContain('guide.md');
    expect(bodyText()).toContain('notes.md');

    // поиск по имени: результат — только совпавший документ
    await clickSettle(byAttr('title', 'Поиск по знаниям')!);
    const input = doc.querySelector('input[placeholder="Поиск по знаниям…"]') as HTMLInputElement;
    expect(input, 'поля поиска нет').toBeTruthy();
    await typeIn(input, 'guide');
    expect(bodyText()).toContain('guide.md');
    expect(bodyText()).not.toContain('notes.md');
    await typeIn(input, '');

    // индексация: ожидание → готовность по событию knowledge_changed
    h.kb.statusByProject.pB = {
      datasetId: 'ds1',
      documents: [{ id: 'd3', name: 'docs/waiting.md', indexingStatus: 'waiting', tags: [] }],
      total: 1,
    };
    expect(h.kb.onMsg, 'KnowledgePanel не подписан на realtime').not.toBeNull();
    await act(async () => { h.kb.onMsg!({ type: 'knowledge_changed' }); await flush(); });
    expect(bodyText()).toContain('Индексируется…');
    h.kb.statusByProject.pB = {
      datasetId: 'ds1',
      documents: [{ id: 'd3', name: 'docs/waiting.md', indexingStatus: 'completed', tags: [] }],
      total: 1,
    };
    await act(async () => { h.kb.onMsg!({ type: 'knowledge_changed' }); await flush(); });
    expect(bodyText()).not.toContain('Индексируется…');
  });

  it('чужой id: 0 запросов и 0 строк', async () => {
    h.kb.statusByProject.pDenied = {
      datasetId: 'dsForeign',
      documents: [{ id: 'df', name: 'docs/foreign.md', indexingStatus: 'completed', tags: [] }],
      total: 1,
    };
    await renderKnowledge(projectDenied);
    // дверь матрицы (kbGate) закрыта: панель не спрашивает базу вовсе
    expect(h.kb.calls.length, 'getStatus вызван для выключенной возможности').toBe(0);
    expect(doc.querySelector('[data-capability-gate]'), 'плашки недоступности нет').not.toBeNull();
    expect(bodyText()).toContain('База знаний недоступна');
    expect(bodyText()).not.toContain('foreign.md');
  });
});

// ═══ docsRace (c4) ═══

describe('docsRace — гонки и отказы', () => {
  it('двойной тап: создание — 1 запрос', async () => {
    h.createDefer = true;
    await renderDoc();
    await openMenu();
    await clickSettle(byText('Создать документ')!);
    await typeIn(doc.querySelector('input[placeholder="Бизнес-описание"]') as HTMLInputElement, 'дубль');
    const btn = byText('Создать');
    expect(btn, 'кнопки «Создать» в диалоге нет').toBeTruthy();
    await clickSettle(btn!);
    // второй тап пока запрос висит: защита saving не пускает его дальше
    await clickSettle(byText('Создать') ?? btn);
    expect(h.docCalls.create.length).toBe(1);
    // отпустим запрос — создание завершится ровно один раз
    await act(async () => { h.createPending[0].res({ path: 'docs/дубль.md', index: [] }); await flush(); });
    expect(navCalls).toEqual(['docs/дубль.md']);
  });

  it('A→B с поздним A: сверка поколения KnowledgePanel — 0 изменений B', async () => {
    h.kb.defer = true;
    await renderKnowledge(projectA);
    expect(h.kb.calls).toEqual(['pA']);
    // смена проекта: запрос B отвечает сразу
    h.kb.defer = false;
    h.kb.statusByProject.pB = {
      datasetId: 'dsB',
      documents: [{ id: 'dB', name: 'docs/b.md', indexingStatus: 'completed', tags: [] }],
      total: 1,
    };
    await act(async () => {
      root!.render(createElement(KnowledgePanel, { project: projectB }));
      await flush();
    });
    expect(bodyText()).toContain('b.md');
    // поздно приезжает ответ СТАРОГО проекта A — отбрасывается поколением
    await act(async () => {
      h.kb.pending[0].res({
        datasetId: 'dsA',
        documents: [{ id: 'dA', name: 'docs/a.md', indexingStatus: 'completed', tags: [] }],
        total: 1,
      });
      await flush();
    });
    // B не изменился: документы A не появились
    expect(bodyText()).toContain('b.md');
    expect(bodyText()).not.toContain('a.md');
    expect(h.kb.calls).toEqual(['pA', 'pB']);
  });

  // M2-W2Dд (блокер 2): гонка «первичное открытие + silent-вызов в полёте».
  // Старое условие finally (!silent && gen===current) запирало панель на
  // «Загрузка…» навсегда: silent-вызов поднимал поколение, finally отброшенного
  // ручного не срабатывал, у silent loading не снимался вовсе. Фикс: loading
  // снимает ПОСЛЕДНЕЕ поколение, данные — по поколению (guard не тронут).
  // Мутация: вернуть старое условие finally — кейс краснеет на «Загрузка…»
  it('гонка «первичное открытие + silent в полёте»: панель выходит из загрузки с данными последнего поколения', async () => {
    h.kb.defer = true;
    await renderKnowledge(projectB);
    // первичное открытие: не-silent запрос в полёте — панель загружается
    expect(h.kb.calls).toEqual(['pB']);
    expect(bodyText()).toContain('Загрузка…');
    // knowledge_changed в полёте gen1: silent-вызов — gen2
    expect(h.kb.onMsg, 'KnowledgePanel не подписан на realtime').not.toBeNull();
    await act(async () => { h.kb.onMsg!({ type: 'knowledge_changed' }); await flush(); });
    expect(h.kb.calls).toEqual(['pB', 'pB']);
    // поздний ответ СТАРОГО поколения: отброшен, панель ещё грузится
    await act(async () => {
      h.kb.pending[0].res({
        datasetId: 'dsOld',
        documents: [{ id: 'dOld', name: 'docs/stale.md', indexingStatus: 'completed', tags: [] }],
        total: 1,
      });
      await flush();
    });
    expect(bodyText()).not.toContain('stale.md');
    expect(bodyText()).toContain('Загрузка…');
    // ответ ПОСЛЕДНЕГО поколения: данные применены, loading снят
    await act(async () => {
      h.kb.pending[1].res({
        datasetId: 'dsNew',
        documents: [{ id: 'dNew', name: 'docs/fresh.md', indexingStatus: 'completed', tags: [] }],
        total: 1,
      });
      await flush();
    });
    expect(bodyText(), 'панель осталась на «Загрузка…» — гонка её заперла').not.toContain('Загрузка…');
    expect(bodyText()).toContain('fresh.md');
    expect(bodyText()).not.toContain('stale.md');
  });

  it('отказ сохраняет ввод: переименование не потеряло набранное имя', async () => {
    h.renameError = 'Имя занято';
    await renderDoc();
    await openMenu();
    await clickSettle(byText('Переименовать')!);
    const input = doc.querySelector('input') as HTMLInputElement;
    await typeIn(input, 'занятое-имя');
    await clickSettle(byText('Переименовать')!);
    expect(h.docCalls.rename.length).toBe(1);
    // причина отказа показана, ввод не потерян
    expect(bodyText()).toContain('Имя занято');
    expect((doc.querySelector('input') as HTMLInputElement).value).toBe('занятое-имя');
  });
});