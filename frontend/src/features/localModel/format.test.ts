import { describe, expect, it } from 'vitest';
import {
  clamp01, EXTERNAL_HINT, formatGpuMem, formatPerc, formatPower, formatSince, formatTps, formatUpdatedAt,
  gpuCountLabel, gpuLabel, gpuOrdinal, menuStatus, requestsCountLabel, standDot, triggerDot, triggerTitleFor, whoRows,
} from './format';
import { mockEngineStats } from './localModel.fixtures';

describe('formatTps: ток/с', () => {
  it('целое значение — «38 ток/с»', () => {
    expect(formatTps(38)).toBe('38 ток/с');
  });
  it('дробное округляется до целого', () => {
    expect(formatTps(38.4)).toBe('38 ток/с');
    expect(formatTps(38.6)).toBe('39 ток/с');
  });
  it('движок не отдал значение — «—» (нули не рисуем)', () => {
    expect(formatTps(undefined)).toBe('—');
    expect(formatTps(null)).toBe('—');
  });
});

describe('formatPerc: процент из доли 0..1 (контракт бэкенда)', () => {
  it('0.61 → «61 %»', () => {
    expect(formatPerc(0.61)).toBe('61 %');
  });
  it('границы: 0 → «0 %», 0.5 → «50 %», 1 → «100 %»', () => {
    expect(formatPerc(0)).toBe('0 %');
    expect(formatPerc(0.5)).toBe('50 %');
    expect(formatPerc(1)).toBe('100 %');
  });
  it('вне диапазона — зажим: 1.2 → «100 %», -0.4 → «0 %»', () => {
    expect(formatPerc(1.2)).toBe('100 %');
    expect(formatPerc(-0.4)).toBe('0 %');
  });
  it('без значения — «—»', () => {
    expect(formatPerc(undefined)).toBe('—');
    expect(formatPerc(null)).toBe('—');
  });
});

describe('clamp01: зажим доли', () => {
  it('внутри диапазона — без изменений, на границах — граница', () => {
    expect(clamp01(0.37)).toBe(0.37);
    expect(clamp01(0)).toBe(0);
    expect(clamp01(1)).toBe(1);
  });
  it('вне диапазона — зажимает', () => {
    expect(clamp01(1.5)).toBe(1);
    expect(clamp01(-0.2)).toBe(0);
  });
});

describe('formatSince: «не отвечает с HH:MM» (unix-мс)', () => {
  it('unix-мс — локальное время HH:MM', () => {
    const ms = new Date(2026, 9, 13, 14, 32, 0).getTime();
    expect(formatSince(ms)).toBe('14:32');
  });
  it('минуты дополняются до двух цифр', () => {
    const ms = new Date(2026, 9, 13, 9, 5, 0).getTime();
    expect(formatSince(ms)).toBe('09:05');
  });
  it('без момента — пусто', () => {
    expect(formatSince(undefined)).toBe('');
    expect(formatSince(null)).toBe('');
  });
});

describe('formatUpdatedAt: «обновлено HH:MM:SS» (время последней точки истории)', () => {
  it('последняя (максимальная по t) точка — локальное время HH:MM:SS', () => {
    const last = new Date(2026, 9, 13, 14, 32, 7).getTime();
    const earlier = new Date(2026, 9, 13, 14, 30, 0).getTime();
    expect(formatUpdatedAt([{ t: earlier }, { t: last }])).toBe('обновлено 14:32:07');
  });
  it('секунды/минуты дополняются до двух цифр', () => {
    const ms = new Date(2026, 9, 13, 9, 5, 3).getTime();
    expect(formatUpdatedAt([{ t: ms }])).toBe('обновлено 09:05:03');
  });
  it('без точек (null/пусто) — пусто: честного источника времени нет', () => {
    expect(formatUpdatedAt(undefined)).toBe('');
    expect(formatUpdatedAt(null)).toBe('');
    expect(formatUpdatedAt([])).toBe('');
  });
});

