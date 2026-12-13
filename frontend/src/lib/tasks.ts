// Задачи: глобальный стор (все задачи пользователя) + вспомогательные функции UI.
// Паттерн стора — как featureFlags.ts: модульное состояние + useSyncExternalStore.
// Realtime: бэк шлёт task_changed в группу user_{userId} — стор обновляется сам.

import { useEffect, useState, useSyncExternalStore } from 'react';
import { MessageSquareOff, Pause, Unplug, type LucideIcon } from 'lucide-react';
import type { BoardColumn, CreateTaskDto, Task, TaskPriority, TaskRecurrence, TaskRecurrenceType, TaskStatus, UpdateTaskDto } from '../types';
import { api } from './api';
import { joinUser, onMessage, onReconnected } from './signalr';
import { C } from './design';
import { getEffectiveTheme } from './themeMode';
import { isLegacyPassiveKey, isOnline, OfflineError, readStoredUserId, subscribeOnline } from './offline';
import { idbDelete, idbGet, idbKeys, idbSet } from './idb';
import {
  applyUpdateLocally, buildLocalTask, configureOutbox, drainTaskOutbox,
  enqueue, mergePending, outboxHasPending,
} from './taskOutbox';

// === Стор ===

let _tasks: Task[] = [];
let _loaded = false;
let _loading: Promise<void> | null = null;
const _listeners = new Set<() => void>();
let _realtimeWired = false;

// Локальный снапшот стора в IndexedDB (переживает перезагрузку, виден офлайн).
// Ключ отдельный от пассивного GET-кэша /tasks: здесь состояние С наложенными
// офлайн-правками, там — сырой ответ сервера.
const TASKS_SNAPSHOT_KEY = 'tasks:all';
let _persistTimer: ReturnType<typeof setTimeout> | null = null;

// Снапшот — structured clone ВСЕГО массива, поэтому пишем не чаще раза в окно,
// а при уходе вкладки в фон дописываем отложенное сразу.
const PERSIST_WINDOW_MS = 10_000;

function flushPersist() {
  if (!_persistTimer) return;
  clearTimeout(_persistTimer);
  _persistTimer = null;
  idbSet(TASKS_SNAPSHOT_KEY, { data: _tasks.map(lightenTask), savedAt: Date.now() }).catch(() => {});
}

function persistTasks() {
  if (_persistTimer) return;
  _persistTimer = setTimeout(flushPersist, PERSIST_WINDOW_MS);
}

if (typeof document !== 'undefined' && typeof document.addEventListener === 'function'
  && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushPersist();
  });
  window.addEventListener('pagehide', flushPersist);
}

function emit() {
  _listeners.forEach(fn => fn());
  persistTasks();
}

// === Облегчение стора (инвариант И3: вкладка держит не больше K полных задач) ===
// Полный текст (description/resultMarkdown) тяжёл: на проде список целиком 83,8 МБ против
// 22,8 МБ облегчённого. Поэтому стор по умолчанию облегчённый, а полными остаются только
// задачи, которые человек открывал недавно (LRU на FULL_TASKS_CAP), открытые на правку
// (_editing) и с несинхронизированной правкой в outbox. Всё прочее, включая полные задачи
// из realtime task_changed, на входе в стор переводится в listItem.

export const FULL_TASKS_CAP = 30;
const PREVIEW_LENGTH = 200;

// Единственная проекция «полная → лёгкая» на фронте; зеркало бэкового TaskListItem.From.
export function toListItem(task: Task): Task {
  if (task.listItem) return task;
  const { resultMarkdown, ...rest } = task;
  const description = task.description ?? '';
  let preview = description;
  if (description.length > PREVIEW_LENGTH) {
    let cut = PREVIEW_LENGTH;
    const last = description.charCodeAt(cut - 1);
    if (last >= 0xd800 && last <= 0xdbff) cut--;   // не рвём суррогатную пару
    preview = description.slice(0, cut) + '…';
  }
  return {
    ...rest,
    description: '',
    listItem: true,
    hasDescription: description.length > 0,
    hasResult: !!resultMarkdown,
    descriptionPreview: preview,
  };
}

// id недавно открытых задач, самая свежая — в конце
let _openedLru: string[] = [];

function keepFull(id: string): boolean {
  return _editing.has(id) || outboxHasPending(id) || _openedLru.includes(id);
}

function lightenTask(task: Task): Task {
  return task.listItem || keepFull(task.id) ? task : toListItem(task);
}

// Запомнить id как недавно открытый; вернуть вытесненный (если был)
function pushOpened(id: string): string | undefined {
  _openedLru = _openedLru.filter(x => x !== id);
  _openedLru.push(id);
  return _openedLru.length > FULL_TASKS_CAP ? _openedLru.shift() : undefined;
}

// Задачу открыли или правят: она остаётся полной, вытесненная из LRU — облегчается
function touchOpened(id: string): void {
  const evicted = pushOpened(id);
  if (!evicted || keepFull(evicted)) return;
  const idx = _tasks.findIndex(t => t.id === evicted);
  if (idx < 0 || _tasks[idx].listItem) return;
  _tasks = [..._tasks.slice(0, idx), toListItem(_tasks[idx]), ..._tasks.slice(idx + 1)];
  emit();
}

// Tombstone удалённых id (M2-W2Tд-4, блокер): remove запоминает id, и поздний ответ
// (в частности запоздавший успех ПРАВКИ, всё ещё «последний» по seq-гейту) не может
// воскресить удалённую задачу фантомной карточкой — reconcile-пути (realtime deleted,
// drain 404) к тому моменту уже потреблены, tombstone — последняя линия
// защиты. Id не переиспользуются: сервер выдаёт uuid, офлайн-создание — crypto.randomUUID.
// След НЕ бессрочен (M2-W2Tд-5, блокер): серверный список — источник истины, вернувшаяся
// задача уже не под следом удаления — reloadTasks и hydrateFromCache снимают след для
// id, попавших в возвращённое состояние. Иначе офлайн-удаление с провалившейся записью
// в очередь (putOrWarn — тост «Не сохранено») заморожвало бы карточку навсегда:
// reload воскрешает задачу, но upsert/upsertOpened отбраковывают по следу все её
// мутации и realtime.
const _deletedTombstones = new Set<string>();

// Полная задача, с которой работает человек (открытие, ответ мутации): держим полной
function upsertOpened(task: Task) {
  // Удалённая задача не «открывается»: ни слота в LRU, ни воскрешения (M2-W2Tд-4)
  if (_deletedTombstones.has(task.id)) return;
  touchOpened(task.id);
  upsert(task);
}

function upsert(incoming: Task) {
  // Tombstone: запоздавший realtime/drain-ответ по удалённой задаче в стор не идёт (M2-W2Tд-4)
  if (_deletedTombstones.has(incoming.id)) return;
  const task = lightenTask(incoming);
  const idx = _tasks.findIndex(t => t.id === task.id);
  _tasks = idx >= 0
    ? [..._tasks.slice(0, idx), task, ..._tasks.slice(idx + 1)]
    : [..._tasks, task];
  emit();
}

