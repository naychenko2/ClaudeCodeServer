// Панель «Изменения» рельсы проекта (workspace-cc-panels) — Source Control.
// Две зоны: вверху файлы активного скоупа (текущие изменения ИЛИ выбранный коммит),
// внизу селектор скоупов (строка «Не зафиксировано» + стек незапушенных коммитов).
// Данные/мутации — через стор lib/git.ts; форма фиксации — локально, диалог стиля
// сообщений коммита — общий с git-баром над композером (CommitPromptDialog).
// Здесь же настройки самого репозитория (авто-ведение истории, вход в Forgejo) —
// единственная git-поверхность продукта после того, как «Файлы» вернулись к дереву.

import { useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import {
  GitBranch, GitCommit, ChevronDown, ChevronRight, RefreshCw, ArrowDownToLine,
  Settings, Sparkles, Undo2, Pencil, X, List, ListTree, ListFilter, Folder,
  ListChecks, CheckCheck, FoldVertical, UnfoldVertical, MessageSquarePlus, MessageSquare, MessageSquareDot, MessagesSquare,
  Check, Plus, Archive, ArchiveRestore, Trash2, UploadCloud, ExternalLink, FileDiff, User,
} from 'lucide-react';
import type { Project, GitFileChange, GitLogEntry, GitStashEntry, ChangedBySession } from '../types';
import { ProjectFeature } from '../types';
import { api } from '../lib/api';
import { useProjectFeature, featureReason } from '../lib/projectCapabilities';
import { useProjectRoutes } from '../lib/deviceAgent';
import { DeviceAgentGate } from './DeviceAgentGate';
import { CapabilityUnavailable } from './CapabilityGate';
import { C, R, FS, SP, FONT, MODAL_W } from '../lib/design';
import {
  useGitState, ensureGit, loadUnpushedLog, loadGitLog, loadGitRemote, loadGitBranches, loadGitStash,
  gitStage, gitUnstage, gitDiscard, gitDiscardAll, gitCommit, gitFetch, gitPull, gitCheckout, gitCreateBranch,
  gitStashPush, gitStashPop, gitStashDrop, clearGitError, gitSetAutoCommit, gitSaveNow, gitInit,
} from '../lib/git';
import { useMe } from '../lib/defaultPersona';
import { splitPath, relTime, fileChatBadge, fileMatchesChatFilter, countChatFilter } from '../lib/gitFormat';
import type { ChatFilterMode } from '../lib/gitFormat';
import { useIsTouch } from '../lib/breakpoints';
import { useLongPress } from '../hooks/useLongPress';
import { PublishDialog } from './PublishDialog';
import { CommitPromptDialog } from './CommitPromptDialog';
import { ListDateDivider } from './ListDateDivider';
import { EmptyState } from './EmptyState';
import { dayGroupTitle } from '../lib/chatGroups';
import { authorEmoji, authorName } from '../lib/authorEmoji';
import { Modal, ModalActions, TextArea, TextField, IconButton, Button, Menu, MenuItem, MenuSep, PanelHeaderSlot, IconSegmented, FileTypeTile, FileStatusBadge, useHasPanelHeader, usePanelHeaderHold } from './ui';
import { ICON_SIZE, ICON_STROKE } from './ui/icons';

const COMMIT_SUMMARY_MAX = 72;
// Геометрия строки файла — общая с деревом «Файлов» (FileExplorer) и «Документами»:
// панели стоят рядом в одной рельсе, и своя высота строки читалась бы как другой
// масштаб интерфейса. Высота ЖЁСТКАЯ: кнопка отката выше строки, и на minHeight
// список дёргался бы под курсором. Строка списка двухэтажная (имя + путь) — там свой
// минимум, тоже как в «Файлах»
const ROW_H = 22;
const ROW_H_TWO_LINE = 34;
const INDENT = 12;   // отступ на уровень вложенности
const EXPAND_MS = 180;   // сворачивание группы дня — та же длительность, что в «Документах»
const VIEW_KEY = 'cc_git_changes_view';
const SCOPE_H_KEY = 'cc_git_scope_h';   // высота стека коммитов зоны скоупов (ресайз)
const SCOPE_H_DEFAULT = 4 * 34;         // по умолчанию видно ~4 скоупа
const SCROLLBAR_W = 10;                 // ширина полосы прокрутки (index.css) — держим её место справа всегда

// Стиль строки нижней зоны (селектор скоупов): геометрия и отклик — как у строки
// файла в «Файлах» (та же высота ROW_H, R.md, gap 5), активный скоуп — заливкой
// accentLight, как было до выравнивания зон. position:relative — чтобы
// absolute-кнопки строки стэша встали поверх меты.
// Высота ЖЁСТКАЯ и одна на все строки зоны (как в «Файлах»): кнопки строки — 24,
// то есть на пиксель выше неё, и на minHeight список дёргался бы под курсором
const scopeRowStyle = (active: boolean, hovered: boolean, pressing = false): CSSProperties => ({
  display: 'flex', alignItems: 'center', gap: 5, position: 'relative', height: ROW_H,
  // Правого padding нет: 8px даёт контейнер зоны, и кнопки строки встают ровно на
  // ту же колонку, что publish в ряду ветки ниже. Со своими 8px они уезжали левее
  padding: `1px 0 1px ${SP.sm}px`, borderRadius: R.md, cursor: 'pointer', boxSizing: 'border-box',
  background: active ? C.accentLight : hovered ? C.bgSelected : 'transparent',
  opacity: pressing ? 0.6 : 1,
  transition: 'background 0.1s, opacity 0.1s',
});

// Два главных действия панели — «Зафиксировать» в строке скоупа и «Опубликовать»
// в ряду ветки — кнопками «иконка + подпись» ОДНОГО габарита: они читаются как пара.
// Высота ровно ROW_H — кнопка помещается в строку скоупа и не растит её. Ширина
// ОДНА фиксированная (а не по содержимому): подписи разной длины иначе давали бы
// кнопки разной ширины, и пара распадалась бы. Запас к самой длинной подписи —
// на случай другой метрики шрифта; boxSizing держит рамку внутри ширины, поэтому
// светлая (с рамкой) и accent (без) кнопки совпадают до пикселя.
// Различает их только заливка: фиксация светлая, публикация accent.
// На узкой панели (планшет, ужатая колонка) подписи прячутся и пара живёт
// иконками ОДНОЙ компактной ширины — габарит по-прежнему общий, смысл
// доносят тултипы. Порог — ниже дефолтной ширины колонки (COL_DEFAULT 340),
// чтобы обычная раскладка подписи не теряла
const ACTION_BTN_W = 118;
const ACTION_BTN_W_ICON = 34;
const ACTION_LABELS_MIN_W = 320;
const actionBtnBase: CSSProperties = {
  flexShrink: 0, width: ACTION_BTN_W, height: ROW_H, boxSizing: 'border-box',
  borderRadius: R.md, cursor: 'pointer',
  display: 'flex', alignItems: 'center', justifyContent: 'center', gap: SP.xs,
  padding: `0 ${SP.xs}px`, overflow: 'hidden',
  fontFamily: FONT.sans, fontSize: FS.xs, lineHeight: 1, whiteSpace: 'nowrap',
};
const commitBtnStyle: CSSProperties = {
  ...actionBtnBase,
  background: C.bgWhite, border: `1px solid ${C.border}`, color: C.textHeading,
};
const publishBtnStyle: CSSProperties = {
  ...commitBtnStyle, background: C.accent, border: 'none', color: C.onAccent,
};

// Светлая компактная кнопка делегирования фиксации чату (в форме)
const chatBtnStyle: CSSProperties = {
  display: 'flex', alignItems: 'center', gap: 4, height: 32, padding: '0 9px',
  background: C.bgWhite, border: `1px solid ${C.border}`, borderRadius: R.lg,
  cursor: 'pointer', color: C.textSecondary, fontSize: 11.5, fontFamily: FONT.sans, whiteSpace: 'nowrap',
};

// Фильтр списка по авторству правки. Порядок пунктов — от общего к частному:
// «все» → мой вклад → чужой → мимо чатов. Иконки те же, что у бейджа в строке файла
// (см. renderFileRow), поэтому фильтр и бейдж читаются как одна система обозначений
const CHAT_FILTER_ORDER: ChatFilterMode[] = ['all', 'mine', 'others', 'shared', 'outside'];
const CHAT_FILTER_LABEL: Record<ChatFilterMode, string> = {
  all: 'Все изменения',
  mine: 'Только этот чат',
  others: 'Другие чаты',
  shared: 'Несколько чатов',
  outside: 'Правки вне чатов',
};
// Подпись полосы состояния над списком — она говорит про уже отфильтрованный список,
// поэтому формулировка другая, чем у пункта меню
const CHAT_FILTER_BANNER: Record<ChatFilterMode, string> = {
  all: '',
  mine: 'Только файлы этого чата',
  others: 'Файлы других чатов',
  shared: 'Файлы, которые меняли несколько чатов',
  outside: 'Правки вне чатов',
};
// Что показать вместо списка, когда фильтр спрятал все строки при непустом git status
const CHAT_FILTER_EMPTY: Record<ChatFilterMode, string> = {
  all: '',
  mine: 'Этот чат файлы не менял',
  others: 'Другие чаты файлов не меняли',
  shared: 'Нет файлов, которые меняли бы несколько чатов',
  outside: 'Правок вне чатов нет',
};
// «Все изменения» — своя иконка, а не общая с «этим чатом»: одинаковый значок у двух
// режимов не давал бы прочитать с кнопки, включён фильтр или нет. Нейтральный ListFilter
// читается как «фильтр в покое», остальные три — теми же значками, что бейдж строки.
// «Другие чаты» — MessageSquare (чат без точки = не мой), а «много листочков»
// (MessagesSquare) отдан своему пункту «Несколько чатов»: в бейдже строки этот значок
// кодирует количество чатов (2+), и фильтр обязан значить ровно то же
const chatFilterIcon = (mode: ChatFilterMode, size: number) =>
  mode === 'others' ? <MessageSquare size={size} strokeWidth={ICON_STROKE} />
  : mode === 'shared' ? <MessagesSquare size={size} strokeWidth={ICON_STROKE} />
  : mode === 'outside' ? <User size={size} strokeWidth={ICON_STROKE} />
  : mode === 'mine' ? <MessageSquareDot size={size} strokeWidth={ICON_STROKE} />
  : <ListFilter size={size} strokeWidth={ICON_STROKE} />;

interface Props {
  project: Project;
  onOpenDiff: (path: string, staged: boolean) => void;
  onOpenFile: (path: string) => void;
  onOpenCommit: (sha: string, filePath?: string) => void;
  activeFilePath?: string | null;  // подсветка открытого файла в дереве/списке
  activeCommitSha?: string | null; // подсветка открытого коммита в истории ветки
  onCommit?: (where: 'chat' | 'newChat') => void;  // делегировать фиксацию чату / новому чату
  onScopeChange?: () => void;  // сменили скоуп/коммит — центральную область сбросить к чату
  // Путь git status → чужие чаты, менявшие файл (тем же ключом, что RowFile.path) —
  // тихий бейдж в строке файла. undefined/нет записи — бейдж не рисуется
  changedBy?: Map<string, ChangedBySession[]>;
}

// Строка файла активного скоупа после объединения групп статуса
interface RowFile {
  path: string;
  status: string;   // односимвольный код git (M/A/D/R/?)
  staged: boolean;  // есть ли в индексе (для приведения индекса при выборочном коммите)
  added: number | null;
  deleted: number | null;
}

// Объединить staged+unstaged+untracked в единый набор по пути (файл может быть в двух группах)
function mergeWorking(staged: GitFileChange[], unstaged: GitFileChange[], untracked: GitFileChange[]): RowFile[] {
  const map = new Map<string, RowFile>();
  const stat = (f: GitFileChange) => ({ added: f.added ?? null, deleted: f.deleted ?? null });
  for (const f of staged)
    map.set(f.path, { path: f.path, status: f.status, staged: true, ...stat(f) });
  for (const f of unstaged) {
    const ex = map.get(f.path);
    if (ex) { ex.status = f.status; ex.added ??= f.added ?? null; ex.deleted ??= f.deleted ?? null; }
    else map.set(f.path, { path: f.path, status: f.status, staged: false, ...stat(f) });
  }
  for (const f of untracked)
    if (!map.has(f.path)) map.set(f.path, { path: f.path, status: '?', staged: false, ...stat(f) });
  return [...map.values()].sort((a, b) => a.path.localeCompare(b.path));
}

// Узел дерева: папка (children) или файл (file)
interface TreeNode {
  name: string;
  path: string;       // для папки — путь папки, для файла — путь файла
  file?: RowFile;
  children: TreeNode[];
}

// Собрать дерево из плоского списка файлов
function buildTree(files: RowFile[]): TreeNode[] {
  const root: TreeNode = { name: '', path: '', children: [] };
  for (const f of files) {
    const parts = f.path.replace(/\\/g, '/').split('/');
    let node = root;
    for (let i = 0; i < parts.length; i++) {
      const isLeaf = i === parts.length - 1;
      const seg = parts[i];
      const segPath = parts.slice(0, i + 1).join('/');
      if (isLeaf) {
        node.children.push({ name: seg, path: f.path, file: f, children: [] });
      } else {
        let child = node.children.find(c => !c.file && c.name === seg);
        if (!child) { child = { name: seg, path: segPath, children: [] }; node.children.push(child); }
        node = child;
      }
    }
  }
  // Каждая папка — отдельный узел, как в дереве «Файлов»: без схлопывания
  // одиноких цепочек (раньше a/b/c сливалось в одну строку, и дерево Изменений
  // отличалось от соседней панели структурой и отступами)
  const sortRec = (nodes: TreeNode[]): TreeNode[] =>
    nodes.map(n => ({ ...n, children: sortRec(n.children) }))
      .sort((a, b) => (a.file ? 1 : 0) - (b.file ? 1 : 0) || a.name.localeCompare(b.name));
  return sortRec(root.children);
}

// Гейт по матрице (ADR-016 §3.4): git у локального проекта живёт в агенте устройства —
// недоступен он, показываем причину; доступен, но агент на этой машине не ответил —
// состояние связи (DeviceAgentGate). С другого устройства изменения читаются через ретранслятор,
// без единого действия записи. Хуки панели — в GitChangesRailBody
export function GitChangesRail(props: Props) {
  const gitGate = useProjectFeature(props.project, ProjectFeature.Git);
  if (!gitGate) return <CapabilityUnavailable feature={ProjectFeature.Git} title="Изменения недоступны" reason={featureReason(props.project, ProjectFeature.Git)} />;
  return <DeviceAgentGate project={props.project} relayTitle="Изменения недоступны"><GitChangesRailBody {...props} /></DeviceAgentGate>;
}

function GitChangesRailBody({ project, onOpenDiff, onOpenFile, onOpenCommit, activeFilePath, activeCommitSha, onCommit, onScopeChange, changedBy }: Props) {
  const st = useGitState(project.id);
  // Действия, маршрута которых у проекта сейчас нет, не показываем (список — deviceAgentRoutes.ts):
  // у серверного проекта есть всё, у агента — не всё, с другого устройства — ни одной записи
  const { can } = useProjectRoutes(project);
  const canRemote = can('POST git/push') && can('POST git/fetch') && can('POST git/pull');
  // Смена ветки грязного дерева предлагает отложить правки (stash) — это тоже запись
  const canBranchOps = can('POST git/checkout') && can('POST git/branches') && can('POST git/stash');
  const canDiscardAll = can('POST git/discard-all');
  const canAiMessage = can('POST git/ai/commit-message');
  const canSaveNow = can('POST git/save-now');
  const canRepoSettings = can('GET git/commit-prompt');
  const canAutoCommit = can('PUT git/auto-commit');
  const canCommitOps = can('POST git/stage') && can('POST git/unstage') && can('POST git/commit');
  const canDiscard = can('POST git/discard');
  const canStashOps = can('POST git/stash/{index:int}/pop') && can('DELETE git/stash/{index:int}');
  const canGitInit = can('POST git/init');
  const status = st.status;
  // Пути активного чата (lowercase) — тогл «только файлы чата» и признак mine у бейджа.
  // Серверный источник (changed-by: история чата минус зафиксированное в git) — фронтовый
  // дубль по живой ленте снесён. undefined — тогл скрыт (нет чата / worktree-контекст /
  // changed-by не загрузился); worktree-гейт уже отработал в loadChangedBy (lib/git.ts)
  const sessionFiles = st.myChangedPaths;
  const hasPanelHeader = useHasPanelHeader();
  // Тач-раскладка: действия строки — долгим нажатием. Все быстрые действия панели
  // (откат правок, возврат и удаление отложенного) жили под наведением мыши, то есть
  // на телефоне и планшете их не существовало вовсе. Высота строк при этом общая с
  // «Файлами» и «Документами» — плотность списка одна на всех устройствах
  const touch = useIsTouch();

  const [activeScope, setActiveScope] = useState<'working' | string>('working'); // string = sha коммита
  const [mode, setMode] = useState<'list' | 'commit'>('list');
  const [viewMode, setViewMode] = useState<'list' | 'tree'>(
    () => (localStorage.getItem(VIEW_KEY) === 'list' ? 'list' : 'tree'));
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(new Set());
  // Свёрнутые дни в истории ветки (ключ — подпись группы). Не персистим: история
  // длинная, и свёрнутое вчера сегодня уже про другой день
  const [collapsedDays, setCollapsedDays] = useState<Set<string>>(new Set());
  const [chatFilter, setChatFilter] = useState<ChatFilterMode>('all'); // фильтр «кто менял файл» (не персистим)
  const [chatMenu, setChatMenu] = useState<DOMRect | null>(null);      // меню фильтра (якорь кнопки в шапке)
  const [selectMode, setSelectMode] = useState(false);                 // режим выбора файлов (чекбоксы)
  const [unchecked, setUnchecked] = useState<Set<string>>(new Set()); // снятые файлы (в режиме выбора)
  const [summary, setSummary] = useState('');
  const [aiBusy, setAiBusy] = useState(false);
  const [discardPath, setDiscardPath] = useState<string | null>(null);
  const [discardAllConfirm, setDiscardAllConfirm] = useState(false);  // отмена всех изменений
  const [hoveredRow, setHoveredRow] = useState<string | null>(null);
  const [commitFiles, setCommitFiles] = useState<GitFileChange[]>([]);
  const [promptOpen, setPromptOpen] = useState(false);
  const [publishConfirm, setPublishConfirm] = useState(false);   // подтверждение публикации (push)
  const [scopeH, setScopeH] = useState<number>(() => {           // высота зоны скоупов (ресайз)
    try { const n = Number(localStorage.getItem(SCOPE_H_KEY)); return Number.isFinite(n) && n >= 60 ? n : SCOPE_H_DEFAULT; }
    catch { return SCOPE_H_DEFAULT; }
  });
  const [branchMenu, setBranchMenu] = useState<DOMRect | null>(null); // меню выбора ветки (якорь кнопки-стрелки)
  const [branchHover, setBranchHover] = useState(false);         // наведение на капсулу ветки
  const [newBranchOpen, setNewBranchOpen] = useState(false);     // диалог новой ветки
  const [newBranchName, setNewBranchName] = useState('');
  const [pendingCheckout, setPendingCheckout] = useState<string | null>(null); // ветка, ждущая подтверждения (грязное дерево)
  const [stashDropConfirm, setStashDropConfirm] = useState<GitStashEntry | null>(null); // стэш, ждущий подтверждения удаления
  const [repoMenu, setRepoMenu] = useState<DOMRect | null>(null);              // меню настроек репозитория (шапка)
  const [gitInitBusy, setGitInitBusy] = useState(false);                       // подключение git к проекту без репозитория
  const [gitInitError, setGitInitError] = useState<string | null>(null);
  const [forgejoCreds, setForgejoCreds] = useState<{ login: string; password: string | null } | null>(null);
  const [credsBusy, setCredsBusy] = useState(false);
  const [savingNow, setSavingNow] = useState(false);                           // «Сохранить сейчас» (документный режим)
  // Меню настроек репозитория и меню фильтра живут порталом: пока открыты, контролы
  // шапки не гаснут — иначе кнопка, которой его открыли, исчезает под курсором
  usePanelHeaderHold(!!repoMenu || !!chatMenu);

  // Ширина панели — прячем подписи главных кнопок на узкой колонке (планшет).
  // До первого замера (0) считаем панель широкой, чтобы подписи не мигали
  const railRef = useRef<HTMLDivElement>(null);
  const [railW, setRailW] = useState(0);
  useEffect(() => {
    const el = railRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setRailW(el.clientWidth));
    ro.observe(el);
    setRailW(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  const compactActions = railW > 0 && railW < ACTION_LABELS_MIN_W;

  // Загрузка стора + стека незапушенных + remote при монтировании панели.
  // Ребёнок git не опрашивает: GitController без [ChildAllowed] (решение 77); панель —
  // второй вызывающий, тот же гейт по Me.isChild, что у FileExplorer/useGitChip (X-W4-60).
  const me = useMe();
  useEffect(() => {
    if (me.isChild) return;
    ensureGit(project.id);
    void loadUnpushedLog(project.id);
    void loadGitRemote(project.id);
    void loadGitStash(project.id);
  }, [project.id, me.isChild]);

  // Документный режим (авто-коммит после хода ИИ): историю ведёт сервер, и ручная
  // фиксация пользователю не нужна — панель открывается на ветке, а не на «Не
  // зафиксировано». Ровно один раз за монтирование, когда приехал remote: дальше
  // скоуп выбирает пользователь, и переставлять его под ним нельзя.
  const autoScopeApplied = useRef(false);
  useEffect(() => {
    if (autoScopeApplied.current || !st.remote) return;
    autoScopeApplied.current = true;
    if (st.remote.autoCommit) setActiveScope('branch');
  }, [st.remote]);

  // Git-бар чата просит показать текущие изменения: сбрасываем скоуп на «Не
  // зафиксировано» (если панель была открыта на коммите/стэше/ветке). При закрытой
  // панели событие безвредно теряется — при монтировании скоуп и так 'working'.
  useEffect(() => {
    const onOpenWorking = () => { setActiveScope('working'); setMode('list'); };
    window.addEventListener('cc-git-open-working', onOpenWorking);
    return () => window.removeEventListener('cc-git-open-working', onOpenWorking);
  }, []);

  const setView = (v: 'list' | 'tree') => { setViewMode(v); try { localStorage.setItem(VIEW_KEY, v); } catch { /* квота */ } };
  const toggleDir = (p: string) =>
    setCollapsedDirs(prev => { const n = new Set(prev); if (n.has(p)) n.delete(p); else n.add(p); return n; });
  const toggleDay = (title: string) =>
    setCollapsedDays(prev => { const n = new Set(prev); if (n.has(title)) n.delete(title); else n.add(title); return n; });

  const workingFiles = useMemo(
    () => status ? mergeWorking(status.staged, status.unstaged, status.untracked) : [],
    [status]);

  // Полная история ветки — грузим лениво при выборе скоупа ветки (потом держится
  // свежей через realtime: onGitStatusChanged перечитывает лог, если он был загружен).
  // Ребёнок не спрашивает: GitController без [ChildAllowed] (решение 77) — тот же гейт
  // Me.isChild, что у mount-эффекта выше (X-W4-60).
  useEffect(() => {
    if (me.isChild) return;
    if (activeScope === 'branch') void loadGitLog(project.id);
  }, [activeScope, project.id, me.isChild]);

  // Скоуп ветки показывает уже опубликованные коммиты: незапушенные живут в нижнем
  // списке отдельными скоупами — не дублируем их здесь
  const pushedCommits = useMemo(() => {
    const un = new Set(st.unpushed.map(c => c.sha));
    return st.log.filter(c => !un.has(c.sha));
  }, [st.log, st.unpushed]);

  // Коммиты по дням — разделителем-чертой, как чаты в списке. Группируем по
  // КАЛЕНДАРНОМУ дню (Map), а не по подряд идущим коммитам: порядок лога по дате
  // строгим не бывает (merge, ребейз, чужая таймзона), и один день попадал в список
  // двумя блоками. А два блока с одной подписью — это дублирующийся React-ключ
  // (title): реконсиляция ломается, и при уходе со скоупа ветки список коммитов
  // оставался на экране вместо файлов рабочего дерева. Заодно чинится свёртка —
  // collapsedDays тоже ключуется подписью дня.
  const commitDays = useMemo(() => {
    const byDay = new Map<string, GitLogEntry[]>();
    for (const c of pushedCommits) {
      const title = dayGroupTitle(new Date(c.date));
      const items = byDay.get(title);
      if (items) items.push(c);
      else byDay.set(title, [c]);
    }
    // Порядок групп — по первому появлению дня в логе (Map хранит порядок вставки)
    return [...byDay].map(([title, items]) => ({ title, items }));
  }, [pushedCommits]);

  // Файлы выбранного скоупа (read-only) — коммит или стэш; грузим при активации
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- быстрый сброс commitFiles в scope, где файлы уже видны
    if (activeScope === 'working' || activeScope === 'branch') { setCommitFiles([]); return; }
    let alive = true;
    const stashIdx = activeScope.startsWith('stash:') ? Number(activeScope.slice(6)) : null;
    const load = stashIdx != null
      ? api.git.stashShow(project.id, stashIdx)
      : api.git.commitDetail(project.id, activeScope);
    void load
      .then(d => { if (alive) setCommitFiles(d.files); })
      .catch(() => { if (alive) setCommitFiles([]); });
    return () => { alive = false; };
  }, [activeScope, project.id]);

  const selectScope = (scope: 'working' | string) => {
    if (scope !== activeScope) onScopeChange?.();  // смена скоупа — сбросить центр к чату
    setActiveScope(scope);
    setMode('list');
  };

  // Проект без git: панель предлагает подключить его (раньше это жило в меню
  // сортировки «Файлов» — там, где искать такое некому)
  const handleGitInit = async () => {
    if (gitInitBusy) return;
    setGitInitBusy(true);
    setGitInitError(null);
    const r = await gitInit(project.id);
    setGitInitBusy(false);
    if (!r.ok) setGitInitError(r.error ?? 'Не удалось создать git-репозиторий');
  };

  // === Настройки репозитория (меню в шапке панели) ===
  const remote = st.remote;
  const handleToggleAutoCommit = () => {
    if (!remote) return;
    // Выключение авто-коммита выключает и авто-пуш (он без коммитов бессмыслен)
    void gitSetAutoCommit(project.id, !remote.autoCommit, !remote.autoCommit ? remote.autoPush : false);
  };
  const handleToggleAutoPush = () => {
    if (!remote?.autoCommit) return;
    void gitSetAutoCommit(project.id, true, !remote.autoPush);
  };
  const openForgejoCreds = async () => {
    try { setForgejoCreds(await api.git.forgejoCredentials(project.id)); }
    catch { /* сервер не настроен/аккаунта нет — пункт меню и так за serverEnabled */ }
  };
  const resetForgejoPass = async () => {
    setCredsBusy(true);
    try { setForgejoCreds(await api.git.resetForgejoPassword(project.id)); }
    catch { /* молча */ }
    finally { setCredsBusy(false); }
  };

  // Документный режим: сохранить накопленное сейчас, не дожидаясь хода ИИ
  const docMode = remote?.autoCommit === true;
  const pendingCount = (status?.staged.length ?? 0) + (status?.unstaged.length ?? 0) + (status?.untracked.length ?? 0);
  const handleSaveNow = async () => {
    setSavingNow(true);
    try { await gitSaveNow(project.id); } finally { setSavingNow(false); }
  };

  // Ветки: список грузим лениво при открытии меню, чекаут — только на другую ветку.
  // force (хвост R-Р6х): меню открывается многократно, а ветки меняются и мимо UI
  // (git checkout из терминала/другого клиента) — без force кэш-гард стора показывал
  // бы устаревший список и метку текущей до следующей мутации через UI.
  // Ребёнок не открывает меню вовсе: branches без [ChildAllowed], а пустое меню
  // висело бы «Загрузка…» вечно (тот же гейт Me.isChild, что выше).
  const openBranchMenu = (rect: DOMRect) => { if (me.isChild) return; if (!branchMenu) void loadGitBranches(project.id, true); setBranchMenu(v => v ? null : rect); };
  // Обмен с remote: тот же паттерн, что у меню веток выше — кнопки остаются на месте
  // ряда (ряд не прыгает), но нажатие ничего не зовёт: git/fetch и git/pull без
  // [ChildAllowed], клик стоил ребёнку 403 (X-W4-64, дефект cccc47ad).
  const handleFetch = () => { if (me.isChild) return; void gitFetch(project.id); };
  const handlePull = () => { if (me.isChild) return; void gitPull(project.id); };
  const doCheckout = (name: string) => { onScopeChange?.(); void gitCheckout(project.id, name); };
  const handleCheckout = (name: string) => {
    setBranchMenu(null);
    if (name === status?.branch) return;
    // Грязное дерево — сначала спросим (git иначе перенесёт правки или откажет при конфликте)
    if (workingFiles.length > 0) { setPendingCheckout(name); return; }
    doCheckout(name);
  };
  const handleCreateBranch = async () => {
    const name = newBranchName.trim();
    if (!name) return;
    setNewBranchOpen(false); setNewBranchName('');
    await gitCreateBranch(project.id, name);
  };

  // Ресайз высоты зоны скоупов: тянем хендл вверх — стек коммитов выше, файлы ниже
  const handleScopeResize = (e: React.PointerEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = scopeH;
    let latest = startH;
    const onMove = (ev: PointerEvent) => { latest = Math.max(60, Math.min(600, startH - (ev.clientY - startY))); setScopeH(latest); };
    const onUp = () => {
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', onUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      try { localStorage.setItem(SCOPE_H_KEY, String(Math.round(latest))); } catch { /* квота */ }
    };
    document.body.style.cursor = 'row-resize';
    document.body.style.userSelect = 'none';
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onUp);
  };

  // Файлы активного скоупа как RowFile (для коммита — из commitFiles, чекбоксов нет)
  const commitRows: RowFile[] = useMemo(
    () => commitFiles.map(f => ({ path: f.path, status: f.status, staged: false, added: f.added ?? null, deleted: f.deleted ?? null })),
    [commitFiles]);
  const isWorking = activeScope === 'working';
  const isBranch = activeScope === 'branch';
  const isStash = activeScope.startsWith('stash:');
  // Открытый скоуп-коммит (строка стека незапушенных) — для полосы состояния над
  // списком: она поясняет, что ниже файлы коммита, а не рабочего дерева
  const scopeCommit = useMemo(
    () => (isWorking || isBranch || isStash) ? null : st.unpushed.find(c => c.sha === activeScope) ?? null,
    [isWorking, isBranch, isStash, st.unpushed, activeScope]);
  const rows = isWorking ? workingFiles : commitRows;
  // Фильтр «кто менял файл» — ЧИСТО отображение: режет только видимые строки и
  // счётчик скоупа. Стейджинг, «Отменить все», guard переключения ветки и форма
  // фиксации работают по полному workingFiles. В форме фиксации фильтр не действует
  // (список полный), чтобы «Зафиксировать» никогда не расходился с видимым.
  const chatFilterOn = chatFilter !== 'all' && sessionFiles !== undefined && isWorking && mode !== 'commit';
  const visibleRows = useMemo(
    // Пути git status — от корня репо с прямыми слэшами (porcelain v2), ключи
    // sessionFiles — lowercase в том же формате: сравнение по lowercase корректно
    () => chatFilterOn ? rows.filter(f => fileMatchesChatFilter(f.path, changedBy, sessionFiles, chatFilter)) : rows,
    [chatFilterOn, rows, changedBy, sessionFiles, chatFilter]);
  // Счётчики пунктов меню — по полному списку рабочего дерева (сколько будет, если
  // выбрать), поэтому от текущего выбора не зависят. Считаем только там, где меню
  // вообще доступно: в чужих скоупах changedBy не про эти файлы
  const chatFilterCounts = useMemo(
    () => (isWorking && sessionFiles !== undefined)
      ? countChatFilter(workingFiles.map(f => f.path), changedBy, sessionFiles)
      : null,
    [isWorking, workingFiles, changedBy, sessionFiles]);
  const tree = useMemo(() => buildTree(visibleRows), [visibleRows]);

  // Глубины всех папок дерева — для кнопок «свернуть/развернуть на уровень»
  const dirDepths = useMemo(() => {
    const m = new Map<string, number>();
    const walk = (nodes: TreeNode[], d: number) => nodes.forEach(n => { if (!n.file) { m.set(n.path, d); walk(n.children, d + 1); } });
    walk(tree, 0);
    return m;
  }, [tree]);
  // Свернуть самый глубокий раскрытый уровень папок (каждое нажатие — на 1 уровень внутрь)
  const collapseOne = () => {
    let maxOpen = -1;
    for (const [p, d] of dirDepths) if (!collapsedDirs.has(p) && d > maxOpen) maxOpen = d;
    if (maxOpen < 0) return;
    setCollapsedDirs(prev => { const n = new Set(prev); for (const [p, d] of dirDepths) if (d === maxOpen) n.add(p); return n; });
  };
  // Развернуть самый мелкий свёрнутый уровень (каждое нажатие — на 1 уровень наружу)
  const expandOne = () => {
    let minClosed = Infinity;
    for (const [p, d] of dirDepths) if (collapsedDirs.has(p) && d < minClosed) minClosed = d;
    if (!isFinite(minClosed)) return;
    setCollapsedDirs(prev => { const n = new Set(prev); for (const [p, d] of dirDepths) if (d === minClosed) n.delete(p); return n; });
  };

  // Выбор в коммит: вне режима выбора — все файлы; в режиме — все кроме снятых
  const isSelected = (path: string) => !selectMode || !unchecked.has(path);
  const selectedCount = selectMode ? workingFiles.filter(f => !unchecked.has(f.path)).length : workingFiles.length;
  const allSelected = workingFiles.length > 0 && workingFiles.every(f => !unchecked.has(f.path));
  const toggleAll = () => setUnchecked(allSelected ? new Set(workingFiles.map(f => f.path)) : new Set());
  const canCommit = selectedCount > 0 && !!summary.trim() && !st.busy;

  // Высота поля фиксации ≈ фактическая высота списка скоупов (сколько их реально),
  // ограниченная заданной scopeH, но не меньше дозволенного минимума (76 ≈ 2 строки).
  // Так форма замещает список тем же размером, а не распахивается на весь scopeH.
  const scopeRowsCount = (workingFiles.length > 0 ? 1 : 0) + st.stashes.length + st.unpushed.length;
  const commitBodyH = Math.max(Math.min(scopeRowsCount * ROW_H, scopeH), 76);
  // Нужна ли прокрутка списка скоупов: строка «Изменений» есть всегда, к ней
  // добавляются стэши и незапушенные коммиты. Пока всё влезает в scopeH — полосы нет
  const scopeCanScroll = (1 + st.stashes.length + st.unpushed.length) * ROW_H > scopeH;

  // ✨ AI-описание по staged-диффу с кастомным промптом (проектный/глобальный)
  const handleAi = async () => {
    setAiBusy(true);
    try { setSummary((await api.git.aiCommitMessage(project.id)).summary.slice(0, COMMIT_SUMMARY_MAX)); }
    catch { /* нет staged/таймаут — поле как есть */ }
    finally { setAiBusy(false); }
  };

  // Привести git-индекс к текущему выбору (выбранные → stage, снятые → unstage)
  const syncIndexToSelection = async () => {
    for (const f of workingFiles) {
      if (isSelected(f.path)) { if (!f.staged) await gitStage(project.id, f.path); }
      else if (f.staged) await gitUnstage(project.id, f.path);
    }
  };

  // Открыть форму: показать сверху фиксируемые файлы (а не историю ветки/чужой скоуп)
  // и заранее проиндексировать выбранные, чтобы ✨ видела дифф индекса
  const openCommitForm = async () => {
    setActiveScope('working');
    setMode('commit');
    await syncIndexToSelection();
  };

  // Зафиксировать: индекс уже приведён к выбору — сверяем ещё раз и коммитим
  const doCommit = async () => {
    const msg = summary.trim();
    if (!msg || selectedCount === 0) return;
    await syncIndexToSelection();
    const ok = await gitCommit(project.id, msg, false);
    if (ok) { setSummary(''); setUnchecked(new Set()); setSelectMode(false); setMode('list'); void loadUnpushedLog(project.id); }
  };

  const toggleCheck = (path: string) =>
    setUnchecked(prev => { const n = new Set(prev); if (n.has(path)) n.delete(path); else n.add(path); return n; });

  // === Долгое нажатие (тач) === Замена наведения: по удержанию строки открывается
  // шторка с её действиями (откат правок, возврат и удаление отложенного)
  const { pressingKey, pressProps } = useLongPress(touch);
  const [touchMenu, setTouchMenu] = useState<
    { kind: 'file'; file: RowFile } | { kind: 'stash'; stash: GitStashEntry } | null>(null);

  const ahead = status?.ahead ?? 0;
  // Кнопку «Опубликовать» показываем при незапушенных коммитах ИЛИ непустом стеке
  // (upstream мог не резолвиться, но локальные коммиты видны) — push сам разберётся с remote
  const canPublish = ahead > 0 || st.unpushed.length > 0;

  // === Рендер строки файла (дерево и список используют один рендер) ===
  const renderFileRow = (f: RowFile, depth: number, showParent: boolean) => {
    const [parent, name] = splitPath(f.path);
    const rowKey = `${activeScope}:${f.path}`;
    const hovered = hoveredRow === rowKey;
    const isActiveFile = !!activeFilePath && f.path === activeFilePath;
    const open = () => {
      // Файл стэша → просто открыть файл (вью diff у стэша нет)
      if (isStash) { onOpenFile(f.path); return; }
      // Файл коммита → открыть просмотр коммита сразу на diff этого файла
      if (!isWorking) { onOpenCommit(activeScope, f.path); return; }
      if (f.status === '?') onOpenFile(f.path); else onOpenDiff(f.path, f.staged);
    };
    return (
      <div
        key={rowKey}
        onClick={open}
        onMouseEnter={() => setHoveredRow(rowKey)}
        onMouseLeave={() => setHoveredRow(null)}
        {...pressProps(rowKey, () => { if (isWorking && canDiscard) setTouchMenu({ kind: 'file', file: f }); })}
        style={{
          // Список (showParent) — двухэтажная строка (имя + путь), дерево — одна строка.
          // Размеры и отступы — общие с деревом «Файлов» (см. ROW_H выше)
          display: 'flex', alignItems: 'center', gap: 5, position: 'relative',
          ...(showParent ? { minHeight: ROW_H_TWO_LINE } : { height: ROW_H }),
          padding: `1px ${SP.sm}px`, paddingLeft: SP.sm + depth * INDENT,
          borderRadius: R.md, cursor: 'pointer', boxSizing: 'border-box',
          // Отклик на удержание: строка притухает, пока палец держат
          opacity: pressingKey === rowKey ? 0.6 : 1,
          // Открытый файл выделяется как в «Файлах» и «Документах»: тёплая заливка плюс
          // полоска у левого края. Наведение — нейтральной подложкой
          background: isActiveFile ? C.accentMuted : hovered ? C.bgSelected : 'transparent',
          boxShadow: isActiveFile ? `inset 2px 0 0 ${C.accent}` : undefined,
          transition: 'background 0.1s, box-shadow 0.1s, opacity 0.1s',
        }}
      >
        {isWorking && selectMode && (
          <span
            onClick={e => { e.stopPropagation(); toggleCheck(f.path); }}
            title={unchecked.has(f.path) ? 'Включить в коммит' : 'Исключить из коммита'}
            style={{
              width: 15, height: 15, borderRadius: 4, flexShrink: 0, cursor: 'pointer',
              border: `1.5px solid ${unchecked.has(f.path) ? C.textMuted : C.accent}`,
              background: unchecked.has(f.path) ? 'transparent' : C.accent,
              display: 'flex', alignItems: 'center', justifyContent: 'center',
            }}
          >
            {!unchecked.has(f.path) && <span style={{ color: C.onAccent, fontSize: 10, fontWeight: 700, lineHeight: 1 }}>✓</span>}
          </span>
        )}
        {/* Слот шеврона дерева — пустой у файла, но ширины 12px (как в «Файлах»),
            чтобы иконка файла встала в ту же колонку, что иконка папки с шевроном
            в renderTree, и совпала с деревом «Файлов» */}
        {viewMode === 'tree' && !(isWorking && selectMode) && (
          <span style={{ width: 12, flexShrink: 0 }} />
        )}
        {/* Без чекбоксов — тег расширения (как в панели «Файлы») */}
        {!(isWorking && selectMode) && <FileTypeTile name={name} />}
        {/* Имя файла. Гарнитура, размер и цвет — как в строке «Файлов» и «Документов»:
            панели стоят рядом, и свой шрифт читался бы как другой раздел. Состояние
            файла цветом имени больше не кодируется — оно говорится значком справа,
            тем же, что в дереве: зелёное имя значило «новый файл» здесь и «файл в
            базе знаний» там */}
        <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 }}>
          <span title={f.path} style={{
            fontFamily: FONT.sans, fontSize: FS.sm, lineHeight: 1.35,
            fontWeight: isActiveFile ? 600 : 400,
            color: isActiveFile ? C.textHeading : C.textSecondary,
            whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
          }}>{name}</span>
          {showParent && parent && (
            <span title={f.path} style={{
              fontFamily: FONT.mono, fontSize: 10, color: C.textMuted,
              whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
            }}>{parent}</span>
          )}
        </span>
        {/* numstat +N/−M. В рабочем скоупе по наведению уступает место кнопке отката:
            оба на одном слоте, а flex:1 у имени абсорбирует разницу — строка не
            дёргается, и кнопке не нужно absolute-перекрытие */}
        {isWorking && hovered && !st.busy && canDiscard ? (
          <IconButton size="xs" tone="danger" color={C.danger} title="Отменить изменения"
            style={{ flexShrink: 0 }}
            onClick={e => { e.stopPropagation(); setDiscardPath(f.path); }}>
            <Undo2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          </IconButton>
        ) : (f.added != null || f.deleted != null) && (
          <span style={{ display: 'flex', gap: 5, flexShrink: 0, fontFamily: FONT.mono, fontSize: 10.5 }}>
            {f.added != null && f.added > 0 && <span style={{ color: C.diffAddText }}>+{f.added}</span>}
            {f.deleted != null && f.deleted > 0 && <span style={{ color: C.diffRemText }}>−{f.deleted}</span>}
          </span>
        )}
        {/* Состояние файла (A/M/D): тот же значок, что в дереве «Файлов», не путается с
            плиткой типа (та слева). В рабочем скоупе по наведению уступает место кнопке
            отката. Не крайний справа — за ним ещё бейдж авторства */}
        {!(isWorking && hovered && !st.busy && canDiscard) && <FileStatusBadge status={f.status} />}
        {/* Бейдж «кто менял файл» — КРАЙНИМ справа, после статуса. Только у файлов рабочего
            дерева. Иконка кодирует КОЛИЧЕСТВО чатов, бледность и цифра — участие активного:
            - single mine  (MessageSquareDot) — только активный чат: та же иконка, что у тогла
              «Только файлы текущего чата» в шапке панели, контраст, без цифры.
            - single !mine (MessageSquare) — один чужой чат: бледно, без цифры.
            - multi  (MessagesSquare) — 2+ чатов: mine → «+N» контраст (пересечение, ты и чужие);
              только чужие → без цифры, бледно (число убрано — бледная группа и так читается).
            - outside (User)          — правка мимо чатов (руками/Bash), бледно.
            Бледность: участвую (mine=true) → контраст (C.textSecondary); только чужие или
            outside (mine=false / правка руками) → ещё сильнее приглушённо (C.textMuted + opacity).
            Неопределённый случай (sessionFiles undefined и чужих нет) — бейджа нет: «мой» от
            «ничей» не отличить. Акцентный C.accent НЕ берём (гайд — за главное действие).
            Halo под цифрой (text-shadow цветом фона) отрывает её от значка на любом фоне.
            Тултип — только на десктопе (title не срабатывает по тапу). При hover бейдж
            остаётся (должен быть всегда), кнопка отката встаёт левее бейджа — осознанный обмен. */}
        {isWorking && (() => {
          const badge = fileChatBadge(f.path, changedBy, sessionFiles);
          if (!badge) return null;
          const title =
            badge.kind === 'multi'
              ? (badge.mine ? `Также меняли: ${badge.names.map(n => `«${n}»`).join(', ')}`
                            : `Меняли: ${badge.names.map(n => `«${n}»`).join(', ')}`)
            : badge.kind === 'single'
              ? (badge.mine ? 'Файл менял только этот чат' : `Менял: «${badge.name ?? ''}»`)
            : 'Правка вне чатов — файл не менял ни один чат';
          // Яркость: мой вклад → контраст; только чужие или outside (правка руками) → самая бледная группа
          const vivid = badge.kind !== 'outside' && badge.mine;
          const contrast = vivid ? C.textSecondary : C.textMuted;
          const icon =
            badge.kind === 'outside' ? <User size={12} strokeWidth={ICON_STROKE} />
            : badge.kind === 'multi' ? <MessagesSquare size={12} strokeWidth={ICON_STROKE} />
            : badge.mine ? <MessageSquareDot size={12} strokeWidth={ICON_STROKE} />
            : <MessageSquare size={12} strokeWidth={ICON_STROKE} />;
          // Цифра — только для пересечения (multi mine): «+N», ты и чужие. Для «только чужие»
          // число не рисуем: бледная группа и так читается как «не твоё», цифра лишняя
          const count = badge.kind === 'multi' && badge.mine ? `+${badge.count}` : null;
          return (
            <span
              title={title}
              style={{
                position: 'relative', display: 'inline-flex', alignItems: 'center',
                justifyContent: 'center', flexShrink: 0, marginLeft: 2, color: contrast,
                opacity: vivid ? 1 : 0.5,
              }}
            >
              {icon}
              {count && (
                <span style={{
                  position: 'absolute', top: -6, right: -8,
                  fontFamily: FONT.mono, fontSize: 8.5, fontWeight: 700, lineHeight: 1,
                  color: contrast,
                  // Halo цветом фона панели — отрывает цифру от значка на любом фоне строки
                  textShadow: `0 0 2px ${C.bgPanel}, 0 0 2px ${C.bgPanel}, 0 0 2px ${C.bgPanel}`,
                }}>{count}</span>
              )}
            </span>
          );
        })()}
      </div>
    );
  };

  // Строка коммита истории ветки (скоуп «ветка») — клик открывает экран коммита в центре
  const renderCommitRow = (c: GitLogEntry) => {
    const active = !!activeCommitSha && c.sha === activeCommitSha;
    const rowKey = `log:${c.sha}`;
    const hovered = hoveredRow === rowKey;
    return (
      <div
        key={c.sha}
        onClick={() => onOpenCommit(c.sha)}
        onMouseEnter={() => setHoveredRow(rowKey)}
        onMouseLeave={() => setHoveredRow(null)}
        style={{
          // Геометрия и выделение — как у строки документа в «Документах» и файла в
          // «Файлах»: та же высота ROW_H, тот же отступ и скругление, открытый коммит
          // выделяется тёплой заливкой с полоской у левого края, наведение — нейтральной
          display: 'flex', alignItems: 'center', gap: 5, height: ROW_H,
          padding: `1px ${SP.sm}px`, borderRadius: R.md, boxSizing: 'border-box',
          cursor: 'pointer',
          background: active ? C.accentMuted : hovered ? C.bgSelected : 'transparent',
          boxShadow: active ? `inset 2px 0 0 ${C.accent}` : undefined,
          transition: 'background 0.1s, box-shadow 0.1s',
        }}
      >
        {/* Автор — иконкой-ролью, как в «Что нового»: кто сделал, видно на глаз
            и без имени. Строка коммита узкая, поэтому имя — в подсказке.
            Имя резолвим по e-mail — иначе иконка разошлась бы с историей продукта */}
        {(() => {
          const who = authorName(c.author, c.email);
          return <span title={who} style={{ fontSize: 12, lineHeight: 1, flexShrink: 0 }}>{authorEmoji(who)}</span>;
        })()}
        {/* Заголовок — гарнитурой и цветом строки документа: выделяется только
            открытое (тёмный + 600), остальное вторичным */}
        <span title={c.subject} style={{
          flex: 1, minWidth: 0,
          fontFamily: FONT.sans, fontSize: FS.sm, lineHeight: 1.35,
          fontWeight: active ? 600 : 400,
          color: active ? C.textHeading : C.textSecondary,
          whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
        }}>{c.subject}</span>
        {/* Хвост строки — время коммита (HH:MM) + короткий хеш, приглушёнными.
            Дата ясна из разделителя группы дня, поэтому только время; полный
            relTime («2 ч назад») — в подсказке на всю мету. Хеш визуально
            подчинён временем (чуть тусклее), чтобы глазом раньше ловить часы */}
        {(() => {
          const t = Date.parse(c.date);
          const hhmm = isNaN(t) ? '' : new Date(t).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
          return (
            <span title={relTime(c.date)} style={{ display: 'flex', gap: 6, flexShrink: 0, fontFamily: FONT.mono, fontSize: FS.xs, color: C.textMuted }}>
              {hhmm && <span>{hhmm}</span>}
              <span style={{ opacity: 0.55 }}>{c.shortSha}</span>
            </span>
          );
        })()}
      </div>
    );
  };

  // Рекурсивный рендер дерева
  const renderTree = (nodes: TreeNode[], depth: number): React.ReactNode =>
    nodes.map(n => {
      if (n.file) return renderFileRow(n.file, depth, false);
      const collapsed = collapsedDirs.has(n.path);
      return (
        <div key={`d:${n.path}`}>
          {/* Строка папки — как в дереве «Файлов»: та же высота и отступ уровня, тот же
              шеврон с поворотом (два разных глифа дёргали строку при раскрытии),
              нейтральная иконка папки и подпись обычным шрифтом */}
          <div
            onClick={() => toggleDir(n.path)}
            style={{
              display: 'flex', alignItems: 'center', gap: 5, height: ROW_H, cursor: 'pointer',
              padding: `1px ${SP.sm}px`, paddingLeft: SP.sm + depth * INDENT,
              boxSizing: 'border-box', userSelect: 'none',
            }}
          >
            <span style={{ width: 12, flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', color: C.textMuted }}>
              <ChevronRight size={11} strokeWidth={ICON_STROKE}
                style={{ transform: collapsed ? 'none' : 'rotate(90deg)', transition: 'transform .15s ease' }} />
            </span>
            <Folder size={14} color={C.textSecondary} strokeWidth={ICON_STROKE} />
            <span style={{
              fontFamily: FONT.sans, fontSize: FS.sm, lineHeight: 1.35, fontWeight: 600, color: C.textSecondary,
              whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
            }}>{n.name}</span>
          </div>
          {!collapsed && renderTree(n.children, depth + 1)}
        </div>
      );
    });

  // === Контролы шапки карточки-панели ===
  // Раньше это была отдельная строка над списком (с подписью скоупа слева); теперь
  // кнопки живут в шапке панели, а подпись убрана — активный скоуп и так подсвечен
  // в нижнем селекторе. Состояние (вид, режим выбора, свёрнутые папки) остаётся
  // внутри компонента: наружу уходит не узел, а портал в слот шапки.
  //
  // Разделение внутри слота: списком файлов история ветки не управляется, поэтому
  // его контролы живут под !isBranch. А настройки репозитория нужны в ЛЮБОМ скоупе
  // (в документном режиме панель открывается сразу на ветке — там их и ищут), и
  // потому стоят вне этого условия.
  //
  // Шапки может не быть — на телефоне панель живёт вкладкой сайдбара, без карточки
  // PanelShell. Тогда те же контролы рисуются своей строкой в теле (приём DocsPanel):
  // без этого слот молча ничего не отрендерит и управление панелью пропадёт.
  const controls = (
    <>
        {!isBranch && <>
        {/* Режим выбора файлов (чекбоксы) — только для текущих изменений */}
        {isWorking && rows.length > 0 && canCommitOps && (
          <>
            <IconButton size="xs" title={selectMode ? 'Скрыть выбор файлов' : 'Выбрать файлы для коммита'}
              active={selectMode} onClick={() => setSelectMode(v => !v)}>
              <ListChecks size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
            </IconButton>
            {selectMode && (
              <IconButton size="xs" title={allSelected ? 'Снять все' : 'Выбрать все'}
                tone="accent" onClick={toggleAll}>
                {allSelected
                  ? <span style={{ fontSize: 13, fontWeight: 700 }}>—</span>
                  : <CheckCheck size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
              </IconButton>
            )}
          </>
        )}
        {/* Свернуть/развернуть на уровень — только в дереве */}
        {viewMode === 'tree' && dirDepths.size > 0 && (
          <>
            <IconButton size="xs" title="Свернуть на уровень" onClick={collapseOne}>
              <FoldVertical size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
            </IconButton>
            <IconButton size="xs" title="Развернуть на уровень" onClick={expandOne}>
              <UnfoldVertical size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
            </IconButton>
          </>
        )}
        {/* Фильтр «кто менял файл»: виден при активном чате в скоупе «Не зафиксировано»;
            в форме фиксации гаснет — там фильтр не действует. Иконка кнопки — та же,
            что у выбранного режима в меню и в полосе состояния ниже: активный фильтр
            читается прямо с кнопки, без её открытия */}
        {isWorking && sessionFiles !== undefined && (
          <IconButton size="xs" active={chatFilter !== 'all' || !!chatMenu} disabled={mode === 'commit'}
            title={chatFilter === 'all' ? 'Фильтр: кто менял файл' : `Фильтр: ${CHAT_FILTER_LABEL[chatFilter].toLowerCase()}`}
            onClick={e => setChatMenu(chatMenu ? null : e.currentTarget.getBoundingClientRect())}>
            {chatFilterIcon(chatFilter, ICON_SIZE.xs)}
          </IconButton>
        )}
        <IconSegmented<'list' | 'tree'>
          value={viewMode}
          onChange={setView}
          options={[
            { value: 'list', label: 'Списком', icon: <List size={14} strokeWidth={ICON_STROKE} /> },
            { value: 'tree', label: 'Деревом', icon: <ListTree size={14} strokeWidth={ICON_STROKE} /> },
          ]}
        />
        </>}
        {/* Настройки репозитория: авто-ведение истории, веб-UI git-сервера и стиль
            сообщений коммита. Кнопка безусловная — стиль настраивают и при чистом
            дереве, когда формы фиксации (её прежней точки входа) на экране нет.
            anchor-режим меню — слот шапки лежит внутри карточки с transform,
            и absolute-позиционирование уехало бы вместе с ней */}
        {canRepoSettings && <IconButton size="xs" title="Настройки репозитория" active={!!repoMenu}
          onClick={e => setRepoMenu(repoMenu ? null : e.currentTarget.getBoundingClientRect())}>
          <Settings size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
        </IconButton>}
    </>
  );

  const headerControls = hasPanelHeader
    ? <PanelHeaderSlot>{controls}</PanelHeaderSlot>
    : (
      <div style={{
        flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 4,
        padding: '8px 12px', borderBottom: `1px solid ${C.border}`,
      }}>{controls}</div>
    );

  // Меню фильтра «кто менял файл» — портал по якорю кнопки в шапке. Выбор ОДИН
  // (взаимоисключающие вопросы к списку), поэтому пункты с галочкой-точкой, а не
  // чекбоксами. Счётчик справа отвечает «сколько получу, если нажму»: считается по
  // полному рабочему дереву и от текущего выбора не зависит. Пункт с нулём остаётся
  // на месте приглушённым — иначе состав меню прыгал бы после каждого хода ИИ
  const chatMenuEl = chatMenu && chatFilterCounts && (
    <Menu anchor={chatMenu} minWidth={230} maxHeight={CHAT_FILTER_ORDER.length * 38 + 12} onClose={() => setChatMenu(null)}>
      {CHAT_FILTER_ORDER.map(m => {
        const n = chatFilterCounts[m];
        const active = chatFilter === m;
        // Пустую корзину выбрать можно, но она приглушена: список станет пустым, и
        // об этом честно скажет пустое состояние. Запрещать нечего — это не действие
        const dim = n === 0 && m !== 'all';
        return (
          <MenuItem
            key={m}
            icon={active ? <Check size={15} strokeWidth={2} color={C.accent} /> : chatFilterIcon(m, 15)}
            label={
              <span style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', minWidth: 0, opacity: dim ? 0.55 : 1 }}>
                <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: active ? 600 : 400 }}>
                  {CHAT_FILTER_LABEL[m]}
                </span>
                <span style={{ flexShrink: 0, fontFamily: FONT.mono, fontSize: FS.xs, color: C.textMuted }}>{n}</span>
              </span>
            }
            onClick={() => { setChatFilter(m); setChatMenu(null); }}
          />
        );
      })}
    </Menu>
  );

  // Меню настроек репозитория — портал по якорю кнопки в шапке
  const repoMenuEl = repoMenu && (
    // Высота карточки зависит от состава: пункты про Forgejo и сам блок remote
    // появляются не всегда — считаем по фактически видимым строкам
    <Menu anchor={repoMenu} minWidth={260} maxHeight={remote ? 200 : 60} onClose={() => setRepoMenu(null)}>
      {/* Настройки авто-ведения истории — только когда remote-инфо загружено */}
      {remote && canAutoCommit && <>
        <MenuItem
          icon={remote.autoCommit ? <Check size={15} strokeWidth={2} /> : <></>}
          label={
            <span title="Каждый ход ИИ фиксируется коммитом. Для документов; не для кода с параллельной ручной работой">
              Авто-сохранение после хода ИИ
            </span>
          }
          onClick={handleToggleAutoCommit}
        />
        <MenuItem
          disabled={!remote.autoCommit}
          icon={remote.autoCommit && remote.autoPush ? <Check size={15} strokeWidth={2} /> : <></>}
          label="…и отправлять на сервер"
          onClick={handleToggleAutoPush}
        />
        {remote.serverEnabled && (
          <MenuItem
            icon={<ExternalLink size={15} strokeWidth={ICON_STROKE} />}
            label="Вход в Forgejo…"
            onClick={() => { setRepoMenu(null); void openForgejoCreds(); }}
          />
        )}
        {remote.htmlUrl && (
          <MenuItem
            icon={<ExternalLink size={15} strokeWidth={ICON_STROKE} />}
            label="Открыть в Forgejo"
            onClick={() => { setRepoMenu(null); window.open(remote.htmlUrl!, '_blank', 'noopener'); }}
          />
        )}
        <MenuSep />
      </>}
      {/* Стиль сообщений коммита: правила для ✨-генерации и делегированного чату
          коммита. Прежде открывался только шестерёнкой внутри формы фиксации —
          при чистом дереве до него было не добраться */}
      <MenuItem
        icon={<Sparkles size={15} strokeWidth={ICON_STROKE} />}
        label="Стиль сообщений коммита…"
        onClick={() => { setRepoMenu(null); setPromptOpen(true); }}
      />
    </Menu>
  );

  // Проект вне git: показывать нечего — вместо пустых зон предлагаем подключить
  // репозиторий. Ждём загрузки статуса, иначе экран моргнёт этим состоянием
  if (st.statusLoaded && !status?.isRepo) {
    return (
      <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>
        <EmptyState
          icon={<GitBranch size={ICON_SIZE.xl} strokeWidth={ICON_STROKE} />}
          title="Проект без git"
          subtitle="В папке проекта будет создан репозиторий — появится история правок и фиксация изменений. Если настроен сервер Forgejo, также будет создан удалённый репозиторий."
          action={canGitInit ? (
            <Button size="md" variant="primary" disabled={gitInitBusy} onClick={() => void handleGitInit()}>
              {gitInitBusy ? 'Подключаю…' : 'Подключить git'}
            </Button>
          ) : undefined}
        />
        {gitInitError && (
          <div style={{ padding: '0 16px', fontSize: 12.5, color: C.dangerText, fontFamily: FONT.sans, lineHeight: 1.45, textAlign: 'center' }}>
            {gitInitError}
          </div>
        )}
      </div>
    );
  }

  return (
    <div ref={railRef} style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      {headerControls}
      {chatMenuEl}
      {repoMenuEl}
      {st.error && (
        <div onClick={() => clearGitError(project.id)} title="Скрыть"
          style={{ margin: '8px 12px', fontSize: 12, color: C.dangerText, fontFamily: FONT.sans, lineHeight: 1.4, cursor: 'pointer' }}>
          {st.error}
        </div>
      )}

      {/* Полоса состояния списка — вплотную под шапкой, во всю ширину: список ниже
          показывает НЕ полный git status, и без пометки читался бы как он.
          Два случая, одна геометрия: включённый фильтр чата (accent) и открытый
          неопубликованный коммит (серая). Выше не встать — на десктопе шапка панели
          живёт снаружи (PanelHeaderSlot — портал в карточку). Крестик справа снимает
          состояние: у фильтра — сбрасывает его в «все файлы» (одним кликом, не заходя
          в меню), у скоупа — возвращает к рабочему дереву */}
      {(chatFilterOn || scopeCommit || isBranch) && (
        <div style={{
          flexShrink: 0, display: 'flex', alignItems: 'center', gap: 5, minHeight: 24,
          padding: '0 4px 0 10px', fontSize: 11, fontFamily: FONT.sans, lineHeight: 1.35,
          background: chatFilterOn ? C.accentLight : C.bgSelected,
          borderBottom: `1px solid ${chatFilterOn ? C.accentMuted : C.border}`,
          color: chatFilterOn ? C.accent : C.textSecondary,
          whiteSpace: 'nowrap', overflow: 'hidden',
        }}>
          {/* Иконка та же, что у источника состояния (кнопка фильтра в шапке / строка
              коммита / строка ветки внизу) — полоса читается как его продолжение */}
          {chatFilterOn ? <span style={{ display: 'flex', flexShrink: 0 }}>{chatFilterIcon(chatFilter, 12)}</span>
            : scopeCommit ? <GitCommit size={12} strokeWidth={ICON_STROKE} style={{ flexShrink: 0 }} />
              : <GitBranch size={12} strokeWidth={ICON_STROKE} style={{ flexShrink: 0 }} />}
          <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}
            title={scopeCommit?.subject}>
            {chatFilterOn
              ? `${CHAT_FILTER_BANNER[chatFilter]} · ${visibleRows.length} из ${workingFiles.length}`
              : scopeCommit
                ? `Неопубликованный коммит · ${scopeCommit.subject}`
                : `История ветки · ${status?.branch ?? '—'}`}
          </span>
          {/* Снятие состояния: у фильтра — вернуть все файлы, у скоупа-«прошлого» —
              вернуться к рабочему дереву. Тот же жест, что закрывает форму фиксации
              ниже. Габарит кнопки (24) задаёт высоту полосы */}
          <IconButton size="xs"
            title={chatFilterOn ? 'Показать все файлы'
              : scopeCommit ? 'Закрыть просмотр коммита' : 'Закрыть историю ветки'}
            onClick={() => { if (chatFilterOn) setChatFilter('all'); else selectScope('working'); }}>
            <X size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          </IconButton>
        </div>
      )}

      {/* === Верхняя зона: файлы активного скоупа (видны всегда, даже при фиксации).
             Своей шапки у зоны нет — управление списком уехало в шапку карточки
             панели (см. headerControls выше) === */}
      <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        {/* Тело: история ветки (скоуп «ветка») ИЛИ список/дерево файлов */}
        <div style={{ flex: 1, overflowY: 'auto', padding: '8px 4px 6px' }}>
          {isBranch ? (
            pushedCommits.length === 0 ? (
              <div style={{ padding: '20px 12px', textAlign: 'center', fontSize: 12.5, color: C.textMuted, fontFamily: FONT.sans }}>
                {st.logLoaded ? 'Нет опубликованных коммитов' : 'Загрузка…'}
              </div>
            ) : commitDays.map(g => {
              const dayCollapsed = collapsedDays.has(g.title);
              return (
                <div key={g.title}>
                  {/* Разделитель дня сворачивает свою группу — как подпись папки в
                      «Документах». Кликом по подписи И по линиям: onClick вешается на
                      весь разделитель, а не на текст, поэтому попасть легко.
                      align/линии оставлены прежними (по центру, две черты) */}
                  <ListDateDivider
                    title={g.title}
                    onClick={() => toggleDay(g.title)}
                    titleAttr={`${g.title} — ${dayCollapsed ? 'показать' : 'скрыть'} коммиты`}
                    leading={
                      // Ширина как у иконки автора в строке коммита — шеврон встаёт
                      // с ними в одну колонку, левый край читается одной линией
                      <span style={{ width: 12, flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                        <ChevronRight
                          size={12} strokeWidth={2.4}
                          style={{
                            color: C.textMuted,
                            // Поворотом, а не второй иконкой: состояние читается как
                            // продолжение движения, подпись не дёргается при смене
                            transform: dayCollapsed ? 'none' : 'rotate(90deg)',
                            transition: 'transform .15s ease',
                          }}
                        />
                      </span>
                    }
                    trailing={dayCollapsed
                      ? <span style={{ flexShrink: 0, fontSize: FS.xs, color: C.textMuted }}>{g.items.length}</span>
                      : undefined}
                  />
                  {/* Плавное сворачивание — тем же приёмом, что группы в «Документах»:
                      grid-строка едет 0fr↔1fr, содержимое режется overflow. visibility
                      гасится ПОСЛЕ анимации — иначе скрытые строки остаются в порядке
                      обхода табом */}
                  <div style={{
                    display: 'grid',
                    gridTemplateRows: dayCollapsed ? '0fr' : '1fr',
                    transition: dayCollapsed
                      ? `grid-template-rows ${EXPAND_MS}ms ease, visibility 0s linear ${EXPAND_MS}ms`
                      : `grid-template-rows ${EXPAND_MS}ms ease`,
                    visibility: dayCollapsed ? 'hidden' : 'visible',
                  }}>
                    <div style={{ overflow: 'hidden', minHeight: 0 }}>
                      {g.items.map(renderCommitRow)}
                    </div>
                  </div>
                </div>
              );
            })
          ) : visibleRows.length === 0 ? (
            <div style={{ padding: '20px 12px', textAlign: 'center', fontSize: 12.5, color: C.textMuted, fontFamily: FONT.sans }}>
              {/* Фильтр спрятал все строки при непустом git status — говорим об этом
                  явно (формулировкой под выбранный режим), а не притворяемся чистым деревом */}
              {isWorking
                ? (chatFilterOn && rows.length > 0 ? CHAT_FILTER_EMPTY[chatFilter] : 'Рабочее дерево чистое')
                : 'Нет файлов'}
            </div>
          ) : viewMode === 'tree'
            ? renderTree(tree, 0)
            : visibleRows.map(f => renderFileRow(f, 0, true))}
        </div>
      </div>

      {/* Плашка документного режима — над селектором скоупов: она про рабочее дерево,
          и стоять должна рядом со строкой «Не зафиксировано», которую замещает по
          смыслу. Видна в любом скоупе: состояние «сохранено / ждёт хода» одинаково
          важно и когда смотришь историю. Кнопки push здесь нет — публикацией
          заведует «Опубликовать» в ряду ветки. */}
      {docMode && mode === 'list' && (
        <div style={{
          margin: '0 10px 8px', padding: '9px 12px', borderRadius: R.lg, flexShrink: 0,
          background: pendingCount === 0 ? C.successBg : C.warningBg,
          display: 'flex', alignItems: 'center', gap: 8,
        }}>
          <span style={{ flex: 1, minWidth: 0, fontSize: 12, fontFamily: FONT.sans, lineHeight: 1.4, color: pendingCount === 0 ? C.successText : C.warningText }}>
            {pendingCount === 0
              ? 'Все изменения сохранены — история ведётся автоматически'
              : `Изменений: ${pendingCount} — сохранятся после хода ИИ`}
          </span>
          {pendingCount > 0 && canSaveNow && (
            <Button size="sm" variant="primary" disabled={savingNow || st.busy} onClick={() => void handleSaveNow()}>
              {savingNow ? 'Сохраняю…' : 'Сохранить сейчас'}
            </Button>
          )}
        </div>
      )}

      {/* === Нижняя зона: форма фиксации ИЛИ селектор скоупов === */}
      {mode === 'commit' && canCommitOps ? (
        <div style={{ borderTop: `1px solid ${C.border}`, padding: '8px 10px 10px', flexShrink: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Pencil size={14} strokeWidth={ICON_STROKE} color={C.accent} />
            <span style={{ flex: 1, fontSize: 12, fontWeight: 600, color: C.textSecondary }}>Фиксация · {selectedCount} файл(ов)</span>
            <IconButton size="xs" title="Закрыть" onClick={() => setMode('list')}>
              <X size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
            </IconButton>
          </div>
          {/* Двухстрочное поле с автоувеличением + ✨ в углу */}
          <div style={{ position: 'relative' }}>
            <TextArea
              value={summary}
              onChange={setSummary}
              placeholder="Опишите изменения"
              autoFocus
              autoGrow
              minHeight={commitBodyH}
              style={{ paddingRight: 34 }}
            />
            {canAiMessage && <span
              onClick={() => { if (!aiBusy) void handleAi(); }}
              title="Сгенерировать описание"
              style={{ position: 'absolute', right: 9, top: 9, cursor: 'pointer', display: 'flex' }}
            >
              {aiBusy
                ? <span style={{ width: 13, height: 13, borderRadius: '50%', border: `2px solid ${C.track}`, borderTopColor: C.accent, animation: 'cc-spin 0.6s linear infinite' }} />
                : <Sparkles size={15} strokeWidth={ICON_STROKE} color={C.accent} />}
            </span>}
          </div>
          {/* Действия: настройки слева; делегирование чату + «Зафиксировать» справа
              в один ряд. nowrap + primary flexShrink:0 — «Зафиксировать» всегда стоит
              на своём месте справа и не перескакивает на другую строку; при нехватке
              места ужимаются вторичные кнопки, а не главная */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <IconButton size="sm" title="Настройки промпта коммита" onClick={() => setPromptOpen(true)}>
              <Settings size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
            </IconButton>
            <div style={{ marginLeft: 'auto', minWidth: 0, display: 'flex', alignItems: 'center', justifyContent: 'flex-end', flexWrap: 'nowrap', gap: 6, overflow: 'hidden' }}>
              <button onClick={() => onCommit?.('chat')} title="Зафиксировать в текущем чате"
                style={{ ...chatBtnStyle, minWidth: 0, overflow: 'hidden' }}>
                <MessageSquare size={13} strokeWidth={ICON_STROKE} color={C.accent} /> В чате
              </button>
              <button onClick={() => onCommit?.('newChat')} title="Зафиксировать в новом чате"
                style={{ ...chatBtnStyle, minWidth: 0, overflow: 'hidden' }}>
                <MessageSquarePlus size={13} strokeWidth={ICON_STROKE} color={C.accent} /> В новом
              </button>
              <span style={{ flexShrink: 0, display: 'flex' }}>
                <Button variant="primary" size="sm" disabled={!canCommit} loading={st.busy} onClick={() => void doCommit()}>
                  Зафиксировать
                </Button>
              </span>
            </div>
          </div>
        </div>
      ) : (
        // Правого padding у зоны НЕТ: отступ справа даёт жёлоб скролла ниже
        // (scrollbar-gutter, ширина полосы 10 = правому отступу ряда ветки).
        // Свой padding сложился бы с жёлобом в двойной зазор
        <div style={{ borderTop: `1px solid ${C.border}`, padding: '6px 0 6px 8px', flexShrink: 0 }}>
          {/* Хендл ресайза высоты зоны скоупов — когда есть что скроллить (стэши/коммиты) */}
          {(st.stashes.length > 0 || st.unpushed.length > 0) && (
            <div
              onPointerDown={handleScopeResize}
              title="Потяните, чтобы изменить высоту зоны"
              style={{ height: 9, margin: '-6px 0 2px -8px', cursor: 'row-resize', touchAction: 'none', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
            >
              <div style={{ width: 30, height: 3, borderRadius: 2, background: C.border }} />
            </div>
          )}
          {/* Скролл скоупов: «Не зафиксировано» → стэши → коммиты; высота — хендлом.
              Справа ВСЕГДА зарезервированы те же SCROLLBAR_W: пока скроллить нечего
              — обычным padding (полосы нет вовсе), когда список перерос высоту —
              жёлобом полосы. Ширина строк от этого не меняется, и появление скролла
              не двигает кнопки. Голый scrollbar-gutter: stable не годится — он рисует
              пустой жёлоб даже на одной строке */}
          <div style={{
            maxHeight: scopeH,
            overflowY: scopeCanScroll ? 'auto' : 'hidden',
            ...(scopeCanScroll ? { scrollbarGutter: 'stable' } : { paddingRight: SCROLLBAR_W }),
          }}>
              {/* «Не зафиксировано» — первым элементом списка, показываем всегда
                  (даже при чистом дереве); при пустом дереве — без кнопок и счётчика */}
              <div
                onClick={() => selectScope('working')}
                onMouseEnter={() => setHoveredRow('scope:working')}
                onMouseLeave={() => setHoveredRow(null)}
                style={scopeRowStyle(isWorking, hoveredRow === 'scope:working')}
              >
                <Pencil size={14} strokeWidth={ICON_STROKE} color={C.textSecondary} style={{ flexShrink: 0 }} />
                <span style={{ flex: 1, minWidth: 0, fontFamily: FONT.sans, fontSize: FS.sm, color: isWorking ? C.textHeading : C.textSecondary, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>Не зафиксировано</span>
                {/* Счётчик файлов — всегда (при чистом дереве 0), перед кнопками:
                    сколько правок ждёт фиксации, видно и с раскрытыми действиями.
                    Ширина под compact-кнопку (24) — держит колонку правой меты */}
                <span
                  title={chatFilterOn ? `${visibleRows.length} из ${workingFiles.length}` : undefined}
                  style={{ fontFamily: FONT.mono, fontSize: 10, color: C.textMuted, width: 22, textAlign: 'center', flexShrink: 0 }}
                >{chatFilterOn ? visibleRows.length : workingFiles.length}</span>
                {/* Есть изменения и скоуп активен: отмена всех + «Зафиксировать».
                    Главное действие — крайним справа, разрушительное перед ним */}
                {workingFiles.length > 0 && isWorking && (
                  <>
                    {canDiscardAll && <IconButton size="xs" title="Отменить все изменения"
                      onClick={e => { e.stopPropagation(); setDiscardAllConfirm(true); }}>
                      <Undo2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    </IconButton>}
                    {canCommitOps && <button
                      onClick={e => { e.stopPropagation(); void openCommitForm(); }}
                      title="Зафиксировать изменения"
                      style={{ ...commitBtnStyle, marginLeft: 'auto', ...(compactActions ? { width: ACTION_BTN_W_ICON } : null) }}
                    >
                      <Check size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} style={{ flexShrink: 0 }} />
                      {!compactActions && 'Зафиксировать'}
                    </button>}
                  </>
                )}
              </div>

              {/* Отложенное (stash): кнопки pop/drop появляются на месте времени по
                  наведению, а на тач-раскладке — те же действия долгим нажатием */}
              {st.stashes.map((s: GitStashEntry) => {
                const rowKey = `stash:${s.index}`;
                const hovered = hoveredRow === rowKey;
                const active = activeScope === rowKey;
                return (
                  <div
                    key={rowKey}
                    onClick={() => selectScope(rowKey)}
                    onMouseEnter={() => setHoveredRow(rowKey)}
                    onMouseLeave={() => setHoveredRow(null)}
                    {...pressProps(rowKey, () => { if (canStashOps) setTouchMenu({ kind: 'stash', stash: s }); })}
                    style={scopeRowStyle(active, hovered, pressingKey === rowKey)}
                  >
                    <Archive size={14} strokeWidth={ICON_STROKE} color={C.textSecondary} style={{ flexShrink: 0 }} />
                    <span title={s.message} style={{ flex: 1, minWidth: 0, fontFamily: FONT.sans, fontSize: FS.sm, fontWeight: active ? 600 : 400, color: active ? C.textHeading : C.textSecondary, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {s.message || `stash@{${s.index}}`}
                    </span>
                    {/* Время — всегда в потоке (держит высоту строки); под кнопками при ховере прячем */}
                    <span title={relTime(s.date)} style={{ fontFamily: FONT.mono, fontSize: 10, color: C.textMuted, flexShrink: 0, opacity: hovered && !st.busy && canStashOps ? 0 : 1 }}>{relTime(s.date)}</span>
                    {/* Кнопки — absolute поверх времени, не двигают layout */}
                    {hovered && !st.busy && canStashOps && (
                      <span style={{ position: 'absolute', right: 0, top: '50%', transform: 'translateY(-50%)', display: 'flex', alignItems: 'center', gap: 2 }}>
                        <IconButton size="xs" tone="accent" title="Вернуть изменения (pop)"
                          onClick={e => { e.stopPropagation(); if (active) setActiveScope('working'); void gitStashPop(project.id, s.index); }}>
                          <ArchiveRestore size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        </IconButton>
                        <IconButton size="xs" tone="danger" color={C.danger} title="Удалить стэш"
                          onClick={e => { e.stopPropagation(); setStashDropConfirm(s); }}>
                          <Trash2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        </IconButton>
                      </span>
                    )}
                  </div>
                );
              })}
              {st.unpushed.map((c: GitLogEntry) => {
                const active = activeScope === c.sha;
                const rowKey = `unp:${c.sha}`;
                const hovered = hoveredRow === rowKey;
                return (
                  <div
                    key={c.sha}
                    onClick={() => selectScope(c.sha)}
                    onMouseEnter={() => setHoveredRow(rowKey)}
                    onMouseLeave={() => setHoveredRow(null)}
                    style={scopeRowStyle(active, hovered)}
                  >
                    <GitCommit size={14} strokeWidth={ICON_STROKE} color={C.textSecondary} style={{ flexShrink: 0 }} />
                    <span title={c.subject} style={{ flex: 1, minWidth: 0, fontFamily: FONT.sans, fontSize: FS.sm, fontWeight: active ? 600 : 400, color: active ? C.textHeading : C.textSecondary, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{c.subject}</span>
                    {/* Открыть коммит в центре — кнопкой ПЕРЕД хешом, а не кликом по
                        строке: клик по строке выбирает скоуп (файлы коммита в верхней
                        зоне), и второе действие ему не навесить. Видна по наведению И
                        у выбранного коммита — иначе на тач-раскладке до неё не добраться,
                        а после клика она исчезала бы из-под курсора. В потоке (не
                        absolute, как у стэша): здесь она соседствует с хешом, а не
                        замещает его, и flex:1 у заголовка абсорбирует ширину — строка
                        не дёргается */}
                    {(hovered || active) && (
                      <IconButton size="xs" title="Открыть коммит"
                        style={{ flexShrink: 0 }}
                        onClick={e => { e.stopPropagation(); selectScope(c.sha); onOpenCommit(c.sha); }}>
                        <FileDiff size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                      </IconButton>
                    )}
                    <span title={relTime(c.date)} style={{ fontFamily: FONT.mono, fontSize: 10, color: C.textMuted, flexShrink: 0 }}>{c.shortSha}</span>
                  </div>
                );
              })}
          </div>
        </div>
      )}

      {/* === Ветка: капсула split-button (тело = коммиты ветки, стрелка = меню веток)
             + fetch/pull/публикация иконками; в режиме фиксации скрыта === */}
      {mode === 'list' && (
      <div style={{ padding: '0 10px 6px 8px', flexShrink: 0 }}>
        {/* Разделитель + воздух: отбиваем ряд ветки от скролла скоупов выше */}
        <div style={{ height: 1, background: C.borderLight, margin: '2px 6px 6px' }} />
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <div style={{ position: 'relative', flex: 1, minWidth: 0, display: 'flex' }}>
            {/* Капсула с рамкой = явный контрол (читается кликабельной и без ховера,
                живёт на тач). Активный скоуп «ветка» / открытое меню — accent */}
            <div
              onMouseEnter={() => setBranchHover(true)}
              onMouseLeave={() => setBranchHover(false)}
              style={{
                flex: 1, minWidth: 0, display: 'flex', alignItems: 'stretch', overflow: 'hidden',
                border: `1px solid ${(isBranch || branchMenu) ? C.accent : branchHover ? C.textMuted : C.border}`, borderRadius: 8,
                // Отклик на наведение — как у строк скоупов выше: нейтральная подложка.
                // Выбранный скоуп «ветка» остаётся accent и hover-ом не перебивается
                background: (isBranch || branchMenu) ? C.accentLight : branchHover ? C.bgSelected : C.bgWhite,
                transition: 'background 0.1s, border-color 0.1s',
              }}
            >
              {/* Тело = выбор скоупа «ветка»: список её коммитов открывается в верхней зоне */}
              <div
                onClick={() => selectScope('branch')}
                title={status?.branch ?? undefined}
                style={{
                  // ROW_H - 2: рамка капсулы (1px сверху и снизу) добирает до ровно
                  // ROW_H — внешняя высота совпадает со строкой скоупа «Изменений»
                  flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 6, minHeight: ROW_H - 2,
                  padding: '1px 8px', cursor: 'pointer', textAlign: 'left',
                }}
              >
                {st.busy
                  ? <span style={{ width: 13, height: 13, flexShrink: 0, borderRadius: '50%', border: `2px solid ${C.track}`, borderTopColor: C.accent, animation: 'cc-spin 0.6s linear infinite' }} />
                  : <GitBranch size={13} strokeWidth={ICON_STROKE} color={isBranch ? C.accent : C.textSecondary} style={{ flexShrink: 0 }} />}
                <span style={{ flex: 1, minWidth: 0, fontSize: 12, color: isBranch ? C.accent : C.textHeading, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {status?.detached ? `${status.branch ?? 'HEAD'} (detached)` : (status?.branch ?? '—')}
                </span>
                {(ahead > 0 || (status?.behind ?? 0) > 0) && (
                  <span style={{ fontFamily: FONT.mono, fontSize: 10, color: isBranch ? C.accent : C.textMuted, flexShrink: 0, display: 'flex', gap: 3 }}>
                    {ahead > 0 && <span>↑{ahead}</span>}
                    {(status?.behind ?? 0) > 0 && <span>↓{status?.behind}</span>}
                  </span>
                )}
              </div>
              {/* Вертикальный разделитель отбивает стрелку от тела — видно, что это
                  отдельное действие (меню веток), а не часть выбора скоупа */}
              {canBranchOps && <>
              <div style={{ width: 1, flexShrink: 0, background: (isBranch || branchMenu) ? C.accentMuted : C.border }} />
              <button
                onClick={e => { e.stopPropagation(); openBranchMenu(e.currentTarget.getBoundingClientRect()); }}
                disabled={st.busy}
                title="Выбрать ветку"
                style={{
                  display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, width: 26,
                  border: 'none', background: 'transparent', cursor: st.busy ? 'default' : 'pointer',
                }}
              >
                <ChevronDown size={14} strokeWidth={ICON_STROKE} color={(branchMenu || isBranch) ? C.accent : C.textMuted} />
              </button>
              </>}
            </div>
            {/* anchor-режим (портал по якорю стрелки): панель живёт в карточке с
                transform, и absolute-меню обрезалось её рамками — как у repoMenu */}
            {branchMenu && (
              <Menu anchor={branchMenu} minWidth={220} onClose={() => setBranchMenu(null)}>
                {st.branches.map(b => (
                  <MenuItem
                    key={b.name}
                    icon={b.current ? <Check size={15} strokeWidth={2} /> : <></>}
                    label={<span style={{ fontFamily: FONT.mono, fontSize: 12.5 }}>{b.name}</span>}
                    onClick={() => handleCheckout(b.name)}
                  />
                ))}
                {st.branches.length === 0 && (
                  <div style={{ padding: '8px 10px', fontSize: 12, color: C.textMuted }}>Загрузка…</div>
                )}
                <div style={{ height: 1, background: C.border, margin: '4px 6px' }} />
                <MenuItem icon={<Plus size={15} strokeWidth={ICON_STROKE} />} label="Новая ветка…"
                  onClick={() => { setBranchMenu(null); setNewBranchOpen(true); }} />
              </Menu>
            )}
          </div>
          {/* Обмен с remote по нарастанию: сначала лёгкий fetch, за ним pull */}
          {/* Габарит кнопок ряда — ровно ROW_H, как у капсулы слева и строк скоупов выше */}
          {canRemote && <>
          <IconButton size="xs" title="Проверить обновления (fetch)" disabled={st.busy}
            style={{ width: ROW_H, height: ROW_H }} onClick={handleFetch}>
            <RefreshCw size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          </IconButton>
          <IconButton size="xs" title="Забрать и слить (pull)" disabled={st.busy}
            style={{ width: ROW_H, height: ROW_H }} onClick={handlePull}>
            <ArrowDownToLine size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          </IconButton>
          {/* Публикация — с подписью, тем же примитивом и размером, что «Зафиксировать»
              в строке скоупа выше: два главных действия панели читаются как пара.
              Число коммитов не дублируем, оно видно стрелкой ↑N в капсуле. Нечего
              публиковать → гаснет, но остаётся на месте (ряд не прыгает).
              Ширина подписи фиксированная, поэтому ряд не переверстывается, когда
              капсула ветки меняет длину имени */}
          <button
            onClick={() => setPublishConfirm(true)}
            disabled={!canPublish || st.busy}
            title={canPublish
              ? `Опубликовать (git push): ${ahead || st.unpushed.length} коммит(ов)`
              : 'Публиковать нечего'}
            style={{
              ...publishBtnStyle,
              cursor: canPublish && !st.busy ? 'pointer' : 'default',
              opacity: canPublish && !st.busy ? 1 : 0.4,
              ...(compactActions ? { width: ACTION_BTN_W_ICON } : null),
            }}
          >
            <UploadCloud size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} style={{ flexShrink: 0 }} />
            {!compactActions && 'Опубликовать'}
          </button>
          </>}
        </div>
      </div>
      )}

      {/* === Действия строки на тач-раскладке (долгое нажатие) ===
             Шторкой, а не меню по курсору: курсора нет, а список действий короткий.
             Тот же приём, что в дереве «Файлов» */}
      {touchMenu && (
        <Modal
          width={MODAL_W.form}
          onClose={() => setTouchMenu(null)}
          title={touchMenu.kind === 'file' ? 'Файл' : 'Отложенные изменения'}
          subtitle={
            <span style={{ fontFamily: FONT.mono, color: C.textPrimary }}>
              {touchMenu.kind === 'file'
                ? splitPath(touchMenu.file.path)[1]
                : (touchMenu.stash.message || `stash@{${touchMenu.stash.index}}`)}
            </span>
          }
        >
          <div style={{ display: 'flex', flexDirection: 'column', margin: '0 -6px' }}>
            {touchMenu.kind === 'file' ? (
              <MenuItem
                icon={<Undo2 size={15} strokeWidth={ICON_STROKE} />}
                label="Отменить изменения"
                danger
                onClick={() => { const p = touchMenu.file.path; setTouchMenu(null); setDiscardPath(p); }}
              />
            ) : (
              <>
                <MenuItem
                  icon={<ArchiveRestore size={15} strokeWidth={ICON_STROKE} />}
                  label="Вернуть изменения"
                  onClick={() => {
                    const s = touchMenu.stash;
                    setTouchMenu(null);
                    if (activeScope === `stash:${s.index}`) setActiveScope('working');
                    void gitStashPop(project.id, s.index);
                  }}
                />
                <MenuItem
                  icon={<Trash2 size={15} strokeWidth={ICON_STROKE} />}
                  label="Удалить"
                  danger
                  onClick={() => { const s = touchMenu.stash; setTouchMenu(null); setStashDropConfirm(s); }}
                />
              </>
            )}
          </div>
        </Modal>
      )}

      {/* === Подтверждение отмены изменений === */}
      {discardPath && (
        <Modal
          width={MODAL_W.confirm}
          onClose={() => setDiscardPath(null)}
          title="Отменить изменения"
          subtitle={<span style={{ fontFamily: FONT.mono, color: C.textPrimary }}>{discardPath}</span>}
          footer={
            <ModalActions
              confirmLabel="Отменить изменения"
              confirmVariant="danger"
              onConfirm={() => { const p = discardPath; setDiscardPath(null); void gitDiscard(project.id, p); }}
              onCancel={() => setDiscardPath(null)}
            />
          }
        >
          <div style={{ fontSize: 13, color: C.textSecondary, fontFamily: FONT.sans, lineHeight: 1.5 }}>
            Правки в <span style={{ fontFamily: FONT.mono, color: C.textPrimary }}>{splitPath(discardPath)[1]}</span> будут потеряны безвозвратно.
          </div>
        </Modal>
      )}

      {/* === Подтверждение отмены ВСЕХ изменений === */}
      {discardAllConfirm && (
        <Modal
          width={MODAL_W.confirm}
          onClose={() => setDiscardAllConfirm(false)}
          title="Отменить все изменения"
          subtitle={<span>{workingFiles.length} файл(ов) в рабочем дереве</span>}
          footer={
            <ModalActions
              confirmLabel="Отменить все"
              confirmVariant="danger"
              onConfirm={() => { setDiscardAllConfirm(false); setActiveScope('working'); void gitDiscardAll(project.id); }}
              onCancel={() => setDiscardAllConfirm(false)}
            />
          }
        >
          <div style={{ fontSize: 13, color: C.textSecondary, fontFamily: FONT.sans, lineHeight: 1.5 }}>
            Все незафиксированные правки будут сброшены к последнему коммиту, а новые (неотслеживаемые) файлы — удалены безвозвратно. Игнорируемые файлы (сборки, артефакты) не тронем.
          </div>
        </Modal>
      )}

      {/* === Подтверждение публикации: диалог сам сверяется с origin и выбирает
             push либо «Подтянуть и опубликовать»; общий с git-баром чата. После
             успеха он шлёт cc-git-open-working — панель вернётся на «Не зафиксировано» === */}
      {publishConfirm && (
        <PublishDialog projectId={project.id} onClose={() => setPublishConfirm(false)} />
      )}

      {/* === Подтверждение удаления стэша === */}
      {stashDropConfirm && (
        <Modal
          width={MODAL_W.confirm}
          onClose={() => setStashDropConfirm(null)}
          title="Удалить стэш"
          subtitle={<span style={{ fontFamily: FONT.mono, color: C.textPrimary }}>{stashDropConfirm.message || `stash@{${stashDropConfirm.index}}`}</span>}
          footer={
            <ModalActions
              confirmLabel="Удалить"
              confirmVariant="danger"
              onConfirm={() => { const i = stashDropConfirm.index; if (activeScope === `stash:${i}`) setActiveScope('working'); setStashDropConfirm(null); void gitStashDrop(project.id, i); }}
              onCancel={() => setStashDropConfirm(null)}
            />
          }
        >
          <div style={{ fontSize: 13, color: C.textSecondary, fontFamily: FONT.sans, lineHeight: 1.5 }}>
            Отложенные изменения будут удалены безвозвратно.
          </div>
        </Modal>
      )}

      {/* === Данные входа в веб-UI Forgejo (приватные репо анониму отдают 404) === */}
      {forgejoCreds && (
        <Modal
          width={MODAL_W.confirm}
          onClose={() => setForgejoCreds(null)}
          title="Вход в Forgejo"
          subtitle="Логин и пароль для веб-интерфейса git-сервера"
          footer={<ModalActions confirmLabel="Готово" onConfirm={() => setForgejoCreds(null)} onCancel={() => setForgejoCreds(null)} />}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, fontFamily: FONT.mono, fontSize: 13 }}>
            <div style={{ display: 'flex', gap: 8 }}>
              <span style={{ color: C.textMuted, width: 64, flexShrink: 0, fontFamily: FONT.sans, fontSize: 12.5 }}>Логин</span>
              <span style={{ color: C.textHeading, userSelect: 'all' }}>{forgejoCreds.login}</span>
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <span style={{ color: C.textMuted, width: 64, flexShrink: 0, fontFamily: FONT.sans, fontSize: 12.5 }}>Пароль</span>
              {forgejoCreds.password
                ? <span style={{ color: C.textHeading, userSelect: 'all', overflowWrap: 'anywhere' }}>{forgejoCreds.password}</span>
                : <span style={{ color: C.textMuted, fontFamily: FONT.sans, fontSize: 12.5 }}>не сохранён — сбросьте</span>}
            </div>
            <Button size="sm" variant="dashed" disabled={credsBusy} onClick={() => void resetForgejoPass()} style={{ alignSelf: 'flex-start', marginTop: 2 }}>
              {credsBusy ? 'Сбрасываю…' : 'Сбросить пароль'}
            </Button>
          </div>
        </Modal>
      )}

      {/* === Guard: переключение ветки при незафиксированных изменениях === */}
      {pendingCheckout && (
        <Modal
          width={500}
          onClose={() => setPendingCheckout(null)}
          title="Переключить ветку"
          subtitle={<>На <span style={{ fontFamily: FONT.mono, color: C.textPrimary }}>{pendingCheckout}</span></>}
          footer={
            <div style={{ display: 'flex', gap: 8, width: '100%' }}>
              <div style={{ flex: 0.8 }}>
                <Button variant="secondary" size="md" fullWidth onClick={() => setPendingCheckout(null)}>Отмена</Button>
              </div>
              <div style={{ flex: 1.3 }}>
                <Button variant="secondary" size="md" fullWidth
                  onClick={async () => { const b = pendingCheckout; setPendingCheckout(null); if (await gitStashPush(project.id)) doCheckout(b); }}>
                  Отложить в стэш
                </Button>
              </div>
              <div style={{ flex: 1.2 }}>
                <Button variant="primary" size="md" fullWidth
                  onClick={() => { const b = pendingCheckout; setPendingCheckout(null); doCheckout(b); }}>
                  Переключиться
                </Button>
              </div>
            </div>
          }
        >
          <div style={{ fontSize: 13, color: C.textSecondary, fontFamily: FONT.sans, lineHeight: 1.5 }}>
            В рабочем дереве есть незафиксированные изменения ({workingFiles.length}). При переключении Git перенесёт их на выбранную ветку, а при конфликте — откажет. Можно сначала отложить их в стэш — они появятся в разделе «Отложено» этой панели, вернёте позже кнопкой ↩.
          </div>
        </Modal>
      )}

      {/* === Диалог новой ветки === */}
      {newBranchOpen && (
        <Modal
          width={MODAL_W.form}
          onClose={() => { setNewBranchOpen(false); setNewBranchName(''); }}
          title="Новая ветка"
          subtitle={status?.branch ? <>От <span style={{ fontFamily: FONT.mono, color: C.textPrimary }}>{status.branch}</span></> : undefined}
          footer={
            <ModalActions
              confirmLabel="Создать"
              onConfirm={handleCreateBranch}
              confirmDisabled={!newBranchName.trim()}
              onCancel={() => { setNewBranchOpen(false); setNewBranchName(''); }}
            />
          }
        >
          <TextField value={newBranchName} onChange={setNewBranchName} placeholder="feature/my-branch" mono autoFocus onEnter={handleCreateBranch} />
        </Modal>
      )}

      {promptOpen && <CommitPromptDialog project={project} onClose={() => setPromptOpen(false)} />}
    </div>
  );
}
