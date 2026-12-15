// K3 (M2-S0, разрез 63897123 §2): шторка панелей БЕЗ привязки к области — вынесена
// из WorkspacePage (прежние ProjectPanelSheet/ProjectRail). Своего фильтра у неё
// нет: получает ГОТОВЫЙ набор entries из резолвера (mobilePanels.ts K1) и тела
// из реестра (mobilePanelBodies.tsx K2). Рельса быстрых мест — фиксированный
// список области (развилка Q2, решена умолчанием: фиксированные, не
// персональные), пересечённый с разрешённым набором: П-проект files·tasks·
// changes, П-чат — с chatContext, Л-чат — files·chatContext·plan·agents
// (E, Q3: «Команда» с рельса убрана — секция проекта). Цели рельсы ≥40 при 360
// (IconButton isMobile — каркас Г).
//
// Одна поверхность (карточка 63a7f85b): имя панели и «назад» даёт общая шапка
// MobileSheet, тела панелей свой заголовок не рисуют — «окна в окне» нет.
// Каталог «Все панели» — группы строк 48 из записей набора; недоступный пункт
// (устройство не в сети) показан с причиной, строка не пропадает молча.
import { useEffect, useMemo, type ReactNode } from 'react';
import { LayoutGrid, Settings, Wrench, type LucideIcon } from 'lucide-react';
import { C, FONT, FS, R, SP } from '../../lib/design';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { MobileSheet } from '../../components/ui/MobileSheet';
import { CountBadge } from '../../components/ui/CountBadge';
import { IconButton } from '../../components/ui';
import { PressableArea } from '../../components/ui/PressableArea';
import { PROJECT_SHEET_TOOLS, panelMetaResolved, type PanelKey, type RailBadgeInfo } from './panelCatalog';
import type { PanelSheetHeight } from '../../lib/panelSheetState';
import type { MobilePanelEntry } from './mobilePanels';

// Кнопка рельсы 40×40: иконка панели + бейдж (счётчики railBadges).
function RailButton({ k, title, active, badge, onClick }: {
  k: string;
  title: string;
  active: boolean;
  badge?: RailBadgeInfo;
  onClick: () => void;
}) {
  return (
    <span style={{ position: 'relative', flexShrink: 0 }}>
      <IconButton isMobile size="md" tone="muted" ariaLabel={title} title={title} active={active} onClick={onClick}>
        {k === '__all__'
          ? <LayoutGrid size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
          : (() => { const I = iconFor(k); return <I size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />; })()}
      </IconButton>
      {badge?.primary != null && badge.primary > 0 && (
        <CountBadge value={badge.primary} tone={badge.primaryTone ?? 'accent'} />
      )}
    </span>
  );
}

// Иконка строки: «Инструменты» — гаечный ключ (у псевдоключа нет меты реестра),
// плагинные и реестровые ключи — из резолвера меты.
function iconFor(k: string): LucideIcon {
  if (k === PROJECT_SHEET_TOOLS) return Wrench;
  // Хвост 02b55948: псевдоключ «Настройки проекта» — шестерёнка, как у пункта
  // «Настройки проекта» меню «⋯ Ещё» (у псевдоключа нет меты реестра панелей)
  if (k === 'projectSettings') return Settings;
  return panelMetaResolved(k as PanelKey).Icon;
}
function titleFor(entry: MobilePanelEntry | undefined, k: string): string {
  if (entry?.title) return entry.title;
  if (k === PROJECT_SHEET_TOOLS) return 'Инструменты';
  return panelMetaResolved(k as PanelKey).title;
}

