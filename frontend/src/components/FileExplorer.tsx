import { useEffect, useLayoutEffect, useState, useCallback, useMemo, useRef, memo, type ReactNode } from 'react';
import { X, Folder, FolderPlus, ChevronRight, SquarePen, Trash2, ArrowRight, ArrowUp, Paperclip, BookOpen, Search, Plus, Check, Copy, Upload, Monitor, Server, GitBranch, ArrowDownWideNarrow, FoldVertical, UnfoldVertical, Lightbulb, StickyNote, AlertTriangle, CloudOff, RefreshCw, Workflow, SquareStack, Pencil, Sparkles, Download } from 'lucide-react';
import type { Project, FileEntry } from '../types';
import { ProjectFeature } from '../types';
import { api } from '../lib/api';
import { useProjectFeature, featureReason } from '../lib/projectCapabilities';
import { useProjectRoutes } from '../lib/deviceAgent';
import { OfflineError } from '../lib/offline';
import { isPersonalFilesId } from '../features/files/personalFiles';
import { PERSONAL_ROOT_LABELS, PROJECT_ROOT_LABELS, type FileRootLabels } from '../lib/fileRootLabels';
import { DIAGRAM_KINDS, DIAGRAM_META, diagramFileName, retargetDiagramExt, type DiagramKind } from '../lib/diagramTemplates';

const KB_TEXT_EXT = new Set([
  '.txt', '.md', '.markdown', '.cs', '.ts', '.tsx', '.js', '.jsx',
  '.py', '.json', '.yaml', '.yml', '.xml', '.html', '.htm',
  '.css', '.scss', '.toml', '.ini', '.sh', '.bash', '.ps1',
  '.go', '.rs', '.java', '.kt', '.rb', '.php', '.swift',
  '.tf', '.hcl', '.sql', '.graphql', '.proto',
]);
const KB_FILE_EXT = new Set(['.pdf', '.docx', '.xlsx', '.xls', '.pptx', '.csv', '.epub']);

function isKnowledgeIndexable(filename: string): boolean {
  const dot = filename.lastIndexOf('.');
  const ext = dot > 0 ? filename.slice(dot).toLowerCase() : '';
  if (ext === '' || ext === filename.toLowerCase()) return true;
  return KB_TEXT_EXT.has(ext) || KB_FILE_EXT.has(ext);
}
import { toggleSyncMark, useSyncMarks, computeSyncState, isSyncing, isDownloaded, loadSyncMarks, loadDownloadedSet } from '../lib/sync';
import { bumpNotes, getNotesSnapshot, useNotesByFile } from '../lib/notes';
import { onFilesChanged } from '../lib/signalr';
import { showToast } from '../lib/toast';
import { downloadProjectFile, downloadProjectFolder } from '../lib/fileDownload';
import { beginAiBusy, endAiBusy } from '../lib/ai/busy';
import { useSubsystem } from '../lib/subsystems';
import { useSlotItem } from '../lib/subsystems/registry';
import type {
  FileExplorerFolderIconCtx, FileExplorerNoteDialogCtx, ImageEditorOpenerApi, ImageEditorOpenTarget,
} from '../lib/subsystems/registryCore';

// Форматы, которые markitdown умеет превращать в Markdown (для пункта «Трансформировать в Markdown»)
const MD_CONVERTIBLE = new Set(['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp', 'epub', 'csv', 'rtf', 'html', 'htm', 'msg']);
const isMdConvertible = (name: string) => MD_CONVERTIBLE.has((name.split('.').pop() ?? '').toLowerCase());
import { copyMarkdown } from '../lib/selectionScope';
import { useGitState, ensureGit } from '../lib/git';
import { useMe } from '../lib/defaultPersona';
import { useOnline } from '../hooks/useOnline';
import { useContextButton } from '../features/chatContext/useContextButton';
import { useFileContextMenu } from '../features/chatContext/useFileContextMenu';
import { canWriteContent } from '../features/projects/members/contentRights';
import { EmptyState } from './EmptyState';
import { DeviceAgentGate } from './DeviceAgentGate';
import { CapabilityUnavailable } from './CapabilityGate';
import { C, R, FS, SP, FONT, MODAL_W } from '../lib/design';
import { Modal, ModalActions, TextField, IconButton, Button, Menu, MenuItem, PanelHeaderSlot, FileTypeTile, FileStatusBadge, SegmentedControl, SkeletonRow, useHasPanelHeader, usePanelHeaderHold } from './ui';
import { ICON_SIZE, ICON_STROKE } from './ui/icons';
import { NO_AUTOFILL } from '../lib/noAutofill';
import { useListAutoFocus } from '../lib/listAutoFocus';

interface Props {
  project: Project;
  onOpenFile: (path: string) => void;
  activeFilePath?: string | null;
  isMobile?: boolean;
  alwaysShowIcons?: boolean;
  onAddToKnowledge?: (relativePath: string) => void;
  onAddFolderToKnowledge?: (relativePath: string) => void;
  indexedFileNames?: Set<string>;
  indexingFiles?: Set<string>;
  indexingFolders?: Set<string>;
  onAttachToChat?: (path: string) => void;
  onRemoveFromKnowledge?: (relativePath: string) => void;
  // «История решений» (change-dossiers): открыть панель, отфильтрованную по этому
  // файлу. Пункт контекстного меню, а не хайлайт-иконка строки — быстрых действий
  // в строке уже ровно два (см. комментарий у кластера иконок ниже), третьему тут не место
  onOpenDossiers?: (path: string) => void;
  // Заголовок панели на мобиле уже нарисован общей шапкой шторки (MobileSheet): свой
  // крупный «Файлы» в теле не повторяем — иначе панель рельса даёт две шапки.
  // Крошка с путём остаётся частью тела.
  hidePanelTitle?: boolean;
}

// Персистентное состояние дерева на уровне модуля — переживает размонтирование
// при переключении вкладок «Чаты»/«Файлы». Ключ — projectId.
interface ExplorerState {
  dirCache: Map<string, FileEntry[]>;
  expanded: Set<string>;       // только десктоп/планшет (дерево)
  mobileDir: string;           // текущая папка в мобильной навигации ('' = корень)
  search: string;
  searchResults: FileEntry[] | null;
  createInDir: string;
  scrollTop: number;
  onlyChanged?: boolean;     // фильтр «Только изменённые» в дереве
}
const _explorerStore = new Map<string, ExplorerState>();

/** Возвращает текущую папку для создания файлов в проводнике (используется из ChatPanel). */
export function getExplorerCreateInDir(projectId: string): string {
  return _explorerStore.get(projectId)?.createInDir ?? '';
}

const normPath = (p?: string | null) => (p ?? '').replace(/\\/g, '/');

// Режим сортировки дерева — глобальная настройка, живёт в localStorage
type FileSortMode = 'name' | 'date-desc' | 'date-asc';
const SORT_MODE_KEY = 'cc_files_sort';
const loadSortMode = (): FileSortMode => {
  const v = localStorage.getItem(SORT_MODE_KEY);
  if (v === 'date' || v === 'date-desc') return 'date-desc'; // 'date' — старое значение до появления направлений
  if (v === 'date-asc') return 'date-asc';
  return 'name';
};

// Папка заметок (vault проекта) в корне дерева — закреплена первой
const isNotesRoot = (e: FileEntry) => e.isDirectory && normPath(e.path) === 'notes';

// Путь внутри vault заметок — файловые операции с ним должны обновить раздел «Заметки»
const inNotesVault = (p?: string | null) => {
  const n = normPath(p);
  return n === 'notes' || n.startsWith('notes/');
};
const touchNotesStore = (...paths: (string | undefined | null)[]) => {
  if (paths.some(inNotesVault)) bumpNotes();
};

// Путь папки заметок → относительный путь внутри vault (для NewNoteDialog.folder)
const noteFolderOf = (p: string) => {
  const n = normPath(p);
  return n === 'notes' ? '' : n.slice('notes/'.length);
};

// Отображаемый путь: vault заметок показываем как «Заметки», а не «notes»
const notesDisplayPath = (p: string) => {
  const n = normPath(p);
  if (n === 'notes') return 'Заметки';
  return n.startsWith('notes/') ? 'Заметки/' + n.slice('notes/'.length) : p;
};

// В vault заметок допустимы только .md и изображения (вложения ![[img]])
const NOTES_OK_EXT = /\.(md|png|jpe?g|gif|svg|webp)$/i;
const allowedInNotes = (name: string) => NOTES_OK_EXT.test(name);

// Запрет перемещения по правилам vault заметок (dnd и диалог «Переместить»):
//  • папку заметок нельзя вынести из vault, обычную — внести в vault
//  • в vault-папку можно класть только .md/картинки (внешние файлы)
const notesMoveBlocked = (fromPath: string, fromIsDir: boolean, toPath: string): boolean => {
  const fromIn = inNotesVault(fromPath);
  const toIn = inNotesVault(toPath);
  if (fromIsDir) {
    if (fromIn && !toIn) return true;
    if (!fromIn && toIn) return true;
    return false;
  }
  const name = normPath(fromPath).split('/').pop() ?? '';
  return toIn && !fromIn && !allowedInNotes(name);
};

// Единая сортировка записей: «Заметки» первой, папки сверху, затем по имени
// (без учёта регистра) или по дате изменения (в выбранном направлении)
const sortEntries = (entries: FileEntry[], mode: FileSortMode): FileEntry[] =>
  [...entries].sort((a, b) => {
    if (isNotesRoot(a) !== isNotesRoot(b)) return isNotesRoot(a) ? -1 : 1;
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
    if (mode !== 'name') {
      const d = Date.parse(a.modified) - Date.parse(b.modified);
      if (d) return mode === 'date-asc' ? d : -d;
    }
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });

// Возвращает [parentDir, name] из пути
const splitPath = (p: string): [string, string] => {
  const norm = normPath(p);
  const i = norm.lastIndexOf('/');
  return i < 0 ? ['', norm] : [norm.slice(0, i), norm.slice(i + 1)];
};

// Папка — нейтральной иконкой, как в «Документации»: акцент в дереве оставлен
// смысловым отметкам (активный файл, заметки, база знаний), а не каждой папке
function FolderIcon() {
  return <Folder size={14} strokeWidth={ICON_STROKE} color={C.textSecondary} />;
}

// Иконка папки «Заметки» (vault проекта) — из вклада слота file-explorer-action
// в accent-цвете. Подсистемы нет — падаем на обычную иконку папки.
function NotesFolderIcon() {
  const c = useSlotItem<FileExplorerFolderIconCtx>('file-explorer-action', 'folder-icon');
  if (!c) return <FolderIcon />;
  return <span style={{ color: C.accent, display: 'flex' }}>{c.render?.({ size: 14 })}</span>;
}

function CloudIcon({ variant }: { variant: 'direct' | 'inherited' | 'idle' }) {
  const color = variant === 'direct' ? C.accent : variant === 'inherited' ? C.accentSoft : C.textMuted;
  const fill = variant === 'direct' ? C.accent : variant === 'inherited' ? C.accentMuted : 'none';
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill={fill} stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z" />
    </svg>
  );
}

