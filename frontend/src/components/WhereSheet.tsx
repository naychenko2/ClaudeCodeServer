// П5 (фича b1bbcf43, screens-project.md «Шторка «Где» (ветка)»): шторка в половину —
// ветки строками 56 с отметкой текущей и «Новая ветка». Один компонент на два входа:
// строка ветки панели «Изменения» и чип «Где» композера (Ч4) — выбор ветки одной
// шторкой. Выбор — git checkout (грязное дерево сервер не трогает: правки перенесёт
// или откажет, как в десктоп-панели); «Новая ветка» — поле прямо в шторке (создание,
// как в десктоп-диалоге GitChangesRail). Состояние ветки — стор lib/git (branches).
import { useEffect, useState } from 'react';
import { Check, GitBranch, Plus } from 'lucide-react';
import { C, FONT, FS, R, SP } from '../lib/design';
import { useGitState, loadGitBranches, gitCheckout, gitCreateBranch, getGitState } from '../lib/git';
import { MobileSheet } from './ui/MobileSheet';
import { Button, TextField } from './ui';
import { ICON_SIZE, ICON_STROKE } from './ui/icons';

// Строка-выбор ветки 56: иконка, имя, подпись (текущая/upstream), галка у текущей
function BranchRow({ name, subtitle, current, disabled, onPick }: {
  name: string;
  subtitle: string | null;
  current: boolean;
  disabled: boolean;
  onPick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onPick}
      disabled={disabled}
      aria-current={current ? 'true' : undefined}
      aria-label={current ? `${name} — текущая ветка` : `Переключиться на ветку ${name}`}
      style={{
        display: 'flex', alignItems: 'center', gap: SP.sm, width: '100%', minHeight: 56,
        padding: `8px ${SP.md}px`, border: 'none', borderRadius: R.lg, boxSizing: 'border-box',
        background: current ? C.accentLight : 'transparent',
        cursor: disabled ? 'default' : 'pointer', opacity: disabled && !current ? 0.5 : 1,
        textAlign: 'left',
      }}
    >
      <GitBranch size={ICON_SIZE.md} strokeWidth={ICON_STROKE} style={{ color: current ? C.accent : C.textMuted, flexShrink: 0 }} />
      <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
        <span style={{
          fontFamily: FONT.mono, fontSize: FS.md, fontWeight: current ? 600 : 400,
          color: C.textHeading, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
        }}>{name}</span>
        {subtitle && (
          <span style={{ fontSize: FS.xs, color: C.textMuted, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{subtitle}</span>
        )}
      </span>
      {current && <Check size={ICON_SIZE.md} strokeWidth={2} style={{ color: C.accent, flexShrink: 0 }} />}
    </button>
  );
}

export function WhereSheet({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const st = useGitState(projectId);
  const [newBranchOpen, setNewBranchOpen] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  // Ошибка ТОЛЬКО веточной операции (ревю R-П5д, minor-2): стор git общий на проект, и
  // st.error показывал бы провал чужой операции (неудачный discard из панели «Изменения»),
  // да ещё и не гасся при закрытии шторки. Своя ошибка снимается со стора сразу после
  // провала checkout/создания и живёт в локальном состоянии — шторка монтируется заново
  // при каждом открытии, так что при закрытии она гаснет сам собой.
  const [opError, setOpError] = useState<string | null>(null);
  // force (хвост R-Р6х): шторка монтируется заново при каждом открытии, а состав веток
  // и метка текущей меняются и мимо UI (внешний git checkout) — без force кэш-гард
  // стора показывал бы устаревший список.
  useEffect(() => { void loadGitBranches(projectId, true); }, [projectId]);

  const branch = st.status?.branch ?? null;
  const pick = async (b: string) => {
    if (b === branch || busy) return;
    setBusy(true);
    setOpError(null);
    const ok = await gitCheckout(projectId, b);
    setBusy(false);
    if (ok) onClose();
    else setOpError(getGitState(projectId).error);
  };
  const create = async () => {
    const n = name.trim();
    if (!n || busy) return;
    setBusy(true);
    setOpError(null);
    const ok = await gitCreateBranch(projectId, n);
    setBusy(false);
    if (ok) { setName(''); setNewBranchOpen(false); onClose(); }
    else setOpError(getGitState(projectId).error);
  };

  return (
    <MobileSheet onClose={onClose} defaultHeight="half" title="Где работаем" ariaLabel="Шторка «Где»: выбор ветки">
      <div style={{ padding: `0 ${SP.md}px ${SP.lg}px`, display: 'flex', flexDirection: 'column', gap: SP.xs }}>
        {/* Причина отказа checkout/создания ветки: без этой строки шторка молча снимала
            busy — человек не понимал, почему ветка не переключилась (ревю R-П5, MINOR).
            Берётся из провала СВОЕЙ операции (opError), а не из st.error общего стора —
            иначе шторка показала бы ошибку чужой операции (ревю R-П5д, minor-2). */}
        {opError && (
          <div role="alert" style={{
            fontSize: FS.sm, color: C.dangerText, fontFamily: FONT.sans,
            background: C.dangerBg, borderRadius: R.md, padding: `${SP.sm}px ${SP.md}px`,
          }}>{opError}</div>
        )}
        <div style={{
          fontSize: FS.xxs, fontWeight: 700, letterSpacing: 0.6, textTransform: 'uppercase',
          color: C.textMuted, fontFamily: FONT.sans, padding: `${SP.xs}px 0 2px`,
        }}>Ветка</div>
        {st.branches.length === 0 && (
          <div style={{ fontSize: FS.sm, color: C.textMuted, fontFamily: FONT.sans, padding: `${SP.xs}px 0` }}>
            {st.statusLoaded ? 'Веток нет' : 'Загрузка…'}
          </div>
        )}
        {st.branches.map(b => (
          <BranchRow
            key={b.name}
            name={b.name}
            subtitle={b.current ? 'текущая' : b.upstream ?? null}
            current={b.current}
            disabled={busy || b.current}
            onPick={() => void pick(b.name)}
          />
        ))}
        {newBranchOpen ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm, padding: `${SP.xs}px 0` }}>
            <TextField
              value={name}
              onChange={setName}
              placeholder="feature/my-branch"
              mono
              autoFocus
              ariaLabel="Имя новой ветки"
              onEnter={() => void create()}
            />
            <div style={{ display: 'flex', gap: SP.sm }}>
              <Button variant="primary" size="lg" isMobile disabled={!name.trim() || busy} onClick={() => void create()}>
                Создать
              </Button>
              <Button variant="secondary" size="lg" isMobile onClick={() => { setNewBranchOpen(false); setName(''); }}>
                Отмена
              </Button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setNewBranchOpen(true)}
            style={{
              display: 'flex', alignItems: 'center', gap: SP.sm, width: '100%', minHeight: 48,
              padding: `8px ${SP.md}px`, border: 'none', borderRadius: R.lg, boxSizing: 'border-box',
              background: 'transparent', cursor: 'pointer', textAlign: 'left',
              color: C.accent, fontFamily: FONT.sans, fontSize: FS.md, fontWeight: 600,
            }}
          >
            <Plus size={ICON_SIZE.md} strokeWidth={ICON_STROKE} style={{ flexShrink: 0 }} />
            Новая ветка
          </button>
        )}
      </div>
    </MobileSheet>
  );
}