// Студия специальностей (волна 3 редизайна personas-canvas, coverage.md §2):
// каталог слева, визитка справа; админ меняет аватар специальности через
// SpecialtyAvatarStudio (камера, файл, кроп, 4 кандидата, выбор, сброс —
// свежесть картинки по ?v=<file>).
//
// Карточка роли (вердикт 2b2205d7, п.2) несёт: вкладки «Профиль / Умения»
// (типовой профиль привязок — RoleBindingsBlock в режиме view, редактор не
// переписывается), список тех, кто работает по роли (RolePeopleSlice —
// наследники роли), и вход в ОБЩУЮ правку (onEditRole → старая форма
// SpecialtiesPage #/specialties/{key}/edit — адрес настройки не умирает).
//
// Десктопный рельс (шаг G волны personas-rail, макет М1 docs/mockups/
// personas-rail/proposal.md): список — панель `specialtiesList` на рельсе
// PanelZone (стор specialtiesPanels, набор SPECIALTIES_KEYS), строка —
// примитив ui/ListRow. Шапка панели (высоту несёт стандартная IslandHeader —
// гайд «Контролы в шапке панели»): слева чип области «Специальности», справа
// поиск 24 (открывает зону поиска в теле, Esc закрывает и очищает) и фильтр
// 24 (поповер «Все / Встроенные / Свои»; при активном фильтре — точка
// C.accent), «+» — только админу. Строки несут меню действий («⋮», правый
// клик, Shift+F10 → ui/Menu): у своей — создание, дублирование, переименование
// (F2, поле на месте) и удаление (с подтверждением); у встроенной — только
// «Дублировать как свою» и создание, переименование/удаление видимы, но
// выключены (И1: действия со специальностью — только admin). Действия
// «Дублировать» и удаление заняты на ключ (busy), повтор игнорируется.
//
// Границы: редакторы смежных подсистем (контракты, модели, SpecialtyEditView)
// НЕ переписываются; студия отвечает за витрину списка, визитку, админский
// аватар и точки входа. Старый раздел (#/specialties, SpecialtiesPage) живёт
// до отдельной задачи на замену маршрута.
//
// Раскладка: мобильная ветка (useIsMobile, MOBILE_MAX) — как была, список и
// визитка по очереди (её забирает шаг H); десктоп — IslandScaffold: рельс
// панелей по краям, центр студии прозрачный (шаг C).
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Camera, ChevronLeft, CloudOff, Copy, Filter, LayoutGrid, Pencil, Plus, Search, Trash2 } from 'lucide-react';
import type { SpecialtyCatalogEntry, SpecialtyPromptSectionsCatalog } from '../../types';
import { C, FONT, FS, R, SHADOW, SP } from '../../lib/design';
import { api } from '../../lib/api';
import { useIsMobile } from '../../lib/breakpoints';
import { useMe } from '../../lib/defaultPersona';
import { navPush } from '../../lib/nav';
import { showToast } from '../../lib/toast';
import { bumpPersonas, usePersonas } from '../../lib/personas';
import {
  getPromptSectionsCatalog, loadPromptSectionsCatalog, roleColorKey, specialtyOf,
} from '../../lib/specialties';
import {
  Button, ConfirmDialog, EmptyState, IconButton, IslandScaffold, ListRow, Menu, MenuItem, MenuSep,
  PanelHeaderSlot, SkeletonRow, TextField, usePanelElement, usePanelHeaderHold,
} from '../../components/ui';
import { PillSwitch } from '../../components/ui/PillSwitch';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { AGENT_COLORS } from '../../components/AgentSelector';
import { RoleBindingsBlock } from '../../components/specialties/RoleBindingsBlock';
import { RolePeopleSlice } from '../../components/specialties/RolePeopleSlice';
import { PanelZone } from '../workspace/PanelZone';
import { specialtiesPanels } from '../workspace/panelStackState';
import { SPECIALTIES_KEYS } from '../workspace/panelCatalog';
import { SpecialtyAvatarFace } from './SpecialtyAvatarFace';
import { SpecialtyAvatarStudio } from './SpecialtyAvatarStudio';
import type { SpecialtyAvatarStateDto } from './specialtyAvatarApi';

// Запись каталога студии: плюс поле avatar из admin-API аватара специальности
// (шаг 3 эпика, 9e48600ef). В типах features/specialties поля ещё нет — там
// живут DTO старого раздела; студия читает его как расширение.
type StudioEntry = SpecialtyCatalogEntry & { avatar?: SpecialtyAvatarStateDto | null };

// «Не задана» — у специальности нет ни карточки, ни аватара (бэкенд исключает
// этот ключ из TryResolveAvatarKey), в витрине студии строка бесполезна.
const HIDDEN_KEYS = new Set(['none']);

// «Показать ещё N» — после первых 8 строк (М1); порция вся оставшаяся:
// каталога специальностей на 8 строк больше не бывает
const RENDER_PAGE = 8;

