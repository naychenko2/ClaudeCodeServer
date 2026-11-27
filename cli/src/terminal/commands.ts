// CommandRegistry — единый реестр slash-команд (§7.3 разреза; макет cli-terminal-v1.html):
// имя, синтаксис, описание, acceptsArgument и handler. /help, всплывающая подсказка и
// выполнение читают только эти записи — отдельного списка описаний нет.
//
// Конкурентность (§4.4): каждый выбор контекста получает generation и применяется только
// последний. Два одновременных /open A и /open B не могут вернуть A поверх B; ошибка
// старого запроса не затирает новый. POST создания после неизвестного исхода не повторяется:
// idempotency key у этих ручек нет, автоповтор дал бы второй чат.
//
// Путь каждой команды к инварианту (§4.3): /projects → GET projects; /use → GET projects;
// /chats → GET project sessions или GET chats; /new → POST project sessions или POST chats;
// /personas → GET personas scope=context; /talk → POST persona chats; /open и --chat →
// GET chat + соответствующая history; /history → только уже выбранная history-ручка.

import { ApiClient, ConnectionError } from '../api/client.ts';
import type { PersonaDto, ProjectDto, SessionDto } from '../api/types.ts';
import type { PendingMessage } from '../protocol/serverMessages.ts';
import type { StoredMessage } from '../protocol/storedMessages.ts';
import { formatQueueLines, userMessageLabel, type LiveSession } from '../session/controller.ts';
import { cellWidth, truncateToCells } from './context-line.ts';
import { TerminalRenderer } from './renderer.ts';
import { TextPicker } from './text-picker.ts';

/** Личное пространство в списках и статусе: чаты без проекта (§4.3). */
export const PERSONAL_LABEL = 'Личное · чаты без проекта';

/** /history без числа — столько же записей, что в демо макета. */
export const DEFAULT_HISTORY_COUNT = 8;
/** При открытии чата показывается короткий хвост, а не весь снимок (тот же порядок, что в макете). */
const OPEN_HISTORY_COUNT = 4;
const MAX_HISTORY_COUNT = 50;

export type ContextState = {
  /** null — личное пространство (чаты без проекта). */
  projectId: string | null;
  projectName: string;
  chat: SessionDto | null;
  /** Полный снимок истории открытого чата; /history показывает его локально (§4.4). */
  history: StoredMessage[];
};

/**
 * Выбранный контекст с номером выбора. apply() принимает результат только своего
 * поколения: поздний ответ older выбора молча отбрасывается, а не возвращает older.
 */
export class ContextStore {
  private generation = 0;
  private state: ContextState = { projectId: null, projectName: PERSONAL_LABEL, chat: null, history: [] };

  get current(): ContextState {
    return this.state;
  }

  /** Новый выбор контекста: следующий номер и есть «последний намерение». */
  nextGeneration(): number {
    this.generation += 1;
    return this.generation;
  }

  isCurrent(generation: number): boolean {
    return generation === this.generation;
  }

  /** Применить патч своего поколения. false — выбор уже сделал более поздний запрос. */
  apply(generation: number, patch: Partial<ContextState>): boolean {
    if (!this.isCurrent(generation)) return false;
    this.state = { ...this.state, ...patch };
    return true;
  }

  /**
   * Сверенная с сервером история открытого чата (S4). Чат сверяет контроллер, поэтому
   * проверяется только совпадение id: снимок чужого чата выбранный контекст не меняет.
   */
  replaceHistory(sessionId: string, history: StoredMessage[]): void {
    if (this.state.chat?.id !== sessionId) return;
    this.state = { ...this.state, history };
  }

  /** Переименование на сервере меняет заголовок открытого чата. */
  renameChat(sessionId: string, name: string): void {
    const chat = this.state.chat;
    if (chat === null || chat.id !== sessionId) return;
    this.state = { ...this.state, chat: { ...chat, name } };
  }

  /** Удалённый на сервере чат перестаёт быть выбранным: /history больше не показывает его. */
  closeChat(sessionId: string): void {
    if (this.state.chat?.id !== sessionId) return;
    this.state = { ...this.state, chat: null, history: [] };
  }
}

