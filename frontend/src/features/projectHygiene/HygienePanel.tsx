// Панель «Гигиена диска» — ЛЁГКОЕ ТЕЛО v2 (макет project-hygiene-panel-v2.html).
// Остров, шапку с иконкой и крестиком рисует PanelShell зоны рельса (образец —
// LocalModelPanel): тело отдаёт только содержимое и берёт isMobile из ctx.
//
// Первый экран отвечает на три вопроса и не растёт от деталей: строка состояния
// (включено / выключено / ниже порога / идёт скан / DryRun / пауза / нет данных /
// ошибка), три числа («Свободно», «Освободить», «Проход») с полосой 4 px
// (freeBytes/totalBytes, отметка minFreeGb/totalBytes), два действия — безопасное
// «Сканировать» и опасное «Почистить» в отдельном красном блоке: бэк принимает
// ручную чистку только при Mode=On (иначе 409 mode_not_on), поэтому в DryRun и
// Off кнопка честно недоступна, а подпись ведёт к плану. Всё остальное — четыре
// раскрытия DisclosureSection,
// свёрнутые при открытии: «Категории хвостов», «Проекты и причины», «История»,
// «Режим уборки». Кнопок «Почистить» в строках категорий нет: раньше каждая
// вызывала один и тот же общий план.
//
// Данные — только из снимка S4 (GET /api/admin/hygiene) и истории
// (GET /api/admin/hygiene/history): живой скан панель не запускает, «Сканировать»
// ставит инвентарь в очередь бэка. Чистка — только через план: POST /plan →
// подтверждение со списком того, что исчезнет → POST /clean; план старше часа —
// 409 plan_stale, панель предлагает составить план заново.
//
// Хост (S10): в рабочей области панель живёт только в колонке рельса; полноэкранная
// оболочка остаётся там, где рельса нет — хаб (HygieneModal) и ширина 360
// (HygienePanelHost при ctx.isMobile). Диалоги плана, чистки и итога — Modal.

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { AlertTriangle, ChevronDown, ChevronRight, FlaskConical, HardDrive, RefreshCw } from 'lucide-react';
import { C, FONT, FS, MODAL_W, R, SP } from '../../lib/design';
import { useIsMobile } from '../../lib/breakpoints';
import type { WorkspacePanelDefCtx } from '../../lib/subsystems/registryCore';
import { Button, Checkbox, DisclosureSection, EmptyState, Modal, ModalActions, Notice, SegmentedControl } from '../../components/ui';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { hygieneApi, hygieneConflictCode } from './api';
import {
  categoryCleanable, categoryCleanerNote, categoryModeLabel, diskBar, formatBytes, formatGb,
  formatWhen, idleLabel, inventoryTotals, passShort, planTotals, statusLine, triggerLabel,
} from './format';
import { useHygieneSnapshot } from './useHygieneSnapshot';
import { useHygieneScan } from './useHygieneScan';
import type { HygieneCleanResult, HygienePassRecord, HygienePlan, HygienePlanScope, HygieneSnapshot, HygieneTreeEntry } from './types';

// Моноширинные числа (объёмы, счётчики)
const mono: CSSProperties = { fontFamily: FONT.mono, fontSize: FS.sm, color: C.textSecondary };

// Пилюля режима категории: «авто» — зелёная, «по кнопке» — синяя,
// «наблюдаем»/«не наша» — приглушённые (макет v2)
function ModePill({ mode }: { mode: string }) {
  const style: CSSProperties = mode === 'Auto'
    ? { background: C.successBg, color: C.successText }
    : mode === 'ByButton'
      ? { background: C.infoBg, color: C.info }
      : { background: C.bgSelected, color: C.textMuted };
  return (
    <span style={{
      display: 'inline-block', padding: '2px 8px', borderRadius: R.max,
      fontSize: FS.xs, fontWeight: 600, whiteSpace: 'nowrap', ...style,
    }}>
      {categoryModeLabel(mode)}
    </span>
  );
}

// Объём с титлом, если размер оценочный (бюджет исчерпан — «оценка»)
function sizeText(bytes: number, precision: string): string {
  return (precision === 'оценка' ? '≈' : '') + formatBytes(bytes);
}

// Решение дерева: кандидат (зелёный) или «оставить» (жёлтый) — причина всегда видна
function decisionTone(decision: string): string {
  return decision === 'Skip' ? C.warningText : C.successText;
}

// Подпись источника режима (S13): откуда действует текущий режим. null — бэк
// ещё без полей источника (до S12): подпись не рисуем, ничего не угадываем.
function modeSourceLabel(s: HygieneSnapshot): string | null {
  switch (s.modeSource) {
    case 'config': return 'из конфига';
    case 'panel': {
      const who = s.settingsUpdatedBy ? `, ${s.settingsUpdatedBy}` : '';
      return `выбран в панели ${formatWhen(s.settingsUpdatedAt)}${who}`;
    }
    case 'disabled': return 'выключено в конфиге (Enabled=false)';
    default: return null;
  }
}

// Точка 6 px строки состояния (макет v2: C.success/warning/danger/info/textMuted)
function StatusDot({ tone }: { tone: 'ok' | 'info' | 'warn' | 'bad' | 'muted' }) {
  const color = tone === 'ok' ? C.success
    : tone === 'info' ? C.info
      : tone === 'warn' ? C.warning
        : tone === 'bad' ? C.danger
          : C.textMuted;
  return <span style={{ width: 6, height: 6, borderRadius: R.full, flexShrink: 0, background: color }} />;
}

// Спиннер «идёт скан» (та же анимация cc-spin, что в v1)
function Spinner() {
  return (
    <span style={{
      width: 12, height: 12, borderRadius: R.full, flexShrink: 0,
      border: `2px solid ${C.track}`, borderTopColor: C.accent,
      animation: 'cc-spin 0.8s linear infinite',
    }} />
  );
}

// Число первого экрана: капс-подпись, моноширинное значение, приписка
function Num({ label, value, sub, valueColor, testId }: {
  label: string; value: string; sub: string; valueColor?: string; testId?: string;
}) {
  return (
    <div style={{ minWidth: 0 }}>
      <span style={{
        display: 'block', fontSize: FS.xxs, fontWeight: 700, textTransform: 'uppercase',
        color: C.textSecondary, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
      }}>{label}</span>
      <span data-testid={testId} style={{
        display: 'block', fontFamily: FONT.mono, fontSize: FS.lg, fontWeight: 700, lineHeight: 1.35,
        color: valueColor ?? C.textHeading, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
      }}>{value}</span>
      <span style={{
        display: 'block', fontSize: FS.xxs, color: C.textMuted,
        whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
      }}>{sub}</span>
    </div>
  );
}