// Фильтр каталога: поповер шапки «Показывать» (М1) — все / только встроенные /
// только свои записи реестра
type SpecialtyFilter = 'all' | 'builtin' | 'custom';

export function SpecialtiesStudioPage({ initialKey = null, onSelectKey, onEditRole, onCreateSpecialty }: {
  /** Ключ, открываемый при монтировании: диплинк #/specialties/{key}. */
  initialKey?: string | null;
  /** Выбор строки и «Назад» на мобиле — хосту, чтобы тот обновил адрес. */
  onSelectKey?: (key: string | null) => void;
  /** Вход в общую правку роли (#/specialties/{key}/edit) — хосту (вердикт 2b2205d7, п.2). */
  onEditRole?: (key: string) => void;
  /** Вход в создание специальности (#/specialties/new) — хосту
      (остаток 3e17a8a0, возврат QA-2: в студии кнопки создания не было). */
  onCreateSpecialty?: () => void;
} = {}) {
  const isMobile = useIsMobile();
  const me = useMe();
  const isAdmin = me.role === 'admin';

  const [entries, setEntries] = useState<StudioEntry[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(initialKey);
  // Вкладка карточки роли: «Профиль» — сведения, «Умения» — типовой профиль
  // привязок (вердикт 2b2205d7, п.2). Смена роли сбрасывает вкладку.
  const [roleTab, setRoleTab] = useState<'general' | 'skills'>('general');
  // Выбор строки — единая точка: состояние и адрес хоста/update
  const select = (key: string | null) => { setSelectedKey(key); setRoleTab('general'); onSelectKey?.(key); };
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<SpecialtyFilter>('all');
  // Око строки «Показать ещё»: сбрасывается при смене поиска или фильтра —
  // новый срез начинается с первых строк
  const [renderLimit, setRenderLimit] = useState(RENDER_PAGE);
  const changeQuery = (q: string) => { setQuery(q); setRenderLimit(RENDER_PAGE); };
  const pickFilter = (v: SpecialtyFilter) => { setFilter(v); setRenderLimit(RENDER_PAGE); };
  const [searchOpen, setSearchOpen] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);
  // Меню действий строки: ключ и якорь-DOMRect от «⋮»/ПКМ/Shift+F10
  const [rowMenu, setRowMenu] = useState<{ key: string; anchor: DOMRect } | null>(null);
  // Инлайн-переименование строки (F2 или пункт меню): ключ записи под правкой
  const [renameKey, setRenameKey] = useState<string | null>(null);
  // Удаление — в два шага: подтверждение (диалог) → сам запрос
  const [deleteTarget, setDeleteTarget] = useState<StudioEntry | null>(null);
  // Одна операция на ключ: busy-множество в полёте, повтор игнорируется
  // («Дублировать» дважды подряд — один createCustom)
  const busyRef = useRef<Set<string>>(new Set());

  // Каталог секций промптов (типовые умения роли, срез наследников) — ленивая
  // загрузка с общим кэшем: несколько экранов делят один запрос (образец —
  // PersonasSpecialties)
  const [promptSections, setPromptSections] =
    useState<SpecialtyPromptSectionsCatalog | null>(getPromptSectionsCatalog());
  useEffect(() => {
    let cancelled = false;
    void loadPromptSectionsCatalog().then(c => {
      if (!cancelled && c) setPromptSections(c);
    });
    return () => { cancelled = true; };
  }, []);

  // Наследники роли: персоны, у которых ЭФФЕКТИВНЫЙ ключ специальности === ключ
  // карточки (фильтр по specialtyOf — как в разделе персон)
  const allPersonas = usePersonas();
  const heirs = useMemo(
    () => (selectedKey ? allPersonas.filter(p => specialtyOf(p) === selectedKey) : []),
    [allPersonas, selectedKey],
  );

  const load = useCallback(() => {
    setLoadError(null);
    setEntries(null);
    api.specialties.list()
      .then(list => setEntries(list as StudioEntry[]))
      .catch((e: unknown) =>
        setLoadError(e instanceof Error && e.message ? e.message : 'Не удалось загрузить каталог'));
  }, []);
  useEffect(() => { load(); }, [load]);

  // Витрина: скрытые ключи, фильтр (все/встроенные/свои), поиск по подписи
  const visible = useMemo(() => {
    if (!entries) return null;
    const q = query.trim().toLowerCase();
    return entries.filter(e => {
      if (HIDDEN_KEYS.has(e.key)) return false;
      if (filter === 'custom' && !e.custom) return false;
      if (filter === 'builtin' && e.custom) return false;
      if (q && !e.label.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [entries, query, filter]);

  // Визитка ищется ПОЛНЫМ списком: поиск или фильтр могут скрыть выбранную
  // строку, но открытая карточка от этого не закрывается.
  const selected = entries?.find(e => e.key === selectedKey) ?? null;
  const baseLabel = selected?.base ? baseLabelOf(entries, selected.base) : null;

  // Успешное действие аватара: обновляем запись каталога — лицо в списке и
  // визитке перерисуются по новому ?v=<file> (после сброса — avatar=null).
  const handleAvatarChanged = useCallback((key: string, avatar: SpecialtyAvatarStateDto | null) => {
    setEntries(prev => prev && prev.map(e =>
      e.key === key ? { ...e, avatar: avatar ?? undefined } : e));
  }, []);

  // === Действия над специальностями (только админ — И1) ===

  const create = () => {
    if (onCreateSpecialty) onCreateSpecialty();
    else navPush({ screen: 'specialties', specialtyCreate: true });
  };

  // Свободный ключ копии: -copy, далее -copy-2, -copy-3… Занятыми считаются
  // все записи каталога, включая скрытый «none»
  const freeKey = (base: string): string => {
    const taken = new Set((entries ?? []).map(e => e.key));
    let candidate = `${base}-copy`;
    for (let i = 2; taken.has(candidate); i++) candidate = `${base}-copy-${i}`;
    return candidate;
  };

  // Тело записи из карточки каталога: подпись может быть заменена, остальное
  // (база, права, секции, умения, иконка, цвет) переезжает как есть
  const bodyFrom = (e: StudioEntry, label: string, base?: string) => ({
    label,
    description: e.description,
    base: base ?? e.base ?? '',
    icon: e.icon ?? undefined,
    color: e.color ?? undefined,
    contract: e.contract,
    promptSections: e.promptSections,
    defaultBindings: e.defaultBindings,
  });

  // «Дублировать» (своя) и «Дублировать как свою» (встроенная — базой станет
  // она сама). Одна операция на ключ: повтор пока операция в полёте — игнор.
  // Успех каталог перечитывает; НОВОЙ записью выбор не становится (устаревший
  // ответ не двигает выделение).
  const duplicate = async (e: StudioEntry) => {
    if (busyRef.current.has(e.key)) return;
    busyRef.current.add(e.key);
    const label = `${e.label} (копия)`;
    try {
      await api.specialties.createCustom(freeKey(e.key), bodyFrom(e, label, e.custom ? undefined : e.key));
      showToast('Специальности', `Создана «${label}»`);
      load();
    } catch (err) {
      // Отказ — сообщение на тосте; rejection наружу не уходит
      showToast('Специальности',
        err instanceof Error && err.message ? err.message : 'Не удалось создать специальность');
    } finally {
      busyRef.current.delete(e.key);
    }
  };

  // Инлайн-переименование: Enter/потеря фокуса — сохранить, Esc — отмена
  // (полевая гард внутри RenameField; сюда приходит только осмысленный новый
  // текст, отличный от прежнего)
  const commitRename = async (e: StudioEntry, label: string) => {
    setRenameKey(null);
    try {
      await api.specialties.updateCustom(e.key, bodyFrom(e, label));
      load();
    } catch (err) {
      showToast('Специальности',
        err instanceof Error && err.message ? err.message : 'Не удалось переименовать специальность');
    }
  };

  const confirmDelete = async () => {
    const e = deleteTarget;
    if (!e || busyRef.current.has(e.key)) return;
    busyRef.current.add(e.key);
    try {
      await api.specialties.deleteCustom(e.key);
      showToast('Специальности', `Удалена «${e.label}»`);
      setDeleteTarget(null);
      load();
    } catch (err) {
      // 409 «занята персонами» приходит текстом сервера — показываем как есть
      showToast('Специальности',
        err instanceof Error && err.message ? err.message : 'Не удалось удалить специальность');
      setDeleteTarget(null);
    } finally {
      busyRef.current.delete(e.key);
    }
  };

  const closeSearch = () => { setQuery(''); setSearchOpen(false); };

  // Подпись строки списка: у своей — «Своя · база «…»; у встроенной — описание
  const rowSubtitle = (e: StudioEntry): string | undefined => {
    if (e.custom) {
      const base = baseLabelOf(entries, e.base);
      return base ? `Своя · база «${base}»` : 'Своя';
    }
    return e.description;
  };

  // === Панель «Специальности» (десктопный рельс, М1) ===

  const listPanel = (
    <div
      aria-label="Каталог специальностей"
      style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', background: C.bgWhite, minWidth: 0 }}
    >
      <PanelHeaderControls
        searchOpen={searchOpen}
        filter={filter}
        isAdmin={isAdmin}
        onToggleSearch={() => (searchOpen ? closeSearch() : setSearchOpen(true))}
        onPickFilter={pickFilter}
        onCreate={create}
      />

      {/* Зона поиска под шапкой (М1): фокус сразу в поле, Esc закрывает и очищает */}
      {searchOpen && (
        <div style={{
          flexShrink: 0, padding: `${SP.xs}px ${SP.sm}px`,
          borderBottom: `1px solid ${C.borderLight}`, background: C.bgWhite,
        }}>
          <TextField
            value={query}
            onChange={changeQuery}
            placeholder="Найти специальность"
            ariaLabel="Найти специальность"
            autoFocus
            onEscape={closeSearch}
          />
        </div>
      )}

      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: `${SP.xs}px ${SP.xs}px ${SP.md}px` }}>
        {loadError ? (
          <EmptyState
            error
            icon={<CloudOff size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />}
            title={loadError}
            subtitle="Каталог специальностей не загрузился."
            onRetry={load}
          />
        ) : visible === null ? (
          // Загрузка каталога: скелетоны-строки примитива (М1: четыре по 42)
          <div aria-label="Загрузка каталога">
            <ListRow name="" skeleton />
            <ListRow name="" skeleton />
            <ListRow name="" skeleton />
            <ListRow name="" skeleton />
          </div>
        ) : visible.length === 0 ? (
          <EmptyState
            icon={<Search size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />}
            title="Ничего не найдено"
            subtitle={query.trim()
              ? 'Другой запрос или сбросьте фильтр.'
              : filter === 'builtin' ? 'Встроенных специальностей нет.'
              : filter === 'custom' ? 'Своих специальностей пока нет — создайте через «+».'
              : 'Каталог пуст.'}
          />
        ) : (
          <>
            {visible.slice(0, renderLimit).map(e => (
              <div
                key={e.key}
                data-testid="specialty-row"
                data-key={e.key}
                // F2 — переименовать, Del — удалить (пути шага И1; только у своей
                // записи и только админу — у встроенной оба действия закрыты)
                onKeyDown={ev => {
                  if (!isAdmin || !e.custom || renameKey === e.key) return;
                  if (ev.key === 'F2') { ev.preventDefault(); setRenameKey(e.key); }
                  else if (ev.key === 'Delete' || ev.key === 'Del') { ev.preventDefault(); setDeleteTarget(e); }
                }}
              >
                <ListRow
                  avatar={<SpecialtyAvatarFace catalog={e} roleKey={e.key} avatar={e.avatar} size={32} />}
                  name={e.label}
                  subtitle={rowSubtitle(e)}
                  selected={e.key === selectedKey}
                  menuOpen={rowMenu?.key === e.key}
                  readOnly={!isAdmin}
                  editing={renameKey === e.key}
                  editSlot={
                    <RenameField
                      initial={e.label}
                      onCancel={() => setRenameKey(null)}
                      onSave={label => { void commitRename(e, label); }}
                    />
                  }
                  ariaLabel={e.label}
                  onOpen={() => select(e.key)}
                  onMenuOpen={isAdmin ? anchor => setRowMenu({ key: e.key, anchor }) : undefined}
                />
              </div>
            ))}
            {visible.length > renderLimit && (
              <div style={{ display: 'flex', justifyContent: 'center', paddingTop: SP.xs }}>
                <Button
                  variant="ghost" size="sm" dataTestId="studio-show-more"
                  onClick={() => setRenderLimit(visible.length)}
                >
                  Показать ещё {visible.length - renderLimit}
                </Button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );

  // Панель рельсы: та же контент-зона, что рисует PanelShell
  const zonePanels = { specialtiesList: listPanel };

  // === Визитка (общая ветка: центр десктопа и экран мобила) ===
  const card = (
    <section
      style={{ flex: 1, minWidth: 0, minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column' }}
      aria-label="Карточка специальности"
    >
      {isMobile && (
        <div style={{
          flex: 'none', display: 'flex', alignItems: 'center', gap: SP.sm,
          padding: `${SP.sm}px ${SP.md}px`, borderBottom: `1px solid ${C.borderLight}`,
        }}>
          <button
            type="button"
            data-testid="studio-back"
            aria-label="Назад к каталогу"
            onClick={() => select(null)}
            style={{
              display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
              width: 40, height: 40, borderRadius: R.md,
              border: 'none', background: 'transparent', color: C.textSecondary, cursor: 'pointer',
            }}
          >
            <ChevronLeft size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
          </button>
          <div style={{
            fontFamily: FONT.serif, fontSize: FS.md, fontWeight: 600,
            color: C.textHeading, overflow: 'hidden', textOverflow: 'ellipsis',
            whiteSpace: 'nowrap', flex: 1, minWidth: 0,
          }}>
            {selected?.label ?? 'Специальности'}
          </div>
        </div>
      )}

      {loadError ? null
        : !selected ? (
          <div style={{ flex: 1, display: 'grid', placeItems: 'center', padding: SP.xl }}>
            <EmptyState
              icon={<LayoutGrid size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />}
              title="Выберите специальность"
              subtitle="Слева — каталог: встроенные роли и свои записи. Карточка покажет описание и аватар."
            />
          </div>
        ) : (
          <div style={{ width: '100%', maxWidth: 640, margin: '0 auto', padding: SP.xl }}>
            {/* Аватар с камерой админа: оверлей как в макете (profile → cover) */}
            <div style={{ position: 'relative', width: 96, height: 96, marginBottom: SP.lg }}>
              <SpecialtyAvatarFace catalog={selected} roleKey={selected.key} avatar={selected.avatar} size={96} />
              {isAdmin && (
                <button
                  type="button"
                  data-testid="avatar-camera"
                  aria-label="Изменить картинку"
                  onClick={() => setEditorOpen(true)}
                  style={{
                    position: 'absolute', right: -4, bottom: -4,
                    width: 32, height: 32, borderRadius: R.full,
                    border: `2px solid ${C.bgMain}`, background: C.accent,
                    color: C.onAccent, cursor: 'pointer',
                    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                  }}
                >
                  <Camera size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                </button>
              )}
            </div>

            <h2 style={{
              margin: 0, fontFamily: FONT.serif, fontSize: FS.h2, fontWeight: 600,
              color: C.textHeading, overflowWrap: 'anywhere',
            }}>
              {selected.label}
            </h2>
            {selected.description && (
              <p style={{
                margin: `${SP.sm}px 0 0`, maxWidth: '52ch',
                fontSize: FS.base, color: C.textSecondary, textWrap: 'pretty',
              }}>
                {selected.description}
              </p>
            )}

            {/* Вкладки карточки роли (макет: roleTabs) — вердикт 2b2205d7, п.2 */}
            <div data-testid="role-tabs" style={{ marginTop: SP.lg }}>
              <PillSwitch<'general' | 'skills'>
                value={roleTab}
                options={[
                  { value: 'general', label: 'Профиль' },
                  { value: 'skills', label: 'Умения' },
                ]}
                onChange={setRoleTab}
                isMobile={isMobile}
              />
            </div>

            {roleTab === 'skills' && (
              <div style={{ marginTop: SP.xl }}>
                {/* Типовой профиль привязок роли — действующий блок в режиме
                    view; правка умений живёт в общей форме настройки роли */}
                <RoleBindingsBlock
                  roleKey={selected.key}
                  bindings={promptSections?.specialties?.[selected.key]?.defaultBindings ?? []}
                  mode="view"
                  accent={AGENT_COLORS[roleColorKey(selected, selected.key)] ?? C.textHeading}
                />
              </div>
            )}

            {roleTab === 'general' && (<>
            <div style={{
              marginTop: SP.xl, display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
              gap: SP.md, padding: SP.md, borderRadius: R.lg, background: C.bgInset,
            }}>
              <div>
                <div style={factLabel}>Ключ</div>
                <code style={{ fontFamily: FONT.mono, fontSize: FS.sm, color: C.textPrimary }}>
                  {selected.key}
                </code>
              </div>
              {selected.custom && baseLabel && (
                <div>
                  <div style={factLabel}>База поведения</div>
                  <b style={{ fontSize: FS.md, fontWeight: 600 }}>{baseLabel}</b>
                </div>
              )}
              <div>
                <div style={factLabel}>Картинка</div>
                <b style={{ fontSize: FS.md, fontWeight: 600 }}>
                  {selected.avatar ? 'Своя (админ-переопределение)' : 'Штатная'}
                </b>
              </div>
            </div>

            {/* Список наследников роли: кто работает по ней (срез персон) */}
            <div style={{
              marginTop: SP.xl, borderTop: `1px solid ${C.borderLight}`, paddingTop: SP.lg,
            }}>
              <div style={{
                fontFamily: FONT.sans, fontSize: FS.xs, fontWeight: 600,
                textTransform: 'uppercase', letterSpacing: '0.06em',
                color: C.textMuted, marginBottom: SP.sm,
              }}>
                Кто работает по этой роли
              </div>
              {heirs.length > 0 ? (
                <RolePeopleSlice
                  roleKey={selected.key}
                  personas={heirs}
                  catalog={promptSections}
                  onPersonaUpdated={() => { void bumpPersonas(); }}
                />
              ) : (
                <div style={{ fontSize: FS.sm, color: C.textSecondary, lineHeight: 1.5 }}>
                  Пока никто не работает по этой роли.
                </div>
              )}
            </div>

            {isAdmin && (
              <div style={{ marginTop: SP.xl, display: 'flex', gap: SP.sm, flexWrap: 'wrap' }}>
                <Button
                  variant="secondary" size="md" dataTestId="avatar-edit-button"
                  onClick={() => setEditorOpen(true)}
                >
                  Изменить картинку
                </Button>
                {/* Вход в ОБЩУЮ правку роли: старая форма настройки
                    (#/specialties/{key}/edit) — адрес не умирает */}
                <Button
                  variant="ghost" size="md" dataTestId="role-edit-button"
                  onClick={() => {
                    if (onEditRole) onEditRole(selected.key);
                    else navPush({ screen: 'specialties', specialty: selected.key, specialtyEdit: true });
                  }}
                >
                  Редактировать роль
                </Button>
              </div>
            )}
            </>)}
          </div>
        )}
    </section>
  );

  // Редактор аватара (открывается только админу; серверная роль не
  // проверяется здесь повторно — admin-ручки вернут 403, и редактор
  // покажет текст ошибки)
  const avatarEditor = editorOpen && selected && isAdmin ? (
    <SpecialtyAvatarStudio
      catalog={selected}
      roleKey={selected.key}
      label={selected.label}
      avatar={selected.avatar ?? null}
      onChanged={handleAvatarChanged}
      onClose={() => setEditorOpen(false)}
    />
  ) : null;

  // === Мобильная ветка — как была (её забирает шаг H) ===
  const railStyle: CSSProperties = {
    flex: '1 1 auto',
    minWidth: 0,
    display: 'flex',
    flexDirection: 'column',
    background: C.bgPanel,
    minHeight: 0,
  };

  if (isMobile) {
    return (
      <div style={{
        flex: 1, minHeight: 0, display: 'flex',
        background: 'transparent', fontFamily: FONT.sans, color: C.textPrimary,
      }}>
        {!selectedKey && (
          <aside style={railStyle} aria-label="Каталог специальностей">
            <div style={{
              padding: `${SP.md}px ${SP.md}px ${SP.sm}px`,
              display: 'flex', flexDirection: 'column', gap: SP.sm,
              borderBottom: `1px solid ${C.borderLight}`,
            }}>
              <TextField
                value={query}
                onChange={changeQuery}
                placeholder="Найти специальность"
                ariaLabel="Найти специальность"
              />
              <div style={{ display: 'flex', gap: SP.xs }}>
                {([
                  { value: 'all', label: 'Все' },
                  { value: 'custom', label: 'Свои' },
                ] as { value: SpecialtyFilter; label: string }[]).map(f => (
                  <button
                    key={f.label}
                    type="button"
                    data-testid={`studio-filter-${f.value}`}
                    aria-pressed={filter === f.value}
                    onClick={() => pickFilter(f.value)}
                    style={{
                      padding: `${SP.xs}px ${SP.md}px`,
                      borderRadius: R.max,
                      border: filter === f.value ? `1.5px solid ${C.accent}` : `1px solid ${C.border}`,
                      background: filter === f.value ? C.accentLight : 'transparent',
                      color: filter === f.value ? C.accent : C.textSecondary,
                      fontFamily: FONT.sans, fontSize: FS.sm, fontWeight: 600,
                      cursor: 'pointer', minHeight: 32,
                    }}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
              {/* Вход в создание специальности (админ-гейт, как «Редактировать роль»):
                  в мастере кнопка жила в витрине (SpecialtyListView, onCreate) —
                  остаток 3e17a8a0, возврат QA-2. Ведёт в старую форму #/specialties/new */}
              {isAdmin && (
                <Button
                  variant="primary" size="md" dataTestId="studio-create-button"
                  onClick={create}
                >
                  + Новая специальность
                </Button>
              )}
            </div>

            <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: `${SP.xs}px 0 ${SP.md}px` }}>
              {loadError ? (
                <EmptyState
                  error
                  icon={<CloudOff size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />}
                  title={loadError}
                  subtitle="Каталог специальностей не загрузился."
                  onRetry={load}
                />
              ) : visible === null ? (
                // Загрузка каталога: три строки-скелетона, не пустота
                <div aria-label="Загрузка каталога">
                  <SkeletonRow /><SkeletonRow /><SkeletonRow />
                </div>
              ) : visible.length === 0 ? (
                <EmptyState
                  icon={<Search size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />}
                  title="Ничего не найдено"
                  subtitle={query.trim()
                    ? 'Другой запрос или сбросьте фильтр «Свои».'
                    : 'Каталог пуст.'}
                />
              ) : (
                visible.map(e => (
                  <button
                    key={e.key}
                    type="button"
                    data-testid="specialty-row"
                    data-key={e.key}
                    aria-current={e.key === selectedKey}
                    onClick={() => select(e.key)}
                    style={{
                      display: 'flex', alignItems: 'center', gap: SP.md,
                      padding: `${SP.sm}px ${SP.md}px`,
                      margin: `0 ${SP.xs}px`,
                      borderRadius: R.md,
                      border: 'none', cursor: 'pointer', textAlign: 'left',
                      background: e.key === selectedKey ? C.accentMuted : 'transparent',
                      color: C.textPrimary,
                      fontFamily: FONT.sans,
                    }}
                  >
                    <SpecialtyAvatarFace catalog={e} roleKey={e.key} avatar={e.avatar} size={36} />
                    <span style={{ minWidth: 0, flex: 1 }}>
                      <b style={{ display: 'block', fontSize: FS.md, fontWeight: 600 }}>
                        {e.label}
                      </b>
                      {e.custom && (
                        <small style={{ fontSize: FS.xs, color: C.textSecondary }}>
                          {rowSubtitle(e)}
                        </small>
                      )}
                    </span>
                  </button>
                ))
              )}
            </div>
          </aside>
        )}
        {selectedKey && card}
        {avatarEditor}
      </div>
    );
  }

  // === Десктоп: рельс панелей по краям | центр студии прозрачный (М1) ===
  const menuEntry = rowMenu ? (entries ?? []).find(x => x.key === rowMenu.key) ?? null : null;

  return (
    <div style={{ flex: 1, minHeight: 0 }}>
      <IslandScaffold
        left={<PanelZone side="left" panelStack={specialtiesPanels} allowedKeys={SPECIALTIES_KEYS} panels={zonePanels} />}
        right={<PanelZone side="right" panelStack={specialtiesPanels} allowedKeys={SPECIALTIES_KEYS} panels={zonePanels} />}
        centerBare
        center={card}
      />
      {avatarEditor}

      {/* Меню действий строки: «⋮», правый клик и Shift+F10 зовут одно меню (М1) */}
      {rowMenu && menuEntry && isAdmin && (
        <Menu
          anchor={rowMenu.anchor}
          onClose={() => setRowMenu(null)}
          minWidth={220}
        >
          {menuEntry.custom ? (<>
            <MenuItem
              label="Новая специальность"
              icon={<Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
              onClick={() => { setRowMenu(null); create(); }}
            />
            <MenuItem
              label="Дублировать"
              icon={<Copy size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
              onClick={() => { setRowMenu(null); void duplicate(menuEntry); }}
            />
            <MenuItem
              label="Переименовать"
              hint="F2"
              icon={<Pencil size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
              onClick={() => { setRowMenu(null); setRenameKey(menuEntry.key); }}
            />
            <MenuSep />
            <MenuItem
              label="Удалить…"
              hint="Del"
              danger
              icon={<Trash2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
              onClick={() => { setRowMenu(null); setDeleteTarget(menuEntry); }}
            />
          </>) : (<>
            {/* Подзаголовок объясняет, почему часть пунктов выключена (М1) */}
            <div style={{
              padding: '6px 10px 4px', fontSize: FS.xs, fontWeight: 600,
              color: C.textMuted, fontFamily: FONT.sans,
            }}>
              Встроенная специальность
            </div>
            <MenuItem
              label="Дублировать как свою"
              icon={<Copy size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
              onClick={() => { setRowMenu(null); void duplicate(menuEntry); }}
            />
            <MenuItem
              label="Новая специальность"
              icon={<Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
              onClick={() => { setRowMenu(null); create(); }}
            />
            <MenuSep />
            {/* И1: встроенную нельзя переименовать и удалить — пункты видны,
                но выключены (aria-disabled), чтобы было видно, почему */}
            <MenuItem
              label="Переименовать"
              ariaDisabled
              icon={<Pencil size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
              onClick={() => {}}
            />
            <MenuItem
              label="Удалить…"
              danger
              ariaDisabled
              icon={<Trash2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
              onClick={() => {}}
            />
          </>)}
        </Menu>
      )}

      {deleteTarget && (
        <ConfirmDialog
          title="Удалить специальность?"
          subtitle={`Запись реестра «${deleteTarget.label}» будет удалена. Занятую персонами запись сервер не удаляет.`}
          confirmLabel="Удалить"
          confirmVariant="danger"
          onConfirm={() => { void confirmDelete(); }}
          onCancel={() => setDeleteTarget(null)}
        />
      )}
    </div>
  );
}

// Чип области в шапке панели (М1, левый слот): подпись раздела. Статичен — у
// панели специальностей область одна, меню областей (чип персон F) ей не нужно.
// ui/SectionChip здесь не используется: его меню привязано к вики (пункт
// «Следовать за открытой страницей» и вики-заголовок — SectionChip.tsx), а
// план волны (риск 4) предполагает чип области «собирают в своём экране».
const areaChipStyle: CSSProperties = {
  display: 'inline-flex', alignItems: 'center',
  height: SP.xl, boxSizing: 'border-box',
  padding: `0 ${SP.sm}px`, maxWidth: 150,
  borderRadius: R.sm, background: C.bgInset, color: C.textPrimary,
  fontSize: FS.xs, fontWeight: 600, fontFamily: FONT.sans,
  flexShrink: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
};

// Контролы шапки панели: чип области, поиск 24, фильтр 24 (поповер), «+» 24
// (pinned, только админу). Живут ВНУТРИ контента панели — так доступ к шапке
// через PanelHeaderSlot-контекст (hold, рамки попапа) работает: хук, зовённый
// выше PanelShell, контекста не видит.
function PanelHeaderControls({ searchOpen, filter, isAdmin, onToggleSearch, onPickFilter, onCreate }: {
  searchOpen: boolean;
  filter: SpecialtyFilter;
  isAdmin: boolean;
  onToggleSearch: () => void;
  onPickFilter: (v: SpecialtyFilter) => void;
  onCreate: () => void;
}) {
  const [filterOpen, setFilterOpen] = useState(false);
  const [filterAnchor, setFilterAnchor] = useState<DOMRect | null>(null);
  const panel = usePanelElement();
  // Пока открыт поиск или поповер фильтра (или фильтр активен — его точку
  // видно и в покое), курсор уходит с карточки: шапка не должна гаснуть
  usePanelHeaderHold(searchOpen || filterOpen || filter !== 'all');

  return (<>
    <PanelHeaderSlot side="left">
      <span data-testid="studio-area-chip" title="Специальности" style={areaChipStyle}>
        Специальности
      </span>
    </PanelHeaderSlot>
    <PanelHeaderSlot>
      <IconButton
        size="xs"
        active={searchOpen}
        expanded={searchOpen}
        title={searchOpen ? 'Закрыть поиск' : 'Поиск по специальностям'}
        ariaLabel="Поиск по специальностям"
        onClick={onToggleSearch}
      >
        <Search size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
      </IconButton>
      <span style={{ position: 'relative', display: 'inline-flex' }}>
        <IconButton
          size="xs"
          active={filter !== 'all'}
          expanded={filterOpen}
          title="Фильтр каталога"
          ariaLabel="Фильтр каталога"
          onClick={e => {
            if (filterOpen) { setFilterOpen(false); return; }
            setFilterAnchor(e.currentTarget.getBoundingClientRect());
            setFilterOpen(true);
          }}
        >
          <Filter size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
        </IconButton>
        {/* Точка активного фильтра (М1): иконка видна и без наведения */}
        {filter !== 'all' && (
          <span
            data-testid="studio-filter-dot"
            aria-hidden
            style={{
              position: 'absolute', top: 2, right: 2, width: 6, height: 6,
              borderRadius: '50%', background: C.accent, pointerEvents: 'none',
            }}
          />
        )}
      </span>
    </PanelHeaderSlot>
    {isAdmin && (
      <PanelHeaderSlot pinned>
        <span data-testid="studio-create-button" style={{ display: 'inline-flex' }}>
          <IconButton
            size="xs"
            title="Новая специальность"
            ariaLabel="Новая специальность"
            style={{ background: C.accent, color: C.onAccent }}
            onClick={onCreate}
          >
            <Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          </IconButton>
        </span>
      </PanelHeaderSlot>
    )}
    {filterOpen && filterAnchor && (
      <Menu
        anchor={filterAnchor}
        onClose={() => setFilterOpen(false)}
        boundary={panel?.getBoundingClientRect() ?? null}
        minWidth={220}
      >
        <div style={{ padding: '4px 10px 6px', fontSize: FS.xs, fontWeight: 600, color: C.textMuted, fontFamily: FONT.sans }}>
          Показывать
        </div>
        <div style={{ padding: '0 6px 6px' }}>
          <PillSwitch<SpecialtyFilter>
            value={filter}
            options={[
              { value: 'all', label: 'Все', testId: 'studio-filter-all' },
              { value: 'builtin', label: 'Встроенные', testId: 'studio-filter-builtin' },
              { value: 'custom', label: 'Свои', testId: 'studio-filter-custom' },
            ]}
            onChange={v => { onPickFilter(v); setFilterOpen(false); }}
          />
        </div>
      </Menu>
    )}
  </>);
}

// Поле инлайн-переименования (М1): имя превращается в поле на месте;
// Enter — сохранить, Esc — отменить, потеря фокуса — сохранить. Повторный
// commit (Enter и затем blur) гасит флаг.
function RenameField({ initial, onCancel, onSave }: {
  initial: string;
  onCancel: () => void;
  onSave: (label: string) => void;
}) {
  const [value, setValue] = useState(initial);
  const doneRef = useRef(false);
  const commit = () => {
    if (doneRef.current) return;
    doneRef.current = true;
    const next = value.trim();
    if (!next || next === initial.trim()) onCancel();
    else onSave(next);
  };
  return (
    <input
      autoFocus
      value={value}
      aria-label="Новое имя специальности"
      onChange={e => setValue(e.target.value)}
      onKeyDown={e => {
        if (e.key === 'Enter') { e.preventDefault(); commit(); }
        else if (e.key === 'Escape') { doneRef.current = true; onCancel(); }
      }}
      onBlur={commit}
      style={{
        width: '100%', boxSizing: 'border-box',
        fontSize: FS.base, fontWeight: 600, fontFamily: FONT.sans, color: C.textHeading,
        background: C.bgWhite, border: `1px solid ${C.accent}`, borderRadius: R.sm,
        padding: '2px 6px', outline: 'none', boxShadow: SHADOW.focus,
      }}
    />
  );
}

// Подпись базы своей записи по ключу: подпись базы из каталога, если она там
// есть; иначе — ключ как есть (база могла отделиться от каталога).
function baseLabelOf(entries: StudioEntry[] | null, base?: string | null): string | null {
  if (!base) return null;
  return entries?.find(b => b.key === base)?.label ?? base;
}

const factLabel: CSSProperties = {
  fontSize: FS.xs, fontWeight: 600, textTransform: 'uppercase',
  letterSpacing: '0.06em', color: C.textMuted, marginBottom: SP.xxs,
  fontFamily: FONT.sans,
};