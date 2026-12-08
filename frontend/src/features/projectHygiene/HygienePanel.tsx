// Панель «Гигиена диска» — четыре блока макета project-hygiene-panel-v1 (§5):
// шапка (диск, режим, пауза, проходы, кнопки), категории хвостов, проекты всех
// владельцев с причинами решений, история освобождённого. Содержимое чатов панель
// не раскрывает — только имя проекта и владельца.
//
// Данные — только из снимка S4 (GET /api/admin/hygiene) и истории
// (GET /api/admin/hygiene/history): живой скан панель не запускает, «Проверить
// сейчас» ставит инвентарь в очередь бэка. Чистка — только через план:
// POST /plan → подтверждение со списком того, что исчезнет → POST /clean;
// план старше часа — 409 plan_stale, панель предлагает составить план заново.

import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import { AlertTriangle, ChevronDown, ChevronRight, FlaskConical, RefreshCw } from 'lucide-react';
import { C, FONT, FS, ISLAND, MODAL_W, R, SP } from '../../lib/design';
import { useIsMobile } from '../../lib/breakpoints';
import { Button, Chip, EmptyState, Modal, ModalActions, Notice, SegmentedControl } from '../../components/ui';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { hygieneApi, hygieneConflictCode } from './api';
import {
  categoryCleanable, categoryModeLabel, formatBytes, formatGb, formatWhen, triggerLabel,
} from './format';
import {
  getHygieneSnapshot, mergeScanResult, setHygieneSnapshot, useHygieneSnapshot,
} from './useHygieneSnapshot';
import type { HygieneCleanResult, HygienePlan, HygienePassRecord, HygieneTreeEntry } from './types';

const GB = 1024 ** 3;

// Остров тела панели: карточка на C.bgCard с тонкой рамкой (макет §5)
const islandStyle: CSSProperties = {
  background: C.bgCard, border: `1px solid ${C.borderLight}`,
  borderRadius: R.xl, padding: SP.md, minWidth: 0,
};

// Заголовок секции острова
const sectionTitle: CSSProperties = {
  fontFamily: FONT.sans, fontSize: FS.base, fontWeight: 700, color: C.textHeading, margin: 0,
};

// Моноширинные числа (объёмы, счётчики)
const mono: CSSProperties = { fontFamily: FONT.mono, fontSize: FS.sm, color: C.textSecondary };

