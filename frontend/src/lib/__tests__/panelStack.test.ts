// Тесты чистых функций состояния панелей воркспейса: раскладка по колонкам
// внутри зоны, перенос панелей МЕЖДУ зонами, миграция со старых раздельных
// ключей localStorage, валидация мусора и нормализация весов.
import { describe, it, expect, vi } from 'vitest';
import {
  sanitizeLayout, parseLayout, addPanel, placeByRail, removePanel, swapPanels, movePanelToNewColumn, movePanelAt,
  parseWeights, parseWidth, normalizeWeights, parseColFlex, normalizeColFlex,
  sanitizeZones, emptyZones, zoneOf, openPanelIn, togglePanelIn, closePanel,
  swapAcross, moveAcrossAt, moveAcrossToNewColumn, isZoneCollapsed, migrateZones, revealPanel,
  enforceZoneInvariant, homeOf, trackHome, parseHome, closePanelTo, evictForeign, replacePanelWith,
  markActiveSide, restoreOppositeIfEmpty,
  isTucked, tuckPanel, untuckPanel, parseKeyList, sortRail, reorderRail, mergeTuckDefaults,
  railSequence, COL_DEFAULT, COL_MIN, COL_MAX, WS_DEFAULT_TUCKED, forgetPluginKeys, hasPluginKeys,
  type PanelZones,
} from '../../pages/workspace/panelStackState';
import {
  CHAT_KEYS, PANEL_KEYS, RAIL_GROUPS, WORKSPACE_KEYS,
  isPanelKey, isPluginPanelKey, keyAllowed, panelHome, panelMeta, panelMetaResolved, pluginPanelKey,
} from '../../pages/workspace/panelCatalog';

// Компактный конструктор пары зон: остальные поля берутся дефолтные
function zones(left: string[][], right: string[][]): PanelZones {
  return sanitizeZones({ left: { layout: left }, right: { layout: right } });
}

// Первая группа рельсы (содержимое проекта) целиком — reorderRail переставляет
// кнопку только внутри своей группы и ждёт её ПОЛНЫЙ состав
const PROJECT_GROUP = RAIL_GROUPS[0];

describe('sanitizeLayout', () => {
  it('мусор даёт пустую раскладку', () => {
    expect(sanitizeLayout(null)).toEqual([]);
    expect(sanitizeLayout('строка')).toEqual([]);
    expect(sanitizeLayout([1, 'x'])).toEqual([]);
  });

  it('фильтрует неизвестные ключи, дубли и пустые колонки', () => {
    expect(sanitizeLayout([['plan', 'мусор'], [], ['files', 'plan']])).toEqual([['plan'], ['files']]);
  });
});

describe('parseLayout', () => {
  it('без сохранённого — пусто', () => {
    expect(parseLayout(null, null)).toEqual([]);
  });

  it('читает явную раскладку колонок (в т.ч. несимметричную 1+2)', () => {
    expect(parseLayout('[["plan"],["files","tasks"]]', null)).toEqual([['plan'], ['files', 'tasks']]);
  });

  it('мигрирует старый плоский список по две на колонку', () => {
    expect(parseLayout(null, '["files","tasks","team"]')).toEqual([['files', 'tasks'], ['team']]);
  });

  it('битый layout при живом legacy — миграция', () => {
    expect(parseLayout('оборванный{', '["plan"]')).toEqual([['plan']]);
  });
});

describe('addPanel — дефолтная расстановка', () => {
  it('1-я во всю высоту, 2-я вниз, 3-я вправо, 4-я вниз третьей', () => {
    let l = addPanel([], 'plan');
    expect(l).toEqual([['plan']]);
    l = addPanel(l, 'files');
    expect(l).toEqual([['plan', 'files']]);
    l = addPanel(l, 'tasks');
    expect(l).toEqual([['plan', 'files'], ['tasks']]);
    l = addPanel(l, 'team');
    expect(l).toEqual([['plan', 'files'], ['tasks', 'team']]);
  });

  it('уже открытая панель не дублируется', () => {
    expect(addPanel([['plan']], 'plan')).toEqual([['plan']]);
  });

  it('левая зона: новая колонка рождается у рельсы (в начало), прежние отъезжают к центру', () => {
    let l = addPanel([], 'plan', 'left');
    expect(l).toEqual([['plan']]);
    l = addPanel(l, 'files', 'left');
    expect(l).toEqual([['plan', 'files']]);
    // третья не в конец (это был бы центр), а новой колонкой у рельсы — в начало
    l = addPanel(l, 'tasks', 'left');
    expect(l).toEqual([['tasks'], ['plan', 'files']]);
  });

});

describe('placeByRail — панель встаёт по порядку кнопок рельсы', () => {
  // Порядок кнопок столбца сверху вниз
  const seq = ['plan', 'files', 'tasks', 'team'] as const;
  const place = (layout: string[][], k: string, side: 'left' | 'right' = 'right', cap = 4) =>
    placeByRail(layout as never, k as never, side, cap, seq as never);

  it('встаёт в СЕРЕДИНУ колонки — между кнопками, что выше и ниже её в рельсе', () => {
    // plan(0) и tasks(2) открыты, открываем files(1) — его место между ними
    const r = place([['plan', 'tasks']], 'files');
    expect(r.layout).toEqual([['plan', 'files', 'tasks']]);
    expect(r).toMatchObject({ ci: 0, ri: 1, newColumn: false });
  });

  it('самая верхняя кнопка встаёт первой, самая нижняя — последней', () => {
    expect(place([['files', 'tasks']], 'plan').layout).toEqual([['plan', 'files', 'tasks']]);
    expect(place([['plan', 'files']], 'team').layout).toEqual([['plan', 'files', 'team']]);
  });

  it('колонка не отсортирована (перетащили руками) — место по числу панелей выше в рельсе', () => {
    // В колонке порядок team(3), plan(0). У files(1) выше по рельсе только plan —
    // значит место одно: после первой панели, а не «перед первой, что ниже».
    const r = place([['team', 'plan']], 'files');
    expect(r.layout).toEqual([['team', 'files', 'plan']]);
    expect(r.ri).toBe(1);
  });

  it('пустая зона — первая колонка', () => {
    expect(place([], 'files')).toMatchObject({ layout: [['files']], ci: 0, ri: 0, newColumn: true });
  });

  it('колонка полна — новая панель заводит колонку У РЕЛЬСЫ, прежние отъезжают к центру', () => {
    // cap 2, колонка у рельсы забита; открываем files — он НЕ втискивается между
    // plan и tasks, а встаёт своей колонкой у рельсы (у правой зоны — конец массива)
    const r = placeByRail([['plan', 'tasks']] as never, 'files' as never, 'right', 2, seq as never);
    expect(r.layout).toEqual([['plan', 'tasks'], ['files']]);
    expect(r).toMatchObject({ ci: 1, ri: 0, newColumn: true });
  });

  it('у левой зоны новая колонка зеркальна — тоже у рельсы, в начало', () => {
    const r = placeByRail([['plan', 'tasks']] as never, 'files' as never, 'left', 2, seq as never);
    expect(r.layout).toEqual([['files'], ['plan', 'tasks']]);
    expect(r).toMatchObject({ ci: 0, ri: 0, newColumn: true });
  });

  it('уже открытые панели не перетасовываются: полная колонка остаётся как была', () => {
    // Ни одна панель не покидает свою колонку — даже та, что ниже новой по рельсе
    const before = [['team'], ['plan', 'tasks']];
    const r = placeByRail(before as never, 'files' as never, 'right', 2, seq as never);
    expect(r.layout).toEqual([['team'], ['plan', 'tasks'], ['files']]);
    // исходная раскладка не тронута (чистая функция)
    expect(before).toEqual([['team'], ['plan', 'tasks']]);
  });

  it('по одной панели на колонку — каждая следующая заводит колонку у рельсы', () => {
    const r = placeByRail([['tasks'], ['plan']] as never, 'files' as never, 'right', 1, seq as never);
    expect(r.layout).toEqual([['tasks'], ['plan'], ['files']]);
    expect(r).toMatchObject({ ci: 2, ri: 0, newColumn: true });
  });

  it('панель уже открыта — addPanel не дублирует её даже с порядком кнопок', () => {
    expect(addPanel([['plan']] as never, 'plan' as never, 'right', 4, seq as never)).toEqual([['plan']]);
  });

  it('addPanel без порядка кнопок кладёт в конец колонки у рельсы', () => {
    // Без railSeq сравнивать ранги не с чем — панель просто дописывается
    expect(addPanel([['tasks']] as never, 'plan' as never)).toEqual([['tasks', 'plan']]);
  });
});

describe('removePanel', () => {
  it('удаляет панель и схлопывает опустевшую колонку', () => {
    expect(removePanel([['plan', 'files'], ['tasks']], 'tasks')).toEqual([['plan', 'files']]);
    expect(removePanel([['plan'], ['files']], 'plan')).toEqual([['files']]);
  });
});

