// Раздел «Аналитика токенов» (Spend Analytics v2) — полноэкранный оверлей.
// Двухуровневый: «Обзор» (сводные карточки) ↔ «Анализ» (pivot-дерево + паспорт).
// Клик по элементу обзора открывает анализ с применённым контекстом. Все суммы —
// в токенах, $ не показывается нигде; fal.ai — счётчик генераций.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { MoreHorizontal, Users, X } from 'lucide-react';
import type { SpendCardRow, SpendOverviewResponse } from './types';
// Стор режима токенов — из кита, не относительным импортом: относительный импорт
// собрал бы вторую копию модульного состояния в remote-чанке spend (дефект D1).
import { api, C, FONT, FS, ISLAND, R, SHADOW, SP, Z, CONTENT_MAX_W, MOBILE_MAX, TABLET_MAX, useIsMobile, useWindowWidth, IconButton, MiniSegment, MobileSheet, MobileToolbarHeader, Notice, PillSwitch, SegmentedControl, saveSpendTokenMode, useSpendTokenMode, ICON_SIZE } from 'aihome_shell/kit';
import { SPEND_PERIODS, periodRange, fmtDate, type SpendLevel } from './spendModel';
import { spendQuery, type SpendFilter, type SpendOpenContext, type SpendTokenMode } from '../../lib/spendContract';
import { SkelBlock, LoadError, WindowBadge, Chip } from './spendUi';
import { SpendOverview } from './SpendOverview';
import { SpendAnalysis } from './SpendAnalysis';
import { showToast } from '../../lib/toast';

// Состояние раздела; living на время жизни оверлея
export interface SpendState {
  screen: 'overview' | 'analysis';
  scope: 'mine' | 'all';
  period: string;                 // ключ SPEND_PERIODS
  day: string | null;             // срез одного дня (клик по бару обзора)
  filters: SpendFilter[];
  levels: SpendLevel[] | null;    // кастомная цепочка уровней; null → от пресета
  preset: string;
  selKey: string | null;          // выбранный узел дерева ('dim:key|…') или 'turn:{id}'
}

// Чем объяснять пустой экран: срезом (фильтры/день), узким периодом или тем,
// что трат не было вообще. Считает SpendScreen — оба экрана лишь рисуют текст.
export type SpendEmptyKind = 'slice' | 'period' | 'none';

function initialState(ctx: SpendOpenContext, isAdmin: boolean): SpendState {
  return {
    screen: ctx.screen ?? 'overview',
    scope: isAdmin ? 'all' : 'mine',
    period: 'month',
    day: ctx.day ?? null,
    filters: ctx.filters ?? [],
    levels: null,
    preset: ctx.preset ?? 'who',
    selKey: ctx.turnId ? `turn:${ctx.turnId}` : null,
  };
}

