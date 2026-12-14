// Панель «Архитектура» в рельсе проекта — навигатор по C4-модели: поиск и дерево
// «система → контейнеры → компоненты». Холст в 280–400px не живёт, поэтому сам редактор —
// документ в центре (ArchitectureDocument), панель его открывает и фокусирует элемент
// (focus через мост). Схема «панель + документ» — как у «Графа».
import { useEffect, useMemo, useState } from 'react';
import {
  DraftingCompass, RefreshCw, Search, Loader, Unlink, Sparkles, ChevronRight, ChevronLeft,
  FileText, Link2, Pencil, Plus, Power, X,
} from 'lucide-react';
import {
  C, FONT, FS, R, SP, Button, IconButton, IconField, EmptyState, WaitingIndicator, PanelHeaderSlot, useHasPanelHeader,
  TextField, TextArea, Field, MetaChip, api, useSubsystem,
  ICON_SIZE, ICON_STROKE,
} from 'aihome_shell/kit';
import { useArchitecture, loadArchitecture, generateArchitecture, startBlank, requestFocus, type ArchState, type ArchConflict } from './architectureStore';
import { agentBlockedHint, useAgentBuild, useAgentPref } from './ArchitectureBuild';
import { ArchitectureCreateDialog } from './ArchitectureCreateDialog';
import { parseOutline, buildOutlineTree, outlinePath, LEVEL_LABEL, type OutlineNode, type ArchElement, type ArchLevel } from './modelOutline';
// Мобильный экран «Архитектура» (П7): дерево C4 строками 56, Viaduct не открываем
import { SkeletonRows, ScreenErrorTile } from '../../pages/workspace/sheetScreenKit';

interface Props {
  projectId: string;
  archOpen: boolean;
  onEnsureOpen: () => void;
  onCollapse: () => void;
}

// Ключ свёрнутой группы внешних систем в наборе раскрытых веток
const EXTERNAL_GROUP = '__external__';
const OPEN_KEY_PREFIX = 'cc_arch_panel_open:';

// Раскрытые ветки дерева по проекту. Ничего не сохранено — по умолчанию раскрыты
// внутренние системы (видны контейнеры), компоненты и внешние системы свёрнуты
function useOpenBranches(projectId: string, defaults: string[]) {
  const [stored, setStored] = useState<Set<string> | null>(() => loadOpen(projectId));
  useEffect(() => { setStored(loadOpen(projectId)); }, [projectId]);
  const open = stored ?? new Set(defaults);
  const toggle = (id: string) => {
    const next = new Set(open);
    if (next.has(id)) next.delete(id); else next.add(id);
    try { localStorage.setItem(OPEN_KEY_PREFIX + projectId, JSON.stringify([...next])); } catch { /* квота */ }
    setStored(next);
  };
  return { open, toggle };
}

function loadOpen(projectId: string): Set<string> | null {
  try {
    const raw = localStorage.getItem(OPEN_KEY_PREFIX + projectId);
    const arr = raw ? JSON.parse(raw) : null;
    return Array.isArray(arr) ? new Set(arr.filter((x): x is string => typeof x === 'string')) : null;
  } catch {
    return null;
  }
}

