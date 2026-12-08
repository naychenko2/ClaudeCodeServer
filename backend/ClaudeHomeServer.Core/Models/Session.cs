namespace ClaudeHomeServer.Models;

public enum SessionStatus { Starting, Working, Active, Waiting, Finished, Error, Orphaned }

// Накопленный снимок cost-state CLI (записи {"type":"cost-state"} в транскрипте) на момент
// последнего хода сессии: токены по каждой модели (modelUsage) + total_cost_usd. CLI с 24.09
// восстанавливает эти итоги на --resume, поэтому result.modelUsage/total_cost_usd — НАКОПЛЁННЫЙ
// итог сессии, а не расход одного хода. Расход хода = дельта между двумя такими снимками
// (ClaudeSession); сам снимок живёт персистентно в Session.LastCostState (процесс CLI
// перезапускается между ходами, а --resume восстанавливает итог).
public sealed class ModelUsageSnapshot
{
    public long InputTokens { get; set; }
    public long OutputTokens { get; set; }
    public long CacheReadInputTokens { get; set; }
    public long CacheCreationInputTokens { get; set; }
}

public sealed class SessionCostState
{
    // ClaudeSessionId, к которому относится снимок: CLI пишет cost-state под своим csid, а
    // --resume восстанавливает накопленный итог именно этой csid. Дельта хода считается только
    // внутри одной csid; смена csid (новый разговор/сброс/смена провайдера) — новый накопленный
    // итог с нуля, и весь снимок = расход. null — csid из result не прочитан (сторона).
    public string? ClaudeSessionId { get; set; }
    // model → накопленные токены. Ключ — имя модели из modelUsage.
    public Dictionary<string, ModelUsageSnapshot> Models { get; set; } = new();
    // Накопленная стоимость (total_cost_usd). null — CLI поля не прислал.
    public double? TotalCostUsd { get; set; }
}

// Происхождение чата — вычисляется из TaskId/AutomationRuleId (см. Session.Origin),
// отдельно не хранится, чтобы не было второго источника истины.
public enum ChatOrigin { Manual, Task, Automation }

// Значения Session.OnboardingKind:
// User — онбординг первого входа (ведёт системный «Мастер настройки», персоны у сессии нет);
// Project — онбординг проекта (ведёт личная дефолт-персона владельца);
// ChildRules — онбординг правил детского режима (ведёт закреплённый тьютор, ADR-041 §5).
public static class OnboardingKinds
{
    public const string User = "user";
    public const string Project = "project";
    // Онбординг правил детского режима (ADR-041 §5): интервью ведёт тьютор, правила уже
    // выставил админ; согласие пишет только ChildProfile.RulesAgreedAt/RulesSummary.
    public const string ChildRules = "child-rules";
}

// Состояние цикла «до готово» (флаг work-loop, идея ralph/ulw-loop из oh-my-openagent):
// присутствие объекта у сессии = цикл активен; остановка обнуляет поле.
public class SessionWorkLoop
{
    // Маркер завершения: агент выводит <promise>{Promise}</promise>, когда всё сделано
    public string Promise { get; set; } = "ГОТОВО";
    // Номер текущей итерации (растёт с каждым автопродолжением)
    public int Iteration { get; set; }
    // Потолок итераций — защита от бесконечного цикла (дефолт из конфига Loop:MaxIterations)
    public int MaxIterations { get; set; } = 20;
    // working — рабочие итерации; waiting — координатор ждёт доклада исполнителя по делегированной
    // задаче ИЛИ ответил `<waiting>` (ждёт внешнего события, о котором система знать не может);
    // цикл не шлёт директиву продолжения, ожидание бесплатно (Iteration не растёт), LoopTurnInFlight
    // снят — иначе drain вечно уступает. verifying — финальный верификационный ход после маркера.
    // Iteration++ происходит РОВНО НА ВОЗВРАТЕ waiting→working в ContinueWorkLoopAsync:
    // ждать — бесплатно, но круг «запуск исполнителя → доклад → продолжение» учитывается.
    public string Phase { get; set; } = "working";
    // Счётчик тиков ожидания по маркеру `<waiting>` (задача придёт сама докладом — её НЕ тикаем).
    // WaitingTicks++ в фоне (TickWaitingLoopsAsync) раз в Loop:WaitingTickSeconds, до лимита
    // Loop:MaxWaitingTicks. На потолке — стоп с reason="waiting_timeout". Сбрасывается
    // на каждом возврате в working.
    public int WaitingTicks { get; set; }
    // Момент входа в фазу waiting по маркеру (UTC). null — ожидания по маркеру ещё не было.
    // Персистится через Session в data/sessions.json: тики обязаны переживать рестарт сервера
    // (без этого ход-итерация убит, result не придёт, цикл зависнет навечно).
    public DateTime? WaitingSince { get; set; }
    // Причина ожидания из маркера `<waiting>…</waiting>` (схлопнутая и обрезанная до 300 символов).
    // null — ожидание по живой делегированной задаче (причина не нужна — доклад придёт сам).
    // Хранится на стейте цикла для лога и будущего бейджа.
    public string? WaitingReason { get; set; }
}

// Стадии режима «Командная реализация» — непрерывный контур.
// Wire-токены отдаёт ToWireToken (camelCase), совпадают с метками бейджа режима на фронте.
public enum TeamImplementStage
{
    // Координатор спрашивает человека по вводной, прежде чем планировать (Э8): вопросы идут
    // ASK-карточками, волны на паузе, чат работает в план-режиме. Первая вводная итерации
    // проходит интервью всегда; тупик в волне возвращает практику сюда же.
    Interview,
    // Координатор декомпозирует вводную и готовит карточку плана
    Planning,
    // Карточка плана ждёт единственного согласования человека («Запустить»)
    Confirming,
    // Волна исполнителей в работе
    Wave,
    // Эскалация: практика ждёт решения человека (блокер, провал, исчерпание бюджета)
    AwaitingDecision,
    // Финальная проверка (сборка/тесты) по итогам волн
    Checking,
    // Итерация завершена, режим ждёт новой вводной — жив, НЕ выключен
    Idle
}

public static class TeamImplementStageExtensions
{
    // Wire-токен стадии для фронта (camelCase)
    public static string ToWireToken(this TeamImplementStage stage) => stage switch
    {
        TeamImplementStage.Interview => "interview",
        TeamImplementStage.Planning => "planning",
        TeamImplementStage.Confirming => "confirming",
        TeamImplementStage.Wave => "wave",
        TeamImplementStage.AwaitingDecision => "awaitingDecision",
        TeamImplementStage.Checking => "checking",
        TeamImplementStage.Idle => "idle",
        _ => "planning",
    };

