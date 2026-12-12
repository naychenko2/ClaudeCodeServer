import { describe, it, expect } from 'vitest';
import {
  AUTO_COLLAPSE_CHILDREN, buildChatTreeRows, collapsedBranchHint, collapsedSignal, collectDescendants,
  formatGroupCount, rootChatForSection, splitChatTreeByRoots, withAncestors,
} from '../chatTree';
import type { Session } from '../../types';

// Фабрика минимальной сессии: важны только id/parentSessionId/updatedAt/origin/isPinned
function mk(id: string, over: Partial<Session> = {}): Session {
  return {
    id,
    mode: 'auto',
    status: 'finished',
    messageCount: 0,
    createdAt: '2026-07-20T10:00:00Z',
    updatedAt: '2026-07-20T10:00:00Z',
    origin: 'manual',
    ...over,
  } as Session;
}

const all = () => true;
const none = new Set<string>();

function build(chats: Session[], opts: {
  isVisible?: (c: Session) => boolean;
  collapsedIds?: Set<string>;
  expandedIds?: Set<string>;
  activeId?: string | null;
  bgWorkIds?: ReadonlySet<string>;
  keyChatIds?: ReadonlySet<string>;
} = {}) {
  return buildChatTreeRows(chats, {
    isVisible: opts.isVisible ?? all,
    collapsedIds: opts.collapsedIds ?? none,
    expandedIds: opts.expandedIds,
    activeId: opts.activeId ?? null,
    bgWorkIds: opts.bgWorkIds,
    keyChatIds: opts.keyChatIds,
  });
}

