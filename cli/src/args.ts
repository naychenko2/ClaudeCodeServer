// Разбор argv. Инвариант S1: пароль и JWT не проходят через args.ts — здесь только
// команды и флаги; скрытый prompt и fetch живут в auth.ts и api/client.ts.

import { isSessionMode, SESSION_MODES } from './api/types.ts';

export const DEFAULT_SERVER_URL = 'http://localhost:5000';

// Верхняя граница --timeout в секундах: 2^31−1 мс — последний интервал setTimeout в Node,
// дальше задержка превращается примерно в 1 мс — прогон оборвался бы почти сразу, а не
// через то, что просил человек. 2_147_483 с — последнее целое секунд в этом пределе.
const MAX_TIMEOUT_SEC = 2_147_483;

// Строка использования для отказов разбора — до всякого сетевого вызова: человек видит,
// как правильно, а не только что не так. Та же дисциплина, что у NEW_CHAT_USAGE.
const RUN_USAGE = 'Использование: aih run <текст запроса> [флаги] — флаги: --server URL, --project id, --chat id, --persona id, --model модель, --mode режим, --timeout секунд, --json, --quiet, --verbose; «--» завершает флаги (текст может начинаться с «-»)';

// Флаги --project/--chat/--persona выбирают контекст запуска (§7 разреза). Текст
// positionalа — headless-запрос: здесь он только разобранный текст и настройки хода,
// решение о режиме и сам раннер — вне args.ts (CLI-HL-2/CLI-HL-3).
export type ParsedArgs =
  | { kind: 'help' }
  | { kind: 'version' }
  | { kind: 'login'; serverUrl: string | null }
  | { kind: 'logout' }
  | {
    kind: 'run';
    serverUrl: string | null;
    projectId: string | null;
    chatId: string | null;
    personaId: string | null;
    /** Печатать типы неизвестных событий и детали ошибок; в JSON профиля не входит. */
    verbose?: boolean;
    /** Текст headless-запроса; null — positional текста нет (запуск REPL/TUI как раньше). */
    text: string | null;
    /** Одна итоговая строка результата; совместимо с --quiet и главнее по выводу. */
    json: boolean;
    /** Глушить текст ответа. */
    quiet: boolean;
    /** Потолок хода в секундах; целое в 1..MAX_TIMEOUT_SEC, иначе ArgumentError. */
    timeoutSec: number | null;
    /** Режим прав хода — прошёл isSessionMode (SESSION_MODES). */
    mode: string | null;
    /** Значение --model — строка, какой её дал человек; валидирует её сервер. */
    model: string | null;
  };

export class ArgumentError extends Error {}

export function normalizeServerUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ArgumentError(`Адрес сервера не читается как URL: ${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ArgumentError(`Адрес сервера должен быть http:// или https://: ${raw}`);
  }
  // Пара serverUrl + username — ключ профиля: берём origin, чтобы из одного адреса
  // получился один ключ. В нём не остаются регистр хоста, путь, userinfo и порт по
  // умолчанию (http://host:80 ≡ http://host) — то есть и хвостовой слэш тоже.
  return url.origin;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const first = argv[0];
  if (first === 'run') {
    const options = parseRunFlags(argv.slice(1));
    // Явный «run» без непустого запроса — отказ разбора, а не интерактивный запуск:
    // здесь он случается до всякой сети и до всякого чата. Без слова «run» (пустой argv,
    // только флаги) — прежний путь: решение о REPL/TUI держит mode.ts.
    if (options.text === null || options.text.trim() === '') {
      throw new ArgumentError(`Команда run требует текст запроса. ${RUN_USAGE}`);
    }
    return { kind: 'run', ...options };
  }
  if (first === undefined) {
    return { kind: 'run', ...parseRunFlags([]) };
  }
  if (first === '--help' || first === '-h' || first === 'help') return { kind: 'help' };
  if (first === '--version' || first === '-v' || first === 'version') return { kind: 'version' };
  if (first === 'login') return { kind: 'login', serverUrl: parseServerFlag(argv.slice(1)) };
  if (first === 'logout') {
    const rest = argv.slice(1);
    if (rest.length > 0) throw new ArgumentError(`logout не принимает флагов: ${rest.join(' ')}`);
    return { kind: 'logout' };
  }
  // Всё остальное — запуск: и флаги без слова run (`aih --chat id`), и positional-текст
  // headless-запроса (`aih привет мир`). Наличие текста само по себе ничего не запускает:
  // решение о режиме и раннер — вне args.ts (CLI-HL-2/CLI-HL-3).
  return { kind: 'run', ...parseRunFlags(argv) };
}

