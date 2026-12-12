// Режим «Командная реализация»: подписи стадий и тоны
// бейджа/маркера. Тексты — дословно из docs/architecture/team-implement-mode.md («Тексты»)
// и макета docs/mockups/team-implement-mode.html (короткие формы маркера).

import type { ChatItem, SessionTeamImplement, TeamEscalationKind, TeamImplementStage, TeamPlan, TeamWaveLiveness, TeamWavePulse, TeamWaveTask, TeamWaveTaskStatus } from '../types';
import { teamMechanic } from '../features/team/teamMechanics';
import { MODE_META, type Mode } from './modes';

// Тон по тому, кто должен действовать: work — команда работает (accent),
// wait — практика стоит и ждёт человека (warning), idle — ждёт задачу (muted)
export type TeamImplementTone = 'work' | 'wait' | 'idle';

export function teamImplementTone(stage: TeamImplementStage): TeamImplementTone {
  switch (stage) {
    case 'interview':
    case 'confirming':
    case 'awaitingDecision':
      return 'wait';
    case 'idle':
      return 'idle';
    default:
      return 'work';
  }
}

// === Пульс волны (Э2 КР-наблюдаемости) ===
// alive   — живая работа (accent)
// quiet   — тишина дольше порога, долгая задача (сборка/тесты) — это нормально (warning)
// stalled — тишина дольше второго порога, похоже на зависшее (danger)
// dead    — процесс штаба остановлен при активной волне (danger)
export type TeamPulseTone = 'work' | 'warning' | 'danger';

// Порог «свежести» пульса. Пульс приходит с бэка раз в минуту (TeamWaveWatchdog.SendWavePulsesAsync);
// считать пульс живым только пока с момента lastActivityAt прошло меньше порога. Два пропущенных
// тика — уже подозрительно: один блип (короткий разрыв WS) укладывается в окно в 60с, дальше
// бэк молчит и бейдж рискует показывать stale-число («тихо 1 мин» при реальных 5 минутах).
// Параллельно гейт по online: при обрыве SignalR новых пульсов физически нет, и старый
// пульс врал бы ровно ту же ложь «штаб работает», от которой мы здесь и уходим.
export const TEAM_WAVE_PULSE_STALE_MS = 180_000;

export function teamPulseTone(liveness: TeamWaveLiveness): TeamPulseTone {
  switch (liveness) {
    case 'alive': return 'work';
    case 'quiet': return 'warning';
    case 'stalled':
    case 'dead': return 'danger';
    // Незнакомый wire-токен с бэка — в danger: тихий default сломал бы инвариант
    // безопасности, лучше лишний раз предупредить о проблемном состоянии
    default: return 'danger';
  }
}

// Пульс протух (его нельзя показывать как живую сводку штаба): либо прошло больше порога
// от lastActivityAt, либо SignalR offline (обновлений физически не будет). Чистая функция —
// для тестов; в UI её зовёт бейдж через useNow/useOnline и подменяет «живой» pulse на null.
// Невалидный lastActivityAt трактуем как «свежий» — пульс только что пришёл, и перепутать
// формат с бэком мы не хотим: лучше показать живую сводку, чем сорваться в stale на ровном
// месте. Порог симметричный по обе стороны (online=false → stale всегда).
export function isTeamWavePulseStale(
  pulse: TeamWavePulse,
  now: number,
  online: boolean,
  staleMs: number = TEAM_WAVE_PULSE_STALE_MS,
): boolean {
  if (!online) return true;
  const ts = Date.parse(pulse.lastActivityAt);
  if (!Number.isFinite(ts)) return false;
  return now - ts > staleMs;
}

// Подпись активности штаба для бейджа: одна-две строки по liveness, без времени —
// «работает» / «тихо» / «зависло» / «процесс остановлен». Время не добавляем
// намеренно: в узкой ширине «N мин назад» отнимает много пикселей от боевой сводки
// («2/5»), а само «зависло» уже сигнализирует о проблеме без количества
export function teamPulseActivityLabel(pulse: TeamWavePulse): string {
  switch (pulse.liveness) {
    case 'alive': return 'работает';
    case 'quiet': return 'тихо';
    case 'stalled': return 'зависло';
    case 'dead': return 'процесс остановлен';
  }
}

// «Что это значит» в поповере: одна-две строки на состояние. Тон продукта — не «stalled»,
// а «похоже, зависло». Объясняем, что долгая тишина — не всегда авария (сборка/тесты)
export function teamPulseMeaning(liveness: TeamWaveLiveness): string {
  switch (liveness) {
    case 'alive': return 'Штаб работает: исполнители отвечают в обычном ритме';
    case 'quiet': return 'Тихо, но в пределах нормы: долгая задача — это нормально (сборка, тесты)';
    case 'stalled': return 'Похоже, зависло: тишина дольше обычного. Перезапуск будет этапом 3';
    case 'dead': return 'Процесс штаба остановлен. Исполнители не получат следующих задач, пока штаб не вернётся';
  }
}

