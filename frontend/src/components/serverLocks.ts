// Разбор серверного статуса в ПРИЧИНУ замка админских фич (питание, пульт).
// Вынесено из HubHeader в отдельный модуль, чтобы разборка тестировалась без
// рендера шапки (её граф зависимостей огромен): инвариант — экран называет
// причину по статусу, а не «выключено на сервере» (хвост ревью R-Хвм).
// Типы импортируются только на уровне типов — в рантайм модуль ничего не тянет.
import type { PowerServerLock } from './PowerModal';
import type { RemoteServerLock } from './RemoteCommandsModal';
import type { PowerState, RemoteCommandsState } from '../features/hostControl/types';

// Питание: рубильник выключен → 'disabled'; включён, но машина не Windows →
// 'unavailable'; иначе → 'on'.
export function powerLockFromStatus(s: PowerState): PowerServerLock {
  return !s.enabled ? 'disabled' : s.available ? 'on' : 'unavailable';
}

// Пульт: рубильник выключен → 'disabled'; включён, но в конфиге нет ни одной
// команды → 'empty'; иначе → 'on'.
export function remoteLockFromStatus(s: RemoteCommandsState): RemoteServerLock {
  return !s.enabled ? 'disabled' : s.actions.length > 0 ? 'on' : 'empty';
}
