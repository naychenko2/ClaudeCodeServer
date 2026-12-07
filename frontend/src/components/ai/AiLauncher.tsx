import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Search, X } from 'lucide-react';
import { C, FIELD, FONT, FS, R, SP, Z, SHADOW } from '../../lib/design';
import { getNav, NAV_CHANGE_EVENT } from '../../lib/nav';
import { useAiBusy } from '../../lib/ai/busy';
import { useAiAwaiting, ensureAiAwaitingLoaded, type AiAwaitingRec } from '../../lib/ai/awaiting';
import { getCachedProject, ensureProjectsLoaded } from '../../features/projects/useAllProjects';
import type { Project } from '../../types';
import { getFlag } from '../../lib/featureFlags';
import { isSubsystemEnabled } from '../../lib/subsystems';
import { api } from '../../lib/api';
import { useOnline } from '../../hooks/useOnline';
import { rankedActions, runActionById, AI_ACTIONS, type AiAction, type AiActionCtx } from '../../lib/ai/actions';
import { getChatContext, AI_RECOMPUTE_EVENT } from '../../lib/ai/chatContext';
import { getFileContext, useFileContext } from '../../lib/ai/fileContext';
import {
  getFabObstacles, subscribeFabObstacle, isFabNoRaise, placeFab, unionBox, fabSpotBlocker, stepFabSettle, initialFabSettle,
  PLACE_HIDDEN, FAB_FULL, FAB_SMALL, FAB_EDGE_INSET,
  type FabPlacement, type FabSettle,
} from '../../lib/ai/fabObstacle';
import { fabControlsAt } from '../../lib/ai/fabProbe';
import { OPEN_AI_EVENT } from '../../lib/ai/openAiEvent';
import { startChatWithPrompt } from '../../lib/ai/startChat';
import { MobileSheet } from '../ui/MobileSheet';
import { useIsMobile } from '../../lib/breakpoints';
import { useGenSheetRaised } from '../../lib/genSheet';
import { useListAutoFocus } from '../../lib/listAutoFocus';
import { shouldSurface, levelLabel, type SuggestionLevel } from '../../lib/ai/levels';
import { rankContext } from '../../lib/ai/suggest';
import { aiOllamaAvailable } from '../../lib/ai/ollama';
import {
  computeContextState, canShow, markShown, markDismissed,
  isProactiveEnabled, setProactiveEnabled, type Suggestion, type ActionRec,
} from '../../lib/ai/proactive';
import { useContextPersona } from '../../lib/contextPersona';
import { PersonaAvatar } from '../../features/personas/PersonaAvatar';
import { useMe } from '../../lib/defaultPersona';
import { IntroDot } from '../ui';
import { NO_AUTOFILL } from '../../lib/noAutofill';

// Неопубликованные контролы в углу появляются без единого события, на которое мы
// подписаны (сменился экран, раскрылась карточка), — их ловит редкий перезамер, и только
// пока человек ничего не делает: во время взаимодействия хватает событий
const FAB_POLL_MS = 2000;

// Место кнопки относительно нижнего препятствия (композер чата, футер мастера персон,
// карточка-приглашение проекта) и реальных контролов в углу: угол → ужатие → прижатие к
// краю → подъём над препятствием; правила — placeFab.
// Геометрию угла берём с невидимого якоря (anchorRef) в базовой точке кнопки, а не с
// самой кнопки: та меняет и размер, и подъём по результату замера, и замер по ней
// зациклился бы (ужалась — перестала пересекаться — выросла обратно).
// Замер не применяется напрямую: его пропускает стабилизатор (stepFabSettle), иначе
// промежуточные кадры переходов двигали бы кнопку туда-обратно.
function useFabPlacement(anchorRef: React.RefObject<HTMLElement | null>, active: boolean): FabPlacement {
  const [place, setPlace] = useState<FabPlacement>(PLACE_HIDDEN);
  // Состояние стабилизатора живёт дольше эффекта: открытие палитры не сбрасывает место
  const settleRef = useRef<FabSettle>(initialFabSettle());
  useEffect(() => {
    if (!active) return;
    let ro: ResizeObserver | null = null;
    let recheck = 0;
    const measure = () => {
      const a = anchorRef.current;
      if (!a) return;
      // Базовая точка кнопки — правый-нижний угол круга без подъёма
      const { right, bottom } = a.getBoundingClientRect();
      // Скрытое препятствие (композер скрытого чата) — нулевой прямоугольник: ни в
      // объединение, ни в запрет подъёма не идёт
      const live = getFabObstacles()
        .map(n => ({ n, r: n.getBoundingClientRect() }))
        .filter(x => x.r.width > 0 || x.r.height > 0);
      const ob = unionBox(live.map(x => x.r));
      const opts = {
        noRaise: live.some(x => isFabNoRaise(x.n)),
        controlsAt: typeof document.elementsFromPoint === 'function' ? fabControlsAt : undefined,
      };
      const s = settleRef.current;
      const { next, recheckIn } = stepFabSettle(s,
        placeFab(ob, right, bottom, window.innerWidth, opts),
        fabSpotBlocker(s.shown, ob, right, bottom, window.innerWidth, opts),
        performance.now());
      settleRef.current = next;
      if (next.shown !== s.shown) setPlace(next.shown);
      clearTimeout(recheck);
      if (recheckIn !== null) recheck = window.setTimeout(measure, recheckIn);
    };
    // Конец перехода перемеряем, только если он мог сдвинуть угол или препятствие:
    // переменные --cc-fab-* анимируются на :root, а композер (и кнопка «Вниз») едут
    // переходом своих обёрток. Прочие переходы (ховеры по всему приложению) мимо —
    // замер дёргает layout.
    const onTransitionEnd = (e: TransitionEvent) => {
      const t = e.target;
      if (t === document.documentElement ? e.propertyName.startsWith('--cc-fab')
        : t instanceof Node && getFabObstacles().some(n => t.contains(n))) measure();
    };
    // Наблюдаем сами препятствия: композер и растёт в высоту (разнос грипом, длинный
    // текст), и меняет ширину, когда открывается панель — оба случая двигают его кромку
    // к кнопке. resize окна и конец переходов двигают либо угол (переменные --cc-fab-*
    // на :root анимируются), либо само препятствие (композер пустого чата съезжает вниз
    // с первым сообщением, не меняя размера) — оба после этого перемеряем.
    // visualViewport — ради iOS: там клавиатура не шлёт window.resize, а WorkspacePage
    // подгоняет высоту под видимую область, и композер переезжает, не меняя размера.
    const attach = () => {
      ro?.disconnect();
      const obs = getFabObstacles();
      if (obs.length) { ro = ro ?? new ResizeObserver(measure); for (const n of obs) ro.observe(n); }
      measure();
    };
    const vv = window.visualViewport;
    const unsub = subscribeFabObstacle(attach);
    window.addEventListener('resize', measure);
    vv?.addEventListener('resize', measure);
    vv?.addEventListener('scroll', measure);
    document.addEventListener('transitionend', onTransitionEnd, true);
    // Смену раздела ловим сразу, кадром позже — когда новый экран уже отрисован. Так же
    // ловим открытие и закрытие меню, шторок и модалок: они монтируются порталом прямо в
    // body, и смена его детей — ровно их событие (без опроса кнопка пряталась под меню
    // и возвращалась после него с задержкой до секунды)
    let raf = 0;
    const later = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(measure); };
    window.addEventListener(NAV_CHANGE_EVENT, later);
    const mo = typeof MutationObserver === 'function' ? new MutationObserver(later) : null;
    mo?.observe(document.body, { childList: true });
    // Редкий перезамер (см. FAB_POLL_MS): только на видимой вкладке и без свежего ввода
    let lastInput = 0;
    const onInput = () => { lastInput = performance.now(); };
    const INPUTS = ['pointerdown', 'keydown', 'wheel', 'touchstart', 'scroll'] as const;
    for (const t of INPUTS) document.addEventListener(t, onInput, { capture: true, passive: true });
    const poll = window.setInterval(() => {
      if (!document.hidden && performance.now() - lastInput >= FAB_POLL_MS) measure();
    }, FAB_POLL_MS);
    attach();
    return () => {
      unsub(); ro?.disconnect(); mo?.disconnect();
      window.removeEventListener('resize', measure);
      vv?.removeEventListener('resize', measure);
      vv?.removeEventListener('scroll', measure);
      document.removeEventListener('transitionend', onTransitionEnd, true);
      window.removeEventListener(NAV_CHANGE_EVENT, later);
      for (const t of INPUTS) document.removeEventListener(t, onInput, { capture: true });
      cancelAnimationFrame(raf);
      clearInterval(poll);
      clearTimeout(recheck);
    };
  }, [anchorRef, active]);
  return place;
}

