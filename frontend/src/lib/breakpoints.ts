import { useEffect, useState } from 'react';

// Единый порог мобильной раскладки для всего приложения.
// Ширина ≤ MOBILE_MAX → одноколоночная мобильная раскладка (сайдбар в шторке
// каркаса Г, навигация — таббар внизу), выше — двухпанельная (планшет/десктоп).
// Потребители берут только этот токен (MOBILE_MAX / MOBILE_QUERY / useIsMobile /
// useWindowWidth-сравнения): собственных чисел у порога нет — сведение к единому
// источнику (docs/tablet-layout-decision.md §6, волна 4 задачи 5a4290e4).
//
// Значение 640 (не 600 и не 700) выбрано из зазора между границами двух складных.
// Снизу — полоса Galaxy Z Fold 8 в развороте: 570–620 CSS по расчёту
// (docs/design/target-devices.md); порог обязан быть ≥ 620, чтобы вся полоса жила
// в мобильной зоне и складывание/разворот, поворот и хром браузера не
// перещёлкивали версии оболочки — при пороге 600 устройство лежало прямо на
// границе (по расчёту ~616 — одна сторона, при живом DPR ~570 — другая).
// Сверху — Galaxy Z Fold 7: 673px CSS живым замером; именно эта цифра была
// основанием снизить порог с 699 до 600 (решение 4150c038a) и остаётся
// границей, выше которой порог не ставит: 673 — десктопная раскладка.
// Продуктовое решение — 640 (доработка по возврату ревью 34f9dcf5): в зазоре
// 621–672 порог не касается ни одного устройства (сторож —
// lib/breakpoints.test.ts: 620 и 673).
// Обычные телефоны в портрете (<500) и Fold в сложенном виде остаются мобильными.
// Полноценная планшетная ветка — отдельная задача после мержа M2.
export const MOBILE_MAX = 640;
export const MOBILE_QUERY = `(max-width: ${MOBILE_MAX}px)`;

// Порог планшета: ≤ TABLET_MAX — компактные десктоп-раскладки (иконки без подписей,
// упрощённые сетки), выше — полный десктоп. Единый источник вместо хардкодов 1024/1200.
export const TABLET_MAX = 1199;
export const TABLET_QUERY = `(max-width: ${TABLET_MAX}px)`;

// Нижняя граница ШИРОКОГО планшета: [TABLET_WIDE_MIN, TABLET_MAX] — формально ещё
// планшет, но места там столько же, сколько на узком десктопе, и компактные ветки
// раскладки только вредят.
//
// Полоса MOBILE_MAX+1 … TABLET_MAX (641–1199) задумывалась под планшет в районе
// 700–800, а под неё попадает и MatePad 11.5 S с его 1120 CSS (замер, см.
// docs/design/target-devices.md) — до TABLET_MAX ему не хватает 79px, и он
// получал мобильную механику: шапка чата шире
// колонки сообщений на 37px с каждой стороны, гит-бар свёрнут по умолчанию, панель
// поверх контента. Это не три бага, а один порог, применённый к экрану, для которого
// он не задумывался.
//
// 1000, потому что боковая панель в потоке — COL_DEFAULT = 340: контенту остаётся
// 660, и это ещё полноценная двухпанельная работа. Ниже — панель начинает
// доминировать, и компактные ветки снова правы.
export const TABLET_WIDE_MIN = 1000;

// Панели генерации («Картинки», «Звук») стоят колонкой в потоке до этой ширины окна, а не
// ящиком поверх ленты: ящик закрывал композер с кнопкой запуска. Ниже — шторка каркаса
// у полосы над полем ввода (макет image-editor-v4-panel: 800 = колонка 320 + лента 420).
export const GEN_PANEL_INLINE_MIN = 800;

// Максимальная доля ширины окна, которую боковая панель может занять в потоке.
// Больше — панель открывается оверлеем (drawer), не двигая контент. На панели
// шириной `w` это даёт порог окна `w / PANEL_INLINE_MAX_SHARE`.
//
// Треть, а не 0.3: доля 0.3 считалась от панели 300px (порог ~1000px), но панель
// давно шире — COL_DEFAULT = 340, и порог незаметно уехал на 1133px. MatePad 11.5 S
// с его 1120 не дотягивал ТРИНАДЦАТИ пикселей и получал drawer поверх чата при
// полностью пустой правой половине экрана. Треть возвращает панели 340 порог 1020
// и заодно перестаёт зависеть от того, помнит ли кто-то про связь двух чисел.
// Широкие панели доля по-прежнему держит: COL_MAX = 560 уйдёт в поток только с 1680.
export const PANEL_INLINE_MAX_SHARE = 1 / 3;

// matchMedia или null, если его нет. Статический рендер (renderToStaticMarkup в тестах,
// jsdom/happy-dom без полифилла) даёт window без matchMedia — хук не должен падать,
// чтобы любой примитив с ним оставался рендерибельным вне браузера.
function mediaQuery(query: string): MediaQueryList | null {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(query)
    : null;
}

// Реактивный флаг «мобильная раскладка» (matchMedia, обновляется при resize/повороте).
export function useIsMobile(): boolean {
  const [m, setM] = useState(() => mediaQuery(MOBILE_QUERY)?.matches ?? false);
  useEffect(() => {
    const mq = mediaQuery(MOBILE_QUERY);
    if (!mq) return;
    // Читаем mq.matches, а не e.matches: обработчик может быть вызван без события
    // (поддельный matchMedia в тестах будит слушателей без аргумента). При реальном
    // change-событии mq.matches уже актуально — поведение в проде не меняется.
    const h = () => setM(mq.matches);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- подписка matchMedia: синхронизация начального значения
    setM(mq.matches);
    mq.addEventListener('change', h);
    return () => mq.removeEventListener('change', h);
  }, []);
  return m;
}

// Основной указатель — палец или стилус, наведения нет. Отдельно от ширины: планшет
// бывает шире ноутбука, а узкая панель на десктопе остаётся мышиной. Нужен там, где
// действие показывается по наведению: на таком устройстве состояния hover не бывает
// вовсе, и кнопка просто недостижима.
export const COARSE_QUERY = '(pointer: coarse)';
export function useIsTouch(): boolean {
  const [t, setT] = useState(() => mediaQuery(COARSE_QUERY)?.matches ?? false);
  useEffect(() => {
    const mq = mediaQuery(COARSE_QUERY);
    if (!mq) return;
    // См. комментарий в useIsMobile: читаем mq.matches, обработчик может не получить событие.
    const h = () => setT(mq.matches);
    setT(mq.matches);
    mq.addEventListener('change', h);
    return () => mq.removeEventListener('change', h);
  }, []);
  return t;
}

// Текущая ширина окна — для мест, где нужен не только флаг, но и само значение
// (например, отдельный порог планшета).
export function useWindowWidth(): number {
  const [w, setW] = useState(() => (typeof window !== 'undefined' ? window.innerWidth : 0));
  useEffect(() => {
    const h = () => setW(window.innerWidth);
    window.addEventListener('resize', h);
    return () => window.removeEventListener('resize', h);
  }, []);
  return w;
}
