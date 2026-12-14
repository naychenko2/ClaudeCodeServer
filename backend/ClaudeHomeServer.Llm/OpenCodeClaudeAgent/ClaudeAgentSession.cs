using System.Collections.Concurrent;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Llm.Gateway;
using ClaudeHomeServer.Services.Llm.OpenCode;

namespace ClaudeHomeServer.Services.Llm.OpenCodeClaudeAgent;

// =================================================================================================
// Адаптер харнесса «opencode-claude-agent» (OC-ISO, шаг OC-2B; эпик 25d6beae, задача
// c22442db). Четвёртый ключ: OpenCode V2 (наружный контейнер) + неизменённый Claude Code
// (внутренний контейнер) — ОТДЕЛЬНЫЙ адаптер, а не режим внутри «opencode-v2» и не наследник
// эталонного адаптера Claude: своя пара файлов в OpenCodeClaudeAgent/, события — только через
// LlmSessionContext.OnMessage штатными ServerMessage, без имитации Claude-JSONL и без фолбэка
// (контракт H2C: адаптер возвращается реестром КАК ЕСТЬ).
//
// Композиция H4A-компонентов как есть (карточка: файлы OpenCode/* в master, без правок):
//  • ClaudeAgentProcess — запуск пары через шов ISplitHostLauncher, токен хода на жизнь пары,
//    готовность/версия /api/info; внутри — HTTP-клиент OpenCodeProcess (ApiBaseUrlOverride);
//  • OpenCodeEvents — SSE /api/event → ServerMessage с фильтрами области/векасти/поколения/
//    закрытия;
//  • OpenCodeControl / OpenCodeRecovery — контрольная плоскость и восстановление (права
//    once/reject, формы, inbox-уточнение, сжатие — как у H4B).
//
// Конкурентность (карточка OC-2B):
//  • два одновременных вызова (два чата одного владельца) — ДВЕ пары и два сокета: ключ
//    сессии «владелец/сессия» не пересекается (U13);
//  • ответ на разрешение — по «чат, ход, попытка, requestId»: claim-ключ адаптера составной,
//    а claim'ы СБРАСЫВАЮТСЯ на новой попытке (старый requestId новой попытки не блокирует);
//  • устаревший ответ: смерть СТАРОЙ попытки (после переподключения/смены Generation) отбрасывается
//    по сверке поколения — сверка+защёлка сторожа и инкремент+сброс перезапуска под ОДНИМ локом,
//    терминал — после повторной сверки поколений по уступу (блокер D-OC-2B-1): защёлка и терминал
//    НОВОЙ попытки не трогаются (U12 + гонка);
//  • отказ операции: обрыв моста, docker exec или SSE гасит пару — ход кончается ERROR, не
//    finished (OnProcessDiedAsync: ErrorMessage без ResultMessage(success)); исключение
//    наружу не выходит (ожидатель терминала разрешается, а не падает). Явные отказы
//    (защёлка U12, битые входы хода) — исключения по контракту; провал постановки хода
//    при уже заявленном терминале смерти ТИХИЙ выход — второго противоречивого сигнала
//    нет (PairDeathTerminalClaimed, RP-2B п.6).
//
// защёлка (M2B/U12): после обрыва пары автоматический повтор хода ЗАПРЕЩЁН — SendMessage
// отказывает, пока не будет явный новый запуск (StartAsync новой попытки сбрасывает защёлку).
//
// Границы шага: resume и запись привязки (BindNativeSession) — OC-3A (здесь привязка только
// читается — для отказов: чужой ключ — отказ, свой ключ с родным ID — «resume зона OC-3A»);
// гейт и регистрация в реестре — OC-2C; удаление и ветка истории — OC-3D (ClaudeAgentHistory:
// ветка/правка-откат — явный Unsupported). Фоновые one-shot не переключаются.
// =================================================================================================
public sealed class ClaudeAgentSession : ILlmSessionAdapter
{
    private readonly Session _info;
    private readonly LlmSessionContext _context;
    private readonly ISplitHostLauncher? _launcher;
    private readonly ServerTurnGateway? _serverGateway;
    private readonly string? _apiBaseUrl;
    private readonly TimeSpan _readyTimeout;
    private readonly string? _resolvedModel;
    private readonly IReadOnlyDictionary<string, string>? _serverEnv;

    private ClaudeAgentProcess? _process;
    private OpenCodeEvents? _events;
    private OpenCodeControl? _control;
    private OpenCodeRecovery? _recovery;
    private string? _nativeSessionId;
    private string _model = "";
    private int _disposed;
    // Хвост сторожа смерти ПОСЛЕДНЕЙ попытки (тестовый шов, RP-2B п.12): утверждения
    // «ноль событий» в ленте ожидаются по событию завершения хвоста, а не по окну
    // Task.Delay. Перезапуск подменяет поле — тест снимает значение сразу после
    // StartAsync и держит локальной переменной. В проде не читается.
    private Task? _deathWatch;
    // Поколение попытки: растёт на КАЖДОМ новом запуске. Асинхронные хвосты старой попытки
    // (сторож смерти) несут снимок и отбрасываются при расхождении (устаревший ответ).
    private long _generation;
    // Защёлка обрыва (U12/M2B): 1 — пара погасла вне запроса, автоматический повтор хода
    // запрещён; сбрасывается ТОЛЬКО явным новым запуском (StartAsync) — под тем же локом,
    // что инкремент поколения (блокер D-OC-2B-1).
    private int _faultLatched;
    // Лок сверки поколения (блокер D-OC-2B-1): «сверка+защёлка» сторожа смерти и
    // «инкремент+сброс защёлки» перезапуска — под ОДНИМ локом. Порядок прежней версии
    // «сброс защёлки → инкремент» оставлял окно: сторож СТАРОЙ попытки проходил сверку до
    // инкремента, а его действия (защёлка, ExitedMessage после уступа OnProcessDiedAsync)
    // ложились уже на НОВУЮ попытку. Под локом раскладка одна: либо сторож успел до
    // инкремента (его защёлку тут же сбрасывает перезапуск), либо инкремент уже
    // потреблён — смерть отбрасывается сверкой.
    private readonly object _generationGate = new();
    // Сериализация StartAsync самим адаптером (RP-2B п.9): вызывающие (TurnProcessHost)
    // сериализованы, но адаптер держит single-entry сам — два параллельных StartAsync
    // при мёртвой паре прошли бы сверку HasDied оба и создали бы ДВЕ пары, одна осталась
    // бы сиротой (второй процесс-сирота). Второй вызывающий ждёт первый, затем видит
    // живую пару и выходит.
    private readonly SemaphoreSlim _startGate = new(1, 1);
    // Маркер подавления tasks-тулзы на ход (RP-2B п.7, образец QwenSession:539–556):
    // пишется на постановке хода, сбрасывается в finally SendMessageAsync — в следующий
    // ход и в простой не утекает.
    private volatile int _currentTurnSuppressTasksExecute;
    private long _submittedTurnSeq;