function parseServerFlag(rest: string[]): string | null {
  let serverUrl: string | null = null;
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    if (token === '--server') {
      const value = rest[i + 1];
      if (value === undefined) throw new ArgumentError('Флаг --server требует адрес сервера.');
      serverUrl = normalizeServerUrl(value);
      i++;
      continue;
    }
    throw new ArgumentError(`Неизвестный флаг: ${token}`);
  }
  return serverUrl;
}

type RunOptions = Omit<Extract<ParsedArgs, { kind: 'run' }>, 'kind'>;

// Класс токена: '--' — конец флагов (остальное — текст), '--...' или '--' плюс имя —
// флаг; одиночная '-' и всё остальное — positional-текст. Текст после команды
// склеивается пробелами; наличие текста ничего не запускает — это решение раннера.
// Валидация флагов — до всякой сети: значение флага — строка, какой её дал человек;
// --timeout и --mode проверяются здесь, --model валидирует сервер.
// --tui/--no-tui — не выбор контекста и не данные хода: их держит mode.ts (решение о
// режиме), здесь они лишь пропускаются в грамматике — «неизвестного флага» не будет.
function parseRunFlags(rest: string[]): RunOptions {
  let serverUrl: string | null = null;
  let projectId: string | null = null;
  let chatId: string | null = null;
  let personaId: string | null = null;
  let model: string | null = null;
  let mode: string | null = null;
  let timeoutSec: number | null = null;
  let json = false;
  let quiet = false;
  let verbose = false;
  const textParts: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    if (token === '--') {
      textParts.push(...rest.slice(i + 1));
      break;
    }
    if (token === '-' || !token.startsWith('-')) {
      textParts.push(token);
      continue;
    }
    if (token === '--verbose') {
      verbose = true;
      continue;
    }
    if (token === '--json') {
      json = true;
      continue;
    }
    if (token === '--quiet') {
      quiet = true;
      continue;
    }
    if (token === '--tui' || token === '--no-tui') {
      continue;
    }
    if (token === '--server') {
      const value = rest[i + 1];
      if (value === undefined) throw new ArgumentError('Флаг --server требует адрес сервера.');
      serverUrl = normalizeServerUrl(value);
      i++;
      continue;
    }
    if (token === '--timeout') {
      const raw = rest[i + 1];
      if (raw === undefined || !/^\d+$/.test(raw) || Number(raw) <= 0) {
        throw new ArgumentError(`Флаг --timeout требует целое число секунд больше 0: ${raw ?? ''}. ${RUN_USAGE}`);
      }
      // Длинное число здесь же: /^\d+$/ пропускает и 10^20 — за пределом таймера Node
      // такое значение не «очень долго», а примерно мгновенно.
      if (Number(raw) > MAX_TIMEOUT_SEC) {
        throw new ArgumentError(`Флаг --timeout принимает не больше ${MAX_TIMEOUT_SEC} секунд: ${raw}. ${RUN_USAGE}`);
      }
      timeoutSec = Number(raw);
      i++;
      continue;
    }
    if (token === '--mode') {
      const value = rest[i + 1];
      if (value === undefined || value === '' || !isSessionMode(value)) {
        throw new ArgumentError(`Флаг --mode требует режим из ${SESSION_MODES.join('/')}: ${value ?? ''}. ${RUN_USAGE}`);
      }
      mode = value;
      i++;
      continue;
    }
    const slot = token === '--project' ? 'project' : token === '--chat' ? 'chat' : token === '--persona' ? 'persona' : token === '--model' ? 'model' : null;
    if (slot === null) throw new ArgumentError(`Неизвестный флаг: ${token}`);
    const value = rest[i + 1];
    if (value === undefined || value === '') throw new ArgumentError(`Флаг ${token} требует значение. ${RUN_USAGE}`);
    if (slot === 'project') projectId = value;
    else if (slot === 'chat') chatId = value;
    else if (slot === 'persona') personaId = value;
    else model = value;
    i++;
  }
  const parsed: RunOptions = {
    serverUrl, projectId, chatId, personaId,
    text: textParts.length > 0 ? textParts.join(' ') : null,
    json, quiet, timeoutSec, mode, model,
  };
  if (verbose) parsed.verbose = true;
  return parsed;
}
