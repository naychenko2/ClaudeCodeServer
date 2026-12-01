// CommandRegistry — единый реестр slash-команд (§7.3 разреза; макет cli-terminal-v1.html):
// имя, синтаксис, описание, acceptsArgument и handler. /help, всплывающая подсказка и
// выполнение читают только эти записи — отдельного списка описаний нет. Та же таблица
// даёт и список команд в «?»-справке состояния (CLI-UI-3f): общий список — из реестра,
// строки клавиш — по текущему состоянию.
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
//
// /use, /open и /talk без аргумента (CLI-UI-3e) читают ровно те же ручки, что их путь с
// аргументом, и открывают тот же общий picker, что реестр команд и очередь: отдельного
// списка, отдельной машины выбора и отдельного выбора «не как с аргументом» нет.

import { ApiClient, ConnectionError } from '../api/client.ts';
import type { PersonaDto, ProjectDto, SessionDto } from '../api/types.ts';
import type { PendingMessage } from '../protocol/serverMessages.ts';
import type { StoredMessage } from '../protocol/storedMessages.ts';
import { formatQueueLines, userMessageLabel, type LiveSession } from '../session/controller.ts';
import { cellWidth, truncateToCells } from '../tui/cells.ts';
import { TerminalRenderer } from './renderer.ts';
import { TextPicker } from './text-picker.ts';

/** Личное пространство в списках и статусе: чаты без проекта (§4.3). */
export const PERSONAL_NAME = 'Личное';
export const PERSONAL_LABEL = `${PERSONAL_NAME} · чаты без проекта`;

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

/**
 * Просьба открыть стрелочный выбор списка (CLI-UI-3e): команда отдаёт пункты и их
 * строки, REPL держит клавиши. `choose` вызывается только для пункта, выбранного
 * Enter'ом, — это ровно тот же путь, что та же команда с аргументом.
 */
export type ListChoice<T> = {
  items: readonly T[];
  /** Текст строки пункта без маркера: «> » и отступ ставит picker. */
  render: (item: T) => string;
  /** Действо выбора — тот же путь, что команда с аргументом; синхронное или асинхронное. */
  choose: (item: T) => void | Promise<void>;
};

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
  /**
   * Открыть стрелочный выбор списка (CLI-UI-3e): шов ставит REPL — тот же порядок, что
   * openQueue (владелец строки подключает свой шов, команда им пользуется). Пункты и их
   * строки даёт команда; ↑/↓, ←/→, Enter и Esc читает REPL, Enter зовёт `choose` ровно для
   * выбранного пункта. Без REPL'а (тест команды напрямую) шва нет: команда печатает тот же
   * список текстом и подсказку о стрелочном входе.
   */
  openList?: <T>(request: ListChoice<T>) => void;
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
 * Состояние, о котором говорит справка (CLI-UI-3f). Его выбирает терминал по фактам
 * живого хода и активного picker'а, а не пользователь: разрешение ближе выбора, выбор
 * ближе возврата текста, возврат ближе занятого хода, тот — покоя. Порядок вычисляет
 * редактор строки (repl.ts, helpState); здесь только его имена и их строки.
 */
export type HelpState = 'idle' | 'busy' | 'afterStop' | 'picker' | 'permission';

const HELP_STATE_TITLE: Record<HelpState, string> = {
  idle: 'готов к вводу',
  busy: 'поток и очередь',
  afterStop: 'после Стоп',
  picker: 'выбор',
  permission: 'разрешение',
};

/**
 * Строки клавиш состояния: только те клавиши, которые в этом состоянии действительно
 * работают. Нигде не рекламируются Ctrl+Enter (steer в активный ход в CLI нет),
 * «Стоп по Esc» (Esc скрывает список, ход не останавливает) и «always» (постоянное
 * разрешение снимается только в веб-морде).
 */
function helpKeys(state: HelpState): string[] {
  const rows: Array<[string, string]> = state === 'permission'
    ? [
      ['↑/↓ + Enter', 'выбор: разрешить / отклонить'],
      ['1 или y', 'разрешить один раз'],
      ['3, n или Enter', 'отклонить'],
      ['Esc', 'скрыть выбор; быстрые пути остаются'],
    ]
    : state === 'picker'
      ? [
        ['↑/↓', 'переместить выбор'],
        ['←/→', 'страницы'],
        ['Enter', 'выбрать пункт'],
        ['Esc', 'закрыть без действия'],
      ]
      : state === 'afterStop'
        ? [
          ['/restore', 'вернуть сохранённый текст в строку ввода'],
          ['Enter', 'отправить набранное'],
          ['/', 'список доступных команд'],
        ]
        : state === 'busy'
          ? [
            ['Enter', 'добавить реплику в очередь'],
            ['/stop', 'прервать идущий ход'],
            ['Ctrl+C', 'то же действие; второй подряд — выход'],
          ]
          : [
            ['Enter', 'отправить сообщение или выполнить команду'],
            ['/', 'список доступных команд'],
            ['Tab', 'дописать выбранную команду'],
            ['↑/↓', 'двигать выбор в списке'],
            ['Esc', 'скрыть список'],
          ];
  const column = Math.max(...rows.map(([key]) => cellWidth(key)));
  return [
    `Клавиши · ${HELP_STATE_TITLE[state]}:`,
    ...rows.map(([key, text]) => `  ${key.padEnd(column + 2)}${text}`),
  ];
}

