using System.Diagnostics.Metrics;

namespace ClaudeHomeServer.Core.Telemetry;

/// <summary>
/// Типизированный фасад над OTel Meter. Запрещает ad-hoc теги — все теги
/// захардкожены в сигнатурах методов, что предотвращает cardinality bomb
/// и утечку PII (user_id, session_id, file_path).
///
/// Дисциплина тегов (enforced contract, см. MetricTagAllowlistTests):
/// - Каждый строковый параметр public static Record* метода = имя тега в camelCase.
/// - snake_case варианта этого имени обязан состоять в <see cref="AllowedTags"/>.
/// - Скалярное значение метрики (duration, count) — всегда числовой параметр.
///
/// Архитектурное решение (C4): токены НЕ учитываются здесь — SpendStore
/// (JSONL) остаётся source of truth для billing. OTel = операционные метрики
/// (latency, error rates, rate-limiting), не бухгалтерия.
///
/// Перенесён из Main в Core на этапе 5, волна 1 выноса Llm: TurnTelemetry
/// (его потребитель ходов LLM) едет в Core. Остальные вызывающие — OnboardingController,
/// ProjectPresetsController, DifyMetricsAdapter, McpCallLog, MemoryDify, PersonasCrudService
/// — Main и доступ к типу из Core получают через сборку-спинку.
/// </summary>
public static class ServerMetrics
{
    public const string MeterName = "ClaudeHomeServer.Core";
    public const string MeterVersion = "1.0";

    /// <summary>
    /// Разрешённые теги для метрик. Любой тег ВНЕ этого списка = баг.
    /// Состав контролируется тестом <c>AllowedTags_ContainsExactly_ExpectedSet</c>.
    ///
    /// Тега <c>direction</c> (input/output/cache_read/cache_creation) здесь нет намеренно:
    /// он размечает ТОКЕНЫ, а учёт токенов в OTel запрещён решением C4 (source of truth —
    /// SpendStore). Ни один Record*-метод его и не принимал — разрешение висело мёртвым
    /// и противоречило собственному тесту <c>ServerMetrics_HasNoTokenMetrics</c>.
    /// </summary>
    public static readonly HashSet<string> AllowedTags = new()
    {
        "provider",    // claude, deepseek, glm, ollama, ...
        "model",       // claude-sonnet-4-5, glm-4, ...
        "execution",   // local | docker — среда исполнения хода (ровно два значения)
        "tool_name",   // идентификатор MCP-инструмента (≤80-90 значений)
        "outcome",     // success, error, timeout
        "error_type",  // rate_limit, network, auth, ...
        "status",      // событие лимитов: allowed | allowed_warning | rejected | unknown
        "reason",      // ошибки Dify-синхронизации: 401, 404, 429, timeout, other;
                     // причина промаха prompt cache: none | systemChanged | … | other
        "dataset_type",// тип датасета Dify: notes | persona | team | dossiers | project
        "healability", // healable | unhealable — сопоставим ли error-документ с записью стора
        "observer",    // имя типа наблюдателя сообщений сессии (≈10 значений, берутся из кода)
        "session_kind",// human | executor — чат человека или чат-исполнитель задачи
        "ceiling_hit", // true | false — ожидание смерти прогона прошлого хода достигло потолка
        "orchestration",// true | false — ожидание держала только фолбэк-оркестрация (прогон мёртв)
        "via",         // чем завершено знакомство (ccs.intro.completed): interview | quick | declined
    };

    private static readonly Meter _meter = new(MeterName, MeterVersion);

    /// <summary>Доступ к Meter для регистрации ObservableGauges (T9).</summary>
    public static Meter MeterInstance => _meter;

    // ── Histograms ───────────────────────────────────────────────────────────

    public static readonly Histogram<double> LlmDuration = _meter.CreateHistogram<double>(
        "ccs.llm.duration",
        unit: "ms",
        description: "Длительность хода LLM (ms)");

    public static readonly Histogram<double> SessionQueueWait = _meter.CreateHistogram<double>(
        "ccs.session.queue_wait",
        unit: "ms",
        description: "Ожидание сообщения чата в очереди сессии до рассылки (ms)");

    public static readonly Histogram<double> SessionObserverDuration = _meter.CreateHistogram<double>(
        "ccs.session.observer_duration",
        unit: "ms",
        description: "Время обработки сообщения чата наблюдателем (ms)");

    public static readonly Histogram<long> SessionQueueBytes = _meter.CreateHistogram<long>(
        "ccs.session.queue_bytes",
        unit: "By",
        description: "Суммарный текст несливаемых кадров в очереди сессии (символов), по моменту добавления кадра");

