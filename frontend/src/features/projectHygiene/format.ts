// Чистые функции панели «Гигиена диска»: точка и подсказка рельса, форматтеры
// чисел и дат. Точка и подсказка — по образцу standDot/standHint
// (features/localModel/format.ts): геттер indicator манифеста читает их ВНЕ React,
// из последнего снимка S4; живой скан не запускается.

import type { HygieneCategoryEntry, HygieneSnapshot } from './types';
import type { HygieneScanProgress } from './useHygieneScan';

const GB = 1024 ** 3;

// Порог янтарной точки рельса (макет §4): кандидатов набралось ≥ 50 ГБ
export const CANDIDATES_WARN_GB = 50;

// Объём кандидатов: сумма размеров деревьев с решением, отличным от Skip
export function candidatesBytes(s: HygieneSnapshot | null): number {
  if (!s) return 0;
  let sum = 0;
  for (const p of s.projects) {
    for (const t of p.trees) {
      if (t.decision !== 'Skip') sum += t.sizeBytes;
    }
  }
  return sum;
}

// Точка состояния на значке рельса: КРАСНАЯ — свободного места ниже порога
// (важнее накопившегося объёма), ЯНТАРНАЯ — кандидатов ≥ 50 ГБ, иначе точки нет.
// Снимка ещё нет или он не прочитался — точки нет (выдумывать нечем).
export function hygieneDot(s: HygieneSnapshot | null): 'danger' | 'warning' | null {
  if (!s) return null;
  if (s.disk?.belowThreshold) return 'danger';
  if (candidatesBytes(s) >= CANDIDATES_WARN_GB * GB) return 'warning';
  return null;
}

// Подсказка рельса одной строкой: «Свободно 78 ГБ · можно освободить ≈386 ГБ».
// «≈» — объём кандидатов оценочный (снимок инвентаря мерит с бюджетом).
export function hygieneHint(s: HygieneSnapshot | null): string | null {
  if (!s?.disk) return null;
  const free = Math.round(s.disk.freeBytes / GB);
  const cand = Math.round(candidatesBytes(s) / GB);
  return `Свободно ${free} ГБ · можно освободить ≈${cand} ГБ`;
}

// Короткий статус пункта мобильного меню «⋯ Ещё» (макет §4): тон и текст той же
// точки, что на рельсе — индикаторы не могут разойтись. В норме — null.
export function hygieneMenuStatus(s: HygieneSnapshot | null): { text: string; tone: 'danger' | 'warning' } | null {
  const dot = hygieneDot(s);
  if (dot === 'danger') return { text: 'мало места', tone: 'danger' };
  if (dot === 'warning') return { text: 'можно освободить', tone: 'warning' };
  return null;
}

