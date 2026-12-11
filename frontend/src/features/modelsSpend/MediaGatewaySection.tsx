import { useEffect, useState, type CSSProperties } from 'react';
import { C, FONT, FS, MODAL_W, R, SP } from '../../lib/design';
import { api } from '../../lib/api';
import { useIsMobile } from '../../lib/breakpoints';
import { Badge, Button, ConfirmDialog, Field, Modal, ModalActions, TextField } from '../../components/ui';
import { formatDateFull } from './paymentReminder';
import type { MediaGatewayInstallation, MediaGatewayIssueResponse } from '../mediaGateway/types';

// Секция «Шлюз медиа» вкладки «Применение» (К8, рядом с ImageGenSection): админ выпускает
// ключи инсталляций шлюза и отзывает их, правит лимиты. Ключ показывается ОДИН раз в
// модалке выпуска — на сервере SHA-256 хеш (К2), повторить его нечем; после закрытия
// модалки ключ умирает вместе с её состоянием: ни в списке, ни где-либо ещё не остаётся.
// Не-админам секция не рисуется: ручки api/admin/media-gateway/* admin-only, показывать
// им заглушку 403 бессмысленно.

// Модалка выпуска: форма имени → показ ключа (единственный раз)
type IssueState =
  | { phase: 'form' }
  | { phase: 'show'; key: string; installation: MediaGatewayInstallation };

// Ограничения имени из InstallationStore.Issue (К2): пустое и >64 символов — 400
const NAME_MAX = 64;