    // Заявки ответов: составной ключ «чат|ход|попытка|requestId» (карточка OC-2B) —
    // повторный клик и поздний кадр прежнего прогона не плодят второго POST в тег.
    private readonly ConcurrentDictionary<string, byte> _permissionClaims =
        new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, byte> _formClaims =
        new(StringComparer.Ordinal);

    // Шов двойника (только тесты, гонка ClaudeAgentRace): задержка ПЕРЕД сверкой поколения
    // в стороже смерти — детерминированная точка разрыва «смерть — перезапуск — поздняя
    // смерть». В проде не подаётся (обычный путь: сверка без задержки).
    internal volatile Func<Task>? DeathWatchDelay;

    // Тестовый шов атомарности (RP-2B п.11, мутация «убрать lock»): точка вытеснения
    // МЕЖДУ сверкой поколения и защёлкой обрыва — под локом _generationGate. Под
    // исправлением перезапуск эту точку не вытесняет (ждёт тот же лок): защёлка
    // сторожа не может лечь на НОВУЮ попытку. В проде не подаётся (null).
    internal volatile Action? AfterGenerationCheck;

    // serverEnv — унаследованное/провайдерное окружение, из которого пара собирает среду
    // внутреннего Claude (allow-list SplitLaunchPolicy отбрасывает секреты — c3);
    // проводка — OC-2C.
    public ClaudeAgentSession(Session info, LlmSessionContext context,
        ISplitHostLauncher? launcher = null, ServerTurnGateway? serverGateway = null,
        string? apiBaseUrl = null, TimeSpan? readyTimeout = null, string? resolvedModel = null,
        IReadOnlyDictionary<string, string>? serverEnv = null)
    {
        _info = info;
        _context = context;
        _launcher = launcher;
        _serverGateway = serverGateway;
        _apiBaseUrl = apiBaseUrl;
        _readyTimeout = readyTimeout ?? TimeSpan.FromSeconds(90);
        _resolvedModel = resolvedModel;
        _serverEnv = serverEnv;
    }

    public Session Info => _info;

    public string HarnessKey => ClaudeAgentHarness.Key;

    // Возможности пилота — объявляется ТОЛЬКО доказанное (карточка c4: проверка Admit):
    // запуск пары, события, права once/reject, формы, inbox-уточнение и сжатие — на
    // контрольной плоскости H4B (переиспользуемой как есть); режим плана, субагенты/
    // потомки, effort-переключение, режимы прав, картинки, MCP-тулсеты — за границей шага
    // (false, а не «наверное есть»: одного false достаточно, чтобы возможность погасла).
    public LlmCapabilities Capabilities => LlmCapabilitiesCatalog.Claude with
    {
        Provider = ClaudeAgentHarness.Key,
        DisplayName = "Claude Agent (split)",
        HarnessKey = ClaudeAgentHarness.Key,
        SupportsPlanMode = false,
        SupportsCompact = true,
        SupportsMidTurnInput = true,
        SupportsAgents = false,
        SupportsEffort = false,
        SupportsPermissionModes = false,
        SupportsImages = false,
        SupportsMcp = false,
        TierStrong = null,
        TierMedium = null,
        TierWeak = null,
    };

    // Родной ID сессии OpenCode пары (свой формат тега «ses», не id чата CCS; не средство
    // аутентификации). До создания сессии — null: неизвестная родная сессия ≠ успешное
    // восстановление (контракт H2C).
    public string? NativeSessionId => _nativeSessionId;

    public bool HasLiveTurn => _events?.RunActive == true;
    public bool HasQueuedTurn => _events?.HasQueuedItem == true;
    public bool OrchestrationActive => false;
    public bool HasPendingBg => false;
    public bool HasTrackedBg => false;
    public bool HasTrackedCommandBg => false;
    public bool IsContinuationInFlight => false;
    public int CurrentTurnAgentDepth => 0;
    // Идущий ход — реакционный авто-ход постановщика на доклад делегированной задачи
    // (контракт ILlmSessionAdapter): маркер пишется на КАЖДОМ ходе по параметру
    // SendMessageAsync (RP-2B п.7 — параметр не игнорируется, свойство не константа).
    // Пилот tasks-MCP не проводил: фактическое подавление действий — задача бэкенда
    // (DenyOnDelegatedTurn-семантика), читающего это свойство, проводка — OC-2C.
    public bool CurrentTurnSuppressTasksExecute => Volatile.Read(ref _currentTurnSuppressTasksExecute) != 0;
    public long SubmittedTurnSeq => Interlocked.Read(ref _submittedTurnSeq);