export function ArchitecturePanel({ projectId, archOpen, onEnsureOpen, onCollapse }: Props) {
  const s = useArchitecture();
  const inHeader = useHasPanelHeader();
  const [query, setQuery] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [withAgent, setWithAgent] = useAgentPref(projectId);
  const agent = useAgentBuild(projectId, s.agent?.taskId ?? null);
  const agentHint = agentBlockedHint(agent.phase);
  const agentBusy = agentHint !== null;

  useEffect(() => { void loadArchitecture(projectId); }, [projectId]);

  const elements = useMemo(() => parseOutline(s.localValue ?? s.content), [s.localValue, s.content]);
  const tree = useMemo(() => buildOutlineTree(elements), [elements]);
  const internalRoots = tree.filter(n => !n.el.external);
  const externalRoots = tree.filter(n => n.el.external);
  const { open, toggle } = useOpenBranches(projectId, internalRoots.map(n => n.el.id));
  // Поиск — плоская выдача с путём предков: по дереву одноимённые «Controllers» не различить
  const q = query.trim().toLowerCase();
  const found = useMemo(() => {
    if (!q) return [];
    return elements
      .filter(e => [e.name, e.technology, e.description].some(v => (v ?? '').toLowerCase().includes(q)))
      .map(e => ({ el: e, path: outlinePath(elements, e.id) }));
  }, [elements, q]);
  const focus = (id: string) => { onEnsureOpen(); requestFocus(id); };

  const renderNode = (node: OutlineNode, depth: number): React.ReactNode => {
    const expanded = open.has(node.el.id);
    return (
      <div key={node.el.id}>
        <TreeRow depth={depth} name={node.el.name} technology={node.el.technology}
          title={node.el.description ?? node.el.name} childCount={node.children.length}
          expanded={expanded} onToggle={() => toggle(node.el.id)} onClick={() => focus(node.el.id)} />
        {expanded && node.children.map(c => renderNode(c, depth + 1))}
      </div>
    );
  };

  const refresh = (
    <IconButton size="xs" title="Обновить" onClick={() => void loadArchitecture(projectId, true)}>
      <RefreshCw size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
    </IconButton>
  );
  // Открытый холст — кнопка становится «Свернуть» без акцента: рядом уже горит кнопка рельсы.
  // ghostFilled, а не secondary: заливка secondary совпадает с подложкой панели, и кнопка
  // читалась как неактивная (смоук 26.09, решение Веры)
  const mainAction = archOpen
    ? <Button variant="ghostFilled" size="xs" onClick={onCollapse}>Свернуть холст</Button>
    : <Button variant="primary" size="xs" onClick={onEnsureOpen}>Открыть холст</Button>;

  const header = inHeader
    ? (<><PanelHeaderSlot>{refresh}</PanelHeaderSlot><PanelHeaderSlot pinned>{mainAction}</PanelHeaderSlot></>)
    : <div style={{ display: 'flex', gap: SP.xs, padding: `${SP.sm}px ${SP.md}px` }}>{refresh}{mainAction}</div>;

  if (s.projectId !== projectId || s.status === 'idle' || s.status === 'loading') {
    return (
      <>{header}<EmptyState compact
        icon={<Loader size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />}
        title="Загружаю архитектуру"
        subtitle="Читаю модель из проекта."
        action={<WaitingIndicator />}
      /></>
    );
  }

  if (s.status === 'error') {
    return (
      <>{header}<EmptyState compact
        icon={<Unlink size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />}
        title="Не удалось прочитать модель"
        subtitle={s.error ?? 'Повторите позже.'}
        action={<Button variant="secondary" size="sm" fullWidth onClick={() => void loadArchitecture(projectId, true)}>Повторить</Button>}
      /></>
    );
  }

  if (s.status === 'missing' && !s.blank) {
    return (
      <>{header}<EmptyState compact
        icon={<DraftingCompass size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />}
        title="Архитектура ещё не описана"
        subtitle="Соберу C4-модель из кода проекта или начну с пустого холста — выбор за вами."
        action={(
          <Button variant="primary" size="sm" fullWidth loading={s.generating}
            onClick={() => setCreateOpen(true)}
            leftIcon={<Sparkles size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}>Создать архитектуру</Button>
        )}
      />
      {createOpen && (
        <ArchitectureCreateDialog
          withAgent={withAgent} onWithAgentChange={setWithAgent} agentBusy={agentBusy} agentHint={agentHint}
          onClose={() => setCreateOpen(false)}
          onGenerate={() => { setCreateOpen(false); onEnsureOpen(); void generateArchitecture(projectId, withAgent && !agentBusy); }}
          onBlank={() => { setCreateOpen(false); onEnsureOpen(); startBlank(); }}
        />
      )}</>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', minHeight: 0, flex: 1 }}>
      {header}
      <div style={{ padding: `${SP.sm}px ${SP.md}px`, flexShrink: 0 }}>
        <IconField icon={<Search size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} color={C.textMuted} />}
          value={query} onChange={setQuery} placeholder="Найти элемент" height={32} fontSize={FS.sm} radius={R.lg} />
      </div>
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: `0 ${SP.md}px ${SP.md}px` }}>
        {(elements.length === 0 || (q && found.length === 0)) && (
          <div style={{ fontSize: FS.xs, color: C.textMuted, padding: `${SP.xs}px ${SP.sm}px` }}>
            {elements.length === 0 ? 'В модели пока нет элементов — откройте холст и добавьте их.' : 'Ничего не нашлось.'}
          </div>
        )}
        {q ? found.map(({ el, path }) => (
          <Row key={el.id} onClick={() => focus(el.id)} title={el.description ?? el.name}>
            <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
              <span style={nameStyle}>{el.name}</span>
              {path && <span style={{ ...nameStyle, fontWeight: 400, color: C.textMuted }}>{path}</span>}
            </span>
            {el.technology && <span style={techStyle}>{el.technology}</span>}
          </Row>
        )) : (<>
          {internalRoots.map(n => renderNode(n, 0))}
          {externalRoots.length > 0 && (
            <div style={{ marginTop: SP.sm }}>
              <TreeRow depth={0} name={`Внешние · ${externalRoots.length}`} muted
                childCount={externalRoots.length} expanded={open.has(EXTERNAL_GROUP)}
                onToggle={() => toggle(EXTERNAL_GROUP)} onClick={() => toggle(EXTERNAL_GROUP)} />
              {open.has(EXTERNAL_GROUP) && externalRoots.map(n => renderNode(n, 1))}
            </div>
          )}
        </>)}
      </div>
    </div>
  );
}

const nameStyle: React.CSSProperties = {
  fontSize: FS.xs, fontWeight: 600, color: C.textHeading, minWidth: 0,
  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
};
const techStyle: React.CSSProperties = { fontFamily: FONT.mono, fontSize: FS.xs, color: C.textMuted, flexShrink: 0 };

// Строка дерева: шеврон сворачивает ветку, клик по имени фокусирует элемент на холсте.
// У свёрнутой ветки справа число детей, у листа на месте шеврона — пустое место под выравнивание
function TreeRow({ depth, name, technology, title, childCount, expanded, muted, onToggle, onClick }: {
  depth: number; name: string; technology?: string; title?: string; childCount: number;
  expanded: boolean; muted?: boolean; onToggle: () => void; onClick: () => void;
}) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 2, paddingLeft: depth * SP.md }}>
      {childCount > 0 ? (
        <IconButton size="xs" title={expanded ? 'Свернуть' : 'Развернуть'} onClick={onToggle}>
          <ChevronRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE}
            style={{ transform: expanded ? 'rotate(90deg)' : 'none', transition: 'transform .15s' }} />
        </IconButton>
      ) : <span style={{ width: 24, flexShrink: 0 }} />}
      <Row onClick={onClick} title={title}>
        <span style={{ ...nameStyle, flex: 1, ...(muted ? { color: C.textMuted, textTransform: 'uppercase', letterSpacing: '0.4px' } : null) }}>{name}</span>
        {!expanded && childCount > 0 && !muted && <span style={techStyle}>{childCount}</span>}
        {technology && <span style={techStyle}>{technology}</span>}
      </Row>
    </div>
  );
}

function Row({ onClick, title, children }: { onClick: () => void; title?: string; children: React.ReactNode }) {
  const [hover, setHover] = useState(false);
  return (
    <button type="button" onClick={onClick} title={title}
      onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
      style={{
        display: 'flex', alignItems: 'center', gap: SP.xs, flex: 1, minWidth: 0, width: '100%', textAlign: 'left',
        padding: `${SP.xs}px ${SP.sm}px`, borderRadius: R.lg, border: 'none', cursor: 'pointer',
        background: hover ? C.bgInset : 'transparent', fontFamily: FONT.sans,
      }}>
      {children}
    </button>
  );
}