describe('swapPanels — дроп панели на панель', () => {
  it('меняет местами панели из разных колонок, раскладку не трогает', () => {
    // [plan, files] [tasks] → тащим files на tasks → [plan, tasks] [files]
    expect(swapPanels([['plan', 'files'], ['tasks']], 'files', 'tasks'))
      .toEqual([['plan', 'tasks'], ['files']]);
  });

  it('форма колонок сохраняется (2+2 остаётся 2+2)', () => {
    // [plan, files] [tasks, team] → тащим files на team → [plan, team] [tasks, files]
    expect(swapPanels([['plan', 'files'], ['tasks', 'team']], 'files', 'team'))
      .toEqual([['plan', 'team'], ['tasks', 'files']]);
  });

  it('обмен внутри одной колонки меняет порядок', () => {
    expect(swapPanels([['plan', 'files']], 'files', 'plan')).toEqual([['files', 'plan']]);
  });

  it('обмен симметричен (порядок аргументов не важен)', () => {
    const l = [['plan', 'files'], ['tasks']] as Parameters<typeof swapPanels>[0];
    expect(swapPanels(l, 'files', 'tasks')).toEqual(swapPanels(l, 'tasks', 'files'));
  });

  it('неизвестные ключи и a===b — без изменений', () => {
    const l = [['plan'], ['files']] as Parameters<typeof swapPanels>[0];
    expect(swapPanels(l, 'plan', 'plan')).toEqual(l);
    expect(swapPanels(l, 'tasks', 'plan')).toEqual(l);
  });
});

describe('movePanelToNewColumn — дроп в разделитель', () => {
  it('выносит панель в новую колонку на позицию разделителя', () => {
    // [plan, files] [tasks] → files в разделитель перед первой колонкой
    expect(movePanelToNewColumn([['plan', 'files'], ['tasks']], 'files', 0))
      .toEqual([['files'], ['plan'], ['tasks']]);
    // → files в разделитель между колонками
    expect(movePanelToNewColumn([['plan', 'files'], ['tasks']], 'files', 1))
      .toEqual([['plan'], ['files'], ['tasks']]);
    // → files правее последней
    expect(movePanelToNewColumn([['plan', 'files'], ['tasks']], 'files', 2))
      .toEqual([['plan'], ['tasks'], ['files']]);
  });

  it('единственная панель колонки: опустевшая колонка схлопывается без сдвига цели', () => {
    // [plan] [files] → plan правее последней → [files] [plan]
    expect(movePanelToNewColumn([['plan'], ['files']], 'plan', 2))
      .toEqual([['files'], ['plan']]);
  });

  it('индекс клампится, неизвестный ключ — без изменений', () => {
    expect(movePanelToNewColumn([['plan']], 'plan', 99)).toEqual([['plan']]);
    const l = [['plan']] as Parameters<typeof movePanelToNewColumn>[0];
    expect(movePanelToNewColumn(l, 'files', 0)).toEqual(l);
  });
});

describe('movePanelAt — горизонтальный плейсхолдер', () => {
  it('вставляет над первой панелью и под последней панелью колонки', () => {
    // [plan, files] [tasks] → tasks над plan → [tasks, plan, files]
    expect(movePanelAt([['plan', 'files'], ['tasks']], 'tasks', 0, 0))
      .toEqual([['tasks', 'plan', 'files']]);
    // → tasks под files → [plan, files, tasks]
    expect(movePanelAt([['plan', 'files'], ['tasks']], 'tasks', 0, 2))
      .toEqual([['plan', 'files', 'tasks']]);
  });

  it('перенос внутри колонки вниз учитывает сдвиг после удаления', () => {
    // [plan, files, tasks] → plan в позицию под files (rowIdx=2 до удаления)
    expect(movePanelAt([['plan', 'files', 'tasks']], 'plan', 0, 2))
      .toEqual([['files', 'plan', 'tasks']]);
  });

  it('невалидная колонка или неизвестный ключ — без изменений', () => {
    const l = [['plan']] as Parameters<typeof movePanelAt>[0];
    expect(movePanelAt(l, 'plan', 5, 0)).toEqual(l);
    expect(movePanelAt(l, 'files', 0, 0)).toEqual(l);
  });
});

describe('parseWeights', () => {
  it('null и мусор дают пустой объект', () => {
    expect(parseWeights(null)).toEqual({});
    expect(parseWeights('оборванный{')).toEqual({});
    expect(parseWeights('[1,2]')).toEqual({});
  });

  it('отбрасывает неизвестные ключи, NaN/Infinity и вырожденно малые веса', () => {
    const raw = JSON.stringify({ plan: 1.5, tasks: 0.01, files: 'x', team: null, мусор: 2 });
    expect(parseWeights(raw)).toEqual({ plan: 1.5 });
  });
});

describe('parseColFlex / normalizeColFlex — доли ширины колонок', () => {
  it('parseColFlex: мусор и неположительные заменяются на 1, не-массив пуст', () => {
    expect(parseColFlex([1.5, 'x', -2, 0.5])).toEqual([1.5, 1, 1, 0.5]);
    expect(parseColFlex(null)).toEqual([]);
    expect(parseColFlex({})).toEqual([]);
  });

  it('normalizeColFlex: одна колонка — пусто (делить нечего)', () => {
    expect(normalizeColFlex(1, [2])).toEqual([]);
    expect(normalizeColFlex(0, [])).toEqual([]);
  });

  it('normalizeColFlex: длину приводит к числу колонок, сумму — к нему же', () => {
    // две колонки, доли 1 и 3 → сумма 4, нормируем к 2: [0.5, 1.5]
    expect(normalizeColFlex(2, [1, 3])).toEqual([0.5, 1.5]);
    // недостающие добираются 1, лишние отрезаются
    expect(normalizeColFlex(2, [3])).toEqual([1.5, 0.5]);
    expect(normalizeColFlex(2, [1, 1, 5])).toEqual([1, 1]);
  });

  it('переживает сериализацию: sanitizeZones приводит colFlex к числу колонок', () => {
    const saved = { ...zones([['chats'], ['files']], []), left: { layout: [['chats'], ['files']], colFlex: [1, 3] } };
    const restored = sanitizeZones(JSON.parse(JSON.stringify(saved)));
    expect(restored.left.colFlex).toEqual([0.5, 1.5]);
  });
});

describe('parseWidth', () => {
  it('мусор → дефолт, значения клампятся в COL_MIN..COL_MAX', () => {
    expect(parseWidth(null)).toBe(COL_DEFAULT);
    expect(parseWidth('abc')).toBe(COL_DEFAULT);
    expect(parseWidth('100')).toBe(COL_MIN);
    expect(parseWidth('9000')).toBe(COL_MAX);
    expect(parseWidth('400')).toBe(400);
  });
});

describe('sanitizeZones — инвариант «панель в одной зоне»', () => {
  it('дубль между зонами остаётся справа (там настоящий контент)', () => {
    const z = zones([['chats', 'files']], [['files', 'tasks']]);
    expect(z.left.layout).toEqual([['chats']]);
    expect(z.right.layout).toEqual([['files', 'tasks']]);
  });

  it('мусор даёт пустые зоны с дефолтами', () => {
    const z = sanitizeZones('ерунда');
    expect(z).toEqual(emptyZones());
    expect(z.right.width).toBe(COL_DEFAULT);
    expect(z.right.mode).toBe('multi');
  });
});

describe('zoneOf / openPanelIn / togglePanelIn', () => {
  it('открытие панели в другой зоне — это перенос, а не копия', () => {
    const z = openPanelIn(zones([['chats']], [['files']]), 'left', 'files');
    expect(zoneOf(z, 'files')).toBe('left');
    expect(z.right.layout).toEqual([]);
    expect(z.left.layout).toEqual([['chats', 'files']]);
  });

  it('клик по иконке своей зоны закрывает, чужой — забирает к себе', () => {
    const base = zones([['chats']], [['files']]);
    expect(togglePanelIn(base, 'left', 'chats').left.layout).toEqual([]);
    expect(zoneOf(togglePanelIn(base, 'left', 'files'), 'files')).toBe('left');
  });

  it('в solo-зоне открытие вытесняет прежнюю панель', () => {
    const base = sanitizeZones({ left: { layout: [['chats']], mode: 'solo' }, right: { layout: [['files']] } });
    const z = openPanelIn(base, 'left', 'files');
    expect(z.left.layout).toEqual([['files']]);
    expect(z.right.layout).toEqual([]);
  });

  it('закрытие убирает панель из любой зоны', () => {
    expect(closePanel(zones([['chats']], [['files']]), 'files').right.layout).toEqual([]);
    expect(zoneOf(closePanel(zones([['chats']], []), 'chats'), 'chats')).toBeNull();
  });
});

