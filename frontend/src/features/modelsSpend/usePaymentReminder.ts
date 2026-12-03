// Данные и состояния полосы-напоминания об оплате (макет spend-payment-reminder.md §8):
// опрос лёгкого scope=reminder, кэш последнего успеха в localStorage, деградация при
// ошибке. Гейт роли — снаружи (полосу монтируем только админу): не-админу даже запрос
// не уходит. Всё под `alive`, счётчиком поколения и эпохой сессии: поздний ответ
// устаревшего запроса, размонтированного хука или завершённой выходом сессии не пишет
// ни состояние, ни кэш.

import { useCallback, useEffect, useRef, useState } from 'react';
// Клиент зовём напрямую из features/spend: в lib/api.ts ключ api.plans занят
// доменом «карта плана» (features/plan, его spread идёт позже spendApi), поэтому
// api.usage.plans.* через api недоступен; lib/api.ts по задаче не трогаем
import { spendApi } from '../spend/api';
import { readStoredUserId } from '../../lib/offline';
import { onLogoutReset } from '../../lib/logoutReset';
import {
  cacheFresh, parseCache, reminderCacheKey, shouldApply, visibleDue,
  type ReminderCache,
} from './paymentReminder';
import { PLANS_MUTATED_EVENT } from './plansEvents';
import type { ReminderDue } from '../spend/types';

const REFRESH_MS = 15 * 60_000;      // плановый опрос — раз в 15 минут
const VISIBILITY_MIN_MS = 5 * 60_000; // возврат в видимую вкладку — если прошло ≥5 минут

export interface PaymentReminderData {
  due: ReminderDue[]; // только видимые строки (daysUntil ≤ 1) — их отбирает visibleDue
  fromCache: boolean; // показ из кэша (подпись «данные на HH:MM» — cacheCaption по asOf)
  // Момент расчёта ответа (ISO UTC): живого или кэша — из него строится подпись кэша
  asOf: string;
}

export interface PaymentReminderHandle {
  data: PaymentReminderData | null;
  // Внеочередной опрос после подтверждённой оплаты (макет §8)
  refresh: () => void;
}

// Ошибку запроса читаем по attached status (как isConflict в lib/offline.ts):
// 403 — не админ или доступ снят: опрос прекращаем полностью
function isForbidden(e: unknown): boolean {
  return (e as { status?: number } | null)?.status === 403;
}

// Последний ключ кэша, принадлежащий владельцу этой вкладки: регистрируется при
// определении владельца, а не только при записи — вкладка, которая только читала
// сохранённый кэш, тоже читатель его данных: данные оплат владельца не должны
// пережить выход (F2-фронт, вердикт cc7a2728 п.1). К моменту runLogoutResets App уже
// очистил владельца в storage — ключ не восстановить по месту, поэтому помним его.
// onLogoutReset — та же регистрация, что у сторов модулей (useCharacters): App зовёт
// runLogoutResets на обоих путях выхода (cc-unauthorized и logout), модуль в App не
// импортируется. Снятый доступ (403) чистит ключ сам, в fetchNow.
// Эпоха сессии: поднимается синхронно при выходе. Запрос, начатый до подъёма, принад-
// лежит завершённой сессии: его поздний ответ не должен писать ни состояние, ни кэш —
// ни текущего, ни прежнего владельца (F3-фронт, вердикт c56752b1). Счётчик поколения
// локален хуку, а при выходе хук ещё смонтирован и `alive` истинен — поэтому запрет
// держится на уровне сессии, а не компонента.
let sessionEpoch = 0;
let ownedCacheKey: string | null = null;
onLogoutReset(() => {
  sessionEpoch++;
  if (!ownedCacheKey) return;
  try { localStorage.removeItem(ownedCacheKey); } catch { /* хранилище отключено — нечего чистить */ }
  ownedCacheKey = null;
});

export function usePaymentReminder(): PaymentReminderHandle {
  const [data, setData] = useState<PaymentReminderData | null>(null);
  const aliveRef = useRef(true);
  const generationRef = useRef(0);
  const stoppedRef = useRef(false);    // 403: опрос больше не делаем
  const lastFetchRef = useRef(0);      // момент последнего запроса — для порога visibilitychange

  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  const fetchNow = useCallback(() => {
    if (stoppedRef.current) return;
    const generation = ++generationRef.current;
    const epoch = sessionEpoch; // запрос принадлежит этой сессии: выход делает её завершённой
    lastFetchRef.current = Date.now();
    // Кэш — по текущему владельцу вкладки: после смены аккаунта чужой кэш не читается
    // и не затирается; без владельца кэша нет вовсе
    const cacheKey = reminderCacheKey(readStoredUserId());
    // Владелец определён: ключ принадлежит этой вкладке — пишет она его или только
    // читает сохранённый (F2-фронт): при выходе данные владельца не должны остаться
    if (cacheKey) ownedCacheKey = cacheKey;
    void spendApi.plans.reminder().then((res) => {
      if (!aliveRef.current || !shouldApply(generation, generationRef.current) || epoch !== sessionEpoch) return;
      // успех: показываем живые строки и пишем кэш (asOf + due + savedAt — форма макета §8)
      const due = visibleDue(res.due ?? []);
      setData({ due, fromCache: false, asOf: res.asOf ?? '' });
      if (!cacheKey) return;
      const cache: ReminderCache = { asOf: res.asOf, due: res.due ?? [], savedAt: Date.now() };
      try {
        localStorage.setItem(cacheKey, JSON.stringify(cache));
      } catch {
        // квота хранилища — не причина ронять полосу: показ живого ответа остаётся
      }
    }).catch((e) => {
      if (!aliveRef.current || !shouldApply(generation, generationRef.current) || epoch !== sessionEpoch) return;
      if (isForbidden(e)) {
        stoppedRef.current = true;
        // доступ снят: данные прежнего профиля не должны остаться в хранилище
        if (cacheKey) {
          try { localStorage.removeItem(cacheKey); } catch { /* хранилище отключено — нечего чистить */ }
          ownedCacheKey = null;
        }
        setData(null);
        return;
      }
      // ошибка сети: показываем кэш этого владельца, если он свежий (TTL 24 ч); старше — молчим
      const cached = cacheKey ? parseCache(localStorage.getItem(cacheKey)) : null;
      if (cached && cacheFresh(cached.savedAt, Date.now())) {
        setData({ due: visibleDue(cached.due), fromCache: true, asOf: cached.asOf });
      } else {
        setData(null);
      }
    });
  }, []);

  useEffect(() => {
    fetchNow();
    const timer = setInterval(fetchNow, REFRESH_MS);
    const onVisibility = () => {
      if (document.visibilityState !== 'visible') return;
      if (Date.now() - lastFetchRef.current >= VISIBILITY_MIN_MS) fetchNow();
    };
    // Успешная мутация планов в разделе (дефект 58061fc1): внеочередной опрос тем же
    // fetchNow, что и после подтверждения из полосы, — не ждать интервала и порога
    const onPlansMutated = () => fetchNow();
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener(PLANS_MUTATED_EVENT, onPlansMutated);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener(PLANS_MUTATED_EVENT, onPlansMutated);
    };
  }, [fetchNow]);

  return { data, refresh: fetchNow };
}
