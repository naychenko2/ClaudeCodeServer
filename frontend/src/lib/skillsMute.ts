// Выключенные навыки проекта (мобильный экран «Навыки», П7): пометка «навык скрыт»
// живёт по ключу projectId и персистентна (localStorage) — переключение переживает
// перезагрузку, как и любая пометка. Потребители: мобильный список (строка гаснет и
// получает метку «скрыт») и композер проекта (выключенный навык не подсказывается
// в «/»-командах этого проекта).
//
// Стор модульный с подписками (тот же приём, что lib/personas.ts): переключение
// мгновенно видно обоим потребителям. Запись в localStorage — синхронная и обёрнута
// в try: приватный режим квотит хранилище, пометка при этом живёт до перезагрузки.

import { useSyncExternalStore } from 'react';

const key = (projectId: string) => `cc_skills_muted_${projectId}`;

// Снимок по проектам: projectId → набор имён навыков. Читаем лениво и кэшируем.
let cache: Record<string, Set<string>> | null = null;
const listeners = new Set<() => void>();

function readAll(): Record<string, Set<string>> {
  if (cache) return cache;
  const out: Record<string, Set<string>> = {};
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith('cc_skills_muted_')) continue;
      const pid = k.slice('cc_skills_muted_'.length);
      const raw = JSON.parse(localStorage.getItem(k) ?? '[]') as unknown;
      if (Array.isArray(raw)) out[pid] = new Set(raw.filter((x): x is string => typeof x === 'string'));
    }
  } catch { /* хранилище недоступно — пометок нет */ }
  cache = out;
  return out;
}

function writeAll(next: Record<string, Set<string>>) {
  cache = next;
  try {
    for (const [pid, set] of Object.entries(next)) {
      if (set.size === 0) localStorage.removeItem(key(pid));
      else localStorage.setItem(key(pid), JSON.stringify([...set]));
    }
  } catch { /* квота — пометка живёт до перезагрузки */ }
  listeners.forEach(fn => fn());
}

export function isSkillMuted(projectId: string, name: string): boolean {
  return readAll()[projectId]?.has(name) ?? false;
}

// Переключение навыка: on=true — скрыть, on=false — вернуть. Возвращает новый снимок
// набора (для оптимистичных списков); повторный тот же вызов — no-op без записи.
export function setSkillMuted(projectId: string, name: string, on: boolean): Set<string> {
  const all = readAll();
  const cur = all[projectId] ?? new Set<string>();
  const has = cur.has(name);
  if (has === on) return cur;
  const next = new Set(cur);
  if (on) next.add(name); else next.delete(name);
  writeAll({ ...all, [projectId]: next });
  return next;
}

// Реактивный набор выключенных навыков проекта
export function useSkillMuted(projectId: string): Set<string> {
  return useSyncExternalStore(
    fn => { listeners.add(fn); return () => listeners.delete(fn); },
    () => readAll()[projectId] ?? EMPTY,
    () => readAll()[projectId] ?? EMPTY,
  );
}

const EMPTY: Set<string> = new Set();