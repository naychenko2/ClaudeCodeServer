// Статусный тег фичи (шапка страницы и view исполнения): единая точка правды — run.state
// (11 значений, бэк Б1 + W4-HOLD-B1): из него бэк выводит bucket строки индекса и порядок;
// тег с ними не расходится.
//
// W5-F3a: модуль выделен из FeaturePageHeader.tsx по хвосту ревью W5-R-F1 (п.9): «чистая»
// модель строки анализа тянула featureRunStatusTag из модуля шапки, и цикл
// FeaturePageHeader ⇄ FeatureAnalysisModel замыкался. Шапка и строка анализа зовут тег
// отсюда; самого тега в шапке больше нет.
//
// Таблица макета — 8 подписей: `idle` («ничего не идёт, не ждёт, не закрыта»)
// показывается как `not_started` — для пользователя фича ещё не началась.
// `stageName` — имя активной стадии (тег «идёт · {этап}»); null — просто «идёт».
// Тон `loop` («Доработка») run.state не возвращает — только фолбэк по индексу.
// `paused`/`draft` (W4-HOLD-F2, feature-hold-1.md §«Теги»): при паузе тон активной
// стадии на бэке остаётся «run» — тег обязан показать «на паузе», а не «идёт»
// (пункт вердикта ревью); тон hold — bgInset + кромка border, НЕ тревожный.

import type { CSSProperties } from 'react';
import { Pause } from 'lucide-react';
import { C, R, SP, FS, FONT } from '../../lib/design';
import { ICON_STROKE } from '../ui/icons';
import { CLOSED_NO_MERGE_STATUS, FINAL_STALE_STATUS, MERGE_PENDING_STATUS, RUN_WORDS, queueLabel, type FeatureStatusTag } from '../../lib/chatGroups';
import type { FeatureQueue, FeatureState } from '../../types/featureRun';

export type FeatureRunTagTone = 'notStarted' | 'run' | 'wait' | 'stop' | 'merge' | 'loop' | 'merged' | 'closed' | 'hold' | 'draft';
export interface FeatureRunTag {
  label: string;
  tone: FeatureRunTagTone;
  // Точка (C.info) у «ждёт вас» / «ждёт согласия на мерж».
  dot?: boolean;
}

// Тег для состояния вне словаря (бэк опередил фронт).
export const UNKNOWN_RUN_TAG: FeatureRunTag = { label: 'статус неизвестен', tone: 'notStarted' };

// Словарь главных слов (Ш9, docs/design/guidelines.md «Словарь состояний») — RUN_WORDS в
// lib/chatGroups: единственный владелец, рядом с общими метками merge_pending/закрытия и
// очереди; здесь — только импорт (доработка Ш9, разрез 8400335c: обратный импорт
// FeatureStatusTag ⇄ chatGroups дал бы цикл, реэкспорта нет). case'ы featureRunStatusTag
// ниже дают те же константы, поэтому разойтись с ними молча не могут. Служебные подписи
// (имя ожидающего, «мерж», «{мин}», дата/длительность) — не слова словаря: их потребитель
// добавляет к слову.

// Удержание для подписи паузы: причина и место в очереди (позицию считает бэк).
export interface FeatureHoldInfo {
  holdReason?: string | null;
  queue?: FeatureQueue | null;
}

// Тег шапки страницы фичи: только состояние, без имени этапа (Ш4б, макет 01-feature-header
// «стало»): имя этапа говорит один раз метастрока шапки, тег его не повторяет. Слово
// «ждёт вас» говорит одна тревога страницы (Ш4), поэтому при waiting тег остаётся
// нейтральным «в работе» (RUN_WORDS.work — то же слово, что короткая форма 360).
// Остальные потребители тега (индекс, рельса, сводка, герой статистики) зовут
// featureRunStatusTag с stageName как раньше — их строки не меняются.
//
// b8e4874c, шаг 3: finalStale — run.finalStaleRequirements непуст (принятый финал
// принят по другому списку требований эпика): тег страницы показывает «финал устарел»
// вместо «не начата» — мерж закрыт до повторной приёмки. Тон wait с точкой (как
// «ждёт согласия на мерж» — ждём решения человека). Подмена — только когда слово
// «не начата»: остальные состояния говорят своё слово, об устаревании говорит плашка
// (FeatureFinalStaleNotice). Индекс и чат-группы не меняются — featureRunStatusTag
// не тронут.
export function featurePageStatusTag(state: FeatureState, hold?: FeatureHoldInfo, finalStale?: boolean): FeatureRunTag {
  const tag = featureRunStatusTag(state, null, hold);
  if (finalStale && tag.label === RUN_WORDS.notStarted) {
    return { label: FINAL_STALE_STATUS, tone: 'wait', dot: true };
  }
  return state === 'waiting' ? { ...tag, label: RUN_WORDS.work } : tag;
}

