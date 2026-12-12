// Подписи бейджа режима «Командная реализация»: «волна N из M» берёт M из планового
// числа волн (plannedWaves).
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { ChatItem, ServerMessage, SessionTeamImplement, TeamEscalationKind, TeamPlan, TeamWaveLiveness, TeamWavePulse, TeamWaveTask } from '../../types';
import { findOpenEscalations } from '../../components/chat/EscalationStickyBanner';
import {
  teamImplementBadgeText, teamImplementStageShort, teamImplementTone,
  teamImplementBadgeAt, TEAM_IMPLEMENT_STOPPED_BADGE_FULL, TEAM_IMPLEMENT_STOPPED_BADGE_SHORT,
  teamEscalationTone, teamEscalationInformational, teamEscalationDetailsMarkdown,
  teamImplementSwitchesMode, teamImplementModeHeld, teamImplementModeWarning,
  teamPlanRunLabel, TEAM_IMPLEMENT_MODE_HELD, TEAM_IMPLEMENT_AUTO_TITLE,
  teamPlanningIndicatorVisible, teamPlanningElapsedLabel, teamPlanningDoneText,
  TEAM_PLANNING_TITLE, TEAM_PLANNING_TEXT,
  itemIdxToNodePos, computeJumpHidden,
  teamPulseTone, teamPulseActivityLabel, teamPulseMeaning, teamPulseBadgeText,
  teamPulseBadgeShort, teamWaveTaskStatusLabel, teamWaveTaskRunningLabel,
  teamWaveTasksSorted, TEAM_IMPLEMENT_SHORT_NAME,
  isTeamWavePulseStale, TEAM_WAVE_PULSE_STALE_MS,
  isEscalationAwaitingStage,
  isFeatureStalledEscalation, hasOpenFeatureStalledCard, teamEscalationCtxMode,
  isDiscussionOutcomeEscalation, hasOpenDiscussionOutcomeCard,
  isTeamEscalationKindKnown,
} from '../teamImplement';
import { applyServerMessage, initialChatState, type ChatState } from '../chatReducer';

// Включение режима меняет чужую настройку — режим прав чата (SessionManager.
// SetTeamImplementAsync переводит acceptEdits/bypass в auto). Предупреждение показываем
// только там, где переключать есть что, и подписи берём из MODE_META, а не свои
describe('предупреждение о смене режима прав чата', () => {
  it('переключение будет только из «Авто-правок» и «Без ограничений»', () => {
    expect(teamImplementSwitchesMode('acceptEdits')).toBe(true);
    expect(teamImplementSwitchesMode('bypass')).toBe(true);
  });

  it('в спрашивающих режимах переключать нечего — строки нет', () => {
    for (const m of ['default', 'plan', 'auto', 'dontAsk'] as const)
      expect(teamImplementSwitchesMode(m)).toBe(false);
  });

  it('текст называет режимы их подписями из интерфейса', () => {
    expect(teamImplementModeWarning('acceptEdits'))
      .toBe('Режим прав чата переключится с «Авто-правки» на «Авто»'
        + ' — иначе координатор сможет писать файлы в обход правила');
    expect(teamImplementModeWarning('bypass')).toContain('с «Без ограничений» на «Авто»');
  });

  it('сноска в поповере — только пока чат в удерживаемом режиме', () => {
    expect(teamImplementModeHeld('auto')).toBe(true);
    expect(teamImplementModeHeld('acceptEdits')).toBe(false);
    expect(teamImplementModeHeld('default')).toBe(false);
    expect(TEAM_IMPLEMENT_MODE_HELD).toContain('«Авто»');
  });
});

describe('подписи бейджа командной реализации', () => {
  it('план в две волны показывает «волна 1» — без «из 2» (компактнее)', () => {
    expect(teamImplementBadgeText('wave', 1, 2)).toBe('КР · волна 1');
    expect(teamImplementStageShort('wave', 1, 2)).toBe('волна 1/2');
  });

  it('до запуска плана (plannedWaves = 0) число волн не выдумывается', () => {
    expect(teamImplementBadgeText('wave', 1, 0)).toBe('КР · волна 1');
    expect(teamImplementStageShort('wave', 1, 0)).toBe('волна 1');
  });

  it('остальные стадии подписаны текстами продуктового плана', () => {
    expect(teamImplementBadgeText('planning', 0, 0)).toBe('КР · планирование');
    expect(teamImplementBadgeText('awaitingDecision', 2, 3)).toBe('КР · нужно решение');
    expect(teamImplementBadgeText('idle', 2, 3)).toBe('КР · ждёт задачу');
  });

  // Интервью и проверка — стадии непрерывного контура (Э8/Э6): бейдж обязан их
  // показывать дословно, пока штаб спрашивает человека и пока идёт проверка волны
  it('стадии interview и checking подписаны и имеют короткие формы маркера', () => {
    expect(teamImplementBadgeText('interview', 0, 0)).toBe('КР · интервью');
    expect(teamImplementStageShort('interview', 0, 0)).toBe('вопросы');
    expect(teamImplementBadgeText('checking', 1, 2)).toBe('КР · проверка');
    expect(teamImplementStageShort('checking', 1, 2)).toBe('проверка');
  });

  it('тон стадий: интервью ждёт человека, проверка — работа команды', () => {
    expect(teamImplementTone('interview')).toBe('wait');
    expect(teamImplementTone('checking')).toBe('work');
  });

  // Ожидание вводной — не работа и не «стоит и ждёт решения»: тон muted (в бейдже
  // из-за него же гаснет пульс точки), в узкой строке списка чатов — «ожидает»
  it('стадия idle — muted-тон и короткая форма для маркера чата', () => {
    expect(teamImplementTone('idle')).toBe('idle');
    expect(teamImplementStageShort('idle', 0, 0)).toBe('ожидает');
    expect(teamImplementTone('wave')).toBe('work');
    expect(teamImplementTone('awaitingDecision')).toBe('wait');
  });
});

// Бейдж при остановленной практике (прод 28.08.2026: человек нажал «Остановить»,
// бэк прислал stopped=true, а бейдж продолжал показывать «волна 1 из 2» тоном
// «работаем» — человек не понимал, остановилось ли, и жал «Остановить» второй
// раз). Поповер уже показывал TEAM_IMPLEMENT_STOPPED_HINT, но сам бейдж молчал
// — главный визуальный сигнал должен кричать «остановлено» сразу, а живой пульс
// от дорабатывающих исполнителей не должен это перебивать
describe('бейдж при остановленной практике', () => {
  const waveState = (over: Partial<SessionTeamImplement> = {}): SessionTeamImplement => ({
    stage: 'wave', waveNumber: 1, plannedWaves: 2, autoWaves: true, stopped: false,
    executorPersonaIds: [], coordinatorNoCode: true, planVersion: 0,
    ...over,
  });

  const alivePulse: TeamWavePulse = {
    stage: 'wave', waveNumber: 1, plannedWaves: 2,
    tasksActive: 2, tasksTotal: 5,
    lastActivityAt: '2026-08-28T11:00:00Z', quietSeconds: 60, liveness: 'alive',
  };

  it('полная подпись бейджа — дословно из спеки, без wire-токенов', () => {
    expect(TEAM_IMPLEMENT_STOPPED_BADGE_FULL).toBe(`${TEAM_IMPLEMENT_SHORT_NAME} · остановлено`);
    expect(TEAM_IMPLEMENT_STOPPED_BADGE_SHORT).toBe(`${TEAM_IMPLEMENT_SHORT_NAME} · остановлено`);
    // Продуктовый язык, без stopped/bool-токенов в тексте — та же договорённость,
    // что для teamPulseMeaning: «похоже, зависло», а не «stalled»
    expect(TEAM_IMPLEMENT_STOPPED_BADGE_FULL).not.toMatch(/\bstopped\b/i);
    expect(TEAM_IMPLEMENT_STOPPED_BADGE_SHORT).not.toMatch(/\bstopped\b/i);
    // Полная и короткая формы стартуют одинаково — обе сокращаются до «КР · …»
    expect(TEAM_IMPLEMENT_STOPPED_BADGE_FULL.startsWith(`${TEAM_IMPLEMENT_SHORT_NAME} · `)).toBe(true);
  });

  it('stopped без livePulse: бейдж показывает «остановлено» и спокойный тон', () => {
    const r = teamImplementBadgeAt(waveState({ stopped: true }), null);
    expect(r.full).toBe('КР · остановлено');
    expect(r.short).toBe('КР · остановлено');
    expect(r.tone).toBe('wait');
  });

  // Ключевая регрессия: живой пульс волны приходит и при stopped (исполнители
  // дорабатывают начатое), но бейдж обязан показывать остановку — это главное,
  // что человек должен увидеть, а не «волна 1 из 2 · 2/5 · активность»
  it('stopped + живой пульс: подпись и тон остаются про остановку, пульс не перебивает', () => {
    const r = teamImplementBadgeAt(waveState({ stopped: true }), alivePulse);
    expect(r.full).toBe('КР · остановлено');
    expect(r.short).toBe('КР · остановлено');
    expect(r.tone).toBe('wait');
    // Никаких следов пульса — иначе «волна 1 из 2» и «2/5» просочились бы в бейдж
    expect(r.full).not.toContain('волна');
    expect(r.short).not.toContain('2/5');
    expect(r.full).not.toContain('активность');
  });

  it('stopped + пульс со stalled liveness: тон всё равно wait (спокойный), не danger', () => {
    // Даже если процесс штаба «умер», при stopped главное сообщение — остановка,
    // а не «похоже, зависло». Это согласуется с постановкой: «спокойный стоим и
    // ждём человека». Иначе бейдж метался бы между двумя тревожными сообщениями
    const stalledPulse: TeamWavePulse = { ...alivePulse, liveness: 'stalled', quietSeconds: 2400 };
    const r = teamImplementBadgeAt(waveState({ stopped: true }), stalledPulse);
    expect(r.tone).toBe('wait');
  });

  // Без stopped — пульс и стадия работают как раньше. Регрессия: рефакторинг
  // teamImplementBadgeAt не должен сломать пульсовую ветку
  it('без stopped + живой пульс: подпись и тон по livePulse, как раньше', () => {
    const r = teamImplementBadgeAt(waveState(), alivePulse);
    expect(r.full).toContain('волна 1');
    expect(r.full).toContain('2/5');
    expect(r.short).toBe(`${TEAM_IMPLEMENT_SHORT_NAME} · 2/5 · работает`);
    expect(r.tone).toBe('work');
  });

  it('без stopped + без livePulse: подпись и тон по стадии режима', () => {
    const r = teamImplementBadgeAt(waveState({ stage: 'confirming', waveNumber: 0 }), null);
    expect(r.full).toBe('КР · ждёт подтверждения');
    expect(r.tone).toBe('wait');
  });
});

