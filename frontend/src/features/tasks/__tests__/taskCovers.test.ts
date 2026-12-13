// Шаг 3E (фича «Требования фичи и сходимость», карточка 00539954): поле «Покрывает»
// в критериях приёмки шага — мультивыбор требований эпика (Acceptance R1…Rn) у каждого
// критерия. Проверяется:
//   • выбор R1, R3 и снятие R1 → в запросе R3; id и текст остальных критериев не
//     меняются; чужие R (другой эпик) в запрос не попадают;
//   • повторное открытие: сохранённые covers выбраны;
//   • без требований (нет эпика / нет R) и в режиме чтения (просмотр) — нет активного
//     выбора, скрытые связи не очищаются (acceptance в запрос не уходит);
//   • LateCoversSave: двойной клик — один запрос; смена A на B до ответа оставляет B
//     открытой, старый ответ A не закрывает B и не переносит её связи; при 400 видны
//     ошибка и ввод.
// Рендерим настоящую TaskEditForm и AcceptanceBlock поверх linkedom (jsdom в проекте нет).
import { afterEach, describe, it, expect, vi } from 'vitest';
import { parseHTML } from 'linkedom';
import type { Task, UpdateTaskDto } from '../../../types';

const m = vi.hoisted(() => ({
  mobile: false,
  store: [] as unknown[],
  width: 900,
}));
const apiSpy = vi.hoisted(() => ({
  tasks: { update: vi.fn(async () => ({})), get: vi.fn(async () => ({})) },
  projects: { list: vi.fn(async () => []) },
  personas: { list: vi.fn(async () => []) },
  specialties: { list: vi.fn(async () => []) },
  chats: { get: vi.fn(async () => ({})) },
}));

vi.mock('../../../lib/api', () => ({ api: apiSpy }));
vi.mock('../../../lib/signalr', () => ({
  joinUser: async () => {}, onMessage: () => () => {}, onReconnected: () => () => {},
  onProjectMembersChanged: () => () => {},
}));
vi.mock('../../../lib/idb', () => ({
  idbGet: async () => undefined, idbSet: async () => {}, idbClear: async () => {},
  idbKeys: async () => [], idbDelete: async () => {},
  outboxAll: async () => [], outboxGet: async () => undefined,
  outboxPut: async () => {}, outboxDelete: async () => {},
}));
// Stor задач: эпик с требованиями и чужой эпик — форма ищет R по featureId там же,
// как строка «Фича» в TaskDetailsPane
vi.mock('../../../lib/tasks', async importOriginal => {
  const orig = await importOriginal<typeof import('../../../lib/tasks')>();
  return { ...orig, useTasks: () => m.store };
});
vi.mock('../../../lib/defaultPersona', () => ({ useMe: () => ({ userId: 'u-me' }) }));
// Слот markdown-editor не зарегистрирован — описание/результат идут обычным TextArea
vi.mock('../../../lib/subsystems/registry', () => ({ useSlotItem: () => null }));
vi.mock('../../../lib/aiJobStore', () => ({
  useAiJob: () => ({ status: 'idle' }), runAiJob: () => {}, resetAiJob: () => {},
}));
vi.mock('../../../components/MarkdownViewer', () => ({ MarkdownViewer: () => null }));
vi.mock('../../components/chat/AttachPicker', () => ({ AttachPicker: () => null }));
vi.mock('../ExecutorPicker', () => ({ ExecutorPicker: () => null }));
vi.mock('../../projects/useAllProjects', () => ({ getCachedProject: () => undefined }));
vi.mock('../../projects/members/MessageAuthorLine', () => ({ loadView: async () => null }));

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(win, {
  matchMedia: () => ({ matches: m.mobile, addEventListener: () => {}, removeEventListener: () => {} }),
  requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
  cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
});
Object.defineProperty(win.HTMLElement.prototype, 'clientWidth', { get: () => m.width, configurable: true });
// React решает, навешивать ли слушателя «input», по isEventSupported: 'oninput' in document.
// В linkedom его нет — без этого шима onChange не срабатывает ни на одном поле
// (тот же шим, что в LoginPageMobile.test.tsx)
(doc as unknown as { oninput?: unknown }).oninput = null;
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// react/react-dom импортируются ПОСЛЕ стабов: canUseDOM и isInputEventSupported
// вычисляются на загрузке react-dom — при статическом импорте они были бы false
// (window ещё не stubbed), и React не выдал бы onChange на «input» (тот же порядок,
// что в LoginPageMobile.test.tsx)
const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
// Компоненты — тоже после стабов
const { TaskEditForm } = await import('../TaskEditForm');
const { AcceptanceBlock } = await import('../AcceptanceBlock');