    // Защёлка видна вызывающему: чат после обрыва пары не «занят ходом» — он ждёт
    // явного нового запуска. Продакшен-потребитель (TurnProcessHost снимает entry.Process
    // при обрыве и перезапускает чат) — проводка OC-2C (RP-2B п.2: до неё у свойства
    // нет продакшен-потребителей, они есть только в тестах; сам адаптер защёлку
    // честно держит: ходы отказывают, авто-повтора нет).
    internal bool FaultLatched => Volatile.Read(ref _faultLatched) == 1;

    // Хвост сторожа смерти последней попытки (тестовый шов, RP-2B п.12): ожидается
    // КАК СОБЫТИЕ, а не окном Task.Delay — утверждения «ноль событий» в ленте
    // становятся детерминированными после завершения хвоста. Тест снимает значение
    // сразу после StartAsync (перезапуск подменяет поле — старая ссылка остаётся).
    internal Task? CurrentDeathWatch => _deathWatch;

    // Швы тестов (internal — граница сборки, не публичный контракт):
    //  • IssuedTurnToken — токен хода живой пары (проверка c3: секрета и токена в запросе
    //    к шву НЕТ — сверяется содержимое запроса, а не только формулировка);
    //  • IsPermissionPending — висит ли карточка прав в ledger текущей попытки
    //    (детерминированное ожидание доставки ephemeral-кадра в тестах).
    internal string? IssuedTurnToken => _process?.IssuedTurnToken;
    internal bool IsPermissionPending(string requestId) => _events?.IsPendingPermission(requestId) == true;

    // ─── Жизненный цикл ─────────────────────────────────────────────────────────────────────

    public async Task StartAsync()
    {
        if (Volatile.Read(ref _disposed) == 1)
            throw new ObjectDisposedException(nameof(ClaudeAgentSession));

        // Сериализация адаптером СЕБЯ (RP-2B п.9): без неё два параллельных вызова
        // при мёртвой паре прошли бы сверку HasDied оба и создали бы ДВЕ пары — одна
        // осталась бы сиротой. Второй вызывающий ждёт первый, затем видит живую пару
        // и выходит (смысл перезапуска — «пара жива, делать нечего»).
        await _startGate.WaitAsync().ConfigureAwait(false);
        try
        {
            await StartCoreAsync().ConfigureAwait(false);
        }
        finally
        {
            _startGate.Release();
        }
    }