describe('swapAcross — дроп панели на панель через границу зон', () => {
  it('панели меняются зонами, форма раскладок сохраняется', () => {
    const z = swapAcross(zones([['chats']], [['files', 'tasks']]), 'chats', 'tasks');
    expect(z.left.layout).toEqual([['tasks']]);
    expect(z.right.layout).toEqual([['files', 'chats']]);
  });

  it('внутри одной зоны работает как обычный swap', () => {
    const z = swapAcross(zones([], [['files', 'tasks']]), 'files', 'tasks');
    expect(z.right.layout).toEqual([['tasks', 'files']]);
  });

  it('закрытая панель и a===b — без изменений', () => {
    const base = zones([['chats']], [['files']]);
    expect(swapAcross(base, 'chats', 'graph')).toEqual(base);
    expect(swapAcross(base, 'chats', 'chats')).toEqual(base);
  });
});

describe('replacePanelWith — дроп кнопки из рельсы на открытую панель', () => {
  it('гость встаёт в слот хозяина, хозяин закрывается и оставляет кнопку в своей зоне', () => {
    const z = trackHome(replacePanelWith(zones([['chats']], [['files', 'tasks']]), 'changes', 'files'));
    expect(z.right.layout).toEqual([['changes', 'tasks']]);
    expect(zoneOf(z, 'files')).toBeNull();
    expect(homeOf(z, 'files')).toBe('right');
    // соседей замена не касается
    expect(z.left.layout).toEqual([['chats']]);
  });

  it('замещение в solo-зоне не плодит вторую панель', () => {
    const base = sanitizeZones({ left: { layout: [['chats']] }, right: { layout: [['files']], mode: 'solo' } });
    const z = replacePanelWith(base, 'tasks', 'files');
    expect(z.right.layout).toEqual([['tasks']]);
  });

  it('гость из соседней зоны уходит из неё (панель ровно в одной зоне)', () => {
    const z = replacePanelWith(zones([['chats']], [['files']]), 'chats', 'files');
    expect(z.left.layout).toEqual([]);
    expect(z.right.layout).toEqual([['chats']]);
  });

  it('закрытый хозяин и guest===host — без изменений', () => {
    const base = zones([['chats']], [['files']]);
    expect(replacePanelWith(base, 'tasks', 'graph')).toEqual(base);
    expect(replacePanelWith(base, 'files', 'files')).toEqual(base);
  });
});

describe('moveAcrossAt / moveAcrossToNewColumn — дроп в направляющие чужой зоны', () => {
  it('вставляет панель из другой зоны в указанную колонку и строку', () => {
    const z = moveAcrossAt(zones([['chats']], [['files', 'tasks']]), 'chats', 'right', 0, 1);
    expect(z.left.layout).toEqual([]);
    expect(z.right.layout).toEqual([['files', 'chats', 'tasks']]);
  });

  it('пустая зона принимает панель первой колонкой', () => {
    const z = moveAcrossAt(zones([], [['files']]), 'files', 'left', 0, 0);
    expect(z.left.layout).toEqual([['files']]);
    expect(z.right.layout).toEqual([]);
  });

  it('выносит панель из другой зоны в новую колонку на позицию разделителя', () => {
    const z = moveAcrossToNewColumn(zones([['chats']], [['files'], ['tasks']]), 'chats', 'right', 1);
    expect(z.right.layout).toEqual([['files'], ['chats'], ['tasks']]);
    expect(z.left.layout).toEqual([]);
  });

  it('внутри своей зоны остаётся обычной перестановкой', () => {
    const z = moveAcrossAt(zones([], [['files', 'tasks']]), 'tasks', 'right', 0, 0);
    expect(z.right.layout).toEqual([['tasks', 'files']]);
  });

  it('закрытая панель открывается ровно там, куда её бросили', () => {
    // Иконку тащат из рельсы: панель не лежит ни в одной зоне, и дроп в
    // направляющую — это её открытие в выбранном месте, а не перенос
    const z = moveAcrossAt(zones([['chats']], [['files', 'tasks']]), 'changes', 'right', 0, 1);
    expect(z.right.layout).toEqual([['files', 'changes', 'tasks']]);
    expect(z.left.layout).toEqual([['chats']]);
  });

  it('дроп закрытой панели в разделитель открывает её новой колонкой', () => {
    const z = moveAcrossToNewColumn(zones([], [['files']]), 'tasks', 'right', 0);
    expect(z.right.layout).toEqual([['tasks'], ['files']]);
  });

  it('пустая зона принимает закрытую панель первой колонкой', () => {
    const z = moveAcrossAt(zones([['chats']], []), 'files', 'right', 0, 0);
    expect(z.right.layout).toEqual([['files']]);
  });

  it('зона в режиме одной панели меняет свою панель на гостя', () => {
    const base = sanitizeZones({ left: { layout: [['chats']] }, right: { layout: [['files']], mode: 'solo' } });
    const z = moveAcrossAt(base, 'chats', 'right', 0, 0);
    expect(z.right.layout).toEqual([['chats']]);
    expect(z.left.layout).toEqual([]);
  });

  it('дроп в разделитель solo-зоны тоже не плодит вторую панель', () => {
    const base = sanitizeZones({ left: { layout: [['chats']] }, right: { layout: [['files']], mode: 'solo' } });
    const z = moveAcrossToNewColumn(base, 'chats', 'right', 0);
    expect(z.right.layout).toEqual([['chats']]);
  });
});

// Перенос панели на противоположную сторону (кнопка в плашке рельсы и спутник
// строки ящика). Сам moveTo живёт в хуке стора, но состоит из этих трёх ветвей —
// они и фиксируются: открытая переезжает открытой, закрытая уводит только кнопку,
// спрятанная остаётся спрятанной, но уже в чужом ящике.
describe('перенос панели в противоположную зону', () => {
  it('открытая переезжает открытой и уходит из прежней зоны', () => {
    const z = openPanelIn(zones([['chats']], [['tasks']]), 'left', 'tasks');
    expect(zoneOf(z, 'tasks')).toBe('left');
    expect(z.right.layout).toEqual([]);
  });

  it('закрытая уводит на другую сторону только свою кнопку', () => {
    const base = trackHome(zones([['chats']], [['tasks']]));
    const closed = trackHome(closePanel(base, 'tasks'));
    const z = closePanelTo(closed, 'left', 'tasks');
    expect(zoneOf(z, 'tasks')).toBeNull();
    expect(homeOf(z, 'tasks')).toBe('left');
  });

  it('спрятанная остаётся спрятанной, но в ящике другой рельсы', () => {
    const base = tuckPanel(zones([['chats']], [['tasks']]), 'right', 'tasks');
    expect(isTucked(base, 'tasks')).toBe(true);
    const z = tuckPanel(base, 'left', 'tasks');
    expect(isTucked(z, 'tasks')).toBe(true);
    expect(homeOf(z, 'tasks')).toBe('left');
    // дубля в списке спрятанных перенос не плодит
    expect(z.tucked.filter(k => k === 'tasks')).toHaveLength(1);
  });
});