// === Фикстуры ===
const EPIC = {
  id: 'ep1', title: 'Своя фича', role: 'feature',
  acceptance: [
    { id: 'R1', text: 'Требование одно' },
    { id: 'R2', text: 'Требование два' },
    { id: 'R3', text: 'Требование три' },
  ],
};
const FOREIGN = {
  id: 'ep2', title: 'Чужая фича', role: 'feature',
  acceptance: [{ id: 'R9', text: 'Чужое требование' }],
};
const EPIC_EMPTY = { id: 'ep0', title: 'Фича без требований', role: 'feature', acceptance: [] };

const stepTask = (over: Partial<Task> = {}): Task => ({
  id: 't1', title: 'Шаг 3E', status: 'todo', priority: 'medium', assignee: 'me',
  linkedFiles: [], subtasks: [], labels: [], order: 0,
  createdAt: '2026-12-13T10:00:00Z', updatedAt: '2026-12-13T10:00:00Z',
  featureId: 'ep1',
  acceptance: [
    { id: 'c1', text: 'Критерий один' },
    { id: 'c2', text: 'Критерий два' },
  ],
  ...over,
} as Task);

function deferred<T = unknown>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const mounted: ReturnType<typeof createRoot>[] = [];
afterEach(async () => {
  m.mobile = false;
  while (mounted.length) { const r = mounted.pop()!; await act(async () => { r.unmount(); }); }
});

// Монтирование формы; rerender — смена пропа task на том же экземпляре (переход A→B
// без ремоунта: именно его форма переживает сбросом состояния и токеном сохранения)
async function mount(task: Task, onSave: (dto: UpdateTaskDto) => Promise<unknown>) {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  mounted.push(root);
  const rerender = async (t: Task) => {
    await act(async () => {
      root.render(createElement(TaskEditForm, { task: t, onSave, onCancel: () => {} }));
    });
    await act(async () => { await Promise.resolve(); });
  };
  await rerender(task);
  return { host, rerender };
}

// Ряд критерия и его чипы: у каждого критерия свой ряд выбора, чипы ищем внутри ряда,
// чтобы не путать R одного критерия с R другого
const critRow = (host: Element, i = 0) =>
  host.querySelectorAll('[data-testid="covers-criterion"]')[i] as HTMLElement | undefined;
const rowChips = (host: Element, i = 0) => {
  const row = critRow(host, i);
  return row ? Array.from(row.querySelectorAll('button')) : [];
};
const rChip = (host: Element, id: string, i = 0) =>
  rowChips(host, i).find(b => (b.textContent ?? '').trim() === id) as HTMLButtonElement | undefined;
// Все чипы R формы (по всему хосту) — для проверок «выбора нет»
const allRChips = (host: Element) =>
  Array.from(host.querySelectorAll('button')).filter(b => /^R\d+$/.test((b.textContent ?? '').trim()));

const doneBtn = (host: Element) =>
  Array.from(host.querySelectorAll('button')).find(b => (b.textContent ?? '').trim() === 'Готово') as HTMLButtonElement;
const titleInput = (host: Element) =>
  host.querySelector('input[placeholder="Что нужно сделать?"]') as HTMLInputElement;

const clickEl = async (el: Element) => {
  await act(async () => { el.dispatchEvent(new win.Event('click', { bubbles: true })); });
};

// Ввод в controlled-поле: сеттер прототипа, а не el.value — React оборачивает
// аксессор экземпляра своим value-tracker (приём mobileBoard.test.tsx)
async function typeIn(el: HTMLInputElement, value: string) {
  const desc = Object.getOwnPropertyDescriptor(
    (win as unknown as { HTMLInputElement: { prototype: object } }).HTMLInputElement.prototype, 'value');
  if (desc?.set) desc.set.call(el, value); else el.value = value;
  await act(async () => { el.dispatchEvent(new win.Event('input', { bubbles: true })); });
}

