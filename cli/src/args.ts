// Разбор argv. Инвариант S1: пароль и JWT не проходят через args.ts — здесь только
// команды и флаги; скрытый prompt и fetch живут в auth.ts и api/client.ts.

export const DEFAULT_SERVER_URL = 'http://localhost:5000';

// Флаги --project/--chat/--persona выбирают контекст запуска (§7 разреза), но не делают
// из MVP headless one-shot: здесь только id выбора, никакого текста хода и никаких настроек.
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
  if (first === undefined || first === 'run') {
    return { kind: 'run', ...parseRunFlags(argv.slice(1)) };
  }
  if (first === '--help' || first === '-h' || first === 'help') return { kind: 'help' };
  if (first === '--version' || first === '-v' || first === 'version') return { kind: 'version' };
  if (first === 'login') return { kind: 'login', serverUrl: parseServerFlag(argv.slice(1)) };
  if (first === 'logout') {
    const rest = argv.slice(1);
    if (rest.length > 0) throw new ArgumentError(`logout не принимает флагов: ${rest.join(' ')}`);
    return { kind: 'logout' };
  }
  // Флаги без слова run — тот же запуск: `aih --chat id`.
  if (first.startsWith('-')) return { kind: 'run', ...parseRunFlags(argv) };
  throw new ArgumentError(`Неизвестная команда: ${first}`);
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

// Флаги запуска: --server плюс выбор контекста. Значение флага — id, каким его дал
// человек; ничего похожего на путь, модель или режим здесь нет и быть не должно.
// --tui/--no-tui — не выбор контекста и не данные хода: их держит mode.ts (решение о
// режиме), здесь они лишь пропускаются в грамматике — «неизвестного флага» не будет.
function parseRunFlags(rest: string[]): { serverUrl: string | null; projectId: string | null; chatId: string | null; personaId: string | null; verbose?: boolean } {
  let serverUrl: string | null = null;
  let projectId: string | null = null;
  let chatId: string | null = null;
  let personaId: string | null = null;
  let verbose = false;
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    if (token === '--verbose') {
      verbose = true;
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
    const slot = token === '--project' ? 'project' : token === '--chat' ? 'chat' : token === '--persona' ? 'persona' : null;
    if (slot === null) throw new ArgumentError(`Неизвестный флаг: ${token}`);
    const value = rest[i + 1];
    if (value === undefined || value === '') throw new ArgumentError(`Флаг ${token} требует id.`);
    if (slot === 'project') projectId = value;
    else if (slot === 'chat') chatId = value;
    else personaId = value;
    i++;
  }
  const parsed: { serverUrl: string | null; projectId: string | null; chatId: string | null; personaId: string | null; verbose?: boolean } = {
    serverUrl, projectId, chatId, personaId,
  };
  if (verbose) parsed.verbose = true;
  return parsed;
}