// === Чтение и запись сырой модели для мобильных карточек (М2-W2G) ===
// parseOutline — для дерева, в нём только навигационные поля. Карточке и правкам нужен
// весь узел элемента как есть: connections (направление «источник → цель» живёт в
// connections самого элемента — записью targetId) и documentations. Формат — persist-обёртка
// Viaduct { state: { model: FlatC4Model } }; читаем защитно: чего нет или что не того типа —
// просто пропускаем. Список уровней повторяет LEVELS из modelOutline (файл — сосед, не правим).
// Пустая строка поля и отсутствие поля неразличимы: strOf возвращает undefined на оба.

const ELEMENT_LISTS: { key: string; level: ArchLevel }[] = [
  { key: 'systems', level: 'system' },
  { key: 'containers', level: 'container' },
  { key: 'components', level: 'component' },
  { key: 'codeElements', level: 'code' },
];

type ModelNode = Record<string, unknown>;

function strOf(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v : undefined;
}

function parseModelNodes(content: string | null): Map<string, ModelNode> {
  const nodes = new Map<string, ModelNode>();
  if (!content) return nodes;
  let doc: unknown;
  try { doc = JSON.parse(content); } catch { return nodes; }
  const model = (doc as { state?: { model?: unknown } })?.state?.model;
  if (!model || typeof model !== 'object') return nodes;
  for (const { key } of ELEMENT_LISTS) {
    const list = (model as Record<string, unknown>)[key];
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue;
      const id = strOf((raw as ModelNode).id);
      if (id) nodes.set(id, raw as ModelNode);
    }
  }
  return nodes;
}

function connsOf(n: ModelNode): ModelNode[] {
  return Array.isArray(n.connections)
    ? n.connections.filter((c): c is ModelNode => !!c && typeof c === 'object')
    : [];
}

interface ElementDoc { id: string; title: string; markdown: string }

interface ElementDetail {
  node: ModelNode;
  docs: ElementDoc[];
  // Исходящие — connections САМОГО элемента (он источник); входящие собраны из всех
  // элементов, где targetId === id. Направление «источник → цель» не переворачивается
  outgoing: { targetId: string; targetName?: string; label?: string }[];
  incoming: { sourceId: string; sourceName?: string; label?: string }[];
}

// Карточка элемента: документы (массив documentations плюс устаревшее одиночное
// поле documentation — та же семантика, что у бэкового DocsOf) и связи в обе стороны
function readElementDetail(nodes: Map<string, ModelNode>, id: string, elements: ArchElement[]): ElementDetail | null {
  const node = nodes.get(id);
  if (!node) return null;
  const nameOf = (x: string) => elements.find(e => e.id === x)?.name ?? x;
  const docs: ElementDoc[] = [];
  if (Array.isArray(node.documentations)) {
    for (const d of node.documentations) {
      if (!d || typeof d !== 'object') continue;
      const o = d as ModelNode;
      docs.push({ id: strOf(o.id) ?? '', title: strOf(o.title) ?? '(без названия)', markdown: strOf(o.markdown) ?? '' });
    }
  }
  const legacy = node.documentation;
  if (legacy && typeof legacy === 'object'
    && !docs.some(d => d.id && d.id === strOf((legacy as ModelNode).id))) {
    const o = legacy as ModelNode;
    docs.push({ id: strOf(o.id) ?? '', title: strOf(o.title) ?? '(без названия)', markdown: strOf(o.markdown) ?? '' });
  }
  const outgoing = connsOf(node)
    .map(c => {
      const targetId = strOf(c.targetId) ?? '';
      return { targetId, label: strOf(c.label), targetName: targetId ? nameOf(targetId) : undefined };
    })
    .filter(c => c.targetId !== '');
  const incoming: ElementDetail['incoming'] = [];
  for (const [sid, n] of nodes) {
    if (sid === id) continue;
    for (const c of connsOf(n)) {
      if (strOf(c.targetId) === id) incoming.push({ sourceId: sid, sourceName: nameOf(sid), label: strOf(c.label) });
    }
  }
  return { node, docs, outgoing, incoming };
}

// Правка узла элемента и выдача всего файла (отступы 2 + завершающий перевод строки —
// как у pump стора, чтобы git diff модели оставался построчным). null — элемент уже
// не в модели или файл не разбирается: писать нечего
function writeElement(content: string, id: string, mutate: (node: ModelNode) => void): string | null {
  let doc: unknown;
  try { doc = JSON.parse(content); } catch { return null; }
  const model = (doc as { state?: { model?: Record<string, unknown> } })?.state?.model;
  if (!model || typeof model !== 'object') return null;
  for (const { key } of ELEMENT_LISTS) {
    const list = model[key];
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      if (raw && typeof raw === 'object' && (raw as ModelNode).id === id) {
        mutate(raw as ModelNode);
        return JSON.stringify(doc, null, 2) + '\n';
      }
    }
  }
  return null;
}

// === Защиты мобильной записи (М2-W2G · graphRace) ===
// Запись карточки — дискретный PUT от текущей версии модели (не дебаунс моста).
// Защиты модульные, чтобы переживали пересоздание компонента:
//  • право — режим просмотра стора (readOnly): запись есть no-op. Чтение не даёт запись;
//  • дубль — тот же проект + узел + версия + значение В ТЕКУЩЕЙ ЭПОХЕ: второе
//    нажатие не создаёт второго PUT (ключ записи = projectId:id узла:версия:
//    значение). Ключ не переживает эпоху: после пересоздания экрана (шторку
//    закрыли и открыли, проект сменился) повтор того же содержания — законная
//    новая запись, а не молчаливый блок «Сохранить»;
//  • поколение — каждое сохранение получает номер; ответ старше последнего отбрасывается:
//    поздний A не трогает B, смена проекта убивает ответ прежней записи.
// 409 — конфликт: ввод остаётся в форме, модель обновляется, «Сохранить снова» — вручную.
// Ошибки сети/сервера — с причиной; без автоповтора и без исключений наружу
let saveEpoch = 0;
let inflightKey: string | null = null;
// Эпоха, в которой выставлен ключ записи. Дубль считается только пока saveEpoch
// не ушёл вперёд от неё: эффект монтирования (пересоздание экрана) или новая
// запись его сдвигают, и повтор того же содержания — уже не дубль (М2-W2G,
// доработка, блокер 2: протухший ключ молча съедал нажатие «Сохранить»)
let inflightEpoch = -1;

