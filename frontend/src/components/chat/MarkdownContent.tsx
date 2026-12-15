import { useState, useEffect, useContext, useMemo, useRef, memo, type CSSProperties, type ReactNode } from 'react';
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Prism as SyntaxHighlighter } from 'react-syntax-highlighter';
import { oneDark } from 'react-syntax-highlighter/dist/esm/styles/prism';
import { FileText } from 'lucide-react';
import { MermaidDiagram } from '../MermaidDiagram';
import { CodeBlockFrame } from './CodeCopyButton';
import { ReaderLinkWrap } from './ReaderLinkButton';
import { api } from '../../lib/api';
import { C, FONT, SP } from '../../lib/design';
import { readStoredToken } from '../../lib/offline';
import { ICON_SIZE, ICON_STROKE } from '../ui/icons';
import { ImageLightbox } from '../ui/ImageLightbox';
import { relPathTree } from '../../lib/paths';
import {
  useProjectFileIndex, lookupProjectFile, locateFile, peekLocatedFile, FILE_LIKE_MENTION,
  type LocatedFile, type ProjectFileIndex,
} from '../../lib/projectFileIndex';
import { withImageLimit } from '../../lib/concurrency';
import { useInView } from '../../lib/useInView';
import { ChatProjectContext, ChatTreePathContext, ChatOpenFileContext, ChatSessionContext, FeatureLinkContext, ChildFeedContext } from './contexts';

// Абсолютный путь (Windows-диск или POSIX) — для A1: упоминание вне корня проекта тоже
// становится ссылкой (открытие само покажет ошибку, если файла на самом деле нет).
const ABS_PATH_RE = /^[A-Za-z]:[\\/]|^\//;
// Windows-диск отдельно: POSIX-ветка (голый `/...`) требует ещё и «похоже на файл»
// (FILE_LIKE_MENTION) — иначе роуты вида /api/mcp/calls, /hubs/session становятся
// ссылками на несуществующий файл и ведут в 404 хост-вьювера.
const WINDOWS_ABS_PATH_RE = /^[A-Za-z]:[\\/]/;

// Внешний URL — не путь дерева (R-F2a MAJOR-1): `scheme://`, `www.` или `//host/…`
// (последнее ABS_PATH_RE приняла бы абсолютным путём). Общий guard для обеих веток
// `a`-хэндлера: resolveFileMention и featureLinks (читалка фичи, W4-LINK-F).
function isExternalUrl(p: string): boolean {
  return p.includes('://') || p.startsWith('www.') || p.startsWith('//');
}

// A1: абсолютный путь становится ссылкой без проверки существования в индексе — но
// только если это Windows-путь (диск) либо POSIX-путь, похожий на файл (есть расширение).
// Голый POSIX-роут без расширения (/api/mcp/calls, /hubs/session) — обычный текст.
export function isFileLikeAbsPath(p: string): boolean {
  if (!ABS_PATH_RE.test(p)) return false;
  return WINDOWS_ABS_PATH_RE.test(p) || FILE_LIKE_MENTION.test(p);
}

// Кэш уже загруженных картинок проекта: «projectId|путь» → data-URL. Модульный, потому
// что переживает перемонтирование компонента: лента перерисовывается на каждом обновлении
// чата, и без кэша картинка каждый раз уходила бы в «Загрузка…» и заново тянула base64.
// Лимит — простой FIFO: base64 крупных скриншотов держать в памяти пачками ни к чему.
const IMAGE_CACHE_LIMIT = 24;
const _imageCache = new Map<string, string>();

function cacheImage(key: string, dataUrl: string): void {
  if (_imageCache.size >= IMAGE_CACHE_LIMIT) {
    const oldest = _imageCache.keys().next();
    if (!oldest.done) _imageCache.delete(oldest.value);
  }
  _imageCache.set(key, dataUrl);
}

// Дедуп идущих загрузок: пока base64 картинки в полёте, повторные рендеры (лента
// перерисовывается на каждом обновлении объекта проекта) переиспользуют один и тот же
// промис, а не плодят дублирующие запросы. Без этого на медленном канале десятки
// перезапросов одной картинки забивали пул соединений браузера (HTTP/1.1 ~6 на origin),
// из-за чего health-ping не пролезал и приложение мигало online/offline.
const _imageInflight = new Map<string, Promise<string | null>>();

// Загрузка картинки проекта как data-URL с дедупом и модульным кэшем.
// sessionId (F2a, разрез §4) идёт в files.content: бэкенд резолвит rel в дереве чата,
// а не в анкере проекта; ключ кэша тоже содержит sessionId — один rel в разных чатах
// может резолвиться в разные файлы. Резолвера здесь нет: путь передаётся как есть.
// null — контент не картинка либо сбой. Реальный fetch к одному cacheKey — ровно один.
function loadProjectImage(projectId: string, rel: string, cacheKey: string, sessionId?: string): Promise<string | null> {
  const hit = _imageCache.get(cacheKey);
  if (hit) return Promise.resolve(hit);
  const flying = _imageInflight.get(cacheKey);
  if (flying) return flying;
  const p = withImageLimit(() => api.files.getContent(projectId, rel, undefined, sessionId ? { sessionId } : undefined))
    .then(r => {
      if (r.isImage && r.base64) {
        const dataUrl = `data:${r.mimeType ?? 'image/png'};base64,${r.base64}`;
        cacheImage(cacheKey, dataUrl);
        return dataUrl;
      }
      return null;
    })
    .catch(() => null)
    .finally(() => { _imageInflight.delete(cacheKey); });
  _imageInflight.set(cacheKey, p);
  return p;
}

