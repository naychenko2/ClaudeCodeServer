// Х9 (фича b1bbcf43, stepRef Х9): мобильная шторка меню аватара и админские
// экраны (screens-hub.md «menu», «power», «remote»).
// Гейты: пункты «Питание компьютера» и «Пульт управления» видны ТОЛЬКО админу
// при включённом замке сервера — и в шторке (gateAdminMenu), и на прямом
// маршруте экрана (экран сам отказывает через canOpenAdminScreen).
// Гонка: двойной тап «Запустить» — один запрос (блокировка inFlight в
// RemoteCommandsModal).
// Окружение — node + linkedom, как в ProjectActionsSheet.test.tsx: клики —
// el.click(), поиск — по документу (порталы шторки живут в doc.body).
import { describe, expect, it, vi, afterEach } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import type { RemoteCommandAction } from '../../../lib/api';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(win, {
  matchMedia: () => ({
    matches: false, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
  }),
});
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('KeyboardEvent', win.KeyboardEvent);
vi.stubGlobal('CustomEvent', win.CustomEvent);
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Ветка меню аватара и экранов (useIsMobile): по умолчанию мобильная,
// десктопный кейс click-outside выключает флаг на время себя
const mobileFlag = vi.hoisted(() => ({ value: true }));
vi.mock('../../../lib/breakpoints', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/breakpoints')>();
  return { ...orig, useIsMobile: () => mobileFlag.value };
});
vi.mock('../../../lib/toast', () => ({ showToast: vi.fn() }));
vi.mock('../../../lib/voiceInput', () => ({
  isMicKeyboardFallback: () => false, clearMicKeyboardFallback: vi.fn(),
}));
vi.mock('../../../lib/uiInspector', () => ({
  useUiInspector: () => false, toggleUiInspector: vi.fn(),
}));
vi.mock('../../../lib/buildInfo', () => ({ buildStamp: () => 'тест' }));
vi.mock('../../../hooks/useConnectionDisplayState', () => ({
  useConnectionDisplayState: () => 'online',
}));
// Частичный мок:useThemeMode/setThemeMode подменены, остальные экспорты
// (getEffectiveTheme и прочие) — настоящие: их зовут контролы из графа импорта
vi.mock('../../../lib/themeMode', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/themeMode')>();
  return { ...orig, useThemeMode: () => 'system' as const, setThemeMode: vi.fn() };
});
vi.mock('../../../components/ConnectionStatus', () => ({ ConnectionStatus: () => null }));

const apiPowerStatus = vi.hoisted(() => vi.fn());
const apiPowerSchedule = vi.hoisted(() => vi.fn());
const apiRemoteStatus = vi.hoisted(() => vi.fn());
const apiRemoteRefresh = vi.hoisted(() => vi.fn());
const apiRemoteStart = vi.hoisted(() => vi.fn());
const apiRemoteStop = vi.hoisted(() => vi.fn());
const apiRemoteOutput = vi.hoisted(() => vi.fn());
vi.mock('../../../lib/api', () => ({
  api: {
    power: { status: apiPowerStatus, schedule: apiPowerSchedule, cancel: vi.fn() },
    remoteCommands: {
      status: apiRemoteStatus, refresh: apiRemoteRefresh,
      start: apiRemoteStart, stop: apiRemoteStop, output: apiRemoteOutput,
    },
  },
}));

const { AvatarMenu } = await import('../AvatarMenu');
const { gateAdminMenu, gateAvatarMenu } = await import('../../../components/avatarMenuGates');
const { PowerModal } = await import('../../../components/PowerModal');
const { RemoteCommandsModal } = await import('../../../components/RemoteCommandsModal');

const roots: { unmount: () => void }[] = [];

async function render(el: ReturnType<typeof createElement>) {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  await act(async () => { root.render(el); });
  roots.push({ unmount: () => root.unmount() });
  return host;
}

// Подписи строк открытой шторки меню аватара (role=menuitem).
// Замки по умолчанию включены; кейсы про замок передают свои значения.
async function openAvatarSheet(
  props: Record<string, unknown>,
  locks: { powerEnabled?: boolean; remoteEnabled?: boolean } = {},
): Promise<string[]> {
  const gated = gateAdminMenu(gateAvatarMenu(props, () => true), {
    isAdmin: props.isAdmin as boolean,
    powerEnabled: locks.powerEnabled ?? true,
    remoteEnabled: locks.remoteEnabled ?? true,
  });
  await render(createElement(AvatarMenu, gated));
  const trigger = doc.querySelector('[role="button"][aria-label^="Меню пользователя"]') as HTMLElement;
  expect(trigger, 'триггер меню аватара не найден').toBeTruthy();
  await act(async () => { trigger.click(); });
  return Array.from(doc.querySelectorAll('[role="menuitem"]'))
    .map(r => r.textContent?.trim() ?? '');
}

