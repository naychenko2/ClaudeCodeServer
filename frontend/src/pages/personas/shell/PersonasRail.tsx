// Каталог персон студии, ДВЕ ветки:
// • PersonasRailPanel (шаг F, М1 docs/mockups/personas-rail) — тело панели
//   `personasList` на рельсе PanelZone (десктоп): шапка в слотах PanelShell
//   (SectionChip областей, поиск 24, «+» primary 24), зона поиска 32 в теле,
//   строки ui/ListRow, «Показать ещё» после 8 строк, действия строки
//   (дублировать/переименовать/удалить — api.personas + DeletePersonaDialog);
// • PersonasRail (ниже) — прежний левый остров: мобильная ветка, её забирает
//   шаг H (выдвижной рельс, М2). До H не тронута.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Plus, Search, User, Users, X } from 'lucide-react';
import type { CreatePersonaDto, Persona, Project } from '../../../types';
import { C, FONT, FS, R, SHADOW, SP } from '../../../lib/design';
import { Button } from '../../../components/ui/Button';
import { Chip } from '../../../components/ui/Chip';
import { IconField } from '../../../components/ui/Field';
import { IconButton } from '../../../components/ui/IconButton';
import { PillSwitch } from '../../../components/ui/PillSwitch';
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
// при смене области, режима и поиска (механика SessionList.renderLimit)
const RAIL_PAGE = 8;

export function PersonasRail({ area, project, groups, query, onQueryChange, mode, onModeChange,
  selectedId, homeActive, onOpenHome, onOpenPersona, onNew, canCreate, numbers, isMobile }: {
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
  isMobile: boolean;
}) {
  const title = area === 'global' ? 'Мои персоны' : (project?.name ?? 'Команда');
  const empty = groups.every(g => g.personas.length === 0);
  return (
    <aside style={{
      display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0,
      background: C.bgPanel,
    }} aria-label="Каталог персон">
      <div style={{
        display: 'flex', flexDirection: 'column', gap: SP.sm,
        padding: SP.md, borderBottom: `1px solid ${C.borderLight}`,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm }}>
          <strong style={{
            fontFamily: FONT.sans, fontSize: FS.md, fontWeight: 600, color: C.textHeading,
            minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          }}>{title}</strong>
          {canCreate && (
            <Button variant="ghost" size="xs" onClick={onNew} title="Новая персона"
              leftIcon={<Plus size={13} strokeWidth={ICON_STROKE} />} style={{ marginLeft: 'auto' }}>
              Создать
            </Button>
          )}
        </div>
        <IconField
          icon={<Search size={15} strokeWidth={ICON_STROKE} />}
          value={query}
          onChange={onQueryChange}
          placeholder="Роль, имя или адрес…"
          height={38}
          radius={R.lg}
          fontSize={FS.base}
          isMobile={isMobile}
        />
        {area === 'global' && (
          <PillSwitch<GlobalListMode>
            value={mode}
            options={[{ value: 'global', label: 'Глобальные' }, { value: 'all', label: 'Все' }]}
            onChange={onModeChange}
            fill
            isMobile={isMobile}
          />
        )}
      </div>

      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: SP.sm }}>
        <LinkRow
          icon={area === 'global' ? <User size={16} strokeWidth={ICON_STROKE} /> : <Users size={16} strokeWidth={ICON_STROKE} />}
          title={area === 'global' ? 'Обзор' : 'Командный центр'}
          hint={area === 'global' ? 'Ассистент и разговоры' : 'Состав, память и активность'}
          onOpen={onOpenHome}
          ariaCurrent={homeActive}
        />
        {empty ? (
          <div style={{ padding: `${SP.lg}px ${SP.sm}px`, display: 'flex', flexDirection: 'column', gap: SP.sm }}>
            <small style={{ fontFamily: FONT.sans, fontSize: FS.sm, color: C.textSecondary }}>
              Никого не нашли.
            </small>
            {query.trim() !== '' && (
              <Button variant="ghost" size="xs" onClick={() => onQueryChange('')}>Очистить поиск</Button>
            )}
          </div>
        ) : groups.map(g => (
          <div key={g.key} style={{ marginTop: SP.sm }}>
            {g.title && (
              <div style={{
                padding: `${SP.xs}px ${SP.sm}px`, fontFamily: FONT.sans, fontSize: FS.xs,
                letterSpacing: '0.04em', textTransform: 'uppercase', color: C.textMuted,
              }}>{g.title}</div>
            )}
            {g.personas.map(p => (
              <PersonaRow
                key={p.id}
                persona={p}
                number={numbers.get(p.id)}
                current={p.id === selectedId}
                isMobile={isMobile}
                onOpen={() => onOpenPersona(p)}
              />
            ))}
          </div>
        ))}
      </div>
    </aside>
  );
}

// ——— Десктоп: тело панели `personasList` (шаг F, М1) ———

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
  // Идёт инлайн-правка имени этой строки (М1: F2 / «Переименовать»)
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Persona | null>(null);
  // «Дублировать»/«Удалить» — одна операция на id (busy), повтор игнорируется
  const busyRef = useRef<Set<string>>(new Set());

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

  // Права строк — та же матрица canPersona, что у кнопок студии (И1):
  // контекст — проект персоны (studioProject), роль — его myRole
  const rightsOf = useCallback((p: Persona): PersonaRowRights => {
    const role = personaRole(p, projects);
    const ctx = studioProject(p, projects)
      ?? (p.projectId && project && p.projectId === project.id ? project : null);
    return {
      edit: canPersona(role, 'editCard', ctx),
      duplicate: canPersona(role, 'createPersona', ctx),
      remove: canPersona(role, 'delete', ctx),
      create: canCreate,
    };
  }, [projects, project, canCreate]);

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
      {/* Шапка панели (М1): чип областей — в левом слоте за названием,
          поиск — первая нейтральная иконка, «+» — единственное закреплённое
          действие (виден всегда) */}
      <PanelHeaderSlot side="left">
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
          title={searchOpen ? 'Закрыть поиск' : 'Поиск по персонаам'}
          ariaLabel={searchOpen ? 'Закрыть поиск' : 'Поиск по персонаам'}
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
                      rights: rightsOf(p),
                      onAction,
                      onRename,
                      onRenameCancel: pr => { setRenamingId(cur => (cur === pr.id ? null : cur)); },
                      renaming: renamingId === p.id,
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
      {deleteTarget && (
        <DeletePersonaDialog
          persona={deleteTarget}
          onDeleted={() => { setDeleteTarget(null); bumpPersonas(); }}
          onCancel={() => { setDeleteTarget(null); }}
        />
      )}
    </aside>
  );
}