export type CommandContext = {
  api: ApiClient;
  token: string;
  ctx: ContextStore;
  renderer: TerminalRenderer;
  /** Живой канал (S3b): если он есть, открытие чата идёт через JoinSession → history. */
  session?: LiveSession | null;
  /**
   * Открыть picker очереди в редакторе ввода (CLI-UI-3c): его ставит REPL — тот же
   * порядок, что с prefill через renderer.inputZone: владелец строки подключает
   * свой шов, команда им пользуется. Источник — getter снимка и getter занятости:
   * открытый picker следует за живым состоянием, а не за копией момента вызова.
   * Без REPL'а (тест команды напрямую) шва нет: /queue остаётся печатью списка.
   */
  openQueue?: (source: () => readonly PendingMessage[], isBusy: () => boolean) => void;
};

export type CommandSpec = {
  name: string;
  /** Строка синтаксиса для /help и подсказки. */
  usage: string;
  /** Однострочное описание: тот же текст идёт в popup и в /help. */
  description: string;
  acceptsArgument: boolean;
  /**
   * Правило доступности от текущего контекста (CLI-UI-3b): его читают фильтр, /help
   * и выполнение — одной и той же записью, отдельного «списка доступного» нет.
   * Опущено — команда доступна всегда. Недоступная не показывается в подсказке и не
   * выполняется: прямой ввод отвечает строкой о недоступности, без обращения к hub.
   */
  available?: (c: CommandContext) => boolean;
  run: (c: CommandContext, args: string[]) => Promise<void>;
};

export type CommandRegistry = readonly CommandSpec[];

/** Единственное место, где правило доступности читается. */
export function isCommandAvailable(spec: CommandSpec, c: CommandContext): boolean {
  return spec.available === undefined || spec.available(c);
}

/** Записи реестра, доступные сейчас: тем же списком живут /help и фильтр. */
export function availableSpecs(registry: CommandRegistry, c: CommandContext): CommandSpec[] {
  return registry.filter((spec) => isCommandAvailable(spec, c));
}

/**
 * Фильтр подсказки по префиксу без учёта регистра (тот же, что в макете).
 * С контекстом — только записи, доступные сейчас: /stop в покое не попадает в список.
 */
export function filterByPrefix(registry: CommandRegistry, prefix: string, c?: CommandContext): CommandSpec[] {
  const needle = prefix.toLowerCase();
  return registry.filter((spec) =>
    spec.name.toLowerCase().startsWith(needle) && (c === undefined || isCommandAvailable(spec, c)));
}

/** Дописать к набранному префиксу выбранную команду; с аргументом — сразу с пробелом. */
export function completionInput(prefix: string, spec: CommandSpec): string {
  return spec.acceptsArgument ? `${spec.name} ` : spec.name;
}

/**
 * Ширина колонки usage: самая широкая из показанных строк, но не шире терминала —
 * на 40 колонках колонка сжимается, а не разъезжает (запас 4: маркер «>»/отступ и пробелы).
 */
function usageColumnWidth(specs: readonly CommandSpec[], columns: number | undefined): number {
  const widest = Math.max(...specs.map((spec) => cellWidth(spec.usage)));
  return columns === undefined ? widest : Math.max(4, Math.min(widest, Math.max(0, columns - 4)));
}

/**
 * Строки списка команд: usage колонкой, описание — из той же записи реестра.
 * Отступа строки здесь нет: маркер/отступ — дело представляющей стороны (picker
 * ставит «> » или два пробела, /help — свой отступ), и один и тот же текст строки
 * не получает двойной отбивки.
 * С `columns` каждая строка обрезается по ширине терминала форматтером CLI-UI-3a
 * (cellWidth/truncateToCells): при 40 колонках ни одна строка не выходит за них.
 */
export function formatCommandLines(
  specs: readonly CommandSpec[],
  columns?: number,
): string[] {
  if (specs.length === 0) return [];
  const column = usageColumnWidth(specs, columns);
  return specs.map((spec) => {
    const usage = truncateToCells(spec.usage, column);
    const line = `${usage.padEnd(column + 2)}${spec.description}`;
    if (columns === undefined) return line;
    // И маркер представляющей стороны — часть строки: граница считается с ним,
    // иначе строка под «> » или отступом выезжала бы за терминал на 2 ячейки.
    return truncateToCells(line, Math.max(0, columns - 2));
  });
}