function SyncSpinner() {
  return (
    <span style={{ display: 'flex', width: 16, height: 16, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
      <span style={{ width: 14, height: 14, borderRadius: '50%', border: `2.5px solid ${C.track}`, borderTopColor: C.accent, animation: 'spin 0.6s linear infinite' }} />
    </span>
  );
}

interface TreeNode {
  entry: FileEntry | null;     // null только для error-ноды
  depth: number;
  error?: { type: 'offline' | 'error'; path: string };  // заполнено у error-нод
}

function FilesTip({ icon, title, text, extra }: { icon: ReactNode; title: string; text: string; extra?: ReactNode }) {
  return (
    <div style={{ display: 'flex', gap: 10, alignItems: 'flex-start' }}>
      <div style={{
        width: 28, height: 28, borderRadius: R.md, background: C.bgInset,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        flexShrink: 0, color: C.textSecondary,
      }}>
        {icon}
      </div>
      <div style={{ minWidth: 0, flex: 1 }}>
        <div style={{ fontSize: 12, fontWeight: 600, color: C.textSecondary, marginBottom: 2 }}>{title}</div>
        <div style={{ fontSize: 11.5, color: C.textMuted, lineHeight: 1.55 }}>{text}</div>
        {extra}
      </div>
    </div>
  );
}

// Пустое состояние дерева. Тексты — из lib/fileRootLabels.ts: у проекта «Проект пуст»
// и подсказка про структуру проекта, у личной панели «Личное пусто» и подсказка про
// папку «Личного». Слово «проект» личному чату показывать нельзя.
function FilesRootEmptyState({ onCreateFile, personal, labels }: { onCreateFile?: () => void; personal?: boolean; labels: FileRootLabels }) {
  const [copied, setCopied] = useState(false);
  const webdavUrl = `${window.location.origin}/projects/`;
  const handleCopyWebdav = () => {
    navigator.clipboard.writeText(webdavUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };
  // «Мои файлы» личного чата: без советов про проект, офлайн и WebDAV — у «Личного» их нет
  if (personal) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', padding: '32px 16px 20px', gap: 16 }}>
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10 }}>
          <div style={{ width: 48, height: 48, borderRadius: 14, background: C.bgInset, color: C.accent, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <Folder size={ICON_SIZE.xl} strokeWidth={ICON_STROKE} />
          </div>
          <div style={{ textAlign: 'center' }}>
            <div style={{ fontFamily: FONT.serif, fontWeight: 500, fontSize: 18, color: C.textPrimary, letterSpacing: '-0.01em', marginBottom: 4 }}>{labels.emptyTitle}</div>
            <div style={{ fontSize: 12.5, color: C.textSecondary, lineHeight: 1.5 }}>{labels.emptyHint}</div>
          </div>
          {onCreateFile && (
            <Button variant="primary" size="md" glow leftIcon={<Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />} onClick={onCreateFile}>
              Создать файл
            </Button>
          )}
        </div>

        <div style={{ width: '100%', display: 'flex', flexDirection: 'column', gap: 10, borderTop: `1px solid ${C.border}`, paddingTop: 16 }}>
          <FilesTip
            icon={
              <Monitor size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
            }
            title={labels.filesTipTitle}
            text={labels.filesTipText}
          />
        </div>
      </div>
    );
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', padding: '32px 16px 20px', gap: 16 }}>
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10 }}>
        <div style={{ width: 48, height: 48, borderRadius: 14, background: C.bgInset, color: C.accent, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <Folder size={ICON_SIZE.xl} strokeWidth={ICON_STROKE} />
        </div>
        <div style={{ textAlign: 'center' }}>
          <div style={{ fontFamily: FONT.serif, fontWeight: 500, fontSize: 18, color: C.textPrimary, letterSpacing: '-0.01em', marginBottom: 4 }}>{labels.emptyTitle}</div>
          <div style={{ fontSize: 12.5, color: C.textSecondary, lineHeight: 1.5 }}>{labels.emptyHint}</div>
        </div>
        {onCreateFile && (
          <Button
            variant="primary"
            size="md"
            glow
            leftIcon={<Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
            onClick={onCreateFile}
          >
            Создать первый файл
          </Button>
        )}
      </div>

      <div style={{ width: '100%', display: 'flex', flexDirection: 'column', gap: 10, borderTop: `1px solid ${C.border}`, paddingTop: 16 }}>
        <FilesTip
          icon={
            <Monitor size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          }
          title={labels.filesTipTitle}
          text={labels.filesTipText}
        />
        <FilesTip
          icon={
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z"/>
            </svg>
          }
          title="Офлайн-доступ"
          text="Нажмите иконку облачка рядом с файлом или папкой — они сохранятся для просмотра без интернета. Помеченные файлы доступны в приложении даже при отсутствии соединения."
        />
        <FilesTip
          icon={
            <Server size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          }
          title="Удалённый доступ к папке"
          text="Подключите как сетевой диск — все файлы будут доступны прямо в проводнике."
          extra={
            <div style={{ marginTop: 6, display: 'flex', alignItems: 'center', gap: 6, background: C.bgWhite, border: `1px solid ${C.border}`, borderRadius: R.lg, padding: '5px 8px' }}>
              <span style={{ flex: 1, fontFamily: FONT.mono, fontSize: 11, color: C.textPrimary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {webdavUrl}
              </span>
              <button onClick={handleCopyWebdav} title="Скопировать URL" style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 0, display: 'flex', alignItems: 'center', color: copied ? C.successText : C.textMuted, flexShrink: 0 }}>
                {copied
                  ? <Check size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                  : <Copy size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                }
              </button>
            </div>
          }
        />
      </div>
    </div>
  );
}

// Полноформатное состояние ошибки листинга — для корня и мобильной папки,
// где панель занимает всю область и есть место под иконку/заголовок/кнопку.
// Два варианта: offline (нет связи) и error (сервер ответил 5xx и т.п.) — тексты
// разные, потому что лекарства разные (восстановить сеть vs посмотреть логи).
function FilesDirErrorState({ type, onRetry }: { type: 'offline' | 'error'; onRetry: () => void }) {
  const offline = type === 'offline';
  const accent = offline ? C.warningText : C.dangerText;
  const accentBg = offline ? C.warningBg : C.dangerBg;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', padding: '32px 16px 20px', gap: 14 }}>
      <div style={{
        width: 48, height: 48, borderRadius: 14,
        background: accentBg, color: accent,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
      }}>
        {offline
          ? <CloudOff size={ICON_SIZE.xl} strokeWidth={ICON_STROKE} />
          : <AlertTriangle size={ICON_SIZE.xl} strokeWidth={ICON_STROKE} />}
      </div>
      <div style={{ textAlign: 'center' }}>
        <div style={{
          fontFamily: FONT.serif, fontWeight: 500, fontSize: 18,
          color: C.textPrimary, letterSpacing: '-0.01em', marginBottom: 4,
        }}>
          {offline ? 'Нет связи' : 'Не удалось загрузить содержимое'}
        </div>
        <div style={{ fontSize: 12.5, color: C.textSecondary, lineHeight: 1.5 }}>
          {offline
            ? 'Проверьте подключение к серверу и попробуйте ещё раз'
            : 'Сервер ответил ошибкой. Попробуйте повторить запрос.'}
        </div>
      </div>
      <Button
        variant="secondary"
        size="md"
        leftIcon={<RefreshCw size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
        onClick={onRetry}
      >
        Повторить
      </Button>
    </div>
  );
}

// Компактная строка ошибки листинга внутри раскрытой папки дерева.
// Не ломает ритм списка: высота как у обычной строки (ROW_H=22), отступ по глубине.
function FilesInlineErrorRow({ depth, type, onRetry }: { depth: number; type: 'offline' | 'error'; onRetry: () => void }) {
  const offline = type === 'offline';
  const accent = offline ? C.warningText : C.dangerText;
  return (
    <div style={{
      display: 'flex', alignItems: 'center', gap: 6,
      paddingLeft: 8 + depth * INDENT, paddingRight: 8,
      height: ROW_H, fontSize: 12, color: accent, fontFamily: FONT.sans,
      boxSizing: 'border-box',
    }}>
      {offline
        ? <CloudOff size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
        : <AlertTriangle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
      <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {offline ? 'Нет связи' : 'Не удалось загрузить'}
      </span>
      <Button size="xs" variant="ghost" onClick={onRetry}>
        Повторить
      </Button>
    </div>
  );
}

// Иконки для контекстного меню — 16×16, currentColor, Lucide-style
function MI_Attach() {
  return <Paperclip size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />;
}
function MI_Download() {
  return <Download size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />;
}
function MI_Copy() {
  return <Copy size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />;
}
function MI_Context() {
  return <SquareStack size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />;
}
function MI_Check() {
  return <Check size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />;
}
function MI_BookPlus() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/>
      <path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/>
      <line x1="18" y1="7" x2="18" y2="13"/>
      <line x1="15" y1="10" x2="21" y2="10"/>
    </svg>
  );
}
function MI_BookMinus() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/>
      <path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/>
      <line x1="14" y1="10" x2="22" y2="10"/>
    </svg>
  );
}
function MI_Cloud() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z"/>
    </svg>
  );
}
function MI_Rename() {
  return <SquarePen size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />;
}
function MI_Move() {
  return <ArrowRight size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />;
}
function MI_Dossiers() {
  return <Lightbulb size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />;
}
function MI_Trash() {
  return <Trash2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />;
}
// Иконка «Новая заметка» в контекстном меню: лист с плюсом
function MI_NotePlus() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h5"/>
      <path d="M14 3v5h5"/>
      <path d="M17 14v6M14 17h6"/>
    </svg>
  );
}

// Иконка папки с плюсом
function FolderPlusIcon() {
  return <FolderPlus size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />;
}

interface ContextMenuState {
  x: number;
  y: number;
  entry: FileEntry;
}

// Плотность дерева — общая с «Документацией» (DocsPanel.ROW_H): панели стоят рядом
// в одной рельсе, и разная высота строки читалась бы как разный масштаб интерфейса.
// На тач-раскладке строка выше: 22px пальцем не попасть.
const ROW_H = 22;
const ROW_H_TOUCH = 40;
// Мобильная строка прохода по папкам (screens-project.md «files»): 56 — имя и
// вторая строка (размер файла), как в макете
const ROW_MOBILE = 56;
const INDENT = 12;   // отступ на уровень вложенности