    // Стадии, на которых штаб думает, а не работает (Э8): интервью, планирование и ожидание
    // подтверждения плана. Чат в них держится в план-режиме — правки запрещены самой
    // permission-механикой CLI, а селектор режима у человека заблокирован до «Запустить».
    public static bool IsPlanPhase(this TeamImplementStage stage) =>
        stage is TeamImplementStage.Interview or TeamImplementStage.Planning
            or TeamImplementStage.Confirming;
}

// Повод вызова раздачи волны (D1, ревью 2026-08-17). При снятых авто-волнах договор режима:
// следующая волна идёт только по явной кнопке человека, остальное — гейт-карточка. Нужен
// именно повод: кнопка «Запустить» и «докрут по состоянию после ответа на чужую карточку»
// приводят в один и тот же метод раздачи, а решения о гейте принимает TeamWaveService.
public enum TeamWaveTrigger
{
    // Человек явно запустил работу: «Запустить» на карточке плана или гейта, «Добавить
    // бюджет», «Продолжить», добавочная волна по его вводной. Гейт не нужен — решение
    // запускать уже принято нажатием.
    UserCommand,
    // Конвейер дошёл до раздачи по состоянию после решения человека: ответ на чужую
    // карточку (allow/keepPlan/keepFixing/answer), ответ текстом, выход из интервью
    // после закрытой волны. При AutoWaves == false вместо раздачи — гейт-карточка.
    StateCatchUp,
}

// Вердикт квоты запуска исполнителя со штабного хода-реакции (Э4). Enum в Models, а не в
// ядре: вертикаль Team его принимает и возвращает, иначе сторож границ не пропускает ссылку
// Services.Team → Services.SessionManager. NotTeamMode — чат не в режиме: работает прежний
// запрет DenyOnDelegatedTurn.
public enum TeamRunQuota
{
    NotTeamMode,
    Allowed,
    Exhausted,
}

// Бюджет итерации режима «Командная реализация»: считается на одну вводную человека и
// сбрасывается с каждой новой (см. docs/architecture/team-implement-mode.md, «Бюджет»).
// Счётчики «израсходовано» инкрементирует бэкенд в точке запуска (Э3–Э4), НЕ модель.
// Потолки — настраиваемые дефолты (TeamImplement:* в конфиге), выставляются при включении.
public class TeamImplementBudget
{
    // Израсходовано в текущей итерации
    public int TasksUsed { get; set; }
    public int WavesUsed { get; set; }
    public int RunsUsed { get; set; }     // запуски исполнителей
    public int RetriesUsed { get; set; }  // перевыдачи провалившихся под-задач
    // Пробуждения штаба докладом-блокером снизу: каждое — платный ход координатора,
    // инициированный АГЕНТОМ, поэтому у него свой потолок. Без него исполнитель мог бы
    // будить координатора в цикле, не тратя ни одной единицы прочих квот.
    public int WakeupsUsed { get; set; }

    // Потолки (дефолты из плана; override — TeamImplement:Max* в конфиге)
    public int MaxTasks { get; set; } = 12;
    public int MaxWaves { get; set; } = 4;
    public int MaxRuns { get; set; } = 20;
    public int MaxRetries { get; set; } = 3;
    public int MaxWakeups { get; set; } = 10;

    // Потолки после расширения (волна 1 team-blocker-honest): Max + max(0, plan - left).
    // Заполняются на бэке в момент формирования снимка для фронта (BroadcastTeamImplementAsync),
    // когда известен план; 0 — плана нет (плашка бюджета скрывается). Используются плашкой
    // «план сверх остатка» — она показывает ЧЕСТНЫЕ новые потолки, а не размер плана (раньше
    // текст говорил «поднимется до N», где N — это план, и при ненулевом расходе числа
    // расходились — находка ревью c156193b).
    public int MaxWavesAfter { get; set; }
    public int MaxTasksAfter { get; set; }

    // Сколько нужно ДОБАВИТЬ к потолку, чтобы покрыть план сверх остатка. Единая точка
    // для плашки бюджета (TeamStateService.FillAfterBudgetAsync) и автоматического
    // расширения потолков при подтверждении плана человеком (TeamDecisionService).
    // Обе точки считали ОДНО И ТО ЖЕ выражение Max + max(0, plan - left) (плашка — с
    // коммита 0ffaf081, лечения дефекта c156193b, где она до того брала за новый потолок
    // размер плана). Сведение в один метод — не починка расхождения, а защита от него:
    // копия формулы в двух файлах разъезжается тихо. Покрыто TeamImplementBudgetTests
    // (сама формула) и TeamWaveServiceTests.ПлашкаБюджета_* (плашка считает ею же).
    // Защита от отрицательного остатка — max(0, max - used); защита от плана меньше
    // остатка (нас уже устраивает текущий потолок) — внешний max(0, …). На легаси-сессии
    // счётчики могут быть неинициализированы, и без нижнего Max(0, …) ушла бы
    // отрицательная дельта и вместе с ней арифметика Max += delta.
    public static int PlanShortfall(int max, int used, int plan) =>
        Math.Max(0, plan - Math.Max(0, max - used));

    // Бюджет итерации исчерпан? Возвращает человекочитаемую причину для карточки остановки
    // и текста отказа гейта, либо null — можно работать дальше. Чтение потолков в модели
    // допустимо; инкремент счётчиков — только на бэкенде в точке запуска.
    public string? ExceededReason() =>
        TasksUsed >= MaxTasks ? $"израсходовано задач: {TasksUsed} из {MaxTasks}"
        : RunsUsed >= MaxRuns ? $"израсходовано запусков исполнителей: {RunsUsed} из {MaxRuns}"
        : WavesUsed >= MaxWaves ? $"израсходовано волн: {WavesUsed} из {MaxWaves}"
        : RetriesUsed >= MaxRetries ? $"израсходовано перевыдач: {RetriesUsed} из {MaxRetries}"
        : WakeupsUsed >= MaxWakeups ? $"израсходовано срочных вызовов координатора: {WakeupsUsed} из {MaxWakeups}"
        : null;

