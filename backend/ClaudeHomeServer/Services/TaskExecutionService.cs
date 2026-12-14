using System.Text;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Access;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Notes;
using ClaudeHomeServer.Services.Spend;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Sessions;

namespace ClaudeHomeServer.Services;

// FeatureHoldReleaseOutcome / FeatureHoldRelease / IFeatureHoldReleaser переехали в Core
// (Core/Services/FeatureHoldRelease.cs, дефект 6c71a827): их держит и вертикаль Tasks.

/// <summary>
/// Алиасы тиров моделей владельца (opus/sonnet/haiku) для таблицы уровней в постановке.
/// Пустой алиас = за слотом стоит модель, чей тир алиасом не выражается (сторонний
/// провайдер, незнакомый ID) — строку уровня в промпт не выводим, чтобы не врать.
/// </summary>
internal sealed record ModelTierAliases(string? Strong, string? Medium, string? Weak)
{
    public static readonly ModelTierAliases None = new(null, null, null);

    public bool Any => Strong is not null || Medium is not null || Weak is not null;
}

/// <summary>
/// Разбивка размера системного промпта исполнителя по секциям (символы и токены-экв).
/// Используется для аналитики расхода токенов на постановку задач.
/// </summary>
internal sealed record TaskPromptMetrics(int TotalChars, int TotalTokensEst,
    int TaskSectionChars, int ExpectedResultChars, int ToolsChars,
    int MandatoryChars, int RestrictionsChars, int DelegationChars,
    int OmOChars, int ContextChars, int NotesContextChars);

/// <summary>Кто запустил исполнителя: сессия и персона; пустые значения сбрасывают прежнего запустившего.</summary>
public sealed record ExecutorLauncher(string? SessionId, string? PersonaId);

// Claude-исполнитель задач: запускает отдельную чат-сессию по задаче (кнопкой или
// автозапуском по сроку), следит за её ходом через SessionManager.OnSessionMessage
// и уведомляет пользователя (тост + push) о завершении и запросах разрешений.
public class TaskExecutionService : Execution.IDeviceOnlineHandler, IFeatureHoldReleaser, IKeyChatCardSender
{
    private readonly TaskManager _tasks;
    private readonly SessionManager _sessions;
    private readonly PersonaManager _personas;
    private readonly ISessionBroadcaster _broadcaster;
    private readonly PushService _push;
    private readonly NotificationService _notif;
    private readonly INoteSemanticIndex? _kb;
    private readonly ILogger<TaskExecutionService> _log;
    // Слоты тиров владельца + реестр провайдеров: только ради алиасов в таблице уровней
    // постановки (какой model= передавать в Task). null — постановка без этой таблицы.
    private readonly Llm.UserModelTierResolver? _tiers;
    private readonly Llm.LlmProviderRegistry? _providers;
    // Справочник профилей категорий: даёт абсолютный путь для ссылки в постановке
    // и гарантирует, что файл на диске есть. null — ссылки в промпте не будет.
    private readonly PersonaAgentFileSync? _agentFiles;
    // Среда исполнения владельца: путь справочника в постановке должен быть адресуем
    // ИЗ неё, а не с хоста. null — считаем среду локальной (перевод тождественный).
    private readonly Execution.ILauncherFactory? _launchers;
    // Проект задачи — для среды исполнения проекта (ADR-016: локальный проект — на устройстве)
    private readonly IProjectManager? _projects;
    // Готовность устройства локального проекта (ADR-016, вариант А плана §5): офлайн —
    // задача встаёт в «ждёт устройство» ДО создания чата. null — проверки нет (тесты без неё).
    private readonly Execution.IProjectDeviceGate? _deviceGate;
    // Стор настроек специальностей: матрицы моделей по уровням и DefaultTier специальности
    // (ADR-007 §2). null — настройка не подключена, матрицы специальности не участвуют.
    private readonly SpecialtySettingsStore? _specialtySettings;
    // Резолвер модели исполнителя (ADR-007 §5.3): единая точка разворота уровня по матрицам
    // «персона → специальность → слоты». null — фолбэк на статический ResolveExecutorModel
    // (маркеры tier:*; для тестов без поднятого резолвера).
    private readonly Llm.ModelAssignmentResolver? _assignments;
    // Волна 6 (живая приёмка волны 5): гард «не более одной живой сессии на задачу» ниже
    // читает task.LinkedSessionId ДО того, как CreateAsync/MarkClaudeStarted успеют его
    // выставить — секунды на подъём CLI-процесса. Второй конкурентный вызов ExecuteAsync той
    // же задачи (координатор ретраит tasks_run_executor, решив, что первый вызов завис/упал)
    // проскакивал в это окно мимо гарда и поднимал ВТОРОГО исполнителя на ту же задачу —
    // отсюда и «падает без причины» у первого вызова, и задвоенный доклад о завершении у
    // TaskExecutionService.ReportToDelegatorAsync (оба исполнителя её закрывают). In-memory
    // claim на входе метода закрывает окно: конкурентный вызов получает мгновенный явный отказ
    // вместо гонки, а не решает загадочную «первую» ошибку молча.
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, byte> _launching = new();
    // Текст ошибки последнего хода по сессии-исполнителю: ErrorMessage приходит ПЕРЕД result,
    // а распознавание терминального отказа (ExecutorStopClassifier) читает и статус, и текст.
    // Ключей столько же, сколько живых чатов-исполнителей: запись кладётся только для сессии
    // с отслеживаемой задачей и снимается её result'ом либо удалением чата.
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, string> _turnErrors = new();
    // Потолок накопленного текста ошибки: маркеры отказа стоят в первых строках, а держать
    // в памяти простыню от многошагового хода незачем
    private const int TurnErrorTextLimit = 4000;
    // Учёт размера постановки по секциям (шаг 4 плана оптимизации токенов). null — стор
    // не подключён (тесты без DI): замер тогда идёт только в лог, запуск задачи не страдает.
    // Шов — ITaskPromptMetricsStore (Core): Main не тянет конкретную сборку Spend.
    private readonly ITaskPromptMetricsStore? _promptMetrics;
    // Паспорта прогонов сабагентов: отсюда исполнитель узнаёт, что сабагент его хода замолчал
    // на середине. null — стор не подключён (тесты без DI): ходы разбираются как раньше.
    private readonly Llm.Claude.SubagentRunLog? _subagentRuns;
    // Сколько ходов подряд оборвалось сабагентом по этой сессии-исполнителю. Продукт добивает
    // агента не более двух раз (SessionManager.MaxSubagentNudges) — дальше молчать нельзя:
    // работа реально встала, и это уже случай «зовите человека».
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, int> _truncations = new();
    // Утечка вызова инструмента в текст (локальная модель) в ЗАВЕРШАЮЩЕМСЯ ходу: true, если
    // ход нёс WholeCall-утечку (вызов целиком ушёл текстом). Tail-утечка ход не валит — сюда
    // не попадает. Ключ живёт до result хода (TakeLeakState снимает его) либо до удаления чата.
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, bool> _leakThisTurn = new();
    // Имя инструмента из последней WholeCall-утечки хода (ToolCallLeakMessage.Tool): по нему
    // ветка result решает, повторять ли вызов (слип формата) или объяснять, что инструмента нет.
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, string> _leakTool = new();
    // Сколько ходов подряд было WholeCall-утечкой по этой сессии-исполнителю. Ход без такой
    // утечки обрывает серию; потолок попыток — SessionManager.MaxSubagentNudges (как у обрывов
    // сабагентов): до него — восстановимый повтор, после — работа встала (терминальная причина).
    // Счётчик живёт в памяти процесса: при рестарте сервера сбрасывается и потолок
    // MaxSubagentNudges применяется заново — осознанно (дешевле, чем персистить; серия
    // WholeCall-утечек на ровном месте редка).
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, int> _leakAttempts = new();
    // Шов продолжения старта фичи (B3): null — продолжение не будется (тесты без шва).
    private readonly Composition.FeatureStartContinuationService? _featureContinuation;
    // Шов чтения брифа интервью (S-IV, I6; доработка после ревью 5a46e812, M2): вводная
    // старта — фолбэк брифа в постановке cut/design/plan. Реализация в Tasks
    // (FeatureBriefReader поверх FeatureInterviewBrief.Read); root-конструктор больше
    // не держит FeatureStartStore. null — шва нет (тесты без него): блок не едет.
    private readonly IFeatureBriefReader? _briefs;
    // Сколько чат-исполнитель должен молчать, чтобы страховка сочла задачу брошенной
    // (Tasks:ExecutorStaleMinutes, дефолт 15). Тем же порогом меряется и второй шаг —
    // молчание ПОСЛЕ напоминания.
    private readonly TimeSpan _staleAfter;
    // Подсказка оркестратору после доклада (фича 446f75cc, пилот A/B): тумблер
    // Tasks:ReportHints:Enabled. Значение конфига читается в единственной точке
    // OrchestratorReportHint.IsDeliveryEnabled при построении; дефолт false до итога пилота.
    // internal set — шов тестов (c3: флаг OFF — 0 блоков доставки, ON — 1 на прямую сдачу).
    internal bool ReportHintsEnabled { get; set; }
    // Изолированное дерево ревью: слот на коммите волны вместо живого дерева исполнителя.
    // null — пул не подключён (тесты без него): ревьюер стартует в дереве волны, как раньше.
    private readonly ReviewTreePool? _reviewTrees;
    // Потолок списка грязных путей дерева волны в постановке ревьюера
    private const int ReviewDirtyPathsLimit = 30;
    // Тестовый шов (образец — ConfirmWorkflowInterleaveHook): окно гонки «доклад во время
    // снятия паузы» — между проверкой паузы и записью пометки отложенной реакции в
    // ReportToDelegatorAsync. В проде null.
    internal Func<Task>? ReportPauseInterleaveHook { get; set; }
    // Тестовый шов: окно гонки R-Ф2 «Take между записью пометки и перепроверкой» — после
    // MarkReportReactionPending и перед перепроверкой паузы в ReportToDelegatorAsync.
    // В проде null.
    internal Func<Task>? ReportPausePostMarkHook { get; set; }
    // Тестовый шов (S1): отказ записи карточки доклада — исключение имитирует сбой записи в
    // историю (окно W1). Аргумент — id чата, куда пишется карточка. В проде null.
    internal Func<string, Task>? ReportCardWriteHook { get; set; }
    // Тестовый шов (S1): барьер между записанной карточкой доклада и занятием замка доставки —
    // проверка гонки двух одновременных доставок одной задачи. В проде null.
    internal Func<Task>? CompletionCardWrittenHook { get; set; }
    // Тестовый шов (S2): окно гонки «сверка против живой доставки» — между проверкой входа
    // (карточка/замок) и записью карточки сверкой. В проде null.
    internal Func<Task>? CompletionRecoveryInterleaveHook { get; set; }
    // Тестовый шов (доработка 52f0bb64): окно «отправка подсказки состоялась — запись
    // журнала ещё не сделана»: конкурентный tasks_update успевает поменять состояние задачи/
    // эпика (сбросить FeatureId, поставить паузу), а запись report_hint берёт данные,
    // захваченные при сборке блока. В проде null.
    internal Func<Task>? ReportHintPostSendHook { get; set; }

    public TaskExecutionService(
        TaskManager tasks, SessionManager sessions, PersonaManager personas,
        ISessionBroadcaster broadcaster, PushService push,
        NotificationService notif,
        ILogger<TaskExecutionService> log, IConfiguration config,
        Llm.UserModelTierResolver? tiers = null, Llm.LlmProviderRegistry? providers = null,
        PersonaAgentFileSync? agentFiles = null, Execution.ILauncherFactory? launchers = null,
        SpecialtySettingsStore? specialtySettings = null,
        Llm.ModelAssignmentResolver? assignments = null,
        ITaskPromptMetricsStore? promptMetrics = null,
        Llm.Claude.SubagentRunLog? subagentRuns = null,
        // Подсистема Notes отключаемая: null — блок «релевантные заметки» в постановке
        // исполнителя тихо пропускается (BuildNotesContextAsync).
        INoteSemanticIndex? kb = null,
        IProjectManager? projects = null,
        Execution.IProjectDeviceGate? deviceGate = null,
        ReviewTreePool? reviewTrees = null,
        // Продолжение старта фичи (B3): при снятии паузы будится тот же диспетчер продолжения,
        // что и по событию маршрута. null — шва нет (тесты без неё): поведение прежнее.
        Composition.FeatureStartContinuationService? featureContinuation = null,
        // Чтение брифа интервью (S-IV, I6): Core-шов IFeatureBriefReader (реализация в
        // Tasks — FeatureBriefReader). null — шва нет (тесты без него): при skipped
        // брифа не будет, постановка без блока.
        IFeatureBriefReader? briefs = null)
    {
        _briefs = briefs;
        _featureContinuation = featureContinuation;
        _deviceGate = deviceGate;
        _reviewTrees = reviewTrees;
        _staleAfter = TimeSpan.FromMinutes(
            int.TryParse(config["Tasks:ExecutorStaleMinutes"], out var stale) && stale > 0 ? stale : 15);
        ReportHintsEnabled = OrchestratorReportHint.IsDeliveryEnabled(config);
        _subagentRuns = subagentRuns;
        _promptMetrics = promptMetrics;
        _tiers = tiers;
        _providers = providers;
        _agentFiles = agentFiles;
        _launchers = launchers;
        _projects = projects;
        _specialtySettings = specialtySettings;
        _assignments = assignments;
        _tasks = tasks;
        _sessions = sessions;
        _personas = personas;
        _broadcaster = broadcaster;
        _push = push;
        _kb = kb;
        _log = log;
        _notif = notif;
        _sessions.OnSessionMessage += OnSessionMessageAsync;
        // Признак «у чата есть живая делегированная задача» (цикл «до готово» уходит в фазу
        // waiting, пока такие задачи не закроются). Один и тот же предикат использует и
        // SessionManager.ContinueWorkLoopAsync (точка ухода в waiting), и диагностика. Делегат,
        // а не прямая зависимость SessionManager→TaskManager: SessionManager по построению
        // не знает TaskManager, иначе цикл в DI. Здесь цикл НАСТОЯЩИЙ, в отличие от четырёх
        // штабных хуков, уехавших в TeamCoordinator (шаг 2г-4): те ставила и читала одна и та
        // же вертикаль, а этот ставит чужая сторона.
        _sessions.HasLiveDelegatedTasks = HasLiveDelegatedTask;
        // Старт хода в чате исполнителя: «Стоп» человека не терминален для задачи —
        // продолжение работы снимает пометку interrupted_by_user (см. ResumeAfterUserStopAsync)
        _sessions.TurnStarting = ResumeAfterUserStopAsync;
        // Резолв названия задачи по id для подписи карточки эскалации (волна 1
        // team-blocker-honest, дефект 1430b732): та же причина — SessionManager не знает
        // TaskManager, штаб читает через Func-канал. null для удалённой задачи не ошибка:
        // карточка остаётся, фронт подставит заголовок карточки.
        _sessions.GetTaskTitle = id => _tasks.GetById(id)?.Title;
        // Чат-исполнитель удалён/протух по TTL, не дождавшись result — снимаем накопленный
        // текст ошибки, чтобы буфер не жил дольше самой сессии
        _sessions.OnSessionDeleted += s =>
        {
            _turnErrors.TryRemove(s.Id, out _);
            _truncations.TryRemove(s.Id, out _);
            _leakThisTurn.TryRemove(s.Id, out _);
            _leakAttempts.TryRemove(s.Id, out _);
            _leakTool.TryRemove(s.Id, out _);
        };
        // Точка B join-а (CT-8): D-сигнал (Status=Done из tasks_complete/PUT/UI) может прийти
        // раньше или позже R-сигнала (ResultMessage хода, точка A ниже) — TaskManager.Update
        // единственный путь в Done, поднимает событие ровно на переходе
        _tasks.TaskCompleted += OnTaskCompleted;
        _tasks.TaskDeleted += t => ReleaseReviewTree(t.Id);
        // Предгейт шага красный второй раз подряд по той же причине: доклад постановщику (NC-P1b)
        _tasks.PregateEscalated += (t, text) => _ = ReportPregateEscalationAsync(t, text);
    }

    // Синхронное событие TaskManager → фон: доклад идёт чатом исполнителя вверх (ReportUpAsync сам
    // вычисляет адресата), ошибки логируем — доставка не должна ронять вызов предгейта
    private async Task ReportPregateEscalationAsync(TaskItem task, string text)
    {
        if (task.LinkedSessionId is null || task.OwnerId is null) return;
        try
        {
            var result = await _sessions.ReportUpAsync(task.LinkedSessionId, "⛔ " + text, task.OwnerId, withTurn: true);
            _log.LogInformation("Предгейт задачи {TaskId}: доклад постановщику — {Outcome}", task.Id, result);
        }
        catch (Exception ex)
        {
            _log.LogError(ex, "Не удалось доложить постановщику о втором красном предгейте задачи {TaskId}", task.Id);
        }
    }

    // Предусловие ухода цикла в фазу waiting. Задача «живая делегированная» = поставлена
    // из этого чата (SourceSessionId), исполнитель запущен (LinkedSessionId/ClaudeStartedAt),
    // статус не терминальный (не Done, нет терминальной остановки ExecutorStoppedAt), и доклад
    // ещё не доставлен (!CompletionDelivered). Без !CompletionDelivered цикл висел бы после
    // доклада (CAS-флаг уже занят, и в ленте лежит гостевая реплика — ждать нечего, координатор
    // уже в курсе). ExecutorStoppedAt снимает задачу, по которой ждать нечего (своё уведомление
    // с причиной уже ушло через HandleExecutorStoppedAsync).
    private bool HasLiveDelegatedTask(string sourceSessionId)
    {
        foreach (var task in _tasks.GetBySourceSession(sourceSessionId))
        {
            if (task.Status == TaskItemStatus.Done) continue;
            if (task.CompletionDelivered) continue;
            if (task.ExecutorStoppedAt is not null) continue;
            if (task.ClaudeStartedAt is null) continue;
            return true;
        }
        return false;
    }

    // Хук провала хода исполнителя для режима «Командная реализация» (Э4): вешает
    // TeamWaveService при старте — тем же приёмом, что обработчики TeamCoordinator.
    // null — режима нет либо сервис не поднят: провал остаётся обычным (тост владельцу).
    public Func<TaskItem, Task>? TeamTaskFailed { get; set; }

    // Хук «под-задача так и не стартовала» (устройство не вышло в онлайн за потолок ожидания):
    // TeamWaveService поднимает карточку в ленте штаба. Отдельно от TeamTaskFailed: перевыдача
    // тут бессмысленна — она упрётся в то же офлайн-устройство ещё на сутки.
    public Func<TaskItem, string, Task>? TeamTaskNotLaunched { get; set; }

    // S-IV (разрез d605d245 §1.1/§1.5): interview-задачу исполнитель не запускает — её пишет
    // только сервер (RecordInterviewStart/Brief), а интервью ведёт ключевой чат фичи и закрывает
    // задачу брифом через tasks_complete. Единственный текст отказа — здесь; зовётся на обоих
    // входах ExecuteAsync (до claim'а) и ExecuteClaimedAsync (повтор после claim'а).
    internal static string? InterviewLaunchRefusal(TaskItem task) =>
        task.Role == TaskRoles.Interview
            ? "Интервью ведёт ключевой чат фичи: interview-задача исполнителем не запускается"
            : null;

    /// <summary>
    /// Запуск выполнения задачи Claude-ом: отдельная сессия в проекте задачи
    /// (личная — чат вне проекта) в режиме acceptEdits, первым сообщением — постановка.
    /// </summary>
    /// <param name="actorUserId">Кто запустил исполнителя (человек или актор хода-вызывателя); null — автозапуск, актор неизвестен (fail-closed).</param>
    /// <exception cref="InvalidOperationException">задача не подходит или уже выполняется</exception>
    public async Task<TaskItem> ExecuteAsync(TaskItem task, bool auto, ExecutorLauncher? launcher = null,
        string? actorUserId = null)
    {
        if (task.Status == TaskItemStatus.Done)
            throw new InvalidOperationException("Задача уже завершена");
        // Прод 2026-08-02 (находка Веры): дубль доклада о завершении после того, как координатор
        // перезапустил исполнение под-задачи в ответ на разблокировку карточки остановки —
        // Status==Done выше блокирует релонч, ПОКА статус не переоткрыт в обход этого метода.
        // CompletionDelivered — CAS-флаг (TaskManager.TryMarkCompletionDelivered); штатное
        // переоткрытие через TaskManager.Update снимает его вместе со статусом (расследование
        // 88444536): доработка принятой карточки получает новый цикл и новый доклад. Прямая
        // смена Status (мимо Update) флаг оставляет — перезапуск уже доложенной задачи не
        // должен порождать второй дубль: независимая страховка поверх проверки статуса.
        if (task.CompletionDelivered)
            throw new InvalidOperationException("Доклад по этой задаче уже доставлен — перезапуск отключён");
        if (task.OwnerId is null)
            throw new InvalidOperationException("У задачи нет владельца");
        // Эпик фичи — контейнер, а не работа: исполнителем не запускается (шаг 1.4).
        // Отказ до claim'а и до подъёма процесса; текст гейта — FeatureEpicLaunchRefusal.
        if (FeatureEpicLaunchRefusal(task) is { } refusal)
            throw new InvalidOperationException(refusal);
        // Фича на паузе (W4-HOLD-G, контракт §1 :174): здесь сходятся и tasks_run_executor, и
        // автоматика (автозапуск ждающей задачи идёт через этот же ExecuteAsync) — поэтому гейт
        // один и стоит до claim'а и до подъёма процесса. Формула — TaskManager.FeatureHoldRefusal.
        // Тип отказа — FeatureHoldException: планировщик отличает отказ по источнику, а не
        // пересчётом гейта (W4-HOLD-I).
        if (_tasks.FeatureHoldRefusal(task) is { } holdRefusal)
            throw new FeatureHoldException(holdRefusal);
        // S-IV (разрез d605d245 §1.5): interview-задачу исполнитель не запускает — интервью
        // ведёт ключевой чат фичи, закрывается tasks_complete → RecordInterviewBrief. Отказ
        // до claim'а и до подъёма процесса (вход 1 из двух; повтор после claim — в
        // ExecuteClaimedAsync). Текст гейта — InterviewLaunchRefusal.
        if (InterviewLaunchRefusal(task) is { } interviewRefusal)
            throw new InvalidOperationException(interviewRefusal);
        // Гейт запуска мержа (фича «История решений», шаг 2; инвариант И-М: мерж не запускается,
        // пока финал не принят по текущим требованиям). Формула — TaskManager.FeatureMergeLaunchRefusal
        // (FeatureProjector.IsReadyToMerge); устаревший финал отказывает до claim'а и до подъёма
        // процесса (вход 1 из двух; повтор после claim'а — в ExecuteClaimedAsync, гонка
        // «правка требований между гейтом и claim»). Гейт стоит ПЕРЕД гейтом маршрута: ответ
        // конкретный («финал устарел», FinalStaleText), а не общий («маршрут не подтверждён»).
        if (_tasks.FeatureMergeLaunchRefusal(task) is { } mergeRefusal)
            throw new InvalidOperationException(mergeRefusal);
        // Гейты маршрута фичи (B3): маршрут не подтверждён / у узла слияния не завершён
        // предшественник. Эпик и состояния предшественников читаются в момент гейта, а не из
        // снимка на входе (TaskManager.FeatureRouteLaunchRefusal). Здесь сходятся оба входа
        // запуска (MCP tasks_run_executor и POST /execute), автоматика и штаб — второй точки нет;
        // толкач простоя и возобновление ExecuteAsync не зовут.
        if (_tasks.FeatureRouteLaunchRefusal(task) is { } routeRefusal)
            throw new FeatureRouteLaunchException(routeRefusal);

        // Claim ДО гарда «одна сессия на задачу»: сам гард читает LinkedSessionId, который
        // этот же метод выставит только через несколько строк ниже (после подъёма CLI-процесса)
        // — без claim'а конкурентный вызов проходит гард мимо (см. комментарий у поля _launching).
        if (!_launching.TryAdd(task.Id, 0))
            throw new InvalidOperationException("По задаче уже запускается исполнитель — подождите и повторите");
        try
        {
            return await ExecuteClaimedAsync(task, auto, launcher, actorUserId).ConfigureAwait(false);
        }
        finally
        {
            // Снимается и при успехе, и при провале: успешный запуск к этому моменту уже
            // выставил LinkedSessionId (MarkClaudeStarted ниже) — дальнейшие повторные вызовы
            // держит штатный гард «одна сессия на задачу», claim им больше не нужен.
            _launching.TryRemove(task.Id, out _);
        }
    }

    // Запустивший исполнителя записывается только после того, как запуск принят (отказ гардов не должен
    // перехватывать доклад у прежнего адресата); null — запуск автоматикой, поля не трогаем.
    private void ApplyLauncher(TaskItem task, ExecutorLauncher? launcher)
    {
        if (launcher is null) return;
        _tasks.SetExecutorLauncher(task.Id, launcher.SessionId, launcher.PersonaId);
    }

