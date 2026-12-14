// Типы домена «Расход, лимиты и квоты аккаунтов» (переехали из types/index.ts, S5-P4 и P11). types/index.ts ре-экспортирует их через `export type *` — внешние импорты не меняются.

// ===== Аналитика расхода токенов (Spend Analytics v2, /api/spend/*) =====

// Токены везде объектом — форма ответа бэкенда (docs/architecture/spend-analytics-api.md)
export interface SpendTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
  total: number;
}

// Токены дня по ценовым классам моделей. Класс определяет бэк (S1): фронт
// красит по ключу и НЕ знает, какая модель какого класса.
export interface SpendTierCounts {
  free: number;
  cheap: number;
  expensive: number;
}

// Точка дневного ряда обзора/виджета; aggregated — день свёрнут (за детальным окном)
export interface SpendDayPoint {
  date: string;
  aggregated: boolean;
  total: number;
  bySource: Record<string, number>;
  // Раскладка дня по ценовым классам (бэк кладёт не везде — старые ответы без поля)
  byTier?: SpendTierCounts;
  falGenerations: number;
}

// Строка карточки-топа обзора и узел pivot-дерева (одна форма у бэкенда)
export interface SpendCardRow {
  key: string;               // id значения; "" — узел «без значения»
  name: string | null;       // null — сущность удалена
  meta: string | null;       // у чатов: "chat" | "task"
  tokens: SpendTokens;
  turns: number;
  falGenerations: number;
  // Ценовой класс модели строки (free|cheap|expensive). Заполнен для разрезов
  // «модель» и «провайдер», у прочих — null: класса у них нет
  tier?: string | null;
  // Разрез «пользователь» у владельца общего проекта: сколько приватных чатов участника
  // вошло в его расход и сколько токенов (контракт К7). Бэк пока не отдаёт: нет поля — нет подстроки
  privateChats?: { count: number; tokens: number } | null;
}

export interface SpendOverviewResponse {
  from: string;
  to: string;
  detailDays: number;
  windowStart: string;
  allUsers: boolean;
  totals: SpendTokens;
  turns: number;
  falGenerations: number;
  // Оценка объёма по тарифам API за период (сумма SpendRecord.CostUsd), $.
  // «Модели и расход» → плитка «По тарифам API»: бэк отдаёт не всегда —
  // без поля плитка просто не рисуется.
  costUsd?: number | null;
  // Расход на сервисы Яндекса за период (озвучка SpeechKit): рубли и число оплаченных
  // запросов. null — таких трат не было; с долларами и токенами НЕ складывается — другая валюта
  rub?: { total: number; requests: number } | null;
  byDay: SpendDayPoint[];
  cards: {
    // Разрез по пользователям бэк кладёт только в ответ scope=all — в scope=mine поля нет вовсе
    users?: SpendCardRow[];
    projects: SpendCardRow[];
    models: SpendCardRow[];
    chats: SpendCardRow[];
    personas: SpendCardRow[];
    sources: SpendCardRow[];
    providers: SpendCardRow[];
  };
  topTurns: SpendTurnDto[];
}

export interface SpendPivotNode extends SpendCardRow {
  hasDetail: boolean;        // false — узел целиком из дневных агрегатов (🔒 ходы недоступны)
}

export interface SpendPivotResponse {
  nodes: SpendPivotNode[];
}

// Замер размера постановки задачи по секциям (один запуск исполнителя).
// Только размеры в символах — содержимого постановки и заметок здесь нет by design.
export interface SpendTaskPromptRun {
  at: string;
  taskId: string;
  ownerId: string;
  projectId: string | null;
  sessionId: string | null;
  personaId: string | null;
  totalChars: number;
  totalTokensEst: number;
  task: number;
  expected: number;
  tools: number;
  rules: number;
  restrictions: number;
  delegation: number;
  omo: number;
  context: number;
  notes: number;
}

export interface SpendTaskPromptResponse {
  runs: SpendTaskPromptRun[];
}

export interface SpendTurnDto {
  id: string;
  timestamp: string;
  ownerId: string;
  userName: string | null;
  sessionId: string | null;
  chatName: string | null;
  projectId: string | null;
  projectName: string | null;
  taskId: string | null;
  taskTitle: string | null;
  personaId: string | null;
  personaName: string | null;
  provider: string | null;
  model: string | null;
  source: string;            // chat-turn | one-shot | fal | free
  label: string | null;      // подпись one-shot действия, endpoint fal или метка генерации («image-generation», «… : без картинок», «… : сумма уточняется»)
  tier?: string | null;      // ценовой класс модели хода (free|cheap|expensive)
  tokens: SpendTokens;
  generations: number;
  durationMs: number | null;
  own: boolean;              // ход текущего пользователя → можно «Открыть чат»
}

