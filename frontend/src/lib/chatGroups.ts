import type { ProjectSubject, ProjectTag, Session } from '../types';
import type { FeatureIndexFeature, FeatureRailKey, FeaturesIndex } from '../types/featureIndex';
import type { FeatureQueue } from '../types/featureRun';
import { sortTagsByRegistry } from './tagRegistry';
import { sortKeyOf, ALL_FEATURE_KINDS, DEFAULT_FEATURE_KINDS, type ChatGroupBy, type ChatSortOrder, type FeatureKind } from './chatFilters';
import { buildChatTreeRows, type ChatTreeRowData } from './chatTree';

export interface ChatGroup {
  title: string;
  items: Session[];
}

// Секция режима «Теги»: tag — имя тега из реестра/сирота, null — хвост «Без тегов».
// registryTag — запись реестра (для цвета точки и кнопок порядка ▲▼); у сирот и хвоста её нет.
export interface TagChatGroup extends ChatGroup {
  tag: string | null;
  registryTag?: ProjectTag;
}

const weekday = (d: Date) => d.toLocaleDateString('ru-RU', { weekday: 'short' });

// Заголовок группы для дня старше вчерашнего: «14 июля (пн)».
// День недели помогает сориентироваться быстрее числа; год — если он не текущий
function dayTitle(d: Date): string {
  const opts: Intl.DateTimeFormatOptions = d.getFullYear() === new Date().getFullYear()
    ? { day: 'numeric', month: 'long' }
    : { day: 'numeric', month: 'long', year: 'numeric' };
  return `${d.toLocaleDateString('ru-RU', opts)} (${weekday(d)})`;
}

const startOfDayTs = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

// Заголовок группы дня: «Сегодня» / «Вчера (пн)» / «14 июля (пн)». Общий для
// списков чатов и коммитов — даты в разделителях выглядят одинаково везде.
export function dayGroupTitle(d: Date): string {
  const today = startOfDayTs(new Date());
  const t = startOfDayTs(d);
  if (t >= today) return 'Сегодня';
  if (t >= today - 86_400_000) return `Вчера (${weekday(d)})`;
  return dayTitle(d);
}

// Группировка чатов для сайдбара: Закреплённые → Сегодня → Вчера → по дням.
// Дни идут отдельными группами (а не общим «Ранее») — по разделителю видно,
// какие чаты относятся к одной дате. Внутри группы — свежие сверху.
// Обратное направление ('oldest'/'created-oldest'): порядок секций и порядок внутри
// них обращается, а секция «Закреплённые» всё равно остаётся первой (макет
// chat-unified-view). Поле даты — из sortKeyOf: в режимах 'created-*' и порядок,
// и сами секции дней считаются по createdAt («Сегодня» = чат создан сегодня).
export function groupChats(chats: Session[], sortOrder: ChatSortOrder = 'newest'): ChatGroup[] {
  const { field, dir } = sortKeyOf(sortOrder);
  const ts = (c: Session) => new Date(c[field]).getTime();
  const byDate = [...chats].sort((a, b) => dir * (ts(a) - ts(b)));

  const pinned = byDate.filter(c => c.isPinned);
  const rest = byDate.filter(c => !c.isPinned);

  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const today = startOfDay(new Date());
  const day = 86_400_000;

  const todayItems: Session[] = [];
  const yesterdayItems: Session[] = [];
  // Дни старше вчерашнего — своей группой каждый; порядок вставки уже в направлении sortOrder
  const earlierDays = new Map<number, Session[]>();
  for (const c of rest) {
    const d = startOfDay(new Date(ts(c)));
    if (d >= today) todayItems.push(c);
    else if (d >= today - day) yesterdayItems.push(c);
    else {
      const bucket = earlierDays.get(d);
      if (bucket) bucket.push(c);
      else earlierDays.set(d, [c]);
    }
  }

  // Заголовки — общим dayGroupTitle (тот же текст, что у разделителей коммитов)
  const groups: ChatGroup[] = [];
  const earlier = [...earlierDays].map(([d, items]) => ({ title: dayGroupTitle(new Date(d)), items }));
  const todayGroup = { title: 'Сегодня', items: todayItems };
  const yesterdayGroup = { title: dayGroupTitle(new Date(today - day)), items: yesterdayItems };
  if (pinned.length) groups.push({ title: 'Закреплённые', items: pinned });
  if (dir === 1) {
    // Старые дни сверху → вчера → сегодня в самом низу
    groups.push(...earlier);
    if (yesterdayItems.length) groups.push(yesterdayGroup);
    if (todayItems.length) groups.push(todayGroup);
  } else {
    if (todayItems.length) groups.push(todayGroup);
    if (yesterdayItems.length) groups.push(yesterdayGroup);
    groups.push(...earlier);
  }
  return groups;
}

// Группировка чатов для режима «Теги»: секция на каждый тег реестра (в его порядке),
// затем секции тегов-сирот (тег есть у чата, записи в реестре нет — по алфавиту),
// в конце — хвост «Без тегов». Чат с НЕСКОЛЬКИМИ тегами дублируется в каждой своей
// секции — иначе из-под остальных его тегов он был бы не найти. Пустые секции
// (тег реестра без единого чата) не рисуются.
// Внутри секции — по дате из sortKeyOf (активность или создание) в направлении
// sortOrder; порядок секций от sortOrder не зависит — он реестровый (ручной, ▲▼).
export function groupByTags(chats: Session[], registry: ProjectTag[], sortOrder: ChatSortOrder = 'newest'): TagChatGroup[] {
  const { field, dir } = sortKeyOf(sortOrder);
  const sorted = [...chats].sort(
    (a, b) => dir * (new Date(a[field]).getTime() - new Date(b[field]).getTime())
  );

  // tag → чаты (ключ — имя как у чата; каноничный регистр берём из реестра при сборке)
  const byTag = new Map<string, Session[]>();
  const untagged: Session[] = [];
  for (const c of sorted) {
    const tags = c.tags ?? [];
    if (tags.length === 0) { untagged.push(c); continue; }
    for (const t of new Set(tags)) {
      const bucket = byTag.get(t);
      if (bucket) bucket.push(c); else byTag.set(t, [c]);
    }
  }

  const groups: TagChatGroup[] = [];
  const seen = new Set<string>(); // имена в нижнем регистре — реестровый дубль сироты
  // Реестровые секции — в порядке реестра (массив уже упорядочен бэком)
  for (const rt of registry) {
    // Имя у чата может отличаться регистром — ищем фактический ключ без учёта регистра
    const key = [...byTag.keys()].find(k => k.toLowerCase() === rt.name.toLowerCase());
    seen.add(rt.name.toLowerCase());
    if (!key) continue; // тег без чатов — секцию не рисуем
    groups.push({ title: rt.name, tag: rt.name, registryTag: rt, items: byTag.get(key)! });
  }
  // Сироты — после реестровых, по алфавиту
  const orphans = [...byTag.keys()]
    .filter(k => !seen.has(k.toLowerCase()))
    .sort((a, b) => a.localeCompare(b));
  for (const k of orphans) groups.push({ title: k, tag: k, items: byTag.get(k)! });
  // Хвост
  if (untagged.length) groups.push({ title: 'Без тегов', tag: null, items: untagged });
  return groups;
}

// Секция режима «Темы»: subject — тема реестра, null — хвост «Без темы»
export interface SubjectChatGroup extends ChatGroup {
  subject: ProjectSubject | null;
}

export const NO_SUBJECT_KEY = '__no_subject__';