describe('gpuLabel / gpuOrdinal: подписи карт', () => {
  it('имя из nvidia-smi плюс место работы', () => {
    expect(gpuLabel('RTX 3090', 'text')).toBe('RTX 3090 · текст');
    expect(gpuLabel('RTX 3090', 'media')).toBe('RTX 3090 · медиа');
  });
  it('«карта N из M»', () => {
    expect(gpuOrdinal(0, 2)).toBe('карта 0 из 2');
    expect(gpuOrdinal(1, 2)).toBe('карта 1 из 2');
  });
});

describe('gpuCountLabel: склонение числа видеокарт', () => {
  it('1 → «1 карта», 2 → «2 карты», 5 → «5 карт»', () => {
    expect(gpuCountLabel(1)).toBe('1 карта');
    expect(gpuCountLabel(2)).toBe('2 карты');
    expect(gpuCountLabel(5)).toBe('5 карт');
  });
  it('русские формы: 21 → «21 карта», 22 → «22 карты», 25 → «25 карт», 11 → «11 карт»', () => {
    expect(gpuCountLabel(21)).toBe('21 карта');
    expect(gpuCountLabel(22)).toBe('22 карты');
    expect(gpuCountLabel(25)).toBe('25 карт');
    expect(gpuCountLabel(11)).toBe('11 карт');
  });
});

describe('formatGpuMem: память карты', () => {
  it('«21,4/24 ГБ» — десятичная запятая, целое без хвоста', () => {
    expect(formatGpuMem(21934, 24576)).toBe('21,4/24 ГБ');
  });
  it('без данных — «—»', () => {
    expect(formatGpuMem(undefined, 24576)).toBe('—');
    expect(formatGpuMem(21934, undefined)).toBe('—');
  });
});

describe('formatPower: мощность', () => {
  it('«212/220 Вт» — факт и лимит', () => {
    expect(formatPower(212, 220)).toBe('212/220 Вт');
  });
  it('без лимита — «212 Вт»', () => {
    expect(formatPower(212, undefined)).toBe('212 Вт');
  });
  it('без факта — «—»', () => {
    expect(formatPower(undefined, 220)).toBe('—');
  });
});

