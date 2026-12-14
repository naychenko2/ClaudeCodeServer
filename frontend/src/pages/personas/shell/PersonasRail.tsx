// Каталог персон студии, ДВЕ ветки:
// • PersonasRailPanel (шаг F, М1 docs/mockups/personas-rail) — тело панели
//   `personasList` на рельсе PanelZone (десктоп): шапка в слотах PanelShell
//   (SectionChip областей, поиск 24, «+» primary 24), зона поиска 32 в теле,
//   строки ui/ListRow, «Показать ещё» после 8 строк, действия строки
//   (дублировать/переименовать/удалить — api.personas + DeletePersonaDialog);
// • действия строк вынесены в хук usePersonaRowActions (ниже): тот же набор
//   зовёт мобильный ящик CatalogDrawer (шаг H, М2) на экране студии. Прежний
//   мобильный остров PersonasRail на шаге H удалён — список на мобиле стал
//   выдвижным ящиком, экран-список ушёл.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Plus, Search, User, Users, X } from 'lucide-react';
import type { CreatePersonaDto, Persona, Project } from '../../../types';
import { C, FONT, FS, R, SHADOW, SP } from '../../../lib/design';
import { Chip } from '../../../components/ui/Chip';
import { IconButton } from '../../../components/ui/IconButton';
import { PanelHeaderSlot } from '../../../components/ui/PanelHeaderSlot';
import { SectionChip } from '../../../components/ui/SectionChip';
import { ICON_SIZE, ICON_STROKE } from '../../../components/ui/icons';
import { api } from '../../../lib/api';
import { bumpPersonas } from '../../../lib/personas';
import { personaLabel } from '../../../lib/personaDisplay';
import { showToast } from '../../../lib/toast';
import { canPersona, personaRole } from '../../../features/personas/personaRights';
import { DeletePersonaDialog } from '../../../features/personas/DeletePersonaDialog';
import type { GlobalListMode, PersonaGroup, StudioArea } from './studioModel';
import { studioProject } from '../tabs/studioTabsModel';
import { PersonaRow, type PersonaRowRights } from './PersonaRow';
import { LinkRow } from './parts';

// «Показать ещё N» — после первых RAIL_PAGE строк (М1); окно сбрасывается
// при смене области, режима и поиска (механика SessionList.renderLimit).
// Экспорт нужен экрану студии: мобильный ящик каталога режет окно тем же числом
export const RAIL_PAGE = 8;

// Копия для «Дублировать»: содержимое и зона персоны, имя — «… (копия)».
// handle НЕ передаётся — бэк генерирует уникальный из нового имени; аватар
// и голос не копируются (файл привязан к исходной персоне).
function duplicateDto(p: Persona, num: number | null | undefined): CreatePersonaDto {
  return {
    name: `${personaLabel(p, num ?? null)} (копия)`,
    role: p.role,
    description: p.description,
    systemPrompt: p.systemPrompt,
    contract: p.contract ?? undefined,
    greeting: p.greeting,
    model: p.model,
    modelTier: p.modelTier,
    color: p.avatar?.color,
    memoryEnabled: p.memoryEnabled,
    lightContext: p.lightContext ?? undefined,
    gender: p.gender,
    tools: p.tools ?? undefined,
    access: p.access,
    disallowedTools: p.disallowedTools ?? undefined,
    inheritsAccess: p.inheritsAccess,
    specialty: p.specialty,
    scope: p.scope,
    projectId: p.projectId,
    sphereId: p.sphereId,
    allProjectsAccess: p.allProjectsAccess,
  };
}