    private async Task StartCoreAsync()
    {
        // Мёртвая пара — НОВАЯ попытка (явное действие, не авто-повтор): старый ход
        // завершается честной ошибкой (обрыв — не «успех»), потоки событий старой попытки
        // гасятся, claim'ы сбрасываются. Инкремент поколения и сброс защёлки — НЕ здесь:
        // они заявляются одной точкой под локом _generationGate ниже (блокер D-OC-2B-1):
        // прежний порядок «сброс защёлки (до уборки) → инкремент (после валидации)»
        // оставлял окно, в котором хвост СТАРОЙ попытки ставил защёлку уже НОВОЙ.
        var existing = _process;
        var restart = false;
        if (existing is not null)
        {
            if (!existing.HasDied) return;
            restart = true;
            if (_events is not null) await _events.OnProcessDiedAsync().ConfigureAwait(false);
            if (_events is not null) await _events.DisposeAsync().ConfigureAwait(false);
            await existing.DisposeAsync().ConfigureAwait(false);
            _events = null;
            _control = null;
            _recovery = null;
            _nativeSessionId = null;
            _permissionClaims.Clear();
            _formClaims.Clear();
        }

        var ownerId = _context.OwnerId ?? _info.OwnerId;
        if (string.IsNullOrWhiteSpace(ownerId))
            throw new ClaudeAgentLaunchRefusedException(
                "Не определён владелец хода чата: харнесс «" + ClaudeAgentHarness.Key + "» "
                + "запускается только для чатов с владельцем (изоляция per-owner — пара "
                + "контейнеров на область владелец × чат, U13).");

        // Привязка движка: чат, закреплённый за ЧУЖИМ движком, сюда не пускаем (смешения
        // родных историй между движками нет). Своя привязка с родным ID — resume это зона
        // OC-3A: в OC-2B привязка не читается и не пишется, молчаливого создания новой
        // сессии поверх привязанной (подмены контекста) тоже нет — явный отказ.
        var bindingKey = _info.HarnessBinding?.HarnessKey?.Trim();
        if (!string.IsNullOrEmpty(bindingKey)
            && !string.Equals(bindingKey, ClaudeAgentHarness.Key, StringComparison.Ordinal))
            throw new ClaudeAgentLaunchRefusedException(
                $"Чат привязан к движку «{bindingKey}»: харнесс «{ClaudeAgentHarness.Key}» "
                + "не запускается — возврат на эталонный или другой движок это НОВЫЙ чат, а не "
                + "замена движка у существующего (смешения родных историй нет).");
        if (_info.HarnessBinding is { } bound
            && string.Equals(bound.HarnessKey?.Trim(), ClaudeAgentHarness.Key, StringComparison.Ordinal)
            && !string.IsNullOrWhiteSpace(bound.NativeSessionId))
            throw new ClaudeAgentLaunchRefusedException(
                "В привязке чата уже есть родная сессия движка: восстановление (resume) — зона "
                + "OC-3A. В OC-2B привязка не читается: новая сессия поверх привязанной не "
                + "создаётся (молчаливая подмена контекста недопустима).");

        var model = !string.IsNullOrWhiteSpace(_resolvedModel) ? _resolvedModel!
            : !string.IsNullOrWhiteSpace(_info.Model) ? _info.Model!
            : throw new ClaudeAgentLaunchRefusedException(
                "Харнесс «" + ClaudeAgentHarness.Key + "» запускается только с явной моделью "
                + "хода: проводка эффективной модели маршрута — зона OC-2C (умолчание сервера "
                + "пилоту не выдаётся — это была бы тихая подмена маршрута).");
        _model = model;

        // Поколение новой попытки и сброс защёлки — одна атомарная точка под локом
        // _generationGate (блокер D-OC-2B-1): сверка+защёлка сторожа смерти — под тем же
        // локом. Инкремент сначала потребляет старое поколение (поздний сторож уже не
        // пройдёт сверку), затем сброс защёлки снимает всё, что успел легитимно поставить
        // сторож старой. Сброс — только при перезапуске: явный запуск потребляет поколение,
        // у первого запуска защёлки сбрасывать нечего.
        long generation;
        lock (_generationGate)
        {
            generation = Interlocked.Increment(ref _generation);
            if (restart) Interlocked.Exchange(ref _faultLatched, 0);
        }
        var process = new ClaudeAgentProcess(new ClaudeAgentProcessOptions
        {
            OwnerId = ownerId,
            ChatId = _info.Id,
            RootPath = _context.RootPath,
            Model = model,
            Launcher = _launcher,
            Gateway = _serverGateway,
            ApiBaseUrl = _apiBaseUrl,
            ReadyTimeout = _readyTimeout,
            ServerEnv = _serverEnv,
        });
        _process = process;
        // Отказ запуска (шов/шлюз/адрес/версия/готовность) — ДО создания сессии и до любой
        // отправки: пара гасится внутри ClaudeAgentProcess.StartAsync (своим catch),
        // здесь остаток запуска закрывается dispose'ом (ноль сирот).
        try
        {
            await process.StartAsync().ConfigureAwait(false);
        }
        catch
        {
            await DisposeAsync().ConfigureAwait(false);
            throw;
        }

        // Сторож смерти единственный, и порядок эмиссий детерминирован: сначала события
        // (честный обрыв активного хода), потом ExitedMessage в ленту. Снимок поколения —
        // для отбрасывания смерти СТАРОЙ попытки (переподключение/смена попытки).
        // Хвост виден тестовому шву (RP-2B п.12): ожидается как событие, не окном времени.
        var watch = WatchDeathAsync(process, generation);
        _deathWatch = watch;

        // Хвост запуска после живой пары: создание родной сессии, доставка
        // SessionStartedMessage, подписка событий, запуск ридера. ЛЮБОЙ провал здесь
        // гасит пару и токен ПЕРЕД throw (отзыв токена + остановка пары): ноль запусков
        // — ноль остатков (RP-2B п.1: первая версия try покрывала только создание
        // сессии — throw из OnMessage(SessionStartedMessage) оставлял пару и токен
        // живыми без dispose). Родная сессия движка: свой id (идемпотентное создание
        // по id — повтор безопасен), формат тега «ses» (голый Guid реальным сервером
        // отклоняется). Resume здесь НЕТ (OC-3A): привязка не читается, каждая попытка
        // — новая сессия движка.
        try
        {
            _nativeSessionId = await CreateNativeSessionAsync(process).ConfigureAwait(false);

            await _context.OnMessage(new SessionStartedMessage(
                _nativeSessionId, false, _model, _info.Mode.ToWireToken(),
                _context.RootPath, ToolCount: 0, McpServers: null,
                Provider: ClaudeAgentHarness.Key, Capabilities, TurnWorktree: null,
                // Факты движка: ключ пилота и версия контракта CCS↔харнесс.
                HarnessKey: ClaudeAgentHarness.Key, ContractVersion: HarnessContract.Version)).ConfigureAwait(false);

            // Подписка на события — после создания родной сессии: кадры адресуются её id.
            var events = new OpenCodeEvents(process.Server, _nativeSessionId, _context.OnMessage, UpstreamOfRoute);
            _events = events;

            // Контрольная плоскость и восстановление — H4B как есть (единственный владелец
            // провала — OpenCodeRecovery; окно log.synced→SSE закрыто подпиской до чтения).
            var control = new OpenCodeControl(process.Server, _nativeSessionId);
            _control = control;
            var recovery = new OpenCodeRecovery(process.Server, control, events, _context.OnMessage);
            _recovery = recovery;
            events.OnStreamGap = () => recovery.ReplayGapAsync(CancellationToken.None);

            await events.StartAsync().ConfigureAwait(false);
        }
        catch
        {
            await DisposeAsync().ConfigureAwait(false);
            throw;
        }
    }