describe('поле «Покрывает» в форме шага', () => {
  it('выбор R1, R3 и снятие R1 → в запросе R3; остальные критерии не изменились, чужие R не в запросе', async () => {
    m.store = [EPIC, FOREIGN];
    const onSave = vi.fn(async () => ({}));
    const { host } = await mount(stepTask(), onSave);

    // Ряд выбора первого критерия — только R своего эпика; чужой R9 не предлагается
    expect(rowChips(host).map(b => (b.textContent ?? '').trim())).toEqual(['R1', 'R2', 'R3']);
    expect(allRChips(host).some(b => (b.textContent ?? '').trim() === 'R9')).toBe(false);
    await clickEl(rChip(host, 'R1')!);
    await clickEl(rChip(host, 'R3')!);
    await clickEl(rChip(host, 'R1')!); // сняли R1
    expect(rChip(host, 'R3')!.getAttribute('aria-pressed')).toBe('true');
    expect(rChip(host, 'R1')!.getAttribute('aria-pressed')).toBe('false');

    await clickEl(doneBtn(host));
    expect(onSave).toHaveBeenCalledTimes(1);
    const dto = onSave.mock.calls[0][0] as UpdateTaskDto;
    // Критерий c1:covers в порядке эпика; критерий c2 едет как есть — id и текст не изменились
    expect(dto.acceptance).toBeDefined();
    expect(dto.acceptance![0]).toEqual({ id: 'c1', text: 'Критерий один', covers: ['R3'] });
    expect(dto.acceptance![1].id).toBe('c2');
    expect(dto.acceptance![1].text).toBe('Критерий два');
    expect('covers' in dto.acceptance![1]).toBe(false);
    // Чужие R в запросе нет
    expect(JSON.stringify(dto)).not.toContain('R9');
  });

  it('повторное открытие: сохранённые covers выбраны', async () => {
    m.store = [EPIC];
    const saved = stepTask({
      acceptance: [
        { id: 'c1', text: 'Критерий один', covers: ['R3'] },
        { id: 'c2', text: 'Критерий два' },
      ],
    });
    const { host } = await mount(saved, async () => ({}));
    expect(rChip(host, 'R3')!.getAttribute('aria-pressed')).toBe('true');
    expect(rChip(host, 'R1')!.getAttribute('aria-pressed')).toBe('false');
  });

  it('без изменений acceptance в запрос не уходит (список не пересылаем зря)', async () => {
    m.store = [EPIC];
    const onSave = vi.fn(async () => ({}));
    const { host } = await mount(stepTask(), onSave);
    await clickEl(doneBtn(host));
    expect(onSave).toHaveBeenCalledTimes(1);
    expect('acceptance' in (onSave.mock.calls[0][0] as UpdateTaskDto)).toBe(false);
    // Включили R2 и сняли — множество то же, запрос снова без acceptance
    await clickEl(rChip(host, 'R2')!);
    await clickEl(rChip(host, 'R2')!);
    await clickEl(doneBtn(host));
    expect('acceptance' in (onSave.mock.calls[1][0] as UpdateTaskDto)).toBe(false);
  });

  it('нет эпика / нет R — активного выбора нет, скрытые связи не очищаются', async () => {
    const savedOnTask = { id: 'c1', text: 'Критерий один', covers: ['R5'] };
    const cases: Array<[Task, unknown[]]> = [
      // Без epic вообще (личная задача с Covers)
      [stepTask({ featureId: undefined, acceptance: [savedOnTask] }), [EPIC]],
      // epic в стор не пришёл
      [stepTask({ featureId: 'ep-missing', acceptance: [savedOnTask] }), [EPIC]],
      // epic есть, но требований нет
      [stepTask({ featureId: 'ep0', acceptance: [savedOnTask] }), [EPIC, EPIC_EMPTY]],
    ];
    for (const [task, store] of cases) {
      m.store = store;
      const onSave = vi.fn(async () => ({}));
      const { host } = await mount(task, onSave);
      // Активного выбора нет: ни одного toggle-чипа, covers показаны как есть
      expect(allRChips(host)).toHaveLength(0);
      const statics = host.querySelectorAll('[data-testid="covers-static"]');
      expect(statics).toHaveLength(1);
      expect(statics[0].textContent).toContain('R5');
      await clickEl(doneBtn(host));
      expect(onSave).toHaveBeenCalledTimes(1);
      expect('acceptance' in (onSave.mock.calls[0][0] as UpdateTaskDto)).toBe(false);
    }
  });

  it('режим чтения: просмотр показывает R, активного выбора нет', async () => {
    m.store = [EPIC];
    const host = doc.createElement('div');
    doc.getElementById('root')!.appendChild(host);
    const root = createRoot(host as unknown as HTMLElement);
    mounted.push(root);
    await act(async () => {
      root.render(createElement(AcceptanceBlock, {
        task: { acceptance: [{ id: 'c1', text: 'Критерий один', covers: ['R1', 'R3'] }], evidence: [] },
      }));
    });
    expect(host.querySelector('[data-testid="acceptance-covers"]')!.textContent).toContain('R1');
    expect(host.querySelector('[data-testid="acceptance-covers"]')!.textContent).toContain('R3');
    // Просмотр неинтерактивен: ни одной кнопки-выбора
    expect(host.querySelectorAll('button')).toHaveLength(0);
  });

  it('мобильная ветка: цель чипа ≥40×40, ряд переносится (нет горизонтального переполнения)', async () => {
    m.mobile = true;
    m.store = [EPIC];
    const { host } = await mount(stepTask(), async () => ({}));
    const chip = rChip(host, 'R1')!;
    const style = chip.getAttribute('style') ?? '';
    expect(style).toContain('min-width:40px');
    expect(style).toContain('min-height:40px');
    const picker = host.querySelector('[data-testid="covers-picker"]')!;
    expect(picker.getAttribute('style') ?? '').toContain('flex-wrap:wrap');
  });
});

