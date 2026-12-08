// Х2 (фича b1bbcf43, stepRef Х2): мобильная шторка действий проекта
// (screens-hub.md, строки projects/pmenu). «⋮» — цель 40; шторка в половину с
// заголовком-именем; шесть пунктов у владельца в сфере, последний — красным
// «Удалить проект» → диалог. Гонки: двойной тап «Удалить» — один запрос
// (кнопка заперта на время действия); ошибка удаления — тост, диалог остаётся;
// после успеха шторка и диалог закрыты, строка убрана из списка.
// Окружение — node + linkedom, как в MobileSheet.test.tsx: размеры читаются по
// inline-стилю, клики — el.click() и dispatchEvent.
import { describe, expect, it, vi, afterEach } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import type { Project } from '../../../types';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(win, {
  matchMedia: () => ({
    matches: false, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
  }),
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

// Мобильная ветка меню (useIsMobile) и мобильный Modal (useMediaQuery → шторка
// диалога со своим слоем Esc): обе ширины — узкие
vi.mock('../../../lib/breakpoints', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/breakpoints')>();
  return { ...orig, useIsMobile: () => true };
});
vi.mock('../../../hooks/useMediaQuery', () => ({ useMediaQuery: () => true }));

const apiDelete = vi.hoisted(() => vi.fn());
vi.mock('../../../lib/api', () => ({
  api: { projects: { delete: apiDelete, members: { leave: vi.fn() } } },
}));
vi.mock('../../../lib/defaultPersona', () => ({ useMe: () => ({ userId: 'u-me' }) }));
// Сферы включены: у владельца в сфере шесть пунктов
vi.mock('../../../lib/featureFlags', () => ({ FLAGS: { spheres: 'spheres' }, useFeature: () => true }));
vi.mock('../../../lib/pinnedProjects', () => ({ isPinned: () => false, togglePin: vi.fn(), usePinnedIds: () => [] }));
vi.mock('../../../api/chats', () => ({ archiveRuleApi: { runNowForProject: vi.fn() } }));
vi.mock('../../../lib/toast', () => ({ showToast: vi.fn() }));
// Кэш списка проектов: invalidateProjectsCache дёргает load() с мок-абсентным api
vi.mock('../useAllProjects', () => ({ invalidateProjectsCache: vi.fn() }));

const { ProjectActionsMenu } = await import('../ProjectActionsMenu');
const { ProjectCard } = await import('../ProjectCard');
const { showToast } = await import('../../../lib/toast');

// Порталы шторки и диалога живут в doc.body — ищем по документу
const sheets = () => Array.from(doc.querySelectorAll('.cc-sheet-card')) as HTMLElement[];
const sheetRows = () => Array.from(doc.querySelectorAll('[role="menuitem"]')) as HTMLElement[];
const styleOf = (el: Element | null): string => (el ? el.getAttribute('style') ?? '' : '');
const num = (style: string, prop: string): number =>
  Number(style.match(new RegExp(`(?:^|[^-])${prop}:\\s*([\\d.]+)px`))?.[1] ?? 0);

// Ключевое событие: keydown c key=Escape, пригодное для handler'а шторки
const escEvent = () => {
  const e = new win.Event('keydown', { bubbles: true, cancelable: true });
  (e as unknown as { key: string }).key = 'Escape';
  return e;
};

const project = {
  id: 'p1', name: 'Алиса', rootPath: '/r/alisa', updatedAt: '2026-12-01T00:00:00Z',
  ownerId: 'u-me', groupId: 'g1',
} as Project;

const roots: { unmount: () => void }[] = [];

async function renderMenu(extra: Record<string, unknown> = {}) {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  const handlers = {
    onOpen: vi.fn(), onMove: vi.fn(), onEdit: vi.fn(), onDelete: vi.fn(),
    onRemoveFromSphere: vi.fn(), onDeleted: vi.fn(),
  };
  await act(async () => {
    root.render(createElement(ProjectActionsMenu, { project, ...handlers, ...extra }));
  });
  roots.push({ unmount: () => root.unmount() });
  return handlers;
}

// Открыть шторку «⋮»
async function openSheet() {
  const trigger = doc.querySelector('button') as HTMLElement;
  await act(async () => { trigger.click(); });
}

// Смонтировать строку проекта (каркас Г, строка 72)
async function renderCard() {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  await act(async () => {
    root.render(createElement(ProjectCard, {
      project, index: 0, online: true,
      onOpen: vi.fn(), onMove: vi.fn(), onEdit: vi.fn(), onDelete: vi.fn(),
    }));
  });
  roots.push({ unmount: () => root.unmount() });
  return host;
}

// Кнопка подтверждения «Удалить проект» в диалоге: последняя кнопка с таким текстом
// (строка шторки с тем же текстом — role=menuitem, она раньше в DOM)
function confirmButton(): HTMLElement {
  const btns = Array.from(doc.querySelectorAll('button'))
    .filter(b => b.textContent?.trim() === 'Удалить проект') as HTMLElement[];
  return btns[btns.length - 1];
}

afterEach(() => {
  for (const r of roots.splice(0)) {
    try { r.unmount(); } catch { /* размонтирование не должно ронять кейс */ }
  }
  vi.clearAllMocks();
});

describe('ProjectActionsSheet: состав шторки (c3)', () => {
  it('«⋮» — цель 40×40 (мобильная ветка, не 28)', async () => {
    await renderMenu();
    const trigger = doc.querySelector('button') as HTMLElement;
    expect(num(styleOf(trigger), 'width'), `триггер: style="${styleOf(trigger)}"`).toBeGreaterThanOrEqual(40);
    expect(num(styleOf(trigger), 'height')).toBeGreaterThanOrEqual(40);
  });

  it('шторка с заголовком-именем; у владельца в сфере 6 пунктов, последний — «Удалить проект»', async () => {
    await renderMenu();
    await openSheet();
    const sheet = sheets()[0];
    expect(sheet, 'шторка не открылась').toBeTruthy();
    // Заголовок-имя проекта
    expect(sheet.textContent).toContain('Алиса');
    const labels = sheetRows().map(r => r.textContent?.trim());
    expect(labels).toEqual(['Открыть', 'Настройки', 'Сменить сферу', 'Убрать из сферы', 'В архив', 'Удалить проект']);
    // Опасное действие — последнее и красным
    const last = sheetRows()[sheetRows().length - 1];
    expect(styleOf(last)).toContain('danger');
  });

  it('Esc сначала закрывает диалог, потом шторку (стек слоёв)', async () => {
    await renderMenu();
    await openSheet();
    expect(sheets()).toHaveLength(1);
    // «Удалить проект» → диалог поверх шторки (шторка под ним остаётся открытой)
    await act(async () => { sheetRows()[5].click(); });
    expect(sheets(), 'диалог не открылся поверх шторки').toHaveLength(2);
    // Первый Esc — диалог
    await act(async () => { doc.dispatchEvent(escEvent()); });
    expect(sheets(), 'первый Esc снял не диалог').toHaveLength(1);
    expect(doc.body.textContent).not.toContain('Удалить проект?');
    // Второй Esc — шторка
    await act(async () => { doc.dispatchEvent(escEvent()); });
    expect(sheets(), 'второй Esc не снял шторку').toHaveLength(0);
  });
});

describe('ProjectCard: строка 72 (каркас Г, screens-hub.md «projects»)', () => {
  it('строка minHeight 72, «⋮» — отдельная цель 40×40 справа', async () => {
    const host = await renderCard();
    const row = host.firstElementChild as HTMLElement;
    expect(styleOf(row), `строка: style="${styleOf(row)}"`).toContain('min-height:72px');
    const trigger = host.querySelector('button') as HTMLElement;
    expect(trigger, 'кнопка «⋮» не найдена').toBeTruthy();
    expect(num(styleOf(trigger), 'width'), `триггер: style="${styleOf(trigger)}"`).toBeGreaterThanOrEqual(40);
    expect(num(styleOf(trigger), 'height')).toBeGreaterThanOrEqual(40);
  });
});

describe('ProjectActionsSheet: гонки удаления (c1)', () => {
  it('двойной тап Удалить — один вызов (кнопка заперта на время действия)', async () => {
    // Запрос в полёте: промис не резолвится до конца кейса
    let releaseDelete: () => void = () => {};
    apiDelete.mockImplementation(() => new Promise<void>(res => { releaseDelete = res; }));
    const handlers = await renderMenu();
    await openSheet();
    await act(async () => { sheetRows()[5].click(); });
    const btn = confirmButton();
    expect(btn, 'кнопка подтверждения не найдена').toBeTruthy();
    // Два тапа подряд — запрос один
    await act(async () => { btn.click(); btn.click(); });
    expect(apiDelete, 'двойной тап дал два запроса').toHaveBeenCalledTimes(1);
    expect(apiDelete).toHaveBeenCalledWith('p1');
    // Успех: диалог и шторка закрыты, строка убрана из списка
    await act(async () => { releaseDelete(); });
    expect(sheets(), 'после успеха шторка/диалог не закрылись').toHaveLength(0);
    expect(handlers.onDeleted).toHaveBeenCalledWith(project);
  });

  it('ошибка удаления — тост-ошибка, диалог остаётся, без необработанного rejection', async () => {
    apiDelete.mockRejectedValue(new Error('сервер отказал'));
    const handlers = await renderMenu();
    await openSheet();
    await act(async () => { sheetRows()[5].click(); });
    await act(async () => { confirmButton().click(); });
    expect(showToast, 'ошибка не показана тостом').toHaveBeenCalledWith(
      'Не удалось удалить проект', 'сервер отказал', 'error',
    );
    // Диалог и шторка остались открыты, список не тронут
    expect(sheets(), 'после ошибки диалог/шторка закрылись').toHaveLength(2);
    expect(handlers.onDeleted).not.toHaveBeenCalled();
  });
});
