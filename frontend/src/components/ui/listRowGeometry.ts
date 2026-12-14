import { R, SHADOW } from '../../lib/design';

// Геометрия строк списка (макеты docs/mockups/personas-rail/proposal.md, таблицы
// «Строка» и «Размеры одной таблицей»): вынесена из ChatCard (шаг D фичи рельса
// персон), чтобы у примитива ListRow и списка чатов был ОДИН источник чисел —
// две копии контур строки двоили бы. ChatCard импортирует числа отсюда и
// ретранслирует ROW_R/ROW_GAP своим потребителям (ChatTreeRow, SessionList).

// Скругление мелкое (R.md): крупный радиус имеет смысл у обведённой плитки,
// а под заливкой наведения он размывает левую кромку столбца.
export const ROW_R = R.md;

// Зазор между строками минимальный: воздух даёт их собственный padding, а щель
// нужна лишь чтобы заливки соседних строк не слипались в сплошную полосу.
export const ROW_GAP = 2;

// Кнопка действий («⋮», IconButton xs) и её отступ от правого края; по вертикали
// стоит по центру строки. Место одно на всех строках — и с аватаром, и без.
export const ROW_ACTION_BOX = 24;
export const ROW_ACTIONS_RIGHT = 4;

// Тач-цель «⋮» на мобиле (каркас Г, цель ≥ 40) — проп isMobile у ListRow.
export const ROW_ACTION_TOUCH = 40;

// Минимальная высота строки: не меньше двух текстовых строк (имя + подпись,
// чтобы строка без подписи не схлопывалась) и не меньше кнопки действий.
export const ROW_MIN_TWO_LINES = 42;

// Поля строки: сверху и снизу 11, слева 12; справа — зона под «⋮».
export const ROW_PAD_Y = 11;
export const ROW_PAD_LEFT = 12;

// Зона «⋮» справа (кнопка 24 + отступ 4, с запасом под кольцо фокуса).
export const ROW_MENU_ZONE = 32;

// Акцентная полоса слева у выбранной строки.
export const ROW_ACTIVE_BAR = 4;

// Мобильная геометрия строки (М2 «Ящик»: строка 56, поля 8/12, зона «⋮» 52).
export const ROW_MIN_H_MOBILE = 56;
export const ROW_PAD_Y_MOBILE = 8;
export const ROW_PAD_LEFT_MOBILE = 12;
export const ROW_MENU_ZONE_MOBILE = 52;

// Единый focus-visible ring (клавиатура) для строк-кнопок: корень — role="button"
// tabIndex 0, и нативное кольцо браузера в тёмной теме не видно. SHADOW.focus
// через :focus-visible (паттерн FeaturePageHeader/SessionList). Класс общий у
// ChatCard и ListRow (якорная таблица макета М1); инжект — один раз на документ.
export const FOCUS_CLASS = 'cc-chat-card-focus';
if (typeof document !== 'undefined' && !document.getElementById('cc-chat-card-focus-style')) {
  const el = document.createElement('style');
  el.id = 'cc-chat-card-focus-style';
  el.textContent = `.${FOCUS_CLASS}:focus-visible{outline:none;box-shadow:${SHADOW.focus};}`;
  // head ?? body: fake-DOM тестов (vi.hoisted) не всегда несёт head — не роняем импорт.
  (document.head ?? document.body).appendChild(el);
}