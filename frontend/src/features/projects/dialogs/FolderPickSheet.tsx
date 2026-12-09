// В3 (фича b1bbcf43, screens-onboarding.md «Новый проект · папка»): шторка выбора
// существующей папки проекта на телефоне — вместо ручного ввода абсолютного пути,
// который на телефоне не набрать. Дерево каталогов строками 48; папка, уже занятая
// проектом владельца (правило ProjectManager.EnsureRootFree: одна папка — один
// проект), неактивна заранее с меткой «уже проект» — отказ видно до отправки формы.
//
// Источник каталогов — шов `listDir` (api.projects.browseFolders): серверного
// эндпоинта листинга произвольных путей пока нет, контракт зафиксирован в api.ts.
import { useEffect, useState } from 'react';
import type { CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUp, ChevronRight, Folder } from 'lucide-react';
import { C, FS, FONT, R, SP } from '../../../lib/design';
import { EmptyState, IconButton, SkeletonRow } from '../../../components/ui';
import { MobileSheet } from '../../../components/ui/MobileSheet';
import { ICON_SIZE, ICON_STROKE } from '../../../components/ui/icons';

export interface FolderEntry { name: string; path: string }

interface Props {
  onClose: () => void;
  // Тап по свободной папке: путь в поле «Папка», шторка закрывается (вызывающий)
  onPick: (path: string) => void;
  // Листинг вложенных папок каталога (шов под серверный эндпоинт, см. api.ts)
  listDir: (path: string) => Promise<FolderEntry[]>;
  // Канонические пути rootPath проектов владельца — occupied-папки неактивны
  occupiedRoots: Set<string>;
  initialPath?: string;
}

// Канонический путь для сравнения: без трейлинг-разделителей (сервер отдаёт
// Path.GetFullPath — без хвостового слэша, но сравнение не должно от этого зависеть)
export function normPath(p: string): string {
  const t = p.trim().replace(/[\\/]+$/, '');
  return t === '' ? '/' : t;
}

// Родительский каталог: '/a/b' → '/a', '/a' → '/', '/' → '/' (кнопка гаснет).
// Разделители оба — сервер может отдать и unix-путь, и windows-путь
function parentPath(p: string): string {
  const t = normPath(p);
  const idx = Math.max(t.lastIndexOf('/'), t.lastIndexOf('\\'));
  if (idx <= 0) return '/';
  return t.slice(0, idx).replace(/[\\/]+$/, '') || '/';
}

// Строка дерева 48 (цель ≥ 40 с запасом): папка + имя моноширинным + метка/шеvron
const ROW_STYLE: CSSProperties = {
  display: 'flex', alignItems: 'center', gap: SP.md, width: '100%',
  minHeight: 48, padding: `0 ${SP.lg}px`, border: 'none', background: 'transparent',
  cursor: 'pointer', textAlign: 'left', fontFamily: 'inherit', boxSizing: 'border-box',
};

export function FolderPickSheet({ onClose, onPick, listDir, occupiedRoots, initialPath }: Props) {
  const [path, setPath] = useState(() => normPath(initialPath ?? '/'));
  const [entries, setEntries] = useState<FolderEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [reloadKey, setReloadKey] = useState(0);

  // Листинг текущего каталога: загрузка → скелет, отказ → ошибка с «Повторить»
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    listDir(path)
      .then(list => { if (!cancelled) { setEntries(list); setLoading(false); } })
      .catch(() => { if (!cancelled) { setError('Не удалось прочитать папку'); setLoading(false); } });
    return () => { cancelled = true; };
  }, [path, reloadKey, listDir]);

  const atRoot = path === '/';

  return createPortal(
    <MobileSheet onClose={onClose} defaultHeight="full" title="Папка проекта" ariaLabel="Папка проекта">
      {/* Строка пути: «на уровень выше» + текущий путь (mono, с ellipsis) */}
      <div style={{
        display: 'flex', alignItems: 'center', gap: SP.sm, padding: `0 ${SP.lg}px ${SP.sm}px`,
        flexShrink: 0,
      }}>
        <IconButton
          isMobile size="md" tone="muted" ariaLabel="На уровень выше"
          disabled={atRoot}
          onClick={() => setPath(parentPath(path))}
        >
          <ArrowUp size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
        </IconButton>
        <span style={{
          flex: 1, minWidth: 0, fontFamily: FONT.mono, fontSize: FS.sm, color: C.textSecondary,
          whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
        }}>
          {path}
        </span>
      </div>

      {loading && (
        <div aria-busy="true" aria-label="Загрузка папок">
          {[0, 1, 2, 3, 4].map(i => <SkeletonRow key={i} lines={1} isMobile />)}
        </div>
      )}

      {!loading && error && (
        <EmptyState
          inline
          error
          icon={<Folder size={ICON_SIZE.lg} strokeWidth={2} />}
          title={error}
          onRetry={() => setReloadKey(k => k + 1)}
        />
      )}

      {!loading && !error && entries.length === 0 && (
        <EmptyState
          inline
          icon={<Folder size={ICON_SIZE.lg} strokeWidth={2} />}
          title="Папка пуста"
          subtitle="Здесь нет вложенных папок. Выберите другую или создайте новую."
        />
      )}

      {!loading && !error && entries.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column' }}>
          {entries.map(e => {
            const occupied = occupiedRoots.has(normPath(e.path));
            return (
              <button
                key={e.path}
                type="button"
                style={{
                  ...ROW_STYLE,
                  // Занятая папка: приглушена и не кликабельна (EnsureRootFree ответил бы 400)
                  cursor: occupied ? 'default' : 'pointer',
                  opacity: occupied ? 0.55 : 1,
                }}
                aria-disabled={occupied || undefined}
                aria-label={occupied ? `${e.name} — уже проект` : e.name}
                onClick={occupied ? undefined : () => onPick(e.path)}
              >
                <Folder size={ICON_SIZE.md} strokeWidth={ICON_STROKE} style={{ color: occupied ? C.textMuted : C.accent, flexShrink: 0 }} />
                <span style={{
                  flex: 1, minWidth: 0, fontFamily: FONT.mono, fontSize: FS.sm,
                  color: occupied ? C.textMuted : C.textHeading,
                  whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                }}>
                  {e.name}
                </span>
                {occupied
                  ? <span style={{
                      flexShrink: 0, fontSize: FS.xxs, fontWeight: 600, color: C.textMuted,
                      background: C.bgInset, borderRadius: R.sm, padding: `2px ${SP.sm}px`,
                    }}>уже проект</span>
                  : <ChevronRight size={ICON_SIZE.sm} strokeWidth={2} style={{ color: C.textMuted, flexShrink: 0 }} />}
              </button>
            );
          })}
        </div>
      )}
    </MobileSheet>,
    document.body,
  );
}