describe('карточка эскалации: тон и разбор деталей', () => {
  // Добавочная волна (Э5) — не проблема и не запрос решения: работа уже идёт,
  // поэтому карточка не должна выглядеть как warning «команда встала и ждёт тебя»
  it('waveAdded — штатный ход событий, информационная карточка', () => {
    expect(teamEscalationTone('waveAdded')).toBe('work');
    expect(teamEscalationInformational('waveAdded')).toBe(true);
  });

  // Серия пробуждений без прогресса (12.12.2026) — информационный вид (зеркало
  // IsInformational бэка: WaveAdded ИЛИ CoordinatorSpinning). Тон — спокойный:
  // янтарный warning читался бы «команда встала и ждёт тебя» (ревью 36eacca2, канд.4).
  // Вид — знакомый фронту: карточка рисуется с actions, а не как незнакомая
  it('coordinatorSpinning — спокойный тон, информационная и знакомая карточка', () => {
    expect(teamEscalationTone('coordinatorSpinning')).toBe('muted');
    expect(teamEscalationInformational('coordinatorSpinning')).toBe(true);
    expect(isTeamEscalationKindKnown('coordinatorSpinning')).toBe(true);
  });

  it('остальные виды остаются как были, решения ждут только они', () => {
    expect(teamEscalationTone('blocker')).toBe('warning');
    expect(teamEscalationTone('waveGate')).toBe('success');
    expect(teamEscalationTone('stopped')).toBe('muted');
    expect(teamEscalationInformational('waveGate')).toBe(false);
  });

  // «Нужны уточнения» (Э8) — пауза, а не проблема: планировщику нужны ответы человека,
  // поэтому тон спокойный, как у остановки по команде, а не warning «что-то сломалось».
  // Карточка при этом ждёт решения — информационной она не является
  it('needsClarification — спокойный тон паузы, но карточка ждёт решения', () => {
    expect(teamEscalationTone('needsClarification')).toBe('muted');
    expect(teamEscalationInformational('needsClarification')).toBe(false);
  });

  // Бэкенд заводит новые виды раньше, чем фронт про них узнаёт: незнакомый токен
  // обязан отрисоваться дефолтной карточкой, а не уронить ленту исключением
  it('незнакомый с бэка kind не роняет карточку — дефолтный warning', () => {
    const unknown = 'somethingNewFromBackend' as TeamEscalationKind;
    expect(teamEscalationTone(unknown)).toBe('warning');
    expect(teamEscalationInformational(unknown)).toBe(false);
  });

  // Состав под-задач приходит строками «— Заголовок (волна N)»: длинное тире markdown
  // маркером списка не считает, поэтому перед рендером приводим его к «- ». Блок списка
  // отбивается пустыми строками — иначе строка под последним пунктом уезжает внутрь него
  it('состав под-задач становится markdown-списком, отбитым от абзацев', () => {
    const details = [
      'Под-задач: 2 · волн: 1 · исполнителей: 2.',
      '— Экспорт в XLSX (волна 1)',
      '— Кнопка выгрузки (волна 1)',
      'Работа уже идёт: авто-волны включены, и подтверждения она не ждёт.',
    ].join('\n');
    expect(teamEscalationDetailsMarkdown(details)).toBe([
      'Под-задач: 2 · волн: 1 · исполнителей: 2.',
      '',
      '- Экспорт в XLSX (волна 1)',
      '- Кнопка выгрузки (волна 1)',
      '',
      'Работа уже идёт: авто-волны включены, и подтверждения она не ждёт.',
    ].join('\n'));
  });

  it('уже дефисный список не ломается, короткое тире — тоже список', () => {
    expect(teamEscalationDetailsMarkdown('- Экспорт в XLSX (волна 1)')).toBe('- Экспорт в XLSX (волна 1)');
    expect(teamEscalationDetailsMarkdown('– Кнопка выгрузки (волна 2)')).toBe('- Кнопка выгрузки (волна 2)');
  });

  // Тире внутри строки — это тире текста, а не маркер: трогать его нельзя
  it('обычный абзац не меняется, тире внутри строки остаётся тире', () => {
    const text = 'Под-задача «Экспорт» провалилась дважды — перевыдача не помогла.';
    expect(teamEscalationDetailsMarkdown(text)).toBe(text);
  });

  it('готовые абзацы через пустую строку и пустой details', () => {
    expect(teamEscalationDetailsMarkdown('Волна 2 не стартовала целиком.\n\nБюджет: задачи 6 из 6'))
      .toBe('Волна 2 не стартовала целиком.\n\nБюджет: задачи 6 из 6');
    expect(teamEscalationDetailsMarkdown('')).toBe('');
  });
});

// Полоса «Практика ждёт вашего решения»: видна, только если есть открытая карточка
// И стадия её ждёт. Предикат — единая точка для ChatPanel и TeamPlanSimPage.
// Раньше полоса висела по одному признаку — есть ли открытая карточка — и не гасла
// после решения координатора. Прод-инцидент 2026-09 с двумя снятыми задачами
describe('isEscalationAwaitingStage — предикат полосы над композером', () => {
  const esc = (over: { resolved?: boolean; kind?: TeamEscalationKind } = {}) => ({
    resolved: false,
    kind: 'blocker' as TeamEscalationKind,
    ...over,
  });

  // Главный кейс прод-инцидента: открытая карточка блокера на стадии planning —
  // координатор ещё НЕ ждёт решения, снимать задачу нельзя. Полоса НЕ рисуется
  it('открытая карточка блокера на стадии planning — полосы нет', () => {
    expect(isEscalationAwaitingStage(esc(), 'planning')).toBe(false);
  });

  it('открытая карточка блокера на стадии wave (исполнители работают) — полосы нет', () => {
    expect(isEscalationAwaitingStage(esc(), 'wave')).toBe(false);
  });

  // Стандартный путь: эскалация пришла → стадия перешла в awaitingDecision → полоса
  it('открытая карточка блокера на awaitingDecision — полоса видна', () => {
    expect(isEscalationAwaitingStage(esc(), 'awaitingDecision')).toBe(true);
  });

  it('продуктовая развилка тоже ждёт awaitingDecision', () => {
    expect(isEscalationAwaitingStage(esc({ kind: 'productDecision' }), 'awaitingDecision')).toBe(true);
    expect(isEscalationAwaitingStage(esc({ kind: 'productDecision' }), 'planning')).toBe(false);
  });

  // needsClarification (Э8) — тупик в волне, ждёт интервью, не awaitingDecision
  it('needsClarification ждёт стадии interview', () => {
    expect(isEscalationAwaitingStage(esc({ kind: 'needsClarification' }), 'interview')).toBe(true);
    // На awaitingDecision — это совсем другая стадия, needsClarification там НЕ ждёт
    expect(isEscalationAwaitingStage(esc({ kind: 'needsClarification' }), 'awaitingDecision')).toBe(false);
  });

  // Информационная карточка (waveAdded) — работа уже идёт, никогда не считается
  it('waveAdded (информационная) никогда не считается открытой по полосе', () => {
    for (const stage of ['planning', 'interview', 'awaitingDecision', 'wave', 'checking', 'idle', 'confirming'] as const) {
      expect(isEscalationAwaitingStage(esc({ kind: 'waveAdded' }), stage)).toBe(false);
    }
  });

  // Серия пробуждений без прогресса (12.12.2026) — второй информационный вид
  // (зеркало IsInformational бэка: WaveAdded ИЛИ CoordinatorSpinning). Регрессия
  // ревью 36eacca2 (канд.4): карточка-информация при стадии awaitingDecision
  // попадала в полосу «Практика ждёт вашего решения» и вела к карточке без действий
  it('coordinatorSpinning (информационная) никогда не считается открытой по полосе', () => {
    for (const stage of ['planning', 'interview', 'awaitingDecision', 'wave', 'checking', 'idle', 'confirming'] as const) {
      expect(isEscalationAwaitingStage(esc({ kind: 'coordinatorSpinning' }), stage)).toBe(false);
    }
  });

  // Счётчик «ещё N» в полосе — (длина списка открытых − 1): спиннинг-карточка не
  // попадает ни в полосу, ни в счётчик, а настоящая открытая карточка при этом видна
  it('спиннинг-карточка не в полосе и не в счётчике «ещё N» — реальная карточка есть', () => {
    const escItem = (id: string, kind: TeamEscalationKind): ChatItem => ({
      kind: 'team_escalation', escalationId: id,
      escalation: {
        id, kind, title: `Карточка ${kind}`, details: '', actions: [],
        wave: 0, resolved: false, chosenActionId: null,
      },
    });
    const items = [escItem('e-spin', 'coordinatorSpinning'), escItem('e-block', 'blocker')];
    const open = findOpenEscalations(items, 'awaitingDecision');
    expect(open).toHaveLength(1);
    expect(open[0].item.escalation.kind).toBe('blocker');
  });

  // Стадии нет — режим выключен или ещё не пришла. Полоса висит только если есть
  // реальная стадия, иначе получалась бы ложь «ждём вашего решения» в обычном чате
  // (прод-инцидент: открытая team_escalation из истории, режима уже нет)
  it('без стадии (null) полосы нет — открытая в истории карточка не рисуется', () => {
    expect(isEscalationAwaitingStage(esc(), null)).toBe(false);
    expect(isEscalationAwaitingStage(esc(), undefined)).toBe(false);
  });

  // Уже решённая карточка — и без проверки стадии полоса не рисуется
  it('погашенная карточка полосу не показывает — даже если стадия совпала', () => {
    expect(isEscalationAwaitingStage(esc({ resolved: true }), 'awaitingDecision')).toBe(false);
    expect(isEscalationAwaitingStage(esc({ resolved: true }), 'interview')).toBe(false);
  });

  // Граничные оставшиеся виды — все они ждут awaitingDecision (это правило,
  // и тесты ниже стоят на страже — если кто-то добавит новый kind, не подумав
  // о предикате, эти тесты укажут, что делать с дефолтом)
  it('все основные виды эскалации ждут awaitingDecision', () => {
    const kinds: TeamEscalationKind[] = [
      'blocker', 'taskFailed', 'planDeviation', 'checkFailed', 'productDecision',
      'waveStalled', 'waveGate', 'stopped',
    ];
    for (const kind of kinds) {
      expect(isEscalationAwaitingStage(esc({ kind }), 'awaitingDecision'))
        .toBe(true);
      // А на planning они НЕ открыты по полосе (нужна своя стадия)
      expect(isEscalationAwaitingStage(esc({ kind }), 'planning'))
        .toBe(false);
    }
  });
});