describe('buildChatTreeRows', () => {
  it('без parentSessionId все чаты — корни, связей нет', () => {
    const r = build([mk('a'), mk('b')]);
    expect(r.rows.map(x => x.depth)).toEqual([0, 0]);
    expect(r.rows.every(x => !x.hasChildren)).toBe(true);
    expect(r.renderedCount).toBe(2);
  });

  it('ребёнок идёт под родителем с depth 1, корни — по максимуму активности поддерева', () => {
    const chats = [
      // Родитель сам старый, но его ребёнок свежее второго корня — родитель выше
      mk('parent', { updatedAt: '2026-07-20T10:00:00Z' }),
      mk('other', { updatedAt: '2026-07-21T10:00:00Z' }),
      mk('child', { parentSessionId: 'parent', updatedAt: '2026-07-22T10:00:00Z', origin: 'task' }),
    ];
    const r = build(chats);
    expect(r.rows.map(x => x.chat.id)).toEqual(['parent', 'child', 'other']);
    expect(r.rows[1].depth).toBe(1);
    expect(r.rows[1].isLast).toBe(true);
    expect(r.rows[0].hasChildren).toBe(true);
    expect(r.renderedCount).toBe(3);
  });

  it('дети внутри родителя отсортированы по updatedAt desc', () => {
    const r = build([
      mk('p'),
      mk('old', { parentSessionId: 'p', updatedAt: '2026-07-20T11:00:00Z' }),
      mk('new', { parentSessionId: 'p', updatedAt: '2026-07-21T11:00:00Z' }),
    ]);
    expect(r.rows.map(x => x.chat.id)).toEqual(['p', 'new', 'old']);
    expect(r.rows[1].isLast).toBe(false);
    expect(r.rows[2].isLast).toBe(true);
  });

  it('сирота (родитель не в наборе) — обычный корень', () => {
    const r = build([mk('orphan', { parentSessionId: 'gone' })]);
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0].depth).toBe(0);
    expect(r.rows[0].hasChildren).toBe(false);
  });

  it('цикл ссылок разрывается, оба чата в списке', () => {
    const r = build([
      mk('a', { parentSessionId: 'b' }),
      mk('b', { parentSessionId: 'a' }),
    ]);
    expect(r.rows).toHaveLength(2);
  });

  it('фильтр отсекает и детей видимого родителя (множество как в плоском)', () => {
    const chats = [
      mk('p'),
      mk('c', { parentSessionId: 'p', origin: 'task' }),
    ];
    const r = build(chats, { isVisible: c => c.origin === 'manual' });
    // Ребёнок с origin=task скрыт, хотя его родитель видим — как в плоском списке
    expect(r.rows.map(x => x.chat.id)).toEqual(['p']);
    expect(r.renderedCount).toBe(1);
  });

  it('дети скрытого корня всплывают кандидатами в корни и фильтруются сами', () => {
    const chats = [
      mk('hiddenParent', { origin: 'automation' }),
      mk('c1', { parentSessionId: 'hiddenParent', origin: 'manual' }),
      mk('c2', { parentSessionId: 'hiddenParent', origin: 'automation' }),
    ];
    const r = build(chats, { isVisible: c => c.origin === 'manual' });
    expect(r.rows.map(x => x.chat.id)).toEqual(['c1']);
    expect(r.rows[0].depth).toBe(0);
    expect(r.renderedCount).toBe(1);
  });

  it('скрытый потомок видимого родителя прокалывается: видимый внук поднимается', () => {
    // Регрессия бага: готовый дочерний чат под видимым родителем не должен торчать,
    // а его видимые потомки поднимаются к деду. Множество видимых = как в плоском.
    const chats = [
      mk('p'),
      mk('hidden', { parentSessionId: 'p', origin: 'automation' }),
      mk('grand', { parentSessionId: 'hidden', origin: 'manual' }),
    ];
    const r = build(chats, { isVisible: c => c.origin === 'manual' });
    expect(r.rows.map(x => x.chat.id)).toEqual(['p', 'grand']);
    expect(r.rows[1].depth).toBe(1);
    expect(r.renderedCount).toBe(2);
  });

  it('архивный родитель: видимые дети всплывают в корни, архив не считается скрытым в плоском', () => {
    // Шаг 4 плана v4: matchChatFilter прячет архивные (archived=true), а buildChatTreeRows
    // через filterForest «прокалывает» скрытого родителя — его видимые дети уходят
    // уровнем выше. Множество видимых чатов одно для плоского списка и дерева.
    const chats = [
      mk('archivedParent', { archived: true } as Partial<Session>),
      mk('liveChild', { parentSessionId: 'archivedParent' }),
      mk('anotherLiveChild', { parentSessionId: 'archivedParent' }),
    ];
    const r = build(chats, { isVisible: c => !(c as { archived?: boolean }).archived });
    expect(r.rows.map(x => x.chat.id)).toEqual(['liveChild', 'anotherLiveChild']);
    expect(r.rows.every(x => x.depth === 0)).toBe(true);
    // Плоский эквивалент: visible = chats минус архивный = 2 ребёнка
    expect(r.renderedCount).toBe(2);
  });

  it('свёрнутое поддерво остаётся в массиве (для DOM-анимации), счётчик считает всю ветку', () => {
    const chats = [
      mk('p'),
      mk('c1', { parentSessionId: 'p' }),
      mk('c2', { parentSessionId: 'p' }),
      mk('g', { parentSessionId: 'c1' }),
    ];
    const r = build(chats, { collapsedIds: new Set(['p']) });
    // Дети свёрнутого узла НЕ вырезаются из rows: рендер прячет их контейнером
    // grid 0fr↔1fr, чтобы анимировать схлопывание высоты. Раньше их здесь не было.
    expect(r.rows.map(x => x.chat.id)).toEqual(['p', 'c1', 'g', 'c2']);
    expect(r.rows[0].collapsed).toBe(true);
    expect(r.rows[1].collapsed).toBe(false);
    // Внук g тоже спрятан — счётчик обязан его учесть (не 2 прямых ребёнка)
    expect(r.rows[0].groupCount).toBe(3);
    expect(r.rows[0].groupRunningCount).toBe(0);
    // renderedCount — весь лес, collapse не считается «скрыто фильтрами»
    expect(r.renderedCount).toBe(4);
  });

  it('счётчик работающих считает всю ветку и только живые статусы', () => {
    const chats = [
      mk('p'),
      mk('c1', { parentSessionId: 'p', status: 'working' }),
      mk('c2', { parentSessionId: 'p', status: 'active' }),
      mk('g1', { parentSessionId: 'c1', status: 'waiting' }),
      mk('g2', { parentSessionId: 'c1', status: 'starting' }),
      mk('g3', { parentSessionId: 'c2', status: 'finished' }),
    ];
    const r = build(chats, { collapsedIds: new Set(['p']) });

    expect(r.rows[0].groupCount).toBe(5);
    // working + waiting + starting; active и finished — не «в работе»
    expect(r.rows[0].groupRunningCount).toBe(3);
  });

  it('чат с живой фоновой работой считается работающим, хотя статус спокойный', () => {
    // Фоновые агенты доживают после конца хода: статус сессии уже active, но работа идёт —
    // счётчик свёрнутой ветки обязан совпадать с переливом карточки, иначе бейдж врёт
    const chats = [
      mk('p'),
      mk('c1', { parentSessionId: 'p', status: 'active' }),
      mk('c2', { parentSessionId: 'p', status: 'finished' }),
    ];

    expect(build(chats, { collapsedIds: new Set(['p']) }).rows[0].groupRunningCount).toBe(0);
    expect(build(chats, {
      collapsedIds: new Set(['p']),
      bgWorkIds: new Set(['c1']),
    }).rows[0].groupRunningCount).toBe(1);
  });

  it('сам узел в свой счётчик не входит', () => {
    const chats = [mk('p', { status: 'working' }), mk('c', { parentSessionId: 'p', status: 'working' })];
    const r = build(chats, { collapsedIds: new Set(['p']) });

    expect(r.rows[0].groupCount).toBe(1);
    expect(r.rows[0].groupRunningCount).toBe(1);
  });

  it('сигналы свёрнутой ветки: ждут ответа, ошибки и непрочитанные — по всему поддереву', () => {
    // Будущий updatedAt новее любого baseline стора прочтения — чат непрочитан, пока
    // серверная отметка lastReadAt не накрыла его (сценарий «прочитан на другом устройстве»)
    const fresh = '2099-01-01T10:00:00Z';
    const chats = [
      mk('p', { status: 'error', updatedAt: fresh }),
      mk('c1', { parentSessionId: 'p', status: 'waiting' }),
      mk('c2', { parentSessionId: 'p', status: 'orphaned' }),
      mk('g1', { parentSessionId: 'c1', status: 'error', updatedAt: fresh }),
      mk('g2', { parentSessionId: 'c1', status: 'waiting', updatedAt: fresh, lastReadAt: '2099-02-01T10:00:00Z' }),
      mk('g3', { parentSessionId: 'c2', status: 'working' }),
    ];
    const r = build(chats, { collapsedIds: new Set(['p']) });
    const root = r.rows[0];

    expect(root.groupWaitingCount).toBe(2);
    // error и orphaned — оба «с ошибкой»; сам узел p в свои счётчики не входит
    expect(root.groupErrorCount).toBe(2);
    // g2 прочитан серверной отметкой, p — сам узел
    expect(root.groupUnreadCount).toBe(1);
    // Ждущие входят в «живые», но у пилюли свой сигнал важнее
    expect(root.groupRunningCount).toBe(3);
    // Счётчики промежуточного узла — только его поддерево
    const c1 = r.rows.find(x => x.chat.id === 'c1')!;
    expect([c1.groupWaitingCount, c1.groupErrorCount, c1.groupUnreadCount]).toEqual([1, 1, 1]);
  });

  it('сигналы пересчитываются по отфильтрованному составу', () => {
    const chats = [
      mk('p'),
      mk('c1', { parentSessionId: 'p', status: 'error', origin: 'task' }),
      mk('c2', { parentSessionId: 'p', status: 'waiting' }),
    ];
    const r = build(chats, { isVisible: c => c.origin === 'manual', collapsedIds: new Set(['p']) });
    expect(r.rows[0].groupErrorCount).toBe(0);
    expect(r.rows[0].groupWaitingCount).toBe(1);
  });

  it('выполненная задача в статусе waiting — не «ждёт ответа» (как у чипа фильтра)', () => {
    const chats = [
      mk('p'),
      mk('c1', { parentSessionId: 'p', status: 'waiting', taskDone: true }),
    ];
    const r = build(chats, { collapsedIds: new Set(['p']) });
    expect(r.rows[0].groupWaitingCount).toBe(0);
  });

  it('приоритет сигнала: ошибка → ждёт ответа → работает → непрочитано', () => {
    const base = { groupCount: 9, groupRunningCount: 0, groupWaitingCount: 0, groupErrorCount: 0, groupUnreadCount: 0 };
    expect(collapsedSignal(base)).toBe('none');
    expect(collapsedSignal({ ...base, groupUnreadCount: 1 })).toBe('unread');
    expect(collapsedSignal({ ...base, groupUnreadCount: 1, groupRunningCount: 1 })).toBe('running');
    // Ждущий чат входит в groupRunningCount, но это «ждёт ответа», а не «работает»
    expect(collapsedSignal({ ...base, groupRunningCount: 1, groupWaitingCount: 1 })).toBe('waiting');
    expect(collapsedSignal({ ...base, groupRunningCount: 2, groupWaitingCount: 1, groupErrorCount: 1 })).toBe('error');
  });

  it('подсказка свёрнутой ветки перечисляет все сигналы', () => {
    expect(collapsedBranchHint({
      groupCount: 7, groupRunningCount: 3, groupWaitingCount: 1, groupErrorCount: 2, groupUnreadCount: 4,
    })).toBe('Развернуть: вложенных чатов 7, с ошибкой 2, ждут ответа 1, в работе 2, непрочитанных 4');
    expect(collapsedBranchHint({
      groupCount: 2, groupRunningCount: 0, groupWaitingCount: 0, groupErrorCount: 0, groupUnreadCount: 0,
    })).toBe('Развернуть: вложенных чатов 2');
  });

  describe('длинные ветки свёрнуты по умолчанию', () => {
    // Родитель с n прямыми детьми
    const branch = (n: number) => [mk('p'), ...Array.from({ length: n }, (_, i) => mk(`c${i}`, { parentSessionId: 'p' }))];

    it(`больше ${AUTO_COLLAPSE_CHILDREN} детей — свёрнута, ровно ${AUTO_COLLAPSE_CHILDREN} — нет`, () => {
      expect(build(branch(AUTO_COLLAPSE_CHILDREN + 1)).rows[0].collapsed).toBe(true);
      expect(build(branch(AUTO_COLLAPSE_CHILDREN)).rows[0].collapsed).toBe(false);
    });

    it('явно раскрытая пользователем — развёрнута', () => {
      const r = buildChatTreeRows(branch(8), {
        isVisible: all, collapsedIds: none, expandedIds: new Set(['p']), activeId: null,
      });
      expect(r.rows[0].collapsed).toBe(false);
    });

    it('путь к открытому чату раскрыт', () => {
      expect(build(branch(8), { activeId: 'c3' }).rows[0].collapsed).toBe(false);
      // Сам открытый чат с длинной веткой под ним — не предок, его ветка свёрнута
      expect(build(branch(8), { activeId: 'p' }).rows[0].collapsed).toBe(true);
    });

    it('явное сворачивание сильнее пути к открытому чату', () => {
      expect(build(branch(8), { activeId: 'c3', collapsedIds: new Set(['p']) }).rows[0].collapsed).toBe(true);
    });

    it('считаются видимые дети: фильтр сократил ветку — она не свёрнута', () => {
      const chats = branch(8).map((c, i) => (i > 3 ? { ...c, origin: 'task' as const } : c));
      expect(build(chats, { isVisible: c => c.origin === 'manual' }).rows[0].collapsed).toBe(false);
    });
  });

  // Ключевой чат — исключение из свёртки (решение владельца 12.12): виден всегда,
  // остальные дети ветки скрыты как раньше. Опознаватель — ТОЛЬКО keyChatIds
  // (feature.keySessionId индекса), не имя, не порядок, не закрепление.
  describe('ключевой чат при свёрнутой ветке', () => {
    // Ветка p с 6 прямыми детьми: больше AUTO_COLLAPSE_CHILDREN — свёрнута сама
    const branch6 = () => [
      mk('p'),
      ...Array.from({ length: 6 }, (_, i) => mk(`c${i}`, { parentSessionId: 'p' })),
    ];

    it('ветка с 6 детьми, один ключевой: свёрнута, из детей exception — только ключевой', () => {
      const r = build(branch6(), { keyChatIds: new Set(['c2']) });
      expect(r.rows[0].collapsed).toBe(true);
      const by = new Map(r.rows.map(x => [x.chat.id, x]));
      // Ключевой остаётся видимым исключением: на строке — id свёрнутого родителя
      expect(by.get('c2')!.pinnedParentId).toBe('p');
      // Остальные дети исключением не стали — автосворачивание не тронуто
      for (const id of ['c0', 'c1', 'c3', 'c4', 'c5']) {
        expect(by.get(id)!.pinnedParentId).toBeNull();
      }
    });

    it('без keyChatIds поведение как раньше: ключевым чатом не считается никто', () => {
      const r = build(branch6());
      expect(r.rows[0].collapsed).toBe(true);
      expect(r.rows.every(x => x.pinnedParentId === null)).toBe(true);
    });

    it('явное сворачивание короткой ветки: ключевой тоже исключение', () => {
      // 4 ребёнка — авто-свёртки нет, сворачивание явное; исключение работает в обоих случаях
      const chats = [mk('p'), ...Array.from({ length: 4 }, (_, i) => mk(`c${i}`, { parentSessionId: 'p' }))];
      const r = buildChatTreeRows(chats, {
        isVisible: all, collapsedIds: new Set(['p']), activeId: null, keyChatIds: new Set(['c1']),
      });
      expect(r.rows[0].collapsed).toBe(true);
      const by = new Map(r.rows.map(x => [x.chat.id, x]));
      expect(by.get('c1')!.pinnedParentId).toBe('p');
      expect(by.get('c0')!.pinnedParentId).toBeNull();
    });

    it('раскрытая ветка: исключений нет — ключевой виден и так', () => {
      const r = build(branch6(), { keyChatIds: new Set(['c2']), expandedIds: new Set(['p']) });
      expect(r.rows[0].collapsed).toBe(false);
      expect(r.rows.every(x => x.pinnedParentId === null)).toBe(true);
    });

    it('ключевой, скрытый фильтром, исключением не становится (в дереве его нет)', () => {
      const r = build(branch6(), { keyChatIds: new Set(['c2']), isVisible: c => c.id !== 'c2' });
      expect(r.rows.find(x => x.chat.id === 'c2')).toBeUndefined();
      expect(r.rows.every(x => x.pinnedParentId === null)).toBe(true);
    });

    it('ключевой корень (depth 0) — не исключение: пинятся только дети свёрнутой ветки', () => {
      const chats = [mk('keyRoot'), ...branch6().map(c => c.id === 'p' ? { ...c, parentSessionId: 'keyRoot' } : c)];
      const r = build(chats, { keyChatIds: new Set(['keyRoot']) });
      expect(r.rows[0].chat.id).toBe('keyRoot');
      expect(r.rows[0].pinnedParentId).toBeNull();
    });
  });

  it('закреплённый корень поднимается выше более активного', () => {
    const r = build([
      mk('fresh', { updatedAt: '2026-07-22T10:00:00Z' }),
      mk('pinned', { updatedAt: '2026-07-20T10:00:00Z', isPinned: true }),
    ]);
    expect(r.rows.map(x => x.chat.id)).toEqual(['pinned', 'fresh']);
  });

  it('sortOrder=oldest: корни по возрастанию maxActivity, pinned всё ещё первые', () => {
    const r = buildChatTreeRows([
      mk('fresh', { updatedAt: '2026-07-22T10:00:00Z' }),
      mk('old', { updatedAt: '2026-07-18T10:00:00Z' }),
      mk('pinnedNew', { updatedAt: '2026-07-21T10:00:00Z', isPinned: true }),
    ], { isVisible: all, collapsedIds: none, activeId: null, sortOrder: 'oldest' });
    expect(r.rows.map(x => x.chat.id)).toEqual(['pinnedNew', 'old', 'fresh']);
  });

  it('sortOrder=oldest: дети внутри родителя по возрастанию updatedAt', () => {
    const r = buildChatTreeRows([
      mk('p'),
      mk('old', { parentSessionId: 'p', updatedAt: '2026-07-20T11:00:00Z' }),
      mk('new', { parentSessionId: 'p', updatedAt: '2026-07-21T11:00:00Z' }),
    ], { isVisible: all, collapsedIds: none, activeId: null, sortOrder: 'oldest' });
    expect(r.rows.map(x => x.chat.id)).toEqual(['p', 'old', 'new']);
  });

  // У сортировки по созданию понятия «активность поддерева» нет: корень идёт по
  // собственному createdAt, иначе свежий потомок тянул бы старый корень наверх
  it('created-newest: корень не всплывает из-за свежего потомка', () => {
    const r = buildChatTreeRows([
      mk('oldRoot', { createdAt: '2026-07-01T10:00:00Z', updatedAt: '2026-07-01T10:00:00Z' }),
      mk('freshKid', {
        parentSessionId: 'oldRoot',
        createdAt: '2026-07-30T10:00:00Z', updatedAt: '2026-07-30T10:00:00Z',
      }),
      mk('newRoot', { createdAt: '2026-07-20T10:00:00Z', updatedAt: '2026-07-20T10:00:00Z' }),
    ], { isVisible: all, collapsedIds: none, activeId: null, sortOrder: 'created-newest' });
    // По активности oldRoot был бы первым (maxActivity поддерева = 30 июля)
    expect(r.rows.map(x => x.chat.id)).toEqual(['newRoot', 'oldRoot', 'freshKid']);
  });

  it('created-oldest: корни по возрастанию createdAt, дети — по своему createdAt', () => {
    const r = buildChatTreeRows([
      mk('p', { createdAt: '2026-07-05T10:00:00Z' }),
      mk('kidNew', { parentSessionId: 'p', createdAt: '2026-07-09T10:00:00Z', updatedAt: '2026-07-09T10:00:00Z' }),
      mk('kidOld', { parentSessionId: 'p', createdAt: '2026-07-06T10:00:00Z', updatedAt: '2026-07-28T10:00:00Z' }),
      mk('later', { createdAt: '2026-07-25T10:00:00Z' }),
    ], { isVisible: all, collapsedIds: none, activeId: null, sortOrder: 'created-oldest' });
    expect(r.rows.map(x => x.chat.id)).toEqual(['p', 'kidOld', 'kidNew', 'later']);
  });

  it('закреплённый корень первый во всех четырёх режимах сортировки', () => {
    const chats = [
      mk('fresh', { createdAt: '2026-07-28T10:00:00Z', updatedAt: '2026-07-28T10:00:00Z' }),
      mk('pinned', { createdAt: '2026-07-02T10:00:00Z', updatedAt: '2026-07-02T10:00:00Z', isPinned: true }),
      mk('mid', { createdAt: '2026-07-14T10:00:00Z', updatedAt: '2026-07-14T10:00:00Z' }),
    ];
    for (const sortOrder of ['newest', 'oldest', 'created-newest', 'created-oldest'] as const) {
      const r = buildChatTreeRows(chats, { isVisible: all, collapsedIds: none, activeId: null, sortOrder });
      expect(r.rows[0].chat.id).toBe('pinned');
    }
  });

  it('maxActivity строки — максимум updatedAt по поддереву (ключ секций корня)', () => {
    const r = build([
      mk('parent', { updatedAt: '2026-07-20T10:00:00Z' }),
      mk('child', { parentSessionId: 'parent', updatedAt: '2026-07-24T10:00:00Z' }),
    ]);
    const by = new Map(r.rows.map(x => [x.chat.id, x]));
    expect(by.get('parent')!.maxActivity).toBe(new Date('2026-07-24T10:00:00Z').getTime());
    expect(by.get('child')!.maxActivity).toBe(new Date('2026-07-24T10:00:00Z').getTime());
  });

  it('путь корень→активный чат подсвечен: seg/elbow у активного, stub у предков', () => {
    const chats = [
      mk('p'),
      mk('a', { parentSessionId: 'p', updatedAt: '2026-07-21T10:00:00Z' }),
      mk('b', { parentSessionId: 'p', updatedAt: '2026-07-20T10:00:00Z' }),
      mk('x', { parentSessionId: 'a' }),
    ];
    const r = build(chats, { activeId: 'x' });
    const by = new Map(r.rows.map(x => [x.chat.id, x]));
    expect(r.rows.map(x => x.chat.id)).toEqual(['p', 'a', 'x', 'b']);
    expect(by.get('p')!.stubAccent).toBe(true);
    expect(by.get('a')!.segAccent).toBe(true);
    expect(by.get('a')!.stubAccent).toBe(true);
    expect(by.get('x')!.segAccent).toBe(true);
    expect(by.get('x')!.elbowAccent).toBe(true);
    // Ось родителя сквозь строку x ведёт к b мимо пути — линия есть, но не accent
    expect(by.get('x')!.ancestors).toEqual([{ show: true, accent: false }]);
    expect(by.get('b')!.segAccent).toBe(false);
  });

  it('сквозная вертикаль предка рисуется в строках глубокого поддерева не-последнего ребёнка', () => {
    const chats = [
      mk('p'),
      mk('a', { parentSessionId: 'p', updatedAt: '2026-07-21T10:00:00Z' }),
      mk('b', { parentSessionId: 'p', updatedAt: '2026-07-20T10:00:00Z' }),
      mk('x', { parentSessionId: 'a' }),
      mk('y', { parentSessionId: 'x' }),
    ];
    const r = build(chats);
    const by = new Map(r.rows.map(x => [x.chat.id, x]));
    // У последнего в ветке (y, depth 3) видимы оси: родительская (p→b, show)
    // и ось a (x — единственный ребёнок a, продолжения нет)
    expect(by.get('y')!.depth).toBe(3);
    expect(by.get('y')!.ancestors.map(l => l.show)).toEqual([true, false]);
  });
});