describe('homeOf / trackHome — иконка закрытой панели', () => {
  it('до первого открытия берётся домашняя зона из реестра', () => {
    expect(homeOf(emptyZones(), 'tasks')).toBe('right');
    expect(homeOf(emptyZones(), 'chats')).toBe('left');
  });

  it('панель, переехавшая в другую зону, остаётся её иконкой после закрытия', () => {
    const moved = trackHome(moveAcrossAt(zones([['chats']], [['tasks']]), 'tasks', 'left', 0, 1));
    expect(homeOf(moved, 'tasks')).toBe('left');
    // закрытие привязку не сбрасывает — иконка ждёт там, где панель лежала
    const closed = trackHome(closePanel(moved, 'tasks'));
    expect(zoneOf(closed, 'tasks')).toBeNull();
    expect(homeOf(closed, 'tasks')).toBe('left');
  });

  it('спрятанные «свернуть все» панели тоже держат свою зону', () => {
    const z = trackHome(sanitizeZones({ left: { layout: [], stash: [['tasks']] }, right: { layout: [] } }));
    expect(homeOf(z, 'tasks')).toBe('left');
  });

  it('внешний запрос открывает панель там, где её закрыли', () => {
    const moved = trackHome(moveAcrossAt(zones([['chats']], [['changes']]), 'changes', 'left', 0, 1));
    const r = revealPanel(trackHome(closePanel(moved, 'changes')), 'changes');
    expect(r.wasOpen).toBe(false);
    expect(zoneOf(r.zones, 'changes')).toBe('left');
  });

  it('дроп на рельсу закрывает панель и кладёт её иконку в эту зону', () => {
    // «Задачи» открыты справа, бросили на ЛЕВУЮ рельсу: панель закрылась, а её
    // кнопка ждёт слева — там, куда бросили
    const z = closePanelTo(zones([['chats']], [['tasks']]), 'left', 'tasks');
    expect(zoneOf(z, 'tasks')).toBeNull();
    expect(homeOf(z, 'tasks')).toBe('left');
    expect(z.left.layout).toEqual([['chats']]);
  });

  it('дроп КНОПКИ на чужую рельсу переносит только иконку — панель остаётся закрытой', () => {
    // «Изменения» нигде не открыты, их кнопку перетащили с правой рельсы на левую:
    // открывать панель не нужно, меняется только сторона, где живёт кнопка
    const base = zones([['chats']], [['tasks']]);
    expect(homeOf(base, 'changes')).toBe('right');
    const z = closePanelTo(base, 'left', 'changes');
    expect(zoneOf(z, 'changes')).toBeNull();
    expect(homeOf(z, 'changes')).toBe('left');
    // раскладки обеих зон нетронуты
    expect(z.left.layout).toEqual([['chats']]);
    expect(z.right.layout).toEqual([['tasks']]);
  });

  it('дроп кнопки на чужую рельсу вынимает панель из свёрнутого набора', () => {
    // Левая зона свёрнута кнопкой «Свернуть все», «Оглавление» осталось в её stash.
    // Кнопку бросили на ПРАВУЮ рельсу: без вычистки stash завершающий trackHome
    // перечитывал бы его и возвращал дом обратно налево — снаружи это выглядело
    // как «кнопка не переезжает вовсе».
    const base = sanitizeZones({ left: { layout: [], stash: [['chats', 'toc']] }, right: { layout: [] } });
    const z = trackHome(closePanelTo(base, 'right', 'toc'));
    expect(homeOf(z, 'toc')).toBe('right');
    // разворачивание левой зоны вернёт только то, что в ней осталось
    expect(z.left.stash).toEqual([['chats']]);
  });

  it('возврат кнопки из ящика тоже вынимает панель из свёрнутого набора', () => {
    const base = sanitizeZones({
      left: { layout: [], stash: [['toc']] }, right: { layout: [] }, tucked: ['toc'],
    });
    const z = trackHome(untuckPanel(base, 'right', 'toc'));
    expect(isTucked(z, 'toc')).toBe(false);
    expect(homeOf(z, 'toc')).toBe('right');
    expect(z.left.stash).toEqual([]);
  });

  it('parseHome отбрасывает мусор и переводит упразднённые ключи', () => {
    expect(parseHome({ tasks: 'left', personas: 'right', files: 'up', junk: 'left' }))
      .toEqual({ tasks: 'left', team: 'right' });
    expect(parseHome(null)).toEqual({});
    expect(parseHome(['tasks'])).toEqual({});
  });

  it('переживает сериализацию состояния', () => {
    const saved = trackHome(moveAcrossAt(zones([['chats']], [['tasks']]), 'tasks', 'left', 0, 1));
    const restored = sanitizeZones(JSON.parse(JSON.stringify(saved)));
    expect(homeOf(restored, 'tasks')).toBe('left');
  });
});

describe('tuckPanel / untuckPanel — ящик рельсы («…»)', () => {
  it('прячет кнопку и ЗАКРЫВАЕТ панель, приписывая её к зоне ящика', () => {
    // «Задачи» открыты справа, их кнопку бросили в ящик ЛЕВОЙ рельсы
    const z = tuckPanel(zones([['chats']], [['tasks']]), 'left', 'tasks');
    expect(isTucked(z, 'tasks')).toBe(true);
    expect(zoneOf(z, 'tasks')).toBeNull();
    expect(homeOf(z, 'tasks')).toBe('left');
    expect(z.right.layout).toEqual([]);
  });

  it('повторное прятанье не плодит дубль в списке', () => {
    const once = tuckPanel(zones([], [['tasks']]), 'right', 'tasks');
    const twice = tuckPanel(once, 'right', 'tasks');
    expect(twice.tucked).toEqual(['tasks']);
  });

  it('возврат убирает кнопку из ящика и кладёт её в ту рельсу, куда бросили', () => {
    const tucked = tuckPanel(zones([['chats']], []), 'right', 'changes');
    const back = untuckPanel(tucked, 'left', 'changes');
    expect(isTucked(back, 'changes')).toBe(false);
    expect(homeOf(back, 'changes')).toBe('left');
    // возвращают КНОПКУ, а не панель — раскладка не трогается
    expect(zoneOf(back, 'changes')).toBeNull();
    expect(back.left.layout).toEqual([['chats']]);
  });

  it('parseKeyList отбрасывает мусор, дубли и переводит упразднённые ключи', () => {
    expect(parseKeyList(['tasks', 'personas', 'мусор', 'tasks', 7])).toEqual(['tasks', 'team']);
    expect(parseKeyList(null)).toEqual([]);
    expect(parseKeyList({ tasks: true })).toEqual([]);
  });

  it('переживает сериализацию состояния', () => {
    const saved = tuckPanel(zones([['chats']], [['tasks']]), 'right', 'tasks');
    const restored = sanitizeZones(JSON.parse(JSON.stringify(saved)));
    expect(isTucked(restored, 'tasks')).toBe(true);
    expect(homeOf(restored, 'tasks')).toBe('right');
  });
});

describe('mergeTuckDefaults — разовая укладка редких кнопок в ящик', () => {
  const WANT = ['graph', 'knowledge', 'skills', 'terminal', 'preview'] as const;

  it('первый запуск: все кнопки уезжают в ящик и отмечаются в applied', () => {
    const r = mergeTuckDefaults([], WANT, []);
    expect(r.changed).toBe(true);
    expect(r.tucked).toEqual([...WANT]);
    expect(r.applied).toEqual([...WANT]);
  });

  it('существующий пользователь: ящик пополняется, свои спрятанные кнопки целы', () => {
    const r = mergeTuckDefaults(['tasks'], WANT, []);
    expect(r.tucked).toEqual(['tasks', ...WANT]);
  });

  it('повторный запуск ничего не трогает', () => {
    const r = mergeTuckDefaults([...WANT], WANT, [...WANT]);
    expect(r.changed).toBe(false);
    expect(r.tucked).toEqual([...WANT]);
  });

  // Главная защита: человек достал кнопку из ящика — она обязана там и остаться.
  // Без applied миграция утаскивала бы её обратно на каждом запуске.
  it('кнопку, возвращённую в столбец, обратно в ящик не уводит', () => {
    const afterUntuck = ['graph', 'knowledge', 'skills', 'preview'] as const; // terminal достали
    const r = mergeTuckDefaults(afterUntuck, WANT, [...WANT]);
    expect(r.changed).toBe(false);
    expect(r.tucked).not.toContain('terminal');
  });

  // Набор defaultTucked со временем пополняется — новая кнопка обязана доехать до
  // тех, кто прошлую волну уже прошёл, не тронув разобранные ими старые
  it('новая кнопка в наборе доезжает до старожилов один раз', () => {
    const r = mergeTuckDefaults(['graph'], [...WANT, 'toc'], [...WANT]);
    expect(r.changed).toBe(true);
    expect(r.tucked).toEqual(['graph', 'toc']);
    expect(r.applied).toEqual([...WANT, 'toc']);
  });

  it('дубль в ящике не плодится', () => {
    const r = mergeTuckDefaults(['graph'], ['graph'], []);
    expect(r.tucked).toEqual(['graph']);
  });

  // «Архитектура» переехала в ящик по умолчанию позже прошлых волн: проверяем на
  // настоящем наборе воркспейса, а не на укороченном WANT
  describe('кнопка «Архитектура» в наборе воркспейса', () => {
    const OLD_WAVE = WS_DEFAULT_TUCKED.filter(k => k !== 'arch');

    it('входит в defaultTucked воркспейса', () => {
      expect(WS_DEFAULT_TUCKED).toContain('arch');
    });

    it('новый пользователь: сразу в ящике', () => {
      const r = mergeTuckDefaults([], WS_DEFAULT_TUCKED, []);
      expect(r.tucked).toContain('arch');
    });

    it('старожил прошлой волны: уезжает в ящик один раз, разобранное им не трогаем', () => {
      const r = mergeTuckDefaults(['graph'], WS_DEFAULT_TUCKED, OLD_WAVE);
      expect(r.changed).toBe(true);
      expect(r.tucked).toEqual(['graph', 'arch']);
      expect(r.applied).toContain('arch');
    });

    it('достали из ящика — повторно не прячется', () => {
      const r = mergeTuckDefaults(['graph'], WS_DEFAULT_TUCKED, [...WS_DEFAULT_TUCKED]);
      expect(r.changed).toBe(false);
      expect(r.tucked).not.toContain('arch');
    });
  });
});

