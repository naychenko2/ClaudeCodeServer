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

// Цель compensation серверного prepend (дефект ee46c84d, доработка A3-2): позиция
// границы репера до запроса posBefore = boundaryAtSnapshot − topAtSnapshot; нужный
// верх = текущая координата границы минус эта позиция. Оба такта (полная лента после
// ответа и окончательное окно после среза) применяют одну цель: всё, что сдвинуло
// границу (вставленная страница, срезание окна, авто-сворачивание новых групп, clamp
// верха браузером), уже входит в текущую координату границы — позиция держится
// прямо. Компенсация по дельте границы оставила 66 px (замер QA-3), по высоте документа —
// 2471–3759 px (замеры QA-2): при перегруппировке высоты карточек не совпадают с ростом
// ленты. Отрицательный верх не нужен (позиция ниже нуля невозможна) — 0
export const targetTopFor = (currentBoundary: number, boundaryAtSnapshot: number, topAtSnapshot: number): number =>
  Math.max(0, currentBoundary - (boundaryAtSnapshot - topAtSnapshot));

// Документная координата верхней кромки коробки: её вьюпортный сдвиг относительно
// контейнера прокрутки плюс текущий верх контейнера. Разность таких координат не
// зависит от прокрутки в момент замера — только от содержимого
export const documentTop = (scrollTop: number, boxTop: number, containerTop: number): number =>
  scrollTop + (boxTop - containerTop);

// Дельта срезания окна для отложенной компенсации (дефект ee46c84d, доработка A3-2):
// ответ сервера применяется в два кадра — сначала лента полная (окно прежнее), затем
// окно срезается до видимых: срез — ровно первые removed узлов; между кадрами лента
// не пересобирается, поэтому их кромки (tops — верх каждого узла полной ленты,
// измеренный тактом 1) телескопически дают их суммарную высоту: tops[removed]−tops[0],
// вместе с маргинами и щелями. Граница репера всегда привязана к реперу: низ
// непосредственно предшествующего элемента или верх самого репера. Значит срезанные
// узлы либо стоят целиком над границей (свидетель жив — граница ушла вверх ровно на
// их сумму), либо вместе с узлом репера (свидетель срезан — та же сумма держит верх
// оставшегося окна: он сдвинулся на неё). Дельта одна для обоих случаев
export const removedAboveBoundary = (tops: number[], removed: number): number =>
  removed > 0 && tops.length > removed ? tops[removed] - tops[0] : 0;

// Гейт авто-докачки сентинелом (A3-3, дефект ee46c84d: недетерминированный старт окна).
// Сентинел над контролом «Показать предыдущие» грузит раннюю страницу, когда попал во
// вьюпорт. Но IntersectionObserver сообщает и о въезде, вызванном НЕ прокруткой человека:
// программный scrollIntoView (браузер/Playwright подводит кнопку к верху перед кликом),
// пересчёт после нашей же компенсации. Такой въезд — не действие: локальное раскрытие
// по клику и серверная докачка, запущенная сентинелом, складываются в лишний запрос и
// разъезжается стартовое окно (замер QA: hidden 31/scrollTop 2124 против 27/2248 до клика).
// Поэтому грузит только фронт пересечения (armed) и только при пользовательском скролле
// (userScroll). Выход сентинела из вьюпорта взводит гейт заново: повторные true-записи
// одного и того же въезда (устаревшие записи IO после коммита) нагрузку не повторяют.
export const sentinelFireGate = (
  state: { armed: boolean; userScroll: boolean },
  intersecting: boolean,
): { armed: boolean; userScroll: boolean; fire: boolean } => {
  if (!intersecting) return { ...state, armed: true, fire: false };
  if (!state.armed || !state.userScroll) return { ...state, fire: false };
  return { ...state, armed: false, fire: true };
};

// Выбор репера: видимый элемент ленты с data-feed-upper (индекс его item'а), ближайший
// к точке держания holdY. Это ниж вьюпорта, а не его центр (вердикт QA-2, п.2):
// пересборка ленты (склейка стопок sub-item, группы по дням) меняет высоты карточек
// внутри вьюпорта, и репер в центре не держит нижнюю часть — свидетель спеки уезжал
// на 32.9 px при репере, стоявшем ровно. Репер у низа — тот же ряд, о позиции которого
// говорит инвариант: всё, что выше него, может пересобранться, он — нет.
// Кандидаты — коробки элементов в вьюпортных координатах; вне вьюпорта — не репер.
// Вырожденная коробка (нулевая высота — display:contents span без собственного бокса)
// — не репер и не граница: её «прямоугольник» — служебные нули, позиция по ним мнимая
// (замер доработки A3-2: граница по такому соседу не двигалась при prepend).
// Прямоугольники — аргументы, не DOM: выбор тестируется без браузера
export const pickAnchorIndex = (
  candidates: Array<{ idx: number; top: number; bottom: number }>,
  viewTop: number,
  viewBottom: number,
  holdY: number,
): number | null => {
  let best: number | null = null;
  let bestDist = Infinity;
  for (const c of candidates) {
    if (c.bottom - c.top <= 0) continue;
    if (c.bottom < viewTop || c.top > viewBottom) continue;
    const d = Math.abs((c.top + c.bottom) / 2 - holdY);
    if (d < bestDist) { bestDist = d; best = c.idx; }
  }
  return best;
};
