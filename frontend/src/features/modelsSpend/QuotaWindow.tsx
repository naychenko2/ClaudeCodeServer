// Окно квоты — один ряд в карточке (.wins): подпись (ширина labelWidth), индикатор,
// значение. Четыре вида по ProviderQuotaWindow.unit:
//   percent  — шкала ИЗРАСХОДОВАННОГО (в контракте value — остаток, переводим);
//   consumed — то же, но value уже «N/M» израсходовано из лимита (растёт, сбрасывается);
//   count    — сегменты «занято 3 из 5»: моментальный снимок, шкала расхода врёт;
//   alive    — сегменты «живых 6 из 6»: чем больше, тем лучше (FreeLLM). Не окно
//              расхода и не исчерпание: пул без живых платформ закрывается флагом
//              balance.available, а не значением окна.
// percent без доли (подписка «в пределах нормы») — без шкалы, значение sans/muted.
import { CircleX, Clock, TriangleAlert } from 'lucide-react';
import type { ProviderQuotaWindow } from '../../types';
import type { WindowPaceInfo } from '../spend/types';
import { C, FONT, FS, SP } from '../../lib/design';
import { ICON_STROKE } from '../../components/ui/icons';
import { fmtReset, fmtResetShort } from '../../lib/rateLimit';

// Неразрывный пробел между числом и единицей (тот же, что в plans.ts: «64 %», «2 ч 40 мин»)
const NBSP = String.fromCharCode(0xA0);

// Тон шкалы по израсходованной доле (тот же порог, что на экране «Использование»).
// ЕДИНСТВЕННОЕ место расчёта тона заливки расхода: зовут и окно квоты, и полоса
// заполнения плана (ProviderPaymentSection.FillBar). exhausted — отдельное состояние
// (лимит израсходован ЦЕЛИКОМ), не тревога «опережаем сброс»: чернильный тон,
// красный оставлен только смыслу опережения (задача 716c2d2b)
export const barTone = (used: number, exhausted = false) =>
  exhausted ? C.exhausted : used >= 90 ? C.danger : used >= 70 ? C.warning : C.success;
export const barTextTone = (used: number, exhausted = false) =>
  exhausted ? C.exhausted : used >= 90 ? C.dangerText : used >= 70 ? C.warningText : C.textHeading;

// Явная подпись исчерпанности: состояние читается без цвета (доступность)
export const EXHAUSTED_LABEL = 'Лимит исчерпан';

export interface QuotaWindowView {
  label: string;
  kind: 'percent' | 'count' | 'consumed' | 'alive';
  usedPct: number | null;        // percent/consumed: израсходованная доля 0..100
  usedCount: number | null;      // count/consumed/alive: занятые/израсходованные/живые единицы
  totalCount: number | null;     // count/consumed/alive: всего (лимит)
  valueText: string;             // «78%», «3 из 5», «101 из 4 000»
  resetsAt: string | null;
  exhausted: boolean;
  // Прогноз окна (WindowPace.Compute на сервере): null — прогноза нет (окно только
  // началось, сброшено или без утилизации). Фронт не пересчитывает — только печатает
  forecast: WindowPaceInfo | null;
}

const COUNT_RE = /^\s*(\d+(?:[.,]\d+)?)\s*\/\s*(\d+(?:[.,]\d+)?)\s*$/;

