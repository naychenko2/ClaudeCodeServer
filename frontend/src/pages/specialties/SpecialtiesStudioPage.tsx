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
// Границы: редакторы смежных подсистем (контракты, модели, SpecialtyEditView)
// НЕ переписываются; студия отвечает за витрину списка, визитку, админский
// аватар и точки входа. Старый раздел (#/specialties, SpecialtiesPage) живёт
// до отдельной задачи на замену маршрута.
//
// Раскладка по единому порогу (useIsMobile, MOBILE_MAX): выше — две панели
// (список-рейл + карточка); мобильная полоса — один экран: список, по тапу —
// визитка с кнопкой «Назад».
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Camera, ChevronLeft, CloudOff, LayoutGrid, Search } from 'lucide-react';
import type { SpecialtyCatalogEntry, SpecialtyPromptSectionsCatalog } from '../../types';
import { C, FONT, FS, R, SP } from '../../lib/design';
import { api } from '../../lib/api';
import { useIsMobile } from '../../lib/breakpoints';
import { useMe } from '../../lib/defaultPersona';
import { navPush } from '../../lib/nav';
import { bumpPersonas, usePersonas } from '../../lib/personas';
import {
  getPromptSectionsCatalog, loadPromptSectionsCatalog, roleColorKey, specialtyOf,
} from '../../lib/specialties';
import { Button, EmptyState, SkeletonRow, TextField } from '../../components/ui';
import { PillSwitch } from '../../components/ui/PillSwitch';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { AGENT_COLORS } from '../../components/AgentSelector';
import { RoleBindingsBlock } from '../../components/specialties/RoleBindingsBlock';
import { RolePeopleSlice } from '../../components/specialties/RolePeopleSlice';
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
  const [onlyCustom, setOnlyCustom] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);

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

  // Витрина: скрытые ключи, поиск по подписи, фильтр «свои».
  const visible = useMemo(() => {
    if (!entries) return null;
    const q = query.trim().toLowerCase();
    return entries.filter(e => {
      if (HIDDEN_KEYS.has(e.key)) return false;
      if (onlyCustom && !e.custom) return false;
      if (q && !e.label.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [entries, query, onlyCustom]);

  // Визитка ищется ПОЛНЫМ списком: поиск или фильтр «Свои» могут скрыть выбранную
  // строку, но открытая карточка от этого не закрывается.
  const selected = entries?.find(e => e.key === selectedKey) ?? null;
  const baseLabel = selected?.base ? baseLabelOf(entries, selected.base) : null;

  // Успешное действие аватара: обновляем запись каталога — лицо в списке и
  // визитке перерисуются по новому ?v=<file> (после сброса — avatar=null).
  const handleAvatarChanged = useCallback((key: string, avatar: SpecialtyAvatarStateDto | null) => {
    setEntries(prev => prev && prev.map(e =>
      e.key === key ? { ...e, avatar: avatar ?? undefined } : e));
  }, []);

  const railStyle: React.CSSProperties = {
    flex: isMobile ? '1 1 auto' : '0 0 300px',
    minWidth: 0,
    display: 'flex',
    flexDirection: 'column',
    borderRight: isMobile ? 'none' : `1px solid ${C.borderLight}`,
    background: C.bgPanel,
    minHeight: 0,
  };
  const rowStyle = (active: boolean): React.CSSProperties => ({
    display: 'flex', alignItems: 'center', gap: SP.md,
    padding: `${SP.sm}px ${SP.md}px`,
    margin: `0 ${SP.xs}px`,
    borderRadius: R.md,
    border: 'none', cursor: 'pointer', textAlign: 'left',
    background: active ? C.accentMuted : 'transparent',
    color: C.textPrimary,
    fontFamily: FONT.sans,
  });

  return (
    /* Корень на холсте с орнаментом (волна 3, шаг C): без заливки — дудл-фон
       виден сквозь визитку. Список остаётся островом до шагов F–G. */
    <div style={{
      flex: 1, minHeight: 0, display: 'flex',
      background: 'transparent', fontFamily: FONT.sans, color: C.textPrimary,
    }}>
      {/* ── Рейл: поиск, фильтр, список ── */}
      {(!isMobile || !selectedKey) && (
        <aside style={railStyle} aria-label="Каталог специальностей">
          <div style={{
            padding: `${SP.md}px ${SP.md}px ${SP.sm}px`,
            display: 'flex', flexDirection: 'column', gap: SP.sm,
            borderBottom: `1px solid ${C.borderLight}`,
          }}>
            <TextField
              value={query}
              onChange={setQuery}
              placeholder="Найти специальность"
              ariaLabel="Найти специальность"
            />
            <div style={{ display: 'flex', gap: SP.xs }}>
              {([
                { value: false, label: 'Все' },
                { value: true, label: 'Свои' },
              ] as const).map(f => (
                <button
                  key={f.label}
                  type="button"
                  data-testid={`studio-filter-${f.value ? 'custom' : 'all'}`}
                  aria-pressed={onlyCustom === f.value}
                  onClick={() => setOnlyCustom(f.value)}
                  style={{
                    padding: `${SP.xs}px ${SP.md}px`,
                    borderRadius: R.max,
                    border: onlyCustom === f.value ? `1.5px solid ${C.accent}` : `1px solid ${C.border}`,
                    background: onlyCustom === f.value ? C.accentLight : 'transparent',
                    color: onlyCustom === f.value ? C.accent : C.textSecondary,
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
                onClick={() => {
                  if (onCreateSpecialty) onCreateSpecialty();
                  else navPush({ screen: 'specialties', specialtyCreate: true });
                }}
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
                  style={rowStyle(e.key === selectedKey)}
                >
                  <SpecialtyAvatarFace catalog={e} roleKey={e.key} avatar={e.avatar} size={36} />
                  <span style={{ minWidth: 0, flex: 1 }}>
                    <b style={{ display: 'block', fontSize: FS.md, fontWeight: 600 }}>
                      {e.label}
                    </b>
                    {e.custom && (
                      <small style={{ fontSize: FS.xs, color: C.textSecondary }}>
                        Своя{baseLabelOf(entries, e.base) ? ` · база «${baseLabelOf(entries, e.base)}»` : ''}
                      </small>
                    )}
                  </span>
                </button>
              ))
            )}
          </div>
        </aside>
      )}

      {/* ── Визитка ── */}
      {(!isMobile || selectedKey) && (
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
      )}

      {/* ── Редактор аватара (открывается только админу; серверная роль не
             проверяется здесь повторно — admin-ручки вернут 403, и редактор
             покажет текст ошибки) ── */}
      {editorOpen && selected && isAdmin && (
        <SpecialtyAvatarStudio
          catalog={selected}
          roleKey={selected.key}
          label={selected.label}
          avatar={selected.avatar ?? null}
          onChanged={handleAvatarChanged}
          onClose={() => setEditorOpen(false)}
        />
      )}
    </div>
  );
}

// Подпись базы своей записи по ключу: подпись базы из каталога, если она там
// есть; иначе — ключ как есть (база могла отделиться от каталога).
function baseLabelOf(entries: StudioEntry[] | null, base?: string | null): string | null {
  if (!base) return null;
  return entries?.find(b => b.key === base)?.label ?? base;
}

const factLabel: React.CSSProperties = {
  fontSize: FS.xs, fontWeight: 600, textTransform: 'uppercase',
  letterSpacing: '0.06em', color: C.textMuted, marginBottom: SP.xxs,
  fontFamily: FONT.sans,
};