// Стадии, на которых пульс волны может приходить: волна исполнителей и финальная
// проверка — обе «дышат» (задачи крутятся). На остальных стадиях пульса нет, и
// бейдж показывает только подпись стадии — единая точка, чтобы не дублировать
// условие в гардах и стилях
export function teamPulseStage(stage: TeamImplementStage): boolean {
  return stage === 'wave' || stage === 'checking';
}

// Полная подпись бейджа при живом пульсе на стадии волны/проверки.
// «КР · волна 1 · 2/5 · активность 4 мин назад» — plannedWaves=0 даёт просто «волна 1»
// (план ещё не запускался, как в teamImplementStageLabel). На стадии проверки номер
// волны не нужен — пишем «проверка», тон активности тот же по liveness. state не
// используется напрямую — оставлен в сигнатуре как единая точка для будущих полей
export function teamPulseBadgeText(_state: SessionTeamImplement, pulse: TeamWavePulse): string {
  const stage = pulse.stage === 'checking'
    ? teamImplementStageLabel('checking', 0, 0)
    : teamImplementStageLabel('wave', pulse.waveNumber, pulse.plannedWaves);
  return `${teamMechanicShort} · ${stage} · ${pulse.tasksActive}/${pulse.tasksTotal} · ${teamPulseActivityLabel(pulse)}`;
}

// Короткая форма для узкой ширины/мобилы: «КР · 2/5 · работает» — без «волна N/M»
// (его нет места) и без времени (N мин) — на 320px строка должна умещаться целиком.
// На проверке формат тот же, что и на волне (счётчик задач/тон — основная информация)
export function teamPulseBadgeShort(pulse: TeamWavePulse): string {
  switch (pulse.liveness) {
    case 'alive': return `${teamMechanicShort} · ${pulse.tasksActive}/${pulse.tasksTotal} · работает`;
    case 'quiet': return `${teamMechanicShort} · ${pulse.tasksActive}/${pulse.tasksTotal} · тихо`;
    case 'stalled': return `${teamMechanicShort} · ${pulse.tasksActive}/${pulse.tasksTotal} · зависло`;
    case 'dead': return `${teamMechanicShort} · ${pulse.tasksActive}/${pulse.tasksTotal} · процесс остановлен`;
  }
}

// Имя механики «КР» — единая точка словаря механик (shortName из TEAM_MECHANICS):
// бейдж, маркер композера и маркер списка чатов обязаны показывать одно и то же,
// поэтому короткое имя не дублируется литералом. Литерал «КР» правится в одном
// месте — frontend/src/features/team/teamMechanics.ts
export const TEAM_IMPLEMENT_SHORT_NAME = teamMechanic('implementMode').shortName;
const teamMechanicShort = TEAM_IMPLEMENT_SHORT_NAME;

// === Список задач в поповере бейджа ===
// Текст статуса задачи волны — для строки поповера. Не путать со стадиямией режима
// (teamImplementTone) и общим тоном задачи (TaskStatus) — здесь конкретный «в работе»
// / «готово» / «провалилась» / «отменена», как их видит владелец штаба
export function teamWaveTaskStatusLabel(status: TeamWaveTaskStatus): string {
  switch (status) {
    case 'todo': return 'в очереди';
    case 'inProgress': return 'в работе';
    case 'done': return 'готово';
  }
}

// Подпись времени в работе для строки задачи в поповере. Раньше возвращало «N минут в
// работе», но в поповере статус задачи уже показывает «в работе» отдельной колонкой,
// и время лишь шумит. Оставили только сигнал «ещё не стартовала» — у задачи без
// startedAt это видно по статусу «в очереди», но выделить стартовавшие-неактивные
// от неначинавшихся полезно. now оставлен в сигнатуре — единая точка для будущих полей
export function teamWaveTaskRunningLabel(task: TeamWaveTask, _now: number): string {
  if (!task.startedAt) return 'ещё не стартовала';
  return '';
}

// Признак «задача прямо сейчас работает» — для сортировки и подсветки. Отдельная
// функция, чтобы не дублировать switch по статусам в двух местах поповера
export function teamWaveTaskActive(task: TeamWaveTask): boolean {
  return task.status === 'inProgress';
}

// Безопасный счёт: сколько задач реально в работе (на случай, если бэк пришлёт
// статусы, которых мы ещё не знаем). Используется и в подсчёте «2/5» строки бейджа,
// и в сортировке списка
export function countTeamWaveActive(tasks: TeamWaveTask[]): number {
  return tasks.reduce((n, t) => n + (t.status === 'inProgress' ? 1 : 0), 0);
}