export function SpendScreen({ ctx, isAdmin, sharedOwner = false, sharedMember = false, onClose, embedded }: {
  ctx: SpendOpenContext;
  isAdmin: boolean;
  // Роль в общих проектах (из списка проектов): владелец видит расход по авторам ходов,
  // участник — только свои ходы. Админу не нужны: у него «Все». Личный проект — оба false
  sharedOwner?: boolean;
  sharedMember?: boolean;
  onClose: () => void;
  // true — рендер как содержимое страницы-вкладки (без полноэкранного fixed-overlay):
  // шапка хаба остаётся сверху, раздел занимает оставшееся место
  embedded?: boolean;
}) {
  const isMobile = useIsMobile();
  // Планшет (601–1199, сюда же развёрнутый Fold): двухпанельная раскладка уже включена,
  // но места на неё не хватает — раздел получает свою колоночную раскладку. Один
  // источник признака на весь раздел, вниз идёт пропом (прецедент — HubHeader).
  const ww = useWindowWidth();
  const isTablet = !isMobile && ww > MOBILE_MAX && ww <= TABLET_MAX;
  const ownerView = sharedOwner && !isAdmin;
  const [st, setSt] = useState<SpendState>(() => {
    const s = initialState(ctx, isAdmin);
    // «Разложить →» из контекста открытия: разрез — первым уровнем дефолтной цепочки
    if (ctx.pivotDim) {
      const base: SpendLevel[] = isAdmin || ownerView ? ['user', 'project', 'chat', 'turn'] : ['project', 'chat', 'turn'];
      s.levels = [ctx.pivotDim, ...base.filter(d => d !== ctx.pivotDim)];
      s.screen = 'analysis';
    }
    return s;
  });
  const patch = useCallback((p: Partial<SpendState>) => setSt(prev => ({ ...prev, ...p })), []);

  // Режим токенов — из стора профиля (Ф1): влияет на ВСЕ аналитические запросы раздела
  // (обзор, участники, проба периода, дерево, паспорт) и ни на что вне раздела.
  const tokenMode = useSpendTokenMode();
  // Оптимистичное переключение: стор применяет выбор сразу, отказ PUT откатывает
  // прежнее значение — здесь только объясняем отказ тостом. На время PUT переключатель
  // приглушён и не нажимается (макет §3): повторный клик во время записи невозможен.
  const [modeSaving, setModeSaving] = useState(false);
  // Мобильная шторка «⋯»: вид раздела, скоуп и режим токенов — всё, что не влезло
  // в шапку 56 каркаса Г (screens-hub.md «Расход»: «Полные / Эффективные» — в «⋯»)
  const [settingsOpen, setSettingsOpen] = useState(false);
  const onModeChange = useCallback((v: SpendTokenMode) => {
    setModeSaving(true);
    saveSpendTokenMode(v)
      .catch(() => {
        showToast('Режим не сохранён', 'Не удалось записать выбор в профиль — числа остались прежними.', 'error');
      })
      .finally(() => setModeSaving(false));
  }, []);

  // Период запроса: срез дня побеждает выбранный период
  const range = useMemo(
    () => (st.day ? { from: st.day, to: st.day } : periodRange(st.period)),
    [st.day, st.period],
  );

  // Обзор среза: и экран «Обзор», и «Итого по срезу» анализа, и бейдж окна детализации.
  // Ответ хранится вместе с запросом, под который получен, и отдаётся вниз только при
  // совпадении: иначе данные прошлого скоупа доезжают до рендера с новыми флагами
  // (в ответе scope=mine нет карточки пользователей — на ней раздел и падал).
  const ovQuery = useMemo(
    () => spendQuery({ from: range.from, to: range.to, scope: st.scope, tokens: tokenMode, filters: st.filters }),
    [range.from, range.to, st.scope, tokenMode, st.filters],
  );
  const [loaded, setLoaded] = useState<{ query: string; data: SpendOverviewResponse } | null>(null);
  const [ovError, setOvError] = useState(false);
  const [ovTick, setOvTick] = useState(0);
  useEffect(() => {
    let cancelled = false;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- сброс ошибки перед запросом при смене диапазона
    setOvError(false);
    api.spend.overview(ovQuery)
      .then(d => { if (!cancelled) setLoaded({ query: ovQuery, data: d }); })
      .catch(() => { if (!cancelled) setOvError(true); });
    return () => { cancelled = true; };
  }, [ovQuery, ovTick]);
  const loadedOverview = loaded?.query === ovQuery ? loaded.data : null;

  // Владелец общего проекта: в ответе scope=mine карточки пользователей нет, расход по
  // автору хода берём из разреза «user» (бэк отдаёт его и не-админу, S2a-6b)
  const usersQuery = useMemo(
    () => spendQuery({ from: range.from, to: range.to, scope: st.scope, tokens: tokenMode, filters: st.filters, extra: { groupBy: 'user' } }),
    [range.from, range.to, st.scope, tokenMode, st.filters],
  );
  const [usersLoaded, setUsersLoaded] = useState<{ query: string; rows: SpendCardRow[] } | null>(null);
  useEffect(() => {
    if (!ownerView) return;
    let cancelled = false;
    api.spend.pivot(usersQuery)
      .then(d => { if (!cancelled) setUsersLoaded({ query: usersQuery, rows: d.nodes }); })
      .catch(() => { if (!cancelled) setUsersLoaded({ query: usersQuery, rows: [] }); });
    return () => { cancelled = true; };
  }, [ownerView, usersQuery]);
  // Пока разрез не пришёл, обзор не отдаём: иначе карточка мигнёт появлением
  const overview = useMemo(() => {
    if (!loadedOverview || !ownerView) return loadedOverview;
    if (usersLoaded?.query !== usersQuery) return null;
    return { ...loadedOverview, cards: { ...loadedOverview.cards, users: usersLoaded.rows } };
  }, [loadedOverview, ownerView, usersLoaded, usersQuery]);

  // Пусто под текущий срез — почему? Фильтры/день трактуются срезом, а период сам по себе
  // тоже срез: горизонт раздела — самый широкий его период, и только пустота там означает
  // «трат не было вообще». Проверка — один запрос, и только когда экран уже пуст.
  const widePeriod = SPEND_PERIODS[SPEND_PERIODS.length - 1].key;
  const wideQuery = useMemo(() => {
    const r = periodRange(widePeriod);
    return spendQuery({ from: r.from, to: r.to, scope: st.scope, tokens: tokenMode });
  }, [widePeriod, st.scope, tokenMode]);
  const [wideProbe, setWideProbe] = useState<{ query: string; any: boolean } | null>(null);
  const sliceActive = st.filters.length > 0 || !!st.day;
  const ovEmpty = !!overview && overview.totals.total === 0 && overview.turns === 0 && overview.falGenerations === 0;
  const needProbe = ovEmpty && !sliceActive && st.period !== widePeriod;
  useEffect(() => {
    if (!needProbe) return;
    let cancelled = false;
    const hit = (any: boolean) => { if (!cancelled) setWideProbe({ query: wideQuery, any }); };
    api.spend.overview(wideQuery)
      .then(d => hit(d.totals.total > 0 || d.turns > 0 || d.falGenerations > 0))
      // Проверить не вышло — считаем, что траты были: выдать период за первый запуск хуже
      .catch(() => hit(true));
    return () => { cancelled = true; };
  }, [needProbe, wideQuery]);

  const emptyKind: SpendEmptyKind = sliceActive
    ? 'slice'
    : st.period === widePeriod || (wideProbe?.query === wideQuery && !wideProbe.any) ? 'none' : 'period';

  // Esc закрывает раздел
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const showUsers = (isAdmin && st.scope === 'all') || ownerView;

  // Переходы Обзор → Анализ с переносом контекста клика
  const openAnalysis = useCallback((patchCtx: {
    filter?: SpendFilter; preset?: string; pivotDim?: string; day?: string; turnId?: string;
  }) => {
    setSt(prev => {
      const next: SpendState = { ...prev, screen: 'analysis', selKey: null };
      // У не-админа уровень «пользователь» только чтение: бэк режет user != текущий (403),
      // поэтому клик по участнику открывает анализ с группировкой по пользователю без фильтра
      if (patchCtx.filter?.dim === 'user' && !isAdmin) {
        patchCtx = { ...patchCtx, filter: undefined, pivotDim: 'user' };
      }
      if (patchCtx.filter) {
        next.filters = [...prev.filters.filter(f => f.dim !== patchCtx.filter!.dim), patchCtx.filter];
      }
      if (patchCtx.day) next.day = patchCtx.day;
      if (patchCtx.preset) { next.preset = patchCtx.preset; next.levels = null; }
      if (patchCtx.pivotDim) {
        const base: SpendLevel[] = showUsers ? ['user', 'project', 'chat', 'turn'] : ['project', 'chat', 'turn'];
        next.levels = [patchCtx.pivotDim as SpendLevel, ...base.filter(d => d !== patchCtx.pivotDim)];
      }
      if (patchCtx.turnId) next.selKey = `turn:${patchCtx.turnId}`;
      return next;
    });
  }, [showUsers, isAdmin]);

  const titleEl = (
    <span style={{ fontFamily: FONT.serif, fontSize: isMobile ? 16 : 17, fontWeight: 700, color: C.textHeading, whiteSpace: 'nowrap' }}>
      Аналитика токенов
    </span>
  );
  // Мобильные сегменты — SegmentedControl каркаса Г (цель 40, mobileTargets §7):
  // компактный MiniSegment (~22px) на таче не годится. Десктоп и планшет — прежний.
  const seg = <T extends string,>(
    value: T,
    options: { value: T; label: string }[],
    onChange: (v: T) => void,
  ) => isMobile
    ? <SegmentedControl value={value} options={options} onChange={onChange} isMobile />
    : <MiniSegment value={value} options={options} onChange={onChange} />;
  const screenSeg = seg(st.screen, [
    { value: 'overview' as const, label: 'Обзор' },
    { value: 'analysis' as const, label: st.filters.length ? `Анализ · ${st.filters.length}` : 'Анализ' },
  ], v => patch({ screen: v }));
  const scopeSeg = isAdmin && seg(st.scope, [
    { value: 'mine' as const, label: 'Мои' },
    { value: 'all' as const, label: 'Все' },
  ], v => {
    // Уход из «Все»: уровень и фильтр «пользователь» вне admin-скоупа невалидны
    setSt(prev => ({
      ...prev, scope: v, levels: null, selKey: null,
      filters: v === 'all' ? prev.filters : prev.filters.filter(f => f.dim !== 'user'),
    }));
  });
  const periodSeg = seg(st.day ? '' : st.period,
    SPEND_PERIODS.map(p => ({ value: p.key, label: (isMobile || isTablet) && p.key === 'q' ? '90 д' : p.label })),
    v => patch({ period: v, day: null, selKey: null }));
  // Срез одного дня — чип-напоминание с крестиком прямо в шапке
  const dayChip = st.day && (
    <Chip filter maxW={isTablet ? '100%' : undefined} onClick={() => patch({ day: null, selKey: null })} title="Срез одного дня — нажмите, чтобы вернуть период">
      День: {fmtDate(st.day)} ×
    </Chip>
  );

  // Тумблер режима токенов. Десктоп — MiniSegment первым в правом кластере шапки;
  // планшет — PillSwitch (тач-цель 40) последним во втором ряду; мобиль — третьим
  // рядом во всю ширину.
  const modeOptions = [
    { value: 'full' as const, label: 'Полные', title: 'Вход + выход + чтение и запись кэша' },
    { value: 'effective' as const, label: 'Эффективные', title: 'Вход + запись кэша + выход: чтение кэша не в счёте' },
  ];
  // Обёртка role=group с aria-label — как у PillSwitch; на время записи PUT
  // aria-busy и приглушение с pointerEvents: none (макет §3)
  const modeSeg = (
    <span
      role="group"
      aria-label="Режим подсчёта токенов"
      aria-busy={modeSaving || undefined}
      style={modeSaving ? { opacity: 0.6, pointerEvents: 'none' } : undefined}
    >
      <MiniSegment value={tokenMode} options={modeOptions} onChange={onModeChange} />
    </span>
  );
  const modeSwitch = (fill: boolean) => (
    <span
      role="group"
      aria-label="Режим подсчёта токенов"
      aria-busy={modeSaving || undefined}
      style={modeSaving ? { opacity: 0.6, pointerEvents: 'none' } : undefined}
    >
      <PillSwitch value={tokenMode} options={modeOptions} onChange={onModeChange} isMobile fill={fill} />
    </span>
  );

  // Планшет: шапка в один ряд не помещается — два ряда, «где я и куда уйти» сверху,
  // настройки среза снизу. Крестик — тач-кнопка 40×40 вместо 26px хит-бокса.
  // Мобиль (хаб Г): шапка 56 с «назад» и «⋯» — вид, скоуп и режим токенов в шторке;
  // под шапкой — сегменты периода и чип дня (период меняется на месте, не в шторке).
  const header = isMobile ? (
    <>
      <MobileToolbarHeader
        title="Расход"
        onBack={onClose}
        backLabel="Назад в «Ещё»"
        actions={
          <IconButton isMobile size="lg" ariaLabel="Настройки раздела" onClick={() => setSettingsOpen(true)}>
            <MoreHorizontal size={ICON_SIZE.md} strokeWidth={2} />
          </IconButton>
        }
      />
      <div style={{
        display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap',
        padding: `${SP.sm}px ${SP.lg}px`, background: C.bgInset, borderBottom: `1px solid ${C.borderLight}`,
      }}>
        {scopeSeg}
        {periodSeg}
        {dayChip}
      </div>
    </>
  ) : isTablet ? (
    <div style={{
      display: 'flex', flexDirection: 'column', alignItems: 'stretch', gap: SP.sm, padding: '8px 12px',
      background: C.bgInset, borderBottom: `1px solid ${C.borderLight}`,
      borderRadius: `${ISLAND.radius}px ${ISLAND.radius}px 0 0`,
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, minHeight: 40 }}>
        {titleEl}
        {screenSeg}
        <span style={{ flex: 1 }} />
        <IconButton size="lg" onClick={onClose} title="Закрыть (Esc)">
          <X size={18} strokeWidth={2} />
        </IconButton>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        {overview && <WindowBadge days={overview.detailDays} compact />}
        {scopeSeg}
        {periodSeg}
        {dayChip}
        {/* Планшет: тумблер прижат вправо распоркой; не влезает — переносится сам */}
        <span style={{ flex: 1 }} />
        {modeSwitch(false)}
      </div>
    </div>
  ) : (
    <div style={{
      display: 'flex', alignItems: 'center', gap: 10, minHeight: 48, padding: '8px 16px',
      background: C.bgInset, borderBottom: `1px solid ${C.borderLight}`, flexWrap: 'wrap',
      borderRadius: `${ISLAND.radius}px ${ISLAND.radius}px 0 0`,
    }}>
      {titleEl}
      {screenSeg}
      {overview && <WindowBadge days={overview.detailDays} />}
      <div style={{ marginLeft: 'auto', display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        {modeSeg}
        {scopeSeg}
        {periodSeg}
        <button
          onClick={onClose}
          title="Закрыть (Esc)"
          style={{
            border: 'none', background: 'none', cursor: 'pointer', color: C.textMuted,
            padding: 4, borderRadius: R.md, display: 'flex', alignItems: 'center', flexShrink: 0,
          }}
        >
          <X size={18} strokeWidth={2} />
        </button>
      </div>
      {dayChip}
    </div>
  );

  // Участник чужого общего проекта видит в «Моих» только свои ходы там
  const memberNotice = sharedMember && !isAdmin && (
    <div style={{ padding: isMobile ? '8px 12px 0' : '10px 16px 0' }}>
      <Notice tone="info" icon={Users}>В общих проектах, где вы участник, видны только ваши ходы.</Notice>
    </div>
  );

  const body = st.screen === 'overview'
    ? (ovError
        ? <LoadError onRetry={() => setOvTick(t => t + 1)} />
        : overview
          ? <SpendOverview data={overview} showUsers={showUsers} isMobile={isMobile} isTablet={isTablet} emptyKind={emptyKind} tokenMode={tokenMode}
              onOpen={openAnalysis} onClearFilters={() => patch({ filters: [], day: null, selKey: null })} onClose={onClose} />
          : <SkelBlock />)
    : (
      <SpendAnalysis
        st={st} patch={patch} range={range} showUsers={showUsers} userReadOnly={ownerView} isMobile={isMobile} isTablet={isTablet} emptyKind={emptyKind}
        overview={overview} overviewError={ovError} onRetryOverview={() => setOvTick(t => t + 1)}
        onCloseScreen={onClose}
      />
    );

  // «Анализ» на планшете живёт во весь вьюпорт. Цепочка определённой высоты, от которой
  // считаются проценты внутри (потолок дерева 55%), рвать нельзя:
  // PageCanvas 100dvh → SpendPage flex:1 → SpendScreen flex:1 → скроллер flex:1 →
  // остров flex:1 0 auto → корень SpendAnalysis flex:1 → сетка flex:1.
  const fill = isTablet && st.screen === 'analysis';

  return (
    <div style={embedded
      // Страница-вкладка: шапка хаба над нами, занимаем остаток колонки
      ? { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }
      // Полноэкранный overlay (на случай вызова вне хаба)
      : { position: 'fixed', inset: 0, zIndex: Z.modal, background: C.bgMain,
          display: 'flex', flexDirection: 'column', overflow: 'hidden' }
    }>
      <div style={{
        flex: 1, minHeight: 0, overflowY: 'auto', padding: isMobile ? 0 : 16,
        ...(fill ? { display: 'flex', flexDirection: 'column' } : null),
      }}>
        <div style={{
          maxWidth: CONTENT_MAX_W, margin: '0 auto',
          background: C.bgPanel,
          border: isMobile ? 'none' : `1px solid ${C.borderLight}`,
          borderRadius: isMobile ? 0 : ISLAND.radius,
          boxShadow: isMobile ? 'none' : SHADOW.island,
          minHeight: isMobile ? '100dvh' : undefined,
          // 1 0 auto: остров занимает всю высоту, но при переполнении не сжимается —
          // внешний скролл остаётся страховкой
          ...(fill ? { flex: '1 0 auto', display: 'flex', flexDirection: 'column', minHeight: 0 } : null),
        }}>
          {header}
          {memberNotice}
          {body}
        </div>
      </div>

      {/* Шторка «⋯» мобильной шапки: вид раздела, скоуп и режим токенов.
          Портал — рендер внутри острова на позиционирование не влияет */}
      {settingsOpen && (
        <MobileSheet onClose={() => setSettingsOpen(false)} defaultHeight="half" title="Настройки">
          <div style={{ padding: SP.lg, display: 'flex', flexDirection: 'column', gap: SP.lg }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm }}>
              <div style={{ fontSize: FS.xxs, fontWeight: 700, color: C.textMuted, letterSpacing: '0.08em', textTransform: 'uppercase', fontFamily: FONT.sans }}>Раздел</div>
              {screenSeg}
            </div>
            {scopeSeg && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm }}>
                <div style={{ fontSize: FS.xxs, fontWeight: 700, color: C.textMuted, letterSpacing: '0.08em', textTransform: 'uppercase', fontFamily: FONT.sans }}>Чей расход</div>
                {scopeSeg}
              </div>
            )}
            <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm }}>
              <div style={{ fontSize: FS.xxs, fontWeight: 700, color: C.textMuted, letterSpacing: '0.08em', textTransform: 'uppercase', fontFamily: FONT.sans }}>Режим подсчёта токенов</div>
              {modeSwitch(true)}
              {overview && <WindowBadge days={overview.detailDays} compact />}
            </div>
          </div>
        </MobileSheet>
      )}
    </div>
  );
}
