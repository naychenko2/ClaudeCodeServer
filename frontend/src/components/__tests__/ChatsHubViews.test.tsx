// Мобильный хаб «Чаты»: переключатель вида и группировки «По проектам»/«По фичам».
// Окружение — node + linkedom (как ChatPocket.test.tsx): нужны настоящие клики по
// сегментам и заголовкам фич.
//
// Проверяется:
//   • смена вида меняет группировку (список → группы проектов → группы фич);
//   • «По проектам»: проектные и внепроектные чаты, группы по названию, «Без проекта»
//     последней;
//   • «По фичам»: заголовок фичи и «Без фичи» в конце; тап по заголовку шлёт
//     cc-open-project-feature (App открывает страницу фичи), тап по чату — в чат;
//   • смена вида не дёргает список чатов (api.chats.list остаётся нетронутым).
//
// Мутации, которые обязаны краснить:
//  • не переключать ветку рендера по виду → «смена вида меняет группировку»;
//  • показать «Без проекта»/«Без фичи» не в конце → проверки порядка;
//  • звать api.chats.list в группировке → «список не перезапрашивается».

import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseHTML } from 'linkedom';

// Индекс фич — из стора (в этом тесте стор подменён: проверяем раскладку, а не загрузку)
const m = vi.hoisted(() => {
  const INDEX = {
    features: [{
      featureId: 'f1', title: 'Мобильный хаб', projectId: 'p1',
      bucket: 'running', state: 'running', kind: 'running',
      attention: null, rail: [], chips: [],
      stepsAccepted: 1, stepsTotal: 4, loops: 0,
      now0: null, lastActivityAt: null, summary: null,
      keySessionId: null, keyArchived: false, keyProjectId: 'p1', chatCount: 1,
      eta: null, ask: null,
    }, {
      // К2-доработка 2: фича с ключевым чатом, но БЕЗ чатов во входе хаба (список
      // приходит отфильтрованным). Хаб не передаёт keepKeyOnly — группы нет:
      // пустые заголовки под любым фильтром не должны появляться.
      featureId: 'f2', title: 'Фича без чатов', projectId: 'p1',
      bucket: 'running', state: 'running', kind: 'running',
      attention: null, rail: [], chips: [],
      stepsAccepted: 0, stepsTotal: 2, loops: 0,
      now0: null, lastActivityAt: null, summary: null,
      keySessionId: 'key-2', keyArchived: false, keyProjectId: 'p1', chatCount: 0,
      eta: null, ask: null,
    }],
    chats: { a: [{ featureId: 'f1', kind: 'executor', taskRole: 'step', stepRef: null, lane: null }] },
  };
  return { INDEX, listChats: vi.fn(async () => [] as unknown[]) };
});

