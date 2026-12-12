import { useState, useRef, useEffect, useLayoutEffect, useCallback } from 'react';
import type { ChatItem } from '../types';
import { onChatFollow } from '../lib/chatFollow';
import { stickAfterScroll } from '../lib/chatStick';
import { findReturnTicket, isTicketCurrent, consumeReturnTicket, subscribeReturnStore, type ChatReturnTicket } from '../lib/chatReturn';

// Позиция чтения живёт ровно один reload: пишется только при выгрузке страницы
// (pagehide), в sessionStorage (умирает вместе с вкладкой) и потребляется первым же
// открытием чата. Поэтому переключение чатов и возврат в него позже всегда дают конец
// ленты, а случайный F5 возвращает туда, где читали.
const SCROLL_TTL_MS = 5 * 60 * 1000;
// Порог «лента у низа»: запас на дробные пиксели и хвостовые отступы
const BOTTOM_EPS = 80;

// Разовая уборка бессрочных записей прежнего формата (localStorage) — иначе они
// остались бы у пользователей навсегда.
try {
  for (let i = localStorage.length - 1; i >= 0; i--) {
    const k = localStorage.key(i);
    if (k?.startsWith('cc-scroll-')) localStorage.removeItem(k);
  }
} catch { /* localStorage недоступен */ }

// Последняя измеренная высота композера — стартовое значение для следующего чата.
// Иначе лента каждый раз открывается с запасом в 96px, а через кадр композер домеряет
// свои ~180 и область прокрутки ужимается: открытие чата даёт рывок снизу.
let _lastComposerH = 96;

// Человек держит выделение внутри ленты (long-press и маркеры на мобиле): программно
// гнать ленту к низу в этот момент нельзя — позиция уезжает из-под маркеров, а текст,
// занимающий несколько экранов, не удаётся дотянуть. Прилипание догонит, когда выделение снимут.
function hasSelectionIn(el: HTMLElement | null): boolean {
  const sel = window.getSelection();
  if (!el || !sel || sel.isCollapsed || sel.rangeCount === 0) return false;
  return el.contains(sel.getRangeAt(0).commonAncestorContainer);
}

