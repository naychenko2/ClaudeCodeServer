// J (фича b2655510, возврат доступа, вариант 1): тело мобильной панели
// «Обзор проекта» рендерит «Ждёт вас» из данных и зовёт выходы хозяина.
//
// Сторы и ручки — управляемые моки (панель не ходит в сеть сама по себе:
// ожидающие чаты — listProjectSessions при маунте тела, остальное — подписки
// useTasks/useFeaturesIndex/useGitState). FeatureCenter мокается словарями
// bucket: тело тянет только BUCKET_COLOR/BUCKET_WORD, тяжёлый граф FeaturePage
// в юнит-тесте тела не нужен (tsc держит реальные пути импорта).
//
// Мутации (в копии scripts/mutation-copy.sh):
//  • в waitingChats заменить filter по status на весь список → в «Ждёт вас»
//    попадает чат без ожидания: заголовок «· 3» становится «· 4», проба
//    not.toContain('Готовый чат') краснеет (первый тест);
//  • в резолвере (mobilePanels.ts) убрать гейт !scope.childSurface → строка
//    прорывается через детский снимок: краснеет J-тест mobilePanels.test.tsx.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Состояние моков и журнал вызовов выходов: всё управляется тестом
const h = vi.hoisted(() => ({
  tasks: [] as unknown[],
  features: [] as unknown[],
  git: {
    branches: [] as { name: string; current?: boolean }[],
    status: null as null | { staged: { path: string }[]; unstaged: { path: string }[]; untracked: { path: string }[] },
    unpushed: [] as unknown[],
  },
  sessions: [] as unknown[],
  openChat: [] as unknown[],
  openTask: [] as unknown[],
  openFeature: [] as string[],
  openPanel: [] as string[],
  openSection: [] as string[],
  openAll: 0,
}));

// Сторожа чатят localStorage при импорте модулей — стаб ДО импортов
// (приём mobilePanels.test.tsx)
const lsStore = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => lsStore.get(k) ?? null,
  setItem: (k: string, v: string) => { lsStore.set(k, v); },
  removeItem: (k: string) => { lsStore.delete(k); },
  clear: () => lsStore.clear(),
});
vi.stubGlobal('sessionStorage', {
  getItem: () => null, setItem: () => {}, removeItem: () => {},
});

vi.mock('../../../lib/sessionsList', () => ({
  listProjectSessions: vi.fn(() => Promise.resolve(h.sessions)),
}));
vi.mock('../../../lib/tasks', () => ({ useTasks: () => h.tasks }));
vi.mock('../../../lib/featuresIndex', () => ({ useFeaturesIndex: () => ({ features: h.features }) }));
vi.mock('../../../lib/git', () => ({ useGitState: () => h.git }));
vi.mock('../../../components/feature/FeatureCenter', () => ({
  BUCKET_COLOR: { attention: 'x', running: 'x', idle: 'x', merged: 'x', closed: 'x' },
  BUCKET_WORD: { attention: 'Требует', running: 'Идёт', idle: 'Ждёт', merged: 'Смержена', closed: 'Закрыта' },
}));

import { act, createElement } from 'react';
import {
  findNodeByAttr, installFakeDom, mount, reactProps, textNodes, uninstallFakeDom,
} from '../../../components/chat/__tests__/fakeDom';
import { ProjectOverviewBody, type OverviewNav } from './overview';
import { childSubjectCapabilities } from '../../../lib/projectCapabilities';
import type { Project } from '../../../types';

// ── Фикстуры ───────────────────────────────────────────────────────────────────

const PROJECT = { id: 'pJ', name: 'Проект J' } as Project;

const chatWaiting = { id: 'chatW', projectId: 'pJ', name: 'Ждущий чат', lastMessage: 'последнее', status: 'waiting' };
const chatReady = { id: 'chatR', projectId: 'pJ', name: 'Готовый чат', lastMessage: null, status: 'ready' };

const taskWaiting = {
  id: 'tW', projectId: 'pJ', title: 'Задача ждёт человека', kind: 'task', status: 'inProgress',
  awaitingHumanSince: '2026-12-13T10:00:00Z', awaitingHumanReason: 'нужно решение',
};
const defectOpen = {
  id: 'dO', projectId: 'pJ', title: 'Открытый дефект', kind: 'defect', status: 'todo',
};
// Завершённая задача и дефект чужого проекта — в «Ждёт вас» не попадают
const taskDone = { id: 'tD', projectId: 'pJ', title: 'Готовая задача', kind: 'task', status: 'done' };

