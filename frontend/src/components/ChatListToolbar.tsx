import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import {
  Plus, CalendarDays, Tags, Layers, List, Check, Search, Sparkles,
  ArrowDownWideNarrow, ArrowUpNarrowWide, CalendarArrowDown, CalendarArrowUp,
  SlidersHorizontal, Archive, MessageSquarePlus, Lock,
} from 'lucide-react';
import type { Persona, Session } from '../types';
import { C, FONT, FS, SP } from '../lib/design';
import { Button, IconButton, Menu, MenuItem, Modal, PanelHeaderSlot, PillSwitch, SegmentedControl, Toggle, useHasPanelHeader, usePanelElement, usePanelHeaderHold } from './ui';
import { ICON_SIZE, ICON_STROKE } from './ui/icons';
import { MobileSheet } from './ui/MobileSheet';
import { FilterBar } from './FilterBar';
import { ALL_SORT_ORDERS, type ChatFilters, type ChatGroupBy, type ChatSortOrder } from '../lib/chatFilters';
import type { FeatureIndexFeature } from '../types/featureIndex';

// === Однострочный тулбар списка чатов (макет chat-unified-view + принятый chat-search Б) ===
// лупа → [+] главное действие → группировка (PillSwitch) → фильтры с бейджем → сортировка →
// архив. Список всегда деревом — переключателя иерархии нет.
// Лупа поиска — первой нейтральной иконкой ряда (принятый макет поиска по чатам): она
// только открывает зону в теле панели; поле, охват и выдача — ChatSearchResults.
// «Архивные» — не фильтр, а РЕЖИМ списка (ось filters.archivedOnly): включён — видно
// только архивные чаты, поэтому переключатель стоит рядом с осями вида, а не в поповере.
// Ступени по ширине панели (ResizeObserver):
//   comfort ≥400: «+ Новый» текстом, IconButton md
//   cozy 260–399: «+» квадрат 32, IconButton sm
//   compact <260: PillSwitch → IconButton с иконкой текущего режима + ui/Menu
//   mobile: «+ Новый чат» flex, IconButton lg; оси — шторкой «Вид» (ui/Modal)
// Кнопка «Новый» во всех ступенях — одна реализация (NewButton): без onNewPrivate это
// прежний один клик создания чата, с ним (общий проект, W4-FB2) — меню «Обычный /
// Приватный» из ui/Menu, одинаковое во всех трёх ветках.
// Группировка на десктопе — всегда PillSwitch iconsOnly (иконки + title-подсказки):
// строка узкая, текст сегментов не влезает даже на comfort.

const GROUP_BY_META: Record<ChatGroupBy, { label: string; title: string; Icon: typeof CalendarDays }> = {
  days: { label: 'Дни', title: 'Группировка по дням', Icon: CalendarDays },
  tags: { label: 'Теги', title: 'Группировка по тегам', Icon: Tags },
  // Темы чатов: опцию в groupByOptions передаёт только список проекта
  subjects: { label: 'Темы', title: 'Группировка по темам', Icon: Layers },
  // Фичи: секции по индексу фич (фасет «Фичи»); опцию в groupByOptions передаёт
  // только список проекта — запись держит Record полным
  features: { label: 'Фичи', title: 'Группировка по фичам', Icon: Sparkles },
  none: { label: 'Без', title: 'Без группировки', Icon: List },
};

// Ось порядка: стрелки — по активности чата, календарь — по времени создания.
// label — короткая подпись сегмента в мобильной шторке (четыре пункта в строку),
// title — полная подсказка кнопки-переключателя.
const SORT_META: Record<ChatSortOrder, { title: string; label: string; Icon: typeof ArrowDownWideNarrow }> = {
  newest: { title: 'Сортировка: новые сверху', label: 'Новые', Icon: ArrowDownWideNarrow },
  oldest: { title: 'Сортировка: старые сверху', label: 'Старые', Icon: ArrowUpNarrowWide },
  'created-newest': {
    title: 'Сортировка: сначала новые по созданию', label: 'Созданы новые', Icon: CalendarArrowDown,
  },
  'created-oldest': {
    title: 'Сортировка: сначала старые по созданию', label: 'Созданы старые', Icon: CalendarArrowUp,
  },
};

// Кнопка-переключатель циклит все значения оси по кругу (порядок белого списка):
// новые → старые → новые по созданию → старые по созданию → снова новые
const nextSortOrder = (v: ChatSortOrder): ChatSortOrder =>
  ALL_SORT_ORDERS[(ALL_SORT_ORDERS.indexOf(v) + 1) % ALL_SORT_ORDERS.length];

