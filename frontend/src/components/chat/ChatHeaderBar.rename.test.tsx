// Ф3-д: диалог переименования ключевого чата в шапке — отказ видим, ПОКА диалог открыт;
// новый диалог чист.
//   • r1 · 409 → «Отмена» → открыть снова: [data-testid="chat-rename-error"] отсутствует —
//     старый отказ принадлежал закрытому диалогу;
//   • r2 · поздний ответ после A→B→A: ответ оставленного заказа не льётся на новый диалог
//     (пара та же — различает только поколение диалога);
//   • r3 · повтор в том же диалоге: после отказа человек правит и подтверждает снова —
//     старый текст снят, новый запрос ушёл (диалог живёт до ответа — Ф3 не сломан).
//
// Окружение — node + fakeDom (тот же harness, что ChatHeaderBar.turnStatus.test.tsx):
// диалог открывается пунктом «⋯», кнопки — через reactProps (тот же путь, что FeaturePage.test.ts).
// Мутации (проверяются в копии дерева scripts/mutation-copy.sh, в рабочем дереве не остаются):
//  • «не чистить отказ при открытии» — убрать setRenameError(null) из openRenameDialog → r1 красный;
//  • «не вести поколение диалога» — убрать проверку `seq !== renameSeqRef.current` в saveRename → r2 красный;
//  • «не снимать старый текст при повторе» — убрать setRenameError(null) в saveRename → r3 красный.

import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Команда переименования фичи — контролируемая (её поздний ответ — предмет проверки);
// остальной api — глубокая заглушка (сети в тесте нет), как в тестах ChatPanel
const h = vi.hoisted(() => ({
  calls: [] as { fid: string; body: unknown }[],
  impl: null as null | ((fid: string, body: unknown) => Promise<unknown>),
}));
vi.mock('../../lib/api', () => {
  const deep = (): any => {
    const fn: any = () => Promise.resolve(null);
    return new Proxy(fn, {
      get: (_t, prop) => {
        if (prop === 'then' || prop === Symbol.toPrimitive || prop === Symbol.iterator) return undefined;
        if (prop === 'catch' || prop === 'finally') return () => Promise.resolve(null);
        return deep();
      },
      apply: () => Promise.resolve(null),
    });
  };
  const ns = (): any => new Proxy({}, {
    get: (_t, _prop) => {
      const impl = deep();
      return (..._a: unknown[]) => impl(..._a);
    },
  });
  const renameFn = (fid: string, body: unknown) => {
    h.calls.push({ fid, body });
    return (h.impl ?? (async () => ({})))(fid, body);
  };
  const api: any = new Proxy({}, {
    get: (_t, group) => {
      if (group === 'then' || group === Symbol.toPrimitive) return undefined;
      if (group === 'tasks') {
        return new Proxy({}, {
          get: (_t2, prop) => (prop === 'renameFeatureTitle' ? renameFn : ns()[String(prop)]),
        });
      }
      return ns();
    },
  });
  return { api, setGitSessionContext: () => {} };
});
// Стор аккаунта провайдера — не предмет теста, а его useSyncExternalStore не отдаёт
// server snapshot (нужен для рендера). Мок — пустой ответ (тот же, что ChatHeaderBar.test.ts)
vi.mock('../../lib/accountUsage', () => ({
  useAccountUsage: () => null,
  accountSnapshotsFor: () => [],
}));
// Живые подписки (локальная модель и пр.) в node не поднимаем: хуки только подписываются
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
// Офлайн-слой (readStoredUserId для owner-гейта, request для живых хуков) — без хранилища
vi.mock('../../lib/offline', () => ({
  __esModule: true,
  request: () => Promise.resolve(null),
  readStoredToken: () => 'tok',
  cachedToken: () => 'tok',
  invalidateTokenCache: () => {},
  onPassiveEvict: () => () => {},
  parseFileContentCacheKey: () => null,
  readStoredUserId: () => 'u1',
}));

// Хуки данных шторки — подменные: живой опрос в тесте вернул бы пустой список,
// а предмет здесь — диалог шапки, не загрузка списка чатов
vi.mock('../../features/home/useHomeSummary', () => ({ useHomeSummary: () => ({ data: null, failed: false }) }));
vi.mock('../../features/projects/useAllProjects', () => ({ useAllProjects: () => [], onProjectIconBackfilled: () => () => {} }));
// Стор активности чатов — подменный: триггер только подписывается на него, а живой
// стор поднял бы фоновый поллинг (интервал) в тестовой среде
vi.mock('../../lib/projectActivity', () => ({
  STATUS_COLOR: {}, STATUS_PULSE: {}, foldChatActivity: () => undefined, useChatActivity: () => new Map(), useRootChatActivity: () => new Map(),
}));

import { installFakeDom, findNodeByAttr, mount, reactProps, textNodes, uninstallFakeDom } from './__tests__/fakeDom';
import { ChatHeaderBar } from './ChatHeaderBar';
import type { Session } from '../../types';