/**
 * Строки справки текущего состояния: список команд — из реестра и по тому же правилу
 * доступности, что подсказка и выполнение (одна запись реестра на все три пути);
 * клавиши — по состоянию. /help и «?» (repl.ts) печатают ровно эти строки: отдельной
 * справки о «вообще» нет, есть справка о том, что можно прямо сейчас.
 */
export function helpLines(registry: CommandRegistry, state: HelpState, c?: CommandContext): string[] {
  const specs = c === undefined ? registry : availableSpecs(registry, c);
  return [
    'Команды:',
    ...formatCommandLines(specs).map((line) => `  ${line}`),
    ...helpKeys(state),
  ];
}

/**
 * Строки справки по живой ширине терминала: каждая строка обрезается форматтером
 * CLI-UI-3a, как строки списков, — при 40 колонках ни одна строка справки не выходит
 * за них. Без ширины строки остаются как есть.
 */
export function formatHelpLines(lines: readonly string[], columns?: number): string[] {
  if (columns === undefined) return [...lines];
  return lines.map((line) => truncateToCells(line, columns));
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
  // Повторное открытие того же чата историю не печатает (решение доработки b5361b00):
  // лента принадлежит текущему чату (controller.open) и уже содержит её — снимок
  // первого открытия и живой ход; повторный снимок поставил бы «· итог: …» из истории
  // рядом с живым «Итог: …» того же хода — двойной рассказ, которого c2 требует
  // избегать. Смена чата ленту снимает и заполняет его историей — тот же инвариант
  // «лента = текущий чат» при том же чате означает «не перепечатывать ничего».
  // Явно перечитать историю человек может /history — свой путь, он же и честный.
  if (!opened.sameChat) printOpened(c, session, opened.history);
  live.flushBuffered();
  return true;
}

/**
 * Пустой чат — empty-state, а не молчание (тот же смысл, что start-screen в образце).
 * Отметка и её продолжение — общий текст состояния с рендером ленты: tui/view.ts
 * узнаёт пустой чат по этим строкам и ставит за ними «Показать команды». Свой текст
 * пустого чата есть и у ленты (tui/view.ts, EMPTY_HISTORY) — для случая, когда в ней
 * вообще нет строк; эти читаются там, где о пустоте сказал путь команды.
 */
export const EMPTY_HISTORY_NOTICE = 'История пуста. Здесь пока ничего не было.';
export const EMPTY_HISTORY_HINT = 'Напишите первое сообщение — оно начнёт ход.';