type Tier = 'comfort' | 'cozy' | 'compact';

interface ChatListToolbarProps {
  onNew: () => void;
  // Выбор «Приватный чат» при создании (W4-FB2): передаёт только список общего
  // проекта (W4-FB3). Без него кнопка «Новый» работает как раньше — один клик, один чат.
  onNewPrivate?: () => void;
  creating?: boolean;
  // Оффлайн — кнопка создания не рисуется (создать чат без сети нельзя), тулбар остаётся
  hideNew?: boolean;
  // Полный список области — для счётчиков чипов в поповере фильтров
  sessions: Session[];
  filters: ChatFilters;
  patch: (p: Partial<ChatFilters>) => void;
  allPersonas: Persona[];
  hiddenCount: number;
  isMobile?: boolean;
  // Доступные режимы группировки. У глобального списка (чаты вне проектов) реестра
  // тегов нет — передавай ['days', 'none']
  groupByOptions?: ChatGroupBy[];
  // Индекс фич проекта: секция «Фичи · что с ними» в поповере фильтров. Не задан —
  // секция не рисуется (глобальный список фич не знает).
  features?: FeatureIndexFeature[];
  // Поиск по чатам (принятый вариант Б): лупа — первой нейтральной иконкой ряда,
  // открытая подсвечена. Состояние зоны держит список (он же владелец q), тулбар
  // даёт только триггер. Без onToggleSearch лупы нет вовсе (список без поиска).
  searchOpen?: boolean;
  onToggleSearch?: () => void;
  // Мобильная ветка хаба Г (Х1, screens-hub.md «Чаты»): тулбар сворачивается в кнопку
  // «Вид» + шторку. Остальная мобильная ступень (кнопка «Новый», лупа, поповер
  // фильтров) хабам не нужна: «Новый чат» у них — главная кнопка над таббаром,
  // поиск — инлайн-поле в потоке, фильтры — ряд чипов.
  hubMobile?: boolean;
  // Переключатели шторки «Вид», живущие вне фильтров области (решение списка):
  // «Только непрочитанные» и «Превью реплики». Не заданы — строк в шторке нет
  // (старая мобильная ступень списка проекта их не показывает).
  unreadOnly?: boolean;
  onUnreadOnly?: (v: boolean) => void;
  showPreview?: boolean;
  onShowPreview?: (v: boolean) => void;
}

// Строка переключателя шторки «Вид»: подпись слева, тумблер справа, цель 48
function ViewToggleRow({ label, checked, onChange }: {
  label: string; checked: boolean; onChange: (v: boolean) => void;
}) {
  return (
    <div style={{
      display: 'flex', alignItems: 'center', justifyContent: 'space-between',
      minHeight: 48, gap: SP.sm,
    }}>
      <span style={{ fontSize: FS.md, color: C.textPrimary, fontFamily: FONT.sans }}>
        {label}
      </span>
      <Toggle checked={checked} onChange={onChange} isMobile ariaLabel={label} />
    </div>
  );
}

// Заголовок секции в мобильной шторке «Вид»
function SheetSec({ children }: { children: React.ReactNode }) {
  return (
    <div style={{
      fontSize: FS.xs, fontWeight: 700, color: C.textMuted, fontFamily: FONT.sans,
      textTransform: 'uppercase', letterSpacing: '0.06em', margin: '10px 0 6px',
    }}>
      {children}
    </div>
  );
}