const keyChat = {
  id: 'c-key', mode: 'default', status: 'active', messageCount: 0,
  createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
} as Session;
// Другой чат того же экрана: сессия меняется при смене вкладки (A→B→A), шапка не перемонтируется
const otherChat = { ...keyChat, id: 'c-other' } as Session;

// Ключевой чат фичи: titleFeature — то же, что передаёт FeatureChatCard (заголовок-имя фичи)
const titleFeature = {
  name: 'Имя фичи', featureId: 'f1', projectId: 'p1',
  ariaLabel: 'Фича «Имя фичи» — ключевой чат фичи', open: () => {},
};
const featureParts = {
  titleFeature,
  metaLink: { node: createElement('span', { 'data-testid': 'feature-sub' }, 'ссылка фича'), title: 'Моя фича', hasCycle: false },
  edge: createElement('i', { 'data-testid': 'feature-edge' }),
  alarm: createElement('b', {}, 'Ответить'),
};

const base = {
  hasMessages: false,
  online: true,
  cost: { cost: 0, input: 0, output: 0, cacheRead: 0, cacheCreate: 0, turns: 0, results: 0 },
  falCost: { total: 0, count: 0, byModel: new Map() },
  glifCost: { count: 0, credits: 0, hasCredits: false, byType: new Map() },
  billing: 'api' as const,
  rateWindows: [],
  ctxEstimate: { window: 200000, fresh: false, level: 'normal' as const },
  isWaiting: false,
  isCompacting: false,
  canCompact: false,
  onCompact: () => {},
};

const ERROR_NODE = 'chat-rename-error';

let consoleErrors: string[] = [];
let realError: (...a: unknown[]) => void;

beforeEach(() => {
  installFakeDom();
  // ToolbarOverflowMenu при открытии слушает прокручиваемых предков через getComputedStyle —
  // в fakeDom его нет; все зоны «visible» (прокрутки нет), как в FeaturePage.test.ts
  (globalThis as any).getComputedStyle ??= () => ({ overflowY: 'visible' });
  (globalThis as { window?: { innerWidth?: number } }).window!.innerWidth = 1280;
  h.calls.length = 0;
  h.impl = async () => ({});
  // act-предупреждения о наших отложенных колбэках глушим; настоящие React-ошибки проверяются
  realError = console.error;
  consoleErrors = [];
  console.error = (...a: unknown[]) => {
    const msg = String(a[0] ?? '');
    if (!msg.startsWith('Warning: An update to')) consoleErrors.push(msg);
  };
});

afterEach(() => {
  expect(consoleErrors.join('\n')).toBe('');
  console.error = realError;
  vi.restoreAllMocks();
  uninstallFakeDom();
});

// Диалог и его узлы живут в портале document.body (Modal) — обход от body
const body = () => (globalThis as unknown as { document: { body: any } }).document.body;

function findAll(root: any, testid: string): any[] {
  const out: any[] = [];
  const walk = (x: any): void => {
    if (x.nodeType === 1 && x.getAttribute('data-testid') === testid) out.push(x);
    for (const c of x.childNodes) walk(c);
  };
  walk(root);
  return out;
}

// Кнопка с текстом (тот же путь, что клики пунктов меню в FeaturePage.test.ts)
function buttonByText(text: string): any | null {
  let hit: any = null;
  const walk = (x: any): void => {
    if (hit) return;
    if (x.nodeType === 1 && x.tagName === 'BUTTON' && textNodes(x).join('').includes(text)) { hit = x; return; }
    for (const c of x.childNodes) walk(c);
  };
  walk(body());
  return hit;
}

async function clickButton(text: string, why: string): Promise<void> {
  const b = buttonByText(text);
  expect(b, why).not.toBeNull();
  const p = reactProps(b) as Record<string, unknown> | null;
  expect(p?.onClick, `onClick кнопки «${text}» на месте`).toBeTypeOf('function');
  await act(async () => { (p!.onClick as (e: unknown) => void)({}); });
}

// Пункты открытого меню «⋯» (role=menuitem — та же разметка ToolbarOverflowMenu)
function menuItems(): any[] {
  const out: any[] = [];
  const walk = (x: any): void => {
    if (x.getAttribute?.('role') === 'menuitem') out.push(x);
    for (const c of x.childNodes) walk(c);
  };
  walk(body());
  return out;
}

async function openRename(c: any): Promise<void> {
  const trigger = findNodeByAttr(c, 'aria-label', 'Ещё действия');
  expect(trigger, 'триггер ⋯').not.toBeNull();
  await act(async () => { (reactProps(trigger!)!.onClick as () => void)(); });
  const item = menuItems().find(x => textNodes(x).join('').includes('Переименовать'));
  expect(item, 'пункт «Переименовать» в ⋯').toBeDefined();
  await act(async () => { (reactProps(item)!.onClick as () => void)(); });
}

// Поле диалога (input с title поля фичи) — ввод через props поля
async function typeTitle(value: string): Promise<void> {
  const input = findNodeByAttr(body(), 'title', 'Название фичи');
  expect(input, 'поле «Название фичи»').not.toBeNull();
  const p = reactProps(input!) as Record<string, unknown> | null;
  expect(p?.onChange, 'onChange поля на месте').toBeTypeOf('function');
  await act(async () => { (p!.onChange as (e: unknown) => void)({ target: { value } }); });
}