/** Печать открытого чата и его снимка; история пустая — empty-state, а не молчание. */
function printOpened(c: CommandContext, session: SessionDto, history: StoredMessage[]): void {
  const { ctx, renderer } = c;
  renderer.print(`── ${ctx.current.projectName} / ${chatLabel(session)}`, 'muted');
  if (history.length === 0) {
    renderer.print(EMPTY_HISTORY_NOTICE, 'muted');
    renderer.print(EMPTY_HISTORY_HINT, 'muted');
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

/**
 * Строка пункта списка: маркер представляющей стороны — часть строки (тот же учёт, что
 * у формата команд), поэтому при живой ширине ни одна строка picker'а не выходит за неё.
 */
function itemLine(text: string, columns: number | undefined): string {
  return columns === undefined ? text : truncateToCells(text, Math.max(0, columns - 2));
}

/** Номер в списке или id — тот же разбор, что у существующих быстрых путей. */
function resolveChoice<T extends { id: string | null }>(list: T[], arg: string): T | null {
  const index = indexOf(arg);
  if (index >= 0 && index < list.length) return list[index]!;
  return list.find((item) => item.id === arg) ?? null;
}

/** Число чатов проекта: поле читается с запасным значением (его форма проверена только типом). */
function sessionCountOf(project: ProjectDto): number {
  return typeof project.sessionCount === 'number' ? project.sessionCount : 0;
}

/** Пункт стрелочного выбора проекта: id === null — «Личное» (тот же выбор, что `/use 0`). */
type ProjectChoice = { id: string | null; name: string; meta: string };

/** Пункт «Личное»: всегда последний, как строка `0` в списке /projects. */
const PERSONAL_CHOICE: ProjectChoice = { id: null, name: PERSONAL_NAME, meta: 'чаты без проекта' };

/** Пункты выбора проектов: проекты сервера + «Личное» — тот же состав, что у текстового /projects. */
async function projectChoices(c: CommandContext): Promise<ProjectChoice[]> {
  const list = await c.api.projects(c.token);
  return [...list.map((project: ProjectDto) => ({
    id: project.id,
    name: project.name,
    meta: `${sessionCountOf(project)} чат(ов)`,
  })), PERSONAL_CHOICE];
}

/** Строка пункта: имя и число чатов. id — в полном тексте выбранного, не в каждой строке. */
export function projectChoiceLine(choice: ProjectChoice): string {
  return `${choice.name} · ${choice.meta}`;
}

/** Текстовый список проектов (тот же формат, что /projects) с подсказкой о стрелочном входе. */
function printProjectChoices(c: CommandContext, items: ProjectChoice[]): void {
  const { renderer } = c;
  if (items.length === 1) {
    renderer.print('Проектов пока нет.', 'muted');
    renderer.print('Личное пространство доступно без проекта: /use 0.', 'muted');
    return;
  }
  renderer.print('Проекты:');
  items.slice(0, -1).forEach((choice: ProjectChoice, index: number) => {
    renderer.print(`  ${index + 1}  ${projectChoiceLine(choice)}`);
  });
  renderer.print(`  0  ${PERSONAL_LABEL}`);
  renderer.print('Выбор: /use 1 · личные чаты: /use 0 · стрелками: /use без аргумента', 'muted');
}

async function runProjects(c: CommandContext): Promise<void> {
  printProjectChoices(c, await projectChoices(c));
}

/** Выбор «Личного» (тот же путь, что `/use 0`): без серверного списка — он всегда доступен. */
function applyPersonalChoice(c: CommandContext): void {
  const { ctx, renderer } = c;
  const generation = ctx.nextGeneration();
  ctx.apply(generation, { projectId: null, projectName: PERSONAL_LABEL, chat: null, history: [] });
  // Строка контекста (если её держит живой контроллер) следует за выбором: тот же
  // источник правды, что и заголовок.
  c.session?.contextChanged?.();
  renderer.print(`Контекст выбран: ${PERSONAL_NAME} — чаты без проекта.`, 'success');
  renderer.print('Дальше: /chats — список; /new [название] — новый чат.', 'muted');
}

/**
 * Применить выбор проекта своим generation: поздний ответ older выбора молча отбрасывается.
 * Строка контекста следует за выбором и без открытого чата (ContextStore.apply пассивен —
 * сам он не уведомляет).
 */
function applyProjectChoice(c: CommandContext, generation: number, choice: ProjectChoice): void {
  const { ctx, renderer } = c;
  if (!ctx.apply(generation, { projectId: choice.id, projectName: choice.name, chat: null, history: [] })) return;
  c.session?.contextChanged?.();
  // Полный текст выбранного пункта — с id: в списке строк он не нужен, в итоге выбора — да.
  renderer.print(`Проект выбран: ${choice.name} · ${choice.id}.`, 'success');
  renderer.print('Дальше: /chats — список; /new [название] — новый чат.', 'muted');
}

/** Enter в picker'е — новый выбор контекста: свой generation, тот же путь, что `/use <номер|id>`. */
function chooseProject(c: CommandContext, choice: ProjectChoice): void {
  if (choice.id === null) {
    applyPersonalChoice(c);
    return;
  }
  applyProjectChoice(c, c.ctx.nextGeneration(), choice);
}

async function runUse(c: CommandContext, args: string[]): Promise<void> {
  const { ctx, renderer } = c;
  const arg = args[0];
  if (arg === undefined) {
    // Без аргумента — стрелочный выбор того же списка, что печатает /projects.
    const generation = ctx.nextGeneration();
    const items = await projectChoices(c);
    // Поздний ответ не открывает picker поверх нового контекста: выбор уже сделал более
    // поздний запрос, и его список был бы списком не о том контексте.
    if (!ctx.isCurrent(generation)) return;
    if (c.openList === undefined) {
      // Без шва REPL'а стрелочного выбора нет: тот же список текстом и подсказкой.
      printProjectChoices(c, items);
      return;
    }
    c.openList({ items, render: projectChoiceLine, choose: (choice) => { chooseProject(c, choice); } });
    return;
  }
  if (arg === '0' || arg === 'personal') {
    applyPersonalChoice(c);
    return;
  }
  const generation = ctx.nextGeneration();
  const items = await projectChoices(c);
  if (!ctx.isCurrent(generation)) return; // более поздний выбор уже сделал своё
  // Быстрый путь резолвится по проектам сервера, как раньше: «Личное» в нём — строка 0,
  // а не последний номер списка.
  const choice = resolveChoice(items.slice(0, -1), arg);
  if (choice === null) {
    renderer.error('Проект не найден. Откройте список: /projects.');
    return;
  }
  applyProjectChoice(c, generation, choice);
}

/**
 * Строка пункта чата в стрелочном списке: имя, состояние и время. id — в заголовке
 * открытого чата (полный текст выбранного), а не в каждой строке окна: на 40 колонках
 * id съедал бы половину ширины.
 */
export function chatLine(session: SessionDto): string {
  return `${nameOf(session)} · ${session.status ?? '—'} · ${shortTime(session.updatedAt)}`;
}

function printChatsList(c: CommandContext, list: SessionDto[]): void {
  const { ctx, renderer } = c;
  renderer.print(`Чаты · ${ctx.current.projectName}:`);
  if (list.length === 0) {
    renderer.print('Чатов пока нет.', 'muted');
    renderer.print('Создайте первый: /new [название].', 'muted');
    return;
  }
  list.forEach((session: SessionDto, index: number) => {
    renderer.print(`  ${index + 1}  ${chatLabel(session)} · ${session.status ?? '—'} · ${shortTime(session.updatedAt)}`);
  });
  renderer.print('Открыть: /open 1 · стрелками: /open без аргумента · создать: /new · персона: /personas', 'muted');
}

async function runChats(c: CommandContext): Promise<void> {
  printChatsList(c, await listChatsOfContext(c));
}

/**
 * Контекст открытого чата — его проект, а не тот, что был до открытия: путь прямого
 * id (`--chat`, `/open <id>`, «Недавние») приходит без предварительного `/use`, и без
 * этого шага шапка и список чатов остаются «Личного» при проектном чате (дефект
 * 7eec53a4). Имя — из того же списка проектов, что читает `/use`; отказ списка или
 * отсутствие проекта в нём — прежнее поведение (чат открыт в текущем контексте),
 * локального выдумывания имени нет.
 */
async function applyChatProjectContext(c: CommandContext, generation: number, session: SessionDto): Promise<void> {
  const projectId = session.projectId;
  if (typeof projectId !== 'string' || projectId === c.ctx.current.projectId) return;
  let choice: ProjectChoice | null;
  try {
    choice = (await projectChoices(c)).find((item) => item.id === projectId) ?? null;
  } catch {
    // Отказ списка — не отказ открытия: контекст остаётся прежним.
    return;
  }
  if (!c.ctx.isCurrent(generation) || choice === null) return;
  applyProjectChoice(c, generation, choice);
}

/**
 * Открыть выбранный чат — тот же путь, что `/open <номер|id>` по найденному чату:
 * при живом канале через JoinSession, иначе через history-ручку своего контекста.
 * Сначала — контекст чата (applyChatProjectContext), затем сам чат.
 */
async function openChosenChat(c: CommandContext, generation: number, session: SessionDto): Promise<void> {
  const { api, token, ctx } = c;
  await applyChatProjectContext(c, generation, session);
  if (await openThroughLive(c, session, generation)) return;
  const history = await readHistoryOf(api, token, session);
  // Поздний ответ older выбора не затирает новый: проверка перед печатью и перед apply().
  if (!ctx.apply(generation, { chat: session, history })) return;
  printOpened(c, session, history);
}

async function runOpen(c: CommandContext, args: string[]): Promise<void> {
  const { api, token, ctx, renderer } = c;
  const arg = args[0];
  if (arg === undefined) {
    // Без аргумента — стрелочный выбор чатов текущего контекста (тот же список, что /chats).
    const generation = ctx.nextGeneration();
    const list = await listChatsOfContext(c);
    if (!ctx.isCurrent(generation)) return; // поздний ответ не открывает picker поверх нового контекста
    // Пустой список или нет шва REPL'а — тот же текстовый список с подсказкой: пустого
    // ответа о выборе не бывает.
    if (list.length === 0 || c.openList === undefined) {
      printChatsList(c, list);
      return;
    }
    c.openList({
      items: list,
      render: chatLine,
      choose: (session) => openChosenChat(c, ctx.nextGeneration(), session),
    });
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
  await openChosenChat(c, generation, session);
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

/** Строка пункта персоны: имя, handle и область. id — в итоге выбора, не в каждой строке окна. */
export function personaLine(persona: PersonaDto): string {
  const scope = persona.projectId ? 'проект' : 'глобальная';
  return `${persona.name} · ${persona.handle ?? '—'} · ${scope}`;
}

function printPersonasList(c: CommandContext, list: PersonaDto[]): void {
  const { ctx, renderer } = c;
  renderer.print(`Персоны · ${ctx.current.projectName}:`);
  if (list.length === 0) {
    renderer.print('Персон в этом контексте нет.', 'muted');
    return;
  }
  list.forEach((persona: PersonaDto, index: number) => {
    renderer.print(`  ${index + 1}  ${personaLine(persona)}`);
  });
  renderer.print('Новый чат с персоной: /talk 1 · стрелками: /talk без аргумента', 'muted');
}

/**
 * Ровно одна попытка POST создания — тот же путь, что `/talk <номер|id>`: отказанное
 * или неизвестное создание не повторяется без человека.
 */
async function talkWithPersona(c: CommandContext, generation: number, personaId: string): Promise<void> {
  const { api, token, ctx, renderer } = c;
  const created = await api.createPersonaChat(token, personaId, ctx.current.projectId ?? undefined);
  if (!ctx.isCurrent(generation)) return;
  renderer.print('Новый чат с персоной создан.', 'success');
  if (await openThroughLive(c, created, generation)) return;
  const history = await readHistoryOf(api, token, created);
  if (!ctx.apply(generation, { chat: created, history })) return;
  printOpened(c, created, history);
}

async function runPersonas(c: CommandContext): Promise<void> {
  const { api, token, ctx } = c;
  printPersonasList(c, await api.personas(token, ctx.current.projectId ?? undefined));
}

async function runTalk(c: CommandContext, args: string[]): Promise<void> {
  const { api, token, ctx, renderer } = c;
  const arg = args[0];
  if (arg === undefined) {
    // Без аргумента — стрелочный выбор персон текущего контекста (тот же список, что /personas).
    const generation = ctx.nextGeneration();
    const list = await api.personas(token, ctx.current.projectId ?? undefined);
    if (!ctx.isCurrent(generation)) return; // поздний ответ не открывает picker поверх нового контекста
    if (list.length === 0 || c.openList === undefined) {
      printPersonasList(c, list);
      return;
    }
    c.openList({
      items: list,
      render: personaLine,
      choose: (persona) => talkWithPersona(c, ctx.nextGeneration(), persona.id),
    });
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
  await talkWithPersona(c, generation, personaId);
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
    renderer.print(EMPTY_HISTORY_NOTICE, 'muted');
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
    { name: '/use', usage: '/use [n|id]', description: 'выбрать проект: стрелками или номером (0 — чаты без проекта)', acceptsArgument: true, run: (c, a) => runUse(c, a) },
    { name: '/chats', usage: '/chats', description: 'список чатов выбранного контекста', acceptsArgument: false, run: (c) => runChats(c) },
    { name: '/open', usage: '/open [n|id]', description: 'открыть чат текущего контекста: стрелками или по номеру/id', acceptsArgument: true, run: (c, a) => runOpen(c, a) },
    { name: '/new', usage: '/new [название]', description: 'создать новый чат', acceptsArgument: true, run: (c, a) => runNew(c, a) },
    { name: '/personas', usage: '/personas', description: 'список персон текущего контекста', acceptsArgument: false, run: (c) => runPersonas(c) },
    { name: '/talk', usage: '/talk [n|id]', description: 'новый чат с персоной: стрелками или по номеру/id', acceptsArgument: true, run: (c, a) => runTalk(c, a) },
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
 * Открыть picker над списком (CLI-UI-3e /use, /open, /talk без аргумента): тот же
 * TextPicker, что у реестра команд и очереди, — отдельной state machine под «выбрать
 * проект/чат/персону» нет. Пункты и их строки даёт вызывающий (тот же формат, что
 * печатает /projects, /chats, /personas); здесь только окно и его ширина: строка
 * сжимается по живой ширине терминала с тем же учётом маркера, что у формата команд,
 * поэтому при 40 колонках ни одна строка окна не выходит за них. submit() отдаёт сам
 * пункт — его выбор делает `choose` вызывающей команды.
 */
export function openListPicker<T>(
  items: readonly T[],
  render: (item: T) => string,
  columns?: number,
): TextPicker<T> {
  return new TextPicker<T>(items, { render: (item: T) => itemLine(render(item), columns) });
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
