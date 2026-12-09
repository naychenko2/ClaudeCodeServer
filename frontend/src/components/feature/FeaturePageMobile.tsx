// Мобильная страница фичи (П3 · docs/mockups/mobile-redesign/screens-project.md,
// экраны `feature`/`fsteps`/`fdecisions`/`fmockups`/`fevents`).
//
// Пять вкладок — чипы в ряду с прокруткой (Сводка · Шаги · Решения · Макеты · События):
// в 328 px сегментами не влезают, чипы прокручиваются внутри ряда. Смена вкладки не
// растит стек навигации: выбрнная вкладка — локальное состояние (страница не
// размонтируется, пока открыта: FeatureCenter держит её соседом центра), «назад» с любой
// вкладки ведёт туда, откуда пришли.
//
// Данные — из того же стора, что и у десктопа (useFeaturePage): run + brief + events +
// mockups. Фронт ничего не пересчитывает: формулировки — eventPhrase/briefNowText/
// stageLabel, срок и прогресс — headerModel (buildFeatureHeaderModel, один форматтер с
// героем десктопа).
//
// «Ждёт вас» — плашка с двумя кнопками во всю ширину (minHeight 40): главная шлёт то же
// решение, что десктоп (мерж — диалог мержа; ожидание — чат тревоги), вторая — «Открыть
// чат» фичи. Конкурентность (постановка П3): двойной тап — одно решение (блокировка-ref,
// сбрасывается при смене фичи); ответ после смены фичи не применяется (сверка featureId);
// ошибка — плашка остаётся, тост-ошибка (его сам шлёт openChatById).

import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Flag, Gavel, Info, LayoutTemplate, ListTodo, RotateCw } from 'lucide-react';
import { C, R, FS, SP, FONT, TB } from '../../lib/design';
import { ICON_SIZE, ICON_STROKE } from '../ui/icons';
import { Button } from '../ui/Button';
import { EmptyState } from '../ui/EmptyState';
import { Notice } from '../ui/Notice';
import { Chip } from '../ui/Chip';
import { StatusTag, type FeatureRunTag } from './FeatureStatusTag';
import { FeatureEventsTab, eventPhrase } from './FeatureEventsTab';
import { MockupStatusChip } from './FeatureMockups';
import { mainHtmlFile } from '../../lib/mockupVersions';
import { briefNowText, briefActiveView, dativeName } from './FeatureBriefModel';
// (planTasks — локальный порядок «Плана»; allFeatureTasks из FeatureTasksTab сюда не зовём:
// он включает эпик, а план шагов его не содержит.)
import { stageLabel } from './FeatureStatsBits';
import { hhmm, dateOnly } from '../chat/feature/featureTime';
import { ensurePersonasLoaded, getPersonaById, usePersonasVersion } from '../../lib/personas';
import { useNow } from '../../lib/useNow';
import { openChatById } from '../../lib/openChat';
import { openTaskInSection } from '../../lib/tasks';
import { plural } from '../../lib/plural';
import { recordFeatureReturn } from '../../lib/featureBackNav';
import type { FeaturePageState, FeatureBrief, FeatureAsk } from '../../lib/featurePage';
import type { FeatureHeaderModel } from './FeaturePageHeroModel';
import type { FeaturePage as FeaturePageData } from '../../types/featureIndex';
import type { FeatureRun, FeatureTask } from '../../types/featureRun';

// Вкладки — в порядке спеки (screens-project.md:153-157).
export type FeatureMobileTab = 'summary' | 'steps' | 'decisions' | 'mockups' | 'events';

const MOBILE_TABS: readonly { value: FeatureMobileTab; label: string }[] = [
  { value: 'summary', label: 'Сводка' },
  { value: 'steps', label: 'Шаги' },
  { value: 'decisions', label: 'Решения' },
  { value: 'mockups', label: 'Макеты' },
  { value: 'events', label: 'События' },
];