    // Помещается ли в остаток ЦЕЛАЯ волна из tasks под-задач (плюс сама волна). Волна либо
    // раздаётся целиком, либо не стартует вовсе: «остаток есть?» пропускал волну из 5 задач
    // при остатке в одну, и потолок 12 выбирался с перерасходом. Причина — для карточки.
    public string? ExceededReasonForWave(int tasks) =>
        TasksUsed + tasks > MaxTasks
            ? $"задач в итерации: {TasksUsed} из {MaxTasks}, а волне нужно ещё {tasks}"
        : RunsUsed + tasks > MaxRuns
            ? $"запусков исполнителей: {RunsUsed} из {MaxRuns}, а волне нужно ещё {tasks}"
        : WavesUsed + 1 > MaxWaves
            ? $"израсходовано волн: {WavesUsed} из {MaxWaves}"
        : ExceededReason();
}

// Состояние режима «Командная реализация»: чат работает как
// штаб фичи — план, задачи на персон-исполнителей, волны, проверка. Наличие объекта у
// сессии = режим активен; выключение обнуляет поле (как SessionWorkLoop).
// Здесь только состояние; планирование живёт в TeamPlanningService, волны и эскалации —
// в TeamWaveService.
public class SessionTeamImplement
{
    // Стадия непрерывного контура (см. TeamImplementStage)
    public TeamImplementStage Stage { get; set; } = TeamImplementStage.Planning;
    // Стадия, из которой практика ушла в «ждёт решения»: ответ человека до первой волны
    // возвращает её СЮДА (интервью/планирование), а не в Wave — иначе «волна-призрак»
    // (WaveNumber=0, плана нет, сторож не тикает; прод 2026-07-31). null — не в ожидании.
    public TeamImplementStage? StageBeforeDecision { get; set; }
    // Номер текущей волны (растёт с каждой стартованной; 0 — волн ещё не было)
    public int WaveNumber { get; set; }
    // Плановое число волн текущей итерации: проставляется при запуске плана (Э3) и
    // растёт при добавочной волне. 0 — план ещё не запускался. Бейдж «волна N из M»
    // берёт M отсюда, а НЕ из потолка бюджета (тот про расход, а не про план).
    public int PlannedWaves { get; set; }
    // Авто-волны: true — между волнами карточки согласования не появляются (дефолт включён).
    // Переключается на ходу отдельным эндпоинтом (PUT {id}/team-implement/auto).
    public bool AutoWaves { get; set; } = true;
    // Момент старта текущей волны (Э4): по нему сторож ловит зависшую волну. null — волн
    // ещё не было, волна закрыта либо практика уже ждёт решения человека.
    public DateTime? WaveStartedAt { get; set; }
    // Последняя активность волны: закрытие её задачи, перевыдача, старт. Сторож считает
    // таймаут ОТСЮДА, а не от старта волны — иначе длинная, но живая волна (задачи
    // закрываются одна за другой) эскалировалась бы просто за то, что идёт долго.
    // null — активности не было с момента старта, тогда сторож смотрит на WaveStartedAt.
    public DateTime? WaveActivityAt { get; set; }
    // Номер последней ЗАКРЫТОЙ волны (Э4): защита от повторного закрытия — колбэки
    // завершения задач приходят из разных потоков, а закрыть волну можно только раз.
    // Отдельно от WaveStartedAt: тот обнуляется ещё и эскалацией, и волна после ответа
    // человека всё равно обязана закрыться.
    public int ClosedWave { get; set; }
    // Человек нажал «Остановить» (Э4): текущие исполнители дорабатывают, новые волны не
    // стартуют. Снимается решением по карточке остановки («Продолжить») либо новой вводной.
    public bool Stopped { get; set; }
    // Координатор — собеседник чата (Session.PersonaId). null, пока не назначен (Э2).
    public string? CoordinatorPersonaId { get; set; }
    // Планировщик — LLM-персона для декомпозиции по компетенциям (Э2). null — координатор сам.
    public string? PlannerPersonaId { get; set; }
    // Состав исполнителей: пустой список = вся команда проекта; явный — сужает круг.
    public List<string> ExecutorPersonaIds { get; set; } = [];
    // Бюджет текущей итерации (сбрасывается по новой вводной). Не null, пока режим активен.
    public TeamImplementBudget Budget { get; set; } = new();
    // «Координатор не пишет код сам» (по умолчанию включено): у чата-штаба отключены
    // инструменты правки файлов — иначе координатор срежет углы и сделает работу вместо
    // команды. См. «Правило „любая работа — через задачу"» продуктового плана.
    public bool CoordinatorNoCode { get; set; } = true;
    // id карточки плана в ленте чата (Э2 — новый тип сообщения). null — план ещё не опубликован.
    public string? PlanCardId { get; set; }
    // Фича, к которой привязан штаб (B1, ADR-043 §3): id эпика-фичи в трекере. Штаб всегда
    // привязан к фиче — гейт фичи (П10) действует по этой привязке, а «Запустить» заводит
    // step-задачи фичи. null — легаси-штаб (создан до B1) либо подсистема задач выключена:
    // фичу получает на первой вводной (ResetTeamIterationOnUserInput). Аддитивное nullable-
    // поле: старые записи sessions.json читаются как null, формат бэкапа не меняется.
    public string? FeatureId { get; set; }

    // --- Э8: интервью, план-режим и версии плана ---