const menuProps = (isAdmin: boolean): Record<string, unknown> => ({
  username: 'ан',
  displayName: 'Андрей',
  isAdmin,
  serverUrl: 'https://home.local',
  onLogout: vi.fn(),
  onShowChangePassword: vi.fn(),
  onShowFeatureFlags: vi.fn(),
  onShowUserManagement: vi.fn(),
  onShowSettings: vi.fn(),
  onShowModelsSpend: vi.fn(),
  onShowHistory: vi.fn(),
  onShowPower: vi.fn(),
  onShowRemoteCommands: vi.fn(),
});

const ACTION: RemoteCommandAction = {
  key: 'tunnel',
  title: 'Туннель VS Code',
  mode: 'oneshot',
  state: 'stopped',
  busy: false,
  checkedAt: null,
  lastExitCode: null,
  url: null,
};

afterEach(() => {
  mobileFlag.value = true;
  for (const r of roots.splice(0)) {
    try { r.unmount(); } catch { /* размонтирование не должно ронять кейс */ }
  }
  doc.getElementById('root')!.innerHTML = '';
  vi.clearAllMocks();
});

describe('AvatarMenuMobile: гейты пунктов шторки (c1)', () => {
  it('у не-админа пунктов «Питание» и «Пульт» нет в шторке, «Выйти» — последний', async () => {
    const labels = await openAvatarSheet(menuProps(false));
    expect(labels).not.toContain('Питание компьютера');
    expect(labels).not.toContain('Пульт управления');
    // Остальные пункты на месте, порядок: «Выйти» последним
    expect(labels).toContain('Настройки');
    expect(labels).toContain('Поставщики моделей');
    expect(labels).toContain('Что нового');
    expect(labels[labels.length - 1]).toBe('Выйти');
  });

  it('у админа при включённом замке пункты видны', async () => {
    const labels = await openAvatarSheet(menuProps(true));
    expect(labels).toContain('Питание компьютера');
    expect(labels).toContain('Пульт управления');
    expect(labels[labels.length - 1]).toBe('Выйти');
  });

  // Инвариант «виден ТОЛЬКО админ ПРИ ВКЛЮЧЁННОМ замке»: выключенный серверный
  // рубильник гасит свой пункт даже у админа — проверка замка не подменяется
  // проверкой роли (мутация «снять !ctx.powerEnabled» обязана краснить этот кейс)
  it('у админа при выключенном замке «Питание» и «Пульт» в шторке нет', async () => {
    const labels = await openAvatarSheet(menuProps(true), { powerEnabled: false, remoteEnabled: false });
    expect(labels).not.toContain('Питание компьютера');
    expect(labels).not.toContain('Пульт управления');
    // Остальные пункты не пострадали
    expect(labels).toContain('Настройки');
    expect(labels[labels.length - 1]).toBe('Выйти');
  });

  it('замки гасятся поодиночке: выключен только замок питания', async () => {
    const labels = await openAvatarSheet(menuProps(true), { powerEnabled: false });
    expect(labels).not.toContain('Питание компьютера');
    expect(labels).toContain('Пульт управления');
  });
});

