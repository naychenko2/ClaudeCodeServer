// Модель «шапки в теле» страницы фичи (Ш4а, макет chat-redesign-2026-11/01-feature-header
// «стало»): один счётчик шагов, число этапов, ОДНА полоса по шагам и ОДНО число срока.
// Чистые функции без React — под vitest.
//
// Один срок на страницу (аудит 2.3 п.2): formatDuration(brief.eta.minutes) вызывается здесь
// ровно один раз — consumers (шапка и карточка «Срок» на «Ходе») получают готовую строку и
// сами ничего не форматируют. Оценка `run.meta.etaMinutes` из метастроки убрана: второй
// срок, считаемый из другого источника, и есть тот контраст, который находил аудит.
import { formatDuration } from '../../lib/chatGroups';
import type { FeatureEta } from '../../lib/featurePage';
import type { StepProgress } from '../../lib/featureProgress';
import type { FeatureRunMeta } from '../../types/featureRun';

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

export interface FeatureHeaderModel {
  stepsLine: string | null;
  stagesLine: string | null;
  progressPct: number | null;
  etaText: string | null;
}

// Общая модель шапки: одна сборка на страницу и один вызов форматтера срока. Её результат
// читают шапка (FeaturePageHero) и карточка «Срок» (FeatureEtaCard) — значение одно.
export function buildFeatureHeaderModel(
  meta: FeatureRunMeta | null | undefined,
  stepProgress: StepProgress | null | undefined,
  eta: FeatureEta | null | undefined,
): FeatureHeaderModel {
  return {
    stepsLine: stepsCountLine(stepProgress),
    stagesLine: stagesMetaLine(meta),
    progressPct: stepsProgressWidth(stepProgress),
    etaText: featureEtaText(eta),
  };
}
