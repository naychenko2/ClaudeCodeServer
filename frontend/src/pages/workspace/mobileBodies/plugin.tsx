// K1-плагины (M2-W1X): адаптер разрешённых строк plugin:* — мост между
// резолвером мобильного набора K1 (mobilePanels.ts) и телами/экраном.
// Резолвер выдаёт строки плагинов по допуску (флаг plugins-mvp, фича проекта и
// детский снимок — у вызывающего), список установленных плагинов фильтруется
// на источнике теми же гейтами; адаптер НЕ расширяет допуск: по строке из K1
// находит ВКЛЮЧЕННЫЙ установленный плагин и его панель, дубли схлопывает,
// чужой или семейственный ключ целями не делает.
//
// Открытие из каталога по ключу (pluginPanelKey(plugin.id, panel.id)): вторая
// строка каталога открывает вторую панель, а не первую в списке;
// pluginGateTarget без отката на targets[0], ключа нет в допуске — цели нет.
// Конкурентность (pluginRace): цель пересобирается из АКТУАЛЬНЫХ данных на
// каждом рендере экрана (MobilePluginScreen); отзыв — выключение/удаление
// плагина или смена области/флага/фичи — обесценивает прежний ответ: экран
// закрывается, фрейм демонтируется, его запоздалые сообщения моста отбрасываются.
import { isPluginPanelKey, pluginPanelKey } from '../panelCatalog';
import { panelDisplayName } from '../../../features/plugins/panelNaming';
import type { PluginInfo, PluginPanelView } from '../../../lib/api';
import type { PluginPanelEntry } from '../mobilePanels';

// Цель адаптера: строка каталога, привязанная к конкретным (плагин, панель).
export interface PluginGateTarget {
  // plugin:{pluginId}:{panelId} — собранный pluginPanelKey: совпадение со
  // строкой K1 проверено, семантика ключа подтверждена фактическим составом.
  key: string;
  // Единый вывод имени (title из манифеста, иначе имя плагина) — тот же вывод,
  // что в переключателе вкладки «Плагины» и в карточках десктопа.
  title: string;
  plugin: PluginInfo;
  panel: PluginPanelView;
}

// Строка допуска K1: ключ + заголовок (PluginPanelEntry резолвера).
export type PluginGateRow = PluginPanelEntry;

// Адаптер разрешённых строк plugin:* (K1 → цели). Порядок результата — исходный
// порядок строк; каждая цель проверена: ключ синтаксически валиден, собран из
// (plugin.id, panel.id) фактического плагина, плагин установлен И включён.
// Чужой ключ (нет среди разрешённых строк или не совпадает с фактической
// панелью), семейственный маркер и выключенный плагин целями не становятся.
export function pluginGate(rows: readonly PluginGateRow[], plugins: readonly PluginInfo[]): PluginGateTarget[] {
  const out: PluginGateTarget[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const target = rowTarget(plugins, row.key);
    if (!target || seen.has(target.key)) continue;
    out.push(target);
    seen.add(target.key);
  }
  return out;
}

// Резолв одной строки K1: ключ синтаксически валиден, найден ВКЛЮЧЕННЫЙ
// установленный плагин по id из ключа, панель объявлена в манифесте, ключ,
// собранный из фактического состава, совпал со строкой. Чужой ключ (маркер
// семейства, выключенный или удалённый плагин, «вручную» собранный ключ)
// цели не даёт — проверка прямого ключа держит 0 запретных панелей.
function rowTarget(plugins: readonly PluginInfo[], key: string): PluginGateTarget | null {
  if (!isPluginPanelKey(key)) return null;
  const pluginId = key.slice('plugin:'.length, key.lastIndexOf(':'));
  const panelId = key.slice(key.lastIndexOf(':') + 1);
  const plugin = plugins.find(p => p.enabled && p.id === pluginId);
  const panel = plugin?.contributes?.panels?.find(pl => pl.id === panelId);
  if (!plugin || !panel) return null;
  // Прямой ключ принимается только при совпадении с ключом фактического
  // состава (pluginPanelKey(plugin.id, panel.id)): синтаксис один не впускает.
  if (pluginPanelKey(plugin.id, panel.id) !== key) return null;
  return {
    key,
    title: panelDisplayName(plugin, panel),
    plugin,
    panel,
  };
}

// Выбранная по ключу цель: вторая строка каталога открывает вторую панель,
// НЕ первую в списке — отката на targets[0] нет. Ключа нет среди целей (чужой
// ключ, маркер семейства, выключенный плагин) — null: экрана по нему нет,
// и проверка прямого ключа держит 0 запретных панелей.
export function pluginGateTarget(
  targets: readonly PluginGateTarget[],
  key: string | null,
): PluginGateTarget | null {
  if (!key || !isPluginPanelKey(key)) return null;
  return targets.find(t => t.key === key) ?? null;
}