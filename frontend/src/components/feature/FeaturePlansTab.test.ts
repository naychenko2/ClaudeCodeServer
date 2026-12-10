// Вкладка «Планы и макеты» (волна 4, вариант 5В): сетка карточек-превью (3 колонки,
// на 360 — одна), клик по карточке — читалка/карточка на всю ширину с возвратом к сетке;
// порядок документов (cut → design → plan → consult), карточка с текстовым тегом роли
// («разрез», «дизайн») и подписью «автор · дата»,
// неизвестная роль не роняет сетку, hasText=false → «Текста пока нет»,
// exists=false не открывает файл, mockupsUnavailable='device', счётчик вкладки,
// ошибка загрузки текста + «Повторить».
// «Прочие документы» (FS-F1e): по materials[] из бэка — карточки ровно как пришли
// (состав и порядок, фронт не фильтрует), клик — onOpenFile(path, { taskId });
// строка карточки — «каталог · задача {stepRef}» (M28).
// Старый ответ (materials нет) — прежний путь M7: linkedFiles задач из plans[].mockupPaths
// (имя + каталог), не дублируются с макетами (ни их path, ни файлы макета),
// схлопываются между планами и по регистру, входят в счётчик; при 'device' группы нет.
//
// Окружение node (без jsdom): fakeDom (mount) + mock api.tasks.get (текст документа).

import { act } from 'react';
import { createElement } from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { FeaturePlansTab, plansTabCount } from './FeaturePlansTab';
import { mount, installFakeDom, uninstallFakeDom, findNodeByAttr, textNodes, reactProps } from '../chat/__tests__/fakeDom';
import { getBackNav, clearBackNav, featureBackNavFromTask } from '../../lib/featureBackNav';
import { dateTimeLabel } from '../chat/feature/featureTime';
import type { FeaturePage } from '../../types/featureIndex';
import type { FeaturePlan, FeatureMockup, FeatureMaterial } from '../../types/featurePlans';

type FNode = ReturnType<typeof findNodeByAttr> extends infer T ? (T extends null ? never : NonNullable<T>) : never;

// Управляемый ответ api.tasks.get (текст документа): result / error / calls.
const mockTaskGet = vi.hoisted(() => ({
  result: null as { resultMarkdown?: string } | null,
  error: null as (Error & { status?: number }) | null,
  calls: [] as string[],
}));
// Управляемый ответ api.tasks.stageDecision (решение по результату этапа, S-AP):
// result / error / calls. Тот же шов, что у карточки в чате (lib/stageDecisionApi).
const mockStageDecision = vi.hoisted(() => ({
  result: null as { task: unknown; outcome: string } | null,
  error: null as (Error & { status?: number; body?: unknown }) | null,
  calls: [] as { taskId: string; body: { version: number; decision: string; comment?: string } }[],
}));
vi.mock('../../lib/api', () => ({
  api: {
    tasks: {
      get: (id: string) => {
        mockTaskGet.calls.push(id);
        if (mockTaskGet.error) return Promise.reject(mockTaskGet.error);
        return Promise.resolve(mockTaskGet.result ?? { resultMarkdown: '' });
      },
      stageDecision: (taskId: string, body: { version: number; decision: string; comment?: string }) => {
        mockStageDecision.calls.push({ taskId, body });
        if (mockStageDecision.error) return Promise.reject(mockStageDecision.error);
        return Promise.resolve(mockStageDecision.result ?? { task: { id: taskId }, outcome: 'applied' });
      },
    },
  },
}));

// Текущий пользователь (useMe): управляемый userId — гейт права плашек (F-B):
// решает только владелец (projectOwnerId === me.userId, образец canClose в FeaturePage).
const mockMe = vi.hoisted(() => ({ userId: null as string | null }));
vi.mock('../../lib/defaultPersona', () => ({
  useMe: () => ({
    loaded: true, userId: mockMe.userId, username: null, defaultPersonaId: null, role: '',
    needsOnboarding: false, onboardingSessionId: null, executionEnvironment: null, isChild: false,
  }),
}));

// openTaskInSection (lib/tasks) — запись вызовов: переход в задачу обязан нести проект эпика.
const mockOpenTask = vi.hoisted(() => ({ calls: [] as { id: string; projectId?: string }[] }));
vi.mock('../../lib/tasks', () => ({ openTaskInSection: (t: { id: string; projectId?: string }) => { mockOpenTask.calls.push(t); } }));

// Подписи авторов (M27): getPersonaById даёт имя — реальный стор в node недоступен.
const mockPersonas = vi.hoisted(() => [{ id: 'p-alex', name: 'Александр' }]);
vi.mock('../../lib/personas', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/personas')>();
  return { ...orig, getPersonaById: (id: string) => mockPersonas.find(p => p.id === id) };
});

function plan(over: Partial<FeaturePlan> = {}): FeaturePlan {
  return {
    taskId: 't1', role: 'plan', title: 'План', authorPersonaId: null,
    createdAt: '2026-10-18T06:00:00Z', completedAt: '2026-10-19T12:00:00Z',
    hasText: true, mockupPaths: [],
    ...over,
  };
}

function mockup(over: Partial<FeatureMockup> = {}): FeatureMockup {
  return {
    path: 'docs/mockups/x.html', title: 'X', status: 'approved',
    files: [{ path: 'docs/mockups/x.html', exists: true }],
    source: 'header', taskId: null, authorPersonaId: null, modifiedAt: null,
    ...over,
  };
}

function material(over: Partial<FeatureMaterial> = {}): FeatureMaterial {
  return { path: 'docs/adr/031.md', taskId: 't-mat', at: '2026-11-01T00:00:00Z', ...over };
}

function pageData(over: Partial<FeaturePage> = {}): FeaturePage {
  return {
    run: {
      featureId: 'f1', state: 'running',
      steps: [], reviews: [], qa: [], final: null, merge: null,
      verdicts: { accepted: 0, acceptedWithRemarks: 0, returned: 0, withdrawn: 0, loops: 0 },
      progress: 0, ready: false,
    } as FeaturePage['run'],
    events: [], eventsTotal: 0,
    ...over,
  };
}

// Клик по data-testid: вызываем onClick из reactProps, в act() (иначе React
// ругается: обновление состояния вне act).
function click(container: FNode, testId: string): void {
  const node = findNodeByAttr(container, 'data-testid', testId);
  expect(node, `node ${testId}`).not.toBeNull();
  const props = reactProps(node!);
  expect(props?.onClick, `onClick on ${testId}`).toBeTruthy();
  act(() => { (props!.onClick as () => void)(); });
}

// Дождаться flush'а microtasks (fetch текста: resolve/reject + setState).
async function flush() {
  await act(async () => { await new Promise(r => setTimeout(r, 10)); });
}

// Собрать текст всех узлов с данным data-testid (в порядке DOM).
function collectText(container: FNode, testId: string): string[] {
  const out: string[] = [];
  (function walk(n: FNode): void {
    if (n.nodeType === 1 && n.getAttribute('data-testid') === testId) out.push(textNodes(n).join(''));
    for (const c of n.childNodes) walk(c);
  })(container);
  return out;
}

