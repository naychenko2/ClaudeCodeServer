// DOM-окно рендера ленты чата (D1 + W3 A3): чистая арифметика окна, отделённая от
// ChatPanel ради тестов (образец computeJumpHidden в lib/teamImplement.ts: тест без
// React и без DOM). Единственный потребитель — ChatPanel.
//
// DOM-окно отделено от серверного окна (lib/historyTail): здесь — УЗЛЫ renderedItems
// в DOM; там — сырые записи в памяти. Начальное DOM-окно — последние WINDOW_FIRST
// узлов; дальше раскрывается шагами по WINDOW_STEP: локально (уже загруженные узлы)
// или серверной докачкой ранней страницы (A3), которая после ответа раскрывает окно
// ровно на один шаг — целая страница (100 записей) в DOM разом не входит.

export const WINDOW_FIRST = 50;
export const WINDOW_STEP = 50;

// Начальное окно: скрытые ведущие узлы при «по умолчанию» (последние WINDOW_FIRST
// видимы). min с nodeCount-1: хотя бы один узел обязан остаться видимым всегда
export const initialHidden = (nodeCount: number): number =>
  Math.max(0, nodeCount - WINDOW_FIRST);

// Действующее окно: hiddenCount зрителя (null = «по умолчанию» — лента следует за
// концом). Та же отсечка min, что у начального: последний узел не скрывается
export const effectiveHidden = (hiddenCount: number | null, nodeCount: number): number =>
  Math.min(hiddenCount ?? initialHidden(nodeCount), Math.max(0, nodeCount - 1));

// Локальное раскрытие на шаг (кнопка/сентинел, когда сверху есть загруженные узлы)
export const localExpandHidden = (hidden: number): number =>
  Math.max(0, hidden - WINDOW_STEP);

// Окно после серверного prepend ранней страницы (A3): видимыми остаются прежние
// visibleBefore узлов плюс один шаг WINDOW_STEP нового page — остальное раскрывается
// локально следующим шагом. Отрицательное (сервер ничего не добавил) — 0: окно как было
export const serverPrependHidden = (nodeCount: number, visibleBefore: number): number =>
  Math.max(0, nodeCount - visibleBefore - WINDOW_STEP);

// Контролы «Показать предыдущие» (сентинел + кнопка) существуют, пока сверху есть
// скрытые загруженные узлы ИЛИ ранняя страница запросима (A3: при пустом DOM-окне
// нажатие — запрос ранней страницы, а не локальное раскрытие). Запросимость — признак
// earlierQuery() курсора: окно не у начала И есть якорь для сверки fp (доработка A3:
// без якоря запроса нет — контрол неактивен, бесполезного клика нет; якорь приходит
// со следующим снимком — контрол становится доступен без пересоздания ленты)
export const earlierControlVisible = (hidden: number, earlierRequestable: boolean): boolean =>
  hidden > 0 || earlierRequestable;

// Компенсация prepend по высоте документа (фолбэк, когда репера нет): верх прокрутки
// после вставки = прежний верх + прирост высоты — работает, пока высоты существующих
// узлов не меняются (локальное раскрытие: те же узлы, те же метрики)
export const compensateScrollTop = (prevTop: number, prevHeight: number, newHeight: number): number =>
  prevTop + (newHeight - prevHeight);

// Компенсация серверного prepend по репере (дефект ee46c84d, доработка A3): после
// серверной вставки перегруппировка окна пересобирает высоты карточек (блоки действий
// склеиваются/распадаются по новым индексам), и общий прирост scrollHeight НЕ равен
// высоте содержимого над репером — компенсация по нему оставляла сдвиг 66 px (замер
// QA-3). Репер — карточка посреди видимой части, о позиции которой инвариант; граница
// репера — нижний край коробки, стоящей непосредственно над ним в DOM ленты. В
// flow-layout позиция репера в документе меняется ровно на сдвиг его границы —
// поэтому новый верх = текущий верх + измеренная дельта границы, как бы ни разошлись
// высоты внутри окна. Позиция репера в вьюпорте сохраняется точно (≤4 px)
export const compensateByBoundary = (curTop: number, boundaryBefore: number, boundaryAfter: number): number =>
  curTop + (boundaryAfter - boundaryBefore);

// Документная координата верхней кромки коробки: её вьюпортный сдвиг относительно
// контейнера прокрутки плюс текущий верх контейнера. Разность таких координат не
// зависит от прокрутки в момент замера — только от содержимого
export const documentTop = (scrollTop: number, boxTop: number, containerTop: number): number =>
  scrollTop + (boxTop - containerTop);

// Выбор репера: видимый элемент ленты с data-feed-index, ближайший центром к центру
// вьюпорта — та самая карточка, на позиции которой держится инвариант. Кандидаты —
// коробки элементов в вьюпортных координатах; вне вьюпорта — не репер. Прямоугольники
// — аргументы, не DOM: выбор тестируется без браузера
export const pickAnchorIndex = (
  candidates: Array<{ idx: number; top: number; bottom: number }>,
  viewTop: number,
  viewBottom: number,
): number | null => {
  const mid = viewTop + (viewBottom - viewTop) / 2;
  let best: number | null = null;
  let bestDist = Infinity;
  for (const c of candidates) {
    if (c.bottom < viewTop || c.top > viewBottom) continue;
    const d = Math.abs((c.top + c.bottom) / 2 - mid);
    if (d < bestDist) { bestDist = d; best = c.idx; }
  }
  return best;
};
