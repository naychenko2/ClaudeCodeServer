// Ф4 (фича b1bbcf43, stepRef Ф4): правило «один тост на мобиле» и таймер ухода со
// сверкой id (primitives.md «Тост»). Мутация «закрывать без сверки id» обязана
// краснеть в кейсе «таймер старого не гасит новый».
// Окружение — node + linkedom, как в мобильных тестах Ф1/Ф2 (MobileSheet.test.tsx):
// размеры и role читаются по DOM, клики — el.click() внутри act.
import { describe, expect, it, vi, afterEach } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { setFabObstacle, fabObstacleTestHooks } from './ai/fabObstacle';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
// Мобильная раскладка: matchMedia отвечает matches=true на любой запрос — и useIsMobile,
// и свежий isMobileViewport() внутри pushToast видят телефон
Object.assign(win, {
  matchMedia: () => ({
    matches: true, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
  }),
});
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('CustomEvent', win.CustomEvent);
vi.stubGlobal('KeyboardEvent', win.KeyboardEvent);
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// SignalR-соединения нет: сообщения кейсы эмитят в сохранённый обработчик подписки, а
// закреплённые при входе не грузятся (loadUnreadSticky ниже отдаёт пустой список).
// NotificationAvatar тянет AgentSelector и стор персон — заменяем заглушкой.
const signalrEmit = vi.hoisted(() => ({ handler: null as ((m: unknown) => void) | null }));
vi.mock('./signalr', () => ({
  joinUser: () => Promise.resolve(),
  onMessage: (cb: (m: unknown) => void) => { signalrEmit.handler = cb; return () => {}; },
  onReconnected: () => () => {},
}));
vi.mock('./notifications', () => ({
  loadUnreadCount: () => Promise.resolve(0),
  loadUnreadSticky: () => Promise.resolve([]),
  markRead: () => Promise.resolve(),
}));
vi.mock('./offline', () => ({ readStoredUserId: () => null }));
vi.mock('../features/notifications/NotificationAvatar', () => ({
  NotificationAvatar: () => null,
  hasPersona: (t: { personaId?: string }) => !!t.personaId,
  notifPersonaLabel: () => '',
}));

const { NotificationToasts } = await import('../components/NotificationToasts');
const { showToast } = await import('./toast');
const { MobileSheet } = await import('../components/ui/MobileSheet');
const { Z } = await import('./design');

// Мобильная строка тоста несёт data-testid="toast" (тот же ключ, что у десктопной карточки)
const toastEls = () => Array.from(doc.querySelectorAll('[data-testid="toast"]')) as HTMLElement[];

const roots: { unmount: () => void }[] = [];

async function renderToasts() {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  await act(async () => {
    root.render(createElement(NotificationToasts, { onNavigate: () => {} }));
  });
  roots.push({ unmount: () => root.unmount() });
}

afterEach(() => {
  vi.useRealTimers();
  for (const r of roots.splice(0)) {
    try { r.unmount(); } catch { /* размонтирование не должно ронять кейс */ }
  }
  // Реестр препятствий модульный и жив между тестами: ложные FAB/таббар кейса про
  // геометрию не должны протекать в следующие (их замер тоста дал бы чужой inset)
  fabObstacleTestHooks.reset();
});