    /// <summary>
    /// Ожидание смерти прогона прошлого хода перед отложенной доставкой (TurnIntake.AwaitPreviousTurnExitAsync).
    /// Решение 21eb0bcf §2б: в паспорт хода оно не пишется (вторая точка правды) — только здесь;
    /// структурный лог остаётся в TurnIntake.
    /// </summary>
    public static readonly Histogram<double> DeliveryAwaitExit = _meter.CreateHistogram<double>(
        "ccs.delivery.await_exit_ms",
        unit: "ms",
        description: "Ожидание смерти прогона прошлого хода перед отложенной доставкой (ms)");

    /// <summary>
    /// Явные границы бакетов для <see cref="DeliveryAwaitExit"/> (мс). Регистрируются как View
    /// в ObservabilityExtensions (тот же способ, что для <see cref="LlmDurationBoundaries"/>).
    ///
    /// Зачем: ожидание ограничено сверху потолком Delivery:AwaitProcessExitSeconds (дефолт 8 с)
    /// плюс 2 с grace после Interrupt — реальный диапазон 0–11 с. Дефолтные границы OTel
    /// заканчиваются на 10 000 мс, и случай «упёрся в потолок» (10 с) попадал бы в последний
    /// бакет вместе с любым значением выше 10 с, а обычные ожидания в десятки-сотни мс не
    /// отличались бы от «немного подождали». Гущение на 0,1–1 с — там нормальные исходы;
    /// верхняя граница 12 с — за потолком с grace, чтобы «за пределами ожиданий» был отдельный бакет.
    /// </summary>
    public static readonly double[] DeliveryAwaitExitBoundaries =
        [100, 500, 1000, 2000, 4000, 8000, 10000, 12000];

    /// <summary>
    /// Явные границы бакетов для <see cref="LlmDuration"/> (мс). Регистрируются как View
    /// в ObservabilityExtensions.
    ///
    /// Зачем: дефолтные границы OTel заканчиваются на 10 000 мс, а ход LLM идёт от единиц
    /// до сотен секунд — практически ВСЕ замеры падали в последний бакет (10000, +Inf].
    /// Квантили считаются интерполяцией по бакетам, поэтому p95/p99 упирались в 10 000
    /// и не различали ход на 30 секунд и ход на 10 минут: метрика формально была,
    /// а ответить «какие ходы самые долгие» ею было нельзя (на живых данных p99 = 9975).
    ///
    /// Шкала до 20 минут с гущением на 5–60 с — там основная масса ходов.
    /// </summary>
    public static readonly double[] LlmDurationBoundaries =
        [1_000, 2_500, 5_000, 10_000, 20_000, 30_000, 60_000, 120_000, 300_000, 600_000, 1_200_000];

    // ── Counters ─────────────────────────────────────────────────────────────
    // unit по конвенции OTel: для счётчиков событий — фигурные скобки с сущностью,
    // которую считаем ({error}, {call}); это не единица измерения, а пометка смысла.

    public static readonly Counter<long> LlmErrors = _meter.CreateCounter<long>(
        "ccs.llm.errors",
        unit: "{error}",
        description: "Ошибки LLM-провайдеров");

    /// <summary>
    /// События лимитов подписки. Считает ВСЕ <c>rate_limit_event</c>, поэтому смысл несёт
    /// только разрез по тегу <c>status</c>: <c>rejected</c> — ход отклонён по исчерпанному
    /// окну, <c>allowed</c> — обычная телеметрия использования (приходит ~на каждый ход).
    /// Сумма по всем статусам ≈ число ходов, а НЕ число упоров в лимит.
    /// </summary>
    public static readonly Counter<long> LlmRateLimitHits = _meter.CreateCounter<long>(
        "ccs.llm.rate_limit_hits",
        unit: "{hit}",
        description: "События лимитов подписки (status: allowed | allowed_warning | rejected)");

    /// <summary>
    /// Начала ходов родного Claude с разметкой причиной промаха prompt cache первого вызова
    /// (enum <c>PromptCacheMissReason</c>): <c>none</c> — префикс прочитан без
    /// промаха. Сумма по всем причинам — знаменатель доли холодных стартов, поэтому <c>none</c>
    /// тоже пишется. Сторож регресса CLI: 2.1.259 рвал кэш при смене нестабильных секций
    /// системного блока (<c>systemChanged</c>), см. правило 09 и docs/observability/overview.md.
    /// Токены промаха сюда не едут (C4) — они в паспорте хода.
    /// </summary>
    public static readonly Counter<long> PromptCacheTurns = _meter.CreateCounter<long>(
        "ccs.prompt_cache.turns",
        unit: "{turn}",
        description: "Начала ходов Claude по причине промаха prompt cache (reason: none | systemChanged | …)");