// Сортировка задач для поповера: сначала в работе, потом в очереди, потом завершённые
// (готовые/провалившиеся/отменённые). Внутри группы — по updatedAt DESC
export function teamWaveTasksSorted(tasks: TeamWaveTask[]): TeamWaveTask[] {
  const rank = (s: TeamWaveTaskStatus): number => {
    switch (s) {
      case 'inProgress': return 0;
      case 'todo': return 1;
      default: return 2;
    }
  };
  const ts = (s: string) => Date.parse(s) || 0;
  return [...tasks].sort((a, b) => {
    const r = rank(a.status) - rank(b.status);
    if (r !== 0) return r;
    return ts(b.updatedAt) - ts(a.updatedAt);
  });
}

// Подпись текущей волны. M (плановое число волн итерации) опущено — для бейджа
// хватает номера волны, а «из M» утяжеляет префикс и съедает место у боевой сводки
// «2/5». plannedWaves оставлен в сигнатуре для обратной совместимости и на случай,
// если длинная форма понадобится снова
function waveText(waveNumber: number, _plannedWaves?: number): string {
  return `волна ${waveNumber}`;
}

// Полная подпись стадии для бейджа в композере (и тултипа маркера)
export function teamImplementStageLabel(stage: TeamImplementStage, waveNumber: number, plannedWaves?: number): string {
  switch (stage) {
    case 'interview': return 'интервью';
    case 'planning': return 'планирование';
    case 'confirming': return 'ждёт подтверждения';
    case 'wave': return waveText(waveNumber, plannedWaves);
    case 'awaitingDecision': return 'нужно решение';
    case 'checking': return 'проверка';
    case 'idle': return 'ждёт задачу';
  }
}

// Короткая форма для маркера в узкой строке списка чатов
export function teamImplementStageShort(stage: TeamImplementStage, waveNumber: number, plannedWaves?: number): string {
  switch (stage) {
    case 'interview': return 'вопросы';
    case 'planning': return 'планирует';
    case 'confirming': return 'согласование';
    case 'wave': return plannedWaves && plannedWaves > 0 ? `волна ${waveNumber}/${plannedWaves}` : `волна ${waveNumber}`;
    case 'awaitingDecision': return 'решение';
    case 'checking': return 'проверка';
    case 'idle': return 'ожидает';
  }
}

// Полная строка бейджа: «Командная реализация · <стадия>»
export function teamImplementBadgeText(stage: TeamImplementStage, waveNumber: number, plannedWaves?: number): string {
  return `${TEAM_IMPLEMENT_SHORT_NAME} · ${teamImplementStageLabel(stage, waveNumber, plannedWaves)}`;
}

// Описание режима — тултип бейджа и текст поповера. Короткая формулировка: ключевая
// идея «штаб ставит задачи исполнителям», без деталей интерфейса (про чаты исполнителей
// узнают из их карточек в ленте, а не из тултипа бейджа)
export const TEAM_IMPLEMENT_DESCRIPTION = 'Чат в режиме штаба — задачи ставятся исполнителям';

// Тултип чипа «Авто» (текст тумблера + подпись из плана). Бюджет итерации снят
// (фича «Снять бюджетные лимиты», 12.12.2026) — про остаток не говорим
// Коротко: «не спрашиваем → команда сама → волна за волной»
export const TEAM_IMPLEMENT_AUTO_TITLE =
  'Не спрашивать перед стартом. Команда работает сама, волна за волной';

// Подпись свёрнутой карточки запущенного плана. «Идёт волна N из M» — только когда
// волна реально идёт (waveNumber > 0: на стадии idle бэкенд обнуляет номер) И карточка —
// текущий план режима: у старой версии (v1 после перепланирования) ход волн относится
// к чужому плану, и карточка вечно врала бы «идёт волна». Иначе — просто «План запущен».
export function teamPlanRunLabel(
  plan: TeamPlan,
  ctx: { waveNumber: number; planCardId: string | null } | null,
): string {
  const live = !!ctx && ctx.waveNumber > 0 && ctx.planCardId === plan.id;
  if (!live || plan.waveCount <= 1) return 'План запущен';
  return `План запущен — идёт волна ${Math.min(ctx.waveNumber, plan.waveCount)} из ${plan.waveCount}`;
}

// Правило «Координатор не пишет код» — теперь всегда включено у штаба на фиче
// (гейт координатора фичи, ADR-043 §3): настройка снята из UI, тумблера и строки
// состояния в поповере бейджа больше нет. Тексты TEAM_IMPLEMENT_NO_CODE_* удалены,
// поле coordinatorNoCode на проводе осталось для легаси — фронт его не читает.

// === Режим прав чата под правилом «координатор не пишет код» ===
// Гард проверяет shell-команду в момент permission-запроса, а CLI спрашивает разрешение
// не в любом режиме прав: в «Авто-правках» и «Без ограничений» запись через терминал
// одобряется на стороне CLI, минуя сервер. Поэтому при включении режима бэкенд сам
// переводит чат в «Авто» (SessionManager.SetTeamImplementAsync) — чужую настройку меняем
// молча, значит обязаны о ней сказать.
const TEAM_IMPLEMENT_MODE: Mode = 'auto';

