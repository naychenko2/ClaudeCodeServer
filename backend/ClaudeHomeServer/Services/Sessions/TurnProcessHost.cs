using System.Collections.Concurrent;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;

namespace ClaudeHomeServer.Services.Sessions;

// Хост процесса CLI (S3-5, docs/research/session-manager-split-2026-11.md §1 «процесс», §2):
// старт процесса сессии и его переподключение, «Стоп» человека и реанимация зависшего чата,
// ответы на карточки взаимодействия (разрешение/вопрос/план), ручная компакция, ожидание
// устройства локального проекта и гашение всех процессов при остановке сервера. Тела
// перенесены из SessionManager дословно; фасад держит делегирующие обёртки прежних
// сигнатур — на них сидят точки входа (хаб, контроллеры, авто-возобновление).
//
// Зависимостей десять (сторож SessionCoreShapeGuardTests правило 2): фабрика адаптеров,
// сборщик контекста запуска, стор, история, маршрут, очередь, гейт устройства, проекты,
// ленивый шов ITurnStarter (разбор очереди при готовности устройства — приём хода живёт
// у фасада до S3-7) и шина событий хода (её передают контексту запуска).
//
// Отклонения от таблицы плана §2 (каждое — с комментарием у места; отдельным решением они не
// подтверждены — на проверке у Александра):
// — ReviveStuckSession(Async) и StopClosedExecutorProcess остаются здесь, а не в TurnRecovery:
//   их единственный вызывающий — InterruptCore и join-а TaskExecutionService; ребро
//   Host→Recovery из таблицы плана убрано совсем;
// — конфиг (IConfiguration) в конструктор не взят: ни одно тело этой роли его не читает
//   (DataDir и SystemPromptViaFile относятся к контексту и живут в фабрике); вместо него —
//   шина событий, которую требует StartNewSessionAsync;
// — EnqueueBypassTurn и BuildEnqueueBypass здесь (очередь — дело этой роли), фабрика
//   получает готовый колбэк параметром Build;
// — сквозной счётчик прогонов (_runSeq) переезжает сюда как static NextRunId(): оставшиеся
//   места фасада (конец хода, приём хода) зовут тот же метод — счётчик остаётся одним
//   на процесс, как задумано (RunId различает прогоны одной сессии).
// Класс public по той же причине, что и роли S3-2…S3-4: его принимает публичный конструктор
// фасада (internal-тип в публичном конструкторе — CS0051). Вовне он не назван ни одним типом:
// граница держит сторож правила 4.
public sealed class TurnProcessHost
{
    private readonly Llm.ILlmSessionAdapterFactory _adapters;
    private readonly TurnLaunchContextFactory _factory;
    private readonly SessionStore _store;
    private readonly SessionHistory _sessionHistory;
    private readonly CliRoute _route;
    private readonly PendingQueueService _queue;
    private readonly Execution.IProjectDeviceGate? _deviceGate;
    private readonly ProjectManager _projects;
    private readonly Lazy<ITurnStarter> _turnStarter;
    private readonly Turn.ITurnEventBus? _turnEvents;
    private readonly ILogger<TurnProcessHost> _log;

    // Конструктор internal: параметр TurnLaunchContextFactory — internal-тип (его сигнатура
    // держит internal-шов с internal TurnAccumulator, CS0051). Класс при этом public: его
    // принимает публичный конструктор фасада. DI собирает роль не type-activation, а лямбдой
    // AddSessionCore — internal-конструктор для неё доступен.
    internal TurnProcessHost(Llm.ILlmSessionAdapterFactory adapters, TurnLaunchContextFactory factory,
        SessionStore store, SessionHistory sessionHistory, CliRoute route, PendingQueueService queue,
        Execution.IProjectDeviceGate? deviceGate, ProjectManager projects,
        Lazy<ITurnStarter> turnStarter, Turn.ITurnEventBus? turnEvents, ILogger<TurnProcessHost> log)
    {
        _adapters = adapters;
        _factory = factory;
        _store = store;
        _sessionHistory = sessionHistory;
        _route = route;
        _queue = queue;
        _deviceGate = deviceGate;
        _projects = projects;
        _turnStarter = turnStarter;
        _turnEvents = turnEvents;
        _log = log;
    }

    private ConcurrentDictionary<string, SessionEntry> _sessions => _store.Sessions;

    // Сквозной счётчик прогонов адаптера (SessionEntry.RunId): один на процесс сервера —
    // сравниваются только прогоны одной сессии, глобальная уникальность лишь упрощает отладку.
    // (S3-5: поле переехало из фасада; оставшиеся места фасада — голосовой ход, приём хода —
    // зовут этот метод, поэтому счётчик остаётся единственным на процесс.)
    private static long _runSeq;
    internal static long NextRunId() => Interlocked.Increment(ref _runSeq);

    // Авто-фейловер пула подписок перед ходом (подготовка к S3-7, вердикт архитектора 07.11):
    // тело — в CliRoute («тихий failover — вопрос пула и профиля»), а приём хода не получает
    // одиннадцатую зависимость маршрут: он доходит до него через этот хост, у которого
    // маршрут уже есть. Делегация ровно та же, что у фасадной обёртки SessionManager.
    internal void TryPoolFailover(string sessionId, SessionEntry entry) => _route.TryPoolFailover(sessionId, entry);

    // Шина событий хода — тот же синглтон DI, что держит фасад. Ядру приёма хода она нужна,
    // чтобы издать факт о человеческом сообщении (turn/human-message-accepted): одиннадцатой
    // зависимости TurnIntake она не даёт — тот же путь делегации, что у TryPoolFailover выше
    // (правило 2 сторожа формы ядра). null — шина не резолвилась (сборка без DI): события нет.
    internal Turn.ITurnEventBus? TurnEvents => _turnEvents;

    // --- Старт и переподключение процесса ---

    // Начало нового процесса сессии (тело переехало из StartNewSessionAsync).
    // ClaudeSessionId приходит не только от CLI: параметр resumeSessionId тела запроса
    // (POST /sessions, /chats, /personas/{id}/chats) садится в него как есть. А дальше он
    // становится ИМЕНЕМ ПАПКИ в data/sessions и именем файла транскрипта, которые при
    // удалении чата удаляются рекурсивно — «..» в значении увел бы удаление на всю папку
    // data (projects.json, users.json, история, сторы персон и задач). Единая точка старта
    // любой сессии, поэтому гейт стоит здесь; сообщение уходит клиенту как 400.
    internal async Task StartNewSessionAsync(Session session, string rootPath, string? rawSystemPrompt,
        Func<IReadOnlyList<PermissionRule>>? permissionRules)
    {
        if (session.ClaudeSessionId is { } resumeId && !Llm.TranscriptMigrator.IsSafeSessionId(resumeId))
            throw new InvalidOperationException(
                "Недопустимый resumeSessionId: разрешены только буквы, цифры, дефис и подчеркивание");

        // Ключ истории до первого ответа агента — id чата (HistoryKeyOf): иначе внеходовые
        // записи в свежий чат (карточки нитей картинок) жили бы только в памяти.
        // (S3-5: аккумулятор создаёт роль истории — её ключ и её лок; запись появляется
        // в реестре уже с аккумулятором, как и раньше.)
        var entry = new SessionEntry { Info = session };
        await _sessionHistory.EnsureAccumulatorAsync(entry);
        var accumulator = entry.Accumulator!;

        _queue.AttachPendingPersistence(entry);
        _sessions[session.Id] = entry;

        var ownerId = _store.ResolveOwnerId(session);

        // Чат в отдельном worktree: рабочая папка сессии — его дерево, не корень проекта
        // (корень запоминаем — он fallback для slice графа, пока свой граф дерева не построен)
        var projectRoot = rootPath;
        rootPath = CliRoute.EffectiveRoot(session, rootPath);

        // Идентификатор прогона несёт колбэк: по нему OnMessageAsync отличает exited этого
        // прогона от позднего exited доживающего (см. SessionEntry.DrainOnExitedRun)
        var runId = NextRunId();

        // Отказ старта (гейты И1-бис/И3, сбой адаптера) не оставляет чат в реестре: иначе он
        // висит в списках владельца без процесса. Исключение уходит вызывающему как раньше.
        try
        {
            var context = _factory.BuildForNewSession(session, ownerId,
                session.ProjectId is { } launchProjectId ? _projects.GetById(launchProjectId) : null,
                rootPath, projectRoot, rawSystemPrompt, permissionRules, accumulator, runId,
                BuildEnqueueBypass(session.Id), _turnEvents,
                _route.ConfigRootFor(ownerId, session.Provider),
                // ADR-016: правило «транскрипт на диске сервера» — одна запись, в CliRoute
                _route.TranscriptOnServer(session),
                BuildRestoreSteer(session.Id));
            var adapter = _adapters.Create(session, context);
            entry.Process = adapter;
            entry.RunId = runId;
            // Идентичность ЖИВОГО процесса (D-H2E, вердикт C-H2E блокер 3): присваивается
            // только здесь-то вместе с Process — отказ реплики и голосовой ход двигают RunId,
            // но не ProcessRunId; claim сверяет карточку с ProcessRunId (ClaimInteractionAnswer)
            entry.ProcessRunId = runId;

            await adapter.StartAsync();
            _store.SaveSessions();
        }
        catch
        {
            _sessions.TryRemove(session.Id, out _);
            throw;
        }
    }

