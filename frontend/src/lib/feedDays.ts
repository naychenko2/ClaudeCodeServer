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

// Карта ленты «индекс первого элемента прошлого дня → подпись разделителя». Элементы без
// ts (старая история) пропускаются: без времени нельзя сказать, к какому дню они относятся.
// Тип параметра — object, а не { ts }: у половины вариантов ChatItem поля ts нет вовсе,
// и строгий тип отбрасывал бы весь union; здесь читается только ts, остальное не нужно.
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