describe('sortRail / reorderRail — порядок кнопок рельсы', () => {
  // Группа рельсы — набор ключей каталога; здесь берём её укороченный вид,
  // чтобы тесты не зависели от состава PROJECT_KEYS
  const GROUP = ['files', 'docs', 'changes', 'tasks'] as const;

  it('без сохранённого порядка группа идёт как есть (каталожная очерёдность)', () => {
    expect(sortRail([], GROUP)).toEqual(['files', 'docs', 'changes', 'tasks']);
  });

  it('ключи вне сохранённого порядка уходят в ХВОСТ, сохраняя каталожную очерёдность', () => {
    // Порядок задавали, когда «Документации» ещё не было: она встаёт последней,
    // а не туда, где стоит в реестре
    expect(sortRail(['tasks', 'files', 'changes'], GROUP)).toEqual(['tasks', 'files', 'changes', 'docs']);
  });

  it('перестановка материализует ВСЮ группу, а не один сдвинутый ключ', () => {
    const z = reorderRail(emptyZones(), GROUP, 'tasks', 'files');
    expect(z.railOrder).toEqual(['tasks', 'files', 'docs', 'changes']);
    expect(sortRail(z.railOrder, GROUP)).toEqual(['tasks', 'files', 'docs', 'changes']);
  });

  it('before=null отправляет кнопку в конец группы', () => {
    const z = reorderRail(emptyZones(), GROUP, 'files', null);
    expect(sortRail(z.railOrder, GROUP)).toEqual(['docs', 'changes', 'tasks', 'files']);
  });

  it('порядок, дающий ту же очерёдность, состояние не меняет', () => {
    const base = emptyZones();
    // «Файлы» и так стоят перед «Документацией» — писать нечего
    expect(reorderRail(base, GROUP, 'files', 'docs')).toBe(base);
    // Ключ не из этой группы и дроп на себя — тоже
    expect(reorderRail(base, GROUP, 'plan', 'files')).toBe(base);
    expect(reorderRail(base, GROUP, 'files', 'files')).toBe(base);
  });

  it('перестановка в одной группе не трогает порядок другой', () => {
    const SESSION = ['plan', 'agents', 'context'] as const;
    const withSession = reorderRail(emptyZones(), SESSION, 'context', 'plan');
    const both = reorderRail(withSession, GROUP, 'tasks', 'files');
    expect(sortRail(both.railOrder, SESSION)).toEqual(['context', 'plan', 'agents']);
    expect(sortRail(both.railOrder, GROUP)).toEqual(['tasks', 'files', 'docs', 'changes']);
  });

  it('кнопка, закрытая в другой зоне или спрятанная в ящик, места в группе не теряет', () => {
    // Место задаётся СОСЕДОМ, а не индексом: «Изменения» лежат в ящике и в столбце
    // их не видно, но в порядке группы они остаются между «Документацией» и «Задачами»
    const base = sanitizeZones({ left: { layout: [] }, right: { layout: [] }, tucked: ['changes'] });
    const z = reorderRail(base, GROUP, 'tasks', 'docs');
    expect(sortRail(z.railOrder, GROUP)).toEqual(['files', 'tasks', 'docs', 'changes']);
  });

  it('переживает сериализацию состояния', () => {
    const saved = reorderRail(zones([['chats']], [['tasks']]), GROUP, 'tasks', 'files');
    const restored = sanitizeZones(JSON.parse(JSON.stringify(saved)));
    expect(sortRail(restored.railOrder, GROUP)).toEqual(['tasks', 'files', 'docs', 'changes']);
  });

  it('порядок и переезд кнопки на чужую рельсу живут независимо', () => {
    const moved = closePanelTo(reorderRail(zones([['chats']], [['tasks']]), GROUP, 'tasks', 'files'), 'left', 'tasks');
    expect(homeOf(moved, 'tasks')).toBe('left');
    expect(sortRail(moved.railOrder, GROUP)).toEqual(['tasks', 'files', 'docs', 'changes']);
  });
});

describe('evictForeign — ремонт раскладки под набор экрана', () => {
  const SESSION = ['plan', 'agents', 'context'] as const;

  it('возвращает панель домой из зоны, где её некому нарисовать', () => {
    // «Чаты» уехали в правую зону раздела, где доступны только панели сессии:
    // там они невидимы, а слева считаются «лежащими в соседней зоне»
    const broken = trackHome(zones([], [['chats', 'plan']]));
    const fixed = evictForeign(broken, 'right', SESSION);
    expect(fixed).not.toBeNull();
    expect(fixed!.right.layout).toEqual([['plan']]);
    expect(zoneOf(fixed!, 'chats')).toBeNull();
    expect(homeOf(fixed!, 'chats')).toBe('left');
  });

  it('чистит и спрятанный «свернуть все» набор', () => {
    const broken = sanitizeZones({ left: { layout: [] }, right: { layout: [], stash: [['chats']] } });
    const fixed = evictForeign(trackHome(broken), 'right', SESSION);
    expect(fixed!.right.stash).toEqual([]);
    expect(homeOf(fixed!, 'chats')).toBe('left');
  });

  it('нечего выселять — null, чтобы не будить подписчиков', () => {
    expect(evictForeign(zones([['chats']], [['plan']]), 'right', SESSION)).toBeNull();
    expect(evictForeign(zones([['chats']], []), 'right', SESSION)).toBeNull();
  });
});

describe('isZoneCollapsed', () => {
  it('свёрнута = своих панелей нет, но спрятанный набор есть', () => {
    const z = sanitizeZones({ left: { layout: [], stash: [['chats']] }, right: { layout: [['files']] } });
    expect(isZoneCollapsed(z.left)).toBe(true);
    expect(isZoneCollapsed(z.right)).toBe(false);
    expect(isZoneCollapsed(emptyZones().left)).toBe(false);
  });
});

describe('enforceZoneInvariant — панель ровно в одном месте', () => {
  it('спрятанный набор не хранит панель, уехавшую в другую зону', () => {
    // Сценарий бага: свернули левую (chats ушёл в её stash), потом открыли chats
    // и перетащили направо. Разворачивание stash вернуло бы вторую копию.
    const z = enforceZoneInvariant(sanitizeZones({
      left: { layout: [], stash: [['chats']] },
      right: { layout: [['files', 'chats']] },
    }));
    expect(z.right.layout).toEqual([['files', 'chats']]);
    expect(z.left.stash).toEqual([]);
  });

  it('раскладка на экране сильнее спрятанного набора своей же зоны', () => {
    const z = enforceZoneInvariant(sanitizeZones({
      left: { layout: [['chats']], stash: [['chats', 'tasks']] },
      right: { layout: [] },
    }));
    expect(z.left.layout).toEqual([['chats']]);
    expect(z.left.stash).toEqual([['tasks']]);
  });

  it('дубль между раскладками зон остаётся справа', () => {
    const z = enforceZoneInvariant(sanitizeZones({
      left: { layout: [['chats', 'files']] },
      right: { layout: [['files']] },
    }));
    expect(z.right.layout).toEqual([['files']]);
    expect(z.left.layout).toEqual([['chats']]);
  });

  it('чистое состояние не меняется', () => {
    const z = sanitizeZones({ left: { layout: [['chats']] }, right: { layout: [['files']], stash: [['tasks']] } });
    expect(enforceZoneInvariant(z)).toEqual(z);
  });
});

describe('revealPanel — внешний запрос показать панель (git-бар)', () => {
  it('закрытая открывается в своей домашней зоне', () => {
    const r = revealPanel(emptyZones(), 'changes');
    expect(r.wasOpen).toBe(false);
    expect(zoneOf(r.zones, 'changes')).toBe('right');
    // «Чаты» дома слева — та же функция кладёт их в другую зону
    expect(zoneOf(revealPanel(emptyZones(), 'chats').zones, 'chats')).toBe('left');
  });

  it('уже открытую не двигает — ни в своей зоне, ни в чужой', () => {
    const дома = zones([], [['changes']]);
    expect(revealPanel(дома, 'changes')).toEqual({ zones: дома, wasOpen: true });
    // панель уехала в левую зону — её оставляют там, а не тащат обратно домой
    const переехала = zones([['changes']], []);
    expect(revealPanel(переехала, 'changes')).toEqual({ zones: переехала, wasOpen: true });
  });

  // Ниже — ФОЛБЭК-путь (домашняя зона не смонтирована): он обязан размещать по тому
  // же правилу рельсы, что и клик по кнопке. Обычно показ исполняет сама зона —
  // registerOpener, живая вместимость колонки.
  it('встаёт на своё место в колонке по порядку кнопок, а не в конец', () => {
    // Порядок рельсы: chats, files, changes, tasks… — «Изменения» выше «Задач»,
    // значит встают ПЕРЕД ними. Прежнее правило пушило панель в конец колонки.
    const r = revealPanel(zones([], [['tasks']]), 'changes');
    expect(r.zones.right.layout).toEqual([['changes', 'tasks']]);
  });

  it('колонка полна — новая растёт У РЕЛЬСЫ, как и по клику', () => {
    // Правая зона, вместимость фолбэка COL_CAP=2: колонка забита, значит changes
    // заводит свою колонку у рельсы — конец массива. Прежние панели не двигаются.
    const r = revealPanel(zones([], [['files', 'tasks']]), 'changes');
    expect(r.zones.right.layout).toEqual([['files', 'tasks'], ['changes']]);
  });

  it('порядок кнопок пользователя учитывается', () => {
    // Переставим changes ПОСЛЕ tasks в столбце — показ обязан положить панель уже
    // под задачами: правило читает railOrder, а не порядок реестра
    const base = reorderRail(zones([], [['tasks']]), PROJECT_GROUP, 'changes', null);
    expect(revealPanel(base, 'changes').zones.right.layout).toEqual([['tasks', 'changes']]);
  });
});

