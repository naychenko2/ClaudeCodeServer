import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { ArrowDownAZ, ChevronRight, Clock, List, Orbit, Plus, Search, UserX } from 'lucide-react';
import type { Project, ProjectGroup, Session, AuthState } from '../types';
import { api } from '../lib/api';
import { useOnline } from '../hooks/useOnline';
import { OfflineError } from '../lib/offline';
import { C, R, FONT, FS, SP, CHAT_MAX_W } from '../lib/design';
import { MOBILE_MAX } from '../lib/breakpoints';
import { PanelZone } from './workspace/PanelZone';
import { projectsPanels } from './workspace/panelStackState';
import { PROJECTS_KEYS } from './workspace/panelCatalog';
import { Button, Chip, EmptyState, IslandScaffold, Notice } from '../components/ui';
import { PageCanvas } from '../components/ui/PageCanvas';
import { ICON_SIZE } from '../components/ui/icons';
import { MobileToolbarHeader, PillSwitch } from '../components/Toolbar';
import { IconButton } from '../components/ui';
import type { HubTabValue } from '../components/HubTabs';
import { HubHeader } from '../components/HubHeader';
import { ProjectCard } from '../features/projects/ProjectCard';
import { ProjectRow } from '../features/projects/ProjectRow';
import { ProjectSidebar } from '../features/projects/ProjectSidebar';
import type { ProjectView } from '../features/projects/ProjectSidebar';
import { AddProjectDialog } from '../features/projects/dialogs/AddProjectDialog';
import { EditDialog } from '../features/projects/dialogs/EditDialog';
import { DeleteDialog } from '../features/projects/dialogs/DeleteDialog';
import { MoveToGroupDialog } from '../features/projects/dialogs/MoveToGroupDialog';
import { GroupManagerDialog } from '../features/projects/dialogs/GroupManagerDialog';
import { onProjectIconBackfilled } from '../features/projects/useAllProjects';
import { onProjectAccessRevoked } from '../lib/signalr';
import { ACCESS_REVOKED_TITLE, accessRevokedOwnerLine } from '../features/projects/members/participantGate';
import { FLAGS, useFeature } from '../lib/featureFlags';
import { SphereHeader } from '../features/spheres/SphereHeader';
import { SphereTile } from '../features/spheres/SphereTile';
import { SphereDialog } from '../features/spheres/SphereDialog';
import { SphereDeleteDialog } from '../features/spheres/SphereDeleteDialog';
import { RemoveFromSphereDialog } from '../features/spheres/RemoveFromSphereDialog';
import { SpherePage } from '../features/spheres/SpherePage';

type ActiveDialog =
  | { type: 'add' }
  | { type: 'edit'; project: Project }
  | { type: 'delete'; project: Project }
  | { type: 'move'; project: Project }
  | { type: 'groups' }
  | { type: 'sphereNew' }
  | { type: 'sphereDelete'; group: ProjectGroup }
  | { type: 'unsphere'; project: Project; group: ProjectGroup }
  | null;

type SortMode = 'activity' | 'name';

interface Props {
  onOpen: (project: Project) => void;
  onLogout: () => void;
  auth?: AuthState | null;
  onHubTab: (t: HubTabValue) => void;
  // Доступ к открытому сейчас проекту отозван и человек приведён сюда (QA-1):
  // плашка объясняет, почему проекта в списке больше нет. Гасится App при любом переходе.
  accessNotice?: { projectId: string; ownerDisplayName?: string | null } | null;
}

const ACTIVE_STATUSES = new Set(['starting', 'working', 'active', 'waiting']);

// Двухпанельный лейаут включается на широких экранах (планшет/десктоп).
// Порог единый со всеми разделами (см. MOBILE_MAX): двухпанель с MOBILE_MAX+1,
// чтобы на раскладных экранах (Galaxy Fold в развёрнутом виде) сайдбар не пропадал.
// Экспортируется ради теста на класс дефекта «подписка matchMedia дереференсит
// аргумент события» (pages/__tests__/matchMediaNoArg.test.tsx) — в проде не используется.
export function useWide(bp = MOBILE_MAX + 1) {
  const [wide, setWide] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia(`(min-width: ${bp}px)`).matches : true);
  useEffect(() => {
    const mq = window.matchMedia(`(min-width: ${bp}px)`);
    // Читаем mq.matches, а не e.matches: обработчик может быть вызван без события
    // (поддельный matchMedia в тестах будит слушателей без аргумента). См. useIsMobile в breakpoints.ts.
    const h = () => setWide(mq.matches);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- подписка matchMedia: синхронизация при смене порога
    setWide(mq.matches);
    if (mq.addEventListener) mq.addEventListener('change', h); else mq.addListener(h);
    return () => { if (mq.removeEventListener) mq.removeEventListener('change', h); else mq.removeListener(h); };
  }, [bp]);
  return wide;
}