export function featureRunStatusTag(state: FeatureState, stageName?: string | null, hold?: FeatureHoldInfo): FeatureRunTag {
  switch (state) {
    case 'not_started':
    case 'idle':
      return { label: RUN_WORDS.notStarted, tone: 'notStarted' };
    case 'running':
      return { label: stageName ? `${RUN_WORDS.running} · ${stageName}` : RUN_WORDS.running, tone: 'run' };
    case 'waiting':
      return { label: RUN_WORDS.waiting, tone: 'wait', dot: true };
    case 'stopped':
      return { label: RUN_WORDS.stopped, tone: 'stop' };
    case 'paused':
      // Тон активной стадии при паузе на бэке остаётся «run» — stageName сюда не
      // подмешиваем: при паузе нет «идёт», есть «на паузе» (вердикт ревью W4-HOLD-F2).
      if (hold?.holdReason === 'queue') return { label: queueLabel(hold.queue), tone: 'hold' };
      return { label: RUN_WORDS.paused, tone: 'hold' };
    case 'draft':
      return { label: RUN_WORDS.draft, tone: 'draft' };
    case 'merge_pending':
      return { label: MERGE_PENDING_STATUS, tone: 'merge', dot: true };
    case 'merging':
      return { label: RUN_WORDS.merging, tone: 'run' };
    case 'merged':
      return { label: RUN_WORDS.merged, tone: 'merged' };
    case 'closed':
      // Одна подпись с индексом, «Анализом» и плашкой — общий CLOSED_NO_MERGE_STATUS (Ш1e),
      // не литерал, совпадающий по случайности.
      return { label: CLOSED_NO_MERGE_STATUS, tone: 'closed' };
    default:
      // Состояние вне словаря (бэк опередил фронт) — нейтральный тег, а не undefined.
      return UNKNOWN_RUN_TAG;
  }
}

// Короткая подпись тега для узкой шапки (360): одно слово, а не срез по « · » — у «закрыта без
// мержа» и «ждёт согласия на мерж» разделителя нет, и обрезок получался в 2–4 символа. Полный
// текст остаётся в title обёртки. «в работе» и «в очереди» — устоявшиеся пары, исключения из «слова».
// Левая колонка сравнений — слова словаря (RUN_WORDS и общие метки chatGroups), правая —
// короткие формы: их читает строка чата (chatCardStateWord), своих копий там не заводим.
export function shortRunTagLabel(label: string): string {
  if (label === CLOSED_NO_MERGE_STATUS) return 'закрыта';
  // b8e4874c, шаг 3: «финал устарел» — короткая форма 360 (одно слово).
  if (label === FINAL_STALE_STATUS) return 'устарел';
  if (label === MERGE_PENDING_STATUS || label === RUN_WORDS.waiting) return 'ждёт';
  if (label === UNKNOWN_RUN_TAG.label) return 'неясно';
  if (label === RUN_WORDS.notStarted) return 'новая';
  if (label === RUN_WORDS.paused) return 'пауза';
  if (label.startsWith(RUN_WORDS.work)) return RUN_WORDS.work;
  if (label.startsWith('в очереди')) return 'в очереди';
  return label.split(' · ')[0];
}

// Старый тег индекса (featureStatusTag, 7 тонов) → тег страницы: тоны совпадают
// один в один (loop — только фолбэк по индексу, run.state его не возвращает).
export function toRunTag(t: FeatureStatusTag): FeatureRunTag {
  return { label: t.label, tone: t.tone as FeatureRunTagTone };
}