// Путь картинки относительно корня проекта (Claude мог дать абсолютный путь внутри проекта)
function toProjectRelative(src: string, rootPath: string): string {
  let rel = src.replace(/\\/g, '/');
  const root = rootPath.replace(/\\/g, '/');
  if (rel.toLowerCase().startsWith(root.toLowerCase())) rel = rel.slice(root.length);
  return rel.replace(/^\/+/, '');
}

// Картинка из markdown: внешние URL (http/https/data) — напрямую; локальный путь файла
// проекта (например, картинка, скачанная Claude) — грузим через API и показываем как data-URL.
export function ChatImage({ src, alt }: { src?: string; alt?: string }) {
  const project = useContext(ChatProjectContext);
  const childFeed = useContext(ChildFeedContext);
  // /api/proxy?... — уже проксированный URL (от urlTransform)
  const isRemote = !!src && /^(https?:|data:|\/api\/proxy)/i.test(src);
  // Детская лента («Знания репетитора», §8 п.5): внешние картинки (http(s): и /api/proxy)
  // не грузятся — вместо них подпись alt текстом; data: остаётся картинкой. Условие
  // вычисляется здесь, а применяется в финальных ветках рендера (ниже): ранний return до
  // хуков ниже нарушал Rules of Hooks — при смене src (внешняя → data:) или провайдера без
  // ремоунта тот же экземпляр перемонтировался с чистыми useState (в React 18 это ещё и
  // роняло ленту «Rendered fewer/more hooks»; ревью 6b50faac).
  const blocked = childFeed && isRemote && !!src && !/^data:/i.test(src);
  // Примитивы (id/rel/ключ), а не объект project: смена ССЫЛКИ projectCtx при неизменных
  // id/rootPath не должна дёргать перезагрузку картинки.
  const projectId = !isRemote ? project?.id ?? null : null;
  const rel = src && !isRemote && project ? toProjectRelative(src, project.rootPath) : null;
  // Ключ кэша дополняется sessionId чата (F2a, §4): один rel в разных чатах резолвится
  // в разные файлы — общий ключ смешал бы картинки из разных деревьев.
  const sessionId = useContext(ChatSessionContext);
  const cacheKey = projectId && rel ? `${projectId}|${sessionId ?? ''}|${rel}` : null;
  // Кэш читаем на рендере, а не через setState в эффекте: после перемонтирования картинка
  // должна стоять сразу, без промежуточного «Загрузка…» — это и есть мигание.
  const cached = cacheKey ? _imageCache.get(cacheKey) ?? null : null;
  // resolved — вместе с ключом: если src сменится во время запроса (стримящийся текст),
  // ответ старого ключа не должен подставиться в новую картинку.
  const [resolved, setResolved] = useState<{ key: string; url: string } | null>(null);
  const [failed, setFailed] = useState(false);
  const [lightbox, setLightbox] = useState(false);
  // Не фетчим, пока картинка вне viewport: лента не виртуализирована, и без этого все картинки
  // разных сообщений фетчатся разом, забивая пул браузера. Remote (http/data/proxy) тут не нужен —
  // они идут через нативный <img loading="lazy">, а для них ранний return по !projectId.
  const [wrapRef, inView] = useInView({ rootMargin: '300px' });

  // Фетч стартует на рендере, а не в эффекте: loadProjectImage дедуплицирует по cacheKey
  // (повторные рендеры переиспользуют тот же промис), поэтому перерисовки ленты не плодят
  // запросы. При таком порядке вызов видим тестам, которые рендерят компонент через
  // renderToStaticMarkup, — эффект в SSR не выполняется.
  if (!isRemote && projectId && rel && cacheKey && !cached && !failed && inView) {
    loadProjectImage(projectId, rel, cacheKey, sessionId ?? undefined)
      .then(dataUrl => {
        if (dataUrl) setResolved({ key: cacheKey, url: dataUrl });
        else setFailed(true);
      });
  }

  const finalSrc = isRemote ? src : cached ?? (resolved?.key === cacheKey ? resolved.url : null);

  // ref — на ветках, которые рисуют плейсхолдер или картинку (failed/загрузка/<a>): пока картинки
  // нет, в DOM только плейсхолдер, и без ref на нём IntersectionObserver ничего не наблюдает →
  // inView вечно false → fetch не стартует никогда. У blocked ref нет: та ветка рисует только
  // alt-текст, а fetch внешних картинок в детской ленте всё равно не происходит (isRemote) —
  // наблюдать там не за чем.
  // Blocked — первой веткой: при смене локальной картинки на внешнюю в детской ленте
  // старое состояние (failed/resolved) не должно показаться вместо alt-подписи.
  if (blocked) return alt ? <span>{alt}</span> : null;
  if (failed) return <span ref={wrapRef} style={{ fontSize: 13, color: C.textMuted }}>🖼 {alt || src}</span>;
  if (!finalSrc) return <span ref={wrapRef} style={{ fontSize: 13, color: C.textMuted }}>Загрузка изображения…</span>;

  // Клик открывает лайтбокс, а не вкладку: картинки проекта — data:-URL, а на data: браузер
  // вкладку верхнего уровня не пускает (открывалась пустая). href оставлен для «открыть в новой
  // вкладке» у внешних картинок.
  return (
    <>
      <a ref={wrapRef} href={finalSrc} target="_blank" rel="noopener noreferrer"
        onClick={e => { e.preventDefault(); setLightbox(true); }}
        style={{ display: 'block', margin: '6px 0' }}>
        <img src={finalSrc} alt={alt ?? ''} loading="lazy" onError={() => setFailed(true)}
          style={{ maxWidth: '100%', height: 'auto', display: 'block', borderRadius: 8, border: `1px solid ${C.border}`, cursor: 'zoom-in' }} />
      </a>
      {lightbox && <ImageLightbox src={finalSrc} alt={alt} onClose={() => setLightbox(false)} />}
    </>
  );
}

