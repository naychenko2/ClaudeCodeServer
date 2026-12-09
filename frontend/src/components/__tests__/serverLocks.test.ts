// Разбор серверного статуса в причину замка (serverLocks.ts — используется HubHeader
// для powerLock/remoteLock). Инвариант: экран называет причину по статусу —
// 'unavailable' (машина не Windows) и 'empty' (команды не заведены) — отдельные
// причины, а не «выключено на сервере» (хвост ревью R-Хвм).
// Проба: подменить разбор (например, 'unavailable' → 'disabled') — тест краснеет.

import { describe, it, expect } from 'vitest';
import { powerLockFromStatus, remoteLockFromStatus } from '../serverLocks';
import type { PowerState, RemoteCommandsState } from '../../features/hostControl/types';

const power = (over: Partial<PowerState> = {}): PowerState => ({
  enabled: true, available: true, delaySeconds: 60, pending: null, ...over,
});

const ACTION = {
  key: 'vscode', title: 'Туннель VS Code', mode: 'oneshot' as const, state: 'stopped' as const,
  busy: false, checkedAt: null, lastExitCode: null, url: null,
};

const remote = (over: Partial<RemoteCommandsState> = {}): RemoteCommandsState => ({
  enabled: true, actions: [ACTION], ...over,
});

describe('powerLockFromStatus', () => {
  it('рубильник выключен → disabled', () => {
    expect(powerLockFromStatus(power({ enabled: false }))).toBe('disabled');
  });

  it('рубильник включён, машина Windows → on', () => {
    expect(powerLockFromStatus(power())).toBe('on');
  });

  it('рубильник включён, но машина не Windows → unavailable, а не disabled', () => {
    // Под мутацией «третья причина → disabled» этот тест краснеет: экран
    // подписал бы не-Windows как «выключено на сервере» — ложь (R-Хвм)
    expect(powerLockFromStatus(power({ available: false }))).toBe('unavailable');
  });
});

describe('remoteLockFromStatus', () => {
  it('рубильник выключен → disabled, даже если список непуст', () => {
    expect(remoteLockFromStatus(remote({ enabled: false }))).toBe('disabled');
  });

  it('рубильник включён, список непуст → on', () => {
    expect(remoteLockFromStatus(remote())).toBe('on');
  });

  it('рубильник включён, но список пуст → empty, а не disabled', () => {
    // Под мутацией «третья причина → disabled» этот тест краснеет (R-Хвм)
    expect(remoteLockFromStatus(remote({ actions: [] }))).toBe('empty');
  });
});