export interface SpendTurnsResponse {
  total: number;
  windowClamped: boolean;    // в периоде были свёрнутые дни — их ходы недоступны
  items: SpendTurnDto[];
}

export interface SpendTurnDetailResponse {
  turn: SpendTurnDto;
  neighbors: { id: string; timestamp: string; total: number }[];
}

export interface SpendWidgetResponse {
  today: SpendTokens;
  week: SpendTokens;
  todayTurns: number;
  weekTurns: number;
  weekFalGenerations: number;
  byDay: SpendDayPoint[];
}

export interface SpendBadgeResponse {
  sessionId: string;
  total: SpendTokens;
  turns: number;
  lastTurn: SpendTurnDto | null;
}

// ===== Лимиты, квоты, баланс, подписки, снимки использования (P11) =====

// Вариант продолжения чата при исчерпании лимита (из события provider_limit):
// kind='subscription' — другой аккаунт того же пула подписок Claude (та же модель,
// tierLabel — тариф «Max 5×», utilization 0..1); kind='provider' (дефолт) — сторонний
// провайдер (tierLabel/utilization не заполняются)
export interface ProviderFallbackOption {
  key: string;
  displayName: string;
  model: string;
  kind?: 'subscription' | 'provider';
  tierLabel?: string | null;
  utilization?: number | null;
}

// Одно окно квоты CLI-провайдера подписки (GET /api/providers/{key}/balance|usage):
// unit 'percent' — value остаток в процентах ("97.3"); 'count' — "120/300", занято сейчас
// из лимита (моментальный снимок); 'consumed' — "101/4000", израсходовано из лимита (растёт
// монотонно, сбрасывается по resetsAt); 'alive' — "6/6", живых платформ из всех (FreeLLM),
// чем больше, тем лучше — не расход и не исчерпание. count/consumed/alive — уже
// отформатированная строка «N/M»
export type ProviderQuotaWindowUnit = 'percent' | 'count' | 'consumed' | 'alive';

// Прогноз одного окна квоты (бэк: WindowPace.Compute — единственное место расчёта, темп
// СРЕДНИЙ с начала окна). Все проценты — шкала 0..100, фронт не умножает. crossingAt
// заполнен только когда пересечение 100 % строго раньше сброса; pacePct — средний расход
// за сутки в процентных пунктах. Тип общий: окна карточки баланса (ProviderQuotaWindow.
// forecast), подписки (/api/usage — windowPaces) и план (/api/usage/plans — windowPace)
export interface WindowPaceInfo {
  usedPct: number;
  elapsedPct: number;
  projectedPct: number;
  pacePct: number;
  crossingAt: string | null;
  minutesToReset: number;
  // Уровень тревоги окна (бэк: WindowPace.LevelOf — единственное место порогов,
  // WarnPct=80). Фронт только печатает тон и текст, projectedPct с порогами не
  // сравнивает. Отсутствует у старых бэков — тон тогда нейтральный
  level?: 'ok' | 'warn' | 'risk' | 'over';
}

export interface ProviderQuotaWindow {
  label: string;
  value: string;
  resetsAt: string | null;
  unit: ProviderQuotaWindowUnit;
  // Прогноз окна (WindowPace): нет длины/сброса, окно только началось — null
  forecast?: WindowPaceInfo | null;
}

