// Реестр механик «Обсудить с командой»: карточки раскрывашки композера,
// настройки и билдеры текста хода. Под капотом каждая механика — обычное
// сообщение со скиллом (/panel-of-experts, /oh-my-claudecode:*) или
// промпт-обвязкой persona_ask; оркестрирует CLI, бэкенд не участвует.
import type { LucideIcon } from 'lucide-react';
import {
  BadgeCheck, Boxes, FlaskConical, GraduationCap, HelpCircle, MessagesSquare,
  Rocket, Route, Scale, ScanSearch, Swords, Users,
} from 'lucide-react';
// `implement` — быстрый workflow-ход «Командный спринт» (субагенты внутри одного хода);
// id менять нельзя: по нему детектятся старые ходы `/team-implement` в лентах.
// `implementMode` — режим чата «Командная реализация» (чат-штаб): включается REST-вызовом,
// а не текстом хода, поэтому в детекторе его нет.
export type TeamMechanicId =
  | 'discuss' | 'panel' | 'consensus' | 'interview'
  | 'autopilot' | 'implement' | 'implementMode' | 'qa' | 'review' | 'redteam' | 'trace' | 'sci';

export type TeamMechanicGroup = 'Обсудить' | 'Спланировать' | 'Сделать' | 'Проверить' | 'Исследовать';

// Оси ревью-консилиума и углы атаки красной команды (совпадают с каталогами
// одноимённых workflow-скриптов review-consilium.js / red-team.js)
export type ReviewLens = 'correctness' | 'security' | 'tests' | 'architecture' | 'performance';
export type AttackAngle = 'edge-cases' | 'security' | 'wrong-assumptions' | 'load-scale' | 'failure-modes';

export const REVIEW_LENSES: ReadonlyArray<[ReviewLens, string]> = [
  ['correctness', 'Корректность'], ['security', 'Безопасность'], ['tests', 'Тесты'],
  ['architecture', 'Архитектура'], ['performance', 'Производительность'],
];
export const ATTACK_ANGLES: ReadonlyArray<[AttackAngle, string]> = [
  ['edge-cases', 'Краевые случаи'], ['security', 'Безопасность'],
  ['wrong-assumptions', 'Неверные допущения'], ['load-scale', 'Нагрузка'], ['failure-modes', 'Отказы'],
];

// Участник для механик с персонами (совместим с PersonaLite из lib/personas)
export interface TeamPersonaRef {
  id: string;
  handle: string;
  name?: string;
  role?: string;
}

export interface TeamMechanicSettings {
  participants: TeamPersonaRef[];   // discuss: до 2; panel (experts=personas): до 4
  rounds: 1 | 2 | 3;                // panel
  expertsMode: 'roles' | 'personas'; // panel: анонимные роли или персоны
  attachContext: boolean;           // panel: приложить краткий контекст чата
  interviewFirst: boolean;          // consensus: интервью перед планом (--interactive)
  deliberate: boolean;              // consensus: тщательный режим
  depth: 'quick' | 'standard' | 'deep'; // interview
  qaTarget: 'tests' | 'build' | 'lint' | 'typecheck'; // qa
  reviewLenses: ReviewLens[];       // review: оси ревью
  reviewVerify: boolean;            // review: adversarial-проверка находок
  attackAngles: AttackAngle[];      // redteam: углы атаки
  implWorktree: boolean;            // implement: параллельно в worktree (иначе последовательно)
  implVerify: boolean;              // implement: финальная проверка тестами/сборкой
  modeAutoWaves: boolean;           // implementMode: авто-волны при включении режима
}

export const DEFAULT_TEAM_SETTINGS: TeamMechanicSettings = {
  participants: [],
  rounds: 3,
  expertsMode: 'personas',
  attachContext: false,
  interviewFirst: false,
  deliberate: false,
  depth: 'standard',
  qaTarget: 'tests',
  reviewLenses: ['correctness', 'security', 'tests'],
  reviewVerify: true,
  attackAngles: ['edge-cases', 'wrong-assumptions', 'failure-modes'],
  implWorktree: false,
  implVerify: true,
  modeAutoWaves: true,
};