    public static readonly Counter<long> McpCalls = _meter.CreateCounter<long>(
        "ccs.mcp.calls",
        unit: "{call}",
        description: "Вызовы MCP-инструментов");

    public static readonly Counter<long> McpErrors = _meter.CreateCounter<long>(
        "ccs.mcp.errors",
        unit: "{error}",
        description: "Ошибки MCP-инструментов");

    public static readonly Counter<long> DifySyncErrors = _meter.CreateCounter<long>(
        "ccs.dify.sync.errors",
        unit: "{error}",
        description: "Ошибки синхронизации с Dify (DiffSync)");

    // Темы чатов: ответ локальной модели не разобрался (не JSON, оборван
    // по окну/лимиту вывода). Без счётчика «темы молча не ставятся» снова было бы невидимо.
    public static readonly Counter<long> ChatSubjectsParseFailed = _meter.CreateCounter<long>(
        "ccs.chat_subjects.parse_failed",
        unit: "{batch}",
        description: "Пачки разбора чатов по темам с неразборчивым ответом модели");

    public static readonly Counter<long> CoalescedFrames = _meter.CreateCounter<long>(
        "ccs.session.coalesced_frames",
        unit: "{frame}",
        description: "Кадры-дельты, слитые с предыдущим при переполнении очереди сессии (текст не теряется)");

    /// <summary>
    /// Исходы уточнения в идущий ход (mid-turn steering, разрез 19ca5ac6 п. 9). Считает СОБЫТИЯ,
    /// а не id: повторный replay того же уточнения — отдельное событие; уникальные id хода —
    /// в паспорте прогона (SteersAccepted/Replayed/Restored/Lost, W3-JOURNAL), и с этим счётчиком
    /// не смешиваются. Смысл несёт только разрез по тегу <c>outcome</c> (закрытый набор
    /// <see cref="MidTurnSteerOutcome"/>, см. <see cref="RecordMidTurnSteer"/>).
    /// </summary>
    public static readonly Counter<long> MidTurnSteers = _meter.CreateCounter<long>(
        "ccs.mid_turn_steers",
        unit: "{event}",
        description: "Уточнение в идущий ход по исходу (outcome: accepted | fallback_queue | replayed | restored | lost)");

    public static readonly Counter<long> TelemetryHeartbeat = _meter.CreateCounter<long>(
        "ccs.telemetry.heartbeat",
        unit: "{tick}",
        description: "Heartbeat телеметрии — если остановился, pipeline сломан");

    // Знакомство вместо обязательного онбординга (план 2.10). Доля прохождения —
    // единственный способ узнать, не убило ли изменение
    // персонализацию. Без разрезов по пользователю (PII): только факт события.
    public static readonly Counter<long> IntroStarted = _meter.CreateCounter<long>(
        "ccs.intro.started",
        unit: "{event}",
        description: "Начато знакомство (создана онбординг-сессия)");

    // Тег via — чем завершено знакомство (Б3): "interview" — интервью/применение итогов,
    // "quick" — быстрый проход одним кликом, "declined" — отказ от баннера. Без разбивки
    // не увидеть, не убил ли быстрый путь персонализацию (доля passing по способу).
    public static readonly Counter<long> IntroCompleted = _meter.CreateCounter<long>(
        "ccs.intro.completed",
        unit: "{event}",
        description: "Знакомство завершено (via: interview | quick | declined)");

    // Решение по каркасу проекта (знакомство v2): применение или отказ. Тег reason —
    // ключ пресета либо "none" (отказ): без разбивки не посчитать долю принявших каркас
    // и не оценить пользу каркаса. Значения из кода (каталог + зарезервированное "none"),
    // не снаружи — ограничитель кардинальности не нужен, но форму держим через MetricTagGuard.
    public static readonly Counter<long> IntroPresetApplied = _meter.CreateCounter<long>(
        "ccs.intro.preset_applied",
        unit: "{event}",
        description: "Решение по каркасу проекта: применён (reason=ключ пресета) или отклонён (reason=none)");

    // ── Recording API ────────────────────────────────────────────────────────
    // Строковые параметры = теги (camelCase ↔ snake_case ↔ AllowedTags).
    // Числовой параметр (где есть) = скалярное значение метрики.
    //
    // Имена тегов ограничены allowlist'ом выше, ЗНАЧЕНИЯ — через MetricTagGuard:
    // tool_name и model приходят снаружи (заголовок MCP-сервера, поле сессии из PUT),
    // и без ограничителя каждое новое значение заводит вечный ряд в ClickHouse.