// Действия строки каталога — ОДИН набор хендлеров для десктопной панели
// (PersonasRailPanel, шаг F) и мобильного ящика (CatalogDrawer, шаг H):
// права — та же матрица canPersona (И1), дублирование/удаление заняты на id
// (busy), ошибка переименования показана тостом, имя возвращается из стора —
// rejection наружу не выходит.
export function usePersonaRowActions(opts: {
  projects: readonly Project[];
  canCreate: boolean;
  numbers: ReadonlyMap<string, number>;
  onNew: () => void;
}) {
  const { projects, canCreate, numbers, onNew } = opts;
  // Идёт инлайн-правка имени этой строки (М1: F2 / «Переименовать»)
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Persona | null>(null);
  // «Дублировать»/«Удалить» — одна операция на id (busy), повтор игнорируется
  const busyRef = useRef<Set<string>>(new Set());

  // Права строк — та же матрица canPersona, что у кнопок студии (И1):
  // контекст — проект персоны (studioProject), роль — его myRole. Фолбэк
  // «текущий проект, если его нет в списке» убран как мёртвый (хвост F):
  // projects — полный список (useAllProjects), текущий проект в него входит,
  // studioProject находит его сам
  const rightsOf = useCallback((p: Persona): PersonaRowRights => {
    const role = personaRole(p, projects);
    const ctx = studioProject(p, projects);
    return {
      edit: canPersona(role, 'editCard', ctx),
      duplicate: canPersona(role, 'createPersona', ctx),
      remove: canPersona(role, 'delete', ctx),
      create: canCreate,
    };
  }, [projects, canCreate]);

  // Пункты меню строки. Действия пишут в стор персон (bumpPersonas) — выделение
  // строк не трогают: устаревший ответ (приехал после смены области/выбора)
  // применяется к стору, строку не выбирает и не выделяет.
  const onAction = useCallback((a: 'new' | 'duplicate' | 'rename' | 'delete', p: Persona) => {
    if (a === 'new') { onNew(); return; }
    if (a === 'rename') { setRenamingId(p.id); return; }
    if (a === 'delete') { setDeleteTarget(p); return; }
    // 'duplicate': повтор во время полёта игнорируется — одна операция на id
    if (busyRef.current.has(p.id)) return;
    busyRef.current.add(p.id);
    api.personas.create(duplicateDto(p, numbers.get(p.id)))
      .then(() => { bumpPersonas(); })
      .catch(e => { showToast('Персоны', e instanceof Error ? e.message : 'Не удалось дублировать персону.'); })
      .finally(() => { busyRef.current.delete(p.id); });
  }, [onNew, numbers]);

  // Переименование: ошибка показана тостом, имя возвращается из стора,
  // rejection наружу не выходит
  const onRename = useCallback(async (p: Persona, name: string): Promise<boolean> => {
    try {
      await api.personas.update(p.id, { name });
      bumpPersonas();
      return true;
    } catch (e) {
      showToast('Персоны', e instanceof Error ? e.message : 'Не удалось переименовать персону.');
      return false;
    } finally {
      setRenamingId(null);
    }
  }, []);

  const onRenameCancel = useCallback((p: Persona) => {
    setRenamingId(cur => (cur === p.id ? null : cur));
  }, []);

  // «Удалить…» — действующий диалог с обработкой дефолта-преемника
  const deleteDialog = deleteTarget ? (
    <DeletePersonaDialog
      persona={deleteTarget}
      onDeleted={() => { setDeleteTarget(null); bumpPersonas(); }}
      onCancel={() => { setDeleteTarget(null); }}
    />
  ) : null;

  return { rightsOf, onAction, onRename, onRenameCancel, renamingId, deleteDialog };
}

// ——— Десктоп: тело панели `personasList` (шаг F, М1) ———

// Кнопка-строка «Показать ещё N» (М1): 32, FS.sm/500 C.textSecondary,
// при наведении — C.bgSelected.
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