function remove(taskId: string) {
  // Удаление запоминается: поздний upsert по этому id отбракуется (M2-W2Tд-4)
  _deletedTombstones.add(taskId);
  const next = _tasks.filter(t => t.id !== taskId);
  if (next.length !== _tasks.length) {
    _tasks = next;
    emit();
  }
}

// task_changed шлётся в группу user_{userId} — вступаем в неё
// (повторный JoinUser для того же соединения безопасен)
function joinUserGroup() {
  const uid = readStoredUserId();
  if (uid) joinUser(uid).catch(() => {});
}

function wireRealtime() {
  if (_realtimeWired) return;
  _realtimeWired = true;
  onMessage(msg => {
    if (msg.type !== 'task_changed') return;
    // Не затираем задачу, по которой есть несинхронизированная локальная правка:
    // pending (наш офлайн) новее входящего события (в т.ч. запоздалого/с др. устройства).
    if (outboxHasPending(msg.task.id)) return;
    if (msg.action === 'deleted') remove(msg.task.id);
    else upsert(msg.task);
  });
  // После разрыва соединения сначала проигрываем офлайн-очередь. reloadWhenEmpty:
  // realtime-события задач, пришедшие за время обрыва, потеряны — стор канонизируем
  // reload'ом, даже если очередь была пуста (reload один — дренаж его не дублирует).
  onReconnected(() => { joinUserGroup(); void drainTaskOutbox({ reloadWhenEmpty: true }); });
  // Связь может подняться и через probe в offline.ts (без WS-reconnected) — тоже дренажим.
  subscribeOnline(() => { if (isOnline()) void drainTaskOutbox({ reloadWhenEmpty: true }); });
}

// === Реестр «открытых на правку» задач ===
// Id задач, чья форма правки (TaskEditForm) сейчас смонтирована. Пока задача в этом
// реестре, keepLoadedFull не подменяет её полную версию облегчённой — иначе панель
// увидит listItem, догрузит и размонтирует форму, потеряв несохранённые правки.
// TaskEditForm зовёт markEditing/unmarkEditing в эффекте монтирования/размонтирования.
const _editing = new Set<string>();

export function markEditing(id: string): void {
  _editing.add(id);
  touchOpened(id);
}

export function unmarkEditing(id: string): void {
  _editing.delete(id);
}

// Сохранить уже загруженный ПОЛНЫЙ текст при перезагрузке списка: серверный элемент
// облегчённый (listItem), и слепая подмена затирала бы описание/итог открытой карточки.
// Полную версию оставляем, если задача не менялась на сервере (тот же updatedAt) ИЛИ
// сейчас открыта на правку (в _editing) — иначе форма правки размонтируется. Иначе
// берём облегчённую, полную догрузит ensureFullTask при следующем открытии.
export function keepLoadedFull(list: Task[], current: Task[]): Task[] {
  const full = new Map(current.filter(t => !t.listItem).map(t => [t.id, t]));
  return list.map(t => {
    const cur = full.get(t.id);
    return t.listItem && cur && (cur.updatedAt === t.updatedAt || _editing.has(t.id)) ? cur : t;
  });
}

export async function reloadTasks(): Promise<void> {
  let fresh: Task[];
  try {
    fresh = await api.tasks.listAll();
  } catch (e) {
    // Офлайн: список запрашивается с live (в пассивный GET-кэш не пишется), единственный
    // экземпляр на диске — снапшот tasks:all. Берём стор из него, ошибку наружу не отдаём.
    if (e instanceof OfflineError) { await hydrateFromCache(); return; }
    throw e;
  }
  const list = keepLoadedFull(fresh, _tasks);
  // Поверх серверного списка накатываем ещё не синхронизированные офлайн-правки
  // (защита от reload при непустой очереди — напр. online-эффект опередил дренаж).
  _tasks = await mergePending(list, _tasks);
  // Серверный список — источник истины (M2-W2Tд-5): задача вернулась — сервер её
  // ещё имеет, след удаления снимается. Иначе tombstone, поставленный deleteTaskOffline
  // с провалившейся записью в очередь, замороживает карточку: reload воскрешает задачу,
  // но upsertOpened/upsert отбраковывают по следу все её мутации и realtime
  // (сервер правки принимает, клиент не применяет). Класс M2-W2Tд-4 закрыт и здесь:
  // реально удалённая задача в список не приходит (mergePending её тоже не вернёт) —
  // след сохраняется.
  for (const t of _tasks) _deletedTombstones.delete(t.id);
  _loaded = true;
  emit();
}

// === Догрузка полной карточки ===
// Список приходит без Description/ResultMarkdown (listItem). Всё, что показывает или
// редактирует полный текст (панель задачи, форма правки), сначала зовёт ensureFullTask.
const _fullInflight = new Map<string, Promise<void>>();

export function ensureFullTask(id: string): Promise<void> {
  const cur = _tasks.find(t => t.id === id);
  // Полная версия уже в сторе — грузить нечего. Задачи в сторе нет вовсе (снимок у родителя
  // обогнал стор) — грузим всё равно: иначе панель вечно ждала бы «Загружаю…»
  if (cur && !cur.listItem) { touchOpened(id); return Promise.resolve(); }
  const running = _fullInflight.get(id);
  if (running) return running;
  const known = !!cur;
  const p = api.tasks.get(id).then(full => {
    const now = _tasks.find(t => t.id === id);
    // Заменена полной версией (realtime/ответ мутации) пока грузили — ничего не делаем
    if (now && !now.listItem) return;
    if (!now) {
      // Была в сторе и пропала — удалена, пока грузили; не было вовсе — добавляем
      if (!known) upsertOpened(full);
      return;
    }
    if (outboxHasPending(id)) {
      // Есть несинхронизированная локальная правка — она новее серверной копии:
      // подмешиваем только тексты, которых локально нет, остальное оставляем как есть
      upsertOpened({
        ...now,
        description: now.description || full.description,
        resultMarkdown: now.resultMarkdown ?? full.resultMarkdown,
        listItem: undefined,
      });
    } else {
      upsertOpened(full);
    }
  }).finally(() => { _fullInflight.delete(id); });
  _fullInflight.set(id, p);
  return p;
}

export type FullTaskState = 'ready' | 'loading' | 'error';