describe('railSequence — канонический порядок кнопок для фолбэка', () => {
  it('группы идут подряд: проектные, инструменты, контекст', () => {
    const seq = railSequence(emptyZones());
    expect(seq.indexOf('files')).toBeLessThan(seq.indexOf('terminal'));
    expect(seq.indexOf('terminal')).toBeLessThan(seq.indexOf('plan'));
    expect(seq.indexOf('plan')).toBeLessThan(seq.indexOf('toc'));
  });

  it('внутри группы действует пользовательский порядок', () => {
    const z = reorderRail(emptyZones(), PROJECT_GROUP, 'tasks', 'files');
    const seq = railSequence(z);
    expect(seq.indexOf('tasks')).toBeLessThan(seq.indexOf('files'));
    // граница групп при этом на месте: перестановка не выносит ключ из своей группы
    expect(seq.indexOf('tasks')).toBeLessThan(seq.indexOf('terminal'));
  });

  it('plugin:* в последовательности: открытая панель плагина получает ранг в первой группе (R-Gleb, minor 4)', () => {
    const K = 'plugin:acme/x:main';
    const z = zones([['chats']], [['files', K]]);
    const seq = railSequence(z);
    // ранг есть (не «самая нижняя»): индекс >= 0
    expect(seq.indexOf(K)).toBeGreaterThanOrEqual(0);
    // и она стоит в первой группе: ПОСЛЕ проектных ключей, ПЕРЕД инструментами
    expect(seq.indexOf(K)).toBeGreaterThan(seq.indexOf('files'));
    expect(seq.indexOf(K)).toBeLessThan(seq.indexOf('terminal'));
  });
});

describe('migrateZones — переезд со старых раздельных ключей', () => {
  const store = (data: Record<string, string>) => (k: string) => data[k] ?? null;

  it('переводит упразднённые ключи: personas → team, tools отбрасывается', () => {
    const z = migrateZones(store({
      'cc_ws_left_panels_layout': '[["chats","personas"],["tools"]]',
    }), 'ws');
    expect(z?.left.layout).toEqual([['chats', 'team']]);
  });

  it('дубль в обеих зонах остаётся справа', () => {
    const z = migrateZones(store({
      'cc_ws_panels_layout': '[["files","tasks"]]',
      'cc_ws_left_panels_layout': '[["chats","files"]]',
    }), 'ws');
    expect(z?.right.layout).toEqual([['files', 'tasks']]);
    expect(z?.left.layout).toEqual([['chats']]);
  });

  it('переносит режим, ширину и спрятанный набор каждой зоны отдельно', () => {
    const z = migrateZones(store({
      'cc_ws_panels_layout': '[["files"]]',
      'cc_ws_panels_width': '420',
      'cc_ws_panels_mode': 'solo',
      'cc_ws_left_panels_layout': '[]',
      'cc_ws_left_panels_width': '300',
      'cc_ws_left_panels_stash': '[["chats"]]',
    }), 'ws');
    expect(z?.right.width).toBe(420);
    expect(z?.right.mode).toBe('solo');
    expect(z?.left.width).toBe(300);
    expect(z?.left.stash).toEqual([['chats']]);
    expect(z?.left.mode).toBe('multi');
  });

  it('мигрирует совсем старый плоский список правой зоны', () => {
    const z = migrateZones(store({ 'cc_ws_panels_open': '["files","tasks","team"]' }), 'ws', 'cc_ws_panels_open');
    expect(z?.right.layout).toEqual([['files', 'tasks'], ['team']]);
  });

  it('без старых ключей возвращает null (значит применяется дефолт)', () => {
    expect(migrateZones(store({}), 'ws')).toBeNull();
  });
});

describe('normalizeWeights', () => {
  it('сумма весов открытых панелей = числу открытых', () => {
    const w = normalizeWeights(['plan', 'files'], { plan: 4, files: 4 });
    expect(w.plan).toBeCloseTo(1);
    expect(w.files).toBeCloseTo(1);
  });

  it('пропорции сохраняются, панели без веса получают 1 до нормировки', () => {
    const w = normalizeWeights(['plan', 'files'], { plan: 3 });
    // до нормировки: plan=3, files=1 → сумма 4, фактор 2/4
    expect(w.plan).toBeCloseTo(1.5);
    expect(w.files).toBeCloseTo(0.5);
  });

  it('веса закрытых панелей не трогает (вернутся с прежней долей)', () => {
    const w = normalizeWeights(['plan'], { plan: 2, terminal: 0.7 });
    expect(w.terminal).toBeCloseTo(0.7);
    expect(w.plan).toBeCloseTo(1);
  });
});

// Эксклюзив боковых сторон на планшете: открытие панели в зоне сворачивает
// противоположную в stash. Логика изолирована в чистой markActiveSide — здесь
// проверяем её и обнуление runtime-полей при чтении из localStorage.
describe('markActiveSide', () => {
  it('без exclusive — только activeSide, раскладку не трогает', () => {
    const z = zones([['chats']], [['files']]);
    const r = markActiveSide(z, 'right');
    expect(r.activeSide).toBe('right');
    expect(r.left.layout).toEqual([['chats']]);    // левая не свернулась
    expect(r.right.layout).toEqual([['files']]);   // правая не тронута
  });

  it('при exclusive сворачивает противоположную сторону в stash', () => {
    const z = { ...zones([['chats']], [['files', 'tasks']]), exclusive: true };
    const r = markActiveSide(z, 'right');
    expect(r.activeSide).toBe('right');
    expect(r.left.layout).toEqual([]);                   // левая свернулась
    expect(r.left.stash).toEqual([['chats']]);           // набор помнится
    expect(r.right.layout).toEqual([['files', 'tasks']]); // правая цела
  });

  it('при exclusive разворачивает stash активной стороны (возврат набора)', () => {
    const base = zones([], [['files']]);
    // левая была свёрнута в stash вручную
    const z = { ...base, exclusive: true, left: { ...base.left, layout: [], stash: [['chats']] } };
    const r = markActiveSide(z, 'left');
    expect(r.left.layout).toEqual([['chats']]);   // набор вернулся
    expect(r.left.stash).toEqual([]);
    expect(r.right.layout).toEqual([]);           // правая свернулась
    expect(r.right.stash).toEqual([['files']]);
  });

  it('повторный вызов для активной стороны — раскладку не дёргает', () => {
    const z = { ...zones([['chats']], [['files']]), exclusive: true };
    const once = markActiveSide(z, 'left');
    const twice = markActiveSide(once, 'left');
    expect(twice.left.layout).toEqual([['chats']]);   // цела
    expect(twice.right.layout).toEqual([]);           // уже свёрнута — пусто
    expect(twice.right.stash).toEqual([['files']]);   // набор на месте
  });

  it('пустую противоположную сторону не трогает', () => {
    const z = { ...zones([['chats']], []), exclusive: true };
    const r = markActiveSide(z, 'left');
    expect(r.right.layout).toEqual([]);
    expect(r.right.stash).toEqual([]);   // сворачивать нечего — stash пуст
    expect(r.left.layout).toEqual([['chats']]);
  });
});

// Обратная сторона эксклюзива: активная сторона опустела — выбитая соседка
// возвращается из stash сама, без похода к её иконке на рельсе.
describe('restoreOppositeIfEmpty', () => {
  it('без exclusive ничего не возвращает', () => {
    const base = zones([], []);
    const z = { ...base, right: { ...base.right, stash: [['files']] } };
    expect(restoreOppositeIfEmpty(z, 'left')).toBe(z);
  });

  it('активная сторона опустела — соседка возвращается из stash', () => {
    const base = zones([], []);
    const z = { ...base, exclusive: true, activeSide: 'left' as const, right: { ...base.right, stash: [['files', 'tasks']] } };
    const r = restoreOppositeIfEmpty(z, 'left');
    expect(r.right.layout).toEqual([['files', 'tasks']]);  // набор вернулся целиком
    expect(r.right.stash).toEqual([]);
    expect(r.activeSide).toBe('right');                    // активность переехала к ней
  });

  it('на активной стороне ещё есть панели — возвращать рано', () => {
    const base = zones([['chats']], []);
    const z = { ...base, exclusive: true, right: { ...base.right, stash: [['files']] } };
    expect(restoreOppositeIfEmpty(z, 'left')).toBe(z);
  });

  it('соседка и так на экране — выбивания не было', () => {
    const base = zones([], [['files']]);
    const z = { ...base, exclusive: true, right: { ...base.right, stash: [['tasks']] } };
    expect(restoreOppositeIfEmpty(z, 'left')).toBe(z);
  });

  it('stash пуст — возвращать нечего', () => {
    const z = { ...zones([], []), exclusive: true };
    expect(restoreOppositeIfEmpty(z, 'left')).toBe(z);
  });

  it('идемпотентна: повторный вызов раскладку не дёргает', () => {
    const base = zones([], []);
    const z = { ...base, exclusive: true, right: { ...base.right, stash: [['files']] } };
    const once = restoreOppositeIfEmpty(z, 'left');
    // Вторым вызовом сторона 'left' всё ещё пуста, но соседка уже на экране
    expect(restoreOppositeIfEmpty(once, 'left')).toBe(once);
  });

  it('парна markActiveSide: выбил — закрыл — вернулась', () => {
    const z = { ...zones([['chats']], [['files']]), exclusive: true };
    const kicked = markActiveSide(z, 'left');            // активность слева — правую выбило
    expect(kicked.right.layout).toEqual([]);
    expect(kicked.right.stash).toEqual([['files']]);
    const closed = closePanel(kicked, 'chats');          // закрыли всё слева
    const back = restoreOppositeIfEmpty(closed, 'left');
    expect(back.right.layout).toEqual([['files']]);      // правая вернулась сама
    expect(back.activeSide).toBe('right');
  });
});