    // Режим прав человека, сохранённый на входе в интервью: на стадиях интервью и
    // планирования чат работает в `Plan`, а на «Запустить» (Confirming → Wave) возвращается
    // сюда. Живёт на состоянии режима, поэтому переживает рестарт сервера посреди
    // планирования. null — план-режим сейчас не навязан (или выбор уже возвращён).
    public ClaudeMode? SavedMode { get; set; }
    // Версия последнего ОПУБЛИКОВАННОГО плана итерации: карточка «План v2 · обновлён после
    // уточнений». 0 — планов ещё не публиковали (и у состояний, сохранённых до Э8).
    public int PlanVersion { get; set; }
    // Версия плана, по которой человек разрешил работу («Запустить»; у добавочной волны при
    // авто — сама вводная). Волна стартует ТОЛЬКО по ней: иначе после перепланирования
    // авто-волна доигрывала бы отменённый vN-1, обходя обязательное подтверждение (Э8).
    public int ApprovedPlanVersion { get; set; }
    // Раундов вопросов интервью задано по текущей вводной: протокол разрешает максимум 2,
    // дальше «не развилка → допущение». Сбрасывается новой вводной человека.
    public int InterviewRounds { get; set; }
    // Интервью вызвано тупиком в волне (маркер `<escalate:clarify>`), а не входом в итерацию:
    // следующий план — новая версия, и подтверждение карточкой обязательно ДАЖЕ при
    // включённых авто-волнах (авто покрывает волны по неизменному плану, но не смену плана).
    public bool Replanning { get; set; }
    // Первая вводная итерации уже разобрана SessionManager.ResetTeamIterationOnUserInput
    // (волна 3). Отдельно от Stage: с волны 3 дефолтная стадия свежего режима — тоже Interview
    // (спека Э8, «первая стадия — интервью»), поэтому одного Stage мало, чтобы отличить
    // «ни одного сообщения ещё не было» (нужен полный сброс бюджета и вход в план-режим) от
    // «уже второй раунд интервью» (ответ человека, сбрасывать нечего) — оба со Stage=Interview
    // и PlanCardId=null.
    public bool FirstIterationOpened { get; set; }
    // Порядковый номер вводной чата-штаба (растёт на каждой НОВОЙ вводной — ResetTeamIterationOnUserInput
    // и ветка Idle в StartTeamWorkAsync; перепланирование Э8 внутри той же вводной его не трогает,
    // там растёт PlanVersion). Только для файловых путей плана (TeamPlanFileRenderer): слаг папки
    // строится из имени чата, а PlanVersion у каждой новой вводной снова стартует с 1 — без этого
    // счётчика вторая вводная того же чата ссылалась бы на файл первой (прод 2026-08-03, находка Веры).
    // 0 — легаси-состояния до этой правки; рендерер трактует 0 как первую вводную.
    public int IterationNumber { get; set; }
    // Вводная (текст маркера работы), по которой СЕЙЧАС строится план. Живёт на состоянии,
    // чтобы при отказе планировщика человек мог повторить планирование кнопкой карточки,
    // не проходя интервью заново (прод 2026-08-04). Ставится в StartTeamWorkAsync перед
    // вызовом планировщика, обнуляется при успешном плане.
    public string? LastPlanRequest { get; set; }
    // Правка человека к текущему плану («Изменить план»): причина перепланирования.
    // Повтор планирования после сбоя обязан пересобирать план С НЕЙ ЖЕ — без неё повтор
    // вернул бы прежний план, и правка потерялась бы. Живёт и обнуляется вместе с
    // LastPlanRequest. null — план строится без правки (обычная вводная или clarify).
    public string? LastPlanFeedback { get; set; }
}

// Материал контекста чата (фича chat-context, правая половина сплита): {тип, id} материала,
// добавленного в контекст явной кнопкой. Type — значения SessionContextTypes (file/url/task);
// Id у file — путь от корня проекта, у url — адрес, у task — id задачи в ЭТОМ проекте
// (контекст живёт только в проектных чатах, отдельного projectId у записи нет).
// Title — подпись со стороны добавившего (null — фронт/тул резолвит сам).
public class SessionContextEntry
{
    public string Type { get; set; } = "";
    public string Id { get; set; } = "";
    public string? Title { get; set; }
}

// Значения SessionContextEntry.Type — единственная точка, магических строк "file"/"url"/"task"
// в коде быть не должно. Те же значения — на фронте (union в types/index.ts).
public static class SessionContextTypes
{
    // Файл проекта (включая проектные заметки notes/**.md): Id — путь от корня проекта
    public const string File = "file";
    // Ссылка ридера: Id — URL
    public const string Url = "url";
    // Задача текущего проекта: Id — id задачи
    public const string Task = "task";

    public static bool IsKnown(string? value) => value is File or Url or Task;
}

// Значения Session.WikiMark (ADR-035 §12а) — единственная точка, магических строк
// "important"/"skip" в коде быть не должно.
public static class WikiMarks
{
    // Разбирается всегда, минуя ступени 1 и 2 отбора (но не ступень 0 для чатов исполнения)
    public const string Important = "important";
    // Не разбирается никогда, в том числе бэклогом; ставится и при откате по источнику
    // (ADR-035 §12г мера 5: откатанный чат иначе следующая ночь вернёт тот же разбор)
    public const string Skip = "skip";
}

// Привязка чата картинки v2 к файлу проекта (ADR-018 §1). Пути — от корня проекта через «/».
// С v3 (ADR-019) поле только для чтения: новых чатов картинки нет, а старые sessions.json
// обязаны читаться. Удалять класс и поле Session.ImageChat нельзя.
public sealed class SessionImageChat
{
    // Файл, с которым чат связан сейчас. null — черновик «Нарисовать картинку»: файла ещё нет,
    // первое сохранение с этим чатом выставит путь. Записи без поля читаются черновиком
    public string? CurrentPath { get; set; }
    // Папка, куда сохранится новая картинка черновика ("" — корень проекта). Только у
    // черновика: первое сохранение её снимает. У чатов по файлу и старых записей — null
    public string? DraftFolder { get; set; }
    // Прежние пути, старые первыми (hero.png, hero.v2.png…): по ним поиск отдаёт «разговор
    // продолжился на новой версии»
    public List<string> Lineage { get; set; } = [];
    // Когда чат ушёл в архив миграцией на v3 (ADR-019, решение 2); null — ещё не мигрирован.
    // Аддитивное поле: BackupSchema.Version не растёт, восстановленный старый бэкап мигрирует
    // при старте тем же кодом. Чат, который человек вернул из архива, повторно не архивируется
    public DateTime? MigratedAt { get; set; }
}

