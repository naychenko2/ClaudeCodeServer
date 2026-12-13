// M2-W2T (фича b1bbcf43, шаг M2-W2T): мобильный поток «календарь → задача» без
// обязательного жеста — создание из календаря и возврат с восстановлением дня,
// фильтра и прокрутки; перенос в колонку (включая пустые) кнопкой шторки;
// настройка колонок с мобильной доски; завершение не обходит серверный гейт
// свидетельств (detailDone/moveDone/boardDone); гонки taskRace (двойной тап,
// поздний отказ, откат, сохранение ввода). Окружение — node + linkedom (образец —
// CalendarTaskScreen.test и mobileBoard.test): стор задач НАСТОЯЩИЙ (lib/tasks
// без мока), моки — только границы api/signalr/idb/toast.
//
// Мутации (имена для отчёта, M2-W2T taskRace/c4):
//  1. Снять защиту версии в MoveToColumnSheet (обе сверки `if (seq !== seqRef.current) return;`
//     в then/catch) → краснеет «A→B и поздний отказ A не откатывают B».
//  2. Снять откат отказа (`void reloadTasks();` из catch MoveToColumnSheet)
//     → краснеет «отказ откатывает своё перемещение».
//  3. Снять in-flight guard (`if (inflightRef.current === col.id) return;`)
//     → краснеет «два тапа по одной колонке — 1 запрос».
//  4. Вернуть в CalendarPage ternary (ветка календаря размонтируется при карточке)
//     → краснеет «после возврата день, фильтр и прокрутка равны исходным».
//  5. Снять status из dto MoveToColumnSheet → краснеет «moveDone: переход в done
//     несёт status — гейт свидетельств не обходится».
//  6. Снять seq-сверку записи стора (lib/tasks.ts updateTask: сделать upsertOpened
//     безусловным) → краснеют обе пробы позднего успеха (R-M2-W2Tд):
//     «стор остаётся в B» (шторка) и «стор остаётся в B (без seq в компоненте)» (детали).
//  7. Снять seq-сверку в OfflineError-ветке updateTask (lib/tasks.ts: убрать
//     `if (isLatestMutation(taskId, seq))` перед updateTaskOffline) → краснеет
//     «поздний OfflineError устаревшей акции не уносит старые данные» (M2-W2Tд-2,
//     блокер 1): стор и очередь уходят в устаревший dto A.
//  8. Вернуть обходную запись ответа в стор шторкой (MoveToColumnSheet:
//     `if (updated) upsertTaskLocal(updated)` в .then) → краснеет «поздний успех
//     переноса не пишется в стор обходным путём» (M2-W2Tд-2, блокер 3).
//  9. Снять сверку после отказа в деталях (TaskDetailsPane.setStatus: убрать
//     `void reloadTasks()` из catch) → краснеет «отказ более новой акции согласует
//     стор с сервером» (M2-W2Tд-2, блокер 2).
//  10. Снять регистрацию удаления в гейте (lib/tasks.ts deleteTask: убрать
//     beginMutation и seq-сверку) → краснеет «поздний успех перетаскивания не
//     воскрешает удалённую задачу» (M2-W2Tд-3, блокер).
//  11. Снять tombstone (lib/tasks.ts: в remove убрать _deletedTombstones.add,
//     в upsert/upsertOpened — проверки _deletedTombstones.has) → краснеет
//     «поздний успех правки после удаления не воскрешает задачу (tombstone)»
//     (M2-W2Tд-4, блокер).
//  12. Не снимать след при возврате с сервера (lib/tasks.ts reloadTasks: убрать
//     `for (const t of _tasks) _deletedTombstones.delete(t.id)`) → краснеет
//     «офлайн-удаление с провалом enqueue: после reload мутации и realtime
//     применяются» (M2-W2Tд-5, блокер). Гидрация снапшота — проба в
//     lib/__tests__/tasksFullLru.test.ts («задача в снапшоте — tombstone снят»).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { parseHTML } from 'linkedom';
import type { Task } from '../../../types';

// === Состояние mock-границы (vi.hoisted — factories моков видят его до импортов) ===
const m = vi.hoisted(() => ({
  // «Сервер»: список задач — источник reloadTasks и начальной загрузки
  serverTasks: [] as Record<string, unknown>[],
  projects: [] as Record<string, unknown>[],
  groups: [] as Record<string, unknown>[],
  // Режим update: 'auto' — применить dto к серверу и вернуть; 'deferred' — отложенный ответ
  updateMode: 'auto' as 'auto' | 'deferred',
  updateCalls: [] as { id: string; dto: Record<string, unknown> }[],
  deferreds: [] as { resolve: (t: unknown) => void; reject: (e: Error) => void }[],
  createCalls: [] as { projectId: string | null; dto: Record<string, unknown> }[],
  deleteCalls: [] as string[],
  // Режим delete: 'auto' — удалить сразу; 'deferred' — отложенный ответ (проба
  // «удаление в полёте», M2-W2Tд-4)
  deleteMode: 'auto' as 'auto' | 'deferred',
  deleteDeferreds: [] as { resolve: () => void; reject: (e: Error) => void }[],
  // Счётчики запросов к проектам: фиктивный проект = любой запрос по id проекта
  projectGetCalls: [] as string[],
  membersListCalls: [] as string[],
  boardColumnsCalls: [] as { projectId: string; columns: Record<string, unknown>[] }[],
  toasts: [] as { title: string; body: string; kind: string }[],
  // Очередь outbox на Map: по умолчанию пуста (как раньше), наполняет её только
  // проба «поздний OfflineError» (M2-W2Tд-2, блокер 1)
  outbox: new Map<string, { taskId: string; kind: string; dto: Record<string, unknown> }>(),
  // Сбой записи в очередь (квота IDB): проба «офлайн-удаление с провалом
  // enqueue» (M2-W2Tд-5, блокер) — op не сохраняется, тост «Не сохранено»
  failOutboxPut: false,
  nextId: 100,
}));

// dto → задача сервера (зеркало полей UpdateTaskDto, которые трогает наш проход)
function applyDtoToServer(t: Record<string, unknown>, dto: Record<string, unknown>): Record<string, unknown> {
  const next = { ...t };
  const put = (k: string, v: unknown) => { if (v !== undefined) next[k] = v; };
  put('title', dto.title);
  put('priority', dto.priority);
  put('assignee', dto.assignee);
  put('status', dto.status);
  put('columnId', typeof dto.columnId === 'string' && dto.columnId === '' ? null : dto.columnId);
  put('dueDate', dto.dueDate === '' ? null : dto.dueDate);
  put('dueTime', dto.dueTime === '' ? null : dto.dueTime);
  put('reminderMinutes', dto.reminderMinutes === -1 ? null : dto.reminderMinutes);
  const rec = dto.recurrence as { type?: string } | undefined;
  if (dto.recurrence !== undefined) {
    put('recurrence', rec && rec.type && rec.type !== 'none' ? rec : null);
  }
  put('subtasks', dto.subtasks);
  put('labels', dto.labels);
  put('description', dto.description);
  put('resultMarkdown', dto.resultMarkdown);
  put('personaId', typeof dto.personaId === 'string' && dto.personaId === '' ? null : dto.personaId);
  next.updatedAt = new Date().toISOString();
  return next;
}