const featureOpen = {
  featureId: 'f1', title: 'Открытая фича', bucket: 'running', lastActivityAt: '2026-12-13T10:00:00Z',
  rail: [{ state: 'done' }, { state: 'done' }, { state: 'active' }],
};
const featureClosed = {
  featureId: 'f2', title: 'Закрытая фича', bucket: 'closed', lastActivityAt: '2026-12-14T10:00:00Z',
  rail: [{ state: 'done' }],
};

const NAV: OverviewNav = {
  openTask: t => { h.openTask.push(t); },
  openChat: s => { h.openChat.push(s); },
  openFeature: fid => { h.openFeature.push(fid); },
  openPanel: k => { h.openPanel.push(k); },
  openAllPanels: () => { h.openAll += 1; },
  openSection: s => { h.openSection.push(s); },
};

// Нажимаемые области: PressableArea (div role="button") и нативный <button>
// (кнопки «Все») — в порядке документа. Узлы — unknown: у fakeDom-узлов
// собственный тип (FNode), хелперы textNodes/reactProps принимают его как есть
interface Clickable {
  nodeType: number; nodeName: string;
  getAttribute(a: string): string | null;
  childNodes: unknown[];
}
const clickables = (root: Clickable): unknown[] => {
  const out: unknown[] = [];
  const walk = (n: Clickable) => {
    if (n.nodeType === 1 && (n.nodeName === 'BUTTON' || n.getAttribute('role') === 'button')) out.push(n);
    for (const c of n.childNodes as Clickable[]) walk(c);
  };
  walk(root);
  return out;
};

// Клик по обработчику через react-пропсы (приём WorkspacePage.mobileSections)
const click = (n: unknown) => {
  act(() => { (reactProps(n as never) as { onClick?: () => void })?.onClick?.(); });
};

// Текст узла (типы fakeDom — structural, в тесте узлы ходят как unknown)
const rowText = (n: unknown) => textNodes(n as never).join(' ');

// Разгрузка промиссов сторов после mount (паттерн spendLabelsRender.test.tsx)
const flush = () => act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); });

const mountBody = (nav?: OverviewNav) => mount(createElement(ProjectOverviewBody, { project: PROJECT, nav }));

const seedAll = () => {
  h.sessions = [chatWaiting, chatReady];
  h.tasks = [taskWaiting, defectOpen, taskDone];
  h.features = [featureOpen, featureClosed];
  h.git = {
    branches: [{ name: 'feat/j', current: true }],
    status: { staged: [{ path: 'a.ts' }], unstaged: [{ path: 'b.ts' }], untracked: [] },
    unpushed: [],
  };
};

beforeEach(() => {
  installFakeDom();
  h.openChat = []; h.openTask = []; h.openFeature = [];
  h.openPanel = []; h.openSection = []; h.openAll = 0;
  seedAll();
});
afterEach(() => { uninstallFakeDom(); });

// ── «Ждёт вас» из данных ───────────────────────────────────────────────────────