// Баланс CLI-провайдера. windows — ВСЕ окна квоты (включая основное), только у квотных
// провайдеров (GLM/Kimi/MiniMax); у денежных (deepseek/moonshot/openrouter) отсутствует/пусто —
// totalBalance/resetsAt остаются единственным источником (обратная совместимость + график)
export interface ProviderBalanceInfo {
  available: boolean;
  currency: string;
  totalBalance: string;
  asOf?: string;
  resetsAt?: string | null;
  windows?: ProviderQuotaWindow[] | null;
  // Доп. сведения в раскрытую карточку (напр. «В том числе подарочных: $5», расход по периодам,
  // уровень подписки, сводка за 24ч у FreeLLM) — null/отсутствует: показать нечего
  note?: string | null;
  // === Типизированные поля «Модели и расход» (models-spend-data-spec) ===
  // Все опциональны: «не разобралось — поля нет», вёрстка обязана жить без них.
  // Пишет ли бэк историю баланса (для sparkline в раскрытии)
  trackHistory?: boolean;
  // Подарочный (бонусный) остаток в валюте баланса — показывается «из них $N подарочных»
  grantedBalance?: number | null;
  // Тариф подписки провайдера без приставки «Подписка:» (напр. "Standard") — пилюля в шапке
  planLabel?: string | null;
  // Предел расхода ключа (OpenRouter): шкала «осталось из $N лимита ключа», только в «Деньгах»
  keyLimit?: { remaining: number; total: number } | null;
  // Расход по данным самого провайдера (НЕ наш SpendStore) — подпись «по данным OpenRouter»
  spend?: { daily: number; weekly: number; monthly: number } | null;
  // Здоровье агрегатора (FreeLLM): запросы за 24ч, успешность, живые платформы
  health?: {
    requests24h?: number | null;
    successRate?: number | null;
    platformsAlive?: number | null;
    platformsTotal?: number | null;
  } | null;
}

// Снимок использования окна во времени (история с бэка, data/usage.json) — для экрана usage и тренда
export interface UsageSnapshot {
  timestamp: string;
  limitType: string;
  // Чей снимок: ключ подписки пула ("claude", …) или CLI-провайдера ("glm", "deepseek")
  subscriptionKey?: string;
  utilization?: number;
  status?: string;
  isUsingOverage?: boolean;
  resetsAt?: string;
  overageStatus?: string;
  overageResetsAt?: string;
  // Кто записал снимок: живой ход чата, идл-пинг простаивающего аккаунта или OAuth-опрос
  // лимитов; null/отсутствует — записи до фичи идл-пинга (обратная совместимость)
  source?: 'turn' | 'probe' | 'oauth' | null;
}

// Тариф подписки (с бэка, из credentials)
export interface PlanInfo {
  subscriptionType?: string;
  rateLimitTier?: string;
  label: string;
}

// Ответ /api/usage: история снимков + тариф
export interface UsageResponse {
  snapshots: UsageSnapshot[];
  plan?: PlanInfo;
  subscriptions?: Record<string, SubscriptionUsage>;
  // Порог утилизации 5h-окна, выше которого аккаунт выведен из ротации новых чатов
  rotationThreshold?: number;
  // Порог утилизации недельного окна (дефолт бэка 0.95) — вторая причина вывода из ротации:
  // без него бейдж объяснял бы недельную перегрузку фразой «5ч 35% ≥ порога 80%»
  weeklyThreshold?: number;
  // Ключ аккаунта, куда фактически ушёл бы новый чат сейчас (детерминированный выбор):
  // при отсутствии свободных пул спиллит на перегруженный — бейдж показывает это честно
  routingTarget?: string;
  // Снимки окон лимитов сторонних CLI-провайдеров (glm/deepseek) — их Anthropic-совместимые
  // эндпоинты тоже шлют rate_limit_event, снимки пишутся под ключ провайдера
  providers?: Record<string, UsageSnapshot[]>;
  // Статус опроса api/oauth/usage по ключам аккаунтов: "ok" | "unauthorized" (токен
  // не подходит — setup-токен вместо полноценного входа) | "rate_limited" (429: опрос
  // упёрся в лимит частоты, ждёт backoff) | "refresh_rate_limited" (429 на продлении
  // access-токена профиля: вход живой, повтор сам) | "error"
  pollStatuses?: Record<string, string>;
  // Локальная модель (Ollama или llama-server): какая модель и на какие фоновые действия
  // она заведена. Имя поля контрактное и не переименовывается вместе с движком.
  ollama?: OllamaUsageInfo;
  // «Провайдер исчерпан по лимиту» для строк моделей композера (шаг S1): ключ есть ТОЛЬКО
  // у исчерпанного провайдера — бэк считает в одной точке (LlmProviderAvailability.
  // ExhaustedProviders): сторонний — когда у КАЖДОГО его аккаунта пауза usage_limit,
  // claude — когда исчерпаны все включённые подписки пула. Близкий лимит, rate_limit,
  // сеть, auth и неизвестное ключа не дают. null/нет поля — исчерпанных нет, строки
  // обычные; resetsAt — самый ранний срок сброса (фронту пока не нужен, тип держим).
  providerLimits?: Record<string, { resetsAt?: string | null }> | null;
}