describe('sanitizeZones — runtime-поля эксклюзива', () => {
  it('exclusive/activeSide из сырого состояния обнуляются (не утекают из localStorage)', () => {
    const z = sanitizeZones({ exclusive: true, activeSide: 'right', left: { layout: [['chats']] } });
    expect(z.exclusive).toBe(false);
    expect(z.activeSide).toBeNull();
  });

  it('emptyZones стартует с выключенным эксклюзивом', () => {
    const z = emptyZones();
    expect(z.exclusive).toBe(false);
    expect(z.activeSide).toBeNull();
  });

  it('closeCompactSignal из сырого состояния обнуляется (не утекает из localStorage)', () => {
    const z = sanitizeZones({ closeCompactSignal: 5, left: { layout: [['chats']] } } as never);
    expect(z.closeCompactSignal).toBe(0);
  });

  it('emptyZones стартует с нулевым closeCompactSignal', () => {
    expect(emptyZones().closeCompactSignal).toBe(0);
  });

  it('restoreCompactSignal тоже runtime: из сырого состояния обнуляется', () => {
    const z = sanitizeZones({ restoreCompactSignal: 3, left: { layout: [['chats']] } } as never);
    expect(z.restoreCompactSignal).toBe(0);
    expect(emptyZones().restoreCompactSignal).toBe(0);
  });
});

// S3: ключи панелей плагинов — динамическое семейство `plugin:{publisher}/{slug}:{panelId}`
// в союзе PanelKey. Стор принимает их по синтаксису (список установленных плагинов
// при чтении localStorage ещё не известен), домашняя зона — 'right', экран
// разрешает СЕМЕЙСТВО, а не перечень ключей, и формат хранилища не меняется
// (регрессионная фикстура в конце блока).
describe('ключи плагинов (S3)', () => {
  const K = 'plugin:acme/x:main';
  const K2 = 'plugin:acme/y:side';
  const K3 = 'plugin:other/z:main';
  const TOO_LONG = `plugin:acme/x:${'x'.repeat(200)}`;

  it('конструктор и предикат: валидный ключ проходит, битые отбрасываются', () => {
    expect(pluginPanelKey('acme/x', 'main')).toBe(K);
    expect(isPluginPanelKey(K)).toBe(true);
    // битые: пустой, без панели, с пробелом, слишком длинный
    expect(isPluginPanelKey('plugin:')).toBe(false);
    expect(isPluginPanelKey('plugin:a')).toBe(false);
    expect(isPluginPanelKey('plugin:ac me/x:main')).toBe(false);
    expect(isPluginPanelKey(TOO_LONG)).toBe(false);
    // не-строки
    expect(isPluginPanelKey(null)).toBe(false);
    expect(isPluginPanelKey(42)).toBe(false);
  });

  it('isPanelKey принимает синтаксически валидный ключ плагина, битый — нет', () => {
    expect(isPanelKey(K)).toBe(true);
    expect(isPanelKey('plugin:')).toBe(false);
    expect(isPanelKey('plugin:a')).toBe(false);
    expect(isPanelKey('files')).toBe(true);
  });

  // S5: у каждой панели плагина — своя карточка. Две панели ОДНОГО плагина дают
  // два разных ключа (иначе была бы одна карточка с двумя фреймами, а не две).
  it('две панели одного плагина — два разных ключа (две карточки)', () => {
    const a = pluginPanelKey('acme/x', 'panel-a');
    const b = pluginPanelKey('acme/x', 'panel-b');
    expect(a).not.toBe(b);
    expect(isPluginPanelKey(a)).toBe(true);
    expect(isPluginPanelKey(b)).toBe(true);
  });

  it('sanitizeZones сохраняет ключ в layout, home, weights, railOrder и tucked', () => {
    const z = sanitizeZones({
      left: { layout: [['chats']] },
      right: { layout: [[K, 'files']] },
      weights: { [K]: 1.5, files: 1 },
      home: { [K]: 'right' },
      railOrder: [K, 'files'],
      tucked: [K],
    });
    expect(z.right.layout).toEqual([[K, 'files']]);
    expect(z.home[K]).toBe('right');
    expect(z.weights[K]).toBe(1.5);
    expect(z.railOrder).toEqual([K, 'files']);
    expect(z.tucked).toEqual([K]);
  });

  it('sanitizeZones сохраняет ключ в свёрнутом «свернуть все» stash', () => {
    const z = sanitizeZones({
      left: { layout: [], stash: [[K]] },
      right: { layout: [['files']] },
    });
    expect(z.left.stash).toEqual([[K]]);
    expect(z.right.layout).toEqual([['files']]);
  });

  it('битые ключи отбрасываются из раскладки, прочее не трогается', () => {
    const z = sanitizeZones({
      right: { layout: [['plugin:', 'plugin:a', K, 'plugin:ac me/x:main', TOO_LONG, 'files']] },
    });
    expect(z.right.layout).toEqual([[K, 'files']]);
  });

  it('keyAllowed: семейство разрешает маркер pluginPanels, а сам ключ — его наличие в перечне', () => {
    // WORKSPACE_KEYS содержит слот pluginPanels — маркер семейства
    expect(keyAllowed(K, WORKSPACE_KEYS)).toBe(true);
    // экран без маркера и без ключа — не разрешает
    expect(keyAllowed(K, ['files'] as readonly PanelKey[])).toBe(false);
    // экран, который уже знает установленные плагины, разрешает сам ключ
    expect(keyAllowed(K, [K] as readonly PanelKey[])).toBe(true);
    // статические ключи — по перечню, как раньше
    expect(keyAllowed('files', ['files'] as readonly PanelKey[])).toBe(true);
    expect(keyAllowed('files', [] as readonly PanelKey[])).toBe(false);
  });

  it('evictForeign: с допуском семейства ключ плагина не трогает', () => {
    expect(evictForeign(zones([['chats']], [[K, 'files']]), 'right', WORKSPACE_KEYS)).toBeNull();
  });

  it('evictForeign: без допуска выселяет ключ домой в right, соседей не трогает', () => {
    // экран разрешает 'files', но не семейство плагинов (нет pluginPanels в перечне)
    const evicted = evictForeign(zones([], [[K, 'files']]), 'right', ['files'] as readonly PanelKey[]);
    expect(evicted).not.toBeNull();
    expect(evicted!.right.layout).toEqual([['files']]);
    expect(homeOf(evicted!, K)).toBe('right');
  });

  it('panelHome: ключи plugin: — right (как у pluginPanels), статические — из реестра', () => {
    expect(panelHome(K)).toBe('right');
    expect(panelHome('chats')).toBe('left');
    expect(panelHome('files')).toBe('right');
  });

  it('panelMeta: статические — из каталога, плагины — undefined', () => {
    expect(panelMeta('files')?.title).toBe('Файлы');
    // каталог о плагинах не знает: мету передаёт WorkspacePage пропсом
    expect(panelMeta(K)).toBeUndefined();
    expect(panelMeta(K2)).toBeUndefined();
  });

  it('panelMetaResolved даёт запасную мету', () => {
    // запасная мета: заголовок из panelId, иконка по умолчанию
    expect(panelMetaResolved(K).title).toBe(K.slice(K.lastIndexOf(':') + 1));
    expect(panelMetaResolved('files').title).toBe('Файлы');
  });

  it('forgetPluginKeys снимает ключи только этого плагина', () => {
    const z = sanitizeZones({
      left: { layout: [[K3, 'chats']], stash: [[K2]] },
      right: { layout: [[K, 'files']] },
      weights: { [K]: 1.5, [K2]: 2, files: 1 },
      home: { [K]: 'right', [K2]: 'left' },
      tucked: [K, 'terminal'],
      railOrder: [K, K2, 'files'],
    });
    const r = forgetPluginKeys(z, 'acme/x');
    // ключ плагина снят из всех шести мест
    expect(r.right.layout).toEqual([['files']]);
    expect(r.home[K]).toBeUndefined();
    expect(r.weights[K]).toBeUndefined();
    expect(r.tucked).toEqual(['terminal']);
    expect(r.railOrder).toEqual([K2, 'files']);
    // ключи ДРУГОГО плагина и статические — на месте во всех шести местах
    expect(r.left.layout).toEqual([[K3, 'chats']]);
    expect(r.left.stash).toEqual([[K2]]);
    expect(r.home[K2]).toBe('left');
    expect(r.weights[K2]).toBe(2);
    expect(r.weights.files).toBe(1);
    expect(r.railOrder).toContain(K2);
  });

  // S7: guard стора — плагин исчез из живого списка, но его панель не
  // открывали: ключей в состоянии нет, и commit не должен дёргать
  // localStorage/подписчиков. hasPluginKeys — проверка «есть ли что снимать».
  it('hasPluginKeys: true, если ключ плагина в любом из шести мест; false — если нет', () => {
    // в каждом из шести мест по отдельности
    expect(hasPluginKeys(sanitizeZones({ right: { layout: [[K]] } }), 'acme/x')).toBe(true);
    expect(hasPluginKeys(sanitizeZones({ left: { layout: [], stash: [[K]] } }), 'acme/x')).toBe(true);
    expect(hasPluginKeys(sanitizeZones({ home: { [K]: 'right' } }), 'acme/x')).toBe(true);
    expect(hasPluginKeys(sanitizeZones({ weights: { [K]: 2 } }), 'acme/x')).toBe(true);
    expect(hasPluginKeys(sanitizeZones({ tucked: [K] }), 'acme/x')).toBe(true);
    expect(hasPluginKeys(sanitizeZones({ railOrder: [K] }), 'acme/x')).toBe(true);
    // ключей нет — false
    expect(hasPluginKeys(sanitizeZones({ right: { layout: [['files']] } }), 'acme/x')).toBe(false);
    // ключ ДРУГОГО плагина (acme/y) для acme/x — false (префикс с ':' не пересекается)
    expect(hasPluginKeys(sanitizeZones({ right: { layout: [[K2]] } }), 'acme/x')).toBe(false);
  });

  // Регрессия: формат хранилища не меняется — старая раскладка (все статические
  // ключи, включая pluginPanels, плюс упразднённые имена) читается ровно как
  // раньше, кроме двух S5-изменений: pluginPanels теперь упразднён (выпадает из
  // раскладки, migrateLegacyKey → null) и синтаксически валидный ключ плагина
  // добавляется (его раньше отбрасывали). Упразднённые имена переводятся.
  describe('регрессия: старая раскладка читается как раньше', () => {
    const ALL_STATIC = PANEL_KEYS as readonly string[];
    const LEGACY = ['personas', 'tools', 'images', 'sound', 'videoEditor'];
    // S5: pluginPanels упразднён — из правой части раскладки он выпадает
    const staticRight = ALL_STATIC.slice(10).filter(k => k !== 'pluginPanels');

    const raw = () => ({
      left: { layout: [ALL_STATIC.slice(0, 10)] },
      right: { layout: [ALL_STATIC.slice(10)] },
      weights: { [ALL_STATIC[0]]: 2, [ALL_STATIC[10]]: 3 },
      home: { [ALL_STATIC[0]]: 'left' },
      tucked: [ALL_STATIC[5]],
      railOrder: [ALL_STATIC[1], ALL_STATIC[2]],
    });

    it('результат совпадает с прежним, кроме принятого ключа плагина', () => {
      const withPlugin = {
        ...raw(),
        right: { layout: [ALL_STATIC.slice(10), [K]] },
      };
      const prev = sanitizeZones(raw());
      const now = sanitizeZones(withPlugin);
      // вычёркиваем колонку с ключом плагина (и доли колонок приводим к её
      // числу) — остальное состояние обязано совпасть с прежним построчно
      const strippedLayout = now.right.layout.filter(c => !c.includes(K));
      const stripped = {
        ...now,
        right: { ...now.right, layout: strippedLayout, colFlex: normalizeColFlex(strippedLayout.length, now.right.colFlex) },
      };
      expect(stripped).toEqual(prev);
      // ключ плагина на месте, рядом со статическими; pluginPanels выпал (S5)
      expect(now.right.layout).toEqual([staticRight, [K]]);
    });

    it('старый плоский формат (legacyOpen) читается, упразднённые имена переводятся', () => {
      const flat = [...ALL_STATIC, ...LEGACY, K];
      const z = parseLayout(null, JSON.stringify(flat));
      // по две на колонку; упразднённые: personas → team, tools/ images/ sound/
      // videoEditor → chatContext (дубль снимается), ключ плагина на месте
      const flatOut = z.flat();
      expect(flatOut).toContain('team');
      expect(flatOut).toContain('chatContext');
      expect(flatOut).toContain(K);
      expect(flatOut).not.toContain('personas');
      expect(flatOut).not.toContain('tools');
      // дубль chatContext (images/sound/videoEditor → одна панель) снят
      expect(flatOut.filter(k => k === 'chatContext')).toHaveLength(1);
      // колонки по две
      expect(z.every(col => col.length <= 2)).toBe(true);
    });
  });
});

