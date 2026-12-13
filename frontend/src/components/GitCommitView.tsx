import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, ChevronRight, GitBranch, GitCommit, MoreHorizontal, Search, Sparkles, Undo2, X } from 'lucide-react';
import type { Project, GitCommitDetail, GitFileChange, GitStatus } from '../types';
import { api } from '../lib/api';
import {
  gitRevertCommit, gitRestoreFile, useGitState, loadGitRemote,
  ensureGit, loadGitStatus, gitStage, gitUnstage,
} from '../lib/git';
import { C, FONT, FS, MODAL_W, R, SP, Z } from '../lib/design';
import { COMMIT_HASH } from '../lib/tabStack';
import { beginSelfNav } from '../lib/selfNav';
import { showToast } from '../lib/toast';
import { plural } from '../lib/plural';
import { DiffView } from './DiffView';
import { WhereSheet } from './WhereSheet';
import { MobileToolbarHeader } from './Toolbar';
import { Button, Checkbox, EmptyState, IconButton, Menu, MenuItem, Modal, ModalActions, SkeletonRow, TextArea, Toggle } from './ui';
import { ICON_SIZE, ICON_STROKE } from './ui/icons';
import { NO_AUTOFILL } from '../lib/noAutofill';
import { useMe } from '../lib/defaultPersona';

// Цвета статус-бейджей — как в панели «Изменения» и дереве файлов
const BADGE: Record<string, { color: string; bg: string; label: string }> = {
  M: { color: C.accent, bg: C.accentLight, label: 'M' },
  A: { color: C.successText, bg: C.successBg, label: '+' },
  D: { color: C.danger, bg: C.dangerBg, label: 'D' },
  R: { color: C.info, bg: C.infoBg, label: 'R' },
  C: { color: C.info, bg: C.infoBg, label: 'C' },
};

function badgeEl(status: string, size = 16) {
  const b = BADGE[status] ?? { color: C.textMuted, bg: C.bgSelected, label: status };
  return (
    <span style={{ width: size, height: size, borderRadius: 4, fontSize: 9, fontWeight: 700, display: 'flex', alignItems: 'center', justifyContent: 'center', color: b.color, background: b.bg, flexShrink: 0 }}>{b.label}</span>
  );
}

// Верхняя папка пути — ключ группировки списка файлов
const topDir = (p: string) => {
  const i = p.indexOf('/');
  return i < 0 ? '/' : p.slice(0, i);
};

// Группы автосворачиваются на больших коммитах (кроме группы выбранного файла)
const AUTO_COLLAPSE_FROM = 20;