public class Session
{
    public string Id { get; init; } = Guid.NewGuid().ToString();
    // null → чат вне проекта (project-less). set (не init) — задел под будущее «прикрепить проект»
    public string? ProjectId { get; set; }
    // Владелец project-less чата (JWT sub). Для проектных сессий null — владелец резолвится через проект
    public string? OwnerId { get; set; }
    // Автор приватного чата (приватность чатов, правило И.2, S2d-1): проектный чат виден
    // ТОЛЬКО автору — ни другим участникам, ни владельцу проекта (решение 28.10). null — чат
    // общий (виден по доступу к проекту). Отдельное поле, а не OwnerId: владельца проектного
    // чата резолвит проект, а приватность — ограничение видимости, не владения. Ставится
    // тумблером видимости (S2d-7a, PUT /api/chats/{id}/visibility); читает её SessionAccess.CanSee. Аддитивное nullable-поле:
    // старые записи sessions.json читаются с null, BackupSchema.Version не двигается
    // (добавление поля с дефолтом формат не ломает — тот же приём, что у CommittedFilePaths).
    public string? PrivateToUserId { get; set; }
    // Автор чата — кто его создал (в общем проекте: владелец или участник). На видимость
    // не влияет (S2d-1): приватность держит PrivateToUserId; поле нужно для атрибуции и
    // следующих шагов. null — автор не зафиксирован (записи до появления поля).
    // Аддитивное nullable-поле, тот же приём.
    public string? CreatedByUserId { get; set; }
    // Отметка «чат занят» (S2d-7a): в чат уже пытались записать сообщение или карточку, поэтому
    // приватным его не сделать (chat_has_messages), а после приватного периода — тем более. Ставится
    // под замком видимости SessionManager и ПЕРЕЖИВАЕТ рестарт: очередь отложенных сообщений и записи
    // ленты тоже на диске. Аддитивное nullable-поле (null — не занят), BackupSchema.Version не двигается.
    public bool? MessageClaimed { get; set; }
    // Учёт вложений чата (S2d-6b-4): пути относительно рабочей папки, загруженные через Upload этого
    // чата, в той раскладке, где они лежат сейчас. Нужен переносу при смене видимости: до перевода в
    // приватный общие вложения переезжают в private/{автор}/…, при снятии приватности — обратно.
    // Пишется ТОЛЬКО под VisibilityLock SessionManager. Аддитивное nullable-поле, BackupSchema.Version не двигается.
    public List<string>? Attachments { get; set; }
    // Закреплён в списке чатов («Закреплённые»)
    public bool IsPinned { get; set; }
    public string? ClaudeSessionId { get; set; }
    public ClaudeMode Mode { get; set; } = ClaudeMode.AcceptEdits;
    // Псевдоним или полный id модели для флага --model. null → дефолтная модель CLI
    public string? Model { get; set; }
    // Уровень reasoning effort для флага --effort (low/medium/high/xhigh/max). null → дефолт CLI
    public string? Effort { get; set; }
    public SessionStatus Status { get; set; } = SessionStatus.Starting;
    public string? LastMessage { get; set; }
    public int MessageCount { get; set; }
    public string? Name { get; set; }
    // Имя задано явно (вручную/MCP/действие «Обновить название») — авто-заголовок по первому
    // сообщению его НЕ перезаписывает. Очистка имени снимает лок.
    public bool NameLocked { get; set; }
    // Тема чата — ИМЯ компонента lucide-react в PascalCase (Cat, Bug, User, MousePointerClick).
    // Фронт рисует иконку по нему: icons[Topic]. null — темы нет (значок не рисуется).
    public string? Topic { get; set; }
    // Имя агента (.claude/agents/<name>.md), чей промпт инжектируется в системный контекст
    public string? AgentName { get; set; }
    // Персона, от лица которой ведётся чат: задаёт характер,
    // модель и зону контекста (см. Persona). null — обычная сессия.
    // В групповом чате — АКТИВНЫЙ спикер (∈ Participants).
    public string? PersonaId { get; set; }
    // Участники группового чата (2-8 id персон; первый — ведущая). null — обычный чат.
    public List<string>? Participants { get; set; }
    // Собеседника меняли по ходу разговора: в персона-промпт добавляется оговорка,
    // что прошлые ответы в транскрипте могли быть от другого собеседника.
    public bool PersonaSwitched { get; set; }
    // Заметка-итог сессии (кнопка «Итог сессии»): повторная генерация обновляет её, а не плодит дубли
    public string? SummaryNoteId { get; set; }
    // Пути файлов, чьи правки этим чатом уже зафиксированы в git (нормализованные:
    // прямые слэши, lowercase — как SessionChangedPaths.Normalize). Актуальная атрибуция
    // «какие файлы менял чат» = пути из истории МИНУС это множество (вычитание —
    // ProjectFileSessionsIndex). Пополняется детектом сдвига HEAD (CommitAttributionService),
    // новая правка файла чатом путь отсюда убирает (UnmarkFileCommitted). Дефолт — пустой
    // список: старые записи sessions.json читаются штатно, BackupSchema.Version не двигается
    // (аддитивное поле с дефолтом формат не ломает).
    public List<string> CommittedFilePaths { get; set; } = [];
    // Контекст чата (фича chat-context): материалы, закреплённые за чатом явной кнопкой
    // «в контекст чата». Замена состава — только целиком через SessionManager.SetContext
    // (идемпотентный PUT). Дефолт — пустой список: старые записи sessions.json читаются
    // штатно, BackupSchema.Version не двигается (аддитивное поле с дефолтом формат не
    // ломает — тот же приём, что у CommittedFilePaths). Инвариант: правка контекста —
    // настройка, UpdatedAt не двигается (см. SetContext).
    public List<SessionContextEntry> Context { get; set; } = [];
    // Провайдер/подписка, обслуживающая сессию:
    // "claude" — основная подписка (дефолт, ~/.claude с OAuth);
    // для сторонних провайдеров — ключ из LlmProviders (deepseek, glm);
    // для дополнительных подписок Claude — ключ из ClaudeSubscriptions (sub-*).
    // Единственный источник истины, НЕ выводится из Model на лету.
    public string Provider { get; set; } = "claude";
    // Временный чат: авто-удаление через N минут после последней активности (UpdatedAt). null — обычный
    public int? ExpiresAfterMinutes { get; set; }
    // Opt-out «Истории решений» (ADR-004 §6): true — паспорта изменений из этого чата не снимаются.
    // Уважается только на захвате; уже снятые паспорта не удаляются (решение ADR «ничего не удаляем»).
    public bool ExcludeFromDossiers { get; set; }
    // Пометка человека для отбора чатов в вики (ADR-035 §12а): WikiMarks.Important —
    // разбирается всегда, WikiMarks.Skip — не разбирается никогда. Ставится кнопкой в меню
    // чата (Ф2) и откатом по источнику (§12г мера 5). null — пометки нет.
    // Аддитивное nullable-поле: старые записи sessions.json читаются с null,
    // BackupSchema.Version не двигается. Смена пометки — настройка чата, не активность:
    // UpdatedAt не двигает (см. SessionManager.SetWikiMark).
    public string? WikiMark { get; set; }
    // Момент, когда срок задали. Отсчёт идёт от него, если он ПОЗЖЕ последней активности:
    // иначе «1 час» на чате, неактивном пятый день, снёс бы его на ближайшем тике уборки.
    // Отдельное поле, а не сдвиг UpdatedAt: тот двигает чат в списке и метит его
    // непрочитанным, а смена настройки хранения — не активность. null — срока нет либо
    // состояние от версии до этого поля (тогда считаем от UpdatedAt, как раньше).
    public DateTime? ExpiryAnchor { get; set; }
    // Срок, снятый паузой фичи (W4-HOLD-N, хвост R-HOLD-J п.3): значение ExpiresAfterMinutes
    // на момент заморозки. Возвращается после снятия паузы — срок самого чата, а не задачи.
    // Аддитивное поле с дефолтом формат не ломает (тот же приём, что у Context).
    public int? HoldFrozenExpiresAfterMinutes { get; set; }
    // Момент последнего прочтения чата владельцем — синк непрочитанности между устройствами
    // (фронт держит и локальную отметку, непрочитанность = UpdatedAt > max из двух).
    // null — чат ни разу не отмечали прочитанным через API. Скаляр, а не per-user словарь:
    // у сессии ровно один читатель-владелец (GetOwned); при шаринге проектов поле придётся
    // мигрировать. Инвариант: отметка прочтения НЕ двигает UpdatedAt.
    public DateTime? LastReadAt { get; set; }
    // Момент последнего сообщения, которое владелец написал в чат сам (не автоматика,
    // не исполнитель задачи, не директива). По нему список проектов ставит наверх тот,
    // где человек писал последним. null — с появления поля человек сюда не писал.
    // Как и LastReadAt, UpdatedAt не двигает: это отдельная отметка, а не активность.
    public DateTime? LastUserMessageAt { get; set; }
    // Последний ЯВНЫЙ актор подачи хода в чате (senderUserId человека-инициатора). Системная подача без
    // инициатора (доклады, догон после рестарта) наследует его; живёт на сессии, чтобы пережить рестарт.
    // null — явного актора в чате не было (системные ходы идут как UnknownActor). Аддитивное поле.
    public string? LastTurnActorId { get; set; }
    // Чат заглушён: браузерные уведомления («нужно решение» / «ход завершён») по нему не
    // показываются. Настройка ЧАТА; общее разрешение браузера — глобальный тумблер в разделе «Уведомления»
    public bool NotificationsMuted { get; set; }
    // Инструменты, которым в ЭТОМ чате разрешено работать без карточки разрешения —
    // след нажатий «Разрешать всегда» (SessionManager.RespondPermission). Живёт на сессии,
    // а не в памяти адаптера: адаптер пересоздаётся рестартом сервера, ленивым восстановлением
    // чата и сменой собеседника, и после каждого такого пересоздания человек жал «всегда»
    // заново. Не правило проекта: «всегда» нажато в конкретном разговоре, а правило расширило
    // бы права на все чаты проекта (и у чатов вне проекта правил нет вовсе).
    // Скоуп — инструмент ЦЕЛИКОМ: «Bash» = любые команды в этом чате, без разбора аргументов.
    // Сравнение имён — OrdinalIgnoreCase. Дефолт-пустой список: старые записи sessions.json
    // читаются штатно, BackupSchema.Version не двигается (аддитивное поле формат не ломает).
    public List<string> AutoAllowTools { get; set; } = [];
    // Голосовой режим чата: ответ озвучивается фронтом через POST /api/tts (Yandex SpeechKit).
    // Тумблер — кнопка в композере.
    public bool VoiceMode { get; set; }
    // Стиль озвучки (VoiceStyles): talk — ответ приходит коротким целиком (разговор на ходу),
    // digest — ответ обычный и полный, а вслух читается выжимка из маркера <voice> в его конце.
    // Пусто/мусор = talk (VoiceStyles.Normalize). Выбор стиля принадлежит УСТРОЙСТВУ (localStorage
    // браузера), здесь хранится последнее выставленное значение — серверу оно нужно, чтобы
    // выбрать секцию промпта хода.
    public string? VoiceStyle { get; set; }
    // Голосовой режим со стилем digest. Вычисляется, в JSON не уходит: Session сериализуется
    // в data/sessions.json (он же едет в бэкапы) и в ответы API.
    [System.Text.Json.Serialization.JsonIgnore]
    public bool IsVoiceDigest => VoiceMode && VoiceStyle == VoiceStyles.Digest;
    // Чат картинки (ADR-018 §1, флаг image-editor): null — обычный чат. Тип фиксируется при
    // СОЗДАНИИ: от него зависит MCP-сервер image-editor, а значит сигнатура запуска CLI. Меняется только путь внутри (редактор ушёл на новую
    // версию файла), и такая смена — настройка, UpdatedAt она не двигает.
    // Аддитивное nullable-поле: старые записи sessions.json читаются с null,
    // BackupSchema.Version не двигается.
    public SessionImageChat? ImageChat { get; set; }
    // Детское пространство чата (ADR-041): "lessons" (В1), позже "studio"; null — обычный чат.
    // Фиксируется при СОЗДАНИИ: детский чат создаёт только POST /api/child/spaces/{space}/chat
    // с закреплёнными тьютором, провайдером и моделью; поля сверяются при запуске хода (И1-бис).
    // Строковая ключ-метка, не enum: Студия волны 2 — запись в профиле без миграции формата.
    // Аддитивное nullable-поле: старые записи sessions.json читаются с null,
    // BackupSchema.Version не двигается.
    public string? ChildSpace { get; set; }
    // Предмет чата «Уроков» (срез §1): slug из ChildProfile.Subjects этого ребёнка;
    // null — чат правил, обычный чат и старые записи. Закрепляется при СОЗДАНИИ вместе
    // с ChildSpace; при запуске хода сверяется с проектом и живой записью предмета
    // (LaunchMismatch). С Б9a (решение Андрея 19.11) урок — чат проекта-предмета:
    // ProjectId — проект-предмет этого ребёнка, предмет — Project.ChildSubjectId, персона —
    // руководитель проекта; детский чат вне проекта — «старый урок», новых ходов нет.
    // Строковая ключ-метка, не enum: предметы пишет профиль без миграции формата.
    // Аддитивное nullable-поле: старые записи sessions.json читаются с null,
    // BackupSchema.Version не двигается.
    public string? ChildSubject { get; set; }
    // Цикл «до готово» (флаг work-loop): не null — ход автопродолжается до маркера завершения
    public SessionWorkLoop? WorkLoop { get; set; }
    // Сообщения, ждущие устройство локального проекта (ADR-016, вариант А плана §5): фоновые
    // и отложенные доставки, пришедшие, когда устройство офлайн. Живут на сессии, а не в
    // памятной очереди Pending — рестарт их не стирает. Уходят в работу при выходе устройства
    // в онлайн; старше 24 ч — снимаются с уведомлением. null/пусто — ждущих нет.
    public List<DeviceWaitMessage>? DeviceWaitQueue { get; set; }
    // Режим «Командная реализация»: не null — чат работает как
    // штаб фичи (план, задачи на исполнителей, волны, проверка).
    public SessionTeamImplement? TeamImplement { get; set; }
    // Сессия-исполнитель задачи (создана TaskExecutionService): tasks-MCP форсируется включённым
    // независимо от Persona.Tools — исполнитель обязан управлять задачей через mcp__tasks__*.
    // Иначе персона с ограничением tools (без «tasks») теряет tasks-сервер и не может ни прочитать,
    // ни завершить задачу (fallback на встроенный Task-тул → «система задач недоступна»).
    public bool TaskExecution { get; set; }
    // Задача-владелец чата-исполнителя (TaskExecutionService): для отображения контекста
    // («в рамках какой задачи») на плашке чата, в шапке и в артефактах сессии.
    public string? TaskId { get; set; }
    // Сужение прав слепком этапа (И5): фиксируется при создании сессии-исполнителя
    // (TaskExecutionService), дальше неизменно — свойство СЕССИИ, а не хода, поэтому состав
    // MCP не мерцает (McpToolsetStabilityTests). Только сужение поверх прав персоны.
    // StageDisallowedTools — доп. запреты инструментов; StageMcpAllow — подмножество ключей
    // MCP-серверов (null — без сужения; tasks исполнителю не снимается никогда).
    public List<string>? StageDisallowedTools { get; set; }
    public List<string>? StageMcpAllow { get; set; }
    // Онбординг-сессия: "user" | "project" (см. OnboardingKinds),
    // null — обычный чат. Задаёт врезку онбординг-промпта в BuildPersonaLayer и гейт
    // MCP-вызова make-default (назначить дефолт из чата может только онбординг-сессия).
    public string? OnboardingKind { get; set; }
    // Персона, созданная в ходе этой онбординг-сессии через personas_create (null — не создана
    // или выбрана существующая). Финализация досевает профиль дефолта (Coordinator+Full+manage)
    // ТОЛЬКО ей, а не выбранной существующей: молчаливая дозапись прав готовой персоне —
    // тихая эскалация (как и ручная смена дефолта из настроек). Персистится в sessions.json.
    public string? OnboardingCreatedPersonaId { get; set; }
    // --- Архив чатов (план v4): архив ПРЯЧЕТ чат, а не удаляет — история, метаданные и
    // ClaudeSessionId целы, возврат одной кнопкой. Все поля nullable с дефолтом: старые
    // записи sessions.json читаются штатно, BackupSchema.Version не двигается (добавление
    // поля с дефолтом формат не ломает). Момент архивации; null — чата в архиве нет.
    public DateTime? ArchivedAt { get; set; }
    // Кто архивировал: "user" (пункт «Убрать в архив») | "rule" (автоправило за флагом
    // chat-auto-archive).
    public string? ArchivedBy { get; set; }
    // Идентификатор прохода автоправила: откат из уведомления возвращает ровно одну пачку
    // этого прохода, а не всю историю правила. null у ручной архивации.
    public string? ArchiveBatchId { get; set; }
    // Кэш сводки карточки архива (место chat-digest): строится по кнопке «Собрать сводку»,
    // инвалидируется активностью (при UpdatedAt > ArchiveSummaryAt сводка не актуальна).
    public string? ArchiveSummary { get; set; }
    public DateTime? ArchiveSummaryAt { get; set; }
    // Онбординг этой сессии уже финализирован (make-default прошёл): повторный вызов из живой
    // сессии — no-op, второе событие onboarding_completed в ленту не уходит (знакомство v2, п.5).
    // Персистится в sessions.json.
    public bool OnboardingFinalized { get; set; }
    // Origin автоматизации: null — обычный чат; иначе — id правила PersonaAutomationRule,
    // чат которого создан движком проактивности. Для фильтрации авто-чатов и трассировки.
    public string? AutomationRuleId { get; set; }
    // Единственный машинно-читаемый признак «этот чат — ветка» (фича chat-branch): id
    // оригинального чата, от истории которого (до выбранного шага) скопирована эта ветка.
    // null — обычный чат. Нужен, чтобы backfill расхода мог пропускать унаследованные
    // result-записи (и не пересчитывать чужой расход дважды) и чтобы при разборе
    // инцидента было понятно происхождение файла транскрипта. Для UI не используется —
    // плашка «Ветка от …» живёт в истории (StoredBranchedFromMessage).
    // Аддитивное nullable-поле с дефолтом: старые записи sessions.json читаются штатно,
    // BackupSchema.Version не двигается (тот же приём, что у CommittedFilePaths/Context).
    public string? BranchedFromSessionId { get; set; }
    // Последний накопленный снимок cost-state CLI (по моделям + total_cost_usd) для расчёта
    // дельты хода: расход хода = текущий снимок − этот (по каждой модели отдельно; при
    // уменьшении — сам текущий снимок). Персистентно: процесс CLI перезапускается между ходами,
    // а --resume восстанавливает накопленный итог, поэтому без него первый ход после рестарта
    // засчитал бы всю историю сессии. null — снимка ещё нет (первый ход / история до поля).
    // Форк чата (chat-branch) наследует снимок родителя (SessionManager.BranchAsync), иначе
    // первый ход ветки засчитал бы всю историю родителя. Аддитивное nullable-поле: старые
    // записи sessions.json читаются штатно, BackupSchema.Version не двигается.
    public SessionCostState? LastCostState { get; set; }
    // Отдельное git worktree чата: рабочая папка сессии вместо project.RootPath.
    // Путь всегда ХОСТОВЫЙ (как Project.RootPath); в песочницу транслируется при запуске.
    // null — чат живёт в основном дереве проекта. Только для проектных сессий.
    public string? WorktreePath { get; set; }
    // Имя ветки worktree (для метки в git-баре); заполняется вместе с WorktreePath
    public string? WorktreeBranch { get; set; }
    // Владеем ли отдельным деревом: true — чат сам создал его тумблером (SessionManager.SetWorktreeAsync),
    // false — дерево привязано (AttachWorktreeAsync) либо запись старая (поля в sessions.json нет → false).
    // При удалении чата/проекта дерево сносим git worktree remove только если true и ни один другой
    // живой чат на тот же нормализованный путь не ссылается; иначе снимаем только codegraph/filewatcher
    // (ReleaseWorktreeGraph) — дерево делят другие чаты. Аддитивное поле с дефолтом: старые записи
    // sessions.json читаются штатно, BackupSchema.Version не двигается (тот же приём, что у CommittedFilePaths).
    public bool WorktreeOwned { get; set; }
    // Счётчик попыток auto-resume после прерывания: растёт при каждом запуске
    // resume-цикла, сбрасывается на успешный result хода. Сторож crash-loop:
    // значение ≥ 1 — ход уже возобновлялся, повторный захват получает отказ
    // already_attempted (не «порог» — первый повтор уже не проходит). Аддитивное
    // int-поле с дефолтом 0: старые записи читаются штатно.
    public int RestartResumeAttempts { get; set; }
    // Ход оборвался ТРАНСПОРТНЫМ таймаутом CLI («Request timed out», «No data arrived…»):
    // момент обрыва. Так выглядит ход, чей запрос к модели повис на зависшем сервере (шлюз
    // /gw живёт в нашем же процессе, инцидент 06.12.2026): статус Error, а не Working, и
    // без этого признака авто-возобновление после рестарта такой чат не видит. Снимается
    // успешным result. Аддитивное поле с дефолтом null: старые записи читаются штатно.
    public DateTime? TransportTimeoutAt { get; set; }
    public DateTime CreatedAt { get; init; } = DateTime.UtcNow;
    public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;
    // Теги сессии (из реестра проекта) — per-owner изоляция
    public List<string> Tags { get; set; } = [];