// Сырое окно из ProviderBalanceInfo → вид. Парсинг не удался — честные null,
// рисуем значение как есть без индикатора (без выдуманных нулей).
export function parseQuotaWindow(w: ProviderQuotaWindow): QuotaWindowView {
  if (w.unit === 'count' || w.unit === 'consumed' || w.unit === 'alive') {
    const m = COUNT_RE.exec(w.value);
    const used = m ? parseFloat(m[1].replace(',', '.')) : null;
    const total = m ? parseFloat(m[2].replace(',', '.')) : null;
    if (w.unit === 'consumed') {
      // Израсходовано из лимита: шкала как у percent (светофор barTone), но числа — из value.
      // usedPct только при total > 0; иначе индикатора нет, значение печатаем как есть
      const usedPct = used !== null && total !== null && total > 0
        ? Math.min(100, Math.max(0, Math.round(used / total * 100)))
        : null;
      return {
        label: w.label, kind: 'consumed', usedPct,
        usedCount: used, totalCount: total,
        valueText: used !== null && total !== null
          ? `${used.toLocaleString('ru-RU')} из ${total.toLocaleString('ru-RU')}`
          : w.value,
        resetsAt: w.resetsAt,
        exhausted: used !== null && total !== null && total > 0 && used >= total,
        forecast: w.forecast ?? null,
      };
    }
    // count/alive: сегменты «N из M», моментальный снимок — шкала расхода врала бы.
    // exhausted только у count (выбор лимита целиком): alive — это живые платформы из
    // всех, чем больше, тем лучше; пул без живых закрывается флагом balance.available,
    // а не «исчерпанием» окна
    return {
      label: w.label, kind: w.unit, usedPct: null,
      usedCount: used, totalCount: total,
      valueText: used !== null && total !== null ? `${used} из ${total}` : w.value,
      resetsAt: w.resetsAt,
      exhausted: w.unit === 'count' && used !== null && total !== null && total > 0 && used >= total,
      forecast: w.forecast ?? null,
    };
  }
  const remaining = parseFloat(w.value);
  const usedPct = isNaN(remaining) ? null : Math.round(Math.min(100, Math.max(0, 100 - remaining)));
  return {
    label: w.label,
    kind: 'percent',
    usedPct,
    usedCount: null,
    totalCount: null,
    valueText: usedPct === null ? w.value : `${usedPct}%`,
    resetsAt: w.resetsAt,
    exhausted: usedPct !== null && usedPct >= 100,
    forecast: w.forecast ?? null,
  };
}

// Длительность в минутах: «2 ч 40 мин», «35 мин», «1 д 3 ч» — разрыв до сброса окна
function durText(min: number): string {
  const d = Math.floor(min / 1440);
  const h = Math.floor((min % 1440) / 60);
  const m = min % 60;
  const parts: string[] = [];
  if (d > 0) parts.push(`${d}${NBSP}д`);
  if (h > 0) parts.push(`${h}${NBSP}ч`);
  if (m > 0 || parts.length === 0) parts.push(`${m}${NBSP}мин`);
  return parts.join(' ');
}

// Разрыв в ДВУХ старших единицах (полная строка): «12 д 23 ч», «2 ч 40 мин» — макет
// spend-window-forecast-alarm-2026-12 §«Длина строки»: тремя единицами не печатаем
function durText2(min: number): string {
  const d = Math.floor(min / 1440);
  const h = Math.floor((min % 1440) / 60);
  const m = min % 60;
  if (d > 0) return h > 0 ? `${d}${NBSP}д ${h}${NBSP}ч` : `${d}${NBSP}д`;
  if (h > 0) return m > 0 ? `${h}${NBSP}ч ${m}${NBSP}мин` : `${h}${NBSP}ч`;
  return `${m}${NBSP}мин`;
}

// Разрыв в ОДНОЙ старшей единице с округлением (короткая строка): ≥ 1 д → «13 д»,
// ≥ 1 ч → «5 ч», иначе «35 мин» — макет §«Длина строки»
function durTextShort(min: number): string {
  const d = Math.floor(min / 1440);
  if (d >= 1) return `${d}${NBSP}д`;
  const h = Math.floor(min / 60);
  if (h >= 1) return `${h}${NBSP}ч`;
  return `${Math.max(1, min)}${NBSP}мин`;
}

// Абсолютная дата без времени: «13 дек.» — короткая строка прогноза
function fmtDateOnly(iso: string): string {
  const d = new Date(iso);
  return isNaN(d.getTime()) ? '' : d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' });
}

// Абсолютная дата со временем: «26 дек. 14:00» — хвост полной строки over.
// Не fmtReset: она относительная («через 3ч 20м», «скоро»), а строка over печатает
// момент сброса, не остаток
function fmtDateShort(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  const time = d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  return `${d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' })} ${time}`;
}