// Режимы, из которых чат будет переключён (зеркало условия на бэке)
export function teamImplementSwitchesMode(mode: Mode): boolean {
  return mode === 'acceptEdits' || mode === 'bypass';
}

// Предупреждение в настройках механики — ДО включения, пока настройка ещё своя
export function teamImplementModeWarning(mode: Mode): string {
  return `Режим прав чата переключится с «${MODE_META[mode].label}» на «${MODE_META[TEAM_IMPLEMENT_MODE].label}»`
    + ' — иначе координатор сможет писать файлы в обход правила';
}

// Сноска в поповере бейджа — ПОСЛЕ включения, чтобы вернувшийся через день понял,
// откуда взялись подтверждения. Признака «переключение случилось» на проводе нет,
// поэтому говорим о состоянии, а не о событии: строка верна и когда режим переключили
// мы, и когда человек сам выбрал «Авто» заранее (в обоих случаях он им и удерживается)
export const TEAM_IMPLEMENT_MODE_HELD =
  `Права чата держатся на «${MODE_META[TEAM_IMPLEMENT_MODE].label}» — иначе координатор обойдёт правило через терминал`;

export function teamImplementModeHeld(mode: Mode): boolean {
  return mode === TEAM_IMPLEMENT_MODE;
}

// === Э8: план-режим на стадиях интервью/планирования ===
// Штаб думает — селектор режима в композере заблокирован на «План» до согласования плана.
// Live-состояние (после первого события team_implement) уже несёт готовый modeLocked;
// REST-гидратация до первого события считает его сама из savedMode (SessionTeamImplement.SavedMode)
export function teamImplementModeLocked(state: SessionTeamImplement): boolean {
  return state.modeLocked ?? state.savedMode != null;
}

// Тултип заблокированного селектора режима (текст — «Тексты Э8» продуктового плана).
// Тот же текст возвращает бэкенд в ошибке PUT /chats/{id}/mode, если запрос всё же ушёл
export const TEAM_IMPLEMENT_MODE_LOCKED_TOOLTIP = 'Штаб планирует. Режим вернётся после согласования плана';

// Подтверждение выключения режима
export const TEAM_IMPLEMENT_DISABLE_TITLE = 'Выключить командную реализацию?';
export const TEAM_IMPLEMENT_DISABLE_TEXT =
  'Идущее завершится, новое не стартует. ' +
  'Чат снова станет обычным разговором — включить можно в любой момент.';

// Подтверждение остановки прогона (кнопка «Остановить» в поповере бейджа).
// Текст — из таблицы «Эскалация и остановки»: пользователь нажал «Остановить»
export const TEAM_IMPLEMENT_STOP_TITLE = 'Остановить практику?';
export const TEAM_IMPLEMENT_STOP_TEXT =
  'Идущее завершится, новое не стартует. ' +
  'Продолжить — по карточке в ленте.';
// Состояние «уже остановлено»: кнопки нет, продолжение — по карточке в ленте
export const TEAM_IMPLEMENT_STOPPED_HINT =
  'Остановлено: новое не стартует. Продолжить — по карточке в ленте';

// Подпись бейджа в композере при остановленной практике. Главное, что человек
// должен увидеть — практика стоит и ждёт его решения: ни номер волны, ни
// активность штаба рядом с этим не нужны (исполнители дорабатывают начатое,
// но новых волн не будет — это главное, а не хвост процесса).
//
// Полная форма уходит в тултип и в широкий бейдж; короткая — в узкую полосу
// композера и мобилу. Тексты живут здесь же, рядом с TEAM_IMPLEMENT_STOPPED_HINT,
// — других точек истины для них нет
export const TEAM_IMPLEMENT_STOPPED_BADGE_FULL = `${TEAM_IMPLEMENT_SHORT_NAME} · остановлено`;
export const TEAM_IMPLEMENT_STOPPED_BADGE_SHORT = `${TEAM_IMPLEMENT_SHORT_NAME} · остановлено`;

// Резолв бейджа композера одной формулой: подпись (полная/короткая) и тон —
// чтобы и компонент, и тесты смотрели в одно место. Приоритет источников правды:
//   1) stopped > всё остальное — практика остановлена, тон спокойный, и живой
//      пульс (если ещё приходит с бэка от дорабатывающих исполнителей) НЕ должен
//      перебивать главное сообщение;
//   2) живой livePulse на стадии волны/проверки — показывает «N/M · активность»;
//   3) без пульса — подпись и тон по стадии режима.
//
// Тон при stopped всегда `wait`: «практика стоит и ждёт человека». Это и есть
// спокойный янтарный (warningBg/warningText), а не акцентный work и не muted idle
export interface TeamImplementBadgeResolution {
  full: string;
  short: string;
  tone: 'work' | 'wait' | 'idle' | 'warning' | 'danger';
}

