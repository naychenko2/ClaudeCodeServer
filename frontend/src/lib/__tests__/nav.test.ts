// Тест навигации раздела «Специальности» и раздела «Персоны».
//
// «Специальности» — САМОСТОЯТЕЛЬНЫЙ раздел хаба (#/specialties), а не режим
// «Персон»: переключатель «Персоны | Специальности» убран, вход — меню аватара.
// Отсюда контракт (см. parseHash/toHash в nav.ts):
//   #/specialties                    → screen=specialties
//   #/specialties/{roleKey}          → + specialtyKey
//   #/specialties/{roleKey}/edit     → + specialtyEdit
//   #/personas/specialties           → это ПЕРСОНА с id «specialties», спец-режима нет
//   #/personas/{id}                  → screen=personas, personaId={id}
//   #/personas/{id}/automation       → вкладка автоматизации студии
//
// toHash в nav.ts — приватная функция (используется только внутри navPush/navReplace).
// Тест сборки идёт через navPush: замокированный window.history.pushState получает
// готовый URL, и мы проверяем его. Так покрывается ОБЕ стороны контракта без
// необходимости править сам nav.ts.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { parseHash, navPush, snapshotFromHash, type NavSnapshot } from '../nav';
import { __test as flagsTest } from '../featureFlags';

// Минимальный снимок проекта — нужен только для экрана 'project', в этом тесте
// используется лишь как заполнитель типа (NavSnapshot.project обязателен).
const minimalProject = { id: 'p1' } as unknown as NavSnapshot['project'];

describe('parseHash — раздел «Специальности»', () => {
  it('#/specialties → витрина ролей, без ключа роли', () => {
    const target = parseHash('#/specialties');
    expect(target).toEqual({ screen: 'specialties' });
  });

  it('#/specialties/{roleKey} → визитка роли', () => {
    const target = parseHash('#/specialties/analyst');
    expect(target?.screen).toBe('specialties');
    expect(target?.specialtyKey).toBe('analyst');
    expect(target?.specialtyEdit).toBeUndefined();
  });

  it('#/specialties/{roleKey}/edit → экран настройки роли', () => {
    const target = parseHash('#/specialties/backendExecutor/edit');
    expect(target?.screen).toBe('specialties');
    expect(target?.specialtyKey).toBe('backendExecutor');
    expect(target?.specialtyEdit).toBe(true);
  });

  it('ключ роли URL-декодируется', () => {
    const target = parseHash('#/specialties/role%20key');
    expect(target?.specialtyKey).toBe('role key');
  });

  it('раздел «Персоны» больше не знает про сегмент «specialties»', () => {
    // Спец-режима внутри «Персон» нет: сегмент разбирается как обычный id персоны.
    const target = parseHash('#/personas/specialties');
    expect(target?.screen).toBe('personas');
    expect(target?.personaId).toBe('specialties');
    expect(target?.personaView).toBeUndefined();
  });
});

describe('parseHash — раздел «Персоны»', () => {
  it('#/personas/{id} → персона', () => {
    const target = parseHash('#/personas/special-id');
    expect(target?.screen).toBe('personas');
    expect(target?.personaId).toBe('special-id');
    expect(target?.personaView).toBeUndefined();
  });

  it('#/personas → центральная зона раздела, без personaId и без personaView', () => {
    const target = parseHash('#/personas');
    expect(target).toEqual({ screen: 'personas' });
  });

  it('#/personas/{id}/automation → вкладка автоматизации студии', () => {
    const target = parseHash('#/personas/abc-123/automation');
    expect(target?.screen).toBe('personas');
    expect(target?.personaId).toBe('abc-123');
    expect(target?.personaView).toBe('automation');
  });

  it('алиас #/agents/{id} → обычная персона (раздел переименован, диплинки старые)', () => {
    const target = parseHash('#/agents/abc-123');
    expect(target?.screen).toBe('personas');
    expect(target?.personaId).toBe('abc-123');
    expect(target?.personaView).toBeUndefined();
  });
});

