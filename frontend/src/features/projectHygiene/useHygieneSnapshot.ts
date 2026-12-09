// Стор снимка «Гигиена диска» и хук его чтения.
//
// Снимок (GET /api/admin/hygiene) — единственный источник данных панели и точки
// рельса: своего кэша, кроме этого стора, фича не заводит (контракт шага).
// Стор живёт в модуле, потому что геттер indicator манифеста читает его ВНЕ React
// (образец — стор engine-stats у «Фермы», features/localModel/useLocalModelWatcher.ts):
// точка горит и при закрытой панели, а хук-сторож страницы перерисовывает рельс
// при смене снимка.
//
// Опрос: пока scan.state === 'running' — раз в 5 секунд, дальше — перестаёт
// (контракт шага). Снапшот бэка приходит синхронно (POST /scan исполняет обход
// сам), но контракт уже предполагает очередь: если бэк вернёт state 'running',
// опрос подхватит завершение.

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { hygieneApi } from './api';
import type { HygieneScanResult, HygieneSnapshot } from './types';

// Период опроса, пока скан в работе (контракт шага: раз в 5 с)
export const HYGIENE_POLL_MS = 5_000;

let _snapshot: HygieneSnapshot | null = null;
const _subs = new Set<() => void>();

export function getHygieneSnapshot(): HygieneSnapshot | null { return _snapshot; }

export function setHygieneSnapshot(v: HygieneSnapshot | null): void {
  if (_snapshot === v) return;
  _snapshot = v;
  _subs.forEach(fn => fn());
}

export function subscribeHygieneSnapshot(fn: () => void): () => void {
  _subs.add(fn);
  return () => { _subs.delete(fn); };
}

// Ответ POST /scan в форму снимка: в нём нет режима, диска и истории — они
// остаются от прежнего снимка; categories/projects/scan — свежие. Поля источника
// (S12/S13) скан не меняет — переносим из прежнего снимка.
export function mergeScanResult(prev: HygieneSnapshot | null, r: HygieneScanResult): HygieneSnapshot {
  return {
    mode: prev?.mode ?? 'Off',
    disk: prev?.disk ?? null,
    lastPass: prev?.lastPass ?? null,
    nextPass: prev?.nextPass ?? null,
    pauseUntil: prev?.pauseUntil ?? null,
    categories: r.categories,
    projects: r.projects,
    scan: { state: r.state, trigger: r.trigger },
    configMode: prev?.configMode,
    modeSource: prev?.modeSource,
    pauseSource: prev?.pauseSource,
    settingsUpdatedAt: prev?.settingsUpdatedAt,
    settingsUpdatedBy: prev?.settingsUpdatedBy,
  };
}

// Номер запроса снимка: каждый GET /status занимает номер при старте. Ответ
// применяется, только пока не начат более новый запрос — гонка «старый ответ
// перезаписал новый»: опрос, начатый до сброса настроек (DELETE), может прийти
// после refresh по сбросу; такой ответ устарел и в стор не ложится.
let _reqSeq = 0;

// Чтение снимка с номером запроса. Возвращает ответ сервера даже когда он
// устарел (не применён к стору) — вызывающему важно знать, что связь была.
export async function fetchSnapshot(): Promise<HygieneSnapshot | null> {
  const seq = ++_reqSeq;
  const s = await hygieneApi.status();
  if (seq < _reqSeq) return s;
  setHygieneSnapshot(s);
  return s;
}

// Текст ошибки для баннера панели: сообщение из тела ошибки бэка, иначе — общее
function errorMessage(e: unknown): string {
  const err = e as { body?: { detail?: string }; message?: string } | null;
  return err?.body?.detail || err?.message || 'Не удалось получить данные гигиены';
}

// Хук снимка: подписка на стор + загрузка при монтировании + опрос, пока скан
// в работе. Вызывается на странице-стороже (только админ) и в самой панели.
// Не-админу хук молчит: админских ручек он не спрашивает (403 ему не нужен).
export function useHygieneSnapshot(isAdmin: boolean): {
  snapshot: HygieneSnapshot | null;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<HygieneSnapshot | null>;
} {
  const snapshot = useSyncExternalStore(subscribeHygieneSnapshot, getHygieneSnapshot, getHygieneSnapshot);
  const [loading, setLoading] = useState(() => _snapshot === null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async (): Promise<HygieneSnapshot | null> => {
    try {
      const s = await fetchSnapshot();
      setError(null);
      setLoading(false);
      return s;
    } catch (e) {
      setError(errorMessage(e));
      setLoading(false);
      return null;
    }
  }, []);

  useEffect(() => {
    if (!isAdmin) return;
    let cancelled = false;
    let timer: number | null = null;
    const poll = async (): Promise<void> => {
      try {
        const s = await fetchSnapshot();
        if (cancelled) return;
        setError(null);
        setLoading(false);
        // Опрос живёт, пока скан в работе; закончился — замираем на свежем снимке.
        // s может быть null (бэк отдал пустой ответ) — опрос тогда не продолжается.
        if (s?.scan?.state === 'running') timer = window.setTimeout(() => { void poll(); }, HYGIENE_POLL_MS);
      } catch (e) {
        if (cancelled) return;
        setError(errorMessage(e));
        setLoading(false);
      }
    };
    void poll();
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [isAdmin]);

  return { snapshot, loading, error, refresh };
}