// Обратная совместимость детектора механик после переименования «Командная реализация»
// → «Командный спринт»: отправленные ходы `/team-implement {JSON}` лежат в истории
// дословно, и карточка в ленте (плюс превью в списке чатов) рисуется по префиксу.
// Если id механики поменять, старые ходы превратятся в сырой JSON.
import { describe, it, expect } from 'vitest';
import {
  detectTeamMechanic, describeTeamTurn, teamTurnPreview, teamMechanic, buildTeamTurnText,
  mechanicsForChat, isFeatureKeyChat, DISCUSSION_MECHANIC_IDS, TEAM_OUTCOME_SUFFIX,
  DEFAULT_TEAM_SETTINGS, TEAM_MECHANICS,
} from './teamMechanics';

const OLD_TURN = '/team-implement {"task":"Добавить экспорт в CSV","worktree":false,"verify":true,"executors":["denis","kira"]}';

describe('детектор командных ходов', () => {
  it('старый ход /team-implement по-прежнему опознаётся — как «Командный спринт»', () => {
    expect(detectTeamMechanic(OLD_TURN)).toBe('implement');
    expect(teamMechanic('implement').name).toBe('Командный спринт');
  });

  it('старый ход раскладывается на тему и чипы, а не остаётся JSON', () => {
    const info = describeTeamTurn(OLD_TURN);
    expect(info).not.toBeNull();
    expect(info!.topic).toBe('Добавить экспорт в CSV');
    expect(info!.chips).toEqual(['с проверкой', '@denis', '@kira']);
  });

  it('превью в списке чатов показывает новое имя механики', () => {
    expect(teamTurnPreview(OLD_TURN)).toBe('Командный спринт: Добавить экспорт в CSV');
  });

  it('спринт по-прежнему собирается на префиксе /team-implement', () => {
    const text = buildTeamTurnText('implement', 'Задача', DEFAULT_TEAM_SETTINGS);
    expect(text.startsWith('/team-implement ')).toBe(true);
    expect(detectTeamMechanic(text)).toBe('implement');
  });

  it('режим чата обвязки не несёт — тема уходит обычным сообщением', () => {
    const text = buildTeamTurnText('implementMode', 'Реализовать фичу', DEFAULT_TEAM_SETTINGS);
    expect(text).toBe('Реализовать фичу');
    expect(detectTeamMechanic(text)).toBeNull();
    // ADR-043 §1.6: меню предлагает запуск фичи командой, а не абстрактный режим
    expect(teamMechanic('implementMode').name).toBe('Запустить фичу командой');
  });
});

// Обвязка исхода (ADR-043 §1.6): обсуждающая механика обязана кончиться исходом —
// маркером <team:outcome> либо карточкой «завести фичу?» с сервера. Обвязка едет
// хвостом: префикс хода остаётся первым (сервер опознаёт обсуждение по префиксу),
// рабочие механики обвязку не несут
describe('обвязка исхода обсуждающих механик', () => {
  it('каждая обсуждающая механика получает маркеры исхода хвостом, сохраняя префикс', () => {
    for (const id of DISCUSSION_MECHANIC_IDS) {
      const text = buildTeamTurnText(id, 'Тема', DEFAULT_TEAM_SETTINGS);
      expect(text.endsWith(TEAM_OUTCOME_SUFFIX), `${id}: обвязка — хвост хода`).toBe(true);
      expect(text).toContain('<team:outcome declined>');
      expect(text).toContain('tasks_start_feature');
      expect(detectTeamMechanic(text), `${id}: префикс хода жив — сервер опознает обсуждение`).toBe(id);
    }
  });

  it('рабочие механики обвязки исхода не несут', () => {
    for (const id of ['autopilot', 'qa', 'implement'] as const) {
      const text = buildTeamTurnText(id, 'Тема', DEFAULT_TEAM_SETTINGS);
      expect(text).not.toContain('team:outcome');
      expect(text).not.toContain('исходом');
    }
    // Режим чата тоже не обсуждающий — исхода обсуждения от него не ждут
    expect(buildTeamTurnText('implementMode', 'Тема', DEFAULT_TEAM_SETTINGS)).not.toContain('team:outcome');
  });
});

// Ревью R-B3D2, правка 2: подставляемой заглушки в суффиксе быть не должно — модель
// копирует примеры дословно, сервер (OutcomeFeatureRegex) принял бы «id_эпика» за
// настоящий исход и карточку «завести фичу?» не поставил. id — только реальный,
// из ответа tasks_start_feature
describe('суффикс исхода без заглушки id', () => {
  it('в суффиксе нет подставляемого значения feature="…" — формат описан словами', () => {
    expect(TEAM_OUTCOME_SUFFIX).not.toContain('feature="');
    expect(TEAM_OUTCOME_SUFFIX).not.toContain('id_эпика');
  });

  it('суффикс требует реальный id эпика из ответа tasks_start_feature', () => {
    expect(TEAM_OUTCOME_SUFFIX).toContain('id эпика из ответа tasks_start_feature');
  });
});