// Блок «Локальная модель» на экране использования. У локального движка нет лимитов/баланса
// (бесплатно), показываем модель и маршрут каждого фонового действия (локаль/claude).
export interface OllamaUsageInfo {
  enabled: boolean;
  model?: string | null;
  baseUrl?: string | null;
  // Какой движок поднят на бэкенде: 'ollama' | 'llama-server' (конфиг LocalLlm:Provider).
  // Поля может не быть — старый бэкенд его не шлёт, подпись тогда прежняя, «Ollama».
  provider?: string;
  actions: OllamaActionInfo[];
  // Локальные движки, которые UI «Исполнители ночи» может предложить (W2c): «local» (основной
  // LocalLlm) первым, затем включённые LocalEngines:* в порядке регистрации — порядок списка
  // есть приоритет, фронт его не сортирует. maxConcurrency — потолок параллельности движка,
  // то же число, по которому валидатор списка мерит parallel. Поля может не быть: лёгкий ответ
  // /usage (scope=limits) вообще не строит блок ollama.
  localEngines?: { name: string; title: string; maxConcurrency: number }[];
}

// Раскрытие пресета в ответе места каталога: заполнено, когда назначение места —
// общий пресет (route при этом развёрнут в первый шаг — для «Сейчас пойдёт»);
// name null — битая ссылка (пресет удалён)
export interface PlacePresetRef {
  id: string;
  name: string | null;
  steps: string[];
}

export interface OllamaActionInfo {
  key: string;
  title: string;
  group: string;
  // Начинается ли действие с локальной модели прямо сейчас (с учётом доступности Ollama)
  routedToOllama: boolean;
  // Откуда взято действующее значение: дефолт каталога, конфиг Ollama:Actions или выбор админа
  source?: 'default' | 'config' | 'admin';
  // Исполнитель первого шага: 'local' | 'tier:strong|medium|weak' (слот) | id модели
  // провайдера; легаси 'claude'/'default' ≙ tier:medium. Если назначение — пресет,
  // здесь развёрнутый первый шаг цепочки, а сам пресет — в поле preset
  route?: string;
  // Пресет назначения (разворачивается в route на бэке); null — назначение не пресет
  preset?: PlacePresetRef | null;
  // Подпись именованного локального движка (например «Gemma 4»), когда route='local' ведёт на него,
  // а не на основную локальную модель; null/нет — основной движок
  engine?: string | null;
  // Действию нужна сильная модель (лицо продукта, генерация артефактов) — локаль ему не
  // годится; пресеты подбирают Claude/облачную модель. В UI помечается бейджем.
  requiresStrong?: boolean;
  // Агентное место (группа «Чаты и персоны»): запускает сессию claude CLI, поэтому
  // локальная модель и direct:-модели ему недоступны
  agentic?: boolean;
  // Что место получает на вход (ADR-027 §2): 'text' — только текст, 'images' — текст плюс
  // картинки (разметка фото персонажа). Для мест с картинками локаль, direct:-модели,
  // пресеты и модели без зрения недоступны. Старый бэк поле не шлёт — дефолт 'text'.
  input?: 'text' | 'images';
  // Место умеет считать ракурс лица локально (InsightFace, маршрут face-pose) — только
  // место ракурса. Пикер на нём показывает пункт «Локально, InsightFace».
  facePose?: boolean;
  // Флаг каталога места: оно умеет вести несколько работ на локальных движках одновременно
  // и смотрит список своих исполнителей (сейчас это одно wiki-nightly). UI рисует блок
  // «Исполнители ночи» только при этом флаге.
  parallelExecutors?: boolean;
  // Список исполнителей места (что админ дал месту через PUT {key}/executors): maxTotal —
  // потолок одновременных слотов одного владельца (1..4), items — движки в порядке стора:
  // порядок списка = приоритет, свободный слот первого получает чат раньше; фронт его не
  // сортирует. null/нет — списка нет: место идёт по своему маршруту, как до фичи.
  executors?: { maxTotal: number; items: { engine: string; parallel: number }[] } | null;
}

