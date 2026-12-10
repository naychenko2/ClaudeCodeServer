// Локальный тост (без сервера): показать краткое уведомление в том же стеке, что и
// SignalR-уведомления. NotificationToasts слушает событие 'cc-local-toast'.

import { MOBILE_QUERY } from './breakpoints';

export type ToastKind = 'reminder' | 'claude' | 'info' | 'success' | 'error';

// Скорость ухода тоста. Мобильная строка (primitives.md «Тост») живёт 4 с;
// десктопный стек — прежние 8 с.
export const MOBILE_TOAST_MS = 4000;
export const DESKTOP_TOAST_MS = 8000;

// Мобильная раскладка прямо сейчас (свежий matchMedia, а не состояние компонента:
// pushToast вызывается из подписки и не должен держать устаревший флаг).
// Вне браузера — false.
export function isMobileViewport(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(MOBILE_QUERY).matches
    : false;
}

// Правило списка тостов: на мобиле на экране ОДИН — новый заменяет старый
// (primitives.md «Тост»); десктоп — стек до max, переполнение вытесняет самый старый.
export function nextToastList<T extends { id: number }>(prev: T[], item: T, mobile: boolean, max: number): T[] {
  return mobile ? [item] : [...prev, item].slice(-max);
}

// Через сколько тост уходит сам; null — не уходит никогда (только десктопный sticky).
// Десктопное поведение прежнее: всё уходит через 8 с, кроме закреплённого.
// Мобильное правило «один тост на экране, уходит через 4 с» действует и для закреплённых
// (sticky): закрепление значит «не помечать прочитанным», а не «занимать экран вечно» —
// уведомление вернётся при следующем входе (loadUnreadSticky), пока его не открыли.
// Иначе sticky-уведомление о новой версии CLI висело поверх FAB бессрочно.
// Ошибка на мобиле живёт дольше строки (8 с, как на десктопе) — её успевают прочитать, —
// но не бессрочно (ревью f30bc720): строка стоит на Z.toast поверх полноэкранной шторки,
// и непрозрачная плашка с кнопками перехватывала тапы по футеру шторки навсегда.
// Крестик снимает ошибку раньше срока.
export function autoDismissMs(kind: string, sticky: boolean | undefined, mobile: boolean): number | null {
  if (mobile) return kind === 'error' ? DESKTOP_TOAST_MS : MOBILE_TOAST_MS;
  if (sticky) return null;
  return DESKTOP_TOAST_MS;
}

// Действие внутри тоста: одна кнопка справа от текста («Отменить», «Открыть»…).
// Задан — NotificationToasts рендерит её отдельной строкой под body; не задан —
// тост как раньше, только текст. Колбэк зовётся на клик; повторный показ тоста
// с тем же id нужен самому вызывающему — NotificationToasts id не присваивает.
export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface LocalToast {
  title: string;
  body: string;
  kind?: ToastKind;
  action?: ToastAction;
}

export function showToast(title: string, body: string, kind: ToastKind = 'info', action?: ToastAction) {
  if (typeof window === 'undefined') return;   // вне браузера показывать некому
  window.dispatchEvent(new CustomEvent<LocalToast>('cc-local-toast', {
    detail: { title, body, kind, ...(action ? { action } : {}) },
  }));
}