describe('whoRows: строки «Кто сейчас на модели»', () => {
  // Резолвер имени проекта по projectId — как в сторе проектов
  const projectStore = (id?: string) => (id === 'proj-ai-home' ? 'AI Home' : id === 'proj-x' ? 'Личное' : undefined);

  it('свой чат: название, проект (из стора по projectId) и скорость генерации', () => {
    const rows = whoRows(
      [{ own: true, title: 'Рефакторинг сторожа', projectId: 'proj-ai-home', phase: 'generating', genTps: 38 }],
      undefined,
      projectStore,
    );
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row.kind).toBe('chat');
    if (row.kind !== 'chat') throw new Error('не может быть');
    expect(row.own).toBe(true);
    expect(row.title).toBe('Рефакторинг сторожа');
    expect(row.project).toBe('AI Home');
    expect(row.speed).toBe('38 ток/с');
    expect(row.tone).toBe('gen');
  });

  it('свой чат без projectId — проекта нет', () => {
    const rows = whoRows([{ own: true, title: 'Чат', phase: 'generating', genTps: 10 }], 0, projectStore);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    if (row.kind !== 'chat') throw new Error('не может быть');
    expect(row.project).toBeUndefined();
  });

  it('свой чат, но резолвера нет (стор не прогрет) — проекта нет, не выдумываем', () => {
    const rows = whoRows([{ own: true, title: 'Чат', projectId: 'proj-ai-home', phase: 'generating', genTps: 10 }]);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    if (row.kind !== 'chat') throw new Error('не может быть');
    expect(row.project).toBeUndefined();
  });

  // Правило «чужой чат без названия»: даже если движок отдаст название,
  // строка показывает заглушку — мутация (подставить c.title) обязана покраснить тест.
  // И без проекта: даже если резолвер знает имя, чужому чату подстроки не полагается
  it('чужой чат: «Чат другого пользователя», без названия, перехода и проекта', () => {
    const rows = whoRows(
      [{ own: false, title: 'Секретное название', projectId: 'proj-x', phase: 'waiting' }],
      undefined,
      projectStore,
    );
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row.kind).toBe('chat');
    if (row.kind !== 'chat') throw new Error('не может быть');
    expect(row.own).toBe(false);
    expect(row.title).toBe('Чат другого пользователя');
    expect(row.title).not.toBe('Секретное название');
    expect(row.project).toBeUndefined();
    expect(row.sessionId).toBeUndefined();
    expect(row.speed).toBe('ждёт');
    expect(row.tone).toBe('wait');
  });

  it('фазы: чтение промпта — «читает», ожидание — «ждёт»', () => {
    const rows = whoRows([
      { own: false, title: 'А', phase: 'reading' },
      { own: false, title: 'Б', phase: 'waiting' },
      { own: false, title: 'В', phase: 'generating' },
    ]);
    expect(rows.map(r => (r.kind === 'chat' ? r.speed : '?'))).toEqual(['читает', 'ждёт', 'читает']);
    expect(rows.map(r => (r.kind === 'chat' ? r.tone : '?'))).toEqual(['read', 'wait', 'read']);
  });

  it('«Прочие запросы: N» — только когда othersCount > 0', () => {
    const withOthers = whoRows([], 2);
    expect(withOthers).toHaveLength(1);
    expect(withOthers[0]).toEqual({ kind: 'others', count: 2, key: 'others' });

    const noOthers = whoRows([{ own: true, title: 'Чат', phase: 'generating', genTps: 10 }], 0);
    expect(noOthers).toHaveLength(1);
    expect(noOthers[0].kind).toBe('chat');
  });

  it('пустой список и othersCount 0 — строк нет', () => {
    expect(whoRows(undefined, undefined)).toEqual([]);
    expect(whoRows([], 0)).toEqual([]);
  });

  // Строки мест (второй стенд, duty.callsNow): после чатов, до «прочих» (порядок карточки F3).
  // Подписи звена и длительности — те же, что строк «Кто сейчас» в «Дежурстве» (dutyWhoRows):
  // карточка и блок называют один вызов одинаково.
  it('места: чаты → места → прочие; строки мест не кликабельны (нет sessionId)', () => {
    const rows = whoRows(
      [{ own: true, title: 'Свой чат', phase: 'generating', genTps: 30 }],
      1,
      undefined,
      [
        { place: 'Заголовок чата', link: 'engine', durationS: 1.4 },
        { place: 'Сводка хода', link: null },
      ],
    );
    expect(rows.map(r => r.kind)).toEqual(['chat', 'place', 'place', 'others']);
    const p1 = rows[1];
    const p2 = rows[2];
    if (p1.kind !== 'place' || p2.kind !== 'place') throw new Error('не может быть');
    expect(p1.title).toBe('Заголовок чата');
    expect(p1.linkText).toBe('локальная');
    expect(p1.queued).toBe(false);
    expect(p1.duration).toBe('1,4 с');
    // ждущий вызов (link:null): «ждёт в очереди», без длительности
    expect(p2.title).toBe('Сводка хода');
    expect(p2.linkText).toBe('ждёт в очереди');
    expect(p2.queued).toBe(true);
    expect(p2.duration).toBe('');
    // у строк мест нет sessionId вовсе: рендер не делает их кликабельными
    expect('sessionId' in p1).toBe(false);
    expect('sessionId' in p2).toBe(false);
  });

  it('места без чатов — только места и «прочие»', () => {
    const rows = whoRows(undefined, 2, undefined, [
      { place: 'Классификация задачи', link: 'insurance', durationS: 2.1 },
    ]);
    expect(rows.map(r => r.kind)).toEqual(['place', 'others']);
    const row = rows[0];
    if (row.kind !== 'place') throw new Error('не может быть');
    expect(row.linkText).toBe('MiniMax · страховка');
    expect(row.duration).toBe('2,1 с');
  });

  it('ключ строки места — по имени места; повтор того же места — с номером повтора', () => {
    const rows = whoRows(undefined, undefined, undefined, [
      { place: 'Заголовок чата', link: 'engine', durationS: 1 },
      { place: 'Заголовок чата', link: 'insurance', durationS: 2 },
    ]);
    expect(rows.map(r => r.key)).toEqual(['place-Заголовок чата', 'place-Заголовок чата#2']);
  });

  // Хвост R-F2: имя места с '#' без экранирования столкнулось бы с ключом повтора
  // другого имени ('place-X#2' из имени 'X#2' и из второго вызова 'X') — в едином
  // списке F3 это дублирующий React-ключ. Имена без '#' и '\' ключ не меняют.
  it('имя места с «#» не коллидирует с номером повтора: имена экранируются', () => {
    const rows = whoRows(undefined, undefined, undefined, [
      { place: 'X#2', link: 'engine', durationS: 1 },
      { place: 'X', link: 'engine', durationS: 1 },
      { place: 'X', link: 'insurance', durationS: 2 },
    ]);
    const keys = rows.map(r => r.key);
    expect(keys).toEqual(['place-X\\#2', 'place-X', 'place-X#2']);
    expect(new Set(keys).size).toBe(3);
  });
});