// Однострочный код в тексте (`путь` / `флаг`) — общий стиль для обычного кода и ссылки на файл
const INLINE_CODE: CSSProperties = {
  fontFamily: FONT.mono, background: C.bgInset, padding: '1px 5px',
  borderRadius: 4, fontSize: '0.88em', color: C.accent,
};

// Ссылка на файл проекта в тексте ассистента: открывает файл на просмотр там же, где
// дерево и карточки инструментов. Рендерится только для файлов, которые реально есть
// в проекте — битых ссылок и «открыл, а там 404» не бывает.
// title — подпись подсказки по умолчанию «Открыть {path}»; передают, когда цель не файл
// (документ фичи), чтобы подсказка не показывала id.
export function FileLink({ path, onOpen, mono, title, children }: {
  path: string;
  onOpen: (path: string) => void;
  mono?: boolean;
  title?: string;
  children: ReactNode;
}) {
  const [hover, setHover] = useState(false);
  return (
    <span
      onClick={() => onOpen(path)}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      title={title ?? `Открыть ${path}`}
      style={{
        ...(mono ? INLINE_CODE : null),
        // display:inline — фикс дефекта b1b799f7 (c2): padding INLINE_CODE, как у фолбэка
        // <code>, остаётся вне строкового бокса, и высота строки/блока не меняется при
        // разрешении ленивой ссылки. С inline-flex тот же padding входил в строчный бокс:
        // +1.84 px (1280) и +1.85 px (360) при резолве, соседний контент сдвигался на ~2 px.
        display: 'inline',
        color: C.accent, cursor: 'pointer',
        textDecoration: hover ? 'underline' : 'none',
      }}
    >
      {/* Иконка — inline-block внутри строкового бокса: vertical-align:middle центрирует её
          по строке, 14 px иконки помещаются в область контента строки и строку не
          поднимают; marginRight заменяет старый flex-gap. */}
      <FileText size={ICON_SIZE.xs} strokeWidth={ICON_STROKE}
        style={{ display: 'inline-block', verticalAlign: 'middle', marginRight: SP.xxs }} />
      {children}
    </span>
  );
}

// «Ленивое» упоминание: его нет в индексе и оно не абсолютное — резолвит пакетный
// кэш locate (F1b). Пока ответа нет (или ответ «не найдено»), текст остаётся обычным:
// второго резолвера здесь нет — порядок проверок в resolveFileMention, тут только
// ожидание ответа. Для локальных проектов locate не уходит в сеть: projectRequest
// отказывает POST files/locate до сети (его нет в маршрутах агента/ретранслятора).
export function DeferredFileLink({ raw, children, mono }: {
  raw: string;
  children: ReactNode;
  mono?: boolean;
}) {
  const project = useContext(ChatProjectContext);
  const onOpenFile = useContext(ChatOpenFileContext);
  const sessionId = useContext(ChatSessionContext);
  // Seed из кэша locate при монтировании (дефект b1b799f7): ссылка, чей locate уже
  // отвечал, сразу рисуется FileLink с иконкой — при перемонтировании реплики
  // (окно ленты, смена ключей) иконка не пропадает на время повторного запроса.
  // Кэш протух или пути не было — hit null, как раньше: ссылку дорезолвит эффект
  // ниже (locateFile отвечает из кэша мгновенно, если запрос ещё свежий).
  const [hit, setHit] = useState<LocatedFile | null>(() =>
    project?.id ? peekLocatedFile(project.id, raw, sessionId ?? undefined) : null);
  useEffect(() => {
    if (!project?.id || !onOpenFile) return;
    let cancelled = false;
    locateFile(project.id, raw, sessionId ?? undefined)
      .then(h => { if (!cancelled) setHit(h); });
    return () => { cancelled = true; };
  }, [project?.id, onOpenFile, raw, sessionId]);
  if (hit) return <FileLink path={hit.path} onOpen={onOpenFile!} mono={mono}>{children}</FileLink>;
  if (mono) return <code style={INLINE_CODE}>{children}</code>;
  return <>{children}</>;
}

