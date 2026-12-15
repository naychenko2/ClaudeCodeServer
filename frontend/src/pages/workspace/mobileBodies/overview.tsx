// J (фича b2655510, возврат доступа, вариант 1): тело мобильной панели
// «Обзор проекта» — шов mobileBodies, пара ключ-тело 'overview'.
//
// Тело восстановлено из мастера один в один (ProjectOverviewMobile,
// screens-project.md «project»): «Ждёт вас» (чаты, ждущие ответа человека;
// задачи, где нужен человек; открытые дефекты), топ фич с прогрессом шагов,
// карточка ветки, вход в панели проекта. Отличия от мастера — два, оба по
// постановке шага J:
//  • слот intro (онбординг-карточки) НЕ восстанавливается: в «Чатах» они уже
//    первые блоки (шаг E, Q1=А) — двух мест онбординга быть не должно;
//  • данные подписаны САМИМ телом, а не страницей: панель рисуется только при
//    открытии шторки, поэтому запрос ожидающих чатов и подписки сторов живут
//    здесь и гасятся при закрытии — при маунте проекта запросов нет (у шага E
//    в мастер-виде они текли на каждый вход в проект).
//
// Выходы (тап по строке) — колбэки хозяина ctx.overviewNav: шторку закрывает
// хост (уходы ведут в чат/задачу/страницу фичи), смену панели внутри шторки
// делает openPanel. Пустые блоки не рисуются рамками: «Ждёт вас» при пустоте —
// короткая строка «Всё под контролем», фичи и ветка при пустоте скрыты.
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { C, FS, R, SP } from '../../../lib/design';
import { Button } from '../../../components/ui/Button';
import { PressableArea } from '../../../components/ui/PressableArea';
import { ProgressBar } from '../../../components/ui/ProgressBar';
import { plural } from '../../../lib/plural';
import { BUCKET_COLOR, BUCKET_WORD } from '../../../components/feature/FeatureCenter';
import { useTasks } from '../../../lib/tasks';
import { useFeaturesIndex } from '../../../lib/featuresIndex';
import { useGitState } from '../../../lib/git';
import { listProjectSessions } from '../../../lib/sessionsList';
import { isSubsystemEnabled } from '../../../lib/subsystems';
import { projectPanelKeysAllowed } from '../../../lib/projectCapabilities';
import { workspaceKeysFor, type PanelKey } from '../panelCatalog';
import type { Project, Session, Task } from '../../../types';
import type { FeatureIndexFeature } from '../../../types/featureIndex';

// Выходы из панели хозяина (шторку закрывает сам хост): тап по задаче/чату/
// фиче — переход, openPanel — смена панели в той же шторке, openAllPanels —
// режим каталога, openSection — секция проекта за шторкой («Все» у фич).
export interface OverviewNav {
  openTask: (t: Task) => void;
  openChat: (s: Session) => void;
  openFeature: (featureId: string) => void;
  openPanel: (key: string) => void;
  openAllPanels: () => void;
  openSection: (section: 'features') => void;
}

// Строка сводки (мастер, ProjectOverviewRow): точка-статус, название,
// подпись справа/снизу, бейдж ожидания.
function OverviewRow({ dot, title, subtitle, badge, onClick }: {
  dot?: string;
  title: string;
  subtitle?: string | null;
  badge?: string;
  onClick: () => void;
}) {
  return (
    <PressableArea onPress={onClick} style={{
      display: 'flex', alignItems: 'center', gap: SP.sm, minHeight: 56, padding: '8px 10px',
      borderRadius: R.lg, width: '100%',
    }}>
      {dot && <span style={{ width: 8, height: 8, borderRadius: '50%', background: dot, flexShrink: 0 }} />}
      <span style={{ display: 'flex', flexDirection: 'column', gap: 2, flex: 1, minWidth: 0 }}>
        <span style={{ fontSize: FS.md, color: C.textHeading, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textAlign: 'left' }}>{title}</span>
        {subtitle && <span style={{ fontSize: FS.xs, color: C.textMuted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textAlign: 'left' }}>{subtitle}</span>}
      </span>
      {badge && <span style={{ fontSize: FS.xs, fontWeight: 600, color: C.warning, flexShrink: 0 }}>{badge}</span>}
    </PressableArea>
  );
}

