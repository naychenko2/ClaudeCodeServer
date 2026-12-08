// Обратная совместимость детектора механик после переименования «Командная реализация»
// → «Командный спринт»: отправленные ходы `/team-implement {JSON}` лежат в истории
// дословно, и карточка в ленте (плюс превью в списке чатов) рисуется по префиксу.
// Если id механики поменять, старые ходы превратятся в сырой JSON.
import { describe, it, expect } from 'vitest';
import {
  detectTeamMechanic, describeTeamTurn, teamTurnPreview, teamMechanic, buildTeamTurnText,
  mechanicsForChat, DISCUSSION_MECHANIC_IDS, TEAM_OUTCOME_SUFFIX,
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
      expect(text).toContain('<team:outcome feature="id_эпика"/>');
      expect(text).toContain('<team:outcome declined>');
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
