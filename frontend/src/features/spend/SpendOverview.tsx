// Экран «Обзор» аналитики токенов: hero-сводка + график по дням (stacked по
// источникам, пунктир — граница детального окна) + карточки-топы разрезов.
// Любой клик проваливает в «Анализ» с применённым контекстом.
import type { ReactNode } from 'react';
import { Lock } from 'lucide-react';
import type { SpendCardRow, SpendOverviewResponse, SpendTurnDto } from './types';
// И2: подпись модели для человека — только из lib/models.ts (локальные → Name
// каталога), и ТОЖЕ через кит: единая точка подписей, иначе spend-remote несёт
// вторую копию стора, которую хост не наполняет (QA-дефект 4780ccb2).
// useModels — реактивная подписка: каталог хоста мог приехать позже первого
// рендера раздела, emit заставит перерисоваться метки.
import { C, FONT, FS, modelLabel, R, SHADOW, SP, useModels } from 'aihome_shell/kit';
import {
  DIM_LABELS, SPEND_TIERS, TIER_KEYS, dayColumn, fmtDate, fmtRub, fmtTok, fmtTime, genUnit, genUnitLong,
  isGenSource, nodeName, rowBarColor, sourceColor, sourceLabel,
} from './spendModel';
import type { SpendDim, SpendFilter, SpendTokenMode } from '../../lib/spendContract';
import { Dot, EmptyBody, GhostBtn, nodeIcon } from './spendUi';
import { SpendTilesMobile } from './SpendTilesMobile';
import type { SpendEmptyKind } from './SpendScreen';

export interface OverviewOpenCtx {
  filter?: SpendFilter; preset?: string; pivotDim?: string; day?: string; turnId?: string;
}

// Порядок серий в стеке дня задаётся классами (см. TIER_KEYS): разбивка по
// источникам в столбике не показывается (решение владельца), но карточка
// «Источники» внизу остаётся.

function Card({ title, more, onMore, col, isMobile, isTablet, children }: {
  title: string; more?: string; onMore?: () => void; col: number; isMobile: boolean; isTablet?: boolean; children: ReactNode;
}) {
  return (
    <div style={{
      // Планшет: две карточки в ряд (384px против 230px в 12-колоночной сетке)
      gridColumn: isMobile ? 'auto' : `span ${isTablet ? (col <= 4 ? 6 : 12) : col}`,
      background: C.bgCard, border: `1px solid ${C.borderLight}`, borderRadius: R.xl,
      boxShadow: SHADOW.card, overflow: 'hidden', minWidth: 0,
    }}>
      <div style={{
        display: 'flex', alignItems: 'center', gap: 8, padding: '9px 14px',
        background: C.bgInset, borderBottom: `1px solid ${C.borderLight}`,
      }}>
        <span style={{ fontFamily: FONT.serif, fontSize: 14, fontWeight: 700, color: C.textHeading }}>{title}</span>
        {more && onMore && (
          <span
            onClick={onMore}
            style={{ marginLeft: 'auto', fontSize: 11, color: C.info, cursor: 'pointer', whiteSpace: 'nowrap', fontFamily: FONT.sans }}
          >
            {more}
          </span>
        )}
      </div>
      <div style={{ padding: '10px 14px 12px' }}>{children}</div>
    </div>
  );
}

