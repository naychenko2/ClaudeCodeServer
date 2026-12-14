// Выдвижной каталог на мобиле (шаг H фичи рельса персон, макет М2
// docs/mockups/personas-rail/proposal.md): ОДИН ящик на оба экрана — «Персоны»
// и «Специальности». Оболочка — ui/SideDrawer (шаг D): ширина «экран − 48»
// (312 на 360, 342 на 390), шапка 56 с крестиком 40, затемнение C.overlay
// (тап закрывает), Esc и «назад» через стек слоёв. Порядок внутри ящика
// (спека М2): шапка, ряд действий (поиск 40 + «+» 40), область (сегменты 36),
// чипы фильтра (32, у специальностей), список (строки 56, «⋮» 40),
// «Показать ещё N».
//
// Долгое нажатие на строку или «⋮» зовут MobileSheet с теми же действиями,
// что меню десктопа (шаги F, G). Права пунктов считает вызывающий (И1:
// canPersona / isAdmin) — ящик рисует только то, что получило, и само
// закрывает шторку перед выбором действия. Подача строк — render-колбэк:
// строку собирают PersonaRow / ListRow на месте, ящик отвечает за порядок
// зон, окно «Показать ещё» и шторку действий.
import { useRef, useState, type ReactNode } from 'react';
import { Plus, Search, X } from 'lucide-react';
import { C, FONT, FS, R, SP } from '../../../lib/design';
import { Button } from '../../../components/ui/Button';
import { MobileSheet } from '../../../components/ui/MobileSheet';
import { PillSwitch } from '../../../components/ui/PillSwitch';
import { SideDrawer } from '../../../components/ui/SideDrawer';
import { ICON_SIZE, ICON_STROKE } from '../../../components/ui/icons';

// Действие шторки строки (пункт меню десктопа в мобильной подаче)
export interface CatalogSheetAction {
  key: string;
  label: string;
  icon?: ReactNode;
  // Правая пометка пункта (F2, Del) — как hint у пунктов ui/Menu
  hint?: string;
  danger?: boolean;
  // Выключенное действие (И1: у встроенной специальности переименование и
  // удаление видны, но закрыты — видно, почему)
  disabled?: boolean;
  onSelect: () => void;
}

// Строка каталога: данные для шторки + renderer самой строки
export interface CatalogRowData {
  key: string;
  // Шапка шторки: имя записи и аватар
  name: string;
  avatar?: ReactNode;
  // Подзаголовок шторки (у встроенной специальности — «Встроенная специальность»)
  subtitle?: string;
  // Пункты шторки; нет — строка только на открытие (обзор, read-only при I1)
  actions?: CatalogSheetAction[];
  // render(openActions, sheetOpen): openActions зовут «⋮»/долгое нажатие строки
  // (тот же onMenuOpen примитива ListRow), sheetOpen — шторка этой строки
  // открыта (строка подсвечена, «⋮» не выпадает из Tab-порядка — гард К1)
  render: (openActions: () => void, sheetOpen: boolean) => ReactNode;
}

// Чип фильтра 32 под сегментами области (у специальностей: Все/Встроенные/Свои;
// у персон в области «Глобальные» — режим каталога Глобальные/Все)
export interface CatalogChip {
  key: string;
  label: string;
  active: boolean;
  // Якорь studio-filter-* (e2e-якорь М1) — у фильтров специальностей
  testId?: string;
  onPress: () => void;
}

export interface CatalogDrawerProps {
  onClose: () => void;
  // aria-label диалога: «Каталог персон» / «Каталог специальностей» (якорь Ф/Г/Н)
  ariaLabel: string;
  // Название области в шапке 56
  title: ReactNode;
  searchPlaceholder: string;
  query: string;
  onQueryChange: (v: string) => void;
  // «+ Персона» / «+ Специальность»: подпись и обработчик; не задан — кнопки нет
  createLabel?: string;
  onCreate?: () => void;
  // Сегменты области 36 («Глобальные · Команда · Специальности»)
  areas?: { key: string; label: string }[];
  activeArea?: string;
  onAreaPick?: (key: string) => void;
  chips?: CatalogChip[];
  rows: CatalogRowData[];
  // «Показать ещё N» (М2: после 7–8 строк)
  hiddenCount?: number;
  onShowMore?: () => void;
  // Заметка под списком: пустой поиск, ошибка загрузки — строки не заменяет,
  // строка «Обзор» остаётся навигацией
  listNote?: ReactNode;
}