vi.mock('../../../lib/api', () => ({
  api: {
    tasks: {
      listAll: async () => m.serverTasks.map(t => ({ ...t })),
      get: async (id: string) => {
        const t = m.serverTasks.find(x => x.id === id);
        if (!t) throw new Error('404');
        return { ...t };
      },
      create: async (projectId: string | null, dto: Record<string, unknown>) => {
        m.createCalls.push({ projectId, dto });
        const t: Record<string, unknown> = {
          id: `srv-${m.nextId++}`,
          title: dto.title, status: 'todo', priority: dto.priority ?? 'medium',
          assignee: dto.assignee ?? 'me', projectId: projectId ?? '',
          dueDate: dto.dueDate ?? null, dueTime: dto.dueTime ?? null,
          reminderMinutes: null, recurrence: null, personaId: dto.personaId ?? null,
          linkedFiles: [], subtasks: [], labels: [], order: 0,
          createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        };
        m.serverTasks.push(t);
        return { ...t };
      },
      update: (id: string, dto: Record<string, unknown>) => {
        m.updateCalls.push({ id, dto });
        if (m.updateMode === 'deferred') {
          return new Promise((resolve, reject) => {
            m.deferreds.push({ resolve, reject });
          });
        }
        const idx = m.serverTasks.findIndex(t => t.id === id);
        const next = applyDtoToServer(m.serverTasks[idx] ?? {}, dto);
        m.serverTasks[idx] = next;
        return Promise.resolve({ ...next });
      },
      delete: (id: string) => {
        m.deleteCalls.push(id);
        if (m.deleteMode === 'deferred') {
          return new Promise<void>((resolve, reject) => {
            m.deleteDeferreds.push({
              // успех также убирает с «сервера»: стор к этому моменту уже
              // потребил удаление по realtime (проба M2-W2Tд-4)
              resolve: () => { m.serverTasks = m.serverTasks.filter(t => t.id !== id); resolve(); },
              reject,
            });
          });
        }
        m.serverTasks = m.serverTasks.filter(t => t.id !== id);
        return Promise.resolve();
      },
      search: async () => [],
      featuresIndex: async () => ({ features: [], chats: {} }),
      execute: async () => ({}),
      aiClassify: async () => ({ labels: [], priority: 'medium' }),
      aiFindDuplicate: async () => ({ duplicateId: null }),
      aiDescription: async () => ({ description: '' }),
      aiSubtasks: async () => ({ subtasks: [] }),
    },
    projects: {
      list: async () => m.projects.map(p => ({ ...p })),
      // ЛЮБОЙ запрос по id проекта — признак «фиктивного проекта» в проходе
      get: async (id: string) => { m.projectGetCalls.push(id); throw new Error('not found'); },
      updateBoardColumns: async (projectId: string, columns: Record<string, unknown>[]) => {
        m.boardColumnsCalls.push({ projectId, columns: columns.map(c => ({ ...c })) });
        const p = m.projects.find(x => x.id === projectId) as
          { id: string; boardColumns?: Record<string, unknown>[] } | undefined;
        if (p) p.boardColumns = columns;
        return { ...(p ?? { id: projectId }), boardColumns: columns };
      },
      members: {
        list: async (id: string) => {
          m.membersListCalls.push(id);
          return { owner: { userId: 'u-me', displayName: 'Я' }, members: [], myRole: undefined };
        },
      },
    },
    projectGroups: { list: async () => m.groups.map(g => ({ ...g })) },
    personas: { list: async () => [] },
    specialties: { list: async () => [] },
    models: { preview: async () => null },
    chats: { get: async () => ({ id: 'x', name: 'Чат' }) },
    auth: { me: async () => { throw new Error('no auth'); } },
  },
}));
// Хендлеры стора перехватываются: проба M2-W2Tд-4 стреляет realtime task_changed
const rt = vi.hoisted(() => ({ handlers: [] as ((msg: Record<string, unknown>) => void)[] }));
vi.mock('../../../lib/signalr', () => ({
  joinUser: async () => {},
  onMessage: (fn: (msg: Record<string, unknown>) => void) => { rt.handlers.push(fn); return () => {}; },
  onReconnected: () => () => {},
  onProjectMembersChanged: () => () => {},
}));
vi.mock('../../../lib/idb', () => ({
  idbGet: async () => undefined, idbSet: async () => {}, idbClear: async () => {},
  idbKeys: async () => [], idbDelete: async () => {},
  // outbox — Map из m: по умолчанию пуст, запись идёт через enqueue реального
  // taskOutbox (проба «поздний OfflineError», M2-W2Tд-2)
  outboxAll: async () => [...m.outbox.values()],
  outboxGet: async (id: string) => m.outbox.get(id),
  outboxPut: async (op: { taskId: string }) => {
    if (m.failOutboxPut) throw new Error('quota');   // сбой записи (M2-W2Tд-5)
    m.outbox.set(op.taskId, op);
  },
  outboxDelete: async (id: string) => { m.outbox.delete(id); },
}));
vi.mock('../../../lib/toast', () => ({
  showToast: (title: string, body = '', kind = 'info') => {
    m.toasts.push({ title, body, kind });
  },
}));
vi.mock('../../../components/HubHeader', () => ({ HubHeader: () => null }));
vi.mock('../../TaskDetailsModal', () => ({ TaskDetailsModal: () => null }));
vi.mock('../../chatContext/useContextButton', () => ({
  useContextButton: () => ({ available: false, inContext: false, title: '', toggle: () => {} }),
}));
// Реестр подсистем тянет реестры фич и module federation — для формы правки нужен
// только useSlotItem (отсутствующий слот редактора = обычный textarea)
vi.mock('../../../lib/subsystems/registry', () => ({ useSlotItem: () => null }));
vi.mock('../../../components/MarkdownViewer', async () => {
  const { createElement: h } = await import('react');
  return { MarkdownViewer: () => h('div', { 'data-testid': 'md-viewer' }) };
});

