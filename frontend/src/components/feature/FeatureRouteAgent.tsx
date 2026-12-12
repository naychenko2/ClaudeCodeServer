// Блок «Смена агентом» на странице фичи (M6, макет route-change-mandate.html): блок мандата
// (выдача «Разрешить агенту…», форма, активное разрешение с «Отозвать»), карточка ожидающей
// заявки агента («Применить»/«Отклонить») и журнал смен маршрута с «Вернуть» только у
// history[0] (порядок — как отдаёт сервер: новые первыми). Встраивается в
// FeatureWorkflowConfirm для подтверждённого маршрута; контролы — только из components/ui.
//
// Данные: GET /api/tasks/{id}/workflow (workflowTemplatesApi.getWorkflowState) — состояние
// живёт по epicId. После ЛЮБОЙ записи (выдача, отзыв, решение по заявке, откат) — повторный
// GET, старый снимок не переиспользуем. Конкурентность:
//   • два клика — кнопки на время запроса disabled (ref-guard синхронный + state busy);
//   • ответ для другой фичи (смена epicId в полёте) отбрасывается — guard по featureIdRef;
//   • сброс блокировки в finally привязан к поколению запроса (genRef растёт при смене
//     фичи): завершение старого запроса A не снимает блокировку действия B;
//   • 409 route_changed (заявка) / not_last_change (возврат) — текст из макета рядом с
//     несработавшим действием и кнопка «Обновить» (перечитать GET), действие автоматически
//     НЕ повторяется; необработанных rejection нет.
// Тексты агента (reason заявки, reason записей журнала) — недоверенные: рендерятся
// markdownToPlain-ом простым текстовым узлом (≤500 знаков), без разметки и ссылок.

import { useCallback, useEffect, useRef, useState } from 'react';
import { C, FONT, FS, R, SP, TB } from '../../lib/design';
import { Badge, Button, Chip, FieldLabel, Select, TextArea, TextField } from '../ui';
import { markdownToPlain } from '../../lib/markdownPlain';
import { workflowTemplatesApi } from '../../features/workflowTemplates/api';
import { normalizeStages } from '../../features/workflowTemplates/workflowGraphModel';
import { STAGE_ROLE_LABEL } from '../../features/workflowTemplates/WorkflowStageRow';
import {
  removableIds,
  mandateActive,
  type ConfirmedRoute,
} from './FeatureWorkflowConfirmModel';
import type {
  WorkflowChange, WorkflowRouteState, WorkflowTemplateEntry,
} from '../../features/workflowTemplates/types';

export interface FeatureRouteAgentProps {
  // id эпика: ключ состояния и всех ручек. Смена — сброс и отбрасывание ответа в полёте.
  featureId: string;
  isMobile: boolean;
  // Каталог шаблонов (уже загружен блоком подтверждения): имена шаблонов и съёмные этапы
  // формы разрешения. Нет — имена падают в id, съёмные этапы не предлагаются.
  entries?: WorkflowTemplateEntry[] | null;
}

// Состояние загрузки GET workflow.
type LoadState =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'ready'; data: WorkflowRouteState };

// Какое действие сейчас в полёте (кнопки того же действия disabled до ответа).
type Action = 'approve' | 'reject' | 'issue' | 'revoke' | 'rollback';

// Конфликт 409: заявка устарела / возврат невозможен. Текст — из макета.
type ConflictKind = 'approve' | 'rollback';

const CONFLICT_TEXT: Record<ConflictKind, string> = {
  approve: 'Маршрут уже изменился. Заявка не применена.',
  rollback: 'Маршрут уже изменился. Вернуть прежний маршрут не удалось.',
};

const errText = (e: unknown): string =>
  e instanceof Error && e.message ? e.message : 'Не получилось, попробуйте ещё раз';

