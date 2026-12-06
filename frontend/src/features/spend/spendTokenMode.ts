// Per-user режим учёта веса токенов в аналитике расхода (фича «Аналитика токенов:
// режим эффективных токенов», шаг Ф1). Стор — единственный источник режима на фронте
// (И12): аналитические запросы раздела передают его параметром tokens. Сидируется
// App.tsx из ответа GET /api/auth/me (поле spendTokenMode), сбрасывается при logout
// и cc-unauthorized, меняется через PUT /api/auth/spend-token-mode. Собственного GET
// у стора нет — как у cacheWarnPrefs: модульное состояние переживало бы смену владельца.
// Паттерн — lib/cacheWarnPrefs.ts: модульное состояние + подписки + useSyncExternalStore.

import { useSyncExternalStore } from 'react';
import { api } from '../../lib/api';
import type { SpendTokenMode } from '../../lib/spendContract';

// Нормализация значения с сервера: null/неизвестное — полные. Конвенция бэка: null
// в users.json = 'full'; /me и PUT отдают уже нормализованный ключ.
export function normalizeSpendTokenMode(mode?: string | null): SpendTokenMode {
  return mode === 'effective' ? 'effective' : 'full';
}

let _mode: SpendTokenMode = 'full';
// Номер последнего сохранения: ответ (успех или отказ) применяется, только если с
// момента его старта не было нового вызова — иначе поздний ответ первого PUT перетёр
// бы более свежий выбор.
let _seq = 0;
const _listeners = new Set<() => void>();

function emit() {
  _listeners.forEach(fn => fn());
}

// Сид из ответа /auth/me: без поля или с неизвестным значением — 'full' (И8).
export function setSpendTokenModeFromServer(mode?: string | null): void {
  _mode = normalizeSpendTokenMode(mode);
  emit();
}

// Сброс при logout и cc-unauthorized: режим прежнего владельца не должен пережить
// смену профиля. Номер вызова двигаем — ответ PUT, ушедшего до сброса, не применится.
export function resetSpendTokenMode(): void {
  _seq++;
  _mode = 'full';
  emit();
}

// Смена режима: оптимистично, ответ PUT — правда, отказ — откат к прежнему значению.
// Применение ответа и откат — только у последнего вызова (_seq): устаревший отказ не
// должен вернуть прежний режим поверх более свежего выбора. Отказ пробрасывается
// наружу — вызывающий (тумблер Ф2) показывает тост.
export async function saveSpendTokenMode(mode: SpendTokenMode): Promise<void> {
  const mySeq = ++_seq;
  const prev = _mode;
  _mode = mode;
  emit();
  try {
    const res = await api.auth.setSpendTokenMode(mode);
    if (_seq !== mySeq) return;
    _mode = normalizeSpendTokenMode(res?.spendTokenMode);
    emit();
  } catch (e) {
    if (_seq === mySeq) {
      _mode = prev;
      emit();
    }
    throw e;
  }
}

export function getSpendTokenMode(): SpendTokenMode {
  return _mode;
}

function subscribe(fn: () => void): () => void {
  _listeners.add(fn);
  return () => _listeners.delete(fn);
}

// Режим для компонентов: смена через стор перерисовывает всех подписчиков.
export function useSpendTokenMode(): SpendTokenMode {
  return useSyncExternalStore(subscribe, getSpendTokenMode, getSpendTokenMode);
}
