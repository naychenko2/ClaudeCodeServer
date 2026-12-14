using ClaudeHomeServer.Core.Telemetry;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Llm.Claude;
using ClaudeHomeServer.Services.Turn;

namespace ClaudeHomeServer.Services.Llm;

// Фолбэк выбора модели при рантайм-ошибках доставки (ADR «Порядок резолва модели,
// классы ошибок фолбэка, защита от зацикливания» §2–4). Декоратор адаптера сессии:
// видит ВСЕ события хода через перехват OnMessage и при ошибке фолбэк-класса
// перезапускает ход на другой паре «модель × подписка»:
//
//   Уровень 1 — та же модель, другая подписка ТОГО ЖЕ пула: существующие механизмы
//               ротации (MarkExhausted → Pick → перенос транскрипта), новых не заводится;
//   Уровень 2 — следующий шаг цепочки хода (пресет слота тира, ADR-007 §4).
//               Алфавитного автоподбора провайдеров больше нет: ход без хвоста цепочки
//               после пула завершается честной ошибкой.
//
// Защита от зацикливания: каждая пара пробуется не более одного раза за ход
// (HashSet попыток), потолок подмен задаётся через FallbackSettingsStore
// (per-owner → global → дефолт), значение клампится в 1..HardMaxSubstitutions.
//
// SessionManager о подменах не знает: терминальные сообщения неудачных попыток
// задерживаются здесь, наружу уходит только финальный исход — статус, аккумулятор
// истории и наблюдатели задач видят ход одним целым. При исчерпании цепочки финал
// всегда ошибочный result: у задачи исполнителя существующий путь TaskExecutionService
// помечает сбой и уведомляет постановщика, а след перепробованных пар остаётся
// в ленте чата (финальный ErrorMessage + маркеры provider_switched).
//
// Промежуточные ошибки провайдера (529 и т.п.) задерживаются вместе с result попытки:
// подмена состоялась — красной карточки в ленте нет вовсе, сырой текст переезжает в
// ProviderSwitchedMessage.ErrorDetails; подмены не было — ошибка уходит downstream перед
// финальным result. Красная карточка остаётся только там, где ход реально не состоялся.
public sealed class FallbackLlmSessionAdapter : ILlmSessionAdapter, ITurnFencedSteeringAdapter
{
    private readonly ILlmSessionAdapter _inner;
    private readonly Func<string?> _effectiveModel;
    private readonly Func<ServerMessage, Task> _downstream;
    private readonly ClaudeSubscriptionPool _pool;
    private readonly LlmProviderRegistry? _providers;
    private readonly string _rootPath;
    private readonly Execution.IProcessLauncher? _launcher;
    // Стор настроек фолбэка. Жёсткий потолок (FallbackSettingsStore.HardMaxSubstitutions)
    // сохраняется; конкретное значение читается per-owner → global → дефолт каждый ход
    // заново (админская правка в UI применяется без рестарта). null — в тестах без DI,
    // читаем дефолт напрямую.
    private readonly FallbackSettingsStore? _fallbackSettings;
    // Цепочка хода (ADR-007 §4): упорядоченные конкретные модели пресета (первая = основная,
    // остальные = план фолбэка). null/один элемент — цепочки нет (существующий автоподбор).
    // Вычисляется вызывающим (фабрикой через ClaudeSession.EffectiveTurnChain) на каждом ходу.
    private readonly Func<IReadOnlyList<string>>? _effectiveChain;
    // Детский ли ход (по снимку политики, ClaudeSession.IsChildTurn): у ребёнка ротации подписок
    // нет — урок никогда не идёт по подписке (решение владельца, И2′). Параметр обязательный и
    // не-nullable: опциональный признак молча включал бы ротацию у ребёнка (ревью Х6).
    private readonly Func<bool> _isChildTurn;
    // Кулдаун недоступности провайдера (волна 2): провайдер, вернувший Unreachable/ProviderError,
    // помечается недоступным на TTL; фолбэк пропускает его шаги цепочки (fail-open). null (тесты).
    private readonly ProviderHealthRegistry? _health;
    // Наблюдаемая ёмкость окна модели (ContextOverflow): модель, не принявшая контекст размера N,
    // не получает последующие ходы с контекстом ≥ N. Заявленный ContextWindow — первичная оценка,
    // наблюдение — уточнение (конфиг расходится с фактическим лимитом тарифа). null (тесты) — fail-open.
    private readonly ContextCapacityRegistry? _capacity;
    // Оценка размера контекста текущего хода (ClaudeSession.LastContextTokens): по ней оркестратор
    // отсеивает кандидатов цепочки с заведомо меньшим окном. Передаётся в ResolveNextTarget ВСЕГДА,
    // а WouldFit различает источники ёмкости по достоверности: наблюдённый потолок (точный факт
    // отказа) отсеивает при ЛЮБОМ классе ошибки, заявленное окно каталога — только при
    // ContextOverflow (Major 3 ревью). null (тесты) — оценка 0, фильтр по ёмкости выключен.
    private readonly Func<int>? _lastContextTokens;
    // Источник оценки контекста для диагностики («живая» / «из истории» / «нет»): параллельный
    // Func<string>, собираемый фабрикой из того же замыкания, что и _lastContextTokens. Без него
    // очередной провал оценки пришлось бы снова ловить по «~0 токенов» в проде. null (тесты без
    // фабрики) — «нет». Контракт Func<int> оценки не меняется — это отдельный диагностический сигнал.
    private readonly Func<string>? _contextSource;
    // Лог подмен: без него оркестрацию нечем отлаживать на стенде (что классифицировали,
    // куда переключились, почему кандидат отвергнут). null (тесты без DI) — пишем в
    // Console.Error, как делал код до появления логгера.
    private readonly ILogger? _log;
    // Факт внутренних повторов CLI текущего хода (ClaudeSession.CliRetryStats, system/api_retry):
    // сколько раз headless-сессия сама переждала 429/529, суммарное ожидание (мс) и последний
    // HTTP-статус. null (тесты/без фабрики) — паспорт пишет нули (повторов не было).
    private readonly Func<CliRetryStats>? _cliRetryStats;
    // Замеры фаз старта хода (ClaudeSession.TurnStartTimings). null (тесты/без фабрики) — полей в паспорте нет.
    private readonly Func<TurnStartTimings>? _startTimings;
    // Счётчики drain сабагент-ватчера дельтой за ход (CP2-00, вердикт a2026082/M4). null
    // («ватчера не было», тесты/без фабрики) — полей в паспорте нет; (0, 0) — настоящий ноль.
    private readonly Func<(int Calls, long MsTotal)?>? _drainTimings;
    // Колбэк персиста сессий (SessionManager.SaveSessions через фабрику/контекст): нужен,
    // чтобы переписать sessions.json ВОССТАНОВЛЕННЫМИ значениями после restore в finally —
    // иначе финальный result успевает сохранить подменённую модель (ApplyStatusAsync →
    // SaveSessions ДО restore), и рестарт сервера в этом окне залипил бы чат на подмене
    // (возврат инцидента 2026-08-07). null (тесты без DI) — персист не вызывается.
    private readonly Action? _persist;
    // Requeue хода в серверную Pending взамен байпаса в _inner (null — тесты: откат к байпасу).
    private readonly Func<string, string, IReadOnlyList<string>?, int, bool, Task>? _enqueueBypass;
    // Сигнал «оркестрация завершена» в finally → SessionManager запускает разбор Pending (null — тесты).
    private readonly Action<string>? _orchestrationDone;
    // Жив ли наш выход в сеть (исходящий прокси). Спрашивается ТОЛЬКО при Unreachable: отличает
    // «эндпоинт вендора недоступен» (лечится сменой пары) от «канал наружу лёг» (сменой пары не
    // лечится — соседняя модель пойдёт тем же путём). null (тесты/без DI) — прежнее поведение.
    private readonly IEgressProbe? _egress;
    // Pre-flight проба локального эндпоинта (LocalEndpointProbe). Отличает «локальный
    // llama.cpp/vLLM выключен» от «облачный провайдер упал»: локальный Down на стартовой
    // паре → старт на первом живом шаге цепочки (мёртв эндпоинт, а не разговор); живых
    // шагов нет — понятная красная карточка (TurnFailureText.LocalModelDown). null
    // (тесты/без DI) — проба выключена, прежнее поведение (Unreachable → цепочка).
    private readonly ILocalEndpointProbe? _localProbe;
    // Гейт допуска ходов к локальному движку (потолок N, очередь FIFO, таймаут). Слот держит
    // ПОПЫТКА на локальном провайдере, а не ход целиком. null (тесты/без DI) — допуска нет.
    private readonly LocalEngineBusyTracker? _localGate;
    // Шина событий хода (ADR-013, этап 1): публикация turn/completed с TurnRunPassport
    // отсюда, запись в TurnRunLog — у подписчика SessionManager.HandleTurnCompleted.
    // null (тесты) — паспорт просто не публикуется, поведение прежнее.
    private readonly Turn.ITurnEventBus? _events;
    // Пауза перед повтором хода при лежащем канале наружу (тесты сокращают её до миллисекунд).
    private readonly TimeSpan _egressRetryDelay;
    // Корень профиля CLI на момент старта сессии (хостовый путь): источник для
    // переноса транскрипта и, у container-пользователя, способ вывести раскладку
    // песочных профилей (родитель = data/sandbox-profiles/{ownerId}).
    private readonly string? _initialProfileRoot;
    // Корень профиля ТЕКУЩЕЙ подписки/провайдера — обновляется каждой подменой
    private string? _profileRoot;
    // Шов восстановления уточнения (W2-INTAKE, ставит TurnProcessHost): текст уходит в очередь
    // следующего хода. Единственный вызов — финализатор журнала (W3-JOURNAL): ни ClaudeSession,
    // ни TurnIntake сами восстановления не зовут. true — поставлено или уже было (дедуп по
    // steerId); false — отказ постановки (QueueFull): id считается Lost. null (тесты без
    // SessionManager) — восстановления нет, недоказанные id считаются Lost без попытки.
    private readonly Func<string, string, Task<bool>>? _restoreSteer;
    // Проектный допуск провайдеров (фича «Запрещённые провайдеры в локальных проектах», B2):
    // предикат допуска по КЛЮЧУ ПРОВАЙДЕРА (хвост ревью B1), строит фабрику из единого
    // LlmProviderAvailability.IsAllowedInProject. Замыкание есть — чат в ЛОКАЛЬНОМ проекте и
    // проверка подана; null (серверный проект, тесты) — проверок нет. Запрет — настройка, а не
    // наблюдение: в ProviderHealthRegistry НЕ пишем (хвост ревью B1) и fail-open по нему нет.
    private readonly Func<string?, bool>? _projectPolicy;
    // Транскрипт чата на диске сервера. false — локальный проект (ADR-016): транскрипт на
    // устройстве в единственном профиле CLI, провайдера выбирает шлюз — переносить нечего
    private readonly bool _transcriptOnServer;
    // Владелец хода: у проектной сессии Info.OwnerId пуст (см. LlmSessionContext.OwnerId)
    private readonly string? _turnOwnerId;
    private readonly CancellationTokenSource _cts = new();

    // Активная оркестрация фолбэка (null — сообщения проходят насквозь)
    private FallbackTurn? _turn;
    private readonly object _gate = new();
    // Был ли requeue обхода в серверную Pending за текущую оркестрацию (finally триггерит drain
    // только когда есть что разбирать — иначе лишний drain на каждом ходе поверх штатного по result).
    private int _bypassRequeued;
    private volatile bool _userInterrupted;
    // Снимок MessageCount перед ходом: оркестратор восстанавливает счётчик в конце,
    // чтобы повторы не раздували «сообщения пользователя» (одно user-сообщение = +1)
    private int _snapshotMessageCount;

    public FallbackLlmSessionAdapter(
        ILlmSessionAdapter inner,
        Func<string?> effectiveModel,
        Func<ServerMessage, Task> downstream,
        ClaudeSubscriptionPool pool,
        LlmProviderRegistry? providers,
        string rootPath,
        Execution.IProcessLauncher? launcher,
        string? initialProfileRoot,
        Func<bool> isChildTurn,
        FallbackSettingsStore? fallbackSettings = null,
        Func<IReadOnlyList<string>>? effectiveChain = null,
        ProviderHealthRegistry? health = null,
        ILogger? log = null,
        Action? persist = null,
        ContextCapacityRegistry? capacity = null,
        Func<int>? lastContextTokens = null,
        Func<string, string, IReadOnlyList<string>?, int, bool, Task>? enqueueBypass = null,
        Action<string>? orchestrationDone = null,
        Func<string>? contextSource = null,
        Func<CliRetryStats>? cliRetryStats = null,
        IEgressProbe? egress = null,
        Turn.ITurnEventBus? events = null,
        TimeSpan? egressRetryDelay = null,
        ILocalEndpointProbe? localProbe = null,
        bool transcriptOnServer = true,
        string? turnOwnerId = null,
        LocalEngineBusyTracker? localGate = null,
        Func<TurnStartTimings>? startTimings = null,
        Func<(int Calls, long MsTotal)?>? drainTimings = null,
        Func<string, string, Task<bool>>? restoreSteer = null,
        Func<string?, bool>? projectPolicy = null)
    {
        _projectPolicy = projectPolicy;
        _isChildTurn = isChildTurn;
        _startTimings = startTimings;
        _drainTimings = drainTimings;
        _localGate = localGate;
        _inner = inner;
        _effectiveModel = effectiveModel;
        _downstream = downstream;
        _pool = pool;
        _providers = providers;
        _rootPath = rootPath;
        _launcher = launcher;
        _initialProfileRoot = initialProfileRoot;
        _fallbackSettings = fallbackSettings;
        _effectiveChain = effectiveChain;
        _health = health;
        _capacity = capacity;
        _lastContextTokens = lastContextTokens;
        _contextSource = contextSource;
        _cliRetryStats = cliRetryStats;
        _log = log;
        _persist = persist;
        _enqueueBypass = enqueueBypass;
        _orchestrationDone = orchestrationDone;
        _egress = egress;
        _events = events;
        _localProbe = localProbe;
        _transcriptOnServer = transcriptOnServer;
        _turnOwnerId = turnOwnerId ?? Info.OwnerId;
        _restoreSteer = restoreSteer;
        _egressRetryDelay = egressRetryDelay ?? EgressRetryDelay;
        _profileRoot = initialProfileRoot ?? ResolveRootFor(CurrentProviderKey(Info.Model));
    }

    // Ход сейчас под фолбэк-оркестрацией. По этому признаку SessionManager отходит в
    // сторону на rate_limit_event: ротацией подписок владеет оркестратор (M1 — на одно
    // событие реагирует ровно один механизм, см. комментарий у обработчика RateLimitMessage).
    public bool FallbackTurnActive => _turn is not null;

    // Оркестрация активна (ход под фолбэком) — SessionManager гейтит этим форсированный drain
    // серверной очереди: ходы, вернувшиеся из-под активной оркестрации через EnqueueBypass,
    // должны ждать её завершения, а не крутить цикл drain↔requeue (инцидент 2026-08-10 П3).
    public bool OrchestrationActive => _turn is not null;

    // Единая точка логирования: с DI — обычный ILogger, без него (тесты, ручная сборка
    // адаптера) — Console.Error, чтобы диагностика не пропадала совсем
    private void LogWarn(string message)
    {
        if (_log is not null) _log.LogWarning("[ModelFallback] {FallbackStep}", message);
        else Console.Error.WriteLine($"[ModelFallback] {message}");
    }

    // sid сессии — при двух параллельных фолбэк-сагах (два чата одновременно) лог без него
    // нечитаем: строки Подмена/Переполнение/Исчерпание перемешиваются без признака владельца.
    private void LogInfo(string message) => _log?.LogInformation("[ModelFallback] sid={Sid} {FallbackStep}", Info.Id, message);

    private void LogDebug(string message) => _log?.LogDebug("[ModelFallback] {FallbackStep}", message);

    // Эффективный потолок подмен для владельца ХОДА: личный слот → global → дефолт 4
    // (FallbackSettingsStore.DefaultMaxSubstitutions), значение клампится ClampMaxSubstitutions.
    // Ключ — _turnOwnerId (у проектного чата это арендатор): Info.OwnerId у проектной сессии
    // пуст по контракту, и по нему читался бы global-слой.
    internal int EffectiveMaxSubstitutions() =>
        _fallbackSettings?.ResolveMaxSubstitutions(_turnOwnerId)
        ?? FallbackSettingsStore.DefaultMaxSubstitutions;

    // Повторов хода при лежащем выходе в сеть — один. Предел сознательный, той же природы, что
    // потолок добиваний сабагента: канал либо моргнул (тогда одного повтора хватает), либо лежит
    // всерьёз — и тогда честный отказ полезнее молчаливого цикла ожидания.
    internal const int MaxEgressRetries = 1;

    // Повтор той же пары при пропавшем файле аргумента (--agents / --mcp-config) — один: CLI
    // перезапускается и пересобирает файлы; повтор не помог — честная ошибка хода. Той же природы,
    // что MaxEgressRetries: локальная причина, смена пары «модель × подписка» её не лечит.
    internal const int MaxLocalFileRetries = 1;

    // Пауза перед повтором. Наблюдаемые отказы прокси длятся секунды (рестарт/исчерпание
    // соединений), поэтому ждать долго незачем, а бить сразу — бессмысленно.
    internal static readonly TimeSpan EgressRetryDelay = TimeSpan.FromSeconds(5);

    // Адрес канала для лога: без него «выход в сеть недоступен» не отличить от «прокси не тот».
    // Секретов не несёт — TryParseProxy оставляет только Host:Port, креденшалы URL отбрасывает.
    private string EgressAddress() => (_egress as EgressProbe)?.ProxyAddress ?? "канал";

    // Проба канала не имеет права уронить ход: её отказ читается как «не знаем» → ведём себя
    // как раньше (обычный Unreachable с кулдауном и цепочкой).
    private async Task<bool> IsEgressDownAsync()
    {
        try { return await _egress!.IsDownAsync(_cts.Token); }
        catch (Exception ex)
        {
            LogWarn($"Проба выхода в сеть не удалась ({Info.Id}): {ex.Message} — считаем канал живым");
            return false;
        }
    }

    public Session Info => _inner.Info;
    public LlmCapabilities Capabilities => _inner.Capabilities;
    public int CurrentTurnAgentDepth => _inner.CurrentTurnAgentDepth;
    public bool CurrentTurnSuppressTasksExecute => _inner.CurrentTurnSuppressTasksExecute;
    public bool HasLiveTurn => _inner.HasLiveTurn;

    public bool HasQueuedTurn => _inner.HasQueuedTurn;
    // Фоновые задачи живут в обёрнутом ClaudeSession-прогоне — делегируем (P12/P15: фолбэк
    // запускает ход через inner CLI, pending bg у inner).
    public bool HasPendingBg => _inner.HasPendingBg;
    // Учтённые фоновые задачи живут в обёрнутом прогоне — делегируем (как HasPendingBg)
    public bool HasTrackedBg => _inner.HasTrackedBg;
    public bool HasTrackedCommandBg => _inner.HasTrackedCommandBg;
    public bool HasLiveBgAgents => _inner.HasLiveBgAgents;
    // Продолжение живёт в обёрнутом ClaudeSession-прогоне — делегируем (как HasPendingBg).
    public bool IsContinuationInFlight => _inner.IsContinuationInFlight;
    public long SubmittedTurnSeq => _inner.SubmittedTurnSeq;

    public Task StartAsync() => _inner.StartAsync();
    public Task CompactAsync() => _inner.CompactAsync();
    public void RespondPermission(string requestId, string behavior) => _inner.RespondPermission(requestId, behavior);
    public void AnswerQuestion(string toolUseId, string updatedInputJson) => _inner.AnswerQuestion(toolUseId, updatedInputJson);
    public void RespondPlan(string requestId, bool approve, string? feedback) => _inner.RespondPlan(requestId, approve, feedback);
    public bool TrySetPermissionModeLive(ClaudeMode mode) => _inner.TrySetPermissionModeLive(mode);
    public bool TrySetModelLive(string model) => _inner.TrySetModelLive(model);

    // ── Журнал добавок идущего хода (W3-JOURNAL) ────────────────────────────────────────
    // Единственный владелец журнала и единственный вызов RestoreSteer в продукте. Обёрнутый
    // ClaudeSession считает доставку и публикует вердикт (OnSteerDelivered, шов ставит фабрика);
    // журнал решает, что с ней делать. Доказательство доставки — uuid в точном resume текущего
    // профиля (CompletedIds вердикта); эхо, Result и события хода доказательством не являются.
    // Недоказанное доезжает до_model двумя путями, взаимоисключающими на одну попытку
    // (суффикс XOR restore): в тексте следующей попытки (Carried) или через RestoreSteer на
    // финальной ветке — ровно один раз на id. Журнал и его переходы под `turn.Sync`; файловые
    // операции и await RestoreSteer — вне лока, после ожидания состояние перечитывается.

    public bool HasSteerEcho(string steerId) => _inner.HasSteerEcho(steerId);

    public async Task<SteerOutcome> TrySteerAsync(string text, string steerId)
    {
        // Транскрипта нет на сервере (локальный проект): доказать доставку нечем никогда —
        // Unsupported БЕЗ записи в журнал: добавка не входит в историю хода, вызывающий идёт
        // прежним путём (очередь следующего хода). Тот же вердикт, что у обёрнутого
        // ClaudeSession, проверяется ДО делегирования: реальный фолбэк обязан отвечать
        // Unsupported, даже когда inner о транскрипте не знает (7231d060).
        if (!_transcriptOnServer || string.IsNullOrEmpty(text) || string.IsNullOrEmpty(steerId))
            return SteerOutcome.Unsupported;

        var turn = _turn;
        // Оркестрации нет — хода, которому уточняют, нет: TurnEnded (тот же путь очереди).
        if (turn is null) return SteerOutcome.TurnEnded;

        // Идемпотентность по id — до делегирования: повторная строка ушла бы в stdin вторым
        // разом (после конца эпизода реестр inner пуст и записал бы id заново).
        lock (turn.Sync)
        {
            if (turn.HasSteer(steerId)) return SteerOutcome.Accepted;
        }

        var outcome = await _inner.TrySteerAsync(text, steerId);
        if (outcome != SteerOutcome.Accepted) return outcome;

        lock (turn.Sync)
        {
            turn.NoteSteerAccepted(steerId, text);
            LogInfo($"Журнал: уточнение принято (sid={Info.Id}, steer={steerId}, записей {turn.Steers.Count})");
        }
        return SteerOutcome.Accepted;
    }

    // R1-3: fenced-шов. Fence умеет только inner (ClaudeSession), который сам проверяет номер
    // хода под своим _stdinLock. Неподдерживающий inner — Unsupported: старый двухаргументный
    // путь здесь НЕ зовётся, иначе добавка, прицеленная в auto-ход исполнителя, потеряла бы
    // привязку к номеру и могла уехать в следующий ход (через fallback-ротацию тем более:
    // у каждого прогона свой номер). Журнал — тот же, что у двухаргументного пути: принятая
    // добавка обязана пережить подмену попытки так же, как при обычном уточнении.
    public async Task<SteerOutcome> TrySteerAsync(string text, string steerId, long expectedTurnSeq)
    {
        if (!_transcriptOnServer || string.IsNullOrEmpty(text) || string.IsNullOrEmpty(steerId))
            return SteerOutcome.Unsupported;
        if (_inner is not ITurnFencedSteeringAdapter fenced)
            return SteerOutcome.Unsupported;

        var turn = _turn;
        if (turn is null) return SteerOutcome.TurnEnded;

        lock (turn.Sync)
        {
            if (turn.HasSteer(steerId)) return SteerOutcome.Accepted;
        }

        var outcome = await fenced.TrySteerAsync(text, steerId, expectedTurnSeq);
        if (outcome != SteerOutcome.Accepted) return outcome;

        lock (turn.Sync)
        {
            turn.NoteSteerAccepted(steerId, text);
            LogInfo($"Журнал: fenced-уточнение принято (sid={Info.Id}, steer={steerId}, seq={expectedTurnSeq}, записей {turn.Steers.Count})");
        }
        return SteerOutcome.Accepted;
    }

    // Вердикт доставки эпизода — от подписчика OnSteerDelivered (ставит фабрика). Поздний
    // вердикт завершённой оркестрации — no-op: журнала уже нет, как и позднего вердикта мёртвой
    // попытки. Пустой вердикт (ничего не принималось) не трогает журнал.
    internal async Task OnSteerVerdictAsync(SteerDeliveryVerdict verdict)
    {
        var turn = _turn;
        if (turn is null || verdict.IsEmpty) return;

        lock (turn.Sync)
        {
            if (turn.Settled) return;
            // Completed → Durable; Unproven — остаются как есть (Accepted/Carried): Unproven —
            // не отдельное состояние, а отсутствие доказательства. Хвост — один на эпизод.
            turn.ApplyVerdict(verdict);
            // Primary задержан под живым журналом — вердикт разрешает ожидание попытки:
            // цикл дальше решает исход (обычная классификация отказа или стир-финализатор).
            if (turn.PrimaryHeld) turn.ResolveHeldAttempt();
        }
    }

    public void Interrupt()
    {
        // Остановка пользователем — не ошибка доставки: фолбэк на этом ходу запрещён
        _userInterrupted = true;
        // Разбудить ожидание повтора при лежащем канале (Cancel по уже освобождённому CTS
        // законен только до Dispose — его мы не зовём, ход живёт до конца оркестрации)
        FallbackTurn? turn;
        lock (_gate) turn = _turn;
        try { turn?.Interrupted.Cancel(); }
        catch (ObjectDisposedException) { /* ход уже свернулся — будить некого */ }
        _inner.Interrupt();
    }

    public async ValueTask DisposeAsync()
    {
        _cts.Cancel();
        await _inner.DisposeAsync();
    }

    // Запуск хода с фолбэк-оркестрацией. Возвращаемся сразу (как базовый адаптер):
    // цикл живёт в фоне и держит ход в своих руках до финального исхода.
    public Task SendMessageAsync(string text, IReadOnlyList<string>? attachedPaths = null,
        int agentDepth = 0, bool suppressTasksExecute = false, string? turnModelOverride = null)
    {
        // Явная модель хода (голосовой ход на модели места chat-voice): ставим на внутренний
        // адаптер ДО чтения цепочки — RunFallbackLoopAsync снимает её (EffectiveTurnChain)
        // уже на старте, а RunTurnAsync перепишет то же значение и сбросит в finally.
        (_inner as Claude.ClaudeSession)?.SetTurnModelOverride(turnModelOverride);
        lock (_gate)
        {
            // Оркестрация уже идёт (нештатно: SessionManager считает чат свободным — результат
            // хода ушёл downstream, статус Active, — а адаптер ещё держит _turn в окне между
            // SettleAsync и finally). Раньше тут был байпас — ход уходил в _inner (невидимая
            // очередь _turnLock ClaudeSession) мимо серверной Pending, без дедупа и фолбэк-защиты:
            // гонка same-process давала ложный Unreachable (П1), а повторные доставки — дубли
            // (П3). Теперь возвращаем ход в серверную очередь Pending: он дождётся конца
            // оркестрации (finally триггерит drain) и пойдёт под штатным фолбэком как новый _turn.
            // EnqueuePendingAsync дедупит Agent-сообщения по text+persona — повторный requeue
            // того же хода безопасен (Duplicate). Колбэк не настроен (тесты без SessionManager) —
            // откат к прежнему байпасу, чтобы не терять ходы.
            if (_turn is not null)
            {
                if (_enqueueBypass is not null)
                {
                    Interlocked.Exchange(ref _bypassRequeued, 1);
                    LogWarn($"Доставка при активной оркестрации — возврат в серверную очередь Pending (session {Info.Id}, «{Truncate(text, 60)}»). " +
                            "Ход дождётся конца оркестрации и пойдёт под штатным фолбэком.");
                    return _enqueueBypass(Info.Id, text, attachedPaths, agentDepth, suppressTasksExecute);
                }
                LogWarn($"Доставка при активной оркестрации — байпас в _inner (session {Info.Id}, «{Truncate(text, 60)}»): колбэк requeue не настроен (тесты).");
                return _inner.SendMessageAsync(text, attachedPaths, agentDepth, suppressTasksExecute, turnModelOverride);
            }
            _turn = new FallbackTurn();
        }
        _userInterrupted = false;
        _snapshotMessageCount = Info.MessageCount;
        var turn = _turn;
        _ = Task.Run(() => RunFallbackLoopAsync(turn, text, attachedPaths ?? [], agentDepth, suppressTasksExecute, turnModelOverride));
        return Task.CompletedTask;
    }