describe('toast: правило «один на мобиле»', () => {
  it('после трёх showToast в DOM ровно 1 тост — виден последний (новый заменяет старый)', async () => {
    vi.useFakeTimers();
    await renderToasts();
    await act(async () => {
      showToast('Первый', 'тело 1');
      showToast('Второй', 'тело 2');
      showToast('Третий', 'тело 3');
    });
    const els = toastEls();
    expect(els.length, `в DOM ${els.length} тостов, должен быть один`).toBe(1);
    expect(els[0].textContent).toContain('Третий');
    // Мобильная строка, а не десктопная карточка: role=status и строка от 48
    expect(els[0].getAttribute('role')).toBe('status');
    expect(els[0].getAttribute('style') ?? '').toContain('min-height:48px');
  });

  // Ревью f30bc720: ошибка на мобиле жила бессрочно, и её плашка с контролами стояла
  // поверх футера полноэкранной шторки навсегда. Теперь она живёт 8 с (как на десктопе),
  // крестик снимает раньше. Мутация «вернуть null для error» → второй кейс краснеет.
  it('ошибка на мобиле живёт дольше строки (8 с), но гаснет сама — не бессрочно', async () => {
    vi.useFakeTimers();
    await renderToasts();
    await act(async () => { showToast('Отказ', 'сеть отвалилась', 'error'); });
    expect(toastEls().length).toBe(1);
    // Ошибка — role=alert (озвучка скринридером без ожидания)
    expect(toastEls()[0].getAttribute('role')).toBe('alert');
    await act(async () => { vi.advanceTimersByTime(5000); });
    // 5 из 8 с прошли — ошибка ещё видна: успеть прочитать
    expect(toastEls().length, 'ошибка ушла раньше 8 с').toBe(1);
    await act(async () => { vi.advanceTimersByTime(3000); });
    expect(toastEls().length, 'ошибка не должна висеть бессрочно').toBe(0);
  });

  it('крестик 40 снимает ошибку раньше срока', async () => {
    vi.useFakeTimers();
    await renderToasts();
    await act(async () => { showToast('Отказ', 'сеть отвалилась', 'error'); });
    expect(toastEls().length).toBe(1);
    const x = toastEls()[0].querySelector('button[aria-label="Скрыть уведомление"]')!;
    expect(x.getAttribute('style') ?? '').toContain('width:40px');
    await act(async () => { x.click(); });
    expect(toastEls().length).toBe(0);
  });

  // Продуктовое решение Андрея (хвост 8be04edb): тост виден поверх полноэкранной
  // модалки. Мобильная строка стояла на Z.dropdown - 2 = 48 и уходила под шторку
  // (Z.modal) на все 4 с. К6 же требовал обратного (тост под шторкой) — тогда
  // закреплённое висело поверх бессрочно; теперь sticky уходит через 4 с
  // (autoDismissMs), а ошибка — через 8 с, и основание K6 снято. Мутация «вернуть
  // прежний слой» → красный.
  it('слой мобильной строки выше модалок (Z.modal) — ступень Z.toast', async () => {
    await renderToasts();
    await act(async () => { showToast('Слой', 'выше шторки'); });
    const style = toastEls()[0].getAttribute('style') ?? '';
    const z = Number(/z-index:(\d+)/.exec(style)?.[1] ?? NaN);
    expect(z, `z-index тоста ${z}`).toBe(Z.toast);
    expect(z).toBeGreaterThan(Z.modal);      // шторки, в т.ч. панель рельса fillHeight
    expect(z).toBeGreaterThan(Z.modal + 1);  // поповеры модалок
  });

  // Инвариант карточки: при открытой полноэкранной шторке тост виден (слой выше)
  // и не перехватывает клики по шторке вне своей области — строка pointer-events:none,
  // кликабельны только её контролы. Мутации: вернуть 48 → падает сравнение слоёв;
  // убрать pointer-events:none / auto у крестика → падают проверки кликов.
  it('при открытой полноэкранной шторке тост выше её слоя и кликабелен только в своих контролах', async () => {
    const host = doc.createElement('div');
    doc.getElementById('root')!.appendChild(host);
    const sheetRoot = createRoot(host as unknown as HTMLElement);
    await act(async () => {
      sheetRoot.render(createElement(MobileSheet, { onClose: () => {}, fillHeight: true, title: 'Файлы', children: 'тело' }));
    });
    roots.push({ unmount: () => sheetRoot.unmount() });
    await renderToasts();
    await act(async () => { showToast('Файл сохранён', 'готово'); });

    const overlay = doc.querySelector('.cc-overlay') as HTMLElement;
    const overlayZ = Number(/z-index:(\d+)/.exec(overlay.getAttribute('style') ?? '')?.[1] ?? NaN);
    expect(overlayZ, 'шторка сидит на Z.modal').toBe(Z.modal);

    const t = toastEls()[0];
    const z = Number(/z-index:(\d+)/.exec(t.getAttribute('style') ?? '')?.[1] ?? NaN);
    expect(z, `z-index тоста ${z}, шторки ${overlayZ}`).toBeGreaterThan(overlayZ);

    // Тело не перехватывает клики по шторке (нажатие проходит сквозь тост)
    expect(t.getAttribute('style') ?? '').toContain('pointer-events:none');
    const x = t.querySelector('button[aria-label="Скрыть уведомление"]') as HTMLElement;
    expect(x.getAttribute('style') ?? '').toContain('pointer-events:auto');
    // Крестик действительно кликабелен: снимает тост
    await act(async () => { x.click(); });
    expect(toastEls().length, 'клик по крестику не снял тост').toBe(0);
  });

  // Проба доработки (ревью f30bc720): на телефоне открыта полноэкранная шторка
  // («Уведомления»/«Чем отвечает» — обе на MobileSheet), операция падает. Ошибка видна
  // поверх шторки (продуктовое решение: уведомление должно быть видно), но обязана уйти
  // по таймеру, а не висеть на футере бессрочно, перехватывая тапы контролами (✕ 40×40,
  // действие). Мутация «вернуть null для error на мобиле» → красный по финальной проверке.
  it('MobileSheet + error-тост: ошибка гаснет по таймеру, не блокируя футер шторки', async () => {
    vi.useFakeTimers();
    const host = doc.createElement('div');
    doc.getElementById('root')!.appendChild(host);
    const sheetRoot = createRoot(host as unknown as HTMLElement);
    await act(async () => {
      sheetRoot.render(createElement(MobileSheet, { onClose: () => {}, fillHeight: true, title: 'Уведомления', children: 'тело' }));
    });
    roots.push({ unmount: () => sheetRoot.unmount() });
    await renderToasts();
    await act(async () => { showToast('Не удалось', 'операция не прошла', 'error'); });
    expect(toastEls().length, 'ошибка не показалась поверх шторки').toBe(1);
    await act(async () => { vi.advanceTimersByTime(8000); });
    expect(toastEls().length, 'бессрочная ошибка висит на футере шторки — тапы перехвачены').toBe(0);
    // Ушла ошибка, а не шторка: человек продолжает работу в ней
    expect(doc.querySelector('.cc-overlay')).not.toBeNull();
  });

  // Дефект d5b40e33: строка тоста садилась на FAB «+ Новый чат» на хабе (тост y 723…771
  // поверх кнопки y 717…765) — bottomInset мерялся только по таббару/композеру, FAB в
  // реестре не публиковался. Теперь FAB уходит в слот 'fab', тост читает getToastObstacles()
  // (все слоты) и садится над самым высоким препятствием низа. Мутация: вернуть замер в
  // useBottomObstacleInset на getFabObstacles() (без 'fab') — inset станет от таббара, кейс
  // покраснеет.
  it('строка встаёт над FAB «+ Новый чат»: замер учитывает слот «fab»', async () => {
    Object.assign(win, { innerHeight: 800 });
    // Ложные препятствия низа: таббар (верх 768) и FAB (верх 700 — выше таббара).
    // Строка обязана сесть над FAB (inset от вершины 700), а не между FAB и таббаром.
    const mkNode = (tag: string, top: number, height: number) => {
      const el = doc.createElement(tag);
      (el as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect =
        () => ({ top, bottom: top + height, left: 0, right: 390, width: 390, height, x: 0, y: top });
      return el as unknown as HTMLElement;
    };
    setFabObstacle(mkNode('nav', 768, 56), 'main');
    setFabObstacle(mkNode('div', 700, 48), 'fab');

    await renderToasts();
    await act(async () => { showToast('Над FAB', 'строка выше кнопки'); });

    const style = toastEls()[0].getAttribute('style') ?? '';
    const m = /bottom:calc\(max\(([\d.]+)px/.exec(style);
    expect(m, `в стиле тоста нет bottom с max(): ${style}`).not.toBeNull();
    // inset = innerHeight (800) − верх FAB (700) = 100; от таббара было бы 800 − 768 = 32
    expect(Number(m![1])).toBe(100);
  });

  it('закреплённое (sticky) уведомление на мобиле уходит по таймеру, а не висит', async () => {
    vi.useFakeTimers();
    await renderToasts();
    expect(signalrEmit.handler, 'подписка на уведомления не поднялась').toBeTruthy();
    await act(async () => {
      signalrEmit.handler!({
        type: 'notification',
        title: 'Доступна новая версия claude CLI',
        body: 'На сервере 2.1.0, вышла 2.2.0: выполните claude update на сервере.',
        kind: 'claude',
        sticky: true,
        notificationId: 'n-cli',
      });
    });
    expect(toastEls().length, 'sticky-тост не показался').toBe(1);
    expect(toastEls()[0].textContent).toContain('Доступна новая версия claude CLI');
    await act(async () => { vi.advanceTimersByTime(4000); });
    expect(toastEls().length, 'закреплённый тост обязан уйти через 4 с (макет «Тост»)').toBe(0);
  });

  it('таймер старого не гасит новый (сверка id)', async () => {
    vi.useFakeTimers();
    await renderToasts();
    // t=0: старый тост, его таймер — на t=4000
    await act(async () => { showToast('Старый', 'a'); });
    expect(toastEls().length).toBe(1);
    await act(async () => { vi.advanceTimersByTime(1000); });
    // t=1000: новый заменяет старый (правило «один на экране»), его таймер — на t=5000
    await act(async () => { showToast('Новый', 'b'); });
    expect(toastEls().length).toBe(1);
    expect(toastEls()[0].textContent).toContain('Новый');
    // t=4000: срабатывает таймер СТАРОГО тоста. Старый снят правилом ещё на замене,
    // но таймер жив — без сверки id он снял бы последний тост в списке (мутация)
    await act(async () => { vi.advanceTimersByTime(3000); });
    expect(toastEls().length, 'таймер старого тоста не должен трогать новый').toBe(1);
    expect(toastEls()[0].textContent).toContain('Новый');
    // t=5000: собственный таймер нового — снимает его
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(toastEls().length).toBe(0);
  });
});