// Строка прогноза окна (П4, макет spend-window-forecast-alarm-2026-12) — ЕДИНСТВЕННЫЙ
// форматтер: short=false — развёрнутое окно и title краткой, short=true — краткая
// карточка (на любой ширине). Арифметики нет: projectedPct, crossingAt, elapsedPct и
// level приходят с сервера (WindowPace.Compute/LevelOf), здесь только склейка и
// округление. Порогов projectedPct здесь НЕТ: тон и вердикт — только из level
// (ответ Андрея 07.12). У over вместо прогноза печатается сброс — «Кончится ≈ скоро»
// у исчерпанного окна неверно. Старый бэк без level: вердикт выводим из crossingAt
// (заполнено ⟺ проекция выше окна), пороги не дублируются
export function paceForecastText(f: WindowPaceInfo, resetsAt: string | null, short = false): string | null {
  const pct = Math.round(f.projectedPct);
  const level = f.level ?? (f.crossingAt ? 'risk' : 'ok');
  if (level === 'over') {
    const when = resetsAt ? fmtDateShort(resetsAt) : '';
    const dur = durText(Math.max(1, Math.round(f.minutesToReset)));
    return `Окно исчерпано — сброс через ${dur}${when ? `, ${when}` : ''}`;
  }
  if (level === 'warn') {
    return short
      ? `≈ ${pct}${NBSP}% к сбросу — впритык`
      : `≈ ${pct}${NBSP}% к сбросу — впритык, запаса почти нет`;
  }
  if (level === 'risk') {
    // Уровень risk без crossingAt (used ≥ 90, но пересечения до сброса нет) — время
    // не называем, остаётся только темп
    if (!f.crossingAt) return `темп ≈ ${pct}${NBSP}% окна`;
    const gapMin = resetsAt
      ? Math.round((new Date(resetsAt).getTime() - new Date(f.crossingAt).getTime()) / 60_000)
      : null;
    if (short) {
      const date = fmtDateOnly(f.crossingAt);
      return gapMin !== null && !isNaN(gapMin) && gapMin > 0
        ? `Кончится ≈ ${date} — на ${durTextShort(gapMin)} раньше сброса`
        : `Кончится ≈ ${date}`;
    }
    const head = `Кончится ≈ ${fmtReset(f.crossingAt)}`;
    return gapMin !== null && !isNaN(gapMin) && gapMin > 0
      ? `${head} — за ${durText2(gapMin)} до сброса · темп ≈ ${pct}${NBSP}% окна`
      : `${head} · темп ≈ ${pct}${NBSP}% окна`;
  }
  return `≈ ${pct}${NBSP}% к сбросу — в пределах окна`;
}

// Тон строки прогноза по уровню СЕРВЕРА (макет §«Состояния и цвета»). Нет уровня или
// незнакомый — нейтральный: пороги на фронте не дублируются
export function paceTone(level?: string | null): string {
  if (level === 'warn') return C.warningText;
  // 'over' — «окно исчерпано»: констатация факта, не тревога — чернильный тон,
  // единый с заливкой исчерпанного бегунка
  if (level === 'over') return C.exhausted;
  if (level === 'risk') return C.dangerText;
  return C.textMuted;
}

// Иконка строки прогноза — цвет не единственный носитель смысла (макет §«Правила»).
// ok и незнакомый уровень — без иконки
export function paceIcon(level?: string | null): 'warn' | 'risk' | 'over' | null {
  return level === 'warn' || level === 'risk' || level === 'over' ? level : null;
}

// Тяжесть тона заливки: danger > warning > success. Сравнение двух готовых уровней —
// арифметикой не считается (макет §«Правила»: «тяжелейший из двух»)
const fillRank = (t: string) => (t === C.danger ? 3 : t === C.warning ? 2 : 1);

