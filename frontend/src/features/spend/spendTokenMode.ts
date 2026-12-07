// Per-user режим учёта веса токенов в аналитике расхода (фича «Аналитика токенов:
// режим эффективных токенов», шаг Ф1). Стор — единственный источник режима на фронте
// (И12): аналитические запросы раздела передают его параметром tokens. Сидируется
// App.tsx из ответа GET /api/auth/me (поле spendTokenMode), сбрасывается при logout
// и cc-unauthorized, меняется через PUT /api/auth/spend-token-mode. Собственного GET
// у стора нет — как у cacheWarnPrefs: модульное состояние переживало бы смену владельца.
// Паттерн — lib/cacheWarnPrefs.ts: модульное состояние + подписки + useSyncExternalStore.
// Экспортируется через shell-kit (aihome_shell/kit): экраны раздела живут в MF-remote
// «Расходы», и относительный импорт собрал бы вторую копию стора в remote-чанке —
// сид из /me (хост) тогда не доезжал бы до экрана (дефект D1).

import { useSyncExternalStore } from 'react';
import { api } from '../../lib/api';
import type { SpendTokenMode } from '../../lib/spendContract';

// Нормализация значения с сервера: null/неизвестное — полные. Конвенция бэка: null
// в users.json = 'full'; /me и PUT отдают уже нормализованный ключ.
export function normalizeSpendTokenMode(mode?: string | null): SpendTokenMode {
  return mode === 'effective' ? 'effective' : 'full';
}

let _mode: SpendTokenMode = 'full';
// Последнее значение, подтверждённое сервером (ответ /me или успешный PUT): только к
// нему откатывается упавшая запись — оптимистичный выбор, не подтверждённый сервером,
// точкой отката быть не может.
let _confirmed: SpendTokenMode = 'full';
// Номер последнего сохранения: ответ (успех или отказ) применяется, только если с
// момента его старта не было нового вызова — иначе поздний ответ первого PUT перетёр
// бы более свежий выбор.
let _seq = 0;
// Незавершённые записи: сид из /me, пришедший поверх идущего PUT, — снимок ДО записи.
let _pending = 0;
// За текущий профиль была подтверждённая запись: поздний снимок /me (GET мог уйти
// раньше PUT) не должен затирать её.
let _written = false;
const _listeners = new Set<() => void>();

function emit() {
  _listeners.forEach(fn => fn());
}

// Сид из ответа /auth/me: без поля или с неизвестным значением — 'full' (И8).
// Снимок участвует в гонке с PUT: пока запись идёт или уже подтверждена, сид
// пропускается — иначе стартовый /me затрёт только что сохранённый выбор.
export function setSpendTokenModeFromServer(mode?: string | null): void {
  if (_pending > 0 || _written) return;
  _mode = normalizeSpendTokenMode(mode);
  _confirmed = _mode;
  emit();
}

// Сброс при logout и cc-unauthorized: режим прежнего владельца не должен пережить
// смену профиля. Номер вызова двигаем — ответ PUT, ушедшего до сброса, не применится.
export function resetSpendTokenMode(): void {
  _seq++;
  _pending = 0;
  _written = false;
  _mode = 'full';
  _confirmed = 'full';
  emit();
}

// Смена режима: оптимистично, ответ PUT — правда, отказ — откат к последнему
// ПОДТВЕРЖДЁННОМУ значению. Применение ответа и откат — только у последнего вызова
// (_seq): устаревший отказ не должен вернуть режим поверх более свежего выбора.
// Возвращает true, если сервер подтвердил именно этот выбор, и false, если ответ
// устарел и отброшен (вызывающий не должен считать запись сохранённой). Отказ
// пробрасывается наружу — вызывающий (тумблер Ф2) показывает тост.
export async function saveSpendTokenMode(mode: SpendTokenMode): Promise<boolean> {
  const mySeq = ++_seq;
  _mode = mode;
  _pending++;
  emit();
  try {
    const res = await api.auth.setSpendTokenMode(mode);
    if (_seq !== mySeq) return false;
    _mode = normalizeSpendTokenMode(res?.spendTokenMode);
    _confirmed = _mode;
    _written = true;
    emit();
    return true;
  } catch (e) {
    if (_seq === mySeq) {
      _mode = _confirmed;
      emit();
    }
    throw e;
  } finally {
    _pending = Math.max(0, _pending - 1);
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