// Экраны каталога: их тело — SheetBody без своей шапки, а «назад» в каталог
// живёт в ОБЩЕЙ шапке шторки. Заголовки «Графа» и «Инструментов» отличаются от
// реестра панелей (у второго записи в реестре нет вовсе).
const SHEET_SCREEN_TITLES: Partial<Record<string, string>> = {
  graph: 'Граф кода',
  [PROJECT_SHEET_TOOLS]: 'Инструменты',
  // J (фича b2655510, возврат доступа): у псевдоключа 'overview' нет меты
  // реестра панелей (в WORKSPACE_KEYS не входит) — без этой записи шапка
  // рисовала бы сырой ключ вместо «Обзор проекта»
  overview: 'Обзор проекта',
};
// E (фича b2655510, Q3): 'team' исключён — «Команда» секция проекта, в шторке её тела нет
const SHEET_SCREEN_KEYS: readonly string[] = ['skills', 'graph', 'arch', 'preview', PROJECT_SHEET_TOOLS];
// Панели, у которых своя шапка внутри тела осталась (не рельсовые, легаси-путь
// «назад» с экрана содержимого): общую шапку им не подставляем, иначе было бы две.
const SHEET_SELF_HEADED: readonly string[] = ['dossiers'];

// Шторка панелей (П1, screens-project.md «Панели» и «Все панели»): MobileSheet
// с рельсой быстрых мест; панель рисуется в теле шторки; каталог — режим
// PROJECT_SHEET_ALL группами строк 48 с пометкой «на рельсе». Высота и панель
// помнятся по области (panelSheetState), рельса меняет панель, высоту не трогает.
// Р-2а: лист в режиме заполнения (fillHeight) — почти весь экран независимо от
// контента панели.
export function MobilePanelSheet({ entries, railKeys, mode, onMode, panel, onPanel, onClose, badges, defaultHeight, onHeightChange, renderBody, ariaLabel = 'Панели проекта' }: {
  entries: MobilePanelEntry[];
  // Рельса быстрых мест: фиксированный список области ∩ entries (mobileRailKeys)
  railKeys: string[];
  mode: 'panel' | 'all';
  onMode: (m: 'panel' | 'all') => void;
  panel: string;
  onPanel: (k: string) => void;
  onClose: () => void;
  badges: Partial<Record<PanelKey, RailBadgeInfo>>;
  defaultHeight: PanelSheetHeight;
  onHeightChange: (h: PanelSheetHeight) => void;
  renderBody: (k: string) => ReactNode;
  ariaLabel?: string;
}) {
  const entryByKey = useMemo(() => new Map(entries.map(e => [e.key, e])), [entries]);
  // Допуск в шторке (M2-W3): renderBody вызывается ТОЛЬКО по ключу разрешённого
  // набора — запретное тело не монтируется (0 запросов и 0 запусков тела), а
  // сохранённая панель, запрет которой наступил при открытой шторке, рисует
  // различимое состояние вместо молчаливой пустоты или чужого тела.
  const panelAllowed = entryByKey.has(panel);
  // Группы каталога из записей набора: сессия разговора, содержимое проекта,
  // инструменты. Пустая группа не рисуется; порядок групп — сверху вниз.
  const groups = useMemo(() => {
    const out: { title: string; items: MobilePanelEntry[] }[] = [];
    const sess = entries.filter(e => e.group === 'session');
    const proj = entries.filter(e => e.group === 'project');
    const tools = entries.filter(e => e.group === 'tools');
    if (sess.length) out.push({ title: 'Чат', items: sess });
    if (proj.length) out.push({ title: 'Проект', items: proj });
    if (tools.length) out.push({ title: 'Инструменты', items: tools });
    return out;
  }, [entries]);
  // Заголовок и «назад» ОБЩЕЙ шапки шторки: одна шапка на панель.
  const headerTitle = mode === 'all'
    ? 'Все панели'
    : (SHEET_SELF_HEADED.includes(panel) ? undefined : (SHEET_SCREEN_TITLES[panel] ?? panelMetaResolved(panel as PanelKey).title));
  const headerBack = mode !== 'all' && SHEET_SCREEN_KEYS.includes(panel) ? () => onMode('all') : undefined;
  // Фокус-возврат (M2-W3): шторка запоминает активный элемент на момент открытия
  // (кнопка «Панели» хоста) и при закрытии возвращает фокус на него — клавиатурный
  // путь «открыл → Esc/крестик → фокус там же, где начал». Смена панели/высоты
  // фокус не трогает; размонтирование шторки — восстановление.
  useEffect(() => {
    const prev = document.activeElement;
    return () => {
      // Duck-typing вместо instanceof HTMLElement: в node-тестах (fakeDom)
      // глобального HTMLElement нет, а focus() есть у элементов fakeDom
      const el = prev as { focus?: () => void } | null;
      if (el && typeof el.focus === 'function') el.focus();
    };
  }, []);
  return (
    <MobileSheet
      onClose={onClose}
      defaultHeight={defaultHeight}
      fillHeight
      onHeightChange={onHeightChange}
      title={headerTitle}
      onBack={headerBack}
      backLabel="Назад к панелям"
      rail={(
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, padding: '4px 10px 2px' }}>
          {railKeys.map(k => (
            <RailButton
              key={k} k={k} title={titleFor(entryByKey.get(k), k)}
              active={mode === 'panel' && panel === k}
              badge={badges[k as PanelKey]}
              onClick={() => { onMode('panel'); onPanel(k); }}
            />
          ))}
          {/* Пятая кнопка — «Все панели»: каталог остальных, панелью не является */}
          <span style={{ flex: 1 }} />
          <RailButton k="__all__" title="Все панели" active={mode === 'all'} badge={undefined} onClick={() => onMode('all')} />
        </div>
      )}
      ariaLabel={ariaLabel}
    >
      {mode === 'all' ? (
        /* Каталог «Все панели» группами строк 48: иконка, заголовок, пометка «на рельсе» */
        <div style={{ display: 'flex', flexDirection: 'column', padding: `${SP.xs}px ${SP.md}px ${SP.xl}px`, gap: 2 }}>
          {groups.map(g => (
            <div key={g.title}>
              <div style={{ padding: `${SP.sm}px 12px ${SP.xxs}px`, fontSize: FS.xs, fontWeight: 700, letterSpacing: 0.5, textTransform: 'uppercase', color: C.textSecondary }}>{g.title}</div>
              {g.items.map(e => {
                const Icon = iconFor(e.key);
                return (
                  <PressableArea key={e.key} onPress={() => { onMode('panel'); onPanel(e.key); }} style={{
                    display: 'flex', alignItems: 'center', gap: SP.sm, minHeight: 48, padding: '6px 12px', borderRadius: R.lg, width: '100%',
                  }}>
                    <span style={{ color: C.textSecondary, display: 'inline-flex' }}><Icon size={ICON_SIZE.md} strokeWidth={ICON_STROKE} /></span>
                    <span style={{ flex: 1, minWidth: 0, textAlign: 'left', fontSize: FS.md, color: C.textHeading }}>
                      {titleFor(e, e.key)}
                      {/* Временно недоступный пункт не пропадает: причина под заголовком */}
                      {e.unavailableReason && (
                        <span style={{ display: 'block', fontSize: FS.xs, color: C.textMuted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {e.unavailableReason}
                        </span>
                      )}
                    </span>
                    {e.onRail && <span style={{ fontSize: FS.xs, color: C.textMuted, flexShrink: 0 }}>на рельсе</span>}
                  </PressableArea>
                );
              })}
            </div>
          ))}
        </div>
      ) : panelAllowed ? (
        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
          {renderBody(panel)}
        </div>
      ) : (
        /* Различимое «пусто» (M2-W3): тело ключа вне набора не монтируется —
           причина видна, а не молчаливая пустота или чужое тело */
        <div style={{
          flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center',
          padding: SP.md, color: C.textMuted, fontFamily: FONT.sans, fontSize: FS.md, textAlign: 'center',
        }}>
          Панель недоступна в этой области
        </div>
      )}
    </MobileSheet>
  );
}