// Группировка чатов для режима «Темы»: секции тем в порядке реестра
// (order), затем хвост «Без темы». В отличие от тегов чат ровно в одной секции; висячий
// subjectId (темы нет в реестре) — «Без темы»; тема без чатов секцией не рисуется.
// Секцию задаёт КОРЕНЬ ветки (rootOf): тема живёт у корня, а вложенный чат иначе забил бы
// хвост «Без темы» — классификатор вложенные не трогает. Для дерева, где на вход идут
// одни корни, rootOf — тождество.
// Внутри секции закреплённые — первыми, дальше по дате из sortKeyOf (как sortChatsFlat):
// отдельной секции «Закреплённые» нет, иначе раскладка перестала бы быть однозначной.
export function groupBySubjects(
  chats: Session[], registry: ProjectSubject[], sortOrder: ChatSortOrder = 'newest',
  rootOf: (s: Session) => Session = s => s,
): SubjectChatGroup[] {
  const ordered = [...registry].sort((a, b) => a.order - b.order);
  const known = new Set(ordered.map(s => s.id));
  const bySubject = new Map<string, Session[]>();
  const rest: Session[] = [];
  for (const c of sortChatsFlat(chats, sortOrder)) {
    const sid = rootOf(c).subjectId;
    if (!sid || !known.has(sid)) { rest.push(c); continue; }
    const bucket = bySubject.get(sid);
    if (bucket) bucket.push(c); else bySubject.set(sid, [c]);
  }
  const groups: SubjectChatGroup[] = [];
  for (const s of ordered) {
    const items = bySubject.get(s.id);
    if (items) groups.push({ title: s.name, subject: s, items });
  }
  if (rest.length) groups.push({ title: 'Без темы', subject: null, items: rest });
  return groups;
}

// Чипы тегов чата в порядке реестра (для карточки): реестровые по order, сироты в конец.
export function chatTagsSorted(chat: Session, registry: ProjectTag[]): string[] {
  return sortTagsByRegistry(chat.tags ?? [], registry);
}

// Плоский список без группировки (groupBy='none'): закреплённые всегда первыми,
// дальше — по дате из sortKeyOf в направлении sortOrder.
export function sortChatsFlat(chats: Session[], sortOrder: ChatSortOrder = 'newest'): Session[] {
  const { field, dir } = sortKeyOf(sortOrder);
  return [...chats].sort((a, b) => {
    const pin = Number(b.isPinned ?? false) - Number(a.isPinned ?? false);
    if (pin !== 0) return pin;
    return dir * (new Date(a[field]).getTime() - new Date(b[field]).getTime());
  });
}

// === Режим «По проектам» мобильного хаба ===
// Группа чатов одного проекта: key — projectId ('' — чаты вне проекта), title — имя
// проекта с wire (Session.projectName, вычисляет бэк). Группировка идёт по projectId,
// а не по имени: два разных проекта с одинаковым названием остаются разными группами.
export interface ProjectChatGroup {
  key: string;
  title: string;
  chats: Session[];
}

export const NO_PROJECT_GROUP_TITLE = 'Без проекта';

// Группы по проектам: проекты — по алфавиту (ru), «Без проекта» всегда последней.
// Внутри группы — sortChatsFlat (закреплённые первыми, затем по sortOrder), как в
// плоском списке. Пустых групп нет по построению: группы собираются из входа, а
// вход — уже видимое под фильтрами множество (пустой проект сюда не попадает).
export function groupChatsByProject(chats: Session[], sortOrder: ChatSortOrder = 'newest'): ProjectChatGroup[] {
  const byKey = new Map<string, Session[]>();
  for (const c of chats) {
    const key = c.projectId ?? '';
    const bucket = byKey.get(key);
    if (bucket) bucket.push(c); else byKey.set(key, [c]);
  }
  const groups: ProjectChatGroup[] = [];
  for (const [key, items] of byKey) {
    groups.push({
      key,
      title: key ? (items[0].projectName ?? NO_PROJECT_GROUP_TITLE) : NO_PROJECT_GROUP_TITLE,
      chats: sortChatsFlat(items, sortOrder),
    });
  }
  // Проекты — по названию, внепроектные — в самом конце.
  return groups.sort((a, b) => {
    if (a.key === '' || b.key === '') return a.key === b.key ? 0 : a.key === '' ? 1 : -1;
    return a.title.localeCompare(b.title, 'ru');
  });
}

// === Режим «Фичи» (фасет «Фичи») ===

// Секция режима «Фичи»: feature — строка фичи из индекса, null — хвост «Без фичи».
// sessions — чаты группы с ЭФФЕКТИВНЫМ parentSessionId: межгрупповые рёбра дерева
// обрезаны (ребро живёт только внутри группы), поэтому список готов к подаче в
// buildChatTreeRows: оно построит дерево группы, а чат через границу фичи всплывает
// в корень своей группы (контракт «Контракт индекса фич — утверждён (Александр, 18.10)», §3).
export interface FeatureChatGroup {
  feature: FeatureIndexFeature | null;
  title: string;
  sessions: Session[];
}