export function teamImplementBadgeAt(
  state: SessionTeamImplement,
  livePulse: TeamWavePulse | null,
): TeamImplementBadgeResolution {
  if (state.stopped) {
    return {
      full: TEAM_IMPLEMENT_STOPPED_BADGE_FULL,
      short: TEAM_IMPLEMENT_STOPPED_BADGE_SHORT,
      tone: 'wait',
    };
  }
  if (livePulse) {
    return {
      full: teamPulseBadgeText(state, livePulse),
      short: teamPulseBadgeShort(livePulse),
      tone: teamPulseTone(livePulse.liveness),
    };
  }
  return {
    full: teamImplementBadgeText(state.stage, state.waveNumber, state.plannedWaves),
    short: `${TEAM_IMPLEMENT_SHORT_NAME} · ${teamImplementStageShort(state.stage, state.waveNumber, state.plannedWaves)}`,
    tone: teamImplementTone(state.stage),
  };
}

// Тон карточки остановки: warning — проблема ждёт человека (8 триггеров таблицы),
// success — гейт «волна закрыта, запускать следующую?», muted — пауза по команде человека,
// work — штатный ход событий, команда работает прямо сейчас (accent, как у бейджа режима).
// Неизвестный с бэка триггер попадает в warning: лучше лишний раз показать «посмотри»,
// чем нарисовать нейтральную карточку поверх настоящей проблемы
export type TeamEscalationTone = 'warning' | 'success' | 'muted' | 'work';

export function teamEscalationTone(kind: TeamEscalationKind): TeamEscalationTone {
  switch (kind) {
    case 'waveGate': return 'success';
    // Пауза, а не проблема (Э8): планировщику нужны уточнения, а не что-то сломалось —
    // тот же спокойный тон, что у паузы по команде человека
    case 'stopped':
    case 'needsClarification':
      return 'muted';
    case 'waveAdded': return 'work';
    // Серия пробуждений без прогресса (12.12.2026) — информационная карточка:
    // практику не останавливает, решения не требует. Спокойный тон, как у паузы:
    // янтарный warning читался бы «команда встала и ждёт тебя»
    case 'coordinatorSpinning': return 'muted';
    // Сторож фичи (В2-W2): фича стоит и ждёт решения человека — проблема, а не
    // плановая пауза. Явный кейс, чтобы вид не читался как «незнакомый с бэка»
    case 'feature_stalled': return 'warning';
    // Исход обсуждения (D1, ADR-043 §1.6): не проблема и не авария — обсуждение просто
    // кончилось без итога, и человек решает «завести фичу или нет». Тот же спокойный
    // тон, что у пауз: тревожный янтарь читался бы «что-то сломалось»
    case 'discussionOutcome': return 'muted';
    default: return 'warning';
  }
}

// Виды, которые фронт знает (зеркало объединения TeamEscalationKind). Снятие budgetExhausted
// (фича «Снять бюджетные лимиты», 12.12.2026) оставило в СТАРЫХ транскриптах историю
// с этим wire-токеном — и бэкенд в принципе может прислать незнакомый вид раньше, чем
// фронт его опишет. Для неизвестного вида карточка показывается только текстом:
// даже если actions пришли в истории, RespondTeamEscalation по такому виду не зовём
const KNOWN_TEAM_ESCALATION_KINDS: ReadonlySet<string> = new Set([
  'blocker', 'taskFailed', 'planDeviation', 'checkFailed', 'productDecision',
  'waveStalled', 'waveGate', 'stopped', 'waveAdded', 'needsClarification',
  'coordinatorSpinning', 'feature_stalled', 'discussionOutcome',
]);

export function isTeamEscalationKindKnown(kind: string): boolean {
  return KNOWN_TEAM_ESCALATION_KINDS.has(kind);
}

// Сторож фичи (В2-W2): карточка «фича стоит» публикуется в КЛЮЧЕВОМ чате фичи,
// где режима штаба нет (session.teamImplement не задан), но человек должен мочь
// ответить её кнопками («Продолжить» / «Пауза» / «Взять вручную») — тем же методом
// хаба RespondTeamEscalation, что у карточек штаба. Заголовок, подпись и кнопки
// берутся из карточки (бэкенд — источник правды), на фронте у вида своя только
// распознающая логика: этот вид отвечает и вне штаба, остальные — нет
export function isFeatureStalledEscalation(kind: TeamEscalationKind): boolean {
  return kind === 'feature_stalled';
}

// Есть ли в ленте открытая карточка сторожа фичи. По ней ChatPanel заводит контекст
// ответа в чате без штаба: иначе кнопки карточки остались бы серыми (ctx === null)
export function hasOpenFeatureStalledCard(items: ChatItem[]): boolean {
  return items.some(it => it.kind === 'team_escalation' && !it.escalation.resolved
    && isFeatureStalledEscalation(it.escalation.kind));
}

// Исход обсуждения (D1, ADR-043 §1.6): вид карточки, который отвечает вне штаба.
// Обсуждающие механики работают в ЛЮБОМ чате, и карточка «завести фичу?» появляется
// там же, где шло обсуждение, — её кнопки не привязаны к режиму штаба
export function isDiscussionOutcomeEscalation(kind: TeamEscalationKind): boolean {
  return kind === 'discussionOutcome';
}