export interface TeamMechanic {
  id: TeamMechanicId;
  group: TeamMechanicGroup;
  name: string;
  // Короткое имя для чипов в тесных местах (композер, карточка чата, шапка): полное
  // название там не помещается на мобильной ширине (320px) и переполняет пилюлю.
  // Единственная точка словаря сокращений — везде, где рендерится чип механики,
  // берём shortName, а name отдаётся в title/aria-label как расшифровка
  shortName: string;
  icon: LucideIcon;
  desc: string;
  /** Ориентир тяжести: 1 — дёшево, 3 — жжёт токены */
  cost: 1 | 2 | 3;
  placeholder: string;
  /** Имя скилла, который должен быть в окружении (см. api.skills); null — работает всегда */
  requiredSkill: string | null;
  /** Карточка следующей итерации — показывается задизейбленной */
  soon?: boolean;
}

export const TEAM_MECHANICS: TeamMechanic[] = [
  {
    id: 'discuss', group: 'Обсудить', name: 'Дискуссия', shortName: 'Дискуссия', icon: MessagesSquare, cost: 1,
    desc: 'Быстро спросить мнения персон', placeholder: 'Вопрос для дискуссии…',
    requiredSkill: null,
  },
  {
    id: 'panel', group: 'Обсудить', name: 'Панель экспертов', shortName: 'Панель', icon: GraduationCap, cost: 2,
    desc: 'Дебаты: идеи → критика → синтез', placeholder: 'Тема для панели экспертов…',
    requiredSkill: 'panel-of-experts',
  },
  {
    id: 'consensus', group: 'Спланировать', name: 'Консенсус-план', shortName: 'Консенсус', icon: Scale, cost: 2,
    desc: 'План через спор до одобрения критика', placeholder: 'Задача для планирования…',
    requiredSkill: 'oh-my-claudecode:ralplan',
  },
  {
    id: 'interview', group: 'Спланировать', name: 'Интервью', shortName: 'Интервью', icon: HelpCircle, cost: 1,
    desc: 'Вопросы до кристальной постановки', placeholder: 'Идея, которую нужно прояснить…',
    requiredSkill: 'oh-my-claudecode:deep-interview',
  },
  {
    id: 'autopilot', group: 'Сделать', name: 'Автопилот', shortName: 'Автопилот', icon: Rocket, cost: 3,
    desc: 'Делает задачу до конца, не переспрашивая', placeholder: 'Что построить?…',
    requiredSkill: 'oh-my-claudecode:autopilot',
  },
  {
    // ADR-043 §1.6: меню предлагает ЗАПУСК фичи командой (включение режима = старт фичи
    // в текущем чате), а не абстрактный «режим»; id не меняется — по нему ходят REST
    // включения и детект старых карточек
    id: 'implementMode', group: 'Сделать', name: 'Запустить фичу командой', shortName: 'КР', icon: Users, cost: 3,
    desc: 'Фича стартует в этом чате: штаб, план, задачи и волны', placeholder: 'Что реализовать командой?…',
    requiredSkill: null,
  },
  {
    id: 'implement', group: 'Сделать', name: 'Командный спринт', shortName: 'КС', icon: Boxes, cost: 3,
    desc: 'Быстро разбить и раздать субагентам', placeholder: 'Что сделать спринтом?…',
    requiredSkill: 'team-implement',
  },
  {
    id: 'qa', group: 'Проверить', name: 'QA-цикл', shortName: 'QA-цикл', icon: BadgeCheck, cost: 2,
    desc: 'Чинит до зелёной проверки', placeholder: 'Комментарий к прогону (необязательно)…',
    requiredSkill: 'oh-my-claudecode:verify',
  },
  {
    id: 'review', group: 'Проверить', name: 'Ревью-консилиум', shortName: 'Консилиум', icon: ScanSearch, cost: 2,
    desc: 'Ревью с N линз + проверка находок', placeholder: 'Что ревьюим (пусто — текущий дифф)…',
    requiredSkill: 'review-consilium',
  },
  {
    id: 'redteam', group: 'Проверить', name: 'Красная команда', shortName: 'Ред-тим', icon: Swords, cost: 2,
    desc: 'Атака решения с разных углов', placeholder: 'Что проверить на прочность?…',
    requiredSkill: 'red-team',
  },
  {
    id: 'trace', group: 'Исследовать', name: 'Трассировка', shortName: 'Трассировка', icon: Route, cost: 2,
    desc: 'Конкурирующие гипотезы «почему»', placeholder: 'Наблюдение, которое нужно объяснить…',
    requiredSkill: 'oh-my-claudecode:trace',
  },
  {
    id: 'sci', group: 'Исследовать', name: 'Анализ кода', shortName: 'Анализ', icon: FlaskConical, cost: 2,
    desc: 'Параллельные учёные + отчёт', placeholder: 'Цель анализа…',
    requiredSkill: 'oh-my-claudecode:research',
  },
];