    /// <summary>
    /// Записать длительность хода LLM. Теги захардкожены в сигнатуре.
    ///
    /// <paramref name="execution"/> — среда исполнения хода (<c>local</c>/<c>docker</c>,
    /// см. <see cref="TurnTelemetry.ExecutionKind"/>). Ограничитель значений ей не нужен:
    /// значений ровно два и берутся они из кода, а не снаружи.
    /// </summary>
    public static void RecordLlmDuration(
        double durationMs,
        string provider,
        string model,
        string outcome = "success",
        string execution = "local")
    {
        LlmDuration.Record(durationMs,
            new KeyValuePair<string, object?>("provider", provider),
            new KeyValuePair<string, object?>("model", MetricTagGuard.Model(model)),
            new KeyValuePair<string, object?>("outcome", outcome),
            new KeyValuePair<string, object?>("execution", execution));
    }

    /// <summary>Время ожидания сообщения в очереди сессии: <paramref name="sessionKind"/> — human | executor.</summary>
    public static void RecordSessionQueueWait(double waitMs, string sessionKind) =>
        SessionQueueWait.Record(waitMs, new KeyValuePair<string, object?>("session_kind", sessionKind));

    /// <summary>Суммарный текст несливаемых кадров в очереди сессии: <paramref name="sessionKind"/> — human | executor.</summary>
    public static void RecordSessionQueueBytes(long bytes, string sessionKind) =>
        SessionQueueBytes.Record(bytes, new KeyValuePair<string, object?>("session_kind", sessionKind));

    /// <summary>Время наблюдателя: <paramref name="observer"/> — имя типа обработчика (значения из кода, не из данных).</summary>
    public static void RecordSessionObserverDuration(double durationMs, string observer, string sessionKind) =>
        SessionObserverDuration.Record(durationMs,
            new KeyValuePair<string, object?>("observer", observer),
            new KeyValuePair<string, object?>("session_kind", sessionKind));

    /// <summary>
    /// Ожидание смерти прогона прошлого хода (TurnIntake.AwaitPreviousTurnExitAsync).
    /// <paramref name="ceilingHit"/> — ждали до потолка, прогон прерван ради доставки;
    /// <paramref name="orchestration"/> — прогон мёртв, держала только фолбэк-оркестрация.
    /// Значения — "true"/"false", берутся из кода, MetricTagGuard им не нужен.
    /// </summary>
    public static void RecordDeliveryAwaitExit(double waitedMs, string ceilingHit, string orchestration) =>
        DeliveryAwaitExit.Record(waitedMs,
            new KeyValuePair<string, object?>("ceiling_hit", ceilingHit),
            new KeyValuePair<string, object?>("orchestration", orchestration));

    /// <summary>
    /// Закрытый набор исходов уточнения в идущий ход — значения тега <c>outcome</c> счётчика
    /// <see cref="MidTurnSteers"/> (разрез 19ca5ac6 п. 9). Enum и есть граница: ни вызывающий,
    /// ни тест не могут привнести лишнего; вызывающие держат ровно свои исходы
    /// (TurnIntake — accepted/fallback_queue/unconfirmed, FallbackLlmSessionAdapter —
    /// replayed/restored/lost/cancelled; cancelled — «Стоп» человека, W5-BLOCKERS п.3;
    /// unconfirmed — неподтверждённый исход приёма, C-D-H4B-3 ревью b2af50ef п.3).
    /// </summary>
    public enum MidTurnSteerOutcome
    {
        /// <summary>Текст принят адаптером в stdin живого прогона. Это НЕ запись в продуктовую историю.</summary>
        Accepted,
        /// <summary>Попытка сорвалась (Unsupported/TurnEnded/WriteFailed) — сообщение ушло в прежнюю очередь.</summary>
        FallbackQueue,
        /// <summary>Id фактически включён в текст следующей попытки (суффикс).</summary>
        Replayed,
        /// <summary>Координатор вернул текст в следующий ход: RestoreSteer=true (дедуп сервера — тоже успех).</summary>
        Restored,
        /// <summary>Restore вернул false, шва нет или само восстановление сорвалось. Штатно — 0.</summary>
        Lost,
        /// <summary>«Стоп» человека: недоказанное на момент прерывания. Отдельно от Lost — отказа восстановления не было.</summary>
        Cancelled,
        /// <summary>Исход постановки не доказан (сверка не доказывает ни сторону): ноль авто-повторов,
        /// текст в очередь не ставится. Отдельно от FallbackQueue — прежней очереди у попытки нет.
        /// C-D-H4B-3 (ревью b2af50ef п.3).</summary>
        Unconfirmed,
    }