// Есть ли в ленте открытая карточка исхода обсуждения — основание для контекста
// ответа в обычном чате (режима штаба нет, а кнопки «Завести фичу» / «Не пошло»
// должны работать)
export function hasOpenDiscussionOutcomeCard(items: ChatItem[]): boolean {
  return items.some(it => it.kind === 'team_escalation' && !it.escalation.resolved
    && isDiscussionOutcomeEscalation(it.escalation.kind));
}

// Какой контекст ответа нужен чату: 'staff' — режим включён (штабный чат);
// 'featureGuard' — режима нет, но в ленте есть открытая карточка сторожа
// (ключевой чат фичи, В2-W2); 'discussion' — режима нет, но есть открытая карточка
// исхода обсуждения (обычный чат, где шла обсуждение, D1); null — контекст не нужен,
// карточки только читаются.
// Единая точка: ChatPanel создаёт ctx через неё, и тесты строят ctx той же функцией —
// откат условия (например, «только teamImplementState») покраснит тест
// «3 активные кнопки вне штаба»
export type TeamEscalationCtxMode = 'staff' | 'featureGuard' | 'discussion' | null;

export function teamEscalationCtxMode(hasStaffMode: boolean, items: ChatItem[]): TeamEscalationCtxMode {
  if (hasStaffMode) return 'staff';
  if (hasOpenFeatureStalledCard(items)) return 'featureGuard';
  if (hasOpenDiscussionOutcomeCard(items)) return 'discussion';
  return null;
}

// Информационная карточка: практика НЕ остановлена, работа идёт (зеркало
// TeamEscalationKindExtensions.IsInformational на бэке — WaveAdded или
// CoordinatorSpinning). В ленте такая карточка не должна читаться как «команда
// встала и ждёт тебя»: кнопка — не главное действие, полоса «ждёт решения» — не поднимается
export function teamEscalationInformational(kind: TeamEscalationKind): boolean {
  return kind === 'waveAdded' || kind === 'coordinatorSpinning';
}

// Details карточки — markdown (его пишет модель), рендерится MarkdownContent. Правим
// только состав под-задач: бэкенд шлёт его строками «— Заголовок (волна N)», а длинное
// тире markdown маркером списка не считает — приводим ведущие «—»/«–» к «- ». Блок
// списка отбиваем пустыми строками: без них строка под последним пунктом становится
// его ленивым продолжением (CommonMark) и уезжает внутрь пункта. Остальной текст —
// как есть, тире внутри строки не трогаем
const DETAILS_ITEM = /^[ \t]*[-*+][ \t]+/;

export function teamEscalationDetailsMarkdown(details: string): string {
  if (!details) return '';
  const lines = details.split('\n').map(line => line.replace(/^([ \t]*)[—–][ \t]+/, '$1- '));
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const prev = lines[i - 1];
    const blank = (s: string) => s.trim().length === 0;
    if (prev !== undefined && !blank(prev) && !blank(lines[i])
      && DETAILS_ITEM.test(prev) !== DETAILS_ITEM.test(lines[i])) out.push('');
    out.push(lines[i]);
  }
  return out.join('\n').trim();
}

// Комментарий к решению нужен там, где кнопки не заменяют слов человека:
// блокер («Ответить» — что делать исполнителю) и продуктовая развилка (свой вариант)
export function teamEscalationNeedsComment(kind: TeamEscalationKind): boolean {
  return kind === 'blocker' || kind === 'productDecision';
}

// Предикат «полоса ждёт эту карточку»: открытая карточка И стадия режима её ждёт.
// needClarification ждёт стадии interview (Э8: тупик в волне — координатор спрашивает
// человека, дальше возобновит интервью), все остальные виды — awaitingDecision. Без
// стадии (режим выключен / ещё не пришла) показывать нечего: открытая карточка без
// стадии висит в истории, но команда ею не управляет, и полоса «ждём вашего решения»
// была бы ложью.
//
// Информационные (waveAdded, coordinatorSpinning) уже отсеяны внутри (они не требуют
// решения) — отдельная ветка для них не нужна. Под тестом: см. __tests__/teamImplement.test.ts
export function isEscalationAwaitingStage(
  esc: { resolved: boolean; kind: TeamEscalationKind },
  stage: TeamImplementStage | null | undefined,
): boolean {
  if (esc.resolved) return false;
  if (teamEscalationInformational(esc.kind)) return false;
  if (stage == null) return false;
  if (esc.kind === 'needsClarification') return stage === 'interview';
  return stage === 'awaitingDecision';
}

// === Индикатор паузы планирования ===
// Между концом интервью и карточкой плана лента молчит минутами (потолок планировщика
// 300с), и тишина читается как «всё встало» (прод 2026-08-04). На время стадии planning
// в ленте живёт спокойная плашка; исчезает она с появлением карточки плана или отказа.