// Свёрнутая карточка запущенного плана: «идёт волна N из M» — только у текущего
// плана и только пока волна реально идёт. После завершения итерации (idle,
// waveNumber=0) и у старой версии плана (v1 после перепланирования) карточка
// обязана показывать честное «План запущен», а не вечную «волну 1 из 2»
describe('подпись свёрнутой карточки запущенного плана', () => {
  const plan = (id: string, waveCount: number) =>
    ({ id, waveCount }) as TeamPlan;

  it('идущая волна текущего плана подписана номером и потолком самого плана', () => {
    expect(teamPlanRunLabel(plan('p1', 2), { waveNumber: 1, planCardId: 'p1' }))
      .toBe('План запущен — идёт волна 1 из 2');
  });

  it('после завершения итерации (idle, waveNumber=0) волна не «идёт»', () => {
    expect(teamPlanRunLabel(plan('p1', 2), { waveNumber: 0, planCardId: 'p1' }))
      .toBe('План запущен');
  });

  it('старая версия плана не берёт ход волн чужого (текущего) плана', () => {
    expect(teamPlanRunLabel(plan('p1', 2), { waveNumber: 1, planCardId: 'p2' }))
      .toBe('План запущен');
  });

  it('план в одну волну и режим выключен (ctx=null) — без номера волны', () => {
    expect(teamPlanRunLabel(plan('p1', 1), { waveNumber: 1, planCardId: 'p1' }))
      .toBe('План запущен');
    expect(teamPlanRunLabel(plan('p1', 3), null)).toBe('План запущен');
  });
});

describe('тексты по спеке', () => {
  // Пунктуация тултипа чипа «Авто»: два предложения разделены точкой, а не склеены
  // запятой: «Не спрашивать перед стартом. Команда работает сама, волна за волной».
  // Бюджет итерации снят (фича «Снять бюджетные лимиты», 12.12.2026) — про остаток
  // в тексте быть не должно
  it('тултип чипа «Авто» разделяет предложения точкой', () => {
    expect(TEAM_IMPLEMENT_AUTO_TITLE).toContain('стартом. Команда работает сама');
    expect(TEAM_IMPLEMENT_AUTO_TITLE).not.toMatch(/бюджет/i);
  });
});

// Снятие budgetExhausted (12.12.2026): объединение TeamEscalationKind сняло вид,
// но в старых транскриптах он остаётся. Предикат неизвестного вида — основа правила
// «текст без действий» в TeamEscalationView
describe('isTeamEscalationKindKnown — виды, которые фронт знает', () => {
  it('все виды объединения известны', () => {
    const kinds: TeamEscalationKind[] = [
      'blocker', 'taskFailed', 'planDeviation', 'checkFailed', 'productDecision',
      'waveStalled', 'waveGate', 'stopped', 'waveAdded', 'needsClarification',
      'feature_stalled', 'discussionOutcome',
    ];
    for (const kind of kinds) expect(isTeamEscalationKindKnown(kind)).toBe(true);
  });

  it('снятый budgetExhausted и незнакомый wire-токен — неизвестные виды', () => {
    expect(isTeamEscalationKindKnown('budgetExhausted')).toBe(false);
    expect(isTeamEscalationKindKnown('какой-то-новый-вид')).toBe(false);
  });
});

// Плашка «Команда готовит план…» на стадии планирования: появляется с входом
// в стадию и гаснет с карточкой плана или отказа (двух сообщений об одном быть
// не должно). Фикстуры повторяют форму событий team_implement/team_escalation.
describe('индикатор паузы планирования', () => {
  const state = (over: Partial<SessionTeamImplement> = {}): SessionTeamImplement => ({
    stage: 'planning', waveNumber: 0, plannedWaves: 0, autoWaves: true, stopped: false,
    executorPersonaIds: [], coordinatorNoCode: true, planVersion: 0,
    ...over,
  });

  const escalation = (resolved: boolean): ChatItem => ({
    kind: 'team_escalation', escalationId: 'e1',
    escalation: {
      id: 'e1', kind: 'productDecision', title: 'План не построился', details: '',
      actions: [{ id: 'retryPlan', label: 'Повторить планирование' }],
      taskId: null, wave: 0, resolved, chosenActionId: null,
    },
  });

  it('виден на стадии планирования', () => {
    expect(teamPlanningIndicatorVisible(state(), [])).toBe(true);
  });

  it('вне планирования не показывается — interview трогать нельзя, остальные стадии не молчат', () => {
    for (const stage of ['interview', 'confirming', 'wave', 'awaitingDecision', 'checking', 'idle'] as const)
      expect(teamPlanningIndicatorVisible(state({ stage }), [])).toBe(false);
  });

  it('остановленная практика не «готовит план»', () => {
    expect(teamPlanningIndicatorVisible(state({ stopped: true }), [])).toBe(false);
  });

  it('открытая карточка отказа гасит плашку — двух сообщений об одном быть не должно', () => {
    expect(teamPlanningIndicatorVisible(state(), [escalation(false)])).toBe(false);
  });

  it('погашенная карточка (повторное планирование) плашку возвращает', () => {
    expect(teamPlanningIndicatorVisible(state(), [escalation(true)])).toBe(true);
  });

  it('режим выключен (null) — плашки нет', () => {
    expect(teamPlanningIndicatorVisible(null, [])).toBe(false);
    expect(teamPlanningIndicatorVisible(undefined, [])).toBe(false);
  });

  it('течение времени: первую минуту «меньше минуты», дальше — полные минуты', () => {
    const t0 = 1_000_000;
    expect(teamPlanningElapsedLabel(t0, t0)).toBe('меньше минуты');
    expect(teamPlanningElapsedLabel(t0, t0 + 59_000)).toBe('меньше минуты');
    expect(teamPlanningElapsedLabel(t0, t0 + 60_000)).toBe('уже 1 мин');
    expect(teamPlanningElapsedLabel(t0, t0 + 150_000)).toBe('уже 2 мин');
    expect(teamPlanningElapsedLabel(t0, t0 + 4 * 60_000 + 30_000)).toBe('уже 4 мин');
  });

  it('отрицательная разница (рассинхрон часов) не роняет подпись', () => {
    expect(teamPlanningElapsedLabel(2_000, 1_000)).toBe('меньше минуты');
  });

  it('тексты объясняют, что пауза нормальна и займёт время', () => {
    expect(TEAM_PLANNING_TITLE).toBe('Команда готовит план…');
    expect(TEAM_PLANNING_TEXT).toContain('может занять несколько минут');
  });

  // Событие team_planning (live) точнее стадии: не ждёт записи файла плана на диск
  // между «планировщик закончил» и переключением стадии режима
  it('live=null — событие уже сказало «закончил», плашка гаснет даже если стадия ещё planning', () => {
    expect(teamPlanningIndicatorVisible(state(), [], null)).toBe(false);
  });

  it('live={startedAt} — плашка видна даже если стадия ещё не долетела (planning)', () => {
    expect(teamPlanningIndicatorVisible(state(), [], { startedAt: 1_000 })).toBe(true);
  });

  it('live не пришёл (undefined) — решает только стадия, как раньше', () => {
    expect(teamPlanningIndicatorVisible(state(), [], undefined)).toBe(true);
    expect(teamPlanningIndicatorVisible(state({ stage: 'confirming' }), [], undefined)).toBe(false);
  });

  it('остановка и отказ сильнее live: stopped и открытая карточка всё равно гасят', () => {
    expect(teamPlanningIndicatorVisible(state({ stopped: true }), [], { startedAt: 1_000 })).toBe(false);
    expect(teamPlanningIndicatorVisible(state(), [escalation(false)], { startedAt: 1_000 })).toBe(false);
  });
});

