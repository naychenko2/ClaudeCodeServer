// TuiActions — шов экрана к LiveSession и CommandRegistry (CLI-TUI-15).
// Наружу — именованные вызовы (openProject/openChat/runCommand/sendText/submitText/
// answerPermission/interrupt), не намерения и не кадры: экран зовёт их напрямую.
// Pending-флаг открытия и цепочка Ctrl+C живут здесь, а не в экране:
// REPL и TUI одного процесса — один guard.
//
// Отказ open/send/permission наружу не уходит необработанным rejection: он пишется в
// ленту существующим reportCommandError и возвращается строкой результата вызова.
// Эффекты на стороне экрана (выделить строку, очистить черновик, перерисоваться)
// приходят через hooks — их держит тот, кто создал контроллер.

import { PERSONAL_SCOPE_KEY } from '../catalog/store.ts';
import {
  isCommandAvailable,
  reportCommandError,
  type CommandContext,
  type CommandRegistry,
} from '../terminal/commands.ts';
import { InterruptChain } from '../terminal/interrupt-chain.ts';
import type { CatalogLoader, LiveScreen } from './contracts.ts';

const PERSONAL_ID = PERSONAL_SCOPE_KEY;

/**
 * Диалоговые команды (диалог по таблице COMMAND_UI_TABLE): пока их await держится,
 * повторный вызов без аргумента не начинает второй запрос и не добавляет второй слой —
 * тот же смысл, что openInFlight для /use и /open. Только без аргумента: с аргументом
 * эти команды диалог не открывают, а их собственный guard (например смены настроек)
 * обязан отбивать повтор своей явной строкой, а не молчанием здесь.
 */
const DIALOG_COMMAND_NAMES = new Set(['/projects', '/chats', '/persona', '/model', '/mode']);

/** Разбор строки composer: «/имя аргументы» или обычный текст. */
export function splitDraft(text: string): { name: string; args: string[] } | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return null;
  const parts = trimmed.split(/\s+/);
  return { name: parts[0]!, args: parts.slice(1) };
}

/** Эффекты на стороне экрана: действия просят их после своей серверной части. */
export type TuiActionsHooks = {
  /** Открытый чат: экран выделяет его строку своего списка. */
  chatOpened(chatId: string): void;
  /** Черновик отправлен или снят прерыванием: экран очищает строку ввода. */
  clearDraft(): void;
  /** Состояние могло измениться: экран перерисовывается. */
  scheduleFrame(): void;
  /** Цепочка Ctrl+C или «/quit» решили выход: экран останавливает себя. */
  requestStop(): void;
};

export type TuiActionsOptions = {
  live: LiveScreen;
  registry: CommandRegistry;
  /** Тот же CommandContext, что читает REPL: одного реестра и одного контекста. */
  commandContext: CommandContext;
  loader: CatalogLoader;
  hooks: TuiActionsHooks;
};

/** Исход строки ввода: что экрану сделать после действия (описан как данные, не как кадр). */
export type SubmitOutcome =
  | { kind: 'empty' }
  | { kind: 'sent'; error: string | null }
  | { kind: 'command'; name: string; args: string[]; error: string | null }
  | { kind: 'quit' }
  | { kind: 'help' };

/** Исход Ctrl+C: выйти / прервать ход / снять черновик / ничего. */
export type InterruptOutcome = 'exit' | 'interrupted' | 'cleared' | 'ignored';

export class TuiActions {
  private readonly live: LiveScreen;
  private readonly registry: CommandRegistry;
  private readonly commandContext: CommandContext;
  private readonly loader: CatalogLoader;
  private readonly hooks: TuiActionsHooks;
  private readonly interruptChain = new InterruptChain();

  /** Открытие в полёте: второй intent открытия не начинает второй запрос. */
  private openInFlight = false;
  /** Выбор открыт (await диалоговой команды): повторный вызов не даёт второго слоя. */
  private dialogInFlight = false;
  /**
   * Токены владения флагов (17cc4b83): снять защиту обязан только вызов, который её
   * выставил. Прежний безусловный сброс в finally давал регрессию: задержанный /chats,
   * промежуточный /history (не диалоговая) завершается и снимает чужой dialogInFlight —
   * повторный /chats проходит гейт со вторым GET. Токен свой для каждого вызова:
   * чужой флаг он не трогает.
   */
  private openToken = 0;
  private dialogToken = 0;
  /**
   * Сколько раз выбор проекта уже поднял область (onProjectChosen → loadScope).
   * `/open` после своей команды поднимает scope чата только если вести о смене проекта
   * не было: иначе одно действие давало второй Leave/Join, а после раннего отказа
   * первого Join — ещё один Join без действия пользователя.
   */
  private scopeNotifications = 0;