type SavePhase = 'idle' | 'saving' | 'error' | 'conflict';

function useMobileArchSave(projectId: string) {
  const [phase, setPhase] = useState<SavePhase>('idle');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [conflictBy, setConflictBy] = useState<string | null>(null);

  // Смена проекта: ответы прежнего поколения мертвы, фаза сбрасывается
  useEffect(() => {
    saveEpoch++;
    setPhase('idle');
    setSaveError(null);
    setConflictBy(null);
  }, [projectId]);

  const save = async (nodeId: string, nextContent: string, s: ArchState): Promise<boolean> => {
    // Проверка права: просмотр — не пишем (чтение не даёт запись)
    if (s.readOnly) return false;
    const version = s.version;
    const key = `${projectId}:${nodeId}:${version ?? ''}:${nextContent}`;
    // дубль: тот же узел, версия и значение — и только в той же эпохе
    if (inflightKey === key && inflightEpoch === saveEpoch) return false;
    const epoch = ++saveEpoch;
    inflightKey = key;
    inflightEpoch = epoch;
    setPhase('saving');
    setSaveError(null);
    try {
      await api.projects.architectureSaveModel(projectId, nextContent, version);
      // Защита поколения: пока PUT летел, стартовало более позднее сохранение (или
      // сменился проект) — этот ответ чужой, состояние не трогаем
      if (epoch !== saveEpoch) return false;
      // Обновляем файл: версия и контент сверятся заново, карточка и дерево перечитаются
      await loadArchitecture(projectId, true);
      if (epoch !== saveEpoch) return false;
      setPhase('idle');
      return true;
    } catch (e) {
      if (epoch !== saveEpoch) return false;
      const err = e as Error & { status?: number; body?: { current?: ArchConflict; message?: string } };
      if (err.status === 409 && err.body?.current) {
        // Конфликт: ввод остаётся в форме (черновик не очищен), модель обновляем —
        // «Сохранить снова» уйдёт уже от новой версии. Автоповтора нет
        setPhase('conflict');
        setConflictBy(err.body.current.updatedBy ?? null);
        void loadArchitecture(projectId, true);
        return false;
      }
      setPhase('error');
      setSaveError(err.body?.message ?? err.message ?? 'Не удалось сохранить.');
      return false;
    } finally {
      if (epoch === saveEpoch) inflightKey = null;
    }
  };

  const reset = () => { setPhase('idle'); setSaveError(null); setConflictBy(null); };
  return { phase, saveError, conflictBy, save, reset };
}

// === Мобильный экран «Архитектура» (П7, screens-project.md `arch`; М2-W2G —
// карточка узла, документ, доступное редактирование полей и связей;
// proposal мобильной итерации 2:85) ===
// Viaduct на телефоне не открываем: холст только для просмотра и на десктопе, точная
// расстановка узлов — отдельный шаг (Q4). Стек экранов: дерево → карточка узла →
// документ / правка полей / правка связей. Правки доступны, когда запись разрешена
// (стор не в режиме просмотра); у читателя — причина «только просмотр». Запись —
// дискретный PUT со сверкой версии (защиты — useMobileArchSave)
type MobileArchScreen =
  | { kind: 'tree' }
  | { kind: 'card'; id: string }
  | { kind: 'doc'; id: string }
  | { kind: 'fields'; id: string }
  | { kind: 'links'; id: string };