describe('AvatarMenuMobile: прямой маршрут экрана (c1)', () => {
  // Дефолтные ответы статусов: без гейта экран дошёл бы до запроса и нарисовал
  // бы форму — красное утверждение ниже поймал бы именно это, а не падение на мок-undefined
  it('не-админу экран питания отказывает, статус не дёргается', async () => {
    apiPowerStatus.mockResolvedValue({ enabled: true, available: true, delaySeconds: 60, pending: null });
    await render(createElement(PowerModal, { isAdmin: false, serverLock: 'on', onClose: vi.fn() }));
    expect(doc.body.textContent).toContain('Экран недоступен');
    expect(apiPowerStatus, 'отказанный доступ дёрнул статус').not.toHaveBeenCalled();
  });

  it('не-админу экран пульта отказывает, статус не дёргается', async () => {
    apiRemoteStatus.mockResolvedValue({ enabled: true, actions: [] });
    await render(createElement(RemoteCommandsModal, { isAdmin: false, serverLock: 'on', onClose: vi.fn() }));
    expect(doc.body.textContent).toContain('Экран недоступен');
    expect(apiRemoteStatus, 'отказанный доступ дёрнул статус').not.toHaveBeenCalled();
  });

  // Прямой маршрут в обход меню: админ при выключенном серверном рубильнике
  // экрана не получает — тот же замок, что гасит пункт меню (gateAdminMenu)
  it('админу при выключенном рубильнике экран питания называет причину, статус не дёргается', async () => {
    apiPowerStatus.mockResolvedValue({ enabled: true, available: true, delaySeconds: 60, pending: null });
    await render(createElement(PowerModal, { isAdmin: true, serverLock: 'disabled', onClose: vi.fn() }));
    expect(doc.body.textContent).toContain('выключено на сервере (PowerControl:Enabled)');
    expect(apiPowerStatus, 'отказанный доступ дёрнул статус').not.toHaveBeenCalled();
  });

  // Третья причина (хвост R-Хв): не-Windows — это НЕ «выключено на сервере»,
  // формулировка обязана называть машину
  it('админу на не-Windows экран питания говорит про недоступность на машине', async () => {
    apiPowerStatus.mockResolvedValue({ enabled: true, available: true, delaySeconds: 60, pending: null });
    await render(createElement(PowerModal, { isAdmin: true, serverLock: 'unavailable', onClose: vi.fn() }));
    expect(doc.body.textContent).toContain('недоступно на этой машине');
    expect(doc.body.textContent).not.toContain('выключено на сервере');
    expect(apiPowerStatus, 'отказанный доступ дёрнул статус').not.toHaveBeenCalled();
  });

  it('админу при выключенном рубильнике экран пульта называет причину, статус не дёргается', async () => {
    apiRemoteStatus.mockResolvedValue({ enabled: true, actions: [] });
    await render(createElement(RemoteCommandsModal, { isAdmin: true, serverLock: 'disabled', onClose: vi.fn() }));
    expect(doc.body.textContent).toContain('выключен на сервере (RemoteCommands)');
    expect(apiRemoteStatus, 'отказанный доступ дёрнул статус').not.toHaveBeenCalled();
  });

  // Третья причина пульта: в конфиге нет ни одной команды — не «выключено»
  it('админу при пустом списке экран пульта говорит про пустой список команд', async () => {
    apiRemoteStatus.mockResolvedValue({ enabled: true, actions: [] });
    await render(createElement(RemoteCommandsModal, { isAdmin: true, serverLock: 'empty', onClose: vi.fn() }));
    expect(doc.body.textContent).toContain('список команд пуст');
    expect(doc.body.textContent).not.toContain('выключено на сервере');
    expect(apiRemoteStatus, 'отказанный доступ дёрнул статус').not.toHaveBeenCalled();
  });
});