export function teamMechanic(id: TeamMechanicId): TeamMechanic {
  return TEAM_MECHANICS.find(m => m.id === id)!;
}

// === Состав меню по контексту чата (ADR-043 §1.6/П9) ===

// Контекст чата — единственный вход скрытия механик. staff — режим «Командная
// реализация» включён (чат-штаб); key — ключевой чат фичи (curator/key в индексе
// фич, без штаба); normal — обычный чат, показывается всё
export type TeamChatKind = 'staff' | 'key' | 'normal';

// Рабочие механики-одноходовки (П9): в штабе/ключевом чате фичи скрыты. Там любая
// работа идёт задачей фичи (гейт координатора), и одноходовки упирались бы в отказы
// инструментов, не сделав ничего. implementMode не в списке: новая вводная в штабе —
// легальный вход, а в ключевом чате без штаба он и есть способ штабом стать.
// Обычный чат не фильтруется вовсе («обычный чат не меняем»)
const WORK_MECHANIC_IDS: ReadonlySet<TeamMechanicId> = new Set(['autopilot', 'implement', 'qa']);

// Обсуждающие механики (§1.6): их ход обязан кончиться исходом обсуждения —
// фича заведена или явный отказ. Список — зеркало DiscussionMechanicPrefixes на бэке
// (TeamProtocolMarkers): фронт отвечает за обвязку, бэк — за детект по префиксу хода
export const DISCUSSION_MECHANIC_IDS: ReadonlySet<TeamMechanicId> = new Set([
  'discuss', 'panel', 'consensus', 'interview', 'review', 'redteam', 'trace', 'sci',
]);

// Механики для меню в чате с данным контекстом. Порядок — реестра (по ключу в
// TEAM_MECHANICS), фильтрация позиций не переупорядочивает
export function mechanicsForChat(chat: TeamChatKind): TeamMechanic[] {
  return TEAM_MECHANICS.filter(m => chat === 'normal' || !WORK_MECHANIC_IDS.has(m.id));
}

// Ключевой чат фичи — по контракту feature.keySessionId (маршрут докладов), а не по
// виду связи chats: вид key в связях не отдаётся вовсе (ADR-031 §1 — ключевой приходит
// как curator/orchestrator), а curator есть и у чатов, чей ключевой — другой чат цепочки
// (ревью R-B3D2). rows — срез featureOf sessionId (lib/featuresIndex)
export function isFeatureKeyChat(
  rows: ReadonlyArray<{ feature: { keySessionId: string | null } }>,
  sessionId: string,
): boolean {
  return rows.some(r => r.feature.keySessionId === sessionId);
}

// Фиксированное начало обвязки дискуссии — по нему же детектится бейдж в ленте
const DISCUSS_PREFIX = 'Обсуди со мной и командой вопрос';