export function ArchitectureMobileTree({ projectId }: { projectId: string }) {
  // Выключенная подсистема — НОЛЬ запросов: раздел не показываем (каталог панели
  // не даёт, но экран переживает и прямой вызов — честное состояние вместо ошибки 404)
  const enabled = useSubsystem('architecture');
  const s = useArchitecture();
  useEffect(() => { if (enabled) void loadArchitecture(projectId); }, [projectId, enabled]);

  const elements = useMemo(() => parseOutline(s.localValue ?? s.content), [s.localValue, s.content]);
  const tree = useMemo(() => buildOutlineTree(elements), [elements]);
  const internalRoots = tree.filter(n => !n.el.external);
  const externalRoots = tree.filter(n => n.el.external);
  const { open, toggle } = useOpenBranches(projectId, internalRoots.map(n => n.el.id));

  const [screen, setScreen] = useState<MobileArchScreen>({ kind: 'tree' });
  // Черновик полей: инициализруется входом в экран «Поля». При конфликте ввод НЕ
  // очищается — хранится в форме до явного решения человека
  const [fieldDraft, setFieldDraft] = useState<{ name: string; technology: string; description: string } | null>(null);
  // Черновик связей: копия connections элемента. Добавление и удаление меняют
  // только connections этого элемента — направление «источник → цель» не переворачивается
  const [linkDraft, setLinkDraft] = useState<ModelNode[] | null>(null);
  const save = useMobileArchSave(projectId);

  // Карточка и правки читают ФАЙЛ (s.content): версия и контент — пара; localValue
  // (несохранённые правки холста от моста) в мобильную запись не участвуют
  const modelNodes = useMemo(() => parseModelNodes(s.content), [s.content]);

  if (!enabled) {
    return (
      <EmptyState compact
        icon={<Power size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />}
        title="Раздел отключён"
        subtitle="Подсистема «Архитектура» выключена в настройках сервера."
      />
    );
  }
  if (s.projectId !== projectId || s.status === 'idle' || s.status === 'loading') {
    return <SkeletonRows count={6} height={56} />;
  }
  if (s.status === 'error') {
    return <ScreenErrorTile message={s.error ?? 'Модель архитектуры не загрузилась.'} onRetry={() => void loadArchitecture(projectId, true)} />;
  }
  if ((s.status === 'missing' && !s.blank) || elements.length === 0) {
    return (
      <EmptyState compact
        icon={<DraftingCompass size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />}
        title="Модели пока нет"
        subtitle="Схема проекта появится, когда в ней будет первая система."
      />
    );
  }

  const activeId = screen.kind === 'tree' ? null : screen.id;
  const detail = activeId ? readElementDetail(modelNodes, activeId, elements) : null;
  const activeEl = activeId ? elements.find(e => e.id === activeId) ?? null : null;
  const elName = (id: string) => elements.find(e => e.id === id)?.name ?? id;

  const openCard = (id: string) => { save.reset(); setScreen({ kind: 'card', id }); };
  // «Назад» закрывает один слой: из правок — в карточку, из карточки — в дерево
  const back = () => {
    save.reset();
    setScreen(screen.kind === 'doc' || screen.kind === 'fields' || screen.kind === 'links'
      ? { kind: 'card', id: screen.id }
      : { kind: 'tree' });
  };

  const startFieldEdit = () => {
    if (!activeId || !detail) return;
    setFieldDraft({
      name: strOf(detail.node.name) ?? '',
      technology: strOf(detail.node.technology) ?? '',
      description: strOf(detail.node.description) ?? '',
    });
    save.reset();
    setScreen({ kind: 'fields', id: activeId });
  };
  const startLinkEdit = () => {
    if (!activeId || !detail) return;
    setLinkDraft(connsOf(detail.node).map(c => ({ ...c })));
    save.reset();
    setScreen({ kind: 'links', id: activeId });
  };

  // Сохранение полей: round-trip без мутации — «save», который ничего не поменял,
  // не создаёт записи (файл и так тот же по смыслу)
  const saveFields = async () => {
    if (!activeId || !fieldDraft) return;
    const base = s.content ?? '';
    const unchanged = writeElement(base, activeId, () => {});
    const next = writeElement(base, activeId, node => {
      const name = fieldDraft.name.trim();
      if (name) node.name = name;
      const tech = fieldDraft.technology.trim();
      if (tech) node.technology = tech; else delete node.technology;
      const desc = fieldDraft.description.trim();
      if (desc) node.description = desc; else delete node.description;
    });
    if (next === null || (unchanged !== null && next === unchanged)) { setScreen({ kind: 'card', id: activeId }); return; }
    if (await save.save(activeId, next, s)) setScreen({ kind: 'card', id: activeId });
  };

  // Сохранение связей: в файл идут только connections элемента (он источник)
  const saveLinks = async () => {
    if (!activeId || !linkDraft) return;
    const base = s.content ?? '';
    const unchanged = writeElement(base, activeId, () => {});
    const next = writeElement(base, activeId, node => { node.connections = linkDraft; });
    if (next === null || (unchanged !== null && next === unchanged)) { setScreen({ kind: 'card', id: activeId }); return; }
    if (await save.save(activeId, next, s)) setScreen({ kind: 'card', id: activeId });
  };

  // Вложенные экраны: карточка узла, документ, поля, связи. Элемент исчез из модели
  // (например, удалили из другого окна) — честная плитка с путём назад, не пустая форма
  if (activeId && screen.kind !== 'tree') {
    if (!detail || !activeEl) {
      return (
        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
          <ArchMobileSubHeader title="Элемент" onBack={() => setScreen({ kind: 'tree' })} />
          <div style={{ padding: SP.md, fontSize: FS.sm, color: C.textMuted }}>
            Элемента уже нет в модели.
          </div>
        </div>
      );
    }
    if (screen.kind === 'card') {
      return (
        <ArchMobileCard
          el={activeEl}
          detail={detail}
          path={outlinePath(elements, activeId)}
          readOnly={s.readOnly}
          onBack={back}
          onOpenDoc={() => { save.reset(); setScreen({ kind: 'doc', id: activeId }); }}
          onOpenFields={startFieldEdit}
          onOpenLinks={startLinkEdit}
        />
      );
    }
    if (screen.kind === 'doc') {
      return <ArchMobileDoc detail={detail} name={activeEl.name} onBack={back} />;
    }
    if (screen.kind === 'fields' && fieldDraft) {
      return (
        <ArchMobileFields
          name={activeEl.name}
          draft={fieldDraft}
          onChange={setFieldDraft}
          phase={save.phase} saveError={save.saveError} conflictBy={save.conflictBy}
          onSave={() => void saveFields()}
          onBack={back}
        />
      );
    }
    if (screen.kind === 'links' && linkDraft) {
      const linked = new Set(linkDraft.map(c => strOf(c.targetId)));
      const candidates = elements.filter(e => e.id !== activeId && !linked.has(e.id));
      return (
        <ArchMobileLinks
          name={activeEl.name}
          detail={detail}
          draft={linkDraft}
          candidates={candidates}
          elName={elName}
          readOnly={s.readOnly}
          phase={save.phase} saveError={save.saveError} conflictBy={save.conflictBy}
          onSave={() => void saveLinks()}
          onRemove={targetId => setLinkDraft(d => (d ? d.filter(c => strOf(c.targetId) !== targetId) : d))}
          onAdd={targetId => setLinkDraft(d => (d ? [...d, { targetId }] : d))}
          onBack={back}
        />
      );
    }
  }

  const renderNode = (node: OutlineNode, depth: number): React.ReactNode => {
    const expanded = open.has(node.el.id);
    const hasKids = node.children.length > 0;
    return (
      <div key={node.el.id}>
        <div style={{
          minHeight: 56, display: 'flex', alignItems: 'center', gap: SP.xs,
          paddingLeft: SP.xs + depth * 14, paddingRight: SP.sm,
        }}>
          {hasKids ? (
            <IconButton isMobile size="md" tone="muted"
              ariaLabel={expanded ? `Свернуть ${node.el.name}` : `Развернуть ${node.el.name}`}
              onClick={() => toggle(node.el.id)}>
              <ChevronRight size={ICON_SIZE.sm} strokeWidth={ICON_STROKE}
                style={{ transform: expanded ? 'rotate(90deg)' : 'none', transition: 'transform .15s' }} />
            </IconButton>
          ) : <span style={{ width: 40, flexShrink: 0 }} />}
          {/* Тап по имени — карточка узла: документы, связи, правки (М2-W2G) */}
          <button type="button" data-testid={`arch-node-${node.el.id}`} onClick={() => openCard(node.el.id)}
            style={{
              flex: 1, minWidth: 0, minHeight: 56, display: 'flex', flexDirection: 'column', gap: 2,
              justifyContent: 'center', border: 'none', cursor: 'pointer', background: 'transparent',
              textAlign: 'left', fontFamily: FONT.sans, padding: 0,
            }}>
            <span style={{
              fontSize: FS.md, fontWeight: 600, color: C.textHeading, fontFamily: FONT.sans,
              overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            }}>
              {node.el.name}
            </span>
            {node.el.technology && (
              <span style={{
                fontFamily: FONT.mono, fontSize: FS.xs, color: C.textMuted,
                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
              }}>
                {node.el.technology}
              </span>
            )}
          </button>
          {!expanded && hasKids && (
            <span style={{ flexShrink: 0, fontSize: FS.xs, color: C.textMuted, fontFamily: FONT.mono }}>{node.children.length}</span>
          )}
        </div>
        {expanded && node.children.map(c => renderNode(c, depth + 1))}
      </div>
    );
  };

  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: `0 ${SP.xs}px ${SP.sm}px` }}>
        {internalRoots.map(n => renderNode(n, 0))}
        {externalRoots.length > 0 && (
          <div>
            <div style={{ minHeight: 56, display: 'flex', alignItems: 'center', gap: SP.xs, paddingLeft: SP.xs, paddingRight: SP.sm }}>
              <IconButton isMobile size="md" tone="muted"
                ariaLabel={open.has(EXTERNAL_GROUP) ? 'Свернуть внешние системы' : 'Развернуть внешние системы'}
                onClick={() => toggle(EXTERNAL_GROUP)}>
                <ChevronRight size={ICON_SIZE.sm} strokeWidth={ICON_STROKE}
                  style={{ transform: open.has(EXTERNAL_GROUP) ? 'rotate(90deg)' : 'none', transition: 'transform .15s' }} />
              </IconButton>
              <span style={{ flex: 1, minWidth: 0, fontSize: FS.md, fontWeight: 600, color: C.textMuted, fontFamily: FONT.sans }}>
                Внешние · {externalRoots.length}
              </span>
            </div>
            {open.has(EXTERNAL_GROUP) && externalRoots.map(n => renderNode(n, 1))}
          </div>
        )}
      </div>
      <div style={{ flexShrink: 0, padding: `${SP.sm}px ${SP.md}px ${SP.md}px` }}>
        <div style={{
          padding: `${SP.sm}px ${SP.md}px`, borderRadius: R.lg, background: C.bgInset,
          fontSize: FS.sm, color: C.textMuted, fontFamily: FONT.sans, lineHeight: 1.5,
        }}>
          Схема (холст) рисуется на компьютере. На телефоне — дерево, карточки узлов, документы
          и доступное редактирование полей и связей.
        </div>
      </div>
    </div>
  );
}

