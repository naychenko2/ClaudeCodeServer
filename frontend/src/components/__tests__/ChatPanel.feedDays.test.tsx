// Ш2 · лента: контейнер ленты несёт data-testid="chat-feed" (ровно один), а прошлые
// дни разделяются plain-подписью «Вчера» (находка 1.6 п.1). Разделитель строит
// ChatPanel через lib/feedDays по календарному дню: два сообщения одного дня — один
// разделитель; сегодняшний день — без разделителя вовсе.
//
// Окружение — node + linkedom, harness тот же, что у ChatPanel.childEmpty.test.tsx:
// тяжёлые соседи ChatPanel подменены стендами, api — заглушка, useSession отдаёт
// готовую ленту из itemsRef.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseHTML } from 'linkedom';

vi.hoisted(() => {
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true, writable: true,
    value: { language: 'ru-RU', onLine: true, userAgent: 'node' },
  });
});

const { window: win, document: doc } = parseHTML('<!doctype html><html><body></body></html>');
const nodeSetTimeout = globalThis.setTimeout.bind(globalThis);
const nodeClearTimeout = globalThis.clearTimeout.bind(globalThis);
Object.assign(win, {
  innerWidth: 1280,
  matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }),
  setTimeout: (fn: () => void, ms?: number) => nodeSetTimeout(fn, ms),
  clearTimeout: (id: number) => { nodeClearTimeout(id); },
  requestAnimationFrame: (cb: (t: number) => void) => { cb(0); return 1; },
  cancelAnimationFrame: () => {},
  getSelection: () => null,
});
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
vi.stubGlobal('requestAnimationFrame', (cb: (t: number) => void) => { cb(0); return 1; });
vi.stubGlobal('cancelAnimationFrame', () => {});
const lsStore: Record<string, string> = {};
vi.stubGlobal('localStorage', { getItem: (k: string) => lsStore[k] ?? null, setItem: (k: string, v: string) => { lsStore[k] = v; }, removeItem: (k: string) => { delete lsStore[k]; } });
vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Лента, которую показывает ChatPanel: подменяем items на выходе useSession —
// тест строит конкретную ленту (образец К9g в ChatPanel.childEmpty.test.tsx)
const itemsRef = vi.hoisted(() => ({ v: [] as any[] }));

vi.mock('../../lib/defaultPersona', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/defaultPersona')>();
  return { ...orig, useMe: () => ({ userId: 'u1', isChild: false }) as never };
});

vi.mock('../../lib/signalr', () => {
  const sub = () => () => {};
  const act2 = () => Promise.resolve();
  return {
    __esModule: true,
    onMessage: sub, onReconnected: sub, onFilesChanged: sub, onPreviewMessage: sub,
    onLocalModelMessage: sub, onGitStatusChanged: sub, onAgentHubMessage: sub,
    joinProject: act2, leaveProject: act2, joinSession: act2, leaveSession: act2,
    joinUser: act2, leaveUser: act2, sendMessage: act2, respondPermission: act2,
    interruptSession: act2, compactSession: act2, answerQuestion: act2, respondPlan: act2,
    respondTeamPlan: act2, respondTeamEscalation: act2, setMode: act2, resetConnection: act2,
    joinPreviewLog: act2, leavePreviewLog: act2,
  };
});

vi.mock('../../lib/api', () => {
  const deep = (val: any): any => {
    const fn: any = () => Promise.resolve(val ?? null);
    return new Proxy(fn, {
      get: (_t, prop) => {
        if (prop === 'then' || prop === Symbol.toPrimitive || prop === Symbol.iterator) return undefined;
        if (prop === 'catch' || prop === 'finally') return () => Promise.resolve(val ?? null);
        return deep(val);
      },
      apply: () => Promise.resolve(val ?? null),
    });
  };
  const overrides: Record<string, Record<string, (...a: unknown[]) => any>> = {
    tasks: { featuresIndex: () => Promise.resolve({ features: [], chats: {} }), getFeature: () => Promise.resolve(null), listAll: () => Promise.resolve([]) },
    chats: { get: () => Promise.resolve(null) },
    sessions: { list: () => Promise.resolve([]) },
    projects: { list: () => Promise.resolve([]) },
    personas: { list: () => Promise.resolve([]) },
    files: { list: () => Promise.resolve([]) },
  };
  const ns = (group: string, ov: Record<string, (...a: unknown[]) => any>): any => new Proxy({}, {
    get: (_t, prop) => {
      if (prop === 'then' || prop === Symbol.toPrimitive) return undefined;
      const impl = ov[String(prop)] ?? (() => Promise.resolve(null));
      return (...a: unknown[]) => impl(...a);
    },
  });
  const api: any = new Proxy({}, {
    get: (_t, group) => {
      if (group === 'then' || group === Symbol.toPrimitive) return undefined;
      return ns(String(group), overrides[String(group)] ?? {});
    },
  });
  return { api, setGitSessionContext: () => {} };
});

