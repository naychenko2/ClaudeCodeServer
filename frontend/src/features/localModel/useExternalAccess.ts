// Опрос вкладки «Доступ» (внешний доступ к локальной модели): ключи площадок + расход +
// имя модели — 30 с, пока вкладка открыта (решение #14 макета
// local-model-external-access-v1: запрос при открытии вкладки, после каждой мутации
// и раз в 30 с, пока вкладка активна; отдельной кнопки «Обновить» нет — она дублировала
// бы поллинг). Расход меняется от чужих запросов, поэтому опрос нужен, а не только
// первичная загрузка.
//
// Паттерн — как useLocalModelMedia/useLocalModelStats: чистый контроллер (тест без
// React) + useSyncExternalStore; таймеры инъектируются (в node-окружении
// window.setInterval возвращает NodeJS.Timeout, а не number — тип id поэтому unknown).
// Снимок кэшируется и пересобирается только при реальном изменении data/loading/error —
// новый объект на каждый вызов getSnapshot дал бы бесконечный ререндер (React #185).

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import {
  createExternalKey, fetchExternalKeys, fetchExternalUsage, fetchLocalModelEngines,
  revokeExternalKey, updateExternalKeyLimits,
  type CreateExternalKeyInput, type ExternalKeyLimits, type ExternalKeyRecord,
  type ExternalUsageRow, type IssuedExternalKey,
} from './api';
import type { ExternalEngineStatus } from './types';

// Интервал опроса: 30 с (решение #14 макета) — достаточный компромисс для админской
// панели: расход меняется от чужих запросов, чаще админских данных не нужно.
export const EXTERNAL_POLL_MS = 30_000;

// Данные одного успешного опроса — всё, что нужно вкладке.
export interface ExternalAccessData {
  keys: ExternalKeyRecord[];
  // Расход по keyId: ручка usage отдаёт массив, вкладке нужен доступ по ключу карточки
  usage: Record<string, ExternalUsageRow>;
  // Имя модели для блока «Подключение» — title основного движка (name === 'main',
  // макет §1). null — список движков ещё не пришёл (скелетон строки).
  modelName: string | null;
  // Статус движка — необязательное поле `engine` в ответе списка ключей (продуктовое
  // умолчание Ф6); бэкенд пока не отдаёт — null, баннер не показывается.
  engine: ExternalEngineStatus | null;
  // Публичный базовый URL сервера (переопределение хоста за прокси, открытый вопрос #6
  // макета); null — хост берётся из window.location.origin.
  publicBaseUrl: string | null;
}

export interface ExternalAccessSnapshot {
  data: ExternalAccessData | null;
  loading: boolean;
  // Причина последнего сбоя — текст сервера (err.message; у HTTP-ошибок request
  // прикрепляет тело 4xx/5xx, в т.ч. 403 «нужны права администратора»). Успех её гасит.
  error: string | null;
}

export interface ExternalAccessPoller {
  setActive(open: boolean, visible: boolean): void;
  getSnapshot(): ExternalAccessSnapshot;
  subscribe(fn: () => void): () => void;
  // Внеочередной опрос (после мутации, «Проверить снова»); работает, пока вкладка активна
  refetch(): void;
  dispose(): void;
}

// Сборка снимка из трёх ручек: ключи (с engine/publicBaseUrl), расход, движки (имя модели).
// Экспортируется — тесты поллера подменяют весь fetch, а тесты сборки — эти три ручки.
export function makeExternalAccessFetch(): () => Promise<ExternalAccessData> {
  return async () => {
    const [keysRes, usage, engines] = await Promise.all([
      fetchExternalKeys(), fetchExternalUsage(), fetchLocalModelEngines(),
    ]);
    const usageMap: Record<string, ExternalUsageRow> = {};
    for (const u of usage) usageMap[u.keyId] = u;
    const main = engines.find(e => e.name === 'main');
    return {
      keys: keysRes.keys,
      usage: usageMap,
      modelName: main?.title?.trim() || null,
      engine: keysRes.engine,
      publicBaseUrl: keysRes.publicBaseUrl,
    };
  };
}