    private async Task<TaskItem> ExecuteClaimedAsync(TaskItem task, bool auto, ExecutorLauncher? launcher,
        string? actorUserId)
    {
        // Инвариант проверен в ExecuteAsync ДО claim'а; повторяем ради nullability-анализа
        // этого метода (граница методов рвёт поток null-check из вызывающего)
        if (task.OwnerId is null)
            throw new InvalidOperationException("У задачи нет владельца");

        // Гонка «пауза между гейтом и стартом» (W4-HOLD-G, R-HOLD-G находка 5): пауза может
        // встать после первого гейта, до или во время claim'а. Повторная проверка того же
        // гейта после claim'а, до первого хода: если эпик удержан — чат задачи не создаётся
        // вовсе (он здесь поднимается раньше MarkClaudeStarted, поэтому одной отметки
        // «не запущена» для доказательства мало).
        if (_tasks.FeatureHoldRefusal(task) is { } holdRefusal)
            throw new FeatureHoldException(holdRefusal);
        // Повтор гейта interview после claim'а (S-IV): тот же приём, что у паузы и маршрута —
        // роль не меняется между входами, но повтор держит инвариант «отказ до подъёма процесса»
        // и на второй двери.
        if (InterviewLaunchRefusal(task) is { } interviewRefusal)
            throw new InvalidOperationException(interviewRefusal);
        // Повтор гейта мержа после claim'а (гонка «правка требований между гейтом и claim»,
        // инвариант И-М): повтор перечитывает стор — устаревший финал (требования эпика
        // отредактировали после первого гейта) отказывает до создания чата: мерж по нему
        // не запускается (тот же приём, что у паузы и интервью).
        if (_tasks.FeatureMergeLaunchRefusal(task) is { } mergeRefusal)
            throw new InvalidOperationException(mergeRefusal);
        // Повтор гейта маршрута после claim'а: подтверждение/закрытие предшественника между
        // первой проверкой и стартом видно сразу, ложного пропуска нет (тот же приём, что у паузы)
        if (_tasks.FeatureRouteLaunchRefusal(task) is { } routeRefusal)
            throw new FeatureRouteLaunchException(routeRefusal);

        // Не более одной живой сессии на задачу
        if (task.LinkedSessionId is not null &&
            _sessions.GetById(task.LinkedSessionId) is { } linked &&
            linked.Status is SessionStatus.Starting or SessionStatus.Working or SessionStatus.Waiting)
            throw new InvalidOperationException("По задаче уже работает сессия");

        // Устройство локального проекта не готово — запуска не делаем вовсе: ни чата, ни
        // отметки ClaudeStartedAt (иначе упавший старт выглядел бы начатым, а страховка
        // молчала). Задача встаёт в «ждёт устройство» и стартует по выходу устройства в онлайн.
        if (task.ProjectId is { } gateProjectId && _projects?.GetById(gateProjectId) is { } gateProject
            && _deviceGate?.Check(gateProject) is { IsReady: false } gate)
        {
            if (!gate.MustWait)
                throw new InvalidOperationException(gate.Reason ?? ProjectCapabilities.DeviceMissingReason);
            ApplyLauncher(task, launcher);
            return await EnterDeviceWaitAsync(task, gate.Reason);
        }

        // Персона-исполнитель: чужая/удалённая — мягкая деградация в обычный режим
        Persona? persona = null;
        if (task.PersonaId is not null)
        {
            persona = _personas.Get(task.PersonaId, task.OwnerId);
            if (persona is null)
                _log.LogWarning("Персона {PersonaId} задачи {TaskId} не найдена или чужая — выполняю обычным Claude",
                    task.PersonaId, task.Id);
        }

        // Проект задачи вышел из сферы персоны-исполнителя: исполнитель не стартует, персону не подменяем
        if (persona is not null && _sessions.OutOfZoneRefusal(persona, task.ProjectId) is { } zoneRefusal)
        {
            _log.LogWarning("Задача {TaskId}: исполнитель отклонён — {Reason}", task.Id, zoneRefusal);
            if (_tasks.MarkClaudeResult(task.Id, "error") is { } refused)
                await _broadcaster.ToTaskBoard(task.OwnerId, refused.ProjectId, new TaskChangedMessage("updated", refused));
            throw new InvalidOperationException(zoneRefusal);
        }

        // W4-SEAM R3 (четвёртая дверь): штатный перезапуск шага с пометкой feature_held при
        // уже снятом Hold (доставка продолжения упала, паузу больше не снимали — R1). Новый
        // чат создаётся, MarkClaudeStarted снимает пометку — и никто больше не вернёт старому
        // чату замороженный срок: шаг перестанет быть feature_held, а эпик не удаляется.
        // До подъёма нового чата возвращаем замороженный срок старому — та же страховка, что на
        // дверях удаления.
        RestoreFrozenChatOfTask(task);

        var name = "Задача: " + (task.Title.Length > 60 ? task.Title[..60] + "…" : task.Title);
        // Маршрут исполнителя (Model, Effort) (ADR-007 §5.3): единая точка резолвера — уровень
        // задачи → модель персоны → уровень с матрицами (персона → специальность → слоты).
        // Разворачивается здесь и замораживается в Session.Model/Session.Effort (§5.2): усилие —
        // сырое значение шкалы ячейки, подгонка под провайдера — EffortFor при запуске.
        // _assignments null (тесты без резолвера) — фолбэк на статический маркерный
        // ResolveExecutorModel; усилие у фолбэка — persona.Effort (матриц у него нет).
        (string? model, string? effort) = _assignments is not null
            ? _assignments.ExecutorRoute(task, persona, task.OwnerId)
            : (ResolveExecutorModel(task, persona), persona?.Effort);
        // taskExecution: true — форсирует tasks-MCP даже у персоны с ограничением Persona.Tools
        // (без «tasks»): исполнитель обязан управлять задачей через mcp__tasks__*.
        var session = task.ProjectId is not null
            ? await _sessions.CreateAsync(task.ProjectId, ClaudeMode.AcceptEdits, name: name, model: model,
                effort: effort, personaId: persona?.Id, taskExecution: true, taskId: task.Id)
            : await _sessions.CreateChatAsync(task.OwnerId, ClaudeMode.AcceptEdits, name: name, model: model,
                effort: effort, personaId: persona?.Id, taskExecution: true, taskId: task.Id);
        if (task.ExecutionExpiresAfterMinutes is { } ttl) _sessions.SetExpiry(session.Id, ttl);
        // Сужение прав слепком этапа (И5): фиксируется при создании сессии, до первого хода;
        // читается только task.Stage — шаблон не читается никогда (И4)
        if (task.Stage is { } stageLimits
            && (stageLimits.DisallowedTools is { Count: > 0 } || stageLimits.McpAllow is not null))
            _sessions.SetStageLimits(session.Id, stageLimits.DisallowedTools, stageLimits.McpAllow);

        // Задача с деревом (штаб «Командной реализации» раздаёт исполнителям своё): чат
        // стартует сразу в нём. Дерево уже существует — только присваиваем поля свежей
        // сессии до первого хода, cwd подставит EnsureProcessAsync. Невалидный путь не
        // должен ронять запуск: мягко деградируем в корень проекта.
        // Повторный запуск той же задачи: прежняя аренда в пуле остаётся — Reserve отдаст задаче
        // её же слот. Единственный источник правды об аренде — пул; здесь держим лишь выданную
        // сейчас аренду ради абзаца в постановке
        ReviewTreeLease? reviewLease = null;
        string? detachedTree = null;
        if (task.WorktreePath is not { } worktree || task.ProjectId is null)
            ReleaseReviewTree(task.Id);
        else
        {
            var attached = false;
            if (await TryLeaseReviewTreeAsync(task, worktree) is { } lease)
            {
                if (await _sessions.AttachWorktreeAsync(session.Id, lease.SlotPath, null))
                {
                    attached = true;
                    reviewLease = lease;
                }
                else
                {
                    ReleaseReviewTree(task.Id);
                    _log.LogWarning("Слот ревью {Slot} задачи {TaskId} не привязался к чату — ревьюер " +
                        "стартует в дереве волны", lease.SlotPath, task.Id);
                }
            }
            if (!attached && !await _sessions.AttachWorktreeAsync(session.Id, worktree, task.WorktreeBranch))
            {
                _log.LogWarning("Дерево {Worktree} задачи {TaskId} не подошло (нет на диске либо не числится " +
                    "в git worktree list проекта) — исполнитель стартует в корне проекта", worktree, task.Id);
                // Молча работать в корне нельзя: сборка и тесты встанут в общую блокировку корня
                detachedTree = BuildDetachedTreeSection(worktree,
                    await _sessions.IsProjectWorktreeAsync(task.ProjectId, task.OwnerId, worktree));
            }
        }

        ApplyLauncher(task, launcher);
        var updated = _tasks.MarkClaudeStarted(task.Id, session.Id, DateTime.UtcNow);
        if (updated is null)
        {
            ReleaseReviewTree(task.Id);
            throw new InvalidOperationException("Задача удалена");
        }
        await _broadcaster.ToTaskBoard(task.OwnerId, updated.ProjectId, new TaskChangedMessage("updated", updated));

        // Бриф интервью (S-IV, I6): cut/design/plan получают его по ссылке на эпик — рядом
        // со слепком этапа; для прочих ролей и легаси-фич без брифа блок не едет.
        var prompt = BuildPrompt(updated, persona, ResolveTierAliases(task.OwnerId),
            ResolveCategoryProfilesPath(task), ResolveRulesTemplate(session.Id, task.OwnerId),
            _briefs?.ReadBriefText(updated));
        if (reviewLease is not null)
            prompt += BuildReviewTreeSection(reviewLease);
        if (detachedTree is not null)
            prompt += detachedTree;
        // Обогащение контекста семантически близкими заметками
        var notesBlock = await BuildNotesContextAsync(updated);
        prompt += notesBlock;
        // Инструментация: замер размера промпта по секциям (не влияет на поведение).
        // В стор едут ТОЛЬКО размеры — ни символа текста постановки и заметок (инвариант
        // приватности TaskPromptMetricsStore, под тестом-сторожем)
        var metrics = MeasurePrompt(prompt, notesBlock);
        _log.LogInformation("Prompt metrics task={TaskId} totalChars={TotalChars} totalTokensEst={TotalTokens} " +
            "task={TaskC} expected={ExpC} tools={ToolsC} mandatory={ManC} restrictions={RestrC} " +
            "delegation={DelC} omo={OmOC} context={CtxC} notes={NotesC}",
            task.Id, metrics.TotalChars, metrics.TotalTokensEst,
            metrics.TaskSectionChars, metrics.ExpectedResultChars, metrics.ToolsChars,
            metrics.MandatoryChars, metrics.RestrictionsChars, metrics.DelegationChars,
            metrics.OmOChars, metrics.ContextChars, metrics.NotesContextChars);
        _promptMetrics?.Record(new TaskPromptMetricsEntry(
            DateTime.UtcNow, updated.Id, updated.OwnerId!, updated.ProjectId, session.Id, persona?.Id,
            metrics.TotalChars, metrics.TotalTokensEst,
            metrics.TaskSectionChars, metrics.ExpectedResultChars, metrics.ToolsChars,
            metrics.MandatoryChars, metrics.RestrictionsChars, metrics.DelegationChars,
            metrics.OmOChars, metrics.ContextChars, metrics.NotesContextChars));
        try
        {
            await _sessions.SendMessageAsync(session.Id, prompt, [], auto: true, senderPersonaId: persona?.Id,
                cause: DeliveryCause.TaskExecutor, senderUserId: actorUserId);
        }
        catch (Exception ex)
        {
            // Отметка запуска уже стоит (без неё первые события хода не нашли бы задачу), а
            // постановка не ушла: итог «error», чтобы задача не выглядела идущей в работе
            _log.LogError(ex, "Постановка исполнителю задачи {TaskId} не отправлена", task.Id);
            ReleaseReviewTree(task.Id);
            if (_tasks.MarkClaudeResult(task.Id, "error") is { } failed)
                await _broadcaster.ToTaskBoard(task.OwnerId, failed.ProjectId, new TaskChangedMessage("updated", failed));
            throw;
        }

        if (auto)
            await NotifyAsync(updated, new NotificationMessage(
                Title: "Взял задачу в работу",
                Body: updated.Title,
                Url: TaskUrl.Of(updated),
                Kind: "claude",
                PersonaId: persona?.Id,
                ProjectId: updated.ProjectId,
                TaskId: updated.Id,
                Tag: "Исполнитель"));

        _log.LogInformation("Claude-исполнитель запущен ({Trigger}): задача {TaskId} «{Title}», сессия {SessionId}",
            auto ? "автозапуск" : "вручную", updated.Id, updated.Title, session.Id);
        return updated;
    }

    // --- Ожидание устройства локального проекта (ADR-016, вариант А плана §5) ---

    // Задача встаёт в «ждёт устройство»: отметка на самой задаче (переживает рестарт) и одно
    // уведомление на всё ожидание — повторные попытки (ручной запуск, тик) его не повторяют.
    private async Task<TaskItem> EnterDeviceWaitAsync(TaskItem task, string? reason)
    {
        var first = _tasks.GetById(task.Id)?.DeviceWaitSince is null;
        var updated = _tasks.MarkDeviceWait(task.Id, DateTime.UtcNow, reason)
            ?? throw new InvalidOperationException("Задача удалена");
        await _broadcaster.ToTaskBoard(task.OwnerId!, updated.ProjectId, new TaskChangedMessage("updated", updated));
        if (first)
        {
            await NotifyAsync(updated, new NotificationMessage(
                Title: "Задача ждёт устройство",
                Body: $"{updated.Title}: {reason ?? "устройство проекта недоступно"}. Исполнитель запустится, " +
                      $"когда устройство выйдет в сеть (ждём до {(int)ProjectCapabilities.DeviceWaitCeiling.TotalHours} ч)",
                Url: TaskUrl.Of(updated),
                Kind: "info",
                PersonaId: updated.PersonaId,
                ProjectId: updated.ProjectId,
                TaskId: updated.Id,
                Tag: "Исполнитель"));
            _log.LogInformation("Задача {TaskId} «{Title}» ждёт устройство: {Reason}", updated.Id, updated.Title, reason);
        }
        return updated;
    }

    public async Task OnDeviceOnlineAsync(string ownerId, string deviceId, CancellationToken ct = default)
    {
        foreach (var task in _tasks.GetDeviceWaiting())
            if (task.OwnerId == ownerId)
                await ResumeDeviceWaitAsync(task, DateTime.UtcNow, deviceId);
    }

    public async Task SweepAsync(DateTime nowUtc, CancellationToken ct = default)
    {
        foreach (var task in _tasks.GetDeviceWaiting())
            await ResumeDeviceWaitAsync(task, nowUtc, onlineDeviceId: null);
    }

    // Ждущая задача: истёк потолок — остановка с причиной; устройство готово — запуск.
    // onlineDeviceId — событие конкретного устройства (задачи на других не трогаем).
    private async Task ResumeDeviceWaitAsync(TaskItem task, DateTime nowUtc, string? onlineDeviceId)
    {
        try
        {
            if (ProjectCapabilities.DeviceWaitExpired(task, nowUtc))
            {
                await ExpireDeviceWaitAsync(task);
                return;
            }
            if (task.ProjectId is null || _projects?.GetById(task.ProjectId) is not { } project || _deviceGate is null)
                return;
            var gate = _deviceGate.Check(project);
            if (onlineDeviceId is not null && gate.DeviceId != onlineDeviceId) return;
            if (gate.Verdict == ProjectBackgroundVerdict.DeviceGone)
            {
                await ExpireDeviceWaitAsync(task, gate.Reason);
                return;
            }
            if (!gate.IsReady) return;
            _log.LogInformation("Устройство проекта готово — запускаю ждавшую задачу {TaskId} «{Title}»", task.Id, task.Title);
            // Возобновление автоматикой: актор — создатель задачи, как у автозапуска по сроку (F-9)
            await ExecuteAsync(task, auto: true, actorUserId: TaskLaunchActor.For(task));
        }
        catch (Exception ex)
        {
            _log.LogWarning(ex, "Запуск ждавшей устройство задачи {TaskId} «{Title}» не удался", task.Id, task.Title);
        }
    }

    // Ожидание кончилось без запуска: пометка «исполнитель остановился» с причиной, уведомление
    // владельцу и (у под-задачи штаба) карточка в ленте штаба — не тишина.
    private async Task ExpireDeviceWaitAsync(TaskItem task, string? detail = null)
    {
        var cleared = _tasks.ClearDeviceWait(task.Id);
        if (cleared is null) return;
        await HandleExecutorStoppedAsync(cleared, ExecutorStopClassifier.DeviceWaitExpiredReason);
        if (TeamTaskNotLaunched is { } onNotLaunched)
        {
            try
            {
                await onNotLaunched(cleared, detail ?? ExecutorStopText(ExecutorStopClassifier.DeviceWaitExpiredReason));
            }
            catch (Exception ex)
            {
                _log.LogError(ex, "Карточка штаба о несостоявшемся запуске задачи {TaskId} не поднята", cleared.Id);
            }
        }
    }

    /// <summary>
    /// Модель чата-исполнителя (статический фолбэк, ADR-007 §5.3): уровень задачи сильнее
    /// модели персоны, та — сильнее уровня персоны. Отдаёт МАРКЕРЫ tier:* (в модель их
    /// развернёт ModelAssignmentResolver по слотам владельца — БЕЗ матриц, т.к. стор тут не
    /// доступен). Применяется, когда резолвер не подключён (тесты); в бою используется
    /// ModelAssignmentResolver.ExecutorModel (с матрицами «персона → специальность → слоты»).
    /// null — ни один шаг не сработал: сессия возьмёт модель по назначению места (tasks-executor).
    /// </summary>
    internal static string? ResolveExecutorModel(TaskItem task, Persona? persona)
    {
        if (task.ModelTier is { } taskTier) return Llm.LocalActionOverridesStore.TierRoute(taskTier);
        if (!string.IsNullOrWhiteSpace(persona?.Model)) return persona.Model;
        if (persona?.ModelTier is { } personaTier) return Llm.LocalActionOverridesStore.TierRoute(personaTier);
        return null;
    }

    // Алиасы тиров владельца для таблицы уровней в постановке: слот → модель → её алиас
    // (пин алиаса, а не ID — он резолвится у любого провайдера, см. PersonaAgentFileSync)
    private ModelTierAliases ResolveTierAliases(string? ownerId)
    {
        if (_tiers is null || _providers is null) return ModelTierAliases.None;
        string? Alias(ModelTier tier) =>
            PersonaAgentFileSync.ModelAliasFor(_providers, _tiers.ModelFor(tier, ownerId));
        return new ModelTierAliases(Alias(ModelTier.Strong), Alias(ModelTier.Medium), Alias(ModelTier.Weak));
    }

    // Путь справочника категорий для ссылки в постановке. Бэкенд работает с хостовыми
    // путями, а читать файл будет процесс исполнителя в среде владельца: у container-
    // пользователя рабочая папка смонтирована под другим корнем, и хостовый адрес там
    // не существует. Перевод — единственным способом, IPathMapper среды владельца.
    private string? ResolveCategoryProfilesPath(TaskItem task)
    {
        var hostPath = _agentFiles?.EnsureCategoryProfiles(task.OwnerId!, task.ProjectId);
        if (hostPath is null) return null;
        var project = task.ProjectId is { } pid ? _projects?.GetById(pid) : null;
        var launcher = project is not null ? _launchers?.ForProject(project) : _launchers?.ForOwner(task.OwnerId);
        var paths = launcher?.Paths ?? Execution.IdentityPathMapper.Instance;
        var runtimePath = ToRuntimeOrNull(paths, hostPath);
        if (runtimePath is null)
            _log.LogDebug("Справочник категорий {Path} недоступен в среде исполнения владельца {Owner} — " +
                          "ссылку в постановку не кладу", hostPath, task.OwnerId);
        return runtimePath;
    }

    // Шаблон правил постановки для этой задачи. Корень берём у сессии-исполнителя
    // (GetChatRoot) — она уже создана к моменту сборки промпта, и её EffectiveRoot
    // учитывает worktree задачи: правка правил в ветке видна сразу, без выкатки.
    // Путь ХОСТОВЫЙ и читает его бэкенд, а не процесс исполнителя, — перевод в среду
    // владельца здесь не нужен (в отличие от ссылки на справочник категорий).
    private string? ResolveRulesTemplate(string sessionId, string? ownerId)
    {
        string? root = null;
        if (ownerId is not null)
        {
            try { root = _sessions.GetChatRoot(sessionId, ownerId); }
            catch (Exception ex) { _log.LogDebug(ex, "Корень чата {Session} не определён — шаблон правил только серверный", sessionId); }
        }
        return ReadRulesTemplate(root);
    }

    // null — путь вне монтирований среды (аналог SafeJoin, см. DockerPathMapper):
    // ссылаться на такой адрес нельзя, лучше не давать ссылки вовсе.
    internal static string? ToRuntimeOrNull(Execution.IPathMapper paths, string hostPath)
    {
        try { return paths.ToRuntime(hostPath); }
        catch { return null; }
    }

    // Шаблон статичных блоков постановки (ПРАВИЛА + ДЕЛЕГИРОВАНИЕ). Вынесен из кода, чтобы
    // правка текста не требовала пересборки и выкатки: цепочка резолва как у карты BareMode
    // (ClaudeSession.ResolvePromptPath) — файл в проекте перебивает серверный дефолт рядом
    // с exe. Шаблон не найден/не читается — работает встроенный фолбэк ниже, постановка
    // никогда не остаётся без правил.
    internal const string RulesTemplateFileName = "task-executor-rules.md";

    // Плейсхолдеры шаблона: строка уровней моделей владельца и ссылка на справочник
    // категорий. Оба необязательны — пустое значение убирает строку целиком, а не
    // оставляет висящий заголовок без содержимого.
    private const string TierLevelsPlaceholder = "{{TIER_LEVELS}}";
    private const string CategoryProfilesPlaceholder = "{{CATEGORY_PROFILES}}";

    /// <summary>
    /// Текст шаблона правил: `docs/task-executor-rules.md` проекта, иначе серверный дефолт
    /// из `SystemPrompts/` рядом с exe. null — ни одного файла нет либо чтение не удалось:
    /// вызывающий получает встроенный текст.
    /// </summary>
    internal static string? ReadRulesTemplate(string? projectRoot)
    {
        if (!string.IsNullOrWhiteSpace(projectRoot))
        {
            var projectLocal = Path.Combine(projectRoot, "docs", RulesTemplateFileName);
            if (File.Exists(projectLocal) && TryRead(projectLocal) is { } local) return local;
        }
        var serverDefault = Path.Combine(AppContext.BaseDirectory, "SystemPrompts", RulesTemplateFileName);
        return File.Exists(serverDefault) ? TryRead(serverDefault) : null;

        // Файл читается на КАЖДУЮ постановку — правка подхватывается без перезапуска.
        // Сбой чтения (файл подменяют прямо сейчас, права) не должен ронять запуск задачи:
        // молча отступаем к встроенному тексту.
        static string? TryRead(string path)
        {
            try { return File.ReadAllText(path); }
            catch (IOException) { return null; }
            catch (UnauthorizedAccessException) { return null; }
        }
    }

    // Постановка задачи для Claude: контекст + правила ведения статуса через MCP tasks_*.
    // С персоной — структурированный 6-секционный контракт (персона-исполнитель);
    // без персоны — прежний формат (обратная совместимость).
    internal static string BuildPrompt(TaskItem task, Persona? persona = null,
        ModelTierAliases? aliases = null, string? categoryProfilesPath = null,
        string? rulesTemplate = null, string? interviewBrief = null)
    {
        if (persona is not null)
            return ToLf(BuildPersonaPrompt(task, aliases ?? ModelTierAliases.None, categoryProfilesPath,
                rulesTemplate, interviewBrief));

        var sb = new StringBuilder();
        sb.AppendLine($"Выполни задачу из трекера (id задачи: {task.Id}).");
        sb.AppendLine();
        sb.AppendLine($"# {task.Title}");
        if (!string.IsNullOrWhiteSpace(task.Description))
        {
            sb.AppendLine();
            sb.AppendLine(task.Description);
        }
        if (task.Subtasks.Count > 0)
        {
            sb.AppendLine();
            sb.AppendLine("Подзадачи:");
            // id — только у невыполненных (см. тот же приём в BuildPersonaPrompt)
            foreach (var s in task.Subtasks)
                sb.AppendLine(s.IsDone ? $"- [x] {s.Title}" : $"- [ ] {s.Title} (id: {s.Id})");
        }
        if (task.LinkedFiles.Count > 0)
        {
            sb.AppendLine();
            sb.AppendLine("Связанные файлы:");
            foreach (var f in task.LinkedFiles)
                sb.AppendLine($"- {f}");
        }
        sb.AppendLine();
        // Правила сведены к сути: три инструкции вместо четырёх с повторами. Смысл тот же —
        // как вести статус, чем закрывать, что делать при невозможности
        sb.AppendLine("Правила:");
        sb.AppendLine("- Статус веди через tasks_*: задача уже inProgress, подзадачи отмечай tasks_toggle_subtask.");
        sb.AppendLine("- Готово = проверено и закрыто через tasks_complete с resultMarkdown (итог) " +
                      "и linkedFiles (итоговые файлы, если есть).");
        sb.AppendLine("- Сборки и тесты — только через `mcp__dev__build` / `mcp__tests__run_tests`; " +
                      "`run_in_background`, Monitor и фоновые " +
                      "агенты не использовать; задачу не закрывай, пока не завершилось всё запущенное.");
        // Тот же канал эскалации, что и у персоны (см. комментарий в BuildPersonaPrompt)
        sb.AppendLine("- Застрял или выполнить невозможно — не завершай задачу: эскалируй через " +
                      "chats_report_up тому, кто её поставил (blocker: true — работа встала).");
        AppendPregateRule(sb, task);
        AppendStageSection(sb, task);
        AppendRequirementsSection(sb, task);
        AppendInterviewBriefSection(sb, interviewBrief);
        return ToLf(sb.ToString());
    }

    // Правило предгейта для шага с собственным деревом: порядок «закоммить → pregate →
    // tasks_complete». Результат предгейта пишется в карточку и его видит ревьюер; закрытие
    // шага предгейт не блокирует. Без своего дерева правило не нужно — к такой задаче
    // предгейт не применяется вовсе.
    private static void AppendPregateRule(StringBuilder sb, TaskItem task)
    {
        if (!PregateRules.Applies(task.Role, task.WorktreePath)) return;
        sb.AppendLine();
        sb.AppendLine("## ПРЕДГЕЙТ");
        sb.AppendLine("- Перед `tasks_complete` закоммить правки и прогони `pregate`: результат " +
                      "пишется в карточку, его увидит ревьюер. Предгейт может не состояться (дерево " +
                      "занято, нет git) — тогда так и доложи в итоге: закрытие он не блокирует.");
    }

    // Постановка уходит в CLI с единым концом строки LF на любой ОС. AppendLine пишет
    // Environment.NewLine, и на Windows обвязка шла с CRLF, а тело шаблона — с LF.
    // Меняем именно "\r\n", а не Environment.NewLine: CRLF приходит и из пользовательского
    // текста (описание, repro, заметки), и на Linux он иначе остался бы как есть.
    private static string ToLf(string text) => text.Replace("\r\n", "\n");