// Группировка чатов для режима «Фичи». Правило дерева (контракт §3, изменено 24.10 —
// решение Андрея, вариант 1):
//   1. Группа чата — ВСЕ featureId из index.chats[id]: мультифичевый чат показывается
//      в каждой своей группе один раз, с пометкой «общий с …» в строке.
//   2. У чата без фичи — группа родителя по parentSessionId, рекурсивно; корень без
//      фичи уходит в «Без фичи».
//   3. Ребро родитель→ребёнок сохраняется, только если родитель тоже в этой группе;
//      иначе ребёнок становится корнем в своей группе (всплывает — как у висячего родителя).
//   4. ParentOverrideId не обрабатывается отдельно: он уже в parentSessionId и
//      подчиняется п.3 — ручной родитель действует внутри фичи, через границу всплывает.
//   5. Висячий featureId (нет в features[]) группы не создаёт: у чата с ним своей
//      группы нет, и он идёт по п.2 — в группу родителя (рекурсивно); в «Без фичи»
//      уходит только если и цепочка родителей без фичи.
//
// Порядок групп = порядок features[] бэка (OrderRuns; фронт НЕ пересортировывает).
// Закрытые фичи (bucket=closed) уже в конце OrderRuns — это и есть «отдельная секция»;
// «Без фичи» — после них. Фича без чатов в срезе группы НЕ даёт — кроме К2 при
// явной опции keepKeyOnly: фича с непустым keySessionId даёт группу с ПУСТЫМ
// списком чатов (все чаты в архиве, в другом проекте или удалены) — SessionList
// рисует по ней заголовок фичи и строку-ссылку ключевого чата (featureMissingKeyChat
// → KeyChatLinkRow), иначе тупик: попасть в ключевой чат из списка нельзя.
// По умолчанию keepKeyOnly=false — контракт прежних потребителей: фича без чатов
// группы не даёт ни при каком keySessionId (хаб «По фичам» получает отфильтрованный
// список и рисует заголовок на каждую группу — пустые группы под фильтром плодили
// бы заголовки всех фич всех проектов).
//
// Функция чистая: Session не мутирует — в группы уходят КОПИИ с подменённым
// parentSessionId. sortOrder — для стабильного порядка копий внутри группы (единообразие
// с остальными группировщиками); порядок корней дерева строит сам buildChatTreeRows.
export function groupByFeatures(
  chats: Session[],
  index: FeaturesIndex,
  sortOrder: ChatSortOrder = 'newest',
  opts?: { excludeIds?: ReadonlySet<string>; keepKeyOnly?: boolean },
): FeatureChatGroup[] {
  const byId = new Map(chats.map(c => [c.id, c]));
  const known = new Set(index.features.map(f => f.featureId));

  // 1–2. Группы каждого чата: все известные featureId из chats[id]; если их нет —
  // группы родителя (рекурсивно), иначе пустой список (null → «Без фичи»). Висячие
  // featureId (нет в features[]) группы не дают. seen обрывает цикл parentSessionId.
  const groupsOf = new Map<string, string[]>();
  const resolve = (id: string, seen: Set<string>): string[] => {
    const cached = groupsOf.get(id);
    if (cached !== undefined) return cached;
    if (seen.has(id)) return [];
    seen.add(id);
    const links = index.chats[id];
    let g: string[] = links ? [...new Set(links.map(l => l.featureId).filter(fid => known.has(fid)))] : [];
    if (g.length === 0) {
      const parent = byId.get(id)?.parentSessionId ?? null;
      g = parent && parent !== id ? resolve(parent, seen) : [];
    }
    groupsOf.set(id, g);
    return g;
  };
  for (const c of chats) resolve(c.id, new Set());

  // 3. Эффективный parent для конкретной группы: ребро держим, только если родитель
  // тоже в этой группе (и есть во входе). Иначе null — чат становится корнем группы.
  const effectiveParent = (c: Session, group: string | null): string | null => {
    const pid = c.parentSessionId;
    if (!pid || pid === c.id) return null;
    if (!byId.has(pid)) return null;
    const pg = groupsOf.get(pid) ?? [];
    return group === null ? (pg.length === 0 ? pid : null) : (pg.includes(group) ? pid : null);
  };

  // 1, 5. Разбивка по группам (ключ — featureId, null = «Без фичи»): мультифичевый
  // чат попадает в каждую свою группу ровно один раз.
  // F2 (решение Андрея, 07.12): excludeIds (закреплённые, ушедшие в секцию
  // «Закреплённые») в группы не идут, но resolve и родители (byId, groupsOf выше)
  // считаются по ПОЛНОМУ входу — дети исключённого не теряют свою группу родителя.
  const byGroup = new Map<string | null, Session[]>();
  for (const c of chats) {
    if (opts?.excludeIds?.has(c.id)) continue;
    const gs = groupsOf.get(c.id) ?? [];
    if (gs.length === 0) {
      const bucket = byGroup.get(null);
      if (bucket) bucket.push(c); else byGroup.set(null, [c]);
    } else {
      for (const g of gs) {
        const bucket = byGroup.get(g);
        if (bucket) bucket.push(c); else byGroup.set(g, [c]);
      }
    }
  }

  // Порядок внутри группы — по дате из sortKeyOf (стабильный порядок копий).
  const { field, dir } = sortKeyOf(sortOrder);
  const sortInGroup = (items: Session[]): Session[] =>
    [...items].sort((a, b) => dir * (new Date(a[field]).getTime() - new Date(b[field]).getTime()));
  const withEffectiveParent = (items: Session[], group: string | null): Session[] =>
    sortInGroup(items).map(c => ({ ...c, parentSessionId: effectiveParent(c, group) }));

  const groups: FeatureChatGroup[] = [];
  // Фичи — строго в порядке features[] (OrderRuns); закрытые уже в конце.
  // К2 (только при opts.keepKeyOnly): фича с ключевым чатом, которой нет среди
  // чатов среза, даёт группу с пустым списком (порядок групп сохраняется, в
  // «Без фичи» не попадает). Без опции — фича без чатов группы не даёт: пустых
  // групп не плодим (потребитель с отфильтрованным входом, например хаб «По фичам»,
  // иначе рисовал бы заголовки всех фич под любым фильтром).
  for (const f of index.features) {
    const items = byGroup.get(f.featureId);
    if (!items) {
      if (f.keySessionId && opts?.keepKeyOnly) groups.push({ feature: f, title: f.title, sessions: [] });
      continue;
    }
    groups.push({ feature: f, title: f.title, sessions: withEffectiveParent(items, f.featureId) });
  }
  // «Без фичи» — хвост: чаты, у которых нет ни своей известной фичи, ни группы
  // родителя (в том числе с висячими featureId при пустой цепочке родителей).
  const rest = byGroup.get(null);
  if (rest && rest.length) {
    groups.push({ feature: null, title: 'Без фичи', sessions: withEffectiveParent(rest, null) });
  }
  return groups;
}

// F2 (решение Андрея, 07.12): закреплённые чаты режима «Фичи» — секция «Закреплённые»
// над всеми секциями фич. Закреплённые МИНУС ключевые чаты любой фичи индекса
// (закреплённый ключевой остаётся первым в группе своей фичи и в «Закреплённые»
// не попадает — п. 3 решения). Сортировка как sortChatsFlat (все закреплённые —
// фактически по дате из sortKeyOf). Фильтры чата к секции применяются вызывающим
// (SessionList рисует только matchesFilters). Чистая функция.
export function featurePinnedChats(
  chats: Session[], index: FeaturesIndex, sortOrder: ChatSortOrder = 'newest',
): Session[] {
  const keyIds = new Set(index.features.map(f => f.keySessionId).filter((id): id is string => !!id));
  return sortChatsFlat(chats.filter(c => c.isPinned && !keyIds.has(c.id)), sortOrder);
}

// === Заголовок группы фичи (макет features-overview.html, .fgh) ===

// Имя стадии конвейера по ключу — для статуса «{этап} · доработка/идёт».
// Порядок и названия — те же, что в FeatureRail (STAGE_NAME).
// Экспортируется: страница фичи (волна 3) строит тег «идёт · {этап}» по run.state
// и активной стадии — имя стадии берётся отсюда, не дублируется.
export const STAGE_NAME: Record<FeatureRailKey, string> = {
  cut: 'Разрез', design: 'Дизайн', plan: 'План', prod: 'Производство', review: 'Ревью',
  qa: 'Проверка', final: 'Финальное ревью', merge: 'Мерж',
};

// Визуальное состояние фичи для заголовка группы: глиф, кромка тревоги, статус.
// Бэк считает bucket/attention/rail/summary (контракт индекса фич); фронт только
// раскладывает их в глиф/кромку/статус — не пересчитывает. Чистая функция.
// Значения — подмножество глифа FeatureGlyph (wait/stopped/run/loop/closed/done):
// поэтому st.kind передаётся в FeatureGlyph БЕЗ каста, и tsc ловит рассинхрон.
// Смерженная фича → 'done' (галочка, макет glyph('done')), закрытая без мержа → 'closed'.
export type FeatureDisplayKind = 'wait' | 'stopped' | 'run' | 'loop' | 'closed' | 'done' | 'queue';

export interface FeatureDisplayState {
  // Глиф (FeatureGlyph): wait — ромб, stopped — квадрат, run/loop/closed/done.
  kind: FeatureDisplayKind;
  // Кромка тревоги 3px: 'wait' (ждёт вас, info) / 'stop' (упала, danger) / null.
  alarm: 'wait' | 'stop' | null;
  // Статус-подпись в заголовке.
  status: string;
}

// Длительность в человекочитаемом виде. Единственная реализация формата длительности
// фичи (Ш1a): страница (FeatureStatsBits) реэкспортирует её, а не держит свою копию.
// «45 мин» до часа, «1 ч 05 мин» после часа (минуты двумя цифрами — формат Майи),
// ровные часы — «2 ч». Дни от 48 ч (решение Майи, ревью 1f31950f): до 48 ч интервал
// считается часами («26 ч 43 мин»), от 48 ч — «N дн M ч», минуты отбрасываются,
// ровные сутки — «N дн». Один формат для страницы и индекса. Нижняя граница «1 мин»: «0 мин назад»
// не говорят (FeaturePage.test.ts:2108). Округление одно, до разделения: 59,6 → «1 ч»,
// а не «60 мин»; 119,5 → «2 ч», а не «1 ч 60 мин».
// Чистая функция — тестируется без React.
export function formatDuration(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes < 1) return '1 мин';
  const total = Math.round(minutes);
  if (total >= 48 * 60) {
    // Ветка дней (порог 48 ч): минуты отбрасываются, ровные сутки — без часов.
    const d = Math.floor(total / 1440);
    const rh = Math.floor((total % 1440) / 60);
    return rh ? `${d} дн ${rh} ч` : `${d} дн`;
  }
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h === 0) return `${total} мин`;
  return m ? `${h} ч ${String(m).padStart(2, '0')} мин` : `${h} ч`;
}

