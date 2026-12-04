// Режим ленты карточек «Квоты и деньги» (Ф3, макет spend-provider-card-2026-12 §«Компактный
// режим», вопрос 13): режим всей вкладки (compact/full) и множество развёрнутых карточек
// живут в localStorage на устройстве. По умолчанию всё свёрнуто.
//
// Конкурентность (localStorage — общее состояние устройства, две вкладки и два смонтированных
// экземпляра пишут одни и те же ключи):
//   • последняя запись побеждает;
//   • чтение в момент действия: toggleExpanded читает СВЕЖИЙ набор из хранилища и меняет
//     только свой ключ — чужой набор не затирается до собственной записи (снимок в
//     инициализаторе всей ленты так не умеет);
//   • битое/чужое значение ({, неизвестный режим, не-массив) → compact и пустой набор,
//     исключение наружу не выходит;
//   • отказ хранилища (QuotaExceededError, запрещённый доступ) → режим живёт в памяти.
import { useCallback, useState } from 'react';

export type CardViewMode = 'compact' | 'full';

export const MODE_KEY = 'spend-cards-mode';
export const EXPANDED_KEY = 'spend-cards-expanded';

// Чтение в момент действия: каждый вызов берёт актуальное значение из хранилища,
// а не снимок первого рендера. Любая ошибка доступа или разбора → дефолт.
function readMode(): CardViewMode {
  try {
    return localStorage.getItem(MODE_KEY) === 'full' ? 'full' : 'compact';
  } catch {
    return 'compact';
  }
}

function readExpanded(): Set<string> {
  try {
    const raw = localStorage.getItem(EXPANDED_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((x): x is string => typeof x === 'string'));
  } catch {
    return new Set();
  }
}

// Запись: отказ хранилища глотается — состояние живёт в памяти хука, карточка не падает
function writeMode(mode: CardViewMode): void {
  try { localStorage.setItem(MODE_KEY, mode); } catch { /* хранилище отказало — живём в памяти */ }
}

function writeExpanded(set: Set<string>): void {
  try { localStorage.setItem(EXPANDED_KEY, JSON.stringify([...set])); } catch { /* как выше */ }
}

export interface CardViewModeApi {
  mode: CardViewMode;
  setMode: (mode: CardViewMode) => void;
  // Карточка развёрнута: режим ленты full — всегда; иначе — по множеству устройства
  isExpanded: (key: string) => boolean;
  toggleExpanded: (key: string) => void;
}

export function useCardViewMode(): CardViewModeApi {
  const [mode, setModeState] = useState<CardViewMode>(readMode);
  const [expanded, setExpanded] = useState<Set<string>>(readExpanded);

  const setMode = useCallback((next: CardViewMode) => {
    writeMode(next);
    setModeState(next);
  }, []);

  const toggleExpanded = useCallback((key: string) => {
    // Читаем СВЕЖИЙ набор: другая вкладка (или второй экземпляр ленты) могла записать
    // свой — наша запись меняет только этот ключ и не затирает чужие
    const next = readExpanded();
    if (next.has(key)) next.delete(key); else next.add(key);
    writeExpanded(next);
    setExpanded(next);
  }, []);

  const isExpanded = useCallback(
    (key: string) => mode === 'full' || expanded.has(key),
    [mode, expanded],
  );

  return { mode, setMode, isExpanded, toggleExpanded };
}