    private async Task WatchDeathAsync(ClaudeAgentProcess process, long generation)
    {
        await process.DiedTask.ConfigureAwait(false);
        // Намеренное погашение (dispose/отказ запуска) — не смерть: ленту не трогать.
        if (Volatile.Read(ref _disposed) == 1) return;
        // Шов двойника (тесты): точка разрыва гонки — задержка ПЕРЕД сверкой поколения.
        if (DeathWatchDelay is not null)
        {
            try { await DeathWatchDelay().ConfigureAwait(false); }
            catch { /* сбой шова — сверка поколения выполняется как обычно */ }
        }
        // Сверка поколения: смерть СТАРОЙ попытки (после смены попытки/переподключения)
        // отбрасывается — защёлка и терминал НОВОЙ попытки не трогаются, ExitedMessage
        // старой попытки в ленту новой не уходит (устаревший ответ, U12).
        // Сверка и защёлка — АТОМАРНО (тот же лок, что инкремент+сброс перезапуска,
        // StartAsync): поздний хвост не может застать защёлку между проверками — либо
        // сверка прошла, пока поколение старое (защёлку затем сбросит перезапуск),
        // либо поколение уже потреблено перезапуском и смерть отбрасывается здесь.
        lock (_generationGate)
        {
            if (Volatile.Read(ref _generation) != generation) return;
            // Тестовый шов атомарности (RP-2B п.11): точка вытеснения между сверкой
            // поколения и защёлкой — ВНУТРИ лока. Под исправлением перезапуск эту
            // точку не вытесняет (ждёт тот же лок _generationGate); без лока —
            // перезапуск проскакивает, а защёлка сторожа ложится на НОВУЮ попытку.
            AfterGenerationCheck?.Invoke();
            // Защёлка обрыва: ход автоматически не повторяется — нужен явный новый запуск.
            Interlocked.Exchange(ref _faultLatched, 1);
        }
        var events = _events;
        if (events is not null) await events.OnProcessDiedAsync().ConfigureAwait(false);
        // Повторная сверка после уступа (блокер D-OC-2B-1): OnProcessDiedAsync может быть
        // долгим (завершение активного хода) — если к моменту эмиссии началась НОВАЯ
        // попытка, ExitedMessage СТАРОЙ попытки в ленту новой не уходит (терминал новой
        // попытки не тронут). Окно «сверка → эмиссия» больше не накрывается перезапуском
        // целиком: инкремент перезапуска заявлен под локом, эмиссия — после повторной
        // сверки.
        //
        // Трасса инверсии (RP-2B п.8): между этой повторной сверкой и ПОСТАНОВКОЙ
        // ExitedMessage в очередь сессии в продакшен-цепочке точек приостановки НЕТ:
        // сверка и вызов OnMessage — соседние утверждения (между ними нет await);
        // OnMessage → OnMessageQueuedAsync ставит кадр в очередь сессии синхронно —
        // EnqueueAsync не содержит await внутри и возвращает ValueTask.CompletedTask
        // (SessionMessagePipeline.cs:124–177, постановка под локом), разосланный статус
        // идёт через ту же очередь (TurnCompletion.cs:650–653), резолв ожидателей
        // синхронен (TurnCompletion.cs:517–539). Перезапуск (инкремент поколения под
        // локом StartCoreAsync) не может вклиниться между сверкой и постановкой:
        // await уже завершённой Task продолжается на месте, без уступа. Единственная
        // точка приостановки — тестовый intercept OnMessage (двойник): гонку там
        // покрывают ClaudeAgentRace и ПоздняяСмертьСтаройПопытки_НеТрогаетНовуюПопытку.
        if (Volatile.Read(ref _generation) != generation) return;
        try { await _context.OnMessage(new ExitedMessage()).ConfigureAwait(false); }
        catch { /* ExitedMessage клиенту — best-effort */ }
    }

    private async Task<string> CreateNativeSessionAsync(ClaudeAgentProcess process)
    {
        // Паттерн тега: Session.ID — «^ses» (openapi.json v2.5.1); тело создания — как у H4A
        // (идемпотентность по id; модель маршрута провайдера пары — «claude-agent» не
        // используется: учётные данных у провайдера нет, ход идёт через внутренний Claude).
        var nativeId = OpenCodeContract.NewSessionId();
        var body = new Dictionary<string, object?>
        {
            ["id"] = nativeId,
            ["model"] = new Dictionary<string, string>
            {
                ["providerID"] = ClaudeAgentHarness.ProviderKey,
                ["id"] = _model,
            },
        };
        using var response = await process.Server
            .SendAsync(HttpMethod.Post, OpenCodeContract.SessionsPath, body, CancellationToken.None)
            .ConfigureAwait(false);
        if (!response.IsSuccessStatusCode)
            throw new InvalidOperationException(
                $"Сервер OpenCode пары не создал сессию: HTTP {(int)response.StatusCode}.");
        var text = await response.Content.ReadAsStringAsync(CancellationToken.None).ConfigureAwait(false);
        using var doc = JsonDocument.Parse(text);
        if (doc.RootElement.ValueKind == JsonValueKind.Object
            && doc.RootElement.TryGetProperty("id", out var idEl)
            && idEl.ValueKind == JsonValueKind.String && idEl.GetString() is { Length: > 0 } returned)
            return returned;
        return nativeId;
    }

    // ─── Ход ────────────────────────────────────────────────────────────────────────────────