// Шапка вложенного мобильного экрана: «назад» на один слой и заголовок
function ArchMobileSubHeader({ title, onBack }: { title: string; onBack: () => void }) {
  return (
    <div style={{
      flexShrink: 0, display: 'flex', alignItems: 'center', gap: SP.xs,
      padding: `${SP.xs}px ${SP.sm}px`, borderBottom: `1px solid ${C.borderLight}`,
    }}>
      <IconButton isMobile size="md" tone="muted" ariaLabel="Назад" onClick={onBack}>
        <ChevronLeft size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
      </IconButton>
      <span style={{
        flex: 1, minWidth: 0, fontSize: FS.sm, fontWeight: 600, color: C.textHeading,
        fontFamily: FONT.sans, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      }}>
        {title}
      </span>
    </div>
  );
}

// Карточка узла: что это, где в дереве, с чем связано и что с ней можно сделать.
// Правки доступны, только когда запись разрешена; у читателя — причина, а не тишина
function ArchMobileCard({ el, detail, path, readOnly, onBack, onOpenDoc, onOpenFields, onOpenLinks }: {
  el: ArchElement;
  detail: ElementDetail;
  path: string;
  readOnly: boolean;
  onBack: () => void;
  onOpenDoc: () => void;
  onOpenFields: () => void;
  onOpenLinks: () => void;
}) {
  const total = detail.outgoing.length + detail.incoming.length;
  const rowStyle: React.CSSProperties = {
    width: '100%', minHeight: 52, display: 'flex', alignItems: 'center', gap: SP.sm,
    padding: `${SP.xs}px ${SP.sm}px`, borderRadius: R.lg, border: 'none', cursor: 'pointer',
    background: 'transparent', textAlign: 'left', fontFamily: FONT.sans,
  };
  const chevron = <ChevronRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} color={C.textMuted} />;
  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <ArchMobileSubHeader title={el.name} onBack={onBack} />
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: SP.md, display: 'flex', flexDirection: 'column', gap: SP.sm }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: SP.xs, flexWrap: 'wrap' }}>
          <MetaChip>{LEVEL_LABEL[el.level]}</MetaChip>
          {path && (
            <span style={{ fontSize: FS.xs, color: C.textMuted, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {path}
            </span>
          )}
        </div>
        <div style={{ fontSize: FS.lg, fontWeight: 700, color: C.textHeading, fontFamily: FONT.sans, wordBreak: 'break-all' }}>
          {el.name}
        </div>
        {el.technology && (
          <div><MetaChip style={{ fontFamily: FONT.mono }}>{el.technology}</MetaChip></div>
        )}
        {!!el.tags?.length && (
          <div style={{ display: 'flex', gap: SP.xs, flexWrap: 'wrap' }}>
            {el.tags!.map(t => <MetaChip key={t}>{t}</MetaChip>)}
          </div>
        )}
        {el.description && (
          <div style={{ fontSize: FS.sm, color: C.textSecondary, lineHeight: 1.5, wordBreak: 'break-word' }}>
            {el.description}
          </div>
        )}
        <button type="button" data-testid="arch-doc-open" onClick={onOpenDoc} style={rowStyle}>
          <FileText size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} color={C.textSecondary} />
          <span style={{ flex: 1, fontSize: FS.sm, color: C.textHeading }}>Документы · {detail.docs.length}</span>
          {chevron}
        </button>
        <button type="button" data-testid="arch-links-open" onClick={onOpenLinks} style={rowStyle}>
          <Link2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} color={C.textSecondary} />
          <span style={{ flex: 1, fontSize: FS.sm, color: C.textHeading }}>
            Связи · {total}{' '}
            <span style={{ color: C.textMuted, fontSize: FS.xs }}>(вх {detail.incoming.length} · исх {detail.outgoing.length})</span>
          </span>
          {chevron}
        </button>
        {readOnly ? (
          <div data-testid="arch-readonly-note" style={{ fontSize: FS.xs, color: C.textMuted, padding: `${SP.xs}px ${SP.sm}px`, lineHeight: 1.5 }}>
            Только просмотр — правки полей и связей недоступны.
          </div>
        ) : (
          <button type="button" data-testid="arch-fields-open" onClick={onOpenFields} style={rowStyle}>
            <Pencil size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} color={C.textSecondary} />
            <span style={{ flex: 1, fontSize: FS.sm, color: C.textHeading }}>Правка полей</span>
            {chevron}
          </button>
        )}
      </div>
    </div>
  );
}

