// Проектный каталог выбора модели (фича «Запрещённые провайдеры в локальных проектах»,
// шаги B4 → F1). Чат ЛОКАЛЬНОГО проекта (host='device' в матрице capabilities) читает
// пикер из серверной проекции GET /api/models?projectId= — запрещённый провайдер
// (HiddenInLocalProjects) в ней убран из всех трёх выходов: providers, models,
// assignments. Серверный проект и личный чат (проекта нет) остаются на глобальном
// каталоге — он запрашивается без projectId.
//
// Файл отделён от lib/models.ts намеренно: здесь ТОЛЬКО типы и чистые функции над
// каталогом — без рантайм-зависимостей (типы импортируются type-only). Стор, загрузчик
// и хук (useProjectCatalog) живут в lib/models.ts — тот же паттерн стора
// (useSyncExternalStore), что у глобального каталога там же. Компоненты с тестовыми
// моками lib/models берут хелперы отсюда: мок не должен терять новые экспорты.

import type { ModelOption, ProviderCapabilities, UsageKey } from './models';

// Состояние проекции: loading — запрос в полёте (пустая проекция, глобальные варианты
// НЕ подставляются), ready — проекция получена, error — запрос упал (тоже пустая).
export type CatalogStatus = 'loading' | 'ready' | 'error';

export interface ModelCatalog {
  models: ModelOption[];
  providers: Record<string, ProviderCapabilities>;
  assignments: Record<string, string | null>;
  status: CatalogStatus;
}

// Стабильная заглушка «запрос в полёте» — снимок для useSyncExternalStore до первого
// ответа (ссылка неизменна, ререндер-цикла не даёт)
export const PROJECT_CATALOG_LOADING: ModelCatalog = {
  models: [], providers: {}, assignments: {}, status: 'loading',
};

// Ключ провайдера из ключа аккаунта («opencode-go#2» → «opencode-go»); прочее — как есть.
// Живёт здесь (чистый модуль без рантайм-зависимостей), чтобы импортёры вроде
// providerLimit не тянули в каждый свой бандл тяжёлый lib/models (api, defaultPersona,
// signalr); стор-каталог в lib/models реэкспортит её для существующих потребителей
export function providerKeyOf(key: string): string {
  const i = key.indexOf('#');
  return i < 0 ? key : key.slice(0, i);
}

// Провайдер проекции доступен (available=false с бэка — нет; флага нет — да, как
// у providerAvailable глобального каталога)
export function catalogProviderAvailable(catalog: ModelCatalog, key: string): boolean {
  return catalog.providers[key]?.available !== false;
}

// Провайдер проекции локальный (свой движок на машине) — для группы «Локальные»
export function catalogIsLocalProvider(catalog: ModelCatalog, key: string): boolean {
  return !!catalog.providers[key]?.isLocal;
}

// Подпись провайдера проекции: displayName строки, иначе ключ с заглавной (как
// providerLabel глобального каталога, но по строкам ЭТОЙ проекции)
export function catalogProviderLabel(catalog: ModelCatalog, key: string): string {
  return catalog.providers[key]?.displayName
    ?? (key === 'claude' ? 'Claude' : key.charAt(0).toUpperCase() + key.slice(1));
}

// Провайдер модели по значению из СТРОК проекции. Пустое значение («По умолчанию») —
// провайдер модели назначения места (assignments этой проекции: запрещённое назначение
// бэк заменяет null, и тогда за модель отвечает CLI — «claude»)
export function catalogModelProvider(catalog: ModelCatalog, value: string | null | undefined, usage: UsageKey): string {
  if (!value) {
    const assigned = catalog.assignments[usage] ?? '';
    return assigned ? catalogModelProvider(catalog, assigned, usage) : 'claude';
  }
  const fromCatalog = catalog.models.find(m => m.value === value)?.provider;
  if (fromCatalog) return fromCatalog;
  const v = value.toLowerCase();
  return Object.keys(catalog.providers).find(key => key !== 'claude' && v.startsWith(key)) ?? 'claude';
}

// Пункт «По умолчанию» из назначений проекции. Подпись модели — через резолвер
// вызывающего (модель назначения лежит в общем каталоге строк).
export function catalogDefaultOption(
  catalog: ModelCatalog,
  usage: UsageKey,
  labelOf: (value: string) => string,
): ModelOption {
  const m = catalog.assignments[usage] ?? '';
  return {
    value: '',
    label: m ? `По умолчанию (${labelOf(m)})` : 'По умолчанию',
    description: m
      ? 'Модель из настроек — назначена этому виду чатов'
      : 'Не задана — модель выбирает CLI',
    contextWindow: m ? catalog.models.find(x => x.value === m)?.contextWindow : undefined,
    // Цена пункта — класс провайдера назначенной модели в ЭТОЙ проекции
    costTier: m ? catalog.providers[catalogModelProvider(catalog, m, usage)]?.costTier ?? null : null,
  };
}

// «Старый выбор» (F1/OldSelection): сохранённая модель чата не встречается в каталоге
// (запрещена в этом проекте или проекция ещё грузится) — нейтральное «Модель» показывают
// ТОЛЬКО места выбора модели чата: меню пикера, шторка/список «Чем отвечает», мобильный
// чип. Шапка чата и лента сообщений берут имена из глобального каталога — это вне
// инварианта F1 и остаётся так по решению. Сам сохранённый выбор не меняется — только
// показ. Пустое значение (модель не выбрана) «старым» не считается.
export function staleCatalogSelection(
  catalog: ModelCatalog | null | undefined,
  model: string | null | undefined,
): boolean {
  return !!catalog && !!model && !catalog.models.some(m => m.value === model);
}