    // Перехват событий хода: терминальные сообщения попытки задерживаются до решения
    // оркестратора (провал+повтор / финал), остальные идут downstream сразу.
    internal Task HandleMessageAsync(ServerMessage msg)
    {
        var turn = _turn;
        if (turn is null)
        {
            // Осиротевший терминал завершённого прогона. _turn=null значит, что оркестрация
            // фолбэка снята — SettleAsync/FailExhausted отработали и финал хода (Result/Exited)
            // УЖЕ ушёл downstream, а SessionManager получил его и разобрал очередь по первому
            // терминалу. Поздний ExitedMessage доживающего/завершённого процесса (приходит с
            // опозданием до ~30 мин, либо как «хвост» после штатного result) тут — избыточный
            // повторный триггер разбора очереди (симптом 2: дублирующиеся авто-ходы
            // «Персона-исполнитель завершила»). В SessionManager эту же природу лечит
            // DrainOnExitedRun (привязка к RunId: после первого терминала сбрасывается, и поздний
            // exited чужого прогона не триггерит), но здесь — второй рубеж: глотаем ExitedMessage,
            // чтобы он вообще не ушёл вниз как лишний терминал. ResultMessage при turn=null тоже
            // аномален, но несёт данные хода; фильтровать только его рискованнее возможного дубля,
            // поэтому вниз пропускаем — а Exited это лишь факт смерти процесса, его потеря безопасна.
            if (msg is ExitedMessage) return Task.CompletedTask;
            // Служебное сообщение оркестратора — клиенту не уходит ни при каком состоянии хода
            if (msg is ApiRetryMessage) return Task.CompletedTask;
            return _downstream(msg);
        }

        switch (msg)
        {
            case ApiRetryMessage ar:
                // CLI собирается повторить упавший запрос. Ожидание длиннее порога (Retry-After
                // провайдера: Kimi на исчерпанной квоте просит 30 с) — обрываем попытку и уходим
                // по цепочке, как на rejected-окне подписки. Короткие паузы разовых сбоев CLI
                // переживает сам. Вниз сообщение не идёт никогда.
                lock (turn.Sync)
                {
                    if (turn.Settled || turn.AttemptResolved) return Task.CompletedTask;
                    // Время «сброса» = пауза, названная провайдером (Retry-After). Пишется НЕЗАВИСИМО
                    // от того, сработал ли обрыв (фолбэки-д2, major ревью R-ПП): CLI сообщает
                    // Retry-After и на короткую паузу, которую пережил сам (инцидент 2026-12-12:
                    // 5153 мс под порогом 12 с), и если повтор затем вернёт финальный 5xx,
                    // health-блок возьмёт настоящий срок из хода, а не фиксированный
                    // CooldownMinutes — 503, глушивший движок на секунды, не должен глохнуть
                    // пять минут. Набор статусов тот же, что у обрыва (429/5xx): прочие ничего
                    // не обещают. Подписка пула Claude: пул пропустит её ровно на столько,
                    // сколько просил провайдер, а не на DefaultExhaustion (30 мин) — короткий 429
                    // с Retry-After не выводит живую подписку из пула на полчаса.
                    if (HasProviderRetryStatus(ar))
                        turn.RateLimitResetsAt ??= DateTime.UtcNow.AddMilliseconds(ar.DelayMs)
                            .ToString("o", System.Globalization.CultureInfo.InvariantCulture);
                    if (!ShouldAbortRetryWait(ar)) return Task.CompletedTask;
                    turn.RetryAbortStatus = ar.Status;
                    turn.RetryAbortDelayMs = ar.DelayMs;
                    var raw = $"API Error: {ar.Status} · CLI собирался ждать повтор {ar.DelayMs} мс "
                        + $"(попытка {ar.Attempt}, {ar.Error ?? "—"}) — попытка прервана сервером, порог {_providers?.AbortRetryDelayMs} мс";
                    turn.NoteErrorText(raw);
                    turn.Hold(new ErrorMessage(TurnFailureText.ProviderAsksToWait(ar.Status, ar.DelayMs),
                        ExpectResultFollows: true, Details: raw));
                    turn.ResolveAttempt(AttemptEndKind.RetryWaitTooLong);
                }
                return Task.CompletedTask;

            case ResultMessage res:
                lock (turn.Sync)
                {
                    if (turn.Settled) return _downstream(msg);
                    // Result попытки задерживаем: при повторе он не должен завершить ход
                    // в SessionManager (статус/аккумулятор/наблюдатели задач), а при
                    // финале уйдёт наружу решением оркестратора.
                    // W3-JOURNAL: при живом (недоказанном) журнале primary НЕ разрешает
                    // попытку — её исход решает вердикт доставки: хвост ещё может прийти,
                    // окно ещё идёт. Primary лежит в Held, AttemptTcs ждёт, терминал/drain/
                    // паспорт не тронуты; вердикт разбудит ожидание ResolveHeldAttempt.
                    if (!turn.AttemptResolved && turn.HasUnprovenSteers())
                    {
                        turn.Hold(res);
                        turn.PrimaryResult = res;
                        turn.PrimaryHeld = true;
                        return Task.CompletedTask;
                    }
                    turn.NoteResult(res);
                    return Task.CompletedTask;
                }

            case ErrorMessage { ExpectResultFollows: true } em:
                // Текст API-ошибки провайдера ПЕРЕД result. Раньше он уходил в ленту сразу, ДО
                // классификации: при успешной подмене человек видел красную карточку сбоя, за
                // которой шёл нормальный ответ (замер по проду: 9 таких «ложных тревог» из 16
                // карточек в одном чате). Теперь ошибка ЗАДЕРЖИВАЕТСЯ так же, как result попытки,
                // а показывать её решает оркестратор:
                //   • подмена состоялась → карточки в ленте нет вовсе, сырой текст едет в
                //     ProviderSwitchedMessage.ErrorDetails («Подробности» внутри маркера);
                //   • подмены не было (FailClosedAsync/FailExhaustedAsync) → ошибка уходит
                //     downstream как есть, строго ПЕРЕД финальным result.
                lock (turn.Sync)
                {
                    if (turn.Settled) return _downstream(msg);
                    turn.NoteErrorText(RawErrorText(em));
                    // Уборка прерванной ротацией попытки — глотаем, как и прочие её терминалы
                    if (turn.SwallowCleanup) return Task.CompletedTask;
                    turn.Hold(msg);
                    return Task.CompletedTask;
                }

            case ErrorMessage em:
                lock (turn.Sync)
                {
                    if (turn.Settled) return _downstream(msg);
                    turn.NoteErrorText(RawErrorText(em));
                    // Win32-маркер из Details: ClaudeSession кладёт префикс "[Win32:NNN]"
                    // при сбое Process.Start и при локальном PromptOverflowException
                    // (см. ClaudeSession.RunTurnAsync → catch). Извлекаем и пробрасываем
                    // в outcome.Win32ErrorCode — TurnErrorClassifier ловит 206 и
                    // отдаёт FallbackErrorClass.PromptOverflow, без ротации модели.
                    turn.NoteWin32Code(ExtractWin32Code(em.Details));
                    if (turn.SwallowCleanup) return Task.CompletedTask; // уборка прерванной ротацией попытки
                    turn.Hold(msg);
                    turn.ResolveAttempt(AttemptEndKind.FatalError);
                    return Task.CompletedTask;
                }

            case ExitedMessage exited:
                lock (turn.Sync)
                {
                    if (turn.Settled) return _downstream(msg);
                    if (turn.SwallowCleanup)
                    {
                        turn.CleanupExited.TrySetResult(); // процесс убит ротацией — глотаем
                        return Task.CompletedTask;
                    }
                    // Терминал ЧУЖОГО прогона: ход этой попытки в нём не подавался (штатная смерть
                    // прогона предыдущего хода, доживавшего после своего result). Попытку не трогаем —
                    // иначе её исход становится ProcessGone → Unreachable → подмена модели на живой
                    // подписке (инцидент 2026-08-11: opus → glm-5.2 без единой ошибки доставки).
                    // Глотаем ДО turn.Hold: иначе чужой Exited осядет в held и при SettleAsync
                    // (foreach var m in held await _downstream(m)) уйдёт downstream лишним терминалом —
                    // та же природа, что в ветке _turn is null выше.
                    if (!IsOwnExited(exited.TurnSeq, turn.AttemptTurnSeq)) return Task.CompletedTask;
                    turn.Hold(msg);
                    // Процесс умер без result — обрыв потока. Если попытка уже разрешена
                    // result'ом — это штатный выход после хода, не новый исход
                    if (!turn.AttemptResolved) turn.ResolveAttempt(AttemptEndKind.ProcessGone);
                    return Task.CompletedTask;
                }

            case RateLimitMessage rl:
                // Сначала downstream: SessionManager пишет usage-снимок и помечает пул
                // (существующий механизм), реакция фолбэка — после, по помеченному пулу
                return ForwardThenAsync(msg, () =>
                {
                    lock (turn.Sync)
                    {
                        if (turn.Settled || turn.AttemptResolved) return;
                        if (rl.Status != "rejected" || !ClaudeSubscriptionPool.IsExhaustionWindow(rl.LimitType)) return;
                        // CLI приостановил ход до сброса окна — снимем его с паузы и уйдём
                        // на другую подписку (ADR §2: rejected по окну исчерпания = фолбэк)
                        turn.RateLimitResetsAt = rl.ResetsAt;
                        turn.ResolveAttempt(AttemptEndKind.RateLimited);
                    }
                });

            default:
                return _downstream(msg);
        }
    }

    // Сырой технический текст ошибки. С 18.08.2026 ClaudeSession кладёт в Text человеческую
    // формулировку («Модель перегружена…»), а ответ CLI — в Details. Классификатор
    // (TurnErrorClassifier) и «Подробности» маркера работают ТОЛЬКО с сырым текстом: по
    // русской формулировке ни «overloaded», ни «429» не распознаются, и ход, который должен
    // был уйти на подмену, завершился бы честной ошибкой (класс None).
    private static string RawErrorText(ErrorMessage em) =>
        string.IsNullOrWhiteSpace(em.Details) ? em.Text : em.Details!;

    // Парсит префикс "[Win32:NNN]" из Details ErrorMessage (ClaudeSession ставит первым
    // токеном при сбое Process.Start и при локальном PromptOverflowException). null —
    // маркера нет, нечего передавать в outcome. Соответствует TurnErrorClassifier.
    // HasWin32Marker, который тоже начинает строку с префикса — парсинг тут зеркальный.
    private static int? ExtractWin32Code(string? details)
    {
        if (string.IsNullOrEmpty(details) || !details.StartsWith("[Win32:", StringComparison.Ordinal))
            return null;
        var end = details.IndexOf(']');
        if (end < 0 || end <= 7) return null; // длина префикса "[Win32:" = 7
        var span = details.AsSpan(7, end - 7); // начинаем с '2' в "206]"
        return int.TryParse(span, System.Globalization.NumberStyles.Integer,
            System.Globalization.CultureInfo.InvariantCulture, out var n) ? n : null;
    }

    // Снимает префикс "[Win32:NNN]" из Details, который ClaudeSession кладёт для
    // классификатора. Пользовательский текст ошибки без него: человек видит «Промпт хода
    // превысил…», а не «[Win32:206]Промпт хода превысил…». Сам код через ExtractWin32Code
    // уже едет в outcome.Win32ErrorCode, и классификатор PromptOverflow не сломается.
    private static string? StripWin32Marker(string? text)
    {
        if (string.IsNullOrEmpty(text) || !text.StartsWith("[Win32:", StringComparison.Ordinal))
            return text;
        var end = text.IndexOf(']');
        if (end < 0) return text;
        return text[(end + 1)..];
    }

    // Снимает служебный маркер гибели процесса из видимых «Подробностей» (классификатор уже отработал)
    private static string? StripProcessKilledMarker(string? text) =>
        text is not null && text.StartsWith(TurnErrorClassifier.ProcessKilledMarker, StringComparison.Ordinal)
            ? text[TurnErrorClassifier.ProcessKilledMarker.Length..].TrimStart()
            : text;

    // Снимает маркер «файл аргумента не найден» из видимых «Подробностей» (классификатор уже
    // отработал и выдал LocalFileMissing). Без снятия человек читал бы «[Local:file-missing]
    // Error: --agents file not found…» в «Подробностях» — маркер технический, а вот сам stderr
    // (после маркера) человек видеть должен: он и есть причина.
    private static string? StripLocalFileMissingMarker(string? text) =>
        text is not null && text.StartsWith(TurnErrorClassifier.LocalFileMissingMarker, StringComparison.Ordinal)
            ? text[TurnErrorClassifier.LocalFileMissingMarker.Length..].TrimStart()
            : text;

    // Снимает маркер «среда исполнения заморожена» из видимых «Подробностей» (классификатор
    // уже отработал и выдал SliceFrozen). Без снятия человек читал бы «[Isolation:slice-frozen]
    // Не могу запустить изолированный процесс…» — маркер технический, а причина после него
    // человеку видна и без него.
    private static string? StripSliceFrozenMarker(string? text) =>
        text is not null && text.StartsWith(TurnErrorClassifier.SliceFrozenMarker, StringComparison.Ordinal)
            ? text[TurnErrorClassifier.SliceFrozenMarker.Length..].TrimStart()
            : text;

    // Снимает маркер «остановлен сервером» из видимых «Подробностей» (классификатор уже отработал
    // и выдал None → FailClosedAsync). Без снятия человек читал бы «[Process:stopped-by-server]
    // процесс агента остановлен сервером…» в «Подробностях» — технический шум.
    private static string? StripProcessStoppedByServerMarker(string? text) =>
        text is not null && text.StartsWith(TurnErrorClassifier.ProcessStoppedByServerMarker, StringComparison.Ordinal)
            ? text[TurnErrorClassifier.ProcessStoppedByServerMarker.Length..].TrimStart()
            : text;

    // Снимает маркер «остановлен сервером» из Details ErrorMessage перед отправкой в ленту
    // (FailClosedAsync: класс None, маркер нужен только классификатору).
    private static ErrorMessage StripStoppedByServerMarker(ErrorMessage em) =>
        em.Details is not null
            && em.Details.StartsWith(TurnErrorClassifier.ProcessStoppedByServerMarker, StringComparison.Ordinal)
            ? em with { Details = StripProcessStoppedByServerMarker(em.Details) }
            : em;

    // Сырые тексты задержанных ошибок попытки — в «Подробности» маркера подмены.
    // null — гасить было нечего (ошибка не приходила).
    private static string? HeldErrorDetails(IEnumerable<ServerMessage> held)
    {
        var parts = held.OfType<ErrorMessage>()
            .Select(RawErrorText)
            .Where(s => !string.IsNullOrWhiteSpace(s))
            .ToArray();
        return parts.Length == 0 ? null : string.Join("\n", parts);
    }