/**
 * Строки /help: тот же формат, те же описания и то же правило доступности, что у
 * всплывающей подсказки (одна запись реестра на все три пути). С контекстом — только
 * доступные сейчас команды; без него — весь реестр (сравка и справка о всём).
 */
export function helpLines(registry: CommandRegistry, c?: CommandContext): string[] {
  const specs = c === undefined ? registry : availableSpecs(registry, c);
  return [
    'Команды:',
    ...formatCommandLines(specs).map((line) => `  ${line}`),
    'Подсказка при вводе «/»: префикс фильтрует список, Tab дописывает, Enter выполняет, Esc скрывает.',
    'Ctrl+C во время хода — Interrupt; повторно — выход. В покое: очистить ввод, затем выход.',
    'Разрешение инструмента: ↑/↓ и Enter — выбор (начальный — «отклонить»); быстрый путь: 1 или y — один раз, 3, n или Enter — отклонить.',
    'Обрыв связи: лента сверяется с историей, ход на сервере не останавливается.',
    'Выход из терминала не останавливает серверный ход.',
  ];
}

/** Аргумент вида «номер в последнем списке» (тот же разбор, что в макете). */
function indexOf(arg: string): number {
  return /^\d+$/.test(arg) ? Number(arg) - 1 : -1;
}

function resolveTarget<T extends { id: string }>(list: T[], arg: string): T | null {
  const index = indexOf(arg);
  if (index >= 0 && index < list.length) return list[index]!;
  return list.find((item) => item.id === arg) ?? null;
}

function nameOf(session: SessionDto): string {
  const name = typeof session.name === 'string' ? session.name.trim() : '';
  return name !== '' ? name : 'без названия';
}

function shortTime(iso: string | undefined): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '—';
  const date = new Date(ms);
  const sameDay = new Date().toISOString().slice(0, 10) === date.toISOString().slice(0, 10);
  const dd = String(date.getDate()).padStart(2, '0');
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mi = String(date.getMinutes()).padStart(2, '0');
  return sameDay ? `${hh}:${mi}` : `${dd}.${mm}`;
}

/** История открытого чата — по projectId самого чата, а не по текущему контексту. */
async function readHistoryOf(api: ApiClient, token: string, session: SessionDto): Promise<StoredMessage[]> {
  return session.projectId
    ? await api.projectSessionHistory(token, session.projectId, session.id)
    : await api.chatHistory(token, session.id);
}

/** Имя чата для строк статуса и заголовка: с id — его не перепутать с другим чатом. */
function chatLabel(session: SessionDto): string {
  return `${nameOf(session)} · ${session.id}`;
}

/**
 * Открытие чата при живом канале: JoinSession идёт ДО history (окна потери live-событий
 * нет), затем печатается снимок, затем — буфер, накопленный за время загрузки.
 * Возвращает false, если канала нет: тогда работает прежний путь S2.
 */
async function openThroughLive(
  c: CommandContext,
  session: SessionDto,
  generation: number,
): Promise<boolean> {
  const live = c.session;
  if (live === undefined || live === null) return false;
  const opened = await live.open(session);
  // null — выбор перебит более поздним open: печатать старый чат нельзя.
  if (opened === null) return true;
  if (!c.ctx.apply(generation, { chat: session, history: opened.history })) return true;
  // Строка контекста — про выбранный чат: её обновляет контроллер (он знает модель),
  // после того как выбор применён. До следующего события это единственный честный
  // момент, когда строка говорит именно этот чат.
  live.contextChanged?.();
  printOpened(c, session, opened.history);
  live.flushBuffered();
  return true;
}