// Порядок резолва упоминания пути (F2a, разрез §4): индекс → абсолютный путь (A1) →
// «ленивый» кэш locate. Результат: {path} — файл есть в индексе основного дерева;
// {path,label} — абсолютный путь, существование не проверяем (A1: открытие само
// покажет ошибку); {lazy} — относительный путь, похожий на файл, которого нет в
// индексе: ссылка станет ссылкой только после ответа locate (DeferredFileLink).
// null — обычный текст. Инвариант «ссылка рендерится только на существующий файл»
// сохраняется: до ответа locate ссылки нет.
export function resolveFileMention(
  index: ProjectFileIndex,
  project: { rootPath: string },
  treePath: string | null,
  raw: string,
): { path: string; label?: string } | { lazy: string } | null {
  const known = lookupProjectFile(index, raw, project.rootPath);
  if (known) return { path: known };
  let p = raw.trim().split(/[#?]/)[0];
  if (!p) return null;
  try { p = decodeURIComponent(p); } catch { /* не URL-экранирован — как есть */ }
  // Внешний URL отсекается общим isExternalUrl (R-F2a MAJOR-1). Без отсечения такая
  // ссылка уходила в lazy-резолв и молчала текстом; теперь null — она идёт в ReaderLinkWrap.
  if (isExternalUrl(p)) return null;
  if (isFileLikeAbsPath(p)) {
    const label = relPathTree(p, project.rootPath, treePath);
    return { path: p, label: label !== p ? label : undefined };
  }
  // Голое имя без слэша в locate не отправляем: его резолвит B1 по индексу, а
  // угадывать по голому имени между деревьями — не наш случай.
  if (p.includes('/') && FILE_LIKE_MENTION.test(p)) return { lazy: p };
  return null;
}

// Служебные маркеры протоколов — не для глаз: завершение цикла «до готово»
// (<promise>ГОТОВО</promise>, слово-обещание конфигурируемо на бэкенде), остановка и
// ожидание того же цикла (<blocked>причина</blocked>, <waiting>чего ждёшь</waiting> —
// см. OmoPrompts.WorkLoopSection/WorkLoopWaitingTick) и протокол «Командной реализации» —
// <team:work>постановка</team>, <escalate:вид>…</escalate>.
// Парные маркеры ищем ПОЗИЦИОННО: [открывающий тег, закрывающий тег], обе границы — вне
// код-фрагментов, и вырезаем диапазон [openStart, closeEnd) из исходного текста целиком,
// вместе с вложенным кодом: fenced-блок внутри <team:work> не разрывает пару (рез по
// сегментам показывал код-фенс и хвост постановки как обычный текст). Та же семантика,
// что у бэкенда (SessionManager.FindPairedMarkerOutsideCode + StripTeamProtocolMarkers,
// TryExtractBlockedMarker/TryExtractWaitingMarker): зачистка и разбор не расходятся.
// Закрытие по имени (</team:work>, </escalate:check>) терпим — как и парсер бэкенда;
// blocked/waiting/promise закрываются только точным тегом (бэкенд их так же не варьирует).
const PAIRED_MARKERS: ReadonlyArray<readonly [RegExp, RegExp]> = [
  [/<escalate:[a-z]+>/i, /<\/escalate(?::\w+)?>/i],
  [/<team:work>/i, /<\/team(?::work)?>/i],
  // Снятие блокера штабом (<team:resolved>суть</team>) — бэкенд вырезает его так же
  // (TeamProtocolMarkers.StripTeamProtocolMarkers); без пары здесь тег становился
  // markdown-автоссылкой «team:resolved»
  [/<team:resolved>/i, /<\/team(?::resolved)?>/i],
  [/<promise>/i, /<\/promise>/i],
  [/<blocked>/i, /<\/blocked>/i],
  [/<waiting>/i, /<\/waiting>/i],
];
// Незакрытый открывающий тег в хвосте — ход ещё стримится, закрывающий тег придёт позже;
// без этого пользователь успевает прочитать «<team:work>Создать …» целиком. Хвост прячем
// до конца текста (включая код-блок внутри незакрытой постановки), а не до фенса.
const OPEN_TAGS = /<(?:promise|blocked|waiting|team:work|team:resolved|escalate:[a-z]+)>/gi;
// Осиротевший закрывающий тег без пары (повторное закрытие, цитата закрытия отдельно от
// открытия) — служебный синтаксис протокола, человеку не место ни в какой форме
// (симметрично OrphanCloserRegex бэкенда)
const ORPHAN_CLOSERS = /<\/team(?::work)?>|<\/escalate(?::\w+)?>|<\/promise>/gi;
// Код-фрагменты (```блок``` и `инлайн`) — зона, где маркер остаётся как есть: там его
// цитируют, объясняя протокол. Так же его игнорируют и детекторы бэкенда
// (SessionManager.ParseWorkMarker / ParseEscalationMarker / проверка promise).
// Незакрытый фенс тянем до конца текста — стрим ещё не дописал закрывающие ```.
const CODE_SPANS = /```[\s\S]*?(?:```|$)|`[^`\n]*`/g;

// matchAll требует флаг g; теги выше объявлены без него, чтобы не таскать lastIndex
function global(re: RegExp): RegExp {
  return new RegExp(re.source, re.flags + 'g');
}

function codeRanges(text: string): [number, number][] {
  return [...text.matchAll(CODE_SPANS)].map(m => [m.index, m.index + m[0].length] as [number, number]);
}

function outsideCode(ranges: [number, number][], start: number, end: number): boolean {
  return !ranges.some(([s, e]) => start < e && end > s);
}

// Первый парный маркер, у которого ОБА тега вне код-фрагментов: границы [openStart, closeEnd).
function findPairedOutsideCode(text: string, open: RegExp, close: RegExp): [number, number] | null {
  const ranges = codeRanges(text);
  for (const om of text.matchAll(global(open))) {
    const openStart = om.index;
    const openEnd = openStart + om[0].length;
    if (!outsideCode(ranges, openStart, openEnd)) continue;
    for (const cm of text.matchAll(global(close))) {
      if (cm.index < openEnd) continue;
      if (outsideCode(ranges, cm.index, cm.index + cm[0].length))
        return [openStart, cm.index + cm[0].length];
    }
  }
  return null;
}

function stripPairedMarkers(text: string): string {
  for (const [open, close] of PAIRED_MARKERS) {
    for (;;) {
      const found = findPairedOutsideCode(text, open, close);
      if (!found) break;
      text = text.slice(0, found[0]) + text.slice(found[1]);
    }
  }
  return text;
}

function stripOrphanClosers(text: string): string {
  const ranges = codeRanges(text);
  let out = '';
  let last = 0;
  for (const m of text.matchAll(ORPHAN_CLOSERS)) {
    if (!outsideCode(ranges, m.index, m.index + m[0].length)) continue;
    out += text.slice(last, m.index);
    last = m.index + m[0].length;
  }
  return out + text.slice(last);
}

// Пары уже вырезаны выше: оставшийся открывающий тег вне кода — маркер ещё не закрылся.
// Прячем с него и до конца текста: тело маркера — постановка, не для глаз.
function stripUnresolvedOpenTail(text: string): string {
  const ranges = codeRanges(text);
  for (const m of text.matchAll(OPEN_TAGS)) {
    if (outsideCode(ranges, m.index, m.index + m[0].length))
      return text.slice(0, m.index);
  }
  return text;
}

export function stripServiceMarkers(text: string): string {
  return stripUnresolvedOpenTail(stripOrphanClosers(stripPairedMarkers(text)))
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const REMARK_PLUGINS = [remarkGfm];

// Рендеры, не зависящие от проекта, — константа модуля: их ссылки не меняются никогда.
// Внутри useMemo они пересоздавались бы на каждом обновлении индекса файлов (а он
// перезагружается при любом изменении дерева, то есть каждые несколько секунд, пока агент
// работает) — и ChatImage внутри <p> перемонтировался, теряя открытый лайтбокс.
const STATIC_COMPONENTS: Components = {
  p: ({ children }) => (
    <p style={{ margin: '0 0 8px 0', lineHeight: 1.6 }}>{children}</p>
  ),
  h1: ({ children }) => (
    <h1 style={{ fontFamily: '"PT Serif", Georgia, serif', fontSize: 20, fontWeight: 600, margin: '10px 0 6px', color: C.textHeading, letterSpacing: '-0.01em' }}>{children}</h1>
  ),
  h2: ({ children }) => (
    <h2 style={{ fontFamily: '"PT Serif", Georgia, serif', fontSize: 17, fontWeight: 600, margin: '8px 0 5px', color: C.textHeading, letterSpacing: '-0.01em' }}>{children}</h2>
  ),
  h3: ({ children }) => (
    <h3 style={{ fontFamily: '"PT Serif", Georgia, serif', fontSize: 15, fontWeight: 600, margin: '6px 0 4px', color: C.textHeading }}>{children}</h3>
  ),
  pre: ({ children }) => <>{children}</>,
  ul: ({ children }) => <ul style={{ paddingLeft: 18, margin: '2px 0 8px' }}>{children}</ul>,
  ol: ({ children }) => <ol style={{ paddingLeft: 18, margin: '2px 0 8px' }}>{children}</ol>,
  li: ({ children }) => <li style={{ marginBottom: 3, lineHeight: 1.6 }}>{children}</li>,
  blockquote: ({ children }) => (
    <blockquote style={{ borderLeft: `3px solid ${C.accent}`, paddingLeft: 12, margin: '6px 0', color: C.textSecondary, fontStyle: 'italic' }}>
      {children}
    </blockquote>
  ),
  // Картинки из markdown: внешние URL — напрямую, локальные пути файлов проекта — через API
  img: ({ src, alt }) => {
    if (!src) return null;
    return <ChatImage src={src} alt={alt ?? ''} />;
  },
  strong: ({ children }) => <strong style={{ fontWeight: 600 }}>{children}</strong>,
  hr: () => <hr style={{ border: 'none', borderTop: `1px solid ${C.border}`, margin: '10px 0' }} />,
  table: ({ children }) => (
    <div style={{ overflowX: 'auto', margin: '6px 0' }}>
      <table style={{ borderCollapse: 'collapse', minWidth: '100%', fontSize: 13 }}>{children}</table>
    </div>
  ),
  th: ({ children }) => (
    <th style={{ border: `1px solid ${C.border}`, padding: '6px 10px', background: C.bgInset, fontWeight: 600, textAlign: 'left' }}>{children}</th>
  ),
  td: ({ children }) => (
    <td style={{ border: `1px solid ${C.border}`, padding: '6px 10px' }}>{children}</td>
  ),
};

const COMPACT_COMPONENTS: Components = {
  p: ({ children }) => <p style={{ margin: '0 0 4px 0', lineHeight: 1.5 }}>{children}</p>,
  ul: ({ children }) => <ul style={{ paddingLeft: 18, margin: '0 0 4px' }}>{children}</ul>,
  ol: ({ children }) => <ol style={{ paddingLeft: 18, margin: '0 0 4px' }}>{children}</ol>,
};

// Рендер текста Claude с поддержкой Markdown.
// memo + мемоизированная карта components: react-markdown использует её функции как ТИПЫ
// элементов, поэтому новая ссылка на каждый рендер размонтировала бы поддерево целиком.
// Для картинок это выливалось в мигание — ChatImage терял загруженный data-URL и тянул
// файл заново (лента перерисовывается на каждом обновлении объекта проекта).
// compact — короткие плашки (голос оркестратора): абзацы почти без отступа, последний — вовсе без него.
export const MarkdownContent = memo(function MarkdownContent({ text, compact = false }: { text: string; compact?: boolean }) {
  const project = useContext(ChatProjectContext);
  const treePath = useContext(ChatTreePathContext);
  const onOpenFile = useContext(ChatOpenFileContext);
  const featureLinks = useContext(FeatureLinkContext);
  const childFeed = useContext(ChildFeedContext);
  const fileIndex = useProjectFileIndex(project?.id ?? null);

  // Снимок «живых» значений для замыканий карты components (дефект b1b799f7 — мигающая
  // иконка у ссылок на файлы). Индекс файлов перезагружается раз в TTL (60 с), объект
  // проекта обновляется во время хода — у fileIndex/project/onOpenFile меняется ССЫЛКА.
  // Пока они в зависимостях useMemo, карта получала новые ссылки функций code/a, а
  // react-markdown использует эти ссылки как ТИПЫ элементов: каждое такое обновление
  // размонтировало бы все поддеревья code/a, DeferredFileLink терял результат locate
  // и иконка файловой ссылки на кадр пропадала — во время хода повторяясь. Замыкания
  // читают значения из ref в момент вызова, а карта от ссылок не зависит; подписка
  // useProjectFileIndex по-прежнему перерисовывает компонент при перезагрузке индекса, и
  // ссылки дорезолвиваются на этом же проходе — без размонтирования.
  const live = useRef({ project, treePath, onOpenFile, featureLinks, fileIndex });
  // Запись в теле рендера намеренная (ревью 9e2b3e41, п.3) — в useEffect/useLayoutEffect
  // не переносим. Замыкания читают снимок в ТОМ ЖЕ проходе: react-markdown рендерит
  // поддерево code/a только после возврата MarkdownContent, эффект же срабатывает после
  // commit'а — снимок отстал бы на проход, а ре-рендер никто не звал бы (запись в ref его
  // не провоцирует): после TTL-перезагрузки индекса (fileIndex — новый Map из
  // useSyncExternalStore) ссылки резолвились бы по СТАРОМУ индексу до постороннего
  // перерендера. Запись безопасна: ref локален компоненту, каждый закоммиченный проход
  // перезаписывает его до чтения замыканиями; concurrent-отброшенный рендер наружу не
  // выходит — следующий закоммиченный перезапишет значения (стор перерисовку гарантирует).
  live.current = { project, treePath, onOpenFile, featureLinks, fileIndex };

  const urlTransform = useMemo(() => (url: string, key: string) => {
    // Медиа-домены (fal/glif) src — блокируем: медиа уже показаны в MediaBlock из tool_result
    if (key === 'src' && matchesHosts(url, MEDIA_HOSTS)) return null;
    // Схемы читалки фичи (W4-LINK-F) — сквозные: defaultUrlTransform вырезал бы их как
    // неизвестный протокол, а «featurelink:docs/…» — сама цель ссылки, не URL.
    if (/^feature(link|doc):/.test(url)) return url;
    // Детская лента (§8 п.5): data:картинки встроенные — в детской ленте они остаются
    // картинками. Во взрослой defaultUrlTransform режет data: как неизвестный протокол
    // (safeProtocol его не содержит) — там поведение не меняется.
    if (childFeed && key === 'src' && /^data:image\//i.test(url)) return url;
    // Абсолютный путь (в т.ч. вне корня проекта, A1) — оставляем как есть: defaultUrlTransform
    // режет его, приняв «C:» за неизвестный протокол; существование не проверяем —
    // resolveFileMention сам решит, стал ли он ссылкой на файл
    if (project && ABS_PATH_RE.test(url)) return url;
    // остальные внешние URL (src и href) — через прокси если домен разрешён
    return isProxiable(url) ? proxyUrl(url) : defaultUrlTransform(url);
  }, [project, childFeed]);

  const components = useMemo<Components>(() => {
    // Значения — из live.current в момент рендера элементов, не из замыкания рендера
    // MarkdownContent: см. снимок выше. Вне проекта и без обработчика открытия фича
    // молчит — текст как раньше.
    const mentionOf = (raw?: string | null) => {
      const { project: p, treePath: tp, fileIndex: fi, onOpenFile: of } = live.current;
      return p && of ? resolveFileMention(fi, p, tp, raw ?? '') : null;
    };
    return {
        ...STATIC_COMPONENTS,
        ...(compact ? COMPACT_COMPONENTS : null),
        code: ({ className, children, ...props }) => {
          const language = /language-(\w+)/.exec(className || '')?.[1];
          const text = String(children).replace(/\n$/, '');
          if (language === 'mermaid') {
            return <MermaidDiagram code={text} />;
          }
          // ```ui — служебная Gallery-разметка glif: показываем обычным код-блоком,
          // медиа рендерятся из resource_link/assets результата инструмента
          if (language === 'ui') {
            return (
              <pre style={{ background: C.outputBg, border: `1px solid ${C.outputBorder}`, borderRadius: 8, padding: '10px 14px', margin: '6px 0', overflowX: 'auto' }}>
                <code style={{ fontFamily: FONT.mono, fontSize: 12.5, color: C.textPrimary, lineHeight: 1.5 }} {...props}>{text}</code>
              </pre>
            );
          }
          if (language) {
            return (
              <CodeBlockFrame text={text}>
                <SyntaxHighlighter
                  language={language}
                  style={oneDark}
                  customStyle={{ borderRadius: 8, fontSize: 12.5, margin: '6px 0', padding: '10px 14px', fontFamily: FONT.mono, overflowX: 'auto' }}
                >
                  {text}
                </SyntaxHighlighter>
              </CodeBlockFrame>
            );
          }
          if (text.includes('\n')) {
            // Код без указания языка — на светлой панели вывода (лёгкий тёплый фон вместо тёмного)
            return (
              <CodeBlockFrame text={text}>
                <pre style={{ background: C.outputBg, border: `1px solid ${C.outputBorder}`, borderRadius: 8, padding: '10px 14px', margin: '6px 0', overflowX: 'auto' }}>
                  <code style={{ fontFamily: FONT.mono, fontSize: 12.5, color: C.textPrimary, lineHeight: 1.5 }} {...props}>{text}</code>
                </pre>
              </CodeBlockFrame>
            );
          }
          // Путь к файлу проекта в бэктиках — кликабельная ссылка на просмотр;
          // «ленивый» относительный путь — ссылка только после ответа locate (F2a).
          const mention = mentionOf(text);
          if (mention) {
            if ('lazy' in mention) return <DeferredFileLink raw={mention.lazy} mono>{children}</DeferredFileLink>;
            return <FileLink path={mention.path} onOpen={live.current.onOpenFile!} mono>{mention.label ?? children}</FileLink>;
          }
          return (
            <code style={INLINE_CODE} {...props}>
              {children}
            </code>
          );
        },
        a: ({ children, href }) => {
          // Детская лента («Знания репетитора», §8 п.5): ссылок наружу нет — текст ссылки
          // без href и без FileLink/ReaderLinkWrap (ребёнок никуда не уходит по клику).
          if (childFeed) return <>{children}</>;
          // W4-LINK-F: читалка документов фичи — ссылки между её документами. Читалка
          // переписывает [[…]] в featuredoc: (другой документ фичи) и featurelink: (файл
          // дерева фичи); относительный путь внутри дерева фичи распознаётся здесь.
          // Цель читается через резолв featureId (W4-5B2), существование тут не проверяется:
          // открытие само покажет «не найдено» — тот же приём, что A1 для абсолютных путей.
          const featureLinks = live.current.featureLinks;
          if (featureLinks && href) {
            if (href.startsWith('featuredoc:')) {
              const id = decodeURIComponent(href.slice('featuredoc:'.length));
              return <FileLink path={id} onOpen={featureLinks.openDocument} title="Открыть документ фичи">{children}</FileLink>;
            }
            if (href.startsWith('featurelink:')) {
              const path = decodeURIComponent(href.slice('featurelink:'.length));
              return <FileLink path={path} onOpen={featureLinks.openFile}>{children}</FileLink>;
            }
            const rel = href.trim().split(/[#?]/)[0];
            // Внешний URL — не файл дерева фичи (та же форма, что R-F2a MAJOR-1): общий
            // guard отсекает его до FileLink, ссылка falls through в ReaderLinkWrap.
            if (rel && !isExternalUrl(rel) && !ABS_PATH_RE.test(rel) && rel.includes('/') && FILE_LIKE_MENTION.test(rel)) {
              return <FileLink path={rel} onOpen={featureLinks.openFile}>{children}</FileLink>;
            }
          }
          // Ссылка на файл проекта ([гайд](docs/…)) открывает его на просмотр, а не наружу.
          // Текст ссылки — как написал автор markdown, label из resolveFileMention сюда не идёт.
          // «Ленивый» относительный путь остаётся обычным текстом, пока locate не ответил:
          // битых ссылок на несуществующие файлы не остаётся (разрез §4).
          const mention = mentionOf(href);
          if (mention) {
            if ('lazy' in mention) return <DeferredFileLink raw={mention.lazy}>{children}</DeferredFileLink>;
            return <FileLink path={mention.path} onOpen={live.current.onOpenFile!}>{children}</FileLink>;
          }
          // Внешняя ссылка: сам <a>, перехват клика в панель «Чтение» и кнопка-компаньон
          // живут в ReaderLinkWrap (ADR-006 §2/§5)
          return <ReaderLinkWrap href={href}>{children}</ReaderLinkWrap>;
        },
    };
    // В зависимостях — только примитивы: childFeed — от него зависит замена ссылок
    // текстом (детская лента, §8 п.5); compact — плотность абзацев. treePath/onOpenFile/
    // featureLinks/fileIndex/project читаются из live.current в момент вызова — их
    // ссылки меняются во время хода (перезагрузка индекса, обновление проекта), и
    // держание их в зависимостях размонтировало бы поддеревья code/a на каждой такой
    // перезагрузке (мигающая иконка, дефект b1b799f7).
  }, [childFeed, compact]);

  return (
    <ReactMarkdown remarkPlugins={REMARK_PLUGINS} urlTransform={urlTransform} components={components}>
      {stripServiceMarkers(text)}
    </ReactMarkdown>
  );
});