  constructor(options: TuiActionsOptions) {
    this.live = options.live;
    this.registry = options.registry;
    this.commandContext = options.commandContext;
    this.loader = options.loader;
    this.hooks = options.hooks;
  }

  /**
   * Открытие в полёте: экран consult'ит flag ДО своих побочных эффектов (выделить
   * строку), чтобы blocked-действие не трогало выбор. Сам флаг живёт здесь.
   */
  isOpenInFlight(): boolean {
    return this.openInFlight;
  }

  /** Ввод текста (редактирование черновика, Esc-очистка) рвёт цепочку Ctrl+C. */
  resetInterruptChain(): void {
    this.interruptChain.reset();
  }

  /**
   * Поднять scope выбранного контекста (17cc4b83): им пользуется весть экрана о
   * применённом выборе проекта (onProjectChosen) — один и тот же путь для диалога
   * /projects и явной /use. Повтор уже выбранного scope опускает сам
   * CatalogLive.setProject — второго запроса нет.
   */
  loadScope(projectId: string | null): Promise<void> {
    this.scopeNotifications += 1;
    return this.loader.setProject(projectId);
  }

  /** Открыть проект существующим /use: тот же реестр, что читает REPL. */
  openProject(projectId: string): Promise<string | null> {
    return this.runCommand('/use', [projectId === PERSONAL_ID ? 'personal' : projectId]);
  }

  /**
   * Открыть чат существующим /open — тот же путь для строки списка и результата
   * поиска (history-ручка и join идут по projectId самого чата).
   */
  openChat(chatId: string): Promise<string | null> {
    return this.runCommand('/open', [chatId]);
  }

  /**
   * Единственный путь к команде: тот же реестр, что читает REPL. Возвращает текст
   * отказа или null; отказ уже написан в ленту — наружу не идёт rejection.
   */
  async runCommand(name: string, args: string[]): Promise<string | null> {
    // Открытие в полёте: второй intent открытия не начинает второй запрос (один
    // физический клик может прийти и как две последовательности терминала).
    if ((name === '/use' || name === '/open') && this.openInFlight) return null;
    // Выбор уже открыт: повторный вызов диалоговой команды без аргумента — второй слой
    // поверх первого, с вторым GET того же списка. Он отбивается здесь же, где отбивается
    // повторный open; вызовы с аргументом идут к своим guard'ам реестра.
    if (DIALOG_COMMAND_NAMES.has(name) && args.length === 0 && this.dialogInFlight) return null;
    const spec = this.registry.find((item) => item.name === name);
    if (spec === undefined) {
      const text = `Неизвестная команда: ${name} — /help перечисляет доступное.`;
      this.commandContext.renderer.error(text);
      this.hooks.scheduleFrame();
      return text;
    }
    if (!isCommandAvailable(spec, this.commandContext)) {
      const text = `Команда ${name} сейчас недоступна.`;
      this.commandContext.renderer.error(text);
      this.hooks.scheduleFrame();
      return text;
    }
    // Владение флагом — за своим токеном (17cc4b83): в finally снимается только тот,
    // который выставил этот вызов; чужой флаг чужая завершившаяся команда не снимает.
    let myOpenToken = 0;
    let myDialogToken = 0;
    if (name === '/use' || name === '/open') {
      myOpenToken = ++this.openToken;
      this.openInFlight = true;
    }
    if (DIALOG_COMMAND_NAMES.has(name) && args.length === 0) {
      myDialogToken = ++this.dialogToken;
      this.dialogInFlight = true;
    }
    // Снимок до команды: по нему видно, подняла ли область весть о смене проекта.
    const scopeNotificationsBefore = this.scopeNotifications;
    try {
      await spec.run(this.commandContext, args);
      // /use смену области уже применил своим путём: applyProjectChoice уведомляет
      // экран (onProjectChosen → loadScope) — второй вызов загрузчика дал бы два
      // Leave/Join на одно действие. /open со сменой проекта идёт тем же путём;
      // загрузчик здесь нужен только там, где вести о смене проекта не было (чат
      // того же scope, отказ списка проектов). Повтор после отказа Join — отдельное
      // действие пользователя, не второй путь одной команды.
      if (name === '/open') {
        const opened = this.commandContext.ctx.current.chat;
        if (opened !== null && opened !== undefined) {
          if (this.scopeNotifications === scopeNotificationsBefore) {
            // Scope открытого чата грузится по его собственному projectId — тот же
            // порядок, по которому /open читает его history-ручку.
            await this.loader.setProject(opened.projectId ?? null);
          }
          this.hooks.chatOpened(opened.id);
        }
      }
      return null;
    } catch (err) {
      // Отказ команды — существующий путь reportCommandError, без unhandled rejection.
      reportCommandError(this.commandContext.renderer, err);
      return err instanceof Error ? err.message : String(err);
    } finally {
      // Свой флаг — снимает свой вызов (токен ещё последний): чужой, выставленный позже,
      // этот finally не трогает.
      if (myOpenToken !== 0 && myOpenToken === this.openToken) this.openInFlight = false;
      if (myDialogToken !== 0 && myDialogToken === this.dialogToken) this.dialogInFlight = false;
      this.hooks.scheduleFrame();
    }
  }

