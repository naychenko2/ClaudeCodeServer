// П5д (ревю R-П5, MINOR): шторка «Где» молчала при отказе checkout/создания ветки —
// pick/create снимали busy и оставляли шторку без объяснения. Теперь причина показывается.
// Хвост R-П5д (minor-2): причина берётся из провала СВОЕЙ операции (локальный opError),
// а не из st.error общего стора — ошибка чужой операции (неудачный discard из панели
// «Изменения») в шторке не показывается и гаснет при закрытии (шторка монтируется заново).
//
// Окружение — node + linkedom (приём CommitMobile.test.tsx). lib/api и lib/signalr —
// моки, lib/git — НАСТОЯЩИЙ (стор + mutate): тест гоняет полную цепочку — клик по
// ветке → отказ API → ошибка в сторе → перерендер → причина в DOM.
//
// Покрыт путь pick (gitCheckout → ok=false → st.error в шторке). Отдельного теста на
// create-путь (gitCreateBranch) нет: в linkedom диспатч события 'input' не вызывает
// onChange у controlled <input> (у <textarea> в CommitMobile.test.tsx — вызывает),
// поэтому поле имени не заполняется и create не запускается. Create-путь рендерит
// тот же блок {st.error && …}, что и pick, — его рендер покрыт pick-тестом.
//
// Мутации:
//   • убрать блок `{opError && …}` из WhereSheet.tsx → первый тест краснеет (текста в DOM нет);
//   • вернуть шторке чтение st.error (общий стор) → второй тест краснеет (чужая ошибка видна).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { parseHTML } from 'linkedom';

// Мок api.git.branches — вне фабрика мока (vi.hoisted), чтобы тесты меняли ответ
// между открытиями шторки (хвост R-Р6х: свежесть списка при внешнем checkout)
const branchesMock = vi.hoisted(() => vi.fn());

const { window: win, document: doc } = parseHTML('<!doctype html><html><body></body></html>');
Object.assign(win, {
  matchMedia: (query: string) => {
    const m = /max-width:\s*(\d+)px/.exec(query);
    return {
      matches: m ? true : true,
      addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {},
    };
  },
  location: { origin: 'http://localhost:5000', href: 'http://localhost:5000/', hash: '' },
  history: { back: () => {} },
});
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('CustomEvent', win.CustomEvent);
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const lsStore = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => lsStore.get(k) ?? null,
  setItem: (k: string, v: string) => { lsStore.set(k, String(v)); },
  removeItem: (k: string) => { lsStore.delete(k); },
});
const ssStore = new Map<string, string>();
vi.stubGlobal('sessionStorage', {
  getItem: (k: string) => ssStore.get(k) ?? null,
  setItem: (k: string, v: string) => { ssStore.set(k, String(v)); },
  removeItem: (k: string) => { ssStore.delete(k); },
});

// api: ветки и статус — зелёные ответы, checkout — отказ (как сервер на грязном
// дереве). getGitSessionContext — импорт настоящего lib/git.
vi.mock('../../lib/api', () => ({
  api: {
    git: {
      branches: branchesMock,
      status: vi.fn(() => Promise.resolve({
        isRepo: true, branch: 'main', upstream: null, ahead: 0, behind: 0, detached: false,
        staged: [], unstaged: [], untracked: [], isWorktree: false,
      })),
      checkout: vi.fn(() => Promise.reject(new Error('Грязное дерево — сервер правки не тронет'))),
      createBranch: vi.fn(() => Promise.reject(new Error('Ветка с таким именем уже есть'))),
      discard: vi.fn(() => Promise.reject(new Error('Чужая ошибка — discard из панели не удался'))),
      remote: vi.fn(() => Promise.resolve({ serverEnabled: false, remoteUrl: null, originUrl: null, htmlUrl: null, autoCommit: false, autoPush: false })),
    },
  },
  getGitSessionContext: () => null,
}));

// signalr: стор подписывается только из ensureGit (шторка его не зовёт), но модуль
// импортируется настоящим lib/git — подписки no-op
vi.mock('../../lib/signalr', () => ({
  joinUser: () => Promise.resolve(),
  onFilesChanged: () => () => {},
  onGitStatusChanged: () => () => {},
  onReconnected: () => () => {},
}));

