// avatarUrl персоны (доработка 3f851b05, блокер «хвост аватарки»): унаследованная
// картинка (inheritance.avatar=true) берётся из КАТАЛОГА специальностей — бэковый
// ApplyToCopy подставляет в ответ avatar.imageFile файл специальности
// (SpecialtyAvatarSeam), и ручка персоны GET /personas/{id}/avatar его не отдаёт
// (404 → инициалы). Собственная картинка остаётся своей. Контракт ?v=<file> —
// как у specialtyAvatarApi.specialtyAvatarUrl; у специальности нет миниатюр —
// параметры size/t в URL не попадают.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Persona } from '../../../types';

// offline.ts тянет idb на верхнем уровне; в окружении node стор не нужен — заглушка
vi.mock('../../lib/idb', () => ({
  idbGet: async () => undefined,
  idbSet: async () => undefined,
  idbDelete: async () => undefined,
  idbKeys: async () => [],
  idbCountRange: async () => 0,
  idbRangeStamps: async () => [],
}));

let personasApi: typeof import('../api').personasApi;

// Персона с картинкой-файлом; наследование и специальность задаются переопределением
const persona = (over: Partial<Persona>): Persona => ({
  id: 'per-1', ownerId: 'u-1', name: 'Тест', handle: 'test', scope: 'global',
  avatar: { kind: 'image', imageFile: 'avatar-1.webp' },
  memoryEnabled: true, createdAt: '', updatedAt: '',
  ...over,
} as Persona);

beforeEach(async () => {
  vi.resetModules();
  vi.stubGlobal('fetch', vi.fn());
  vi.stubGlobal('navigator', { onLine: true });
  vi.stubGlobal('window', { addEventListener: vi.fn(), dispatchEvent: () => true });
  // Токен лежит в sessionStorage (readStoredToken читает sessionStorage первым)
  const ls = new Map<string, string>([['cc_token', 'tok']]);
  const storage = {
    getItem: (k: string) => ls.get(k) ?? null,
    setItem: (k: string, v: string) => { ls.set(k, v); },
    removeItem: (k: string) => { ls.delete(k); },
  };
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('sessionStorage', { ...storage });
  ({ personasApi } = await import('../api'));
});

afterEach(() => { vi.unstubAllGlobals(); });

describe('personasApi.avatarUrl · унаследованная картинка специальности', () => {
  it('inheritance.avatar=true + встроенная специальность — URL каталога, не ручка персоны', () => {
    const url = personasApi.personas.avatarUrl(persona({
      inheritance: { avatar: true }, specialty: 'designer',
    }), 64);
    expect(url).toContain('/api/specialties/designer/avatar?');
    expect(url).toContain('v=avatar-1.webp');
    expect(url).toContain('access_token=tok');
    expect(url).not.toContain('/api/personas/');
    // У специальности нет миниатюр — size/t в URL не попадают
    expect(url).not.toContain('size=');
    expect(url).not.toContain('t=');
  });

  it('ключ реестра (specialtyKey) важнее поля specialty', () => {
    const url = personasApi.personas.avatarUrl(persona({
      inheritance: { avatar: true }, specialty: 'none', specialtyKey: 'my_editor',
    }));
    expect(url).toContain('/api/specialties/my_editor/avatar?');
    expect(url).toContain('v=avatar-1.webp');
  });

  it('наследование без специальности («не задана») — штатный фолбэк (null → инициалы)', () => {
    const url = personasApi.personas.avatarUrl(persona({
      inheritance: { avatar: true }, specialty: 'none',
    }));
    expect(url).toBeNull();
  });

  it('нет файла картинки — штатный фолбэк, даже при флаге наследования', () => {
    const url = personasApi.personas.avatarUrl(persona({
      avatar: { kind: 'image' },
      inheritance: { avatar: true }, specialty: 'designer',
    }));
    expect(url).toBeNull();
  });

  it('avatar.kind=initials — фолбэк, URL не строится', () => {
    const url = personasApi.personas.avatarUrl(persona({
      avatar: { kind: 'initials' },
      inheritance: { avatar: true }, specialty: 'designer',
    }));
    expect(url).toBeNull();
  });
});

describe('personasApi.avatarUrl · собственная картинка не тронута', () => {
  it('без inheritance — ручка персоны с версией файла, size/t при заданном размере', () => {
    const url = personasApi.personas.avatarUrl(persona({}), 64);
    expect(url).toContain('/api/personas/per-1/avatar?');
    expect(url).toContain('v=avatar-1.webp');
    expect(url).toContain('size=64');
    expect(url).toContain('t=');
  });

  it('inheritance.avatar=false — явно «своё», ручка персоны', () => {
    const url = personasApi.personas.avatarUrl(persona({
      inheritance: { role: true, avatar: false }, specialty: 'designer',
    }));
    expect(url).toContain('/api/personas/per-1/avatar?');
    expect(url).not.toContain('/api/specialties/');
  });

  it('запись старого бэка (inheritance нет вовсе) — ручка персоны', () => {
    const url = personasApi.personas.avatarUrl(persona({ specialty: 'designer' }));
    expect(url).toContain('/api/personas/per-1/avatar?');
  });
});