    // Основной цикл: попытка → исход → классификация → ротация → повтор.
    private async Task RunFallbackLoopAsync(FallbackTurn turn, string text,
        IReadOnlyList<string> attachedPaths, int agentDepth, bool suppressTasksExecute,
        string? turnModelOverride = null)
    {
        // Учёт попыток «модель × подписка × маршрут» (ADR §4, SUB-2KEY): пара не пробуется
        // дважды за ход. Маршрут в тройке — у записей с резервным API-ключом (FallbackApiKey)
        // один и тот же ключ даёт РАЗНЫЕ попытки (OAuth и API): без маршрут-измерения вторая
        // попытка на том же ключе отскакивала бы об attempted (требование A3 п.5).
        var attempted = new HashSet<(string Model, string Key, ClaudeSubRoute Route)>();
        // След перепробованных пар — в финальную ошибку (виден в ленте/карточке задачи).
        // Хранится структурой: для ленты берём поставщика и причину, для лога — модель и ключ.
        var trace = new List<AttemptTrace>();
        var substitutions = 0;
        AttemptEnd? lastEnd = null;

        // Учёт для паспорта хода (TurnRunLog): чем кончился ход и какой ценой. turnOutcome
        // ставится ПЕРЕД каждым выходом из цикла, паспорт пишется один раз в finally — так
        // ни одна ветка выхода не остаётся неучтённой. Дефолт «cancelled» — на случай выхода
        // по закрытию сессии, где терминала нет вовсе.
        var startedAt = DateTime.UtcNow;
        var turnOutcome = "cancelled";
        var egressRetries = 0;
        // Повтор той же пары при пропавшем файле аргумента (--agents / --mcp-config): один,
        // как и egressRetries. CLI перезапускается и пересобирает файлы; повтор не помог — финал.
        var localFileRetries = 0;
        // Повторы той же пары на соседнем аккаунте стороннего провайдера (ротация аккаунтов,
        // аналог уровня 1 пула Claude): не больше числа аккаунтов провайдера за ход.
        var accountRetries = 0;
        // Ожидания короткой паузы RateLimit на последнем живом шаге (ветка next is null):
        // один на ход — дождаться истечения паузы и повторить; второй отказ той же пары —
        // честный финал, не бесконечный цикл.
        var rateLimitWaitRetries = 0;
        FallbackErrorClass? lastClass = null;

        // Цепочка хода (ADR-007 §4): конкретные модели пресета, первый = основной, остальные
        // = план фолбэка. Есть цепочка (Count > 1) — фолбэк идёт по её шагам; нет (одноэлементная
        // или пустая) — после пула честная ошибка, автоподбора больше нет. Вычисляем один раз за ход.
        var chain = _effectiveChain?.Invoke() ?? Array.Empty<string>();
        var chainIndex = 0;
        // Детский ход определяем один раз за оркестрацию — тем же снимком, что и цепочку.
        var childTurn = _isChildTurn();
        // Отладка «почему выбралась эта модель»: построенная цепочка хода одной строкой.
        LogDebug($"Цепочка хода ({Info.Id}): [{string.Join(", ", chain)}]");

        // Фактическая пара текущей попытки «модель × ключ». Берётся из шага цепочки или
        // эффективной модели на СТАРТЕ и далее обновляется применённой подменой (next), а не
        // пересчитывается из _effectiveModel() каждую итерацию. _effectiveModel() — НАМЕРЕНИЕ
        // хода (слот/назначение места); оно не отражает подмену на эквивалент стороннего
        // провайдера. Считай от него — и в attempted ляжет намерение (напр. «opus»), а
        // проверка зацикливания пойдёт по эквиваленту — пары разойдутся, и одна мёртвая пара
        // повторится до потолка (инцидент 2026-08-07).
        var currentModel = chain.Count > 0 ? chain[chainIndex] : (_effectiveModel() ?? "");
        // Ключ ТЕКУЩЕЙ пары — «где ход реально идёт», а не «чей это шаг»: по нему идут
        // MarkExhausted/MarkAuthDead и сборка env хода, а env собирается из Info.Provider.
        // Поэтому здесь нельзя звать ProviderKeyFor: он для КАНДИДАТОВ и вправе выбрать
        // подписку пула сам — 429 у claude-1 пометил бы исчерпанной живую claude-2.
        var currentKey = CurrentProviderKey(currentModel);
        // Маршрут аутентификации текущей пары (SUB-2KEY): OAuth либо API (резервный ключ
        // записи, либо запись «только API»). Перевышается на верху каждой итерации: после
        // пометки или ApplyTarget маршрут того же ключа мог смениться. Для ключей вне пула
        // (сторонние провайдеры) значение не используется — по ним маршрут не резолвится.
        var currentRoute = _pool.ResolveRoute(currentKey) ?? ClaudeSubRoute.OAuth;

        // Снимок «модели × провайдера» на старте хода. Подмены внутри хода пишутся в
        // Info.Model/Provider (процесс попытки пересобирается из них), но в finally исходные
        // значения восстанавливаются — иначе ход фолбэка переписывал бы модель чата навсегда
        // (инцидент 2026-08-07: чат залип на qwen3.7-plus после одной подмены). appliedModel/
        // appliedProvider — последнее значение, записанное ApplyTarget; по нему CAS в finally.
        var origModel = Info.Model;
        var origProvider = Info.Provider;
        var appliedModel = origModel;
        var appliedProvider = origProvider;
        // Была ли за ход хоть одна смена ТИПА поставщика (шаг цепочки/сторонний провайдер,
        // IsProviderSwitch:true). Накапливается по «или»: тихая ротация подписки того же пула
        // Claude флаг не сбрасывает (сценарий «шаг цепочки → 429 → тихая ротация → успех» —
        // restore обязан сработать по накопленному флагу). Решает в finally, что восстанавливать
        // и переносить ли транскрипт обратно — регрессия волны 2 (см. блок restore ниже).
        var anyProviderSwitch = false;
        // Слот допуска текущей попытки на локальном провайдере (null — попытка не локальная).
        // Освобождается по концу попытки, перед переходом на следующую пару и в finally.
        IDisposable? attemptSlot = null;

        // «Стоп» во время await-окна стартовых блоков (проба CheckAsync и StepLocalDownAsync
        // в поисковых циклах (0)/(а1)/(б)/(в)): Interrupt() лишь ставит флаг и окно доезжает
        // до конца, поэтому проверка нужна ПРЯМО ПЕРЕД побочными эффектами (перенос
        // транскрипта, запись Info.Model/Provider, маркер provider_switched) — иначе
        // отменённый ход исполняет их и завершается interrupted уже после. Возвращает true,
        // если ход прерван в окне: outcome выставлен и учёт не доказанных попыток сделан —
        // осталось осадить held и выйти.
        bool InterruptedInAwaitWindow()
        {
            if (!_userInterrupted) return false;
            turnOutcome = "interrupted";
            MarkUnprovenCancelled(turn);
            return true;
        }

        try
        {
            // «Стоп» ДО блоков побочных эффектов (хвост ревью B2, п.2): блоки (0) и стартовых
            // подмен ((а1)/(б)/(в)) переносят транскрипт и пишут маркер provider_switched —
            // отменённый ход не должен оставлять ни того, ни другого. Финал тот же, что у
            // проверки наверху цикла: нейтральный исход, без фолбэка.
            if (_userInterrupted) { turnOutcome = "interrupted"; MarkUnprovenCancelled(turn); await SettleAsync(turn); return; }

            // (0) Проектный допуск (фича «Запрещённые провайдеры в локальных проектах», B2):
            // пара запрещена (провайдер с HiddenInLocalProjects в локальном проекте) — НЕ
            // стартует, даже без health, пробы и цепочки: запрет проверяется ДО всех веток
            // ниже и без них. Запрет — настройка, а не наблюдение (кулдаун, проба), поэтому
            // ветка fail-CLOSED, как у пробы: исходник исполнять нельзя, «остаться на паре»
            // (fail-open кулдауна) здесь неприменимо. Есть разрешённый шаг цепочки — стартуем
            // с первого живого (остывший разрешённый — fail-open, как у окна 1M: кулдаун
            // наблюдение, запрет — нет); перенос транскрипта обязателен (fail-closed — как
            // у пробы): без --resume стартовать нельзя. Нет цели или перенос сорвался —
            // честная ошибка хода (TurnFailureText.ProviderForbiddenInProject). ФАКТИЧЕСКИЙ
            // ключ пары (currentKey), не сохранённый Info.Provider: подмена стартовой точки
            // могла увести ключ, а проверка задаётся паре на ход. В health НЕ пишем (хвост
            // ревью B1): снятие кулдауна не должно «оживлять» запрещённый провайдер.
            if (ProviderForbidden(currentKey))
            {
                // «Стоп», пришедший пока читался запрет (проверка наверху try была раньше):
                // перенос и маркер ниже — побочные эффекты, отменённый ход их не оставляет
                // (хвост ревью B2, п.2).
                if (_userInterrupted) { turnOutcome = "interrupted"; MarkUnprovenCancelled(turn); await SettleAsync(turn); return; }
                var forbIdx = -1;
                string? forbKey = null;
                // Остывший РАЗРЕШЁННЫЙ кандидат — в очередь fail-open (кулдаун — наблюдение)
                var cooledForbIdx = -1;
                string? cooledForbKey = null;
                for (var i = chainIndex; i < chain.Count; i++)
                {
                    // Ключ найденного шага запоминаем сразу (образец (а)/(б)/(в)): ProviderKeyFor
                    // у нативной модели разруливает ничью подписок через Pick, повторный вызов
                    // мог бы отдать ДРУГУЮ подписку.
                    var k = ProviderKeyFor(chain[i]);
                    // Запрещённый шаг — ЖЁСТКИЙ пропуск, до очереди остывших: fail-open кулдауна
                    // не имеет права увести ход на запрещённого провайдера
                    if (ProviderForbidden(k)) continue;
                    if (!StepConfigured(k)) continue;
                    if (await StepLocalDownAsync(k)) continue;
                    if (StepUnavailable(k))
                    {
                        if (cooledForbIdx < 0) { cooledForbIdx = i; cooledForbKey = k; }
                        continue;
                    }
                    forbIdx = i; forbKey = k; break;
                }
                if (forbIdx < 0 && cooledForbIdx >= 0) { forbIdx = cooledForbIdx; forbKey = cooledForbKey; }

                // «Стоп», пришедший пока шли await-пробы цикла выше: перенос и маркер ниже —
                // побочные эффекты, отменённый ход их не оставляет (хвост ревью B2, п.2).
                if (InterruptedInAwaitWindow()) { await SettleAsync(turn); return; }

                // Перенос транскрипта ДО подмены (инвариант ADR-007 §4.1). Провал fail-CLOSED
                // (как у пробы): исходная пара заведомо не может — запускать её значило бы
                // нарушить запрет, а стартовать без --resume нельзя.
                var forbRoot = forbIdx >= 0 ? ResolveRootFor(forbKey!) : null;
                if (forbIdx < 0 || !TryMigrateTranscript(forbRoot, currentKey, forbKey))
                {
                    LogWarn($"Проектный допуск ({Info.Id}): пара «{currentModel}» × «{currentKey}» запрещена в локальном проекте"
                        + (forbIdx < 0
                            ? ", разрешённого шага цепочки нет — ход не стартует"
                            : $", транскрипт не перенесён в профиль шага «{forbKey}» — ход не стартует"));
                    turnOutcome = "provider_forbidden";
                    await FailProviderForbiddenAsync(turn);
                    return;
                }

                chainIndex = forbIdx;
                currentModel = chain[forbIdx];
                currentKey = forbKey!;
                Info.Model = currentModel;
                Info.Provider = currentKey;
                _profileRoot = forbRoot;
                appliedModel = currentModel;
                appliedProvider = currentKey;
                anyProviderSwitch = true;   // старт на шаге цепочки = смена поставщика
                // substitutions не тратим — это выбор стартовой точки, а не подмена по ошибке
                // (та же логика, что у стартовых подмен по кулдауну/пробе).
                var flabel = string.IsNullOrWhiteSpace(currentModel) ? KeyLabel(currentKey) : currentModel;
                await _downstream(new ProviderSwitchedMessage(currentKey, currentModel,
                    $"Старт на «{flabel}»: провайдер запрещён в локальном проекте",
                    Auto: true, Reason: "forbidden_in_project"));
                LogInfo($"Проектный допуск: «{origModel}» × «{origProvider}» запрещён в локальном проекте → старт на «{currentKey}» / «{currentModel}»");
            }

            // (а1) Pre-flight проба локального эндпоинта: если стартовый провайдер локальный
            // (IsLocal) и эндпоинт не отвечает или модель unloaded — НЕ тратим попытку на
            // мёртвый llama.cpp/vLLM. Но мёртв эндпоинт, а не разговор: живой шаг цепочки —
            // стартуем на нём (как при стартовой подмене по кулдауну ниже). Живых шагов нет —
            // честный финал с TurnFailureText.LocalModelDown: только тогда смена модели не
            // поможет, эндпоинт у локальных шагов один и тот же. Кулдаун не ставим (проба
            // сама сказала состояние — нечего помечать). Down на облачном провайдере здесь
            // невозможен: LocalEndpointProbe.CheckAsync возвращает NotApplicable для не-локальных,
            // и мы проходим мимо.
            if (_localProbe is not null && _providers is not null)
            {
                var probeProvider = _providers.GetByKey(currentKey);
                if (probeProvider is { IsLocal: true })
                {
                    var probeOutcome = await _localProbe.CheckAsync(probeProvider, _cts.Token);
                    if (probeOutcome == LocalProbeOutcome.Down)
                    {
                        // Первый живой шаг цепочки — по тем же правилам, что у стартовой подмены
                        // по кулдауну: настроен (StepConfigured), не мёртвая локаль
                        // (StepLocalDownAsync), не недоступен (StepUnavailable). Ключ шага
                        // запоминаем сразу: ProviderKeyFor у нативной модели разруливает ничью
                        // подписок через Pick (случайно), и второй вызов мог бы отдать ДРУГУЮ.
                        var startIdx = -1;
                        string? startKey = null;
                        for (var i = chainIndex + 1; i < chain.Count; i++)
                        {
                            var k = ProviderKeyFor(chain[i]);
                            // Запрещённый в локальном проекте провайдер (B2) — жёсткий пропуск:
                            // запрет не наблюдение, fail-open кулдауна на него не распространяется
                            if (ProviderForbidden(k)) continue;
                            if (!StepConfigured(k)) continue;
                            if (await StepLocalDownAsync(k)) continue;
                            if (!StepUnavailable(k)) { startIdx = i; startKey = k; break; }
                        }
                        // «Стоп», пришедший пока шла await-проба выше (CheckAsync) и await-пробы
                        // цикла поиска шага: перенос и маркер ниже — побочные эффекты, отменённый
                        // ход их не оставляет (хвост ревью B2, п.2).
                        if (InterruptedInAwaitWindow()) { await SettleAsync(turn); return; }
                        // Перенос транскрипта ДО подмены (инвариант ADR-007 §4.1). Провал здесь
                        // fail-CLOSED, в отличие от стартовой подмены по кулдауну: исходная пара
                        // заведомо не может, а старт на шаге без транскрипта потерял бы --resume;
                        // остаться не на чем — честный LocalModelDown ниже.
                        var startRoot = startIdx >= 0 ? ResolveRootFor(startKey!) : null;
                        if (startIdx < 0 || !TryMigrateTranscript(startRoot, currentKey, startKey))
                        {
                            LogWarn($"Pre-flight проба локального эндпоинта {probeProvider.AnthropicBaseUrl} показала Down — "
                                + $"ход на «{currentModel}» / «{currentKey}» не стартует"
                                + (startIdx < 0
                                    ? ", живых шагов цепочки нет."
                                    : $", транскрипт не перенесён в профиль шага «{startKey}»."));
                            turnOutcome = "local_down";
                            await FailLocalDownAsync(turn, new AttemptEnd(
                                Kind: AttemptEndKind.FatalError,
                                Result: null,
                                ErrorText: $"Локальный эндпоинт {probeProvider.AnthropicBaseUrl} не отвечает или модель не загружена",
                                RateLimitResetsAt: null));
                            return;
                        }

                        chainIndex = startIdx;
                        currentModel = chain[startIdx];
                        currentKey = startKey!;
                        Info.Model = currentModel;
                        Info.Provider = currentKey;
                        _profileRoot = startRoot;
                        appliedModel = currentModel;
                        appliedProvider = currentKey;
                        anyProviderSwitch = true;   // старт на шаге цепочки = смена поставщика
                        // substitutions не тратим — это выбор стартовой точки, а не подмена по ошибке
                        // (та же логика, что у стартовой подмены по кулдауну).
                        var slabel = string.IsNullOrWhiteSpace(currentModel) ? KeyLabel(currentKey) : currentModel;
                        await _downstream(new ProviderSwitchedMessage(currentKey, currentModel,
                            $"Старт на «{slabel}»: локальная модель не запущена",
                            Auto: true, Reason: "unreachable"));
                        LogInfo($"Стартовая локаль мертва ({probeProvider.AnthropicBaseUrl}): «{origModel}» × «{origProvider}» → старт на «{currentKey}» / «{currentModel}»");
                    }
                }
            }

            // (б) Стартовая подмена при кулдауне (волна 2): если стартовый провайдер помечен
            // недоступным (возвращал Unreachable/ProviderError в прошлых ходах либо исчерпал
            // квоту — UsageLimit), не тратим попытку на мёртвый/исчерпанный эндпоинт — стартуем
            // сразу с первого живого шага цепочки. Маркер provider_switched с Reason из реестра
            // (фронт покажет «Исчерпан лимит»/«Эндпоинт недоступен» вместо универсальной фразы).
            // fail-open: если ВСЕ шаги цепочки в кулдауне, остаёмся на исходной паре (ход должен
            // идти). substitutions не тратим — это выбор стартовой точки, а не подмена по ошибке.
            //
            // Асимметрия с WouldFit (Minor 4 ревью): стартовый шаг намеренно НЕ сверяется с
            // фильтром ёмкости. Кулдаун — про доступность эндпоинта, а не про размер окна, а
            // стартовая модель — НАМЕРЕНИЕ пользователя (шаг цепочки пресета, выбранный им же).
            // Отсечь её здесь значило бы молча подменить выбор пользователя до любой ошибки.
            // Если стартовый шаг мал и контекст велик — первый ход упадёт с ContextOverflow, и
            // тогда оркестратор пойдёт по цепочке уже с фильтром WouldFit (см. ResolveNextTarget).
            if (_health is not null && chain.Count > 1 && ProviderInCooldown(currentKey))
            {
                var stepIdx = -1;
                // Ключ найденного шага запоминаем сразу: ProviderKeyFor у нативной модели
                // разруливает ничью подписок через Pick (случайно), и второй вызов для той же
                // модели мог бы отдать ДРУГУЮ подписку — проверили одну, поехали на другую.
                string? stepKeyFound = null;
                for (var i = 1; i < chain.Count; i++)
                {
                    var sm = chain[i];
                    // Здоровье кандидата — по природе его ключа (StepUnavailable): у стороннего
                    // из реестра кулдауна, у нативного — из пула подписок. Внешнее условие про
                    // ТЕКУЩИЙ провайдер остаётся прежним: стартовая подмена задумана для стороннего.
                    var k = ProviderKeyFor(sm);
                    // Запрещённый в локальном проекте провайдер (B2) — жёсткий пропуск
                    if (ProviderForbidden(k)) continue;
                    if (!StepConfigured(k)) continue;
                    // Мёртвая локаль (проба Down) — не стартовая точка: сосед-облако в кулдауне
                    // может подняться, выключенный llama.cpp/vLLM — нет (дефект b11741fb).
                    if (await StepLocalDownAsync(k)) continue;
                    if (!StepUnavailable(k)) { stepIdx = i; stepKeyFound = k; break; }
                }
                // «Стоп», пришедший пока шли await-пробы цикла поиска шага: ниже побочные
                // эффекты (перенос, запись Info, маркер) — отменённый ход их не оставляет.
                if (InterruptedInAwaitWindow()) { await SettleAsync(turn); return; }
                if (stepIdx > 0)
                {
                    var stepModel = chain[stepIdx];
                    var stepKey = stepKeyFound!;
                    var stepRoot = ResolveRootFor(stepKey);
                    // Перенос транскрипта ДО подмены (Major, инвариант ADR-007 §4.1: Provider и свежий
                    // транскрипт — одно место). Профиль исходного провайдера (_profileRoot) → профиль
                    // шага цепочки. Без этого --resume в профиле шага не найдёт разговор — ход падает
                    // (класс None, fail-closed), фолбэк не спасает: дальнейшие миграции идут из уже
                    // пустого _profileRoot, кандидаты отсеиваются → «Ни одна из доступных моделей не
                    // ответила». Чат стоит колом до истечения TTL кулдауна, хотя оба провайдера живы.
                    // Провал переноса — fail-open: НЕ применяем подмену, остаёмся на исходной паре
                    // (ход должен идти; эндпоинт мог уже подняться, а кулдаун — лишь наблюдение).
                    // TryMigrateTranscript=true при отсутствии ClaudeSessionId — переносить нечего,
                    // подмена разрешена (как и везде в адаптере).
                    if (!TryMigrateTranscript(stepRoot, currentKey, stepKey))
                    {
                        LogWarn($"Стартовая подмена (кулдаун) {Info.Id}: транскрипт не перенесён в профиль «{stepKey}» — остаёмся на исходной паре «{origProvider}» (ход продолжится, кулдаун — наблюдение, а не запрет)");
                    }
                    else
                    {
                        chainIndex = stepIdx;
                        currentModel = stepModel;
                        currentKey = stepKey;
                        Info.Model = currentModel;
                        Info.Provider = currentKey;
                        _profileRoot = stepRoot;
                        appliedModel = currentModel;
                        appliedProvider = currentKey;
                        anyProviderSwitch = true;   // старт на шаге цепочки = смена поставщика
                        var slabel = string.IsNullOrWhiteSpace(currentModel) ? KeyLabel(currentKey) : currentModel;
                        // Причину берём из реестра: исчерпанная квота и мёртвый эндпоинт для
                        // пользователя — разные ситуации (одна лечится пополнением баланса, другая
                        // — сетью). Раньше здесь стоял хардкод «unreachable»/«недоступен» со времён,
                        // когда кулдаун был только про обрыв связи, и при исчерпании квоты подсказка
                        // врала («Сервис не отвечает»). Label — нейтрален: точную формулировку фронт
                        // берёт из Reason (providerSwitchReasonLabel предпочитает его перед Label).
                        var switchReason = _providers?.ProviderUnavailableReason(origProvider, _health)
                            ?? _health?.UnavailableReason(origProvider) ?? "unreachable";
                        await _downstream(new ProviderSwitchedMessage(currentKey, currentModel,
                            $"Старт на «{slabel}»: исходный провайдер временно исключён",
                            Auto: true, Reason: switchReason));
                        LogInfo($"Стартовая подмена (кулдаун, {switchReason}): «{origModel}» × «{origProvider}» исключён → старт на «{currentKey}» / «{currentModel}»");
                    }
                }
            }

            // (в) Стартовая пара просит окно 1M, а живой подписки с доступом к нему сейчас нет.
            // Это отказ ТЕКУЩЕЙ ПАРЫ, а не хода: цепочка существует ровно для такого случая —
            // в ней стоят модели сторонних провайдеров с большим окном, и они бы прошли. Раньше
            // здесь ход обрывался до первой попытки (блокер ревью): цепочке не давалось ни шанса,
            // а текст отказа утверждал непомещение разговора в 200K, ничего не зная о его размере.
            // Логика та же, что у стартовой подмены по кулдауну выше: ищем первый шаг цепочки,
            // который пул может обслужить (живой в приоритете, остывший — fail-open, кулдаун лишь
            // наблюдение), и стартуем с него. Ни одного такого шага нет — только тогда честный
            // отказ Window1MUnavailable, без подмены и без кулдауна (состояние снято до попытки).
            // Проверки «currentModel не null» здесь нет и быть не должно: переменная не nullable
            // (шаг цепочки либо `_effectiveModel() ?? ""`), а лишний тест переводил её flow-state
            // в «может быть null» и рождал CS8620/CS8604 ниже — на attempted.Add и AttemptTrace.
            if (!_pool.CanServeWindow1M(currentModel))
            {
                var winIdx = -1;
                string? winKey = null;
                var cooledWinIdx = -1;
                string? cooledWinKey = null;
                for (var i = chainIndex + 1; i < chain.Count; i++)
                {
                    var sm = chain[i];
                    // Шаг с тем же тупиком (другой тир-алиас с окном 1M) пропускаем: пул не может
                    // обслужить и его, попытка сгорела бы впустую.
                    if (!_pool.CanServeWindow1M(sm)) continue;
                    // Ключ найденного шага запоминаем сразу: ProviderKeyFor у нативной модели
                    // разруливает ничью подписок через Pick (случайно), и второй вызов мог бы
                    // отдать ДРУГУЮ подписку — проверили одну, поехали на другую.
                    var k = ProviderKeyFor(sm);
                    // Запрещённый в локальном проекте провайдер (B2) — жёсткий пропуск ДО очереди
                    // остывших: fail-open не имеет права выбрать запрещённую пару
                    if (ProviderForbidden(k)) continue;
                    if (!StepConfigured(k)) continue;
                    // Мёртвая локаль (проба Down) — жёсткий пропуск: в очередь остывших не кладём,
                    // fail-open увёл бы ход на заведомо мёртвый шаг (дефект b11741fb).
                    if (await StepLocalDownAsync(k)) continue;
                    if (StepUnavailable(k))
                    {
                        if (cooledWinIdx < 0) { cooledWinIdx = i; cooledWinKey = k; }
                        continue;
                    }
                    winIdx = i; winKey = k; break;
                }
                if (winIdx < 0 && cooledWinIdx >= 0) { winIdx = cooledWinIdx; winKey = cooledWinKey; }

                // «Стоп», пришедший пока шли await-пробы цикла поиска шага: перенос и маркер
                // ниже — побочные эффекты, отменённый ход их не оставляет.
                if (InterruptedInAwaitWindow()) { await SettleAsync(turn); return; }

                // Перенос транскрипта ДО подмены (инвариант ADR-007 §4.1). Провал переноса здесь
                // fail-CLOSED, в отличие от стартовой подмены по кулдауну: там «остаться на
                // исходной паре» — рабочий вариант (эндпоинт мог подняться), а тут исходная пара
                // заведомо не может, и запускать её значило бы сжечь попытку ради того же отказа.
                var winRoot = winIdx >= 0 ? ResolveRootFor(winKey!) : null;
                if (winIdx < 0 || !TryMigrateTranscript(winRoot, currentKey, winKey))
                {
                    LogWarn($"Окно 1M недоступно (session {Info.Id}): нет живой подписки с доступом к «{currentModel}»"
                        + (winIdx < 0
                            ? " и ни один шаг цепочки не может его обслужить"
                            : $", а транскрипт не перенесён в профиль шага «{winKey}»")
                        + " — ход не стартует.");
                    turnOutcome = "window_1m_unavailable";
                    await FailWindow1MUnavailableAsync(turn);
                    return;
                }

                var winModel = chain[winIdx];
                chainIndex = winIdx;
                currentModel = winModel;
                currentKey = winKey!;
                Info.Model = currentModel;
                Info.Provider = currentKey;
                _profileRoot = winRoot;
                appliedModel = currentModel;
                appliedProvider = currentKey;
                anyProviderSwitch = true;   // старт на шаге цепочки = смена поставщика
                // substitutions не тратим — это выбор стартовой точки, а не подмена по ошибке
                // (та же логика, что у стартовой подмены по кулдауну).
                var winLabel = string.IsNullOrWhiteSpace(currentModel) ? KeyLabel(currentKey) : currentModel;
                await _downstream(new ProviderSwitchedMessage(currentKey, currentModel,
                    $"Старт на «{winLabel}»: окно 1M сейчас недоступно",
                    Auto: true, Reason: TurnErrorClassifier.WireName(FallbackErrorClass.ModelNoAccess)));
                LogInfo($"Стартовая подмена (окно 1M недоступно): «{origModel}» × «{origProvider}» → старт на «{currentKey}» / «{currentModel}»");
            }

            while (!_cts.IsCancellationRequested)
            {
                if (_userInterrupted) { turnOutcome = "interrupted"; MarkUnprovenCancelled(turn); await SettleAsync(turn); return; }

                // Маршрут попытки перерешаем здесь, а не при смене пары: ключ мог остаться
                // тем же, а маршрут смениться (отказ OAuth → пометка → API-маршрут, SUB-2KEY).
                currentRoute = _pool.ResolveRoute(currentKey) ?? currentRoute;
                attempted.Add((currentModel, currentKey, currentRoute));

                // Допуск к локальному движку — после пробы живости (мёртвый движок уже дал
                // LocalModelDown без очереди) и по ФАКТИЧЕСКОЙ паре попытки: стартовая подмена
                // могла уйти с локали, шаг цепочки — на неё. Слот прошлой попытки отпускаем до
                // новой постановки в очередь, чтобы ход не занимал место дважды.
                attemptSlot?.Dispose();
                attemptSlot = null;
                // Локальные модели на паузе (slice локальных ходов заморожен): systemd не создаст
                // scope и CLI умрёт на старте молча — без проверки это читалось как «эндпоинт
                // недоступен» и гнало цепочку по всем провайдерам (инцидент 21.11). Отказ — до
                // очереди допуска: ждать в ней нечего, слот занимать незачем.
                if (_launcher is { LocalModelsPaused: true } && _providers?.GetByKey(currentKey) is { IsLocal: true })
                {
                    LogWarn($"Локальные модели на паузе (slice заморожен) — ход на «{currentModel}» / «{currentKey}» "
                        + "не запущен, цепочку не идём.");
                    turnOutcome = "local_paused";
                    await FailLocalPausedAsync(turn);
                    return;
                }
                if (_localGate is not null && _providers?.GetByKey(currentKey) is { IsLocal: true } gated)
                {
                    LocalTurnAdmission admission;
                    // Ожидание видно человеку без флага статистики: позиция в очереди и «заняты N из M».
                    var waitLine = new LocalWaitLine();
                    try
                    {
                        using var admitCts = CancellationTokenSource.CreateLinkedTokenSource(
                            _cts.Token, turn.Interrupted.Token);
                        admission = await _localGate.AcquireAsync(currentKey, gated.MaxConcurrentTurns,
                            gated.MaxQueuedTurns, gated.TurnQueueTimeout, admitCts.Token,
                            (pos, act, lim) => ShowLocalWait(waitLine, pos, act, lim));
                    }
                    catch (OperationCanceledException)
                    {
                        await ClearLocalWaitAsync(waitLine);
                        // «Стоп» в очереди: CLI не стартовал, место в очереди уже освобождено
                        // гейтом. Как и при остановке посреди попытки — шлём терминал сами,
                        // иначе ход навсегда останется в Working.
                        if (_userInterrupted)
                        {
                            turnOutcome = "interrupted";
                            MarkUnprovenCancelled(turn);
                            lock (turn.Sync)
                            {
                                if (!turn.Settled)
                                {
                                    turn.Hold(new ExitedMessage(_inner.SubmittedTurnSeq));
                                    turn.AttemptResolved = true;
                                }
                            }
                            await SettleAsync(turn);
                        }
                        return; // иначе _cts отменён — сессию закрыли
                    }

                    await ClearLocalWaitAsync(waitLine);
                    if (admission.Slot is null)
                    {
                        // «Занято» — отдельный класс отказа (ADR-007): провайдер НЕ помечается в
                        // _health и цепочка не идёт, иначе следующий ход уехал бы на платного
                        // соседа по стартовой подмене при кулдауне.
                        LogWarn($"Локальный движок «{currentKey}» занят ({admission.Refusal}, идут {admission.Running}) — "
                            + "ход не запущен, цепочку не идём.");
                        turnOutcome = "local_busy";
                        await FailLocalBusyAsync(turn, admission.Running, admission.Refusal);
                        return;
                    }
                    attemptSlot = admission.Slot;
                }

                TaskCompletionSource<AttemptEnd> attemptTcs;
                lock (turn.Sync)
                {
                    // Снимок номера ходов ДО подачи: ход попытки получит номер больше него,
                    // а всё, что подавалось раньше (в т.ч. ход, чей прогон ещё доживает), —
                    // меньше или равно. По этой границе отсеиваем чужие exited (см. IsOwnExited)
                    turn.BeginAttempt(_inner.SubmittedTurnSeq);
                    attemptTcs = turn.AttemptTcs;
                }

                // Недоказанные добавки предыдущего эпизода (W3-JOURNAL): перед новой попыткой
                // их доставка проверяется в ТОЧНОМ профиле текущей пары (после TryMigrateTranscript
                // он уже перенесён). uuid есть — добавка дошла, Durable без повтора текста; нет —
                // текст этой попытки дописывается суффиксом от ПЕРВОЙ недоказанной добавки в
                // исходном порядке, а выбранные записи становятся Carried(номер попытки).
                // Файловая проверка — вне лока, переходы — под turn.Sync. Суффикс XOR restore:
                // на пути ротации RestoreSteer не зовётся никогда.
                var attemptText = text;
                if (turn.HasUnprovenSteers())
                {
                    var suffix = BuildCarriedSuffix(turn, text);
                    if (suffix is not null)
                    {
                        attemptText = text + "\n\n" + suffix;
                        LogInfo($"Журнал: недоказанные добавки перенесены в текст попытки (sid={Info.Id}, суффикс {suffix.Length} симв.)");
                        // W4-DOCS: replayed — фактическое включение id в суффикс попытки:
                        // по событию на каждый id, перенесённый ЭТОЙ попыткой (Carrier — её
                        // AttemptSeq). Повторный replay того же id — повторное событие;
                        // уникальные id — в паспорте (EverCarried), здесь — события (п. 9).
                        int carried;
                        lock (turn.Sync)
                            carried = turn.Steers.Count(s => s.State == SteerState.Carried && s.Carrier == turn.AttemptSeq);
                        for (var i = 0; i < carried; i++)
                            ServerMetrics.RecordMidTurnSteer(ServerMetrics.MidTurnSteerOutcome.Replayed);
                    }
                }

                await _inner.SendMessageAsync(attemptText, attachedPaths, agentDepth, suppressTasksExecute, turnModelOverride);

                // Ждём терминал попытки через ЛИНКОВАННЫЙ токен: иначе «Стоп» будит только паузу
                // egress-ретрая (turn.Interrupted.Cancel), а ожидание attemptTcs живёт до DisposeAsync —
                // на стенде «Стоп» приходил, CLI убивался, но терминал (ExitedMessage) от inner в
                // адаптер не доходил в окне (race с автофолбэком / задержка финализации), и ход
                // навечно оставался в Working (инцидент 2026-09-05). Linked токен разрывает оба
                // источника: отмену сессии (_cts) и прерывание пользователя (turn.Interrupted).
                AttemptEnd end;
                using (var waitCts = CancellationTokenSource.CreateLinkedTokenSource(
                           _cts.Token, turn.Interrupted.Token))
                {
                    try
                    {
                        end = await attemptTcs.Task.WaitAsync(waitCts.Token);
                    }
                    catch (OperationCanceledException)
                    {
                        // Прерывание пользователем («Стоп» / interrupt ради очереди) — честный
                        // финал: ждать терминала от inner больше незачем, и попытка НЕ считается
                        // ошибкой доставки. Сессию закрыли — просто выходим.
                        if (_userInterrupted)
                        {
                            turnOutcome = "interrupted";
                            MarkUnprovenCancelled(turn);
                            // inner не успел прислать ExitedMessage (race на стенде 2026-09-05:
                            // CLI убит, финализация застряла на pipe, drain не дошёл) — downstream
                            // (SessionManager, редуктор ленты) без ExitedMessage считает ход
                            // живым и блокирует следующее сообщение через queued, position=1.
                            // Шлём ExitedMessage сами: SessionManager по нему снимет Working и
                            // разберёт Pending, маркер «Ход остановлен пользователем» ставит UI.
                            lock (turn.Sync)
                            {
                                if (!turn.Settled)
                                {
                                    turn.Hold(new ExitedMessage(_inner.SubmittedTurnSeq));
                                    turn.AttemptResolved = true;
                                }
                            }
                            await SettleAsync(turn);
                            return;
                        }
                        return; // _cts отменён — сессию закрыли, оркестрация снята
                    }
                }
                lastEnd = end;
                // Попытка кончилась — место на локальном движке свободно, даже если ход пойдёт
                // дальше по цепочке (на нелокальную пару слот держать незачем).
                attemptSlot?.Dispose();
                attemptSlot = null;

                if (_userInterrupted) { turnOutcome = "interrupted"; MarkUnprovenCancelled(turn); await SettleAsync(turn); return; }

                // Успех (нет ошибки доставки) — задержанный result уходит наружу, ход окончен.
                // Снимаем кулдаун с провайдера ФАКТИЧЕСКОЙ попытки (currentKey): успешный ход —
                // прямой сигнал «уже жив», сильнее верхней границы TTL. Без этого пополенный
                // тариф или поднявшийся эндпоинт простаивал бы в кулдауне весь TTL (час для
                // исчерпанной квоты), уводя стартовые подмены на чужие модели (Major ревью).
                // Подписок пула здесь нет (мы их не помечаем), так что Clear для них — no-op.
                if (!IsDeliveryFailure(end))
                {
                    // У провайдера с аккаунтами ключ провайдера = ключ ОСНОВНОГО аккаунта: успех на
                    // соседнем аккаунте не должен снимать паузу исчерпанного основного — снимаем
                    // только паузу аккаунта попытки.
                    if (IsExternalProvider(currentKey) && _providers?.GetByKey(currentKey) is { Accounts.Count: > 0 })
                        _health?.Clear(_providers.AttemptAccountKey(currentKey, Info.Id));
                    else
                        _health?.Clear(currentKey);
                    // Успешный ход этой модели на этой подписке снимает пометку «пара недоступна»
                    // немедленно (как Reset снимает исчерпание): TTL — верхняя граница «скорее
                    // всего ещё недоступна», а прямой успех — факт «уже доступна».
                    _pool.ClearModelUnavailable(currentKey, currentModel);
                    // Журнал с записями: финализация стир-осведомлённая (ветки плана (а)/(б)/(в)):
                    // все Durable → наружу агрегированный primary+tail; недоказанные → ротация с
                    // суффиксом (primary не выпускается) либо, ротации нет, restore каждого
                    // ровно один раз. Без записей — обычный немедленный Settle: стир-финализатор
                    // вызывается только при непустом журнале, обычный ход не задерживается.
                    if (turn.HasSteers())
                    {
                        var (fin, ci, steerNext) = await FinalizeWithSteersAsync(turn, attempted,
                            substitutions, end, currentModel, currentKey, currentRoute, chain, chainIndex);
                        if (fin == SteerFinalization.Rotated)
                        {
                            // Та же смена пары, что и при обычной ротации: фактическая пара,
                            // накопленный флаг поставщика, потолок — только на смену типа.
                            chainIndex = ci;
                            currentModel = steerNext!.Model ?? currentModel;
                            currentKey = steerNext.Key;
                            anyProviderSwitch |= steerNext.IsProviderSwitch;
                            if (steerNext.IsProviderSwitch) substitutions++;
                            continue;
                        }
                        // «Стоп» пришёл в await-окно стир-финализации: resolve стир-ротации
                        // (круг 3, Blocker 1) или restore недоказанных (круг 4, Blocker).
                        // Нейтральный финал — тот же учёт, что у остальных путей interrupted
                        // (отмена недоказанных стиров, SettleAsync выпускает задержанный терминал).
                        // Ни Completed (ложный success), ни рестор стиров в очередь.
                        if (fin == SteerFinalization.Interrupted)
                        {
                            turnOutcome = "interrupted";
                            MarkUnprovenCancelled(turn);
                            await SettleAsync(turn);
                            return;
                        }
                        turnOutcome = fin == SteerFinalization.Completed ? "success" : "failed";
                        return;
                    }
                    turnOutcome = "success";
                    await SettleAsync(turn);
                    return;
                }

                var outcome = new TurnAttemptOutcome
                {
                    // Обрыв долгого ожидания повтора — это ответ провайдера с HTTP-кодом, а не
                    // смерть процесса: классифицируем по статусу (429 → RateLimit, 5xx →
                    // ProviderError), иначе «нет result» дал бы Unreachable.
                    HasResult = end.Kind is AttemptEndKind.Result or AttemptEndKind.RetryWaitTooLong,
                    Subtype = end.Kind == AttemptEndKind.RetryWaitTooLong ? "error" : end.Result?.Subtype,
                    ApiErrorStatus = end.Result?.ApiErrorStatus ?? end.RetryAbortStatus,
                    ErrorText = end.ErrorText,
                    // Извлечён из префикса "[Win32:NNN]" в Details ErrorMessage (см.
                    // ClaudeSession → RunTurnAsync → catch). Прокидывается явно, чтобы
                    // классификатор не парсил текст повторно и не пропустил случай с
                    // обрезанным/пустым ErrorText.
                    Win32ErrorCode = end.Win32ErrorCode,
                    RateLimitRejected = end.Kind == AttemptEndKind.RateLimited,
                    // Намеренное прерывание (Interrupt ради очереди / «Стоп») — НЕ ошибка доставки.
                    // Это второй эшелон: первым стоит if (_userInterrupted) выше (SettleAsync без
                    // классификации), но гонка «interrupt пришёл, когда цикл УЖЕ ушёл в
                    // классификацию по ProcessGone» (поздний Kill относительно обрыва, либо
                    // proc убит до result) оставляет end.Kind=ProcessGone при активном turn —
                    // тогда Classify без этого флага отдал бы Unreachable и менял провайдера
                    // (симптом 1: 33 ложных подмены). Classify по InterruptedByUser=true → None.
                    InterruptedByUser = _userInterrupted,
                };
                var cls = TurnErrorClassifier.Classify(outcome);
                lastClass = cls;
                // CLI всё ещё сидит в паузе повтора: гасим процесс до любой ветки ниже (подмена,
                // исчерпанная цепочка, лимит подмен) — иначе после финала хода он прислал бы
                // запоздалый result. Вывод убитого процесса — уборка, его глотаем.
                if (end.Kind == AttemptEndKind.RetryWaitTooLong) await StopRetryWaitAttemptAsync(turn);
                // Прерывание пользователем — нейтральный финал: без ошибки, без ротации (даже если
                // обрыв успел классифицироваться как None по InterruptedByUser).
                if (outcome.InterruptedByUser) { turnOutcome = "interrupted"; MarkUnprovenCancelled(turn); await SettleAsync(turn); return; }
                // None — неопознанная/содержательная ошибка: фолбэк НЕ запускаем (ADR fail-closed —
                // не жечь лимиты других аккаунтов о неопознанную проблему). Но «не запускаем» ≠
                // «всё в порядке»: ход обязан завершиться error, а не штатным finished (исходная
                // половина P29). CLI при API-ошибке отдаёт subtype=success + is_error — без замены
                // result на error статус становился Active, и провал маскировался. AuthFailure сюда
                // не попадает — это отдельный класс, он эскалирует по пулу и цепочке ниже.
                if (cls == FallbackErrorClass.None) { turnOutcome = "failed"; await FailClosedAsync(turn, end); return; }

                // Перерасход командной строки (Win32:206 / PromptOverflowException). Локальный
                // детерминированный отказ — Process.Start не сработал, cmdline превысила 32 767
                // символов Windows. Сменить пару «модель × подписка» бесполезно: длина промпта
                // от неё не зависит, и попытка N+1 на другой паре упадёт так же. По образцу
                // EgressDown/LocalModelDown: формулировка уводит от ложного «сменить модель».
                // Стоит ПЕРЕД egress/down-проверкой и ротацией пула — наш случай вообще не
                // про провайдера и не про сеть, и попытки ретрая или подмены только вредят
                // (история инцидента 2026-09-07, чат 74f1c3d6: 5 попыток за 9 секунд на
                // сломанном промпте). attempts остаётся 1, substitutions не растёт.
                if (cls == FallbackErrorClass.PromptOverflow)
                {
                    turnOutcome = "failed";
                    await FailLocalCauseAsync(turn, end, TurnFailureText.PromptOverflow);
                    return;
                }

                // Процесс CLI убит сигналом ОС (oom-kill, exit 137): причина локальная, на нашей
                // машине, и соседняя пара пойдёт тем же процессом на той же памяти. Подмена здесь
                // только уводит чат на чужую модель (инцидент 2026-10-10: три oom-kill подряд →
                // MiniMax → opus → deepseek при живых провайдерах). Честная ошибка, пара не меняется,
                // кулдаун провайдеру не ставим (вендор ни при чём).
                if (cls == FallbackErrorClass.ProcessKilled)
                {
                    LogWarn($"Процесс CLI убит сигналом ОС ({Info.Id}, «{currentModel}» × «{currentKey}»): фолбэк не запускаем, пара не меняется");
                    turnOutcome = "failed";
                    await FailLocalCauseAsync(turn, end, TurnFailureText.ProcessKilled);
                    return;
                }

                // Среда исполнения заморожена: slice изоляции агентов держит окно бенча/замера
                // (инцидент 21.11), и запуск изолированного процесса невозможен до оттаивания.
                // Это не отказ провайдера и не сеть — соседняя пара пойдёт тем же systemd-срезом
                // и упрётся в тот же отказ, поэтому фолбэк только жёг бы цепочку живых подписок.
                // Без подмены, без кулдауна (ProviderHealthRegistry не трогаем — стоит ДО его
                // блока), честная ошибка хода; Warning без стектрейса — причина названа и разобрана.
                if (cls == FallbackErrorClass.SliceFrozen)
                {
                    LogWarn($"Среда исполнения заморожена ({Info.Id}, «{currentModel}» × «{currentKey}»): фолбэк не запускаем, пара не меняется, кулдаун не ставим");
                    turnOutcome = "slice_frozen";
                    await FailLocalCauseAsync(turn, end, TurnFailureText.SliceFrozen);
                    return;
                }

                // Файл аргумента CLI не найден на старте (exit=1 до первого события): per-run файл
                // --agents / --mcp-config пропал между записью и запуском. Смена пары «модель ×
                // подписка» не лечит (тот же процесс на той же машине упрётся в тот же пропавший
                // файл), но повтор той же пары лечит: CLI перезапускается и пересобирает файлы.
                // Один повтор (как egressRetries), затем честная ошибка хода. ДО ветки egress/
                // ротации: наш случай вообще не про сеть и не про провайдера (инцидент 2026-10-16:
                // Opus → MiniMax-M3 без спроса). attempts не растёт, подмены не тратим.
                if (cls == FallbackErrorClass.LocalFileMissing)
                {
                    if (localFileRetries < MaxLocalFileRetries)
                    {
                        localFileRetries++;
                        LogWarn($"Файл аргумента CLI не найден ({Info.Id}, «{currentModel}» × «{currentKey}»): "
                            + $"повтор {localFileRetries}/{MaxLocalFileRetries} той же пары — CLI пересоберёт файлы, "
                            + "шаги цепочки и подмены не тратим, кулдаун провайдеру не ставим");
                        using (var wait = CancellationTokenSource.CreateLinkedTokenSource(
                                   _cts.Token, turn.Interrupted.Token))
                        {
                            try { await Task.Delay(_egressRetryDelay, wait.Token); }
                            catch (OperationCanceledException) { /* решает проверка наверху цикла */ }
                        }
                        continue;
                    }
                    LogWarn($"Файл аргумента CLI не найден ({Info.Id}, «{currentModel}» × «{currentKey}»): "
                        + $"повтор {localFileRetries} не помог, честная ошибка хода");
                    turnOutcome = "local_file_missing";
                    await FailLocalCauseAsync(turn, end, TurnFailureText.LocalFileMissing);
                    return;
                }

                // Транскрипт resume не найден («No conversation found with session ID», exit=1 до
                // первого события): смена пары «модель × подписка» не лечит — resume идёт тем же
                // отсутствующим файлом, цепочка крутилась бы впустую (инцидент 21.11: 5 попыток
                // за 12 с в чатах отключённой подписки). Честная ошибка хода, пара не меняется,
                // кулдаун провайдеру не ставим (вендор ни при чём).
                if (cls == FallbackErrorClass.ResumeTranscriptMissing)
                {
                    LogWarn($"Транскрипт resume не найден ({Info.Id}, «{currentModel}» × «{currentKey}»): "
                        + "фолбэк не запускаем, пара не меняется");
                    turnOutcome = "failed";
                    await FailLocalCauseAsync(turn, end, TurnFailureText.ResumeTranscriptMissing);
                    return;
                }

                // ОТКАЗ ВЫХОДА В СЕТЬ, а не отказ провайдера. Unreachable покрывает два корня,
                // и лечатся они противоположно: мёртвый эндпоинт вендора чинится сменой пары
                // «модель × подписка», а мёртвый ОБЩИЙ канал наружу — не чинится ничем, кроме
                // повтора: соседняя модель пойдёт через тот же прокси. Разводит их проба
                // (см. EgressProbe). Разбор суток 25.08.2026: 10 из 14 показанных человеку ошибок —
                // один ConnectionRefused сразу по трём вендорам, при этом цепочка честно жгла шаги,
                // а сторонний провайдер получал кулдаун за чужую вину.
                //
                // Спрашиваем ДО блока кулдауна — именно чтобы MarkUnavailable не сработал.
                if (cls == FallbackErrorClass.Unreachable && _egress is not null
                    && await IsEgressDownAsync())
                {
                    if (egressRetries < MaxEgressRetries)
                    {
                        egressRetries++;
                        LogWarn($"Выход в сеть недоступен ({EgressAddress()}, {Info.Id}): повтор {egressRetries}/{MaxEgressRetries} той же пары "
                            + $"«{currentModel}» × «{currentKey}» через {_egressRetryDelay.TotalSeconds:0.#} с — шаги цепочки не тратим, "
                            + "кулдаун провайдеру не ставим (канал общий, вендор ни при чём)");
                        // Паузу рвёт и закрытие сессии, и «Стоп» пользователя: пять секунд —
                        // это ровно тот момент, когда человек жмёт «Стоп» (ход стоит, ошибка
                        // задержана), и заставлять его досматривать паузу незачем.
                        using (var wait = CancellationTokenSource.CreateLinkedTokenSource(
                                   _cts.Token, turn.Interrupted.Token))
                        {
                            try { await Task.Delay(_egressRetryDelay, wait.Token); }
                            catch (OperationCanceledException) { /* решает проверка наверху цикла */ }
                        }

                        // SwallowCleanup здесь НЕ выставляем — в отличие от пути подмены. Он
                        // глотает терминалы, а прерывание в этом окне тогда хоронит ход: exited
                        // убитого процесса пропадает, выход по _userInterrupted отдаёт SettleAsync
                        // ПУСТОЙ held, наружу не уходит ни result, ни exited — и чат остаётся
                        // Working навсегда (sweep лечит только Active). Глушить нечего: терминалы
                        // копятся в held и будут выброшены BeginAttempt следующей попытки, а при
                        // прерывании — выпущены наружу и закроют ход штатно.
                        //
                        // Пара та же: attempted не растёт (HashSet), цепочка не двигается,
                        // substitutions не тратится — это повтор, а не подмена.
                        continue;
                    }

                    // Канал не поднялся за паузу — идти по цепочке бессмысленно: она ведёт наружу
                    // тем же путём. Честный финал вместо перебора мёртвых шагов.
                    LogWarn($"Выход в сеть недоступен ({EgressAddress()}, {Info.Id}): повторы исчерпаны ({egressRetries}), "
                        + "цепочку не перебираем — все её шаги идут через тот же канал");
                    turnOutcome = "egress_down";
                    await FailEgressAsync(turn, end);
                    return;
                }

                // Кулдаун недоступности (волна 2): провайдер, вернувший Unreachable/ProviderError,
                // помечаем недоступным на TTL — следующие ходы и шаги цепочки пропустят его сразу.
                // RateLimit сюда не попадает: окно запросов у аккаунта отпускает быстро, и это
                // квота, а не мёртвый эндпоинт.
                // ТОЛЬКО для сторонних провайдеров: ключи подписок пула Claude НЕ помечаем — их
                // здоровье уже ведёт ClaudeSubscriptionPool (исчерпание/ротация). Иначе один
                // транзитный 529 на «claude» уводил бы все новые ходы с цепочкой на сторонний шаг 2
                // мимо живой «claude-2» (Major 2 ревью). Стартовая подмена для нативного ключа тогда
                // не срабатывает (IsUnavailable всегда false) — пул отработает уровень 1 штатно.
                // Аккаунты стороннего провайдера (LlmProviders:{key}:Accounts): квота, auth и окно
                // запросов — свойства АККАУНТА, поэтому пауза ставится ключу аккаунта попытки
                // (основной = ключ провайдера — у провайдера с одним ключом всё как раньше).
                // Мёртвый эндпоинт общий для всех аккаунтов — пауза всем.
                var attemptAccount = IsExternalProvider(currentKey) && _providers is not null
                    ? _providers.AttemptAccountKey(currentKey, Info.Id)
                    : currentKey;
                var multiAccount = IsExternalProvider(currentKey)
                    && _providers?.GetByKey(currentKey) is { Accounts.Count: > 0 };
                if (IsExternalProvider(currentKey))
                {
                    if (cls is FallbackErrorClass.Unreachable or FallbackErrorClass.ProviderError)
                    {
                        // Кулдаун по сроку провайдера (инцидент 2026-12-12, «ПП · Фолбэки RR»):
                        // 503 с Retry-After 5 с глушил модель на фиксированные 5 минут — 43 % ходов
                        // за двое суток стартовали на другой модели, хотя движок был занят секунды.
                        // Срок пишется при ЛЮБОМ api_retry со статусом 429/5xx — в том числе на
                        // пережитую CLI короткую паузу (фолбэки-д2: без записи на ветке без обрыва
                        // финальный 503 повтора получал бы фиксированные 5 минут). Пауза = срок с
                        // клампом [15 с; 5 мин]; без срока — прежние 5 минут (фатальные 5xx без
                        // Retry-After лечатся именно минутным кулдауном).
                        var deliveryDeadline = RateLimitResetOf(end);
                        _health?.MarkUnavailable(currentKey, cls, deliveryDeadline);
                        if (multiAccount)
                            foreach (var a in _providers!.GetByKey(currentKey)!.EffectiveAccounts())
                                _health?.MarkUnavailable(a.Key, cls, deliveryDeadline);
                    }
                    // Исчерпанная квота стороннего провайдера (инцидент 2026-08-11, kimi): без отметки
                    // каждый следующий ход снова стартовал бы на нём, тратил попытку и падал до конца
                    // биллингового цикла. MarkExhausted — механизм пула Claude, стороннего он не знает,
                    // поэтому память об исчерпании ведём здесь, длинным TTL (QuotaCooldownMinutes).
                    else if (cls == FallbackErrorClass.UsageLimit)
                        _health?.MarkQuotaExhausted(attemptAccount);
                    // Негодный auth стороннего провайдера (401/протухший ключ, P29): помечаем ключ
                    // длинным кулдауном и уходим на соседний аккаунт или следующий шаг цепочки ниже.
                    // Смена модели auth не лечит, но у соседа свой ключ — это и есть лечение.
                    else if (cls == FallbackErrorClass.AuthFailure)
                        _health?.MarkAuthDead(attemptAccount);
                    // Окно запросов аккаунта: у провайдера с одним ключом не помечаем (окно отпускает
                    // быстро, решает цепочка), с несколькими — пауза по сроку провайдера, чтобы ход
                    // ушёл на соседа (инцидент 2026-12-08: фиксированные 5 минут при Retry-After 6 с
                    // пропускали живого провайдера всеми ходами инстанса).
                    else if (cls == FallbackErrorClass.RateLimit && multiAccount)
                        _health?.MarkRateLimited(attemptAccount, RateLimitResetOf(end));
                }

                // Ротация аккаунтов стороннего провайдера (уровень 1 для сторонних, как пул у Claude):
                // квота/auth/окно одного аккаунта лечатся соседним аккаунтом ТОЙ ЖЕ пары — модель,
                // эндпоинт, профиль CLI и транскрипт те же, подмена не тратится, маркера в ленте нет
                // (ротация тихая, как у подписок пула). Новый процесс CLI поднимется сам: ключ входит
                // в env, а env — в сигнатуру запуска; через шлюз аккаунт выбирается на каждый запрос.
                if (multiAccount
                    && cls is FallbackErrorClass.UsageLimit or FallbackErrorClass.AuthFailure or FallbackErrorClass.RateLimit
                    && accountRetries < _providers!.GetByKey(currentKey)!.EffectiveAccounts().Count - 1
                    && _providers.HasOtherLiveAccount(currentKey, attemptAccount))
                {
                    accountRetries++;
                    LogInfo($"Ротация аккаунта провайдера ({Info.Id}): «{currentModel}» × «{attemptAccount}» — {TurnErrorClassifier.WireName(cls)}, "
                        + $"повтор {accountRetries} той же пары на соседнем аккаунте; шаги цепочки и подмены не тратим");
                    trace.Add(new AttemptTrace(currentModel, attemptAccount, cls));
                    if (end.Kind == AttemptEndKind.RateLimited) _inner.Interrupt();
                    continue;
                }

                // ContextOverflow: модель не приняла контекст — запоминаем наблюдённый потолок
                // ёмкости (модель не вместила ~N токенов), чтобы в этом и следующих ходах не
                // отправлять на неё контекст ≥ N. Оценка N — последний известный размер контекста
                // чата (для нового хода — значение прошлого хода, контекст растёт плавно).
                // Не помечаем подписку исчерпанной (это не квота) и эндпоинт недоступным (он жив).
                if (cls == FallbackErrorClass.ContextOverflow)
                {
                    var ctxN = ContextEstimate();
                    _capacity?.RecordOverflow(currentModel, ctxN);
                    LogInfo($"Переполнение контекста: «{currentModel}» × «{currentKey}» не принял ~{ctxN} токенов (оценка: {ContextSource()})");
                }

                trace.Add(new AttemptTrace(currentModel, currentKey, cls));
                if (substitutions >= EffectiveMaxSubstitutions())
                {
                    turnOutcome = "failed";
                    await FailExhaustedAsync(turn, trace, substitutions, end);
                    return;
                }

                // Оценку контекста передаём ВСЕГДА (реальный размер) — какие источники ёмкости
                // сверять, ResolveNextTarget/WouldFit решают по достоверности: наблюдённый потолок
                // (ObservedCeiling, точный факт отказа) отсеивает кандидата при ЛЮБОМ классе ошибки;
                // заявленное окно каталога (неточное, расхождение токенизаторов 10–30%) — только при
                // ContextOverflow (Major 3 ревью). Так шаг цепочки, уже падавший на этом контексте,
                // не получит его повторно ни по rate-limit, ни по unreachable (инцидент 2026-08-10:
                // kimi-k3). Запись наблюдения выше использует тот же реальный размер.
                var ctx = ContextEstimate();
                (var next, chainIndex) = await ResolveNextTargetAsync(cls, end, attempted, currentModel, currentKey, currentRoute, chain, chainIndex, ctx);
                // Проверка ПОСЛЕ await-окна resolve (круг 2, Blocker 2): «Стоп», пришедший
                // пока поисковый цикл висел в пробе CheckAsync, обязан завершить ход
                // interrupted ДО маркера и ApplyTarget — иначе прерванный ход уходил бы в
                // failed-финал или паузу RateLimit вместо честного прерывания.
                // B3 круги 2–3 (хвосты): если resolve успел сместить транскрипт миграцией
                // (TryMigrateTranscript — Copy, оригинал остаётся в исходном профиле), ход
                // завершается с осиротевшей копией в новом профиле. Безвредно: оригинал цел,
                // roll-back копии в finally дороже и опаснее (гонка с параллельным ходом той
                // же пары), поэтому осознанно не делаем — см. инвариант Copy в finally
                // главного цикла.
                if (InterruptedInAwaitWindow()) { await SettleAsync(turn); return; }
                if (next is null)
                {
                    // Последний живой шаг цепочки на короткой паузе RateLimit (инцидент 2026-12-08,
                    // п. 2): цепочка кандидата не даёт, но провайдер просил подождать единицы–десятки
                    // секунд (Retry-After обрывка / rejected-окно) — дождаться и повторить, ход не
                    // обязан падать «Ни одна не ответила», пока пауза истекает в пределах порога.
                    // ОДИН повтор на ход: второй отказ той же пары после ожидания — честный финал,
                    // иначе живой 429 по кругу подвесил бы ход навсегда.
                    // Форма «ожидание в цикле фолбэка», а не «пропуск паузы»: пропуск сделал бы
                    // MarkRateLimited бессмысленным для последнего шага (помечаем — и тут же игнорируем),
                    // а ожидание переиспользует паттерн egress-повтора: та же пара, attempted не растёт,
                    // подмены не тратятся, паузу рвёт и «Стоп», и закрытие сессии.
                    if (cls == FallbackErrorClass.RateLimit
                        && rateLimitWaitRetries < MaxRateLimitWaitRetries
                        && RateLimitResetOf(end) is { } reset
                        && reset > DateTime.UtcNow
                        && reset - DateTime.UtcNow <= RateLimitWaitThreshold)
                    {
                        rateLimitWaitRetries++;
                        var pause = reset - DateTime.UtcNow;
                        LogInfo($"Пауза RateLimit последнего живого шага ({Info.Id}, «{currentModel}» × «{attemptAccount}»): "
                            + $"провайдер просил подождать {pause.TotalSeconds:0.#} с — дождаться и повторить той же пары "
                            + $"({rateLimitWaitRetries}/{MaxRateLimitWaitRetries}), шаги цепочки и подмены не тратим");
                        // SwallowCleanup здесь НЕ выставляем — в отличие от пути подмены (тот же
                        // аргумент, что у egress-повтора): терминалы попытки копятся в held и будут
                        // выброшены BeginAttempt следующей попытки, а при прерывании — выпущены наружу
                        // и закроют ход штатно.
                        using (var waitCts = CancellationTokenSource.CreateLinkedTokenSource(
                                   _cts.Token, turn.Interrupted.Token))
                        {
                            try { await Task.Delay(pause, waitCts.Token); }
                            catch (OperationCanceledException) { /* решает проверка наверху цикла */ }
                        }
                        continue;
                    }

                    // Всё исчерпано (или запасных вариантов не было) — честная ошибка. P29: финал
                    // обязан быть error, не finished. ContextOverflow всегда идёт в FailExhausted —
                    // у него свой текст про контекст/compact, осмысленный даже на одной попытке.
                    // Прочее по числу попыток: перепробовано несколько пар — FailExhausted (список
                    // + «ни одна не ответила»); тупик сразу (нет пула и цепочки) — FailClosed:
                    // одиночный error, причина уже в ленте от ErrorMessage(ExpectResultFollows).
                    turnOutcome = "failed";
                    if (cls == FallbackErrorClass.ContextOverflow || attempted.Count > 1)
                        await FailExhaustedAsync(turn, trace, substitutions, end);
                    else
                        await FailClosedAsync(turn, end);
                    return;
                }

                // Терминальные сообщения провальной попытки наружу не идут — ход продолжается.
                // Сырой текст задержанной ошибки забираем ДО очистки: красной карточки в ленте
                // не будет (ход состоится на другой паре), но текст не теряется — он поедет в
                // ErrorDetails маркера подмены и в лог ниже.
                string? swallowedError;
                lock (turn.Sync)
                {
                    swallowedError = HeldErrorDetails(turn.Held);
                    turn.Held.Clear();
                    // Attempt прерван ротацией: последующие Exited/ErrorMessage — уборка, глотать
                    // (выставляем ВСЕГДА, не только на RateLimited — уборка нужна и после
                    // ProcessGone/FatalError; иначе Exited/ErrorMessage пойдут downstream
                    // и осядут в ленте «ответом» уже выбывшей попытки)
                    turn.SwallowCleanup = true;
                }
                // Паузу CLI на исчерпанном окне снимаем убийством процесса — следующий
                // процесс запустится уже на новой паре
                if (end.Kind == AttemptEndKind.RateLimited) _inner.Interrupt();

                // Подмена помечается в ленте существующим provider_switched (Auto=true). Маркер —
                // ТОЛЬКО при смене ТИПА поставщика (сторонний провайдер / шаг цепочки): переход
                // между аккаунтами ОДНОГО пула Claude проходит тихо (Label=null), пользователь
                // видит ровно один ход без служебных переключений. Reason — wire-имя класса
                // ошибки, чтобы фронт показал каноническую формулировку подсказки. ErrorDetails —
                // погашенная ошибка попытки: в маркере она живёт под «Подробностями».
                if (next.Label is not null)
                {
                    var reason = TurnErrorClassifier.WireName(cls);
                    await _downstream(new ProviderSwitchedMessage(next.Key, next.Model, next.Label,
                        Auto: true, Reason: reason, ErrorDetails: swallowedError));
                    LogInfo($"Подмена: {TraceLine(currentModel, currentKey, cls)} → «{KeyLabel(next.Key)}» / «{next.Model ?? currentModel}» (причина {reason ?? "неизвестно"}). "
                        + $"Погашенная ошибка: {Truncate(swallowedError ?? "нет", 300)}");
                }
                else
                {
                    // Тихая подмена (смена подписки того же пула): в ленту не идёт — ни маркера,
                    // ни карточки ошибки, показывать человеку нечего. Для разбора пишем причину
                    // (LogDetail ротации, иначе общий текст) и погашенный текст ошибки — иначе
                    // после тихой ротации от него не осталось бы следа нигде.
                    LogInfo((next.LogDetail
                        ?? $"Подмена без маркера: {TraceLine(currentModel, currentKey, cls)} → «{KeyLabel(next.Key)}» (маркер уже был от SessionManager)")
                        + $". Погашенная ошибка: {Truncate(swallowedError ?? "нет", 300)}");
                }

                ApplyTarget(next);
                // Фактическая пара следующей попытки: смена провайдера несёт эквивалент
                // (next.Model), смена подписки того же пула — модель не меняется; ключ — всегда
                // next.Key. Согласовано с ApplyTarget (Info.Model/Provider), но не зависит от
                // _effectiveModel() — поэтому именно эта пара попадает в attempted и в след.
                currentModel = next.Model ?? currentModel;
                currentKey = next.Key;
                // Маршрут перерешим на верху цикла (там же и attempted.Add) — здесь не дублируем:
                // после ApplyTarget состояние пула уже такое, каким будет на следующей итерации.
                // Запоминаем последнее применённое значение Info — для CAS-восстановления в finally.
                // anyProviderSwitch накапливаем: за ход могла быть смена поставщика, а затем тихая
                // ротация подписки (IsProviderSwitch:false) — по накопленному флагу finally решает,
                // восстанавливать ли Provider и переносить ли транскрипт обратно из актуального
                // _profileRoot (профиль последней пары — там лежит свежий ответ).
                appliedModel = Info.Model;
                appliedProvider = Info.Provider;
                anyProviderSwitch |= next.IsProviderSwitch;
                // Потолок подмен тратится только на смену ТИПА поставщика (шаг цепочки /
                // переход к стороннему провайдеру). Тихие ротации подписок того же пула
                // Claude бесплатны — это та же модель на другом аккаунте, а не подмена.
                if (next.IsProviderSwitch) substitutions++;
            }
        }
        catch (Exception ex)
        {
            LogWarn($"Сбой оркестрации ({Info.Id}): {ex.Message}");
            turnOutcome = "crashed";
            try
            {
                // P31: если сбой случился после провальной попытки доставки (lastEnd есть и это
                // отказ), завершаем ход честной ошибкой, а не SettleAsync — иначе задержанный result
                // провальной попытки (subtype=success + is_error) уходит наружу как есть, и сессия
                // становится Active (исходный симптом P29, редкая ветка: исключение в _downstream
                // маркера смены провайдера / TryMigrateTranscript / ResolveRootFor). До первой
                // попытки lastEnd=null — тогда как раньше SettleAsync (в hold'е ещё ничего).
                if (lastEnd is { } failedEnd && IsDeliveryFailure(failedEnd))
                    await FailClosedAsync(turn, failedEnd);
                else
                    await SettleAsync(turn);
            }
            catch { /* сессия уже закрыта */ }
        }
        finally
        {
            // Слот допуска освобождается на любом выходе: исключение, отмена, «Стоп».
            attemptSlot?.Dispose();
            // Восстановить модель/провайдер, сохранённые на старте хода, — подмена не должна
            // переписывать модель чата навсегда (инцидент 2026-08-07). Восстановление ПОКОМПОНЕНТНОЕ
            // (CAS по каждому полю отдельно): так ручная смена одного поля во время хода не блокирует
            // восстановление другого. ABA (Info совпала с applied случайно) принят осознанно: редкий
            // случай, а различить «подмена» от «совпадение» без версионирования нельзя. Без подмен
            // applied == orig и восстановление — no-op.
            //
            // Флаг anyProviderSwitch решает, что делать с Provider (регрессия волны 2: restore
            // провайдера терял свежий транскрипт хода). TranscriptMigrator.TryMigrate — это Copy,
            // а не move: ход на профиле A поймал ошибку → транскрипт скопирован A→B → финальный
            // ответ CLI записан ТОЛЬКО в профиль B. Вернуть Provider в A — и следующий ход на
            // --resume с A не вспомнит собственный ответ (в ленте CCS он есть, в контексте CLI нет),
            // а TryPoolFailover ещё и затрёт свежий B устаревшей копией A→B.
            //   • За ход НЕ было смены типа поставщика (только тихие ротации подписок того же пула):
            //     Provider НЕ восстанавливаем — оставляем аккаунт, где реально прошёл ход и лежит
            //     свежий транскрипт. Качество не страдает (та же модель, другой аккаунт), а транскрипт
            //     остаётся консистентным. Модель восстанавливаем как обычно (тихая ротация её и не
            //     трогала — restore здесь no-op).
            //   • За ход БЫЛА смена типа поставщика (IsProviderSwitch — шаг цепочки/сторонний
            //     провайдер, возможно с последующей тихой ротацией внутри нового пула): восстанавливаем
            //     И модель, И Provider (иначе пара вроде opus × kimi несовместима), но ПЕРЕД restore
            //     копируем транскрипт обратно в профиль исходного провайдера. Источник копии —
            //     _profileRoot (профиль ПОСЛЕДНЕЙ пары: шаг цепочки прошёл, а за ним тихая ротация
            //     сменила подписку — именно там лежит свежий ответ).
            //   • Ребёнок (childTurn): Provider восстанавливаем ВСЕГДА, даже если за ход была только
            //     тихая ротация подписки (решение Андрея, ADR-041: при лимите урок на один ход
            //     отвечает соседним аккаунтом цепочки, после хода чат возвращается на закреплённый
            //     маршрут; тихого перевода ребёнка на другой аккаунт нет). Транскрипт при этом
            //     копируется обратно — между песочными профилями этого же ребёнка (ResolveRootFor
            //     выводит их через SandboxAwareRoot), иначе --resume следующего хода не увидел бы
            //     ответ, записанный в профиль подписки.
            var modelRestored = false;
            var providerRestored = false;
            if (Info.Model == appliedModel) { Info.Model = origModel; modelRestored = true; }
            if (anyProviderSwitch || childTurn)
            {
                if (Info.Provider == appliedProvider)
                {
                    // Обратный перенос строго ДО перезаписи Provider и ДО персиста: копируем из
                    // профиля последней пары (_profileRoot — там лежит свежий ответ) в профиль
                    // исходного провайдера, куда вернётся --resume. Провал не роняет ход (TryCopy).
                    if (appliedProvider != origProvider)
                        // Ход прошёл (lastEnd=Result) → копия профиля подмены несёт свежий ответ:
                        // перезаписываем приёмник, НЕ preserve (иначе «приёмник длиннее» оставит
                        // висящий turn без ответа → реюрект дубля на следующем ходе, доп. №5).
                        TryCopyTranscriptBack(ResolveRootFor(origProvider),
                            appliedProvider, origProvider,
                            preserveLongerDestination: lastEnd is not { Kind: AttemptEndKind.Result });
                    Info.Provider = origProvider;
                    providerRestored = true;
                }
            }
            // Без смены типа поставщика и без детского хода (!anyProviderSwitch && !childTurn):
            // Provider оставляем — аккаунт, на котором прошёл ход, хранит свежий транскрипт.
            // providerRestored остаётся false.
            //
            // (Minor 4) Заметка о видимости для клиента: новое значение Info.Provider персистится
            // (ниже), но в ленте событие об этом НЕ идёт — тихая ротация по решению владельца
            // остаётся тихой. У открытого клиента session.provider поэтому устаревает до перезагрузки/
            // следующего REST-рефетча списка чатов. Существующего WS-события, обновляющего именно
            // session.provider БЕЗ элемента ленты, НЕТ: ProviderSwitchedMessage(Auto:true) (которое
            // шлёт TryPoolFailover в той же ситуации) фронт использует только чтобы гасить карточки
            // provider_limit и рисовать model_switched — поле session.provider из WS он не пишет
            // (useSession/chatReducer этого не делают; session_started несёт Provider, но редьюсер
            // его в объект сессии тоже не кладёт). Слать такой маркер отсюда не чинит устаревание и
            // может невпопад погасить чужую provider_limit-карточку — поэтому поведение оставлено как
            // есть. Полный фикс — фронтенд-задача: провести WS-сигнал провайдера (provider_switched
            // или session_started.Provider) в session.provider единообразно для TryPoolFailover и адаптера.
            Info.MessageCount = _snapshotMessageCount + 1;
            // ПЕРСИСТ ПОСЛЕ RESTORE (и обратного переноса): финальный result уже ушёл downstream
            // и успел сохранить sessions.json ПОДМЕНЁННЫМ (ApplyStatusAsync → SaveSessions ДО finally).
            // При смене поставщика — переписываем персист восстановленными значениями, иначе рестарт
            // в этом окне залипил бы чат на подмене. При тихой ротации persist фиксирует оставленный
            // новый аккаунт (тот же, что сохранил result, но гарантированно — на случай хода без
            // result, когда ApplyStatus не успел). Без подмены persist не дёргаем — ApplyStatus уже
            // сохранил корректное состояние.
            if ((modelRestored || providerRestored)
                && (appliedModel != origModel || appliedProvider != origProvider))
                _persist?.Invoke();
            lock (_gate) if (ReferenceEquals(_turn, turn)) _turn = null;
            // Оркестрация завершена (_turn сброшен → OrchestrationActive=false). Если за время хода
            // были обходы в серверную Pending (EnqueueBypass), штатный drain по result уже отработал
            // по ещё пустой очереди — без этой сигнализации requeued-ходы ждали бы следующего хода.
            // Запускаем разбор: теперь адаптер свободен, и Pending-сообщения пойдут под новым _turn
            // со штатным фолбэком. Drain идемпотентен (DrainInFlight гейт), пустая очередь — no-op.
            if (Interlocked.Exchange(ref _bypassRequeued, 0) == 1)
                _orchestrationDone?.Invoke(Info.Id);

            // Паспорт хода идёт на шину turn/completed — единственный источник записи (CLAUDE.md,
// раздел LLM-провайдеры). В finally цикла собрать паспорт обязан: веток выхода из цикла
// восемь, и публиковать в каждой значило бы гарантированно забыть одну. Модель/провайдер
// берём ДО restore (appliedModel/appliedProvider — фактическая последняя пара), иначе
// паспорт покажет исходную пару и потеряет самое интересное — куда ход дошёл. Диагностика
// не имеет права ронять ход: вся публикация под try, шина сама гасит исключения подписчиков.
            if (_events is not null)
            {
                var errorClass = lastClass is { } lc ? TurnErrorClassifier.WireName(lc) : null;
                TurnRunPassport? passport = null;
                try
                {
                    var endedAt = DateTime.UtcNow;
                    // Факт внутренних повторов CLI этого хода (system/api_retry): null — без
                    // фабрики/тесты, CLI не дотягивал (нули в паспорте).
                    var cliRetry = _cliRetryStats?.Invoke();
                    var startTimings = _startTimings?.Invoke();
                    // Дельта drain снимается ОДНИМ вызовом до инициализатора паспорта (M4):
                    // замыкание обнуляет счётчики ватчера — второй вызов вернул бы нули.
                    var drain = _drainTimings?.Invoke();
                    // Счётчики журнала добавок (W3-JOURNAL) — с текущего состояния журнала на
                    // момент конца оркестрации; журнал пуст (обычный ход) → нули.
                    var steerCounts = CountSteers(turn);
                    passport = new TurnRunPassport(
                        SessionId: Info.Id,
                        StartedAt: startedAt,
                        EndedAt: endedAt,
                        DurationSeconds: (int)(endedAt - startedAt).TotalSeconds,
                        Outcome: turnOutcome,
                        StartModel: origModel,
                        StartProvider: origProvider,
                        FinalModel: appliedModel,
                        FinalProvider: appliedProvider,
                        Attempts: attempted.Count + egressRetries,
                        Substitutions: substitutions,
                        EgressRetries: egressRetries,
                        Chain: [.. chain],
                        LastErrorClass: errorClass,
                        LastError: lastEnd?.ErrorText ?? lastEnd?.Result?.ApiErrorStatus,
                        ContextTokens: ContextEstimate(),
                        RecordedAt: endedAt,
                        // Причина промаха prompt cache и цена промаха — из result последней
                        // попытки; у сторонних провайдеров PromptCache null — поля остаются пустыми
                        CacheMissReason: lastEnd?.Result?.PromptCache?.MissReason,
                        CacheMissedTokens: lastEnd?.Result?.PromptCache?.MissedTokens)
                    {
                        // Факт внутренних повторов CLI (system/api_retry) этого хода: сколько раз
                        // headless-сессия сама переждала 429/529, суммарное ожидание (мс) и
                        // последний HTTP-статус. 0/null — повторов не было (CLI не дотягивал).
                        CliRetries = cliRetry?.Count ?? 0,
                        CliRetryWaitMs = cliRetry?.WaitMs ?? 0,
                        CliRetryLastStatus = cliRetry?.LastStatus,
                        // Замеры фаз старта хода: null-поле — фаза не наблюдалась (не 0)
                        QueueWaitMs = startTimings?.QueueWaitMs,
                        PromptAssemblyMs = startTimings?.PromptAssemblyMs,
                        SpawnToInitMs = startTimings?.SpawnToInitMs,
                        InitToFirstEventMs = startTimings?.InitToFirstEventMs,
                        FirstContentMs = startTimings?.FirstContentMs,
                        // Явный факт спавна этого хода: same-process ход — false; без фабрики
                        // (тесты) замеры не собраны — тоже false, отсутствие замера не «был».
                        Spawned = startTimings?.Spawned ?? false,
                        SlowSections = startTimings?.SlowSections,
                        PrevRunStopWaitMs = startTimings?.PrevRunStopWaitMs,
                        // CP-M1: замер подбора личной памяти хода (пишется мимо порога медленных
                        // секций); null — контрибьютора на этом ходу не было (не 0)
                        RecallMemoryMs = startTimings?.RecallMemoryMs,
                        // TS-20: от спавна до первого байта stdout и число MCP-серверов собранного
                        // конфига хода; null — фаза/состав не наблюдались (не 0)
                        SpawnToFirstByteMs = startTimings?.SpawnToFirstByteMs,
                        McpServerCount = startTimings?.McpServerCount,
                        // B2: сырое запрошенное усилие и фактически применённое (EffortFor →
                        // --effort). null — не запрашивалось / флага не было / не замерено.
                        EffortRequested = startTimings?.EffortRequested,
                        EffortApplied = startTimings?.EffortApplied,
                        // Журнал добавок идущего хода (W3-JOURNAL): уникальные id по состояниям.
                        // Все нули — ход без уточнений (обычный путь ничем не обременён).
                        SteersAccepted = steerCounts.Accepted,
                        SteersReplayed = steerCounts.Replayed,
                        SteersRestored = steerCounts.Restored,
                        SteersLost = steerCounts.Lost,
                        // W5-BLOCKERS п.3: «Стоп» — терминальный исход недоказанных добавок,
                        // отдельно от Lost (отказа восстановления не было)
                        SteersCancelled = steerCounts.Cancelled,
                        // Счётчики drain (CP2-00): дельта за ход — входы в DrainAsync и суммарное
                        // время немедленных сканов. null («ватчера не было») в jsonl не пишется,
                        // (0, 0) — настоящий ноль ход без drain'а, доезжает в паспорт.
                        DrainCalls = drain?.Calls,
                        DrainMsTotal = drain?.MsTotal,
                        // Факты движка (H5B): фолбэк-оркестратор оборачивает ТОЛЬКО эталон
                        // claude-code — пилотные адаптеры реестр возвращает как есть, без
                        // фолбэка (H2C), поэтому ключ здесь константный, не выводу из состояния.
                        HarnessKey = HarnessContract.ClaudeCode,
                        ContractVersion = HarnessContract.Version,
                    };
                }
                catch (Exception ex)
                {
                    LogWarn($"Паспорт хода не записан ({Info.Id}): {ex.Message}");
                }
                // Событие уходит и без паспорта: по нему отзывается токен хода шлюза
                // (TurnTokenService), и сбой диагностики не должен оставить токен жить.
                try
                {
                    // Fire-and-forget: подписчик SessionManager.HandleTurnCompleted пишет
                    // в TurnRunLog (единственный источник), PublishAsync не бросает.
                    _ = _events.PublishAsync(new TurnCompleted(
                        Turn: new TurnContext(
                            SessionId: Info.Id,
                            OwnerId: _turnOwnerId,
                            TurnSeq: (int)SubmittedTurnSeq,
                            AgentDepth: 0,
                            ProjectId: Info.ProjectId),
                        Outcome: turnOutcome,
                        ErrorClass: errorClass,
                        Passport: passport));
                }
                catch (Exception ex)
                {
                    LogWarn($"Конец хода не опубликован ({Info.Id}): {ex.Message}");
                }
            }
        }
    }