// Состояние полной загрузки задачи для экрана, которому нужен полный текст.
// ready — текст есть (задача не облегчённая); loading — идёт догрузка; error — не вышло
// (retry() повторяет). Облегчённой задача перестаёт быть, когда стор получит полную версию.
export function useEnsureFullTask(task: Task): { state: FullTaskState; retry: () => void } {
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const needsFull = !!task.listItem;
  useEffect(() => {
    if (!needsFull) return;
    let alive = true;
    setFailed(false);
    ensureFullTask(task.id).catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [task.id, needsFull, attempt]);
  return {
    state: !needsFull ? 'ready' : failed ? 'error' : 'loading',
    retry: () => setAttempt(a => a + 1),
  };
}

// Регистрируем store-хуки очереди лениво — внутри ensureTasksLoaded, а не на
// верхнем уровне модуля. taskOutbox.ts (волна 2) импортирует правила из нас;
// верхний вызов configureOutbox создаёт круг загрузки модулей и попадает в TDZ
// по `let _hooks`. До этого вызова drainTaskOutbox работает no-op (проверяет
// `!_hooks`), так что порядок безопасный.
let _outboxConfigured = false;

// Подхватить локальный снапшот стора из IndexedDB (мгновенно, до сети): офлайн-правки
// и последний известный список видны сразу и переживают перезагрузку страницы.
// Пассивный GET-кэш (offline.ts) хранил списки задач и фич ВТОРЫМ экземпляром рядом с tasks:all:
// сотни КБ на чат, без вытеснения. Теперь эти запросы идут с live и в кэш не пишутся, а
// остатки прежних записей сносим. Перечень шаблонов ключей — один, в offline.ts (isLegacyPassiveKey).
// Чистка разовая: признак живёт в том же разделе meta, сам по себе в кэш запросов не попадает.
// Версия поднимается, когда набор шаблонов расширяется: клиентам с прошлым признаком нужен новый прогон.
// v3 — правило расширено до любого голого URL-ключа: осиротевшие ключи sync-класса
// (листинги дерева и содержимое файлов, индекс фич, список чатов) и прочих потребителей
// пассивного кэша (notifications, ai/caps, deviceAgent, chatContext и прочие GET-запросы).
const LEGACY_PURGE_DONE_KEY = 'tasks:legacy-cache-purged:v3';

export async function purgeLegacyTaskListCache(): Promise<void> {
  if (await idbGet(LEGACY_PURGE_DONE_KEY).catch(() => undefined)) return;
  const keys = await idbKeys().catch(() => null);
  if (!keys) return;
  const stale = keys.filter(isLegacyPassiveKey);
  await Promise.all(stale.map(k => idbDelete(k).catch(() => {})));
  await idbSet(LEGACY_PURGE_DONE_KEY, { data: true, savedAt: Date.now() }).catch(() => {});
}

// Подхватить локальный снапшот стора из IndexedDB (мгновенно, до сети): офлайн-правки
// и последний известный список видны сразу и переживают перезагрузку страницы.
// Промис общий: офлайн-ветка reloadTasks дожидается ту же гидрацию, что запустил ensureTasksLoaded.
let _hydrating: Promise<void> | null = null;

function hydrateFromCache(): Promise<void> {
  if (_hydrating) return _hydrating;
  _hydrating = (async () => {
    void purgeLegacyTaskListCache();
    const cached = await idbGet<Task[]>(TASKS_SNAPSHOT_KEY).catch(() => undefined);
    if (cached?.data && !_loaded) {
      // Прежний снапшот мог хранить полные задачи: недавно открытые (до K) остаются полными.
      // След удаления снимается (M2-W2Tд-5, то же правило, что в reloadTasks): задача
      // в возвращённом состоянии — не под следом удаления, карточка должна быть
      // изменяемой.
      for (const t of cached.data) {
        _deletedTombstones.delete(t.id);
        if (!t.listItem) pushOpened(t.id);
      }
      _tasks = cached.data.map(lightenTask);
      emit();
    }
  })();
  return _hydrating;
}

// Первая загрузка (идемпотентно). Вызывается из компонентов задач при монтировании.
export function ensureTasksLoaded(): Promise<void> {
  if (!_outboxConfigured) {
    configureOutbox({ upsert, remove, reload: reloadTasks });
    _outboxConfigured = true;
  }
  wireRealtime();
  // Членство в группе подтверждаем на каждый заход (идемпотентно): если какая-то
  // страница ранее вышла из user_{id}, страница задач переподпишется.
  joinUserGroup();
  void hydrateFromCache(); void drainTaskOutbox();
  if (_loaded) return Promise.resolve();
  if (!_loading)
    _loading = reloadTasks().finally(() => { _loading = null; });
  return _loading;
}

export function useTasks(): Task[] {
  return useSyncExternalStore(
    fn => { _listeners.add(fn); return () => _listeners.delete(fn); },
    () => _tasks,
    () => _tasks,
  );
}

// Синхронный снапшот стора по id (аналог getPersonaById) — для резолва контекста
// («в рамках какой задачи») на плашках чатов, в шапке и в артефактах сессии.
// Полагается на то, что ensureTasksLoaded() уже вызван где-то выше в дереве.
export function getTaskById(id: string): Task | undefined {
  return _tasks.find(t => t.id === id);
}

// Наполнен ли стор из сети (снапшот из IndexedDB не в счёт — в нём нет задач,
// созданных после прошлой сессии). Пока false, промах getTaskById означает «ещё не
// знаем», а не «задача удалена» — см. chatOrigin.
export function tasksLoaded(): boolean {
  return _loaded;
}

// === Мутации (обновляют стор сразу из ответа; broadcast продублирует — upsert идемпотентен) ===
// При флаге tasks-offline и отсутствии связи (или сетевом сбое) мутация уходит в
// outbox + оптимистично применяется локально; синхронизация — при возврате связи.

const offlineEnabled = () => true;

// Order для новой локальной задачи — в конец глобального порядка (как NextOrder на бэке)
function localNextOrder(): number {
  return _tasks.reduce((m, t) => Math.max(m, t.order ?? 0), 0) + 1000;
}

// Офлайн-создание: клиентский id (uuid) → нет remap, идемпотентный replay на сервере
function createTaskOffline(projectId: string | null, dto: CreateTaskDto): Task {
  const id = dto.id ?? crypto.randomUUID();
  const task = buildLocalTask(id, projectId, dto, localNextOrder());
  upsertOpened(task);
  void enqueue(id, 'create', dto, { projectId });
  return task;
}

export async function createTask(projectId: string | null, dto: CreateTaskDto): Promise<Task> {
  if (offlineEnabled() && !isOnline()) return createTaskOffline(projectId, dto);
  try {
    const task = await api.tasks.create(projectId, dto);
    upsertOpened(task);
    return task;
  } catch (e) {
    if (offlineEnabled() && e instanceof OfflineError) return createTaskOffline(projectId, dto);
    throw e;
  }
}

// === Защита от поздних ответов мутаций (M2-W2Tд, блокер R-M2-W2T) ===
// Номер последней мутации на задачу. Стор применяет ответ сервера, только если
// с момента запроса не начата более новая акция для той же задачи. Без сверки
// поздний УСПЕХ устаревшей акции осадил бы стор в устаревшую колонку/статус
// вопреки серверной истине: тап A → тап B, ответ B приходит раньше (применён),
// затем приходит успех A — его применение откатило бы стор назад. Seq-сверка
// на стороне компонента (шторка MoveToColumnSheet) спасает только тост и
// перезапись компонента; запись внутри updateTask защищена этим номером.
// Механизм один на всех вызывающих: шторка, setStatus деталей (своего seq там
// нет), перетаскивание, форма правки — отдельной сверки в компонентах не нужно.
// Удаление (deleteTask) тоже регистрируется в гейте: запоздавший успех более
// старой акции не возвращает удалённую задачу в стор фантомной карточкой
// (M2-W2Tд-3, блокер). Но seq-гейт закрывает не всё: запоздавший успех ПРАВКИ
// (он «последний») после потреблённого realtime deleted воскрешал задачу — с
// M2-W2Tд-4 его гасит tombstone удалённых id (см. remove/upsert/upsertOpened).
const _mutationSeq = new Map<string, number>();

// Зафиксировать начатую мутацию задачи; вернуть её номер
function beginMutation(taskId: string): number {
  const seq = (_mutationSeq.get(taskId) ?? 0) + 1;
  _mutationSeq.set(taskId, seq);
  return seq;
}

// Ответ ещё последний: более новая акция для задачи не начиналась
function isLatestMutation(taskId: string, seq: number): boolean {
  return _mutationSeq.get(taskId) === seq;
}

function updateTaskOffline(taskId: string, dto: UpdateTaskDto): Task {
  const cur = _tasks.find(t => t.id === taskId);
  const next = cur ? applyUpdateLocally(cur, dto) : undefined;
  if (next) upsertOpened(next);
  void enqueue(taskId, 'update', dto, { baseUpdatedAt: cur?.updatedAt });
  return next ?? (cur as Task);
}

export async function updateTask(taskId: string, dto: UpdateTaskDto): Promise<Task> {
  if (offlineEnabled() && !isOnline()) {
    // Офлайн-акция тоже «последняя» для задачи: запоздавший успех (как и отказ —
    // он не конвертируется в офлайн-акцию) online-запроса, отправленного до
    // обрыва, не применится поверх свежей локальной записи
    beginMutation(taskId);
    return updateTaskOffline(taskId, dto);
  }
  const seq = beginMutation(taskId);
  try {
    const task = await api.tasks.update(taskId, dto);
    // Поздний успех устаревшей акции (пока летел, начата более новая) — не
    // применяем: иначе стор оседает в устаревшей колонке/статусе (M2-W2Tд)
    if (isLatestMutation(taskId, seq)) upsertOpened(task);
    return task;
  } catch (e) {
    if (offlineEnabled() && e instanceof OfflineError) {
      // Офлайн-фолбэк — только для ещё последней акции (M2-W2Tд-2, блокер 1):
      // запоздавший отказ устаревшей акции не применяет свой dto поверх свежей
      // локальной записи и не ставит её в очередь, иначе mergeOps перекроил бы
      // поля более новой записи очереди устаревшими
      if (isLatestMutation(taskId, seq)) return updateTaskOffline(taskId, dto);
      throw e;
    }
    throw e;
  }
}

function deleteTaskOffline(taskId: string): void {
  remove(taskId);
  void enqueue(taskId, 'delete', {});
}

export async function deleteTask(taskId: string): Promise<void> {
  // Удаление — полноценная мутация в гейте (M2-W2Tд-3, блокер): запоздавший
  // успех более старой акции (например, перетаскивания) не воскрешает задачу
  const seq = beginMutation(taskId);
  if (offlineEnabled() && !isOnline()) { deleteTaskOffline(taskId); return; }
  try {
    await api.tasks.delete(taskId);
    // Удаление применяется, пока акция ещё последняя: более новая акция, начатая
    // пока летел запрос, оставит свою запись в сторе
    if (isLatestMutation(taskId, seq)) remove(taskId);
  } catch (e) {
    // Офлайн-фолбэк — только для ещё последней акции (как в updateTask):
    // запоздавший отказ не уносит задачу и не копит stale 'delete' поверх
    // более свежей правки
    if (offlineEnabled() && e instanceof OfflineError && isLatestMutation(taskId, seq)) {
      deleteTaskOffline(taskId);
      return;
    }
    throw e;
  }
}

// Оптимистичное локальное обновление задачи (без запроса) — для мгновенного
// отклика доски на drag: карточка встаёт на место сразу, серверный ответ придёт следом.
export function upsertTaskLocal(task: Task): void {
  upsert(task);
}

// Hash-URL задачи в её родном разделе: проектная — вкладка «Задачи» проекта,
// личная — «Календарь». Формат совпадает с бэковым TaskSchedulerService.TaskUrl
// и диплинками уведомлений (App.openNotificationUrl их и обрабатывает).
export function taskHashUrl(task: Pick<Task, 'id' | 'projectId'>): string {
  return task.projectId
    ? `#/project/${task.projectId}/task/${task.id}`
    : `#/calendar/task/${task.id}`;
}

// Открыть задачу в её разделе из любого места (вкладка «Задачи» персоны и т.п.):
// шлём глобальное событие, App переиспует навигацию уведомлений.
export function openTaskInSection(task: Pick<Task, 'id' | 'projectId'>): void {
  window.dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: taskHashUrl(task) } }));
}