    // 6-секционный контракт постановки для персоны-исполнителя. Характер персоны
    // инжектится системным промптом сессии (персона-слой) — здесь только постановка.
    // Секция КОНТЕКСТ идёт последней: блок заметок (BuildNotesContextAsync)
    // дописывается после и попадает в неё же.
    private static string BuildPersonaPrompt(TaskItem task, ModelTierAliases aliases,
        string? categoryProfilesPath = null, string? rulesTemplate = null, string? interviewBrief = null)
    {
        var sb = new StringBuilder();
        sb.AppendLine("## ЗАДАЧА");
        sb.AppendLine($"Выполни задачу из трекера (id задачи: {task.Id}).");
        sb.AppendLine();
        sb.AppendLine($"# {task.Title}");
        if (!string.IsNullOrWhiteSpace(task.Description))
        {
            sb.AppendLine();
            sb.AppendLine(task.Description);
        }
        sb.AppendLine();
        // Блоки ПРАВИЛА и ДЕЛЕГИРОВАНИЕ приезжают шаблоном из файла (ReadRulesTemplate).
        // Встроенный текст ниже — фолбэк на случай, когда файла нет: он обязан оставаться
        // дословной копией шаблона, сторож RulesTemplate_СовпадаетСВстроеннымФолбэком
        // сравнивает обе ветки байт в байт.
        if (rulesTemplate is { } template && !string.IsNullOrWhiteSpace(template))
        {
            sb.AppendLine(RenderRulesTemplate(template, aliases, categoryProfilesPath));
            AppendPregateRule(sb, task);
            AppendStageSection(sb, task);
            AppendRequirementsSection(sb, task);
            AppendInterviewBriefSection(sb, interviewBrief);
            AppendContextSection(sb, task);
            return sb.ToString();
        }
        // Секции ОЖИДАЕМЫЙ РЕЗУЛЬТАТ, ОБЯЗАТЕЛЬНО, НЕЛЬЗЯ и ИНСТРУМЕНТЫ слиты в одну:
        // они говорили об одном и том же (заверши через tasks_complete с итогом и файлами)
        // тремя разными формулировками. Содержание правил — защищённое, тронут только
        // повтор: верификационная дисциплина и границы задачи ниже дословно те же.
        sb.AppendLine("## ПРАВИЛА");
        sb.AppendLine("- Готово = задача проверена и закрыта через tasks_complete с resultMarkdown " +
                      "(итог от твоего лица) и linkedFiles (итоговые файлы, если есть).");
        sb.AppendLine("- Статус веди через tasks_*: задача уже inProgress, подзадачи отмечай " +
                      "tasks_toggle_subtask.");
        // Эскалация: канал chats_report_up в продукте есть, но в постановке о нём не
        // говорилось — исполнитель о нём просто не знал и заканчивал ход молча, оставляя
        // задачу в inProgress. Адресата вычисляет сервер (ReportUpAsync → ParentSessionId):
        // это чат, откуда пришла задача, — постановщик-персона либо человек, если задачу
        // ставил он. Одним каналом закрыты оба адресата, различать их в промпте не нужно.
        sb.AppendLine("- Застрял (блокер, нет доступа, нужно решение) — не заканчивай ход молча: " +
                      "эскалируй через chats_report_up тому, кто поставил задачу " +
                      "(blocker: true — работа встала и ждёт ответа). Задачу не завершай.");
        // Верификационная дисциплина и правило остановки — из oh-my-openagent
        // (Hephaestus/Sisyphus-Junior, см. docs/omo/adoption.md)
        sb.AppendLine("- НЕТ СВИДЕТЕЛЬСТВ = НЕ ГОТОВО: перед завершением прогони фактическую проверку " +
                      "(сборка, тесты, реальный результат) и приведи её вывод в итоге.");
        sb.AppendLine("- Делегировал часть работы субагенту — не доверяй его отчёту на слово, проверь результат сам.");
        sb.AppendLine("- ОСТАНОВИСЬ после первой успешной верификации: не полируй сделанное и не выдумывай " +
                      "дополнительную работу сверх постановки.");
        sb.AppendLine("- Сборки и тесты — только через `mcp__dev__build` / `mcp__tests__run_tests`; " +
                      "`run_in_background`, Monitor и фоновые " +
                      "агенты не использовать; задачу не закрывай, пока не завершилось всё запущенное.");
        sb.AppendLine("- Не выходи за рамки задачи и не трогай несвязанное.");
        sb.AppendLine("- Не заявляй завершение раньше времени: «почти готово» — это не готово.");
        sb.AppendLine();
        // Как резать крупную работу на субагентов. Таблица категорий (тип работы → уровень)
        // в промпт НЕ идёт: она дублирует шапку справочника на диске, ссылка на который
        // даётся ниже. В промпте остаётся только то, что без него не вывести, — выбор
        // канала и алиасы тиров конкретного владельца.
        sb.AppendLine("## ДЕЛЕГИРОВАНИЕ");
        sb.AppendLine("Крупную работу режь на субагентов, мелкую делай сам. Канал:");
        sb.AppendLine("- мнение, разведка, ревью куска (read-only) — `Task(персона, model=…)`;");
        sb.AppendLine("- работа с правками и отчётом — `tasks_create(personaId, modelTier)` " +
                      "+ `tasks_run_executor` (сама задача не стартует).");
        // AG-5 (разрез 92e77822 §4): межагентная доставка — общая точка правды одна, этот
        // текст; по личным памятям персон правило не разносится. Ограничение дисциплинарное:
        // серверный rate-limit на уточнения здесь не вводился. R1-6 (разрез b5598943 §7):
        // фолбэк описывает фактическое поведение линии — при включённом флаге цели steer
        // дополняет и обычный auto-ход исполнителя; фолбэк обязан оставаться дословной
        // копией шаблона (SystemPrompts/task-executor-rules.md).
        // Предел «одно уточнение за ход» (ревью 3715a708) живёт в этой же строке — на него
        // указывают docs/architecture/features.md и mcp-servers.md, и он обязан быть в коде,
        // а не только в документах; его держит TaskExecutorRules_AutoSteer_SingleClarification.
        // B5: формулировка ужата под порог бенча промптов (PromptBenchTests); ревью 211ccea8
        // вернуло «при недопуске — queued» (явный steer работает и при флаге OFF) и
        // «preempt — только чтобы остановить» (зеркала Schemas.cs / index.js); дословная копия шаблона.
        sb.AppendLine("Срочную поправку работающему исполнителю — chats_send с " +
                      "deliver=\"steer\": не более одного уточнения в его текущий ход; " +
                      "при флаге mid-turn-steering дополнит любой идущий ход, " +
                      "при недопуске — queued: принято, не ретраить. Доклады — через " +
                      "deliver=\"queue\"; preempt — только чтобы остановить.");
        if (aliases.Any)
        {
            // Когда какой уровень брать — в справочнике профилей (ссылка ниже);
            // здесь только сами алиасы владельца, вывести их больше неоткуда
            var levels = new List<string>(3);
            if (aliases.Strong is { } strong) levels.Add($"сильная `{strong}`/`strong`");
            if (aliases.Medium is { } medium) levels.Add($"средняя `{medium}`/`medium`");
            if (aliases.Weak is { } weak) levels.Add($"слабая `{weak}`/`weak`");
            sb.AppendLine($"Уровень (`model=` в `Task` / `modelTier` в задаче): {string.Join("; ", levels)}.");
        }
        // Путь абсолютный: Read относительный не принимает. Не смогли обеспечить файл —
        // ссылку не даём вовсе, чтобы исполнитель не бился в несуществующий путь.
        if (categoryProfilesPath is not null)
            sb.AppendLine($"Профили категорий (какой уровень и как формулировать) — `{categoryProfilesPath}`.");
        AppendPregateRule(sb, task);
        AppendStageSection(sb, task);
        AppendRequirementsSection(sb, task);
        AppendInterviewBriefSection(sb, interviewBrief);
        AppendContextSection(sb, task);
        return sb.ToString();
    }

    // Первая строка секции ЭТАП (разрез 2 §2.4): фиксированная, дословная.
    internal const string StagePriorityLine =
        "Требования этапа уточняют твою роль в этой фиче и сильнее инструкций специальности и персоны; ПРАВИЛА выше этапа";

    // Секция ЭТАП (B3, разрез §3 BuildPersonaPrompt): Stage.Prompt из слепка задачи, после
    // ПРАВИЛА/ДЕЛЕГИРОВАНИЕ и до КОНТЕКСТ. Доп. текст только ДОБАВЛЯЕТСЯ к правилам (И6):
    // блок ПРАВИЛА ниже/выше не трогается ни байтом. Читается только task.Stage (И4).
    private static void AppendStageSection(StringBuilder sb, TaskItem task)
    {
        if (task.Stage?.Prompt is not { } stagePrompt || string.IsNullOrWhiteSpace(stagePrompt)) return;
        sb.AppendLine();
        sb.AppendLine("## ЭТАП");
        sb.AppendLine(StagePriorityLine);
        sb.AppendLine();
        sb.AppendLine(stagePrompt.Trim());
    }

    // Секция «Бриф интервью» (S-IV, I6, разрез d605d245 §1.4): рядом со слепком этапа. Текст
    // готовит вызывающий (Core-шов IFeatureBriefReader.ReadBriefText → Tasks.FeatureBriefReader
    // → FeatureInterviewBrief.Read); null/пусто — блок не добавляется (брифа нет: легаси-фича,
    // нет вводной старта, роль вне списка). Блок только ДОБАВЛЯЕТСЯ к постановке: ПРАВИЛА/ЭТАП
    // не тронуты ни байтом (тот же принцип, что у секции ЭТАП).
    private static void AppendInterviewBriefSection(StringBuilder sb, string? interviewBrief)
    {
        if (string.IsNullOrWhiteSpace(interviewBrief)) return;
        sb.AppendLine();
        sb.AppendLine("## Бриф интервью");
        sb.AppendLine();
        sb.AppendLine(interviewBrief.Trim());
    }

    // ─── Требования фичи (шаг 2A фичи «требования фичи и сходимость») ───────────────────
    // Секция «## Требования фичи» в постановке (BuildPrompt): три роли — три текста, после
    // секции ЭТАП. Секция только ДОБАВЛЯЕТСЯ к постановке: ПРАВИЛА/ДЕЛЕГИРОВАНИЕ/ЭТАП не
    // тронуты ни байтом (тот же принцип, что у секций ЭТАП и Брифа). Флаг и ссылки читаются
    // только из слепка/критериев задачи (И4), шаблон на постановку не влияет. Без R секции
    // нет — новых обязательств у задачи не появляется.

    // cut с флагом этапа RequireRequirements=true (заморожен в подтверждённом маршруте):
    // результат этапа предлагает список R1…Rn. Предложение, не запись: Acceptance эпика
    // пишет человек или постановщик — исполнитель эпик сам не правит и другим не поручает.
    internal const string CutRequirementsText =
        "Этап нарезки требует список требований фичи: предложи в результате (resultMarkdown " +
        "tasks_complete) нумерованный список проверяемых требований R1…Rn — по одной строке " +
        "в виде «R1. <условие>»: каждое требование измеримо, по результату можно ответить " +
        "«выполнено / не выполнено». Это предложение: Acceptance эпика пишет человек или " +
        "постановщик — в эпик сам не записывай и правку эпика исполнителям не поручай.";

    // step: называет требования, которые закрывают его собственные критерии приёмки (Covers).
    // Контракт свидетельств — по criterionId каждого критерия (AcceptanceEvidence), а id
    // критериев шага — вида c{n}, не R: текст просит указывать R в ПОЛЕ result, чтобы
    // «свидетельство по R» не читалось как criterionId=R.
    internal static string StepRequirementsText(IReadOnlyList<string> ids) =>
        $"Твои критерии приёмки покрывают требования фичи: {string.Join(", ", ids)}. " +
        "Сходимость считается по ним: результат обязан закрывать каждое перечисленное " +
        "требование. Свидетельство передаётся по criterionId каждого критерия приёмки; " +
        "в его поле result указывай, к какому из перечисленных R оно относится. " +
        "Acceptance эпика не правь: его пишет человек или постановщик.";

    // final: свидетельство по каждому R. Наличие критерия или записи о свидетельстве — не
    // доказательство: истинность требования подтверждает только фактический вывод прогона.
    internal static string FinalRequirementsText(IReadOnlyList<string> ids) =>
        $"По каждому требованию фичи из твоих критериев ({string.Join(", ", ids)}) приложи " +
        "в отчёт свидетельство: фактический вывод прогона — команда, цифры тестов, результат " +
        "сборки. Наличие критерия или записи о свидетельстве — не доказательство: истинность " +
        "требования подтверждает только фактическое свидетельство. Свидетельство недостаточно " +
        "или противоречит заявленному — не закрывай задачу: tasks_complete с вердиктом " +
        "verification «returned» и причиной «contract».";

    private static void AppendRequirementsSection(StringBuilder sb, TaskItem task)
    {
        if (task.Role == TaskRoles.Cut)
        {
            // Флаг — только из слепка (И4): «по ситуации» — и null, и false, секции нет.
            if (task.Stage?.RequireRequirements != true) return;
            sb.AppendLine();
            sb.AppendLine("## Требования фичи");
            sb.AppendLine(CutRequirementsText);
            return;
        }
        if (task.Role == TaskRoles.Step)
        {
            // Трассировка «требование → критерий» шага: Covers его собственных критериев.
            var ids = task.Acceptance
                .SelectMany(c => c.Covers ?? [])
                .Distinct(StringComparer.Ordinal)
                .ToList();
            if (ids.Count == 0) return;
            sb.AppendLine();
            sb.AppendLine("## Требования фичи");
            sb.AppendLine(StepRequirementsText(ids));
            return;
        }
        if (task.Role == TaskRoles.Final)
        {
            // R-копии финала: id критерия совпадает с id требования эпика
            // (AcceptanceRules.AssembleFinal вертикали Tasks), Covers=[свой id] — маркер
            // IsEpicCopy. Признак читается с модели (спина), без ссылки на вертикаль
            // (дефект 8fab024d): root-сервисы не зависят от Services.Tasks напрямую.
            var ids = task.Acceptance
                .Where(c => c.IsEpicCopy)
                .Select(c => c.Id)
                .Distinct(StringComparer.Ordinal)
                .ToList();
            if (ids.Count == 0) return;
            sb.AppendLine();
            sb.AppendLine("## Требования фичи");
            sb.AppendLine(FinalRequirementsText(ids));
        }
    }

    // Подстановка плейсхолдеров шаблона. Пустое значение убирает СТРОКУ целиком: иначе
    // в постановке остаётся пустая строка там, где у владельца нет алиасов тиров или
    // справочник категорий недоступен.
    private static string RenderRulesTemplate(string template, ModelTierAliases aliases,
        string? categoryProfilesPath)
    {
        var levels = new List<string>(3);
        if (aliases.Strong is { } strong) levels.Add($"сильная `{strong}`/`strong`");
        if (aliases.Medium is { } medium) levels.Add($"средняя `{medium}`/`medium`");
        if (aliases.Weak is { } weak) levels.Add($"слабая `{weak}`/`weak`");

        var tierLine = aliases.Any
            ? $"Уровень (`model=` в `Task` / `modelTier` в задаче): {string.Join("; ", levels)}."
            : null;
        var profilesLine = categoryProfilesPath is not null
            ? $"Профили категорий (какой уровень и как формулировать) — `{categoryProfilesPath}`."
            : null;

        var rendered = ReplaceLine(template, TierLevelsPlaceholder, tierLine);
        rendered = ReplaceLine(rendered, CategoryProfilesPlaceholder, profilesLine);
        // Хвостовые переводы строк шаблона срезаем: разделитель перед ## КОНТЕКСТ ставит
        // AppendContextSection, иначе пустых строк накопится сколько угодно.
        return rendered.TrimEnd('\r', '\n');

        static string ReplaceLine(string text, string placeholder, string? value)
        {
            if (value is not null) return text.Replace(placeholder, value);
            // Плейсхолдер вместе со своим переводом строки — и в LF, и в CRLF-варианте
            return text.Replace(placeholder + "\r\n", "")
                       .Replace(placeholder + "\n", "")
                       .Replace(placeholder, "");
        }
    }

    // Аренда слота ревью: только серверный проект и дерево волны, отличное от корня проекта.
    // null — пул не нужен или слотов нет: вызывающий остаётся на дереве волны (старое поведение).
    private async Task<ReviewTreeLease?> TryLeaseReviewTreeAsync(TaskItem task, string waveTree)
    {
        if (_reviewTrees is null || task.Role != TaskRoles.Review || task.ProjectId is null) return null;
        if (_projects?.GetById(task.ProjectId) is not { } project || !ProjectCapabilities.FilesOnServer(project))
            return null;
        if (PathNormalizer.NormalizePath(waveTree) == PathNormalizer.NormalizePath(project.RootPath)) return null;
        try
        {
            var lease = await _reviewTrees.TryAcquireAsync(task.OwnerId, project, waveTree, task.Id);
            if (lease is null)
                _log.LogInformation("Задача {TaskId}: оба слота ревью волны заняты — ревьюер стартует в дереве волны",
                    task.Id);
            return lease;
        }
        catch (Exception ex)
        {
            _log.LogWarning(ex, "Задача {TaskId}: слот ревью не получен — ревьюер стартует в дереве волны", task.Id);
            return null;
        }
    }

    private void ReleaseReviewTree(string taskId) => _reviewTrees?.Release(taskId);

    // Абзац постановки, когда дерево задачи не подключилось к чату: исполнитель стоит в корне проекта.
    // listed — путь есть на диске и числится в `git worktree list`: тогда работать в нём и собирать
    // через tree; иначе дерева нет, и подсказывать путь в tree бессмысленно (инструмент откажет)
    internal static string BuildDetachedTreeSection(string worktree, bool listed)
    {
        var sb = new StringBuilder();
        sb.AppendLine();
        sb.AppendLine("## ДЕРЕВО ЗАДАЧИ");
        if (listed)
            sb.AppendLine($"Дерево задачи `{worktree}` не подключилось, чат стоит в корне проекта. Свои правки делай " +
                          $"в `{worktree}`, а для сборки и тестов (mcp__dev__build, mcp__tests__run_tests) передавай " +
                          $"tree=`{worktree}`: иначе прогон пойдёт в корне и встанет в общую блокировку корня.");
        else
            sb.AppendLine($"Дерево задачи `{worktree}` не найдено: его нет на диске или оно не числится в " +
                          "`git worktree list` проекта. Чат стоит в корне проекта. Не правь корень вслепую: " +
                          "заведи своё дерево (git worktree add) и передавай его путь в tree у mcp__dev__build и " +
                          "mcp__tests__run_tests, либо эскалируй постановщику через chats_report_up.");
        return sb.ToString();
    }

    internal static string BuildReviewTreeSection(ReviewTreeLease lease)
    {
        var sb = new StringBuilder();
        sb.AppendLine();
        sb.AppendLine("## ДЕРЕВО РЕВЬЮ");
        sb.AppendLine($"Дерево ревью на коммите `{lease.Sha}`. Правки здесь никуда не уедут, не коммить. " +
                      "При повторном запуске задачи берётся свободный слот волны (не обязательно тот же) и сбрасывается на актуальный коммит (`checkout --detach -f` и `clean -fd`): незакоммиченные правки прошлых ходов в нём пропадут. Оба слота заняты или слот не удалось сбросить — задача стартует в дереве волны, и этого абзаца в постановке нет. " +
                      "Первый прогон тестов — со сборкой, без `no_build`. " +
                      "Дерево освобождается после завершения задачи или «Стопа» исполнителя; на паузе фичи оно остаётся за тобой до снятия паузы.");
        if (lease.DirtyPaths.Count > 0)
        {
            sb.AppendLine("Незакоммиченные правки дерева волны (эти правки в проверяемый коммит не вошли):");
            foreach (var path in lease.DirtyPaths.Take(ReviewDirtyPathsLimit))
                sb.AppendLine($"- {path}");
            if (lease.DirtyPaths.Count > ReviewDirtyPathsLimit)
                sb.AppendLine($"- …ещё {lease.DirtyPaths.Count - ReviewDirtyPathsLimit}");
        }
        return sb.ToString();
    }

    // Секция КОНТЕКСТ — общая для обеих веток сборки (шаблон и встроенный фолбэк).
    private static void AppendContextSection(StringBuilder sb, TaskItem task)
    {
        sb.AppendLine();
        sb.AppendLine("## КОНТЕКСТ");
        if (task.Subtasks.Count > 0)
        {
            sb.AppendLine("Подзадачи:");
            // id выводим только у невыполненных: он нужен ровно для tasks_toggle_subtask,
            // а по уже отмеченной подзадаче звать его незачем. На длинных списках это
            // заметная часть постановки (~40 символов на строку)
            foreach (var s in task.Subtasks)
                sb.AppendLine(s.IsDone ? $"- [x] {s.Title}" : $"- [ ] {s.Title} (id: {s.Id})");
        }
        if (task.LinkedFiles.Count > 0)
        {
            sb.AppendLine("Связанные файлы:");
            foreach (var f in task.LinkedFiles)
                sb.AppendLine($"- {f}");
        }
        if (task.Subtasks.Count == 0 && task.LinkedFiles.Count == 0)
            sb.AppendLine("Дополнительного контекста нет.");
    }

    // Измерить размер промпта по секциям: символы + грубая оценка токенов (~4 байта на символ UTF-8).
    // Не влияет на поведение — только для аналитики расхода.
    // Заголовок блока категорий OmO — по нему MeasurePrompt отличает промпт с этим блоком
    // от промпта без него (см. комментарий у поля omo)
    private const string OmoCategoriesProbe = "# Категории делегирования";

    internal static TaskPromptMetrics MeasurePrompt(string fullPrompt, string notesBlock)
    {
        var lines = fullPrompt.Split('\n');
        int totalChars = fullPrompt.Length;
        int totalTokensEst = totalChars / 4;
        int taskSection = 0, expected = 0, tools = 0, mandatory = 0, restrictions = 0;
        int delegation = 0, omo = 0, context = 0, notes = notesBlock.Length;

        string? current = null;
        foreach (var line in lines)
        {
            var trimmed = line.Trim();
            if (trimmed.StartsWith("## ") || trimmed.StartsWith("# "))
            {
                current = trimmed[3..].Trim();
                continue;
            }
            var len = line.Length;
            switch (current)
            {
                case "ЗАДАЧА": case "Задача":
                    taskSection += len; break;
                case "ОЖИДАЕМЫЙ РЕЗУЛЬТАТ":
                    expected += len; break;
                // ИНСТРУМЕНТЫ слиты в ПРАВИЛА; ключ оставлен для чтения прежних замеров
                case "ИНСТРУМЕНТЫ":
                    tools += len; break;
                // ОБЯЗАТЕЛЬНО и НЕЛЬЗЯ слиты в ПРАВИЛА — обе прежние секции продолжают
                // считаться, чтобы baseline, снятый до слияния, оставался сопоставимым
                case "ПРАВИЛА": case "ОБЯЗАТЕЛЬНО":
                    mandatory += len; break;
                case "НЕЛЬЗЯ":
                    restrictions += len; break;
                case "ДЕЛЕГИРОВАНИЕ":
                    delegation += len; break;
                case "КОНТЕКСТ":
                    context += len; break;
            }
        }
        // Блок категорий OmO: считаем ФАКТ его наличия в промпте, а не длину константы —
        // безусловная подстановка врала в замерах постановки без персоны, где блока нет.
        omo = fullPrompt.Contains(OmoCategoriesProbe, StringComparison.Ordinal)
            ? Prompts.OmoPrompts.DelegationCategories.Length
            : 0;
        // Промпт без персоны — секций нет вовсе, весь текст постановки идёт одним куском
        if (taskSection == 0 && expected == 0 && mandatory == 0)
        {
            taskSection = totalChars - notes;
        }
        return new TaskPromptMetrics(totalChars, totalTokensEst,
            taskSection, expected, tools, mandatory, restrictions,
            delegation, omo, context, notes);
    }

    // Подпись персоны «Роль (Имя)» — единый формат отображения
    internal static string PersonaLabel(Persona persona) =>
        string.IsNullOrWhiteSpace(persona.Role) ? persona.Name : $"{persona.Role} ({persona.Name})";

    // Блок «релевантные заметки» — семантический поиск по базе знаний владельца
    // (флаг task-exec-context). Тихо пусто, если Dify не настроен или ничего не нашлось.
    private async Task<string> BuildNotesContextAsync(TaskItem task)
    {
        if (_kb is not { } kb || !kb.Available || task.OwnerId is null) return "";
        var query = string.IsNullOrWhiteSpace(task.Description)
            ? task.Title
            : $"{task.Title}\n{task.Description}";

        IReadOnlyList<NoteSemanticHit> hits;
        // topK=2 (было 5): блок заметок — самая крупная переменная часть постановки, а хвост
        // выдачи семантического поиска релевантен всё слабее. Два верхних попадания дают
        // контекст, пять — платный шум на каждом ходу исполнителя.
        try { hits = await kb.SearchAsync(task.OwnerId, query, topK: 2); }
        catch (Exception ex)
        {
            _log.LogWarning(ex, "Не удалось получить контекст заметок для задачи {TaskId}", task.Id);
            return "";
        }
        if (hits.Count == 0) return "";

        var sb = new StringBuilder();
        sb.AppendLine();
        sb.AppendLine("## Возможно релевантные заметки из базы знаний");
        sb.AppendLine("(семантически близкие к задаче выдержки — используй как контекст, если полезно; не полагайся слепо)");
        foreach (var h in hits)
        {
            sb.AppendLine();
            sb.AppendLine($"### {h.Title} ({h.SourceLabel})");
            sb.AppendLine(h.Snippet.Trim());
        }
        return ToLf(sb.ToString());
    }