// Ответ ручной пробы судьи вики (контракт S1: POST /admin/local-actions/wiki-judge/probe).
// Отказ модели — 200 с ok=false и короткой причиной в error; выключенная подсистема Notes —
// 503 { error }, который request() бросает как есть. route — эффективный маршрут, по которому
// реально пошёл вызов; model — фактически ответившая модель: при фолбэке она отличается от
// маршрута, и именно это проба показывает.
export interface JudgeProbeResponse {
  ok: boolean;
  route: string | null;
  model: string | null;
  costUsd: number | null;
  error: string | null;
}

export interface SubscriptionUsage {
  snapshots: UsageSnapshot[];
  name?: string;
  // Берёт ли пул этот аккаунт для новых чатов + эффективная утилизация 5h-окна (0..1)
  inRotation?: boolean;
  utilization?: number;
  // Жёсткое исчерпание (rejected/100%) — выведен независимо от числа utilization
  exhausted?: boolean;
  // Ярлык тарифа ("Max 20×", "Pro", …) — по нему пул приоритизирует аккаунты
  tier?: string;
  // Готовая PowerShell-команда входа в профиль аккаунта (для плашки «нужен claude login»);
  // null — команда неприменима (токен приходит из env, логин в файл не поможет)
  loginCommand?: string | null;
  // Способности аккаунта по тарифу: пул отсекает его раньше сравнения утилизаций
  // (SupportsModel в ClaudeSubscriptionPool), карточка рисует пилюлю «Без Opus» / «Без 1M»
  // рядом с тарифом. false → не принимает соответствующие ходы (но всё ещё в ротации
  // для доступных моделей); null → поле не пришло со старого бэка снимков (обратная
  // совместимость data/usage.json), пилюлю не рисуем, дефолт true неинформативен.
  supportsOpus?: boolean | null;
  supports1M?: boolean | null;
  // Эффективная утилизация недельного окна (0..1) — вторая ось вывода из ротации наравне
  // с utilization: аккаунт с 5ч 35% и 7д 99% пул уже не берёт (ClaudeSubscriptionPool.IsOverloaded)
  weeklyUtilization?: number;
  // Живые пометки «модель недоступна на ЭТОЙ подписке» (пара подписка × модель). Истёкшие
  // бэкенд не отдаёт; пустой список = пометок нет. Без них подписка выглядит полностью
  // здоровой («В ротации», лимит не исчерпан), а ходы конкретной модели на неё не идут
  unavailableModels?: ModelUnavailableMark[];
  // Прогноз по живым окнам этой подписки (limitType → WindowPaceInfo): полный ответ
  // /api/usage. Лёгкий scope=limits — без прогноза (null)
  windowPaces?: Record<string, WindowPaceInfo> | null;
  // Маршруты аутентификации (SUB-2KEY): authRoute — ЭФФЕКТИВНЫЙ маршрут хода сейчас
  // ("oauth" | "api" | null — запись не обслужит ход ни одним маршрутом); hasFallbackApiKey —
  // у записи задан резервный API-ключ (второй маршрут поверх OAuth); apiRouteDown —
  // API-маршрут недоступен (исчерпание кредитов либо негодный ключ). По этим полям
  // карточка показывает, по какому маршруту идёт ход, и состояние обоих. У записей без
  // резервного ключа поля пустые/false — прежняя картина.
  authRoute?: string | null;
  hasFallbackApiKey?: boolean;
  apiRouteDown?: boolean;
}

// Пометка «модель недоступна на подписке». reason — «model_no_access» (нет доступа по
// тарифу) | «model_out_of_credits» (кончились usage credits модели); until — момент, до
// которого пара не пробуется. model — нормализованный id (нижний регистр), в этом же виде
// его ждёт эндпоинт досрочного сброса
export interface ModelUnavailableMark {
  model: string;
  reason: string;
  until: string;
}

// ===== Планы провайдеров и подписок и их прогнозы (вариант Г, /api/usage/plans) =====
// Типы — ровно ответ бэка (UsagePlansController → ProviderPlanService.GetSnapshotAsync,
// шаг Б4): имена полей camelCase как сериализует ASP.NET Core, коды статусов — словарь
// PlanVerdicts, своих имён фронт не придумывает. Проценты DTO — 0..100 (та же шкала,
// что points[].pct): повторного умножения на фронте нет. Даты DateOnly — строки
// «ГГГГ-ММ-ДД» без времени; моменты — ISO UTC, как их отдаёт бэк.