// Тема в двойных кавычках для string-механик (ralplan/deep-interview/autopilot/trace/sci):
// внутренние прямые кавычки заменяются на «ёлочки» (попарно), иначе цитата рвётся, а
// декодер quotedTopic режет тему по первой внутренней кавычке. JSON-механики не трогаем —
// JSON.stringify экранирует сам.
function quoteTopic(t: string): string {
  let open = true;
  const safe = t.replace(/"/g, () => {
    const ch = open ? '«' : '»';
    open = !open;
    return ch;
  });
  return `"${safe}"`;
}

// Обвязка исхода обсуждения (ADR-043 §1.6): обсуждающая механика обязана кончиться
// исходом — фича заведена (`<team:outcome feature="…"/>`) или явный отказ
// (`<team:outcome declined>причина</team:outcome>`). Едет ХВОСТОМ хода отдельным
// абзацем: префикс команды остаётся первым — по нему сервер опознаёт обсуждение
// (IsDiscussionMechanic), а модели закрывать обсуждение исходом проще последней
// инструкцией. Маркер сервер ищет вне код-блоков, поэтому просим не цитировать его
// примером и ставить последней строкой. Подставляемого значения-заглушки в тексте нет
// (ревью R-B3D2): модель копирует примеры дословно, сервер принял бы «id_эпика» за
// настоящий исход (OutcomeFeatureRegex берёт значение как есть) и карточку не поставил
// бы; формат описывается словами, id — только реальный, из ответа tasks_start_feature
export const TEAM_OUTCOME_SUFFIX = [
  'Обсуждение обязано кончиться исходом — без него сервер поставит карточку «завести фичу?».',
  'Фича заведена и запущена командой tasks_start_feature — поставь в самом конце ответа маркер: самозакрывающийся тег team:outcome с атрибутом feature в двойных кавычках, где точный id эпика из ответа tasks_start_feature.',
  'Фича не нужна — поставь в конце ответа маркер <team:outcome declined>короткая причина</team:outcome>.',
  'Маркер — последней строкой ответа, вне код-блоков и без цитирования примером.',
].join('\n');