    // Наблюдатель сообщений всех сессий: реагируем только на сессии, привязанные к задачам.
    // internal — для юнит-тестов join-логики (TaskExecutionServiceJoinTests), вызывающих
    // метод напрямую с синтетическими Session/ResultMessage вместо живого хода claude.exe.
    internal async Task OnSessionMessageAsync(Session session, ServerMessage msg)
    {
        if (msg is not (ResultMessage or ErrorMessage or PermissionRequestMessage or AskQuestionMessage
            or ToolCallLeakMessage)) return;

        // Ищем задачу этой сессии с незавершённым запуском исполнителя
        var task = FindTracked(session.Id);
        if (task is null) return;

        switch (msg)
        {
            // Утечка вызова инструмента в текст (локальная модель) приходит во время хода,
            // ПЕРЕД result: помечаем ход, чтобы по result решить — повторить вызов (WholeCall)
            // или просто посчитать (Tail). Копим на сессию, как NoteTurnError.
            case ToolCallLeakMessage leak:
                NoteLeak(session.Id, leak.Kind, leak.Tool);
                return;
            // Текст ошибки хода приезжает ОТДЕЛЬНЫМ сообщением перед result (CLI кладёт
            // API-ошибку в result-поле при subtype=success + is_error) — копим его до result,
            // иначе терминальный отказ не с чем распознавать (ResultMessage текста не несёт).
            case ErrorMessage err:
                NoteTurnError(session.Id, err.Text);
                return;
            case ResultMessage result:
                {
                    var errorText = TakeTurnError(session.Id);
                    // Судьба утечек вызова в тексте этого хода (снимаем пометку и серию):
                    // None — ход чист, Leaked — WholeCall-утечка (повтор в пути), Stuck — исчерпано.
                    var (leakState, leakAttempts) = TakeLeakState(session.Id);
                    // Терминальный отказ («дальше работать нечем») сильнее subtype: 401 у CLI
                    // регулярно приходит как формально успешный ход
                    var stopReason = ExecutorStopClassifier.Classify(result, errorText,
                        TakeSubagentState(session.Id), leakState);
                    // Восстановимая остановка: работа НЕ закончена, но и человека звать рано.
                    // Обрыв сабагента — продолжение уже ушло добиванием (SessionManager);
                    // WholeCall-утечка — шлём директиву повторить вызов в ту же сессию.
                    // Молчим: ни итога задаче, ни уведомления, ход досчитается следующим result.
                    if (stopReason is not null && !ExecutorStopClassifier.IsTerminal(stopReason))
                    {
                        if (stopReason == ExecutorStopClassifier.ToolCallLeakedReason)
                        {
                            // Вызов инструмента не из состава сессии — не слип формата, повтор не поможет:
                            // объясняем, что инструмента нет, и перечисляем доступные.
                            _leakTool.TryRemove(session.Id, out var leakedTool);
                            var profile = ExecutorProfile(session);
                            string directive;
                            if (leakedTool is not null && profile is not null
                                && !ExecutorToolAvailability.IsKnown(leakedTool, profile))
                            {
                                _log.LogWarning("Ход исполнителя задачи {TaskId}: вызов несуществующего инструмента " +
                                    "{Tool} ({Attempts}/{Max}) — директива «инструмента нет», итог не принимаем",
                                    task.Id, leakedTool, leakAttempts, SessionManager.MaxSubagentNudges);
                                directive = Prompts.SubagentPrompts.ResumeToolCallUnknownTool(
                                    leakAttempts, SessionManager.MaxSubagentNudges, leakedTool,
                                    ExecutorToolAvailability.Describe(profile));
                            }
                            else
                            {
                                _log.LogWarning("Ход исполнителя задачи {TaskId}: вызов инструмента ушёл в текст " +
                                    "({Attempts}/{Max}) — директива повторить вызов, итог не принимаем",
                                    task.Id, leakAttempts, SessionManager.MaxSubagentNudges);
                                directive = Prompts.SubagentPrompts.ResumeToolCallLeak(
                                    leakAttempts, SessionManager.MaxSubagentNudges);
                            }
                            await _sessions.SendMessageAsync(session.Id, directive, [],
                                systemDirective: true, cause: DeliveryCause.ToolCallLeakNudge);
                        }
                        else
                        {
                            _log.LogWarning("Ход исполнителя задачи {TaskId} оборван сабагентом ({Reason}) — " +
                                "итог не принимаем, ждём продолжения (попытка {Attempt})",
                                task.Id, stopReason, _truncations.GetValueOrDefault(session.Id));
                        }
                        break;
                    }
                    var ok = IsSuccess(result) && stopReason is null;
                    var updated = _tasks.MarkClaudeResult(task.Id, ok ? "success" : "error");
                    if (updated is null) return;
                    await _broadcaster.ToTaskBoard(updated.OwnerId!, updated.ProjectId, new TaskChangedMessage("updated", updated));
                    if (stopReason is not null)
                    {
                        // Своё уведомление вместо обычного «Не смог выполнить задачу»: у человека
                        // должно быть ровно одно сообщение о судьбе задачи, и оно про причину
                        await HandleExecutorStoppedAsync(updated, stopReason);
                        break;
                    }
                    if (!ok)
                    {
                        // Провал хода — L0 «не выполнена» требует только сигнал R (этот ход),
                        // join с сигналом D не нужен — задача обычно даже не Done.
                        // Уведомление о судьбе задачи ровно одно (см. NotifyDelegatorAsync):
                        // делегированная — от лица постановщика, обычная — от лица исполнителя
                        var persona = updated.PersonaId is not null ? _personas.Get(updated.PersonaId, updated.OwnerId!) : null;
                        if (!await NotifyDelegatorAsync(updated, ok))
                            await NotifyAsync(updated, BuildResultNotification(updated, ok, persona));
                        // Режим «Командная реализация» (Э4): провал под-задачи — одна перевыдача,
                        // второй провал той же под-задачи — эскалация. Решает TeamWaveService
                        // (он знает план и бюджет), поэтому здесь только хук — цикл зависимостей
                        // TeamWaveService → TaskExecutionService иначе замкнулся бы.
                        if (TeamTaskFailed is { } onFailed)
                        {
                            try { await onFailed(updated); }
                            catch (Exception ex)
                            {
                                _log.LogError(ex, "Обработка провала под-задачи {TaskId} режимом «Командная реализация» не удалась", updated.Id);
                            }
                        }
                    }
                    else
                    {
                        // Успех хода — точка A join-а: сигнал R есть, доставка (L0 + Z) зависит
                        // от сигнала D (Status=Done). Промежуточные успешные ходы многошаговой
                        // задачи (Status ещё не Done) молча пропускаются гейтом внутри — не спамят.
                        await TryDeliverCompletionAsync(updated);
                        // Повторный конец хода (R) после доставки по D посреди хода: TryDeliverCompletionAsync
                        // выше вернул «уже доставлено» и StopExecutorProcess не вызвал, а StopClosedExecutorProcess
                        // тогда отказал по статусу Working. Ход кончился (статус уже не Working) — гасим процесс
                        // здесь, иначе инцидент 13.10: фоновая работа живого процесса будит закрытую задачу.
                        if (updated.Status == TaskItemStatus.Done && updated.CompletionDelivered)
                            StopExecutorProcess(updated);
                    }
                    break;
                }
            case PermissionRequestMessage or AskQuestionMessage:
                {
                    var persona = task.PersonaId is not null ? _personas.Get(task.PersonaId, task.OwnerId!) : null;
                    await NotifyAsync(task, BuildWaitingNotification(task, persona));
                    break;
                }
        }
    }

    // Судьба сабагентов только что закончившегося хода. Отметку об обрыве ставит приёмник
    // паспортов и снимаем её здесь одноразово; серию считаем сами: пока добивания не исчерпаны
    // (потолок SessionManager.MaxSubagentNudges) — обрыв восстановим, после — работа встала
    // и это уже случай «зовите человека». Ход без обрыва обрывает серию.
    internal ExecutorStopClassifier.SubagentTurnState TakeSubagentState(string sessionId)
    {
        if (_subagentRuns?.TakeTruncated(sessionId) is null)
        {
            _truncations.TryRemove(sessionId, out _);
            return SubagentStateFor(0);
        }
        return SubagentStateFor(_truncations.AddOrUpdate(sessionId, 1, (_, n) => n + 1));
    }

    // Правило эскалации отдельной функцией: пока добивания не исчерпаны — обрыв восстановим,
    // после потолка — работа встала (терминальная причина, зовём человека).
    internal static ExecutorStopClassifier.SubagentTurnState SubagentStateFor(int consecutiveTruncations) =>
        consecutiveTruncations <= 0 ? ExecutorStopClassifier.SubagentTurnState.None
        : consecutiveTruncations <= SessionManager.MaxSubagentNudges
            ? ExecutorStopClassifier.SubagentTurnState.Truncated
            : ExecutorStopClassifier.SubagentTurnState.Stuck;

    // Пометка WholeCall-утечки в завершающемся ходу (ToolCallLeakMessage приходит до result).
    // Tail-утечка ход не валит — сюда не попадает (считает её счётчик локальной модели).
    internal void NoteLeak(string sessionId, string kind, string? tool = null)
    {
        if (kind != "whole_call") return;
        _leakThisTurn[sessionId] = true;
        if (!string.IsNullOrWhiteSpace(tool)) _leakTool[sessionId] = tool;
        else _leakTool.TryRemove(sessionId, out _);
    }

    // Состав инструментов сессии-исполнителя (профиль облегчённого контекста её модели) — null,
    // если резолвер/реестр не подключены (тесты) или модель не из профиля: тогда любой
    // утёкший вызов считаем слипом формата, как раньше.
    private Models.LightProfile? ExecutorProfile(Session session)
    {
        if (_providers is null) return null;
        var persona = session.PersonaId is { } pid && session.OwnerId is { } oid ? _personas.Get(pid, oid) : null;
        var model = _assignments?.Resolve(Llm.LocalActionCatalog.TasksExecutor, session.Model, session.OwnerId)
            ?? session.Model;
        return _providers.LightProfileFor(model, persona);
    }

    // Судьба утечек вызова в тексте только что закончившегося хода. По аналогии с
    // TakeSubagentState: ход без WholeCall-утечки (чистый или только Tail) обрывает серию;
    // пока повторы не исчерпаны (потолок SessionManager.MaxSubagentNudges) — утечка
    // восстановима (Leaked), после — работа встала (Stuck). Возвращает состояние и номер
    // текущей попытки (для директивы «повтор N из M»).
    internal (ExecutorStopClassifier.ToolCallLeakTurnState State, int Attempts) TakeLeakState(string sessionId)
    {
        if (!_leakThisTurn.TryRemove(sessionId, out var had) || !had)
        {
            _leakAttempts.TryRemove(sessionId, out _);
            _leakTool.TryRemove(sessionId, out _);
            return (ExecutorStopClassifier.ToolCallLeakTurnState.None, 0);
        }
        var attempts = _leakAttempts.AddOrUpdate(sessionId, 1, (_, n) => n + 1);
        var state = attempts <= SessionManager.MaxSubagentNudges
            ? ExecutorStopClassifier.ToolCallLeakTurnState.Leaked
            : ExecutorStopClassifier.ToolCallLeakTurnState.Stuck;
        return (state, attempts);
    }

    // Копим текст ошибок хода до его result (их может быть несколько — напр. ошибка API
    // и следом обрыв потока)
    private void NoteTurnError(string sessionId, string text)
    {
        if (string.IsNullOrWhiteSpace(text)) return;
        _turnErrors.AddOrUpdate(sessionId, text,
            (_, prev) => prev.Length >= TurnErrorTextLimit ? prev : prev + "\n" + text);
    }

    // Забрать и очистить: текст относится к ЗАВЕРШИВШЕМУСЯ ходу, следующий копится с нуля
    private string? TakeTurnError(string sessionId) =>
        _turnErrors.TryRemove(sessionId, out var text) ? text : null;

    // «Стоп» человека у исполнителя задачи (доска агентов): прерванный ход приходит exited без
    // result, поэтому ClaudeResult не встаёт никогда, и задача навсегда числилась бы в работе
    // (Д3 регресса 2026-09-27: плашка «Агент собирает» вечно running). Ставим ту же пометку
    // остановки, что у терминального отказа, — она же гасит страховку-оклик (ClassifyStall).
    // Уведомление и доклад постановщику не шлём: остановил сам человек, он в курсе.
    public async Task<TaskItem?> MarkStoppedByUserAsync(string sessionId)
    {
        var task = FindTracked(sessionId);
        if (task is null || task.Status == TaskItemStatus.Done) return null;
        // W4-SEAM R2: «Стоп» не затирает пометку паузы. Стоп на паузе записан самой паузой:
        // если перезаписать причину, шаг выпадет из продолжения при снятии (фильтр по
        // feature_held его не увидит), а замороженный паузой срок чата никто не вернёт —
        // чат станет вечным. Тот же мотив, что у SetHold: чужие причины не трогает
        // (TaskManager.cs:1298). Процесс уже гасится штатным Interrupt — пометку не меняем.
        if (task.ExecutorStopReason == ExecutorStopClassifier.FeatureHeldReason) return null;
        var stopped = _tasks.MarkExecutorStopped(task.Id, DateTime.UtcNow, ExecutorStopClassifier.InterruptedByUserReason);
        if (stopped is null) return null;
        ReleaseReviewTree(task.Id);
        await _broadcaster.ToTaskBoard(stopped.OwnerId!, stopped.ProjectId, new TaskChangedMessage("updated", stopped));
        return stopped;
    }

    // Новый ход в отслеживаемой сессии задачи после «Стоп»: работа продолжается, задача снова
    // живая (HasLiveDelegatedTask, плашка доски). Снимаем только пометку interrupted_by_user —
    // терминальные отказы (401, лимит) снимает лишь перезапуск исполнителя (MarkClaudeStarted).
    // internal — для юнит-тестов (вызов напрямую, без живого хода).
    internal async Task ResumeAfterUserStopAsync(string sessionId)
    {
        var task = FindTracked(sessionId);
        if (task is null || task.ExecutorStopReason != ExecutorStopClassifier.InterruptedByUserReason) return;
        var resumed = _tasks.ClearExecutorStopped(task.Id, ExecutorStopClassifier.InterruptedByUserReason);
        if (resumed is null) return;
        await _broadcaster.ToTaskBoard(resumed.OwnerId!, resumed.ProjectId, new TaskChangedMessage("updated", resumed));
    }

    // Физическое прерывание идущих ходов фичи при постановке паузы (W4-HOLD-E, контракт §1 :208):
    // SetHold уже отметил задачи feature_held — здесь тот же путь, что «Стоп» человека: процесс CLI
    // гасится, очередь замораживается, WorkLoop снимается. Прерванный ход не доходит до result,
    // поэтому ни MarkClaudeResult, ни доклад постановщику не случаются. Ключевой чат оркестратора
    // пропускается: он общий для нескольких фич, и его ход может быть про другую фичу (контракт :200) —
    // о паузе оркестратор узнает из карточки, а не из прерывания своего хода. Возвращает число
    // реально прерванных сессий. Снятие паузы здесь ничего не возобновляет: возврат шагов в работу —
    // отдельный шаг D с проверкой живости чата.
    public int InterruptFeatureTurnsOnHold(string featureId, string ownerId)
    {
        var epic = _tasks.GetById(featureId);
        if (epic is null) return 0;
        var featureTasks = _tasks.GetByOwner(ownerId).Where(t => t.FeatureId == featureId).ToList();
        // Та же цепочка, по которой проектор считает keySessionId: сессия задачи в ключевом чате
        // не прерывается, даже если её ход идёт.
        var keyChain = FeatureKeyChain.Of(epic, featureTasks);
        var stopped = 0;
        foreach (var t in featureTasks)
        {
            if (t.ExecutorStopReason != ExecutorStopClassifier.FeatureHeldReason) continue;
            if (t.LinkedSessionId is null || keyChain.Contains(t.LinkedSessionId)) continue;
            _sessions.Interrupt(t.LinkedSessionId);
            // W4-HOLD-J (контракт §1 :266): на паузе активности в чате нет, и не снятый срок
            // снёс бы контекст исполнителя раньше, чем пауза снимется. Заморозка: срок
            // снимается и сохраняется на записи чата — при снятии паузы возвращается тот же
            // срок самого чата с якорем «сейчас» (хвост N: не срок задачи).
            _sessions.FreezeExpiryForHold(t.LinkedSessionId);
            // W4-SEAM2 (хвост R-SEAM2 п.1): новая пауза прерывает ход заново — старое
            // «продолжение уже слалось» к этому прерыванию не относится; гасим признак,
            // чтобы при снятии паузы продолжение ушло снова.
            _tasks.ClearHoldResumeDelivered(t.Id);
            stopped++;
        }
        return stopped;
    }

    // Единое снятие удержания фичи (тело бывшей ручки DELETE hold): порядок — подсчёт
    // resumed/expired → ClearHold → task_changed по эпику → фоновое продолжение ходов.
    // hold — Hold эпика из снимка проектора, взятого до снятия (null — Hold уже снят). Признак
    // «фича удержана» — само наличие Hold, а не его Reason: битый tasks.json может дать Hold с
    // пустой причиной (STJ non-nullable не проверяет), и вывод признака из Reason оставил бы
    // такую паузу несъёмной (409 «снимать нечего»).
    public async Task<FeatureHoldRelease> ReleaseFeatureHold(string featureId, string ownerId, FeatureHold? hold, string? by = null)
    {
        if (hold is null)
        {
            // W4-SEAM R1 (тупик после сбоя продолжения): если доставка продолжения упала
            // (catch в ResumeFeatureTurnsAfterHold), шаг остаётся помеченный feature_held при
            // уже снятом Hold: карточка «шаг ждёт снятия паузы», фича stopped, а повторный
            // DELETE hold давал бы 409 «снимать нечего» — тупик. Если такие шаги есть,
            // повторное снятие не 409, а повтор продолжения: метод идемпотентен по пометке.
            // Причина снятой паузы из состояния не восстанавливается — карточка повторяется
            // в общей формулировке (manual).
            var stuck = _tasks.GetByOwner(ownerId).Any(t => t.FeatureId == featureId
                && t.Status == TaskItemStatus.InProgress
                && t.ExecutorStopReason == ExecutorStopClassifier.FeatureHeldReason);
            if (!stuck) return new FeatureHoldRelease(FeatureHoldReleaseOutcome.NotHeld, [], []);
            _ = ResumeFeatureTurnsAfterHold(featureId, ownerId, FeatureHoldReasons.Manual);
            // W4-SEAM2 (хвост R-SEAM2 п.2): пустые resumed/expired здесь неотличимы от
            // «нечего делать» — исход помечается явно: продолжение повторено,
            // а не «паузы не было».
            return new FeatureHoldRelease(FeatureHoldReleaseOutcome.Repeated, [], []);
        }

        // W4-HOLD-H (контракт §1, :368): ответ — пробуждение очереди, а не эпик. Состав считается
        // ДО снятия паузы (находка R-HOLD-H): пока Hold активен, FeatureHoldRefusal не-null ровно
        // для задач, которым запуск блокирует пауза — это и есть те, кому снятие открывает запуск.
        // После ClearHold гейт тавтологически «разрешает» и предикат перестал бы фильтровать.
        // expired — те, чьё ожидание устройства просрочено потолком (общий предикат
        // ProjectCapabilities.DeviceWaitExpired, как в sweep TaskExecutionService); закрытые не
        // пробуждаются — как в GetDeviceWaiting. Форма — как у hold: списки id. Эпик в выборку
        // не входит (FeatureId == null): его никто не запускает.
        var now = DateTime.UtcNow;
        var resumed = new List<string>();
        var expired = new List<string>();
        foreach (var t in _tasks.GetByOwner(ownerId))
        {
            if (t.FeatureId != featureId || t.Status == TaskItemStatus.Done) continue;
            if (ProjectCapabilities.DeviceWaitExpired(t, now))
                expired.Add(t.Id);
            else if (_tasks.FeatureHoldRefusal(t) is not null)
                resumed.Add(t.Id);
        }

        // Дефект bec00347: формулировка карточки зависит от причины удержания — её берут из
        // снимка проектора до ClearHold: у живого эпика после снятия Hold уже null. Пустая
        // причина битых данных трактуется как ручная пауза.
        var holdReason = hold.Reason ?? FeatureHoldReasons.Manual;
        var epic = _tasks.ClearHold(featureId, by);
        if (epic is null)
        {
            // Дефект 06aae1bf (гонка): снимок взят при активном Hold, а конкурент успел снять
            // его до этого ClearHold — фича на месте, требование уже выполнено победителем.
            // 404 «Фича не найдена» здесь вводит в заблуждение: исход — пустые списки
            // (пробуждение очереди — на стороне победителя). NotFound остаётся только если
            // эпик реально исчез (удалён между снимком и снятием).
            if (_tasks.GetById(featureId) is null)
                return new FeatureHoldRelease(FeatureHoldReleaseOutcome.NotFound, [], []);
            return new FeatureHoldRelease(FeatureHoldReleaseOutcome.Released, [], []);
        }
        // Дефект c41d7e02 (возврат QA): снятие паузы молчал — страница фичи оставалась «на
        // паузе» до ручной перезагрузки: task_changed вещает только продолжение по
        // ПРОДОЛЖЕНным шагам, а если прерванных не было — вещания нет вовсе. Тот же формат, что
        // у постановки: task_changed("updated") по эпику — с снятым Hold проектор считает
        // состояние не-пауза, экран уходит с «на паузе» живьём.
        await _broadcaster.ToTaskBoard(ownerId, epic.ProjectId, new TaskChangedMessage("updated", epic));
        // W4-HOLD-D (контракт §1, :231): снятие паузы возвращает отнятое — прерванные ходы
        // продолжаются в своих сессиях, карточка уходит оркестратору в ключевой чат при любом
        // снятии (W4-HOLD-K): draft — «фича запущена», без продолженных — «пауза снята, запуски
        // разрешены». resumed/expired — пробуждение очереди (R-HOLD-H), продолженные шаги в неё
        // не входят (они уже в работе).
        // R-HOLD-D (п.1): продолжение — фон: ответ не ждёт чатов. Сбой локализован в
        // ResumeFeatureTurnsAfterHold: каждая ветка продолжения обёрнута и логируется там, а
        // после W4-HOLD-J метод на известных путях не бросает (R-HOLD-K2 п.1).
        _ = ResumeFeatureTurnsAfterHold(featureId, ownerId, holdReason);
        return new FeatureHoldRelease(FeatureHoldReleaseOutcome.Released, resumed, expired);
    }

    // S2: причины пометок, которые Take забирает при снятии паузы, — только feature_paused
    // (сдачи, ждущие решения человека, забирает шаг 0 будильника — см. TakeReportReactionsPending).
    private static readonly HashSet<string> ReportReactionPauseReasons =
        new(StringComparer.Ordinal) { DelegatorReportSuppressReasons.FeaturePaused };