// Тон заливки окна: тяжелейший из тона расхода (barTone, пороги 70/90) и тона уровня
// сервера. Окно на 95 % с прогнозом ok остаётся красным; на 40 % с risk — тоже красное.
// Нет уровня или незнакомый — только тон расхода. Исчерпание (флаг exhausted или
// уровень сервера 'over') приоритетнее любого тона: заливка чернильная — исчерпание
// не красное и не жёлтое
export function windowBarTone(used: number, level?: string | null, exhausted = false): string {
  if (exhausted || level === 'over') return C.exhausted;
  const spend = barTone(used);
  const lvl = level === 'risk' ? C.danger : level === 'warn' ? C.warning : null;
  return lvl && fillRank(lvl) > fillRank(spend) ? lvl : spend;
}

// Тяжесть тона текста: dangerText > warningText > textHeading
const textRank = (t: string) => (t === C.dangerText ? 3 : t === C.warningText ? 2 : 1);

// Тон значения окна — то же правило «тяжелейший», что у заливки; исчерпание —
// то же исключение, что у windowBarTone
export function windowValueTone(used: number, level?: string | null, exhausted = false): string {
  if (exhausted || level === 'over') return C.exhausted;
  const spend = barTextTone(used);
  const lvl = level === 'risk' ? C.dangerText : level === 'warn' ? C.warningText : null;
  return lvl && textRank(lvl) > textRank(spend) ? lvl : spend;
}

// Текст строки «прогноза нет» (макет, состояние none). Хвост «— окно только
// началось» — только у окна со временем сброса: у окна без сброса (сервер не
// считает прогноз без resetsAt) хвост вводил бы в заблуждение — окно не «только
// началось», у него просто нет времени сброса (дефект c0b257bd). Арифметики нет:
// решение принимается по наличию resetsAt
export function noForecastText(resetsAt: string | null): string {
  return resetsAt ? 'Прогноза пока нет — окно только началось' : 'Прогноза пока нет';
}

// Строка прогноза с иконкой и жирной головой (макет §«Правила»: жирным — только
// голова тревожной строки, всё до первого тире: «Кончится ≈ 13 дек.», «Окно исчерпано»).
// ЕДИННАЯ разметка строки на оба места: компактная полоска и развёрнутое окно.
// title — полная строка для компактной карточки (ответ Андрея 07.12: короткая — на
// экране, полная — в title и в развёрнутом окне)
export function ForecastLine({ text, level, title, style }: { text: string; level?: string | null; title?: string; style?: React.CSSProperties }) {
  const icon = paceIcon(level);
  const dash = text.indexOf(' — ');
  const boldHead = (level === 'risk' || level === 'over') && dash > 0;
  return (
    <span title={title} style={{
      display: 'flex', alignItems: 'flex-start', gap: SP.xs,
      fontSize: FS.xs, lineHeight: 1.35, color: paceTone(level), ...style,
    }}>
      {icon === 'warn' && <Clock size={12} strokeWidth={ICON_STROKE} style={{ flexShrink: 0, marginTop: 1 }} aria-hidden />}
      {icon === 'risk' && <TriangleAlert size={12} strokeWidth={ICON_STROKE} style={{ flexShrink: 0, marginTop: 1 }} aria-hidden />}
      {icon === 'over' && <CircleX size={12} strokeWidth={ICON_STROKE} style={{ flexShrink: 0, marginTop: 1 }} aria-hidden />}
      <span>
        {boldHead
          ? <><b style={{ fontWeight: 600 }}>{text.slice(0, dash)}</b>{text.slice(dash)}</>
          : text}
      </span>
    </span>
  );
}

// Черта «сейчас» на шкале окна — доля прошедшего окна (forecast.elapsedPct, сервер;
// ответ Андрея 07.12: черта — не «когда кончится»). ЕДИНСТВЕННАЯ разметка черты:
// её зовут и компактная полоска, и развёрнутое окно (макет §«Что значит вертикальная
// черта»). Ореол C.bgWhite — чтобы читалась поверх красной заливки в обеих темах
export function ElapsedTick({ pct, tickHeight, barHeight }: { pct: number; tickHeight: number; barHeight: number }) {
  return (
    <span aria-hidden style={{
      position: 'absolute',
      top: -Math.round((tickHeight - barHeight) / 2),
      height: tickHeight, width: 2, borderRadius: 1,
      left: `calc(${Math.min(100, Math.max(0, pct))}% - 1px)`,
      background: C.textHeading,
      boxShadow: `0 0 0 1px ${C.bgWhite}`,
    }} />
  );
}