// Плитка-сводка мобильного обзора раздела (М2): число PT Serif FS.h2,
// подпись FS.xs. Общий для обзоров персон и специальностей
export function CatalogStatTile({ value, label }: { value: number; label: string }) {
  return (
    <div style={{
      background: C.bgCard, border: `1px solid ${C.borderLight}`, borderRadius: R.xxl,
      padding: `${SP.sm}px ${SP.md}px`,
    }}>
      <b style={{
        display: 'block', fontFamily: FONT.serif, fontSize: FS.h2, fontWeight: 600,
        color: C.textHeading, lineHeight: 1.1,
      }}>{value}</b>
      <span style={{ fontSize: FS.xs, color: C.textSecondary }}>{label}</span>
    </div>
  );
}

// Кнопка-строка «Показать ещё N» (М2: 32, FS.sm/500 C.textSecondary)
function ShowMoreRow({ hidden, onShow }: { hidden: number; onShow: () => void }) {
  const [hover, setHover] = useState(false);
  return (
    <button
      type="button"
      onClick={onShow}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        height: SP.xxl, width: '100%', marginTop: SP.xs, flexShrink: 0,
        border: 'none', borderRadius: R.md,
        background: hover ? C.bgSelected : 'transparent',
        fontFamily: FONT.sans, fontSize: FS.sm, fontWeight: 500,
        color: hover ? C.textHeading : C.textSecondary,
        cursor: 'pointer',
      }}
    >
      Показать ещё {hidden}
    </button>
  );
}