// Текст статус-чипа В СТРОКЕ макета с заданным title (путь): привязывает чип к
// конкретной версии, а не к «есть оба чипа» в списке. Строка не найдена → null.
function chipTextInRow(container: FNode, rowTitle: string): string | null {
  let row: FNode | null = null;
  (function walk(n: FNode): void {
    if (row) return;
    if (n.nodeType === 1 && n.getAttribute('data-testid') === 'mockup-row' && n.getAttribute('title') === rowTitle) { row = n; return; }
    for (const c of n.childNodes) walk(c);
  })(container);
  if (!row) return null;
  let chipText: string | null = null;
  (function walkChip(n: FNode): void {
    if (chipText != null) return;
    if (n.nodeType === 1 && n.getAttribute('data-testid') === 'mockup-status-chip') { chipText = textNodes(n).join(''); return; }
    for (const c of n.childNodes) walkChip(c);
  })(row);
  return chipText;
}

// Текст строки макета с заданным title (путь), включая метку версии; строка не найдена → null.
function rowTextByTitle(container: FNode, rowTitle: string): string | null {
  let row: FNode | null = null;
  (function walk(n: FNode): void {
    if (row) return;
    if (n.nodeType === 1 && n.getAttribute('data-testid') === 'mockup-row' && n.getAttribute('title') === rowTitle) { row = n; return; }
    for (const c of n.childNodes) walk(c);
  })(container);
  return row ? textNodes(row).join('') : null;
}

// Клик по строке макета с заданным title (путь): ищет mockup-row и вызывает onClick.
function clickRowByTitle(container: FNode, rowTitle: string): void {
  let row: FNode | null = null;
  (function walk(n: FNode): void {
    if (row) return;
    if (n.nodeType === 1 && n.getAttribute('data-testid') === 'mockup-row' && n.getAttribute('title') === rowTitle) { row = n; return; }
    for (const c of n.childNodes) walk(c);
  })(container);
  expect(row, `строка макета ${rowTitle} не найдена`).not.toBeNull();
  const props = reactProps(row!);
  expect(props?.onClick, `onClick у строки ${rowTitle}`).toBeTruthy();
  act(() => { (props!.onClick as () => void)(); });
}