// Кнопка-меню группировки: иконка = текущий режим, клик — меню режимов с галкой.
// Одна реализация на compact-ступень сайдбара и на шапку карточки.
function GroupByMenuButton({ size, value, options, onChange, ariaLabel }: {
  size: 'xs' | 'sm';
  value: ChatGroupBy;
  options: ChatGroupBy[];
  onChange: (v: ChatGroupBy) => void;
  // Явное имя кнопки для скринридера (шапка панели): короткое действие, без
  // текущего режима в имени. Подсказка title остаётся полной — aria-label её не отменяет
  ariaLabel?: string;
}) {
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  // Рамка карточки на момент открытия: меню кнопки справа в узкой панели иначе
  // свисало за её левую кромку
  const [boundary, setBoundary] = useState<DOMRect | null>(null);
  const panel = usePanelElement();
  // Меню живёт порталом в body: курсор уходит с карточки, и шапка гасила бы кнопку
  // вместе с остальными значками — меню повисало без якоря
  usePanelHeaderHold(!!anchor);
  const meta = GROUP_BY_META[value] ?? GROUP_BY_META.days;
  return (
    <>
      <IconButton size={size}
        active={!!anchor} expanded={!!anchor}
        title={`Группировка: ${value === 'none' ? 'без группировки' : meta.label} (сменить)`}
        ariaLabel={ariaLabel}
        onClick={e => {
          setBoundary(panel?.getBoundingClientRect() ?? null);
          setAnchor(e.currentTarget.getBoundingClientRect());
        }}>
        <meta.Icon size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
      </IconButton>
      {anchor && (
        // Высота — от числа режимов: строка 38 + заголовок; четыре в 180 не влезали
        <Menu anchor={anchor} boundary={boundary} minWidth={230} maxHeight={options.length * 38 + 40}
          onClose={() => setAnchor(null)}>
          <div style={{
            padding: '7px 10px 3px', fontSize: FS.xs, fontWeight: 700, color: C.textMuted,
            textTransform: 'uppercase', letterSpacing: '0.06em', fontFamily: FONT.sans,
          }}>
            Группировка
          </div>
          {options.map(v => {
            const m = GROUP_BY_META[v];
            return (
              <MenuItem
                key={v}
                icon={<m.Icon size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
                onClick={() => { onChange(v); setAnchor(null); }}
                label={
                  <span style={{
                    display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                    flex: 1, gap: SP.sm,
                  }}>
                    {v === 'none' ? 'Без группировки' : m.label}
                    {v === value && <Check size={ICON_SIZE.xs} strokeWidth={2.4} style={{ color: C.accent, flexShrink: 0 }} />}
                  </span>
                }
              />
            );
          })}
        </Menu>
      )}
    </>
  );
}

// Кнопка «Новый» — главное действие списка. Без onNewPrivate ведёт себя как раньше:
// один клик → onNew. С onNewPrivate (общий проект, W4-FB2) клик открывает меню вида
// чата, и пункт зовёт свой колбэк: «Обычный» → onNew, «Приватный» → onNewPrivate.
// Три ступени тулбара (мобильная / шапка панели / десктоп) различаются только
// триггером — пункты общие, поэтому реализация одна, а не три копии кнопки.
function NewButton({ creating, onNew, onNewPrivate, size, label, icon, title, ariaLabel, glow, fullWidth, style, isMobile }: {
  creating?: boolean;
  onNew: () => void;
  onNewPrivate?: () => void;
  size: 'xs' | 'sm' | 'md';
  // Подпись кнопки; нет подписи — только иконка (cozy/compact-ступень)
  label?: string;
  // Иконка: leftIcon при подписи, содержимое кнопки без неё
  icon: ReactNode;
  title?: string;
  // Явное имя для скринридера (шапка панели): там подпись «Чат» — часть подписи слота,
  // полное имя действия («Новый чат») даёт aria-label; title при этом сохраняется
  ariaLabel?: string;
  glow?: boolean;
  fullWidth?: boolean;
  style?: CSSProperties;
  // Мобильная ступень: меню во всю ширину экрана (триггер там во всю колонку)
  isMobile?: boolean;
}) {
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  // Рамка карточки: меню кнопки из закреплённого слота шапки иначе свисало за её кромку
  const [boundary, setBoundary] = useState<DOMRect | null>(null);
  const panel = usePanelElement();
  // Меню живёт порталом в body: курсор уходит с карточки, и шапка гасила бы кнопку,
  // которой его открыли
  usePanelHeaderHold(!!anchor);
  return (
    <>
      <Button variant="primary" size={size} glow={glow} fullWidth={fullWidth} loading={creating}
        title={title} ariaLabel={ariaLabel} dataTestId="chat-new-button" style={style}
        // Кнопка, у которой есть меню выбора, — disclosure: скринридер должен знать,
        // открыто оно. Без приватного варианта атрибута нет вовсе — кнопка не раскрывает
        ariaExpanded={onNewPrivate ? !!anchor : undefined}
        leftIcon={label ? icon : undefined}
        onClick={e => {
          // Без приватного варианта — прежний путь: клик сразу создаёт обычный чат
          if (!onNewPrivate) { onNew(); return; }
          setBoundary(panel?.getBoundingClientRect() ?? null);
          setAnchor(e.currentTarget.getBoundingClientRect());
        }}>
        {label ?? icon}
      </Button>
      {anchor && (
        // Два пункта с второй строкой-пояснением: строка ~50 px, потолок — с запасом
        <Menu anchor={anchor} boundary={boundary} minWidth={240} maxHeight={130}
          fullWidth={isMobile} onClose={() => setAnchor(null)}>
          <MenuItem
            icon={<MessageSquarePlus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
            label="Обычный чат" hint="Видят участники проекта"
            onClick={() => { setAnchor(null); onNew(); }}
          />
          <MenuItem
            icon={<Lock size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
            label="Приватный чат" hint="Видите только вы"
            onClick={() => { setAnchor(null); onNewPrivate?.(); }}
          />
        </Menu>
      )}
    </>
  );
}

export function ChatListToolbar({
  onNew, onNewPrivate, creating, hideNew, sessions, filters, patch, allPersonas, hiddenCount,
  isMobile = false, groupByOptions = ['days', 'tags', 'none'], features,
  searchOpen, onToggleSearch,
  hubMobile = false, unreadOnly, onUnreadOnly, showPreview, onShowPreview,
}: ChatListToolbarProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  // Список живёт в карточке с шапкой — контролы уезжают туда (как у «Задач» и
  // «Изменений»), и собственная строка тулбара в теле не нужна вовсе
  const inHeader = useHasPanelHeader();
  // Пока открыт поиск, человек работает в поле ТЕЛЕ панели, и курсор ушёл с шапки:
  // без удержания шапка гасила бы лупу и соседние контролы под открытой зоной
  // (тот же приём, что у меню этого тулбара).
  usePanelHeaderHold(!!searchOpen);

  // Лупа — первой нейтральной иконкой ряда (принятый вариант Б); открытая подсвечена,
  // чтобы состояние поиска было видно и когда человек уже в поле.
  const searchTrigger = (size: 'xs' | 'sm' | 'md' | 'lg', iconSize: number) => !onToggleSearch ? null : (
    <IconButton
      size={size}
      active={!!searchOpen}
      expanded={!!searchOpen}
      title={searchOpen ? 'Закрыть поиск' : 'Поиск по чатам'}
      onClick={onToggleSearch}
    >
      <Search size={iconSize} strokeWidth={ICON_STROKE} />
    </IconButton>
  );
  // Ширина панели для ступени; 288 — дефолт сайдбара, чтобы не моргнуть compact на старте
  const [width, setWidth] = useState(288);
  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setWidth(el.offsetWidth));
    ro.observe(el);
    setWidth(el.offsetWidth);
    return () => ro.disconnect();
  }, []);

  const tier: Tier = width >= 400 ? 'comfort' : width >= 260 ? 'cozy' : 'compact';
  const iconBtnSize = tier === 'comfort' ? 'md' : 'sm';

  const { groupBy, sortOrder, archivedOnly } = filters;
  // groupBy из хранилища может отсутствовать в groupByOptions (напр. 'tags' у
  // глобального списка после переезда чата) — PillSwitch без активного сегмента
  // не рисует пилюлю, это валидное состояние; первый же выбор всё чинит.
  const pillOptions = groupByOptions.map(v => {
    const m = GROUP_BY_META[v];
    const Icon = m.Icon;
    return {
      value: v,
      label: m.label,
      title: m.title,
      icon: <Icon size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />,
    };
  });

  // Мобильная шторка «Вид»
  const [viewSheet, setViewSheet] = useState(false);

  const newIcon = <Plus size={15} strokeWidth={2.4} />;
  const sort = SORT_META[sortOrder];

  // === Мобильная ступень хаба Г (Х1): только кнопка «Вид» + шторка в половину ===
  // Тулбар целиком уходит в шторку (screens-hub.md, «Чаты»): порядок — сегментами,
  // ниже — переключатели показа. Список под шторкой меняется СРАЗУ, кнопки
  // «Применить» нет: каждое нажатие патчит фильтры области и перерисовывает список.
  if (isMobile && hubMobile) {
    return (
      <>
        <IconButton isMobile size="lg" variant="soft"
          title="Вид списка" ariaLabel="Вид списка"
          active={viewSheet} expanded={viewSheet}
          onClick={() => setViewSheet(true)}>
          <SlidersHorizontal size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
        </IconButton>
        {viewSheet && (
          <MobileSheet
            title="Вид"
            ariaLabel="Вид списка"
            defaultHeight="half"
            onClose={() => setViewSheet(false)}
          >
            <div style={{ padding: '0 16px 16px', display: 'flex', flexDirection: 'column' }}>
              <SheetSec>Порядок</SheetSec>
              {/* Ось порядка глобального списка: Recent — плоский список по активности,
                  «По дням» — секции дней (подписи-капсы, ListDateDivider plain).
                  «По проектам» из макета здесь невозможна: /chats отдаёт только чаты
                  вне проектов (ChatsController.GetAll → GetProjectlessChats), группировать
                  не по чему — см. отчёт к задаче Х1. */}
              <SegmentedControl
                isMobile
                value={groupBy === 'days' ? 'days' : 'recent'}
                options={[
                  { value: 'recent', label: 'Недавние' },
                  { value: 'days', label: 'По дням' },
                ]}
                onChange={v => patch({ groupBy: v === 'days' ? 'days' : 'none' })}
              />
              <SheetSec>Показывать</SheetSec>
              <ViewToggleRow
                label="Чаты из архива"
                checked={archivedOnly}
                onChange={v => patch({ archivedOnly: v })}
              />
              {onUnreadOnly && (
                <ViewToggleRow
                  label="Только непрочитанные"
                  checked={!!unreadOnly}
                  onChange={onUnreadOnly}
                />
              )}
              {onShowPreview && (
                <ViewToggleRow
                  label="Превью последней реплики"
                  checked={showPreview ?? true}
                  onChange={onShowPreview}
                />
              )}
            </div>
          </MobileSheet>
        )}
      </>
    );
  }

  // === Мобильная ступень: [+ текстом flex] [Ф lg] [Вид lg] ===
  if (isMobile) {
    return (
      <div ref={rootRef} style={{
        display: 'flex', alignItems: 'center', gap: SP.sm,
        padding: `8px ${SP.lg}px`, borderBottom: `1px solid ${C.borderLight}`, flexShrink: 0,
      }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          {!hideNew && (
            <NewButton creating={creating} onNew={onNew} onNewPrivate={onNewPrivate}
              size="md" glow fullWidth isMobile label="Новый чат" icon={newIcon} />
          )}
        </div>
        {searchTrigger('lg', ICON_SIZE.sm)}
        <FilterBar
          sessions={sessions} filters={filters} patch={patch} allPersonas={allPersonas}
          hiddenCount={hiddenCount} isMobile triggerSize="lg" features={features}
        />
        <IconButton size="lg" title="Вид: группировка, сортировка, архивные"
          onClick={() => setViewSheet(true)}>
          <SlidersHorizontal size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
        </IconButton>

        {viewSheet && (
          <Modal
            title="Вид списка"
            onClose={() => setViewSheet(false)}
            footer={
              <Button variant="primary" size="md" fullWidth onClick={() => setViewSheet(false)}>
                Готово
              </Button>
            }
          >
            <SheetSec>Группировка</SheetSec>
            {/* Четыре режима (с «Темами» в списке проекта) на 320 CSS подписями не влезают —
                autoCompact, как у сортировки */}
            <PillSwitch
              value={groupBy}
              options={pillOptions}
              onChange={v => patch({ groupBy: v })}
              fill isMobile autoCompact={pillOptions.length > 3}
            />
            <SheetSec>Сортировка</SheetSec>
            {/* Четыре пункта в строку: autoCompact оставляет подпись активному,
                остальные сегменты на узком экране сжимаются до иконок */}
            <PillSwitch<ChatSortOrder>
              value={sortOrder}
              options={ALL_SORT_ORDERS.map(v => {
                const m = SORT_META[v];
                const SortIcon = m.Icon;
                return {
                  value: v,
                  label: m.label,
                  title: m.title,
                  icon: <SortIcon size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />,
                };
              })}
              onChange={v => patch({ sortOrder: v })}
              fill isMobile autoCompact
            />
            <SheetSec>Архив</SheetSec>
            <div style={{
              display: 'flex', alignItems: 'center', justifyContent: 'space-between',
              minHeight: 48, gap: SP.sm,
            }}>
              <span style={{ fontSize: FS.md, color: C.textPrimary, fontFamily: FONT.sans }}>
                Архивные
              </span>
              <Toggle checked={archivedOnly} onChange={v => patch({ archivedOnly: v })}
                ariaLabel="Архивные" />
            </div>
          </Modal>
        )}
      </div>
    );
  }

  // === Контролы в шапке карточки: [фильтр] [сортировка] [группировка] [архив] [+ Чат] ===
  // Ряд нейтральных иконок 24px, главное действие последним и залитым — общий
  // порядок с «Задачами» и «Проектами». Пилюля группировки сюда не влезает —
  // вместо неё та же кнопка-меню, что на compact-ступени (иконка = текущий режим),
  // и это единственное место группировки в шапке — в поповере фильтров её нет.
  // Кнопка стоит и в списке вне проекта: там два режима (Дни / Без).
  // «+ Чат» — в закреплённом слоте (pinned): нейтральные иконки проявляются по
  // наведению, а главное действие видно всегда.
  if (inHeader) {
    return (
      <>
      <PanelHeaderSlot>
        {searchTrigger('xs', ICON_SIZE.xs)}
        <FilterBar
          sessions={sessions} filters={filters} patch={patch} allPersonas={allPersonas}
          hiddenCount={hiddenCount} triggerSize="xs" features={features}
        />
        <IconButton
          size="xs"
          active={sortOrder !== 'newest'}
          title={sort.title}
          onClick={() => patch({ sortOrder: nextSortOrder(sortOrder) })}
        >
          <sort.Icon size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
        </IconButton>
        <GroupByMenuButton size="xs" value={groupBy} options={groupByOptions} ariaLabel="Группировка"
          onChange={v => patch({ groupBy: v })} />
        <IconButton
          size="xs"
          active={archivedOnly}
          title="Архивные"
          ariaLabel="Архивные"
          onClick={() => patch({ archivedOnly: !archivedOnly })}
        >
          <Archive size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
        </IconButton>
      </PanelHeaderSlot>
      {!hideNew && (
        <PanelHeaderSlot pinned>
          <NewButton creating={creating} onNew={onNew} onNewPrivate={onNewPrivate}
            size="xs" title="Новый чат" ariaLabel="Новый чат" label="Чат"
            icon={<Plus size={13} strokeWidth={ICON_STROKE} />} />
        </PanelHeaderSlot>
      )}
      </>
    );
  }

  // === Десктопные ступени (без шапки: сайдбар раздела «Чаты», dev-витрина) ===
  return (
    <div ref={rootRef} style={{
      display: 'flex', alignItems: 'center', gap: tier === 'compact' ? 4 : 6,
      padding: tier === 'compact' ? '8px 8px' : '8px 12px',
      borderBottom: `1px solid ${C.borderLight}`, flexShrink: 0,
    }}>
      {/* Главное действие — единственный залитый элемент строки */}
      {!hideNew && (tier === 'comfort' ? (
        <NewButton creating={creating} onNew={onNew} onNewPrivate={onNewPrivate}
          size="sm" glow label="Новый" icon={newIcon} />
      ) : (
        <NewButton creating={creating} onNew={onNew} onNewPrivate={onNewPrivate}
          size="sm" glow title="Новый чат" icon={newIcon}
          style={{ width: 32, padding: 0, flexShrink: 0 }} />
      ))}

      {/* Группировка: PillSwitch только иконками (comfort/cozy) или кнопка-меню на compact */}
      {tier === 'compact' ? (
        <GroupByMenuButton size="sm" value={groupBy} options={groupByOptions}
          onChange={v => patch({ groupBy: v })} />
      ) : (
        <PillSwitch
          value={groupBy}
          options={pillOptions}
          onChange={v => patch({ groupBy: v })}
          iconsOnly
        />
      )}

      <span style={{ flex: 1 }} />

      {searchTrigger(iconBtnSize, iconBtnSize === 'md' ? ICON_SIZE.sm : ICON_SIZE.xs)}
      <FilterBar
        sessions={sessions} filters={filters} patch={patch} allPersonas={allPersonas}
        hiddenCount={hiddenCount} triggerSize={iconBtnSize} features={features}
      />
      <IconButton
        size={iconBtnSize}
        active={sortOrder !== 'newest'}
        title={sort.title}
        onClick={() => patch({ sortOrder: nextSortOrder(sortOrder) })}
      >
        <sort.Icon size={iconBtnSize === 'md' ? ICON_SIZE.sm : ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
      </IconButton>
      <IconButton
        size={iconBtnSize}
        active={archivedOnly}
        title="Архивные"
        onClick={() => patch({ archivedOnly: !archivedOnly })}
      >
        <Archive size={iconBtnSize === 'md' ? ICON_SIZE.sm : ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
      </IconButton>
    </div>
  );
}