// Строка-итог успешного планирования («видно, что он сделал») — короткая, без состава плана
// (тот несёт карточка team_plan следом), только счётчики и грубое время
describe('teamPlanningDoneText', () => {
  it('склоняет под-задачи и волны, время — в секундах до минуты', () => {
    expect(teamPlanningDoneText(1, 1, 5_000)).toBe('План собран — 1 под-задача · 1 волна · за 5 с');
    expect(teamPlanningDoneText(5, 2, 46_000)).toBe('План собран — 5 под-задач · 2 волны · за 46 с');
    expect(teamPlanningDoneText(3, 3, 3_000)).toBe('План собран — 3 под-задачи · 3 волны · за 3 с');
  });

  it('от минуты и дальше — целые минуты', () => {
    expect(teamPlanningDoneText(2, 1, 90_000)).toBe('План собран — 2 под-задачи · 1 волна · за 2 мин');
  });

  it('waveCount=0 — волну не упоминаем (план ещё не считал волны)', () => {
    expect(teamPlanningDoneText(1, 0, 1_000)).toBe('План собран — 1 под-задача · за 1 с');
  });
});

// Симуляция потока событий: те же wire-сообщения, что шлёт бэкенд, прогоняются
// через редьюсер; плашка обязана появиться на входе в планирование и уйти при
// карточке плана (стадия confirming) или карточке отказа (стадия остаётся planning)
describe('индикатор планирования: поток событий через редьюсер', () => {
  const teamImplementMsg = (over: Partial<Extract<ServerMessage, { type: 'team_implement' }>> = {}) =>
    ({
      type: 'team_implement', active: true, stage: 'planning', waveNumber: 0,
      autoWaves: true, coordinatorPersonaId: 'p-coord', plannerPersonaId: 'p-plan',
      executorPersonaIds: ['p-1'], planCardId: null, modeLocked: true,
      ...over,
    }) as unknown as ServerMessage;

  const teamPlanMsg: ServerMessage = {
    type: 'team_plan', planId: 'plan-1', resolved: false, approved: null,
    plan: {
      id: 'plan-1', request: 'сделать фичу', summary: 'делаем фичу', createdAt: '2026-08-04T12:00:00Z',
      waveCount: 1, executorCount: 1, subtasks: [], version: 1, assumptions: [], changes: [],
    },
  };

  const visible = (s: ChatState) => teamPlanningIndicatorVisible(
    s.teamImplement && s.teamImplement.active ? s.teamImplement : null, s.items);

  it('планирование → карточка плана: плашка появляется и уходит', () => {
    let s = applyServerMessage(initialChatState(), teamImplementMsg());
    expect(visible(s)).toBe(true);
    // Бэкенд сначала двигает стадию в confirming, затем публикует карточку плана
    s = applyServerMessage(s, teamImplementMsg({ stage: 'confirming', planCardId: 'plan-1', modeLocked: false }));
    expect(visible(s)).toBe(false);
    s = applyServerMessage(s, teamPlanMsg);
    expect(visible(s)).toBe(false);
    expect(s.items.some(i => i.kind === 'team_plan')).toBe(true);
  });

  it('планирование → отказ планировщика: плашку гасит карточка, стадия остаётся planning', () => {
    let s = applyServerMessage(initialChatState(), teamImplementMsg());
    expect(visible(s)).toBe(true);
    s = applyServerMessage(s, {
      type: 'team_escalation', escalationId: 'e1', kind: 'productDecision',
      title: 'План не построился: планировщик не уложился во время', details: '',
      actions: [{ id: 'retryPlan', label: 'Повторить планирование' }],
      taskId: null, wave: 0, resolved: false, chosenActionId: null,
    });
    // Стадия не менялась — планирование по-прежнему, но практика ждёт человека
    expect(s.teamImplement?.stage).toBe('planning');
    expect(visible(s)).toBe(false);
  });

  it('повторное планирование после отказа: карточка погашена, плашка снова видна', () => {
    let s = applyServerMessage(initialChatState(), teamImplementMsg());
    s = applyServerMessage(s, {
      type: 'team_escalation', escalationId: 'e1', kind: 'productDecision',
      title: 'План не построился', details: '',
      actions: [{ id: 'retryPlan', label: 'Повторить планирование' }],
      taskId: null, wave: 0, resolved: false, chosenActionId: null,
    });
    // Ответ человека переиздаёт карточку погашенной и возвращает стадию planning
    s = applyServerMessage(s, {
      type: 'team_escalation', escalationId: 'e1', kind: 'productDecision',
      title: 'План не построился', details: '',
      actions: [{ id: 'retryPlan', label: 'Повторить планирование' }],
      taskId: null, wave: 0, resolved: true, chosenActionId: 'retryPlan',
    });
    s = applyServerMessage(s, teamImplementMsg());
    expect(visible(s)).toBe(true);
  });
});

// === Э2: пульс волны (liveness → тон/текст, эфемерность, форматирование активности) ===
// Маппинг liveness на тон — единственная точка для бейджа/поповера. Тест пишет
// каждое значение как комментарий «почему именно этот тон»: alive — живой ритм,
// quiet — спокойное предупреждение, stalled/dead — нужна реакция
describe('пульс волны: тон и пояснения', () => {
  const LIVENESS_TONE: Record<TeamWaveLiveness, 'work' | 'warning' | 'danger'> = {
    alive: 'work',
    quiet: 'warning',
    stalled: 'danger',
    dead: 'danger',
  };
  for (const liveness of ['alive', 'quiet', 'stalled', 'dead'] as const) {
    it(`liveness=${liveness} → тон ${LIVENESS_TONE[liveness]}`, () => {
      expect(teamPulseTone(liveness)).toBe(LIVENESS_TONE[liveness]);
    });
  }

  it('незнакомый liveness с бэка падает в danger — лучше лишний раз предупредить', () => {
    // Известная договорённость на бэке: «похоже, зависло» — опасный класс.
    // Тихий default сломал бы инвариант безопасности
    expect(teamPulseTone('unknown_liveness' as TeamWaveLiveness)).toBe('danger');
  });

  // Тон продукта — «не stalled, а похоже, зависло»: штатный сценарий (сборка, тесты)
  // действительно занимает время, и тревожный warning тут был бы ложной тревогой.
  // На stalled/dead тон сдвигается к опасному — там бездействие штаба уже мешает
  it('«Что это значит» для каждого liveness — без сырых wire-токенов', () => {
    expect(teamPulseMeaning('alive')).toBe('Штаб работает: исполнители отвечают в обычном ритме');
    expect(teamPulseMeaning('quiet')).toContain('сборка');
    expect(teamPulseMeaning('stalled')).toMatch(/похоже, зависло/i);
    expect(teamPulseMeaning('dead')).toContain('остановлен');
    // Никаких 'alive' / 'stalled' / 'dead' в тексте — продуктовый язык
    for (const liveness of ['alive', 'quiet', 'stalled', 'dead'] as const) {
      expect(teamPulseMeaning(liveness)).not.toMatch(/\b(alive|quiet|stalled|dead)\b/i);
    }
  });
});

// Подпись активности в бейдже и поповере строится по серверным секундам тишины:
// считать по Date.now() на клиенте нельзя — дрейф часов расходился бы с бэком,
// и «N мин назад» перестало бы совпадать с реальной тишиной на сервере
describe('пульс волны: подпись активности по серверным quietSeconds', () => {
  // Время из бейджа убрали намеренно — в узкой ширине «N мин назад» съедало
  // пиксели у боевой сводки «2/5», а состояние само по себе уже сигнализирует
  // (зависло vs работает). Считаем соответствие liveness → строке.
  const pulse = (liveness: TeamWaveLiveness, _quietSeconds: number): TeamWavePulse => ({
    stage: 'wave', waveNumber: 1, plannedWaves: 2,
    tasksActive: 2, tasksTotal: 5,
    lastActivityAt: '2026-08-23T11:00:00Z', quietSeconds: _quietSeconds, liveness,
  });

  it('alive → «работает» (без чисел минут)', () => {
    expect(teamPulseActivityLabel(pulse('alive', 240))).toBe('работает');
    expect(teamPulseActivityLabel(pulse('alive', 0))).toBe('работает');
  });

  it('quiet → «тихо» (без «N мин»)', () => {
    expect(teamPulseActivityLabel(pulse('quiet', 900))).toBe('тихо');
    expect(teamPulseActivityLabel(pulse('quiet', 60))).toBe('тихо');
  });

  it('stalled → «зависло» (без «N мин тишины»)', () => {
    expect(teamPulseActivityLabel(pulse('stalled', 2100))).toBe('зависло');
  });

  it('dead → «процесс остановлен»', () => {
    // dead значит «штаб-процесс мёртв», секунды тишины тут уже не информативны
    expect(teamPulseActivityLabel(pulse('dead', 9999))).toBe('процесс остановлен');
  });
});

