// runHeadless — один ход без интерактива (CLI-HL-3): чат, отправка, поток, исход,
// таймаут, машинные коды. Контроллер и живой канал — те же, что у REPL/TUI; отличается
// только презентация: глушилка-рендерер (он пишет в фиктивный сток), а в реальные потоки
// пишет раннер из ленты вида (headless/output.ts). Интерактивного входа здесь нет:
// «нужен человек» не спрашивается ни у кого — это код 5.
//
// Ровно один исход на любой источник завершения (onTurnEnd, таймер/сигнал, закрытый
// канал, удаление чата): флаг `settled` и идемпотентный finish() — иной точки выхода нет.
// Чужой ход этот прогон не закрывает: раннер сверяет onTurnEnd
// со своим seq0, взятым до send (хвост a76a6ebe: чужой исход может совпасть с номером).

import { type Writable } from 'node:stream';

import { ApiError, type ApiClient, type CreateChatOptions } from '../api/client.ts';
import type { ParsedArgs } from '../args.ts';
import type { Session } from '../auth.ts';
import type { ProjectDto, SessionDto } from '../api/types.ts';
import {
  ChatSessionController,
  type InteractionKind,
  type SessionHub,
  type TurnEndInfo,
} from '../session/controller.ts';
import { TerminalRenderer } from '../terminal/renderer.ts';
import { EXIT_AUTH, EXIT_INTERRUPTED, EXIT_NEEDS_HUMAN, EXIT_OK, EXIT_REFUSED } from './exit-codes.ts';
import { buildJsonLine, HeadlessOutput, type JsonEnvelope } from './output.ts';

type RunArgs = Extract<ParsedArgs, { kind: 'run' }>;

/**
 * REST-поверхность раннера. Тест подменяет её своим фейком — тем же узким набором.
 * chatHistory/projectSessionHistory в списке потому, что их зовёт контроллер при open():
 * раннер отдаёт ему тот же объект, что читает сам.
 */
export type HeadlessApi = Pick<
  ApiClient,
  | 'chat'
  | 'projects'
  | 'createChat'
  | 'createPersonaChat'
  | 'createProjectSession'
  | 'setSessionModel'
  | 'setSessionPersona'
  | 'setSessionMode'
  | 'chatHistory'
  | 'projectSessionHistory'
>;

export type HeadlessDeps = {
  api: HeadlessApi;
  /** Та же поверхность живого канала, что у контроллера: в тесте — FakeHub. */
  hub: SessionHub;
  stdout: Writable;
  stderr: Writable;
  /** Поставить слушателя SIGINT и вернуть его снятие. */
  onSigint: (handler: () => void) => () => void;
  /** Потолок ожидания после прерывания висящего хода, мс. */
  graceMs?: number;
};

/** Потолок ожидания терминального кадра после Interrupt. */
const DEFAULT_GRACE_MS = 10_000;

/** Исход раннера — поле 'result' JSON. Серверные поля отдельные: 'outcome'. */
type RunnerOutcome = 'success' | 'error' | 'refused' | 'timeout' | 'interrupted' | 'needs-human' | 'unknown';

function textOfError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 401 — «нужен вход» (4), любой другой отказ REST — отказ работы (2). */
function codeForApiError(err: unknown): number {
  return err instanceof ApiError && err.status === 401 ? EXIT_AUTH : EXIT_REFUSED;
}

/**
 * --project принимает id или имя: имя резолвится по списку projects (совпадение имени
 * регистронезависимое), id берётся как есть. Не найден — значение идёт как id: о нём
 * скажет сервер своим 404, выдумывать соответствие раннер не вправе.
 */
async function resolveProjectId(api: HeadlessApi, token: string, raw: string): Promise<string> {
  const projects: ProjectDto[] = await api.projects(token);
  const byId = projects.find((p) => p.id === raw);
  if (byId !== undefined) return byId.id;
  const wanted = raw.trim().toLowerCase();
  const byName = projects.find((p) => (p.name ?? '').trim().toLowerCase() === wanted);
  return byName?.id ?? raw;
}

