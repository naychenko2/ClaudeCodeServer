// Модель «шапки в теле» страницы фичи (Ш4а, макет chat-redesign-2026-11/01-feature-header
// «стало»): один счётчик шагов, число этапов, ОДНА полоса по шагам и ОДНО число срока.
// Чистые функции без React — под vitest.
//
// Один срок на страницу (аудит 2.3 п.2): formatDuration(brief.eta.minutes) вызывается здесь
// ровно один раз — consumers (шапка и карточка «Срок» на «Ходе») получают готовую строку и
// сами ничего не форматируют. Оценка `run.meta.etaMinutes` из метастроки убрана: второй
// срок, считаемый из другого источника, и есть тот контраст, который находил аудит.
import { formatDuration } from '../../lib/chatGroups';
import { plural } from '../../lib/plural';
import type { FeatureEta } from '../../lib/featurePage';
import type { StepProgress } from '../../lib/featureProgress';
import type { FeatureRunMeta, FeatureSummary, FeatureVerdicts } from '../../types/featureRun';

// «эпик 57dfe3b7 · 13.11»: короткий id — первые 8 знаков; дата — локальные дд.мм.
// Нет id — строки нет (null); нет/битая даты — только «эпик {id}».
// В шапке этой строки нет (аудит 2.3 п.8): её показывает пункт «⋯» → «О фиче».
export function epicMetaLine(epicId: string | null | undefined, createdAt: string | null | undefined): string | null {
  if (!epicId) return null;
  const short = epicId.slice(0, 8);
  const t = createdAt ? new Date(createdAt) : null;
  if (!t || Number.isNaN(t.getTime())) return `эпик ${short}`;
  const dd = String(t.getDate()).padStart(2, '0');
  const mm = String(t.getMonth() + 1).padStart(2, '0');
  return `эпик ${short} · ${dd}.${mm}`;
}

function branchesLabel(n: number): string {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return `${n} ветка идёт параллельно`;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return `${n} ветки идут параллельно`;
  return `${n} веток идут параллельно`;
}

// «22 из 32 шагов» — по корзинам трекера (stepProgress), как их отдаёт бэк: фронт ничего
// не досчитывает. Нет stepProgress или total 0 (пустая/старая фича) — строки нет.
// «шагов» — родительный падеж после всей пары «N из M» («двадцать два из тридцати двух
// шагов»): он не зависит от знаменателя. Склонение по числу — в переходе «Все N шагов ›»
// (FeatureVolumeCard), там, где число считает предмет напрямую.
export function stepsCountLine(sp: StepProgress | null | undefined): string | null {
  if (!sp || sp.total <= 0) return null;
  return `${sp.accepted} из ${sp.total} шагов`;
}

// «4 из 10 этапов · 2 ветки идут параллельно» — этапы только числом (аудит 2.3 п.3: своей
// полосы у этапов нет). Оценки срока здесь нет (аудит 2.3 п.2). У легаси-фичи
// (stagesTotal 0) и без meta строки нет.
export function stagesMetaLine(meta: FeatureRunMeta | null | undefined): string | null {
  if (!meta || meta.stagesTotal <= 0) return null;
  const parts = [`${meta.stagesDone} из ${meta.stagesTotal} этапов`];
  if (meta.parallelBranches > 0) parts.push(branchesLabel(meta.parallelBranches));
  return parts.join(' · ');
}

// Ширина единственной полосы — по шагам: принято/всего, %. Это НЕ meta.progressPct
// (тот считался по этапам — вторая шкала, которую аудит и просил убрать). total 0 или
// нет данных — null (полосы нет).
export function stepsProgressWidth(sp: StepProgress | null | undefined): number | null {
  if (!sp || sp.total <= 0) return null;
  return Math.min(100, Math.max(0, Math.round((sp.accepted / sp.total) * 100)));
}

// Единственный форматтер срока страницы: «меньше минуты» | «≈ 2 ч 30 мин». Нет eta — null
// (ни одной оценки нет — карточка показывает своё пустое состояние).
export function featureEtaText(eta: FeatureEta | null | undefined): string | null {
  if (!eta) return null;
  return eta.minutes < 1 ? 'меньше минуты' : `≈ ${formatDuration(eta.minutes)}`;
}

// Дата мержа: валидная mergedAt — есть; null/мусор — нет (тот же критерий, что у героя
// FeatureClosedSummary: невалидная дата остаётся «без мержа»).
function mergedDate(summary: FeatureSummary): Date | null {
  const merged = summary.mergedAt ? new Date(summary.mergedAt) : null;
  return merged && !Number.isNaN(merged.getTime()) ? merged : null;
}