    internal async Task EnsureProcessAsync(string sessionId, SessionEntry entry)
    {
        // Сериализуем весь check-then-act под per-entry локом: иначе два конкурентных хода
        // создали бы два адаптера одной сессии (см. EnsureLock).
        await entry.EnsureLock.WaitAsync();
        try
        {
            await EnsureProcessCoreAsync(sessionId, entry);
        }
        finally { entry.EnsureLock.Release(); }
    }

    // Аккумулятор истории — часть контекста запуска хода (его ключ и лок держит роль истории):
    // локальный голосовой ход идёт мимо CLI-процесса, но контекст поднимает тот же хост,
    // поэтому ядро приёма просит аккумулятор здесь, а не прямой зависимостью от роли истории
    // (S3-7: список зависимостей ядра — ровно десять).
    internal async Task EnsureAccumulatorAsync(SessionEntry entry)
        => await _sessionHistory.EnsureAccumulatorAsync(entry);

    private async Task EnsureProcessCoreAsync(string sessionId, SessionEntry entry)
    {
        // Ротация авторизации живого пилотного процесса (D15-H6W, блокер вердикта C-H6W
        // кандидат 9): MCP-заголовки серии запекаются в конфиг движка ОДИН раз на старте
        // (OpenCodeProcess.cs:314-317), адаптер живёт между ходами (реюз ниже, :215).
        // Продуктовая идиома —
        // AuthVersion в отпечатке запуска (ClaudeSession.cs:1838-1840): адаптер держит
        // отпечаток запечённых записей (HarnessSeriesMcp.AuthFingerprint — one-way слепок,
        // не сам секрет) и при его смене объявляет снимок устаревшим
        // (ILlmSessionAdapter.LaunchSnapshotStale). Хост под живым ходом НЕ подменяет:
        // прогон доживает на своём снимке, сверка — на следующем ходу; по отметке ниже
        // срабатывает штатная уборка и пересоздание адаптера с новым снимком запуска.
        // У адаптеров без снимка (все продуктовые) признак по умолчанию false — реюз
        // не ограничен, поведение прежнее.
        if (entry.Process is { } pilot
            && !pilot.HasLiveTurn && !pilot.HasQueuedTurn
            && pilot.LaunchSnapshotStale)
        {
            _log.LogWarning("Чат {Session}: отпечаток авторизации MCP серии сменился — "
                + "адаптер устаревает и пересоздаётся с новым снимком запуска", sessionId);
            entry.AdapterStale = true;
        }

        // Отложенная уборка устаревшего адаптера (смена собеседника/правка персоны):
        // дожидаемся dispose ДО старта нового — иначе старый процесс ещё умирает,
        // когда новый уже поднялся с --resume того же транскрипта
        if (entry.AdapterStale && entry.Process is { } stale)
        {
            entry.AdapterStale = false;
            entry.Process = null;
            try { await stale.DisposeAsync(); }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"[SessionManager] Уборка устаревшего адаптера ({sessionId}): {ex.Message}");
            }
        }
        if (entry.Process is not null) return;

        // Переиспускаем существующий in-memory аккумулятор (процесс мог быть сброшен
        // сменой собеседника — SwitchSpeaker; его состояние, включая ещё не сохранённые
        // внеходовые карточки конвейера/совещания, нельзя терять). Новый создаём только
        // при ленивом восстановлении сессии после рестарта сервера (Accumulator == null).
        await _sessionHistory.EnsureAccumulatorAsync(entry);
        var accumulator = entry.Accumulator!;

        // Чат вне проекта — рабочая папка Chats, без проектного промпта и правил;
        // проектная сессия — RootPath/SystemPrompt/PermissionRules из проекта.
        // Персона-слой восстанавливаем так же, как при первом старте (иначе после рестарта
        // сервера персонная сессия теряла бы характер и долгую память) — сборку контекста
        // держит TurnLaunchContextFactory (S3-5).
        // Идентификатор прогона — как в StartNewSessionAsync (см. SessionEntry.RunId)
        var runId = NextRunId();

        Llm.LlmSessionContext context;
        if (entry.Info.ProjectId is null)
        {
            var rootPath = _route.ResolveChatRoot(entry.Info.OwnerId
                ?? throw new InvalidOperationException("У чата не задан владелец"));
            context = _factory.BuildForReconnect(entry, null, rootPath, accumulator, runId,
                permissionRules: null, BuildEnqueueBypass(sessionId), _turnEvents,
                _route.ConfigRootFor(entry.Info.OwnerId, entry.Info.Provider),
                _route.TranscriptOnServer(entry.Info),
                BuildRestoreSteer(sessionId));
        }
        else
        {
            var project = _projects.GetById(entry.Info.ProjectId)
                ?? throw new InvalidOperationException("Проект не найден");
            // Корень проекта запоминаем ДО EffectiveRoot: у worktree-чата это и есть fallback
            // для slice графа (ADR-003). Совпадение с rootPath — чат без worktree, fallback
            // сводится к no-op в CodeGraphPromptProvider.GetSliceAsync.
            var rootPath = CliRoute.EffectiveRoot(entry.Info, project.RootPath);
            context = _factory.BuildForReconnect(entry, project, rootPath, accumulator, runId,
                // Правила разрешения проекта читаются на каждый ход: их правка не должна
                // ждать пересборки адаптера
                () => _projects.GetById(entry.Info.ProjectId!)?.PermissionRules
                    ?? (IReadOnlyList<PermissionRule>)Array.Empty<PermissionRule>(),
                BuildEnqueueBypass(sessionId), _turnEvents,
                _route.ConfigRootFor(project.OwnerId, entry.Info.Provider),
                _route.TranscriptOnServer(entry.Info),
                BuildRestoreSteer(sessionId));
        }
        var adapter = _adapters.Create(entry.Info, context);
        entry.Process = adapter;
        entry.RunId = runId;
        // Идентичность ЖИВОГО процесса — вместе с Process (см. StartNewSessionAsync, D-H2E блокер 3)
        entry.ProcessRunId = runId;
        try
        {
            await adapter.StartAsync();
        }
        catch
        {
            // Отказ запуска откатывает запись (блокер C-D-H5B-2 — по образцу catch в
            // StartNewSessionAsync, где отказ убирает запись целиком): мёртвый адаптер
            // НЕ остаётся в entry.Process — иначе каждый следующий ход выходил бы на
            // «Process is not null → return» и адаптер отказывал ходом «Сессия … не
            // запущена: StartAsync не вызывался или завершился отказом» (OpenCodeSession
            // SendMessageAsync) до рестарта CCS. Откат — в «процесса в записи нет»
            // (ноль — именно это значение, SessionEntry.RunId/ProcessRunId).
            entry.Process = null;
            entry.RunId = 0;
            entry.ProcessRunId = 0;
            throw;
        }
    }

    // Ручное сворачивание контекста: /compact в CLI, минуя счётчики и историю user-сообщений.
    // Гейт «провайдер умеет compact» остаётся у фасада (LlmProviderRegistry в хост не входит:
    // больше ни одному телу этой роли он не нужен, S3-5) — защита от рассинхрона UI там же.
    internal async Task CompactAsync(string sessionId, SessionEntry entry)
    {
        // И10 (дефект a771ca12, п.в): /compact — тоже ход, а приём хода его не спрашивает: этот путь
        // мимо TurnIntake. Без этой точки при живом процессе сворачивание пошло бы на недопустимом
        // маршруте, при мёртвом EnsureProcessAsync бросил бы ChildRouteRefusedException в хаб.
        // Отказ — тот же тип с детским текстом точки отказа (его читает TurnFailureText как есть);
        // для взрослого вердикт нулевой (политики нет), поведение прежнее.
        if (_store.ResolveOwnerId(entry.Info) is { } owner
            && _factory.ChildTurnRefusalFor(owner, entry.Info) is { } refusal)
            throw new Llm.ChildRouteRefusedException(refusal);
        await EnsureProcessAsync(sessionId, entry);
        entry.Accumulator?.SetPersona(entry.Info.PersonaId);

        await _store.ApplyStatusAsync(sessionId, entry, SessionStatus.Working);

        // Метка «идёт компакция» — её читает PreemptForPending: прерывать компакцию нельзя,
        // её exited глотает обёртка фолбэка. Гасится на конце хода в OnMessageAsync — но
        // только терминалом ЭТОГО прогона, поэтому и метка хранит его идентификатор.
        // Ход не стартовал (адаптер отвалился на запуске compact) — снимаем сразу: терминала
        // не будет, а повисшая метка запретила бы перебой в этом чате навсегда.
        entry.CompactRun = entry.RunId;
        try { await entry.Process!.CompactAsync(); }
        catch { entry.CompactRun = 0; throw; }
    }

    // Колбэки оркестрационного обхода: EnqueueBypass замыкает sessionId сессии (адаптер
    // передаёт тот же Info.Id, но захват надёжнее — сессия уже известна при создании
    // контекста). Сам обход — очередь этой роли; OrchestrationDone строит фабрика.
    private Func<string, string, IReadOnlyList<string>?, int, bool, Task> BuildEnqueueBypass(string sessionId)
        => (_, text, paths, depth, suppress) => EnqueueBypassTurn(sessionId, text, paths, depth, suppress);

    private async Task EnqueueBypassTurn(string sessionId, string text,
        IReadOnlyList<string>? attachedPaths, int agentDepth, bool suppressTasksExecute)
    {
        if (!_sessions.TryGetValue(sessionId, out var entry)) return;
        await _queue.EnqueuePendingAsync(sessionId, entry, text,
            senderPersonaId: null, senderOrigin: "orchestration-bypass",
            agentDepth, silent: false, suppressTasksExecute,
            kind: PendingKind.Agent, attachedPaths: attachedPaths);
    }

    // === Восстановление уточнения идущего хода (W2-INTAKE) ===

    // Шов в серверный приём: адаптер отдаёт недоставленный текст, а признак «история уже
    // записана» держит сервер (не вызывающий адаптер). Сессию замыкаем здесь — адаптер её
    // не передаёт и о состоянии приёма не знает.
    private Func<string, string, Task<bool>> BuildRestoreSteer(string sessionId)
        => (text, steerId) => RestoreSteerCoreAsync(sessionId, text, steerId);

    // Общая операция постановки восстановленного уточнения: «поставить или поднять до replay».
    // Проверка «ключ занят» и подъём стоящей записи — под одним захватом PendingLock ДО
    // постановки (ревью W5-BLOCKERS, Major 1–2):
    //  • занятый ключ означает «текст уже в очереди или уже ушёл drain» — это не отказ и не
    //    потеря, даже когда очередь полна: прежний порядок (проверка жила в результате
    //    EnqueuePendingAsync, т.е. ПОСЛЕ потолка очереди) на полной очереди возвращал
    //    QueueFull вызову, чей текст уже стоял, — и адаптер писал потерянное;
    //  • один захват закрывает окно между «увидели запись» и «подняли её»: drain не может
    //    изъять запись между проверкой и подъёмом (журнал Restored при ушедшем тексте).
    // Ключ ещё не занят — CAS по ClaimedSteerIds и сама постановка остаются в
    // EnqueuePendingAsync: первый пришедший ставит запись, поздний второй записи той же
    // пары не заводит. Если поздний требует модель (modelReplay=true), а стоящая запись
    // поставлена без требования модели (поздний вердик после собственной постановки
    // CompleteSteerIntakeAsync) — она поднимается до полной replay-доставки (W5-BLOCKERS
    // п.1). false — только QueueFull первой постановки: состояние приёма держится,
    // повторный restore обязан прочитать настоящие флаги.
    // Подъём нужен и поздней ветке Duplicate (ревью 2500323f, Major): CAS живёт в
    // EnqueuePendingAsync, вне первого замка этой операции, — окно «Contains прошли оба,
    // Add не сделал никто» остаётся: тот, кто проиграл в нём, обязан поднять только что
    // поставленную запись, а не уходить с true и SteerModelReplay=false (текст модели
    // не ушёл бы; прежний код до 72a2a0b0c поднимал именно здесь).
    private async Task<bool> EnqueueOrUpgradeSteerAsync(string sessionId, SessionEntry entry,
        SteerIntakeState state, bool modelReplay)
    {
        var steerId = state.SteerId;
        lock (entry.PendingLock)
        {
            if (entry.ClaimedSteerIds.Contains(steerId))
            {
                // Ключ занят: текст уже поставлен или уже ушёл drain. Если этот вызов требует
                // модель, а стоящая запись поставлена без её требования — поднимаем стоящую
                // до полной replay-доставки; записи уже нет — она либо уже ушла drain со
                // своими флагами (судить о доставке по этому вызову нельзя), либо её не
                // ставили вовсе (отказ приёма занимает ключ без записи).
                UpgradeStandingSteerLocked(entry, state, modelReplay);
                return true;
            }
        }
        // AG-4: kind и авторство — из состояния приёма: агентский стир остаётся агентской
        // записью (AgentSteerRestore: имена, глубина, QueueAgent-путь доставки), человеческий
        // — человеческой. Флаги и метка — те же, что были при приёме.
        // AG-4-REWORK (ревью 67c7e869): kind — по источнику приёма (Source), а не по глубине:
        // допуск AG-3 принимает агентскую подачу по «персоне ИЛИ глубине», и persona-only стир
        // (agentDepth = 0) иначе получил бы человеческий SteerRestore — HumanMessageAccepted,
        // снимок хода в композере и человеческое продолжение WorkLoop. Глубина — отдельная
        // атрибуция, она едет в доставку (AgentDepth), но kind не выбирает.
        var result = await _queue.EnqueuePendingAsync(sessionId, entry, state.Text,
            state.SenderPersonaId, state.SenderOrigin, state.AgentDepth,
            kind: state.Source == TurnIntake.SteerSource.Agent
                ? PendingKind.AgentSteerRestore : PendingKind.SteerRestore,
            senderChatName: state.SenderChatName, senderUserId: state.SenderUserId,
            steerId: steerId,
            historyRecorded: state.Recorded, livePublished: state.LivePublished,
            senderConnectionId: state.SenderConnectionId, steerModelReplay: modelReplay,
            intakeTimestampMs: state.UserTs);
        if (result is SendAndWaitResult.QueueFull) return false;
        if (result is SendAndWaitResult.Queued { Duplicate: true })
        {
            // Ключ занял другой вызов: его запись стоит (или уже ушла). Тот же PendingLock,
            // что и у проверки выше — без него между «увидели запись» и «подняли» всталось бы
            // новое окно (drain изъяс бы её между чтением и записью).
            lock (entry.PendingLock)
                UpgradeStandingSteerLocked(entry, state, modelReplay);
        }
        return true;
    }

    // Подъём стоящей стир-записи до полной replay-доставки. ТОЛЬКО под entry.PendingLock
    // (оба вызова — из-под замка этой операции): метку приёма не переписывает (W6-REPAIR,
    // дефект 51114522) — у стоящей записи она уже есть, подставляется только записям
    // прежнего формата (0). modelReplay=false — нечего поднимать.
    // AG-4: оба restore-kind (человеческий и агентский) — одна и та же операция: kind при
    // подъёме не меняется (он выбран источником приёма), поднимается только требование модели.
    private static void UpgradeStandingSteerLocked(SessionEntry entry, SteerIntakeState state,
        bool modelReplay)
    {
        if (!modelReplay) return;
        for (var i = 0; i < entry.Pending.Count; i++)
        {
            var q = entry.Pending[i];
            if (q.Kind is PendingKind.SteerRestore or PendingKind.AgentSteerRestore
                && q.SteerId == state.SteerId && !q.SteerModelReplay)
            {
                entry.Pending[i] = q with
                {
                    SteerModelReplay = true,
                    IntakeTimestampMs = q.IntakeTimestampMs != 0 ? q.IntakeTimestampMs : state.UserTs,
                };
                break;
            }
        }
    }

    // Постановка восстановленного уточнения в очередь следующего хода. До завершения приёма
    // (IntakeCompleted) restore ничего не публикует: он лишь отмечает потребность, а постановку
    // сделает CompleteSteerIntakeAsync — иначе drain увидел бы SteerRestore раньше, чем приём
    // дописал историю и live. Ожидание завершения — ВНЕ PendingLock.
    internal async Task<bool> RestoreSteerCoreAsync(string sessionId, string text, string steerId)
    {
        if (!_sessions.TryGetValue(sessionId, out var entry)) return false;

        SteerIntakeState? state;
        Task? wait = null;
        lock (entry.PendingLock)
        {
            state = entry.SteerIntakes.GetValueOrDefault(steerId);
            if (state is { Finished: false })
            {
                state.RestoreRequested = true;
                wait = state.Completed.Task;
            }
        }
        if (wait is not null) await wait.ConfigureAwait(false);
        // Приём не принял текст — он уже уходит прежней очередью, вторую доставку не заводим.
        if (state is { Failed: true }) return false;

        // Флаги разделены (W3-REGRESS): replay пропускает историю по HistoryRecorded, а
        // live/наблюдателя — по LivePublished; исходное соединение отправителя переносится,
        // чтобы повторный live не дублировал его оптимистичный баллон.
        // Здесь текст требует модели всегда: до этого места доходит только вызов адаптера
        // (его журнал сказал «не доказано») — modelReplay=true. Стоит уже поставленная запись
        // (сервер опередил в гонке) — общая операция поднимет её до полной replay-доставки.
        // AG-4: состояния приёма здесь уже может не быть (прочитано ранней постановкой либо
        // убрано терминалом хода): его атрибуции и метки нет ни у кого — та же «голая»
        // постановка без имён и флагов, что была раньше. До настоящей постановки без состояния
        // дело не доходит: ключ при этом занят, и вызов решает upgrade-ветка.
        var ok = await EnqueueOrUpgradeSteerAsync(sessionId, entry,
            // AG-4-REWORK: «голой» фолбэк-записи источник неизвестен (состояние уже прочитано
            // или снято терминалом) — сохраняется прежнее поведение: источник Human, при
            // занятом ключе до выбора kind дело не доходит (решает upgrade-ветка).
            state ?? new SteerIntakeState(steerId, text, TurnIntake.SteerSource.Human),
            modelReplay: true);
        // Состояние приёма прочитано — из реестра оно убирается (ClaimedSteerIds остаётся:
        // дедуп поздних вердиктов держит он, а не состояние). На QueueFull постановка не
        // удалась — состояние держится: повторный restore обязан прочитать настоящие флаги.
        if (state is not null && ok)
            lock (entry.PendingLock) entry.SteerIntakes.Remove(steerId);
        return ok;
    }

    // «IntakeCompleted»: приём уточнения закончился — история записана (recorded) и live
    // реально доставлен (livePublished — только после успешного await рассылки), либо что-то
    // из этого сорвалось (restore допишет недостающее по флагам), либо приём не принят
    // (accepted=false). Будим ждущий restore и, если он пришёл раньше, ставим его в очередь
    // уже видимой — drain увидит её штатным путём.
    // W3-REGRESS (дефект b585f956): триггер восстановления — не только «доставка не доказана»
    // (вызов адаптера), но и «история/live не дописаны»: приём закончился с дырой, и сервер
    // ставит restore сам, НЕ зная, доказана ли доставка. Чем будет эта доставка, решает тот,
    // кто знает о доставке: SteerModelReplay=true только когда адаптер уже звал restore (его
    // журнал — владелец доказательства); наш собственный случай — дописывающая доставка без
    // нового прогона модели, а поздний вызов адаптера поднимет стоящую запись до полной.
    internal async Task CompleteSteerIntakeAsync(string sessionId, SessionEntry entry, string steerId,
        bool recorded, bool livePublished, bool accepted)
    {
        SteerIntakeState? state;
        string? restoreText = null;
        var modelReplay = false;
        lock (entry.PendingLock)
        {
            if (!entry.SteerIntakes.TryGetValue(steerId, out state)) return;
            state.Recorded = recorded;
            state.LivePublished = livePublished;
            state.Failed = !accepted;
            state.Finished = true;
            if (accepted && (state.RestoreRequested || !recorded || !livePublished))
            {
                restoreText = state.Text;
                modelReplay = state.RestoreRequested;
            }
            // Отказ приёма: поздний restore не должен создать вторую доставку — текст уже
            // уходит прежней очередью, а ключ занят навсегда (реестр живёт с SessionEntry).
            // Состояние приёма после отказа больше не нужно — оно убирается здесь же.
            if (!accepted)
            {
                entry.ClaimedSteerIds.Add(steerId);
                entry.SteerIntakes.Remove(steerId);
            }
        }
        try
        {
            if (restoreText is not null)
            {
                // AG-4: вся атрибуция — из состояния приёма (Recorded/LivePublished только что
                // записаны под этим же замком): начальный приём, restore, repair и model replay
                // используют одно авторство и ту же метку (W6-REPAIR, дефект 51114522).
                var ok = await EnqueueOrUpgradeSteerAsync(sessionId, entry, state, modelReplay);
                // Restore прочитан этой постановкой — состояние убирается; на QueueFull оно
                // держится: ожидающий restore проснётся и повторит постановку с настоящими
                // флагами (дедуп по ClaimedSteerIds не даст второго сообщения).
                if (ok)
                    lock (entry.PendingLock) entry.SteerIntakes.Remove(steerId);
            }
            // Полный успешный приём (restore не ставился) здесь НЕ чистит состояние: пока ход
            // жив, оно — единственный носитель настоящих Recorded/LivePublished для позднего
            // вызова адаптера («не доказано» при целой истории/live). Уборка — на терминале
            // хода (SessionEntry.ClearFinishedSteerIntakes), всегда после этого вызова.
        }
        catch (Exception ex)
        {
            // Рассылка очереди упала — ожидающий restore не должен зависнуть: он проснётся
            // и повторит постановку сам (дедуп по steerId не даст второго сообщения).
            _log.LogWarning(ex, "Постановка восстановленного уточнения {Session} (steer {Steer}) не удалась",
                sessionId, steerId);
        }
        finally
        {
            state.Completed.TrySetResult(true);
        }
    }

    // Awaitable-снимок истории (W2-INTAKE): приёму уточнения нужен факт «уже на диске» —
    // только после него restore вправе считать историю записанной.
    internal Task SaveAccumulatorSnapshotAsync(SessionEntry entry)
        => _sessionHistory.SaveAccumulatorSnapshotAsync(entry);

    // Системная карточка в ленту и историю (W5-BLOCKERS п.6): та же делегация роли истории,
    // что у аккумулятора, — приём не получает одиннадцатую зависимость. Сбой сохранения
    // гасит сама роль истории: предупреждение доставляется и при сломанном хранилище
    // (Durable-гарантии самому предупреждению нет — оно и есть сигнал того, что хранилище
    // не сработало).
    internal Task AppendStoredAsync(string sessionId, StoredMessage stored, ServerMessage broadcast)
        => _sessionHistory.AppendStoredAsync(sessionId, stored, broadcast);

    // === Ожидание устройства локального проекта (ADR-016, вариант А плана §5) ===

    // Вердикт «ждать устройство» для чата: только проектный чат локального проекта, чьё
    // устройство не готово. Устройства нет вовсе (отозвано) — не ждём: ход откажет честно.
    internal ProjectBackgroundGate? DeviceWaitGate(SessionEntry entry)
    {
        if (_deviceGate is null || entry.Info.ProjectId is not { } pid) return null;
        if (_projects.GetById(pid) is not { } project) return null;
        var gate = _deviceGate.Check(project);
        return gate.MustWait ? gate : null;
    }

    // Парковка на сессии: список заменяется целиком (копия с добавлением) — SaveSessions
    // сериализует Info без лока очереди и не должен застать список посреди правки. Дедуп
    // агентских — как у Pending: наивный ретрай агента не множит одинаковые ходы.
    internal async Task<SendAndWaitResult> ParkForDeviceAsync(string sessionId, SessionEntry entry,
        ProjectBackgroundGate gate, DeviceWaitMessage message)
    {
        int position;
        lock (entry.PendingLock)
        {
            var queue = entry.Info.DeviceWaitQueue ?? [];
            if (message.Route == DeviceWaitMessage.RouteAgent
                && queue.Any(m => m.Route == DeviceWaitMessage.RouteAgent && m.Text == message.Text
                    && m.SenderPersonaId == message.SenderPersonaId))
                return new SendAndWaitResult.Queued(queue.Count, Duplicate: true);
            entry.Info.DeviceWaitQueue = [.. queue, message];
            position = entry.Info.DeviceWaitQueue.Count;
        }
        _store.SaveSessions();
        await _queue.BroadcastPendingAsync(sessionId, entry);
        _log.LogInformation("Чат {Session}: сообщение ждёт устройство {Device} ({Reason}), в ожидании {Count}",
            sessionId, gate.DeviceId, gate.Reason, position);
        return new SendAndWaitResult.Queued(position, Duplicate: false);
    }

    /// <summary>Чаты, у которых есть сообщения, ждущие устройство.</summary>
    internal IReadOnlyList<Session> GetDeviceWaitingSessions() =>
        [.. _sessions.Values.Select(e => e.Info).Where(i => i.DeviceWaitQueue is { Count: > 0 })];

    /// <summary>
    /// Устройство готово: ждавшие сообщения встают в голову обычной очереди (порядок прихода
    /// сохраняется) и разбираются штатным drain — первое сразу, если чат свободен, остальные
    /// по концу хода. Возвращает число выпущенных сообщений.
    /// </summary>
    internal async Task<int> ReleaseDeviceWaitAsync(string sessionId)
    {
        if (!_sessions.TryGetValue(sessionId, out var entry)) return 0;
        List<DeviceWaitMessage> released;
        bool dispatchNow;
        lock (entry.PendingLock)
        {
            released = entry.Info.DeviceWaitQueue ?? [];
            if (released.Count == 0) return 0;
            entry.Info.DeviceWaitQueue = null;
            entry.Pending.InsertRange(0, released.Select(m => new QueuedMessage(
                m.Id, m.Text, m.SenderPersonaId, m.SenderOrigin, m.AgentDepth, m.QueuedAt,
                SuppressTasksExecute: m.SuppressTasksExecute, SenderChatName: m.SenderChatName,
                Kind: m.Route == DeviceWaitMessage.RouteUser ? PendingKind.User : PendingKind.Agent,
                AttachedPaths: m.AttachedPaths, Mode: m.Mode, StaffNote: m.StaffNote,
                SenderUserId: m.SenderUserId)));
            dispatchNow = !entry.QueueFrozen
                && entry.Info.Status is not (SessionStatus.Working or SessionStatus.Waiting)
                && entry.Process?.OrchestrationActive != true;
        }
        _store.SaveSessions();
        await _queue.BroadcastPendingAsync(sessionId, entry);
        _log.LogInformation("Чат {Session}: устройство готово, в работу {Count} ждавших сообщений", sessionId, released.Count);
        // Разбор очереди — приём хода, он остаётся у фасада до S3-7: путь через шов
        // ITurnStarter (его реализация держит и проверку окна штатной остановки _stopping).
        if (dispatchNow) _ = Task.Run(() => _turnStarter.Value.DrainNextPendingAsync(sessionId));
        return released.Count;
    }

    /// <summary>
    /// Снять сообщения, ждущие устройство дольше потолка (поставлены раньше <paramref name="olderThanUtc"/>).
    /// Возвращает снятые — уведомление владельцу шлёт вызывающий.
    /// </summary>
    internal async Task<IReadOnlyList<DeviceWaitMessage>> ExpireDeviceWaitAsync(string sessionId, DateTime olderThanUtc)
    {
        if (!_sessions.TryGetValue(sessionId, out var entry)) return [];
        List<DeviceWaitMessage> expired;
        lock (entry.PendingLock)
        {
            var queue = entry.Info.DeviceWaitQueue ?? [];
            expired = [.. queue.Where(m => m.QueuedAt <= olderThanUtc)];
            if (expired.Count == 0) return [];
            var rest = queue.Where(m => m.QueuedAt > olderThanUtc).ToList();
            entry.Info.DeviceWaitQueue = rest.Count > 0 ? rest : null;
        }
        _store.SaveSessions();
        await _queue.BroadcastPendingAsync(sessionId, entry);
        return expired;
    }

    // --- «Стоп» человека, зависший чат, ответы на карточки ---

    // «Стоп» человека (хаб, доска агентов). Штаб останавливает исполнителя через
    // ITeamTurnIntake.InterruptTurn — та же механика, но без отметки в истории.
    internal void Interrupt(string sessionId) => InterruptCore(sessionId, byUser: true);

    internal void InterruptCore(string sessionId, bool byUser)
    {
        if (_sessions.TryGetValue(sessionId, out var entry))
        {
            // Живой локальный голосовой ход: отменяем и выходим ДО stuck-детекта и
            // заморозки очереди — exited придёт из самой ветки (RunLocalVoiceTurnAsync),
            // вернёт статус Active и разберёт очередь (drainOnDeadRun). Ход короткий
            // (1-3 с), composer_restore для него не нужен.
            if (entry.LocalVoiceCts is { } localCts)
            {
                if (byUser) RecordUserInterrupt(sessionId, entry);
                localCts.Cancel();
                return;
            }

            // Стоп пользователя прерывает и цикл «до готово»: снимаем СИНХРОННО,
            // чтобы exited прерванного хода не запустил автопродолжение
            if (entry.Info.WorkLoop is not null)
            {
                entry.Info.WorkLoop = null;
                // Прерванный ход result не пришлёт — погасим маркер итерации, иначе он
                // повис бы и заблокировал разбор очереди по концу следующего хода.
                // (S3-7d) Под PendingLock — тем же замком, что гейт drain'а: «Стоп» снят
                // синхронно ровно для того, чтобы exited прерванного хода начал разбор —
                // снятие обязано быть атомарно относительно него.
                lock (entry.PendingLock) entry.LoopTurnInFlight = false;
                _store.SaveSessions();
                _ = BroadcastWorkLoopAsync(sessionId, entry);
            }
            // Чат числится занятым, а живого прогона нет: ход убил ватчдог/сбой, а статус
            // остался (или его выставил протухший ответ на карточку). Такой Working терминален —
            // сообщения уходят в Pending, разбор которой ждёт конца несуществующего хода.
            // «Стоп» — единственная кнопка пользователя в этом состоянии, поэтому вместо
            // прежнего no-op реанимируем чат (ниже, после общей уборки состояния хода).
            // HasQueuedTurn обязателен наравне с HasLiveTurn: прогон появляется только после
            // старта процесса CLI (секунды), и «Стоп», нажатый сразу после отправки, попадал
            // ровно в это окно — чат объявлялся зависшим, адаптер выбрасывался из-под живого
            // хода, и тот падал ObjectDisposedException'ом в ленту (диагноз 2026-08-15).
            var stuck = entry.Info.Status is SessionStatus.Working or SessionStatus.Waiting
                && entry.Process is null or { HasLiveTurn: false, HasQueuedTurn: false };
            // H2E TurnFence (путь «Стоп»): «Стоп» заявляет карточку под тем же PendingLock,
            // что и ответ, — ответ, пришедший после «Стопа», отклоняется (слот пуст), а не
            // улетает в умирающий процесс. В зависшем чате слот снимается ещё раз
            // ReviveStuckSession — идемпотентно.
            lock (entry.PendingLock) entry.PendingInteraction = null;
            // Отметка в историю — только когда было что останавливать (чат занят, в том числе
            // зависший: человек нажал «Стоп» и видит отметку в живой ленте)
            if (byUser && entry.Info.Status is SessionStatus.Working or SessionStatus.Waiting)
            {
                RecordUserInterrupt(sessionId, entry);
                // Пометка модели — только когда прерывается живой ход: у зависшего чата ход уже
                // мёртв, и «Стоп» лишь реанимирует его
                if (!stuck) entry.UserStopNote = true;
            }
            // «Стоп» замораживает очередь (не чистит): сообщения остаются ждать возобновления,
            // а последнее пользовательское возвращается в композер (composer_restore).
            // При реанимации не замораживаем: размораживающего конца хода уже не будет,
            // и отложенные сообщения застряли бы в очереди насовсем.
            if (!stuck)
                _ = FreezePendingAsync(sessionId, entry);
            // M5: тот же сброс буфера маркеров, что при прерывании очередью (SendMessageAsync):
            // убитый ход даёт exited без result, буфер не потребляется — маркер мёртвого хода
            // (<escalate:*>, <team:work>, <no-reply/>) доклеился бы к следующему и применился
            // задним числом (фантомная эскалация, «волна-призрак»).
            lock (entry.TeamTurnLock)
            {
                entry.TeamTurnText.Clear();
                entry.TeamTurnShownLength = 0;
                entry.TurnSawAngleBracket = false;
                entry.TeamTurnAsked = false;
            }
            if (stuck)
                ReviveStuckSession(sessionId, entry);
            else
            {
                _log.LogInformation("Interrupt адаптера {Session}: callsite=stop (Interrupt(sessionId), stuck={Stuck})", sessionId, stuck);
                entry.Process?.Interrupt();
            }
        }
    }

    /// <summary>
    /// F2-O3 (финальное ревью «Общих проектов»): отзыв участника гасит ходы и очищает очередь
    /// его приватных чатов в этом проекте. Приватный чат виден только автору (SessionAccess.CanSee),
    /// а автор после отзыва проекта не видит: стоящие в очереди сообщения ждали бы хода, который
    /// некому начать, а цикл «до готово» жёг бы итераций, которых никто не увидит. В отличие от
    /// «Стопа»: очередь ЧИСТИТСЯ, а не морозится — заморозка ждёт возобновления, которого не
    /// будет; отметки человека и composer_restore нет: это не действие человека. Область — ровно
    /// приватные чаты отозванного (PrivateToUserId): ходы общих чатов принадлежат проекту и
    /// продолжаются для владельца.
    /// </summary>
    internal void StopChatsOfRevokedMember(string projectId, string memberUserId)
    {
        foreach (var session in _store.GetByProject(projectId))
        {
            if (session.PrivateToUserId != memberUserId) continue;
            if (!_sessions.TryGetValue(session.Id, out var entry)) continue;
            // Остановка хода — той же механикой, что «Стоп» (byUser: false — как штабной
            // InterruptTurn, без отметки в истории): цикл «до готово» снимается синхронно, чтобы
            // exited не запустил автопродолжение; живой ход прерывается; «зависший» чат
            // (статус занят, хода нет) реанимируется — иначе остался бы занятым навсегда.
            // Заморозку очереди InterruptCore снимает ниже этот метод: здесь очередь чистится.
            InterruptCore(session.Id, byUser: false);
            lock (entry.PendingLock) entry.Pending.Clear();
            entry.QueueFrozen = false;
            _queue.PersistPending(entry);
        }
    }

    // Отметка «Ход остановлен пользователем» в history.json. Пишется ТОЛЬКО на прерывании
    // человеком — в точке, где его намерение известно наверняка: ниже по стеку (адаптер,
    // паспорт хода с исходом interrupted) «Стоп» человека уже не отличить от остановки
    // исполнителя штабом, а падение процесса и внутренние перезапуски хода эту точку не
    // проходят вовсе. Живая лента ставит такую же отметку сама, оптимистично.
    // internal: к ней обращается фасад (PreemptTurnForQueue — прерывание ради очереди),
    // поэтому точка остаётся на фасаде, а тело здесь.
    internal void RecordUserInterrupt(string sessionId, SessionEntry entry)
    {
        if (entry.Accumulator is not { } acc || !acc.OnUserInterrupted()) return;
        // H2: маркер прерывания durable до выхода — ход не закрывается, но диск обязан
        // получить последнее состояние (реплику и маркер) сразу, не через окно очереди.
        // Синхронный барьер через consumer'а: блокировка на время записи (мс).
        _sessionHistory.FlushAccumulatorSnapshot(entry);
    }

    // Возврат зависшего чата в рабочее состояние: снимаем ожидающую карточку, выбрасываем
    // отравленный адаптер и переводим статус в Active. Просто сбросить статус мало — у адаптера
    // мог остаться захваченный зависшей финализацией _turnLock, и первое же сообщение встало бы
    // намертво снова; DisposeAsync (в нём _cts.Cancel) разблокирует ожидателей. Следующий ход
    // поднимет свежий адаптер через EnsureProcessAsync с --resume по ClaudeSessionId —
    // контекст переписки цел.
    private void ReviveStuckSession(string sessionId, SessionEntry entry)
    {
        // Под PendingLock — тем же замком, что заявка ответа и терминал хода (H2E TurnFence).
        lock (entry.PendingLock) entry.PendingInteraction = null;
        if (entry.Process is { } dead)
        {
            entry.Process = null;
            DeferredRun.FireAndForget(dead.DisposeAsync().AsTask(),
                $"уборка адаптера зависшего хода ({sessionId})");
        }
        DeferredRun.FireAndForget(ReviveStuckSessionAsync(sessionId, entry),
            $"реанимация зависшего чата ({sessionId})");
    }

    // Гасит процесс CLI сессии-исполнителя ЗАКРЫТОЙ задачи вместе с деревом (фоновые Bash,
    // агенты, Monitor) — иначе поздний task-notification будит завершённого агента новым ходом
    // (инцидент 13.10). Зовётся из join-а R+D (TaskExecutionService.TryDeliverCompletionAsync)
    // ровно один раз: после CAS доставки. Только для сессии-исполнителя этой задачи — обычные
    // чаты держат процесс ради HasPendingBg/продолжений как раньше. Идёт через уборку адаптера
    // (DisposeAsync → Kill всего дерева), как ReviveStuckSession: статус и UpdatedAt не трогаем —
    // ExitedMessage переведёт Active→Finished штатно, без сдвига UpdatedAt. Идущий ход
    // (Starting/Working/Waiting) не рвём: гасить рано — по его концу ход гасит повторный R
    // (TaskExecutionService.OnSessionMessageAsync, ветка ResultMessage), когда статус уже не Working.
    // Возвращает true, если процесс был и снят.
    internal bool StopClosedExecutorProcess(string sessionId, string taskId)
    {
        if (!_sessions.TryGetValue(sessionId, out var entry)) return false;
        if (!entry.Info.TaskExecution || entry.Info.TaskId != taskId) return false;
        if (entry.Info.Status is SessionStatus.Starting or SessionStatus.Working or SessionStatus.Waiting)
            return false;
        if (entry.Process is not { } proc) return false;
        entry.Process = null;
        _log.LogInformation("Исполнитель закрытой задачи {TaskId}: гашу процесс CLI сессии {Session} с фоновой работой",
            taskId, sessionId);
        DeferredRun.FireAndForget(proc.DisposeAsync().AsTask(), $"гашение процесса исполнителя закрытой задачи ({sessionId})");
        return true;
    }

    private async Task ReviveStuckSessionAsync(string sessionId, SessionEntry entry)
    {
        // Инвариант: чат показан активным ⇒ объяснение уже в ленте. Карточка «ход сброшен»
        // (и её рассылка) — раньше смены статуса. Регресс a7ee1a52b: consumer записи на
        // Task.Run, рассылка опаздывала за поллингом статуса — клиент/тест видели Active
        // без карточки. Порядок внутри карточки («запись → рассылка», durable до видимого)
        // не меняется: здесь лишь не пускаем Active раньше, чем карточка дошла до ленты.
        await _sessionHistory.AddWorkLoopStoppedNoticeAsync(sessionId, "stuck_reset",
            "Зависший ход сброшен — чат снова доступен.");
        await _store.ApplyStatusAsync(sessionId, entry, SessionStatus.Active);
    }

    // «Стоп» замораживает очередь (не чистит): сообщения остаются ждать возобновления,
    // а последнее пользовательское возвращается в композер (composer_restore).
    private async Task FreezePendingAsync(string sessionId, SessionEntry entry)
    {
        QueuedMessage? lastUser = null;
        bool hadAny;
        lock (entry.PendingLock)
        {
            entry.QueueFrozen = true;
            _queue.PersistPending(entry);
            hadAny = entry.Pending.Count > 0;
            // Последнее пользовательское изымаем — оно вернётся в композер для правки/повтора.
            // Агентские и более ранние пользовательские остаются ждать возобновления.
            // SteerRestore (W2-INTAKE) — та же реплика человека: тоже возвращается в композер.
            // AgentSteerRestore (AG-4) — реплика агента: в композер не возвращается (AG-3:
            // «ход агента — по «Стоп» в композер не возвращается»), ждёт возобновления в очереди.
            for (var i = entry.Pending.Count - 1; i >= 0; i--)
            {
                if (entry.Pending[i].Kind is PendingKind.User or PendingKind.SteerRestore)
                {
                    lastUser = entry.Pending[i];
                    entry.Pending.RemoveAt(i);
                    break;
                }
            }
        }
        if (hadAny) await _queue.BroadcastPendingAsync(sessionId, entry);

        // Что вернуть в композер: изъятое из очереди, иначе — снимок прерванного хода (если он
        // был пользовательским). Авто/агентский ход и пустая очередь → пустой restore.
        var restore = lastUser is not null
            ? new ComposerRestoreMessage(lastUser.Text,
                lastUser.AttachedPaths is { Count: > 0 } ? lastUser.AttachedPaths : null, lastUser.Mode)
            : entry.CurrentTurnSnapshot is { } snap
                ? new ComposerRestoreMessage(snap.Text,
                    snap.AttachedPaths is { Count: > 0 } ? snap.AttachedPaths : null, snap.Mode)
                : new ComposerRestoreMessage(null, null, null);
        await _store.BroadcastSessionMessageAsync(sessionId, restore);
        // Snapshot гасим после доставки restore — разовый, повторный FreezePending не должен
        // формировать restore из того же snapshot
        entry.CurrentTurnSnapshot = null;
    }

    // Снимок цикла «до готово» в ленту (тело было в фасаде; рассылка — напрямую стора,
    // как делают остальные роли ядра).
    private Task BroadcastWorkLoopAsync(string sessionId, SessionEntry entry)
    {
        var loop = entry.Info.WorkLoop;
        return _store.BroadcastAsync(sessionId, new WorkLoopMessage(
            loop is not null, loop?.Iteration ?? 0, loop?.MaxIterations ?? 0, loop?.Phase,
            loop?.WaitingReason, loop?.WaitingTicks ?? 0));
    }

    // Заявка ответа на карточку — АТОМАРНАЯ (H2E TurnFence пути «разрешение/вопрос», эталон —
    // прежняя проверка протухшести здесь же, расширенная сверкой попытки): под тем же
    // PendingLock, под которым терминал хода (TurnCompletion) и «Стоп» снимают карточку,
    // ответ заявляется один раз. Выигравший забирает слот себе и ведёт ответ дальше
    // (решение ровно одно на requestId/toolUseId); проигравший видит пустой слот — ответ
    // протухший, отклоняется. Гонка живая: ватчдог обрывает зависший ход, а клик
    // пользователя долетает мгновением позже — раньше такой ответ безусловно ставил
    // Working на мёртвом процессе, и чат залипал в нём навсегда (новые сообщения уходят
    // в Pending, разбор которой ждёт конца хода, а хода уже не будет).
    // Сверяется только НАЛИЧИЕ карточки, но не id: у одного хода их может быть несколько
    // (параллельные tool_use ждут каждый своего ответа), и ответ на неактуальную из них —
    // законный (прежняя семантика слота сохранена).
    // Сверка попытки: карточка должна быть выдана ТЕКУЩИМ прогоном ЖИВОГО процесса
    // (entry.ProcessRunId == PendingInteractionRun, записала её приёмка карточки). После
    // смены процесса ответ отклоняется: поздний кадр прежнего прогона не «разрешает»
    // карточку нового процесса. Сверка ведётся по ProcessRunId, а НЕ по общему RunId
    // (D-H2E, вердикт C-H2E блокер 3): отказ реплики (TurnIntake.RefuseTurnAsync) и
    // голосовой ход (LocalVoiceTurn) двигают RunId без смены процесса — по общему RunId
    // claim отклонял бы ответ на ЖИВУЮ карточку прежнего (ещё живого) CLI-прогона, и тот
    // висел бы до часового таймаута. 0 — записи нет (вызовы без id прогона): сверка
    // пропускается, как currentRun на терминале хода. Возвращает заявленную карточку
    // или null (отказ).
    private static ServerMessage? ClaimInteractionAnswer(SessionEntry entry, string what, string sessionId)
    {
        lock (entry.PendingLock)
        {
            if (entry.PendingInteraction is not { } card)
            {
                Console.Error.WriteLine(
                    $"[SessionManager] Протухший ответ ({what}) в сессии {sessionId}: карточки уже нет — игнорируем");
                return null;
            }
            if (entry.PendingInteractionRun is > 0 && entry.ProcessRunId is > 0
                && entry.PendingInteractionRun != entry.ProcessRunId)
            {
                Console.Error.WriteLine(
                    $"[SessionManager] Протухший ответ ({what}) в сессии {sessionId}: карточка выдана прежним прогоном — "
                    + "процесс сменился, игнорируем");
                return null;
            }
            entry.PendingInteraction = null;
            return card;
        }
    }

    // Статус после ответа на карточку. Внутри хода — Working: ход продолжается, закроет его
    // result. Карточка вне хода (фоновый агент, ход-продолжение после result) — чат возвращается
    // в свободный Active, как до карточки: result такой работы до SessionManager не доходит
    // (ClaudeSession отбрасывает его как «между ходами»), и Working не снял бы никто. Метка
    // LastTurnEndedAt — как у result: sweep доведёт до Finished, когда фоновая работа кончится.
    private void ResumeAfterInteraction(string sessionId, SessionEntry entry, string what)
    {
        var outsideTurn = entry.InteractionOutsideTurn && entry.Info.Status == SessionStatus.Waiting;
        entry.InteractionOutsideTurn = false;
        var status = outsideTurn ? SessionStatus.Active : SessionStatus.Working;
        if (outsideTurn)
            lock (entry.PendingLock) entry.LastTurnEndedAt = DateTimeOffset.UtcNow;
        DeferredRun.FireAndForget(_store.ApplyStatusAsync(sessionId, entry, status),
            $"смена статуса после {what} ({sessionId})");
    }

    internal void RespondPermission(string sessionId, string requestId, string behavior)
    {
        if (!_sessions.TryGetValue(sessionId, out var entry)) return;
        // H2E TurnFence: ответ заявляется атомарно (карточка + попытка) — не более ОДНОГО
        // решения на requestId: второй клик, поздний кадр прежнего прогона и ответ после
        // терминала или «Стопа» отклоняются.
        var claimed = ClaimInteractionAnswer(entry, $"permission {requestId}", sessionId);
        if (claimed is null) return;
        // «Разрешать всегда» запоминаем НА СЕССИИ, а не в памяти адаптера: тот пересоздаётся
        // рестартом сервера, ленивым восстановлением чата и сменой собеседника, и человеку
        // приходилось жать «всегда» заново. Имя инструмента берём из заявленной карточки —
        // в ответе клиента его нет. Сверяем requestId: у одного хода карточек может быть
        // несколько (параллельные tool_use), и ответ на неактуальную законен — но запомнить
        // «всегда» по чужой карточке значило бы выдать бессрочные права инструменту, которому
        // их не давали. Карточка не та (или имя пустое) — просто не запоминаем, ход идёт
        // своим чередом.
        if (behavior == "allow_always"
            && claimed is PermissionRequestMessage
                { ToolName: { Length: > 0 } tool } pending
            && pending.RequestId == requestId
            && !entry.Info.AutoAllowTools.Contains(tool, StringComparer.OrdinalIgnoreCase))
        {
            entry.Info.AutoAllowTools.Add(tool);
            _store.SaveSessions();
        }
        entry.Process?.RespondPermission(requestId, behavior);
        // Вердикт — в тех же токенах, что хранит карточка на фронте (ChatItem.decision)
        var decision = behavior switch
        {
            "allow" => "allowed",
            "allow_always" => "always",
            _ => "denied",
        };
        DeferredRun.FireAndForget(_store.BroadcastAsync(sessionId,
                new InteractionResolvedMessage("permission", requestId, Decision: decision)),
            $"рассылка ответа на permission ({sessionId})");
        ResumeAfterInteraction(sessionId, entry, "permission");
    }

    // Снять инструмент с «Разрешать всегда» этого чата: следующий его вызов снова спросит.
    // Идемпотентно — инструмента в списке нет, отдаём сессию как есть (диск не трогаем).
    // Сравнение имён — OrdinalIgnoreCase, как при проверке в ClaudeSession.
    // null — сессии нет (владение проверяет контроллер, как у соседних эндпоинтов).
    // UpdatedAt не двигаем: настройка чата — не активность (см. соглашение о настройках).
    internal Session? RemoveAutoAllowTool(string sessionId, string tool)
    {
        if (!_sessions.TryGetValue(sessionId, out var entry)) return null;
        if (entry.Info.AutoAllowTools.RemoveAll(t => string.Equals(t, tool, StringComparison.OrdinalIgnoreCase)) > 0)
            _store.SaveSessions();
        return entry.Info;
    }

    internal void AnswerQuestion(string sessionId, string toolUseId, string answerText)
    {
        if (!_sessions.TryGetValue(sessionId, out var entry)) return;
        // H2E TurnFence: атомарная заявка ответа (карточка + попытка) — одно решение на toolUseId.
        if (ClaimInteractionAnswer(entry, $"вопрос {toolUseId}", sessionId) is null) return;
        entry.Process?.AnswerQuestion(toolUseId, answerText);
        object? answers = null;
        try
        {
            using var doc = System.Text.Json.JsonDocument.Parse(answerText);
            if (doc.RootElement.TryGetProperty("answers", out var a))
                answers = System.Text.Json.JsonSerializer.Deserialize<object>(a.GetRawText());
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[SessionManager] Ответ на вопрос ({sessionId}) не распарсился: карточка погаснет без сводки выбора (и в историю, и в рассылку уйдёт без answers): {ex.Message}");
        }
        // Фиксируем ответ в истории, чтобы карточка вопроса пережила перезагрузку
        if (entry.Accumulator is not null)
        {
            entry.Accumulator.OnQuestionAnswered(toolUseId, answers);
            _sessionHistory.SaveAccumulatorSnapshot(entry,
                $"сохранение истории после ответа на вопрос ({sessionId})");
        }
        DeferredRun.FireAndForget(_store.BroadcastAsync(sessionId,
                new InteractionResolvedMessage("question", toolUseId, Answers: answers)),
            $"рассылка ответа на вопрос ({sessionId})");
        ResumeAfterInteraction(sessionId, entry, "ответа на вопрос");
    }

    internal void RespondPlan(string sessionId, string requestId, bool approve, string? feedback)
    {
        if (!_sessions.TryGetValue(sessionId, out var entry)) return;
        // H2E TurnFence: атомарная заявка ответа (карточка + попытка) — одно решение на requestId.
        if (ClaimInteractionAnswer(entry, $"план {requestId}", sessionId) is null) return;
        entry.Process?.RespondPlan(requestId, approve, feedback);
        // Фиксируем решение по плану в истории, чтобы карточка пережила перезагрузку
        if (entry.Accumulator is not null)
        {
            entry.Accumulator.OnPlanResolved(requestId, approve, feedback);
            _sessionHistory.SaveAccumulatorSnapshot(entry,
                $"сохранение истории после решения по плану ({sessionId})");
        }
        DeferredRun.FireAndForget(_store.BroadcastAsync(sessionId,
                new InteractionResolvedMessage("plan", requestId, Approved: approve, Feedback: feedback)),
            $"рассылка решения по плану ({sessionId})");
        ResumeAfterInteraction(sessionId, entry, "решения по плану");
    }

    // --- Гашение всех процессов ---

    // Остановка всех живых адаптеров — вызывается при graceful shutdown приложения,
    // иначе после остановки сервера остаются зомби-процессы (claude + node MCP-серверов).
    // Флаг «штатная остановка» (_stopping — его смысл в разборе хода, S3-6) и таймер тика
    // ожидания (цикл «до готово», S3-7) остаются у фасада: он выставляет их ДО этого вызова,
    // порядок тот же, что был: _stopping → StopAutoSave → гашение таймера → FlushPendingSave
    // → убийство процессов.
    internal void KillProcesses()
    {
        // H2: один FlushAll истории до гашения адаптеров: горячие снимки в полёте (окно до
        // 2с) при остановке иначе терялись бы — немедленный сброс последних состояний всех
        // аккумуляторов, с ожиданием до 15с (тот же потолок, что у гашения адаптеров).
        _sessionHistory.FlushAllAccumulators(_sessions.Values);
        // Дебаунс-таймер MarkRead здесь НЕ сбрасывается: фасад делает это синхронно
        // (FlushPendingSave) ДО этого вызова — порядок в комментарии выше. Отложенная
        // запись не теряется, SaveSessions() завершается на том же потоке, без гонки с
        // диспозом. Роль зовётся только из SessionManager.KillAllProcesses (R-S3-5: дубль
        // сброса в роли убран — комментарий приписывал действие фасада, а код повторял его сам).
        var tasks = _sessions.Values
            .Select(e => e.Process)
            .OfType<Llm.ILlmSessionAdapter>()
            .Select(p => p.DisposeAsync().AsTask())
            .ToArray();
        if (tasks.Length == 0) return;
        try { Task.WaitAll(tasks, TimeSpan.FromSeconds(15)); }
        catch (AggregateException ex)
        {
            Console.Error.WriteLine($"[SessionManager] Остановка процессов при завершении: {ex.GetBaseException().Message}");
        }
    }
}