// === Строки площадок (внешние ключи фасада, фича «Ферма → LLM», дизайн 8f46af1b §3) ===
// Порядок по убыванию точности атрибуции: чаты → места → площадки → «Прочие».
// Мутации: «сортировать по имени» красит тест порядка; «не пропускать requests<=0» —
// тест пропуска; «ключ по имени» — тест дублей.
describe('whoRows: строки площадок (external)', () => {
  it('порядок: чаты → места → площадки → «Прочие»', () => {
    const rows = whoRows(
      [{ own: true, title: 'Свой чат', phase: 'generating', genTps: 30 }],
      1,
      undefined,
      [{ place: 'Заголовок чата', link: 'engine', durationS: 1.4 }],
      { keys: [{ name: 'Площадка А', requests: 3 }] },
    );
    expect(rows.map(r => r.kind)).toEqual(['chat', 'place', 'key', 'others']);
    const row = rows[2];
    if (row.kind !== 'key') throw new Error('не может быть');
    expect(row.name).toBe('Площадка А');
    expect(row.requests).toBe(3);
    expect(row.key).toBe('ext-0');
  });

  it('requests <= 0 пропускается: «активная» = есть запросы сейчас', () => {
    const rows = whoRows(undefined, undefined, undefined, undefined, {
      keys: [{ name: 'Тихий', requests: 0 }, { name: 'Отрицательный', requests: -2 }, { name: 'Активный', requests: 1 }],
    });
    expect(rows).toHaveLength(1);
    const row = rows[0];
    if (row.kind !== 'key') throw new Error('не может быть');
    expect(row.name).toBe('Активный');
    // ключ — индекс СЕРВЕРА, а не позиции после фильтра: пропуск не сдвигает ключи
    expect(row.key).toBe('ext-2');
  });

  it('совпадающие имена — две отдельные строки со своими числами, ключ ext-{i}', () => {
    const rows = whoRows(undefined, undefined, undefined, undefined, {
      keys: [{ name: 'Одинаковое', requests: 1 }, { name: 'Одинаковое', requests: 4 }],
    });
    expect(rows.map(r => r.kind)).toEqual(['key', 'key']);
    expect(rows.map(r => r.key)).toEqual(['ext-0', 'ext-1']);
    expect(rows.map(r => (r.kind === 'key' ? r.requests : -1))).toEqual([1, 4]);
  });

  it('порядок строк — как отдал сервер, без клиентской сортировки', () => {
    const rows = whoRows(undefined, undefined, undefined, undefined, {
      keys: [{ name: 'Я', requests: 5 }, { name: 'А', requests: 2 }, { name: 'Ю', requests: 1 }],
    });
    expect(rows.map(r => (r.kind === 'key' ? r.name : ''))).toEqual(['Я', 'А', 'Ю']);
  });

  it('external null/undefined/пустой массив — строк площадок нет, список прежний', () => {
    expect(whoRows([{ own: true, title: 'Чат', phase: 'generating', genTps: 10 }], 1, undefined, undefined, null))
      .toHaveLength(2);
    expect(whoRows([{ own: true, title: 'Чат', phase: 'generating', genTps: 10 }], 1, undefined, undefined, undefined))
      .toHaveLength(2);
    expect(whoRows(undefined, undefined, undefined, undefined, { keys: [] })).toEqual([]);
  });
});