// Объём в ГБ с запятой как разделителем (русская локаль без зависимости от ICU):
// «4,1 ГБ», целые — без хвоста («87 ГБ», как в макете). Мелкие объёмы — в МБ.
export function formatBytes(bytes: number): string {
  if (bytes >= GB) {
    const v = bytes / GB;
    const s = Number.isInteger(v) ? String(v) : v.toFixed(1).replace('.', ',');
    return `${s} ГБ`;
  }
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} МБ`;
  return `${bytes} Б`;
}

// Целые ГБ без хвоста: «78 ГБ»
export function formatGb(bytes: number): string {
  return `${Math.round(bytes / GB)} ГБ`;
}

// Когда: «07.12, 03:14» — дата и время прохода/окна
export function formatWhen(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}, ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// Триггер прохода человеческим текстом (макет §5): неизвестный — как есть
export function triggerLabel(trigger: string | null | undefined): string {
  switch (trigger) {
    case 'night': return 'ночное окно';
    case 'week': return 'ночное окно (воскресенье)';
    case 'manual': return 'вручную';
    case 'threshold': return 'порог диска';
    case 'merge': case 'feature': return 'после мержа';
    case 'startup': return 'запуск сервера';
    default: return trigger ?? '—';
  }
}

// Режим категории пилюлей: подпись и фон/текст-токены рисует панель
export function categoryModeLabel(mode: string): string {
  switch (mode) {
    case 'Auto': return 'авто';
    case 'ByButton': return 'по кнопке';
    case 'Observe': return 'наблюдаем';
    case 'NotOurs': return 'не наша';
    default: return mode;
  }
}

// Режим категории чистится ли она по кнопке (Auto и ByButton — да; Observe и
// NotOurs — нет: у них в панели нет действия)
export function categoryCleanable(mode: string): boolean {
  return mode === 'Auto' || mode === 'ByButton';
}

// ===== Лёгкая панель v2 (S10): строка состояния, три числа, полоса =====

// S25: два разных обещания — план и инвентарь. План «Почистить» (POST /plan →
// /clean) исполняет только решения по деревьям: категории 1 и 2 реестра. Прежняя
// сумма «авто + по кнопке» обещала 43 ГБ там, где план давал 0: категории 3–11
// исполнитель не трогает вовсе. Плитка показывает то, что реально уберёт план.
const PLAN_CATEGORY_IDS = new Set([1, 2]);

export function planTotals(s: HygieneSnapshot | null): { bytes: number; count: number } {
  if (!s) return { bytes: 0, count: 0 };
  let bytes = 0;
  let count = 0;
  for (const c of s.categories) {
    if (PLAN_CATEGORY_IDS.has(c.id)) { bytes += c.bytes; count += c.count; }
  }
  return { bytes, count };
}

// Всего хвостов на диске: сумма инвентаря по чистимым режимам плюс артефакты
// заблокированных деревьев (категория 15) — всё измеренное как хвосты. Часть
// из них план не берёт: пояснение — в подписях строк категорий
// (categoryCleanerNote), чтобы число не читалось как обещание кнопки.
export function inventoryTotals(s: HygieneSnapshot | null): { bytes: number; count: number } {
  if (!s) return { bytes: 0, count: 0 };
  let bytes = 0;
  let count = 0;
  for (const c of s.categories) {
    if (categoryCleanable(c.mode) || c.id === 15) { bytes += c.bytes; count += c.count; }
  }
  return { bytes, count };
}

// Кто убирает категорию (S25): исполнитель бэка трогает только решения по деревьям
// (категории 1, 2 — план и ночной проход), /tmp (5) — ночной/дисковый проход;
// остальные хвосты инвентарь только измеряет. Маппинг по id реестра
// HygieneCategories (backend/ClaudeHomeServer/Services/Hygiene/HygieneInventory.cs):
// id стабильны, реестр дополняется только в конец. null — подпись не нужна:
// категории 1, 2 берутся планом, 12, 13 — режим «наблюдаем» говорит сам за себя.
const CATEGORY_CLEANER_NOTES: Record<number, string> = {
  3: 'только измерение',
  4: 'только измерение',
  5: 'чистится ночным проходом',
  6: 'только измерение',
  7: 'только измерение',
  8: 'только измерение',
  9: 'только измерение',
  10: 'только измерение',
  11: 'только измерение',
  15: 'кнопка не берёт: деревья заняты',
};

export function categoryCleanerNote(cat: HygieneCategoryEntry): string | null {
  return CATEGORY_CLEANER_NOTES[cat.id] ?? null;
}

// Полоса диска: ширина заливки и отметка порога — проценты ПОЛНОГО объёма
// (totalBytes в снимке с S9). Полоса не рисуется, если объёма нет или данные
// бессмысленны (totalBytes отсутствует/0/отрицателен либо меньше freeBytes —
// бэк не отдал поле на нестандартной ФС): врать шкалой и не показывать
// «занято 100%» нельзя. Подпись — для screen reader: «Свободно X из Y ГБ, порог Z ГБ».
export function diskBar(s: HygieneSnapshot | null): { fillPct: number; markPct: number; ariaLabel: string } | null {
  const d = s?.disk;
  // !(totalBytes > 0) ловит и 0, и undefined, и NaN — поле могло не прийти
  if (!d || !(d.totalBytes > 0) || d.totalBytes < d.freeBytes) return null;
  const clamp = (v: number): number => Math.max(0, Math.min(100, v));
  return {
    fillPct: clamp((d.freeBytes / d.totalBytes) * 100),
    markPct: clamp((d.minFreeGb * GB / d.totalBytes) * 100),
    ariaLabel: `Свободно ${formatGb(d.freeBytes)} из ${formatGb(d.totalBytes)}, порог ${d.minFreeGb} ГБ`,
  };
}

// Относительный простой дерева из lastActivityUtc: «12 дн», «2 мес», «1 г».
// null (висячая запись, каталога нет) — null: панель показывает «—».
export function idleLabel(iso: string | null | undefined, now: number = Date.now()): string | null {
  if (!iso) return null;
  const at = new Date(iso).getTime();
  if (Number.isNaN(at)) return null;
  const days = Math.floor((now - at) / (24 * 60 * 60 * 1000));
  if (days < 0) return 'сегодня';
  if (days < 30) return `${days} дн`;
  if (days < 365) return `${Math.floor(days / 30)} мес`;
  return `${Math.floor(days / 365)} г`;
}

// Короткая дата последнего прохода для числа «Проход»: «06.12»
export function passShort(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}`;
}