// Единая формулировка состояния merge_pending (макет feature-banner-1): «ждёт согласия на мерж».
// Используется в плашке фичи, шапке группы, карточке чата и теге страницы — одно место,
// чтобы не разъезжалась (ревью фронта 1, major 1).
export const MERGE_PENDING_STATUS = 'ждёт согласия на мерж';

// Единая формулировка состояния «финал устарел» (фича b8e4874c, шаг 3): принятый финал
// принят по другому списку требований эпика — мерж закрыт, пока финал не примут заново.
// Читают тег страницы (FeatureStatusTag.featurePageStatusTag) и тост мержа
// (FeaturePage.confirmMerge), чтобы слово не разъезжалось; короткая форма 360 —
// «устарел» (shortRunTagLabel).
export const FINAL_STALE_STATUS = 'финал устарел';

// Единая подпись закрытия фичи без мержа (Ш1d, замена дефекта dac211b4, решена с Майей):
// строка индекса (featureDisplayState) и фолбэк страницы (featureStatusTag) — одна строка;
// тег страницы (FeatureStatusTag.tsx:67) даёт побайтно ту же (тест FeatureStatusTag.test.ts).
// Короткая строка индекса («закрыта», «Без мержа») — не аргумент: две подписи разъезжались.
export const CLOSED_NO_MERGE_STATUS = 'закрыта без мержа';

// Словарь главных слов состояния (Ш9, docs/design/guidelines.md «Словарь состояний»):
// единственный владелец слова — тег страницы (FeatureStatusTag.tsx), строка чата
// (featureChatCardModel) и строка списка (featureDisplayState/FeatureGroupHeader) читают его,
// своего словаря в потребителе нет; case'ы featureRunStatusTag дают эти же константы,
// поэтому разойтись с ними молча не могут. Служебные подписи (имя ожидающего, «мерж», «{мин}»,
// дата/длительность, этап, позиция очереди) — не слова словаря: их потребитель добавляет
// к слову. MERGE_PENDING_STATUS/CLOSED_NO_MERGE_STATUS выше — часть того же словаря, не второй:
// их держим отдельными константами — их читают и старые вызовы (фолбэк тега, тесты).
export const RUN_WORDS = {
  notStarted: 'не начата',
  running: 'идёт',
  waiting: 'ждёт вас',
  stopped: 'стоит',
  paused: 'на паузе',
  draft: 'черновик',
  merging: 'мерж · идёт',
  merged: 'смержена',
  // «в работе» — единственное расхождение по поверхностям (не второй словарь, а правило
  // «слово звучит на экране один раз»): на странице при waiting «ждёт вас» говорит
  // плашка тревоги, поэтому её тег называет работу нейтрально. В чате плашки нет —
  // там слово говорит строка фичи (RUN_WORDS.waiting).
  work: 'в работе',
} as const;

// Единая формулировка подписи очереди (макет feature-queue-1.md, «Тег и глиф»):
// «в очереди · 2 из 3»; без queue (бэк ещё не отдал) — просто «в очереди», нулей не показываем.
// Позицию и длину считает бэк (FeatureQueuePolicy), фронт не пересчитывает. Зовут её тег
// статуса (FeatureStatusTag) и статус строки индекса (featureDisplayState) — один формат
// на все места (ревью RV-Q5C, major 1).
//
// R-Q5D-D (ревью RV-K-Q5D-B, миноры 2–4): подпись собирается из queueLabelParts —
// структура (жирное слово, суффикс, aria-суффикс) отдаётся ПОЛЯМИ: потребители (пилюля,
// плашка, рельса) берут части, а не разбирают строку по разделителю. Смена разделителя
// в хелпере не может молча убрать цифры из подписи и aria: тест «цифры в каждой части»
// (chatGroups.test.ts) краснеет на такую смену.
export interface QueueLabelParts {
  // Полная строка подписи: «в очереди · 2 из 3» | «в очереди» (строчная — для статусных
  // текстов: тег статуса, статус строки индекса).
  label: string;
  // Ведущее слово «В очереди» (с большой — рендерится <b> в пилюле и плашке, макет .ph).
  bold: string;
  // Суффикс « · 2 из 3» ровно как дал хелпер; без цифр — пустая строка.
  post: string;
  // aria-суффикс рельсы и точки: « · в очереди 2 из 3» (те же слова, в aria-порядке;
  // без цифр — « · в очереди», как делали FeatureRail/FeatureBanner до этого шага).
  ariaSuffix: string;
}

// Слово и разделитель — единственные константы формулировки (здесь же и единственное
// место её смены). Жирное слово выводится из строчного: один источник формулировки —
// раньше «В очереди» было зашито константой в pillModel/FeatureBanner (третий источник,
// RV-K-Q5D-B минор 3).
const QUEUE_WORD = 'в очереди';
const QUEUE_SEP = ' · ';

export function queueLabelParts(queue?: FeatureQueue | null): QueueLabelParts {
  const withNums = !!queue && queue.position > 0 && queue.length > 0;
  const nums = withNums ? `${queue.position} из ${queue.length}` : '';
  return {
    label: withNums ? `${QUEUE_WORD}${QUEUE_SEP}${nums}` : QUEUE_WORD,
    bold: QUEUE_WORD.charAt(0).toUpperCase() + QUEUE_WORD.slice(1),
    post: withNums ? `${QUEUE_SEP}${nums}` : '',
    ariaSuffix: withNums ? `${QUEUE_SEP}${QUEUE_WORD} ${nums}` : `${QUEUE_SEP}${QUEUE_WORD}`,
  };
}

// Строка подписи = label структуры (тот же формат, что до R-Q5D-D: поведение тегов
// и статусов не меняется).
export function queueLabel(queue?: FeatureQueue | null): string {
  return queueLabelParts(queue).label;
}

// === Словарь позиции очереди словами (Q5I-1; макет feature-queue-1.md, §«Состояния»:
// блок на странице фичи — «Фича в очереди: вторая из трёх.») ===
//
// Словарь стоит рядом с queueLabelParts: тот же домен (место в очереди), здесь же и
// его числовая половина. Словами позицию читают развёрнутый блок страницы фичи и
// подтверждение «Запустить вне очереди» (FeaturePageHeader.QueueBypassModal); плашка,
// пилюля и рельса остаются на цифрах (FONT.mono держит ширину при пересчёте) — этот
// словарь их не трогает: перевод их цифр на слова был бы отдельным решением.
//
// Порядок — женский род: фраза согласуется с «фичей» («вторая [фича] из трёх [фич]»).
// 1–10 — словами по макету. 11 и дальше — «{N}-я»: у порядковых 11–19 нет надёжной
// формы (она легко портится: «одинцатая»), а слово за 20 не читается быстрее цифр —
// «{N}-я» остаётся единственной предсказуемой формой для произвольного N. Закреплено
// тестом (chatGroups.test.ts), не «на глаз».
//
// Длина — числительное в родительном падеже (жен. род): «из трёх». 1–10 — словами по
// макету. 11 и дальше — цифрами: макет задал слова рамкой 1–10 (его строка «Длину
// очереди пишем словами» идёт сразу за перечнем «одной…десяти»), а вся остальная
// очередь длину уже показывает числом — «11» в блоке остаётся в одной системе с ними.
// Закреплено тестом.

