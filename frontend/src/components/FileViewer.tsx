import { Fragment, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { AlertTriangle, X, File, Trash2, Maximize2, Columns2, RotateCcw, Save, Download, Music, Menu, SquarePen, Eye, Code, Copy, Check, FileDiff, History, Users, MessageCircle, MessageSquare, ChevronLeft, ChevronRight, TableOfContents, Lightbulb, StickyNote, SquareStack, GitBranch, Search } from 'lucide-react';
import SyntaxHighlighter from 'react-syntax-highlighter/dist/esm/prism-light';
import { oneLight, oneDark } from 'react-syntax-highlighter/dist/esm/styles/prism';
import tsx from 'react-syntax-highlighter/dist/esm/languages/prism/tsx';
import typescript from 'react-syntax-highlighter/dist/esm/languages/prism/typescript';
import javascript from 'react-syntax-highlighter/dist/esm/languages/prism/javascript';
import jsx from 'react-syntax-highlighter/dist/esm/languages/prism/jsx';
import csharp from 'react-syntax-highlighter/dist/esm/languages/prism/csharp';
import json from 'react-syntax-highlighter/dist/esm/languages/prism/json';
import markdown from 'react-syntax-highlighter/dist/esm/languages/prism/markdown';
import css from 'react-syntax-highlighter/dist/esm/languages/prism/css';
import scss from 'react-syntax-highlighter/dist/esm/languages/prism/scss';
import python from 'react-syntax-highlighter/dist/esm/languages/prism/python';
import go from 'react-syntax-highlighter/dist/esm/languages/prism/go';
import rust from 'react-syntax-highlighter/dist/esm/languages/prism/rust';
import java from 'react-syntax-highlighter/dist/esm/languages/prism/java';
import bash from 'react-syntax-highlighter/dist/esm/languages/prism/bash';
import yaml from 'react-syntax-highlighter/dist/esm/languages/prism/yaml';
import sql from 'react-syntax-highlighter/dist/esm/languages/prism/sql';
import markup from 'react-syntax-highlighter/dist/esm/languages/prism/markup';
import type { Project, GitBlameLine, GitLogEntry, ChangedBySession } from '../types';
import { api } from '../lib/api';
import { isPersonalFilesId } from '../features/files/personalFiles';
import { basename } from '../lib/paths';
import { conflictCopyName } from '../lib/conflictCopyName';
import { lineDiff } from '../lib/lineDiff';
import { downloadProjectFile } from '../lib/fileDownload';
import { useContextButton } from '../features/chatContext/useContextButton';
import { FileConflictError } from '../features/files/api';
import { resolveDocImage, resolveDocLink, sliceSection, slugify } from '../lib/docsLinks';
import { OfflineError, type EtagRef } from '../lib/offline';
import { agentStreamUrl, useProjectRoutes } from '../lib/deviceAgent';
import { useGitState, ensureGit, gitRestoreFile, loadGitRemote } from '../lib/git';
import { useMe } from '../lib/defaultPersona';
import { parseDiffToHunks, buildHunkPatch, buildLinesPatch } from '../lib/gitPatch';
import { relTime } from '../lib/gitFormat';
import { toggleSyncMark, useSyncMarks, computeSyncState, isDownloaded, loadSyncMarks, loadDownloadedSet } from '../lib/sync';
import { onFilesChanged } from '../lib/signalr';
import { useOnline } from '../hooks/useOnline';
import { useHeadings, useHeadingSpy, scrollToHeading, type DocToc, type Heading } from '../hooks/useHeadings';
import { EmptyState } from './EmptyState';
import { getLanguage } from '../lib/getLanguage';
import { MarkdownViewer } from './MarkdownViewer';
import { DocPropsPanel } from '../features/docs/DocPropsPanel';
import { useDocProps } from '../features/docs/useDocProps';
import { canWriteContent } from '../features/projects/members/contentRights';
import { showToast } from '../lib/toast';
import { beginAiBusy, endAiBusy } from '../lib/ai/busy';
import { setFileContext, clearFileContext } from '../lib/ai/fileContext';
import { useNotes, ensureNotesLoaded, existingTitleSet, useNotesVersion, useNotesByFile } from '../lib/notes';
import { useSubsystem } from '../lib/subsystems';
import { useSlot, useSlotItem } from '../lib/subsystems/registry';
import type {
  FileViewerNoteViewCtx, FileViewerNoteEditorCtx, FileViewerNoteConnectionsCtx, FileViewerDocCommentsCtx,
  FileViewerToolbarCtx,
} from '../lib/subsystems/registryCore';
import type { NoteDetail } from '../types';
import { MermaidDiagram } from './MermaidDiagram';
import { DocumentViewer } from './DocumentViewer';
import { OfficeViewer } from './OfficeViewer';
import { DrawioViewer, type DrawioHandle } from './DrawioViewer';
import { ExcalidrawViewer, type ExcalidrawHandle } from './ExcalidrawViewer';
import { base64ToBytes } from '../lib/binary';
import { C, FONT, FS, MODAL_W, R, SHADOW, SP, TB } from '../lib/design';
import { ToolbarIconButton, PillSwitch } from './Toolbar';
import { ToolbarOverflowMenu, type OverflowItem } from './ToolbarOverflowMenu';
import { useToolbarOverflow } from '../hooks/useToolbarOverflow';
import { Modal, ModalActions, Button, ConfirmDialog, FileTypeTile, useIsMobileModal, Menu as UiMenu, MenuItem, Chip, Notice, TextField } from './ui';
import { DiffView } from './DiffView';
import { SaveConflictDialog } from './SaveConflictDialog';
import { registerCopyDoc, copyMarkdown, copyRenderedHtml } from '../lib/selectionScope';
// Тумблер панели «Оглавление» правит раскладку зон напрямую — тем же каналом, что
// кнопка «Открыть изменения» в git-баре над композером (ProjectGitBar)
import { wsPanels, zoneOf } from '../pages/workspace/panelStackState';
import { useThemeMode, getEffectiveTheme } from '../lib/themeMode';
import { ICON_SIZE, ICON_STROKE } from './ui/icons';
import { MidiEditor } from '../lib/shell-kit';
import { CenterViewShell } from './CenterViewShell';

// Пол имени файла в шапке на мобиле (К5, макет «Просмотр файла»: имя 90–110 px). Из него
// же выводится резерв useToolbarOverflow (R-Р3х): резерв меньше пола недозарезервирует
// бюджет полосы — в граничной конфигурации на 360 то, что хук считал влезшим, вылезает
// за край. Одна константа — обе величины меняются вместе.
const MOBILE_NAME_MIN_WIDTH = 96;

const CodeEditor = lazy(() =>
  import('./CodeEditor').then(m => ({ default: m.CodeEditor }))
);

SyntaxHighlighter.registerLanguage('tsx', tsx);
SyntaxHighlighter.registerLanguage('typescript', typescript);
SyntaxHighlighter.registerLanguage('javascript', javascript);
SyntaxHighlighter.registerLanguage('jsx', jsx);
SyntaxHighlighter.registerLanguage('csharp', csharp);
SyntaxHighlighter.registerLanguage('json', json);
SyntaxHighlighter.registerLanguage('markdown', markdown);
SyntaxHighlighter.registerLanguage('css', css);
SyntaxHighlighter.registerLanguage('scss', scss);
SyntaxHighlighter.registerLanguage('python', python);
SyntaxHighlighter.registerLanguage('go', go);
SyntaxHighlighter.registerLanguage('rust', rust);
SyntaxHighlighter.registerLanguage('java', java);
SyntaxHighlighter.registerLanguage('bash', bash);
SyntaxHighlighter.registerLanguage('yaml', yaml);
SyntaxHighlighter.registerLanguage('sql', sql);
SyntaxHighlighter.registerLanguage('markup', markup);

interface Props {
  project: Project;
  filePath: string;
  onClose: () => void;
  onToggleFullscreen?: () => void;
  // Текущий режим просмотра: true — файл на весь экран, false/не задано — сплит с чатом
  fullscreen?: boolean;
  isMobile?: boolean;
  onOpenSidebar?: () => void;
  // Стартовая вкладка: 'diff' — открытие из git-панели «Изменения»
  initialTab?: 'file' | 'diff';
  // Путь файла, открытого из git-«Изменений» как unstaged: включает зернистый stage
  // хунков/строк на diff-вкладке (diff при этом — worktree против индекса)
  gitStagePath?: string;
  // Номер строки для скролла после открытия (из графа / ссылок на строку)
  scrollToLine?: number;
  // Открыть другой файл в центре (переход по ссылке из md). anchor — слаг раздела,
  // если ссылка вида «foo.md#раздел»: FileViewer проскроллит к нему после рендера.
  onOpenFile?: (path: string, anchor?: string) => void;
  // Слаг заголовка для скролла после открытия файла (ставит WorkspacePage, когда
  // файл открыт переходом по md-ссылке с якорем). null/undefined — скроллить не нужно.
  scrollToAnchor?: string | null;
  // Back/Forward по истории открытых файлов (браузерная навигация в пределах сессии).
  // Кнопки видны, пока есть куда идти (canFileBack/canFileForward); неактивная — disabled.
  onFileBack?: () => void;
  onFileForward?: () => void;
  canFileBack?: boolean;
  canFileForward?: boolean;
  // Оглавление открытого md — наружу, панели «Оглавление» (см. DocToc). null означает
  // «оглавления сейчас нет»: файл не markdown, просмотрщик закрылся или документ
  // показывает не эта зона (заметка vault рисуется своим NoteView). Панель по этому
  // null исчезает вместе со своей кнопкой, сохраняя место в раскладке.
  onTocChange?: (toc: DocToc | null) => void;
  // Другие чаты проекта, менявшие этот файл (панель «Изменения» → бейдж/шапка диффа
  // считают то же самое) — строка «Также меняли» в шапке вкладки Diff. undefined/пусто —
  // строка не рисуется (нет данных, worktree-контекст активного чата, файл не менялся другими)
  changedBy?: ChangedBySession[];
  // Переход в чат по клику на имя из «Также меняли»
  onOpenChat?: (sessionId: string) => void;
  // Резолвить относительный путь в дереве этого чата (фича «Резолвинг ссылок по worktree»,
  // шаг F2b): файл и картинки внутри md читаются из worktree чата, а не из анкера проекта.
  // Не задано — старое поведение (корень проекта), вызывающие без чата не меняются.
  sessionId?: string;
  // FS-F1b: якорь — дерево автора задачи (материал фичи лежит в её worktree). С этим пропом
  // просмотрщик только на чтение: бэк отвечает 400 на PUT с taskId, поэтому кнопок правки и
  // сохранения нет. Не задано — старое поведение.
  taskId?: string;
  // FS-F1g: имя ветки задачи для плашки «Из ветки … · только просмотр» (только вместе с taskId)
  branch?: string;
  // FS-F1g: подпись кнопки «назад» на мобиле; по умолчанию «Файлы» (со страницы фичи — «К фиче»)
  backLabel?: string;
}

interface FileContent {
  content: string | null;
  isBinary: boolean;
  isImage: boolean;
  // Причина неудачного чтения из дерева задачи (FS-F1b, бэк FS-B2): 404 с reason доходит
  // до фронта полем, а не исключением (features/files/api.ts): 'branch_deleted' — рабочий
  // каталог снесли вместе с веткой, 'binary' — бинарь из коммита не читается.
  reason?: 'binary' | 'branch_deleted';
  isVideo?: boolean;
  isAudio?: boolean;
  isDocument?: boolean;
  docKind?: string;
  mimeType?: string;
  base64?: string;
  fileSize?: number;
  // В каком дереве нашли файл (контракт B2): branch — имя ветки, isAnchor — true, если
  // это заявленное дерево-анкер. Для relay-пути (R-F1a) isAnchor может отсутствовать:
  // источник неизвестен — метку не показываем.
  branch?: string | null;
  isAnchor?: boolean;
}

// Конфликт сохранения файла (S2c-F2b, п.27): тело последнего 409 file_changed и свой текст
// на момент попытки. Диалог (SaveConflictDialog) строит по ним diff и имя копии; again —
// повторный отказ после «Заменить своей»; copyError — копия не создалась (диалог остаётся);
// mineAt — время своей версии для варианта без диффа (оно одно: момент попытки сохранения).
interface SaveConflictState {
  error: FileConflictError;
  mine: string;
  again: boolean;
  copyError: boolean;
  busy: boolean;
  mineAt: string;
}

// Сервер или ретранслятор — решает api.files.fileUrl (у агента поток идёт мимо, см. agentStreamUrl)
function streamUrl(projectId: string, filePath: string): string {
  return api.files.fileUrl(projectId, filePath);
}

// Прозрачный пиксель вместо картинки markdown, пока агент выдаёт узкий билет: сырой
// относительный src ушёл бы запросом на адрес страницы
const BLANK_IMAGE = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';

interface MediaHandlers {
  onPlay?: (e: React.SyntheticEvent<HTMLMediaElement>) => void;
  onLoadedMetadata?: (e: React.SyntheticEvent<HTMLMediaElement>) => void;
  onSourceError?: (e: React.SyntheticEvent<HTMLSourceElement>) => void;
}

// Источник <video>/<audio>. Серверный проект — URL сервера сразу. Локальный — URL агента с
// узким билетом: он выдаётся асинхронно и живёт ≤60 с, поэтому на каждом запуске
// воспроизведения и на отказе элемента билет перевыпускается, а позиция и воспроизведение
// восстанавливаются на новом элементе (key = src пересоздаёт его — <source> сам не перечитывается).
function useMediaStream(projectId: string, filePath: string, viaAgent: boolean, active: boolean) {
  const [agentSrc, setAgentSrc] = useState<{ key: string; url: string } | null>(null);
  const [agentError, setAgentError] = useState<{ key: string; text: string } | null>(null);
  const resume = useRef<{ time: number; play: boolean } | null>(null);
  const errorRenews = useRef(0);
  const key = `${projectId}\n${filePath}`;

  useEffect(() => {
    if (!viaAgent || !active) return;
    let alive = true;
    errorRenews.current = 0;
    agentStreamUrl(projectId, filePath).then(
      url => { if (alive) setAgentSrc({ key, url }); },
      e => { if (alive) setAgentError({ key, text: e instanceof Error ? e.message : 'Агент не отдал файл' }); });
    return () => { alive = false; };
  }, [projectId, filePath, key, viaAgent, active]);

  if (!viaAgent) return { src: streamUrl(projectId, filePath), error: null, handlers: {} as MediaHandlers };

  const src = agentSrc?.key === key ? agentSrc.url : undefined;
  const renew = (el: HTMLMediaElement | null, force: boolean, play: boolean) => {
    const time = el?.currentTime ?? 0;
    agentStreamUrl(projectId, filePath, force).then(url => {
      if (url === src) return;
      el?.pause();
      resume.current = { time, play };
      setAgentSrc({ key, url });
    }, e => setAgentError({ key, text: e instanceof Error ? e.message : 'Агент не отдал файл' }));
  };
  const handlers: MediaHandlers = {
    // Истёкший билет виден по кэшу: свежий URL тот же — ничего не меняем
    onPlay: e => renew(e.currentTarget, false, true),
    onLoadedMetadata: e => {
      errorRenews.current = 0;
      const r = resume.current;
      resume.current = null;
      if (!r) return;
      e.currentTarget.currentTime = r.time;
      if (r.play) void e.currentTarget.play().catch(() => {});
    },
    // Отказ на докачке (билет истёк посреди воспроизведения) — один перевыпуск подряд
    onSourceError: e => {
      if (errorRenews.current++ > 0) return;
      const el = e.currentTarget.parentElement as HTMLMediaElement | null;
      renew(el, true, !!el && !el.paused);
    },
  };
  return { src, error: agentError?.key === key ? agentError.text : null, handlers };
}

type ViewTab = 'file' | 'diff' | 'blame' | 'history';
// Вкладка «Код» — HTML-файл в исходнике: отдельный сегмент того же трека, что и остальные
// вкладки (раньше рядом стоял второй, одинаковый по форме, переключатель «Просмотр | Код»)
type TabKey = ViewTab | 'code';

// Центральной области неважно, документ ли области или файл кода — любой путь открывается
// здесь же FileViewer-ом (md тоже отрендерится). Поэтому knownDocs пуст: резолв ссылок
// отличает только «якорь текущего документа» (kind 'doc', скроллим) от «другой файл»
// (kind 'repo', открываем) — внешние MarkdownViewer уводит в новую вкладку сам.
const EMPTY_DOCS: ReadonlySet<string> = new Set();

// Две ступени боковой колонки свойств и комментариев. Выше SIDE_COMPACT_W — полная
// (290px + зазор), документу остаётся ~450px. Ниже, до SIDE_MIN_W, — компактная
// (224px): в сплите с чатом панель файла попадает как раз сюда, и полные 290px
// оставляли бы документу лапшу в одно слово. Терпимо, потому что колонка плавающая
// и свёрнута в два заголовка: сжатие текста — только у верхушки документа, ниже
// он идёт во всю ширину (обтекание). Под SIDE_MIN_W колонка уезжает под текст
const SIDE_MIN_W = 570;
const SIDE_COMPACT_W = 760;

// Ступени шапки по ширине ПАНЕЛИ (не окна — в сплите панель живёт своей жизнью).
// comfort — подписи, cozy/narrow — иконки, tight — вкладки уезжают в меню.
type Tier = 'comfort' | 'cozy' | 'narrow' | 'tight';

// Описание единственного «главного действия режима»: Править | Сохранить | Редактировать…
interface ToolbarAction {
  key: string;
  label: string;
  title?: string;
  icon: ReactNode;
  onClick: () => void;
  primary?: boolean;
  disabled?: boolean;
  loading?: boolean;
}

// Спиннер 14px в габарите icon-кнопки тулбара
const InlineSpinner = ({ color }: { color?: string }) => (
  <span style={{
    width: 14, height: 14, borderRadius: '50%', flexShrink: 0,
    border: `2.5px solid ${C.border}`, borderTopColor: color ?? C.accent,
    animation: 'spin 0.6s linear infinite',
  }} />
);

const DiscardIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M3 7v6h6"/>
    <path d="M3 13C5.333 7.333 11.6 4 18 7a9 9 0 0 1 3 2"/>
  </svg>
);

const CloudGlyph = ({ filled }: { filled?: boolean }) => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z" />
  </svg>
);

// Рендер unified-diff вынесен в общий модуль DiffView.tsx

