using System.Text.Json.Serialization;
using ClaudeHomeServer.Protocol;

namespace ClaudeHomeServer.Services.Llm;

/// <summary>
/// Паспорт одного хода глазами оркестратора фолбэка: чем кончился, сколько попыток стоил и на
/// какой паре «модель × провайдер» встал.
/// </summary>
/// <param name="SessionId">чат, в котором шёл ход.</param>
/// <param name="Outcome">
/// исход: success | failed | egress_down | interrupted | cancelled | crashed.
/// Отдельный egress_down — не педантизм: он отвечает на вопрос «виноват вендор или наш канал»,
/// а именно этот вопрос при разборе суток занимает больше всего времени.
/// </param>
/// <param name="Attempts">сколько попыток доставки сделано (1 — ход прошёл с первого раза).</param>
/// <param name="Substitutions">из них смен ТИПА поставщика (шаг цепочки/сторонний провайдер).</param>
/// <param name="EgressRetries">повторов той же пары из-за лежащего выхода в сеть.</param>
/// <param name="Chain">цепочка хода — модели пресета в порядке фолбэка.</param>
/// <param name="LastErrorClass">wire-имя класса последней ошибки (rate_limit, unreachable…).</param>
/// <param name="LastError">сырой текст последней ошибки, усечённый — для глаз, не для разбора.</param>
/// <param name="CacheMissReason">
/// причина промаха prompt cache первого вызова хода (<c>diagnostics.cache_miss_reason</c>
/// из result последней попытки): <c>None</c> — префикс прочитан без промаха; null — сигнала
/// кэша не было вовсе (сторонний провайдер или ход без кэша). Метрика
/// <c>ccs.prompt_cache.turns</c> считает ходы, а сколько токенов переписано — только здесь:
/// токены в OTel не едут (C4).
/// </param>
/// <param name="CacheMissedTokens">сколько входных токенов ушло мимо кэша (<c>cache_missed_input_tokens</c>).</param>
///
/// Этап 5, шаг 2: record переехал в Core (разрыв цикла Llm ⇄ Turn через шину событий хода):
/// `TurnCompleted` в Services/Turn/TurnEvents.cs держит ссылку на тип, чтобы подписчик
/// `TurnRunLog` заменил прямой finally-вызов в `FallbackLlmSessionAdapter` единственной
/// публикацией на шине (ADR-013 §1.1). Реализация record-а и связанных тип-сводок
// (`TurnRunSummary`/`TurnOutcomeStat`/`TurnErrorClassStat`) — здесь же; класс
// `TurnRunLog` со сбором/персистом остаётся в Main.
/// </summary>
public sealed record TurnRunPassport(
    string SessionId,
    DateTime StartedAt,
    DateTime EndedAt,
    int DurationSeconds,
    string Outcome,
    string? StartModel,
    string? StartProvider,
    string? FinalModel,
    string? FinalProvider,
    int Attempts,
    int Substitutions,
    int EgressRetries,
    IReadOnlyList<string> Chain,
    string? LastErrorClass,
    string? LastError,
    int ContextTokens,
    DateTime RecordedAt,
    PromptCacheMissReason? CacheMissReason = null,
    int? CacheMissedTokens = null)
{
    /// <summary>Ход не состоялся — человек увидел ошибку вместо ответа.</summary>
    [JsonIgnore]
    public bool Failed => Outcome is "failed" or "egress_down" or "crashed";

    /// <summary>
    /// Факт внутренних повторов CLI (событие system/api_retry) за ход: сколько раз
    /// headless-сессия сама переждала 429/529 внутри процесса, прежде чем отдать ход нам.
    /// С 2.1.246 CLI дотягивает оборванный ответ и может переждать 429/529 минутами:
    /// <see cref="Attempts"/>/<see cref="EgressRetries"/> — это НАШИ повторы (цепочка),
    /// а эти поля — сколько CLI молчал сам. 0/null — повторов не было (CLI не дотягивал).
    /// </summary>
    public int CliRetries { get; init; }

    /// <summary>Суммарное время ожидания внутренних повторов CLI (мс, сумма retry_delay_ms).</summary>
    public long CliRetryWaitMs { get; init; }

    /// <summary>Последний HTTP-статус внутренних повторов CLI (529/429); null — не было.</summary>
    public string? CliRetryLastStatus { get; init; }

    /// <summary>
    /// Ожидание хода в очереди сессии (на `_turnLock`) до начала обработки, мс; null — не замерено.
    /// Здесь только ожидание в очереди адаптера; ожидание прошлого хода в TurnIntake (отложенная
    /// доставка) в паспорт не пишется (решение 21eb0bcf §2б): метрика ccs.delivery.await_exit_ms,
    /// лог AwaitPreviousTurnExitAsync.
    /// </summary>
    public long? QueueWaitMs { get; init; }

    /// <summary>
    /// От начала обработки хода (после взятия `_turnLock`; ожидание в очереди — отдельно в
    /// <see cref="QueueWaitMs"/>) до готового промпта (снимок опубликован), мс; null — не замерено.
    /// </summary>
    public long? PromptAssemblyMs { get; init; }

    /// <summary>
    /// От старта процесса CLI до system/init, мс. null — процесс не спавнился на этом ходу
    /// (same-process ход живому процессу) или init не дошёл; не путать с 0.
    /// </summary>
    public long? SpawnToInitMs { get; init; }

    /// <summary>От system/init до первого stream_event/assistant основного агента, мс; null — не дошло.</summary>
    public long? InitToFirstEventMs { get; init; }

    /// <summary>
    /// От system/init до ПЕРВОГО СОДЕРЖИМОГО основного агента (content_block_start или первая
    /// дельта текста/размышления/инструмента), мс; null — не дошло. Отдельная защёлка к
    /// <see cref="InitToFirstEventMs"/>: локальный прокси отдаёт message_start до префилла, и
    /// первая метрика показывает 0,1–1,7 с, а настоящее содержимое приходит через десятки
    /// секунд (разбор карточки b8f329c6); размышления Claude без этой фазы невидимы вовсе.
    /// </summary>
    public long? FirstContentMs { get; init; }

    /// <summary>
    /// Процесс CLI был запущен на этом ходу — ЯВНЫЙ факт спавна, а не вывод из наличия
    /// <see cref="SpawnToInitMs"/>: null там смешивает «не спавняли» (same-process ход) и
    /// «спавняли, но init не дошёл». False — ход отдан живому процессу или замеры не собраны.
    /// </summary>
    public bool Spawned { get; init; }

    /// <summary>
    /// Контрибьюторы секций промпта, собиравшиеся дольше <see cref="TurnStartTimings.SlowSectionThresholdMs"/>:
    /// {ключ контрибьютора: мс}. null — медленных не было.
    /// </summary>
    public IReadOnlyDictionary<string, long>? SlowSections { get; init; }

    /// <summary>
    /// Длительность контрибьютора <c>recall-memory</c> (подбор личной памяти персоны по вопросу), мс.
    /// Отдельное поле к <see cref="SlowSections"/>: тот держит только значения строго выше порога
    /// <see cref="TurnStartTimings.SlowSectionThresholdMs"/>, и распределение фазы по нему не
    /// строится вовсе — медиана recall считается отсюда, при любом значении.
    /// null — контрибьютор на этом ходу не работал или замеры не собраны (не 0).
    /// </summary>
    public long? RecallMemoryMs { get; init; }

    /// <summary>
    /// Остановка несовместимого живого прогона прошлого хода (kill и ожидание его читателя, до 15 с), мс.
    /// Входит в <see cref="PromptAssemblyMs"/>: «PromptAssemblyMs − PrevRunStopWaitMs − сумма SlowSections» —
    /// невидимая часть сборки. null — останавливать было нечего.
    /// </summary>
    public long? PrevRunStopWaitMs { get; init; }

    /// <summary>
    /// От спавна процесса на этом ходу (<see cref="Spawned"/>) до первого байта его stdout
    /// (первой прочитанной строки цикла чтения), мс. null — процесса на ходу не спавнилось
    /// или он умер, не сказав ни слова. Отдельная фаза от <see cref="SpawnToInitMs"/>: та мерит
    /// до system/init, эта — до первого звука процесса; их разница — собственный старт CLI
    /// до init (разбор п.5.1 карточки b51880e5: ~2,5 с спавна на всех ходах — самый крупный
    /// дешёвый остаток, а что внутри него — MCP-handshake, плагины, --agents — видно только
    /// из этого разделения).
    /// </summary>
    public long? SpawnToFirstByteMs { get; init; }

    /// <summary>
    /// Число MCP-серверов в конфиге этого запуска: ключи собранного temp-конфига — ровно то,
    /// что поехало в --mcp-config. null — не замерено: ход откатился к внешнему базовому
    /// конфигу (его состав в месте сборки без дополнительного разбора файла не известен)
    /// или замеры не собраны. 0 — настоящий ноль: конфиг собран пустым.
    /// </summary>
    public int? McpServerCount { get; init; }

    /// <summary>
    /// Что ЗАПРОСИЛИ рассуждениями: сырое `Session.Effort` этого хода, до подмены под провайдера.
    /// null — усилие не запрашивалось (пустое значение) или ход не спавнил процесса (не замерено).
    /// Пара с <see cref="EffortApplied"/> — единственный след подмены: она видна только при
    /// requested ≠ applied (B2, карточка 348c6d65).
    /// </summary>
    public string? EffortRequested { get; init; }

    /// <summary>
    /// Что ФАКТИЧЕСКИ ушло в `--effort` после единственной точки подмены
    /// <c>LlmProviderRegistry.EffortFor</c>. null — флаг не ставился (родной Claude без запроса
    /// или провайдер без SupportedEfforts и DefaultEffort) либо замеры не собраны.
    /// </summary>
    public string? EffortApplied { get; init; }

    /// <summary>
    /// Журнал добавок идущего хода (W3-JOURNAL): сколько уникальных id принято в этот ход
    /// (Accepted). 0 — ход без уточнений (обычный путь).
    /// </summary>
    public int SteersAccepted { get; init; }

    /// <summary>
    /// Из них когда-либо перенесённых в текст следующей попытки суффиксом (Carried) —
    /// все id с этим прошлым, включая перешедшие дальше в Restored/Lost.
    /// </summary>
    public int SteersReplayed { get; init; }

    /// <summary>
    /// Возвращённых в очередь следующего хода через RestoreSteer (принятых сервером или
    /// уже стоявших там — дедуп по id считается возвращённым). </summary>
    public int SteersRestored { get; init; }

    /// <summary>
    /// Честно потерянных: RestoreSteer отказал или шва восстановления нет. Прямая метрика
    /// инварианта «без потерь»: nonzero — была причина смотреть лог журнала.
    /// </summary>
    public int SteersLost { get; init; }

    /// <summary>
    /// Снятых «Стоп» человека (W5-BLOCKERS п.3): недоказанные на момент прерывания — их исход
    /// больше не ни доказывается, ни восстанавливается автоматически. Отдельно от Lost: отказа
    /// восстановления не было, ход оборван человеком.
    /// </summary>
    public int SteersCancelled { get; init; }

    /// <summary>
    /// Волна 2 (CP2-00): физических записей history.json за ход (снапшоты SaveSnapshotAsync).
    /// 0 — настоящий ноль: ход был, записей не было. null — замеры не собраны (адаптер/тесты
    /// без ядра сессий, ранний сбой до первой записи).
    /// </summary>
    public int? HistorySaveCount { get; init; }

    /// <summary>Суммарное время всех записей history.json этого хода (мс); null — не замерено.</summary>
    public long? HistorySaveMsTotal { get; init; }

    /// <summary>Число tool_result за ход; null — замеры не собраны.</summary>
    public int? ToolResultCount { get; init; }

    /// <summary>
    /// Суммарное время обработки tool_result в read-loop этого хода (мс): от входа сообщения
    /// до конца его разбора (мутации аккумулятора + промежуточная запись). null — не замерено.
    /// </summary>
    public long? ToolResultHandlingMsTotal { get; init; }

    /// <summary>
    /// Суммарная занятость read-loop этого хода (мс) — время синхронной части обработки всех
    /// сообщений хода. В базовой точке включал промежуточные записи history.json; с H1
    /// горячие снимки идут через очередь записи, и в занятости остаются только барьеры.
    /// null — не замерено.
    /// </summary>
    public long? ReadLoopBusyMsTotal { get; init; }

    /// <summary>
    /// Волна 2 (H1): запросов к очереди записи (ScheduleSnapshot) за этот ход.
    /// В паре с historyQueueWriteCount даёт коалесцирование: несколько запросов окна —
    /// одна физическая запись. null — замеры не собраны.
    /// </summary>
    public int? HistoryQueueRequestCount { get; init; }

    /// <summary>Волна 2 (H1): попыток физической записи consumer'ом очереди за этот ход; null — не замерено.</summary>
    public int? HistoryQueueWriteCount { get; init; }

    /// <summary>Входов в DrainAsync сабагент-ватчера за ход; null — замеры не собраны.</summary>
    public int? DrainCalls { get; init; }

    /// <summary>Суммарное время DrainAsync (немедленный скан транскрипта сабагента), мс; null — не замерено.</summary>
    public long? DrainMsTotal { get; init; }

    /// <summary>
    /// Фактический движок хода (H5B, фича «Сменные харнессы CCS»): ключ харнесса
    /// (HarnessContract — claude-code | qwen-code | opencode-v2). null — паспорт записан
    /// адаптером без факта движка (старые записи журнала), а не «эталон по умолчанию».
    /// </summary>
    public string? HarnessKey { get; init; }

    /// <summary>
    /// Версия контракта CCS↔харнесс адаптера (HarnessContract.Version, член
    /// ILlmSessionAdapter.ContractVersion). null — факт не заявлен (см. HarnessKey).
    /// </summary>
    public string? ContractVersion { get; init; }
}