// Классы вердикта — серверный словарь (PlanVerdicts, PlanForecast.cs); новый класс на
// бэке = новое состояние в макете. 16-я строка макета «Подписка на окнах квоты» — не
// отдельный код: это no_forecast для unit='quota' (линия «нет лимита или остатка» к
// квотным планам не относится).
export type PlanVerdictCode =
  | 'ok' | 'exhaust_before_payment' | 'tight' | 'unused_limit' | 'no_forecast'
  | 'insufficient_data' | 'overdue' | 'not_renewed' | 'remaining_unknown'
  | 'analytics_off' | 'currency_mismatch';

export type PlanKind = 'provider' | 'subscription';
export type PlanUnit = 'money' | 'tokens' | 'requests' | 'quota';
export type PlanPeriod = 'week' | 'month' | 'year';
// Источник остатка (приоритет: баланс > ручной > расчётный, не усредняется) и основание
// темпа (balance — по падению баланса, spend — по расходу). Оба — machine-codes сервера.
export type PlanRemainingSource = 'balance' | 'manual' | 'computed';
export type PlanRateBasis = 'balance' | 'spend';

// Модель оплаты провайдера (волна 2, ProviderBillingModels): «как провайдер платит» —
// фиксированной подпиской или по расходу. Отдельная ось от PlanKind («чей это план»);
// null в строке — «выбор не сделан», это не третий тариф и не дефолт.
export type ProviderBillingModel = 'subscription' | 'usage';

// Причины состояния плана (ProviderBillingResolver.Reason*): активной проекции нет до
// явного шага админа. Текст человеку собирает фронт по коду (REASON_TEXT в plans.ts),
// диагноз из чисел не выводит
export type PlanReasonCode =
  | 'billing_model_required' | 'billing_model_not_selected' | 'billing_key_gone'
  | 'billing_unit_not_allowed' | 'billing_cycle_incomplete';

// Закрытый период плана (строка истории, добавляется только явным «Оплачено — новый
// период»); значения — на момент закрытия, их позже не восстановить
export interface PlanClosedPeriodDto {
  start: string;
  end: string;
  unit: string;
  limit?: number | null;
  amount?: number | null;
  // Измеренный расход за закрытый период в единицах плана; null — не измерено (не ноль)
  measuredSpend?: number | null;
  // Вердикт на момент закрытия — код класса
  verdictAtClose?: string | null;
}

