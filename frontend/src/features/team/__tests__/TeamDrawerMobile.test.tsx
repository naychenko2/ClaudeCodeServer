// Ч5 (фича b1bbcf43, шаг Ч5): кнопка «Команда» в нижнем ряду композера и мобильная
// шторка «Обсудить с командой». Окружение — node + linkedom, как в ComposerMobile.test:
// размеры читаются по inline-стилю, клики — el.click().
// Инварианты шага: двойной тап «Начать обсуждение» — один запуск (замок busyRef);
// в чате вне проекта кнопки в ряду нет; пустое поле — кнопка неактивна с подсказкой.
import { describe, expect, it, vi, afterEach } from 'vitest';
import type { Root } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import type { Persona } from '../../../types';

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
vi.stubGlobal('getComputedStyle', () => ({ overflowY: 'visible', lineHeight: '', font: '', paddingLeft: '0px', paddingRight: '0px', getPropertyValue: () => '' }));
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// PersonaAvatar тянет api и палитру агентов — в node-тесте заменяем заглушкой
vi.mock('../../personas/PersonaAvatar', () => ({
  PersonaAvatar: () => null,
}));

// react/react-dom грузятся ПОСЛЕ заглушек окружения — иначе event system захватывает
// не тот документ (так же устроен ComposerMobile.test)
const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');

const { TeamSheetMobile } = await import('../TeamDrawer');
const { ComposerBottomRow } = await import('../../../components/chat/ComposerActionRow');

// — хелперы —

const persona = (id: string, name: string, role?: string): Persona => ({
  id, ownerId: 'u1', name, handle: id, role,
});
const P1 = persona('p1', 'Вера', 'QA-тестер');
const P2 = persona('p2', 'Глеб', 'код-ревьюер');

const roots: Root[] = [];
async function render(el: ReturnType<typeof createElement>) {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(el);
  });
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const r of roots.splice(0)) {
    try { r.unmount(); } catch { /* размонтирование не должно ронять кейс */ }
  }
  // #root живёт В body — body целиком не стираем, только лишнее вокруг него
  // (порталы шторок unmount убирает сам)
  for (const child of Array.from(doc.body.children)) {
    if (child.id !== 'root') child.remove();
  }
});

const sheetProps = (over: Record<string, unknown> = {}) => ({
  open: true,
  candidates: [P1, P2],
  selectedIds: ['p1'] as string[],
  onToggle: () => {},
  text: 'обсудим план',
  onStart: () => {},
  onClose: () => {},
  ...over,
});

const rowProps = (over: Record<string, unknown> = {}) => ({
  onPlus: () => {},
  mode: 'default' as const,
  modeLocked: false,
  onMode: () => {},
  right: null,
  ...over,
});