// Карточка-секция (мастер, ProjectOverviewCard): заголовок-капс + строки,
// кнопка «more» (цель 40 и по ширине — короткое «Все» само по себе уже 40).
function OverviewCard({ title, more, children }: {
  title: string;
  more?: { label: string; onClick: () => void };
  children: ReactNode;
}) {
  return (
    <div style={{
      background: C.bgCard, border: `1px solid ${C.borderLight}`, borderRadius: R.xl,
      padding: SP.sm, display: 'flex', flexDirection: 'column', gap: 2,
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm, padding: '2px 10px 6px' }}>
        <span style={{ fontSize: FS.xs, fontWeight: 700, letterSpacing: 0.5, textTransform: 'uppercase', color: C.textSecondary, flex: 1, textAlign: 'left' }}>{title}</span>
        {more && (
          <Button size="xs" variant="ghost" onClick={more.onClick} style={{ minWidth: 40 }}>{more.label}</Button>
        )}
      </div>
      {children}
    </div>
  );
}

export function ProjectOverviewBody({ project, nav }: { project: Project; nav?: OverviewNav }) {
  // «Ждёт вас» — чаты проекта со статусом 'waiting'. Предикат НЕ как у сегмента
  // «Ждут вас» в ChatList (там chatStatusOf==='waiting' || isUnread): здесь сырой
  // статус — без isUnread и без taskDone-исключения (мастер, :1520-1533)
  const [waitingChats, setWaitingChats] = useState<Session[]>([]);
  useEffect(() => {
    let cancelled = false;
    listProjectSessions(project.id).then(list => {
      if (!cancelled) setWaitingChats(list.filter(s => s.status === 'waiting').slice(0, 3));
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [project.id]);
  // «Ждёт вас»: задачи проекта со стопом исполнителя, явным ожиданием человека или
  // ожиданием устройства. Дефекты (kind='defect') сюда НЕ берём: их рисует
  // overviewDefects ниже, а бэк ставит ожидание любой задаче без фильтра по kind —
  // без отсева дефект задвоился бы в блоке и в заголовке (мастер, хвост 4bf29dbf)
  const allTasks = useTasks();
  const waitingTasks = useMemo(() => allTasks
    .filter(t => t.projectId === project.id
      && t.kind !== 'defect'
      && t.status !== 'done'
      && (t.awaitingHumanSince != null || t.executorStoppedAt != null || t.deviceWaitSince != null))
    .slice(0, 2), [allTasks, project.id]);
  // «Ждёт вас»: открытые дефекты проекта (kind='defect', не done) — тоже ждут разбора
  const defects = useMemo(() => allTasks
    .filter(t => t.projectId === project.id && t.kind === 'defect' && t.status !== 'done')
    .slice(0, 3), [allTasks, project.id]);
  // Топ фич: открытые (bucket ≠ closed), свежие по активности, топ-5
  const { features } = useFeaturesIndex(project.id);
  const recentFeatures = useMemo(() => features
    .filter(f => f.bucket !== 'closed')
    .sort((a, b) => (b.lastActivityAt ?? '').localeCompare(a.lastActivityAt ?? ''))
    .slice(0, 5), [features]);
  // Ветка и состояние: стор тот же, что у шапки 56 (хост грузит ветки один раз
  // на проект — WorkspacePage, branchesLoadedForRef); новых запросов здесь нет
  const git = useGitState(project.id);
  const branch = useMemo(
    () => (git.branches ?? []).find(b => b.current)?.name ?? null,
    [git.branches]);
  const changesCount = useMemo(() => {
    if (!git.status) return 0;
    return new Set([...git.status.staged, ...git.status.unstaged, ...git.status.untracked].map(f => f.path)).size;
  }, [git.status]);

  // Хост без колбэков (личный набор 'overview' не выдаёт — строка недостижима):
  // панель не рисуется, хуки выше отработали в одном порядке
  if (!nav) return null;

  // Н2 (хвост вердикта 1cf94d0d, фича b2655510): состав карточки «Панели
  // проекта» — каталог подсистем ∩ матрица возможностей проекта. Тот же
  // предикат, что у каталога шторки (mobilePanels.projectEntries:
  // workspaceKeysFor + allowedByMatrix): панель с выключенной возможностью
  // проекта не даёт строке в обзор
  const panelKeysAllowed = projectPanelKeysAllowed(project, workspaceKeysFor(isSubsystemEnabled));

  const waitingTotal = waitingChats.length + waitingTasks.length + defects.length;
  const featureProgress = (f: FeatureIndexFeature): { done: number; total: number } => {
    const rail = f.rail ?? [];
    const done = rail.filter(s => s.state === 'done').length;
    return { done, total: rail.length || 8 };
  };
  return (
    <div data-testid="project-overview-scroll" style={{ flex: 1, minHeight: 0, overflowY: 'auto', WebkitOverflowScrolling: 'touch', display: 'flex', flexDirection: 'column', gap: SP.sm, padding: `${SP.sm}px ${SP.md}px ${SP.xl}px` }}>
      {/* «Ждёт вас»: ожидающие чаты (тап — в чат), задачи с ожиданием и открытые
          дефекты (тап — в задачу); пусто — короткая строка без карточки-рамки */}
      {waitingTotal === 0 ? (
        <div data-testid="overview-all-clear" style={{ padding: '2px 10px', fontSize: FS.sm, color: C.textMuted }}>Всё под контролем</div>
      ) : (
        <OverviewCard title={`Ждёт вас · ${waitingTotal}`}>
          {waitingChats.map(s => (
            <OverviewRow
              key={s.id}
              dot={C.warning}
              title={s.name ?? 'Без названия'}
              subtitle={s.lastMessage ?? null}
              badge="ждёт ответа"
              onClick={() => nav.openChat(s)}
            />
          ))}
          {waitingTasks.map(t => (
            <OverviewRow
              key={t.id}
              dot={C.warning}
              title={t.title}
              subtitle={t.awaitingHumanReason ?? t.executorStopReason ?? t.deviceWaitReason ?? null}
              badge="ждёт вас"
              onClick={() => nav.openTask(t)}
            />
          ))}
          {defects.map(t => (
            <OverviewRow
              key={t.id}
              dot={C.dangerText}
              title={t.title}
              badge="дефект"
              onClick={() => nav.openTask(t)}
            />
          ))}
        </OverviewCard>
      )}
      {/* Фичи: последние открытые со стадией (словарь bucket — общий с сегментом
          «Фичи») и прогрессом шагов; тап — страница фичи; «Все» — секция «Фичи» */}
      {recentFeatures.length > 0 && (
        <OverviewCard title={`Фичи · ${recentFeatures.length}`} more={{ label: 'Все', onClick: () => nav.openSection('features') }}>
          {recentFeatures.map(f => {
            const { done, total } = featureProgress(f);
            return (
              <PressableArea key={f.featureId} onPress={() => nav.openFeature(f.featureId)} style={{
                display: 'flex', flexDirection: 'column', gap: 6, minHeight: 56, padding: '10px 12px',
                borderRadius: R.lg, width: '100%', alignItems: 'stretch',
              }}>
                <span style={{ display: 'flex', alignItems: 'center', gap: SP.sm, minWidth: 0 }}>
                  <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textAlign: 'left', fontSize: FS.md, color: C.textHeading, fontWeight: 600 }}>{f.title}</span>
                  <span style={{ fontSize: FS.xs, fontWeight: 600, color: BUCKET_COLOR[f.bucket], flexShrink: 0 }}>{BUCKET_WORD[f.bucket]}</span>
                </span>
                <ProgressBar value={total ? done / total : 0} style={{ height: 4 }} />
                <span style={{ fontSize: FS.xs, color: C.textMuted, textAlign: 'left' }}>{done} из {total} {plural(total, 'стадия', 'стадии', 'стадий')}</span>
              </PressableArea>
            );
          })}
        </OverviewCard>
      )}
      {/* Ветка и состояние: только если git-стор уже есть (новых запросов нет);
          тап — панель «Изменения» */}
      {branch != null && (
        <OverviewCard title="Ветка и состояние">
          <OverviewRow
            title={branch}
            subtitle={changesCount > 0 ? `${changesCount} ${plural(changesCount, 'файл', 'файла', 'файлов')} не закоммичено` : 'нет незакоммиченных изменений'}
            onClick={() => nav.openPanel('changes')}
          />
        </OverviewCard>
      )}
      {/* Панели проекта: строки — Изменения (N), Файлы, Документы, История решений.
          Из карточки пропадает и выключенная подсистема, и панель, запрещённая
          матрицей возможностей проекта (panelKeysAllowed — те же правила
          состава, что у каталога шторки: workspaceKeysFor + матрица) */}
      <OverviewCard title="Панели проекта" more={{ label: 'Все', onClick: nav.openAllPanels }}>
        {([
          { k: 'changes', label: 'Изменения', sub: changesCount > 0 ? `${changesCount} ${plural(changesCount, 'файл', 'файла', 'файлов')}` : null, dot: changesCount > 0 ? C.warning : undefined },
          { k: 'files', label: 'Файлы', sub: null, dot: undefined },
          { k: 'docs', label: 'Документы', sub: null, dot: undefined },
          { k: 'dossiers', label: 'История решений', sub: null, dot: undefined },
        ]).filter(({ k }) => panelKeysAllowed.includes(k as PanelKey)).map(({ k, label, sub, dot }) => (
          <OverviewRow key={k} dot={dot} title={label} subtitle={sub} onClick={() => nav.openPanel(k)} />
        ))}
      </OverviewCard>
    </div>
  );
}