    /// <summary>
    /// Событие уточнения в идущий ход. Тег — существующий <c>outcome</c> (AllowedTags не расширять);
    /// значения берутся из кода (закрытый enum), MetricTagGuard им не нужен.
    /// </summary>
    public static void RecordMidTurnSteer(MidTurnSteerOutcome outcome)
    {
        var tag = outcome switch
        {
            MidTurnSteerOutcome.Accepted => "accepted",
            MidTurnSteerOutcome.FallbackQueue => "fallback_queue",
            MidTurnSteerOutcome.Replayed => "replayed",
            MidTurnSteerOutcome.Restored => "restored",
            MidTurnSteerOutcome.Lost => "lost",
            MidTurnSteerOutcome.Cancelled => "cancelled",
            MidTurnSteerOutcome.Unconfirmed => "unconfirmed",
            _ => throw new ArgumentOutOfRangeException(nameof(outcome), outcome, null),
        };
        MidTurnSteers.Add(1, new KeyValuePair<string, object?>("outcome", tag));
    }

    public static void RecordLlmError(string provider, string errorType, string execution = "local")
    {
        LlmErrors.Add(1,
            new KeyValuePair<string, object?>("provider", provider),
            new KeyValuePair<string, object?>("error_type", errorType),
            new KeyValuePair<string, object?>("execution", execution));
    }

    public static void RecordRateLimitHit(string provider, string status)
    {
        LlmRateLimitHits.Add(1,
            new KeyValuePair<string, object?>("provider", provider),
            new KeyValuePair<string, object?>("status", status));
    }

    public static void RecordMcpCall(string toolName, string outcome)
    {
        McpCalls.Add(1,
            new KeyValuePair<string, object?>("tool_name", MetricTagGuard.Tool(toolName)),
            new KeyValuePair<string, object?>("outcome", outcome));
    }

    public static void RecordMcpError(string toolName, string errorType)
    {
        McpErrors.Add(1,
            new KeyValuePair<string, object?>("tool_name", MetricTagGuard.Tool(toolName)),
            new KeyValuePair<string, object?>("error_type", errorType));
    }

    /// <summary>
    /// Начало хода с причиной промаха prompt cache. <paramref name="reason"/> уже сведён к
    /// замкнутому набору тегов (<see cref="TurnTelemetry.CacheMissReasonTag"/>).
    /// </summary>
    public static void RecordPromptCacheTurn(string reason)
    {
        PromptCacheTurns.Add(1, new KeyValuePair<string, object?>("reason", reason));
    }

    public static void RecordDifySyncError(string reason)
    {
        DifySyncErrors.Add(1,
            new KeyValuePair<string, object?>("reason", reason));
    }

    public static void RecordHeartbeat()
    {
        TelemetryHeartbeat.Add(1);
    }

    // Знакомство (план 2.10): started — без тегов, только счётчик события.
    public static void RecordIntroStarted() => IntroStarted.Add(1);

    /// <summary>
    /// Завершение знакомства с тегом <paramref name="via"/> (Б3). Значения — из кода
    /// ("interview"/"quick"/"declined"), поэтому без MetricTagGuard — но форма проверяется,
    /// чтобы случайный путь/свободный текст не завёл ряд (как у <see cref="RecordPresetApplied"/>).
    /// </summary>
    public static void RecordIntroCompleted(string via)
    {
        var tag = via is not null && via.Length <= 16
                  && via.All(c => char.IsAsciiLetterOrDigit(c))
            ? via : MetricTagGuard.Overflow;
        IntroCompleted.Add(1, new KeyValuePair<string, object?>("via", tag));
    }

    /// <summary>
    /// Решение по каркасу проекта. <paramref name="reason"/> — ключ пресета ("docs" / "dev" /
    /// "personal") или "none" при отказе: значения из кода, поэтому без MetricTagGuard —
    /// но форма всё равно проверяется, чтобы случайный путь/свободный текст не завёл ряд.
    /// </summary>
    public static void RecordPresetApplied(string reason)
    {
        var tag = reason is not null && reason.Length <= 16
                  && reason.All(c => char.IsAsciiLetterOrDigit(c))
            ? reason : MetricTagGuard.Overflow;
        IntroPresetApplied.Add(1, new KeyValuePair<string, object?>("reason", tag));
    }

    // ObservableGauges (sessions.active, websocket.connections) регистрируются
    // извне в задаче T9 через _meter.CreateObservableGauge — здесь только декларация
    // Meter-поля выше. Не плодить их здесь, чтобы не тащить runtime-зависимости.
}
