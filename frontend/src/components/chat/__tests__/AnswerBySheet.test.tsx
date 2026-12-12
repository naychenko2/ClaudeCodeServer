// Ч4 (фича b1bbcf43, screens-composer.md «Шторка «Чем отвечает»»): три вкладки шторки
// (Модель · Собеседник · Медиа — порядок закреплён постановкой), чип «Где» нижнего ряда
// открывает шторку П5, и конкурентный контракт записи: 409 context_changed — перечитать
// стор и показать актуальный выбор, без повторной записи вслепую; ошибка записи — тост,
// шторка держит прежнее значение.
//
// Окружение — node + linkedom (приём ComposerMobile.test.tsx). lib/models и lib/git —
// моки (каталог моделей и ветки в тесте фиксированы); стор контекста и lib/chatContext/api
// — НАСТОЯЩИЕ (api только транспорт): тест гоняет полную цепочку 409 — клик по строке →
// отказ API → acceptConflict применяет DTO из тела → refreshChatContext перечитывает стор.
//
// Мутация к «игнорировать 409»: убрать ветку `if (conflictContext(e))` из commit в
// AnswerBySheet.tsx → тест краснеет (стор не перечитан, ревизия не выросла, плашки нет).

import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Root } from 'react-dom/client';
import type { Persona } from '../../../types';
import { parseHTML } from 'linkedom';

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
vi.stubGlobal('CustomEvent', win.CustomEvent);
vi.stubGlobal('getComputedStyle', () => ({ overflowY: 'visible', lineHeight: '', font: '', paddingLeft: '0px', paddingRight: '0px', getPropertyValue: () => '' }));
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// react/react-dom — после заглушек окружения (паттерн ComposerMobile.test.tsx)
const { act, createElement, useState } = await import('react');
const { createRoot } = await import('react-dom/client');

// SignalR: стор контекста и lib/git подписываются при загрузке — в node сети нет
vi.mock('../../../lib/signalr', () => {
  const sub = () => () => {};
  const act2 = () => Promise.resolve();
  return {
    __esModule: true,
    onMessage: sub, onReconnected: sub, onFilesChanged: sub, onPreviewMessage: sub,
    onLocalModelMessage: sub, onGitStatusChanged: sub, onAgentHubMessage: sub,
    joinProject: act2, leaveProject: act2, joinSession: act2, leaveSession: act2,
    joinUser: act2, leaveUser: act2, sendMessage: act2, respondPermission: act2,
  };
});

// Каталог моделей: три строки — «По умолчанию» и две модели разных провайдеров
const MODELS = [
  { value: '', label: 'По умолчанию', provider: 'gpt', description: '', costTier: 'medium', contextWindow: 200000 },
  { value: 'gpt-5', label: 'GPT-5', provider: 'gpt', description: '', costTier: 'high', contextWindow: 400000 },
  { value: 'claude-sonnet', label: 'Claude Sonnet', provider: 'claude', description: '', costTier: 'medium', contextWindow: 200000 },
];
vi.mock('../../../lib/models', () => ({
  __esModule: true,
  USAGE: { chatNew: 'chatNew', chatPersona: 'chatPersona' },
  useModels: () => MODELS,
  useDefaultModelOption: () => MODELS[0],
  modelProvider: (v?: string | null) => (v ? MODELS.find(m => m.value === v)?.provider ?? 'gpt' : 'gpt'),
  providerLabel: (k: string) => k,
  providerCapsByKey: () => ({ isLocal: false }),
  // Из master (P29): useModelGroups отсеивает модели недоступных провайдеров.
  // В тесте каталог фиксированный — все провайдеры считаем доступными.
  providerAvailable: () => true,
  modelLabel: (v: string) => v,
  modelFamily: () => null,
  // Из master: имя строки модели — из каталога (name), иначе подпись (label)
  modelRowLabel: (value: string, label: string, _description?: string, name?: string) => (name ?? '').trim() || label,
  // Из R-МОБ-2-д: короткое имя кнопки композера и чипа «Чем» — из каталога,
  // фолбэк modelLabel; без модели — «Модель»
  modelNameFor: (value: string | null | undefined, models: { value: string; label: string; name?: string }[]) => {
    if (!value) return 'Модель';
    const m = models.find(x => x.value === value);
    return m ? ((m.name ?? '').trim() || m.label) : value;
  },
  versionHint: () => undefined,
}));