    // --- Тема чата проекта. Не путать с Topic — это значок чата.
    // Однозначная ссылка на Project.SubjectRegistry; менять поля — ТОЛЬКО через
    // SessionManager.ApplySubjects (CAS против ручного переноса, сверка с реестром, UpdatedAt
    // не двигается). Id, которого нет в реестре (тему удалили), везде читается как «без темы».
    // Все поля nullable: старые записи sessions.json читаются штатно, BackupSchema.Version
    // не двигается.
    public string? SubjectId { get; set; }
    // Кто назначил: SubjectSources.Ai (модель) | SubjectSources.Human (закреплено человеком,
    // в том числе «убрал из темы» при SubjectId == null) | null (никто).
    public string? SubjectSource { get; set; }
    public DateTime? SubjectAssignedAt { get; set; }
    // Когда модель последний раз видела чат: повторно он кандидат, только если после этого
    // была активность (UpdatedAt > SubjectTriedAt) — иначе вечный повтор того же вызова.
    public DateTime? SubjectTriedAt { get; set; }

    // Тип происхождения чата — производный от TaskId/AutomationRuleId, единая точка истины.
    public ChatOrigin Origin => TaskId != null ? ChatOrigin.Task
        : AutomationRuleId != null ? ChatOrigin.Automation
        : ChatOrigin.Manual;