// Строка топа: ранг, иконка, имя, полоса-доля, значение
function TopRow({ rank, icon, name, meta, sub, share, value, valueColor, barColor, isTablet, onClick }: {
  rank: number; icon: ReactNode; name: string; meta?: string | null; sub?: ReactNode; share: number;
  value: string; valueColor: string; barColor: string; isTablet?: boolean; onClick: () => void;
}) {
  return (
    <>
    <div
      onClick={onClick}
      style={{ display: 'flex', alignItems: 'center', gap: 8, padding: isTablet ? `${SP.md}px ${SP.xs}px` : '6px 4px', borderRadius: R.md, cursor: 'pointer' }}
      onMouseEnter={e => { e.currentTarget.style.background = C.bgSelected; }}
      onMouseLeave={e => { e.currentTarget.style.background = 'none'; }}
    >
      <span style={{ width: 14, fontSize: 10, color: C.textMuted, fontFamily: FONT.mono, textAlign: 'right', flexShrink: 0 }}>{rank}</span>
      {icon}
      <span style={{ fontSize: 12, fontWeight: 600, color: C.textHeading, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0, fontFamily: FONT.sans }}>
        {name}
      </span>
      {meta && <span style={{ fontSize: 10, color: C.textMuted, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0, fontFamily: FONT.sans }}>{meta}</span>}
      <div style={{ flex: 1, height: 6, borderRadius: 3, background: C.bgSelected, overflow: 'hidden', minWidth: 36 }}>
        <div style={{ height: '100%', borderRadius: 3, width: `${Math.round(share * 100)}%`, background: barColor }} />
      </div>
      <span style={{ fontFamily: FONT.mono, fontSize: 11, fontWeight: 600, color: valueColor, minWidth: 52, textAlign: 'right', flexShrink: 0 }}>
        {value}
      </span>
    </div>
    {sub && (
      <div style={{ paddingLeft: 36, marginTop: -2, marginBottom: 4, fontSize: FS.xs, color: C.textMuted, fontFamily: FONT.sans }}>{sub}</div>
    )}
    </>
  );
}

// Карточка-топ одного разреза; клик по строке — фильтр в анализ, «разложить →» — pivot.
// rows может не быть вовсе: разрез, которого нет в этом ответе (users вне scope=all),
// карточкой не рисуется
function topCard(opts: {
  dim: SpendDim; title: string; rows: SpendCardRow[] | undefined; col: number; isMobile: boolean;
  isTablet?: boolean; onOpen: (ctx: OverviewOpenCtx) => void; limit?: number;
}) {
  // Планшет: карточка вдвое шире и высокий экран — показываем вдвое больше строк
  const rows = (opts.rows ?? []).slice(0, opts.limit ?? (opts.isTablet ? 8 : 4));
  if (!rows.length) return null;
  const max = Math.max(1, rows[0].tokens.total, ...rows.map(r => r.tokens.total));
  return (
    <Card key={opts.dim + opts.title} title={opts.title} more="разложить →" col={opts.col} isMobile={opts.isMobile} isTablet={opts.isTablet}
      onMore={() => opts.onOpen({ pivotDim: opts.dim })}>
      {rows.map((r, i) => {
        const name = nodeName(opts.dim, r.key, r.name);
        // Строка только из генераций медиа (fal/glif): токенов нет — значение счётчиком,
        // цветом серии (у fal — plan, у glif — rose), а не акцентом токенов
        const genOnly = r.tokens.total === 0 && r.falGenerations > 0;
        const isFree = opts.dim === 'source' && r.key === 'free';
        const isGen = opts.dim === 'source' && isGenSource(r.key);
        const genColor = opts.dim === 'source' ? sourceColor(r.key) : C.planText;
        // Полоса по моделям/провайдерам красится по ценовому классу строки
        const barColor = opts.dim === 'source' ? sourceColor(r.key) : rowBarColor(opts.dim, r);
        return (
          <TopRow
            key={r.key || '·'}
            rank={i + 1}
            icon={nodeIcon(opts.dim, name, r.meta, opts.dim === 'source' ? sourceColor(r.key) : undefined)}
            name={opts.dim === 'source' ? sourceLabel(r.key) : name}
            meta={opts.dim === 'chat' ? (r.meta === 'task' ? 'задача' : null) : null}
            sub={opts.dim === 'user' && r.privateChats ? (
              <><Lock size={FS.xs} style={{ verticalAlign: -1, marginRight: 4 }} />{`из них приватные чаты (${r.privateChats.count}) — ${fmtTok(r.privateChats.tokens)}`}</>
            ) : null}
            share={genOnly || isGen ? 0 : r.tokens.total / max}
            value={genOnly || isGen
              ? `${r.falGenerations} ${opts.dim === 'source' ? genUnit(r.key) : 'ген.'}`
              : fmtTok(r.tokens.total)}
            valueColor={genOnly || isGen ? genColor : isFree ? C.successText : C.accent}
            barColor={barColor}
            isTablet={opts.isTablet}
            onClick={() => opts.onOpen({ filter: { dim: opts.dim, val: r.key, label: opts.dim === 'source' ? sourceLabel(r.key) : name } })}
          />
        );
      })}
    </Card>
  );
}