// Время «HH:MM» из миллисекунд часов клиента: «начат в 12:34» (S16)
export function formatClock(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// Прошедшее время от момента: «56 с», «3 мин», «1 ч 05 мин» (S16)
export function formatElapsed(fromMs: number, nowMs: number = Date.now()): string {
  const s = Math.max(0, Math.round((nowMs - fromMs) / 1000));
  if (s < 60) return `${s} с`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} мин`;
  return `${Math.floor(m / 60)} ч ${String(m % 60).padStart(2, '0')} мин`;
}

// Строка состояния первого экрана: тон (цвет точки/плашки) и текст.
// Приоритет: скан > нет снимка > пауза > порог диска > DryRun > выключено >
// завершённый скан > включено. Предупреждения (пауза, порог) и режимные строки
// важнее строки завершённого скана: она — временная подсказка «до следующего
// скана», а предупреждение и режим — постоянные состояния, временная подсказка
// не имеет права их прятать (хвосты ревью R-S16, R-S16-м). Снимка нет —
// «Инвентарь ещё не собран» (пустое состояние, не ошибка).
// scan (S16) — стор скана этой страницы: когда клиентский скан известен,
// строка показывает честные часы («начат в HH:MM · прошло N с») и строку
// завершения; без стора (скан с другой вкладки/ночной) — прежний текст.
export function statusLine(
  s: HygieneSnapshot | null,
  scanning: boolean,
  scan?: HygieneScanProgress | null,
): { tone: 'ok' | 'info' | 'warn' | 'bad' | 'muted'; text: string } {
  if (scanning) {
    if (scan?.state === 'running') {
      return {
        tone: 'info',
        text: `Идёт скан, начат в ${formatClock(scan.startedAt)} · прошло ${formatElapsed(scan.startedAt)}`,
      };
    }
    return { tone: 'info', text: 'Идёт проход…' };
  }
  if (!s) return { tone: 'muted', text: 'Инвентарь ещё не собран' };
  if (s.pauseUntil && new Date(s.pauseUntil).getTime() > Date.now()) {
    return { tone: 'warn', text: `Пауза до ${formatWhen(s.pauseUntil)} · проходов не будет` };
  }
  const d = s.disk;
  if (d?.belowThreshold) {
    const deficit = Math.max(0, d.minFreeGb * GB - d.freeBytes);
    return { tone: 'bad', text: `Свободно ниже порога на ${formatGb(deficit)}` };
  }
  if (s.mode === 'DryRun') return { tone: 'info', text: 'Сухой прогон · ночная уборка не удаляет' };
  if (s.mode === 'Off') return { tone: 'muted', text: 'Уборка выключена' };
  // Завершённый в жизни этой страницы скан: понятная строка до следующего скана.
  // Самая низкая важность: предупреждения (пауза, порог) и режимные строки
  // постояннее — завершённый скан не имеет права их прятать до следующего скана
  if (scan?.state === 'done' && scan.finishedAt !== null) {
    return { tone: 'ok', text: `Скан завершён в ${formatClock(scan.finishedAt)}` };
  }
  return { tone: 'ok', text: `Включено · следующий проход ${formatWhen(s.nextPass)}` };
}
