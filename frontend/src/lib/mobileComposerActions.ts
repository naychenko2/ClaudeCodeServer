// M2-B2: видимость и порядок раздела «Действия» мобильной шторки «+» композера.
//
// Контракт соседей: видимость и порядок хранятся ПО КЛЮЧУ ДЕЙСТВИЯ и по владельцу
// поверхности. Владелец здесь — сама поверхность: у десктопного композера она занята
// ('composer' → cc_composer_hidden, hooks/useActionVisibility.ts), мобильной шторке
// выделен ОТДЕЛЬНЫЙ ключ cc_mobile_composer_actions. «Настроить кнопки» не изменяет
// десктопные настройки: два стора не пересекаются, и скрытие мобильной команды
// не трогает полосу десктопа (и наоборот).
//
// Хранится набор СКРЫТЫХ ключей и массив порядка — как у useActionVisibility:
// пустой набор = «всё на виду», дефолт не требует записи и переживает появление
// новых действий (новое действие сразу видно, а не прячется задним числом).
// Хранение локальное (localStorage), настройка чисто локальная — у другого
// устройства свои привычки. Формат — JSON-объект { hidden, order }.
//
// Скрытая команда НЕ исчезает из мира: полный список живёт в самой шторке
// «Настроить кнопки» (там видно и скрытые, и порядок), а каталог команд через «/»
// в поле ввода не зависит от этой настройки вовсе.

import { useEffect, useState } from 'react';

// Порядок дефолта — порядок показа в шторке до первой настройки
export const MOBILE_ACTION_KEYS = ['phrases', 'commands', 'worktree'] as const;
export type MobileActionKey = (typeof MOBILE_ACTION_KEYS)[number];

// Подписи — для шторки настройки
export const MOBILE_ACTION_LABELS: Record<MobileActionKey, string> = {
  phrases: 'Быстрые фразы',
  commands: 'Команды',
  worktree: 'Отдельное дерево',
};

export interface MobileActionConfig {
  // Скрытые ключи (пусто = всё на виду)
  hidden: string[];
  // Порядок ключей (неполный допустим: отсутствующие applyMobileActionOrder
  // дописывает в конец в дефолтном порядке)
  order: string[];
}

const STORE_KEY = 'cc_mobile_composer_actions';
const CHANGE_EVENT = 'cc-mobile-composer-actions-change';

type Store = Pick<Storage, 'getItem' | 'setItem'>;

const isKnownKey = (k: string): k is MobileActionKey =>
  (MOBILE_ACTION_KEYS as readonly string[]).includes(k);

function parseConfig(raw: string | null): MobileActionConfig | null {
  if (raw === null) return null;
  const parsed = JSON.parse(raw) as Partial<MobileActionConfig>;
  if (!parsed || typeof parsed !== 'object') return null;
  const arr = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  // Чужие и уже несуществующие ключи вычищаем: набор виден в шторке настройки
  return {
    hidden: arr(parsed.hidden).filter(isKnownKey),
    order: arr(parsed.order).filter(isKnownKey),
  };
}

// null — настройки нет вовсе (в т.ч. когда localStorage недоступен): вызывающий
// возьмёт дефолт. Битое значение — то же «нет настройки»: настройка косметическая,
// ради неё интерфейс падать не должен
export function readMobileActionConfig(store?: Store): MobileActionConfig | null {
  try {
    return parseConfig((store ?? localStorage).getItem(STORE_KEY));
  } catch {
    return null;
  }
}

// Конфиг с дефолтом: для хука и чистого расчёта
export function readMobileActions(store?: Store): MobileActionConfig {
  return readMobileActionConfig(store) ?? { hidden: [], order: [] };
}

function writeConfig(cfg: MobileActionConfig, store?: Store): void {
  try {
    (store ?? localStorage).setItem(STORE_KEY, JSON.stringify(cfg));
    // Свои экземпляры оповещаем сами: нативный storage-евент стреляет только
    // в чужих вкладках (тот же приём, что в useActionVisibility)
    window.dispatchEvent(new CustomEvent(CHANGE_EVENT));
  } catch { /* приватный режим — живём без сохранения */ }
}

// Чистый расчёт: видимые ключи в настроенном порядке. Ключей, которых нет
// в сохранённом порядке, — в конец, в дефолтном. Скрытые из выдачи убрать
export function applyMobileActionOrder(
  cfg: MobileActionConfig,
  keys: readonly MobileActionKey[] = MOBILE_ACTION_KEYS,
): MobileActionKey[] {
  const visible = keys.filter(k => !cfg.hidden.includes(k));
  const byOrder = cfg.order.filter((k): k is MobileActionKey =>
    visible.includes(k as MobileActionKey));
  const rest = visible.filter(k => !byOrder.includes(k));
  return [...byOrder, ...rest];
}

// Перестановка ключа внутри видимого списка (swap с соседом поdelta).
// В хранимом порядке лежат видимые ключи в новом порядке; скрытые дописывает
// applyMobileActionOrder при показе — своего места в массиве порядка они не держат
export function moveMobileAction(key: MobileActionKey, delta: number, store?: Store): void {
  const cfg = readMobileActions(store);
  const cur = applyMobileActionOrder(cfg);
  const i = cur.indexOf(key);
  const target = i + delta;
  if (i < 0 || target < 0 || target >= cur.length) return;
  [cur[i], cur[target]] = [cur[target], cur[i]];
  writeConfig({ hidden: cfg.hidden, order: cur }, store);
}

export function toggleMobileAction(key: MobileActionKey, store?: Store): void {
  const cfg = readMobileActions(store);
  const hidden = cfg.hidden.includes(key)
    ? cfg.hidden.filter(k => k !== key)
    : [...cfg.hidden, key];
  writeConfig({ hidden, order: cfg.order }, store);
}

export function resetMobileActions(store?: Store): void {
  writeConfig({ hidden: [], order: [] }, store);
}

// Хук для компонентов: конфиг + действия над ним. Экземпляров на экран может
// быть несколько (шторка «+» и шторка настройки) — синхронизация по CHANGE_EVENT
export function useMobileComposerActions() {
  const [cfg, setCfg] = useState<MobileActionConfig>(() => readMobileActions());
  // Чужая запись (шторка настройки в другом экземпляре) — перечитать стор
  useEffect(() => {
    const onChange = () => setCfg(readMobileActions());
    window.addEventListener(CHANGE_EVENT, onChange);
    return () => window.removeEventListener(CHANGE_EVENT, onChange);
  }, []);
  return {
    config: cfg,
    ordered: applyMobileActionOrder(cfg),
    isVisible: (key: MobileActionKey) => !cfg.hidden.includes(key),
    toggle: (key: MobileActionKey) => { toggleMobileAction(key); setCfg(readMobileActions()); },
    move: (key: MobileActionKey, delta: number) => { moveMobileAction(key, delta); setCfg(readMobileActions()); },
    reset: () => { resetMobileActions(); setCfg(readMobileActions()); },
  };
}