// Тексты плашки: смысл — «это нормально и займёт время», планирование большой фичи
// идёт минутами, а не секундами
export const TEAM_PLANNING_TITLE = 'Команда готовит план…';
export const TEAM_PLANNING_TEXT = 'Изучает задачу и собирает план — это может занять несколько минут';

// Видна ли плашка планирования. Стадия planning приходит событием team_implement и из
// REST-гидратации, момент входа фронт знает. Двух сообщений об одном быть не должно:
// карточка отказа (или любая другая открытая карточка остановки) означает, что план
// прямо сейчас НЕ готовится — практика ждёт человека, поэтому плашка гаснет. «Остановить»
// на стадии планирования свою карточку не шлёт (Stopped приходит без неё) — отсюда
// отдельная проверка stopped.
//
// live — состояние из события team_planning (см. ChatState.teamPlanning): точнее стадии
// режима, потому что не зависит от записи файла плана на диск между «планировщик закончил»
// и переключением стадии на confirming/planning-заново. undefined — событий не было в этой
// сессии (например, чат открыли посреди планирования) — тогда решает только стадия, как
// раньше; null — событие уже сказало «планировщик закончил», плашка гаснет НЕМЕДЛЕННО, не
// дожидаясь стадии (иначе между отказом и карточкой team_escalation плашка соврала бы,
// что штаб всё ещё думает)
export function teamPlanningIndicatorVisible(
  state: SessionTeamImplement | null | undefined,
  items: ChatItem[],
  live?: { startedAt: number; personaId?: string | null } | null,
): boolean {
  if (!state || state.stopped) return false;
  if (live === null) return false;
  if (state.stage !== 'planning' && !live) return false;
  return !items.some(it => it.kind === 'team_escalation' && !it.escalation.resolved);
}

// Резолв персоны для карточки «Готовит план…». Приоритет:
//  1) live.personaId из события team_planning (бэкенд прокидывает ResolvePlanner).
//     Это самый свежий ответ и совпадает с тем, кто реально строит план.
//  2) state.plannerPersonaId — фиксируется в режиме при включении КР, переживает
//     перезагрузку и старые события без personaId.
//  3) state.coordinatorPersonaId — координатор как запасной кандидат.
//  4) session.personaId — персона самого чата. Без всего этого карточка деградирует
//     до безличной плашки; безымянного «Планировщика» рисовать нельзя — та же болезнь,
//     что лечили для координатора
//
// live принимает любой объект с опциональным personaId — структурная типизация: и старые
// события без поля (тогда liveId === null и резолв идёт по state), и новые с ним
export function resolvePlannerPersonaId(
  state: SessionTeamImplement | null | undefined,
  livePersonaId: string | null | undefined,
  chatPersonaId?: string | null,
): string | null {
  if (livePersonaId) return livePersonaId;
  if (state?.plannerPersonaId) return state.plannerPersonaId;
  if (state?.coordinatorPersonaId) return state.coordinatorPersonaId;
  return chatPersonaId ?? null;
}

// Перевод item-индекса в позицию узла ленты. Лента режется окном (WINDOW_FIRST=50) по
// УЗЛАМ, а data-feed-index на элементах — это item-индекс. Без перевода прыжок «К
// карточке» врал бы дважды: «уже видно» (item-индекс >= числа узлов) и перелёт
// (item-индекс как hiddenCount). Чистая функция — чтобы тест не тянул весь ChatPanel
// и signalr. Устойчивый перевод: для одиночной карточки берём узел с start === idx,
// для цели внутри склеенного блока действий — самый поздний узел с start <= idx
// (клик «К карточке» попадает в шапку блока, а не в рандомный tool_use внутри)
export function itemIdxToNodePos(
  nodes: ReadonlyArray<{ start: number }>,
  idx: number,
): number {
  if (nodes.length === 0 || idx < 0) return -1;
  for (let k = nodes.length - 1; k >= 0; k--) {
    if (nodes[k].start <= idx) return k;
  }
  return -1;
}

// Арифметика окна ленты для прыжка «К карточке». Вынесена из ChatPanel, чтобы тест
// не тянул signalr и весь стор. Принимает уже посчитанную позицию узла и текущее
// состояние окна; возвращает новое значение hiddenCount (или null, если двигать
// не нужно — setHiddenCount(null) с тем же значением пропустит ререндер). Идея
// одна — те же координаты, что режут renderedItems, никакого побочного обхода
// через nodes/ref. Сравнение на «уже видно» тоже по УЗЛУ, потому что
// visibleNodes = renderedItems.slice(hidden)
export function computeJumpHidden(
  nodePos: number,
  currentHidden: number | null,
  totalNodes: number,
  windowSize: number,
  contextBefore: number = 3,
): number | null {
  if (nodePos < 0) return currentHidden;
  const defaultHidden = Math.max(0, totalNodes - windowSize);
  const cur = currentHidden ?? defaultHidden;
  if (nodePos >= cur) return cur;
  return Math.max(0, nodePos - contextBefore);
}