/// <summary>
/// Замеры фаз старта хода (ClaudeSession → паспорт хода). Поля nullable: null — фаза на этом
/// ходу не наблюдалась (например, повторно используемый процесс не спавнится).
/// </summary>
public sealed record TurnStartTimings(
    long? QueueWaitMs,
    long? PromptAssemblyMs,
    long? SpawnToInitMs,
    long? InitToFirstEventMs,
    IReadOnlyDictionary<string, long>? SlowSections,
    long? PrevRunStopWaitMs = null)
{
    /// <summary>От init до первого содержимого (см. TurnRunPassport.FirstContentMs); null — не дошло.</summary>
    public long? FirstContentMs { get; init; }

    /// <summary>На этом ходу был спавн процесса (факт NoteSpawn, а не факт init; см. TurnRunPassport.Spawned).</summary>
    public bool Spawned { get; init; }

    /// <summary>От NoteSpawn до первого байта stdout процесса (см. TurnRunPassport.SpawnToFirstByteMs); null — не спавнилось или не дошло.</summary>
    public long? SpawnToFirstByteMs { get; init; }

    /// <summary>Число MCP-серверов в собранном конфиге этого хода (см. TurnRunPassport.McpServerCount); null — не замерено.</summary>
    public int? McpServerCount { get; init; }

    /// <summary>Длительность контрибьютора recall-memory этого хода (см. TurnRunPassport.RecallMemoryMs); null — вклада не было.</summary>
    public long? RecallMemoryMs { get; init; }

    /// <summary>Сырое запрошенное усилие хода (см. TurnRunPassport.EffortRequested); null — не запрашивалось/не замерено.</summary>
    public string? EffortRequested { get; init; }

    /// <summary>Усилие после подмены EffortFor, ушедшее в --effort (см. TurnRunPassport.EffortApplied); null — флаг не ставился.</summary>
    public string? EffortApplied { get; init; }

    /// <summary>Порог (строго больше), с которого секция промпта попадает в паспорт.</summary>
    public const long SlowSectionThresholdMs = 500;

    /// <summary>
    /// Оставляет только секции строго дольше порога (граница полуоткрытая: ровно 500 мс — не медленная).
    /// Пусто → null, чтобы поле не писалось в паспорт.
    /// </summary>
    public static IReadOnlyDictionary<string, long>? SelectSlow(IReadOnlyDictionary<string, long> timingsMs)
    {
        var slow = timingsMs.Where(kv => kv.Value > SlowSectionThresholdMs)
            .ToDictionary(kv => kv.Key, kv => kv.Value, StringComparer.Ordinal);
        return slow.Count == 0 ? null : slow;
    }

    /// <summary>
    /// Замер контрибьютора <c>recall-memory</c> из снимка таймингов — отдельный от
    /// <see cref="SelectSlow"/>: берётся при любом значении (SelectSlow оставляет только выше
    /// порога, и распределения фазы по нему не собрать). Ключа нет — null, не 0; 0 — настоящий замер.
    /// Ключ — <c>PersonaRecallContributor.Key</c> (собрать ключ из другого слоя нельзя:
    /// Core не зависит от Turn).
    /// </summary>
    public static long? SelectMemory(IReadOnlyDictionary<string, long> timingsMs) =>
        timingsMs.TryGetValue("recall-memory", out var ms) ? ms : null;
}

