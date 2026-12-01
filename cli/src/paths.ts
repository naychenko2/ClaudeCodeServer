// Пути профиля CLI — единственный модуль, который знает, где живёт конфиг.
// Linux: $XDG_CONFIG_HOME/aih или ~/.config/aih; Windows: %LOCALAPPDATA%\aih
// (см. заметку «AI Home CLI — архитектурный разрез MVP», §6).
// Остальные модули получают отсюда готовые пути и сами путей не собирают.

import os from 'node:os';
import path from 'node:path';

export const APP_DIR_NAME = 'aih';

export type ProfilePaths = {
  /** Каталог профиля: 0700 на POSIX, на Windows — внутри LocalAppData текущего пользователя. */
  dir: string;
  /** config.json — serverUrl, username (без токена). */
  configPath: string;
  /** credentials.json — token, expiresAt, serverUrl, username. */
  credentialsPath: string;
  /** ui-prefs.json — настройки интерфейса профиля, в т.ч. «Недавние» (CLI-TUI-3 §5). */
  uiPrefsPath: string;
};

export class ConfigPathError extends Error {}

export function profileDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): string {
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA;
    if (!localAppData) {
      throw new ConfigPathError('Каталог профиля на Windows берётся из LOCALAPPDATA — он не задан.');
    }
    return path.join(localAppData, APP_DIR_NAME);
  }
  const xdg = env.XDG_CONFIG_HOME;
  if (xdg && path.isAbsolute(xdg)) return path.join(xdg, APP_DIR_NAME);
  return path.join(home, '.config', APP_DIR_NAME);
}

export function profilePaths(
  env?: NodeJS.ProcessEnv,
  platform?: NodeJS.Platform,
  home?: string,
): ProfilePaths {
  const dir = profileDir(env, platform, home);
  return {
    dir,
    configPath: path.join(dir, 'config.json'),
    credentialsPath: path.join(dir, 'credentials.json'),
    uiPrefsPath: path.join(dir, 'ui-prefs.json'),
  };
}