describe('J: тело «Обзор проекта» рендерит «Ждёт вас» из данных', () => {
  it('ожидающий чат, задача с ожиданием и дефект — карточка со счётчиком; тапы зовут хозяина', async () => {
    const { container } = mountBody(NAV);
    await flush();
    const text = textNodes(container).join(' ');
    // Счётчик: чат (1) + задача с ожиданием (1) + дефект (1); готовая задача и
    // чат без ожидания, закрытая фича — не попадают
    expect(text).toContain('Ждёт вас · 3');
    expect(text).toContain('Ждущий чат');
    expect(text).toContain('ждёт ответа');
    expect(text).toContain('Задача ждёт человека');
    expect(text).toContain('нужно решение');
    expect(text).toContain('Открытый дефект');
    expect(text).toContain('дефект');
    expect(text).not.toContain('Готовая задача');
    expect(text).not.toContain('Готовый чат');
    // Тап по ожидающему чату — выход хозяина именно этим чатом
    const chatRow = clickables(container).find(n => rowText(n).includes('Ждущий чат'));
    expect(chatRow, 'строка ожидающего чата не найдена').toBeTruthy();
    click(chatRow);
    expect(h.openChat).toEqual([chatWaiting]);
    // Тап по дефекту — выход хозяина именно дефектом
    const defectRow = clickables(container).find(n => rowText(n).includes('Открытый дефект'));
    expect(defectRow, 'строка дефекта не найдена').toBeTruthy();
    click(defectRow);
    expect(h.openTask).toEqual([defectOpen]);
    // Фичи: топ — открытые; ветка и незакоммиченные файлы
    expect(text).toContain('Фичи · 1');
    expect(text).toContain('Открытая фича');
    expect(text).toContain('Идёт');
    expect(text).not.toContain('Закрытая фича');
    expect(text).toContain('Ветка и состояние');
    expect(text).toContain('feat/j');
    expect(text).toContain('2 файла не закоммичено');
  });

  it('пустота — «Всё под контролем», карточки «Ждёт вас» нет', async () => {
    h.sessions = [chatReady];
    h.tasks = [taskDone];
    const { container } = mountBody(NAV);
    await flush();
    const text = textNodes(container).join(' ');
    expect(text).toContain('Всё под контролем');
    expect(text).not.toContain('Ждёт вас');
    expect(findNodeByAttr(container, 'data-testid', 'overview-all-clear')).toBeTruthy();
  });

  it('тап по фиче — страница фичи; «Все» — секция «Фичи» и каталог панелей', async () => {
    const { container } = mountBody(NAV);
    await flush();
    const featureRow = clickables(container).find(n => rowText(n).includes('Открытая фича'));
    expect(featureRow, 'строка фичи не найдена').toBeTruthy();
    click(featureRow);
    expect(h.openFeature).toEqual(['f1']);
    // «Все» две: у карточки фич (секция «Фичи») и у карточки панелей (каталог)
    const alls = clickables(container).filter(n => rowText(n).trim() === 'Все');
    expect(alls.length, 'кнопки «Все» не найдены').toBeGreaterThanOrEqual(2);
    click(alls[0]);
    expect(h.openSection).toEqual(['features']);
    click(alls[1]);
    expect(h.openAll).toBe(1);
    // Тап по строке ветки — панель «Изменения» в той же шторке
    const branchRow = clickables(container).find(n => rowText(n).includes('feat/j'));
    expect(branchRow, 'строка ветки не найдена').toBeTruthy();
    click(branchRow);
    expect(h.openPanel).toEqual(['changes']);
  });

  it('хост без колбэков (личный набор ключ не выдаёт) — тело не рисуется', () => {
    const { container } = mountBody(undefined);
    expect(textNodes(container).join(' ')).toBe('');
  });
});

// ── Н2 (хвост вердикта 1cf94d0d, фича b2655510): карточка «Панели проекта»
//    фильтруется матрицей возможностей проекта — не только подсистемами ────────
describe('Н2: «Панели проекта» обзора — по матрице возможностей проекта', () => {
  it('панель с выключенной возможностью не рендерится и не тапается; разрешённые — как прежде', async () => {
    // Проект без capabilities — вырожденная матрица «всё доступно»: строки
    // карточки на месте (у «Документов» гейта подсистемы нет вовсе — видимость
    // держится только на матрице), тап по «Файлы» зовёт openPanel
    const ok = mount(createElement(ProjectOverviewBody, { project: PROJECT, nav: NAV }));
    await flush();
    expect(textNodes(ok.container).join(' ')).toContain('Документы');
    const filesRow = clickables(ok.container).find(n => rowText(n).includes('Файлы'));
    expect(filesRow, 'строка «Файлы» не найдена').toBeTruthy();
    click(filesRow);
    expect(h.openPanel).toEqual(['files']);
    ok.root.unmount();
    // Матрица проекта-предмета (зеркало для тестов — childSubjectCapabilities):
    // serverContent=[Knowledge], Docs/Dossiers вне группы — панель «Документы»
    // не рендерится; тап-цели по ней нет — из обзора она не открывается.
    // Files в предмете есть — разрешённые строки живут как прежде
    h.openPanel = [];
    const off = mount(createElement(ProjectOverviewBody, {
      project: { ...PROJECT, capabilities: childSubjectCapabilities() }, nav: NAV,
    }));
    await flush();
    const offText = textNodes(off.container).join(' ');
    expect(offText, 'панель, выключенная матрицей, отрисована в обзоре').not.toContain('Документы');
    expect(offText).toContain('Файлы');
    expect(
      clickables(off.container).find(n => rowText(n).includes('Документы')),
      'тап-цель выключенной панели найдена — открылась бы из обзора',
    ).toBeUndefined();
    off.root.unmount();
  });
});