const conflict = () => {
  h.impl = async () => { throw Object.assign(new Error('Conflict'), { status: 409, body: { code: 'feature_title_conflict', error: 'title conflict' } }); };
};

describe('Ф3-д: отказ переименования живёт только в открытом диалоге', () => {
  it('r1 · 409 → «Отмена» → открыть снова: старого отказа нет', async () => {
    const { container } = mount(createElement(ChatHeaderBar, { ...base, session: keyChat, feature: featureParts } as never));
    await openRename(container);
    expect(findNodeByAttr(body(), 'title', 'Название фичи'), 'поле диалога').not.toBeNull();

    conflict();
    await typeTitle('Новое имя');
    await clickButton('Переименовать фичу', 'кнопка подтверждения');
    const errs = findAll(body(), ERROR_NODE);
    expect(errs.length, 'отказ 409 показан в открытом диалоге').toBe(1);
    expect(textNodes(errs[0]).join('')).toContain('Название фичи уже изменилось');

    await clickButton('Отмена', 'кнопка «Отмена»');
    expect(findNodeByAttr(body(), 'title', 'Название фичи'), 'диалог закрыт').toBeNull();

    // Новый диалог — чистый: отказ принадлежал закрытому диалогу
    await openRename(container);
    expect(findNodeByAttr(body(), 'title', 'Название фичи'), 'диалог снова открыт').not.toBeNull();
    expect(findAll(body(), ERROR_NODE).length, 'старый отказ в новом диалоге').toBe(0);
  });

  it('r2 · поздний ответ после A→B→A: новый диалог не унаследует оставленный отказ', async () => {
    const { root, container } = mount(createElement(ChatHeaderBar, { ...base, session: keyChat, feature: featureParts } as never));
    await openRename(container);

    // Заказ уходит и ещё не отвечен
    let resolveOrder: (r: unknown) => void = () => {};
    h.impl = () => new Promise((_res, rej) => { resolveOrder = rej; });
    await typeTitle('Новое имя');
    await clickButton('Переименовать фичу', 'кнопка подтверждения');
    expect(h.calls.length, 'команда ушла').toBe(1);

    // A→B→A: смена чата закрывает диалог (шапка того же экрана), возврат на A
    await act(async () => { root.render(createElement(ChatHeaderBar, { ...base, session: otherChat, feature: null } as never)); });
    await act(async () => { root.render(createElement(ChatHeaderBar, { ...base, session: keyChat, feature: featureParts } as never)); });

    // Новый диалог открыт ДО позднего ответа: чистый на момент открытия
    await openRename(container);
    expect(findAll(body(), ERROR_NODE).length, 'новый диалог открыт чистым').toBe(0);

    // Поздний отказ прежнего заказа приходит, когда новый диалог уже открыт (пара та же).
    // Он принадлежит оставленному диалогу, а не этому: отказа нет, спиннер чужого заказа не горит
    await act(async () => { resolveOrder(Object.assign(new Error('Conflict'), { status: 409, body: { code: 'feature_title_conflict', error: 'title conflict' } })); });
    expect(findAll(body(), ERROR_NODE).length, 'поздний ответ оставленного заказа показался в открытом новом диалоге').toBe(0);
    const confirmBtn2 = buttonByText('Переименовать фичу');
    expect(confirmBtn2, 'кнопка подтверждения нового диалога').not.toBeNull();
    expect(reactProps(confirmBtn2)!.disabled, 'спиннер чужого заказа не горит в новом диалоге').not.toBe(true);
  });

  it('r3 · повтор в том же диалоге: старый текст снят, новый запрос ушёл', async () => {
    const { container } = mount(createElement(ChatHeaderBar, { ...base, session: keyChat, feature: featureParts } as never));
    await openRename(container);

    conflict();
    await typeTitle('Плохое имя');
    await clickButton('Переименовать фичу', 'кнопка подтверждения первая');
    expect(findAll(body(), ERROR_NODE).length, 'отказ первой попытки').toBe(1);

    // Человек правит и подтверждает снова — тот же диалог. Пока второй ответ не пришёл,
    // старый текст уже снят (иначе под новым запросом висел бы отказ прежней попытки)
    await typeTitle('Хорошее имя');
    let resolveSecond: (r: unknown) => void = () => {};
    h.impl = () => new Promise((res) => { resolveSecond = res; });
    await clickButton('Переименовать фичу', 'кнопка подтверждения вторая');
    expect(h.calls.length, 'второй запрос ушёл').toBe(2);
    expect(h.calls[1].body, 'тело второй команды — с новым именем').toMatchObject({ title: 'Хорошее имя' });
    expect(findAll(body(), ERROR_NODE).length, 'старый текст отказа не висит при новой попытке').toBe(0);
    // Ответ успеха закрывает диалог (Ф3 не сломан: успех — закрыт, отказ — открыт с причиной)
    await act(async () => { resolveSecond({}); });
    expect(findNodeByAttr(body(), 'title', 'Название фичи'), 'успех закрыл диалог').toBeNull();
  });
});