export function PersonasRailPanel({
  area, project, groups, query, onQueryChange, mode, onModeChange,
  selectedId, homeActive, onOpenHome, onOpenPersona,
  onNew, canCreate, numbers, projects, counts, onAreaPick,
}: {
  area: StudioArea;
  project: Project | null;
  groups: PersonaGroup[];
  query: string;
  onQueryChange: (v: string) => void;
  mode: GlobalListMode;
  onModeChange: (m: GlobalListMode) => void;
  selectedId: string | null;
  homeActive: boolean;
  onOpenHome: () => void;
  onOpenPersona: (p: Persona) => void;
  onNew: () => void;
  canCreate: boolean;
  numbers: ReadonlyMap<string, number>;
  // Проекты для матрицы прав строк (И1: canPersona по роли в проекте персоны)
  projects: readonly Project[];
  // Счётчики областей для меню SectionChip («Глобальные · N» и т.п.)
  counts: { global: number; team: number; specialties: number };
  // Выбор области, включая «Специальности» — переход в свой раздел хаба
  onAreaPick: (v: StudioArea | 'specialties') => void;
}) {
  const [searchOpen, setSearchOpen] = useState(false);
  // Действия строки — общий хук шагов F и H (права, busy, тосты)
  const rowActions = usePersonaRowActions({ projects, canCreate, numbers, onNew });

  // Окно строк: первые RAIL_PAGE; сброс при смене области, режима и поиска
  // (как renderLimit в SessionList)
  const [renderLimit, setRenderLimit] = useState(RAIL_PAGE);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- сброс окна при смене области, режима и поиска
  useEffect(() => { setRenderLimit(RAIL_PAGE); }, [area, mode, query]);

  // Закрытие поиска очищает запрос (М1: Esc закрывает и очищает)
  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    onQueryChange('');
  }, [onQueryChange]);

  // Подпись команды: чип и пункт меню (М1: «Команда · <проект>»)
  const teamLabel = `Команда${project?.name ? ` · ${project.name}` : ''}`;
  const chipLabel = area === 'global'
    ? 'Глобальные'
    : teamLabel;
  // Меню областей со счётчиками (М1). «Специальности» — не область студии,
  // а переход в свой раздел: решает onAreaPick (хост-экран).
  const areaOptions = [
    { key: 'global', label: counts.global > 0 ? `Глобальные · ${counts.global}` : 'Глобальные' },
    { key: 'team', label: counts.team > 0 ? `${teamLabel} · ${counts.team}` : teamLabel },
    { key: 'specialties', label: counts.specialties > 0 ? `Специальности · ${counts.specialties}` : 'Специальности' },
  ];

  // Окно строк: бюджет режется по группам в их порядке; «Обзор» — вне окна
  const allCount = groups.reduce((n, g) => n + g.personas.length, 0);
  const hiddenCount = Math.max(0, allCount - renderLimit);
  let budget = renderLimit;

  return (
    <aside
      aria-label="Каталог персон"
      style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}
    >
      {/* Шапка панели (М1): чип областей — в левом слоте за названием, виден
          и в покое (restVisible: скрыты только поиск/фильтр — макет М1,
          дефект 61dc32b2); поиск — первая нейтральная иконка, «+» —
          единственное закреплённое действие (виден всегда) */}
      <PanelHeaderSlot side="left" restVisible>
        <SectionChip
          value={{ mode: 'section', key: area }}
          options={areaOptions}
          allowAll={false}
          allowFollow={false}
          title="Область каталога"
          label={chipLabel}
          onChange={v => { if (v.mode === 'section') onAreaPick(v.key as StudioArea | 'specialties'); }}
        />
      </PanelHeaderSlot>
      <PanelHeaderSlot>
        <IconButton
          size="xs"
          active={searchOpen}
          expanded={searchOpen}
          title={searchOpen ? 'Закрыть поиск' : 'Поиск по персонам'}
          ariaLabel={searchOpen ? 'Закрыть поиск' : 'Поиск по персонам'}
          onClick={() => { if (searchOpen) closeSearch(); else setSearchOpen(true); }}
        >
          <Search size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
        </IconButton>
      </PanelHeaderSlot>
      {canCreate && (
        <PanelHeaderSlot pinned>
          <IconButton
            size="xs"
            title="Новая персона"
            ariaLabel="Новая персона"
            onClick={onNew}
            // Единственное залитое действие шапки (М1): C.accent / C.onAccent
            style={{ background: C.accent, color: C.onAccent }}
          >
            <Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          </IconButton>
        </PanelHeaderSlot>
      )}

      {/* Зона поиска 32 в теле панели: фокус сразу в поле, Esc — закрыть и очистить */}
      {searchOpen && (
        <div style={{
          display: 'flex', alignItems: 'center', gap: SP.xs, flexShrink: 0,
          height: SP.xxl, margin: `${SP.xs}px ${SP.sm}px`,
          padding: `0 ${SP.xs}px 0 ${SP.sm}px`,
          background: C.bgWhite, border: `1px solid ${C.border}`, borderRadius: R.md,
          boxShadow: SHADOW.focus,
        }}>
          <Search size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} color={C.textMuted} style={{ flexShrink: 0 }} />
          <input
            type="text"
            autoComplete="off"
            autoFocus
            value={query}
            onChange={e => onQueryChange(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Escape') { e.preventDefault(); closeSearch(); }
            }}
            placeholder="Роль, имя или адрес…"
            style={{
              flex: 1, minWidth: 0, border: 'none', outline: 'none', background: 'transparent',
              fontFamily: FONT.sans, fontSize: FS.sm, color: C.textHeading,
            }}
          />
          {/* «Глобальные / Все» — Chip из кита в ряду поиска, только в области
              «Глобальные» (в М1 не нарисован; бриф: фильтры остаются) */}
          {area === 'global' && (
            <>
              <Chip variant="toggle" selected={mode === 'global'} onClick={() => onModeChange('global')}>Глобальные</Chip>
              <Chip variant="toggle" selected={mode === 'all'} onClick={() => onModeChange('all')}>Все</Chip>
            </>
          )}
          {query !== '' && (
            <IconButton size="xs" title="Очистить поиск" ariaLabel="Очистить поиск"
              onClick={() => onQueryChange('')}>
              <X size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
            </IconButton>
          )}
        </div>
      )}

      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: `${SP.xs}px ${SP.sm}px ${SP.sm}px` }}>
        {/* Первая строка — «Обзор», выбрана, когда в центре хаб (М1) */}
        <LinkRow
          icon={area === 'global' ? <User size={16} strokeWidth={ICON_STROKE} /> : <Users size={16} strokeWidth={ICON_STROKE} />}
          title={area === 'global' ? 'Обзор' : 'Командный центр'}
          hint={area === 'global' ? 'Ассистент и разговоры' : 'Состав, память и активность'}
          onOpen={onOpenHome}
          ariaCurrent={homeActive}
        />
        {allCount === 0 ? (
          query.trim() !== '' ? (
            // Пустой поиск (М1): «Никого не нашли», пояснение и «Сбросить»
            <div style={{ padding: `${SP.lg}px ${SP.sm}px`, display: 'flex', flexDirection: 'column', gap: SP.xs, alignItems: 'flex-start' }}>
              <b style={{ fontFamily: FONT.serif, fontSize: FS.lg, fontWeight: 600, color: C.textHeading }}>
                Никого не нашли
              </b>
              <span style={{ fontFamily: FONT.sans, fontSize: FS.sm, color: C.textSecondary }}>
                Поиск идёт по имени и роли.
              </span>
              <button
                type="button"
                onClick={closeSearch}
                style={{
                  border: 'none', background: 'transparent', padding: 0, cursor: 'pointer',
                  fontFamily: FONT.sans, fontSize: FS.sm, fontWeight: 600, color: C.accent,
                }}
              >
                Сбросить
              </button>
            </div>
          ) : (
            <div style={{ padding: `${SP.lg}px ${SP.sm}px` }}>
              <small style={{ fontFamily: FONT.sans, fontSize: FS.sm, color: C.textSecondary }}>
                Никого не нашли.
              </small>
            </div>
          )
        ) : (
          groups.map(g => {
            const visible = g.personas.filter(() => budget-- > 0);
            if (visible.length === 0) return null;
            return (
              <div key={g.key} style={{ marginTop: SP.sm }}>
                {g.title && (
                  <div style={{
                    padding: `${SP.xs}px ${SP.sm}px`, fontFamily: FONT.sans, fontSize: FS.xs,
                    letterSpacing: '0.04em', textTransform: 'uppercase', color: C.textMuted,
                  }}>{g.title}</div>
                )}
                {visible.map(p => (
                  <PersonaRow
                    key={p.id}
                    persona={p}
                    number={numbers.get(p.id)}
                    current={p.id === selectedId}
                    onOpen={() => onOpenPersona(p)}
                    actions={{
                      rights: rowActions.rightsOf(p),
                      onAction: rowActions.onAction,
                      onRename: rowActions.onRename,
                      onRenameCancel: rowActions.onRenameCancel,
                      renaming: rowActions.renamingId === p.id,
                    }}
                  />
                ))}
              </div>
            );
          })
        )}
        {hiddenCount > 0 && (
          <ShowMoreRow hidden={hiddenCount} onShow={() => setRenderLimit(allCount)} />
        )}
      </div>

      {/* «Удалить…» — действующий диалог с обработкой дефолта-преемника */}
      {rowActions.deleteDialog}
    </aside>
  );
}