// Ветки git для чипа «Где»: фиксированный стор
vi.mock('../../../lib/git', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/git')>();
  return {
    ...orig,
    useGitState: () => ({
      status: { isRepo: true, branch: 'feat/mobile-ui', upstream: null, ahead: 0, behind: 0, detached: false, staged: [], unstaged: [], untracked: [], isWorktree: false },
      branches: [{ name: 'feat/mobile-ui', current: true, upstream: null }],
      unpushed: [], changedBy: new Map(),
    }),
    ensureGit: () => Promise.resolve(),
    loadUnpushedLog: () => Promise.resolve([]),
    loadGitBranches: () => Promise.resolve(),
    gitCheckout: () => Promise.resolve(true),
    gitCreateBranch: () => Promise.resolve(true),
  };
});

// Шторка «Где» — мок: тест проверяет, что чип ЕЁ ОТКРЫВАЕТ, а не её содержимое
vi.mock('../../WhereSheet', () => ({
  __esModule: true,
  WhereSheet: () => createElement('div', { 'data-where-sheet': '1' }),
}));

// Свежий DTO из тела 409: ревизия 5 (стор до этого пуста — ревизия 0)
const FRESH = { revision: 5, primary: null, refs: [] };
const apiGet = vi.fn(async () => FRESH);
vi.mock('../../../lib/chatContext/api', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/chatContext/api')>();
  return {
    ...orig,
    chatContextApi: {
      ...orig.chatContextApi,
      get: apiGet,
      setPrimary: vi.fn(), attachRef: vi.fn(), detachRef: vi.fn(), clear: vi.fn(),
      subscribe: vi.fn(() => () => {}),
    },
  };
});

// Компоненты — после заглушек
const { AnswerBySheet, ANSWER_BY_TABS } = await import('../AnswerBySheet');
const { CompanionSelector, COMPANION_SELECTOR_TESTID } = await import('../../CompanionSelector');
const { MobileModelChip } = await import('../ContextRowView');
const { getChatContextState, __resetChatContextStore } = await import('../../../lib/chatContext/store');

// — хелперы —

const roots: Root[] = [];
async function render(node: Parameters<Root['render']>[0]) {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(node); });
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const r of roots.splice(0)) {
    try { r.unmount(); } catch { /* размонтирование не должно ронять кейс */ }
  }
  for (const child of Array.from(doc.body.children)) {
    if (child.id !== 'root') child.remove();
  }
  doc.getElementById('root')!.innerHTML = '';
  __resetChatContextStore();
  apiGet.mockClear();
});

const q = <T extends Element = Element>(sel: string) => doc.querySelector(sel) as T | null;
const qa = (sel: string) => Array.from(doc.querySelectorAll(sel)) as HTMLElement[];
const click = async (el: HTMLElement | null) => {
  expect(el, 'элемент для клика найден').toBeTruthy();
  await act(async () => { el!.click(); });
};

// Минимальный набор пропсов «Чем отвечает» без модели-специфики кейса
const baseAnswerBy = (over: Record<string, unknown> = {}) => ({
  sessionId: 's1',
  projectId: 'p1',
  model: 'gpt-5' as string | null,
  onModelChange: vi.fn(async () => {}),
  personas: [],
  agents: [],
  selectedPersona: null,
  selectedAgentName: null,
  onCompanionChange: vi.fn(),
  onClose: () => {},
  ...over,
});

// — вкладки —

describe('Ч4: шторка «Чем отвечает»', () => {
  it('именно три вкладки в порядке Модель · Собеседник · Медиа; вкладки переключают содержимое', async () => {
    await render(createElement(AnswerBySheet, baseAnswerBy()));
    const tabs = qa('[data-answer-tab]');
    expect(tabs).toHaveLength(3);
    expect(tabs.map(t => t.textContent)).toEqual(['Модель', 'Собеседник', 'Медиа']);
    expect(ANSWER_BY_TABS.map(t => t.id)).toEqual(['model', 'companion', 'media']);
    // вкладка «Модель» активна по умолчанию: список моделей на месте
    expect(q('[data-model-picker-list]')).toBeTruthy();
    await click(q('[data-answer-tab="companion"]'));
    // без персон и агентов — пустое состояние вкладки «Собеседник»
    expect(q('[data-companion-empty]')).toBeTruthy();
    await click(q('[data-answer-tab="media"]'));
    // без основного объекта — «Нечем выполнить»
    expect(q('[data-media-empty]')).toBeTruthy();
  });
});