describe('AvatarMenuMobile: поток тапа по строке шторки (М-2)', () => {
  // Дефект М-2: document-mousedown (click-outside десктопного выпадающего меню)
  // считал тап по строке шторки «внешним» — шторка монтируется порталом в body
  // (MobileSheet), т.е. вне ref.current триггера. На mousedown шторка
  // размонтировалась раньше mouseup, click по строке не доходил до onClick —
  // экран (питание/пульт) не открывался. Тап ниже воспроизводит последовательность
  // браузера: mousedown → mouseup → click.
  it('тап по строке «Питание компьютера» зовёт onShowPower', async () => {
    const onShowPower = vi.fn();
    await render(createElement(AvatarMenu, { ...menuProps(true), onShowPower }));
    const trigger = doc.querySelector('[role="button"][aria-label^="Меню пользователя"]') as HTMLElement;
    await act(async () => { trigger.click(); });
    const row = Array.from(doc.querySelectorAll('[role="menuitem"]'))
      .find(r => r.textContent?.includes('Питание компьютера')) as HTMLElement;
    expect(row, 'строка «Питание компьютера» не найдена').toBeTruthy();
    // mousedown: шторка не обязана закрываться от «внешнего» клика — она модальна
    await act(async () => { row.dispatchEvent(new Event('mousedown', { bubbles: true })); });
    expect(doc.body.contains(row), 'шторка размонтирована на mousedown — дефект М-2').toBeTruthy();
    await act(async () => {
      row.dispatchEvent(new Event('mouseup', { bubbles: true }));
      row.dispatchEvent(new Event('click', { bubbles: true }));
    });
    expect(onShowPower, 'onShowPower не вызван — дефект М-2').toHaveBeenCalledTimes(1);
  });

  it('тап по строке «Пульт управления» зовёт onShowRemoteCommands', async () => {
    const onShowRemoteCommands = vi.fn();
    await render(createElement(AvatarMenu, { ...menuProps(true), onShowRemoteCommands }));
    const trigger = doc.querySelector('[role="button"][aria-label^="Меню пользователя"]') as HTMLElement;
    await act(async () => { trigger.click(); });
    const row = Array.from(doc.querySelectorAll('[role="menuitem"]'))
      .find(r => r.textContent?.includes('Пульт управления')) as HTMLElement;
    expect(row, 'строка «Пульт управления» не найдена').toBeTruthy();
    await act(async () => { row.dispatchEvent(new Event('mousedown', { bubbles: true })); });
    expect(doc.body.contains(row), 'шторка размонтирована на mousedown — дефект М-2').toBeTruthy();
    await act(async () => {
      row.dispatchEvent(new Event('mouseup', { bubbles: true }));
      row.dispatchEvent(new Event('click', { bubbles: true }));
    });
    expect(onShowRemoteCommands, 'onShowRemoteCommands не вызван — дефект М-2').toHaveBeenCalledTimes(1);
  });
});

// Дефект 18144000: пункт «Гигиена диска» был потерян из мобильной шторки при
// мобильном редизайне (проп onShowHygiene шёл только в десктопную ветку).
// Гейт админки — на стороне HubHeader (колбэк передаётся только админу), поэтому
// шторка обязана рендерить пункт по факту наличия колбэка.
describe('AvatarMenuMobile: пункт «Гигиена диска» в шторке (дефект 18144000)', () => {
  it('у админа пункт виден после «Пульта управления», тап зовёт onShowHygiene', async () => {
    const onShowHygiene = vi.fn();
    await render(createElement(AvatarMenu, { ...menuProps(true), onShowHygiene }));
    const trigger = doc.querySelector('[role="button"][aria-label^="Меню пользователя"]') as HTMLElement;
    await act(async () => { trigger.click(); });
    const rows = Array.from(doc.querySelectorAll('[role="menuitem"]'));
    const labels = rows.map(r => r.textContent?.trim() ?? '');
    expect(labels, 'строка «Гигиена диска» не найдена').toContain('Гигиена диска');
    // Место — как на десктопе: сразу после «Пульта управления»
    expect(labels.indexOf('Гигиена диска')).toBe(labels.indexOf('Пульт управления') + 1);
    // Тап — последовательность браузера (как в кейсах М-2): шторка не должна
    // размонтироваться на mousedown, click обязан дойти до onClick
    const row = rows.find(r => r.textContent?.includes('Гигиена диска')) as HTMLElement;
    await act(async () => { row.dispatchEvent(new Event('mousedown', { bubbles: true })); });
    expect(doc.body.contains(row), 'шторка размонтирована на mousedown').toBeTruthy();
    await act(async () => {
      row.dispatchEvent(new Event('mouseup', { bubbles: true }));
      row.dispatchEvent(new Event('click', { bubbles: true }));
    });
    expect(onShowHygiene, 'onShowHygiene не вызван тапом по строке').toHaveBeenCalledTimes(1);
  });

  it('без колбэка (не-админ, как у HubHeader) пункта в шторке нет', async () => {
    // menuProps не содержит onShowHygiene — ровно так HubHeader передаёт пропы
    // не-админу: колбэк undefined, пункт прячется
    const labels = await openAvatarSheet(menuProps(false));
    expect(labels).not.toContain('Гигиена диска');
    expect(labels[labels.length - 1]).toBe('Выйти');
  });
});