// Чистый контроллер опроса: тест проверяет его без React. Вкладка смонтирована —
// значит открыта (панель рендерит её только при tab === 'external'); видимость вкладки
// браузера паузит опрос так же, как у соседних поллеров.
export function createExternalAccessPoller(
  fetch: () => Promise<ExternalAccessData>,
  intervalMs: number,
  setTimer: (fn: () => void, ms: number) => unknown = (fn, ms) => window.setInterval(fn, ms),
  clearTimer: (id: unknown) => void = (id) => window.clearInterval(id as number),
): ExternalAccessPoller {
  let data: ExternalAccessData | null = null;
  let loading = false;
  let error: string | null = null;
  let active = false;
  let timer: unknown = null;
  let inflight = 0;
  const subs = new Set<() => void>();
  const emit = () => subs.forEach(fn => fn());

  let snapshot: ExternalAccessSnapshot = { data: null, loading: false, error: null };
  const refresh = () => {
    const nextLoading = loading || inflight > 0;
    if (snapshot.data !== data || snapshot.loading !== nextLoading || snapshot.error !== error) {
      snapshot = { data, loading: nextLoading, error };
    }
  };

  const doFetch = () => {
    inflight++;
    refresh();
    fetch().then(d => {
      data = d;
      loading = false;
      error = null; // успех гасит причину: вкладка снова показывает данные
      inflight--;
      refresh();
      emit();
    }).catch((err: unknown) => {
      // Сбой опроса не критичен: показываем последние данные; без данных вкладка
      // объясняет причину (Notice danger с текстом сервера), а не молчит.
      error = err instanceof Error && err.message ? err.message : 'Не удалось загрузить ключи';
      inflight--;
      loading = false;
      refresh();
      emit();
    });
  };

  return {
    setActive(open, visible) {
      const want = open && visible;
      if (want === active) return;
      active = want;
      if (timer !== null) { clearTimer(timer); timer = null; }
      if (want) {
        if (data === null) loading = true;
        refresh();
        doFetch();
        timer = setTimer(() => doFetch(), intervalMs);
      }
    },
    getSnapshot() { return snapshot; },
    subscribe(fn) { subs.add(fn); return () => { subs.delete(fn); }; },
    refetch() { if (active) doFetch(); },
    dispose() { if (timer !== null) clearTimer(timer); timer = null; active = false; },
  };
}

// Хук вкладки: опрос, пока вкладка смонтирована (она монтируется только открытой)
// и вкладка браузера видима; остановка при размонтировании, без утечек таймеров.
// Мутации возвращают ответ и обновляют список (решение #14: «после каждой мутации»);
// ошибку пробрасывают вызывающему — модалка показывает её текстом внутри себя.
export function useExternalAccess(): ExternalAccessSnapshot & {
  refresh: () => void;
  createKey: (input: CreateExternalKeyInput) => Promise<IssuedExternalKey>;
  updateLimits: (id: string, limits: ExternalKeyLimits) => Promise<ExternalKeyRecord>;
  revokeKey: (id: string) => Promise<void>;
} {
  const [poller] = useState(() => createExternalAccessPoller(makeExternalAccessFetch(), EXTERNAL_POLL_MS));

  const snap = useSyncExternalStore(
    cb => poller.subscribe(cb),
    () => poller.getSnapshot(),
    () => poller.getSnapshot(),
  );

  const refresh = useCallback(() => poller.refetch(), [poller]);

  useEffect(() => {
    const visible = () => document.visibilityState === 'visible';
    poller.setActive(true, visible());
    const onVis = () => poller.setActive(true, visible());
    document.addEventListener('visibilitychange', onVis);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      poller.setActive(false, false);
      poller.dispose();
    };
  }, [poller]);

  const createKey = useCallback(async (input: CreateExternalKeyInput): Promise<IssuedExternalKey> => {
    const issued = await createExternalKey(input);
    poller.refetch(); // список обновляется после мутации (решение #14)
    return issued;
  }, [poller]);

  const updateLimits = useCallback(async (id: string, limits: ExternalKeyLimits): Promise<ExternalKeyRecord> => {
    const record = await updateExternalKeyLimits(id, limits);
    poller.refetch();
    return record;
  }, [poller]);

  const revokeKey = useCallback(async (id: string): Promise<void> => {
    await revokeExternalKey(id);
    poller.refetch();
  }, [poller]);

  return { ...snap, refresh, createKey, updateLimits, revokeKey };
}