vi.mock('../../hooks/useSession', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../hooks/useSession')>();
  const real = orig.useSession;
  return { ...orig, useSession: (...a: Parameters<typeof real>) => ({ ...real(...a), items: itemsRef.v }) };
});

vi.mock('../../lib/personas', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/personas')>();
  return {
    ...orig,
    usePersonasVersion: () => 0, getPersonaById: () => null,
    getPersonasSnapshot: () => [], ensurePersonasLoaded: () => Promise.resolve(), personaLabel: () => '',
  };
});
vi.mock('../../lib/git', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/git')>();
  return {
    ...orig,
    useGitState: () => ({ status: null, unpushed: [], changedBy: new Map() }),
    ensureGit: () => Promise.resolve(),
    loadUnpushedLog: () => Promise.resolve([]), setActiveSessionForChangedBy: () => {},
  };
});
vi.mock('../../lib/subsystems', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/subsystems')>();
  return { ...orig, SUBSYSTEMS: {}, useSubsystem: () => ({ id: 'x', enabled: false }) };
});
vi.mock('../../lib/subsystems/registry', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/subsystems/registry')>();
  return { ...orig, useSlot: () => [], useSlotItem: () => null };
});
vi.mock('../../lib/projectCapabilities', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/projectCapabilities')>();
  return { ...orig, useProjectFeature: () => false, isLocalProject: () => false, featureReason: () => null };
});
vi.mock('../../lib/offline', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/offline')>();
  return { ...orig, isOnline: () => true, subscribeOnline: () => () => {} };
});
// Взрослая шапка — стенд: её хуки (git, стоимость, шапка-оверлеи) здесь не проверяются
vi.mock('../chat/ChatHeaderBar', async () => {
  const React = await import('react');
  return { ChatHeaderBar: () => React.createElement('div', { 'data-testid': 'chat-header-bar-stub' }) };
});

// Импорт после глобалов и моков: граф ChatPanel не должен читать DOM/сторы до подстановки
const { ChatPanel } = await import('../ChatPanel');
const { ListDateDivider } = await import('../ListDateDivider');

const chatSession = { id: 's1', name: 'Лента', projectId: null, mode: 'default', createdAt: '', updatedAt: '' } as never;

// Дни — локальной календарной арифметикой (тот же приём, что feedDays.test.ts):
// сдвиг на 24 ч в TZ с переходом на летнее время попал бы не в тот день
function atDay(offsetDays: number, h: number): number {
  const d = new Date();
  d.setDate(d.getDate() - offsetDays);
  d.setHours(h, 0, 0, 0);
  return d.getTime();
}

let liveRoot: { unmount: () => void } | null = null;

async function renderChatPanel() {
  const host = doc.createElement('div');
  host.id = 'root';
  doc.body.appendChild(host);
  const root = createRoot(host);
  liveRoot = root;
  await act(async () => {
    root.render(createElement(ChatPanel, {
      session: chatSession,
      attachedFiles: [],
      onAttachedFilesChange: () => {},
    }));
  });
  await act(async () => { await new Promise(r => setTimeout(r, 60)); });
  return root;
}

const feedEl = () => doc.querySelector('[data-testid="chat-feed"]');