describe('navPush — сборка URL', () => {
  // navPush использует window.history.pushState и window.dispatchEvent (NAV_CHANGE_EVENT).
  // В vitest node-окружении window нет — мокаем минимум, который нужен сборке URL.
  // window.history.pushState(s, '', url) — третий аргумент это URL, его мы и проверяем.

  let pushStateMock: ReturnType<typeof vi.fn>;
  let dispatchEventMock: ReturnType<typeof vi.fn>;
  let originalWindow: unknown;

  beforeEach(() => {
    pushStateMock = vi.fn();
    dispatchEventMock = vi.fn();
    originalWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      history: { pushState: pushStateMock, replaceState: vi.fn() },
      dispatchEvent: dispatchEventMock,
    };
  });

  afterEach(() => {
    (globalThis as { window?: unknown }).window = originalWindow;
    vi.restoreAllMocks();
  });

  it('navPush({ screen: specialties }) → URL #/specialties', () => {
    const s: NavSnapshot = { screen: 'specialties', project: minimalProject };
    navPush(s);
    expect(pushStateMock).toHaveBeenCalledTimes(1);
    // Третий аргумент pushState — URL; берём его из первого вызова.
    expect(pushStateMock.mock.calls[0][2]).toBe('#/specialties');
  });

  it('navPush({ specialty }) → URL #/specialties/{roleKey}', () => {
    const s: NavSnapshot = { screen: 'specialties', specialty: 'analyst' };
    navPush(s);
    expect(pushStateMock.mock.calls[0][2]).toBe('#/specialties/analyst');
  });

  it('navPush({ specialty, specialtyEdit }) → URL с хвостом /edit', () => {
    const s: NavSnapshot = { screen: 'specialties', specialty: 'analyst', specialtyEdit: true };
    navPush(s);
    expect(pushStateMock.mock.calls[0][2]).toBe('#/specialties/analyst/edit');
  });

  it('specialtyEdit без роли не даёт хвоста /edit — правится всегда конкретная роль', () => {
    const s: NavSnapshot = { screen: 'specialties', specialty: null, specialtyEdit: true };
    navPush(s);
    expect(pushStateMock.mock.calls[0][2]).toBe('#/specialties');
  });

  it('navPush({ persona: id }) → URL #/personas/{id}', () => {
    const s: NavSnapshot = { screen: 'personas', persona: 'abc-123', project: minimalProject };
    navPush(s);
    expect(pushStateMock.mock.calls[0][2]).toBe('#/personas/abc-123');
  });

  it('кодирование: personaId с зарезервированными символами → URL-кодируется', () => {
    const s: NavSnapshot = {
      screen: 'personas',
      persona: 'id with spaces',
      project: minimalProject,
    };
    navPush(s);
    expect(pushStateMock.mock.calls[0][2]).toBe('#/personas/id%20with%20spaces');
  });
});