// Полная подпись бейджа: «КР · волна N · 2/5 · работает|тихо|зависло|процесс …».
// plannedWaves=0 даёт просто «волна 1» (план ещё не запускался), как в
// teamImplementStageLabel. «из M» убрали — компактнее, plannedWaves остаётся
// в короткой форме teamImplementStageShort как «волна N/M»
describe('пульс волны: подпись бейджа — полная и короткая формы', () => {
  const state = {
    stage: 'wave' as const, waveNumber: 1, plannedWaves: 2, autoWaves: true, stopped: false,
    executorPersonaIds: [], coordinatorNoCode: true, planVersion: 0,
  };
  const pulse = (liveness: TeamWaveLiveness, quietSeconds = 240): TeamWavePulse => ({
    stage: 'wave', waveNumber: 1, plannedWaves: 2,
    tasksActive: 2, tasksTotal: 5,
    lastActivityAt: '2026-08-23T11:00:00Z', quietSeconds, liveness,
  });

  it('полная форма: «КР · волна N · 2/5 · работает|тихо|…»', () => {
    expect(teamPulseBadgeText(state, pulse('alive', 240)))
      .toBe(`${TEAM_IMPLEMENT_SHORT_NAME} · волна 1 · 2/5 · работает`);
  });

  it('plannedWaves=0 → просто «волна 1» (без «из N»)', () => {
    const s0 = { ...state, plannedWaves: 0 };
    const p0 = { ...pulse('alive', 240), plannedWaves: 0 };
    expect(teamPulseBadgeText(s0, p0))
      .toBe(`${TEAM_IMPLEMENT_SHORT_NAME} · волна 1 · 2/5 · работает`);
  });

  it('dead: «процесс остановлен» вместо активности в полной форме', () => {
    expect(teamPulseBadgeText(state, pulse('dead', 9999)))
      .toContain('процесс остановлен');
  });

  // Короткая форма для узкой ширины/мобилы: «КР · 2/5 · работает|тихо|зависло|процесс …» —
  // без номера волны и без времени, чтобы строка уместилась на 320px
  it('короткая форма для узкой ширины — только активность и счётчик', () => {
    expect(teamPulseBadgeShort(pulse('alive', 240)))
      .toBe(`${TEAM_IMPLEMENT_SHORT_NAME} · 2/5 · работает`);
    expect(teamPulseBadgeShort(pulse('quiet', 900)))
      .toBe(`${TEAM_IMPLEMENT_SHORT_NAME} · 2/5 · тихо`);
    expect(teamPulseBadgeShort(pulse('stalled', 2100)))
      .toBe(`${TEAM_IMPLEMENT_SHORT_NAME} · 2/5 · зависло`);
    expect(teamPulseBadgeShort(pulse('dead', 9999)))
      .toBe(`${TEAM_IMPLEMENT_SHORT_NAME} · 2/5 · процесс остановлен`);
  });
});

// Список задач поповера: текст статусов, время в работе, сортировка
describe('пульс волны: список задач в поповере', () => {
  it('статусы подписаны текстом продуктового плана, без wire-токенов', () => {
    expect(teamWaveTaskStatusLabel('todo')).toBe('в очереди');
    expect(teamWaveTaskStatusLabel('inProgress')).toBe('в работе');
    expect(teamWaveTaskStatusLabel('done')).toBe('готово');
    for (const s of ['todo', 'inProgress', 'done'] as const) {
      expect(teamWaveTaskStatusLabel(s)).not.toMatch(/\b(todo|inProgress|done)\b/);
    }
  });

  // Время в работе с бейджа сняли — статус «в работе» уже показывается в отдельной
  // колонке, а «N мин в работе» лишь шумит. Остался только сигнал «ещё не стартовала»:
  // он отличает «в очереди и запланирована» от «в очереди, но старт уже был» (тогда
  // startedAt не null), что полезно при разборе пропущенных задач
  it('только «ещё не стартовала» — время с бейджа снято', () => {
    const t0 = Date.parse('2026-08-23T11:00:00Z');
    expect(teamWaveTaskRunningLabel(
      { id: 't1', title: '', executorPersonaId: null, status: 'inProgress', updatedAt: '', startedAt: '2026-08-23T11:00:00Z' },
      t0 + 240_000,
    )).toBe('');
    expect(teamWaveTaskRunningLabel(
      { id: 't1', title: '', executorPersonaId: null, status: 'inProgress', updatedAt: '', startedAt: '2026-08-23T11:00:00Z' },
      t0 + 30_000,
    )).toBe('');
    expect(teamWaveTaskRunningLabel(
      { id: 't1', title: '', executorPersonaId: null, status: 'todo', updatedAt: '', startedAt: null },
      t0,
    )).toBe('ещё не стартовала');
  });

  // Сортировка: в работе → в очереди → завершённые. Внутри группы — по updatedAt DESC.
  // Регрессия: до сортировки поповер показывал задачи в порядке id — выглядело случайно
  it('сортировка: в работе первые, внутри группы — свежие выше', () => {
    const older: TeamWaveTask = { id: 't1', title: 'old done', executorPersonaId: null, status: 'done', updatedAt: '2026-08-23T10:00:00Z', startedAt: null };
    const newer: TeamWaveTask = { id: 't2', title: 'new done', executorPersonaId: null, status: 'done', updatedAt: '2026-08-23T11:00:00Z', startedAt: null };
    const working: TeamWaveTask = { id: 't3', title: 'work', executorPersonaId: null, status: 'inProgress', updatedAt: '2026-08-23T09:00:00Z', startedAt: null };
    const queued: TeamWaveTask = { id: 't4', title: 'queue', executorPersonaId: null, status: 'todo', updatedAt: '2026-08-23T12:00:00Z', startedAt: null };
    const sorted = teamWaveTasksSorted([older, queued, working, newer]);
    expect(sorted.map(t => t.id)).toEqual(['t3', 't4', 't2', 't1']);
  });
});

// Эфемерность: пульс НЕ создаёт ChatItem и НЕ персистируется (живёт только в
// ChatState.teamWavePulse). Регрессия: до фичи событие могло ошибочно квалифицироваться
// как персистируемое — счётчик длины ленты врал бы, и перезагрузка истории «обгоняла»
// живую ленту
describe('пульс волны: эфемерность — событие не создаёт ChatItem и не пишется в историю', () => {
  const waveState = (over: Partial<Extract<ServerMessage, { type: 'team_implement' }>> = {}) =>
    ({
      type: 'team_implement', active: true, stage: 'wave', waveNumber: 1, plannedWaves: 2,
      autoWaves: true, coordinatorPersonaId: 'p-coord', plannerPersonaId: 'p-plan',
      executorPersonaIds: ['p-1'], planCardId: null, modeLocked: false,
      ...over,
    }) as unknown as ServerMessage;

  const wavePulse = (over: Partial<Extract<ServerMessage, { type: 'team_wave_pulse' }>> = {}) =>
    ({
      type: 'team_wave_pulse', stage: 'wave', waveNumber: 1, plannedWaves: 2,
      tasksActive: 2, tasksTotal: 5,
      lastActivityAt: '2026-08-23T11:00:00Z', quietSeconds: 240, liveness: 'alive',
      ...over,
    }) as unknown as ServerMessage;

  it('пульс не добавляет элементов в items', () => {
    const before: ChatState = applyServerMessage(initialChatState(), waveState());
    const after: ChatState = applyServerMessage(before, wavePulse());
    expect(after.items).toEqual(before.items);
  });

  it('teamWavePulse обновляется в ChatState', () => {
    const before: ChatState = applyServerMessage(initialChatState(), waveState());
    expect(before.teamWavePulse).toBeUndefined();
    const after: ChatState = applyServerMessage(before, wavePulse({ liveness: 'quiet' }));
    expect(after.teamWavePulse?.liveness).toBe('quiet');
    expect(after.teamWavePulse?.quietSeconds).toBe(240);
  });

  it('новый пульс заменяет прежний — последнее событие выигрывает', () => {
    let s: ChatState = applyServerMessage(initialChatState(), waveState());
    s = applyServerMessage(s, wavePulse({ liveness: 'alive', quietSeconds: 30 }));
    s = applyServerMessage(s, wavePulse({ liveness: 'stalled', quietSeconds: 2400 }));
    expect(s.teamWavePulse?.liveness).toBe('stalled');
    expect(s.teamWavePulse?.quietSeconds).toBe(2400);
  });

  // stage приходит с бэка: пульс шлётся и в финальной проверке. Раньше редьюсер
  // хардкодил stage: 'wave' и отбрасывал всё в checking — это лишало поповер
  // и бейдж актуального состояния при зависшей проверке
  it('stage берётся из события, а не хардкодится', () => {
    const after: ChatState = applyServerMessage(
      applyServerMessage(initialChatState(), waveState()),
      wavePulse({ stage: 'checking' }),
    );
    expect(after.teamWavePulse?.stage).toBe('checking');
  });
});

