// Дни ленты чата: ключи календарных дней, человеческие подписи разделителей и время
// подписи автора. Один источник формата для сборки ленты (ChatPanel) и её тестов.
//
// Разделитель ставится на ПЕРВОМ элементе прошлых дней; сегодняшние дня разделителя не
// получают: текущий день известен без подписи, а «Сегодня» только шумит в ленте.
// Сравнение — по календарному дню (полночь этого дня), а не по timestamp: два сообщения
// одного дня обязаны давать один разделитель, а не два.

const DAY_MS = 24 * 60 * 60 * 1000;

const MONTHS_FULL = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня',
  'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];

// Календарный день timestamp: полночь этого дня по локальному времени — та же
// координата, что видит человек в разделителе.
export function dayKeyOf(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

// Полночь сегодняшнего дня: всё, что не ниже неё, — «сегодня», разделителя не требует.
export function startOfToday(): number {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

// Подпись прошлого дня: «Вчера», «25 ноября»; год добавляем, только когда он не текущий
// (в переписке этого года он лишний шум — тот же приём, что у подписей lib/postTime).
export function feedDayLabel(dayStart: number): string {
  const d = new Date(dayStart);
  const diff = Math.round((startOfToday() - dayStart) / DAY_MS);
  if (diff === 1) return 'Вчера';
  const base = `${d.getDate()} ${MONTHS_FULL[d.getMonth()]}`;
  return d.getFullYear() === new Date().getFullYear() ? base : `${base} ${d.getFullYear()}`;
}

// Для среза окна рендера: карта «позиция узла в видимом срезе → подпись».
// Вход — item-индексы start каждого видимого узла (порядок ленты). Граница — первый
// ВИДИМЫЙ элемент прошлого дня: когда начало дня отрезано окном (его элемент скрыт),
// плашка встаёт на первом видимом элементе того же дня — день внутри окна не должен
// оставаться без подписи (находка R-Ш2 1). Одна плашка на день: повторные элементы
// того же дня второй границы не дают.
export function feedVisibleDayDividers(starts: readonly number[], items: readonly object[]): Map<number, string> {
  const todayStart = startOfToday();
  const dayAt = (idx: number): number | null => {
    const ts = (items[idx] as { ts?: unknown } | undefined)?.ts;
    if (typeof ts !== 'number' || Number.isNaN(ts)) return null;
    return dayKeyOf(ts);
  };
  const out = new Map<number, string>();
  const placed = new Set<number>(); // дни, чья плашка уже в срезе
  starts.forEach((idx, pos) => {
    const day = dayAt(idx);
    if (day === null) return; // элемент без ts: к какому он дню — неизвестно
    if (day >= todayStart) return; // сегодняшний день разделителя не требует
    if (placed.has(day)) return; // этот день в срезе уже подписан
    placed.add(day);
    out.set(pos, feedDayLabel(day));
  });
  return out;
}

// Карта ленты «индекс первого элемента прошлого дня → подпись разделителя». Элементы без
// ts (старая история) пропускаются: без времени нельзя сказать, к какому дню они относятся.
// Тип параметра — object, а не { ts }: у половины вариантов ChatItem поля ts нет вовсе,
// и строгий тип отбрасывал бы весь union; здесь читается только ts, остальное не нужно.
// Для ленты больше не используется: окно рендера отрезало бы узел границы (R-Ш2 1) —
// лента читает feedVisibleDayDividers. Держится как описание правила по всей истории
// и покрыт lib/feedDays.test.ts.
export function feedDayDividers(items: readonly object[]): Map<number, string> {
  const todayStart = startOfToday();
  const seen = new Set<number>();
  const out = new Map<number, string>();
  items.forEach((raw, idx) => {
    const ts = (raw as { ts?: unknown }).ts;
    if (typeof ts !== 'number' || Number.isNaN(ts)) return;
    const day = dayKeyOf(ts);
    if (day >= todayStart || seen.has(day)) return;
    seen.add(day);
    out.set(idx, feedDayLabel(day));
  });
  return out;
}

// Время в подписи автора — строго HH:MM. Дату несёт разделитель дня, подпись отвечает
// только на «во сколько»; относительное «5 мин назад» здесь не нужно: лента — история,
// а не живая очередь.
const FMT_TIME = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' });
export function authorTimeLabel(ts?: number | null): string | null {
  if (ts === null || ts === undefined) return null;
  const d = new Date(ts);
  if (isNaN(d.getTime())) return null;
  return FMT_TIME.format(d);
}