// Страница фичи (#/project/{id}/feature/{fid}):
//   • parseHash ВСЕГДА сохраняет featureId (без гейта по флагу): разбор идёт при загрузке
//     модуля, когда флаги ещё не пришли из /me, и гейт здесь терял бы сегмент (M1);
//   • toHash пишет сегмент, пока не «загружено и выключено»: до прихода флагов адрес не
//     схлопывают, а к проекту деградируют только когда флаг пришёл и выключен (dark launch).
// toHash приватна — сборку проверяем через navPush (тот же приём, что в блоке «navPush —
// сборка URL» выше), а parseHash — напрямую (чистая функция).
describe('nav: страница фичи (#/project/{id}/feature/{fid})', () => {
  let pushStateMock: ReturnType<typeof vi.fn>;
  let originalWindow: unknown;

  beforeEach(() => {
    pushStateMock = vi.fn();
    originalWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      history: { pushState: pushStateMock, replaceState: vi.fn() },
      dispatchEvent: vi.fn(),
    };
  });

  afterEach(() => {
    (globalThis as { window?: unknown }).window = originalWindow;
    flagsTest.reset();
    vi.restoreAllMocks();
  });

  it('round-trip: снимок { project, feature } → адрес → parseHash → featureId (флаг включён)', () => {
    navPush({ screen: 'project', project: minimalProject, feature: 'f1' });
    const url = pushStateMock.mock.calls[0][2];
    expect(url).toBe('#/project/p1/feature/f1');
    expect(parseHash(url)).toEqual({ screen: 'project', projectId: 'p1', featureId: 'f1' });
  });

  it('parseHash: #/project/{id}/feature/{fid} → featureId (флаг включён)', () => {
    expect(parseHash('#/project/p1/feature/f1')).toEqual({ screen: 'project', projectId: 'p1', featureId: 'f1' });
  });

  // Пока флаги не загружены (до ответа /me) toHash НЕ схлопывает адрес: сегмент feature
  // остаётся, чтобы диплинк не потерял его до того, как станет известно состояние флага.
  it('флаги не загружены: toHash (navPush) НЕ схлопывает адрес (feature остаётся)', () => {
    flagsTest.reset(); // _loaded = false
    navPush({ screen: 'project', project: minimalProject, feature: 'f1' });
    expect(pushStateMock.mock.calls[0][2]).toBe('#/project/p1/feature/f1');
  });

  it('featureId URL-декодируется (сборка и разбор)', () => {
    navPush({ screen: 'project', project: minimalProject, feature: 'id with space' });
    const url = pushStateMock.mock.calls[0][2];
    expect(url).toBe('#/project/p1/feature/id%20with%20space');
    expect(parseHash(url)?.featureId).toBe('id with space');
  });
});

// Х8д (вердикт R-Х8 п.2): маршрут #/modules — вход на экран «Модули» (группа
// «Рабочее место» в «Ещё»). Без него ModulesList оставался мёртвым кодом:
// строка в «Ещё» вела бы в раздел, которого нет в навигации.
describe('nav: раздел «Модули» (#/modules)', () => {
  let pushStateMock: ReturnType<typeof vi.fn>;
  let originalWindow: unknown;

  beforeEach(() => {
    pushStateMock = vi.fn();
    originalWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      history: { pushState: pushStateMock, replaceState: vi.fn() },
      dispatchEvent: vi.fn(),
    };
  });

  afterEach(() => {
    (globalThis as { window?: unknown }).window = originalWindow;
    vi.restoreAllMocks();
  });

  it('parseHash: #/modules → screen=modules', () => {
    expect(parseHash('#/modules')).toEqual({ screen: 'modules' });
  });

  it('navPush({ screen: modules }) → URL #/modules', () => {
    navPush({ screen: 'modules' });
    expect(pushStateMock.mock.calls[0][2]).toBe('#/modules');
  });

  it('snapshotFromHash: #/modules → снимок { screen: modules }', () => {
    expect(snapshotFromHash('#/modules')).toEqual({ screen: 'modules' });
  });
});