    // Принадлежит ли пришедший exited прогону, которому подан ход ТЕКУЩЕЙ попытки. Чистая
    // функция (по образцу ClaudeSession.ShouldRetryEmptyExit): HandleMessageAsync применяет
    // её исход, тест вызывает напрямую.
    //   exitedTurnSeq — номер последнего хода умершего прогона (ExitedMessage.TurnSeq);
    //   attemptTurnSeq — снимок номера ходов на начало попытки (BeginAttempt).
    // Ход попытки подаётся ПОСЛЕ снимка, поэтому его прогон всегда несёт метку строго больше.
    // Метка не больше снимка = прогон обслуживал ход, поданный до попытки: его смерть — штатный
    // конец предыдущего хода, а не обрыв нашего (инцидент 2026-08-11). 0 — метки нет (адаптер
    // без прогонов, тесты): fail-open, считаем своим — прежнее поведение, иначе попытка,
    // резолвившаяся только по exited, зависла бы навсегда.
    internal static bool IsOwnExited(long exitedTurnSeq, long attemptTurnSeq) =>
        exitedTurnSeq <= 0 || exitedTurnSeq > attemptTurnSeq;

    // Ошибка доставки: всё, кроме чистого успеха. API-ошибка провайдера приходит как
    // subtype=success + is_error (в протоколе остаётся следом api_error_status и текстом
    // ошибки ErrorMessage(ExpectResultFollows=true)) — оба признака учтены.
    // Обрывать ли попытку по ApiRetryMessage. Только ошибка с HTTP-кодом 429/5xx (no_response и
    // сетевые обрывы лечит своя ветка — повтор той же пары при лежащем канале) и только ожидание
    // не короче порога. Локальная модель не обрывается: занятый движок — штатная очередь, а
    // ход с неё в облако уводит своя логика (pre-flight проба, LocalModelsPaused).
    private bool ShouldAbortRetryWait(ApiRetryMessage ar)
    {
        if (_providers is not { } providers) return false;
        if (!HasProviderRetryStatus(ar)) return false;
        if (ar.DelayMs < providers.AbortRetryDelayMs) return false;
        return providers.ResolveByModel(string.IsNullOrWhiteSpace(Info.Model) ? null : Info.Model) is not { IsLocal: true };
    }

