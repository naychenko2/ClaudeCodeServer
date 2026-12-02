import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  WINDOW_FIRST, WINDOW_STEP, initialHidden, effectiveHidden, localExpandHidden,
  serverPrependHidden, earlierControlVisible, compensateScrollTop,
  targetTopFor, removedAboveBoundary, documentTop, pickAnchorIndex, sentinelFireGate,
} from '../chatFeedWindow';
import { computeJumpHidden } from '../teamImplement';

// W3 A3: чистая арифметика DOM-окна (та же, что применяет ChatPanel; вынесена ради
// тестов — образец computeJumpHidden). DOM-окно начинается с 50 узлов, раскрывается
// шагами по 50, после серверного prepend раскрывается ровно на один шаг новой
// страницы. Компенсация скролла держит видимые до запроса карточки на месте:
// локальное раскрытие — по приросту высоты, серверный prepend — по цели позиции
// границы репера (targetTopFor; дефект ee46c84d: при пересборке ленты высоты
// карточек меняются, и ни дельта границы, ни общий прирост высоты не равны сдвигу
// свидетеля — держится позиция прямо).

describe('chatFeedWindow: DOM-окно (c4)', () => {
  it('WINDOW_FIRST=50, WINDOW_STEP=50 — прежние', () => {
    expect(WINDOW_FIRST).toBe(50);
    expect(WINDOW_STEP).toBe(50);
  });

  it('начальное окно: из длинной ленты видимы последние 50 узлов', () => {
    expect(initialHidden(120)).toBe(70); // видимых ровно WINDOW_FIRST
    expect(initialHidden(50)).toBe(0);
    expect(initialHidden(10)).toBe(0);
  });

  it('действующее окно: hiddenCount зрителя как есть; без него — по умолчанию; последний узел не скрывается', () => {
    expect(effectiveHidden(null, 120)).toBe(70);
    expect(effectiveHidden(20, 120)).toBe(20);
    expect(effectiveHidden(130, 120)).toBe(119); // за пределами — отсечка: хотя бы один виден
    expect(effectiveHidden(0, 5)).toBe(0);
  });

  it('локальное раскрытие — шагом; до конца загруженного окна — до нуля', () => {
    expect(localExpandHidden(70)).toBe(20);
    expect(localExpandHidden(20)).toBe(0);
    expect(localExpandHidden(0)).toBe(0);
  });
});

describe('chatFeedWindow: серверный prepend (A3, c1)', () => {
  it('после prepend окно открывается на один шаг новой страницы', () => {
    // До запроса видимо 100 узлов (окно раскрыто). Сервер добавил 100 записей → 200 узлов.
    // Видимыми остаются прежние 100 плюс WINDOW_STEP новых; остальное — локальный шаг
    expect(serverPrependHidden(200, 100)).toBe(50);
    // Пришло меньше шага — всё пришедшее видимо сразу
    expect(serverPrependHidden(130, 100)).toBe(0);
    // Ничего не пришло (пустой/неудачный ответ): окно прежнее
    expect(serverPrependHidden(100, 100)).toBe(0);
  });

  it('компенсация по высоте (локальное раскрытие, фолбэк): видимые до запроса карточки остаются на месте', () => {
    // Работает, пока высоты существующих узлов не меняются: те же узлы, те же метрики.
    // До запроса: scrollTop 800 при высоте 1200. Вставлен блок 600px → верх 800+600=1400:
    // тот же контент на том же месте (без скачка и CLS)
    expect(compensateScrollTop(800, 1200, 1800)).toBe(1400);
    // Пользователь был в самом верху (top=0): после компенсации новый блок выше вьюпорта
    expect(compensateScrollTop(0, 1200, 1800)).toBe(600);
    // Ничего не вставлено: верх не двигается
    expect(compensateScrollTop(800, 1200, 1200)).toBe(800);
  });
});