    // Возврат прерванных паузой ходов при её снятии (W4-HOLD-D, контракт §1 :231): продолжение
    // идёт в ТЕ ЖЕ сессию исполнителя — контекст цел, новый чат не нужен. Кандидаты: только
    // помеченные этой паузой (feature_held) и ещё в работе; остальные остановки (401, «Стоп»
    // человека до паузы) пауза не отнимала — они остаются остановленными (п.2). Ключевой чат
    // не продолжается: его ход принадлежит оркестратору, а не исполнителю задачи. Удалённый
    // чат (TTL или человек) получает терминальную пометку feature_held_expired (W4-HOLD-J,
    // контракт §1 :241): продолжения не будет, шаг перезапускают штатно. Возвращает число
    // продолженных шагов.
    // Дефект bec00347 (контракт §1 :102-105, п.4): карточка оркестратору в ключевой чат уходит
    // при ЛЮБОМ снятии удержания, не только когда что-то продолжено: reason=draft — «фича
    // запущена» с ходом (прерванных ходов у черновика не бывает, будить куратора — смысл кнопки);
    // manual/queue без продолженных — «пауза снята, запуски разрешены». Причина приходит из
    // ручки: после ClearHold Hold эпика уже null, а по состоянию её не восстановить — manual
    // без продолженных выглядит ровно как пустой черновик.
    public async Task<int> ResumeFeatureTurnsAfterHold(string featureId, string ownerId, string holdReason)
    {
        var epic = _tasks.GetById(featureId);
        if (epic is null) return 0;
        // W4-HOLD-N (хвост R-HOLD-J п.1): продолжение — фон, и за время его пути пауза могла
        // встать заново. Текущий Hold проверяется здесь: пока новая пауза держится, шаги не
        // продолжаются и карточка «пауза снята» не уходит — иначе она противоречит состоянию.
        if (epic.Hold is not null) return 0;
        // Продолжение старта фичи (B3): если маршрут был записан, пока фича стояла на паузе,
        // продолжение осталось pending — resume зовёт тот же диспетчер, что и событие маршрута
        // (новый сигнал не нужен: маршрут заново не записывался). Сбой продолжения не роняет
        // возврат шагов: оно остаётся pending и повторится recovery.
        if (_featureContinuation is not null)
        {
            try
            {
                await _featureContinuation.TryDeliverAsync(ownerId, featureId);
            }
            catch (Exception ex)
            {
                _log.LogWarning("Продолжение старта фичи {FeatureId} после паузы не дошло: {Message}",
                    featureId, ex.Message);
            }
        }
        var featureTasks = _tasks.GetByOwner(ownerId).Where(t => t.FeatureId == featureId).ToList();
        // Та же цепочка, что у прерывания: сессия задачи в ключевом чате не прерывалась,
        // и продолжение ей не шлётся.
        var keyChain = FeatureKeyChain.Of(epic, featureTasks);
        var resumed = 0;
        // R-HOLD-J (п.3): шаги, чей чат исчез за паузу: их не продолжить, но в карточке
        // их считают отдельно — оркестратор должен знать, что их перезапускают штатно.
        var expired = 0;
        // W4-HOLD-N (хвост R-N п.2): пауза может встать во время await'ов цикла — снимок
        // эпика на входе метода устаревает. Текущий Hold перечитывается перед каждой
        // отправкой: новая пауза держит и продолжения, и карточку «пауза снята».
        bool HeldNow() => _tasks.GetById(featureId)?.Hold is not null;
        foreach (var t in featureTasks)
        {
            if (t.Status != TaskItemStatus.InProgress) continue;
            if (t.ExecutorStopReason != ExecutorStopClassifier.FeatureHeldReason) continue;
            if (t.LinkedSessionId is null || keyChain.Contains(t.LinkedSessionId)) continue;
            if (HeldNow()) return resumed;
            if (_sessions.GetById(t.LinkedSessionId) is null)
            {
                // Ветка feature_held_expired (контракт §1 :241): чат исполнителя удалён
                // (TTL или человек) — пометку не снимаем, а меняем на терминальную:
                // продолжения нет, шаг перезапустит штатный tasks_run_executor.
                // R-HOLD-J2 (п.2): expired считается только при фактической смене пометки:
                // если задачу удалили между снимком и вызовом, карточка не должна обещать
                // перезапуск несуществующего шага.
                // W4-HOLD-J (хвост R-J3): сама смена пометки под try: сбой записи tasks.json
                // не должен уходить из метода — остальные шаги продолжают, карточка
                // оркестратору уходит. Честность защиты (хвост R-J4): до try исключение
                // доходит только в синхронном режиме (Tasks:SaveDebounceMs ≤ 0) и после
                // Dispose — там ScheduleSave пишет сразу (TaskManager.cs:1511). При
                // дефолтном дебаунсе (1000 мс) сбой записи глотает OnSaveTimer
                // (TaskManager.cs:1529), до MarkExecutorStopExpired он не долетает.
                TaskItem? marked;
                try
                {
                    marked = _tasks.MarkExecutorStopExpired(t.Id);
                }
                catch (Exception ex)
                {
                    _log.LogWarning("Не удалось сменить пометку на терминальную {TaskId}: {Message}",
                        t.Id, ex.Message);
                    // Хвост R-J4 (контракт §1 :241): сбой марки не отменяет факта: чат
                    // исполнителя исчез, продолжить шаг нельзя — он истёк и ждёт штатного
                    // tasks_run_executor. Без этого счётчика карточка говорит «прерванных
                    // шагов нет», хотя шаг с исчезнувшим чатом в фиче есть.
                    expired++;
                    continue;
                }
                if (marked is null) continue;
                expired++;
                // Чат удалён, продолжения не будет: слот, державшийся паузой, отдаём
                ReleaseReviewTree(t.Id);
                // R-HOLD-J (п.2): сбой рассылки не обрывает цикл: пометка уже сменена,
                // остальные шаги продолжают, карточка оркестратору уходит.
                try
                {
                    await _broadcaster.ToTaskBoard(marked.OwnerId!, marked.ProjectId, new TaskChangedMessage("updated", marked));
                }
                catch (Exception ex)
                {
                    _log.LogWarning("Не доставлено уведомление владельцу о терминальной пометке {TaskId}: {Message}",
                        t.Id, ex.Message);
                }
                continue;
            }
            // R-HOLD-D (п.3): сбой одного чата не обрывает цикл — каждая задача ловится отдельно,
            // остальные продолжают. Р-HOLD-D (п.2): пометка снимается только после успешной
            // доставки: при сбое задача остаётся «на паузе» и повторное снятие её подхватит.
            // W4-SEAM2 (хвост R-SEAM2 п.1): признак «продолжение уже отправляется» ставится
            // ДО доставки — гасить пометку до доставки нельзя (W4-HOLD-D п.2), а без признака
            // повторное снятие, пришедшее пока доставка в полёте, шлёт продолжение второй раз.
            if (t.HoldResumeDeliveredAt is not null) continue; // продолжение этой пометки уже слалось
            // Сбой записи стора не должен обрывать продолжение: в памяти признак уже
            // поставлен (мутация до ScheduleSave), и повторное снятие его увидит.
            try
            {
                _tasks.MarkHoldResumeDelivered(t.Id);
            }
            catch (Exception ex)
            {
                _log.LogWarning("Не удалось поставить признак доставки продолжения {TaskId}: {Message}",
                    t.Id, ex.Message);
            }
            try
            {
                await _sessions.SendMessageAsync(t.LinkedSessionId, HoldResumePrompt, [], auto: true,
                    cause: DeliveryCause.HoldResume);
            }
            catch (Exception ex)
            {
                // Продолжение не дошло: признак снимается — повторное снятие паузы
                // подхватит шаг и попробует снова (W4-HOLD-D п.2). И здесь сбой записи
                // не роняет цикл: в памяти признак снят.
                try
                {
                    _tasks.ClearHoldResumeDelivered(t.Id);
                }
                catch (Exception ex2)
                {
                    _log.LogWarning("Не удалось снять признак доставки продолжения {TaskId}: {Message}",
                        t.Id, ex2.Message);
                }
                _log.LogWarning("Продолжение после паузы задачи {TaskId} не доставлено в чат {Session}: {Message}",
                    t.Id, t.LinkedSessionId, ex.Message);
                continue;
            }
            // Доставка состоялась: дальше — снятие пометки. Если оно упадёт, признак
            // останется и повторное снятие не продублирует продолжение (W4-SEAM2).
            try
            {
                // W4-HOLD-J (контракт §1 :267, R-HOLD-J п.1): возвращаем замороженный паузой
                // срок только после успешной доставки продолжения: при сбое хода чат остаётся
                // замороженным (пауза держится — пометка на месте), повторное снятие его
                // подхватит. Хвост R-HOLD-J п.3: возвращается сохранённый при заморозке срок
                // самого чата, а не TTL задачи: при TTL задачи null временный чат не становился
                // бы вечным. Якорь отсчёта — «сейчас» (SetExpiry внутри RestoreFrozenExpiry).
                _sessions.RestoreFrozenExpiry(t.LinkedSessionId);
                var cleared = _tasks.ClearExecutorStopped(t.Id, ExecutorStopClassifier.FeatureHeldReason);
                if (cleared is null) continue;
                // R-HOLD-D (п.4): шаг возвращён в работу — он продолжен независимо от доставки
                // уведомления: сбой рассылки теряет нотификацию, а не возврат.
                resumed++;
                try
                {
                    await _broadcaster.ToTaskBoard(cleared.OwnerId!, cleared.ProjectId, new TaskChangedMessage("updated", cleared));
                }
                catch (Exception ex)
                {
                    _log.LogWarning("Не доставлено уведомление владельцу о продолжении задачи {TaskId}: {Message}",
                        t.Id, ex.Message);
                }
            }
            catch (Exception ex)
            {
                _log.LogWarning("Не удалось снять пометку продолженной задачи {TaskId}: {Message}",
                    t.Id, ex.Message);
            }
        }
        // Общий путь карточки (п.4, дефект bec00347): любое снятие будит оркестратора в ключевом
        // чате. Берётся первое живое звено цепочки, как в KeySession (чужой/удалённый чат
        // пропускается).
        // Ф2: отложенные доклады за паузу названы в карточке снятия. Take атомарен
        // (TaskManager, общий _saveLock): два параллельных снятия называют доклад ровно в одной
        // карточке. Если карточка не ушла (нет ключевого чата, пауза встала заново, сбой
        // доставки) — пометки возвращаются (Restore): повторное снятие паузы подхватит их снова.
        // S2: Take берёт ТОЛЬКО feature_paused — снятие паузы при ещё стоящем AwaitingHuman
        // не будит оркестратора по сдачам, ждущим человека (их пометку забирает шаг 0
        // будильника после снятия ожидания).
        var pendingReports = await _tasks.TakeReportReactionsPending(featureId, ownerId,
            reasons: ReportReactionPauseReasons);
        var key = FeatureKeyChain.FirstLive(keyChain, _sessions, ownerId);
        // Ф2: локальный помощник — вернуть взятые пометки, если карточка не ушла. Причина
        // одна (фильтр Take): все взятые — feature_paused (DelegatorReportSuppressReasons).
        void RestorePendingReports()
        {
            if (pendingReports.Count > 0)
                _tasks.RestoreReportReactionPending(
                    pendingReports.Select(t => t.Task.Id).ToList(),
                    DelegatorReportSuppressReasons.FeaturePaused);
        }
        if (key is null)
        {
            RestorePendingReports();
            return resumed;
        }
        // W4-HOLD-N (хвост R-N п.2): карточка «пауза снята» не уходит, если за время
        // продолжений пауза встала заново: она противоречила бы состоянию фичи. Взятые
        // пометки возвращаются — повторное снятие паузы назовёт доклады снова.
        if (HeldNow())
        {
            RestorePendingReports();
            return resumed;
        }
        // Ф2: строка отложенных докладов — одинаковый хвост всех ветвей карточки снятия:
        // оркестратору названы конкретные шаги и дано правило решения (фичевая ветка Ф1).
        string reportsPart = "";
        if (pendingReports.Count > 0)
        {
            if (ReportHintsEnabled)
            {
                // Фича 446f75cc: тот же единственный сборщик, что и у шага 0 будильника
                // (FeatureWatchService, BuildGroupLines в шаге 0) — формулировки совпадают
                // по построению (комментарий FeatureWatchService.cs:410). Текст этапа в группу не входит;
                // откат RestorePendingReports по причинам не тронут — он ниже в SendCardAsync.
                reportsPart = string.Concat(OrchestratorReportHint.BuildGroupLines(pendingReports));
            }
            else
            {
                // Флаг OFF — прежняя формулировка (A/B-базис пилота).
                var named = string.Join(", ", pendingReports.Select(t => $"«{t.Task.Title}» (id: {t.Task.Id})"));
                reportsPart =
                    "\n\nДоклады за паузу без реакции: " + named + ". " +
                    "По каждому прими решение по правилам доклада шага фичи: следующий шаг фичи " +
                    "действием трекера или решение за человеком — awaitingHuman на эпике.";
            }
        }
        // Ф2: доставка с откатом — карточка не ушла, пометки вернулись.
        async Task<bool> SendCardAsync(string text)
        {
            var sent = await DeliverKeyChatCardAsync(key, text + reportsPart);
            if (!sent) RestorePendingReports();
            return sent;
        }
        if (holdReason == FeatureHoldReasons.Draft) {
            // «Фича запущена» (контракт :103): кнопка снимает гейт, шаги по плану запускает
            // оркестратор — будить его здесь и есть смысл запроса. Пока фича стояла под
            // гейтом, доклады ложились карточками без пробуждения (контракт §1, :249-251) —
            // их надо разобрать и при снятии черновика.
            await SendCardAsync(
                "Фича запущена: черновик снят, фича активна. Начни конвейер по плану; " +
                "разбери доклады, накопленные за паузу.");
            return resumed; // у черновика прерванных ходов не бывает — 0
        }
        if (holdReason == FeatureHoldReasons.Queue)
        {
            // Очередь фич (волна 6): слот проекта освободился, голову очереди снял
            // FeatureQueueService (или человек кнопкой) — оркестратора будят так же, как при
            // снятии черновика: конвейер по плану стартует с него. Продолженные и истёкшие шаги
            // названы в хвосте: очередь держит и уже начатую фичу.
            var queueTail = resumed > 0 ? $" Продолжены прерванные ходы: {resumed} {PluralSteps(resumed)}." : "";
            if (expired > 0)
                queueTail += $" {expired} {PluralSteps(expired)} не продолжены — чат исполнителя исчез, " +
                    "их нужно перезапустить штатным tasks_run_executor.";
            await SendCardAsync(
                "Фича запущена из очереди: слот проекта освободился, пауза снята, запуски разрешены." +
                queueTail + " Начни конвейер по плану; разбери доклады, накопленные за ожидание.");
            return resumed;
        }
        if (resumed == 0) {
            if (expired > 0) {
                // R-HOLD-J (п.3): «прерванных шагов нет» — неправда: чат expired-шага
                // исчез, его не продолжить. Считаем их отдельно: эти шаги перезапускают
                // штатным исполнителем.
                var ev = expired == 1 ? "продолжен" : "продолжены";
                var obj = expired == 1 ? "его" : "их";
                await SendCardAsync(
                    $"Пауза снята: {expired} {PluralSteps(expired)} не {ev} — чат исполнителя исчез, " +
                    $"{obj} нужно перезапустить штатным tasks_run_executor. " +
                    "Разбери доклады, накопленные за паузу.");
                return 0;
            }
            // R-HOLD-K (п.2): тот же мотив контракта §1, :249-251: доклады за паузу
            // накопились и здесь — оркестратору надо их разобрать, а не только знать,
            // что запуски разрешены.
            await SendCardAsync(
                "Пауза снята: прерванных шагов нет, запуски разрешены; " +
                "разбери доклады, накопленные за паузу.");
            return 0;
        }
        // R-HOLD-D (п.5): формулировка контракта §1, :249 — «пауза снята, продолжены N шагов»,
        // с русским согласованием числительных (то же правило, что pluralSteps на фронте).
        // R-HOLD-J (п.3): expired-шаги названы отдельно: их не продолжить, их перезапускают.
        var verb = resumed == 1 ? "продолжен" : "продолжены";
        var expiredPart = expired > 0
            ? $"{expired} {PluralSteps(expired)} не {(expired == 1 ? "продолжен" : "продолжены")} — " +
              $"чат исполнителя исчез, {(expired == 1 ? "его" : "их")} нужно перезапустить. "
            : "";
        await SendCardAsync(
            $"Пауза фичи снята: {verb} {resumed} {PluralSteps(resumed)}. {expiredPart}" +
            "Доклады, накопленные за паузу, — в лентах этих шагов; разбери их.");
        return resumed;
    }

    // W4-HOLD-N (хвост R-HOLD-D2): страховка необратимой заморозки. Эпик фичи, удалённый
    // на паузе, больше не может ни «сняться», ни «встать»: путь возврата срока (выше) для
    // его шагов не выполнится никогда, и чат исполнителя останется «вечным» навсегда.
    // Ручка удаления эпика зовёт это до удаления: замороженные сроки шагов с пометкой
    // feature_held возвращаются их чатам. Возвращает число восстановленных чатов.
    public int RestoreFrozenChatsAfterFeatureDelete(string featureId, string ownerId)
    {
        var restored = 0;
        foreach (var t in _tasks.GetByOwner(ownerId))
        {
            if (t.FeatureId != featureId) continue;
            if (t.ExecutorStopReason != ExecutorStopClassifier.FeatureHeldReason) continue;
            if (t.LinkedSessionId is null) continue;
            // Хвост R-N2 (минор 2): RestoreFrozenExpiry возвращает запись и когда возвращать
            // нечего (чат не замораживался — вечный) — так счётчик считал бы и пустые
            // возвраты. Считаем только фактический: заморозка на чате есть.
            if (_sessions.GetById(t.LinkedSessionId)?.HoldFrozenExpiresAfterMinutes is null) continue;
            _sessions.RestoreFrozenExpiry(t.LinkedSessionId);
            restored++;
        }
        return restored;
    }

    // W4-HOLD-N (хвост R-N п.3): единая страховка на всех дверях удаления задачи. Её обходят
    // только REST-удаление эпика; MCP tasks_delete, удаление проекта и REST-удаление шага
    // оставляли заморозку необратимой: удалённый на паузе эпик больше ни «снялся», ни
    // «встал» — возврат срока его шагам не выполнится никогда; удалённый на паузе шаг не
    // дождётся её снятия — его чат останется «вечным» навсегда. Каждая точка, зовущая
    // TaskManager.Delete/DeleteByProject (REST, MCP-тулсет, удаление проекта), вызывает это
    // ДО удаления: после него задачи в реестре нет. Возвращает число восстановленных чатов.
    public int RestoreFrozenChatsBeforeDelete(TaskItem task)
    {
        // Хвост R-N2 (минор 3): явный guard вместо task.OwnerId! на nullable-поле: без него
        // GetByOwner(null) тихо не находит ничего, и отказ выглядит как «ничего не восстановлено».
        // У эпика без владельца регистр поиска не определён — возвращаем 0 явно.
        if (task.Role == TaskRoles.Feature)
            return task.OwnerId is null ? 0 : RestoreFrozenChatsAfterFeatureDelete(task.Id, task.OwnerId);
        // Отдельно — удаление шага на паузе: возвращаем срок его собственному чату.
        return RestoreFrozenChatOfTask(task) ? 1 : 0;
    }

    // Тело той же страховки для одной задачи: вернуть замороженный паузой срок её собственному
    // чату. Хвост N2 (минор): RestoreFrozenExpiry возвращает запись и когда возвращать нечего
    // (чат не замораживался — вечный) — guard по фактической заморозке, возврат считается
    // только настоящий. Зовётся с двух дверей: удаление задачи (выше) и штатный перезапуск
    // шага (W4-SEAM R3, «четвёртая дверь» ниже в ExecuteClaimedAsync). Возвращает, был ли
    // настоящий возврат.
    private bool RestoreFrozenChatOfTask(TaskItem task)
    {
        if (task.ExecutorStopReason != ExecutorStopClassifier.FeatureHeldReason) return false;
        if (task.LinkedSessionId is null) return false;
        if (_sessions.GetById(task.LinkedSessionId)?.HoldFrozenExpiresAfterMinutes is null) return false;
        _sessions.RestoreFrozenExpiry(task.LinkedSessionId);
        return true;
    }

    // R-HOLD-K (хвост): карточка в ключевой чат — фоновая нотификация: сбой доставки
    // логируется сервисом и не всплывает до ручки — продолжение уже завершено, и отказ
    // уведомления не должен читаться как отказ возврата. Ф2: результат доставки наружу —
    // при сбое ResumeFeatureTurnsAfterHold возвращает пометки отложенных докладов.
    // W4-HOLD-N (хвост R-N): причина карточки — HoldCard, не HoldResume: карточка — сама
    // нотификация снятия паузы, а не продолжение прерванного хода (у черновика прерванных
    // ходов не бывает вовсе). HoldResume остаётся честным для продолжений в чаты шагов.
    private async Task<bool> DeliverKeyChatCardAsync(string sessionId, string text) =>
        await ((IKeyChatCardSender)this).TrySendAsync(sessionId, text);

    // Шов IKeyChatCardSender (Core): та же доставка для серверного пинка простоя (вертикаль Tasks).
    async Task<bool> IKeyChatCardSender.TrySendAsync(string sessionId, string text)
    {
        try
        {
            await _sessions.SendMessageAsync(sessionId, text, [], auto: true,
                cause: DeliveryCause.HoldCard);
            return true;
        }
        catch (Exception ex)
        {
            _log.LogWarning("Карточка в ключевой чат {Session} не доставлена: {Message}", sessionId, ex.Message);
            return false;
        }
    }

    // ─── S-DL: карточка результата этапа (stage_result) ────────────────────────────────────

    // Публикация карточки результата этапа в ключевой чат фичи. Ключевой чат — тот же
    // ResolveFeatureKeyChat, что у доклада Z (пункт 3 разреза): вне фичи карточки нет.
    internal async Task<bool> PublishStageResultAsync(TaskItem task)
    {
        var key = ResolveFeatureKeyChat(task);
        return key is not null && await PublishStageResultCoreAsync(key.Id, task);
    }

    // Шов IKeyChatCardSender (Core): сверка будильника фичи (FeatureWatchService) публикует
    // карточку в ключевой чат, который нашла сама (тиком или на старте).
    async Task<bool> IKeyChatCardSender.TryPublishStageResultAsync(string sessionId, TaskItem task) =>
        await PublishStageResultCoreAsync(sessionId, task);

    // Запись карточки в историю ключевого чата. Идемпотентность — по детерминированному Id
    // (stage-result:{taskId}:v{N}): AppendStoredOnceAsync дедупит по нему, две доставки
    // одного Done (событие + тик будильника) дают одну карточку. Состав — ровно тот же,
    // что у живой пары StageResultMessage (перезагрузка по истории показывает то же).
    private async Task<bool> PublishStageResultCoreAsync(string sessionId, TaskItem task)
    {
        if (task.ResultVersion is not int version || version <= 0) return false;
        var id = $"stage-result:{task.Id}:v{version}";
        var stored = new StoredStageResultMessage
        {
            Id = id,
            TaskId = task.Id,
            StageId = task.Stage?.StageId ?? "",
            Role = task.Role ?? "",
            Version = version,
            // Снимок решения на момент публикации: пусто — решение не требуется (легаси-маршрут).
            State = task.StageDecision?.State ?? "",
            Summary = BuildStageSummary(task),
            MockupPaths = TaskManager.StageResultMockupPaths(task),
            DecidedBy = task.StageDecision?.By is { Length: > 0 } by ? by : null,
            Comment = task.StageDecision?.Comment,
        };
        var live = new StageResultMessage(stored.Id, stored.TaskId, stored.StageId, stored.Role,
            stored.Version, stored.State, stored.Summary, stored.MockupPaths,
            stored.DecidedBy, stored.Comment);
        try
        {
            var result = await _sessions.AppendStoredOnceAsync(sessionId, stored, live,
                m => m is StoredStageResultMessage c && c.Id == id);
            // NotFound — чата нет: доставить некуда, сверка повторит, когда чат появится.
            return result != AppendStoredOnceResult.NotFound;
        }
        catch (Exception ex)
        {
            _log.LogWarning(ex, "Карточка результата этапа {Id} не записана в чат {Session}", id, sessionId);
            return false;
        }
    }

    // Show=on: карточка публикуется только если этап маршрута показан (правило —
    // TaskManager.IsStageResultShown; Show=off — карточки нет, прежний путь доклада не
    // тронут, а страница фичи результат показывает (BuildPlans от Show не зависит)).
    private bool StageShowOf(TaskItem task) =>
        task.FeatureId is not null && TaskManager.IsStageResultShown(_tasks.GetById(task.FeatureId), task);

    // Краткий итог карточки: первый абзац ResultMarkdown (разделитель — пустая строка),
    // обрезанный до 500 символов. Карточка — выжимка; полный текст у задачи и на странице
    // фичи. Пустой/отсутствующий текст — пустая строка (карточка без итога).
    private static string BuildStageSummary(TaskItem task)
    {
        var text = task.ResultMarkdown?.Trim();
        if (string.IsNullOrEmpty(text)) return "";
        var first = text.Split("\n\n", StringSplitOptions.RemoveEmptyEntries)[0].Trim();
        if (first.Length <= 500) return first;
        var cut = first.AsSpan(0, 500);
        // Обрезка по кодовым позициям: 500-я позиция может разорвать суррогатную пару —
        // висячий старший суррогат отбрасываем (образец — FeatureProjector.Truncate).
        if (char.IsHighSurrogate(cut[^1])) cut = cut.Slice(0, cut.Length - 1);
        return cut.ToString();
    }

    // Склонение «шаг/шага/шагов» (R-HOLD-D п.3) — то же правило, что pluralSteps на фронте
    // (FeaturePageHeader.tsx:457): решает последняя цифра, 11 — исключение. Прежняя inline-
    // форма согласовала только до 4: «21 шагов» вместо «21 шаг». internal — для табличного
    // теста (InternalsVisibleTo ClaudeHomeServer.Tests).
    internal static string PluralSteps(int n)
    {
        int d = n % 10, h = n % 100;
        if (d == 1 && h != 11) return "шаг";
        if (d >= 2 && d <= 4 && (h < 10 || h >= 20)) return "шага";
        return "шагов";
    }

    // Реплика-продолжение прерванного паузой хода (контракт §1 :236): текст дословно из
    // контракта — агент сверяется с состоянием дерева, чтобы не повторить вслепую то, что
    // могло уже выполниться за паузу.
    private const string HoldResumePrompt =
        "Пауза фичи снята. Ход был прерван на середине: проверь состояние рабочего дерева " +
        "(git status) и продолжи с того места, где остановился.";

    // Исполнитель встал насовсем: пометка на задаче + уведомление владельцу + (если задачу
    // ставила персона) доклад ей с пробуждением. Перезапуск НЕ делаем: причина терминальная,
    // повтор упёрся бы в неё же и дал серию одинаковых уведомлений.
    private async Task HandleExecutorStoppedAsync(TaskItem task, string reason)
    {
        var stopped = _tasks.MarkExecutorStopped(task.Id, DateTime.UtcNow, reason) ?? task;
        ReleaseReviewTree(task.Id);
        await _broadcaster.ToTaskBoard(stopped.OwnerId!, stopped.ProjectId, new TaskChangedMessage("updated", stopped));

        var persona = stopped.PersonaId is not null ? _personas.Get(stopped.PersonaId, stopped.OwnerId!) : null;
        await NotifyAsync(stopped, BuildExecutorStoppedNotification(stopped, persona));
        _log.LogWarning("Исполнитель задачи {TaskId} «{Title}» остановлен: {Reason} (сессия {SessionId})",
            stopped.Id, stopped.Title, reason, stopped.LinkedSessionId);

        // Постановщика-персону будим ходом: делегированная работа встала, и её чат — тот же
        // канал, по которому исполнитель докладывает о блокере (chats_report_up). Задачу ставил
        // человек (CreatedByPersonaId == null) — будить некого, хватает уведомления выше.
        if (stopped.CreatedByPersonaId is null || stopped.LinkedSessionId is null) return;
        try
        {
            var result = await _sessions.ReportUpAsync(stopped.LinkedSessionId,
                BuildExecutorStoppedReport(stopped, reason), stopped.OwnerId!, withTurn: true);
            _log.LogInformation("Остановка исполнителя задачи {TaskId}: доклад постановщику — {Outcome}",
                stopped.Id, result);
        }
        catch (Exception ex)
        {
            _log.LogError(ex, "Не удалось доложить постановщику об остановке исполнителя задачи {TaskId}", stopped.Id);
        }
    }

    // Уведомление владельцу: почему работа встала и что задача ждёт его. Лицо — персона-исполнитель
    internal static NotificationMessage BuildExecutorStoppedNotification(TaskItem task, Persona? persona = null) => new(
        Title: "Исполнитель остановился",
        Body: $"{task.Title}: {ExecutorStopText(task.ExecutorStopReason)}. Работа не идёт, задача ждёт вас",
        Url: TaskUrl.Of(task),
        Kind: "claude",
        PersonaId: persona?.Id,
        ProjectId: task.ProjectId,
        TaskId: task.Id,
        Tag: "Исполнитель");

    // Причина человеческим языком. Неизвестная (пометку поставил более новый код) — общая
    // формулировка вместо служебного ключа в глазах пользователя.
    internal static string ExecutorStopText(string? reason) => reason switch
    {
        ExecutorStopClassifier.AuthFailedReason => "не удалось авторизоваться у провайдера модели",
        ExecutorStopClassifier.SubagentStuckReason =>
            "сабагент раз за разом обрывается посреди работы, добить его не удалось",
        ExecutorStopClassifier.ToolCallLeakStuckReason =>
            "вызов инструмента раз за разом уходит в текст, повторить его штатно не удалось",
        ExecutorStopClassifier.DeviceWaitExpiredReason =>
            "устройство локального проекта так и не стало доступно — исполнитель не запускался",
        ExecutorStopClassifier.StageStallStopReason =>
            "исполнитель молчит дольше порога этапа, политика этапа — остановка",
        ExecutorStopClassifier.FeatureHeldExpiredReason =>
            "чат исполнителя исчез за время паузы — продолжения нет, шаг нужно перезапустить",
        _ => "исполнение прервано",
    };

    // Текст доклада постановщику-персоне: факт, причина и что делать (перезапуск — его решение)
    internal static string BuildExecutorStoppedReport(TaskItem task, string reason) =>
        $"⛔ Исполнитель остановился по задаче «{task.Title}» (id: {task.Id}): " +
        $"{ExecutorStopText(reason)}. Работа не идёт, автоперезапуска не будет — " +
        "нужно решение человека (починить доступ и перезапустить исполнителя).";

    // Точка B join-а: TaskManager.TaskCompleted — синхронное событие (Update не может стать
    // async без переделки всех вызывающих — UI/MCP/NoteTaskSyncService), поэтому доставку
    // уводим в фон. Ошибки логируем — фоновая доставка не должна ронять вызывающий PUT/MCP-запрос.
    private void OnTaskCompleted(TaskItem task)
    {
        // Слот ревью освобождаем сразу и независимо от того, доставлен ли уже доклад
        ReleaseReviewTree(task.Id);
        _ = Task.Run(async () =>
        {
            try { await TryDeliverCompletionAsync(task); }
            catch (Exception ex)
            {
                _log.LogError(ex, "Ошибка доставки завершения задачи {TaskId}", task.Id);
            }
        });
    }

    // Единая точка доставки завершения задачи — join двух независимых сигналов: R (конец хода,
    // ClaudeResult) и D (Status=Done, из tasks_complete/PUT/UI). Вызывается из двух мест —
    // конца успешного хода (OnSessionMessageAsync) и перехода в Done (TaskManager.TaskCompleted) —
    // в любом порядке их прихода. Идемпотентность — CAS-флаг TaskItem.CompletionDelivered.
    // internal — для юнит-тестов (TaskExecutionServiceJoinTests).
    internal async Task TryDeliverCompletionAsync(TaskItem task)
    {
        // S-DL: артефакт интерактивного этапа (interview/plan/design) — доклад заменяется
        // карточкой результата в ключевом чате фичи: ни гостевой реплики, ни автохода
        // постановщику (пункт 3 разреза). Идемпотентность — по Id карточки, а не по CAS-флагу
        // доклада: сверка будильника фичи публикует ту же карточку тем же ключом, и две
        // доставки одного Done дают одну карточку. Легаси-артефакты без ResultVersion
        // (поле старше P2-1) идут прежним путём доклада — версия для id карточки есть не у кого.
        if (task.Status == TaskItemStatus.Done && TaskManager.IsStageArtifact(task)
            && task.ResultVersion is not null && StageShowOf(task))
        {
            if (await PublishStageResultAsync(task))
                _tasks.TryMarkCompletionDelivered(task.Id);
            // Ход кончился — процесс исполнителя больше не нужен (та же забота, что у
            // прежнего пути; у interview-артефакта LinkedSessionId нет — no-op).
            StopExecutorProcess(task);
            return;
        }
        if (task.ClaudeResult is null)
        {
            _log.LogInformation("Доклад задачи {TaskId}: пропуск — ждём конца хода (сигнал R)", task.Id);
            return;
        }
        if (task.Status != TaskItemStatus.Done)
        {
            _log.LogInformation("Доклад задачи {TaskId}: пропуск — статус не Done (сигнал D)", task.Id);
            return;
        }
        var persona = task.PersonaId is not null ? _personas.Get(task.PersonaId, task.OwnerId!) : null;
        // S1 (окна W1/W2/W3): КАРТОЧКА доклада — ДО CAS. Раньше CAS занимался первым, и сбой
        // записи карточки (или падение между флагом и записью) оставлял задачу «доставленной»
        // без карточки навсегда: страховка видела CompletionDelivered=true и возвращала None.
        // Теперь отказ записи карточки не занимает замок — следующая страховка/сверка повторит.
        var (cardOutcome, reportPlan) = await WriteDelegatorReportCardAsync(task, persona);
        if (cardOutcome == DelegatorCardOutcome.Failed)
        {
            _log.LogWarning("Доклад задачи {TaskId}: карточка не записана — замок доставки не занимаю, повторит страховка", task.Id);
            return;
        }
        // CAS остаётся замком «реакция не более одного раза»: проиграл — карточку не дублируем
        // (её отсекает AppendStoredOnceAsync), реакцию не шлём. persistNow: флаг на диск ДО
        // реакции — иначе после рестарта карточка уже есть (дедуп), а реакция уйдёт повторно.
        bool claimed;
        try { claimed = _tasks.TryMarkCompletionDelivered(task.Id, persistNow: true); }
        catch (Exception ex)
        {
            // Флаг в памяти, но на диск не лёг: реакция по несохранённому замку может
            // задвоиться после падения, поэтому её не шлём (инвариант «не более одной»).
            _log.LogError(ex, "Доклад задачи {TaskId}: замок доставки не сохранён на диск — реакцию не отправляю", task.Id);
            return;
        }
        if (!claimed)
        {
            _log.LogInformation("Доклад задачи {TaskId}: пропуск — уже доставлено", task.Id);
            return;
        }

        // L0: ровно ОДИН тост о факте завершения. Делегированная задача → уведомление
        // постановщика (ведёт в исходный чат, где лежит доклад ниже); обычная либо
        // нерезолвимый постановщик → обычное «Завершил работу над задачей».
        if (!await NotifyDelegatorAsync(task, ok: true))
            await NotifyAsync(task, BuildResultNotification(task, ok: true, persona));
        // Модель Z: РЕАКЦИЯ постановщика — только после записанной карточки и сохранённого CAS.
        if (reportPlan is not null)
            await SendDelegatorReactionAsync(task, persona, reportPlan);
        // Задача закрыта и ход кончился — процесс исполнителя с его фоновой работой больше не нужен:
        // без гашения поздний task-notification будит завершённого агента (инцидент 13.10)
        StopExecutorProcess(task);
    }