// Р-9: «Специальности» и «Аналитика токенов» убраны из мобильной шторки —
// по screens-hub.md «Меню профиля» они живут в «Ещё» («Расход» строкой,
// «Специальности» сегментом экрана «Персоны»). Десктопное меню не меняется.
describe('AvatarMenuMobile: «Специальности» и «Аналитика токенов» вне шторки (Р-9)', () => {
  it('шторка не показывает пункты, даже когда колбэки переданы', async () => {
    // Колбэки передаём намеренно: раньше пункт рендерился по факту колбэка,
    // так что отсутствие строк доказывается только при живых колбэках
    const labels = await openAvatarSheet({
      ...menuProps(true),
      onOpenKnowledge: vi.fn(),
      onOpenSpecialties: vi.fn(),
      onOpenSpend: vi.fn(),
    });
    expect(labels).not.toContain('Специальности');
    expect(labels).not.toContain('Аналитика токенов');
    // Соседний пункт «Знания» (тот же блок, что был до удалённых строк) на месте
    expect(labels).toContain('Знания');
    expect(labels[labels.length - 1]).toBe('Выйти');
  });

  it('десктопное меню оба пункта сохранило', async () => {
    mobileFlag.value = false;
    await render(createElement(AvatarMenu, {
      ...menuProps(true),
      onOpenSpecialties: vi.fn(),
      onOpenSpend: vi.fn(),
    }));
    const trigger = doc.querySelector('[role="button"][aria-label^="Меню пользователя"]') as HTMLElement;
    await act(async () => { trigger.click(); });
    expect(doc.body.textContent, 'десктоп: «Специальности» на месте').toContain('Специальности');
    expect(doc.body.textContent, 'десктоп: «Аналитика токенов» на месте').toContain('Аналитика токенов');
  });
});

describe('AvatarMenuMobile: десктопный click-outside не пострадал (М-2, c4)', () => {
  // Фикс М-2 отключил document-mousedown только на мобильной ветке. Десктопный
  // дропдаун живёт внутри ref.current, и клик вне его обязан закрывать меню —
  // этот кейс сторожит, что десктопная ветка осталась прежней.
  it('десктоп: клик вне выпадающего меню закрывает его', async () => {
    mobileFlag.value = false;
    await render(createElement(AvatarMenu, menuProps(true)));
    const trigger = doc.querySelector('[role="button"][aria-label^="Меню пользователя"]') as HTMLElement;
    await act(async () => { trigger.click(); });
    expect(doc.body.textContent, 'выпадающее меню открылось').toContain('Выйти');
    await act(async () => { doc.body.dispatchEvent(new Event('mousedown', { bubbles: true })); });
    expect(doc.body.textContent, 'клик вне меню закрыл дропдаун').not.toContain('Выйти');
  });
});

// ДР-1 (аудит 87845a16, К1): объяснение к role="menu" стояло в детях JSX обычными
// `//`-комментариями — React рисовал их текстом в шторке. Теперь это JSX-комментарий
// {…}. Мутация «вернуть //-строки внутрь MobileSheet» краснит этот кейс.
describe('AvatarMenuMobile: служебный комментарий не рисуется в шторке', () => {
  it('текст шторки не содержит «role="menu":»', async () => {
    await openAvatarSheet(menuProps(true));
    const menu = doc.querySelector('[role="menu"]');
    expect(menu, 'контейнер шторки с role=menu не найден').toBeTruthy();
    expect(menu!.textContent ?? '').not.toContain('role="menu":');
    expect(doc.body.textContent ?? '').not.toContain('role="menu":');
  });
});

describe('AvatarMenuMobile: гонки пульта (c2)', () => {
  it('двойной тап Запустить — один вызов', async () => {
    // Запрос в полёте: промис не резолвится до конца кейса; итог — как у сервера
    let releaseStart: () => void = () => {};
    apiRemoteStart.mockImplementation(() => new Promise(res => {
      releaseStart = () => res({ ok: true, state: 'running', detail: null });
    }));
    apiRemoteStatus.mockResolvedValue({ enabled: true, actions: [ACTION] });
    apiRemoteRefresh.mockResolvedValue({ ok: true, state: 'stopped', detail: null });
    await render(createElement(RemoteCommandsModal, { isAdmin: true, serverLock: 'on', onClose: vi.fn() }));
    const btn = doc.querySelector('[aria-label^="Запустить"]') as HTMLElement;
    expect(btn, 'цель «Запустить» не найдена').toBeTruthy();
    // Два тапа подряд — запрос один
    await act(async () => { btn.click(); btn.click(); });
    expect(apiRemoteStart, 'двойной тап дал два запроса').toHaveBeenCalledTimes(1);
    expect(apiRemoteStart).toHaveBeenCalledWith('tunnel');
    await act(async () => { releaseStart(); });
  });
});