/** Печать открытого чата и его снимка; история пустая — empty-state, а не молчание. */
function printOpened(c: CommandContext, session: SessionDto, history: StoredMessage[]): void {
  const { ctx, renderer } = c;
  renderer.print(`── ${ctx.current.projectName} / ${chatLabel(session)}`, 'muted');
  if (history.length === 0) {
    renderer.print('История пуста. Здесь пока ничего не было.', 'muted');
    renderer.print('Напишите первое сообщение — оно начнёт ход.', 'muted');
    return;
  }
  printHistory(c, history, OPEN_HISTORY_COUNT);
}

function printHistory(c: CommandContext, history: StoredMessage[], count: number): void {
  const { renderer } = c;
  const shown = history.slice(Math.max(0, history.length - count));
  renderer.print(`История: последние ${shown.length} из ${history.length}.`, 'muted');
  for (const item of shown) {
    // История приходит из REST без разбора (S2), поэтому поля читаются с запасным
    // значением: форма записи проверена только типом, но не рантаймом.
    switch (item.kind) {
      case 'user_message':
        // Та же подпись, что в живой ленте: реплика — «Вы: », доклад по имени чата —
        // «Из «…»: », авто-доклад — «Авто: » (общая userMessageLabel, не дублируем).
        renderer.print(`${userMessageLabel(item)}${item.text ?? ''}`);
        break;
      case 'text':
        renderer.print(`Ответ: ${item.text ?? ''}`);
        break;
      case 'tool_use':
        renderer.print(`· инструмент: ${item.name ?? '—'}`);
        break;
      case 'result':
        renderer.print(`· итог: ${item.subtype ?? '—'}`);
        break;
      case 'error':
        renderer.error(`Ошибка хода: ${item.text ?? ''}`);
        break;
      case 'interrupted':
        renderer.print('· ход остановлен пользователем');
        break;
      case 'session_started':
        renderer.print(`· ход: ${item.model ?? '—'} · ${item.mode ?? '—'}`, 'muted');
        break;
      case 'thinking':
        renderer.print('· размышление (свёрнуто)', 'muted');
        break;
      default:
        // Неизвестный kind — не ошибка и не падение REPL (§4.2).
        break;
    }
  }
}

async function listChatsOfContext(c: CommandContext): Promise<SessionDto[]> {
  const { api, token, ctx } = c;
  const context = ctx.current;
  return context.projectId === null
    ? await api.chats(token)
    : await api.projectSessions(token, context.projectId);
}

async function runProjects(c: CommandContext): Promise<void> {
  const { api, token, renderer } = c;
  const list = await api.projects(token);
  if (list.length === 0) {
    renderer.print('Проектов пока нет.', 'muted');
    renderer.print('Личное пространство доступно без проекта: /use 0.', 'muted');
    return;
  }
  renderer.print('Проекты:');
  list.forEach((project: ProjectDto, index: number) => {
    const count = typeof project.sessionCount === 'number' ? project.sessionCount : 0;
    renderer.print(`  ${index + 1}  ${project.name} · ${count} чат(ов)`);
  });
  renderer.print(`  0  ${PERSONAL_LABEL}`);
  renderer.print('Выбор: /use 1 · личные чаты: /use 0', 'muted');
}

async function runUse(c: CommandContext, args: string[]): Promise<void> {
  const { api, token, ctx, renderer } = c;
  const arg = args[0];
  if (arg === undefined) {
    renderer.print('Использование: /use <номер|id>. Список: /projects.', 'muted');
    return;
  }
  if (arg === '0' || arg === 'personal') {
    const generation = ctx.nextGeneration();
    ctx.apply(generation, { projectId: null, projectName: PERSONAL_LABEL, chat: null, history: [] });
    // Строка контекста (если её держит живой контроллер) следует за выбором: тот же
    // источник правды, что и заголовок.
    c.session?.contextChanged?.();
    renderer.print('Контекст выбран: Личное — чаты без проекта.', 'success');
    renderer.print('Дальше: /chats — список; /new [название] — новый чат.', 'muted');
    return;
  }
  const generation = ctx.nextGeneration();
  const list = await api.projects(token);
  if (!ctx.isCurrent(generation)) return; // более поздний выбор уже сделал своё
  const project = resolveTarget(list, arg);
  if (!project) {
    renderer.error('Проект не найден. Откройте список: /projects.');
    return;
  }
  ctx.apply(generation, { projectId: project.id, projectName: project.name, chat: null, history: [] });
  // Строка контекста следует за выбором и без открытого чата: тот же источник правды,
  // что и заголовок (ContextStore.apply пассивен — сам он не уведомляет).
  c.session?.contextChanged?.();
  renderer.print(`Проект выбран: ${project.name}.`, 'success');
  renderer.print('Дальше: /chats — список; /new [название] — новый чат.', 'muted');
}