    public async Task SendMessageAsync(string text, IReadOnlyList<string>? attachedPaths = null,
        int agentDepth = 0, bool suppressTasksExecute = false, string? turnModelOverride = null)
    {
        if (_disposed is 1 || _events is null || _process is null || _nativeSessionId is null)
            throw new InvalidOperationException(
                "Сессия пары не запущена: StartAsync не вызывался или завершился отказом.");
        // Защёлка обрыва (U12/M2B): после смерти пары ход НЕ повторяется автоматически —
        // явный отказ; новый запуск (StartAsync) — только явное действие, не retry.
        if (Volatile.Read(ref _faultLatched) == 1)
            throw new InvalidOperationException(
                "Пара контейнеров сессии погасла (обрыв): ход автоматически не повторяется — "
                + "нужен явный новый запуск сессии (защёлка U12).");
        // Делегированный ход: агентские тулзы пилот не подключает — ход агента из другого
        // чата сюда не ведём, отказ явный, а не тихое исполнение без урезания.
        if (agentDepth > 0)
            throw new InvalidOperationException(
                "Делегированные ходы (chats_send, agentDepth > 0) харнессом «"
                + ClaudeAgentHarness.Key + "» пока не поддерживаются: агентские тулзы пилота "
                + "не подключены.");
        // Смена модели хода в OC-2B не поддерживается (switchModel — контрольная плоскость
        // пары, но походовая проводка override — вне шага): явный отказ, не тихий игнор.
        if (turnModelOverride is not null)
            throw new InvalidOperationException(
                "Смена модели на лету харнессом «" + ClaudeAgentHarness.Key + "» пока не "
                + "поддерживается: модель хода фиксирована при запуске пары.");
        // Второй ход отклоняется от ArmRun ДО терминала (занятость заявлена атомарно —
        // гонка двух отправок отклоняется второй; образец H4A, блокер C-H4A-4).
        if (_events.RunBusy)
            throw new InvalidOperationException(
                "У сессии пары уже идёт ход: повторная отправка во время активного хода "
                + "отклонена (терминал один на ход/попытку).");

        // Маркер suppressTasksExecute пишется ровно на этот ход и сбрасывается в finally
        // (образец QwenSession:539–556): параметр вызывающего НЕ игнорируется,
        // CurrentTurnSuppressTasksExecute не константа (RP-2B п.7).
        Volatile.Write(ref _currentTurnSuppressTasksExecute, suppressTasksExecute ? 1 : 0);
        try
        {
            // Постановка хода — через контрольную плоскость H4B как есть: id сообщения
            // «msg_» — ключ идемпотентности; неизвестный исход НЕ повторяется действием,
            // а сверяется по истории (RecoveryRace).
            var messageId = OpenCodeContract.NewMessageId();
            var body = new Dictionary<string, object?> { ["id"] = messageId, ["text"] = text };
            if (attachedPaths is { Count: > 0 })
            {
                var files = new List<Dictionary<string, string>>();
                foreach (var path in attachedPaths)
                {
                    if (!Uri.TryCreate(path, UriKind.Absolute, out var uri))
                        throw new InvalidOperationException(
                            $"Путь вложения не абсолютный: {path} — OpenCode принимает file: URI.");
                    files.Add(new Dictionary<string, string> { ["uri"] = uri.AbsoluteUri });
                }
                body["files"] = files;
            }

            var control = _control
                ?? throw new InvalidOperationException("Контрольная плоскость пары не создана (StartAsync).");
            _events.ArmRun();
            Interlocked.Increment(ref _submittedTurnSeq);
            var submit = await control
                .SubmitPromptAsync($"{OpenCodeContract.SessionsPath}/{_nativeSessionId}/prompt",
                    body, CancellationToken.None)
                .ConfigureAwait(false);
            if (submit == OpenCodePromptSubmit.Refused)
            {
                // Смерть пары уже честно завершила этот ход (терминал ProcessDied):
                // бросок поверх терминала — второй, ПРОТИВОРЕЧИВЫЙ сигнал (RP-2B п.6).
                if (PairDeathTerminalClaimed) return;
                // Явный отказ сервера (4xx): действие не состоялось — ожидатель не висит вечно.
                _events.CancelRun();
                throw new InvalidOperationException(
                    "Сервер OpenCode пары отклонил постановку хода (4xx): ход не отправлен.");
            }
            if (submit == OpenCodePromptSubmit.Unknown)
            {
                // Исход неизвестен (5xx/обрыв ПОСЛЕ отправки): ПОВТОР ДЕЙСТВИЯ ЗАПРЕЩЁН —
                // сверка постановки по сохранённому ID с историей (RecoveryRace).
                var exists = await control.MessageExistsAsync(messageId, CancellationToken.None)
                    .ConfigureAwait(false);
                if (exists == false)
                {
                    // Тот же противоречивый сигнал, что и у Refused (RP-2B п.6):
                    // терминал смерти — единственный сигнал этого хода.
                    if (PairDeathTerminalClaimed) return;
                    _events.CancelRun();
                    throw new InvalidOperationException(
                        "Постановка хода не состоялась: сервер пары не ответил, и сообщение с этим "
                        + "id в истории сессии отсутствует.");
                }
                if (exists is null)
                {
                    // И «сверка недоступна» — не второй сигнал поверх терминала смерти.
                    if (PairDeathTerminalClaimed) return;
                    _events.CancelRun();
                    throw new InvalidOperationException(
                        "Исход постановки хода неизвестен: сервер пары не ответил, и история "
                        + "сессии недоступна для сверки — явная остановка вместо повтора действия.");
                }
                // exists == true: ход принят движком — ждём терминал.
            }
            // Терминал один на ход: успех/отказ/прерывание приходят из потока событий
            // (durable); смерть пары рвёт ход честной ОШИБКОЙ (OnProcessDiedAsync) —
            // обрыв не «успех». Исключение наружу при смерти пары НЕ выходит: ожидатель
            // разрешается терминалом ProcessDied, а ветки провала постановки при уже
            // заявленном терминале смерти завершаются тихо (PairDeathTerminalClaimed —
            // RP-2B п.6); явные отказы (защёлка, битый вход) — исключение по контракту.
            await _events.WaitForTerminalAsync(CancellationToken.None).ConfigureAwait(false);
        }
        finally
        {
            // Маркер хода гасится на ЛЮБОМ выходе (штатном, отказе, исключении):
            // в следующий ход и в простой не утекает (образец QwenSession:551–556).
            Volatile.Write(ref _currentTurnSuppressTasksExecute, 0);
        }
    }

    // Смерть пары уже claim'ила терминал этого хода (OnProcessDiedAsync: защёлка +
    // ProcessDied): ветка провала постановки не добавляет ВТОРОЙ, противоречивый
    // сигнал — throw поверх терминала (RP-2B п.6: ProcessDied-терминал эмитится,
    // затем SendMessage бросает — два противоречивых сигнала). Ход завершён смертью —
    // SendMessageAsync заканчивается тихо, сигнал один: ErrorMessage в ленте.
    // Смерть ДО ArmRun (терминал не claim'лен, LastTerminal=None) — НЕ тихий выход:
    // хода не было, отказ постановки остаётся исключением.
    private bool PairDeathTerminalClaimed =>
        Volatile.Read(ref _faultLatched) == 1
        && _events?.LastTerminal == OpenCodeRunTerminal.ProcessDied;