    // Гашение процесса CLI исполнителя закрытой задачи. Статус задачи и ExecutorStoppedAt не
    // трогаем — закрыта штатно, это не «остановлен». Ошибка гашения доклад не отменяет.
    private void StopExecutorProcess(TaskItem task)
    {
        if (task.LinkedSessionId is null) return;
        try { _sessions.StopClosedExecutorProcess(task.LinkedSessionId, task.Id); }
        catch (Exception ex)
        {
            _log.LogError(ex, "Не удалось погасить процесс исполнителя закрытой задачи {TaskId}", task.Id);
        }
    }

    // --- Страховка: ход кончился, а задачу никто не закрыл ---

    // Что делать с «молчащей» задачей на очередном тике планировщика.
    internal enum ExecutorStallAction
    {
        None,   // не наш случай либо порог тишины ещё не вышел
        Nudge,  // напомнить самому исполнителю (один автоход)
        // Политика простоя этапа stop-alert (B3): исполнитель остановлен существующим путём
        // «Стоп» (пометка остановки + уведомление), без автохода
        StopAlert,
        Alert,  // напоминание не помогло (или напоминать некому) — звать человека
        // Волна 2 team-blocker-honest: по задаче висит открытая карточка блокера —
        // исполнитель НЕ молчит, а ждёт ответа штаба/человека. Зовём человека с ДРУГИМ
        // текстом («исполнитель ждёт ответа по блокеру N мин: ответь или сними»), чтобы
        // координатор понимал причину тишины и не пытался «перезапустить» того, кто и так
        // заблокирован. Nudge не отправляем: окликать того, кто уже ждёт ответа — лишний
        // расход хода и спам в ленте исполнителя.
        AlertWaitingForBlocker,
        // Задача закрыта (сигнал D), а итог хода (сигнал R) не встал и уже не встанет: ход
        // кончился без result (обрыв процесса, «Стоп» после tasks_complete) или его итог
        // отбросили. Доклад иначе не ушёл бы никогда — доставляем по одному сигналу D.
        DeliverCompletion,
    }

    // Успешный ход задачу не закрывает: сделать это обязан сам исполнитель вызовом
    // tasks_complete. Промежуточный ход многошаговой задачи и «исполнитель молча забил»
    // на конце хода неразличимы, поэтому решает не событие, а ТИШИНА: чат-исполнитель не
    // подаёт признаков жизни дольше порога. Отсюда и два шага вместо уведомления сразу —
    // сначала окликаем исполнителя, человека дёргаем, только если это не помогло.
    //
    // Чистый предикат (без побочных эффектов): все три ветки проверяются юнит-тестами без
    // живого CLI. Порог передаётся параметром — тот же и для тишины после напоминания.
    // hasOpenBlocker (волна 2 team-blocker-honest): есть ли по этой задаче открытая карточка
    // блокера в чате-штабе (SourceSessionId → TeamEscalation c TaskId=task.Id и Kind=Blocker).
    // true переключает исход Alert/Nudge на AlertWaitingForBlocker (отдельный текст
    // окрика + отдельная подпись плашки в CheckStalledExecutorAsync).
    // featurePaused (W4-HOLD-I, контракт §1 :179): фича задачи на паузе — ничего не делается:
    // ни оклик исполнителя, ни зов человека. Резолв идёт на стороне вызывающего — ClassifyStall
    // остаётся чистой функцией, как и раньше.
    internal static ExecutorStallAction ClassifyStall(TaskItem task, Session? session,
        DateTime nowUtc, TimeSpan staleAfter, bool hasOpenBlocker = false, bool featurePaused = false)
    {
        if (task.CompletionDelivered) return ExecutorStallAction.None;
        if (task.Status == TaskItemStatus.Done) return ClassifyUndeliveredDone(task, session, nowUtc, staleAfter);
        // Порог и политика простоя — только из слепка этапа (И3/И4, кламп StallMinutes — в
        // WorkflowRules.NormalizeStall при создании задачи); шаблон не читается никогда.
        // Нет слепка или поля пусты — Tasks:ExecutorStaleMinutes и nudge-alert, как раньше.
        if (task.Stage?.StallMinutes is { } stageMinutes && stageMinutes > 0)
            staleAfter = TimeSpan.FromMinutes(stageMinutes);
        var stallPolicy = task.Stage?.StallPolicy;
        // Фича на паузе (W4-HOLD-I, контракт §1 :179): причина тишины — сама пауза, оклик и
        // зов человека будят оркестатора во время остановки. Закрытая задача осталась выше:
        // её доклад — карточка без хода (подавление внутри ReportToDelegatorAsync).
        if (featurePaused) return ExecutorStallAction.None;
        // Исполнителя не запускали, ход ещё идёт (ClaudeResult null) либо он провалился:
        // провал уведомляет сам (BuildResultNotification), дублировать его не надо
        if (task.ClaudeStartedAt is null || task.ClaudeResult != "success") return ExecutorStallAction.None;
        // Терминальная остановка исполнителя — своё уведомление с причиной уже ушло
        if (task.ExecutorStoppedAt is not null) return ExecutorStallAction.None;
        // Человека уже позвали — на этом страховка заканчивается (ровно одно уведомление)
        if (task.ExecutorStaleAlertedAt is not null) return ExecutorStallAction.None;
        // Чат-исполнитель занят: идёт следующий ход (Starting/Working) либо ход ждёт ответа
        // человека на разрешение (Waiting — о нём уведомляет BuildWaitingNotification)
        if (session is not null && session.Status is SessionStatus.Starting or SessionStatus.Working
            or SessionStatus.Waiting)
            return ExecutorStallAction.None;

        // Шаг 2: напоминание ушло, а задача так и не закрыта — зовём человека.
        // При открытой карточке блокера — «ждёт ответа», а не «молчащий после напоминания».
        if (task.ExecutorNudgedAt is { } nudgedAt)
            return nowUtc - nudgedAt >= staleAfter
                ? (hasOpenBlocker ? ExecutorStallAction.AlertWaitingForBlocker : ExecutorStallAction.Alert)
                : ExecutorStallAction.None;

        // Шаг 1: тишину считаем от последней активности чата-исполнителя.
        var lastActivity = session?.UpdatedAt ?? task.UpdatedAt;
        var idle = nowUtc - lastActivity;
        if (idle < staleAfter) return ExecutorStallAction.None;
        // Окликать некого (чат удалён или протух по TTL) либо поздно: чат молчит дольше
        // окна свежести — платный ход в позавчерашний разговор пользы не даст, а на первом
        // же тике после обновления такие ходы ушли бы во ВСЕ давно висящие задачи разом
        // (та же защита от лавины, что AutoStartWindow у автозапуска). Человеку при этом
        // сказать всё равно надо — уведомление уходит без окна.
        if (session is null || idle > NudgeWindow)
            return hasOpenBlocker ? ExecutorStallAction.AlertWaitingForBlocker
                : stallPolicy == WorkflowStallPolicies.StopAlert ? ExecutorStallAction.StopAlert
                : ExecutorStallAction.Alert;
        // При открытой карточке блокера Nudge пропускаем: исполнитель и так ждёт ответа —
        // ещё один «закрой или эскалируй» отправит его эскалировать повторно, а не решит
        // блокер. Идём сразу в Alert с другой формулировкой.
        if (hasOpenBlocker) return ExecutorStallAction.AlertWaitingForBlocker;
        // Политики этапа: alert — человека зовём сразу, без автохода; stop-alert — остановка
        // исполнителя существующим путём «Стоп» и уведомление; nudge-alert — оклик, как раньше
        return stallPolicy switch
        {
            WorkflowStallPolicies.Alert => ExecutorStallAction.Alert,
            WorkflowStallPolicies.StopAlert => ExecutorStallAction.StopAlert,
            _ => ExecutorStallAction.Nudge,
        };
    }

    // Задача закрыта, а доклад не ушёл. Ждать R бессмысленно, если ход точно не идёт: чат
    // не занят и молчит дольше порога. Остановка исполнителя (терминальный отказ или «Стоп»
    // до закрытия) — своё уведомление уже ушло либо человек в курсе. Окно свежести то же,
    // что у оклика: на первом тике после обновления давно закрытые задачи не должны разом
    // разослать доклады.
    private static ExecutorStallAction ClassifyUndeliveredDone(TaskItem task, Session? session,
        DateTime nowUtc, TimeSpan staleAfter)
    {
        if (task.ClaudeStartedAt is null || task.ExecutorStoppedAt is not null)
            return ExecutorStallAction.None;
        // W2: Done и R=success сохранены, а замок доставки не занят — доставка не случилась
        // (старый порядок успевал записать флаг раньше карточки, или процесс упал между ними).
        // Такой задаче страховка обязана доставить, иначе карточки не будет никогда. Провал
        // хода (не success) уведомляет сам — дубля не делаем, как и раньше при R=null.
        if (task.ClaudeResult is not null && task.ClaudeResult != "success")
            return ExecutorStallAction.None;
        if (session is not null && session.Status is SessionStatus.Starting or SessionStatus.Working
            or SessionStatus.Waiting)
            return ExecutorStallAction.None;
        var idle = nowUtc - (session?.UpdatedAt ?? task.UpdatedAt);
        return idle >= staleAfter && idle <= NudgeWindow
            ? ExecutorStallAction.DeliverCompletion
            : ExecutorStallAction.None;
    }

    // Окно свежести оклика: чат молчит дольше — сразу к человеку, без платного автохода.
    // То же окно, что у восстановления карточки сдачи (S2) — единый источник в Core.
    internal static readonly TimeSpan NudgeWindow = CompletionCardCycle.RecoveryWindow;

    /// <summary>
    /// Один шаг страховки по задаче — вызывается тиком TaskSchedulerService. Отметки живут
    /// на самой задаче (ExecutorNudgedAt / ExecutorStaleAlertedAt), поэтому шаг не повторяется
    /// на следующем тике и переживает рестарт сервера.
    /// </summary>
    public async Task CheckStalledExecutorAsync(TaskItem task, DateTime nowUtc)
    {
        var session = task.LinkedSessionId is not null ? _sessions.GetById(task.LinkedSessionId) : null;
        // Фича задачи на паузе (W4-HOLD-I, контракт §1 :179): та же сфера, что у гейта запуска
        // (TaskManager.FeatureIsPaused) — задач удержанной фичи сторож не окликает и человека
        // не зовёт: их тишина — сама пауза, а не брошенная работа.
        var featurePaused = _tasks.FeatureIsPaused(task);
        var action = ClassifyStall(task, session, nowUtc, _staleAfter, hasOpenBlocker: false, featurePaused);
        // Резолв «есть ли открытая карточка блокера по этой задаче» — на стороне штаба
        // (крючок OpenBlockerLookup ниже; null — режим «Командная реализация» выключен).
        // Признак меняет только исходы Nudge/Alert, а резолв читает историю чата-постановщика
        // целиком — поэтому зовём его лишь для них, а не для каждой задачи на каждом тике
        // (прод 2026-11-05: ~1100 загрузок history.json раз в 30 с ради одной задачи).
        if (_openBlockerLookup is not null && action is ExecutorStallAction.Nudge or ExecutorStallAction.Alert)
        {
            var hasOpenBlocker = false;
            try { hasOpenBlocker = await _openBlockerLookup(task); }
            catch (Exception ex)
            {
                _log.LogError(ex, "Резолв открытого блокера по задаче {TaskId} не удался", task.Id);
            }
            if (hasOpenBlocker)
                action = ClassifyStall(task, session, nowUtc, _staleAfter, hasOpenBlocker: true, featurePaused);
        }
        switch (action)
        {
            case ExecutorStallAction.Nudge:
                await NudgeExecutorAsync(task, session!, nowUtc);
                break;
            case ExecutorStallAction.Alert:
                await AlertStaleTaskAsync(task, nowUtc, waitingForBlocker: false);
                break;
            case ExecutorStallAction.StopAlert:
                await StopStalledByStagePolicyAsync(task);
                break;
            case ExecutorStallAction.AlertWaitingForBlocker:
                await AlertStaleTaskAsync(task, nowUtc, waitingForBlocker: true);
                break;
            case ExecutorStallAction.DeliverCompletion:
                await DeliverOrphanedCompletionAsync(task);
                break;
        }
    }

    // Доклад не доставлен, хотя задача закрыта исполнителем и ход не идёт: R не встал вовсе
    // либо встал, а замок доставки остался свободным (W2). Ставим итог по факту закрытия (если
    // его ещё нет) и проходим обычный join — CAS в нём не даст задвоить доклад, если R догонит.
    private async Task DeliverOrphanedCompletionAsync(TaskItem task)
    {
        // R уже стоит (W2: Done + success, CAS не занят) — итог не переписываем (лишний
        // ScheduleSave и запись в журнал), берём текущее состояние задачи.
        var updated = task.ClaudeResult is null
            ? _tasks.MarkClaudeResult(task.Id, "success")
            : _tasks.GetById(task.Id);
        if (updated is null) return;
        _log.LogWarning("Задача {TaskId} «{Title}» закрыта, а доклад не доставлен (сессия {SessionId}, " +
            "ClaudeResult={Result}) — доставляю страховкой", updated.Id, updated.Title,
            updated.LinkedSessionId, updated.ClaudeResult ?? "null");
        await _broadcaster.ToTaskBoard(updated.OwnerId!, updated.ProjectId, new TaskChangedMessage("updated", updated));
        await TryDeliverCompletionAsync(updated);
    }

    // Крючок «открыт ли блокер по задаче»: ставится штабом (TeamWaveService) на старте режима,
    // мимо него TaskExecutionService не знал бы про эскалации и не смог бы отличить
    // «исполнитель молчит» от «исполнитель ждёт ответа по блокеру». Подпись (task) → Task<bool>:
    // true, если в SourceSessionId задачи висит открытая карточка блокера с TaskId == task.Id.
    internal Func<TaskItem, Task<bool>>? OpenBlockerLookup
    {
        get => _openBlockerLookup;
        set => _openBlockerLookup = value;
    }
    private Func<TaskItem, Task<bool>>? _openBlockerLookup;

    // Оклик исполнителя: один автоход в его же чат — «закрой задачу или эскалируй».
    private async Task NudgeExecutorAsync(TaskItem task, Session session, DateTime nowUtc)
    {
        // Отметку ставим ДО отправки: сорвавшийся автоход не должен повторяться каждым
        // тиком (раз в 30 с), а шаг 2 отсчитывается от этого же момента — человек узнает
        // о брошенной задаче даже тогда, когда оклик вообще не удалось доставить.
        _tasks.MarkExecutorNudged(task.Id, nowUtc);
        try
        {
            // silent + staffNote: в ленте остаётся плашка-разделитель, а не пузырь с сырым
            // служебным промптом (тот же приём, что у хода-реакции постановщика)
            await _sessions.SendOrEnqueueAsync(session.Id, BuildStaleNudgePrompt(task),
                silent: true, staffNote: StaleNudgeStaffNote, cause: DeliveryCause.TaskExecutor);
            _log.LogWarning("Задача {TaskId} «{Title}»: ход закончился, задача не закрыта — " +
                "напомнил исполнителю в чате {SessionId}", task.Id, task.Title, session.Id);
        }
        catch (Exception ex)
        {
            _log.LogError(ex, "Не удалось напомнить исполнителю о незакрытой задаче {TaskId}", task.Id);
        }
    }

    // Политика этапа stop-alert: тишина дольше порога — исполнитель останавливается ровно тем же
    // путём, что и терминальный отказ (пометка остановки, слот ревью освобождён, уведомление
    // владельцу, доклад постановщику-персоне). Процесс уже простаивает (ClassifyStall не
    // срабатывает на живом ходе), поэтому гасить нечего — повторного окрика не будет, потому что
    // пометка остановки гасит страховку.
    private async Task StopStalledByStagePolicyAsync(TaskItem task)
    {
        _log.LogWarning("Задача {TaskId} «{Title}»: тишина дольше порога этапа, политика stop-alert — останавливаю",
            task.Id, task.Title);
        await HandleExecutorStoppedAsync(task, ExecutorStopClassifier.StageStallStopReason);
    }

    // Оклик не помог (или окликать было некого) — уведомление человеку. Пометку «исполнитель
    // встал» не ставим: она про терминальный отказ провайдера, а здесь работа просто брошена.
    // waitingForBlocker (волна 2 team-blocker-honest): по задаче открыта карточка блокера —
    // исполнитель не «молчит», а ждёт ответа штаба/человека, и текст окрика другой.
    private async Task AlertStaleTaskAsync(TaskItem task, DateTime nowUtc, bool waitingForBlocker)
    {
        var updated = _tasks.MarkExecutorStaleAlerted(task.Id, nowUtc) ?? task;
        await _broadcaster.ToTaskBoard(updated.OwnerId!, updated.ProjectId, new TaskChangedMessage("updated", updated));

        var persona = updated.PersonaId is not null ? _personas.Get(updated.PersonaId, updated.OwnerId!) : null;
        await NotifyAsync(updated, BuildStaleNotification(updated, persona, waitingForBlocker));

        // Будим координатора, если он ждал этого исполнителя в цикле «до готово» (фаза waiting):
        // без пробуждения цикл повис бы в ожидании уже мёртвого исполнителя, и тумблер горел
        // бы до ручного вмешательства. Сообщение идёт как Report — гейт разбора очереди при
        // активном цикле пропустит его наравне с User и ход-реакция вернёт цикл к работе.
        // Без активного цикла — обычная отправка в чат (auto), без шума в ленте.
        if (updated.SourceSessionId is { } sourceId)
        {
            try
            {
                var minutes = updated.Stage?.StallMinutes is { } stageMin and > 0 ? stageMin : _staleAfter.TotalMinutes;
                var text = waitingForBlocker
                    ? $"⚠️ Исполнитель задачи «{updated.Title}» ждёт ответа по блокеру {minutes:0} мин: " +
                      "ответь ему в чат или сними задачу."
                    : $"⚠️ Исполнитель задачи «{updated.Title}» молчит {minutes:0} мин: " +
                      "перезапусти, переиграй или встань по блокеру.";
                await _sessions.SendOrEnqueueAsync(sourceId, text,
                    senderOrigin: "task-stall-alert", silent: true, suppressTasksExecute: true,
                    staffNote: waitingForBlocker ? StaleAlertWaitingForBlockerStaffNote : StaleAlertStaffNote,
                    kind: Sessions.PendingKind.Report);
            }
            catch (Exception ex)
            {
                _log.LogError(ex, "Не удалось разбудить координатора сессии {SessionId} по молчанию исполнителя задачи {TaskId}",
                    sourceId, updated.Id);
            }
        }

        _log.LogWarning("Задача {TaskId} «{Title}» осталась в работе после конца хода — " +
            "{Reason}, зову человека", updated.Id, updated.Title,
            waitingForBlocker ? "исполнитель ждёт ответа по блокеру" : "напоминание исполнителю не помогло");
    }

    // Подпись плашки оклика: единственное, что человек видит от служебного промпта
    internal const string StaleNudgeStaffNote = "Напоминание исполнителю: задача не закрыта";

    // Подпись плашки пробуждения координатора: то же поведение, что у DelegatorReactionStaffNote —
    // ход-реакция в ленте рисуется разделителем, а не пузырём с сырым служебным промптом.
    internal const string StaleAlertStaffNote = "Исполнитель молчит — задача ждёт решения";

    // Волна 2 team-blocker-honest: исполнитель ждёт ответа по блокеру — текст другой,
    // чтобы координатор понимал причину тишины и не предлагал «перезапустить» того, кто
    // уже ждёт ответа по открытой карточке.
    internal const string StaleAlertWaitingForBlockerStaffNote = "Исполнитель ждёт ответа по блокеру";

    // Промпт оклика: ровно два выхода — закрыть задачу либо эскалировать. Третьего («доделаю
    // как-нибудь потом») быть не должно, иначе оклик превращается в новый бесконечный ход.
    internal static string BuildStaleNudgePrompt(TaskItem task) =>
        $"Твой ход закончился, а задача «{task.Title}» (id: {task.Id}) осталась в статусе «в работе». " +
        "Работа сделана — закрой задачу через tasks_complete (resultMarkdown с итогом, " +
        "linkedFiles с файлами). Не сделана и ты застрял — эскалируй через chats_report_up " +
        "тому, кто поставил задачу (blocker: true), задачу не завершай. " +
        "Ничего другого сейчас не делай.";

    // Уведомление человеку: задача не закрыта и сама уже не закроется
    // waitingForBlocker (волна 2 team-blocker-honest): по задаче открыт блокер — формулировка
    // другая, чтобы в списке уведомлений было видно, что это «ждёт», а не «молчит».
    internal static NotificationMessage BuildStaleNotification(TaskItem task, Persona? persona = null,
        bool waitingForBlocker = false) => new(
        Title: waitingForBlocker ? "Исполнитель ждёт ответа по блокеру" : "Задача осталась в работе",
        Body: waitingForBlocker
            ? $"{task.Title}: исполнитель ждёт ответа по открытой карточке блокера — ответьте или снимите задачу"
            : $"{task.Title}: исполнитель закончил и не закрыл задачу — проверьте результат",
        Url: TaskUrl.Of(task),
        Kind: "claude",
        PersonaId: persona?.Id,
        ProjectId: task.ProjectId,
        TaskId: task.Id,
        Tag: "Исполнитель");

    // --- Чистая логика маппинга (извлечена для юнит-тестов) ---

    // Гейты запуска эпика фичи (шаг 1.4): эпик — контейнер фичи, а не работа, поэтому
    // исполнителем не запускается. null — задача не эпик, запуск не отказывать.
    // Гейт 2 (более специфичный): Role=feature без FeatureId — противоречие данных.
    // Гейт 1: Role=feature — эпик; чтобы вести фичу, заведите задачу шага/ревью/проверки.
    internal static string? FeatureEpicLaunchRefusal(TaskItem task)
    {
        if (task.Role != TaskRoles.Feature) return null;
        if (string.IsNullOrEmpty(task.FeatureId))
            return "Эпик фичи без привязки к фиче: у задачи роль feature, но FeatureId пуст.";
        return "Эпик фичи не запускается исполнителем; чтобы вести задачи фичи, " +
               "заведите задачу шага/ревью/проверки через tasks_create.";
    }

    // Итог хода успешен, если result не error
    internal static bool IsSuccess(ResultMessage result) => result.Subtype != "error";

    // По задаче идёт незавершённый запуск исполнителя (ждём result её сессии)
    internal static bool IsAwaitingResult(TaskItem task) =>
        task.ClaudeStartedAt is not null && task.ClaudeResult is null;

    // Уведомление о завершении хода. Claude завершает задачу сам через tasks_complete;
    // если статус не done — результат требует внимания пользователя.
    // С персоной-исполнителем — уведомление от её лица («Роль (Имя)»).
    internal static NotificationMessage BuildResultNotification(TaskItem updated, bool ok, Persona? persona = null)
    {
        var body = updated.Status == TaskItemStatus.Done
            ? updated.Title
            : $"{updated.Title} — проверь результат в чате";
        var title = ok ? "Завершил работу над задачей" : "Не смог выполнить задачу";
        return new NotificationMessage(
            Title: title,
            Body: body,
            Url: TaskUrl.Of(updated),
            Kind: ok ? "success" : "claude",
            PersonaId: persona?.Id,
            ProjectId: updated.ProjectId,
            TaskId: updated.Id,
            Tag: "Исполнитель");
    }

    // L0-доставка постановщику: задача делегирована персоной из чата → уведомление от её лица
    // со ссылкой на исходный чат (без агентского хода — бесплатный дефолт). Оно ЗАМЕНЯЕТ собой
    // обычное «Завершил работу над задачей», а не дополняет его: постановщик-персона и владелец
    // задачи — всегда один и тот же человек (персоны per-owner, обе отправки идут в task.OwnerId),
    // поэтому два тоста об одном факте были дублем. Возвращает true — уведомление ушло, обычное
    // слать не надо; false — не делегирование, и вызывающий шлёт обычное.
    // Скип: постановщик не задан, совпадает с исполнителем или удалён.
    private async Task<bool> NotifyDelegatorAsync(TaskItem task, bool ok)
    {
        if (task.CreatedByPersonaId is null || task.CreatedByPersonaId == task.PersonaId)
        {
            _log.LogInformation("L0 задачи {TaskId}: пропуск — не делегирование (постановщик не задан или совпадает с исполнителем)", task.Id);
            return false;
        }
        var delegator = _personas.Get(task.CreatedByPersonaId, task.OwnerId!);
        if (delegator is null)
        {
            _log.LogInformation("L0 задачи {TaskId}: пропуск — постановщик {PersonaId} не найден", task.Id, task.CreatedByPersonaId);
            return false;
        }
        // SourceSessionId приходит из тела POST и мог указать на чужой чат — ссылку строим
        // только по сессии владельца задачи, иначе fallback на TaskUrl
        var sourceSession = task.SourceSessionId is not null ? _sessions.GetById(task.SourceSessionId) : null;
        if (sourceSession is not null && _sessions.ResolveOwnerId(sourceSession) != task.OwnerId)
            sourceSession = null;
        // S2d-4b2: уведомление несёт id исходного чата в ссылке — чужой приватный чат владельцу
        // задачи не виден, ссылка на него невозможна (откат на TaskUrl).
        // Резолвера проектов нет — решения нет, поведение прежнее (как в ChatRefs.For).
        if (sourceSession is not null && _projects is not null
            && !SessionAccess.CanSee(sourceSession,
                sourceSession.ProjectId is { } srcPid ? _projects.GetById(srcPid) : null, task.OwnerId))
            sourceSession = null;
        await NotifyAsync(task, BuildDelegatorNotification(task, ok, delegator, sourceSession));
        _log.LogInformation("L0 задачи {TaskId}: отправлено постановщику {PersonaId} (обычное уведомление подавлено)", task.Id, delegator.Id);
        return true;
    }