export function SpendOverview({ data, showUsers, isMobile, isTablet = false, emptyKind, tokenMode = 'full', onOpen, onClearFilters, onClose }: {
  data: SpendOverviewResponse;
  showUsers: boolean;
  isMobile: boolean;
  isTablet?: boolean;          // 601–1199: две карточки в ряд, больше строк, тач-цели
  emptyKind: SpendEmptyKind;   // чем объяснять пустоту: срез / период / трат не было вообще
  tokenMode?: SpendTokenMode;  // подсказка под hero — чем именно считаются числа
  onOpen: (ctx: OverviewOpenCtx) => void;
  onClearFilters: () => void;
  onClose: () => void;
}) {
  // Подписка на каталог моделей: догрузка /api/models (единственный стор — хост,
  // см. shell-kit) ре-рендерит метки modelLabel ниже по emit стора
  useModels();
  const s = data.totals;
  const empty = s.total === 0 && data.falGenerations === 0 && data.turns === 0;
  if (empty) {
    if (emptyKind === 'slice') {
      return (
        <EmptyBody pic="🔍" title="Под этот срез ничего не попало"
          text="Такая комбинация фильтров не встречалась за период. Уберите один из фильтров."
          action={<GhostBtn onClick={onClearFilters}>Сбросить срез</GhostBtn>} />
      );
    }
    // Период без данных — не первый запуск: кнопка «Открыть чаты» здесь увела бы из раздела
    if (emptyKind === 'period') {
      return (
        <EmptyBody pic="📅" title="За этот период трат нет"
          text="В выбранном периоде ходов не было. Попробуйте более широкий период или снимите фильтры." />
      );
    }
    return (
      <EmptyBody pic="🪙" title="Трат ещё нет"
        text="Обзор оживёт после первого хода: сводка по проектам, моделям и источникам соберётся сама. Бесплатные модели тоже попадут сюда — зелёной серией."
        action={<GhostBtn onClick={onClose}>Открыть чаты</GhostBtn>} />
    );
  }

  // Мобильный «Расход» (хаб Г, screens-hub.md): плитки 2 × 2, простые столбики
  // по дням без осей и доли моделей строками 48. Десктоп и планшет — прежний
  // hero с графиком и карточками-топами.
  if (isMobile) {
    const mDayMax = Math.max(1, ...data.byDay.map(d => d.total));
    const models = data.cards.models.slice(0, 5);
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: SP.md, padding: SP.lg }}>
        <SpendTilesMobile data={data} />

        {/* Столбики по дням: один столбик на день, высота — доля от максимума;
            без осей и подписей, свёрнутые дни приглушены, пустой — чёрточка 2px */}
        <div style={{
          background: C.bgCard, border: `1px solid ${C.borderLight}`, borderRadius: R.xl,
          boxShadow: SHADOW.card, padding: `${SP.md}px ${SP.lg}px`,
        }}>
          <div style={{
            fontSize: FS.xxs, fontWeight: 700, color: C.textMuted, letterSpacing: '0.08em',
            textTransform: 'uppercase', fontFamily: FONT.sans, marginBottom: SP.sm,
          }}>По дням</div>
          <div style={{ display: 'flex', alignItems: 'flex-end', gap: 3, height: 96 }}>
            {data.byDay.map(d => (
              <div
                key={d.date}
                title={`${fmtDate(d.date)} · ${fmtTok(d.total)}`}
                style={{
                  flex: 1, minWidth: 3, borderRadius: '2px 2px 0 0',
                  height: d.total === 0 ? 2 : Math.max(4, Math.round((d.total / mDayMax) * 96)),
                  background: d.total === 0 ? C.track : C.accent,
                  opacity: d.aggregated ? 0.4 : 1,
                }}
              />
            ))}
          </div>
        </div>

        {/* Доли моделей строками 48: имя слева, доля и токены справа */}
        {models.length > 0 && (
          <>
            <div style={{
              fontSize: FS.xxs, fontWeight: 700, color: C.textMuted, letterSpacing: '0.08em',
              textTransform: 'uppercase', fontFamily: FONT.sans,
            }}>По моделям</div>
            <div style={{
              background: C.bgCard, border: `1px solid ${C.borderLight}`, borderRadius: R.xl,
              boxShadow: SHADOW.card, overflow: 'hidden',
            }}>
              {models.map(m => {
                const share = s.total > 0 ? Math.round((m.tokens.total / s.total) * 100) : 0;
                return (
                  <button
                    key={m.key}
                    type="button"
                    onClick={() => onOpen({ filter: { dim: 'model', val: m.key, label: nodeName('model', m.key, m.name) } })}
                    style={{
                      width: '100%', minHeight: 48, border: 'none', background: 'transparent',
                      cursor: 'pointer', display: 'flex', alignItems: 'center', gap: SP.md,
                      padding: `0 ${SP.lg}px`, fontFamily: FONT.sans, textAlign: 'left',
                    }}
                  >
                    <span style={{
                      flex: 1, minWidth: 0, fontSize: FS.md, fontWeight: 500, color: C.textHeading,
                      overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                    }}>{nodeName('model', m.key, m.name)}</span>
                    <span style={{ flexShrink: 0, fontSize: FS.sm, color: C.textSecondary, fontFamily: FONT.mono }}>
                      {share} %
                    </span>
                    <span style={{ flexShrink: 0, fontSize: FS.sm, color: C.textMuted, fontFamily: FONT.mono, minWidth: 56, textAlign: 'right' }}>
                      {fmtTok(m.tokens.total)}
                    </span>
                  </button>
                );
              })}
            </div>
          </>
        )}
      </div>
    );
  }

  // График по дням: stacked-бары источников, слева от пунктира — свёрнутые дни (агрегаты)
  const dayMax = Math.max(1, ...data.byDay.map(d => d.total));
  const chartH = isTablet ? 180 : 130;   // высота графика; множитель стека — производная от неё
  const hasAgg = data.byDay.some(d => d.aggregated);
  const bars: ReactNode[] = [];
  let sepDone = false;
  for (const d of data.byDay) {
    if (!sepDone && !d.aggregated && hasAgg) {
      bars.push(<div key="sep" style={{ width: 0, borderLeft: `2px dashed ${C.textMuted}`, alignSelf: 'stretch', margin: '0 2px' }} />);
      sepDone = true;
    }
    const clickable = !d.aggregated && d.total > 0;
    // Столбик дня: сегменты по ценовым классам и их высоты (правило — в spendModel)
    const col = dayColumn(d, dayMax, chartH);
    bars.push(
      <div
        key={d.date}
        title={`${fmtDate(d.date)} · ${fmtTok(d.total)}${d.falGenerations ? ` · ${d.falGenerations} ген.` : ''}${d.aggregated ? ' · агрегат (🔒 ходы недоступны)' : ''}`}
        onClick={clickable ? () => onOpen({ day: d.date }) : undefined}
        style={{
          flex: 1, display: 'flex', flexDirection: 'column-reverse', gap: 1, minWidth: 3,
          cursor: clickable ? 'pointer' : 'default', borderRadius: '2px 2px 0 0',
          opacity: d.aggregated ? 0.4 : 1,
        }}
      >
        {d.total === 0
          ? <i style={{ display: 'block', height: 2, background: C.track, borderRadius: 1 }} />
          : col.segments.length > 0
            ? col.segments.map(sg => (
              <i key={sg.key} data-tier={sg.key} style={{
                display: 'block', borderRadius: 1,
                height: sg.height,
                background: sg.color,
              }} />
            ))
            : <i data-neutral="1" style={{
              display: 'block', borderRadius: 1,
              height: col.height,
              background: C.track,
            }} />}
      </div>,
    );
  }

  const days = data.byDay;
  const avgTurn = s.total / Math.max(1, data.turns);

  // Генерации медиа по источникам (fal/glif) — из карточки источников: у API один
  // суммарный счётчик falGenerations, а разрез по источникам живёт в cards.sources
  const genRows = data.cards.sources.filter(r => isGenSource(r.key) && r.falGenerations > 0);

  const heroMini: { v: string; l: string; color?: string }[] = [
    { v: String(data.turns), l: 'ходов' },
    { v: fmtTok(avgTurn), l: 'средний ход' },
    { v: `${fmtTok(s.input)} / ${fmtTok(s.output)}`, l: 'in / out' },
    // В эффективном режиме плитки складываются в итог (in + out + create = total):
    // вместо «чтения кэша» показываем запись кэша
    tokenMode === 'effective'
      ? { v: fmtTok(s.cacheCreation), l: 'cache create' }
      : { v: fmtTok(s.cacheRead), l: 'cache read' },
    { v: fmtTok(data.byDay.reduce((a, d) => a + (d.bySource['free'] ?? 0), 0)), l: 'бесплатные', color: C.successText },
    ...(genRows.length > 0
      ? genRows.map(r => ({
        v: String(r.falGenerations),
        l: `${genUnitLong(r.key)} ${sourceLabel(r.key).toLowerCase()}`,
        color: sourceColor(r.key),
      }))
      : [{ v: '0', l: 'генераций fal.ai', color: C.planText }]),
    // Рубли Яндекса — отдельной плиткой: единственная валюта, которую продукт знает точно
    // (тарификация за запрос), поэтому показываем деньгами, а не «примерно»
    ...(data.rub ? [{ v: fmtRub(data.rub.total), l: 'озвучка', color: sourceColor('tts') }] : []),
  ];

  // Дорогие ходы — только детальное окно; клик — паспорт хода в анализе
  const topTurns = data.topTurns.slice(0, isTablet ? 8 : 4);
  const turnsCard = topTurns.length > 0 && (
    <Card title="Дорогие ходы" more="в анализ →" onMore={() => onOpen({})} col={isTablet ? 12 : (showUsers ? 6 : 12)} isMobile={isMobile} isTablet={isTablet}>
      {topTurns.map((t: SpendTurnDto, i) => (
        <TopRow
          key={t.id}
          rank={i + 1}
          icon={null}
          name={`${fmtDate(t.timestamp.slice(0, 10))} ${fmtTime(t.timestamp)}`}
          meta={[t.chatName ?? t.taskTitle ?? t.label, t.model ? modelLabel(t.model) : undefined].filter(Boolean).join(' · ') || null}
          share={t.tokens.total / Math.max(1, topTurns[0].tokens.total)}
          value={fmtTok(t.tokens.total)}
          valueColor={C.accent}
          barColor={C.accent}
          isTablet={isTablet}
          onClick={() => onOpen({
            turnId: t.id,
            filter: t.sessionId ? { dim: 'chat', val: t.sessionId, label: t.chatName ?? t.taskTitle ?? 'чат' } : undefined,
          })}
        />
      ))}
      <div style={{ fontSize: 10, color: C.textMuted, marginTop: 6, fontFamily: FONT.sans }}>
        клик — паспорт хода в анализе · только окно {data.detailDays} дней
      </div>
    </Card>
  );

  const t = (dim: SpendDim, title: string, rows: SpendCardRow[] | undefined, col: number, limit?: number) =>
    topCard({ dim, title, rows, col, isMobile, isTablet, onOpen, limit });

  return (
    <div style={{
      display: 'grid', gridTemplateColumns: isMobile ? '1fr' : 'repeat(12, 1fr)',
      gap: 8, padding: isMobile ? 10 : 12,
    }}>
      {/* Hero: итог + мини-метрики + график по дням */}
      <div style={{
        gridColumn: isMobile ? 'auto' : 'span 12',
        background: C.bgCard, border: `1px solid ${C.borderLight}`, borderRadius: R.xl, boxShadow: SHADOW.card,
      }}>
        <div style={{ padding: '14px 16px', display: 'flex', gap: isMobile ? 14 : 26, alignItems: 'flex-start', flexWrap: 'wrap' }}>
          <div>
            <span
              onClick={() => onOpen({})}
              title="Открыть в анализе"
              style={{
                fontFamily: FONT.mono, fontSize: isMobile ? 28 : 34, fontWeight: 600,
                color: C.accent, lineHeight: 1, cursor: 'pointer',
              }}
            >
              {fmtTok(s.total)}
            </span>
            <div style={{ fontSize: 11, color: C.textSecondary, marginTop: 5, fontFamily: FONT.sans }}>
              {tokenMode === 'effective'
                ? (data.allUsers ? 'эффективные токены всех пользователей' : 'мои эффективные токены')
                : (data.allUsers ? 'токены всех пользователей' : 'мои токены')} · клик — в анализ
            </div>
            {/* Подсказка-строка под подписью — видна всегда, в обоих режимах: объясняет число
                там, где на него смотрят (на таче title не всплывает) */}
            <div style={{ fontSize: 11, color: C.textMuted, marginTop: 2, fontFamily: FONT.sans }}>
              {tokenMode === 'effective'
                ? 'без чтения кэша: вход + запись кэша + выход'
                : 'вход + запись кэша + чтение кэша + выход'}
            </div>
            <div style={{ display: 'flex', gap: 18, marginTop: 14, flexWrap: 'wrap' }}>
              {heroMini.map(m => (
                <div key={m.l}>
                  <div style={{ fontFamily: FONT.mono, fontSize: 15, fontWeight: 600, color: m.color ?? C.textHeading }}>{m.v}</div>
                  <div style={{ fontSize: 10, color: C.textMuted, marginTop: 1, fontFamily: FONT.sans }}>{m.l}</div>
                </div>
              ))}
            </div>
          </div>
          <div style={{ flex: 1, minWidth: isMobile ? '100%' : 380 }}>
            <div style={{ display: 'flex', alignItems: 'flex-end', gap: 2, height: chartH }}>{bars}</div>
            {days.length > 0 && (
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 9, color: C.textMuted, fontFamily: FONT.mono, marginTop: 4 }}>
                <span>{fmtDate(days[0].date)}</span>
                <span>{fmtDate(days[Math.floor(days.length / 2)].date)}</span>
                <span>{fmtDate(days[days.length - 1].date)}</span>
              </div>
            )}
            <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginTop: 8, alignItems: 'center' }}>
              {[...TIER_KEYS].reverse().map(k => (
                <span key={k} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11, color: C.textSecondary, fontFamily: FONT.sans }}>
                  <Dot color={SPEND_TIERS[k].color} />{SPEND_TIERS[k].label}
                </span>
              ))}
              {genRows.length > 0
                ? genRows.map(r => (
                  <span key={r.key} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11, color: C.textSecondary, fontFamily: FONT.sans }}>
                    <Dot color={sourceColor(r.key)} />{sourceLabel(r.key)} — {r.falGenerations} {genUnit(r.key)}
                  </span>
                ))
                : (
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11, color: C.textSecondary, fontFamily: FONT.sans }}>
                    <Dot color={sourceColor('fal')} />fal.ai — 0 ген.
                  </span>
                )}
              {!isMobile && (
                <span style={{ marginLeft: 'auto', fontSize: 11, color: C.textMuted, fontFamily: FONT.sans }}>
                  клик по дню → анализ дня{hasAgg ? ' · слева от пунктира — агрегаты' : ''}
                </span>
              )}
            </div>
          </div>
        </div>
      </div>

      {showUsers && t('user', data.allUsers ? DIM_LABELS.user + 'и' : 'Участники', data.cards.users, 4)}
      {t('project', data.allUsers ? 'Проекты' : 'Мои проекты', data.cards.projects, 4)}
      {t('model', data.allUsers ? 'Модели' : 'Мои модели', data.cards.models, 4)}
      {!showUsers && t('source', 'Источники', data.cards.sources, 4)}
      {t('chat', data.allUsers ? 'Чаты и задачи' : 'Мои чаты и задачи', data.cards.chats, 6, isTablet ? 10 : 5)}
      {showUsers && t('source', 'Источники', data.cards.sources, 6)}
      {t('persona', 'Персоны', data.cards.personas.filter(p => p.key !== ''), 6)}
      {turnsCard}
    </div>
  );
}