// Строка состояния смерженной/закрытой фичи (Ш4б, макет 01 «стало», «26 ноября · шла
// 9 дн 8 ч»): состояние называет тег, строка добавляет к нему только дату и длительность —
// своего слова состояния в ней нет. Закрытой без мержа тег уже говорит «закрыта без мержа»:
// строка не повторяет его — остаётся одна длительность. Нет summary или нет длительности
// («шла 0 мин» — не про фичу) — строки нет.
export function closedStateLine(summary: FeatureSummary | null | undefined): string | null {
  if (!summary) return null;
  const took = summary.durationMinutes > 0 ? `шла ${formatDuration(summary.durationMinutes)}` : null;
  const merged = mergedDate(summary);
  if (!merged) return took;
  const date = merged.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' });
  return took ? `${date} · ${took}` : date;
}

// Одна строка счётчиков смерженной/закрытой фичи (Ш4б): «319 шагов · 63 возврата ·
// 22 открыто после мержа» — вместо трёх карточек героя. Склонение меток — по числу
// (тот же приём, что «Все N шагов»). «Возвраты» — только настоящие, verdicts.returned
// (FP-H1): нет verdicts (старый ответ) — сегмента нет, не падаем. У закрытой без мержа
// — «открыто», без ложного «после мержа» (Ш4б; «открыто после мержа» остаётся у смерженной,
// неизменяемая подпись FP-R3). Нет summary — строки нет.
export function closedCountersLine(
  summary: FeatureSummary | null | undefined,
  verdicts: FeatureVerdicts | null | undefined,
  tailsCount: number,
): string | null {
  if (!summary) return null;
  const merged = mergedDate(summary) != null;
  const parts = [`${summary.steps} ${plural(summary.steps, 'шаг', 'шага', 'шагов')}`];
  if (verdicts?.returned != null) {
    parts.push(`${verdicts.returned} ${plural(verdicts.returned, 'возврат', 'возврата', 'возвратов')}`);
  }
  parts.push(`${tailsCount} ${merged ? 'открыто после мержа' : 'открыто'}`);
  return parts.join(' · ');
}

// Строка доработок в метастроке смерженной фичи (макет 01 «доработки: 2 из 2»): числа
// без склонений (тот же формат, что «Доработки: A из T» в прежнем герое). Нет followUp
// или total 0 — строки нет.
function followUpLine(followUp: { total: number; accepted: number } | null | undefined): string | null {
  if (!followUp || followUp.total <= 0) return null;
  return `доработки: ${followUp.accepted} из ${followUp.total}`;
}

export interface FeatureHeaderModel {
  stepsLine: string | null;
  stagesLine: string | null;
  // Имя активной стадии — один раз в метастроке (Ш4б): из brief.now.stage, того же
  // источника, что сводка; в теге его нет.
  activeStageLine: string | null;
  progressPct: number | null;
  etaText: string | null;
  // Смерженной/закрытой (Ш4б): строка состояния и строка счётчиков со ссылкой на «Разбор»;
  // работающих полей (шаги/этапы/срок/полоса) у них нет — состояние уже названо тегом.
  closedStateLine: string | null;
  countersLine: string | null;
  followUpLine: string | null;
}

// Источник строки состояния и счётчиков для завершённой фичи (Ш4б): поля run как есть —
// форматирование одно здесь, на странице. summary нет (старый ответ без итога) — ветки нет.
export interface ClosedHeaderSource {
  summary: FeatureSummary | null | undefined;
  // run.verdicts как есть (FP-H1): «возвраты» — только verdicts.returned.
  verdicts?: FeatureVerdicts | null;
  // run.postMergeTails.length
  tailsCount?: number;
  // run.stepProgress.followUpTotal/followUpAccepted (FS-PB2) — строка «доработки: A из T».
  followUp?: { total: number; accepted: number } | null;
}

// Общая модель шапки: одна сборка на страницу и один вызов форматтера срока. Её результат
// читают шапка (FeaturePageHero) и карточка «Срок» (FeatureEtaCard) — значение одно.
// closed.summary передан (смерженная/закрытая) — модель собрана по нему: работающие поля
// (шаги/этапы/срок/полоса) null — у завершённой фичи их нет.
export function buildFeatureHeaderModel(
  meta: FeatureRunMeta | null | undefined,
  stepProgress: StepProgress | null | undefined,
  eta: FeatureEta | null | undefined,
  activeStage: string | null = null,
  closed: ClosedHeaderSource | null = null,
): FeatureHeaderModel {
  if (closed?.summary) {
    return {
      stepsLine: null,
      stagesLine: null,
      activeStageLine: null,
      progressPct: null,
      etaText: null,
      closedStateLine: closedStateLine(closed.summary),
      countersLine: closedCountersLine(closed.summary, closed.verdicts, closed.tailsCount ?? 0),
      followUpLine: followUpLine(closed.followUp),
    };
  }
  return {
    stepsLine: stepsCountLine(stepProgress),
    stagesLine: stagesMetaLine(meta),
    activeStageLine: activeStage || null,
    progressPct: stepsProgressWidth(stepProgress),
    etaText: featureEtaText(eta),
    closedStateLine: null,
    countersLine: null,
    followUpLine: null,
  };
}