// Размер второй строкой мобильной строки 56: «24 КБ», «1.5 МБ»
const formatSize = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} КБ`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
};

// Строка дерева — отдельный компонент ради СОБСТВЕННОГО состояния наведения.
// Пока hover жил в панели, каждое движение мыши перерисовывало весь список: в
// раскрытом дереве это сотни строк с инлайновыми стилями на каждый mousemove.
// Тот же приём, что у DocRow/FolderRow в «Документации».
interface FileRowProps {
  entry: FileEntry;
  depth: number;
  showPath: boolean;      // результаты поиска — второй строкой путь до файла
  mobileNav: boolean;     // мобильная навигация по папкам (вместо дерева)
  isMobile: boolean;
  alwaysShowIcons: boolean;
  online: boolean;
  active: boolean;
  expanded: boolean;
  loading: boolean;
  renaming: boolean;
  // Переименование и перенос мышью: нет маршрута files/rename (другое устройство) — строка их не предлагает
  canRename: boolean;
  // Офлайн-синхронизация (облачко): у «Мои файлы» личного чата её нет
  offlineSync: boolean;
  isDropTarget: boolean;
  dragging: boolean;
  pressing: boolean;
  flash: boolean;         // подсветка только что созданного файла
  syncState: 'direct' | 'inherited' | null;
  pendingDownload: boolean;
  folderSyncing: boolean;
  indexed: boolean;       // файл в базе знаний проекта
  indexing: boolean;
  noteCount: number;      // заметки с привязкой file: к этому файлу
  canAttach: boolean;
  renameValue: string;
  onRenameChange: (v: string) => void;
  onRenameCommit: () => void;
  onRenameCancel: () => void;
  onRenameBlur: () => void;
  onOpen: (entry: FileEntry) => void;
  onRename: (entry: FileEntry) => void;
  onContextMenu: (e: React.MouseEvent, entry: FileEntry) => void;
  onDragStart: (e: React.DragEvent, entry: FileEntry) => void;
  onDragOver: (e: React.DragEvent, entry: FileEntry) => void;
  onDragLeave: (e: React.DragEvent, entry: FileEntry) => void;
  onDrop: (e: React.DragEvent, entry: FileEntry) => void;
  onDragEnd: () => void;
  onTouchStart: (entry: FileEntry) => void;
  onTouchCancel: () => void;
  onTouchEndPreventDefault: () => boolean;
  onAttach: ((path: string) => void) | undefined;
  onToggleSync: (entry: FileEntry, e: React.MouseEvent) => void;
}

const FileRow = memo(function FileRow(p: FileRowProps) {
  const { entry, depth, isMobile, alwaysShowIcons, online } = p;
  const [hover, setHover] = useState(false);
  const touch = isMobile || alwaysShowIcons;
  // Ref инпута переименования держит сама строка: пока он приезжал пропом из
  // панели, react-hooks/refs считал доступом к рефу ЛЮБОЕ чтение пропсов строки
  const inputRef = useRef<HTMLInputElement | null>(null);
  const inlineRename = p.renaming && !touch;
  // Фокус и выделение имени БЕЗ расширения: правят обычно его, а не «.tsx»
  useEffect(() => {
    if (!inlineRename) return;
    const raf = requestAnimationFrame(() => {
      const input = inputRef.current;
      if (!input) return;
      input.focus();
      const dot = input.value.lastIndexOf('.');
      input.setSelectionRange(0, dot > 0 ? dot : input.value.length);
    });
    return () => cancelAnimationFrame(raf);
  }, [inlineRename]);
  const notesRoot = isNotesRoot(entry);
  const parentDir = p.showPath ? normPath(entry.path).split('/').slice(0, -1).join('/') : '';

  const rowBg = p.isDropTarget || p.active ? C.accentMuted
    : hover ? C.bgSelected
    : p.flash ? C.accentLight
    : notesRoot ? C.accentLight
    : 'transparent';
  // Десктоп: кластер иконок липнет к правому краю видимой области при горизонтальном скролле
  const stickyIcons = !isMobile;

  // Тоггл офлайн-синхронизации: состояние важнее наведения — залитое облачко
  // видно всегда, пустое проявляется под курсором (на тач-раскладке — постоянно)
  const syncControl = !p.offlineSync ? null : (() => {
    const btnStyle: React.CSSProperties = { background: 'none', border: 'none', cursor: 'pointer', padding: 0, display: 'flex', alignItems: 'center', flexShrink: 0 };
    if (p.pendingDownload || p.folderSyncing) {
      if (online && p.syncState === 'direct') {
        return <button onClick={e => p.onToggleSync(entry, e)} title="Отменить синхронизацию" style={btnStyle}><SyncSpinner /></button>;
      }
      return <span style={{ ...btnStyle, cursor: 'default' }} title="Загружается…"><SyncSpinner /></span>;
    }
    if (p.syncState === 'inherited') {
      return <span style={{ ...btnStyle, cursor: 'default' }} title="Синхронизируется (через папку/проект)"><CloudIcon variant="inherited" /></span>;
    }
    if (online) {
      if (p.syncState === 'direct') {
        return <button onClick={e => p.onToggleSync(entry, e)} title="Отключить синхронизацию" style={btnStyle}><CloudIcon variant="direct" /></button>;
      }
      if (touch || hover) {
        return <button onClick={e => p.onToggleSync(entry, e)} title="Синхронизировать для офлайна" style={btnStyle}><CloudIcon variant="idle" /></button>;
      }
      return null;
    }
    if (p.syncState === 'direct') {
      return <span style={{ ...btnStyle, cursor: 'default' }} title="Синхронизирован"><CloudIcon variant="direct" /></span>;
    }
    return null;
  })();

  return (
    <div
      data-testid={`file-row-${entry.path}`}
      draggable={!touch && !p.renaming && !notesRoot && p.canRename}
      onClick={() => { if (!p.renaming) p.onOpen(entry); }}
      onDoubleClick={!isMobile && !entry.isDirectory && p.canRename ? e => { e.stopPropagation(); p.onRename(entry); } : undefined}
      onContextMenu={e => p.onContextMenu(e, entry)}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onDragStart={!touch ? e => p.onDragStart(e, entry) : undefined}
      onDragOver={!touch && entry.isDirectory ? e => p.onDragOver(e, entry) : undefined}
      onDragLeave={!touch && entry.isDirectory ? e => p.onDragLeave(e, entry) : undefined}
      onDrop={!touch && entry.isDirectory ? e => p.onDrop(e, entry) : undefined}
      onDragEnd={!touch ? p.onDragEnd : undefined}
      onTouchStart={touch ? () => p.onTouchStart(entry) : undefined}
      onTouchEnd={touch ? e => { if (p.onTouchEndPreventDefault()) e.preventDefault(); p.onTouchCancel(); } : undefined}
      onTouchMove={touch ? p.onTouchCancel : undefined}
      onTouchCancel={touch ? p.onTouchCancel : undefined}
      style={{
        display: 'flex', alignItems: p.mobileNav || !isMobile ? 'center' : 'flex-start', gap: 5,
        paddingLeft: 8 + depth * INDENT, paddingRight: stickyIcons ? 0 : 8,
        paddingTop: touch && !p.mobileNav ? 9 : 1,
        paddingBottom: touch && !p.mobileNav ? 9 : 1,
        // Высота ЖЁСТКАЯ, а не минимальная: кнопки наведения (24) выше строки (22),
        // и на minHeight строка раздвигалась под курсором — список дёргался целиком.
        // Теперь кнопка выступает за кромку на пиксель, а строка стоит на месте.
        // Исключение — результаты поиска: там под именем идёт вторая строка с путём,
        // и в 22px они наезжали друг на друга.
        // Мобильный проход по папкам — строка 56 (макет «files»): имя и размер
        ...(p.mobileNav ? { height: ROW_MOBILE }
          : touch || p.showPath ? { minHeight: p.showPath && !touch ? 34 : ROW_H_TOUCH }
          : { height: ROW_H }),
        borderRadius: R.md, cursor: p.dragging ? 'grabbing' : 'pointer',
        width: '100%', boxSizing: 'border-box',
        opacity: p.dragging ? 0.4 : p.pressing ? 0.6 : 1,
        transform: p.pressing ? 'scale(0.98)' : 'none',
        background: rowBg,
        boxShadow: p.isDropTarget
          ? `inset 0 0 0 2px ${C.accent}`
          : p.active ? `inset 2px 0 0 ${C.accent}`
          : 'none',
        transition: 'background 0.1s, box-shadow 0.1s, opacity 0.1s, transform 0.1s',
      }}
    >
      {/* toggle-стрелка дерева — только десктоп/планшет. Chevron с поворотом вместо
          текстовых ▸/▾: шрифтовые глифы разной ширины дёргали строку при раскрытии */}
      {!p.mobileNav && (
        <span style={{ width: 12, flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', color: C.textMuted }}>
          {entry.isDirectory && (p.loading
            ? <span style={{ fontSize: 9, lineHeight: 1 }}>·</span>
            : <ChevronRight size={11} strokeWidth={ICON_STROKE}
                style={{ transform: p.expanded ? 'rotate(90deg)' : 'none', transition: 'transform .15s ease' }} />)}
        </span>
      )}
      {entry.isDirectory ? (
        <span style={{ flexShrink: 0, display: 'flex' }}>
          {notesRoot ? <NotesFolderIcon /> : <FolderIcon />}
        </span>
      ) : (
        <FileTypeTile name={entry.name} />
      )}
      <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1, paddingTop: isMobile && !p.mobileNav ? 3 : 0 }}>
        {/* Inline-редактирование только на десктопе; мобила/планшет → Modal */}
        {inlineRename ? (
          <input
            {...NO_AUTOFILL}
            ref={inputRef}
            value={p.renameValue}
            onChange={e => p.onRenameChange(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') { e.stopPropagation(); p.onRenameCommit(); }
              if (e.key === 'Escape') { e.stopPropagation(); p.onRenameCancel(); }
            }}
            onBlur={p.onRenameBlur}
            onClick={e => e.stopPropagation()}
            style={{
              fontFamily: "'JetBrains Mono', monospace",
              fontSize: FS.sm,
              fontWeight: entry.isDirectory ? 700 : 500,
              color: C.textHeading,
              background: C.bgWhite,
              border: `1.5px solid ${C.accent}`,
              borderRadius: 4,
              padding: '1px 4px',
              outline: 'none',
              width: '100%',
              boxSizing: 'border-box',
            }}
          />
        ) : (
          // Гарнитура, размер и цвет — как в строке «Документации»: панели стоят рядом
          // в одной рельсе, и разный шрифт читался бы как разный раздел. Выделяется
          // только выбранное (тёмный + 600), остальное — вторичным
          <span title={notesRoot ? 'Заметки (папка notes)' : entry.name} style={{
            fontFamily: FONT.sans,
            fontSize: FS.sm,
            lineHeight: 1.35,
            fontWeight: p.active || entry.isDirectory ? 600 : 400,
            color: notesRoot ? C.accent
              : (!entry.isDirectory && p.indexed) ? C.successText
              : p.active ? C.textHeading
              : C.textSecondary,
            // Имя одной строкой и на мобиле: перенос растягивал строку 56 до ~72 px
            // (макет «files» держит ритм списка), полное имя — в title
            whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
          }}>{notesRoot ? 'Заметки' : entry.name}</span>
        )}
        {/* Вторая строка мобильной строки 56: размер файла (макет «files»).
            У папок счётчика вложений в листинге нет — строка остаётся одиночной */}
        {p.mobileNav && !entry.isDirectory && entry.size != null && (
          <span style={{ fontFamily: FONT.mono, fontSize: 10.5, lineHeight: 1.2, color: C.textMuted }}>
            {formatSize(entry.size)}
          </span>
        )}
        {parentDir && (
          <span title={normPath(entry.path)} style={{
            fontFamily: "'JetBrains Mono', monospace", fontSize: 10, color: C.textMuted,
            whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
          }}>{parentDir}</span>
        )}
      </span>
      {/* Кластер правых иконок: на десктопе — sticky, не уезжает при горизонтальном скролле.
          Быстрых действий здесь ровно два — «прикрепить к чату» и офлайн-облачко: у них
          нет другого дешёвого пути. Переименование, удаление и знания живут в контекстном
          меню, где и были; шесть иконок в строке читались как приборная панель. */}
      <span style={{
        display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0,
        ...(stickyIcons ? {
          position: 'sticky' as const, right: 0,
          alignSelf: 'stretch',
          paddingLeft: 4, paddingRight: 8,
          // Прозрачный на невыделенной строке: собственный фон-заглушка выдавал бы
          // «хвост» справа, когда он не совпадает с фоном панели (та бывает и белой)
          background: rowBg,
          borderRadius: '0 8px 8px 0',
        } : {}),
      }}>
        {entry.isModified && <FileStatusBadge status="M" />}
        {entry.isNew && <FileStatusBadge status="A" />}
        {/* Индикатор базы знаний: спиннер во время индексации, книга — когда файл в ней.
            Управление (добавить/убрать) — в контекстном меню */}
        {!entry.isDirectory && p.indexing && (
          <span style={{ padding: 2, display: 'flex', alignItems: 'center', flexShrink: 0, color: C.successText }}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <style>{`@keyframes kb-spin{to{transform:rotate(360deg)}} .kb-spin{transform-origin:center;animation:kb-spin 0.8s linear infinite}`}</style>
              <circle className="kb-spin" cx="12" cy="12" r="9" strokeDasharray="40 20" />
            </svg>
          </span>
        )}
        {!entry.isDirectory && !p.indexing && p.indexed && (
          <span title="В базе знаний" style={{ padding: 2, display: 'flex', alignItems: 'center', flexShrink: 0, color: C.successText }}>
            <BookOpen size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          </span>
        )}
        {/* Заметки о файле (frontmatter file:) — только file:-привязки, doc-аннотации
            не считаются. Показывается и в мобильном дереве. Переход — из FileViewer */}
        {!entry.isDirectory && p.noteCount > 0 && (
          <span title={`Заметки о файле: ${p.noteCount}`} style={{ padding: 2, display: 'flex', alignItems: 'center', flexShrink: 0, color: C.info }}>
            <StickyNote size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          </span>
        )}
        {/* Прикрепить к чату — десктоп при наведении; на тач-раскладке через long-press */}
        {!entry.isDirectory && p.canAttach && p.onAttach && !touch && hover && (
          <IconButton
            size="xs"
            tone="accent"
            onClick={e => { e.stopPropagation(); p.onAttach!(entry.path); }}
            // «Прикрепить» — только про вложение (уедет с ближайшим сообщением);
            // «в контекст чата» — про постоянный материал. Прежняя подпись
            // «Добавить в чат» годилась обоим и путала их
            title="Прикрепить к чату"
          >
            <Paperclip size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          </IconButton>
        )}
        {syncControl}
        {/* Намёк «войти в папку» — только мобильная навигация */}
        {p.mobileNav && entry.isDirectory && <ChevronRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} color={C.textMuted} style={{ flexShrink: 0 }} />}
      </span>
    </div>
  );
});

// Гейт по матрице возможностей (ADR-016 §3.4): если у проекта выключена группа
// files (например, локальный с офлайн-устройством) — показываем причину, а не
// пустое дерево. Саму проверку локальности делает projectCapabilities.ts — здесь
// только матрица. У локального проекта дерево открывается через агента на этой машине, а с
// другого устройства — через ретранслятор, только на чтение; пока связи нет, DeviceAgentGate
// показывает состояние. Хуки дерева живут в
// FileExplorerBody, поэтому ранние выходы гейтов не ломают Rules of Hooks
export function FileExplorer(props: Props) {
  const fileGate = useProjectFeature(props.project, ProjectFeature.Files);
  if (!fileGate) {
    return <CapabilityUnavailable feature={ProjectFeature.Files} title="Файлы недоступны" reason={featureReason(props.project, ProjectFeature.Files)} />;
  }
  return <DeviceAgentGate project={props.project} relayTitle="Файлы недоступны"><FileExplorerBody {...props} /></DeviceAgentGate>;
}

function FileExplorerBody({ project, onOpenFile, activeFilePath, isMobile = false, alwaysShowIcons = false, onAddToKnowledge, onAddFolderToKnowledge, onRemoveFromKnowledge, indexedFileNames, indexingFiles, indexingFolders, onAttachToChat, onOpenDossiers, hidePanelTitle = false }: Props) {
  const online = useOnline();
  // Контрол записи рисуется, только если у проекта сейчас есть его маршрут: у агента — не все,
  // с другого устройства (ретранслятор) — ни одного. Список маршрутов — deviceAgentRoutes.ts
  const { route: filesRoute, can } = useProjectRoutes(project);
  // «Мои файлы» личного чата (ADR-040 Ф2-9): те же компоненты, маршруты — личные (features/files/personalFiles)
  const personalFiles = isPersonalFilesId(project.id);
  // Подписи корня: у личной панели корень — папка «Личное», у проекта — корень проекта
  const rootLabels = personalFiles ? PERSONAL_ROOT_LABELS : PROJECT_ROOT_LABELS;
  // Маршрут + право записи по роли (S2c-F4b): контрол записи есть, только если у проекта
  // есть маршрут И роль умеет эту дверь контента (contentRights.ts). Закрытый — ПРЯЧЕТ,
  // не отключён: решение живёт в одном месте, а не по каждому контролу.
  const canUpload = can('POST files/upload') && canWriteContent(project, 'file.upload');
  const canDownload = can('GET files/stream');
  const canToMarkdown = can('POST files/document/to-markdown') && canWriteContent(project, 'file.toMarkdown');
  const canCreateFile = can('POST files/create') && canWriteContent(project, 'file.create');
  const canMkdir = can('POST files/mkdir') && canWriteContent(project, 'file.mkdir');
  const canRename = can('POST files/rename') && canWriteContent(project, 'file.rename');
  const canDelete = can('DELETE files') && canWriteContent(project, 'file.delete');
  // Удаление папки — отдельная дверь ('dir.delete'): редактору закрыта на бэке, закрыта
  // и здесь. Удаление файла ('file.delete') — не удаление папки.
  const canDeleteDir = can('DELETE files') && canWriteContent(project, 'dir.delete');
  // Пункты заметок («Заметка»/«Новая заметка»/«Заметка о файле») — дверь 'note.create':
  // читателю скрыты, редактору и владельцу есть (S2c-F4k).
  const canNoteCreate = !personalFiles && canWriteContent(project, 'note.create');
  // Пункты картинок («Редактировать картинку»/«Нарисовать картинку») — дверь 'media.edit':
  // шлюзы медиа-редакторов на бэке под полным Write на проект (ImageEditScopeGate),
  // участник пишет через них 404 — скрыты и редактору, и читателю.
  const canMediaEdit = !personalFiles && canWriteContent(project, 'media.edit');
  const canCreate = canCreateFile || canMkdir || canUpload;
  const hasPanelHeader = useHasPanelHeader();
  // Правило автофокуса поля поиска (lib/listAutoFocus): на touch-устройстве поле не
  // забирает фокус при открытии панели — иначе клавиатура выезжает сама и закрывает
  // пол-экрана. На мобиле поле отрисовано всегда (см. строку поиска ниже), поэтому
  // без гейта autoFocus срабатывал бы при каждом открытии шторки.
  const searchShouldFocus = useListAutoFocus();
  const marks = useSyncMarks(project.id);
  // Гейт по подсистеме заметок: при выключенной — бейджи заметок у файлов и
  // пункт «Заметка» в меню создания пропадают. Хук вызываем всегда (Rules of
  // Hooks); под подсистемой результат всё равно пуст, потому что стор заметок
  // остаётся в дефолтном состоянии.
  const notesOn = useSubsystem('notes');
  // Вклады слота file-explorer-action (иконка vault + диалог новой заметки) —
  // ноль прямых импортов фичи Notes. Пусто у выключенной/незарегистрированной
  // подсистемы: тогда пункты меню заметок и диалог не показываются.
  const folderIconC = useSlotItem<FileExplorerFolderIconCtx>('file-explorer-action', 'folder-icon');
  const newNoteDialogC = useSlotItem<FileExplorerNoteDialogCtx>('file-explorer-action', 'new-note-dialog');
  // Привязки «файл → заметки» (frontmatter file:) — бейдж у файлов дерева
  const notesByFileRaw = useNotesByFile(project.id);
  const notesByFile = notesOn ? notesByFileRaw : new Map<string, never>();
  const initial = _explorerStore.get(project.id);
  const [dirCache, setDirCache] = useState<Map<string, FileEntry[]>>(() => initial?.dirCache ?? new Map());
  const [expanded, setExpanded] = useState<Set<string>>(() => initial?.expanded ?? new Set());
  const [mobileDir, setMobileDir] = useState<string>(() => initial?.mobileDir ?? '');
  // Мобильный список текущей папки (П4): отдельное состояние, а не чтение dirCache —
  // гонка «быстрый проход по двум папкам». Показ доверяет mobileList как есть:
  // сверка пути живёт в loadDir — устаревший ответ уже ушедшей папки там отбрасывается
  // и до этого состояния не доезжает. Фолбэк на кэш — первый кадр до эффекта восстановления.
  const [mobileList, setMobileList] = useState<{ path: string; entries: FileEntry[] } | null>(() => {
    const st = _explorerStore.get(project.id);
    const d = st?.mobileDir ?? '';
    const entries = st?.dirCache.get(d);
    return entries ? { path: d, entries } : null;
  });
  const mobileDirRef = useRef(mobileDir);
  mobileDirRef.current = mobileDir;
  const [loadingDirs, setLoadingDirs] = useState<Set<string>>(new Set());
  // Ошибка загрузки по пути: 'offline' (OfflineError) или 'error' (прочее).
  // Без неё loadDir, проглотивший throw через .catch(), выглядел как «пусто» —
  // и панель показывала «Проект пуст» при живых файлах в корне.
  const [dirErrors, setDirErrors] = useState<Map<string, 'offline' | 'error'>>(new Map());
  const inFlight = useRef(new Set<string>());
  const dirCacheRef = useRef(dirCache);
  useEffect(() => { dirCacheRef.current = dirCache; }, [dirCache]);

  const [sortMode, setSortMode] = useState<FileSortMode>(loadSortMode);
  // Меню шапки открываются по якорю кнопки: слот шапки лежит в карточке с transform,
  // и absolute-позиционирование уехало бы вместе с ней
  const [sortMenu, setSortMenu] = useState<DOMRect | null>(null);
  const [createMenu, setCreateMenu] = useState<DOMRect | null>(null);
  // Поиск разворачивается кнопкой-лупой: в узкой колонке поле не должно стоять
  // постоянной полосой ради действия, которое нужно изредка
  const [searchOpen, setSearchOpen] = useState(false);
  // Пока открыт любой попап панели, контролы шапки не гаснут: курсор ушёл на меню
  // (оно в портале), но кнопка, которой его открыли, обязана остаться на месте
  usePanelHeaderHold(!!sortMenu || !!createMenu || searchOpen);
  const changeSortMode = (m: FileSortMode) => {
    setSortMode(m);
    localStorage.setItem(SORT_MODE_KEY, m);
    setSortMenu(null);
  };

  // === Git: только фильтр «Только изменённые» в дереве. Сам Source Control —
  // отдельная панель «Изменения» (GitChangesRail): здесь дерево файлов и ничего
  // кроме него. ===
  const [onlyChanged, setOnlyChanged] = useState<boolean>(() => initial?.onlyChanged ?? false);
  const gitState = useGitState(project.id);
  // Ребёнок не опрашивает git панели: GitController без [ChildAllowed] (решение 77: git
  // у проекта-предмета выключен), и сам экран уже гасит ensureGit для кружка рельсы
  // (WorkspacePage). Панель — второй вызывающий, тот же гейт по Me.isChild (X-W4-37).
  const me = useMe();
  useEffect(() => { if (me.isChild) return; ensureGit(project.id); }, [project.id, me.isChild]);
  const isRepo = gitState.status?.isRepo ?? false;

  // Наборы изменённых путей из git-статуса: файлы + папки на пути к ним (для фильтра дерева)
  const changedSets = useMemo(() => {
    const s = gitState.status;
    if (!s?.isRepo) return null;
    const files = new Set<string>();
    const dirs = new Set<string>();
    for (const list of [s.staged, s.unstaged, s.untracked]) {
      for (const c of list) {
        const p = normPath(c.path).replace(/\/+$/, '');
        files.add(p);
        const i = p.lastIndexOf('/');
        let d = i < 0 ? '' : p.slice(0, i);
        while (d) {
          dirs.add(d);
          const j = d.lastIndexOf('/');
          d = j < 0 ? '' : d.slice(0, j);
        }
      }
    }
    return { files, dirs };
  }, [gitState.status]);

  // Фильтр активен только в git-репо: изменённый файл / папка на пути к изменению.
  // Обе проверки — по готовым множествам: dirs собраны из родителей изменённых
  // путей, а files покрывает untracked-папки, которые git отдаёт как «dir/» (хвостовой
  // слеш снят выше). Раньше для папок шёл линейный перебор всех изменённых файлов на
  // КАЖДУЮ строку дерева — O(строки × изменения) на каждый рендер.
  const passesChangedFilter = useCallback((entry: FileEntry): boolean => {
    if (entry.isModified || entry.isNew) return true;
    if (!changedSets) return false;
    const p = normPath(entry.path);
    return entry.isDirectory
      ? changedSets.dirs.has(p) || changedSets.files.has(p)
      : changedSets.files.has(p);
  }, [changedSets]);

  const [search, setSearch] = useState(() => initial?.search ?? '');
  const [searchResults, setSearchResults] = useState<FileEntry[] | null>(() => initial?.searchResults ?? null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [showCreateFile, setShowCreateFile] = useState(false);
  const [newFileName, setNewFileName] = useState('');
  // Создание диаграммы: тип + полное имя файла + ошибка (409/сеть) в модалке
  const [showCreateDiagram, setShowCreateDiagram] = useState(false);
  const [diagramKind, setDiagramKind] = useState<DiagramKind>('excalidraw');
  const [diagramName, setDiagramName] = useState(() => diagramFileName('excalidraw'));
  const [diagramError, setDiagramError] = useState<string | null>(null);
  const [createInDir, setCreateInDir] = useState(() => initial?.createInDir ?? '');
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const uploadInputRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const activeNorm = normPath(activeFilePath);

  // === Rename state ===
  const [renamingPath, setRenamingPath] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const renameCancelledRef = useRef(false);
  // Модальный диалог переименования — для мобилы/планшета (клавиатура не сбивает blur)
  const [showRenameModal, setShowRenameModal] = useState(false);
  const renameModalInputRef = useRef<HTMLInputElement>(null);

  // === Context menu state ===
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  // «В контекст чата» для строки под курсором (фича chat-context): третьей hover-иконки
  // в строке нет намеренно — кластер справа и так плотный, действие живёт в меню
  const ctxEntry = contextMenu && !contextMenu.entry.isDirectory ? contextMenu.entry : null;
  const chatContextBtn = useContextButton('file', ctxEntry?.path ?? null, ctxEntry?.name);
  // Контекст хода (ADR-023): «Работать с этой» и «В контекст» занимают место
  // прежних «В контекст чата» и «Редактировать картинку»
  const fileCtx = useFileContextMenu(project.id, ctxEntry?.path ?? null, online, () => setContextMenu(null));

  // === Delete confirm state ===
  const [deleteConfirm, setDeleteConfirm] = useState<FileEntry | null>(null);

  // === Create directory state ===
  const [showCreateDir, setShowCreateDir] = useState(false);
  const [newDirName, setNewDirName] = useState('');
  // Диалог «Новая заметка» из раздела файлов (folder — путь внутри vault;
  // file — «Заметка о файле»: привязка frontmatter file: к файлу вне vault)
  const [noteDialog, setNoteDialog] = useState<{ folder?: string; file?: string } | null>(null);

  // === Drag & drop state ===
  const [dragPath, setDragPath] = useState<string | null>(null);
  const [dragIsDir, setDragIsDir] = useState(false);   // тащим папку или файл (для правил vault)
  const [dropTarget, setDropTarget] = useState<string | null>(null);

  // === Long press для мобилы ===
  const longPressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [pressingPath, setPressingPath] = useState<string | null>(null);

  // === Flash-highlight для новосозданного файла ===
  const [newlyCreatedPath, setNewlyCreatedPath] = useState<string | null>(null);

  // === Move modal state ===
  const [showMoveModal, setShowMoveModal] = useState(false);
  const [movingEntry, setMovingEntry] = useState<FileEntry | null>(null);

  // === Трансформация в Markdown (markitdown) — выбор папки назначения ===
  const [mdEntry, setMdEntry] = useState<FileEntry | null>(null);
  const [mdEnhance, setMdEnhance] = useState(false);

  // === Редактор картинок: «Редактировать» у картинки, «Нарисовать картинку» у папки ===
  // Вход — вклад MF-модуля image-editor: нет модуля или флага — нет и пунктов. Картинка
  // открывается в последнем активном чате проекта (ADR-019), попапом «Редактор»
  const imageEditor = useSlotItem<never, ImageEditorOpenerApi>('image-editor', 'opener')?.action;
  const imageEditorOn = !!imageEditor;
  const openEditor = (target: ImageEditorOpenTarget) =>
    imageEditor?.open({ projectId: project.id, projectName: project.name, target, onShowInFiles: path => onOpenFile(path) });
  const doTransformMd = async (entry: FileEntry, targetDir: string | null) => {
    const enhance = mdEnhance;
    setMdEntry(null);
    beginAiBusy();
    try {
      const r = await api.files.toMarkdown(project.id, entry.path, targetDir, enhance);
      showToast('Трансформировано в Markdown', r.savedPath);
      const [dir] = splitPath(r.savedPath);
      await invalidateDir(dir);
    } catch {
      showToast('Ошибка', 'Не удалось трансформировать файл', 'info');
    } finally {
      endAiBusy();
    }
  };

  const loadDir = useCallback(async (path: string): Promise<FileEntry[] | undefined> => {
    if (inFlight.current.has(path)) return;
    inFlight.current.add(path);
    setLoadingDirs(prev => new Set(prev).add(path));
    try {
      const entries = await api.files.list(project.id, path);
      setDirCache(prev => new Map(prev).set(path, entries));
      // Сверка пути (П4, гонка): ответ ушедшей папки не затирает мобильный экран —
      // показ доверяет mobileList как есть, поэтому устаревший ответ отбрасывается
      // здесь, в единственном месте, куда он приезжает. Кэш при этом пополняется
      // для любого пути: он ключеван по пути, поздний ответ его не перетирает.
      if (mobileDirRef.current === path) setMobileList({ path, entries });
      // Успех — чистим прошлую ошибку для пути, если была
      setDirErrors(prev => {
        if (!prev.has(path)) return prev;
        const n = new Map(prev);
        n.delete(path);
        return n;
      });
      return entries;
    } catch (e) {
      // OfflineError (связь) отдельно от прочих сбоев сервера — тексты в UI разные
      setDirErrors(prev => new Map(prev).set(path, e instanceof OfflineError ? 'offline' : 'error'));
    } finally {
      inFlight.current.delete(path);
      setLoadingDirs(prev => { const n = new Set(prev); n.delete(path); return n; });
    }
  }, [project.id]);

  // Метки синхронизации и набор скачанных — механизм проекта: у личного псевдо-проекта
  // маршрута /projects/…/sync нет, безусловный вызов давал лишний 404 на каждый маунт
  // (дефект 6cdd1cf5). В личной панели контрол синхронизации не рисуется
  // (offlineSync={!personalFiles} ниже), метки ей не нужны.
  useEffect(() => {
    if (personalFiles) return;
    loadSyncMarks(project.id);
    loadDownloadedSet(project.id);
  }, [project.id]);

  useEffect(() => {
    return onFilesChanged(({ projectId, paths, full }) => {
      if (projectId !== project.id) return;
      if (full) {
        // Полная пересинхронизация (массовые изменения либо сбой watcher'а): paths пуст,
        // перезагружаем все уже загруженные папки — иначе список устаревает до F5
        for (const d of dirCacheRef.current.keys()) loadDir(d);
        return;
      }
      const dirs = new Set<string>();
      for (const raw of paths) {
        const p = raw.replace(/\\/g, '/');
        const i = p.lastIndexOf('/');
        dirs.add(i < 0 ? '' : p.slice(0, i));
      }
      for (const d of dirs) if (dirCacheRef.current.has(d)) loadDir(d);
    });
  }, [project.id, loadDir]);

  const mountedProjectRef = useRef<string | null>(null);
  useEffect(() => {
    if (mountedProjectRef.current === project.id) return;
    mountedProjectRef.current = project.id;
    inFlight.current.clear();
    const st = _explorerStore.get(project.id);
    if (st) {
      // Восстановление кэша проводника при смене проекта
      setDirCache(st.dirCache);
      setDirErrors(new Map());
      setExpanded(st.expanded);
      setMobileDir(st.mobileDir);
      const restored = st.dirCache.get(st.mobileDir);
      setMobileList(restored ? { path: st.mobileDir, entries: restored } : null);
      setCreateInDir(st.createInDir);
      setSearch(st.search);
      setSearchResults(st.searchResults);
      setOnlyChanged(st.onlyChanged ?? false);
      loadDir('');
      if (st.mobileDir) loadDir(st.mobileDir);
      // Пока проводник был размонтирован (пользователь на другой вкладке), листинги
      // восстановленных папок могли устареть: событие filesChanged доходит только до
      // смонтированного подписчика. Перезапрашиваем ВСЕ восстановленные папки (тот же
      // приём, что и при full=true-ресинке); повторные пути loadDir снимает через inFlight.
      for (const d of st.dirCache.keys()) loadDir(d);
    } else {
      setDirCache(new Map());
      setDirErrors(new Map());
      setExpanded(new Set());
      setMobileDir('');
      setMobileList(null);
      setCreateInDir('');
      setSearch('');
      setSearchResults(null);
      setOnlyChanged(false);
      loadDir('');
    }
  }, [project.id, loadDir]);

  useEffect(() => {
    _explorerStore.set(project.id, {
      dirCache, expanded, mobileDir, search, searchResults, createInDir, onlyChanged,
      scrollTop: scrollRef.current?.scrollTop ?? _explorerStore.get(project.id)?.scrollTop ?? 0,
    });
  }, [project.id, dirCache, expanded, mobileDir, search, searchResults, createInDir, onlyChanged]);

  useLayoutEffect(() => {
    const st = _explorerStore.get(project.id);
    if (scrollRef.current && st) scrollRef.current.scrollTop = st.scrollTop;
  }, [project.id]);

  const handleScroll = () => {
    const st = _explorerStore.get(project.id);
    if (st && scrollRef.current) st.scrollTop = scrollRef.current.scrollTop;
  };

  const invalidateDir = useCallback(async (path: string) => {
    inFlight.current.delete(path);
    setDirCache(prev => { const n = new Map(prev); n.delete(path); return n; });
    // Ошибка устарела — чистим, чтобы на экране не висела «Нет связи», пока идёт новый запрос
    setDirErrors(prev => {
      if (!prev.has(path)) return prev;
      const n = new Map(prev);
      n.delete(path);
      return n;
    });
    await loadDir(path);
  }, [loadDir]);

  // Читаем раскрытые папки через ref: клик по строке приходит из стабильного
  // колбэка (строка мемоизирована), и обычное замыкание отдало бы ему состояние
  // первого рендера — папка тогда только раскрывается и никогда не сворачивается
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;

  // Файл открыли извне дерева («Показать в дереве» у сохранённой картинки): раскрываем
  // папки до него, перечитываем его папку (файл может быть новым) и подсвечиваем строку.
  // Уже видимый файл (клик по строке) не трогаем. Панель, открытая вместе с файлом,
  // тоже показывает его: поэтому стартуем с пустого пути, а не с текущего
  const revealedRef = useRef('');
  useEffect(() => {
    if (activeNorm === revealedRef.current) return;
    revealedRef.current = activeNorm;
    if (!activeNorm || isMobile) return;
    const parts = activeNorm.split('/').slice(0, -1);
    const dirs = parts.map((_, i) => parts.slice(0, i + 1).join('/'));
    const parent = dirs[dirs.length - 1] ?? '';
    const listed = dirCacheRef.current.get(parent)?.some(e => normPath(e.path) === activeNorm);
    if (listed && dirs.every(d => expandedRef.current.has(d))) return;
    void (async () => {
      await Promise.all(dirs.slice(0, -1).filter(d => !dirCacheRef.current.has(d)).map(loadDir));
      await invalidateDir(parent);
      setExpanded(prev => { const n = new Set(prev); for (const d of dirs) n.add(d); return n; });
      setNewlyCreatedPath(activeNorm);
      setTimeout(() => setNewlyCreatedPath(null), 1500);
    })();
  }, [activeNorm, isMobile, loadDir, invalidateDir]);

  const handleToggleDir = async (entry: FileEntry) => {
    const { path } = entry;
    setCreateInDir(path);
    if (expandedRef.current.has(path)) {
      setExpanded(prev => { const n = new Set(prev); n.delete(path); return n; });
    } else {
      if (!dirCacheRef.current.has(path)) await loadDir(path);
      setExpanded(prev => new Set(prev).add(path));
    }
  };

  const enterMobileDir = async (path: string) => {
    setMobileDir(path);
    setCreateInDir(path);
    const cached = dirCacheRef.current.get(path);
    if (cached) {
      // Папка уже в кэше — список показывается сразу, запрос не идёт
      setMobileList({ path, entries: cached });
      return;
    }
    // Папка не в кэше: список снимается с экрана (скелет загрузки), ответ приедет
    // через loadDir — там сверка пути отбросит устаревший
    setMobileList(null);
    await loadDir(path);
  };

  const handleSearch = async (q: string) => {
    setSearch(q);
    if (!q.trim()) { setSearchResults(null); setSearchError(null); return; }
    try {
      const results = await api.files.search(project.id, q);
      setSearchResults(results);
      setSearchError(null);
    } catch (e) {
      setSearchResults([]);
      setSearchError(e instanceof OfflineError ? 'Поиск недоступен офлайн' : 'Не удалось выполнить поиск');
    }
  };

  const handleToggleSync = useCallback((entry: FileEntry, e: React.MouseEvent) => {
    e.stopPropagation();
    if (!online) return;
    toggleSyncMark(project.id, entry);
  }, [project.id, online]);

  const handleCreateFile = async () => {
    const path = createInDir ? `${createInDir}/${newFileName}` : newFileName;
    await api.files.createFile(project.id, path);
    touchNotesStore(path);
    setShowCreateFile(false);
    setNewFileName('');
    await invalidateDir(createInDir);
    if (createInDir) setExpanded(prev => new Set(prev).add(createInDir));
    setNewlyCreatedPath(normPath(path));
    setTimeout(() => setNewlyCreatedPath(null), 1500);
  };

  // Создание диаграммы из меню «+»: один запрос с шаблоном (атомарно — сбой не
  // оставляет пустой файл), 409 коллизии показываем в модалке не закрывая её.
  const handleCreateDiagram = async () => {
    const name = diagramName.trim();
    if (!name || name.includes('/')) { setDiagramError('Введите имя файла без слэшей'); return; }
    const path = createInDir ? `${createInDir}/${name}` : name;
    try {
      await api.files.createFile(project.id, path, DIAGRAM_META[diagramKind].template);
      setDiagramError(null);
      setShowCreateDiagram(false);
      touchNotesStore(path);
      await invalidateDir(createInDir);
      if (createInDir) setExpanded(prev => new Set(prev).add(createInDir));
      setNewlyCreatedPath(normPath(path));
      setTimeout(() => setNewlyCreatedPath(null), 1500);
      onOpenFile(path);
    } catch (e) {
      if (e instanceof OfflineError) setDiagramError('Создание недоступно офлайн');
      else if ((e as { status?: number } | null)?.status === 409) setDiagramError('Файл с таким именем уже существует');
      else setDiagramError('Не удалось создать файл');
    }
  };

  const handleCreateDir = async () => {
    if (!newDirName.trim()) return;
    const path = createInDir ? `${createInDir}/${newDirName.trim()}` : newDirName.trim();
    await api.files.mkdir(project.id, path);
    touchNotesStore(path);
    setShowCreateDir(false);
    setNewDirName('');
    await invalidateDir(createInDir);
    if (createInDir) setExpanded(prev => new Set(prev).add(createInDir));
  };

  const handleUploadFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const dir = isMobile ? mobileDir : createInDir;
    // В vault заметок грузим только .md/картинки — прочее отсеиваем с сообщением
    let files = Array.from(fileList);
    if (inNotesVault(dir)) {
      const rejected = files.filter(f => !allowedInNotes(f.name));
      files = files.filter(f => allowedInNotes(f.name));
      if (rejected.length) {
        setUploadError(`В заметки можно загружать только .md и изображения: ${rejected.map(f => f.name).join(', ')}`);
        if (files.length === 0) { if (uploadInputRef.current) uploadInputRef.current.value = ''; return; }
      }
    }
    setUploading(true);
    if (!inNotesVault(dir)) setUploadError(null);
    try {
      await Promise.all(files.map(f => api.files.upload(project.id, f, dir)));
      touchNotesStore(dir);
      await invalidateDir(dir);
      if (dir && !isMobile) setExpanded(prev => new Set(prev).add(dir));
    } catch (e) {
      setUploadError(e instanceof Error ? e.message : 'Ошибка загрузки');
    } finally {
      setUploading(false);
      if (uploadInputRef.current) uploadInputRef.current.value = '';
    }
  };

  // === Rename handlers ===
  // Фокусом inline-инпута заведует сама строка (FileRow): ref живёт там же, где поле.

  // Фокус и выделение имени без расширения для модального диалога (мобила/планшет).
  // Задержка 280мс на тач-устройствах — клавиатура выезжает ПОСЛЕ того, как модал
  // уже отрисован, иначе viewport-сдвиг от клавиатуры вызывает мигание.
  useEffect(() => {
    if (!showRenameModal) return;
    const delay = (isMobile || alwaysShowIcons) ? 280 : 0;
    let raf = 0;
    const timer = setTimeout(() => {
      raf = requestAnimationFrame(() => {
        const input = renameModalInputRef.current;
        if (!input) return;
        input.focus();
        const dotIdx = renameValue.lastIndexOf('.');
        const end = dotIdx > 0 ? dotIdx : renameValue.length;
        input.setSelectionRange(0, end);
      });
    }, delay);
    return () => { clearTimeout(timer); cancelAnimationFrame(raf); };
  }, [showRenameModal]); // eslint-disable-line react-hooks/exhaustive-deps

  const startRename = useCallback((entry: FileEntry) => {
    setContextMenu(null);
    setRenamingPath(entry.path);
    setRenameValue(entry.name);
    // На мобиле и планшете — модальный диалог, т.к. виртуальная клавиатура
    // вызывает blur на inline-input и сразу прерывает редактирование
    if (isMobile || alwaysShowIcons) setShowRenameModal(true);
  }, [isMobile, alwaysShowIcons]);

  const commitRename = useCallback(async () => {
    if (!renamingPath || !renameValue.trim()) {
      setRenamingPath(null);
      setRenameValue('');
      return;
    }
    const [parentDir, oldName] = splitPath(renamingPath);
    const newName = renameValue.trim();
    if (newName === oldName) {
      setRenamingPath(null);
      setRenameValue('');
      return;
    }
    const newPath = parentDir ? `${parentDir}/${newName}` : newName;
    // Переименование заметки notes/*.md → через notes-API, чтобы обновились
    // входящие [[ссылки]] (файловый rename их не трогает). Смена расширения на
    // не-.md / только регистра / отсутствие заметки в сторе → обычный rename.
    const isNotesMd = inNotesVault(renamingPath) && /\.md$/i.test(oldName);
    const newIsMd = /\.md$/i.test(newName);
    if (isNotesMd && newIsMd && newName.toLowerCase() !== oldName.toLowerCase()) {
      const rel = normPath(renamingPath).slice('notes/'.length);
      // Стор заметок в разделе файлов может быть не загружен → фолбэк на свежий список
      let note = getNotesSnapshot().find(n => n.source === project.id && normPath(n.path) === rel);
      if (!note) {
        try { note = (await api.notes.list()).find(n => n.source === project.id && normPath(n.path) === rel); } catch { /* оффлайн — обычный rename ниже */ }
      }
      if (note) {
        try {
          await api.notes.update(note.id, { title: newName.replace(/\.md$/i, '') });
          bumpNotes();
          setRenamingPath(null);
          setRenameValue('');
          await invalidateDir(parentDir);
          return;
        } catch { /* коллизия имени и т.п. — оставляем режим правки */ return; }
      }
    }
    try {
      await api.files.rename(project.id, renamingPath, newPath);
      touchNotesStore(renamingPath, newPath);
      setRenamingPath(null);
      setRenameValue('');
      await invalidateDir(parentDir);
    } catch {
      // оставляем режим редактирования при ошибке
    }
  }, [renamingPath, renameValue, project.id, invalidateDir]);

  const cancelRename = useCallback(() => {
    renameCancelledRef.current = true;
    setShowRenameModal(false);
    setRenamingPath(null);
    setRenameValue('');
  }, []);

  // Для модального диалога: закрываем модал до async-части commitRename
  const commitRenameModal = useCallback(async () => {
    setShowRenameModal(false);
    await commitRename();
  }, [commitRename]);

  // === Context menu handlers ===
  // Закрытие по клику вне обеспечивает сама оболочка меню: у ui/Menu своя подложка,
  // у Modal (мобильная шторка) — тоже. Свой document-listener на mousedown здесь
  // жил со времён самодельного попапа, где пункты срабатывали на onPointerDown.
  // С обычными MenuItem (onClick) он успевал закрыть меню ДО клика, и пункты
  // «Переименовать», «Переместить», «Удалить» просто не отрабатывали.

  const handleContextMenu = useCallback((e: React.MouseEvent, entry: FileEntry) => {
    e.preventDefault();
    e.stopPropagation();
    setContextMenu({ x: e.clientX, y: e.clientY, entry });
  }, []);

  // «Копировать Markdown» из контекстного меню — содержимое файла в буфер без открытия
  const copyMdFromTree = async (path: string) => {
    try {
      const r = await api.files.getContent(project.id, path);
      if (r.isBinary || r.content == null) { showToast('Не скопировано', 'Файл не текстовый'); return; }
      if (await copyMarkdown(r.content)) showToast('Скопировано', path.split('/').pop() ?? path);
    } catch {
      showToast('Не скопировано', 'Не удалось прочитать файл');
    }
  };

  // === Delete handler ===
  const handleDelete = useCallback(async (entry: FileEntry) => {
    const [parentDir] = splitPath(entry.path);
    try {
      await api.files.delete(project.id, entry.path);
      touchNotesStore(entry.path);
      setDeleteConfirm(null);
      await invalidateDir(parentDir);
    } catch {
      setDeleteConfirm(null);
    }
  }, [project.id, invalidateDir]);

  // === Drag & Drop handlers ===
  const isDropForbidden = useCallback((from: string, to: string) => {
    if (from === to) return true;
    if (normPath(to).startsWith(normPath(from) + '/')) return true;
    // нельзя бросить в ту же папку где уже лежит
    const [sourceParent] = splitPath(from);
    if (sourceParent === normPath(to)) return true;
    // правила vault заметок (тип файла / папки заметок)
    if (notesMoveBlocked(from, dragIsDir, to)) return true;
    return false;
  }, [dragIsDir]);

  const handleDragStart = useCallback((e: React.DragEvent, entry: FileEntry) => {
    setDragPath(entry.path);
    setDragIsDir(entry.isDirectory);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', entry.path);
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent, entry: FileEntry) => {
    if (!entry.isDirectory || !dragPath) return;
    if (isDropForbidden(dragPath, entry.path)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    setDropTarget(entry.path);
  }, [dragPath, isDropForbidden]);

  const handleDragLeave = useCallback((e: React.DragEvent, entry: FileEntry) => {
    if (entry.path !== dropTarget) return;
    if (!e.currentTarget.contains(e.relatedTarget as Node)) {
      setDropTarget(null);
    }
  }, [dropTarget]);

  const handleDrop = useCallback(async (e: React.DragEvent, targetEntry: FileEntry) => {
    e.preventDefault();
    setDropTarget(null);
    const dp = dragPath;
    setDragPath(null);
    if (!dp || !targetEntry.isDirectory) return;
    if (isDropForbidden(dp, targetEntry.path)) return;

    const [sourceParent, sourceName] = splitPath(dp);
    const targetPath = `${normPath(targetEntry.path)}/${sourceName}`;

    try {
      await api.files.rename(project.id, dp, targetPath);
      touchNotesStore(dp, targetPath);
      await Promise.all([
        invalidateDir(sourceParent),
        invalidateDir(targetEntry.path),
      ]);
    } catch {
      // тихо игнорируем ошибку перемещения
    }
  }, [dragPath, project.id, invalidateDir, isDropForbidden]);

  const handleDragEnd = useCallback(() => {
    setDragPath(null);
    setDragIsDir(false);
    setDropTarget(null);
  }, []);

  // === Move handler ===
  const handleMove = useCallback(async (entry: FileEntry, targetDir: string) => {
    const targetPath = targetDir ? `${normPath(targetDir)}/${entry.name}` : entry.name;
    const [sourceParent] = splitPath(entry.path);
    try {
      await api.files.rename(project.id, entry.path, targetPath);
      touchNotesStore(entry.path, targetPath);
      setShowMoveModal(false);
      setMovingEntry(null);
      await Promise.all([invalidateDir(sourceParent), invalidateDir(targetDir)]);
    } catch {
      // тихо игнорируем
    }
  }, [project.id, invalidateDir]);

  // Все загруженные папки (для диалога перемещения); notes показываем как «Заметки»
  const allDirs = useMemo(() => {
    const label = (p: string) => {
      const n = normPath(p);
      if (n === 'notes') return 'Заметки';
      return n.startsWith('notes/') ? 'Заметки/' + p.slice('notes/'.length) : p;
    };
    const dirs: Array<{ path: string; label: string }> = [{ path: '', label: rootLabels.list }];
    for (const [, entries] of dirCache) {
      for (const e of entries) {
        if (e.isDirectory) dirs.push({ path: e.path, label: label(e.path) });
      }
    }
    return dirs.sort((a, b) => a.path.localeCompare(b.path));
  }, [dirCache, rootLabels]);

  // === Long press (mobile) ===
  const handleTouchStart = useCallback((entry: FileEntry) => {
    if (longPressTimer.current) clearTimeout(longPressTimer.current);
    setPressingPath(entry.path);
    longPressTimer.current = setTimeout(() => {
      longPressTimer.current = null;
      if (navigator.vibrate) navigator.vibrate(10);
      setPressingPath(null);
      setContextMenu({ x: 0, y: 0, entry });
    }, 500);
  }, []);

  const handleTouchCancel = useCallback(() => {
    if (longPressTimer.current) {
      clearTimeout(longPressTimer.current);
      longPressTimer.current = null;
    }
    setPressingPath(null);
  }, []);

  const flatTree = useMemo((): TreeNode[] => {
    const filterChanged = onlyChanged && isRepo;
    const walk = (path: string, depth: number): TreeNode[] => {
      const entries = sortEntries(dirCache.get(path) ?? [], sortMode);
      const result: TreeNode[] = [];
      for (const entry of entries) {
        if (filterChanged && !passesChangedFilter(entry)) continue;
        result.push({ entry, depth });
        if (entry.isDirectory && expanded.has(entry.path)) {
          result.push(...walk(entry.path, depth + 1));
        }
      }
      // Раскрытая папка, листинг которой не загрузился — отдельная нода в ритме дерева.
      // Без неё такая папка выглядела бы как пустая: ни «Нет связи», ни «Повторить».
      // Корень ('') обрабатывается отдельно в JSX — здесь только вложенные.
      if (path !== '' && expanded.has(path) && dirErrors.has(path)) {
        result.push({ entry: null, depth: depth + 1, error: { type: dirErrors.get(path)!, path } });
      }
      return result;
    };
    return walk('', 0);
  }, [dirCache, expanded, sortMode, onlyChanged, isRepo, passesChangedFilter, dirErrors]);

  const rootLoading = !dirCache.has('') && loadingDirs.has('');

  const mobileEntries = useMemo((): FileEntry[] => {
    // Показ доверяет mobileList как есть (сверка пути — в loadDir): без этого
    // доверия мутация «без сверки пути» не краснела бы тестом гонки (П4)
    const entries = mobileList ? mobileList.entries : dirCache.get(mobileDir) ?? [];
    const sorted = sortEntries(entries, sortMode);
    return onlyChanged && isRepo ? sorted.filter(passesChangedFilter) : sorted;
  }, [mobileList, dirCache, mobileDir, sortMode, onlyChanged, isRepo, passesChangedFilter]);

  const mobileDirLoading = !dirCache.has(mobileDir) && loadingDirs.has(mobileDir);

  // Клик по строке: папка раскрывается (или открывается в мобильной навигации),
  // файл открывается в центре. Стабильная ссылка — иначе memo строки бесполезен
  const handleRowOpen = useCallback((entry: FileEntry) => {
    if (entry.isDirectory) {
      if (isMobile) void enterMobileDir(entry.path);
      else void handleToggleDir(entry);
    } else {
      onOpenFile(entry.path);
    }
    // handleToggleDir/enterMobileDir пересоздаются каждый рендер, но берут состояние
    // из ref-ов (expandedRef, dirCacheRef) — поэтому замороженный колбэк видит
    // актуальные данные, а строка остаётся мемоизированной
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isMobile, onOpenFile]);

  // Глубина пути: «src» → 1, «src/lib» → 2. Уровень сворачивания считаем по ней
  const depthOf = (p: string) => normPath(p).split('/').length;

  // Свернуть самый глубокий раскрытый уровень (каждое нажатие — на слой внутрь).
  // Приём и жест те же, что в панели «Изменения»
  const collapseOne = () => {
    let maxD = 0;
    for (const p of expanded) maxD = Math.max(maxD, depthOf(p));
    if (!maxD) return;
    setExpanded(prev => {
      const n = new Set(prev);
      for (const p of prev) if (depthOf(p) === maxD) n.delete(p);
      return n;
    });
  };

  // Развернуть следующий уровень: все ВИДИМЫЕ сейчас нераскрытые папки минимальной
  // глубины. Содержимое подгружаем заранее — иначе строки появятся пустыми
  const expandOne = async () => {
    const candidates: string[] = [];
    for (const [dir, entries] of dirCache) {
      // Содержимое папки видно, только если она сама раскрыта (или это корень)
      if (dir !== '' && !expanded.has(dir)) continue;
      for (const e of entries) if (e.isDirectory && !expanded.has(e.path)) candidates.push(e.path);
    }
    if (!candidates.length) return;
    const minD = Math.min(...candidates.map(depthOf));
    const toOpen = candidates.filter(p => depthOf(p) === minD);
    await Promise.all(toOpen.filter(p => !dirCache.has(p)).map(loadDir));
    setExpanded(prev => { const n = new Set(prev); for (const p of toOpen) n.add(p); return n; });
  };

  const handleRenameBlur = useCallback(() => {
    if (renameCancelledRef.current) { renameCancelledRef.current = false; return; }
    void commitRename();
  }, [commitRename]);

  // Долгое нажатие уже отработало → тап по строке не должен открывать файл
  const touchEndPreventDefault = useCallback(() => !longPressTimer.current, []);

  const renderFileRow = (entry: FileEntry, depth: number, showPath = false, mobileNav = false) => {
    const sstate = computeSyncState(marks, entry.path);
    return (
      <FileRow
        key={entry.path}
        entry={entry}
        depth={depth}
        showPath={showPath}
        mobileNav={mobileNav}
        isMobile={isMobile}
        alwaysShowIcons={alwaysShowIcons}
        online={online}
        active={!entry.isDirectory && activeNorm !== '' && normPath(entry.path) === activeNorm}
        expanded={expanded.has(entry.path)}
        loading={loadingDirs.has(entry.path)}
        renaming={renamingPath === entry.path}
        canRename={canRename}
        offlineSync={!personalFiles}
        isDropTarget={dropTarget === entry.path}
        dragging={dragPath === entry.path}
        pressing={pressingPath === entry.path}
        flash={normPath(entry.path) === newlyCreatedPath}
        syncState={sstate}
        pendingDownload={!entry.isDirectory && !!sstate && !isDownloaded(project.id, entry.path)}
        folderSyncing={entry.isDirectory && isSyncing(project.id, entry.path)}
        indexed={!!indexedFileNames?.has(entry.path)}
        indexing={!!indexingFiles?.has(entry.path)}
        noteCount={entry.isDirectory ? 0 : (notesByFile.get(normPath(entry.path))?.length ?? 0)}
        canAttach={!!onAttachToChat}
        renameValue={renameValue}
        onRenameChange={setRenameValue}
        onRenameCommit={commitRename}
        onRenameCancel={cancelRename}
        onRenameBlur={handleRenameBlur}
        onOpen={handleRowOpen}
        onRename={startRename}
        onContextMenu={handleContextMenu}
        onDragStart={handleDragStart}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        onDragEnd={handleDragEnd}
        onTouchStart={handleTouchStart}
        onTouchCancel={handleTouchCancel}
        onTouchEndPreventDefault={touchEndPreventDefault}
        onAttach={onAttachToChat}
        onToggleSync={handleToggleSync}
      />
    );
  };

  // === Контролы панели — в шапке карточки (PanelHeaderSlot) ===
  // Раньше они занимали четыре полосы над деревом: поле поиска, кнопка вида, ряд
  // «Новый файл / папка / загрузить» и строка-хинт целевой папки. В колонке 280px
  // это съедало треть высоты ради контролов, которые нужны изредка.
  const targetDir = isMobile ? mobileDir : createInDir;
  const inNotes = inNotesVault(targetDir);
  const sortTitle = (sortMode === 'name' ? 'Сортировка: по имени'
    : sortMode === 'date-desc' ? 'Сортировка: сначала новые'
    : 'Сортировка: сначала старые')
    + (onlyChanged && isRepo ? ' · Только изменённые' : '');

  const controls = (
    <>
      <IconButton
        size="xs"
        title={searchOpen ? 'Закрыть поиск' : 'Поиск по файлам'}
        active={searchOpen || search.length > 0}
        onClick={() => { if (searchOpen) { setSearchOpen(false); handleSearch(''); } else setSearchOpen(true); }}
      >
        <Search size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
      </IconButton>
      {/* Свернуть/развернуть на уровень — только в дереве (в мобильной навигации
          по папкам уровней нет) */}
      {!isMobile && (
        <>
          <IconButton size="xs" title="Свернуть на уровень" disabled={expanded.size === 0} onClick={collapseOne}>
            <FoldVertical size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          </IconButton>
          <IconButton size="xs" title="Развернуть на уровень" onClick={() => void expandOne()}>
            <UnfoldVertical size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          </IconButton>
        </>
      )}
      {/* Вид дерева: сортировка + фильтр «Только изменённые». Точка-индикатор
          показывает активный фильтр, когда меню закрыто */}
      <span style={{ position: 'relative', flexShrink: 0, display: 'inline-flex' }}>
        <IconButton
          size="xs"
          active={!!sortMenu}
          color={onlyChanged && isRepo ? C.accent : undefined}
          title={sortTitle}
          onClick={e => setSortMenu(sortMenu ? null : e.currentTarget.getBoundingClientRect())}
        >
          <ArrowDownWideNarrow size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
        </IconButton>
        {onlyChanged && isRepo && !sortMenu && (
          <span style={{ position: 'absolute', top: 1, right: 1, width: 5, height: 5, borderRadius: '50%', background: C.accent, pointerEvents: 'none' }} />
        )}
      </span>
    </>
  );

  // Главное действие панели — в ЗАКРЕПЛЁННОМ слоте: оно видно всегда, а не только
  // под курсором (как «+ Чат» и «+ Задача» у соседей). На пустом дереве иначе
  // непонятно, чем его наполнить
  const createControl = online && canCreate ? (
    <Button
      size="xs"
      variant="primary"
      leftIcon={<Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
      onClick={e => setCreateMenu(createMenu ? null : e.currentTarget.getBoundingClientRect())}
    >
      Новый
    </Button>
  ) : null;

  // Меню «вида» и «создать» — порталом по якорю кнопки
  const sortMenuEl = sortMenu && (
    <Menu anchor={sortMenu} minWidth={210} maxHeight={220} onClose={() => setSortMenu(null)}>
      <MenuItem icon={sortMode === 'name' ? <Check size={15} strokeWidth={2} /> : <></>} label="По имени" onClick={() => changeSortMode('name')} />
      <MenuItem icon={sortMode === 'date-desc' ? <Check size={15} strokeWidth={2} /> : <></>} label="Сначала новые" onClick={() => changeSortMode('date-desc')} />
      <MenuItem icon={sortMode === 'date-asc' ? <Check size={15} strokeWidth={2} /> : <></>} label="Сначала старые" onClick={() => changeSortMode('date-asc')} />
      {/* Подключение git живёт в панели «Изменения» — там, где им и пользуются;
          здесь остаётся только фильтр по дереву */}
      {isRepo && (
        <>
          <div style={{ height: 1, background: C.border, margin: '4px 6px' }} />
          <MenuItem
            icon={onlyChanged ? <Check size={15} strokeWidth={2} /> : <GitBranch size={15} strokeWidth={ICON_STROKE} />}
            label="Только изменённые"
            onClick={() => { setOnlyChanged(v => !v); setSortMenu(null); }}
          />
        </>
      )}
    </Menu>
  );

  const createMenuEl = createMenu && (
    <Menu anchor={createMenu} minWidth={230} maxHeight={240} onClose={() => setCreateMenu(null)}>
      {/* В vault заметок первым пунктом идёт заметка: обычный файл там тоже можно
          создать, но .md через notes-API получает бэклинки и попадает в граф.
          Подсистема выключена — заметки как формата не существует, пункт скрыт.
          Роль: читателю пункта нет ('note.create', canNoteCreate) */}
      {inNotes && notesOn && canNoteCreate && folderIconC && newNoteDialogC && (
        <MenuItem
          icon={folderIconC.render?.({ size: 15 })}
          label="Заметка"
          onClick={() => { setCreateMenu(null); setNoteDialog({ folder: noteFolderOf(targetDir) }); }}
        />
      )}
      {canCreateFile && <MenuItem
        icon={<Plus size={15} strokeWidth={ICON_STROKE} />}
        label="Файл"
        onClick={() => { setCreateMenu(null); if (isMobile) setCreateInDir(mobileDir); setShowCreateFile(true); }}
      />}
      {/* Диаграммы — файлы проекта: в vault заметок пункта нет */}
      {!inNotes && canCreateFile && (
        <MenuItem
          icon={<Workflow size={15} strokeWidth={ICON_STROKE} />}
          label="Диаграмма"
          onClick={() => { setCreateMenu(null); if (isMobile) setCreateInDir(mobileDir); setDiagramName(diagramFileName(diagramKind)); setDiagramError(null); setShowCreateDiagram(true); }}
        />
      )}
      {canMkdir && <MenuItem
        icon={<FolderPlusIcon />}
        label="Папка"
        onClick={() => { setCreateMenu(null); if (isMobile) setCreateInDir(mobileDir); setShowCreateDir(true); }}
      />}
      {canUpload && <MenuItem
        icon={uploading ? <span style={{ width: 14, height: 14, borderRadius: '50%', border: `2px solid ${C.track}`, borderTopColor: C.accent, animation: 'spin 0.6s linear infinite', display: 'inline-block' }} /> : <Upload size={15} strokeWidth={ICON_STROKE} />}
        label={uploading ? 'Загружаю…' : 'Загрузить файлы'}
        disabled={uploading}
        onClick={() => { setCreateMenu(null); uploadInputRef.current?.click(); }}
      />}
      {/* Куда попадёт созданное — подписью в подвале меню, а не отдельной строкой
          под тулбаром: вопрос возникает ровно в момент создания. Целевая папка —
          последняя, которую открыли в дереве, и вернуться в корень иначе было
          нечем: приходилось искать корневую строку и щёлкать по ней */}
      <div style={{ borderTop: `1px solid ${C.border}`, margin: '4px 0 0', padding: '6px 10px 2px', display: 'flex', alignItems: 'center', gap: 6 }}>
        <span style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0, flex: 1, fontSize: 11, color: C.textMuted, fontFamily: FONT.mono }}>
          <Folder size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          <span title={targetDir} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {targetDir ? notesDisplayPath(targetDir) : rootLabels.short}
          </span>
        </span>
        {/* Кнопка остаётся в потоке и в корне — просто прячется. Убирать её совсем
            значит менять ширину подвала, и меню дёргалось в размере под курсором */}
        <button
          onClick={() => { setCreateInDir(''); if (isMobile) setMobileDir(''); }}
          title={rootLabels.inRootAction}
          style={{
            flexShrink: 0, border: 'none', background: 'none',
            cursor: targetDir ? 'pointer' : 'default',
            visibility: targetDir ? 'visible' : 'hidden',
            pointerEvents: targetDir ? 'auto' : 'none',
            padding: '2px 4px', fontSize: 11, color: C.accent, fontFamily: FONT.sans,
          }}
        >
          в корень
        </button>
      </div>
    </Menu>
  );

  return (
    // minHeight:0 — см. SessionList: при fill=false в drawer'е контентная зона
    // PanelShell имеет auto-высоту, и без обнуления min-height flex-элемент
    // растёт до высоты контента и не сжимается; overflow:auto у скролл-дива
    // не срабатывает, потому что нет переполнения.
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      {/* Шапки может не быть (мобильная вкладка сайдбара) — тогда те же контролы
          рисуются своей строкой в теле панели */}
      {hasPanelHeader
        ? <>
            <PanelHeaderSlot>{controls}</PanelHeaderSlot>
            {createControl && <PanelHeaderSlot pinned>{createControl}</PanelHeaderSlot>}
          </>
        : (
          <div style={{ flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 6, padding: '6px 12px 8px' }}>
            {controls}
            {createControl}
          </div>
        )}
      {sortMenuEl}
      {createMenuEl}

      {/* Скрытый input загрузки — его открывает пункт меню «Загрузить файлы» */}
      <input
        ref={uploadInputRef}
        type="file"
        multiple
        disabled={uploading}
        style={{ display: 'none' }}
        onChange={e => handleUploadFiles(e.target.files)}
      />

      {/* Путь сверху (screens-project.md «files»): «на уровень вверх» и путь
          моноширинным. Глубокого дерева с отступами нет — проход по папкам;
          на уровень вверх в корне неактивна. Хвост R-P4 п.4: isMobile передаётся
          явно — тач-цель 40 (TB.iconHitMobile) не зависит от эвристики ширины окна
          внутри IconButton (useIsMobile) */}
      {isMobile && searchResults === null && (
        // Крошка — часть тела FileExplorer. Заголовок панели «Файлы» рисует общая шапка
        // шторки (ProjectPanelSheet → MobileSheet); свой дубль в теле — только когда
        // шторки нет (hidePanelTitle=false: мобильный сайдбар). Крошка идёт от корня:
        // «Файлы» в корне, «Файлы / docs / …» внутри; кнопка «на уровень вверх» —
        // тач-цель 40 (isMobile → TB.iconHitMobile)
        <div style={{ flexShrink: 0, padding: '4px 12px 6px' }}>
          {!hidePanelTitle && (
            <div
              data-testid="files-sheet-title"
              style={{
                fontFamily: FONT.serif, fontSize: FS.xl, fontWeight: 700,
                color: C.textHeading, lineHeight: 1.2,
              }}
            >
              Файлы
            </div>
          )}
          <div style={{ display: 'flex', alignItems: 'center', gap: 2, marginTop: 2 }}>
            <IconButton
              size="sm"
              isMobile
              title="На уровень вверх"
              disabled={mobileDir === ''}
              onClick={() => {
                const i = mobileDir.lastIndexOf('/');
                void enterMobileDir(i < 0 ? '' : mobileDir.slice(0, i));
              }}
            >
              <ArrowUp size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
            </IconButton>
            <span
              data-testid="files-crumb"
              title={mobileDir ? mobileDir.split('/').join(' / ') : 'Файлы'}
              style={{
                flex: 1, minWidth: 0, fontFamily: FONT.mono, fontSize: 12.5,
                color: C.textSecondary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
              }}
            >
              {['Файлы', ...mobileDir.split('/').filter(Boolean)].join(' / ')}
            </span>
          </div>
        </div>
      )}

      {/* Поиск файла: на мобиле поле постоянное (макет «files» — top панели),
          на десктопе разворачивается кнопкой-лупой в шапке */}
      {(searchOpen || isMobile) && (
        <div style={{
          flexShrink: 0, display: 'flex', alignItems: 'center', gap: SP.xs,
          padding: `${SP.xs}px ${SP.md}px ${SP.sm}px`, borderBottom: `1px solid ${C.border}`,
        }}>
          <div style={{ position: 'relative', flex: 1, minWidth: 0 }}>
            <Search size={ICON_SIZE.xs} strokeWidth={ICON_STROKE}
              style={{ position: 'absolute', left: SP.sm, top: '50%', transform: 'translateY(-50%)', color: C.textMuted, pointerEvents: 'none' }} />
            <TextField
              type="search"
              value={search}
              onChange={handleSearch}
              placeholder="Поиск по файлам"
              autoFocus={searchShouldFocus}
              style={{ height: isMobile ? 40 : 30, fontSize: FS.sm, paddingLeft: 28 }}
            />
          </div>
          {/* Хвост R-P4 п.5: на мобиле поле постоянное (условие выше — isMobile),
              кнопка закрытия на него не действует — скрыта на мобиле; на десктопе
              сворачивает поле, открытое кнопкой-лупой */}
          {!isMobile && (
            <IconButton size="sm" title="Закрыть поиск (Esc)" onClick={() => { handleSearch(''); setSearchOpen(false); }}>
              <X size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
            </IconButton>
          )}
        </div>
      )}
      {uploadError && (
        <div style={{ padding: '0 12px 6px', fontSize: 12, color: C.dangerText, fontFamily: FONT.sans, flexShrink: 0 }}>{uploadError}</div>
      )}

      {/* Tree / список папки / результаты поиска */}
      {/* Дерево: сверху воздух, чтобы первая строка не липла к кромке шапки.
          minHeight:0 — см. комментарий у внешнего div'а: без него скролл не
          появляется в drawer'е с одной короткой панелью (fill=false). */}
      <div ref={scrollRef} onScroll={handleScroll} style={{ flex: 1, minHeight: 0, overflowX: isMobile ? 'hidden' : 'auto', overflowY: 'auto', padding: `${SP.sm}px 4px 12px` }}>
        {searchResults !== null ? (
          searchResults.length === 0 ? (
            <EmptyState
              icon={<Search size={ICON_SIZE.xl} strokeWidth={ICON_STROKE} />}
              title={searchError ?? 'Ничего не найдено'}
              subtitle={searchError ? 'Подключитесь к серверу, чтобы искать файлы' : `Нет файлов по запросу «${search}»`}
            />
          ) : (
            searchResults.map(entry => renderFileRow(entry, 0, true))
          )
        ) : isMobile ? (
          mobileDirLoading ? (
            // Скелеты 56 (макет «files», состояние загрузки) — шесть строк ритма списка
            <div aria-label="Загрузка" style={{ padding: '4px 8px' }}>
              {Array.from({ length: 6 }, (_, i) => (
                <div key={i} style={{ height: ROW_MOBILE, display: 'flex', alignItems: 'center' }}>
                  <SkeletonRow lines={2} isMobile />
                </div>
              ))}
            </div>
          ) : dirErrors.has(mobileDir) && !dirCache.has(mobileDir) ? (
            // Мобильная папка не загрузилась — error вместо «Папка пуста».
            // Не сносим уже отрисованные данные, если они в кэше (фоновый фейл reload через SignalR)
            <FilesDirErrorState type={dirErrors.get(mobileDir)!} onRetry={() => invalidateDir(mobileDir)} />
          ) : mobileEntries.length === 0 ? (
            onlyChanged && isRepo ? (
              <EmptyState
                icon={<GitBranch size={ICON_SIZE.xl} strokeWidth={ICON_STROKE} />}
                title="Нет изменённых файлов"
                subtitle="Активен фильтр «Только изменённые»"
              />
            ) : mobileDir === '' ? <FilesRootEmptyState personal={personalFiles} labels={rootLabels} onCreateFile={online ? () => { setCreateInDir(mobileDir); setShowCreateFile(true); } : undefined} /> : (
              <EmptyState
                icon={<Folder size={ICON_SIZE.xl} strokeWidth={ICON_STROKE} />}
                title="Папка пуста"
                subtitle="Здесь пока нет файлов"
              />
            )
          ) : (
            mobileEntries.map(entry => renderFileRow(entry, 0, false, true))
          )
        ) : rootLoading ? (
          <div style={{ padding: '24px 12px', color: C.textMuted, fontSize: 13, textAlign: 'center', fontFamily: FONT.mono }}>Загрузка…</div>
        ) : dirErrors.has('') && !dirCache.has('') ? (
          // Корень не загрузился — показываем ошибку с «Повторить», а не «Проект пуст».
          // Но только пока в кэше пусто: фоновая перезагрузка через SignalR может моргнуть
          // на сети и не должна сносить уже отрисованные данные
          <FilesDirErrorState type={dirErrors.get('')!} onRetry={() => invalidateDir('')} />
        ) : flatTree.length === 0 ? (
          onlyChanged && isRepo ? (
            <EmptyState
              icon={<GitBranch size={ICON_SIZE.xl} strokeWidth={ICON_STROKE} />}
              title="Нет изменённых файлов"
              subtitle="Активен фильтр «Только изменённые»"
            />
          ) : (
            <FilesRootEmptyState personal={personalFiles} labels={rootLabels} onCreateFile={online ? () => { setCreateInDir(''); setShowCreateFile(true); } : undefined} />
          )
        ) : (
          // width: max-content — строки растягиваются под самое длинное имя,
          // контейнер даёт горизонтальный скролл вместо обрезания
          <div style={{ minWidth: '100%', width: 'max-content' }}>
            {flatTree.map((node) => {
              if (node.error) {
                const err = node.error;
                return <FilesInlineErrorRow key={`err:${err.path}`} depth={node.depth} type={err.type} onRetry={() => invalidateDir(err.path)} />;
              }
              return renderFileRow(node.entry!, node.depth);
            })}
          </div>
        )}
      </div>

      {/* === Модальный диалог переименования (мобила/планшет) === */}
      {showRenameModal && renamingPath && (() => {
        const [, oldName] = splitPath(renamingPath);
        const isDir = dirCache.get(splitPath(renamingPath)[0])?.find(e => e.path === renamingPath)?.isDirectory ?? false;
        return (
          <Modal
            width={MODAL_W.form}
            onClose={cancelRename}
            title={isDir ? 'Переименовать папку' : 'Переименовать файл'}
            subtitle={<span style={{ fontFamily: FONT.mono, color: C.textPrimary }}>{oldName}</span>}
            footer={
              <ModalActions
                confirmLabel="Переименовать"
                onConfirm={commitRenameModal}
                confirmDisabled={!renameValue.trim() || renameValue.trim() === oldName}
                onCancel={cancelRename}
              />
            }
          >
            <input
              {...NO_AUTOFILL}
              ref={renameModalInputRef}
              value={renameValue}
              onChange={e => setRenameValue(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter') commitRenameModal();
                if (e.key === 'Escape') cancelRename();
              }}
              style={{
                fontFamily: "'JetBrains Mono', monospace",
                fontSize: 14,
                color: C.textHeading,
                background: C.bgWhite,
                border: `1.5px solid ${C.accent}`,
                borderRadius: 6,
                padding: '10px 12px',
                outline: 'none',
                width: '100%',
                boxSizing: 'border-box',
              }}
            />
          </Modal>
        );
      })()}

      {/* === Диалог создания файла === */}
      {showCreateFile && (
        <Modal
          width={MODAL_W.form}
          onClose={() => setShowCreateFile(false)}
          title="Новый файл"
          subtitle={
            createInDir
              ? <>В папке <span style={{ fontFamily: FONT.mono, color: C.textPrimary }}>{createInDir}/</span></>
              : rootLabels.inRoot
          }
          footer={
            <ModalActions
              confirmLabel="Создать"
              onConfirm={handleCreateFile}
              confirmDisabled={!newFileName.trim()}
              onCancel={() => setShowCreateFile(false)}
            />
          }
        >
          <TextField
            value={newFileName}
            onChange={setNewFileName}
            placeholder="name.py"
            mono
            autoFocus
            onEnter={handleCreateFile}
          />
        </Modal>
      )}

      {/* === Диалог создания диаграммы === */}
      {showCreateDiagram && (
        <Modal
          width={MODAL_W.form}
          onClose={() => setShowCreateDiagram(false)}
          title="Новая диаграмма"
          subtitle={
            createInDir
              ? <>В папке <span style={{ fontFamily: FONT.mono, color: C.textPrimary }}>{createInDir}/</span></>
              : rootLabels.inRoot
          }
          footer={
            <ModalActions
              confirmLabel="Создать"
              onConfirm={handleCreateDiagram}
              confirmDisabled={!diagramName.trim()}
              onCancel={() => setShowCreateDiagram(false)}
            />
          }
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <SegmentedControl
              value={diagramKind}
              options={DIAGRAM_KINDS.map(k => ({ value: k, label: DIAGRAM_META[k].label }))}
              onChange={k => { setDiagramKind(k); setDiagramName(prev => retargetDiagramExt(prev, k)); }}
            />
            <div style={{ fontSize: 12.5, color: C.textMuted }}>{DIAGRAM_META[diagramKind].hint}</div>
            <TextField
              value={diagramName}
              onChange={v => setDiagramName(v)}
              placeholder={diagramFileName(diagramKind)}
              mono
              autoFocus
              onEnter={handleCreateDiagram}
            />
            {diagramError && (
              <div style={{ fontSize: 12.5, color: C.dangerText }}>{diagramError}</div>
            )}
          </div>
        </Modal>
      )}

      {/* === Диалог создания папки === */}
      {showCreateDir && (
        <Modal
          width={MODAL_W.form}
          onClose={() => setShowCreateDir(false)}
          title="Новая папка"
          subtitle={
            createInDir
              ? <>В папке <span style={{ fontFamily: FONT.mono, color: C.textPrimary }}>{createInDir}/</span></>
              : rootLabels.inRoot
          }
          footer={
            <ModalActions
              confirmLabel="Создать"
              onConfirm={handleCreateDir}
              confirmDisabled={!newDirName.trim()}
              onCancel={() => { setShowCreateDir(false); setNewDirName(''); }}
            />
          }
        >
          <TextField
            value={newDirName}
            onChange={setNewDirName}
            placeholder="my-folder"
            mono
            autoFocus
            onEnter={handleCreateDir}
          />
        </Modal>
      )}

      {/* === Диалог подтверждения удаления === */}
      {deleteConfirm && (
        <Modal
          width={MODAL_W.form}
          onClose={() => setDeleteConfirm(null)}
          title={deleteConfirm.isDirectory ? 'Удалить папку' : 'Удалить файл'}
          subtitle={
            <>
              <span style={{ fontFamily: FONT.mono, color: C.textPrimary }}>{deleteConfirm.name}</span>
              {deleteConfirm.isDirectory && <span style={{ color: C.danger }}> со всем содержимым</span>}
            </>
          }
          footer={
            <ModalActions
              confirmLabel="Удалить"
              confirmVariant="danger"
              onConfirm={() => handleDelete(deleteConfirm)}
              onCancel={() => setDeleteConfirm(null)}
            />
          }
        >
          <div style={{ fontSize: 13, color: C.textSecondary, fontFamily: FONT.sans }}>
            Это действие необратимо.
          </div>
        </Modal>
      )}

      {/* === Диалог перемещения === */}
      {showMoveModal && movingEntry && (
        <MoveDialog
          entry={movingEntry}
          allDirs={allDirs}
          onMove={handleMove}
          onClose={() => { setShowMoveModal(false); setMovingEntry(null); }}
        />
      )}

      {/* === Трансформация в Markdown: выбор папки назначения === */}
      {mdEntry && (() => {
        const [mdParent] = splitPath(mdEntry.path);
        const folderBtn: React.CSSProperties = {
          display: 'flex', alignItems: 'center', gap: 8, padding: '9px 8px', background: 'none',
          border: 'none', cursor: 'pointer', borderRadius: R.md, textAlign: 'left',
          fontFamily: FONT.mono, fontSize: 12.5, color: C.textPrimary, width: '100%',
        };
        return (
          <Modal
            width={MODAL_W.form}
            onClose={() => setMdEntry(null)}
            title={`В Markdown: ${mdEntry.name}`}
            subtitle="Куда сохранить .md — рядом с файлом или в другую папку"
          >
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 4px 10px', cursor: 'pointer', fontFamily: FONT.sans, fontSize: 12.5, color: C.textSecondary }}>
              <input type="checkbox" checked={mdEnhance} onChange={e => setMdEnhance(e.target.checked)} />
              Восстановить разметку (ИИ): заголовки, списки — полезно для PDF
            </label>
            <div style={{ maxHeight: 340, overflow: 'auto', display: 'flex', flexDirection: 'column', gap: 2, margin: '0 -4px' }}>
              <button
                onPointerDown={e => { e.stopPropagation(); void doTransformMd(mdEntry, null); }}
                style={{ ...folderBtn, background: C.bgInset, fontFamily: FONT.sans, fontWeight: 600, fontSize: 13 }}
              >
                <span style={{ flexShrink: 0, display: 'flex' }}><FolderIcon /></span>
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  Рядом с файлом{mdParent ? ` · ${mdParent}` : ''}
                </span>
              </button>
              {allDirs.map(d => (
                <button
                  key={d.path}
                  onPointerDown={e => { e.stopPropagation(); void doTransformMd(mdEntry, d.path); }}
                  style={folderBtn}
                  onMouseEnter={e => { (e.currentTarget as HTMLButtonElement).style.background = C.bgInset; }}
                  onMouseLeave={e => { (e.currentTarget as HTMLButtonElement).style.background = 'none'; }}
                >
                  <span style={{ flexShrink: 0, display: 'flex' }}><FolderIcon /></span>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.label}</span>
                </button>
              ))}
            </div>
          </Modal>
        );
      })()}

      {/* === Контекстное меню === */}
      {/* Состав пунктов один и тот же для мыши и пальца — различается только оболочка:
          на десктопе ui/Menu по якорю-точке курсора, на мобиле Modal (он сам
          показывает себя шторкой снизу). Раньше здесь были две самодельные
          конструкции: div position:fixed и рукописный bottom-sheet. */}
      {contextMenu && (() => {
        const { entry } = contextMenu;
        const sstate = computeSyncState(marks, entry.path);
        const close = () => setContextMenu(null);
        const canToggleOffline = online && !personalFiles && sstate !== 'inherited';
        const isKb = indexedFileNames?.has(entry.path);

        const items: ReactNode[] = [];
        const add = (cond: unknown, node: ReactNode) => { if (cond) items.push(node); };
        const sep = (key: string) => items.push(<div key={key} style={{ height: 1, background: C.border, margin: '4px 6px' }} />);

        add(entry.isDirectory && inNotesVault(entry.path) && canNoteCreate && newNoteDialogC,
          <MenuItem key="note" icon={<MI_NotePlus />} label="Новая заметка" onClick={() => { close(); setNoteDialog({ folder: noteFolderOf(entry.path) }); }} />);
        // Контекст чата — первым: он про «материал живёт у чата», вложение ниже —
        // про «уедет с ближайшим сообщением». В контексте пункт превращается
        // в «Убрать» с галочкой (приём соседних «Убрать из офлайна»/«Удалить из знаний»)
        fileCtx.items.forEach(node => items.push(node));
        add(chatContextBtn.available && !fileCtx.on,
          <MenuItem key="chat-context" icon={chatContextBtn.inContext ? <MI_Check /> : <MI_Context />}
            label={chatContextBtn.title} onClick={() => { close(); chatContextBtn.toggle(); }} />);
        // Медиа-пункты — под дверью 'media.edit' (закрыта редактору и читателю: бэковый
        // шлюз под полным Write), поэтому canMediaEdit здесь обязателен
        add(imageEditorOn && online && canMediaEdit && !entry.isDirectory && !fileCtx.on && imageEditor?.isEditable(entry.path),
          <MenuItem key="image-edit" icon={<Pencil size={15} strokeWidth={ICON_STROKE} />} label="Редактировать картинку"
            onClick={() => { close(); openEditor({ kind: 'edit', path: entry.path }); }} />);
        add(imageEditorOn && online && canMediaEdit && entry.isDirectory && !inNotesVault(entry.path),
          <MenuItem key="image-create" icon={<Sparkles size={15} strokeWidth={ICON_STROKE} />} label="Нарисовать картинку"
            onClick={() => { close(); openEditor({ kind: 'create', folder: entry.path }); }} />);
        add(!entry.isDirectory && onAttachToChat,
          <MenuItem key="attach" icon={<MI_Attach />} label="Прикрепить к чату" onClick={() => { close(); onAttachToChat!(entry.path); }} />);
        add(!entry.isDirectory && online && !personalFiles && canDownload,
          <MenuItem key="download" icon={<MI_Download />} label="Скачать" onClick={() => {
            close();
            downloadProjectFile(project.id, entry.path, filesRoute === 'agent').catch(() => showToast('Не удалось скачать файл', entry.name, 'error'));
          }} />);
        // Архив папки собирает только сервер: у локального проекта и с другого устройства пункта нет.
        // Виртуальную папку «Заметки» не пакуем — её содержимое живёт не только в notes/ проекта
        add(entry.isDirectory && online && !personalFiles && can('GET files/zip') && !isNotesRoot(entry),
          <MenuItem key="download-zip" icon={<MI_Download />} label="Скачать архивом" onClick={() => {
            close();
            showToast('Собираю архив…', `${entry.name}.zip — служебные папки (.git, node_modules, bin, obj и т.п.) не включаются`);
            downloadProjectFolder(project.id, entry.path);
          }} />);
        add(!entry.isDirectory && /\.(md|mdx)$/i.test(entry.name),
          <MenuItem key="copy-md" icon={<MI_Copy />} label="Копировать Markdown" onClick={() => { close(); void copyMdFromTree(entry.path); }} />);
        add(!entry.isDirectory && online && canToMarkdown && isMdConvertible(entry.name),
          <MenuItem key="to-md" icon={<MI_Copy />} label="Трансформировать в Markdown…" onClick={() => { close(); setMdEntry(entry); }} />);
        add(!entry.isDirectory && !inNotesVault(entry.path) && onAddToKnowledge && !isKb && isKnowledgeIndexable(entry.name),
          <MenuItem key="kb-add" icon={<MI_BookPlus />} label="Добавить в знания" onClick={() => { close(); onAddToKnowledge!(entry.path); }} />);
        add(!entry.isDirectory && onRemoveFromKnowledge && isKb,
          <MenuItem key="kb-del" icon={<MI_BookMinus />} label="Удалить из знаний" onClick={() => { close(); onRemoveFromKnowledge!(entry.path); }} />);
        add(entry.isDirectory && !inNotesVault(entry.path) && onAddFolderToKnowledge && !indexingFolders?.has(entry.path),
          <MenuItem key="kb-folder" icon={<MI_BookPlus />} label="Добавить папку в знания" onClick={() => { close(); onAddFolderToKnowledge!(entry.path); }} />);
        add(entry.isDirectory && !inNotesVault(entry.path) && indexingFolders?.has(entry.path),
          <MenuItem key="kb-busy" icon={<MI_BookPlus />} label="Индексирование…" disabled />);
        add(canToggleOffline,
          <MenuItem key="offline" icon={<MI_Cloud />} label={sstate === 'direct' ? 'Убрать из офлайна' : 'Сохранить офлайн'}
            onClick={() => { close(); toggleSyncMark(project.id, entry); }} />);
        add(!entry.isDirectory && onOpenDossiers,
          <MenuItem key="dossiers" icon={<MI_Dossiers />} label="Почему менялся этот файл" onClick={() => { close(); onOpenDossiers!(entry.path); }} />);
        // «Заметка о файле» — привязка frontmatter file:. Только вне vault: внутри
        // notes/ уже есть «Новая заметка», а заметка о заметке не нужна.
        // Роль: та же дверь 'note.create', что у прочих пунктов заметок
        add(!entry.isDirectory && !inNotesVault(entry.path) && canNoteCreate && newNoteDialogC,
          <MenuItem key="note-about" icon={<MI_NotePlus />} label="Заметка о файле" onClick={() => { close(); setNoteDialog({ file: entry.path }); }} />);

        // «Заметки» (vault) не переименовываем/не удаляем — сломается база знаний.
        // Удаление — по типу записи: у папки своя дверь 'dir.delete', у файла 'file.delete'
        const canDeleteEntry = entry.isDirectory ? canDeleteDir : canDelete;
        if (!isNotesRoot(entry) && online && (canRename || canDeleteEntry)) {
          sep('sep-1');
          if (canRename) {
            items.push(<MenuItem key="rename" icon={<MI_Rename />} label="Переименовать" onClick={() => startRename(entry)} />);
            items.push(<MenuItem key="move" icon={<MI_Move />} label="Переместить в…" onClick={() => { close(); setMovingEntry(entry); setShowMoveModal(true); }} />);
          }
          if (canRename && canDeleteEntry) sep('sep-2');
          if (canDeleteEntry)
            items.push(<MenuItem key="delete" icon={<MI_Trash />} label="Удалить" danger onClick={() => { close(); setDeleteConfirm(entry); }} />);
        }

        // Мобила и планшет — шторка Modal с именем файла в заголовке
        if (isMobile || alwaysShowIcons) {
          return (
            <Modal
              width={MODAL_W.form}
              onClose={close}
              title={entry.isDirectory ? 'Папка' : 'Файл'}
              subtitle={<span style={{ fontFamily: FONT.mono, color: C.textPrimary }}>{isNotesRoot(entry) ? 'Заметки' : entry.name}</span>}
            >
              <div style={{ display: 'flex', flexDirection: 'column', margin: '0 -6px' }}>{items}</div>
            </Modal>
          );
        }

        // Десктоп — меню по якорю в точке курсора. Menu выравнивает карточку по
        // ПРАВОМУ краю якоря, поэтому ширина синтетического rect равна minWidth:
        // так левый край меню встаёт ровно под курсор
        const W = 280;
        const anchor = new DOMRect(contextMenu.x, contextMenu.y, W, 0);
        return <Menu anchor={anchor} minWidth={W} maxHeight={320} gap={2} onClose={close}>{items}</Menu>;
      })()}

      {/* Диалог «Новая заметка» из раздела файлов (папка vault → source=проект;
          file — «Заметка о файле» с привязкой frontmatter file:) — вклад слота
          file-explorer-action. Нет вклада — состояние noteDialog и не возникнет. */}
      {newNoteDialogC && noteDialog && newNoteDialogC.render?.({
        defaults: { source: project.id, folder: noteDialog.folder, file: noteDialog.file },
        onClose: () => setNoteDialog(null),
        onCreated: () => {
          setNoteDialog(null);
          bumpNotes();
          const dir = noteDialog.folder ? `notes/${noteDialog.folder}` : 'notes';
          void invalidateDir(dir);
          setExpanded(prev => new Set(prev).add(dir));
        },
      })}
    </div>
  );
}

// Диалог перемещения файла/папки — вынесен из JSX-IIFE: компилятор не разбирал
// сужение movingEntry внутри инлайн-функции и ругался на передачу «ref» в обработчик
function MoveDialog({ entry, allDirs, onMove, onClose }: {
  entry: FileEntry;
  allDirs: Array<{ path: string; label: string }>;
  onMove: (entry: FileEntry, targetDir: string) => void;
  onClose: () => void;
}) {
  const [movingParent] = splitPath(entry.path);
  const available = allDirs.filter(d => {
    if (d.path === movingParent) return false; // уже здесь
    if (entry.isDirectory && (d.path === entry.path || normPath(d.path).startsWith(normPath(entry.path) + '/'))) return false;
    // правила vault заметок: тип файла / папки заметок ↔ обычные
    if (notesMoveBlocked(entry.path, entry.isDirectory, d.path)) return false;
    return true;
  });
  return (
    <Modal
      width={MODAL_W.form}
      onClose={onClose}
      title={`Переместить: ${entry.name}`}
      subtitle={available.length === 0 ? 'Нет доступных папок — откройте нужные папки в дереве' : 'Выберите целевую папку'}
    >
      <div style={{ maxHeight: 320, overflow: 'auto', display: 'flex', flexDirection: 'column', gap: 2, margin: '0 -4px' }}>
        {available.length === 0 ? (
          <div style={{ fontSize: 13, color: C.textMuted, fontFamily: FONT.sans, padding: '8px 4px' }}>
            Раскройте папки в проводнике, чтобы они появились здесь.
          </div>
        ) : available.map(d => (
          <button
            key={d.path}
            onPointerDown={e => { e.stopPropagation(); onMove(entry, d.path); }}
            style={{
              display: 'flex', alignItems: 'center', gap: 8,
              padding: '9px 8px', background: 'none', border: 'none',
              cursor: 'pointer', borderRadius: R.md, textAlign: 'left',
              fontFamily: FONT.mono, fontSize: 12.5, color: C.textPrimary,
              width: '100%',
            }}
            onMouseEnter={e => { (e.currentTarget as HTMLButtonElement).style.background = C.bgInset; }}
            onMouseLeave={e => { (e.currentTarget as HTMLButtonElement).style.background = 'none'; }}
          >
            <span style={{ flexShrink: 0, display: 'flex' }}><FolderIcon /></span>
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.label}</span>
          </button>
        ))}
      </div>
    </Modal>
  );
}