// Ряд чипов прокручивается БЕЗ полосы (тот же класс-инжект, что у FeaturePageTabs).
const NO_SB_CLASS = 'cc-feature-mobile-chips';
if (typeof document !== 'undefined' && !document.getElementById('cc-feature-mobile-chips-style')) {
  const el = document.createElement('style');
  el.id = 'cc-feature-mobile-chips-style';
  el.textContent =
    `.${NO_SB_CLASS}::-webkit-scrollbar{display:none;}` +
    `.${NO_SB_CLASS}{scrollbar-width:none;}`;
  document.head.appendChild(el);
}

// Порядок задач «Плана» — по конвейеру (разрез → план → шаги → ревью → проверка →
// финал → мерж); эпик — не шаг, в план не входит.
function planTasks(run: FeatureRun): FeatureTask[] {
  return [
    ...(run.cut ?? []),
    ...(run.plan ?? []),
    ...(run.steps ?? []),
    ...(run.reviews ?? []),
    ...(run.qa ?? []),
    ...(run.final ? [run.final] : []),
    ...(run.merge ? [run.merge] : []),
  ];
}

// Слово состояния шага (строка 56, правая колонка): одно слово вместо тега — лента
// шагов не должна compete с тегом состояния страницы.
function taskStateWord(t: FeatureTask): string {
  if (t.status === 'done') return 'принято';
  if (t.awaitingHumanSince) return 'ждёт вас';
  if (t.status === 'inProgress') return 'в работе';
  return 'не начат';
}

// Решения — вердикты ленты (принято/принято с замечаниями/возврат): что решили,
// кто и когда, что отвергли (reason возврата).
const DECISION_KINDS: ReadonlySet<string> = new Set(['accepted', 'accepted_with_remarks', 'returned']);

export interface FeaturePageMobileProps {
  featureId: string;
  title: string;
  // Состояние страницы целиком: чипы видны во всех состояниях (спека §«Фича · сводка»).
  page: FeaturePageState;
  // Общая модель шапки (срок, прогресс, строка «N из M») — тот же источник, что у десктопа.
  headerModel: FeatureHeaderModel;
  tag: FeatureRunTag | null;
  // Вторая кнопка плашки «Ждёт вас» («Открыть чат» фичи); сам id чата в шапке 56
  // использует FeaturePage — сюда не нужен.
  onOpenKeyChat?: () => void;
  onOpenFile?: (path: string, opts?: { taskId?: string; branch?: string }) => void;
  // «Ответить …» — то же решение, что десктоп: чат тревоги (wait) или диалог мержа.
  onAnswerAsk?: () => void;
  onRetry: () => void;
}