// AI-хаб (pull-слой): плавающая кнопка + командная палитра. Открывается кликом,
// хоткеем ⌘/Ctrl+K или событием 'cc-open-ai'. Палитра через getNav() знает текущий
// раздел и поднимает наверх релевантные действия. Всё гейтится флагом ai-hub в App.

export function AiLauncher() {
  const online = useOnline();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [idx, setIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const fabRef = useRef<HTMLButtonElement>(null);
  const hoverTimer = useRef<number | null>(null);
  // Push-слой: активная проактивная подсказка + состояние тумблера
  const [suggestion, setSuggestion] = useState<Suggestion | null>(null);
  const [proactiveOn, setProactiveOn] = useState(isProactiveEnabled());
  // Агрегатный уровень контекста — определяет вид FAB (бледный/яркий/анимация), даже
  // когда балун подавлен дозировкой.
  const [fabLevel, setFabLevel] = useState<SuggestionLevel>('none');
  // Доступность семантики (Dify) — для действия «Поиск по смыслу»
  const [semanticCaps, setSemanticCaps] = useState(false);
  // Мобильный вид — палитра становится нижней шторкой
  const isMobile = useIsMobile();
  // Поднятая шторка панели генерации — кнопка лежала бы поверх её опций
  const sheetRaised = useGenSheetRaised();
  const aiBusy = useAiBusy();
  // Какие чаты ждут ответа человека (permission_request / ask_question без ответа).
  // Глобальный стор — AiLauncher видит «нужен ответ» из любого раздела, даже уйдя из чата.
  const awaitingList = useAiAwaiting();
  const aiAwaiting = awaitingList.length > 0;
  // prefers-reduced-motion: на FAB гасим и дыхание, и кольца «Эхо» (в cc-fab-breathe и
  // .cc-echo-ring анимация уже выключается, но статичные элементы оставались бы видимыми —
  // круг-контур и застывшее лицо, поэтому кольца при reduced мы не рендерим вовсе)
  const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  // Режим «Стены» — кнопка там всегда компактная (см. эффект на NAV_CHANGE_EVENT)
  const [wallMode, setWallMode] = useState(() => getNav()?.screen === 'wall');
  // Композер чата (или футер мастера персон) дошёл до угла кнопки → ужимаем её, а угол
  // занят и ужатой — поднимаем над ним (см. useFabPlacement). Мобилу замер не нужен:
  // Ф4 увёл AI из плавающего слоя в центр таббара — круга над композером больше нет
  const fabAnchorRef = useRef<HTMLSpanElement>(null);
  const fabPlace = useFabPlacement(fabAnchorRef, !open && !isMobile);
  const obstacleOverlap = fabPlace.small;
  // Компактный круг: на стене всегда, в остальных местах — когда снизу подпёрло
  const fabSmall = wallMode || obstacleOverlap;
  // Прижатая к краю кнопка (режим edge) стоит inline-стилем — балуны над ней едут следом
  const balloonEdge: React.CSSProperties | null = fabPlace.edge ? { right: FAB_EDGE_INSET } : null;
  // Балуны висят над кнопкой: спрятана она (места нет) — прячутся и они, иначе легли бы на композер.
  // Ф4: на мобиле кнопки нет — и балунов тоже (их якорь — угол круга)
  const balloonsOn = !open && !fabPlace.hidden && !isMobile;
  // Подъём над препятствием — единственный писатель --cc-fab-raise. Переменная, а не
  // inline-стиль: по ней же встают балуны над кнопкой.
  // Layout-эффект, а не обычный: видимость кнопки ставится в том же рендере inline-стилем,
  // а обычный эффект мог выполниться уже ПОСЛЕ отрисовки. Тогда кадр показа после меню
  // «Ещё» рисовал кнопку видимой, но с подъёмом, замеренным ещё под меню (блик 699 → 788)
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.style.setProperty('--cc-fab-raise', `${fabPlace.raise}px`);
    return () => { root.style.removeProperty('--cc-fab-raise'); };
  }, [fabPlace.raise]);
  // Отступ списков под плавающий круг (--cc-fab-clear) больше не ставим: на мобиле
  // Ф4 увёл AI из плавающего слоя в центр таббара — круга над списком нет, и запас
  // под него только висел бы лишним.
  // Лицо AI-хаба: «хозяин контекста», а НЕ собеседник текущего чата.
  // personaId: null осознанно пропускает уровень «персона чата» в резолвере
  // (contextPersona.ts): в проекте кнопка/палитра носят лицо дефолт-персоны проекта (даже
  // если открыт чат с другой персоной), вне проекта — личной дефолт-персоны владельца;
  // null на обоих уровнях — нейтральный логотип. Та же переменная питает и лицо кнопки,
  // и лицо в шапке палитры (searchRow) — они всегда совпадают. (WaitingIndicator в ленте
  // зовёт useContextPersona() без аргументов — там персона чата правильна.)
  const facePersona = useContextPersona({ personaId: null });
  // Точка-приглашение «знакомство» на FAB (п.5.2):
  // только когда лицо кнопки — реально дефолт-персона владельца (в проекте с чужим
  // руководителем точки быть не должно — там речь не про личное знакомство).
  const me = useMe();
  const showIntroDot = me.loaded && me.needsOnboarding && facePersona?.id === me.defaultPersonaId;
  // Доступность семантики (Dify) нужна только при включённой подсистеме заметок:
  // при выключенной маршрута `api.notes.caps()` в MVC нет, и запрос уходит в общий
  // фолбэка (на стенде 200 `text/html`, который развалит `JSON.parse`), а палитра и так
  // не покажет «Поиск по смыслу». Гейт ДО запроса (не глушим ошибку, не обращаемся вовсе).
  useEffect(() => {
    if (!isSubsystemEnabled('notes')) return;
    api.notes.caps().then(c => setSemanticCaps(c.semantic)).catch(() => {});
  }, []);
  // Глобальный стор «ждём ответа» живёт на потоке статусов сессий, не на ChatPanel:
  // запускаем подписку + первичную загрузку при монтировании хаба (он рендерится везде).
  useEffect(() => { void ensureAiAwaitingLoaded(); }, []);

  // Git-статус текущего проекта — чтобы git-действия (разбор коммитов, ревью diff, история
  // файла) не предлагались в проекте без git ни в палитре, ни в LLM-рекомендациях. Опрашиваем
  // при смене открытого проекта; результат кэшируем по projectId (не перезапрашиваем на каждой
  // навигации внутри проекта — напр. при переключении файлов).
  const [gitRepo, setGitRepo] = useState<{ projectId: string; isRepo: boolean } | null>(null);
  const gitReqPid = useRef<string | null>(null);
  useEffect(() => {
    gitReqPid.current = null; // сброс при смене online — перезапросить статус
    const resolve = () => {
      const n = getNav();
      const pid = n?.screen === 'project' ? (n.project?.id ?? null) : null;
      if (!pid || !online) { gitReqPid.current = null; setGitRepo(null); return; }
      if (gitReqPid.current === pid) return; // статус этого проекта уже запрошен
      gitReqPid.current = pid;
      api.git.status(pid)
        .then(s => setGitRepo({ projectId: pid, isRepo: s.isRepo }))
        .catch(() => setGitRepo({ projectId: pid, isRepo: false }));
    };
    resolve();
    window.addEventListener(NAV_CHANGE_EVENT, resolve);
    return () => window.removeEventListener(NAV_CHANGE_EVENT, resolve);
  }, [online]);

  // Рекомендации модели (id + уровень) — единый источник для: выделения в палитре,
  // hover-балуна FAB и переупорядочивания. Обновляются проактивным тиком и при открытии
  // палитры/наведении. Уровень минорнее medium в палитре тоже помечаем (пользователь видит,
  // что именно советует AI). Пусто — рекомендаций нет.
  // Объявлено ДО эффекта сброса ниже: он зовёт setRecs, а обращение к переменной выше её
  // объявления не даёт эффекту подхватывать изменения значения (react-hooks/immutability).
  const [recs, setRecs] = useState<ActionRec[]>([]);

  // Немедленный сброс статуса FAB при смене раздела — не ждём опросного тика (иначе старая
  // подсказка/уровень «залипают» до 1.5 с и кажется, что статус не сбрасывается).
  // Заодно ведём признак «Стена»: там колонок чатов много и композер у каждой свой —
  // крупному кругу места нет, он всегда компактный.
  useEffect(() => {
    const onNav = () => {
      setSuggestion(null); setFabLevel('none'); setRecs([]);
      setWallMode(getNav()?.screen === 'wall');
    };
    window.addEventListener(NAV_CHANGE_EVENT, onNav);
    return () => window.removeEventListener(NAV_CHANGE_EVENT, onNav);
  }, []);

  // Контекст собираем на момент открытия (getNav синхронен вне React)
  const buildCtx = (): AiActionCtx => {
    const nav = getNav();
    // git прокидываем только если кэш относится к текущему открытому проекту —
    // иначе статус из прежнего проекта «протёк» бы в новый
    const pid = nav?.screen === 'project' ? nav.project?.id : undefined;
    const git = gitRepo && pid && gitRepo.projectId === pid ? { isRepo: gitRepo.isRepo } : undefined;
    return { nav, online, flag: getFlag, subsystem: isSubsystemEnabled, caps: { semantic: semanticCaps }, chat: getChatContext(), git, file: getFileContext() };
  };

  const [fabHover, setFabHover] = useState(false);
  // Балун списка ждущих чатов: поднимается по клику на FAB, когда ждут несколько.
  // На десктопе тот же список виден и по наведению (fabHover); на мобилке — только тап.
  const [awaitingBalloon, setAwaitingBalloon] = useState(false);
  const awaitingBalloonRef = useRef<HTMLDivElement>(null);
  // Свайп-закрытие проактивного балуна на тач-экране (смещение вправо за экран)
  const [dragX, setDragX] = useState(0);
  const swipeStart = useRef<number | null>(null);

  // Немедленный сброс статуса FAB при смене раздела — не ждём опросного тика (иначе старая
  // подсказка/уровень «залипают» до 1.5 с и кажется, что статус не сбрасывается).
  useEffect(() => {
    const onNav = () => { setSuggestion(null); setFabLevel('none'); setRecs([]); };
    window.addEventListener(NAV_CHANGE_EVENT, onNav);
    return () => window.removeEventListener(NAV_CHANGE_EVENT, onNav);
  }, []);

  // Признак «файл не из корня» приходит позже открытия палитры — подписка пересчитывает список
  const fileCtx = useFileContext();

  // Список действий пересчитывается на каждый ввод, пока палитра открыта. Рекомендованные
  // (recs) получают уровень (recLevel) для бейджа/подсветки и поднимаются в начало группы.
  const items = useMemo(() => {
    if (!open) return [];
    const ranked = rankedActions(buildCtx(), q).map(r => ({ ...r, recLevel: recs.find(x => x.id === r.action.id)?.level }));
    // Базовый порядок: рекомендованные/контекстные выше (rankedActions уже даёт
    // contextual-first; при наличии recs подтягиваем рекомендованные по их рангу).
    let base = ranked;
    if (recs.length > 0) {
      const pos = (id: string) => { const i = recs.findIndex(x => x.id === id); return i < 0 ? Number.MAX_SAFE_INTEGER : i; };
      const ctxItems = ranked.filter(r => r.contextual).sort((a, b) => pos(a.action.id) - pos(b.action.id));
      const rest = ranked.filter(r => !r.contextual);
      base = [...ctxItems, ...rest];
    }
    // Группируем по зонам (Чат / Проект / Глобально). Порядок зон — по первому
    // появлению в base, т.е. релевантные контексту зоны оказываются выше.
    // sort стабилен → внутризонный порядок (контекстность/ранг) сохраняется.
    const zoneRank: string[] = [];
    for (const it of base) { const z = zoneOf(it.action.section); if (!zoneRank.includes(z)) zoneRank.push(z); }
    return base.slice().sort((a, b) => zoneRank.indexOf(zoneOf(a.action.section)) - zoneRank.indexOf(zoneOf(b.action.section)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, q, online, semanticCaps, recs, gitRepo, fileCtx]);

  // При открытии палитры — обновить рекомендации под текущее содержание
  useEffect(() => {
    if (!open) return;
    let alive = true;
    void aiOllamaAvailable().then(ok => {
      if (!ok || !alive) return;
      return rankContext(buildCtx()).then(r => {
        if (alive && r?.available && r.ranked.length) setRecs(r.ranked);
      });
    });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // eslint-disable-next-line react-hooks/set-state-in-effect -- сброс активного пункта на 0 при смене поиска
  useEffect(() => { setIdx(0); }, [q, open]);
  // Держим активный (стрелками) пункт в видимой области списка. block:'nearest' —
  // не дёргает, если пункт уже виден (напр. при наведении мышью).
  useEffect(() => {
    if (!open) return;
    listRef.current?.querySelector<HTMLElement>(`[data-idx="${idx}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [idx, open]);
  // На touch-устройстве НЕ автофокусим поле — иначе сразу выскакивает экранная
  // клавиатура и перекрывает список действий. Гейт именно по типу указателя
  // (useListAutoFocus = !useIsTouch), а не по ширине окна: планшет шире 600px
  // страдает ровно так же. Фокус (и клавиатура) — только по явному тапу пользователя.
  const listAutoFocus = useListAutoFocus();
  useEffect(() => { if (open && listAutoFocus) setTimeout(() => inputRef.current?.focus(), 40); }, [open, listAutoFocus]);

  // Глобальный хоткей ⌘/Ctrl+K и внешнее открытие
  useEffect(() => {
    // Capture-фаза: перехватываем ⌘/Ctrl+K раньше редакторов (CodeMirror и т.п.),
    // иначе «глобальный» хоткей не срабатывал бы при фокусе внутри заметки.
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && (e.key === 'k' || e.key === 'K')) {
        e.preventDefault();
        e.stopPropagation();
        setOpen(o => !o);
      }
    };
    const onOpen = () => { setQ(''); setOpen(true); };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener(OPEN_AI_EVENT, onOpen);
    return () => { window.removeEventListener('keydown', onKey, true); window.removeEventListener(OPEN_AI_EVENT, onOpen); };
  }, []);

  // Пока палитра открыта, кнопки в DOM нет — mouseleave по ней уже не придёт, и признак
  // наведения залипает: закрыв палитру, пользователь видел кнопку в РАЗВЁРНУТОМ виде,
  // хотя курсор давно в стороне. Гасим признак на каждой смене состояния палитры;
  // если курсор и правда над кнопкой, ближайшее движение мыши вернёт наведение.
  useEffect(() => {
    if (hoverTimer.current) { clearTimeout(hoverTimer.current); hoverTimer.current = null; }
    setFabHover(false);
  }, [open]);

  // Ждущих чатов больше нет (ответили / ход завершился) — балун списка стал неактуален.
  useEffect(() => { if (!aiAwaiting) setAwaitingBalloon(false); }, [aiAwaiting]);
  // Балун списка ждущих чатов закрывается по Escape и клику вне (FAB и сам балун).
  // На мобилке это единственный способ закрыть его, не открывая чат: hover там нет,
  // поэтому тап по FAB работает тумблером, а здесь ловим уход за пределы балуна.
  useEffect(() => {
    if (!awaitingBalloon) return;
    const onDown = (e: MouseEvent) => {
      const el = awaitingBalloonRef.current;
      const fab = fabRef.current;
      if (el?.contains(e.target as Node) || fab?.contains(e.target as Node)) return;
      setAwaitingBalloon(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setAwaitingBalloon(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [awaitingBalloon]);

  const close = () => setOpen(false);
  const fire = (a: AiAction) => { close(); a.run(buildCtx()); };
  // «Ничего не подошло» (Ф4): свободный текст уходит в свежий чат с AI тем же каналом,
  // что действия-затравки, — startChatWithPrompt подберёт персону под запрос и откроет чат
  const askAi = () => {
    const text = q.trim();
    if (!text) return;
    close();
    void startChatWithPrompt(text, buildCtx());
  };

  // Проактивный движок: тихо опрашиваем контекст, после короткого «дожития» на
  // одном месте предлагаем релевантное действие (с дозировкой из proactive.ts).
  useEffect(() => {
    let lastSig = '';
    let stableSince = Date.now();
    let firedForSig = '';
    const DWELL = 4000;          // обзорные экраны — полное «дожитие»
    const ENTITY_DWELL = 900;    // открыта конкретная сущность — быстрый пересчёт (триггер «смена сущности»)
    // Экраны, где повод живёт своей жизнью: на стене чаты стартуют и завершают ходы
    // без участия человека и без смены навигации, поэтому однажды посчитанный уровень
    // застывал бы до ухода с экрана (кнопка оставалась серой при живом ходе).
    // Статусы чужих чатов сюда не приходят событиями — стена держит группы только
    // своего набора, поэтому периодический перерасчёт, а не подписка.
    const LIVE_RECHECK_MS = 30_000;
    let lastComputed = 0;
    const sigOf = (n: ReturnType<typeof getNav>) => n ? `${n.screen}|${n.note ?? ''}|${n.task ?? ''}|${n.persona ?? ''}|${n.knowledge ?? ''}|${n.file ?? ''}|${n.project?.id ?? ''}` : '';
    const hasEntity = (n: ReturnType<typeof getNav>) => !!(n && (n.note || n.task || n.file || n.persona || n.knowledge));
    // Форс-пересчёт (завершение хода Claude) — сбрасываем отметку, чтобы tick пересчитал
    const onRecompute = () => { firedForSig = ''; };
    window.addEventListener(AI_RECOMPUTE_EVENT, onRecompute);
    const tick = () => {
      if (open || !isProactiveEnabled()) return;
      const ctx = buildCtx();
      const sig = sigOf(ctx.nav);
      if (sig !== lastSig) { lastSig = sig; stableSince = Date.now(); firedForSig = ''; setSuggestion(null); setFabLevel('none'); setRecs([]); return; }
      const dwell = hasEntity(ctx.nav) ? ENTITY_DWELL : DWELL;
      if (Date.now() - stableSince < dwell) return;
      // Уже считали для этого места — повторяем только там, где повод меняется сам,
      // и не чаще LIVE_RECHECK_MS
      const live = ctx.nav?.screen === 'wall';
      if (firedForSig === sig && !(live && Date.now() - lastComputed >= LIVE_RECHECK_MS)) return;
      firedForSig = sig; // помечаем сразу, чтобы не дёргать данные каждый тик
      lastComputed = Date.now();
      void computeContextState(ctx).then(({ suggestion: sug, level, recommendations }) => {
        // За время запроса контекст мог смениться — игнорируем устаревший результат
        if (sigOf(getNav()) !== sig || open) return;
        setFabLevel(level); // FAB отражает уровень всегда (даже без всплытия балуна)
        setRecs(recommendations); // полный список — для hover-балуна и палитры
        if (!sug) return;
        // Балун всплывает сам только на сильной рекомендации (shouldSurface = strong)
        const surface = shouldSurface(sug.level);
        if (!surface || !canShow(sug.key)) return;
        markShown();
        setSuggestion(sug);
      });
    };
    const h = setInterval(tick, 1500);
    return () => { clearInterval(h); window.removeEventListener(AI_RECOMPUTE_EVENT, onRecompute); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, online]);

  const acceptSuggestion = () => {
    if (!suggestion) return;
    const s = suggestion;
    markDismissed(s.key);
    setSuggestion(null);
    runActionById(s.actionId, buildCtx());
  };
  const dismissSuggestion = () => {
    if (suggestion) markDismissed(suggestion.key);
    setSuggestion(null);
    setDragX(0);
  };
  // Свайп проактивного балуна: тянем только вправо, за порогом — закрыть
  const onSwipeStart = (e: React.TouchEvent) => { swipeStart.current = e.touches[0].clientX; };
  const onSwipeMove = (e: React.TouchEvent) => {
    if (swipeStart.current == null) return;
    setDragX(Math.max(0, e.touches[0].clientX - swipeStart.current));
  };
  const onSwipeEnd = () => {
    if (dragX > 70) dismissSuggestion();
    else setDragX(0);
    swipeStart.current = null;
  };
  const toggleProactive = () => {
    const next = !proactiveOn;
    setProactiveEnabled(next);
    setProactiveOn(next);
    // При выключении гасим и статус FAB: опросный тик при выключенном тумблере сразу
    // делает return и не сбросит уровень сам — иначе уже зажжённый strong-повод оставил
    // бы домик прыгать (cc-fab-hop) до смены раздела.
    if (!next) { setSuggestion(null); setFabLevel('none'); setRecs([]); }
  };

  // Наведение на FAB → балун со списком рекомендаций. Таймер на уход, чтобы курсор
  // успел перейти с кнопки на балун через зазор (иначе балун схлопывается).
  // На тач-экране hover нет: тап эмулирует mouseenter и балун «AI рекомендует» залипал бы
  // без возможности закрыть. Поэтому на мобилке hover-балун не поднимаем вовсе.
  const enterFab = () => { if (isMobile) return; if (hoverTimer.current) { clearTimeout(hoverTimer.current); hoverTimer.current = null; } setFabHover(true); };
  const leaveFab = () => { hoverTimer.current = window.setTimeout(() => setFabHover(false), 140); };
  // Клик по пункту hover-балуна — сразу запустить действие
  const runRec = (id: string) => { setFabHover(false); setSuggestion(null); runActionById(id, buildCtx()); };

  // Сигнал «ждём ответа» должен не только звать, но и вести туда, где ждут. Проектный чат
  // открывает воркспейс (cc-open-session) и выбирает сессию (cc_pending_project_chat —
  // WorkspacePage сам найдёт её в списке проекта); внепроектный — раздел «Чаты» по id.
  // Адрес важнее подписи: навигация работает по одним id, без полной Session/Project в записи.
  const openWaitingChat = (rec: AiAwaitingRec) => {
    setFabHover(false);
    setAwaitingBalloon(false);
    if (rec.projectId) {
      const go = (p: Project) => {
        sessionStorage.setItem('cc_pending_project_chat', `${p.id}|${rec.chatId}`);
        // Проект уже на экране — cc-open-session не перемонтирует WorkspacePage (тот же
        // key={project.id}), а его эффект-потребитель зависит от [project.id] и не
        // перезапускается: чат бы не открылся, а cc_pending_project_chat остался бы в
        // sessionStorage и сработал позже. Поэтому дёргаем слушатель напрямую (тот же
        // приём, что в App.openNotificationUrl). Другой проект/раздел — cc-open-session.
        const n = getNav();
        if (n?.screen === 'project' && n.project?.id === p.id) {
          window.dispatchEvent(new Event('cc-pending-project-chat'));
        } else {
          window.dispatchEvent(new CustomEvent('cc-open-session', { detail: { project: p } }));
        }
      };
      const cached = getCachedProject(rec.projectId);
      if (cached) go(cached);
      else void ensureProjectsLoaded().then(list => {
        const p = list.find(x => x.id === rec.projectId);
        if (p) go(p);
      });
    } else {
      localStorage.setItem('cc_open_chat', rec.chatId);
      window.dispatchEvent(new CustomEvent('cc-open-chat', { detail: { chatId: rec.chatId } }));
    }
  };
  // Клик по FAB: ждёт один чат → открываем его (без палитры); ждут несколько → балун
  // списка; иначе — командная палитра как обычно.
  const onFabClick = () => {
    if (aiAwaiting) {
      if (awaitingList.length === 1) openWaitingChat(awaitingList[0]);
      else setAwaitingBalloon(b => !b); // тумблер: повторный тап закрывает балун списка
      return;
    }
    setQ(''); setOpen(true);
  };
  // Рекомендации с их действиями (для hover-балуна), в порядке уровня от модели
  const recActions = recs
    .map(r => ({ action: AI_ACTIONS.find(a => a.id === r.id), level: r.level }))
    .filter((r): r is { action: AiAction; level: SuggestionLevel } => !!r.action);

  const onInputKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); if (items.length) setIdx(i => (i + 1) % items.length); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); if (items.length) setIdx(i => (i - 1 + items.length) % items.length); }
    else if (e.key === 'Enter') { e.preventDefault(); if (items[idx]) fire(items[idx].action); }
    else if (e.key === 'Escape') { e.preventDefault(); close(); }
  };

  const nav = getNav();
  const ctxLabel = sectionLabelForScreen(nav?.screen);

  // Градация FAB по уровню (только при флаге): none — бледный, medium+ — яркий + пульс,
  // strong — добавляется анимация привлечения. Без флага — старое поведение (пульс = есть подсказка).
  // Кнопка «просыпается» (пульс + акцент + анимация) ТОЛЬКО при сильной рекомендации.
  // medium/minor её не будят — они лишь подсвечиваются в открытой палитре. Пока реальной
  // идеи нет — кнопка приглушена, чтобы не создавать ложного ощущения «есть что предложить».
  const fabStrong = fabLevel === 'strong';

  // Четыре состояния FAB, приоритет при совпадении: ответ → работа → идея → покой.
  // Каждое — своя механика движения и цвет постоянной оправы (см. ai-fab-states-proposal.md).
  const fabState: 'idle' | 'idea' | 'busy' | 'awaiting' =
    aiAwaiting ? 'awaiting' : aiBusy ? 'busy' : fabStrong ? 'idea' : 'idle';
  // aria-label говорит правду о состоянии: в покое/работе/идее — палитра действий,
  // при ожидании — зовёт в ждущий чат (один) или к списку (несколько).
  // Суффикс точки уходит в aria-label кнопки (точка — aria-hidden, скринридером не
  // озвучивается) и только в спокойном состоянии: в busy/awaiting текст занят более
  // срочным сообщением.
  const fabAriaLabel = aiAwaiting
    ? (awaitingList.length === 1
        ? `Claude ждёт ответа — открыть чат${awaitingList[0].name ? ` «${awaitingList[0].name}»` : ''}`
        : `Claude ждёт ответа в ${awaitingList.length} чатах — выбрать`)
    : aiBusy
    ? 'AI-действия (Ctrl/⌘ + K)'
    : `AI-действия (Ctrl/⌘ + K)${showIntroDot ? ' · знакомство с ассистентом не пройдено' : ''}`;

  // Прыжок «есть идея»: ровно 3 раза (CSS-count), потом замирает — не скачет без конца.
  // Оправа при этом ОСТАЁТСЯ акцентной: состояние живёт на цвете оправы, а не на прыжке.
  // Не будим занятую (работает) и тем более ждущую ответа персону.
  const hopSig = fabStrong && !aiBusy && !aiAwaiting ? (suggestion?.key ?? recs[0]?.id ?? 'strong') : null;
  useEffect(() => {
    const el = fabRef.current;
    if (!el) return;
    el.classList.remove('cc-fab-hop');
    if (!hopSig) return;
    void el.offsetWidth; // форс reflow — анимация начнётся с нуля
    el.classList.add('cc-fab-hop');
  }, [hopSig]);

  return (
    <>
      {/* Проактивная подсказка (push) — тихий балун у кнопки. При наведении на FAB
          уступает место hover-балуну со списком рекомендаций. */}
      {balloonsOn && suggestion && !fabHover && (
        <div
          style={{
            ...balloonStyle, ...balloonEdge,
            transform: dragX ? `translateX(${dragX}px)` : undefined,
            opacity: dragX ? Math.max(0, 1 - dragX / 200) : 1,
            transition: dragX ? 'none' : 'transform .16s, opacity .16s',
            touchAction: 'pan-y',
          }}
          role="status" data-cc-fab=""
          onTouchStart={onSwipeStart}
          onTouchMove={onSwipeMove}
          onTouchEnd={onSwipeEnd}
        >
          <div style={balloonHead}>
            <span style={{ color: C.accent, display: 'flex' }}><SparkleIcon size={15} /></span>
            <b style={{ fontSize: 12.5, color: C.textHeading }}>AI может помочь</b>
            <span style={{
              fontFamily: FONT.mono, fontSize: 9.5, textTransform: 'uppercase', letterSpacing: 0.4,
              color: suggestion.level === 'strong' ? C.onAccent : C.accent,
              background: suggestion.level === 'strong' ? C.accent : C.accentLight,
              borderRadius: R.sm, padding: '2px 6px',
            }}>{levelLabel(suggestion.level)}</span>
            <button onClick={dismissSuggestion} aria-label="Скрыть" style={balloonClose}>×</button>
          </div>
          <p style={{ margin: '0 0 11px', fontSize: 13, color: C.textPrimary, lineHeight: 1.4 }}>{suggestion.text}</p>
          <div style={{ display: 'flex', gap: 8 }}>
            <button onClick={acceptSuggestion} style={balloonPrimary}>Предложить</button>
            <button onClick={dismissSuggestion} style={balloonGhost}>Позже</button>
          </div>
        </div>
      )}

      {/* Балун ждущих чатов: клик по FAB при нескольких ждущих (или наведение на десктопе).
          Переиспользует раскладку hover-балуна: иконка + имя чата + подпись. Клик ведёт в чат. */}
      {balloonsOn && aiAwaiting && (awaitingBalloon || (fabHover && !isMobile)) && (
        <div ref={awaitingBalloonRef} data-cc-fab="" style={{ ...hoverBalloonStyle, ...balloonEdge }} role="menu" onMouseEnter={enterFab} onMouseLeave={leaveFab}>
          <div style={{ ...balloonHead, marginBottom: 8 }}>
            <span style={{ color: C.warning, display: 'flex' }}><AwaitingIcon size={15} /></span>
            <b style={{ fontSize: 12.5, color: C.textHeading }}>Ждут вашего ответа</b>
            {/* Крестик — только в режиме тапа (awaitingBalloon). На десктопе это hover-балун:
                он закрывается сам при уходе курсора, и крестик там был бы лишним. */}
            {awaitingBalloon && (
              <button onClick={() => setAwaitingBalloon(false)} aria-label="Закрыть" style={balloonClose}>×</button>
            )}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            {awaitingList.map(rec => (
              <button key={rec.chatId} role="menuitem" onClick={() => openWaitingChat(rec)} style={hoverItemStyle}
                onMouseEnter={e => { e.currentTarget.style.background = C.accentLight; }}
                onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; }}>
                <span style={{ ...itemIco, width: 26, height: 26, background: C.warningBg, color: C.warning }}><MessageIcon size={15} /></span>
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span style={{ ...itemTitle, fontSize: 13 }}>{rec.name || 'Чат'}</span>
                  <span style={itemHint}>Claude ждёт ответа</span>
                </span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Hover-балун: наведение на FAB → список рекомендованных действий, клик запускает.
          Показываем при наведении, если есть рекомендации. Ждущие чаты важнее — при aiAwaiting
          балун рекомендаций не поднимаем (его место занимает список ждущих). */}
      {balloonsOn && fabHover && recActions.length > 0 && !isMobile && !aiAwaiting && (
        <div data-cc-fab="" style={{ ...hoverBalloonStyle, ...balloonEdge }} role="menu" onMouseEnter={enterFab} onMouseLeave={leaveFab}>
          <div style={{ ...balloonHead, marginBottom: 8 }}>
            <span style={{ color: C.accent, display: 'flex' }}><SparkleIcon size={15} /></span>
            <b style={{ fontSize: 12.5, color: C.textHeading }}>AI рекомендует</b>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            {recActions.map(({ action, level }) => (
              <button key={action.id} role="menuitem" onClick={() => runRec(action.id)} style={hoverItemStyle}
                onMouseEnter={e => { e.currentTarget.style.background = C.accentLight; }}
                onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; }}>
                <span style={{ ...itemIco, width: 26, height: 26, background: level === 'strong' ? C.accent : C.bgSelected, color: level === 'strong' ? C.onAccent : C.accent }}>{action.icon}</span>
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span style={{ ...itemTitle, fontSize: 13 }}>{action.title}</span>
                  <span style={itemHint}>{action.hint}</span>
                </span>
                <span style={recBadge(level)}>{levelLabel(level)}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Плавающая кнопка. Постоянная оправа (.cc-fab-ring) — носитель статуса: меняет
          цвет и характер линии по data-state. Бегущая дуга (.cc-fab-arc) и кольца «Эхо» —
          только «работа»; маячок «нужен ответ» и accent-ореол «идеи» — в CSS по data-state.
          Геометрия (размер, наведение, ужимание) осталась inline; ореол и анимации — в CSS,
          т.к. box-shadow/transform анимаций inline-стилем не перебить. */}
      {/* Якорь замера: базовая точка кнопки (угол без подъёма), см. useFabPlacement.
          Ф4: на мобиле плавающего круга нет вовсе (AI — в центре таббара), якорь не нужен */}
      {!isMobile && <span ref={fabAnchorRef} aria-hidden style={fabAnchorStyle} />}
      {!open && !sheetRaised && !isMobile && (
        <button
          ref={fabRef}
          className="cc-fab" data-cc-fab=""
          data-state={fabState}
          onClick={onFabClick}
          aria-label={fabAriaLabel}
          title={aiAwaiting ? 'Claude ждёт ответа' : 'AI-действия · ⌘K'}
          style={{
            ...fabStyle,
            background: 'none', padding: 0, overflow: 'visible',
            // Размер: базовый из var --cc-fab-size (54 без панели / 36 при распахнутой панели),
            // при наведении на десктопе — всегда 54. Растёт влево-вверх (угол приклеен к краю).
            // На мобиле размер фиксирован (36, там наведения и распахнутых панелей нет).
            // Композер (или футер мастера персон), дошедший до угла, тоже ужимает кнопку:
            // она остаётся в углу и просто занимает меньше места. Уезжает вверх (над
            // композером) только когда угол занят и ужатой — см. useFabPlacement.
            // На «Стене» компактный размер постоянный.
            ...(fabSmall && !isMobile ? { width: FAB_SMALL, height: FAB_SMALL } : {}),
            // Наведение растит кнопку до полного размера — как в компактном режиме панелей.
            // Исключение — подпёртая композером: там расти некуда, круг накрыл бы поле ввода.
            ...(fabHover && !isMobile && !obstacleOverlap ? { width: FAB_FULL, height: FAB_FULL } : {}),
            ...(fabPlace.edge ? { right: FAB_EDGE_INSET } : {}),
            // Места нет нигде (композер растянут во весь экран) — прячемся, а не ложимся
            // поверх поля ввода. Палитра остаётся на ⌘K, а на телефоне, где хоткея нет, —
            // в меню «⋯» шапки чата (пункт «AI-действия», ChatHeaderBar)
            ...(fabPlace.hidden ? { visibility: 'hidden' as const, pointerEvents: 'none' as const } : {}),
            // Наведение на десктопе: в большом состоянии подъём (--cc-fab-lift = -2px), в
            // малом подъёма нет (0px) — там кнопка вместо этого растёт до 54.
            transform: fabHover && !isMobile ? 'translateY(var(--cc-fab-lift, -2px))' : undefined,
          }}
          onMouseEnter={enterFab}
          onMouseLeave={leaveFab}
        >
          {/* Кольца «Эхо» — только «работа» (aiBusy). Тот же приём, что в ленте чата:
              .cc-echo-ring с --cc-echo-color. У «идеи» колец больше нет — её держит
              акцентная оправа + подскок (язык «Эхо» целиком закреплён за работой AI).
              pointer-events: none в самом классе; overflow у кнопки visible. */}
          {aiBusy && !reduced && (
            <span
              aria-hidden
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              style={{ position: 'absolute', inset: 0, ['--cc-echo-color' as any]: C.smoke }}
            >
              <span className="cc-echo-ring" />
              <span className="cc-echo-ring cc-echo-ring--2" />
            </span>
          )}
          {/* Лицо кнопки: аватар релевантной персоны, fallback — логотип «AI Home»
              на весь круг. fill: аватар растягивается по
              контейнеру и точно совпадает с кругом на ЛЮБОМ кадре анимации размера
              (36↔54). Покой — лёгкое приглушение (opacity 0.85, без grayscale); работа —
              дыхание (cc-fab-breathe); идея/ожидание — полное лицо. */}
          {facePersona ? (
            <span
              aria-hidden
              className={aiBusy ? 'cc-fab-breathe' : undefined}
              style={{
                position: 'absolute', inset: 0, display: 'block', borderRadius: '50%', overflow: 'hidden',
                // Покой — приглушение без grayscale: обесцвеченное лицо читается как
                // «оффлайн/заблокирован», а сигнал должен быть «спокоен, но на связи».
                ...(fabState === 'idle' && !fabHover ? { opacity: 0.85 } : {}),
              }}
            >
              <PersonaAvatar persona={facePersona} fill size={isMobile || (fabSmall && !(fabHover && !obstacleOverlap)) ? 36 : 54} />
            </span>
          ) : (
            <img
              src="/pwa-64x64.png" alt="" aria-hidden
              className={aiBusy ? 'cc-fab-breathe' : undefined}
              style={{
                position: 'absolute', inset: 0, width: '100%', height: '100%',
                objectFit: 'cover', borderRadius: '50%', display: 'block',
                ...(fabState === 'idle' && !fabHover ? { opacity: 0.85 } : {}),
              }}
            />
          )}
          {/* Оправа-носитель статуса (всегда) и бегущая дуга (видна только в data-state="busy"
              через CSS display). Лежат поверх лица, растут наружу — лицо не ужимается. */}
          <span className="cc-fab-ring" aria-hidden />
          <span className="cc-fab-arc" aria-hidden />
          {/* Точка-приглашение «знакомство» (п.5.2 волны 5): сиблинг лица, а не проп
              PersonaAvatar — обёртка лица имеет overflow:hidden и срезала бы точку. Одна
              формула сдвига держит угол на обоих размерах FAB (36 и 54). */}
          {showIntroDot && (
            <IntroDot size={8} style={{ transform: 'translate(25%, 25%)', zIndex: 5 }} />
          )}
        </button>
      )}

      {/* Мобильная палитра (Ф4, primitives.md «AI-кнопка и палитра»): шторка в половину —
          «Что сделать?», поле-фильтр и быстрые действия строками 48 с пояснением.
          Ничего не подошло — «Спросить AI» свободным текстом. MobileSheet сам портит
          в body; Esc и затемнение закрывают (стек слоёв шторки) */}
      {open && isMobile && (
        <MobileSheet
          onClose={close}
          defaultHeight="half"
          title="Что сделать?"
          ariaLabel="AI-палитра"
          headerSlot={
            <div style={{ padding: `0 ${SP.lg}px ${SP.sm}px` }}>
              <div style={{
                display: 'flex', alignItems: 'center', gap: SP.sm,
                minHeight: FIELD.heightMobile,
                background: C.bgWhite, border: `1px solid ${C.border}`, borderRadius: R.lg,
                padding: `0 ${SP.md}px`,
              }}>
                <span style={{ display: 'flex', flexShrink: 0, color: C.textMuted }}><Search size={18} /></span>
                <input
                  ref={inputRef} value={q} onChange={e => setQ(e.target.value)} onKeyDown={onInputKey}
                  placeholder="Что сделать с помощью AI…" {...NO_AUTOFILL}
                  style={{
                    flex: 1, minWidth: 0, border: 'none', background: 'transparent', outline: 'none',
                    fontFamily: FONT.sans, fontSize: FS.lg, color: C.textHeading,
                  }}
                />
                {q && (
                  <button
                    type="button"
                    aria-label="Очистить"
                    onClick={() => setQ('')}
                    style={{
                      flexShrink: 0, width: 40, height: 40, border: 'none', background: 'none',
                      cursor: 'pointer', color: C.textMuted,
                      display: 'flex', alignItems: 'center', justifyContent: 'center',
                    }}
                  >
                    <X size={18} />
                  </button>
                )}
              </div>
            </div>
          }
        >
          <div style={{ padding: SP.sm, display: 'flex', flexDirection: 'column', gap: 2 }}>
            {items.length === 0 ? (
              q.trim() ? (
                <button type="button" onClick={askAi} style={sheetRowStyle}>
                  <span style={{ ...itemIco, background: C.accent, color: C.onAccent }}>
                    <SparkleIcon size={16} />
                  </span>
                  <span style={{ flex: 1, minWidth: 0 }}>
                    <span style={itemTitle}>Спросить AI</span>
                    <span style={itemHint}>«{q.trim()}» — свободным текстом</span>
                  </span>
                </button>
              ) : (
                <div style={emptyStyle}>Нет доступных действий</div>
              )
            ) : items.map((it, i) => {
              const prev = items[i - 1];
              const zone = zoneOf(it.action.section);
              // Разделитель зоны — перед первым действием зоны (как в десктопной палитре)
              const showZoneHeader = !prev || zoneOf(prev.action.section) !== zone;
              return (
                <div key={it.action.id}>
                  {showZoneHeader && <ZoneDivider title={ZONE_LABEL[zone]} first={i === 0} />}
                  <button
                    type="button"
                    onClick={() => fire(it.action)}
                    style={{
                      ...sheetRowStyle,
                      background: it.recLevel ? C.bgSelected : 'transparent',
                      // Рекомендованные — акцентная левая полоса, как в палитре
                      boxShadow: it.recLevel ? `inset 3px 0 0 ${C.accent}` : undefined,
                    }}
                  >
                    <span style={{ ...itemIco, background: it.recLevel ? C.accent : C.bgSelected, color: it.recLevel ? C.onAccent : C.accent }}>
                      {it.action.icon}
                    </span>
                    <span style={{ flex: 1, minWidth: 0 }}>
                      <span style={itemTitle}>{it.action.title}</span>
                      <span style={itemHint}>{it.action.hint}</span>
                    </span>
                    {it.recLevel && <span style={recBadge(it.recLevel)}>{levelLabel(it.recLevel)}</span>}
                  </button>
                </div>
              );
            })}
          </div>
        </MobileSheet>
      )}

      {open && !isMobile && createPortal(
        <div style={overlayStyle} onMouseDown={close}>
          <div
            style={paletteStyle}
            onMouseDown={e => e.stopPropagation()} role="dialog" aria-label="AI-палитра">
            {/* Поиск + бейдж контекста; слева — лицо хаба (аватар релевантной персоны,
                fallback — нейтральная искра) */}
            <div style={searchRow}>
              {facePersona
                ? <span style={{ display: 'flex', flex: 'none' }}><PersonaAvatar persona={facePersona} size={22} /></span>
                : <span style={{ color: C.accent, display: 'flex', flex: 'none' }}><SparkleIcon size={18} /></span>}
              <input
                ref={inputRef} value={q} onChange={e => setQ(e.target.value)} onKeyDown={onInputKey}
                placeholder="Что сделать с помощью AI…" {...NO_AUTOFILL} style={inputStyle}
              />
              {ctxLabel && <span style={ctxBadge}>{ctxLabel}</span>}
            </div>

            {/* Список */}
            <div ref={listRef} style={{ overflowY: 'auto', padding: 8, maxHeight: 'min(52vh, 400px)' }}>
              {items.length === 0 && (
                <div style={emptyStyle}>{q ? 'Ничего не найдено' : 'Нет доступных действий'}</div>
              )}
              {items.map((it, i) => {
                const prev = items[i - 1];
                const zone = zoneOf(it.action.section);
                // Разделитель зоны — перед первым действием зоны (стиль дат в списке чатов)
                const showZoneHeader = !prev || zoneOf(prev.action.section) !== zone;
                return (
                  <div key={it.action.id} data-idx={i}>
                    {showZoneHeader && <ZoneDivider title={ZONE_LABEL[zone]} first={i === 0} />}
                    <button
                      onClick={() => fire(it.action)}
                      onMouseEnter={() => setIdx(i)}
                      style={{
                        ...itemStyle,
                        background: i === idx ? C.accentLight : (it.recLevel ? C.bgSelected : 'transparent'),
                        // Рекомендованные — акцентная левая полоса, чтобы явно выделялись в общем списке
                        boxShadow: it.recLevel ? `inset 3px 0 0 ${C.accent}` : undefined,
                      }}
                    >
                      <span style={{ ...itemIco, background: it.recLevel ? C.accent : (i === idx ? C.bgWhite : C.bgSelected), color: it.recLevel ? C.onAccent : C.accent }}>{it.action.icon}</span>
                      <span style={{ flex: 1, minWidth: 0 }}>
                        <span style={itemTitle}>{it.action.title}</span>
                        <span style={itemHint}>{it.action.hint}</span>
                      </span>
                      {it.recLevel && <span style={recBadge(it.recLevel)}>{levelLabel(it.recLevel)}</span>}
                    </button>
                  </div>
                );
              })}
            </div>

            {/* Футер: хоткеи + тумблер проактивных подсказок */}
            <div style={footStyle}>
              <span><Kbd>↑↓</Kbd> навигация</span>
              <span><Kbd>↵</Kbd> выполнить</span>
              <span><Kbd>esc</Kbd> закрыть</span>
              <button onClick={toggleProactive} style={toggleBtn}
                title={proactiveOn ? 'Проактивные подсказки включены' : 'Проактивные подсказки выключены'}>
                <span style={{ ...toggleTrack, background: proactiveOn ? C.accent : C.track }}>
                  <span style={{ ...toggleThumb, transform: proactiveOn ? 'translateX(12px)' : 'translateX(0)' }} />
                </span>
                Подсказки
              </button>
            </div>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}

// Зоны палитры: действия чата, действия проекта и всё прочее («Глобально» —
// заметки/задачи/персоны/знания, не привязанные к текущему проекту/чату). Группы
// разделяются в ленте линией-разделителем (стиль дат в списке чатов).
type AiZone = 'chat' | 'project' | 'global';
const zoneOf = (section: string): AiZone => section === 'chat' ? 'chat' : section === 'project' ? 'project' : 'global';
const ZONE_LABEL: Record<AiZone, string> = { chat: 'Чат', project: 'Проект', global: 'Глобально' };

// Разделитель зоны: бледная черта по бокам + подпись в старом моно-uppercase стиле
// (как прежние заголовки групп). Черта — borderLight, чтобы не спорить с контентом.
function ZoneDivider({ title, first }: { title: string; first?: boolean }) {
  const line: React.CSSProperties = { flex: 1, height: 1, background: C.borderLight };
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: `${first ? 0 : 10}px 8px 5px` }}>
      <div style={line} />
      <span style={{ fontFamily: FONT.mono, fontSize: 10.5, textTransform: 'uppercase', letterSpacing: 0.6, color: C.textMuted, whiteSpace: 'nowrap' }}>{title}</span>
      <div style={line} />
    </div>
  );
}

function sectionLabelForScreen(screen?: string): string | null {
  switch (screen) {
    case 'notes': return 'Заметки';
    case 'calendar': return 'Задачи';
    case 'chats': return 'Чат';
    case 'project': return 'Проект';
    case 'personas': return 'Персоны';
    case 'knowledge': return 'Знания';
    case 'wall': return 'Стена';
    default: return null;
  }
}

function SparkleIcon({ size = 24 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor" aria-hidden="true">
      <path d="M12 1.6l1.9 6.2 6.2 1.9-6.2 1.9L12 17.8l-1.9-6.2L3.9 9.7l6.2-1.9z" />
      <path d="M18.6 14.4l.8 2.5 2.5.8-2.5.8-.8 2.5-.8-2.5-2.5-.8 2.5-.8z" opacity={0.7} />
    </svg>
  );
}

// Часы со стрелкой — «ждёт вашего ответа» (заголовок балуна ждущих чатов)
function AwaitingIcon({ size = 24 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor"
      strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx={12} cy={12} r={9} />
      <path d="M12 7.5V12l3 1.8" />
    </svg>
  );
}

// Пузырь диалога — строка ждущего чата в списке
function MessageIcon({ size = 24 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor"
      strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 11.5a8.38 8.38 0 0 1-9 8.4 8.5 8.5 0 0 1-3.8-.9L3 20.5l1.5-4.8A8.38 8.38 0 0 1 12 3.5a8.38 8.38 0 0 1 9 8z" />
    </svg>
  );
}

function Kbd({ children }: { children: React.ReactNode }) {
  return (
    <span style={{
      fontFamily: FONT.mono, fontSize: 11, color: C.textMuted, background: C.bgInset,
      border: `1px solid ${C.border}`, borderRadius: 5, padding: '1px 6px',
    }}>{children}</span>
  );
}

const fabStyle: React.CSSProperties = {
  // Всегда в правом нижнем углу экрана. Боковой отступ — var --cc-fab-inset: обычно
  // 20px (уютный угол), но когда справа открыт остров-панель во всю высоту, PanelZone ставит
  // 6px и кнопка прижимается плотнее к краю (меньше налезает на остров). Нижний отступ
  // отдельный (--cc-fab-bottom): в компактном режиме он равен отступу холста островов,
  // чтобы кнопка стояла на одной линии с их нижней кромкой. Угол задаёт ТОЛЬКО PanelZone;
  // на подошедший снизу композер кнопка отвечает ужиманием, а подъёмом (--cc-fab-raise,
  // его пишет только AiLauncher) — лишь когда угол занят и ужатой (см. useFabPlacement).
  // Снизу ещё safe-area.
  position: 'fixed', right: 'var(--cc-fab-inset, 20px)',
  bottom: 'calc(env(safe-area-inset-bottom, 0px) + var(--cc-fab-bottom, 20px) + var(--cc-fab-raise, 0px))',
  // Базовый размер — var --cc-fab-size: по умолчанию 54 (панель не распахнута), а когда
  // справа распахнута панель во всю высоту, PanelZone ставит 36 (компактный, не мешает).
  // При наведении переопределяется на 54 (см. button inline). Меняется плавно (transition).
  width: 'var(--cc-fab-size, 54px)', height: 'var(--cc-fab-size, 54px)',
  borderRadius: '50%', border: 'none', cursor: 'pointer',
  background: C.accent, color: C.onAccent,
  // Ореол (box-shadow) и transition переехали в CSS-класс .cc-fab — ими управляет
  // data-state (нейтральный/accent/маячок), а inline-стиль всё равно перебил бы CSS.
  // Ниже выпадающих меню (Z.dropdown): FAB висит в том же углу, что и попапы кнопок
  // композера, и на Z.modal-1 перекрывал их собой. Выше обычного контента остаётся.
  display: 'grid', placeItems: 'center', zIndex: Z.dropdown - 1,
};
// Невидимая точка в базовом углу кнопки (без подъёма) — от неё меряется место
const fabAnchorStyle: React.CSSProperties = {
  position: 'fixed', right: 'var(--cc-fab-inset, 20px)',
  bottom: 'calc(env(safe-area-inset-bottom, 0px) + var(--cc-fab-bottom, 20px))',
  width: 0, height: 0, pointerEvents: 'none', visibility: 'hidden',
};

const overlayStyle: React.CSSProperties = {
  position: 'fixed', inset: 0, background: C.overlay, zIndex: Z.modal,
  display: 'flex', alignItems: 'flex-start', justifyContent: 'center', paddingTop: '10vh',
};
const paletteStyle: React.CSSProperties = {
  width: 'min(560px, 92vw)', background: C.bgCard, border: `1px solid ${C.border}`,
  borderRadius: R.modal, boxShadow: SHADOW.modal, overflow: 'hidden',
  display: 'flex', flexDirection: 'column',
};
const searchRow: React.CSSProperties = {
  display: 'flex', alignItems: 'center', gap: 10, padding: '13px 16px 8px',
};
const inputStyle: React.CSSProperties = {
  flex: 1, minWidth: 0, border: 'none', background: 'transparent', outline: 'none',
  fontFamily: FONT.sans, fontSize: 15.5, color: C.textHeading,
};
const ctxBadge: React.CSSProperties = {
  flex: 'none', fontFamily: FONT.mono, fontSize: 10.5, textTransform: 'uppercase', letterSpacing: 0.4,
  color: C.textMuted, background: C.bgInset, border: `1px solid ${C.border}`, borderRadius: R.sm, padding: '3px 8px',
};
const itemStyle: React.CSSProperties = {
  display: 'flex', alignItems: 'center', gap: 12, width: '100%', textAlign: 'left',
  border: 'none', cursor: 'pointer', borderRadius: R.lg, padding: '9px 10px', fontFamily: FONT.sans,
};
// Строка 48 мобильной шторки (primitives.md «AI-кнопка и палитра»): быстрые действия
// строками 48 с пояснением; minHeight держит цель ≥48 (на 360 — требование c3)
const sheetRowStyle: React.CSSProperties = {
  display: 'flex', alignItems: 'center', gap: 12, width: '100%', textAlign: 'left',
  border: 'none', cursor: 'pointer', borderRadius: R.lg, padding: '8px 10px',
  fontFamily: FONT.sans, minHeight: 48,
};
const itemIco: React.CSSProperties = {
  width: 30, height: 30, borderRadius: R.md, display: 'grid', placeItems: 'center',
  color: C.accent, flex: 'none',
};
const itemTitle: React.CSSProperties = { display: 'block', fontSize: 14, fontWeight: 600, color: C.textHeading };
const itemHint: React.CSSProperties = {
  display: 'block', fontSize: 12, color: C.textMuted, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
};
const emptyStyle: React.CSSProperties = { padding: 26, textAlign: 'center', fontSize: 13.5, color: C.textMuted, fontFamily: FONT.sans };
const footStyle: React.CSSProperties = {
  display: 'flex', alignItems: 'center', gap: 16, padding: '8px 14px', borderTop: `1px solid ${C.border}`,
  fontSize: 11.5, color: C.textMuted, fontFamily: FONT.sans,
};
const toggleBtn: React.CSSProperties = {
  marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 6,
  border: 'none', background: 'transparent', cursor: 'pointer',
  fontFamily: FONT.sans, fontSize: 11.5, color: C.textMuted,
};
const toggleTrack: React.CSSProperties = {
  width: 26, height: 15, borderRadius: 999, position: 'relative', flex: 'none', transition: 'background .16s',
};
const toggleThumb: React.CSSProperties = {
  position: 'absolute', top: 2, left: 2, width: 11, height: 11, borderRadius: '50%',
  background: C.bgWhite, boxShadow: SHADOW.thumb, transition: 'transform .16s',
};

const balloonStyle: React.CSSProperties = {
  // Над кнопкой в покое — её нижний отступ (var) + текущая высота кнопки (var, −8 нахлёст)
  position: 'fixed', right: 'var(--cc-fab-inset, 20px)',
  bottom: 'calc(env(safe-area-inset-bottom, 0px) + var(--cc-fab-bottom, 20px) + var(--cc-fab-raise, 0px) + var(--cc-fab-size, 54px) - 8px)',
  width: 280, background: C.bgCard, border: `1px solid ${C.accentMuted}`, borderRadius: R.xl,
  boxShadow: SHADOW.modal, padding: '13px 14px 12px', zIndex: Z.modal - 1, fontFamily: FONT.sans,
};
const balloonHead: React.CSSProperties = { display: 'flex', alignItems: 'center', gap: 7, marginBottom: 7 };
const balloonClose: React.CSSProperties = {
  marginLeft: 'auto', border: 'none', background: 'none', cursor: 'pointer', color: C.textMuted, fontSize: 16, lineHeight: 1, padding: 2,
};
const balloonPrimary: React.CSSProperties = {
  border: 'none', background: C.accent, color: C.onAccent, borderRadius: R.md, padding: '7px 12px',
  fontFamily: FONT.sans, fontSize: 12.5, fontWeight: 600, cursor: 'pointer',
};
const balloonGhost: React.CSSProperties = {
  border: `1px solid ${C.border}`, background: 'transparent', color: C.textMuted, borderRadius: R.md, padding: '7px 12px',
  fontFamily: FONT.sans, fontSize: 12.5, fontWeight: 600, cursor: 'pointer',
};

// Hover-балун со списком рекомендаций (шире проактивного, с прокруткой при длинном списке)
const hoverBalloonStyle: React.CSSProperties = {
  // Показывается на наведении, когда кнопка выросла до 54 — её нижний отступ (var) + высота
  position: 'fixed', right: 'var(--cc-fab-inset, 20px)',
  bottom: 'calc(env(safe-area-inset-bottom, 0px) + var(--cc-fab-bottom, 20px) + var(--cc-fab-raise, 0px) + 46px)',
  width: 300, maxHeight: '60vh', overflowY: 'auto', background: C.bgCard, border: `1px solid ${C.accentMuted}`,
  borderRadius: R.xl, boxShadow: SHADOW.modal, padding: '12px 12px 10px', zIndex: Z.modal - 1, fontFamily: FONT.sans,
};
const hoverItemStyle: React.CSSProperties = {
  display: 'flex', alignItems: 'center', gap: 10, width: '100%', textAlign: 'left',
  border: 'none', background: 'transparent', cursor: 'pointer', borderRadius: R.md, padding: '7px 8px',
};
// Бейдж уровня рекомендации (палитра + hover-балун)
function recBadge(level: SuggestionLevel): React.CSSProperties {
  const strong = level === 'strong';
  return {
    flex: 'none', fontFamily: FONT.mono, fontSize: 9.5, textTransform: 'uppercase', letterSpacing: 0.4,
    color: strong ? C.onAccent : C.accent, background: strong ? C.accent : C.accentLight,
    borderRadius: R.sm, padding: '2px 6px',
  };
}