// === Статусы ===

export const STATUS_ORDER: TaskStatus[] = ['inProgress', 'todo', 'done'];

export const STATUS_LABEL: Record<TaskStatus, string> = {
  todo:       'К выполнению',
  inProgress: 'В работе',
  done:       'Готово',
};

export const STATUS_DOT: Record<TaskStatus, string> = {
  todo:       C.textMuted,
  inProgress: C.accent,
  done:       C.success,
};

// === Приоритеты ===

export const PRIORITY_ORDER: TaskPriority[] = ['urgent', 'high', 'medium', 'low'];

export const PRIORITY_LABEL: Record<TaskPriority, string> = {
  urgent: 'Срочно',
  high:   'Высокий',
  medium: 'Средний',
  low:    'Низкий',
};

export const PRIORITY_COLOR: Record<TaskPriority, string> = {
  urgent: C.danger,
  high:   C.accent,
  medium: C.warning,
  low:    C.textMuted,
};

// Срочный флаг рисуется залитым, остальные — контурные
export const PRIORITY_FILL: Record<TaskPriority, boolean> = {
  urgent: true, high: false, medium: false, low: false,
};

// === Цвета проектов (детерминированная палитра по id) ===
// main — точки/полосы/аватары, soft — пастельный фон чипов в календаре

export interface ProjectColor { main: string; soft: string }

// main — точки/полосы/аватары (насыщенный, читается на любом фоне).
// soft — пастельный фон чипов/аватаров для СВЕТЛОЙ темы; softDark — тёмный
// тонированный аналог того же оттенка для ТЁМНОЙ темы (иначе светлые пастели
// становятся светлыми «островками» на тёмном фоне).
interface ProjectPaletteEntry { main: string; soft: string; softDark: string }

const PROJECT_PALETTE: ProjectPaletteEntry[] = [
  { main: '#5E8B4E', soft: '#E3EEDD', softDark: '#26311F' },  // зелёный
  { main: '#3E7CA6', soft: '#DEEAF3', softDark: '#1E2B34' },  // синий
  { main: '#C2693B', soft: '#F7E6D9', softDark: '#342319' },  // оранжевый
  { main: '#8E4A82', soft: '#F0E1ED', softDark: '#301F2C' },  // фиолетовый
  { main: '#4B6BB0', soft: '#E2E8F5', softDark: '#20283A' },  // индиго
  { main: '#3E9A94', soft: '#DDEEEC', softDark: '#1B2E2C' },  // бирюзовый
  { main: '#B4452F', soft: '#F6E1DC', softDark: '#341F1A' },  // терракотовый
  { main: '#7A7250', soft: '#EBE8DB', softDark: '#2B2921' },  // хаки
];