const ORDINAL_WORDS = ['первая', 'вторая', 'третья', 'четвёртая', 'пятая', 'шестая', 'седьмая', 'восьмая', 'девятая', 'десятая'];
const COUNT_WORDS = ['одной', 'двух', 'трёх', 'четырёх', 'пяти', 'шести', 'семи', 'восьми', 'девяти', 'десяти'];
// Разделитель фразы — здесь же: у потребителей он не должен появляться своей строкой
// (урок R-Q5D-D: разделитель вне хелпера дублировался у потребителей — «магическое
// sep + 3 в FeatureBanner», chatGroups.test.ts:32).
const PHRASE_SEP = ' из ';

// Порядковое слово позиции: 1–10 — «первая»…«десятая», 11 и дальше — «{N}-я».
export function queueOrdinalWord(position: number): string {
  return ORDINAL_WORDS[position - 1] ?? `${position}-я`;
}

// Числительное длины очереди в родительном падеже: 1–10 — «одной»…«десяти»,
// 11 и дальше — цифрами.
export function queueCountWord(length: number): string {
  return COUNT_WORDS[length - 1] ?? `${length}`;
}

// Фраза позиции — структура (как queueLabelParts): потребитель берёт поля, а не
// разбирает строку.
export interface QueuePhraseParts {
  // Готовая фраза блока: «вторая из трёх».
  phrase: string;
  // Порядок словом: «вторая» — нужен и отдельно (подтверждение «Фича стоит в очереди
  // {порядковое}», макет §«Подтверждения»).
  ordinal: string;
  // Длина словом или цифрой: «трёх».
  count: string;
  // Разделитель « из » — часть хелпера, не строка потребителя.
  sep: string;
}

// Нет валидной очереди — null: блок «Фича в очереди» тогда не рисуется (тот же
// признак, что у queueLabelParts: position/length > 0).
export function queuePhraseParts(queue?: FeatureQueue | null): QueuePhraseParts | null {
  if (!queue || queue.position <= 0 || queue.length <= 0) return null;
  const ordinal = queueOrdinalWord(queue.position);
  const count = queueCountWord(queue.length);
  return { phrase: `${ordinal}${PHRASE_SEP}${count}`, ordinal, count, sep: PHRASE_SEP };
}

// enrich — необязательное «кто · сколько» (макет: «стоит · Денис · 25 мин»):
//   personaName — имя персоны (attention.personaId / now0.personaId, резолвит вызывающий);
//   now         — «сейчас» в мс (для стабильных тестов; не задано — Date.now()).
// Без enrich статус базовый («стоит», «ждёт вас») — поведение прежних вызовов не меняется.
export function featureDisplayState(
  f: FeatureIndexFeature,
  enrich?: { now?: number; personaName?: string | null },
): FeatureDisplayState {
  const who = enrich?.personaName ?? null;
  // «Сколько» — по attention.since (с какого момента стоит/ждёт); null — нет данных.
  const sinceMin = f.attention?.since
    ? Math.max(0, Math.round(((enrich?.now ?? Date.now()) - new Date(f.attention.since).getTime()) / 60000))
    : null;
  const dur = sinceMin != null ? formatDuration(sinceMin) : null;
  const join = (base: string, w: string | null, d: string | null): string =>
    `${base}${w ? ` · ${w}` : ''}${d ? ` · ${d}` : ''}`;

  // Закрыта: смержена (summary.mergedAt) или закрыта без мержа — одна подпись (Ш1d).
  if (f.bucket === 'closed') {
    const merged = f.summary?.mergedAt != null;
    return { kind: merged ? 'done' : 'closed', alarm: null, status: merged ? RUN_WORDS.merged : CLOSED_NO_MERGE_STATUS };
  }
  // Смержена, но ещё не закрыта (bucket=merged): ждёт закрытия — суффикс служебный, слово словаря.
  if (f.bucket === 'merged') return { kind: 'done', alarm: null, status: `${RUN_WORDS.merged}, ждёт закрытия` };
  // Очередь фич: пауза с причиной queue — тон паузы, тревоги нет. Позицию считает бэк;
  // queue не пришёл — подпись без цифр.
  if (f.holdReason === 'queue') {
    return { kind: 'queue', alarm: null, status: queueLabel(f.queue) };
  }
  // Источник правды — f.state (бэк Б1a/Б1b): главные слова — из RUN_WORDS (Ш9-доработка,
  // разрез 8400335c), совпадающих литералов нет: правка слова в словаре обязана доезжать
  // до списка. merge_pending → «ждёт согласия на мерж», merging → «мерж · идёт» (не «Мерж
  // идёт»), waiting → «ждёт вас», stopped → «стоит». not_started/idle/draft и ручная пауза —
  // свои слова словаря, а не провал в «идёт» (аудит §3.3: «на паузе» и «идёт» о них соврали
  // бы). Без state (старые данные/кеш) — запасной путь по attention (attention.kind), чтобы
  // существующие тесты не упали.
  if (f.state) {
    if (f.state === 'stopped') return { kind: 'stopped', alarm: 'stop', status: join(RUN_WORDS.stopped, who, dur) };
    if (f.state === 'merge_pending') return { kind: 'wait', alarm: 'wait', status: join(MERGE_PENDING_STATUS, null, dur) };
    if (f.state === 'waiting') return { kind: 'wait', alarm: 'wait', status: join(RUN_WORDS.waiting, who, dur) };
    if (f.state === 'merging') return { kind: 'run', alarm: null, status: join(RUN_WORDS.merging, who, null) };
    if (f.state === 'not_started' || f.state === 'idle') return { kind: 'run', alarm: null, status: RUN_WORDS.notStarted };
    if (f.state === 'draft') return { kind: 'run', alarm: null, status: RUN_WORDS.draft };
    // Ручная пауза (очередь — веткой выше): слово паузы; подмену этапом запрещает
    // гейт stageAllowed в FeatureGroupHeader.
    if (f.state === 'paused') return { kind: 'run', alarm: null, status: RUN_WORDS.paused };
    // merged/closed — bucket выше; running — «идёт» (ветка ниже).
  }
  // Запасной путь: state в данных нет (кеш/моки) — прежний признак (attention).
  if (f.attention) {
    if (f.attention.kind === 'stopped') return { kind: 'stopped', alarm: 'stop', status: join(RUN_WORDS.stopped, who, dur) };
    if (f.attention.kind === 'merge') return { kind: 'wait', alarm: 'wait', status: join(MERGE_PENDING_STATUS, null, dur) };
    return { kind: 'wait', alarm: 'wait', status: join(RUN_WORDS.waiting, who, dur) };
  }
  // Идёт: по активной стадии рельсы — доработка (loop) или работа (run). «Кто» —
  // исполнитель (now0.personaId); «сколько» для run/loop не ведётся (now0 без длительности).
  const active = f.rail.find(s => s.state === 'active');
  if (active?.tone === 'loop') return { kind: 'loop', alarm: null, status: join(`${STAGE_NAME[active.key]} · доработка`, who, null) };
  if (active) return { kind: 'run', alarm: null, status: join(`${STAGE_NAME[active.key]} · ${RUN_WORDS.running}`, who, null) };
  return { kind: 'run', alarm: null, status: join(RUN_WORDS.running, who, null) };
}

// Тег статуса в шапке страницы фичи (волна 2, шаг Ф2.4; макет §5.1): короткое слово
// + тон (run/wait/merge/stop/loop/merged/closed). Бэк считает bucket/attention/rail/
// summary (контракт индекса фич); фронт только раскладывает в тег — не вычисляет.
// Чистая функция. От `featureDisplayState` отличается: тот даёт длинный статус
// («стоит · Денис · 25 мин») для плашки, здесь — короткое слово для тега шапки.
export type FeatureStatusTone = 'run' | 'wait' | 'merge' | 'stop' | 'loop' | 'merged' | 'closed';
export interface FeatureStatusTag { label: string; tone: FeatureStatusTone }