async function runChats(c: CommandContext): Promise<void> {
  const { ctx, renderer } = c;
  const list = await listChatsOfContext(c);
  renderer.print(`Чаты · ${ctx.current.projectName}:`);
  if (list.length === 0) {
    renderer.print('Чатов пока нет.', 'muted');
    renderer.print('Создайте первый: /new [название].', 'muted');
    return;
  }
  list.forEach((session: SessionDto, index: number) => {
    renderer.print(`  ${index + 1}  ${chatLabel(session)} · ${session.status ?? '—'} · ${shortTime(session.updatedAt)}`);
  });
  renderer.print('Открыть: /open 1 · создать: /new · персона: /personas', 'muted');
}

async function runOpen(c: CommandContext, args: string[]): Promise<void> {
  const { api, token, ctx, renderer } = c;
  const arg = args[0];
  if (arg === undefined) {
    renderer.print('Использование: /open <номер|id>. Список: /chats.', 'muted');
    return;
  }
  const generation = ctx.nextGeneration();
  let session: SessionDto | null;
  if (indexOf(arg) >= 0) {
    const list = await listChatsOfContext(c);
    if (!ctx.isCurrent(generation)) return;
    session = list[indexOf(arg)] ?? null;
  } else {
    // Прямой id: сначала GET чата — он же даёт projectId для правильной history-ручки.
    session = await api.chat(token, arg);
  }
  if (!ctx.isCurrent(generation)) return;
  if (!session) {
    renderer.error('Чат не найден. Откройте список: /chats.');
    return;
  }
  if (await openThroughLive(c, session, generation)) return;
  const history = await readHistoryOf(api, token, session);
  // Поздний ответ older выбора не затирает новый: проверка перед печатью и перед apply().
  if (!ctx.apply(generation, { chat: session, history })) return;
  printOpened(c, session, history);
}

async function runNew(c: CommandContext, args: string[]): Promise<void> {
  const { api, token, ctx, renderer } = c;
  const name = args.join(' ').trim();
  const generation = ctx.nextGeneration();
  const context = ctx.current;
  // Ровно одна попытка POST: после неизвестного исхода автоповтора нет (§4.4).
  const created = context.projectId === null
    ? await api.createChat(token, name.length > 0 ? name : undefined)
    : await api.createProjectSession(token, context.projectId, name.length > 0 ? name : undefined);
  if (!ctx.isCurrent(generation)) return;
  renderer.print(`Чат создан: ${chatLabel(created)}.`, 'success');
  if (await openThroughLive(c, created, generation)) return;
  const history = await readHistoryOf(api, token, created);
  if (!ctx.apply(generation, { chat: created, history })) return;
  printOpened(c, created, history);
}

async function runPersonas(c: CommandContext): Promise<void> {
  const { api, token, ctx, renderer } = c;
  const list = await api.personas(token, ctx.current.projectId ?? undefined);
  renderer.print(`Персоны · ${ctx.current.projectName}:`);
  if (list.length === 0) {
    renderer.print('Персон в этом контексте нет.', 'muted');
    return;
  }
  list.forEach((persona: PersonaDto, index: number) => {
    const scope = persona.projectId ? 'проект' : 'глобальная';
    renderer.print(`  ${index + 1}  ${persona.name} · ${persona.handle ?? '—'} · ${scope}`);
  });
  renderer.print('Новый чат с персоной: /talk 1', 'muted');
}