// Команда механики без обвязки исхода — единая точка для билдера и тестов
function buildMechanicCommand(
  id: TeamMechanicId,
  topic: string,
  s: TeamMechanicSettings,
  chatContext?: string,
): string {
  const t = topic.trim();
  switch (id) {
    case 'discuss': {
      // Обвязка — язык cross-examination из hyperplan OmO (перенесена из DiscussTeamDialog).
      // Инструмент консультации НЕ называем: в чате с файловыми сабагентами-персонами это
      // Task(subagent_type=handle), в остальных — persona_ask; выбор описан системным
      // блоком о консультациях (BuildMentionsHint), жёсткая ссылка на persona_ask ломалась.
      const mentions = s.participants.map(p => `@${p.handle}`).join(' и ');
      return (
        `${DISCUSS_PREFIX}: ${t}\n\n` +
        `Спроси мнение ${mentions} способом из системного блока о консультациях с персонами ` +
        `(вопрос формулируй самодостаточно, с нужным контекстом). Собери позиции. ` +
        `При разногласиях устрой один раунд перекрёстной проверки: слабый тезис атакуй ` +
        `конкретным контраргументом и перешли автору на защиту, сильный отмечай ` +
        `«УСТОЯЛ — причина». Дистиллируй итог, оставив только обоснованное: к чему пришли, ` +
        `что осталось спорным (с аргументами сторон). Заверши своим взвешенным выводом.`
      );
    }
    case 'panel': {
      // Workflow-скрипт парсит JSON-args из строки сам; participants — handle персон
      // для ролей по порядку [Генератор, Критик, Адвокат, Модератор] (см. panel-of-experts.js)
      const args: Record<string, unknown> = { topic: t, rounds: s.rounds };
      if (s.attachContext && chatContext) args.brief = chatContext;
      if (s.expertsMode === 'personas' && s.participants.length > 0)
        args.participants = s.participants.map(p => p.handle);
      return `/panel-of-experts ${JSON.stringify(args)}`;
    }
    case 'consensus': {
      const flags = [
        s.interviewFirst ? '--interactive' : null,
        s.deliberate ? '--deliberate' : null,
      ].filter(Boolean).join(' ');
      return `/oh-my-claudecode:ralplan ${flags ? flags + ' ' : ''}${quoteTopic(t)}`;
    }
    case 'interview':
      return `/oh-my-claudecode:deep-interview --${s.depth} ${quoteTopic(t)}`;
    case 'autopilot':
      return `/oh-my-claudecode:autopilot ${quoteTopic(t)}`;
    case 'qa':
      // verify пришёл на место удалённого в OMC 5.8.x ultraqa: цель — свободная фраза,
      // qaTarget словами из того же словаря, что и чипы, комментарий — следом. Старый
      // флаговый формат остался в истории: распознаётся (DETECT_PREFIXES) и разбирается
      // (describeTeamTurn), но новыми ходами не собирается.
      return `/oh-my-claudecode:verify ${QA_LABEL[s.qaTarget]}${t ? ` ${t}` : ''}`;
    case 'trace':
      return `/oh-my-claudecode:trace ${quoteTopic(t)}`;
    case 'sci':
      // research — каноническая исследовательская полоса OMC (пришёл на место удалённого
      // в 5.8.x sciomc): отвечает находками, привязанными к источникам
      return `/oh-my-claudecode:research ${quoteTopic(t)}`;
    case 'review': {
      // review-consilium.js парсит JSON-args сам; participants — handle персон по порядку осей
      const args: Record<string, unknown> = { lenses: s.reviewLenses, verify: s.reviewVerify };
      if (t) args.target = t;
      if (s.participants.length > 0) args.participants = s.participants.map(p => p.handle);
      return `/review-consilium ${JSON.stringify(args)}`;
    }
    case 'redteam': {
      const args: Record<string, unknown> = { angles: s.attackAngles };
      if (t) args.target = t;
      if (s.participants.length > 0) args.participants = s.participants.map(p => p.handle);
      return `/red-team ${JSON.stringify(args)}`;
    }
    case 'implement': {
      // executors — handle персон-исполнителей (round-robin по под-задачам в team-implement.js)
      const args: Record<string, unknown> = { task: t, worktree: s.implWorktree, verify: s.implVerify };
      if (s.participants.length > 0) args.executors = s.participants.map(p => p.handle);
      return `/team-implement ${JSON.stringify(args)}`;
    }
    case 'implementMode':
      // Режим чата: обвязки нет — тема уходит обычным сообщением, а сам режим включается
      // REST-вызовом PUT /chats/{id}/team-implement до отправки (см. Composer.handleSend)
      return t;
  }
}

/**
 * Собирает текст хода для механики. Тема берётся из композера; настройки — из раскрывашки.
 * Для autopilot цикл «до готово» включается ОТДЕЛЬНО (PUT /chats/{id}/loop) —
 * в тексте хода это не отражается. Обсуждающие механики (discuss, panel, consensus,
 * interview, review, redteam, trace, sci) дополнительно получают обвязку исхода:
 * ход обязан кончиться `<team:outcome …/>` или карточкой «завести фичу?» с сервера.
 */
export function buildTeamTurnText(
  id: TeamMechanicId,
  topic: string,
  s: TeamMechanicSettings,
  chatContext?: string,
): string {
  const base = buildMechanicCommand(id, topic, s, chatContext);
  return DISCUSSION_MECHANIC_IDS.has(id) ? `${base}\n\n${TEAM_OUTCOME_SUFFIX}` : base;
}