describe('FeaturePlansTab', () => {
  beforeEach(() => {
    installFakeDom();
    mockTaskGet.result = { resultMarkdown: 'текст' };
    mockTaskGet.error = null;
    mockTaskGet.calls = [];
    mockOpenTask.calls = [];
    mockStageDecision.result = null;
    mockStageDecision.error = null;
    mockStageDecision.calls = [];
  });
  afterEach(() => {
    uninstallFakeDom();
    vi.restoreAllMocks();
  });

  // === 1. Порядок документов: cut → design → plan → consult ===
  // Мутация «design после plan» (порядок в FeaturePlansTab) краснеет: Дизайн не rows[1].
  it('документы в порядке cut → design → plan → consult', () => {
    const page = pageData({
      plans: [
        plan({ taskId: 'p4', role: 'consult', title: 'Консультация' }),
        plan({ taskId: 'p1', role: 'plan', title: 'План' }),
        plan({ taskId: 'p3', role: 'design', title: 'Дизайн' }),
        plan({ taskId: 'p2', role: 'cut', title: 'Разрез' }),
      ],
    });
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false }));
    const rows = (function collect(n: FNode, out: string[] = []): string[] {
      if (n.nodeType === 1 && n.getAttribute('data-testid') === 'plan-row') {
        out.push(textNodes(n).join(' '));
      }
      for (const c of n.childNodes) collect(c, out);
      return out;
    })(container as FNode);
    expect(rows.length).toBe(4);
    expect(rows[0]).toContain('Разрез');
    expect(rows[1]).toContain('Дизайн');
    expect(rows[2]).toContain('План');
    expect(rows[3]).toContain('Консультация');
  });

  // === 1a. Роль design: карточка рендерится, текстовый тег роли и метка читалки — «дизайн» ===
  // Мутация (убрать design из PLAN_ROLE_LABEL) краснеет: тег и метка не «дизайн».
  it('карточка design: тег роли «дизайн» и метка читалки', async () => {
    const page = pageData({ plans: [plan({ taskId: 'd1', role: 'design', title: 'Дизайн интерфейса' })] });
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false }));
    const rows = collectText(container, 'plan-row');
    expect(rows.length).toBe(1);
    expect(rows[0]).toContain('Дизайн интерфейса');
    // Текстовый тег роли (M27): та же метка, что в шапке читалки; значка-глифа в карточке нет.
    const tag = findNodeByAttr(container as FNode, 'data-testid', 'plan-role-tag');
    expect(tag, 'тег роли design не найден').not.toBeNull();
    expect(textNodes(tag!).join('')).toBe('дизайн');
    expect(findNodeByAttr(container as FNode, 'data-testid', 'plan-role-glyph'), 'глиф остался в карточке').toBeNull();
    // Читалка: метка роли — «дизайн».
    click(container as FNode, 'plan-row');
    await flush();
    const role = findNodeByAttr(container as FNode, 'data-testid', 'plan-reader-role');
    expect(role, 'метка роли в читалке не найдена').not.toBeNull();
    expect(textNodes(role!).join('')).toBe('дизайн');
  });

  // === 1c. Роль cut: текстовый тег «разрез» + заголовок + «автор · дата» (M27) ===
  // Мутация (убрать тег / автора / дату из PlanCard) краснеет по соответствующему ассерту.
  it('карточка cut: тег «разрез» и «автор · дата»', () => {
    const completedAt = '2026-10-19T12:00:00Z';
    const page = pageData({
      plans: [plan({ taskId: 'c1', role: 'cut', title: 'Разрез этапа', authorPersonaId: 'p-alex', completedAt })],
    });
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false }));
    const rows = collectText(container, 'plan-row');
    expect(rows.length).toBe(1);
    const tag = findNodeByAttr(container as FNode, 'data-testid', 'plan-role-tag');
    expect(tag, 'тег роли cut не найден').not.toBeNull();
    expect(textNodes(tag!).join(''), 'тег не «разрез»').toBe('разрез');
    expect(rows[0]).toContain('Разрез этапа');
    // «автор · дата»: имя персоны + «дд.мм ЧЧ:ММ». Ожидаемое значение считается тем же
    // dateTimeLabel — тест не зависит от пояса; формат отдельным ассертом.
    expect(rows[0], 'в карточке нет «автор · дата»').toContain(`Александр · ${dateTimeLabel(completedAt)}`);
    expect(rows[0], 'даты в формате «дд.мм ЧЧ:ММ» нет').toMatch(/\d{2}\.\d{2} \d{2}:\d{2}/);
  });

  // === 1b. Неизвестная роль из ответа не роняет сетку: её карточки нет, остальные — на месте ===
  // Мутация «не фильтровать по роли» (рендерить все plans) краснеет: тег падает
  // на незнакомой роли (деструктурирование undefined в PLAN_ROLE_STYLE[role]).
  it('неизвестная роль не роняет сетку', () => {
    const page = pageData({
      plans: [
        plan({ taskId: 'p1', role: 'cut', title: 'Разрез' }),
        plan({ taskId: 'x1', role: 'audit' as FeaturePlan['role'], title: 'Аудит' }),
      ],
    });
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false }));
    expect(findNodeByAttr(container as FNode, 'data-testid', 'plans-grid-docs'), 'сетка документов не смонтирована').not.toBeNull();
    const rows = collectText(container, 'plan-row');
    expect(rows.length).toBe(1);
    expect(rows[0]).toContain('Разрез');
  });

  // === 2. hasText=false → «Текста пока нет» (читалка) ===
  it('hasText=false → «Текста пока нет»', async () => {
    const page = pageData({ plans: [plan({ hasText: false })] });
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false }));
    // 1280: выбрать план → читалка.
    click(container as FNode, 'plan-row');
    await flush();
    const noText = findNodeByAttr(container as FNode, 'data-testid', 'plan-reader-no-text');
    expect(noText).not.toBeNull();
    expect(textNodes(noText!).join('')).toContain('Текста пока нет');
  });

  // === 3. На 360 (isMobile) клик по плану → полноширинный экран с «‹ Все документы» ===
  it('на 360 клик по плану → экран документа', async () => {
    const page = pageData({ plans: [plan({ title: 'Мой план' })] });
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: true }));
    // Сначала сетка (кнопка возврата ещё нет).
    expect(findNodeByAttr(container as FNode, 'data-testid', 'plans-back-to-list')).toBeNull();
    click(container as FNode, 'plan-row');
    await flush();
    // Экран документа: кнопка возврата + читалка.
    expect(findNodeByAttr(container as FNode, 'data-testid', 'plans-back-to-list')).not.toBeNull();
    expect(findNodeByAttr(container as FNode, 'data-testid', 'plan-reader')).not.toBeNull();
  });

  // === 4. exists=false → «Открыть макет» не вызывает onOpenFile ===
  it('exists=false → onOpenFile не вызывается', async () => {
    const onOpenFile = vi.fn();
    const page = pageData({
      mockups: [mockup({
        path: 'docs/mockups/x.html', title: 'X',
        files: [{ path: 'docs/mockups/x.html', exists: false }],
      })],
    });
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false, onOpenFile }));
    // Выбрать макет (1280) → карточка.
    click(container as FNode, 'mockup-row');
    await flush();
    // «Открыть макет» disabled (нет существующего html) → клик не вызывает onOpenFile.
    const btn = findNodeByAttr(container as FNode, 'data-testid', 'mockup-open-area');
    expect(btn).not.toBeNull();
    act(() => { (reactProps(btn!)!.onClick as () => void)(); });
    await flush();
    expect(onOpenFile).not.toHaveBeenCalled();
  });

  // === 5. exists=true → onOpenFile вызывается с путём ===
  it('exists=true → onOpenFile(путь)', async () => {
    const onOpenFile = vi.fn();
    const page = pageData({
      mockups: [mockup({
        path: 'docs/mockups/x.html', title: 'X',
        files: [{ path: 'docs/mockups/x.html', exists: true }],
      })],
    });
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false, onOpenFile }));
    click(container as FNode, 'mockup-row');
    await flush();
    act(() => { (reactProps(findNodeByAttr(container as FNode, 'data-testid', 'mockup-open-area')!)!.onClick as () => void)(); });
    await flush();
    expect(onOpenFile).toHaveBeenCalledWith('docs/mockups/x.html');
  });

  // === 6. mockupsUnavailable='device' → «Макеты локального проекта…» ===
  it('mockupsUnavailable=device → плашка «на устройстве»', () => {
    const page = pageData({ plans: [plan()], mockups: [mockup()], mockupsUnavailable: 'device' });
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false }));
    const device = findNodeByAttr(container as FNode, 'data-testid', 'mockup-device');
    expect(device).not.toBeNull();
    expect(textNodes(device!).join('')).toContain('на устройстве');
  });

  // === 6a. Дедуп планов (major 2): из двух планов — только последний по createdAt ===
  it('дедуп планов: из двух планов — только последний по createdAt', () => {
    const page = pageData({
      plans: [
        plan({ taskId: 'p-old', role: 'plan', title: 'Старый план', createdAt: '2026-10-01T00:00:00Z' }),
        plan({ taskId: 'p-new', role: 'plan', title: 'Новый план', createdAt: '2026-10-20T00:00:00Z' }),
      ],
    });
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false }));
    const rows = collectText(container, 'plan-row');
    expect(rows.length).toBe(1);
    expect(rows[0]).toContain('Новый план');
    expect(rows[0]).not.toContain('Старый план');
  });

  // === 6b. «Заменён» (major 3): прошлая версия — чип «заменён», не статус из шапки ===
  it('прошлая версия → чип «заменён» (не статус из шапки)', async () => {
    const page = pageData({
      mockups: [
        mockup({ path: 'docs/mockups/foo-1.html', title: 'foo 1', status: 'approved' }),
        mockup({ path: 'docs/mockups/foo-2.html', title: 'foo 2', status: 'approved' }),
      ],
    });
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false }));
    // Раскрыть «Прошлые версии» — там прошлая версия foo-1.
    click(container as FNode, 'mockup-past-toggle');
    await flush();
    // Чип привязан к КОНКРЕТНОЙ версии: foo-1 (прошлая) → «заменён», foo-2 (текущая) → «утверждён».
    // Мутация «чип не различает текущую/прошлую» (оба «утверждён» или оба «заменён») краснеет.
    expect(chipTextInRow(container as FNode, 'docs/mockups/foo-1.html'), 'foo-1 (прошлая) не «заменён»').toBe('заменён');
    expect(chipTextInRow(container as FNode, 'docs/mockups/foo-2.html'), 'foo-2 (текущая) не «утверждён»').toBe('утверждён');
  });

  // === 6d. «Заменён» в КАРТОЧКЕ (деталь): прошлая версия → чип «заменён» (не статус) ===
  // Мутация selectedMockupReplaced=false (FeaturePlansTab) краснеет: карточка покажет
  // статус из шапки («утверждён»), а не «заменён».
  it('карточка деталей: прошлая версия → чип «заменён» (мутация selectedMockupReplaced=false краснеет)', async () => {
    const page = pageData({
      mockups: [
        mockup({ path: 'docs/mockups/foo-1.html', title: 'foo 1', status: 'approved' }),
        mockup({ path: 'docs/mockups/foo-2.html', title: 'foo 2', status: 'approved' }),
      ],
    });
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false }));
    // Раскрыть «Прошлые версии» и выбрать прошлую версию foo-1 → карточка деталей.
    click(container as FNode, 'mockup-past-toggle');
    await flush();
    clickRowByTitle(container as FNode, 'docs/mockups/foo-1.html');
    await flush();
    // Карточка деталей смонтирована.
    const card = findNodeByAttr(container as FNode, 'data-testid', 'mockup-card');
    expect(card, 'карточка макета (деталь) не смонтирована').not.toBeNull();
    // Статус-чип В КАРТОЧКЕ — «заменён» (прошлая версия), не «утверждён» (статус из шапки).
    const chip = (function findChipInCard(n: FNode): FNode | null {
      if (n.nodeType === 1 && n.getAttribute('data-testid') === 'mockup-status-chip') return n;
      for (const c of n.childNodes) { const r = findChipInCard(c); if (r) return r; }
      return null;
    })(card!);
    expect(chip, 'статус-чип в карточке не найден').not.toBeNull();
    expect(textNodes(chip!).join(''), 'чип в карточке не «заменён»').toBe('заменён');
  });

  // === 6e. Метка версии карточки (M29): «v2 · прошлые версии: 1» у текущей версии,
  // «v1» у прошлой и у единственной. Мутация (убрать «прошлые версии» из versionLabel)
  // краснеет: у текущей строки нет счётчика. ===
  it('метка версии: «v2 · прошлые версии: 1» у текущей, «v1» у прошлой', async () => {
    const page = pageData({
      mockups: [
        mockup({ path: 'docs/mockups/foo-1.html', title: 'foo 1', status: 'approved' }),
        mockup({ path: 'docs/mockups/foo-2.html', title: 'foo 2', status: 'approved' }),
      ],
    });
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false }));
    expect(rowTextByTitle(container as FNode, 'docs/mockups/foo-2.html'), 'метки текущей версии нет').toContain('v2 · прошлые версии: 1');
    // Прошлая версия — только «v1»: её состояние говорит чип «заменён».
    click(container as FNode, 'mockup-past-toggle');
    await flush();
    const past = rowTextByTitle(container as FNode, 'docs/mockups/foo-1.html');
    expect(past, 'строки прошлой версии нет').not.toBeNull();
    expect(past!).toContain('v1');
    expect(past!, '«прошлые версии» попала в карточку прошлой версии').not.toContain('прошлые версии');
  });

  it('метка версии: единственный макет — «v1», без «прошлые версии»', () => {
    const page = pageData({ mockups: [mockup({ path: 'docs/mockups/bar.html', title: 'bar', status: 'approved' })] });
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false }));
    const text = rowTextByTitle(container as FNode, 'docs/mockups/bar.html');
    expect(text, 'строки единственного макета нет').not.toBeNull();
    expect(text!).toContain('v1');
    expect(text!, '«прошлые версии» появилась без прошлых версий').not.toContain('прошлые версии');
  });

  // === 6c. device без планов (major 4): плашка, а не «нет ничего» ===
  it('device без планов → плашка «на устройстве», не «нет ничего»', () => {
    const page = pageData({ plans: [], mockups: [], mockupsUnavailable: 'device' });
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false }));
    const device = findNodeByAttr(container as FNode, 'data-testid', 'mockup-device');
    expect(device, 'плашка «на устройстве» показана').not.toBeNull();
    const allEmpty = findNodeByAttr(container as FNode, 'data-testid', 'plans-all-empty');
    expect(allEmpty, '«нет ничего» не показано').toBeNull();
  });

  // === 6e. Возврат к сетке (вариант 5В): выбранный план заменён данными → снова сетка,
  // пустой детали нет. Мутация «нет фолбэка на сетку» (рендерить деталь при selectedPlan=null)
  // краснеет: тест не видит plans-grid.
  it('выбранный план заменён → возврат к сетке (пустой детали нет)', async () => {
    const pageA = pageData({ plans: [plan({ taskId: 'a', title: 'План A' })] });
    const { root, container } = mount(createElement(FeaturePlansTab, { page: pageA, isMobile: false }));
    // Сетка — состояние по умолчанию; открыть план A — читалка.
    expect(findNodeByAttr(container as FNode, 'data-testid', 'plans-grid'), 'сетки нет в начале').not.toBeNull();
    click(container as FNode, 'plan-row');
    await flush();
    expect(findNodeByAttr(container as FNode, 'data-testid', 'plan-reader'), 'читалка плана A не открыта').not.toBeNull();
    // Обновление данных: план A заменён планом B (дедуп сменил последний plan).
    const pageB = pageData({ plans: [plan({ taskId: 'b', title: 'План B' })] });
    act(() => { root.render(createElement(FeaturePlansTab, { page: pageB, isMobile: false })); });
    await flush();
    // Пустой детали нет: снова сетка.
    expect(findNodeByAttr(container as FNode, 'data-testid', 'plans-grid'), 'после смены плана сетка не показана (6e)').not.toBeNull();
    expect(findNodeByAttr(container as FNode, 'data-testid', 'plan-reader'), 'после смены плана читалка осталась (6e)').toBeNull();
  });

  // === 7. Счётчик вкладки = видимые карточки (хвост ревью R-M3) ===
  // Мутация «считать все page.plans» (старый plansTabCount) краснеет: в этом ответе
  // есть старый план (скрыт дедупом) и неизвестная роль — карточек 2, а не 4.
  it('plansTabCount = видимые документы + живые макеты (дедуп и неизвестные роли не считаются)', () => {
    const page = pageData({
      plans: [
        plan({ taskId: 'p-old', role: 'plan', title: 'Старый план', createdAt: '2026-10-01T00:00:00Z' }),
        plan({ taskId: 'p-new', role: 'plan', title: 'Новый план', createdAt: '2026-10-20T00:00:00Z' }),
        plan({ taskId: 'x1', role: 'audit' as FeaturePlan['role'], title: 'Аудит' }),
        plan({ taskId: 'c1', role: 'cut', title: 'Разрез' }),
      ],
      mockups: [
        mockup({ path: 'docs/mockups/foo-1.html', title: 'foo 1', status: 'approved' }),
        mockup({ path: 'docs/mockups/foo-2.html', title: 'foo 2', status: 'approved' }),
        mockup({ path: 'docs/mockups/bar.html', title: 'bar', status: 'approved' }),
      ],
    });
    // Видимые документы: cut + p-new (p-old скрыт дедупом планов, audit — неизвестная роль) = 2;
    // живые макета: foo-2 (текущий в группе) + bar = 2 → 4.
    expect(plansTabCount(page)).toBe(4);
    // Тот же счёт, что реально рисует сетка: ровно 2 карточки документов.
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false }));
    expect(collectText(container, 'plan-row').length, 'счётчик разошёлся с числом карточек').toBe(2);
  });

  // === 7a. Ответ только из неизвестной роли: счётчик 0 и пустой раздел, не «1» (R-M3) ===
  // Мутация «считать все page.plans» краснеет: бейдж показал бы 1 при пустом разделе.
  it('ответ только из неизвестной роли: счётчик 0, раздел «Документов и макетов пока нет»', () => {
    const page = pageData({ plans: [plan({ taskId: 'x1', role: 'audit' as FeaturePlan['role'], title: 'Аудит' })] });
    expect(plansTabCount(page)).toBe(0);
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false }));
    expect(findNodeByAttr(container as FNode, 'data-testid', 'plans-all-empty'), 'пустой раздел не показан').not.toBeNull();
  });

  // === 7b. «Прочие документы» (M7): linkedFiles задач показаны карточками (имя + путь),
  // путь, покрытый макетом, не дублируется; клик → onOpenFile(путь).
  // Мутация «не рисовать группу» (otherDocs не проходит в сетку) краснеет: other-doc-row нет. ===
  it('прочие документы: linkedFiles задачи — карточки (имя + каталог), путь макета не дублируется', () => {
    const onOpenFile = vi.fn();
    const page = pageData({
      plans: [plan({
        taskId: 'd1', role: 'design', title: 'Дизайн',
        mockupPaths: ['docs/mockups/x.html', 'docs/adr/031-feature.md', 'notes/design-note.md'],
      })],
      mockups: [mockup({ path: 'docs/mockups/x.html', title: 'X', files: [{ path: 'docs/mockups/x.html', exists: true }] })],
    });
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false, onOpenFile }));
    const rows = collectText(container, 'other-doc-row');
    expect(rows.length).toBe(2);
    expect(rows[0]).toContain('031-feature.md');
    expect(rows[0]).toContain('docs/adr');
    expect(rows[1]).toContain('design-note.md');
    expect(rows[1]).toContain('notes');
    // Путь, покрытый макетом (его path или файл), в «прочих документах» не дублируется.
    expect(rows.some(r => r.includes('docs/mockups/x.html'))).toBe(false);
    // Клик по карточке → onOpenFile с путём.
    click(container as FNode, 'other-doc-row');
    expect(onOpenFile).toHaveBeenCalledWith('docs/adr/031-feature.md');
  });

  // === 7c. Дубли схлопнуты между планами; счётчик = число карточек (R-M3).
  // Мутация «не дедупить по планам» краснеет: карточек 3; «не считать otherDocs в
  // plansTabCount» краснеет: бейдж расходится с карточками. ===
  it('прочие документы: один путь в двух планах — одна карточка; счётчик = карточки', () => {
    const page = pageData({
      plans: [
        plan({ taskId: 'c1', role: 'cut', title: 'Разрез', mockupPaths: ['docs/adr/031.md'] }),
        plan({ taskId: 'p1', role: 'plan', title: 'План', createdAt: '2026-10-20T00:00:00Z', mockupPaths: ['docs/adr/031.md', 'docs/spec-x.md'] }),
      ],
    });
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false }));
    const docRows = collectText(container, 'other-doc-row');
    expect(docRows.length).toBe(2);
    expect(docRows[0]).toContain('031.md');
    expect(docRows[0]).toContain('docs/adr');
    expect(docRows[1]).toContain('spec-x.md');
    expect(docRows[1]).toContain('docs');
    // Счётчик = видимые документы (2) + прочие (2); карточки ровно те же.
    expect(plansTabCount(page)).toBe(4);
    expect(collectText(container, 'plan-row').length + docRows.length).toBe(plansTabCount(page));
  });

  // === 7d. Материалы только из linkedFiles (план скрыт неизвестной ролью): раздел не пустой,
  // «Документов и макетов пока нет» не врёт. Мутация «не учитывать otherDocs в hasAnything»
  // краснеет: появляется plans-all-empty. ===
  it('материалы только из linkedFiles: раздел не пустой, карточка документа есть', () => {
    const page = pageData({
      plans: [plan({ taskId: 'x1', role: 'audit' as FeaturePlan['role'], title: 'Аудит', mockupPaths: ['docs/adr/031.md'] })],
    });
    expect(plansTabCount(page)).toBe(1);
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false }));
    expect(findNodeByAttr(container as FNode, 'data-testid', 'plans-all-empty'), '«Документов и макетов пока нет» показано').toBeNull();
    expect(collectText(container, 'other-doc-row').length).toBe(1);
  });

  // === 7e. 'device': «прочих документов» нет (файлы локального проекта на устройстве,
  // страница их не откроет — та же причина, что у плашки макетов). ===
  it("device: группы «Прочие документы» нет", () => {
    const page = pageData({ plans: [plan({ mockupPaths: ['docs/adr/031.md'] })], mockups: [], mockupsUnavailable: 'device' });
    // Счётчик: только карточка плана (прочие при 'device' не считаются).
    expect(plansTabCount(page)).toBe(1);
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false }));
    expect(collectText(container, 'other-doc-row').length).toBe(0);
  });

  // === 7f. Путь, покрытый ФАЙЛОМ макета (не его path): макет-записка note.md с файлом
  // a.html, план приложил docs/mockups/a.html — «прочего документа» нет (R-M7, Minor 1).
  // В фикстуре 7b path макета и files[0].path — одна строка, обе ветки покрытия
  // (m.path и m.files) неразличимы; здесь они разные. Мутация «не покрывать по m.files»
  // (убрать for (const f of m.files) covered.add(...) в FeaturePlansTab) краснеет:
  // появляется карточка docs/mockups/a.html. ===
  it('прочие документы: путь, покрытый файлом макета (не его path), не дублируется', () => {
    const page = pageData({
      plans: [plan({ taskId: 'd2', role: 'design', title: 'Дизайн', mockupPaths: ['docs/mockups/a.html'] })],
      mockups: [mockup({ path: 'docs/mockups/note.md', title: 'Записка', files: [{ path: 'docs/mockups/a.html', exists: true }] })],
    });
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false }));
    // Фикстура валидна: макет-записка стоит в группе «Макеты».
    expect(findNodeByAttr(container as FNode, 'data-testid', 'mockup-row'), 'макет-записка не отрисована').not.toBeNull();
    expect(collectText(container, 'other-doc-row').length, 'путь, покрытый файлом макета, стал «прочим документом»').toBe(0);
  });

  // === 7g. Схлопывание по регистру (R-M7, Minor 5): макет MyMockup.html, приложен
  // mymockup.html — отличается только регистром, карточка одна (макет), «прочего
  // документа» нет. Мутация «точное сравнение» (убрать toLowerCase в otherDocPaths)
  // краснеет: появляется карточка docs/mockups/mymockup.html. ===
  it('прочие документы: путь, отличающийся от макета только регистром, не дублируется', () => {
    const page = pageData({
      plans: [plan({ mockupPaths: ['docs/mockups/mymockup.html'] })],
      mockups: [mockup({ path: 'docs/mockups/MyMockup.html', title: 'MyMockup', files: [{ path: 'docs/mockups/MyMockup.html', exists: true }] })],
    });
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false }));
    // Фикстура валидна: макет стоит в группе «Макеты» — карточка одна.
    expect(findNodeByAttr(container as FNode, 'data-testid', 'mockup-row'), 'макет MyMockup не отрисован').not.toBeNull();
    expect(collectText(container, 'other-doc-row').length, 'путь, отличающийся только регистром, стал «прочим документом»').toBe(0);
  });

  // === 7h. «Прочие документы» из materials (FS-F1e): карточки ровно как присланы с бэка —
  // состав и порядок (фронт не фильтрует: путь, покрытый макетом, и путь вне docs/ остаются),
  // прежний путь по mockupPaths не подмешивается; клик — ровно один вызов
  // onOpenFile(path, { taskId }). Мутация «звать onOpenFile(path) без opts» (FeaturePlansTab,
  // убрать { taskId: d.taskId }) краснеет ровно клик-ассерт; после отката — зелёный. ===
  it('materials: карточки как пришли с бэка, клик — onOpenFile(path, {taskId})', () => {
    const onOpenFile = vi.fn();
    const page = pageData({
      plans: [plan({ taskId: 'd1', role: 'design', title: 'Дизайн', mockupPaths: ['docs/adr/OLD.md'] })],
      mockups: [mockup({ path: 'docs/mockups/x.html', title: 'X', files: [{ path: 'docs/mockups/x.html', exists: true }] })],
      materials: [
        material({ path: 'docs/adr/031-feature.md', taskId: 't-2', at: '2026-11-01T00:00:00Z' }),
        material({ path: 'docs/mockups/x.html', taskId: 't-3', at: '2026-10-25T00:00:00Z' }),
        material({ path: 'notes/design-note.md', taskId: 't-1', at: '2026-10-20T00:00:00Z' }),
      ],
    });
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false, materials: page.materials, onOpenFile }));
    const rows = collectText(container, 'other-doc-row');
    // Ровно materials и в их порядке; старый путь (docs/adr/OLD.md) не подмешан.
    expect(rows.length).toBe(3);
    expect(rows[0]).toContain('031-feature.md');
    expect(rows[0]).toContain('docs/adr');
    expect(rows[1]).toContain('x.html');
    expect(rows[1]).toContain('docs/mockups');
    expect(rows[2]).toContain('design-note.md');
    expect(rows[2]).toContain('notes');
    expect(rows.some(r => r.includes('docs/adr/OLD.md'))).toBe(false);
    // Клик — ровно один вызов: путь + taskId автора.
    click(container as FNode, 'other-doc-row');
    expect(onOpenFile).toHaveBeenCalledTimes(1);
    expect(onOpenFile).toHaveBeenCalledWith('docs/adr/031-feature.md', { taskId: 't-2' });
  });

  // === 7i. Счётчик с materials = видимые документы + материалы + живые макеты —
  // ровно тот состав, что рисует сетка (R-M3). Мутация «не считать materials»
  // (plansTabCount) краснеет: бейдж расходится с карточками. ===
  it('счётчик с materials = число карточек', () => {
    const page = pageData({
      plans: [
        plan({ taskId: 'c1', role: 'cut', title: 'Разрез', mockupPaths: ['docs/adr/OLD.md'] }),
        plan({ taskId: 'x1', role: 'audit' as FeaturePlan['role'], title: 'Аудит' }),
      ],
      mockups: [mockup({ path: 'docs/mockups/foo-1.html', title: 'foo 1', status: 'rejected' })],
      materials: [
        material({ path: 'docs/adr/031.md', taskId: 't-1', at: '2026-11-01T00:00:00Z' }),
        material({ path: 'docs/spec.md', taskId: 't-2', at: '2026-10-20T00:00:00Z' }),
      ],
    });
    // Видимые: cut (1) + materials (2); live-макетов нет (отклонён). old-путь плана не подмешан.
    expect(plansTabCount(page)).toBe(3);
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false, materials: page.materials }));
    expect(collectText(container, 'plan-row').length + collectText(container, 'other-doc-row').length).toBe(3);
  });

  // === 7j. materials=[] (новый ответ без материалов): группа пустая, прежний путь не
  // подмешивается — бэк единственный источник состава (пустой массив — ответ, не отсутствие). ===
  it('materials=[]: группа пустая, прежний путь не подмешивается', () => {
    const page = pageData({ plans: [plan({ mockupPaths: ['docs/adr/031.md'] })], materials: [] });
    expect(plansTabCount(page)).toBe(1); // только карточка плана
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false, materials: page.materials }));
    expect(collectText(container, 'other-doc-row').length).toBe(0);
  });

  // === 7k. 'device': materials не рисуются и не считаются — файлы локального проекта на
  // устройстве, страница их не откроет (та же причина, что у 7e). ===
  it("device: materials не рисуются и не считаются", () => {
    const page = pageData({ mockupsUnavailable: 'device', materials: [material({ path: 'docs/adr/031.md', taskId: 't-1' })] });
    expect(plansTabCount(page)).toBe(0);
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false, materials: page.materials }));
    expect(collectText(container, 'other-doc-row').length).toBe(0);
  });

  // === 7l. Строка карточки материала (M28): «имя · каталог · задача {stepRef}» — stepRef
  // автора из run; нет stepRef — короткий id (первые 8 знаков taskId, та же форма, что
  // ссылки на задачи в MarkdownViewer/FeatureStepDetails). Мутация (убрать «задача …» из
  // OtherDocCard) краснеет: в строке нет ссылки. ===
  it('materials: «имя · каталог · задача B1» по шагу автора из run', () => {
    const page = pageData({
      run: {
        featureId: 'f1', state: 'running',
        steps: [{ id: 'b1c2d3e4-f5a6', title: 'Шаг бэка', stepRef: 'B1' }],
        reviews: [], qa: [], final: null, merge: null,
        verdicts: { accepted: 0, acceptedWithRemarks: 0, returned: 0, withdrawn: 0, loops: 0 },
        progress: 0, ready: false,
      } as FeaturePage['run'],
      materials: [
        material({ path: 'docs/adr/032-workflow-templates.md', taskId: 'b1c2d3e4-f5a6' }),
        material({ path: 'docs/spec.md', taskId: 'a1b2c3d4-e5f6' }),
      ],
    });
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false, materials: page.materials }));
    const rows = collectText(container, 'other-doc-row');
    expect(rows.length).toBe(2);
    expect(rows[0], 'в карточке нет имени').toContain('032-workflow-templates.md');
    expect(rows[0], 'в карточке нет каталога').toContain('docs/adr');
    expect(rows[0], 'в карточке нет «задача B1»').toContain('задача B1');
    // Нет шага с таким id в run — короткий id taskId.
    expect(rows[1]).toContain('spec.md');
    expect(rows[1]).toContain('docs');
    expect(rows[1], 'нет ссылки на короткий id').toContain('задача a1b2c3d4');
  });

  // === 8. Markdown через ОБЩИЙ рендер (лента): GFM-таблица → <table> ===
  // Мутация: заменить MarkdownContent на свой наивный парсер → <table> не появится.
  it('markdown через общий рендер: GFM-таблица → <table>', async () => {
    mockTaskGet.result = {
      resultMarkdown: '| A | B |\n|---|---|\n| 1 | 2 |\n',
    };
    const page = pageData({ plans: [plan({ taskId: 't-md', hasText: true })] });
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false }));
    click(container as FNode, 'plan-row');
    await flush();
    // react-markdown (remark-gfm) рендерит таблицу как <table>; наивный парсер — нет.
    const hasTable = (function walk(n: FNode): boolean {
      if (n.nodeType === 1 && n.nodeName === 'TABLE') return true;
      for (const c of n.childNodes) if (walk(c)) return true;
      return false;
    })(container as FNode);
    expect(hasTable).toBe(true);
  });

  // === 9. Ошибка загрузки текста + «Повторить» ===
  it('ошибка загрузки текста → «Повторить» (повторный запрос)', async () => {
    mockTaskGet.error = new Error('boom') as Error & { status?: number };
    const page = pageData({ plans: [plan({ taskId: 't-err', hasText: true })] });
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false }));
    click(container as FNode, 'plan-row');
    await flush();
    const err = findNodeByAttr(container as FNode, 'data-testid', 'plan-reader-error');
    expect(err).not.toBeNull();
    // «Повторить» — кнопка внутри plan-reader-error.
    const btn = (function findRetry(n: FNode): FNode | null {
      if (n.nodeType === 1 && n.nodeName === 'BUTTON' && textNodes(n).join('').includes('Повторить')) return n;
      for (const c of n.childNodes) { const r = findRetry(c); if (r) return r; }
      return null;
    })(container as FNode);
    expect(btn).not.toBeNull();
    const before = mockTaskGet.calls.length;
    act(() => { (reactProps(btn!)!.onClick as () => void)(); });
    await flush();
    // Повторный запрос ушёл.
    expect(mockTaskGet.calls.length).toBeGreaterThan(before);
  });

  // === 10. Вариант 5В: клик по карточке плана — читалка на всю ширину, возврата к
  // колонке-списку 240 px нет; есть возврат к сетке. Мутация «клик не открывает читалку»
  // (onSelect не ставит selected) краснеет: plan-reader не появляется. Мутация «оставить
  // старую раскладку» (колонка 240 px) краснеет на hasNarrowColumn.
  it('клик по карточке открывает читалку во всю ширину, возврат к сетке', async () => {
    const page = pageData({
      plans: [plan({ taskId: 'p1', role: 'cut', title: 'Разрез' }), plan({ taskId: 'p2', role: 'plan', title: 'План' })],
      mockups: [mockup({ path: 'docs/mockups/m1.html', title: 'M1' })],
    });
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false }));
    // Сетка видна: обе группы карточек, читалки нет.
    expect(findNodeByAttr(container as FNode, 'data-testid', 'plans-grid-docs'), 'сетки документов нет').not.toBeNull();
    expect(findNodeByAttr(container as FNode, 'data-testid', 'plans-grid-mockups'), 'сетки макетов нет').not.toBeNull();
    expect(findNodeByAttr(container as FNode, 'data-testid', 'plan-reader')).toBeNull();
    // Клик — читалка на всю ширину: сетки и узкой колонки 240 px нет.
    click(container as FNode, 'plan-row');
    await flush();
    expect(findNodeByAttr(container as FNode, 'data-testid', 'plan-reader'), 'читалка не открылась (5В)').not.toBeNull();
    expect(findNodeByAttr(container as FNode, 'data-testid', 'plans-grid'), 'сетка не исчезла после клика').toBeNull();
    const hasNarrowColumn = (function walk(n: FNode): boolean {
      if (n.nodeType === 1) {
        const props = reactProps(n);
        if (props?.style && (props.style as Record<string, unknown>).width === 240) return true;
        for (const c of n.childNodes) if (walk(c)) return true;
      }
      return false;
    })(container as FNode);
    expect(hasNarrowColumn, 'читалка осталась в колонке рядом со списком 240 px').toBe(false);
    // Возврат к сетке.
    click(container as FNode, 'plans-back-to-list');
    expect(findNodeByAttr(container as FNode, 'data-testid', 'plans-grid'), 'после возврата сетки нет').not.toBeNull();
    expect(findNodeByAttr(container as FNode, 'data-testid', 'plan-reader')).toBeNull();
  });

  // === 11. Вариант 5В: на 360 сетка в одну колонку, на десктопе — в три ===
  // Мутация «одинаковые колонки на мобиле» (gridColumns не читает isMobile) краснеет:
  // тест видит repeat(3, minmax(0, 1fr)) вместо 1fr.
  it('на 360 сетка в одну колонку, на десктопе — в три', () => {
    const page = pageData({ plans: [plan({ mockupPaths: ['docs/adr/031.md'] })], mockups: [mockup()] });
    const colsOf = (root: FNode, testId: string): string | undefined => {
      const node = findNodeByAttr(root, 'data-testid', testId);
      expect(node, testId).not.toBeNull();
      return (reactProps(node!)!.style as Record<string, unknown>).gridTemplateColumns as string | undefined;
    };
    const mobile = mount(createElement(FeaturePlansTab, { page, isMobile: true }));
    expect(colsOf(mobile.container as FNode, 'plans-grid-docs'), 'на 360 сетка документов не в одну колонку').toBe('1fr');
    expect(colsOf(mobile.container as FNode, 'plans-grid-other-docs'), 'на 360 сетка «прочих документов» не в одну колонку').toBe('1fr');
    expect(colsOf(mobile.container as FNode, 'plans-grid-mockups'), 'на 360 сетка макетов не в одну колонку').toBe('1fr');
    const desktop = mount(createElement(FeaturePlansTab, { page, isMobile: false }));
    expect(colsOf(desktop.container as FNode, 'plans-grid-docs')).toBe('repeat(3, minmax(0, 1fr))');
    expect(colsOf(desktop.container as FNode, 'plans-grid-other-docs')).toBe('repeat(3, minmax(0, 1fr))');
    expect(colsOf(desktop.container as FNode, 'plans-grid-mockups')).toBe('repeat(3, minmax(0, 1fr))');
  });

  // === Переход в задачу: проект эпика, а не личный «Календарь» и не проект страницы ===
  it('читалка плана: «задача» → openTaskInSection с projectId эпика (не страницы)', async () => {
    const page = pageData({ plans: [plan({ taskId: 'plan-t' })] });
    (page.run as { epic?: unknown }).epic = { id: 'f1', title: 'Фича', status: 'todo', projectId: 'proj-epic' };
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false, featureId: 'f1', projectId: 'proj-page' }));
    click(container as FNode, 'plan-row');
    await flush();
    clearBackNav();
    click(container as FNode, 'nav-target-task');
    expect(mockOpenTask.calls).toEqual([{ id: 'plan-t', projectId: 'proj-epic' }]);
    // Точка возврата: на задаче рисуется чип «← к фиче · Материалы» (FS-FBACK: вкладка
    // возврата — мейн-вкладка, 'plans' переводится в 'materials').
    expect(getBackNav()).toMatchObject({ from: 'f1', fromKind: 'feature', to: { kind: 'task', id: 'plan-t' }, fromTab: 'materials' });
    expect(featureBackNavFromTask('plan-t')).toMatchObject({ featureId: 'f1', tab: 'materials' });
  });

  it('карточка макета: «задача макета» → openTaskInSection с projectId эпика', async () => {
    const page = pageData({ mockups: [mockup({ taskId: 'mock-t' })] });
    (page.run as { epic?: unknown }).epic = { id: 'f1', title: 'Фича', status: 'todo', projectId: 'proj-epic' };
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false, featureId: 'f1' }));
    click(container as FNode, 'mockup-row');
    await flush();
    clearBackNav();
    click(container as FNode, 'nav-target-task');
    expect(mockOpenTask.calls).toEqual([{ id: 'mock-t', projectId: 'proj-epic' }]);
    expect(getBackNav()).toMatchObject({ from: 'f1', fromKind: 'feature', to: { kind: 'task', id: 'mock-t' }, fromTab: 'materials' });
    expect(featureBackNavFromTask('mock-t')).toMatchObject({ featureId: 'f1', tab: 'materials' });
  });
});