  /** Отправить текст сообщения. Отказ — строка ленты + результат, не rejection. */
  async sendText(text: string): Promise<string | null> {
    try {
      await this.live.send(text);
      return null;
    } catch (err) {
      reportCommandError(this.commandContext.renderer, err);
      return err instanceof Error ? err.message : String(err);
    }
  }

  /**
   * Строка композера целиком: пустая — «NO_LINE» (ничего не происходит), «/…» —
   * эхо в ленту и существующий путь реестра, текст — отправка. Черновик экран
   * очищает по hook'у ДО исполнения — тот же порядок, что у REPL (/restore вставляет
   * в уже очищенную строку). «/quit» и «/help» — намерения экрана, не команды здесь:
   * они возвращены исходом, их делает вызывающий.
   */
  async submitText(text: string): Promise<SubmitOutcome> {
    const trimmed = text.trim();
    if (trimmed === '') return { kind: 'empty' };
    const command = splitDraft(trimmed);
    this.hooks.clearDraft();
    this.interruptChain.reset();
    // Строка снята — кадр обязан отразить это сразу, до серверного await (тот же
    // порядок, что был в экране до выделения).
    this.hooks.scheduleFrame();
    if (command === null) {
      const error = await this.sendText(trimmed);
      return { kind: 'sent', error };
    }
    // Эхо набранной команды — строка ленты (тот же смысл, что breakStreamLine-эхо в
    // REPL): человек видит, что он выполнил. В TUI его рисует кадр; прямая запись в
    // stdout сдвинула бы строки мимо него (доработка CLI-TUI-9). Реплику печатает
    // контроллер сам (send → «Вы: …») — второй эхо той же строки не нужен.
    this.live.presentExternal?.({ kind: 'print', text: trimmed, style: 'command' });
    if (command.name === '/quit') {
      this.hooks.requestStop();
      return { kind: 'quit' };
    }
    if (command.name === '/help') return { kind: 'help' };
    const error = await this.runCommand(command.name, command.args);
    return { kind: 'command', name: command.name, args: command.args, error };
  }

  /** Ответ на ожидающее разрешение: y/n/строка или пустой Enter. Отказ — строка ленты. */
  async answerPermission(line: string): Promise<boolean> {
    try {
      const answered = await this.live.answerPermission(line);
      this.hooks.scheduleFrame();
      return answered;
    } catch (err) {
      reportCommandError(this.commandContext.renderer, err);
      this.hooks.scheduleFrame();
      return false;
    }
  }

  /**
   * Ctrl+C. Решения цепочки (выход/прервать/снять) — существующий InterruptChain;
   * черновик экран снимает по hook'у, выход просит по hook'у — синхронно с нажатием,
   * как это делал экран до выделения. Отказ прерывания — строка ленты, не rejection.
   */
  async interrupt(): Promise<InterruptOutcome> {
    const action = this.interruptChain.press(this.live.isBusy(), this.live.turnSeq());
    if (action.exit) {
      this.hooks.requestStop();
      return 'exit';
    }
    if (this.live.isBusy()) {
      try {
        await this.live.interrupt();
      } catch (err) {
        reportCommandError(this.commandContext.renderer, err);
      }
      this.hooks.scheduleFrame();
      return 'interrupted';
    }
    if (action.clear) {
      // В покое первый Ctrl+C снимает набранное (тот же смысл, что в REPL).
      this.hooks.clearDraft();
      this.hooks.scheduleFrame();
      return 'cleared';
    }
    return 'ignored';
  }

}