describe('chatFeedWindow: компенсация серверного prepend по реперу (дефект ee46c84d)', () => {
  it('репер — видимый элемент ближайший к точке держания (низ вьюпорта); вне вьюпорта не кандидат', () => {
    const boxes = [
      { idx: 10, top: -500, bottom: -100 }, // выше вьюпорта — не репер
      { idx: 11, top: 20, bottom: 180 }, // видим, но далеко от низа
      { idx: 12, top: 300, bottom: 460 }, // видим, но не нижний
      { idx: 14, top: 640, bottom: 760 }, // видим, центр 700 — ближайший к 760
      { idx: 13, top: 900, bottom: 1000 }, // ниже вьюпорта — не репер
    ];
    expect(pickAnchorIndex(boxes, 0, 800, 760)).toBe(14);
    // частично видимый у низа — репер
    expect(pickAnchorIndex([{ idx: 1, top: 740, bottom: 900 }, { idx: 2, top: 100, bottom: 300 }], 0, 800, 760)).toBe(1);
    // нет видимых — репера нет
    expect(pickAnchorIndex([{ idx: 1, top: -50, bottom: -10 }], 0, 800, 760)).toBe(null);
    expect(pickAnchorIndex([], 0, 800, 760)).toBe(null);
    // вырожденная коробка (display:contents span) — не репер, даже стоя ровно у цели
    expect(pickAnchorIndex([{ idx: 1, top: 758, bottom: 758 }, { idx: 2, top: 700, bottom: 740 }], 0, 800, 760)).toBe(2);
  });

  it('документная координата границы не зависит от прокрутки контейнера', () => {
    expect(documentTop(1000, 400, 50)).toBe(1350);
    // тот же контент при другом верху: сдвиг вьюпорта ровно на −d компенсирует d прокрутки
    expect(documentTop(1000 + 200, 400 - 200, 50)).toBe(1350);
  });

  it('цель позиции: ничего не сдвинуто — верх не двигается; граница сдвинулась на X — верх на X', () => {
    expect(targetTopFor(10400, 10400, 10000)).toBe(10000);
    expect(targetTopFor(10400 + 3187, 10400, 10000)).toBe(13187);
    // верх ниже нуля не бывает: граница ближе к началу, чем позиция до запроса, — 0
    expect(targetTopFor(300, 10400, 10000)).toBe(0);
  });

  it('срезание окна (такт 2): сумма срезанных узлов по телескопической разности кромок', () => {
    // Кромки измерены на полной ленте; срез — первые removed узлов. Сумма их высот —
    // tops[removed] − tops[0], вместе с маргинами и щелями между узлами
    const tops = [0, 100, 250, 400, 700, 900];
    expect(removedAboveBoundary(tops, 3)).toBe(400); // срезаны узлы 0..2: их сумма = кромка 3 − кромка 0
    expect(removedAboveBoundary(tops, 0)).toBe(0); // ничего не срезано
    expect(removedAboveBoundary(tops, tops.length)).toBe(0); // срезан и последний — последней кромки нет: нечего считать
    // Отрицательная кромка не бывает: кромки неубывающие, сумма неотрицательна
    expect(removedAboveBoundary([0, 120, 120], 2)).toBe(120);
  });

  it('замер QA-3 (сдвиг 66 px): по высоте — мимо, по цели позиции — точно', () => {
    // Тот же прогон: верх 10000; прирост высоты документа 3121; содержимое над репером
    // выросло на 3187 (перегруппировка окна) — его граница в новых координатах 13587.
    // Позиция репера = граница − верх; до запроса она была 400
    const topByHeight = compensateScrollTop(10000, 20000, 23121);
    const topByTarget = targetTopFor(13587, 10400, 10000);
    expect(13587 - topByHeight).toBe(466); // на 66 px мимо инварианта — тот самый дефект
    expect(13587 - topByTarget).toBe(400); // позиция сохранена точно
  });
});

describe('chatFeedWindow: контрол «Показать предыдущие» (c2)', () => {
  it('существует, пока есть скрытые загруженные узлы или ранняя страница запросима (A3 доработка)', () => {
    expect(earlierControlVisible(70, false)).toBe(true); // локальное раскрытие — без запроса
    expect(earlierControlVisible(0, true)).toBe(true); // A3: при пустом DOM-окне — запрос
    expect(earlierControlVisible(1, true)).toBe(true);
    expect(earlierControlVisible(0, false)).toBe(false); // раскрывать и просить нечего
    // Доработка A3: «ранние записи есть, но без якоря нечем запросить» — признак уже
    // учитывает якорь (earlierRequestable из earlierQuery), здесь это false → контрола нет
  });
});

describe('chatFeedWindow: прыжок к уже загруженной эскалации (c3)', () => {
  it('после серверного prepend прыжок к узлу загруженного окна опускает окно к цели', () => {
    // 200 узлов после prepend, окно hidden=50 (видимы 150). Цель — узел 30: в скрытой
    // части новой страницы
    const hiddenAfter = serverPrependHidden(200, 100);
    expect(hiddenAfter).toBe(50);
    const next = computeJumpHidden(30, hiddenAfter, 200, WINDOW_FIRST);
    expect(next).toBe(27); // 30 − contextBefore(3): цель вверху окна с контекстом
    // visibleNodes = slice(next): цель в видимом срезе
    expect(30).toBeGreaterThanOrEqual(next!);
    // Цель уже видима (позиция ≥ hidden) — окно не двигается
    expect(computeJumpHidden(120, hiddenAfter, 200, WINDOW_FIRST)).toBe(50);
  });
});