// width подписи задаётся параметром labelWidth — у подписок подписи длиннее
// («Неделя · Opus», «Перерасход · месяц»), 64px их обрезает до «Неделя · …»
const labelStyle: React.CSSProperties = {
  flexShrink: 0, fontSize: FS.xs, color: C.textMuted,
  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
};
const valueStyle: React.CSSProperties = {
  flexShrink: 0, minWidth: 34, textAlign: 'right', whiteSpace: 'nowrap',
  fontFamily: FONT.mono, fontSize: FS.xs, fontWeight: 700,
};
// «Спокойное» значение — percent-окно без доли (подписка «в пределах нормы»):
// sans/muted без minWidth, иначе разорвёт ряд моно-значений («в пределах нормы»
// рядом с «78%» уезжало бы и ломало выравнивание). Формулировка та же, что у
// UsageWidget.WindowRow — язык у продукта один.
const resetStyle: React.CSSProperties = {
  flexShrink: 0, minWidth: 56, textAlign: 'right', whiteSpace: 'nowrap',
  fontFamily: FONT.mono, fontSize: FS.xs, color: C.textMuted,
};

const calmValueStyle: React.CSSProperties = {
  flexShrink: 0, textAlign: 'right',
  fontFamily: FONT.sans, fontSize: FS.xs, color: C.textMuted,
};

// Выше этого знаменателя стена плашек перестаёт читаться (~4 ряда десктоп, ~7 на 320px) —
// вместо сегментов дорожка-заливка. Цвет C.info, как у самих сегментов: занятость — не расход,
// светофор barTone врал бы («30 сессий заняты» это ожидание, а не исчерпание)
const MAX_SEGMENTS = 40;

// Сегменты «занято N из M»: занятые — C.info, остальные — C.track. Выше MAX_SEGментов —
// дорожка-заливка тем же C.info. label — слово в title fallback-режима: для квот «Занято»,
// для живых платформ FreeLLM передаётся «Живо» (одно поведение, минус копия разметки).
export function CountSegments({ used, total, label = 'Занято' }: { used: number; total: number; label?: string }) {
  if (total > MAX_SEGMENTS) {
    const pct = Math.min(100, Math.max(2, Math.round(used / total * 100)));
    return (
      <span title={`${label} ${used.toLocaleString('ru-RU')} из ${total.toLocaleString('ru-RU')}`}
        style={{ display: 'block', flex: 1, minWidth: 24, height: 6, borderRadius: 3, background: C.track, overflow: 'hidden' }}>
        <span style={{ display: 'block', width: `${pct}%`, height: '100%', background: C.info }} />
      </span>
    );
  }
  return (
    <span style={{ display: 'flex', gap: 3, flex: 1, minWidth: 0, flexWrap: 'wrap' }}>
      {Array.from({ length: total }, (_, i) => (
        <span key={i} style={{
          display: 'block', width: 14, height: 6, borderRadius: 3,
          background: i < used ? C.info : C.track,
        }} />
      ))}
    </span>
  );
}

// title на ряд для consumed: «Израсходовано 101 из 4 000 · 3%». Доля округляется в ноль при
// ненулевом расходе → «· менее 1%»; при нулевом (или без знаменателя) — без доли
function consumedTitle(w: QuotaWindowView): string | undefined {
  if (w.kind !== 'consumed' || w.usedCount === null || w.totalCount === null) return undefined;
  const base = `Израсходовано ${w.usedCount.toLocaleString('ru-RU')} из ${w.totalCount.toLocaleString('ru-RU')}`;
  if (w.usedPct === null || w.usedCount === 0) return base;
  return w.usedPct === 0 ? `${base} · менее 1%` : `${base} · ${w.usedPct}%`;
}