// Подпись пульса различается по стадии: на проверке пишем «проверка», без номера
// волны — иначе бейдж при зависшей проверке показывал бы чужой «волна 1/2»
describe('teamPulseBadgeText под стадию', () => {
  const state = {} as SessionTeamImplement;
  const basePulse = {
    stage: 'wave' as const, waveNumber: 1, plannedWaves: 2,
    tasksActive: 2, tasksTotal: 5,
    lastActivityAt: '2026-08-23T11:00:00Z', quietSeconds: 240, liveness: 'alive' as TeamWaveLiveness,
  };

  it('на волне подпись включает номер волны (без «из M»)', () => {
    // Номер волны остаётся, «из M» убрали — компактнее; plannedWaves сохраняется
    // в короткой форме «волна N/M» через teamImplementStageShort
    expect(teamPulseBadgeText(state, basePulse)).toContain('волна 1 ');
    expect(teamPulseBadgeText(state, basePulse)).not.toContain('из 2');
    expect(teamImplementStageShort('wave', 1, 2)).toBe('волна 1/2');
  });

  it('на проверке подпись — «проверка», номера волны нет', () => {
    const text = teamPulseBadgeText(state, { ...basePulse, stage: 'checking' });
    expect(text).toContain('проверка');
    expect(text).not.toContain('волна');
  });
});

// Свежесть пульса (см. isTeamWavePulseStale): бейдж/поповер перестают показывать старую
// сводку штаба, когда (а) прошло больше порога от lastActivityAt — бэк молчит дольше
// двух тиков, (б) SignalR offline — обновлений физически нет, и текст «штаб работает»
// стал бы ложью. Без гейта бейдж продолжал бы показывать «тихо 1 мин» при реальных
// 5 минутах тишины, а в QA-приёмке это назвали «врёт индикатор живости»
// Покрываем три ветви:
//   1) свежий + онлайн — null (живой)
//   2) протухший по времени — true (stale)
//   3) свежий, но offline — true (SignalR мёртв, бэк не дошлёт)
//   4) кривой lastActivityAt — false (показываем свежим, чтобы не сорваться из-за формата)
describe('isTeamWavePulseStale: свежесть пульса', () => {
  const basePulse = {
    stage: 'wave' as const, waveNumber: 1, plannedWaves: 2,
    tasksActive: 2, tasksTotal: 5, quietSeconds: 60, liveness: 'alive' as TeamWaveLiveness,
  };

  it('свежий пульс при живом SignalR — не протухший', () => {
    const ts = 1_000_000;
    const fresh = { ...basePulse, lastActivityAt: new Date(ts).toISOString() };
    expect(isTeamWavePulseStale(fresh, ts + 30_000, true)).toBe(false);
  });

  it('свежий пульс, но прошло ровно порог — ещё не протухший (строгое сравнение)', () => {
    const ts = 1_000_000;
    const fresh = { ...basePulse, lastActivityAt: new Date(ts).toISOString() };
    expect(isTeamWavePulseStale(fresh, ts + TEAM_WAVE_PULSE_STALE_MS, true)).toBe(false);
  });

  it('протухший по времени (больше порога) — бэк молчит', () => {
    const ts = 1_000_000;
    const old = { ...basePulse, lastActivityAt: new Date(ts).toISOString() };
    expect(isTeamWavePulseStale(old, ts + TEAM_WAVE_PULSE_STALE_MS + 1, true)).toBe(true);
  });

  it('свежий по времени, но SignalR offline — всё равно протухший (обновлений не будет)', () => {
    const ts = 1_000_000;
    const fresh = { ...basePulse, lastActivityAt: new Date(ts).toISOString() };
    expect(isTeamWavePulseStale(fresh, ts + 1_000, false)).toBe(true);
  });

  it('кривой lastActivityAt не считается протухшим — пульс только что пришёл, формат трогать нельзя', () => {
    const weird = { ...basePulse, lastActivityAt: 'not-a-date' };
    expect(isTeamWavePulseStale(weird, Date.now(), true)).toBe(false);
  });

  // Кастомный порог (для тестов): свежий по дефолту, но протухший по укороченному
  it('порог параметризован — можно сократить окно в тестах', () => {
    const ts = 1_000_000;
    const fresh = { ...basePulse, lastActivityAt: new Date(ts).toISOString() };
    expect(isTeamWavePulseStale(fresh, ts + 5_000, true, 3_000)).toBe(true);
    expect(isTeamWavePulseStale(fresh, ts + 2_000, true, 3_000)).toBe(false);
  });
});

describe('itemIdxToNodePos (прыжок «К карточке»)', () => {
  // Сценарий: 200 items, склеенных в блоки по 3 (tool_use). Узлов ~70, hidden
  // по умолчанию = max(0, 70-50) = 20. Карточка эскалации в первой трети items
  // попадает в склеенный блок действия — прыжок должен:
  //   • не сработать «уже видно» (item-индекс 100 > 20 — но он невидим,
  //     потому что относится к УЗЛУ 25, который скрыт);
  //   • раздвинуть hidden так, чтобы УЗЕЛ с целевым item попал в срез;
  //   • дать корректный УЗЕЛ-индекс для setHiddenCount.
  const buildLongFeed = () => {
    const nodes: Array<{ start: number }> = [];
    let i = 0;
    while (i < 200) {
      const blockSize = i % 7 === 0 ? 1 : 3;
      nodes.push({ start: i });
      i += blockSize;
    }
    return { nodes, totalItems: i };
  };

  it('одиночная карточка в первой трети items — нужный УЗЕЛ не hidden', () => {
    const { nodes } = buildLongFeed();
    // Карточка items[100] — одиночный (i % 7 === 0 на i=98, 99, 100 → i=100 % 7 = 2,
    // значит блок 3 элемента 100..102. Возьмём items[98] (i=98 % 7 = 0 → одиночный)
    const targetItem = 98;
    const nodePos = itemIdxToNodePos(nodes, targetItem);
    expect(nodePos).toBeGreaterThanOrEqual(0);
    // Узел не должен быть «уже видно» (hidden по умолчанию ~20, nodePos >> 20)
    expect(nodePos).toBeGreaterThan(20);
  });

  it('цель внутри склеенного блока — берём последний узел с start <= idx', () => {
    const { nodes } = buildLongFeed();
    // Узлы: start 0, 1, 4, 7, 10, 13, ..., 196 — большинство блоков по 3 элемента
    // Цель items[2] попадает в блок с start=1 (items 1..3)
    expect(itemIdxToNodePos(nodes, 2)).toBe(1);
    expect(itemIdxToNodePos(nodes, 3)).toBe(1);
    // Граница блока: items[4] — это уже следующий узел
    expect(itemIdxToNodePos(nodes, 4)).toBe(2);
  });

  it('карточка на границе окна — hidden = nodePos - 3 (не выходит за срез)', () => {
    const { nodes } = buildLongFeed();
    // Возьмём цель у самого края: 50 items → это примерно узел 16..17. Узел на
    // границе должен попасть в окно (50-3=47 узлов до цели)
    const targetItem = 49;
    const nodePos = itemIdxToNodePos(nodes, targetItem);
    // Раздвигаем окно так, чтобы 3 предыдущих узла остались как контекст:
    const targetHidden = Math.max(0, nodePos - 3);
    expect(targetHidden).toBeGreaterThanOrEqual(0);
    expect(targetHidden).toBeLessThan(nodes.length);
    // После раздвижения целевой узел попадает в visibleNodes.slice(targetHidden)
    expect(nodePos).toBeGreaterThanOrEqual(targetHidden);
  });

  it('карточка в самом верху items — hidden=0 (а не отрицательное)', () => {
    const { nodes } = buildLongFeed();
    // items[0] — первая карточка, узел 0
    expect(itemIdxToNodePos(nodes, 0)).toBe(0);
    const nodePos = 0;
    expect(Math.max(0, nodePos - 3)).toBe(0);
  });

  it('idx за пределами последнего item — берём последний узел', () => {
    const { nodes, totalItems } = buildLongFeed();
    expect(itemIdxToNodePos(nodes, totalItems + 50)).toBe(nodes.length - 1);
  });

  it('отрицательный idx — возвращает -1 (сигнал «нет совпадения»)', () => {
    const { nodes } = buildLongFeed();
    expect(itemIdxToNodePos(nodes, -1)).toBe(-1);
  });

  it('пустой массив узлов — возвращает -1', () => {
    expect(itemIdxToNodePos([], 5)).toBe(-1);
  });
});