// Нейтральная пара для личных задач (вне проекта): тёплый taupe + тихая пастель
const NO_PROJECT_ENTRY: ProjectPaletteEntry = { main: '#9A8F7E', soft: '#EFEAE0', softDark: '#2A2621' };

// Публичная пара для личных задач. ВНИМАНИЕ: значение фиксируется при загрузке
// модуля — безопасно только `.main` (тема-независим). Для soft/полного цвета
// с учётом темы вызывай projectColor(null) в рендере.
export const NO_PROJECT_COLOR: ProjectColor = resolveColor(NO_PROJECT_ENTRY);

// Подпись «проекта» личной задачи в карточках/агенде/списке дня
export const NO_PROJECT_LABEL = 'Личное';

function resolveColor(e: ProjectPaletteEntry): ProjectColor {
  return { main: e.main, soft: getEffectiveTheme() === 'dark' ? e.softDark : e.soft };
}

export function projectColor(projectId?: string | null): ProjectColor {
  if (!projectId) return resolveColor(NO_PROJECT_ENTRY);
  let hash = 0;
  for (let i = 0; i < projectId.length; i++)
    hash = (hash * 31 + projectId.charCodeAt(i)) | 0;
  return resolveColor(PROJECT_PALETTE[Math.abs(hash) % PROJECT_PALETTE.length]);
}

// Инициал проекта для чипа-аватара («A» у «Acme API»)
export function projectInitial(name: string): string {
  return (name.trim()[0] ?? '?').toUpperCase();
}

// === Срок ===

// Локальная дата в ISO (YYYY-MM-DD) без UTC-сдвига
export function toIsoDate(d: Date): string {
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

export function todayIso(): string {
  return toIsoDate(new Date());
}

export function addDaysIso(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const date = new Date(y, m - 1, d + days);
  return toIsoDate(date);
}

// Разница в днях между сроком и сегодня (отрицательная = просрочено)
export function daysFromToday(dueDate: string): number {
  const [y, m, d] = dueDate.split('-').map(Number);
  const due = new Date(y, m - 1, d);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((due.getTime() - today.getTime()) / 86400000);
}

const WEEKDAY_SHORT = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];

// Подпись чипа срока: «Сегодня», «Завтра», «Вчера», «Пн» (в пределах недели), «18 июн»
export function dueLabel(dueDate: string): string {
  const diff = daysFromToday(dueDate);
  if (diff === 0) return 'Сегодня';
  if (diff === 1) return 'Завтра';
  if (diff === -1) return 'Вчера';
  const [y, m, d] = dueDate.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  if (diff > 1 && diff < 7) return WEEKDAY_SHORT[date.getDay()];
  return date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' }).replace('.', '');
}

// Срок «горит»: сегодня или просрочен (и задача не готова)
export function isDueUrgent(task: Task): boolean {
  return task.status !== 'done' && !!task.dueDate && daysFromToday(task.dueDate) <= 0;
}

// === Повторение ===

export const RECURRENCE_TYPE_LABEL: Record<Exclude<TaskRecurrenceType, 'none'>, string> = {
  daily:   'Ежедневно',
  weekly:  'Еженедельно',
  monthly: 'Ежемесячно',
  yearly:  'Ежегодно',
};

// Порт TaskRecurrenceCalculator.cs — расчёт даты следующего экземпляра серии.
// Дублирует бэкенд (тест-зеркало в __tests__/recurrence.test.ts держит их в согласии),
// чтобы календарь мог показывать будущие повторы без обращения к серверу.

// ISO-день недели (1=Пн … 7=Вс) для даты YYYY-MM-DD
function isoWeekday(iso: string): number {
  const [y, m, d] = iso.split('-').map(Number);
  const wd = new Date(y, m - 1, d).getDay();   // 0=Вс … 6=Сб
  return wd === 0 ? 7 : wd;
}

// Разница в целых днях между двумя ISO-датами (a - b); UTC, чтобы не влиял переход на летнее время
function diffDaysIso(aIso: string, bIso: string): number {
  const [ay, am, ad] = aIso.split('-').map(Number);
  const [by, bm, bd] = bIso.split('-').map(Number);
  return Math.round((Date.UTC(ay, am - 1, ad) - Date.UTC(by, bm - 1, bd)) / 86400000);
}

// Прибавить месяцы с клипованием дня на конец месяца (как DateTime.AddMonths в .NET):
// 31 января + 1 мес → 28/29 февраля; 29 февраля + 12 мес → 28 февраля
function addMonthsIso(iso: string, months: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const total = (m - 1) + months;
  const ny = y + Math.floor(total / 12);
  const nm = ((total % 12) + 12) % 12;   // 0-based месяц
  const daysInMonth = new Date(ny, nm + 1, 0).getDate();
  return toIsoDate(new Date(ny, nm, Math.min(d, daysInMonth)));
}

// Следующий срок для weekly: каждые N недель по дням недели (или по дню исходного срока)
function nextWeekly(currentIso: string, interval: number, weekdays?: number[]): string {
  let days = weekdays && weekdays.length
    ? [...new Set(weekdays.filter(d => d >= 1 && d <= 7))].sort((a, b) => a - b)
    : [isoWeekday(currentIso)];
  if (days.length === 0) days = [isoWeekday(currentIso)];

  const currentWeekMonday = addDaysIso(currentIso, 1 - isoWeekday(currentIso));
  for (let offset = 1; offset <= interval * 14; offset++) {
    const candidate = addDaysIso(currentIso, offset);
    if (!days.includes(isoWeekday(candidate))) continue;
    const candidateWeekMonday = addDaysIso(candidate, 1 - isoWeekday(candidate));
    const weeksBetween = diffDaysIso(candidateWeekMonday, currentWeekMonday) / 7;
    if (weeksBetween % interval === 0) return candidate;
  }
  return addDaysIso(currentIso, 7 * interval);
}

// Дата следующего экземпляра (YYYY-MM-DD) или null — серия закончена (until) либо правило пустое
export function nextDueDate(currentIso: string, rule: TaskRecurrence): string | null {
  const interval = Math.max(1, rule.interval);
  let next: string | null;
  switch (rule.type) {
    case 'daily':   next = addDaysIso(currentIso, interval); break;
    case 'weekly':  next = nextWeekly(currentIso, interval, rule.weekdays); break;
    case 'monthly': next = addMonthsIso(currentIso, interval); break;
    case 'yearly':  next = addMonthsIso(currentIso, interval * 12); break;
    default:        next = null;
  }
  if (next === null) return null;
  if (rule.until && next > rule.until) return null;
  return next;
}

// Развернуть повторяющиеся задачи в набор для календаря: реальные задачи + вычисленные
// будущие повторы (virtual) в окне [fromIso, toIso]. Реально существует один экземпляр серии,
// поэтому у проекций occurrenceOf = id реального экземпляра (его и открываем по клику).
const MAX_OCCURRENCES = 400;   // предохранитель от зацикливания на битом правиле