// Пилюля режима категории: «авто» — зелёная, «по кнопке» — синяя,
// «наблюдаем»/«не наша» — приглушённые (макет §5)
function ModePill({ mode }: { mode: string }) {
  const style: CSSProperties = mode === 'Auto'
    ? { background: C.successBg, color: C.successText }
    : mode === 'ByButton'
      ? { background: C.infoBg, color: C.info }
      : { background: C.bgInset, color: C.textMuted };
  return (
    <span style={{
      display: 'inline-block', padding: '2px 8px', borderRadius: R.pill,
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

// Фильтр раскрытых деревьев: кандидат / защищено / ошибка проекта
type TreeFilter = 'candidates' | 'protected' | 'error';

export function HygienePanel() {
  const { snapshot, loading, error, refresh } = useHygieneSnapshot(true);
  const isMobile = useIsMobile();

  // История проходов — отдельный запрос (GET /history), живёт в панели
  const [history, setHistory] = useState<HygienePassRecord[] | null>(null);
  // Диалоги плана и чистки; итог чистки
  const [planDialog, setPlanDialog] = useState<HygienePlan | null>(null);
  const [cleanDialog, setCleanDialog] = useState<HygienePlan | null>(null);
  const [cleanResult, setCleanResult] = useState<HygieneCleanResult | null>(null);
  // Ошибки действий и признак занятости кнопок
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyScan, setBusyScan] = useState(false);
  const [busyPlan, setBusyPlan] = useState(false);
  const [busyClean, setBusyClean] = useState(false);
  // Фильтры проектов
  const [filters, setFilters] = useState<Set<TreeFilter>>(new Set());
  // Раскрытые проекты
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  useEffect(() => {
    let cancelled = false;
    hygieneApi.history(30)
      .then(h => { if (!cancelled) setHistory(h.passes); })
      .catch(() => { if (!cancelled) setHistory([]); });
    return () => { cancelled = true; };
  }, []);

  const scanning = snapshot?.scan?.state === 'running' || busyScan;

  // «Проверить сейчас»: POST /scan → свежий снимок в стор → GET-обновление
  // (режим, диск, история — их в ответе скана нет)
  const doScan = async (): Promise<void> => {
    setBusyScan(true);
    setActionError(null);
    try {
      const r = await hygieneApi.scan();
      setHygieneSnapshot(mergeScanResult(getHygieneSnapshot(), r));
      await refresh();
    } catch (e) {
      const err = e as { body?: { detail?: string }; message?: string } | null;
      setActionError(err?.body?.detail || err?.message || 'Скан не удался — см. логи сервера');
    } finally {
      setBusyScan(false);
    }
  };

  // «Сухой прогон»: план ничего не удаляет — только показывает состав
  const doPlan = async (thenClean: boolean): Promise<void> => {
    setBusyPlan(true);
    setActionError(null);
    try {
      const p = await hygieneApi.plan();
      if (thenClean) setCleanDialog(p); else setPlanDialog(p);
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
    } catch {
      setActionError('Не удалось сменить режим');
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

  const toggleFilter = (f: TreeFilter): void => {
    setFilters(prev => {
      const next = new Set(prev);
      if (next.has(f)) next.delete(f); else next.add(f);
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

  // Дерево видно ли под текущими фильтрами
  const treeVisible = (t: HygieneTreeEntry, hasError: boolean): boolean => {
    if (filters.size === 0) return true;
    if (filters.has('candidates') && t.decision !== 'Skip') return true;
    if (filters.has('protected') && t.decision === 'Skip') return true;
    if (filters.has('error') && hasError) return true;
    return false;
  };

  // Столбчатая диаграмма «освобождено по дням» за 30 дней (макет §5)
  const chart = useMemo(() => {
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

  if (loading && !snapshot) {
    return (
      <div data-testid="hygiene-panel" style={{ display: 'flex', flexDirection: 'column', gap: ISLAND.gap, padding: SP.lg }}>
        {/* Скелетоны первого захода: снимок ещё не прочитан */}
        {[120, 80, 80].map((h, i) => (
          <div key={i} data-testid="hygiene-skeleton" style={{ ...islandStyle, height: h, background: C.bgInset }} />
        ))}
      </div>
    );
  }

  if (error && !snapshot) {
    return (
      <div data-testid="hygiene-panel" style={{ padding: SP.lg }}>
        <Notice tone="danger" icon={AlertTriangle} title="Не удалось прочитать данные гигиены">
          {error}
        </Notice>
        <div style={{ marginTop: SP.md }}>
          <Button variant="secondary" size="sm" onClick={() => { void refresh(); }}>Повторить</Button>
        </div>
      </div>
    );
  }

  const disk = snapshot?.disk ?? null;
  const paused = !!snapshot?.pauseUntil && new Date(snapshot.pauseUntil).getTime() > Date.now();
  const mode = snapshot?.mode ?? 'Off';
  // Полоса диска: масштаб — максимум из свободного и порога с запасом; отметка
  // порога — вертикальная черта. «Занято» не рисуем: бэк S4 отдаёт только
  // свободное место (полного объёма диска в снимке нет).
  const scaleBytes = disk ? Math.max(disk.freeBytes, disk.minFreeGb * GB) * 1.15 : GB;
  const fillPct = disk ? Math.min(100, (disk.freeBytes / scaleBytes) * 100) : 0;
  const markPct = disk ? Math.min(100, (disk.minFreeGb * GB / scaleBytes) * 100) : 0;
  const fillTone = !disk ? C.accent
    : disk.belowThreshold
      ? (disk.freeBytes < (disk.minFreeGb * GB) / 3 ? C.danger : C.warning)
      : C.accent;

  const categories = snapshot?.categories ?? [];
  const projects = snapshot?.projects ?? [];
  const nothingFound = categories.every(c => c.count === 0) && projects.length === 0;

  return (
    <div
      data-testid="hygiene-panel"
      style={{
        display: 'flex', flexDirection: 'column', gap: ISLAND.gap,
        padding: SP.lg, background: C.bgMain, boxSizing: 'border-box', width: '100%',
      }}
    >
      {/* Ошибка действия (план/чистка/режим) — баннер с лекарством */}
      {actionError && (
        <Notice
          tone="danger" icon={AlertTriangle} title={actionError}
          action={actionError.includes('заново')
            ? <Button variant="secondary" size="sm" onClick={() => { void doPlan(true); }}>Составить план заново</Button>
            : undefined}
        />
      )}

      {/* ===== Блок 1: шапка — диск, режим, пауза, проходы, кнопки ===== */}
      <section data-testid="hygiene-disk" style={islandStyle}>
        <h3 style={sectionTitle}>Диск</h3>
        {disk ? (
          <div style={{ marginTop: SP.sm }}>
            {/* Полоса 10px: дорожка, заливка по тону нехватки, отметка порога */}
            <div style={{ position: 'relative', height: 10, borderRadius: R.pill, background: C.track, overflow: 'visible' }}>
              <div style={{
                position: 'absolute', left: 0, top: 0, bottom: 0, width: `${fillPct}%`,
                borderRadius: R.pill, background: fillTone,
              }} />
              <div style={{
                position: 'absolute', left: `${markPct}%`, top: -3, bottom: -3, width: 2,
                background: C.textPrimary, borderRadius: 1,
              }} />
            </div>
            <div style={{ display: 'flex', gap: SP.lg, marginTop: SP.sm, flexWrap: 'wrap' }}>
              <span style={{ ...mono, color: disk.belowThreshold ? C.dangerText : C.textSecondary }}>
                свободно {formatGb(disk.freeBytes)}
              </span>
              <span style={mono}>порог {disk.minFreeGb} ГБ</span>
            </div>
            {disk.belowThreshold && (
              <div style={{ fontSize: FS.sm, color: C.dangerText, marginTop: SP.xs }}>
                Свободного места ниже порога — тревога о диске приходит админам отдельно от уборки
              </div>
            )}
          </div>
        ) : (
          <div style={{ fontSize: FS.sm, color: C.textMuted, marginTop: SP.xs }}>Свободное место не прочитано</div>
        )}

        {/* Режим: пилюля состояния + сегмент-выбор (runtime-оверрайд бэка) */}
        <div style={{ display: 'flex', alignItems: 'center', gap: SP.md, marginTop: SP.md, flexWrap: 'wrap' }}>
          <span style={{
            padding: '2px 10px', borderRadius: R.pill, fontSize: FS.xs, fontWeight: 600, whiteSpace: 'nowrap',
            ...(mode === 'On'
              ? { background: C.successBg, color: C.successText }
              : mode === 'DryRun'
                ? { background: C.infoBg, color: C.info }
                : { background: C.bgInset, color: C.textMuted }),
          }}>
            {mode === 'On' ? 'Включено' : mode === 'DryRun' ? 'Сухой прогон' : 'Выключено'}
          </span>
          <div style={{ flex: 1, minWidth: 220 }}>
            <SegmentedControl
              value={mode}
              options={[
                { value: 'Off', label: 'Выкл' },
                { value: 'DryRun', label: 'Сухой прогон' },
                { value: 'On', label: 'Вкл' },
              ]}
              onChange={v => { void setMode(v); }}
              touch={isMobile}
            />
          </div>
        </div>

        {/* Пауза: видна, но в v1 не ставится из панели — только снимается */}
        {paused && (
          <div style={{ marginTop: SP.md }}>
            <Notice tone="warning" icon={AlertTriangle} title={`Уборка на паузе до ${formatWhen(snapshot?.pauseUntil)} — в ночь ничего не удалится`}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: SP.sm }}>
                Пауза до {formatWhen(snapshot?.pauseUntil)}
                <Button variant="ghost" size="sm" onClick={() => { void removePause(); }}>Снять паузу</Button>
              </span>
            </Notice>
          </div>
        )}

        {/* Проходы: последний и следующий */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: SP.xxs, marginTop: SP.md, fontSize: FS.sm, color: C.textSecondary }}>
          <div>
            Последний проход —{' '}
            {snapshot?.lastPass
              ? <span>
                  {formatWhen(snapshot.lastPass.atUtc)} · {triggerLabel(snapshot.lastPass.trigger)} ·{' '}
                  <span style={{ ...mono, color: C.successText }}>освобождено {formatBytes(snapshot.lastPass.freedBytes)}</span>
                </span>
              : 'ещё не было'}
          </div>
          <div>
            Следующий проход — {formatWhen(snapshot?.nextPass)} · чистятся хвосты режима «авто»
          </div>
        </div>

        {/* Кнопки: пока идёт проверка — спиннер и блокировка */}
        <div style={{ display: 'flex', gap: SP.sm, marginTop: SP.md, flexWrap: 'wrap' }}>
          {scanning ? (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: SP.sm, fontSize: FS.sm, color: C.textSecondary }}>
              <span style={{
                width: 14, height: 14, borderRadius: R.full, flexShrink: 0,
                border: `2px solid ${C.track}`, borderTopColor: C.accent,
                animation: 'cc-spin 0.8s linear infinite',
              }} />
              Проверяем…
            </span>
          ) : (
            <>
              <Button
                variant="secondary" size={isMobile ? 'md' : 'sm'} fullWidth={isMobile}
                disabled={busyPlan || busyClean}
                onClick={() => { void doScan(); }}
              >
                <RefreshCw size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                Проверить сейчас
              </Button>
              <Button
                variant="primary" size={isMobile ? 'md' : 'sm'} fullWidth={isMobile}
                disabled={busyPlan || busyClean}
                onClick={() => { void doPlan(false); }}
              >
                <FlaskConical size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                Сухой прогон
              </Button>
            </>
          )}
        </div>
      </section>

      {/* ===== Блок 2: категории хвостов ===== */}
      <section data-testid="hygiene-categories" style={islandStyle}>
        <h3 style={sectionTitle}>Категории хвостов</h3>
        {isMobile ? (
          // Мобила: таблица не помещается — строка становится карточкой
          <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm, marginTop: SP.sm }}>
            {categories.map(cat => (
              <div key={cat.id} data-testid={`hygiene-category-${cat.id}`} style={{
                background: C.bgPanel, border: `1px solid ${C.borderLight}`,
                borderRadius: R.lg, padding: SP.md,
                opacity: categoryCleanable(cat.mode) ? 1 : 0.65,
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm }}>
                  <span style={{ flex: 1, minWidth: 0, fontSize: FS.base, fontWeight: 600, color: C.textHeading }}>{cat.name}</span>
                  <ModePill mode={cat.mode} />
                </div>
                <div style={{ ...mono, marginTop: SP.xs }}>{cat.count} · {sizeText(cat.bytes, cat.sizePrecision)}</div>
                {categoryCleanable(cat.mode) && (
                  <div style={{ marginTop: SP.sm }}>
                    <Button
                      variant="secondary" size="md" fullWidth
                      dataTestId="hygiene-clean-btn"
                      disabled={busyPlan || busyClean || scanning}
                      onClick={() => { void doPlan(true); }}
                    >
                      Почистить
                    </Button>
                  </div>
                )}
              </div>
            ))}
          </div>
        ) : (
          <table style={{ width: '100%', borderCollapse: 'collapse', marginTop: SP.sm, fontSize: FS.base }}>
            <thead>
              <tr style={{ textAlign: 'left', color: C.textMuted, fontSize: FS.xs }}>
                <th style={{ padding: '4px 8px', fontWeight: 600 }}>Категория</th>
                <th style={{ padding: '4px 8px', fontWeight: 600, textAlign: 'right' }}>Число</th>
                <th style={{ padding: '4px 8px', fontWeight: 600, textAlign: 'right' }}>Объём</th>
                <th style={{ padding: '4px 8px', fontWeight: 600 }}>Режим</th>
                <th style={{ padding: '4px 8px' }} />
              </tr>
            </thead>
            <tbody>
              {categories.map(cat => (
                <tr key={cat.id} data-testid={`hygiene-category-${cat.id}`} style={{
                  borderTop: `1px solid ${C.borderLight}`,
                  opacity: categoryCleanable(cat.mode) ? 1 : 0.65,
                }}>
                  <td style={{ padding: '6px 8px', color: categoryCleanable(cat.mode) ? C.textPrimary : C.textMuted }}>{cat.name}</td>
                  <td style={{ ...mono, padding: '6px 8px', textAlign: 'right' }}>{cat.count}</td>
                  <td style={{ ...mono, padding: '6px 8px', textAlign: 'right' }}>{sizeText(cat.bytes, cat.sizePrecision)}</td>
                  <td style={{ padding: '6px 8px' }}><ModePill mode={cat.mode} /></td>
                  <td style={{ padding: '6px 8px', textAlign: 'right' }}>
                    {categoryCleanable(cat.mode) && (
                      <Button
                        variant="secondary" size="sm"
                        dataTestId="hygiene-clean-btn"
                        disabled={busyPlan || busyClean || scanning}
                        onClick={() => { void doPlan(true); }}
                      >
                        Почистить
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      {/* ===== Блок 3: проекты всех владельцев ===== */}
      <section data-testid="hygiene-projects" style={islandStyle}>
        <h3 style={sectionTitle}>Проекты</h3>
        {/* Фильтры раскрытых деревьев: кандидат / защищено / ошибка */}
        <div style={{ display: 'flex', gap: SP.xs, marginTop: SP.sm, flexWrap: isMobile ? 'nowrap' : 'wrap', overflowX: isMobile ? 'auto' : undefined }}>
          {/* Тач-цели на мобиле ≥ 40: у toggle-чипа touch на размер не влияет —
              работают large + minHeight (образец NotesPage.tsx:451) */}
          <Chip variant="toggle" selected={filters.has('candidates')} onClick={() => toggleFilter('candidates')} large={isMobile} minHeight={isMobile ? 40 : undefined}>кандидаты</Chip>
          <Chip variant="toggle" selected={filters.has('protected')} onClick={() => toggleFilter('protected')} large={isMobile} minHeight={isMobile ? 40 : undefined}>защищено</Chip>
          <Chip variant="toggle" selected={filters.has('error')} onClick={() => toggleFilter('error')} large={isMobile} minHeight={isMobile ? 40 : undefined}>ошибка</Chip>
        </div>

        {nothingFound ? (
          <EmptyState
            compact inline
            icon={<span aria-hidden>🧹</span>}
            title="Хвостов не найдено"
            subtitle="Чистить нечего — инвентарь пуст. «Проверить сейчас» соберёт первый снимок."
          />
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: SP.xs, marginTop: SP.sm }}>
            {projects.map(p => {
              const candidates = p.trees.filter(t => t.decision !== 'Skip').length;
              const protectedCount = p.trees.length - candidates;
              const volume = p.trees.reduce((s, t) => s + t.sizeBytes, 0);
              const isOpen = expanded.has(p.projectId);
              const visibleTrees = p.trees.filter(t => treeVisible(t, !!p.error));
              return (
                <div key={p.projectId} data-testid={`hygiene-project-${p.projectId}`} style={{
                  border: `1px solid ${C.borderLight}`, borderRadius: R.lg, background: C.bgPanel,
                }}>
                  <button
                    type="button"
                    aria-expanded={isOpen}
                    onClick={() => toggleExpanded(p.projectId)}
                    style={{
                      display: 'flex', alignItems: 'center', gap: SP.sm, width: '100%',
                      padding: `${SP.sm}px ${SP.md}px`, background: 'none', border: 'none',
                      cursor: 'pointer', textAlign: 'left', fontFamily: 'inherit',
                    }}
                  >
                    {isOpen
                      ? <ChevronDown size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} color={C.textMuted} />
                      : <ChevronRight size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} color={C.textMuted} />}
                    <span style={{ flex: 1, minWidth: 0 }}>
                      <span style={{ display: 'block', fontSize: FS.md, fontWeight: 700, color: C.textHeading }}>{p.projectName}</span>
                      {p.ownerName && (
                        <span style={{ display: 'block', fontSize: FS.xs, color: C.textMuted }}>владелец: {p.ownerName}</span>
                      )}
                    </span>
                    <span style={{ ...mono, whiteSpace: isMobile ? 'normal' : 'nowrap', textAlign: 'right' }}>
                      деревьев {p.trees.length} · кандидатов {candidates} · защищено {protectedCount} · {formatBytes(volume)}
                    </span>
                  </button>
                  {/* Ошибка проекта — плашкой, остальные проекты видны как есть */}
                  {p.error && (
                    <div style={{ padding: `0 ${SP.md}px ${SP.sm}px` }}>
                      <Notice
                        tone="danger" icon={AlertTriangle}
                        title="Список деревьев проекта получить не удалось"
                        action={<Button variant="secondary" size="sm" onClick={() => { void refresh(); }}>Повторить</Button>}
                      >
                        {p.error}
                      </Notice>
                    </div>
                  )}
                  {isOpen && !p.error && (
                    <div style={{ padding: `0 ${SP.md}px ${SP.sm}px`, display: 'flex', flexDirection: 'column', gap: SP.sm }}>
                      {visibleTrees.length === 0 && (
                        <div style={{ fontSize: FS.sm, color: C.textMuted }}>Под фильтром деревьев нет</div>
                      )}
                      {visibleTrees.map((t, i) => (
                        <div key={`${t.path}-${i}`} data-testid="hygiene-tree" style={{
                          borderTop: `1px solid ${C.borderLight}`, paddingTop: SP.sm, minWidth: 0,
                        }}>
                          <div style={{
                            fontFamily: FONT.mono, fontSize: FS.sm, color: C.textPrimary,
                            whiteSpace: isMobile ? 'normal' : 'nowrap',
                            overflow: isMobile ? 'visible' : 'hidden',
                            textOverflow: isMobile ? undefined : 'ellipsis',
                            wordBreak: isMobile ? 'break-all' : undefined,
                          }}>
                            {t.path}
                          </div>
                          <div style={{ display: 'flex', gap: SP.md, flexWrap: 'wrap', marginTop: SP.xxs }}>
                            {t.head && <span style={{ ...mono, fontSize: FS.xs }}>ветка: {t.head}</span>}
                            <span style={{ ...mono, fontSize: FS.xs }}>{sizeText(t.sizeBytes, t.sizePrecision)}</span>
                          </div>
                          {/* Причина решения — обязательная строка: почему дерево не удаляется */}
                          <div data-testid="hygiene-tree-reason" style={{
                            fontSize: FS.sm, marginTop: SP.xxs, color: decisionTone(t.decision),
                          }}>
                            {t.decision === 'Skip' ? 'Оставить' : 'Кандидат'}: {t.reason}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* ===== Блок 4: история — освобождено по дням и список проходов ===== */}
      <section data-testid="hygiene-history" style={islandStyle}>
        <h3 style={sectionTitle}>История за 30 дней</h3>
        {/* Столбчатая диаграмма: дни без освобождения — короткие чёрточки дорожки */}
        <svg
          data-testid="hygiene-chart"
          viewBox="0 0 600 110"
          preserveAspectRatio="none"
          style={{ width: '100%', height: 110, marginTop: SP.sm, display: 'block' }}
          role="img"
          aria-label="Освобождено по дням за 30 дней"
        >
          {[0.25, 0.5, 0.75].map(f => (
            <line key={f} x1={0} x2={600} y1={90 - f * 80} y2={90 - f * 80} stroke={C.borderLight} strokeWidth={1} />
          ))}
          {chart.map((d, i) => {
            const max = Math.max(1, ...chart.map(x => x.freed));
            const h = d.freed > 0 ? Math.max(2, (d.freed / max) * 80) : 2;
            const w = 600 / chart.length;
            return (
              <rect
                key={i}
                x={i * w + 1}
                y={90 - h}
                width={Math.max(1, w - 2)}
                height={h}
                rx={1}
                fill={d.freed > 0 ? C.accent : C.track}
              >
                <title>{`${d.label}: ${formatBytes(d.freed)}`}</title>
              </rect>
            );
          })}
          <line x1={0} x2={600} y1={90} y2={90} stroke={C.borderLight} strokeWidth={1} />
          <text x={0} y={104} fontSize={FS.xxs} fontFamily={FONT.mono} fill={C.textMuted}>{chart[0]?.label}</text>
          <text x={600} y={104} fontSize={FS.xxs} fontFamily={FONT.mono} fill={C.textMuted} textAnchor="end">{chart[chart.length - 1]?.label}</text>
        </svg>

        {/* Список проходов */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: SP.xs, marginTop: SP.sm }}>
          {(history ?? []).length === 0 && (
            <div style={{ fontSize: FS.sm, color: C.textMuted }}>Проходов ещё не было</div>
          )}
          {(history ?? []).slice().reverse().map((p, i) => (
            <div key={i} data-testid="hygiene-pass" style={{
              display: 'flex', alignItems: 'center', gap: SP.md, flexWrap: 'wrap',
              borderTop: `1px solid ${C.borderLight}`, paddingTop: SP.xs, fontSize: FS.sm, color: C.textSecondary,
            }}>
              <span>{formatWhen(p.atUtc)}</span>
              <span>{triggerLabel(p.trigger)}</span>
              <span style={mono}>снято {p.removed} · очищено {p.cleaned} · пропущено {p.skipped}</span>
              <span style={{ ...mono, color: C.successText, marginLeft: isMobile ? 0 : 'auto' }}>
                {formatBytes(p.freedBytes)}
              </span>
              {p.aborted && (
                <span style={{
                  padding: '1px 8px', borderRadius: R.pill, fontSize: FS.xs, fontWeight: 600,
                  background: C.warningBg, color: C.warningText, whiteSpace: 'nowrap',
                }}>
                  прерван: {p.aborted}
                </span>
              )}
            </div>
          ))}
        </div>
      </section>

      {/* ===== Диалог сухого прогона: план ничего не удаляет ===== */}
      {planDialog && (
        <Modal
          title="Сухой прогон: план уборки"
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
              onConfirm={() => { void confirmClean(); }}
              onCancel={() => { if (!busyClean) setCleanDialog(null); }}
            />
          }
        >
          {/* Объём в диалоге не показываем: план (POST /plan) несёт пути и решения,
              но не размеры — врать цифрой нельзя */}
          <div style={{ fontSize: FS.sm, color: C.textSecondary }}>
            {cleanDialog.items.length} деревьев
          </div>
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
          <div style={{ fontSize: FS.base, color: C.textPrimary }}>
            Удалено {cleanResult.removed.length} ·{' '}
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

// Обёртка слота: окно во весь экран (макет §1). Тело панели само держит отступы —
// у fullscreen-модалки тело без полей.
export function HygieneModal({ onClose }: { onClose: () => void }) {
  return (
    <Modal
      size="fullscreen"
      title="Гигиена диска"
      subtitle="панель администратора"
      onClose={onClose}
    >
      <HygienePanel />
    </Modal>
  );
}

