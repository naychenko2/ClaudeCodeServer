// Стор состояния скана и хук его чтения (S16).
//
// Скан — долгий POST /scan (минуты на большом парке): локальный useState
// панели терял индикатор при сворачивании рельса и размонтировании, хотя
// серверный обход всё ещё шёл, а повторное открытие панели показывало
// «просто» без признака работы. Стор живёт в модуле (образец — стор снимка
// в useHygieneSnapshot.ts): промис POST и состояние «начат в / прошло N с»
// переживают перемонтирование — вернувшись в панель, человек видит честный
// прогресс, а не пустоту.
//
// Время — часы клиента (Date.now при клике и на ответе): сервер время начала
// скана не отдаёт, выдуманного времени в строке нет.

import { useEffect, useState, useSyncExternalStore } from 'react';
import { hygieneApi } from './api';
import { fetchSnapshot, getHygieneSnapshot, mergeScanResult, setHygieneSnapshot } from './useHygieneSnapshot';

// Состояние скана: running — POST в полёте; done — ответ получен, снимок
// смержен; error — запрос упал. startedAt/finishedAt — часы клиента (мс).
export interface HygieneScanProgress {
  state: 'running' | 'done' | 'error';
  startedAt: number;
  finishedAt: number | null;
  error: string | null;
}

let _progress: HygieneScanProgress | null = null;
// Защита от двойного клика: state обновляется асинхронно, два клика до
// перерисовки читают один и тот же false — блокируем рефом, не состоянием
// (образец — busyScanRef прежней панели)
let _running = false;
const _subs = new Set<() => void>();

export function getScanProgress(): HygieneScanProgress | null { return _progress; }

export function subscribeScanProgress(fn: () => void): () => void {
  _subs.add(fn);
  return () => { _subs.delete(fn); };
}

function setProgress(p: HygieneScanProgress | null): void {
  _progress = p;
  _subs.forEach(fn => fn());
}

// Сброс для тестов: стор — модульная переменная и живёт между тестами файла
export function resetScanProgress(): void {
  _running = false;
  setProgress(null);
}

// Текст ошибки скана для баннера панели: сообщение из тела ошибки бэка,
// иначе — общее (тот же разбор, что у ошибки чтения снимка)
function scanErrorMessage(e: unknown): string {
  const err = e as { body?: { detail?: string }; message?: string } | null;
  return err?.body?.detail || err?.message || 'Скан не удался — см. логи сервера';
}

// «Сканировать»: POST /scan → ответ в стор снимка → GET-обновление (режим,
// диск и история в ответе скана не приходят). Промис живёт в модуле:
// сворачивание рельса во время скана результат не теряет.
export function startScan(): void {
  if (_running) return;
  _running = true;
  const startedAt = Date.now();
  setProgress({ state: 'running', startedAt, finishedAt: null, error: null });
  void (async () => {
    try {
      const r = await hygieneApi.scan();
      setHygieneSnapshot(mergeScanResult(getHygieneSnapshot(), r));
      _running = false;
      setProgress({ state: 'done', startedAt, finishedAt: Date.now(), error: null });
      // GET-обновление — best effort: инвентарь уже смержен из ответа скана,
      // упавший refresh не делает завершённый скан ошибкой
      try { await fetchSnapshot(); } catch { /* снимок уже свежий */ }
    } catch (e) {
      _running = false;
      setProgress({ state: 'error', startedAt, finishedAt: Date.now(), error: scanErrorMessage(e) });
    }
  })();
}

// Хук: подписка на стор + тик раз в секунду, пока скан в работе — «прошло
// N с» обновляется само, без внешнего повода.
export function useHygieneScan(): {
  progress: HygieneScanProgress | null;
  running: boolean;
  start: () => void;
} {
  const progress = useSyncExternalStore(subscribeScanProgress, getScanProgress, getScanProgress);
  const running = progress?.state === 'running';
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!running) return;
    const t = window.setInterval(() => setTick(x => x + 1), 1000);
    return () => window.clearInterval(t);
  }, [running]);
  return { progress, running, start: startScan };
}