    // Статус, обещающий провайдеру «окно сброса» (Retry-After): 429 и 5xx. Тот же набор, что
    // принимает обрыв (ShouldAbortRetryWait); прочее не обещает — срок провайдера не пишем.
    private static bool HasProviderRetryStatus(ApiRetryMessage ar) =>
        int.TryParse(ar.Status, out var code) && code is 429 or >= 500 and <= 599;

    // Гасит процесс попытки, оборванной в паузе повтора, и ждёт его выхода (не дольше
    // StopRetryWaitTimeout): Exited убитого процесса глотается под SwallowCleanup и не уходит
    // вниз лишним терминалом после финала хода. Interrupt здесь — не «Стоп» человека
    // (_userInterrupted не трогаем), а тот же механизм, что снимает паузу rejected-окна.
    private async Task StopRetryWaitAttemptAsync(FallbackTurn turn)
    {
        Task exited;
        lock (turn.Sync)
        {
            turn.SwallowCleanup = true;
            exited = turn.CleanupExited.Task;
        }
        _inner.Interrupt();
        await Task.WhenAny(exited, Task.Delay(StopRetryWaitTimeout));
    }

    internal static readonly TimeSpan StopRetryWaitTimeout = TimeSpan.FromSeconds(3);

    // Порог «короткой паузы» последнего живого шага: пауза RateLimit, истекающая в пределах
    // порога, дожидается и повторяется (инцидент 2026-12-08, п. 2) — единицы–десятки секунд.
    // 20 с, а не 30: Kimi на исчерпанной квоте просит ровно 30 с — семантически это уже
    // UsageLimit-масштаб, и тест ДолгийRetryAfter_ЦепочкаИсчерпана закрепляет для него честный
    // финал без ожидания; короткие окна запросов (инцидентные 6 с) живут внутри 20 с.
    internal static readonly TimeSpan RateLimitWaitThreshold = TimeSpan.FromSeconds(20);

    // Ожидание короткой паузы RateLimit — ОДИН повтор на ход: после него второй отказ той же
    // пары завершает ход честной ошибкой, иначе живой 429 по кругу подвесил бы ход.
    private const int MaxRateLimitWaitRetries = 1;

    // Дедлайн паузы RateLimit из попытки (Retry-After оборванного ожидания / rejected-окно):
    // UTC-момент либо null — срока провайдер не сообщал.
    private static DateTimeOffset? RateLimitResetOf(AttemptEnd end)
    {
        if (end.RateLimitResetsAt is not { } s) return null;
        return DateTime.TryParse(s, out var dt) ? dt.ToUniversalTime() : null;
    }

    private static bool IsDeliveryFailure(AttemptEnd end) => end.Kind switch
    {
        AttemptEndKind.Result => end.Result!.Subtype == "error"
            || !string.IsNullOrEmpty(end.Result.ApiErrorStatus)
            || !string.IsNullOrEmpty(end.ErrorText),
        _ => true,
    };

    // Уровень 1: другая подписка того же пула (та же модель). Далее — следующий шаг цепочки
    // (ADR-007 §4). Next = null — кандидатов не осталось (цепочки нет либо она исчерпана). Без
    // цепочки (одноэлементная/пустая) после пула автоподбора нет — финальный сбой. ChainIndex
    // возвращается обновлённым: async-метод не может иметь ref-параметр (CS1988), а сдвиг
    // цепочки обязан доехать до цикла фолбэка.
    private async Task<(FallbackTarget? Next, int ChainIndex)> ResolveNextTargetAsync(FallbackErrorClass cls, AttemptEnd end,
        HashSet<(string Model, string Key, ClaudeSubRoute Route)> attempted, string model, string currentKey,
        ClaudeSubRoute currentRoute,
        IReadOnlyList<string> chain, int chainIndex, int contextEstimate)
    {
        var modelForPool = string.IsNullOrWhiteSpace(model) ? null : model;
        var isNativeClaude = _providers?.ResolveByModel(modelForPool) is null;

        // Лимитные классы помечают маршрут подписки исчерпанным в пуле (механизм
        // существующий, но ТЕПЕРЬ по-маршрутно, SUB-2KEY): 5xx/обрыв — НЕ помечают, это не квота
        // аккаунта (инцидент 2026-08-02: ложные баны). Отказ API-маршрута не трогает
        // OAuth-маршрут и наоборот (критерий c3): у записей с резервным ключом пометка
        // API-маршрута не выводит из ротации саму подписку — резерв жив, пока жив.
        if (cls is FallbackErrorClass.RateLimit or FallbackErrorClass.UsageLimit)
        {
            DateTime? resetsAt = null;
            if (end.RateLimitResetsAt is { } s && DateTime.TryParse(s, out var dt))
                resetsAt = dt.ToUniversalTime();
            _pool.MarkRouteExhausted(currentKey, currentRoute, resetsAt);
        }
        // AuthFailure подписки пула: протухший OAuth/ключ — пометить маршрут негодным
        // (MarkRouteAuthDead, без TTL — токен не воскреснет сам). Сторонний провайдер
        // (isNativeClaude=false) здесь не помечается: его auth-кулдаун ведёт
        // ProviderHealthRegistry (выше в health-блоке), а этот метод затем уводит ход на
        // следующий шаг цепочки.
        else if (cls == FallbackErrorClass.AuthFailure && isNativeClaude)
        {
            _pool.MarkRouteAuthDead(currentKey, currentRoute);
        }
        // Модель недоступна на ЭТОЙ подписке (нет доступа / кончились кредиты модели) — пометить
        // ПАРУ (подписка × модель), а не всю подписку. Это не квота аккаунта: Sonnet/Opus на той же
        // подписке работают, MarkExhausted увёл бы её из ротации целиком и показал бы ложное
        // «лимит подписки исчерпан» (инцидент 2026-09-09, чат «Анализ документов ВФЛА»). Сторонний
        // провайдер (isNativeClaude=false) пары в пуле не имеет — его здоровье ведёт реестр выше.
        // API-маршрут (SUB-2KEY): пары — понятие OAuth-маршрута (план × модель), у API-ключа
        // своего кошелька кредитов модели нет — отказ помечаем недоступностью API-маршрута
        // с тем же TTL, что у парной пометки; OAuth-маршрут и пары не трогаем (c3).
        else if (cls is FallbackErrorClass.ModelNoAccess or FallbackErrorClass.ModelOutOfCredits
                 && isNativeClaude)
        {
            if (currentRoute == ClaudeSubRoute.Api)
                _pool.MarkApiUnavailable(currentKey, cls);
            else
                _pool.MarkModelUnavailable(currentKey, model, cls);
        }

        // Уровень 0 (SUB-2KEY, требование A3 п.3): на OAuth-маршруте текущей записи отказ
        // класса лимит/auth — следующая попытка на ТОМ ЖЕ ключе подписки, но по API-маршруту,
        // до ротации на другие подписки и до цепочки. Резервный ключ принадлежит тому же
        // аккаунту: модель та же, профиль sub-{key} тот же — транскрипт не переносится,
        // история чата на месте (критерий c2). Маркировка выше уже перевела ResolveRoute
        // в Api, если у записи есть живой FallbackApiKey. ContextOverflow обходим: окно —
        // свойство модели, не маршрута.
        if (isNativeClaude && currentRoute == ClaudeSubRoute.OAuth
            && cls != FallbackErrorClass.ContextOverflow
            && _pool.ResolveRoute(currentKey) == ClaudeSubRoute.Api
            && !attempted.Contains((model, currentKey, ClaudeSubRoute.Api)))
        {
            return (new FallbackTarget(currentKey, null, Label: null,
                ProfileRoot: ResolveRootFor(currentKey), IsProviderSwitch: false,
                // Смена маршрута того же ключа тиха (маркер в ленте — только при смене ТИПА
                // поставщика); причина — в LogDetail для разбора.
                LogDetail: $"Автофолбэк: {TraceLine(model, currentKey, cls)} → API-ключ (резервный маршрут подписки «{KeyLabel(currentKey)}»)"),
                chainIndex);
        }

        // Уровень 1: ротация подписок пула (только нативные claude-модели; у сторонних пула нет —
        // шаг считается исчерпанным сразу, переходим к следующему шагу цепочки/автоподбору).
        // ContextOverflow обходим уровень 1: окно — свойство МОДЕЛИ, не подписки. Другая подписка
        // того же аккаунта-пула несёт ту же модель с тем же окном и упадёт так же — гонять её
        // бессмысленно. Сразу к шагу цепочки, где может быть модель с бóльшим окном.
        // Ребёнок (childTurn): ротация подписок разрешена внутри хода (решение Андрея, ADR-041:
        // при лимите урок на один ход отвечает соседним аккаунтом того же пула). Чат при этом
        // остаётся на закреплении: restore в finally возвращает Provider ребёнку ВСЕГДА
        // (anyProviderSwitch || childTurn) и переносит транскрипт обратно — для него тихая
        // ротация временна, в отличие от взрослого хода, где она остаётся.
        if (isNativeClaude && _pool.HasExtra && cls != FallbackErrorClass.ContextOverflow)
        {
            // SessionManager.TryPoolFailover по rate_limit_event мог уже переключить чат
            // (транскрипт перенесён им) — тогда не мигрируем повторно и не шлём второй маркер
            var switched = Info.Provider ?? ClaudeSubscriptionPool.PrimaryKey;
            if (switched != currentKey
                && !attempted.Contains((model, switched, RouteFor(switched)))
                && !_pool.IsExhausted(switched)
                && !_pool.IsAuthDead(switched)
                && _pool.IsPairUsable(switched, modelForPool))
                return (new FallbackTarget(switched, null, Label: null,
                    ProfileRoot: ResolveRootFor(switched), IsProviderSwitch: false), chainIndex);

            // Иначе крутим сами: Pick — штатный механизм ротации пула. Если он вернул
            // уже пробованную пару (напр. пометку исчерпания посреди хода снял warmup-пинг)
            // — перебираем остальных последовательно; новой логики выбора не заводим (ADR §3)
            foreach (var candidate in SubscriptionCandidates(modelForPool, currentKey))
            {
                if (attempted.Contains((model, candidate, RouteFor(candidate)))) continue;
                var dstRoot = ResolveRootFor(candidate);
                // Миграция — Copy, а не move: если следом вызывающий по проверке после await
                // resolve найдёт «Стоп» и закроет ход, копия останется в новом профиле сиротой
                // (оригинал цел) — осознанное решение, без roll-back в finally (B3 круги 2–3).
                if (!TryMigrateTranscript(dstRoot, currentKey, candidate)) continue;
                // Смена подписки того же пула Claude — тихо: маркер в ленте только при
                // переходе на ДРУГОЙ тип поставщика. Причина сохраняется в LogDetail для
                // разбора (какая подписка на какую сменилась), наружу не идёт.
                return (new FallbackTarget(candidate, null,
                    Label: null,
                    ProfileRoot: dstRoot, IsProviderSwitch: false,
                    // Причина ротации — в LogInfo для разбора (какой класс ошибки погнал
                    // смену аккаунта: 429, 5xx, обрыв): это единственный след тихой подмены.
                    LogDetail: $"Автофолбэк: {TraceLine(model, currentKey, cls)} → подписка «{KeyLabel(candidate)}»"), chainIndex);
            }
        }

        // Цепочка пресета: следующий шаг (модель могла быть сторонней — у неё нет ротации,
        // поэтому мы здесь). Каждый шаг цепочки, дойдя до своих подписок (у нативных),
        // отработает уровень 1 на следующей итерации. Кулдаун (волна 2): шаги с провайдером
        // в кулдауне пропускаем, но fail-open — если ВСЕ оставшиеся непробованные в кулдауне,
        // берём первого остывшего (кулдаун — наблюдение, а не запрет). Кулдаун проверяем ДО
        // переноса транскрипта: иначе копии плодятся по профилям пропущенных остывших кандидатов.
        // Цепочка пресета (уровень 2): следующий шаг. AuthFailure сюда ДОЛЖЕН дойти — у следующего
        // шага свой ключ/токен, и смена модели авторизацию как раз лечит (P29: «не смог продолжить»
        // быть не должно, пока жив хоть один шаг). ContextOverflow сюда тоже доходит (ему нужна
        // модель с большим окном). Каждый шаг, дойдя до своих подписок (у нативных), отработает
        // уровень 1 на следующей итерации. Кулдаун (волна 2): шаги с провайдером в кулдауне
        // пропускаем, но fail-open — если ВСЕ оставшиеся непробованные в кулдауне, берём первого
        // остывшего (кулдаун — наблюдение, а не запрет). Кулдаун проверяем ДО переноса транскрипта:
        // иначе копии плодятся по профилям пропущенных остывших кандидатов.
        if (chain.Count > 1)
        {
            var cooledIdx = -1;
            // Ключ остывшего кандидата — тот самый, по которому его признали остывшим:
            // ProviderKeyFor у нативной модели решает ничью подписок через Pick, и повторный
            // вызов увёл бы fail-open на другую подписку, чем ту, что проверяли.
            string? cooledKey = null;
            var scan = chainIndex;
            while (++scan < chain.Count)
            {
                var stepModel = chain[scan];
                var stepKey = ProviderKeyFor(stepModel);
                if (attempted.Contains((stepModel, stepKey, RouteFor(stepKey)))) continue;
                // Провайдер без ключа не обслужит ход — пропуск жёсткий, без fail-open остывших
                if (!StepConfigured(stepKey)) continue;
                // Запрещённый в локальном проекте провайдер (B2, фича «Запрещённые провайдеры
                // в локальных проектах») — пропуск ЖЁСТКИЙ, до очереди остывших и до WouldFit:
                // повтор и ротация не должны обходить запрет (кулдаун — наблюдение, запрет —
                // настройка). Ключ аккаунтный — ProviderKeyFor отдаёт ключ провайдера.
                if (ProviderForbidden(stepKey)) continue;
                // Окно кандидата не вместит текущий контекст — пропускаем ЖЁСТКО, без fail-open:
                // это уверенный отказ (модель точно упадёт с тем же «Prompt is too long»), а не
                // наблюдение о живости (кулдаун). Какие источники сверять, WouldFit решает по
                // checkDeclared: наблюдённый потолок (точный факт отказа) — при ЛЮБОМ классе ошибки,
                // заявленное окно каталога (неточное) — только при ContextOverflow (Major 3).
                var checkDeclared = cls == FallbackErrorClass.ContextOverflow;
                if (!WouldFit(stepModel, contextEstimate, checkDeclared)) continue;
                // Шаг просит окно 1M, которого пул сейчас не даёт ни на одной живой подписке —
                // пропускаем ЖЁСТКО, как WouldFit: это уверенный отказ (CLI на таком аккаунте
                // падает «no access»), а не наблюдение о живости, как кулдаун ниже.
                if (!_pool.CanServeWindow1M(stepModel)) continue;
                // Остывший: запоминаем индекс первого и ищем живого дальше, НЕ мигрируя —
                // перенос выполнится единожды, только если этот кандидат будет выбран (fail-open).
                // Здоровье считает StepUnavailable: у нативного шага его ведёт пул подписок.
                // Мёртвая локаль (та же pre-flight проба, кэш 5 с) — жёсткий пропуск ДО очереди
                // остывших: выключенный движок в течение хода не поднимется, fail-open увёл бы
                // ход на заведомо мёртвый шаг (дефект b11741fb: 502 «Upstream недоступен:
                // Connection refused» и враньё «Модель перегружена» вместо честного текста).
                if (await StepLocalDownAsync(stepKey)) continue;
                // Await-окно пробы за проверкой прерирования (круг 2, Blocker 2): «Стоп»,
                // пришедший пока проба висела в CheckAsync поискового цикла, не должен
                // приводить ни к миграции транскрипта, ни к выбору шага — исход решит
                // проверка в цикле подмены после возврата resolve.
                if (_userInterrupted) return (null, chainIndex);
                if (StepUnavailable(stepKey))
                {
                    if (cooledIdx < 0) { cooledIdx = scan; cooledKey = stepKey; }
                    continue;
                }
                var dstRoot = ResolveRootFor(stepKey);
                if (!TryMigrateTranscript(dstRoot, currentKey, stepKey)) continue;
                // Живой — берём сразу
                return (ChainStepTarget(scan, stepKey, stepModel, dstRoot), scan);
            }
            // Живых не осталось — fail-open: берём первого остывшего (мигрируем здесь), иначе цепочка исчерпана
            if (cooledIdx > 0)
            {
                var cm = chain[cooledIdx];
                var ck = cooledKey!;
                var dstRoot = ResolveRootFor(ck);
                if (TryMigrateTranscript(dstRoot, currentKey, ck))
                {
                    return (ChainStepTarget(cooledIdx, ck, cm, dstRoot), cooledIdx);
                }
            }
            return (null, chainIndex);
        }

        // Без цепочки (одноэлементная/пустая) автоподбора нет — честная ошибка (ADR-007 §4).
        return (null, chainIndex);
    }