// Документ элемента: заголовок и текст (чтение; правка документов — на компьютере)
function ArchMobileDoc({ detail, name, onBack }: { detail: ElementDetail; name: string; onBack: () => void }) {
  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <ArchMobileSubHeader title={`Документ · ${name}`} onBack={onBack} />
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: SP.md, display: 'flex', flexDirection: 'column', gap: SP.md }}>
        {detail.docs.length === 0 && (
          <div style={{ fontSize: FS.sm, color: C.textMuted }}>У элемента пока нет документов.</div>
        )}
        {detail.docs.map((d, i) => (
          <div key={d.id || i} data-testid="arch-doc" style={{
            border: `1px solid ${C.borderLight}`, borderRadius: R.lg,
            padding: SP.md, background: C.bgCard,
          }}>
            <div style={{ fontSize: FS.md, fontWeight: 600, color: C.textHeading, marginBottom: SP.xs }}>{d.title}</div>
            <div style={{ fontSize: FS.sm, color: C.textSecondary, lineHeight: 1.55, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
              {d.markdown}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

// Статус записи: конфликт (ввод сохранён), ошибка (причина и ручной повтор), «сохраняю».
// Автоповтора нет — «Сохранить снова» нажимает человек
function SaveBanner({ phase, saveError, conflictBy }: { phase: SavePhase; saveError: string | null; conflictBy: string | null }) {
  if (phase === 'conflict') {
    return (
      <div data-testid="arch-conflict" style={{
        padding: `${SP.sm}px ${SP.md}px`, borderRadius: R.lg,
        background: C.warningBg, color: C.warningText, fontSize: FS.sm, lineHeight: 1.5,
      }}>
        Модель изменил{conflictBy ? ` ${conflictBy}` : ' кто-то другой'}, пока вы правили.
        Ваш ввод сохранён в форме — «Сохранить снова» запишет его поверх новой версии.
      </div>
    );
  }
  if (phase === 'error') {
    return (
      <div data-testid="arch-save-error" style={{
        padding: `${SP.sm}px ${SP.md}px`, borderRadius: R.lg,
        background: C.dangerBg, color: C.dangerText, fontSize: FS.sm, lineHeight: 1.5,
      }}>
        {saveError ?? 'Не удалось сохранить.'} Повторите вручную — автоматически не отправим.
      </div>
    );
  }
  return null;
}

// Правка полей: имя, технология, описание. Сохранение — одна запись с версией
function ArchMobileFields({ name, draft, onChange, phase, saveError, conflictBy, onSave, onBack }: {
  name: string;
  draft: { name: string; technology: string; description: string };
  onChange: (d: { name: string; technology: string; description: string }) => void;
  phase: SavePhase; saveError: string | null; conflictBy: string | null;
  onSave: () => void;
  onBack: () => void;
}) {
  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <ArchMobileSubHeader title={`Поля · ${name}`} onBack={onBack} />
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: SP.md, display: 'flex', flexDirection: 'column', gap: SP.md }}>
        <Field label="Имя">
          <TextField value={draft.name} onChange={v => onChange({ ...draft, name: v })} ariaLabel="Имя" isMobile />
        </Field>
        <Field label="Технология">
          <TextField value={draft.technology} onChange={v => onChange({ ...draft, technology: v })}
            placeholder="Например, .NET 10" ariaLabel="Технология" isMobile mono />
        </Field>
        <Field label="Описание">
          <TextArea value={draft.description} onChange={v => onChange({ ...draft, description: v })}
            placeholder="Что это за элемент и что делает" ariaLabel="Описание" isMobile />
        </Field>
        <SaveBanner phase={phase} saveError={saveError} conflictBy={conflictBy} />
        <Button variant="primary" size="md" fullWidth dataTestId="arch-save"
          disabled={phase === 'saving'} loading={phase === 'saving'}
          onClick={onSave}>
          {phase === 'conflict' ? 'Сохранить снова' : 'Сохранить'}
        </Button>
      </div>
    </div>
  );
}

// Правка связей: исходящие — добавление и удаление (цель), входящие — просмотр.
// Добавление и удаление меняют только connections этого элемента: направление
// «источник → цель» не переворачивается никогда. У читателя (просмотр) контролы
// правки не предлагаются вовсе — чтение не даёт запись
function ArchMobileLinks({ name, detail, draft, candidates, elName, readOnly, phase, saveError, conflictBy, onSave, onRemove, onAdd, onBack }: {
  name: string;
  detail: ElementDetail;
  draft: ModelNode[];
  candidates: ArchElement[];
  elName: (id: string) => string;
  readOnly: boolean;
  phase: SavePhase; saveError: string | null; conflictBy: string | null;
  onSave: () => void;
  onRemove: (targetId: string) => void;
  onAdd: (targetId: string) => void;
  onBack: () => void;
}) {
  const sectionTitle: React.CSSProperties = {
    fontSize: FS.xs, textTransform: 'uppercase', letterSpacing: '0.6px',
    color: C.textMuted, fontWeight: 600,
  };
  const hint: React.CSSProperties = { fontSize: FS.xs, color: C.textMuted, padding: `${SP.xxs}px ${SP.sm}px` };
  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <ArchMobileSubHeader title={`Связи · ${name}`} onBack={onBack} />
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: SP.md, display: 'flex', flexDirection: 'column', gap: SP.xs }}>
        <div style={sectionTitle}>Исходящие · {draft.length}</div>
        {draft.length === 0 && <div style={hint}>Исходящих связей нет.</div>}
        {draft.map((c, i) => {
          const targetId = strOf(c.targetId) ?? '';
          const label = strOf(c.label);
          return (
            <div key={`${targetId}-${i}`} data-testid={`arch-link-row-${targetId}`} style={{
              display: 'flex', alignItems: 'center', gap: SP.xs, minHeight: 52,
              padding: `${SP.xs}px ${SP.sm}px`, borderRadius: R.lg,
              background: C.bgCard, border: `1px solid ${C.borderLight}`,
            }}>
              <span style={{ fontFamily: FONT.mono, color: C.textMuted, flexShrink: 0 }}>→</span>
              <span style={{
                flex: 1, minWidth: 0, fontFamily: FONT.mono, fontSize: FS.sm, fontWeight: 600,
                color: C.textHeading, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
              }}>
                {elName(targetId)}
              </span>
              {label && <span style={{ fontSize: FS.xs, color: C.textMuted, flexShrink: 0 }}>{label}</span>}
              {!readOnly && (
                <IconButton isMobile size="md" tone="muted"
                  ariaLabel={`Убрать связь с ${elName(targetId)}`}
                  onClick={() => onRemove(targetId)}>
                  <X size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                </IconButton>
              )}
            </div>
          );
        })}

        {!readOnly && (
          <>
            <div style={{ ...sectionTitle, marginTop: SP.sm }}>Добавить связь (→ цель)</div>
            {candidates.length === 0 && <div style={hint}>Все элементы модели уже связаны.</div>}
            <div style={{ maxHeight: 220, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 2 }}>
              {candidates.map(c => (
                <button key={c.id} type="button" data-testid={`arch-link-add-${c.id}`} onClick={() => onAdd(c.id)}
                  style={{
                    display: 'flex', alignItems: 'center', gap: SP.sm, minHeight: 48,
                    padding: `${SP.xs}px ${SP.sm}px`, borderRadius: R.lg, border: 'none',
                    cursor: 'pointer', background: 'transparent', textAlign: 'left', fontFamily: FONT.sans,
                  }}>
                  <Plus size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} color={C.textSecondary} style={{ flexShrink: 0 }} />
                  <span style={{
                    flex: 1, minWidth: 0, fontSize: FS.sm, color: C.textHeading,
                    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                  }}>
                    {c.name}
                  </span>
                  <span style={{ fontSize: FS.xs, color: C.textMuted, flexShrink: 0 }}>{LEVEL_LABEL[c.level]}</span>
                </button>
              ))}
            </div>
          </>
        )}

        <div style={{ ...sectionTitle, marginTop: SP.sm }}>Входящие · {detail.incoming.length}</div>
        {detail.incoming.length === 0 && <div style={hint}>Входящих связей нет.</div>}
        {detail.incoming.map((x, i) => (
          <div key={`${x.sourceId}-${i}`} style={{
            display: 'flex', alignItems: 'center', gap: SP.xs, minHeight: 48,
            padding: `${SP.xs}px ${SP.sm}px`,
          }}>
            <span style={{ fontFamily: FONT.mono, color: C.textMuted, flexShrink: 0 }}>←</span>
            <span style={{
              flex: 1, minWidth: 0, fontFamily: FONT.mono, fontSize: FS.sm,
              color: C.textSecondary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            }}>
              {x.sourceName ?? x.sourceId}
            </span>
            {x.label && <span style={{ fontSize: FS.xs, color: C.textMuted, flexShrink: 0 }}>{x.label}</span>}
          </div>
        ))}
        <div style={{ ...hint, lineHeight: 1.5 }}>
          Связи хранятся у источника: добавление и удаление меняют только связи этого
          элемента, направление «источник → цель» не переворачивается.
        </div>
        {readOnly ? (
          <div data-testid="arch-readonly-note" style={{ ...hint, lineHeight: 1.5 }}>
            Только просмотр — правка связей недоступна.
          </div>
        ) : (
          <>
            <SaveBanner phase={phase} saveError={saveError} conflictBy={conflictBy} />
            <div style={{ marginTop: SP.sm }}>
              <Button variant="primary" size="md" fullWidth dataTestId="arch-save"
                disabled={phase === 'saving'} loading={phase === 'saving'}
                onClick={onSave}>
                {phase === 'conflict' ? 'Сохранить снова' : 'Сохранить'}
              </Button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