export function MediaGatewaySection({ isAdmin, titleStyle }: {
  isAdmin: boolean;
  titleStyle: CSSProperties;
}) {
  const [items, setItems] = useState<MediaGatewayInstallation[] | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Модалка выпуска: форма имени или показ ключа. Ключ живёт только здесь — при закрытии
  // модалки setIssue(null) уносит его из состояния вместе с unmount'ом модалки
  const [issue, setIssue] = useState<IssueState | null>(null);
  const [nameDraft, setNameDraft] = useState('');
  const [copied, setCopied] = useState(false);

  // Правка лимитов строки и её черновик (строковые — пустые значения не падают)
  const [limitsEdit, setLimitsEdit] = useState<MediaGatewayInstallation | null>(null);
  const [limitsDraft, setLimitsDraft] = useState({ rpm: '', conc: '' });

  // Строка под подтверждением отзыва
  const [revokeTarget, setRevokeTarget] = useState<MediaGatewayInstallation | null>(null);

  useEffect(() => {
    if (!isAdmin) return;
    let alive = true;
    // М2б: ответ — объект { installations, stand }, не массив
    api.mediaGateway.installations()
      .then(d => { if (alive) setItems(d.installations); })
      .catch(() => { if (alive) setItems(null); });
    return () => { alive = false; };
  }, [isAdmin]);

  // Не-админу секция не рисуется (гард после хуков — ранний выход их не ломает)
  if (!isAdmin) return null;

  async function issueKey() {
    const name = nameDraft.trim();
    if (!name) { setError('Укажите название инсталляции'); return; }
    if (name.length > NAME_MAX) { setError(`Название длиннее ${NAME_MAX} символов`); return; }
    setBusy(true); setError(null);
    try {
      const res: MediaGatewayIssueResponse = await api.mediaGateway.issue(name);
      // Строку добавляем сразу — она уже появилась на сервере; ключ уходит в модалку показа
      setItems(prev => [...(prev ?? []), res.installation]);
      setCopied(false);
      setIssue({ phase: 'show', key: res.key, installation: res.installation });
      setNameDraft('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось выпустить ключ');
    } finally {
      setBusy(false);
    }
  }

  async function revoke() {
    if (!revokeTarget) return;
    const target = revokeTarget;
    setBusy(true);
    try {
      await api.mediaGateway.revoke(target.id);
      // Правду о списке (revokedAt) после отзыва перечитываем: дату ставит сервер.
      // Если перечитка упадёт при живом отзыве — строка остаётся «Активна» до
      // переоткрытия модалки; ключ при этом уже мёртв на сервере
      const fresh = await api.mediaGateway.installations();
      setItems(fresh.installations);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось отозвать ключ');
    } finally {
      setBusy(false);
      setRevokeTarget(null);
    }
  }

  function openLimits(inst: MediaGatewayInstallation) {
    setLimitsEdit(inst);
    setLimitsDraft({
      rpm: String(inst.limits.maxRequestsPerMinute),
      conc: String(inst.limits.maxConcurrentRequests),
    });
  }

  async function saveLimits() {
    if (!limitsEdit) return;
    const rpm = Number(limitsDraft.rpm);
    const conc = Number(limitsDraft.conc);
    if (!Number.isInteger(rpm) || rpm < 1 || !Number.isInteger(conc) || conc < 1) {
      setError('Лимиты — целые числа не меньше 1');
      return;
    }
    setBusy(true); setError(null);
    try {
      const updated = await api.mediaGateway.setLimits(limitsEdit.id, {
        maxRequestsPerMinute: rpm, maxConcurrentRequests: conc,
      });
      setItems(prev => prev ? prev.map(i => i.id === updated.id ? updated : i) : prev);
      setLimitsEdit(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось сохранить лимиты');
    } finally {
      setBusy(false);
    }
  }

  function closeIssue() {
    // Ключ больше не показывается нигде: состояние модалки умирает вместе с ней
    setIssue(null);
    setCopied(false);
    setError(null);
  }

  const rowsError = error && !issue && !limitsEdit && !revokeTarget;

  return (
    <div>
      <div style={titleStyle}>Шлюз медиа</div>
      <div style={{
        background: C.bgWhite, border: `1px solid ${C.border}`, borderRadius: R.lg,
        padding: `${SP.md}px`, display: 'flex', flexDirection: 'column', gap: SP.md,
      }}>
        <div style={{ fontSize: FS.xs, color: C.textMuted, lineHeight: 1.45 }}>
          Ключ открывает инсталляции к ручкам медиа-шлюза (заголовок «Authorization: MediaKey»).
          Ключ показывается один раз при выпуске — на сервере хранится только хеш, показать
          его снова нельзя.
        </div>

        <Button size="sm" dataTestId="mg-issue" onClick={() => { setError(null); setNameDraft(''); setIssue({ phase: 'form' }); }}>
          Выпустить ключ
        </Button>

        {items === undefined && (
          <div style={{ color: C.textMuted, fontSize: FS.sm, padding: '2px' }}>Загрузка…</div>
        )}
        {items === null && (
          <div style={hintBoxStyle}>Не удалось получить список инсталляций.</div>
        )}
        {items !== null && items !== undefined && items.length === 0 && (
          <div style={hintBoxStyle}>
            Ключей пока нет. Выпустите ключ инсталляции — с ним шлюз открывает ей ручки медиа
            (заголовок «Authorization: MediaKey»).
          </div>
        )}

        <div style={{ display: 'flex', flexDirection: 'column' }}>
          {(items ?? []).map((inst, i) => (
            <InstallationRow
              key={inst.id}
              inst={inst}
              first={i === 0}
              busy={busy}
              onRevoke={() => setRevokeTarget(inst)}
              onLimits={() => openLimits(inst)}
            />
          ))}
        </div>

        {rowsError && (
          <div style={errorBarStyle}>{error}</div>
        )}
      </div>

      {/* Модалка выпуска: форма имени → показ ключа (один раз) */}
      {issue?.phase === 'form' && (
        <Modal title="Выпустить ключ" width={MODAL_W.confirm} onClose={closeIssue}
          footer={
            <ModalActions confirmLabel="Выпустить" loading={busy}
              onConfirm={issueKey} onCancel={closeIssue} />
          }>
          <div style={{ display: 'flex', flexDirection: 'column', gap: SP.md }}>
            <div style={{ fontSize: FS.sm, color: C.textSecondary, lineHeight: 1.5 }}>
              Название поможет опознать инсталляцию в списке — обычно это машина или сервис,
              который будет ходить в шлюз с этим ключом.
            </div>
            <Field label="Название" hint={`До ${NAME_MAX} символов`}>
              <TextField value={nameDraft} onChange={setNameDraft} autoFocus ariaLabel="Название инсталляции"
                placeholder="Например: ноутбук Андрея" />
            </Field>
            {error && <div style={errorBarStyle}>{error}</div>}
          </div>
        </Modal>
      )}

      {/* Показ ключа — единственный момент, когда секрет виден; умирает с закрытием модалки */}
      {issue?.phase === 'show' && (
        <Modal title={`Ключ «${issue.installation.name}»`} width={MODAL_W.confirm} onClose={closeIssue}
          footer={
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <Button variant="primary" size="md" dataTestId="mg-done" onClick={closeIssue}>Готово</Button>
            </div>
          }>
          <div style={{ display: 'flex', flexDirection: 'column', gap: SP.md }}>
            <div style={warnBoxStyle}>
              Скопируйте ключ сейчас: он показывается один раз. После закрытия окна показать
              его снова нельзя — на сервере хранится только хеш. Потерянный ключ отзывается
              и выпускается заново.
            </div>
            <div data-testid="mg-key" style={{
              font: 'inherit', fontFamily: FONT.mono, fontSize: FS.sm, wordBreak: 'break-all',
              padding: '10px 12px', borderRadius: R.md, background: C.bgInset,
              border: `1px solid ${C.border}`, color: C.textHeading,
            }}>
              {issue.key}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm }}>
              <Button variant="secondary" size="sm" dataTestId="mg-copy"
                onClick={() => {
                  // navigator.clipboard может отсутствовать (старый браузер) — не падаем
                  void navigator.clipboard?.writeText(issue.key).catch(() => {});
                  setCopied(true);
                }}>
                Копировать
              </Button>
              {copied && <span style={{ fontSize: FS.sm, color: C.successText }}>Скопировано.</span>}
            </div>
          </div>
        </Modal>
      )}

      {/* Правка лимитов строки */}
      {limitsEdit && (
        <Modal title={`Лимиты — ${limitsEdit.name}`} width={MODAL_W.confirm}
          onClose={() => { setLimitsEdit(null); setError(null); }}
          footer={
            <ModalActions confirmLabel="Сохранить" loading={busy}
              onConfirm={saveLimits} onCancel={() => { setLimitsEdit(null); setError(null); }} />
          }>
          <div style={{ display: 'flex', flexDirection: 'column', gap: SP.md }}>
            <Field label="Запросов в минуту" hint="Целое число от 1">
              <TextField value={limitsDraft.rpm} inputMode="numeric"
                onChange={v => setLimitsDraft(s => ({ ...s, rpm: v }))}
                ariaLabel="Запросов в минуту" />
            </Field>
            <Field label="Одновременных запросов" hint="Целое число от 1">
              <TextField value={limitsDraft.conc} inputMode="numeric"
                onChange={v => setLimitsDraft(s => ({ ...s, conc: v }))}
                ariaLabel="Одновременных запросов" />
            </Field>
            {error && <div style={errorBarStyle}>{error}</div>}
          </div>
        </Modal>
      )}

      {/* Отзыв — с подтверждением: ключ гаснет сразу и не восстанавливается */}
      {revokeTarget && (
        <ConfirmDialog
          title={`Отозвать ключ «${revokeTarget.name}»?`}
          subtitle="Ключ перестанет работать сразу: шлюз начнёт отвечать этой инсталляции 401. Отзыв нельзя отменить — при необходимости выпустите новый ключ."
          confirmLabel="Отозвать" confirmVariant="danger"
          onConfirm={revoke}
          onCancel={() => { setRevokeTarget(null); setError(null); }}
        />
      )}
    </div>
  );
}

