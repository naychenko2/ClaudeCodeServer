// Очередь запросов разрешения (§5 разреза MVP): обязательный стрелочный выбор через общий TextPicker.
//
// Permission-диалог НЕ создаёт свой readline: строку для ответа отдаёт тот же REPL,
// который владеет stdin. Здесь только очередь, выбор текущего запроса (тот же TextPicker,
// что у списка команд и /queue), разбор ответа и отправка RespondPermission через
// переданный шов. Запросы дедуплицируются по requestId и обрабатываются FIFO:
// replay после JoinSession или повторный кадр не дают второго диалога и второго ответа.
//
// Выбор делается ↑/↓ и Enter: начальный `>` всегда на «отклонить» — безопасный default,
// и Enter при начальном состоянии не может разрешить. Цифры и y/n — сохранённые быстрые
// пути, не единственный способ: `2` (always на Hub нет) и неизвестный ввод запрос не снимают.
//
// Ответ другого клиента (`interaction_resolved` c kind=permission) снимает запрос без
// ответа; отказ `owner_settings` оставляет его нерешённым — локально «выполненным» он не
// помечается, отвечать должен владелец или веб-морда.

import { cellWidth, truncateToCells } from './context-line.ts';
import { sanitizeForTerminal, TerminalRenderer } from './renderer.ts';
import { PICKER_MARK, TextPicker } from './text-picker.ts';

/** Потолок показа toolInput после санитизации (в байтах): длинный ввод не заливает терминал. */
export const MAX_TOOL_INPUT_BYTES = 4096;

export type PermissionRequest = {
  sessionId: string;
  requestId: string;
  toolName: string;
  toolInput: unknown;
};

export type PermissionBehavior = 'allow' | 'deny';

/**
 * Пункт выбора разрешения. Их ровно два: PermissionSender принимает только allow/deny,
 * «always» на Hub нет — третьего пункта в списке тоже нет.
 */
export type PermissionChoice = { behavior: PermissionBehavior; label: string };

/**
 * Список пунктов в порядке показа: «разрешить один раз» стоит выше «отклонить» —
 * так ↑ от начального выбора доходит до разрешения. Начальный выбор — не первый
 * пункт, а DEFAULT_CHOICE_INDEX.
 */
export const PERMISSION_CHOICES: readonly PermissionChoice[] = [
  { behavior: 'allow', label: 'разрешить один раз' },
  { behavior: 'deny', label: 'отклонить' },
];

/** Безопасный default: начальный `>` всегда на «отклонить». */
export const DEFAULT_CHOICE_INDEX = PERMISSION_CHOICES.findIndex((choice) => choice.behavior === 'deny');

/**
 * Слова быстрого пути ответа (тот же разбор, что в handleLine). По ним редактор
 * различает строку-ответ и набранный черновик: черновик, съеденный запросом,
 * возвращается на строку после его снятия (repl.ts, pendingDraft).
 */
export const PERMISSION_ANSWER_WORDS: ReadonlySet<string> = new Set([
  '1', 'y', 'yes', 'да', '3', 'n', 'no', 'нет',
]);

/** Подсказка клавиш состояния разрешения: выбор первичен, цифры — быстрый путь. */
const CHOICE_HINT = '↑/↓ + Enter — выбор · быстрый путь: 1 или y — разрешить, 3, n или Enter — отклонить';

/** Шов отправки ответа: по умолчанию это Hub.RespondPermission. */
export type PermissionSender = (
  sessionId: string,
  requestId: string,
  behavior: PermissionBehavior,
) => Promise<void>;

/**
 * Показ toolInput: JSON (или строка как есть) после снятия ANSI/OSC, с обрезкой до
 * MAX_TOOL_INPUT_BYTES. Содержимое инструмента не должно менять терминал.
 */
export function formatToolInput(input: unknown, limit: number = MAX_TOOL_INPUT_BYTES): string {
  let raw: string;
  if (typeof input === 'string') raw = input;
  else if (input === null || input === undefined) raw = '';
  else {
    try {
      raw = JSON.stringify(input, null, 2) ?? String(input);
    } catch {
      raw = String(input);
    }
  }
  const clean = sanitizeForTerminal(raw);
  if (Buffer.byteLength(clean, 'utf8') <= limit) return clean;
  // Режем по границе символа, чтобы не разорвать многобайтовую последовательность.
  let cut = Math.min(clean.length, limit);
  while (cut > 0 && Buffer.byteLength(clean.slice(0, cut), 'utf8') > limit) cut -= 1;
  return `${clean.slice(0, cut)}\n… (обрезано)`;
}