describe('requestsCountLabel: «N запросов» — русское склонение (алгоритм gpuCountLabel)', () => {
  it('1/2/5/11/21/22/25', () => {
    expect(requestsCountLabel(1)).toBe('1 запрос');
    expect(requestsCountLabel(2)).toBe('2 запроса');
    expect(requestsCountLabel(5)).toBe('5 запросов');
    expect(requestsCountLabel(11)).toBe('11 запросов');
    expect(requestsCountLabel(21)).toBe('21 запрос');
    expect(requestsCountLabel(22)).toBe('22 запроса');
    expect(requestsCountLabel(25)).toBe('25 запросов');
  });
});

describe('EXTERNAL_HINT: подсказка полосы «Внешние запросы»', () => {
  it('говорит, что величина — пик одновременных, а не сумма и не токены/с', () => {
    expect(EXTERNAL_HINT).toContain('пик одновременных');
    expect(EXTERNAL_HINT).toContain('не сумма запросов');
  });
});

// === Короткий статус пункта «Локальные модели» в мобильном меню «⋯» (Ф6, доработка 2) ===
// Колонка «Подсказка рельса / меню «⋯»» таблицы §4 макета bonsai-toolbar: в меню —
// одно слово или «через м:сс»; тон — тот же, что у точки рельса (standDot).
describe('menuStatus: короткий статус пункта «⋯» (макет §4)', () => {
  it('уступила карту — «уступила», muted', () => {
    expect(menuStatus(mockEngineStats('yielded'))).toEqual({ text: 'уступила', tone: 'muted' });
  });

  it('ждёт возврата — «через 2:40» (160 с, демо макета), muted', () => {
    expect(menuStatus(mockEngineStats('returning'))).toEqual({ text: 'через 2:40', tone: 'muted' });
  });

  it('остаток паузы 0 — «вот-вот», а не «через 0:00»', () => {
    const d = mockEngineStats('returning');
    const zero = { ...d, duty: { ...d.duty!, arbiter: { ...d.duty!.arbiter!, quietLeftS: 0 } } };
    expect(menuStatus(zero)).toEqual({ text: 'вот-вот', tone: 'muted' });
  });

  it('загружается — «загружается», muted', () => {
    expect(menuStatus(mockEngineStats('starting'))).toEqual({ text: 'загружается', tone: 'muted' });
  });

  it('ждёт память карты — «нет памяти», warning', () => {
    expect(menuStatus(mockEngineStats('waiting-vram'))).toEqual({ text: 'нет памяти', tone: 'warning' });
  });

  it('арбитр молчит, метрики отвечают — «нет арбитра», warning', () => {
    const d = mockEngineStats('ready');
    const silent = { ...d, duty: { ...d.duty!, arbiter: { ...d.duty!.arbiter!, reachable: false } } };
    expect(menuStatus(silent)).toEqual({ text: 'нет арбитра', tone: 'warning' });
  });

  it('арбитра нет вовсе (down) — «недоступна», а не «нет арбитра»', () => {
    expect(menuStatus(mockEngineStats('no-arbiter'))).toEqual({ text: 'недоступна', tone: 'warning' });
  });

  it('авария — «недоступна», warning', () => {
    expect(menuStatus(mockEngineStats('unknown'))).toEqual({ text: 'недоступна', tone: 'warning' });
  });

  it('в норме (работает) и без снимка — статуса нет', () => {
    expect(menuStatus(mockEngineStats('ready'))).toBeNull();
    expect(menuStatus(null)).toBeNull();
  });

  // Свой пункт в меню несёт свой ReactNode (точка OverflowItem всегда accent), но
  // тон и наличие берутся отсюда же, откуда точка рельса: два индикатора одного
  // состояния не могут разойтись.
  it('тон и наличие статуса совпадают с точкой рельса (standDot) на всех состояниях', () => {
    for (const s of ['ready', 'yielded', 'returning', 'starting', 'waiting-vram', 'unknown', 'no-arbiter'] as const) {
      const d = mockEngineStats(s);
      expect(menuStatus(d)?.tone ?? null, s).toBe(standDot(d));
    }
  });
});