describe('computeJumpHidden (аритметика окна для прыжка «К карточке»)', () => {
  // Тест проверяет СВЯЗКУ itemIdxToNodePos → computeJumpHidden → hidden. Не
  // отдельные функции по отдельности — именно рассинхрон между ними ломался
  // три раза подряд. Каждое ожидание — захардкоженное число, посчитанное
  // один раз по структуре фида. Если кто-то введёт третью координату или
  // пересортирует формулу — эти числа изменятся, и тест сломается сразу.
  //
  // Это покрытие ChatPanel не заменяет (renderedNodes строит useMemo в самой
  // панели); но саму арифметику, на которой всё держится, тест проверяет
  // без signalr/персон и прочей обвязки
  const W = 50;

  // Паттерн фида длинной ленты: цикл из 7 items даёт 3 узла (1+3+3, push
  // на i=7k со start=7k, потом на i=7k+1 со start=7k+1, потом на i=7k+4 со
  // start=7k+4). Всего узлов: 86 (28 полных циклов + 2 хвостовых).
  // Захардкоженные числа: items[60] → pos=26, items[180] → pos=77
  const buildLongFeed = () => {
    const n: Array<{ start: number }> = [];
    let i = 0;
    while (i < 200) { const sz = i % 7 === 0 ? 1 : 3; n.push({ start: i }); i += sz; }
    return { nodes: n, totalNodes: n.length };
  };

  // Паттерн фида с exec-зоной посередине: 80 одиночных (start 0..79) +
  // 1 узел exec-зоны (start=80) + 70 одиночных (start 130..199).
  // Узлов: 151, defaultHidden = 101.
  // Захардкоженные числа: items[5] → pos=5, items[100] → pos=80 (внутри зоны),
  // items[195] → pos=146, items[199] → pos=150
  const buildFeedWithZone = () => {
    const nodes: Array<{ start: number }> = [];
    for (let i = 0; i < 80; i++) nodes.push({ start: i });
    nodes.push({ start: 80 });
    for (let i = 130; i < 200; i++) nodes.push({ start: i });
    return { nodes, totalNodes: nodes.length };
  };

  it('длинная лента, цель за пределами окна — раздвигаем до pos - 3', () => {
    const { nodes, totalNodes } = buildLongFeed();
    // items[60] → pos=26, defaultHidden=36, 26 < 36 → двигаем до 26-3=23
    expect(itemIdxToNodePos(nodes, 60)).toBe(26);
    expect(computeJumpHidden(26, null, totalNodes, W)).toBe(23);
  });

  it('длинная лента, цель уже видно (pos >= defaultHidden) — не двигаем', () => {
    const { nodes, totalNodes } = buildLongFeed();
    // items[180] → pos=77, defaultHidden=36, 77 >= 36 → не двигаем → 36
    expect(itemIdxToNodePos(nodes, 180)).toBe(77);
    expect(computeJumpHidden(77, null, totalNodes, W)).toBe(36);
  });

  it('currentHidden != null — учитывается при сравнении «уже видно»', () => {
    const nodes = Array.from({ length: 70 }, (_, k) => ({ start: k * 3 }));
    // pos=20, currentHidden=5 → 20 >= 5 → не двигаем
    expect(computeJumpHidden(20, 5, nodes.length, W)).toBe(5);
    // pos=2, currentHidden=5 → 2 < 5 → двигаем до max(0, -1) = 0
    expect(computeJumpHidden(2, 5, nodes.length, W)).toBe(0);
  });

  it('nodePos < 0 — возвращает currentHidden без изменений (null или текущее)', () => {
    expect(computeJumpHidden(-1, 5, 70, W)).toBe(5);
    // currentHidden=null → не двигаем, оставляем null (React пропустит апдейт)
    expect(computeJumpHidden(-1, null, 70, W)).toBeNull();
  });

  it('с exec-зоной: цель ДО зоны, за пределами окна — раздвигаем', () => {
    const { nodes, totalNodes } = buildFeedWithZone();
    // items[5] → pos=5, defaultHidden=101, 5 < 101 → двигаем до 2
    expect(itemIdxToNodePos(nodes, 5)).toBe(5);
    expect(computeJumpHidden(5, null, totalNodes, W)).toBe(2);
  });

  it('с exec-зоной: цель ВНУТРИ зоны — клик попадает в шапку склеенной группы', () => {
    const { nodes, totalNodes } = buildFeedWithZone();
    // items[100] и items[110] оба → pos=80 (вся exec-зона свёрнута в один узел)
    expect(itemIdxToNodePos(nodes, 100)).toBe(80);
    expect(itemIdxToNodePos(nodes, 110)).toBe(80);
    // defaultHidden=101, pos=80, 80 < 101 → раздвигаем до 77
    expect(computeJumpHidden(80, null, totalNodes, W)).toBe(77);
  });

  it('с exec-зоной: цель ПОСЛЕ зоны, далеко за окном — не двигаем', () => {
    const { nodes, totalNodes } = buildFeedWithZone();
    // items[195] → pos=146, 146 > defaultHidden=101 → 101
    expect(itemIdxToNodePos(nodes, 195)).toBe(146);
    expect(computeJumpHidden(146, null, totalNodes, W)).toBe(101);
    // items[199] → pos=150 (последний узел), 150 > 101 → 101
    expect(itemIdxToNodePos(nodes, 199)).toBe(150);
    expect(computeJumpHidden(150, null, totalNodes, W)).toBe(101);
  });

  // PROPERTY-тест: при pos >= 0 результат computeJumpHidden ВСЕГДА попадает в срез
  // renderedItems.slice(hidden), и hidden не выходит за [0, totalNodes-1]. Это
  // единственная гарантия, ради которой вся арифметика написана — после трёх
  // кругов ловли дефекта формула работает, но property-тест ещё и говорит,
  // ЧТО ИМЕННО мы защищаем. Если кто-то перевернёт сравнение или поменяет
  // знак, конкретные числа выше могут остаться зелёными, а инвариант
  // всплывёт красным
  it('property: hidden ∈ [0, totalNodes-1] и hidden ≤ pos при pos ≥ 0', () => {
    const cases: Array<{ pos: number; total: number; window: number; h?: number | null }> = [
      // Длинная лента (longFeed): 86 узлов, W=50, defaultHidden=36
      { pos: 18, total: 86, window: 50 },   // за пределами → 15
      { pos: 52, total: 86, window: 50 },   // уже видно → 36
      // С exec-зоной: 151 узел, W=50, defaultHidden=101
      { pos: 5,   total: 151, window: 50 }, // за пределами → 2
      { pos: 80,  total: 151, window: 50 }, // внутри зоны, за пределами → 77
      { pos: 146, total: 151, window: 50 }, // после зоны, уже видно → 101
      { pos: 150, total: 151, window: 50 }, // край → 101
      // С currentHidden != null
      { pos: 20, total: 70, window: 50, h: 5 },   // уже видно → 5
      { pos: 2,  total: 70, window: 50, h: 5 },   // за пределами → 0
    ];
    for (const { pos, total, window, h = null } of cases) {
      const hidden = computeJumpHidden(pos, h, total, window);
      if (hidden === null) {
        // currentHidden=null && pos<0 — без изменений, цели нет
        expect(pos).toBeLessThan(0);
      } else {
        expect(hidden).toBeGreaterThanOrEqual(0);
        expect(hidden).toBeLessThan(total);
        expect(hidden).toBeLessThanOrEqual(pos);
      }
    }
  });
});

// В2-W2F: карточка сторожа фичи (feature_stalled) — распознаваемый вид. Тон —
// warning (фича стоит и ждёт решения человека); предикат истинен только для этого
// вида. Контекст ответа в чате без штаба заводится по факту открытой карточки
// этого вида в ленте (hasOpenFeatureStalledCard — основание для ChatPanel)
describe('карточка сторожа фичи feature_stalled (В2-W2F)', () => {
  const item = (kind: TeamEscalationKind, resolved: boolean): ChatItem => ({
    kind: 'team_escalation',
    escalationId: 'e1',
    escalation: {
      id: 'e1', kind, title: 'Фича стоит', details: '', actions: [],
      wave: 0, resolved, chosenActionId: null,
    },
  });

  it('isFeatureStalledEscalation истинна только для feature_stalled', () => {
    expect(isFeatureStalledEscalation('feature_stalled')).toBe(true);
    for (const k of ['blocker', 'taskFailed', 'waveGate', 'stopped', 'waveAdded', 'needsClarification'] as TeamEscalationKind[])
      expect(isFeatureStalledEscalation(k)).toBe(false);
  });

  it('тон — warning: фича стоит и ждёт решения человека, а не плановая пауза', () => {
    expect(teamEscalationTone('feature_stalled')).toBe('warning');
  });

  it('hasOpenFeatureStalledCard: только открытая карточка этого вида', () => {
    expect(hasOpenFeatureStalledCard([])).toBe(false);
    expect(hasOpenFeatureStalledCard([item('feature_stalled', false)])).toBe(true);
    // Погашенная карточка контекст не заводит: отвечать уже нечем
    expect(hasOpenFeatureStalledCard([item('feature_stalled', true)])).toBe(false);
    // Остальные виды вне штаба контекста не требуют — поведение прежнее
    expect(hasOpenFeatureStalledCard([item('blocker', false)])).toBe(false);
  });

  // Единая точка создания контекста (ChatPanel и тесты строят ctx через неё):
  // откат условия к «только teamImplementState» делает ветку ключевого чата
  // мёртвой — view-тест «3 активные кнопки вне штаба» краснеет
  it('teamEscalationCtxMode: staff / featureGuard / null', () => {
    // Штабный чат: режим включён — ctx создаётся независимо от ленты
    expect(teamEscalationCtxMode(true, [])).toBe('staff');
    expect(teamEscalationCtxMode(true, [item('blocker', false)])).toBe('staff');
    // Ключевой чат фичи: режима нет, но открытая карточка сторожа
    expect(teamEscalationCtxMode(false, [item('feature_stalled', false)])).toBe('featureGuard');
    // Ни режима, ни карточки — ctx не нужен, карточки только читаются
    expect(teamEscalationCtxMode(false, [])).toBe(null);
    expect(teamEscalationCtxMode(false, [item('blocker', false)])).toBe(null);
    // Погашенная карточка сторожа ctx не заводит: отвечать уже нечем
    expect(teamEscalationCtxMode(false, [item('feature_stalled', true)])).toBe(null);
  });
});