/// <summary>
/// Факт внутренних повторов CLI (system/api_retry) за ход: сколько раз headless-сессия
/// сама переждала 429/529 внутри процесса, суммарное время ожидания (мс) и последний
/// HTTP-статус. Читается адаптером для паспорта хода (TurnRunPassport.CliRetries/
/// CliRetryWaitMs/CliRetryLastStatus). 0/null — повторов не было.
/// </summary>
public record CliRetryStats(int Count, long WaitMs, string? LastStatus);

/// <summary>
/// Метрики фаз записи истории за ход (волна 2, CP2-00): собирают TurnAccumulator (записи
/// снапшотов) и TurnCompletion (занятость read-loop), читает подписчик паспортов
/// (TurnPassports) перед записью в TurnRunLog. Все счётчики — дельта с последнего снятия:
/// TakeWritePhaseDelta у аккумулятора. null-поля в паспорт не пишутся — «не замерено».
/// </summary>
public sealed record TurnWritePhaseStats(
    int SaveCount,
    long SaveMsTotal,
    int ToolResultCount,
    long ToolResultHandlingMsTotal,
    long ReadLoopBusyMsTotal,
    // Метрики разреза H1: запросы к очереди и попытки её физических записей за ход
    int QueueRequestCount = 0,
    int QueueWriteCount = 0);

/// <summary>
/// Сводка по паспортам ходов: сколько ходов и с какой причиной встали.
/// Тип живёт рядом с `TurnRunPassport`, потому что поля ссылаются на исходный record
/// (`ByOutcome`/`ByErrorClass` — `IReadOnlyList<TurnOutcomeStat>/<TurnErrorClassStat>`).
/// Все три типа живут в Core как единая DTO-сводка.
/// </summary>
public record TurnRunSummary(
    int Turns,
    int Failed,
    IReadOnlyList<TurnOutcomeStat> ByOutcome,
    IReadOnlyList<TurnErrorClassStat> ByErrorClass);

public record TurnOutcomeStat(string Outcome, int Turns);

public record TurnErrorClassStat(string ErrorClass, int Turns);