// Склонение числительного (ру) — своя копия, как и в остальных местах проекта
// (TeamPlanView, ProductHistory, BackupWidget…): маленькая и специфичная, шарить не стоит.
function pluralRu(n: number, one: string, few: string, many: string): string {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return few;
  return many;
}

// Время планирования коротко: секунды до минуты, дальше — целые минуты (та же грубость,
// что у teamPlanningElapsedLabel — точность до секунды тут не нужна)
function teamPlanningElapsedShort(elapsedMs: number): string {
  const totalSec = Math.round(elapsedMs / 1000);
  if (totalSec < 60) return `за ${totalSec} с`;
  return `за ${Math.round(totalSec / 60)} мин`;
}

// Итоговая строка успешного планирования — «строчка в потоке», не карточка: план целиком
// (под-задачи, исполнители) уже покажет карточка team_plan следом, эта строка — только
// закрытие плашки «идёт работа» фактом и временем, которого у карточки плана нет
export function teamPlanningDoneText(subtaskCount: number, waveCount: number, elapsedMs: number): string {
  const parts = [`${subtaskCount} ${pluralRu(subtaskCount, 'под-задача', 'под-задачи', 'под-задач')}`];
  if (waveCount > 0) parts.push(`${waveCount} ${pluralRu(waveCount, 'волна', 'волны', 'волн')}`);
  parts.push(teamPlanningElapsedShort(elapsedMs));
  return `План собран — ${parts.join(' · ')}`;
}

// Признак течения времени на плашке — тот же приём, что «работает N мин» у фаз
// workflow-карточки: отсчёт от момента, когда клиент УВИДЕЛ стадию (таймстампа начала
// стадии на проводе нет), поэтому после перезагрузки посреди планирования счёт идёт
// от нуля. Первую минуту не считаем: «меньше минуты» спокойнее мелькающих секунд.
export function teamPlanningElapsedLabel(startedAt: number, now: number): string {
  const mins = Math.floor(Math.max(0, now - startedAt) / 60000);
  return mins < 1 ? 'меньше минуты' : `уже ${mins} мин`;
}

// Подписи поля ответа. У блокера — ответ исполнителю, у развилки — свой вариант
export const TEAM_ESCALATION_REPLY_PLACEHOLDER = 'Что делать? Ответ уйдёт координатору обычным сообщением';
export const TEAM_ESCALATION_REPLY_HINT_DECISION = 'Ни один вариант не подходит? Напишите свой — решение уйдёт координатору';

// === КР-наблюдаемость, этап 3: перезапуск задачи/волны/хода штаба ===
// Кнопки живут в поповере бейджа; ошибку сервера человек видит текстом — пустых
// кнопок и молчаливых отказов не бывает (гейты бэка возвращают человеческие тексты)

// Кнопка в строке задачи (не у done): перевыдать эту задачу исполнителю
export const TEAM_WAVE_TASK_RESTART_TITLE = 'Перезапустить задачу';
export const TEAM_WAVE_TASK_RESTART_HINT =
  'Перевыдать задачу исполнителю — зависшую или провалившуюся. Работающая задача перезапуска не получит';

// Строка поповера при liveness stalled/dead: пере-раздача незакрытого
export const TEAM_WAVE_RESTART_TITLE = 'Перезапустить волну';
export const TEAM_WAVE_RESTART_HINT =
  'Незакрытые задачи будут выданы заново. Закрытые не пострадают';

// Подтверждение перезапуска волны с живыми исполнениями: предупреждаем, ЧТО живо
export const TEAM_WAVE_RESTART_CONFIRM_TITLE = 'Перезапустить волну?';
export function teamWaveRestartConfirmText(liveTasks: string[]): string {
  return liveTasks.length > 0
    ? `Ещё работают: ${liveTasks.map(t => `«${t}»`).join(', ')}. ` +
        'Перезапуск остановит их и выдаст незакрытые задачи заново. Закрытые задачи не пострадают.'
    : 'Волна выглядит живой — возможно, работа идёт. ' +
        'Перезапуск остановит исполнения и выдаст незакрытые задачи заново. Закрытые задачи не пострадают.';
}

// Главный сценарий: чат занят, процесс молчит, написать нельзя
export const TEAM_TURN_RESTART_TITLE = 'Перезапустить ход штаба';
export const TEAM_TURN_RESTART_HINT =
  'Остановить зависший ход и продолжить разговор с сохранённым контекстом — сделанное не теряется';

// Повреждённый транскрипт (409 code=transcript_damaged): предложить начать заново
export const TEAM_TURN_RESTART_DAMAGED_TITLE = 'Файл разговора повреждён';
export const TEAM_TURN_RESTART_DAMAGED_CONFIRM = 'Начать ход заново';
export const TEAM_TURN_RESTART_DAMAGED_CANCEL = 'Отмена';