// Дата записи журнала: «12.12 12:15». Битая дата — как есть пустой (не выдумываем).
function fmtAt(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

interface Snap { templateId: string; scope?: string; skipped?: string[] }

// Короткое описание маршрута: имя шаблона + снятые этапы («Имя · снято: …»).
function routeDescText(
  snap: Snap | null,
  nameOf: (id: string, scope?: string) => string,
  stageNameOf: (id: string) => string,
): string {
  if (!snap) return '—';
  const head = nameOf(snap.templateId, snap.scope);
  const skipped = snap.skipped ?? [];
  return skipped.length > 0 ? `${head} · снято: ${skipped.map(stageNameOf).join(', ')}` : head;
}

// «Что изменилось» между снимками маршрутов: строки описания. Имена — из каталога
// (шаблон по id, этап по id: title → подпись роли → id).
function routeDeltaLines(
  before: Snap | null,
  after: Snap | null,
  nameOf: (id: string, scope?: string) => string,
  stageNameOf: (id: string) => string,
): string[] {
  if (!before || !after) return [];
  const lines: string[] = [];
  const beforeSkipped = new Set(before.skipped ?? []);
  const afterSkipped = new Set(after.skipped ?? []);
  if (before.templateId !== after.templateId) {
    lines.push(`Шаблон: «${nameOf(before.templateId, before.scope)}» → «${nameOf(after.templateId, after.scope)}»`);
  }
  const removed = (after.skipped ?? []).filter(id => !beforeSkipped.has(id));
  const restored = (before.skipped ?? []).filter(id => !afterSkipped.has(id));
  if (removed.length > 0) {
    lines.push(removed.length === 1
      ? `Снят этап «${stageNameOf(removed[0])}»`
      : `Сняты этапы: ${removed.map(id => `«${stageNameOf(id)}»`).join(', ')}`);
  }
  if (restored.length > 0) {
    lines.push(restored.length === 1
      ? `Возвращён этап «${stageNameOf(restored[0])}»`
      : `Возвращены этапы: ${restored.map(id => `«${stageNameOf(id)}»`).join(', ')}`);
  }
  if (lines.length === 0) lines.push('Состав маршрута не изменился');
  return lines;
}

export function FeatureRouteAgent({ featureId, isMobile, entries }: FeatureRouteAgentProps): React.ReactElement | null {
  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  const [message, setMessage] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [conflict, setConflict] = useState<ConflictKind | null>(null);
  const [busy, setBusy] = useState<Action | null>(null);
  // Форма выдачи разрешения («Разрешить агенту…» → форма → активное разрешение).
  const [formOpen, setFormOpen] = useState(false);
  const [tplKey, setTplKey] = useState<string | null>(null);
  const [skips, setSkips] = useState<string[]>([]);
  const [hours, setHours] = useState('24');
  const [reason, setReason] = useState('');

  const featureIdRef = useRef(featureId);
  // ref-guard, а не state: двойной клик приходит двумя обработчиками за один рендер.
  const busyRef = useRef(false);
  // Поколение запроса: растёт при каждой смене фичи. finally в runAction сбрасывает
  // блокировку, только если поколение не сменилось, — иначе завершение старого запроса A
  // сняло бы блокировку действия B в его полёте (кнопки B активнели бы раньше ответа).
  const genRef = useRef(0);
  // Тик перечитывания GET: после любой записи и по кнопке «Обновить».
  const [tick, setTick] = useState(0);

  // Смена фичи — синхронный сброс до рендера: состояние принадлежит одной фиче; ответ
  // запроса старой фичи отбрасывается guard'ом ниже и здесь же.
  if (featureIdRef.current !== featureId) {
    featureIdRef.current = featureId;
    setState({ kind: 'loading' });
    setMessage(null);
    setErrorText(null);
    setConflict(null);
    setBusy(null);
    busyRef.current = false;
    genRef.current += 1;
    setFormOpen(false);
    setTplKey(null);
    setSkips([]);
    setHours('24');
    setReason('');
  }

  // Загрузка/перечитывание состояния. Ответ применяется ТОЛЬКО если эпик не сменился
  // (featureIdRef === epicId запроса): поздний ответ для другой epicId — устаревший,
  // отбрасывается. Это единственная проверка гонки (не cleanup-флаг): смену фичи в полёте
  // отлавливает именно она — на неё же и мутация «снять проверку epicId» в тесте.
  useEffect(() => {
    const requested = featureId;
    (async () => {
      try {
        const data = await workflowTemplatesApi.getWorkflowState(requested);
        if (featureIdRef.current === requested) setState({ kind: 'ready', data });
      } catch {
        if (featureIdRef.current === requested) setState({ kind: 'error' });
      }
    })();
  }, [featureId, tick]);

  // Действие под замком: один запрос за раз, результат применяется только к той же фиче;
  // после любой записи — перечитать GET.
  const runAction = useCallback(async (name: Action, fn: () => Promise<'conflict-approve' | 'conflict-rollback' | string>): Promise<boolean> => {
    if (busyRef.current) return false;
    busyRef.current = true;
    setBusy(name);
    setMessage(null);
    setErrorText(null);
    setConflict(null);
    const requested = featureIdRef.current;
    const gen = genRef.current;
    try {
      const outcome = await fn();
      if (featureIdRef.current !== requested) return false;
      if (outcome === 'conflict-approve') setConflict('approve');
      else if (outcome === 'conflict-rollback') setConflict('rollback');
      else setMessage(outcome);
      // После ЛЮБОЙ записи (и после отказа-конфликта: снимок устарел) — свежий GET.
      setTick(t => t + 1);
      return outcome !== 'conflict-approve' && outcome !== 'conflict-rollback';
    } catch (e) {
      if (featureIdRef.current !== requested) return false;
      const err = e as Error & { status?: number; body?: { error?: string } };
      // 409 route_changed / not_last_change — штатный конфликт, не ошибка запроса:
      // текст из макета и «Обновить», повтор действия не автоматический.
      if (err.status === 409 && err.body?.error === 'route_changed') setConflict('approve');
      else if (err.status === 409 && err.body?.error === 'not_last_change') setConflict('rollback');
      else setErrorText(errText(e));
      return false;
    } finally {
      // Сброс — только своего поколения: запоздавший запрос прежней фичи чужую
      // блокировку не снимает (иначе finally A снял бы блокировку B в его полёте).
      if (genRef.current === gen) {
        busyRef.current = false;
        setBusy(null);
      }
    }
  }, []);

  const reload = useCallback(() => setTick(t => t + 1), []);

  const data = state.kind === 'ready' ? state.data : null;
  const pendingReq = data?.pendingRequest && data.pendingRequest.state === 'pending' ? data.pendingRequest : null;
  const mandate = mandateActive(data?.mandate, new Date()) ? data!.mandate : null;
  const history: WorkflowChange[] = data?.history ?? [];
  const confirmed: ConfirmedRoute | null = data?.confirmed ?? null;

  // ─── Имена из каталога ───
  const tplName = (id: string, scope?: string) =>
    (entries ?? []).find(e => e.template.id === id && (!scope || e.scope === scope))?.template.name ?? id;
  const stageName = (id: string) => {
    for (const e of entries ?? []) {
      const s = normalizeStages(e.template.stages ?? []).find(x => (x.id ?? '') === id);
      if (s) return (s.title ?? '').trim() || (STAGE_ROLE_LABEL[s.role] ?? s.role);
    }
    return id;
  };

  // ─── Форма выдачи разрешения ───
  const openForm = () => {
    // Старт на текущем шаблоне маршрута (пустой templateId — «только пропуски»);
    // снятие — с чистого листа.
    setTplKey(confirmed ? `${confirmed.scope}:${confirmed.templateId}` : null);
    setSkips([]);
    setHours('24');
    setReason('');
    setErrorText(null);
    setFormOpen(true);
  };

  const formEntry = tplKey
    ? (entries ?? []).find(e => `${e.scope}:${e.template.id}` === tplKey) ?? null
    : null;
  // Съёмные этапы ЦЕЛИ: у сформированной цели — optional-этапы выбранного шаблона.
  const formRemovable = formEntry ? removableIds(formEntry.template) : [];
  const skipSet = new Set(skips);

  const onIssue = async () => {
    const h = Number(hours);
    if (!Number.isInteger(h) || h < 1 || h > 168) {
      setErrorText('Срок должен быть целым от 1 до 168 часов.');
      return;
    }
    // Пустой templateId — тот же шаблон, что в маршруте: сервер строит цель сам.
    const sameTemplate = !!formEntry && !!confirmed && formEntry.template.id === confirmed.templateId;
    const ok = await runAction('issue', async () => {
      await workflowTemplatesApi.issueMandate(featureId, {
        templateId: sameTemplate ? null : formEntry?.template.id ?? null,
        skipped: skips,
        expiresInHours: h,
        reason: reason.trim().slice(0, 200) || null,
      });
      return 'Разовое разрешение выдано.';
    });
    if (ok) { setFormOpen(false); setTplKey(null); setSkips([]); setReason(''); }
  };

  const onRevoke = () => runAction('revoke', async () => {
    await workflowTemplatesApi.revokeMandate(featureId);
    return 'Разрешение отозвано.';
  }).then(ok => { if (ok) { setFormOpen(false); setTplKey(null); setSkips([]); setReason(''); } });

  const onApprove = () => (pendingReq
    ? runAction('approve', async () => {
        await workflowTemplatesApi.approveRequest(featureId, pendingReq.id);
        return 'Заявка применена.';
      })
    : Promise.resolve(false));

  const onReject = () => (pendingReq
    ? runAction('reject', async () => {
        await workflowTemplatesApi.rejectRequest(featureId, pendingReq.id);
        return 'Заявка отклонена. Маршрут не изменился.';
      })
    : Promise.resolve(false));

  const onRollback = (changeId: string) => runAction('rollback', async () => {
    await workflowTemplatesApi.rollbackRoute(featureId, changeId);
    return 'Прежний маршрут восстановлен.';
  });

  // ─── Состояния загрузки ───
  if (state.kind === 'loading') {
    return (
      <div data-testid="feature-route-agent-loading" role="status" style={{ fontSize: FS.sm, color: C.textSecondary }}>
        Загружаем маршрут…
      </div>
    );
  }
  if (state.kind === 'error') {
    return (
      <div
        data-testid="feature-route-agent-error" role="alert"
        style={{ display: 'flex', alignItems: 'center', gap: SP.sm, flexWrap: 'wrap', fontSize: FS.sm, color: C.warningText }}
      >
        Не удалось загрузить маршрут.
        <Button variant="ghost" size="sm" style={isMobile ? { minHeight: TB.iconHitMobile } : undefined}
          dataTestId="feature-route-agent-refresh" onClick={reload}>
          Обновить
        </Button>
      </div>
    );
  }

  const touch = isMobile ? { minHeight: TB.iconHitMobile } : undefined;
  const agentReasonText = (r: string | null | undefined): string => markdownToPlain(r ?? '').slice(0, 500);

  const conflictNotice = (kind: ConflictKind) => (
    <div
      role="alert"
      data-testid={`feature-route-agent-conflict-${kind}`}
      style={{
        display: 'flex', alignItems: 'center', gap: SP.sm, flexWrap: 'wrap',
        padding: SP.sm, borderRadius: R.sm, background: C.warningBg, color: C.warningText, fontSize: FS.sm,
      }}
    >
      {CONFLICT_TEXT[kind]}
      <Button variant="ghost" size="sm" style={touch} dataTestId="feature-route-agent-conflict-refresh" onClick={reload}>
        Обновить
      </Button>
    </div>
  );

  // ─── Заявка агента ───
  const requestCard = pendingReq ? (
    <div
      data-testid="feature-route-agent-request"
      style={{
        display: 'flex', flexDirection: 'column', gap: SP.sm, padding: SP.md,
        borderRadius: R.lg, background: C.bgWhite, border: `1px solid ${C.planBorder}`,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm, flexWrap: 'wrap' }}>
        <b style={{ color: C.planText, fontSize: FS.base }}>Заявка агента</b>
        <span style={{ fontSize: FS.xs, color: C.textSecondary }}>{fmtAt(pendingReq.requestedAt)}</span>
      </div>
      {/* Сравнение «Было → Стало» строят данные маршрута и заявки; текст агента в нём не участвует. */}
      <div
        data-testid="feature-route-agent-diff"
        style={{
          display: 'flex', flexDirection: isMobile ? 'column' : 'row', gap: SP.sm, alignItems: isMobile ? 'stretch' : 'center',
          background: C.planLight, borderRadius: R.sm, padding: SP.sm,
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: SP.xxs, minWidth: 0 }}>
          <span style={{ fontSize: FS.xs, fontWeight: 600, color: C.planText }}>Было</span>
          <span style={{ fontSize: FS.sm, color: C.planText }}>
            {routeDescText(confirmed, tplName, stageName)}
          </span>
        </div>
        <span aria-hidden="true" style={{ color: C.planText }}>→</span>
        <div style={{ display: 'flex', flexDirection: 'column', gap: SP.xxs, minWidth: 0 }}>
          <span style={{ fontSize: FS.xs, fontWeight: 600, color: C.planText }}>Стало</span>
          <span style={{ fontSize: FS.sm, color: C.planText }}>
            {routeDescText({ templateId: pendingReq.templateId, scope: pendingReq.scope, skipped: pendingReq.skipped ?? [] }, tplName, stageName)}
          </span>
        </div>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: SP.xxs }}>
        <span style={{ fontSize: FS.xs, color: C.textSecondary }}>Причина со слов агента</span>
        {/* Недоверенный текст агента — простым текстовым узлом: markdown снят, ссылок нет. */}
        <div data-testid="feature-route-agent-request-reason" style={{ borderLeft: `2px solid ${C.border}`, paddingLeft: SP.sm, fontSize: FS.sm, color: C.textPrimary, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
          {agentReasonText(pendingReq.reason)}
        </div>
      </div>
      {conflict === 'approve' ? (
        conflictNotice('approve')
      ) : (
        <div>
          <div style={{ fontSize: FS.xs, color: C.textSecondary, marginBottom: SP.xxs }}>Применится только эта заявка.</div>
          <div style={{ display: 'flex', gap: SP.sm, flexWrap: 'wrap', justifyContent: isMobile ? undefined : 'flex-end' }}>
            <Button
              variant="ghost" size="sm" fullWidth={isMobile} style={touch} loading={busy === 'reject'}
              disabled={busy !== null} dataTestId="feature-route-agent-reject" onClick={onReject}
            >
              Отклонить
            </Button>
            <Button
              variant="primary" size="sm" fullWidth={isMobile} style={touch} loading={busy === 'approve'}
              disabled={busy !== null} dataTestId="feature-route-agent-approve" onClick={onApprove}
            >
              Применить
            </Button>
          </div>
        </div>
      )}
    </div>
  ) : null;

  // ─── Блок мандата ───
  const permissionBlock = (
    <div data-testid="feature-route-agent-permission" style={{ display: 'flex', flexDirection: 'column', gap: SP.sm }}>
      <b style={{ color: C.textHeading, fontSize: FS.base }}>Смена агентом</b>
      {!mandate && !formOpen && (
        <>
          <div style={{ fontSize: FS.sm, color: C.textSecondary }}>
            Агент может предложить изменения. Чтобы они вступили в силу, нужно ваше решение.
          </div>
          <div>
            <Button variant="ghost" size="sm" fullWidth={isMobile} style={touch}
              dataTestId="feature-route-agent-issue-open" onClick={openForm}>
              Разрешить агенту…
            </Button>
          </div>
        </>
      )}
      {!mandate && formOpen && (
        <div
          data-testid="feature-route-agent-issue-form"
          style={{ display: 'flex', flexDirection: 'column', gap: SP.sm, padding: SP.md, borderRadius: R.lg, background: C.bgMain }}
        >
          <b style={{ fontSize: FS.base }}>Разовое разрешение</b>
          <div style={{ fontSize: FS.sm, color: C.textSecondary }}>
            Только для этой фичи. После первой смены маршрута разрешение перестанет действовать.
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: SP.xxs }}>
            <FieldLabel>Разрешённый шаблон</FieldLabel>
            <Select
              value={tplKey ?? ''}
              onChange={key => {
                // Смена шаблона сбрасывает выбор снятия: этапы относятся к другому шаблону.
                setTplKey(key || null);
                setSkips([]);
              }}
              disabled={busy !== null}
              title="Разрешённый шаблон"
              options={(entries ?? []).map(e => ({
                value: `${e.scope}:${e.template.id}`,
                label: `${e.template.name}${confirmed && e.template.id === confirmed.templateId ? ' (текущий)' : ''}`,
              }))}
              placeholder={(entries ?? []).length === 0 ? 'Загрузка шаблонов…' : 'Выберите шаблон…'}
            />
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: SP.xxs }}>
            <FieldLabel>Какие этапы агент может снять</FieldLabel>
            <div style={{ fontSize: FS.xs, color: C.textSecondary }}>Только необязательные этапы без задач.</div>
            <div style={{ display: 'flex', gap: SP.xs, flexWrap: 'wrap' }}>
              {formRemovable.map(id => (
                <span key={id} data-testid={`feature-route-agent-skip-${id}`} style={{ display: 'inline-flex' }}>
                  <Chip
                    // selected — визуальная метка выбора (D2, QA 43fa6c1c): без него чип
                    // менял только aria-pressed, рамка и фон оставались неотличимы.
                    variant="toggle" selected={skipSet.has(id)} ariaPressed={skipSet.has(id)}
                    isMobile={isMobile} minHeight={isMobile ? TB.iconHitMobile : undefined}
                    disabled={busy !== null}
                    onClick={() => setSkips(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id])}
                  >
                    {stageName(id)}
                  </Chip>
                </span>
              ))}
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm, flexWrap: 'wrap' }}>
            <span style={{ fontSize: FS.sm, color: C.textPrimary }}>Срок в часах · от 1 до 168</span>
            <TextField
              value={hours} onChange={setHours} type="text" inputMode="numeric" ariaLabel="Срок в часах"
              disabled={busy !== null} style={{ width: 88 }}
            />
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: SP.xxs }}>
            <span style={{ display: 'flex', justifyContent: 'space-between', gap: SP.sm, fontSize: FS.sm }}>
              <span>Причина (необязательно)</span>
              <span style={{ fontSize: FS.xs, color: C.textSecondary }}>{reason.length} / 200</span>
            </span>
            <TextArea
              value={reason} onChange={v => setReason(v.slice(0, 200))} minHeight={52} autoGrow
              disabled={busy !== null} ariaLabel="Причина выдачи разрешения"
            />
          </div>
          <div style={{ display: 'flex', gap: SP.sm, flexWrap: 'wrap' }}>
            <Button
              variant="ghost" size="sm" fullWidth={isMobile} style={touch} disabled={busy !== null}
              dataTestId="feature-route-agent-issue-cancel"
              onClick={() => { setFormOpen(false); setTplKey(null); setSkips([]); setReason(''); }}
            >
              Отмена
            </Button>
            <Button
              variant="primary" size="sm" fullWidth={isMobile} style={touch} loading={busy === 'issue'}
              disabled={busy !== null} dataTestId="feature-route-agent-issue" onClick={onIssue}
            >
              Разрешить
            </Button>
          </div>
        </div>
      )}
      {mandate && (
        <div
          data-testid="feature-route-agent-mandate"
          style={{ display: 'flex', flexDirection: 'column', gap: SP.xs, alignItems: 'flex-start' }}
        >
          <Badge tone="success" size="xs">Разовое разрешение</Badge>
          <b style={{ fontSize: FS.sm }}>
            {`Действует до ${fmtAt(mandate.expiresAt)}`}
          </b>
          <div style={{ fontSize: FS.sm, color: C.textPrimary }}>
            {`Шаблон: ${mandate.targetTemplateId ? tplName(mandate.targetTemplateId, mandate.targetScope ?? undefined) : tplName(confirmed?.templateId ?? '')}`}
          </div>
          <div style={{ fontSize: FS.sm, color: C.textPrimary }}>
            {(mandate.allowedSkips ?? []).length > 0
              ? `Можно снять: ${mandate.allowedSkips.map(stageName).join(', ')}`
              : 'Снимать этапы нельзя.'}
          </div>
          {!!(mandate.reason ?? '').trim() && (
            <div style={{ fontSize: FS.xs, color: C.textSecondary }}>Ваша причина: {mandate.reason}</div>
          )}
          <Button
            variant="ghost" size="sm" fullWidth={isMobile} style={touch} loading={busy === 'revoke'}
            disabled={busy !== null} dataTestId="feature-route-agent-revoke" onClick={onRevoke}
          >
            Отозвать
          </Button>
        </div>
      )}
    </div>
  );

  // ─── Журнал смен ───
  const historyBlock = (
    <div data-testid="feature-route-agent-history" style={{ display: 'flex', flexDirection: 'column', gap: SP.sm }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm, flexWrap: 'wrap' }}>
        <b style={{ color: C.textHeading, fontSize: FS.base }}>Журнал изменений</b>
        <span style={{ fontSize: FS.xs, color: C.textSecondary }}>До 10 последних</span>
      </div>
      {history.length === 0 ? (
        <div data-testid="feature-route-agent-history-empty" style={{ fontSize: FS.sm, color: C.textSecondary }}>
          С подтверждения маршрута изменений не было.
        </div>
      ) : (
        <ol style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: SP.md }}>
          {history.slice(0, 10).map((rec, i) => {
            // «Что изменилось»: снимок ДО записи и маршрут ПОСЛЕ неё. Для самой свежей
            // записи после — текущий подтверждённый маршрут; для остальных — снимок ДО
            // следующей (более свежей) записи: после записи i маршрут равен снимку before
            // записи i−1 (журнал полон, все смены в нём).
            const before = rec.previous ?? null;
            const after = i === 0
              ? (confirmed ? { templateId: confirmed.templateId, scope: confirmed.scope, skipped: confirmed.skipped ?? [] } : null)
              : (history[i - 1].previous ?? null);
            // Откат восстанавливает Previous целиком: его описание — и есть «куда вернулись».
            const what = rec.kind === 'rollback'
              ? [`Возврат к прежнему маршруту: ${routeDescText(before, tplName, stageName)}`]
              : routeDeltaLines(before, after, tplName, stageName);
            const recReason = agentReasonText(rec.reason);
            return (
              <li
                key={rec.id} data-testid="feature-route-agent-history-entry"
                style={{ display: 'flex', flexDirection: 'column', gap: SP.xxs }}
              >
                <div style={{ display: 'flex', alignItems: 'baseline', gap: SP.sm, flexWrap: 'wrap' }}>
                  <b style={{ fontSize: FS.sm }}>{(rec.source ?? '').trim() === 'agent' ? 'Агент' : 'Вы'}</b>
                  <span style={{ fontSize: FS.xs, color: C.textSecondary }}>{fmtAt(rec.at)}</span>
                  <span style={{ fontSize: FS.xs, color: C.textSecondary }}>
                    {(rec.source ?? '').trim() === 'agent' ? 'Агент · по разовому разрешению' : 'Человек'}
                  </span>
                </div>
                <div style={{ fontSize: FS.sm, color: C.textPrimary }}>{what.join(' · ')}</div>
                {recReason && (
                  <div data-testid="feature-route-agent-history-reason" style={{ borderLeft: `2px solid ${C.border}`, paddingLeft: SP.sm, fontSize: FS.xs, color: C.textSecondary, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                    {recReason}
                  </div>
                )}
                {i === 0 && (conflict === 'rollback'
                  ? conflictNotice('rollback')
                  : (
                    <div>
                      <Button
                        variant="ghost" size="sm" style={touch} loading={busy === 'rollback'}
                        disabled={busy !== null} dataTestId="feature-route-agent-rollback"
                        onClick={() => onRollback(rec.id)}
                      >
                        Вернуть
                      </Button>
                    </div>
                  ))}
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );

  return (
    <div
      data-testid="feature-route-agent"
      style={{ display: 'flex', flexDirection: 'column', gap: SP.md, fontFamily: FONT.sans }}
    >
      {message && (
        <div data-testid="feature-route-agent-message" role="status" style={{ fontSize: FS.sm, color: C.successText }}>
          {message}
        </div>
      )}
      {errorText && (
        <div role="alert" data-testid="feature-route-agent-error-text" style={{ fontSize: FS.sm, fontWeight: 600, color: C.dangerText }}>
          {errorText}
        </div>
      )}
      {requestCard}
      {permissionBlock}
      {historyBlock}
    </div>
  );
}