// react/react-dom импортируются ПОСЛЕ стабов: canUseDOM вычисляется на загрузке react-dom
const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { WhereSheet } = await import('../WhereSheet');

let root: ReturnType<typeof createRoot> | null = null;

async function renderSheet(projectId: string) {
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  root = createRoot(host as unknown as HTMLElement);
  await act(async () => {
    root!.render(createElement(WhereSheet, { projectId, onClose: () => {} }));
    for (let i = 0; i < 30; i++) await Promise.resolve();
  });
}

const findButton = (text: string) =>
  Array.from(doc.querySelectorAll('button')).find(b => (b.textContent ?? '').includes(text)) as HTMLButtonElement | undefined;

beforeEach(() => {
  // Ответ по умолчанию — как у прежнего мока в фабрике: те же два кейса ниже на нём и стоят
  branchesMock.mockReset();
  branchesMock.mockResolvedValue([
    { name: 'main', current: true, upstream: null },
    { name: 'feat/x', current: false, upstream: null },
  ]);
});

afterEach(() => {
  act(() => { root?.unmount(); });
  root = null;
  doc.body.innerHTML = '';
});

describe('WhereSheet: свежесть списка при внешнем checkout (R-Р6х)', () => {
  // Хвост R-Р6х (минор 1): git checkout из терминала/другого клиента меняет состав веток
  // и метку текущей. Шторка монтируется заново при каждом открытии и зовёт
  // loadGitBranches с force — второй показ берёт свежий ответ, а не кэш стора.
  // Мутация «убрать force из mount-эффекта WhereSheet.tsx» → второй показ рисует
  // кэш (старый список), кейс краснеет на обоих ассертах.
  it('внешняя смена ветки: второй показ шторки показывает свежий список', async () => {
    branchesMock.mockResolvedValue([{ name: 'main', current: true, upstream: null }]);
    await renderSheet('ws-stale');
    expect(findButton('main'), 'первый показ: ветка из первого ответа не отрисовалась').toBeDefined();
    act(() => { root?.unmount(); });
    root = null;
    doc.body.innerHTML = '';
    // Внешний checkout: сервер отвечает другим списком
    branchesMock.mockResolvedValue([{ name: 'feat/after-checkout', current: true, upstream: null }]);
    await renderSheet('ws-stale');
    expect(findButton('feat/after-checkout'), 'второй показ: свежий список не показан — force не сработал').toBeDefined();
    expect(findButton('main'), 'во втором показе остался устаревший список').toBeUndefined();
  });
});

describe('WhereSheet: отказ checkout — причина в шторке', () => {
  it('отказ checkout — шторка показывает причину из стора', async () => {
    // projectId свой: стор lib/git — модульный Map на весь прогон файла
    await renderSheet('ws-pick');
    const row = findButton('feat/x');
    expect(row, 'строка ветки отрисовалась после loadGitBranches').toBeDefined();

    await act(async () => {
      row!.click();
      for (let i = 0; i < 30; i++) await Promise.resolve();
    });
    expect(doc.body.textContent, 'причина отказа checkout в шторке').toContain('Грязное дерево — сервер правки не тронет');
  });

  // Хвост R-П5д (minor-2): стор git общий на проект — ошибка чужой операции (неудачный
  // discard из панели «Изменения») не должна попадать в шторку.
  it('ошибка чужой операции в сторе — шторка её не показывает', async () => {
    const { gitDiscard, getGitState } = await import('../../lib/git');
    // Чужая операция падает и пишет ошибку в общий стор проекта
    await act(async () => {
      await gitDiscard('ws-foreign', 'src/a.ts');
      for (let i = 0; i < 30; i++) await Promise.resolve();
    });
    expect(getGitState('ws-foreign').error, 'контроль: стор содержит чужую ошибку').toContain('Чужая ошибка');
    // Шторка открывается на том же проекте — чужую ошибку не показывает
    await renderSheet('ws-foreign');
    expect(doc.body.textContent, 'чужая ошибка в шторке не видна').not.toContain('Чужая ошибка');
    expect(doc.querySelector('[role="alert"]'), 'блока ошибки в шторке нет').toBeNull();
  });
});