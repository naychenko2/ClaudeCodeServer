import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  WINDOW_FIRST, WINDOW_STEP, initialHidden, effectiveHidden, localExpandHidden,
  serverPrependHidden, earlierControlVisible, compensateScrollTop,
  compensateByBoundary, documentTop, pickAnchorIndex,
} from '../chatFeedWindow';
import { computeJumpHidden } from '../teamImplement';

// W3 A3: чистая арифметика DOM-окна (та же, что применяет ChatPanel; вынесена ради
// тестов — образец computeJumpHidden). DOM-окно начинается с 50 узлов, раскрывается
// шагами по 50, после серверного prepend раскрывается ровно на один шаг новой
// страницы. Компенсация скролла держит видимые до запроса карточки на месте:
// локальное раскрытие — по приросту высоты, серверный prepend — по измеренной дельте
// границы репера (дефект ee46c84d: перегруппировка окна меняет высоты карточек, и
// общий прирост высоты не равен содержимому над репером).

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
  it('репер — видимый элемент ближайший к центру вьюпорта; вне вьюпорта не кандидат', () => {
    const boxes = [
      { idx: 10, top: -500, bottom: -100 }, // выше вьюпорта — не репер
      { idx: 11, top: 20, bottom: 180 }, // видим, но далеко от центра
      { idx: 12, top: 300, bottom: 460 }, // видим, центр 380 — ближайший к 400
      { idx: 13, top: 900, bottom: 1000 }, // ниже вьюпорта — не репер
    ];
    expect(pickAnchorIndex(boxes, 0, 800)).toBe(12);
    // частично видимый ближе к центру — репер
    expect(pickAnchorIndex([{ idx: 1, top: 380, bottom: 420 }, { idx: 2, top: 100, bottom: 300 }], 0, 800)).toBe(1);
    // нет видимых — репера нет
    expect(pickAnchorIndex([{ idx: 1, top: -50, bottom: -10 }], 0, 800)).toBe(null);
    expect(pickAnchorIndex([], 0, 800)).toBe(null);
  });

  it('документная координата границы не зависит от прокрутки контейнера', () => {
    expect(documentTop(1000, 400, 50)).toBe(1350);
    // тот же контент при другом верху: сдвиг вьюпорта ровно на −d компенсирует d прокрутки
    expect(documentTop(1000 + 200, 400 - 200, 50)).toBe(1350);
  });

  it('дельта границы: ничего не сдвинуто — верх не двигается; сдвинуто на X — верх на X', () => {
    expect(compensateByBoundary(10000, 10400, 10400)).toBe(10000);
    expect(compensateByBoundary(10000, 10400, 10400 + 3187)).toBe(13187);
  });

  it('замер QA-3 (сдвиг 66 px): по высоте — мимо, по границе — точно', () => {
    // Тот же прогон: верх 10000; прирост высоты документа 3121; содержимое над репером
    // выросло на 3187 (перегруппировка окна) — его граница в новых координатах 13587.
    // Позиция репера = граница − верх; до запроса она была 400
    const topByHeight = compensateScrollTop(10000, 20000, 23121);
    const topByBoundary = compensateByBoundary(10000, 10400, 13587);
    expect(13587 - topByHeight).toBe(466); // на 66 px мимо инварианта — тот самый дефект
    expect(13587 - topByBoundary).toBe(400); // позиция сохранена точно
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

describe('ChatPanel дошит до арифметики окна (A3)', () => {
  const at = CHAT_PANEL_SRC.indexOf('const showEarlier = useCallback(');
  it('showEarlier: локальная ветка при hidden>0, серверная — при запросимой ранней странице и без полёта', () => {
    expect(at, 'showEarlier не найден').toBeGreaterThanOrEqual(0);
    // окно по телу колбэка: в нём и локальная ветка, и снимок репера (доработка A3), и запрос
    const body = CHAT_PANEL_SRC.slice(at, at + 2600);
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

  it('компенсация серверного prepend — по реперу (дефект ee46c84d): снимок, поиск по индексу+N, дельта границы', () => {
    // три звена цепочки: репер снимается при запросе; после ответа тот же item ищется
    // по индекс+N; компенсация — по измеренной дельте его границы, а не высоты
    expect(CHAT_PANEL_SRC, 'репер при запросе не выбирается (pickAnchorIndex)').toContain('pickAnchorIndex(boxes, cRect.top, cRect.bottom)');
    expect(CHAT_PANEL_SRC, 'репер после prepend не ищется по индексу+N').toContain('[data-feed-index="${p.anchorIdx + n}"]');
    expect(CHAT_PANEL_SRC, 'компенсация не по дельте границы (compensateByBoundary)').toContain('el.scrollTop = compensateByBoundary(el.scrollTop, p.boundary, after)');
  });
});