// ——— дошит до ChatPanel (guard по исходнику, образец ChatPanel.companionGate.test.ts) ———
// Чистая арифметика выше бессмысленна без применения в панели: эти кейсы краснеют,
// если ChatPanel перестанет звать соответствующие функции (c1: при hidden==0 и
// hasMore — запрос; c2: контрол и окно после prepend живут той же арифметикой).
const CHAT_PANEL_SRC = readFileSync(fileURLToPath(new URL('../../components/ChatPanel.tsx', import.meta.url)), 'utf8');
const USE_CHAT_SCROLL_SRC = readFileSync(fileURLToPath(new URL('../../hooks/useChatScroll.ts', import.meta.url)), 'utf8');

describe('ChatPanel дошит до арифметики окна (A3)', () => {
  const at = CHAT_PANEL_SRC.indexOf('const showEarlier = useCallback(');
  it('showEarlier: локальная ветка при hidden>0, серверная — при запросимой ранней странице и без полёта', () => {
    expect(at, 'showEarlier не найден').toBeGreaterThanOrEqual(0);
    // окно — тело колбэка от начала до его deps (окно по фиксированной длине не держит
    // тело, которое меняется с каждой доработкой): в нём и локальная ветка, и снимок
    // репера (доработка A3-2), и запрос
    const deps = CHAT_PANEL_SRC.indexOf('}, [hidden, earlierRequestable', at);
    expect(deps, 'конец showEarlier (его deps) не найден').toBeGreaterThan(at);
    const body = CHAT_PANEL_SRC.slice(at, deps);
    expect(body, 'локальная ветка «if (hidden > 0) … localExpandHidden» сломана').toContain('if (hidden > 0)');
    expect(body).toContain('localExpandHidden(hidden)');
    // c1: при пустом DOM-окне с запросимой ранней страницей — запрос (loadEarlier), не
    // локальное раскрытие; без якоря (не запросима) — ничего (доработка A3: мёртвого клика нет)
    expect(body, 'серверная ветка «if (earlierRequestable && !isEarlierLoading) … loadEarlier()» сломана').toContain('if (earlierRequestable && !isEarlierLoading)');
    expect(body).toContain('void loadEarlier();');
  });

  it('сентинел и кнопка живут признаком earlierControlVisible(hidden, earlierRequestable)', () => {
    // c2: две точки — IntersectionObserver-гейт и рендер контрола
    expect(CHAT_PANEL_SRC, 'гейт сентинела без earlierControlVisible').toContain('!earlierControlVisible(hidden, earlierRequestable)) return;');
    expect(CHAT_PANEL_SRC, 'контрол рендерится без earlierControlVisible').toContain('{earlierControlVisible(hidden, earlierRequestable) && (');
  });

  it('окно после серверного prepend ставится serverPrependHidden по видимому до запроса', () => {
    expect(CHAT_PANEL_SRC, 'окно после prepend не по арифметике A3').toContain('setHiddenCount(serverPrependHidden(renderedItems.length, visibleBefore))');
  });

  it('компенсация локального раскрытия и фолбэк — compensateScrollTop', () => {
    expect(CHAT_PANEL_SRC, 'фолбэк-компенсация не через compensateScrollTop').toContain('el.scrollTop = compensateScrollTop(p.top, p.h, el.scrollHeight)');
  });

  it('компенсация серверного prepend — двухтактная по реперу (дефект ee46c84d, доработка A3-2)', () => {
    // Звено 1: репер при запросе выбирается по data-feed-upper (индекс item'а), а не по
    // data-feed-index (старт группы — при prepended-склейке сдвигается не на N), и
    // держится низ вьюпорта (тот же ряд, о позиции которого инвариант)
    expect(CHAT_PANEL_SRC, 'репер при запросе не выбирается по data-feed-upper').toContain("el.querySelectorAll<HTMLElement>('[data-feed-upper]')");
    expect(CHAT_PANEL_SRC, 'репер при запросе не выбирается (pickAnchorIndex по низу вьюпорта)').toContain('pickAnchorIndex(boxes, cRect.top, cRect.bottom, cRect.bottom)');
    // Звено 2: после ответа тот же item ищется по data-feed-upper +N (собственный индекс item'а)
    expect(CHAT_PANEL_SRC, 'репер после prepend не ищется по data-feed-upper+N').toContain('const wantIdx = p.repIdx + (items.length - p.itemsLen);');
    expect(CHAT_PANEL_SRC, 'репер после prepend не опознаётся по своему индексу').toContain('feedUpperIdx(node).includes(wantIdx)');
    // Звено 3: цель обоих тактов — прежняя позиция границы (не дельта и не высота):
    // срезание окна, авто-сворачивание групп и clamp верха попадают в неё сами
    expect(CHAT_PANEL_SRC, 'компенсация не по цели позиции').toContain('const targetTop = targetTopFor(after, p.boundary, p.top);');
    expect(CHAT_PANEL_SRC, 'такт не применяет цель к scrollTop').toContain('el.scrollTop = targetTop;');
    // Звено 4: фолбэк без репера на срезанном окне — по сумме срезанных узлов (кромки)
    expect(CHAT_PANEL_SRC, 'фолбэк среза не по кромкам (removedAboveBoundary)').toContain('removedAboveBoundary(tops, renderedItems.length - hidden)');
  });

  it('автоскролл к низу гасится на цикл серверной докачки (п.1 вердикта QA-2)', () => {
    // Конфликт двух механизмов (useChatScroll.ts:251 против компенсации ChatPanel):
    // панель держит признак цикла и передаёт его хуку; хук в цикле не скроллит к низу
    expect(CHAT_PANEL_SRC, 'панель не держит признак цикла').toContain('const earlierActive = isEarlierLoading || earlierCycleRef.current;');
    expect(CHAT_PANEL_SRC, 'признак цикла не передаётся в useChatScroll').toContain('useChatScroll(session.id, items, isHistoryLoading, online, earlierActive)');
    expect(USE_CHAT_SCROLL_SRC, 'автоскролл не гейтится циклом докачки').toContain('if (earlierActive) return;');
  });

  it('повторный вход в цикл докачки блокирован (п.3 вердикта QA-2)', () => {
    // Сентинел во время цикла остаётся в вьюпорте: IntersectionObserver зовёт showEarlier
    // снова, и повторный вызов затирал полный снимок репера простым {h, top} — компенсация
    // уходила в фолбэк по высоте (холодный прогон: сдвиг 39.9 px). Пока цикл активен,
    // вход закрыт; снимок и окно принадлежат циклу
    expect(CHAT_PANEL_SRC, 'showEarlier не блокируется активным циклом').toContain('if (earlierCycleRef.current) return;');
  });

  it('рендер ленты помечает каждый элемент data-feed-upper (звеня 1–2 цепочки)', () => {
    // Без метки на элементах репер после prepended-склейки не найти: data-feed-index
    // несёт старт группы; метка элемента — его собственный индекс
    expect(CHAT_PANEL_SRC, 'элемент группы не помечен data-feed-upper').toContain('<div data-feed-index={idx} data-feed-upper={idx}');
    expect(CHAT_PANEL_SRC, 'одиночный узел не помечен data-feed-upper').toContain('<div key={`sp-${i}`} data-feed-index={i} data-feed-upper={i}');
  });
});

