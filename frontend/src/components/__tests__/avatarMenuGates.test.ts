import { describe, it, expect } from 'vitest';
import { AVATAR_MENU_SUBSYSTEM, gateAdminMenu, gateAvatarMenu, canOpenAdminScreen } from '../avatarMenuGates';

// Форма пропсов — фрагмент Props AvatarMenu: только поля, которых касается гейт.
interface MenuProps {
  username: string;
  onOpenKnowledge?: () => void;
  onOpenSpend?: () => void;
  onShowHistory?: () => void;
  onShowModelsSpend?: () => void;
  onShowDeploy?: () => void;
  // проп вне карты (за фич-флагом mcp-registry) — гейт его не трогает
  onShowMcpServers?: () => void;
}

const cb = () => undefined;

const fullProps = (): MenuProps => ({
  username: 'an',
  onOpenKnowledge: cb,
  onOpenSpend: cb,
  onShowHistory: cb,
  onShowModelsSpend: cb,
  onShowDeploy: cb,
  onShowMcpServers: cb,
});

describe('gateAvatarMenu: карта и поведение', () => {
  it('карта — ровно пять заявленных ключа (сторож против правки строки)', () => {
    expect({ ...AVATAR_MENU_SUBSYSTEM }).toEqual({
      onOpenKnowledge: 'knowledge',
      onOpenSpend: 'spend',
      onShowHistory: 'changelog',
      onShowModelsSpend: 'llm',
      onShowDeploy: 'deploy',
    });
  });

  it('выключенный ключ → проп undefined — по каждому пункту карты', () => {
    for (const [prop, key] of Object.entries(AVATAR_MENU_SUBSYSTEM)) {
      const gated = gateAvatarMenu(fullProps(), (k) => k !== key);
      expect((gated as Record<string, unknown>)[prop]).toBeUndefined();
    }
  });

  it('включённый ключ → тот же колбэк', () => {
    const props = fullProps();
    const gated = gateAvatarMenu(props, () => true);
    expect(gated.onOpenKnowledge).toBe(cb);
    expect(gated.onOpenSpend).toBe(cb);
    expect(gated.onShowHistory).toBe(cb);
    expect(gated.onShowModelsSpend).toBe(cb);
    expect(gated.onShowDeploy).toBe(cb);
  });

  it('пропы вне карты не меняются', () => {
    const gated = gateAvatarMenu(fullProps(), () => false);
    expect(gated.onShowMcpServers).toBe(cb);
    expect(gated.username).toBe('an');
  });
});

// Форма пропсов админских пунктов: ровно те колбэки, что гасит gateAdminMenu
interface AdminMenuProps {
  onShowPower?: () => void;
  onShowRemoteCommands?: () => void;
}

const adminProps = (): AdminMenuProps => ({ onShowPower: cb, onShowRemoteCommands: cb });

describe('gateAdminMenu: роль и серверный замок', () => {
  it('админ при включённых замках → оба колбэка на месте', () => {
    const gated = gateAdminMenu(adminProps(), { isAdmin: true, powerEnabled: true, remoteEnabled: true });
    expect(gated.onShowPower).toBe(cb);
    expect(gated.onShowRemoteCommands).toBe(cb);
  });

  it('не-админ → оба колбэка undefined', () => {
    const gated = gateAdminMenu(adminProps(), { isAdmin: false, powerEnabled: true, remoteEnabled: true });
    expect(gated.onShowPower).toBeUndefined();
    expect(gated.onShowRemoteCommands).toBeUndefined();
  });

  // Инвариант «пункт виден ТОЛЬКО админ ПРИ ВКЛЮЧЁННОМ замке»: каждый замок
  // гасит свой пункт независимо — проверка замка не подменяется проверкой роли
  it('админ, но замок питания выключен → «Питание» скрыт, «Пульт» на месте', () => {
    const gated = gateAdminMenu(adminProps(), { isAdmin: true, powerEnabled: false, remoteEnabled: true });
    expect(gated.onShowPower).toBeUndefined();
    expect(gated.onShowRemoteCommands).toBe(cb);
  });

  it('админ, но замок пульта выключен → «Пульт» скрыт, «Питание» на месте', () => {
    const gated = gateAdminMenu(adminProps(), { isAdmin: true, powerEnabled: true, remoteEnabled: false });
    expect(gated.onShowPower).toBe(cb);
    expect(gated.onShowRemoteCommands).toBeUndefined();
  });
});

describe('canOpenAdminScreen: прямой маршрут экрана', () => {
  it('админ при включённом замке → пуск', () => {
    expect(canOpenAdminScreen(true, true)).toBe(true);
  });

  it('не-админ → отказ', () => {
    expect(canOpenAdminScreen(false, true)).toBe(false);
  });

  // Тот же инвариант, что у пункта меню: выключенный рубильник закрывает экран
  // даже админу — прямой маршрут мимо меню не получает окно в никуда
  it('админ, но замок выключен → отказ', () => {
    expect(canOpenAdminScreen(true, false)).toBe(false);
  });
});