// Детект механики по тексту отправленного сообщения — для бейджа в ленте
// (аналог lib/ultrawork.ts: фронт распознаёт то же правило сам, история хранит исходный текст)
const DETECT_PREFIXES: ReadonlyArray<[string, TeamMechanicId]> = [
  ['/panel-of-experts', 'panel'],
  ['/oh-my-claudecode:ralplan', 'consensus'],
  ['/oh-my-claudecode:deep-interview', 'interview'],
  ['/oh-my-claudecode:autopilot', 'autopilot'],
  // verify/research — текущие команды; ultraqa/sciomc удалены из OMC 5.8.x, но таблица
  // их держит: ходы, отправленные до перевода, лежат в истории и должны распознаваться
  ['/oh-my-claudecode:verify', 'qa'],
  ['/oh-my-claudecode:ultraqa', 'qa'],
  ['/oh-my-claudecode:trace', 'trace'],
  ['/oh-my-claudecode:research', 'sci'],
  ['/oh-my-claudecode:sciomc', 'sci'],
  ['/review-consilium', 'review'],
  ['/red-team', 'redteam'],
  ['/team-implement', 'implement'],
  [DISCUSS_PREFIX, 'discuss'],
];

export function detectTeamMechanic(text: string | null | undefined): TeamMechanicId | null {
  const trimmed = (text ?? '').trimStart();
  for (const [prefix, id] of DETECT_PREFIXES)
    if (trimmed.startsWith(prefix)) return id;
  return null;
}

// Подпись ориентировочной тяжести для зоны настроек
export function costEstimate(id: TeamMechanicId, s: TeamMechanicSettings): string {
  switch (id) {
    case 'discuss': return `≈${s.participants.length + 1} вызова`;
    case 'panel': return `до ${s.rounds * 4 + 1} субагентов`;
    case 'consensus': return 'консенсус до 5 итераций';
    case 'interview': return `${{ quick: '3–5', standard: '5–9', deep: '9+' }[s.depth]} вопросов`;
    case 'autopilot': return 'цикл «до готово»';
    case 'qa': return 'до 5 циклов починки';
    case 'trace': return '3 гипотезы + опровержение';
    case 'sci': return 'параллельные агенты + синтез';
    case 'review': {
      const n = s.reviewLenses.length || 1;
      return s.reviewVerify ? `${n} осей + проверка находок` : `${n} осей ревью`;
    }
    case 'redteam': return `${s.attackAngles.length || 1} углов атаки + синтез`;
    case 'implement': return s.implWorktree ? 'параллельно в worktree + merge' : 'последовательная раздача';
    case 'implementMode': return s.modeAutoWaves ? 'волны идут сами' : 'подтверждение после каждой волны';
  }
}

// === Декодер командного хода → человекочитаемое описание (обратный buildTeamTurnText) ===
// Текст механики уходит в историю дословно (его читает модель/CLI), но человеку
// показываем красиво: механика + тема + чипы параметров. Используется в ленте
// (карточка вместо сырого JSON) и в превью списка чатов.

export interface TeamTurnInfo {
  id: TeamMechanicId;
  topic: string;
  chips: string[];
}

const LENS_LABEL = new Map<string, string>(REVIEW_LENSES);
const ANGLE_LABEL = new Map<string, string>(ATTACK_ANGLES);
const DEPTH_LABEL: Record<string, string> = { quick: 'быстро', standard: 'стандарт', deep: 'глубоко' };
const QA_LABEL: Record<string, string> = { tests: 'тесты', build: 'сборка', lint: 'линт', typecheck: 'типы' };

// Русская форма числительного (1 раунд / 2 раунда / 5 раундов)
function plural(n: number, one: string, few: string, many: string): string {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return few;
  return many;
}

// JSON-аргументы механики: срез от первой { до ПАРНОЙ закрывающей скобки — с учётом
// строк и escape внутри значений. Обвязка исхода едет хвостом хода отдельным абзацем,
// поэтому срез до конца текста ломал JSON.parse и терял args целиком (ревью R-B3D2);
// разбор аргументов не зависит от хвоста. Незакрытый/битый JSON — пустые args
function parseJsonArgs(text: string): Record<string, unknown> {
  const start = text.indexOf('{');
  if (start === -1) return {};
  let depth = 0, inString = false, escaped = false, end = -1;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
  }
  if (end === -1) return {};
  try { return JSON.parse(text.slice(start, end)) as Record<string, unknown>; } catch { return {}; }
}

function quotedTopic(text: string): string {
  return text.match(/"([^"]*)"/)?.[1] ?? '';
}