async function runTalk(c: CommandContext, args: string[]): Promise<void> {
  const { api, token, ctx, renderer } = c;
  const arg = args[0];
  if (arg === undefined) {
    renderer.print('Использование: /talk <номер|id>. Список: /personas.', 'muted');
    return;
  }
  const generation = ctx.nextGeneration();
  let personaId = arg;
  if (indexOf(arg) >= 0) {
    const list = await api.personas(token, ctx.current.projectId ?? undefined);
    if (!ctx.isCurrent(generation)) return;
    const persona = resolveTarget(list, arg);
    if (!persona) {
      renderer.error('Персона не найдена. Откройте список: /personas.');
      return;
    }
    personaId = persona.id;
  }
  // Ровно одна попытка POST: отказанное создание не повторяется без человека.
  const created = await api.createPersonaChat(token, personaId, ctx.current.projectId ?? undefined);
  if (!ctx.isCurrent(generation)) return;
  renderer.print('Новый чат с персоной создан.', 'success');
  if (await openThroughLive(c, created, generation)) return;
  const history = await readHistoryOf(api, token, created);
  if (!ctx.apply(generation, { chat: created, history })) return;
  printOpened(c, created, history);
}

async function runHistory(c: CommandContext, args: string[]): Promise<void> {
  const { ctx, renderer } = c;
  if (ctx.current.chat === null) {
    renderer.print('Сначала откройте чат: /chats → /open 1 или создайте: /new.', 'muted');
    return;
  }
  const arg = args[0];
  let count = DEFAULT_HISTORY_COUNT;
  if (arg !== undefined) {
    const parsed = Number(arg);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_HISTORY_COUNT) {
      renderer.print(`Использование: /history [1..${MAX_HISTORY_COUNT}].`, 'muted');
      return;
    }
    count = parsed;
  }
  const history = ctx.current.history;
  if (history.length === 0) {
    renderer.print('История пуста. Здесь пока ничего не было.', 'muted');
    return;
  }
  printHistory(c, history, count);
}

/**
 * Доступность /stop: только при живом занятом ходе. Единственная проверка этой
 * доступности живёт в REPL (runLine): фильтр, /help и выполнение читают одно правило
 * и одно состояние — смена busy между показом списка и Enter не доходит до handler'а.
 * read-only чтение контроллера (isBusy), состояния он не меняет.
 */
function stopAvailable(c: CommandContext): boolean {
  return c.session !== undefined && c.session !== null && c.session.isBusy();
}

/** Живой канал открыт: очередь и её снимок существуют только при нём. */
function hasLiveSession(c: CommandContext): boolean {
  return c.session !== undefined && c.session !== null;
}

async function runStop(c: CommandContext): Promise<void> {
  if (c.session === undefined || c.session === null) {
    c.renderer.print('Живой ход не подключён: /stop работает в запущенном REPL.', 'muted');
    return;
  }
  // /stop — то же, что первый Ctrl+C во время хода: ровно один Interrupt за серверный ход.
  await c.session.interrupt();
}

/**
 * Строки очереди для /queue и для быстрого пути `/queue N`: тот же форматтер, что
 * печатает автомат изменений (одна форма о одном снимке — две разные ленты о очереди
 * были бы дефектом). Печать — read-only: ничего не изымается и не отправляется.
 */
function queueLinesOf(c: CommandContext): string[] {
  const live = c.session;
  if (live === undefined || live === null) return [];
  return formatQueueLines(live.pendingSnapshot, live.isBusy());
}

/**
 * /queue [N] (CLI-UI-3c): снимок очереди строками scrollback, без постоянной панели.
 * Без аргумента — весь список с номерами [1]..[N]; при занятом ходе форматтер
 * отделяет queued от активного хода. С номером — быстрый путь к ПОЛНОМУ тексту
 * одной реплики: тот же текст, что дал бы Enter в picker'е.
 */