// Оборачивает внешний URL через backend-прокси (/api/proxy) — поддерживает любой тип контента
export function proxyUrl(url: string): string {
  const token = readStoredToken();
  const params = new URLSearchParams({ url });
  if (token) params.set('access_token', token);
  return `/api/proxy?${params}`;
}

// Домены, которые разрешены прокси-контроллером на бэкенде (синхронизировать с AllowedHosts).
// glif-медиа — glifusercontent.com и res.cloudinary.com (их CDN); glif.app/glif.xyz в списке
// нет намеренно: бэкенд их не проксирует (там страницы, а не медиа) — projectUrl из ответа
// glif остаётся обычной ссылкой. Higgsfield-CDN — точный distribution
// d8j0ntlcm91z4.cloudfront.net; общий суффикс cloudfront.net НЕ открываем, чтобы не стать
// открытым прокси на чужой контент. Списки синхронизируются тестом ProxyAllowedHostsSyncTests.
const PROXY_ALLOWED_HOSTS = [
  'fal.media', 'fal.run', 'queue.fal.run', 'cdn.fal.ai',
  'storage.googleapis.com', 'replicate.delivery', 'pbxt.replicate.delivery',
  'glifusercontent.com', 'res.cloudinary.com',
  'd8j0ntlcm91z4.cloudfront.net',
];

// Домены генераторов медиа — их src в markdown не проксируем: медиа уже показаны в MediaBlock.
// res.cloudinary.com здесь нет намеренно: это общий CDN, ссылку на него в markdown показываем.
// Higgsfield-CDN — точный distribution (как в PROXY_ALLOWED_HOSTS), не суффикс cloudfront.net.
const MEDIA_HOSTS = ['fal.media', 'fal.run', 'queue.fal.run', 'cdn.fal.ai', 'glifusercontent.com', 'd8j0ntlcm91z4.cloudfront.net'];

function matchesHosts(url: string, hosts: string[]): boolean {
  try {
    const u = new URL(url);
    return hosts.some(h => u.hostname === h || u.hostname.endsWith('.' + h));
  } catch { return false; }
}

function isProxiable(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    return matchesHosts(url, PROXY_ALLOWED_HOSTS);
  } catch { return false; }
}