export function featureStatusTag(f: FeatureIndexFeature): FeatureStatusTag {
  if (f.bucket === 'closed') {
    // Одна подпись закрытия с индексом и тегом страницы (Ш1d): без мержа — CLOSED_NO_MERGE_STATUS.
    return f.summary?.mergedAt != null
      ? { label: 'Смержена', tone: 'merged' }
      : { label: CLOSED_NO_MERGE_STATUS, tone: 'closed' };
  }
  if (f.bucket === 'merged') return { label: 'Смержена', tone: 'merged' };
  // Источник правды — f.state (бэк Б1a/Б1b): merge_pending → «К мержу», merging → «Идёт»,
  // waiting → «Ждёт вас», stopped → «Стоит». Без state (старые данные/кеш) — запасной путь
  // по attention (attention.kind), чтобы существующие тесты не упали.
  if (f.state) {
    if (f.state === 'stopped') return { label: 'Стоит', tone: 'stop' };
    if (f.state === 'merge_pending') return { label: 'К мержу', tone: 'merge' };
    if (f.state === 'waiting') return { label: 'Ждёт вас', tone: 'wait' };
    if (f.state === 'merging') return { label: 'Идёт', tone: 'run' };
    // merged/closed — bucket выше; running/not_started/idle — «Идёт» (ветка ниже).
  }
  // Запасной путь: state в данных нет (кеш/моки) — прежний признак (attention).
  if (f.attention) {
    if (f.attention.kind === 'stopped') return { label: 'Стоит', tone: 'stop' };
    if (f.attention.kind === 'merge') return { label: 'К мержу', tone: 'merge' };
    return { label: 'Ждёт вас', tone: 'wait' };
  }
  const active = f.rail.find(s => s.state === 'active');
  if (active?.tone === 'loop') return { label: 'Доработка', tone: 'loop' };
  return { label: 'Идёт', tone: 'run' };
}

// Живые (идёт) и вставшие (упал) статусы чата: по ним чат выводится наружу из
// свёрнутой группы. «Живой» совпадает с «дышащими» статусами (RUNNING_STATUSES в
// chatTree); «вставший» — статусы ошибки/осиревшего.
const LIVE_STATUSES: ReadonlySet<Session['status']> = new Set(['starting', 'working', 'waiting']);
const STUCK_STATUSES: ReadonlySet<Session['status']> = new Set(['error', 'orphaned']);

// Раскладка чатов группы фичи:
//   ordered     — все чаты, ключевой первым (раскрытый вид);
//   exposed     — ключевой + живые + вставшие (выведены наружу из свёрнутой группы);
//   hiddenCount — «ещё N»: сколько чатов скрыто под свёрнутой группой.
export interface FeatureGroupChats {
  ordered: Session[];
  exposed: Session[];
  hiddenCount: number;
}

export function featureGroupChats(feature: FeatureIndexFeature, sessions: Session[]): FeatureGroupChats {
  const keyId = feature.keySessionId;
  // Ключевой чат — первым, остальные — в порядке группы (по дате, из groupByFeatures).
  // Стабильная сортировка: при равенстве (оба не ключевые) порядок группы сохраняем.
  const ordered = [...sessions].sort((a, b) =>
    (a.id === keyId ? 0 : 1) - (b.id === keyId ? 0 : 1));
  // Выведенные наружу: ключевой + живые + вставшие (без дублей, ключевой первым).
  const exposed: Session[] = [];
  const seen = new Set<string>();
  for (const s of ordered) {
    if (s.id === keyId || LIVE_STATUSES.has(s.status) || STUCK_STATUSES.has(s.status)) {
      if (!seen.has(s.id)) { seen.add(s.id); exposed.push(s); }
    }
  }
  return { ordered, exposed, hiddenCount: Math.max(0, sessions.length - exposed.length) };
}

// К1: ключевой чат фичи НЕ входит в sessions группы — архивный или чужой проект
// (keyArchived / keyProjectId). Синтетический Session не создаётся: SessionList
// рисует по этому описанию отдельную строку-ссылку (клик — openChatById).
// Метка «в архиве» приоритетнее «в другом проекте»: чат может быть архивным
// И лежать вне проекта (keyProjectId: null) — метка говорит, где чат сейчас.
// Чистая функция — тестируется без React.
export interface MissingKeyChat {
  keySessionId: string;
  label: 'в архиве' | 'в другом проекте';
}

export function featureMissingKeyChat(
  feature: FeatureIndexFeature,
  sessions: Session[],
  projectId?: string | null,
): MissingKeyChat | null {
  const keyId = feature.keySessionId;
  if (!keyId) return null;
  if (sessions.some(s => s.id === keyId)) return null;
  // Ключевой в архиве — метка «в архиве» (приоритет над «в другом проекте»).
  if (feature.keyArchived) return { keySessionId: keyId, label: 'в архиве' };
  // keyProjectId: null — чат вне проектов; чужой проект — там же. Чат своего
  // проекта, но не в срезе, — архивный срез (флаг keyArchived мог отстать).
  const sameProject = projectId != null && feature.keyProjectId === projectId;
  return { keySessionId: keyId, label: sameProject ? 'в архиве' : 'в другом проекте' };
}

// Дерево группы фичи (макет features-overview.html, .fg .kids): строки для рендера
// ChatTreeBranch. Строится по ЭФФЕКТИВНЫМ родителям (sessions — результат groupByFeatures:
// межфичевые рёбра обрезаны, через границу фичи ребёнок всплывает корнем — контракт С0,
// §3). Это и есть «своё дерево» группы: исполнители разных фич оркестратора не висят
// одним деревом, а расходятся по своим группам (C1).
//   exposedIds — какие чаты вывести (null = все): свёрнуто — ключевой + живые/вставшие;
//     скрытый «прокалывается» (buildChatTreeRows поднимает его видимых детей), как в
//     основном дереве. isVisible — фильтры чата (поиск/статус/персона + архивный срез).
//   keyId — ключевой чат: его поддерево (если он корень) переставляется в начало
//     (макет: ключевой первым).
// Чистая функция — тестируется без React (окружение node).
export function featureGroupTreeRows(
  sessions: Session[],
  keyId: string | null,
  exposedIds: Set<string> | null,
  opts: {
    isVisible: (c: Session) => boolean;
    collapsedIds: Set<string>;
    expandedIds?: Set<string>;
    activeId: string | null;
    sortOrder?: ChatSortOrder;
    bgWorkIds?: ReadonlySet<string>;
    // Ключевые чаты индекса — исключение из свёртки веток внутри группы (см.
    // buildChatTreeRows.keyChatIds): вложенный ключевой чат виден и при свёрнутой
    // ветке, featureGroupTreeRows первым переставляет только КОРНЕВОГО ключевого
    keyChatIds?: ReadonlySet<string>;
  },
): ChatTreeRowData[] {
  // F2 (решение Андрея, 07.12, п. 2): ключевой чат виден в своей группе ПЕРВЫМ
  // при любых фильтрах (статус, происхождение, персона, теги, поиск, «показать
  // только», архивный срез) — isVisible его не отсекает. Группа целиком скрывается
  // по-прежнему: это решение вызывающего (группа в секции не рисуется).
  const visible = exposedIds
    ? (c: Session) => (c.id === keyId || opts.isVisible(c)) && exposedIds.has(c.id)
    : (c: Session) => c.id === keyId || opts.isVisible(c);
  let rows = buildChatTreeRows(sessions, {
    isVisible: visible,
    collapsedIds: opts.collapsedIds,
    expandedIds: opts.expandedIds,
    activeId: opts.activeId,
    sortOrder: opts.sortOrder,
    bgWorkIds: opts.bgWorkIds,
    keyChatIds: opts.keyChatIds,
  }).rows;
  // Ключевой чат первым: его поддерево (только если оно корень, depth 0) — в начало.
  // Иначе (вложенный) перестановка оторвёт его от родителя — оставляем как есть.
  if (keyId) {
    const idx = rows.findIndex(r => r.chat.id === keyId);
    if (idx > 0 && rows[idx].depth === 0) {
      const d = rows[idx].depth;
      let end = idx + 1;
      while (end < rows.length && rows[end].depth > d) end++;
      const subtree = rows.slice(idx, end);
      rows = [...subtree, ...rows.slice(0, idx), ...rows.slice(end)];
    }
  }
  return rows;
}