// Строка плана — всё, что нужно карточке: дата, сумма, вердикт и его основания, остаток
// с источником, прогноз (дата/доля) и прогноз окна (WindowPace). Текстов человеку фронт
// собирает по verdict — диагноз из чисел не выводит
export interface PlanForecastDto {
  kind: PlanKind;
  key: string;
  displayName: string;
  hasPlan: boolean;
  unit?: PlanUnit | null;
  // Только unit='money'
  currency?: string | null;
  amount?: number | null;
  period?: PlanPeriod | null;
  // Дата следующей оплаты «ГГГГ-ММ-ДД»; двигает её только явный close-period
  nextPaymentDate?: string | null;
  limit?: number | null;
  // Лимит режима «по расходу» (вердикт F2 §2, контракт 6292a9155): отдельное значение от
  // лимита за периода. Активная модель решает, какое из двух показывает редактор:
  // «по расходу» — usageLimit, «по подписке» — limit. Прежние записи без цикла читается
  // этим полем (стор переносит его при чтении), поэтому у прежнего плана расхода limit null
  usageLimit?: number | null;
  // Дата начала отсчёта лимита (режим «по расходу») — не «дата пополнения»:
  // планового пополнения здесь нет. Дата живёт со своим лимитом (usageLimit)
  limitStartDate?: string | null;
  autoRenew: boolean;
  // Момент последней правки (ISO UTC) — версия оптимистической конкуренции: свежая
  // правка из GET отдаётся обратно в PUT/DELETE/close-period
  updatedAt?: string | null;
  closedPeriods?: PlanClosedPeriodDto[] | null;
  // Модель оплаты и её версия — из резолвера, не из имени вида (волна 2). null model —
  // выбор не сделан: для существующего плана это прежний режим (режим совместимости)
  model?: ProviderBillingModel | string | null;
  modelVersion?: string | null;
  // Состояние требует явного шага админа (выбор модели, чужая матрице единица, неполный
  // набор, выбывший ключ): ни прогноза, ни закрытия периода к такой строке нет
  requiresConfirmation?: boolean;
  reason?: PlanReasonCode | string | null;
  // Код статуса от сервера; неизвестный фронт читает нейтрально, без падения
  verdict?: PlanVerdictCode | string | null;
  remainingSource?: PlanRemainingSource | null;
  remaining?: number | null;
  remainingAsOf?: string | null;
  // Дата исчерпания при текущем темпе; null — сервер даты не выдумывает
  etaDate?: string | null;
  // Проекция остатка к дате оплаты
  remainingAtPayment?: number | null;
  // Доля неиспользованного к оплате (0..1 — доля, не процент; в текст — «около N %»)
  unusedShare?: number | null;
  // Окно наблюдения темпа (для основания «по темпу последних N дней»)
  rateDays: number;
  rateBasis?: PlanRateBasis | null;
  // Прогноз ТЕКУЩЕГО окна квоты (WindowPace — темп средний с начала окна): только
  // подписки; для provider-планов — null. Окно только началось или сброшено — null
  windowPace?: WindowPaceInfo | null;
  // Сигнал свёрнутой карточки (Б1, PlanSignal): ровно один тон+код на строку, пороги
  // серверные — фронт их не дублирует. null — сигнала нет (в т.ч. у строк без плана)
  signal?: { tone: 'risk' | 'warn' | 'info' | string; code: string } | null;
  // Сколько процентов оплаченного периода прошло (0..100) — календарная арифметика
  // сервера (PlanCycle); null без датированного цикла. Фронт календарь не считает
  periodElapsedPct?: number | null;
  // Круг единиц, разрешённых сервером для этой строки (Б1): редактор показывает
  // ровно их — клиент матрицу не повторяет. Нет поля (старый бэк) — круг берётся
  // у кандидата (allowedUnitsOf в plans.ts)
  allowedUnits?: PlanUnit[] | null;
  // Аккаунт строки (эпик 0aa4777c): ключ провайдера для цвета/значка и подпись аккаунта
  // («z.ai · ночные задачи»). Ключ плана — ключ АККАУНТА: соединение с карточкой только
  // по точному ключу, не по провайдеру
  providerKey?: string | null;
  accountLabel?: string | null;
  // У провайдера больше одного аккаунта расход Spend (он ведётся по провайдеру) в план
  // аккаунта не привлекается: прогноза по расходу нет, текст вердикта свой (plans.ts)
  spendPerAccountUnavailable?: boolean;
}

// Кандидат для нового плана: провайдер или подписка без завёденного плана. Отдельного
// запроса кандидатов нет — приходят этим же ответом. Матрицу кандидат несёт с волны 2:
// эффективную модель, её версию, круг единиц и требование выбора — клиент не выводит их
// из имени вида (круг единиц в редакторе — ровно allowedUnits)
export interface PlanCandidateDto {
  kind: PlanKind;
  key: string;
  displayName: string;
  model?: ProviderBillingModel | string | null;
  modelVersion?: string | null;
  allowedUnits?: PlanUnit[];
  requiresModel?: boolean;
  // Аккаунт кандидата (эпик 0aa4777c): провайдер и подпись аккаунта — в диалоге по
  // аккаунту заголовок и подпись берутся из них, не из имени провайдера
  providerKey?: string | null;
  accountLabel?: string | null;
}

// Ответ GET /api/usage/plans (и тот же срез после PUT/DELETE/close-period).
// analyticsAvailable=false — Spend выключена: в строках вердикт «аналитика выключена»,
// не 500 и не пустой список
export interface PlansResponse {
  analyticsAvailable: boolean;
  plans: PlanForecastDto[];
  candidates: PlanCandidateDto[];
}

// Лёгкий ответ GET /api/usage/plans?scope=reminder для глобальной полосы-напоминания
// (шаг Б5, макет spend-payment-reminder.md §8). Строки «платим в ближайшие сутки»:
// due — только автопродлеваемые планы с daysUntil ≤ 1 (просрочка включается),
// сортировка по дате, затем по имени. asOf — момент расчёта ISO-UTC, today — дата UTC,
// по которой сервер считает daysUntil: клиент «завтра/сегодня» из локальных часов не выводит.
// totalDue — ровно due.Count; hasMore — заготовка пагинации (в v1 всегда false).
export interface ReminderResponse {
  asOf: string;
  today: string;
  due: ReminderDue[];
  totalDue: number;
  hasMore: boolean;
}