export function FeaturePageMobile({
  featureId, title, page, headerModel, tag,
  onOpenKeyChat, onOpenFile, onAnswerAsk, onRetry,
}: FeaturePageMobileProps) {
  // Выбранная вкладка — локальное состояние: смена не растит стек навигации и не
  // трогает DOM-роутинг; страница не размонтируется, пока открыта.
  const [tab, setTab] = useState<FeatureMobileTab>('summary');

  usePersonasVersion();
  useEffect(() => { void ensurePersonasLoaded(); }, []);

  const data: FeaturePageData | null = page.status === 'ok' ? page.page : null;
  const run = data?.run ?? null;
  const brief: FeatureBrief | null = data?.brief ?? null;
  // «Сейчас» — живое время через useNow (механизм проекта, lib/useNow): Date.now()
  // в ренере флагует react-hooks/purity; формулировки «Сейчас» обновляются раз в минуту.
  const nowMs = useNow(60_000);
  const nameOf = (id: string) => getPersonaById(id)?.name ?? '';

  // === Конкурентность «Ждёт вас» (постановка П3) ===
  // Блокировка двойного тапа: state батчится (два тапа в одном тике оба видят
  // false), ref — нет. Сброс — когда решение завершилось ИЛИ фича сменилась
  // (ответ старой фичи не применяется: сверка featureId).
  const decideInFlight = useRef(false);
  const lastFid = useRef(featureId);
  // Сброс при смене фичи — в эффекте: чтение и запись ref в рендере флагует
  // react-hooks/refs. Висящее решение старой фичи не блокирует тап новой.
  useEffect(() => {
    lastFid.current = featureId;
    decideInFlight.current = false;
  }, [featureId]);
  const ask = brief?.ask ?? null;
  const askChat = ask?.sessionId ?? null;
  const askName = ask?.personaId ? nameOf(ask.personaId) : null;
  const waiting = brief != null && (brief.kind === 'waiting_you' || ask != null);

  const onDecide = async () => {
    if (decideInFlight.current) return;
    decideInFlight.current = true;
    const fid = featureId;
    try {
      // То же решение, что десктоп: мерж — диалог мержа, ожидание — чат тревоги.
      if (ask?.source === 'merge') {
        onAnswerAsk?.();
      } else if (askChat) {
        recordFeatureReturn(fid, { kind: 'chat', id: askChat }, title);
        await openChatById(askChat);
      }
    } finally {
      // Устаревшее: фича сменилась, пока решение в полёте — состояние не трогаем
      // (блокировку сбросит сверка при рендере новой фичи).
      if (lastFid.current === fid) decideInFlight.current = false;
    }
  };

  // Переход в задачу шага: точка возврата к фиче + открытие в разделе «Задачи».
  const openTask = (t: FeatureTask) => {
    recordFeatureReturn(featureId, { kind: 'task', id: t.id }, title);
    openTaskInSection({ id: t.id, projectId: t.projectId ?? undefined });
  };

  // === Чипы вкладок ===
  const chips = (
    <div
      data-testid="feature-mobile-chips"
      className={NO_SB_CLASS}
      role="group"
      aria-label="Вкладки фичи"
      style={{
        position: 'sticky', top: -SP.lg, zIndex: 1,
        display: 'flex', alignItems: 'center', gap: SP.xs,
        overflowX: 'auto', overscrollBehaviorX: 'contain',
        margin: `0 -${SP.lg}px`, padding: `${SP.sm}px ${SP.lg}px`,
        background: C.bgCard, borderBottom: `1px solid ${C.borderLight}`,
        flexShrink: 0,
      }}
    >
      {MOBILE_TABS.map(t => (
        <Chip
          key={t.value}
          variant="toggle"
          selected={tab === t.value}
          isMobile
          ariaPressed={tab === t.value}
          onClick={() => setTab(t.value)}
        >
          {t.label}
        </Chip>
      ))}
    </div>
  );

  // === Состояния (спека: загрузка — скелеты, ошибка — «Повторить», вкладки видны везде) ===
  // Прокрутка одна — внешняя (тело страницы в FeaturePage: overflow auto); чипы липнут
  // к ней (sticky), собственным скролл-контекстом не являются.
  if (page.status === 'loading') {
    return (
      <div style={{ display: 'flex', flexDirection: 'column' }}>
        {chips}
        <div data-testid="feature-mobile-skeleton" style={{ padding: `${SP.md}px 0`, display: 'flex', flexDirection: 'column', gap: SP.sm }}>
          {[0, 1, 2].map(i => (
            <div key={i} className="cc-feature-page-skeleton" style={{ height: 96, borderRadius: R.lg, background: C.bgSelected }} />
          ))}
        </div>
      </div>
    );
  }

  if (page.status === 'error') {
    return (
      <div style={{ display: 'flex', flexDirection: 'column' }}>
        {chips}
        <div style={{ padding: `${SP.md}px 0` }}>
          <Notice
            tone="danger"
            icon={AlertTriangle}
            title="Не загрузилось"
            action={
              <Button size="xs" variant="ghost" dataTestId="feature-mobile-retry"
                style={{ background: C.bgWhite, minHeight: TB.iconHitMobile }} onClick={onRetry}>
                <RotateCw size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                Повторить
              </Button>
            }
          >
            Сервер не ответил; список и чаты работают как обычно.
          </Notice>
        </div>
      </div>
    );
  }

  if (!data || !run) return null;

  // Пусто — фича без плана: ни задач, ни событий, ни сводки.
  const tasks = planTasks(run);
  const events = data.events ?? [];
  if (tasks.length === 0 && events.length === 0 && brief == null) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column' }}>
        {chips}
        <div style={{ padding: `${SP.md}px 0` }}>
          <EmptyState
            compact inline
            icon={<Flag size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />}
            title="Фича только заведена"
            subtitle="Руководитель разбирает бриф — шаги и сроки появятся после плана."
          />
        </div>
      </div>
    );
  }

  // === Содержимое вкладки ===
  let content;
  if (tab === 'summary') {
    content = <SummaryTab
      data={data} brief={brief} headerModel={headerModel} tag={tag}
      waiting={waiting} ask={ask} askName={askName}
      onDecide={onDecide} onOpenKeyChat={onOpenKeyChat}
      onOpenEvents={() => setTab('events')}
      onOpenCounters={() => setTab('decisions')}
      nowMs={nowMs} nameOf={nameOf}
    />;
  } else if (tab === 'steps') {
    content = (
      <div data-testid="feature-mobile-steps" style={{ display: 'flex', flexDirection: 'column' }}>
        {tasks.length > 0 && (
          <div style={{ fontSize: FS.xs, fontWeight: 600, letterSpacing: 0.4, textTransform: 'uppercase', color: C.textMuted, padding: `${SP.sm}px 0` }}>
            {`План · ${tasks.length} ${plural(tasks.length, 'шаг', 'шага', 'шагов')}`}
          </div>
        )}
        {tasks.length === 0 ? (
          <EmptyState compact inline icon={<ListTodo size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />} title="Шагов пока нет" subtitle="План разбирает куратор — шаги встанут сюда сразу при разборе." />
        ) : tasks.map(t => (
          <button
            key={t.id}
            type="button"
            data-testid="feature-mobile-step-row"
            onClick={() => openTask(t)}
            style={{
              appearance: 'none', background: 'transparent', border: 'none',
              borderBottom: `1px solid ${C.borderLight}`,
              display: 'flex', alignItems: 'center', gap: SP.sm,
              minHeight: 56, padding: `${SP.sm}px 0`, textAlign: 'left',
              cursor: 'pointer', fontFamily: FONT.sans, width: '100%',
            }}
          >
            <span style={{
              flexShrink: 0, minWidth: 34, textAlign: 'center',
              padding: '2px 6px', borderRadius: R.sm,
              background: C.bgInset, color: C.textSecondary,
              fontFamily: FONT.mono, fontSize: FS.xs, fontWeight: 700,
            }}>
              {t.stepRef ?? t.role ?? '—'}
            </span>
            <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
              <span style={{ fontSize: FS.base, color: C.textHeading, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{t.title}</span>
              <span style={{ fontSize: FS.sm, color: C.textSecondary, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {/* nameOf при пустом сторе персон даёт '' — фолбэк через ||, не ??:
                    пустая строка не должна съедать подпись. */}
                {(t.personaId ? nameOf(t.personaId) : '') || 'без исполнителя'}
              </span>
            </span>
            <span style={{ flexShrink: 0, fontSize: FS.sm, color: C.textSecondary }}>{taskStateWord(t)}</span>
          </button>
        ))}
      </div>
    );
  } else if (tab === 'decisions') {
    const decisions = events.filter(e => DECISION_KINDS.has(e.kind));
    content = (
      <div data-testid="feature-mobile-decisions" style={{ display: 'flex', flexDirection: 'column', gap: SP.sm, paddingTop: SP.sm }}>
        {decisions.length === 0 ? (
          <EmptyState compact inline icon={<Gavel size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />} title="Решений пока нет" subtitle="Принятые развилки фичи соберутся здесь с тем, что отвергли." />
        ) : decisions.map((e, i) => (
          <div key={`${e.taskId}-${e.kind}-${i}`} data-testid="feature-mobile-decision-card" style={{
            background: C.bgCard, border: `1px solid ${C.borderLight}`, borderRadius: R.lg,
            padding: SP.md, display: 'flex', flexDirection: 'column', gap: SP.xxs,
          }}>
            <span style={{ fontSize: FS.base, fontWeight: 600, color: C.textHeading }}>{eventPhrase(e)}</span>
            <span style={{ fontSize: FS.sm, color: C.textSecondary }}>
              {(e.personaId ? nameOf(e.personaId) : '') || '—'} · {dateOnly(e.at) ?? ''}{hhmm(e.at) ? ` ${hhmm(e.at)}` : ''}
            </span>
            {e.reason && <span style={{ fontSize: FS.sm, color: C.textMuted, lineHeight: 1.4 }}>{e.reason}</span>}
          </div>
        ))}
      </div>
    );
  } else if (tab === 'mockups') {
    const mockups = data.mockups ?? [];
    content = (
      <div data-testid="feature-mobile-mockups" style={{ display: 'flex', flexDirection: 'column', paddingTop: SP.sm }}>
        {data.mockupsUnavailable === 'device' ? (
          <Notice tone="info" icon={Info} title="Макеты локального проекта">Видны только на устройстве.</Notice>
        ) : mockups.length === 0 ? (
          <EmptyState compact inline icon={<LayoutTemplate size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />} title="Макетов нет" subtitle="Макеты фичи кладут в docs/mockups — они появятся здесь." />
        ) : mockups.map(m => {
          const file = mainHtmlFile(m);
          // Ветка главного html — для якоря «Из ветки … · только просмотр» в FileViewer:
          // десктопная карточка макета передаёт её так же (FeatureMockups.tsx, openMain).
          const fileRec = file != null ? m.files.find(f => f.path === file) : undefined;
          return (
            <button
              key={m.path}
              type="button"
              data-testid="feature-mobile-mockup-row"
              disabled={!file || !onOpenFile}
              onClick={() => { if (file && onOpenFile) onOpenFile(file, { taskId: m.taskId ?? undefined, branch: fileRec?.branch }); }}
              style={{
                appearance: 'none', background: 'transparent',
                border: 'none', borderBottom: `1px solid ${C.borderLight}`,
                display: 'flex', alignItems: 'center', gap: SP.sm,
                minHeight: 56, padding: `${SP.sm}px 0`, textAlign: 'left',
                cursor: file && onOpenFile ? 'pointer' : 'default', fontFamily: FONT.sans, width: '100%',
                opacity: file && onOpenFile ? 1 : 0.6,
              }}
            >
              <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                <span style={{ fontSize: FS.base, color: C.textHeading, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{m.title}</span>
                <span style={{ fontSize: FS.sm, color: C.textSecondary, fontFamily: FONT.mono, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{m.path}</span>
              </span>
              <MockupStatusChip status={m.status} isMobile />
            </button>
          );
        })}
      </div>
    );
  } else {
    content = (
      <FeatureEventsTab
        events={events}
        eventsTotal={data.eventsTotal}
        featureId={featureId}
        featureTitle={title}
        projectId={run.epic?.projectId ?? undefined}
        isMobile
      />
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column' }}>
      {chips}
      <div data-testid="feature-mobile-body" style={{ padding: `0 0 ${SP.xl}px` }}>
        {content}
      </div>
    </div>
  );
}

// === Вкладка «Сводка»: карточка состояния + «Ждёт вас» + последние события ===
function SummaryTab({
  data, brief, headerModel, tag, waiting, ask, askName,
  onDecide, onOpenKeyChat, onOpenEvents, onOpenCounters, nowMs, nameOf,
}: {
  data: FeaturePageData;
  brief: FeatureBrief | null;
  headerModel: FeatureHeaderModel;
  tag: FeatureRunTag | null;
  waiting: boolean;
  ask: FeatureAsk | null;
  askName: string | null;
  onDecide: () => void;
  onOpenKeyChat?: () => void;
  onOpenEvents: () => void;
  onOpenCounters: () => void;
  nowMs: number;
  nameOf: (id: string) => string;
}) {
  // П3д (Major 2): главная кнопка — только когда решению есть куда идти: мерж
  // (диалог мержа) или ask.sessionId (чат тревоги). Как у десктопного FeatureAskBlock:
  // кнопки нет, если действия нет. Иначе onDecide молча ничего не делал — мёртвая кнопка.
  const decidable = ask != null && (ask.source === 'merge' || !!ask.sessionId);
  const active = brief ? briefActiveView(brief, { nameOf, nowMs }) : null;
  const nowText = active?.heading ?? (brief ? briefNowText(brief, { nameOf }) : null);
  const subText = active?.sub ?? null;
  const nextLine = brief && brief.next.length > 0
    ? brief.next.map(n => stageLabel(n.stage)).join(', ')
    : null;
  const recent = (data.events ?? []).slice(0, 3);

  return (
    <div data-testid="feature-mobile-summary" style={{ display: 'flex', flexDirection: 'column', gap: SP.sm, paddingTop: SP.sm }}>
      {/* Карточка: состояние, срок, прогресс, «Сейчас / Дальше». */}
      <section data-testid="feature-mobile-summary-card" style={{
        background: C.bgCard, border: `1px solid ${C.borderLight}`, borderRadius: R.lg,
        padding: SP.md, display: 'flex', flexDirection: 'column', gap: SP.sm,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm, flexWrap: 'wrap' }}>
          {tag && <StatusTag tag={tag} testId="feature-mobile-status" />}
          {headerModel.etaText && (
            <span data-testid="feature-mobile-eta" style={{ fontSize: FS.sm, color: C.textSecondary }}>{`осталось ${headerModel.etaText}`}</span>
          )}
          {headerModel.stepsLine && (
            <span data-testid="feature-mobile-steps-count" style={{ marginLeft: 'auto', fontFamily: FONT.mono, fontSize: FS.sm, fontWeight: 700, color: C.textHeading }}>
              {headerModel.stepsLine}
            </span>
          )}
        </div>
        {headerModel.progressPct != null && (
          <div
            data-testid="feature-mobile-progress"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={headerModel.progressPct}
            aria-label={`Принято ${headerModel.stepsLine ?? ''}`.trim()}
            style={{ height: SP.xs, borderRadius: R.sm, background: C.progressTrack, overflow: 'hidden' }}
          >
            <div style={{ width: `${headerModel.progressPct}%`, height: '100%', background: C.accent }} />
          </div>
        )}
        {nowText && (
          <div style={{ fontSize: FS.base, color: C.textPrimary, lineHeight: 1.5 }}>
            <b style={{ color: C.textHeading }}>Сейчас:</b> {nowText}
          </div>
        )}
        {subText && <div style={{ fontSize: FS.sm, color: C.textSecondary, lineHeight: 1.4 }}>{subText}</div>}
        {nextLine && (
          <div data-testid="feature-mobile-next" style={{ fontSize: FS.base, color: C.textPrimary, lineHeight: 1.5 }}>
            <b style={{ color: C.textHeading }}>Дальше:</b> {nextLine}
          </div>
        )}
        {headerModel.closedStateLine && (
          <div data-testid="feature-mobile-state-line" style={{ fontSize: FS.sm, color: C.textSecondary, lineHeight: 1.4 }}>
            {headerModel.closedStateLine}
          </div>
        )}
        {headerModel.followUpLine && (
          <div data-testid="feature-mobile-followup" style={{ fontSize: FS.sm, color: C.textSecondary, lineHeight: 1.4 }}>
            {headerModel.followUpLine}
          </div>
        )}
        {/* Строка счётчиков закрытой фичи — та же текстовая ссылка, что в герое десктопа
            (спокойный вид: без фона и рамки; тач-цель 40 на мобиле, QA 9282572f). */}
        {headerModel.countersLine && (
          <button
            type="button"
            data-testid="feature-counters-line"
            onClick={onOpenCounters}
            style={{
              appearance: 'none', background: 'transparent', border: 'none',
              display: 'inline-flex', alignItems: 'center', minHeight: TB.iconHitMobile,
              alignSelf: 'flex-start', textAlign: 'left', cursor: 'pointer',
              padding: `${SP.xxs}px ${SP.sm}px`, margin: `0 -${SP.sm}px`,
              fontFamily: FONT.sans, fontSize: FS.sm, color: C.textHeading,
            }}
          >
            {`${headerModel.countersLine} ›`}
          </button>
        )}
      </section>

      {/* «Ждёт вас» — плашка с двумя кнопками во всю ширину (minHeight 40). */}
      {waiting && (
        <section data-testid="feature-mobile-ask" role="status" aria-live="polite" style={{
          background: C.warningBg, border: `1px solid ${C.warning}`, borderRadius: R.lg,
          padding: SP.md, display: 'flex', flexDirection: 'column', gap: SP.sm,
        }}>
          <div style={{ fontSize: FS.sm, fontWeight: 600, color: C.warningText }}>Ждёт вас</div>
          {ask?.text && <div style={{ fontSize: FS.base, fontWeight: 600, color: C.textHeading, lineHeight: 1.4 }}>{ask.text}</div>}
          <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm }}>
            {decidable && (
              <Button
                variant="primary" size="md" fullWidth
                dataTestId="feature-mobile-ask-primary"
                style={{ minHeight: TB.iconHitMobile }}
                onClick={onDecide}
              >
                {ask?.source === 'merge'
                  ? 'Мерж…'
                  : askName ? `Ответить ${dativeName(askName)}` : 'Ответить'}
              </Button>
            )}
            {onOpenKeyChat && (
              <Button
                variant="secondary" size="md" fullWidth
                dataTestId="feature-mobile-ask-secondary"
                style={{ minHeight: TB.iconHitMobile }}
                onClick={onOpenKeyChat}
              >
                Открыть чат
              </Button>
            )}
          </div>
        </section>
      )}

      {/* Последние события: три строки 48 + «Все» → вкладка «События». */}
      {recent.length > 0 && (
        <section data-testid="feature-mobile-recent" style={{
          background: C.bgCard, border: `1px solid ${C.borderLight}`, borderRadius: R.lg,
          padding: `${SP.sm}px ${SP.md}px`,
        }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: `${SP.xxs}px 0` }}>
            <span style={{ fontSize: FS.xs, fontWeight: 600, letterSpacing: 0.4, textTransform: 'uppercase', color: C.textMuted }}>Последнее</span>
            <Button variant="ghost" size="xs" dataTestId="feature-mobile-recent-all" onClick={onOpenEvents}>Все</Button>
          </div>
          {recent.map((e, i) => (
            <div key={`${e.taskId}-${e.kind}-${i}`} style={{ display: 'flex', alignItems: 'center', gap: SP.sm, minHeight: 48 }}>
              <span style={{ flexShrink: 0, fontFamily: FONT.mono, fontSize: FS.sm, color: C.textMuted, minWidth: 42 }}>{hhmm(e.at) ?? ''}</span>
              <span style={{ flex: 1, minWidth: 0, fontSize: FS.base, color: C.textPrimary, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {(() => { const who = e.personaId ? nameOf(e.personaId) : ''; return who ? `${who} ` : ''; })()}{eventPhrase(e)}
              </span>
            </div>
          ))}
        </section>
      )}
    </div>
  );
}