/** Код отказа хаба приходит внутри текста HubException: `HubException: owner_settings: …`. */
export function hubDenialCode(error: unknown): string | null {
  const text = error instanceof Error ? error.message : String(error);
  const match = /(not_chat_author|owner_settings)/.exec(text);
  return match === null ? null : match[1]!;
}

/**
 * Разбить строку на куски не шире max терминальных ячеек (те же ширины cellWidth,
 * что у строки контекста и списков). Пустая строка остаётся одной пустой строкой:
 * пустой toolInput не должен добавлять в диалог лишние переводы.
 */
export function wrapToCells(text: string, max: number): string[] {
  if (max < 1) return [''];
  if (cellWidth(text) <= max) return [text];
  const parts: string[] = [];
  let current = '';
  let cells = 0;
  for (const ch of text) {
    const width = cellWidth(ch);
    if (current !== '' && cells + width > max) {
      parts.push(current);
      current = '';
      cells = 0;
    }
    current += ch;
    cells += width;
  }
  if (current !== '') parts.push(current);
  return parts;
}

/**
 * Строки диалога разрешения: заголовок `? Разрешение N из M`, точный toolName и
 * sanitized toolInput построчно, затем два пункта выбора (выбранный помечен «>»,
 * тот же маркер, что у списков), затем подсказка клавиш. С `columns` — общий перенос
 * по ширине (тот же источник ячеек, что у формата команд): ни одна строка диалога
 * не выходит за терминал; строка пункта не разрывается — лишний остаток «…».
 */
export function formatPermissionLines(
  request: PermissionRequest,
  position: number,
  total: number,
  choiceIndex: number,
  columns?: number,
): string[] {
  // Отступ и маркер — часть строки: граница считается с ними (то же правило, что у
  // формата команд), иначе строка под отступом выезжала бы за терминал.
  const limit = columns === undefined ? undefined : Math.max(4, columns - 2);
  const lines: string[] = [];
  const emit = (line: string): void => {
    lines.push(...(limit === undefined ? [line] : wrapToCells(line, limit)));
  };
  emit(`? Разрешение ${position} из ${total}`);
  emit(`  ${request.toolName}`);
  const input = formatToolInput(request.toolInput);
  for (const part of input.split('\n')) emit(`  ${part}`);
  for (let index = 0; index < PERMISSION_CHOICES.length; index += 1) {
    const marker = index === choiceIndex ? `${PICKER_MARK} ` : '  ';
    const choice = `${marker}${PERMISSION_CHOICES[index]!.label}`;
    lines.push(limit === undefined ? choice : truncateToCells(choice, limit));
  }
  emit(`  ${CHOICE_HINT}`);
  return lines;
}

export class PermissionQueue {
  private readonly renderer: TerminalRenderer;
  private readonly send: PermissionSender;
  private pending: PermissionRequest[] = [];
  // Уже отвеченные (успешно) и снятые другим клиентом: их replay не отвечает повторно.
  private readonly settled = new Set<string>();
  /**
   * Выбор текущего запроса — тот же TextPicker, что у списка команд и /queue.
   * Создаётся заново на каждый новый текущий запрос: начальный выбор всегда
   * DEFAULT_CHOICE_INDEX, поэтому смена запроса сбрасывает выбор на «отклонить»,
   * а снятый/отвеченный запрос не оставляет выбора, относящегося к нему.
   */
  private selection: TextPicker<PermissionChoice> | null = null;
  /**
   * Ответ по текущему запросу ещё в пути: второй Enter (или быстрый путь) до его
   * конца не отправляет второй ответ — строка съедена, но молча.
   */
  private answering: string | null = null;

  constructor(renderer: TerminalRenderer, send: PermissionSender) {
    this.renderer = renderer;
    this.send = send;
  }

  get size(): number {
    return this.pending.length;
  }

  /** Первый в очереди — тот, на который ждём ответ; остальные ждут своей очереди (FIFO). */
  get current(): PermissionRequest | null {
    return this.pending[0] ?? null;
  }

  /**
   * Живой picker выбора: зона ввода (repl.ts) направляет в него ↑/↓ и Enter —
   * второго readline и второй машины выбора нет. null — выбирать нечего: ожидающих
   * нет или выбор закрыт (Enter уже подтвердил, ответ ещё в пути).
   */
  get selectionPicker(): TextPicker<PermissionChoice> | null {
    if (this.current === null) return null;
    // Ответ по текущему запросу в пути: выбор закрыт и не открывается заново,
    // пока исход не ясен (успех — запрос уйдёт, отказ — откроется заново).
    if (this.current.requestId === this.answering) return null;
    return this.selection;
  }