export function expandRecurringTasks(tasks: Task[], fromIso: string, toIso: string): Task[] {
  const result: Task[] = [];
  for (const t of tasks) {
    result.push(t);
    // Завершённый экземпляр не проецируем — следующий уже создан как реальная задача
    if (!t.recurrence || t.recurrence.type === 'none' || !t.dueDate || t.status === 'done') continue;

    let date = t.dueDate;
    for (let guard = 0; guard < MAX_OCCURRENCES; guard++) {
      const next = nextDueDate(date, t.recurrence);
      if (next === null || next > toIso) break;
      date = next;
      if (next < fromIso) continue;   // повтор раньше окна — пропускаем, но продолжаем перебор
      result.push({ ...t, id: `${t.id}#${next}`, dueDate: next, occurrenceOf: t.id, virtual: true });
    }
  }
  return result;
}

const ISO_WEEKDAY_SHORT = ['', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];

// «Ежедневно», «Каждые 2 нед · Пн, Ср», «Ежемесячно», «Каждые 3 г»
export function recurrenceLabel(r: TaskRecurrence): string {
  if (r.type === 'none') return '';
  const base = r.interval > 1
    ? { daily: `Каждые ${r.interval} дн`, weekly: `Каждые ${r.interval} нед`, monthly: `Каждые ${r.interval} мес`, yearly: `Каждые ${r.interval} г` }[r.type]
    : RECURRENCE_TYPE_LABEL[r.type];
  const days = r.type === 'weekly' && r.weekdays?.length
    ? ' · ' + [...r.weekdays].sort((a, b) => a - b).map(d => ISO_WEEKDAY_SHORT[d] ?? '').filter(Boolean).join(', ')
    : '';
  return base + days;
}

// === Напоминания ===

// Пресеты офсета напоминания (минуты до срока) для чипов формы
export const REMINDER_PRESETS = [0, 15, 60, 1440] as const;

// «В момент срока», «За 15 мин», «За 2 ч», «За 3 дн»
export function reminderLabel(minutes: number): string {
  if (minutes === 0) return 'В момент срока';
  if (minutes % 1440 === 0) return `За ${minutes / 1440} дн`;
  if (minutes % 60 === 0) return `За ${minutes / 60} ч`;
  return `За ${minutes} мин`;
}

// === Дефекты (TS-зеркало DefectRules.cs, волна 1) ===
//
// Задачи вида Kind == "defect" подчиняются четырём правилам. Все четыре ветки —
// no-op для обычных Task; бросают DefectRuleError с тем же сообщением, что и бэк
// (UI показывает его без перевода). Типы (TaskKind / DefectRepro / TaskVerification /
// DefectOutcome) живут в types/index.ts — бэковый контракт, фронт дефектов их принёс.
import type {
  DefectOutcome, DefectRepro, TaskKind, TaskVerification,
} from '../types';

// Re-export, чтобы фронт дефектов импортировал всё из одного места (lib/tasks),
// а не из lib/tasks + types/. Дефекто-правила + dто-типы живут рядом.
export type { TaskKind, DefectOutcome, DefectRepro, TaskVerification };

export const KIND_LABEL: Record<TaskKind, string> = {
  task: 'Задача',
  defect: 'Дефект',
};

export const OUTCOME_LABEL: Record<DefectOutcome, string> = {
  closedWithoutCheck: 'Снято без проверки',
};

// === Исполнитель ждёт устройство / остановился (ADR-016, вариант А) ===

// Задача ждёт выхода устройства локального проекта в онлайн: запуска ещё не было,
// поэтому это НЕ «в работе». У закрытой задачи отметка не значит ничего.
export function isDeviceWaiting(task: Pick<Task, 'deviceWaitSince' | 'status'>): boolean {
  return !!task.deviceWaitSince && task.status !== 'done';
}

// Длительность ожидания: «5 мин», «3 ч 20 мин» — потолок 24 ч, дни не нужны
export function deviceWaitDuration(sinceIso: string, now: number = Date.now()): string {
  const min = Math.max(0, Math.floor((now - new Date(sinceIso).getTime()) / 60000));
  if (min < 1) return 'меньше минуты';
  if (min < 60) return `${min} мин`;
  const h = Math.floor(min / 60);
  const rest = min % 60;
  return rest ? `${h} ч ${rest} мин` : `${h} ч`;
}

// Вид плашки терминальной остановки исполнителя (W4-HOLD-F5, хвост R-F5): текст, тон и
// глиф — из одной функции, а не из трёх параллельных веток. Карточка и панель деталей
// берут этот триплет целиком, поэтому причина не может получить разный текст, тон и
// глиф в разных местах.
// Глиф по категории причины: штатная пауза фичи — Pause (тот же, что у кнопки «Пауза»
// в шапке фичи); истёкшая пауза, чат которой исчез — MessageSquareOff («сообщения нет»);
// устройство и связь с ним — Unplug.
// Часть кейсов опережает бэк (feature_held — бэковая формулировка ещё не сверена, дефект
// 93658efc); синхронизация с ExecutorStopText на бэке — при закрытии 93658efc.
export interface StopVisual {
  text: string;
  tone: 'warning' | 'danger';
  icon: LucideIcon;
}

// Таблица известных кодов (бэк: ExecutorStopClassifier). Источник перевода и признака
// «код известен» для всех кодов, кроме device_wait_expired: его текст требует имени
// устройства, поэтому он строится в knownStopVisual выше таблицы (R-F17 п.3; прежний
// комментарий называл таблицу «единственной» — это было неверно). knownStopVisual спрашивает
// её сам, второго списка кодов нигде быть не может (defect c79050aa: сводка фичи переводит
// то же поле из этой же таблицы). Записи и сам объект заморожены: потребители только
// читают (R-F17 п.4).
const STOP_VISUALS: Record<string, StopVisual> = Object.freeze({
  auth_failed: Object.freeze<StopVisual>({ text: 'Не удалось авторизоваться у провайдера модели', tone: 'danger', icon: Unplug }),
  subagent_stuck: Object.freeze<StopVisual>({ text: 'Сабагент раз за разом обрывается посреди работы, добить его не удалось', tone: 'danger', icon: Unplug }),
  tool_call_leak_stuck: Object.freeze<StopVisual>({ text: 'Вызов инструмента раз за разом уходит в текст, повторить его штатно не удалось', tone: 'danger', icon: Unplug }),
  // W4-HOLD-F4 (возврат R-F4): feature_held — штатная пауза фичи (W4-HOLD-D), а не
  // авария: без своей формулировки карточка выдавала «Исполнение прервано» и
  // толкала человека перезапускать шаг, который гейт паузы всё равно отклонит.
  feature_held: Object.freeze<StopVisual>({ text: 'Фичу удержали на паузе — шаг ждёт снятия паузы', tone: 'warning', icon: Pause }),
  // W4-HOLD-F5 (п.1 R-F5): feature_held_expired — про исчезнувший чат паузы, а не про
  // оборванную связь: свой глиф MessageSquareOff, а не Unplug.
  feature_held_expired: Object.freeze<StopVisual>({ text: 'Чат исполнителя исчез за время паузы — продолжения нет, шаг нужно перезапустить', tone: 'danger', icon: MessageSquareOff }),
  // R-F17 (п.1 R-F16): interrupted_by_user — «Стоп» человека (бэк: ExecutorStopClassifier.
  // InterruptedByUserReason, ExecutorStopClassifier.cs:52, ставится TaskExecutionService.cs:1244).
  // Без записи в таблице строка «Сейчас» сводилась к «нет причины», а карточка и блок
  // «Остановлена» называли это событие «Исполнение прервано» через общий фолбэк. Формулировка —
  // та же, что у соседних поверхностей: их тексты не меняются, меняется только «Сейчас».
  interrupted_by_user: Object.freeze<StopVisual>({ text: 'Исполнение прервано', tone: 'danger', icon: Unplug }),
});