// Ревью R-B3D2, правка 1: обвязка исхода едет хвостом хода — разбор темы и аргументов
// механики не должен от неё зависеть. Прежний срез JSON «до конца текста» ломал
// JSON.parse: args панели/ревью/ред-тима терялись, тема становилась пустой
describe('разбор командных ходов с обвязкой исхода в хвосте', () => {
  it('JSON-механики: тема и чипы при обвязке не теряются', () => {
    for (const id of ['panel', 'review', 'redteam'] as const) {
      const text = buildTeamTurnText(id, 'Тема обсуждения', DEFAULT_TEAM_SETTINGS);
      const info = describeTeamTurn(text);
      expect(info, `${id}: ход опознан`).not.toBeNull();
      expect(info!.topic, `${id}: тема не пустая`).toBe('Тема обсуждения');
      expect(info!.chips.length, `${id}: чипы на месте`).toBeGreaterThan(0);
    }
  });

  it('JSON со скобками и кавычками внутри значений режется до парной скобки', () => {
    const text = '/panel-of-experts {"topic":"Задача с } и \\" внутри","rounds":2}\n\n' +
      'Обсуждение обязано кончиться исходом — без него сервер поставит карточку «завести фичу?».';
    const info = describeTeamTurn(text);
    expect(info!.topic).toBe('Задача с } и " внутри');
    expect(info!.chips).toContain('2 раунда');
  });

  it('строковые механики: первая пара кавычек — тема, обвязка её не сдвигает', () => {
    for (const id of ['consensus', 'interview', 'trace', 'sci'] as const) {
      const text = buildTeamTurnText(id, 'Тема обсуждения', DEFAULT_TEAM_SETTINGS);
      expect(describeTeamTurn(text)!.topic, `${id}: тема`).toBe('Тема обсуждения');
    }
  });

  it('дискуссия: тема — первая строка, обвязка в неё не попадает', () => {
    const text = buildTeamTurnText('discuss', 'Тема обсуждения', DEFAULT_TEAM_SETTINGS);
    expect(describeTeamTurn(text)!.topic).toBe('Тема обсуждения');
  });

  it('битый JSON с обвязкой — пустая тема, не падение', () => {
    const info = describeTeamTurn('/panel-of-experts {"topic":"незакрытый\n\nОбсуждение обязано');
    expect(info!.topic).toBe('');
  });
});

// Ревью R-B3D2, правка 3: ключевой чат фичи — по контракту feature.keySessionId,
// а не по виду связи chats: key в связях не отдаётся вовсе (ADR-031 §1), curator
// бывает и у чатов, чей ключевой — другой чат цепочки. Вид связи = ключевой чат
// скрывал рабочие механики там, где скрывать не надо
describe('ключевой чат фичи по feature.keySessionId', () => {
  const rows = (keySessionId: string | null) => [{
    feature: { keySessionId },
    link: { featureId: 'f1', kind: 'curator' as const, taskRole: null, stepRef: null, lane: null },
  }];

  it('curator при keySessionId другого чата — механики НЕ скрыты', () => {
    const keyChat = isFeatureKeyChat(rows('chat-key'), 'chat-curator');
    expect(keyChat).toBe(false);
    // Как в ChatPanel: вид чата по факту ключевости, механики — по нему
    expect(mechanicsForChat(keyChat ? 'key' : 'normal')).toEqual(TEAM_MECHANICS);
  });

  it('чат == keySessionId — ключевой, рабочие механики скрыты', () => {
    const keyChat = isFeatureKeyChat(rows('chat-key'), 'chat-key');
    expect(keyChat).toBe(true);
    const ids = mechanicsForChat(keyChat ? 'key' : 'normal').map(m => m.id);
    for (const id of ['autopilot', 'implement', 'qa'] as const)
      expect(ids).not.toContain(id);
  });

  it('keySessionId null — не ключевой ни для кого', () => {
    expect(isFeatureKeyChat(rows(null), 'chat-curator')).toBe(false);
  });

  it('несколько связей чата: ключевой, если хоть одна фича ведёт сюда', () => {
    const rows = [
      { feature: { keySessionId: 'chat-a' }, link: { featureId: 'f1', kind: 'curator' as const, taskRole: null, stepRef: null, lane: null } },
      { feature: { keySessionId: 'chat-b' }, link: { featureId: 'f2', kind: 'curator' as const, taskRole: null, stepRef: null, lane: null } },
    ];
    expect(isFeatureKeyChat(rows, 'chat-a')).toBe(true);
    expect(isFeatureKeyChat(rows, 'chat-c')).toBe(false);
  });
});