// === Окружение linkedom: 360 — телефонный портрет (useIsMobile честно по ширине) ===
const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(win, {
  matchMedia: (query: string) => {
    const mm = /max-width:\s*(\d+)px/.exec(query);
    return {
      matches: mm ? 360 <= Number(mm[1]) : true,
      media: query,
      addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {},
    };
  },
  innerWidth: 360,
  innerHeight: 740,
  location: { origin: 'http://localhost:5000', href: 'http://localhost:5000/#/calendar', hash: '#/calendar' },
  history: { pushState: () => {}, replaceState: () => {}, state: null },
});
(doc as unknown as { oninput?: unknown }).oninput = null;
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('KeyboardEvent', win.KeyboardEvent);
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
// «Я — владелец»: пара токен+id из одного хранилища (readStoredUserId)
const sstore = new Map<string, string>([['cc_token', 't'], ['cc_user_id', 'u-me']]);
vi.stubGlobal('sessionStorage', {
  getItem: (k: string) => sstore.get(k) ?? null,
  setItem: (k: string, v: string) => { sstore.set(k, String(v)); },
  removeItem: (k: string) => { sstore.delete(k); },
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Динамические импорты ПОСЛЕ стабов (react-dom вычисляет canUseDOM на загрузке)
const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { CalendarPage } = await import('../CalendarPage');
const { TaskDetailsPane } = await import('../TaskDetailsPane');
const { MoveToColumnSheet } = await import('../MoveToColumnSheet');
const { TasksPanel } = await import('../TasksPanel');
const { TaskBoard, applyBoardDrop } = await import('../board/TaskBoard');
const { BoardColumnsDialog } = await import('../board/BoardColumnsDialog');
const { reloadTasks, getTaskById, todayIso, addDaysIso, updateTask, deleteTask, ensureTasksLoaded } = await import('../../../lib/tasks');
const { setOnline, OfflineError } = await import('../../../lib/offline');
const { drainTaskOutbox } = await import('../../../lib/taskOutbox');
type ReactEl = import('react').ReactElement;

// === Фикстуры и хелперы ===
const TOMORROW = addDaysIso(todayIso(), 1);

function task(over: Record<string, unknown> = {}): Task {
  return {
    id: 't-1', title: 'Задача', status: 'todo', priority: 'medium', assignee: 'me',
    projectId: '', linkedFiles: [], subtasks: [], labels: [], order: 0,
    createdAt: '2026-12-01T10:00:00Z', updatedAt: '2026-12-01T10:00:00Z',
    ...over,
  } as unknown as Task;
}

// Заголовки месяцев — копия массива CalendarMonth.MONTHS (формат `${MONTHS[m]} ${year}`)
const MONTHS = ['Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь',
  'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь'];
function monthTitle(offset: number): string {
  const [y, mo] = todayIso().split('-').map(Number);
  const d = new Date(y, mo - 1 + offset, 1);
  return `${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}

const ROOTS: { unmount: () => void }[] = [];
async function renderNode(node: ReactEl) {
  // Один вид на тест: предыдущий монтаж размонтируем — иначе запросы по документу
  // ловят старый DOM (чипы прошлой доски, вторую «Готово»)
  while (ROOTS.length) {
    const prev = ROOTS.pop()!;
    act(() => { prev.unmount(); });
  }
  doc.getElementById('root')!.innerHTML = '';
  const host = doc.getElementById('root')!.appendChild(doc.createElement('div'));
  const root = createRoot(host as never);
  ROOTS.push(root);
  await act(async () => {
    root.render(node);
    // Эффекты монтирования + промисы загрузки (listAll)
    for (let i = 0; i < 8; i++) await Promise.resolve();
  });
  return host;
}

const buttons = () => [...doc.querySelectorAll('button')] as HTMLElement[];
const byText = (t: string, exact = false) =>
  buttons().find(b => {
    const s = (b.textContent ?? '').trim();
    return exact ? s === t : s.includes(t);
  });
const click = async (el: HTMLElement | undefined, name = '?') => {
  expect(el, `элемент «${name}» найден`).toBeTruthy();
  await act(async () => { el!.click(); });
};
// Ввод в контролируемый input/textarea через прототипный сеттер + input-событие
const typeIn = async (el: HTMLInputElement, value: string) => {
  const proto = (el as unknown as { constructor: { prototype: object } }).constructor.prototype;
  const desc = Object.getOwnPropertyDescriptor(proto, 'value');
  if (desc?.set) desc.set.call(el, value); else el.value = value;
  await act(async () => { el.dispatchEvent(new win.Event('input', { bubbles: true })); });
};
const errorsOf = () => m.toasts.filter(t => t.kind === 'error');
const backBtn = () => doc.querySelector('[aria-label="Назад к списку"]') as HTMLElement | null;

// Посев «сервера»: список + синхронизация стора (reloadTasks — единственная точка)
async function seed(tasks: Record<string, unknown>[]) {
  m.serverTasks = tasks;
  await act(async () => { await reloadTasks(); });
}
// Мобильный Chip (soft-вариант) — <span onClick>, не кнопка: ищем точный текст по
// всем элементам; берём последнее совпадение (портал шторки/модалки ниже экрана в DOM)
const clickTextEl = async (t: string, name: string) => {
  const els = [...doc.querySelectorAll('span,button,div')]
    .filter(e => (e.textContent ?? '').trim() === t);
  expect(els.length, `элемент «${name}» найден`).toBeGreaterThan(0);
  const el = els[els.length - 1] as HTMLElement;
  await act(async () => { el.click(); });
};

beforeEach(async () => {
  m.updateMode = 'auto';
  m.updateCalls.length = 0; m.deferreds.length = 0;
  m.createCalls.length = 0; m.deleteCalls.length = 0;
  m.deleteMode = 'auto'; m.deleteDeferreds.length = 0;
  m.projectGetCalls.length = 0; m.membersListCalls.length = 0;
  m.boardColumnsCalls.length = 0; m.toasts.length = 0;
  m.nextId = 100;
  // Очередь и связь восстанавливаются на каждый тест (проба «поздний OfflineError»
  // выключает setOnline и наполняет Map)
  m.outbox.clear();
  m.failOutboxPut = false;
  setOnline(true);
  // Стор синхронизируется с «сервером» каждого теста (reloadTasks — публичный API)
  await act(async () => { await reloadTasks(); });
});
afterEach(() => {
  while (ROOTS.length) {
    const r = ROOTS.pop()!;
    act(() => { r.unmount(); });
  }
  // Модалки/шторки рендерятся порталом в body — чистим целиком
  doc.body.innerHTML = '<div id="root"></div>';
});

// ============================================================================
// c1: календарь → создание → правка → возврат
// ============================================================================
describe('M2-W2T c1: создание и правка из календаря, возврат без потери контекста', () => {
  it('создать из FAB, открыть из повестки, изменить срок/повтор/ответственного/подзадачу/результат; после возврата день, фильтр и прокрутка равны исходным', async () => {
    await seed([task({ id: 'a', title: 'Задача возврата', dueDate: todayIso() }) as never]);
    m.projects = [
      { id: 'p1', name: 'Проект один', groupId: 'g1' },
      { id: 'p2', name: 'Проект два' },
    ];
    // Цвет группы — данные фильтра, не UI-стиль (гейт design/no-raw-color про .tsx-вёрстку)
    // eslint-disable-next-line design/no-raw-color
    m.groups = [{ id: 'g1', name: 'Группа один', color: '#888888', order: 0 }];
    await renderNode(createElement(CalendarPage, {
      auth: {} as never, onLogout: () => {}, onHubTab: () => {}, onOpenTask: () => {},
    }));

    // Фильтр «Без группы» — активный чип
    await click(byText('Без группы'), 'чип «Без группы»');
    // Вид «Календарь» (месяц)
    await click(byText('Календарь', true), 'сегмент «Календарь»');
    expect(doc.body.textContent).toContain(monthTitle(0));

    // Навигация месяца: вперёд и обратно — заголовок возвращается
    const nav = (label: string) => buttons().find(b => b.getAttribute('aria-label') === label);
    await click(nav('Вперёд'), '«Вперёд»');
    expect(doc.body.textContent).toContain(monthTitle(1));
    await click(nav('Назад'), '«Назад»');
    expect(doc.body.textContent).toContain(monthTitle(0));

    // Прокрутка списка — «исходная» позиция
    const sc = doc.querySelector('[data-testid="cal-scroll"]') as HTMLElement;
    expect(sc, 'скролл-контейнер календаря').toBeTruthy();
    sc.scrollTop = 150;

    // Создание из календаря: FAB → шторка → срок «Сегодня» → название → «Создать задачу»
    await click(buttons().find(b => b.getAttribute('title') === 'Новая задача'), 'FAB «+»');
    await clickTextEl('Сегодня', 'чип срока «Сегодня»');
    await typeIn(doc.querySelector('input[placeholder="Что нужно сделать?"]') as HTMLInputElement,
      'Создана из календаря');
    await click(byText('Создать задачу'), '«Создать задачу»');
    expect(m.createCalls).toHaveLength(1);
    expect(m.createCalls[0].projectId).toBeNull(); // личная задача — не фиктивный проект

    // Задача появилась в повестке выбранного дня (сегодня)
    const rowBtn = buttons().find(b => (b.textContent ?? '').includes('Создана из календаря'));
    expect(rowBtn, 'созданная задача в повестке дня').toBeTruthy();

    // Открытие задачи из календаря — вложенный экран (не модалка)
    await click(rowBtn, 'строка созданной задачи');
    expect(backBtn(), 'шапка вложенного экрана').toBeTruthy();

    // Правка: срок → «Завтра», повтор → «Ежедневно», ответственный → AI,
    // подзадача, результат
    await click(byText('Изменить'), '«Изменить»');
    await click(byText('Завтра', true), 'чип срока «Завтра»');
    await click(byText('Ежедневно', true), 'повтор «Ежедневно»');
    await click(buttons().find(b => (b.textContent ?? '').includes('Задача на вас')), 'пикер исполнителя');
    await click(doc.querySelector('[data-testid="opt-ai"]') as HTMLElement, 'исполнитель AI');
    await typeIn(doc.querySelector('input[placeholder="Добавить подзадачу"]') as HTMLInputElement,
      'Подзадача один');
    await click(buttons().find(b => b.getAttribute('title') === 'Добавить'), 'добавить подзадачу');
    await click(byText('Редактировать', true), 'результат → «Редактировать»');
    await typeIn(doc.querySelector('textarea[placeholder="Итог выполнения (markdown)…"]') as HTMLInputElement,
      'Итог проверки');
    await click(byText('Готово', true), '«Готово» (сохранить форму)');

    // dto ушло один раз и со всеми изменёнными полями
    expect(m.updateCalls).toHaveLength(1);
    expect(m.updateCalls[0].dto).toMatchObject({
      dueDate: TOMORROW,
      recurrence: { type: 'daily', interval: 1 },
      assignee: 'claude',
      resultMarkdown: 'Итог проверки',
    });
    const subs = m.updateCalls[0].dto.subtasks as { title: string }[];
    expect(subs.map(s => s.title)).toEqual(['Подзадача один']);

    // Возврат: день (месяц), фильтр и прокрутка — исходные
    await click(backBtn()!, '«назад» из карточки');
    expect(doc.body.textContent).toContain(monthTitle(0));
    expect((doc.querySelector('[data-testid="cal-scroll"]') as HTMLElement).scrollTop).toBe(150);
    // Чип «Без группы» по-прежнему активен (признак — font-weight 700, как в
    // calendarSharedFilterPage.test)
    expect((byText('Без группы', true)?.getAttribute('style') ?? ''))
      .toMatch(/font-weight:\s*700/);
    // Задача возврата (срок сегодня) по-прежнему в повестке — selectedDay не слетел
    expect(doc.body.textContent).toContain('Задача возврата');

    // Личный календарь — 0 запросов к фиктивному проекту
    expect(m.projectGetCalls, 'запросов к фиктивному проекту').toHaveLength(0);
    expect(m.membersListCalls, 'запросов списка участников').toHaveLength(0);
  });

  it('удаление: до подтверждения 0 запросов, после — 1', async () => {
    await seed([task({ id: 'd1', title: 'Удалить меня' }) as never]);
    await renderNode(createElement(TaskDetailsPane, {
      task: getTaskById('d1')!, isMobile: true, onDeleted: () => {},
    }));
    await click(buttons().find(b => b.getAttribute('title') === 'Удалить задачу'), 'корзина в шапке');
    expect(doc.body.textContent).toContain('Удалить задачу?');
    expect(m.deleteCalls, 'до подтверждения — 0 запросов').toHaveLength(0);
    // Подтверждение
    await click(byText('Удалить', true), '«Удалить» в подтверждении');
    expect(m.deleteCalls).toHaveLength(1);
    expect(m.deleteCalls[0]).toBe('d1');
    // Задача исчезла из стора, модалка закрыта
    expect(getTaskById('d1')).toBeUndefined();
    expect(doc.body.textContent).not.toContain('Удалить задачу?');
  });
});

// ============================================================================
// c2: колонки, читатель, личный календарь
// ============================================================================
describe('M2-W2T c2: перенос в пустую колонку, настройка колонок, права', () => {
  const COLS = [
    { id: 'c-todo', name: 'К выполнению', category: 'todo' as const },
    { id: 'c-draft', name: 'Черновик', category: 'todo' as const },   // пустая колонка
    { id: 'c-done', name: 'Готово', category: 'done' as const },
  ];

  it('шторка перечисляет колонки в порядке доски, включая пустые; перенос кнопкой — 1 изменение с её id', async () => {
    await seed([task({ id: 'mv', projectId: 'p-move', columnId: 'c-todo' }) as never]);
    m.updateMode = 'deferred';
    const onDeleted = vi.fn();
    await renderNode(createElement(TaskDetailsPane, {
      task: getTaskById('mv')!, project: { id: 'p-move', name: 'Доска', boardColumns: COLS },
      isMobile: true, onDeleted,
    }));
    // Строка «Колонка» — тап открывает шторку
    await click(buttons().find(b => (b.textContent ?? '').includes('Колонка')), 'строка «Колонка»');
    const sheet = doc.querySelector('[data-testid="move-column-list"]');
    expect(sheet, 'шторка «Переместить в…»').toBeTruthy();
    const rows = [...sheet!.querySelectorAll('[role="radio"]')] as HTMLElement[];
    // Порядок — по id колонок доски, включая пустые
    expect(rows).toHaveLength(3);
    expect(rows[0].textContent).toContain('К выполнению');
    expect(rows[1].textContent).toContain('Черновик');
    expect(rows[2].textContent).toContain('Готово');
    expect(rows[0].getAttribute('aria-checked')).toBe('true');

    // Перенос в пустую колонку «Черновик» (та же категория — status не едет)
    await click(rows.find(r => (r.textContent ?? '').includes('Черновик')), '«Черновик»');
    expect(m.updateCalls).toHaveLength(1);
    expect(m.updateCalls[0].dto).toEqual({ columnId: 'c-draft' });
    // Оптимистично карточка уже в новой колонке
    expect(getTaskById('mv')!.columnId).toBe('c-draft');
    await act(async () => { m.deferreds[0].resolve({ ...getTaskById('mv')!, columnId: 'c-draft' }); });
    expect(m.toasts.some(t => t.title === 'Перенесено')).toBe(true);
  });

  it('мобильная доска: кнопка настройки 40×40 зовёт редактор; после настройки порядок = сохранённому', async () => {
    await seed([task({ id: 'cb', projectId: 'p-cols', columnId: 'a' }) as never]);
    const project = { id: 'p-cols', name: 'Колонки', boardColumns: [
      { id: 'a', name: 'Первые', category: 'todo' as const },
      { id: 'b', name: 'В работе', category: 'inProgress' as const },
      { id: 'c', name: 'Финиш', category: 'done' as const },
    ] };
    m.projects = [project];
    const onEditColumns = vi.fn();
    await renderNode(createElement(TasksPanel, {
      project, selectedTaskId: null, onSelect: () => {}, isMobile: true, onEditColumns,
    }));
    await click(byText('Доска', true), 'сегмент «Доска»');
    const settings = doc.querySelector('[data-testid="board-columns-settings"]') as HTMLElement;
    expect(settings, 'кнопка настройки колонок').toBeTruthy();
    const st = settings.getAttribute('style') ?? '';
    expect(st).toMatch(/width:\s*40px/);
    expect(st).toMatch(/height:\s*40px/);
    await click(settings, 'кнопка настройки');
    expect(onEditColumns).toHaveBeenCalledTimes(1);

    // Редактор колонок (мобильная раскладка): «Финиш» выше → порядок [a, c, b]
    const onSaved = vi.fn();
    await renderNode(createElement(BoardColumnsDialog, {
      projectId: 'p-cols', columns: project.boardColumns, onSaved, onClose: () => {},
    }));
    const finInput = [...doc.querySelectorAll('input')]
      .find(i => i.value === 'Финиш') as HTMLInputElement;
    expect(finInput, 'строка «Финиш»').toBeTruthy();
    const rowBox = finInput.parentElement!.parentElement!;
    await click(rowBox.querySelector('button[title="Выше"]') as HTMLElement, '«Выше» у «Финиш»');
    await click(byText('Сохранить', true), '«Сохранить»');
    expect(m.boardColumnsCalls).toHaveLength(1);
    expect(m.boardColumnsCalls[0].columns.map(c => c.id)).toEqual(['a', 'c', 'b']);
    expect(onSaved).toHaveBeenCalledTimes(1);

    // Доска с сохранённым порядком: чипы ровно в нём
    await renderNode(createElement(TaskBoard, {
      tasks: [task({ id: 'cb', projectId: 'p-cols', columnId: 'a' })],
      columns: m.boardColumnsCalls[0].columns as never,
      projectsById: new Map(), onOpenTask: () => {}, isMobile: true,
      quickAddProjectId: 'p-cols', scope: 'project' as const,
    }));
    const chips = [...doc.querySelectorAll('[aria-label="Колонки доски"] button')] as HTMLElement[];
    expect(chips.map(c => (c.textContent ?? '').replace(/\d+$/, '').trim()))
      .toEqual(['Первые', 'Финиш', 'В работе']);
  });

  it('читатель: 0 записей — контролы выключены, шторка не открывается, статус не кликается', async () => {
    await seed([task({ id: 'rd', projectId: 'p-read', columnId: 'c-todo' }) as never]);
    await renderNode(createElement(TaskDetailsPane, {
      task: getTaskById('rd')!, project: { id: 'p-read', name: 'Общий', myRole: 'reader' },
      isMobile: true, onDeleted: () => {},
    }));
    // Контролов правки нет вовсе
    expect(byText('Изменить')).toBeUndefined();
    expect(buttons().find(b => b.getAttribute('title') === 'Удалить задачу')).toBeUndefined();
    // Сегмент статуса — disabled; синтетический клик (linkedom его проходит) гасится ro-гейтом
    const doneBtn = byText('Готово', true);
    expect(doneBtn?.disabled).toBe(true);
    await act(async () => { doneBtn?.click(); });
    // Строка «Колонка» — не кнопка (шторка читателю не открыется)
    expect(buttons().find(b => (b.textContent ?? '').includes('Колонка'))).toBeUndefined();
    expect(doc.querySelector('[data-testid="move-column-list"]')).toBeNull();
    // 0 записей
    expect(m.updateCalls).toHaveLength(0);
    expect(m.deleteCalls).toHaveLength(0);
    expect(m.boardColumnsCalls).toHaveLength(0);
  });

  it('личный календарь: карточка личной задачи не делает запросов к проектам', async () => {
    await seed([task({ id: 'pers', title: 'Личная', dueDate: todayIso() }) as never]);
    await renderNode(createElement(CalendarPage, {
      auth: {} as never, onLogout: () => {}, onHubTab: () => {}, onOpenTask: () => {},
    }));
    await click(byText('Календарь', true), 'сегмент «Календарь»');
    await click(buttons().find(b => (b.textContent ?? '').includes('Личная')), 'строка повестки');
    expect(backBtn()).toBeTruthy();
    expect(m.projectGetCalls, 'фиктивный проект не запрашивается').toHaveLength(0);
    expect(m.membersListCalls).toHaveLength(0);
  });
});

// ============================================================================
// c3: завершение не обходит гейт свидетельств (detailDone/moveDone/boardDone)
// ============================================================================
describe('M2-W2T c3: detailDone/moveDone/boardDone — гейт свидетельств', () => {
  const DENY = 'Задачу нельзя закрывать: нет свидетельств по критериям приёмки (1 из 1) — c1: Проверено.';

  it('detailDone: без свидетельств задача не остаётся в done при отказе, причина видна; со свидетельством — принято один раз', async () => {
    await seed([task({ id: 'dd', projectId: 'p-g', acceptance: [{ id: 'c1', text: 'Проверено' }] }) as never]);
    m.updateMode = 'deferred';
    await renderNode(createElement(TaskDetailsPane, {
      task: getTaskById('dd')!, project: { id: 'p-g', name: 'Г' }, isMobile: true, onDeleted: () => {},
    }));
    // Тап «Готово» в сегменте статуса — запрос несёт status
    await click(byText('Готово', true), 'статус «Готово»');
    expect(m.updateCalls).toHaveLength(1);
    expect(m.updateCalls[0].dto).toEqual({ status: 'done' });
    // Отказ: тост-причина видна, задача в сторе остаётся «к выполнению»
    await act(async () => { m.deferreds[0].reject(new Error(DENY)); });
    expect(errorsOf().some(t => t.body.includes('нельзя закрывать'))).toBe(true);
    expect(getTaskById('dd')!.status).toBe('todo');

    // Со свидетельством: завершение принимается РОВНО один раз (двойной тап — один запрос)
    await seed([
      task({ id: 'dd', projectId: 'p-g', acceptance: [{ id: 'c1', text: 'Проверено' }] }) as never,
      task({
        id: 'dd2', projectId: 'p-g',
        acceptance: [{ id: 'c1', text: 'Проверено' }],
        evidence: [{ criterionId: 'c1', how: 'run_tests', result: '0 падений' }],
      }) as never,
    ]);
    await renderNode(createElement(TaskDetailsPane, {
      task: getTaskById('dd2')!, project: { id: 'p-g', name: 'Г' }, isMobile: true, onDeleted: () => {},
    }));
    const doneBtn = byText('Готово', true);
    await act(async () => { doneBtn!.click(); doneBtn!.click(); });
    // 1-я запись — отказ предыдущего случая; 2-я — единственный тап этой задачи
    expect(m.updateCalls).toHaveLength(2);
    await act(async () => { m.deferreds[1].resolve({ ...getTaskById('dd2')!, status: 'done' }); });
    expect(getTaskById('dd2')!.status).toBe('done');
  });

  it('moveDone: перенос в done-колонку несёт status; отказ не оставляет в done, причина видна; со свидетельством — принято', async () => {
    const cols = [
      { id: 'c-todo', name: 'К выполнению', category: 'todo' as const },
      { id: 'c-done', name: 'Готово', category: 'done' as const },
    ];
    await seed([task({
      id: 'md', projectId: 'p-md', columnId: 'c-todo', acceptance: [{ id: 'c1', text: 'Проверено' }],
    }) as never]);
    m.updateMode = 'deferred';
    const onClose = vi.fn();
    await renderNode(createElement(MoveToColumnSheet, { task: getTaskById('md')!, columns: cols, onClose }));
    await click([...doc.querySelectorAll('[role="radio"]')]
      .find(r => (r.textContent ?? '').includes('Готово')) as HTMLElement, '«Готово»');
    // Переход в done-колонку ОБЯЗАН нести status — без него гейт свидетельств на бэке
    // (TaskManager: EnsureClosable по смене status) не срабатывает вовсе
    expect(m.updateCalls[0].dto).toEqual({ columnId: 'c-done', status: 'done' });
    await act(async () => { m.deferreds[0].reject(new Error(DENY)); });
    expect(errorsOf().some(t => t.body.includes('нельзя закрывать'))).toBe(true);
    // Отказ откатил перемещение: стор — фактическое состояние сервера (c-todo/todo)
    expect(getTaskById('md')!.columnId).toBe('c-todo');
    expect(getTaskById('md')!.status).toBe('todo');
    expect(onClose, 'шторка открыта — выбор можно повторить').not.toHaveBeenCalled();

    // Со свидетельством — завершение принято
    await seed([
      task({ id: 'md', projectId: 'p-md', columnId: 'c-todo', acceptance: [{ id: 'c1', text: 'Проверено' }] }) as never,
      task({
        id: 'md2', projectId: 'p-md', columnId: 'c-todo',
        acceptance: [{ id: 'c1', text: 'Проверено' }],
        evidence: [{ criterionId: 'c1', how: 'run_tests', result: '0 падений' }],
      }) as never,
    ]);
    await renderNode(createElement(MoveToColumnSheet, { task: getTaskById('md2')!, columns: cols, onClose: () => {} }));
    await click([...doc.querySelectorAll('[role="radio"]')]
      .find(r => (r.textContent ?? '').includes('Готово')) as HTMLElement, '«Готово» (md2)');
    await act(async () => { m.deferreds[1].resolve({ ...getTaskById('md2')!, columnId: 'c-done', status: 'done' }); });
    expect(getTaskById('md2')!.status).toBe('done');
    expect(m.toasts.filter(t => t.title === 'Перенесено')).toHaveLength(1);
  });

  it('boardDone: бросок в done-колонку несёт status; отказ откатывает карточку, причина видна', async () => {
    await seed([task({ id: 'bd', projectId: 'p-bd', columnId: 'c-todo' }) as never]);
    m.updateMode = 'deferred';
    const doneCol = { id: 'c-done', name: 'Готово', category: 'done' as const };
    applyBoardDrop({
      activeTask: getTaskById('bd')!, destCol: doneCol, destColId: 'c-done',
      sourceLaneKey: undefined, destLaneKey: 'lane',
      destCards: [], overCardId: undefined,
      groupBy: 'none', assigneePeople: undefined, isProjectBoard: true,
    });
    // Оптимистично карточка в done...
    expect(getTaskById('bd')!.status).toBe('done');
    // ...но запрос несёт status — серверный гейт свидетельств срабатывает
    expect(m.updateCalls[0].dto).toMatchObject({ status: 'done', columnId: 'c-done' });
    // Отказ: причина видна, стор откатан перечитыванием из источника истины
    await act(async () => { m.deferreds[0].reject(new Error(DENY)); });
    expect(errorsOf().some(t => t.body.includes('нельзя закрывать'))).toBe(true);
    expect(getTaskById('bd')!.status).toBe('todo');
    expect(getTaskById('bd')!.columnId).toBe('c-todo');

    // Бросок внутри категории status не несёт — переход в done только колонкой не делается
    m.updateMode = 'auto';
    applyBoardDrop({
      activeTask: getTaskById('bd')!,
      destCol: { id: 'c-todo2', name: 'Другая', category: 'todo' as const },
      destColId: 'c-todo2', sourceLaneKey: undefined, destLaneKey: 'lane',
      destCards: [], overCardId: undefined,
      groupBy: 'none', assigneePeople: undefined, isProjectBoard: true,
    });
    expect(m.updateCalls[1].dto.status).toBeUndefined();
    expect(m.updateCalls[1].dto.columnId).toBe('c-todo2');
  });
});

// ============================================================================
// c4: taskRace — гонки двойных тапов
// ============================================================================
describe('M2-W2T c4: taskRace', () => {
  const COLS = [
    { id: 'c-todo', name: 'К выполнению', category: 'todo' as const },
    { id: 'c-prog', name: 'В работе', category: 'inProgress' as const },
    { id: 'c-done', name: 'Готово', category: 'done' as const },
  ];
  async function mountSheet(id: string) {
    const onClose = vi.fn();
    await renderNode(createElement(MoveToColumnSheet, { task: getTaskById(id)!, columns: COLS, onClose }));
    const row = (name: string) =>
      [...doc.querySelectorAll('[role="radio"]')]
        .find(r => (r.textContent ?? '').includes(name)) as HTMLElement;
    return { onClose, row };
  }

  beforeEach(() => { m.updateMode = 'deferred'; });

  it('два тапа по одной колонке — 1 запрос', async () => {
    await seed([task({ id: 'r1', projectId: 'p-r' }) as never]);
    const { row } = await mountSheet('r1');
    const r = row('В работе');
    // Два тапа в одном тике — до перерендера; guard in-flight гасит второй
    await act(async () => { r.click(); r.click(); });
    expect(m.updateCalls).toHaveLength(1);
    await act(async () => { m.deferreds[0].resolve({ ...getTaskById('r1')!, columnId: 'c-prog', status: 'inProgress' }); });
    expect(getTaskById('r1')!.columnId).toBe('c-prog');
  });

  it('A→B и поздний отказ A не откатывают B, ввод сохранён', async () => {
    await seed([task({ id: 'r2', projectId: 'p-r' }) as never]);
    const { onClose, row } = await mountSheet('r2');
    await click(row('В работе'), 'A');
    await click(row('Готово'), 'B');
    expect(m.updateCalls).toHaveLength(2);
    // B приходит раньше и побеждает
    await act(async () => {
      m.deferreds[1].resolve({ ...getTaskById('r2')!, columnId: 'c-done', status: 'done' });
    });
    expect(getTaskById('r2')!.columnId).toBe('c-done');
    expect(m.toasts.filter(t => t.title === 'Перенесено')).toHaveLength(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    // Поздний отказ A: не тостит, не перезагружает, B-колонку не откатывает
    await act(async () => { m.deferreds[0].reject(new Error('500 поздно')); });
    expect(errorsOf()).toHaveLength(0);
    expect(getTaskById('r2')!.columnId).toBe('c-done');
    expect(getTaskById('r2')!.status).toBe('done');
    // «Сервер» не тронут — если бы reload сработал, стор вернул бы исходную колонку
    expect((m.serverTasks[0] as { columnId?: string }).columnId).toBeUndefined();
  });

  it('A→B, ответ B, затем поздний успех A: стор остаётся в B (запись стора под seq)', async () => {
    await seed([task({ id: 'r5', projectId: 'p-r' }) as never]);
    const { row } = await mountSheet('r5');
    await click(row('В работе'), 'A');
    await click(row('Готово'), 'B');
    expect(m.updateCalls).toHaveLength(2);
    // B приходит раньше и побеждает — стор на B
    await act(async () => {
      m.deferreds[1].resolve({ ...getTaskById('r5')!, columnId: 'c-done', status: 'done' });
    });
    expect(getTaskById('r5')!.columnId).toBe('c-done');
    // Поздний успех A приходит последним. Seq компонента спасает только тост и
    // перезапись компонента; запись ВНУТРИ updateTask защищена номером мутации
    // стора — стор обязан остаться на B (R-M2-W2Tд)
    await act(async () => {
      m.deferreds[0].resolve({ ...getTaskById('r5')!, columnId: 'c-prog', status: 'inProgress' });
    });
    expect(getTaskById('r5')!.columnId).toBe('c-done');
    expect(getTaskById('r5')!.status).toBe('done');
    // Устаревший успех молчит: тост «Перенесено» ровно один (от ответа B)
    expect(m.toasts.filter(t => t.title === 'Перенесено')).toHaveLength(1);
  });

  // M2-W2Tд-3, блокер: трасса «перетаскивание (ответ в полёте) → удаление →
  // запоздавший успех переноса». Без регистрации удаления в гейте успех seq=1
  // оставался «последним», и upsertOpened возвращал удалённую задачу в стор
  // фантомной карточкой (сервер её удалил, рассылка deleted уже потреблена).
  it('поздний успех перетаскивания не воскрешает удалённую задачу (удаление в гейте)', async () => {
    await seed([task({ id: 'r8', projectId: 'p-r' }) as never]);
    const { row } = await mountSheet('r8');
    // Перетаскивание шторкой: ответ в полёте (updateMode deferred)
    await click(row('В работе'), 'перенос в «В работе»');
    expect(m.updateCalls).toHaveLength(1);
    // Пользователь удаляет задачу, пока перенос летит; удаление завершается раньше
    await act(async () => { await deleteTask('r8'); });
    expect(m.deleteCalls).toEqual(['r8']);
    expect(getTaskById('r8')).toBeUndefined();
    // Поздний успех перетаскивания: задача не возвращается фантомной карточкой
    await act(async () => {
      m.deferreds[0].resolve({ ...task({ id: 'r8', projectId: 'p-r' }), columnId: 'c-prog', status: 'inProgress' });
    });
    expect(getTaskById('r8')).toBeUndefined();
  });

  // Обратный порядок (c3): удаление после успешной правки — стор и очередь не
  // воскрешают удалённое; перечитывание с «сервера» не возвращает задачу.
  it('удаление после успешной правки: стор без задачи, очередь пуста, reload не воскрешает', async () => {
    m.updateMode = 'auto';
    await seed([task({ id: 'r9', projectId: 'p-r' }) as never]);
    await act(async () => { await updateTask('r9', { status: 'done' }); });
    expect(getTaskById('r9')!.status).toBe('done');
    await act(async () => { await deleteTask('r9'); });
    expect(getTaskById('r9')).toBeUndefined();
    // Online-мутации не копят outbox — воскрешать нечему
    expect([...m.outbox.keys()]).toEqual([]);
    // Перечитывание с «сервера» (удалил mock api.tasks.delete) не возвращает задачу
    await act(async () => { await reloadTasks(); });
    expect(getTaskById('r9')).toBeUndefined();
  });

  it('детали: смена статуса A→B, ответ B, затем поздний успех A — стор остаётся в B (без seq в компоненте)', async () => {
    await seed([task({ id: 'r6', projectId: 'p-r' }) as never]);
    await renderNode(createElement(TaskDetailsPane, {
      task: getTaskById('r6')!, project: { id: 'p-r', name: 'Р' }, isMobile: true,
      onDeleted: () => {},
    }));
    // Два тапа по сегментам: «В работе» (A), затем «Готово» (B) — оба в полёте
    await click(byText('В работе', true), 'статус «В работе» (A)');
    await click(byText('Готово', true), 'статус «Готово» (B)');
    expect(m.updateCalls.map(c => c.dto)).toEqual([{ status: 'inProgress' }, { status: 'done' }]);
    // B приходит раньше и побеждает
    await act(async () => { m.deferreds[1].resolve({ ...getTaskById('r6')!, status: 'done' }); });
    expect(getTaskById('r6')!.status).toBe('done');
    // У setStatus деталей своего seq нет (в отличие от шторки) — единственная
    // защита от отката в проигрышный статус: seq-сверка записи стора (R-M2-W2Tд)
    await act(async () => { m.deferreds[0].resolve({ ...getTaskById('r6')!, status: 'inProgress' }); });
    expect(getTaskById('r6')!.status).toBe('done');
  });

  it('отказ откатывает своё перемещение, причина видна, повтор возможен', async () => {
    await seed([task({ id: 'r3', projectId: 'p-r' }) as never]);
    const { onClose, row } = await mountSheet('r3');
    await click(row('В работе'), 'A');
    await act(async () => { m.deferreds[0].reject(new Error('403 нет прав')); });
    // Откат — перечитыванием из источника истины
    expect(getTaskById('r3')!.columnId).toBeUndefined();
    expect(getTaskById('r3')!.status).toBe('todo');
    expect(errorsOf().some(t => t.body.includes('403'))).toBe(true);
    // Шторка не закрыта, in-flight снят — выбор можно повторить
    expect(onClose).not.toHaveBeenCalled();
    await click(row('Готово'), 'повторный выбор');
    expect(m.updateCalls).toHaveLength(2);
    await act(async () => { m.deferreds[1].resolve({ ...getTaskById('r3')!, columnId: 'c-done', status: 'done' }); });
    expect(getTaskById('r3')!.columnId).toBe('c-done');
    expect(m.toasts.filter(t => t.title === 'Перенесено')).toHaveLength(1);
  });

  it('отказ сохранения: форма остаётся открытой, ввод сохранён, причина показана', async () => {
    await seed([task({ id: 'r4', projectId: 'p-r', title: 'Исходный' }) as never]);
    await renderNode(createElement(TaskDetailsPane, {
      task: getTaskById('r4')!, project: { id: 'p-r', name: 'Р' }, isMobile: true,
      startInEdit: true, onDeleted: () => {},
    }));
    await typeIn(doc.querySelector('input[placeholder="Что нужно сделать?"]') as HTMLInputElement,
      'Новый заголовок');
    await click(byText('Готово', true), '«Готово» (сохранить)');
    expect(m.updateCalls).toHaveLength(1);
    await act(async () => { m.deferreds[0].reject(new Error('Сервер отклонил: Verification обязателен')); });
    // Форма не закрыта, ввод сохранён, причина — тостом
    expect(doc.body.textContent).toContain('Редактирование');
    const still = doc.querySelector('input[placeholder="Что нужно сделать?"]') as HTMLInputElement;
    expect(still.value).toBe('Новый заголовок');
    expect(errorsOf().some(t => t.body.includes('Verification обязателен'))).toBe(true);
    // Повторное сохранение после успеха закрывает форму
    m.updateMode = 'auto';
    await click(byText('Готово', true), '«Готово» (повтор)');
    expect(doc.body.textContent).not.toContain('Редактирование');
  });
});

// ============================================================================
// M2-W2Tд-2: поздний отказ и обход шторки (блокеры 1–3)
// ============================================================================
describe('M2-W2Tд-2: поздний отказ, обход шторки, сверка после отказа', () => {
  const COLS = [
    { id: 'c-todo', name: 'К выполнению', category: 'todo' as const },
    { id: 'c-prog', name: 'В работе', category: 'inProgress' as const },
    { id: 'c-done', name: 'Готово', category: 'done' as const },
  ];

  // Блокер 1, трасса: тап A online → обрыв → тап B офлайн → OfflineError от A.
  // A запоздал (начата более новая B): его dto не должен накладываться поверх
  // свежей локальной записи и не должен вставать в очередь — иначе mergeOps
  // перекроет поля B в очереди полями A
  it('поздний OfflineError устаревшей акции не уносит старые данные: стор и очередь остаются в B', async () => {
    await seed([task({ id: 'ro1', projectId: 'p-r' }) as never]);
    m.updateMode = 'deferred';
    // A: online-акция, запрос в полёте
    const pA = updateTask('ro1', { columnId: 'c-A', priority: 'low' });
    expect(m.deferreds).toHaveLength(1);
    // Связь рвётся
    setOnline(false);
    // B: офлайн-акция — применена оптимистично и встала в очередь
    await updateTask('ro1', { columnId: 'c-B', priority: 'urgent' });
    // Ждём завершения enqueue (цепочка микрозадач initPending → outboxGet → outboxPut)
    await new Promise(r => setTimeout(r, 0));
    expect(m.outbox.has('ro1')).toBe(true);
    // Запоздавший отказ A: устаревшая акция не конвертируется в офлайн-акцию
    m.deferreds[0].reject(new OfflineError('связь пропала'));
    await expect(pA).rejects.toBeInstanceOf(OfflineError);
    // Стор остаётся в B: dto A поверх него не наложено
    expect(getTaskById('ro1')!.columnId).toBe('c-B');
    expect(getTaskById('ro1')!.priority).toBe('urgent');
    // Очередь остаётся в B: A не слился с записью очереди (mergeOps его не видел)
    const op = m.outbox.get('ro1')!;
    expect(op.kind).toBe('update');
    expect(op.dto).toMatchObject({ columnId: 'c-B', priority: 'urgent' });
    // Уборка: очередь чистая, связь восстановлена (дрен пуст — отправлять нечего)
    m.outbox.clear();
    setOnline(true);
  });

  // Блокер 3, трасса: тап колонки → тап по затемнению закрывает шторку (крестик —
  // тот же onClose) → тап статуса в панели → поздний успех переноса: гейт его
  // отбраковывает (верно), но компонентный seq про акцию панели не знает —
  // обходная запись шторки накладывала устаревший снапшот (старая колонка +
  // СТАРЫЙ статус) поверх новой акции
  it('поздний успех переноса не пишется в стор обходным путём (шторка закрыта в полёте, новая акция в панели)', async () => {
    await seed([task({ id: 'r7', projectId: 'p-r', columnId: 'c-todo' }) as never]);
    m.updateMode = 'deferred';
    await renderNode(createElement(TaskDetailsPane, {
      task: getTaskById('r7')!, project: { id: 'p-r', name: 'Р', boardColumns: COLS },
      isMobile: true, onDeleted: () => {},
    }));
    // Строка «Колонка» — шторка; тап «В работе» (A: колонка + status едут в dto)
    await click(buttons().find(b => (b.textContent ?? '').includes('Колонка')), 'строка «Колонка»');
    const sheet = doc.querySelector('[data-testid="move-column-list"]')!;
    await click([...sheet.querySelectorAll('[role="radio"]')]
      .find(r => (r.textContent ?? '').includes('В работе')) as HTMLElement, 'A');
    // Оптимистично карточка уже в новой колонке (шторка пишет это до запроса)
    expect(getTaskById('r7')!.columnId).toBe('c-prog');
    // Шторка закрывается, пока запрос в полёте (крестик — тот же onClose, что тап по затемнению)
    await click(doc.querySelector('[aria-label="Закрыть"]') as HTMLElement, 'закрытие шторки');
    expect(doc.querySelector('[data-testid="move-column-list"]')).toBeNull();
    // Акция панели: статус «Готово» (B)
    await click(byText('Готово', true), 'статус B');
    expect(m.updateCalls.map(c => c.dto)).toEqual([
      { columnId: 'c-prog', status: 'inProgress' }, { status: 'done' },
    ]);
    // B приходит раньше и побеждает — гейт его применяет
    await act(async () => {
      m.deferreds[1].resolve({ ...getTaskById('r7')!, status: 'done', columnId: null });
    });
    expect(getTaskById('r7')!.status).toBe('done');
    // Поздний успех A приходит последним: гейт его отбраковывает (A уже не последний).
    // Стор обязан остаться в B: обходной записи ответа у шторки больше нет
    await act(async () => {
      m.deferreds[0].resolve({ ...getTaskById('r7')!, columnId: 'c-prog', status: 'inProgress' });
    });
    expect(getTaskById('r7')!.status).toBe('done');
    expect(getTaskById('r7')!.columnId).toBeFalsy();
  });

  // Блокер 2: запоздавший успех A отбракован гейтом, более новая акция B отказала (400).
  // Сервер A применил; при потере WS-рассылки при живом REST стор, державший
  // пред-A состояние, исправить нечем — нужна сверка после отказа (как в шторке)
  it('отказ более новой акции после отброшенного успеха согласует стор с сервером', async () => {
    await seed([task({ id: 'r8', projectId: 'p-r' }) as never]);
    m.updateMode = 'deferred';
    await renderNode(createElement(TaskDetailsPane, {
      task: getTaskById('r8')!, project: { id: 'p-r', name: 'Р' }, isMobile: true,
      onDeleted: () => {},
    }));
    // Два тапа по сегментам: «В работе» (A), затем «Готово» (B) — оба в полёте
    await click(byText('В работе', true), 'статус A');
    await click(byText('Готово', true), 'статус B');
    // Сервер применил A (его ответ придёт позже и устарел), B отклонён
    (m.serverTasks[0] as Record<string, unknown>).status = 'inProgress';
    await act(async () => { m.deferreds[0].resolve({ ...getTaskById('r8')!, status: 'inProgress' }); });
    // A отбракован гейтом: стор не двинулся
    expect(getTaskById('r8')!.status).toBe('todo');
    // Отказ B: тост-причина + сверка с источником истины
    await act(async () => { m.deferreds[1].reject(new Error('400 не принято')); });
    expect(errorsOf().some(t => t.body.includes('400'))).toBe(true);
    // Стор на фактическом состоянии сервера (применённый A), а не на пред-A
    expect(getTaskById('r8')!.status).toBe('inProgress');
  });
});

// ============================================================================
// M2-W2Tд-4: условный remove и tombstone (вердикт ec1f8339, блокер)
// ============================================================================
describe('M2-W2Tд-4: tombstone удалённого id — поздние ответы не воскрешают', () => {
  // Трасса вердикта: delete (seq=1, в полёте) → правка той же задачи (update
  // seq=2) → realtime deleted потреблён (remove без tombstone) → запоздавший
  // успех ПРАВКИ всё ещё «последний» по гейту (:446) и воскрешает задачу,
  // запоздавший успех delete (seq=1) гейт пропускает молча (:475).
  // Reconcile-пути уже потреблены — без tombstone фантомная карточка удалённой
  // задачи висит до reload.
  it('поздний успех правки после удаления не воскрешает задачу (tombstone)', async () => {
    // проводим realtime: стор подписывается на task_changed — хендлеры в rt
    await act(async () => { await ensureTasksLoaded(); });
    await seed([task({ id: 'rd1', projectId: 'p-r' }) as never]);
    m.deleteMode = 'deferred';
    m.updateMode = 'deferred';
    // seq=1: удаление в полёте; seq=2: правка той же задачи — ответ тоже в полёте
    const pDel = deleteTask('rd1');
    const pUpd = updateTask('rd1', { status: 'done' });
    expect(m.deleteCalls).toEqual(['rd1']);
    expect(m.updateCalls).toHaveLength(1);
    // Сервер удаление уже обработал: realtime deleted потреблён — remove
    await act(async () => {
      rt.handlers.forEach(fn => fn({ type: 'task_changed', action: 'deleted', task: task({ id: 'rd1', projectId: 'p-r' }) }));
    });
    expect(getTaskById('rd1')).toBeUndefined();
    // Кандидат 5: realtime-upsert по удалённой задаче тоже не проходит в стор
    await act(async () => {
      rt.handlers.forEach(fn => fn({ type: 'task_changed', action: 'updated', task: task({ id: 'rd1', projectId: 'p-r', status: 'done' }) }));
    });
    expect(getTaskById('rd1')).toBeUndefined();
    // Поздний успех правки: по seq она всё ещё «последняя» — гейт не спасает,
    // останавливает только tombstone
    await act(async () => {
      m.deferreds[0].resolve({ ...task({ id: 'rd1', projectId: 'p-r' }), status: 'done' });
      await pUpd;
    });
    expect(getTaskById('rd1')).toBeUndefined();
    // Поздний успех удаления (seq=1) гейт пропускает молча: задача всё ещё отсутствует
    await act(async () => { m.deleteDeferreds[0].resolve(); await pDel; });
    expect(getTaskById('rd1')).toBeUndefined();
  });
});

// ============================================================================
// M2-W2Tд-5: tombstone не бессрочен — серверный список снимает след удаления
// ============================================================================
describe('M2-W2Tд-5: reload снимает след воскрешённой задачи', () => {
  // Трасса вердикта: офлайн-удаление → deleteTaskOffline ставит tombstone до
  // enqueue; putOrWarn падает (квота) — op не записан, на сервере задача живёт.
  // Возврат связи: drain (reloadWhenEmpty) → reload воскрешает задачу серверным
  // списком. Без снятия следа карточка заморожена навсегда: все мутации и
  // realtime по id молча отбракованы — сервер правки принимает, клиент не применяет.
  it('офлайн-удаление с провалом enqueue: после reload мутации и realtime применяются', async () => {
    await act(async () => { await ensureTasksLoaded(); });
    await seed([task({ id: 'rz1', projectId: 'p-r' }) as never]);
    // Офлайн-удаление: tombstone поставлен, запись в очередь провалилась
    setOnline(false);
    m.failOutboxPut = true;
    await act(async () => {
      await deleteTask('rz1');
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    expect(getTaskById('rz1')).toBeUndefined();
    expect(m.toasts.some(t => t.title === 'Не сохранено' && t.kind === 'error')).toBe(true);
    expect([...m.outbox.keys()]).toEqual([]);               // op не записан — дренажу нечего
    expect(m.serverTasks.map(t => t.id)).toContain('rz1');  // сервер: задача живёт
    // Возврат связи: drain (reloadWhenEmpty) → reload воскрешает задачу
    m.failOutboxPut = false;
    await act(async () => {
      setOnline(true);   // подписчик online-эффекта сам запустит drain
      await drainTaskOutbox({ reloadWhenEmpty: true });
      for (let i = 0; i < 30; i++) await Promise.resolve();
    });
    expect(getTaskById('rz1')).toBeTruthy();
    // Правка (и перетаскивание — тот же store-путь updateTask) применяется:
    // без снятия следа upsertOpened отбраковал бы её tombstone'ом
    await act(async () => { await updateTask('rz1', { status: 'done' }); });
    expect(getTaskById('rz1')!.status).toBe('done');
    expect(m.updateCalls).toHaveLength(1);
    // Realtime по id снова применяется
    await act(async () => {
      rt.handlers.forEach(fn => fn({ type: 'task_changed', action: 'updated', task: task({ id: 'rz1', projectId: 'p-r', priority: 'urgent' }) }));
    });
    expect(getTaskById('rz1')!.priority).toBe('urgent');
  });

  // Класс M2-W2Tд-4 остаётся закрытым: реально удалённая задача в серверный
  // список не приходит — след не снимается, поздние ответы по-прежнему отбракованы.
  it('reload без задачи в серверном списке: след остаётся — realtime-upsert не воскрешает', async () => {
    await act(async () => { await ensureTasksLoaded(); });
    await seed([task({ id: 'rz2', projectId: 'p-r' }) as never]);
    // Online-удаление: сервер убирает задачу, remove ставит tombstone
    await act(async () => { await deleteTask('rz2'); });
    expect(getTaskById('rz2')).toBeUndefined();
    expect(m.serverTasks.map(t => t.id)).not.toContain('rz2');
    // Reload: серверного списка без rz2 — след обязан сохраниться
    await act(async () => { await reloadTasks(); });
    expect(getTaskById('rz2')).toBeUndefined();
    // Поздний realtime-upsert по id под следом всё ещё отбраковывается
    await act(async () => {
      rt.handlers.forEach(fn => fn({ type: 'task_changed', action: 'updated', task: task({ id: 'rz2', projectId: 'p-r' }) }));
    });
    expect(getTaskById('rz2')).toBeUndefined();
  });
});

// ============================================================================
// Финал-д, пункт 3 (вердикт bf75cd86, «не определяет возврат»): проба узкой гонки
// «DELETE успешно завершён → начата более новая мутация → уведомление об удалении
// не получено» — окно фантомной карточки и два пути восстановления
// ============================================================================
describe('Финал-д, пункт 3: проба — успех удаления, более новая мутация, потеря уведомления', () => {
  // Трасса (tasks.ts): deleteTask регистрируется в гейте (beginMutation seq=1, :504),
  // затем для той же задачи начинается updateTask (seq=2, :476). DELETE отвечает успехом:
  // гейт :510 видит более новую акцию — remove (:154) пропускается, tombstone не ставится.
  // Если уведомление realtime deleted (:179) не получено, задача остаётся в сторе
  // фантомной карточкой до события или пересинхронизации. Проба фиксирует окно и оба
  // пути восстановления; поведение продукта не меняется.
  it('окно фантомной карточки: проба — remove пропущен, штатное событие стор восстанавливает', async () => {
    await act(async () => { await ensureTasksLoaded(); });
    await seed([task({ id: 'rn1', projectId: 'p-r' }) as never]);
    m.deleteMode = 'deferred';
    m.updateMode = 'deferred';
    const pDel = deleteTask('rn1');                     // seq=1: удаление в полёте
    const pUpd = updateTask('rn1', { status: 'done' }); // seq=2: более новая мутация, тоже в полёте
    expect(m.deleteCalls).toEqual(['rn1']);
    // DELETE успешно завершён: мок убрал задачу с «сервера»
    await act(async () => { m.deleteDeferreds[0].resolve(); await pDel; });
    // Проба: tasks.ts:510 пропустил remove (isLatestMutation ложно) — задача в сторе,
    // tombstone не поставлен, уведомление об удалении не получено
    expect(getTaskById('rn1'), 'проба: задача в сторе — remove пропущен гейтом').toBeTruthy();
    // Более новая мутация: сервер задачу уже удалил — отказ
    await act(async () => {
      m.deferreds[0].reject(new Error('404 не принято'));
      await pUpd.catch(() => {});
    });
    expect(getTaskById('rn1'), 'фантом: отказ не почистил стор').toBeTruthy();
    // Путь восстановления 1 — штатное событие: realtime deleted → remove чистит стор
    await act(async () => {
      rt.handlers.forEach(fn => fn({ type: 'task_changed', action: 'deleted', task: task({ id: 'rn1', projectId: 'p-r' }) }));
    });
    expect(getTaskById('rn1')).toBeUndefined();
  });

  it('путь восстановления 2 — пересинхронизация: reloadTasks убирает фантомную карточку', async () => {
    await act(async () => { await ensureTasksLoaded(); });
    await seed([task({ id: 'rn2', projectId: 'p-r' }) as never]);
    m.deleteMode = 'deferred';
    m.updateMode = 'deferred';
    const pDel = deleteTask('rn2');
    const pUpd = updateTask('rn2', { status: 'done' });
    await act(async () => { m.deleteDeferreds[0].resolve(); await pDel; });
    await act(async () => {
      m.deferreds[0].reject(new Error('404 не принято'));
      await pUpd.catch(() => {});
    });
    // Фантом до пересинхронизации: стор не почистился, на «сервере» задачи нет
    expect(getTaskById('rn2')).toBeTruthy();
    expect(m.serverTasks.map(t => t.id)).not.toContain('rn2');
    // Пересинхронизация: mergePending с пустой очередью возвращает серверный список
    // (taskOutbox.ts:272) — фантомная карточка выпадает из стора
    await act(async () => { await reloadTasks(); });
    expect(getTaskById('rn2')).toBeUndefined();
  });
});