// === Точка на самой кнопке «⋯» мобильной шапки (Ф9) ===
// Макет bonsai-toolbar, renderPhone: точка на кнопке «Ещё» несёт тот же тон, что точка
// рельса (dotColor(d)), — сигнал виден до открытия меню. Данные кнопки — triggerDot.
describe('triggerDot: точка на кнопке «⋯» (макет renderPhone)', () => {
  it('тон и наличие точки совпадают с точкой рельса (standDot) на всех состояниях', () => {
    for (const s of ['ready', 'yielded', 'returning', 'starting', 'waiting-vram', 'unknown', 'no-arbiter'] as const) {
      const d = mockEngineStats(s);
      expect(triggerDot(d), s).toBe(standDot(d));
    }
  });

  it('в норме (работает) и без снимка — точки нет', () => {
    expect(triggerDot(mockEngineStats('ready'))).toBeNull();
    expect(triggerDot(null)).toBeNull();
  });
});

// === Подсказка/aria-имя кнопки «⋯» (Ф9, доработка по ревью) ===
// Точка на кнопке несёт состояние только цветом; на мобиле панель «Локальные модели»
// живёт только в этом меню — имя кнопки называет то же состояние теми же словами
// таблицы §4, что подсказка рельса (standHint), а в норме остаётся «Ещё».
describe('triggerTitleFor: имя кнопки «⋯» называет состояние', () => {
  it('каждое состояние с точкой названо словами той же таблицы, что у standHint', () => {
    expect(triggerTitleFor(mockEngineStats('yielded'))).toBe('Ещё · Модель уступила карту: видео');
    expect(triggerTitleFor(mockEngineStats('returning'))).toBe('Ещё · Модель вернётся через 2:40');
    expect(triggerTitleFor(mockEngineStats('starting'))).toBe('Ещё · Модель загружается');
    expect(triggerTitleFor(mockEngineStats('waiting-vram'))).toBe('Ещё · Модель ждёт память карты');
    expect(triggerTitleFor(mockEngineStats('unknown'))).toBe('Ещё · Модель недоступна');
    const d = mockEngineStats('ready');
    const silent = { ...d, duty: { ...d.duty!, arbiter: { ...d.duty!.arbiter!, reachable: false } } };
    expect(triggerTitleFor(silent)).toBe('Ещё · Модель: арбитр не отвечает');
  });

  it('в норме (работает) и без снимка — «Ещё»', () => {
    expect(triggerTitleFor(mockEngineStats('ready'))).toBe('Ещё');
    expect(triggerTitleFor(null)).toBe('Ещё');
  });

  // Имя и точка — один сигнал одного состояния: расходятся только если хелпер или
  // triggerDot отстанет; тест держит их вместе на всех состояниях фикстур.
  it('имя отличается от «Ещё» ровно когда на кнопке есть точка (triggerDot)', () => {
    for (const s of ['ready', 'yielded', 'returning', 'starting', 'waiting-vram', 'unknown', 'no-arbiter'] as const) {
      const d = mockEngineStats(s);
      expect(triggerTitleFor(d) !== 'Ещё', s).toBe(triggerDot(d) !== null);
    }
  });
});