// R · Стор «Персон»: чистый namespace cc_personas-rail_zones и без legacySidebar.
// Инвариант: список персон открыт у всех по умолчанию. Четыре входа:
// (а) cc_personas_sidebar_mode=collapsed — миграция не запускается;
// (б) cc_personas_zones — сохранённое (свёрнутый список) не читается;
// (в) испорченный JSON старого ключа — не читается, не роняет импорт;
// (г) чистый localStorage — дефолт.
// Сторы создаются на уровне модуля и читают localStorage при импорте, а тесты
// гоняются в среде node (без jsdom) — каждый случай переимпортирует модуль со
// своим стабом хранилища. В (а)/(б) ключ записи дополнительно подтверждается
// записью через ops: она уходит под cc_personas-rail_zones, старые ключи не
// перезаписываются. В (в)/(г) записей нет вовсе — там проверяется только
// состояние (дефолт с открытым списком) и целость старого ключа.
describe('стор personas-rail: старые ключи не читаются (R)', () => {
  const OLD_ZONES = 'cc_personas_zones';
  const OLD_MODE = 'cc_personas_sidebar_mode';
  const NEW_KEY = 'cc_personas-rail_zones';
  // Состояние, в котором старый стор держал список свёрнутым: раскладка пуста,
  // personasList спрятан в stash
  const COLLAPSED = JSON.stringify({ left: { layout: [], stash: [['personasList']] }, right: { layout: [] } });
  const BROKEN = '{"left":{"layout":[[';

  async function freshPersonas(seed: Record<string, string>) {
    vi.resetModules();
    const backing = new Map(Object.entries(seed));
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => { backing.set(k, String(v)); },
      removeItem: (k: string) => { backing.delete(k); },
      clear: () => backing.clear(),
      key: (i: number) => [...backing.keys()][i] ?? null,
      get length() { return backing.size; },
    });
    const mod = await import('../../pages/workspace/panelStackState');
    return { mod, backing };
  }

  it('(а) cc_personas_sidebar_mode=collapsed: миграция не запускается, список открыт', async () => {
    const { mod, backing } = await freshPersonas({ [OLD_MODE]: 'collapsed' });
    try {
      const zones = mod.personasPanels.getZones();
      expect(zones.left.layout.flat()).toContain('personasList');
      // Ключ записи — cc_personas-rail_zones: первая запись уходит под него
      mod.personasPanels.ops.close('personasList');
      expect(backing.has(NEW_KEY)).toBe(true);
      // Старые ключи не перезаписаны и не созданы
      expect(backing.get(OLD_MODE)).toBe('collapsed');
      expect(backing.has(OLD_ZONES)).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('(б) сохранённое под cc_personas_zones (список свёрнут) не читается', async () => {
    const { mod, backing } = await freshPersonas({ [OLD_ZONES]: COLLAPSED });
    try {
      const zones = mod.personasPanels.getZones();
      expect(zones.left.layout.flat()).toContain('personasList');
      mod.personasPanels.ops.close('personasList');
      expect(backing.has(NEW_KEY)).toBe(true);
      // Старый ключ нечитаем для стора и не перезаписан — побайтово тот же
      expect(backing.get(OLD_ZONES)).toBe(COLLAPSED);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('(в) испорченный JSON старого ключа: не роняет, дефолт со открытым списком', async () => {
    const { mod, backing } = await freshPersonas({ [OLD_ZONES]: BROKEN });
    try {
      const zones = mod.personasPanels.getZones();
      expect(zones.left.layout.flat()).toContain('personasList');
      // Ключ остался испорченным: стор его не читал и не «чинил»
      expect(backing.get(OLD_ZONES)).toBe(BROKEN);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('(г) чистый localStorage: дефолт — список открыт слева', async () => {
    const { mod } = await freshPersonas({});
    try {
      const zones = mod.personasPanels.getZones();
      expect(zones.left.layout.flat()).toContain('personasList');
      expect(zones.right.layout.flat()).not.toContain('personasList');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