async function runQueue(c: CommandContext, args: string[]): Promise<void> {
  const live = c.session;
  if (live === undefined || live === null) {
    c.renderer.print('Живого канала нет: очередь сообщений есть только в открытом чате.', 'muted');
    return;
  }
  const items = live.pendingSnapshot;
  const arg = args[0];
  if (arg !== undefined) {
    const index = indexOf(arg);
    if (index < 0 || index >= items.length) {
      c.renderer.print(`В очереди нет реплики ${arg}. Список: /queue.`, 'muted');
      return;
    }
    printQueuedText(c.renderer, items[index]!);
    return;
  }
  for (const line of queueLinesOf(c)) c.renderer.print(line, 'muted');
  if (items.length > 0) {
    // Строки живут в picker'е ровно в этой команде: постоянной панели очереди нет.
    c.renderer.print('Выбор: /queue — ↑/↓ и Enter (полный текст), ←/→ — страницы, Esc — закрыть.', 'muted');
    // Источник — снимок и занятость как getters: открытый picker следует за новым
    // снимком, а не держит копию момента вызова.
    c.openQueue?.(() => live.pendingSnapshot, () => live.isBusy());
  }
}

/**
 * Полный текст выбранной реплики — новым блоком scrollback (read-only просмотр):
 * сообщение остаётся на сервере и не отправляется повторно.
 */
export function printQueuedText(renderer: TerminalRenderer, item: PendingMessage): void {
  const from = item.senderChatName !== null && item.senderChatName !== '' ? ` · из «${item.senderChatName}»` : '';
  renderer.print(`Полная реплика из очереди${from}:`, 'muted');
  renderer.print(item.text);
  renderer.print('Сообщение остаётся в очереди: оно не отправлено повторно.', 'muted');
}

/**
 * Доступность /restore (CLI-UI-3c): ровно когда есть сохранённый текст «Стопа»,
 * который не удалось вставить в занятый буфер. Того же правила видит фильтр, /help
 * и выполнение (одна запись реестра, как у /stop).
 */
function restoreAvailable(c: CommandContext): boolean {
  return c.session !== undefined && c.session !== null && c.session.canRestore;
}

/**
 * /restore: только повторяет локальный prefill — вставляет сохранённый текст в пустой
 * буфер. После успеха сохранение снимается (второй /restore второй вставки не даёт);
 * при занятом буфере текст остаётся и человек сам решает, когда освободить строку.
 * Новых серверных вызовов нет: текст уже у клиента.
 */
async function runRestore(c: CommandContext): Promise<void> {
  const live = c.session;
  if (live === undefined || live === null) return;
  if (live.restoreComposer()) {
    c.renderer.print('Сохранённое сообщение возвращено в строку ввода: отредактируй и отправь.', 'muted');
  } else {
    c.renderer.print('Строка ввода занята: набранный черновик не затёрт. Очисти её и повтори /restore.', 'muted');
  }
}

/** Реестр S2: каталоги, выбор контекста, создание чата, история и справка. */
export function createCommandRegistry(): CommandRegistry {
  return [
    { name: '/projects', usage: '/projects', description: 'список проектов', acceptsArgument: false, run: (c) => runProjects(c) },
    { name: '/use', usage: '/use <n|id>', description: 'выбрать проект (0 — чаты без проекта)', acceptsArgument: true, run: (c, a) => runUse(c, a) },
    { name: '/chats', usage: '/chats', description: 'список чатов выбранного контекста', acceptsArgument: false, run: (c) => runChats(c) },
    { name: '/open', usage: '/open <n|id>', description: 'открыть чат по номеру или id', acceptsArgument: true, run: (c, a) => runOpen(c, a) },
    { name: '/new', usage: '/new [название]', description: 'создать новый чат', acceptsArgument: true, run: (c, a) => runNew(c, a) },
    { name: '/personas', usage: '/personas', description: 'список персон текущего контекста', acceptsArgument: false, run: (c) => runPersonas(c) },
    { name: '/talk', usage: '/talk <n|id>', description: 'открыть новый чат с персоной', acceptsArgument: true, run: (c, a) => runTalk(c, a) },
    { name: '/history', usage: '/history [N]', description: 'показать последние сообщения открытого чата', acceptsArgument: true, run: (c, a) => runHistory(c, a) },
    // /stop живёт в реестре всегда, но доступен только при занятом ходе: в покое его
    // нет ни в подсказке, ни в /help, а прямой ввод отвечает строкой без hub.
    { name: '/stop', usage: '/stop', description: 'прервать идущий ход', acceptsArgument: false, available: stopAvailable, run: (c) => runStop(c) },
    // /quit (в любой записи, в том числе с аргументом) и /help выполняет REPL: здесь
    // запись живёт только для справки и подсказки, handler'а нет.
    { name: '/quit', usage: '/quit', description: 'выйти; серверный ход не останавливается', acceptsArgument: false, run: async () => {} },
    // /queue — read-only снимок очереди (CLI-UI-3c): ничего не изымает и не отправляет,
    // потому доступен при живом канале, а не только при занятом ходе. Порядок после
    // /quit держит и префиксный путь: '/qu' дописывает /quit (тот же, что был), '/que'
    // ведёт к /queue.
    { name: '/queue', usage: '/queue [N]', description: 'показать очередь сообщений или полный текст реплики N', acceptsArgument: true, available: hasLiveSession, run: (c, a) => runQueue(c, a) },
    // /restore доступен только при сохранённом тексте «Стопа» (тот же порядок, что в
    // макете): в покое без сохранения его нет ни в подсказке, ни в /help.
    { name: '/restore', usage: '/restore', description: 'вернуть сохранённый текст в строку ввода', acceptsArgument: false, available: restoreAvailable, run: (c) => runRestore(c) },
    { name: '/help', usage: '/help', description: 'показать справку по командам', acceptsArgument: false, run: async () => {} },
  ];
}