export function HygienePanel({ isMobile }: { isMobile: boolean }) {
  const { snapshot, loading, error, refresh } = useHygieneSnapshot(true);

  // История проходов — отдельный запрос (GET /history), живёт в панели
  const [history, setHistory] = useState<HygienePassRecord[] | null>(null);
  // Диалоги плана и чистки; итог чистки
  const [planDialog, setPlanDialog] = useState<HygienePlan | null>(null);
  const [cleanDialog, setCleanDialog] = useState<HygienePlan | null>(null);
  // Явное подтверждение охвата «все проекты» (хвост R-S17-д, п.1): сбрасывается
  // при каждом открытии диалога подтверждения — галка живёт один диалог
  const [allScopeAck, setAllScopeAck] = useState(false);
  const [cleanResult, setCleanResult] = useState<HygieneCleanResult | null>(null);
  // Ошибки действий и признак занятости кнопок
  const [actionError, setActionError] = useState<string | null>(null);
  // Состояние скана живёт в модульном сторе (S16): сворачивание рельса
  // размонтирует панель, но POST /scan и «начат в / прошло N с» переживают
  // перемонтирование — повторное открытие показывает честный прогресс
  const scan = useHygieneScan();
  const [busyPlan, setBusyPlan] = useState(false);
  const [busyClean, setBusyClean] = useState(false);
  // Пустой план (0 объектов): диалог с пустым списком не открывается, вместо
  // него честная строка под кнопкой (дефект 05541a60, фронт-часть)
  const [emptyPlan, setEmptyPlan] = useState(false);
  // Охват последнего ответа /plan (ревью 8686bf6c, п.3): сервер отдаёт scope
  // только в ответе, до первого ответа охват неизвестен — подсказка ожидания
  // не утверждает его зря. Хранится между вызовами: план опирается на тот же
  // конфиг (OnlyProjects/selectedIds), что и предыдущий.
  const [planScope, setPlanScope] = useState<HygienePlanScope | null>(null);
  // Раскрытые проекты (внутри раскрытия «Проекты и причины»)
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  // Четыре раскрытия первого экрана: все свёрнуты при открытии панели
  const [open, setOpen] = useState<Set<string>>(new Set());

  // История проходов — отдельный запрос (GET /history), живёт в панели.
  // Перечитывается и после успешной чистки: свежий проход появляется в истории
  // сразу, без переоткрытия панели (дефект 2c4eaefa). Тот же эндпоинт —
  // второго источника правды нет; лишних запросов нет: только монтирование и clean.
  const loadHistory = useCallback(async (): Promise<void> => {
    try {
      const h = await hygieneApi.history(30);
      setHistory(h.passes);
    } catch {
      setHistory([]);
    }
  }, []);

  useEffect(() => { void loadHistory(); }, [loadHistory]);

  const scanning = snapshot?.scan?.state === 'running' || scan.running;
  const paused = !!snapshot?.pauseUntil && new Date(snapshot.pauseUntil).getTime() > Date.now();
  // Ошибка скана живёт в сторе (S16) и видна, пока не начат новый скан
  const scanError = scan.progress?.state === 'error' ? scan.progress.error : null;
  const displayError = actionError ?? scanError;

  // Старт скана (хвост R-S16-2): устаревшая ошибка действия (план/чистка/режим)
  // снимается — иначе displayError держит её поверх идущего скана
  const startScanAction = (): void => { setActionError(null); scan.start(); };

  // «Сухой прогон»: план ничего не удаляет — только показывает состав
  const doPlan = async (thenClean: boolean): Promise<void> => {
    setBusyPlan(true);
    setActionError(null);
    setEmptyPlan(false);
    try {
      const p = await hygieneApi.plan();
      setPlanScope(p.scope ?? null);
      // Пустой план — не диалог с пустым списком: честно говорим, что удалять
      // нечего (дефект 05541a60). Гейт — только для чистки: у «Показать план
      // уборки» пустой список и раньше показывал диалог с честной строкой
      // «Кандидатов нет — чистить нечего» (ревью 8686bf6c, п.4)
      if (thenClean && p.items.length === 0) { setEmptyPlan(true); return; }
      if (thenClean) { setAllScopeAck(false); setCleanDialog(p); } else setPlanDialog(p);
    } catch (e) {
      const err = e as { body?: { detail?: string }; message?: string } | null;
      setActionError(err?.body?.detail || err?.message || 'Не удалось составить план');
    } finally {
      setBusyPlan(false);
    }
  };

  // Исполнение плана — единственный удаляющий вызов; 409 plan_stale лечится
  // только новым планом
  const confirmClean = async (): Promise<void> => {
    if (!cleanDialog) return;
    setBusyClean(true);
    try {
      const r = await hygieneApi.clean(cleanDialog.planId);
      setCleanDialog(null);
      setCleanResult(r);
      // История перечитывается: строка свежего прохода видна без переоткрытия панели
      void loadHistory();
      await refresh();
    } catch (e) {
      setCleanDialog(null);
      if (hygieneConflictCode(e) === 'plan_stale') {
        setActionError('План старше 1 ч — составьте план заново');
      } else {
        const err = e as { body?: { detail?: string }; message?: string } | null;
        setActionError(err?.body?.detail || err?.message || 'Чистка не удалась');
      }
    } finally {
      setBusyClean(false);
    }
  };

  const setMode = async (mode: string): Promise<void> => {
    try {
      await hygieneApi.settings({ mode });
      await refresh();
    } catch (e) {
      // S17-d: detail сервера виден (409 only_projects_required — инструкция
      // «добавьте id проектов в OnlyProjects»), а не безликое «не удалось сменить режим»
      const err = e as { body?: { detail?: string }; message?: string } | null;
      setActionError(err?.body?.detail || err?.message || 'Не удалось сменить режим');
    }
  };

  const removePause = async (): Promise<void> => {
    try {
      await hygieneApi.settings({ pauseUntil: null });
      await refresh();
    } catch {
      setActionError('Не удалось снять паузу');
    }
  };

  // Сброс к конфигу (S13): DELETE /settings → перечитать снимок. Двойной клик
  // не даёт двух DELETE — блокировка рефом, как у скана (state обновляется
  // асинхронно, два клика до перерисовки читают один и тот же false).
  const busyResetRef = useRef(false);
  const [busyReset, setBusyReset] = useState(false);

  const resetSettings = async (): Promise<void> => {
    if (busyResetRef.current) return;
    busyResetRef.current = true;
    setBusyReset(true);
    setActionError(null);
    try {
      await hygieneApi.resetSettings();
      await refresh();
    } catch {
      setActionError('Не удалось сбросить настройки к конфигу');
    } finally {
      busyResetRef.current = false;
      setBusyReset(false);
    }
  };

  const toggleOpen = (id: string): void => {
    setOpen(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const toggleExpanded = (id: string): void => {
    setExpanded(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  // Спарклайн «освобождено по дням» за 30 дней (макет v2: мини-график в «Истории»)
  const spark = useMemo(() => {
    const days: { label: string; freed: number }[] = [];
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    for (let i = 29; i >= 0; i--) {
      const dayStart = new Date(today.getTime() - i * 24 * 60 * 60 * 1000);
      const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
      let freed = 0;
      for (const p of history ?? []) {
        const at = new Date(p.atUtc).getTime();
        if (at >= dayStart.getTime() && at < dayEnd.getTime()) freed += p.freedBytes;
      }
      days.push({
        label: `${String(dayStart.getDate()).padStart(2, '0')}.${String(dayStart.getMonth() + 1).padStart(2, '0')}`,
        freed,
      });
    }
    return days;
  }, [history]);

  // Первый заход: снимок ещё не прочитан — скелетоны
  if (loading && !snapshot) {
    return (
      <div data-testid="hygiene-panel" style={{ display: 'flex', flexDirection: 'column', gap: SP.md, padding: SP.lg }}>
        {[120, 80, 80].map((h, i) => (
          <div key={i} data-testid="hygiene-skeleton" style={{ height: h, background: C.bgInset, borderRadius: R.xl }} />
        ))}
      </div>
    );
  }

  // Ошибка чтения: плашка с причиной и «Повторить», цифры не выдумываем
  if (error && !snapshot) {
    return (
      <div data-testid="hygiene-panel" style={{ padding: SP.lg }}>
        <Notice tone="danger" icon={AlertTriangle} title="Не удалось прочитать данные гигиены">
          {error}
        </Notice>
        <div style={{ marginTop: SP.md }}>
          <Button variant="secondary" size={isMobile ? 'md' : 'sm'} onClick={() => { void refresh(); }}>Повторить</Button>
        </div>
      </div>
    );
  }

  const disk = snapshot?.disk ?? null;
  const st = statusLine(snapshot, scanning, scan.progress);
  // S25: два числа — что исполнит план и сколько хвостов всего на диске
  const plan = planTotals(snapshot);
  const inv = inventoryTotals(snapshot);
  const bar = diskBar(snapshot);
  const categories = snapshot?.categories ?? [];
  const projects = snapshot?.projects ?? [];
  const nothingFound = categories.every(c => c.count === 0) && projects.length === 0;
  const lastIdle = idleLabel(snapshot?.lastPass?.atUtc);
  const fillTone = !disk ? C.accent
    : disk.belowThreshold
      ? (disk.freeBytes < (disk.minFreeGb * 1024 ** 3) / 3 ? C.danger : C.warning)
      : C.accent;
  // Ручная чистка по контракту бэка возможна только при Mode=On (иначе 409
  // mode_not_on): в DryRun и Off кнопка честно недоступна, подпись ведёт к плану
  const cleanAllowed = snapshot?.mode === 'On';

  return (
    <div
      data-testid="hygiene-panel"
      style={{
        flex: 1, minHeight: 0, overflowY: 'auto', boxSizing: 'border-box',
        display: 'flex', flexDirection: 'column', gap: SP.md,
        padding: isMobile ? SP.lg : SP.md,
      }}
    >
      {/* Ошибка действия (скан/план/чистка/режим) — баннер с лекарством */}
      {displayError && (
        <Notice
          tone="danger" icon={AlertTriangle} title={displayError}
          action={displayError.includes('заново')
            ? <Button variant="secondary" size={isMobile ? 'md' : 'sm'} onClick={() => { void doPlan(true); }}>Составить план заново</Button>
            : undefined}
        />
      )}

      {/* ===== Строка состояния: одна линия на первом экране ===== */}
      <div data-testid="hygiene-status" style={{
        display: 'flex', alignItems: 'center', gap: SP.sm,
        ...(st.tone === 'bad'
          ? { background: C.dangerBg, border: `1px solid ${C.dangerBorder}`, borderRadius: R.lg, padding: SP.sm, color: C.dangerText }
          : st.tone === 'warn'
            ? { background: C.warningBg, borderRadius: R.lg, padding: SP.sm, color: C.warningText }
            : { fontSize: FS.xs, color: C.textSecondary }),
      }}>
        {scanning ? <Spinner /> : <StatusDot tone={st.tone} />}
        <span style={{ flex: 1, minWidth: 0, fontSize: isMobile ? FS.sm : FS.xs }}>{st.text}</span>
        {/* Пауза из конфига (S13) панель не отменяет: кнопки «Снять» нет,
            вместо неё — подсказка, что снимается правкой конфига */}
        {paused && snapshot?.pauseSource !== 'config' && (
          <button
            type="button"
            onClick={() => { void removePause(); }}
            style={{
              border: 'none', background: 'none', padding: 0, minHeight: isMobile ? 40 : 24, cursor: 'pointer',
              fontSize: FS.xs, fontWeight: 700, color: 'inherit', textDecoration: 'underline',
              fontFamily: 'inherit', flexShrink: 0,
            }}
          >
            Снять
          </button>
        )}
        {paused && snapshot?.pauseSource === 'config' && (
          <span data-testid="hygiene-pause-config-hint" style={{
            fontSize: FS.xs, fontWeight: 600, color: 'inherit', flexShrink: 0, whiteSpace: 'nowrap',
          }}>
            снимается правкой конфига
          </span>
        )}
      </div>

      {/* ===== Пустое состояние: снимка нет — только приглашение запустить скан ===== */}
      {!snapshot ? (
        <EmptyState
          compact inline
          icon={<HardDrive size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />}
          title="Пока нет данных"
          subtitle="Запустите скан — соберём инвентарь и покажем, сколько места можно освободить."
          action={
            <Button variant="primary" size={isMobile ? 'md' : 'sm'} disabled={scan.running} onClick={startScanAction}>
              <RefreshCw size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              Сканировать
            </Button>
          }
        />
      ) : (
        <>
          {/* ===== Три числа + полоса 4 px ===== */}
          <div data-testid="hygiene-nums" style={{ background: C.bgInset, borderRadius: R.xl, padding: `${SP.sm}px ${SP.md}px` }}>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1.18fr 0.92fr', gap: SP.sm }}>
              <Num
                label="Свободно" testId="hygiene-free-value"
                value={disk ? formatGb(disk.freeBytes) : '—'}
                sub={disk ? `порог ${disk.minFreeGb} ГБ` : 'диск не прочитан'}
                valueColor={disk?.belowThreshold ? C.dangerText : C.textHeading}
              />
              {/* S25: число — то, что реально уберёт план «Почистить» (категории
                  1, 2); под ним — сумма инвентаря, не обещание кнопки: часть
                  категорий чистится ночным проходом или только измеряется */}
              <Num
                label="Освободить"
                testId="hygiene-plan-value"
                value={formatBytes(plan.bytes)}
                sub={`${plan.count} объектов · всего хвостов ${formatBytes(inv.bytes)}`}
              />
              <Num
                label="Проход"
                value={passShort(snapshot.lastPass?.atUtc) ?? '—'}
                // Ручной проход помечаем «вручную» (S15); простой добавляем, если он есть
                sub={snapshot.lastPass?.trigger === 'manual'
                  ? `вручную${lastIdle ? ` · ${lastIdle} назад` : ''}`
                  : (snapshot.lastPass && lastIdle ? `${lastIdle} назад` : 'проходов не было')}
                valueColor={snapshot.lastPass ? C.textHeading : C.textMuted}
              />
            </div>
            {bar && (
              <div
                data-testid="hygiene-bar" role="img" aria-label={bar.ariaLabel}
                style={{ position: 'relative', height: 4, borderRadius: R.max, background: C.track, marginTop: SP.sm }}
              >
                <div
                  data-testid="hygiene-bar-fill"
                  style={{
                    position: 'absolute', left: 0, top: 0, bottom: 0, width: `${bar.fillPct}%`,
                    borderRadius: R.max, background: fillTone,
                  }}
                />
                <div
                  data-testid="hygiene-bar-mark"
                  style={{
                    position: 'absolute', left: `${bar.markPct}%`, top: -2, bottom: -2, width: 2,
                    background: C.textPrimary, borderRadius: 1,
                  }}
                />
              </div>
            )}
          </div>

          {/* ===== Действия: безопасное и опасное — разнесены по смыслу ===== */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm }}>
            <Button
              variant="primary" size={isMobile ? 'md' : 'sm'} fullWidth
              loading={scan.running} disabled={busyPlan || busyClean}
              dataTestId="hygiene-scan-btn"
              onClick={startScanAction}
            >
              <RefreshCw size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              {scanning ? 'Сканируем…' : 'Сканировать'}
            </Button>
            {/* Видимая загрузка построения плана (дефект «Почистить не даёт отклика»):
                пока POST /plan в полёте, кнопка — со спиннером и текстом ожидания */}
            <Button
              variant="ghost" size={isMobile ? 'md' : 'sm'} loading={busyPlan}
              onClick={() => { void doPlan(false); }}
            >
              {/* Иконку на время loading не рисуем: кнопка со спиннером (Button loading)
                  показывала бы сразу спиннер и иконку — ревью 05541a60 минор 5 */}
              {!busyPlan && <FlaskConical size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
              {busyPlan ? 'Составляю план…' : 'Показать план уборки'}
            </Button>
            {/* Опасное действие — отдельный блок через воздух. Подпись подчиняется
                контракту бэка: ручная чистка работает только при Mode=On, поэтому
                в DryRun и Off кнопка недоступна, а подпись ведёт к плану */}
            <div style={{
              border: `1px solid ${C.dangerBorder}`, background: C.dangerBg, borderRadius: R.xl,
              padding: SP.sm, display: 'flex', flexDirection: 'column', gap: SP.sm, marginTop: SP.xs,
            }}>
              <span style={{
                fontSize: FS.xxs, fontWeight: 700, letterSpacing: '0.07em', textTransform: 'uppercase',
                color: C.dangerText,
              }}>
                Опасное действие
              </span>
              {/* Отклик на долгом /plan (дефект 05541a60): пока план составляется,
                  кнопка в состоянии загрузки — «нажал» видно, а не «ничего не
                  происходит»; та же загрузка на время чистки (кнопка за
                  диалогом — там loading несёт ModalActions). busyPlan из disabled
                  убран: Button сам блокируется при loading */}
              <Button
                variant="danger" size={isMobile ? 'md' : 'sm'} fullWidth
                loading={busyPlan || busyClean}
                disabled={busyClean || scanning || !cleanAllowed}
                title={cleanAllowed ? undefined
                  : snapshot.mode === 'DryRun' ? 'В сухом прогоне удаления нет' : 'Уборка выключена'}
                dataTestId="hygiene-clean-btn"
                onClick={() => { if (cleanAllowed) void doPlan(true); }}
              >
                {busyClean ? 'Чищу…' : busyPlan ? 'Составляю план…' : 'Почистить'}
              </Button>
              {busyPlan && (
                // Охват из ответа /plan (ревью 8686bf6c, п.3): «по всем
                // проектам» — только когда сервер сказал scope.kind='all';
                // до первого ответа охват не называем. План строится по
                // снимку инвентаря, а не полным обходом — «ищу по парку»
                // здесь было бы неправдой
                <span data-testid="hygiene-plan-busy-hint" style={{ fontSize: FS.xs, color: C.textSecondary, lineHeight: 1.4 }}>
                  Готовлю план по снимку инвентаря
                  {planScope?.kind === 'all' ? ' по всем проектам'
                    : planScope?.kind === 'whitelist' ? ' в белом списке проектов'
                    : planScope?.kind === 'selected' ? ' в выбранных проектах'
                    : ''}…
                </span>
              )}
              {emptyPlan && (
                // Сервер причину пустого плана не сообщает (ревью 8686bf6c,
                // п.2): текст не приписывает ему «перепроверку»
                <span data-testid="hygiene-empty-plan" style={{ fontSize: FS.xs, color: C.textSecondary, lineHeight: 1.4 }}>
                  Кандидатов нет — удалять нечего
                </span>
              )}
              <span style={{ fontSize: FS.xs, color: C.textSecondary, lineHeight: 1.4 }}>
                {cleanAllowed
                  ? 'Ручная чистка удалит только то, что прошло перепроверку. Ветки останутся — удаляются рабочие каталоги.'
                  : snapshot.mode === 'DryRun'
                    ? 'В сухом прогоне удаления нет — посмотрите план уборки'
                    : 'Уборка выключена — ручная чистка недоступна'}
              </span>
              {/* Ссылка на план рядом с недоступной кнопкой: в сухом прогоне план
                  показывает, что именно удалится при «Вкл» */}
              {!cleanAllowed && snapshot.mode === 'DryRun' && (
                <button
                  type="button"
                  onClick={() => { void doPlan(false); }}
                  style={{
                    border: 'none', background: 'none', padding: 0,
                    minHeight: isMobile ? 40 : 24, alignSelf: 'flex-start',
                    cursor: 'pointer', fontSize: FS.xs, fontWeight: 700,
                    color: C.accent, textDecoration: 'underline', fontFamily: 'inherit',
                  }}
                >
                  Посмотреть план уборки
                </button>
              )}
            </div>
          </div>

          {/* ===== Раскрытие 1: категории хвостов — только чтение ===== */}
          <div data-testid="hygiene-disclosure">
            <DisclosureSection
              title="Категории хвостов"
              meta={`${inv.count} объектов · ${formatBytes(inv.bytes)}`}
              open={open.has('cats')} onToggle={() => toggleOpen('cats')} isMobile={isMobile}
            >
              <div style={{ display: 'flex', flexDirection: 'column' }}>
                {categories.map(cat => {
                  // S25: подпись «кто убирает» — без неё кнопка выглядит сломанной
                  // там, где хвост только измеряется или чистится ночью
                  const note = categoryCleanerNote(cat);
                  return (
                  <div key={cat.id} data-testid={`hygiene-category-${cat.id}`} style={{
                    display: 'flex', alignItems: 'flex-start', gap: SP.sm,
                    padding: `${SP.xs}px 0`, borderTop: `1px dashed ${C.borderLight}`,
                    opacity: categoryCleanable(cat.mode) ? 1 : 0.65,
                  }}>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: FS.sm, color: C.textPrimary, wordBreak: 'break-word' }}>{cat.name}</div>
                      <div style={{ fontFamily: FONT.mono, fontSize: FS.xxs, color: C.textMuted, marginTop: 1 }}>
                        {cat.count} · {sizeText(cat.bytes, cat.sizePrecision)}
                      </div>
                      {note && (
                        // testid без префикса «hygiene-category-»: строки категорий
                        // считаются этим префиксом, подпись в счёт не годится
                        <div data-testid={`hygiene-cat-note-${cat.id}`} style={{
                          fontSize: FS.xxs, color: C.textMuted, marginTop: 1,
                        }}>
                          {note}
                        </div>
                      )}
                    </div>
                    <ModePill mode={cat.mode} />
                  </div>
                  );
                })}
                <div style={{ fontSize: FS.xs, color: C.textMuted, marginTop: SP.xs, lineHeight: 1.4 }}>
                  Строки только читают: план «Почистить» берёт только решения по деревьям
                  (категории 1, 2); остальные хвосты чистятся ночным проходом или только
                  измеряются — подписи в строках объясняют, что именно.
                </div>
              </div>
            </DisclosureSection>
          </div>

          {/* ===== Раскрытие 2: проекты и причины ===== */}
          <div data-testid="hygiene-disclosure">
            <DisclosureSection
              title="Проекты и причины"
              meta={`деревьев ${projects.reduce((s, p) => s + p.trees.length, 0)}`}
              open={open.has('proj')} onToggle={() => toggleOpen('proj')} isMobile={isMobile}
            >
              {nothingFound ? (
                <div style={{ fontSize: FS.sm, color: C.textMuted }}>Хвостов не найдено — чистить нечего</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: SP.xs }}>
                  {projects.map(p => {
                    const candidates = p.trees.filter(t => t.decision !== 'Skip').length;
                    const volume = p.trees.reduce((s, t) => s + t.sizeBytes, 0);
                    const isOpen = expanded.has(p.projectId);
                    return (
                      <div key={p.projectId} data-testid={`hygiene-project-${p.projectId}`} style={{
                        borderTop: `1px dashed ${C.borderLight}`, paddingTop: SP.xs,
                      }}>
                        <button
                          type="button"
                          aria-expanded={isOpen}
                          onClick={() => toggleExpanded(p.projectId)}
                          style={{
                            display: 'flex', alignItems: 'center', gap: SP.sm, width: '100%',
                            padding: `${SP.xs}px 0`, background: 'none', border: 'none',
                            cursor: 'pointer', textAlign: 'left', fontFamily: 'inherit',
                            // Тач-цель на мобиле: строка проекта ниже 40 px не бывает
                            minHeight: isMobile ? 40 : undefined,
                          }}
                        >
                          {isOpen
                            ? <ChevronDown size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} color={C.textMuted} />
                            : <ChevronRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} color={C.textMuted} />}
                          <span style={{ flex: 1, minWidth: 0 }}>
                            <span style={{ display: 'block', fontSize: FS.sm, fontWeight: 700, color: C.textHeading }}>{p.projectName}</span>
                            {p.ownerName && (
                              <span style={{ display: 'block', fontSize: FS.xxs, color: C.textMuted }}>владелец: {p.ownerName}</span>
                            )}
                          </span>
                          <span style={{ ...mono, fontSize: FS.xxs, whiteSpace: isMobile ? 'normal' : 'nowrap', textAlign: 'right' }}>
                            {candidates} из {p.trees.length} · {formatBytes(volume)}
                          </span>
                        </button>
                        {/* Ошибка проекта — плашкой, остальные проекты видны как есть */}
                        {p.error && (
                          <div style={{ padding: `0 0 ${SP.xs}px` }}>
                            <Notice
                              tone="danger" icon={AlertTriangle}
                              title="Список деревьев проекта получить не удалось"
                              action={<Button variant="secondary" size={isMobile ? 'md' : 'sm'} onClick={() => { void refresh(); }}>Повторить</Button>}
                            >
                              {p.error}
                            </Notice>
                          </div>
                        )}
                        {isOpen && !p.error && (
                          <div style={{ padding: `0 0 ${SP.xs}px ${SP.md}px`, display: 'flex', flexDirection: 'column', gap: SP.sm }}>
                            {p.trees.length === 0 && (
                              <div style={{ fontSize: FS.xs, color: C.textMuted }}>Деревьев нет — у проекта чисто</div>
                            )}
                            {p.trees.map((t: HygieneTreeEntry, i: number) => {
                              // Простой рисуем только когда lastActivityUtc есть: у
                              // несуществующего дерева и старых снимков поля нет (S9)
                              const idle = idleLabel(t.lastActivityUtc);
                              return (
                              <div key={`${t.path}-${i}`} data-testid="hygiene-tree" style={{
                                borderTop: `1px solid ${C.borderLight}`, paddingTop: SP.xs, minWidth: 0,
                              }}>
                                <div style={{
                                  fontFamily: FONT.mono, fontSize: FS.xxs, color: C.textPrimary,
                                  whiteSpace: isMobile ? 'normal' : 'nowrap',
                                  overflow: isMobile ? 'visible' : 'hidden',
                                  textOverflow: isMobile ? undefined : 'ellipsis',
                                  wordBreak: isMobile ? 'break-all' : undefined,
                                }}>
                                  {t.path}
                                </div>
                                <div style={{ display: 'flex', gap: SP.sm, flexWrap: 'wrap', marginTop: SP.xxs }}>
                                  {t.head && <span style={{ ...mono, fontSize: FS.xxs }}>ветка: {t.head}</span>}
                                  {idle !== null && (
                                    <span style={{ ...mono, fontSize: FS.xxs }}>простой {idle}</span>
                                  )}
                                  <span style={{ ...mono, fontSize: FS.xxs }}>{sizeText(t.sizeBytes, t.sizePrecision)}</span>
                                </div>
                                {/* Причина решения — обязательная строка: почему дерево не удаляется */}
                                <div data-testid="hygiene-tree-reason" style={{
                                  fontSize: FS.xs, marginTop: SP.xxs, color: decisionTone(t.decision),
                                }}>
                                  {t.decision === 'Skip' ? 'Оставить' : 'Кандидат'}: {t.reason}
                                </div>
                              </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </DisclosureSection>
          </div>

          {/* ===== Раскрытие 3: история — мини-спарклайн и строки проходов ===== */}
          <div data-testid="hygiene-disclosure">
            <DisclosureSection
              title="История"
              meta="за 30 дней"
              open={open.has('hist')} onToggle={() => toggleOpen('hist')} isMobile={isMobile}
            >
              {(() => {
                const max = Math.max(1, ...spark.map(d => d.freed));
                const total = spark.reduce((s, d) => s + d.freed, 0);
                return (
                  <>
                    <div
                      data-testid="hygiene-spark" role="img"
                      aria-label={`Освобождено по дням за 30 дней, всего ${formatBytes(total)}`}
                      style={{
                        display: 'flex', alignItems: 'flex-end', gap: 1, height: 44,
                        borderBottom: `1px solid ${C.borderLight}`,
                      }}
                    >
                      {spark.map((d, i) => (
                        <div
                          key={i}
                          title={`${d.label}: ${formatBytes(d.freed)}`}
                          style={{
                            flex: 1, borderRadius: '1px 1px 0 0',
                            minHeight: 2,
                            height: d.freed > 0 ? Math.max(3, Math.round((d.freed / max) * 40)) : 2,
                            background: d.freed > 0 ? C.accent : C.track,
                          }}
                        />
                      ))}
                    </div>
                    <div style={{
                      display: 'flex', justifyContent: 'space-between', marginTop: SP.xxs,
                      fontFamily: FONT.mono, fontSize: FS.xxs, color: C.textMuted,
                    }}>
                      <span>30 дней назад</span>
                      <span>всего {formatBytes(total)}</span>
                      <span>сегодня</span>
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: SP.xs, marginTop: SP.sm }}>
                      {(history ?? []).length === 0 && (
                        <div style={{ fontSize: FS.xs, color: C.textMuted }}>Проходов ещё не было</div>
                      )}
                      {(history ?? []).slice().reverse().map((p, i) => (
                        <div key={i} data-testid="hygiene-pass" style={{
                          display: 'flex', alignItems: 'center', gap: SP.sm, flexWrap: 'wrap',
                          borderTop: `1px solid ${C.borderLight}`, paddingTop: SP.xs, fontSize: FS.xs, color: C.textSecondary,
                        }}>
                          <span style={{ fontFamily: FONT.mono, fontSize: FS.xxs }}>{formatWhen(p.atUtc)}</span>
                          <span>{triggerLabel(p.trigger)}</span>
                          {/* cleaned — очищенные деревья (артефакты внутри), removed —
                              снесённые деревья: без «очищено» число снятого молчит
                              про очищенные (хвост R-S14-спк) */}
                          <span style={{ ...mono, fontSize: FS.xxs }}>снято {p.removed} · очищено {p.cleaned} · пропущено {p.skipped}</span>
                          <span style={{ ...mono, fontSize: FS.xxs, color: C.successText, marginLeft: isMobile ? 0 : 'auto' }}>
                            {formatBytes(p.freedBytes)}
                          </span>
                          {p.aborted && (
                            <span style={{
                              padding: '1px 8px', borderRadius: R.max, fontSize: FS.xxs, fontWeight: 600,
                              background: C.warningBg, color: C.warningText, whiteSpace: 'nowrap',
                            }}>
                              прерван: {p.aborted}
                            </span>
                          )}
                        </div>
                      ))}
                    </div>
                  </>
                );
              })()}
            </DisclosureSection>
          </div>

          {/* ===== Раскрытие 4: режим уборки ===== */}
          <div data-testid="hygiene-disclosure">
            <DisclosureSection
              title="Режим уборки"
              meta={snapshot.mode === 'On' ? 'Включено' : snapshot.mode === 'DryRun' ? 'Сухой прогон' : 'Уборка выключена'}
              open={open.has('mode')} onToggle={() => toggleOpen('mode')} isMobile={isMobile}
            >
              {/* Enabled=false в конфиге (S13): режим задан конфигом, сегменты
                  выбора неактивны — менять на лету нечего */}
              <SegmentedControl
                value={snapshot.mode}
                options={[
                  { value: 'Off', label: 'Выкл', disabled: snapshot.modeSource === 'disabled' },
                  { value: 'DryRun', label: 'Сухой прогон', disabled: snapshot.modeSource === 'disabled' },
                  { value: 'On', label: 'Вкл', disabled: snapshot.modeSource === 'disabled' },
                ]}
                onChange={v => { void setMode(v); }}
                touch={isMobile}
              />
              {/* Источник режима (S13): из конфига, выбран в панели (кто и когда)
                  или выключен конфигом */}
              {modeSourceLabel(snapshot) !== null && (
                <div data-testid="hygiene-mode-source" style={{ fontSize: FS.xs, color: C.textMuted, marginTop: SP.xs }}>
                  {modeSourceLabel(snapshot)}
                </div>
              )}
              {/* Сброс к конфигу (S13): виден, только когда режим или пауза
                  выбраны в панели — сбрасывать нечего, если источник конфиг */}
              {(snapshot.modeSource === 'panel' || snapshot.pauseSource === 'panel') && (
                <div style={{ marginTop: SP.xs }}>
                  <Button
                    variant="ghost" size={isMobile ? 'md' : 'sm'}
                    loading={busyReset}
                    dataTestId="hygiene-reset-btn"
                    onClick={() => { void resetSettings(); }}
                  >
                    Как в конфиге
                  </Button>
                </div>
              )}
              <div style={{ fontSize: FS.xs, color: C.textSecondary, marginTop: SP.sm }}>
                Следующий проход — {formatWhen(snapshot.nextPass)} · чистятся хвосты режима «авто»
              </div>
              {/* Охват /tmp (S18): чистка ГЛОБАЛЬНАЯ, белый список проектов её не
                  ограничивает — строка, чтобы охват не был сюрпризом. S18-м (минор):
                  формулировка по факту — под снос попадают записи с известными
                  префиксами (тесты, сборки, компоненты продукта) и осиротевшие
                  .NET-диагностические сокеты (мёртвый pid), а не всё содержимое.
                  Бэк до S18 порога не отдавал — тогда строку не рисуем, ничего не угадываем */}
              {snapshot.tmpMaxAgeHours != null && snapshot.mode !== 'Off' && (
                <div data-testid="hygiene-tmp-scope" style={{ fontSize: FS.xs, color: C.textSecondary, marginTop: SP.xs }}>
                  /tmp чистится глобально — не ограничен белым списком проектов; старше{' '}
                  {snapshot.tmpMaxAgeHours} ч удаляются записи с известными префиксами
                  (тесты, сборки, компоненты продукта) и осиротевшие .NET-диагностические
                  сокеты (мёртвый pid) — не всё содержимое
                </div>
              )}
              <div style={{ fontSize: FS.xs, color: C.textMuted, marginTop: SP.xs, lineHeight: 1.4 }}>
                Сухой прогон считает план ночной уборки и ничего не удаляет; ручная чистка
                в этом режиме недоступна — кнопка «Почистить» работает только при «Вкл». Режим
                и пауза сохраняются после перезапуска; пауза из конфига снимается правкой конфига.
              </div>
            </DisclosureSection>
          </div>
        </>
      )}

      {/* ===== Диалог плана: ничего не удаляет ===== */}
      {planDialog && (
        <Modal
          title="План уборки"
          subtitle="Ничего не удалится — только расчёт по каждому дереву"
          width={MODAL_W.wide}
          onClose={() => setPlanDialog(null)}
          footer={<Button variant="primary" size="md" onClick={() => setPlanDialog(null)}>Закрыть</Button>}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm, maxHeight: 420, overflowY: 'auto' }}>
            {planDialog.items.length === 0 && (
              <div style={{ fontSize: FS.sm, color: C.textMuted }}>Кандидатов нет — чистить нечего</div>
            )}
            {planDialog.items.map((it, i) => (
              <div key={i} style={{ borderTop: `1px solid ${C.borderLight}`, paddingTop: SP.sm, minWidth: 0 }}>
                <div style={{
                  fontFamily: FONT.mono, fontSize: FS.sm, color: C.textPrimary,
                  whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                }}>
                  {it.treePath}
                </div>
                <div style={{ fontSize: FS.sm, color: decisionTone(it.action === 'Skip' ? 'Skip' : 'go'), marginTop: SP.xxs }}>
                  {it.action === 'Skip' ? 'Оставить' : it.action === 'RemoveWorktree' ? 'Удалить дерево' : 'Очистить артефакты'}: {it.reason}
                </div>
              </div>
            ))}
          </div>
        </Modal>
      )}

      {/* ===== Подтверждение чистки: что именно исчезнет ===== */}
      {cleanDialog && (
        <Modal
          title="Почистить хвосты?"
          width={MODAL_W.form}
          onClose={() => { if (!busyClean) setCleanDialog(null); }}
          footer={
            <ModalActions
              confirmLabel="Почистить" confirmVariant="danger" cancelLabel="Отмена"
              loading={busyClean}
              // Охват «все проекты» — явное подтверждение: кнопка неактивна,
              // пока не стоит галка (хвост R-S17-д, п.1)
              confirmDisabled={cleanDialog.scope?.kind === 'all' && !allScopeAck}
              onConfirm={() => { void confirmClean(); }}
              onCancel={() => { if (!busyClean) setCleanDialog(null); }}
            />
          }
        >
          {/* Объём (ревью 05541a60 минор 4): оценка «≈» показывается только когда план
              построен по снимку инвентаря (source ≠ 'collect') — панельный снимок при этом
              есть; при плане полным обходом оценка из снимка была бы «≈ 0 Б» при непустом
              плане. Число объектов — из самого плана */}
          <div data-testid="hygiene-clean-volume" style={{ fontSize: FS.sm, color: C.textSecondary }}>
            {cleanDialog.items.length} {cleanDialog.items.length === 1 ? 'дерево' : 'деревьев'}
            {cleanDialog.source !== 'collect' && snapshot ? ` · ≈ ${formatBytes(plan.bytes)}` : ''}
          </div>
          {/* Возраст снимка (ревью 05541a60 минор 6): человек видит, по какому снимку
              построен план — решения на нём заморожены на момент скана */}
          {cleanDialog.source === 'snapshot' && cleanDialog.scannedAt && (
            <div data-testid="hygiene-clean-snapshot-age" style={{ fontSize: FS.xs, color: C.textMuted, marginTop: SP.xs }}>
              План по снимку инвентаря от {formatWhen(cleanDialog.scannedAt)}
            </div>
          )}
          {/* Охват плана (хвост R-S17-д, п.1): план может идти по всему парку —
              человек видит это до чистки, а не после */}
          {cleanDialog.scope && (
            <div data-testid="hygiene-clean-scope" style={{ fontSize: FS.sm, color: C.textSecondary, marginTop: SP.xs }}>
              {cleanDialog.scope.kind === 'all'
                ? `Охват: все проекты (${cleanDialog.scope.projects})`
                : cleanDialog.scope.kind === 'whitelist'
                  ? `Охват: белый список (${cleanDialog.scope.projects})`
                  : `Охват: выбранные проекты (${cleanDialog.scope.projects})`}
            </div>
          )}
          {cleanDialog.scope?.kind === 'all' && (
            <div data-testid="hygiene-clean-scope-warning" style={{
              background: C.warningBg, color: C.warningText, borderRadius: R.lg,
              padding: SP.sm, fontSize: FS.sm, marginTop: SP.sm,
            }}>
              План охватывает весь парк проектов — чистка затронет рабочие каталоги всех проектов сервера.
              <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm, marginTop: SP.sm }}>
                <Checkbox
                  checked={allScopeAck}
                  onChange={setAllScopeAck}
                  ariaLabel="Понимаю: чистка пойдёт по всем проектам"
                />
                <span>Понимаю: чистка пойдёт по всем проектам</span>
              </div>
            </div>
          )}
          <div style={{ fontSize: FS.sm, color: C.textMuted, marginTop: SP.xs }}>
            План охватывает все чистимые хвосты (категории «авто» и «по кнопке»). Удалится только то,
            что прошло перепроверку гейтов перед сносом; ветки остаются — удаляются рабочие каталоги.
          </div>
          {/* .cc-attachments — картинки пропадут из истории чатов, восстановления нет */}
          {cleanDialog.items.some(it => it.treePath.includes('.cc-attachments')) && (
            <div style={{
              background: C.warningBg, color: C.warningText, borderRadius: R.lg,
              padding: SP.sm, fontSize: FS.sm, marginTop: SP.sm,
            }}>
              В плане есть .cc-attachments: картинки пропадут из истории чатов — восстановить их будет нельзя
            </div>
          )}
          <div style={{ display: 'flex', flexDirection: 'column', gap: SP.xs, maxHeight: 240, overflowY: 'auto', marginTop: SP.sm }}>
            {cleanDialog.items.map((it, i) => (
              <div key={i} style={{
                fontFamily: FONT.mono, fontSize: FS.xs, color: C.textSecondary,
                whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
              }}>
                {it.treePath}
              </div>
            ))}
          </div>
        </Modal>
      )}

      {/* ===== Итог чистки ===== */}
      {cleanResult && (
        <Modal
          title="Итог чистки"
          width={MODAL_W.form}
          onClose={() => setCleanResult(null)}
          footer={<Button variant="primary" size="md" onClick={() => setCleanResult(null)}>Закрыть</Button>}
        >
          {/* Честный итог (дефект «Почистить… молчит»): если не удалено ничего —
              прямая строка «Ничего не удалено», а не нули в счётчиках; cleaned —
              очищенные артефакты (дерево живо), поле могло не прийти — Optional */}
          {cleanResult.removed.length === 0 && (cleanResult.cleaned ?? []).length === 0 && (
            <div data-testid="hygiene-clean-nothing" style={{
              fontSize: FS.sm, color: C.warningText, marginBottom: SP.sm,
            }}>
              Ничего не удалено — все объекты пропущены перед сносом{cleanResult.aborted ? '' : ' (причины ниже)'}
            </div>
          )}
          <div style={{ fontSize: FS.base, color: C.textPrimary }}>
            Удалено {cleanResult.removed.length} · очищено {(cleanResult.cleaned ?? []).length} ·{' '}
            <span style={{ ...mono, color: C.successText }}>освобождено {formatBytes(cleanResult.freedBytes)}</span> ·{' '}
            пропущено {cleanResult.skipped.length}
          </div>
          {cleanResult.aborted && (
            <div style={{ fontSize: FS.sm, color: C.warningText, marginTop: SP.sm }}>Прерван: {cleanResult.aborted}</div>
          )}
          {cleanResult.skipped.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: SP.xs, maxHeight: 240, overflowY: 'auto', marginTop: SP.sm }}>
              {cleanResult.skipped.map((s, i) => (
                <div key={i} style={{ fontSize: FS.xs, color: C.textSecondary, minWidth: 0 }}>
                  <span style={{ fontFamily: FONT.mono, wordBreak: 'break-all' }}>{s.path}</span> — {s.reason}
                </div>
              ))}
            </div>
          )}
        </Modal>
      )}
    </div>
  );
}

// Хост слота (S10): в рабочей области панель — тело колонки рельса (остров и
// шапку рисует PanelShell зоны); там, где рельса нет (мобильный вызов WorkspacePage
// с isMobile: true), — та же оболочка fullscreen, что у хаба.
export function HygienePanelHost({ ctx }: { ctx: WorkspacePanelDefCtx }) {
  if (ctx.isMobile) {
    return (
      <Modal
        size="fullscreen"
        title="Гигиена диска"
        onClose={ctx.onClose}
        dataTestId="hygiene-fullscreen"
      >
        <HygienePanel isMobile />
      </Modal>
    );
  }
  return <HygienePanel isMobile={false} />;
}

// Оболочка хаба (HubHeader): окно во весь экран, тело то же.
export function HygieneModal({ onClose }: { onClose: () => void }) {
  const isMobile = useIsMobile();
  return (
    <Modal
      size="fullscreen"
      title="Гигиена диска"
      subtitle="панель администратора"
      onClose={onClose}
    >
      <HygienePanel isMobile={isMobile} />
    </Modal>
  );
}