describe('Ш2: контейнер ленты и разделители дней', () => {
  beforeEach(() => {
    liveRoot?.unmount();
    liveRoot = null;
    for (const el of Array.from(doc.querySelectorAll('#root'))) el.remove();
    itemsRef.v = [];
  });

  it('chat-feed найден ровно один', async () => {
    itemsRef.v = [
      { kind: 'user_message', text: 'Посмотри корень', ts: atDay(0, 9) },
      { kind: 'text', text: 'Смотрю.', model: 'claude', ts: atDay(0, 9) },
    ];
    await renderChatPanel();
    const feeds = Array.from(doc.querySelectorAll('[data-testid="chat-feed"]'));
    expect(feeds.length, 'контейнера ленты нет или их больше одного').toBe(1);
  });

  it('два календарных дня — ровно один разделитель «Вчера», на первом элементе прошлого дня', async () => {
    // Тексты реплик нарочно без слова «Вчера»: иначе счёт входждений считал бы и их
    itemsRef.v = [
      { kind: 'user_message', text: 'Вопрос позавчера не был', ts: atDay(1, 14) },
      { kind: 'text', text: 'Ответ из прошлого дня.', model: 'claude', ts: atDay(1, 14) },
      { kind: 'user_message', text: 'Вопрос сегодня', ts: atDay(0, 10) },
    ];
    await renderChatPanel();
    const feed = feedEl();
    expect(feed, 'ленты нет — проверка несерьёзна').not.toBeNull();
    const text = feed!.textContent ?? '';
    const marks = text.match(/Вчера/g) ?? [];
    expect(marks.length, `разделителей «Вчера» не ровно один: ${marks.length}`).toBe(1);
    // Разделитель стоит ПЕРЕД первыми элементами прошлого дня: порядок текстов ленты
    expect(text.indexOf('Вчера'), 'разделитель не перед первыми элементами прошлого дня')
      .toBeLessThan(text.indexOf('Вопрос позавчера не был'));
  });

  it('сегодняшний день — без разделителя', async () => {
    itemsRef.v = [
      { kind: 'user_message', text: 'Только сегодняшний', ts: atDay(0, 10) },
    ];
    await renderChatPanel();
    const feed = feedEl();
    expect(feed, 'ленты нет').not.toBeNull();
    expect((feed!.textContent ?? ''), 'сегодняшнему дню поставлен разделитель').not.toContain('Сегодня');
  });
});