// Нарезка плоских строк на сегменты по корням — секционирование (дни/теги) в SessionList
describe('splitChatTreeByRoots', () => {
  it('каждый сегмент — корень с его строками-потомками', () => {
    const r = build([
      mk('p1'),
      mk('c1', { parentSessionId: 'p1' }),
      mk('g1', { parentSessionId: 'c1' }),
      mk('p2'),
      mk('c2', { parentSessionId: 'p2' }),
      mk('p3'),
    ]);
    const segs = splitChatTreeByRoots(r.rows);
    expect(segs.map(s => s.map(x => x.chat.id))).toEqual([
      ['p1', 'c1', 'g1'],
      ['p2', 'c2'],
      ['p3'],
    ]);
  });

  it('пустой список строк — пустая нарезка', () => {
    expect(splitChatTreeByRoots([])).toEqual([]);
  });
});

// Бейдж вылезает из своей колонки поверх карточки — длинное число накрыло бы
// точку статуса и начало названия чата
describe('formatGroupCount', () => {
  it('клампит числа больше 99', () => {
    expect(formatGroupCount(0)).toBe('0');
    expect(formatGroupCount(7)).toBe('7');
    expect(formatGroupCount(99)).toBe('99');
    expect(formatGroupCount(100)).toBe('99+');
    expect(formatGroupCount(1284)).toBe('99+');
  });
});

