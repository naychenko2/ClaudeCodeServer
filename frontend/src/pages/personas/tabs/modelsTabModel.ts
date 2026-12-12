// Вкладка «Модели и цепочки» студии персоны: чистая модель строки из серверного
// превью (GET /api/models/preview — ModelsController.Preview). Без React.
//
// ГЛАВНОЕ ПРАВИЛО (комментарий макета personas-canvas, routesCard): назначения на
// клиенте НЕ вычисляются. Модель, уровень, источник и применённое усилие берутся
// из ответа превью как есть (tierOrigin, effortSource, effortApplied, preset);
// при недоступном превью строка не угадывается, а показывает состояние ошибки.

import { effortLabel } from '../../../lib/effort';
import { modelLabel, modelProvider } from '../../../lib/models';
import { formatEffectiveLine, effortSourceLabel, tierOriginText } from '../../../lib/presets';
import { TIER_TITLE, type ModelTierKey } from '../../../lib/modelTiers';
import type { ModelPreviewResponse } from '../../../features/specialties/types';

// Состояние запроса строки: загрузка, ошибка (без догадок о маршруте), пустой резолв, данные
export type ChainRowStatus = 'loading' | 'error' | 'empty' | 'ok';

export interface ChainRowModel {
  status: ChainRowStatus;
  // Заголовок строки: «Сильная» / «Средняя» / «Слабая» (уровень ячейки) или «Новый чат»
  title: string;
  // Тег усилия: «Усилие: Высокий» либо «Усилие по умолчанию» (effortApplied из превью)
  effortTag: string;
  // Порядок попыток: цепочка ответа (первая модель + фолбэк) ИЛИ одна модель
  steps: { id: string; label: string }[];
  noReserve: boolean;
  // Раскрытие пресета, если значение было preset:{id}
  presetName: string | null;
  presetBroken: boolean;
  // «Уровень: у персоны» — tierOrigin ответа; null — источник неизвестен (части нет)
  tierOriginLine: string | null;
  // «Модель: … · Усилие: …» — источники из превью, без пересчёта
  sourceLine: string | null;
  // «На локальной модели облегчённый контекст включён всегда» (ADR-042)
  localHint: boolean;
  // Готовая строка-итог «Сейчас пойдёт: …» (формат lib/presets.formatEffectiveLine)
  headline: string | null;
}

// «Модель: <источник>» — те же формулировки, что в хвосте formatEffectiveLine
function sourceText(source: ModelPreviewResponse['source'], specialtyName?: string): string {
  switch (source) {
    case 'persona-model': return 'из персоны';
    case 'persona-cell': return 'из ячейки персоны';
    case 'specialty-cell': return `от специальности${specialtyName ? ` «${specialtyName}»` : ''}`;
    case 'owner-slot': return 'из ваших «Моделей по умолчанию»';
    case 'instance-slot': return 'из общих «Моделей по умолчанию»';
    case 'place-assignment': return 'из назначения места';
    case 'explicit': return 'задана явно';
    default: return '—';
  }
}

// Строка-модель одной ячейки (или базы — «Новый чат») из ответа превью.
// `title` — заголовок строки: TIER_TITLE ячейки либо «Новый чат» для базы.
export function buildChainRow(
  status: Exclude<ChainRowStatus, 'ok'> | 'data',
  d: ModelPreviewResponse | null,
  opts: { title: string; specialtyName?: string },
): ChainRowModel {
  const base = {
    title: opts.title,
    effortTag: 'Усилие по умолчанию',
    steps: [] as ChainRowModel['steps'],
    noReserve: false,
    presetName: null,
    presetBroken: false,
    tierOriginLine: null,
    sourceLine: null,
    localHint: false,
    headline: null,
  };
  if (status === 'loading') return { ...base, status: 'loading' };
  if (status === 'error') return { ...base, status: 'error' };

  // Битый пресет: «цепочка удалена» — это и есть ответ, маршрут не угадываем
  if (d?.preset?.broken) {
    return {
      ...base, status: 'ok', presetBroken: true,
      headline: `Сейчас пойдёт: модель по умолчанию — цепочка${d.preset.name ? ` «${d.preset.name}»` : ''} удалена`,
    };
  }
  if (!d?.model) return { ...base, status: 'empty' };

  // Маршрут: готовая цепочка хода (модель + план фолбэма, ADR-007 §4); без цепочки
  // показывается одна модель и пометка «Без резерва» — автоматической замены нет.
  const ids = d.chain?.length ? d.chain : [d.model];
  const steps = ids.map(id => ({ id, label: modelLabel(id) }));
  const originText = d.tierOrigin ? tierOriginText(d.tierOrigin) : null;
  return {
    ...base,
    status: 'ok',
    effortTag: d.effortApplied ? `Усилие: ${effortLabel(d.effortApplied)}` : 'Усилие по умолчанию',
    steps,
    noReserve: steps.length <= 1,
    presetName: d.preset?.name ?? null,
    tierOriginLine: originText ? `Уровень: ${originText}` : null,
    sourceLine: `Модель: ${sourceText(d.source, opts.specialtyName)} · Усилие: ${effortSourceLabel(d.effortSource, opts.specialtyName)}`,
    localHint: modelProvider(steps[0].id).startsWith('local'),
    headline: formatEffectiveLine(d, { specialtyName: opts.specialtyName }),
  };
}

// Заголовки ячеек по уровням (макет: tierRow с «· основная» у активного —
// активный уровень берётся из поля tier ответа базы, не угадывается)
export function tierTitleOf(tier: ModelTierKey): string {
  return TIER_TITLE[tier];
}

// Блок «Как выбирается модель» (макет routesCard > details) — текст из макета,
// формула резолва живёт на бэке, здесь только подпись.
export const HOW_MODEL_CHOSEN = {
  summary: 'Как выбирается модель',
  text: 'Для задачи сначала проверяется её уровень, затем уровень этапа, персоны, специальности '
    + 'и места запуска. В цепочке показан порядок попыток при допустимом отказе. '
    + 'Без цепочки автоматической замены нет.',
  note: 'Пример для нового запуска. В начатом чате сохраняется выбранная пара. '
    + 'Поставщик может скорректировать усилие.',
};

// Текст ошибки строки: не «неизвестно», а честное «превью недоступно» — при
// недоступном превью фактический маршрут не угадывается (coverage.md, раздел 4)
export const PREVIEW_ERROR_TEXT = 'Превью недоступно — маршрут не показан.';
export const PREVIEW_LOADING_TEXT = 'Загружаю превью…';
export const PREVIEW_EMPTY_TEXT = 'Резолв пуст — модель не назначена.';