// Строка инсталляции: имя + состояние, дата и лимиты подписью, действия справа.
// На мобиле колонка: кнопки переносятся под текст, строка не уезжает за край
function InstallationRow({ inst, first, busy, onRevoke, onLimits }: {
  inst: MediaGatewayInstallation;
  first: boolean;
  busy: boolean;
  onRevoke: () => void;
  onLimits: () => void;
}) {
  const isMobile = useIsMobile();
  return (
    <div data-testid={`mg-inst-${inst.id}`} style={{
      display: 'flex', flexDirection: isMobile ? 'column' : 'row',
      alignItems: isMobile ? 'stretch' : 'center', gap: `${SP.xs}px ${SP.md}px`,
      padding: `${SP.sm}px 0`, borderTop: first ? 'none' : `1px solid ${C.borderLight}`,
      minWidth: 0,
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm, minWidth: 0,
        flex: isMobile ? undefined : '1 1 auto' }}>
        <span style={{ fontSize: FS.base, fontWeight: 600, color: C.textHeading,
          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{inst.name}</span>
        {inst.revoked
          ? <Badge tone="neutral">Отозвана</Badge>
          : <Badge tone="success">Активна</Badge>}
      </div>
      <div style={{ fontSize: FS.xs, color: C.textMuted, lineHeight: 1.4, minWidth: 0,
        flex: isMobile ? undefined : '1 1 auto' }}>
        Выпущена {formatDateFull(inst.createdAt, true)}
        {inst.revoked && inst.revokedAt ? ` · отозвана ${formatDateFull(inst.revokedAt, true)}` : ''}
        {' · '}
        {inst.limits.maxRequestsPerMinute} запросов/мин
        {' · '}
        {inst.limits.maxConcurrentRequests} одновременно
      </div>
      <div style={{ display: 'flex', gap: SP.sm, flexShrink: 0, flexWrap: 'wrap' }}>
        <Button size="xs" variant="ghost" dataTestId={`mg-limits-${inst.id}`} disabled={busy}
          onClick={onLimits}>
          Лимиты
        </Button>
        {!inst.revoked && (
          <Button size="xs" variant="ghost" dataTestId={`mg-revoke-${inst.id}`} disabled={busy}
            style={{ color: C.dangerText }} onClick={onRevoke}>
            Отозвать
          </Button>
        )}
      </div>
    </div>
  );
}

const hintBoxStyle: CSSProperties = {
  padding: '9px 11px', borderRadius: R.md, fontSize: FS.sm, lineHeight: 1.5,
  color: C.textSecondary, background: C.bgInset, border: `1px solid ${C.border}`,
};

const warnBoxStyle: CSSProperties = {
  padding: '9px 11px', borderRadius: R.md, fontSize: FS.sm, lineHeight: 1.5,
  color: C.dangerText, background: C.dangerBg, border: `1px solid ${C.dangerBorder}`,
};

const errorBarStyle: CSSProperties = {
  padding: '7px 10px', borderRadius: R.sm, fontSize: FS.sm,
  color: C.dangerText, background: C.dangerBg, border: `1px solid ${C.dangerBorder}`,
};