describe('Ч5 · «Обсудить с командой» на телефоне', () => {
  it('двойной тап на синхронном onStart — один запуск (тапы в разных act())', async () => {
    // Боевой onStart синхронный (возвращает undefined): замок держится ДО подтверждения
    // отправки, а не один тик — второй тап в следующем act() блокируется busyRef
    // (linkedom стреляет по disabled-кнопке, поэтому барьер именно замок, не disabled)
    const onStart = vi.fn(() => {});
    await render(createElement(TeamSheetMobile, sheetProps({ onStart })));
    const btn = doc.querySelector('[data-testid="team-start"]') as HTMLButtonElement;
    expect(btn).toBeTruthy();
    expect(btn.disabled).toBe(false);
    await act(async () => { btn.click(); });
    await act(async () => { btn.click(); });
    expect(onStart).toHaveBeenCalledTimes(1);
  });

  it('отказ onStart (false) — замок снят, повтор возможен', async () => {
    // Отправка не ушла: шторка открыта, повтор должен быть возможен
    const onStart = vi.fn(async () => false);
    await render(createElement(TeamSheetMobile, sheetProps({ onStart })));
    const btn = doc.querySelector('[data-testid="team-start"]') as HTMLButtonElement;
    await act(async () => { btn.click(); });
    expect(onStart).toHaveBeenCalledTimes(1);
    await act(async () => { btn.click(); });
    expect(onStart).toHaveBeenCalledTimes(2);
  });

  it('в чате вне проекта кнопки нет; в проектном — одна', async () => {
    const outside = await render(createElement(ComposerBottomRow, rowProps()));
    expect(doc.querySelectorAll('[data-composer-row-team]').length).toBe(0);
    await act(async () => { outside.unmount(); });
    await render(createElement(ComposerBottomRow, rowProps({ team: { active: false, onClick: () => {} } })));
    expect(doc.querySelectorAll('[data-composer-row-team]').length).toBe(1);
  });

  it('выбор механики: discuss по умолчанию, доступность по скиллам, потолок по механике', async () => {
    const P6: Persona[] = ['Вера', 'Глеб', 'Марк', 'Майя', 'Полина', 'Тимур']
      .map((name, i) => persona(`p${i + 1}`, name));
    const row = (id: string) => doc.querySelector(`[data-team-row="${id}"]`) as HTMLButtonElement;

    // discuss выбран по умолчанию (mech=null)
    const root = await render(createElement(TeamSheetMobile, sheetProps({ candidates: P6 })));
    expect((doc.querySelector('[data-team-mech="discuss"]') as HTMLElement).getAttribute('aria-pressed')).toBe('true');

    // доступность механик: скилл установлен — панель активна, нет — консенсус задизейблен
    await act(async () => {
      root.render(createElement(TeamSheetMobile, sheetProps({
        candidates: P6, availableSkills: ['panel-of-experts', 'review-consilium'],
      })));
    });
    expect((doc.querySelector('[data-team-mech="panel"]') as HTMLButtonElement).disabled).toBe(false);
    expect((doc.querySelector('[data-team-mech="consensus"]') as HTMLButtonElement).disabled).toBe(true);

    // клик по чипу механики зовёт onPickMech
    const onPickMech = vi.fn();
    await act(async () => {
      root.render(createElement(TeamSheetMobile, sheetProps({
        candidates: P6, availableSkills: ['panel-of-experts'], onPickMech,
      })));
    });
    await act(async () => { (doc.querySelector('[data-team-mech="panel"]') as HTMLElement).click(); });
    expect(onPickMech).toHaveBeenCalledWith('panel');

    // потолок дискуссии — 2: при двух выбранных остальные строки задизейблены
    await act(async () => {
      root.render(createElement(TeamSheetMobile, sheetProps({
        candidates: P6, selectedIds: ['p1', 'p2'],
      })));
    });
    expect(row('p3').disabled).toBe(true);

    // потолок ревью — 5: при пяти выбранных шестая задизейблена, пятая активна
    await act(async () => {
      root.render(createElement(TeamSheetMobile, sheetProps({
        candidates: P6, selectedIds: ['p1', 'p2', 'p3', 'p4', 'p5'], mech: 'review',
      })));
    });
    expect(row('p5').disabled).toBe(false);
    expect(row('p6').disabled).toBe(true);

    // потолок командной реализации — 8: все шесть активны
    await act(async () => {
      root.render(createElement(TeamSheetMobile, sheetProps({
        candidates: P6, selectedIds: P6.map(p => p.id), mech: 'implementMode',
      })));
    });
    expect(row('p6').disabled).toBe(false);
  });

  it('пустое поле — «Начать обсуждение» неактивна с подсказкой', async () => {
    const root = await render(createElement(TeamSheetMobile, sheetProps({ text: '' })));
    const btn = doc.querySelector('[data-testid="team-start"]') as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(doc.body.textContent).toContain('Напишите сообщение');
    // с текстом и участником — кнопка активна
    await act(async () => {
      root.render(createElement(TeamSheetMobile, sheetProps({ text: 'обсудим план' })));
    });
    expect(btn.disabled).toBe(false);
  });
});