// — конкурентность: 409 context_changed —

describe('Ч4: конкурентность записи', () => {
  it('409 context_changed — перечитать и не затереть', async () => {
    // Модель живёт в стейте обвязки — как у реального родителя (onSessionUpdated)
    const writes: string[] = [];
    let first = true;
    const onModelChange = vi.fn(async (m: string) => {
      writes.push(m);
      if (first) {
        first = false;
        // отказ сервера: чужая ревизия, свежий DTO в теле (как 409 context_changed)
        throw Object.assign(new Error('Conflict'), { status: 409, body: { error: 'context_changed', context: FRESH } });
      }
    });
    function Harness() {
      const [model, setModel] = useState<string | null>('gpt-5');
      return createElement(AnswerBySheet, {
        ...baseAnswerBy({
          model,
          onModelChange: async (m: string) => { await onModelChange(m); setModel(m); },
        }),
      });
    }
    await render(createElement(Harness, null));

    // первая смена — отказ 409: стор должен получить свежий DTO и перечитать его с сервера
    await click(q('[data-model-row="claude-sonnet"]'));
    expect(writes).toEqual(['claude-sonnet']);
    expect(getChatContextState('s1').revision).toBe(5);   // DTO из тела 409 применен
    expect(apiGet.mock.calls.length).toBeGreaterThan(0);  // стор перечитан
    expect(q('[data-answer-notice]')).toBeTruthy();       // плашка «свежее состояние»
    // затирания нет: показ — текущий выбор (gpt-5), провалившаяся строка не подсвечена
    expect(q('[data-model-row="gpt-5"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(q('[data-model-row="claude-sonnet"]')?.getAttribute('aria-pressed')).toBe('false');

    // вторая смена — проходит: уходит последняя, показ — она
    await click(q('[data-model-row="claude-sonnet"]'));
    expect(writes).toEqual(['claude-sonnet', 'claude-sonnet']); // без повторной записи вслепую
    expect(q('[data-model-row="claude-sonnet"]')?.getAttribute('aria-pressed')).toBe('true');
  });

  it('ошибка записи — тост-ошибка, шторка показывает прежнее значение', async () => {
    const onModelChange = vi.fn(async () => { throw new Error('Сервер недоступен'); });
    const toasts: { title: string; kind?: string }[] = [];
    const onToast = (e: Event) => {
      const d = (e as CustomEvent).detail as { title: string; kind?: string };
      toasts.push({ title: d.title, kind: d.kind });
    };
    win.addEventListener('cc-local-toast', onToast);
    try {
      await render(createElement(AnswerBySheet, baseAnswerBy({ onModelChange })));
      await click(q('[data-model-row="claude-sonnet"]'));
      // тост-ошибка есть, плашки «свежее состояние» НЕТ (это не 409)
      expect(toasts.some(t => t.kind === 'error')).toBe(true);
      expect(q('[data-answer-notice]')).toBeNull();
      // прежнее значение на месте
      expect(q('[data-model-row="gpt-5"]')?.getAttribute('aria-pressed')).toBe('true');
      expect(q('[data-model-row="claude-sonnet"]')?.getAttribute('aria-pressed')).toBe('false');
    } finally {
      win.removeEventListener('cc-local-toast', onToast);
    }
  });

  // Ч4д (п.2 вердикта): «две быстрые смены — уходит последняя». Обе записи висят
  // (onModelChange не резолвится сам), показ держит ПОСЛЕДНИЙ запрос. Мутация
  // `pickModel → setPendingModel(p => p ?? v)` краснит этот кейс: показ замирает
  // на первой смене (claude-sonnet), а не на последней («По умолчанию»).
  it('две быстрые смены — показ и записанное значение: уходит последняя', async () => {
    const gates: (() => void)[] = [];
    const onModelChange = vi.fn((_m: string) => new Promise<void>(resolve => { gates.push(resolve); }));
    await render(createElement(AnswerBySheet, baseAnswerBy({ model: 'gpt-5', onModelChange })));
    // первая смена: claude-sonnet (запись висит)
    await click(q('[data-model-row="claude-sonnet"]'));
    // вторая смена: «По умолчанию» (запись висит) — показ уже её
    await click(q('[data-model-row="__default"]'));
    // записаны обе, последняя — '' (По умолчанию)
    expect(onModelChange.mock.calls.map(c => c[0])).toEqual(['claude-sonnet', '']);
    // показ держит ПОСЛЕДНИЙ запрос: активна «По умолчанию», а не claude-sonnet
    expect(q('[data-model-row="__default"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(q('[data-model-row="claude-sonnet"]')?.getAttribute('aria-pressed')).toBe('false');
    // обе записи завершились — pending отпущен, показ = модель родителя (gpt-5)
    await act(async () => { gates[0](); gates[1](); });
    expect(q('[data-model-row="gpt-5"]')?.getAttribute('aria-pressed')).toBe('true');
  });
});

// — чип «Чем» мобильной губы (ДР-2, К3) —

describe('ДР-2: чип «Чем» строки контекста', () => {
  it('чип «Чем» — короткое имя модели, цель ≥ 40; чипа «Где» здесь нет (он в губе)', async () => {
    await render(createElement(MobileModelChip, {
      model: 'gpt-5',
      answerBy: baseAnswerBy(),
    }));
    const answer = q('[data-chip-answer]');
    expect(answer).toBeTruthy();
    // «Где» — смысловая строка губы (ContextRowView), а не сосед чипа модели
    expect(q('[data-chip-where]')).toBeNull();
    // R-МОБ-2-д: чип берёт имя из каталога (подпись «GPT-5»), как меню пикера, —
    // не сырой id и не DisplayName
    expect(q('[data-chip-answer-label]')?.textContent).toBe('GPT-5');
    // цель ряда ≥ 40 (primitives.md): высота чипа — 40px
    const h = Number(/(?:^|[^-])height:\s*([\d.]+)px/.exec(answer!.getAttribute('style') ?? '')?.[1] ?? 0);
    expect(h).toBeGreaterThanOrEqual(40);
    // чип «Чем» не режется никогда (спека screens-composer): подпись — nowrap
    expect(q('[data-chip-answer-label]')!.getAttribute('style')).toContain('white-space:nowrap');
  });

  it('чип «Чем» открывает шторку «Чем отвечает» с тремя вкладками', async () => {
    await render(createElement(MobileModelChip, {
      model: null,
      answerBy: baseAnswerBy(),
    }));
    // без модели подпись — «Модель», а не пустая строка
    expect(q('[data-chip-answer-label]')?.textContent).toBe('Модель');
    await click(q('[data-chip-answer]'));
    expect(qa('[data-answer-tab]')).toHaveLength(3);
  });
});

// — F1/ProjectPicker: проекция локального проекта — лист «Чем отвечает» и чип —
// Вкладка «Модель» и чип читают строки только из проекции каталога (B4): запрещённый
// провайдер (gpt) бэком убран из всех выходов, в листе и чипе его нет ни группой, ни
// строкой, ни подписью — даже у сохранённой запрещённой модели («старый выбор»
// подписывается нейтрально, сам выбор не меняется и onModelChange не вызывается).
// Пока проекция грузится или упала — глобальные варианты НЕ подставляются.
// Серверный проект (catalog null) сохраняет разрешённые варианты.

describe('F1: проекция локального проекта — лист «Чем отвечает» и чип', () => {
  // Проекция GET /api/models?projectId=: разрешены claude; gpt запрещён (в проекции
  // его нет вовсе — providers, models, назначения)
  const PROJECTION = {
    models: [
      { value: '', label: 'По умолчанию', provider: 'claude' },
      { value: 'claude-sonnet', label: 'Claude Sonnet', provider: 'claude' },
    ],
    providers: { claude: { provider: 'claude', displayName: 'Claude', available: true } },
    assignments: { chatNew: null, chatPersona: null },
    status: 'ready',
  } as unknown as import('../../../lib/modelCatalog').ModelCatalog;

  it('запрещённых групп, строк и подписей 0 — включая сохранённую запрещённую модель; авто-смен 0', async () => {
    const onModelChange = vi.fn();
    await render(createElement(AnswerBySheet, baseAnswerBy({ model: 'gpt-5', onModelChange, catalog: PROJECTION })));
    const rows = qa('[data-model-row]').map(r => r.getAttribute('data-model-row'));
    expect(rows, 'строка запрещённой модели в листе').not.toContain('gpt-5');
    const list = q('[data-model-picker-list]')!;
    expect(list.textContent, 'подпись запрещённого провайдера в листе').not.toMatch(/gpt/i);
    // разрешённые варианты проекции на месте
    expect(rows).toEqual(expect.arrayContaining(['__default', 'claude-sonnet']));
    // сохранённая запрещённая модель не подсвечена и НЕ меняется автоматически
    expect(q('[data-model-row="gpt-5"]')).toBeNull();
    expect(onModelChange, 'автоматических вызовов смены модели — 0').not.toHaveBeenCalled();
  });

  it('чип «Чем»: старый выбор — нейтральное «Модель», разрешённая модель видна', async () => {
    await render(createElement(MobileModelChip, {
      model: 'gpt-5',
      answerBy: baseAnswerBy({ catalog: PROJECTION }),
    }));
    expect(q('[data-chip-answer-label]')?.textContent).toBe('Модель');
    // второй чип в том же тесте — отдельный рендер; сверяем ПОСЛЕДНИЙ
    await render(createElement(MobileModelChip, {
      model: 'claude-sonnet',
      answerBy: baseAnswerBy({ catalog: PROJECTION }),
    }));
    expect(qa('[data-chip-answer-label]').at(-1)?.textContent).toBe('Claude Sonnet');
  });

  it('загрузка и отказ — глобальные варианты не подставляются', async () => {
    await render(createElement(AnswerBySheet, baseAnswerBy({
      catalog: { models: [], providers: {}, assignments: {}, status: 'loading' },
    })));
    expect(qa('[data-model-row]'), 'строки глобального каталога при загрузке').toHaveLength(0);
    expect(q('[data-model-picker-status="loading"]')).toBeTruthy();
  });

  it('серверный проект (catalog null) — разрешённый вариант сохраняется', async () => {
    await render(createElement(AnswerBySheet, baseAnswerBy()));
    expect(q('[data-model-row="gpt-5"]')).toBeTruthy();
  });
});

// — Ч4д: доступ к глобальным персонам в общем проекте (п.17 карты) —
// Инвариант: «набор собеседников в шторке и в дропдауне совпадает». В общем проекте
// глобальные персоны недоступны ни у кого: группа «Глобальные» убрана, внизу — пояснение.
// Мутация «не передать sharedProject в CompanionList» (AnswerBySheet.tsx) краснит кейс:
// в шторке остаётся глобальная персона, набор расходится с дропдауном.

describe('Ч4д: общий проект — глобальные персоны вне списка', () => {
  const polina = { id: 'pp', handle: 'polina', name: 'Полина', role: 'Frontend', scope: 'project', projectId: 'p1' } as Persona;
  const alisa = { id: 'pg', handle: 'alisa', name: 'Алиса', role: 'Помощник', scope: 'global' } as Persona;
  const HINT = 'Глобальные персоны в общем проекте недоступны';

  it('шторка и дропдаун — одинаковый набор: «Глобальные» нет, пояснение есть', async () => {
    // Шторка «Чем отвечает», вкладка «Собеседник» (список — внутри портала MobileSheet)
    await render(createElement(AnswerBySheet, baseAnswerBy({ sharedProject: true, personas: [polina, alisa] })));
    await click(q('[data-answer-tab="companion"]'));
    const sheetList = q('[data-companion-list]')!;
    const sheetRows = Array.from(sheetList.querySelectorAll('[data-companion-row]'))
      .map(r => r.getAttribute('data-companion-row'));
    expect(sheetRows, 'в шторке осталась глобальная персона').toEqual(['pp']);
    expect(sheetList.textContent, 'в шторке нет пояснения об убранной группе').toContain(HINT);

    // Дропдаун рядом (CompanionSelector) — тот же проп sharedProject, что и у шторки
    await render(createElement(CompanionSelector, {
      personas: [polina, alisa], agents: [], selectedPersona: null, selectedAgentName: null,
      onSelect: () => {}, sharedProject: true,
    }));
    await click(q(`[data-testid="${COMPANION_SELECTOR_TESTID}"]`));
    const dropRoot = q(`[data-testid="${COMPANION_SELECTOR_TESTID}"]`)!.parentElement!;
    const dropRows = Array.from(dropRoot.querySelectorAll('[data-companion-row]'))
      .map(r => r.getAttribute('data-companion-row'));
    expect(dropRows, 'набор дропдауна не совпал с набором шторки').toEqual(sheetRows);
    expect(dropRoot.textContent, 'в дропдауне нет пояснения об убранной группе').toContain(HINT);
  });
});