// Скролл-механика ленты чата: прилипание к низу, восстановление позиции чтения
// после перезагрузки страницы, автоскролл в конец при открытии чата, измерение
// высоты плавающего composer и кнопка «вниз».
export function useChatScroll(sessionId: string, items: ChatItem[], isHistoryLoading: boolean, online: boolean, earlierActive = false) {
  const bottomRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  // Внутренний контент-блок ленты — именно он растёт при дорендере (картинки base64,
  // syntax highlight, markdown). Наблюдаем за ним, чтобы держать низ после загрузки истории.
  const contentRef = useRef<HTMLDivElement>(null);
  // Плавающий composer переменной высоты — измеряем, чтобы лента упиралась ровно под него
  const composerWrapRef = useRef<HTMLDivElement>(null);
  const [composerH, setComposerH] = useState(_lastComposerH);
  // Прилипание к низу: автоскролл при новых сообщениях, пока лента «приклеена» к концу.
  // ГЛАВНЫЙ ИНВАРИАНТ: отклеивает ленту жест пользователя (колесо, тач, клавиши,
  // перетаскивание полосы) либо сдвиг вверх мимо низа (scrollIntoView, фокус по Tab —
  // lib/chatStick). Программные сдвиги геометрии — composer домерил свою высоту
  // (96 → 181px, лента ужалась) или лента дорендерилась (подсветка кода, картинки, mermaid) —
  // прилипание не снимают. Раньше снимали: первый же такой сдвиг ронял флаг в false, и весь
  // дальнейший дорендер (в тяжёлом чате — десятки тысяч px) шёл мимо, а лента замирала там,
  // где её застал первый кадр, то есть у начала.
  const atBottomRef = useRef(true);
  const userGestureRef = useRef(false);
  // Был ли последний сдвиг ленты вызван ЖЕСТОМ ПРОКРУТКИ (колесо, тач, навигационные
  // клавиши), а не программным scrollTop = … (восстановление позиции, компенсация prepend,
  // scrollIntoView контрола). Нужен авто-докачке сентинелом (A3-3): программный сдвиг —
  // не действие человека, по нему раннюю страницу не грузим, иначе клик по контролу
  // («подвести кнопку к верху» → IO сработал → локальное раскрытие) даёт лишнюю серверную
  // докачку и разъезжается стартовое окно ленты. mousedown сюда не входит: это может быть
  // клик по контролу, а не перетаскивание полосы; клавиши/колесо/тач — всегда прокрутка.
  const scrollGestureRef = useRef(false);
  const scrollByUserRef = useRef(false);
  const scrollGestureTimerRef = useRef(0);
  // scrollTop прошлого события: сдвиг вверх мимо низа отклеивает и без жеста (lib/chatStick)
  const lastTopRef = useRef(0);
  // Восстановление позиции чтения после reload: храним позицию + высоту ленты per-session.
  const scrollKey = `cc-scroll-${sessionId}`;
  const pendingRestoreRef = useRef<{ top: number; h: number } | null>(null);
  const restoredRef = useRef(false);
  // Возврат по билету (K5, lib/chatReturn): якорь и смещение, выданные уходом из чата.
  // Отличается от pendingRestoreRef тем, что живёт в памяти SPA (не после reload) и
  // ждёт не роста ленты до записи, а появления якоря в ленте. Чужой билет сюда не
  // попадает: reset-эффект берёт только билет ЭТОЙ сессии
  const returnPendingRef = useRef<ChatReturnTicket | null>(null);
  // Потолок, запущенный подпиской билета (S1д2): отменяется при применении/гашении
  // билета, при новом уходе и при размонтировании. Без него потолок билета из
  // подписки жил бы до конца жизни страницы
  const returnCeilingStopRef = useRef<(() => void) | null>(null);
  // Выделение в момент ухода (Q0д, дефект 3): браузер «забывает» выделение под
  // display:none (а окно ленты может вынести узлы из DOM), поэтому range ленты
  // сохраняется при выдаче билета — пока панель ещё видима (уведомление стора
  // синхронно внутри issueReturnTicket, до того как хозяин спрятает контейнер).
  // Сам range в билет НЕ кладётся: стор chatReturn текст не хранит, ссылка живёт
  // в ref этого хука. Поколение выдачи — чтобы повторные уведомления стора
  // (чужой билет, погашение) не перезаписывали снятый range пустым
  const savedRangeRef = useRef<Range | null>(null);
  const savedRangeGenRef = useRef(0);
  // Последний непустой range ленты (Q0д2, дефект 451b43b6): хранится слушателем
  // selectionchange В МОМЕНТ выделения — раньше любого клика ухода. Живого
  // снимка при выдаче билета недостаточно: реальный mousedown по элементу ухода
  // («Панели», строка файла, тап по ссылке в ленте) сбрасывает window.getSelection()
  // ДО выдачи билета, и захват приходит к пустому range. В память попадают только
  // непустые выделения, принадлежащие ленте: композер, шапки и панели — вне
  // ленты, в память не берутся. Схлопывание выделения память не очищает:
  // последний непустой range держится, пока его не сменит новый
  const lastFeedRangeRef = useRef<Range | null>(null);
  // Показывать плавающую кнопку «вниз», когда пользователь отлистал вверх
  const [showScrollDown, setShowScrollDown] = useState(false);
  // Лента сдвинута от начала — шапка приподнимается тенью над уехавшим под неё текстом.
  // Порог в пару пикселей, а не строгий ноль: инерционная прокрутка на тач-устройствах
  // любит замирать чуть ниже начала, и тень мигала бы на каждом касании
  const [scrolled, setScrolled] = useState(false);

  // Сброс состояния при смене сессии. Layout-эффект: скролл выставляется до отрисовки
  // кадра, поэтому лента не успевает мигнуть началом.
  useLayoutEffect(() => {
    atBottomRef.current = true;
    restoredRef.current = false;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- сброс и восстановление позиции скролла при смене сессии
    setShowScrollDown(false);
    // Иначе тень шапки переезжает из прошлого чата в новый
    setScrolled(false);
    // Билет возврата (K5): только для ЭТОЙ сессии. Чужой (в сторе лежит билет
    // другого чата того же хозяина) здесь не находится — чат открывается в конце,
    // как без билета. Погасление — однократное, в applyReturn после применения
    returnPendingRef.current = findReturnTicket(sessionId);
    // Выделение прошлого чата (Q0д) на новый не переносится: снятый range
    // очищается вместе со сменой сессии — и память selectionchange (Q0д2)
    savedRangeRef.current = null;
    lastFeedRangeRef.current = null;
    // Загружаем позицию, оставленную выгрузкой страницы (свежую — протухшую игнорируем:
    // sessionStorage переживает bfcache, а через полчаса возврата лента уже неактуальна)
    let saved: { top: number; h: number } | null = null;
    try {
      const raw = sessionStorage.getItem(scrollKey);
      if (raw) {
        const o = JSON.parse(raw);
        if (o && Number.isFinite(o.top) && Number.isFinite(o.h) && Number.isFinite(o.t)
          && Date.now() - o.t < SCROLL_TTL_MS) saved = { top: o.top, h: o.h };
      }
    } catch { /* недоступен sessionStorage / старый формат */ }
    pendingRestoreRef.current = saved;
    // Конец ленты — состояние по умолчанию в любом случае: и когда сохранённой позиции нет,
    // и пока лента не доросла до сохранённой высоты. Полагаться на эффект автоскролла по
    // items нельзя — вернулись в уже загруженный чат, массив тот же по ссылке, эффект не
    // перезапустится, и лента осталась бы там, где её отлистали.
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    lastTopRef.current = el?.scrollTop ?? 0;
    if (saved == null) return;
    // Запись одноразовая: она валидна ровно для первого открытия чата после reload,
    // дальше чат должен открываться в конце ленты. Стираем макротаском, а не сразу —
    // StrictMode в dev перемонтирует эффект синхронно, и второй проход обязан
    // прочитать ту же запись, иначе восстановление не сработает.
    window.setTimeout(() => {
      try { sessionStorage.removeItem(scrollKey); } catch { /* недоступен sessionStorage */ }
    }, 0);
    // sessionId в зависимостях: билет возврата ищется по нему; меняется ровно
    // вместе со scrollKey, лишнего перезапуска эффект не получает
  }, [scrollKey, sessionId]);

  // Позиция чтения сохраняется только при выгрузке страницы (reload/закрытие вкладки).
  // Уход в другой чат её не пишет — так «вернулся в чат» всегда означает конец ленты.
  useEffect(() => {
    const save = () => {
      const el = scrollRef.current;
      if (!el) return;
      const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_EPS;
      try {
        if (atBottom) sessionStorage.removeItem(scrollKey);
        else sessionStorage.setItem(scrollKey, JSON.stringify({
          top: Math.round(el.scrollTop), h: Math.round(el.scrollHeight), t: Date.now(),
        }));
      } catch { /* недоступен sessionStorage */ }
    };
    window.addEventListener('pagehide', save);
    return () => window.removeEventListener('pagehide', save);
  }, [scrollKey]);

  // Измеряем высоту плавающего composer → задаём нижний отступ ленты (упор ровно под него)
  useEffect(() => {
    const el = composerWrapRef.current;
    if (!el) return;
    const update = () => { _lastComposerH = el.offsetHeight; setComposerH(el.offsetHeight); };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [online]);

  // Единая точка проверки позиции скролла
  const syncScrollState = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_EPS;
    // Отклеиваем от низа живым жестом или сдвигом вверх; приклеиваем обратно сразу, как
    // ленту довели до конца.
    const movedUp = el.scrollTop < lastTopRef.current - 1;
    lastTopRef.current = el.scrollTop;
    atBottomRef.current = stickAfterScroll(atBottomRef.current, { atBottom, gesture: userGestureRef.current, movedUp });
    setShowScrollDown(!atBottom);
    setScrolled(el.scrollTop > 2);
  }, []);

  // Жесты пользователя: пока идёт жест (и 400мс после) сдвиг позиции считаем его волей —
  // только такой сдвиг снимает прилипание к низу.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let timer = 0;
    const mark = () => {
      userGestureRef.current = true;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => { userGestureRef.current = false; }, 400);
    };
    // Жест прокрутки для авто-докачки сентинелом: окно шире, чем у прилипания (400 мс):
    // инерция тача и медленное колесо продолжают двигать ленту после последнего события,
    // и сентинел должен считать такой въезд пользовательским.
    const markScroll = () => {
      scrollGestureRef.current = true;
      window.clearTimeout(scrollGestureTimerRef.current);
      scrollGestureTimerRef.current = window.setTimeout(() => { scrollGestureRef.current = false; }, 1200);
    };
    // Клавиатурная прокрутка идёт мимо ленты (фокуса у неё нет) — слушаем окно, но только
    // навигационные клавиши и не во время набора текста в композере.
    const NAV = ['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown', ' '];
    const onKey = (e: KeyboardEvent) => {
      if (!NAV.includes(e.key)) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      mark();
      markScroll();
    };
    // Тип каждого сдвига фиксируется на самом событии scroll: к моменту колбэка
    // IntersectionObserver жест может уже истечь, а скролл — быть программным.
    const onWheel = () => { mark(); markScroll(); };
    const onTouch = () => { mark(); markScroll(); };
    const onMousedown = () => mark(); // перетаскивание полосы прокрутки
    const onScroll = () => { scrollByUserRef.current = scrollGestureRef.current; };
    el.addEventListener('wheel', onWheel, { passive: true });
    el.addEventListener('touchmove', onTouch, { passive: true });
    el.addEventListener('mousedown', onMousedown);
    el.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('keydown', onKey);
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(scrollGestureTimerRef.current);
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('touchmove', onTouch);
      el.removeEventListener('mousedown', onMousedown);
      el.removeEventListener('scroll', onScroll);
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  // Следим за изменением высоты scroll-контейнера (composer домерился, resize окна,
  // dock expand): область прокрутки ужимается — конец ленты уезжает, и его надо догнать.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      if (atBottomRef.current && pendingRestoreRef.current == null && !hasSelectionIn(el)) el.scrollTop = el.scrollHeight;
      syncScrollState();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [syncScrollState]);

  // Применяем сохранённую позицию, когда лента доросла до сохранённой высоты. Пока не
  // доросла — держим конец ленты: раньше здесь стоял min(top, текущая высота), то есть
  // при неудачном восстановлении (лента не дорастает до записанной высоты) чат так и
  // оставался у начала.
  const applyRestore = useCallback(() => {
    const el = scrollRef.current;
    const pend = pendingRestoreRef.current;
    if (!el || pend == null) return;
    if (el.scrollHeight < pend.h - 50) { el.scrollTop = el.scrollHeight; return; }
    el.scrollTop = Math.min(pend.top, el.scrollHeight - el.clientHeight);
    restoredRef.current = true;
    pendingRestoreRef.current = null;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_EPS;
    atBottomRef.current = atBottom;
    setShowScrollDown(!atBottom);
  }, []);

  // Снимок выделения ленты в момент ухода (Q0д, дефект 3; точка захвата —
  // Q0д2, дефект 451b43b6): сначала ЖИВОЕ выделение (программный клик и выдача
  // в том же таске — range ещё под курсором), иначе — память selectionchange.
  // Реальный mousedown по элементу ухода сбрасывает выделение ДО выдачи
  // билета, и живой снимок к этому моменту пуст — его закрывает
  // lastFeedRangeRef. Хранится сам Range-объект (не текст): при восстановлении
  // те же узлы возвращают ту же подсветку. Выделение ВНЕ ленты (панели,
  // композер) не снимается: возврат в чат его не трогает
  const captureFeedSelection = useCallback(() => {
    savedRangeRef.current = null;
    const el = scrollRef.current;
    const sel = window.getSelection();
    if (!el || !sel || sel.isCollapsed || sel.rangeCount === 0) {
      // Живое выделение пусто — его сбросил mousedown ухода: берём последний
      // непустой range ленты из памяти слушателя selectionchange
      savedRangeRef.current = lastFeedRangeRef.current;
      return;
    }
    const range = sel.getRangeAt(0);
    if (!el.contains(range.commonAncestorContainer)) return;
    savedRangeRef.current = range;
  }, []);

  // Память последнего выделения ленты (Q0д2, дефект 451b43b6): ОДИН слушатель
  // selectionchange на документ — точка захвата раньше сброса выделения любым
  // кликом ухода. Элементы ухода не перечисляются (их набор различается по
  // экранам: «Панели», строка файла, тап по ссылке в ленте) — слушатель ловит
  // сам факт смены выделения, и при выдаче билета range уже в памяти.
  // Принадлежность ленте проверяется здесь же: выделение композера, шапок и
  // панелей в память не попадает. С снятием выделения память остаётся —
  // «последний непустой range» держится до новой смены
  useEffect(() => {
    const onSelectionChange = () => {
      const el = scrollRef.current;
      const sel = window.getSelection();
      if (!el || !sel || sel.isCollapsed || sel.rangeCount === 0) return;
      const range = sel.getRangeAt(0);
      if (!el.contains(range.commonAncestorContainer)) return;
      lastFeedRangeRef.current = range;
    };
    document.addEventListener('selectionchange', onSelectionChange);
    return () => document.removeEventListener('selectionchange', onSelectionChange);
  }, []);

  // Возврат по билету (K5): ставим ленту на якор+смещение, когда якорный элемент
  // отрисован. Билет гасим ОДНОКРАТНО (consumeReturnTicket): повторное открытие
  // того же чата даёт конец ленты. Поколение (isTicketCurrent) отсекает позднее
  // применение: если пока ждали якорь, уже выписали новый билет — старое
  // измерение молча сбрасывается, чужую позицию не восстанавливаем. Якорь не
  // нашёлся за отведённое время (сообщение ушло из ленты) — билет гасится, чат
  // живёт обычным образом. Сбой измерения не поднимает исключение наружу
  const applyReturn = useCallback(() => {
    const el = scrollRef.current;
    const t = returnPendingRef.current;
    if (!el || t == null) return;
    // Факт возврата (доработка ревью 6069d52e): уход в файл/ридер/задачу панель
    // НЕ размонтирует — хозяин экрана прячет контейнер display:none, и геометрия
    // нулевая. По скрытой геометрии позиция невосстановима, а билет гасить нельзя:
    // применение откладываем до повторного показа — ResizeObserver контента зовёт
    // applyReturn заново, и возврат встаёт на записанный якорь.
    if (el.clientHeight === 0) return;
    if (!isTicketCurrent(t)) { returnPendingRef.current = null; return; }
    if (t.anchorMessageId != null) {
      const anchor = el.querySelector(`[data-feed-index="${t.anchorMessageId}"]`);
      if (!anchor) return; // лента ещё не дорисовала сообщение — ждём следующий проход
    }
    const top = typeof t.scrollOffset === 'number' && Number.isFinite(t.scrollOffset) ? t.scrollOffset : 0;
    el.scrollTop = Math.max(0, Math.min(Math.round(top), Math.max(0, el.scrollHeight - el.clientHeight)));
    // Выделение возвращается ВМЕСТЕ с позицией (Q0д, дефект 3): range, снятый
    // при уходе. Узлы выбыли из ленты (окно вынесло, реплика переписана) —
    // не восстанавливаем, чат живёт обычным образом; сбой не роняет возврат
    const savedRange = savedRangeRef.current;
    savedRangeRef.current = null;
    if (savedRange != null) {
      try {
        const sel = window.getSelection();
        if (sel && savedRange.startContainer.isConnected && savedRange.endContainer.isConnected) {
          sel.removeAllRanges();
          sel.addRange(savedRange);
        }
      } catch { /* выделение уже не восстановимо */ }
    }
    returnPendingRef.current = null;
    consumeReturnTicket(t);
    restoredRef.current = true;
    pendingRestoreRef.current = null; // позиция reload и билет возврата не смешиваются
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_EPS;
    atBottomRef.current = atBottom;
    setShowScrollDown(!atBottom);
    setScrolled(el.scrollTop > 2);
  }, []);

  // Потолок ожидания якоря билета (K5 + S1д2): вернуть ленту на якорь и дать
  // ленте время дорасти — но не дольше 5 с; дальше чат живёт в обычном режиме
  // (в конце ленты, если восстановиться не удалось). Запуск из двух точек:
  // эффект потолка ниже (билет найден при монтировании/загрузке истории) и
  // подписка стора ниже (билет выдан смонтированному чату — уход в файл/ридер/
  // задачу панель не размонтирует, и основной эффект не перезапускается, его
  // зависимости при выдаче билета не меняются). Скрытый контейнер (display:none
  // — уход в файл/ридер/задачу) — не «якорь так и не появился», а «чат ещё не
  // показан»: билет гасится только по видимой геометрии, иначе возврат потеряет
  // записанную позицию. Билет не применился (якорь не появился) — ленту ведём
  // в конец: он же стоял в applyReturn стеной между новыми сообщениями и
  // прилипанием к низу. fire — немедленное применение: true только при
  // монтировании; из подписки false — билет выдан УХОДОМ в другой экран, и
  // применять его в момент выдачи нельзя, позиция встаёт по факту возврата
  // (RO контента при живой геометрии зовёт applyReturn)
  const startReturnCeiling = useCallback((fire: boolean) => {
    let raf = 0;
    if (fire) {
      applyReturn();
      raf = requestAnimationFrame(applyReturn);
    }
    const done = window.setTimeout(() => {
      const el = scrollRef.current;
      const t = returnPendingRef.current;
      // Часы отсчитывают ожидание ВИДИМОЙ геометрии (S1д3), а не время от выдачи:
      // контейнер скрыт — гасить билет нельзя (позиция потеряется), но и оставить
      // часы истёкшими тоже нельзя: после возврата билет остался бы без потолка
      // навсегда, applyReturn ждал бы несуществующий якорь до перезагрузки, и лента
      // переставала следовать за новыми сообщениями. Перевзвод от текущего момента
      // с тем же fire; отмену держит тот же ref — идёт по-прежнему один потолок
      if (t != null && el != null && el.clientHeight === 0) {
        returnCeilingStopRef.current = startReturnCeiling(fire);
        return;
      }
      if (t != null && el != null && el.clientHeight > 0) {
        consumeReturnTicket(t);
        returnPendingRef.current = null;
        if (el && !hasSelectionIn(el)) el.scrollTop = el.scrollHeight;
        atBottomRef.current = true;
        setShowScrollDown(false);
        setScrolled(el.scrollTop > 2);
      }
      restoredRef.current = true;
      pendingRestoreRef.current = null;
      syncScrollState();
    }, 5000);
    return () => { if (raf) cancelAnimationFrame(raf); clearTimeout(done); };
  }, [applyReturn, syncScrollState]);

  // Подхват по факту возврата (доработка ревью 6069d52e): в основном мобильном
  // потоке панель при уходе НЕ размонтируется — хозяин экрана прячет контейнер
  // display:none, и reset-эффект выше (deps [scrollKey, sessionId]) при возврате
  // не перезапустится. Подписка стора ловит выдачу билета (уход в файл/ридер/
  // задачу) и подхватывает её в returnPendingRef; само применение — под стражем
  // видимости в applyReturn: позиция восстанавливается, когда контейнер снова
  // показан, а не в момент выдачи под курсором ухода. При выдаче подписка
  // запускает общий потолок (startReturnCeiling выше): основной эффект потолка
  // не перезапускается — его зависимости при выдаче билета не меняются, и
  // без подписки билет, чей якорь так и не появился, висел бы вечно, а лента
  // переставала следовать за новыми сообщениями до перезагрузки. Идущие часы
  // отменяются при применении билета (consumeReturnTicket уведомляет этот же
  // стор) и при новом уходе — всегда идёт только один потолок
  useEffect(() => {
    const un = subscribeReturnStore(() => {
      const t = findReturnTicket(sessionId);
      returnPendingRef.current = t;
      // Снятие выделения — на НОВОМ билете (Q0д, дефект 3): уведомление стора
      // синхронно внутри issueReturnTicket, панель ещё видима. Поколение не
      // меняется — то же выделение (повторное уведомление о том же билете,
      // чужая выдача по другой области) его не перезаписывает
      if (t != null && t.generation !== savedRangeGenRef.current) {
        savedRangeGenRef.current = t.generation;
        captureFeedSelection();
      }
      returnCeilingStopRef.current?.();
      returnCeilingStopRef.current = t != null ? startReturnCeiling(false) : null;
    });
    return () => {
      returnCeilingStopRef.current?.();
      returnCeilingStopRef.current = null;
      un();
    };
  }, [sessionId, startReturnCeiling, captureFeedSelection]);

  // Прилипание к низу при росте КОНТЕНТА (асинхронный дорендер — картинки, код, markdown)
  useEffect(() => {
    const content = contentRef.current;
    const el = scrollRef.current;
    if (!content || !el) return;
    const ro = new ResizeObserver(() => {
      if (returnPendingRef.current != null) { applyReturn(); return; }
      if (!restoredRef.current && pendingRestoreRef.current != null) { applyRestore(); return; }
      if (atBottomRef.current && !hasSelectionIn(el)) el.scrollTop = el.scrollHeight;
      syncScrollState();
    });
    ro.observe(content);
    return () => ro.disconnect();
  }, [syncScrollState, applyRestore, applyReturn]);

  // Запуск из подсистемы по действию человека (генерация картинки) — как своё сообщение:
  // прыгаем вниз и прилипаем, дальше рост ленты держит низ, пока жест не отклеит
  useEffect(() => onChatFollow(sessionId, () => {
    atBottomRef.current = true;
    pendingRestoreRef.current = null;
    setShowScrollDown(false);
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }), [sessionId]);

  const handleMessagesScroll = syncScrollState;

  // Программный скролл в конец ленты (клик по плавающей кнопке)
  const scrollToBottom = () => {
    atBottomRef.current = true;
    setShowScrollDown(false);
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  };

  // Автоскролл при новых сообщениях / приходе истории. Layout-эффект: конец ленты
  // выставляется до отрисовки кадра, поэтому пролёта от начала не видно.
  // Доработка A3-2 (вердикт QA-2, дефект ee46c84d): в цикле серверной докачки ранней
  // страницы (earlierActive — от снимка запроса до применения окна и компенсации)
  // автоскролл не срабатывает: prepend — не новые сообщения в конце ленты, и прыжок к
  // низу тянет ленту из-под читателя (замер: сдвиг свидетеля 2471–3759 px вместо ≤4).
  // Позицию в этом цикле держит компенсация по реперу (ChatPanel); после цикла
  // прилипание работает как раньше.
  useLayoutEffect(() => {
    if (earlierActive) return;
    // Возврат по билету (K5) — раньше авто-докрутки вниз: читателя вернут на якорь,
    // а не в конец; новый ответ при этом ленты не отматывает (atBottom после
    // применения — по фактической позиции)
    if (returnPendingRef.current != null) { applyReturn(); return; }
    if (!restoredRef.current && pendingRestoreRef.current != null) { applyRestore(); return; }
    if (atBottomRef.current) {
      const el = scrollRef.current;
      if (el && !hasSelectionIn(el)) el.scrollTop = el.scrollHeight;
      setShowScrollDown(false);
    } else {
      setShowScrollDown(true);
    }
  }, [items, applyRestore, applyReturn, earlierActive]);

  // Финал восстановления после загрузки истории: даём ленте дорасти, но не дольше 5с —
  // дальше чат живёт в обычном режиме (в конце ленты, если восстановиться не удалось).
  // Билет возврата (K5) подчиняется тому же потолку: якорь так и не появился —
  // билет гасится, чат остаётся в конце ленты.
  useEffect(() => {
    if (isHistoryLoading || restoredRef.current) return;
    if (returnPendingRef.current != null) return startReturnCeiling(true);
    if (pendingRestoreRef.current == null) { restoredRef.current = true; return; }
    applyRestore();
    const raf = requestAnimationFrame(applyRestore);
    const done = window.setTimeout(() => {
      restoredRef.current = true;
      pendingRestoreRef.current = null;
      syncScrollState();
    }, 5000);
    return () => { cancelAnimationFrame(raf); clearTimeout(done); };
  }, [isHistoryLoading, applyRestore, applyReturn, syncScrollState]);

  return {
    bottomRef, scrollRef, contentRef, composerWrapRef, composerH,
    showScrollDown, scrolled, atBottomRef, handleMessagesScroll, scrollToBottom,
    scrollByUserRef,
  };
}