    // «Стоп»: POST /interrupt БЕЗ resume=true + отмена висящих форм (образец H4B/H4A):
    // best-effort, без исключения в вызывающего (гасим намеренно).
    public void Interrupt()
    {
        var control = _control;
        var events = _events;
        if (control is null || events is null) return;
        _ = Task.Run(async () =>
        {
            try
            {
                await control.InterruptAsync().ConfigureAwait(false);
                foreach (var formId in events.PendingFormIds)
                {
                    try
                    {
                        await control.CancelFormAsync(formId, "Ход остановлен пользователем", CancellationToken.None)
                            .ConfigureAwait(false);
                    }
                    catch (Exception ex)
                    {
                        Console.Error.WriteLine(
                            $"[ClaudeAgentSession] Форма {formId} не отменена при остановке: {ex.Message}");
                    }
                }
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine(
                    $"[ClaudeAgentSession] Interrupt не доставлен ({control.SessionId}): {ex.Message}");
            }
        });
    }

    // ─── Операции управления (OpenCodeControl H4B как есть) ─────────────────────────────────

    public async Task CompactAsync()
    {
        var control = _control ?? throw new InvalidOperationException(
            "Сессия пары не запущена: StartAsync не вызывался или завершился отказом.");
        await control.CompactAsync(OpenCodeContract.NewMessageId(), CancellationToken.None)
            .ConfigureAwait(false);
    }

    // Ответ на права: behavior allow|deny|allow_always → decision once|reject.
    // «Всегда» В ТЕГ не уходит (инвариант H4B, c4: СубагентНеНаследуетAlways): бессрочное
    // разрешение помнит CCS, тегу посылается ОДНОВРЕМЕННОЕ разрешение текущего запроса.
    // Просроченный ответ (requestId вне ledger: карточка не заявлена этому поколению,
    // урегулирована движком или отменена) — ноль действий. Claim-ключ составной
    // «чат|ход|попытка|requestId» (карточка OC-2B): claim'ы новой попытки не наследуют
    // claim'ы старой, повторный клик — одно решение на requestId.
    public void RespondPermission(string requestId, string behavior)
    {
        var control = _control;
        var events = _events;
        if (control is null || events is null) return; // до StartAsync отвечать некуда
        if (!events.IsPendingPermission(requestId))
        {
            Console.Error.WriteLine(
                $"[ClaudeAgentSession] Ответ на право просрочен ({requestId}): запрос не висит — ноль действий.");
            return;
        }
        var decision = behavior switch
        {
            "allow" => "once",
            "deny" => "reject",
            // «Всегда» — не наследуется: тегу уходит однократность (c4).
            "allow_always" => "once",
            _ => null,
        };
        if (decision is null)
        {
            Console.Error.WriteLine(
                $"[ClaudeAgentSession] Неизвестный behavior права '{behavior}' — явный отказ (не молчаливое согласие).");
            return;
        }
        var claimKey = ClaimKey(requestId);
        if (!_permissionClaims.TryAdd(claimKey, 0)) return;
        var captured = decision;
        _ = Task.Run(async () =>
        {
            try
            {
                await control.ReplyPermissionAsync(requestId, captured, CancellationToken.None)
                    .ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                // Сбой доставки: claim снимается — повтор с валидным решением доходит до тега.
                _permissionClaims.TryRemove(claimKey, out _);
                Console.Error.WriteLine(
                    $"[ClaudeAgentSession] Ответ на право не доставлен ({requestId}): {ex.Message}");
            }
        });
    }

    // Ответ на вопрос (форму): toolUseId — id формы тега, updatedInputJson — {"answers": {...}}.
    // Отмена — ОТДЕЛЬНАЯ операция (зовётся из Interrupt). Просроченный ответ — ноль
    // действий; claim — один на форму в пределах попытки (ключ составной, как у прав).
    public void AnswerQuestion(string toolUseId, string updatedInputJson)
    {
        var control = _control;
        var events = _events;
        if (control is null || events is null) return;
        if (!events.IsPendingForm(toolUseId))
        {
            Console.Error.WriteLine(
                $"[ClaudeAgentSession] Ответ на вопрос просрочен ({toolUseId}): форма не висит — ноль действий.");
            return;
        }
        var claimKey = ClaimKey(toolUseId);
        if (!_formClaims.TryAdd(claimKey, 0)) return;
        var json = updatedInputJson;
        _ = Task.Run(async () =>
        {
            try
            {
                await control.ReplyFormAsync(toolUseId, json, CancellationToken.None).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                _formClaims.TryRemove(claimKey, out _);
                Console.Error.WriteLine($"[ClaudeAgentSession] Ответ на вопрос не доставлен ({toolUseId}): {ex.Message}");
            }
        });
    }

    // План: режима плана у пилота нет (SupportsPlanMode=false) — no-op по контракту H2C,
    // не молчаливое одобрение.
    public void RespondPlan(string requestId, bool approve, string? feedback) { }

    // Режимы прав на лету: живого канала смены режима у пары нет — честный false.
    public bool TrySetPermissionModeLive(ClaudeMode mode) => false;