    // Целевой шаг цепочки с маркером для ленты («Цепочка пресета: шаг N → …»)
    private FallbackTarget ChainStepTarget(int scan, string stepKey, string stepModel, string? dstRoot)
    {
        var label = string.IsNullOrWhiteSpace(stepModel) ? KeyLabel(stepKey) : stepModel;
        return new FallbackTarget(stepKey, stepModel,
            Label: $"Цепочка пресета: шаг {scan + 1} → «{label}»",
            ProfileRoot: dstRoot, IsProviderSwitch: true);
    }

    // Ключ пары для ЗАДАННОЙ модели («чей это шаг»), а не «где чат живёт сейчас» — вопросы
    // разные, и их смешение стоило инцидента 25.08.2026: у чата на GLM нативный шаг цепочки
    // «opus[1m]» получал ключ «glm» (модель не резолвится ни в один сторонний каталог), поэтому
    // отсеивался вместе с кулдауном GLM, а будучи выбранным — запустил бы Opus на эндпоинте и в
    // профиле GLM. Порядок:
    //   — модель есть в каталоге стороннего провайдера → его ключ;
    //   — нативная claude-модель принадлежит ПУЛУ ПОДПИСОК: остаёмся на текущей подписке, если
    //     чат уже живёт в пуле, она ЖИВА и тянет модель (её ротацией владеет уровень 1), иначе
    //     подписку выбирает пул (Pick учитывает исчерпание, auth-dead, тариф и утилизацию);
    //     живость проверяем именно здесь — иначе шаг цепочки получал бы ключ подписки, только
    //     что упёршейся в лимит, StepUnavailable признавал бы его мёртвым, и ход проскакивал
    //     мимо живой второй подписки сразу к стороннему шагу;
    //   — модель не задана → вопрос действительно о текущей паре (Provider сессии).
    private string ProviderKeyFor(string? model)
    {
        if (string.IsNullOrWhiteSpace(model))
            return string.IsNullOrEmpty(Info.Provider) ? ClaudeSubscriptionPool.PrimaryKey : Info.Provider;

        var byModel = _providers?.ResolveByModel(model)?.Key;
        if (byModel is not null) return byModel;

        var current = Info.Provider;
        if (!string.IsNullOrEmpty(current) && !IsExternalProvider(current)
            && !_pool.IsExhausted(current) && !_pool.IsAuthDead(current)
            && _pool.IsPairUsable(current, model))
            return current;
        var picked = _pool.Pick(model);
        return string.IsNullOrWhiteSpace(picked) ? ClaudeSubscriptionPool.PrimaryKey : picked;
    }

    // Шаг цепочки «в кулдауне»? Природа ключа решает, кто ведёт его здоровье: у стороннего
    // провайдера — ProviderHealthRegistry, у подписки пула Claude — сам пул (дублировать
    // нельзя, инвариант ADR-007 §4.3). Без этой развилки нативный шаг цепочки считался бы
    // «всегда живым»: реестр кулдауна подписок пула не ведёт вовсе.
    // Шаг цепочки настроен? Сторонний провайдер без ключа/эндпоинта (Enabled=false) не может
    // обслужить ход вовсе: попытка на нём падает исключением «Провайдер не настроен» посреди
    // хода (инцидент 2026-10-10: цепочка дошла до DeepSeek без ключа). Это не кулдаун-наблюдение
    // с fail-open, а уверенный отказ — шаг пропускается ЖЁСТКО при обходе цепочки.
    private bool StepConfigured(string stepKey) =>
        _providers?.GetByKey(stepKey) is not { Enabled: false };

    // Шаг цепочки на подписке пула: недоступен, когда ни один маршрут записи не обслужит
    // ход (SUB-2KEY: запись с живым резервным API-ключом — доступна, даже если OAuth-окно
    // исчерпано; раньше здесь читались только легаси-пометки). Сторонний провайдер — кулдаун.
    // Ключ вне пула (локальный вход PrimaryKey без записи в конфиге) — прежние легаси-пометки:
    // ResolveRoute для него null всегда, и без этой ветки шаг цепочки на локальном Claude
    // считался бы остывшим при пустом пуле.
    private bool StepUnavailable(string stepKey) =>
        IsExternalProvider(stepKey)
            ? ProviderInCooldown(stepKey)
            : _pool.IsConfigured(stepKey)
                ? _pool.ResolveRoute(stepKey) is null
                : _pool.IsExhausted(stepKey) || _pool.IsAuthDead(stepKey);

    // Маршрут попытки для ключа-кандидата (SUB-2KEY): подписки пула резолвятся пулом,
    // прочим ключам маршрут не нужен — OAuth как безразличное значение по умолчанию.
    private ClaudeSubRoute RouteFor(string key) => _pool.ResolveRoute(key) ?? ClaudeSubRoute.OAuth;

    // Запрещена ли паре проекта-получателю эта пара «модель × провайдер» (фича «Запрещённые
    // провайдеры в локальных проектах», B2). Ключ сначала конвертируется из аккаунтного в
    // провайдерский («acme#2» → «acme»): аккаунтные ключи через GetByKey не find-ятся (хвост
    // ревью B1), и дальше решение отдаётся ЕДИНОМУ предикату B1 —
    // LlmProviderAvailability.IsAllowedInProject (замыкание projectPolicy от фабрики, активно
    // только у локального проекта). Ключи вне реестра (подписки пула Claude) флага не имеют —
    // проверка к ним не применяется: предикат для незнакомого ключа отвечает «не провести ход»
    // (это про доступность), а здесь спрашивается про ЗАПРЕТ настройки. Запрет — настройка, а
    // не наблюдение: кулдауном не лечится, в ProviderHealthRegistry не пишется, fail-open нет.
    private bool ProviderForbidden(string? key)
    {
        if (_projectPolicy is null) return false;
        var providerKey = LlmProviderConfig.ProviderKeyOf(key ?? "");
        return _providers?.GetByKey(providerKey) is not null && !_projectPolicy(providerKey);
    }

    // Шаг цепочки на локальном провайдере с мёртвым эндпоинтом — недоступен для хода: та же
    // проба LocalEndpointProbe (кэш 5 с), что стоит pre-flight'ом на стартовой паре, при Down
    // шаг пропускается. Пропуск ЖЁСТКИЙ — не в очередь остывших: мёртвый llama.cpp/vLLM не
    // поднимется в течение хода, а fail-open «кулдаун — наблюдение» увёл бы ход на заведомо
    // мёртвый шаг и сжёг попытку (дефект b11741fb: шаг цепочки на выключенной локали давал
    // 502 «Upstream недоступен: Connection refused», карточку «Модель перегружена» и «Ни одна
    // из доступных моделей не ответила»). Кулдаун на local_down НЕ вводим — осознанное решение
    // в коде (проба сама сказала состояние, помечать нечего), поэтому StepUnavailable мёртвую
    // локаль не видит: эта проверка расширяет существующий выбор шага, второй механизм здоровья
    // рядом со StepUnavailable не заводится. Не-локальные шаги и ходы без пробы — fail-open.
    private async Task<bool> StepLocalDownAsync(string? stepKey)
    {
        if (_localProbe is null || _providers is null) return false;
        if (_providers.GetByKey(stepKey) is not { IsLocal: true } provider) return false;
        return await _localProbe.CheckAsync(provider, _cts.Token) == LocalProbeOutcome.Down;
    }

    // Сторонний ли провайдер (есть в реестре LlmProviderRegistry), а не подписка пула Claude.
    // Кулдаун недоступности помечает только сторонние эндпоинты — здоровье подписок пула ведёт
    // ClaudeSubscriptionPool (Major 2).
    private bool IsExternalProvider(string? key) =>
        _providers is not null && _providers.GetByKey(key ?? "") is not null;

    // Сторонний провайдер на паузе целиком (все его аккаунты). Без реестра — пауза по ключу.
    private bool ProviderInCooldown(string? key) =>
        _providers is not null
            ? _providers.IsProviderUnavailable(key, _health)
            : _health?.IsUnavailable(key) is true;

    // Оценка размера контекста текущего хода. Составная (собирается фабрикой): живое значение
    // (ClaudeSession.LastContextTokens — usage последнего assistant-сообщения), а при его
    // отсутствии — фолбэк на историю чата (LastContextFromHistory, переживает рестарт). 0 —
    // значения нет совсем: фильтр по ёмкости выключается (WouldFit возвращает true), поведение
    // как до защиты от overflow. Источник оценки (живая/из истории/нет) — ContextSource().
    private int ContextEstimate() => _lastContextTokens?.Invoke() ?? 0;

    // Источник оценки контекста для диагностики. Имя источника собирается фабрикой из того же
    // замыкания, что и ContextEstimate, поэтому согласовано с реальной цифрой: «живая» —
    // ContextEstimate > 0 от usage; «из истории» — фолбэк к StoredResultMessage.ContextTokens;
    // «нет» — оценка 0 (фильтр fail-open, наблюдение не записывается).
    private string ContextSource() => _contextSource?.Invoke() ?? "нет";

    // Запас на расхождение токенизаторов: оценка контекста измерена токенизатором ДРУГОЙ модели
    // (расхождение 10–30%), поэтому заявленное окно должно вмещать контекст с 10%-м запасом — иначе
    // модель «впритык» по конфигу падает на том же overflow. Применяется в WouldFit условием
    // declared < contextTokens * ContextCapacityMargin (контекст «перешагнул» окно с запасом).
    private const double ContextCapacityMargin = 1.1;

    // Вместила бы модель текущий контекст? Два источника ёмкости проверяются РАЗДЕЛЬНО и с разной
    // применимостью по классу ошибки, который привёл к этому шагу фолбэка:
    //   • наблюдение (ObservedCeiling) — РАЗМЕР, на котором модель ОТКАЗАЛА: точный факт, поэтому
    //     проверяется при ЛЮБОМ классе ошибки (модель, падавшая на контексте N, не получит его ни
    //     по rate-limit, ни по unreachable — инцидент 2026-08-10). Контекст должен быть СТРОГО меньше
    //     (при равенстве модель упадёт снова — Major 1 ревью: именно на границе старый код, сводивший
    //     всё к min(declared, observed) >= context, пропускал отказавшую модель);
    //   • заявленное окно (ContextWindow из каталога) — ЁМКОСТЬ, неточная: проверяется ТОЛЬКО при
    //     ContextOverflow (checkDeclared). Для прочих классов конфиг не должен молча выкидывать
    //     живых кандидатов (Major 3 ревью: оценка измерена токенизатором другой модели, расхождение
    //     10–30%), вмещает с запасом ContextCapacityMargin.
    // Нет ни того, ни другого (модель не описана, наблюдений нет) — fail-open: лучше попробовать,
    // чем молча сдаться. Контекст <= 0 — тоже fail-open (оценки нет, фильтровать нечем).
    private bool WouldFit(string? model, int contextTokens, bool checkDeclared)
    {
        if (contextTokens <= 0) return true;
        // Наблюдённый размер отказа: контекст СТРОГО меньше — иначе модель точно упадёт. Всегда.
        if (_capacity?.ObservedCeiling(model) is { } observed && contextTokens >= observed) return false;
        // Заявленное окно: вмещает с запасом на расхождение токенизаторов. Только при ContextOverflow.
        if (checkDeclared
            && _providers?.ResolveByModel(model)?.FindModel(model)?.ContextWindow is { } declared
            && declared < contextTokens * ContextCapacityMargin) return false;
        // Нет ни заявленного, ни наблюдённого — fail-open.
        return true;
    }

    // Кандидаты уровня 1: сначала штатный Pick (с учётом исчерпания, SupportsModel,
    // тарифа и утилизации), затем последовательно остальные подписки пула. P31: auth-dead
    // отсеивается явно — Pick их исключает, но перебор остальных без этого фильтра гонял бы
    // ход на заведомо мёртвые аккаунты (запуск CLI + перенос транскрипта + отказ впустую).
    private IEnumerable<string> SubscriptionCandidates(string? model, string currentKey)
    {
        var pick = _pool.Pick(model);
        if (pick != currentKey && !_pool.IsExhausted(pick) && !_pool.IsAuthDead(pick) && _pool.IsPairUsable(pick, model))
            yield return pick;
        foreach (var sub in _pool.All)
        {
            if (sub.Key == currentKey || sub.Key == pick) continue;
            if (_pool.IsExhausted(sub.Key) || _pool.IsAuthDead(sub.Key) || !_pool.IsPairUsable(sub.Key, model)) continue;
            yield return sub.Key;
        }
        // Последний шанс уровня 1: живой аккаунт, у которого помечена лишь ПАРА с моделью.
        // Пометку ставит один отказ (в т.ч. чужого чата), и она не повод отдавать ход
        // заведомому провалу: без цепочки он иначе падал на исчерпанной подписке, хотя
        // соседняя тянула ту же модель (инцидент 2026-10-26). Настоящий no_access стоит
        // одной быстрой попытки — attempted не пустит на ту же пару второй раз.
        foreach (var sub in _pool.All)
        {
            if (sub.Key == currentKey) continue;
            if (_pool.IsExhausted(sub.Key) || _pool.IsAuthDead(sub.Key)) continue;
            if (!_pool.SupportsModel(sub.Key, model) || !_pool.IsModelUnavailable(sub.Key, model)) continue;
            yield return sub.Key;
        }
        // Последний шанс уровня 1 по резервному маршруту (SUB-2KEY): у подписки OAuth-маршрут
        // мёртв, но живой FallbackApiKey — она обслужит ход той же моделью в своём профиле
        // (sub-{key}), транскрипт переедет штатным переносом. Стоит ПОСЛЕ живых OAuth-кандидатов:
        // API-маршрут платный (кредиты), здоровый подписочный аккаунт всегда предпочтительнее.
        foreach (var sub in _pool.All)
        {
            if (sub.Key == currentKey) continue;
            if (!_pool.IsFallbackApiRoute(sub.Key) || !_pool.IsPairUsable(sub.Key, model)) continue;
            yield return sub.Key;
        }
    }

    // Перенос транскрипта в профиль целевой пары (тот же механизм, что у ручной миграции
    // MigrateProviderAsync и автофейловера TryPoolFailover). Ход ещё не начинался —
    // переносить нечего. Ошибка копирования — кандидат пропускается (fail-closed).
    // currentKey/dstKey — ключи пары источник/приёмник для решения о нормализации: разные
    // типы поставщика (GLM ↔ Kimi, сторонний ↔ подписка) — история другого формата,
    // инцидент 21.11, нормализация в целевой копии обязательна (mcp_tool_use/mcp_tool_result).
    private bool TryMigrateTranscript(string? dstRoot, string? currentKey, string? dstKey)
    {
        var normalize = _providers is null || !_providers.SameProviderKind(currentKey, dstKey);
        if (Info.ClaudeSessionId is null) return true;
        if (!_transcriptOnServer) return true;
        if (_profileRoot is null || dstRoot is null) return false;
        // Приёмник совпал с источником: нативный шаг цепочки может резолвиться в ТЕКУЩУЮ
        // подписку — переносить нечего, а копирование файла в себя же CopyFileShared не умеет
        // (чтение и запись одного пути → IOException → ретраи до дедлайна 8 с, и кандидат
        // отсеивается как «не перенеслось»). Пути приходят из разных источников, поэтому
        // сравниваем без учёта регистра и хвостового разделителя.
        if (string.Equals(TrimPath(_profileRoot), TrimPath(dstRoot), StringComparison.OrdinalIgnoreCase))
            return true;
        if (ResolveCwd() is not { } cwd) return false; // папка вне монтирований песочницы
        // Транскрипта нет в источнике ВООБЩЕ: CLI умер до первой записи в .jsonl (мгновенная
        // AuthFailure — основной сценарий фолбэка: 401 приходит за ~100-400мс, CLI не успевает
        // создать файл). Переносить нечего — кандидат допустим: --resume на нём начнёт разговор
        // так же, как начал бы его и текущая пара. Fail-closed здесь отсекал ВСЕХ кандидатов и
        // делал AuthFailure-фолбэк структурно невозможным (инцидент 14.08.2026: ход с
        // «OAuth session expired» не ушёл по цепочке при живых шагах). Сам
        // TranscriptMigrator.TryMigrate остаётся fail-closed — для явной миграции (SwitchProvider)
        // «файла нет» должно быть ошибкой; здесь меняется только интерпретация кандидата.
        if (TranscriptMigrator.FindTranscript(_profileRoot, cwd, Info.ClaudeSessionId) is null)
        {
            LogInfo($"Транскрипт {Info.ClaudeSessionId} не найден в {_profileRoot} — CLI умер до первой записи, переносить нечего");
            return true;
        }
        if (!TranscriptMigrator.TryMigrate(_profileRoot, dstRoot, cwd, Info.ClaudeSessionId, out var error,
                normalizeMcpBlocks: normalize))
        {
            LogWarn($"Транскрипт {Info.Id} не перенесён {dstRoot}: {error}");
            return false;
        }
        return true;
    }