// Скрытие рабочих механик (ADR-043 П9): в штабе и ключевом чате фичи спринт, автопилот
// и QA-цикл скрыты — там работа идёт задачей фичи. Контекст чата — единственный вход
// скрытия; порядок — реестра (по ключу), фильтрация не переупорядочивает
describe('меню механик по контексту чата', () => {
  it('обычный чат показывает все механики', () => {
    expect(mechanicsForChat('normal')).toEqual(TEAM_MECHANICS);
  });

  it('штаб и ключевой чат скрывают рабочие одноходовки, остальное — на месте', () => {
    for (const chat of ['staff', 'key'] as const) {
      const ids = mechanicsForChat(chat).map(m => m.id);
      for (const id of ['autopilot', 'implement', 'qa'] as const)
        expect(ids, `${chat}: ${id} скрыт`).not.toContain(id);
      // Обсуждающие и «Запустить фичу командой» остаются: обсуждение — вход в фичу,
      // новая вводная в штабе — легальный ход
      expect(ids).toContain('implementMode');
      for (const id of DISCUSSION_MECHANIC_IDS)
        expect(ids).toContain(id);
    }
  });

  it('фильтрация сохраняет порядок реестра', () => {
    const full = TEAM_MECHANICS.map(m => m.id);
    const filtered = mechanicsForChat('staff').map(m => m.id);
    expect(full.filter(id => filtered.includes(id))).toEqual(filtered);
  });
});

// Словарь коротких имён (TeamMechanicBadge, TeamImplementBadge, teamPill в Composer) —
// единая точка сокращений для чипов, чтобы длинные названия не переполняли пилюлю
// на узкой ширине (320px). Полное имя остаётся в title/aria-label этих же чипов.
describe('короткие имена механик для чипов', () => {
  it('у каждой механики есть непустое короткое имя короче полного или равное ему', () => {
    for (const m of TEAM_MECHANICS) {
      expect(m.shortName.length).toBeGreaterThan(0);
      expect(m.shortName.length).toBeLessThanOrEqual(m.name.length);
    }
  });

  it('самые длинные полные названия сокращены заметно', () => {
    expect(teamMechanic('implementMode').shortName).toBe('КР');
    expect(teamMechanic('implement').shortName).toBe('КС');
    expect(teamMechanic('panel').shortName).toBe('Панель');
    expect(teamMechanic('review').shortName).toBe('Консилиум');
    expect(teamMechanic('redteam').shortName).toBe('Ред-тим');
  });
});

// Перевод механик на новые скиллы OMC: ultraqa/sciomc удалены в 5.8.x, qa едет на
// verify (цель словами + комментарий), sci — на research (тема в кавычках). Старые
// ходы лежат в истории дословно — детектор и разбор обязаны узнавать оба формата
describe('механики qa/sci: verify и research вместо ultraqa/sciomc', () => {
  it('qa-цикл собирается командой verify: цель словами, комментарий следом', () => {
    const text = buildTeamTurnText('qa', 'починить регрессию формы',
      { ...DEFAULT_TEAM_SETTINGS, qaTarget: 'lint' });
    expect(text.startsWith('/oh-my-claudecode:verify линт починить регрессию формы')).toBe(true);
    expect(detectTeamMechanic(text)).toBe('qa');
    const info = describeTeamTurn(text);
    expect(info!.chips).toEqual(['линт']);
    expect(info!.topic).toBe('починить регрессию формы');
  });

  it('qa без комментария: только цель — чип на месте, тема пуста', () => {
    const text = buildTeamTurnText('qa', '', DEFAULT_TEAM_SETTINGS);
    expect(text).toBe('/oh-my-claudecode:verify тесты');
    expect(describeTeamTurn(text)!.chips).toEqual(['тесты']);
    expect(describeTeamTurn(text)!.topic).toBe('');
  });

  it('старый qa-ход (ultraqa --build) по-прежнему распознаётся: чип «сборка» и тема', () => {
    const old = '/oh-my-claudecode:ultraqa --build починить регрессию формы';
    expect(detectTeamMechanic(old)).toBe('qa');
    const info = describeTeamTurn(old);
    expect(info!.chips).toEqual(['сборка']);
    expect(info!.topic).toBe('починить регрессию формы');
  });

  it('анализ кода собирается командой research с темой в кавычках', () => {
    const text = buildTeamTurnText('sci', 'разобрать утечку памяти', DEFAULT_TEAM_SETTINGS);
    expect(text.startsWith('/oh-my-claudecode:research "разобрать утечку памяти"')).toBe(true);
    expect(detectTeamMechanic(text)).toBe('sci');
    expect(describeTeamTurn(text)!.topic).toBe('разобрать утечку памяти');
  });

  it('старый sci-ход (sciomc) по-прежнему распознаётся: тема из кавычек', () => {
    const old = '/oh-my-claudecode:sciomc "разобрать утечку памяти"';
    expect(detectTeamMechanic(old)).toBe('sci');
    expect(describeTeamTurn(old)!.topic).toBe('разобрать утечку памяти');
  });
});