export type HeadlessRun = {
  /** Код выхода процесса. */
  code: number;
  /** Итог для --json; null — прогон не дошёл до итога (сбой подготовки). */
  envelope: JsonEnvelope | null;
  /** Готовая строка --json (та же buildJsonLine); null — envelope'а нет. */
  jsonLine: string | null;
};

/**
 * Один headless-прогон: подготовить чат, отправить текст, дождаться терминального кадра.
 * Вызывает runHeadlessMain (он же — точка ветки в index.ts).
 */
export async function runHeadless(args: RunArgs, session: Session, deps: HeadlessDeps): Promise<HeadlessRun> {
  const out = new HeadlessOutput({
    stdout: deps.stdout,
    stderr: deps.stderr,
    json: args.json === true,
    quiet: args.quiet === true,
  });
  const graceMs = deps.graceMs ?? DEFAULT_GRACE_MS;

  // ── подготовка чата ─────────────────────────────────────────────────────────
  let chat: SessionDto;
  try {
    const projectId = args.projectId === null
      ? null
      : await resolveProjectId(deps.api, session.token, args.projectId);
    const options: CreateChatOptions = {};
    if (args.mode !== null) options.mode = args.mode;
    if (args.model !== null) options.model = args.model;
    if (args.chatId !== null) {
      chat = await deps.api.chat(session.token, args.chatId);
      if (args.model !== null) chat = await deps.api.setSessionModel(session.token, chat, args.model);
      if (args.personaId !== null) chat = await deps.api.setSessionPersona(session.token, chat, args.personaId);
      if (args.mode !== null) chat = await deps.api.setSessionMode(session.token, chat, args.mode);
    } else if (args.personaId !== null) {
      chat = await deps.api.createPersonaChat(session.token, args.personaId, projectId ?? undefined, options);
    } else if (projectId !== null) {
      chat = await deps.api.createProjectSession(session.token, projectId, options);
    } else {
      chat = await deps.api.createChat(session.token, options);
    }
  } catch (err) {
    deps.stderr.write(`! ${textOfError(err)}\n`);
    return { code: codeForApiError(err), envelope: null, jsonLine: null };
  }

  // ── ход ─────────────────────────────────────────────────────────────────────
  // Глушилка: презентер контроллера пишет в фиктивный сток; в реальные потоки пишет
  // только раннер из ленты вида. Строка контекста и зона ввода глушилке не нужны.
  const sink = { write: () => {} } as unknown as Writable;
  const renderer = new TerminalRenderer(sink, sink);

  let settled = false;
  let resolveFinish: (code: number) => void = () => {};
  const finished = new Promise<number>((resolve) => { resolveFinish = resolve; });
  let turnEnd: TurnEndInfo | null = null;
  let interaction: InteractionKind | null = null;
  // turnEnd наполняется колбэком контроллера: локальное сужение типа до null его
  // не видит — поле читают через акцессор, он даёт объявленный тип без сужения.
  const currentTurnEnd = (): TurnEndInfo | null => turnEnd;
  let transportClosed = false;
  /** Ход остановил таймер (--timeout) или Ctrl+C: его код 3 независимо от кадра. */
  let stoppedByTimer = false;
  let stoppedBySignal = false;
  let seq0 = 0;
  let timer: NodeJS.Timeout | null = null;
  let graceTimer: NodeJS.Timeout | null = null;
  let sigints = 0;

  const controller = new ChatSessionController({
    api: deps.api as ApiClient,
    token: session.token,
    hub: deps.hub,
    renderer,
    verbose: args.verbose === true,
    events: {
      chatClosed: (sessionId) => {
        // Чат удалён на сервере: его ход больше не завершится, и onTurnEnd для снятого
        // хода не вызывается (принятый контракт HL-2). Честный исход этого прогона —
        // отказ работы (2), и снова только через finish(): второй точки выхода нет.
        if (sessionId !== chat.id) return;
        deps.stderr.write('! Чат удалён: прогон не имеет исхода.\n');
        finish(EXIT_REFUSED);
      },
    },
    onTurnEnd: (info) => {
      // Свой терминальный кадр: seq хода поднимается на enter после отправки, поэтому
      // кадр с seq <= seq0 относится к другому ходу и исхода не даёт (хвост a76a6ebe).
      if (info.seq <= seq0) return;
      turnEnd = info;
      // Число здесь — только знак «ждать больше нечего»: итоговый код решает
      // послецловый branch по содержанию turnEnd, а не по этому значению.
      finish(EXIT_REFUSED);
    },
    onInteractionRequired: (kind) => {
      interaction = kind;
      // Ждать здесь нечего: решения headless дать не может, а ход в «waiting» может
      // стоять до серверного таймаута. Исход 5; Interrupt — послецловый branch, один.
      finish(EXIT_NEEDS_HUMAN);
    },
  });
  const unsubscribe = controller.subscribe((snapshot) => { out.handleSnapshot(snapshot); });

  const clearTimers = (): void => {
    if (timer !== null) { clearTimeout(timer); timer = null; }
    if (graceTimer !== null) { clearTimeout(graceTimer); graceTimer = null; }
  };
  const finish = (code: number): void => {
    if (settled) return;
    settled = true;
    clearTimers();
    resolveFinish(code);
  };
  const hubCloseHandler = (): void => {
    transportClosed = true;
    // Соединение закрыто окончательно: терминального кадра этого хода уже не будет —
    // ждать его до таймера нет смысла. Это отказ работы (2), не остановка прогона.
    finish(EXIT_REFUSED);
  };
  deps.hub.onClose(hubCloseHandler);
  const offSigint = deps.onSigint(() => {
    sigints += 1;
    if (settled) return;
    if (sigints === 1) {
      // Первый Ctrl+C — тот же Interrupt, что /stop в REPL; исход — 3, не дожидаясь
      // ответа сервера: человек уже сказал, что ход ему не нужен.
      stoppedBySignal = true;
      void controller.interrupt().catch(() => { /* отказ/interrupt не роняет прогона */ });
      finish(EXIT_INTERRUPTED);
      return;
    }
    // Второй — немедленный выход, без ожидания терминального кадра.
    finish(EXIT_INTERRUPTED);
  });

  const cleanup = async (): Promise<void> => {
    clearTimers();
    offSigint();
    unsubscribe();
    try {
      await controller.close();
    } catch {
      // Закрытие канала не меняет кода выхода.
    }
  };

  // Оба поля назначаются на каждой ветке try/catch — начальное значение им не нужно.
  let code: number;
  let outcome: RunnerOutcome;
  try {
    const opened = await controller.open(chat);
    if (opened === null) {
      // Открытие перебито более поздним — в headless его быть не может; честно: отказ.
      deps.stderr.write('! Чат не открыт.\n');
      code = EXIT_REFUSED;
      outcome = 'error';
    } else {
      controller.flushBuffered();
      if (interaction !== null) {
        // Ожидающий интерактив реплея (JoinSession повторяет ждущий запрос): на чате,
        // который ждёт решения, свой ход не начинается — это нужда человека (5).
        code = EXIT_NEEDS_HUMAN;
        outcome = 'needs-human';
      } else if (controller.isBusy()) {
        // На занятом чате ход не начинается: очередь — не место headless-прогона.
        deps.stderr.write('! Чат занят идущим ходом: headless не встаёт в очередь.\n');
        code = EXIT_REFUSED;
        outcome = 'refused';
      } else if (settled) {
        // Ctrl+C пришёл до отправки: прогон остановлен, хода не было.
        code = EXIT_INTERRUPTED;
        outcome = 'interrupted';
      } else {
        seq0 = controller.turnSeq();
        const text = (args.text ?? '').trim();
        const sendOutcome = text === '' ? 'unknown' : await controller.send(text);
        if (sendOutcome === 'refused' || sendOutcome === 'queued' || sendOutcome === 'queued-preempted') {
          // Реплика отклонена до принятия (хода не было) или сервер поставил её в очередь:
          // headless не ждёт начала чужого хода. Отказ уже описан строкой контроллера.
          code = EXIT_REFUSED;
          outcome = 'refused';
        } else if (sendOutcome === 'unknown') {
          // Исход отправки неизвестен (сбой транспорта): доказательства хода нет, а ждать
          // терминального кадра — значит ждать ничего.
          code = EXIT_REFUSED;
          outcome = 'error';
        } else {
          if (args.timeoutSec !== null) {
            // Таймеры без unref: пока ждём, они держат процесс — живый ход без ответа
            // сервера не должен превратиться в молчаливое завершение event loop.
            // На любом finish() они сняты; после конца хода процесс держит только hub.
            timer = setTimeout(() => {
              stoppedByTimer = true;
              void controller.interrupt().catch(() => { /* исход — по терминальному кадру */ });
              // После Interrupt ждём терминальный кадр не дольше grace: молчащий сервер —
              // тоже исход (timeout), а не вечное ожидание.
              graceTimer = setTimeout(() => { finish(EXIT_INTERRUPTED); }, graceMs);
            }, args.timeoutSec * 1000);
          }
          const code0 = await finished;
          if (interaction !== null) {
            // Нужда решения возникла в ходу: чем бы ни закончилось ожидание, исход
            // определяет послецловый branch (5) — здесь только не спорить с ним.
            code = EXIT_NEEDS_HUMAN;
            outcome = 'needs-human';
          } else if (stoppedByTimer || stoppedBySignal) {
            // Прогон остановили таймер или Ctrl+C: код 3 независимо от содержания кадра.
            code = EXIT_INTERRUPTED;
            outcome = stoppedByTimer ? 'timeout' : 'interrupted';
          } else if (code0 === EXIT_INTERRUPTED) {
            code = EXIT_INTERRUPTED;
            outcome = 'interrupted';
          } else {
            const exit = currentTurnEnd();
            if (exit !== null && exit.kind === 'result') {
              const ok = exit.subtype === 'success';
              code = ok ? EXIT_OK : EXIT_REFUSED;
              outcome = ok ? 'success' : 'error';
            } else {
              // exited или обрыв транспорта: итога нет — это отказ работы.
              code = EXIT_REFUSED;
              outcome = 'error';
            }
          }
        }
      }
    }
  } catch (err) {
    // Сбой самого хода (не подготовки): та же граница кодов, что у REST-отказа.
    deps.stderr.write(`! ${textOfError(err)}\n`);
    code = codeForApiError(err);
    outcome = 'error';
  }

  // «Нужен человек» — прервать ход, чтобы сервер не ждал ответа от ушедшего клиента
  // (тот же смысл, что denyAll при выходе REPL). Ответить headless не может:
  // публичный answerPermission при onInteractionRequired всегда false (R-CLI-HL-2),
  // и нечего отвечать — прерывание.
  if (interaction !== null) {
    try {
      await controller.interrupt();
    } catch {
      // Отказ прерывания не меняет код: решения всё равно нет.
    }
    code = EXIT_NEEDS_HUMAN;
    outcome = 'needs-human';
  }

  out.closeStream();
  await cleanup();

  const end = currentTurnEnd();
  const envelope: JsonEnvelope = {
    chatId: chat.id,
    // Отдельного id процесса в терминальном кадре нет — поле опускается честно.
    sessionId: null,
    text: out.answerText,
    result: outcome,
    outcome: jsonOutcome(end, transportClosed),
    durationMs: end !== null && end.kind === 'result' ? end.durationMs : 0,
    error: out.errorText,
  };
  return { code, envelope, jsonLine: buildJsonLine(envelope) };
}

/** Серверное поле 'outcome': subtype result'а или исход Interrupt'а exited'а. */
function jsonOutcome(turnEnd: TurnEndInfo | null, transportClosed: boolean): string | null {
  if (turnEnd === null) return transportClosed ? 'connection-closed' : null;
  if (turnEnd.kind === 'result') return turnEnd.subtype;
  return turnEnd.outcome ?? 'no-interrupt';
}

/** Точка входа headless-ветки main(): прогон + ровно одна строка --json, если она запрошена. */
export async function runHeadlessMain(args: RunArgs, session: Session, deps: HeadlessDeps): Promise<number> {
  const run = await runHeadless(args, session, deps);
  if (args.json === true && run.jsonLine !== null) {
    deps.stdout.write(`${run.jsonLine}\n`);
  }
  return run.code;
}