    // Ручная группировка (drag-and-drop в списке чатов): родитель, назначенный пользователем.
    // Побеждает авто-связь по задаче. Пара с ParentDetached описывает три состояния, поэтому
    // менять их обоих можно ТОЛЬКО через SessionManager.SetParent — он держит инвариант
    // (взаимоисключающие поля, проверка цикла и скоупа).
    public string? ParentOverrideId { get; set; }
    // Чат явно вынесен в корень пользователем: гасит авто-связь по задаче. Отдельный флаг,
    // а не пустая строка в ParentOverrideId — «не задано» и «задано как корень» это разные
    // состояния, и sentinel-строка их бы склеила.
    public bool ParentDetached { get; set; }

    // Эффективный родительский чат (ParentSessionId) и признак «Готово» (TaskDone) —
    // ВЫЧИСЛЯЕМЫЕ, и живут НЕ здесь, а в SessionTaskLinks (Core/Services) поверх шва ITaskLookup:
    // ручная группировка, иначе TaskId → Task.SourceSessionId / Task.Status==Done. Раньше
    // эти вычисления читали статические Func-резолверы, ставившиеся конструктором TaskManager,
    // т.е. спин-модель зависела от вертикали. На wire оба поля дописывает КОНВЕРТЕР типа
    // Session на границе сериализации (Main, Services/SessionJsonConverter.cs) — одна точка на
    // все эндпоинты; проекции в контроллерах (HomeSessionDto) зовут SessionTaskLinks сами.
    // Сторож «в модели нет изменяемой статики» — SessionModelStaticsTests.