// R-Ш2 1: окно рендера (WINDOW_FIRST=50) отрезало сам узел начала дня — в стартовом
// виде ленты с чужими днями подписи не было вовсе. Теперь границу считает
// feedVisibleDayDividers по видимому срезу: «Вчера» стоит на первом ВИДИМОМ элементе
// дня, а расширение окна пересчитывает карту и не дублирует границу.
describe('R-Ш2: разделитель в окне рендера', () => {
  // 60 реплик вчера + 20 сегодня = 80 узлов (каждый user_message — свой узел);
  // окно по умолчанию скрывает первые 30 — начало вчера остаётся за окном,
  // в окне только хвост вчерашнего дня. Тексты без слова «Вчера»: иначе
  // счёт входждений считал бы и их (приём верхнего кейса)
  const longFeed = () => {
    const items: any[] = [];
    for (let k = 0; k < 60; k++) items.push({ kind: 'user_message', text: `Вопрос A${String(k).padStart(2, '0')}`, ts: atDay(1, 9) });
    for (let k = 0; k < 20; k++) items.push({ kind: 'user_message', text: `Вопрос B${String(k).padStart(2, '0')}`, ts: atDay(0, 9) });
    return items;
  };

  const marksIn = (text: string) => (text.match(/Вчера/g) ?? []).length;

  // Соседний кейс мог оставить живой root (unmount вне act в linkedom не гарантирован):
  // рендерим в уникальный host и читаем только его ленту, не весь документ
  let hostSeq = 0;
  const renderInUniqueHost = async () => {
    const host = doc.createElement('div');
    host.id = `root-${(hostSeq += 1)}`;
    doc.body.appendChild(host);
    const root = createRoot(host);
    liveRoot = root;
    await act(async () => {
      root.render(createElement(ChatPanel, {
        session: chatSession,
        attachedFiles: [],
        onAttachedFilesChange: () => {},
      }));
    });
    await act(async () => { await new Promise(r => setTimeout(r, 60)); });
    const feed = host.querySelector('[data-testid="chat-feed"]');
    expect(feed, 'ленты нет — проверка несерьёзна').toBeTruthy();
    return feed as Element;
  };
  const yesterdaySpanIn = (root: Element) =>
    Array.from(root.querySelectorAll('span')).find(s => (s.textContent ?? '').trim() === 'Вчера');

  async function clickShowEarlier(feed: Element) {
    const btn = Array.from(feed.querySelectorAll('button'))
      .find(b => (b.textContent ?? '').includes('Показать предыдущие'));
    expect(btn, 'кнопки «Показать предыдущие» нет — окна не было').toBeTruthy();
    await act(async () => { (btn as HTMLElement).click(); });
  }

  it('окно отрезает начало дня: «Вчера» ровно один, на первом видимом элементе дня', async () => {
    itemsRef.v = longFeed();
    const feed = await renderInUniqueHost();
    const text = feed.textContent ?? '';
    expect(marksIn(text), `разделителей «Вчера» в окне не ровно один: ${marksIn(text)}`).toBe(1);
    // Окно: первые 30 узлов скрыты — ранний хвост вчерашнего дня в DOM отсутствует
    expect(text, 'скрытый окном элемент всё же отрендерен').not.toContain('Вопрос A29');
    // …а плашка стоит перед первым видимым элементом вчерашнего дня (узел 30)
    expect(text.indexOf('Вчера'), 'разделитель не перед первым видимым элементом дня')
      .toBeLessThan(text.indexOf('Вопрос A30'));
    // today's elements are not labeled
    expect(text.indexOf('Вчера'), 'разделитель уехал за сегодняшние элементы')
      .toBeLessThan(text.indexOf('Вопрос B00'));
  });

  it('расширение окна не дублирует разделитель и не меняет порядок реплик', async () => {
    itemsRef.v = longFeed();
    const feed = await renderInUniqueHost();
    await clickShowEarlier(feed);
    const text = feed.textContent ?? '';
    expect(marksIn(text), `после подгрузки разделителей «Вчера» не ровно один: ${marksIn(text)}`).toBe(1);
    // Все 80 реплик на месте и в порядке ленты: плашка — перед первым элементом дня
    const order = ['Вопрос A00', 'Вопрос A29', 'Вопрос A30', 'Вопрос A59', 'Вопрос B00', 'Вопрос B19'];
    let prev = text.indexOf('Вчера');
    expect(prev, 'после подгрузки разделителя нет вовсе').toBeGreaterThanOrEqual(0);
    for (const t of order) {
      const at = text.indexOf(t);
      expect(at, `реплики ${t} нет в ленте`).toBeGreaterThanOrEqual(0);
      expect(at, `порядок нарушен: ${t} идёт раньше предыдущей`).toBeGreaterThan(prev);
      prev = at;
    }
  });

  it('разделитель ленты не липкий: над чужим днём он не висит (R-Ш2 2)', async () => {
    // Тот же срез окна: плашка «Вчера» ищется по её тексту, стиль — у её корневого div
    itemsRef.v = longFeed();
    const feed = await renderInUniqueHost();
    const span = yesterdaySpanIn(feed);
    expect(span, 'плашки «Вчера» в окне нет — проверка несерьёзна').toBeTruthy();
    const style = (span!.parentElement as Element).getAttribute('style') ?? '';
    expect(style, 'у разделителя ленты есть липкость').not.toContain('sticky');
    expect(style, 'у разделителя ленты нет явного position:static (применённый вариант)').toContain('position:static');
  });
});

// R-Ш2 2: липкость остаётся там, где она была: в списках чатов (plain) — со своей
// групповой обёрткой; для ленты — plainStatic без позиции вовсе.
describe('R-Ш2: варианты ListDateDivider', () => {
  it('plain (списки чатов) — липкий, как был', () => {
    const html = renderToStaticMarkup(createElement(ListDateDivider, { title: 'Вчера', plain: true }));
    expect(html, 'plain-разделитель потерял липкость').toContain('position:sticky');
  });

  it('plainStatic (лента) — та же типографика, без липкости', () => {
    const html = renderToStaticMarkup(createElement(ListDateDivider, { title: 'Вчера', plainStatic: true }));
    expect(html, 'plainStatic получил липкость').not.toContain('sticky');
    expect(html, 'plainStatic потерял разрядку прописной подписи').toContain('text-transform:uppercase');
  });
});