describe('авто-докачка сентинелом: только фронт пользовательского скролла (A3-3)', () => {
  // Дефект ee46c84d, край 39,9 px: до клика существовали два клиентских состояния
  // (scrollTop 2124 и 2248, hidden 31 и 27) — стартовое окно разъезжалось, потому что
  // сентинел срабатывал на ПРОГРАММНОМ scrollIntoView (браузер/Playwright подводит кнопку
  // «Показать предыдущие» к верху перед кликом) и запускал вторую серверную докачку без
  // действия человека. Гейт грузит только по пользовательскому скроллу и только по фронту
  // пересечения.

  it('программный сдвиг (scrollIntoView, компенсация) авто-докачку не запускает', () => {
    const step = sentinelFireGate({ armed: true, userScroll: false }, true);
    expect(step.fire).toBe(false);
    expect(step.armed).toBe(true); // взведён: настоящий скролл ещё сработает
  });

  it('пользовательский скролл грузит ровно один раз на въезд', () => {
    const first = sentinelFireGate({ armed: true, userScroll: true }, true);
    expect(first.fire).toBe(true);
    expect(first.armed).toBe(false);
    // Повторная true-запись того же въезда (устаревшая запись IO после компенсации) — нет
    const second = sentinelFireGate({ armed: first.armed, userScroll: true }, true);
    expect(second.fire).toBe(false);
  });

  it('выход сентинела из вьюпорта взводит гейт заново', () => {
    const out = sentinelFireGate({ armed: false, userScroll: true }, false);
    expect(out.armed).toBe(true);
    expect(out.fire).toBe(false);
    expect(sentinelFireGate({ armed: out.armed, userScroll: true }, true).fire).toBe(true);
  });

  it('связка: клик по контролу → программный въезд → локальное раскрытие → повторный IO не грузит', () => {
    // Сценарий спеки: клик Playwright подводит кнопку к верху (программный скролл),
    // IO сообщает въезд. Пользовательского скролла не было — серверного запроса нет;
    // клик по «(N)» даёт локальное раскрытие и гасит признак (showEarlier).
    let state = { armed: true, userScroll: false };
    state = sentinelFireGate(state, true);
    expect(state.fire, 'программный въезд не грузит').toBe(false);
    // дальше окно раскрылось локально (showEarlier), компенсация сдвинула ленту;
    // устаревшая запись всё ещё true — но признак погашен, а гейт уже не взведён
    expect(sentinelFireGate({ armed: state.armed, userScroll: false }, true).fire).toBe(false);
  });

  it('ChatPanel применяет гейт и гасит признак в showEarlier', () => {
    expect(CHAT_PANEL_SRC, 'IO не через sentinelFireGate').toContain('sentinelFireGate(');
    expect(CHAT_PANEL_SRC, 'showEarlier не гасит признак пользовательского скролла').toContain('scrollByUserRef.current = false;');
    expect(CHAT_PANEL_SRC, 'признак сбрасывается при смене чата').toContain('sentinelArmedRef.current = true;');
  });

  it('useChatScroll различает жест прокрутки и программный сдвиг', () => {
    expect(USE_CHAT_SCROLL_SRC, 'тип сдвига не фиксируется на самом событии scroll').toContain('scrollByUserRef.current = scrollGestureRef.current;');
    expect(USE_CHAT_SCROLL_SRC, 'scroll-слушатель не навешен').toContain("el.addEventListener('scroll', onScroll, { passive: true });");
    expect(USE_CHAT_SCROLL_SRC, 'колесо не помечает прокрутку пользовательской').toContain('const onWheel = () => { mark(); markScroll(); };');
    expect(USE_CHAT_SCROLL_SRC, 'тач не помечает прокрутку пользовательской').toContain('const onTouch = () => { mark(); markScroll(); };');
  });
});

