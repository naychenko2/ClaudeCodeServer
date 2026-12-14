// K2 (M2-W1X): полноэкранная панель плагина на мобиле — изолированный экран
// над чатом: одна панель = один фрейм (PluginFrame, sandbox="allow-scripts"
// без allow-same-origin — мост v1). Экран не владеет каталогом: цели допуска
// (targets) собирает адаптер pluginGate (K1-адаптер, mobileBodies/plugin.tsx)
// и хост, экран перепроверяет по цели+гейтам и рисует.
//
// Возврат — через хозяина (проп onBack): шторка закрывается, возврат ставится,
// ввод чата не трогается; отказы моста ловит сам PluginFrame (причина в теле).
// «Одна шапка»: у PluginFrame нет своей шапки (контекст шапки карточки —
// hasHeader: true, контролы телепортируются порталом в нашу шапку) — на 360
// видна ровно одна шапка, как у соседних экранов каталога.
import { useMemo, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { C, FONT, FS, SP, TB } from '../../lib/design';
import { IconButton } from '../../components/ui';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { PanelHeaderSlotContext, type PanelHeaderSlotValue } from '../../components/ui/panelHeaderSlotContext';
import { useFeature, FLAGS } from '../../lib/featureFlags';
import { useProjectFeature } from '../../lib/projectCapabilities';
import { ProjectFeature, type Project } from '../../types';
import type { PluginInfo, PluginPanelView } from '../../lib/api';
import { PluginFrame } from './PluginFrame';
import { panelDisplayName } from './panelNaming';

// Цель экрана — структурно совпадает с PluginGateTarget адаптера (K1) —
// импорт из pages не нужен: совместимость проверяет компилятор по структуре.
export interface MobilePluginScreenTarget {
  key: string;
  title: string;
  plugin: PluginInfo;
  panel: PluginPanelView;
}

// Полноэкранная панель плагина: возврат через хозяина (onBack), шапка одна
// (56, «назад» 40×40, имя панели и телепортированные контролы PluginFrame),
// фрейм один. Гейты: флаг plugins-mvp, ProjectFeature.Plugins, личная область,
// детский снимок (маркер pluginPanels) и цель допуска (адаптер pluginGate).
// Отказы моста ловит PluginFrame (причина — Notice в теле); сам экран возврата
// навязывать не может: «Назад» — действие человека, ввод чата не теряется.
export interface MobilePluginScreenProps {
  project: Project;
  // Цели допуска (pluginGate адаптера): хост пересобирает их каждый рендер из
  // актуальных строк K1 и списка плагинов; цель ушла (отзыв) — экрана нет.
  targets: readonly MobilePluginScreenTarget[];
  // Выбранный ключ (plugin:{id}:{panelId}) или null — экрана нет.
  targetKey: string | null;
  // Личная область: плагинов нет (default-deny).
  personal: boolean;
  // Детский снимок содержит маркер pluginPanels (решение владельца).
  childPanelsAllowed: boolean;
  // Возврат через хозяина: шторка/экран закрывается, возврат ставится, чат жив.
  onBack: () => void;
}

export function MobilePluginScreen({ project, targets, targetKey, personal, childPanelsAllowed, onBack }: MobilePluginScreenProps) {
  // Гейты хоста перепроверяются на экране: флаг и фича — из своих источников
  // (useFeature/useProjectFeature), личная область и детский снимок — пропсы.
  const flagOn = useFeature(FLAGS.pluginsMvp);
  const pluginsAvail = useProjectFeature(project, ProjectFeature.Plugins);
  // Поколение допуска (pluginRace): цель пересобирается из АКТУАЛЬНЫХ целей
  // на каждом рендере; отзыв (цель ушла из допуска — плагин выключен/удалён,
  // чужой ключ) обесценивает прежний ответ: экран закрывается, фрейм
  // демонтируется, его запоздалые сообщения моста отбрасываются.
  const target = useMemo(() => {
    if (!flagOn || !pluginsAvail || personal || !childPanelsAllowed) return null;
    return targets.find(t => t.key === targetKey) ?? null;
  }, [flagOn, pluginsAvail, personal, childPanelsAllowed, targets, targetKey]);
  const [slotEl, setSlotEl] = useState<HTMLDivElement | null>(null);
  const [headerEl, setHeaderEl] = useState<HTMLDivElement | null>(null);
  const slotValue = useMemo<PanelHeaderSlotValue>(() => ({
    hasHeader: true,
    el: slotEl,
    elLeft: null,
    // Статической левой зоны у экрана плагина нет: restVisible-контролы
    // сюда не кладутся (PanelHeaderSlot без цели молча не рендерит портал)
    elLeftStatic: null,
    elPinned: null,
    hold: () => {},
    panel: headerEl,
  }), [slotEl, headerEl]);
  // Отзыв/чужой ключ/гейты — экрана нет вовсе: 0 запусков, 0 фреймов,
  // 0 запросов тела (panelHtml не зовётся).
  if (!target) return null;
  const title = panelDisplayName(target.plugin, target.panel);
  return (
    <PanelHeaderSlotContext.Provider value={slotValue}>
      <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, background: C.bgMain }}>
        {/* Шапка 56: «назад» 40×40, имя панели, слот контролов PluginFrame */}
        <div ref={setHeaderEl} data-testid="plugin-screen-header" style={{
          minHeight: TB.heightMobile, display: 'flex', alignItems: 'center', gap: SP.xs,
          padding: '0 8px', flexShrink: 0, borderBottom: `1px solid ${C.borderLight}`, background: C.bgPanel,
        }}>
          <IconButton isMobile size="md" tone="muted" ariaLabel="Назад" onClick={onBack}>
            <ArrowLeft size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
          </IconButton>
          <div style={{
            flex: 1, minWidth: 0,
            fontFamily: FONT.serif, fontWeight: 700, fontSize: FS.lg, color: C.textHeading, lineHeight: 1.2,
            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          }}>{title}</div>
          {/* Сюда телепортируются контролы PluginFrame (перезагрузка, «⋮») */}
          <div ref={setSlotEl} data-testid="plugin-screen-controls" style={{ display: 'flex', alignItems: 'center', gap: 2 }} />
        </div>
        {/* Тело: PluginFrame в режиме «есть шапка» (inShell) — тело без своей шапки,
            контролы уже в нашей шапке; один фрейм = одна панель */}
        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
          <PluginFrame
            key={target.key}
            project={project}
            plugin={target.plugin}
            panel={target.panel}
          />
        </div>
      </div>
    </PanelHeaderSlotContext.Provider>
  );
}