// Запретные цели перетаскивания: вложить чат в собственного потомка = замкнуть кольцо
describe('collectDescendants', () => {
  it('собирает всё поддерево рекурсивно, себя не включает', () => {
    const chats = [
      mk('root'),
      mk('a', { parentSessionId: 'root' }),
      mk('b', { parentSessionId: 'a' }),
      mk('c', { parentSessionId: 'b' }),
      mk('other'),
    ];

    expect(collectDescendants(chats, 'root')).toEqual(new Set(['a', 'b', 'c']));
    expect(collectDescendants(chats, 'b')).toEqual(new Set(['c']));
    expect(collectDescendants(chats, 'c')).toEqual(new Set());
    expect(collectDescendants(chats, 'other')).toEqual(new Set());
  });

  it('не зацикливается на кольце, уже лежащем в данных', () => {
    const chats = [
      mk('a', { parentSessionId: 'b' }),
      mk('b', { parentSessionId: 'a' }),
    ];

    expect(collectDescendants(chats, 'a')).toEqual(new Set(['b']));
  });

  it('игнорирует ссылку чата на самого себя', () => {
    const chats = [mk('a', { parentSessionId: 'a' }), mk('b', { parentSessionId: 'a' })];

    expect(collectDescendants(chats, 'a')).toEqual(new Set(['b']));
  });
});