function AudioFilePlayer({ src, mimeType, fileName, fileSizeMb, handlers }: {
  src: string; mimeType?: string; fileName: string; fileSizeMb: string | null; handlers?: MediaHandlers;
}) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);

  const toggle = () => {
    const a = audioRef.current;
    if (!a) return;
    if (playing) a.pause(); else void a.play().catch(() => {});
  };

  const seek = (e: React.ChangeEvent<HTMLInputElement>) => {
    const a = audioRef.current;
    if (!a) return;
    const t = Number(e.target.value);
    a.currentTime = t;
    setCurrentTime(t);
  };

  const skip = (delta: number) => {
    const a = audioRef.current;
    if (!a) return;
    a.currentTime = Math.max(0, Math.min(duration, a.currentTime + delta));
  };

  const fmt = (s: number) => {
    if (!isFinite(s) || isNaN(s)) return '0:00';
    const m = Math.floor(s / 60);
    return `${m}:${Math.floor(s % 60).toString().padStart(2, '0')}`;
  };

  const pct = duration > 0 ? (currentTime / duration) * 100 : 0;

  const skipBtnStyle: React.CSSProperties = {
    background: 'none', border: 'none', cursor: 'pointer',
    color: C.textSecondary, padding: '10px 8px',
    display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 3,
    fontSize: 10, fontFamily: FONT.mono, fontWeight: 600, lineHeight: 1,
    minWidth: 44,
  };

  return (
    <div style={{
      background: C.bgPanel, borderRadius: 16, border: `1px solid ${C.border}`,
      padding: '18px 20px', display: 'flex', flexDirection: 'column', gap: 16,
      width: '100%', maxWidth: 440, boxShadow: SHADOW.card,
    }}>
      <audio
        ref={audioRef}
        onPlay={e => { setPlaying(true); handlers?.onPlay?.(e); }}
        onPause={() => setPlaying(false)}
        onEnded={() => { setPlaying(false); setCurrentTime(0); }}
        onTimeUpdate={() => setCurrentTime(audioRef.current?.currentTime ?? 0)}
        onLoadedMetadata={e => { setDuration(audioRef.current?.duration ?? 0); handlers?.onLoadedMetadata?.(e); }}
      >
        <source src={src} type={mimeType} onError={handlers?.onSourceError} />
      </audio>

      {/* Иконка + имя файла */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <div style={{
          width: 40, height: 40, borderRadius: 10, background: C.accent,
          display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
        }}>
          <Music size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} color={C.onAccent} />
        </div>
        <span style={{ fontFamily: FONT.mono, fontSize: 13, fontWeight: 600, color: C.textHeading, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>
          {fileName}
        </span>
      </div>

      {/* Слайдер прогресса */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <input
          type="range"
          className="audio-seek"
          min={0}
          max={duration || 100}
          step={0.1}
          value={currentTime}
          onChange={seek}
          style={{ '--seek-pct': `${pct}%` } as React.CSSProperties}
        />
        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, fontFamily: FONT.mono, color: C.textMuted }}>
          <span>{fmt(currentTime)}</span>
          <span>{fmt(duration)}</span>
        </div>
      </div>

      {/* Управление */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
        <button onClick={() => skip(-10)} style={skipBtnStyle} title="−10 сек">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M1 4v6h6"/><path d="M3.51 15a9 9 0 1 0 .49-3.36"/>
          </svg>
          −10
        </button>

        <button
          onClick={toggle}
          style={{
            width: 60, height: 60, borderRadius: '50%', border: 'none',
            background: C.accent, color: C.onAccent, cursor: 'pointer',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            boxShadow: SHADOW.button, flexShrink: 0,
          }}
        >
          {playing
            ? <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>
            : <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" style={{ marginLeft: 3 }}><polygon points="5 3 19 12 5 21 5 3"/></svg>
          }
        </button>

        <button onClick={() => skip(10)} style={skipBtnStyle} title="+10 сек">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M23 4v6h-6"/><path d="M20.49 15a9 9 0 1 1-.49-3.36"/>
          </svg>
          +10
        </button>
      </div>

      {/* Метаданные */}
      <div style={{ fontSize: 11, color: C.textMuted, fontFamily: FONT.mono, textAlign: 'center' }}>
        {(mimeType?.split('/')[1] ?? fileName.split('.').pop() ?? '').toUpperCase()}
        {fileSizeMb && ` · ${fileSizeMb} МБ`}
      </div>
    </div>
  );
}

// Тестовый хук (хвост п.28, карточка 790595bd): держит замыкания обработчиков записи
// (handleSave/handleDelete/handleRevert) последнего рендера. Из UI для файла из дерева чата
// они не вызываются — их держат гейты рендера canEdit/canDelete/canRevert, — а гард
// `fromRoot` внутри обязан держать любой будущий вызов; тест зовёт их напрямую.
// Паттерн — как `__test`-экспорт в hooks/useSession.ts.
export type WriteActionHooks = { save: () => Promise<boolean>; del: () => Promise<void>; revert: () => Promise<void> };
const writeHooks: { current: WriteActionHooks | null } = { current: null };
// Тестовый хук автосейва draw.io (S2c-F2b, п.27): из UI handleDiagramSave зовёт DrawioViewer
// по событием save/autosave/export редактора; iframe с draw.io в тесте node нет, поэтому
// автосейв зовём напрямую — тем же паттерном, что writeHooks выше.
const diagramSave: { current: ((xml: string) => Promise<void>) | null } = { current: null };
export const __test = { writeHooks, diagramSave };

export function FileViewer({ project, filePath, onClose, onToggleFullscreen, fullscreen, isMobile, onOpenSidebar, initialTab, gitStagePath, scrollToLine, onOpenFile, scrollToAnchor, onFileBack, onFileForward, canFileBack, canFileForward, onTocChange, changedBy, onOpenChat, sessionId, taskId, branch, backLabel }: Props) {
  const online = useOnline();
  // Подсистема заметок выключена: vault-рендер (NoteView), редактор заметки, граф
  // связей и комментарии документа пропадают. Файл из папки notes/*.md показывается
  // обычным MarkdownViewer — раньше vault требовал NoteView, и без подсистемы
  // пытаться открыть заметку бессмысленно. useNotesByFile вызываем всегда
  // (Rules of Hooks); при выключенной подсистеме карта остаётся пустой.
  const notesOn = useSubsystem('notes');
  // Панели заметок — вклады слота file-viewer-panel (ноль прямых импортов фичи).
  // Нет вклада — соответствующий рендер деградирует до обычного markdown/редактора.
  // Кнопки под просмотром файла от подсистем (вход в редактор картинок)
  const fileViewerToolbar = useSlot<FileViewerToolbarCtx>('file-viewer-toolbar');
  const noteView = useSlotItem<FileViewerNoteViewCtx>('file-viewer-panel', 'note-view');
  const noteEditor = useSlotItem<FileViewerNoteEditorCtx>('file-viewer-panel', 'note-editor');
  const noteConnections = useSlotItem<FileViewerNoteConnectionsCtx>('file-viewer-panel', 'note-connections');
  const docCommented = useSlotItem<FileViewerDocCommentsCtx>('file-viewer-panel', 'doc-commented-markdown');
  // Хост-режим: путь абсолютный (вне корня проекта) — файл открыт карточкой инструмента/
  // изменённого файла чата, живущего в другом дереве. Контент — через /host-files/content,
  // а не projects/{id}/files/*: обычные project-эндпоинты дали бы 403 (SafeJoin).
  const isHostMode = /^[A-Za-z]:[\\/]|^\//.test(filePath);
  // Заметки vault (notes/*.md): рендерим [[wikilinks]] и уводим по клику в раздел «Заметки»
  const allNotes = useNotes();
  // Заметки, привязанные к ЭТОМУ файлу (frontmatter file:) — полоса «Заметки» под
  // тулбаром. В хост-режиме путь абсолютный и в ключи карты не попадает — пусто.
  const notesByFileRaw = useNotesByFile(project.id);
  const notesByFile = notesOn ? notesByFileRaw : new Map<string, never>();
  const linkedNotes = isHostMode || !notesOn ? [] : (notesByFile.get(filePath.replace(/\\/g, '/').replace(/^\/+/, '')) ?? []);
  // На абсолютном пути эвристика ложно срабатывает (мало ли где встретится «notes/»
  // за пределами проекта) — в хост-режиме файл заметкой не считается никогда.
  // Подсистема выключена — то же: notes/ рендерится как обычный markdown.
  const isNotesFile = !isHostMode && notesOn && /(^|\/)notes\//i.test(filePath);
  useEffect(() => { if (isNotesFile) void ensureNotesLoaded(); }, [isNotesFile]);
  const noteTitles = useMemo(() => existingTitleSet(allNotes), [allNotes]);
  const openNoteByTitle = (t: string) => {
    const name = t.split('/').pop()!.split('#')[0].trim();
    sessionStorage.setItem('cc_pending_note_title', name);
    window.dispatchEvent(new Event('cc-open-note'));
  };
  // Hover-preview и embed ![[…]] в проектных notes/*.md
  const resolveNoteByName = async (name: string, anchor?: string) => {
    try {
      const r = await api.notes.resolve(name, anchor);
      return { title: r.note.title, content: r.fragment ?? r.note.content };
    } catch { return null; }
  };
  // Связи заметки (backlinks/исходящие/граф) для сайдбара просмотра
  const notesVersion = useNotesVersion();
  const [noteDetail, setNoteDetail] = useState<NoteDetail | null>(null);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- сброс noteDetail для не-заметочных файлов; сама загрузка асинхронная
    if (!isNotesFile) { setNoteDetail(null); return; }
    let alive = true;
    const title = filePath.split('/').pop()!.replace(/\.md$/i, '');
    api.notes.resolve(title)
      .then(r => { if (alive) setNoteDetail(r.note); })
      .catch(() => { if (alive) setNoteDetail(null); });
    return () => { alive = false; };
  }, [isNotesFile, filePath, notesVersion]);
  const openNoteById = (id: string, title: string) => {
    if (title) { openNoteByTitle(title); return; }
    sessionStorage.setItem('cc_pending_note_id', id);
    window.dispatchEvent(new Event('cc-open-note'));
  };
  // Навигация по ссылкам/backlinks внутри вьювера: открываем другую заметку на месте,
  // не уводя в раздел «Заметки» (сброс при смене файла в дереве)
  const [noteIdOverride, setNoteIdOverride] = useState<string | null>(null);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- сброс навигационного оверрайда при смене файла
  useEffect(() => { setNoteIdOverride(null); }, [filePath]);
  const openWikilinkInPlace = (target: string) => {
    const name = target.split('/').pop()!.split('#')[0].trim().toLowerCase();
    const found = allNotes.find(n => n.title.trim().toLowerCase() === name);
    if (found) setNoteIdOverride(found.id);
    else openNoteByTitle(target);
  };
  // Подписка на тему: подсветка кода переключается light/dark вместе с приложением
  useThemeMode();
  const codeTheme = getEffectiveTheme() === 'dark' ? oneDark : oneLight;
  const [fileContent, setFileContent] = useState<FileContent | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  // 403 хост-режима (путь вне досягаемости песочницы) — отдельно от прочих ошибок,
  // у него человекочитаемое сообщение вместо общего «не удалось открыть»
  const [loadForbidden, setLoadForbidden] = useState(false);
  const [diff, setDiff] = useState<string | null>(null);
  const [tab, setTab] = useState<ViewTab>('file');
  // Локальный проект: с его машины поток и картинки markdown отдаёт агент по узкому билету на
  // путь; с другого устройства — ретранслятор сервера, и тогда у файла нет ни одного действия
  // записи. Каждое такое действие рисуется только при своём маршруте (deviceAgentRoutes.ts)
  const { route: filesRoute, can } = useProjectRoutes(project);
  // «Мои файлы» личного чата: только просмотр, скачивание и удаление; офлайн-синхронизации нет
  const personalFiles = isPersonalFilesId(project.id);
  const viaAgent = filesRoute === 'agent';
  // Файл из корня проекта (основного дерева): только с него разрешены правка, откат, дифф и
  // история — они пишут и читают корень, а не дерево чата. branch в ответе непуст у любого
  // неосновного дерева; без sessionId (и на relay-пути, где ветки нет) файл всегда из корня.
  // taskId (FS-F1b): файл всегда из дерева задачи — бэк не пишет под taskId вовсе (PUT → 400),
  // поэтому только чтение при любом branch в ответе.
  const fromRoot = !taskId && (!sessionId || fileContent?.branch == null);
  // Палитре AI нужен тот же признак: «Сохранить как Markdown» пишет в корень (см. lib/ai/fileContext)
  useEffect(() => {
    setFileContext(filePath, fromRoot);
    return () => clearFileContext(filePath);
  }, [filePath, fromRoot]);
  // Маршрут + право записи по роли (S2c-F4c): контрол записи есть, только если у проекта
  // есть маршрут И роль умеет эту дверь контента (contentRights.ts). Закрытый — ПРЯЧЕТ,
  // не отключён: решение живёт в одном месте, а не по каждому контролу. Двери не переносимы:
  // под чужой дверью точка записи получила бы отказ бэка, поэтому у каждой точки — свой гейт.
  // Сохранение и автосейв draw.io — только в ветке редактирования под canEdit (главное
  // действие режима: «Сохранить», «Редактировать» draw.io); office-правок — под canOfficeEdit;
  // стейдж ханки и «вернуть версию» — своими строками ниже; «Сохранить мою копией» в диалоге
  // конфликта — под canCopyOnConflict: копия СОЗДАЁТ файл, её гейтит 'file.create', не 'file.save'.
  const canEdit = can('PUT files/content') && fromRoot && canWriteContent(project, 'file.save');
  const canDelete = can('DELETE files') && fromRoot && canWriteContent(project, 'file.delete');
  const canRevert = can('POST files/revert') && fromRoot && canWriteContent(project, 'file.revert');
  const canStageHunk = can('POST git/stage-hunk') && canWriteContent(project, 'git.stageHunk');
  const canRestoreVersion = can('POST git/commits/{sha}/restore-file') && canWriteContent(project, 'git.restoreVersion');
  const canToMarkdown = can('POST files/document/to-markdown') && canWriteContent(project, 'file.toMarkdown');
  const canOfficeEdit = canEdit && can('POST files/office-force-save') && can('POST files/office-discard') && canWriteContent(project, 'file.office');
  // «Сохранить мою копией» в диалоге конфликта создаёт НОВЫЙ файл рядом с оригиналом, а не
  // пишет его: тот же состав, что у «Создать файл» в дереве (FileExplorer.canCreateFile).
  // Под canEdit её вести нельзя: canEdit гейтит 'file.save' и fromRoot, а не 'file.create'.
  const canCopyOnConflict = can('POST files/create') && canWriteContent(project, 'file.create');
  const media = useMediaStream(project.id, filePath, viaAgent,
    !isHostMode && tab === 'file' && !!(fileContent?.isVideo || fileContent?.isAudio));
  // Картинки markdown у локального проекта: билет на каждый путь приходит асинхронно, до
  // него — прозрачный пиксель. Набор сбрасывается со сменой файла и вкладки: <img> тогда
  // монтируется заново, а билет прежнего набора мог истечь
  const imagesKey = `${project.id}\n${filePath}\n${tab}`;
  const [agentImages, setAgentImages] = useState<{ key: string; urls: Record<string, string> }>({ key: '', urls: {} });
  const agentImagesAsked = useRef<{ key: string; paths: Set<string> }>({ key: '', paths: new Set() });
  const resolveAgentImage = (target: string): string => {
    if (agentImages.key === imagesKey && agentImages.urls[target]) return agentImages.urls[target];
    if (agentImagesAsked.current.key !== imagesKey) agentImagesAsked.current = { key: imagesKey, paths: new Set() };
    if (!agentImagesAsked.current.paths.has(target)) {
      agentImagesAsked.current.paths.add(target);
      const key = imagesKey;
      agentStreamUrl(project.id, target).then(url => {
        // Ответ для уже закрытого набора не должен вытеснить текущий
        if (agentImagesAsked.current.key !== key) return;
        setAgentImages(prev => ({ key, urls: { ...(prev.key === key ? prev.urls : {}), [target]: url } }));
      }, () => {});
    }
    return BLANK_IMAGE;
  };
  // Логотип и скриншоты README лежат рядом в репозитории: путь в src относителен документа,
  // грузить их надо через файловый эндпоинт. Нужен обеим веткам рендера markdown — и с
  // комментариями к документу, и без модуля заметок
  // Картинки внутри md резолвятся в том же дереве, что и сам документ (F2b): иначе отчёт
  // открылся бы из дерева чата, а его скриншоты — из main
  const resolveMarkdownImage = (src: string): string | undefined => {
    const target = resolveDocImage(filePath, src);
    if (!target) return undefined;
    return viaAgent ? resolveAgentImage(target) : api.files.fileUrl(project.id, target, sessionId, taskId);
  };
  // Git: репо-статус (гейт вкладки «Авторы»), blame-кэш и busy зернистого stage.
  // Ребёнок git не опрашивает: GitController без [ChildAllowed] (решение 77); панель —
  // второй вызывающий, тот же гейт по Me.isChild, что у FileExplorer/useGitChip (X-W4-60).
  const gitSt = useGitState(project.id);
  const me = useMe();
  useEffect(() => { if (me.isChild) return; ensureGit(project.id); }, [project.id, me.isChild]);
  const inRepo = gitSt.status?.isRepo ?? false;
  const [blame, setBlame] = useState<GitBlameLine[] | null>(null);
  const [blameLoading, setBlameLoading] = useState(false);
  const [blameError, setBlameError] = useState(false);
  // Вкладка «История» — версии этого файла (git log --follow) + diff выбранной версии
  const [fileLog, setFileLog] = useState<GitLogEntry[] | null>(null);
  const [fileLogLoading, setFileLogLoading] = useState(false);
  const [versionSha, setVersionSha] = useState<string | null>(null);
  const [versionDiff, setVersionDiff] = useState<string | null>(null);
  const [versionDiffLoading, setVersionDiffLoading] = useState(false);
  // Вид выбранной версии: изменения (diff) либо файл целиком «как был»
  const [versionView, setVersionView] = useState<'diff' | 'content'>('diff');
  const [versionContent, setVersionContent] = useState<string | null>(null);
  const [versionContentLoading, setVersionContentLoading] = useState(false);
  const [restoreConfirmSha, setRestoreConfirmSha] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);
  const docMode = gitSt.remote?.autoCommit === true;
  const [stageBusy, setStageBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [htmlTab, setHtmlTab] = useState<'preview' | 'code'>('preview');
  const [officeMode, setOfficeMode] = useState<'view' | 'edit'>('view');
  const [officeSwitching, setOfficeSwitching] = useState(false);
  // Подтверждение отката office-правок — диалог (на мобиле сам станет шторкой)
  const [officeDiscardDialog, setOfficeDiscardDialog] = useState(false);
  const [officeCacheKey, setOfficeCacheKey] = useState<string | undefined>();
  // Режим draw.io: по умолчанию просмотр (read-only), кнопка «Редактировать» → edit
  const [drawioMode, setDrawioMode] = useState<'view' | 'edit'>('view');
  // Режим Excalidraw: зеркально draw.io — по умолчанию просмотр, «Редактировать» → edit
  const [excalidrawMode, setExcalidrawMode] = useState<'view' | 'edit'>('view');
  const [editContent, setEditContent] = useState('');
  const [deleteConfirm, setDeleteConfirm] = useState(false);
  const [unsavedConfirm, setUnsavedConfirm] = useState(false);
  // Что делаем после диалога несохранённых правок: закрыть файл или сменить режим просмотра
  const [unsavedIntent, setUnsavedIntent] = useState<'close' | 'mode'>('close');
  // Ошибка мутации (сохранение/откат/удаление) офлайн или при сбое — inline-фидбек
  const [actionError, setActionError] = useState<string | null>(null);
  // ETag ровно той версии файла, текст которой сейчас в редакторе (S2c-F2b, п.27): с ним
  // сохранение идёт по If-Match. Тего нет — сохраняем без If-Match, как раньше: без него
  // сервер 409 по конфликту не отдаёт вовсе (api.files.saveContent). Тего нет для бинарных,
  // документов, файлов сверх 10 МиБ и на агентской/relay-ветке (ETag там не отдают).
  const versionEtag = useRef<string | null>(null);
  // Открытый диалог конфликта сохранения (null — диалога нет). Пока он открыт, автосейв
  // draw.io на паузе (handleDiagramSave).
  const [saveConflict, setSaveConflict] = useState<SaveConflictState | null>(null);
  const [imgDims, setImgDims] = useState<{ w: number; h: number } | null>(null);
  // Счётчики комментариев к документу — чип в тулбаре (данные поднимает DocCommentedMarkdown)
  const [commentCounts, setCommentCounts] = useState<{ total: number; open: number } | null>(null);
  // Контейнер колонки документа (свойства + комментарии): в него порталом уезжает панель
  // комментариев, чтобы она стояла под свойствами, а не отдельным сайдбаром рядом
  const [sideEl, setSideEl] = useState<HTMLDivElement | null>(null);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- сброс счётчиков комментариев при смене файла
  useEffect(() => { setCommentCounts(null); }, [filePath]);
  const onCommentCounts = useCallback((total: number, open: number) => setCommentCounts({ total, open }), []);
  const drawioRef = useRef<DrawioHandle>(null);
  const excalidrawRef = useRef<ExcalidrawHandle>(null);
  const marks = useSyncMarks(project.id);
  // Фидбек кнопки «Скопировать» в тулбаре
  const [copied, setCopied] = useState(false);
  // Контент-зона просмотра: корень «форматированного» копирования + источник Ctrl+C без выделения
  const contentAreaRef = useRef<HTMLDivElement>(null);

  // Ширина самой панели (не окна): в сплите она сжимается до 200px, и на такой
  // ширине двухсегментный трек «Сплит | Полный» (~195px) неуместен — вместо него
  // рисуем икону-тумблер. 0 — ещё не померили (первый рендер).
  const rootRef = useRef<HTMLDivElement>(null);
  const [panelWidth, setPanelWidth] = useState(0);
  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setPanelWidth(el.clientWidth));
    ro.observe(el);
    setPanelWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const content = fileContent?.content ?? '';
  const hasUnsavedChanges = editing && editContent !== content;

  // Поиск по файлу (П4, screens-project.md «fileview»): запрос и число совпадений
  // для мобильного просмотра кода; сбрасывается со сменой файла в эффекте загрузки.
  // Р-4 (макет «Просмотр файла»): постоянной строки под шапкой нет — поле открывается
  // по тапу на лупу в шапке (findOpen), гейт той же mobilePlainCode.
  const [fileFind, setFileFind] = useState('');
  const [findOpen, setFindOpen] = useState(false);
  const findCount = useMemo(() => {
    const q = fileFind.trim().toLowerCase();
    if (!q || !content) return 0;
    const lower = content.toLowerCase();
    let n = 0;
    let i = lower.indexOf(q);
    while (i >= 0) { n++; i = lower.indexOf(q, i + q.length); }
    return n;
  }, [content, fileFind]);

  // Колонка свойств и комментариев встаёт сбоку, только если после неё документу остаётся
  // читаемая ширина. Порог считаем по просмотрщику, а не по окну: при открытых панелях
  // центр сжимается до трети экрана, и колонка в 290px оставляла документу лапшу
  // в одно слово. Не помещается — уезжает под текст, как на мобиле
  const stackSide = isMobile || (panelWidth > 0 && panelWidth < SIDE_MIN_W);
  // Компактная ступень колонки: полная ширина 290px, компактная 224px. В сплите панель
  // файла чаще всего попадает в диапазон SIDE_MIN_W..SIDE_COMPACT_W — колонка остаётся
  // сбоку от текста, но не отъедает у документа лишние 60px
  const sideCompact = !stackSide && panelWidth > 0 && panelWidth < SIDE_COMPACT_W;

  // Оглавление md для скролла к якорю: снимается с DOM контент-зоны (md внутри
  // DocCommentedMarkdown — вложенность querySelectorAll не мешает). Используется и для
  // клика по «#раздел» текущего документа, и для якоря при открытии файла по ссылке.
  const headings = useHeadings(contentAreaRef, content);
  // Якорь, ждущий отрисовки md. Привязан к пути: между сменой файла и пересбором
  // оглавления есть кадр, где headings ещё от прежнего — без проверки пути якорь
  // искался бы в чужом оглавлении. В ref, а не в состоянии: значение нужно эффекту.
  const pendingAnchorRef = useRef<{ path: string; anchor: string } | null>(null);

  // Переход к разделу — общим scrollToHeading: он сам находит скроллер, удерживает цель,
  // пока md дорисовывается, и мигает ею по приезде. Свой одноразовый прыжок тут был
  // ненадёжен вдвойне: nativeScrollIntoView на раскладке DocCommentedMarkdown (flex-рядок
  // со sticky-сайдбаром комментариев) молчит, а прыжок по смещению недоматывал на тяжёлых
  // документах — комментарии и подсветка кода доезжают уже после него.
  const scrollDocTo = useCallback((h: Heading) => {
    scrollToHeading(contentAreaRef.current, h);
  }, []);

  // Открытие файла по md-ссылке с якорем: WorkspacePage ставит scrollToAnchor, здесь
  // запоминаем его (привязав к текущему пути) — сработает эффектом ниже, когда md отрисован
  useEffect(() => {
    if (scrollToAnchor) pendingAnchorRef.current = { path: filePath, anchor: scrollToAnchor };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollToAnchor]);

  // Живого узла цели ещё нет (md перерисовывается) — ждём следующего пересбора оглавления,
  // якорь не гасим: иначе переход молча терялся бы
  useEffect(() => {
    const pending = pendingAnchorRef.current;
    if (!pending || pending.path !== filePath || !content || headings.length === 0) return;
    const target = headings.find(h => slugify(h.text) === pending.anchor);
    if (!target || !scrollToHeading(contentAreaRef.current, target)) return;
    pendingAnchorRef.current = null;
  }, [filePath, content, headings]);

  // Клик по ссылке в md (режим документации MarkdownViewer): резолв относительного пути
  // и якоря. Якорь текущего документа — скролл; другой файл — onOpenFile (с якорем);
  // внешние MarkdownViewer уводит в _blank сам, сюда они не доходят.
  const handleDocLink = useCallback((href: string) => {
    if (!filePath) return;
    const link = resolveDocLink(filePath, href, EMPTY_DOCS);
    if (!link || link.kind === 'external') return;
    if (link.kind === 'doc' && link.target === filePath && link.anchor) {
      const target = headings.find(h => slugify(h.text) === link.anchor);
      if (target) scrollDocTo(target);
      return;
    }
    onOpenFile?.(link.target, link.anchor ?? undefined);
  }, [filePath, headings, onOpenFile, scrollDocTo]);
  const syncState = computeSyncState(marks, filePath);
  // Помечен, но содержимое ещё не скачано → спиннер
  const pending = !!syncState && !isDownloaded(project.id, filePath);

  // В режиме зернистого stage дифф — worktree против ИНДЕКСА (git diff без staged),
  // иначе патчи хунков не соответствовали бы содержимому индекса
  const fetchDiff = useCallback(() => gitStagePath
    ? api.git.diff(project.id, filePath, false)
    : api.files.getDiff(project.id, filePath),
  [project.id, filePath, gitStagePath]);

  // Содержимое привязано к ключу (проект, путь, якорь дерева — sessionId/taskId): ответ
  // уже заменённого ключа (например taskId сменился во время загрузки) не должен вытеснить
  // текущий — проверка ключа перед каждым setState в этом эффекте. Тот же паттерн, что у
  // набора картинок агента (agentImagesAsked выше).
  const contentKey = useRef('');
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- массовый сброс промежуточного UI-состояния перед загрузкой нового файла
    setEditing(false);
    setTab('file');
    setHtmlTab('preview');
    setOfficeMode('view');
    setOfficeSwitching(false);
    setOfficeDiscardDialog(false);
    setOfficeCacheKey(undefined);
    setDrawioMode('view');
    setExcalidrawMode('view');
    setLoading(true);
    setLoadError(false);
    setLoadForbidden(false);
    setFileContent(null);
    setImgDims(null);
    setActionError(null);
    setBlame(null);
    setBlameError(false);
    setFileLog(null);
    setVersionSha(null);
    setVersionDiff(null);
    setRestoreConfirmSha(null);
    // Новый файл — ни прочитанной версии (etag), ни открытого конфликта (S2c-F2b)
    versionEtag.current = null;
    setSaveConflict(null);
    setFileFind('');
    setFindOpen(false);
    const key = `${project.id}\n${filePath}\n${sessionId ?? ''}\n${taskId ?? ''}`;
    contentKey.current = key;
    // sessionId (F2b) / taskId (FS-F1b): якорь чтения — дерево чата или дерево задачи;
    // featureId здесь нет — FileViewer не читает документы эпика, только путь, названный
    // вызывающим. Два якоря сразу сервер отвергает 400, поэтому при taskId sessionId не шлётся.
    const contentPromise = isHostMode
      ? api.hostFiles.getContent(filePath)
      : api.files.getContent(project.id, filePath, undefined, taskId ? { taskId } : sessionId ? { sessionId } : undefined);
    // Дифф — понятие проектного git-репо; у файла вне проекта его нет, а у файла из
    // неосновного дерева он был бы корня, а не показанного содержимого. Поэтому ветка ответа
    // известна только после содержимого: дифф запрашиваем следом и только для файла из корня
    setDiff(null);
    contentPromise.then(r => {
      if (contentKey.current !== key) return; // ключ заменён новой загрузкой — ответ устарел
      setFileContent(r);
      setEditContent(r.content ?? '');
      // etag (S2c-F2b): тег прочитанной версии — с него следующее сохранение пойдёт по If-Match
      versionEtag.current = ('etag' in r ? r.etag : undefined) ?? null;
      // reason (FS-F1b): файла нет ни в одном дереве (или он бинарь из коммита) —
      // диффа корня к такому «файлу» нет; branch: файл не из корня — его дифф был бы корня
      if (!isHostMode && !('reason' in r && r.reason) && !((sessionId || taskId) && 'branch' in r && r.branch != null)) {
        // diff недоступен офлайн — мягко игнорируем ошибку
        fetchDiff().then(d => setDiff(d.diff)).catch(() => setDiff(null));
      }
    }).catch(e => {
      if (contentKey.current !== key) return;
      if (isHostMode && (e as { status?: number })?.status === 403) setLoadForbidden(true);
      setLoadError(true);
    }).finally(() => {
      if (contentKey.current !== key) return;
      setLoading(false);
    });
  }, [project.id, filePath, gitStagePath, isHostMode, sessionId, taskId, fetchDiff]);

  // Blame — лениво при первом открытии вкладки «Авторы» (кэш до смены файла)
  useEffect(() => {
    if (tab !== 'blame' || blame || blameLoading || blameError) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- ленивая однократная загрузка blame; guard предотвращает повтор
    setBlameLoading(true);
    api.git.blame(project.id, filePath)
      .then(b => setBlame(b))
      .catch(() => setBlameError(true))
      .finally(() => setBlameLoading(false));
  }, [tab, blame, blameLoading, blameError, project.id, filePath]);

  // История файла — лениво при первом открытии вкладки (кэш до смены файла)
  useEffect(() => {
    if (tab !== 'history' || fileLog || fileLogLoading) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- ленивая однократная загрузка истории; guard предотвращает повтор
    setFileLogLoading(true);
    void loadGitRemote(project.id);
    api.git.fileLog(project.id, filePath)
      .then(log => {
        setFileLog(log);
        if (log.length) setVersionSha(log[0].sha);
      })
      .catch(() => setFileLog([]))
      .finally(() => setFileLogLoading(false));
  }, [tab, fileLog, fileLogLoading, project.id, filePath]);

  // Diff выбранной версии файла (смена версии сбрасывает кэш «содержимого»)
  useEffect(() => {
    if (tab !== 'history' || !versionSha) return;
    let cancelled = false;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- однократный fetch диффа выбранной версии git
    setVersionDiffLoading(true);
    setVersionContent(null);
    api.git.commitFileDiff(project.id, versionSha, filePath)
      .then(r => { if (!cancelled) setVersionDiff(r.diff); })
      .catch(() => { if (!cancelled) setVersionDiff(null); })
      .finally(() => { if (!cancelled) setVersionDiffLoading(false); });
    return () => { cancelled = true; };
  }, [tab, versionSha, project.id, filePath]);

  // Содержимое файла «как был» в версии — лениво при переключении на вид «Содержимое»
  useEffect(() => {
    if (tab !== 'history' || versionView !== 'content' || !versionSha || versionContent !== null) return;
    let cancelled = false;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- однократный fetch содержимого версии; guard versionContent===null
    setVersionContentLoading(true);
    api.git.fileAtCommit(project.id, versionSha, filePath)
      .then(r => { if (!cancelled) setVersionContent(r.content ?? ''); })
      .catch(() => { if (!cancelled) setVersionContent(''); })
      .finally(() => { if (!cancelled) setVersionContentLoading(false); });
    return () => { cancelled = true; };
  }, [tab, versionView, versionSha, versionContent, project.id, filePath]);

  const handleRestoreVersion = async () => {
    if (!restoreConfirmSha) return;
    setRestoring(true);
    const ok = await gitRestoreFile(project.id, restoreConfirmSha, filePath);
    setRestoring(false);
    if (ok) {
      setRestoreConfirmSha(null);
      // Содержимое файла изменилось — перечитать файл и diff, вернуться на «Файл»
      setTab('file');
      setLoading(true);
      api.files.getContent(project.id, filePath, undefined, taskId ? { taskId } : sessionId ? { sessionId } : undefined).then(r => {
        setFileContent(r);
        setEditContent(r.content ?? '');
        versionEtag.current = r.etag ?? null;
      }).catch(() => {}).finally(() => setLoading(false));
      fetchDiff().then(r => setDiff(r.diff)).catch(() => {});
      setFileLog(null);
      setBlame(null);
    }
  };

  // Открытие из git-панели «Изменения» — сразу вкладка Diff (эффект объявлен ПОСЛЕ
  // основного, чтобы перебить его сброс на 'file'; срабатывает и когда тот же файл
  // повторно открывают уже в diff-режиме)
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- однократное применение initialTab из git-панели
    if (initialTab) setTab(initialTab);
  }, [initialTab, filePath]);

  // Скролл к строке при открытии файла (из графа / ссылок на строку)
  useEffect(() => {
    if (!scrollToLine || tab !== 'file' || !content || loading) return;
    // Даём рендеру SyntaxHighlighter осесть
    const id = setTimeout(() => {
      const container = contentAreaRef.current;
      if (!container) return;
      // react-syntax-highlighter с showLineNumbers рендерит строки как строчные
      // элементы; ищем N-й line-number по классу
      const lines = container.querySelectorAll('[class*="line-number"], [class*="linenumber"]');
      const target = lines[scrollToLine - 1];
      if (target) {
        target.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
    }, 100);
    return () => clearTimeout(id);
  }, [scrollToLine, tab, content, loading]);

  // Метки синхронизации + набор скачанных файлов — в общий стор (синхронно с деревом)
  useEffect(() => {
    loadSyncMarks(project.id);
    loadDownloadedSet(project.id);
  }, [project.id]);

  // Watcher: открытый файл изменился на диске → перечитываем (если не редактируем — не затираем правки).
  // Хост-режим — файл вне проекта, событий по нему не будет: подписка бессмысленна.
  useEffect(() => {
    if (isHostMode) return;
    return onFilesChanged(({ projectId, paths }) => {
      // Пока draw.io в режиме edit — не перечитываем: autosave сам пишет файл,
      // а перезагрузка content дала бы лишние refetch на каждый autosave.
      const isDrawioEditing = /\.(drawio|dio)$/i.test(filePath) && drawioMode === 'edit';
      if (projectId !== project.id || editing || isDrawioEditing) return;
      const norm = filePath.replace(/\\/g, '/');
      if (!paths.some(p => p.replace(/\\/g, '/') === norm)) return;
      api.files.getContent(project.id, filePath, undefined, taskId ? { taskId } : sessionId ? { sessionId } : undefined).then(r => { setFileContent(r); setEditContent(r.content ?? ''); versionEtag.current = r.etag ?? null; setLoadError(false); }).catch(() => {});
      if (fromRoot) fetchDiff().then(r => setDiff(r.diff)).catch(() => {});
      setBlame(null);   // авторство устарело — перечитается при открытии вкладки
      setBlameError(false);
    });
  }, [project.id, filePath, editing, drawioMode, gitStagePath, isHostMode, sessionId, taskId, fetchDiff, fromRoot]);

  const handleToggleSync = () => {
    toggleSyncMark(project.id, {
      name: fileName, path: filePath, isDirectory: false,
      modified: '', isModified: false,
    });
  };

  // Понятный текст для ошибки мутации
  const mutationErrorText = (e: unknown, fallback: string) =>
    e instanceof OfflineError ? 'Действие недоступно офлайн' : fallback;

  // «Скопировать путь» (П4, screens-project.md «fileview»): полный путь в буфер
  const copyPath = async () => {
    try {
      await navigator.clipboard.writeText(filePath);
      showToast('Путь скопирован', filePath);
    } catch {
      showToast('Не удалось скопировать путь', 'Буфер обмена недоступен', 'error');
    }
  };

  // ——— Конфликт сохранения (S2c-F2b, п.27) ———
  // Вид и тексты диалога держит SaveConflictDialog (S2c-F1); здесь — только данные конфликта
  // и три действия. Диалог закрывается, когда выбор исполнен: «копия» создана, «заменить»
  // записано, «взять чужую» принята. При повторном 409 «Заменить своей» диалог остаётся.

  // Имя автора копии — то же, чем приложение называет пользователя (App держит cc_display_name
  // по ответу /auth/me). Имени нет — суффикс «без имени» (conflictCopyName).
  const copyAuthorName = () => {
    try { return localStorage.getItem('cc_display_name') || ''; } catch { return ''; }
  };

  const openSaveConflict = (e: FileConflictError, mine: string) => {
    setSaveConflict({
      error: e, mine, again: false, copyError: false, busy: false,
      // Другой даты у своей версии нет: это тот текст, который только что не записался
      mineAt: relTime(new Date().toISOString()),
    });
  };

  // «Сохранить мою копией» (primary): файл-копия рядом с оригиналом, оригинал не тронут.
  const conflictSaveCopy = async () => {
    const c = saveConflict;
    if (!c || c.busy) return;
    setSaveConflict({ ...c, busy: true, copyError: false });
    try {
      await api.files.createFile(project.id, conflictCopyName(filePath, copyAuthorName()), c.mine);
      setSaveConflict(null);
    } catch {
      // Копия не создалась — диалог остаётся, свой текст в редакторе (Notice copyError)
      setSaveConflict({ ...c, busy: false, copyError: true });
    }
  };

  // «Заменить своей»: повторная запись по актуальному состоянию — If-Match = sha256 из тела 409.
  const conflictReplace = async () => {
    const c = saveConflict;
    if (!c || c.busy) return;
    setSaveConflict({ ...c, busy: true });
    const etagOut: EtagRef = {};
    try {
      await api.files.saveContent(project.id, filePath, c.mine, c.error.sha256 ?? undefined, etagOut);
      versionEtag.current = etagOut.etag ?? null;
      setFileContent(prev => prev ? { ...prev, content: c.mine } : prev);
      setEditing(false);
      setActionError(null);
      setSaveConflict(null);
      const r = await fetchDiff();
      setDiff(r.diff);
    } catch (e) {
      if (e instanceof FileConflictError) {
        // Файл изменили ещё раз: диалог остаётся, с новым телом 409 и again (Notice над диффом)
        setSaveConflict({ ...c, error: e, again: true, busy: false, mineAt: relTime(new Date().toISOString()) });
        return;
      }
      // Прочий сбой (офлайн и т.п.) — обычный inline-фидбек; свой текст остаётся в редакторе
      setSaveConflict(null);
      setActionError(mutationErrorText(e, 'Не удалось сохранить файл'));
    }
  };

  // «Взять чужую версию»: редактор и прочитанная версия — чужный текст, тег — чужой sha256.
  const conflictTakeTheirs = () => {
    const c = saveConflict;
    if (!c) return;
    setSaveConflict(null);
    const theirs = c.error.content;
    // Не-текста в 409 нет (для него нет и тега) — брать нечего, но и терять нечего
    if (theirs == null) return;
    setFileContent(prev => prev ? { ...prev, content: theirs } : prev);
    setEditContent(theirs);
    versionEtag.current = c.error.sha256 ?? null;
  };

  const handleSave = async (): Promise<boolean> => {
    // Файл из дерева чата только для чтения: запись ушла бы в корень проекта (п.28)
    if (!fromRoot) return false;
    try {
      // If-Match — только когда известна прочитанная версия (etag из getContent). Без него
      // запрос ровно прежний: сервер 409 по конфликту не отдаёт, диалога нет (п.27).
      const etagOut: EtagRef = {};
      await api.files.saveContent(project.id, filePath, editContent, versionEtag.current ?? undefined, etagOut);
      // Новый ETag ответа (S2c-1): следующее сохранение идёт против актуальной версии.
      // Ответа нет (старый сервер) — тега нет: дальше сохраняем без If-Match.
      versionEtag.current = etagOut.etag ?? null;
      setFileContent(prev => prev ? { ...prev, content: editContent } : prev);
      setEditing(false);
      setActionError(null);
      const r = await fetchDiff();
      setDiff(r.diff);
      return true;
    } catch (e) {
      // Не выходим из режима редактирования — иначе потеряются несохранённые правки
      if (e instanceof FileConflictError) { openSaveConflict(e, editContent); return false; }
      setActionError(mutationErrorText(e, 'Не удалось сохранить файл'));
      return false;
    }
  };

  const handleDelete = async () => {
    // Файл из дерева чата только для чтения: удаление снесло бы корневой файл (п.28)
    if (!fromRoot) return;
    try {
      await api.files.delete(project.id, filePath);
      onClose();
    } catch (e) {
      setDeleteConfirm(false);
      setActionError(mutationErrorText(e, 'Не удалось удалить файл'));
    }
  };

  const handleRevert = async () => {
    // Файл из дерева чата только для чтения: откатил бы корневой файл, а не показанный (п.28)
    if (!fromRoot) return;
    try {
      await api.files.revert(project.id, filePath);
      const r = await api.files.getContent(project.id, filePath, undefined, taskId ? { taskId } : sessionId ? { sessionId } : undefined);
      setFileContent(r);
      setEditContent(r.content ?? '');
      versionEtag.current = r.etag ?? null;
      setDiff(null);
      setBlame(null);
      setBlameError(false);
      setTab('file');
      setActionError(null);
    } catch (e) {
      setActionError(mutationErrorText(e, 'Не удалось откатить файл'));
    }
  };

  // Тестовый хук (п.28): держим замыкания обработчиков записи актуальными на каждый рендер —
  // тест должен звать текущее (fromRoot в нём — значение этого рендера).
  useEffect(() => { writeHooks.current = { save: handleSave, del: handleDelete, revert: handleRevert }; }, [handleSave, handleDelete, handleRevert]);

  // === Зернистый stage хунков/строк (файл открыт из git-«Изменений» как unstaged) ===

  const refreshAfterStage = async () => {
    // Статус в git-сторе обновится по realtime git_status_changed; дифф перечитываем локально
    try { const r = await fetchDiff(); setDiff(r.diff); } catch { /* оставляем как есть */ }
  };

  const handleStageHunk = async (hunkIdx: number) => {
    if (!gitStagePath || !diff || stageBusy) return;
    const parsed = parseDiffToHunks(diff);
    const hunk = parsed.hunks[hunkIdx];
    if (!hunk) return;
    setStageBusy(true);
    try {
      await api.git.stageHunk(project.id, buildHunkPatch(parsed.fileHeader, hunk));
      await refreshAfterStage();
      setActionError(null);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'Не удалось проиндексировать хунк');
    }
    setStageBusy(false);
  };

  const handleStageLines = async (selected: Map<number, Set<number>>) => {
    if (!gitStagePath || !diff || stageBusy || selected.size === 0) return;
    const parsed = parseDiffToHunks(diff);
    setStageBusy(true);
    try {
      // По патчу на хунк, по возрастанию — git apply сам компенсирует сдвиг строк
      const idxs = [...selected.keys()].sort((a, b) => a - b);
      for (const hunkIdx of idxs) {
        const hunk = parsed.hunks[hunkIdx];
        if (!hunk) continue;
        await api.git.stageHunk(project.id, buildLinesPatch(parsed.fileHeader, hunk, selected.get(hunkIdx)!));
      }
      await refreshAfterStage();
      setActionError(null);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'Не удалось проиндексировать строки');
      await refreshAfterStage();   // часть хунков могла примениться — дифф уже другой
    }
    setStageBusy(false);
  };

  // «Спросить Claude про файл» (AI-хаб, action file.ask) — эквивалент note.ask заметки:
  // кладём затравку с путём файла и (для текстовых файлов) его содержимым в общий канал
  // композера. Любой смонтированный композер заберёт её по событию, а следующий — при
  // монтировании (Composer.consume). Закрываем файл, открывая чат проекта.
  // ИИ по документу (pdf/docx/xlsx/pptx) через локальную модель: результат — в модалку
  const [docAi, setDocAi] = useState<{ title: string; markdown: string } | null>(null);
  const [docAiBusy, setDocAiBusy] = useState(false);
  const runDocAi = async (kind: 'summary' | 'extract' | 'tags' | 'convert') => {
    // Разрешаем документы (pdf/docx/…) и текстовые файлы; блокируем прочие бинарные и повторный клик.
    // Хост-режим — эндпоинты проектные (project.id + путь), для файла вне проекта не сработают
    if (docAiBusy || isHostMode || !fileContent || (fileContent.isBinary && !fileContent.isDocument)) return;
    setDocAiBusy(true);
    beginAiBusy();
    try {
      if (kind === 'summary') {
        const r = await api.files.documentSummary(project.id, filePath);
        setDocAi({ title: 'Краткое содержание', markdown: r.summary || '_пусто_' });
      } else if (kind === 'convert') {
        const r = await api.files.documentConvert(project.id, filePath);
        setDocAi({ title: 'Markdown документа', markdown: r.markdown || '_пусто_' });
      } else if (kind === 'tags') {
        const r = await api.files.documentTags(project.id, filePath);
        setDocAi({ title: 'Теги документа', markdown: r.tags.map(t => `\`${t}\``).join('  ') || '_нет тегов_' });
      } else {
        const r = await api.files.documentExtract(project.id, filePath);
        const sec = (h: string, xs: string[]) => xs.length ? `## ${h}\n${xs.map(x => `- ${x}`).join('\n')}\n\n` : '';
        const md = sec('Решения', r.decisions) + sec('Даты', r.dates) + sec('Участники', r.people) + sec('Действия', r.actionItems);
        setDocAi({ title: 'Выжимка из документа', markdown: md || '_ничего не извлечено_' });
      }
    } catch {
      showToast('Ошибка', 'Не удалось обработать документ', 'info');
    } finally {
      setDocAiBusy(false);
      endAiBusy();
    }
  };

  const askAboutFile = () => {
    const isText = !!fileContent && !fileContent.isBinary && !fileContent.isImage
      && !fileContent.isDocument && !fileContent.isVideo && !fileContent.isAudio;
    const body = isText && fileContent?.content
      ? `\n\n\`\`\`\n${fileContent.content}\n\`\`\`\n\n`
      : '\n\n';
    sessionStorage.setItem('cc_pending_chat_prompt', `Про файл «${filePath}»:${body}`);
    window.dispatchEvent(new Event('cc-compose-prefill'));
    onClose();
  };

  // Подписка на контекстное действие AI-хаба (снимается на unmount)
  useEffect(() => {
    const onRun = (e: Event) => {
      const a = (e as CustomEvent<{ action?: string }>).detail?.action;
      if (a === 'file.ask') askAboutFile();
      else if (a === 'file.summary') void runDocAi('summary');
      else if (a === 'file.extract') void runDocAi('extract');
      else if (a === 'file.tags') void runDocAi('tags');
      else if (a === 'file.convert') void runDocAi('convert');
      // Результат ложится файлом рядом: с другого устройства записи нет; бэк читает корень проекта,
      // поэтому для файла из дерева чата (fromRoot=false) действие недоступно
      else if (a === 'file.toMarkdown' && !isHostMode && canToMarkdown && fromRoot) void (async () => {
        beginAiBusy();
        try {
          const r = await api.files.toMarkdown(project.id, filePath);
          showToast('Сохранено в Markdown', r.savedPath);
        } catch { showToast('Ошибка', 'Не удалось трансформировать файл', 'info'); }
        finally { endAiBusy(); }
      })();
    };
    window.addEventListener('cc-ai-run', onRun);
    return () => window.removeEventListener('cc-ai-run', onRun);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filePath, fileContent, canToMarkdown, fromRoot]);

  const handleClose = async () => {
    // draw.io / Excalidraw в режиме edit — сохраняем текущие правки перед закрытием.
    // Сбой сохранения не должен молча закрыть файл и потерять правки: показываем
    // ошибку и оставляем файл открытым.
    try {
      if (isDrawio && drawioMode === 'edit') await drawioRef.current?.flush();
      if (isExcalidraw && excalidrawMode === 'edit') await excalidrawRef.current?.flush();
    } catch (e) {
      setActionError(mutationErrorText(e, 'Не удалось сохранить диаграмму — файл не закрыт'));
      return;
    }
    if (hasUnsavedChanges) {
      setUnsavedIntent('close');
      setUnsavedConfirm(true);
    } else {
      onClose();
    }
  };

  // Escape закрывает файл (handleClose сам спросит про несохранённое) — слушатель вешает
  // оболочка CenterViewShell (общий хук useEscapeClose, onClose = handleClose): не
  // перехватываем, если печатают в поле/редакторе или уже открыт диалог/меню. Второй
  // useEscapeClose здесь был дублем: одно нажатие Esc звало handleClose дважды.

  // Смена режима «сплит ↔ на весь экран»: FileViewer при этом пересоздаётся
  // (в WorkspacePage это две разные ветки дерева), поэтому несохранённые правки
  // пропали бы молча — спрашиваем тем же диалогом, что и при закрытии.
  const handleToggleMode = () => {
    if (!onToggleFullscreen) return;
    if (hasUnsavedChanges) {
      setUnsavedIntent('mode');
      setUnsavedConfirm(true);
    } else {
      onToggleFullscreen();
    }
  };

  const finishUnsavedIntent = () => {
    if (unsavedIntent === 'mode') onToggleFullscreen?.();
    else onClose();
  };

  const handleCloseWithoutSave = () => {
    setUnsavedConfirm(false);
    finishUnsavedIntent();
  };

  const handleSaveAndClose = async () => {
    setUnsavedConfirm(false);
    // Продолжаем только при успешном сохранении — иначе правки потеряются (офлайн/сбой)
    const ok = await handleSave();
    if (ok) finishUnsavedIntent();
  };

  const handleDownload = () => {
    // Личный чат: сервер отдаёт файл сам (любого размера и вида), а не из base64 предпросмотра
    if (personalFiles) {
      const a = document.createElement('a');
      a.href = api.files.downloadUrl(project.id, filePath);
      a.download = fileName;
      a.click();
      return;
    }
    if (!fileContent?.base64) return;
    const blob = new Blob([base64ToBytes(fileContent.base64)], { type: fileContent.mimeType ?? 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.click();
    URL.revokeObjectURL(url);
  };
  // Файл проекта качаем потоком (любой, включая текст и MIDI); base64 — запасной путь
  // для хост-файла вне проекта и для офлайна, когда байты уже лежат в fileContent
  const canStreamDownload = !isHostMode && !personalFiles && online && can('GET files/stream');
  // Файл проекта — потоком: сырые байты любого файла, без буфера base64
  const streamDownload = () => {
    downloadProjectFile(project.id, filePath, viaAgent).catch(() => setActionError('Не удалось скачать файл'));
  };

  // basename (не split('/').pop()): хост-путь может прийти с обратными слэшами
  // (Windows), как есть — relPath не нормализует то, что вне корня проекта
  const fileName = basename(filePath) || filePath;
  const isMarkdown = /\.(md|mdx)$/i.test(fileName);
  const isMidi = /\.midi?$/i.test(fileName);
  // «В контекст чата» (фича chat-context). Хостовый файл (путь вне проекта) туда не
  // кладём: запись контекста адресуется путём ОТ КОРНЯ ПРОЕКТА, чужой сервер её
  // не разрешит и пометит «не найден»
  const chatContext = useContextButton('file', isHostMode ? null : filePath, fileName);
  const addToChatContext = () => {
    chatContext.toggle();
    // Из полноэкранного вида материал сворачивается к чату: контекст — про работу
    // рядом с разговором, а полоса вкладок в fullscreen не рисуется
    if (!chatContext.inContext && fullscreen && onToggleFullscreen) handleToggleMode();
  };
  // Свойства документа (статус ADR и прочее по схеме типа). Загрузка одна на оба
  // представления — полосу под шапкой и сайдбар справа: иначе на каждый файл уходило бы
  // вдвое больше запросов. Для не-md и файлов вне проекта не запрашиваются вовсе
  const docProps = useDocProps(project.id, filePath, !isHostMode && isMarkdown);
  // Текстовый файл, содержимое которого можно скопировать целиком
  const isCopyableText = !!fileContent && !fileContent.isBinary && !fileContent.isImage
    && !fileContent.isDocument && !fileContent.isVideo && !fileContent.isAudio && !isMidi;

  // === ОГЛАВЛЕНИЕ НАРУЖУ (панель «Оглавление») ===
  // Заголовки уже собраны выше (useHeadings) ради якорей — отдаём тот же список панели
  // вместе с действиями над ним: прокруткой владеет просмотрщик (свой скроллер, своя
  // поправка на шапку), нарезкой раздела — тоже он, потому что резать надо ИСХОДНЫЙ
  // markdown, а не текст из DOM.
  const sectionOf = useCallback(
    (h: Heading) => sliceSection(content, slugify(h.text)),
    [content]);

  // Переход к разделу из панели. Узел берём НЕ из самого заголовка, а ищем заново
  // (resolveHeadingEl): панель живёт рядом с документом сколько угодно, а markdown за
  // это время перерисовывается — комментарии к документу приезжают асинхронно и меняют
  // разметку целиком. Собранные узлы после такой перерисовки оторваны от документа, и
  // прокрутка по ним молча уезжала в начало вместо нужного раздела.
  // Стабильная (scrollDocTo стабилен) — иначе объект оглавления пересобирался бы на
  // каждый рендер и эффект ниже гонял бы setState по кругу.
  // Какой раздел читают сейчас — панель узнаёт подпиской (см. DocToc.subscribeActive)
  const { subscribe: subscribeActiveHeading, pin: pinHeading } = useHeadingSpy(contentAreaRef, headings);

  // Зависимости — на сами функции, а не на объект хука: объект в зависимостях
  // пересобирал бы оглавление на каждом рендере (см. useHeadingSpy)
  const jumpToHeading = useCallback((h: Heading) => {
    // Сначала подсветка цели, потом прокрутка: клик по строке обязан отзываться
    // мгновенно, а не после того, как документ доедет
    pinHeading(h);
    scrollDocTo(h);
  }, [scrollDocTo, pinHeading]);

  // Заметка vault рисуется отдельным NoteView (ранний return ниже) — её markdown в
  // contentAreaRef не попадает, и оглавление там всегда пустое. Честнее не показывать
  // панель вовсе, чем держать кнопку, которая открывает пустоту.
  const tocAvailable = isMarkdown && !(isNotesFile && (noteIdOverride || noteDetail));

  useEffect(() => {
    if (!onTocChange) return;
    onTocChange(tocAvailable
      ? { path: filePath, headings, jump: jumpToHeading, sectionOf, subscribeActive: subscribeActiveHeading }
      : null);
  }, [onTocChange, tocAvailable, filePath, headings, jumpToHeading, sectionOf, subscribeActiveHeading]);

  // Просмотрщик ушёл с экрана — панель обязана исчезнуть вместе с ним: иначе она
  // осталась бы висеть с оглавлением закрытого документа
  useEffect(() => () => onTocChange?.(null), [onTocChange]);

  // Тумблер панели «Оглавление» в тулбаре. Кнопка рельсы стоит у самого края окна и
  // при чтении оказывается далеко от глаз, поэтому оглавление зовётся и отсюда —
  // от документа, к которому относится.
  //
  // Раскладку правим напрямую через стор зон (как «Открыть изменения» в git-баре):
  // панель может лежать в любой из рельс, и знать это просмотрщику незачем — reveal
  // открывает закрытую в её домашней зоне, close убирает открытую где бы то ни было.
  const { zones: panelZones, reveal: revealPanelKey, close: closePanelKey } = wsPanels.use();
  const tocPanelOpen = zoneOf(panelZones, 'toc') !== null;
  // Тумблер нужен, только когда панели есть куда открыться: без onTocChange контент
  // панели никто не собирает (мобильная вёрстка), и кнопка вела бы в пустоту
  const tocToggleVisible = tocAvailable && !isMobile && !!onTocChange;
  const toggleTocPanel = () => {
    if (tocPanelOpen) closePanelKey('toc');
    else revealPanelKey('toc');
  };

  // Тумблер «Почему менялся этот файл» — открывает панель «История решений» с
  // фильтром по текущему файлу (activeFilePath в DossierHistoryPanel подтягивается
  // из openFile автоматически). Видна на любой вкладке, кроме мобильной раскладки
  // (там панель dossiers не работает) и хост-режима (файл вне проекта — dossiers
  // завязан на project.id).
  const dossiersPanelOpen = zoneOf(panelZones, 'dossiers') !== null;
  const dossiersToggleVisible = !isHostMode && !isMobile;
  const toggleDossiersPanel = () => {
    if (dossiersPanelOpen) closePanelKey('dossiers');
    else revealPanelKey('dossiers');
  };

  // Ctrl+C без выделения: отдаём исходник открытого текстового файла (см. selectionScope)
  const copySourceRef = useRef<() => string | null>(() => null);
  useEffect(() => {
    copySourceRef.current = () => (isCopyableText ? (fileContent?.content ?? null) : null);
  });
  useEffect(() => {
    const el = contentAreaRef.current;
    if (!el) return;
    return registerCopyDoc(el, () => copySourceRef.current());
  }, []);

  // Клик — скопировать исходник (raw markdown/код); Shift+клик по .md — с форматированием
  // (из «···» приходим без события — только исходник)
  const copyContent = async (withFormat: boolean) => {
    const raw = editing ? editContent : content;
    const rendered = withFormat
      ? contentAreaRef.current?.querySelector<HTMLElement>('[data-selection-scope]')
      : null;
    const ok = rendered ? await copyRenderedHtml(rendered) : await copyMarkdown(raw);
    if (ok) { setCopied(true); setTimeout(() => setCopied(false), 1500); }
  };
  const handleCopyContent = (e: React.MouseEvent) => {
    void copyContent(e.shiftKey && isMarkdown && !editing);
  };
  const isMermaid = /\.mmd$/i.test(fileName);
  const isHtml = /\.html?$/i.test(fileName);
  const isDrawio = /\.(drawio|dio)$/i.test(fileName);
  const isExcalidraw = /\.excalidraw$/i.test(fileName);
  const diffStats = diff ? {
    added: diff.split('\n').filter(l => l.startsWith('+') && !l.startsWith('+++')).length,
    removed: diff.split('\n').filter(l => l.startsWith('-') && !l.startsWith('---')).length,
  } : null;
  // Вкладка «Авторы» (blame) — только для текстовых файлов в git-репо; в хост-режиме
  // git-вкладки скрыты целиком (файл вне проекта — своего репо/истории тут нет)
  const showBlameTab = !isHostMode && fromRoot && inRepo && !loading && !loadError && !!fileContent && !fileContent.isBinary && !fileContent.isImage;
  const fileSizeMb = fileContent?.fileSize != null ? (fileContent.fileSize / 1024 / 1024).toFixed(2) : null;

  const btnPrimary: React.CSSProperties = {
    border: 'none', background: C.accent, color: C.onAccent,
    borderRadius: 8, padding: '5px 13px', cursor: 'pointer', fontSize: 13, fontWeight: 600,
  };

  // OnlyOffice — эндпоинт проектный (project.id + filePath), для хост-файла не сработает;
  // офисные документы вне проекта показываем как обычный бинарник (см. рендер ниже)
  const isOfficeFile = !isHostMode && !loading && !loadError && tab === 'file' && !!fileContent?.isDocument && fileContent.docKind !== 'pdf';
  // Visio OnlyOffice открывает только на просмотр — переключатель «Редактировать» не показываем
  const isVisioFile = fileContent?.docKind === 'visio';
  const isCodeEditing = editing && tab === 'file' && !fileContent?.isBinary && !fileContent?.isImage;
  const isPdfViewing = !loading && !loadError && tab === 'file' && !!fileContent?.isDocument && fileContent.docKind === 'pdf';
  const isHtmlPreviewing = !loading && !loadError && tab === 'file' && isHtml && htmlTab === 'preview' && !editing && !fileContent?.isBinary;
  const isDrawioViewing = !loading && !loadError && tab === 'file' && isDrawio && !fileContent?.isBinary;
  const isExcalidrawViewing = !loading && !loadError && tab === 'file' && isExcalidraw && !fileContent?.isBinary;
  // .mid узнаём только по имени: files/content отдаёт его текстом (isBinary=false, без
  // base64), и полагаться на эти поля нельзя. Вне проекта URL файла нет
  const isMidiViewing = !loading && !loadError && tab === 'file' && isMidi && !isHostMode && !!fileContent;
  // Мобильный просмотр простого текста (П4): код с номерами строк и поиск по файлу.
  // Условие то же, что у ветки SyntaxHighlighter ниже, плюс мобильность.
  // Хвост R-P4 п.6 — принято как факт, урезание осознанное: .md на мобиле рендерится
  // документом (MarkdownViewer/docCommented — комментарии, ссылки, свойства), панель
  // «Поиск по файлу» и номера строк к нему не подключаются. Контракт «поиск по файлу»
  // П4 относится к простому тексту/коду; довести поиск до markdown значит протащить
  // запрос через все md-рендереры (в т.ч. через подсистему комментариев) — это отдельная
  // задача, не хвост ревью.
  const mobilePlainCode = isMobile && tab === 'file' && !loading && !loadError && !!fileContent
    && !fileContent.isBinary && !fileContent.isImage && !fileContent.isVideo && !fileContent.isAudio
    && !fileContent.isDocument && !isMarkdown && !isNotesFile && !isDrawio && !isExcalidraw
    && !isMidiViewing && !editing;
  const loadMidi = async () => {
    const url = viaAgent ? await agentStreamUrl(project.id, filePath) : api.files.fileUrl(project.id, filePath, sessionId, taskId);
    const r = await fetch(url);
    if (!r.ok) throw new Error(`Не удалось загрузить MIDI-файл (код ${r.status})`);
    return r.arrayBuffer();
  };

  // Резерв без потока (хост-файл вне проекта, офлайн): сырые байты из loadMidi —
  // content из files/content испорчен текстовой кодировкой
  const downloadMidi = () => {
    loadMidi().then(buf => {
      const url = URL.createObjectURL(new Blob([buf], { type: 'audio/midi' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      a.click();
      URL.revokeObjectURL(url);
    }, () => setActionError('Не удалось скачать файл'));
  };

  // Сохранение диаграммы из встроенного редактора draw.io: пишем XML и обновляем diff.
  // fileContent.content обновляем, но iframe не перезагружаем (DrawioViewer грузит XML
  // только по событию init), поэтому редактор не сбрасывается.
  const handleDiagramSave = async (xml: string) => {
    if (!fromRoot) return;
    // Пока открыт диалог конфликта, автосейв на паузе (п.27): draw.io шлёт autosave на
    // каждое изменение холста, и запись под открытым диалогом только плодила бы новые 409,
    // пока человек выбирает, что делать с уже найденным конфликтом.
    if (saveConflict) return;
    try {
      const etagOut: EtagRef = {};
      await api.files.saveContent(project.id, filePath, xml, versionEtag.current ?? undefined, etagOut);
      versionEtag.current = etagOut.etag ?? null;
      setFileContent(prev => prev ? { ...prev, content: xml } : prev);
      setEditContent(xml);
      setActionError(null);
      const r = await fetchDiff();
      setDiff(r.diff);
    } catch (e) {
      if (e instanceof FileConflictError) { openSaveConflict(e, xml); return; }
      setActionError(mutationErrorText(e, 'Не удалось сохранить диаграмму'));
    }
  };
  // Тестовый хук автосейва (S2c-F2b): тот же паттерн, что writeHooks (п.28) — из UI этот
  // обработчик зовёт DrawioViewer, а в тесте его нет.
  useEffect(() => { diagramSave.current = handleDiagramSave; }, [handleDiagramSave]);

  // ===== Модель шапки: ступени по ширине панели =====
  // Строка собирается из блоков: [☰ + имя] [бейджи + вкладки + главное действие]
  // [полоса вторичных иконок] [«···»] [якорь-выход]. Гибкое только имя — остальное
  // либо влезает целиком, либо уезжает в «···» (useToolbarOverflow).
  const tier: Tier = panelWidth === 0 || panelWidth >= 840 ? 'comfort'
    : panelWidth >= 600 ? 'cozy'
    : panelWidth >= 400 ? 'narrow'
    : 'tight';
  // Узкая ступень десктопа: главное действие — иконкой, ☰ уезжает в «···»
  const iconTier = !isMobile && (tier === 'narrow' || tier === 'tight');
  // Z-6 (хвост R-ДР1, п.1): зазор шапки на мобиле возвращён к TB.gap — ужатие до SP.xs
  // было сверх перечня К5 и расходилось с макетом (бейджи и вкладки садились плотнее).
  // Решение принято по макету, без замера 360/390 (замер — за Верой): TB.gap(8) вместо
  // SP.xs(4) даёт минус ≈4 px на каждый зазор шапки (gap CenterViewShell + gap бейджей),
  // т.е. доступная ширина имени уменьшается и многоточие на 360 наступает раньше.
  // Гарантию держит пол имени MOBILE_NAME_MIN_WIDTH (96, К5) — он же резерв useToolbarOverflow:
  // имя не схлопывается в ноль, но видимая часть может быть короче, чем при SP.xs.
  // На десктопе — прежние ступени: tight → SP.xs, иначе TB.gap.
  const rowGap = !isMobile && tier === 'tight' ? SP.xs : TB.gap;
  // Сколько места держим под имя файла при подсчёте влезающих кнопок. На мобиле резерв
  // выводится из пола имени (R-Р3х): отдельная константа 90 была МЕНЬШЕ пола 96 — бюджет
  // полосы недозарезервирован на 6 px, и то, что хук считал влезшим, вылезало за край.
  // На десктопе nameMinWidth не задаётся (пол 0), ступени резерва — прежние.
  const nameReserve = isMobile ? MOBILE_NAME_MIN_WIDTH : tier === 'tight' ? 40 : tier === 'narrow' ? 90 : 120;
  const iconBox = isMobile ? TB.iconHitMobile : TB.iconHitDesktop;
  // Бейджи-чипы (комментарии, diff) на самой узкой ступени не рисуем
  const showChips = isMobile || tier !== 'tight';

  // Имя файла: расширение отдельным span'ом — ellipsis режет хвост, а по нему как раз
  // и узнают файл (SomeVeryLong….tsx вместо SomeVeryLongComponen…)
  const dotAt = fileName.lastIndexOf('.');
  const nameBase = dotAt > 0 ? fileName.slice(0, dotAt) : fileName;
  const nameExt = dotAt > 0 ? fileName.slice(dotAt) : '';
  // --- Вкладки (включая «Просмотр | Код» для HTML) ---
  const htmlSplit = isHtml && !editing && !isOfficeFile && !fileContent?.isBinary;
  const tabValue: TabKey = htmlSplit && tab === 'file' && htmlTab === 'code' ? 'code' : tab;
  const tabOptions: { value: TabKey; label: string; title?: string; icon: ReactNode }[] = [
    htmlSplit
      ? { value: 'file', label: 'Просмотр', icon: <Eye size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} /> }
      : { value: 'file', label: 'Файл', icon: <File size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} /> },
    ...(htmlSplit ? [{ value: 'code' as TabKey, label: 'Код', icon: <Code size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} /> }] : []),
    ...(diff ? [{ value: 'diff' as TabKey, label: 'Diff', icon: <FileDiff size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} /> }] : []),
    ...(showBlameTab ? [
      { value: 'history' as TabKey, label: 'История', icon: <History size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} /> },
      { value: 'blame' as TabKey, label: 'Кто менял', icon: <Users size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} /> },
    ] : []),
  ];
  const showTabs = !loading && !loadError && !isOfficeFile && tabOptions.length > 1;
  // Р-4 (макет «Просмотр файла»): базовые вкладки («Файл», для HTML и «Код») — это сам
  // просмотр содержимого, а не переключение на данные; в мобильном меню вкладок их нет,
  // остаются только не-базовые (Diff, История, Кто менял). Кнопка вкладок на мобиле
  // появляется, только когда не-базовые есть.
  const baseTabValues: TabKey[] = htmlSplit ? ['file', 'code'] : ['file'];
  const mobileTabOptions = tabOptions.filter(o => !baseTabValues.includes(o.value));
  // Видимость контроля вкладок: на десктопе — прежняя showTabs (трек или tight-меню со
  // всеми вкладками), на мобиле кнопка есть только при наличии не-базовых вкладок
  const tabControlVisible = showTabs && (!isMobile || mobileTabOptions.length > 0);
  const activeTabOption = tabOptions.find(o => o.value === tabValue) ?? tabOptions[0];
  const selectTab = (v: TabKey) => {
    if (v === 'code') { setTab('file'); setHtmlTab('code'); return; }
    if (v === 'file') { setTab('file'); setHtmlTab('preview'); return; }
    setTab(v as ViewTab);
  };

  // --- Слот «главное действие режима»: ровно одна кнопка (+ необязательная «Отмена») ---
  // IIFE вместо let+условных присвоений в скоупе компонента: так и читаемее (один return
  // на ветку), и не путает react-compiler-lint (мутируемый let он то принимает за ref).
  const cancelEdit = () => { setEditing(false); setEditContent(content); setActionError(null); };
  const { mainAction, cancelAction } = (() => {
  let mainAction: ToolbarAction | null = null;
  let cancelAction: ToolbarAction | null = null;
  if (!loading && !loadError && canEdit) {
    if (editing) {
      mainAction = {
        key: 'save', label: 'Сохранить', primary: true, disabled: !online,
        title: online ? 'Сохранить' : 'Сохранение недоступно офлайн',
        icon: <Save size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />,
        onClick: () => { void handleSave(); },
      };
      cancelAction = {
        key: 'cancel-edit', label: 'Отмена', title: 'Отменить правки',
        icon: <DiscardIcon />, onClick: cancelEdit,
      };
    } else if (isOfficeFile && !isVisioFile && canOfficeEdit) {
      if (officeSwitching) {
        mainAction = { key: 'office-wait', label: 'Открываю…', icon: null, disabled: true, loading: true, onClick: () => {} };
      } else if (officeMode === 'view') {
        mainAction = {
          key: 'office-edit', label: 'Редактировать',
          icon: <SquarePen size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />,
          onClick: () => { setOfficeCacheKey(undefined); setOfficeSwitching(true); setOfficeMode('edit'); },
        };
      } else {
        mainAction = {
          key: 'office-save', label: 'Сохранить', primary: true,
          icon: <Save size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />,
          onClick: () => { void (async () => {
            setOfficeSwitching(true);
            await api.files.officeForceSave(project.id, filePath).catch(() => {});
            setOfficeCacheKey(String(Date.now()));
            setOfficeMode('view');
          })(); },
        };
        cancelAction = {
          key: 'office-cancel', label: 'Отмена', title: 'Отменить изменения',
          icon: <DiscardIcon />, onClick: () => setOfficeDiscardDialog(true),
        };
      }
    } else if (isDrawioViewing && !isHostMode) {
      mainAction = drawioMode === 'view'
        ? {
            key: 'drawio-edit', label: 'Редактировать',
            icon: <SquarePen size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />,
            onClick: () => setDrawioMode('edit'),
          }
        : {
            key: 'drawio-view', label: 'Просмотр', primary: true, title: 'Просмотр (правки сохраняются)',
            icon: <Eye size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />,
            onClick: () => { void (async () => { await drawioRef.current?.flush(); setDrawioMode('view'); })(); },
          };
    } else if (isExcalidrawViewing && !isHostMode) {
      mainAction = excalidrawMode === 'view'
        ? {
            key: 'excalidraw-edit', label: 'Редактировать',
            icon: <SquarePen size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />,
            onClick: () => setExcalidrawMode('edit'),
          }
        : {
            key: 'excalidraw-view', label: 'Просмотр', primary: true, title: 'Просмотр (правки сохраняются)',
            icon: <Eye size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />,
            onClick: () => { void (async () => { await excalidrawRef.current?.flush(); setExcalidrawMode('view'); })(); },
          };
    } else if (online && !isMobile && !isHostMode && !fileContent?.isBinary && !isMidiViewing) {
      // На мобиле правку открывает плавающая кнопка (FAB) внизу слева
      mainAction = {
        key: 'edit', label: 'Править', primary: true,
        icon: <SquarePen size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />,
        onClick: isHtml && htmlTab === 'preview'
          ? () => setHtmlTab('code')
          : () => { setEditing(true); setTab('file'); },
      };
    }
  }
  return { mainAction, cancelAction };
  })();
  const actionAsIcon = isMobile || iconTier;
  const actionButton = (a: ToolbarAction) => (
    <Button
      size="sm" variant={a.primary ? 'primary' : 'ghost'}
      loading={a.loading} disabled={a.disabled}
      title={a.title ?? a.label} onClick={a.onClick}
      leftIcon={a.icon} style={{ flexShrink: 0, whiteSpace: 'nowrap' }}
    >
      {a.label}
    </Button>
  );
  const actionIcon = (a: ToolbarAction) => (
    <ToolbarIconButton
      isMobile={isMobile} onClick={a.onClick} disabled={a.disabled}
      title={a.title ?? a.label} color={a.primary && !a.disabled ? C.accent : undefined}
    >
      {a.loading ? <InlineSpinner /> : a.icon}
    </ToolbarIconButton>
  );
  // Слот главного действия режима («Править»/«Сохранить»/…) — на десктопе живёт в правом
  // якоре, на мобиле в конце строки. На узких ступенях кнопка ужимается в иконку.
  const actionSlot = (mainAction || cancelAction) ? (
    actionAsIcon
      ? <>{cancelAction && actionIcon(cancelAction)}{mainAction && actionIcon(mainAction)}</>
      : <>{cancelAction && actionButton(cancelAction)}{mainAction && actionButton(mainAction)}</>
  ) : null;

  // --- Вторичные действия: одинаковые кнопки, лишние уезжают в «···» справа налево ---
  const secondary: { key: string; node: ReactNode; item: OverflowItem }[] = [];
  if (!loading) {
    // Оглавление — первым: при чтении документа к нему обращаются чаще прочих
    // вторичных действий, а в «···» уезжают последние в этом списке
    if (tocToggleVisible) {
      const tocTitle = tocPanelOpen ? 'Скрыть оглавление' : 'Оглавление документа';
      secondary.push({
        key: 'toc',
        node: (
          <ToolbarIconButton
            isMobile={isMobile} onClick={toggleTocPanel} title={tocTitle}
            color={tocPanelOpen ? C.accent : undefined}
          >
            <TableOfContents size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
          </ToolbarIconButton>
        ),
        item: {
          key: 'toc', icon: <TableOfContents size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />,
          label: tocTitle, onClick: toggleTocPanel,
        },
      });
    }
    if (dossiersToggleVisible) {
      const dossiersTitle = dossiersPanelOpen ? 'Скрыть историю решений' : 'Почему менялся этот файл';
      secondary.push({
        key: 'dossiers',
        node: (
          <ToolbarIconButton
            isMobile={isMobile} onClick={toggleDossiersPanel} title={dossiersTitle}
            color={dossiersPanelOpen ? C.accent : undefined}
          >
            <Lightbulb size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
          </ToolbarIconButton>
        ),
        item: {
          key: 'dossiers', icon: <Lightbulb size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />,
          label: dossiersTitle, onClick: toggleDossiersPanel,
        },
      });
    }
    // «В контекст чата» — после истории решений, перед копированием (эскиз B2 §3.3).
    // Пара node+item обязательна: на узкой ступени кнопка уезжает в «···», и без
    // item действие исчезло бы с экрана вовсе
    if (chatContext.available) {
      secondary.push({
        key: 'chat-context',
        node: (
          <ToolbarIconButton
            isMobile={isMobile} onClick={addToChatContext} title={chatContext.title}
            color={chatContext.inContext ? C.accent : undefined}
          >
            <SquareStack size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
          </ToolbarIconButton>
        ),
        item: {
          key: 'chat-context', icon: <SquareStack size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />,
          label: chatContext.title, onClick: addToChatContext,
        },
      });
    }
    if (!loadError && tab === 'file' && isCopyableText && !isDrawio && !(isHtml && htmlTab === 'preview')) {
      const copyTitle = copied ? 'Скопировано'
        : isMarkdown ? 'Скопировать Markdown (Shift — с форматированием)' : 'Скопировать содержимое';
      // eslint-disable-next-line react-hooks/refs -- secondary — локальный массив рендера; taint от обработчиков, читающих refs только в событиях
      secondary.push({
        key: 'copy',
        node: (
          <ToolbarIconButton isMobile={isMobile} onClick={handleCopyContent} title={copyTitle} color={copied ? C.success : undefined}>
            {copied
              ? <Check size={ICON_SIZE.sm} strokeWidth={2.5} />
              : <Copy size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />}
          </ToolbarIconButton>
        ),
        item: {
          key: 'copy', icon: <Copy size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />,
          label: 'Скопировать содержимое', onClick: () => { void copyContent(false); },
        },
      });
    }
    if (!loadError && online && !editing && !fileContent?.isBinary && diff && canRevert) {
      secondary.push({
        key: 'revert',
        node: (
          <ToolbarIconButton isMobile={isMobile} onClick={handleRevert} title="Откатить изменения">
            <RotateCcw size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
          </ToolbarIconButton>
        ),
        item: {
          key: 'revert', icon: <RotateCcw size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />,
          label: 'Откатить изменения', onClick: () => { void handleRevert(); },
        },
      });
    }
    if (!loadError && online && !editing && !isHostMode && !personalFiles) {
      const cloud = <CloudGlyph filled={syncState === 'direct'} />;
      if (pending) {
        secondary.push(syncState === 'direct'
          ? {
              key: 'sync',
              node: (
                <ToolbarIconButton isMobile={isMobile} onClick={handleToggleSync} title="Отменить синхронизацию">
                  <InlineSpinner />
                </ToolbarIconButton>
              ),
              item: { key: 'sync', icon: cloud, label: 'Отменить синхронизацию', onClick: handleToggleSync },
            }
          : {
              key: 'sync',
              node: (
                <span title="Загружается…" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: iconBox, height: iconBox, flexShrink: 0 }}>
                  <InlineSpinner />
                </span>
              ),
              item: { key: 'sync', icon: cloud, label: 'Загружается…', disabled: true },
            });
      } else if (syncState === 'inherited') {
        secondary.push({
          key: 'sync',
          node: (
            <span title="Синхронизируется через папку/проект" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: iconBox, height: iconBox, flexShrink: 0, color: C.accentMuted }}>
              <CloudGlyph filled />
            </span>
          ),
          item: { key: 'sync', icon: <CloudGlyph filled />, label: 'Синхронизируется через папку', disabled: true },
        });
      } else {
        const syncTitle = syncState === 'direct' ? 'Отключить синхронизацию' : 'Синхронизировать для офлайна';
        secondary.push({
          key: 'sync',
          node: (
            <ToolbarIconButton isMobile={isMobile} onClick={handleToggleSync} title={syncTitle} color={syncState === 'direct' ? C.accent : undefined}>
              {cloud}
            </ToolbarIconButton>
          ),
          item: { key: 'sync', icon: cloud, label: syncTitle, onClick: handleToggleSync },
        });
      }
    }
    if (!editing && fileContent && (canStreamDownload || fileContent.base64 || isMidiViewing || (personalFiles && !loadError))) {
      const download = canStreamDownload
        ? streamDownload
        : isMidiViewing ? downloadMidi : handleDownload;
      secondary.push({
        key: 'download',
        node: (
          <ToolbarIconButton isMobile={isMobile} onClick={download} title="Скачать">
            <Download size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
          </ToolbarIconButton>
        ),
        item: { key: 'download', icon: <Download size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />, label: 'Скачать', onClick: download },
      });
    }
    if (online && !editing && !isHostMode && canDelete) {
      secondary.push({
        key: 'delete',
        node: (
          <ToolbarIconButton isMobile={isMobile} onClick={() => setDeleteConfirm(true)} title="Удалить">
            <Trash2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
          </ToolbarIconButton>
        ),
        item: { key: 'delete', icon: <Trash2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />, label: 'Удалить', danger: true, onClick: () => setDeleteConfirm(true) },
      });
    }
  }

  // Главное действие и «Отмена» — неприкосновенный слот (часть 1, п.4): всегда видны
  // целиком на любой ширине, меняют только форму (текст → иконка). В overflow не уезжают —
  // сворачиваются только вторичные действия (Copy/Revert/Sync/Download/Delete).
  const collapsible = secondary;

  // Видимость хвоста — ДО бюджета useToolbarOverflow: от неё зависит, сколько зазоров
  // съедают несжимаемые дети (baseGaps). Бейджи и кнопка вкладок появляются ПОСЛЕ
  // загрузки файла и git-статуса, поэтому их ширина обязана попадать в бюджет, а не
  // оставаться нулевой (дефект 98c35769: чип «Вкладка: Файл» не учитывался вовсе).
  const commentsChipVisible = showChips && !!commentCounts && commentCounts.total > 0 && !editing && tab === 'file';
  const diffChipVisible = showChips && !!diffStats && tab === 'diff';
  // Метка дерева: файл не из корня (fromRoot=false, branch непуст) — виден всегда, и из
  // анкера тоже: иначе просмотрщик без кнопок правки остаётся без объяснения. Своё дерево
  // чата (isAnchor !== false) и чужое (isAnchor=false) различаются только текстом подсказки.
  // branch в ответе (FS-F1b): у состояния reason (файла нет ни в одном дереве) имени ветки
  // нет — чип без имени нечего показывать, пустое состояние выше уже объясняет
  const treeChipVisible = showChips && !loading && !loadError && !fromRoot && fileContent?.branch != null;
  // Мобила: кнопка вкладок — отдельный СВОРАЧИВАЕМЫЙ ребёнок полосы (при нехватке места
  // уезжает в «···» вместе со своими пунктами). На десктопе она живёт в блоке бейджей.
  const mobileTabChip = isMobile && tabControlVisible;
  const badgesChipsVisible = commentsChipVisible || diffChipVisible || treeChipVisible;
  const badgesVisible = badgesChipsVisible || (!isMobile && tabControlVisible);

  const stripRef = useRef<HTMLDivElement>(null);
  const fixedLeftRef = useRef<HTMLDivElement>(null);
  const badgesRef = useRef<HTMLDivElement>(null);
  const rightRef = useRef<HTMLDivElement>(null);
  // Мобильный хвост шапки (лупа + «Скопировать путь» + главное действие) — один
  // несжимаемый блок. Его ширину бюджет useToolbarOverflow ОБЯЗАН знать: без неё хук
  // считал влезшими кнопки, а хвост уезжал за правый край (дефект 98c35769: на 360
  // «···» вставала на 374.7, поиск и «копировать путь» — дальше). Меряем ref'ом и
  // отдаём как rightWidth — тем же путём, каким на десктопе меряется правая группа.
  // От числа показанных кнопок ширина хвоста не зависит — пересчёт сходится.
  const trailingRef = useRef<HTMLDivElement>(null);
  // Тулбар FileViewer меряет ширины блоков через ResizeObserver: имя файла
  // (fixedLeftRef) и бейджи (badgesRef) зависят от контента, и номиналами их не
  // описать. Этап 1 composer-strip-priority перевёл useToolbarOverflow на номиналы
  // (композер — фиксированные блоки), здесь оставил замер как было: петли тут нет,
  // все блоки flexShrink:0, и замер не «сжимает» ничего с самого себя.
  const [blockWidths, setBlockWidths] = useState({ left: 0, badges: 0, right: 0, trailing: 0 });
  // Зависимость от badgesVisible: блок бейджей/вкладок монтируется ПОЗЖЕ (после загрузки
  // файла и git-статуса). С пустыми deps эффект один раз отрабатывал на монтировании,
  // когда ref бейджей ещё null, ResizeObserver к нему не подписывался — и ширина чипа
  // «Вкладка: Файл» навсегда оставалась 0 (дефект 98c35769 на tracked-файле).
  useEffect(() => {
    const read = () => setBlockWidths({
      left: fixedLeftRef.current?.offsetWidth ?? 0,
      badges: badgesRef.current?.offsetWidth ?? 0,
      right: rightRef.current?.offsetWidth ?? 0,
      trailing: trailingRef.current?.offsetWidth ?? 0,
    });
    read();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(read);
    if (fixedLeftRef.current) ro.observe(fixedLeftRef.current);
    if (badgesRef.current) ro.observe(badgesRef.current);
    if (rightRef.current) ro.observe(rightRef.current);
    if (trailingRef.current) ro.observe(trailingRef.current);
    return () => ro.disconnect();
  }, [badgesVisible]);
  // На мобиле кнопка вкладок — ещё один сворачиваемый ребёнок (индекс 0): хук прячет
  // его ПОСЛЕДНИМ (с конца списка), но при нуле видимых вкладка уходит в «···» пунктами.
  const tabExtra = mobileTabChip ? 1 : 0;
  const visibleCount = useToolbarOverflow({
    stripRef,
    leftBlock: blockWidths.left,
    badgesWidth: blockWidths.badges,
    // На мобиле правого якоря нет (rightRef пуст) — его роль играет хвост шапки.
    rightWidth: isMobile ? blockWidths.trailing : blockWidths.right,
    count: collapsible.length + tabExtra,
    enabled: true,
    itemWidth: iconBox,
    gap: rowGap,
    menuWidth: iconBox,
    reserve: nameReserve,
    // Зазоры несворачиваемых детей: слева↔имя, блок бейджей (если нарисован), хвост.
    baseGaps: 1 + (badgesVisible ? 1 : 0) + 1,
  });
  // Сколько вторичных действий видно: вкладка занимает первый индекс из visibleCount.
  const visibleSecondary = Math.max(0, visibleCount - tabExtra);
  // Кнопка вкладок видна, пока бюджет оставил хотя бы её; иначе её пункты — в «···».
  const tabChipVisible = tabExtra > 0 && visibleCount >= 1;
  // «···»: свёрнутый ☰, вкладки (если кнопка не влезла) и всё, что не влезло из
  // вторичных действий. Пустое меню не рисуем — это дефект, а не состояние.
  const menuItems: OverflowItem[] = [
    ...(onOpenSidebar && !isMobile && iconTier
      ? [{ key: 'sidebar', icon: <Menu size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />, label: 'Открыть панель', onClick: onOpenSidebar }]
      : []),
    ...(mobileTabChip && !tabChipVisible
      ? mobileTabOptions.map(o => ({
          key: `tab-${o.value}`, icon: o.icon, label: o.label,
          active: o.value === tabValue, onClick: () => selectTab(o.value),
        }))
      : []),
    ...collapsible.slice(visibleSecondary).map(c => c.item),
  ];

  // Вкладка текущего файла в «···»-стиле: на самой узкой ступени трек не помещается
  const [tabMenu, setTabMenu] = useState<DOMRect | null>(null);

  // Колонка документа: свойства сверху, панель комментариев под ними (приезжает порталом
  // в sideEl). Живёт, пока есть хоть один блок — пустая рамка сбоку документу ни к чему.
  // Раскладка ОДНА на оба случая (со свойствами и с комментариями): вторая колонка флекса
  // жала бы текст в остаток ширины на всю длину документа, оставляя справа под низкой
  // панелью пустую полосу до конца
  const hasComments = (commentCounts?.total ?? 0) > 0;
  const docSide = (docProps.type || hasComments) ? (
    <aside style={stackSide ? {
      // Под текстом: отступы минимальные, чтобы свёрнутые секции остались двумя
      // строками, а не полосой пустоты
      width: '100%', marginTop: 12,
      borderTop: `1px solid ${C.border}`, paddingTop: 4,
    } : {
      // Накладка: карточка плывёт справа, текст её обтекает и ниже идёт во всю ширину
      // под неё — поэтому фон непрозрачный, а рамка с тенью читаются как наложенная
      // карточка, а не как часть документа. Компактная ступень (сплит с чатом): 224px
      // вместо 290 — секции свёрнуты в заголовки, этой ширины хватает, а документу
      // остаётся больше
      float: 'right', width: sideCompact ? 224 : 290, marginLeft: 18, marginBottom: 12,
      // Липкость — ТОЛЬКО у низкой карточки свойств. С комментариями карточка вырастает
      // почти во весь экран, и липкая она тащилась бы вниз накладкой на текст: правая
      // треть строк уходила бы в слепую зону, где нельзя ни прочитать, ни выделить —
      // то есть сам жест «выделил кусок → оставил комментарий» переставал бы работать.
      // Возврат к панели остаётся по клику на маркер. Так же ведёт себя сайдбар связей
      // в NoteView. zIndex держит карточку над прокомментированными блоками: маркеры
      // ставят им position: relative, и без него абзацы лезли бы поверх неё
      ...(hasComments ? null : { position: 'sticky' as const, top: SP.xs }),
      zIndex: 1,
      maxHeight: 'calc(100vh - 150px)', overflowY: 'auto',
      background: C.bgWhite, border: `1px solid ${C.border}`, borderRadius: R.xl,
      padding: '10px 12px', boxShadow: SHADOW.card,
    }}>
      <DocPropsPanel state={docProps} />
      {/* Контейнер портала нужен только в режиме колонки: без комментариев панели нет */}
      {hasComments && <div ref={setSideEl} />}
    </aside>
  ) : null;

  // Заметка vault — полноценный NoteView (теги, ✨-связи, перенос, правка через
  // notes-API с переименованием): тот же функционал, что в разделе «Заметки».
  // Fallback на обычный рендер ниже — пока заметка не зарезолвилась (или файл не .md).
  if (isNotesFile && isMarkdown && noteView && (noteIdOverride || noteDetail)) {
    const noteId = noteIdOverride ?? noteDetail!.id;
    return (
      <div style={{ display: 'flex', flexDirection: 'column', height: '100%', background: C.bgCard }}>
        {noteView.render?.({
          noteId,
          existingTitles: noteTitles,
          onWikilink: openWikilinkInPlace,
          onSelectNote: id => setNoteIdOverride(id),
          onDeleted: onClose,
          isMobile,
          onBack: isMobile ? onClose : undefined,
          onOpenFileRef: onOpenFile,
          extraToolbar: (
            <>
              {/* Тумблер режима: иконка ЦЕЛЕВОГО состояния — из полноэкранного
                  режима заметки должен быть обратный путь в сплит */}
              {!isMobile && onToggleFullscreen && (
                <ToolbarIconButton
                  isMobile={isMobile}
                  onClick={onToggleFullscreen}
                  title={fullscreen ? 'Рядом с чатом (запомнится для всех файлов)' : 'На весь экран (запомнится для всех файлов)'}
                >
                  {fullscreen
                    ? <Columns2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                    : <Maximize2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />}
                </ToolbarIconButton>
              )}
              {!isMobile && (
                <ToolbarIconButton isMobile={isMobile} onClick={onClose} title="Закрыть">
                  <X size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                </ToolbarIconButton>
              )}
            </>
          ),
        })}
      </div>
    );
  }

  return (
    // Оболочка «просмотр в центре» — общая с FeaturePage (CenterViewShell): корень bgCard,
    // шапка Toolbar (close слева + имя mono 700) и Esc. Шапка-«ступени»: [☰ + имя]
    // [бейджи · вкладки · главное действие] [вторичные иконки] [«···»] [якорь-выход].
    // Гибкое только имя; чем уже панель, тем больше контролов уезжает в «···».
    <CenterViewShell
      isMobile={isMobile}
      onClose={handleClose}
      rootRef={rootRef}
      stripRef={stripRef}
      fixedLeftRef={fixedLeftRef}
      gap={rowGap}
      closeLabel={backLabel ?? 'Файлы'}
      mobileTitle={backLabel ?? 'К списку файлов'}
      closeTitle="Закрыть"
      name={
        // Имя файла — единственный гибкий элемент. Основа — flex-item (flex:1 1 auto, minWidth:0,
        // ellipsis — сжимается «…»), расширение — отдельный flex-item (flexShrink:0 — всегда видно,
        // не уходит под многоточие; Глеб m1 = Майя m4). title — полный путь.
        // Мобила (П4, screens-project.md «fileview»): имя и путь двумя строками в шапке 56.
        // Хвост R-P4 п.7 — проверено, принято как факт, правка не нужна: две строки
        // (имя FS.base 13 + путь 10.5 ≈ 30px) помещаются в minHeight 56 тулбара минус
        // паддинги 2×SP.sm (Toolbar.tsx:43-44); мобильный контейнер имени — column flex
        // (см. ниже), alignItems:'baseline' к его строкам отношения не имеет;
        // у строки пути собственный ellipsis, путь не уезжает.
        isMobile ? (
          <span style={{ display: 'flex', flexDirection: 'column', flex: '1 1 auto', minWidth: 0 }}>
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{nameBase}{nameExt}</span>
            <span style={{ fontSize: 10.5, fontWeight: 400, color: C.textMuted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {filePath.includes('/') ? filePath.slice(0, filePath.lastIndexOf('/')) : 'корень проекта'}
            </span>
          </span>
        ) : (
          <>
            <span style={{ flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{nameBase}</span>
            {nameExt && <span style={{ flexShrink: 0 }}>{nameExt}</span>}
          </>
        )
      }
      nameTitle={filePath}
      nameTestId="file-name"
      // Мобила (К5/Р-3): имя и путь — обязательная часть шапки (экран чтения), а трейлинг
      // (чипы, вкладки, контролы) несжимаем. Резерв 96 держит имя видимым с многоточием
      // при 360 (аудит 87845a16: ширина имени была 0); прежние 72 резали длинное имя
      // до «очень-дл…». Диапазон макета «Просмотр файла» — 90–110 px.
      nameMinWidth={isMobile ? MOBILE_NAME_MIN_WIDTH : undefined}
      leftExtra={
        // ☰ + back/forward (в fixedLeftRef, после close): useToolbarOverflow учитывает их.
        <>
          {onOpenSidebar && !iconTier && (
            <ToolbarIconButton onClick={onOpenSidebar} title="Открыть панель" isMobile={isMobile}>
              <Menu size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
            </ToolbarIconButton>
          )}
          {/* Back/Forward: видимы, пока есть хотя бы одно направление; неактивная — disabled */}
          {(canFileBack || canFileForward) && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
              <ToolbarIconButton isMobile={isMobile} onClick={onFileBack} disabled={!canFileBack} title="Назад по истории файлов">
                <ChevronLeft size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
              </ToolbarIconButton>
              <ToolbarIconButton isMobile={isMobile} onClick={onFileForward} disabled={!canFileForward} title="Вперёд по истории файлов">
                <ChevronRight size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
              </ToolbarIconButton>
            </div>
          )}
        </>
      }
      // К5: на мобиле тип файла не отдельной плиткой — расширение уже в имени; плитка
      // съедала место у имени при 360 (аудит 87845a16).
      leading={isMobile ? null : <FileTypeTile name={fileName} />}
      trailing={
        <>
        {/* Бейджи + вкладки — несжимаемый блок */}
        {badgesVisible && (
        <div ref={badgesRef} style={{ display: 'flex', alignItems: 'center', gap: rowGap, flexShrink: 0 }}>
        {/* Файл открыт не из заявленного дерева, а из worktree чата: метка ветки в шапке.
            Обёртка — только flex-держатель (flexShrink:0), сам чип из ui-кита */}
        {treeChipVisible && (
          <span data-testid="file-tree-chip" style={{ display: 'flex', flexShrink: 0 }}>
            <Chip
              dense
              // К5: на мобиле чип ужат (было 120) — иначе вместе с вкладками он оставлял
              // имени 0 px; полная ветка — в title чипа.
              maxW={isMobile ? 96 : 220}
              title={fileContent!.isAnchor === false
                ? `Файл взят не из основного дерева, а из worktree ${fileContent!.branch}. Правка и дифф доступны для файла из основного дерева`
                : `Файл открыт из дерева вашего чата (${fileContent!.branch}), только чтение. Правка и дифф доступны для файла из основного дерева`}
            >
              из дерева {fileContent!.branch}
            </Chip>
          </span>
        )}
        {/* Комментарии к документу (флаг doc-annotations): счётчик в тулбаре */}
        {commentsChipVisible && commentCounts && (
          <span
            title={`Комментариев: ${commentCounts.total}, открытых: ${commentCounts.open}`}
            style={{
              display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0,
              fontSize: 11.5, fontWeight: 600, borderRadius: 11, padding: '1px 8px',
              color: commentCounts.open > 0 ? C.warningText : C.successText,
              background: commentCounts.open > 0 ? C.warningBg : C.successBg,
            }}>
            {commentCounts.open > 0
              ? <MessageCircle size={11} strokeWidth={2.5} />
              : <Check size={11} strokeWidth={2.5} />}
            {commentCounts.total}{commentCounts.open > 0 && !isMobile ? ` · ${commentCounts.open} откр.` : ''}
          </span>
        )}

        {/* Статистика diff — рядом со своей вкладкой, а не постоянным блоком в строке */}
        {diffChipVisible && diffStats && (
          <span style={{ display: 'flex', gap: SP.xs, flexShrink: 0 }}>
            <span style={{ fontSize: FS.sm, fontFamily: FONT.mono, color: C.success, fontWeight: 600 }}>+{diffStats.added}</span>
            <span style={{ fontSize: FS.sm, fontFamily: FONT.mono, color: C.danger, fontWeight: 600 }}>-{diffStats.removed}</span>
          </span>
        )}

        {/* Вкладки: Просмотр · Код (HTML) · Diff · История · Кто менял. Скрыты для Office-файлов
            и на время загрузки. comfort — с подписями, cozy/narrow — только иконки, tight и мобила —
            кнопка текущей вкладки + меню (К5: на 360 трек вкладок вместе с чипами съедал имя файла
            целиком). Р-4 (макет «Просмотр файла»): в мобильном меню базовой вкладки нет («Файл»/
            «Просмотр» — сам просмотр, а не переключение на данные); кнопка появляется, только
            когда есть не-базовые (Diff, История, Кто менял). */}
        {!isMobile && tabControlVisible && (
          tier === 'tight' ? (
            <>
              <ToolbarIconButton
                isMobile={isMobile}
                active={!!tabMenu}
                title={`Вкладка: ${activeTabOption.label}`}
                onClick={e => setTabMenu(e.currentTarget.getBoundingClientRect())}
              >
                {activeTabOption.icon}
              </ToolbarIconButton>
              {tabMenu && (
                <UiMenu anchor={tabMenu} minWidth={210} maxHeight={240} onClose={() => setTabMenu(null)}>
                  {tabOptions.map(o => (
                    <MenuItem
                      key={o.value}
                      icon={o.icon}
                      onClick={() => { selectTab(o.value); setTabMenu(null); }}
                      label={
                        <span style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flex: 1, gap: SP.sm }}>
                          {o.label}
                          {o.value === tabValue && <Check size={ICON_SIZE.xs} strokeWidth={2.4} style={{ color: C.accent, flexShrink: 0 }} />}
                        </span>
                      }
                    />
                  ))}
                </UiMenu>
              )}
            </>
          ) : (
            <PillSwitch<TabKey>
              value={tabValue}
              options={tabOptions}
              onChange={selectTab}
              isMobile={isMobile}
              compact={isMobile}
              iconsOnly={!isMobile && tier !== 'comfort'}
            />
          )
        )}
        </div>
        )}

        {/* Мобила: кнопка вкладок — отдельный сворачиваемый ребёнок полосы. Пока бюджет
            оставил место — видна кнопкой с меню; не влезла — её пункты легли в «···»
            (tabChipVisible). Так чип «Вкладка: …» участвует в бюджете, а не съедает
            место молча (дефект 98c35769). */}
        {tabChipVisible && (
          <span style={{ display: 'flex', flexShrink: 0 }}>
            <ToolbarIconButton
              isMobile={isMobile}
              active={!!tabMenu}
              title={`Вкладка: ${activeTabOption.label}`}
              onClick={e => setTabMenu(e.currentTarget.getBoundingClientRect())}
            >
              {activeTabOption.icon}
            </ToolbarIconButton>
            {tabMenu && (
              <UiMenu anchor={tabMenu} minWidth={210} maxHeight={240} onClose={() => setTabMenu(null)}>
                {mobileTabOptions.map(o => (
                  <MenuItem
                    key={o.value}
                    icon={o.icon}
                    onClick={() => { selectTab(o.value); setTabMenu(null); }}
                    label={
                      <span style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flex: 1, gap: SP.sm }}>
                        {o.label}
                        {o.value === tabValue && <Check size={ICON_SIZE.xs} strokeWidth={2.4} style={{ color: C.accent, flexShrink: 0 }} />}
                      </span>
                    }
                  />
                ))}
              </UiMenu>
            )}
          </span>
        )}

        {/* Вторичные действия: полоса одинаковых кнопок; что не влезло — в «···» */}
        {collapsible.slice(0, visibleSecondary).map(c => (
          <span key={c.key} style={{ display: 'flex', flexShrink: 0 }}>{c.node}</span>
        ))}
        {menuItems.length > 0 && (
          <ToolbarOverflowMenu isMobile={isMobile} items={menuItems} title="Ещё" />
        )}

        {/* Р-4 (макет «Просмотр файла»): поиск по файлу — иконкой в шапке; тап открывает
            поле под шапкой (findOpen). Гейт той же mobilePlainCode, что у прежней постоянной
            строки: поиск живёт только в мобильном просмотре кода. Лупа раньше «скопировать
            путь» — порядок как в макете шапки. */}
        {/* Мобильный хвост шапки: лупа, «Скопировать путь» и главное действие — ОДИН
            несжимаемый блок с ref. Его ширину читает бюджет useToolbarOverflow через
            rightWidth (дефект 98c35769: отдельные flex-дети в бюджет не входили, и
            хвост уезжал за правый край на 360/390). Внутренний gap = gap строки,
            чтобы шаг кнопок совпадал с полосой вторичных действий. */}
        {isMobile && (
          <div ref={trailingRef} style={{ display: 'flex', alignItems: 'center', gap: rowGap, flexShrink: 0 }}>
            {/* Р-4 (макет «Просмотр файла»): поиск по файлу — иконкой в шапке; тап открывает
                поле под шапкой (findOpen). Гейт той же mobilePlainCode, что у прежней постоянной
                строки: поиск живёт только в мобильном просмотре кода. Лупа раньше «скопировать
                путь» — порядок как в макете шапки. */}
            {mobilePlainCode && (
              <ToolbarIconButton
                isMobile
                active={findOpen}
                onClick={() => setFindOpen(v => !v)}
                title="Поиск по файлу"
              >
                <Search size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
              </ToolbarIconButton>
            )}
            {/* «Скопировать путь» (П4): на мобиле — иконка в шапке рядом с главным действием */}
            <ToolbarIconButton isMobile onClick={() => void copyPath()} title="Скопировать путь">
              <Copy size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
            </ToolbarIconButton>
            {/* На мобиле правого якоря нет — главное действие ставим в конце строки */}
            {actionSlot}
          </div>
        )}

        {/* Правый якорь: режим просмотра (прячется при уходе курсора) + «Править» — контрастная
            кнопка, самая правая, видна всегда. Несжимаемая группа последним ребёнком строки. */}
        {!isMobile && (
          <div ref={rightRef} style={{ display: 'flex', gap: SP.xs, alignItems: 'center', flexShrink: 0 }}>
            {/* Режим просмотра: сплит с чатом / на весь экран. Ступени: подписи →
                только иконки → тумблер-иконка. */}
            {onToggleFullscreen && (
              <span style={{ display: 'flex', alignItems: 'center' }}>
                {tier === 'tight' ? (
                  <ToolbarIconButton
                    isMobile={isMobile}
                    onClick={handleToggleMode}
                    title={fullscreen ? 'Рядом с чатом (запомнится для всех файлов)' : 'На весь экран (запомнится для всех файлов)'}
                  >
                    {fullscreen
                      ? <Columns2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                      : <Maximize2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />}
                  </ToolbarIconButton>
                ) : (
                  <PillSwitch
                    value={fullscreen ? 'full' : 'split'}
                    iconsOnly={tier !== 'comfort'}
                    options={[
                      { value: 'split' as const, label: 'Сплит', title: 'Сплит с чатом', icon: <Columns2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} /> },
                      { value: 'full' as const, label: 'Полный', title: 'На весь экран', icon: <Maximize2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} /> },
                    ]}
                    onChange={(v) => {
                      // handleToggleMode — toggle без аргумента, поэтому клик по уже активному
                      // сегменту (напр. «Сплит», когда уже сплит) должен быть no-op, иначе toggle
                      // уведёт в противоположный режим
                      if (v === 'full' && !fullscreen) handleToggleMode();
                      if (v === 'split' && fullscreen) handleToggleMode();
                    }}
                  />
                )}
              </span>
            )}
            {/* Главное действие («Править») — контрастная, самая правая, видна всегда */}
            {actionSlot}
          </div>
        )}
        </>
      }
    >

      {/* Баннер ошибки мутации (офлайн/сбой) */}
      {actionError && (
        <div style={{
          display: 'flex', alignItems: 'center', gap: 8,
          padding: '8px 16px', background: C.dangerBg,
          borderBottom: `1px solid ${C.dangerBorder}`,
          fontSize: 13, color: C.danger,
        }}>
          <span style={{ flexShrink: 0, color: C.danger, display: 'flex' }}><AlertTriangle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} /></span>
          <span style={{ flex: 1 }}>{actionError}</span>
          <button
            onClick={() => setActionError(null)}
            style={{ background: 'none', border: 'none', cursor: 'pointer', color: C.danger, padding: 0, flexShrink: 0, display: 'flex' }}
          ><X size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} /></button>
        </div>
      )}

      {/* Заметки, привязанные к файлу (frontmatter file:) — переход к заметке в
          центре (notes/**.md рендерится NoteView). Полоса под тулбаром: работает
          для любого типа файла, не только markdown. */}
      {linkedNotes.length > 0 && (
        <div style={{
          display: 'flex', alignItems: 'center', gap: SP.sm, flexWrap: 'wrap',
          padding: `${SP.xs}px 16px`, borderBottom: `1px solid ${C.borderLight}`,
          fontSize: FS.sm, fontFamily: FONT.sans, color: C.textMuted,
        }}>
          <span style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
            <StickyNote size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} style={{ color: C.info }} />
            Заметки:
          </span>
          {linkedNotes.map(n => (
            <button key={n.id}
              onClick={onOpenFile ? () => onOpenFile(`notes/${n.path}`) : undefined}
              disabled={!onOpenFile}
              title={n.title}
              style={{
                background: 'none', border: `1px solid ${C.border}`, borderRadius: 11,
                padding: '1px 9px', fontSize: FS.sm, fontFamily: FONT.sans, color: C.textSecondary,
                cursor: onOpenFile ? 'pointer' : 'default', maxWidth: 220,
                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
              }}>
              {n.title}
            </button>
          ))}
        </div>
      )}

      {/* FS-F1g: файл из дерева задачи — только просмотр; плашка под шапкой, над содержимым */}
      {taskId && (
        <Notice tone="info" icon={GitBranch} data-testid="file-task-notice" style={{ margin: `${SP.sm}px ${SP.md}px 0`, flexShrink: 0 }}>
          {branch ? `Из ветки ${branch} · только просмотр` : 'Из ветки задачи · только просмотр'}
        </Notice>
      )}

      {/* П4 (screens-project.md «fileview»): строка правок 48 ведёт в дифф и поиск
          по файлу — полосой под шапкой, над содержимым */}
      {isMobile && diff && diffStats && tab !== 'diff' && !editing && (
        <button
          onClick={() => selectTab('diff')}
          style={{
            display: 'flex', alignItems: 'center', gap: 8, width: '100%', minHeight: 48,
            padding: '0 12px', background: C.bgSelected, border: 'none',
            borderBottom: `1px solid ${C.border}`, cursor: 'pointer', textAlign: 'left',
            fontFamily: FONT.sans, fontSize: FS.sm, color: C.textPrimary, flexShrink: 0,
          }}
        >
          <FileDiff size={16} strokeWidth={ICON_STROKE} style={{ color: C.accent, flexShrink: 0 }} />
          <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            Есть незакоммиченные правки
          </span>
          <span style={{ fontFamily: FONT.mono, fontSize: 11.5, color: C.success }}>+{diffStats.added}</span>
          <span style={{ fontFamily: FONT.mono, fontSize: 11.5, color: C.danger }}>−{diffStats.removed}</span>
          <ChevronRight size={14} strokeWidth={ICON_STROKE} style={{ color: C.textMuted, flexShrink: 0 }} />
        </button>
      )}
      {mobilePlainCode && findOpen && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 12px', borderBottom: `1px solid ${C.border}`, flexShrink: 0 }}>
          <Search size={14} strokeWidth={ICON_STROKE} style={{ color: C.textMuted, flexShrink: 0 }} />
          {/* Хвост R-P4 п.1 — принято как факт: цель 44, а не 40. Мобильный TextField
              держит minHeight 44 (Field.tsx MOBILE_FIELD ← FIELD.heightMobile); прежнее
              height:40 здесь было мертвым (min-height побеждает height) — убрано, цель
              макета обеспечивает поле каркаса. isMobile передаётся явно (R-P4х m2):
              мобильный вид поля привязан к флагу панели, а не к совпадению порогов
              ширины окна (useIsMobile внутри TextField). */}
          <TextField
            type="search"
            value={fileFind}
            onChange={v => setFileFind(v)}
            placeholder="Поиск по файлу"
            isMobile={isMobile}
            style={{ flex: 1, minWidth: 0, fontSize: FS.sm }}
          />
          {fileFind.trim() && (
            <span style={{ fontFamily: FONT.mono, fontSize: 11, color: findCount ? C.accent : C.textMuted, flexShrink: 0 }}>
              {findCount ? `${findCount}` : 'нет'}
            </span>
          )}
        </div>
      )}

      {/* Содержимое. Для .md (просмотр и редактирование) — белый «лист» вместо
          карточного фона; в тёмной теме bgWhite = карточный тон, глаз не режет. */}
      <div ref={contentAreaRef} style={{ flex: 1, overflow: (isOfficeFile || isCodeEditing || isPdfViewing || isHtmlPreviewing || isDrawioViewing || isExcalidrawViewing || isMidiViewing) ? 'hidden' : 'auto', padding: (isOfficeFile || isCodeEditing || isPdfViewing || isHtmlPreviewing || isDrawioViewing || isExcalidrawViewing || isMidiViewing) ? 0 : 16, display: 'flex', flexDirection: 'column', background: (isMarkdown && tab === 'file') ? C.bgWhite : undefined }}>
        {loading && (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', flex: 1, gap: 14 }}>
            <div style={{ width: 36, height: 36, borderRadius: '50%', border: `3px solid ${C.border}`, borderTopColor: C.accent, animation: 'spin 0.8s linear infinite' }} />
            <div style={{ fontSize: 13, color: C.textMuted }}>Загружаю файл…</div>
          </div>
        )}

        {!loading && loadError && loadForbidden && (
          <EmptyState
            icon={<File size={ICON_SIZE.xl} strokeWidth={ICON_STROKE} />}
            title="Файл вне досягаемости песочницы"
            subtitle={filePath}
          />
        )}

        {!loading && loadError && !loadForbidden && (
          <EmptyState
            icon={<File size={ICON_SIZE.xl} strokeWidth={ICON_STROKE} />}
            title={online ? 'Не удалось открыть файл' : 'Файл не синхронизирован'}
            subtitle={online
              ? `Не удалось загрузить ${fileName}`
              : 'Этот файл не сохранён для офлайна. Включите синхронизацию, когда будете онлайн.'}
          />
        )}

        {/* FS-F1b: чтение из дерева задачи, когда рабочего каталога уже нет (бэк FS-B2).
            404 с причиной доходит до фронта полем reason (features/files/api.ts) — это
            состояние файла, его показывают, а не ловят как ошибку загрузки. */}
        {!loading && !loadError && fileContent?.reason === 'branch_deleted' && (
          <EmptyState
            icon={<File size={ICON_SIZE.xl} strokeWidth={ICON_STROKE} />}
            title="Материал удалён вместе с веткой"
            subtitle={filePath}
          />
        )}

        {!loading && !loadError && fileContent?.reason === 'binary' && (
          <EmptyState
            icon={<File size={ICON_SIZE.xl} strokeWidth={ICON_STROKE} />}
            title="Файл из ветки можно открыть только как текст"
            subtitle={filePath}
          />
        )}

        {!loading && !loadError && tab === 'file' && !fileContent?.reason && (
          <>
            {fileContent?.isImage && fileContent.base64 && (
              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10, padding: 16 }}>
                <img
                  src={`data:${fileContent.mimeType};base64,${fileContent.base64}`}
                  onLoad={e => setImgDims({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
                  style={{ maxWidth: '100%', borderRadius: 8, boxShadow: SHADOW.card }}
                  alt={fileName}
                />
                {/* Метаданные изображения: тип · размеры · вес */}
                <div style={{ fontSize: 12, color: C.textMuted, fontFamily: FONT.mono, display: 'flex', gap: 7, flexWrap: 'wrap', justifyContent: 'center' }}>
                  <span>{(fileContent.mimeType?.split('/')[1] ?? fileName.split('.').pop() ?? '').toUpperCase()}</span>
                  {imgDims && <><span style={{ opacity: 0.5 }}>·</span><span>{imgDims.w}×{imgDims.h}</span></>}
                  {fileSizeMb && <><span style={{ opacity: 0.5 }}>·</span><span>{fileSizeMb} МБ</span></>}
                </div>
                {/* Вход в редактор — вклад модуля image-editor: без флага и у нерастровых форматов кнопки нет */}
                {!isHostMode && online && fileViewerToolbar.map((c, i) => (
                  <Fragment key={c.name ?? i}>
                    {c.render?.({ projectId: project.id, projectName: project.name, filePath, onOpenFile })}
                  </Fragment>
                ))}
              </div>
            )}

            {/* Стрим — проектный эндпоинт (project.id + путь): для хост-файла вне
                проекта не сработает, показываем как обычный бинарник со скачиванием */}
            {fileContent?.isVideo && !isHostMode && (
              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10, padding: 16 }}>
                {media.error
                  ? <span style={{ fontSize: 13, color: C.textMuted }}>{media.error}</span>
                  : media.src && (
                    <video
                      key={media.src}
                      controls
                      style={{ maxWidth: '100%', borderRadius: 8, boxShadow: SHADOW.card }}
                      onPlay={media.handlers.onPlay}
                      onLoadedMetadata={media.handlers.onLoadedMetadata}
                    >
                      <source src={media.src} type={fileContent.mimeType} onError={media.handlers.onSourceError} />
                    </video>
                  )}
                <div style={{ fontSize: 12, color: C.textMuted, fontFamily: FONT.mono, display: 'flex', gap: 7, flexWrap: 'wrap', justifyContent: 'center' }}>
                  <span>{(fileContent.mimeType?.split('/')[1] ?? fileName.split('.').pop() ?? '').toUpperCase()}</span>
                  {fileSizeMb && <><span style={{ opacity: 0.5 }}>·</span><span>{fileSizeMb} МБ</span></>}
                </div>
              </div>
            )}

            {fileContent?.isAudio && !isHostMode && media.error && (
              <div style={{ display: 'flex', justifyContent: 'center', padding: 20, fontSize: 13, color: C.textMuted }}>{media.error}</div>
            )}
            {fileContent?.isAudio && !isHostMode && !media.error && media.src && (
              isMobile
                ? (
                  <div style={{ display: 'flex', justifyContent: 'center', padding: 20 }}>
                    <AudioFilePlayer
                      key={media.src}
                      src={media.src}
                      handlers={media.handlers}
                      mimeType={fileContent.mimeType}
                      fileName={fileName}
                      fileSizeMb={fileSizeMb}
                    />
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10, padding: 24 }}>
                    <div style={{
                      background: C.bgPanel, borderRadius: 14, border: `1px solid ${C.border}`,
                      padding: '18px 20px', display: 'flex', flexDirection: 'column', gap: 12,
                      width: '100%', maxWidth: 440, boxShadow: SHADOW.card,
                    }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                        <div style={{
                          width: 40, height: 40, borderRadius: 10, background: C.accent,
                          display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
                        }}>
                          <Music size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} color={C.onAccent} />
                        </div>
                        <span style={{ fontFamily: FONT.mono, fontSize: 13, fontWeight: 600, color: C.textHeading, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>
                          {fileName}
                        </span>
                      </div>
                      <div style={{ borderRadius: 8, overflow: 'hidden' }}>
                        <audio key={media.src} controls style={{ width: '100%', height: 40, outline: 'none', display: 'block' }}
                          onPlay={media.handlers.onPlay} onLoadedMetadata={media.handlers.onLoadedMetadata}>
                          <source src={media.src} type={fileContent.mimeType} onError={media.handlers.onSourceError} />
                        </audio>
                      </div>
                      <div style={{ fontSize: 11, color: C.textMuted, fontFamily: FONT.mono, display: 'flex', gap: 6 }}>
                        <span>{(fileContent.mimeType?.split('/')[1] ?? fileName.split('.').pop() ?? '').toUpperCase()}</span>
                        {fileSizeMb && <><span style={{ opacity: 0.4 }}>·</span><span>{fileSizeMb} МБ</span></>}
                      </div>
                    </div>
                  </div>
                )
            )}

            {/* PDF — клиентский рендеринг через pdf.js */}
            {fileContent?.isDocument && fileContent.docKind === 'pdf' && (
              fileContent.base64
                ? <DocumentViewer base64={fileContent.base64} />
                : <EmptyState
                    icon={<File size={ICON_SIZE.xl} strokeWidth={ICON_STROKE} />}
                    title="Документ слишком большой"
                    subtitle={`${fileName}${fileSizeMb ? ` — ${fileSizeMb} МБ` : ''}. Просмотр недоступен для файлов больше 25 МБ.`}
                  />
            )}

            {/* Office-файлы (docx/xlsx/pptx) — через OnlyOffice Document Server (проектный
                эндпоинт); для хост-файла вне проекта не сработает — только скачивание */}
            {fileContent?.isDocument && fileContent.docKind !== 'pdf' && !isHostMode && (
              <div style={{ position: 'relative', width: '100%', height: '100%' }}>
                <OfficeViewer
                  key={`${filePath}-${officeMode}-${officeCacheKey ?? ''}`}
                  projectId={project.id}
                  filePath={filePath}
                  mode={officeMode}
                  cacheKey={officeCacheKey}
                  onReady={() => setOfficeSwitching(false)}
                />
                {officeSwitching && (
                  <div style={{ position: 'absolute', inset: 0, background: C.bgMain, display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 10 }}>
                    <span style={{ width: 32, height: 32, borderRadius: '50%', border: `3px solid ${C.border}`, borderTopColor: C.accent, animation: 'spin 0.7s linear infinite' }} />
                  </div>
                )}
              </div>
            )}

            {isHostMode && fileContent && (fileContent.isVideo || fileContent.isAudio || (fileContent.isDocument && fileContent.docKind !== 'pdf')) && (
              <EmptyState
                icon={<File size={ICON_SIZE.xl} strokeWidth={ICON_STROKE} />}
                title="Просмотр недоступен вне проекта"
                subtitle={`${fileName}${fileSizeMb ? ` — ${fileSizeMb} МБ` : ''}`}
                action={
                  fileContent.base64 ? (
                    <button onClick={handleDownload} style={{ ...btnPrimary, padding: '8px 16px' }}>
                      Скачать
                    </button>
                  ) : undefined
                }
              />
            )}

            {isMidiViewing && (
              <Suspense fallback={
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', gap: 10, color: C.textMuted, fontSize: 13 }}>
                  <div style={{ width: 20, height: 20, borderRadius: '50%', border: `2.5px solid ${C.border}`, borderTopColor: C.accent, animation: 'spin 0.7s linear infinite' }} />
                  Загрузка нот…
                </div>
              }>
                <MidiEditor
                  key={filePath}
                  variant="full"
                  fileName={fileName}
                  load={loadMidi}
                  onDownload={canStreamDownload ? streamDownload : downloadMidi}
                />
              </Suspense>
            )}

            {fileContent?.isBinary && !isMidiViewing && !fileContent.isImage && !fileContent.isVideo && !fileContent.isAudio && !fileContent.isDocument && (
              <EmptyState
                icon={<File size={ICON_SIZE.xl} strokeWidth={ICON_STROKE} />}
                // Контракт П4: на мобильном экране ошибка формулируется как «Файл не
                // прочитался» + имя и размер (хвост R-P4 п.3: без имени и размера
                // отказ терял контекст — непонятно, про какой файл); десктоп не трогаем
                title={isMobile ? 'Файл не прочитался' : 'Нельзя показать'}
                subtitle={isMobile
                  ? `${fileName}${fileSizeMb ? ` — ${fileSizeMb} МБ` : ''} — он двоичный или слишком большой`
                  : `${fileName} — бинарный файл${fileSizeMb ? `, ${fileSizeMb} МБ` : ''}`}
                action={
                  fileContent.base64 ? (
                    <button onClick={handleDownload} style={{ ...btnPrimary, padding: '8px 16px' }}>
                      Скачать
                    </button>
                  ) : undefined
                }
              />
            )}

            {!fileContent?.isBinary && !fileContent?.isImage && !isMidiViewing && (
              editing
                ? (
                  <Suspense fallback={
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', gap: 10, color: C.textMuted, fontSize: 13 }}>
                      <div style={{ width: 20, height: 20, borderRadius: '50%', border: `2.5px solid ${C.border}`, borderTopColor: C.accent, animation: 'spin 0.7s linear infinite' }} />
                      Загрузка редактора…
                    </div>
                  }>
                    {isNotesFile && isMarkdown && noteEditor ? (
                      noteEditor.render?.({
                        filePath,
                        value: editContent,
                        onChange: setEditContent,
                        onWikilink: openNoteByTitle,
                      })
                    ) : (
                      <CodeEditor
                        key={filePath}
                        value={editContent}
                        onChange={setEditContent}
                        filePath={filePath}
                      />
                    )}
                  </Suspense>
                )
                : isDrawio
                  ? <DrawioViewer ref={drawioRef} key={drawioMode} content={content} mode={drawioMode} onSave={handleDiagramSave} />
                : isExcalidraw
                  ? <ExcalidrawViewer ref={excalidrawRef} content={content} mode={excalidrawMode} onSave={handleDiagramSave} />
                : isHtml && htmlTab === 'preview'
                  ? <iframe
                      srcDoc={content}
                      sandbox="allow-scripts allow-forms allow-popups allow-modals"
                      style={{ width: '100%', height: '100%', border: 'none', display: 'block' }}
                      title={fileName}
                    />
                  : isMermaid
                  ? <div style={{ padding: 16 }}><MermaidDiagram code={content} /></div>
                  : isMarkdown && isNotesFile
                  ? (
                    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 18 }}>
                      <div style={{ flex: 1, minWidth: 0 }} data-selection-scope="doc" data-selection-priority="2">
                        <MarkdownViewer content={content}
                          existingTitles={noteTitles} onWikilink={openNoteByTitle}
                          resolveNote={resolveNoteByName} embedSource={project.id} />
                        {noteDetail && isMobile && noteConnections && (
                          <div style={{ marginTop: 20, borderTop: `1px solid ${C.border}`, paddingTop: 12 }}>
                            {noteConnections.render?.({ note: noteDetail, onOpenNote: openNoteById, onWikilink: openNoteByTitle })}
                          </div>
                        )}
                      </div>
                      {/* Связи заметки — сайдбар справа (sticky в скролле), на мобиле — снизу */}
                      {noteDetail && !isMobile && noteConnections && (
                        <aside style={{
                          width: 270, flex: 'none', position: 'sticky', top: 0,
                          maxHeight: 'calc(100vh - 160px)', overflowY: 'auto',
                          borderLeft: `1px solid ${C.border}`, paddingLeft: 14,
                        }}>
                          {noteConnections.render?.({ note: noteDetail, onOpenNote: openNoteById, onWikilink: openNoteByTitle })}
                        </aside>
                      )}
                    </div>
                  )
                  : isMarkdown && isHostMode
                  // Хост-режим: без комментариев к документу и резолва картинок —
                  // обе фичи проектные (scope=project.id), для файла вне проекта не годятся
                  ? <div data-selection-scope="doc" data-selection-priority="2"><MarkdownViewer content={content} onDocLink={handleDocLink} /></div>
                  : isMarkdown && (!notesOn || !docCommented)
                  // Подсистемы заметок нет (выключена или не зарегистрирована):
                  // комментариев к документу нет, вклад doc-commented-markdown пуст —
                  // обычный MarkdownViewer
                  ? <div data-selection-scope="doc" data-selection-priority="2"><MarkdownViewer content={content} onDocLink={handleDocLink} resolveImageSrc={resolveMarkdownImage} /></div>
                  : isMarkdown
                  ? (
                    // Свойства и комментарии — ОДНИМ блоком справа (на узком просмотрщике
                    // под текстом), свойства сверху. Панель комментариев уезжает в блок
                    // порталом (panelTarget), иначе она рисует собственный сайдбар и рядом
                    // с документом оказывается две колонки.
                    //
                    // Блок ПЛАВАЮЩИЙ, а не вторая колонка флекса: свёрнутые секции — это
                    // две-три строки заголовков, и в двухколоночной раскладке весь текст
                    // ниже всё равно жался бы в остаток ширины, оставляя справа пустую
                    // полосу до самого конца документа. Обтекание пускает текст под блок,
                    // flow-root — чтобы контейнер учитывал высоту флоата (замена clearfix)
                    <div style={{ display: 'flow-root' }}>
                      {/* Плавающая карточка обязана стоять в разметке ДО текста, который её
                          обтекает */}
                      {!stackSide && docSide}
                      <div style={{ minWidth: 0 }}
                        data-selection-scope="doc" data-selection-priority="2">
                        {docCommented?.render?.({
                          scope: project.id, docPath: filePath, content, isMobile,
                          onCounts: onCommentCounts,
                          panelTarget: sideEl,
                          // Карточка свойств и комментариев плавает справа, текст идёт под
                          // неё — рельс маркеров уводим на левое поле. Уехала карточка под
                          // текст (узкий просмотрщик) — правое поле снова свободно
                          railSide: stackSide ? 'right' : 'left',
                          // onDocLink — переход по md-ссылкам внутри файла (другой файл/якорь),
                          // иначе клик уводил бы браузер из SPA на главный экран
                          onDocLink: handleDocLink,
                          resolveImageSrc: resolveMarkdownImage,
                        })}
                        {/* На узком просмотрщике блок уезжает под текст — там же,
                            где его ждут глазами */}
                        {stackSide && docSide}
                      </div>
                    </div>
                  )
                  : isMobile
                  // Мобила (П4): свой рендер кода — колонка номеров 40, перенос длинных
                  // строк без горизонтальной прокрутки, подсветка поиска по файлу
                  ? <MobileCodeView content={content} query={fileFind} />
                  : <div data-selection-scope="doc" data-selection-priority="2"><SyntaxHighlighter
                      language={getLanguage(filePath)}
                      style={codeTheme}
                      customStyle={{ margin: 0, padding: 0, background: 'transparent', fontSize: 13, lineHeight: '1.6', fontFamily: FONT.mono }}
                      codeTagProps={{ style: { fontFamily: FONT.mono } }}
                      showLineNumbers
                      lineNumberStyle={{ minWidth: '2.6em', paddingRight: '1.1em', textAlign: 'right', color: C.textMuted, userSelect: 'none' }}
                      wrapLongLines
                    >
                      {content}
                    </SyntaxHighlighter></div>
            )}
          </>
        )}

        {!loading && !loadError && tab === 'diff' && (
          diff
            ? <div data-selection-scope="doc" data-selection-priority="2">
                {/* «Также меняли» — другие чаты проекта, менявшие тот же файл (тот же
                    источник, что бейдж в панели «Изменения»). Имена кликабельны — переход
                    в чат. Пусто/нет данных — строка не рисуется */}
                {changedBy && changedBy.length > 0 && (
                  <div style={{
                    display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 5,
                    padding: '6px 12px', fontSize: 12, fontFamily: FONT.sans, color: C.textMuted,
                    borderBottom: `1px solid ${C.border}`, background: C.bgSelected,
                  }}>
                    <MessageSquare size={12} strokeWidth={ICON_STROKE} style={{ flexShrink: 0 }} />
                    <span style={{ flexShrink: 0 }}>Также меняли:</span>
                    {changedBy.map((s, i) => (
                      <span key={s.sessionId} style={{ flexShrink: 0 }}>
                        <span
                          onClick={() => onOpenChat?.(s.sessionId)}
                          title={onOpenChat ? 'Открыть чат' : undefined}
                          style={{
                            color: C.accent, cursor: onOpenChat ? 'pointer' : 'default',
                            textDecoration: onOpenChat ? 'underline' : undefined,
                          }}
                        >
                          «{s.name}»
                        </span>
                        {i < changedBy.length - 1 && ','}
                      </span>
                    ))}
                  </div>
                )}
                <DiffView
                  diff={diff}
                  staging={gitStagePath && canStageHunk ? { busy: stageBusy, onStageHunk: handleStageHunk, onStageLines: handleStageLines } : undefined}
                />
              </div>
            : <div style={{ color: C.textMuted, fontSize: 13, padding: 16 }}>Файл не изменён</div>
        )}

        {/* Вкладка «Кто менял» — blame по строкам (lazy, кэш до смены файла) */}
        {!loading && !loadError && tab === 'blame' && (
          blameLoading ? (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', flex: 1, gap: 10, color: C.textMuted, fontSize: 13 }}>
              <div style={{ width: 20, height: 20, borderRadius: '50%', border: `2.5px solid ${C.border}`, borderTopColor: C.accent, animation: 'spin 0.7s linear infinite' }} />
              Загружаю авторство…
            </div>
          ) : blame && blame.length > 0 ? (
            <BlameView lines={blame} />
          ) : (
            <div style={{ color: C.textMuted, fontSize: 13, padding: 16 }}>Авторство недоступно</div>
          )
        )}

        {/* Вкладка «История» — версии файла: лента сверху, diff выбранной ниже */}
        {!loading && !loadError && tab === 'history' && (
          fileLogLoading ? (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', flex: 1, gap: 10, color: C.textMuted, fontSize: 13 }}>
              <div style={{ width: 20, height: 20, borderRadius: '50%', border: `2.5px solid ${C.border}`, borderTopColor: C.accent, animation: 'spin 0.7s linear infinite' }} />
              Загружаю историю…
            </div>
          ) : !fileLog || fileLog.length === 0 ? (
            <div style={{ color: C.textMuted, fontSize: 13, padding: 16 }}>У файла пока нет сохранённых версий</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
              {/* Лента версий */}
              <div style={{ maxHeight: isMobile ? '38%' : '34%', overflowY: 'auto', borderBottom: `1px solid ${C.border}`, padding: '6px 8px', flexShrink: 0 }}>
                {fileLog.map(v => {
                  const active = v.sha === versionSha;
                  return (
                    <div
                      key={v.sha}
                      onClick={() => setVersionSha(v.sha)}
                      style={{
                        display: 'flex', alignItems: 'center', gap: 8, padding: '5px 8px', cursor: 'pointer',
                        borderRadius: 8, background: active ? C.bgSelected : 'transparent',
                      }}
                    >
                      <span style={{ fontFamily: FONT.mono, fontSize: 11, color: C.accent, background: C.accentLight, padding: '1px 6px', borderRadius: 4, flexShrink: 0 }}>{v.shortSha}</span>
                      <span style={{ flex: 1, minWidth: 0, fontSize: 12.5, color: active ? C.textHeading : C.textPrimary, fontWeight: active ? 600 : 400, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }} title={v.subject}>{v.subject}</span>
                      <span style={{ fontSize: 11, color: C.textMuted, flexShrink: 0 }}>{v.author} · {relTime(v.date)}</span>
                      {active && canRestoreVersion && (
                        <button
                          onClick={e => { e.stopPropagation(); setRestoreConfirmSha(v.sha); }}
                          style={{
                            flexShrink: 0, padding: '3px 9px', borderRadius: 6, cursor: 'pointer',
                            border: `1px solid ${C.accent}`, background: C.accentLight, color: C.accent,
                            fontSize: 11.5, fontWeight: 600,
                          }}
                        >
                          Вернуть эту версию
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
              {/* Вид версии: изменения (diff) / файл целиком «как был» */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 4, padding: '6px 10px 0', flexShrink: 0 }}>
                {(['diff', 'content'] as const).map(v => (
                  <button
                    key={v}
                    onClick={() => setVersionView(v)}
                    style={{
                      padding: '3px 10px', borderRadius: 999, cursor: 'pointer', fontSize: 11.5, fontWeight: 600,
                      border: `1px solid ${versionView === v ? C.accent : C.border}`,
                      background: versionView === v ? C.accentLight : 'transparent',
                      color: versionView === v ? C.accent : C.textSecondary, fontFamily: FONT.sans,
                    }}
                  >
                    {v === 'diff' ? 'Изменения' : 'Как было'}
                  </button>
                ))}
              </div>
              <div style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
                {versionView === 'diff' ? (
                  versionDiffLoading ? (
                    <div style={{ color: C.textMuted, fontSize: 13, padding: 16, fontFamily: FONT.mono }}>Загрузка…</div>
                  ) : versionDiff ? (
                    <DiffView diff={versionDiff} />
                  ) : (
                    <div style={{ color: C.textMuted, fontSize: 13, padding: 16 }}>Изменений файла в этой версии не найдено</div>
                  )
                ) : (
                  versionContentLoading || versionContent === null ? (
                    <div style={{ color: C.textMuted, fontSize: 13, padding: 16, fontFamily: FONT.mono }}>Загрузка…</div>
                  ) : versionContent === '' ? (
                    <div style={{ color: C.textMuted, fontSize: 13, padding: 16 }}>Содержимое недоступно (бинарный файл?)</div>
                  ) : (
                    <pre style={{
                      margin: 0, padding: '10px 14px', fontFamily: FONT.mono, fontSize: 12.5,
                      color: C.textPrimary, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', lineHeight: 1.55,
                    }}>{versionContent}</pre>
                  )
                )}
              </div>
            </div>
          )
        )}
      </div>

      {/* Плавающая кнопка редактирования на мобиле (MA4). ЛЕВЫЙ нижний угол — правый занят
          глобальным AiLauncher (⌘/Ctrl+K), чтобы кнопки не накладывались. */}
      {isMobile && online && canEdit && !editing && !isHostMode && tab === 'file' && fileContent && !fileContent.isBinary && !fileContent.isImage && !fileContent.isDocument && !fileContent.isVideo && !fileContent.isAudio && !isDrawio && !isExcalidraw && !isMidiViewing && !(isHtml && htmlTab === 'preview') && (
        <button
          onClick={() => { setEditing(true); setTab('file'); }}
          title="Редактировать"
          style={{
            position: 'absolute', left: 18, bottom: 18, width: 52, height: 52, borderRadius: '50%',
            border: 'none', background: C.accent, color: C.onAccent, cursor: 'pointer',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            boxShadow: SHADOW.fab, zIndex: 20,
          }}
        >
          <SquarePen size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />
        </button>
      )}

      {/* Подтверждение возврата файла к версии из «Истории» */}
      {restoreConfirmSha && (
        <Modal
          width={MODAL_W.confirm}
          onClose={() => { if (!restoring) setRestoreConfirmSha(null); }}
          title="Вернуть эту версию файла"
          subtitle={<span style={{ fontFamily: FONT.mono, color: C.textPrimary }}>{fileName}</span>}
          footer={
            <ModalActions
              confirmLabel={restoring ? 'Возвращаю…' : 'Вернуть'}
              confirmDisabled={restoring}
              onConfirm={handleRestoreVersion}
              onCancel={() => setRestoreConfirmSha(null)}
            />
          }
        >
          <div style={{ fontSize: 13, color: C.textPrimary, lineHeight: 1.5 }}>
            Файл станет таким, каким был в версии {fileLog?.find(v => v.sha === restoreConfirmSha)?.shortSha ?? restoreConfirmSha.slice(0, 7)}.
            {docMode
              ? ' Возврат сразу сохранится в историю — его можно отменить тем же способом.'
              : ' Возврат появится в «Изменениях» — зафиксируйте его коммитом или отмените.'}
          </div>
          {gitSt.error && <div style={{ marginTop: 8, fontSize: 12.5, color: C.dangerText }}>{gitSt.error}</div>}
        </Modal>
      )}

      {/* Результат ИИ по документу (краткое содержание / выжимка / теги / markdown) */}
      {docAi && (
        <Modal
          width={MODAL_W.form}
          onClose={() => setDocAi(null)}
          title={docAi.title}
          subtitle={<span style={{ fontFamily: FONT.mono, color: C.textPrimary }}>{fileName}</span>}
        >
          <div style={{ maxHeight: '60vh', overflowY: 'auto' }}>
            <MarkdownViewer content={docAi.markdown} />
          </div>
        </Modal>
      )}

      {/* Диалог удаления */}
      {deleteConfirm && (
        <Modal
          title="Удалить файл?"
          width={MODAL_W.confirm}
          onClose={() => setDeleteConfirm(false)}
          subtitle={
            <>
              Файл <span style={{ fontFamily: FONT.mono, color: C.textPrimary }}>{fileName}</span> будет удалён без возможности восстановления.
            </>
          }
          footer={
            <ModalActions
              confirmLabel="Удалить"
              confirmVariant="danger"
              onConfirm={handleDelete}
              onCancel={() => setDeleteConfirm(false)}
            />
          }
        />
      )}

      {/* Подтверждение отката office-правок — раньше на десктопе была inline-плашка
          в тулбаре, теперь единый ConfirmDialog (на мобиле сам становится шторкой) */}
      {officeDiscardDialog && (
        <ConfirmDialog
          title="Отменить изменения?"
          subtitle="Несохранённые правки будут потеряны."
          confirmLabel="Отменить правки"
          confirmVariant="danger"
          onConfirm={async () => {
            setOfficeDiscardDialog(false);
            setOfficeSwitching(true);
            // Осознанно глотаем сбой: сброс правок не должен блокировать переход в просмотр
            try { await api.files.officeDiscard(project.id, filePath); } catch { /* ignore */ }
            setOfficeMode('view');
          }}
          onCancel={() => setOfficeDiscardDialog(false)}
        />
      )}

      {/* Диалог несохранённых изменений (три исхода: сохранить / не сохранять / остаться) */}
      {unsavedConfirm && (
        <Modal
          title="Сохранить изменения?"
          width={MODAL_W.confirm}
          onClose={() => setUnsavedConfirm(false)}
          subtitle={
            <>
              В файле <span style={{ fontFamily: FONT.mono, color: C.textPrimary }}>{fileName}</span> есть несохранённые правки.
            </>
          }
          footer={
            <UnsavedActions
              onSave={handleSaveAndClose}
              onDiscard={handleCloseWithoutSave}
              onCancel={() => setUnsavedConfirm(false)}
            />
          }
        />
      )}

      {/* Конфликт сохранения (S2c-F2b, п.27): 409 file_changed на запись по If-Match. Вид и
          тексты — целиком SaveConflictDialog (S2c-F1), своих здесь нет. draw.io — вариант без
          диффа: XML-разницу человек не читает; файл без текста в ответе 409 — тоже. */}
      {saveConflict && (() => {
        const e = saveConflict.error;
        const theirs = e.content;
        const noText = isDrawio || theirs === null;
        // «в проекте → ваша версия»; выше потолка строк lineDiff — null → тот же вариант без диффа
        const diff = noText ? null : lineDiff(theirs, saveConflict.mine);
        return (
          <SaveConflictDialog
            conflict={{
              code: 'file_changed',
              sha256: e.sha256 ?? '',
              // author и source бэк заполнит с S3-3/S2d-4, сейчас всегда null — диалог сам
              // подставит «Другой участник» и не подпишет источник
              author: e.author ? { userId: e.author.userId, displayName: e.author.displayName ?? '' } : undefined,
              changedAt: e.changedAt ?? undefined,
              source: e.source ?? undefined,
            }}
            fileName={fileName}
            copyName={conflictCopyName(filePath, copyAuthorName())}
            diff={diff ?? undefined}
            noDiff={noText || diff === null}
            mineAt={saveConflict.mineAt}
            again={saveConflict.again}
            copyError={saveConflict.copyError}
            busy={saveConflict.busy}
            onSaveCopy={canCopyOnConflict ? () => { void conflictSaveCopy(); } : undefined}
            onReplace={() => { void conflictReplace(); }}
            onTakeTheirs={conflictTakeTheirs}
            onClose={() => setSaveConflict(null)}
          />
        );
      })()}
    </CenterViewShell>
  );
}

// Вкладка «Авторы»: строки файла с колонкой авторства слева. Подряд идущие строки
// одного коммита группируются (sha/автор — только у первой, как на GitHub),
// группы различаются чередующимся фоном.
function BlameView({ lines }: { lines: GitBlameLine[] }) {
  const rows = useMemo(() => {
    const out: { l: GitBlameLine; first: boolean; group: number }[] = [];
    for (let i = 0; i < lines.length; i++) {
      const first = i === 0 || lines[i].sha !== lines[i - 1].sha;
      out.push({ l: lines[i], first, group: i === 0 ? 0 : out[i - 1].group + (first ? 1 : 0) });
    }
    return out;
  }, [lines]);
  return (
    <div style={{ fontFamily: FONT.mono, fontSize: 12, lineHeight: '1.55' }}>
      {rows.map(({ l, first, group }) => (
        <div key={l.line} style={{ display: 'flex', alignItems: 'flex-start', background: group % 2 === 0 ? C.bgMain : C.bgCard }}>
          <span
            title={first ? `${l.shortSha} · ${l.author} · ${relTime(l.date)}` : undefined}
            style={{
              width: 170, flexShrink: 0, display: 'flex', alignItems: 'baseline', gap: 6,
              padding: '0 8px', overflow: 'hidden', whiteSpace: 'nowrap',
              borderRight: `1px solid ${C.border}`,
            }}
          >
            {first && (
              <>
                <span style={{ color: C.accent, flexShrink: 0 }}>{l.shortSha}</span>
                <span style={{ color: C.textSecondary, fontFamily: FONT.sans, fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', flex: 1, minWidth: 0 }}>{l.author}</span>
                <span style={{ color: C.textMuted, fontFamily: FONT.sans, fontSize: 10, flexShrink: 0 }}>{relTime(l.date)}</span>
              </>
            )}
          </span>
          <span style={{ width: 40, textAlign: 'right', padding: '0 7px', color: C.textMuted, userSelect: 'none', flexShrink: 0 }}>{l.line}</span>
          <span style={{ flex: 1, whiteSpace: 'pre-wrap', wordBreak: 'break-all', color: C.textHeading, paddingRight: 10 }}>{l.content || ' '}</span>
        </div>
      ))}
    </div>
  );
}

// Мобильный просмотр файла (П4, screens-project.md «fileview»): код с номерами
// строк в колонке 40, длинные строки переносятся (pre-wrap + break-all) —
// горизонтальной прокрутки нет. Поиск по файлу подсвечивает совпадения, первое
// из них прокручивается в вид; пустой файл — empty-state «Файл пустой».
// Хвост R-P4 п.2: файл рендерится ОКНОМ — MOBILE_CODE_WINDOW строк,
// «показать ещё» добавляет следующее окно. Без окна файл в 5–10 тыс. строк даёт
// на телефоне десятки тысяч DOM-узлов; виртуализация не заводится (постановка
// задачи это запрещает явно). Хвост R-P4х (M1): поиск НЕ расширяет окно —
// иначе совпадение на строке 9000 файла в 10 тыс. строк снимало бы потолок
// рендера. Совпадение на ЛЮБОЙ из сторон окна достижимо кнопкой «показать
// совпадение (строка N)» (R-P4д3, Major 1): она открывает окно вокруг
// совпадения, отрендерено по-прежнему не больше окна. Если голова файла
// скрыта (windowStart > 0), сверху появляется кнопка «В начало» (R-P4д3,
// Major 2): после перехода к совпадению на строке 9000 шапка достижима.
// Инвариант: строк в DOM ≤ MOBILE_CODE_WINDOW при любом состоянии поиска.
const MOBILE_CODE_WINDOW = 1000;
// Сколько строк показать до совпадения при переходе к нему
const MATCH_LEAD = 200;

function MobileCodeView({ content, query }: { content: string; query: string }) {
  const lines = useMemo(() => content.split('\n'), [content]);
  // Смена файла — окно сбрасывается СРАЗУ, до первого рендера нового файла
  // (R-P4х m1): useEffect отработал бы ПОСЛЕ тяжёлого рендера со старым
  // windowSize (после «показать ещё» — до 10k строк чужого файла). Сброс при
  // рендере — штатный паттерн React для «скорректировать state по смене пропса».
  const [win, setWin] = useState({ content, start: 0, size: MOBILE_CODE_WINDOW });
  if (win.content !== content) setWin({ content, start: 0, size: MOBILE_CODE_WINDOW });
  const windowStart = win.start;
  const windowSize = win.size;
  const q = query.trim().toLowerCase();
  const firstMatchLine = useMemo(() => {
    if (!q) return -1;
    return lines.findIndex(l => l.toLowerCase().includes(q));
  }, [lines, q]);
  const windowEnd = Math.min(windowStart + windowSize, lines.length);
  // Совпадение за окном — кнопка перехода; окно при этом НЕ расширяется (M1).
  // R-P4д3 (Major 1): кнопка — для совпадения на ЛЮБОЙ стороне окна. Старый
  // matchBeyond смотрел только вправо: после перехода к строке 9000 и смены
  // запроса совпадение на строке 5 терялось молча — кнопки не было, строка
  // не рендерилась, scrollIntoView не срабатывал.
  const matchBefore = firstMatchLine >= 0 && firstMatchLine < windowStart;
  const matchAfter = firstMatchLine >= 0 && firstMatchLine >= windowEnd;
  const firstRef = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    // Границы окна в зависимостях: после смены окна строка совпадения появляется
    // в DOM только на следующем коммите — scrollIntoView должен сработать после него
    if (firstMatchLine >= windowStart && firstMatchLine < windowEnd) firstRef.current?.scrollIntoView({ block: 'center' });
  }, [firstMatchLine, windowStart, windowEnd]);

  if (!content) {
    return (
      <EmptyState
        icon={<File size={ICON_SIZE.xl} strokeWidth={ICON_STROKE} />}
        title="Файл пустой"
        subtitle="В нём ни одной строки. Напишите в чате, что в нём должно быть."
      />
    );
  }

  const renderText = (text: string) => {
    if (!q) return text || ' ';
    const lower = text.toLowerCase();
    const out: ReactNode[] = [];
    let pos = 0;
    let k = lower.indexOf(q);
    let n = 0;
    while (k >= 0) {
      if (k > pos) out.push(text.slice(pos, k));
      out.push(
        <mark key={n++} style={{ background: C.accentLight, color: 'inherit', borderRadius: 2 }}>
          {text.slice(k, k + q.length)}
        </mark>,
      );
      pos = k + q.length;
      k = lower.indexOf(q, pos);
    }
    out.push(text.slice(pos) || ' ');
    return out;
  };

  const hidden = lines.length - windowEnd;
  // Общий стиль кнопок навигации окна и перехода к совпадению
  const ghostBtn: CSSProperties = {
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    width: '100%', minHeight: 44, marginTop: 8,
    background: 'transparent', border: `1px solid ${C.border}`, borderRadius: R.lg,
    fontFamily: FONT.sans, fontSize: FS.sm, color: C.accent, cursor: 'pointer',
  };
  // Переход к совпадению: окно вокруг совпадения (MATCH_LEAD строк до него),
  // размер окна не растёт — инвариант «строк в DOM ≤ MOBILE_CODE_WINDOW»
  const jumpToMatch = (
    <button
      data-testid="mobile-code-jump-to-match"
      onClick={() => setWin(w => ({ ...w, start: Math.max(0, firstMatchLine + 1 - MATCH_LEAD) }))}
      style={ghostBtn}
    >
      Показать совпадение (строка {firstMatchLine + 1})
    </button>
  );

  return (
    <div data-selection-scope="doc" data-selection-priority="2" style={{ fontFamily: FONT.mono, fontSize: 12.5, lineHeight: 1.55, overflowX: 'hidden', paddingBottom: 24 }}>
      {/* R-P4д3 (Major 1): совпадение ЛЕВЕЕ окна — кнопка сверху, до строк */}
      {matchBefore && jumpToMatch}
      {/* R-P4д3 (Major 2): голова файла скрыта — кнопка «В начало», иначе после
          перехода к совпадению на строке 9000 строки 1…8799 недостижимы, а
          «Показать ещё N строк» считало только хвост и молчало про голову */}
      {windowStart > 0 && (
        <button
          data-testid="mobile-code-to-start"
          onClick={() => setWin(w => ({ ...w, start: 0 }))}
          style={ghostBtn}
        >
          В начало
        </button>
      )}
      {lines.slice(windowStart, windowEnd).map((text, i) => {
        const lineNo = windowStart + i;
        return (
          <div key={lineNo} style={{ display: 'flex', alignItems: 'flex-start' }}>
            {/* Р-10 (макет «Просмотр файла»): колонка номеров 40 с подложкой bgInset —
                без неё номера сливались с кодом. data-testid — для замера ширины/фона. */}
            <span
              data-testid="mobile-code-lineno"
              style={{ width: 40, flexShrink: 0, textAlign: 'right', paddingRight: 8, color: C.textMuted, background: C.bgInset, userSelect: 'none' }}
            >{lineNo + 1}</span>
            <span
              ref={lineNo === firstMatchLine ? firstRef : undefined}
              style={{ flex: 1, minWidth: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-all', color: C.textHeading, paddingRight: 10 }}
            >
              {renderText(text)}
            </span>
          </div>
        );
      })}
      {matchAfter && jumpToMatch}
      {hidden > 0 && (
        <button
          data-testid="mobile-code-more"
          onClick={() => setWin(w => ({ ...w, size: w.size + MOBILE_CODE_WINDOW }))}
          style={ghostBtn}
        >
          Показать ещё {hidden} строк
        </button>
      )}
    </div>
  );
}

// Три исхода для диалога несохранённых изменений: сохранить / не сохранять / остаться.
//  • Десктоп: один ряд (Отмена · Не сохранять · Сохранить), основное справа.
//  • Мобила (шторка): «Сохранить» отдельной строкой-акцентом сверху, ниже в ряд «Не сохранять» и «Отмена» — компактно по вертикали.
function UnsavedActions({ onSave, onDiscard, onCancel }: {
  onSave: () => void; onDiscard: () => void; onCancel: () => void;
}) {
  const isMobile = useIsMobileModal();
  const save = <Button variant="primary" size="md" fullWidth onClick={onSave}>Сохранить</Button>;
  const discard = <Button variant="ghost" size="md" fullWidth onClick={onDiscard}>Не сохранять</Button>;
  const cancel = <Button variant="secondary" size="md" fullWidth onClick={onCancel}>Отмена</Button>;
  if (isMobile) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10, width: '100%' }}>
        {save}
        <div style={{ display: 'flex', gap: 10 }}>
          <div style={{ flex: 1 }}>{cancel}</div>
          <div style={{ flex: 1 }}>{discard}</div>
        </div>
      </div>
    );
  }
  return (
    <div style={{ display: 'flex', gap: 10, width: '100%' }}>
      {cancel}{discard}{save}
    </div>
  );
}