// Тон → вид (макет §3): не начата/закрыта — bgSelected/textSecondary; идёт —
// bgSelected/textHeading; ждёт/мерж — infoBg/textPrimary (+точка); стоит —
// dangerBg/dangerText + inset-кромка; доработка — warningBg/warningText;
// смержена — successBg/successText. «На паузе» — bgInset + inset-кромка border
// (плашка «утоплена», не тревожная); «черновик» — прозрачный фон, пунктир
// textMuted (не C.dashed: в тёмной теме сливается с фоном, замечание M1).
const TAG_STYLE: Record<FeatureRunTagTone, CSSProperties> = {
  notStarted: { background: C.bgSelected, color: C.textSecondary },
  run:      { background: C.bgSelected, color: C.textHeading },
  wait:     { background: C.infoBg, color: C.textPrimary },
  stop:     { background: C.dangerBg, color: C.dangerText, boxShadow: `inset 0 0 0 1px ${C.danger}` },
  merge:    { background: C.infoBg, color: C.textPrimary },
  loop:     { background: C.warningBg, color: C.warningText },
  merged:   { background: C.successBg, color: C.successText },
  closed:   { background: C.bgSelected, color: C.textSecondary },
  hold:     { background: C.bgInset, color: C.textPrimary, boxShadow: `inset 0 0 0 1px ${C.border}` },
  draft:    { background: 'transparent', color: C.textSecondary, border: `1px dashed ${C.textMuted}` },
};

// Подпись очереди строит хелпер chatGroups.queueLabel (единый формат, R-Q5C-A); здесь
// она только разбирается, чтобы цифры уйти в моно-спан. Признак читаем по подписи,
// чтобы не расширять контракт FeatureRunTag (его сверяют toEqual в соседних тестах).
const QUEUE_LABEL = /^в очереди(?: · (\d+ из \d+))?$/;

// Глиф очереди (макет feature-queue-1, «Тег и глиф»): три полосы 12×2.4, rx 1.2,
// по y 2.5 / 6.8 / 11.1; currentColor и opacity — на самих полосах, не на обёртке.
function QueueGlyph() {
  return (
    <svg data-testid="queue-glyph" aria-hidden width={10} height={10} viewBox="0 0 14 14" style={{ flexShrink: 0 }}>
      <rect x={1} y={2.5} width={12} height={2.4} rx={1.2} fill="currentColor" />
      <rect x={1} y={6.8} width={12} height={2.4} rx={1.2} fill="currentColor" opacity={0.55} />
      <rect x={1} y={11.1} width={12} height={2.4} rx={1.2} fill="currentColor" opacity={0.55} />
    </svg>
  );
}

// Тег: 11/600, поля 1 7, R.sm, строка 16 (макет §1). Точка — у «ждёт вас»/«к мержу».
// «На паузе» — глиф «‖» 10 px currentColor перед подписью (макет feature-hold-1);
// «черновик» — поля 0 6: пунктирная рамка занимает место, её компенсируют полем.
export function StatusTag({ tag, testId, clip }: { tag: FeatureRunTag; testId?: string; clip?: boolean }) {
  const queue = tag.tone === 'hold' ? QUEUE_LABEL.exec(tag.label) : null;
  return (
    <span
      data-testid={testId}
      // При обрезке (360) виден короткий срез — полный текст слова остаётся в title,
      // иначе состояние читается неверно («закрыта» вместо «закрыта без мержа»).
      title={clip ? tag.label : undefined}
      style={{
        display: 'inline-flex', alignItems: 'center', gap: SP.xs, flexShrink: clip ? 1 : 0,
        ...(clip ? { minWidth: 0, maxWidth: '100%', overflow: 'hidden' } : {}),
        fontSize: FS.xs, fontWeight: 600, fontFamily: FONT.sans, lineHeight: '16px',
        ...(tag.tone === 'draft' ? { padding: `0 6px` } : { padding: `${SP.xxs}px ${SP.xs}px` }),
        borderRadius: R.sm, whiteSpace: 'nowrap',
        ...TAG_STYLE[tag.tone],
      }}
    >
      {queue && <QueueGlyph />}
      {tag.tone === 'hold' && !queue && (
        <span aria-hidden style={{ display: 'inline-flex', color: 'currentColor' }}>
          <Pause size={10} strokeWidth={ICON_STROKE} />
        </span>
      )}
      {tag.dot && (
        <span aria-hidden style={{ width: 6, height: 6, borderRadius: R.full, background: C.info, flexShrink: 0 }} />
      )}
      {queue?.[1] ? (
        <>
          {/* префикс подписи — из самой строки (хелпер), не копия формата */}
          {tag.label.slice(0, -queue[1].length)}
          <span data-testid="queue-nums" style={{ fontFamily: FONT.mono }}>{queue[1]}</span>
        </>
      ) : clip ? (
        // обрезка по слову с многоточием, а не посреди слова
        <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>{tag.label}</span>
      ) : tag.label}
    </span>
  );
}