// Пункты группировки для тулбара: 'features' — только в списке проекта
// (у глобального списка реестра фич нет).
export function featureGroupByOptions(inProject: boolean): ChatGroupBy[] {
  const base: ChatGroupBy[] = inProject ? ['days', 'tags', 'subjects'] : ['days'];
  if (inProject) base.push('features');
  base.push('none');
  return base;
}

// === Ось «Фичи · что показывать» (featureKinds) — записка feature-state-filter-1.md п. 2/4 ===
// Старый раздел чипов-фильтров удалён в Ф-3: UI (FilterBar/SessionList) с Ф-2.1/Ф-2.2
// читает только эту ось.

// Подписи 9 значений оси featureKinds — тот же словарь, что у сводки на странице
// фичи (FeatureBrief.kind; записка п. 2, «Смержены» — девятая). Второго словаря нет;
// порядок ряда чипов задаёт ALL_FEATURE_KINDS (chatFilters.ts), не этот объект.
export const FEATURE_KIND_LABEL: Record<FeatureKind, string> = {
  waiting_you: 'Ждут вас', error: 'Остановлены', running: 'Идут', queued: 'В очереди',
  paused: 'На паузе', draft: 'Черновики', idle: 'Не начаты', merged: 'Смержены', closed: 'Закрытые',
};

// Число фич по каждому kind: фронт считает по отданному бэком полю kind (членство
// не вычисляет — сторож в тестах) и только по РИСУЕМОЙ фиче (chatCount > 0, правило m2):
// фича без чатов не рисуется → не считаем.
// От выбора не зависит: числа на чипах одинаковы при любом featureKinds.
export function featureKindCounts(features: FeatureIndexFeature[]): Record<FeatureKind, number> {
  const counts = {} as Record<FeatureKind, number>;
  for (const k of ALL_FEATURE_KINDS) counts[k] = 0;
  for (const f of features) {
    if (f.chatCount <= 0) continue;
    const k = f.kind;
    // Неизвестный kind (бэковый словарь обновился раньше фронтального) не считается:
    // иначе в счётчиках десятый ключ и NaN.
    if (k && k in counts) counts[k]++;
  }
  return counts;
}

// Видна ли фича при выбранном featureKinds (чистая, без побочных эффектов):
// [] = умолчание → все открытые (kind ≠ closed); явный выбор → только свой kind;
// kind нет/null (старый индекс без поля) → видна при любом выборе, кроме
// «только закрытые» (записка, раздел миграции: пока поля нет, фильтр в умолчании).
export function featureMatchesKinds(f: FeatureIndexFeature, featureKinds: readonly FeatureKind[]): boolean {
  const k = f.kind;
  if (k === undefined || k === null) {
    return featureKinds.length === 0 || featureKinds.some(x => x !== 'closed');
  }
  if (featureKinds.length === 0) return k !== 'closed';
  return featureKinds.includes(k);
}

// Чип строки «Показаны»: значение + действие крестика ('remove' — Убрать значение,
// 'restore' — Вернуть его; в варианте «кроме» крестик возвращает). andBefore — перед
// чипом союз «и» (строка 4 таблицы п. 4, только для «Закрытых»).
export interface ShownFilterChip {
  kind: FeatureKind;
  action: 'remove' | 'restore';
  andBefore: boolean;
}

// Модель строки «Показаны» (записка п. 4, макет shownRow): перечисляет более короткий
// из двух списков. null — выбор равный умолчанию (строка не показывается).
// on — включённые открытые значения, off — снятые открытые, closed — «Закрытые» выбраны.
export interface ShownFiltersModel {
  prefix: string;
  chips: ShownFilterChip[];
}

export function shownFiltersModel(featureKinds: readonly FeatureKind[]): ShownFiltersModel | null {
  // «Восемь открытых» — общий эталон DEFAULT_FEATURE_KINDS (chatFilters.ts), не местное
  // выражение (R-Ф3 мин. 2). [] — умолчание: включены все открытые (записка п. 3).
  const sel = featureKinds.length === 0 ? DEFAULT_FEATURE_KINDS : featureKinds;
  const on = DEFAULT_FEATURE_KINDS.filter(k => sel.includes(k));
  const off = DEFAULT_FEATURE_KINDS.filter(k => !sel.includes(k));
  const closed = featureKinds.includes('closed');
  // Вид равный умолчанию (все открытые, закрытые скрыты) — строки нет.
  if (!closed && off.length === 0) return null;
  const del = (kind: FeatureKind, andBefore = false): ShownFilterChip => ({ kind, action: 'remove', andBefore });
  const add = (kind: FeatureKind): ShownFilterChip => ({ kind, action: 'restore', andBefore: false });
  // Строка 1 таблицы: on пусто, выбраны только закрытые.
  if (on.length === 0) return { prefix: 'Показаны:', chips: closed ? [del('closed')] : [] };
  // Строка 2: off пусто, закрытые включены (иначе — выше, default).
  if (off.length === 0) return { prefix: 'Показаны все открытые и', chips: [del('closed')] };
  // Строка 3: on ≤ off — перечисляем показанное, крестик убирает.
  if (on.length <= off.length) {
    return { prefix: 'Показаны:', chips: [...on.map(k => del(k)), ...(closed ? [del('closed')] : [])] };
  }
  // Строка 4: иначе — перечисляем снятое, крестик возвращает; «и» перед «Закрытыми».
  return { prefix: 'Все открытые, кроме:', chips: [...off.map(k => add(k)), ...(closed ? [del('closed', true)] : [])] };
}

// === FS-FL2a: секции списка фич «Ждут тебя / Стоят», «В работе», «Закрытые» ===
// Единственный ключ — kind из индекса (записка v2 §6, R1, R3): состояние фронт не выводит
// из других полей (сторож в тестах). Неизвестный kind (бэковый словарь обновился раньше
// фронтального) или поля нет (старый индекс) → active: фича не теряется в списке —
// инвариант: каждая фича входа ровно в одной секции.

export type FeatureListSectionKey = 'attention' | 'active' | 'closed';

export interface FeatureListSection {
  key: FeatureListSectionKey;
  title: string;
  features: FeatureIndexFeature[];
}

// Секция каждого из 9 значений — по белому списку ALL_FEATURE_KINDS (таблица «Пути к
// инварианту»): attention — ждущие человека и остановленные; closed — архив.
// merged — 'active' (FS-AC3a, решение Андрея 11.11): фича после мержа остаётся
// «смержена» на своём месте порядка бэка, пока человек сам не нажмёт «Закрыть».
const FEATURE_LIST_SECTION_OF_KIND: Record<FeatureKind, FeatureListSectionKey> = {
  waiting_you: 'attention', error: 'attention',
  running: 'active', queued: 'active', paused: 'active', draft: 'active', idle: 'active',
  merged: 'active', closed: 'closed',
};