vi.mock('../../lib/featuresIndex', () => ({
  useFeaturesIndex: () => m.INDEX,
  useFeaturesIndexReady: () => true,
}));
// api: сторожится только api.chats.list — смена вида не имеет права перезапрашивать
// чаты. Остальные адреса — безопасная заглушка (модули кита при импорте их не зовут).
vi.mock('../../lib/api', () => {
  const stub = (): unknown => new Proxy(function () { /* noop */ }, {
    get: (_t, p) => (p === 'then' ? undefined : stub()),
    apply: () => Promise.resolve([]),
  });
  return {
    api: new Proxy({ chats: { list: m.listChats } } as Record<string, unknown>, {
      get: (t, p) => (p in t ? t[p as string] : stub()),
    }),
  };
});

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(win, {
  matchMedia: (q: string) => ({
    matches: false,
    addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
  }),
  innerWidth: 360,
  innerHeight: 740,
});
(doc as unknown as { oninput?: unknown }).oninput = null;
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('CustomEvent', win.CustomEvent);
vi.stubGlobal('localStorage', {
  getItem: () => null, setItem: () => {}, removeItem: () => {}, clear: () => {},
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act, createElement, useState } = await import('react');
const { createRoot } = await import('react-dom/client');
const { ChatsHubViewSwitch, FeatureChatGroups, ProjectChatGroups } = await import('../ChatsHubViews');
type Session = import('../../types').Session;
type ChatsHubView = import('../hubTabsModel').ChatsHubView;

const chat = (id: string, name: string, over: Partial<Session> = {}): Session => ({
  id, name, mode: 'auto', status: 'finished', messageCount: 1,
  createdAt: '2026-12-01T10:00:00Z', updatedAt: '2026-12-01T10:00:00Z', origin: 'manual',
  ...over,
} as Session);

const CHATS: Session[] = [
  chat('a', 'Чат Альфы', { projectId: 'p1', projectName: 'Альфа' }),
  chat('b', 'Чат Беты', { projectId: 'p2', projectName: 'Бета' }),
  chat('d', 'Чат без проекта'),
];

const calls = { select: [] as string[] };

function Harness() {
  const [view, setView] = useState<ChatsHubView>('list');
  const renderChat = (c: Session) => createElement('button', {
    key: c.id, 'data-testid': `row-${c.id}`, onClick: () => { calls.select.push(c.id); },
  }, c.name);
  return createElement('div', null,
    createElement(ChatsHubViewSwitch, { value: view, onChange: setView }),
    view === 'list' ? createElement('div', { 'data-testid': 'flat' }, CHATS.map(c => renderChat(c))) :
    view === 'projects' ? createElement(ProjectChatGroups, { chats: CHATS, sortOrder: 'newest', renderChat }) :
    createElement(FeatureChatGroups, { chats: CHATS, sortOrder: 'newest', renderChat }),
  );
}

const mounted: { root: ReturnType<typeof createRoot>; host: HTMLElement }[] = [];

async function render() {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  mounted.push({ root, host });
  await act(async () => { root.render(createElement(Harness)); });
  await act(async () => { await Promise.resolve(); });
  return host as HTMLElement;
}

afterEach(() => {
  for (const { root, host } of mounted.splice(0, mounted.length)) {
    act(() => { root.unmount(); });
    host.remove();
  }
  calls.select = [];
  m.listChats.mockClear();
});

const text = () => doc.body.textContent ?? '';
const buttonByText = (label: string) =>
  Array.from(doc.querySelectorAll('button')).find(b => (b.textContent ?? '').trim() === label) as HTMLElement | undefined;

async function click(el: HTMLElement | null | undefined) {
  expect(el, 'элемента нет — проверка несерьёзна').toBeTruthy();
  await act(async () => { el!.click(); });
}

describe('переключатель вида мобильного хаба', () => {
  it('на 360 все три сегмента видны и подписаны', async () => {
    await render();
    for (const label of ['Список', 'По проектам', 'По фичам']) {
      expect(buttonByText(label), `сегмента «${label}» нет`).toBeTruthy();
    }
  });

  it('смена вида меняет группировку; список чатов при этом не перезапрашивается', async () => {
    const host = await render();
    // «Список» — плоский: заголовков проектов нет
    expect(text()).not.toContain('Альфа');
    expect(host.querySelector('[data-testid="row-a"]')).toBeTruthy();

    await click(buttonByText('По проектам'));
    expect(text(), 'проектная группа «Альфа» не появилась').toContain('Альфа');
    expect(text()).toContain('Бета');
    expect(text(), 'внепроектные не попали в «Без проекта»').toContain('Без проекта');

    await click(buttonByText('По фичам'));
    expect(text(), 'заголовок фичи не появился').toContain('Мобильный хаб');
    expect(text(), 'чаты без фичи не ушли в «Без фичи»').toContain('Без фичи');
    // Переключение видов не зовёт список чатов ни разу (список приходит сверху).
    expect(m.listChats).not.toHaveBeenCalled();
  });
});

describe('«По проектам»: группы по названию проекта', () => {
  it('порядок групп: Альфа → Бета → «Без проекта», чаты внутри своих групп', async () => {
    await render();
    await click(buttonByText('По проектам'));
    const t = text();
    expect(t.indexOf('Альфа')).toBeLessThan(t.indexOf('Бета'));
    expect(t.indexOf('Бета')).toBeLessThan(t.indexOf('Без проекта'));
    // Прокручиваемый порядок строк: чат Альфы раньше чата Беты, чат без проекта — последний
    const order = Array.from(doc.querySelectorAll('[data-testid^="row-"]')).map(n => n.getAttribute('data-testid'));
    expect(order).toEqual(['row-a', 'row-b', 'row-d']);
  });
});

describe('«По фичам»: заголовок фичи — переход к фиче, строка — в чат', () => {
  it('тап по заголовку шлёт cc-open-project-feature с проектом и фичей', async () => {
    await render();
    await click(buttonByText('По фичам'));
    const opened: Array<{ projectId: string; featureId: string }> = [];
    const onOpen = (e: Event) => opened.push((e as CustomEvent).detail);
    win.addEventListener('cc-open-project-feature', onOpen);
    try {
      await click(doc.querySelector('[data-testid="feature-group-body"]'));
    } finally {
      win.removeEventListener('cc-open-project-feature', onOpen);
    }
    expect(opened).toEqual([{ projectId: 'p1', featureId: 'f1' }]);
  });

  it('тап по чату под фичей открывает чат; «Без фичи» — в конце', async () => {
    await render();
    await click(buttonByText('По фичам'));
    const t = text();
    expect(t.indexOf('Мобильный хаб')).toBeLessThan(t.indexOf('Без фичи'));
    await click(doc.querySelector('[data-testid="row-a"]'));
    expect(calls.select).toEqual(['a']);
  });

  it('фича с keySessionId без чатов во входе — группы нет (хаб не зовёт keepKeyOnly)', async () => {
    await render();
    await click(buttonByText('По фичам'));
    // Пустая группа К2 — только опция SessionList; хаб получает отфильтрованный
    // список и рисует заголовок на каждую группу: f2 здесь не должен появиться.
    // Мутация (в отчёте): снять keepKeyOnly-гейт в groupByFeatures → группа f2
    // рисуется и этот тест краснеет.
    expect(doc.querySelector('[data-testid="hub-feature-group-f2"]'), 'пустая группа К2 появилась в хабе').toBeNull();
    expect(text()).not.toContain('Фича без чатов');
    // Обычная фича при этом рисуется как прежде
    expect(doc.querySelector('[data-testid="hub-feature-group-f1"]')).toBeTruthy();
  });

  it('сворачивание группы фичи скрывает её чаты, заголовок остаётся', async () => {
    await render();
    await click(buttonByText('По фичам'));
    expect(doc.querySelector('[data-testid="row-a"]')).toBeTruthy();
    await click(doc.querySelector('[data-testid="feature-group-chevron"]'));
    expect(doc.querySelector('[data-testid="row-a"]'), 'строка не скрылась').toBeNull();
    expect(text()).toContain('Мобильный хаб');
  });
});