// Z-1д-2 (блокер 62414a8f, доработка 85cd6e349): после перезагрузки страницы
// реальный «назад» снова читается как «назад». Трасса блокера: history.state
// переживает reload, а состояние модуля nav.ts — нет (navSeq=0, navPos=null);
// маунт-эффект WorkspacePage сеет navPos СТАРОЙ записью (navIdx=k), сид-эффект
// App (navPush уровня проекта, App.tsx:735) штампует ++navSeq=1 поверх записей
// A(j), B(k) с прежними индексами — реальный «назад» на B(k) давал
// navDirection 'forward' (k>1), и подъём шторки в WorkspacePage блокировался.
// Проба имитирует перезагрузку СВЕЖИМ импортом модуля (vi.resetModules):
// состояние модуля сброшено, история при этом восстановлена.
// Мутация «не согласовывать счётчик при старте» (navSeq=0 вместо
// Math.max(saved, curIdx) в syncNavFromHistory) краснит оба кейса: сид-штамп
// уходит на 1 и оказывается не больше старых индексов.
describe('nav: Z-1д-2 — обход истории после перезагрузки страницы', () => {
  let sstore: Map<string, string>;
  let originalWindow: unknown;

  beforeEach(() => {
    sstore = new Map();
    const storageMock = {
      getItem: (k: string) => sstore.get(k) ?? null,
      setItem: (k: string, v: string) => { sstore.set(k, String(v)); },
      removeItem: (k: string) => { sstore.delete(k); },
    } as Storage;
    originalWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      history: {
        state: null,
        // Записанная история как у живой: push/replace меняют history.state
        pushState: vi.fn((st: unknown) => { (globalThis as any).window.history.state = st; }),
        replaceState: vi.fn((st: unknown) => { (globalThis as any).window.history.state = st; }),
      },
      sessionStorage: storageMock,
      dispatchEvent: vi.fn(),
    };
  });

  afterEach(() => {
    (globalThis as { window?: unknown }).window = originalWindow;
    vi.restoreAllMocks();
  });

  const win = () => (globalThis as any).window;

  // Имитация перезагрузки: состояние модуля сброшено — свежий импорт с нуля
  async function freshNavModule() {
    vi.resetModules();
    return await import('../nav');
  }

  // Проба блокера: текущая запись после F5 — B с индексом 8 (история пережила
  // перезагрузку). Реальный «назад» на B(8) обязан дать 'back', а не ложное
  // 'forward'/'same' — на 'back' WorkspacePage поднимает шторку панелей
  it('после «перезагрузки» реальный «назад» на запись со старым индексом даёт «назад»', async () => {
    const b: NavSnapshot = { screen: 'project', project: minimalProject, navIdx: 8 };
    win().history.state = b;
    const nav = await freshNavModule();
    // Маунт-эффект WorkspacePage: позиция привязывается к текущей записи
    nav.noteNavPop(nav.getNav());
    // Сид-эффект App: запись уровня проекта поверх
    nav.navPush({ screen: 'project', project: minimalProject });
    // Новая запись обязана получить индекс больше ВСЕХ прежних в стеке
    const stamped = win().history.state as NavSnapshot;
    expect(stamped.navIdx, 'сид-запись получила индекс не больше старого').toBeGreaterThan(8);
    // Реальный «назад» на B(8): направление — 'back'
    expect(nav.navDirection(b)).toBe('back');
  });

  // Счётчик персистится в sessionStorage (reload её переживает): при восстановленной
  // позиции ниже сохранённого (пользователь «назад», потом F5) новая запись всё равно
  // больше всех индексов стека, а направления относительно восстановленной позиции
  // честные — «вперёд» на запись из стека вперёд и «назад» на запись под ней
  it('сохранённый счётчик переживает перезагрузку: новая запись больше всех индексов в стеке', async () => {
    // Загрузка 1: три записи (индексы 1, 2, 3), счётчик дошёл до 3 и персистится
    win().history.state = null;
    let nav = await freshNavModule();
    nav.navPush({ screen: 'home' });
    nav.navPush({ screen: 'projects' });
    nav.navPush({ screen: 'chats' });
    expect((win().history.state as NavSnapshot).navIdx).toBe(3);
    // Пользователь «назад» на запись 2 и перезагрузился на ней: история вернула
    // позицию 2, в стеке ВПЕРЁД осталась запись 3. sessionStorage — та же сессия
    win().history.state = { screen: 'chats', navIdx: 2 };
    nav = await freshNavModule();
    nav.noteNavPop(nav.getNav());
    // Направления относительно восстановленной позиции 2 — до новой записи
    expect(nav.navDirection({ screen: 'chats', navIdx: 3 })).toBe('forward');
    expect(nav.navDirection({ screen: 'home', navIdx: 1 })).toBe('back');
    // Новая запись: индекс больше сохранённого 3 (и тем более текущей позиции 2)
    nav.navPush({ screen: 'notes' });
    const stamped = win().history.state as NavSnapshot;
    expect(stamped.navIdx, 'индекс не больше сохранённого счётчика (3)').toBeGreaterThan(3);
  });
});