// Строка напоминания: daysUntil считает сервер (NextPaymentDate − today в UTC-датах);
// 0 — сегодня, 1 — завтра, <0 — просрочка. displayName — DisplayName плана, пусто — Key.
export interface ReminderDue {
  kind: string;
  key: string;
  displayName: string;
  nextPaymentDate: string;
  period: string;
  autoRenew: boolean;
  amount: number;
  currency: string | null;
  daysUntil: number;
  // Момент последней правки плана (ISO UTC) — версия для close-period из полосы:
  // устаревшая версия даёт 409 plan_conflict, а не слепую запись поверх чужой правки.
  // Поля может не быть (старый бэк) — тогда close-period идёт без версии, как раньше
  updatedAt?: string | null;
  // Версия настройки оплаты того же ключа — та же, что PlanForecastDto.modelVersion в полном
  // срезе (W2-Ф1, вердикт F2 §1): close-period из полосы подтверждается по обеим версиям,
  // как правка редактора. Для аккаунтов Claude и без настройки — null, «версии нет»;
  // поля может не быть (старый бэк) — тогда полоса подтверждает без версии настройки (null)
  modelVersion?: string | null;
  // Аккаунт строки (эпик 0aa4777c): провайдер и подпись аккаунта. У двух аккаунтов
  // одного провайдера строки различаются подписью (paymentReminder.ts)
  providerKey?: string | null;
  accountLabel?: string | null;
}

// Тело PUT /api/usage/plans/{kind}/{key}: поля плана (составной ключ — в пути) +
// updatedAt хранимой правки для конкуренции (новый план — без него; расхождение — 409
// plan_conflict). Тело close-period и DELETE — PlanVersionBody (обе версии).
// С волны 2: дата и период — пара оплаченного цикла, у режима «по расходу» их нет вовсе
// (их отсутствие — режим, а не ошибка формы); modelUpdatedAt — версия настройки оплаты,
// которую видел редактор (тот же оптимистический контракт: форма после смены модели не
// должна сохранить прежние условия — 409 без записи, форма перечитывает срез)
export interface PlanUpsertDto {
  displayName?: string | null;
  unit?: PlanUnit | null;
  currency?: string | null;
  amount?: number | null;
  period?: PlanPeriod | null;
  nextPaymentDate?: string | null;
  limit?: number | null;
  limitStartDate?: string | null;
  remaining?: number | null;
  remainingAsOf?: string | null;
  autoRenew?: boolean | null;
  updatedAt?: string | null;
  modelUpdatedAt?: string | null;
}

// Тело DELETE и close-period (серверные DeleteRequest / ClosePeriodRequest — одна форма):
// версия хранимой правки плана (для конкуренции с одновременным PUT) и версия настройки
// оплаты, с которой читался экран (null — «настройки не видел»). При существующей версии
// отсутствие или устаревание — 409 без записи (plan_conflict / billing_conflict): план и
// настройка не тронуты (вердикты F1 §3, F2 §1)
export interface PlanVersionBody {
  updatedAt?: string | null;
  modelUpdatedAt?: string | null;
}

// ===== Модель оплаты провайдера (волна 2, /api/usage/provider-billing) =====
// Строка админского среза «кто по подписке, кто по расходу». Безопасный DTO без ключей
// доступа, URL и env — их в типе нет по построению. model=null — «выбор не сделан»;
// suggestion — предложение из машинной конфигурации, только для известных ненастроенных
// ключей, само ничего не записывает; updatedAt — версия записи (для PUT) или null.
export interface ProviderBillingRowDto {
  key: string;
  displayName: string;
  // «Подключён» = живой провайдер (ключ доступа + базовый URL): без него выбор модели
  // доступен, план и баланс — нет
  connected: boolean;
  model: ProviderBillingModel | string | null;
  updatedAt: string | null;
  suggestion: ProviderBillingModel | string | null;
  // Аккаунт строки (эпик 0aa4777c): key — ключ аккаунта («glm», «glm#2»), providerKey —
  // ключ провайдера, accountLabel — подпись аккаунта из реестра
  providerKey?: string | null;
  accountLabel?: string | null;
}

// Ответ GET /api/usage/provider-billing (и тот же срез после PUT)
export interface ProviderBillingSliceDto {
  providers: ProviderBillingRowDto[];
}

// Тело PUT /api/usage/provider-billing/{key}: модель + версия хранимой записи
// (первый выбор — без updatedAt; расхождение — 409 billing_conflict без изменения)
export interface ProviderBillingSetBody {
  model: ProviderBillingModel;
  updatedAt?: string | null;
}