// === Плашки «ждёт согласования vN» (S-AP): решение по результату этапа со страницы фичи ===
// Кнопки вызывают ТОТ ЖЕ POST stage-decision, что и карточка в чате (единый шов
// lib/stageDecisionApi). Плашка стоит при любом Show: Show управляет только карточкой
// в ленте, страница результат показывает всегда (BuildPlans от Show не зависит).
describe('FeaturePlansTab — плашки «ждёт согласования vN»', () => {
  beforeEach(() => {
    installFakeDom();
    mockTaskGet.result = { resultMarkdown: 'текст' };
    mockTaskGet.error = null;
    mockTaskGet.calls = [];
    mockOpenTask.calls = [];
    mockStageDecision.result = null;
    mockStageDecision.error = null;
    mockStageDecision.calls = [];
    // По умолчанию текущий пользователь — владелец (в маунтах projectOwnerId: 'u-me')
    mockMe.userId = 'u-me';
  });
  afterEach(() => {
    uninstallFakeDom();
    vi.restoreAllMocks();
  });

  it('план с pending-решением и версией: плашка «ждёт согласования vN» видна', () => {
    const page = pageData({
      plans: [plan({ taskId: 'd1', role: 'design', title: 'Дизайн', version: 2, decisionState: 'pending' })],
    });
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false }));
    const plates = collectText(container as FNode, 'stage-decision-plate');
    expect(plates.length).toBe(1);
    expect(plates[0]).toContain('ждёт согласования v2');
    expect(plates[0]).toContain('Дизайн');
  });

  it('pending без версии и не-pending — плашек нет (решать нечего / легаси)', () => {
    const page = pageData({
      plans: [
        plan({ taskId: 'd1', role: 'design', title: 'Дизайн', decisionState: 'pending' }),
        plan({ taskId: 'p1', role: 'plan', title: 'План', version: 1, decisionState: 'approved' }),
        plan({ taskId: 'c1', role: 'consult', title: 'Консультация', version: 3, decisionState: 'returned' }),
      ],
    });
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false }));
    expect(collectText(container as FNode, 'stage-decision-plate').length).toBe(0);
  });

  it('бейдж решения на карточке документа: «ждёт согласования vN» / «согласовано»', () => {
    const page = pageData({
      plans: [
        plan({ taskId: 'd1', role: 'design', title: 'Дизайн', version: 2, decisionState: 'pending' }),
        plan({ taskId: 'd2', role: 'design', title: 'Дизайн 2', version: 1, decisionState: 'approved' }),
      ],
    });
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false }));
    const badges = collectText(container as FNode, 'plan-decision-badge');
    expect(badges).toContain('ждёт согласования v2');
    expect(badges).toContain('согласовано');
  });

  it('«Согласовать» на плашке вызывает тот же POST stage-decision; после решения плашка гаснет', async () => {
    mockStageDecision.result = {
      task: { id: 'd1', resultVersion: 2, stageDecision: { version: 2, state: 'approved', by: 'u1', at: '2026-12-10T12:00:00Z' } },
      outcome: 'applied',
    };
    const page = pageData({
      plans: [plan({ taskId: 'd1', role: 'design', title: 'Дизайн', version: 2, decisionState: 'pending' })],
    });
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false, projectOwnerId: 'u-me' }));
    click(container as FNode, 'plate-approve');
    await flush();
    expect(mockStageDecision.calls).toEqual([{ taskId: 'd1', body: { version: 2, decision: 'approved' } }]);
    // Локальный override: плашка гаснет сразу, не дожидаясь task_changed-перезапроса
    expect(collectText(container as FNode, 'stage-decision-plate').length).toBe(0);
  });

  it('«На доработку» с комментарием шлёт decision=returned + comment', async () => {
    mockStageDecision.result = {
      task: { id: 'd1', resultVersion: 2, stageDecision: { version: 2, state: 'returned', by: 'u1', at: '2026-12-10T12:00:00Z', comment: 'Верните кнопку' } },
      outcome: 'applied',
    };
    const page = pageData({
      plans: [plan({ taskId: 'd1', role: 'design', title: 'Дизайн', version: 2, decisionState: 'pending' })],
    });
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false, projectOwnerId: 'u-me' }));
    click(container as FNode, 'plate-rework');
    const ta = findNodeByAttr(container as FNode, 'data-testid', 'plate-comment');
    expect(ta).not.toBeNull();
    const taProps = reactProps(ta!) as { onChange?: (e: { target: { value: string } }) => void };
    act(() => { taProps.onChange?.({ target: { value: 'Верните кнопку' } }); });
    click(container as FNode, 'plate-submit-return');
    await flush();
    expect(mockStageDecision.calls).toEqual([
      { taskId: 'd1', body: { version: 2, decision: 'returned', comment: 'Верните кнопку' } },
    ]);
  });

  it('403 feature_owner_only → кнопки disabled и текст «решает владелец»', async () => {
    mockStageDecision.error = Object.assign(new Error('Отказ'), {
      status: 403, body: { error: 'Фичевые поля — только владелец проекта', code: 'feature_owner_only' },
    });
    const page = pageData({
      plans: [plan({ taskId: 'd1', role: 'design', title: 'Дизайн', version: 2, decisionState: 'pending' })],
    });
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false, projectOwnerId: 'u-me' }));
    click(container as FNode, 'plate-approve');
    await flush();
    const node = findNodeByAttr(container as FNode, 'data-testid', 'plate-approve');
    expect(reactProps(node!)!.disabled).toBe(true);
    expect(collectText(container as FNode, 'plate-owner-only').join(' ').toLowerCase()).toContain('решает владелец');
  });

  // === Право решения до первого клика (F-B, M1): не-владелец не отправляет POST вовсе ===
  it('Участник (projectOwnerId ≠ me.userId): кнопки disabled при первом рендере, подсказка «решает владелец», без POST и без 403', () => {
    mockMe.userId = 'u-other';
    const page = pageData({
      plans: [plan({ taskId: 'd1', role: 'design', title: 'Дизайн', version: 2, decisionState: 'pending' })],
    });
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false, projectOwnerId: 'u-own' }));
    expect(reactProps(findNodeByAttr(container as FNode, 'data-testid', 'plate-approve')!)!.disabled).toBe(true);
    expect(reactProps(findNodeByAttr(container as FNode, 'data-testid', 'plate-rework')!)!.disabled).toBe(true);
    expect(collectText(container as FNode, 'plate-owner-only').join(' ').toLowerCase()).toContain('решает владелец');
    // POST не уходил: право отсечено до клика, серверный 403 не понадобился
    expect(mockStageDecision.calls).toEqual([]);
  });

  it('Владелец (projectOwnerId === me.userId): кнопки активны, подсказки нет', () => {
    const page = pageData({
      plans: [plan({ taskId: 'd1', role: 'design', title: 'Дизайн', version: 2, decisionState: 'pending' })],
    });
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false, projectOwnerId: 'u-me' }));
    expect(reactProps(findNodeByAttr(container as FNode, 'data-testid', 'plate-approve')!)!.disabled).toBe(false);
    expect(findNodeByAttr(container as FNode, 'data-testid', 'plate-owner-only')).toBeNull();
  });

  it('Владелец неизвестен (projectOwnerId не передан): fail-closed — кнопки disabled', () => {
    const page = pageData({
      plans: [plan({ taskId: 'd1', role: 'design', title: 'Дизайн', version: 2, decisionState: 'pending' })],
    });
    const { container } = mount(createElement(FeaturePlansTab, { page, isMobile: false }));
    expect(reactProps(findNodeByAttr(container as FNode, 'data-testid', 'plate-approve')!)!.disabled).toBe(true);
  });
});
