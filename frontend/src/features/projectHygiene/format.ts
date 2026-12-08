// Чистые функции панели «Гигиена диска»: точка и подсказка рельса, форматтеры
// чисел и дат. Точка и подсказка — по образцу standDot/standHint
// (features/localModel/format.ts): геттер indicator манифеста читает их ВНЕ React,
// из последнего снимка S4; живой скан не запускается.

import type { HygieneSnapshot } from './types';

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