// Исход обсуждения (D1, ADR-043 §1.6): вид discussionOutcome отвечает вне штаба —
// обсуждение шло в обычном чате, кнопки «Завести фичу» / «Не пошло» должны работать
// там же, где шло обсуждение. Тон — muted (не проблема, а решение), предикат и
// hasOpenDiscussionOutcomeCard — основание для контекста ответа ChatPanel
describe('карточка исхода обсуждения discussionOutcome (D1)', () => {
  const item = (kind: TeamEscalationKind, resolved: boolean): ChatItem => ({
    kind: 'team_escalation',
    escalationId: 'e2',
    escalation: {
      id: 'e2', kind, title: 'Обсуждение кончилось без итога', details: '', actions: [],
      wave: 0, resolved, chosenActionId: null,
    },
  });

  it('isDiscussionOutcomeEscalation истинна только для discussionOutcome', () => {
    expect(isDiscussionOutcomeEscalation('discussionOutcome')).toBe(true);
    for (const k of ['blocker', 'taskFailed', 'waveGate', 'stopped', 'waveAdded', 'needsClarification', 'feature_stalled'] as TeamEscalationKind[])
      expect(isDiscussionOutcomeEscalation(k)).toBe(false);
  });

  it('тон — muted: обсуждение кончилось без итога, это решение, а не проблема', () => {
    expect(teamEscalationTone('discussionOutcome')).toBe('muted');
  });

  it('hasOpenDiscussionOutcomeCard: только открытая карточка этого вида', () => {
    expect(hasOpenDiscussionOutcomeCard([])).toBe(false);
    expect(hasOpenDiscussionOutcomeCard([item('discussionOutcome', false)])).toBe(true);
    expect(hasOpenDiscussionOutcomeCard([item('discussionOutcome', true)])).toBe(false);
    expect(hasOpenDiscussionOutcomeCard([item('blocker', false)])).toBe(false);
  });

  it('teamEscalationCtxMode: открытая карточка исхода заводит контекст в обычном чате', () => {
    expect(teamEscalationCtxMode(false, [item('discussionOutcome', false)])).toBe('discussion');
    // Погашенная карточка контекст не заводит
    expect(teamEscalationCtxMode(false, [item('discussionOutcome', true)])).toBe(null);
    // В штабе все виды отвечаются как раньше — исход не исключение
    expect(teamEscalationCtxMode(true, [item('discussionOutcome', false)])).toBe('staff');
  });
});

// --- Зеркало видов эскалации ↔ TeamEscalation.cs ---
// Сторож по образцу PERSISTED_KINDS ↔ StoredMessage.cs (chatReducer.test.ts):
// список видов живёт в ТРЁХ местах — объединение TeamEscalationKind (features/team/
// types.ts), KNOWN_TEAM_ESCALATION_KINDS (lib/teamImplement.ts) и wire-токены
// ToWireToken бэка (TeamEscalation.cs). Разъехались — карточка нового вида с бэка
// молча становится «незнакомой» (только текст), либо фронт обещает действия,
// которых у бэка нет. Источник правды — файлы репозитория: тест читает их сам,
// а не копию списка. Путь к корню опознаётся по искомому файлу подъёмом вверх
// (в worktree `.git` — файл, а не папка); разделители собирает path.join.
const TEAM_ESCALATION_REL = path.join('backend', 'ClaudeHomeServer.Core', 'Models', 'TeamEscalation.cs');
const TEAM_TYPES_REL = path.join('frontend', 'src', 'features', 'team', 'types.ts');
const TEAM_LIB_REL = path.join('frontend', 'src', 'lib', 'teamImplement.ts');

function repoFileUpwards(rel: string): string {
  const start = path.dirname(fileURLToPath(import.meta.url));
  for (let dir = start; ;) {
    const candidate = path.join(dir, rel);
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    // Дошли до корня файловой системы — падаем с диагнозом, а не проходим тихо
    if (parent === dir) throw new Error(
      `Зеркало видов эскалации: от ${start} вверх до корня не найден ${rel}. ` +
      'Файл переехал или переименован — почини путь, а не выключай сторож.');
    dir = parent;
  }
}

// Исключение: вид есть в enum бэка, но во фронтенде снят. Критерий — фронт трактует
// его как НЕИЗВЕСТНЫЙ (текст карточки без действий). Появится следующий снятый вид —
// вписать сюда с объяснением, иначе сторож покраснеет
const REMOVED_FRONT_KINDS: Record<string, string> = {
  budgetExhausted: 'вид снят вместе с бюджетом итерации (фича «Снять бюджетные лимиты», ' +
    '12.12.2026): enum бэка остался ради чтения старых транскриптов',
};

// Wire-токены из ToWireToken бэка. Регулярка ловит ТОЛЬКО пары `Enum => "token"`
// (ветки ToWireToken): в TeamEscalationActions.For за `=>` идёт `[` или перенос,
// а IsInformational — без строк вовсе, поэтому там совпадений нет
function backendWireTokens(): string[] {
  const src = readFileSync(repoFileUpwards(TEAM_ESCALATION_REL), 'utf8');
  const tokens = [...src.matchAll(/TeamEscalationKind\.([A-Za-z]+)\s*=>\s*"([^"]+)"/g)].map(m => m[2]);
  // Регулярка жива: файл нашёлся, но разбор дал пустоту — значит изменился синтаксис,
  // и сравнение ниже было бы сравнением с пустым списком
  expect(tokens.length, `в ${TEAM_ESCALATION_REL} не разобрано ни одной пары ToWireToken — проверь регулярку`)
    .toBeGreaterThan(10);
  return tokens;
}

// Объединение TeamEscalationKind во фронте: строки `| 'token'` внутри объявления.
// Граница блока — следующая ПУСТАЯ строка, а не первая `;`: в комментариях объединения
// точка с запятой встречается («(ASK-карточки); без кнопок…») — по ней разбор обрезался бы
function frontUnionKinds(): string[] {
  const src = readFileSync(repoFileUpwards(TEAM_TYPES_REL), 'utf8');
  const start = src.indexOf('export type TeamEscalationKind =');
  if (start < 0) throw new Error(`в ${TEAM_TYPES_REL} не найдено объявление TeamEscalationKind`);
  const end = src.indexOf('\n\n', start);
  const block = end < 0 ? src.slice(start) : src.slice(start, end);
  const kinds = [...block.matchAll(/^\s*\|\s*'([A-Za-z_]+)'/gm)].map(m => m[1]);
  // Регулярка жива: объявление найдено, но ни один вид не разобран — синтаксис разъехался
  if (kinds.length === 0) throw new Error(`в ${TEAM_TYPES_REL} в объявлении TeamEscalationKind не разобрано ни одного вида — проверь регулярку`);
  return kinds;
}

// Зеркало KNOWN_TEAM_ESCALATION_KINDS в lib/teamImplement.ts
function frontKnownKinds(): string[] {
  const src = readFileSync(repoFileUpwards(TEAM_LIB_REL), 'utf8');
  const m = src.match(/KNOWN_TEAM_ESCALATION_KINDS[\s\S]*?new Set\(\[([\s\S]*?)\]\)/);
  if (!m) throw new Error(`в ${TEAM_LIB_REL} не найден KNOWN_TEAM_ESCALATION_KINDS`);
  return [...m[1].matchAll(/'([A-Za-z_]+)'/g)].map(x => x[1]);
}

describe('Зеркало видов эскалации ↔ TeamEscalation.cs', () => {
  it('объединение фронта совпадает с wire-токенами бэка (кроме снятых видов)', () => {
    const back = new Set(backendWireTokens());
    const union = frontUnionKinds();

    // Протухшее исключение — такая же красная лампа, как расхождение списков
    expect(Object.keys(REMOVED_FRONT_KINDS).filter(k => !back.has(k)),
      `исключение REMOVED_FRONT_KINDS протухло: вида ${Object.keys(REMOVED_FRONT_KINDS).join(', ')} в ${TEAM_ESCALATION_REL} больше нет`)
      .toEqual([]);

    const missingOnFront = backendWireTokens().filter(k => !union.includes(k) && !(k in REMOVED_FRONT_KINDS));
    expect(missingOnFront,
      `бэкенд шлёт виды, которых нет в объединении ${TEAM_TYPES_REL}: ${missingOnFront.join(', ')}. ` +
      'Добавить их в объединение и KNOWN_TEAM_ESCALATION_KINDS')
      .toEqual([]);

    const missingInBack = union.filter(k => !back.has(k));
    expect(missingInBack,
      `в объединении ${TEAM_TYPES_REL} есть виды без wire-токена в ${TEAM_ESCALATION_REL}: ${missingInBack.join(', ')}. ` +
      'Бэкенд их не шлёт — убрать из объединения')
      .toEqual([]);
  });

  it('KNOWN совпадает с объединением — ни вид не потерялся между зеркалами', () => {
    expect([...frontUnionKinds()].sort()).toEqual([...frontKnownKinds()].sort());
  });
});