    // Путь для сравнения «источник и приёмник — одна папка»: без хвостового разделителя
    // (пути приходят из разных источников — конфиг профилей, сборка песочницы).
    private static string TrimPath(string path) =>
        path.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);

    // Обратный перенос транскрипта в профиль исходного провайдера при restore после смены типа
    // поставщика (IsProviderSwitch). Финальный ответ хода CLI записал только в профиль ПОДМЕНЫ
    // (_profileRoot); restore вернёт Info.Provider в исходный — следующий ход на --resume из
    // исходного профиля не нашёл бы ответ модели. Копируем туда, где его ждёт resume. Провал
    // не роняет ход, но пишем Warning с обоими путями (иначе потеря памяти диалога останется
    // незамеченной). cwd — тот же, что у прямого переноса (TryMigrateTranscript). srcKey/dstKey —
    // ключи пары для решения о нормализации (инцидент 21.11): restore после подмены на другого
    // поставщика — тот же разрез, что у прямого переноса.
    private bool TryCopyTranscriptBack(string? dstRoot, string? srcKey, string? dstKey,
        bool preserveLongerDestination = true)
    {
        var normalize = _providers is null || !_providers.SameProviderKind(srcKey, dstKey);
        if (Info.ClaudeSessionId is null) return true;
        if (!_transcriptOnServer) return true;
        if (_profileRoot is null || dstRoot is null) return false;
        // Шаг цепочки мог остаться в ТОЙ ЖЕ подписке — возвращать транскрипт некуда, а копия
        // файла в себя же уходит в ретраи CopyFileShared до дедлайна (см. TryMigrateTranscript).
        if (string.Equals(TrimPath(_profileRoot), TrimPath(dstRoot), StringComparison.OrdinalIgnoreCase))
            return true;
        if (ResolveCwd() is not { } cwd)
        {
            LogWarn($"Обратный перенос транскрипта {Info.Id} не удался: папка вне монтирований песочницы (src={_profileRoot}, dst={dstRoot})");
            return false;
        }
        // preserveLongerDestination: не затираем более полную историю приёмника усечённым
        // источником (Minor 1). Skip (приёмник длиннее) возвращается как true, но с причиной в
        // error — логируем её как Warning, иначе потеря полной истории осталась бы незамеченной.
        // НО когда ход ПРОШЁЛ под подменой (caller передаёт preserve=false), источник = профиль
        // последней пары — там лежит СВЕЖИЙ ответ, которого у приёмника нет. «Приёмник длиннее»
        // здесь ложный сигнал (старая история + висящий turn без ответа), и preserve привело бы к
        // расхождению копий: на следующем ходе --resume из приёмника реплеит висящий turn = дубль
        // реакции (инцидент 2026-08-10, доп. №5). Поэтому успешный ход → перезапись (preserve=false).
        if (!TranscriptMigrator.TryMigrate(_profileRoot, dstRoot, cwd, Info.ClaudeSessionId, out var error,
                preserveLongerDestination: preserveLongerDestination, normalizeMcpBlocks: normalize))
        {
            LogWarn($"Обратный перенос транскрипта {Info.Id} не удался: src={_profileRoot}, dst={dstRoot}: {error}");
            return false;
        }
        if (error is not null)
            LogWarn($"Обратный перенос транскрипта {Info.Id}: src={_profileRoot}, dst={dstRoot}: {error}");
        return true;
    }

    // cwd хода для переноса транскрипта: хостовый для local, контейнерный — для песочницы
    // (CLI уплощает КОНТЕЙНЕРНЫЙ путь). null — папка вне монтирований песочницы.
    private string? ResolveCwd()
    {
        try { return _launcher is { IsSandboxed: true } ? _launcher.Paths.ToRuntime(_rootPath) : _rootPath; }
        catch (InvalidOperationException) { return null; }
    }

    // Применение выбранной пары: смена подписки двигает только Provider, смена провайдера —
    // и модель (эквивалент по слоту). Следующий ход пересоберёт env и процесс сам:
    // оверрайды подписки читаются из Info.Provider, модель — из Info.Model на каждый ход
    private void ApplyTarget(FallbackTarget next)
    {
        // Смена провайдера двигает и модель (эквивалент по слоту). Тихая ротация подписки модель
        // не трогает.
        if (next.IsProviderSwitch) { Info.Model = next.Model; }
        Info.Provider = next.Key;
        Info.UpdatedAt = DateTime.UtcNow;
        _profileRoot = next.ProfileRoot;
        // Персистентность подхватится ближайшим SaveSessions (статус хода меняется на
        // финале) — своего сохранения у адаптера нет, им владеет SessionManager
    }

    // Текущий ключ пары «где чат/ход живёт сейчас»: провайдер по модели (приоритет), затем
    // Provider сессии — тот же порядок, что у MigrateProviderAsync при вычислении currentKey.
    // model — модель ТЕКУЩЕЙ пары (Info.Model либо шаг цепочки, с которого стартовал ход);
    // выбирать подписку пула здесь запрещено (этим занят ProviderKeyFor для кандидатов).
    private string CurrentProviderKey(string? model)
    {
        var byModel = _providers?.ResolveByModel(
            string.IsNullOrWhiteSpace(model) ? null : model)?.Key;
        return byModel ?? (string.IsNullOrEmpty(Info.Provider)
            ? ClaudeSubscriptionPool.PrimaryKey : Info.Provider);
    }

    // Хостовый физический корень профиля CLI для ключа пары (источник/приёмник переноса).
    // Раскладка зеркалит сборку env хода (ClaudeSession + BuildCliEnv/BuildOAuthCliEnv)
    // и её перепись для песочницы (DockerProcessRunner.RewriteProfileEnv)
    private string? ResolveRootFor(string key)
    {
        if (_providers?.GetByKey(key) is not null)
            return SandboxAwareRoot(key, _providers.GetProfileDir(key));
        if (_pool.All.Any(s => s.Key == key && s.Enabled))
            return SandboxAwareRoot("sub-" + key, _providers?.GetProfileDir("sub-" + key));
        // Первичный аккаунт без записи пула (или запись без креденшалов) — ~/.claude
        return SandboxAwareRoot("default", _providers?.UserProfileDir);
    }

    // Local — как есть; container-пользователь — data/sandbox-profiles/{ownerId}/{папка}:
    // родитель выводится из корневого пути старта сессии (SessionManager.ConfigRootFor
    // уже разрешил раскладку песочницы для текущей подписки)
    private string? SandboxAwareRoot(string folder, string? localRoot)
    {
        if (_launcher is not { IsSandboxed: true }) return localRoot;
        if (_initialProfileRoot is null) return null;
        var parent = Path.GetDirectoryName(_initialProfileRoot.TrimEnd('\\', '/'));
        return string.IsNullOrEmpty(parent) ? null : Path.Combine(parent, folder);
    }

    // ── Журнал добавок: хелперы и стир-финализатор (W3-JOURNAL) ─────────────────────────

    private enum SteerFinalization { Completed, Failed, Rotated, Interrupted }

    // Точный путь транскрипта ТЕКУЩЕЙ пары: {profileRoot}/projects/<flat-cwd>/<csid>.jsonl —
    // TranscriptProbe.FindMainTranscriptExact. Никакого обхода AllowedRoots/чужих cwd: копия
    // того же csid в чужом профиле не говорит ничего о том, дошёл ли текст до ЭТОЙ сессии.
    // null — путь нерезолвим (нет профиля/csid, папка вне монтирований): доказательство
    // невозможно, всё на стороне Unproven (в сторону потери, не ложного «дошло»).
    private string? SteerProofPath()
    {
        if (Info.ClaudeSessionId is not { Length: > 0 } csid) return null;
        if (_profileRoot is not { Length: > 0 } root) return null;
        if (ResolveCwd() is not { } cwd) return null;
        return TranscriptProbe.FindMainTranscriptExact(root, cwd, csid);
    }

    // Снимок id, ещё не доказанных (Accepted/Carried) — под turn.Sync, тот же фильтр состояния,
    // что у MarkUnprovenDurable/BuildCarriedSuffix: снимок — только кандидаты на пробу,
    // терминальные записи (Durable/Restored/Lost/Cancelled) в него не попадают.
    private static List<string> UnprovenSteerIds(FallbackTurn turn) =>
        [.. turn.Steers.Where(s => s.State is SteerState.Accepted or SteerState.Carried).Select(s => s.SteerId)];

    // Перенос недоказанных добавок в текст следующей попытки: сначала batch-проба (P2) ТОЧНОГО
    // транскрипта текущей пары — ОДИН обратный проход на весь снимок id вместо чтения файла на
    // каждый id (профиль уже перенесён TryMigrateTranscript перед этим местом цикла): доказанная
    // форма есть → добавка дошла, Durable без переноса текста; нет → суффикс от ПЕРВОЙ
    // недоказанной в исходном порядке (записи становятся Carried). Файл — вне лока; переходы и
    // проверка ещё-допустимого состояния — под turn.Sync: опоздавший ответ пробы не reopened
    // запись, которую вердикт или «Стоп» закрыли пока читался файл. null — нести нечего
    // (или суффикс совпал бы с базовым текстом).
    private string? BuildCarriedSuffix(FallbackTurn turn, string baseText)
    {
        var proofPath = SteerProofPath();
        List<string> candidates;
        lock (turn.Sync) candidates = UnprovenSteerIds(turn);
        var proven = TranscriptProbe.FindSteerProofIds(proofPath, candidates);
        lock (turn.Sync)
        {
            if (proven.Count > 0) turn.MarkUnprovenDurable(id => proven.Contains(id));
            return turn.BuildCarriedSuffix(baseText);
        }
    }

    // Restore каждого недоказанного ровно один раз — финальная ветка (restore-половина
    // «суффикс XOR restore»; на пути ротации этот метод не вызывается никогда).
    // true (включая дедуп сервера — текст уже в очереди) → Restored; false или шва нет →
    // Lost (терминально): текст потерян честно. Отказ — enum, не исключение: исключение
    // финализации наружу не уходит. WARN — только когда попытка была (отказ шва или бросок);
    // WARN без попытки (шва нет — тесты/старый контракт) запрещён. Возврат: были ли потери.
    // Единая точка стир-restore перед терминалом каждого Fail*-финализатора: ошибка попытки
    // (смерть без primary, локальная причина, тупик) — тоже конец хода, и недоказанные добавки
    // обязаны доехать до следующего хода ДО терминала (текст ставится в Pending раньше, чем
    // очередь разберётся по result). Для хода без добавок — no-op: обычный путь не меняется.
    // Успешная ветка — в FinalizeWithSteersAsync: там restore часть решения об исходе.
    private async Task RestoreUnprovenBeforeTerminalAsync(FallbackTurn turn)
    {
        if (!turn.HasUnprovenSteers()) return;
        var lost = await RestoreUnprovenAsync(turn);
        if (lost) LogWarn($"Журнал: часть добавок потеряна к финалу хода (sid={Info.Id})");
        // B3 круг 4 (Minor 1): «Стоп» в await-окне restore break-ит цикл restore — записи
        // остаются Accepted без терминального учёта. У Fail*-финализатора вызывающего на
        // interrupted-пути нет: он сам терминал хода. Обёртка закрывает учёт сама: proof-сверка
        // может перевести часть в Durable, остальные — Cancelled; no-op, если цикл выше всё
        // закрыл переходами Restored/Lost.
        if (_userInterrupted) MarkUnprovenCancelled(turn);
    }

    // W5-BLOCKERS п.3: «Стоп» человека — терминальный учёт недоказанных добавок: состояние
    // Cancelled + событие метрики на каждый id; исход — в паспорте (SteersCancelled), отдельно
    // от Lost: отказа восстановления не было, и автоматического восстановления новым ходом
    // после «Стоп» нет по прежней семантике. Вызывается на каждом пути turnOutcome=interrupted.
    // Ревью W5-BLOCKERS (Minor 5): та же сверка с доказательством, что у BuildCarriedSuffix
    // (MarkUnprovenDurable ДО суффикса): uuid уже в точном транскрипте — доставка доказана,
    // запись Durable, а не Cancelled (доставленное уточнение не может числиться снятым «Стоп»).
    private void MarkUnprovenCancelled(FallbackTurn turn)
    {
        var proofPath = SteerProofPath();
        // Тот же порядок, что у суффикса (P2): снимок кандидатов под локом → batch-проба файла
        // вне лока → под тем же локом переходы, и только для id, ещё в допустимом состоянии:
        // опоздавшее доказательство не reopened то, что закрылось, пока читался файл.
        // proofPath null → доказанных нет, прежний путь.
        List<string> candidates;
        lock (turn.Sync) candidates = UnprovenSteerIds(turn);
        var proven = TranscriptProbe.FindSteerProofIds(proofPath, candidates);
        int n;
        lock (turn.Sync) n = turn.MarkUnprovenCancelled(id => proven.Contains(id));
        for (var i = 0; i < n; i++)
            ServerMetrics.RecordMidTurnSteer(ServerMetrics.MidTurnSteerOutcome.Cancelled);
        if (n > 0) LogInfo($"Журнал: {n} недоказанных добавок сняты «Стоп» (sid={Info.Id}) — терминальный Cancelled");
    }

    private async Task<bool> RestoreUnprovenAsync(FallbackTurn turn)
    {
        List<(string Id, string Text)> targets;
        lock (turn.Sync)
            targets = turn.Steers
                .Where(s => s.State is SteerState.Accepted or SteerState.Carried)
                .Select(s => (s.SteerId, s.Text))
                .ToList();

        var lost = false;
        foreach (var (id, text) in targets)
        {
            // B3 круг 4 (Minor 2): проверку ПЕРЕД колбэком не заводим — она недостижима:
            // «Стоп», известный ДО входа в restore-цикл, перехватывают проверки главного
            // цикла (у конца попытки, у классификации по InterruptedByUser, после await
            // resolve подмены, у resolve стир-ротации в FinalizeWithSteersAsync), и до restore
            // доходит только «Стоп», пришедший ВНУТРИ await-окна restore-колбэка. Его ловит
            // break ПОСЛЕ await: цикл завершается, следующая итерация не заводит НОВОЙ
            // доставки после известного «Стоп». In-flight колбэк (заведённый ДО «Стоп») не
            // отзывается: текст доедет в очередь, а запись закроется Cancelled обёрткой (пока
            // позднее доказательство не сделает её Durable) — пара «доедет + Cancelled»
            // признана осознанно (Minor 2, альтернатива «фиксировать решение»); переход
            // Restored/Lost in-flight записи не закрывается (круг 4, Blocker — существующий
            // тест фиксирует SteersRestored=0).
            var ok = false;
            if (_restoreSteer is not null)
            {
                try { ok = await _restoreSteer(text, id); }
                catch (Exception ex)
                {
                    LogWarn($"Журнал: RestoreSteer бросил исключение (sid={Info.Id}, steer={id}): {ex.Message}");
                    ok = false;
                }
            }
            // «Стоп» в await-окне restore-колбэка (B3 круг 4, Blocker): переход Restored/Lost
            // после остановки человека не заводится. Терминальный учёт Cancelled с proof-сверкой
            // делает вызывающий: главный цикл — на своих interrupted-путях
            // (InterruptedInAwaitWindow и др.); Fail*-финализаторы — обёртка
            // RestoreUnprovenBeforeTerminalAsync сразу после break (B3 круг 4, Minor 1: раньше
            // комментарий обещал учёт «от вызывающего», а Fail*-пути его не имели — записи
            // замирали в Accepted без терминального исхода). Отказ шва (ok=false) и после
            // «Стоп» не пропускается: WARN — факт отказа шва, не зависящий от «Стоп»; переход
            // Lost и его метрика — нет, учёт идёт Cancelled, а не Lost (B3 круг 4, Minor 4).
            if (_userInterrupted)
            {
                if (!ok && _restoreSteer is not null)
                    LogWarn($"Журнал: уточнение не возвращено в следующий ход (sid={Info.Id}, steer={id})");
                break;
            }
            var counted = false;
            lock (turn.Sync)
            {
                var r = turn.Steers.FirstOrDefault(s => s.SteerId == id);
                if (r is not null && r.State is SteerState.Accepted or SteerState.Carried)
                {
                    r.State = ok ? SteerState.Restored : SteerState.Lost;
                    counted = true;
                }
            }
            // W4-DOCS: restored/lost — по переходу состояния после ответа RestoreSteer:
            // true (в т.ч. серверный дедуп/no-op) → restored; false, шва нет или исключение
            // шва → lost. AlreadyDurable (поздний вердик доказал id) перехода не даёт и не
            // считается. Это единственная точка restored/lost в продукте: ни ClaudeSession,
            // ни PendingQueueService второй не заводят (п. 9).
            if (counted)
                ServerMetrics.RecordMidTurnSteer(ok
                    ? ServerMetrics.MidTurnSteerOutcome.Restored
                    : ServerMetrics.MidTurnSteerOutcome.Lost);
            if (!ok && _restoreSteer is not null)
                LogWarn($"Журнал: уточнение не возвращено в следующий ход (sid={Info.Id}, steer={id})");
            lost |= !ok;
        }
        return lost;
    }

    // Один агрегированный ResultMessage: primary + хвост. UsageInfo/TotalCostUsd/DurationMs/
    // NumTurns/DurationApiMs — null-safe сумма (хвостовой расход реален и не отбрасывается,
    // даже когда доставка не доказана). ContextTokens/UsageModel/upstream — из последнего
    // фактического результата (хвоста) с фолбэком на primary. Subtype/ApiErrorStatus —
    // первичные: хвост не маскирует ошибку primary. Хвост не умножается на число id: он один
    // на попытку. primary без хвоста — как есть (обычный исход).
    private static ResultMessage AggregateWithTail(ResultMessage? primary, SteerTailResult? tail)
    {
        // Факты движка (H5B): фолбек оборачивает ТОЛЬКО эталон claude-code (пилоты без
        // фолбэка и без Claude-JSONL — H2C), поэтому синтезируемые ветки несут ключ
        // эталона, а агрегат наследует факты primary (хвост уточнения их не меняет).
        if (primary is null)
            return tail is null
                ? new ResultMessage("error", 0, 0, null, null,
                    HarnessKey: HarnessContract.ClaudeCode, ContractVersion: HarnessContract.Version)
                : new ResultMessage(tail.Subtype, tail.DurationMs, tail.NumTurns, tail.Usage,
                    tail.TotalCostUsd, tail.ApiErrorStatus, null, tail.ContextTokens, tail.UsageModel,
                    tail.DurationApiMs, null, tail.UpstreamProvider, tail.UpstreamModel,
                    HarnessKey: HarnessContract.ClaudeCode, ContractVersion: HarnessContract.Version);
        if (tail is null) return primary;
        return new ResultMessage(
            primary.Subtype,
            primary.DurationMs + tail.DurationMs,
            primary.NumTurns + tail.NumTurns,
            AddUsage(primary.Usage, tail.Usage),
            AddCost(primary.TotalCostUsd, tail.TotalCostUsd),
            primary.ApiErrorStatus,
            primary.PermissionDenials,
            tail.ContextTokens ?? primary.ContextTokens,
            tail.UsageModel ?? primary.UsageModel,
            AddApiMs(primary.DurationApiMs, tail.DurationApiMs),
            primary.PromptCache,
            tail.UpstreamProvider ?? primary.UpstreamProvider,
            tail.UpstreamModel ?? primary.UpstreamModel,
            HarnessKey: primary.HarnessKey ?? HarnessContract.ClaudeCode,
            ContractVersion: primary.ContractVersion ?? HarnessContract.Version);
    }

    private static UsageInfo? AddUsage(UsageInfo? a, UsageInfo? b)
    {
        if (a is null) return b;
        if (b is null) return a;
        return new UsageInfo(a.InputTokens + b.InputTokens, a.OutputTokens + b.OutputTokens,
            a.CacheReadTokens + b.CacheReadTokens, a.CacheCreationTokens + b.CacheCreationTokens);
    }

    private static double? AddCost(double? a, double? b) => a is null ? b : a.Value + (b ?? 0);

    private static long? AddApiMs(long? a, long? b) => a is null ? b : a.Value + (b ?? 0);

    // Сумма двух готовых ResultMessage (состав накопителя Unemitted): те же null-safe поля,
    // что у AggregateWithTail. Subtype/ApiErrorStatus/фолбэк-поля — от a: сумма остаётся
    // «расходной частью», исход называет финальный result.
    private static ResultMessage SumResults(ResultMessage a, ResultMessage b) => new(
        a.Subtype,
        a.DurationMs + b.DurationMs,
        a.NumTurns + b.NumTurns,
        AddUsage(a.Usage, b.Usage),
        AddCost(a.TotalCostUsd, b.TotalCostUsd),
        a.ApiErrorStatus ?? b.ApiErrorStatus,
        a.PermissionDenials ?? b.PermissionDenials,
        b.ContextTokens ?? a.ContextTokens,
        b.UsageModel ?? a.UsageModel,
        AddApiMs(a.DurationApiMs, b.DurationApiMs),
        a.PromptCache ?? b.PromptCache,
        b.UpstreamProvider ?? a.UpstreamProvider,
        b.UpstreamModel ?? a.UpstreamModel);

    // W5-BLOCKERS п.2: в_final внешнего result хода складывается невыпущенный расход —
    // накопитель ротированных попыток (turn.Unemitted) и хвост текущей попытки (tail, его
    // own-агрегация через AggregateWithTail(null, tail)). Исход final'а (Subtype,
    // ApiErrorStatus) не трогается: чужой расход не маскирует отказ. Пусто — тот же final.
    private static ResultMessage WithUnemittedCost(ResultMessage final, ResultMessage? unemitted, SteerTailResult? tail)
    {
        if (unemitted is null && tail is null) return final;
        ResultMessage extra;
        if (tail is null) extra = unemitted!;
        else
        {
            var tailPart = AggregateWithTail(null, tail);
            extra = unemitted is null ? tailPart : SumResults(unemitted, tailPart);
        }
        return SumResults(final, extra) with { Subtype = final.Subtype, ApiErrorStatus = final.ApiErrorStatus };
    }

    // Чтение невыпущенного расхода для финализаторов — под turn.Sync: поздний вердикт ещё
    // может дописать SteerTail после того, как held уже скопирован.
    private static (ResultMessage? Unemitted, SteerTailResult? Tail) UnemittedOf(FallbackTurn turn)
    {
        lock (turn.Sync) return (turn.Unemitted, turn.SteerTail);
    }

    // Счётчики журнала для паспорта: уникальные id по состояниям. SteersReplayed — все
    // когда-либо Carried (переживает переход в Restored/Lost через EverCarried), а не только
    // текущие Carried: «сколько добавок доезжали текстом попытки» — вопрос на весь ход.
    private static (int Accepted, int Replayed, int Restored, int Lost, int Cancelled) CountSteers(FallbackTurn turn)
    {
        lock (turn.Sync)
        {
            return (
                turn.Steers.Count,
                turn.Steers.Count(s => s.EverCarried),
                turn.Steers.Count(s => s.State == SteerState.Restored),
                turn.Steers.Count(s => s.State == SteerState.Lost),
                turn.Steers.Count(s => s.State == SteerState.Cancelled));
        }
    }

    /// <summary>
    /// Стир-осведомлённая финализация успешного primary (ветки (а)/(б)/(в) контракта).
    /// Вызывается только при непустом журнале: ход без добавок финалируется обычным немедленным
    /// SettleAsync (обычный ход не задерживается). Решения — под turn.Sync; файловые проверки,
    /// await RestoreSteer и downstream — вне лока, после ожидания состояние перечитывается.
    ///   (б) есть недоказанные и ротация возможна → следующая попытка несёт тексты суффиксом;
    ///       primary не выпускается (его снимает следующий BeginAttempt), restore не зовётся;
    ///   (а) всё доказано → наружу один агрегированный primary+tail;
    ///   (в) ротации нет → сначала restore каждого недоказанного ровно один раз, затем один
    ///       терминал: без потерь — агрегированный success, с потерями — error.
    /// </summary>
    // chainIndex возвращается обновлённым: async-метод не может иметь ref-параметр (CS1988),
    // а сдвиг цепочки при ротации обязан доехать до цикла.
    private async Task<(SteerFinalization Outcome, int ChainIndex, FallbackTarget? Next)> FinalizeWithSteersAsync(FallbackTurn turn,
        HashSet<(string Model, string Key, ClaudeSubRoute Route)> attempted, int substitutions,
        AttemptEnd end, string currentModel, string currentKey, ClaudeSubRoute currentRoute,
        IReadOnlyList<string> chain, int chainIndex)
    {
        bool unproven;
        lock (turn.Sync) unproven = turn.HasUnprovenSteers();

        // (б) Ротация при недоказанных: причина — недоказанная добавка, а не ошибка доставки
        // (класс None: фильтр ёмкости по нему не работает, остальной отбор обычный — пул,
        // цепочка). Потолок подмен тот же: стир-ротация тратит его как обычная подмена.
        if (unproven && substitutions < EffectiveMaxSubstitutions())
        {
            var ci = chainIndex;
            (var next, ci) = await ResolveNextTargetAsync(FallbackErrorClass.None, end, attempted, currentModel,
                currentKey, currentRoute, chain, ci, ContextEstimate());
            // Проверка ПОСЛЕ await-окна resolve (круг 3, Blocker 1): «Стоп», пришедший пока
            // поисковый цикл висел в пробе StepLocalDownAsync, возвращает resolve (null, chainIndex) —
            // это НЕ «кандидатов нет»: без проверки ход ушёл бы в ветку (в) — рестор недоказанных
            // добавок в очередь и Completed → success. Честное прерывание: учёт отмены и терминал
            // выпускает вызывающая сторона (аналог проверки после resolve в цикле подмены).
            if (_userInterrupted) return (SteerFinalization.Interrupted, ci, null);
            if (next is not null)
            {
                // Расход этой попытки не будет выпущен (следующий BeginAttempt обнуляет
                // PrimaryResult/SteerTail) — он идёт в накопитель и доедет до внешнего result
                // хода (W5-BLOCKERS п.2).
                lock (turn.Sync) turn.NoteUnemitted(turn.PrimaryResult, turn.SteerTail);
                ApplyTarget(next);
                if (next.Label is not null)
                    await _downstream(new ProviderSwitchedMessage(next.Key, next.Model, next.Label,
                        Auto: true, Reason: TurnErrorClassifier.WireName(FallbackErrorClass.ModelNoAccess)));
                LogInfo($"Журнал: ротация с недоказанными добавками (sid={Info.Id}) → "
                        + $"«{KeyLabel(next.Key)}» / «{next.Model ?? currentModel}»; суффикс следующей попытки вместо restore");
                return (SteerFinalization.Rotated, ci, next);
            }
        }

        // (а)/(в): ход завершается. Restore — ДО терминала: текст стоит в Pending раньше, чем
        // SessionManager разберёт очередь по result. После ожидания состояние журнала
        // перечитывается (оно под turn.Sync).
        var lost = unproven && await RestoreUnprovenAsync(turn);

        // «Стоп» пришёл в await-окно restore (B3 круг 4, Blocker): нейтральный финал — тот же
        // учёт, что у Interrupted-пути у вызывающего (отмена недоказанных стиров, SettleAsync
        // выпускает задержанный терминал). Ни агрегированный result наружу, ни Completed.
        if (_userInterrupted) return (SteerFinalization.Interrupted, chainIndex, null);

        List<ServerMessage> held;
        lock (turn.Sync)
        {
            var primary = turn.PrimaryResult
                ?? turn.Held.OfType<ResultMessage>().FirstOrDefault()
                ?? end.Result;
            var aggregated = AggregateWithTail(primary, turn.SteerTail);
            if (lost)
            {
                // Часть добавок честно потеряна (restore отказал или шва нет): ход не может
                // выглядеть полностью успешным — хотя ответ модели реален, его агрегируют и
                // выпускают (терминал ровно один), а потеря названа в логе и в паспорте
                // (SteersLost).
                aggregated = aggregated with { Subtype = "error" };
            }
            // Расход ротированных попыток (если они были) доезжает до единственного внешнего
            // result (W5-BLOCKERS п.2): без этого он терялся — LastCostState уже сдвинут.
            aggregated = WithUnemittedCost(aggregated, turn.Unemitted, null);
            // Единственный терминал: задержанные сообщения попытки (кроме их Result'ов) идут
            // за агрегированным result — тот же порядок, что у SettleAsync/Fail* финалов.
            held = [aggregated, .. turn.Held.Where(m => m is not ResultMessage)];
            turn.Held.Clear();
            turn.Settled = true;
        }
        foreach (var m in held) await _downstream(m);
        return (lost ? SteerFinalization.Failed : SteerFinalization.Completed, chainIndex, null);
    }

    // Финал ошибки, когда запасных вариантов не нашлось с первой попытки (нет пула и цепочки —
    // одиночная подписка/провайдер): задержанный result уходит как error, а не как есть. Иначе
    // провал маскируется finished: CLI при API-ошибке отдаёт subtype=success + is_error, и
    // SessionManager по нему ставил Active (исходная половина P29). Причину ход не состоялся —
    // выпускаем сами: задержанный ErrorMessage(ExpectResultFollows) идёт ПЕРЕД result.
    // Используется только когда attempted.Count == 1: перепробованы несколько пар → FailExhausted
    // (там список попыток и общий текст «ни одна не ответила»). Usage/cost сохраняем из реального
    // result — отказный запрос мог потратить токены (биллинг).
    private async Task FailClosedAsync(FallbackTurn turn, AttemptEnd end)
    {
        await RestoreUnprovenBeforeTerminalAsync(turn);
        List<ServerMessage> held;
        lock (turn.Sync)
        {
            held = [.. turn.Held];
            turn.Held.Clear();
            turn.Settled = true;
        }
        var orig = held.OfType<ResultMessage>().FirstOrDefault();
        var result = orig is { Subtype: "error" }
            ? orig
            : new ResultMessage("error", orig?.DurationMs ?? 0, orig?.NumTurns ?? 0,
                orig?.Usage, orig?.TotalCostUsd,
                ApiErrorStatus: orig?.ApiErrorStatus ?? end.Result?.ApiErrorStatus);
        // W5-BLOCKERS п.2: хвост этой попытки и расход ротированных — реальный, он сдвинул
        // cost-state и нигде больше не учтётся: складывается в единственный внешний result.
        var (unemitted, tail) = UnemittedOf(turn);
        result = WithUnemittedCost(result, unemitted, tail);
        // Ход реально не состоялся — задержанную ошибку показываем, и строго ПЕРЕД финальным
        // result. Порядок инвариантен: SessionManager по паре ErrorMessage{ExpectResultFollows}
        // → ResultMessage разбирает конец хода ровно один раз (SessionEntry.SkipNextTeamTurnEnd
        // выставляется ошибкой и гасится спаренным result). Тот же порядок был и раньше, когда
        // ошибка уходила downstream в момент получения.
        // ТРЕБОВАНИЕ К СЛЕДУЮЩЕЙ ПОД-ЗАДАЧЕ (SessionManager, его тут не правим): парная логика
        // остаётся корректной — при подмене НИ ошибка, НИ result попытки downstream не идут,
        // так что флаг не выставляется и не остаётся висеть.
        // Маркер «остановлен сервером» (класс None) снимаем из Details: он нужен только
        // классификатору, в ленту человек его читать не должен.
        foreach (var m in held.OfType<ErrorMessage>().Where(e => e.ExpectResultFollows))
            await _downstream(StripStoppedByServerMarker(m));
        await _downstream(result);
        foreach (var m in held.Where(m => m is not ResultMessage and not ErrorMessage { ExpectResultFollows: true }))
            await _downstream(m is ErrorMessage em ? StripStoppedByServerMarker(em) : m);
    }

    /// <summary>
    /// Финал «локальный эндпоинт не отвечает»: pre-flight проба LocalEndpointProbe сняла
    /// состояние ДО первой попытки, поэтому перебирать цепочку не идём — сосед-облако всё
    /// равно не починит мёртвый llama.cpp/vLLM. Без кулдауна провайдера: проба сама сказала
    /// состояние эндпоинта, помечать нечего. Человек читает «локальная модель не запущена» —
    /// это указывает на конкретное действие (поднять движок), а не на «сервис не отвечает»,
    /// что толкало бы менять модель.
    /// </summary>
    private async Task FailLocalDownAsync(FallbackTurn turn, AttemptEnd end)
    {
        await RestoreUnprovenBeforeTerminalAsync(turn);
        List<ServerMessage> held;
        lock (turn.Sync)
        {
            held = [.. turn.Held];
            turn.Held.Clear();
            turn.Settled = true;
        }

        var raw = end.ErrorText ?? HeldErrorDetails(held);
        await _downstream(new ErrorMessage(TurnFailureText.LocalModelDown, ExpectResultFollows: true, Details: raw));

        var orig = held.OfType<ResultMessage>().FirstOrDefault();
        var failed = orig is { Subtype: "error" }
            ? orig
            : new ResultMessage("error", orig?.DurationMs ?? 0, orig?.NumTurns ?? 0,
                orig?.Usage, orig?.TotalCostUsd,
                ApiErrorStatus: orig?.ApiErrorStatus ?? end.Result?.ApiErrorStatus);
        // W5-BLOCKERS п.2: хвост этой попытки и расход ротированных — реальный, он сдвинул
        // cost-state и нигде больше не учтётся: складывается в единственный внешний result.
        var (unemitted, tail) = UnemittedOf(turn);
        await _downstream(WithUnemittedCost(failed, unemitted, tail));
        foreach (var m in held.Where(m => m is not ResultMessage and not ErrorMessage))
            await _downstream(m);
    }

    // Строка ожидания одной попытки: 0 — не показана, 1 — показана, 2 — снята (поздние сдвиги глотаем).
    // Проверка состояния и постановка события в downstream идут под одним локом, иначе
    // отложенный сдвиг позиции мог бы вклиниться после снятия и воскресить строку навсегда.
    private sealed class LocalWaitLine
    {
        public readonly object Sync = new();
        public int State;
    }

    private void ShowLocalWait(LocalWaitLine line, int pos, int active, int limit)
    {
        lock (line.Sync)
        {
            if (line.State == 2) return;
            line.State = 1;
            _ = SafeDownstreamAsync(new LocalTurnQueueMessage(pos, active, limit));
        }
    }

    // Снять строку ожидания (Position = 0), если она была показана; идемпотентно.
    private Task ClearLocalWaitAsync(LocalWaitLine line)
    {
        lock (line.Sync)
        {
            var shown = line.State == 1;
            line.State = 2;
            return shown ? SafeDownstreamAsync(new LocalTurnQueueMessage(0, 0, 0)) : Task.CompletedTask;
        }
    }

    // Информационное событие не должно ронять ход: сбой доставки глотаем.
    private async Task SafeDownstreamAsync(ServerMessage m)
    {
        try { await _downstream(m); }
        catch { /* строка ожидания — подсказка, а не часть контракта хода */ }
    }

    // Финал «локальный движок занят»: гейт допуска не пустил ход. Форма как у FailLocalDownAsync,
    // но без кулдауна провайдера и без шагов цепочки — движок жив, он просто загружен.
    // Финал «локальные модели на паузе»: форма как у FailLocalBusyAsync — без кулдауна и шагов
    // цепочки, ход не запускался, повтор безопасен.
    private async Task FailLocalPausedAsync(FallbackTurn turn)
    {
        await RestoreUnprovenBeforeTerminalAsync(turn);
        List<ServerMessage> held;
        lock (turn.Sync)
        {
            held = [.. turn.Held];
            turn.Held.Clear();
            turn.Settled = true;
        }

        await _downstream(new ErrorMessage(TurnFailureText.LocalModelsPaused, ExpectResultFollows: true));
        // W5-BLOCKERS п.2: ход мог дойти до этого гейта после стир-ротации на локальную пару —
        // её расход уже сдвинул cost-state и учтётся только здесь.
        var (unemitted, tail) = UnemittedOf(turn);
        await _downstream(WithUnemittedCost(new ResultMessage("error", 0, 0, null, null), unemitted, tail));
        foreach (var m in held.Where(m => m is not ResultMessage and not ErrorMessage))
            await _downstream(m);
    }

    // Финал «провайдер запрещён в локальном проекте» (B2): запрет — настройка
    // (LlmProviders:<key>:HiddenInLocalProjects), а не наблюдение доставки: кулдауна нет,
    // шаг цепочки не тратится, в ProviderHealthRegistry не пишем. Форма как у FailLocalPausedAsync
    // — ход не запускался, повтор безопасен (когда человек снимет запрет или выберет
    // разрешённую модель). Срабатывает, когда запрещённой стартовой паре нет куда пойти:
    // разрешённого шага цепочки нет либо перенос транскрипта к нему сорвался (fail-closed).
    private async Task FailProviderForbiddenAsync(FallbackTurn turn)
    {
        await RestoreUnprovenBeforeTerminalAsync(turn);
        List<ServerMessage> held;
        lock (turn.Sync)
        {
            held = [.. turn.Held];
            turn.Held.Clear();
            turn.Settled = true;
        }

        await _downstream(new ErrorMessage(TurnFailureText.ProviderForbiddenInProject, ExpectResultFollows: true));
        // W5-BLOCKERS п.2 — см. FailLocalPausedAsync: невыпущенный расход стир-ротации
        // учитывается единственным терминалом этого хода.
        var (unemitted, tail) = UnemittedOf(turn);
        await _downstream(WithUnemittedCost(new ResultMessage("error", 0, 0, null, null), unemitted, tail));
        foreach (var m in held.Where(m => m is not ResultMessage and not ErrorMessage))
            await _downstream(m);
    }

    private async Task FailLocalBusyAsync(FallbackTurn turn, int running, LocalTurnRefusal refusal)
    {
        await RestoreUnprovenBeforeTerminalAsync(turn);
        List<ServerMessage> held;
        lock (turn.Sync)
        {
            held = [.. turn.Held];
            turn.Held.Clear();
            turn.Settled = true;
        }

        await _downstream(new ErrorMessage(TurnFailureText.LocalEngineBusy(running, refusal), ExpectResultFollows: true));
        // W5-BLOCKERS п.2: тот же случай, что у LocalModelsPaused: ротация на локальную пару
        // могла предшествовать этому гейту — её невыпущенный расход учитывается здесь.
        var (unemitted, tail) = UnemittedOf(turn);
        await _downstream(WithUnemittedCost(new ResultMessage("error", 0, 0, null, null), unemitted, tail));
        foreach (var m in held.Where(m => m is not ResultMessage and not ErrorMessage))
            await _downstream(m);
    }

    /// <summary>
    /// Финал «окно 1M недоступно»: суффикс [1m] тир-алиаса запрошен, но живых подписок с
    /// доступом к окну нет. По образцу FailLocalDownAsync/EgressDown: человек читает про окно,
    /// а не про «сервис не отвечает» (иначе он пошёл бы менять модель — не поможет, окно 1M
    /// есть не на всех подписках). Ход ещё не стартовал (pre-flight), подменять/кулдаунить нечего.
    /// </summary>
    private async Task FailWindow1MUnavailableAsync(FallbackTurn turn)
    {
        await RestoreUnprovenBeforeTerminalAsync(turn);
        List<ServerMessage> held;
        lock (turn.Sync)
        {
            held = [.. turn.Held];
            turn.Held.Clear();
            turn.Settled = true;
        }

        await _downstream(new ErrorMessage(TurnFailureText.Window1MUnavailable, ExpectResultFollows: true, Action: "window-1m-drop"));

        var orig = held.OfType<ResultMessage>().FirstOrDefault();
        var failed = orig is { Subtype: "error" }
            ? orig
            : new ResultMessage("error", orig?.DurationMs ?? 0, orig?.NumTurns ?? 0,
                orig?.Usage, orig?.TotalCostUsd);
        // W5-BLOCKERS п.2: тот же складываемый невыпущенный расход, что у остальных Fail*-финалов.
        var (unemitted, tail) = UnemittedOf(turn);
        await _downstream(WithUnemittedCost(failed, unemitted, tail));
        foreach (var m in held.Where(m => m is not ResultMessage and not ErrorMessage))
            await _downstream(m);
    }

    /// <summary>
    /// Финал «промпт хода превысил лимит командной строки»: Process.Start не сработал
    /// (Win32:206 ERROR_FILENAME_EXCED_RANGE) — итоговая длина аргументов перевалила
    /// лимит Windows 32 767. По образцу FailEgressAsync/LocalModelDown: человеку
    /// показывается осмысленный текст про размер промпта, а не «сервис не отвечает»,
    /// иначе пользователь пошёл бы менять модель. Сменить пару бесполезно — длина
    /// промпта от выбора пары не зависит, и попытка N+1 упадёт так же.
    /// attempts остаётся 1, substitutions не растёт (фолбэк не запускается).
    /// Тот же финал у гибели процесса от сигнала ОС (ProcessKilled): отличается лишь текст.
    /// </summary>
    private async Task FailLocalCauseAsync(FallbackTurn turn, AttemptEnd end, string humanText)
    {
        await RestoreUnprovenBeforeTerminalAsync(turn);
        List<ServerMessage> held;
        lock (turn.Sync)
        {
            held = [.. turn.Held];
            turn.Held.Clear();
            turn.Settled = true;
        }

        // Сырой текст ошибки — в Details, но без технических маркеров "[Win32:NNN]" /
        // "[Process:killed]" / "[Local:file-missing]" / "[Isolation:slice-frozen]": человек
        // видит их в «Подробности» маркера ошибки, и маркеры ему незачем (они нужны только
        // классификатору). Сам маркер НЕ теряем — классификатор уже отработал; здесь просто
        // снимаем префикс из видимого текста. Осмысленная формулировка — humanText в Text
        // (PromptOverflow / ProcessKilled / LocalFileMissing / SliceFrozen).
        var raw = StripSliceFrozenMarker(StripLocalFileMissingMarker(
            StripProcessKilledMarker(StripWin32Marker(end.ErrorText ?? HeldErrorDetails(held)))));
        await _downstream(new ErrorMessage(humanText,
            ExpectResultFollows: true, Details: raw));

        // Финальный result — ошибочный: ход не состоялся, и статус чата обязан это показать
        // (иначе провал маскируется штатным finished — та же половина P29, что у FailClosed).
        var orig = held.OfType<ResultMessage>().FirstOrDefault();
        var failed = orig is { Subtype: "error" }
            ? orig
            : new ResultMessage("error", orig?.DurationMs ?? 0, orig?.NumTurns ?? 0,
                orig?.Usage, orig?.TotalCostUsd,
                ApiErrorStatus: orig?.ApiErrorStatus ?? end.Result?.ApiErrorStatus);
        // W5-BLOCKERS п.2: хвост этой попытки и расход ротированных — реальный, он сдвинул
        // cost-state и нигде больше не учтётся: складывается в единственный внешний result.
        var (unemitted, tail) = UnemittedOf(turn);
        await _downstream(WithUnemittedCost(failed, unemitted, tail));
        foreach (var m in held.Where(m => m is not ResultMessage and not ErrorMessage))
            await _downstream(m);
    }

    /// <summary>
    /// Финал «канала наружу нет»: повтор не помог, а перебирать цепочку бессмысленно — её шаги
    /// ведут через тот же прокси. Человек читает про сеть, а не про «сервис не отвечает»: второе
    /// толкает его менять модель, чего делать как раз не надо. Сырой текст CLI уезжает в Details.
    /// </summary>
    private async Task FailEgressAsync(FallbackTurn turn, AttemptEnd end)
    {
        await RestoreUnprovenBeforeTerminalAsync(turn);
        List<ServerMessage> held;
        lock (turn.Sync)
        {
            held = [.. turn.Held];
            turn.Held.Clear();
            turn.Settled = true;
        }

        // ExpectResultFollows: true — не украшение, а часть контракта конца хода: по этой паре
        // «ошибка → result» SessionManager взводит SkipNextTeamTurnEnd и разбирает конец хода
        // штаба РОВНО ОДИН раз. Без флага командный чат получил бы две карточки эскалации и два
        // push'а на один ход — тот самый дефект, ради которого флаг и заводился.
        var raw = end.ErrorText ?? HeldErrorDetails(held);
        await _downstream(new ErrorMessage(TurnFailureText.EgressDown, ExpectResultFollows: true, Details: raw));

        // Финальный result — ошибочный: ход не состоялся, и статус чата обязан это показать
        // (иначе провал маскируется штатным finished — та же половина P29, что у FailClosed).
        var orig = held.OfType<ResultMessage>().FirstOrDefault();
        var failed = orig is { Subtype: "error" }
            ? orig
            : new ResultMessage("error", orig?.DurationMs ?? 0, orig?.NumTurns ?? 0,
                orig?.Usage, orig?.TotalCostUsd,
                ApiErrorStatus: orig?.ApiErrorStatus ?? end.Result?.ApiErrorStatus);
        // W5-BLOCKERS п.2: хвост этой попытки и расход ротированных — реальный, он сдвинул
        // cost-state и нигде больше не учтётся: складывается в единственный внешний result.
        var (unemitted, tail) = UnemittedOf(turn);
        await _downstream(WithUnemittedCost(failed, unemitted, tail));
        // Ошибку попытки уже заменили своей — наружу идёт только прочее (exited и т.п.)
        foreach (var m in held.Where(m => m is not ResultMessage and not ErrorMessage))
            await _downstream(m);
    }

    // Финал при исчерпании цепочки: человекочитаемый текст в ленту, финальный result —
    // ошибочный (у задачи исполнителя существующий путь пометит сбой и уведомит
    // постановщика; в исходный статус задача не возвращается). Счётчик подмен, потолок,
    // модель/ключ и текст последней ошибки — в LogInfo для разбора, человеку они не нужны.
    private async Task FailExhaustedAsync(FallbackTurn turn, IReadOnlyList<AttemptTrace> trace,
        int substitutions, AttemptEnd lastEnd)
    {
        await RestoreUnprovenBeforeTerminalAsync(turn);
        // Переполнение контекста: перепробованы все шаги цепочки, и ни одна модель не вместила
        // текущий разговор. Текст — про окно и действия (/compact / смена модели), а не общая
        // «модели не ответили»: причина иная (контекст слишком велик, а не эндпоинты лежат).
        // Формулировка согласована с продуктовым аналитиком (Софья): честнее «ни одна из
        // доступных моделей не смогла», т.к. фолбэк мог пройти через 2–3 модели до отказа.
        // Задержанные терминалы забираем СРАЗУ: подмены за последней попыткой не последовало,
        // исход хода решён — и её ошибка (если была) уходит в ленту перед итоговым текстом,
        // сохраняя хронологию «причина → вердикт → result».
        List<ServerMessage> held;
        lock (turn.Sync)
        {
            held = [.. turn.Held];
            turn.Held.Clear();
            turn.Settled = true;
        }
        foreach (var m in held.OfType<ErrorMessage>().Where(e => e.ExpectResultFollows))
            await _downstream(m);

        var overflow = trace.Count > 0 && trace[^1].Class == FallbackErrorClass.ContextOverflow;
        if (overflow)
        {
            // ExpectResultFollows: true — за этим сообщением БЕЗУСЛОВНО идёт финальный result
            // ниже; без флага SkipNextTeamTurnEnd в SessionManager не взводится, и парный
            // result разбирает конец хода штабом второй раз (дефект be684c7b).
            await _downstream(new ErrorMessage(
                "Разговор слишком велик — ни одна из доступных моделей не смогла его обработать.\n\n"
                + "Сожмите контекст командой /compact или выберите модель с бóльшим окном в настройках чата.",
                ExpectResultFollows: true));
        }
        else
        {
            // Три блока: заголовок, по строке на попытку (поставщик и причина), подсказка.
            // Блоки разделены пустой строкой, строки попыток — \n: ChatItemView рендерит
            // переносы в error-сообщениях (white-space: pre-wrap), так что обходной
            // разделитель « · » больше не нужен. Служебные термины и ключи сюда не попадают.
            var attempts = string.Join("\n", trace.Select(t => $"{ProviderLabel(t.Key)} — {UserClassLabel(t.Class)}"));
            // ExpectResultFollows: true по той же причине, что в ветке overflow — за этой ошибкой
            // сразу идёт result в конце метода (дефект be684c7b).
            await _downstream(new ErrorMessage(
                "Ни одна из доступных моделей не ответила.\n\n"
                + attempts + "\n\n"
                + "Попробуйте позже или выберите другую модель в настройках чата.",
                ExpectResultFollows: true));
        }

        var reason = string.IsNullOrEmpty(lastEnd.Result?.ApiErrorStatus)
            ? lastEnd.ErrorText ?? "поток прерван"
            : lastEnd.Result!.ApiErrorStatus!;
        LogInfo($"Исчерпание фолбэка: подмен {substitutions}, потолок {EffectiveMaxSubstitutions()}. "
            + $"Пары: {string.Join("; ", trace.Select(t => TraceLine(t.Model, t.Key, t.Class)))}. "
            + $"Последняя ошибка: {Truncate(reason, 300)}");

        // Реальный result последней попытки со subtype=error выпускаем как есть;
        // success-с-API-ошибкой заменяем ошибочным — иначе сбой выглядел бы успехом
        var result = held.OfType<ResultMessage>().FirstOrDefault(r => r.Subtype == "error")
            ?? new ResultMessage("error", 0, 0, null, null, ApiErrorStatus: lastEnd.Result?.ApiErrorStatus);
        // W5-BLOCKERS п.2: расход ротированных стир-попыток и хвост последней — нигде больше
        // не учтётся (исчерпание — последний финал), складывается в этот единственный result.
        var (unemitted, tail) = UnemittedOf(turn);
        await _downstream(WithUnemittedCost(result, unemitted, tail));
        // Ошибки попытки уже ушли выше — здесь только остальные терминалы (exited и т.п.)
        foreach (var m in held.Where(m => m is not ResultMessage and not ErrorMessage { ExpectResultFollows: true }))
            await _downstream(m);
    }

    // Финал без подмены (успех / неизвестная ошибка / interrupt): задержанные
    // терминальные сообщения попытки уходят наружу как есть
    private async Task SettleAsync(FallbackTurn turn)
    {
        List<ServerMessage> held;
        lock (turn.Sync)
        {
            held = [.. turn.Held];
            turn.Held.Clear();
            turn.Settled = true;
        }
        // Ревью W5-BLOCKERS (Minor 4): расход сгоревших стир-ротаций на пути «Стоп».
        // После ротации Unemitted держит расход предыдущих попыток, а LastCostState уже
        // сдвинут — не сложить его в единственный внешний result — ход недосчитан.
        // Та же сумма, что в Fail*: исход (subtype) задержанного result не трогается;
        // обычный успех без журнала (Unemitted/tail пустые) проходит как есть; в held нет
        // result («Стоп» без терминала) — складывать не во что, протокол пути не меняется.
        var (unemitted, tail) = UnemittedOf(turn);
        foreach (var m in held)
            await _downstream(m is ResultMessage r ? WithUnemittedCost(r, unemitted, tail) : m);
    }

    private async Task ForwardThenAsync(ServerMessage msg, Action after)
    {
        await _downstream(msg);
        after();
    }

    private static string TraceLine(string model, string key, FallbackErrorClass cls) =>
        $"{(string.IsNullOrEmpty(model) ? "модель по умолчанию" : $"модель «{model}»")} × «{KeyLabel(key)}» — {ClassLabel(cls)}";

    // Технические метки классов — в лог (для разбора), не в ленту. С человеческими
    // формулировками для пользователя см. UserClassLabel.
    private static string ClassLabel(FallbackErrorClass cls) => cls switch
    {
        FallbackErrorClass.RateLimit => "лимит запросов",
        FallbackErrorClass.UsageLimit => "лимит использования",
        FallbackErrorClass.ProviderError => "ошибка провайдера",
        FallbackErrorClass.Unreachable => "эндпоинт недоступен",
        FallbackErrorClass.AuthFailure => "ошибка авторизации",
        _ => "ошибка",
    };

    // Человекочитаемые причины для ленты (постановка задачи). Wire-имена классов и
    // технические метки (ClassLabel/WireName) не трогаем — они для разбора и фронта.
    private static string UserClassLabel(FallbackErrorClass cls) => cls switch
    {
        FallbackErrorClass.RateLimit => "слишком много запросов",
        FallbackErrorClass.UsageLimit => "закончился лимит",
        FallbackErrorClass.ProviderError => "поставщик вернул ошибку",
        FallbackErrorClass.Unreachable => "сервис не отвечает",
        FallbackErrorClass.AuthFailure => "не удалось авторизоваться",
        FallbackErrorClass.ProcessKilled => "процесс остановлен системой",
        _ => "не удалось выполнить",
    };

    private static string KeyLabel(string key) =>
        key == ClaudeSubscriptionPool.PrimaryKey ? "claude" : key;

    // Имя поставщика для пользовательского текста: DisplayName подписки пула, затем
    // DisplayName провайдера, иначе — ключ (через KeyLabel). Подписка пула без DisplayName —
    // фолбэк «Аккаунт Claude»: имя подписки задаётся только локально (appsettings.Local.json,
    // у большинства машин пусто), сырой ключ («acc-2») в текст пользователю не показываем.
    // У сторонних провайдеров DisplayName есть всегда (appsettings.json) — они сюда не доходят.
    private string ProviderLabel(string key)
    {
        var sub = _pool.All.FirstOrDefault(s => s.Key == key);
        if (sub is not null)
            return !string.IsNullOrWhiteSpace(sub.DisplayName) ? sub.DisplayName : "Аккаунт Claude";
        var provider = _providers?.GetByKey(key);
        if (provider is not null && !string.IsNullOrWhiteSpace(provider.DisplayName))
            return provider.DisplayName;
        return KeyLabel(key);
    }

    private static string Truncate(string s, int max) =>
        s.Length <= max ? s : s[..max] + "…";

    // Исход одной попытки
    // RetryWaitTooLong — CLI собрался ждать повтор дольше порога (ApiRetryMessage), попытку
    // оборвал сервер; статус ошибки — в AttemptEnd.RetryAbortStatus.
    private enum AttemptEndKind { Result, ProcessGone, FatalError, RateLimited, RetryWaitTooLong }

    private sealed record AttemptEnd(
        AttemptEndKind Kind,
        ResultMessage? Result,
        string? ErrorText,
        string? RateLimitResetsAt,
        // Win32 NativeErrorCode исключения старта процесса (см. ClaudeSession → общий
        // catch в RunTurnAsync → "[Win32:NNN]" префикс). Нужен классификатору, чтобы
        // отдать FallbackErrorClass.PromptOverflow на Win32:206 (ERROR_FILENAME_EXCED_RANGE)
        // и НЕ крутить фолбэк по живым моделям. null/0 — не Win32, или маркер не дошёл.
        int? Win32ErrorCode = null,
        // HTTP-код ошибки, на которой CLI собрался долго ждать повтор (RetryWaitTooLong)
        string? RetryAbortStatus = null);

    // След одной попытки для финального сообщения: модель и ключ — в лог (через
    // TraceLine), поставщик (ProviderLabel) и причина (UserClassLabel) — в ленту.
    private sealed record AttemptTrace(string Model, string Key, FallbackErrorClass Class);

    private sealed record FallbackTarget(
        string Key, string? Model, string? Label, string? ProfileRoot, bool IsProviderSwitch,
        // Текст тихой подмены (смена подписки того же пула, Label=null) для LogInfo: в ленту
        // не идёт, но нужен для разбора — какая подписка на какую сменилась.
        string? LogDetail = null);

    // Состояние журнала добавок идущего хода (W3-JOURNAL). Одно на запись, переходы — под
    // turn.Sync вызывающего:
    //  Accepted — строка записана в stdin живого прогона, доставка ещё не доказана;
    //  Durable  — доказана: uuid в точном resume текущего профиля (CompletedIds вердикта или
    //            проверка перед новой попыткой); повторный текст не нужен;
    //  Carried  — текст доезжает до_model в тексте попытки номер Carrier (суффикс);
    //  Restored — RestoreSteer принял (или текст уже в очереди — дедуп по id): возвращён наружу;
    //  Lost     — терминальный отказ: restore сказал false или шва нет; текст потерян честно.
    //  Cancelled— W5-BLOCKERS п.3: «Стоп» человека. Отдельно от Lost: отказа восстановления не
    //            было — ход оборван, и его исход больше не ни доказывается, ни восстанавливается
    //            автоматически (прежняя семантика: после «Стоп» никто сам не начинает).
    // Unproven — НЕ состояние: это Accepted или Carried без доказательства. EverCarried
    // переживает «когда-либо переносилась» после смены состояния — по нему паспорт считает
    // SteersReplayed (уникальные id, когда-либо Carried).
    private enum SteerState { Accepted, Durable, Carried, Restored, Lost, Cancelled }

    private sealed record SteerRecord(string SteerId, string Text)
    {
        public SteerState State { get; set; } = SteerState.Accepted;
        // Номер попытки, в текст которой перенесён текст записи (для Carried).
        public int Carrier { get; set; }
        public bool EverCarried { get; set; }
    }

    // Состояние хода под фолбэком: задержанные терминальные сообщения, исход текущей
    // попытки и флаг «оркестрация завершена» (после него события идут насквозь)
    private sealed class FallbackTurn
    {
        public readonly object Sync = new();
        public TaskCompletionSource<AttemptEnd> AttemptTcs = NewTcs();
        public bool Settled;
        // Процесс попытки прерван ротацией (rate-limit пауза): следующие Exited/ErrorMessage
        // этой попытки — уборка, их глотаем до начала следующей попытки
        public bool SwallowCleanup;
        public bool AttemptResolved;
        // Снимок ClaudeSession.SubmittedTurnSeq на начало попытки: exited прогона с меткой не
        // больше этой — терминал чужого прогона (см. IsOwnExited). 0 — метки недоступны.
        public long AttemptTurnSeq;
        public List<ServerMessage> Held = [];
        public string? ErrorText;
        public string? RateLimitResetsAt;
        // Win32-код из Details ErrorMessage (см. ClaudeSession → "[Win32:NNN]" префикс).
        // Хранится до outcome, чтобы TurnErrorClassifier увидел 206 и отдал PromptOverflow.
        public int? Win32ErrorCode;
        // Обрыв долгого ожидания повтора (ApiRetryMessage): статус и обещанная пауза CLI
        public string? RetryAbortStatus;
        public long RetryAbortDelayMs;
        // Процесс оборванной попытки вышел (Exited проглочен под SwallowCleanup). Ждём его
        // перед финалом хода, чтобы терминал убитого процесса не ушёл вниз после финала.
        public TaskCompletionSource CleanupExited = new(TaskCreationOptions.RunContinuationsAsynchronously);
        // Прерывание хода («Стоп» / interrupt ради очереди). Живёт ровно ход, поэтому лежит
        // здесь, а не в поле адаптера: тот переживает много ходов, а CTS одноразовый.
        // Нужен, чтобы паузу перед повтором при лежащем канале рвал сам «Стоп».
        public readonly CancellationTokenSource Interrupted = new();

        public static TaskCompletionSource<AttemptEnd> NewTcs() =>
            new(TaskCreationOptions.RunContinuationsAsynchronously);

        // ── Журнал добавок (W3-JOURNAL) ──────────────────────────────────────────────
        // Порядок записей = порядок принятия — по нему строится суффикс («от первой
        // недоказанной в исходном порядке»). BeginAttempt журнал НЕ очищает: добавки
        // переживают ротацию и доезжают до_model суффиксом или restore'ом.
        public readonly List<SteerRecord> Steers = [];
        // Primary текущей попытки, задержанный под живым журналом (исход решает вердикт).
        public ResultMessage? PrimaryResult;
        public bool PrimaryHeld;
        // Хвостовой result последнего эпизода этой попытки — вход в агрегацию (один на попытку:
        // новый вердикт заменяет, а не накапливает: TailResult не умножается на id).
        public SteerTailResult? SteerTail;
        // Номер попытки (Carrier для записей Carried).
        public int AttemptSeq;

        // W5-BLOCKERS п.2: накопитель расхода попыток, чей result не был выпущен. Стир-ротация
        // (ветка (б)) не агрегирует primary+tail и следующий BeginAttempt их обнуляет; хвост
        // каждого эпизода реален и в cost-state уже сдвинул LastCostState — назад не восстановить.
        // Единственный способ их учесть — сложить в единственный внешний result хода
        // (NoteUnemitted под turn.Sync, потребитель — финализаторы).
        public ResultMessage? Unemitted;

        public void NoteUnemitted(ResultMessage? primary, SteerTailResult? tail)
        {
            if (primary is null && tail is null) return;
            var part = AggregateWithTail(primary, tail);
            var prev = Unemitted;
            Unemitted = prev is null ? part : SumResults(prev, part);
        }

        public bool HasSteers() => Steers.Count > 0;
        // P5: обход под turn.Sync — лок берёт сам метод: чтение не должно гонить с
        // записью под локом в TrySteerAsync. На .NET 10 LINQ-обход списка не бросает
        // «Collection was modified» (list-fast-path без проверки версии), но без лока
        // может не увидеть принятую только что запись — недоказанная добавка молча
        // не доезжает ни суффиксом, ни restore. Вызывающие, уже держащие turn.Sync
        // (HandleMessageAsync, FinalizeWithStersAsync), безопасны: Monitor реентерабелен.
        public bool HasUnprovenSteers()
        {
            lock (Sync) return Steers.Any(s => s.State is SteerState.Accepted or SteerState.Carried);
        }
        public bool HasSteer(string steerId) => Steers.Any(s => s.SteerId == steerId);
        private SteerRecord? FindSteer(string steerId) => Steers.FirstOrDefault(s => s.SteerId == steerId);

        public void NoteSteerAccepted(string steerId, string text)
        {
            if (HasSteer(steerId)) return; // повтор id — одна запись (идемпотентность)
            Steers.Add(new SteerRecord(steerId, text));
        }

        // Применить вердикт эпизода: Completed → Durable (повтор вердикта идемпотентен);
        // Unproven — остаются Accepted/Carried (Unproven — отсутствие доказательства, не
        // состояние). Хвост — один на попытку: новый tail заменяет старый, а не складывается.
        public void ApplyVerdict(SteerDeliveryVerdict verdict)
        {
            foreach (var id in verdict.CompletedIds)
            {
                var r = FindSteer(id);
                if (r is not null && r.State is SteerState.Accepted or SteerState.Carried)
                    r.State = SteerState.Durable;
            }
            if (verdict.TailResult is not null) SteerTail = verdict.TailResult;
        }

        // Доказательство перед новой попыткой: uuid уже в точном транскрипте текущей пары —
        // добавка дошла (CLI дописал её в хвост), Durable без переноса текста.
        public void MarkUnprovenDurable(Func<string, bool> hasProof)
        {
            foreach (var r in Steers)
                if (r.State is SteerState.Accepted or SteerState.Carried && hasProof(r.SteerId))
                    r.State = SteerState.Durable;
        }

        // «Стоп» человека — терминальный исход недоказанных записей (W5-BLOCKERS п.3):
        // ни Durable (доказательства больше не будет), ни restore (после «Стоп» никто сам не
        // начинает — прежняя семантика). Сначала та же сверка с доказательством, что у
        // суффикса (MarkUnprovenDurable ДО BuildCarriedSuffix, ревью п.5): uuid уже в точном
        // транскрипте — доставка доказана, запись Durable, «Стоп» её не снимает. Возвращает
        // число переведённых (под turn.Sync вызывающего; метрику и лог пишет вызывающий).
        public int MarkUnprovenCancelled(Func<string, bool>? hasProof = null)
        {
            if (hasProof is not null) MarkUnprovenDurable(hasProof);
            var n = 0;
            foreach (var r in Steers)
            {
                if (r.State is not (SteerState.Accepted or SteerState.Carried)) continue;
                r.State = SteerState.Cancelled;
                n++;
            }
            return n;
        }

        // Суффикс от ПЕРВОЙ недоказанной добавки в исходном порядке; выбранные записи
        // становятся Carried(номер попытки). null — недоказанных нет (в т.ч. когда preflight
        // доказал всё: пустой суффикс не должен цеплять к тексту попытки пустую добавку)
        // или все уже в базовом тексте (суффикс, равный исходному тексту, — дубль самого себя).
        public string? BuildCarriedSuffix(string baseText)
        {
            var unproven = Steers.Where(s => s.State is SteerState.Accepted or SteerState.Carried).ToList();
            if (unproven.Count == 0) return null;
            var suffix = string.Join("\n\n", unproven.Select(s => s.Text));
            if (suffix == baseText) return null;
            foreach (var s in unproven)
            {
                s.State = SteerState.Carried;
                s.Carrier = AttemptSeq;
                s.EverCarried = true;
            }
            return suffix;
        }

        // Primary задержан и вердикт вынесен — исход попытки решён: он в её primary-результате
        // (классификация и финализация — у цикла). Повторный вердикт — no-op (ResolveAttempt
        // идемпотентен).
        public void ResolveHeldAttempt() => ResolveAttempt(AttemptEndKind.Result, PrimaryResult);

        // Новая попытка: чистый TCS и сброшенные признаки (задержанное предыдущей
        // попыткой уже решено оркестратором). Журнал — НЕ трогается.
        public void BeginAttempt(long submittedTurnSeq = 0)
        {
            AttemptTcs = NewTcs();
            AttemptTurnSeq = submittedTurnSeq;
            AttemptResolved = false;
            SwallowCleanup = false;
            Held.Clear();
            ErrorText = null;
            RateLimitResetsAt = null;
            Win32ErrorCode = null;
            RetryAbortStatus = null;
            RetryAbortDelayMs = 0;
            CleanupExited = new(TaskCreationOptions.RunContinuationsAsynchronously);
            PrimaryResult = null;
            PrimaryHeld = false;
            SteerTail = null;
            AttemptSeq++;
        }

        public void NoteResult(ResultMessage res)
        {
            Held.Add(res);
            ResolveAttempt(AttemptEndKind.Result, res);
        }

        public void NoteErrorText(string text)
            => ErrorText = string.IsNullOrEmpty(ErrorText) ? text : ErrorText + "\n" + text;

        // Запоминает первый пришедший ненулевой Win32-код. Классификатору важно число,
        // и только одно: 206 (ERROR_FILENAME_EXCED_RANGE) — уникальный для нашего кейса.
        public void NoteWin32Code(int? code)
        {
            if (code is not null && code.Value != 0 && Win32ErrorCode is null)
                Win32ErrorCode = code;
        }

        public void Hold(ServerMessage msg) => Held.Add(msg);

        public void ResolveAttempt(AttemptEndKind kind, ResultMessage? result = null)
        {
            if (AttemptResolved) return;
            AttemptResolved = true;
            AttemptTcs.TrySetResult(new AttemptEnd(kind, result, ErrorText, RateLimitResetsAt, Win32ErrorCode, RetryAbortStatus));
        }
    }
}