export function CatalogDrawer({
  onClose, ariaLabel, title, searchPlaceholder, query, onQueryChange,
  createLabel, onCreate, areas, activeArea, onAreaPick, chips,
  rows, hiddenCount = 0, onShowMore, listNote,
}: CatalogDrawerProps) {
  // Шторка действий открыта у этой строки: ключ строки или null. Долгое
  // нажатие и «⋮» зовут один openActions — подавление клика после долгого
  // нажатия живёт в примитиве ListRow (lpFired), ящик его не дублирует.
  const [sheetKey, setSheetKey] = useState<string | null>(null);
  const sheetRow = sheetKey != null ? rows.find(r => r.key === sheetKey) ?? null : null;
  // Фокус шторки (хвост К5): при открытии запоминаем, кто его держал («⋮»
  // строки или строка при долгом нажатии), при закрытии — Esc/крестик/фон
  // и после выбора пункта — возвращаем на него. Образец — мобильная ветка
  // ui/Menu (Menu.tsx): синхронный focus() до перерисовки React — пока
  // sheetOpen держит «⋮» включённой, focus засчитывается. После коммита
  // sheetOpen=false: на тач-устройстве canHover=false — кнопка остаётся
  // включённой; при указателе с наведением её держит фокус-зона ListRow
  // (focusin от focus() включает menuFocused — иначе disabled сбрасывал бы
  // фокус в body, дефект 3165961c). instanceof HTMLElement здесь не годится:
  // в тестовом окружении node класса нет — проверяем duck-typing'ом
  const sheetOpener = useRef<Element | null>(null);
  const openSheet = (key: string) => {
    sheetOpener.current = typeof document !== 'undefined' ? document.activeElement : null;
    setSheetKey(key);
  };
  const closeSheet = () => {
    setSheetKey(null);
    const opener = sheetOpener.current;
    sheetOpener.current = null;
    const doc = typeof document !== 'undefined' ? document : null;
    if (opener && opener !== doc?.body && typeof (opener as HTMLElement).focus === 'function') {
      (opener as HTMLElement).focus();
    }
  };

  return (
    <SideDrawer
      title={title}
      ariaLabel={ariaLabel}
      onClose={onClose}
      closeLabel="Закрыть каталог"
    >
      {/* Ряд действий: поле поиска 40 (R.xl) и «+» 40 (primary) */}
      <div style={{
        flexShrink: 0, display: 'flex', alignItems: 'center', gap: SP.sm,
        padding: `0 ${SP.md}px ${SP.sm}px`,
      }}>
        <div style={{
          flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: SP.xs,
          height: 40, padding: `0 ${SP.sm}px`, boxSizing: 'border-box',
          background: C.bgWhite, border: `1px solid ${C.border}`, borderRadius: R.xl,
        }}>
          <Search size={ICON_SIZE.md} strokeWidth={ICON_STROKE} color={C.textMuted} style={{ flexShrink: 0 }} />
          <input
            type="text"
            autoComplete="off"
            value={query}
            onChange={e => onQueryChange(e.target.value)}
            placeholder={searchPlaceholder}
            aria-label={searchPlaceholder}
            style={{
              flex: 1, minWidth: 0, border: 'none', outline: 'none', background: 'transparent',
              fontFamily: FONT.sans, fontSize: FS.md, color: C.textHeading,
            }}
          />
          {query !== '' && (
            // Хвост К9: тач-цель 40×40 (порог каркаса Г), иконка по-прежнему
            // ICON_SIZE.sm по центру — зона нажатия выросла, вид нет
            <button
              type="button"
              aria-label="Очистить поиск"
              onClick={() => onQueryChange('')}
              style={{
                display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                width: 40, height: 40, flexShrink: 0, padding: 0, border: 'none',
                borderRadius: R.sm, background: 'transparent', color: C.textMuted, cursor: 'pointer',
              }}
            >
              <X size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
            </button>
          )}
        </div>
        {createLabel && onCreate && (
          <Button
            variant="primary"
            pill
            isMobile
            leftIcon={<Plus size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />}
            onClick={onCreate}
          >
            {createLabel}
          </Button>
        )}
      </div>

      {/* Область: сегменты 36. На 360 «Специальности» влезает (замер макета М2) */}
      {areas && onAreaPick && (
        <div style={{ flexShrink: 0, padding: `0 ${SP.md}px ${SP.sm}px` }}>
          <PillSwitch
            value={activeArea ?? ''}
            options={(areas ?? []).map(a => ({ value: a.key, label: a.label }))}
            onChange={onAreaPick}
            isMobile
            fill
          />
        </div>
      )}

      {/* Чипы фильтра 32: активный — C.accentLight, рамка C.accentMuted (М2) */}
      {chips && chips.length > 0 && (
        <div style={{
          flexShrink: 0, display: 'flex', gap: SP.xs,
          padding: `0 ${SP.md}px ${SP.sm}px`,
        }}>
          {chips.map(c => (
            <button
              key={c.key}
              type="button"
              data-testid={c.testId}
              aria-pressed={c.active}
              onClick={c.onPress}
              style={{
                height: 32, padding: `0 ${SP.md}px`, boxSizing: 'border-box',
                borderRadius: R.max,
                border: c.active ? `1.5px solid ${C.accentMuted}` : `1px solid ${C.border}`,
                background: c.active ? C.accentLight : 'transparent',
                color: c.active ? C.accent : C.textSecondary,
                fontFamily: FONT.sans, fontSize: FS.sm, fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              {c.label}
            </button>
          ))}
        </div>
      )}

      {/* Список: строки 56 (аватар 32, «⋮» 40 — геометрия ui/ListRow isMobile) */}
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: `0 ${SP.sm}px ${SP.md}px` }}>
        {rows.map(r => (
          <div key={r.key}>
            {r.render(() => openSheet(r.key), sheetKey === r.key)}
          </div>
        ))}
        {listNote}
        {hiddenCount > 0 && onShowMore && (
          <ShowMoreRow hidden={hiddenCount} onShow={onShowMore} />
        )}
      </div>

      {/* Шторка действий: те же пункты, что меню десктопа (F, G). Шапка — аватар
          и имя записи (М2); выключенное действие не закрывает шторку */}
      {sheetRow && (
        <MobileSheet
          onClose={closeSheet}
          ariaLabel={`Действия: ${sheetRow.name}`}
          title={sheetRow.avatar != null ? (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: SP.sm, minWidth: 0 }}>
              {sheetRow.avatar}
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{sheetRow.name}</span>
            </span>
          ) : sheetRow.name}
          subtitle={sheetRow.subtitle}
        >
          {(sheetRow.actions ?? []).map(a => (
            <button
              key={a.key}
              type="button"
              aria-disabled={a.disabled || undefined}
              onClick={() => {
                if (a.disabled) return;
                // Фокус — на «⋮», открывший шторку (хвост К5); если действие
                // открывает диалог или поле правки, их autofocus перехватит
                // фокус дальше
                closeSheet();
                a.onSelect();
              }}
              style={{
                display: 'flex', alignItems: 'center', gap: SP.md,
                width: '100%', minHeight: 48, padding: `0 ${SP.md}px`,
                border: 'none', borderRadius: R.lg, background: 'transparent',
                cursor: a.disabled ? 'default' : 'pointer',
                fontFamily: FONT.sans, fontSize: FS.md, fontWeight: 500,
                color: a.disabled ? C.textMuted : (a.danger ? C.dangerText : C.textPrimary),
                textAlign: 'left',
              }}
            >
              {a.icon}
              <span style={{ flex: 1, minWidth: 0 }}>{a.label}</span>
              {a.hint && (
                <span style={{ fontSize: FS.xs, color: C.textMuted, fontFamily: FONT.mono }}>
                  {a.hint}
                </span>
              )}
            </button>
          ))}
        </MobileSheet>
      )}
    </SideDrawer>
  );
}