    // Уведомление постановщику о судьбе делегированной задачи: при успехе Url — исходный чат
    // (SourceSessionId), куда следом ложится доклад-реплика; чат удалён/неизвестен — ссылка на
    // задачу. При провале ссылка ВСЕГДА на задачу: доклада в исходном чате не будет, а разбираться
    // надо в карточке (оттуда виден чат исполнителя) — это уведомление теперь единственное.
    internal static NotificationMessage BuildDelegatorNotification(
        TaskItem task, bool ok, Persona delegator, Session? sourceSession) => new(
        Title: ok ? "Делегированная задача выполнена" : "Делегированная задача не выполнена",
        Body: task.Title,
        Url: sourceSession is null || !ok
            ? TaskUrl.Of(task)
            : string.IsNullOrEmpty(sourceSession.ProjectId)
                ? $"/chats/{sourceSession.Id}"
                : $"/project/{sourceSession.ProjectId}/chat/{sourceSession.Id}",
        Kind: ok ? "success" : "claude",
        PersonaId: delegator.Id,
        ProjectId: task.ProjectId,
        TaskId: task.Id,
        Tag: "Постановщик");

    // Применим ли активный доклад (модель Z) к завершённой задаче: исполнитель — персона,
    // отличная от постановщика, и (MAJOR 2) есть живой SourceSessionId. У 2-го+ экземпляра
    // регулярной делегированной задачи SourceSessionId не переносится SpawnNextOccurrence
    // (конкретная сессия начинается заново каждый раз) — без него уходили бы в fallback
    // НОВЫЙ чат + платный ход на каждый повтор (30/месяц у ежедневной); ограничиваемся уже
    // отправленным L0-тостом (NotifyDelegatorAsync).
    //
    // Сам АДРЕСАТ доклада берётся не отсюда, а из эффективного родителя чата-исполнителя
    // (ReportToDelegatorAsync) — ручная группировка чатов может увести доклад в другой чат
    // либо погасить его вовсе. Здесь SourceSessionId работает только как признак «задача
    // вообще делегирована из чата».
    // Куда докладывать: эффективный родитель чата-исполнителя — он учитывает ручную группировку
    // (ParentOverrideId побеждает связь по задаче, ParentDetached гасит её вовсе). Чата-исполнителя
    // нет (задача закрыта без запуска) — остаётся сырой SourceSessionId. null — докладывать некуда.
    // internal — для юнит-тестов.
    //
    // `fromFallback=true` означает «резолвер по задаче не дал ответа при живом
    // ParentOverrideId=null && !ParentDetached» — аномалия, при которой доклад нельзя терять
    // (раньше она маскировалась под detached и молча сбрасывалась с Information-логом, что
    // сутки прятало поломку DI-резолвера). В этом случае возвращаем SourceSessionId — пусть
    // доклад идёт туда, а вызывающий код пишет Warning, чтобы аномалия была видна.
    internal static string? ResolveReportTarget(Session? executorSession, string? sourceSessionId,
        ITaskLookup? tasks, out bool fromFallback)
    {
        fromFallback = false;
        if (executorSession is null) return sourceSessionId;
        var parent = SessionTaskLinks.ParentSessionId(executorSession, tasks);
        if (parent is not null) return parent;
        // parent == null: либо ParentDetached=true (явный вынос в корень — гасим),
        // либо у чата вообще нет TaskId (корневой чат без задачи — гасим, аномалии нет:
        // задача к нему не привязана), либо ParentOverrideId=null && !ParentDetached и резолвер
        // по задаче не дал id (аномалия DI — fallback на sourceSessionId с Warning).
        if (executorSession.ParentDetached || executorSession.TaskId is null) return null;
        fromFallback = true;
        return sourceSessionId;
    }

    // Доклад применим, когда задача вообще делегирована из чата (есть SourceSessionId) и
    // исполнитель не докладывает сам себе. Персоны с обеих сторон больше НЕ обязательны:
    // раньше без них отчёт не отправлялся вовсе, и задача, поставленная человеком, тихо
    // завершалась без следа в родительском чате. Лицо для карточки есть всегда: персона
    // исполнителя либо нейтральная карточка с именем его чата.
    internal static bool ShouldReportToDelegator(TaskItem task, Persona? executor) =>
        task.SourceSessionId is not null &&
        (task.CreatedByPersonaId is null || executor is null || task.CreatedByPersonaId != executor.Id);

    // MINOR 2: реакцию постановщика A можно слать, только если S — не групповой чат, либо A
    // входит в его участников (иначе переключить спикера не на кого — реагировать некому,
    // а ход по текущему/ведущему спикеру пришёл бы не от лица постановщика)
    internal static bool CanSendDelegatorReaction(IReadOnlyList<string>? participants, string delegatorPersonaId) =>
        participants is not { Count: > 1 } || participants.Contains(delegatorPersonaId);

    // Платный авто-ход постановщика (ШАГ 2 модели Z) пускаем только при живой персоне-постановщике.
    // Задачу мог поставить человек из обычного чата (CreatedByPersonaId=null): ШАГ 1 (гостевая
    // реплика исполнителя) идёт и без персоны, а вот авто-ход не от чьего лица — его запуск
    // оживлял бы рабочий чат пользователя скрытым платным расходом на каждое завершение задачи.
    internal static bool ShouldSendDelegatorReaction(Persona? delegator) => delegator is not null;

    // Предикат цикла сдачи карточки доклада (S1) переехал в Core — CompletionCardCycle
    // (ClaudeHomeServer.Core/Services/CompletionCardCycle.cs): его читает и префильтр
    // сторожа фичи (вертикаль Tasks не видит Main). Вызов живого пути — ниже, в
    // AppendReportCardAsync.

    // Живая сессия владельца задачи по id; чужая/мёртвая — null
    private Session? OwnedSession(string? sessionId, string? ownerId) =>
        !string.IsNullOrEmpty(sessionId) && _sessions.GetById(sessionId) is { } s
        && _sessions.ResolveOwnerId(s) == ownerId ? s : null;

    // Подъём по цепочке: сессия, исполняющая задачу T, не адресат — адресат тот, кому докладывает T
    // (ReportToSessionId ?? запустивший ?? создатель). Идём, пока не упрёмся в сессию, не являющуюся
    // исполнителем; предохранители — глубина и защита от цикла. Звено мёртвое/чужое — остаёмся на
    // последней живой сессии цепочки.
    // keepAwaitingStart: стартовая сессия — запустивший; пока её собственная задача ещё открыта
    // (Status != Done), она координатор и сама ждёт доклад — выше не поднимаемся. Сигнал «ход
    // кончился» (ClaudeResult) здесь НЕ годится: он проставляется в конце ПЕРВОГО хода координатора,
    // а его задача при этом ещё открыта — и доклад уходил бы на уровень выше, минуя координатора.
    // Закрытая задача координатора (Status == Done) — подъём продолжается (планировщик закрыл план →
    // доклад идёт оркестратору).
    private Session? ResolveAddressee(string? startSessionId, string? ownerId, bool keepAwaitingStart = false)
    {
        var current = OwnedSession(startSessionId, ownerId);
        var visited = new HashSet<string>();
        for (var depth = 0; current is not null && depth < MaxReportChainDepth && visited.Add(current.Id); depth++)
        {
            if (_tasks.GetBySession(current.Id) is not { } t) break;
            if (keepAwaitingStart && depth == 0 && t.Status != TaskItemStatus.Done) break;
            var nextId = t.ReportToSessionId ?? t.ExecutorLaunchedBySessionId ?? t.SourceSessionId;
            if (OwnedSession(nextId, ownerId) is not { } next || visited.Contains(next.Id)) break;
            current = next;
        }
        return current;
    }

    private const int MaxReportChainDepth = 5;

    // Запустивший — координатор, который сам ждёт доклад (keepAwaitingStart на глубине 0): его
    // собственная задача ещё открыта. null — такого нет.
    private Session? AwaitingCoordinator(string? launchedBySessionId, string? ownerId) =>
        OwnedSession(launchedBySessionId, ownerId) is { } s
        && _tasks.GetBySession(s.Id) is { } t && t.Status != TaskItemStatus.Done ? s : null;

    // Ключевой чат фичи для задачи фичи (не эпика): первое живое звено FeatureKeyChain с переходом
    // по продолжениям (Core, единая точка правды). null — задача вне фичи, она эпик, ключевого чата
    // нет или это сам чат-исполнитель задачи (докладывать себе незачем) — остаётся прежняя цепочка.
    private Session? ResolveFeatureKeyChat(TaskItem task)
    {
        if (task.FeatureId is null || task.Role == TaskRoles.Feature || task.OwnerId is null) return null;
        var epic = _tasks.GetById(task.FeatureId);
        if (epic is null || epic.OwnerId != task.OwnerId) return null;
        var featureTasks = _tasks.GetByOwner(task.OwnerId).Where(t => t.FeatureId == epic.Id).ToList();
        var key = FeatureKeyChain.FirstLive(FeatureKeyChain.Of(epic, featureTasks), _sessions, task.OwnerId);
        return key is null || key == task.LinkedSessionId ? null : _sessions.GetById(key);
    }

    // Машинные коды причин гашения доклада (Ф1 orchestrator-guard): значения Reason записи
    // report_suppressed в журнале фичи. Единый источник правды — DelegatorReportReasonCodes
    // (Core): коды читает и вертикаль Tasks (группировка отложенных докладов, фильтр Take),
    // вложенный класс сохранён для кода живого пути и его тестов. Строки по месту не
    // заводить: по ним ищут «почему оркестратор не проснулся» (постановка Ф1, п.2).
    internal static class DelegatorReportSuppressReasons
    {
        // Вид записи журнала фичи (словарь FeatureJournalEntry.Kind): код причины едет полем Reason.
        public const string JournalKind = DelegatorReportReasonCodes.JournalKind;

        public const string NotDelegated = DelegatorReportReasonCodes.NotDelegated;
        public const string ParentDetached = DelegatorReportReasonCodes.ParentDetached;
        public const string NoTargetChat = DelegatorReportReasonCodes.NoTargetChat;
        public const string NoChatNoPersona = DelegatorReportReasonCodes.NoChatNoPersona;
        public const string FeaturePaused = DelegatorReportReasonCodes.FeaturePaused;
        // S2: эпик ждёт решения человека — реакция на сдачу отложена до снятия ожидания.
        public const string AwaitingHuman = DelegatorReportReasonCodes.AwaitingHuman;
        public const string NoDelegatorPersona = DelegatorReportReasonCodes.NoDelegatorPersona;
        public const string GroupWithoutDelegator = DelegatorReportReasonCodes.GroupWithoutDelegator;
    }

    // Итог первой части доклада Z (S1): Written — карточка(и) на месте, реакция разрешена;
    // Suppressed — карточка законно не нужна (не делегирована, вынесена в корень, нет целевого
    // чата…); Failed — запись не удалась, замок доставки НЕ занимается (повторит страховка/сверка).
    internal enum DelegatorCardOutcome { Written, Suppressed, Failed }

    // Всё, что нужно второй части доклада (реакции) от первой: куда и от чьего лица.
    private sealed record DelegatorReportPlan(string TargetSessionId, Session? TargetSession, Persona? Delegator);

    // Модель Z, ЧАСТЬ 1 — карточка доклада о завершении делегированной задачи: в отличие от
    // L0-тоста (NotifyDelegatorAsync) кладёт репорт прямо в чат постановщика (гостевая реплика
    // исполнителя B с готовым resultMarkdown, 0 токенов, без агентского хода). Исходный чат S
    // мёртв/чужой/не найден → fallback в новый чат A. Применимо только когда задача делегирована
    // из чата (без этого нет «лица» для гостевой реплики; L0-тост выше это уже покрывает).
    // Запись идемпотентна (AppendStoredOnceAsync + IsCompletionCardOfCycle): сдача, прерванная
    // после записи карточки, при повторе даёт ровно одну карточку на цикл сдачи.
    private async Task<(DelegatorCardOutcome Outcome, DelegatorReportPlan? Plan)> WriteDelegatorReportCardAsync(
        TaskItem task, Persona? executor)
    {
        if (!ShouldReportToDelegator(task, executor))
        {
            _tasks.AppendDelegatorReportJournal(task, DelegatorReportSuppressReasons.JournalKind, DelegatorReportSuppressReasons.NotDelegated);
            _log.LogInformation("Доклад Z задачи {TaskId}: пропуск — задача не делегирована из чата либо исполнитель сам себе постановщик", task.Id);
            return (DelegatorCardOutcome.Suppressed, null);
        }
        // Постановщик-персона нужен только чтобы реакция шла от её лица и чтобы был fallback
        // в новый чат. Его отсутствие (задачу поставил человек) доклад больше не отменяет.
        // Адресат — тот, кто ждёт результат: запустивший исполнителя (tasks_run_executor из чата),
        // затем унаследованный от родительской задачи (ReportToSessionId). Оба поднимаются по цепочке:
        // если сессия сама исполняет другую задачу, доклад идёт её адресату (планировщик → оркестратор).
        // Чужая/мёртвая сессия — откат на следующий пункт, в конце — создатель карточки.
        // Чат-исполнитель вынесен пользователем в корень (ParentDetached) — «вынес из группы» значит
        // «не докладывай»: инвариант сильнее любого адресата (запустивший, ReportToSessionId).
        var executorSession = task.LinkedSessionId is not null ? _sessions.GetById(task.LinkedSessionId) : null;
        if (executorSession?.ParentDetached == true)
        {
            _tasks.AppendDelegatorReportJournal(task, DelegatorReportSuppressReasons.JournalKind, DelegatorReportSuppressReasons.ParentDetached);
            _log.LogInformation("Доклад Z задачи {TaskId}: пропуск — чат-исполнитель явно вынесен в корень (ParentDetached)", task.Id);
            return (DelegatorCardOutcome.Suppressed, null);
        }
        // Порядок выбора адресата: (1) вынос в корень — выше; (2) запустивший — координатор, который
        // сам ждёт (его задача открыта): подзадачи внутри шага и team-implement; (3) задача фичи (не
        // эпик) — ключевой чат фичи; (4) прежняя цепочка (запустивший → ReportToSessionId → создатель).
        var addressee = AwaitingCoordinator(task.ExecutorLaunchedBySessionId, task.OwnerId)
            ?? ResolveFeatureKeyChat(task)
            ?? ResolveAddressee(task.ExecutorLaunchedBySessionId, task.OwnerId, keepAwaitingStart: true)
            ?? ResolveAddressee(task.ReportToSessionId, task.OwnerId);
        // Персона авто-хода — персона сессии-адресата, а не создателя карточки
        var delegatorPersonaId = addressee is not null ? addressee.PersonaId : task.CreatedByPersonaId;
        var delegator = delegatorPersonaId is not null
            ? _personas.Get(delegatorPersonaId, task.OwnerId!)
            : null;

        // Цель доклада — ЭФФЕКТИВНЫЙ родитель чата-исполнителя, а не сырой SourceSessionId:
        // ручная группировка (перетаскивание в списке чатов) побеждает связь по задаче, а явный
        // вынос в корень её гасит — «вынес из группы» значит «не докладывай туда». Чата-исполнителя
        // нет (задача закрыта без запуска) — остаётся SourceSessionId, как было.
        var fromFallback = false;
        var targetId = addressee?.Id
            ?? ResolveReportTarget(executorSession, task.SourceSessionId, new TaskLookupAdapter(_tasks), out fromFallback);
        if (targetId is null)
        {
            _tasks.AppendDelegatorReportJournal(task, DelegatorReportSuppressReasons.JournalKind, DelegatorReportSuppressReasons.NoTargetChat);
            _log.LogInformation("Доклад Z задачи {TaskId}: пропуск — нет целевого чата для доклада", task.Id);
            return (DelegatorCardOutcome.Suppressed, null);
        }
        if (fromFallback)
        {
            // Резолвер по задаче не дал ответа (ParentOverrideId=null, !ParentDetached).
            // Доклад терять нельзя — fallback на SourceSessionId; видимость аномалии — Warning,
            // чтобы поломка DI-резолвера не пряталась сутки, как это было 2026-09-13/14.
            _log.LogWarning("Доклад Z задачи {TaskId}: связь чата-исполнителя с задачей не резолвится — fallback на SourceSessionId ({SourceId})", task.Id, targetId);
        }

        // Владелец S — как в NotifyDelegatorAsync: чужая/неизвестная сессия не годится
        var sourceSession = _sessions.GetById(targetId);
        if (sourceSession is not null && _sessions.ResolveOwnerId(sourceSession) != task.OwnerId)
        {
            _log.LogInformation("Доклад Z задачи {TaskId}: родительский чат {SessionId} чужой — fallback в новый чат", task.Id, targetId);
            sourceSession = null;
        }

        string targetSessionId;
        Session? targetSession;
        if (sourceSession is not null)
        {
            targetSessionId = sourceSession.Id;
            targetSession = sourceSession;
        }
        else if (delegator is not null)
        {
            var title = task.Title.Length > 60 ? task.Title[..60] + "…" : task.Title;
            var fresh = await _sessions.CreatePersonaChatAsync(task.OwnerId!, delegator.Id,
                ClaudeMode.AcceptEdits, name: $"Отчёт: {title}");
            targetSessionId = fresh.Id;
            targetSession = fresh;
        }
        else
        {
            // Родительский чат мёртв/чужой, а персоны-постановщика нет — заводить новый чат
            // не от чьего лица; ограничиваемся L0-тостом, отправленным выше
            _tasks.AppendDelegatorReportJournal(task, DelegatorReportSuppressReasons.JournalKind, DelegatorReportSuppressReasons.NoChatNoPersona);
            _log.LogInformation("Доклад Z задачи {TaskId}: родительский чат недоступен, постановщика-персоны нет — только тост", task.Id);
            return (DelegatorCardOutcome.Suppressed, null);
        }

        // ШАГ 1: гостевая реплика исполнителя — StoredTextMessage.PersonaId=B рендерит её его
        // лицом; текст с маркера «↩ Отчёт по делегированной задаче: …» первой строкой —
        // контракт для фронта (формат карточки/маркера — фронт)
        // Лицо доклада: персона-исполнитель, иначе — нейтральная карточка с именем её чата
        // («Задача: починить билд»), тот же вид, что у входящих сообщений без персоны
        async Task<bool> AppendReportCardAsync(string cardSessionId)
        {
            if (ReportCardWriteHook is { } writeHook) await writeHook(cardSessionId);
            var reportText = BuildDelegationReportText(task);
            var executorChatName = executorSession?.Name;
            // S2d-4b2 (К5): название чата-исполнителя уходит в чат-адресат доклада — читателям
            // ЭТОГО чата. Решает та же ChatRefs.For, что маска задачи: чужой приватный чат
            // исполнителя для аудитории адресата закрыт, вместо названия — подпись формы.
            if (_sessions.GetById(cardSessionId) is { } cardSession
                && ChatRefs.For(_sessions, _projects, task.LinkedSessionId, ReportCardAudience(cardSession)) is { Private: true })
                executorChatName = ChatRef.PrivateFormTitle;
            // Время доклада ставим один раз и кладём в оба слоя (история + живая лента) —
            // тот же приём, что у reportTs в ReportUpAsync: фронт дедупит призрачный повтор
            // (BroadcastSessionMessageAsync шлёт событие и в session-, и в project_/user_-группу)
            // по совпадению timestamp+текста, без общего timestamp дедуп ключа не было бы.
            var reportTs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            // B1: id задачи едет структурным полем в ОБОИХ вариантах записи (исполнитель-персона →
            // guest_text, исполнитель без персоны → user_message) и в обоих слоях (история + живая
            // лента) — по нему карточка открывает задачу, не выковыривая id из текста маркера.
            var stored = executor is not null
                ? (StoredMessage)new StoredTextMessage(reportText, personaId: executor.Id, timestamp: reportTs,
                    delegationTaskId: task.Id)
                : new StoredUserMessage(reportText, viaAgent: true, senderChatName: executorChatName,
                    timestamp: reportTs, delegationTaskId: task.Id);
            var live = executor is not null
                ? (ServerMessage)new GuestTextMessage(reportText, executor.Id, reportTs, DelegationTaskId: task.Id)
                : new UserMessageMessage(reportText, null, null, true, null, executorChatName,
                    Timestamp: reportTs, DelegationTaskId: task.Id);
            // Дедуп цикла сдачи: карточка этого цикла уже в истории — вторая не пишется, живой
            // ленты дубль не получает. Исход NotFound — чата нет, писать некуда: для адресата это
            // отказ доставки (повторит страховка), для создателя — терпимая потеря.
            var result = await _sessions.AppendStoredOnceAsync(cardSessionId, stored, live,
                m => CompletionCardCycle.IsCardOfCycle(m, task));
            return result != AppendStoredOnceResult.NotFound;
        }

        try
        {
            if (!await AppendReportCardAsync(targetSessionId))
                return (DelegatorCardOutcome.Failed, null);
            // Запустивший не создатель карточки: создателю — только карточка доклада (ШАГ 1), без
            // авто-хода: он не ждёт результата, но должен видеть итог своей задачи. Вторичная
            // копия: её сбой не отменяет доставку адресату (карточка уже записана).
            if (addressee is not null && task.SourceSessionId is { } creatorId && creatorId != targetSessionId
                && _sessions.GetById(creatorId) is { } creatorSession
                && _sessions.ResolveOwnerId(creatorSession) == task.OwnerId)
            {
                try { await AppendReportCardAsync(creatorId); }
                catch (Exception ex)
                {
                    _log.LogWarning(ex, "Карточка доклада задачи {TaskId} не записана создателю в чат {SessionId}", task.Id, creatorId);
                }
            }
        }
        catch (Exception ex)
        {
            // Ошибку записи не гасим в «доставлено»: замок CAS не занимается, повторит
            // страховка (ClassifyStall) или сверка; наружу из фона исключение не выходит.
            _log.LogWarning(ex, "Карточка доклада задачи {TaskId} не записана в чат {SessionId}", task.Id, targetSessionId);
            return (DelegatorCardOutcome.Failed, null);
        }
        // Барьер теста гонки: обе доставки одной задачи уже записали карточку (вторая — дедуп),
        // и только теперь идут занимать замок — проверяем «1 карточка, 1 реакция».
        if (CompletionCardWrittenHook is { } writtenHook) await writtenHook();
        return (DelegatorCardOutcome.Written, new DelegatorReportPlan(targetSessionId, targetSession, delegator));
    }