/**
 * Открыть picker над записями реестра (CLI-UI-3b): тот же TextPicker, что подключат
 * следующие интерактивные вопросы, — отдельного состояния под «/-список» нет. Пункты
 * уже отфильтрованы вызывающим; строки — formatCommandLines всем списоком (колонка
 * usage одинакова для всех строк окна), выбор — «>» из picker.
 */
export function openCommandPicker(
  specs: readonly CommandSpec[],
  columns?: number,
): TextPicker<CommandSpec> {
  const lines = formatCommandLines(specs, columns);
  return new TextPicker<CommandSpec>(specs, {
    render: (spec) => lines[specs.indexOf(spec)] ?? spec.usage,
  });
}

/**
 * Открыть picker над снимком очереди (CLI-UI-3c): тот же TextPicker, что у реестра
 * команд, — отдельной state machine под очередь нет. Источник — getter снимка, а не
 * копия: пока picker открыт, сервер может прислать новый снимок (доставка, отмена),
 * и выбор переоценивается по нему — невалидного индекса не остаётся. Строки — тот же
 * форматтер автоматической печати (с номерами [N]), обрезка по ширине — как у
 * формата команд. submit() даёт саму реплику: её полный текст печатается новым
 * блоком scrollback — это просмотр, не изъятие: сообщение остаётся на сервере.
 */
export function openQueuePicker(
  source: () => readonly PendingMessage[],
  isBusy: () => boolean,
  columns?: number,
): TextPicker<PendingMessage> {
  return new TextPicker<PendingMessage>(source, {
    render: (item) => {
      const items = source();
      const lines = formatQueueLines(items, isBusy());
      // Номер строки формата — позиция элемента в текущем снимке: заголовок и
      // отделитель сдвигают индекс строки на их число, элемент остаётся на своём.
      const offset = lines.length - items.length;
      const index = items.indexOf(item);
      const line = (lines[index + offset] ?? `[${index + 1}] ${item.text}`).trimStart();
      // И маркер представляющей стороны — часть строки: граница считается с ним.
      return columns === undefined ? line : truncateToCells(line, Math.max(0, columns - 2));
    },
  });
}

/**
 * Отказ команды — одна строка renderer'ом, без стек-трейса и без повтора:
 * 403/404/409 печатаются как есть (локального обхода прав нет), сетевой обрыв
 * объясняет, что локальные /help, /history и /quit по-прежнему доступны.
 */
export function reportCommandError(renderer: TerminalRenderer, err: unknown): void {
  const text = err instanceof Error ? err.message : String(err);
  renderer.error(text);
  // Обрыв опознаётся по типу ошибки, а не по подстроке своего же сообщения:
  // правка текста ConnectionError не роняет молча эту подсказку.
  if (err instanceof ConnectionError) {
    renderer.print('Локальные /help, /history и /quit доступны; любая серверная команда повторит запрос.', 'muted');
  }
}
