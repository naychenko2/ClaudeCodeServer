// Разбор argv. Инвариант S1: пароль и JWT не проходят через args.ts — здесь только
// команды и флаги; скрытый prompt и fetch живут в auth.ts и api/client.ts.

export const DEFAULT_SERVER_URL = 'http://localhost:5000';

export type ParsedArgs =
  | { kind: 'help' }
  | { kind: 'version' }
  | { kind: 'login'; serverUrl: string | null }
  | { kind: 'logout' }
  | { kind: 'run'; serverUrl: string | null };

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
  // Пара serverUrl + username — ключ профиля: несущий слэш не должен делать из одного
  // адреса два разных профиля.
  return raw.replace(/\/+$/, '');
}

export function parseArgs(argv: string[]): ParsedArgs {
  const first = argv[0];
  if (first === undefined || first === 'run') {
    return { kind: 'run', serverUrl: parseServerFlag(argv.slice(1)) };
  }
  if (first === '--help' || first === '-h' || first === 'help') return { kind: 'help' };
  if (first === '--version' || first === '-v' || first === 'version') return { kind: 'version' };
  if (first === 'login') return { kind: 'login', serverUrl: parseServerFlag(argv.slice(1)) };
  if (first === 'logout') {
    const rest = argv.slice(1);
    if (rest.length > 0) throw new ArgumentError(`logout не принимает флагов: ${rest.join(' ')}`);
    return { kind: 'logout' };
  }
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