// Разделение для списка фич (чистая функция, без React): секции attention → active →
// closed, пустые не возвращаются. Внутри attention: сначала waiting_you, потом error
// (sort стабилен — ES2019); в остальном порядок входного массива (бэк уже упорядочил).
export function featureListSections(features: FeatureIndexFeature[]): FeatureListSection[] {
  const buckets: Record<FeatureListSectionKey, FeatureIndexFeature[]> = { attention: [], active: [], closed: [] };
  for (const f of features) {
    const k = f.kind;
    // Белый список, а не `in` по объекту: неизвестный ключ не должен цепляться до
    // прототипа (тот же приём, что toFeatureKinds в chatFilters.ts).
    const key = k && (ALL_FEATURE_KINDS as readonly string[]).includes(k)
      ? FEATURE_LIST_SECTION_OF_KIND[k]
      : 'active';
    buckets[key].push(f);
  }
  // Внутри attention: waiting_you раньше error; порядок внутри групп сохранён.
  buckets.attention.sort((a, b) => Number(a.kind === 'error') - Number(b.kind === 'error'));
  const titleOf = (key: FeatureListSectionKey): string =>
    key === 'attention'
      ? (buckets.attention.some(f => f.kind === 'waiting_you') ? 'Ждут тебя' : 'Стоят')
      : key === 'active' ? 'В работе' : 'Закрытые';
  return (['attention', 'active', 'closed'] as const)
    .filter(key => buckets[key].length > 0)
    .map(key => ({ key, title: titleOf(key), features: buckets[key] }));
}

// Карту фич по featureId строим ОДИН раз на объект индекса (WeakMap — живёт, пока
// живёт сам index). Без неё sharedFeatureTitles на каждую строку списка делала
// линейный .find по features[] для каждой ссылки чата (минор Глеба, 24.10).
const featureTitleIndex = new WeakMap<FeaturesIndex, Map<string, FeatureIndexFeature>>();
function titleIndex(index: FeaturesIndex): Map<string, FeatureIndexFeature> {
  let m = featureTitleIndex.get(index);
  if (!m) {
    m = new Map(index.features.map(f => [f.featureId, f]));
    featureTitleIndex.set(index, m);
  }
  return m;
}

// Названия ДРУГИХ известных фич чата (кроме текущей группы) — для пометки «общий с …»
// (решение Андрея 24.10, вариант 1): мультифичевый чат показывается в группе каждой
// своей фичы, а пометка называет остальные его группы. Висячие featureId (нет в
// features[]) не упоминаются — их названия неизвестны.
export function sharedFeatureTitles(chatId: string, groupId: string, index: FeaturesIndex): string[] {
  const links = index.chats[chatId];
  if (!links) return [];
  const map = titleIndex(index);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const l of links) {
    if (l.featureId === groupId || seen.has(l.featureId)) continue;
    const f = map.get(l.featureId);
    if (!f) continue;
    seen.add(l.featureId);
    out.push(f.title);
  }
  return out;
}


// Ссылка «+N чат — в группе «X»» (F3.3) удалена: с 24.10 (решение Андрея, вариант 1)
// мультифичевый чат рисуется в группе каждой своей фичы напрямую, и «чужой» группы
// для него больше нет — ссылка дублировала бы сам чат.

// Роль чата в группе фичи (макет features-overview.html, .fg .kids): «ключевой»
// (ключевой чат фичи) и/или «общий с …» (чат показывается и в группах других
// своих фич — решение Андрея 24.10, вариант 1). Считается по id САМОЙ строки, а не
// замыканием корня: ChatTreeBranch рекурсивно передаёт renderCard потомкам, и роль
// корня лилась на всё поддерево (M3). undefined — метки нет (чат не ключевой и не
// мультифичевый).
// Метка ограничена по длине (минор Глеба, 24.10): называем ПЕРВУЮ другую фичу,
// остальные — счётчиком «· ещё N». Полный список на 360 px выталкивал имя чата
// из строки; сам чип дополнительно обрезан maxWidth+ellipsis (ChatCard).
export function featureRoleFor(
  sessionId: string, keyId: string | null, index: FeaturesIndex, groupId: string,
): string | undefined {
  const others = sharedFeatureTitles(sessionId, groupId, index);
  if (others.length === 0) return sessionId === keyId ? 'ключевой' : undefined;
  const shared = others.length === 1
    ? `общий с ${others[0]}`
    : `общий с ${others[0]} · ещё ${others.length - 1}`;
  return sessionId === keyId ? `ключевой · ${shared}` : shared;
}

// Подсказка у метки «ключевой» (волна 2, Ф3.2): что значит «ключевой чат» —
// единый источник текста для метки в группе (ChatCard) и в блоке «Чаты фичи»
// (FeaturePageBody): не два литерала, а одна константа.
export const KEY_SESSION_TOOLTIP = 'Здесь управляют фичей: запускают шаги и принимают результат';

// === Плашка группы фичи, волна 2 (макет features-overview-2.html, .ha) ===
// Чистые функции отображения: бэк считает bucket/attention/chips/keySessionId
// (контракт «Контракт индекса фич — утверждён (Александр, 18.10)»), фронт только
// раскладывает их в быстрое действие и стопку аватаров — не вычисляет сам.

// Вид быстрого действия плашки (макет .qa, «Общее: два действия у плашки»):
//   'merge' — «К мержу» (действие мержа живёт на странице фичи);
//   'wait'  — «Ответить» (ответ даётся в ключевом чате);
//   'key'   — «Ключевой чат» (открыть ключевой чат фичи).
// Чистая функция по chips/keySessionId/state:
//   closed (chip) → null (действие живёт на странице фичи, не в списке);
//   иначе         — вид по состоянию, 'key' только если ключевой чат найден.
// Подпись кнопки — featureQuickAction ниже (вид → слово); компоненту нужен именно
// вид: от него зависит КУДА ведёт клик (страница фичи или ключевой чат).
export type FeatureQuickActionKind = 'merge' | 'wait' | 'key';
export function featureQuickActionKind(f: FeatureIndexFeature): FeatureQuickActionKind | null {
  if (f.chips.includes('closed')) return null;
  // Источник правды — f.state (бэк Б1a/Б1b): merge_pending → 'merge', waiting → 'wait',
  // merging/running → 'key'. Без state (старые данные/кеш) — запасной путь
  // по attention.kind, чтобы существующие тесты не упали.
  let kind: 'merge' | 'wait' | null = null;
  if (f.state) {
    if (f.state === 'merge_pending') kind = 'merge';
    else if (f.state === 'waiting') kind = 'wait';
  } else if (f.attention) {
    if (f.attention.kind === 'merge') kind = 'merge';
    else if (f.attention.kind === 'wait') kind = 'wait';
  }
  if (kind === 'merge') return 'merge';
  if (kind === 'wait') return 'wait';
  return f.keySessionId ? 'key' : null;
}

// Подпись быстрого действия (то же правило, что у вида): «Ответить» / «К мержу» /
// «Ключевой чат» или null (действия нет).
export function featureQuickAction(f: FeatureIndexFeature): string | null {
  const kind = featureQuickActionKind(f);
  if (kind === 'merge') return 'К мержу';
  if (kind === 'wait') return 'Ответить';
  if (kind === 'key') return 'Ключевой чат';
  return null;
}

// Стопка аватаров «кто сейчас» (макет .l2): по nowPersonaIds (волна 2, массив идущих
// персон, по убыванию старта); если массив пуст/отсутствует (старый ответ бэка) —
// фолбэк на now0 (одна InProgress-задача волны 1); если и там пусто (после сужения
// run.now у фичи, где все исполнители ждут человека — дефект 4a241bee) — фолбэк на
// attention.personaId (кто остановился/ждёт). Чистая функция. Правило «идёт» не
// трогается — это только выбор показа.
export function featureAvatarPersonaIds(f: FeatureIndexFeature): string[] {
  if (f.nowPersonaIds && f.nowPersonaIds.length > 0) return f.nowPersonaIds;
  if (f.now0?.personaId) return [f.now0.personaId];
  if (f.attention?.personaId) return [f.attention.personaId];
  return [];
}