// Наследование признака вверх по ветке: значок «правки не зафиксированы» у родителя,
// если он есть у любого потомка на любой глубине. Обход по тому же parentSessionId,
// по которому строится дерево, — иначе значок разошёлся бы с нарисованной иерархией.
describe('withAncestors — наследование признака вверх по ветке', () => {
  it('поднимает признак от внука до корня через всех промежуточных', () => {
    const chats = [mk('root'), mk('mid', { parentSessionId: 'root' }), mk('leaf', { parentSessionId: 'mid' })];

    expect(withAncestors(chats, new Set(['leaf']))).toEqual(new Set(['leaf', 'mid', 'root']));
  });

  it('соседнюю ветку не задевает', () => {
    const chats = [
      mk('root'),
      mk('a', { parentSessionId: 'root' }),
      mk('b', { parentSessionId: 'root' }),
      mk('b-kid', { parentSessionId: 'b' }),
    ];

    expect(withAncestors(chats, new Set(['a']))).toEqual(new Set(['a', 'root']));
  });

  it('пустое множество остаётся пустым — значков нет ни у кого', () => {
    expect(withAncestors([mk('root'), mk('kid', { parentSessionId: 'root' })], new Set())).toEqual(new Set());
  });

  it('чат вне списка (родитель отфильтрован из выборки) не роняет обход', () => {
    expect(withAncestors([mk('root')], new Set(['ghost']))).toEqual(new Set(['ghost']));
  });

  it('цикл в данных не зацикливает обход', () => {
    const chats = [mk('a', { parentSessionId: 'b' }), mk('b', { parentSessionId: 'a' })];

    expect(withAncestors(chats, new Set(['a']))).toEqual(new Set(['a', 'b']));
  });

  it('чат, ссылающийся сам на себя, не считается своим предком дважды', () => {
    expect(withAncestors([mk('self', { parentSessionId: 'self' })], new Set(['self']))).toEqual(new Set(['self']));
  });
});

describe('rootChatForSection', () => {
  // Корень старый, ребёнок свежий: maxActivity поддерева = дата ребёнка
  const chats = [
    mk('root', { createdAt: '2026-07-01T10:00:00Z', updatedAt: '2026-07-01T10:00:00Z' }),
    mk('kid', { parentSessionId: 'root', createdAt: '2026-07-09T10:00:00Z', updatedAt: '2026-07-09T10:00:00Z' }),
  ];
  const seg = () => splitChatTreeByRoots(build(chats).rows)[0];

  it('по активности корень едет в секцию с датой maxActivity поддерева', () => {
    for (const order of ['newest', 'oldest'] as const) {
      const root = rootChatForSection(seg(), order);
      expect(root.id).toBe('root');
      expect(root.updatedAt).toBe('2026-07-09T10:00:00.000Z');
    }
  });

  it('по созданию едет настоящий корень — дата не подменяется', () => {
    for (const order of ['created-newest', 'created-oldest'] as const) {
      const root = rootChatForSection(seg(), order);
      expect(root).toBe(seg()[0].chat);
      expect(root.updatedAt).toBe('2026-07-01T10:00:00Z');
      expect(root.createdAt).toBe('2026-07-01T10:00:00Z');
    }
  });
});