// Ширина элемента (для решения о числе колонок карточек)
function useMeasuredWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(entries => { for (const e of entries) setWidth(e.contentRect.width); });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width] as const;
}

export function ProjectListPage({ onOpen, onLogout, auth, onHubTab, accessNotice }: Props) {
  const online = useOnline();
  const spheresOn = useFeature(FLAGS.spheres);
  const wide = useWide();
  const [listRef, listW] = useMeasuredWidth<HTMLDivElement>();
  const twoCol = listW >= 760;   // две колонки, когда панель достаточно широкая
  const [projects, setProjects] = useState<Project[]>([]);
  const [groups, setGroups] = useState<ProjectGroup[]>([]);
  const [activeSessions, setActiveSessions] = useState<Set<string>>(new Set());
  // Когда владелец последний раз писал в чаты проекта (lastUserMessageAt). Ходы
  // автоматики и исполнителей сюда не попадают; проект без отметки — по своему updatedAt
  const [lastActivity, setLastActivity] = useState<Map<string, string>>(new Map());
  const [search, setSearch] = useState('');
  const [view, setView] = useState<ProjectView>('all');
  const [sortMode, setSortMode] = useState<SortMode>('activity');
  const [activeDialog, setActiveDialog] = useState<ActiveDialog>(null);
  const [loadState, setLoadState] = useState<'loading' | 'ok' | 'offline' | 'error'>('loading');
  const [retryKey, setRetryKey] = useState(0);
  // Флаг spheres: открытая страница сферы (id группы) вместо списка
  const [sphereId, setSphereId] = useState<string | null>(null);
  // Мобильные чипы сфер (каркас Г, screens-hub.md «projects»): null — «Все».
  // Выбранная сфера — карточка сферы над списком и только её проекты
  const [sphereChip, setSphereChip] = useState<string | null>(null);

  // Раздел живёт на рельсе панелей: ширина, сворачивание и раскладка — в состоянии
  // зон (прежние sidebarMode и общая на все разделы ширина больше не нужны)

  // Кнопка «Новый проект» в палитре проектов: переход сюда с флагом в sessionStorage —
  // открываем диалог создания сразу после монтирования
  useEffect(() => {
    if (sessionStorage.getItem('cc_pending_new_project')) {
      sessionStorage.removeItem('cc_pending_new_project');
      // eslint-disable-next-line react-hooks/set-state-in-effect -- одноразовое открытие диалога по флагу из sessionStorage
      setActiveDialog({ type: 'add' });
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- сброс состояния загрузки перед запросом
    setLoadState('loading');
    Promise.all([api.projects.list(), api.projectGroups.list().catch(() => [] as ProjectGroup[])])
      .then(async ([list, grps]) => {
        setProjects(list);
        setGroups(grps);
        setLoadState('ok');
        const results = await Promise.allSettled(list.map(p => api.sessions.list(p.id)));
        const ids = new Set<string>();
        const last = new Map<string, string>();
        results.forEach((r, i) => {
          if (r.status !== 'fulfilled') return;
          const sessions = r.value as Session[];
          if (sessions.some(s => ACTIVE_STATUSES.has(s.status))) ids.add(list[i].id);
          const at = sessions.reduce<string | null>((m, s) =>
            s.lastUserMessageAt && (!m || Date.parse(s.lastUserMessageAt) > Date.parse(m)) ? s.lastUserMessageAt : m, null);
          if (at) last.set(list[i].id, at);
        });
        setActiveSessions(ids);
        setLastActivity(last);
      })
      .catch(e => setLoadState(e instanceof OfflineError ? 'offline' : 'error'));
  }, [online, retryKey]);

  // Догоняющая генерация дорисовала иконку — подменяем проект в списке (карточка возьмёт
  // новый URL: он бустится именем файла иконки)
  useEffect(() => onProjectIconBackfilled(fresh =>
    setProjects(prev => prev.map(p => p.id === fresh.id ? fresh : p))), []);

  // Доступ к проекту отозван (QA-1): бэк его больше не отдаёт — убираем из списка без
  // сообщения (плашку об открытом проекте рисует App по пропу accessNotice; здесь —
  // только чтобы строка отозванного проекта не осталась кликом в 404). Чужой id — ничего.
  useEffect(() => onProjectAccessRevoked(({ projectId }) =>
    setProjects(prev => (prev.some(p => p.id === projectId) ? prev.filter(p => p.id !== projectId) : prev))), []);

  const filtered = projects.filter(p =>
    p.name.toLowerCase().includes(search.toLowerCase()) ||
    p.rootPath.toLowerCase().includes(search.toLowerCase())
  );

  const activityOf = (p: Project) => lastActivity.get(p.id) ?? p.updatedAt;

  const sortBlock = (arr: Project[]) => [...arr].sort((a, b) => {
    if (sortMode === 'name') return a.name.localeCompare(b.name, 'ru');
    // Только свежесть: проект, где владелец писал последним, — сверху
    return new Date(activityOf(b)).getTime() - new Date(activityOf(a)).getTime();
  });

  const orderedGroups = [...groups].sort((a, b) => a.order - b.order);
  const ungrouped = sortBlock(filtered.filter(p => !p.groupId || !groups.some(g => g.id === p.groupId)));
  const byGroup = orderedGroups.map(g => ({ group: g, items: sortBlock(filtered.filter(p => p.groupId === g.id)) }));

  // Сплошной индекс для ротации цвета плитки
  const colorIndex = new Map<string, number>();
  let ci = 0;
  ungrouped.forEach(p => colorIndex.set(p.id, ci++));
  byGroup.forEach(({ items }) => items.forEach(p => colorIndex.set(p.id, ci++)));

  const closeDialog = () => setActiveDialog(null);
  const upsertProject = (updated: Project) => setProjects(prev => prev.map(p => p.id === updated.id ? updated : p));
  // Участник покинул проект: row/card сами подтверждают и зовут api.projects.members.leave,
  // здесь — только убрать проект из списка (карта п.7)
  const leftProject = (p: Project) => setProjects(prev => prev.filter(x => x.id !== p.id));
  // Проект удалён через мобильную шторку действий: строка уходит из списка
  const removedProject = (p: Project) => setProjects(prev => prev.filter(x => x.id !== p.id));
  const idx = (p: Project) => colorIndex.get(p.id) ?? 0;
  // Сфера удалена: её проекты уходят в «Без сферы» (бэкенд сбросил groupId), вид возвращается к списку
  const removeSphere = (id: string) => {
    setGroups(prev => prev.filter(g => g.id !== id));
    setProjects(prev => prev.map(p => p.groupId === id ? { ...p, groupId: undefined } : p));
    if (view === id) setView('all');
    if (sphereId === id) setSphereId(null);
    if (sphereChip === id) setSphereChip(null);
    closeDialog();
  };
  const openSpherePage = spheresOn ? (id: string) => setSphereId(id) : undefined;
  const removeFromSphere = spheresOn
    ? (pr: Project) => {
        const group = groups.find(g => g.id === pr.groupId);
        if (group) setActiveDialog({ type: 'unsphere', project: pr, group });
      }
    : undefined;
  const sphereOpen = spheresOn ? groups.find(g => g.id === sphereId) : undefined;
  // Мобильный чип сферы: выбран — карточка сферы над списком и только её проекты
  const chipSphere = sphereChip ? groups.find(g => g.id === sphereChip) ?? null : null;
  const visibleGroups = chipSphere ? byGroup.filter(x => x.group.id === chipSphere.id) : byGroup;
  const openProjectById = (id: string) => { const pr = projects.find(x => x.id === id); if (pr) onOpen(pr); };
  const hasAny = filtered.length > 0 || (spheresOn && groups.length > 0);

  // Секции для десктопа в зависимости от выбранного пункта сайдбара
  type Section = { key: string; name: string; color?: string; items: Project[]; group?: ProjectGroup };
  const UNGROUPED_COLOR = C.textMuted;
  // Инициализатор не нужен: все ветки ниже (all/sleeping/группа) гарантированно присваивают
  let sections: Section[];
  const ungroupedName = spheresOn ? 'Без сферы' : 'Без группы';
  let title = 'Проекты';
  if (view === 'all') {
    sections = byGroup.map(({ group, items }) => ({ key: group.id, name: group.name, color: group.color, items, group }));
    // Сферы показываются и пустыми, а «Без сферы» стоит последней всегда, пока есть сферы
    if (ungrouped.length) sections.push({ key: '__ungrouped', name: ungroupedName, color: UNGROUPED_COLOR, items: ungrouped });
  } else if (view === 'sleeping') {
    title = ungroupedName;
    sections = [{ key: '__ungrouped', name: ungroupedName, color: UNGROUPED_COLOR, items: ungrouped }];
  } else {
    const g = byGroup.find(x => x.group.id === view);
    title = g?.group.name ?? 'Проекты';
    sections = g ? [{ key: g.group.id, name: g.group.name, color: g.group.color, items: g.items, group: g.group }] : [];
  }

  // ===== Общие диалоги =====
  const dialogs = (
    <>
      {activeDialog?.type === 'add' && (
        <AddProjectDialog
          groups={orderedGroups}
          defaultGroupId={view !== 'all' && view !== 'sleeping' ? view : undefined}
          // Новый проект открывается сразу — приглашение к знакомству (интервью
          // руководителя) покажет карточка в ленте
          onSuccess={p => {
            setProjects(prev => [...prev, p]);
            closeDialog();
            onOpen(p);
          }}
          onClose={closeDialog}
        />
      )}
      {activeDialog?.type === 'edit' && (
        <EditDialog
          project={activeDialog.project}
          groups={orderedGroups}
          onSuccess={updated => { upsertProject(updated); closeDialog(); }}
          onIconUpdated={upsertProject}
          onProjectUpdated={upsertProject}
          onClose={closeDialog}
        />
      )}
      {activeDialog?.type === 'delete' && (
        <DeleteDialog
          project={activeDialog.project}
          onSuccess={() => { setProjects(prev => prev.filter(p => p.id !== activeDialog.project.id)); closeDialog(); }}
          onClose={closeDialog}
        />
      )}
      {activeDialog?.type === 'move' && (
        <MoveToGroupDialog
          project={activeDialog.project}
          groups={orderedGroups}
          onSuccess={updated => { upsertProject(updated); closeDialog(); }}
          onClose={closeDialog}
        />
      )}
      {activeDialog?.type === 'groups' && (
        <GroupManagerDialog
          groups={orderedGroups}
          onChange={g => { setGroups(g); if (view !== 'all' && view !== 'sleeping' && !g.some(x => x.id === view)) setView('all'); }}
          onClose={closeDialog}
          onRequestCreate={() => setActiveDialog({ type: 'sphereNew' })}
          onRequestDelete={group => setActiveDialog({ type: 'sphereDelete', group })}
        />
      )}
      {activeDialog?.type === 'sphereNew' && (
        <SphereDialog
          existingCount={groups.length}
          onSaved={created => { setGroups(prev => [...prev, created]); closeDialog(); }}
          onClose={closeDialog}
        />
      )}
      {activeDialog?.type === 'sphereDelete' && (
        <SphereDeleteDialog
          sphere={activeDialog.group}
          onDeleted={removeSphere}
          onOpenPage={id => { closeDialog(); setSphereId(id); }}
          onClose={closeDialog}
        />
      )}
      {activeDialog?.type === 'unsphere' && (
        <RemoveFromSphereDialog
          project={activeDialog.project}
          sphere={activeDialog.group}
          onDone={updated => { upsertProject(updated); closeDialog(); }}
          onClose={closeDialog}
        />
      )}
    </>
  );

  const emptyBlock = (msg: string) => (
    <div style={{ textAlign: 'center', padding: '48px 0 0', color: C.textMuted, fontSize: 14 }}>{msg}</div>
  );
  // Пустое состояние проектов: заголовок + подсказка + hero-CTA (единый стиль с чатами/файлами/логином)
  const projectsEmptyHero = () => (
    <div style={{ textAlign: 'center', padding: '44px 0 0', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6 }}>
      <div style={{ fontFamily: FONT.serif, fontWeight: 700, fontSize: 21, color: C.textHeading }}>Пока нет проектов</div>
      <div style={{ fontSize: 14, color: C.textSecondary, lineHeight: 1.5, marginBottom: 8 }}>Добавьте первый проект, чтобы начать.</div>
      {online && (
        <Button variant="primary" size="md" glow onClick={() => setActiveDialog({ type: 'add' })}
          leftIcon={<Plus size={ICON_SIZE.sm} strokeWidth={2} />}>
          Добавить проект
        </Button>
      )}
    </div>
  );
  // Плашка об отзыве доступа приведённому сюда человеку (QA-1): текст тот же, что у
  // плашки в воркспейсе (participantGate), тон warning — событие неприятное.
  // Отступы задаёт ветка раскладки (у десктопа список отбит на 26px, у мобилы — 22px)
  const revokedBanner = accessNotice ? (
    <Notice tone="warning" icon={UserX} data-testid="access-revoked-banner" title={ACCESS_REVOKED_TITLE}>
      {accessRevokedOwnerLine(accessNotice.ownerDisplayName)}
    </Notice>
  ) : null;

  const retryBlock = (msg: string) => (
    <div style={{ textAlign: 'center', padding: '48px 0 0' }}>
      <div style={{ color: C.textMuted, fontSize: 14, marginBottom: 12 }}>{msg}</div>
      <button onClick={() => setRetryKey(k => k + 1)} style={{ fontSize: 13, color: C.accent, background: 'none', border: 'none', cursor: 'pointer', textDecoration: 'underline', fontFamily: 'inherit' }}>
        Повторить
      </button>
    </div>
  );

  // Панель рельсы «Группы» — прежний сайдбар разделов; заголовок рисует PanelShell
  const zonePanels = {
    projectGroups: (
      <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', background: C.bgWhite }}>
        <ProjectSidebar
          view={view}
          onSelect={v => { setView(v); setSphereId(null); }}
          total={filtered.length}
          groups={byGroup.map(({ group, items }) => ({ group, count: items.length }))}
          sleepingCount={ungrouped.length}
          onManageGroups={() => setActiveDialog({ type: 'groups' })}
          onCreateSphere={() => setActiveDialog({ type: 'sphereNew' })}
        />
      </div>
    ),
  };

  // ===== Десктоп/планшет: две панели =====
  if (wide) {
    return (
      <PageCanvas>
        <HubHeader value="projects" onTab={onHubTab} auth={auth!} onLogout={onLogout} />
        <div style={{ flex: 1, minHeight: 0 }}>
          <IslandScaffold
            left={<PanelZone side="left" panelStack={projectsPanels} allowedKeys={PROJECTS_KEYS} panels={zonePanels} />}
            right={<PanelZone side="right" panelStack={projectsPanels} allowedKeys={PROJECTS_KEYS} panels={zonePanels} />}
            centerBare
            // Список проектов держится середины окна независимо от того, какая
            // из зон панелей сейчас открыта
            centerContentWidth={CHAT_MAX_W}
            center={
          // Центр без острова, шириной как контент чата (CHAT_MAX_W по центру).
          // minHeight: 0 обязателен: у flex-элемента min-height по умолчанию auto, поэтому
          // колонка не сжимается ниже своего содержимого — при десятке проектов она росла
          // вместе со списком, тот раздувался до полной высоты контента, и прокрутка
          // не включалась совсем: хвост уезжал за нижний край экрана без доступа
          <main style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column', width: '100%', maxWidth: CHAT_MAX_W, margin: '0 auto' }}>
            {revokedBanner && <div style={{ flexShrink: 0, padding: '14px 26px 0' }}>{revokedBanner}</div>}
            {sphereOpen && (
              <SpherePage
                key={sphereOpen.id}
                sphere={sphereOpen}
                existingCount={groups.length}
                onBack={() => setSphereId(null)}
                onOpenProject={openProjectById}
                onChanged={g => setGroups(prev => prev.map(x => x.id === g.id ? g : x))}
                onDeleted={removeSphere}
              />
            )}
            {/* Шапка панели: заголовок + сортировка + Проект */}
            {!sphereOpen && <div style={{ flexShrink: 0, padding: '20px 26px 14px', display: 'flex', alignItems: 'center', gap: 12 }}>
              {/* Заголовок раздела — единый стиль с «Календарём» (serif 28 / 500) */}
              <div style={{ flex: 1, minWidth: 0, fontFamily: FONT.serif, fontSize: 28, fontWeight: 500, color: C.textHeading, letterSpacing: '-0.01em', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {title}
              </div>
              {/* Сортировка — pill-переключатель с иконками, как виды в «Календаре» */}
              <PillSwitch<SortMode>
                value={sortMode}
                onChange={setSortMode}
                options={[
                  { value: 'activity', label: 'По активности', icon: <Clock size={ICON_SIZE.xs} strokeWidth={2} style={{ flexShrink: 0 }} /> },
                  { value: 'name', label: 'По названию', icon: <ArrowDownAZ size={ICON_SIZE.xs} strokeWidth={2} style={{ flexShrink: 0 }} /> },
                ]}
              />
              {online && (
                <Button
                  variant="primary" size="md" glow
                  onClick={() => setActiveDialog({ type: 'add' })}
                  leftIcon={<Plus size={ICON_SIZE.sm} strokeWidth={2} />}
                >
                  Проект
                </Button>
              )}
            </div>}

            {/* Список секций */}
            {!sphereOpen && <div ref={listRef} style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '0 26px 18px' }}>
              {loadState === 'offline' && retryBlock('Сервер недоступен — нет сохранённых данных для офлайн-доступа')}
              {loadState === 'error' && retryBlock('Ошибка загрузки проектов')}
              {loadState === 'ok' && !hasAny && (search
                ? emptyBlock(`Ничего не найдено по запросу «${search}»`)
                : projectsEmptyHero())}

              {loadState === 'ok' && spheresOn && !search && groups.length === 0 && view === 'all' && (
                <EmptyState inline icon={<Orbit size={ICON_SIZE.lg} strokeWidth={2} />} title="Сфер пока нет"
                  subtitle="Сфера — область жизни или работы со своей командой персон и памятью, общей для её проектов."
                  action={online ? <Button variant="primary" size="md" onClick={() => setActiveDialog({ type: 'sphereNew' })}>Создать сферу</Button> : undefined} />
              )}
              {loadState === 'ok' && sections.filter(sec => !(spheresOn && search && sec.items.length === 0)).map(sec => (
                <div key={sec.key} style={{ marginBottom: 20 }}>
                  {spheresOn ? (
                    <SphereHeader sphere={sec.group ?? null} count={sec.items.length} onOpenPage={openSpherePage} />
                  ) : (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 9 }}>
                    <span style={{ width: 5, height: 18, borderRadius: 2, background: sec.color || UNGROUPED_COLOR, flexShrink: 0 }} />
                    <span style={{ fontSize: 14, fontWeight: 700, color: C.textPrimary }}>{sec.name}</span>
                    <span style={{ fontSize: 11.5, color: C.textMuted }}>{sec.items.length}</span>
                    <div style={{ flex: 1, height: 1, background: C.divider }} />
                  </div>
                  )}
                  <div style={twoCol
                    // minmax(0,1fr): длинный nowrap-путь в карточке не распирает колонки за экран
                    ? { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 10 }
                    : { display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {sec.items.map(p => (
                      <ProjectRow
                        key={p.id}
                        project={p}
                        index={idx(p)}
                        online={online}
                        hasActiveSession={activeSessions.has(p.id)}
                        activityAt={activityOf(p)}
                        onOpen={onOpen}
                        onMove={pr => setActiveDialog({ type: 'move', project: pr })}
                        onEdit={(pr, e) => { e.stopPropagation(); setActiveDialog({ type: 'edit', project: pr }); }}
                        onDelete={pr => setActiveDialog({ type: 'delete', project: pr })}
                        onRemoveFromSphere={removeFromSphere}
                        onLeft={leftProject}
                      />
                    ))}
                    {sec.items.length === 0 && (
                      <div style={{ fontSize: 12.5, color: C.textMuted, padding: '0 2px 2px' }}>
                        {spheresOn
                          ? 'В сфере пока нет проектов. Перенесите проект через его меню или создайте новый.'
                          : 'Пусто — переместите сюда проект через меню «⋯»'}
                      </div>
                    )}
                  </div>
                </div>
              ))}
            </div>}
          </main>
            }
          />
        </div>
        {dialogs}
      </PageCanvas>
    );
  }

  // ===== Мобильный: одна колонка (каркас Г, screens-hub.md «projects») =====
  // Контейнер-список: строки 72 в одной карточке, разделены тонкой чертой (как .list
  // в макете); сама строка прозрачна — фон и радиус здесь
  const listCard: CSSProperties = {
    background: C.bgWhite, border: `1px solid ${C.borderLight}`, borderRadius: R.xl, overflow: 'hidden',
  };
  // Подпись группы: капс с числом, без сворачивания (спека: «группы — подпись с числом»)
  const groupCaption = (name: string, count: number) => (
    <div style={{
      fontSize: FS.xxs, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.06em',
      color: C.textMuted, padding: `${SP.sm}px 2px ${SP.xs}px`,
    }}>
      {name} · {count}
    </div>
  );
  const renderList = (items: Project[]) => (
    <div style={listCard}>
      {items.map((p, i) => (
        <div key={p.id} style={i > 0 ? { borderTop: `1px solid ${C.borderLight}` } : undefined}>
          <ProjectCard project={p} index={idx(p)} online={online} hasActiveSession={activeSessions.has(p.id)}
            activityAt={activityOf(p)}
            onOpen={onOpen}
            onMove={pr => setActiveDialog({ type: 'move', project: pr })}
            onEdit={(pr, e) => { e.stopPropagation(); setActiveDialog({ type: 'edit', project: pr }); }}
            onDelete={pr => setActiveDialog({ type: 'delete', project: pr })}
            onRemoveFromSphere={removeFromSphere}
            onLeft={leftProject}
            onDeleted={removedProject} />
        </div>
      ))}
    </div>
  );
  // Загрузка: скелеты строк 72 с квадратной плиткой (спека: «загрузка — скелеты 72»)
  const loadingSkeleton = (
    <div style={listCard} aria-busy="true" aria-label="Загрузка проектов">
      {[0, 1, 2, 3, 4].map(i => (
        <div key={i} className="cc-skeleton" style={{
          display: 'flex', alignItems: 'center', gap: SP.md, minHeight: 72, padding: `0 ${SP.md}px`,
          ...(i > 0 ? { borderTop: `1px solid ${C.borderLight}` } : {}),
        }}>
          <span style={{ width: 44, height: 44, borderRadius: R.xl, background: C.bgSelected, flexShrink: 0 }} />
          <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: SP.xs }}>
            <span style={{ height: 12, width: '58%', borderRadius: R.sm, background: C.bgSelected }} />
            <span style={{ height: 10, width: '38%', borderRadius: R.sm, background: C.bgSelected }} />
          </span>
        </div>
      ))}
    </div>
  );

  if (sphereOpen) {
    return (
      <PageCanvas>
        <HubHeader value="projects" onTab={onHubTab} auth={auth!} onLogout={onLogout} />
        <div style={{ maxWidth: 640, width: '100%', margin: '0 auto', display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
          <SpherePage
            key={sphereOpen.id}
            sphere={sphereOpen}
            existingCount={groups.length}
            onBack={() => setSphereId(null)}
            onOpenProject={openProjectById}
            onChanged={g => setGroups(prev => prev.map(x => x.id === g.id ? g : x))}
            onDeleted={removeSphere}
          />
        </div>
        {dialogs}
      </PageCanvas>
    );
  }

  return (
    // Дудл-фон и на мобиле — под списком проектов
    <PageCanvas>
      <HubHeader value="projects" onTab={onHubTab} auth={auth!} onLogout={onLogout} />
      {/* Мобильный заголовок раздела (каркас Г, шапка 56 «раздел»): до таббара Ф3
          навигация хаба живёт в HubHeader, заголовок и главное действие — здесь */}
      {!wide && (
        <MobileToolbarHeader
          title="Проекты"
          actions={online ? (
            <IconButton
              isMobile size="lg" ariaLabel="Добавить проект" title="Добавить проект"
              onClick={() => setActiveDialog({ type: 'add' })}
            >
              <Plus size={ICON_SIZE.md} strokeWidth={2} />
            </IconButton>
          ) : undefined}
        />
      )}
      {/* Поле экрана — SP.lg (16), как на макете хаба */}
      <div style={{ maxWidth: 640, width: '100%', margin: '0 auto', display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, padding: `0 ${SP.lg}px` }}>
        {revokedBanner && <div style={{ flexShrink: 0, paddingTop: 12 }}>{revokedBanner}</div>}

        {/* Поиск + управление группами */}
        <div style={{ flexShrink: 0, paddingTop: 18, paddingBottom: 10, display: 'flex', alignItems: 'center', gap: 8 }}>
          <div style={{
            flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', background: C.bgWhite,
            border: `1px solid ${C.border}`, borderRadius: R.xl, padding: '0 13px', height: 44,
          }}>
            <span style={{ color: C.textMuted, marginRight: 8, display: 'flex', alignItems: 'center' }}>
              <Search size={ICON_SIZE.sm} strokeWidth={2} />
            </span>
            {/* М-4 (QA a5988083): тач-цель ≥ 40 px и доступное имя — ui_probe на 360/390
                мерил сам input (224×21, без имени): высота 40 внутри контрола 44 px */}
            <input
              type="search"
              autoComplete="off"
              placeholder="Поиск проектов…"
              aria-label="Поиск проектов"
              value={search}
              onChange={e => setSearch(e.target.value)}
              style={{ border: 'none', background: 'none', flex: 1, minWidth: 0, height: 40, fontSize: 14.5, color: C.textHeading, fontFamily: 'inherit', outline: 'none' }}
            />
          </div>
          {online && (
            <button
              onClick={() => setActiveDialog({ type: 'groups' })}
              title={spheresOn ? 'Управление сферами' : 'Управление группами'}
              style={{
                flexShrink: 0, width: 44, height: 44, display: 'flex', alignItems: 'center', justifyContent: 'center',
                background: C.bgWhite, color: C.textSecondary, border: `1px solid ${C.border}`, borderRadius: R.xl, cursor: 'pointer',
              }}
            >
              <List size={ICON_SIZE.md} strokeWidth={2} />
            </button>
          )}
          {/* На мобиле «Добавить проект» живёт в мобильной шапке (каркас Г); десктоп — здесь */}
          {online && wide && (
            <button
              onClick={() => setActiveDialog({ type: 'add' })}
              title="Добавить проект"
              style={{
                flexShrink: 0, width: 44, height: 44, display: 'flex', alignItems: 'center', justifyContent: 'center',
                background: C.accent, color: C.onAccent, border: 'none', borderRadius: R.xl, cursor: 'pointer',
              }}
            >
              <Plus size={ICON_SIZE.md} strokeWidth={2} />
            </button>
          )}
        </div>

        {/* Чипы сфер (каркас Г): «Все» + имя каждой сферы; выбранный чип — карточка
            сферы над списком и только её проекты. Сфер может быть больше, чем
            влезает в 360, — ряд прокручивается по горизонтали */}
        {spheresOn && groups.length > 0 && (
          <div style={{ flexShrink: 0, display: 'flex', gap: SP.xs, overflowX: 'auto', paddingBottom: SP.sm }}>
            <Chip isMobile keyboard selected={sphereChip === null} onClick={() => setSphereChip(null)}>Все</Chip>
            {orderedGroups.map(g => (
              <Chip key={g.id} isMobile keyboard selected={sphereChip === g.id} onClick={() => setSphereChip(g.id)}>
                {g.name}
              </Chip>
            ))}
          </div>
        )}

        {/* Прокручиваемая область (minHeight: 0 — по той же причине, что и на десктопе:
            без него скроллер растёт вместе с содержимым вместо прокрутки) */}
        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', paddingBottom: 14 }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: SP.md }}>
            {/* Карточка сферы при выбранном чипе: тап — страница сферы */}
            {chipSphere && (
              <button
                type="button"
                onClick={() => openSpherePage?.(chipSphere.id)}
                style={{
                  display: 'flex', flexDirection: 'column', gap: SP.xs, width: '100%', textAlign: 'left',
                  background: C.bgWhite, border: `1px solid ${C.borderLight}`, borderRadius: R.xl,
                  padding: `${SP.md}px ${SP.lg}px`, cursor: 'pointer', fontFamily: 'inherit',
                }}
              >
                <span style={{ display: 'flex', alignItems: 'center', gap: SP.sm, minWidth: 0 }}>
                  <SphereTile sphere={chipSphere} size={24} />
                  <span style={{ flex: 1, minWidth: 0, fontSize: FS.md, fontWeight: 600, color: C.textHeading, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    Сфера «{chipSphere.name}»
                  </span>
                  <ChevronRight size={ICON_SIZE.sm} strokeWidth={2} style={{ color: C.textMuted, flexShrink: 0 }} />
                </span>
                {chipSphere.charter && (
                  <span style={{ fontSize: FS.sm, color: C.textSecondary, lineHeight: 1.4 }}>{chipSphere.charter}</span>
                )}
              </button>
            )}

            {loadState === 'loading' && loadingSkeleton}

            {spheresOn && loadState === 'ok' && !search && groups.length === 0 && (
              <EmptyState inline icon={<Orbit size={ICON_SIZE.lg} strokeWidth={2} />} title="Сфер пока нет"
                subtitle="Сфера — область жизни или работы со своей командой персон и памятью, общей для её проектов."
                action={online ? <Button variant="primary" size="md" onClick={() => setActiveDialog({ type: 'sphereNew' })}>Создать сферу</Button> : undefined} />
            )}

            {loadState === 'ok' && visibleGroups.map(({ group, items }) => {
              if (items.length === 0 && search !== '') return null;
              return (
                <div key={group.id}>
                  {groupCaption(group.name, items.length)}
                  {items.length > 0 ? renderList(items) : (
                    <div style={{ fontSize: 12.5, color: C.textMuted, padding: '2px 2px' }}>
                      {spheresOn
                        ? 'В сфере пока нет проектов. Перенесите проект через его меню или создайте новый.'
                        : 'Пусто — переместите сюда проект через меню «⋮»'}
                    </div>
                  )}
                </div>
              );
            })}

            {/* «Без сферы»/«Без группы» стоит последней секцией */}
            {loadState === 'ok' && !chipSphere && ungrouped.length > 0 && (
              <div>
                {groupCaption(ungroupedName, ungrouped.length)}
                {renderList(ungrouped)}
              </div>
            )}
          </div>

          {loadState === 'offline' && retryBlock('Сервер недоступен — нет сохранённых данных для офлайн-доступа')}
          {loadState === 'error' && retryBlock('Ошибка загрузки проектов')}
          {loadState === 'ok' && !hasAny && search === '' && projectsEmptyHero()}
          {loadState === 'ok' && !hasAny && search !== '' && emptyBlock(`Ничего не найдено по запросу «${search}»`)}
        </div>
      </div>

      {dialogs}
    </PageCanvas>
  );
}