    // Смена модели (switchModel контрольной плоскости). КОНТРАКТ возврата (RP-2B п.10 —
    // форма прежняя: так же у H4A и OpenCodeSession, вызывающий результат не ждёт):
    // true — ЗАЯВКА ПРИНЯТА К ОТПРАВКЕ (поставлена в fire-and-forget Task.Run);
    // факт отправки и результат HTTP видят только в журнале, вызывающий результат
    // не получает. Разбор модели — ДО приёмки: чужой провайдер/битый вход — false
    // СИНХРОННО, ноль запросов к тегу. Сменой на синхронный await этот контракт не
    // делают: вызывающий висел бы на мёртвом сервере (смерть пары — не редкость U12).
    // Модель разбирается с провайдером ПАРЫ (ClaudeAgentHarness.ProviderKey
    // «claude-agent» — под этим providerID сессия создана, CreateNativeSessionAsync):
    // контрольная плоскость H4B (ParseModelRef/SwitchModelAsync) зашита на «ccs-gw» —
    // файла ХАРН здесь не правят, а у сервера этой пары провайдера ccs-gw нет (блокер
    // D-OC-2B-2: голая модель уходила POST /model к несуществующему провайдеру — тихий
    // провал, а «claude-agent/<модель>» отбивалась как «чужой провайдер» — смена модели
    // не работала ни для одного входа). Запрос идёт напрямую через HTTP-клиент пары
    // (OpenCodeProcess как есть), тем же телом POST /session/{id}/model. Чужой провайдер
    // — явный отказ ДО отправки, тихой подмены нет.
    public bool TrySetModelLive(string model)
    {
        var control = _control;
        var process = _process;
        var nativeId = _nativeSessionId;
        if (control is null || process is null || nativeId is null
            || Volatile.Read(ref _disposed) == 1) return false;
        string modelId;
        try { modelId = ParsePairModelRef(model); }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[ClaudeAgentSession] Смена модели отклонена: {ex.Message}");
            return false;
        }
        _ = Task.Run(async () =>
        {
            try
            {
                var body = new Dictionary<string, object?>
                {
                    ["model"] = new Dictionary<string, string>
                    {
                        ["id"] = modelId,
                        ["providerID"] = ClaudeAgentHarness.ProviderKey,
                    },
                };
                using var response = await process.Server
                    .SendAsync(HttpMethod.Post, OpenCodeContract.SessionModelPath(nativeId), body,
                        CancellationToken.None)
                    .ConfigureAwait(false);
                if (!response.IsSuccessStatusCode)
                    Console.Error.WriteLine(
                        $"[ClaudeAgentSession] Модель не переключена ({model}): сервер пары "
                        + $"вернул HTTP {(int)response.StatusCode}.");
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine(
                    $"[ClaudeAgentSession] Модель не переключена ({model}): {ex.Message}");
            }
        });
        return true;
    }

    // Разбор «provider/model» с провайдером пары (блокер D-OC-2B-2): без «/» — модель
    // провайдером пары (claude-agent); со своим префиксом — id модели; чужой префикс или
    // пустой id — явный отказ (пилот работает только под своим провайдером: тихая смена
    // провайдера недопустима).
    private static string ParsePairModelRef(string model)
    {
        if (string.IsNullOrWhiteSpace(model))
            throw new ArgumentException("Модель пуста: switchModel требует явную модель.", nameof(model));
        var slash = model.IndexOf('/');
        if (slash < 0) return model;
        var providerId = model[..slash];
        var modelId = model[(slash + 1)..];
        if (!string.Equals(providerId, ClaudeAgentHarness.ProviderKey, StringComparison.Ordinal))
            throw new InvalidOperationException(
                $"Модель «{model}» указывает на чужого провайдера «{providerId}»: пара работает "
                + $"только под провайдером «{ClaudeAgentHarness.ProviderKey}» — тихая смена "
                + "провайдера недопустима.");
        if (string.IsNullOrWhiteSpace(modelId))
            throw new ArgumentException($"Модель «{model}» без id модели.", nameof(model));
        return modelId;
    }

    // Уточнение ИДУЩЕГО хода: inbox-постановка delivery=steer (как у H4B). TurnEnded —
    // живого хода нет; неизвестный исход — Unconfirmed (повтор действия запрещён).
    public async Task<SteerOutcome> TrySteerAsync(string text, string steerId)
    {
        var control = _control;
        var events = _events;
        if (control is null || events is null) return SteerOutcome.Unsupported;
        if (string.IsNullOrWhiteSpace(text) || string.IsNullOrWhiteSpace(steerId))
            return SteerOutcome.Unsupported;
        if (!events.RunActive) return SteerOutcome.TurnEnded;
        return await control
            .SteerAsync(text, OpenCodeContract.ToTagMessageId(steerId), "steer", CancellationToken.None)
            .ConfigureAwait(false);
    }

    public bool HasSteerEcho(string steerId) =>
        _events?.HasSteerEcho(OpenCodeContract.ToTagMessageId(steerId)) == true;

    // Составной claim-ключ «чат|ход|попытка|requestId» (карточка OC-2B): чат — instance
    // адаптера (Id в ключ для наглядности журнала), ход — номер поданного хода, попытка —
    // поколение. Claim'ы старой попытки новой попытке не мешают (словари чистятся при
    // перезапуске, а generation-компонента не даёт ключам столкнуться).
    private string ClaimKey(string requestId) =>
        string.Create(System.Globalization.CultureInfo.InvariantCulture,
            $"{_info.Id}|{Interlocked.Read(ref _submittedTurnSeq)}"
            + $"|{Volatile.Read(ref _generation)}|{requestId}");

    // ─── Уборка ─────────────────────────────────────────────────────────────────────────────

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) == 1) return;
        // Сначала события (фильтр «закрыто» + отмена ридера + разблокировка ожидающих),
        // потом пара: гашение контейнеров и отзыв токена хода.
        if (_events is not null) await _events.DisposeAsync().ConfigureAwait(false);
        if (_process is not null) await _process.DisposeAsync().ConfigureAwait(false);
        GC.SuppressFinalize(this);
    }

    // Фактический маршрут шлюза живого токена (учётка/модель хода в ResultMessage) —
    // источник правды тот же, что у H4A: ServerTurnGateway.CurrentRoute.
    private (string? Provider, string? Model)? UpstreamOfRoute()
    {
        var turnId = _process?.GatewayTurnId;
        if (turnId is null || _serverGateway is null) return null;
        return _serverGateway.CurrentRoute(turnId) is { } route
            ? (route.ProviderKey ?? route.SubscriptionKey,
               route.Kind == GatewayUpstreamKind.Provider ? route.Model : null)
            : null;
    }
}