function handleChips(arr: unknown): string[] {
  return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string').map(h => `@${h}`) : [];
}

export function describeTeamTurn(text: string | null | undefined): TeamTurnInfo | null {
  const id = detectTeamMechanic(text);
  if (!id) return null;
  const t = (text ?? '').trim();
  const chips: string[] = [];
  let topic = '';

  switch (id) {
    case 'discuss': {
      topic = t.slice(DISCUSS_PREFIX.length).replace(/^:\s*/, '').split('\n')[0].trim();
      chips.push(...Array.from(new Set(t.match(/@[a-zA-Z0-9_-]+/g) ?? [])));
      break;
    }
    case 'panel': {
      const a = parseJsonArgs(t);
      topic = String(a.topic ?? '');
      if (a.rounds) chips.push(`${a.rounds} ${plural(Number(a.rounds), 'раунд', 'раунда', 'раундов')}`);
      chips.push(...handleChips(a.participants));
      break;
    }
    case 'review': {
      const a = parseJsonArgs(t);
      topic = String(a.target ?? '') || 'текущий дифф';
      for (const l of (Array.isArray(a.lenses) ? a.lenses : [])) chips.push(LENS_LABEL.get(String(l)) ?? String(l));
      if (a.verify) chips.push('проверка находок');
      chips.push(...handleChips(a.participants));
      break;
    }
    case 'redteam': {
      const a = parseJsonArgs(t);
      topic = String(a.target ?? '') || 'текущее решение';
      for (const g of (Array.isArray(a.angles) ? a.angles : [])) chips.push(ANGLE_LABEL.get(String(g)) ?? String(g));
      chips.push(...handleChips(a.participants));
      break;
    }
    case 'implement': {
      const a = parseJsonArgs(t);
      topic = String(a.task ?? '');
      if (a.worktree) chips.push('в worktree');
      if (a.verify) chips.push('с проверкой');
      chips.push(...handleChips(a.executors));
      break;
    }
    case 'consensus': {
      topic = quotedTopic(t);
      if (t.includes('--interactive')) chips.push('интервью');
      if (t.includes('--deliberate')) chips.push('тщательно');
      break;
    }
    case 'interview': {
      topic = quotedTopic(t);
      const m = t.match(/--(quick|standard|deep)/);
      if (m) chips.push(DEPTH_LABEL[m[1]]);
      break;
    }
    case 'qa': {
      if (t.startsWith('/oh-my-claudecode:ultraqa')) {
        // Старый формат: /oh-my-claudecode:ultraqa --<цель> <комментарий>
        const m = t.match(/--(tests|build|lint|typecheck)/);
        if (m) chips.push(QA_LABEL[m[1]]);
        topic = t.replace(/^\/oh-my-claudecode:ultraqa\s*--\w+\s*/, '').trim();
      } else {
        // Новый формат: /oh-my-claudecode:verify <цель словами> <комментарий> — цель
        // первое слово, совпадающее со значением QA_LABEL, тема — комментарий за ней
        const rest = t.replace(/^\/oh-my-claudecode:verify\s+/, '');
        const label = Object.values(QA_LABEL).find(l => rest.startsWith(l));
        if (label) {
          chips.push(label);
          topic = rest.slice(label.length).trim();
        } else {
          topic = rest.trim();
        }
      }
      break;
    }
    case 'autopilot':
    case 'trace':
    case 'sci':
      topic = quotedTopic(t);
      break;
    case 'implementMode':
      // Не детектится (обычное сообщение) — ветка недостижима, нужна для полноты switch
      break;
  }

  return { id, topic, chips };
}

// Короткое превью командного хода для списка чатов («Панель экспертов: тема»)
// вместо сырого JSON в lastMessage. null — не механика (показать оригинал).
export function teamTurnPreview(text: string | null | undefined): string | null {
  const info = describeTeamTurn(text);
  if (!info) return null;
  return `${teamMechanic(info.id).name}${info.topic ? `: ${info.topic}` : ''}`;
}