export function QuotaWindow({ w, dim, labelWidth = 64 }: { w: QuotaWindowView; dim?: boolean; labelWidth?: number }) {
  // percent-окно без доли → «спокойное» sans-значение вместо моно-жирного
  const calmValue = w.kind === 'percent' && w.usedPct === null;
  // Дорожка шкалы — percent/consumed при наличии доли; count/alive рисуют сегменты отдельно.
  // minWidth дорожки страхует от схлопывания в ноль на 320px при длинном значении
  const hasBar = w.kind !== 'count' && w.kind !== 'alive' && w.usedPct !== null;
  const pct = w.usedPct;
  const resetShort = fmtResetShort(w.resetsAt);
  // Тон окна: значение и заливка — тяжелейший из тона расхода и тона уровня сервера
  const level = w.forecast?.level ?? null;
  const valueColor = w.usedPct === null ? C.textMuted : windowValueTone(w.usedPct, level, w.exhausted);
  // Строка прогноза (П4, макет spend-window-forecast-alarm-2026-12): СВОЕЙ строкой
  // под шкалой (раньше — у правого края, распирала колонку значения). Полная строка;
  // без прогноза — «Прогноза пока нет» (макет, состояние none). Только у окон расхода:
  // у count/alive (моментальный снимок) прогноза нет по построению, строка врала бы
  const isSpendWindow = w.kind === 'percent' || w.kind === 'consumed';
  const forecastText = !isSpendWindow ? null
    : w.forecast
      ? paceForecastText(w.forecast, w.resetsAt)
      : noForecastText(w.resetsAt);
  // Черта «сейчас» — доля прошедшего окна; без прогноза черты нет (макет §«Черта»)
  const elapsed = w.forecast?.elapsedPct ?? null;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm }} title={consumedTitle(w)}>
        <span style={{ ...labelStyle, width: labelWidth }} title={w.label}>{w.label}</span>
        {w.kind === 'count' || w.kind === 'alive' ? (
          w.usedCount !== null && w.totalCount !== null
            ? <CountSegments used={w.usedCount} total={w.totalCount} label={w.kind === 'alive' ? 'Живых' : 'Занято'} />
            : <span style={{ flex: 1 }} />
        ) : hasBar && pct !== null ? (
          <span style={{ position: 'relative', flex: 1, minWidth: 24, opacity: dim ? 0.4 : 1 }}>
            <span style={{
              display: 'block', height: 6, borderRadius: 3,
              background: C.track, overflow: 'hidden',
            }}>
              <span style={{ display: 'block', width: `${Math.min(100, Math.max(2, pct))}%`, height: '100%', background: windowBarTone(pct, level, w.exhausted) }} />
            </span>
            {elapsed != null && <ElapsedTick pct={elapsed} tickHeight={12} barHeight={6} />}
          </span>
        ) : (
          <span style={{ flex: 1 }} />
        )}
        <span style={calmValue ? calmValueStyle : { ...valueStyle, color: valueColor }}>{w.valueText}</span>
        {/* Сколько ждать до сброса окна — коротко; полная дата в подсказке. Колонка
            фиксированной ширины, чтобы шкалы соседних окон стояли ровно */}
        {resetShort && (
          <span style={resetStyle} title={`Сброс ${fmtReset(w.resetsAt ?? undefined)}`}>
            ↻ {resetShort}
          </span>
        )}
      </div>
      {forecastText && <ForecastLine text={forecastText} level={level} />}
      {/* Исчерпание читается без цвета: явная подпись. При level='over' не дублируем —
          строка прогноза уже говорит «Окно исчерпано» (тон у неё тот же, C.exhausted) */}
      {isSpendWindow && w.exhausted && level !== 'over' && (
        <span style={{ fontSize: FS.xs, fontWeight: 600, color: C.exhausted }}>{EXHAUSTED_LABEL}</span>
      )}
    </div>
  );
}