// Перевод известного кода, null — неизвестного (пометку поставил более новый бэк).
// hasOwnProperty, а не прямая индексация: имя из прототипа ('toString', 'constructor')
// не должно читаться известным кодом.
export function knownStopVisual(reason: string | null | undefined, deviceName?: string | null): StopVisual | null {
  if (reason === 'device_wait_expired') {
    return {
      text: `${deviceName ? `Устройство «${deviceName}»` : 'Устройство проекта'} не вышло на связь за 24 часа — задача не запускалась`,
      tone: 'danger',
      icon: Unplug,
    };
  }
  if (reason != null && Object.prototype.hasOwnProperty.call(STOP_VISUALS, reason)) return STOP_VISUALS[reason];
  return null;
}

// Неизвестная причина — общая формулировка, не ключ.
export function executorStopVisual(reason: string | null | undefined, deviceName?: string | null): StopVisual {
  return knownStopVisual(reason, deviceName) ?? { text: 'Исполнение прервано', tone: 'danger', icon: Unplug };
}

// Терминальная ли остановка: работа встала насовсем и ждёт человека. Зеркало
// ExecutorStopClassifier.IsTerminal на бэке: восстановимые остановки (subagent_truncated,
// tool_call_leaked) лечатся добиванием/повтором сами — плашку на карточке давать не за что.
export function isTerminalStop(reason: string | null | undefined): boolean {
  return !!reason && reason !== 'subagent_truncated' && reason !== 'tool_call_leaked';
}

// Role == "review" у колонки доски — триггер правила «дефект в ревью без шагов = отказ».
export const REVIEW_COLUMN_ROLE = 'review';

// Отдельный класс ради одной причины: фронт (TaskBoard / DefectForm) ловит его и
// показывает сообщение без перевода. Прочие throw'ы оптимистичной подготовки — баги.
export class DefectRuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DefectRuleError';
  }
}

// Предикат открытого дефекта: Kind == "defect" И Status != "done".
export function isOpenDefect(task: { kind?: TaskKind; status?: TaskStatus }): boolean {
  return task.kind === 'defect' && task.status !== 'done';
}

// 1) Отказ при попытке создать дефект сразу в Done (мимо работы наблюдателя).
export function ensureNotClosedAtCreate(task: { kind?: TaskKind; status?: TaskStatus }): void {
  if (task.kind !== 'defect') return;
  if (task.status === 'done') {
    throw new DefectRuleError(
      'Дефект нельзя создавать сразу в Done: путь прошёл проверку мимо работы.',
    );
  }
}

// 2) Отказ при переводе дефекта в Done без Verification (если Outcome != ClosedWithoutCheck).
// Дизъюнкция: Status == Done ⇒ Verification != null ИЛИ Outcome == ClosedWithoutCheck.
export function ensureVerificationOnClose(task: {
  kind?: TaskKind;
  status?: TaskStatus;
  verification?: TaskVerification | null;
  outcome?: DefectOutcome | null;
}): void {
  if (task.kind !== 'defect') return;
  if (task.status !== 'done') return;
  if (task.verification) return;
  if (task.outcome === 'closedWithoutCheck') return;
  throw new DefectRuleError(
    'Дефект нельзя закрывать без Verification: либо заполните Verification, ' +
    'либо используйте внутренний путь ClosedWithoutCheck.',
  );
}

// Эпик фичи (role=feature) с критериями приёмки без свидетельств: обычное закрытие бэк
// откажет, поэтому UI предлагает явное «Закрыть без проверки» (outcome=closedWithoutCheck).
// Шаги и прочие задачи этого пути не имеют — для них false.
export function epicNeedsCloseWithoutCheck(task: {
  role?: string | null;
  acceptance?: { id: string }[];
  evidence?: { criterionId: string; how?: string; result?: string }[];
}): boolean {
  if (task.role !== 'feature') return false;
  const criteria = task.acceptance ?? [];
  if (criteria.length === 0) return false;
  const evidence = task.evidence ?? [];
  return criteria.some(c => !evidence.some(e => e.criterionId === c.id && !!e.how?.trim() && !!e.result?.trim()));
}

// 3) Отказ при попадании дефекта в колонку с Role == "review" без заполненных Repro.Steps.
// null targetColumn или другая Role — обычное перемещение, правило не действует.
export function ensureReproOnReview(
  task: { kind?: TaskKind; repro?: DefectRepro | null },
  targetColumn: { role?: string | null } | null | undefined,
): void {
  if (task.kind !== 'defect') return;
  if (!targetColumn) return;
  if (targetColumn.role !== REVIEW_COLUMN_ROLE) return;
  if (task.repro?.steps && task.repro.steps.trim().length > 0) return;
  throw new DefectRuleError(
    'Дефект попадает в ревью без шагов воспроизведения: заполните Repro.Steps.',
  );
}

// 4) Закрытие дефекта внутренним путём — единая точка для будущих ClosedWithoutCheck-исходов.
export function computeClosedWithoutCheck(): DefectOutcome {
  return 'closedWithoutCheck';
}

// === Kanban-доска: порядок карточек, сортировка, дорожки (swimlanes) ===

// Значение Order для вставки карточки между соседями (midpoint) или на край колонки.
// prev — order карточки сверху слота, next — снизу. Шаг края 1000 (как на бэке).
export function computeOrder(prev?: number, next?: number): number {
  if (prev !== undefined && next !== undefined) return (prev + next) / 2;
  if (prev !== undefined) return prev + 1000;
  if (next !== undefined) return next - 1000;
  return 1000;
}

// Сортировка карточек в колонке: по Order, тай-брейк приоритет → срок → создание.
// Тай-брейк даёт осмысленный дефолт для нулевых (legacy) Order до первого drag.
export function boardCardSort(a: Task, b: Task): number {
  const ao = a.order ?? 0, bo = b.order ?? 0;
  if (ao !== bo) return ao - bo;
  const ap = PRIORITY_ORDER.indexOf(a.priority), bp = PRIORITY_ORDER.indexOf(b.priority);
  if (ap !== bp) return ap - bp;
  const ad = a.dueDate ?? '9999', bd = b.dueDate ?? '9999';
  if (ad !== bd) return ad < bd ? -1 : 1;
  return a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0;
}

// Дефолтные колонки доски (когда у проекта нет кастомных, а также хаб-доска и личные задачи):
// 3 колонки = 3 категории статусов. Id = категория (совпадает со status задачи).
export const DEFAULT_BOARD_COLUMNS: BoardColumn[] = [
  { id: 'todo', name: STATUS_LABEL.todo, category: 'todo' },
  { id: 'inProgress', name: STATUS_LABEL.inProgress, category: 'inProgress' },
  { id: 'done', name: STATUS_LABEL.done, category: 'done' },
];