describe('связка prepend→компенсация→срезание окна (вердикт QA-2, п.1–3)', () => {
  // Та же цепочка, что применяет ChatPanel, но числами: арифметика функций была зелёная,
  // связка давала сдвиг свидетеля 2471–3759 px. Модель прогона QA-2: старая лента 100
  // узлов по 100 px, свидетель — старый узел 20; сервер prepend-ит 100 записей; окно
  // срезается до 150 видимых (serverPrependHidden(200, 100)=50 — срезаны только новые
  // верхние узлы, старый свидетель остаётся в окне). Такт 1 держит позицию на полной
  // ленте, такт 2 — на окончательном окне; автоскролл в цикле гасится (guard-тест выше)
  it('полный цикл: позиция свидетеля в вьюпорте не меняется (инвариант ≤4 px)', () => {
    const NODE_H = 100;
    const tops = Array.from({ length: 201 }, (_, i) => i * NODE_H); // кромки полной ленты
    // Снимок: верх 1700, свидетель — старый узел 20, граница = его кромка 2000;
    // позиция свидетеля в вьюпорте до запроса — 300
    const snapTop = 1700; const snapBoundary = 20 * NODE_H; const posBefore = snapBoundary - snapTop;
    // Такт 1: полная лента 200 узлов, та же граница в новых координатах 100·100+2000
    let top = targetTopFor(100 * NODE_H + snapBoundary, snapBoundary, snapTop);
    expect(100 * NODE_H + snapBoundary - top).toBe(posBefore);
    // Такт 2: срезаны первые 50 новых узлов — их сумма по кромкам 5000; верх поднимается на неё
    const cut = removedAboveBoundary(tops, 50);
    expect(cut).toBe(5000);
    top = Math.max(0, top - cut);
    // Окончательное окно: кромка свидетеля 12000−5000=7000 при верху 6700 — та же позиция
    expect(7000 - top).toBe(posBefore);
    // Без такта 2 (срезание не учтено) свидетель уехал бы на 5000 px вверх — тот класс
    // дефекта, что давал 2471–3759 px; без такта 1 (по высоте) — на дельту перегруппировки
  });
});
