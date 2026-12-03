import { useState } from 'react';
import { C, R, FS, FONT, TB } from '../../lib/design';
import { STAGE_NAME } from '../../lib/chatGroups';
import { getPersonaById } from '../../lib/personas';
import { PersonaAvatar } from '../../features/personas/PersonaAvatar';
import { Tooltip } from '../ui/Tooltip';
import type { FeatureStage, StageKey } from '../../types/featureRun';

// Общие элементы экранов фичи: имя этапа, ЕДИНСТВЕННАЯ формулировка состояния этапа,
// длительность «≈», чип модели, аватар исполнителя. Живые потребители: «Разбор»
// (FeatureReviewHistory), вкладки «Чаты»/«Задачи»/«События», модель Ганта (FeatureLaneModel),
// граф процессов (FeatureProcessGraph), область этапов (FeatureStageArea).
// Мёртвые подкомпоненты снятой вкладки «Хронология» (статусы исполнителей, строка
// «оценивает →», ExecutorRow, чистые функции статуса шага) удалены вместе с ней (839625718).

// === Чистые функции (тестируются в node, без DOM) ===

// Имя этапа по ключу (порядок жизненного цикла: cut → plan → prod → review → qa → final → merge).
export function stageName(key: StageKey): string {
  return STAGE_NAME[key] ?? key;
}

// Подпись состояния этапа (макет §5) — ЕДИНСТВЕННЫЙ источник слова о состоянии стадии
// на весь экран, включая Гант (доработка Ш2b по ревью c51cd49c): done — нет;
// wait — «нужен ответ», stopped — «стоит»; факт идущей задачи (runningSince) — «идёт»
// при любом state; иначе по state: active (run/loop) — «идёт», pending — «впереди»,
// skipped/absent — «не было».
// Порядок проверки — смысл, а не техника (решение по находкам 1–2): тон wait/stopped
// важнее «идёт» — ждущая ответа или вставшая стадия не «идёт», даже когда по ней есть
// живой ход (после Ш2c runningSince приходит при любом state: FeatureProjector IsRunning).
// runningSince важнее state — Гант и строка отвечают на вопрос «работа началась или нет»,
// не пересчитывая state (его семантику читают рельса индекса, MCP, тон).
// overlapsActive — «идёт параллельно» — только без тона и без идущей задачи.
// Слово и тон выводятся вместе (одна пара StageStatus): потребители не выводят их
// из разных признаков — Гант несёт эту пару через lane.status (FeatureLaneModel).
export interface StageStatus {
  text: string;
  tone: 'muted' | 'info' | 'danger';
}
export function stageStatusLabel(stage: FeatureStage): StageStatus | null {
  if (stage.state === 'done') return null;
  if (stage.tone === 'wait') return { text: 'нужен ответ', tone: 'info' };
  if (stage.tone === 'stopped') return { text: 'стоит', tone: 'danger' };
  if (stage.runningSince != null) return { text: 'идёт', tone: 'muted' };
  if (stage.state === 'active') {
    if (stage.overlapsActive) return { text: 'идёт параллельно', tone: 'muted' };
    return { text: 'идёт', tone: 'muted' };
  }
  if (stage.state === 'pending') return { text: 'впереди', tone: 'muted' };
  return { text: 'не было', tone: 'muted' };
}

// Длительность «≈» (макет §5): минуты → «≈ N мин» / «≈ N ч M мин»; 0/null — null.
export function stageDurationLabel(approxMinutes?: number | null): string | null {
  if (!approxMinutes || approxMinutes <= 0) return null;
  if (approxMinutes < 60) return `≈ ${approxMinutes} мин`;
  const h = Math.floor(approxMinutes / 60);
  const m = approxMinutes % 60;
  return m > 0 ? `≈ ${h} ч ${m} мин` : `≈ ${h} ч`;
}

// === Подкомпоненты ===

// Чип модели (макет §5/§7): mono 10, «Opus»/«Sonnet»/«Qwen»/«Авто»; «Авто» раскрывается —
// подсказка с полной моделью (modelFull). Подсказка — по наведению, фокусу и тапу (Tooltip).
// Доступность (ревью фронта 1, minor 3): tabIndex=0 + role="button" — чип фокусируется
// с клавиатуры, подсказка показывается по фокусу (не только по тапу на 360).
export function ModelChip({ label, full, isMobile = false }: { label: string; full?: string | null; isMobile?: boolean }) {
  const [tapped, setTapped] = useState(false);
  const [focused, setFocused] = useState(false);
  const tip = full ? (label === 'Авто' ? `Модель: ${full}` : full) : null;
  // Активация: клик (десктоп и мобайл) + Enter/Space (role="button" обязана реагировать
  // на клавиатуру, не только на фокус). Тап/нажатие переключает подсказку.
  const activate = () => setTapped(v => !v);
  const chip = (
    <span
      data-testid="timeline-model-chip"
      role="button"
      tabIndex={0}
      onClick={activate}
      onKeyDown={e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activate(); }
      }}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      style={{
        fontFamily: FONT.mono, fontSize: FS.xxs, fontWeight: 700,
        color: C.textSecondary, background: C.bgSelected,
        borderRadius: R.sm, padding: '0 4px', whiteSpace: 'nowrap', flexShrink: 0,
        minHeight: isMobile ? TB.iconHitMobile : undefined,
        display: 'inline-flex', alignItems: 'center',
        cursor: 'pointer',
      }}
    >
      {label}
    </span>
  );
  if (!tip) return chip;
  return (
    <Tooltip content={tip} focused={tapped || focused}>
      {chip}
    </Tooltip>
  );
}

// Аватар исполнителя (18): персона по personaId; не найдена — нейтральный круг (без инициалов).
// Экспортируется: тот же аватар рисуют вкладки «Чаты»/«Задачи»/«События».
export function ExecutorAvatar({ personaId }: { personaId: string | null }) {
  if (personaId) {
    const persona = getPersonaById(personaId);
    if (persona) return <PersonaAvatar persona={persona} size={18} />;
  }
  return (
    <span
      aria-hidden
      style={{
        width: 18, height: 18, borderRadius: R.full, flexShrink: 0,
        background: C.bgSelected, color: C.textMuted,
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        fontFamily: FONT.sans, fontSize: FS.xxs, fontWeight: 700,
      }}
    >
      ?
    </span>
  );
}