// Просмотр коммита: слева список файлов (поиск + группы по папкам), справа diff выбранного.
// Компоновка по макету дизайнера — ряд чипов не масштабировался на десятки файлов.
export function GitCommitView({ project, sha, initialPath, onClose, isMobile = false }: {
  project: Project;
  sha: string;
  initialPath?: string | null;   // файл, на котором открыть diff сразу (клик по файлу коммита)
  onClose: () => void;
  isMobile?: boolean;
}) {
  const [detail, setDetail] = useState<GitCommitDetail | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [activePath, setActivePath] = useState<string | null>(null);
  const [diff, setDiff] = useState<string | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [filter, setFilter] = useState('');
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  // Мобильная раскладка: список и diff — по очереди (list → item, как в «Знаниях»)
  const [mobileShowDiff, setMobileShowDiff] = useState(false);
  // Меню действий (⋯) + подтверждение отката коммита
  const [actionsMenu, setActionsMenu] = useState(false);
  const [revertConfirm, setRevertConfirm] = useState(false);
  const [revertError, setRevertError] = useState<string | null>(null);
  // Разворот длинного описания коммита (клэмп в шапке)
  const [bodyExpanded, setBodyExpanded] = useState(false);
  const bodyIsLong = !!detail?.body && (detail.body.length > 140 || detail.body.split('\n').length > 2);
  const [reverting, setReverting] = useState(false);
  // Документный режим (авто-история): технический revert скрыт, вместо него —
  // адресный «Вернуть эту версию файла» у выбранного файла
  const gitState = useGitState(project.id);
  useEffect(() => { void loadGitRemote(project.id); }, [project.id]);
  const docMode = gitState.remote?.autoCommit === true;
  const [restoreConfirm, setRestoreConfirm] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);
  const handleRestoreFile = async () => {
    if (!restoreConfirm) return;
    setRestoring(true);
    const ok = await gitRestoreFile(project.id, sha, restoreConfirm);
    setRestoring(false);
    if (ok) { setRestoreConfirm(null); onClose(); }
  };

  const handleRevert = async () => {
    setReverting(true);
    setRevertError(null);
    const err = await gitRevertCommit(project.id, sha);
    setReverting(false);
    if (err) setRevertError(err);
    else {
      // Успех: обратный коммит создан — закрываем просмотр, историю перечитает стор
      setRevertConfirm(false);
      onClose();
    }
  };

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- сброс состояния предыдущего коммита перед загрузкой нового
    setDetail(null); setNotFound(false); setActivePath(null); setDiff(null);
    setFilter(''); setMobileShowDiff(false); setBodyExpanded(false);
    let cancelled = false;
    api.git.commitDetail(project.id, sha)
      .then(d => {
        if (cancelled) return;
        setDetail(d);
        // Открываем на переданном файле (клик по файлу коммита), иначе на первом
        const wanted = initialPath && d.files.some(f => f.path === initialPath) ? initialPath : d.files[0]?.path;
        setActivePath(wanted ?? null);
        if (isMobile && initialPath) setMobileShowDiff(true);
        // Большой коммит — все группы, кроме первой, свёрнуты
        if (d.files.length >= AUTO_COLLAPSE_FROM) {
          const dirs = [...new Set(d.files.map(f => topDir(f.path)))];
          setCollapsed(new Set(dirs.slice(1)));
        } else {
          setCollapsed(new Set());
        }
      })
      .catch(() => { if (!cancelled) setNotFound(true); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- initialPath/isMobile нужны только на момент загрузки; смену файла при открытом коммите обрабатывает эффект ниже, перезапрос не нужен
  }, [project.id, sha]);

  // Смена запрошенного файла при уже открытом коммите (клик по другому файлу того же коммита)
  useEffect(() => {
    if (initialPath && detail?.files.some(f => f.path === initialPath)) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- выбор файла initialPath после загрузки списка файлов
      setActivePath(initialPath);
      if (isMobile) setMobileShowDiff(true);
    }
  }, [initialPath, detail, isMobile]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- диффа нет, когда нет активного файла
    if (!activePath) { setDiff(null); return; }
    let cancelled = false;
    setDiffLoading(true);
    api.git.commitFileDiff(project.id, sha, activePath)
      .then(r => { if (!cancelled) setDiff(r.diff); })
      .catch(() => { if (!cancelled) setDiff(null); })
      .finally(() => { if (!cancelled) setDiffLoading(false); });
    return () => { cancelled = true; };
  }, [project.id, sha, activePath]);

  const dateStr = detail
    ? new Date(detail.date).toLocaleString('ru-RU', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })
    : '';

  // Открыто из панели «Изменения» (клик по файлу коммита): список файлов уже есть в панели
  // справа — в центральной области его не дублируем, показываем только diff.
  const hideList = !!initialPath;

  // Фильтр по подстроке пути + группировка по верхней папке
  const groups = useMemo(() => {
    if (!detail) return [];
    const q = filter.trim().toLowerCase();
    const files = q ? detail.files.filter(f => f.path.toLowerCase().includes(q)) : detail.files;
    const map = new Map<string, GitFileChange[]>();
    for (const f of files) {
      const dir = topDir(f.path);
      (map.get(dir) ?? map.set(dir, []).get(dir)!).push(f);
    }
    return [...map.entries()];
  }, [detail, filter]);

  const selectFile = (path: string) => {
    setActivePath(path);
    if (isMobile) setMobileShowDiff(true);
  };

  const fileRow = (f: GitFileChange) => {
    const name = f.path.split('/').pop() ?? f.path;
    const dir = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '';
    const active = f.path === activePath;
    return (
      <div
        key={f.path}
        onClick={() => selectFile(f.path)}
        title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
        style={{
          display: 'flex', alignItems: 'center', gap: 8, padding: '5px 10px', cursor: 'pointer',
          borderRadius: R.md, background: active ? C.bgSelected : 'transparent',
        }}
      >
        {badgeEl(f.status)}
        <span style={{ minWidth: 0, display: 'flex', flexDirection: 'column' }}>
          <span style={{ fontFamily: FONT.mono, fontSize: 12.5, color: active ? C.textHeading : C.textPrimary, fontWeight: active ? 600 : 400, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{name}</span>
          {dir && <span style={{ fontFamily: FONT.mono, fontSize: 10.5, color: C.textMuted, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{dir}</span>}
        </span>
      </div>
    );
  };

  const fileList = (
    <div style={{ width: isMobile ? '100%' : 260, flexShrink: 0, display: 'flex', flexDirection: 'column', minHeight: 0, borderRight: isMobile ? 'none' : `1px solid ${C.border}`, background: C.bgMain }}>
      {/* Поиск по файлам коммита */}
      <div style={{ padding: '8px 10px 6px', flexShrink: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, background: C.bgWhite, border: `1px solid ${C.border}`, borderRadius: R.lg, padding: '0 9px', height: 30 }}>
          <Search size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} style={{ color: C.textMuted, flexShrink: 0 }} />
          <input
            {...NO_AUTOFILL}
            value={filter}
            onChange={e => setFilter(e.target.value)}
            placeholder="Файл или путь…"
            style={{ flex: 1, minWidth: 0, border: 'none', outline: 'none', background: 'transparent', fontSize: 12, fontFamily: FONT.mono, color: C.textHeading }}
          />
          {filter && (
            <button onClick={() => setFilter('')} style={{ background: 'none', border: 'none', cursor: 'pointer', color: C.textMuted, padding: 0, display: 'flex' }}>
              <X size={12} strokeWidth={ICON_STROKE} />
            </button>
          )}
        </div>
      </div>
      {/* Группы по верхней папке */}
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '0 6px 10px' }}>
        {groups.length === 0 && (
          <div style={{ padding: '18px 10px', textAlign: 'center', color: C.textMuted, fontSize: 12, fontFamily: FONT.sans }}>
            {filter ? 'Ничего не найдено' : 'Нет файлов'}
          </div>
        )}
        {groups.map(([dir, files]) => {
          const isCollapsed = collapsed.has(dir) && !files.some(f => f.path === activePath);
          return (
            <div key={dir}>
              <div
                onClick={() => setCollapsed(prev => {
                  const next = new Set(prev);
                  if (next.has(dir)) next.delete(dir); else next.add(dir);
                  return next;
                })}
                style={{ display: 'flex', alignItems: 'center', gap: 4, padding: '7px 6px 3px', cursor: 'pointer', color: C.textSecondary }}
              >
                {isCollapsed ? <ChevronRight size={12} strokeWidth={2} /> : <ChevronDown size={12} strokeWidth={2} />}
                <span style={{ fontSize: 11, fontWeight: 700, fontFamily: FONT.sans, textTransform: 'uppercase', letterSpacing: 0.4 }}>{dir}</span>
                <span style={{ fontSize: 10.5, color: C.textMuted, fontFamily: FONT.mono }}>{files.length}</span>
              </div>
              {!isCollapsed && files.map(fileRow)}
            </div>
          );
        })}
      </div>
    </div>
  );

  const diffPane = (
    <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
      {/* Sticky-шапка: путь + бейдж (+ «назад к списку» на мобиле) */}
      {activePath && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '7px 12px', borderBottom: `1px solid ${C.border}`, background: C.bgCard, flexShrink: 0 }}>
          {isMobile && (
            <button onClick={() => setMobileShowDiff(false)} style={{ background: 'none', border: 'none', cursor: 'pointer', color: C.textSecondary, display: 'flex', padding: 2 }}>
              <ChevronRight size={15} strokeWidth={2} style={{ transform: 'rotate(180deg)' }} />
            </button>
          )}
          {badgeEl(detail?.files.find(f => f.path === activePath)?.status ?? 'M', 16)}
          <span style={{ flex: 1, minWidth: 0, fontFamily: FONT.mono, fontSize: 12, color: C.textPrimary, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{activePath}</span>
          {/* Документный режим: адресный возврат файла к этой версии */}
          {docMode && (
            <button
              onClick={() => setRestoreConfirm(activePath)}
              style={{
                flexShrink: 0, padding: '4px 10px', borderRadius: R.md, cursor: 'pointer',
                border: `1px solid ${C.accent}`, background: C.accentLight, color: C.accent,
                fontSize: 12, fontFamily: FONT.sans, fontWeight: 600,
              }}
            >
              Вернуть эту версию
            </button>
          )}
        </div>
      )}
      <div style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
        {diffLoading ? (
          <div style={{ padding: 24, color: C.textMuted, fontSize: 13, fontFamily: FONT.mono, textAlign: 'center' }}>Загрузка…</div>
        ) : diff ? (
          <DiffView diff={diff} />
        ) : (
          <div style={{ padding: 24, color: C.textMuted, fontSize: 12.5, fontFamily: FONT.sans, textAlign: 'center' }}>
            {notFound ? 'Не удалось загрузить коммит' : detail && detail.files.length === 0 ? 'Пустой коммит — нет изменённых файлов' : 'Diff недоступен (бинарный файл?)'}
          </div>
        )}
      </div>
    </div>
  );

  return (
    <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden', background: C.bgMain }}>
      {/* Шапка коммита */}
      <div style={{ padding: '12px 16px 10px', borderBottom: `1px solid ${C.border}`, background: C.bgCard, flexShrink: 0 }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
          {/* Левый верхний угол: «Закрыть» + иконка коммита — тем же порядком, что
              [X] + плитка расширения у панели обычного файла. Кнопка закрытия
              переехала сюда с правого края, чтобы обе «закрывалки» центральных
              панелей жили в одной точке экрана. alignItems:center — иконка встаёт
              по центру кнопки, на уровне первой строки subject */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
            <IconButton size="md" onClick={onClose} title="Закрыть">
              <X size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
            </IconButton>
            <GitCommit size={18} strokeWidth={ICON_STROKE} style={{ color: C.accent, flexShrink: 0 }} />
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontFamily: FONT.serif, fontSize: 16.5, fontWeight: 700, color: C.textHeading, lineHeight: 1.35, overflowWrap: 'anywhere' }}>
              {detail?.subject ?? (notFound ? 'Коммит не найден' : 'Загрузка…')}
            </div>
            {detail && (
              <div style={{ marginTop: 5, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', fontSize: 12.5, color: C.textSecondary, fontFamily: FONT.sans }}>
                <span style={{ fontFamily: FONT.mono, fontSize: 12, color: C.accent, background: C.accentLight, padding: '2px 8px', borderRadius: R.sm }}>{detail.shortSha}</span>
                <span>{detail.author}</span>
                <span style={{ color: C.textMuted }}>·</span>
                <span style={{ color: C.textMuted }}>{dateStr}</span>
                <span style={{ color: C.textMuted }}>·</span>
                <span style={{ color: C.textMuted }}>{detail.files.length} файлов</span>
              </div>
            )}
            {detail?.body && (
              <div style={{ marginTop: 7 }}>
                {/* Длинное описание не должно съедать контентную зону: свёрнуто — клэмп на
                    несколько строк, развёрнуто — ограниченная высота со своим скроллом */}
                <div style={bodyExpanded
                  ? { fontSize: 13, color: C.textPrimary, fontFamily: FONT.sans, whiteSpace: 'pre-wrap', lineHeight: 1.5, maxHeight: isMobile ? '22vh' : '28vh', overflowY: 'auto' }
                  : { fontSize: 13, color: C.textPrimary, fontFamily: FONT.sans, whiteSpace: 'pre-wrap', lineHeight: 1.5, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>
                  {detail.body}
                </div>
                {bodyIsLong && (
                  <button
                    onClick={() => setBodyExpanded(v => !v)}
                    style={{ marginTop: 3, padding: 0, border: 'none', background: 'none', cursor: 'pointer', fontSize: 12, color: C.accent, fontFamily: FONT.sans }}
                  >
                    {bodyExpanded ? 'Свернуть' : 'Показать полностью'}
                  </button>
                )}
              </div>
            )}
          </div>
          {/* Действия коммита остались на правом краю шапки; закрытие теперь слева */}
          {!docMode && (
            <div style={{ display: 'flex', alignItems: 'center', flexShrink: 0 }}>
              {/* Технический revert скрыт в документном режиме — там адресный возврат файла */}
              <div style={{ position: 'relative' }}>
                <IconButton size="md" active={actionsMenu} onClick={() => setActionsMenu(v => !v)} title="Действия">
                  <MoreHorizontal size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                </IconButton>
                {actionsMenu && (
                  <Menu onClose={() => setActionsMenu(false)} align="right" top={36} minWidth={230}>
                    <MenuItem
                      icon={<Undo2 size={15} strokeWidth={ICON_STROKE} />}
                      label="Откатить коммит (revert)"
                      onClick={() => { setActionsMenu(false); setRevertError(null); setRevertConfirm(true); }}
                    />
                  </Menu>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* === Подтверждение возврата файла к версии (документный режим) === */}
      {restoreConfirm && (
        <Modal
          width={MODAL_W.confirm}
          onClose={() => { if (!restoring) setRestoreConfirm(null); }}
          title="Вернуть эту версию файла"
          subtitle={<span style={{ fontFamily: FONT.mono, color: C.textPrimary }}>{restoreConfirm.split('/').pop()}</span>}
          footer={
            <ModalActions
              confirmLabel={restoring ? 'Возвращаю…' : 'Вернуть'}
              confirmDisabled={restoring}
              onConfirm={handleRestoreFile}
              onCancel={() => setRestoreConfirm(null)}
            />
          }
        >
          <div style={{ fontSize: 13, color: C.textPrimary, lineHeight: 1.5, fontFamily: FONT.sans }}>
            Файл станет таким, каким был в версии {detail?.shortSha ?? sha.slice(0, 7)}
            {detail ? ` от ${new Date(detail.date).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' })}` : ''}.
            Текущее состояние тоже останется в истории — возврат можно отменить тем же способом.
          </div>
          {gitState.error && <div style={{ marginTop: 8, fontSize: 12.5, color: C.dangerText }}>{gitState.error}</div>}
        </Modal>
      )}

      {/* === Подтверждение отката коммита (revert) === */}
      {revertConfirm && (
        <Modal
          width={MODAL_W.confirm}
          onClose={() => { if (!reverting) setRevertConfirm(false); }}
          title="Откатить коммит"
          subtitle={
            <span style={{ fontFamily: FONT.mono, color: C.textPrimary }}>
              {detail?.shortSha ?? sha.slice(0, 7)}{detail?.subject ? ` — ${detail.subject}` : ''}
            </span>
          }
          footer={
            <ModalActions
              confirmLabel={reverting ? 'Откатываю…' : 'Откатить'}
              confirmDisabled={reverting}
              onConfirm={handleRevert}
              onCancel={() => setRevertConfirm(false)}
            />
          }
        >
          <div style={{ fontSize: 13, color: C.textSecondary, fontFamily: FONT.sans, lineHeight: 1.5 }}>
            Будет создан обратный коммит с противоположными изменениями — история не переписывается.
          </div>
          {revertError && (
            <div style={{ marginTop: 10, fontSize: 12.5, color: C.dangerText, fontFamily: FONT.sans, lineHeight: 1.45 }}>
              {revertError}
            </div>
          )}
        </Modal>
      )}

      {/* Тело: список файлов + diff. Из панели «Изменения» (hideList) список скрыт — только diff */}
      <div style={{ flex: 1, minHeight: 0, display: 'flex' }}>
        {hideList ? diffPane : isMobile ? (mobileShowDiff ? diffPane : fileList) : (<>{fileList}{diffPane}</>)}
      </div>
    </div>
  );
}

// === Мобильная панель «Изменения» и экран коммита (П5, screens-project.md `changes`/`commit`) ===
// Панель: строка ветки 56 (ведёт в шторку «Где»), файлы строками 56 (буква статуса, имя,
// папка, +/−), внизу «Коммит · N файла» 48. Пусто — «Изменений нет»; после коммита —
// компактное «Всё закоммичено». Экран коммита: поле сообщения, «Сгенерировать сообщение»
// кнопкой над списком, файлы флажками 56, переключатель push, «Закоммитить» 48 внизу;
// кнопка неактивна без сообщения или файлов. Таббара нет: маршрут #/commit в HIDE_TABBAR.

// Буква git status → слово для подписи строки
const STATUS_WORD: Record<string, string> = {
  M: 'изменён', A: 'новый', D: 'удалён', R: 'перемещён', C: 'копия', '?': 'новый',
};

interface ChangeRow {
  path: string;
  status: string;
  staged: boolean;
  added: number | null;
  deleted: number | null;
}

// Объединить staged+unstaged+untracked по пути (файл может быть в двух группах) —
// как в десктоп-панели (GitChangesRail.mergeWorking), но без дерева: на телефоне плоский список
function mergeChanges(status: GitStatus | null): ChangeRow[] {
  if (!status) return [];
  const map = new Map<string, ChangeRow>();
  const put = (f: GitFileChange, staged: boolean) => {
    const prev = map.get(f.path);
    if (prev) {
      prev.status = f.status;
      prev.staged = prev.staged || staged;
      prev.added ??= f.added ?? null;
      prev.deleted ??= f.deleted ?? null;
    } else {
      map.set(f.path, { path: f.path, status: f.status, staged, added: f.added ?? null, deleted: f.deleted ?? null });
    }
  };
  for (const f of status.staged) put(f, true);
  for (const f of status.unstaged) put(f, false);
  for (const f of status.untracked) put(f, false);
  return [...map.values()].sort((a, b) => a.path.localeCompare(b.path));
}

// Последний коммит по проекту (для компактного «Всё закоммичено» после коммита): панель
// перемонтируется, когда экран коммита закрыт (шторка открывается заново), поэтому sha
// живёт вне компонента. Гасится, когда дерево снова загрязнело.
const lastCommitSha = new Map<string, string>();

export function ChangesPanelMobile({ project, onOpenDiff, onOpenCommit }: {
  project: Project;
  onOpenDiff: (path: string, staged: boolean, statusLabel: string) => void;
  onOpenCommit: () => void;
}) {
  const st = useGitState(project.id);
  const [whereOpen, setWhereOpen] = useState(false);
  // Ребёнок git не опрашивает: GitController без [ChildAllowed] (решение 77) — тот же
  // гейт по Me.isChild, что у GitChangesRail (X-W4-60; ревю R-П5д, minor-3).
  const me = useMe();
  // Стор git мог ещё не загрузиться (панель открыта первой) — ensureGit идемпотентен
  useEffect(() => {
    if (me.isChild) return;
    ensureGit(project.id);
  }, [project.id, me.isChild]);
  // Remote (origin) на свежей мобильной сессии не загружен: ensureGit тянет только статус,
  // а loadGitRemote до П5 звали десктоп-панель, FileViewer и действия git-init/connect.
  // Без него hasOrigin на экране коммита всегда false — тумблер push недостижим
  // (ревю R-П5, MAJOR). Грузим на маунте панели — как mount-эффект десктоп-просмотра
  // коммита выше в файле. Кэш-guard внутри loadGitRemote: повторный маунт шторки
  // не перезапрашивает уже загруженный remote (ревю R-П5д, minor-4).
  useEffect(() => {
    if (me.isChild) return;
    void loadGitRemote(project.id);
  }, [project.id, me.isChild]);

  const rows = useMemo(() => mergeChanges(st.status), [st.status]);
  const branch = st.status?.branch ?? null;
  const unpushed = st.unpushed.length;

  // Дерево снова загрязнело — метка «последний коммит» больше не нужна
  useEffect(() => {
    if (rows.length > 0) lastCommitSha.delete(project.id);
  }, [rows.length, project.id]);
  const recentSha = lastCommitSha.get(project.id);

  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', background: C.bgMain }}>
      {/* Строка ветки 56 — ведёт в шторку «Где» (один компонент на два входа с чипом Ч4) */}
      <button
        type="button"
        onClick={() => setWhereOpen(true)}
        aria-label={branch ? `Ветка ${branch}: сменить` : 'Сменить ветку'}
        style={{
          display: 'flex', alignItems: 'center', gap: SP.sm, width: '100%', minHeight: 56,
          padding: `8px ${SP.md}px`, border: 'none', borderBottom: `1px solid ${C.borderLight}`,
          borderRadius: 0, boxSizing: 'border-box', background: 'transparent',
          cursor: 'pointer', textAlign: 'left', flexShrink: 0,
        }}
      >
        <GitBranch size={ICON_SIZE.md} strokeWidth={ICON_STROKE} style={{ color: C.accent, flexShrink: 0 }} />
        <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
          <span style={{
            fontFamily: FONT.mono, fontSize: FS.md, fontWeight: 600, color: C.textHeading,
            whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
          }}>{branch ?? '—'}</span>
          <span style={{ fontSize: FS.xs, color: C.textMuted, fontFamily: FONT.sans }}>
            {unpushed > 0
              ? `${unpushed} ${plural(unpushed, 'коммит', 'коммита', 'коммитов')} не отправлено`
              : 'ветка · всё отправлено'}
          </span>
        </span>
        <ChevronRight size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={{ color: C.textMuted, flexShrink: 0 }} />
      </button>

      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', WebkitOverflowScrolling: 'touch' }}>
        {!st.statusLoaded ? (
          <div aria-label="Загрузка изменений">{[0, 1, 2, 3, 4].map(i => <SkeletonRow key={i} isMobile />)}</div>
        ) : !st.status ? (
          <EmptyState
            icon={<GitBranch size={ICON_SIZE.xl} strokeWidth={ICON_STROKE} />}
            title="Состояние git не прочиталось"
            subtitle="Проверьте связь и повторите."
            error
            onRetry={() => ensureGit(project.id, true)}
            isMobile
          />
        ) : rows.length === 0 ? (
          recentSha ? (
            <EmptyState
              icon={<GitCommit size={ICON_SIZE.xl} strokeWidth={ICON_STROKE} />}
              title="Всё закоммичено"
              subtitle={`Новых правок нет. Последний коммит — ${recentSha.slice(0, 7)}.`}
              compact
              isMobile
            />
          ) : (
            <EmptyState
              icon={<GitCommit size={ICON_SIZE.xl} strokeWidth={ICON_STROKE} />}
              title="Изменений нет"
              subtitle="Рабочее дерево чистое. Правки агента появятся здесь сразу."
              compact
              isMobile
            />
          )
        ) : (
          <>
            <div style={{
              fontSize: FS.xxs, fontWeight: 700, letterSpacing: 0.6, textTransform: 'uppercase',
              color: C.textMuted, fontFamily: FONT.sans, padding: `${SP.sm}px ${SP.md}px 2px`,
            }}>Не закоммичено · {rows.length}</div>
            {rows.map(f => {
              const name = f.path.split('/').pop() ?? f.path;
              const dir = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '';
              return (
                <button
                  key={f.path}
                  type="button"
                  onClick={() => onOpenDiff(f.path, f.staged, STATUS_WORD[f.status] ?? 'изменён')}
                  aria-label={`Дифф файла ${f.path}`}
                  style={{
                    display: 'flex', alignItems: 'center', gap: SP.sm, width: '100%', minHeight: 56,
                    padding: `8px ${SP.md}px`, border: 'none', borderRadius: 0, boxSizing: 'border-box',
                    background: 'transparent', cursor: 'pointer', textAlign: 'left',
                  }}
                >
                  {badgeEl(f.status, 20)}
                  <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <span style={{
                      fontFamily: FONT.mono, fontSize: FS.md, color: C.textHeading,
                      whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                    }}>{name}</span>
                    {dir && (
                      <span style={{
                        fontFamily: FONT.mono, fontSize: FS.xs, color: C.textMuted,
                        whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                      }}>{dir}</span>
                    )}
                  </span>
                  <span style={{
                    flexShrink: 0, fontFamily: FONT.mono, fontSize: FS.xs,
                    color: C.textMuted, whiteSpace: 'nowrap',
                  }}>+{f.added ?? 0} −{f.deleted ?? 0}</span>
                </button>
              );
            })}
          </>
        )}
      </div>

      {/* Подвал: «Коммит · N файла» 48 во всю ширину — под пальцем; виден только с данными */}
      {st.statusLoaded && st.status && rows.length > 0 && (
        <div style={{
          flexShrink: 0, borderTop: `1px solid ${C.borderLight}`, background: C.bgMain,
          padding: `${SP.sm}px ${SP.md}px`, paddingBottom: `calc(${SP.sm}px + env(safe-area-inset-bottom))`,
        }}>
          <Button variant="primary" size="lg" isMobile fullWidth onClick={onOpenCommit}>
            Коммит · {rows.length} {plural(rows.length, 'файл', 'файла', 'файлов')}
          </Button>
        </div>
      )}

      {whereOpen && <WhereSheet projectId={project.id} onClose={() => setWhereOpen(false)} />}
    </div>
  );
}

export function MobileCommitScreen({ project, onClose, onCommitted }: {
  project: Project;
  onClose: () => void;
  onCommitted?: (sha: string) => void;
}) {
  const st = useGitState(project.id);
  const rows = useMemo(() => mergeChanges(st.status), [st.status]);
  const branch = st.status?.branch ?? null;
  const hasOrigin = !!st.remote?.originUrl;

  // Черновик сообщения по projectId: «назад» без коммита сообщение не теряет
  const draftKey = `cc_commit_draft_${project.id}`;
  const [message, setMessage] = useState(() => {
    try { return localStorage.getItem(draftKey) ?? ''; } catch { return ''; }
  });
  // Снятые флажки (по умолчанию выбраны все файлы — как в десктоп-панели)
  const [unchecked, setUnchecked] = useState<Set<string>>(new Set());
  const [push, setPush] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  // Блокировка двойного тапа: ref, не state — два тапа приходят до перерендера
  const submittingRef = useRef(false);
  const messageRef = useRef(message);
  messageRef.current = message;
  // Счётчик генерации: ответ старого запроса отбрасывается, если начат новый
  const genRef = useRef(0);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Черновик: пишем при изменении, гасим при пустом
  useEffect(() => {
    try {
      if (message) localStorage.setItem(draftKey, message);
      else localStorage.removeItem(draftKey);
    } catch { /* хранилище недоступно — черновик не переживёт перезагрузку */ }
  }, [message, draftKey]);

  // Маршрут: пока экран открыт, hash — #/commit (таббар гасит shouldHideTabbar в App).
  // Закрытие — history.back(); внешняя смена hash закрывает экран (приём В3).
  const selfNavRef = useRef(false);
  useEffect(() => {
    if (window.location.hash !== COMMIT_HASH) window.location.hash = COMMIT_HASH;
    const onHash = () => {
      if (selfNavRef.current) { selfNavRef.current = false; return; }
      if (window.location.hash !== COMMIT_HASH) onCloseRef.current();
    };
    window.addEventListener('hashchange', onHash);
    return () => {
      window.removeEventListener('hashchange', onHash);
      if (window.location.hash === COMMIT_HASH) {
        selfNavRef.current = true;
        beginSelfNav(window.location.hash); // M2-E2д-3: собственный обход — popstate не отменяет незавершённый вход
        window.history.back();
      }
    };
  }, []);

  const checkedCount = rows.filter(f => !unchecked.has(f.path)).length;
  const canCommit = !!message.trim() && checkedCount > 0 && !submitting;

  const toggleFile = (path: string) =>
    setUnchecked(prev => { const n = new Set(prev); if (n.has(path)) n.delete(path); else n.add(path); return n; });

  // ✨ AI-описание по staged-диффу. Гонка: ответ НЕ затирает текст, введённый после
  // запроса (сверка со снимком), и отбрасывается, если начата новая генерация.
  const generate = async () => {
    if (aiBusy) return;
    const gen = ++genRef.current;
    const snapshot = messageRef.current;
    setAiBusy(true);
    try {
      const { summary } = await api.git.aiCommitMessage(project.id);
      if (gen !== genRef.current) return;            // устаревший ответ — отброшен
      if (messageRef.current !== snapshot) return;   // человек дописал — его текст цел
      setMessage(summary.slice(0, 72));
    } catch {
      showToast('Не удалось сгенерировать сообщение', 'Сообщение не изменилось — повторите позже.', 'error');
    } finally {
      if (gen === genRef.current) setAiBusy(false);
    }
  };

  // Закоммитить: индекс приводится к выбору (выбранные → stage, снятые → unstage),
  // затем commit; хеш — в тост, стор перечитан (бейдж «Панелей» гаснет по событию git).
  const commit = async () => {
    if (submittingRef.current) return;
    const msg = message.trim();
    if (!msg || checkedCount === 0) return;
    submittingRef.current = true;
    setSubmitting(true);
    try {
      for (const f of rows) {
        if (!unchecked.has(f.path)) { if (!f.staged) await gitStage(project.id, f.path); }
        else if (f.staged) await gitUnstage(project.id, f.path);
      }
      const { sha } = await api.git.commit(project.id, msg, false);
      lastCommitSha.set(project.id, sha);
      try { localStorage.removeItem(draftKey); } catch { /* хранилище недоступно */ }
      setMessage('');
      await loadGitStatus(project.id);
      if (push) {
        try { await api.git.push(project.id); } catch { /* push не отменил коммит — тост об ошибке даст стор */ }
      }
      showToast('Коммит создан', sha.slice(0, 7), 'success');
      onCommitted?.(sha);
      onCloseRef.current();
    } catch (e) {
      // Ошибка — тост-ошибка, сообщение цело, экран открыт
      showToast('Не удалось создать коммит', e instanceof Error ? e.message : 'Повторите позже', 'error');
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return createPortal(
    <div style={{
      position: 'fixed', inset: 0, zIndex: Z.modal, background: C.bgMain,
      display: 'flex', flexDirection: 'column',
    }}>
      <MobileToolbarHeader
        title="Коммит"
        subtitle={branch ? `в ${branch}` : undefined}
        onBack={onClose}
        backLabel="Назад к изменениям"
      />
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', WebkitOverflowScrolling: 'touch', display: 'flex', flexDirection: 'column' }}>
        {rows.length === 0 ? (
          <EmptyState
            icon={<GitCommit size={ICON_SIZE.xl} strokeWidth={ICON_STROKE} />}
            title="Нечего коммитить"
            subtitle="Рабочее дерево чистое: все правки уже в коммитах."
            isMobile
          />
        ) : (
          <>
            {/* Поле сообщения 120 + «Сгенерировать сообщение» кнопкой над списком */}
            <div style={{ padding: `${SP.md}px ${SP.md}px 0`, display: 'flex', flexDirection: 'column', gap: SP.sm }}>
              <TextArea
                value={message}
                onChange={setMessage}
                placeholder="feat(scope): что и зачем — по-русски"
                minHeight={120}
                isMobile
                ariaLabel="Сообщение коммита"
                disabled={submitting}
              />
              <button
                type="button"
                onClick={() => void generate()}
                disabled={aiBusy || submitting}
                style={{
                  alignSelf: 'flex-start', display: 'flex', alignItems: 'center', gap: SP.xs,
                  minHeight: 40, padding: `0 ${SP.md}px`, borderRadius: R.lg, cursor: aiBusy ? 'default' : 'pointer',
                  border: `1px solid ${C.border}`, background: C.bgWhite, color: C.accent,
                  fontSize: FS.base, fontFamily: FONT.sans, fontWeight: 600,
                  opacity: aiBusy ? 0.6 : 1,
                }}
              >
                <Sparkles size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                {aiBusy ? 'Генерирую…' : 'Сгенерировать сообщение'}
              </button>
            </div>

            {/* Файлы флажками 56 (имя, новый/изменён, +/−) */}
            <div style={{
              fontSize: FS.xxs, fontWeight: 700, letterSpacing: 0.6, textTransform: 'uppercase',
              color: C.textMuted, fontFamily: FONT.sans, padding: `${SP.md}px ${SP.md}px 2px`,
            }}>Файлы · {checkedCount} из {rows.length}</div>
            {rows.map(f => {
              const name = f.path.split('/').pop() ?? f.path;
              const word = STATUS_WORD[f.status] ?? 'изменён';
              return (
                <div
                  key={f.path}
                  style={{
                    display: 'flex', alignItems: 'center', gap: SP.xs, minHeight: 56,
                    padding: `4px ${SP.sm}px 4px 0`,
                  }}
                >
                  <Checkbox
                    checked={!unchecked.has(f.path)}
                    onChange={() => toggleFile(f.path)}
                    disabled={submitting}
                    isMobile
                    ariaLabel={`Включить ${name} в коммит`}
                  />
                  <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <span style={{
                      fontFamily: FONT.mono, fontSize: FS.md, color: C.textHeading,
                      whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                    }}>{name}</span>
                    <span style={{ fontSize: FS.xs, color: C.textMuted, fontFamily: FONT.sans }}>
                      {word} · +{f.added ?? 0} −{f.deleted ?? 0}
                    </span>
                  </span>
                </div>
              );
            })}

            {/* Переключатель push — только при подключённом origin */}
            {hasOrigin && (
              <div style={{
                display: 'flex', alignItems: 'center', gap: SP.sm, minHeight: 56,
                margin: `${SP.sm}px ${SP.md}px 0`, padding: `4px 0`,
              }}>
                <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                  <span style={{ fontSize: FS.md, color: C.textHeading, fontFamily: FONT.sans, fontWeight: 600 }}>
                    Сразу отправить (push)
                  </span>
                  <span style={{ fontSize: FS.xs, color: C.textMuted, fontFamily: FONT.mono }}>
                    в origin/{branch}
                  </span>
                </span>
                <Toggle checked={push} onChange={setPush} disabled={submitting} isMobile ariaLabel="Сразу отправить (push)" />
              </div>
            )}
          </>
        )}
      </div>

      {/* «Закоммитить» 48 во всю ширину внизу; подвал виден только с данными */}
      {rows.length > 0 && (
        <div style={{
          flexShrink: 0, borderTop: `1px solid ${C.borderLight}`, background: C.bgMain,
          padding: `${SP.sm}px ${SP.md}px`, paddingBottom: `calc(${SP.sm}px + env(safe-area-inset-bottom))`,
        }}>
          <Button variant="primary" size="lg" isMobile fullWidth disabled={!canCommit} loading={submitting} onClick={() => void commit()}>
            Закоммитить
          </Button>
        </div>
      )}
    </div>,
    document.body,
  );
}