  has(requestId: string): boolean {
    return this.pending.some((item) => item.requestId === requestId);
  }

  /** Поставить запрос в очередь. Повтор того же requestId и уже решённый — не диалог. */
  offer(request: PermissionRequest): boolean {
    if (this.settled.has(request.requestId)) return false;
    if (this.has(request.requestId)) return false;
    this.pending.push(request);
    this.show();
    return true;
  }

  /**
   * Строка REPL как ответ на разрешение. true — строка израсходована (даже если это была
   * неизвестная буква: она не должна уйти в чат как текст хода). false — ожидающих нет.
   * Цифры и y/n — быстрые пути, они не отменяют стрелочный выбор; пустая строка
   * подтверждает выбранный пункт — при начальном состоянии это «отклонить».
   */
  async handleLine(line: string): Promise<boolean> {
    const request = this.current;
    if (request === null) return false;
    if (request.requestId === this.answering) return true; // ответ в пути: строка съедена, второго ответа нет
    const value = line.trim().toLowerCase();
    if (value === '1' || value === 'y' || value === 'yes' || value === 'да') {
      await this.answer(request, 'allow');
      return true;
    }
    if (value === '3' || value === 'n' || value === 'no' || value === 'нет') {
      await this.answer(request, 'deny');
      return true;
    }
    if (value === '') {
      // Пустой Enter подтверждает ровно то, что выбрано. Начальный выбор — reject,
      // поэтому Enter при начальном состоянии никогда не разрешает.
      const choice = this.selection?.selected ?? PERMISSION_CHOICES[DEFAULT_CHOICE_INDEX]!;
      await this.answer(request, choice.behavior);
      return true;
    }
    // '2' (always на Hub нет) и неизвестный ввод — запрос остаётся, строка съедена.
    this.renderer.print('Выбор: ↑/↓ и Enter · быстрый путь: 1 — разрешить, 3, n или Enter — отклонить.', 'muted');
    return true;
  }

  /**
   * Вернуть стрелочный выбор после видимого отказа от него (Esc закрывает picker,
   * запрос остаётся): явный жест ↑/↓ возвращает открытый выбор с безопасного default.
   * Пока ответ в пути — не восстанавливается: второй попытки до ясного исхода нет.
   */
  restoreSelection(): boolean {
    if (this.current === null || this.current.requestId === this.answering) return false;
    if (this.selection !== null && this.selection.isOpen) return true;
    this.openSelection();
    return true;
  }

  /**
   * Подтвердить выбранный пункт (Enter по стрелочному выбору): ровно один ответ на
   * текущий запрос. Picker уже закрыт своим submit() на стороне вызывающего — повторный
   * Enter после этого ничего не отправляет. false — ожидающих нет.
   */
  async answerSelected(choice: PermissionChoice): Promise<boolean> {
    const request = this.current;
    if (request === null) return false;
    if (request.requestId === this.answering) return true; // ответ в пути: второго ответа нет
    await this.answer(request, choice.behavior);
    return true;
  }

  /**
   * Снять запрос, решённый в другом клиенте (`interaction_resolved`). Ответ не отправляется.
   * true — запрос действительно ждал ответа.
   */
  resolve(kind: string, id: string): boolean {
    if (kind !== 'permission') return false;
    const currentId = this.current?.requestId ?? null;
    const before = this.pending.length;
    this.pending = this.pending.filter((item) => item.requestId !== id);
    if (this.pending.length === before) return false;
    this.settled.add(id);
    this.renderer.print('Запрос разрешения снят: ответ дан в другом клиенте.', 'muted');
    if (currentId === id) {
      // Снят текущий запрос: его выбор закрыт, следующий получит свой (с reject).
      // Снят не текущий — выбор и диалог текущего не трогаются: очередь изменилась,
      // запрос, на который ждём ответ, — нет.
      if (this.selection !== null) {
        this.selection.close();
        this.selection = null;
      }
      this.showNext();
      this.returnDraftIfIdle();
    }
    return true;
  }

  /**
   * EOF/не-TTY при живом соединении: сервер не должен ждать вечно — на каждый ожидающий
   * запрос уходит deny. Исход не считается решённым, если связи уже нет.
   */
  async denyAll(): Promise<number> {
    const waiting = this.pending.splice(0);
    if (this.selection !== null) {
      this.selection.close();
      this.selection = null;
    }
    let denied = 0;
    for (const request of waiting) {
      try {
        await this.send(request.sessionId, request.requestId, 'deny');
        this.settled.add(request.requestId);
        denied += 1;
      } catch {
        // Связи нет — сервер сам закроет запрос по таймауту; локально ничего не выдумываем.
      }
    }
    if (waiting.length > 0) {
      this.renderer.print(`Ввод закрыт: отклонено запросов разрешения — ${denied} из ${waiting.length}.`, 'muted');
    }
    this.returnDraftIfIdle();
    return denied;
  }