describe('LateCoversSave', () => {
  it('двойной клик по «Готово» — один запрос', async () => {
    m.store = [EPIC];
    const d = deferred();
    const onSave = vi.fn(() => d.promise);
    const { host } = await mount(stepTask(), onSave);
    await clickEl(doneBtn(host));
    // Во время сохранения кнопка заблокирована
    expect(doneBtn(host).hasAttribute('disabled')).toBe(true);
    await clickEl(doneBtn(host));
    expect(onSave).toHaveBeenCalledTimes(1);
    await act(async () => { d.resolve({}); });
  });

  it('смена A на B до ответа: B открыта, связи A не перенесены, ответ A не закрывает B', async () => {
    m.store = [EPIC];
    const d = deferred();
    const onSave = vi.fn(() => d.promise);
    const taskA = stepTask({
      id: 'tA', title: 'Задача A',
      acceptance: [{ id: 'c1', text: 'Критерий A', covers: ['R1'] }],
    });
    const { host, rerender } = await mount(taskA, onSave);
    expect(rChip(host, 'R1')!.getAttribute('aria-pressed')).toBe('true');
    await clickEl(doneBtn(host));
    // Сохранение A ещё идёт — переходим к задаче B (та же форма, другой prop;
    // в проде панель монтирует форму по key={task.id}, здесь проверяем защиту самой формы)
    const taskB = stepTask({
      id: 'tB', title: 'Задача B', featureId: 'ep1',
      acceptance: [{ id: 'c1', text: 'Критерий B' }],
    });
    await rerender(taskB);
    // Ответ A приходит после перехода
    await act(async () => { d.resolve({}); await Promise.resolve(); });
    // B открыта: форма живёт, критерий B на месте, замок сохранения не A-инский
    expect(host.textContent).toContain('Критерий B');
    expect(doneBtn(host).hasAttribute('disabled')).toBe(false);
    expect(host.textContent).not.toContain('Не удалось сохранить');
    // Связи A не перенесены: у B критерий без covers — R1 не выбран
    expect(rChip(host, 'R1')!.getAttribute('aria-pressed')).toBe('false');
  });

  it('старый 400 после перехода к B: ошибка A на экран B не ложится, замок B не снимает', async () => {
    m.store = [EPIC];
    const calls = [deferred(), deferred()];
    let i = 0;
    const onSave = vi.fn(() => calls[i++].promise);
    const taskA = stepTask({ id: 'tA', title: 'Задача A' });
    const { host, rerender } = await mount(taskA, onSave);
    await clickEl(doneBtn(host)); // сохранение A идёт (calls[0])
    // Переход к B и его собственное сохранение (calls[1] тоже в полёте)
    const taskB = stepTask({ id: 'tB', title: 'Задача B', featureId: 'ep1', acceptance: [{ id: 'c1', text: 'Критерий B' }] });
    await rerender(taskB);
    await clickEl(doneBtn(host));
    expect(onSave).toHaveBeenCalledTimes(2);
    // Устаревший отказ A приходит, пока сохранение B ещё в полёте
    await act(async () => {
      calls[0].reject(new Error('covers: неизвестное требование R7'));
      await Promise.resolve();
    });
    // Ошибка A на экран B не попала
    expect(host.textContent).not.toContain('R7');
    // Замок B не снят чужим ответом: кнопка всё ещё заблокирована
    expect(doneBtn(host).hasAttribute('disabled')).toBe(true);
    await act(async () => { calls[1].resolve({}); await Promise.resolve(); });
    expect(doneBtn(host).hasAttribute('disabled')).toBe(false);
  });

  it('400 без перехода: ошибка видна, ввод сохранён', async () => {
    m.store = [EPIC];
    const onSave = vi.fn(async () => { throw new Error('covers: неизвестное требование R5'); });
    const { host } = await mount(stepTask(), onSave);
    await typeIn(titleInput(host), 'Заголовок после правки');
    await clickEl(rChip(host, 'R2')!);
    await clickEl(doneBtn(host));
    // Ошибка показана у формы
    expect(host.textContent).toContain('covers: неизвестное требование R5');
    // Ввод сохранён: заголовок и выбор на месте, форма не закрыта
    expect(titleInput(host)!.value).toBe('Заголовок после правки');
    expect(rChip(host, 'R2')!.getAttribute('aria-pressed')).toBe('true');
    expect(doneBtn(host).hasAttribute('disabled')).toBe(false);
  });
});