// Колонки для рендера: кастомные проекта или дефолтные 3
export function resolveColumns(columns?: BoardColumn[]): BoardColumn[] {
  return columns && columns.length ? columns : DEFAULT_BOARD_COLUMNS;
}

// Цвет колонки: явный или по её категории
export function columnColor(col: BoardColumn): string {
  return col.color || STATUS_DOT[col.category];
}

// В какую колонку попадает задача: явная (если её категория совпадает со статусом),
// иначе — первая колонка категории статуса; фолбэк — первая колонка.
export function taskColumnKey(task: Task, columns: BoardColumn[]): string {
  if (task.columnId) {
    const c = columns.find(x => x.id === task.columnId);
    if (c && c.category === task.status) return c.id;
  }
  const byCat = columns.find(x => x.category === task.status);
  return byCat?.id ?? columns[0]?.id ?? task.status;
}

export type BoardGroupBy = 'none' | 'priority' | 'assignee' | 'project' | 'due';

export const BOARD_GROUP_LABEL: Record<BoardGroupBy, string> = {
  none: 'Без дорожек',
  priority: 'По приоритету',
  assignee: 'По исполнителю',
  project: 'По проекту',
  due: 'По сроку',
};

// Дорожка доски (swimlane): набор задач + подпись/цвет строки
export interface BoardLane {
  key: string;          // стабильный ключ дорожки (для droppable id и cross-lane правок)
  label: string;
  color?: string;       // точка-маркер строки
  tasks: Task[];
}

// Ведёрки для группировки «по сроку»
type DueBucket = 'overdue' | 'today' | 'tomorrow' | 'week' | 'later' | 'none';
function dueBucket(task: Task): DueBucket {
  if (!task.dueDate) return 'none';
  const d = daysFromToday(task.dueDate);
  if (d < 0) return 'overdue';
  if (d === 0) return 'today';
  if (d === 1) return 'tomorrow';
  if (d <= 7) return 'week';
  return 'later';
}
const DUE_BUCKET_ORDER: DueBucket[] = ['overdue', 'today', 'tomorrow', 'week', 'later', 'none'];
const DUE_BUCKET_LABEL: Record<DueBucket, string> = {
  overdue: 'Просрочено', today: 'Сегодня', tomorrow: 'Завтра',
  week: 'На этой неделе', later: 'Позже', none: 'Без срока',
};
const DUE_BUCKET_COLOR: Record<DueBucket, string> = {
  overdue: C.danger, today: C.accent, tomorrow: C.warning,
  week: C.success, later: C.textMuted, none: C.textMuted,
};

export const ASSIGNEE_LABEL: Record<string, string> = { me: 'Я', claude: 'AI', none: 'Не назначен' };

// Имена дорожек «по исполнителю» для ОБЩЕГО проекта (S2b-F5): userId → имя.
// Вызывающий строит их из вида участников (владелец первым, затем участники).
// Без этого контекста дорожки прежние (Я/AI/Не назначен) — личный проект и хаб.
export interface BoardAssigneePeople {
  names: Map<string, string>;
  // id владельца: старый 'me' без assigneeUserId относится к нему (К9)
  ownerUserId?: string | null;
}

// Разбить задачи на дорожки согласно groupBy. Порядок дорожек фиксирован
// (приоритет/срок — по важности), у проектов — личные первыми. Пустые дорожки не рисуем.
export function boardLanes(
  tasks: Task[], groupBy: BoardGroupBy, projectsById: Map<string, { name: string }>,
  assigneePeople?: BoardAssigneePeople,
): BoardLane[] {
  if (groupBy === 'none') return [{ key: 'all', label: '', tasks }];

  const byKey = new Map<string, Task[]>();
  const push = (k: string, t: Task) => {
    const arr = byKey.get(k); if (arr) arr.push(t); else byKey.set(k, [t]);
  };

  if (groupBy === 'priority') {
    tasks.forEach(t => push(t.priority, t));
    return PRIORITY_ORDER.filter(p => byKey.has(p))
      .map(p => ({ key: p, label: PRIORITY_LABEL[p], color: PRIORITY_COLOR[p], tasks: byKey.get(p)! }));
  }
  if (groupBy === 'assignee') {
    if (assigneePeople) {
      // Общий проект (S2b-F5): дорожки разведены по assigneeUserId. AI — 'claude';
      // участник — дорожка с его именем; любая человеческая задача без id — дорожка
      // владельца: и старый 'me' без id (К9), и задача вообще без assignee — бэк
      // (TaskManager.ResolveMeUserId) читает Assignee=null как Me без id, т.е. владельца;
      // 'none' («Без исполнителя») остаётся для id, которого нет в names (ушедший/неизвестный)
      tasks.forEach(t => {
        if (t.assignee === 'claude') { push('claude', t); return; }
        const uid = t.assigneeUserId ?? assigneePeople.ownerUserId ?? undefined;
        const name = uid ? assigneePeople.names.get(uid) : undefined;
        push(name ? 'u:' + uid : 'none', t);
      });
      const lanes: BoardLane[] = [];
      if (byKey.has('claude')) lanes.push({ key: 'claude', label: ASSIGNEE_LABEL.claude, tasks: byKey.get('claude')! });
      // Дорожки участников — в порядке списка имён (владелец первым)
      for (const [uid, name] of assigneePeople.names) {
        const k = 'u:' + uid;
        if (byKey.has(k)) lanes.push({ key: k, label: name, tasks: byKey.get(k)! });
      }
      // В общем проекте подпись строки — «Без исполнителя» (тот же термин, что в карточке),
      // а не прежнее «Не назначен» личного вида
      if (byKey.has('none')) lanes.push({ key: 'none', label: 'Без исполнителя', tasks: byKey.get('none')! });
      return lanes;
    }
    tasks.forEach(t => push(t.assignee ?? 'none', t));
    return ['claude', 'me', 'none'].filter(k => byKey.has(k))
      .map(k => ({ key: k, label: ASSIGNEE_LABEL[k], tasks: byKey.get(k)! }));
  }
  if (groupBy === 'due') {
    tasks.forEach(t => push(dueBucket(t), t));
    return DUE_BUCKET_ORDER.filter(b => byKey.has(b))
      .map(b => ({ key: b, label: DUE_BUCKET_LABEL[b], color: DUE_BUCKET_COLOR[b], tasks: byKey.get(b)! }));
  }
  // project: личные (none) первыми, затем проекты в порядке появления
  tasks.forEach(t => push(t.projectId ?? 'none', t));
  const keys = [...byKey.keys()].sort((a, b) => (a === 'none' ? -1 : b === 'none' ? 1 : 0));
  return keys.map(k => ({
    key: k,
    label: k === 'none' ? NO_PROJECT_LABEL : projectsById.get(k)?.name ?? 'Проект',
    color: projectColor(k === 'none' ? null : k).main,
    tasks: byKey.get(k)!,
  }));
}