  /** Ход закончился: ожидающих карточек больше нет (выход из чата, exited). */
  clear(): void {
    this.pending = [];
    if (this.selection !== null) {
      this.selection.close();
      this.selection = null;
    }
    // Снятый ход — снятие запроса: съеденный им черновик возвращается на строку.
    this.returnDraftIfIdle();
  }

  private async answer(request: PermissionRequest, behavior: PermissionBehavior): Promise<void> {
    this.answering = request.requestId;
    let refused = false;
    let error: unknown = null;
    try {
      await this.send(request.sessionId, request.requestId, behavior);
    } catch (err) {
      refused = true;
      error = err;
    } finally {
      this.answering = null;
    }
    if (refused) {
      const text = error instanceof Error ? error.message : String(error);
      this.renderer.error(text);
      const code = hubDenialCode(error);
      if (code === 'owner_settings') {
        this.renderer.print('Запрос остаётся нерешённым: ответить может владелец чата или веб-морда.', 'muted');
      } else {
        this.renderer.print('Запрос остаётся нерешённым: повторите после восстановления связи.', 'muted');
      }
      // Ответ не ушёл — запрос жив и стрелочный выбор тоже: он открывается заново
      // с безопасного default и возвращается к строке ввода. Повтор возможен тем же
      // способом, что первый ответ.
      this.openSelection();
      this.renderer.inputZone?.openPermission?.();
      return;
    }
    this.pending = this.pending.filter((item) => item.requestId !== request.requestId);
    this.settled.add(request.requestId);
    if (this.selection !== null) {
      this.selection.close();
      this.selection = null;
    }
    this.renderer.print(
      behavior === 'allow' ? 'Разрешено один раз.' : 'Разрешение отклонено.',
      behavior === 'allow' ? 'success' : 'muted',
    );
    this.showNext();
    this.returnDraftIfIdle();
  }

  /**
   * Очередь пуста: черновик, который этот запрос съел как неизвестный ответ,
   * возвращается на строку ввода (repl.ts держит его копию). Пока в очереди есть
   * следующий запрос — строка остаётся в состоянии разрешения: копия ждёт его конца.
   */
  private returnDraftIfIdle(): void {
    if (this.pending.length > 0) return;
    this.renderer.inputZone?.returnPendingDraft?.();
  }

  private showNext(): void {
    if (this.current !== null) this.show();
  }

  /**
   * Открыть выбор текущего запроса: тот же TextPicker, что у списков, — начальный
   * выбор всегда DEFAULT_CHOICE_INDEX («отклонить»). Возвращает closed picker или
   * null, если ожидающих нет.
   */
  private openSelection(): TextPicker<PermissionChoice> | null {
    if (this.current === null) return null;
    // render — текст пункта: зона ввода печатает visibleLines() этого picker'а,
    // и она обязана давать те же слова, что и карточка диалога.
    const picker = new TextPicker<PermissionChoice>(PERMISSION_CHOICES, {
      render: (choice) => choice.label,
    });
    picker.move(DEFAULT_CHOICE_INDEX);
    this.selection = picker;
    return picker;
  }

  /**
   * Диалог текущего запроса: строки печатает formatPermissionLines, выбор держит
   * TextPicker. Открытый picker после печати остаётся живым: зона ввода (repl.ts)
   * продолжает водить тот же выбор теми же клавишами.
   */
  private show(): void {
    const request = this.current;
    if (request === null) return;
    const picker = this.openSelection();
    if (picker === null) return;
    const total = this.pending.length;
    for (const line of formatPermissionLines(
      request, 1, total, picker.selectedIndex, this.renderer.width > 0 ? this.renderer.width : undefined,
    )) {
      this.renderer.print(line, 'muted');
    }
    if (total > 1) {
      this.renderer.print(`В очереди ещё запросов: ${total - 1}.`, 'muted');
    }
    // Диалог подключается к строке ввода (тот же шов, что prefill): стрелки и Enter
    // пользователя доходят до общего picker'а; набранный черновик не трогается.
    // Без зоны ввода (тест очереди напрямую, вход без REPL) остаётся печать карточки.
    this.renderer.inputZone?.openPermission?.();
  }
}