    // Модель Z, ЧАСТЬ 2 — реакция постановщика (платный авто-ход, --resume). Вызывается только
    // после записанной карточки и сохранённого на диск замка доставки: инвариант «карточки нет
    // ⇒ реакции не было» держится порядком, а не удачей.
    private async Task SendDelegatorReactionAsync(TaskItem task, Persona? executor, DelegatorReportPlan plan)
    {
        var targetSessionId = plan.TargetSessionId;
        var targetSession = plan.TargetSession;
        var delegator = plan.Delegator;

        // Фича задачи на паузе (W4-HOLD-I, контракт §1 :183; Ф2 orchestrator-guard): карточка
        // доклада остаётся — человек её видит, — но ход постановщика не поднимается: причина
        // молчания — пауза, платный ход во время остановки пустой. Реакция не теряется: пометка
        // «реакция отложена» подхватывается снятием паузы (ResumeFeatureTurnsAfterHold).
        if (_tasks.FeatureIsPaused(task))
        {
            // Тестовый шов (образец — ConfirmWorkflowInterleaveHook): между проверкой паузы и
            // записью пометки — окно гонки «доклад во время снятия паузы». В проде null.
            if (ReportPauseInterleaveHook is { } hook) await hook();
            _tasks.MarkReportReactionPending(task.Id, DelegatorReportSuppressReasons.FeaturePaused);
            // Тестовый шов: окно гонки R-Ф2 «Take между записью пометки и перепроверкой». В проде null.
            if (ReportPausePostMarkHook is { } postMark) await postMark();
            // Окно гонки: пауза могла сняться между проверкой и записью пометки — тогда снятие
            // уже прошло с пустым Take и пометка осталась бы навсегда. Перепроверка: пауза
            // снята — забираем свою пометку (Clear): true — пометка была наша и живая, реакция
            // уходит штатным ШАГОМ 2; false — пометку забрал Take карточки снятия паузы, она
            // назовёт доклад, и прямая реакция продублировала бы его. Инвариант R-Ф2: реакция
            // на доклад уходит РОВНО ОДИН раз — либо прямым ходом, либо названием в карточке
            // снятия паузы, не оба.
            if (_tasks.FeatureIsPaused(task))
            {
                _tasks.AppendDelegatorReportJournal(task, DelegatorReportSuppressReasons.JournalKind, DelegatorReportSuppressReasons.FeaturePaused);
                _log.LogInformation("Доклад Z задачи {TaskId}: фича на паузе — карточка положена, реакция отложена до снятия паузы", task.Id);
                return;
            }
            // Пауза снялась в окне Mark→перепроверка. Clear возвращает false, если пометку
            // успел забрать Take карточки снятия — прямая реакция дублировала бы доклад,
            // поэтому ШАГ 2 выполняется только по true.
            if (!_tasks.ClearReportReactionPending(task.Id))
            {
                _tasks.AppendDelegatorReportJournal(task, DelegatorReportSuppressReasons.JournalKind, DelegatorReportSuppressReasons.FeaturePaused);
                _log.LogInformation("Доклад Z задачи {TaskId}: пометку забрало снятие паузы — реакция уйдёт карточкой снятия, прямая не отправляется", task.Id);
                return;
            }
        }

        // ШАГ 2 (платный авто-ход постановщика) — только при живом постановщике-персоне.
        // Задачу мог поставить человек из обычного чата (без персоны): тогда ход не от чьего
        // лица, и скрытый платный авто-ход в рабочий чат пользователя на каждое завершение
        // задачи запускать нельзя. Гостевая реплика ШАГ 1 уже в ленте (она и есть польза от
        // связи), плюс L0-тост отправлен выше в NotifyDelegatorAsync.
        if (!ShouldSendDelegatorReaction(delegator))
        {
            _tasks.AppendDelegatorReportJournal(task, DelegatorReportSuppressReasons.JournalKind, DelegatorReportSuppressReasons.NoDelegatorPersona);
            _log.LogInformation("Доклад Z задачи {TaskId}: нет постановщика-персоны — гостевая реплика без авто-хода", task.Id);
            return;
        }

        // MINOR 2: S — групповой чат. Без @упоминания реакция построилась бы по текущему/
        // ведущему спикеру, а не по постановщику A (senderPersonaId — только атрибуция
        // реплики, не смена спикера). A ∈ участников — переключаем спикера на него перед
        // ходом; иначе реагировать некому — ограничиваемся гостевой репликой B + L0-тостом.
        if (delegator is not null && !CanSendDelegatorReaction(targetSession?.Participants, delegator.Id))
        {
            _tasks.AppendDelegatorReportJournal(task, DelegatorReportSuppressReasons.JournalKind, DelegatorReportSuppressReasons.GroupWithoutDelegator);
            _log.LogInformation("Доклад Z задачи {TaskId}: групповой чат {SessionId} без постановщика среди участников — реакция не отправлена", task.Id, targetSessionId);
            return;
        }
        if (delegator is not null && targetSession?.Participants is { Count: > 1 })
            _sessions.SetPersona(targetSessionId, task.OwnerId!, delegator.Id);

        // ШАГ 2: постановщик реагирует ВСЕГДА — платный авто-ход с контекстом отчёта.
        // suppressTasksExecute помечает ход как реакцию на доклад: действия, учитывающие этот
        // признак, на нём запрещены. Запуск задач (tasks_run_executor) его больше не учитывает —
        // запрет мешал ставить следующую задачу; цикл «доклад → запуск → доклад» гасит «Стоп».
        // Чат постановщика может быть занят своим ходом — тогда реакция встаёт в очередь
        // сессии и уйдёт после него. Раньше ход полагался на неявную очередь семафора
        // в адаптере: она невидима и молча теряет ходы при Interrupt. Гостевая реплика
        // (ШАГ 1) при этом уже в ленте, поэтому призраком реакцию не показываем (silent).
        //
        // B4, вход хода: silent гасит только призрак в очереди, а сам ход дальше идёт как
        // auto — и его текст лёг бы в ленту и в историю пузырём от лица постановщика с СЫРЫМ
        // служебным промптом («…ответь ровно <no-reply/>»). То есть при пустой реакции об
        // одном факте снова было бы два сообщения. staffNote переводит запись в плашку-
        // разделитель (как у ходов штаба — «Ответ на карточку передан координатору»): она
        // едет и в live-бродкаст, и в history.json, и переживает доставку из очереди.
        //
        // kind: PendingKind.Report — доклад будит ждущий цикл «до готово» (а не ждёт его
        // конца, как обычный Agent). Без этого координатор в цикле не увидит доклада до
        // ручного вмешательства: гейт разбора очереди при активном цикле пропускает только
        // User и Report, всё остальное ждёт конца ВСЕГО цикла.
        // Подсказка оркестратору после доклада (фича 446f75cc): один блок в хвост реакции;
        // тумблер Tasks:ReportHints:Enabled проверяется внутри BuildWithSource (единственная
        // точка, OFF — 0 блоков доставки). Состояние (эпик, маршрут, цели reviewOf) читается в момент
        // ОТПРАВКИ: маршрут мог смениться, пока реакция ждала в очереди занятого чата, —
        // маршрут сверяется до отправки. Текст замораживается на постановке в очередь
        // (SendOrEnqueueAsync): при выдаче из очереди повторного блока нет. Признак поиска —
        // SearchReviewPair.IsSearchStage(task) (61b051c8, одноаргументный предикат): роль
        // review и флаг NoVerdict слепка; имя, роль без флага и цепочка этапов не читаются.
        // Слепок до фичи флага не содержит — «не поиск», нейтральное правило ревью
        // (контракт 209f7351).
        var prompt = BuildDelegatorReactionPrompt(task, executor);
        var hintEpic = task.FeatureId is not null ? _tasks.GetById(task.FeatureId) : null;
        var hintTargets = task.ReviewOf is { Count: > 0 }
            ? task.ReviewOf.Select(id => _tasks.GetById(id)).Where(t => t is not null).Cast<TaskItem>().ToList()
            : null;
        // Источник записи — hint.Source: то же вычисление, что собрало блок (доработка
        // 52f0bb64, вердикт 5f6615c0): состояние после await перечитывается нельзя.
        var hint = OrchestratorReportHint.BuildWithSource(task, hintEpic, hintEpic?.Workflow,
            isSearch: SearchReviewPair.IsSearchStage(task), now: DateTime.UtcNow,
            deliveryEnabled: ReportHintsEnabled, reviewTargets: hintTargets);
        // Данные записи report_hint захватываются здесь — ДО await отправки: конкурентный
        // tasks_update успевает сбросить FeatureId задачи (Trimmed("") → null) или изменить
        // эпик, пока реакция стоит в очереди занятого чата. Перечитывание состояния для
        // записи молча потеряло бы след доставленной подсказки (недоучёт A/B) и дало бы
        // Reason, противоречащий доставленному тексту.
        string? hintFeatureId = null;
        string? hintStageId = null;
        if (hint is not null)
        {
            hintFeatureId = task.FeatureId;
            hintStageId = task.Stage?.StageId;
            prompt += "\n\n" + hint.Text;
        }
        var deferred = await _sessions.SendOrEnqueueAsync(targetSessionId, prompt,
            senderPersonaId: delegator?.Id, silent: true, suppressTasksExecute: true,
            staffNote: DelegatorReactionStaffNote,
            kind: Sessions.PendingKind.Report,
            reportTaskId: task.Id);
        if (hint is not null && hintFeatureId is not null)
        {
            // След пилота A/B: report_hint (TaskId, StageId, источник, исход, длина) —
            // запись журнала вне ActivityKinds: report_silent не гасит и продвижение не
            // считает. Пишется только после успешной отправки (доработка d59d1e5d, хвост
            // вердикта 04d50901): при исключении SendOrEnqueueAsync ложной записи о
            // переданной подсказке не остаётся. Журнал берёт только захваченные данные
            // (источник — hint.Source, исход — hint.Outcome, замороженный при сборке
            // блока, контракт v1 §7), состояние задачи после await не перечитывает.
            // Тестовый шов: мутацию состояния в окне подставляет ReportHintPostSendHook.
            if (ReportHintPostSendHook is { } hintPostSend) await hintPostSend();
            _tasks.AppendReportHintJournal(task, hintFeatureId, hintStageId,
                hint.Source, hint.Text.Length, hint.Outcome);
        }
        _log.LogInformation("Доклад Z задачи {TaskId}: отправлен (гостевая реплика + реакция{Deferred}) в чат {SessionId}",
            task.Id, deferred ? " отложена — чат занят" : "", targetSessionId);
    }

    // --- S2: сверка карточек сдачи (шов IKeyChatCardSender.TryRecoverCompletionReportAsync) ---

    // Служебная строка под докладом восстановленной карточки — только в ветке AwaitingHuman
    // и только при восстановлении (живой путь не меняется): человек видит, почему реакции нет.
    internal const string AwaitingHumanRecoveryNotice =
        "Сдача ждёт: на фиче стоит ожидание решения человека. " +
        "Снимите ожидание решения — оркестратор примет сдачу автоматически.";

    // S2: сверка карточки сдачи step/rework (зовёт FeatureWatchService на старте и на тике
    // будильника — рядом со сверкой карточек этапа S-DL). Восстанавливает потерянную карточку
    // в том же порядке «карточка → замок → реакция», что и живой путь
    // (TryDeliverCompletionAsync): инвариант «карточки нет ⇒ реакции не было» держится и здесь.
    //
    // Отличия от живого пути:
    //  • причины гашения в журнал НЕ пишутся — живой путь записал их один раз при завершении,
    //    а сверку зовут каждый тик (лавижа записей); законно подавленная карточка не
    //    воскресает — ранний выход до записи;
    //  • AwaitingHuman на эпике — реакция откладывается пометкой awaiting_human (живой путь
    //    этого состояния не знает: доклад приходит раньше, чем ставится ожидание); пометку
    //    забирает шаг 0 будильника, снятие паузы — только feature_paused;
    //  • ревью/qa/final уже создано (ReviewOf ∋ task.Id, CreatedAt > CompletedAt) или в
    //    очереди адресата есть pending с ReportTaskId == task.Id — реакция не дублируется.
    //
    // Не зовёт ExecuteAsync, не трогает StageDecision/Status, не тратит WakesUsed и не
    // вызывает MarkWoken: восстановление карточки — не пробуждение. Исключения наружу не
    // выпускает: сбой записи/замка — лог и Skipped, следующий тик повторит.
    async Task<CompletionRecoveryResult> IKeyChatCardSender.TryRecoverCompletionReportAsync(TaskItem task)
    {
        var now = DateTime.UtcNow;
        if (!CompletionCardCycle.IsRecoveryCandidate(task, now))
            return CompletionRecoveryResult.Skipped;
        // Решение по замку (CompletionDelivered) принято ПОСЛЕ попытки записи карточки (W1,
        // доработка 6b5da341): ранний выход на флаге не восстанавливает карточку, когда замок
        // стоял, а карточки в истории нет (окно W1 — например, история потеряна после записи).

        var executor = task.PersonaId is not null ? _personas.Get(task.PersonaId, task.OwnerId!) : null;
        // Адресат и причины гашения — тот же резолвер, что у живой доставки. Пересчитываются
        // заново: законно подавленная карточка не воскресает (ранний выход до записи).
        if (!ShouldReportToDelegator(task, executor))
            return CompletionRecoveryResult.Suppressed;
        var executorSession = task.LinkedSessionId is not null ? _sessions.GetById(task.LinkedSessionId) : null;
        if (executorSession?.ParentDetached == true)
            return CompletionRecoveryResult.Suppressed;
        var addressee = AwaitingCoordinator(task.ExecutorLaunchedBySessionId, task.OwnerId)
            ?? ResolveFeatureKeyChat(task)
            ?? ResolveAddressee(task.ExecutorLaunchedBySessionId, task.OwnerId, keepAwaitingStart: true)
            ?? ResolveAddressee(task.ReportToSessionId, task.OwnerId);
        var delegatorPersonaId = addressee is not null ? addressee.PersonaId : task.CreatedByPersonaId;
        var delegator = delegatorPersonaId is not null
            ? _personas.Get(delegatorPersonaId, task.OwnerId!)
            : null;
        var fromFallback = false;
        var targetId = addressee?.Id
            ?? ResolveReportTarget(executorSession, task.SourceSessionId,
                new TaskLookupAdapter(_tasks), out fromFallback);
        if (targetId is null)
            return CompletionRecoveryResult.Suppressed;
        if (fromFallback)
            _log.LogWarning("Сверка доклада задачи {TaskId}: связь чата-исполнителя с задачей не резолвится — fallback на SourceSessionId ({TargetId})",
                task.Id, targetId);

        // Владелец S — как в живом пути: чужая/неизвестная сессия не годится.
        var sourceSession = _sessions.GetById(targetId);
        if (sourceSession is not null && _sessions.ResolveOwnerId(sourceSession) != task.OwnerId)
            sourceSession = null;
        string cardSessionId;
        Session? targetSession;
        if (sourceSession is not null)
        {
            cardSessionId = sourceSession.Id;
            targetSession = sourceSession;
        }
        else if (delegator is not null)
        {
            // Тот же fallback живого пути: родительский чат мёртв, постановщик-персона есть.
            var title = task.Title.Length > 60 ? task.Title[..60] + "…" : task.Title;
            var fresh = await _sessions.CreatePersonaChatAsync(task.OwnerId!, delegator.Id,
                ClaudeMode.AcceptEdits, name: $"Отчёт: {title}");
            cardSessionId = fresh.Id;
            targetSession = fresh;
        }
        else
        {
            // Родительский чат мёртв/чужой, постановщика-персоны нет — карточку некуда класть.
            return CompletionRecoveryResult.Suppressed;
        }

        // Состояние фичи читается до записи карточки: служебная строка под докладом идёт
        // только в ветке AwaitingHuman. В решении о реакции состояние перечитывается —
        // пауза/ожидание могли встать в окне записи.
        var paused = _tasks.FeatureIsPaused(task);
        var epic = task.FeatureId is not null ? _tasks.GetById(task.FeatureId) : null;
        var awaitingHuman = !paused && epic?.AwaitingHumanSince is not null;

        // Карточка — та же запись, что у живого пути (AppendStoredOnceAsync + предикат цикла
        // сдачи): гонка с живой доставкой даёт ровно одну карточку на цикл (замок по сессии).
        var reportText = BuildDelegationReportText(task)
            + (awaitingHuman ? "\n\n" + AwaitingHumanRecoveryNotice : "");
        var reportTs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var stored = executor is not null
            ? (StoredMessage)new StoredTextMessage(reportText, personaId: executor.Id, timestamp: reportTs,
                delegationTaskId: task.Id)
            : new StoredUserMessage(reportText, viaAgent: true, senderChatName: executorSession?.Name,
                timestamp: reportTs, delegationTaskId: task.Id);
        var live = executor is not null
            ? (ServerMessage)new GuestTextMessage(reportText, executor.Id, reportTs, DelegationTaskId: task.Id)
            : new UserMessageMessage(reportText, null, null, true, null, executorSession?.Name,
                Timestamp: reportTs, DelegationTaskId: task.Id);
        // Тестовый шов: окно гонки «сверка против живой доставки» — входная проверка уже
        // прошла, карточка ещё не записана. В проде null.
        if (CompletionRecoveryInterleaveHook is { } interleave) await interleave();
        AppendStoredOnceResult written;
        try
        {
            written = await _sessions.AppendStoredOnceAsync(cardSessionId, stored, live,
                m => CompletionCardCycle.IsCardOfCycle(m, task));
        }
        catch (Exception ex)
        {
            _log.LogWarning(ex, "Сверка: карточка доклада задачи {TaskId} не записана в чат {SessionId} — повторит следующий тик",
                task.Id, cardSessionId);
            return CompletionRecoveryResult.Skipped;
        }
        if (written == AppendStoredOnceResult.NotFound)
        {
            _log.LogInformation("Сверка: чат {SessionId} для задачи {TaskId} не найден — повторит следующий тик",
                cardSessionId, task.Id);
            return CompletionRecoveryResult.Skipped;
        }

        // W1: решение по замку — после записи. Added + замок ⇒ карточки в истории не было
        // (замок стоял) — карточка записана сейчас, CAS не нужен, реакция по тем же условиям.
        // Duplicate + замок ⇒ карточка на месте и замок занят — живой путь отработал цикл
        // полностью, делать нечего. Duplicate + замок не стоял (W2) — карточка на месте,
        // замок забирает CAS ниже (ветка не меняется).
        var delivered = task.CompletionDelivered;
        if (written == AppendStoredOnceResult.Duplicate && delivered)
            return CompletionRecoveryResult.Duplicate;

        // CAS — замок «реакция не более одного раза», тот же, что у живого пути. persistNow:
        // флаг на диск ДО реакции — иначе после рестарта карточка уже есть (дедуп), а реакция
        // уйдёт повторно (окно W3). Проиграла — замок заняла живая доставка, реакция её.
        // W1 CAS пропускает: замок уже занят (delivered).
        bool claimed = delivered;
        if (!claimed)
        {
            try { claimed = _tasks.TryMarkCompletionDelivered(task.Id, persistNow: true); }
            catch (Exception ex)
            {
                _log.LogError(ex, "Сверка: замок доставки задачи {TaskId} не сохранён на диск — реакцию не отправляю", task.Id);
                return CompletionRecoveryResult.Skipped;
            }
            if (!claimed)
                return CompletionRecoveryResult.Duplicate;
        }

        // Решение по реакции (состояние перечитано: пауза/ожидание могли встать в окне записи).
        if (_tasks.FeatureIsPaused(task))
        {
            // Существующая ветка (та же, что у живого пути): пометка с перепроверкой — пауза
            // могла сняться в окне Mark→перепроверка.
            _tasks.MarkReportReactionPending(task.Id, DelegatorReportSuppressReasons.FeaturePaused);
            if (_tasks.FeatureIsPaused(task))
            {
                _tasks.AppendDelegatorReportJournal(task, DelegatorReportSuppressReasons.JournalKind,
                    DelegatorReportSuppressReasons.FeaturePaused);
                return CompletionRecoveryResult.Deferred;
            }
            // Пауза снялась в окне: Clear возвращает false, если пометку забрал Take карточки
            // снятия — реакция уйдёт её карточкой, прямая продублировала бы.
            if (!_tasks.ClearReportReactionPending(task.Id))
            {
                _tasks.AppendDelegatorReportJournal(task, DelegatorReportSuppressReasons.JournalKind,
                    DelegatorReportSuppressReasons.FeaturePaused);
                return CompletionRecoveryResult.Deferred;
            }
            // Пауза снята и пометка наша — реакция уходит штатным путём ниже.
        }
        else if (task.FeatureId is not null
            && _tasks.GetById(task.FeatureId)?.AwaitingHumanSince is not null)
        {
            // S2: эпик ждёт решения человека — ни пробуждения агента, ни продвижения маршрута.
            // Реакция отложена до снятия ожидания: пометку забирает шаг 0 будильника (он стоит
            // ПОСЛЕ гарда AwaitingHuman — человек ожидание уже снял); снятие паузы пометку
            // не забирает (ResumeFeatureTurnsAfterHold берёт только feature_paused).
            _tasks.MarkReportReactionPending(task.Id, DelegatorReportSuppressReasons.AwaitingHuman);
            _tasks.AppendDelegatorReportJournal(task, DelegatorReportSuppressReasons.JournalKind,
                DelegatorReportSuppressReasons.AwaitingHuman);
            return CompletionRecoveryResult.Deferred;
        }
        else if (ReviewAlreadyStarted(task))
        {
            // Ревью уже начато — оркестратор отреагировал, реакцию не дублируем.
            return CompletionRecoveryResult.Restored;
        }
        else if (_sessions.GetPending(cardSessionId).Any(m => m.ReportTaskId == task.Id))
        {
            // В очереди адресата уже есть отложенная реакция на этот доклад — доставит очередь.
            return CompletionRecoveryResult.Restored;
        }

        await SendDelegatorReactionAsync(task, executor,
            new DelegatorReportPlan(cardSessionId, targetSession, delegator));
        return CompletionRecoveryResult.Restored;
    }

    // S2: ревью/qa/final по этой сдаче уже создано (ReviewOf ∋ task.Id, CreatedAt позже
    // CompletedAt) — оркестратор уже отреагировал на доклад, реакцию не дублируем.
    private bool ReviewAlreadyStarted(TaskItem task) =>
        task.CompletedAt is { } completedAt &&
        _tasks.GetByOwner(task.OwnerId!).Any(t => t.Id != task.Id
            && t.Role is TaskRoles.Review or TaskRoles.Qa or TaskRoles.Final
            && t.ReviewOf is { } reviewOf && reviewOf.Contains(task.Id)
            && t.CreatedAt > completedAt);

    // Аудитория карточки доклада = читатели чата, куда она кладётся (S2d-4b2): общий чат проекта —
    // вся группа проекта, приватный — только автор приватности, чат вне проекта — владелец.
    internal static ChatAudience ReportCardAudience(Session target) =>
        target.ProjectId is { } pid && target.PrivateToUserId is null
            ? ChatAudience.Group(pid)
            : ChatAudience.Viewer(target.PrivateToUserId ?? target.OwnerId);

    // Маркер гостевой реплики-доклада: контракт для фронта — по нему отличают доклад
    // делегированной задачи от обычной реплики персоны в ленте
    internal const string DelegationReportMarker = "↩ Отчёт по делегированной задаче: ";

    // Потолок итога в гостевой реплике. Отчёт постановщику нужен как СИГНАЛ «готово, вот
    // куда смотреть»: полный текст уже лежит в задаче и читается через tasks_get, а копия
    // в ленте оплачивается на каждом последующем ходу чата постановщика.
    // Короткий итог проходит целиком — резать его в «факт» смысла нет.
    internal const int DelegationReportBodyLimit = 400;

    // B2: хвост обрезанного итога адресован ЧЕЛОВЕКУ — «открыть задачу» есть действием прямо
    // на карточке. Прежний хвост звал модель к `tasks_get` по id: инструкция для LLM в тексте,
    // который читают глазами, и мусор в контексте чата постановщика.
    internal const string DelegationReportTruncatedTail = "Итог показан не полностью — открыть задачу";

    // B3: исполнитель закрыл задачу без итога (напр. вручную через UI/PUT, а не tasks_complete)
    internal const string DelegationReportNoResult = "Исполнитель не оставил описания результата";

    // Подпись плашки хода-реакции постановщика: единственное, что человек видит от служебного
    // промпта. Говорит о факте («доклад дошёл»), а не о протоколе — сам промпт остаётся под
    // капотом. Молчаливый ход после неё не оставляет реплики вовсе.
    internal const string DelegatorReactionStaffNote = "Доклад по задаче передан постановщику";

    // Тело resultMarkdown задачи для доклада — фолбэк на случай, если исполнитель завершил
    // задачу (done) не через tasks_complete с итогом (напр. вручную через UI/PUT).
    // Длинный итог обрезается по границе строки с явной пометкой, где читать целиком.
    private static string DelegationReportBody(TaskItem task)
    {
        var body = task.ResultMarkdown;
        if (string.IsNullOrWhiteSpace(body))
            return DelegationReportNoResult;
        body = body.Trim();
        if (body.Length <= DelegationReportBodyLimit) return body;

        // Режем по последнему переводу строки в пределах лимита, иначе — жёстко по лимиту:
        // обрыв на середине markdown-конструкции ломает разметку карточки в ленте
        var head = body[..DelegationReportBodyLimit];
        var cut = head.LastIndexOf('\n');
        if (cut > DelegationReportBodyLimit / 2) head = head[..cut];
        return head.TrimEnd() + "\n\n" + DelegationReportTruncatedTail;
    }

    // Текст гостевой реплики B: маркер + пустая строка + итог задачи
    internal static string BuildDelegationReportText(TaskItem task) =>
        $"{DelegationReportMarker}{task.Title}\n\n{DelegationReportBody(task)}{DelegationReportAcceptance(task)}";

    // Таблица «критерий → свидетельство» для задач с критериями приёмки; без критериев — пусто.
    // Критерий без свидетельства (задачу закрыли мимо гейта, например человек через UI) —
    // явная пометка, а не пропуск строки.
    private static string DelegationReportAcceptance(TaskItem task)
    {
        if (task.Acceptance.Count == 0) return "";
        static string Cell(string v) => v.Replace("|", "\\|").Replace("\r", "").Replace("\n", " ");
        var rows = task.Acceptance.Select(c =>
        {
            var e = task.Evidence.FirstOrDefault(x => x.CriterionId == c.Id);
            var proof = e is null ? "_нет свидетельства_" : $"{Cell(e.How)} — {Cell(e.Result)}";
            return $"| {Cell(c.Id)}. {Cell(c.Text)} | {proof} |";
        });
        return "\n\n**Критерии приёмки**\n\n| Критерий | Свидетельство |\n|---|---|\n" + string.Join("\n", rows);
    }

    // Промпт авто-хода постановщика A: выжимка (id/название) + просьба отреагировать.
    // MINOR 1: полное тело resultMarkdown сюда НЕ дублируем — оно уже перед этим ходом
    // легло в ленту гостевой репликой B (ШАГ 1), A видит его при resume без пересказа.
    //
    // B4: просим не «отреагировать», а ПРИНЯТЬ РЕШЕНИЕ — карточка доклада уже отвечает на
    // вопрос «что сделано», и пересказ итога был вторым сообщением об одном факте.
    // Решать нечего — ход отвечает ровно маркером молчания, и реплики в ленте не появляется
    // (гасит TurnAccumulator: после стрижки маркеров текст пуст → записи нет).
    internal static string BuildDelegatorReactionPrompt(TaskItem task, Persona? executor)
    {
        // Исполнитель может быть Claude без персоны (assignee=Claude, PersonaId=null) — тогда
        // PersonaLabel падал бы на null. Подпись nullable: персона → «Роль (Имя)», без персоны —
        // нейтральная (ход идёт от постановщика, так что безличный исполнитель в промпте —
        // только субъект события, а не спикер).
        var who = executor is not null
            ? $"Персона-исполнитель {PersonaLabel(executor)} завершила"
            : "Исполнитель-Claude (без персоны) завершил";
        var head = $"{who} делегированную тобой задачу «{task.Title}» (id: {task.Id}). ";

        // Задача вне фичи — прежний текст байт-в-байт (критерий c2 Ф1): маркер молчания
        // разрешён, пустой ход не оставляет следа, и это норма для обычной делегации.
        if (task.FeatureId is null)
        {
            return head +
                "Отчёт исполнителя уже показан выше в ленте — пересказывать его не нужно.\n\n" +
                "Реши, что дальше: продолжаем работу (скажи, что делаешь), ставим новую задачу " +
                "или работа по этой линии закрыта. Пиши только решение и следующий шаг.\n\n" +
                // Маркер даём БЕЗ обратных кавычек: в код-блоке (в т.ч. инлайн-`…`) он не считается
                // активным ни стрижкой, ни HasNoReplyMarker — модель, скопировав оформление из
                // промпта, оставила бы его в ленте буквальным текстом
                $"Решать нечего — ответь ровно {TeamProtocolMarkers.NoReplyMarker} и больше ничем: " +
                "тогда реплика в ленте не появится.";
        }

        // Фичевая ветка (Ф1 orchestrator-guard): по докладу шага фичи молчание исключено —
        // ход обязан закончиться решением: (а) следующий шаг + действие трекером, либо
        // (б) фича ждёт человека (awaitingHuman на эпике). Одна-две строки решения текстом —
        // всегда: иначе ход остаётся невидимым следом (TurnAccumulator гасит пустой текст),
        // и постановка п.4 пишет report_silent и ставит фичу в «ждёт человека».
        // Попутная правка базового текста (фича 446f75cc, разрез §1 — обязательна): прежний
        // п. «а» прямо предлагал оркестратору «ревью шага (tasks_complete по нему с вердиктом)» —
        // это «назначить себе вердикт», который бриф запрещает. Ревью — ОТДЕЛЬНОЙ задачей review
        // по маршруту; вердикт ставит исполнитель ревью, а не постановщик по сдаче шага.
        // Ветку вне фичи правка не трогает — текст байт-в-байт (критерий c2 Ф1).
        return head +
            "Отчёт исполнителя уже показан выше в ленте — пересказывать его не нужно.\n\n" +
            "Реши, что дальше, — молчать нельзя. Ход обязан закончиться одним из двух:\n" +
            "а) назови следующий шаг фичи и сделай действие трекером: ревью — отдельной задачей " +
            "review по маршруту (tasks_create с ролью review), следующий шаг или доработка " +
            "(tasks_create, запуск — tasks_run_executor);\n" +
            "б) решение за человеком — tasks_update эпика этой фичи с awaitingHuman {ask} " +
            "и причиной одной строкой.\n" +
            "Всегда напиши одну-две строки решения текстом.";
    }

    // Уведомление «ждёт ответа» (permission_request / AskUserQuestion)
    internal static NotificationMessage BuildWaitingNotification(TaskItem task, Persona? persona = null) => new(
        Title: "Ждёт ответа по задаче",
        Body: task.Title,
        Url: TaskUrl.Of(task),
        Kind: "claude",
        PersonaId: persona?.Id,
        ProjectId: task.ProjectId,
        TaskId: task.Id,
        Tag: "Исполнитель");

    // Задача, привязанная к сессии, по которой идёт незавершённый запуск исполнителя
    private TaskItem? FindTracked(string sessionId) =>
        _tasks.GetBySession(sessionId) is { } t && IsAwaitingResult(t) ? t : null;

    private async Task NotifyAsync(TaskItem task, NotificationMessage message)
    {
        await _notif.SendNotificationMessageAsync(task.OwnerId!, message, sendPush: true);
    }
}