    // Чат в архиве: его архивировали (ArchivedAt) и активности после этого не было
    // (UpdatedAt не двигался). Вычисляется, не хранится — как Origin/TaskDone. Признак
    // ПРОИЗВОДНЫЙ, поэтому мутатора «снять архив» нет: сообщения в ленту дописываются
    // не только ходом человека (фоновые агенты, task_notification, доклад задачи), и одна
    // точка «старт хода» ловила бы меньшинство — а здесь любая активность (UpdatedAt >
    // ArchivedAt) возвращает чат сама. Исключения «не-активности» (значки тем, переименование,
    // правка name/model/effort/tags) UpdatedAt у архивного чата не двигают — см. SessionManager.
    public bool IsArchived => ArchivedAt is DateTime archived && UpdatedAt <= archived;
}

/// <summary>
/// Сообщение, ждущее устройство локального проекта (<see cref="Session.DeviceWaitQueue"/>).
/// Route — каким путём его доставить после выхода устройства в онлайн: <c>auto</c> — серверный
/// ход (исполнитель, доклад, цикл), <c>agent</c> — сообщение агента или будильника (chats_send),
/// <c>user</c> — пользовательское из серверной очереди.
/// </summary>
public sealed record DeviceWaitMessage(
    string Id,
    string Text,
    string Route,
    DateTime QueuedAt,
    string? SenderPersonaId = null,
    string? SenderOrigin = null,
    int AgentDepth = 0,
    bool SystemDirective = false,
    bool SuppressTasksExecute = false,
    string? SenderChatName = null,
    string? StaffNote = null,
    IReadOnlyList<string>? AttachedPaths = null,
    string? Mode = null,
    string? SenderUserId = null)
{
    public const string RouteAuto = "auto";
    public const string RouteAgent = "agent";
    public const string RouteUser = "user";
}
