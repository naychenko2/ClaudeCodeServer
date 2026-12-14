using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.ChildMode;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Prompts;
using ClaudeHomeServer.Services.Turn;
using Microsoft.Extensions.Options;

// Швы из Core, оставшиеся в namespace ClaudeHomeServer.Services.Skills после выноса
// SkillsService в отдельную вертикаль: используются полным именем, чтобы Llm не тащил
// using назад (иначе декомпозиция пробного проекта снова ломается).
using ICommandExpansion = ClaudeHomeServer.Services.Skills.ICommandExpansion;
using ISkillSnapshotSource = ClaudeHomeServer.Services.Skills.ISkillSnapshotSource;
using ClaudeHomeServer.Core.Telemetry;
// Шов к Core-предикату путей вики (ADR-035 §2): алиасом, не using — тот же namespace
// ClaudeHomeServer.Services.Notes живёт ещё и в вертикали Notes, граница держится на типе.
using WikiPaths = ClaudeHomeServer.Services.Notes.WikiPaths;

namespace ClaudeHomeServer.Services.Llm.Claude;

public class ClaudeSession : ILlmSessionAdapter, ITurnFencedSteeringAdapter
{
    public Session Info { get; }

    // По модели: сторонний CLI-провайдер отдаёт свои возможности (SupportsImages и т.п.)
    public LlmCapabilities Capabilities =>
        _providers?.CapabilitiesFor(EffectiveModel) ?? LlmCapabilitiesCatalog.Claude;

    // Модель, которой реально пойдёт ход. Пустая Info.Model означает «по назначению места»
    // (слоты тиров + таблица назначений, ModelAssignmentResolver), а не дефолт claude CLI.
    // Резолвим на каждом обращении, а не при создании адаптера: смена настройки применяется
    // со следующего хода, чат её не «замораживает». Итоговый null = слот пуст, решает CLI.
    // _turnModelOverride (голосовой ход на модели места chat-voice) — явная модель: она
    // сильнее Info.Model и места, поэтому подставляется в резолв как explicit.
    // Ключ владельца — _turnOwnerId (владелец хода), а не Info.OwnerId: у проектной сессии
    // тот пуст по контракту и резолв по нему падал на общий слот инстанса, хотя старт
    // заморожен из личного слота арендатора (DEC-FALLBACK 3f2f33fb).
    // Ребёнок (Б17c): явной модели предмета больше нет — модель чата закрепил запуск по персоне
    // проекта-предмета (или профилем, чат правил), дальше обычный резолв места.
    private string? EffectiveModel =>
        _assignments?.Resolve(UsageKey, _turnModelOverride ?? Info.Model, _turnOwnerId)
        ?? (_turnModelOverride ?? Info.Model);

    // Детская политика «сейчас»: снимок идущего хода, а вне хода (старт оркестрации фолбэка идёт
    // ДО RunTurnAsync) — живое чтение. Охват: модель (EffectiveModel), цепочка (EffectiveTurnChain)
    // и флаг фолбэка (IsChildTurn). IsChild для сборки промпта — не отсюда: она зовёт
    // _childPolicy напрямую, мимо этого кэша (см. PromptSessionContext в RunTurnAsync).
    private ChildPolicySnapshot? ChildSnapshotNow => _turnChildSnapshot ?? _childPolicy?.Invoke();

    // Детский ли ход (по снимку политики): фолбэк-адаптер по нему запрещает ротацию подписок.
    internal bool IsChildTurn => ChildSnapshotNow is not null;

    // Эффективная модель для слоя фолбэка (FallbackLlmSessionAdapter): пара «модель × подписка»
    // учитывается по модели, которой реально идёт ход. Сам резолв остаётся приватным.
    internal string? EffectiveTurnModel => EffectiveModel;

    // Явная модель хода (per-turn override): голосовой ход на модели места chat-voice. Ставится
    // ДО чтения цепочки фолбэком (адаптер зовёт это перед RunFallbackLoopAsync) и в RunTurnAsync
    // (сброс в finally). null — штатный резолв по UsageKey.
    internal void SetTurnModelOverride(string? model) => _turnModelOverride = model;

    // Владелец хода: у проектной сессии Info.OwnerId пуст, владелец приходит из контекста
    private readonly string? _turnOwnerId;
    private readonly Func<ChildPolicySnapshot?>? _childPolicy;
    internal string? TurnOwnerId => _turnOwnerId;

    // Каталоги плагинов владельца для --plugin-dir (ADR-031 §2.4/§2.5): шов IPluginDirSource
    // (опциональная зависимость — null, если подсистема Plugins выключена) и проект чата для
    // проверки локальности. Набор считается ТОЛЬКО от свойств сессии (владелец, персона, проект),
    // не от хода: installed.json перечитывается на каждый ход, и установка/удаление/смена версии
    // вступают в силу со следующего хода (процесс перезапускается, если сигнатура изменилась).
    private readonly ClaudeHomeServer.Services.Plugins.IPluginDirSource? _pluginDirSource;
    private readonly Models.Project? _pluginProject;

    // Модель для --model / set_model. Хранится семейство (opus/fable/sonnet/haiku), окно 1M
    // дописывает пул по плану подписки хода (ClaudeSubscriptionPool.LaunchModel): Max получает
    // opus[1m], Pro — opus с объявленным окном 200K, и CLI сожмёт контекст вовремя.
    // Пул не задан вовсе (тесты, сборка без подписок) — окно не дописываем: способность аккаунта
    // неизвестна, и надёжный 200K лучше падения на неизвестном плане.
    private string? ResolveModelForCli(string? model) =>
        _subscriptionPool is null
            ? LlmProviderRegistry.StripClaudeWindowAlias(model)
            : _subscriptionPool.LaunchModel(model, Info.Provider);

    // Профиль облегчённого контекста сессии (единая точка — LlmProviderRegistry.LightProfileFor):
    // модель и персона — свойства СЕССИИ, не хода, поэтому состав MCP и сигнатура запуска
    // стабильны. Тот же резолв в McpToolWhitelist (фильтр tools/list и tools/call).
    private LightProfile? LightProfile =>
        _providers?.LightProfileFor(EffectiveModel, _personaProvider?.Invoke());

    // Цепочка хода для фолбэка (ADR-007 §4): упорядоченные конкретные модели пресета (первая =
    // основная, остальные = план подмен). Пустая Info.Model → резолв по месту мог дать пресет;
    // цепочка нужна оркестратору, чтобы при сбое шагать по ней, а не автоподбирать. Без резолвера
    // (тесты) — один элемент (эффективная модель), т.е. цепочки нет. Персона передаётся в резолв:
    // хвост тира строится по её узким матрицам (персона → специальность), а не по общему слоту
    // владельца — старт и фолбэк идут по одним правилам. Ключ владельца — тот же, что у старта:
    // _turnOwnerId; по Info.OwnerId хвост чата проекта брался из общего слота инстанса
    // (DEC-FALLBACK 3f2f33fb).
    internal IReadOnlyList<string> EffectiveTurnChain =>
        // Решает снимок политики, а не наличие делегата: фабрика выдаёт делегат любому владельцу,
        // у взрослого он возвращает null — и фолбэк ADR-007 обязан жить.
        ChildSnapshotNow is not null ? ChildTurnChain() :
        _assignments?.ResolveChain(UsageKey, _turnModelOverride ?? Info.Model, _turnOwnerId, _personaProvider?.Invoke())
        ?? (EffectiveModel is { } m ? new[] { m } : Array.Empty<string>());

    // Цепочка хода ребёнка (И2″, решение 27): тот же резолв места, что у взрослого (первый шаг —
    // явная модель предмета/профиля, для ребёнка это и есть EffectiveModel; хвост — слоты
    // ребёнка-владельца), но пропущенный через фильтр ребёнка ChildRoute.ChildChain: облачные шаги
    // без цены выпадают — на них бюджет И3 молча перестал бы ограничивать. Первый шаг принятого
    // маршрута из фильтра не выпадает никогда: пул-шаг — нативный Claude, провайдер-шаг — с ценой
    // или локальный (их проверяет Evaluate). Без резолвера/реестра (тестовая сборка) — одна модель.
    private IReadOnlyList<string> ChildTurnChain() =>
        _assignments is not null && _providers is not null && EffectiveModel is { } childModel
            ? ChildRoute.ChildChain(
                _assignments.ResolveChain(UsageKey, childModel, _turnOwnerId, _personaProvider?.Invoke()), _providers)
            : EffectiveModel is { } m ? new[] { m } : Array.Empty<string>();

    // Размер контекста последнего запроса для слоя фолбэка (оценка заполнения окна): при
    // ContextOverflow оркестратор по нему решает, вместит ли кандидат из цепочки текущий
    // разговор. Для нового хода — последнее известное значение чата (контекст растёт плавно,
    // прошлый ход — хорошая оценка). Сам резолв остаётся приватным, наружу — только чтение.
    internal int LastContextTokens => _lastContextTokens;

    // Место применения сессии — порядок как в SessionManager.UsageKeyFor
    private string UsageKey =>
        Info.TaskExecution || Info.TaskId is not null ? LocalActionCatalog.TasksExecutor
        : !string.IsNullOrWhiteSpace(Info.PersonaId) ? LocalActionCatalog.ChatPersona
        : LocalActionCatalog.ChatNew;

    // Состояние делегирования идущего хода — по нему бэкенд гейтит действия MCP-серверов
    // (DenyOnDelegatedTurnAttribute), не трогая СОСТАВ их инструментов
    public int CurrentTurnAgentDepth => _currentTurnAgentDepth;
    public bool CurrentTurnSuppressTasksExecute => _currentTurnSuppressTasksExecute;

    private readonly string _rootPath;
    // Корень ГЛАВНОЙ ветки проекта (project.RootPath, прокинут через
    // LlmSessionContext.MainRootPath): у чата с отдельным worktree расходится с _rootPath
    // и используется CodeGraphContributor'ом как fallback для slice графа (ADR-003).
    // null — чат вне проекта; равен _rootPath — обычный чат без worktree, fallback
    // сводится к no-op в CodeGraphPromptProvider.GetSliceAsync.
    private readonly string? _mainRootPath;
    private readonly bool _serverContent;
    // Транскрипт CLI на диске сервера (LlmSessionContext.TranscriptOnServer). false — локальный
    // проект: транскрипт на устройстве, ход его у себя не ищет — ни хвоста task-notification,
    // ни живого потока субагентов, ни ватчера workflow, ни веса истории в снимке
    private readonly bool _transcriptOnServer;
    // Логгер BareMode-диагностики: размер взятой карты, oversized-отступ и т.п.
    // Опциональный — тесты/старые вызовы передают null, лог просто не пишется.
    private readonly ILogger? _log;
    // Категоризированный логгер сессии — отдельный канал для BareMode-диагностики.
    // Раньше лог «BareMode: взята карта» шёл под категорией фабрики
    // (LlmSessionAdapterFactory прокидывал свой ILogger в ClaudeSession): в логах
    // фильтр по ClaudeSession не видел диагностику карты, фильтр по фабрике — ловил
    // лишнее. Через ILoggerFactory.CreateLogger<ClaudeSession>() лог пишется под
    // своей категорией.
    private readonly ILogger<ClaudeSession>? _sessionLog;
    // Корень сервера (AppContext.BaseDirectory, прокинут через LlmSessionContext.ContentRootPath) —
    // от него резолвится SystemPromptFile BareMode, а не от _rootPath (корень ПРОЕКТА чата).
    // Файл поставляется с продуктом и существует ровно в одном месте — в репозитории/публикации
    // бэкенда, а не в каждом проекте пользователя. null — тесты без DI / старый контракт:
    // в этом случае SystemPromptFile ожидается абсолютным путём.
    private readonly string? _serverContentRoot;
    // Корень data/ из конфигурации сервера (прокинут через LlmSessionContext.DataDir) —
    // абсолютный корень встроенного deny {data}/wiki/** (ADR-035 §2): предиката в
    // DecidePermissionAsync и статических deny-правил в настройках запуска CLI. null —
    // тесты/старый контракт: deny нет. Свойство инстанса, не хода: состав deny-правил
    // от хода не зависит (иначе путь --settings мерцал бы в сигнатуре прогона).
    private readonly string? _dataDir;
    // Заведена ли вики у владельца (признак — pages/_schema.md, ADR-035 §1). СВОЙСТВО
    // СЕССИИ, не хода: считается один раз при создании сессии и больше не перечитывается.
    // От него зависит только подсказка системного блока (подсказки в сигнатуру прогона не
    // входят); состав tools/list сервера заметок от него не зависит — не заведённая вики
    // даёт отказ на вызове инструмента, а не исчезновение инструмента (S6c).
    private readonly bool _wikiExistsForOwner;
    // Фактическое состояние BareMode в последнем BuildArgs: true если BareMode реально
    // применён (карта найдена, CLAUDE_CODE_DISABLE_CLAUDE_MDS поставлен). Снимок промпта
    // читает этот признак, а не повторно ResolveByModel
    // (см. ревью 2026-09-05: при деградации BuildBareModeArgs снимает флага, и снимок
    // обязан показывать обычный режим, а не «bare»).
    private bool _lastBareModeApplied;
    // Сторож на пропажу CLAUDE_CODE_DISABLE_CLAUDE_MDS: переменная недокументирована,
    // в любом обновлении CLI может исчезнуть. На первом ходу BareMode-сессии входные
    // токены обязаны укладываться в ожидаемую базу (карта + тулсеты + текст хода,
    // см. BareModeExpectedInputTokens); превышение на величину CLAUDE.md проекта
    // означает, что переменная перестала работать. Одноразовый: после первого
    // срабатывания (или первого хода) не повторяем.
    private volatile bool _bareModeWatchdogFired;
    // Размер фактически применённой карты BareMode в байтах (0 — BareMode не применён).
    // От него сторож считает ожидаемую базу входа: прежняя константа 15 000 была
    // подобрана под карту в ~2 КБ и протухла, когда карта доросла до 13,7 КБ.
    private long _lastBareModeMapBytes;
    // Длина того, что сервер САМ положил во вход хода: --append-system-prompt плюс текст
    // сообщения (с хвостом recall). Переменная часть базы сторожа — без неё длинное
    // первое сообщение (описание задачи у исполнителя) выглядело бы как поломка.
    private int _lastTurnInputChars;
    // Для тестов-сторожей (InternalsVisibleTo): мутация гейта или снимка обязана
    // краснеть на этом свойстве. Не часть публичного API.
    internal bool LastBareModeApplied => _lastBareModeApplied;
    private readonly Func<ServerMessage, Task> _onMessage;
    // Словари ниже — Concurrent: их мутируют и памп stdout, и SignalR-вызовы
    // (RespondPermission/AnswerQuestion/RespondPlan/Interrupt) параллельно
    private readonly ConcurrentDictionary<string, TaskCompletionSource<string>> _permissionWaiters = new();
    // «Всегда разрешать» больше не живёт в адаптере: список инструментов хранится на сессии
    // (Session.AutoAllowTools) и переживает пересоздание адаптера — см. DecidePermissionAsync.
    // tool_use_id → request_id вопросов AskUserQuestion (приходят как control_request can_use_tool, ждут control_response)
    private readonly ConcurrentDictionary<string, string> _pendingQuestions = new();
    // request_id → исходный input ожидающего согласования ExitPlanMode (режим «План»)
    private readonly ConcurrentDictionary<string, object> _pendingPlans = new();

    // Прогон ждёт control_response от пользователя (permission / AskUserQuestion / план).
    // В этом окне смерть CLI — реальный обрыв живого хода, а не same-process-гонка: ретраить
    // ту же пару бессмысленно (ответа нет и не будет), карточка в ленте зависнет до таймаута.
    // На этот признак опираются HandleProcessExitedAsync/FinalizeRunAsync (P30).
    private bool HasPendingControlResponse()
        => !_permissionWaiters.IsEmpty || !_pendingQuestions.IsEmpty || !_pendingPlans.IsEmpty;

    // Признак ожидания control_response на момент смерти прогона — с фиксацией на прогоне (P31).
    // Смерть детектируется двумя обработчиками: HandleProcessExitedAsync по событию ОС (обычно
    // первым) и FinalizeRunAsync по закрытию stdout. Оба решают по pending, ретраить ли ход и
    // слать ли ошибку. Без фиксации они читали бы живые словари — а первый же обработчик, пославший
    // ошибку, зовёт CancelPendingControlResponses и очищает их. Итог зависел бы от порядка вызовов:
    //   • Exited первым: FinalizeRunAsync видел бы пустые словари → ложный ретрай (дубль: ошибка
    //     пользователю + переигранка новым процессом — двойная оплата);
    //   • EOF первым: HandleProcessExitedAsync выходит по DeathDiagnosed до CancelPending →
    //     pending залипал бы в сессии навсегда (каждая следующая смерть рапортовала «во время
    //     ожидания разрешения»).
    // Фикс: первый заметивший pending выставляет run.PendingControlAtDeath, оба читают его.
    private bool ResolvePendingControlAtDeath(CliRun run)
    {
        if (run.PendingControlAtDeath) return true;
        if (HasPendingControlResponse())
        {
            run.PendingControlAtDeath = true;
            return true;
        }
        return false;
    }

    // Отменить ожидающие control_response — вызывается при смерти процесса (P30) и в Interrupt().
    // TrySetCanceled выводит DecidePermissionAsync из WaitAsync → возвращает "cancelled" → control_response
    // не пошлётся, поток reader'а доедет до EOF штатно.
    private void CancelPendingControlResponses()
    {
        foreach (var tcs in _permissionWaiters.Values)
            tcs.TrySetCanceled();
        _permissionWaiters.Clear();
        _pendingQuestions.Clear();
        _pendingPlans.Clear();
    }
    // Гарантированное исполнение одобренного плана:
    // после approve ждём реализацию; если ход завершится без правок — дошлём команду.
    private volatile bool _awaitPlanExecution;
    private volatile bool _sawToolSinceApprove;
    // Следующий ход запустить без --permission-mode plan (исполнение одобренного плана)
    private volatile bool _forceNonPlanNextTurn;
    // Текущий (последний) ход убит по воле пользователя: кнопка «Стоп» или прерывание ради
    // очереди (SessionManager.Interrupt / PreemptTurnForQueue). Смерть процесса в этом случае
    // ОЖИДАЕМАЯ — HandleProcessExitedAsync не должен слать ErrorMessage «Процесс модели
    // завершился во время хода»: маркер «Ход остановлен пользователем» уже стоит в ленте,
    // и красная плашка рядом с ним — ложная (два элемента вместо одного).
    // Сброс — ТОЛЬКО в начале следующего хода (RunTurnAsync), не в Interrupt и не в
    // финализации: событие Exited приходит асинхронно ПОСЛЕ Interrupt, и ранний сброс вернул бы
    // гонку с ложной ошибкой. Обратная сторона — залипший флаг заглушил бы настоящую смерть
    // процесса (P27: чат висит в «ожидании» до watchdog), поэтому точка сброса ровно одна.
    private volatile bool _interruptedByUser;
    // Адаптер утилизируется (DisposeAsync: остановка сервера, реанимация зависшего чата,
    // замена устаревшего адаптера) — процесс CLI убивает САМ сервер через _launcher.Kill
    // (SIGKILL, exit=137). Без флага своё убийство неотличимо от oom-kill, и человек читал
    // «не хватило памяти» при простом перезапуске. Ставится в начале DisposeAsync ДО Kill,
    // сброса не имеет: после Dispose сессия мёртва. ProcessDeathMessage по нему отдаёт
    // TurnFailureText.ProcessStoppedByServer с маркером [Process:stopped-by-server] (не
    // [Process:killed]): классификатор даёт None, фолбэк не подменяет модель.
    private volatile bool _disposing;
    // Глубина делегирования текущего хода: > 0 — ход инициирован агентом из другой сессии
    // (chats_send). Выставляется в начале RunTurnAsync и сбрасывается после хода;
    // при глубине >= 1 BuildTurnMcpConfig урезает инструменты делегирования (анти-рекурсия)
    private volatile int _currentTurnAgentDepth;
    // Реакционный авто-ход постановщика на доклад делегированной задачи (TaskExecutionService.
    // ReportToDelegatorAsync) — отдельный от agentDepth флаг: ход обычного пользовательского
    // чата (agentDepth=0), на котором закрыты действия, учитывающие этот признак (запуск
    // задач к ним больше не относится). Выставляется/сбрасывается вместе с _currentTurnAgentDepth.
    private volatile bool _currentTurnSuppressTasksExecute;
    // Стриминг tool_use: индекс content-блока → (id инструмента, накопленный partial_json).
    // Concurrent — для видимости между потоками пампа разных ходов
    private readonly ConcurrentDictionary<int, (string Id, System.Text.StringBuilder Sb)> _toolStream = new();
    // Контекст последнего запроса к API (input + cache_read + cache_creation из usage
    // последнего assistant-сообщения ОСНОВНОГО агента) — оценка заполнения окна для клиента.
    // Обновляется на каждом шаге tool-лупа, уезжает в ResultMessage.ContextTokens.
    private volatile int _lastContextTokens;
    private readonly CancellationTokenSource _cts = new();
    private readonly SemaphoreSlim _turnLock = new(1, 1);
    // Диагностика повторных доставок (инцидент 2026-08-10): счётчик ходов, прошедших через
    // постановку в QueueTurnAsync и не отдавших _turnLock. На момент постановки новой задачи
    // показывает, сколько ходов УЖЕ запарковано/идёт. >0 для серверского авто-хода — симптом
    // дублирующей доставки (должна идти через видимую серверную очередь, а не этот невидимый лок).
    private int _queuedTurns;
    // Ре-аттемпт хода фолбэком не должен перепосылать текст в stdin: первый submit уже durable
    // в .jsonl транскрипта (CLI пишет синхронно с приёмом из stdin, на репро enqueue→dequeue
    // мгновенны), и повторный submit на новом процессе --resume создал бы второй user-turn
    // того же текста — дубль, видимый модели (инцидент 2026-08-10). Запоминаем текст последнего
    // submit'а, снят ли он result'ом и был ли он durable-записан новым процессом; незавершённый
    // ре-аттемпт тем же текстом идёт без submit — CLI доиграет висящее через --resume.
    private string? _lastSubmittedTurnText;
    private volatile bool _lastTurnResolved = true;
    private bool _lastSubmitWasNewProcess;

    // Хеш нестабильных секций, вклеенных в текст ПРОШЛОГО хода (RecallInTurnText).
    // Не изменились — не повторяем: они уже лежат в транскрипте и доедут по --resume,
    // а копия в каждом ходе растила бы контекст на ровном месте. Живёт в памяти
    // процесса: после рестарта первый ход пошлёт склейку заново — кэш префикса это
    // не трогает (вклейка идёт в хвост), цена ошибки — один лишний блок.
    private string? _lastTurnRecallHash;
    // Сериализует записи в stdin процесса: control_response шлются из SignalR-потоков
    // параллельно с пампом — без лока JSON-строки могут перемешаться
    private readonly SemaphoreSlim _stdinLock = new(1, 1);
    private Process? _currentProcess;

    // Ватчеры фоновых Workflow (по одному на каждый запущенный workflow в сессии)
    private readonly List<WorkflowWatcher> _workflowWatchers = [];
    // Полный поток inline-сабагентов из их транскриптов (CLI шлёт в stdout только tool_use);
    // создаётся на system/init каждого хода, диспозится по завершении процесса
    private SubagentStreamWatcher? _subagentWatcher;
    // Окно контекста, объявленное CLI на запуске прогона (CLAUDE_CODE_MAX_CONTEXT_TOKENS);
    // 0 — не объявляли. Уходит в паспорта сабагентов: без него «контекст 198k при обрыве»
    // читается по-разному в окне 200k и в окне 1M. Считается при сборке env хода.
    private int _turnContextWindow;
    // Корень профиля CLI (CLAUDE_CONFIG_DIR), с которым реально запущен прогон: env хода
    // (сторонний провайдер / подписка пула — BuildCliEnv/BuildOAuthCliEnv), иначе корень
    // сессии. Именно ЭТОТ, а не _cliConfigRoot: FallbackLlmSessionAdapter меняет провайдера
    // у того же инстанса, и корень сессии после фолбэка устаревает. Ватчер сабагентов ищет
    // папку сессии сначала здесь — в других профилях лежат её копии от фолбэк-ходов.
    private string? _turnConfigRoot;

    // Максимальная тишина stdout активного хода: при живой работе (генерация, инструмент,
    // субагент, компакция, ожидание пользователя) CLI шлёт события регулярно; полное молчание
    // 60 мин — крайняя защита от вечно висящего процесса (напр. провайдер оборвал стрим, а CLI
    // не завершился). Реальный обрыв, при котором CLI сам падает/выходит, ловится раньше в цикле
    // чтения (result/EOF/исключение). Не занижаем: короткий порог ложно рубил бы долгие
    // инструменты, субагентов OMO/workflow, компакцию и медленные ответы провайдера.
    private static readonly TimeSpan IdleTimeout = TimeSpan.FromMinutes(60);

    // Грейс после result: штатно CLI выходит сам, но плагинные хуки/MCP-мосты (наблюдалось
    // с oh-my-claudecode) могут держать процесс живым бесконечно — тогда завершаем ход сами,
    // не дожидаясь часового watchdog.
    private static readonly TimeSpan ResultExitGrace = TimeSpan.FromSeconds(15);

    // Расширенный грейс для прогонов с --prompt-suggestions: CLI генерит подсказку ПОСЛЕ
    // result (замер: ~9с на лёгком ходе, на тяжёлых дольше) — 15с обрывали её на середине.
    // Цена расширения — лишнее ожидание только в аварийном случае (CLI сам не вышел).
    private static readonly TimeSpan PromptSuggestionExitGrace = TimeSpan.FromSeconds(45);

    // Грейс на старт хода-продолжения после завершения последней фоновой задачи. Между
    // task_notification и первым stream_event продолжения ContinuationActive ещё не взведён,
    // а ResultExitGrace (15с) мог бы рубить разгон продолжения под нагрузкой/ретраях провайдера.
    // Состояние «result отдан, фоновых задач нет, stdin ещё открыт» бывает ТОЛЬКО в этом окне:
    // при результате хода без фоновых задач stdin закрывается сразу (case "result"), а здесь он
    // открыт именно потому, что доживали bg-агенты — их task_notification запускает продолжение.
    internal static readonly TimeSpan DefaultContinuationStartGrace = TimeSpan.FromMinutes(2);
    // Инстансное поле (по образцу _bgLingerTimeout): продуктовое значение одно —
    // DefaultContinuationStartGrace, его держит и ватчдог прогона (ResolveWatchdog), и окно
    // конца эпизода уточнения: вердикт не должен выноситься позже, чем ридер погасит тот же
    // прогон. Поле нужно только для теста: он сокращает своё окно, не меняя продуктовое.
    private TimeSpan _continuationStartGrace = DefaultContinuationStartGrace;
    internal void SetContinuationStartGraceForTests(TimeSpan value) => _continuationStartGrace = value;

    // Грейс на штатный EOF stdout после смерти процесса. Обычно pipe закрывается сразу, и
    // финализацию делает сам цикл чтения (его finally). Но write-end могли унаследовать
    // потомки CLI (node-процессы MCP), а Kill дерева их не достаёт: к моменту вызова родитель
    // уже мёртв, дети осиротели (на Linux ppid=1) и в дерево не попадают. Тогда EOF не придёт
    // вовсе, и завязанная на него финализация не стартует — ни ExitedMessage (чат залипает в
    // Working до часового watchdog), ни уборки temp-конфига с сервисным токеном, ни закрытия
    // карточек фоновых задач. По истечении грейса финализируем прогон САМИ, не трогая поток:
    // закрывать stdout под висящим ReadLineAsync нельзя (проверено — вешает процесс целиком).
    private static readonly TimeSpan ReaderEofGrace = TimeSpan.FromSeconds(5);

    // Потолок доживания процесса с работающими фоновыми агентами после конца хода.
    // Агенты (Agent run_in_background, Workflow) живут ВНУТРИ процесса CLI: убить его
    // по грейсу — значит убить их на середине (наблюдалось на проде: task-notification
    // «status=stopped» у всех агентов длиннее 15 секунд). Значение — из Claude:BgLingerMinutes.
    // Потолок доживания процесса с фоновыми агентами после конца хода. Инстансное поле
    // (из конфига через фабрику) — раньше был public static settable, мутируемый как скрытый
    // сайд-эффект конструктора фабрики (глобальное общее состояние на весь процесс).
    private readonly TimeSpan _bgLingerTimeout;

    // Отсечка ожидания эха --replay-user-messages. Эхо CLI отдаёт по приёму сообщения, до вызова
    // модели, но приём происходит только после старта CLI (на resume — init MCP и загрузка истории:
    // единицы секунд), а result осиротевшего notification может прийти раньше эха и длиться
    // секунды. Надёжного признака «эха не будет» по событиям нет: stream_event даёт и сирота, и наш
    // ход, поэтому выбрано время. Ложное срабатывание (сирота дольше отсечки) лишь возвращает
    // прежнюю корреляцию SkipResults, молчаливое отсутствие эха без отсечки — ход до IdleTimeout.
    internal static readonly TimeSpan DefaultEchoCutoff = TimeSpan.FromSeconds(20);
    internal TimeSpan EchoCutoff { get; set; } = DefaultEchoCutoff;

    // Процессный прогон: один запуск claude CLI. Может пережить ход — пока в нём доживают
    // фоновые агенты, процесс не убиваем, а следующий совместимый ход отдаём ему же в stdin
    // (stream-json это штатно поддерживает). Поля мутирует поток чтения stdout (reader);
    // исключения помечены у полей.
    private sealed class CliRun
    {
        public required Process Process { get; init; }
        // Сигнатура окружения запуска (модель/режим/env/набор MCP/рамка хода/слой персоны) —
        // следующий ход можно отдать живому процессу только при полном совпадении
        // (см. BuildLaunchSignature)
        public required string Signature { get; init; }
        public string? TurnMcpPath { get; init; }
        // Per-run файл --agents (состав сабагентов-персон): та же жизнь, что у MCP-конфига —
        // нужен только на старте процесса, на same-process-ходах не перечитывается
        public string? TurnAgentsPath { get; init; }
        // Per-run файл --append-system-prompt-file (текст системного промпта хода): та же жизнь
        public string? TurnPromptPath { get; init; }
        // Ход шлюза LLM этого процесса (серверный ход провайдера, ADR-016 §2): отзывается
        // финализацией прогона. null — процесс ходит в провайдера напрямую.
        public string? GatewayTurnId { get; init; }
        public string? GatewayToken { get; init; }
        // Фактический ключ апстрима прогона («учётка хода», SP1): вычисляется при старте прогона
        // (см. ComputeUpstreamProviderKey) и не меняется с ходом — same-process ход совпадает
        // с сигнатурой, значит и с моделью. Для хода через шлюз при result приоритетен текущий
        // маршрут токена (см. UpstreamOfRun); это — резерв для отозванного токена.
        public string? UpstreamProvider { get; init; }
        // turnId запуска — по нему pid-файл прогона в песочнице (Kill контейнерного pgid)
        public string? LaunchTurnId { get; init; }
        // Снимок промпта, с которым прогон СТАРТОВАЛ. Ходы, доигрывающиеся в этом же процессе,
        // ссылаются на него (inheritedFromId): их собственный промпт модели не уходил.
        public string? PromptSnapshotId { get; init; }
        public Task? ReaderTask { get; set; }
        // Гард однократной финализации: путей входа два — finally цикла чтения (штатный EOF) и
        // грейс обработчика смерти (EOF не пришёл, stdout держат осиротевшие потомки). Кто успел
        // первым, тот и финализирует; второй выходит без побочных эффектов. Interlocked, а не
        // volatile bool: нужна атомарная проверка-и-взятие, иначе оба пути прошли бы разом.
        public int FinalizeGate;
        // Смерть прогона зафиксирована диагностирована (маркер в лог + ErrorMessage клиенту).
        // Взводит HandleProcessExitedAsync по событию Exited (опережает финализацию), либо — для гонки
        // EOF-раньше-callback — ветка activeTurnDied в FinalizeRunAsync. Гарантирует ровно один
        // маркер смерти и одно сообщение об ошибке на прогон (см. P27).
        public volatile bool DeathDiagnosed;
        // P31: прогон на момент смерти ждал control_response (permission / AskUserQuestion / план).
        // Фиксируется на прогоне при первом обнаружении (см. ResolvePendingControlAtDeath), чтобы
        // оба обработчика смерти (HandleProcessExitedAsync по событию ОС, FinalizeRunAsync по EOF)
        // читали стабильное значение, а не живые мутируемые словари: первый же обработчик, шлёший
        // ошибку, зовёт CancelPendingControlResponses и опустошает словари — без фиксации второй
        // обработчик видел бы false и ретраил ход (дубль: ошибка + переигранка), либо pending
        // залипал до конца сессии (блокер ревью P30).
        public volatile bool PendingControlAtDeath;
        // Ход завершён (result без parent_tool_use_id получен); между ходами true.
        // Сбрасывает поток нового хода в TrySubmitTurn (под _stdinLock)
        public volatile bool TurnDone;
        // Факт внутренних повторов CLI (system/api_retry) текущего хода: сколько раз
        // headless-сессия сама переждала 429/529 внутри процесса, суммарное время ожидания
        // (мс) и последний HTTP-статус. Сбрасывается в TrySubmitTurn (per-turn), читается
        // адаптером для паспорта хода (TurnRunPassport.CliRetries/CliRetryWaitMs/CliRetryLastStatus).
        public CliRetryStats CliRetry = new(0, 0, null);
        // Хвост stderr CLI текущего хода (последние строки): при крахе до первого события это
        // единственный источник причины. Копится в ErrorDataReceived, сбрасывается в
        // TrySubmitTurn (per-turn). Читается ProcessDeathMessage: если stderr несёт «file not
        // found» (пропавший per-run файл --agents / --mcp-config), маркер LocalFileMissingMarker
        // кладётся в Details ErrorMessage — классификатор отдаёт LocalFileMissing, не Unreachable.
        public string? StderrTail;
        // Tick-метка (Environment.TickCount64) последней строки stderr: WaitForStderrDrainAsync
        // ждёт, пока stderr «замер» (нет новых строк grace-мс), прежде чем ProcessDeathMessage
        // прочитает хвост — иначе асинхронный ErrorDataReceived может не дописать маркер.
        // Сбрасывается per-turn в TrySubmitTurn (как StderrTail).
        public long LastStderrTick;
        // Резолвится reader'ом на result текущего хода (или финализацией — процесс умер)
        public TaskCompletionSource TurnTcs { get; set; } = NewTcs();
        // Живые фоновые задачи прогона: agentId/runId из tool_result запуска → toolUseId
        // его карточки (для события bg_agent_done при завершении);
        // читается и потоками ходов — доступ под lock (PendingBg)
        public readonly Dictionary<string, string> PendingBg = [];
        // Фоновый запуск замечен, но id не распарсился — точный учёт невозможен,
        // доживание ограничено только потолком BgLingerTimeout
        public volatile bool PendingBgUnknown;
        // toolUseId фоновых запусков без распарсенного id — их карточки закрываем
        // только при финализации прогона (доступ под lock (PendingBg))
        public readonly HashSet<string> UnknownBgToolUses = [];
        // toolUseId вызовов Agent/Task c run_in_background и Workflow — ждём их tool_result,
        // чтобы достать id фоновой задачи
        public readonly HashSet<string> BgLaunchCandidates = [];
        // toolUseId вызовов основного агента, которые вообще умеют запустить фоновую задачу
        // (Agent/Task/SendMessage/Workflow). Текстовые маркеры запуска ищем только в ИХ
        // tool_result: в выводе Bash/PowerShell/Read те же строки бывают просто текстом
        // (дамп чужого транскрипта) и давали ложный pending на весь прогон (бой, 15.10).
        // Доступ под lock (PendingBg)
        public readonly HashSet<string> BgCapableToolUses = [];
        // toolUseId фоновых задач, которые и правда АГЕНТЫ: сюда пишет запуск Agent/Task с
        // run_in_background и Workflow (HandleAssistantToolsAsync), распознанный маркер запуска
        // в tool_result (TrackBgLaunch) и task_started с непустым subagent_type. Только по этому
        // набору считается HasTrackedBg — значок «агенты работают» в списке чатов.
        //
        // Отдельный набор, а не BgLaunchCandidates: тот опустошается при переходе задачи в
        // PendingBg, то есть ровно тогда, когда вид задачи и становится нужен. Записи не
        // вычищаются на завершении задачи намеренно: HasTrackedBg смотрит на значения PendingBg,
        // и id, которого там уже нет, ни на что не влияет — набор живёт в пределах прогона и
        // измеряется единицами. Доступ под lock (PendingBg) — как у остальных наборов учёта.
        public readonly HashSet<string> AgenticBgToolUses = [];
        // Между ходами CLI ведёт собственные ходы-продолжения (ответы на task-notification) —
        // контент после TurnDone означает, что продолжение началось. Его result не должен
        // завершать пользовательский ход (см. SkipResults)
        public volatile bool ContinuationActive;
        // result хода отдан, но stdin оставлен открытым: в очереди CLI лежит не впитанная
        // ходом доставка (уведомление/отчёт субагента), и CLI сейчас начнёт с неё
        // ход-продолжение (MainTranscriptTailer.HasQueuedDeliveries). Ход при этом не ждёт
        // смерти процесса — как при доживающих фоновых агентах
        public volatile bool HeldForQueuedDelivery;
        // uuid user-сообщения, записанного в stdin, эхо которого (--replay-user-messages) ещё не
        // пришло. Пока оно не null, любой result — чужой: на resume CLI сначала доигрывает
        // «осиротевший» task-notification прошлой сессии и выдаёт на него result (numTurns=0),
        // раньше, чем возьмётся за наше сообщение. Засчитанный ходу, такой result закрывал stdin
        // под настоящим ходом — «Stream closed» у всех инструментов (инцидент 03.10.2026).
        // Пишет поток хода под _stdinLock, читает и снимает reader.
        public volatile string? PendingEchoUuid;
        // Tick-метка (Environment.TickCount64), после которой отсутствие эха считается признаком
        // «CLI не эхает» (см. EchoCutoff). Пишет поток хода вместе с PendingEchoUuid.
        public long EchoDeadlineTick;
        // Строка result, пропущенная как «до эха»: если эха так и не будет, это мог быть result
        // нашего хода. Сбрасывается любым событием модели после него (значит ход ещё идёт и
        // его result придёт отдельно). Читает и пишет только reader.
        public string? PreEchoResultLine;
        // Для прогона включён фолбэк «эхо не поддерживается» (0/1): ожидание эха больше не взводится.
        public int EchoUnsupported;
        // Второй контур (tool_use при закрытом stdin) сработал — процесс уже гасится
        public int AnomalyAborted;
        // Сколько ближайших result'ов принадлежит продолжениям, начатым ДО отправки
        // текущего пользовательского хода (инкремент в TrySubmitTurn под _stdinLock,
        // декремент — поток reader'а)
        public int SkipResults;
        public volatile bool StdinClosed;
        // Прогон убит ради несовместимого нового хода: ExitedMessage не слать —
        // статусом сессии владеет уже новый ход
        public volatile bool SuppressExited;
        // Ход получил хотя бы одно событие после submit (взводит ридер в ProcessLineAsync,
        // сбрасывает TrySubmitTurn). false на смерти прогона ДО первого события = гонка
        // TOCTOU (запись в stdin прошла, но CLI уже завершается); true = легитимный обрыв
        // посреди хода. Консервативно взводится на ЛЮБОЙ строке пока ход активен: любое
        // событие блокирует ретрай, иначе пересылка дублировала бы частичный вывод.
        public volatile bool TurnGotEvent;
        // Same-process ход может быть перезапущен при пустой смерти процесса (гонка TOCTOU):
        // выставляет TrySubmitTurn (только он уязвим — новый процесс, умерший пустым, = реальный
        // сбой старта). Читает FinalizeRunAsync вместе с TurnGotEvent — см. ShouldRetryEmptyExit.
        public volatile bool RetryOnEmptyExit;
        // Same-process ход отправлен в доживающий прогон БЕЗ активного continuation и БЕЗ фоновых
        // задач (фильтр SkipResults из Д1 неприменим — он защищает только режим continuation).
        // В таком окне процесс после result предыдущего хода уже завершается, и хвостовые события
        // этого обречённого процесса ненадёжны: они ложно взводят TurnGotEvent и маскируют гонку
        // TOCTOU под легитимный обрыв → ложный Unreachable → подмена модели (инцидент 2026-08-10,
        // П2). Смерть same-process хода без result в этом окне трактуется как гонка (тихий ретрай
        // той же парой) независимо от TurnGotEvent. Выставляет TrySubmitTurn в ветке без
        // ContinuationActive && !HasPendingBg; читает ShouldRetryEmptyExit.
        public volatile bool ReuseSubmit;
        // Финализация обнаружила пустую смерть same-process хода: RunTurnAsync по этому
        // признаку проваливается к запуску нового процесса на той же паре (один ретрай),
        // не отдавая смерть наружу. volatile — пишется потоком ридера, читается потоком хода.
        public volatile bool DiedEmpty;
        // Прогон запущен с --prompt-suggestions: после result ждём выхода CLI дольше
        // (PromptSuggestionExitGrace) — подсказка генерится и приходит после result
        public bool PromptSuggestionsActive { get; init; }
        // Номер ПОСЛЕДНЕГО хода, отданного этому прогону (ClaudeSession._turnSeq). Прогон живёт
        // дольше хода (same-process submit), поэтому метка обновляется на каждой подаче. Уезжает
        // наружу в ExitedMessage: по ней фолбэк отличает смерть своего прогона от чужой.
        // Пишет поток хода, читает reader — доступ через Interlocked.
        public long LastTurnSeq;
        // Последний накопленный duration_api_ms этого процесса (сырой value из его result-строк).
        // Счётчик накопительный за жизнь процесса (как total_cost_usd), но в транскрипт не пишется
        // и на --resume не восстанавливается: новый процесс начинает с нуля, поэтому база живёт
        // ровно с процессом — на CliRun, а не на Session (ср. LastCostState, который CLI
        // восстанавливает). Пишет и читает только reader (один stdout на прогон). См. TurnApiDelta.
        public long? LastApiMs;

        public bool HasPendingBg
        {
            get { lock (PendingBg) return PendingBg.Count > 0 || PendingBgUnknown; }
        }

        // CLI прислал снэпшот живых фоновых задач, и он ПУСТ: «здесь никто не работает»
        // из первых рук. Гасит только КАРТИНКУ (HasTrackedBg), не живучесть прогона:
        // закрытие карточек и решение «держать процесс» остаются за task_notification и
        // финализацией — пустой снэпшот наблюдался живьём и до уведомления о завершении.
        // Снимается стартом любой новой задачи и непустым снэпшотом.
        public volatile bool BgTasksEmptySnapshot;

        // Только ТОЧНО учтённые фоновые задачи (без PendingBgUnknown) — то, о чём можно
        // честно сказать человеку «здесь работают агенты». HasPendingBg для этого не
        // годится: PendingBgUnknown значит «видели запуск, но id не распознали», и он
        // намеренно консервативен — держать процесс живым лучше зря, чем убить рабочего
        // агента. Для картинки та же консервативность превращается в ложный значок:
        // задачи нет, в панели агентов пусто, а карточка чата светится.
        //
        // Пустой снэпшот перебивает счётчик: завершение задачи доезжает ТРЕМЯ путями
        // (структурный task_notification, текстовый <task-notification>, TaskOutput), и если
        // все три прошли мимо — запись висела в PendingBg до самой смерти процесса, а значок
        // агентов горел в списке чатов часами. Снэпшот от CLI авторитетнее нашего учёта.
        //
        // Считаются только АГЕНТСКИЕ задачи (AgenticBgToolUses): фоновой задачей CLI считает и
        // Bash с run_in_background, и task_started на него приходит такой же. Дев-сервер,
        // запущенный фоном, живёт часами — с ним чат бесконечно горел «агенты работают» при
        // пустой панели агентов (бой, 26.08). Живучесть прогона это не трогает: держать
        // процесс ради фоновой команды по-прежнему обязаны (HasPendingBg).
        public bool HasTrackedBg
        {
            get
            {
                lock (PendingBg)
                    return !BgTasksEmptySnapshot && PendingBg.Any(kv => AgenticBgToolUses.Contains(kv.Value));
            }
        }

        // Обратная половина того же учёта: живёт НЕагентская фоновая задача (Bash с
        // run_in_background — дев-сервер, watch, длинный скрипт). Список чатов помечает такой
        // чат тихим значком команды: без него непонятно, почему чат держит живой процесс CLI
        // и не остывает. Пустой снэпшот CLI гасит и её — он про все задачи разом.
        public bool HasTrackedCommandBg
        {
            get
            {
                lock (PendingBg)
                    return !BgTasksEmptySnapshot && PendingBg.Any(kv => !AgenticBgToolUses.Contains(kv.Value));
            }
        }

        // Живы ли фоновые агенты прогона (см. ILlmSessionAdapter.HasLiveBgAgents) — тот же учёт,
        // что у HasTrackedBg, но fail-closed: нераспознанный запуск (PendingBgUnknown) считается
        // агентом. Плюс ход-продолжение: идущее (ContinuationActive) или ещё возможное — агенты
        // в прогоне были, ход закончен, а stdin открыт (CLI ответит на task_notification
        // завершившегося агента ходом, которого мы не подавали). Закрытый stdin (продолжение
        // отыграно) или смерть процесса снимают признак.
        public bool HasLiveBgAgents
        {
            get
            {
                lock (PendingBg)
                {
                    var agents = !BgTasksEmptySnapshot
                        && (PendingBgUnknown || PendingBg.Any(kv => AgenticBgToolUses.Contains(kv.Value)));
                    var continuation = ContinuationActive
                        || (TurnDone && !StdinClosed && AgenticBgToolUses.Count > 0);
                    return agents || continuation;
                }
            }
        }

        // Последнее опубликованное наружу присутствие фона — гейт события bg_agents_presence:
        // список чатов интересует только СМЕНА состояния, а не каждая задача. Битовая пара
        // (1 — агенты, 2 — фоновая команда), поле (а не свойство) — читается-пишется через
        // Interlocked.Exchange. Стартовый 0 = «фона нет»: на пустом прогоне мутации набора
        // ничего не публикуют, как и раньше.
        public int BgPresencePublished;
        // Хвост цепочки рассылки bg_agents_presence: каждая публикация цепляется к текущему
        // хвосту под локом (PendingBg), и `_onMessage` всегда вызывается ПОСЛЕ предыдущей —
        // иначе ThreadPool выполнял бы параллельные Task.Run в произвольном порядке и события
        // приходили клиенту вперемешку (инцидент 2026-09-14: значок агентов горел часами).
        // ContinueWith под локом только регистрирует колбэк; сам колбэк отрабатывает ВНЕ
        // лока, поэтому обратный порядок двух локов с _onMessage не возникает.
        public Task PresenceTail = Task.CompletedTask;

        public static TaskCompletionSource NewTcs() =>
            new(TaskCreationOptions.RunContinuationsAsynchronously);
    }

    // Текущий прогон; присваивает поток хода (под _turnLock), обнуляет финализация reader'а
    private CliRun? _run;

    // Сквозной номер ходов, отданных прогонам этой сессии: инкремент в RunTurnAsync на каждый
    // ход, значение садится в CliRun.LastTurnSeq того прогона, который ход принял (живой через
    // stdin или новый процесс). Монотонность — единственное требование: сравниваются только
    // метки одной сессии (см. ILlmSessionAdapter.SubmittedTurnSeq и ExitedMessage.TurnSeq).
    private long _turnSeq;

    public long SubmittedTurnSeq => Interlocked.Read(ref _turnSeq);

    // Прогон существует — чат занят по-настоящему. Доживание фоновых агентов сюда попадает,
    // но чат при нём уже Active, так что реанимации мёртвого Working это не мешает.
    public bool HasLiveTurn => _run is not null;

    // Ход принят, но прогона ещё нет: стоит на _turnLock либо поднимает процесс CLI.
    // Счётчик держит QueueTurnAsync — от постановки до выхода из RunTurnAsync.
    public bool HasQueuedTurn => Volatile.Read(ref _queuedTurns) > 0;

    // ClaudeSession сам по себе не ведёт отдельной «оркестрации поверх хода» — это фолбэк-адаптер
    // (FallbackLlmSessionAdapter) делает. Здесь всегда false: форсированный drain серверной
    // очереди не гейтится. См. ILlmSessionAdapter.OrchestrationActive (инцидент 2026-08-10 П3).
    public bool OrchestrationActive => false;

    // Доживающий прогон держит незавершённые фоновые задачи (run_in_background агенты, Workflow).
    // SessionManager гейтит этим terminus Active→Finished после result хода: пока фоновая работа
    // жива, Finished преждевременен (синтез панели экспертов может прилететь в ленту спустя минуты
    // — P12/P15). Тем же признаком пользуется CloseStdinIfIdle, чтобы не закрыть stdin у прогона с
    // живыми агентами. Чтение _run — как в HasLiveTurn: ссылка атомарна, устаревший в момент чтения
    // run даёт лишь консервативный «фоновые есть» (sweep пропустит), что безопаснее ложного terminus.
    // Учтённые поимённо фоновые задачи — источник признака «в чате работают агенты» для
    // списка чатов (см. ILlmSessionAdapter.HasTrackedBg)
    public bool HasTrackedBg
    {
        get { var run = _run; return run is not null && run.HasTrackedBg; }
    }

    // Вторая половина того же признака: живёт фоновая КОМАНДА, а не агент (см.
    // ILlmSessionAdapter.HasTrackedCommandBg)
    public bool HasTrackedCommandBg
    {
        get { var run = _run; return run is not null && run.HasTrackedCommandBg; }
    }

    public bool HasPendingBg
    {
        get { var run = _run; return run is not null && run.HasPendingBg; }
    }

    // Живые фоновые агенты прогона — держат делегированность прогона (см. ILlmSessionAdapter.HasLiveBgAgents).
    // Workflow-агенты — независимые процессы и переживают смерть CLI (NoteOwnerProcessGone): после
    // финализации прогона _run пуст, а они продолжают ходить в MCP с заголовком этого чата. Поэтому
    // живой ватчер Workflow держит признак и без прогона — иначе делегированность прогона снялась бы
    // смертью процесса, и агенты делегированного хода пошли бы в admin-ручки с глубиной 0 (ревью F1-10, B1)
    public bool HasLiveBgAgents
    {
        get
        {
            var run = _run;
            if (run is not null && run.HasLiveBgAgents) return true;
            lock (_workflowWatchers) return _workflowWatchers.Any(w => w.IsAlive);
        }
    }

    // Процесс завершил ход (result), но намеренно держат живым с открытым stdin: CLI ведёт
    // (ContinuationActive) или вот-вот начнёт (окно ContinuationStartGrace, см. ResolveWatchdog)
    // ход-продолжение — ответ на task_notification завершившегося фонового агента. Sweep-terminus в
    // SessionManager гейтит этим ложный Finished посреди разгоняющегося продолжения. Формула — калька
    // состояния «ContinuationStartGrace» из ResolveWatchdog (turnDone && !stdinClosed && !hasPendingBg)
    // ПЛЮС активное продолжение (ContinuationActive — тоже turnDone && !stdinClosed, но может быть и
    // с hasPendingBg, если параллельно работает ещё один bg-агент). Чтение _run — как в HasLiveTurn/
    // HasPendingBg: ссылка атомарна, устаревший в момент чтения run даёт лишь консервативное
    // «продолжение идёт» (sweep пропустит), что безопаснее ложного terminus.
    public bool IsContinuationInFlight
    {
        get
        {
            var run = _run;
            return run is not null
                && run.TurnDone && !run.StdinClosed
                && (run.ContinuationActive || !run.HasPendingBg);
        }
    }

    // Хвостовой ридер главного транскрипта: завершения фоновых задач (<task-notification>)
    // CLI пишет в транскрипт, в stdout завершённого хода их может не быть (проверено live) —
    // без ридера pending прогона не опустел бы и процесс висел бы до потолка BgLingerTimeout
    private MainTranscriptTailer? _transcriptTailer;

    // ── Уточнение ИДУЩЕГО хода (W2-STDIN) ──────────────────────────────────────────────
    // Принятые уточнения этого прогона: строка записана в stdin, доставка ещё не доказана.
    // Запись в stdin держит `_stdinLock` — тот же ресурс одного прогона, поэтому «принято»
    // всегда соответствует целой JSON-строке, ушедшей в ЭТОТ процесс, а две параллельные
    // попытки никогда не перемешиваются в две частичные. Сам реестр — concurrent: читатель
    // stdout (эхо-познаватель, HasUnprovenSteers, познаватель ридера) смотрит его БЕЗ лока —
    // иначе писатель, висящий под `_stdinLock` на записи в полный stdin-pipe, и читатель,
    // ждущий этот лок, чтобы дренировать stdout, замкнули бы цикл pipe'ов (ревью R-W2-STDIN §1).
    // Снимается весь реестр при финализации прогона: сигналы эха и ожидания мёртвого прогона
    // больше ничего не решают, поздний ответ — no-op.
    private readonly ConcurrentDictionary<string, AcceptedSteer> _acceptedSteers = [];
    private sealed record AcceptedSteer(string Text);
    // Конец эпизода — «разобрать хвост и снять реестр» — одна критическая секция по СВОЕМУ
    // короткому локу (не `_stdinLock`): внутри нет IO и await, а гонка «таймер окна вклинился
    // между разбором хвоста и снятием реестра» теряла расход хвоста (ревью R-W2-STDIN §3).
    private readonly object _steerEpisodeLock = new();

    // Подписчик вердиктов доставки — его подключает владелец журнала (W3-JOURNAL). Сам
    // ClaudeSession Pending не ставит и RestoreSteer не зовёт: решение «что делать с
    // недоставленным» — владение журнала, а не адаптера. null (журнал не подключён, тесты) —
    // вердикт остаётся внутренним выводом и в историю/ленту не попадает.
    internal Func<SteerDeliveryVerdict, Task>? OnSteerDelivered;
    // Фактический cwd прогона (из system/init): по нему ищется ТОЧНЫЙ путь транскрипта для
    // доказательства доставки — тот же cwd, чем уже построен ридер этого прогона. null до
    // первого init: тогда резолв падает на _rootPath (тот же фолбэк, что у конструктора ридера).
    private string? _runCwd;
    // Эхо принятых добавок: «CLI взял строку» — только быстрый сигнал, НЕ доказательство
    // доставки и НЕ завершение хода. Живёт на прогоне; снимается по TTL в IsSteerEchoSeen.
    // Concurrent: пишет читатель stdout, читает внешний HasSteerEcho — без общего лока.
    private readonly ConcurrentDictionary<string, long> _steerEchoSeen = [];
    private static readonly TimeSpan SteerEchoTtl = TimeSpan.FromMinutes(10);

    // Коннекторы аккаунта claude.ai (Calendar, Drive, Gamma, Miro и др.) вливаются в каждую
    // сессию автоматически помимо --mcp-config — их нельзя убрать через конфиг. Блокируем
    // через --disallowedTools; список задаётся из конфига (Claude:DisallowedTools).
    private readonly string[] _disallowedTools;

    // Ф3 (гейт координатора фичи): «координатор не пишет код» — признак ЗАПУСКА из контекста
    // (TeamImplement.CoordinatorNoCode ИЛИ ключевой чат фичи с персоной), считается один раз
    // при сборке контекста. Хранимый Session.Mode не переписывается: эффективный режим
    // поднимается здесь по флагу (EffectiveMode), смена признака между ходами пересоздаёт
    // процесс штатной сигнатурой запуска.
    private readonly bool _coordinatorNoCode;

    // Ф4-доработка (R-Ф4, П6): «ключевой чат фичи с персоной» — признак ЗАПУСКА из контекста
    // (тот же расчёт, что у _coordinatorNoCode, но без ветки штаба). Гейт координатора фичи
    // (NotesToolset.FeatureCoordinatorDenied) живёт только в HTTP-тулсете; замороженный
    // stdio-сервер notes ходит в REST (NotesController → NotesService) без признака чата —
    // на откате координатору фичи notes не объявляется вовсе (симметрично
    // privateStdioMemoryBlocked в BuildTurnMcpConfig).
    private readonly bool _featureCoordinator;

    // ADR-043 §3 (инвариант I4): роль оркестратора — ключевой чат фичи или штаб с персоной.
    // Признак ЗАПУСКА из контекста (единственный расчёт в TurnLaunchContextFactory): гейт
    // директивы оркестратора (OrchestratorDirectiveContributor) читает его через
    // PromptSessionContext.OrchestratorRole и не пересчитывает — директива ⇔ гейт.
    private readonly bool _orchestratorRole;

    // Эффективный режим прав запуска (Ф3): флаг «координатор не пишет код» поднимает
    // acceptEdits/bypass/dontAsk до Auto (PermissionModeGuard) — в этих режимах CLI не
    // выносит Bash на сервер, и CoordinatorWriteGuard остался бы без вызова (шапка гарда).
    // Строка флага у acceptEdits и Auto совпадает (ToCliFlag деградирует Auto в acceptEdits —
    // headless-CLI не исполняет настоящий auto), но серверные проверки авто-режима идут по
    // ЭФФЕКТИВНОМУ режиму, а bypass/dontAsk меняют строку флага по-настоящему. Остальные
    // режимы (default/plan/auto) не трогаются: они и так спрашивают разрешение.
    private ClaudeMode EffectiveMode => PermissionModeGuard.GuardCompatibleMode(Info.Mode, _coordinatorNoCode);

    // Встроенные Task-инструменты Claude Code делятся на ДВА набора с разной судьбой.
    // ВНИМАНИЕ: «Task» (без суффикса) — это тул ЗАПУСКА СУБАГЕНТА (делегирование), его
    // НЕ трогаем ни при каких условиях; здесь только трекерные, с суффиксом.
    //
    // ВНИМАНИЕ (общее для обоих списков): раньше тут стояло «несуществующие claude молча
    // проигнорирует» и список содержал TaskComplete/TaskDelete/TaskSearch. Это допущение
    // сломалось: CLI 2.1.x ВАЛИДИРУЕТ имена в deny-правилах. В интерактивном режиме он
    // ругается в stderr на каждый ход, а в `--print` (one-shot) вообще падает с кодом 1 —
    // так у нас разом легли все ИИ-фичи из-за мёртвого MultiEdit. Мёртвые имена сюда не
    // добавлять: список сверять с реальным набором инструментов CLI при его обновлении.

    // ЧТЕНИЕ трекера claude.ai — блокируем всегда, пока подключён наш tasks-server: там
    // пусто, а модель (особенно haiku) шла за задачей туда вместо mcp__tasks__*, получала
    // «No tasks» и бросала работу.
    private static readonly string[] BuiltInTaskReadTools =
        ["TaskGet", "TaskList"];

    // ПЛАН ТЕКУЩЕГО ХОДА (преемник TodoWrite, которого CLI 2.1.226 уже не отдаёт) — нужен
    // модели, чтобы вести многошаговую работу; по нему же фронт рисует карточку чек-листа
    // и вкладку «Задачи» артефактов (computeTodos). Блокируем ТОЛЬКО у сессий-исполнителей
    // задач: там на руках задача продуктового трекера, и «закрытие» её через TaskUpdate
    // вместо mcp__tasks__tasks_complete оставило бы её висеть в inProgress навсегда
    // (страховки на этот случай в продукте нет — заведена отдельная задача).
    //
    // Граница проходит по «на руках задача трекера», а НЕ по «автономности сессии»:
    // ходы правил автоматизации персон (Info.AutomationRuleId) и делегированные ходы
    // план-инструменты получают — путать их не с чем. По той же причине план-тулы НЕ
    // добавлены в PersonaAccessPolicy.ReadOnlyDisallowed: план хода — не запись наружу
    // и не правка файлов проекта.
    private static readonly string[] BuiltInTaskPlanTools =
        ["TaskCreate", "TaskUpdate"];

    // Браузерные инструменты, которые приходят в сессию ПОМИМО нашего MCP-конфига, — два
    // независимых канала: MCP плагина playwright (профили CLI) и коннектор аккаунта claude.ai
    // «microsoft/playwright-mcp». Гасить достаточно обоих сразу: выключение одного плагина
    // ничего не даёт — модель просто идёт браузером из коннектора (проверено живым прогоном).
    // Маски (а не enabledPlugins) закрывают инструменты и в песочнице, где --settings не
    // передаётся. Маска `mcp__server__*` для CLI законна даже если сервера в сессии нет —
    // так же блокируются коннекторы из Claude:DisallowedTools.
    private static readonly string[] BrowserTools =
        ["mcp__plugin_playwright_playwright__*", "mcp__microsoft_playwright-mcp__*"];

    // Настройки MCP-сервера плагина playwright через env процесса CLI (сервер наследует его):
    // по умолчанию @playwright/mcp запускает браузер окном на DISPLAY, а на сервере без
    // RDP-входа дисплея нет и запуск падает; общий постоянный профиль ловит «browser is
    // already in use» у двух параллельных ходов; скриншоты кладём в .cc-attachments/,
    // откуда их можно показать в ленте. Решение зависит только от персоны и корня хода —
    // сигнатура запуска стабильна между ходами. Песочнице не ставим: хостовый путь там
    // неверен, а браузера в cc-sandbox может не быть вовсе.
    internal static IReadOnlyDictionary<string, string> PlaywrightMcpEnv(
        bool browserEnabled, bool sandboxed, string rootPath)
    {
        if (!browserEnabled || sandboxed)
            return new Dictionary<string, string>();
        return new Dictionary<string, string>
        {
            ["PLAYWRIGHT_MCP_HEADLESS"] = "true",
            ["PLAYWRIGHT_MCP_ISOLATED"] = "true",
            ["PLAYWRIGHT_MCP_OUTPUT_DIR"] = Path.Combine(rootPath, ".cc-attachments", "playwright"),
        };
    }

    // Пояс чатов (решение Андрея 07.12.2026): CLI хода и всё, что он запускает (Bash, MCP-серверы,
    // субагенты), живут в поясе из переменной CCS_CHAT_TZ процесса сервера — на хосте и в
    // песочнице одинаково. Сам сервер остаётся в своём TZ: по нему идут его расписания.
    // Не задана или не IANA-зона — null, TZ не трогаем (как раньше: хост наследует TZ сервера,
    // песочница живёт в UTC контейнера).
    internal const string ChatTimeZoneEnv = "CCS_CHAT_TZ";

    internal static string? ChatTimeZone(string? configured) =>
        configured?.Trim() is { Length: > 0 } tz && TimeZoneInfo.TryFindSystemTimeZoneById(tz, out _) ? tz : null;

    // Инструменты правки файлов — используются для атрибуции file_changed
    // (FileChangeAttributor.Claim), чтобы TurnFileWatcher чужого чата того же rootPath
    // не показал карточку правки, сделанной этой сессией. NotebookEdit — единственный
    // с другим именем аргумента (notebook_path, не file_path — сверено с фронтом,
    // frontend/src/components/chat/ToolUseView.tsx: inp.file_path ?? inp.path ?? inp.notebook_path).
    private static readonly Dictionary<string, string> FileWriteToolPathKey =
        new(StringComparer.OrdinalIgnoreCase)
        {
            ["Edit"] = "file_path",
            ["Write"] = "file_path",
            ["MultiEdit"] = "file_path",
            ["NotebookEdit"] = "notebook_path",
        };

    // Путь файла из аргументов tool_use для инструментов правки; null — не инструмент
    // правки или в аргументах нет непустой строки по ожидаемому ключу
    private static string? ExtractFileWritePath(string toolName, JsonElement input)
    {
        if (!FileWriteToolPathKey.TryGetValue(toolName, out var key)) return null;
        if (input.ValueKind != JsonValueKind.Object) return null;
        return input.TryGetProperty(key, out var v) && v.ValueKind == JsonValueKind.String
            ? v.GetString() is { Length: > 0 } s ? s : null
            : null;
    }

    // Свои MCP-серверы (mcp/*-server, mcp-dify — код этого репозитория, собираются в
    // BuildTurnMcpConfig): работа с данными самого пользователя внутри системы, не внешнее
    // действие с побочным эффектом наружу (в отличие от Google Drive/Gamma/Miro/figma и
    // т.п. сторонних коннекторов). Разрешаем их автоматически, без карточки пользователю —
    // иначе персоны и автоматизации вязнут в перманентных permission-запросах на каждый
    // созданный чат/процесс claude, хотя доступ уже ограничен на уровне Persona.Tools/
    // ExtraDisallowedTools и project deny-правил (проверяются раньше, см. DecidePermissionAsync).
    // mcp__pmem_ — выделенные memory-серверы персон-консультантов (pmem_<handle>, файловые
    // сабагенты): их permission-запросы падают в фоновом контексте сабагента, где отвечать
    // некому — авторазрешаем, как и остальные свои серверы (доступ ограничен allow-list агента).
    private static readonly string[] BuiltInMcpServerPrefixes =
        ["mcp__tasks__", "mcp__notes__", "mcp__memory__", "mcp__personas__", "mcp__wsp__", "mcp__notifications__", "mcp__widgets__", "mcp__dify__", "mcp__pmem_"];

    // Полное имя инструмента прогона тестов в CLI: в «Авто» разрешается без карточки
    internal const string RunTestsToolName = "mcp__" + McpEndpoints.TestsName + "__run_tests";

    // Полное имя инструмента сборки в CLI: в «Авто» разрешается без карточки, как run_tests
    internal const string BuildToolName = "mcp__" + McpEndpoints.DevName + "__build";

    // Дев-стенд (start_stand / stop_stand): в «Авто» разрешается без карточки, как сборка
    internal const string StartStandToolName = "mcp__" + McpEndpoints.DevName + "__start_stand";
    internal const string StopStandToolName = "mcp__" + McpEndpoints.DevName + "__stop_stand";

    // Игнор служебной папки вложений в git ставится лениво один раз за жизнь сессии:
    // модель кладёт туда картинки для показа в ленте (см. подсказку про картинки в промпте),
    // а у проекта со своим .gitignore правила может не быть — при аплоаде его пишет
    // ChatsController, но модель загружает файлы мимо него.
    private bool _attachmentsExcludeEnsured;

    // Отслеживание изменений файлов на время хода
    private readonly TurnFileWatcher _fileWatcher;
    // Атрибуция file_changed чату-источнику при параллельных ходах одного проекта
    // (см. FileChangeAttributor); null — фильтрация выключена (тесты)
    private readonly FileChangeAttributor? _fileChangeAttributor;
    // tool_use_id → путь ОЖИДАЮЩЕЙ заявки на правку (см. ExtractFileWritePath): подтверждается
    // в Claim по успешному tool_result, снимается без Claim при ошибке/отказе permission
    private readonly ConcurrentDictionary<string, string> _pendingFileClaims = new();

    private readonly string? _rawSystemPrompt;
    // Встроенная часть системного промпта: контент продукта из Main, приезжает контекстом
    // (собирать части умеет спина — Core: SystemPromptComposer)
    private readonly string _builtInSystemPrompt;
    private readonly string? _mcpConfigPath;
    // Системный промпт хода едет файлом (--append-system-prompt-file), а не аргументом:
    // Llm:SystemPromptViaFile, дефолт true; false — прежний путь аргументом
    private readonly bool _systemPromptViaFile;
    // Ключ HTTP MCP-сервера fal-ai (Fal:McpApiKey) — сервер инжектится в конфиг хода
    // из appsettings, а не хардкодится в .mcp.json (секрет вне git); пусто — без fal-ai
    private readonly string? _falMcpApiKey;
    // Токен HTTP MCP-сервера glif (Glif:McpToken) — второй генератор медиа рядом с fal-ai;
    // инжектится тем же путём из appsettings; пусто — без glif
    private readonly string? _glifMcpToken;
    private readonly IAgentPromptSource? _agentPrompt;
    // Шов разворота /skill в тексте хода (этап 5, Skills): null — сессия без SkillsService
    // или собрана в тестах без DI, сообщение идёт в ход неизменённым
    private readonly ICommandExpansion? _commandExpansion;
    // Шов каталога скиллов для снимка промпта (этап 5, Skills): null — секция Skills
    // в снимке не появляется
    private readonly ISkillSnapshotSource? _skillSnapshot;
    private readonly IWorkspaceDatasetLookup? _wkStore;
    // Провайдер правил разрешений проекта — резолвим каждый запрос (правила могут меняться)
    private readonly Func<IReadOnlyList<PermissionRule>>? _permissionRules;
    private readonly TasksMcpContext? _tasksMcp;
    private readonly NotesMcpContext? _notesMcp;
    // Живая персона чата — для цепочки фолбэка (EffectiveTurnChain зовёт ResolveChain
    // с матрицами персоны). Перечитывается на каждый ход: правка матриц персоны/специальности
    // применяется со следующего хода без пересоздания адаптера (как у _personaPromptProvider).
    private readonly Func<Persona?>? _personaProvider;
    // MCP-сервер долгой памяти персоны + auto-recall её памяти (текст промпта + манифест F3)
    private readonly MemoryMcpContext? _memoryMcp;
    // Состав контекста чата (фича chat-context) — вызывается на каждый ход: материал,
    // добавленный в идущем разговоре, попадает в подсказку следующего хода. Только промпт,
    // состав MCP-инструментов от него не зависит.
    private readonly Func<IReadOnlyList<SessionContextEntry>>? _chatContextProvider;
    // Шина событий хода (этап 0 «Шина событий хода», ADR-013): через неё публикуются
    // PromptAssembled (для подписчика PromptSnapshotStore) и SubagentRunCompleted (для
    // подписчика SubagentRunLog в SessionManager). null — тесты, шина не подана, события
    // просто не публикуются и поведение остаётся прежним.
    private readonly Turn.ITurnEventBus? _events;
    // Источник вердикта рамки хода (S2a-4): ITurnFrameSource (S2a-1), тот же шов, что у
    // платформенных тулсетов (S2a-3). Вердикт — свойство проекта (общий/личный), не хода.
    private readonly ClaudeHomeServer.Services.Access.ITurnFrameSource? _frameSource;
    // Корень профиля CLI этого хода (CLAUDE_CONFIG_DIR) — для блока «слой CLI»
    private readonly string? _cliConfigRoot;
    // Id снимка текущего хода: пишет поток хода (RunTurnAsync), читает поток stdout-ридера,
    // дописывающий в снимок состав инструментов из system/init. Отсюда volatile.
    private volatile string? _currentSnapshotId;

    // Замеры фаз старта хода для паспорта (TurnStartTimings). -1 — фаза не наблюдалась (null в
    // паспорте), 0 — настоящий ноль. Сброс — BeginStartTimings под _turnLock; пишут поток хода и
    // читатель событий CLI, читает адаптер уже после конца хода, поэтому Volatile.
    private long _turnStartTs;
    private long _turnQueueWaitMs = -1;
    private long _turnPromptAssemblyMs = -1;
    private long _turnSpawnTs;
    private long _turnSpawnToInitMs = -1;
    private long _turnInitTs;
    private long _turnInitToFirstEventMs = -1;
    private long _turnFirstContentMs = -1;
    private long _turnFirstByteMs = -1;
    private int _turnMcpServerCount = -1;
    private long _turnPrevRunStopMs = -1;
    private long _turnRecallMemoryMs = -1;
    // Пара усилия хода: сырое Session.Effort и значение после EffortFor, ушедшее в --effort.
    // null — не запрашивалось/флаг не ставился; сброс — BeginStartTimings, пишет BuildArgs.
    private string? _turnEffortRequested;
    private string? _turnEffortApplied;
    private volatile IReadOnlyDictionary<string, long>? _turnSlowSections;

    private static long ElapsedMs(long fromTs) => (long)System.Diagnostics.Stopwatch.GetElapsedTime(fromTs).TotalMilliseconds;

    // Начало обработки хода (мы уже под _turnLock): очередь отстояла, дальше идут фазы старта.
    private void BeginStartTimings(long queuedTs)
    {
        Volatile.Write(ref _turnQueueWaitMs, ElapsedMs(queuedTs));
        Volatile.Write(ref _turnStartTs, System.Diagnostics.Stopwatch.GetTimestamp());
        Volatile.Write(ref _turnPromptAssemblyMs, -1);
        Volatile.Write(ref _turnSpawnTs, 0);
        Volatile.Write(ref _turnSpawnToInitMs, -1);
        Volatile.Write(ref _turnInitTs, 0);
        Volatile.Write(ref _turnInitToFirstEventMs, -1);
        Volatile.Write(ref _turnFirstContentMs, -1);
        Volatile.Write(ref _turnFirstByteMs, -1);
        Volatile.Write(ref _turnMcpServerCount, -1);
        Volatile.Write(ref _turnPrevRunStopMs, -1);
        Volatile.Write(ref _turnRecallMemoryMs, -1);
        Volatile.Write(ref _turnEffortRequested, null);
        Volatile.Write(ref _turnEffortApplied, null);
        _turnSlowSections = null;
    }

    // Замеры последнего хода для паспорта; повторный спавн в ретрае перезаписывает фазы последней попытки.
    internal TurnStartTimings GetStartTimings()
    {
        static long? N(long v) => v < 0 ? null : v;
        var mcpCount = Volatile.Read(ref _turnMcpServerCount);
        return new TurnStartTimings(
            N(Volatile.Read(ref _turnQueueWaitMs)), N(Volatile.Read(ref _turnPromptAssemblyMs)),
            N(Volatile.Read(ref _turnSpawnToInitMs)), N(Volatile.Read(ref _turnInitToFirstEventMs)),
            _turnSlowSections, N(Volatile.Read(ref _turnPrevRunStopMs)))
        {
            FirstContentMs = N(Volatile.Read(ref _turnFirstContentMs)),
            SpawnToFirstByteMs = N(Volatile.Read(ref _turnFirstByteMs)),
            McpServerCount = mcpCount < 0 ? null : mcpCount,
            // CP-M1: замер подбора личной памяти (пишется при сборке промпта из снимка
            // ContributorTimingsMs); -1 — вклада не было, null в паспорте, а не 0.
            RecallMemoryMs = N(Volatile.Read(ref _turnRecallMemoryMs)),
            // B2: сырое усилие хода и то, что после EffortFor ушло в --effort; null — не
            // запрашивали / флаг не ставился. Процесса не было (same-process ход) — тоже null.
            EffortRequested = Volatile.Read(ref _turnEffortRequested),
            EffortApplied = Volatile.Read(ref _turnEffortApplied),
            // Явный факт спавна этого хода: _turnSpawnTs ставит только NoteSpawn (единственный путь
            // запуска процесса), BeginStartTimings обнуляет. Не путать с SpawnToInitMs == null —
            // там «не спавняли» и «init не дошёл» смешаны в одно.
            Spawned = Volatile.Read(ref _turnSpawnTs) != 0,
        };
    }

    // Счётчики drain сабагент-ватчера ДЕЛЬТОЙ за ход (CP2-00, вердикт a2026082/M4): снятие
    // обнуляет счётчики ватчера — same-process ходы (ватчер переиспользуется, счётчики копятся)
    // больше не получают накопительные числа. null — ватчера на ходу не было («замеры не
    // собраны», в паспорт не пишется); (0, 0) — ватчер был, drain не вызывался (настоящий ноль).
    internal (int Calls, long MsTotal)? GetTurnDrainStats()
    {
        var w = _subagentWatcher;
        return w is null ? null : w.TakeDrainDelta();
    }

    // Остановка несовместимого живого прогона: kill и ожидание финализации его читателя. Время
    // входит в фазу сборки промпта (снимок публикуется позже), поэтому меряем отдельно — иначе
    // «медленная сборка» неотличима от медленной смерти прошлого процесса.
    private async Task StopIncompatibleRunAsync(CliRun existing, TimeSpan readerWait)
    {
        var ts = System.Diagnostics.Stopwatch.GetTimestamp();
        existing.SuppressExited = true;
        _launcher.Kill(existing.Process, existing.LaunchTurnId);
        if (existing.ReaderTask is { } prevReader)
            try { await prevReader.WaitAsync(readerWait, CancellationToken.None); }
            catch (TimeoutException) { /* финализация зависла — не блокируем новый ход */ }
        Volatile.Write(ref _turnPrevRunStopMs, ElapsedMs(ts));
    }

    // Спавн процесса на этом ходу: начало фазы «запуск CLI». Повторный спавн в ретрае
    // (DiedEmpty) относится к последней попытке: сбрасываем защёлки NoteInit/NoteFirstEvent/
    // NoteFirstContent, иначе «init'ом» остался бы первый процесс и фазы мерились бы от него
    // (хвост bc852f0e).
    // Сброс — раньше записи _turnSpawnTs: к моменту, когда спавн стал новым, защёлки уже открыты,
    // и поздний init старого процесса не может дать новую фазу от старого init (хвост e33b6bd2).
    private void NoteSpawn(long spawnStartTs)
    {
        Volatile.Write(ref _turnSpawnToInitMs, -1);
        Volatile.Write(ref _turnInitTs, 0);
        Volatile.Write(ref _turnInitToFirstEventMs, -1);
        Volatile.Write(ref _turnFirstContentMs, -1);
        Volatile.Write(ref _turnFirstByteMs, -1);
        Volatile.Write(ref _turnSpawnTs, spawnStartTs);
    }

    // Первый байт stdout процесса, спавненного на ЭТОМ ходу: первая строка, прочитанная циклом
    // чтения, — факт того, что процесс заговорил, до разбора и классификации её содержимого.
    // Отдельная фаза от NoteInit: их разница — собственный старт CLI до init (разбор п.5.1
    // карточки b51880e5). Same-process ход спавна не имеет: тот же гейт по _turnSpawnTs, что у
    // NoteInit. После повторного спавна защёлка снята в NoteSpawn — байт мерится от нового
    // процесса (хвост bc852f0e/e33b6bd2 — тот же порядок: сброс до записи _turnSpawnTs).
    private void NoteFirstByte()
    {
        var spawnTs = Volatile.Read(ref _turnSpawnTs);
        if (spawnTs == 0 || Volatile.Read(ref _turnFirstByteMs) >= 0) return;
        Volatile.Write(ref _turnFirstByteMs, ElapsedMs(spawnTs));
    }

    // system/init процесса, спавненного на ЭТОМ ходу: фаза «запуск CLI». Повторный init того
    // же процесса (продолжение хода, same-process) не пересчитывается; после повторного спавна
    // защёлка снята в NoteSpawn — init меряется от нового процесса.
    private void NoteInit()
    {
        var spawnTs = Volatile.Read(ref _turnSpawnTs);
        if (spawnTs == 0 || Volatile.Read(ref _turnInitTs) != 0) return;
        Volatile.Write(ref _turnSpawnToInitMs, ElapsedMs(spawnTs));
        Volatile.Write(ref _turnInitTs, System.Diagnostics.Stopwatch.GetTimestamp());
    }

    // Первый stream_event/assistant основного агента после init.
    private void NoteFirstEvent(JsonElement root)
    {
        var initTs = Volatile.Read(ref _turnInitTs);
        if (initTs == 0 || Volatile.Read(ref _turnInitToFirstEventMs) >= 0 || HasParentToolUseId(root)) return;
        Volatile.Write(ref _turnInitToFirstEventMs, ElapsedMs(initTs));
    }

    // Первое СОДЕРЖИМОЕ основного агента после init: начало контент-блока или первая дельта
    // текста/размышления/инструмента. message_start — не содержимое: локальный прокси отдаёт его
    // до префилла, и на нём InitToFirstEventMs показывает доли секунд при настоящем первом
    // содержимом через десятки секунд (дефект замера карточки b8f329c6) — поэтому защёлка
    // отдельная, а не расширение существующей. msg_start живёт только внутри stream_event
    // (строка assistant поля event не несёт), поэтому зацепление — одна ветка case "stream_event".
    private void NoteFirstContent(JsonElement root)
    {
        var initTs = Volatile.Read(ref _turnInitTs);
        if (initTs == 0 || Volatile.Read(ref _turnFirstContentMs) >= 0 || HasParentToolUseId(root)) return;
        if (!root.TryGetProperty("event", out var evt) || !evt.TryGetProperty("type", out var et)) return;
        switch (et.GetString())
        {
            case "content_block_start":
                break; // начало блока (text/thinking/tool_use) — уже содержимое

            case "content_block_delta":
                if (!evt.TryGetProperty("delta", out var delta) || !delta.TryGetProperty("type", out var dt)
                    || dt.GetString() is not ("text_delta" or "thinking_delta" or "input_json_delta")) return;
                break;

            default: return; // message_start / message_delta / content_block_stop — не содержимое
        }
        Volatile.Write(ref _turnFirstContentMs, ElapsedMs(initTs));
    }
    // MCP-сервер персон: CRUD из любого чата + @упоминания/persona_ask
    private readonly PersonasMcpContext? _personasMcp;
    // MCP-сервер рабочего пространства: проекты/файлы/знания/поиск владельца
    private readonly WorkspaceMcpContext? _workspaceMcp;
    // MCP-сервер уведомлений: создание уведомлений из Claude/агентов
    private readonly NotificationsMcpContext? _notificationsMcp;
    // MCP-серверы внешних модулей из реестра (контракт §6): аддитивно к встроенным
    private readonly ModulesMcpContext? _modulesMcp;
    // MCP-сервер виджетов чата (widget_show): null — сессия без владельца
    private readonly WidgetsMcpContext? _widgetsMcp;
    // MCP-сервер сторожей чатов (watch_*): null — чат без владельца
    private readonly WatchMcpContext? _watchMcp;
    // MCP-сервер репетитора детского режима: null у взрослого владельца (ADR-041, К3)
    private readonly TutorMcpContext? _tutorMcp;
    // Сводный признак «в сессии есть продуктовые MCP-серверы, чей адрес допускает http»:
    // решён SessionManager на едином гейте СХЕМЫ адреса, сюда приезжает готовым
    // (pmem-консультанты уточняют на ходу). Рубильник в нём НЕ сидит — он живой, ниже.
    private readonly bool _httpMcpActive;
    // Рубильник Mcp:HttpTransport (откат всех продуктовых серверов на stdio), ЖИВОЙ:
    // спрашивается на каждую сборку конфига хода, чтобы поворот ключа доезжал до уже
    // поднятых чатов без пересоздания адаптера (техдолг ADR-012 §1). null — включён
    // (тесты без SessionManager).
    private readonly Func<bool>? _httpMcpEnabled;
    private bool HttpMcpOnNow() => _httpMcpEnabled?.Invoke() ?? true;
    // Сторожа чатов: единое условие подключения тулсета хода — схема адреса допускает
    // http И рубильник включён. stdio-ветки отката нет, поэтому ровно это же условие
    // решает, клеить ли секцию промпта mcp-watch: рассинхрон обучал бы модель вызывать
    // watch_start при отсутствующем туле — «No such tool available» (блокер ревью)
    private bool WatchHttpOn() => _watchMcp is { UseHttp: true } && HttpMcpOnNow();
    // Репетитор: stdio-отката нет — условие то же, что у сторожей (схема адреса И рубильник)
    private bool TutorHttpOn() => _tutorMcp is { UseHttp: true } && HttpMcpOnNow();
    // MCP-сервер веб-поиска (web_search/web_read): null — чат без владельца или пустой
    // Perplexity:ApiKey (сервер не настроен)
    private readonly WebSearchMcpContext? _webSearchMcp;
    // Веб-поиск: условие ровно как у сторожей — схема адреса допускает http И рубильник
    // включён. stdio-ветки отката нет, поэтому негодный адрес означает «сервера ходу нет»
    private bool WebSearchHttpOn() => _webSearchMcp is { UseHttp: true } && HttpMcpOnNow();
    // MCP-сервер архитектуры (arch_*): null — чат вне проекта, подсистема/флаг/привязка
    // выключены. Условие подключения — как у веб-поиска: stdio-ветки отката нет
    private readonly ArchitectureMcpContext? _architectureMcp;
    private bool ArchitectureHttpOn() => _architectureMcp is { UseHttp: true } && HttpMcpOnNow();
    // MCP-сервер Higgsfield (инстансное OAuth-подключение, прокси): null — не подключён или RO
    private readonly HiggsfieldMcpContext? _higgsfieldMcp;
    // Higgsfield: условие как у websearch — схема адреса допускает http И рубильник включён
    private bool HiggsfieldHttpOn() => _higgsfieldMcp is { UseHttp: true } && HttpMcpOnNow();
    // MCP-сервер редактора картинок: null — чат вне проекта или редактор недоступен (ADR-019 §4)
    private readonly ImageEditorMcpContext? _imageEditorMcp;
    // Редактор картинок: условие как у websearch — схема адреса допускает http И рубильник включён
    private bool ImageEditorHttpOn() => _imageEditorMcp is { UseHttp: true } && HttpMcpOnNow();

    // Инструмент редактора картинок без карточки разрешения: только если сервер едет в этот ход
    internal static bool IsImageEditorAutoAllowed(ImageEditorMcpContext? context, string toolName) =>
        context?.AutoAllowTools?.Contains(toolName, StringComparer.Ordinal) == true;
    // MCP-сервер модуля «Звук»: null — флаг audio-editor выключен или модуль не загружен (ADR-021 §5)
    private readonly AudioEditorMcpContext? _audioEditorMcp;
    private bool AudioEditorHttpOn() => _audioEditorMcp is { UseHttp: true } && HttpMcpOnNow();

    internal static bool IsAudioEditorAutoAllowed(AudioEditorMcpContext? context, string toolName) =>
        context?.AutoAllowTools?.Contains(toolName, StringComparer.Ordinal) == true;
    // MCP-сервер модуля «Видео»: null — флаг video-editor выключен или модуль не загружен (ADR-022 §5)
    private readonly VideoEditorMcpContext? _videoEditorMcp;
    private bool VideoEditorHttpOn() => _videoEditorMcp is { UseHttp: true } && HttpMcpOnNow();

    internal static bool IsVideoEditorAutoAllowed(VideoEditorMcpContext? context, string toolName) =>
        context?.AutoAllowTools?.Contains(toolName, StringComparer.Ordinal) == true;
    // MCP-сервер plugins (ADR-031, шаг 4.1): null — подсистема plugins не загружена
    private readonly PluginsMcpContext? _pluginsMcp;
    private bool PluginsHttpOn() => _pluginsMcp is { UseHttp: true } && HttpMcpOnNow();
    // MCP-сервер «Контекст чата»: null — тулсета нет в реестре (ADR-023 §3.2)
    private readonly TurnContextMcpContext? _turnContextMcp;
    private bool TurnContextHttpOn() => _turnContextMcp is { UseHttp: true } && HttpMcpOnNow();

    internal static bool IsTurnContextAutoAllowed(TurnContextMcpContext? context, string toolName) =>
        context?.AutoAllowTools?.Contains(toolName, StringComparer.Ordinal) == true;
    // MCP-сервер локальной генерации (ComfyUI): null — выключен или недоступен чату
    private readonly LocalMediaMcpContext? _localMediaMcp;
    // Локальная генерация: условие как у higgsfield — схема адреса допускает http И рубильник включён
    private bool LocalMediaHttpOn() => _localMediaMcp is { UseHttp: true } && HttpMcpOnNow();
    // MCP-сервер прогона тестов (run_tests): null — выключен или недоступен чату
    private readonly TestsMcpContext? _testsMcp;
    // Прогон тестов: условие как у local-media — схема адреса допускает http И рубильник включён
    private bool TestsHttpOn() => _testsMcp is { UseHttp: true } && HttpMcpOnNow();
    // Потолок одного вызова MCP-инструмента в env хода (см. сборку envOverrides)
    internal const string McpToolTimeoutEnv = "MCP_TOOL_TIMEOUT";
    internal const string McpToolTimeoutMs = "600000";
    // MCP-сервер графа кода (codegraph_find/neighbors/hubs): null — чат вне проекта
    private readonly CodeGraphMcpContext? _codeGraphMcp;
    // MCP-сервер баз знаний Dify (ADR-012, волна 4): null — нет владельца или секция Dify
    // не настроена (тогда dify продолжает ехать записью внешнего базового конфига)
    private readonly DifyMcpContext? _difyMcp;
    // Файловые сабагенты-персоны: план хода — папки --add-dir
    // + pmem-серверы памяти консультантов; вычисляется на каждый ход
    private readonly Func<PersonaAgentsContext?>? _personaAgentsProvider;
    // MCP-серверы личного реестра владельца: вычисляется на каждый ход, чтобы правка
    // реестра применялась без пересоздания адаптера
    private readonly Func<ExternalMcpContext?>? _externalMcpProvider;
    // Браузер (плагин playwright) в этой сессии: false — гасим плагин на запуске CLI
    private readonly bool _browserEnabled;
    // Руки локального проекта (LlmSessionContext.HandsEnabled): решение на ход —
    // HandsActiveNow, от него одного зависят маркер рук и режим прав
    private readonly bool _handsEnabled;
    // Руки у последнего собранного хода — живая смена режима прав (TrySetPermissionModeLive)
    // обязана понизить bypass так же, как запуск
    private volatile bool _lastHandsActive;
    // Строка о понижении bypass уже ушла в ленту: повторять её каждый ход — шум
    private bool _bypassDowngradeNoticed;
    // Реестр CLI-провайдеров: env-оверрайды процесса (ANTHROPIC_BASE_URL и др.)
    // для сторонних моделей; null — всегда родной Claude
    private readonly LlmProviderRegistry? _providers;
    // Резолвер назначений моделей — нужен ради «модели по назначению места» (см. EffectiveModel);
    // null — адаптер собран без него (тесты), тогда пустая модель означает дефолт CLI, как раньше
    private readonly ModelAssignmentResolver? _assignments;
    private readonly ClaudeSubscriptionPool? _subscriptionPool;
    // Драйвер среды исполнения владельца (local / docker-песочница)
    private readonly Execution.IProcessLauncher _launcher;
    // Метка текущего хода — по ней драйвер песочницы добивает процесс внутри контейнера
    private string? _currentTurnId;

    // Модель, которой РЕАЛЬНО идёт ход: CLI называет её в system/init и в message.model
    // каждого ответа (TurnTelemetry.ModelFromEvent). EffectiveModel — лишь намерение, и при
    // пустом слоте он null, из-за чего в телеметрию уходил литерал unknown.
    private string? _turnCliModel;

    // Явная модель хода (per-turn override): голосовой ход на выбранной модели/слоте места
    // chat-voice. null — штатный резолв по UsageKey (модель чата). Ставится в RunTurnAsync
    // (и фолбэк-адаптером до чтения цепочки), сбрасывается в finally RunTurnAsync: ход живёт
    // внутри _turnLock, поэтому поле не гонится. volatile — EffectiveModel/EffectiveTurnChain
    // читаются из других потоков (Capabilities, фолбэк-оркестратор).
    private volatile string? _turnModelOverride;
    // Снимок детской политики ИДУЩЕГО хода (И2′): EffectiveModel читается десятки раз за ход, а политику
    // на запуске читаем один раз (ЗапускХода_ДетскаяПолитикаЧитаетсяОдинРаз). Вне хода — null, чтение живое.
    private volatile ChildPolicySnapshot? _turnChildSnapshot;

    // Сигнатура запуска последнего собранного хода (BuildLaunchSignature) — для сторожей
    // стабильности: два хода чата с одинаковыми свойствами обязаны дать одну сигнатуру
    internal string? LastLaunchSignature { get; private set; }

    // Серверный ход провайдера с NormalizeToolInputArrays идёт через шлюз LLM (ADR-016 §2):
    // ответ модели чинит нормализатор шлюза, ключ провайдера подставляет шлюз и в env процесса
    // не попадает. null (тесты без DI, чат проекта на устройстве) — ход напрямую, как раньше.
    private readonly Gateway.ServerTurnGateway? _serverGateway;
    private readonly string? _llmGatewayApiUrl;
    // Тумблер статистики локальной модели (LocalModelStats:Enabled) — читается живьём
    // (IOptionsMonitor) в момент решения о шлюзе: смена тумблера меняет сигнатуру запуска
    // один раз, и живой локальный процесс CLI перезапускается (предусмотрено фичей).
    // null (тесты без DI) — локальная модель на шлюз не уходит.
    private readonly IOptionsMonitor<LocalModelStatsOptions>? _localModelStats;
    // Шов утечки вызова инструмента в текст: при детекте в text-блоке основного агента
    // сообщаем счётчику хода локальной модели. null (тесты/без DI) — счётчик не копит.
    private readonly IToolCallLeakSink? _leakSink;

    // Заглушки адреса и токена шлюза в env: env входит в сигнатуру запуска, а настоящий токен
    // выдаётся только НОВОМУ процессу (BindGatewayTurn) — иначе сигнатура менялась бы каждый
    // ход и живой процесс не получал бы следующий ход. Длины равны настоящим (Guid "N" и
    // Base64Url 32 байт): оценка командной строки в ApplyBudget считает env вместе с ними.
    private static readonly string GatewayTurnPlaceholder = new('0', 32);
    private static readonly string GatewayTokenPlaceholder = new('0', 43);
    // Авторизация CLI шлюзу не нужна (её заменяет токен хода), но CLI без неё не стартует
    private const string GatewayAuthPlaceholder = "ccs-gateway";

    // Предупреждение о выключенном шлюзе — одно за жизнь процесса: UseServerGateway() зовётся
    // на каждый новый процесс CLI локальной модели, и повторные записи засоряли бы лог.
    // true, как только предупреждение выдано (Interlocked.CompareExchange — потокобезопасно).
    private static int _gatewayDisabledWarned;

    // Сброс флага для тестов (InternalsVisibleTo): статика живёт на процесс, тестам нужен
    // детерминированный старт.
    internal static void ResetGatewayDisabledWarning() => Interlocked.Exchange(ref _gatewayDisabledWarned, 0);

    // Ход провайдера с дефектом tool_use.input — через шлюз. Ход локальной модели — через
    // шлюз, когда включена статистика (LocalModelStats:Enabled): счётчику хода
    // (LocalModelTurnMeter) нужна копия потока запросов, а та доступна только на пути шлюза.
    // Флаг есть, а шлюз выключен — ход идёт напрямую (чат не должен падать из-за костыля),
    // дефект/метрики при этом не компенсируются.
    // Прогон идёт на локальной модели (провайдер IsLocal) — метка ProcessSpec.LocalModel
    internal bool IsLocalModelRun() => _providers?.ResolveByModel(EffectiveModel)?.IsLocal == true;

    internal bool UseServerGateway()
    {
        var provider = _providers?.ResolveByModel(EffectiveModel);
        if (provider is null) return false;
        var needsNormalization = provider.NormalizeToolInputArrays;
        // Правки тела запроса живут только на пути шлюза: late tool blocks и thinking истории (c5266392)
        var needsScrub = provider.ScrubLateToolBlocks || provider.ScrubHistoryThinking || provider.RestoreHistoryThinking;
        var viaLocalStats = provider.IsLocal && _localModelStats?.CurrentValue.Enabled == true;
        if (!needsNormalization && !needsScrub && !viaLocalStats) return false;
        // Ключ — владелец хода (_turnOwnerId), а не Info.OwnerId: у проектной сессии OwnerId пуст
        // по контракту (Models/Session.cs:382), и такой чат на шлюз не уходил (дефект 29.09):
        // ни нормализатора tool_use.input, ни статистики локальных моделей за ход.
        if (_serverGateway is null || string.IsNullOrWhiteSpace(_llmGatewayApiUrl) || string.IsNullOrEmpty(_turnOwnerId))
            return false;
        if (_serverGateway.Enabled) return true;
        // Одно предупреждение за жизнь процесса (см. _gatewayDisabledWarned): повторные
        // вызовы (каждый новый процесс CLI) не пишут в лог.
        if (Interlocked.CompareExchange(ref _gatewayDisabledWarned, 1, 0) == 0)
            (_sessionLog ?? (ILogger?)_log)?.LogWarning(
                needsNormalization || needsScrub
                    ? "Провайдер {Provider} требует нормализатора tool_use.input или правки тела запроса (late tool blocks, thinking истории), но шлюз LLM выключен (LlmGateway:Enabled) — ход идёт напрямую, дефект провайдера не компенсируется"
                    : "Локальная модель {Provider} со включённой статистикой (LocalModelStats:Enabled=true), но шлюз LLM выключен (LlmGateway:Enabled) — ход идёт напрямую, LocalModelStats:Enabled=true не сработает без LlmGateway",
                provider.Key);
        return false;
    }

    // Имена окружения хука потребителей (читает скрипт в ClaudeRuntimeSettings). Префикс CCS_ вне
    // списка ANTHROPIC_*/CLAUDE_*, который сервер вычищает на запуске.
    internal const string ConsumersHookApiEnv = "CCS_HOOK_API";
    internal const string ConsumersHookProjectEnv = "CCS_HOOK_PROJECT";
    internal const string ConsumersHookTokenEnv = "CCS_HOOK_TOKEN";
    internal const string ConsumersHookTokenPlaceholder = "ccs-hook-token-placeholder";

    // Настоящий сервисный токен вместо заглушки — уже после сигнатуры, только новому процессу.
    private void BindConsumersHookToken(IDictionary<string, string> env)
    {
        if (_codeGraphMcp is null || !env.ContainsKey(ConsumersHookTokenEnv)) return;
        env[ConsumersHookTokenEnv] = _codeGraphMcp.TokenFactory();
    }

    // Хук потребителей доедет до процесса CLI: хост не гасит хуки, не песочница и есть http-адрес API
    // (те же условия, что у env хука в RunTurnAsync). Иначе потребителей несёт хвост первого хода.
    private bool ConsumersHookDelivered =>
        ClaudeRuntimeSettings.ConsumersHookRuns(_launcher)
        && _codeGraphMcp is { } g && g.ApiUrl.StartsWith("http://", StringComparison.OrdinalIgnoreCase);

    private string GatewayBaseUrl(string turnId) => $"{_llmGatewayApiUrl!.TrimEnd('/')}/gw/t/{turnId}/llm";

    // Ключи, вычищаемые из унаследованного env хода. У ребёнка (И2) к ним добавляется токен
    // подписки: он живёт в окружении бэкенда (Program.cs) и без чистки доехал бы до ключевого хода.
    // Чистим и при _inheritSystemEnv (там EnvKeysToClear пуст): для ребёнка это не опция.
    private IReadOnlyList<string> TurnClearEnv(ChildPolicySnapshot? childSnapshot)
    {
        var keys = _providers?.EnvKeysToClear ?? LlmProviderRegistry.ProviderEnvKeys;
        if (childSnapshot is null) return keys;
        return LlmProviderRegistry.ProviderEnvKeys.Concat(keys)
            .Append("CLAUDE_CODE_OAUTH_TOKEN").Distinct().ToList();
    }

    // Настоящий токен шлюза новому процессу: заглушки env заменяются уже после сигнатуры.
    // Отзыв — финализация прогона (FinalizeRunAsync) или сбой запуска.
    private (string TurnId, string Token) BindGatewayTurn(IDictionary<string, string> env)
    {
        var start = _serverGateway!.Start(_turnOwnerId!, Info.Id, EffectiveModel);
        if (start.Token is not { } issued)
            throw new InvalidOperationException(start.FailureText ?? "Шлюз LLM не выдал ходу маршрут.");
        env["ANTHROPIC_BASE_URL"] = GatewayBaseUrl(issued.Grant.TurnId);
        env["ANTHROPIC_CUSTOM_HEADERS"] = env["ANTHROPIC_CUSTOM_HEADERS"].Replace(GatewayTokenPlaceholder, issued.Token);
        return (issued.Grant.TurnId, issued.Token);
    }

    // Живой процесс получает следующий ход, только пока шлюз принимает его токен: потолок
    // жизни TurnTokenService (страховка от потерянного отзыва) мог снять токен, а сигнатура
    // по заглушкам этого не видит. Процесс без шлюза — без ограничений.
    private bool GatewayTokenAlive(CliRun run) =>
        run.GatewayTurnId is null || _serverGateway?.IsAlive(run.GatewayTurnId, run.GatewayToken!) == true;

    // Фактический ключ апстрима прогона («учётка хода», SP1): источник правды — модель.
    // ResolveByModel(EffectiveModel) дал провайдера — его ключ. Модель родная (null) —
    // Info.Provider доверяется, только если он НЕ ключ стороннего провайдера
    // (GetByKey(Info.Provider) is null): тогда это "claude" или аккаунт пула. Stale сторонний
    // ключ при родной модели → "claude": родной ход не приписывается стороннему (инвариант
    // «не занижать расход Claude»). Ключ пишется как есть, суффикс "-direct" не срезается.
    internal string ComputeUpstreamProviderKey()
    {
        if (_providers is not null)
        {
            if (_providers.ResolveByModel(EffectiveModel) is { } provider) return provider.Key;
            if (!string.IsNullOrWhiteSpace(Info.Provider) && _providers.GetByKey(Info.Provider) is null)
                return Info.Provider;
        }
        return "claude";
    }

    // Фактический апстрим хода для ResultMessage: через шлюз — текущий маршрут токена хода
    // (в нём и ротация аккаунта посреди хода; ключ = ProviderKey ?? SubscriptionKey). Модель —
    // только из маршрута Provider: её переписал шлюз, сессия её не знает. У маршрута Subscription
    // Model — подсказка `--model` клиента (UpstreamSelector.SelectRoute), шлюз её не переписывает:
    // это не модель апстрима, и в расход она не идёт — модель родного хода берётся из modelUsage
    // CLI (UsageModel в ResultMessage), иначе деградирует до алиаса или «default». Токен отозван
    // (потолок жизни) — резерв: ключ, посчитанный при старте прогона. Прямой прогон — тот же ключ
    // из CliRun.
    private (string? Provider, string? Model) UpstreamOfRun(CliRun run)
    {
        if (run.GatewayTurnId is { } turnId && _serverGateway?.CurrentRoute(turnId) is { } route)
            return (route.ProviderKey ?? route.SubscriptionKey,
                route.Kind == Gateway.GatewayUpstreamKind.Provider ? route.Model : null);
        return (run.UpstreamProvider, null);
    }

    // Спан идущего хода — чтобы дописать в него фактическую модель, когда CLI её назовёт.
    // Тег ставится в двух местах, но никогда одновременно: при старте хода (до запуска
    // процесса, поток RunTurnAsync) и потом из ридера stdout, пока RunTurnAsync ждёт
    // завершения. Ссылка на уже закрытый спан безвредна: SetTag после Stop ничего не
    // меняет — спан к тому моменту экспортирован.
    private Activity? _turnActivity;

    public ClaudeSession(Session info, LlmSessionContext context,
        string? mcpConfigPath = null, IAgentPromptSource? agentPrompt = null,
        ICommandExpansion? commandExpansion = null,
        ISkillSnapshotSource? skillSnapshot = null,
        IWorkspaceDatasetLookup? workspaceStore = null, string[]? disallowedTools = null,
        LlmProviderRegistry? providers = null,
        ClaudeSubscriptionPool? subscriptionPool = null,
        FileWatcherOptions? fileWatcherOptions = null,
        TimeSpan? bgLingerTimeout = null,
        string? falMcpApiKey = null,
        string? glifMcpToken = null,
        ModelAssignmentResolver? assignments = null,
        FileChangeAttributor? fileChangeAttributor = null,
        ILogger? logger = null,
        ILogger<ClaudeSession>? sessionLogger = null,
        Gateway.ServerTurnGateway? serverGateway = null,
        IOptionsMonitor<LocalModelStatsOptions>? localModelStats = null,
        IToolCallLeakSink? leakSink = null)
    {
        _serverGateway = serverGateway;
        _localModelStats = localModelStats;
        _leakSink = leakSink;
        _llmGatewayApiUrl = context.LlmGatewayApiUrl;
        _log = logger;
        _sessionLog = sessionLogger;
        _providers = providers;
        _assignments = assignments;
        _subscriptionPool = subscriptionPool;
        _bgLingerTimeout = bgLingerTimeout ?? TimeSpan.FromMinutes(30);
        Info = info;
        _turnOwnerId = context.OwnerId ?? info.OwnerId;
        _childPolicy = context.ChildPolicyProvider;
        _pluginDirSource = context.PluginDirSource;
        _pluginProject = context.Project;
        _rootPath = context.RootPath;
        _mainRootPath = context.MainRootPath;
        _serverContent = context.ServerContent;
        _transcriptOnServer = context.TranscriptOnServer;
        _serverContentRoot = context.ContentRootPath;
        _dataDir = context.DataDir;
        // Признак вики владельца — ровно один раз на сессию (см. объявление поля): не на ход.
        _wikiExistsForOwner = _dataDir is not null && _turnOwnerId is { Length: > 0 } wikiOwner
            && WikiPaths.IsInitialized(_dataDir, wikiOwner);
        _onMessage = context.OnMessage;
        _mcpConfigPath = mcpConfigPath;
        _systemPromptViaFile = context.SystemPromptViaFile;
        _falMcpApiKey = falMcpApiKey;
        _glifMcpToken = glifMcpToken;
        _rawSystemPrompt = context.RawSystemPrompt;
        _builtInSystemPrompt = context.BuiltInSystemPrompt;
        _agentPrompt = agentPrompt;
        _commandExpansion = commandExpansion;
        _skillSnapshot = skillSnapshot;
        _wkStore = workspaceStore;
        _permissionRules = context.PermissionRules;
        _tasksMcp = context.TasksMcp;
        _notesMcp = context.NotesMcp;
        _personaProvider = context.PersonaProvider;
        _memoryMcp = context.MemoryMcp;
        _chatContextProvider = context.ChatContextProvider;
        _events = context.Events;
        _frameSource = context.FrameSource;
        _cliConfigRoot = context.CliConfigRoot;
        _personasMcp = context.PersonasMcp;
        _workspaceMcp = context.WorkspaceMcp;
        _notificationsMcp = context.NotificationsMcp;
        _modulesMcp = context.ModulesMcp;
        _widgetsMcp = context.WidgetsMcp;
        _watchMcp = context.WatchMcp;
        _tutorMcp = context.TutorMcp;
        _webSearchMcp = context.WebSearchMcp;
        _architectureMcp = context.ArchitectureMcp;
        _higgsfieldMcp = context.HiggsfieldMcp;
        _imageEditorMcp = context.ImageEditorMcp;
        _audioEditorMcp = context.AudioEditorMcp;
        _videoEditorMcp = context.VideoEditorMcp;
        _pluginsMcp = context.PluginsMcp;
        _turnContextMcp = context.TurnContextMcp;
        _localMediaMcp = context.LocalMediaMcp;
        _testsMcp = context.TestsMcp;
        _httpMcpActive = context.HttpMcpActive;
        _httpMcpEnabled = context.HttpMcpEnabledProvider;
        _codeGraphMcp = context.CodeGraphMcp;
        _difyMcp = context.DifyMcp;
        _personaAgentsProvider = context.PersonaAgentsProvider;
        _externalMcpProvider = context.ExternalMcpProvider;
        _browserEnabled = context.BrowserEnabled;
        _handsEnabled = context.HandsEnabled;
        _launcher = context.Launcher ?? Execution.LocalProcessRunner.Instance;
        // Ф3: флаг «координатор не пишет код» — из контекста запуска, один расчёт на сессию
        _coordinatorNoCode = context.CoordinatorNoCode;
        // Ф4-доработка (R-Ф4, П6): чистый признак координатора фичи — для stdio-отката notes
        _featureCoordinator = context.FeatureCoordinator;
        // ADR-043 §3: роль оркестратора — из контекста запуска, единственный расчёт в фабрике
        _orchestratorRole = context.OrchestratorRole;
        // Запреты конфига + ограничения возможностей персоны (ExtraDisallowedTools)
        _disallowedTools = context.ExtraDisallowedTools is { Count: > 0 } extra
            ? [.. (disallowedTools ?? []), .. extra]
            : disallowedTools ?? [];
        // Пока подключён наш MCP tasks-server, запрещаем ЧТЕНИЕ встроенного трекера
        // claude.ai: он дублирует mcp__tasks__* и путает модель (haiku звал TaskGet/TaskList
        // вместо tasks_get/tasks_list, получал «No tasks» и бросал задачу). Без задач
        // в сессии — не трогаем.
        if (context.TasksMcp is not null)
            _disallowedTools = [.. _disallowedTools, .. BuiltInTaskReadTools];
        // План хода (TaskCreate/TaskUpdate) закрыт только исполнителю задачи — см. коммент
        // у BuiltInTaskPlanTools. Условие идёт по свойству СЕССИИ, а не хода: _disallowedTools
        // считается один раз в конструкторе и в сигнатуру прогона (BuildLaunchSignature)
        // попадает стабильным — мерцания сигнатуры и перезапуска CLI тут не возникает.
        if (info.TaskExecution)
            _disallowedTools = [.. _disallowedTools, .. BuiltInTaskPlanTools];
        // Браузер не положен персоне по роли — закрываем оба канала (плагин + коннектор)
        if (!_browserEnabled)
            _disallowedTools = [.. _disallowedTools, .. BrowserTools];
        _fileChangeAttributor = fileChangeAttributor;
        _fileWatcher = new TurnFileWatcher(_rootPath, _onMessage, fileWatcherOptions,
            fileChangeAttributor, info.Id);
    }

    // Объединённый MCP-конфиг хода: серверы из базового конфига (dify — только пока секция
    // Dify не настроена: с волны 4 ADR-012 он объявляется продуктовым узлом ниже, а внешний
    // dify-узел перекрывается) + tasks-server с контекстом сессии; для сессий сторонних провайдеров —
    // ещё и user-scope серверы из ~/.claude.json (fal-ai и др.: изолированный
    // CLAUDE_CONFIG_DIR их не видит). null → базовый конфиг как есть.
    // Возвращает путь temp-конфига и отсортированный набор ключей серверов — ключи входят
    // в сигнатуру прогона (сам путь и содержимое меняются каждый ход: новый файл, свежий JWT)
    // turnText в параметрах больше нет: текст хода не имеет права влиять на состав инструментов
    // (гейт WriteIntentGate менял его между ходами → перезапуск процесса со всеми MCP)
    // ServerKeys — строка сигнатуры («ключ:отпечаток-состава»), НЕ список серверов: отпечаток
    // сам содержит запятые, парсить его нельзя. ServerNames — плоский список ключей для
    // показа человеку (снимок промпта хода).
    // hands — решение HandsActiveNow этого хода (свойство сессии): маркер рук вместо узла и
    // ни одного stdio-узла в конфиге.
    private (string? Path, string ServerKeys, IReadOnlyList<string> ServerNames) BuildTurnMcpConfig(
        string? datasetId, PersonaAgentsContext? personaAgents = null, bool hands = false)
    {
        // Рубильник Mcp:HttpTransport спрашивается на ХОД (HttpMcpEnabledProvider, а не
        // захваченный при создании адаптера bool): контекст живёт столько же, сколько адаптер,
        // и замороженное решение не доезжало бы до уже поднятых чатов — откат требовал
        // рестарта бэкенда (техдолг ADR-012 §1). Смена значения меняет конфиг хода и
        // отпечаток транспорта в сигнатуре — процесс CLI перезапустится штатно, как при
        // любом изменении shapes. UseHttp в контекстах — СХЕМА адреса (стабильна),
        // решение хода = UseHttp && httpOn.
        var httpOn = HttpMcpOnNow();
        var tasksHttp = _tasksMcp is { UseHttp: true } && httpOn;
        var notesHttp = _notesMcp is { UseHttp: true } && httpOn;
        var memoryHttp = _memoryMcp is { UseHttp: true } && httpOn;
        var personasHttp = _personasMcp is { UseHttp: true } && httpOn;
        var workspaceHttp = _workspaceMcp is { UseHttp: true } && httpOn;
        var notificationsHttp = _notificationsMcp is { UseHttp: true } && httpOn;
        var widgetsHttp = _widgetsMcp is { UseHttp: true } && httpOn;
        var codeGraphHttp = _codeGraphMcp is { UseHttp: true } && httpOn;
        var difyHttp = _difyMcp is { UseHttp: true } && httpOn;
        // Сторожа чатов: stdio-ветки отката НЕТ (node-сервера не существовало) — при
        // негодном для http адресе или выключенном рубильнике тулсет ходу не объявляется
        var hasWatch = WatchHttpOn();
        // Репетитор ребёнка: stdio-ветки нет, у взрослого контекста нет вовсе. В KeepMcpServers-срез
        // не входит сознательно: это единственный сервер детского хода, а его состав и так минимален
        var hasTutor = TutorHttpOn();
        // Веб-поиск: та же история — stdio-ветки нет, контекста нет вовсе при пустом
        // Perplexity:ApiKey (тогда схемы web_search/web_read не занимают окно модели)
        var hasWebSearch = WebSearchHttpOn();
        // Архитектура: та же история — сервер рождён в Kestrel, stdio-ветки нет
        var hasArchitecture = ArchitectureHttpOn();
        // Higgsfield: та же история — stdio-ветки нет, контекста нет вовсе когда инстанс не
        // подключён или персона ReadOnly
        var hasHiggsfield = HiggsfieldHttpOn();
        // Редактор картинок: stdio-ветки нет, контекста нет вне чата картинки
        var hasImageEditor = ImageEditorHttpOn();
        // Звук: как у редактора картинок — stdio-ветки нет
        var hasAudioEditor = AudioEditorHttpOn();
        // Видео: как у звука — stdio-ветки нет
        var hasVideoEditor = VideoEditorHttpOn();
        // Плагины build-it-yourself (ADR-031, шаг 4.1): stdio-ветки нет, сервер в любом чате владельца
        var hasPlugins = PluginsHttpOn();
        var hasTurnContext = TurnContextHttpOn();
        // Локальная генерация: stdio-ветки нет, контекста нет при выключенном LocalMedia:Enabled
        var hasLocalMedia = LocalMediaHttpOn();
        // Прогон тестов: stdio-ветки нет, контекста нет у локального проекта и RO-персоны
        var hasTests = TestsHttpOn();
        // Сборка (dev: build): гейты те же, что у tests, — один контекст на оба узла; урезается
        // TrimMcpServers отдельно
        var hasDev = TestsHttpOn();
        // pmem-консультанты приезжают списком на каждый ход — рубильник для них тот же живой
        bool ConsultantHttp(ConsultantMemoryServer c) => c.UseHttp && httpOn;
        // tasks/notes/personas живут в Kestrel (ADR-012, фаза 2 волна 2), но пути их
        // stdio-серверов всё равно резолвим у откатившихся (http-ветка не выбрана): ход обязан
        // объявить прежний node-сервер, а не остаться без инструмента
        var tasksServerPath = _tasksMcp is not null && !tasksHttp
            ? MapMcpPath(TasksServerLocator.FindTasksServerPath()) : null;
        var hasTasks = _tasksMcp is not null && (tasksHttp || tasksServerPath is not null);
        var notesServerPath = _notesMcp is not null && !notesHttp
            ? MapMcpPath(NotesServerLocator.FindNotesServerPath()) : null;
        // Ф4-доработка (R-Ф4, П6): гейт координатора фичи (NotesToolset.FeatureCoordinatorDenied)
        // живёт только в HTTP-тулсете; замороженный stdio-сервер notes ходит в REST
        // (NotesController → NotesService) без признака чата-координатора — обход П6.
        // На откате (notesHttp=false) координатору фичи notes НЕ объявляется вовсе —
        // симметрично privateStdioMemoryBlocked (ниже). Признак — свойство ЗАПУСКА
        // (TurnLaunchContextFactory.Compose, как у --disallowedTools Ф3): смена между
        // ходами меняет состав серверов → сигнатура запуска → CLI пересоздаётся штатно.
        // Личные заметки координатор на откате теряет — принятая цена отката, http-ветка
        // их сохраняет (гейт на вызове различает источник).
        var hasNotes = _notesMcp is not null
            && (notesHttp || (notesServerPath is not null && !_featureCoordinator));
        var hasConsultants = personaAgents is { MemoryServers.Count: > 0 };
        // Память живёт в Kestrel (ADR-012, фаза 2), но путь stdio-сервера всё равно нужен
        // отложившимся на stdio: сам сервер чата без http И любой pmem-консультант без http
        // обязаны получить node-файл, а не остаться без инструмента
        var hasStdioMemory = (_memoryMcp is not null && !memoryHttp)
            || personaAgents?.MemoryServers.Any(s => !ConsultantHttp(s)) == true;
        var memoryServerPath = _memoryMcp is not null || hasConsultants
            ? (hasStdioMemory ? MapMcpPath(MemoryServerLocator.FindMemoryServerPath()) : null) : null;
        // Приватный чат не пишет в общую память в ЛЮБОМ транспорте: гейт приватности стоит только в
        // http-тулсете, замороженный node-сервер (stdio) его не знает и пишет в team-memory
        // сервисным JWT владельца. Fail-closed: на откате приватному чату memory не объявляется
        // (признак — свойство сессии, не хода: сигнатура запуска стабильна)
        var privateStdioMemoryBlocked = Info.PrivateToUserId is not null;
        var hasMemory = _memoryMcp is not null
            && (memoryHttp || (memoryServerPath is not null && !privateStdioMemoryBlocked));
        var personasServerPath = _personasMcp is not null && !personasHttp
            ? MapMcpPath(PersonasServerLocator.FindPersonasServerPath()) : null;
        // Замороженный stdio-сервер персон ходит в REST без гейта приватной сессии: приватному чату
        // на откате он не объявляется (симметрично privateStdioMemoryBlocked)
        var hasPersonas = _personasMcp is not null
            && (personasHttp || (personasServerPath is not null && !privateStdioMemoryBlocked));
        // wsp/notifications/codegraph живут в Kestrel (ADR-012, фаза 2 волна 3), но пути их
        // stdio-серверов резолвим у откатившихся — как у tasks/notes/personas
        var workspaceServerPath = _workspaceMcp is not null && !workspaceHttp
            ? MapMcpPath(WorkspaceServerLocator.FindWorkspaceServerPath()) : null;
        var hasWorkspace = _workspaceMcp is not null && (workspaceHttp || workspaceServerPath is not null);
        var notificationsServerPath = _notificationsMcp is not null && !notificationsHttp
            ? MapMcpPath(NotificationsServerLocator.FindNotificationsServerPath()) : null;
        var hasNotifications = _notificationsMcp is not null && (notificationsHttp || notificationsServerPath is not null);
        // Виджеты живут в Kestrel (ADR-012), но путь stdio-сервера всё равно резолвим:
        // при негодном для http адресе или выключенном рубильнике ход обязан объявить
        // прежний node-сервер, а не остаться без инструмента
        var widgetsServerPath = _widgetsMcp is not null && !widgetsHttp
            ? MapMcpPath(WidgetsServerLocator.FindWidgetsServerPath()) : null;
        var hasWidgets = _widgetsMcp is not null && (widgetsHttp || widgetsServerPath is not null);
        var codeGraphServerPath = _codeGraphMcp is not null && !codeGraphHttp
            ? MapMcpPath(CodeGraphServerLocator.FindCodeGraphServerPath()) : null;
        var hasCodeGraph = _codeGraphMcp is not null && (codeGraphHttp || codeGraphServerPath is not null);
        // dify живёт в Kestrel (ADR-012, волна 4), но путь его stdio-ветки (mcp-dify/dist,
        // сборка tsc — в git не живёт) всё равно нужен откатившимся: без dist откат
        // деградирует до записи внешнего базового конфига, а не теряет инструмент
        var difyServerPath = _difyMcp is not null && !difyHttp
            ? MapMcpPath(DifyServerLocator.FindDifyServerPath()) : null;
        var hasDify = _difyMcp is not null && (difyHttp || difyServerPath is not null);
        // Каскад отката dify упёрся в несобранный mcp-dify/dist: узел не встанет ни http
        // (рубильник), ни stdio — остаётся только внешняя запись базового конфига, а если её
        // нет, инструмент пропадает МОЛЧА (deploy-agent.ps1 помечает сборку dify как skipped,
        // т.е. свежий деплой — штатный случай). ADR-012 обещает деградацию до внешней записи,
        // а не потерю — предупреждаем хозяина инстанса явно
        if (_difyMcp is not null && !difyHttp && difyServerPath is null)
            Console.Error.WriteLine("[ClaudeSession] WARN: секция Dify настроена, http-транспорт недоступен "
                + "(Mcp:HttpTransport=false либо не-http адрес), но stdio-ветка dify недоступна "
                + "(mcp-dify/dist не собран) — без внешней записи базового конфига инструменты баз знаний "
                + "пропадут. Соберите mcp-dify (npm run build) или верните Mcp:HttpTransport=true.");
        var hasDataset = !string.IsNullOrEmpty(datasetId);
        var hasModules = _modulesMcp is { Servers.Count: > 0 };
        var hasFalAi = !string.IsNullOrEmpty(_falMcpApiKey);
        var hasGlif = !string.IsNullOrEmpty(_glifMcpToken);
        var userServers = LoadUserScopeMcpServers();
        // Личный реестр владельца: состав решается по owner/project/persona в SessionManager,
        // от свойств хода не зависит (иначе сигнатура запуска «мерцала» бы между ходами)
        var externalMcp = _externalMcpProvider?.Invoke();
        var hasExternal = externalMcp is { Servers.Count: > 0 };
        // Селективное урезание набора MCP для локального провайдера с TrimMcpServers=true.
        // Поставщик выводится из EffectiveModel — свойство сессии, не хода (инвариант
        // McpToolsetStabilityTests: состав tools/list стабилен в пределах одной сессии).
        // Замер 2026-09-05 на qwen3.8-27b (окно 245 760, CTX=huge): полный набор тянет 46 480
        // входных токенов и роняет генерацию вдвое (21.7 ток/с против 48 ток/с без MCP),
        // а локальный исполнитель задач без tasks не закрывает задачу через tasks_complete.
        // Белый список KeepMcpServers в LlmProviderConfig выделяет ровно нужные серверы
        // (у локального провайдера по умолчанию ["tasks"]), остальные гасятся выборочно. Пустой список
        // = прежнее «всё или ничего» (гасится всё). Родной Claude и облачные
        // провайдеры не задеты (TrimMcpServers=false по умолчанию).
        var light = LightProfile;
        var trimMcp = light is { TrimMcpServers: true };
        if (trimMcp)
        {
            bool Keep(string key) => light!.KeepMcpServers
                .Contains(key, StringComparer.OrdinalIgnoreCase);
            hasTasks = hasTasks && Keep("tasks");
            hasNotes = hasNotes && Keep("notes");
            hasMemory = hasMemory && Keep("memory");
            hasPersonas = hasPersonas && Keep("personas");
            hasWorkspace = hasWorkspace && Keep("wsp");
            hasNotifications = hasNotifications && Keep("notifications");
            hasWidgets = hasWidgets && Keep("widgets");
            hasCodeGraph = hasCodeGraph && Keep("codegraph");
            hasDify = hasDify && Keep("dify");
            hasWatch = hasWatch && Keep("watch");
            hasWebSearch = hasWebSearch && Keep("websearch");
            hasArchitecture = hasArchitecture && Keep("architecture");
            hasHiggsfield = hasHiggsfield && Keep("higgsfield");
            hasImageEditor = hasImageEditor && Keep(McpEndpoints.ImageEditorName);
            hasAudioEditor = hasAudioEditor && Keep(McpEndpoints.AudioEditorName);
            hasVideoEditor = hasVideoEditor && Keep(McpEndpoints.VideoEditorName);
            hasPlugins = hasPlugins && Keep(McpEndpoints.PluginsName);
            hasTurnContext = hasTurnContext && Keep(McpEndpoints.TurnContextName);
            hasLocalMedia = hasLocalMedia && Keep("local-media");
            hasTests = hasTests && Keep(McpEndpoints.TestsName);
            hasDev = hasDev && Keep(McpEndpoints.DevName);
            hasConsultants = hasConsultants && Keep("consultants");
            hasModules = hasModules && Keep("modules");
            hasFalAi = hasFalAi && Keep("fal-ai");
            hasGlif = hasGlif && Keep("glif");
            if (!Keep("user")) userServers = null;
            if (!Keep("external")) { externalMcp = null; hasExternal = false; }
        }
        // В пилоте даже одноимённый внешний сервер не заменяет продуктовый: его тулсет
        // не проходит через наш KeepMcpTools. Другие trim-профили фильтруют базовый файл
        // тем же финальным рубежом, в том числе если иных серверов ходу не выдали.
        var hasBaseMcp = light is not { McpPilotActive: true } && File.Exists(_mcpConfigPath);
        if (!(trimMcp && hasBaseMcp)
            && !hasTasks && !hasNotes && !hasMemory && !hasPersonas && !hasWorkspace && !hasNotifications
            && !hasWidgets && !hasCodeGraph && !hasDify && !hasDataset && !hasModules && !hasFalAi && !hasGlif
            && !hasHiggsfield && !hasImageEditor && !hasAudioEditor && !hasVideoEditor && !hasPlugins && !hasTurnContext && !hasLocalMedia && !hasTests && !hasDev && userServers is null
            && !hasExternal && !hasWatch && !hasTutor && !hasWebSearch && !hasArchitecture && !hands
            && !(hasConsultants && (memoryServerPath is not null
                || personaAgents!.MemoryServers.Any(ConsultantHttp)))) return (null, "", []);

        try
        {
            var servers = new System.Text.Json.Nodes.JsonObject();
            // Отпечаток СОСТАВА инструментов сервера (ключ сервера → суффикс сигнатуры).
            // Per-turn env, меняющие набор tools (PERSONAS_WRITE/MENTIONS, WORKSPACE_WRITE,
            // TASKS_EXECUTE, …), не попадают в токены/URL (те исключены из сигнатуры как
            // изменчивые). Без этого отпечатка смена, напр., PERSONAS_WRITE 0→1 не меняла
            // сигнатуру запуска — ход уходил в живой процесс доживания, personas_create там
            // так и не поднимался («No such tool available»). Копится параллельно servers,
            // вклеивается в ServerKeys ниже.
            var shapes = new Dictionary<string, string>(StringComparer.Ordinal);

            // User-scope серверы (только у сторонних провайдеров) — первыми:
            // одноимённые из базового конфига ниже их перекроют
            if (userServers is not null)
                foreach (var (key, val) in userServers)
                    if (val?.DeepClone() is { } clone && AdaptServerForRuntime(key, clone))
                        servers[key] = clone;

            // Серверы из базового конфига. dify — историческое исключение: пока секция Dify
            // не настроена, он живёт только здесь (с инжекцией dataset id ниже); настроена —
            // продуктовый узел волны 4 ниже его перекрывает, и запись здесь пропускается
            // с логом, чтобы хозяин инстанса видел, что внешний узел больше не действует
            if (hasBaseMcp)
            {
                var baseDoc = System.Text.Json.Nodes.JsonNode.Parse(File.ReadAllText(_mcpConfigPath!));
                if (baseDoc?["mcpServers"] is System.Text.Json.Nodes.JsonObject baseServers)
                {
                    foreach (var (key, val) in baseServers)
                    {
                        var clone = val?.DeepClone();
                        if (clone is null || !AdaptServerForRuntime(key, clone)) continue;
                        if (key == "dify")
                        {
                            if (hasDify)
                            {
                                Console.Error.WriteLine("[ClaudeSession] Запись dify базового конфига перекрыта "
                                    + "продуктовым сервером (ADR-012, волна 4): ключ и адрес — секция Dify appsettings");
                                continue;
                            }
                            if (hasDataset && clone["env"] is { } env)
                            {
                                env["DIFY_DEFAULT_DATASET_ID"] = datasetId;
                                env["DIFY_SEARCH_ONLY"] = "true";
                            }
                        }
                        servers[key] = clone;
                    }
                }
            }

            // Серверы личного реестра владельца — сразу после базового конфига: одноимённая
            // запись реестра перекрывает наследство из .mcp.json (человек правил реестр
            // осознанно, а глобальный файл — на весь инстанс), а встроенные серверы продукта
            // ставятся ниже и всё равно выигрывают (их ключи в реестре зарезервированы).
            if (hasExternal)
            {
                foreach (var srv in externalMcp!.Servers)
                {
                    var node = new System.Text.Json.Nodes.JsonObject();
                    if (string.Equals(srv.Transport, "stdio", StringComparison.OrdinalIgnoreCase))
                    {
                        node["command"] = srv.Command ?? "";
                        var argsArr = new System.Text.Json.Nodes.JsonArray();
                        foreach (var arg in srv.Args) argsArr.Add(arg);
                        node["args"] = argsArr;
                        if (srv.Env.Count > 0)
                        {
                            var envObj = new System.Text.Json.Nodes.JsonObject();
                            foreach (var (name, value) in srv.Env) envObj[name] = value;
                            node["env"] = envObj;
                        }
                    }
                    else
                    {
                        node["type"] = srv.Transport.ToLowerInvariant();
                        node["url"] = srv.Url ?? "";
                        if (srv.Headers.Count > 0)
                        {
                            var headersObj = new System.Text.Json.Nodes.JsonObject();
                            foreach (var (name, value) in srv.Headers) headersObj[name] = value;
                            node["headers"] = headersObj;
                        }
                    }
                    if (srv.AlwaysLoad) node["alwaysLoad"] = true;
                    // Та же адаптация к среде, что у наследства: в песочнице переписываются
                    // loopback-адреса и хостовые пути; непереводимый путь → сервер пропускается
                    if (!AdaptServerForRuntime(srv.Key, node)) continue;
                    servers[srv.Key] = node;
                    // Отпечаток: alwaysLoad меняет момент подключения, AuthVersion — заголовки,
                    // запечённые в файл конфига на старте процесса. Сам секрет в сигнатуру не идёт.
                    shapes[srv.Key] = $"a{(srv.AlwaysLoad ? 1 : 0)}:v{srv.AuthVersion}";
                }
            }

            // Продуктовый HTTP-сервер fal-ai (генерация изображений/видео): инжектится из
            // Fal:McpApiKey одинаково для хоста и песочницы (паритет сред). Ставим ПОСЛЕ
            // user-scope и базового конфига — одноимённый сервер оттуда перекрывается,
            // ключ не задваивается.
            if (hasFalAi)
            {
                servers["fal-ai"] = new System.Text.Json.Nodes.JsonObject
                {
                    ["type"] = "http",
                    ["url"] = "https://mcp.fal.ai/mcp",
                    ["headers"] = new System.Text.Json.Nodes.JsonObject
                    {
                        ["Authorization"] = $"Bearer {_falMcpApiKey}",
                    },
                };
            }

            // Продуктовый HTTP-сервер glif (агентская генерация медиа, glif.app): инжектится из
            // Glif:McpToken тем же путём, что fal-ai — паритет хост/песочница, ПОСЛЕ user-scope
            // и базового конфига (одноимённый сервер оттуда перекрывается)
            if (hasGlif)
            {
                servers["glif"] = new System.Text.Json.Nodes.JsonObject
                {
                    ["type"] = "http",
                    ["url"] = "https://glif.app/api/mcp",
                    ["headers"] = new System.Text.Json.Nodes.JsonObject
                    {
                        ["Authorization"] = $"Bearer {_glifMcpToken}",
                    },
                };
            }

            if (hasTasks)
            {
                // ИНВАРИАНТ: состав инструментов сервера не зависит от хода. tasks_run_executor
                // подключён ВСЕГДА; анти-рекурсия (запуск исполнителя с делегированного хода и
                // с реакционного авто-хода постановщика) проверяется бэкендом по актуальному
                // состоянию сессии — [DenyOnDelegatedTurn] на TasksController.Execute (REST)
                // и DelegatedTurnGate в TasksToolset (http, ADR-012 волна 2: MVC-атрибут на
                // McpTransportController не применяется вовсе — тулсет зовёт сервисы через DI).
                // Было наоборот: env TASKS_EXECUTE входил в сигнатуру запуска, поэтому
                // чередование обычного и делегированного хода убивало процесс CLI со всеми
                // MCP-серверами («Stream closed»), а инструмент то появлялся, то исчезал.
                const string tasksExecute = "1";
                // Кросс-проектные ProjectTasks-привязки текущей персоны: доступ к задачам
                // ДРУГИХ проектов владельца (extraProjectIdsCsv), подмножество только для
                // чтения — extraReadOnlyCsv (create/update/delete там запрещены)
                // hasTasks ⇒ _tasksMcp не null (см. резолв пути выше), но связь через
                // промежуточный флаг компилятор не видит — идём через ?., чтобы инвариант
                // не держался на подавлении nullable-анализа
                var extraProjectIdsCsv = _tasksMcp?.ExtraProjectIds is { Count: > 0 } extraIds
                    ? string.Join(",", extraIds) : "";
                var extraReadOnlyCsv = _tasksMcp?.ExtraProjectIdsReadOnly is { Count: > 0 } extraRo
                    ? string.Join(",", extraRo) : "";
                // Токен — фабрикой на каждую сборку конфига (ADR-012 волна 2, как widgets/
                // memory): захваченный строкой JWT у долгоживущего чата истекал — stdio-сервер
                // начинал получать 401, http-эндпоинт отвечал бы 401 на initialize, и задачи
                // пропадали у модели молча
                var tasksToken = _tasksMcp!.TokenFactory();
                servers["tasks"] = tasksHttp
                    // HTTP-ветка (ADR-012, фаза 2): сессия-вызыватель едет хвостом URL — по ней
                    // тулсет резолвит проект/персону/привязки; env больше нет, их роль выполняет
                    // хвост и владелец из claim sub. alwaysLoad как у stdio-ветки.
                    ? new System.Text.Json.Nodes.JsonObject
                    {
                        ["type"] = "http",
                        ["url"] = McpEndpoints.EndpointFor(_tasksMcp.ApiUrl, McpEndpoints.TasksName, Info.Id),
                        ["headers"] = new System.Text.Json.Nodes.JsonObject
                        {
                            ["Authorization"] = $"Bearer {tasksToken}",
                            [McpEndpoints.CallerSessionHeader] = Info.Id,
                        },
                        ["alwaysLoad"] = true,
                    }
                    // Fail-closed (не-http адрес, рубильник Mcp:HttpTransport) — прежний
                    // stdio-сервер на node: инструмент у модели остаётся
                    : new System.Text.Json.Nodes.JsonObject
                    {
                        ["command"] = "node",
                        ["args"] = new System.Text.Json.Nodes.JsonArray { tasksServerPath! },
                        // alwaysLoad как у memory/personas/wsp: при ленивом подключении первый вызов
                        // в ходе падает «No such tool available» (claude-code#19282), а аккаунт-
                        // коннекторы claude.ai переводят CLI в режим deferred-tools, где ленивый
                        // сервер и вовсе прячет инструменты от модели. В истории прода этим
                        // объясняются карточки «No such tool available: mcp__tasks__*» при живом
                        // сервере. Цена — node-процесс на каждый ход, стартует параллельно.
                        ["alwaysLoad"] = true,
                        ["env"] = new System.Text.Json.Nodes.JsonObject
                        {
                            ["TASKS_API_URL"] = _tasksMcp.ApiUrl,
                            ["TASKS_API_TOKEN"] = tasksToken,
                            ["TASKS_PROJECT_ID"] = _tasksMcp.ProjectId ?? "",
                            // Происхождение создаваемых задач: чат-источник и персона-постановщик.
                            // Берём из Info на каждый ход (как NOTES_SESSION_ID) — PersonaId сессии
                            // меняется по ходу разговора (SetPersona, смена спикера в группе)
                            ["TASKS_SESSION_ID"] = Info.Id,
                            ["TASKS_SELF_PERSONA_ID"] = Info.PersonaId ?? "",
                            ["TASKS_EXECUTE"] = tasksExecute,
                            ["TASKS_EXTRA_PROJECT_IDS"] = extraProjectIdsCsv,
                            ["TASKS_EXTRA_PROJECT_IDS_READONLY"] = extraReadOnlyCsv,
                        },
                    };
                // Кросс-проектные скоупы влияют на видимость/доступность задач других проектов,
                // транспорт — на сам способ доставки; оба в сигнатуру запуска — смена привязок
                // и переключение рубильника обязаны пробить доживание живого процесса. Скоупы
                // меняются при смене персоны/привязок, а не от хода к ходу, поэтому процесс
                // от них не «мерцает». Пустые скоупы не оставляют пустых сегментов (tasks:t:stdio).
                shapes["tasks"] = extraProjectIdsCsv.Length == 0 && extraReadOnlyCsv.Length == 0
                    ? $"t:{(tasksHttp ? "http" : "stdio")}"
                    : $"{extraProjectIdsCsv}:{extraReadOnlyCsv}:t:{(tasksHttp ? "http" : "stdio")}";
            }

            if (hasNotes)
            {
                // Модуль комментариев к документам и редких операций (дневник, граф, backlinks,
                // удаление, промоут чекбокса, подсказка заголовка) — решение ПО ПЕРСОНЕ
                // (ключ notes-annotations, PersonaBindingsService.SectionEnabled), от хода
                // не зависит. Ядро заметок (создать/прочитать/найти/изменить/переместить)
                // остаётся у всех, у кого сервер включён.
                var notesAnnotations = _notesMcp!.AnnotationsEnabled ? "1" : "0";
                // Токен — фабрикой на каждую сборку конфига (ADR-012 волна 2, как tasks)
                var notesToken = _notesMcp.TokenFactory();
                servers["notes"] = notesHttp
                    // HTTP-ветка (ADR-012, фаза 2): сессия-вызыватель хвостом URL, модуль
                    // annotations тулсет резолвит по живой персоне сессии — семантика та же,
                    // что у env stdio-ветки, но без запекания в env
                    ? new System.Text.Json.Nodes.JsonObject
                    {
                        ["type"] = "http",
                        ["url"] = McpEndpoints.EndpointFor(_notesMcp.ApiUrl, McpEndpoints.NotesName, Info.Id),
                        ["headers"] = new System.Text.Json.Nodes.JsonObject
                        {
                            ["Authorization"] = $"Bearer {notesToken}",
                            [McpEndpoints.CallerSessionHeader] = Info.Id,
                        },
                        ["alwaysLoad"] = true,
                    }
                    : new System.Text.Json.Nodes.JsonObject
                    {
                        ["command"] = "node",
                        ["args"] = new System.Text.Json.Nodes.JsonArray { notesServerPath! },
                        // alwaysLoad — по той же причине, что у tasks (см. выше): ленивый сервер
                        // прячет инструменты в режиме deferred-tools
                        ["alwaysLoad"] = true,
                        ["env"] = new System.Text.Json.Nodes.JsonObject
                        {
                            ["NOTES_API_URL"] = _notesMcp.ApiUrl,
                            ["NOTES_API_TOKEN"] = notesToken,
                            ["NOTES_PROJECT_ID"] = _notesMcp.ProjectId ?? "",
                            ["NOTES_SESSION_ID"] = Info.Id,
                            ["NOTES_ANNOTATIONS"] = notesAnnotations,
                        },
                    };
                // Состав инструментов заметок зависит от модуля и транспорта — оба
                // в сигнатуру запуска (переключение рубильника пробивает доживание)
                shapes["notes"] = $"a{notesAnnotations}:t:{(notesHttp ? "http" : "stdio")}";
            }

            if (hasWidgets)
            {
                // Сервер виджетов — первый на MCP-over-HTTP (ADR-012): при http процесс node
                // на ход не поднимается, состав tools/list отдаёт эндпоинт Kestrel.
                // alwaysLoad стоит в обеих ветках: без него первый вызов в ходе падает
                // «No such tool available» (claude-code#19282), а ретраить показ виджета
                // модели не свойственно.
                servers["widgets"] = widgetsHttp
                    // Токен — сервисный JWT владельца обычным заголовком Authorization (как у
                    // fal-ai/glif), эндпоинт проверяет его сам ([Authorize], владелец из claim
                    // sub); берём ФАБРИКОЙ на каждую сборку конфига — захваченный строкой JWT
                    // у чата старше срока жизни токена отдавал бы 401 и прятал widget_show
                    // молча (как у памяти, ADR-012 урок фазы 1). X-Caller-Session-Id при http
                    // шлёт КЛИЕНТ, а не наш код: сюда его кладём статикой — на нём держатся
                    // [DenyOnDelegatedTurn] и журнал GET /api/mcp/calls, а id чата в рамках
                    // сессии постоянен. URL — из ServerName тулсета: литерал имени
                    // не дублируется строкой.
                    ? new System.Text.Json.Nodes.JsonObject
                    {
                        ["type"] = "http",
                        ["url"] = McpEndpoints.EndpointFor(_widgetsMcp!.ApiUrl, McpEndpoints.WidgetsName),
                        ["headers"] = new System.Text.Json.Nodes.JsonObject
                        {
                            ["Authorization"] = $"Bearer {_widgetsMcp!.TokenFactory()}",
                            [McpEndpoints.CallerSessionHeader] = Info.Id,
                        },
                        ["alwaysLoad"] = true,
                    }
                    // Fail-closed: адрес не http или рубильник Mcp:HttpTransport выключен —
                    // едем прежним stdio-сервером, инструмент у модели остаётся
                    : new System.Text.Json.Nodes.JsonObject
                    {
                        ["command"] = "node",
                        ["args"] = new System.Text.Json.Nodes.JsonArray { widgetsServerPath! },
                        ["alwaysLoad"] = true,
                    };
                // Транспорт — в сигнатуру запуска: переключение рубильника обязано пробить
                // живой процесс доживания, иначе применится «когда-нибудь потом»
                shapes["widgets"] = widgetsHttp ? "t:http" : "t:stdio";
            }

            if (hasWatch)
            {
                // Сервер сторожей чатов: единственная ветка — http (stdio-отката нет,
                // node-сервера не существовало). Сессия-вызыватель едет хвостом URL
                // (/mcp/watch/{sessionId}) — по ней тулсет резолвит владельца, проект и
                // будимый чат. alwaysLoad — по той же причине, что у tasks/notes: ленивое
                // подключение роняет первый вызов. Токен — фабрикой на каждую сборку
                // конфига (как у widgets, урок фазы 1).
                servers["watch"] = new System.Text.Json.Nodes.JsonObject
                {
                    ["type"] = "http",
                    ["url"] = McpEndpoints.EndpointFor(_watchMcp!.ApiUrl, McpEndpoints.WatchName, Info.Id),
                    ["headers"] = new System.Text.Json.Nodes.JsonObject
                    {
                        ["Authorization"] = $"Bearer {_watchMcp.TokenFactory()}",
                        [McpEndpoints.CallerSessionHeader] = Info.Id,
                    },
                    ["alwaysLoad"] = true,
                };
                // Состав фиксирован (3 инструмента), вариативен только транспорт
                shapes["watch"] = "t:http";
            }

            if (hasTutor)
            {
                // Репетитор детского режима: единственная ветка — http, сессия-вызыватель едет
                // хвостом URL (/mcp/tutor/{sessionId}); тулсет сам сверяет ребёнка, чат и предмет.
                // Состав фиксирован (3 инструмента), вариативен только транспорт.
                servers["tutor"] = new System.Text.Json.Nodes.JsonObject
                {
                    ["type"] = "http",
                    ["url"] = McpEndpoints.EndpointFor(_tutorMcp!.ApiUrl, McpEndpoints.TutorName, Info.Id),
                    ["headers"] = new System.Text.Json.Nodes.JsonObject
                    {
                        ["Authorization"] = $"Bearer {_tutorMcp.TokenFactory()}",
                        [McpEndpoints.CallerSessionHeader] = Info.Id,
                    },
                    ["alwaysLoad"] = true,
                };
                shapes["tutor"] = "t:http";
            }

            if (hasMemory)
            {
                // Секция dossier_lookup/dossier_get (этап 2, ADR-004 §5): значение стабильно
                // в рамках сессии и от свойств хода не зависит; оно входит в отпечаток состава
                // и нужно stdio-откату (env MEMORY_DOSSIER_TOOLS).
                var memoryDossierTools = _memoryMcp!.DossierToolsEnabled ? "1" : "0";
                // Токен — фабрикой на каждый ход: контекст живёт столько же, сколько адаптер,
                // а захваченный строкой JWT у долгоживущего чата истекал, и инструменты
                // памяти пропадали молча (урок фазы 1, ADR-012)
                var memoryToken = _memoryMcp.TokenFactory();
                servers["memory"] = memoryHttp
                    // HTTP-ветка (ADR-012, фаза 2): персона и проект чата едят хвостом URL,
                    // состава от env больше нет — их резолвит тулсет в Kestrel по хвосту
                    // и владельцу токена. alwaysLoad как у stdio-ветки: память модель зовёт
                    // первым же действием, ленивое подключение роняет первый вызов.
                    ? new System.Text.Json.Nodes.JsonObject
                    {
                        ["type"] = "http",
                        ["url"] = McpEndpoints.EndpointFor(_memoryMcp.ApiUrl, McpEndpoints.MemoryName,
                            McpEndpoints.MemoryTail(_memoryMcp.PersonaId, _memoryMcp.ProjectId)),
                        ["headers"] = new System.Text.Json.Nodes.JsonObject
                        {
                            ["Authorization"] = $"Bearer {memoryToken}",
                            [McpEndpoints.CallerSessionHeader] = Info.Id,
                        },
                        ["alwaysLoad"] = true,
                    }
                    // Fail-closed (не-http адрес, рубильник Mcp:HttpTransport) — прежний
                    // stdio-сервер на node: инструмент у модели остаётся
                    : new System.Text.Json.Nodes.JsonObject
                    {
                        ["command"] = "node",
                        ["args"] = new System.Text.Json.Nodes.JsonArray { memoryServerPath! },
                        // MCP подключается лениво (claude-code#19282): без alwaysLoad первый вызов
                        // инструмента в ходе падает «No such tool available». Память/персон модель
                        // зовёт первым же действием — ждём подключения до старта хода.
                        ["alwaysLoad"] = true,
                        ["env"] = new System.Text.Json.Nodes.JsonObject
                        {
                            ["MEMORY_API_URL"] = _memoryMcp.ApiUrl,
                            ["MEMORY_API_TOKEN"] = memoryToken,
                            ["MEMORY_PERSONA_ID"] = _memoryMcp.PersonaId,
                            // ③-3.4: проектная персона получает team_memory_* — общая память команды
                            ["MEMORY_PROJECT_ID"] = _memoryMcp.ProjectId ?? "",
                            ["MEMORY_DOSSIER_TOOLS"] = memoryDossierTools,
                        },
                    };
                // Состав инструментов памяти зависит от секции паспортов и транспорта —
                // оба в сигнатуру запуска (переключение рубильника обязано пробить доживание)
                // Секция sphere_memory_* — только http-ветка (stdio заморожен); бит добавляется лишь
                // при включённом флаге, чтобы у выключенных сигнатура не менялась
                shapes["memory"] = $"d{memoryDossierTools}:t:{(memoryHttp ? "http" : "stdio")}"
                    + (_memoryMcp.SphereToolsEnabled ? ":s1" : "");
            }

            // Проверка _personasMcp избыточна по смыслу (hasPersonas истинен только когда контекст
            // есть — см. резолв пути выше), но без неё компилятор теряет null-состояние поля через
            // промежуточную bool и требует ! на каждом обращении внутри блока.
            if (hasPersonas && _personasMcp is not null)
            {
                // persona_ask выключен когда есть файловые сабагенты-персоны: модель должна
                // использовать Task(agentType=...) в Workflow, а не путаться. Состав персон
                // владельца в рамках сессии не меняется, так что от хода это не зависит.
                // Гейт по agentDepth убран (был анти-рекурсией): он менял состав между ходами →
                // процесс CLI перезапускался. Анти-рекурсия persona_ask — на бэкенде,
                // [DenyOnDelegatedTurn] на PersonasController.Ask.
                var personaMentions = _personasMcp.MentionsHint is not null
                    && personaAgents is not { AgentHandles.Count: > 0 }
                    ? "1" : "0";
                // Общий рубильник write-инструментов персон — ВСЕГДА "1". Гейт по agentDepth
                // и по тексту хода снят: он давал самый частый «No such tool available» прода
                // (personas_create), а реального ограничения не нёс — права персоны и так режутся
                // Persona.Tools / ExtraDisallowedTools, а у файловых сабагентов — их allow-list.
                // Состав write-инструментов режут модули manage/automation ниже — но по ПЕРСОНЕ.
                const string personaWrite = "1";
                // Модули сервера персон: manage (CRUD персон) и automation (правила
                // проактивности) — решение принято ПО ПЕРСОНЕ в SessionManager
                // (PersonaBindingsService.SectionEnabled), от хода не зависит.
                var personaManage = _personasMcp.ManageEnabled ? "1" : "0";
                var personaAutomation = _personasMcp.AutomationEnabled ? "1" : "0";
                // Кросс-проектные ProjectPersonas-привязки: доступ к команде/точечным персонам
                // ДРУГОГО проекта — расширяют personas_list(scope=context) и резолв handle в persona_ask
                var extraProjectIdsCsv = _personasMcp.ExtraProjectIds is { Count: > 0 } extraProjects
                    ? string.Join(",", extraProjects) : "";
                var extraPersonaIdsCsv = _personasMcp.ExtraPersonaIds is { Count: > 0 } extraPersonas
                    ? string.Join(",", extraPersonas) : "";
                // Токен — фабрикой на каждую сборку конфига (ADR-012 волна 2, как tasks/notes)
                var personasToken = _personasMcp.TokenFactory();
                servers["personas"] = personasHttp
                    // HTTP-ветка (ADR-012, фаза 2): сессия-вызыватель хвостом URL; модули
                    // manage/automation/mentions тулсет резолвит по живой персоне сессии.
                    // PERSONAS_MENTIONS на http не учитывает файлых сабагентов хода (это
                    // свойство ХОДА, не сессии — состав от него не зависит, фиксация в ADR-012)
                    ? new System.Text.Json.Nodes.JsonObject
                    {
                        ["type"] = "http",
                        ["url"] = McpEndpoints.EndpointFor(_personasMcp.ApiUrl, McpEndpoints.PersonasName, Info.Id),
                        ["headers"] = new System.Text.Json.Nodes.JsonObject
                        {
                            ["Authorization"] = $"Bearer {personasToken}",
                            [McpEndpoints.CallerSessionHeader] = Info.Id,
                        },
                        ["alwaysLoad"] = true,
                    }
                    : new System.Text.Json.Nodes.JsonObject
                    {
                        ["command"] = "node",
                        ["args"] = new System.Text.Json.Nodes.JsonArray { personasServerPath! },
                        ["alwaysLoad"] = true,
                        ["env"] = new System.Text.Json.Nodes.JsonObject
                        {
                            ["PERSONAS_API_URL"] = _personasMcp.ApiUrl,
                            ["PERSONAS_API_TOKEN"] = personasToken,
                            ["PERSONAS_PROJECT_ID"] = _personasMcp.ProjectId ?? "",
                            ["PERSONAS_SELF_ID"] = _personasMcp.SelfPersonaId ?? "",
                            // Сессия-вызыватель: по ней бэкенд гейтит persona_ask на делегированном
                            // ходу (заголовок X-Caller-Session-Id → DenyOnDelegatedTurn)
                            ["PERSONAS_SESSION_ID"] = Info.Id,
                            ["PERSONAS_MENTIONS"] = personaMentions,
                            ["PERSONAS_BINDINGS"] = _personasMcp.BindingsEnabled ? "1" : "0",
                            ["PERSONAS_WRITE"] = personaWrite,
                            ["PERSONAS_MANAGE"] = personaManage,
                            ["PERSONAS_AUTOMATION"] = personaAutomation,
                            ["PERSONAS_EXTRA_PROJECT_IDS"] = extraProjectIdsCsv,
                            ["PERSONAS_EXTRA_PERSONA_IDS"] = extraPersonaIdsCsv,
                        },
                    };
                // Область персон зависит от mentions/bindings/модулей/extra-скоупов и транспорта —
                // всё в сигнатуру. Для http mentions — MentionsToolsEnabled (единая формула
                // SessionManager, тот же метод зовёт tools/list тулсета): то, что реально
                // отдаст состав. НЕ MentionsHint: подсказка гаснет при единственной персоне
                // владельца, а инструмент остаётся — старая формула расходилась с составом
                // (блокер приёмки волны 2.1). Остальные постоянны в рамках сессии
                // (состав персон, привязки, роль), поэтому процесс от них не «мерцает»;
                // write в сигнатуре больше нет — он всегда включён.
                var mentionsForShape = personasHttp
                    ? (_personasMcp.MentionsToolsEnabled ? "1" : "0")
                    : personaMentions;
                shapes["personas"] = $"m{mentionsForShape}b{(_personasMcp.BindingsEnabled ? "1" : "0")}"
                    + $"g{personaManage}a{personaAutomation}:{extraProjectIdsCsv}:{extraPersonaIdsCsv}"
                    + $":t:{(personasHttp ? "http" : "stdio")}";
            }

            if (hasWorkspace)
            {
                // Секции — только от привязок персоны, НЕ от хода. Анти-рекурсия делегирования
                // (chats_send и удаление на агентном ходу) переехала на бэкенд —
                // [DenyOnDelegatedTurn] на SessionMessagesController.PostMessage, FilesController.Delete,
                // ChatsController/SessionsController.Delete. Пока срез секций жил здесь, состав
                // wsp менялся между обычным и делегированным ходом → процесс CLI перезапускался
                // со всеми MCP-серверами, и chats_send «пропадал» посреди работы.
                var sectionsJoined = string.Join(",", _workspaceMcp!.Sections);
                // WORKSPACE_WRITE всегда "1": гейт по тексту хода (WriteIntentGate) менял env
                // между ходами → MCP-сервер перезапускался («Stream closed»). Write-инструменты
                // (files_write, projects_create, git_commit, knowledge_index) доступны всегда,
                // safety-уровень — право доступа персоны (Persona.Tools / ExtraDisallowedTools).
                const string workspaceWrite = "1";
                // Токен — фабрикой на каждую сборку конфига (ADR-012 волна 3, как tasks/notes):
                // захваченный строкой JWT у долгоживущего чата истекал, и инструменты
                // пропадали у модели молча
                var wspToken = _workspaceMcp.TokenFactory();
                // Ключ сервера — "wsp", НЕ "workspace": claude CLI молча отбрасывает
                // MCP-сервер с зарезервированным именем "workspace" из --mcp-config
                // (сервер не стартует, инструменты не появляются). Отсюда же префикс
                // инструментов mcp__wsp__* в подсказках ниже и в PersonaBindingsService.
                servers["wsp"] = workspaceHttp
                    // HTTP-ветка (ADR-012, фаза 2 волна 3): сессия-вызыватель хвостом URL —
                    // по ней тулсет живьём резолвит секции, зону проектов и персону (роль
                    // env WORKSPACE_SECTIONS/WORKSPACE_PROJECT_IDS). Права (зона, владение,
                    // секции) проверяются на КАЖДЫЙ вызов в тулсете, не при построении
                    // контекста. alwaysLoad как у stdio-ветки.
                    ? new System.Text.Json.Nodes.JsonObject
                    {
                        ["type"] = "http",
                        ["url"] = McpEndpoints.EndpointFor(_workspaceMcp.ApiUrl, McpEndpoints.WorkspaceName, Info.Id),
                        ["headers"] = new System.Text.Json.Nodes.JsonObject
                        {
                            ["Authorization"] = $"Bearer {wspToken}",
                            [McpEndpoints.CallerSessionHeader] = Info.Id,
                        },
                        ["alwaysLoad"] = true,
                    }
                    : new System.Text.Json.Nodes.JsonObject
                {
                    ["command"] = "node",
                    ["args"] = new System.Text.Json.Nodes.JsonArray { workspaceServerPath! },
                    ["env"] = new System.Text.Json.Nodes.JsonObject
                    {
                        ["WORKSPACE_API_URL"] = _workspaceMcp!.ApiUrl,
                        ["WORKSPACE_API_TOKEN"] = wspToken,
                        ["WORKSPACE_PROJECT_ID"] = _workspaceMcp.ProjectId ?? "",
                        ["WORKSPACE_SECTIONS"] = sectionsJoined,
                        ["WORKSPACE_PROJECT_IDS"] = _workspaceMcp.AllowedProjectIds is { Count: > 0 } allowed
                            ? string.Join(",", allowed) : "",
                        ["WORKSPACE_SELF_SESSION_ID"] = _workspaceMcp.SelfSessionId ?? "",
                        // WORKSPACE_AGENT_DEPTH убран: глубину для целевого чата бэкенд считает
                        // сам по сессии-отправителю (заголовок X-Caller-Session-Id). Из env она
                        // протухала при переиспользовании живого прогона — делегированный ход
                        // мог отправить сообщение с глубиной прошлого хода.
                        // Тяжёлые write-схемы (files_write с content, projects_create/update,
                        // knowledge_index) грузим в контекст только когда ход про запись в рабочее
                        // пространство. Read (list/tree/read/search/status/history) — всегда.
                        // chats_create/send/update под гейт НЕ попадают (см. WRITE_TOOLS в
                        // workspace-server): их состав должен быть одинаков на всех ходах, иначе
                        // инструменты «мерцают» между ходами вместе с сигнатурой MCP.
                        ["WORKSPACE_WRITE"] = workspaceWrite,
                        // context_list (материалы чата) в stdio-откате есть всегда
                        ["WORKSPACE_CHAT_CONTEXT"] = "1",
                    },
                    // alwaysLoad как у memory/personas: аккаунт-коннекторы claude.ai переводят
                    // CLI в режим deferred-tools, где ленивые серверы прячут инструменты от модели.
                    // Персона-секретарь опирается на workspace-инструменты — держим их всегда видимыми.
                    ["alwaysLoad"] = true,
                };
                // Состав wsp-инструментов зависит от write-режима, набора секций и
                // транспорта — всё в сигнатуру. Секции и их отпечаток считает
                // ОДНА формула (SessionManager.BuildWorkspacePlan): её же на каждый tools/list
                // зовёт WorkspaceToolset (блокер приёмки волны 2 — состав и shape по разным
                // формулам расходятся)
                shapes["wsp"] = $"w{workspaceWrite}:{sectionsJoined}:t:{(workspaceHttp ? "http" : "stdio")}";
            }

            if (hasNotifications)
            {
                // Токен — фабрикой на каждую сборку конфига (ADR-012 волна 3, как wsp)
                var notificationsToken = _notificationsMcp!.TokenFactory();
                servers["notifications"] = notificationsHttp
                    // HTTP-ветка (ADR-012, фаза 2 волна 3): сессия-вызыватель хвостом URL,
                    // персона (лицо уведомления) резолвится тулсетом живьём из сессии
                    ? new System.Text.Json.Nodes.JsonObject
                    {
                        ["type"] = "http",
                        ["url"] = McpEndpoints.EndpointFor(_notificationsMcp.ApiUrl, McpEndpoints.NotificationsName, Info.Id),
                        ["headers"] = new System.Text.Json.Nodes.JsonObject
                        {
                            ["Authorization"] = $"Bearer {notificationsToken}",
                            [McpEndpoints.CallerSessionHeader] = Info.Id,
                        },
                        ["alwaysLoad"] = true,
                    }
                    : new System.Text.Json.Nodes.JsonObject
                    {
                        ["command"] = "node",
                        ["args"] = new System.Text.Json.Nodes.JsonArray { notificationsServerPath! },
                        // alwaysLoad — по той же причине, что у tasks (см. выше)
                        ["alwaysLoad"] = true,
                        ["env"] = new System.Text.Json.Nodes.JsonObject
                        {
                            ["NOTIFICATIONS_API_URL"] = _notificationsMcp.ApiUrl,
                            ["NOTIFICATIONS_API_TOKEN"] = notificationsToken,
                            ["NOTIFICATIONS_SELF_PERSONA_ID"] = _notificationsMcp.SelfPersonaId ?? "",
                        },
                    };
                // Состав уведомлений постоянный (4 инструмента), в сигнатуру — только транспорт
                shapes["notifications"] = $"t:{(notificationsHttp ? "http" : "stdio")}";
            }

            if (hasCodeGraph && _codeGraphMcp is not null)
            {
                // Граф кода проекта: поиск типа, связи узла, хабы по связности. Состав
                // инструментов постоянный (три чтения), per-owner изоляция — токеном
                // владельца и проверкой владельца проекта в CodeGraphController (REST)
                // и в CodeGraphToolset (http, ADR-012 волна 3).
                // Токен — фабрикой на каждую сборку конфига (ADR-012 волна 3, как wsp)
                var codeGraphToken = _codeGraphMcp.TokenFactory();
                servers["codegraph"] = codeGraphHttp
                    // HTTP-ветка (ADR-012, фаза 2 волна 3): сессия-вызыватель хвостом URL.
                    // Рабочее дерево (worktree) в маршрут НЕ кладётся: тулсет резолвит его
                    // живьём из сессии на каждый вызов — адрес и состав от дерева не зависят,
                    // а смена worktree mid-session подхватывается без перезапуска CLI.
                    ? new System.Text.Json.Nodes.JsonObject
                    {
                        ["type"] = "http",
                        ["url"] = McpEndpoints.EndpointFor(_codeGraphMcp.ApiUrl, McpEndpoints.CodeGraphName, Info.Id),
                        ["headers"] = new System.Text.Json.Nodes.JsonObject
                        {
                            ["Authorization"] = $"Bearer {codeGraphToken}",
                            [McpEndpoints.CallerSessionHeader] = Info.Id,
                        },
                        ["alwaysLoad"] = true,
                    }
                    : new System.Text.Json.Nodes.JsonObject
                    {
                        ["command"] = "node",
                        ["args"] = new System.Text.Json.Nodes.JsonArray { codeGraphServerPath! },
                        // alwaysLoad — по той же причине, что у tasks (см. выше)
                        ["alwaysLoad"] = true,
                        ["env"] = new System.Text.Json.Nodes.JsonObject
                        {
                            ["CODEGRAPH_API_URL"] = _codeGraphMcp.ApiUrl,
                            ["CODEGRAPH_API_TOKEN"] = codeGraphToken,
                            ["CODEGRAPH_PROJECT_ID"] = _codeGraphMcp.ProjectId,
                            ["CODEGRAPH_SESSION_ID"] = _codeGraphMcp.SessionId ?? "",
                            // Рабочее дерево хода: отдельное worktree чата имеет свой граф
                            ["CODEGRAPH_ROOT_PATH"] = _codeGraphMcp.RootPath ?? "",
                        },
                    };
                // Состав графа постоянный (3 чтения), в сигнатуру — только транспорт
                shapes["codegraph"] = $"t:{(codeGraphHttp ? "http" : "stdio")}";
            }

            if (hasWebSearch)
            {
                // Веб-поиск (web_search + web_read): единственная ветка — http, stdio-отката
                // нет (node-сервера не существовало), как у сторожей. Ключ Perplexity наружу
                // не уезжает вовсе: тулсет ходит во внешний API сам, а ходу достаётся только
                // адрес узла и сервисный токен владельца. Сессия-вызыватель едет хвостом URL —
                // по ней тулсет проверяет право на чат и берёт разрезы траты.
                servers["websearch"] = new System.Text.Json.Nodes.JsonObject
                {
                    ["type"] = "http",
                    ["url"] = McpEndpoints.EndpointFor(_webSearchMcp!.ApiUrl, McpEndpoints.WebSearchName, Info.Id),
                    ["headers"] = new System.Text.Json.Nodes.JsonObject
                    {
                        ["Authorization"] = $"Bearer {_webSearchMcp.TokenFactory()}",
                        [McpEndpoints.CallerSessionHeader] = Info.Id,
                    },
                    ["alwaysLoad"] = true,
                };
                // Состав фиксирован (2 инструмента), вариативен только транспорт
                shapes["websearch"] = "t:http";
            }

            if (hasHiggsfield)
            {
                // Higgsfield (инстансное OAuth-подключение): http-ветка только, stdio-отката нет.
                // Ключ Higgsfield наружу не уезжает: тулсет ходит во внешний API сам (Bearer
                // admin-токен на бэкенде), а ходу достаётся только адрес узла Kestrel и сервисный
                // JWT владельца. Сессия-вызыватель едет хвостом URL (как websearch).
                servers["higgsfield"] = new System.Text.Json.Nodes.JsonObject
                {
                    ["type"] = "http",
                    ["url"] = McpEndpoints.EndpointFor(_higgsfieldMcp!.ApiUrl, McpEndpoints.HiggsfieldName, Info.Id),
                    ["headers"] = new System.Text.Json.Nodes.JsonObject
                    {
                        ["Authorization"] = $"Bearer {_higgsfieldMcp.TokenFactory()}",
                        [McpEndpoints.CallerSessionHeader] = Info.Id,
                    },
                    ["alwaysLoad"] = true,
                };
                // Состав определяется белым списком провайдера (KeepMcpTools["higgsfield"])
                shapes["higgsfield"] = "t:http";
            }

            if (hasImageEditor)
            {
                // Редактор картинок (ADR-018 §2): тулсет модуля, http-ветка только. Сессия едет
                // хвостом URL — по ней тулсет находит чат картинки, проект и владельца
                servers[McpEndpoints.ImageEditorName] = new System.Text.Json.Nodes.JsonObject
                {
                    ["type"] = "http",
                    ["url"] = McpEndpoints.EndpointFor(_imageEditorMcp!.ApiUrl, McpEndpoints.ImageEditorName, Info.Id),
                    ["headers"] = new System.Text.Json.Nodes.JsonObject
                    {
                        ["Authorization"] = $"Bearer {_imageEditorMcp.TokenFactory()}",
                        [McpEndpoints.CallerSessionHeader] = Info.Id,
                    },
                    ["alwaysLoad"] = true,
                };
                // Состав — свойство инстанса (ImageEditor:AgentLaunch), вариативен только транспорт
                shapes[McpEndpoints.ImageEditorName] = "t:http";
            }

            if (hasAudioEditor)
            {
                // Модуль «Звук» (ADR-021 §5): тулсет модуля, http-ветка только; сессия — хвостом URL
                servers[McpEndpoints.AudioEditorName] = new System.Text.Json.Nodes.JsonObject
                {
                    ["type"] = "http",
                    ["url"] = McpEndpoints.EndpointFor(_audioEditorMcp!.ApiUrl, McpEndpoints.AudioEditorName, Info.Id),
                    ["headers"] = new System.Text.Json.Nodes.JsonObject
                    {
                        ["Authorization"] = $"Bearer {_audioEditorMcp.TokenFactory()}",
                        [McpEndpoints.CallerSessionHeader] = Info.Id,
                    },
                    ["alwaysLoad"] = true,
                };
                // Состав — свойство инстанса (AudioEditor:AgentLaunch), вариативен только транспорт
                shapes[McpEndpoints.AudioEditorName] = "t:http";
            }

            if (hasVideoEditor)
            {
                // Модуль «Видео» (ADR-022 §5): тулсет модуля, http-ветка только; сессия — хвостом URL
                servers[McpEndpoints.VideoEditorName] = new System.Text.Json.Nodes.JsonObject
                {
                    ["type"] = "http",
                    ["url"] = McpEndpoints.EndpointFor(_videoEditorMcp!.ApiUrl, McpEndpoints.VideoEditorName, Info.Id),
                    ["headers"] = new System.Text.Json.Nodes.JsonObject
                    {
                        ["Authorization"] = $"Bearer {_videoEditorMcp.TokenFactory()}",
                        [McpEndpoints.CallerSessionHeader] = Info.Id,
                    },
                    ["alwaysLoad"] = true,
                };
                // Состав — свойство инстанса (VideoEditor:AgentLaunch), вариативен только транспорт
                shapes[McpEndpoints.VideoEditorName] = "t:http";
            }

            if (hasPlugins)
            {
                // Плагины build-it-yourself (ADR-031, шаг 4.1): тулсет вертикали, http-ветка только;
                // сессия — хвостом URL. Состав фиксирован (5 инструментов), ограничения — на вызове.
                servers[McpEndpoints.PluginsName] = new System.Text.Json.Nodes.JsonObject
                {
                    ["type"] = "http",
                    ["url"] = McpEndpoints.EndpointFor(_pluginsMcp!.ApiUrl, McpEndpoints.PluginsName, Info.Id),
                    ["headers"] = new System.Text.Json.Nodes.JsonObject
                    {
                        ["Authorization"] = $"Bearer {_pluginsMcp.TokenFactory()}",
                        [McpEndpoints.CallerSessionHeader] = Info.Id,
                    },
                    ["alwaysLoad"] = true,
                };
                // Состав фиксирован (5 инструментов), вариативен только транспорт
                shapes[McpEndpoints.PluginsName] = "t:http";
            }

            if (hasTurnContext)
            {
                // Контекст чата (ADR-023 §3.2): тулсет Main, http-ветка только; сессия — хвостом URL
                servers[McpEndpoints.TurnContextName] = new System.Text.Json.Nodes.JsonObject
                {
                    ["type"] = "http",
                    ["url"] = McpEndpoints.EndpointFor(_turnContextMcp!.ApiUrl, McpEndpoints.TurnContextName, Info.Id),
                    ["headers"] = new System.Text.Json.Nodes.JsonObject
                    {
                        ["Authorization"] = $"Bearer {_turnContextMcp.TokenFactory()}",
                        [McpEndpoints.CallerSessionHeader] = Info.Id,
                    },
                    ["alwaysLoad"] = true,
                };
                // Состав фиксирован (3 инструмента), вариативен только транспорт
                shapes[McpEndpoints.TurnContextName] = "t:http";
            }

            if (hasLocalMedia)
            {
                // Локальная генерация (ComfyUI на своей GPU): http-ветка только, stdio-отката нет.
                // Адрес ComfyUI наружу не уезжает: тулсет ходит в него сам, ходу достаётся только
                // адрес узла Kestrel и сервисный JWT владельца. Сессия-вызыватель едет хвостом URL
                servers["local-media"] = new System.Text.Json.Nodes.JsonObject
                {
                    ["type"] = "http",
                    ["url"] = McpEndpoints.EndpointFor(_localMediaMcp!.ApiUrl, McpEndpoints.LocalMediaName, Info.Id),
                    ["headers"] = new System.Text.Json.Nodes.JsonObject
                    {
                        ["Authorization"] = $"Bearer {_localMediaMcp.TokenFactory()}",
                        [McpEndpoints.CallerSessionHeader] = Info.Id,
                    },
                    ["alwaysLoad"] = true,
                };
                // Состав фиксирован (7 инструментов), вариативен только транспорт
                shapes["local-media"] = "t:http";
            }

            if (hasTests)
            {
                // Прогон тестов (run_tests): http-ветка только, stdio-отката нет. Процесс тестов
                // запускает сам тулсет через среду проекта; сессия-вызыватель едет хвостом URL
                servers[McpEndpoints.TestsName] = new System.Text.Json.Nodes.JsonObject
                {
                    ["type"] = "http",
                    ["url"] = McpEndpoints.EndpointFor(_testsMcp!.ApiUrl, McpEndpoints.TestsName, Info.Id),
                    ["headers"] = new System.Text.Json.Nodes.JsonObject
                    {
                        ["Authorization"] = $"Bearer {_testsMcp.TokenFactory()}",
                        [McpEndpoints.CallerSessionHeader] = Info.Id,
                    },
                    ["alwaysLoad"] = true,
                };
                // Состав фиксирован (один инструмент), вариативен только транспорт
                shapes[McpEndpoints.TestsName] = "t:http";
            }

            if (hasDev)
            {
                // Сборка (build): http-ветка только, stdio-отката нет; контекст — общий с tests
                servers[McpEndpoints.DevName] = new System.Text.Json.Nodes.JsonObject
                {
                    ["type"] = "http",
                    ["url"] = McpEndpoints.EndpointFor(_testsMcp!.ApiUrl, McpEndpoints.DevName, Info.Id),
                    ["headers"] = new System.Text.Json.Nodes.JsonObject
                    {
                        ["Authorization"] = $"Bearer {_testsMcp.TokenFactory()}",
                        [McpEndpoints.CallerSessionHeader] = Info.Id,
                    },
                    ["alwaysLoad"] = true,
                };
                // Состав фиксирован (build, start_stand, stop_stand), вариативен только транспорт
                shapes[McpEndpoints.DevName] = "t:http";
            }

            if (hasArchitecture)
            {
                // C4-модель проекта (arch_*): единственная ветка — http, как у веб-поиска.
                // Сессия-вызыватель едет хвостом URL — по ней тулсет резолвит проект и
                // проверяет владельца; файл модели читает и пишет общее хранилище раздела
                servers[McpEndpoints.ArchitectureName] = new System.Text.Json.Nodes.JsonObject
                {
                    ["type"] = "http",
                    ["url"] = McpEndpoints.EndpointFor(_architectureMcp!.ApiUrl, McpEndpoints.ArchitectureName, Info.Id),
                    ["headers"] = new System.Text.Json.Nodes.JsonObject
                    {
                        ["Authorization"] = $"Bearer {_architectureMcp.TokenFactory()}",
                        [McpEndpoints.CallerSessionHeader] = Info.Id,
                    },
                    ["alwaysLoad"] = true,
                };
                // Состав фиксирован (5 инструментов), вариативен только транспорт
                shapes[McpEndpoints.ArchitectureName] = "t:http";
            }

            if (hasDify && _difyMcp is not null)
            {
                // Базы знаний Dify (ADR-012, волна 4 — последний продуктовый сервер фазы 2):
                // тулсет в Kestrel ходит во внешний Dify сам, DIFY_API_KEY наружу не уезжает
                // вовсе. Отпечаток состава: s-бит — есть ли у проекта чата свой датасет
                // (search-only состав из 4 инструментов; считается ЖИВЬЁМ на каждую сборку
                // конфига — датасет может появиться в середине жизни чата, и появление
                // обязано пробить доживание: состав реально меняется). Формула та же, что у
                // DifyToolset.ToolsFor (EffectiveRoot → WorkspaceKnowledgeStore) — расхождение
                // означало бы холостой перезапуск CLI.
                var difyToken = _difyMcp.TokenFactory();
                var difySearchOnly = hasDataset ? "1" : "0";
                servers["dify"] = difyHttp
                    ? new System.Text.Json.Nodes.JsonObject
                    {
                        ["type"] = "http",
                        ["url"] = McpEndpoints.EndpointFor(_difyMcp.ApiUrl, McpEndpoints.DifyName, Info.Id),
                        ["headers"] = new System.Text.Json.Nodes.JsonObject
                        {
                            ["Authorization"] = $"Bearer {difyToken}",
                            [McpEndpoints.CallerSessionHeader] = Info.Id,
                        },
                        ["alwaysLoad"] = true,
                    }
                    : new System.Text.Json.Nodes.JsonObject
                    {
                        ["command"] = "node",
                        ["args"] = new System.Text.Json.Nodes.JsonArray { difyServerPath! },
                        // alwaysLoad ставим и на stdio (внешний узел его не имел): в режиме
                        // deferred-tools ленивый сервер прячет инструменты от модели
                        ["alwaysLoad"] = true,
                        // env — только у откатившихся: на http-ветке ключ не покидает бэкенд
                        ["env"] = new System.Text.Json.Nodes.JsonObject
                        {
                            ["DIFY_API_URL"] = _difyMcp.DifyUrl,
                            ["DIFY_API_KEY"] = _difyMcp.DifyKey,
                            ["DIFY_DEFAULT_DATASET_ID"] = datasetId ?? "",
                            ["DIFY_SEARCH_ONLY"] = difySearchOnly == "1" ? "true" : "",
                        },
                    };
                shapes["dify"] = $"s{difySearchOnly}:t:{(difyHttp ? "http" : "stdio")}";
            }

            // pmem-серверы персон-консультантов (файловые сабагенты):
            // тот же memory-сервер под уникальным ключом pmem_<handle> с контекстом
            // КОНСУЛЬТАНТА — файл агента ссылается на него по имени (mcpServers:
            // [pmem_<handle>]), токен живёт только в этом временном конфиге. Ретрай
            // «No such tool available» вшит в тело файла агента.
            //
            // На http-транспорте (ADR-012, фаза 2) все pmem_* — это ОДИН тулсет в Kestrel:
            // записей серверов в конфиге столько же (файлы агентов ссылаются по имени),
            // но ни одного процесса node — персона консультанта едет хвостом URL.
            // На stdio было иначе: CLI поднимает ВСЕ серверы конфига на старте (alwaysLoad
            // управляет лишь видимостью — проверено 15.08.2026 на CLI 2.1.229), то есть
            // по процессу на каждую персону: на боевом 14 персон ≈ 610 МБ на каждый ход.
            //
            // alwaysLoad здесь НЕ ставится в обеих ветках: с ним главная сессия увидела бы
            // инструменты чужой памяти (mcp__pmem_*), сегодня они видимы только сабагенту.
            if (hasConsultants)
            {
                foreach (var c in personaAgents!.MemoryServers)
                {
                    // stdio-ветке нужен файл сервера (в песочнице может не резолвиться);
                    // http-запись едет и без него — процесса node нет
                    // приватный чат на stdio: тот же memory-сервер пишет в общую полку — не объявляем
                    if (!ConsultantHttp(c) && (memoryServerPath is null || privateStdioMemoryBlocked)) continue;
                    servers[c.ServerKey] = ConsultantHttp(c)
                        ? new System.Text.Json.Nodes.JsonObject
                        {
                            ["type"] = "http",
                            ["url"] = McpEndpoints.EndpointFor(c.ApiUrl, McpEndpoints.MemoryName,
                                McpEndpoints.MemoryTail(c.PersonaId, c.ProjectId)),
                            ["headers"] = new System.Text.Json.Nodes.JsonObject
                            {
                                ["Authorization"] = $"Bearer {c.TokenFactory()}",
                                [McpEndpoints.CallerSessionHeader] = Info.Id,
                            },
                        }
                        : new System.Text.Json.Nodes.JsonObject
                        {
                            ["command"] = "node",
                            ["args"] = new System.Text.Json.Nodes.JsonArray { memoryServerPath },
                            ["env"] = new System.Text.Json.Nodes.JsonObject
                            {
                                ["MEMORY_API_URL"] = c.ApiUrl,
                                ["MEMORY_API_TOKEN"] = c.TokenFactory(),
                                ["MEMORY_PERSONA_ID"] = c.PersonaId,
                                ["MEMORY_PROJECT_ID"] = c.ProjectId ?? "",
                            },
                        };
                    // Транспорт — в отпечаток: откат рубильника обязан пробить доживание
                    shapes[c.ServerKey] = ConsultantHttp(c) ? "t:http" : "t:stdio";
                }
            }

            // MCP-серверы внешних модулей (контракт §6, ТЗ R7) — строго аддитивно:
            // коллизия ключа со встроенным/пользовательским сервером → пропуск с логом
            // (модуль не может перекрыть tasks/notes/memory/…). Трафик инструментов идёт
            // через gateway ядра (MODULE_API_URL), токен chan=mcp свежий на каждый ход.
            if (hasModules)
            {
                foreach (var mod in _modulesMcp!.Servers)
                {
                    if (servers.ContainsKey(mod.Key))
                    {
                        Console.Error.WriteLine(
                            $"[ClaudeSession] MCP модуля «{mod.ModuleId}» пропущен: ключ «{mod.Key}» уже занят");
                        continue;
                    }
                    var argsArr = new System.Text.Json.Nodes.JsonArray();
                    var skip = false;
                    foreach (var arg in mod.Args)
                    {
                        // В песочнице абсолютные хост-пути args переводим в контейнерные
                        // (как AdaptServerForRuntime); непереводимый путь → сервер пропускается
                        if (_launcher.IsSandboxed && arg is { Length: > 2 } && char.IsLetter(arg[0]) && arg[1] == ':')
                        {
                            try { argsArr.Add(_launcher.Paths.ToRuntime(arg)); }
                            catch (InvalidOperationException)
                            {
                                Console.Error.WriteLine(
                                    $"[ClaudeSession] MCP модуля «{mod.ModuleId}» пропущен: путь {arg} недоступен в песочнице");
                                skip = true;
                                break;
                            }
                        }
                        else argsArr.Add(arg);
                    }
                    if (skip) continue;
                    servers[mod.Key] = new System.Text.Json.Nodes.JsonObject
                    {
                        ["command"] = mod.Command,
                        ["args"] = argsArr,
                        ["env"] = new System.Text.Json.Nodes.JsonObject
                        {
                            ["MODULE_API_URL"] = mod.ApiUrl,
                            ["MODULE_API_TOKEN"] = mod.TokenFactory(),
                            ["MODULE_ID"] = mod.ModuleId,
                        },
                    };
                }
            }

            // Финальный рубеж TrimMcpServers: гасим всё, чего нет в белом списке
            // KeepMcpServers текущего провайдера, даже если сервер проскочил первый
            // рубеж (hasX &= Keep выше) — например, через McpConfigPath или
            // новый блок, добавленный без индивидуальной проверки Keep. Без этого
            // однократная забывчивость навсегда оставляет лишний сервер в конфиге
            // хода и пожирает контекст локальной модели.
            if (trimMcp && light is not null)
            {
                var allowed = new HashSet<string>(light.KeepMcpServers, StringComparer.OrdinalIgnoreCase);
                var removed = new List<string>();
                foreach (var key in servers.Select(kv => kv.Key).ToList())
                {
                    if (allowed.Contains(key)) continue;
                    removed.Add(key);
                    servers.Remove(key);
                    shapes.Remove(key);
                }
                if (removed.Count > 0)
                {
                    _log?.LogWarning(
                        "TrimMcpServers: у профиля {Provider} отрезаны серверы {Servers} (нет в KeepMcpServers)",
                        light.Source, string.Join(",", removed));
                }
            }

            // Руки (ADR-016 §7, решения 2 и 4): stdio-узел — ещё один канал запуска кода на
            // устройстве, поэтому в ходе с руками их нет ни одного (внешние серверы реестра,
            // модули, user-scope, откатившиеся на stdio продуктовые). Узел рук — только маркер:
            // команду и путь моста подставляет агент. Ставится ПОСЛЕ обрезки TrimMcpServers,
            // иначе белый список провайдера отрезал бы руки молча.
            if (hands)
            {
                foreach (var key in servers.Select(kv => kv.Key).ToList())
                {
                    var type = (servers[key]?["type"] as System.Text.Json.Nodes.JsonValue)?.TryGetValue<string>(out var t) == true ? t : null;
                    if (type is "http" or "sse") continue;
                    servers.Remove(key);
                    shapes.Remove(key);
                }
                // Без зрения (решение 7) агент запускает мост без screenshot_control. Зрение —
                // свойство провайдера сессии, поэтому и отпечаток состава стабилен между ходами
                var vision = Capabilities.SupportsImages;
                servers[DeviceExecPlaceholders.HandsServerName] = new System.Text.Json.Nodes.JsonObject
                {
                    ["type"] = DeviceExecPlaceholders.Hands,
                    [DeviceExecPlaceholders.HandsVisionField] = vision,
                };
                shapes[DeviceExecPlaceholders.HandsServerName] = vision ? "v1" : "v0";
            }
            if (servers.Count == 0) return (null, "", []);
            // Порядок ключей в temp-конфиге — это порядок инструментов в системном промпте CLI.
            // Он обязан быть детерминированным (по ключу, Ordinal), а не порядком вставки:
            // порядок вставки зависит от того, какие контексты собрались в этом ходу, и префикс
            // промпта у бесед одинакового состава разошёлся бы байт-в-байт — локальная модель
            // не взяла бы его из кэша. JsonNode нельзя переприсоединить к другому родителю,
            // поэтому переписываем ключи на месте: Clear() снимает родителя, повторная вставка
            // идёт в тот же объект. ServerKeys/ServerNames сортируются отдельно — их не трогаем.
            var sorted = servers.OrderBy(entry => entry.Key, StringComparer.Ordinal).ToList();
            servers.Clear();
            foreach (var entry in sorted) servers[entry.Key] = entry.Value;
            var combined = new System.Text.Json.Nodes.JsonObject { ["mcpServers"] = servers };
            // HostTempDir среды: для песочницы это bind-mount — процесс claude увидит файл
            var tmpPath = Path.Combine(_launcher.HostTempDir, $"claude-mcp-{Guid.NewGuid():N}.json");
            File.WriteAllText(tmpPath, combined.ToJsonString());
            // Ключ + отпечаток состава инструментов (если есть): смена per-turn флагов
            // (PERSONAS_WRITE/MENTIONS, WORKSPACE_WRITE/секции, TASKS_EXECUTE) меняет сигнатуру
            // запуска → живой процесс доживания не переиспользуется, инструменты поднимаются
            return (tmpPath, string.Join(",", servers
                    .Select(kv => shapes.TryGetValue(kv.Key, out var shp) ? $"{kv.Key}:{shp}" : kv.Key)
                    .OrderBy(k => k, StringComparer.Ordinal)),
                servers.Select(kv => kv.Key).OrderBy(k => k, StringComparer.Ordinal).ToList());
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[ClaudeSession] Не удалось собрать MCP-конфиг хода: {ex.Message}");
            return (null, "", []);
        }
    }

    // Путь MCP-сервера в среде исполнения: локально — как есть, в песочнице — /app/mcp/...
    // (образ несёт то же дерево). null — сервера нет в целевой среде (ход без него).
    private string? MapMcpPath(string? hostPath)
    {
        if (hostPath is null) return null;
        try { return _launcher.Paths.ToRuntime(hostPath); }
        catch (InvalidOperationException)
        {
            Console.Error.WriteLine($"[ClaudeSession] MCP-сервер недоступен в песочнице: {hostPath}");
            return null;
        }
    }

    // Адаптация стороннего описания MCP-сервера (базовый конфиг / user-scope / личный реестр)
    // к среде: локально — без изменений; в песочнице переписываем абсолютные Windows-пути
    // (args и command) на контейнерные, а loopback-адреса (env и url) — на host.docker.internal.
    // Непереводимый путь → сервер пропускается (false). POSIX-пути оставляем как есть:
    // конфиги, писанные для контейнера (/app/...), в образе валидны.
    private bool AdaptServerForRuntime(string key, System.Text.Json.Nodes.JsonNode node)
    {
        if (!_launcher.IsSandboxed) return true;
        // localhost/127.0.0.1 в env-URL — это loopback ХОСТА (напр. DIFY_API_URL у dify):
        // из контейнера недостижим, переписываем на host.docker.internal (он в no_proxy песочницы)
        if (node["env"] is System.Text.Json.Nodes.JsonObject envObj)
        {
            foreach (var name in envObj.Select(kv => kv.Key).ToArray())
            {
                if (envObj[name] is not System.Text.Json.Nodes.JsonValue jv
                    || !jv.TryGetValue<string>(out var envVal)) continue;
                var rewritten = RewriteLoopbackUrl(envVal);
                if (!ReferenceEquals(rewritten, envVal)) envObj[name] = rewritten;
            }
        }
        // Адрес http/sse-сервера: тот же loopback хоста. Без этого локальный сервер
        // из песочницы молча мёртв — CLI стучится в 127.0.0.1 внутри контейнера
        if (node["url"] is System.Text.Json.Nodes.JsonValue urlVal
            && urlVal.TryGetValue<string>(out var url))
        {
            var rewrittenUrl = RewriteLoopbackUrl(url);
            if (!ReferenceEquals(rewrittenUrl, url)) node["url"] = rewrittenUrl;
        }
        // Команда запуска stdio-сервера: голое имя («node», «npx») оставляем среде,
        // абсолютный хост-путь переводим — иначе процесс в контейнере не стартует
        if (node["command"] is System.Text.Json.Nodes.JsonValue cmdVal
            && cmdVal.TryGetValue<string>(out var command)
            && command is { Length: > 2 } && char.IsLetter(command[0]) && command[1] == ':')
        {
            try { node["command"] = _launcher.Paths.ToRuntime(command); }
            catch (InvalidOperationException)
            {
                Console.Error.WriteLine($"[ClaudeSession] MCP-сервер «{key}» пропущен: путь {command} недоступен в песочнице");
                return false;
            }
        }
        if (node["args"] is not System.Text.Json.Nodes.JsonArray argsArr) return true;
        for (var i = 0; i < argsArr.Count; i++)
        {
            var val = argsArr[i]?.GetValue<string>();
            // Только абсолютные хост-пути вида X:\... / X:/...
            if (val is not { Length: > 2 } || !char.IsLetter(val[0]) || val[1] != ':') continue;
            try { argsArr[i] = _launcher.Paths.ToRuntime(val); }
            catch (InvalidOperationException)
            {
                Console.Error.WriteLine($"[ClaudeSession] MCP-сервер «{key}» пропущен: путь {val} недоступен в песочнице");
                return false;
            }
        }
        return true;
    }

    // http://localhost:…/http://127.0.0.1:… → http://host.docker.internal:… (для env песочницы).
    // Возвращает исходную строку (тот же экземпляр), если переписывать нечего.
    private static string RewriteLoopbackUrl(string value)
    {
        foreach (var prefix in (string[])["http://localhost", "http://127.0.0.1"])
        {
            if (!value.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) continue;
            var rest = value[prefix.Length..];
            // Граница хоста: конец строки, порт или путь — «localhost-foo» не трогаем
            if (rest.Length == 0 || rest[0] == ':' || rest[0] == '/')
                return "http://host.docker.internal" + rest;
        }
        return value;
    }

    // User-scope MCP-серверы (~/.claude.json, mcpServers: fal-ai и др.) — прокидываем в
    // --mcp-config только когда ход пойдёт с ИЗОЛИРОВАННЫМ CLAUDE_CONFIG_DIR, где CLI не
    // прочитает ~/.claude.json сам:
    //  - сторонний провайдер (DeepSeek/GLM) — свой профиль claude-profiles/{key};
    //  - подписка пула Claude (sub-*) — свой профиль claude-profiles/sub-{key}.
    // Для основной подписки (CONFIG_DIR = ~/.claude) НЕ дублируем — CLI читает сам (задвоение).
    // null — основной Claude, файла нет или mcpServers пуст.
    private System.Text.Json.Nodes.JsonObject? LoadUserScopeMcpServers()
    {
        if (_providers is null) return null;
        var isThirdParty = _providers.ResolveByModel(EffectiveModel) is not null;
        // Подписка пула = провайдер сессии не "claude", не сторонний ключ, а активная доп.
        // подписка (условие 1:1 с применением BuildOAuthCliEnv при выборе env хода)
        var isPoolSubscription = _subscriptionPool?.HasExtra == true
            && Info.Provider is not null && Info.Provider != "claude"
            && _providers.GetByKey(Info.Provider) is null
            && _subscriptionPool.All.FirstOrDefault(s => s.Key == Info.Provider)?.Enabled == true;
        if (!isThirdParty && !isPoolSubscription) return null;
        var path = _providers.UserClaudeJsonPath;
        try
        {
            if (!File.Exists(path)) return null;
            var doc = System.Text.Json.Nodes.JsonNode.Parse(File.ReadAllText(path));
            return doc?["mcpServers"] is System.Text.Json.Nodes.JsonObject o && o.Count > 0 ? o : null;
        }
        catch (Exception ex)
        {
            // Без user-scope серверов ход пойдёт, но fal-ai и др. пропадут — сообщаем
            Console.Error.WriteLine($"[ClaudeSession] Не удалось прочитать user-scope MCP из {path}: {ex.Message}");
            return null;
        }
    }

    // Ничего не делаем при старте — процесс запускается при первом сообщении
    public Task StartAsync() => Task.CompletedTask;

    public Task SendMessageAsync(string text, IReadOnlyList<string>? attachedPaths = null, int agentDepth = 0,
        bool suppressTasksExecute = false, string? turnModelOverride = null)
    {
        // Счётчик ходов процесса: растёт и на служебных директивах — они реально уходят в CLI,
        // меняют ленту и служат признаком «ход запускался» (SessionLiveness, ревизия синка).
        // Числом ходов ЧЕЛОВЕКА он не является: при фолбэке FallbackLlmSessionAdapter зовёт
        // этот метод повторно на каждой попытке — ход с двумя подменами накрутит счётчик на 3.
        // Превью чата (LastMessage) здесь НЕ трогаем: сюда приходит текст УЖЕ с обвязкой
        // (BuildCliTurnText), а при фолбэке этот вызов повторяется на каждой попытке — сырая
        // директива и протокол цикла утекали бы в карточку чата. Превью ставит единственная
        // точка — SessionManager, тем текстом, который видел человек.
        // turnModelOverride (голосовой ход на модели места chat-voice) ставится в RunTurnAsync
        // и сбрасывается в его finally — здесь только прокидываем параметр.
        Info.MessageCount++;
        Info.UpdatedAt = DateTime.UtcNow;

        // Если сообщение — вызов скилла (/skill-name [args]), разворачиваем его содержимое.
        // Ход ребёнка (И11): развёртка «/»-команд выключена — текст уходит как есть. Снимок
        // детской политики читается здесь ОДИН раз на ход и передаётся вниз по цепочке:
        // RunTurnAsync своего чтения не делает (см. его параметр), весь детский слой —
        // развёртка, аргументы, env, ключ — решается по одному снимку.
        var childSnapshot = _childPolicy?.Invoke();
        var effectiveText = childSnapshot is null
            ? _commandExpansion?.ExpandSkill(text) ?? text
            : text;
        // Картинки отправляем как image-блоки (base64), остальные файлы — инлайним в текст
        var (imagePaths, otherPaths) = AttachmentInliner.SplitImagePaths(attachedPaths);
        var fullText = AttachmentInliner.BuildMessageText(_rootPath, effectiveText, otherPaths);

        // Модель без зрения (напр. GLM): base64-блок эндпоинт принимает молча, но модель
        // домысливает содержимое (проверено — на красный PNG отвечает «Colorful»). Картинку
        // не шлём, а честно помечаем в тексте — иначе тихая галлюцинация вместо явного отказа.
        // Защита в глубину: фронт при !supportsImages вложения и не даёт прикрепить.
        if (imagePaths.Count > 0 && !Capabilities.SupportsImages)
        {
            var names = string.Join(", ", imagePaths.Select(Path.GetFileName));
            fullText += $"\n\n[Вложены изображения ({names}), но выбранная модель не поддерживает "
                      + "зрение и не может их рассмотреть — их содержимое недоступно.]";
            imagePaths = [];
        }

        return QueueTurnAsync(fullText, imagePaths, agentDepth, suppressTasksExecute, turnModelOverride, childSnapshot);
    }

    // Ручное сворачивание контекста: /compact как обычный ход,
    // минуя счётчики сообщений, авто-имя чата и разворачивание скиллов
    public Task CompactAsync() => QueueTurnAsync("/compact", [], 0, false,
        childSnapshot: _childPolicy?.Invoke());

    // Ставит ход в очередь в фоне, чтобы не блокировать SignalR-соединение
    private Task QueueTurnAsync(string fullText, List<string> imagePaths, int agentDepth, bool suppressTasksExecute,
        string? turnModelOverride = null, ChildPolicySnapshot? childSnapshot = null)
    {
        _ = Task.Run(async () =>
        {
            // ДИАГНОСТИКА повторных доставок: сколько ходов УЖЕ запарковано/идёт на _turnLock
            // в момент этой постановки. Логируем только нетривиальный случай (parked>0) —
            // обычный одиночный ход ничего не пишет. Для серверских авто-ходов parked>0 =
            // подозрение на дубль (источник — байпас адаптера или ре-энтри).
            var parked = Interlocked.Increment(ref _queuedTurns) - 1;
            if (parked > 0)
            {
                var snippet = (fullText.Length > 50 ? fullText[..50] : fullText).Replace('\n', ' ');
                Console.Error.WriteLine($"[ClaudeSession] Постановка хода в очередь _turnLock: уже запарковано {parked} (session {Info.Id}, «{snippet}»)");
            }
            // TS-16: «В очереди», показанная ЭТОЙ постановкой, не должна пережить отменённый ход.
            // Флаг знает только о своём «queued»: фазу TurnIntake (её строку на время ожидания
            // смерти предыдущего прогона) адаптер не видит и не закрывает — та принадлежит своему
            // выходящему по своей причине, чужой «done» её трогать не должен.
            var queuedShown = false;
            try
            {
                if (_cts.IsCancellationRequested) return;
                var queuedTs = System.Diagnostics.Stopwatch.GetTimestamp();
                // Очередь под живым ещё прогоном: строку показали — держим в флаге, пока
                // постановка не вышла по отмене (ниже): RunTurnAsync по ней не начнётся никогда.
                if (_turnLock.CurrentCount == 0) { await EmitStartPhaseAsync("queued"); queuedShown = true; }
                await _turnLock.WaitAsync(_cts.Token);
                BeginStartTimings(queuedTs);
                try { await RunTurnAsync(fullText, imagePaths, agentDepth, suppressTasksExecute, _cts.Token, turnModelOverride, childSnapshot); }
                catch (OperationCanceledException) { /* остановка сессии — штатно */ }
                // Адаптер снесли из-под хода (закрытие сессии, реанимация чата) — это остановка,
                // а не сбой модели: показывать человеку «Cannot access a disposed object» нельзя
                catch (ObjectDisposedException) { /* штатная остановка */ }
                catch (Exception ex)
                {
                    // Ошибка хода обязана попадать и в лог сервера с идентификатором сессии
                    // и стектрейсом (инцидент 16.08.2026: ObjectDisposedException в ленте,
                    // в логе пусто; наружу уходит только ex.Message — системные падения
                    // по нему неотличимы друг от друга)
                    Console.Error.WriteLine($"[ClaudeSession] Ход упал с исключением (session {Info.Id}): {ex}");
                    // Статус Error выставит SessionManager по ErrorMessage. Наружу — человеческая
                    // формулировка (точечные catch по типам дыру не закрывают: следующее
                    // исключение всё равно приезжало в ленту сырым .NET-текстом), сырой
                    // ex.Message живёт под «Подробностями» и в логе выше
                    //
                    // Маркер Win32-кода: Win32Exception.NativeErrorCode — стабильный числовой
                    // идентификатор причины (напр. 206 = ERROR_FILENAME_EXCED_RANGE). Текст
                    // ошибки ОС локализован, числовой код — нет. Кладём префикс "[Win32:NNN]"
                    // в Details: адаптер через turn.NoteErrorMeta пробрасывает в
                    // TurnAttemptOutcome.Win32ErrorCode, TurnErrorClassifier ловит 206 и
                    // отдаёт PromptOverflow (фолбэк не запускается). Префикс стоит первым
                    // токеном и HasWin32Marker в классификаторе начинает строго с него —
                    // случайные упоминания "[Win32:206]" в обычной переписке чата ложно не
                    // ловятся. Задача dc641949 (инцидент 2026-09-07, чат 74f1c3d6).
                    //
                    // PromptOverflowException: локальный детерминированный сбой, мы его
                    // узнаём заранее на склейке промпта и Process.Start не вызываем — но
                    // Win32Exception-маркер ставим тот же (206), адаптер видит PromptOverflow
                    // по тому же каналу. Текст в Text берём осмысленный (TurnFailureText.
                    // PromptOverflow), Generic из ForException тут вводит в заблуждение
                    // («прервался, попробуйте ещё раз» — а проблема в размере промпта).
                    string details;
                    string text;
                    if (ex is PromptOverflowException)
                    {
                        details = $"[Win32:206]{ex.Message}";
                        text = TurnFailureText.PromptOverflow;
                    }
                    else if (ex is Execution.DeviceExecRefusedException refused)
                    {
                        // Отказ устройства локального проекта: текст отказа — человеку, маркер —
                        // классификатору фолбэка (другая пара не лечит офлайн-устройство)
                        details = TurnErrorClassifier.DeviceRefusedMarker + ex.Message;
                        text = TurnFailureText.ForException(ex);
                        // Руки держит другой ход этой машины — бейдж говорит это сам, а не «устройство недоступно»
                        if (refused.Reason == Execution.DeviceExecRefusal.HandsBusy)
                            await _onMessage(new HandsStatusMessage(HandsChatStates.Unavailable, Reason: HandsEndReason.Busy));
                    }
                    else if (ex is Execution.IsolationUnavailableException isolation
                             && isolation.Reason == Execution.IsolationUnavailableException.SliceFrozen)
                    {
                        // Slice изоляции агентов заморожен (окно бенча, инцидент 21.11): запуск
                        // процесса невозможен до оттаивания — отказ среды, не провайдера. Маркер —
                        // первым токеном Details, как ProcessKilledMarker: классификатор фолбэка
                        // по нему даёт FallbackErrorClass.SliceFrozen (без подмены и кулдауна),
                        // текст — фиксированная формулировка S2.
                        details = TurnErrorClassifier.SliceFrozenMarker + ex.Message;
                        text = TurnFailureText.SliceFrozen;
                    }
                    else if (ex is System.ComponentModel.Win32Exception w32)
                    {
                        details = $"[Win32:{w32.NativeErrorCode}]{ex.Message}";
                        text = TurnFailureText.ForException(ex);
                    }
                    else if (ex is SubscriptionRouteRefusedException)
                    {
                        // Мёртвый маршрут подписки (SUB-2KEY, находка 3 ревью 59eb0e06): маркер —
                        // первым токеном Details, по образцу DeviceExecRefusedException. Адаптер
                        // по нему даёт класс RouteDead, и ротация уровня 1 уводит ход на живую
                        // соседнюю подписку пула (в master чат, закреплённый на исчерпанной
                        // подписке, при живом соседе переезжал тихо). Соседей нет — в ленту
                        // приходит тот же человеческий отказ (Text не меняется, маркер живёт
                        // в Details — как у Device/SliceFrozen).
                        details = TurnErrorClassifier.SubscriptionRouteDeadMarker + ex.Message;
                        text = TurnFailureText.ForException(ex);
                    }
                    else
                    {
                        details = ex.Message;
                        text = TurnFailureText.ForException(ex);
                    }
                    await _onMessage(new ErrorMessage(text, Details: details));
                }
                finally
                {
                    // Ход закончился — следующий (если его инициирует человек) идёт с полным
                    // набором инструментов; действует ровно на ход внутри _turnLock
                    _currentTurnAgentDepth = 0;
                    _currentTurnSuppressTasksExecute = false;
                    // Явная модель хода (голосовой) тоже действует ровно на ход: сбрасываем,
                    // чтобы следующий (обычный) ход шёл на модели чата, а не на голосовой
                    _turnModelOverride = null;
                    _turnChildSnapshot = null;
                    // Строка фазы принадлежит ходу: ход, закончившийся без своего события (смерть/
                    // ошибка до первого события), не должен оставлять флаг «показано» — иначе
                    // опоздавшая строка убираемого процесса дала бы «done» без первого события
                    // следующего хода
                    _startPhaseShown = false;
                    // Семафор мог уйти вместе с адаптером — Release тогда некому и незачем
                    try { _turnLock.Release(); } catch (ObjectDisposedException) { /* адаптер уже снесён */ }
                }
            }
            catch (Exception ex)
            {
                // Гонка с DisposeAsync (реанимация зависшего чата убивает адаптер под
                // запаркованным ходом): ход тихо отменяем, но фиксируем в логе —
                // необработанное исключение fire-and-forget невидимо нигде
                Console.Error.WriteLine($"[ClaudeSession] Ход не стартовал (гонка с dispose сессии {Info.Id}): {ex.Message}");
                // TS-16: здесь цепочка доставки и обрывается: RunTurnAsync не начат — ни result,
                // ни exited по этому ходу нет, а их «done» на фронте строку и не снимал бы (queued
                // переживает их по keepQueued). Показанную этой постановкой «В очереди» закрываем
                // здесь же — иначе она висит до ошибки, перезагрузки страницы или фазы следующего
                // хода. Вне очереди (lock был свободен — ход пошёл сразу, строку не показывали)
                // снимать нечего; двойного «done» нет: этот путь не пересекается ни с одним выходом,
                // закрывающим фазу. Гейт EmitStartPhaseAsync(«done») — по _startPhaseShown, а
                // «queued» его не взводит (фаза принадлежит следующему ходу), поэтому сообщение
                // идёт напрямую, мимо гейта.
                if (queuedShown)
                {
                    try { await _onMessage(new TurnStartPhaseMessage("done")); }
                    catch (Exception cleanupEx)
                    {
                        Console.Error.WriteLine($"[ClaudeSession] Фаза «done» после отмены хода не доставлена (session {Info.Id}): {cleanupEx.Message}");
                    }
                }
            }
            finally { Interlocked.Decrement(ref _queuedTurns); }
        });

        return Task.CompletedTask;
    }

    private static string MediaTypeForExt(string ext) => ext.ToLowerInvariant() switch
    {
        ".png" => "image/png",
        ".gif" => "image/gif",
        ".webp" => "image/webp",
        _ => "image/jpeg",
    };

    // Блоки изображений для content стартового сообщения. Пустые/слишком большие (>8 МБ) пропускаем.
    private List<object> BuildImageBlocks(IReadOnlyList<string> imagePaths)
    {
        var blocks = new List<object>();
        foreach (var rel in imagePaths)
        {
            try
            {
                var full = SafePath.Join(_rootPath, rel);
                if (!File.Exists(full)) continue;
                var bytes = File.ReadAllBytes(full);
                if (bytes.Length == 0 || bytes.Length > 8 * 1024 * 1024) continue;
                blocks.Add(new
                {
                    type = "image",
                    source = new { type = "base64", media_type = MediaTypeForExt(Path.GetExtension(rel)), data = Convert.ToBase64String(bytes) }
                });
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"[ClaudeSession] Не удалось прочитать вложение-изображение «{rel}»: {ex.Message}");
            }
        }
        return blocks;
    }

    public void RespondPermission(string requestId, string behavior)
    {
        if (_permissionWaiters.TryGetValue(requestId, out var tcs))
            tcs.TrySetResult(behavior);
    }

    // Ответ пользователя на AskUserQuestion — control_response на исходный can_use_tool запрос
    public void AnswerQuestion(string toolUseId, string updatedInputJson)
    {
        if (!_pendingQuestions.TryRemove(toolUseId, out var requestId)) return;
        object updatedInput;
        try { updatedInput = JsonSerializer.Deserialize<object>(updatedInputJson)!; }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[ClaudeSession] Ответ на вопрос не распарсился, отправляем пустой input: {ex.Message}");
            updatedInput = new { };
        }
        SendControlResponse(requestId, new { behavior = "allow", updatedInput });
    }

    // Решение пользователя по плану (ExitPlanMode): approve → allow и Claude продолжает выполнение;
    // reject → deny с комментарием, Claude остаётся в режиме планирования
    public void RespondPlan(string requestId, bool approve, string? feedback)
    {
        if (!_pendingPlans.TryRemove(requestId, out _)) return;
        if (approve)
        {
            // Ждём, что Claude реализует план в этом ходу; если завершит без правок — дошлём команду.
            // allow без updatedInput — CLI продолжит с исходным планом (см. HandleControlRequestAsync)
            _awaitPlanExecution = true;
            _sawToolSinceApprove = false;
            SendControlResponse(requestId, new { behavior = "allow" });
        }
        else
        {
            var message = string.IsNullOrWhiteSpace(feedback)
                ? "Пользователь отклонил план. Уточни план с учётом контекста и предложи заново."
                : $"Пользователь отклонил план с комментарием: {feedback}";
            SendControlResponse(requestId, new { behavior = "deny", message });
        }
    }

    // Обработка control_request(can_use_tool): AskUserQuestion → интерактивная карточка,
    // ExitPlanMode → согласование плана, прочие инструменты → permission-пайплайн.
    // Актуальные CLI шлют permission-запросы именно этим каналом (не sdk_control_request) —
    // авто-allow здесь означал бы исполнение любых команд без карточек.
    private async Task HandleControlRequestAsync(CliRun run, JsonElement root)
    {
        var requestId = root.TryGetProperty("request_id", out var rid) ? rid.GetString() ?? "" : "";
        if (!root.TryGetProperty("request", out var req)) return;
        var subtype = req.TryGetProperty("subtype", out var st) ? st.GetString() : null;
        if (subtype != "can_use_tool") return;

        var toolName = req.TryGetProperty("tool_name", out var tn) ? tn.GetString() ?? "" : "";
        var toolUseId = req.TryGetProperty("tool_use_id", out var tu) ? tu.GetString() ?? "" : "";
        var inputEl = req.TryGetProperty("input", out var ti) ? ti : default;
        var input = inputEl.ValueKind != JsonValueKind.Undefined
            ? JsonSerializer.Deserialize<object>(inputEl.GetRawText())! : new object();

        if (toolName == "AskUserQuestion")
        {
            // Лимит раундов интервью (Minor, волна 3): раньше InterviewProtocol только ПРОСИЛ
            // модель остановиться словами («лимит исчерпан, больше не спрашивай») — факт бэкенд
            // не проверял, и 3-й раунд так же уходил в карточку. Раунд сверх MaxRounds
            // отклоняем прямо на permission-канале — тем же приёмом, что CoordinatorWriteGuard
            // (см. DecidePermissionAsync), только для другого инструмента. Само правило —
            // Core-контракт `TeamInterviewLimit`, общий с текстами штаба.
            // C1c (I5): стадия не хранится — лимит раундов проверяется по хранимой фазе
            // интервью (Phase пишется в тех же точках, где писалась Stage; проекция
            // правила 2 переводит её в стадию Interview).
            if (Info.TeamImplement is { Phase: TeamImplementPhase.Interview } team
                && TeamInterviewLimit.Exhausted(team))
            {
                SendControlResponse(requestId, new
                {
                    behavior = "deny",
                    message = $"Лимит раундов интервью ({TeamInterviewLimit.MaxRounds}) уже " +
                              "исчерпан — больше не спрашивай, оформи остаток неясностей допущениями " +
                              "и заверши интервью маркером работы."
                }, run.Process);
                return;
            }
            // Ждём выбор пользователя — control_response отправит AnswerQuestion.
            // Статус Waiting выставит SessionManager по AskQuestionMessage
            _pendingQuestions[toolUseId] = requestId;
            await _onMessage(new AskQuestionMessage(toolUseId, input));
            return;
        }

        if (toolName == "ExitPlanMode")
        {
            // Режим «План»: Claude представил план — ждём решения пользователя (RespondPlan),
            // НЕ авто-одобряем, иначе план не выносится на согласование.
            // Статус Waiting выставит SessionManager по PlanReviewMessage
            _pendingPlans[requestId] = input;
            var plan = inputEl.ValueKind == JsonValueKind.Object && inputEl.TryGetProperty("plan", out var pl)
                ? pl.GetString() ?? "" : "";
            await _onMessage(new PlanReviewMessage(requestId, plan));
            return;
        }

        // И1 (п.12) + И8: ход ребёнка решает детская граница — ни карточки, ни «всегда
        // разрешать», ни авто-allow. Она здесь, а не в DecidePermissionAsync: решение судит по
        // всему can_use_tool — пути из input и, при симлинке, blocked_path (input.file_path при
        // этом остаётся внутри cwd, наружный назван именно blocked_path — КТ0 п.2), — и свой
        // текст отказа отдаёт модели в том же control_response.
        if (_childPolicy?.Invoke() is not null)
        {
            var (childBehavior, childMessage) = ChildPermissionDecision(req);
            if (childBehavior != "allow") _pendingFileClaims.TryRemove(toolUseId, out _);
            SendControlResponse(requestId, childBehavior == "allow"
                ? (object)new { behavior = "allow" }
                : new { behavior = "deny", message = childMessage }, run.Process);
            return;
        }

        var behavior = await DecidePermissionAsync(requestId, toolName, inputEl, input);
        // Отказ в разрешении ИЛИ Interrupt: инструмент не выполнится, tool_result может не
        // прийти вовсе — снимаем ожидающую заявку атрибуции (см. _pendingFileClaims) ДО раннего
        // return по cancelled, иначе она провисит в словаре до конца жизни ClaudeSession
        // (своего TTL, в отличие от FileChangeAttributor, у _pendingFileClaims нет)
        if (behavior != "allow") _pendingFileClaims.TryRemove(toolUseId, out _);
        if (behavior == "cancelled") return; // Interrupt — процесс убит, отвечать некому
        // allow БЕЗ updatedInput: CLI продолжает с исходным вводом модели. Эхо updatedInput
        // ломало Workflow — возвращённый хэндлером ввод CLI прогоняет через доп. проверку
        // «управляющие символы, скрытые в диалоге одобрения» (исходный ввод модели ей не
        // подвергается), и резолвнутый script именованного workflow её не проходил.
        SendControlResponse(requestId, behavior == "allow"
            ? new { behavior = "allow" }
            : (object)new { behavior = "deny", message = "Пользователь отклонил действие" }, run.Process);
    }

    // Решение по инструменту: правила проекта → «всегда разрешать» этой сессии → карточка
    // пользователю. Возвращает "allow" | "deny" | "cancelled" (Interrupt во время ожидания).
    // ИМЕННАЯ часть детской границы (И1, п.12): allow — только MCP-пара (сервер, инструмент)
    // из детского allow-list; всё остальное, включая встроенные инструменты CLI, — deny.
    // Имя от CLI — «mcp__{сервер}__{инструмент}»; нераспознанное имя — deny (fail-closed).
    // Пять файловых инструментов по одному имени не решаются: без пути их разрешить нельзя,
    // поэтому сюда они и приходят как deny. Полный ответ — по запросу целиком, ниже.
    internal static string ChildPermissionDecision(string toolName)
    {
        const string prefix = "mcp__";
        if (!toolName.StartsWith(prefix, StringComparison.Ordinal)) return "deny";
        var rest = toolName[prefix.Length..];
        var sep = rest.IndexOf("__", StringComparison.Ordinal);
        if (sep <= 0 || sep + 2 >= rest.Length) return "deny";
        return ChildModeAllowList.Allows(rest[..sep], rest[(sep + 2)..]) ? "allow" : "deny";
    }

    // Пять файловых инструментов детского хода (тот же набор, что в --tools, ChildBuiltinTools):
    // решаются по пути, а не по имени.
    private static readonly string[] ChildPathTools = ["Read", "Glob", "Grep", "Write", "Edit"];

    private static (string Behavior, string Message) ChildDeny(string message) => ("deny", message);

    // Детская граница по всему can_use_tool (И8; ADR-041 ред.5–6, решения 53/65/67). Возвращает
    // поведение и текст для модели: у отказа — причину, у allow — пустой.
    //  - инструмент, названный в запретах хода (полем персоны, этапом или детским слоем) — deny по
    //    имени, до пути: вычитание права не должно теряться на границе can_use_tool (И10);
    //  - MCP — пара детского allow-list (именная часть выше);
    //  - Read/Glob/Grep/Write/Edit — по пути через ChildPathPolicy: та же функция путей И8, что
    //    у рельсы «Файлы» и загрузки (решение 65), второй копии правил нет;
    //  - AskUserQuestion — allow (ответ на нём — Б11c);
    //  - неизвестный инструмент или нераспознанный input — deny (fail-closed).
    // Состояния на сессию нет: два can_use_tool одного хода получают ответы своих request_id.
    // Единственный побочный эффект — снимок прежней версии перед Write/Edit существующего
    // файла (Б10c, решение 54): он здесь, где решён путь и есть разрешение, — и он же
    // последняя защита: нет снимка — нет перезаписи.
    private (string Behavior, string Message) ChildPermissionDecision(JsonElement request)
    {
        var toolName = request.TryGetProperty("tool_name", out var tn) ? tn.GetString() ?? "" : "";
        // Запрет инструмента силы решения по пути не отдаёт: репетитор с Access = ReadOnly
        // (Write/Edit в запретах) не пишет в папку предмета, даже когда путь свой. Тот же список
        // уже ушёл в --disallowedTools и CLI не предложит инструмент модели; это вторая граница —
        // на случай, когда запрос всё равно пришёл (полем персоны или этапа он назван позже, чем
        // --tools, и сниматься целым списком больше не может).
        if (_disallowedTools.Contains(toolName, StringComparer.Ordinal))
            return ChildDeny("Инструмент не разрешён ребёнку");
        if (toolName.StartsWith("mcp__", StringComparison.Ordinal))
            return ChildPermissionDecision(toolName) == "allow" ? ("allow", "") : ChildDeny("Инструмент не разрешён ребёнку");
        if (toolName == "AskUserQuestion") return ("allow", "");
        if (Array.IndexOf(ChildPathTools, toolName) < 0) return ChildDeny("Инструмент не разрешён ребёнку");

        var input = request.TryGetProperty("input", out var io) ? io : default;
        // Путь вызова: file_path у Read/Write/Edit, path у Glob/Grep (каталог-основа поиска).
        // У Glob/Grep без path основа поиска — cwd хода, т.е. сама папка предмета: это не
        // «нераспознанный input», а обычный поиск у себя в папке.
        var rawPath = toolName is "Glob" or "Grep" ? JsonStringProp(input, "path") : JsonStringProp(input, "file_path");
        if (rawPath is null && toolName is "Read" or "Write" or "Edit") return ChildDeny("Не распознать аргументы вызова");
        // У Glob каталог обхода называет ещё и pattern: «../*/*.md» обойдёт чужие папки,
        // «/etc/*» — всё вне дерева; при пустом path решение по одному path дало бы allow.
        // Поэтому у Glob судится основа pattern (GlobSearchHostPath), а path остаётся только
        // основой, относительно которой относительная основа резолвится. Инвариант: любой путь,
        // который Glob реально обойдёт, лежит в папке предмета.
        var globPattern = toolName == "Glob" ? JsonStringProp(input, "pattern") : null;
        if (toolName == "Glob" && globPattern is null) return ChildDeny("Не распознать аргументы вызова");
        // При симлинке наружный путь назван полем blocked_path самого запроса — решение по нему.
        var path = JsonStringProp(request, "blocked_path") ?? rawPath;

        var op = toolName switch
        {
            "Read" => ChildPathOp.Read,
            "Glob" or "Grep" => ChildPathOp.List,
            _ => ChildPathOp.Write,
        };

        // Хостовый путь: относительный резолвится против cwd хода — его хостовой counterpart
        // есть _rootPath (WorkingDirectory процесса); абсолютный — путь среды исполнения, он
        // переводится IPathMapper, как остальные пути запуска. Ни одному пути из input не
        // доверяем как абсолютному (КТ0, наблюдение 7). Путь среды вне точек монтирования —
        // он и вне папки предмета: ToHost бросает, и отказываем.
        string hostPath;
        try
        {
            hostPath = path is null ? _rootPath
                : Path.IsPathRooted(path) ? _launcher.Paths.ToHost(path)
                : Path.GetFullPath(path, _rootPath);
        }
        catch (Exception) { return ChildDeny("Файл вне папки предмета"); }

        // Действующий инструментами урока — репетитор (персона-руководитель чата,
        // ChildChatsController): «Для репетитора/» ему читается, ребёнку — нет (решение 65).
        var verdict = ChildPathPolicy.Decide(ChildActor.Tutor, op, hostPath, _rootPath);
        if (verdict.Verdict == ChildPathVerdict.Hidden) return ChildDeny("Нет такого файла");
        if (verdict.Verdict == ChildPathVerdict.Deny) return ChildDeny(verdict.Reason ?? "Файл вне папки предмета");

        // Вторая половина той же границы для Glob: проверен path хода, дальше — основа обхода,
        // которую называет сам pattern. Отказ по ней — те же формулировки ChildPathPolicy.
        if (globPattern is not null)
        {
            string globBase;
            try
            {
                globBase = GlobSearchHostPath(globPattern, hostPath, _launcher.Paths);
            }
            catch (Exception) { return ChildDeny("Файл вне папки предмета"); }
            var baseVerdict = ChildPathPolicy.Decide(ChildActor.Tutor, ChildPathOp.List, globBase, _rootPath);
            if (baseVerdict.Verdict == ChildPathVerdict.Hidden) return ChildDeny("Нет такого файла");
            if (baseVerdict.Verdict == ChildPathVerdict.Deny) return ChildDeny(baseVerdict.Reason ?? "Файл вне папки предмета");
        }

        // Картинка модели без зрения (решение 67): Read отказывается с путём текстовой копии.
        if (toolName == "Read" && !Capabilities.SupportsImages
            && AttachmentInliner.ImageExts.Contains(Path.GetExtension(hostPath)))
            return ChildDeny($"Эта модель не видит картинки. Текстовая копия: {TextCopyPath(hostPath)}");

        // Снимок прежней версии перед перезаписью существующего файла (Б10c, решение 54):
        // нет снимка — нет перезаписи, сбой записи (диск) отказывается здесь, а не бросает
        // наружу из control_response. Нового файла защищать нечем: Snapshot отдаёт null
        // без записи, разрешение остаётся allow.
        if (toolName is "Write" or "Edit")
        {
            try
            {
                ChildTrash.Snapshot(_rootPath, Path.GetRelativePath(_rootPath, hostPath), _turnOwnerId);
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException)
            {
                return ChildDeny("Не сохранить прежнюю версию файла — перезапись отменена");
            }
        }

        return ("allow", "");
    }

    private static string? JsonStringProp(JsonElement el, string prop) =>
        el.ValueKind == JsonValueKind.Object && el.TryGetProperty(prop, out var v) && v.ValueKind == JsonValueKind.String
            ? v.GetString() is { Length: > 0 } s ? s : null
            : null;

    // Каталог, из которого Glob реально начнёт обход: буквальный префикс pattern — сегменты до
    // первого символа «*?[{». Пустая основа («**/*», «*», «**/*.md») — обход от основы поиска,
    // т.е. от hostBase: path хода или, когда path нет, самой папки предмета. Абсолютная основа
    // («/etc/*», контейнерный «/projects/…/*») — путь среды исполнения: переводится IPathMapper,
    // как остальные пути запуска; вне точек монтирования ToHost бросает — вызывающий отказывает.
    // Относительная («../*», «Материалы/../../x/*») резолвится против hostBase через
    // Path.GetFullPath, а не SafePath.Join: Join срезает ведущие разделители и молча приклеил бы
    // «/etc/*» к папке предмета — отказ по чужому абсолютному пути исчез бы (шапка SafePath).
    private static string GlobSearchHostPath(string pattern, string hostBase, IPathMapper paths)
    {
        var cut = pattern.IndexOfAny(['*', '?', '[', '{']);
        var baseDir = (cut < 0 ? pattern : pattern[..cut]).TrimEnd('/', '\\');
        if (baseDir.Length == 0) return hostBase;
        return Path.IsPathRooted(baseDir) ? paths.ToHost(baseDir) : Path.GetFullPath(baseDir, hostBase);
    }

    // Путь текстовой копии картинки (решение 67): форма копии — одна функция
    // ChildPathPolicy.TextCopyOf (решение 90): тот же относительный путь в «.ccs-text/» с
    // сохранённым расширением оригинала. Саму копию пишет не здесь (Б11b/Б13c) — здесь только
    // подсказка модели.
    private string TextCopyPath(string hostPath)
    {
        var root = _rootPath.TrimEnd('/', '\\').Replace('\\', '/');
        var norm = hostPath.Replace('\\', '/');
        var rel = norm.StartsWith(root + "/", StringComparison.OrdinalIgnoreCase)
            ? norm[(root.Length + 1)..]
            : Path.GetFileName(norm);
        return ChildPathPolicy.TextCopyOf(rel);
    }

    // Встроенные инструменты, разрешённые ребёнку (И11; решение 10 в новой форме — ADR-041 ред. 5):
    // чтение/поиск/запись файлов хода и «вопрос с кнопками» AskUserQuestion (ответ на нём — Б11c).
    // Форма — разрешающий список «--tools a,b,c» (CLI 2.1.325: «specify tool names (e.g.
    // "Bash,Edit,Read")»), а не список запретов: набор встроенных меняется от версии к версии
    // (в 'default' этого CLI уже нет Glob/Grep). Прежний «--tools» от BareMode (его BareTools)
    // снимается: у детского хода свой список, он сильнее любого чужого.
    internal static readonly string[] ChildBuiltinTools =
        ["Read", "Glob", "Grep", "Write", "Edit", "AskUserQuestion"];

    internal static void ForceChildBuiltinTools(List<string> args)
    {
        for (var i = args.Count - 1; i >= 0; i--)
        {
            if (args[i] != "--tools") continue;
            args.RemoveAt(i);
            if (i < args.Count) args.RemoveAt(i);
        }
        args.AddRange(["--tools", string.Join(",", ChildBuiltinTools)]);
    }

    private async Task<string> DecidePermissionAsync(string requestId, string toolName, JsonElement inputEl, object toolInput)
    {
        // И1 (ADR-041, п.12): ход ребёнка решает ТОЛЬКО детская граница. Ни карточки, ни
        // «всегда разрешать», ни авто-allow исполнителя/персоны/режима — любой запрос вне
        // границы отклоняется сразу. Снимок политики, а не флаг сессии: выключение профиля
        // действует со следующего запроса. Актуальный канал (control_request/can_use_tool)
        // решается целиком в HandleControlRequestAsync — там виден весь запрос, включая путь и
        // blocked_path. Сюда детский запрос приходит старым каналом (sdk_control_request:
        // только tool_name + tool_input, без полей запроса) — по одному имени, где пять
        // файловых инструментов не разрешить (fail-closed).
        if (_childPolicy?.Invoke() is not null) return ChildPermissionDecision(toolName);

        // Гард «координатор не пишет код сам» (Э7-фикс, Ф3): жёстче project-правил и «всегда
        // разрешать» — иначе достаточно один раз кликнуть «Разрешить всегда» на Bash, и
        // настройка перестаёт что-либо значить. См. CoordinatorWriteGuard про эвристику
        // и про то, почему это работает не в любом --permission-mode. Условие — флаг
        // контекста запуска: TeamImplement.CoordinatorNoCode даёт тот же true (штаб),
        // ключевой чат фичи — через признак шва (Ф3); поведение штаба не меняется.
        if (_coordinatorNoCode
            && CoordinatorWriteGuard.IsShellTool(toolName)
            && inputEl.ValueKind == JsonValueKind.Object
            && inputEl.TryGetProperty("command", out var cmdEl)
            && cmdEl.ValueKind == JsonValueKind.String
            && CoordinatorWriteGuard.LooksLikeFileWrite(cmdEl.GetString()))
            return "deny";

        // Жёсткий отказ CLI-агенту по абсолютному {data}/wiki/** (ADR-035 §2, S1c): сильнее
        // project-правил, «всегда разрешать» и авто-allow исполнителя задачи — единственный
        // писатель вики это Хранитель. Тот же отказ статически записан в настройках
        // запуска CLI (ClaudeRuntimeSettings.WikiDenyRules): там CLI отказывает сам, не спрашивая
        // нас (в acceptEdits правку файла он не выносит на карточку вовсе); эта ветка —
        // серверный backstop: обычный режим, пути вне корня сессии и исполнитель. Bash не
        // запрещаем — дрейф вики ловит манифест S2b. Детали — в IsWikiWriteDenied.
        if (IsWikiWriteDenied(toolName, inputEl)) return "deny";

        // Правила проекта: deny приоритетнее; allow — авто-разрешить; null — спросить пользователя
        var ruleDecision = PermissionRuleEvaluator.Evaluate(_permissionRules?.Invoke(), toolName, inputEl);
        if (ruleDecision == "deny") return "deny";
        // Режим «Авто» обещает «действует сам»: shell-команды разрешаем без карточки,
        // необратимые (стоп-список IrreversibleCommandGuard) — как раньше спрашивают.
        // Строго ПОСЛЕ deny-правил проекта: явный запрет сильнее авто-разрешения.
        // Режим — ЭФФЕКТИВНЫЙ (Ф3): у координатора фичи хранимый AcceptEdits поднят до Auto
        // в аргументах запуска, и авто-разрешение shell должно следовать за ним, а не за
        // хранимым режимом.
        if (ruleDecision == null
            && EffectiveMode == ClaudeMode.Auto
            && IrreversibleCommandGuard.IsShellTool(toolName)
            && inputEl.ValueKind == JsonValueKind.Object
            && inputEl.TryGetProperty("command", out var autoCmdEl)
            && autoCmdEl.ValueKind == JsonValueKind.String
            && !IrreversibleCommandGuard.LooksIrreversible(autoCmdEl.GetString()))
            return "allow";
        // Прогон тестов и сборка в «Авто» — как безопасный Bash: без карточки. Только эти два
        // инструмента, другие MCP сюда не расширять. Персону без Bash/ReadOnly режут узел
        // (BuildTestsContext) и сам вызов (TestsToolset, DevToolset) — авто-разрешение их не обходит.
        // Режим — ЭФФЕКТИВНЫЙ (Ф3), как у shell-авто-разрешения выше.
        if (ruleDecision == null
            && EffectiveMode == ClaudeMode.Auto
            && (string.Equals(toolName, RunTestsToolName, StringComparison.Ordinal)
                || string.Equals(toolName, BuildToolName, StringComparison.Ordinal)
                || string.Equals(toolName, StartStandToolName, StringComparison.Ordinal)
                || string.Equals(toolName, StopStandToolName, StringComparison.Ordinal)))
            return "allow";
        // Сессия-исполнитель задачи или ход правила автоматизации персоны работают автономно —
        // отвечать на карточку разрешения некому (чат никто не открывал), и без этого исполнитель
        // вязнет в первом же permission-запросе (status=Waiting до таймаута в 60 мин) и не может
        // работать. Разрешаем ВСЕ инструменты автоматически: deny-правило проекта выше учтено,
        // а права персоны уже ограничены Persona.Tools и ExtraDisallowedTools.
        if (ruleDecision == null && (Info.TaskExecution || Info.AutomationRuleId is not null)) return "allow";
        // Чат с персоной в AcceptEdits — автономный собеседник (решение 22.10): без карточек
        // согласия на Bash и прочее вне правил CLI. Deny-правила проекта (выше), ExtraDisallowedTools
        // и ограничения персоны (Persona.Tools, Access) остаются; карточка — только у чатов без
        // персоны и у Default/Plan, выбранных человеком; «Авто» не трогаем. Сознательная замена
        // внешнего классификатора «Авто», где каждый вызов стоил 10–120 с.
        if (ruleDecision == null && Info.PersonaId is not null && Info.Mode == ClaudeMode.AcceptEdits) return "allow";
        // Свои MCP-серверы — без карточки, см. комментарий у BuiltInMcpServerPrefixes.
        if (ruleDecision == null && Array.Exists(BuiltInMcpServerPrefixes, p => toolName.StartsWith(p, StringComparison.Ordinal)))
            return "allow";
        // Редактор картинок (ADR-019 §4): действия агента и так видны в ленте, список — из
        // контекста хода, а не из сессии: сервер едет в любой чат проекта
        if (ruleDecision == null && IsImageEditorAutoAllowed(_imageEditorMcp, toolName)) return "allow";
        // Звук (ADR-021 §5) — так же: запуски видны нитью и карточкой с ценой
        if (ruleDecision == null && IsAudioEditorAutoAllowed(_audioEditorMcp, toolName)) return "allow";
        if (ruleDecision == null && IsVideoEditorAutoAllowed(_videoEditorMcp, toolName)) return "allow";
        if (ruleDecision == null && IsTurnContextAutoAllowed(_turnContextMcp, toolName)) return "allow";
        // План текущего хода (BuiltInTaskPlanTools) — тоже без карточки: побочных эффектов
        // вне сессии у него нет, а спрашивать пришлось бы на КАЖДЫЙ шаг плана. В голосовом
        // режиме и hands-free отвечать на такую карточку вовсе некому — ход завис бы в
        // Waiting до таймаута. Ветка стоит превентивно: если CLI разрешения на эти тулы не
        // спрашивает, она просто не сработает. Оба канала permission-запроса
        // (sdk_control_request и основной) сходятся сюда — второго места для правки нет.
        if (ruleDecision == null && Array.Exists(BuiltInTaskPlanTools, t => string.Equals(t, toolName, StringComparison.Ordinal)))
            return "allow";
        // «Всегда разрешать» этого чата: читаем с ЖИВОЙ сессии (Info — тот же объект, что
        // держит SessionManager), поэтому список свежий на каждый запрос и переживает
        // рестарт сервера. Копию на старте адаптера делать нельзя: RespondPermission
        // дописывает список по ходу разговора.
        if (ruleDecision == "allow"
            || Info.AutoAllowTools.Contains(toolName, StringComparer.OrdinalIgnoreCase)) return "allow";

        var tcs = new TaskCompletionSource<string>();
        _permissionWaiters[requestId] = tcs;

        // Статус Waiting выставит SessionManager по PermissionRequestMessage,
        // Working вернёт SessionManager.RespondPermission по ответу пользователя
        await _onMessage(new PermissionRequestMessage(requestId, toolName, toolInput));

        string behavior;
        try
        {
            // Ждём ответа пользователя или таймаута 60 минут
            behavior = await tcs.Task.WaitAsync(TimeSpan.FromMinutes(60));
        }
        catch (TaskCanceledException)
        {
            // Interrupt() отменил TCS через TrySetCanceled() — процесс уже убит
            _permissionWaiters.TryRemove(requestId, out _);
            return "cancelled";
        }
        catch (TimeoutException)
        {
            // Пользователь не ответил — deny и продолжаем
            _permissionWaiters.TryRemove(requestId, out _);
            return "deny";
        }
        _permissionWaiters.TryRemove(requestId, out _);

        // «Всегда разрешать» для CLI — обычный allow; сам инструмент в Session.AutoAllowTools
        // положил SessionManager.RespondPermission (он же сохранил стор).
        return behavior == "allow_always" ? "allow" : behavior;
    }

    // Встроенный deny записи в вику (ADR-035 §2): Edit/Write/NotebookEdit по пути под
    // {data}/wiki/ этого инстанса. Отказ по абсолютному пути, не по маске «/Вики/» —
    // предикат WikiPaths канонический (символьные ссылки, «..», регистр), тот же, что в
    // NotesService и FileService. file_path относительным присылает сам CLI (он резолвит его
    // к своему cwd — корню сессии, не cwd серверного процесса), поэтому относительный путь
    // предваряем _rootPath, иначе IsWikiPath резолвил бы его к текущему каталогу сервера.
    // _dataDir null (тесты/старый контракт) — отказа нет: data-корень нечем проверить.
    private bool IsWikiWriteDenied(string toolName, JsonElement inputEl)
    {
        if (_dataDir is null) return false;
        var pathKey = toolName switch
        {
            "Edit" or "Write" => "file_path",
            "NotebookEdit" => "notebook_path",
            _ => null,
        };
        if (pathKey is null
            || inputEl.ValueKind != JsonValueKind.Object
            || !inputEl.TryGetProperty(pathKey, out var pathEl)
            || pathEl.ValueKind != JsonValueKind.String)
            return false;
        var path = pathEl.GetString();
        if (string.IsNullOrWhiteSpace(path)) return false;
        if (!Path.IsPathFullyQualified(path)) path = Path.Combine(_rootPath, path);
        return WikiPaths.IsWikiPath(path, _dataDir);
    }

    private void SendControlResponse(string requestId, object responsePayload, Process? target = null)
    {
        var msg = JsonSerializer.Serialize(new
        {
            type = "control_response",
            response = new { subtype = "success", request_id = requestId, response = responsePayload }
        });
        WriteLineToStdin(msg, target);
    }

    // Руки в этом ходе: признак чата, провайдер хода роли не играет (решение владельца
    // 2026-09-27). Признак — свойство сессии, поэтому сигнатура запуска между ходами не мерцает;
    // что провайдер видит (снимки или только текст окон), решает его зрение в BuildTurnMcpConfig.
    private bool HandsActiveNow() => _handsEnabled;

    // Режим прав хода с руками: bypassPermissions не бывает никогда, понижается до acceptEdits
    internal static ClaudeMode HandsPermissionMode(ClaudeMode mode) =>
        mode == ClaudeMode.Bypass ? ClaudeMode.AcceptEdits : mode;

    // Смена режима прав на лету: пишем control_request set_permission_mode в stdin живого
    // процесса. CLI применяет его к идущему ходу (дальнейшие tool-вызовы уже по новому режиму)
    // и отвечает control_response success (reader его игнорирует как неизвестный тип).
    // Нет процесса — false: SessionManager уже обновил Info.Mode, следующий ход пересоздастся с флагом.
    public bool TrySetPermissionModeLive(ClaudeMode mode)
    {
        var proc = _currentProcess;
        if (proc is null || proc.HasExited) return false;
        // Ход с руками в bypassPermissions не уходит и на лету (ADR-016 §7)
        if (_lastHandsActive) mode = HandsPermissionMode(mode);
        var req = JsonSerializer.Serialize(new
        {
            type = "control_request",
            request_id = "setmode_" + Guid.NewGuid().ToString("N")[..12],
            request = new { subtype = "set_permission_mode", mode = mode.ToCliFlag() }
        });
        WriteLineToStdin(req);
        return true;
    }

    // Смена модели на лету: control_request set_model в stdin живого процесса. CLI применяет
    // её к последующим round-trip'ам идущего хода и отвечает control_response success (reader
    // игнорирует). Модель нормализуем как для --model (резолв [1m] по способности пула). Нет
    // процесса — false: SessionManager уже обновил Info.Model, следующий ход пересоздастся с ней.
    public bool TrySetModelLive(string model)
    {
        var proc = _currentProcess;
        if (proc is null || proc.HasExited) return false;
        var req = JsonSerializer.Serialize(new
        {
            type = "control_request",
            request_id = "setmodel_" + Guid.NewGuid().ToString("N")[..12],
            request = new { subtype = "set_model", model = ResolveModelForCli(model) ?? model }
        });
        WriteLineToStdin(req);
        return true;
    }

    // Единая точка записи в stdin процесса — под _stdinLock, чтобы параллельные
    // control_response (SignalR-потоки + памп) не перемешали JSON-строки
    private void WriteLineToStdin(string line, Process? target = null)
    {
        // target — процесс прогона, приславшего запрос: control_request/can_use_tool приходит
        // из stdout конкретного прогона, и ответ должен вернуться в НЕГО, а не в _currentProcess,
        // которым к моменту ответа мог стать уже новый прогон. public-точки входа без контекста
        // прогона (AnswerQuestion/RespondPlan из SignalR-потока) передают null → пишем в текущий.
        var proc = target ?? _currentProcess;
        if (proc is null || proc.HasExited) return;
        _stdinLock.Wait();
        try
        {
            proc.StandardInput.WriteLine(line);
            proc.StandardInput.Flush();
        }
        catch (Exception ex)
        {
            // Процесс мог завершиться между проверкой и записью
            Console.Error.WriteLine($"[ClaudeSession] Запись в stdin не удалась: {ex.Message}");
        }
        finally { _stdinLock.Release(); }
    }

    // Закрытие stdin под тем же локом — не обрываем чужую запись на середине строки.
    // StdinClosed помечаем до Close: прогон с закрытым stdin ходы больше не принимает
    private void CloseStdin(CliRun run)
    {
        _stdinLock.Wait();
        try
        {
            run.StdinClosed = true;
            run.Process.StandardInput.Close();
        }
        catch { /* поток уже закрыт или процесс мёртв — не критично */ }
        finally { _stdinLock.Release(); }
    }

    // Закрыть stdin, только если прогон реально простаивает. Проверка условия — ПОД
    // _stdinLock: между внешней проверкой и закрытием мог проскочить TrySubmitTurn
    // (TurnDone=false), и безусловное закрытие оставило бы свежий ход с мёртвым stdin
    // (permission-ответы не записать, ход умер бы по часовому IdleTimeout)
    // Недоставленное в очереди CLI (поставлено посреди продолжения) — следующее продолжение
    // начнётся сразу за этим result, ему тоже нужен stdin
    private void CloseStdinIfIdle(CliRun run)
    {
        var queued = _transcriptTailer?.HasQueuedDeliveries() == true;
        _stdinLock.Wait();
        try
        {
            if (!run.TurnDone || run.HasPendingBg || queued || run.StdinClosed) return;
            run.StdinClosed = true;
            run.Process.StandardInput.Close();
        }
        catch { /* поток уже закрыт или процесс мёртв — не критично */ }
        finally { _stdinLock.Release(); }
    }

    // Отдать ход живому процессу доживающего прогона (same-process ход). false — прогон
    // непригоден (умер/stdin закрыт/запись сорвалась): ход пойдёт новым процессом
    private bool TrySubmitTurn(CliRun run, string userMessageJson, long turnSeq, string turnUuid)
    {
        _stdinLock.Wait();
        try
        {
            if (run.StdinClosed || run.Process.HasExited) return false;
            // Принятые уточнения этого прогона ещё не получили вердикта (Completed/Unproven):
            // следующий ход в этот прогон не отдаём — его текст ушёл бы в тот же неразобранный
            // хвост и остался бы без доказательства доставки. Отказ здесь = прежний путь
            // (новый процесс или очередь), а не потеря.
            if (_acceptedSteers.Count > 0) return false;
            // Идёт ход-продолжение CLI (ответ на task-notification) — его result придёт
            // раньше нашего и не должен завершить этот ход
            if (run.ContinuationActive)
            {
                Interlocked.Increment(ref run.SkipResults);
                run.ContinuationActive = false;
                // Continuation — отдельный режим: фильтр SkipResults из Д1 защищает его событийный
                // хвост. ReuseSubmit неприменим (окно продолжения, а не завершающийся прогон).
                run.ReuseSubmit = false;
                CorrTrace("submit-turn(skip++)", Info.Id, run);
            }
            else
            {
                // Без continuation и фоновых задач прогон после result уже завершается —
                // same-process submit в такое окно это гонка с умирающим процессом. Хвостовые
                // события обречённого процесса ложно взвели бы TurnGotEvent (фильтра SkipResults
                // тут нет) → смерть ушла бы как легитимный Unreachable. Флаг заставляет
                // ShouldRetryEmptyExit трактовать её как TOCTOU (тихий ретрай той же парой).
                // Доживающие агенты (HasPendingBg) держат процесс живым — там ход легитимен,
                // смерть посреди хода реальна, ретрай не нужен.
                run.ReuseSubmit = !run.HasPendingBg;
                CorrTrace("submit-turn(no-skip)", Info.Id, run);
            }
            // Ход принят живым прогоном — его exited теперь наш (метка обновляется до записи
            // в stdin: reader увидит уже новое значение, если процесс умрёт сразу после submit)
            Interlocked.Exchange(ref run.LastTurnSeq, turnSeq);
            run.TurnTcs = CliRun.NewTcs();
            run.TurnDone = false;
            run.HeldForQueuedDelivery = false;
            run.TurnGotEvent = false;       // новый ход — событий прогона ещё не было
            // Факт внутренних повторов CLI — per-turn: паспорт хода отражает только ЭТОТ ход,
            // а не накопленное с момента старта процесса (new-process стартует с нулями сам)
            run.CliRetry = new CliRetryStats(0, 0, null);
            // Хвост stderr — per-turn: ProcessDeathMessage читает только stderr ЭТОГО хода,
            // а не накопленный с момента старта процесса (иначе маркер «file not found» из
            // прошлого хода ложно сработал бы на новом). Метка времени последней строки —
            // тоже per-turn: WaitForStderrDrainAsync не должен ждать «завтра» по прошлому ходу.
            run.StderrTail = null;
            run.LastStderrTick = 0;
            run.RetryOnEmptyExit = true;    // same-process: смерть до первого события = гонка TOCTOU
            ArmEchoWait(run, turnUuid); // result'ы до эха этого сообщения — чужие
            run.Process.StandardInput.WriteLine(userMessageJson);
            run.Process.StandardInput.Flush();
            return true;
        }
        catch (Exception ex)
        {
            run.TurnDone = true; // прогон между ходами; финализация резолвит его TurnTcs
            Console.Error.WriteLine($"[ClaudeSession] Ход в живой процесс не записался, стартуем новый: {ex.Message}");
            return false;
        }
        finally { _stdinLock.Release(); }
    }

    // ── Уточнение ИДУЩЕГО хода: одна целая строка в stdin живого прогона (W2-STDIN) ────
    // Отличается от TrySubmitTurn именно тем, чего НЕ трогает: TurnTcs/TurnSeq/PendingEchoUuid/
    // SkipResults идущего хода остаются как были — уточнение не начинает ход и не меняет его
    // корреляцию. Исход — enum, исключения наружу нет: на любом отказе вызывающий идёт прежним
    // путём (очередь следующего хода), а не падает посреди хаба.
    // Unsupported — когда доказать доставку нельзя в принципе: провайдер не умеет mid-turn input
    // или транскрипта нет на сервере (локальный проект: он на устройстве, своего файла мы не
    // видим). «Не доказать» значит потерять добавку бесследно — прежняя очередь её сохранит.
    // Обёртка без ожидания: вся работа — запись в stdin под локом, асинхронного здесь нет;
    // Task — только контракт интерфейса.
    public Task<SteerOutcome> TrySteerAsync(string text, string steerId) => Task.FromResult(TrySteerCore(text, steerId, expectedTurnSeq: null));

    // R1-3: fenced-шов — добавка адресована конкретному ходу по номеру. Отличие от
    // двухаргументного пути только в одной проверке, но она принципиальна: без неё добавка,
    // прицеленная в auto-ход исполнителя, сможет уехать в следующий ход (между ними у
    // прогона нет awaited-ожидателя, который сам по себе исключал бы это окно).
    public Task<SteerOutcome> TrySteerAsync(string text, string steerId, long expectedTurnSeq)
        => Task.FromResult(TrySteerCore(text, steerId, expectedTurnSeq));

    private SteerOutcome TrySteerCore(string text, string steerId, long? expectedTurnSeq)
    {
        if (string.IsNullOrEmpty(text) || string.IsNullOrEmpty(steerId)) return SteerOutcome.Unsupported;
        if (!Capabilities.SupportsMidTurnInput || !_transcriptOnServer) return SteerOutcome.Unsupported;

        var run = _run;
        // Пустого прогона нет — хода нет; повторный путь (очередь) здесь и нужен.
        if (run is null) return SteerOutcome.TurnEnded;

        // Строка собирается ДО лока: она не зависит от состояния прогона, а держать длинный
        // текст под `_stdinLock` нельзя — тем же локом держат permission-ответы идущего хода.
        var line = JsonSerializer.Serialize(new
        {
            type = "user",
            uuid = steerId,
            message = new { role = "user", content = text },
            priority = "next",
        });

        _stdinLock.Wait();
        try
        {
            // Все проверки жизни — ПОД этим же локом, рядом с записью: между проверкой и
            // записью не должно влезть ни CloseStdin (закрытие посреди нашей строки), ни
            // TrySubmitTurn (чужой новый ход), ни вторая наша попытка (две частичные строки).
            // TurnDone=true — активного пользовательского хода в этом прогоне нет: строка с
            // priority=next ушла бы в холостой ход CLI, которого мы не ждём, — это TurnEnded.
            if (run.TurnDone || run.StdinClosed || run.Process.HasExited) return SteerOutcome.TurnEnded;
            // SkipResults>0: наш submit пришёл, пока шло ход-продолжение CLI. Его хвост ещё
            // не вычитан, и наш ход ещё не начался — окно не для уточнения этого хода.
            if (Volatile.Read(ref run.SkipResults) > 0) return SteerOutcome.TurnEnded;
            // Fenced-путь: добавка предъявляет номер хода, которому адресована. Номер обязан
            // совпасть и с последним ХОДОМ сессии (SubmittedTurnSeq), и с номером, который
            // прогон принял (LastTurnSeq). Обе записи идут под этим же _stdinLock (инкремент
            // Submit в RunTurnAsync — до подачи, смена LastTurnSeq — в TrySubmitTurn и на старте
            // процесса), поэтому проверка и запись ниже неделимы относительно подачи следующего
            // хода: устаревший номер не запишет добавку в чужой (следующий) ход.
            if (expectedTurnSeq is { } expected
                && (Interlocked.Read(ref _turnSeq) != expected
                    || Interlocked.Read(ref run.LastTurnSeq) != expected))
                return SteerOutcome.TurnEnded;
            // Тот же id повторно — он уже в реестре и уже в stdin: повторная строка была бы
            // дублем для модели. Идемпотентность — на стороне адаптера, а не вызывающего.
            if (_acceptedSteers.ContainsKey(steerId)) return SteerOutcome.Accepted;

            run.Process.StandardInput.WriteLine(line);
            run.Process.StandardInput.Flush();
            _acceptedSteers[steerId] = new AcceptedSteer(text);
            CorrTrace($"steer-write(accepted)", Info.Id, run);
            return SteerOutcome.Accepted;
        }
        catch (Exception ex)
        {
            // Половина строки могла уже уйти в pipe — запись снимаем обязательно: иначе
            // «принятая» добавка осталась бы без строки, а её текст ушёл бы в очередь вторым разом.
            _acceptedSteers.TryRemove(steerId, out _);
            Console.Error.WriteLine(
                $"[ClaudeSession] Уточнение хода не записалось в stdin (session {Info.Id}, steer {steerId}): {ex.Message}");
            return SteerOutcome.WriteFailed;
        }
        finally { _stdinLock.Release(); }
    }

    // Эхо этой добавки приходило. Быстрый сигнал «CLI взял строку» — НЕ доказательство
    // доставки: её доказывает только uuid в своём resume-транскрипте (см. SteerDeliveryVerdict).
    public bool HasSteerEcho(string steerId) => IsSteerEchoSeen(steerId);

    private bool IsSteerEchoSeen(string steerId)
    {
        if (!_steerEchoSeen.TryGetValue(steerId, out var seenAt)) return false;
        // TTL — по времени прогона: эхо живого CLI приходит секунды, а запись старше 10 минут
        // относится к уже закрытому эпизоду и ничего не решает.
        if (Environment.TickCount64 - seenAt > (long)SteerEchoTtl.TotalMilliseconds)
        {
            _steerEchoSeen.TryRemove(steerId, out _);
            return false;
        }
        return true;
    }

    public void Interrupt()
    {
        // Смерть процесса ниже — ожидаемая: помечаем ход прерванным ДО Kill, чтобы обработчик
        // Exited (он прилетает асинхронно, иногда мгновенно) уже видел флаг и не слал ошибку.
        // Флаг снимается в начале следующего хода (RunTurnAsync).
        _interruptedByUser = true;
        if (_currentProcess is { } proc) _launcher.Kill(proc, _currentTurnId);
        // Ход убит, но Workflow-агенты — независимые процессы и не обязаны погибнуть вместе
        // с ним (см. NoteOwnerProcessGone): даём им короткое окно доказать, что работа жива,
        // вместо немедленного «прерван»
        List<WorkflowWatcher> workflowWatchers;
        lock (_workflowWatchers) workflowWatchers = _workflowWatchers.Where(w => !w.IsDisposed).ToList();
        foreach (var w in workflowWatchers) w.NoteOwnerProcessGone();
        // Отменяем все ожидающие permission-диалоги: процесс убит, ответа не будет
        CancelPendingControlResponses();
        _awaitPlanExecution = false;
        _forceNonPlanNextTurn = false;
    }

    // Формат маркера реплики человека (шаг 1 плана «сжатие с сохранением дословного»).
    // Прокси (шаг 3) найдёт ВСЕ вхождения маркера, для каждого возьмёт N кодовых точек
    // сразу после "-->\n" и примет только то, чей хеш совпал. N = длина сырого текста в
    // КОДОВЫХ ТОЧКАХ Unicode (EnumerateRunes, не Length: прокси на Python считает кодовыми
    // точками, эмодзи по .Length разойдутся). sha = первые 8 hex (нижний регистр) SHA-256
    // от UTF-8 байтов сырого текста: цитата маркера в recall/заметке/реплике хеш не пройдёт.
    public const string HumanTextMarkerFormat = "<!-- ccs:human-text chars={0} sha={1} -->";

    // Вставка маркера непосредственно перед сырой репликой: маркер + "\n" + сырой текст.
    // Вызывается в SessionManager, где сырой текст ещё отдельна от обвязки (BuildCliTurnText)
    // и вложений (AttachmentInliner) — N и sha относятся ТОЛЬКО к сырой реплике.
    // public static: SessionManager (Main) вызывает до BuildCliTurnText; Main → Llm разрешено.
    public static string WithHumanTextMarker(string rawText)
    {
        var chars = rawText.EnumerateRunes().Count();
        var sha = Convert.ToHexString(
            System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(rawText)))[..8]
            .ToLowerInvariant();
        return string.Format(CultureInfo.InvariantCulture, HumanTextMarkerFormat, chars, sha) + "\n" + rawText;
    }

    // Маркер реплики человека (WithHumanTextMarker) ставится только на прозу человека — там,
    // где его защита имеет смысл. Не ставим:
    //  • на слэш-команды/скиллы (сырой текст после TrimStart() начинается с '/'): команда —
    //    не поправка и не ограничение, её дословная защита не нужна, а разворот скилла
    //    (SkillsService.TryExpandSkill) важнее — маркер первой строкой ломал бы его, потому
    //    что TryExpandSkill выходит по message[0] != '/';
    //  • на не-человеческие ходы: auto (автоматика), systemDirective (цикл «до готово»,
    //    доклады), ходы с senderPersonaId (реплики персон в групповом чате).
    // public static: SessionManager (Main) вызывает; Main → Llm разрешено.
    public static bool ShouldMarkHumanText(string rawText, bool auto, bool systemDirective, string? senderPersonaId)
    {
        if (auto || systemDirective || senderPersonaId is not null) return false;
        return !IsSlashCommand(rawText);
    }

    // Слэш-команда/скилл: сырой текст после TrimStart() начинается с '/'. Единый предикат для
    // маркера реплики (ShouldMarkHumanText) и хвоста хода: всё, что приклеено перед командой,
    // ломает её распознавание в CLI (/compact превращается в обычную реплику).
    public static bool IsSlashCommand(string rawText) => rawText.TrimStart().StartsWith('/');

    // Склейка хвоста хода: recall + text. Маркер реплики (WithHumanTextMarker) уже стоит
    // в text (вставлен в SessionManager до обвязки). Без recall (joinedRecall null/пусто)
    // возвращаем text как есть. internal static: юнит-тест проверяет склейку без процесса CLI.
    internal static string BuildTurnTextForCli(string? joinedRecall, string text)
    {
        if (string.IsNullOrEmpty(joinedRecall))
            return text;
        return joinedRecall + "\n\n---\n\n" + text;
    }

    // Фаза старта хода для строки статуса в ленте (TurnStartPhaseMessage). Лёгкое эфемерное
    // событие: сбой доставки не должен ронять ход. «done» шлём один раз после показанной фазы.
    // Флаг пер-ходовый по построению: его взводит только «context» (внутри _turnLock, у самого
    // хода), а «queued» — нет: ход в очереди не владеет флагом, и события идущего хода его
    // строку «В очереди» не снимают.
    private volatile bool _startPhaseShown;

    private async Task EmitStartPhaseAsync(string phase)
    {
        if (phase == "done")
        {
            if (!_startPhaseShown) return;
            _startPhaseShown = false;
        }
        else if (phase != "queued") _startPhaseShown = true;
        try { await _onMessage(new TurnStartPhaseMessage(phase)); }
        catch (Exception ex) { Console.Error.WriteLine($"[ClaudeSession] Фаза старта хода не доставлена: {ex.Message}"); }
    }

    private async Task RunTurnAsync(string text, IReadOnlyList<string> imagePaths, int agentDepth,
        bool suppressTasksExecute, CancellationToken ct, string? turnModelOverride = null,
        ChildPolicySnapshot? childSnapshot = null)
    {
        // Глубина делегирования действует ровно на этот ход (внутри _turnLock):
        // MCP-конфиг ниже собирается уже с учётом анти-рекурсии, сброс — в finally
        await EmitStartPhaseAsync("context");
        _currentTurnAgentDepth = agentDepth;
        _currentTurnSuppressTasksExecute = suppressTasksExecute;
        // Явная модель хода (голосовой ход на модели места chat-voice): действует ровно на этот
        // ход, сброс в finally ниже. Фолбэк-адаптер ставит то же значение ДО чтения цепочки,
        // поэтому EffectiveModel/EffectiveTurnChain видят его и на старте оркестрации.
        _turnModelOverride = turnModelOverride;
        // Снимок детской политики читается ОДИН раз на ход — на его постановке (SendMessageAsync)
        // — и приходит сюда вместе с текстом (И1/И2): развёртка «/», аргументы, env, ключ и чистка
        // env решаются по одному снимку, а не по независимым чтениям, между которыми профиль могли
        // выключить. Запросы разрешений читают политику сами — им нужна свежесть.
        _turnChildSnapshot = childSnapshot;

        // P31: подстраховка от залипания pending control-состояния. К началу нового хода
        // (предыдущий завершился result'ом) _pendingQuestions/_pendingPlans/_permissionWaiters
        // обязаны быть пусты — ответы на control присланы. Если не пусты, это зависший мусор
        // после смерти процесса в порядке «EOF первым» (AskUserQuestion/ExitPlanMode): тогда
        // HandleProcessExitedAsync выходит по DeathDiagnosed, не доходя до CancelPending, и без
        // этой чистки HasPendingControlResponse() остался бы true навсегда — каждая следующая
        // смерть рапортовала бы «во время ожидания разрешения». TrySetCanceled на уже закрытых
        // waiter'ах — no-op, легитимного ожидания в начале хода не бывает.
        CancelPendingControlResponses();

        // Единственная точка сброса признака пользовательского прерывания: прошлый ход отжит,
        // его отложенное Exited уже никого не касается, а смерть процесса в ЭТОМ ходе снова
        // обязана доехать до клиента ошибкой (P27).
        _interruptedByUser = false;

        // Номер этого хода: садится в прогон, который его примет (CliRun.LastTurnSeq), и уходит
        // наружу в ExitedMessage. Выделяем ДО подачи — снимок SubmittedTurnSeq, снятый вызывающим
        // раньше (фолбэк на старте попытки), гарантированно меньше нашего номера.
        var turnSeq = Interlocked.Increment(ref _turnSeq);

        // Картинки, которые модель показывает в ленте, живут в служебной папке вложений —
        // в git-статусе проекта они светиться не должны. Лениво (один раз за жизнь сессии)
        // и best-effort: нет репозитория или прав на запись — ход это не касается.
        if (!_attachmentsExcludeEnsured && Info.ProjectId is not null)
        {
            _attachmentsExcludeEnsured = true;
            try { AttachmentsGitExclude.Ensure(_rootPath); }
            catch { /* игнор вложений — не критично для хода */ }
        }

        // OTel: корневой спан хода. using гарантирует Dispose в конце метода
        // (все return-пути и исключения). turn_id генерируем здесь — он нужен
        // спану для всех путей (включая same-process, где _launcher.Start не идёт).
        _currentTurnId = Guid.NewGuid().ToString("N")[..12];
        using var turnActivity = TurnTelemetry.StartTurnSpan(
            chatId: Info.Id,
            claudeSessionId: Info.ClaudeSessionId,
            turnId: _currentTurnId,
            model: EffectiveModel,
            provider: Info.Provider);

        // Модель в спане выше — намерение (что просили). Факт назовёт сам CLI по ходу
        // прогона, тогда тег перезапишется на реальную модель; см. HandleStreamJson.
        _turnActivity = turnActivity;
        _turnCliModel = null;
        // Состояние prompt cache хода (см. TrackPromptCache): этот сброс — единственный для
        // прогонов без эха; при эхе он будет сброшен ещё раз на самом эхе.
        ResetTurnPromptCacheMiss();

        // Признак «движок занят ходом» и допуск ходов к локали ведёт FallbackLlmSessionAdapter
        // (слот на попытку, LocalEngineBusyTracker.AcquireAsync): здесь его больше нет, иначе
        // ход считался бы дважды.

        // База дельты хода: у чатов, созданных до фикса расхода, снимка (Session.LastCostState)
        // ещё нет — первый ход после выкатки засчитал бы накопленный итог CLI целиком (повтор
        // инцидента). Засеиваем базу из последней cost-state-записи транскрипта ДО запуска:
        // --resume восстановит ровно этот накопленный итог, и дельта первого хода = расход хода.
        SeedTurnBaseFromTranscript();

        // --print обязателен: без него --output-format/--input-format/--include-partial-messages/--permission-prompt-tool не работают
        // --input-format stream-json нужен: мы посылаем JSON-объекты в stdin, а не plain text
        var args = new List<string>
        {
            "--print",
            "--verbose",
            "--output-format", "stream-json",
            "--input-format", "stream-json",
            "--include-partial-messages",
            // Эхо нашего user-сообщения (isReplay + тот же uuid) — подтверждение, что CLI взялся
            // именно за него: result'ы до эха принадлежат чужим ходам (см. PendingEchoUuid)
            "--replay-user-messages",
            "--permission-prompt-tool", "stdio"
        };

        // Отключаем хуки плагинов на хосте (окна консоли на каждый ход); скиллы остаются.
        // Тем же файлом гасится плагин браузера, если он персоне не положен по роли, и тем же
        // файлом ставится статический deny {data}/wiki/** (ADR-035 §2) — путь файла входит в
        // сигнатуру прогона, но решение постоянно в рамках инстанса: ни браузер, ни data-корень
        // от хода не зависят.
        args.AddRange(ClaudeRuntimeSettings.HooksOffArgs(_launcher, _browserEnabled, _dataDir));

        if (Info.ClaudeSessionId is not null)
            args.AddRange(["--resume", Info.ClaudeSessionId]);

        // Руки этого хода — единственное решение, от которого зависят маркер рук в --mcp-config и
        // режим прав: разойтись они не могут. Shell, сабагенты и запись в .claude/.mcp.json в ходе
        // с руками не запрещаются (решение владельца 3б, ADR-016 §7).
        var handsActive = HandsActiveNow();
        _lastHandsActive = handsActive;
        var disallowed = _disallowedTools;

        // Режим прав у claude CLI задаётся флагом --permission-mode (значения: default,
        // acceptEdits, plan, auto, dontAsk, bypassPermissions), а НЕ --mode (такого флага нет).
        // После одобрения плана один ход выполняем без plan, чтобы Claude реализовал, а не планировал заново.
        // Делегированный ход (agentDepth >= 1: chats_send, ход процесса flow:*) этим ходом не
        // бывает: он идёт с явным режимом чата (для процесса — режимом блока) и признак не
        // тратит — «реализуй одобренный план», обогнанный им, получит его следом. Без флага
        // CLI взял бы defaultMode из .claude/settings*.json проекта, а там может стоять bypass.
        var forceNonPlan = _forceNonPlanNextTurn && agentDepth < 1;
        if (handsActive)
        {
            // Ход с руками идёт с явным режимом всегда: без флага CLI взял бы defaultMode из
            // .claude/settings*.json проекта, а там может стоять bypassPermissions.
            // Режим — ЭФФЕКТИВНЫЙ (Ф3): хранимый dontAsk/bypass координатора не проходит
            // гард режима (CLI в них не выносит Bash на сервер) — HandsPermissionMode понижает
            // только Bypass, dontAsk прошёл бы как есть и погасил CoordinatorWriteGuard.
            var mode = forceNonPlan && Info.Mode == ClaudeMode.Plan ? ClaudeMode.Default : EffectiveMode;
            if (forceNonPlan) _forceNonPlanNextTurn = false;
            args.AddRange(["--permission-mode", HandsPermissionMode(mode).ToCliFlag()]);
            if (mode != ClaudeMode.Bypass) _bypassDowngradeNoticed = false;
            else if (!_bypassDowngradeNoticed)
            {
                _bypassDowngradeNoticed = true;
                await _onMessage(new HandsNoticeMessage(HandsTurnRules.BypassDowngradedText));
            }
        }
        else if (forceNonPlan)
            _forceNonPlanNextTurn = false;
        else
            // ЭФФЕКТИВНЫЙ режим (Ф3): хранимый Session.Mode не переписывается — смена
            // признака (фича закрылась) возвращает чат в режим, выбранный человеком.
            args.AddRange(["--permission-mode", EffectiveMode.ToCliFlag()]);

        // --restricted (CLI ≥ 2.1.248): для персон «Только чтение» (консультанты) — убирает
        // встроенные инструменты запуска команд и WebFetch, держит файловые инструменты внутри
        // рабочего каталога, отказывает bypassPermissions. Fail-closed на стороне CLI в
        // дополнение к disallowed-инструментам (PersonaAccessPolicy); гейты на бэкенде
        // остаются. Встроенный WebSearch и ридер ссылок (MCP web_read) не затронуты:
        // --restricted режет только встроенные инструменты, а не MCP-тулсеты.
        var persona = _personaProvider?.Invoke();
        if (persona is { Access: PersonaAccess.ReadOnly } && CliAtLeast(CurrentCliVersion(), 2, 1, 248))
            args.Add("--restricted");

        // Пустая модель сессии = «по умолчанию»: подставляем глобальную настройку, а не
        // отдаём выбор CLI (иначе «по умолчанию» значило бы в разных местах разные модели)
        if (EffectiveModel is { } turnModel && !string.IsNullOrWhiteSpace(turnModel))
            args.AddRange(["--model", ResolveModelForCli(turnModel)!]);

        // Подбор effort — в одной точке реестра (LlmProviderRegistry.EffortFor). Резолв делается
        // ВСЕГДА, в т.ч. при пустом Info.Effort: для провайдера с SupportedEfforts EffortFor
        // вернёт самый лёгкий уровень (иначе CLI подставит дефолт «high» и qwen3.8-27b через
        // vLLM ответит 400), для родного Claude и провайдеров без SupportedEfforts — null,
        // флаг не ставится, CLI берёт свой дефолт, как было до подмены. Подменять
        // неподдерживаемый провайдером уровень (напр. qwen3.8-27b не принимает «high») —
        // тоже здесь, без своей логики в OneShotClaudeRunner.
        var effortRequested = Info.Effort;
        var effort = _providers?.EffortFor(EffectiveModel, effortRequested);
        // Пара «запрошено × применено» — в паспорт хода (B2): подмена EffortFor видна только по
        // их расхождению, а сырое Session.Effort само по себе подмену не доказывает. Пустое
        // запрошенное пишем как null («не запрашивали»), пустое применённое — null («флага нет»).
        Volatile.Write(ref _turnEffortRequested,
            string.IsNullOrWhiteSpace(effortRequested) ? null : effortRequested);
        Volatile.Write(ref _turnEffortApplied,
            string.IsNullOrWhiteSpace(effort) ? null : effort);
        if (!string.IsNullOrEmpty(effort))
            args.AddRange(["--effort", effort!]);

        // BareMode: краткая карта проекта вместо полной CLAUDE.md. У локальных моделей
        // полная карта съедает контекст и тормозит ход (замер 2026-09-05: ~95 000 токенов
        // против ~2 400 при BareMode + краткой карте). Автозагрузка CLAUDE.md теперь
        // отключается переменной CLAUDE_CODE_DISABLE_CLAUDE_MDS=1 (в envOverrides ниже),
        // а не флагом --bare — MCP, хуки и LSP остаются живыми.
        // Признак берётся от свойств СЕССИИ (EffectiveModel → провайдер), не хода:
        // сигнатура запуска стабильна в пределах сессии, McpToolsetStabilityTests остаётся
        // зелёным.
        //
        // OAuth-инвариант (задача 2026-09-15: снят, см. docs/architecture/llm-providers.md):
        // раньше --bare ломал OAuth-авторизацию, и BareMode был безопасен «структурно» —
        // включался только для не-родных провайдеров. Переменной окружения этот риск не
        // грозит, но проверку в коде пока НЕ снимаем (лишняя работа для этой задачи).
        // Провайдер модели остаётся нужен тем осям, что привязаны к нему, а не к режиму
        // (подсказки следующего сообщения ниже); карта и BareTools — от профиля облегчённого контекста.
        var bareProvider = _providers?.ResolveByModel(EffectiveModel);
        var bareLight = LightProfile;
        // Ход ребёнка (И2′): ни одного аргумента BuildBareModeArgs — карта AI Home системным промптом
        // ребёнку не отдаётся даже на локальном провайдере с BareMode (CLAUDE.md не грузится env'ом ниже).
        if (bareLight is { BareMode: true } && childSnapshot is null)
        {
            try
            {
                var bareArgs = BuildBareModeArgs(
                    _rootPath, _serverContentRoot,
                    bareLight.SystemPromptFile ?? "",
                    bareLight.BareTools,
                    _launcher.Paths,
                    // BareMode-диагностика — под категорией ClaudeSession, не фабрики
                    // (см. поле _sessionLog). Тесты без DI передают null — fallback на _log.
                    _sessionLog ?? (ILogger?)_log,
                    out var bareWarning,
                    out _lastBareModeApplied,
                    out _lastBareModeMapBytes,
                    bareLight.ServerMapFallback);
                if (bareWarning is not null)
                    Console.Error.WriteLine($"[ClaudeSession] {bareWarning}");
                args.AddRange(bareArgs);
            }
            catch (UnauthorizedAccessException ex)
            {
                // SafeJoin бросает на пути ЗА корень (FileService.cs:74). Раньше вылетало
                // из BuildArgs без диагностики и валило ход — теперь ловится тут.
                // Явный сброс _lastBareModeApplied — обязателен: out-параметр в
                // BuildBareModeArgs мог остаться не присвоенным (исключение прилетает
                // ДО bareModeEffective = true), иначе поле несёт значение предыдущего хода.
                Console.Error.WriteLine($"[ClaudeSession] SystemPromptFile за пределами корня, ход без BareMode: {ex.Message}");
                _lastBareModeApplied = false;
                _lastBareModeMapBytes = 0;
            }
            catch (InvalidOperationException ex)
            {
                // ToRuntime: путь не входит в монтирование песочницы (путь есть на хосте,
                // но bind-mount в container его не показывает). См. примечание выше
                // про явный сброс _lastBareModeApplied.
                Console.Error.WriteLine($"[ClaudeSession] SystemPromptFile недоступен в песочнице, ход без него: {ex.Message}");
                _lastBareModeApplied = false;
                _lastBareModeMapBytes = 0;
            }

            // Доп. деградация: BareMode сконфигурирован провайдером, но BuildBareModeArgs
            // сам снял оба флага (файл карты не найден). Случай редкий и обычно означает
            // неполную поставку (bin/SystemPrompts положили не в тот каталог), но видимое
            // предупреждение в логе хода ускоряет диагностику — иначе единственный сигнал
            // это «модель уехала по полной CLAUDE.md», а почему — непонятно.
            if (!_lastBareModeApplied)
            {
                Console.Error.WriteLine(
                    $"[ClaudeSession] BareMode НЕ применён (профиль {bareLight.Source}, " +
                    $"SystemPromptFile={bareLight.SystemPromptFile ?? "<empty>"}). " +
                    $"CLI получит полную CLAUDE.md проекта — локальный исполнитель может " +
                    $"не уложиться в окно. Проверьте наличие файла карты в поставке.");
            }
        }
        else
        {
            // Голый провайдер (облачный или родной Claude) — BareMode не задействован,
            // даже если в его LlmProviderConfig когда-то по ошибке что-то пропишут.
            _lastBareModeApplied = false;
            _lastBareModeMapBytes = 0;
        }

        // Ход ребёнка: свой разрешающий список встроенных (И11, решение 10) и «настройки папки
        // не действуют на ход» (И8): --setting-sources user — CLI читает только user-настройки,
        // .claude/settings*.json cwd его не касаются; --strict-mcp-config — только серверы из
        // --mcp-config этого хода, ни user-scope-конфига, ни .mcp.json cwd. По результатам КТ0
        // п.3–4 (ADR-041 ред. 8, разрез §11.3).
        var childTurn = childSnapshot is not null;
        if (childTurn)
        {
            ForceChildBuiltinTools(args);
            args.AddRange(["--setting-sources", "user"]);
        }
        // В пилоте CLI не должен неявно догружать MCP из настроек пользователя или cwd.
        if (childTurn || bareLight is { McpPilotActive: true })
            args.Add("--strict-mcp-config");

        // Подсказка следующего сообщения: CLI после result испускает prompt_suggestion
        // (генерация фоном с переиспользованием prompt cache хода; при холодном кэше CLI
        // сам пропускает). Только родной Claude — сторонним провайдерам фоновые запросы
        // не включаем (кэш-экономика чужая).
        var promptSuggestionsActive = bareProvider is null;
        if (promptSuggestionsActive)
            args.AddRange(["--prompt-suggestions", "true"]);

        // Файловые сабагенты-персоны. На агентном ходу (agentDepth >= 1) план урезается
        // до pmem-серверов: подсказки и --add-dir не даём (анти-рекурсия, как
        // TASKS_EXECUTE/PERSONAS_MENTIONS), но .md-файлы в cwd проекта/Chats CLI видит
        // и без add-dir — если модель всё же позовёт Task(handle), память сабагента
        // должна быть достижима, иначе frontmatter (mcpServers: [pmem_…]) укажет в пустоту.
        // Ошибки провайдера — ход без консультантов.
        PersonaAgentsContext? personaAgents = null;
        if (_personaAgentsProvider is not null
            && !disallowed.Contains("Task", StringComparer.Ordinal))
        {
            try { personaAgents = _personaAgentsProvider(); }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"[ClaudeSession] План сабагентов-персон не собрался: {ex.Message}");
            }
            if (agentDepth >= 1 && personaAgents is not null)
                personaAgents = personaAgents with { AddDirs = [], AgentHandles = [] };
        }

        // MCP-конфиг: создаём каждый ход с актуальным dataset id (мог появиться после создания сессии)
        // Локальный проект: датасета по рабочей папке нет (ADR-016 §4) — совпавшая строка
        // серверной папки не должна подсунуть ходу чужую базу знаний
        var currentWk = _serverContent ? _wkStore?.ForRoot(_rootPath) : null;
        var currentDatasetId = currentWk?.DatasetId;
        var (turnMcpPath, mcpServerKeys, mcpServerNames) = BuildTurnMcpConfig(currentDatasetId, personaAgents, handsActive);
        // Число MCP-серверов в конфиге этого запуска: ключи собранного temp-конфига — ровно то,
        // что поехало в --mcp-config (тот же источник правды, что у deliveredMcp ниже). При откате
        // к базовому внешнему конфигу (вне trim-профиля) его состав неизвестен — замер
        // остаётся null. В пилоте strict без файла означает ровно ноль MCP-серверов.
        // Повторный спавн в ретрае берёт тот же конфиг — счётчик относится к ходу, не к попытке,
        // и в NoteSpawn не сбрасывается.
        if (turnMcpPath is not null || bareLight is { McpPilotActive: true })
            Volatile.Write(ref _turnMcpServerCount, mcpServerNames.Count);
        // Секции промпта про MCP-серверы вешаются на ФАКТ доставки сервера в конфиг ЭТОГО хода,
        // а не на «контекст сервера есть у сессии»: TrimMcpServers/KeepMcpServers гасят сервер
        // (у локального провайдера из всего набора остаются tasks/codegraph/memory), а руководство к нему
        // оставалось в промпте — 2 580 токенов замера 2026-09-07, 15% промпта, и это не только
        // трата окна, но и дезинформация: секция звала search_unified/notes_create, которых
        // в наборе модели нет («No such tool available»).
        //
        // Источник правды — mcpServerNames (ключи собранного temp-конфига), а не пересчёт
        // флагов Keep(...) рядом: имена переживают ВСЕ ранние возвраты BuildTurnMcpConfig
        // (пустой набор, servers.Count == 0, сбой записи файла) — там продуктовые серверы
        // не доставлены, и секции обязаны пропасть вместе с ними.
        // Флаг, посчитанный до этих возвратов, разошёлся бы с фактом.
        var deliveredMcp = new HashSet<string>(mcpServerNames, StringComparer.OrdinalIgnoreCase);
        bool McpDelivered(string key) => deliveredMcp.Contains(key);
        // Инструмент выдан модели: сервер доехал и белый список профиля (KeepMcpTools, тот же
        // резолв, что у фильтра McpToolWhitelist) его не снял. Секция, назвавшая снятый
        // инструмент, учит вызову, которого нет: Strata отдаёт такой вызов текстом, и ход
        // обрывается молча (117 случаев за 17–20.11.2026).
        var keepTools = LightProfile?.KeepMcpTools;
        bool ToolOffered(string server, string tool)
        {
            if (!McpDelivered(server)) return false;
            if (keepTools is null) return true;
            foreach (var (key, value) in keepTools)
                if (string.Equals(key, server, StringComparison.OrdinalIgnoreCase))
                    return value is not { Length: > 0 } || value.Contains(tool, StringComparer.OrdinalIgnoreCase);
            return true;
        }
        string OfferedList(string server, params string[] tools) =>
            string.Join(", ", tools.Where(t => ToolOffered(server, t)));
        // Встроенный Task (сабагенты): под --bare CLI отдаёт только Bash/Edit/PowerShell/Read
        // (замер 2026-09-05, см. LlmProviderConfig.BareTools) — подсказки про
        // Task(subagent_type=…) учат инструменту, которого у хода нет. _lastBareModeApplied
        // выставлен блоком BareMode выше по методу, до сборки секций.
        var taskToolAvailable = !_lastBareModeApplied
            && !disallowed.Contains("Task", StringComparer.Ordinal);
        // Пустой результат фильтрации и сбой сборки не разрешают сырой базовый файл.
        var effectiveMcpConfig = turnMcpPath ?? (bareLight is { TrimMcpServers: true } ? null : _mcpConfigPath);
        if (!string.IsNullOrWhiteSpace(effectiveMcpConfig) && File.Exists(effectiveMcpConfig))
        {
            // Аргумент — путь В СРЕДЕ исполнения (temp хода лежит на bind-mount песочницы);
            // файл базового конфига может оказаться вне неё — тогда ход идёт без MCP
            try { args.AddRange(["--mcp-config", _launcher.Paths.ToRuntime(effectiveMcpConfig)]); }
            catch (InvalidOperationException ex)
            {
                Console.Error.WriteLine($"[ClaudeSession] MCP-конфиг недоступен в песочнице, ход без него: {ex.Message}");
            }
        }

        // Каталоги плагинов владельца (ADR-031 §2.4/§2.5): --plugin-dir на каждый включённый
        // пакет. Набор считается ТОЛЬКО от свойств сессии (владелец, персона, проект), не от
        // хода — installed.json перечитывается на каждый ход, и установка/удаление/смена версии
        // вступают в силу со следующего хода (инвариант 4): аргумент стабилен, пока набор не
        // изменился, и не мерцает в сигнатуре запуска. Путь — в среде исполнения: в песочнице
        // data/plugins смонтирована в /plugins (ro), ToRuntime переводит; локально — identity.
        // Локальный проект (ProjectCapabilities.Plugins = false, MVP) — GetPluginDirs отдаёт [],
        // аргументов нет. _pluginDirSource null — подсистема Plugins выключена.
        // Ход ребёнка (И1, п.13): плагинов нет вовсе — пустой набор, а не набор владельца.
        if (!childTurn && _pluginDirSource is not null && _turnOwnerId is { } pluginOwnerId)
        {
            var pluginDirs = _pluginDirSource.GetPluginDirs(pluginOwnerId, Info.PersonaId, _pluginProject);
            foreach (var dir in pluginDirs)
            {
                try { args.AddRange(["--plugin-dir", _launcher.Paths.ToRuntime(dir)]); }
                catch (InvalidOperationException ex)
                {
                    Console.Error.WriteLine($"[ClaudeSession] Каталог плагина недоступен в песочнице, ход без него: {ex.Message}");
                }
            }
        }

        // Папки файловых сабагентов: CLI сканирует {dir}/.claude/agents при старте процесса —
        // правки персон применяются со следующего хода
        if (personaAgents is not null)
            foreach (var dir in personaAgents.AddDirs)
            {
                // Резервные папки агентов не смонтированы в песочницу — пропускаем:
                // агенты чата и так лежат в {chatRoot}/.claude/agents, консультанты доступны через persona_ask
                try { args.AddRange(["--add-dir", _launcher.Paths.ToRuntime(dir)]); }
                catch (InvalidOperationException) { }
            }

        // Per-run файл --agents (CLI ≥ 2.1.281 принимает путь к JSON при -p): определения
        // сабагентов-персон. Путь, args и вклад в сигнатуру собирает PrepareTurnAgents (там же
        // разбор гонки ed581448). omitClaudeMd — по факту BareMode ЭТОГО прогона (блок выше):
        // сессия, где CLAUDE.md проекта не грузится целиком, не должна тянуть его и в сабагента.
        // Локальный проект (ADR-016): файл доезжает на устройство в составе spawn
        // (RemoteProcessRunner.FileArgFlags), как --mcp-config.
        string? turnAgentsPath = null;
        string turnAgentsFingerprint = "";
        if (personaAgents is { Agents.Count: > 0 })
        {
            var defs = _lastBareModeApplied
                ? personaAgents.Agents.Select(a => a with { OmitClaudeMd = true }).ToList()
                : personaAgents.Agents.ToList();
            // Усилие сабагента подгоняется по модели ЭТОГО чата: EffortFor — единственная точка
            // подмены (фича tier-effort), в контекст сабагента приходит сырое значение ячейки/персоны.
            // Без подмены сабагент на стороннем провайдере получил бы неподдерживаемый уровень
            // (напр. «high» у провайдера с SupportedEfforts=["low"] — тот вернул бы 400).
            // Пустое усилие не трогаем: дефолт провайдера/модели применит сам CLI сабагента.
            if (_providers is not null)
                defs = defs
                    .Select(a => a.Effort is null ? a : a with { Effort = _providers.EffortFor(EffectiveModel, a.Effort) })
                    .ToList();
            try
            {
                var json = ClaudeAgentsJson.Serialize(defs);
                (turnAgentsPath, turnAgentsFingerprint) =
                    PrepareTurnAgents(json, _launcher.HostTempDir, _launcher.Paths.ToRuntime, args);
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"[ClaudeSession] Файл --agents не собрался, ход без файловых консультантов: {ex.Message}");
            }
        }

        // pmem-серверы консультантов: сессионный allow, БЕЗ него вызов из фонового сабагента
        // упирается в permission-запрос, на который некому ответить (проверено вживую).
        // Закрыть их от ГЛАВНОЙ сессии технически нельзя — permission-правила общие на процесс,
        // а disallow имени сервера проникает и в сабагента, глуша его allow-list (проверено
        // вживую: сабагент получил только Read/Grep). Осознанный компромисс: главную сессию
        // ограничиваем инструкцией в hint (BuildMentionsHint) — «не трогай mcp__pmem_*».
        if (personaAgents is { MemoryServers.Count: > 0 })
            args.AddRange(["--allowedTools",
                string.Join(",", personaAgents.MemoryServers.Select(s => "mcp__" + s.ServerKey))]);

        // Блокируем коннекторы аккаунта claude.ai — они вливаются помимо --mcp-config.
        // Запреты уходят как есть, и у хода ребёнка тоже: снять их whole списком (прежний
        // Except(ChildBuiltinTools)) значило потерять запрет персоны или этапа на встроенных
        // ребёнка — репетитор с Access = ReadOnly мог писать в папку предмета (И10: поля персоны
        // только вычитают). Противоречия с --tools больше нет: детский слой (ChildDisallowedBuiltins)
        // называет только то, что ребёнку и так не дано; ChildBuiltinTools в запретах бывает
        // только по явному решению персоны/этапа — и оно сильнее разрешения списка.
        if (disallowed.Length > 0)
            args.AddRange(["--disallowedTools", string.Join(",", disallowed)]);

        // Слой персоны из системного промпта — жёсткая часть сигнатуры прогона
        // (смена собеседника посреди доживания = несовместимый ход → новый процесс)
        string? personaLayerPrompt = null;

        // Секции промпта хода — нужны ниже, при записи снимка «что ушло модели»
        // (снимок пишется уже после развилки same-process, когда известно, применён ли он)
        List<PromptSectionDto> sections = [];

        // Рамка хода (S2a-4, разрез И.3 в ревизии 29.10): вердикт ITurnFrameSource (S2a-1) —
        // Narrow в общем проекте при любом акторе, включая владельца, Wide в личном.
        // Вердикт — свойство проекта, а не хода; рамка ВХОДИТ в сигнатуру запуска
        // (BuildLaunchSignature, доработка по ревью R-S2a-4 Major 2): пока рамка не
        // менялась, живой процесс постоялен; сменилась (участника добавили/сняли) —
        // следующий ход стартует НОВЫМ процессом с подборкой новой рамки. Нет вердикта
        // (нет источника — тестовые пути без SessionManager, или нет арендатора — чей
        // приватный горизонт закрывать не определено) — Wide: существующие пути без
        // владельца остаются как были.
        var turnFrame = _frameSource is { } frameSource && _turnOwnerId is { } frameOwnerId
            ? frameSource.Frame(Info.Id, frameOwnerId)
            : ClaudeHomeServer.Services.Access.TurnFrameKind.Wide;

        // RecallInTurnText: нестабильные секции не идут в системный блок (он обязан быть
        // побайтово неизменным, иначе prefix cache движка рвёт кэш всей истории), а
        // копятся здесь и уезжают хвостом — вклейкой в текст хода. Признак берём от
        // провайдера СЕССИИ, как BareMode: сигнатура запуска остаётся стабильной.
        // Ручка провайдера действует и БЕЗ облегчённого контекста (модель без профиля:
        // LightProfile null, а кэш движка рвётся так же — LlmProviderRegistry.RecallInTurnTextFor).
        // Общий проект — то же при любой ручке провайдера (S2a-4): подборка собирается на ход
        // и на участника, а same-process ход системный промпт живого процесса НЕ обновляет
        // (ниже по файлу) — в системном блоке замерла бы подборка того хода, что поднял
        // процесс. Стал бы проект общим посреди прогона — рамка меняется и вместе с ней
        // сигнатура (доработка по ревью R-S2a-4 Major 2): ход участника стартует НОВЫМ
        // процессом с узкой подборкой, личная подборка владельца к участнику не едет.
        var recallInTurnText = LightProfile is { RecallInTurnText: true }
            || _providers?.RecallInTurnTextFor(EffectiveModel) == true
            || turnFrame == ClaudeHomeServer.Services.Access.TurnFrameKind.Narrow;
        List<PromptSectionDto> turnRecallSections = [];
        // Секции PromptSection.InTurnTail: хвостом при любом провайдере, ближе всего к тексту хода
        List<PromptSectionDto> alwaysTailSections = [];

        // Секции, удалённые TurnPromptAssembler.ApplyBudget из-за лимита командной строки
        // (32 767 символов Windows). По умолчанию пусто — обычный ход, срезки нет. Заполняется
        // в момент склейки, едет в PromptSnapshotDraft.TruncatedSections через PublishPromptSnapshot.
        // Рендерится блоком «Промпт не влез…» в PromptSnapshotDialog.tsx (задача dc641949).
        IReadOnlyList<PromptSectionDto> truncatedSections = [];

        // Персональный слой хода (PersonaLayerContributor) — выносим за блок секций: ApplyBudget
        // теперь живёт ПОСЛЕ сборки env и ДО добавления persona-layer/turn-text, а значит должен
        // видеть и agentPrompt (его текст), и переменные того же блока. Сам по себе agentPrompt —
        // просто строка, и читается снаружи без потери смысла.
        string? agentPrompt = null;

        // Системный промпт: пересчитываем и передаём КАЖДЫЙ ход. Ход в новом процессе
        // (claude --print --resume) получает его через --append-system-prompt — тот не
        // сохраняется в транскрипте сессии: не передать → инструкции (fal-ai/правило
        // Mermaid-схем, Dify, теги) пропадут. Same-process ход промпт живого процесса НЕ обновляет —
        // recall/подсказки на нём остаются со старта прогона (мягкая деградация).
        // Для общего проекта эта деградация закрыта рамкой (S2a-4 + доработка по ревью
        // R-S2a-4 Major 2): личных секций при Narrow нет вовсе, нестабильные всегда
        // уезжают хвостом (выше по файлу), а рамка входит в сигнатуру запуска — живой
        // процесс, поднятый Wide, хода Narrow не принимает. Системный блок процесса,
        // поднятого в общем проекте, личной подборки владельца не содержит: он собран
        // по рамке Narrow с первого своего хода.
        {
            // Секции — единственный источник правды: из этого списка собирается и текст для
            // --append-system-prompt (TurnPromptAssembler.Combine), и снимок «что ушло модели»
            // (кнопка под постом). Пустые куски список игнорирует — как игнорировала их
            // прежняя склейка «пусто ? кусок : накопленное + \n\n + кусок».
            // stable=false — кусок пересчитывается под текст хода (recall, привязки, граф):
            // такие ломают переиспользование кэша префикса, и в UI это видно.
            // group — чья это часть: по ней UI считает, во сколько обходится персона.
            void Add(string key, string title, string? text, bool stable = true, string group = "misc")
            {
                if (string.IsNullOrWhiteSpace(text)) return;
                // При RecallInTurnText нестабильные секции придерживаем: ниже они либо
                // уедут хвостом (Kind="turn" — Combine берёт только "system"), либо будут
                // опущены как неизменившиеся. В системный блок они не попадают никогда.
                if (recallInTurnText && !stable)
                {
                    turnRecallSections.Add(new PromptSectionDto(key, title, text, "turn", Stable: false, Group: group));
                    return;
                }
                sections.Add(new PromptSectionDto(key, title, text, Stable: stable, Group: group));
            }

            // Шина событий хода: реестр IPromptSectionContributor собирает свои секции
            // (dossier-trailer / recall-notes / recall-memory + dossier-recall /
            // prompt-sections / persona-bindings / code-graph + code-navigation /
            // persona-layer) — Filter-событием prompt/assembling. Контракт ADR-013,
            // этап 2 плана «Шина событий хода»: 6 провайдеров LlmSessionContext и
            // DossierTrailerHint перенесены в контрибьюторы, гейты «контекст подключён»
            // живут в IsEnabled. Без шины (тесты без DI) контрибьюторы не дёргаются —
            // golden-тесты клёпают свою шину через Events.
            //
            // Манифест F3 (что персона подтянула в этот ход — заметки/память/досье/команда)
            // собираем параллельно из вкладов контрибьюторов; отдельно от Sections, потому
            // что RecallManifestMessage уходит клиенту, а не в промпт.
            Dictionary<string, PromptSection> contributorSections = new(StringComparer.Ordinal);
            List<RecallItem> manifestItems = new();
            if (_events is not null)
            {
                var promptContext = new Turn.PromptSessionContext(
                    Session: Info,
                    OwnerId: _turnOwnerId,
                    Persona: _personaProvider?.Invoke(),
                    RootPath: _rootPath,
                    MainRootPath: _mainRootPath,
                    HasNotesMcp: _notesMcp is not null,
                    HasMemoryMcp: _memoryMcp is not null,
                    HasWorkspaceMcp: _workspaceMcp is not null,
                    WorkspaceSections: _workspaceMcp?.Sections ?? Array.Empty<string>(),
                    ServerContent: _serverContent,
                    HasLocalMediaMcp: _localMediaMcp is not null && McpDelivered("local-media"),
                    HasImageEditorMcp: _imageEditorMcp is not null && McpDelivered(McpEndpoints.ImageEditorName),
                    HasTestsMcp: _testsMcp is not null && McpDelivered(McpEndpoints.TestsName),
                    HasDevMcp: _testsMcp is not null && McpDelivered(McpEndpoints.DevName),
                    HasDevStandTools: ToolOffered(McpEndpoints.DevName, "start_stand"),
                    HasAudioEditorMcp: _audioEditorMcp is not null && McpDelivered(McpEndpoints.AudioEditorName),
                    HasVideoEditorMcp: _videoEditorMcp is not null && McpDelivered(McpEndpoints.VideoEditorName),
                    Unattended: Turn.TurnAudience.IsUnattended(Info, _currentTurnAgentDepth),
                    ConsumersHookActive: ConsumersHookDelivered,
                    Frame: turnFrame,
                    // Детский ход для сборки промпта — отдельное живое чтение провайдера
                    // политики (тот же источник, что у всего детского слоя, ChildPolicyProvider,
                    // KM-B3b), а не снимок идущего хода _turnChildSnapshot: провайдер сам не
                    // кэширует (LlmSessionContext.ChildPolicyProvider). Контрибьюторы
                    // recall-секций проверяют признак в IsEnabled (KM-B6c).
                    IsChild: _childPolicy?.Invoke() is not null,
                    // ADR-043 §3: роль оркестратора — перенос признака запуска (единственный
                    // расчёт в TurnLaunchContextFactory); гейт директивы читает только его
                    OrchestratorRole: _orchestratorRole);
                var assembling = new Turn.PromptAssembling(
                    turn: CurrentTurnContext(), session: promptContext, turnText: text);
                try
                {
                    await _events.ApplyAsync(assembling);
                    _turnSlowSections = TurnStartTimings.SelectSlow(assembling.ContributorTimingsMs);
                    // CP-M1: замер подбора личной памяти — в снимок фаз отдельно от SlowSections:
                    // те держат только значения выше порога, распределение фазы по ним не собрать;
                    // медиана строится по этому замеру, при любом значении. -1 — вклада нет (null).
                    Volatile.Write(ref _turnRecallMemoryMs,
                        TurnStartTimings.SelectMemory(assembling.ContributorTimingsMs) ?? -1);
                }
                catch
                {
                    // Filter — в пути хода; провал контрибьютора должен прокидываться наверх,
                    // но если подписчик упал — секции контрибьюторов пусты, инлайн-сборка
                    // продолжится. ApplyAsync сам бросает внятную ошибку; на этом этапе
                    // шинный контракт уже зафиксирован, проглатывать нельзя.
                    throw;
                }
                foreach (var s in assembling.Sections)
                {
                    if (string.IsNullOrWhiteSpace(s.Text)) continue;
                    // Хвост хода всегда, мимо RecallInTurnText и мимо системного блока
                    // (ADR-018 §2, §10.4): такой секции в системном блоке не место ни у какого
                    // провайдера — она меняется от хода к ходу по природе
                    if (s.InTurnTail)
                        alwaysTailSections.Add(new PromptSectionDto(s.Key, s.Title ?? s.Key, s.Text, "turn",
                            Stable: false, Group: "misc"));
                    else
                        contributorSections[s.Key] = s;
                }
                // Манифест F3: айтемы recall-секций собираются параллельно Sections.
                manifestItems.AddRange(assembling.ManifestItems);
            }

            // Системный промпт проекта — теми же частями, что показывает карточка проекта
            // (/effective-prompt): встроенная константа, промпт проекта, автодополнения Dify.
            // Индекс в ключе разводит две auto-части (блок Dify и инструкция по тегам).
            var partIndex = 0;
            foreach (var part in SystemPromptComposer.GetSystemPromptParts(
                         _builtInSystemPrompt, _rawSystemPrompt, currentDatasetId != null,
                         currentWk?.DocumentTags))
            {
                var partTitle = part.Kind switch
                {
                    "builtin" => "Общие правила приложения",
                    "user" => "Что вы написали в карточке проекта",
                    _ => "Про базу знаний проекта",
                };
                Add($"project-{part.Kind}-{partIndex++}", partTitle, part.Content, group: "project");
            }

            // Подсказка про AskUserQuestion — только на интерактивном ходу, где на карточку
            // есть кому ответить: не исполнитель задачи, не ход правила автоматизации персоны
            // и не делегированный ход (вызван Task() из другого чата) — тот же признак «нет
            // живого пользователя», что и в гейте авто-allow permission (Info.TaskExecution/
            // AutomationRuleId) выше по файлу.
            if (!Turn.TurnAudience.IsUnattended(Info, _currentTurnAgentDepth))
            {
                var askHint =
                    "Если нужно уточнить что-то у пользователя и у вопроса есть 2–4 осмысленных варианта ответа — " +
                    "задай его инструментом AskUserQuestion (рекомендуемый вариант первым) вместо вопроса текстом: " +
                    "он покажет пользователю кнопки для выбора. Открытый вопрос без осмысленных вариантов — как обычно, текстом.";
                Add("ask-question", "Как задавать вопросы кнопками", askHint);
            }

            // Русская подпись к инструменту: description показывается в карточке и в индикаторе
            // ожидания. Без условий — подпись нужна и в чатах без живого зрителя (их открывают
            // потом), а стабильный текст не рвёт prefix cache.
            Add("tool-descriptions", "Как подписывать вызовы инструментов", Prompts.ToolDescriptionPrompts.SectionText);

            // Голосовой режим чата. talk — ответ слушают, а не читают: коротко и без
            // таблиц/кода/схем. digest — ответ читают с экрана и слушают выжимку: формат
            // обычный, а вслух идёт блок <voice> в конце.
            // Вторая половина правила — оговорка в конце слоя персоны (PersonaPromptBuilder):
            // слой персоны клеится ПОСЛЕ секций и без неё перебил бы этот формат своим.
            //
            // Ходу без живого слушателя digest-секция не нужна: озвучивать некому, а маркер
            // засорил бы транскрипт. Признаки те же, что у подсказки ask-question выше —
            // исполнитель задачи, ход правила автоматизации и делегированный ход из другого
            // чата. talk трогать не стали: там формат ответа устоялся, менять его задним
            // числом — отдельное решение.
            var heard = !Turn.TurnAudience.IsUnattended(Info, _currentTurnAgentDepth);
            if (Prompts.VoicePrompts.SectionFor(Info.VoiceMode, Info.IsVoiceDigest, heard) is { } voiceSection)
                Add("voice-mode", Info.VoiceMode
                        ? (Info.IsVoiceDigest ? "Формат для озвучки ответов" : "Формат для голосового режима")
                        : "Краткая выдержка у длинных ответов",
                    voiceSection);

            // Подсказка про систему задач — только когда tasks-server доехал до этого хода
            if (_tasksMcp is not null && McpDelivered("tasks"))
            {
                var scope = _tasksMcp.ProjectId is not null
                    ? "Текущий контекст — задачи этого проекта."
                    : "Текущий контекст — личные задачи пользователя (вне проектов).";
                var columnsHint = _tasksMcp.ProjectId is not null && ToolOffered("tasks", "tasks_board_columns")
                    ? " У проекта может быть Kanban-доска с кастомными колонками: получи их через tasks_board_columns и клади задачу в нужную колонку, передавая columnId в tasks_create/tasks_update (статус выставится по категории колонки)."
                    : "";
                // tasks_run_executor подключён ВСЕГДА (состав инструментов не зависит от хода);
                // на делегированном ходу бэкенд ответит отказом — предупреждаем заранее,
                // чтобы модель не тратила ход на заведомо запрещённый вызов. Глубина запуска
                // решается той же константой, что гейт (McpEndpoints.RunExecutorAllowedDepth):
                // на глубине 1 запуск разрешён, на 2+ — отказ. Снят белым списком профиля —
                // ни подсказки, ни призыва делегировать.
                var canRunExecutor = ToolOffered("tasks", "tasks_run_executor");
                var executeHint = !canRunExecutor ? ""
                    : _currentTurnAgentDepth <= McpEndpoints.RunExecutorAllowedDepth
                    ? " tasks_run_executor запускает Claude-исполнителя задачи (отдельная сессия, работает в фоне)."
                    : " tasks_run_executor на этом ходу вернёт отказ: ход инициирован другим чатом, "
                      + "и цепочка делегирования дальше не идёт — верни результат тому, кто тебя позвал.";
                // На неделегированном ходу делегирование — штатный инструмент, а не действие,
                // требующее отдельного согласия. На делегированном ходу разрешение противоречило
                // бы тексту executeHint про отказ — там цепочка намеренно обрывается
                var delegateHint = canRunExecutor && _currentTurnAgentDepth <= McpEndpoints.RunExecutorAllowedDepth
                    ? " Делегирование — штатный рабочий инструмент, а не действие, требующее отдельного согласия. " +
                      "Если работа уже обсуждена и понятно, кому её поручить, — создавай задачу и запускай исполнителя сам, " +
                      "не спрашивая разрешения. Вместо вопроса дай короткий доклад по факту: кому поручил, что именно, где смотреть ход. " +
                      "Спрашивай только тогда, когда неясен объём работы или выбор исполнителя меняет результат."
                    : "";
                // Поручение задачи персоне — только когда доехал и personas-server (есть personas_list)
                var personaExecHint = _personasMcp is not null && McpDelivered("personas")
                    ? " Чтобы поручить задачу персоне-исполнителю, передай её personaId в tasks_create/tasks_update — " +
                      "задачу выполнит Claude от её лица; список персон и их id — personas_list."
                    : "";
                // Прикрепление итога выполнения — задачи с проектом имеют файлы; результат полезен всегда
                var resultHint = _tasksMcp.ProjectId is not null
                    ? " Завершая задачу через tasks_complete, прикрепляй итог: resultMarkdown — короткое описание сделанного, linkedFiles — пути затронутых файлов проекта (от корня, через /)."
                    : " Завершая задачу через tasks_complete, прикрепляй итог: resultMarkdown — короткое описание сделанного.";
                // Кросс-проектные ProjectTasks-привязки: тебе доступны задачи ещё каких-то проектов
                var crossProjectHint = _tasksMcp.ExtraProjectIds is { Count: > 0 } && ToolOffered("tasks", "tasks_list_projects")
                    ? " Тебе также доступны задачи ДРУГИХ проектов владельца (кросс-проектная привязка) — " +
                      "список и доступность (полный/только чтение) — tasks_list_projects; в tasks_create/tasks_list " +
                      "передай их projectId явно, чтобы адресовать задачу туда."
                    : "";
                // Пояс пользователя для сроков задач (задача 30f6a219): CLI хода может идти по
                // другому поясу (CCS_CHAT_TZ), а срок сервер считает в User.TimeZone. Без этой
                // подсказки модель ставила «через 2 часа» по своему локальному часу — срок уезжал
                // на 8 часов. Способ узнать время — команда TZ=date; эхо dueLocal в ответе
                // tasks_create/tasks_update даёт самопроверку после постановки.
                var tzHint = _tasksMcp.UserTimeZone is { Length: > 0 } userTz
                    ? $" Сроки (dueDate/dueTime) — в поясе пользователя {userTz}, не по твоему локальному часу: " +
                      $"CLI хода может идти по другому поясу (CCS_CHAT_TZ). Текущее время пользователя: TZ={userTz} date. " +
                      "Фактический момент покажет dueLocal в ответе tasks_create/tasks_update."
                    : "";
                var tasksHint =
                    "У пользователя есть встроенная система задач (вкладка «Задачи» в проекте и раздел «Календарь»). " +
                    "Управляй ею через MCP-инструменты mcp__tasks__* (" +
                    OfferedList("tasks", "tasks_list", "tasks_search", "tasks_get", "tasks_create", "tasks_update",
                        "tasks_complete", "tasks_delete", "tasks_add_subtask", "tasks_toggle_subtask", "tasks_board_columns") +
                    "). " + scope + " " +
                    "Когда пользователь просит создать/найти/изменить задачу, напоминание или список дел — используй эти инструменты, " +
                    "а не файлы или собственный список. Даты — в формате YYYY-MM-DD, время HH:MM. " +
                    "Не жди явной просьбы: если в разговоре появился срок, дата или обязательство („завтра“, „в пятницу“, „не забыть“, „надо будет“) — " +
                    "предложи поставить задачу-напоминание в один-два клика (dueDate/dueTime + reminderMinutes); напоминание пользователю — " +
                    "assignee „me“, поручение себе — assignee „claude“. " +
                    (ToolOffered("tasks", "tasks_list") ? "Часто мелькнул вопрос про планы — загляни в tasks_list, прежде чем отвечать «ничего не запланировано». " : "") +
                    "Не путай их со встроенными TaskCreate/TaskUpdate: те ведут план ТЕКУЩЕГО хода " +
                    "(шаги работы, видны пользователю чек-листом в ленте) и в систему задач не попадают. " +
                    "Задача пользователя — только mcp__tasks__*." + columnsHint + executeHint + delegateHint + personaExecHint + resultHint + crossProjectHint + tzHint;
                Add("mcp-tasks", "Как работать с задачами", tasksHint, group: "mcp");
            }

            // Серверные сторожа чатов: «долгое ожидание → watch_start». Гейт — факт доставки
            // узла servers["watch"] в конфиг хода: stdio-ветки нет, и при негодном адресе,
            // выключенном рубильнике ИЛИ урезании набора (KeepMcpServers без "watch") секция
            // обучала бы тула, которого в ходу нет — «No such tool available»
            if (McpDelivered("watch"))
                Add("mcp-watch", "Как ждать долгие события", Prompts.WatchPrompts.SectionText, group: "mcp");

            // Трейлер истории решений (ADR-004) — рядом с конвенцией Co-Authored-By: одной
            // строкой, только для проектных чатов владельца. Текст даёт DossierTrailerContributor
            // через Filter-событие prompt/assembling.
            if (contributorSections.TryGetValue("dossier-trailer", out var dossierTrailer))
                Add("dossier-trailer", "Трейлер истории решений", dossierTrailer.Text, group: "project");

            // Устав сферы проекта: стабильная секция системного блока (меняется только правкой
            // сферы), при RecallInTurnText хвостом не уезжает. Текст даёт SphereCharterContributor.
            if (contributorSections.TryGetValue("sphere-charter", out var sphereCharter))
                Add("sphere-charter", "Устав сферы", sphereCharter.Text, group: "project");

            // Подсказка про базу заметок — только когда notes-server доехал до этого хода
            if (_notesMcp is not null && McpDelivered("notes"))
            {
                var scope = _notesMcp.ProjectId is not null
                    ? "По умолчанию создавай заметки в notes/ текущего проекта; source=\"personal\" — в личный vault."
                    : "По умолчанию создавай заметки в личный vault пользователя; source=<projectId> — в notes/ проекта.";
                // Модуль комментариев и редких операций — только когда он смонтирован этой
                // сессии: подсказывать инструменты, которых нет в tools/list, значит гнать
                // модель на «No such tool available»
                var annotationsHint = _notesMcp.AnnotationsEnabled
                    ? " Плюс редкие операции: notes_backlinks, notes_graph, notes_delete, notes_daily (дневник), " +
                      "notes_promote_task (чекбокс → задача), notes_resolve ([[ссылка]] → заметка). " +
                      "Комментарии к markdown-документам: notes_annotate (оставить комментарий к дословному фрагменту " +
                      "документа — anchorText копируй точно из файла), notes_annotations (комментарии документа с их " +
                      "статусами), notes_reply/notes_thread (ответы в треде комментария), " +
                      "notes_set_status (resolved = обработан), notes_search со status:open — найти необработанные."
                    : "";
                // Подсказка вики — только если вики владельца заведена (признак сессии, см.
                // поле _wikiExistsForOwner): звать модель к инструментам, которые при
                // незаведённой вики дают только отказ, — значит гнать её в пустой вызов.
                var wikiHint = _wikiExistsForOwner
                    ? " Вики этого владельца заведена: в вики не пиши сама (её пишет только Хранитель); " +
                      "вопрос по базе — сначала wiki_query; «запиши это» — wiki_add_fact (факт с дословной " +
                      "цитатой из этого чата); разобрать источник — wiki_ingest (только ссылкой на него)."
                    : "";
                var notesHint =
                    "У пользователя есть база знаний «Заметки» (Obsidian-совместимая: markdown-файлы со связями [[Заголовок]], " +
                    "обратными ссылками и графом). Веди её через MCP-инструменты mcp__notes__* (notes_list, notes_search, " +
                    "notes_semantic_search, notes_read, notes_create, notes_update, notes_move). " + scope + " " +
                    "Связывай заметки друг с другом через [[Заголовок другой заметки]] — по этим ссылкам строится граф знаний. " +
                    "Когда пользователь просит записать/законспектировать/связать мысль или найти по заметкам — используй эти инструменты." +
                    annotationsHint + wikiHint;
                Add("mcp-notes", "Как работать с заметками", notesHint, group: "mcp");
            }

            // Подсказка про виджеты — только когда сервер виджетов доехал до этого хода
            if (_widgetsMcp is not null && McpDelivered("widgets"))
            {
                var widgetsHint =
                    "Тебе доступен инструмент mcp__widgets__widget_show — интерактивный HTML-виджет прямо в ленте чата. " +
                    "Используй его, когда наглядность лучше текста: дашборды и сводки с метриками, графики и диаграммы " +
                    "(рисуй сам через inline SVG/canvas), таблицы с сортировкой, калькуляторы, мини-игры, интерактивные " +
                    "демонстрации. Требования к html: self-contained фрагмент БЕЗ <html>/<head>/<body>, все стили и " +
                    "скрипты — inline; внешние ресурсы (CDN-скрипты, картинки по URL, шрифты, fetch) заблокированы " +
                    "песочницей — не используй их вовсе. Лимит 64 КБ. Для попадания в тему приложения используй " +
                    "CSS-переменные var(--cc-bg), var(--cc-text), var(--cc-accent), var(--cc-border), var(--cc-muted). " +
                    "Верстай адаптивно: лента бывает узкой (320px). Виджет уже показан пользователю — не пересказывай " +
                    "его содержимое текстом, достаточно короткого комментария.";
                Add("mcp-widgets", "Как показывать виджеты в чате", widgetsHint, group: "mcp");
            }

            // Подсказка «тесты — через run_tests»: контрибьютор вертикали TestRuns, гейт
            // HasTestsMcp (сервер tests доехал до хода) — в его IsEnabled. Текст постоянный,
            // поэтому секция стабильная и едет системным блоком, а не хвостом хода
            if (contributorSections.TryGetValue("mcp-tests", out var testsHint))
                Add("mcp-tests", testsHint.Title ?? "Как запускать тесты", testsHint.Text, group: "mcp");
            // Подсказка «сборка — через build»: та же форма, гейт HasDevMcp, системный блок
            if (contributorSections.TryGetValue("mcp-dev", out var devHint))
                Add("mcp-dev", devHint.Title ?? "Как собирать проект", devHint.Text, group: "mcp");

            // Подсказка про показ картинок — только у чата с проектом: локальный путь фронт
            // резолвит относительно RootPath проекта (ChatImage), вне проекта показать нечем.
            // Без этой подсказки модель знает единственный способ «показать» — виджет, и уходит
            // в тупик: в песочнице виджета внешние ресурсы запрещены, остаётся только base64.
            if (Info.ProjectId is not null)
            {
                var imagesHint =
                    "Чтобы ПОКАЗАТЬ пользователю картинку в ленте чата (скриншот, сгенерированное или скачанное " +
                    "изображение, готовый график-файл), виджет не нужен: сохрани файл внутри рабочей папки проекта " +
                    "и вставь в ответ markdown-картинку ![подпись](относительный/путь.png) — приложение подгрузит " +
                    "её из проекта и покажет прямо в сообщении. Путь пиши от корня проекта через /, абсолютный путь " +
                    "внутри проекта тоже понимается. Файл ВНЕ папки проекта (например во временной папке системы) " +
                    "показать нельзя — сначала перенеси его в проект. Служебные картинки, которым не место в " +
                    "репозитории (скриншоты, промежуточные кадры), клади в подпапку " + TreeExcludes.AttachmentsDir +
                    "/ — она скрыта из дерева файлов, из синка базы знаний и исключена из git. Не встраивай картинку " +
                    "в виджет и не печатай её base64 в чат: в песочнице виджета внешние ресурсы заблокированы, " +
                    "а base64 в ленте бесполезен и съедает контекст. Учти: прочитать картинку инструментом (Read) — " +
                    "это показать её СЕБЕ, в ленте пользователя она так не появится; единственный способ показать " +
                    "ему — markdown-картинка на файл внутри проекта. Читай изображение в свой контекст, только если " +
                    "тебе самому нужно его рассмотреть: крупный файл дорого стоит и раздувает контекст.";
                Add("images", "Как показывать картинки", imagesHint, group: "project");
            }

            // Манифест recall (F3): что персона подтянула в этот ход — заметки + память.
// Список уже собран выше (Filter prompt/assembling), здесь только засекаем пустой
// случай для отправки RecallManifestMessage (раньше manifestItems заводился
// ленивым new List<…>() прямо здесь).

            // Auto-recall заметок (этап 2): контрибьютор NotesRecallContributor. Гейт
            // NotesMcp != null живёт в IsEnabled — golden-фикстура 5 ловит потерю.
            if (contributorSections.TryGetValue("recall-notes", out var recallNotes))
                Add("recall-notes", "Заметки, подходящие к вопросу", recallNotes.Text, stable: false, group: "recall");

            // Подсказка про раздел «Персоны» — только когда personas-server доехал до этого хода
            if (_personasMcp is not null && McpDelivered("personas"))
            {
                var scope = _personasMcp.ProjectId is not null
                    ? "Текущий контекст — проект: создавая проектную персону (scope \"project\"), projectId можно не указывать."
                    : "Текущий чат вне проекта: по умолчанию создаются глобальные персоны, для проектной укажи projectId.";
                // Write-инструменты персон подключены ВСЕГДА: гейт по глубине делегирования снят
                // (давал самый частый «No such tool available» прода, а ограничения не нёс —
                // права режут Persona.Tools/ExtraDisallowedTools и allow-list файловых агентов)
                var personasHint =
                    "У пользователя есть раздел «Персоны» — AI-собеседники с именем, ролью, характером и аватаром, " +
                    "глобальные или привязанные к проекту. Смотри их через mcp__personas__* (personas_list, personas_get). " +
                    scope +
                    " Управляй ими: personas_create, personas_update, personas_delete, personas_generate_avatar — " +
                    "когда пользователь просит создать/изменить/удалить персону или сгенерировать ей аватар. " +
                    "Создавая персону, заполняй ВСЕ слоты характера: character (на «ты», «Ты — …»), tone, mustDo, " +
                    "mustNot, outputFormat, speechExamples; приветствие — в greeting от её лица.";
                // Привязки персон (флаг persona-bindings) — кратко про инструменты работы с ними
                if (_personasMcp.BindingsEnabled)
                {
                    personasHint +=
                        " У персон есть «привязки» — источники знаний и правила с условиями применения: " +
                        "personas_bindings_list — посмотреть, personas_suggest_bindings — предложить (не сохраняет)";
                    personasHint +=
                        ", personas_bindings_set — заменить набор; в personas_create — параметры bindings/autoBindings. " +
                        "Свои собственные привязки персона менять не может.";
                }
                Add("mcp-personas", "Как работать с персонами", personasHint, group: "persona");
            }

            // Подсказка про рабочее пространство — только когда workspace-server доехал до хода
            if (_workspaceMcp is not null && McpDelivered("wsp"))
            {
                var wsScope = _workspaceMcp.ProjectId is not null
                    ? "Текущая сессия идёт в проекте — его файлы правь встроенными Read/Edit/Write, а не через mcp__wsp__files_*."
                    : "Текущая сессия — чат вне проекта.";
                // WORKSPACE_WRITE теперь всегда "1" (стабильный набор инструментов, без гейта по тексту хода)
                // Подсказка про чаты — только когда секция chats реально подключена этим ходом.
                // chats-инструменты вне write-гейта (детерминированный состав с 920defd1)
                // На делегированном ходу chats_send и удаление отклонит бэкенд — предупреждаем,
                // чтобы модель не тратила ход на заведомо запрещённый вызов (сами инструменты
                // на месте: состав от хода не зависит)
                var delegatedTurn = _currentTurnAgentDepth >= 1;
                var chatsHint = !_workspaceMcp.Sections.Contains("chats") ? ""
                    : delegatedTurn
                        ? " chats_send на этом ходу вернёт отказ: ход инициирован другим чатом, " +
                          "и цепочка делегирования дальше не идёт."
                        : " Плюс чаты пользователя: chats_list, chats_history, chats_create, " +
                          "chats_update (переименование) и chats_send — полноценный ход в другом чате " +
                          "от имени пользователя (результат виден ему в ленте).";
                // Предупреждение про разрушающие операции — только когда секция destructive смонтирована
                var destructiveHint = !_workspaceMcp.Sections.Contains("destructive") ? ""
                    : delegatedTurn
                        ? " Удаление (files_delete, chats_delete) на делегированном ходу запрещено."
                        : " Разрушающие операции files_delete и chats_delete НЕВОССТАНОВИМЫ: применяй их ТОЛЬКО " +
                          "по явной просьбе пользователя удалить конкретный файл или чат, никогда по своей инициативе.";
                // Git — только когда секция git смонтирована (идёт с files). Запись истории
                // (stage/commit) — отдельная секция git_write: её даёт лишь явно включённый
                // ключ git, пресет по роли оставляет чтение.
                var gitHint = !_workspaceMcp.Sections.Contains("git") ? ""
                    : _workspaceMcp.Sections.Contains("git_write")
                        ? " Git любого проекта: git_status, git_diff, git_log, а по явной просьбе — " +
                          "git_stage и git_commit."
                        : " Git любого проекта (только чтение): git_status, git_diff, git_log.";
                // Базы знаний Dify пользователя (личные и публичные, не проектные) — секция knowledge_bases.
                var kbHint = _workspaceMcp.Sections.Contains("knowledge_bases")
                    ? " Базы знаний пользователя: kb_list, kb_get, kb_search (семантика/полнотекст), kb_add_document."
                    : "";
                var workspaceHint =
                    "Тебе доступно всё рабочее пространство пользователя через MCP-инструменты mcp__wsp__*: " +
                    "список проектов и их карточки (projects_list → projects_get), файлы любого проекта " +
                    "(files_tree, files_read, files_search), базы знаний проектов (knowledge_search, knowledge_status) " +
                    "и единый поиск по заметкам и задачам (search_unified). " +
                    "Запись: projects_create/projects_update, files_write/files_mkdir/files_rename, " +
                    "knowledge_index (добавить файл в базу). files_write используй только для ДРУГИХ проектов." +
                    gitHint + kbHint + chatsHint + destructiveHint + " " + wsScope + " " +
                    "Когда пользователь спрашивает «где-то у меня было…» — начинай с search_unified." +
                    " Если вызов вернул «No such tool available» — сервер ещё подключается: " +
                    "подожди мгновение и повтори тот же вызов.";
                Add("mcp-workspace", "Как искать по проектам и файлам", workspaceHint, group: "mcp");

                // Материалы, закреплённые за чатом: инструмент context_list живёт в wsp-сервере,
                // состав контекста берётся ЖИВЫМ провайдером — материал, добавленный в идущем
                // разговоре, попадает в подсказку следующего хода. Пустой контекст секции не
                // даёт: звать инструмент незачем.
                if (Prompts.ChatContextPrompts.SectionFor(_chatContextProvider?.Invoke()) is { } chatContextHint)
                    Add("mcp-context", "Что приложено к этому чату", chatContextHint, group: "mcp");
            }

            // Подсказка про долгую память. Персонная сессия — личная (memory_*) + командная (team_*);
            // обычный проектный чат без персоны — только память КОМАНДЫ проекта (team_memory_*).
            if (_memoryMcp is not null && McpDelivered("memory"))
            {
                var hasPersonal = !string.IsNullOrEmpty(_memoryMcp.PersonaId);
                var hasTeam = !string.IsNullOrEmpty(_memoryMcp.ProjectId);
                // Названия инструментов — только выданных (ToolOffered): облегчённый профиль
                // оставляет запись и поиск, но снимает правку и удаление
                string? memoryHint = hasPersonal
                    ? "У тебя есть долгая память между разговорами — управляй ей через MCP-инструменты mcp__memory__* " +
                      "(" + OfferedList("memory", "memory_remember", "memory_search", "memory_list", "memory_rethink", "memory_forget") +
                      "). Типы: semantic — устойчивые факты и " +
                      "предпочтения пользователя; episodic — что было/обсуждалось в прошлых разговорах; procedural — выученные " +
                      "приёмы и правила. Когда узнаёшь что-то важное о пользователе или договариваешься о чём-то на будущее — " +
                      "запоминай это (memory_remember). Когда нужно вспомнить контекст — ищи в памяти (memory_search)." +
                      (ToolOffered("memory", "memory_rethink")
                          ? " Записи можно " +
                            "не только добавлять и забывать: если факт изменился — не плоди дубль, а УТОЧНИ существующую запись по id " +
                            "через memory_rethink (перезапись текста)."
                          : "")
                    : null;
                // Запись в память команды снята (облегчённый профиль оставляет только поиск) —
                // секция говорит лишь о чтении: призыв «пиши туда» учил бы вызову, которого нет
                if (hasTeam && !ToolOffered("memory", "team_memory_remember") && ToolOffered("memory", "team_memory_search"))
                {
                    var readHint = (hasPersonal ? " " : "") +
                        "Общую память КОМАНДЫ проекта (факты и решения, которые видят все персоны) читай через " +
                        "mcp__memory__team_memory_search; писать в неё в этом режиме нельзя — общий вывод оставь в своём итоге.";
                    memoryHint = memoryHint is null ? readHint.TrimStart() : memoryHint + readHint;
                }
                else if (hasTeam && ToolOffered("memory", "team_memory_remember"))
                {
                    var teamHint = hasPersonal
                        ? " Кроме личной памяти у тебя есть память КОМАНДЫ проекта — общие факты и договорённости, " +
                          "которые видят и могут править ВСЕ персоны команды (не только ты): "
                        : "У тебя есть общая память КОМАНДЫ проекта — факты, решения и договорённости, которые видят и " +
                          "используют все, кто работает в этом проекте: ";
                    teamHint +=
                        "mcp__memory__team_memory_remember (добавить общий факт/решение проекта), team_memory_list " +
                        "(посмотреть, что уже знает команда), team_memory_update (уточнить/переписать запись по id, " +
                        "когда общий факт изменился — вместо дубля), team_memory_forget (удалить устаревшее). Пиши туда то, что " +
                        "относится к проекту в целом" +
                        (hasPersonal
                            ? " и полезно другим персонам команды — а не то, что касается лично тебя (это остаётся в memory_remember)."
                            : " и полезно в дальнейшей работе над ним. Если пользователь просит «запомнить для команды/проекта» — используй team_memory_remember.");
                    memoryHint = memoryHint is null ? teamHint : memoryHint + teamHint;
                }
                Add("mcp-memory", "Как пользоваться долгой памятью", memoryHint, group: "persona");
            }

            // Подсказка про @упоминания (список «@handle — Роль (Имя)» + persona_ask) —
            // только при включённом флаге persona-mentions и наличии других персон.
            // Плюс гейт доставки: единственный инструмент, к которому ведёт этот блок, —
            // persona_ask сервера personas; при урезании набора (KeepMcpServers без
            // "personas") блок в 859 токенов учит несуществующему вызову. Второй его канал —
            // сабагенты через Task — под --bare тоже мёртв, но по нему секцию не рубим:
            // текст умеет быть чисто persona_ask'овым (SessionManager.BuildMentionsHint,
            // ветка viaAsk), и общий отказ увёл бы рабочий инструмент из виду.
            // Ход ребёнка (И11): @-упоминания выключены и на этой стороне — ни подсказки, ни
            // пути позвать кого-то (TurnLaunchContextFactory сервер personas ребёнку не даёт
            // вовсе; это второй замок, тот же снимок политики, что у остального детского слоя).
            if (!childTurn && _personasMcp?.MentionsHint is { } mentionsHint && McpDelivered("personas"))
                Add("persona-mentions", "Кого можно позвать через @", mentionsHint, group: "persona");

            // Подсказка про субагентов-персон в Workflow: перечисляем handle'ы доступных
            // .md-агентов (из --add-dir) — модель должна знать, что их можно вызывать
            // через agentType в Task(agentType="handle", "prompt": "...") внутри workflow-скрипта.
            // ВАЖНО: добавляем ВСЕГДА, пока встроенный Task жив. Под --bare его нет вовсе
            // (CLI отдаёт Bash/Edit/PowerShell/Read) — секция учила бы вызывать несуществующий
            // инструмент. persona_ask — это одноразовый вопрос в чат, НЕ для Workflow.
            if (personaAgents is { AgentHandles.Count: > 0 } && taskToolAvailable)
            {
                var workflowHint =
                    "## Персоны-субагенты в Workflow\n" +
                    "У пользователя есть персоны-субагенты (файловые .md-агенты). " +
                    "Их можно вызывать в Workflow через Task(agentType=\"<handle>\", prompt=\"...\"). " +
                    "НЕ используй persona_ask (MCP-инструмент) для вызова внутри Workflow — " +
                    "persona_ask задаёт одноразовый вопрос в отдельный чат, а не запускает субагента. " +
                    "Для Workflow всегда используй Task(agentType=\"handle\").\n" +
                    "Доступные agentType: " + string.Join(", ", personaAgents.AgentHandles) + ".";
                Add("workflow-subagents", "Кого можно подключить к работе", workflowHint, group: "persona");
            }

            // Auto-recall долгой памяти персоны (этап 2): контрибьютор PersonaRecallContributor.
            // Гейт MemoryMcp != null живёт в IsEnabled — golden-фикстура 6 ловит потерю.
            // Та же секция контрибьютора даёт dossier-recall (см. комментарий в PersonaRecallContributor).
            if (contributorSections.TryGetValue("recall-memory", out var memRecall))
                Add("recall-memory", "Что персона помнит по теме", memRecall.Text, stable: false, group: "persona");

            // Секции промпта специальности персоны (этап 2): контрибьютор PromptSectionsContributor.
            if (contributorSections.TryGetValue("prompt-sections", out var promptSections))
                Add("prompt-sections", "Инструкции по специальности", promptSections.Text, group: "persona");

            // Блок досье — едет ОТДЕЛЬНОЙ секцией рядом с recall-memory (контракт плана
            // «Секции промптов» этап 3). Контрибьютор PersonaRecallContributor добавляет
            // её, когда досье непустое.
            if (contributorSections.TryGetValue("dossier-recall", out var dossierRecall))
                Add("dossier-recall", "История решений по коду хода", dossierRecall.Text,
                    stable: false, group: "persona");

            // Привязанные знания и правила персоны (этап 2): контрибьютор PersonaBindingsContributor.
            // Гейт «персона есть» в IsEnabled; секция не появится у пустой персоны.
            if (contributorSections.TryGetValue("persona-bindings", out var personaBindings))
                Add("persona-bindings", "Знания и правила, привязанные к персоне",
                    personaBindings.Text, stable: false, group: "persona");

            // Slice top-10 god-nodes Code Graph (этап 2): контрибьютор CodeGraphContributor.
            // Граф меняется при пересборке, не под текст хода, но и стабильным не назовёшь:
            // правки кода прилетают в промпт следующего же хода.
            if (contributorSections.TryGetValue("code-graph", out var codeGraph))
                Add("code-graph", "Главные узлы кода проекта", codeGraph.Text, stable: false, group: "project");

            // Сценарное правило выбора codegraph / Grep (ADR-011 шаг 3): slice выше —
            // данные и могут отсутствовать (граф не построен), правило же статично и доезжает
            // до каждого хода проектного чата. Тот же гейт, что у slice: провайдер не null
            // (проектный чат с включённым codegraph) — правило не советует инструменты,
            // которых в этом ходе нет.
            if (contributorSections.ContainsKey("code-navigation"))
                Add("code-navigation", "Какой инструмент навигации по коду звать",
                    CodeNavigationPrompts.SectionText, group: "project");

            // Директива оркестратора (ADR-043 §3, инвариант I4): контрибьютор
            // OrchestratorDirectiveContributor, гейт — PromptSessionContext.OrchestratorRole
            // (единственный расчёт в TurnLaunchContextFactory). Секция в СИСТЕМНОМ БЛОКЕ,
            // не хвостом хода: признак меняется только между ходами и уже пересоздаёт
            // процесс CLI через сигнатуру запуска (--disallowedTools). Текст статичен на
            // чат — stable по умолчанию.
            if (contributorSections.TryGetValue("orchestrator-directive", out var orchestratorDirective))
                Add("orchestrator-directive",
                    orchestratorDirective.Title ?? "Директива оркестратора",
                    orchestratorDirective.Text);

            // Персональный слой (этап 2): контрибьютор PersonaLayerContributor добавляет секцию
            // Key="persona-layer" в filter.Sections. Combine находит её по ключу и клеит
            // через PersonaSeparator после тела. Без шины — fallback на skills agent prompt.
            // Объявление agentPrompt снаружи (строка выше) — ApplyBudget видит его ПОСЛЕ сборки env.
            agentPrompt = contributorSections.TryGetValue("persona-layer", out var personaSection)
                ? personaSection.Text
                : (!string.IsNullOrEmpty(Info.AgentName) && _agentPrompt is not null
                    ? _agentPrompt.GetAgentSystemPrompt(_rootPath, Info.AgentName)
                    : null);
            personaLayerPrompt = agentPrompt;

            // Текст хода — не системный промпт, но модель видит именно его: сюда уже вклеены
            // обвязки OmO (SessionManager.BuildCliTurnText), разворот скилла и имена вложений,
            // а в ленте и истории лежит исходное сообщение человека. Kind = turn: в склейку
            // не идёт, в шторке — отдельным блоком.
            sections.Add(new PromptSectionDto("turn-text", "Ваше сообщение с добавками", text, "turn",
                Stable: false, Group: "turn"));

            // Манифест recall (F3): что персона подтянула из памяти в этот ход — клиенту,
            // для «опирается на…» / «использовано сейчас» во вкладке контекста персоны.
            // Слэш-команда при хвосте хода: recall не отправляется (см. ниже), манифест
            // отражает фактически ушедшее — не шлём.
            if (manifestItems is { Count: > 0 } && !(recallInTurnText && IsSlashCommand(text)))
                _ = _onMessage(new RecallManifestMessage(
                    manifestItems.Select(i => new RecallItemDto(i.Kind, i.Ref, i.Title, i.Snippet)).ToList()));
        }

        // Хвост хода (RecallInTurnText, плюс секции InTurnTail при любом провайдере): нестабильные
        // секции уезжают вклейкой в текст, а не системным блоком. Кэш префикса это не трогает —
        // текст хода и так новый каждый ход.
        //
        // Повтор не шлём: склейка не изменилась против прошлого хода — она уже в транскрипте
        // и доедет по --resume, а копия в каждом ходе растила бы контекст. Не вклеили —
        // не кладём и в sections: снимок «что ушло модели» не должен показывать лишнего.
        //
        // Побочно чинится мягкая деградация same-process хода: системный промпт живому
        // процессу не обновляется, а текст хода доезжает всегда — значит и recall тоже.
        var turnTextForCli = text;
        turnRecallSections.AddRange(alwaysTailSections);
        // Слэш-команду (/compact, /скилл) хвост не трогает: приклеенный перед ней, он ломает
        // её распознавание в CLI. Хэш не обновляем, секции в снимок не кладём — хвост уедет
        // со следующей прозой.
        if (turnRecallSections.Count > 0 && !IsSlashCommand(text))
        {
            var joinedRecall = string.Join("\n\n", turnRecallSections.Select(x => x.Text));
            var recallHash = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(
                System.Text.Encoding.UTF8.GetBytes(joinedRecall)));
            if (recallHash != _lastTurnRecallHash)
            {
                _lastTurnRecallHash = recallHash;
                sections.AddRange(turnRecallSections);
                turnTextForCli = BuildTurnTextForCli(joinedRecall, text);
            }
        }

        // Env-оверрайды собираем ДО ApplyBudget: оценка должна учитывать фактический env,
        // иначе сторонний провайдер (ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN от BuildCliEnv)
        // приехал бы в оценку нулевой длиной, а в реальном docker exec — нет (ревью dc641949,
        // волна 3: длина токена нам неизвестна, и фиксированный запас — гадание).
        var envOverrides = new SortedDictionary<string, string>(StringComparer.Ordinal)
        {
            // claude --print по умолчанию ждёт фоновые задачи (субагентов workflow) не дольше 600с,
            // затем принудительно завершается: «Background tasks still running after 600s; terminating».
            // Из-за этого длинные workflow обрывались на 10-й минуте, не доходя до конца. 0 = ждать без
            // ограничения по времени; нас страхует watchdog (см. WatchdogFor).
            ["CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS"] = "0",

            // Даём MCP-серверам больше времени на подключение при старте хода: с дефолтным
            // таймаутом медленно стартующий node-сервер (personas и др.) не успевал
            // зарегистрировать тулы, и первый же вызов падал «No such tool available»
            // (модель ретраила, но карточка ошибки засоряла ленту).
            ["MCP_TIMEOUT"] = "30000",

            // Потолок ОДНОГО вызова MCP-инструмента: прогон тестов (mcp__tests__run_tests) идёт
            // минутами, а с дефолтом CLI обрывает вызов раньше ответа. 10 минут одобрены
            // (docs/research/test-progress-2026-10.md); серверный потолок прогона — 540 с, чтобы
            // ответ модели успел уйти до обрыва. Значение постоянное и от хода не зависит:
            // сигнатура запуска (BuildLaunchSignature) между ходами не мерцает. Действует на
            // ВСЕ MCP-серверы хода — зависший внешний держит ход до 10 минут, «Стоп» работает.
            [McpToolTimeoutEnv] = McpToolTimeoutMs,
        };

        // Пояс чатов (см. ChatTimeZone): песочница окружение хоста не наследует, поэтому TZ
        // ставим явно; на хосте он перебивает унаследованный TZ сервера. Значение постоянное —
        // сигнатура запуска между ходами не мерцает.
        var chatTzRaw = Environment.GetEnvironmentVariable(ChatTimeZoneEnv);
        if (ChatTimeZone(chatTzRaw) is { } chatTz)
            envOverrides["TZ"] = chatTz;
        else if (!string.IsNullOrWhiteSpace(chatTzRaw))
            _log?.LogWarning("{Env}={Value}: не IANA-зона, пояс чату не ставлю", ChatTimeZoneEnv, chatTzRaw);

        // Обход прокси для локального бэкенда — жёсткое требование HTTP-транспорта MCP
        // (ADR-012): по этому адресу теперь ходит САМ CLI, и без NO_PROXY его запрос уедет
        // в HTTP_PROXY, а инструмент молча исчезнет у модели (503 CLIENT_HTTP_NOT_IMPLEMENTED).
        // Признак «в ходу есть http-сервер» — сводный: контекстный флаг (widgets/memory,
        // решён SessionManager на едином гейте) ИЛИ pmem-консультанты этого хода на http.
        // Ставим при активном http-транспорте (рубильник отката возвращает stdio —
        // env обязан откатиться вместе с ним) ЛИБО на ходе локального LLM-провайдера
        // (там обход нужен ради самого хода, см. ниже) и только local-владельцу: песочнице
        // хостовое окружение не доезжает вовсе, иначе exec-переменная подменяет узкий
        // egress-whitelist контейнера. Правило целиком — в LoopbackProxyBypass.ForTurn.
        // Обе формы: часть http-клиентов смотрит лишь на нижний регистр, часть — на верхний.
        // Рубильник живой (HttpMcpEnabledProvider на каждый ход): откат уносит не только
        // http-узлы конфига, но и этот env — оверрайд обязан откатиться вместе с транспортом
        var httpOn = HttpMcpOnNow();
        var httpMcpActive = httpOn && (_httpMcpActive
            || (personaAgents?.MemoryServers.Any(s => s.UseHttp) ?? false));
        // Адреса ВСЕХ http-серверов хода, а не один: pmem-консультанты приезжают списком и
        // в ходе могут остаться одни (чат вне проекта, память чата выключена, widgets Off) —
        // их хост обязан попасть в обход вместе с widgets/memory, иначе запрос mcp__pmem_*
        // уедет в HTTP_PROXY с открытым сервисным JWT в заголовке и инструмент молча пропадёт.
        var httpApiUrls = new List<string?>
        {
            _widgetsMcp is { UseHttp: true } widgets ? widgets.ApiUrl : null,
            _memoryMcp is { UseHttp: true } mem ? mem.ApiUrl : null,
            _tasksMcp is { UseHttp: true } tasks ? tasks.ApiUrl : null,
            _notesMcp is { UseHttp: true } notes ? notes.ApiUrl : null,
            _personasMcp is { UseHttp: true } personas ? personas.ApiUrl : null,
            _workspaceMcp is { UseHttp: true } wsp ? wsp.ApiUrl : null,
            _notificationsMcp is { UseHttp: true } ntf ? ntf.ApiUrl : null,
            _codeGraphMcp is { UseHttp: true } cg ? cg.ApiUrl : null,
        };
        httpApiUrls.AddRange(personaAgents?.MemoryServers
            .Where(s => s.UseHttp).Select(s => s.ApiUrl) ?? []);
        // Локальный LLM-провайдер (IsLocal, эндпоинт на loopback) требует обхода САМ ПО СЕБЕ,
        // независимо от транспорта MCP: с HTTP_PROXY в окружении CLI тащит в прокси даже
        // 127.0.0.1 и падает «Connection refused — a firewall or proxy may be blocking it»
        // (docs/research/local-vllm-provider.md §7б, грабля 1 — так был потерян первый замер).
        // Его адрес добавляем в список: хост эндпоинта может быть не loopback-именем.
        var localProvider = _providers?.ResolveByModel(EffectiveModel) is { IsLocal: true } lp
            ? lp : null;
        if (localProvider is not null)
            httpApiUrls.Add(localProvider.AnthropicBaseUrl);
        // Ход через шлюз LLM: эндпоинт хода — адрес бэкенда, обход прокси нужен ему самому,
        // как локальному провайдеру, независимо от транспорта MCP
        var viaGateway = UseServerGateway();
        if (viaGateway)
            httpApiUrls.Add(_llmGatewayApiUrl);
        // Унаследованное — СКЛЕЙКОЙ обеих форм, а не «??»: на Linux словарь окружения
        // регистрозависим, и пустая NO_PROXY выигрывала у осмысленного lowercase-списка,
        // обнуляя его. Пустая строка — отсутствие значения; дедупликацию делает Merge.
        var inheritedNoProxy = string.Join(",",
            new[] { Environment.GetEnvironmentVariable("NO_PROXY"),
                    Environment.GetEnvironmentVariable("no_proxy") }
                .Where(v => !string.IsNullOrWhiteSpace(v)));
        var noProxy = Services.Mcp.Http.LoopbackProxyBypass.ForTurn(
            httpMcpActive,
            _launcher.IsSandboxed,
            localProvider is not null || viaGateway,
            inheritedNoProxy,
            httpApiUrls.ToArray());
        if (noProxy is not null)
        {
            envOverrides["NO_PROXY"] = noProxy;
            envOverrides["no_proxy"] = noProxy;
        }

        // Сторонний провайдер (DeepSeek/GLM): перенаправляем CLI на его Anthropic-совместимый
        // эндпоинт. Env считаются каждый ход — модель сессии могла смениться между ходами.
        var cliEnv = _providers?.BuildCliEnv(EffectiveModel, Info.Id);
        if (cliEnv is not null)
        {
            foreach (var (k, v) in cliEnv)
                envOverrides[k] = v;
        }

        // Id сессии в заголовке КАЖДОГО запроса CLI к локальному провайдеру: по нему прокси
        // локальной модели связывает сдвиг границы прунинга с чатом и просит бэкенд показать
        // карточку в ленте. Проверено на стенде 2026-09-23 — CLI дописывает содержимое
        // ANTHROPIC_CUSTOM_HEADERS к каждому обращению к API.
        //
        // Только у локального провайдера: наружу, чужому эндпоинту, id нашей сессии не нужен.
        //
        // Ход через шлюз LLM: адрес шлюза вместо эндпоинта провайдера, токен хода — заголовком,
        // ключ провайдера из env убираем (его подставляет шлюз). Значения — заглушки, настоящие
        // ставит BindGatewayTurn новому процессу. Заголовки склеиваются, а не перезаписываются:
        // CLI читает ANTHROPIC_CUSTOM_HEADERS построчно.
        var customHeaders = new List<string>();
        if (viaGateway)
        {
            envOverrides["ANTHROPIC_BASE_URL"] = GatewayBaseUrl(GatewayTurnPlaceholder);
            envOverrides["ANTHROPIC_AUTH_TOKEN"] = GatewayAuthPlaceholder;
            envOverrides["ANTHROPIC_API_KEY"] = GatewayAuthPlaceholder;
            customHeaders.Add($"{Gateway.TurnTokenEndpointFilter.HeaderName}: {GatewayTokenPlaceholder}");
            // Подсказочные заголовки CLI (CLAUDE_CODE_GATEWAY_HINT_HEADERS=1, ADR-029): шлюз
            // читает их для атрибуции статистики локальных моделей (класс запроса, тип
            // агента, компакция) без разбора тел. Только на запусках через шлюз: значение
            // входит в сигнатуру запуска и стабильно по сессии (viaGateway не мерцает).
            envOverrides["CLAUDE_CODE_GATEWAY_HINT_HEADERS"] = "1";
        }
        else if (localProvider is not null)
        {
            // Локальный ход МИМО шлюза (прямый путь CLI → прокси локальной модели): шлюз не
            // включается, если владелец хода неизвестен (UseServerGateway требует _turnOwnerId;
            // раньше требовал Info.OwnerId, пустого у проектной сессии по контракту
            // Models/Session.cs:382, — такой чат на шлюз не уходил, дефект 29.09) и при
            // LlmGateway:Enabled=false.
            // Прокси читает маркер сжатия из сырого x-claude-code-compaction сам, поэтому
            // подсказочные заголовки нужны и здесь — без них автосжатие не уходит в облако по маркеру.
            // vLLM лишние x-claude-code-* принимает (проверено живьём: 200), значение стабильно по сессии.
            envOverrides["CLAUDE_CODE_GATEWAY_HINT_HEADERS"] = "1";
        }
        if (localProvider is not null)
            customHeaders.Add($"X-CCS-Session: {Info.Id}");
        if (customHeaders.Count > 0)
            envOverrides["ANTHROPIC_CUSTOM_HEADERS"] = string.Join("\n", customHeaders);
        // Учётка подписки накладывается только на РОДНОЙ ход (инвариант CLAUDE.md: профили CLI
        // изолируют OAuth-логин, «иначе CLI пошлёт чужому эндпоинту токен подписки (401)»).
        // Если модель резолвится в стороннего провайдера (local или внешнего) — ход идёт на его
        // env (BuildCliEnv выше), и подписочные CLAUDE_CONFIG_DIR/CLAUDE_CODE_OAUTH_TOKEN/
        // ANTHROPIC_AUTH_TOKEN поверх него накладываться не должны: они доехали бы до чужого
        // эндпоинта (находка задачи c47fe6da: чат с Info.Provider="claude-2", модель ушла к MiniMax).
        // Ход ребёнка (И2′) пул-блок не исполняет вовсе: подписку пула он не получает ни при каком
        // Info.Provider, ключ его маршрута кладёт ветка ниже.
        if (childSnapshot is null && _providers?.ResolveByModel(EffectiveModel) is null
            && _subscriptionPool?.HasExtra == true && _providers?.GetByKey(Info.Provider) is null)
        {
            // Подписка пула (включая "claude", если задана с токеном) — свой OAuth-профиль и
            // токен. Если ключ не найден в пуле (локальный режим — пул пуст, HasExtra=false, сюда
            // не входим) — оверрайдов нет, ход идёт по ~/.claude/.credentials.json (вход без ключа).
            var sub = _subscriptionPool.All.FirstOrDefault(s => s.Key == Info.Provider);
            if (sub?.Enabled == true)
            {
                // Маршрут (SUB-2KEY): OAuth-маршрут, либо API — основной ApiKey записи
                // «только API» и резервный FallbackApiKey, когда OAuth-маршрут недоступен.
                // ResolveAuth == null — запись не может обслужить ход ни одним маршрутом:
                // ЯВНЫЙ ОТКАЗ запуска (обязательный пункт 2 ревью b5ef6e28). Раньше блок
                // просто пропускался, и CLI стартовал без CLAUDE_CONFIG_DIR/токена — ход
                // уходил на учётку хоста (~/.claude/.credentials.json) чужой квотой.
                // Исключение ловится в SendMessageAsync, текст отказа — TurnFailureText.
                var auth = _subscriptionPool.ResolveAuth(sub.Key);
                if (auth is null)
                    throw new SubscriptionRouteRefusedException(TurnFailureText.SubscriptionRouteDead(sub.Key));
                var oauthEnv = _providers?.BuildOAuthCliEnv(sub.Key, auth.OAuthToken, auth.ApiKey, EffectiveModel);
                if (oauthEnv is null)
                    throw new SubscriptionRouteRefusedException(TurnFailureText.SubscriptionRouteDead(sub.Key));
                foreach (var (k, v) in oauthEnv)
                    envOverrides[k] = v;
            }
        }

        // И2″ (ADR-041 ред. 4, решения 25–27): ход ребёнка идёт по маршруту предмета — любая
        // допустимая запись пула (setup-token, API-ключ или оба) либо провайдер LlmProviders.
        // Подписку не выбираем (ни основную, ни пула), пару «провайдер-модель» не лечим; нет
        // допустимого маршрута или рассогласование модели с ним — отказ запуска, а не откат.
        // Текст отказа — без обещания уведомления (доработка ревью Б4b, п.3): эти точки события
        // child/route-refusal не публикуют (единственная публикация — ChildModeGate.LogRefusal),
        // рассылки не было бы никогда, даже при опекунах в профиле.
        // Токен подписки из унаследованного env вычищает TurnClearEnv (CLAUDE_CODE_OAUTH_TOKEN).
        if (childSnapshot is not null)
        {
            // Согласие, которым меряется маршрут (И2″, решение 26): ОДНО на профиль — его поле
            // читает вызывающий на старте хода (Б2b), в ChildRoute поля профиля не читаются.
            // Прежних согласий предмета (поле снято Б17c) нет: маршрут открывает только согласие профиля.
            var childConsent = childSnapshot.Profile?.RouteRiskAcknowledgedAt is not null;
            var childRoute = ChildRoute.SubjectFor(childSnapshot, Info) is null
                ? ChildRoute.Resolve(childSnapshot, childConsent, _subscriptionPool, _providers)
                : ChildRoute.ResolveLesson(childSnapshot, Info.Provider, EffectiveModel, childConsent,
                    _subscriptionPool, _providers);
            envOverrides[ChildTurnMarker.EnvKey] = "1";
            var modelProvider = _providers?.ResolveByModel(EffectiveModel);
            if (childRoute.Kind == ChildRouteKind.Pool)
            {
                // Ключ пула годится только Anthropic-модели: чужая модель с ним — чужой эндпоинт.
                if (modelProvider is not null)
                    throw new ChildRouteRefusedException(ChildRoute.RefusedTextNoGuardians);
                // Env записи — полный, как в родительском пул-блоке: форма аутентификации самой
                // записи (setup-token → CLAUDE_CODE_OAUTH_TOKEN, API-ключ → ANTHROPIC_*). Профиль —
                // изолированный «sub-{key}»: у песочницы-ребёнка RewriteProfileEnv переписывает его
                // на профиль ребёнка ({ProfilesHostDir}/{childId}/…), хостовая учётка до хода не доезжает.
                // Маршрут (SUB-2KEY) резолвится так же, как у родителя: когда OAuth-маршрут
                // записи предмета мёртв, урок идёт по резервному API-ключу в том же профиле.
                var childPool = childRoute.Pool!;
                var childAuth = _subscriptionPool?.ResolveAuth(childPool.Key);
                var childEnv = childAuth is not null
                    ? _providers?.BuildOAuthCliEnv(childPool.Key, childAuth.OAuthToken,
                        childAuth.ApiKey, EffectiveModel)
                    : null;
                if (childEnv is null) throw new ChildRouteRefusedException(ChildRoute.RefusedTextNoGuardians);
                foreach (var (k, v) in childEnv)
                    envOverrides[k] = v;
            }
            else if (modelProvider is null
                || !string.Equals(modelProvider.Key, childRoute.Provider!.Key, StringComparison.Ordinal))
            {
                // Провайдер модели обязан совпасть с маршрутом предмета. Env провайдера (cliEnv выше) —
                // BuildCliEnv, как у взрослого.
                throw new ChildRouteRefusedException(ChildRoute.RefusedTextNoGuardians);
            }
        }

        // BareMode (замена --bare, задача 2026-09-15): переменная окружения отключает
        // автозагрузку CLAUDE.md, не трогая MCP/хуки/остальное. Не документирована в
        // claude --help (найдена строкой в бинарнике CLI 2.1.270) — сторож на пропажу
        // см. TrackContextTokens. Ставим только когда BareMode реально применён (карта
        // найдена), иначе у облачного провайдера переменная была бы лишним шумом.
        // Ход ребёнка (И1, п.13): CLAUDE.md проекта не грузится в любом случае — BareMode тут
        // не зависит от провайдера модели.
        if (_lastBareModeApplied || childSnapshot is not null)
            envOverrides["CLAUDE_CODE_DISABLE_CLAUDE_MDS"] = "1";

        // Приватный чат общего проекта (S2d-5c): авто-память CLI пишет факты в общую папку
        // ~/.claude/projects/<папка>/memory, откуда их прочтёт чат любого участника. Выключаем
        // для чатов с PrivateToUserId. Только значение "1" (0 включило бы принудительно).
        // Признак — свойство СЕССИИ, не хода: сигнатура запуска стабильна; «Сделать общим»
        // меняет env и перезапускает процесс один раз.
        if (Info.PrivateToUserId is not null)
            envOverrides["CLAUDE_CODE_DISABLE_AUTO_MEMORY"] = "1";

        // План хода (TaskCreate/TaskUpdate): с CLI 2.1.281 (24.09) план-тулы в -p отдаются
        // лишь части моделей, остальным — только по этой переменной (гейт найден в бинарнике
        // 2.1.292; замер: без неё у Fable 5.1 и Sonnet 5.5 их нет). Ставим всегда:
        // исполнителю задачи план-тулы всё равно закрыты через --disallowedTools.
        envOverrides["CLAUDE_CODE_ENABLE_TODO_TOOLS"] = "1";

        // Подсказка следующего сообщения: с CLI 2.1.300 одного --prompt-suggestions мало —
        // без переменной CLI в -p выключает подсказки как non_interactive (гейт найден в
        // бинарнике 2.1.300; замер: без неё prompt_suggestion не приходит вовсе). Переменная
        // заодно снимает back-off CLI после 20 неиспользованных подсказок подряд.
        if (promptSuggestionsActive)
            envOverrides["CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION"] = "1";

        // Потолки внутренних повторов CLI (429/529): владелец фолбэка — наша цепочка (ADR-007 §4),
        // CLI получает только короткий внутренний backoff, чтобы отказ доходил до TurnErrorClassifier
        // за десятки секунд, а не минуты (с 2.1.246 headless-сессии сами дотягивают оборванный
        // ответ и могут переждать 529 минутами). Ставим на КАЖДОМ запуске — и родному Claude,
        // и стороннему (ветка cliEnv выше уже склеена, здесь общий путь). Значения — из конфига
        // LlmProviders:Retry (LlmProviderRegistry.RetryCeilings), 0/нет → встроенные дефолты.
        if (_providers is not null)
            foreach (var (k, v) in _providers.RetryCeilings)
                envOverrides[k] = v;

        foreach (var (k, v) in PlaywrightMcpEnv(_browserEnabled, _launcher.IsSandboxed, _rootPath))
            envOverrides[k] = v;

        // Хук PreToolUse «потребители правленого файла» (ClaudeRuntimeSettings): адрес, проект и
        // токен берёт из окружения процесса. Токен — заглушка до сигнатуры (как у шлюза): JWT
        // выдаётся заново на каждую сборку и мерцал бы в сигнатуре; настоящий ставит
        // BindConsumersHookToken новому процессу. Только http на хосте: в песочнице хука нет,
        // https CLI всё равно не отдаст (ADR-012). Значения не логируем и в снимки не пишем.
        if (_codeGraphMcp is { } hookGraph && !_launcher.IsSandboxed
            && hookGraph.ApiUrl.StartsWith("http://", StringComparison.OrdinalIgnoreCase))
        {
            envOverrides[ConsumersHookApiEnv] = hookGraph.ApiUrl;
            envOverrides[ConsumersHookProjectEnv] = hookGraph.ProjectId;
            envOverrides[ConsumersHookTokenEnv] = ConsumersHookTokenPlaceholder;
        }

        // Признак чата-исполнителя задачи для хука «сборка и тесты — только инструментами»
        // (ClaudeRuntimeSettings, восьмая обязанность): файл настроек один на все чаты, различие
        // — только здесь. Свойство сессии, не хода: значение стабильно и сигнатуру не мерцает.
        if (Info.TaskExecution)
            envOverrides[ClaudeRuntimeSettings.TaskExecutorEnv] = "1";

        // Родной Claude (подписка — основной аккаунт или аккаунт пула): объявляем окно
        // контекста сами, как сторонним провайдерам это делает BuildCliEnv. Считаем по модели
        // ПОСЛЕ ResolveModelForCli — ровно по той, что уедет в --model: срезанный по
        // способности пула алиас обязан дать 200k, иначе CLI не сожмёт контекст вовремя.
        // Ветка cliEnv is null = модель не принадлежит стороннему провайдеру (там ключ уже
        // стоит по каталогу, перетирать его нельзя).
        if (cliEnv is null)
            envOverrides["CLAUDE_CODE_MAX_CONTEXT_TOKENS"] =
                LlmProviderRegistry.ClaudeContextWindowValue(ResolveModelForCli(EffectiveModel));

        // Что именно объявили CLI — в паспорта сабагентов этого прогона (у стороннего
        // провайдера значение поставил BuildCliEnv по каталогу, у родного — строка выше;
        // fail-open у неизвестной модели провайдера оставляет 0 = «не объявляли»)
        _turnContextWindow = envOverrides.TryGetValue("CLAUDE_CODE_MAX_CONTEXT_TOKENS", out var declaredWindow)
            && int.TryParse(declaredWindow, NumberStyles.Integer, CultureInfo.InvariantCulture, out var windowValue)
            ? windowValue : 0;
        // Объявленное окно — оно же порог auto-compact у CLI, и до этой строки его нельзя
        // было увидеть НИГДЕ: значение живёт только в env дочернего процесса и в паспортах
        // сабагентов, которых у обычного хода нет. Разбор «какое окно реально ушло» упирался
        // в тупик — приходилось выводить его из кода. 0 = не объявляли (родная модель без
        // каталожного окна): CLI держит собственный дефолт, это штатный случай.
        (_sessionLog ?? (ILogger?)_log)?.LogInformation(
            "Окно контекста, объявленное CLI: {Window} токенов (модель {Model})",
            _turnContextWindow, EffectiveModel);
        _turnConfigRoot = envOverrides.TryGetValue("CLAUDE_CONFIG_DIR", out var turnConfigDir)
            && !string.IsNullOrWhiteSpace(turnConfigDir) ? turnConfigDir : _cliConfigRoot;
        // Пред-resume копия транскрипта для класса «ключ пула + модель стороннего провайдера»
        // (доработка ревью ccb3d43c к SP1): после правки подписочный CLAUDE_CONFIG_DIR не перетирает
        // провайдерский, и ход ищет транскрипт в профиле провайдера — а транскрипт чатов, созданных
        // до правки, остался в профиле подписки. --resume там не находит его и ход отказывает
        // (TurnFailureText.ResumeTranscriptMissing). Если файла нет в корне хода, но есть в собственном
        // корне сессии — копируем его туда, куда смотрит CLI этого хода.
        CopyTranscriptToTurnRoot(_turnConfigRoot);

        // Бюджет промпта на склейке: считает ВЕРХНЮЮ оценку командной строки — cli-путь
        // плюс каждый аргумент в экранированном виде плюс пара --append-system-prompt со
        // склеенным промптом плюс ОБВЯЗКА РАННЕРА (для container-владельцев это ещё
        // ~401 символ docker exec: ревью dc641949, волна 3).
        // WorkingDirectory в неё НЕ входит: это отдельный параметр ProcessStartInfo,
        // в командную строку он не попадает.
        // Два числа не путать: 30 000 (BudgetThreshold) — ТРИГГЕР срезки нестабильных
        // секций в порядке TruncationOrder; 32 767 (CmdlineLimit) — ОТКАЗ. Ход, который
        // после срезки остался в зоне 30–32к, стартует штатно; кидаем
        // PromptOverflowException только за лимитом cmdline, и тогда общий catch выше
        // (RunTurnAsync) кладёт [Win32:206]-совместимый маркер в Details ErrorMessage.
        // ApplyBudget чистый: единственный путь сборки, шов между секциями и командной
        // строкой — здесь. Задача dc641949, волна 2 ревью.
        //
        // КРИТИЧНО: ApplyBudget вызываем ДО args.AddRange(["--append-system-prompt", …])
        // ниже — иначе пара приехала бы в args и посчиталась дважды: ApplyBudget
        // добавляет её к оценке сам, ровно потому что на момент вызова её в args нет.
        //
        // Колбэк cmdlineLength отдаёт раннер: только он знает СВОЮ обвязку (Local — ничего,
        // Docker — docker exec с -i/-w/-e/контейнером/скриптом). На момент ApplyBudget env
        // уже собран целиком — порядок блоков выше это гарантирует. Spec собираем здесь,
        // на Start ниже передаётся ровно тот же объект — иначе оценка и реальный запуск
        // разъедутся при первой же правке ProcessSpec.
        var cmdlineSpec = new Execution.ProcessSpec
        {
            FileName = _launcher.ClaudeCliCommand,
            Args = args,
            WorkingDirectory = _rootPath,
            Env = envOverrides,
            ClearEnv = TurnClearEnv(childSnapshot),
            RedirectStdin = true,
            TurnId = _currentTurnId,
            LocalModel = IsLocalModelRun(),
        };
        // EstimateCommandLineLength — единственная точка учёта обвязки раннера, и она
        // ОБЯЗАНА вернуть число. Если кидает (ThrowingRuntimeLauncher в тесте BareArgs или
        // NoActive у песочницы, или EnsureProfile внутри Estimate упал на IOException) — фолбэк
        // на cli+args без обвязки: оценка станет нижней границей, гейт может не отказать
        // в зоне риска, но ход всё равно не стартанет (тот же ToRuntime за ним же бросит в
        // BuildArgs или Start). Лучше так, чем ронять ApplyBudget ДО сборки args и ломать
        // Catch ниже.
        //
        // Молча тут нельзя: docker-владелец без обвязки в оценке — это возврат дыры dc641949
        // (волна 3), которую safeEstimate как раз и прикрывает. Поймать молча и не оставить
        // следа = гейт «выглядит рабочим, а декоративен». Пишем warning с типом исключения,
        // чтобы было видно, КТО упал (тест ниже ловит ровно эту строку).
        Func<IReadOnlyList<string>, int> safeEstimate = finalArgs =>
        {
            try
            {
                return _launcher.EstimateCommandLineLength(cmdlineSpec with { Args = finalArgs });
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"[ClaudeSession] safeEstimate: EstimateCommandLineLength упал ({ex.GetType().Name}: {ex.Message}); " +
                    "оценка — нижняя граница без обвязки раннера, ход может пройти гейт и упасть на старте");
                return CmdlineEstimate.ArgCost(cmdlineSpec.FileName) + finalArgs.Sum(CmdlineEstimate.ArgCost);
            }
        };
        var budget = TurnPromptAssembler.ApplyBudget(
            sections, agentPrompt, args, safeEstimate,
            promptFileLimit: _systemPromptViaFile ? TurnPromptAssembler.PromptFileLimit : null);
        var combinedPrompt = budget.CombinedPrompt;
        truncatedSections = budget.TruncatedSections;
        // Срезку применяем к самому списку секций: снимок промпта строится из него, и
        // оставить там секции, которые в модель НЕ ушли, значит показать пользователю
        // не тот промпт, что отправлен (ревью dc641949: H1 — MaskArgs уже маскировал
        // урезанный --append-system-prompt, а список секций оставался полным).
        // Именно замена содержимого, а не публикация budget.Sections отдельной
        // переменной: turn-text добавляется выше (до ApplyBudget), persona-layer — ниже
        // отдельным шагом. Оба обязаны доехать до шторки и не попасть под срезку.
        sections.Clear();
        sections.AddRange(budget.Sections);
        // Слой персоны — отдельный аргумент Combine (PersonaSeparator), в budget.Sections не
        // входит. Для шторки «что ушло модели» добавляем его сюда: иначе самая жирная часть
        // (до MaxContractChars у persona-layer) не видна и в картине промпта, и в подсчёте
        // веса. В склейку не идёт (Combine уже склеил его отдельно выше), Kind="system",
        // чтобы фронтская фильтрация `s.kind === 'system'` положила его в общий зачёт.
        if (!string.IsNullOrWhiteSpace(agentPrompt))
            sections.Add(new PromptSectionDto("persona-layer", "Кто она: роль и характер", agentPrompt, Group: "persona"));
        if (budget.Overflowed)
        {
            // Не влезает даже после срезки всех нестабильных секций. Не стартуем процесс
            // (Process.Start гарантированно бросил бы Win32Exception с кодом 206 —
            // мы знаем причину заранее). Бросаем наружу — общий catch в RunTurnAsync
            // обработает и сформирует [Win32:206]-префикс в Details ErrorMessage.
            // Лимит в сообщении — CmdlineLimit: именно он перейдён, порог срезки
            // (BudgetThreshold) отказом не является.
            // Файловый режим отказывает по потолку файла, если командная строка в порядке
            if (_systemPromptViaFile && budget.TotalCmdlineChars < TurnPromptAssembler.CmdlineLimit)
                throw new PromptOverflowException(budget.PromptChars,
                    TurnPromptAssembler.PromptFileLimit, promptFile: true);
            throw new PromptOverflowException(budget.TotalCmdlineChars,
                TurnPromptAssembler.CmdlineLimit);
        }

        string? turnPromptPath = null;
        if (!string.IsNullOrWhiteSpace(combinedPrompt))
        {
            if (_systemPromptViaFile)
                turnPromptPath = PrepareTurnPromptFile(
                    combinedPrompt, _launcher.HostTempDir, _launcher.Paths.ToRuntime, args);
            else
                args.AddRange(["--append-system-prompt", combinedPrompt]);
        }

        // Сообщение хода: с картинками content — массив блоков (text + image base64), иначе строка
        var imageBlocks = BuildImageBlocks(imagePaths);
        object content;
        if (imageBlocks.Count == 0)
        {
            content = turnTextForCli;
        }
        else
        {
            var blocks = new List<object> { new { type = "text", text = turnTextForCli } };
            blocks.AddRange(imageBlocks);
            content = blocks;
        }
        var turnUuid = Guid.NewGuid().ToString();
        var userMessageJson = JsonSerializer.Serialize(new
        {
            type = "user",
            uuid = turnUuid,
            message = new { role = "user", content }
        });

        // Переменная часть входа для BareMode-сторожа: системный блок и текст сообщения —
        // ровно то, что кладёт сервер (карта, схемы инструментов и MCP приходят от CLI и
        // учтены в его базе отдельно). Картинки не считаем: у локальной модели их нет.
        _lastTurnInputChars = (combinedPrompt?.Length ?? 0) + turnTextForCli.Length;

        var signature = BuildLaunchSignature(args, mcpServerKeys, turnAgentsFingerprint, envOverrides, personaLayerPrompt, turnFrame);
        LastLaunchSignature = signature;

        // Same-process ход: прогон дожил с прошлого хода (фоновые агенты ещё работают),
        // окружение не изменилось — отдаём сообщение живому процессу в stdin, агенты
        // переживают смену хода. Собранный temp MCP-конфиг не пригодился — убираем.
        var existing = _run;
        if (existing is not null && existing.TurnDone && existing.Signature == signature && GatewayTokenAlive(existing)
            && TrySubmitTurn(existing, userMessageJson, turnSeq, turnUuid))
        {
            Console.WriteLine("[ClaudeSession] Ход отдан живому процессу прогона (фоновые агенты доживают)");
            // Same-process submit НЕ гарантирован durable (процесс доживает, запись в .jsonl
            // может не дойти при последующей смерти) — поэтому DiedEmpty-ретрай новым процессом
            // не должен skip'ать submit. Флаг WasNewProcess=false именно это гарантирует.
            _lastSubmittedTurnText = text;
            _lastTurnResolved = false;
            _lastSubmitWasNewProcess = false;
            // Снимок ДО ожидания конца хода: событие обязано опередить result, иначе
            // TurnAccumulator сбросит текущий ход, и id уже некуда будет прицепить.
            // applied=false — промпт пересобран, но модели не ушёл: работает промпт старта.
            PublishPromptSnapshot(sections, args, mcpServerNames,
                applied: false, inheritedFromId: existing.PromptSnapshotId,
                truncated: truncatedSections);
            await EmitStartPhaseAsync("waiting");
            await existing.TurnTcs.Task.WaitAsync(ct);
            // Прогон умер, не выдав ни одного события хода (TOCTOU: фоновые агенты кончились,
            // CLI завершается сразу после успешной записи в stdin) — гонка same-process, а не
            // ошибка доставки. Молча перезапускаем ход новым процессом на ТОЙ ЖЕ паре, не отдавая
            // смерть наружу (иначе фолбэк сочтёт её Unreachable и навсегда сменит провайдера).
            // Обрыв посреди хода (TurnGotEvent=true) сюда не попадает — там DiedEmpty=false.
            if (!existing.DiedEmpty)
            {
                // Штатное завершение same-process хода: temp MCP-конфиг ЭТОГО хода больше не
                // нужен (финализация прогона удалит только конфиг ПЕРВОГО хода — этот файл с
                // сервисным токеном больше никто не приберёт, важно хотя бы знать о неудаче
                // удаления). В DiedEmpty-ветке ниже файл НЕ трогаем: ретрай стартует новый
                // процесс с этими же args (--mcp-config указывает на него), удалит его
                // финализация нового прогона (run.TurnMcpPath). Удали файл до ретрая —
                // CLI умирает мгновенно с «Invalid MCP configuration: config file not found»,
                // ход гибнет молча (инцидент 16.08.2026).
                if (turnMcpPath != null)
                    try { File.Delete(turnMcpPath); }
                    catch (Exception ex)
                    {
                        Console.Error.WriteLine($"[ClaudeSession] Не удалось удалить temp MCP-конфиг same-process хода {turnMcpPath}: {ex.Message}");
                    }
                // --agents-файл: та же логика (DiedEmpty-ветка не трогает: ретрай стартует
                // новый процесс с теми же args, финализация нового прогона его уберёт)
                if (turnAgentsPath != null)
                    try { File.Delete(turnAgentsPath); }
                    catch (Exception ex)
                    {
                        Console.Error.WriteLine($"[ClaudeSession] Не удалось удалить temp файл --agents same-process хода {turnAgentsPath}: {ex.Message}");
                    }
                // Файл системного промпта: та же логика (DiedEmpty-ветка не трогает —
                // ретрай стартует новый процесс с теми же args, файл уберёт его финализация)
                if (turnPromptPath != null)
                    try { File.Delete(turnPromptPath); }
                    catch (Exception ex)
                    {
                        Console.Error.WriteLine($"[ClaudeSession] Не удалось удалить temp файл промпта same-process хода {turnPromptPath}: {ex.Message}");
                    }
                return;
            }
            existing.DiedEmpty = false;
            // existing уже финализирован (процесс мёртв, _run обнулён, ресурсы прогона сняты):
            // блок убийства несовместимого прогона ниже пропускаем, проваливаемся к запуску
            // нового процесса. Ретрай единственный — у нового прогона RetryOnEmptyExit=false,
            // повторная пустая смерть уходит наружу как Unreachable (фолбэк работает штатно).
            existing = null;
        }

        // Живой, но несовместимый прогон (сменились модель/режим/персона/env — или запись
        // в stdin сорвалась): убиваем и дожидаемся финализации. Его фоновые агенты гибнут —
        // осознанная плата за смену окружения; CLI сообщит о них notification'ом на resume.
        // ExitedMessage прогона подавляем: статусом сессии владеет новый ход.
        if (existing is not null) await StopIncompatibleRunAsync(existing, TimeSpan.FromSeconds(15));

        // Ход идёт новым процессом — этот промпт модель и увидит. Пишем снимок ДО старта:
        // id нужен прогону (CliRun.PromptSnapshotId), чтобы следующие same-process ходы
        // могли на него сослаться. Процесс может не стартовать — тогда снимок останется
        // с applied=true при неушедшем промпте, но ход тут же закончится ошибкой рядом.
        var turnSnapshotId = PublishPromptSnapshot(sections, args, mcpServerNames,
            applied: true, inheritedFromId: null,
            truncated: truncatedSections);
        await EmitStartPhaseAsync("launching");

        // claude.exe пишет/читает UTF-8. Без явной кодировки .NET берёт системную
        // OEM code page (напр. CP866 на русской Windows) → кракозябры в ответах.
        // Задаём UTF-8 без BOM (BOM сломал бы первое сообщение в stdin).
        var utf8NoBom = new System.Text.UTF8Encoding(false);

        // Ход через шлюз LLM идёт новым процессом — только теперь выдаём ему настоящий токен:
        // сигнатура посчитана по заглушкам, живому процессу ход отдан выше с его токеном
        var (gatewayTurnId, gatewayToken) = viaGateway ? BindGatewayTurn(envOverrides) : default((string?, string?));
        BindConsumersHookToken(envOverrides);

        // ArgumentList/Args экранирует каждый аргумент корректно (важно для многострочного
        // системного промпта); env-оверрайды собраны выше — они входят в сигнатуру прогона.
        // OTel: дочерний спан запуска процесса (родитель — активный chat.turn).
        Process process;
        var spawnStartTs = System.Diagnostics.Stopwatch.GetTimestamp();
        using (var procActivity = TurnTelemetry.StartProcessSpan(
                   kind: TurnTelemetry.ExecutionKind(_launcher.IsSandboxed),
                   command: _launcher.ClaudeCliCommand,
                   chatId: Info.Id,
                   claudeSessionId: Info.ClaudeSessionId,
                   mcpConfigHash: TurnTelemetry.McpConfigHash(effectiveMcpConfig)))
        {
            try
            {
                process = _launcher.Start(new Execution.ProcessSpec
                {
                    FileName = _launcher.ClaudeCliCommand,
                    Args = args,
                    WorkingDirectory = _rootPath,
                    Env = envOverrides,
                    // Маршрут хода определяем только мы: системные ANTHROPIC_*/CLAUDE_CONFIG_DIR
                    // машины в ход не пускаем, иначе чат «на Claude» молча уедет на чужой эндпоинт
                    ClearEnv = TurnClearEnv(childSnapshot),
                    StdioEncoding = utf8NoBom,
                    TurnId = _currentTurnId,
                    // Раннер устройства привязывает к чату токен шлюза (ADR-016 §2); local/docker поле не читают
                    SessionId = Info.Id,
                    // Событие Exited — единственный надёжный сигнал смерти процесса: закрытие stdout
                    // может не наступить (дочерние node-процессы MCP наследуют и держат pipe). Без него
                    // обрыв хода зависает в «ожидании» без диагностики (инцидент P27).
                    EnableRaisingEvents = true,
                    // Ход локальной модели — в свой slice изоляции: его заморозка (бенч на всех
                    // слотах движка) не задевает облачные ходы (инцидент 21.11)
                    LocalModel = IsLocalModelRun(),
                });
            }
            catch
            {
                // Процесс не запустился — прогона, который отзовёт токен шлюза, не будет
                if (gatewayTurnId is not null) _serverGateway!.End(gatewayTurnId);
                throw;
            }
        }
        _currentProcess = process;
        NoteSpawn(spawnStartTs);

        CliRun run;
        try
        {
            if (process.HasExited)
                throw new InvalidOperationException("claude мгновенно завершился при старте");

            _fileWatcher.Start();

            run = new CliRun { Process = process, Signature = signature, TurnMcpPath = turnMcpPath, TurnAgentsPath = turnAgentsPath, TurnPromptPath = turnPromptPath, LaunchTurnId = _currentTurnId, PromptSuggestionsActive = promptSuggestionsActive, PromptSnapshotId = turnSnapshotId, LastTurnSeq = turnSeq, GatewayTurnId = gatewayTurnId, GatewayToken = gatewayToken, UpstreamProvider = ComputeUpstreamProviderKey() };
            // Смерть процесса — по событию ОС (см. HandleProcessExitedAsync): EnableRaisingEvents=true
            // выставлен в spec. Подписка обязательна: закрытие stdout ненадёжно как сигнал гибели
            // (дочерние node-процессы MCP держат pipe — P27), и без Exited обрыв хода зависает
            // в «ожидании» без единого маркера в логе.
            process.Exited += (_, _) => _ = HandleProcessExitedAsync(run);
            // stderr CLI перехватываем построчно и немедленно (до P27 не перехватывался вовсе,
            // 0 строк в логе): при крахе это единственный источник причины, ждать финализации
            // нельзя — она может не стартовать часами. BeginErrorReadLine исключает ручное чтение
            // StandardError, поэтому StderrTask убран.
            process.ErrorDataReceived += (_, e) =>
            {
                if (string.IsNullOrWhiteSpace(e.Data)) return;
                var line = e.Data.Trim();
                Console.Error.WriteLine($"[ClaudeSession stderr] {line}");
                // Копим хвост stderr (с потолком): при крахе до первого события это единственный
                // источник причины. ProcessDeathMessage по нему распознаёт «file not found»
                // (пропавший per-run файл) и кладёт маркер в Details для классификатора.
                run.StderrTail = string.IsNullOrEmpty(run.StderrTail)
                    ? line
                    : run.StderrTail + "\n" + line;
                if (run.StderrTail.Length > StderrTailMax)
                    run.StderrTail = run.StderrTail[^StderrTailMax..];
                // Метка времени последней строки: WaitForStderrDrainAsync по ней понимает,
                // что stderr «замер» (все буферизованные строки доставлены) — маркер не теряется.
                run.LastStderrTick = Environment.TickCount64;
            };
            process.BeginErrorReadLine();
            // Между Start и подпиской процесс мог умереть — обработаем сразу, иначе Exited уже
            // не сработает (событие стреляет только при переходе жив→мёртв, а мы его проспали).
            if (process.HasExited) _ = HandleProcessExitedAsync(run);

            // stdin оставляем открытым — claude пишет control_response в него при permission-запросах
            var skipResubmit = ShouldSkipResubmit(text, _lastSubmittedTurnText, _lastTurnResolved, _lastSubmitWasNewProcess);
            if (skipResubmit)
            {
                // Доп-проверка durability: submit прошлого процесса мог НЕ долететь до транскрипта
                // (процесс убит до чтения stdin — CLI пишет user-сообщение в .jsonl только при
                // чтении). Инцидент 16.08.2026: такой skip запускал CLI с --resume без submit,
                // тот отдавал пустой result (numTurns=0) — ход «завершался успехом» без ответа.
                // Текста в транскрипте нет → submit обязателен; есть → skip как раньше (без дубля).
                var lastUserText = ReadLastTranscriptUserText();
                if (!string.Equals(lastUserText, text, StringComparison.Ordinal))
                {
                    skipResubmit = false;
                    Console.Error.WriteLine(
                        "[ClaudeSession] Ре-аттемпт: прошлый submit не durable в транскрипте (текста нет) — " +
                        $"пойдём обычным submit (session {Info.Id})");
                }
            }
            await _stdinLock.WaitAsync(ct);
            try
            {
                if (skipResubmit)
                {
                    // Ре-аттемпт хода фолбэком: прошлый submit новым процессом уже durable в .jsonl,
                    // но ход не дошёл до result (процесс умер). Повторная запись в stdin создала бы
                    // второй user-turn = дубль. На --resume CLI сам доиграет висящий user-turn.
                    Console.Error.WriteLine($"[ClaudeSession] Ре-аттемпт хода без submit — доиграется через --resume (session {Info.Id})");
                }
                else
                {
                    ArmEchoWait(run, turnUuid);
                    await process.StandardInput.WriteLineAsync(userMessageJson);
                    await process.StandardInput.FlushAsync();
                }
            }
            finally { _stdinLock.Release(); }
            _lastSubmittedTurnText = text;
            _lastTurnResolved = false;
            _lastSubmitWasNewProcess = true;

            _run = run;
        }
        catch
        {
            // Прогон не собрался: reader не стартовал, финализировать некому — прибираем сами
            // и завершаем ход ExitedMessage, иначе статус сессии застрянет в Working
            _fileWatcher.Stop();
            _launcher.Kill(process, _currentTurnId);
            process.Dispose();
            _currentProcess = null;
            if (gatewayTurnId is not null) _serverGateway!.End(gatewayTurnId);
            if (turnMcpPath != null)
                try { File.Delete(turnMcpPath); }
                catch { /* temp-каталог приберёт ОС */ }
            if (turnAgentsPath != null)
                try { File.Delete(turnAgentsPath); }
                catch { /* temp-каталог приберёт ОС */ }
            if (turnPromptPath != null)
                try { File.Delete(turnPromptPath); }
                catch { /* temp-каталог приберёт ОС */ }
            await _onMessage(new ExitedMessage(turnSeq));
            throw;
        }

        // Reader живёт дольше хода — до смерти процесса (доживание фоновых агентов);
        // финализация прогона (ватчеры, temp-конфиг, ExitedMessage) — на нём
        run.ReaderTask = Task.Run(() => ReadLoopAsync(run, _cts.Token), CancellationToken.None);

        await run.TurnTcs.Task.WaitAsync(ct);

        // Без живых фоновых задач сохраняем прежнюю семантику хода: возвращаемся, когда процесс
        // умер и финализирован (ExitedMessage послан до release _turnLock). С ними — сразу:
        // прогон доживает, чат остаётся Active, ExitedMessage пошлёт финализация.
        // То же при stdin, оставленном под ход-продолжение из очереди CLI (HeldForQueuedDelivery).
        if (!run.HasPendingBg && !run.HeldForQueuedDelivery && run.ReaderTask is { } reader)
            await reader.WaitAsync(ct);
    }

    // Цикл чтения stdout прогона. Принадлежит прогону, не ходу: переживает result и
    // продолжает транслировать события доживающих фоновых агентов и ходов-продолжений CLI
    private async Task ReadLoopAsync(CliRun run, CancellationToken ct)
    {
        // Ридер stdout переиспользуется между итерациями: нельзя запустить второе чтение
        // того же потока, пока предыдущее не завершилось. При срабатывании watchdog чтение
        // остаётся висеть — убийство процесса закроет stdout и разблокирует его.
        Task<string?>? pendingRead = null;
        try
        {
            while (!ct.IsCancellationRequested)
            {
                var armedTurnDone = run.TurnDone;
                pendingRead ??= run.Process.StandardOutput.ReadLineAsync(ct).AsTask();

                // Watchdog через гонку «строка против таймера», а НЕ через отмену ReadLineAsync:
                // на Windows-пайпе токен НЕ прерывает уже начатое чтение молчащего stdout, поэтому
                // старый watchdogCts.CancelAfter не срабатывал и зависший процесс жил часами.
                string? line;
                using (var delayCts = CancellationTokenSource.CreateLinkedTokenSource(ct))
                {
                    var timeout = WatchdogFor(run);
                    var echoLeft = EchoWaitLeft(run);
                    var echoTimer = echoLeft is { } el && el < timeout;
                    if (echoTimer) timeout = echoLeft!.Value;
                    var completed = await Task.WhenAny(pendingRead, Task.Delay(timeout, delayCts.Token));
                    // Delay связан с ct: отмена сессии (dispose/рестарт) завершает его мгновенно и
                    // выглядит как «тишина». Это не молчание модели — ошибку не шлём, уборку сделает finally
                    if (completed != pendingRead && ct.IsCancellationRequested)
                        break;
                    if (completed != pendingRead && echoTimer)
                    {
                        // Не тишина, а отсечка ожидания эха — чтение держим
                        await FallbackNoEchoAsync(run);
                        continue;
                    }
                    if (completed != pendingRead)
                    {
                        // Тишина дольше таймаута. Пока ждали, мог начаться same-process ход —
                        // тогда переармируем (чтение держим, оно ещё валидно)
                        if (armedTurnDone && !run.TurnDone) continue;
                        if (!run.TurnDone && !run.DeathDiagnosed)
                        {
                            // Активный ход молчит дольше допустимого (генерация оборвана,
                            // инструмент завис ИЛИ result хода проглочен корреляцией — тогда
                            // индикатор залипал до этого момента) — прерываем с ошибкой, спиннер снимется.
                            // Взводим DeathDiagnosed ДО Kill: Kill стрельнёт событием Exited →
                            // HandleProcessExitedAsync, и по флагу не пришлёт второй ErrorMessage/маркер.
                            // Гейт !DeathDiagnosed — обратная гонка: процесс УЖЕ умер, Exited опередил
                            // таймаут и HandleProcessExitedAsync выставил маркер + свою ошибку; без гейта
                            // здесь прилетело бы второе «Модель не отвечает» (3.2).
                            CorrTrace($"watchdog-timeout({timeout.TotalMinutes:0}min)", Info.Id, run);
                            run.DeathDiagnosed = true;
                            await _onMessage(new ErrorMessage(
                                $"Модель не отвечает более {timeout.TotalMinutes:0} мин — ход прерван"));
                        }
                        else if (run.HasPendingBg)
                            Console.Error.WriteLine(
                                $"[ClaudeSession] Фоновые агенты не завершились за {_bgLingerTimeout.TotalMinutes:0} мин тишины — завершаем процесс");
                        // Иначе: result отдан, фоновых задач нет — процесс держат плагинные
                        // хуки/мосты (наблюдалось с oh-my-claudecode), гасим молча
                        _launcher.Kill(run.Process, run.LaunchTurnId);
                        // Добираем висящее чтение: kill закрыл stdout → оно завершится (null/ошибка),
                        // без await остался бы unobserved-таск
                        try { await pendingRead; } catch { /* пайп закрыт убийством — ожидаемо */ }
                        break;
                    }
                    delayCts.Cancel(); // чтение выиграло — гасим таймер, иначе на активном стриме
                                       // копились бы тысячи висящих Task.Delay
                    line = await pendingRead;
                    pendingRead = null; // следующей итерации нужно новое чтение
                }

                if (line is null) break; // stdout закрыт — процесс завершился
                // Первый байт stdout спавненного процесса — факт его речи: до разбора строки и
                // состояния прогона (пустая строка — тоже байт). Same-process хода без спавна
                // не меряется — гейт внутри NoteFirstByte.
                NoteFirstByte();
                // Прогон уже финализирован по смерти процесса (EOF не пришёл — stdout держат его
                // потомки): выдача мёртвого прогона в ленту не нужна, ход давно завершён
                if (Volatile.Read(ref run.FinalizeGate) == 1) break;
                if (string.IsNullOrWhiteSpace(line)) continue;
                await ProcessLineAsync(run, line);
            }
        }
        catch (OperationCanceledException) { /* отмена сессии — штатно */ }
        catch (Exception ex)
        {
            // Полный стек — иначе не видно, ГДЕ упал разбор (напр. небезопасное чтение числа
            // из stream-json стороннего провайдера). Message в одиночку тут бесполезен.
            Console.Error.WriteLine($"[ClaudeSession] Цикл чтения прогона упал (session={Info.Id} cli={Info.ClaudeSessionId ?? "-"}): {ex}");
            // Активный ход из-за краха цикла не дождётся result — без явной ошибки клиенту
            // UI навсегда завис бы на «Размышление…» (ExitedMessage из finally не гасит плашку
            // размышления). Шлём ошибку, чтобы ход честно завершился. DeathDiagnosed — ДО сообщения:
            // finally убьёт процесс → Exited → HandleProcessExitedAsync, и по флагу не пришлёт дубль
            // ErrorMessage (текст краха цикла здесь точнее, чем «процесс завершился»).
            if (!run.TurnDone)
            {
                run.DeathDiagnosed = true;
                TurnTelemetry.RecordError(Info.Provider, "process_exit");
                try { await _onMessage(new ErrorMessage("Ход прерван из-за ошибки обработки ответа модели")); }
                catch { /* сообщение клиенту best-effort */ }
            }
        }
        finally { await FinalizeRunAsync(run); }
    }

    // Допустимая тишина stdout по состоянию прогона. Активный ход — щедрый IdleTimeout (60 мин):
    // при активном ходе молчание stdout почти всегда легитимно (CLI выполняет инструмент/субагента,
    // ждёт ответа пользователя, сжимает контекст, медленно генерирует или ретраит провайдера) —
    // короткий таймаут по любому из этих состояний ложно рубил бы ход, а надёжно отличить их от
    // обрыва по одному таймауту нельзя. Реальный обрыв провайдера отлавливается иначе: если CLI
    // сам завершится/упадёт — это увидит цикл чтения (result/EOF/исключение → ErrorMessage
    // клиенту), а IdleTimeout — лишь крайняя защита от вечно висящего процесса.
    // Доживание с фоновыми агентами — потолок BgLingerTimeout; иначе — короткий грейс выхода CLI.
    private TimeSpan WatchdogFor(CliRun run) =>
        ResolveWatchdog(run.TurnDone, run.ContinuationActive, run.HasPendingBg, run.StdinClosed,
            run.PromptSuggestionsActive, _bgLingerTimeout);

    // Чистое отображение состояния прогона → допустимой тишины stdout. Вынесено из WatchdogFor
    // ради прямого тестирования веток. Активный ход ИЛИ ход-продолжение CLI (ответ на
    // task_notification) — щедрый IdleTimeout: продолжение это полноценный агентный ход, и его
    // долгие инструменты (npx tsc, dotnet build) не должны гибнуть по короткому грейсу молчания.
    // result без фоновых задач, но stdin ещё открыт — окно старта продолжения (ContinuationStartGrace).
    internal static TimeSpan ResolveWatchdog(
        bool turnDone, bool continuationActive, bool hasPendingBg, bool stdinClosed,
        bool promptSuggestions, TimeSpan bgLinger) =>
        !turnDone || continuationActive ? IdleTimeout
        : hasPendingBg ? bgLinger
        : !stdinClosed ? DefaultContinuationStartGrace
        : promptSuggestions ? PromptSuggestionExitGrace
        : ResultExitGrace;

    // Финализация прогона: единственная точка уборки после смерти процесса
    private async Task FinalizeRunAsync(CliRun run)
    {
        // Прогон уже финализирован другим путём (см. FinalizeGate) — второй проход послал бы
        // дубль ExitedMessage и подчистил чужие ресурсы нового прогона
        if (Interlocked.Exchange(ref run.FinalizeGate, 1) == 1) return;
        // Токен шлюза живёт ровно столько, сколько процесс (TurnTokenLifetime.Process)
        if (run.GatewayTurnId is { } gatewayTurnId) _serverGateway?.End(gatewayTurnId);
        CloseStdin(run);
        // Всегда убиваем процесс. На Windows дочерние node-процессы MCP-серверов
        // НЕ завершаются автоматически при выходе родителя — без явного Kill с
        // entireProcessTree они остаются сиротами и копятся сутками, съедая память.
        // На POSIX Kill уже мёртвого процесса — no-op (ловим внутри метода).
        //
        // Этот блок — ГОРЯЧИЙ путь: FinalizeRunAsync зовётся на каждом завершении хода, и
        // исключения на Kill/HasExited/WaitForExitAsync/Dispose вылетают, когда процесс уже
        // мёртв (CLI завершился первым — штатная ситуация same-process). Те же четыре типа,
        // что в DisposeAsync (7792a003): InvalidOperationException/Win32Exception/COMException/
        // ObjectDisposedException. Глотать ВСЁ нельзя — логические баги должны всплывать;
        // провал — одна строка в Console.Error.
        int? exitCode = null;
        Process? readerAliveProcess = null;
        Task? readerAliveTask = null;
        try
        {
            _launcher.Kill(run.Process, run.LaunchTurnId);
            if (!run.Process.HasExited)
            {
                // Ограниченное ожидание завершения — Kill() асинхронен на некоторых ОС
                using var exitCts = new CancellationTokenSource(TimeSpan.FromSeconds(10));
                try { await run.Process.WaitForExitAsync(exitCts.Token); }
                catch (OperationCanceledException) { } // 10 с истекло — идём дальше
            }
            // Смерть процесса была безмолвной — exit-code недоставало для диагностики причины
            // (штатный выход CLI по result vs крах). Сохраняем до Dispose: при активной смерти
            // хода ниже он попадёт в лог, чтобы различить «процесс сам вышел» и «упал по ошибке».
            // stderr к этому моменту уже в логе — он перехватывается построчно через
            // ErrorDataReceived (см. RunTurnAsync), а не копится здесь.
            try { if (run.Process.HasExited) exitCode = run.Process.ExitCode; }
            catch (Exception) { /* ExitCode бросает, если процесс ещё не вышел или не задан код */ }
            // Dispose закрывает потоки процесса, поэтому он ЗАПРЕЩЁН, пока в stdout висит чтение:
            // закрытие потока под активным ReadLineAsync — неподдерживаемая гонка (наблюдалось
            // зависание тестового хоста целиком). Ридер ещё жив — вешаем Dispose на его завершение.
            // Запоминаем хвостовик в finally — иначе после гонки на HasExited/WaitForExitAsync
            // диспозил бы уже освобождённый объект и хендл тек бы до GC.
            if (run.ReaderTask is { IsCompleted: false } liveReader)
            {
                readerAliveProcess = run.Process;
                readerAliveTask = liveReader;
            }
            else
            {
                try { run.Process.Dispose(); }
                catch (Exception ex) when (ex is InvalidOperationException
                    or System.ComponentModel.Win32Exception
                    or System.Runtime.InteropServices.COMException
                    or ObjectDisposedException)
                {
                    Console.Error.WriteLine($"[ClaudeSession] FinalizeRunAsync: Dispose процесса упал на гонке состояния (session {Info.Id}, ex={ex.GetType().Name}: {ex.Message})");
                }
            }
        }
        catch (Exception ex) when (ex is InvalidOperationException
            or System.ComponentModel.Win32Exception
            or System.Runtime.InteropServices.COMException
            or ObjectDisposedException)
        {
            Console.Error.WriteLine($"[ClaudeSession] FinalizeRunAsync: уборка процесса упала на гонке состояния (session {Info.Id}, ex={ex.GetType().Name}: {ex.Message})");
        }
        finally
        {
            // Хвостовик к Dispose через ContinueWith — регистрируем ПОСЛЕ блока try, чтобы
            // при гонке состояния (процесс уже мёртв, объект освобождён) пропустить хвостовик,
            // а не навешивать его на уже закрытый процесс
            if (readerAliveTask is not null && readerAliveProcess is not null)
            {
                var processToDispose = readerAliveProcess;
                _ = readerAliveTask.ContinueWith(
                    _ =>
                    {
                        try { processToDispose.Dispose(); }
                        catch (Exception ex) when (ex is InvalidOperationException
                            or System.ComponentModel.Win32Exception
                            or System.Runtime.InteropServices.COMException
                            or ObjectDisposedException)
                        {
                            Console.Error.WriteLine($"[ClaudeSession] FinalizeRunAsync: хвостовик Dispose упал на гонке состояния (session {Info.Id}, ex={ex.GetType().Name}: {ex.Message})");
                        }
                    },
                    CancellationToken.None, TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
            }
        }
        if (ReferenceEquals(_currentProcess, run.Process)) _currentProcess = null;
        // Прогон всё ещё «текущий»? Если его уже заместил новый (несовместимый ход убил
        // старый, финализация опоздала) — общие пер-сессионные ресурсы (file watcher,
        // сабагент-ватчер, tailer) принадлежат новому ходу, их не трогаем
        var wasCurrent = ReferenceEquals(Interlocked.CompareExchange(ref _run, null, run), run);

        if (run.TurnMcpPath != null)
            try { File.Delete(run.TurnMcpPath); }
            catch (Exception ex)
            {
                // В temp-конфиге сервисный токен — важно знать, если он не удалился
                Console.Error.WriteLine($"[ClaudeSession] Не удалось удалить temp MCP-конфиг {run.TurnMcpPath}: {ex.Message}");
            }

        if (run.TurnAgentsPath != null)
            try { File.Delete(run.TurnAgentsPath); }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"[ClaudeSession] Не удалось удалить temp файл --agents {run.TurnAgentsPath}: {ex.Message}");
            }

        if (run.TurnPromptPath != null)
            try { File.Delete(run.TurnPromptPath); }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"[ClaudeSession] Не удалось удалить temp файл промпта {run.TurnPromptPath}: {ex.Message}");
            }

        // Процесс мёртв, но Workflow-агенты — независимые процессы и не обязаны погибнуть
        // вместе с ним (см. NoteOwnerProcessGone) — недобитые ватчеры ЭТОГО прогона получают
        // короткое окно доказать, что работа жива, вместо немедленного «прерван» (Interrupt
        // мог успеть раньше — повторный вызов idempotent). Чужие (нового прогона при
        // опоздавшей финализации замещённого) не трогаем — их workflow живы.
        List<WorkflowWatcher> lingeringWatchers;
        lock (_workflowWatchers)
            lingeringWatchers = _workflowWatchers
                .Where(w => !w.IsDisposed && (w.Owner is null || ReferenceEquals(w.Owner, run)))
                .ToList();
        foreach (var w in lingeringWatchers) w.NoteOwnerProcessGone();
        lock (_workflowWatchers) _workflowWatchers.RemoveAll(w => w.IsDisposed);

        if (wasCurrent)
        {
            _fileWatcher.Stop();
            // Дочитываем хвосты транскриптов сабагентов и останавливаем ватчеры прогона
            if (_subagentWatcher is not null)
            {
                // Ход убит пользовательским прерыванием: класс «убит прерыванием» отдельно
                // виден в паспорте (FinishedBy == "interrupted") — иначе неотличимо от обычной
                // смерти прогона (run_end) и маскирует настоящий класс обрыва.
                if (_interruptedByUser) _subagentWatcher.MarkRunInterrupted();
                await _subagentWatcher.DrainAsync();
                _subagentWatcher.Dispose();
                _subagentWatcher = null;
            }
            _transcriptTailer?.Dispose();
            _transcriptTailer = null;
        }

        // Смерть прогона — конец эпизода уточнения: непрощённые id закрываются Unproven ОДИН
        // раз (вердикт без tail), сигналы эха больше ничего не решают. При уже вынесенном
        // вердикте (tail или таймер окна) реестр пуст — метод выходит no-op, второго вердикта нет.
        await TryCompleteSteerDeliveryAsync(run, tailRoot: null);
        _steerEchoSeen.Clear();

        // Фоновые задачи, не успевшие завершиться, умерли вместе с процессом —
        // закрываем их карточки, иначе UI ждал бы «ответ готовится» вечно
        List<string> orphanedTools;
        lock (run.PendingBg)
        {
            orphanedTools = run.PendingBg.Values.Where(v => !string.IsNullOrEmpty(v))
                .Concat(run.UnknownBgToolUses).Distinct().ToList();
            run.PendingBg.Clear();
            run.UnknownBgToolUses.Clear();
        }
        run.PendingBgUnknown = false;
        // Процесс умер — фона у чата больше нет. Публикуем ДО закрытия карточек: список
        // чатов гасит свечение сразу, не дожидаясь рассылки bg_agent_done по каждой карточке
        PublishBgPresence(run);
        // drainSubagent: false — _subagentWatcher либо уже продренирован и обнулён выше
        // (wasCurrent), либо принадлежит НОВОМУ прогону, заместившему этот (!wasCurrent):
        // дренировать чужой поток здесь было бы порчей его состояния.
        if (orphanedTools.Count > 0)
            await CompleteBgTasksAsync(orphanedTools, aborted: true, drainSubagent: false);

        // Ход, ждущий result, его уже не дождётся — процесс умер. Активен ли был ход (ждуresult)
        // в момент смерти — фиксируем ДО смены TurnDone: по этому признаку отличаем смерть
        // same-process хода до первого события (гонка TOCTOU) от штатного выхода между ходами/после result.
        var activeTurnDied = !run.TurnDone;
        run.TurnDone = true;

        // Same-process ход умер, не получив ни одного события после submit: успешная запись в
        // stdin успела, но CLI уже завершался (фоновые агенты кончились) — внутренняя гонка
        // процесса, а не ошибка доставки провайдера. Наружу ExitedMessage не идёт, RunTurnAsync
        // перезапустит ход новым процессом на той же паре (DiedEmpty). Этим ОТЛИЧАЕТСЯ от обрыва
        // посреди хода (TurnGotEvent=true) — тот легитимный Unreachable уходит наружу как раньше.
        //
        // ПОРЯДОК КРИТИЧЕН: выставление DiedEmpty/SuppressExited — СТРОГО ДО TurnTcs.TrySetResult.
        // TrySetResult будит ждущий same-process путь (NewTcs = RunContinuationsAsynchronously),
        // и в продолжение по happens-before видно ТОЛЬКО то, что сделано до TrySetResult. Поставь
        // флаги после — ждущий прочтёт DiedEmpty=false (хода как будто нет), а SuppressExited уже
        // подавил ExitedMessage → ни result, ни exited, ни ретрая: сессия навсегда залипает в
        // Working (тот же класс бага, что и реанимация зависших чатов). Решение — чистая ф-я (тест).

        // P30: прогон в этом окне ждёт control_response (permission / AskUserQuestion / план).
        // Даже same-process-ретрай тут ошибочен — ответа нет и не будет, карточка в ленте зависнет
        // до таймаута. Передаём гард в HandleProcessExitedAsync: он шлёт ErrorMessage и снимает
        // ожидание, оставляя нас с честным обрывом вместо ложного ретрая.
        // P31: читаем фиксацию на прогоне (ResolvePendingControlAtDeath), а не живые словари —
        // при порядке «Exited первым» HandleProcessExitedAsync уже очистил их, и без фиксации
        // мы бы увидели false и молча ретраили ход (дубль ошибки).
        var pendingControlResponse = ResolvePendingControlAtDeath(run);
        if (ShouldRetryEmptyExit(activeTurnDied, run.RetryOnEmptyExit, run.TurnGotEvent, run.ReuseSubmit)
            && !pendingControlResponse)
        {
            run.DiedEmpty = true;
            run.SuppressExited = true;
            // Диагностика причины смерти (раньше была безмолвной): что убило процесс — штатный
            // выход по result (exit=0), крах CLI (ненулевой код) или обречённость reuse-окна.
            // reuse=true — гонка same-process (фильтр SkipResults неприменим), это ожидаемо.
            Console.WriteLine(
                $"[ClaudeSession] Same-process ход умер без result — перезапуск новым процессом на той же паре " +
                $"(session={Info.Id} cli={Info.ClaudeSessionId ?? "-"} reuse={run.ReuseSubmit} gotEvent={run.TurnGotEvent} exit={exitCode?.ToString() ?? "?"})");
        }
        else if (activeTurnDied)
        {
            // Активный ход умер, но DiedEmpty-ретрай не сработал (обрыв посреди хода с реальной
            // выдачей — TurnGotEvent=true, либо новый процесс — сбой старта): смерть уйдёт наружу
            // как ProcessGone/Unreachable. Фиксируем причину для разбора ложных подмен — но только
            // если это не сделал HandleProcessExitedAsync (он реагирует на событие Exited и обычно
            // опережает финализацию; fallback здесь — для гонки, когда EOF пришёл раньше callback'а).
            if (!run.DeathDiagnosed)
            {
                run.DeathDiagnosed = true;
                Console.Error.WriteLine(
                    $"[ClaudeSession] Прогон умер при активном ходе (session={Info.Id} cli={Info.ClaudeSessionId ?? "-"} gotEvent={run.TurnGotEvent} reuse={run.ReuseSubmit} retryOnEmpty={run.RetryOnEmptyExit} exit={exitCode?.ToString() ?? "?"})");
                // EOF-путь (stdout закрылся раньше события ОС Exited) обязан сам донести ошибку
                // до клиента: после DeathDiagnosed HandleProcessExitedAsync молча выйдет, и без
                // ErrorMessage здесь ход закончился бы «никак» — тишина в ленте при живом статусе
                // Working (инцидент 15.08.2026). Тот же текст и гейты, что там: ход убит
                // пользователем — не дублируем его маркер остановки.
                if (!_interruptedByUser)
                {
                    // P30: pending control_response завис бы карточкой до 60-минутного таймаута
                    if (pendingControlResponse) CancelPendingControlResponses();
                    // Дренаж stderr: хвост может быть ещё не дописан асинхронным ErrorDataReceived
                    await WaitForStderrDrainAsync(run);
                    try { await _onMessage(ProcessDeathMessage(pendingControlResponse, exitCode, _disposing, run.StderrTail, run.TurnGotEvent)); }
                    catch (Exception ex) { Console.Error.WriteLine($"[ClaudeSession] ErrorMessage о смерти хода не отправлен: {ex.Message}"); }
                }
            }
            // P31: при порядке «EOF первым» (AskUserQuestion/ExitPlanMode — ридер не блокируется
            // permission-waiter'ом) этот путь отрабатывает раньше HandleProcessExitedAsync, который
            // затем выходит по DeathDiagnosed, не доходя до CancelPendingControlResponses. Чистим
            // pending здесь же — иначе _pendingQuestions/_pendingPlans (без таймаута, в отличие от
            // permission-waiter'ов) залипали бы в сессии навсегда. При порядке «Exited первым»
            // словари уже пусты — повторная очистка no-op.
            if (pendingControlResponse) CancelPendingControlResponses();
        }

        // Резолвим TurnTcs ПОСЛЕ выставления флагов ретрая: будим ждущий same-process путь,
        // к этому моменту DiedEmpty/SuppressExited уже стоят и гарантированно видны продолжению.
        run.TurnTcs.TrySetResult();

        // Статусом владеет SessionManager: Finished/Active он выставит по ExitedMessage.
        // Пустая смерть same-process хода наружу не идёт (SuppressExited выше) — её поглотит ретрай.
        if (!run.SuppressExited)
            await _onMessage(new ExitedMessage(Interlocked.Read(ref run.LastTurnSeq)));
    }

    // exit 137 = 128 + SIGKILL: процесс убит сигналом, а не упал сам. Два источника: oom-kill
    // ОС (systemd-oomd / cgroup) — модель ни при чём, и СВОЙ Kill из DisposeAsync (остановка
    // сервера, реанимация чата, замена адаптера) — сервер убил процесс сам. «Стоп» пользователя
    // гасится раньше _interruptedByUser, но свой Kill из DisposeAsync ДОХОДИТ досюда — отличает
    // его флаг _disposing в ProcessDeathMessage (отдельный текст и маркер [Process:stopped-by-server],
    // а не [Process:killed]).
    private const int SigKillExitCode = 137;
    // Потолок хвоста stderr (символы): достаточно для «file not found» и прочих кратких причин
    // краха, а рост на длинном stderr ограничен. Сбрасывается per-turn в TrySubmitTurn.
    private const int StderrTailMax = 2000;

    // Ошибка обрыва активного хода по смерти процесса. Гибель от сигнала несёт маркер в Details
    // (классификатор фолбэка работает с сырым текстом): фолбэк такой ход не подменяет, модель не меняется.
    // internal для тестов (InternalsVisibleTo): две ветки — свой Kill из DisposeAsync (disposing=true,
    // новый текст без маркера) и настоящий oom-kill (disposing=false, ProcessKilled + маркер) —
    // проверяются напрямую, без жизненного цикла процесса.
    internal static ErrorMessage ProcessDeathMessage(bool pendingControlResponse, int? exitCode, bool disposing, string? stderrTail = null, bool turnGotEvent = false)
    {
        if (pendingControlResponse)
            return new ErrorMessage("Процесс модели завершился во время ожидания разрешения — ход прерван");
        if (exitCode == SigKillExitCode)
        {
            // Свой Kill (DisposeAsync: остановка сервера / реанимация чата) — НЕ oom-kill, поэтому
            // текст не должен говорить «не хватило памяти». Маркер [Process:stopped-by-server] (не
            // [Process:killed]): классификатор даёт None, фолбэк не подменяет модель, ход
            // завершается честной ошибкой.
            if (disposing)
                return new ErrorMessage(TurnFailureText.ProcessStoppedByServer,
                    Details: $"{TurnErrorClassifier.ProcessStoppedByServerMarker} процесс агента остановлен сервером (перезапуск или восстановление чата)");
            return new ErrorMessage(TurnFailureText.ProcessKilled,
                Details: $"{TurnErrorClassifier.ProcessKilledMarker} процесс CLI убит сигналом (exit={exitCode})");
        }
        // Файл аргумента CLI не найден на старте (exit=1 до первого события): per-run файл --agents /
        // --mcp-config пропал между записью и запуском. Локальная гонка, не провайдер: маркер
        // LocalFileMissingMarker в Details → классификатор LocalFileMissing (повтор той же пары +
        // честная ошибка), а не Unreachable (смена подписки). Сырой stderr остаётся после маркера —
        // человек видит его в «Подробностях».
        //
        // Маркер ставим ТОЛЬКО если ход не получил ни одного события (turnGotEvent=false): тогда
        // «Ход не стартовал…» (TurnFailureText.LocalFileMissing) правдив. Поздняя смерть посреди
        // хода (turnGotEvent=true) с посторонним «file not found» в stderr — легитимный обрыв,
        // остаётся Unreachable: текст «ход не стартовал» на уже начавшемся ходе лгал бы.
        if (!turnGotEvent
            && stderrTail is not null
            && stderrTail.Contains("file not found", StringComparison.OrdinalIgnoreCase))
            return new ErrorMessage(
                "Процесс модели завершился во время хода — ответ не был получен",
                Details: $"{TurnErrorClassifier.LocalFileMissingMarker} {stderrTail}");
        // Транскрипт resume не найден (exit≠0, stderr несёт канонический маркер CLI
        // «No conversation found with session ID»): смена пары «модель × подписка» не лечит —
        // --resume идёт тем же отсутствующим файлом, цепочка крутилась бы впустую (инцидент
        // 21.11: 5 попыток за 12 с в чатах отключённой подписки). Сырой stderr уходит в
        // Details: классификатор даёт ResumeTranscriptMissing (без фолбэка), человек читает
        // TurnFailureText.ResumeTranscriptMissing.
        //
        // БЕЗ гейта turnGotEvent (ревью 21.11): маркер канонический — CLI пишет его только
        // про --resume, поэтому ResumeTranscriptMissing верен при любом состоянии хода. А сам
        // флаг ненадёжен как «ход стартовал»: CLI выдаёт system/hook-события раньше проверки
        // --resume, и в инциденте все 5 попыток имели gotEvent=True — гейт прятал маркер из
        // Details, классификатор уходил в Unreachable и гонял цепочку.
        if (stderrTail is not null
            && stderrTail.Contains(TurnFailureText.NoConversationMarker, StringComparison.OrdinalIgnoreCase))
            return new ErrorMessage(
                "Процесс модели завершился во время хода — ответ не был получен",
                Details: stderrTail);
        return new ErrorMessage("Процесс модели завершился во время хода — ответ не был получен");
    }

    // Дренаж stderr перед чтением хвоста (ProcessDeathMessage). ErrorDataReceived доставляет
    // строки stderr асинхронно на фоне: к моменту Exited/EOF хвост (run.StderrTail) может быть
    // ещё не дописан, и маркер «file not found» терялся бы вероятностно. Ждём, пока stderr «замер»
    // (нет новых строк grace-мс), с жёстким потолком: маркер не теряется, но и вечного ожидания
    // не надо. Штатный случай (stderr пуст или давно дописан) выходит сразу.
    private async Task WaitForStderrDrainAsync(CliRun run)
    {
        const int GraceMs = 50;
        const int HardCapMs = 300;
        var deadline = Environment.TickCount64 + HardCapMs;
        while (Environment.TickCount64 < deadline)
        {
            var last = run.LastStderrTick;
            if (last == 0 || Environment.TickCount64 - last >= GraceMs) break;
            await Task.Delay(15);
        }
    }

    // Смерть процесса CLI по событию ОС (Exited). До фикса P27 смерть детектировалась только по
    // закрытию stdout, но дочерние node-процессы MCP-серверов наследуют хэндл pipe и могут держать
    // его часами: ReadLineAsync не возвращал EOF, FinalizeRunAsync не стартовала — маркера гибели
    // в логе не было, ErrorMessage клиенту не шёл, и чат зависал в «Claude ждёт ответа» (ожидание)
    // до watchdog-таймаута (десятки минут). Exited срабатывает по факту ОС — независимо от pipe.
    //
    // Что делает: залогирует маркер с причиной (exit-code + контекст), Kill'ом дерева закрывает
    // унаследованные хэндлы (это разблокирует ReadLineAsync → FinalizeRunAsync выставит флаги
    // ретрая/ExitedMessage штатно) и при обрыве активного хода шлёт ErrorMessage (UI видит ошибку,
    // не вечное ожидание). Гонка same-process без события (DiedEmpty-ретрай) наружу не вылазит —
    // её поглотит перезапуск новым процессом, ErrorMessage не нужен.
    private async Task HandleProcessExitedAsync(CliRun run)
    {
        // Прогон уже заместительён новым (несовместимый ход убил старый — SuppressExited):
        // смерть Expected, её не эскалируем.
        if (!ReferenceEquals(_run, run)) return;
        // Только один путь (Exited / EOF-финализация / watchdog) отмечает гибель и шлёт ошибку.
        if (run.DeathDiagnosed) return;
        run.DeathDiagnosed = true;

        int? exitCode = null;
        try { if (run.Process.HasExited) exitCode = run.Process.ExitCode; }
        catch (Exception) { /* процесс уже Dispose'нут в гонке с финализацией — код недоступен */ }

        var activeTurn = !run.TurnDone;
        // P30: прогон ждёт control_response — shouldRetryEmptyExit даст true (gotEvent=true,
        // reuse=true), но ретрай тут нелеп: control_response не пошлётся, карточка в ленте зависнет.
        // Форсируем willRetry=false и шлём понятную ошибку ниже.
        // P31: фиксируем pending на прогоне (ResolvePendingControlAtDeath) — тогда FinalizeRunAsync,
        // вызванный после CancelPendingControlResponses ниже, прочитает true и не ретраил ход (дубль).
        var pendingControlResponse = ResolvePendingControlAtDeath(run);
        var willRetry = activeTurn
            && !pendingControlResponse
            && ShouldRetryEmptyExit(activeTurn, run.RetryOnEmptyExit, run.TurnGotEvent, run.ReuseSubmit);

        Console.Error.WriteLine(
            $"[ClaudeSession] Процесс CLI завершился (session={Info.Id} cli={Info.ClaudeSessionId ?? "-"} exit={exitCode?.ToString() ?? "?"} " +
            $"activeTurn={activeTurn} gotEvent={run.TurnGotEvent} reuse={run.ReuseSubmit} " +
            $"retryOnEmpty={run.RetryOnEmptyExit} retry={willRetry} " +
            $"pendingControlResponse={pendingControlResponse} interruptedByUser={_interruptedByUser} " +
            $"turnSeq={Interlocked.Read(ref run.LastTurnSeq)})");

        // Финализация прогона не должна зависеть от EOF в stdout — его может не быть вовсе
        // (осиротевшие потомки держат write-end). Страхуем независимо от активности хода:
        // уборка temp-конфига с сервисным токеном и закрытие карточек фоновых задач нужны и при
        // смерти между ходами. Гейт однократности внутри — штатный EOF по-прежнему выигрывает.
        _ = FinalizeAfterEofGraceAsync(run);

        if (!activeTurn) return;

        // Обрыв активного хода без ретрая: клиент обязан видеть ошибку, иначе гибель процесса
        // выглядит как штатное ожидание ввода (P27). Ретраемая same-process смерть сюда не идёт.
        // Шлём ДО Kill дерева и с await: Kill закрывает дочерние stdout-pipe → разблокируется ридер
        // → FinalizeRunAsync пошлёт ExitedMessage. Без await (или после Kill) гонка ставила бы ошибку
        // в ленту ПОСЛЕ терминала хода (3.4). Шаблон await _onMessage(ErrorMessage) — как в watchdog.
        // Исключение — ход убит пользователем (кнопка «Стоп» / прерывание ради очереди): смерть
        // ожидаемая, фронт уже поставил маркер «Ход остановлен пользователем», и красная плашка
        // рядом с ним лжёт. Pending control при этом чистит сам Interrupt.
        if (!willRetry && !_interruptedByUser)
        {
            // Дренаж stderr: хвост может быть ещё не дописан асинхронным ErrorDataReceived
            await WaitForStderrDrainAsync(run);
            var message = ProcessDeathMessage(pendingControlResponse, exitCode, _disposing, run.StderrTail, run.TurnGotEvent);
            // Отменяем ожидающие control_response: иначе DecidePermissionAsync держит граф до
            // 60-минутного таймаута, карточка в ленте «Claude ждёт ответа» зависает навсегда (P30).
            if (pendingControlResponse) CancelPendingControlResponses();
            try { await _onMessage(message); }
            catch (Exception ex) { Console.Error.WriteLine($"[ClaudeSession] ErrorMessage о смерти хода не отправлен: {ex.Message}"); }
        }

        // Kill дерева: даже мёртвый родитель может оставить потомков-node, держащих stdout-pipe;
        // без этого висящее ReadLineAsync не вернётся и финализация не стартует.
        try { _launcher.Kill(run.Process, run.LaunchTurnId); }
        catch (Exception ex) { Console.Error.WriteLine($"[ClaudeSession] Kill прогона при смерти не удался: {ex.Message}"); }
    }

    // Страховка от прогона, который некому финализировать: Kill дерева не достаёт потомков,
    // осиротевших к моменту вызова, — унаследованный stdout остаётся открытым, EOF не приходит
    // и finally цикла чтения (единственная штатная точка финализации) не отрабатывает вовсе.
    // Ждём штатный EOF грейс, затем финализируем сами. Ридер при этом НЕ трогаем: он либо
    // выйдет позже сам, либо останется висеть до конца сессии — терминалу хода он больше не нужен.
    private async Task FinalizeAfterEofGraceAsync(CliRun run)
    {
        try
        {
            if (run.ReaderTask is { } reader)
            {
                try { await reader.WaitAsync(ReaderEofGrace, CancellationToken.None); return; }
                catch (TimeoutException) { /* EOF не пришёл — финализируем ниже */ }
                catch { return; } // ридер упал сам — его finally уже финализирует прогон
            }
            if (Volatile.Read(ref run.FinalizeGate) == 1) return;
            Console.Error.WriteLine(
                $"[ClaudeSession] stdout мёртвого прогона держат его потомки — финализируем без EOF " +
                $"(session={Info.Id} cli={Info.ClaudeSessionId ?? "-"})");
            await FinalizeRunAsync(run);
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[ClaudeSession] Финализация прогона без EOF не удалась: {ex}");
        }
    }

    /// <summary>
    /// Записать снимок промпта хода и сообщить клиенту его id (кнопка «какой промпт ушёл»).
    /// applied=false — ход доигрывается в живом процессе: собранный сейчас промпт модели НЕ
    /// уходил, она работает с промптом старта прогона (inheritedFromId).
    /// Публикация через шину events → подписчик PromptSnapshotStore; сбой подписчика
    /// шиной гасится и в ход не уходит (снимок — диагностика). id генерируем ЗДЕСЬ
    /// (общий счётчик с PromptSnapshotStore.NewPublicId — без коллизий) и кладём в
    /// payload — иначе UI-кнопка «какой промпт ушёл» остаётся без id (шина — Notification,
    /// возврата не даёт). PromptSnapshotMessage отправляется через _onMessage параллельно
    /// с шиной: та же пара «id + applied + inheritedFromId» живёт в двух каналах, но это
    /// шинный контракт: UI-нотификация остаётся прежней (ServerMessage/OnMessage, по
    /// CLAUDE.md шина в UI не ходит).
    /// Возвращает id снимка либо null (снимки не ведутся / запись не удалась).
    /// </summary>
    private string? PublishPromptSnapshot(IReadOnlyList<PromptSectionDto> sections,
        IReadOnlyList<string> args, IReadOnlyList<string> mcpServerNames,
        bool applied, string? inheritedFromId,
        // Секции, удалённые TurnPromptAssembler.ApplyBudget. Пробрасываем в черновик
        // снимка как TruncatedSections — поле контракта, рендерится блоком «Промпт не влез…»
        // в PromptSnapshotDialog.tsx (задача dc641949).
        // null/пусто → обычный ход, поля в снимке не будет.
        IReadOnlyList<PromptSectionDto>? truncated = null)
    {
        // Промпт готов — конец фазы сборки (замер не зависит от шины событий)
        Volatile.Write(ref _turnPromptAssemblyMs, ElapsedMs(Volatile.Read(ref _turnStartTs)));
        if (_events is null) return null;

        // id генерируем ДО шины: UI-кнопке нужен синхронный id, а Notification через
        // шину его не вернёт. Счётчик общий с PromptSnapshotStore — id не конфликтует.
        var id = SnapshotIdGenerator.NewPublicId();
        // Черновик нужен подписчику: собираем до шины, чтобы не зависеть от формы его файлов.
        var draft = new PromptSnapshotDraft(
            applied, inheritedFromId, sections, MaskArgs(args), mcpServerNames,
            EffectiveModel, Info.Mode.ToWireToken(), BuildCliLayerFiles(),
            TruncatedSections: truncated);
        // PublishAsync не бросает, но для понятного журнала под try.
        try
        {
            _ = _events.PublishAsync(new PromptAssembled(
                Turn: CurrentTurnContext(),
                Prompt: string.Empty,
                SectionKeys: [],
                Snapshot: new PromptSnapshotPayload(
                    PromptSnapshotPhase.Draft, Draft: draft, SnapshotId: id)));
        }
        catch (Exception ex)
        {
            // Снимок диагностический — его сбой не имеет права ронять ход
            Console.Error.WriteLine($"[ClaudeSession] Снимок промпта не опубликован: {ex.Message}");
        }

        _currentSnapshotId = id;
        // UI-нотификация по прежнему контракту: ServerMessage/OnMessage, в обход шины.
        // Шинный контракт запрещает событиям идти в UI — см. CLAUDE.md, раздел MCP-серверы.
        _ = _onMessage(new PromptSnapshotMessage(id, applied, inheritedFromId));
        return id;
    }

    // Текущий TurnContext шины — единая точка склейки ClaudeSession с подписчиками:
    // SessionId/OwnerId/ProjectId берём из сессии, TurnSeq — счётчик ходов прогона,
    // AgentDepth пока 0 (этап 0: глубина делегирования не прокинута на шину).
    private Turn.TurnContext CurrentTurnContext() =>
        new(Info.Id, _turnOwnerId, (int)Interlocked.Read(ref _turnSeq),
            AgentDepth: 0, ProjectId: Info.ProjectId);

    /// <summary>
    /// Файловая часть слоя CLI: оба CLAUDE.md с раскрытыми импортами, каталог скиллов и вес
    /// истории, которую подтянет --resume. Всё резолвится по окружению ЭТОГО хода (рабочая
    /// папка чата, профиль CLI), а не по «вообще машине» — иначе показали бы то, чего CLI
    /// не видел. Состав инструментов сюда не входит: он приходит позже, из system/init.
    /// </summary>
    private CliLayerDto BuildCliLayerFiles() => BuildCliLayerFilesInternal();

    // Тестовый дублёр BuildCliLayerFiles — вынесен internal, чтобы мутация гейта
    // (`if (_lastBareModeApplied)` ↔ `if (!_lastBareModeApplied)`) ловилась
    // прямым ассертом на секции снимка. Не часть публичного API.
    internal CliLayerDto BuildCliLayerFilesForTest() => BuildCliLayerFilesInternal();

    private CliLayerDto BuildCliLayerFilesInternal()
    {
        var files = new List<PromptSectionDto>();
        // BareMode отключает автозагрузку CLAUDE.md — кладём в снимок короткое пояснение
        // вместо двух полных CLAUDE.md, иначе пользователю показывают то, чего CLI не видел.
        // Решаем по ФАКТУ (BuildBareModeArgs вернул пустой список или файл не найден →
        // _lastBareModeApplied=false → показываем обычный режим). Иначе при деградации
        // снимок врёт: пометка «bare» видна, а CLI получил полную CLAUDE.md (см. ревью
        // 2026-09-05, Medium-находка «снимок промпта врёт»).
        if (_lastBareModeApplied)
        {
            files.Add(new PromptSectionDto(
                Key: "(bare)",
                Title: "BareMode: автозагрузка отключена",
                Text: "Карта проекта подаётся через --system-prompt-file (поле " +
                      "LlmProviderConfig:SystemPromptFile). CLAUDE.md, .claude/CLAUDE.md, " +
                      "хуки, LSP, плагины CLI НЕ читает — см. комментарий у BuildArgs.",
                Kind: "cli-file"));
        }
        else
        {
            AddClaudeMd(files, Path.Combine(_rootPath, "CLAUDE.md"), "CLAUDE.md проекта");
            AddClaudeMd(files, Path.Combine(_rootPath, ".claude", "CLAUDE.md"), "CLAUDE.md проекта (.claude)");
            if (_cliConfigRoot is { Length: > 0 } configRoot)
                AddClaudeMd(files, Path.Combine(configRoot, "CLAUDE.md"), "Ваш общий CLAUDE.md (для всех проектов)");
        }

        var skills = _skillSnapshot?.GetCliSkills(_rootPath, _cliConfigRoot) ?? (IReadOnlyList<CliSkillDto>)[];

        var (bytes, messages) = TranscriptStats();
        return new CliLayerDto(Files: files, Skills: skills,
            TranscriptBytes: bytes, TranscriptMessages: messages);
    }

    private static void AddClaudeMd(List<PromptSectionDto> files, string path, string title)
    {
        if (ClaudeMdExpander.Read(path) is { } text)
            files.Add(new PromptSectionDto(path, title, text, "cli-file"));
    }

    // Вес истории разговора, которую CLI подтягивает по --resume. Содержимое транскрипта
    // в снимок не тащим (это вся переписка) — только размер и число сообщений.
    private (long? Bytes, int? Messages) TranscriptStats()
    {
        if (!_transcriptOnServer
            || _cliConfigRoot is not { Length: > 0 } root || Info.ClaudeSessionId is not { } csid)
            return (null, null);
        try
        {
            var path = TranscriptMigrator.FindTranscript(root, _rootPath, csid);
            if (path is null) return (null, null);
            return (new FileInfo(path).Length, File.ReadLines(path).Count());
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return (null, null);
        }
    }

    // Засев базы дельты хода (Session.LastCostState) из последней cost-state-записи транскрипта.
    // Зовётся в начале хода, когда снимка ещё нет (Info.LastCostState == null) и ход идёт с
    // --resume: --resume восстановит накопленный итог, записанный в транскрипте, и дельта
    // первого хода = расход хода, а не вся история (инцидент, который фикс ad52316b лечил,
    // повторился бы один раз на каждый старый чат). Локальный проект (ADR-016: транскрипт
    // только на устройстве) — откат: на хосте транскрипта нет, базу не засеиваем, первый ход
    // станет базой сам (расход 0, пометка в логе).
    internal void SeedTurnBaseFromTranscript()
    {
        if (Info.LastCostState is not null) return; // снимок уже есть — дельта считается от него
        if (!_transcriptOnServer) return; // локальный проект: транскрипт на устройстве, не на хосте
        if (_cliConfigRoot is not { Length: > 0 } root) return;
        if (Info.ClaudeSessionId is not { } csid) return; // без --resume накопленного итога нет

        try
        {
            var path = TranscriptMigrator.FindTranscript(root, _rootPath, csid);
            if (path is null)
            {
                Console.Error.WriteLine(
                    $"[ClaudeSession] База дельты не засеяна: транскрипт {csid} не найден в {root} (session {Info.Id})");
                return;
            }
            // Последняя cost-state-запись = накопленный итог до текущего хода. Файл append-only,
            // записи в порядке хода — ищем с конца, не тащим весь файл в память.
            SessionCostState? seeded = null;
            foreach (var line in File.ReadLines(path).Reverse())
            {
                if (string.IsNullOrWhiteSpace(line)) continue;
                JsonDocument doc;
                try { doc = JsonDocument.Parse(line); }
                catch (JsonException) { continue; } // битая строка (обрыв append) — пропускаем
                using (doc)
                {
                    var rec = doc.RootElement;
                    if (rec.TryGetProperty("type", out var t) && t.GetString() == "cost-state")
                    {
                        seeded = BuildCostStateFromTranscript(rec);
                        break;
                    }
                }
            }
            if (seeded is null)
            {
                Console.Error.WriteLine(
                    $"[ClaudeSession] База дельты не засеяна: cost-state в транскрипте {csid} не найдена (session {Info.Id})");
                return;
            }
            Info.LastCostState = seeded;
            Console.Error.WriteLine(
                $"[ClaudeSession] База дельты засеяна из транскрипта {csid} (session {Info.Id}): " +
                $"{seeded.Models.Count} моделей, totalCostUsd={seeded.TotalCostUsd}");
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            Console.Error.WriteLine($"[ClaudeSession] База дельты не засеяна (чтение транскрипта {csid}): {ex.Message}");
        }
    }

    // Пред-resume копия транскрипта для класса «ключ пула + модель стороннего провайдера»
    // (доработка ревью ccb3d43c к SP1). Источник — _cliConfigRoot, собственный корень сессии
    // (SessionManager разрешил его по Info.Provider через ConfigRootFor, включая раскладку
    // песочницы): до правки SP1 подписочный env перетирал провайдерский CLAUDE_CONFIG_DIR, и
    // транскрипт таких чатов писался в профиль подписки sub-{key}. Приёмник — корень, куда
    // реально смотрит CLI этого хода (turnRoot — CLAUDE_CONFIG_DIR собранного env). Расхождение
    // двух корней и есть симптом класса: у штатного подписочного или провайдерного хода они
    // равны, и копия не нужна. TryMigrate — это Copy, исходник не трогается; на следующем
    // ходе файл уже в приёмнике, и поиск в нём заканчивается операцией (идемпотентно).
    // Провал копии ход не отменяет: причина в логе, дальше ход ведёт себя как до правки.
    private void CopyTranscriptToTurnRoot(string? turnRoot)
    {
        if (!_transcriptOnServer) return; // локальный проект: транскрипт на устройстве, копировать серверу нечего
        if (Info.ClaudeSessionId is not { } csid) return; // без --resume разговор не ищется
        if (turnRoot is not { Length: > 0 } || _cliConfigRoot is not { Length: > 0 } ownRoot) return;
        if (SameDir(turnRoot, ownRoot)) return; // один профиль — не тот класс

        try
        {
            if (TranscriptMigrator.FindTranscript(ownRoot, _rootPath, csid) is null) return; // копировать неоткуда

            // У container-владельца DockerProcessRunner.RewriteProfileEnv переписывает CLAUDE_CONFIG_DIR
            // на /sandbox-profiles/{ownerId}/{папка}; хостовая сторона того же профиля — сосед
            // _cliConfigRoot (его родитель и есть папка песочных профилей владельца) — та же
            // выводка, что у FallbackLlmSessionAdapter.SandboxAwareRoot.
            var dst = turnRoot;
            if (_launcher.IsSandboxed)
            {
                var parent = Path.GetDirectoryName(TrimTrailing(ownRoot));
                var folder = Path.GetFileName(TrimTrailing(turnRoot));
                if (string.IsNullOrEmpty(parent) || string.IsNullOrEmpty(folder)) return;
                dst = SafePath.Join(parent, folder);
            }

            // Проверка — в ВЫЧИСЛЕННОМ приёмнике: у песочницы он не turnRoot, а sandbox-profiles/{owner}/…,
            // и транскрипт там уже лежит (его ведёт CLI). Существующий приёмник не перезаписываем
            // вовсе: он живой и мог уйти вперёд источника, старая копия отрезала бы хвост истории.
            if (TranscriptMigrator.FindTranscript(dst, _rootPath, csid) is not null) return;

            // waitIfBusy=false: занятый файл не ждём (прежний бэкоф до 8 с стоял на горячем пути
            // старта хода); при провале ход идёт дальше и полагается на --resume.
            // normalizeMcpBlocks=true: метод срабатывает ТОЛЬКО при расхождении корней — класс
            // «ключ пула + модель стороннего провайдера» (у штатного хода корни равны либо
            // приёмник уже содержит транскрипт и мы вернулись выше). Источник — профиль
            // подписки, приёмник — профиль стороннего провайдера: разные типы поставщика,
            // инцидент 21.11 (GLM → Kimi, 400 на mcp_tool_use) применим напрямую.
            var sw = Stopwatch.StartNew();
            var copied = TranscriptMigrator.TryMigrate(ownRoot, dst, _rootPath, csid, out var error,
                waitIfBusy: false, normalizeMcpBlocks: true);
            var ms = (long)sw.Elapsed.TotalMilliseconds;
            if (!copied)
                Console.Error.WriteLine(
                    $"[ClaudeSession] Транскрипт {csid} не скопирован в {dst}: {error} за {ms} мс (session {Info.Id})");
            else
                Console.Error.WriteLine(
                    $"[ClaudeSession] Транскрипт {csid} скопирован из профиля сессии {ownRoot} в профиль хода {dst} за {ms} мс (session {Info.Id})");
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine(
                $"[ClaudeSession] Пред-resume копия транскрипта {csid} не удалась: {ex.Message} (session {Info.Id})");
        }
    }

    // Сравнение корней профиля «одна папка или нет»: пути приходят из разных мест (конфиг
    // профилей, перепись раннером), хвостовые разделители различаются.
    private static string TrimTrailing(string path) =>
        path.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);

    private static bool SameDir(string a, string b) =>
        string.Equals(TrimTrailing(a), TrimTrailing(b), StringComparison.OrdinalIgnoreCase);

    // Аргументы запуска для показа человеку. Системный промпт не дублируем (он и есть
    // секции), а путь temp-конфига MCP заменяем именем файла: внутри сервисный JWT владельца.
    private static IReadOnlyList<string> MaskArgs(IReadOnlyList<string> args)
    {
        var result = new List<string>(args.Count);
        for (var i = 0; i < args.Count; i++)
        {
            result.Add(args[i]);
            if (args[i] is "--append-system-prompt" or "--append-system-prompt-file" && i + 1 < args.Count)
            {
                result.Add("<секции промпта выше>");
                i++;
            }
            else if (args[i] == "--mcp-config" && i + 1 < args.Count)
            {
                result.Add(Path.GetFileName(args[i + 1]));
                i++;
            }
        }
        return result;
    }

    // Отпечаток содержимого per-run файла --agents: входит в BuildLaunchSignature ВМЕСТО
    // пути (путь теперь уникален на каждую сборку — Guid, как у --mcp-config, и не должен
    // мерцать в сигнатуре). Смена состава сабагентов-персон → новый отпечаток → новый
    // процесс; правка персоны (personaLayerPrompt) перезапускает процесс отдельно. Чистая
    // функция для теста.
    internal static string TurnAgentsFingerprint(string agentsJson) =>
        Convert.ToHexString(
            System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(agentsJson)))
            [..16].ToLowerInvariant();

    // Имя per-run файла --agents: claude-agents-{Guid}.json. Guid на каждую сборку — как у
    // --mcp-config: путь НЕ стабилен между ходами, поэтому финализация убитого прогона
    // (File.Delete) не может удалить файл, на который стартует новый. Стабильный путь
    // {id}-{хэш} (пред. фикс) порождал гонку: несовпадение сигнатуры убивало прежний прогон,
    // его финализация удаляла тот же файл, на который стартует новый → exit=1 → фолбэк.
    // internal для поведенческого теста (InternalsVisibleTo).
    internal static string BuildTurnAgentsFileName() => $"claude-agents-{Guid.NewGuid():N}.json";

    // Вся проводка per-run файла --agents, которой пользуется BuildArgs (своего про --agents
    // он больше ничего не делает): пишет файл в hostTempDir, дописывает в args пару
    // «--agents <путь среды>» и возвращает хостовый путь (его удаляет финализация прогона)
    // и вклад в BuildLaunchSignature — отпечаток содержимого, а не путь. Путь уникален на
    // каждую сборку (Guid, как --mcp-config): стабильный путь давал гонку ed581448 —
    // несовпадение сигнатуры убивало прежний прогон, его финализация удаляла тот же файл,
    // на который стартует новый → exit=1 → фолбэк. internal для поведенческого теста.
    internal static (string Path, string Fingerprint) PrepareTurnAgents(
        string agentsJson, string hostTempDir, Func<string, string> toRuntime, List<string> args)
    {
        var path = Path.Combine(hostTempDir, BuildTurnAgentsFileName());
        File.WriteAllText(path, agentsJson);
        args.AddRange(["--agents", toRuntime(path)]);
        return (path, TurnAgentsFingerprint(agentsJson));
    }

    // Имя per-run файла системного промпта: claude-prompt-{Guid}.md. Guid на каждую сборку по
    // тем же причинам, что у --agents (гонка финализации убитого прогона с новым стартом).
    internal static string BuildTurnPromptFileName() => $"claude-prompt-{Guid.NewGuid():N}.md";

    // Проводка файла системного промпта: пишет combined в hostTempDir (UTF-8 без BOM), дописывает
    // в args пару «--append-system-prompt-file <путь среды>» и возвращает хостовый путь для
    // уборки. В сигнатуру запуска ничего не идёт: промпт и раньше в ней не участвовал (его
    // нестабильные секции меняются каждый ход и не должны перезапускать процесс), а путь
    // уникален и исключается как путь --agents. internal для поведенческого теста.
    internal static string PrepareTurnPromptFile(
        string combinedPrompt, string hostTempDir, Func<string, string> toRuntime, List<string> args)
    {
        var path = Path.Combine(hostTempDir, BuildTurnPromptFileName());
        File.WriteAllText(path, combinedPrompt, new System.Text.UTF8Encoding(false));
        args.AddRange([TurnPromptAssembler.AppendSystemPromptFileFlag, toRuntime(path)]);
        return path;
    }

    // Сигнатура окружения прогона — жёсткая часть запуска процесса. Совпала у следующего
    // хода → его можно отдать живому процессу в stdin; отличие → новый процесс.
    // Исключены изменчивые на каждый ход части: --resume (не меняется в рамках сессии),
    // путь temp MCP-конфига (вместо него набор ключей серверов + отпечаток СОСТАВА их
    // инструментов — write/mentions/секции; токены/URL из содержимого намеренно опущены как
    // изменчивые) и системный промпт целиком — из него в сигнатуре только слой персоны,
    // recall/подсказки деградируют мягко. Рамка хода (Wide/Narrow) — В сигнатуре
    // (доработка S2a-4 по ревью R-S2a-4 Major 2): это свойство проекта, а не хода —
    // два хода одного чата дают один отпечаток, а смена состава участников (рамки)
    // перезапускает процесс, стартующий уже с подборкой новой рамки.
    // Решение о ретрае same-process хода при пустой смерти процесса (гонка TOCTOU). Чистая
    // функция: FinalizeRunAsync применяет её исход, тест вызывает напрямую. activeTurnDied —
    // ход был активен (ждуresult) в момент смерти (не между ходами и не после result);
    // retryOnEmptyExit — ход отправлен через same-process submit (TrySubmitTurn, только он
    // уязвим к гонке — новый процесс, умерший пустым, это реальный сбой старта); turnGotEvent —
    // пришло хотя бы одно событие хода после submit (обрыв посреди хода — НЕ ретрай);
    // reuseSubmit — same-process submit ушёл в доживающий прогон без continuation и фоновых
    // задач (см. CliRun.ReuseSubmit): процесс обречён, его хвостовые события ненадёжны и ложно
    // взводят turnGotEvent, поэтому в этом окне смерть без result трактуем как TOCTOU-гонку
    // (ретрай) даже при turnGotEvent=true (инцидент 2026-08-10 П2 — ложный Unreachable).
    internal static bool ShouldRetryEmptyExit(bool activeTurnDied, bool retryOnEmptyExit,
        bool turnGotEvent, bool reuseSubmit)
        => activeTurnDied && retryOnEmptyExit && (!turnGotEvent || reuseSubmit);

    // Ре-аттемпт хода фолбэком пропускает повторный submit текста. Условие: прошлый submit был
    // тем же текстом, через НОВЫЙ процесс (durable в .jsonl — CLI пишет синхронно с приёмом) И
    // ход не завершён result'ом (процесс умер без result — висящий user-turn доиграется на
    // --resume). WasNewProcess отсекает same-process submit (TrySubmitTurn) и его DiedEmpty-ретрай:
    // их запись в .jsonl не гарантирована, skip привёл бы к зависанию. Чистая функция для теста.
    internal static bool ShouldSkipResubmit(string text, string? lastSubmittedText,
        bool lastTurnResolved, bool lastSubmitWasNewProcess)
        => !lastTurnResolved && lastSubmitWasNewProcess
           && lastSubmittedText is not null && text == lastSubmittedText;

    // Последний user-текст главного транскрипта этой сессии (null — файла нет/ошибка/вложение).
    // У локального проекта всегда null: durable-ность прошлого submit на устройстве не
    // проверить, и ре-аттемпт идёт обычным submit — возможный дубль виден, пустой ход нет
    private string? ReadLastTranscriptUserText()
        => _transcriptOnServer
            ? TranscriptProbe.LastUserText(
                Info.ClaudeSessionId is { } csid
                    ? TranscriptProbe.FindMainTranscript(_rootPath, csid)
                    : null)
            : null;

    // Строки result.errors CLI (пусто — поля нет или оно не массив строк)
    internal static IReadOnlyList<string> ResultErrors(JsonElement result)
    {
        if (!result.TryGetProperty("errors", out var errors) || errors.ValueKind != JsonValueKind.Array)
            return [];
        return errors.EnumerateArray()
            .Where(e => e.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(e.GetString()))
            .Select(e => e.GetString()!)
            .ToList();
    }

    // Пустой result CLI: «success» без единого хода модели и без токенов — служебный маркер
    // «модель не вызывалась» (микро-ход task-notification на --resume; запуск без submit при
    // ре-аттемпте фолбэком), а не ответ пользовательскому ходу. Любой настоящий ответ модели
    // даёт numTurns>=1; отказы в правах и api-ошибки приходят с непустым subtype/статусом/отказами
    // и пустым не считаются. Чистая функция для теста (инцидент 16.08.2026).
    internal static bool IsEmptyNoopResult(int numTurns, string subtype, string? apiErrorStatus,
        IReadOnlyList<string>? permissionDenials, UsageInfo? usage)
        => numTurns == 0 && subtype == "success" && apiErrorStatus is null
           && (permissionDenials is null || permissionDenials.Count == 0)
           && (usage is null || (usage.InputTokens == 0 && usage.OutputTokens == 0
                                  && usage.CacheReadTokens == 0 && usage.CacheCreationTokens == 0));

    // Чистая функция сборки аргументов BareMode (опц. --tools + --system-prompt-file).
    // Вызывается ИЗ BuildArgs при bareProvider.BareMode=true. Ход аргументов:
    //   1) --tools "<список>" (только если bareTools непустой);
    //   2) --system-prompt-file <путь в среде исполнения> (только если SystemPromptFile задан
    //      и файл существует; иначе всё снимается с warning).
    // Отключение автозагрузки CLAUDE.md (раньше — флаг `--bare`) теперь реализовано
    // переменной окружения CLAUDE_CODE_DISABLE_CLAUDE_MDS=1, которую ставит RunTurnAsync
    // при _lastBareModeApplied=true.
    // На out bareModeEffective: true если BareMode реально применён (карта найдена);
    // false если флага нет (нет файла карты). Снимок промпта в BuildCliLayerFiles
    // решает по этому признаку, а не по флагу BareMode провайдера — иначе при деградации
    // снапшот показывал карту Bare, которой в реальном запуске нет.
    //
    // SafeJoin может бросить UnauthorizedAccessException (путь за пределы корня) —
    // вызывающий ловит и пишет в stderr, ход продолжается без BareMode.
    internal static IReadOnlyList<string> BuildBareModeArgs(
        string projectRoot, string? serverContentRoot,
        string promptFilePath, string[]? bareTools,
        Execution.IPathMapper paths,
        out string? warning,
        out bool bareModeEffective)
        => BuildBareModeArgs(projectRoot, serverContentRoot, promptFilePath, bareTools,
            paths, logger: null, out warning, out bareModeEffective, out _);

    internal static IReadOnlyList<string> BuildBareModeArgs(
        string projectRoot, string? serverContentRoot,
        string promptFilePath, string[]? bareTools,
        Execution.IPathMapper paths,
        ILogger? logger,
        out string? warning,
        out bool bareModeEffective)
        => BuildBareModeArgs(projectRoot, serverContentRoot, promptFilePath, bareTools,
            paths, logger, out warning, out bareModeEffective, out _);

    // mapBytes — размер фактически взятой карты (0, если BareMode снят). Нужен сторожу
    // первого хода: ожидаемая база входа считается от карты, а не от константы.
    internal static IReadOnlyList<string> BuildBareModeArgs(
        string projectRoot, string? serverContentRoot,
        string promptFilePath, string[]? bareTools,
        Execution.IPathMapper paths,
        ILogger? logger,
        out string? warning,
        out bool bareModeEffective,
        out long mapBytes,
        bool serverMapFallback = true)
    {
        warning = null;
        bareModeEffective = false;
        mapBytes = 0;
        // Профиль без серверной карты (общий LightProfile персоны): серверный SystemPromptFile —
        // карта НАШЕГО репозитория, для персоны в чужом проекте это неверный контекст. Нет
        // собственной docs/CLAUDE-local.md проекта — ход идёт БЕЗ карты, но автозагрузка
        // CLAUDE.md всё равно отключена и инструменты урезаны: облегчение не зависит от карты.
        if (!serverMapFallback)
        {
            var projectMap = Path.Combine(projectRoot, "docs", "CLAUDE-local.md");
            if (File.Exists(projectMap) && new FileInfo(projectMap).Length <= ProjectMapSizeLimit)
                return BuildBareModeArgs(projectRoot, serverContentRoot, projectMap, bareTools,
                    paths, logger, out warning, out bareModeEffective, out mapBytes);
            logger?.LogInformation(
                "BareMode: у проекта нет docs/CLAUDE-local.md, серверная карта не подставляется — ход без карты");
            bareModeEffective = true;
            return bareTools is { Length: > 0 } ? BuildToolsArg(bareTools) : [];
        }
        // BareMode без файла карты: --system-prompt-file без карты оставил бы модель
        // БЕЗ явной карты проекта. Асимметрия с веткой «файл не найден» ниже
        // (она снимает всё с warning) была неоправданна — модель идёт без
        // карты молча. Теперь единое поведение: пустой SystemPromptFile =
        // BareMode снят с warning, ход в обычном режиме с полной CLAUDE.md.
        if (string.IsNullOrWhiteSpace(promptFilePath))
        {
            warning = "SystemPromptFile не задан — BareMode снят, ход в обычном режиме";
            return [];
        }

        var resolved = ResolvePromptPath(promptFilePath, serverContentRoot, projectRoot,
            out var projectLocalUsed, out var projectLocalOversized);
        if (!File.Exists(resolved))
        {
            warning = $"SystemPromptFile не найден ({resolved}) — BareMode снят, ход в обычном режиме";
            return [];
        }
        if (projectLocalOversized)
        {
            warning = $"Проектная карта превышает {ProjectMapSizeLimit / 1024} КБ — взят серверный дефолт ({resolved})";
        }
        // Лог размера: важно для диагностики раздутого входа. Logger опциональный — тесты
        // BuildBareModeArgs передают null.
        mapBytes = new FileInfo(resolved).Length;
        logger?.LogInformation(
            "BareMode: взята {Source} карта {Path} ({Bytes} байт)",
            projectLocalUsed ? "проектная" : "серверная",
            resolved,
            mapBytes);
        // Состав: (опц.) --tools → --system-prompt-file <путь>.
        // CLAUDE_CODE_DISABLE_CLAUDE_MDS=1 (ставится в env, не args) заменяет
        // бывший флаг --bare: отключает автозагрузку CLAUDE.md, не трогая
        // MCP/хуки/остальное. Задача 2026-09-15.
        var args = new List<string>(capacity: 4 + (bareTools is { Length: > 0 } ? 2 : 0));
        if (bareTools is { Length: > 0 })
            args.AddRange(BuildToolsArg(bareTools));
        args.Add("--system-prompt-file");
        args.Add(paths.ToRuntime(resolved));
        bareModeEffective = true;
        return args;
    }

    // Сборка цепочки ["--tools", "Bash Edit Read"]; пустой/null список — пустой результат.
    // Параметр lead («вернуть ещё и базовый токен») убран в круге 8: единственная точка
    // вызова всегда передавала null, ветка была мёртвой, а комментарий обещал возврат
    // ["--bare"], которого функция не делала.
    private static List<string> BuildToolsArg(string[]? bareTools)
    {
        var result = new List<string>(capacity: 2);
        if (bareTools is { Length: > 0 })
        {
            result.Add("--tools");
            result.Add(string.Join(' ', bareTools));
        }
        return result;
    }

    private static string ResolveHostPath(string configured, string? serverContentRoot, string projectRoot)
    {
        if (Path.IsPathRooted(configured)) return configured;
        if (!string.IsNullOrEmpty(serverContentRoot))
            return SafePath.Join(serverContentRoot, configured);
        return SafePath.Join(projectRoot, configured);
    }

    // Резолв карты BareMode с приоритетом проектного файла: если в проекте чата есть
    // docs/CLAUDE-local.md — он перебивает серверный дефолт и любую настройку
    // SystemPromptFile провайдера. Так чужие проекты с собственной картой не получают
    // серверную (на случай если BareMode включён дефолтом продукта), а наш проект
    // получает специфику ClaudeHomeServer из docs/CLAUDE-local.md. Файл должен
    // существовать физически — иначе падаем в обычный резолв.
    //
    // Проектная карта ограничена ProjectMapSizeLimit: больше — отступаем к серверному
    // дефолту и помечаем вызывающего (флаг projectLocalOversized=true → warning в stderr).
    // Защита от случайного раздувания входа: фича вводилась ради малого контекста
    // локальной модели, а проектный файл в чужом репо теоретически может быть любым.
    // Потолок не распространяется на серверную карту — она под нашим контролем.
    private const int ProjectMapSizeLimit = 16 * 1024;

    internal static string ResolvePromptPath(string configured, string? serverContentRoot, string projectRoot)
        => ResolvePromptPath(configured, serverContentRoot, projectRoot,
            out _, out _);

    internal static string ResolvePromptPath(
        string configured, string? serverContentRoot, string projectRoot,
        out bool projectLocalUsed, out bool projectLocalOversized)
    {
        projectLocalUsed = false;
        projectLocalOversized = false;
        var projectLocal = Path.Combine(projectRoot, "docs", "CLAUDE-local.md");
        if (File.Exists(projectLocal))
        {
            var size = new FileInfo(projectLocal).Length;
            if (size > ProjectMapSizeLimit)
            {
                projectLocalOversized = true;
                return ResolveHostPath(configured, serverContentRoot, projectRoot);
            }
            projectLocalUsed = true;
            return projectLocal;
        }
        return ResolveHostPath(configured, serverContentRoot, projectRoot);
    }

    // Версия CLI хоста: ClaudeCliVersion — одна точка на процесс (кэш с перечитыванием).
    // Шов для тестов: по умолчанию реальный ClaudeCliVersion.TryGetKnown, тесты подменяют
    // на фиксированную версию, чтобы гейт по версии (CliAtLeast) был детерминирован.
    internal static Func<string?>? CliVersionProbeForTests;

    private static string? CurrentCliVersion()
    {
        if (CliVersionProbeForTests is { } probe) return probe();
        return ClaudeCliVersion.TryGetKnown(out var v) ? v : null;
    }

    // Версия CLI хоста поддерживает порог? ClaudeCliVersion.Parse чистит вывод до "X.Y.Z",
    // поэтому Version.TryParse надёжен. Неизвестная/битая версия — false (fail-safe: не
    // ставим флаг, который старый CLI не поймёт и который роняет запуск кодом 1).
    // Третья часть версии в System.Version — это Build (Revision — четвёртая, -1 у трёхчастной):
    // сравниваем по Build, а не по Revision.
    internal static bool CliAtLeast(string? version, int major, int minor, int patch)
    {
        if (string.IsNullOrWhiteSpace(version)) return false;
        if (!Version.TryParse(version, out var v)) return false;
        return v.Major > major
            || (v.Major == major && v.Minor > minor)
            || (v.Major == major && v.Minor == minor && v.Build >= patch);
    }

    // internal для поведенческого теста --agents (зовёт её на реальных args PrepareTurnAgents).
    // Рамка хода (TurnFrameKind) — в сигнатуре (доработка S2a-4 по ревью R-S2a-4, Major 2):
    // рамка — свойство проекта, а не хода, и у живого процесса она обязана быть постоянной:
    // сменилась (участника добавили/сняли) → другой отпечаток → новый процесс, чей системный
    // блок собран уже по рамке его первого хода. Инвариант стабильности состава инструментов
    // (McpToolsetStabilityTests) это не трогает: рамка не зависит от свойств хода, два хода
    // одного чата дают один отпечаток (сторож: РукиВключены_ДваХода_ОднаСигнатура).
    internal static string BuildLaunchSignature(
        IReadOnlyList<string> args, string mcpServerKeys, string turnAgentsFingerprint,
        IReadOnlyDictionary<string, string> envOverrides, string? personaLayerPrompt,
        ClaudeHomeServer.Services.Access.TurnFrameKind frame)
    {
        var sb = new System.Text.StringBuilder();
        for (var i = 0; i < args.Count; i++)
        {
            // --agents исключён, как --mcp-config: путь уникален на каждую сборку (Guid) и
            // не должен мерцать в сигнатуре; смена состава сабагентов ловится fingerprint'ом.
            if (args[i] is "--resume" or "--mcp-config" or "--append-system-prompt" or "--append-system-prompt-file" or "--agents") { i++; continue; }
            sb.Append(args[i]).Append('\u0001');
        }
        sb.Append("mcp=").Append(mcpServerKeys).Append('\u0001');
        // Рамка хода: Wide/Narrow — разные отпечатки. Смена рамки проекта (добавили/сняли
        // участника) не отдаёт живому процессу, поднятому в другой рамке: новый процесс
        // стартует с подборкой своей рамки (доработка S2a-4 по ревью R-S2a-4, Major 2).
        sb.Append("frame=").Append(frame.ToString()).Append('\u0001');
        // Отпечаток содержимого файла --agents (вместо пути): смена состава сабагентов-персон
        // → новый отпечаток → новый процесс; правка персоны (personaLayerPrompt) — отдельно.
        if (!string.IsNullOrEmpty(turnAgentsFingerprint))
            sb.Append("agents=").Append(turnAgentsFingerprint).Append('\u0001');
        foreach (var (k, v) in envOverrides) sb.Append(k).Append('=').Append(v).Append('\u0001');
        if (!string.IsNullOrEmpty(personaLayerPrompt))
            sb.Append("persona=").Append(personaLayerPrompt);
        return sb.ToString();
    }

    // Трассировка корреляции result↔ход (диагностика залипающего индикатора «дымящийся домик»):
    // по этим строкам на реальном залипшем кейсе восстанавливается ФАКТИЧЕСКИЙ порядок событий
    // CLI (сливает ли он ход-продолжение с пользовательским ходом или всегда выдаёт отдельный
    // result) — без этого нельзя отличить отказной сценарий проглатывания от штатного пропуска.
    private static void CorrTrace(string ev, string sid, CliRun? run, JsonElement? root = null)
    {
        var nt = root is { } r && r.TryGetProperty("num_turns", out var n) && n.ValueKind == JsonValueKind.Number
            ? n.GetInt32() : -1;
        Console.WriteLine(
            $"[ClaudeSession][corr] {ev} sid={sid} turnDone={run?.TurnDone} "
            + $"skip={(run is null ? -1 : Volatile.Read(ref run.SkipResults))} "
            + $"cont={run?.ContinuationActive} bg={run?.HasPendingBg} numTurns={nt}");
    }

    // Второй контур: ход закончен и stdin закрыт, а основной агент всё равно зовёт инструмент.
    // Ответить на can_use_tool уже некуда («Stream closed» на каждый вызов), процесс будет
    // часами крутить инструменты вхолостую при «завершённом» ходе в UI (инцидент 03.10.2026).
    // Гасим процесс и говорим об этом честной ошибкой.
    private async Task<bool> AbortOnToolUseAfterStdinClosedAsync(CliRun run, JsonElement root)
    {
        if (!IsToolUseAfterStdinClosed(run.TurnDone, run.StdinClosed, root)) return false;
        if (Interlocked.Exchange(ref run.AnomalyAborted, 1) == 1) return true;
        CorrTrace("anomaly-tool-use-after-close", Info.Id, run, root);
        Console.Error.WriteLine(
            $"[ClaudeSession] Инструмент при закрытом stdin после завершённого хода — гасим процесс (session {Info.Id})");
        _launcher.Kill(run.Process, run.LaunchTurnId);
        await _onMessage(new ErrorMessage(
            "Процесс агента продолжал вызывать инструменты после завершения хода, когда ответить на запрос прав уже было нельзя; он остановлен. Отправьте сообщение ещё раз.",
            Details: "tool_use при TurnDone && StdinClosed"));
        return true;
    }

    internal static bool IsToolUseAfterStdinClosed(bool turnDone, bool stdinClosed, JsonElement root)
    {
        if (!turnDone || !stdinClosed || HasParentToolUseId(root)) return false;
        if (!root.TryGetProperty("message", out var msg) || !msg.TryGetProperty("content", out var content)
            || content.ValueKind != JsonValueKind.Array) return false;
        foreach (var b in content.EnumerateArray())
            if (b.TryGetProperty("type", out var t) && t.GetString() == "tool_use") return true;
        return false;
    }

    // Взвести ожидание эха нашего сообщения; на прогоне, где CLI уже уличён в отсутствии эха, не взводим
    private void ArmEchoWait(CliRun run, string turnUuid)
    {
        if (Volatile.Read(ref run.EchoUnsupported) == 1) return;
        run.PreEchoResultLine = null;
        Volatile.Write(ref run.EchoDeadlineTick, Environment.TickCount64 + (long)EchoCutoff.TotalMilliseconds);
        run.PendingEchoUuid = turnUuid;
    }

    // Сколько ещё ждать эха; null — эха не ждём
    private static TimeSpan? EchoWaitLeft(CliRun run)
    {
        if (run.PendingEchoUuid is null) return null;
        var left = Volatile.Read(ref run.EchoDeadlineTick) - Environment.TickCount64;
        return TimeSpan.FromMilliseconds(Math.Max(0, left));
    }

    // Отсечка вышла, эха нет: CLI не эхает (обновление могло убрать флаг молча). Включаем прежнюю
    // корреляцию (SkipResults/TurnDone) на этом прогоне; result, пропущенный как «до эха» и не
    // сопровождённый событиями модели, был result нашего хода — доигрываем его. Зовёт только reader.
    private async Task FallbackNoEchoAsync(CliRun run)
    {
        if (run.PendingEchoUuid is null) return;
        run.PendingEchoUuid = null;
        if (Interlocked.Exchange(ref run.EchoUnsupported, 1) == 0)
        {
            ClaudeCliVersion.TryGetKnown(out var version);
            (_sessionLog ?? (ILogger?)_log)?.LogError(
                "CLI не прислал эхо --replay-user-messages за {Cutoff} с (версия CLI {Version}, сессия {SessionId}): корреляция result через эхо отключена для этого прогона",
                EchoCutoff.TotalSeconds, version ?? "неизвестна", Info.Id);
        }
        CorrTrace("echo-fallback", Info.Id, run);
        if (run.PreEchoResultLine is { } stash)
        {
            run.PreEchoResultLine = null;
            await ProcessLineAsync(run, stash);
        }
    }

    internal static bool IsOurEcho(JsonElement root, string uuid)
        => root.TryGetProperty("isReplay", out var rp) && rp.ValueKind == JsonValueKind.True
           && root.TryGetProperty("uuid", out var u) && u.ValueKind == JsonValueKind.String
           && u.GetString() == uuid;

    // Replay-эхо user-строки (--replay-user-messages): CLI возвращает собственный вход — наше
    // сообщение или подсаженный task-notification. Это вход в CLI, а не событие ответа модели:
    // гейт «done» по такой строке срабатывать не должен. Привязки к нашему uuid нет: после
    // echo-fallback PendingEchoUuid уже null, но строка всё так же вход в CLI (дефект D1 смоука TS-10).
    internal static bool IsReplayUserLine(JsonElement root)
        => root.TryGetProperty("type", out var t) && t.GetString() == "user"
           && root.TryGetProperty("isReplay", out var rp) && rp.ValueKind == JsonValueKind.True;

    // ── Доставка уточнения: эхо-сигнал, хвостовой result и вердикт (W2-STDIN) ──────────
    // Эхо нашей добавки — та же IsOurEcho (isReplay + тот же uuid), но НЕ тот же смысл, что у
    // эха хода: оно не снимает PendingEchoUuid, не завершает ход и не делает id доставленным.
    // Снимается только отметка «CLI взял строку» — быстрый сигнал для диагностики, не доказательство.
    private bool NoteSteerEchoIfOurs(CliRun run, JsonElement root)
    {
        if (!root.TryGetProperty("uuid", out var u) || u.ValueKind != JsonValueKind.String) return false;
        var steerId = u.GetString();
        if (string.IsNullOrEmpty(steerId)) return false;
        // Без `_stdinLock`: это горячая путь читателя stdout на каждую user-строку. Писатель
        // под тем локом может висеть на записи в полный stdin-pipe, CLI — упёрнуться в полный
        // stdout-pipe, а читатель, ждущий лок, не дренировал бы stdout — цикл pipe'ов
        // (ревью R-W2-STDIN §1). Concurrent-реестр даёт ровно тот снимок, что нужен познавателю.
        if (!_acceptedSteers.ContainsKey(steerId)) return false;      // не наша добавка
        if (!IsOurEcho(root, steerId)) return false;                 // не isReplay-строка этой строки
        _steerEchoSeen[steerId] = Environment.TickCount64;
        return true;
    }

    // Есть принятые и ещё не доказанные добавки этого прогона. Первичный result по этому
    // признаку НЕ закрывает stdin: не впитанную добавку CLI доставит ходом-продолжением,
    // а ему нужен живой permission-канал (тот же смысл, что у HeldForQueuedDelivery для
    // недоставленного task-notification).
    private bool HasUnprovenSteers() => !_acceptedSteers.IsEmpty;

    // Познаватель для ридера очереди CLI: строка очереди — наша mid-turn добавка.
    // Без `_stdinLock`: ридер вызывает его, держа свой `_scanGate`, а писатель stdin держит
    // `_stdinLock` и может висеть на pipe'е — прежний порядок «_scanGate → _stdinLock» держал
    // цикл, когда писатель в локе, а ридер за ним (ревью R-W2-STDIN §1). Снимок concurrent-
    // реестра достаточен: «наша строка» — факт принятой записи, а не согласованный снимок.
    private bool IsAcceptedSteerText(string content) =>
        _acceptedSteers.Values.Any(s => s.Text == content);

    // Конец эпизода уточнения — одна точка на все три пути: хвостовой result (tailRoot есть),
    // истечение окна ContinuationStartGrace и смерть прогона (tailRoot null).
    //
    // С хвостовым result: id, чей uuid есть в ТОЧНОМ resume-транскрипте этой сессии → Completed;
    // остальные → Unproven. Без него: все Unproven. Хвост разбирается КАК результат (usage,
    // дельта накопленного cost-state, приращение duration_api_ms — ровно один раз), наружу НЕ
    // отдаётся: свой ResultMessage primary ход уже получил, второй был бы дублем хода в ленте
    // и двойным учётом расхода. Наружу от этой точки идёт только вердикт — и только подписчику
    // журнала (W3).
    //
    // «Разобрать хвост и снять реестр» — ОДНА критическая секция (`_steerEpisodeLock`,
    // ревью R-W2-STDIN §3): раньше разбор и снятие были двумя захватами `_stdinLock`, и
    // вклинившийся таймер окна выносил вердикт с TailResult=null при уже применённом расходе
    // хвоста — расход терялся. Теперь второй tail, опоздавший tail после таймера и поздний tail
    // после смерти прогона находят реестр пустым — no-op, второго вердикта и второго учёта нет.
    // Лок короткий и свой (не `_stdinLock` — читатель не ждёт писателя, §1): внутри нет IO и
    // await. Файловый поиск и вызов подписчика — ВНЕ лока (лок держит учёт, а не диск).
    private async Task TryCompleteSteerDeliveryAsync(CliRun run, JsonElement? tailRoot)
    {
        // Снять учёт ридера ДО очистки своего реестра: его познаватель читает именно его.
        _transcriptTailer?.RemoveOwnQueuedDeliveries();

        SteerTailResult? tail = null;
        List<string> ids;
        lock (_steerEpisodeLock)
        {
            if (_acceptedSteers.IsEmpty) return;   // эпизода нет (обычное продолжение) или вердикт уже вынесен

            if (tailRoot is { } root)
            {
                var subtype = root.TryGetProperty("subtype", out var st) ? st.GetString() ?? "success" : "success";
                var durationMs = LongProp(root, "duration_ms");
                var apiMsRaw = LongProp(root, "duration_api_ms");
                var numTurns = IntProp(root, "num_turns");
                var apiErr = StatusProp(root, "api_error_status");
                // Отказ в правах — не «пустой результат» (тот же фильтр, что у обычного result'а)
                var hasDenials = root.TryGetProperty("permission_denials", out var pd)
                    && pd.ValueKind == JsonValueKind.Array && pd.GetArrayLength() > 0;
                var currentCostState = BuildCostState(root);
                UsageInfo? usage;
                double? totalCost;
                string? usageModel;
                if (currentCostState.Models.Count > 0)
                    (usage, totalCost, usageModel) = ComputeTurnDelta(currentCostState, PrevCostStateForDelta(currentCostState));
                else
                {
                    usage = ParseUsage(root);
                    totalCost = DoubleProp(root, "total_cost_usd");
                    usageModel = ParseUsageModel(root);
                }
                // Пустой result (микро-ход без вызова модели) — не ответ и не расход: его не считаем
                // ни вердиктом, ни учётом (тот же фильтр, что у обычного result'а).
                if (IsEmptyNoopResult(numTurns, subtype, apiErr, hasDenials ? new[] { "" } : null, usage)) return;

                // Учёт хвоста — один раз на эпизод: накопленный снимок и база duration_api_ms
                // двигаются тем же порядком, что у обычного result'а (no-op выше уже отфильтрован).
                if (currentCostState.Models.Count > 0) Info.LastCostState = currentCostState;
                var turnApiMs = TurnApiDelta(apiMsRaw, run.LastApiMs);
                if (apiMsRaw > 0) run.LastApiMs = apiMsRaw;
                if (_providers is not null && _providers.ResolveByModel(EffectiveModel) is not null)
                    totalCost = _providers.ComputeCost(EffectiveModel, usage);

                var (upstreamProvider, upstreamModel) = UpstreamOfRun(run);
                tail = new SteerTailResult(subtype, durationMs, numTurns, usage, totalCost, usageModel, apiErr,
                    turnApiMs, _lastContextTokens > 0 ? _lastContextTokens : null, upstreamProvider, upstreamModel);
            }

            ids = [.. _acceptedSteers.Keys];
            foreach (var id in ids) _acceptedSteers.TryRemove(id, out _);
        }

        var transcriptPath = TranscriptProbe.FindMainTranscriptExact(
            HostProfileRootOfRun(), _runCwd ?? _rootPath, Info.ClaudeSessionId ?? "");
        // Batch-проба (P2): ОДИН обратный проход точного транскрипта на весь набор id вместо
        // чтения файла на каждый id. Доказательство — только точные формы записей (user.uuid,
        // queued_command.source_uuid, remove absorbed_mid_turn.commandUuid — TranscriptProbe);
        // эхо, события хода и сам fact записи в stdin им не являются.
        var proven = TranscriptProbe.FindSteerProofIds(transcriptPath, ids);
        var completed = new List<string>();
        var unproven = new List<string>();
        foreach (var id in ids)
        {
            if (proven.Contains(id)) completed.Add(id);
            else unproven.Add(id);
        }

        var verdict = new SteerDeliveryVerdict(completed, unproven, tail);
        CorrTrace($"steer-verdict(completed={completed.Count},unproven={unproven.Count})", Info.Id, run);
        // Что делать с недоставленным — решает журнал, не адаптер: Pending и RestoreSteer здесь
        // не появляются никогда. Падение подписчика не роняет ридер: вердикт уже вынесен.
        if (OnSteerDelivered is { } subscriber)
        {
            try { await subscriber(verdict); }
            catch (Exception ex)
            {
                Console.Error.WriteLine(
                    $"[ClaudeSession] Подписчик вердикта доставки уточнения упал (session {Info.Id}): {ex.Message}");
            }
        }
    }

    // Хостовая сторона профиля этого прогона — единственное место, где доказательство доставки
    // ищет транскрипт: {profileRoot}/projects/<flat-cwd>/<csid>.jsonl. Для container-владельца
    // CLAUDE_CONFIG_DIR хода — путь внутри контейнера, его хостовая сторона — соседний
    // _cliConfigRoot (та же выводка, что у CopyTranscriptToTurnRoot и SandboxAwareRoot адаптера).
    // Неизвестный корень — null: доставка остаётся недоказанной (сторона Unproven), чужие
    // профили не перебираются — копия с тем же csid в чужом профиле не говорит ничего.
    private string? HostProfileRootOfRun()
    {
        var turn = _turnConfigRoot;
        if (turn is not { Length: > 0 }) return null;
        if (!_launcher.IsSandboxed) return turn;
        if (_cliConfigRoot is not { Length: > 0 } ownRoot) return null;
        var parent = Path.GetDirectoryName(TrimTrailing(ownRoot));
        var folder = Path.GetFileName(TrimTrailing(turn));
        return string.IsNullOrEmpty(parent) || string.IsNullOrEmpty(folder) ? null : SafePath.Join(parent, folder);
    }

    // Ранний вердикт на primary result (инцидент 14.12.2026, чат c5b96e2a): уточнение,
    // УЖЕ впитавшееся в идущий ход (remove absorbed_mid_turn или user-запись в транскрипте
    // прогона), хвост-продолжение не получит — доставлять ему нечего. Но вердикт эпизода
    // выносился только tail'ом, окном ContinuationStartGrace (2 минуты) или финализацией
    // прогона: result удерживался фолбэком (FallbackLlmSessionAdapter: «Primary задержан под
    // живым журналом»), stdin держался ниже, а чат до конца окна висел в Working уже после
    // показанного ответа — композер заблокирован. Поэтому сразу на result пробуем транскрипт
    // и закрываем эпизод, но ТОЛЬКО когда все id доказаны «потреблёнными» формами
    // (FindSteerConsumedIds): уточнение, стоящее в очереди CLI (queued_command), ещё ждёт
    // ход-продолжение — его окно должно дожить. Вердикт внутри
    // TryCompleteSteerDeliveryAsync атомарен: если эпизод закрыл параллельный tail, no-op.
    // Вызывается из разбора result ДО решения об удержании stdin.
    private async Task TryCloseConsumedSteerEpisodeAsync(CliRun run)
    {
        string[] ids;
        lock (_steerEpisodeLock)
        {
            if (_acceptedSteers.IsEmpty) return;
            ids = [.. _acceptedSteers.Keys];
        }
        var transcriptPath = TranscriptProbe.FindMainTranscriptExact(
            HostProfileRootOfRun(), _runCwd ?? _rootPath, Info.ClaudeSessionId ?? "");
        var consumed = TranscriptProbe.FindSteerConsumedIds(transcriptPath, ids);
        // Часть id только в очереди (или не доказана вовсе) — эпизод не закрываем: окно живёт.
        if (consumed.Count < ids.Length) return;
        await TryCompleteSteerDeliveryAsync(run, tailRoot: null);
    }

    // Ожидание хвоста после первичного result: окно старта продолжения (тот же
    // ContinuationStartGrace, что у ватчдога) — потом оставшиеся id закрываются Unproven ОДИН
    // раз. Ждём БЕЗ лока и БЕЗ права на исход: кто раньше — tail или таймер — решает атомарный
    // TryCompleteSteerDeliveryAsync.
    private async Task AwaitSteerTailAsync(CliRun run)
    {
        try { await Task.Delay(_continuationStartGrace, _cts.Token); }
        catch (OperationCanceledException) { return; }
        // Смерть прогона за это время — тоже конец эпизода: реестр уже снял FinalizeRunAsync,
        // здесь выйдет no-op.
        await TryCompleteSteerDeliveryAsync(run, tailRoot: null);
    }

    // Диагностика промаха IsEmptyNoopResult (инцидент 03.10.2026): result с numTurns=0, который
    // эвристика пустого результата не отсеяла и который засчитан ходу. Сырой result не
    // логировался — без subtype/usage/denials не видно, какое именно поле его «наполнило».
    private void LogZeroTurnResult(JsonElement root)
    {
        if (!root.TryGetProperty("num_turns", out var n) || n.ValueKind != JsonValueKind.Number || n.GetInt32() != 0)
            return;
        string Raw(string name) => root.TryGetProperty(name, out var v) ? v.GetRawText() : "-";
        var denials = Raw("permission_denials");
        Console.WriteLine(
            $"[ClaudeSession][corr] zero-turn-result sid={Info.Id} subtype={Raw("subtype")} "
            + $"is_error={Raw("is_error")} api_error_status={Raw("api_error_status")} "
            + $"session_id={Raw("session_id")} usage={Raw("usage")} "
            + $"permission_denials={(denials.Length > 400 ? denials[..400] : denials)}");
    }

    // run — прогон-владелец read-loop'а, из которого пришла строка. Корреляцию ведём по нему,
    // а НЕ по полю _run: после механики доживания _run мог быть заменён новым прогоном, пока
    // старый reader дочитывает хвост — тогда поздние строки замещённого прогона (в т.ч. его
    // result) попадали бы в чужой CliRun.
    private async Task ProcessLineAsync(CliRun run, string line)
    {
        // Невалидный JSON от CLI не должен убивать весь turn
        JsonDocument doc;
        try { doc = JsonDocument.Parse(line); }
        catch (JsonException) { return; }

        using (doc)
        {
        var root = doc.RootElement;

        if (!root.TryGetProperty("type", out var typeProp)) return;

        // Ход активен и получил событие от прогона — процесс жив и обрабатывает ход. Без
        // этого флага смерть same-process прогона до ЛЮБОГО события неотличима от гонки TOCTOU
        // (запись в stdin прошла, но CLI уже завершается), и ретрай работал бы даже на обрыв
        // посреди хода. Сбрасывается в TrySubmitTurn — поэтому между ходами не срабатывает.
        //
        // НО событие должно принадлежать САМОМУ ходу. Пока SkipResults>0, поток выдаёт хвост
        // ход-продолжения CLI — его ответ на task-notification, начатый ДО нашего submit'а
        // (TrySubmitTurn при ContinuationActive делает SkipResults++). Эти строки чужие нашему
        // ходу: они доказывают, что процесс жив, но НЕ что он взялся за наше сообщение в stdin.
        // Их учёт взводил TurnGotEvent ложно — продолжение заканчивалось, процесс умирал, не
        // тронув нашу очередь, и смерть уходила наружу как легитимный Unreachable вместо тихого
        // ретрая той же парой (инцидент 2026-08-10). result продолжения снимает SkipResults→0,
        // после чего события нашего хода взводят флаг как обычно.
        if (!run.TurnDone && Volatile.Read(ref run.SkipResults) == 0) run.TurnGotEvent = true;

        // Фактическая модель хода. Одной строкой на все виды событий: CLI называет её и в
        // system/init, и в message.model каждого ответа — разбор в TurnTelemetry.ModelFromEvent.
        // До этого в телеметрию шло намерение (EffectiveModel), а при пустом слоте — unknown.
        if (TurnTelemetry.ModelFromEvent(root) is { Length: > 0 } cliModel && cliModel != _turnCliModel)
        {
            _turnCliModel = cliModel;
            _turnActivity?.SetTag("model", cliModel);
        }

        // «done» — только по событию самого хода: хвост продолжения (SkipResults>0) чужой;
        // replay-эхо user-строки — вход в CLI, а не ответ модели: эхо нашего сообщения или
        // task-notification гасило «Запускаю…» (до init) или «Жду…» (после init) — дефект D1 смоука TS-10
        if (typeProp.GetString() != "system" && !IsReplayUserLine(root) && Volatile.Read(ref run.SkipResults) == 0)
        {
            var wasShown = _startPhaseShown;
            await EmitStartPhaseAsync("done");
            // За идущим ходом стоят ещё ходы — их «В очереди» снял этот done, вернём строку
            if (wasShown && Volatile.Read(ref _queuedTurns) > 1) await EmitStartPhaseAsync("queued");
        }

        switch (typeProp.GetString())
        {
            case "system":
                var sysSubtype = root.TryGetProperty("subtype", out var sst) ? sst.GetString() : null;
                if (sysSubtype == "init" && root.TryGetProperty("session_id", out var sid))
                {
                    NoteInit();
                    var isResume = Info.ClaudeSessionId is not null;
                    Info.ClaudeSessionId = sid.GetString();
                    var model = root.TryGetProperty("model", out var m) ? m.GetString() ?? "" : "";
                    var cwd = root.TryGetProperty("cwd", out var cw) && cw.ValueKind == JsonValueKind.String ? cw.GetString() : null;
                    // Тот же cwd, чем дальше строится ридер этого прогона: он нужен и доказательству
                    // доставки (точный путь транскрипта), а не только ридеру.
                    _runCwd = cwd ?? _runCwd;
                    var hasTools = root.TryGetProperty("tools", out var tl) && tl.ValueKind == JsonValueKind.Array;
                    var toolCount = hasTools ? tl.GetArrayLength() : 0;
                    // Имена инструментов — единственная часть «невидимого» слоя CLI, которую он
                    // сам про себя рассказывает: складываем их в снимок промпта хода
                    var toolNames = hasTools
                        ? tl.EnumerateArray().Select(t => t.GetString() ?? "").Where(n => n.Length > 0).ToList()
                        : [];
                    List<McpServerInfo>? mcp = null;
                    if (root.TryGetProperty("mcp_servers", out var ms) && ms.ValueKind == JsonValueKind.Array)
                    {
                        mcp = [];
                        foreach (var s in ms.EnumerateArray())
                        {
                            var name = s.TryGetProperty("name", out var n) ? n.GetString() ?? "" : "";
                            var status = s.TryGetProperty("status", out var st2) ? st2.GetString() ?? "" : "";
                            if (name.Length > 0) mcp.Add(new McpServerInfo(name, status));
                        }
                    }
                    // Дописываем состав инструментов в снимок текущего хода. init повторяется
                    // и на same-process ходах, и на ходах-продолжениях CLI — перезапись тем же
                    // составом безвредна. Снимок мог уехать по ретеншну: стор молча выйдет.
                    if (_currentSnapshotId is { } snapshotId && _events is not null)
                    {
                        try
                        {
                            _ = _events.PublishAsync(new PromptAssembled(
                                Turn: CurrentTurnContext(),
                                Prompt: string.Empty,
                                SectionKeys: [],
                                Snapshot: new PromptSnapshotPayload(
                                    PromptSnapshotPhase.Tools,
                                    SnapshotId: snapshotId,
                                    ToolNames: toolNames,
                                    McpServers: mcp)));
                        }
                        catch (Exception ex)
                        {
                            Console.Error.WriteLine($"[ClaudeSession] Состав инструментов в снимок не дописан: {ex.Message}");
                        }
                    }

                    await EmitStartPhaseAsync("waiting");
                    var worktree = ResolveTurnWorktree(cwd, _rootPath, _launcher);
                    await _onMessage(new SessionStartedMessage(
                        Info.ClaudeSessionId!, isResume, model, Info.Mode.ToWireToken(), cwd, toolCount, mcp,
                        Capabilities.Provider, Capabilities, worktree));

                    // Поток inline-сабагентов этого хода — из их транскриптов на диске.
                    // Same-process ход (init повторяется в том же процессе, контекст тот же) —
                    // ватчер переиспользуем: пересоздание помечало бы файлы «прочитанными
                    // целиком» и теряло хвост текста доживающих агентов. Иной контекст —
                    // дочитываем хвост (Drain) и только потом пересоздаём. Профиль прогона —
                    // часть контекста: новый процесс под другим CLAUDE_CONFIG_DIR (фолбэк сменил
                    // провайдера) пишет транскрипты в другую папку, старый ватчер с закешированной
                    // папкой их не увидит.
                    // Локальный проект: транскрипты на устройстве — живого потока субагентов и
                    // хвоста task-notification нет (фронт показывает причину по матрице,
                    // ProjectFeatures.LiveSubagents); завершения фоновых задач ловятся по stdout
                    // и TaskOutput, иначе прогон доживает до потолка BgLingerTimeout
                    if (_transcriptOnServer
                        && (_subagentWatcher is null
                            || !_subagentWatcher.Matches(cwd ?? _rootPath, Info.ClaudeSessionId!, _turnConfigRoot)))
                    {
                        if (_subagentWatcher is not null)
                        {
                            // Прогон прерван пользователем — отдельный класс в паспорте, по нему
                            // тексты директив и политика добиваний отличают «убит» от «замолчал».
                            if (_interruptedByUser) _subagentWatcher.MarkRunInterrupted();
                            await _subagentWatcher.DrainAsync();
                            _subagentWatcher.Dispose();
                        }
                        _subagentWatcher = new SubagentStreamWatcher(cwd ?? _rootPath, Info.ClaudeSessionId!, _onMessage,
                            Info.Id, _events, _turnContextWindow, preferredConfigRoot: _turnConfigRoot);
                        _subagentWatcher.Start();
                    }

                    // Ридер notification'ов — один на прогон (init повторяется на каждом ходе
                    // нового CLI; пересоздание сбросило бы офсет и пропустило завершения)
                    if (_transcriptTailer is null && _transcriptOnServer)
                    {
                        _transcriptTailer = new MainTranscriptTailer(
                            cwd ?? _rootPath, Info.ClaudeSessionId!, HandleTaskNotification);
                        // Наши mid-turn добавки — доставка основному агенту: не впитанный
                        // ходом enqueue ридера — тот же признак, что держит живой stdin для
                        // продолжения (см. MainTranscriptTailer.IsDeliveryToMainAgent).
                        _transcriptTailer.SetOwnMidTurnInputSource(IsAcceptedSteerText);
                        _transcriptTailer.Start();
                    }
                }
                else if (sysSubtype == "compact_boundary")
                {
                    // Claude свернул контекст — показываем разделитель
                    var meta = root.TryGetProperty("compact_metadata", out var cm) ? cm : default;
                    var trigger = meta.ValueKind == JsonValueKind.Object && meta.TryGetProperty("trigger", out var tr)
                        ? tr.GetString() ?? "auto" : "auto";
                    int? preTokens = meta.ValueKind == JsonValueKind.Object
                        && meta.TryGetProperty("pre_tokens", out var pt) && pt.TryGetInt32(out var ptv) ? ptv : null;
                    int? postTokens = meta.ValueKind == JsonValueKind.Object
                        && meta.TryGetProperty("post_tokens", out var pst) && pst.TryGetInt32(out var pstv) ? pstv : null;
                    await _onMessage(new CompactBoundaryMessage(trigger, preTokens, postTokens));
                    // После компакции оценки контекста НЕТ. post_tokens — размер свёрнутой ИСТОРИИ,
                    // а не контекст следующего хода: в него не входят системный промпт, определения
                    // инструментов и CLAUDE.md, которые в окно возвращаются. Замер на живом чате дал
                    // post=3.7k при 52k реального контекста следующего хода (frontend/src/lib/context.ts).
                    // Класть post_tokens в оценку — отравлять реестр ёмкости: ход сразу после компакции
                    // часто падает с overflow у потолка (summary + большой tool_result), и тогда
                    // RecordOverflow запомнил бы МИНИМУМ 3.7k на час, выпав модель из цепочек по всему
                    // процессу. Обнуляем безусловно: 0 = «оценки нет» — WouldFit уходит в fail-open,
                    // RecordOverflow отсекается guard'ом contextTokens<=0, ContextTokens в result
                    // остаётся пустым (фронтовый fresh: «оценка появится после следующего хода»), а
                    // реальное значение вернёт TrackContextTokens на первом же assistant-сообщении.
                    _lastContextTokens = 0;
                }
                else if (sysSubtype == "status")
                {
                    // Ход компакции: status=="compacting" — началась; compact_result — завершилась
                    var status = root.TryGetProperty("status", out var stv) && stv.ValueKind == JsonValueKind.String
                        ? stv.GetString() : null;
                    var compactResult = root.TryGetProperty("compact_result", out var crv) && crv.ValueKind == JsonValueKind.String
                        ? crv.GetString() : null;
                    var compactError = root.TryGetProperty("compact_error", out var cev) && cev.ValueKind == JsonValueKind.String
                        ? cev.GetString() : null;
                    if (status == "compacting" || compactResult is not null)
                        await _onMessage(new CompactStatusMessage(status, compactResult, compactError));
                }
                // Структурные события жизненного цикла фоновых агентов (CLI 2.1.220+) —
                // ПЕРВИЧНЫЙ источник учёта наравне с текстовыми путями (TrackBgLaunch,
                // <task-notification>, TaskOutput): несут готовую пару task_id↔tool_use_id
                // без регекс-разбора текста. Текстовые пути не удаляем — фолбэк для старых CLI.
                else if (sysSubtype == "task_started")
                {
                    // Фактический старт инструмента (Bash, агент) — для таймера карточки
                    if (HandleTaskStarted(run, root) is { } started)
                        await _onMessage(new ToolStartedMessage(started.ToolUseId));
                }
                // Ход сабагента: на каждый его вызов инструмента — живой прогресс карточки
                else if (sysSubtype == "task_progress")
                {
                    if (ParseTaskProgress(root) is { } progress) await _onMessage(progress);
                }
                else if (sysSubtype == "task_notification") HandleStructuredTaskNotification(run, root);
                else if (sysSubtype == "background_tasks_changed") HandleBackgroundTasksChanged(run, root);
                else if (sysSubtype == "api_retry")
                {
                    run.CliRetry = Accumulate(run.CliRetry, root);
                    // Решение «ждать или уходить по цепочке» — у оркестратора фолбэка: он знает
                    // порог и провайдера попытки. Повтор сабагента ход не обрывает.
                    if (!HasParentToolUseId(root)) await _onMessage(ParseApiRetry(root));
                }
                break;

            case "stream_event":
                NoteFirstEvent(root);
                NoteFirstContent(root);
                if (!HasParentToolUseId(root)) run.PreEchoResultLine = null;
                // Контент ОСНОВНОГО агента после конца хода — CLI начал ход-продолжение
                // (ответ на task-notification); его result не должен завершить будущий ход
                // (см. case "result"). Сообщения сабагентов (parent_tool_use_id) — это стрим
                // доживающих фоновых агентов, а не продолжение.
                if (run is { TurnDone: true, ContinuationActive: false } && !HasParentToolUseId(root))
                {
                    CorrTrace("continuation-start(stream_event)", Info.Id, run, root);
                    run.ContinuationActive = true;
                    _transcriptTailer?.ClearQueuedDeliveries();   // очередь доставлена этим ходом
                }
                await HandleStreamEventAsync(root);
                break;

            case "assistant":
                NoteFirstEvent(root);
                if (!HasParentToolUseId(root)) run.PreEchoResultLine = null;
                if (run is { TurnDone: true, ContinuationActive: false } && !HasParentToolUseId(root))
                {
                    CorrTrace("continuation-start(assistant)", Info.Id, run, root);
                    run.ContinuationActive = true;
                    _transcriptTailer?.ClearQueuedDeliveries();
                }
                if (await AbortOnToolUseAfterStdinClosedAsync(run, root)) break;
                TrackContextTokens(root);
                // Живое заполнение контекста — клиенту сразу, не дожидаясь result (кольцо в шапке
                // чата). Только основной агент: у субагентов свой контекст (TrackContextTokens их
                // и так пропускает, но _lastContextTokens хранит прошлое значение — не шлём его повторно).
                if (!HasParentToolUseId(root) && _lastContextTokens > 0)
                    await _onMessage(new ContextUsageMessage(_lastContextTokens));
                // Страховка диагностики prompt cache: если message_start не принёс diagnostics,
                // причина промаха берётся из строки assistant того же вызова (см. TrackPromptCacheMissFromAssistant).
                // TTL — тоже отсюда: в реальной форме потока ephemeral_* есть только в usage
                // строки assistant (см. TrackPromptCacheTtl).
                if (!HasParentToolUseId(root) && root.TryGetProperty("message", out var asstMsg)
                    && asstMsg.ValueKind == JsonValueKind.Object)
                {
                    if (asstMsg.TryGetProperty("usage", out var asstUsage) && asstUsage.ValueKind == JsonValueKind.Object)
                        TrackPromptCacheTtl(asstUsage);
                    TrackPromptCacheMissFromAssistant(asstMsg);
                }
                await HandleAssistantToolsAsync(run, root);
                break;

            case "result":
                // Результаты субагентов имеют parent_tool_use_id — не завершаем сессию по ним
                if (root.TryGetProperty("parent_tool_use_id", out var rPid) && rPid.ValueKind == JsonValueKind.String)
                    break;
                // Корреляция result ↔ ход: между ходами CLI ведёт собственные ходы-продолжения
                // (ответы на task-notification) со своими result'ами — их нельзя засчитывать
                // пользовательскому ходу. TurnDone=true → продолжение между ходами (ход никто
                // не ждёт); SkipResults>0 → продолжение шло в момент отправки текущего хода,
                // его result приходит первым (stdout последовательный) — пропускаем, result
                // самого хода будет следующим.
                {
                    var contRun = run;
                    if (contRun.TurnDone)
                    {
                        CorrTrace("result-skip(turnDone)", Info.Id, contRun, root);
                        contRun.ContinuationActive = false;
                        // Хвост нашего эпизода (W2-STDIN): при принятых уточнениях этот result —
                        // ответ на то, что мы подсадили в живой ход. Он НЕ идёт в _onMessage
                        // (второй ResultMessage был бы дублем хода в ленте и двойным учётом),
                        // но его usage/duration_apiMs считаются ровно один раз и идут в вердикт.
                        // Без принятых уточнений — обычное ход-продолжение CLI, как раньше
                        // (метод сам видит пустой реестр и выходит no-op).
                        await TryCompleteSteerDeliveryAsync(contRun, root);
                        Console.WriteLine("[ClaudeSession] Result хода-продолжения CLI между ходами — пропущен");
                        CloseStdinIfIdle(contRun);
                        break;
                    }
                    if (contRun.PendingEchoUuid is not null)
                    {
                        // Наше сообщение ещё не принято CLI (эха нет) — это result «осиротевшего»
                        // task-notification или продолжения. Он же гасит один пропуск SkipResults:
                        // это то же самое событие, второй раз его не считаем.
                        CorrTrace("result-skip(preEcho)", Info.Id, contRun, root);
                        LogZeroTurnResult(root);
                        contRun.PreEchoResultLine = root.GetRawText();
                        if (Volatile.Read(ref contRun.SkipResults) > 0) Interlocked.Decrement(ref contRun.SkipResults);
                        contRun.ContinuationActive = false;
                        Console.WriteLine("[ClaudeSession] Result до эха нашего сообщения (чужой ход CLI) — пропущен");
                        break;
                    }
                    if (Volatile.Read(ref contRun.SkipResults) > 0)
                    {
                        CorrTrace("result-skip(skipResults)", Info.Id, contRun, root);
                        Interlocked.Decrement(ref contRun.SkipResults);
                        Console.WriteLine("[ClaudeSession] Result хода-продолжения CLI при ожидающем ходе — пропущен");
                        break;
                    }
                    CorrTrace("result-emit", Info.Id, contRun, root);
                    LogZeroTurnResult(root);
                }
                var subtype = root.TryGetProperty("subtype", out var st) ? st.GetString() ?? "success" : "success";
                // Числа читаем через безопасные хелперы: openrouter-совместимый поток шлёт
                // эти поля как JSON null (Anthropic — всегда число), а прямой GetInt64/GetDouble
                // на null кидает и роняет весь цикл чтения прогона (ход виснет без ответа).
                var durationMs = LongProp(root, "duration_ms");
                // Время в API: НАКОПИТЕЛЬНЫЙ счётчик за жизнь процесса CLI (как total_cost_usd),
                // а не время хода — здесь читаем сырой снимок, приращение хода считается ниже,
                // рядом с дельтой стоимости (см. TurnApiDelta). Ноль — «поле не пришло»
                // (сторонний поток его не шлёт).
                var apiMsRaw = LongProp(root, "duration_api_ms");
                var numTurns = IntProp(root, "num_turns");
                var apiErr = StatusProp(root, "api_error_status");
                List<string>? denials = null;
                if (root.TryGetProperty("permission_denials", out var pd) && pd.ValueKind == JsonValueKind.Array && pd.GetArrayLength() > 0)
                {
                    denials = [];
                    foreach (var x in pd.EnumerateArray())
                        denials.Add(x.TryGetProperty("tool_name", out var tnm) ? tnm.GetString() ?? "?" : "?");
                }
                // Расход хода. Две формы result:
                //  (1) modelUsage есть (Anthropic, с 24.09) — НАКОПЛЁННЫЙ итог сессии (CLI
                //      восстанавливает его на --resume): расход = дельта (текущий снимок − прошлый
                //      из Session.LastCostState); prev == null (первый ход) → сам снимок; смена csid
                //      (новый разговор/сброс/смена провайдера) → сам снимок; та же csid (включая
                //      уменьшение от гонки двух процессов CLI) → дельта (см. ComputeTurnDelta).
                //  (2) modelUsage нет (сторонний поток) — usage/total_cost_usd описывают ход как
                //      есть и не копятся: берём их без дельты, базу (Session.LastCostState) не трогаем.
                var currentCostState = BuildCostState(root);
                UsageInfo? usage;
                double? totalCost;
                string? usageModel;
                if (currentCostState.Models.Count > 0)
                {
                    (usage, totalCost, usageModel) = ComputeTurnDelta(currentCostState, PrevCostStateForDelta(currentCostState));
                }
                else
                {
                    usage = ParseUsage(root);
                    totalCost = DoubleProp(root, "total_cost_usd");
                    usageModel = ParseUsageModel(root);
                }
                if (IsEmptyNoopResult(numTurns, subtype, apiErr, denials, usage))
                {
                    // Пустой result CLI (ноль ходов модели, ноль токенов, success без api-ошибки
                    // и отказов) — служебный маркер «модель не вызывалась», а не ответ
                    // пользовательскому ходу. Так CLI завершает микро-ходы task-notification'ов
                    // на --resume и запуск без submit (ре-аттемпт фолбэком). До фикса такой
                    // result резолвил ход «успехом»: пользователь видел завершённый ход без
                    // ответа, а настоящий result хода затем скипался фильтром корреляции
                    // (инцидент 16.08.2026: ходы «Проверь»/«Ну как» по 280 мс с нулём токенов).
                    // Проглатываем: ход ждёт настоящего result; не придёт — процесс завершится
                    // и его смерть уйдёт наружу честной ошибкой/фолбэком.
                    Console.Error.WriteLine(
                        "[ClaudeSession] Пустой result CLI (numTurns=0, без вызова модели) не засчитан ответом ходу " +
                        $"(session {Info.Id}) — ждём настоящий result");
                    break;
                }
                // Ход получил свой result (success или error) — завершён, ре-аттемпт этого
                // текста уже не висящий: повторный ход с тем же текстом пойдёт обычным submit.
                _lastTurnResolved = true;
                // Персистим новый накопленный снимок (только реальный result, no-op выше
                // уже отфильтрован): процесс CLI перезапустится, а --resume восстановит этот
                // накопленный итог — он и есть база для дельты следующего хода. Только когда
                // modelUsage есть (накопленный итог); в стороннем потоке (без modelUsage) база
                // не меняется — накопленного итога в таком result нет.
                if (currentCostState.Models.Count > 0)
                    Info.LastCostState = currentCostState;
                // Время API хода = приращение накопительного счётчика (то же правило, что у дельты
                // стоимости): база живёт только с этим процессом (в транскрипт не пишется, на
                // --resume не восстанавливается). Сырой снимок становится базой только после
                // no-op-фильтра: микро-ход без вызова модели базу не двигает (как LastCostState выше).
                // Итог без поля (сторонний поток: 0) базу тоже не двигает — иначе следующий снимок
                // дал бы приращение, равное всему накопленному счётчику (минор ревью 3b85ad09).
                var turnApiMs = TurnApiDelta(apiMsRaw, run.LastApiMs);
                if (apiMsRaw > 0)
                    run.LastApiMs = apiMsRaw;
                // На стороннем эндпоинте CLI считает total_cost_usd по ценам Anthropic —
                // пересчитываем по ценам конфига модели (от дельты хода, не от накопленного
                // итога; нет цен → стоимость не показываем)
                if (_providers is not null && _providers.ResolveByModel(EffectiveModel) is not null)
                    totalCost = _providers.ComputeCost(EffectiveModel, usage);
                // API-ошибка (напр. 429 у провайдера): CLI отдаёт subtype=success, но is_error=true
                // и текст в result; синтетический assistant-текст не стримится дельтами —
                // без этого пользователь увидел бы пустой «успешный» ход
                var isErrorFlag = root.TryGetProperty("is_error", out var isErr) && isErr.ValueKind == JsonValueKind.True;
                if (isErrorFlag
                    && root.TryGetProperty("result", out var resText) && resText.ValueKind == JsonValueKind.String
                    && !string.IsNullOrWhiteSpace(resText.GetString()))
                {
                    // Распознанную перегрузку («API Error: 502 Upstream недоступен: Connection
                    // refused» шлюза на мёртвой локали) человек читает по-русски и честно:
                    // провайдер попытки IsLocal — TurnFailureText.ForCliError отдаёт
                    // LocalModelDown («Локальная модель не запущена»), а не «Модель перегружена»
                    // (дефект b11741fb). Нераспознанный текст показываем как есть — выдуманная
                    // формулировка ослепила бы диагностику.
                    var rawError = resText.GetString()!;
                    var providerIsLocal = _providers?.ResolveByModel(EffectiveModel) is { IsLocal: true };
                    var humanError = TurnFailureText.ForCliError(rawError, providerIsLocal);
                    await _onMessage(new ErrorMessage(humanError ?? rawError, ExpectResultFollows: true,
                        Details: humanError is null ? null : rawError));
                }
                // Отказ до вызова модели (error_during_execution): текста в result нет, причины —
                // в errors. Главная — --resume без транскрипта там, где идёт ход: без ошибки
                // человек увидел бы пустой провалившийся ход без объяснения
                else if (isErrorFlag && ResultErrors(root) is { Count: > 0 } resultErrors)
                {
                    var rawErrors = string.Join("\n", resultErrors);
                    await _onMessage(new ErrorMessage(TurnFailureText.ForResultErrors(resultErrors) ?? rawErrors,
                        ExpectResultFollows: true, Details: rawErrors));
                }
                // Статус Error/Active выставит SessionManager по ResultMessage
                var ctxTokens = _lastContextTokens > 0 ? _lastContextTokens : (int?)null;
                var promptCache = BuildPromptCacheState(usage);
                // usage/totalCost/usageModel — дельта хода (см. выше), не накопленный итог.
                // upstreamProvider/upstreamModel — фактический апстрим хода («учётка хода», SP1):
                // прямой прогон — ключ из стартового расчёта, шлюзовой — текущий маршрут токена
                var (upstreamProvider, upstreamModel) = UpstreamOfRun(run);
                await _onMessage(new ResultMessage(subtype, durationMs, numTurns, usage, totalCost, apiErr, denials, ctxTokens, usageModel, turnApiMs,
                    promptCache, upstreamProvider, upstreamModel));
                // OTel: метрика длительности хода (duration_ms из самого CLI — не пересчитываем)
                // и счётчик ошибок. Оба признака отказа сводит IsTurnFailure: без is_error
                // отказы провайдера (429) уходили в метрику как outcome=success — счётчик
                // ccs.llm.errors пустовал, а мгновенные отказные ходы занижали p95 duration.
                // Модель — фактическая (её назвал CLI), а не та, что просили: при пустом слоте
                // EffectiveModel равен null и метрика получала unknown вместо ответа на вопрос
                // «чем считали». Намерение остаётся фолбэком, если CLI модель не назвал.
                var turnFailed = TurnTelemetry.IsTurnFailure(subtype, isErrorFlag);
                TurnTelemetry.RecordTurnResult(durationMs, Info.Provider, _turnCliModel ?? EffectiveModel,
                    isError: turnFailed, apiErrorStatus: apiErr,
                    isSandboxed: _launcher.IsSandboxed);
                // Тот же исход — на спан: иначе в трейсах отказной ход неотличим от успешного
                TurnTelemetry.MarkTurnOutcome(_turnActivity, turnFailed, apiErr);
                // Сторож регресса prompt cache (ccs.prompt_cache.turns): причина промаха первого
                // вызова хода. Только родной Claude (promptCache != null) и только если первый
                // вызов в этом ходу был: TTL и якорь живут через ходы, и без проверки ход, упавший
                // до модели, ушёл бы в метрику «без промаха» и разбавил долю холодных стартов
                if (promptCache is not null && _turnFirstCallSeen)
                    TurnTelemetry.RecordPromptCacheTurn(promptCache.MissReason);
                // Ход завершён. Без живых фоновых задач закрываем stdin — CLI выйдет сам,
                // дальше ждём его не дольше ResultExitGrace. С ними stdin держим открытым:
                // прогон доживает (агенты работают внутри процесса) и готов принять
                // следующий совместимый ход. Result'ы ходов-продолжений CLI сюда не доходят —
                // отфильтрованы корреляцией выше.
                // Фоновая задача, завершившаяся посреди хода, уже вычеркнута из pending, но её
                // уведомление (или отчёт субагента) могло осесть в очереди CLI не впитанным —
                // тогда CLI доставит его ходом-продолжением сразу после этого result, и закрытый
                // stdin уронил бы продолжение вторым контуром (инцидент 15.10.2026, SubagentHandback)
                {
                    var doneRun = run;
                    doneRun.TurnDone = true;
                    if (doneRun.HasPendingBg)
                    {
                        int pendingCount;
                        lock (doneRun.PendingBg) pendingCount = doneRun.PendingBg.Count;
                        Console.WriteLine(
                            $"[ClaudeSession] Ход завершён, прогон доживает: фоновых задач {pendingCount}"
                            + (doneRun.PendingBgUnknown ? " (+неучтённые)" : ""));
                    }
                    else
                    {
                        // Впитавшееся уточнение хвост-продолжение не получит — вердикт
                        // выносится сразу на result (инцидент 14.12.2026, чат c5b96e2a), иначе
                        // окно ContinuationStartGrace держало бы чат в Working после
                        // показанного ответа. Недоставленные уведомления CLI раннему закрытию
                        // мешают: их реестр снимает вердикт, а окно продолжения должно дожить.
                        if (HasUnprovenSteers() && _transcriptTailer?.HasQueuedDeliveries() != true)
                            await TryCloseConsumedSteerEpisodeAsync(run);
                        if (HasUnprovenSteers())
                        {
                            // Неподтверждённые уточнения этого хода (W2-STDIN): их доставит
                            // ход-продолжение сразу после этого result — ему нужен живой
                            // permission-канал. Финализацию ХОДА это не держит: TurnTcs резолвится
                            // ниже, как обычно (держать финализацию над вердиктом — владение
                            // W3-JOURNAL); держится только прогон и его окно продолжения.
                            doneRun.HeldForQueuedDelivery = true;
                            Console.WriteLine(
                                "[ClaudeSession] Ход завершён, stdin держим: уточнения хода ещё не доказаны");
                        }
                        else if (_transcriptTailer?.HasQueuedDeliveries() == true)
                        {
                            // Окно старта продолжения — ContinuationStartGrace (stdin открыт); не
                            // начнётся — ватчдог погасит процесс молча
                            doneRun.HeldForQueuedDelivery = true;
                            Console.WriteLine("[ClaudeSession] Ход завершён, stdin держим: в очереди CLI недоставленное уведомление");
                        }
                        else CloseStdin(doneRun);
                    }
                    doneRun.TurnTcs.TrySetResult();
                }
                // Окно конца эпизода уточнения — после любой ветви, оставившей непрощённые id
                // (и с доживающими bg-агентами тоже: без потолка эпизод не закрылся бы никогда).
                // По истечении оставшиеся id закрываются Unproven ОДИН раз; пришедший позже
                // tail второго вердикта не даёт.
                if (HasUnprovenSteers()) _ = AwaitSteerTailAsync(run);
                // Гарантия исполнения одобренного плана: если ход завершился, а Claude так и не
                // приступил к правкам — дошлём команду на реализацию (следующий ход — без plan-режима)
                if (_awaitPlanExecution)
                {
                    var needFollowUp = !_sawToolSinceApprove && subtype != "error";
                    _awaitPlanExecution = false;
                    if (needFollowUp)
                    {
                        _forceNonPlanNextTurn = true;
                        _ = SendMessageAsync("Одобренный план согласован. Реализуй его полностью сейчас — без повторного планирования.");
                    }
                }
                break;

            case "user":
                // Эхо нашего сообщения: CLI взялся за него — всё, что было до, не наше.
                // Остальные isReplay-строки идут штатным путём (учёт task-notification).
                if (run.PendingEchoUuid is { } pendingUuid && IsOurEcho(root, pendingUuid))
                {
                    CorrTrace("echo", Info.Id, run, root);
                    run.PendingEchoUuid = null;
                    run.PreEchoResultLine = null;
                    Volatile.Write(ref run.SkipResults, 0);
                    run.ContinuationActive = false;
                    // CLI взялся за наш ход — поставленное до него он доставит в этом же ходе
                    _transcriptTailer?.ClearQueuedDeliveries();
                    // Вызовы модели до эха — ход-продолжение CLI, а не наш ход: его диагностика
                    // промаха про паузу между ходами ничего не говорит. Первый вызов нашего хода
                    // — после эха (сброс на старте хода остаётся для прогонов без эха).
                    ResetTurnPromptCacheMiss();
                    break;
                }
                // Эхо нашей mid-turn добавки (W2-STDIN): только сигнал «CLI взял строку».
                // Ни истории, ни баллона в ленту — текст человек уже видит оптимистично (приём
                // его писал), повторный UserMessageMessage был бы вторым баллоном. Ни конца
                // хода, ни трогания PendingEchoUuid/SkipResults: эхо добавки ничего не говорит о
                // корреляции идущего хода. Ни «Completed»: доказательство — uuid в транскрипте.
                if (NoteSteerEchoIfOurs(run, root))
                {
                    CorrTrace("steer-echo", Info.Id, run, root);
                    break;
                }
                await HandleUserMessageAsync(run, root);
                break;

            case "sdk_control_request":
                await HandlePermissionAsync(run, root);
                break;

            case "control_request":
                await HandleControlRequestAsync(run, root);
                break;

            case "rate_limit_event":
                await HandleRateLimitAsync(root);
                break;

            case "prompt_suggestion":
                await HandlePromptSuggestionAsync(root);
                break;
        }
        } // using (doc)
    }

    // Подсказка следующего сообщения (--prompt-suggestions): формат поля с текстом
    // официально не документирован — парсим снисходительно (suggestion/prompt/text,
    // строка или объект с теми же полями), непонятный payload пропускаем молча.
    private async Task HandlePromptSuggestionAsync(JsonElement root)
    {
        var text = ExtractSuggestionText(root);
        if (!string.IsNullOrWhiteSpace(text))
        {
            Console.WriteLine($"[ClaudeSession] prompt_suggestion: {Truncate(text.Trim(), 120)}");
            await _onMessage(new PromptSuggestionMessage(text.Trim()));
        }
        else
            // Формат события не документирован: если CLI сменил имя поля — увидим в логе
            Console.WriteLine($"[ClaudeSession] prompt_suggestion без распознанного текста: {Truncate(root.GetRawText(), 300)}");
    }

    private static string Truncate(string s, int max) =>
        s.Length <= max ? s : s[..max] + "…";

    private static string? ExtractSuggestionText(JsonElement root)
    {
        foreach (var key in (string[])["suggestion", "prompt", "text"])
        {
            if (!root.TryGetProperty(key, out var prop)) continue;
            switch (prop.ValueKind)
            {
                case JsonValueKind.String:
                    return prop.GetString();
                case JsonValueKind.Object:
                    var nested = ExtractSuggestionText(prop);
                    if (nested is not null) return nested;
                    break;
            }
        }
        return null;
    }

    // Сообщение принадлежит сабагенту (у CLI помечено parent_tool_use_id)
    private static bool HasParentToolUseId(JsonElement root) =>
        root.TryGetProperty("parent_tool_use_id", out var pid) && pid.ValueKind == JsonValueKind.String;

    // Мягкий лимит API: claude шлёт rate_limit_event и приостанавливается до сброса окна.
    // Разбор вынесен в ClaudeRateLimitParser (общий со стартовым прогревом подписок).
    private async Task HandleRateLimitAsync(JsonElement root)
    {
        TurnTelemetry.RecordRateLimit(Info.Provider, ClaudeRateLimitParser.ReadStatus(root));
        if (ClaudeRateLimitParser.TryParse(root, out var msg))
            await _onMessage(msg);
    }

    private async Task HandleUserMessageAsync(CliRun run, JsonElement root)
    {
        if (!root.TryGetProperty("message", out var msg)) return;
        if (!msg.TryGetProperty("content", out var content)) return;
        // Строковый content — служебные user-сообщения CLI (summary после компакта,
        // <local-command-stdout>, task-notification): не tool_result, в ленту не транслируем.
        // task-notification — завершение фоновой задачи, вычёркиваем её из pending прогона
        if (content.ValueKind == JsonValueKind.String)
        {
            HandleTaskNotification(content.GetString());
            return;
        }
        if (content.ValueKind != JsonValueKind.Array) return;

        foreach (var block in content.EnumerateArray())
        {
            if (!block.TryGetProperty("type", out var bt)) continue;
            if (bt.GetString() != "tool_result") continue;

            var toolUseId = block.TryGetProperty("tool_use_id", out var tuid) ? tuid.GetString() ?? "" : "";
            var isError = block.TryGetProperty("is_error", out var ie) && ie.GetBoolean();

            // Атрибуция file_changed: заявка на путь из tool_use подтверждается ТОЛЬКО здесь,
            // по успешному результату — упавшая правка (old_string не найден и т.п.) не должна
            // глушить настоящую параллельную правку того же файла в другой сессии
            if (_pendingFileClaims.TryRemove(toolUseId, out var claimedPath) && !isError)
                _fileChangeAttributor?.Claim(Info.Id, claimedPath);

            var resultContent = "";
            if (block.TryGetProperty("content", out var c))
            {
                if (c.ValueKind == JsonValueKind.String)
                    resultContent = c.GetString() ?? "";
                else if (c.ValueKind == JsonValueKind.Array)
                {
                    var sb = new System.Text.StringBuilder();
                    foreach (var cb in c.EnumerateArray())
                        if (cb.TryGetProperty("text", out var t))
                            sb.AppendLine(t.GetString());
                    resultContent = sb.ToString().TrimEnd();
                }
            }

            // Дочитываем транскрипты сабагентов ДО трансляции результата: весь текст сабагента
            // должен лечь в ленту раньше tool_result (и продолжения текста основного агента)
            if (_subagentWatcher is not null) await _subagentWatcher.DrainAsync();

            await _onMessage(new ToolResultMessage(toolUseId, resultContent, isError));

            // Запуск фоновой задачи (async-агент, resume через SendMessage, workflow) —
            // берём её id на учёт прогона: пока pending не пуст, процесс переживает ход
            TrackBgLaunch(run, toolUseId, resultContent, isError);

            // Обратная сторона: модель сама опросила результат фоновой задачи через TaskOutput —
            // это сигнал её завершения (Kimi и др. не ждут task-notification)
            if (!isError) HandleTaskOutputCompletion(run, resultContent);

            // Синхронный Task: его tool_result и есть конец агента — снимаем паспорт прогона.
            // Фоновый запуск сюда не попадает (TrackBgLaunch выше уже взял его на учёт) —
            // у него конец объявляет task-notification, а паспорт на старте был бы пустым.
            if (_subagentWatcher is { IsDisposed: false } doneWatcher && !IsBgPending(run, toolUseId))
                await doneWatcher.FinalizeAsync([toolUseId], "tool_result");

            // Если это результат Workflow с транскриптом — запускаем watcher. У локального
            // проекта папка workflow на устройстве: ватчера нет, карточка показывает причину
            // по матрице (ProjectFeatures.WorkflowView)
            if (_transcriptOnServer && !isError && resultContent.Contains("Transcript dir:"))
            {
                var m = System.Text.RegularExpressions.Regex.Match(resultContent, @"Transcript dir:\s*(.+)");
                if (m.Success)
                {
                    var transcriptDir = m.Groups[1].Value.Trim();
                    Console.WriteLine($"[WorkflowWatcher] старт: dir={transcriptDir} allowed={TranscriptRoots.IsPathAllowed(transcriptDir)}");
                    var watcher = new WorkflowWatcher(transcriptDir, toolUseId, _onMessage) { Owner = run };
                    lock (_workflowWatchers)
                    {
                        // Завершившиеся ватчеры диспозятся сами — чистим список, чтобы не рос
                        _workflowWatchers.RemoveAll(w => w.IsDisposed);
                        _workflowWatchers.Add(watcher);
                    }
                    watcher.Start();
                }
            }
        }
    }

    // Паттерны учёта фоновых задач. Id агентов у CLI бывают и hex (a4faf5af…), и base36
    // (br4ihb0jl) — берём общий алфавит [0-9a-zA-Z_-] (проверено live на CLI 2.1.212+)
    private static readonly System.Text.RegularExpressions.Regex BgAgentIdRe =
        new(@"agentId:\s*([0-9a-zA-Z_-]{6,})", System.Text.RegularExpressions.RegexOptions.Compiled);
    private static readonly System.Text.RegularExpressions.Regex BgResumedRe =
        new(@"Agent ""([0-9a-zA-Z_-]{6,})""", System.Text.RegularExpressions.RegexOptions.Compiled);
    private static readonly System.Text.RegularExpressions.Regex BgWorkflowRe =
        new(@"runId:\s*(wf_[0-9a-zA-Z_-]{4,})", System.Text.RegularExpressions.RegexOptions.Compiled);
    private static readonly System.Text.RegularExpressions.Regex TaskIdRe =
        new(@"<task-id>([^<]+)</task-id>", System.Text.RegularExpressions.RegexOptions.Compiled);
    // Опрос результата фоновой задачи инструментом TaskOutput: его tool_result несёт
    // <task_id>X</task_id> (подчёркивание, не дефис как у task-notification) и
    // <status>completed|failed…</status>. Некоторые модели (Kimi/Moonshot) не ждут
    // task-notification, а сами тянут результат через TaskOutput — это тоже сигнал завершения.
    private static readonly System.Text.RegularExpressions.Regex TaskOutputIdRe =
        new(@"<task_id>\s*([0-9a-zA-Z_-]{6,})\s*</task_id>", System.Text.RegularExpressions.RegexOptions.Compiled);
    private static readonly System.Text.RegularExpressions.Regex TaskOutputStatusRe =
        new(@"<status>\s*([a-zA-Z_]+)\s*</status>", System.Text.RegularExpressions.RegexOptions.Compiled);

    // Разбор tool_result инструмента TaskOutput → (agentId, aborted) при ТЕРМИНАЛЬНОМ статусе;
    // null — это не TaskOutput-результат либо агент ещё работает (running/pending/queued).
    // Чистая функция (вынесена ради юнит-тестов): без побочных эффектов и состояния прогона.
    internal static (string AgentId, bool Aborted)? ParseTaskOutputCompletion(string? content)
    {
        if (string.IsNullOrEmpty(content)) return null;
        var idm = TaskOutputIdRe.Match(content);
        if (!idm.Success) return null;
        var statusM = TaskOutputStatusRe.Match(content);
        if (!statusM.Success) return null;
        return statusM.Groups[1].Value.Trim().ToLowerInvariant() switch
        {
            "completed" => (idm.Groups[1].Value.Trim(), false),
            "failed" or "error" or "cancelled" or "canceled" => (idm.Groups[1].Value.Trim(), true),
            _ => null, // running / pending / queued — ещё не готов, ждём дальше
        };
    }

    // Разбор структурных сабтайпов system-события CLI 2.1.220+. Чистые функции (вынесены
    // ради юнит-тестов на реальных JSON-образцах CLI) — без побочных эффектов и состояния прогона.

    // task_started: (TaskId, ToolUseId) — null, если task_id или tool_use_id пустые/отсутствуют
    // (без tool_use_id привязать задачу к карточке в ленте нечем).
    internal static (string TaskId, string ToolUseId)? ParseTaskStarted(JsonElement root)
    {
        var taskId = StringProp(root, "task_id");
        var toolUseId = StringProp(root, "tool_use_id");
        return string.IsNullOrEmpty(taskId) || string.IsNullOrEmpty(toolUseId) ? null : (taskId, toolUseId);
    }

    // task_progress сабагента (живой образец CLI 2.1.287 — docs/research/tool-progress-2026-10.md):
    // что он делает сейчас (last_tool_name), сколько вызовов и сколько идёт (usage). Процента нет.
    // null — без tool_use_id привязать к карточке нечем
    internal static ToolProgressMessage? ParseTaskProgress(JsonElement root)
    {
        var toolUseId = StringProp(root, "tool_use_id");
        if (string.IsNullOrEmpty(toolUseId)) return null;
        int? toolUses = null;
        long? durationMs = null;
        if (root.TryGetProperty("usage", out var usage) && usage.ValueKind == JsonValueKind.Object)
        {
            // Только через IntProp/LongProp: null или строка в usage иначе роняет цикл чтения.
            // Отрицательный дефолт — признак «поля нет или оно не число»
            if (IntProp(usage, "tool_uses", -1) is >= 0 and var n) toolUses = n;
            if (LongProp(usage, "duration_ms", -1) is >= 0 and var ms) durationMs = ms;
        }
        var description = StringProp(root, "description");
        var lastTool = StringProp(root, "last_tool_name");
        return new ToolProgressMessage(toolUseId, Stage: "working",
            Label: string.IsNullOrWhiteSpace(description) ? null : description,
            LastTool: string.IsNullOrWhiteSpace(lastTool) ? null : lastTool,
            ToolUses: toolUses, DurationMs: durationMs);
    }

    // task_notification (структурный): (TaskId, ToolUseId?, Aborted) — null, если task_id
    // отсутствует. Aborted = статус не "completed" (failed/stopped и любой нераспознанный
    // считаем обрывом — тот же принцип, что и у ParseTaskOutputCompletion).
    internal static (string TaskId, string? ToolUseId, bool Aborted)? ParseTaskNotification(JsonElement root)
    {
        var taskId = StringProp(root, "task_id");
        return string.IsNullOrEmpty(taskId) ? null : (taskId, StringProp(root, "tool_use_id"), StringProp(root, "status") != "completed");
    }

    // task_started про АГЕНТА, а не про фоновую команду: у сабагентской задачи CLI кладёт в
    // событие непустой subagent_type (в живом образце — "general-purpose"), у Bash с
    // run_in_background его нет. Признак нужен вдобавок к собственному учёту запусков: агент,
    // поднятый мимо HandleAssistantToolsAsync (например, вложенный), иначе не зажёг бы значок.
    // Значения task_type намеренно не разбираем — их состав не проверен на живом CLI.
    internal static bool IsAgenticTaskStarted(JsonElement root) =>
        !string.IsNullOrEmpty(StringProp(root, "subagent_type"));

    // background_tasks_changed: true — массив tasks присутствует и пуст. Единственное
    // безопасное применение этого события (см. HandleBackgroundTasksChanged) — остальные
    // его формы (непустой список) намеренно не разбираем.
    internal static bool IsBackgroundTasksEmptySnapshot(JsonElement root) =>
        root.TryGetProperty("tasks", out var tasks) && tasks.ValueKind == JsonValueKind.Array && tasks.GetArrayLength() == 0;

    // Учёт запуска фоновой задачи по tool_result: async-агент — «Async agent launched …
    // agentId: X», возобновление — «Agent "X" … resumed from transcript in the background»,
    // workflow — «runId: wf_…». Структурный кандидат (run_in_background/Workflow из
    // HandleAssistantToolsAsync) без распарсенного id → PendingBgUnknown: точный учёт
    // потерян, доживание прогона ограничится только потолком BgLingerTimeout.
    internal static bool IsBgCapableTool(string toolName) =>
        toolName is "Agent" or "Task" or "SendMessage" or "Workflow";

    internal static bool HasBgLaunchMarker(string content) =>
        content.Contains("Async agent launched", StringComparison.Ordinal)
        || content.Contains("resumed from transcript in the background", StringComparison.Ordinal)
        || content.Contains("Transcript dir:", StringComparison.Ordinal);

    private void TrackBgLaunch(CliRun run, string toolUseId, string content, bool isError)
    {
        bool candidate, bgCapable;
        lock (run.PendingBg)
        {
            candidate = run.BgLaunchCandidates.Remove(toolUseId);
            bgCapable = run.BgCapableToolUses.Remove(toolUseId);
        }
        if (isError) return;

        // Гейт по маркерам запуска: без него агентский id пришлось бы искать в любом
        // tool_result (Bash с логами нашего же продукта дал бы ложный pending навсегда).
        // Маркеры — только в результате инструмента, умеющего запускать фон: дамп чужого
        // транскрипта PowerShell'ом несёт ту же строку «Async agent launched … agentId:»
        var launchLike = candidate || (bgCapable && HasBgLaunchMarker(content));
        if (!launchLike) return;

        var m = BgAgentIdRe.Match(content);
        if (!m.Success) m = BgWorkflowRe.Match(content);
        if (!m.Success && content.Contains("in the background", StringComparison.Ordinal))
            m = BgResumedRe.Match(content);
        if (m.Success)
        {
            run.BgTasksEmptySnapshot = false;   // старт новой задачи отменяет «работать некому»
            lock (run.PendingBg)
            {
                run.PendingBg[m.Groups[1].Value] = toolUseId;
                // Маркеры, по которым сюда попадают, бывают только у агента и воркфлоу —
                // задача агентская даже если её запуск проехал мимо учёта кандидатов
                run.AgenticBgToolUses.Add(toolUseId);
            }
        }
        else if (candidate)
        {
            run.PendingBgUnknown = true;
            lock (run.PendingBg) run.UnknownBgToolUses.Add(toolUseId);
        }
        PublishBgPresence(run);
    }

    // Наружу («у чата есть живые фоновые агенты») — ЕДИНСТВЕННАЯ точка публикации: её зовут
    // после КАЖДОЙ мутации набора фоновых задач, а событие уходит только когда значение
    // реально сменилось (переход 0↔N). Так не приходится угадывать «те самые» места: учёт
    // ведут семь разных путей (текстовый TrackBgLaunch, структурные task_started /
    // task_notification / background_tasks_changed, TaskOutput, финализация прогона).
    //
    // ПОРЯДОК ДОСТАВКИ — ИНВАРИАНТ: фронт (agentsPresence.setPresence) применяет событие
    // безусловно, без версии, поэтому если два события одного прогона (true, затем false)
    // доставлены в обратном порядке, клиент останется в true — следующего события не будет,
    // значок агентов залипнет до перезагрузки списка. Раньше рассылка шла через независимые
    // `_ = Task.Run(...)`, и ThreadPool под нагрузкой выполнял их в произвольном порядке.
    //
    // Решение — последовательная цепочка публикаций на CliRun: под локом (PendingBg) ВПРИТЫК
    // к вычислению state добавляем колбэк к `PresenceTail` через ContinueWith. Лок держит
    // обе операции атомарно (порядок вычисления И порядок постановки в очередь одинаковы),
    // а сам колбэк отрабатывает ВНЕ лока — поэтому SessionManager._saveLock не образует с
    // нашим локом пару в обратном порядке (HasPendingBg берёт лок сам, на мгновение).
    private void PublishBgPresence(CliRun run)
    {
        bool agents, command;
        int state;
        lock (run.PendingBg)
        {
            agents = run.HasTrackedBg;
            command = run.HasTrackedCommandBg;
            // Оба вида в одном гейте: у чата с агентом И дев-сервером завершение агента меняет
            // только первый бит, и раздельные гейты слали бы два события об одном состоянии
            state = (agents ? 1 : 0) | (command ? 2 : 0);
            if (run.BgPresencePublished == state) return;
            // Сначала видимое состояние (тест и внешние наблюдатели читают через
            // Interlocked/Volatile), потом цепочка — иначе наблюдатель мог бы увидеть
            // новое состояние раньше, чем публикация поставлена в очередь.
            Interlocked.Exchange(ref run.BgPresencePublished, state);
            // ContinueWith только регистрирует колбэк; сам он отработает после `prev` —
            // последовательная цепочка, FIFO на уровне прогона гарантирован.
            var prev = run.PresenceTail;
            // async-колбэк + Unwrap(): следующая публикация стартует строго после ВНУТРЕННЕЙ
            // рассылки (порядок доставки сохраняется), при этом поток пула не блокируется на
            // время рассылки — раньше `GetAwaiter().GetResult()` на `_onMessage` занимал
            // поток на всю длительность записи под SessionManager._saveLock (sessions.json на
            // проде — 1.7 МБ), а публикаций присутствия на одной смене состояния — семь путей
            var next = prev.ContinueWith(async _ =>
            {
                try
                {
                    await _onMessage(new BgAgentsPresenceMessage(agents, command));
                }
                catch (Exception ex)
                {
                    Console.Error.WriteLine($"[ClaudeSession] bg_agents_presence не разослан: {ex.Message}");
                }
            }, TaskScheduler.Default).Unwrap();
            run.PresenceTail = next;
        }
    }

    // Этот tool_use — фоновый агент, который только запустился и ещё работает? Учёт ведут
    // и структурное событие task_started, и текстовый TrackBgLaunch, и кандидаты запуска.
    private static bool IsBgPending(CliRun run, string toolUseId)
    {
        lock (run.PendingBg)
            return run.PendingBg.ContainsValue(toolUseId)
                || run.UnknownBgToolUses.Contains(toolUseId)
                || run.BgLaunchCandidates.Contains(toolUseId);
    }

    // Общая точка завершения фоновой(ых) задачи(задач): дочитывает хвост сабагента (финальный
    // текст должен лечь в ленту РАНЬШЕ индикатора завершения) и шлёт клиентам bg_agent_done.
    // Переиспользуется всеми путями завершения: task-notification (текстовый и структурный),
    // TaskOutput-опрос, смерть процесса (FinalizeRunAsync — drainSubagent: false, там
    // _subagentWatcher либо уже продренирован и обнулён, либо принадлежит НОВОМУ прогону,
    // и трогать его нельзя). Снятие задачи из PendingBg/Unknown — забота вызывающего кода:
    // у путей разный способ поиска (регекс по тексту, словарный Remove по task_id,
    // bulk-очистка при обрыве прогона).
    private async Task CompleteBgTasksAsync(IReadOnlyList<string> toolUseIds, bool aborted, bool drainSubagent = true)
    {
        if (toolUseIds.Count == 0) return;
        // Паспорт прогона снимаем ровно здесь: это и есть момент, когда продукт объявляет
        // результат агента готовым (диагностика обрывов — см. SubagentRunLog). FinalizeAsync
        // дренирует ватчер сам, поэтому отдельный DrainAsync ему не нужен.
        if (drainSubagent && _subagentWatcher is { IsDisposed: false } watcher)
            await watcher.FinalizeAsync(toolUseIds, aborted ? "bg_aborted" : "bg_done");
        await _onMessage(new BgAgentDoneMessage(toolUseIds, Aborted: aborted));
    }

    // Уведомление CLI о завершении фоновых задач: user-ход со строковым content
    // <task-notification>…<task-id>X</task-id>… Вычёркиваем задачи из pending и шлём клиентам
    // bg_agent_done (карточки агентов переключаются из «работает» в «ответ готов» только
    // по этому событию). Stdin НЕ закрываем: task_notification запускает ход-продолжение CLI,
    // которому нужен живой stdin для permission-канала (can_use_tool → control_response) —
    // преждевременное закрытие роняло все tool-запросы продолжения с «Stream closed». Закрытие
    // выполнит result самого продолжения (case "result" → CloseStdinIfIdle); не начнётся —
    // процесс умрёт по ватчдогу (ContinuationStartGrace тишины).
    // Текстовый путь статус не несёт — завершение всегда считается успешным (Aborted: false);
    // структурный task_notification (HandleStructuredTaskNotification) точнее.
    private void HandleTaskNotification(string? text)
    {
        var run = _run;
        if (run is null || text is null
            || !text.Contains("<task-notification>", StringComparison.Ordinal)) return;
        List<string> doneTools = [];
        int removed, left;
        lock (run.PendingBg)
        {
            var before = run.PendingBg.Count;
            foreach (System.Text.RegularExpressions.Match m in TaskIdRe.Matches(text))
                if (run.PendingBg.Remove(m.Groups[1].Value.Trim(), out var toolUseId)
                    && !string.IsNullOrEmpty(toolUseId))
                    doneTools.Add(toolUseId);
            removed = before - run.PendingBg.Count;
            left = run.PendingBg.Count;
        }
        PublishBgPresence(run);
        if (removed > 0)
            Console.WriteLine($"[ClaudeSession] Фоновая задача завершилась ({removed} шт.), осталось {left}");
        if (doneTools.Count > 0)
            _ = Task.Run(async () =>
            {
                try { await CompleteBgTasksAsync(doneTools, aborted: false); }
                catch (Exception ex)
                {
                    Console.Error.WriteLine($"[ClaudeSession] bg_agent_done не разослан: {ex.Message}");
                }
            });
    }

    // Завершение фоновой задачи, замеченное по tool_result инструмента TaskOutput (модели,
    // которые сами опрашивают результат, а не ждут task-notification). Вычёркиваем агента
    // из pending и шлём bg_agent_done — иначе карточка консультации крутила бы спиннер вечно.
    // Идемпотентно: повторный опрос того же агента уже не найдёт его в pending и no-op.
    private void HandleTaskOutputCompletion(CliRun run, string content)
    {
        if (ParseTaskOutputCompletion(content) is not { } completion) return;
        var (agentId, aborted) = completion;

        string? doneTool;
        int left;
        lock (run.PendingBg)
        {
            run.PendingBg.Remove(agentId, out doneTool);
            left = run.PendingBg.Count;
        }
        PublishBgPresence(run);
        if (string.IsNullOrEmpty(doneTool)) return;

        Console.WriteLine($"[ClaudeSession] Фоновая задача завершилась через TaskOutput (aborted={aborted}), осталось {left}");
        var tool = doneTool;
        _ = Task.Run(async () =>
        {
            try { await CompleteBgTasksAsync([tool], aborted); }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"[ClaudeSession] bg_agent_done (TaskOutput) не разослан: {ex.Message}");
            }
        });
    }

    // Структурное событие CLI: старт фоновой задачи. Первичный (точный) источник учёта —
    // несёт готовую пару task_id↔tool_use_id, в отличие от TrackBgLaunch (регекс по тексту
    // tool_result). Идемпотентно: повторное/дублирующее событие того же task_id просто
    // перезапишет тем же значением; если tool_use_id уже был учтён как неизвестный (текстовый
    // путь не смог распарсить id) — снимаем его оттуда, чтобы карточка не осталась висеть
    // в UnknownBgToolUses и не закрылась дважды при финализации прогона.
    // Возвращает разобранную пару task_id↔tool_use_id (null — событие не разобралось),
    // чтобы вызывающий не парсил событие второй раз
    private (string TaskId, string ToolUseId)? HandleTaskStarted(CliRun run, JsonElement root)
    {
        if (ParseTaskStarted(root) is not { } started) return null;
        var (taskId, toolUseId) = started;
        run.BgTasksEmptySnapshot = false;   // старт новой задачи отменяет «работать некому»
        lock (run.PendingBg)
        {
            run.PendingBg[taskId] = toolUseId;
            run.BgLaunchCandidates.Remove(toolUseId);
            // Вид задачи: наш собственный учёт запуска (кандидат) либо subagent_type самого
            // события. Bash с run_in_background не даёт ни того, ни другого — он остаётся в
            // PendingBg (процесс держим), но значка агентов не зажигает
            if (IsAgenticTaskStarted(root)) run.AgenticBgToolUses.Add(toolUseId);
            if (run.UnknownBgToolUses.Remove(toolUseId) && run.UnknownBgToolUses.Count == 0)
                run.PendingBgUnknown = false;
        }
        PublishBgPresence(run);
        return started;
    }

    // Структурное событие CLI: завершение фоновой задачи (completed/failed/stopped) — точный
    // аналог текстового <task-notification>, но с готовым статусом (текстовый путь статус не
    // несёт и всегда считает завершение успешным). Fallback: если task_id не учтён в PendingBg
    // (запуск проехал мимо и структурного, и текстового пути), но tool_use_id ещё числится
    // кандидатом/неучтённым — закрываем карточку по нему всё равно, иначе она крутилась бы
    // вечно. Гейт по факту снятия: повторное событие уже закрытой задачи ничего не находит
    // ни в PendingBg, ни в BgLaunchCandidates/UnknownBgToolUses — done не шлём, чтобы не
    // задваивать карточку в UI.
    private void HandleStructuredTaskNotification(CliRun run, JsonElement root)
    {
        if (ParseTaskNotification(root) is not { } n) return;
        var (taskId, toolUseId, aborted) = n;

        string? doneTool;
        lock (run.PendingBg) run.PendingBg.Remove(taskId, out doneTool);

        if (string.IsNullOrEmpty(doneTool) && !string.IsNullOrEmpty(toolUseId))
        {
            bool wasTracked;
            lock (run.PendingBg)
            {
                wasTracked = run.BgLaunchCandidates.Remove(toolUseId);
                if (run.UnknownBgToolUses.Remove(toolUseId))
                {
                    wasTracked = true;
                    if (run.UnknownBgToolUses.Count == 0)
                        run.PendingBgUnknown = false;
                }
            }
            if (wasTracked) doneTool = toolUseId;
        }
        PublishBgPresence(run);
        if (string.IsNullOrEmpty(doneTool)) return;

        Console.WriteLine($"[ClaudeSession] Фоновая задача завершилась (структурно, aborted={aborted})");
        var tool = doneTool;
        _ = Task.Run(async () =>
        {
            try { await CompleteBgTasksAsync([tool], aborted); }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"[ClaudeSession] bg_agent_done (structured) не разослан: {ex.Message}");
            }
        });
    }

    // Структурное событие CLI: снэпшот живых фоновых задач. Единственное безопасное
    // применение — пустой tasks сбрасывает PendingBgUnknown (CLI сам подтвердил: неучтённых
    // задач больше нет). Карточки НЕ закрываем и PendingBg/UnknownBgToolUses не чистим здесь:
    // пустой снэпшот наблюдался живьём и ДО task_notification — закрытие карточек остаётся
    // за ним (и за финализацией прогона), не за этим событием.
    private void HandleBackgroundTasksChanged(CliRun run, JsonElement root)
    {
        if (!IsBackgroundTasksSnapshot(root)) return;
        var empty = IsBackgroundTasksEmptySnapshot(root);
        run.BgTasksEmptySnapshot = empty;
        if (empty) run.PendingBgUnknown = false;
        PublishBgPresence(run);
    }

    // Событие вообще несёт снэпшот задач (массив tasks на месте)? Непустой снэпшот —
    // такой же законный сигнал, как пустой: он снимает отметку «работать некому».
    internal static bool IsBackgroundTasksSnapshot(JsonElement root) =>
        root.TryGetProperty("tasks", out var tasks) && tasks.ValueKind == JsonValueKind.Array;

    private async Task HandleStreamEventAsync(JsonElement root)
    {
        // Стрим-события сабагента (если CLI вдруг начнёт их слать) не подмешиваем в текст
        // основного агента — его контент придёт целыми блоками в HandleAssistantToolsAsync
        if (root.TryGetProperty("parent_tool_use_id", out var sePid) && sePid.ValueKind == JsonValueKind.String)
            return;

        if (!root.TryGetProperty("event", out var evt)) return;
        if (!evt.TryGetProperty("type", out var et)) return;
        var eventType = et.GetString();
        var index = evt.TryGetProperty("index", out var ix) && ix.TryGetInt32(out var ixv) ? ixv : -1;

        // Заполнение контекста из message_delta. Anthropic кладёт входные токены и кэш уже в
        // message_start, и строка assistant на stdout их несёт; Strata (локальный стенд) шлёт в
        // message_start нули, а настоящие input/cache_read/cache_creation — только здесь, в
        // конце ответа. Строку assistant CLI собирает раньше, с нулями, и TrackContextTokens их
        // отбрасывал: у локальных ходов result.ContextTokens всегда был пуст, кольцо контекста в
        // шапке молчало (22.10.2026). Берём цифру из дельты — она одинаково верна для обоих.
        if (eventType == "message_delta" && evt.TryGetProperty("usage", out var deltaUsage)
            && deltaUsage.ValueKind == JsonValueKind.Object)
        {
            if (TrackContextUsage(deltaUsage) is { } ctx)
                await _onMessage(new ContextUsageMessage(ctx));
            return;
        }

        // Начало вызова основного агента: якорь последней записи кэша и — если это первый
        // вызов нашего хода — причина промаха из diagnostics (см. TrackPromptCache).
        if (eventType == "message_start" && evt.TryGetProperty("message", out var startMsg)
            && startMsg.ValueKind == JsonValueKind.Object)
        {
            TrackPromptCache(startMsg);
            return;
        }

        // Начало блока tool_use — показываем карточку сразу (до прихода полного assistant-сообщения)
        if (eventType == "content_block_start")
        {
            if (!evt.TryGetProperty("content_block", out var cb)) return;
            if (!cb.TryGetProperty("type", out var cbt) || cbt.GetString() != "tool_use") return;
            var id = cb.TryGetProperty("id", out var cid) ? cid.GetString() ?? "" : "";
            var name = cb.TryGetProperty("name", out var cn) ? cn.GetString() ?? "" : "";
            // Служебные инструменты не показываем: AskUserQuestion/ExitPlanMode идут отдельными
            // карточками (вопрос/план), ToolSearch — внутренний механизм загрузки схем инструментов
            if (id.Length == 0 || name is "AskUserQuestion" or "ExitPlanMode" or "ToolSearch") return;
            _toolStream[index] = (id, new System.Text.StringBuilder());
            await _onMessage(new ToolUseMessage(id, name, new { }));
            return;
        }

        if (eventType == "content_block_stop") { _toolStream.TryRemove(index, out _); return; }

        if (eventType != "content_block_delta") return;
        if (!evt.TryGetProperty("delta", out var delta)) return;
        if (!delta.TryGetProperty("type", out var dt)) return;

        switch (dt.GetString())
        {
            case "text_delta":
                if (delta.TryGetProperty("text", out var text))
                    await _onMessage(new TextDeltaMessage(text.GetString() ?? ""));
                break;

            case "thinking_delta":
                if (delta.TryGetProperty("thinking", out var thinking))
                    await _onMessage(new ThinkingDeltaMessage(thinking.GetString() ?? ""));
                break;

            case "input_json_delta":
                if (_toolStream.TryGetValue(index, out var ts) && delta.TryGetProperty("partial_json", out var pj))
                {
                    ts.Sb.Append(pj.GetString());
                    await _onMessage(new ToolInputDeltaMessage(ts.Id, ts.Sb.ToString()));
                }
                break;
        }
    }

    private async Task HandleAssistantToolsAsync(CliRun run, JsonElement root)
    {
        if (!root.TryGetProperty("message", out var msg)) return;
        if (!msg.TryGetProperty("content", out var content)) return;

        // Сообщения субагента (Task) несут parent_tool_use_id на уровне строки — для вложенности
        var parentId = root.TryGetProperty("parent_tool_use_id", out var pid) && pid.ValueKind == JsonValueKind.String
            ? pid.GetString() : null;

        // Утечка вызова инструмента в текст (локальная модель): маркеры XML-формата вызова в
        // text-блоках ОСНОВНОГО агента. Вид зависит от состава сообщения: есть tool_use — хвост
        // (Tail, вызов после успешного tool_use, параметр мог потеряться), нет — вызов целиком
        // ушёл текстом (WholeCall). hasToolUse/lastToolName ведём в основном цикле: хвост по
        // определению идёт ПОСЛЕ успешного tool_use (tool_use раньше text-блока), а в
        // whole_call tool_use в сообщении нет — поэтому один проход по content достаточен.
        var hasToolUse = false;
        string? lastToolName = null;

        foreach (var block in content.EnumerateArray())
        {
            if (!block.TryGetProperty("type", out var bt)) continue;
            var blockType = bt.GetString();

            // Скрытое размышление — показываем плашку-плейсхолдер (только у основного агента:
            // от сабагента плейсхолдер попал бы в основную ленту)
            if (blockType == "redacted_thinking")
            {
                if (parentId is null) await _onMessage(new RedactedThinkingMessage());
                continue;
            }

            // tool_use: запоминаем, что в сообщении есть реальный вызов, и его имя (для tail).
            // Обновляем ДО проверки text-блоков: хвост утечки идёт после успешного tool_use.
            if (blockType == "tool_use")
            {
                hasToolUse = true;
                lastToolName = block.TryGetProperty("name", out var tn2) ? tn2.GetString() : null;
            }

            // Текст ОСНОВНОГО агента: ищем утечку вызова инструмента в текст (локальная модель,
            // vLLM qwen3_coder). Сабагенту не показываем: его text-блоки CLI в stdout не
            // транслирует (сюда приходят только его tool_use), полный поток эмитит
            // SubagentStreamWatcher из транскрипта.
            if (blockType == "text" && parentId is null)
            {
                var text = block.TryGetProperty("text", out var t) ? t.GetString() ?? "" : "";
                var sig = ClaudeHomeServer.Services.ToolCallLeakDetector.Detect(text);
                if (sig is not null)
                {
                    var kind = hasToolUse ? "tail" : "whole_call";
                    // Счётчик хода локальной модели (шов): итог уходит в LocalModelTurnSummary.
                    _leakSink?.NoteLeak(Info.Id, kind);
                    await _onMessage(new ToolCallLeakMessage(
                        kind,
                        hasToolUse ? lastToolName : null,
                        BuildLeakSnippet(text, sig),
                        ClaudeHomeServer.Services.ToolCallLeakDetector.ExtractToolName(text)));
                }
            }

            // Текст/thinking сабагента CLI в stdout НЕ транслирует (сюда приходят только его
            // tool_use) — полный поток эмитит SubagentStreamWatcher из транскрипта на диске.
            // Текстовые блоки основного агента пропускаем: они уже пришли дельтами stream_event.
            if (blockType != "tool_use") continue;

            var toolId = block.TryGetProperty("id", out var tid) ? tid.GetString() ?? "" : "";
            var toolName = block.TryGetProperty("name", out var tn) ? tn.GetString() ?? "" : "";
            var toolInput = block.TryGetProperty("input", out var ti)
                ? JsonSerializer.Deserialize<object>(ti.GetRawText())! : new object();

            // Атрибуция file_changed (см. FileChangeAttributor): путь запоминаем как ОЖИДАЮЩУЮ
            // заявку — подтвердим (Claim) только по успешному tool_result (HandleUserMessageAsync)
            // или снимем при отказе permission (HandleControlRequestAsync). Заявлять сразу здесь
            // нельзя: правка может быть отклонена пользователем или упасть с ошибкой (old_string
            // не найден и т.п.) — тогда чужая сессия, реально правящая тот же файл в те же 15с,
            // молча потеряла бы свою карточку из-за протухшей заявки несостоявшейся правки.
            if (_fileChangeAttributor is not null && toolId.Length > 0
                && ExtractFileWritePath(toolName, ti) is { Length: > 0 } fp)
                _pendingFileClaims[toolId] = Path.IsPathRooted(fp) ? fp : Path.Combine(_rootPath, fp);

            // Служебные инструменты не дублируем в ленте: AskUserQuestion/ExitPlanMode показываем
            // отдельными карточками (вопрос/план), ToolSearch — внутренняя загрузка схем инструментов
            if (toolName is "AskUserQuestion" or "ExitPlanMode" or "ToolSearch") continue;
            // После одобрения плана любой реальный инструмент означает, что Claude приступил к реализации
            if (_awaitPlanExecution) _sawToolSinceApprove = true;
            // Workflow по имени (без inline-script) → дописываем meta-блок скрипта, чтобы фронт
            // показал этапы (дотики фаз + N/M в тулбаре и карточке)
            if (toolName == "Workflow") toolInput = EnrichWorkflowInput(toolInput);

            // Кандидат в фоновые задачи прогона: Agent/Task с run_in_background или Workflow —
            // подтверждение запуска и id задачи придут в tool_result (TrackBgLaunch). Здесь же
            // запоминаем ВИД задачи: к моменту task_started кандидат уже снят с учёта, а по
            // самой задаче не отличить агента от Bash с run_in_background (см. AgenticBgToolUses)
            if (parentId is null && toolId.Length > 0
                && (toolName == "Workflow"
                    || (toolName is "Agent" or "Task" && block.TryGetProperty("input", out var inputEl)
                        && inputEl.TryGetProperty("run_in_background", out var bgEl)
                        && bgEl.ValueKind == JsonValueKind.True)))
                lock (run.PendingBg)
                {
                    run.BgLaunchCandidates.Add(toolId);
                    run.AgenticBgToolUses.Add(toolId);
                }
            // Agent без run_in_background CLI тоже может увести в фон — кандидатом его не
            // назвать, но маркер запуска в его результате искать обязаны
            if (parentId is null && toolId.Length > 0 && IsBgCapableTool(toolName))
                lock (run.PendingBg) run.BgCapableToolUses.Add(toolId);

            await _onMessage(new ToolUseMessage(toolId, toolName, toolInput, parentId));
        }

        // Ответ оборван по лимиту токенов (у сабагента — не показываем плашку в основной ленте)
        if (parentId is null && msg.TryGetProperty("stop_reason", out var stopReason)
            && stopReason.GetString() == "max_tokens")
            await _onMessage(new TruncatedMessage());
    }

    // Выдержка ушедшего в текст вызова: окно вокруг маркера, в одну строку, ≤ 200 символов.
    // Короткий контекст — чтобы директива повтора (SubagentPrompts.ResumeToolCallLeak) и
    // плашка на фронте не раздувались простынёй.
    internal static string BuildLeakSnippet(string text, string signature)
    {
        var idx = text.IndexOf(signature, StringComparison.Ordinal);
        var start = idx < 0 ? 0 : Math.Max(0, idx - 80);
        var end = idx < 0 ? text.Length : Math.Min(text.Length, idx + signature.Length + 120);
        var snippet = string.Join(' ', text[start..end].Split('\n', '\r').Select(s => s.Trim()));
        return snippet.Length <= 200 ? snippet : snippet[..200];
    }

    // Обогащение input вызова Workflow: сохранённый workflow запускается по имени
    // (Workflow({ name, args }) без script), а фронт достаёт meta.phases только из
    // input.script — этапы пропадали. Дописываем вырезанный блок `export const meta {…}`
    // того же скрипта, что исполнил CLI (workflows-каталог профиля этой сессии).
    private object EnrichWorkflowInput(object input)
    {
        if (input is not JsonElement el || el.ValueKind != JsonValueKind.Object) return input;
        // Inline-script уже есть (модель передала скрипт целиком) — не трогаем
        if (el.TryGetProperty("script", out _)) return input;
        if (!el.TryGetProperty("name", out var nameEl) || nameEl.ValueKind != JsonValueKind.String) return input;
        var name = nameEl.GetString();
        if (string.IsNullOrWhiteSpace(name)) return input;

        var metaBlock = WorkflowMetaResolver.TryGetMetaBlock(WorkflowScriptDirs(), name);
        if (metaBlock is null) return input;

        // Пересобираем input словарём: исходные поля (JsonElement) + script (строка meta-блока).
        // System.Text.Json сериализует смешанные значения штатно.
        var dict = new Dictionary<string, object?>();
        foreach (var p in el.EnumerateObject()) dict[p.Name] = p.Value;
        dict["script"] = metaBlock;
        return dict;
    }

    // Каталог workflow-скриптов профиля ЭТОГО хода (ровно тот файл, что исполняет CLI):
    // _cliConfigRoot приходит из SessionManager.ConfigRootFor — единственной точки, знающей
    // раскладку профилей (сторонний провайдер, подписка пула sub-*, песочница). Своя усечённая
    // копия этой логики знала только про провайдеров реестра и уводила ходы на подписке пула
    // в хостовый ~/.claude/workflows, куда однажды попали копии механик, перекодированные мимо
    // UTF-8: CLI исполнял правильный скрипт из профиля, а в карточку ехали кракозябры.
    private IReadOnlyList<string> WorkflowScriptDirs() =>
        _cliConfigRoot is { Length: > 0 } root
            ? [Path.Combine(root, "workflows")]
            : [WorkflowMetaResolver.GlobalWorkflowsDir];

    // Permission-запрос старого канала (sdk_control_request) — общий пайплайн DecidePermissionAsync
    private async Task HandlePermissionAsync(CliRun run, JsonElement root)
    {
        // Используем request_id из CLI — именно его ждёт claude в control_response
        var requestId = root.TryGetProperty("request_id", out var rid)
            ? rid.GetString() ?? Guid.NewGuid().ToString()
            : Guid.NewGuid().ToString();

        var toolName = root.TryGetProperty("tool_name", out var tn) ? tn.GetString() ?? "" : "";
        var inputEl = root.TryGetProperty("tool_input", out var ti) ? ti : default;
        var toolInput = inputEl.ValueKind != JsonValueKind.Undefined
            ? JsonSerializer.Deserialize<object>(inputEl.GetRawText())! : new object();

        var behavior = await DecidePermissionAsync(requestId, toolName, inputEl, toolInput);
        if (behavior == "cancelled") return; // Interrupt — процесс убит, отвечать некому

        // Без updated_input — CLI продолжает с исходным вводом (см. HandleControlRequestAsync)
        var response = JsonSerializer.Serialize(new
        {
            type = "control_response",
            behavior
        });
        WriteLineToStdin(response, run.Process);
    }

    // Размер контекста последнего запроса к API. usage у assistant-сообщения относится к ОДНОМУ
    // запросу (в отличие от result, где всё сложено за ход), поэтому сумма входных токенов здесь
    // и есть текущее заполнение окна. Сабагентов пропускаем: у них свой контекст, к окну
    // основной сессии отношения не имеющий.
    // internal (а не private) ради теста одноразовости BareMode-сторожа: он подаёт
    // assistant-сообщение с usage напрямую, минуя запуск настоящего CLI.
    // Сумма входных токенов usage (input + cache_read + cache_creation) = текущее заполнение
    // окна; > 0 — запоминаем и возвращаем, иначе null (нули message_start у Strata, пустой usage).
    internal int? TrackContextUsage(JsonElement usage)
    {
        var tokens = IntProp(usage, "input_tokens")
            + IntProp(usage, "cache_read_input_tokens")
            + IntProp(usage, "cache_creation_input_tokens");
        if (tokens <= 0) return null;
        _lastContextTokens = tokens;
        return tokens;
    }

    internal void TrackContextTokens(JsonElement root)
    {
        if (HasParentToolUseId(root)) return;
        if (!root.TryGetProperty("message", out var msg)) return;
        if (!msg.TryGetProperty("usage", out var u)) return;

        var tokens = TrackContextUsage(u) ?? 0;

        // Сторож на пропажу CLAUDE_CODE_DISABLE_CLAUDE_MDS: переменная не в claude --help,
        // в любом обновлении CLI она может исчезнуть/сменить имя. На первом ходу BareMode
        // входные токены сравниваем с ожидаемой базой (BareModeExpectedInputTokens), а не
        // с константой: поломка — это база ПЛЮС CLAUDE.md проекта. WARN делает её видимой.
        // Одноразовый в обе стороны: не сработал на первом ходу — дальше не проверяем.
        if (tokens > 0 && !_bareModeWatchdogFired && _lastBareModeApplied && SubmittedTurnSeq <= 1)
        {
            _bareModeWatchdogFired = true;
            var expected = BareModeExpectedInputTokens(_lastBareModeMapBytes, _lastTurnInputChars);
            var limit = expected + BareModeAlarmMarginTokens;
            if (tokens > limit)
            {
                Console.Error.WriteLine(
                    $"[ClaudeSession] BareMode-сторож: входные токены {tokens} на первом ходу " +
                    $"при ожидаемых до {limit} (база {expected}: карта {_lastBareModeMapBytes} Б, " +
                    $"тулсеты и MCP ≈ {BareModeFixedOverheadTokens}, текст хода {_lastTurnInputChars} симв.; " +
                    $"запас {BareModeAlarmMarginTokens}) — похоже, CLAUDE_CODE_DISABLE_CLAUDE_MDS " +
                    $"больше не работает (обновление CLI?); молчаливая автозагрузка CLAUDE.md проекта " +
                    $"раздувает контекст локальной модели");
            }
        }
    }

    // ── Состояние prompt cache для индикатора (фича «Индикатор prompt cache», шаг B-1) ──
    // Прочитанные/записанные токены — из usage result'а хода (ParseUsage уже их берёт);
    // якорь последней записи, TTL и причина промаха — по стриму основного агента. Причина — только
    // у ПЕРВОГО вызова после эха: вызовы до эха принадлежат ход-продолжению CLI (см. эхо-ветку
    // в HandleStreamJson), а дальнейшие вызовы того же хода уже греют префикс им же.
    private long? _promptCacheAnchorMs;
    private string? _promptCacheTtl;
    private bool _turnFirstCallSeen;
    private string? _turnFirstCallId;
    private PromptCacheMissReason _turnMissReason;
    private int? _turnMissedTokens;

    // Часы якоря: сервер ставит их по своим часам, в тестах подменяются ручными.
    internal TimeProvider PromptCacheClock { get; set; } = TimeProvider.System;

    // Сброс диагностики промаха хода — не всего состояния: якорь записи и TTL живут через
    // ходы, запись продолжения настоящая (отсюда и имя: сбрасывается только miss).
    private void ResetTurnPromptCacheMiss()
    {
        _turnFirstCallSeen = false;
        _turnFirstCallId = null;
        _turnMissReason = PromptCacheMissReason.None;
        _turnMissedTokens = null;
    }

    // message — объект message из stream_event/message_start основного агента (сабагентов
    // отсекает HandleStreamEventAsync: у них свой кэш). Якорь — время прихода message_start
    // вызова, который ЧИТАЛ или ПИСАЛ кэш: API продлевает TTL записи и при попадании в чтение,
    // поэтому отсчёт идёт от последнего касания. Это ближайшая к началу запроса точка, которую
    // видит сервер. Строку assistant якорь не двигает: она приходит после генерации и
    // сдвинула бы отсчёт на время ответа (для неё — TTL и страховка причины ниже).
    private void TrackPromptCache(JsonElement message)
    {
        if (message.TryGetProperty("usage", out var u) && u.ValueKind == JsonValueKind.Object)
        {
            if (IntProp(u, "cache_creation_input_tokens") > 0 || IntProp(u, "cache_read_input_tokens") > 0)
                _promptCacheAnchorMs = PromptCacheClock.GetUtcNow().ToUnixTimeMilliseconds();
            TrackPromptCacheTtl(u);
        }

        if (_turnFirstCallSeen) return;
        _turnFirstCallSeen = true;
        _turnFirstCallId = message.TryGetProperty("id", out var id) && id.ValueKind == JsonValueKind.String
            ? id.GetString() : null;
        var (reason, missed) = ParseCacheMissReason(message);
        _turnMissReason = reason;
        _turnMissedTokens = missed;
    }

    // TTL последней записи: вызов, который только читал, наследует его — ephemeral_* в его
    // usage описывает используемую запись кэша. Разбивка может прийти и в message_start, и
    // только в строке assistant — поэтому зовётся с обеих сторон.
    private void TrackPromptCacheTtl(JsonElement usage)
    {
        if (!usage.TryGetProperty("cache_creation", out var cc) || cc.ValueKind != JsonValueKind.Object) return;
        if (IntProp(cc, "ephemeral_1h_input_tokens") > 0) _promptCacheTtl = "1h";
        else if (IntProp(cc, "ephemeral_5m_input_tokens") > 0) _promptCacheTtl = "5m";
    }

    // Второй источник диагностики (страховка, дешёвая): если message_start не принёс
    // diagnostics, причина промаха берётся из строки assistant ТОГО ЖЕ вызова — по id
    // сообщения, чтобы промах последующего вызова хода (его уже греет тул-луп) не считался
    // промахом между ходами. Якорь здесь не двигается; TTL — заботится вызывающий (case
    // "assistant" выше), здесь только причина.
    private void TrackPromptCacheMissFromAssistant(JsonElement message)
    {
        if (!_turnFirstCallSeen || _turnMissReason != PromptCacheMissReason.None) return;
        var id = message.TryGetProperty("id", out var idEl) && idEl.ValueKind == JsonValueKind.String
            ? idEl.GetString() : null;
        if (id != _turnFirstCallId) return;
        var (reason, missed) = ParseCacheMissReason(message);
        if (reason == PromptCacheMissReason.None) return;
        _turnMissReason = reason;
        _turnMissedTokens = missed;
    }

    // diagnostics.cache_miss_reason.type и cache_missed_input_tokens: известные причины —
    // по формулировкам origin (bdf2c9bbd); незнакомый type — «причина неизвестна», а не
    // потеря (осознанно: новый тип API не приравнивается к известным); diagnostics нет —
    // промаха не было.
    private static (PromptCacheMissReason Reason, int? MissedTokens) ParseCacheMissReason(JsonElement message)
    {
        if (!message.TryGetProperty("diagnostics", out var d) || d.ValueKind != JsonValueKind.Object)
            return (PromptCacheMissReason.None, null);
        if (!d.TryGetProperty("cache_miss_reason", out var r) || r.ValueKind != JsonValueKind.Object)
            return (PromptCacheMissReason.None, null);
        var type = r.TryGetProperty("type", out var t) && t.ValueKind == JsonValueKind.String ? t.GetString() : null;
        int? missed = IntProp(r, "cache_missed_input_tokens") is > 0 and var m ? m : null;
        return type switch
        {
            "system_changed" => (PromptCacheMissReason.SystemChanged, missed),
            "messages_changed" => (PromptCacheMissReason.MessagesChanged, missed),
            "previous_message_not_found" => (PromptCacheMissReason.PreviousMessageNotFound, missed),
            "model_changed" => (PromptCacheMissReason.ModelChanged, missed),
            "tools_changed" => (PromptCacheMissReason.ToolsChanged, missed),
            "unavailable" => (PromptCacheMissReason.Unavailable, missed),
            null or "" => (PromptCacheMissReason.None, null),
            _ => (PromptCacheMissReason.Unavailable, missed),
        };
    }

    // Поле PromptCache для result хода: null, если сигнала кэша нет вовсе — такое result
    // остаётся без поля (не пустой объект). Явный null-гвард для не-claude провайдеров:
    // у сторонних своя семантика кэша без TTL, а ephemeral_* в их потоке — эхо CLI (образец —
    // BuildPromptCacheInfo в origin, dcf876821); локальный движок идёт мимо ClaudeSession.
    private PromptCacheState? BuildPromptCacheState(UsageInfo? usage)
    {
        if (_providers?.ResolveByModel(EffectiveModel) is not null) return null;
        int read = usage?.CacheReadTokens ?? 0;
        int written = usage?.CacheCreationTokens ?? 0;
        if (read == 0 && written == 0 && _promptCacheAnchorMs is null && _promptCacheTtl is null
            && _turnMissReason == PromptCacheMissReason.None && _turnMissedTokens is null)
            return null;
        return new PromptCacheState(read, written, _promptCacheAnchorMs, _promptCacheTtl, _turnMissedTokens, _turnMissReason);
    }

    // Оценка токенов по объёму текста. Грубость намеренная: сторож ловит РАЗНИЦУ
    // в 18 000 токенов (CLAUDE.md проекта), а не считает биллинг. Три — для русского
    // UTF-8 (два байта на букву) оценка сверху по байтам карты и снизу по символам хода.
    private const int CharsPerTokenEstimate = 3;

    // Фиксированная часть входа BareMode-хода, от карты не зависящая: системный промпт
    // самого CLI, схемы BareTools (шесть инструментов = 17 580 символов тела запроса,
    // замер 2026-09-15) и пять MCP-серверов из KeepMcpServers. Получена как остаток по
    // фактуре прода: минимальный вход первого хода локального провайдера 15 802 токена
    // (лог 2026-09-20) минус карта 13,7 КБ ≈ 4 600 — около 11 200, округлено вверх.
    // Пересчитывать при заметном изменении BareTools/KeepMcpServers, а не при росте карты:
    // её вклад считается от файла.
    internal const int BareModeFixedOverheadTokens = 12_000;

    // Запас до тревоги. Настоящая поломка добавляет CLAUDE.md проекта (64 КБ ≈ 18 000
    // токенов) и перекрывает запас с зазором; погрешность оценки текста хода — нет.
    // Проверено на фактуре прода: все 58 срабатываний старого порога за 16–21.09
    // (15 802–25 532 токена при карте 13 727 Б) в этот запас укладываются.
    internal const int BareModeAlarmMarginTokens = 12_000;

    // Ожидаемый вход первого хода BareMode-сессии: карта + фиксированная часть + то,
    // что сервер сам положил в ход (системный блок и текст сообщения).
    internal static int BareModeExpectedInputTokens(long mapBytes, int turnInputChars)
        => (int)(Math.Max(0, mapBytes) / CharsPerTokenEstimate)
           + BareModeFixedOverheadTokens
           + Math.Max(0, turnInputChars) / CharsPerTokenEstimate;

    // Ход мог уйти в собственный git worktree через встроенный инструмент EnterWorktree —
    // это происходит мимо тумблера чата (Session.WorktreePath/SetWorktreeAsync), поэтому
    // фактический cwd из system/init сверяем с тем, что сервер сам передал в WorkingDirectory
    // при запуске процесса. rootPath уже учитывает штатное дерево чата (SessionManager.EffectiveRoot
    // подставляет Session.WorktreePath ДО старта процесса) — совпадение с ним тоже даёт null.
    internal static TurnWorktreeInfo? ResolveTurnWorktree(string? cwd, string rootPath, Execution.IProcessLauncher launcher)
    {
        if (string.IsNullOrEmpty(cwd)) return null;

        // Признак косметический (подпись в UI), а вызывается на каждом system/init у всех
        // пользователей — сбой нормализации пути (Path.GetFullPath внутри NormalizePath
        // кидает ArgumentException/NotSupportedException на не вполне обычных путях) не должен
        // ронять ход целиком: необработанное исключение здесь ушло бы в общий catch цикла чтения
        // прогона ДО отправки SessionStartedMessage — не проставился бы ClaudeSessionId и не
        // поднялись бы _subagentWatcher/_transcriptTailer. Деградация — как в BuildTurnMcpConfig.
        try
        {
            // В песочнице WorkingDirectory переводится в контейнерный путь при старте процесса
            // (DockerProcessRunner) — сверяем с тем же переводом, иначе КАЖДЫЙ ход в контейнере
            // ложно считался бы «чужим деревом» (cwd там всегда в другом пространстве путей)
            var expected = rootPath;
            if (launcher.IsSandboxed)
            {
                try { expected = launcher.Paths.ToRuntime(rootPath); }
                catch (InvalidOperationException) { /* непереводимый корень — сравниваем как есть */ }
            }

            if (PathNormalizer.NormalizePath(cwd) == PathNormalizer.NormalizePath(expected))
                return null;

            var trimmed = cwd.TrimEnd('/', '\\');
            var name = trimmed.Length > 0 ? Path.GetFileName(trimmed) : cwd;
            return new TurnWorktreeInfo(cwd, string.IsNullOrEmpty(name) ? cwd : name);
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[ClaudeSession] Не удалось определить дерево хода для cwd={cwd}: {ex.Message}");
            return null;
        }
    }

    // Токены хода из result. Основной источник — modelUsage: агрегат по ВСЕМ итерациям хода
    // (ключи — модели, поля camelCase), тогда как usage описывает только последнюю итерацию —
    // на многоитерационных ходах расходятся в разы, и стоимость у сторонних провайдеров
    // занижалась. Фолбэк на usage — если modelUsage отсутствует или пуст.
    internal static UsageInfo? ParseUsage(JsonElement root)
    {
        if (root.TryGetProperty("modelUsage", out var mu) && mu.ValueKind == JsonValueKind.Object)
        {
            int input = 0, output = 0, cacheRead = 0, cacheCreate = 0;
            var any = false;
            foreach (var m in mu.EnumerateObject())
            {
                if (m.Value.ValueKind != JsonValueKind.Object) continue;
                any = true;
                input += IntProp(m.Value, "inputTokens");
                output += IntProp(m.Value, "outputTokens");
                cacheRead += IntProp(m.Value, "cacheReadInputTokens");
                cacheCreate += IntProp(m.Value, "cacheCreationInputTokens");
            }
            if (any) return new UsageInfo(input, output, cacheRead, cacheCreate);
        }
        if (!root.TryGetProperty("usage", out var u)) return null;
        return new UsageInfo(
            IntProp(u, "input_tokens"),
            IntProp(u, "output_tokens"),
            IntProp(u, "cache_read_input_tokens"),
            IntProp(u, "cache_creation_input_tokens")
        );
    }

    // Доминирующая модель хода — ключ modelUsage с наибольшей суммой токенов (субагенты могли
    // считать другой моделью; аналитике расхода нужна главная). null — modelUsage отсутствует,
    // потребитель откатывается на модель сессии.
    internal static string? ParseUsageModel(JsonElement root)
    {
        if (!root.TryGetProperty("modelUsage", out var mu) || mu.ValueKind != JsonValueKind.Object)
            return null;
        string? best = null;
        long bestSum = -1;
        foreach (var m in mu.EnumerateObject())
        {
            if (m.Value.ValueKind != JsonValueKind.Object) continue;
            long sum = IntProp(m.Value, "inputTokens") + IntProp(m.Value, "outputTokens")
                + IntProp(m.Value, "cacheReadInputTokens") + IntProp(m.Value, "cacheCreationInputTokens");
            if (sum > bestSum)
            {
                bestSum = sum;
                best = m.Name;
            }
        }
        return best;
    }

    // --- Дельта хода (накопленный cost-state CLI, см. SessionCostState) ---
    //
    // С 24.09 claude CLI пишет в транскрипт записи {"type":"cost-state"} и на --resume
    // ВОССТАНАВЛИВАЕТ их, поэтому result.modelUsage/total_cost_usd — накопленный итог сессии
    // с момента её создания, а не расход одного хода. Расход хода = дельта между двумя
    // накопленными снимками (текущим и прошлым, хранимым в Session.LastCostState).

    // Снимок накопленного cost-state из result: modelUsage (по моделям) + total_cost_usd.
    // ClaudeSessionId — csid, к которому относится снимок (result.session_id): дельта хода
    // считается только внутри одной csid, а смена csid — новый накопленный итог с нуля.
    // Чистая функция — её же использует сторож-тест.
    internal static SessionCostState BuildCostState(JsonElement root)
    {
        var state = new SessionCostState();
        if (root.TryGetProperty("session_id", out var sid) && sid.ValueKind == JsonValueKind.String)
            state.ClaudeSessionId = sid.GetString();
        if (root.TryGetProperty("modelUsage", out var mu) && mu.ValueKind == JsonValueKind.Object)
        {
            foreach (var m in mu.EnumerateObject())
            {
                if (m.Value.ValueKind != JsonValueKind.Object) continue;
                state.Models[m.Name] = new ModelUsageSnapshot
                {
                    InputTokens = LongProp(m.Value, "inputTokens"),
                    OutputTokens = LongProp(m.Value, "outputTokens"),
                    CacheReadInputTokens = LongProp(m.Value, "cacheReadInputTokens"),
                    CacheCreationInputTokens = LongProp(m.Value, "cacheCreationInputTokens"),
                };
            }
        }
        state.TotalCostUsd = DoubleProp(root, "total_cost_usd");
        return state;
    }

    // Снимок накопленного cost-state из ЗАПИСИ транскрипта ({"type":"cost-state"}): modelUsage
    // (по моделям) + totalCostUSD. Поля camelCase (sessionId/totalCostUSD) — CLI пишет транскрипт
    // в своём формате, в отличие от result (session_id/total_cost_usd). Используется для засева
    // базы (Session.LastCostState) у чатов, у которых снимка ещё нет (созданы до фикса): последняя
    // cost-state-запись транскрипта = накопленный итог до текущего хода. Чистая функция.
    internal static SessionCostState BuildCostStateFromTranscript(JsonElement record)
    {
        var state = new SessionCostState();
        if (record.TryGetProperty("sessionId", out var sid) && sid.ValueKind == JsonValueKind.String)
            state.ClaudeSessionId = sid.GetString();
        if (record.TryGetProperty("modelUsage", out var mu) && mu.ValueKind == JsonValueKind.Object)
        {
            foreach (var m in mu.EnumerateObject())
            {
                if (m.Value.ValueKind != JsonValueKind.Object) continue;
                state.Models[m.Name] = new ModelUsageSnapshot
                {
                    InputTokens = LongProp(m.Value, "inputTokens"),
                    OutputTokens = LongProp(m.Value, "outputTokens"),
                    CacheReadInputTokens = LongProp(m.Value, "cacheReadInputTokens"),
                    CacheCreationInputTokens = LongProp(m.Value, "cacheCreationInputTokens"),
                };
            }
        }
        state.TotalCostUsd = DoubleProp(record, "totalCostUSD");
        return state;
    }

    // Агрегат снимка (сумма по всем моделям) → UsageInfo. Пустой снимок → null (как ParseUsage
    // без modelUsage/usage): потребитель понимает null как «токенов не было».
    internal static UsageInfo? AggregateUsage(SessionCostState state)
    {
        if (state.Models.Count == 0) return null;
        long input = 0, output = 0, cacheRead = 0, cacheCreate = 0;
        foreach (var m in state.Models.Values)
        {
            input += m.InputTokens;
            output += m.OutputTokens;
            cacheRead += m.CacheReadInputTokens;
            cacheCreate += m.CacheCreationInputTokens;
        }
        return new UsageInfo((int)Math.Clamp(input, int.MinValue, int.MaxValue),
            (int)Math.Clamp(output, int.MinValue, int.MaxValue),
            (int)Math.Clamp(cacheRead, int.MinValue, int.MaxValue),
            (int)Math.Clamp(cacheCreate, int.MinValue, int.MaxValue));
    }

    // Доминирующая модель снимка — модель с наибольшей суммой токенов (аналог ParseUsageModel,
    // но по снимку, а не по сырому result). null — моделей нет.
    internal static string? DominantModel(SessionCostState state)
    {
        string? best = null;
        long bestSum = -1;
        foreach (var (name, m) in state.Models)
        {
            long sum = m.InputTokens + m.OutputTokens + m.CacheReadInputTokens + m.CacheCreationInputTokens;
            if (sum > bestSum) { bestSum = sum; best = name; }
        }
        return best;
    }

    // Расход хода = дельта (current − prev) по каждой модели отдельно + по total_cost_usd.
    // prev == null (первый ход) — расход = сам current (накопленный итог с нуля).
    // СМЕНА csid (current ≠ prev: новый разговор/сброс/смена провайдера) — накопленный итог
    // начинается с нуля, дельта бессмысленна → расход = сам current.
    // ТА ЖЕ csid — дельта; уменьшение счётчика (два процесса CLI одной сессии пишут cost-state
    // вперемешку: фоновое продолжение, ре-аттемпт, ход-продолжение) → max(0, cur − prev) по
    // каждому полю, а не весь снимок: недосчёт пары процентов честнее, чем пересчёт всей истории.
    // Возвращает UsageInfo (агрегат дельты), стоимость дельты и доминирующую модель по дельте.
    // Чистая функция — её же использует сторож-тест.
    internal static (UsageInfo? Usage, double? Cost, string? Model) ComputeTurnDelta(
        SessionCostState current, SessionCostState? prev)
    {
        if (prev is null)
            return (AggregateUsage(current), current.TotalCostUsd, DominantModel(current));

        // Смена csid: накопленный итог новой csid начинается с нуля, весь снимок = расход.
        // (Форк — исключение: ветка наследует снимок родителя с ЧУЖОЙ csid, но это продолжение,
        // не смена; PrevCostStateForDelta нормализует csid базы, и дельта по совпавшим моделям
        // даёт ~0. См. PrevCostStateForDelta / SessionManager.BranchAsync.)
        if (!string.Equals(current.ClaudeSessionId, prev.ClaudeSessionId, StringComparison.Ordinal))
            return (AggregateUsage(current), current.TotalCostUsd, DominantModel(current));

        var delta = new SessionCostState { ClaudeSessionId = current.ClaudeSessionId };
        foreach (var (model, cur) in current.Models)
        {
            if (prev.Models.TryGetValue(model, out var pre))
            {
                // max(0, …): уменьшение счётчика (гонка двух процессов CLI) не даёт отрицательной
                // дельты, а весь снимок не засчитывает — недосчёт пары процентов честнее.
                delta.Models[model] = new ModelUsageSnapshot
                {
                    InputTokens = Math.Max(0, cur.InputTokens - pre.InputTokens),
                    OutputTokens = Math.Max(0, cur.OutputTokens - pre.OutputTokens),
                    CacheReadInputTokens = Math.Max(0, cur.CacheReadInputTokens - pre.CacheReadInputTokens),
                    CacheCreationInputTokens = Math.Max(0, cur.CacheCreationInputTokens - pre.CacheCreationInputTokens),
                };
            }
            else
            {
                delta.Models[model] = cur; // новая модель — весь её вклад
            }
        }
        double? cost = current.TotalCostUsd is double c2 && prev.TotalCostUsd is double p2
            ? Math.Max(0, c2 - p2)
            : current.TotalCostUsd; // один из итогов null — берём текущий (консервативно)
        return (AggregateUsage(delta), cost, DominantModel(delta));
    }

    // База для дельты хода. Обычный случай — Session.LastCostState как есть. Исключение — первый
    // ход форка: ветка наследует снимок родителя (SessionManager.BranchAsync) с ЧУЖОЙ csid, но
    // это продолжение (транскрипт ветки — копия префикса родителя), а не смена csid. Нормализуем
    // csid базы на csid текущего снимка (копией, не мутируя общий снимок родителя, который ветка
    // и родитель делят ссылкой), чтобы ComputeTurnDelta считал дельту, а не «весь снимок».
    internal SessionCostState? PrevCostStateForDelta(SessionCostState current)
    {
        var prev = Info.LastCostState;
        if (prev is null
            || Info.BranchedFromSessionId is null
            || string.Equals(current.ClaudeSessionId, prev.ClaudeSessionId, StringComparison.Ordinal))
            return prev;
        return new SessionCostState
        {
            ClaudeSessionId = current.ClaudeSessionId,
            Models = new Dictionary<string, ModelUsageSnapshot>(prev.Models),
            TotalCostUsd = prev.TotalCostUsd,
        };
    }

    // Время API хода = приращение накопительного duration_api_ms (тот же принцип, что у
    // ComputeTurnDelta для стоимости). Отличие от стоимости одно: счётчик не пишется в транскрипт
    // и на --resume не восстанавливается — новый процесс CLI начинает с нуля, поэтому база
    // (CliRun.LastApiMs) живёт ровно с процессом, а не с чатом.
    //   * поле не пришло (0 — сторонний поток его не шлёт) → null;
    //   * новый процесс (базы нет, или счётчик меньше прежнего) → сам снимок (итог с нуля);
    //   * тот же процесс → разница; нулевая разница (продолжение или микро-ход без вызова
    //     модели: счётчик не двигался) → null — знаменатель скорости ответа не выдумывается.
    // Чистая функция — её же используют тесты.
    internal static long? TurnApiDelta(long current, long? prev)
    {
        if (current <= 0) return null;
        if (prev is null || current < prev) return current;
        var d = current - prev;
        return d > 0 ? d : null;
    }

    // Безопасное чтение числовых полей stream-json. TryGetProperty возвращает true и для JSON
    // null, а Get*/TryGet* на НЕ-числовом элементе (Null/String) КИДАЮТ InvalidOperationException
    // (TryGetInt32 отдаёт false лишь при переполнении Number, но не при Null!) — на openrouter-
    // совместимом потоке (usage/стоимость приходят null) это роняло цикл чтения прогона.
    // Поэтому обязательна явная проверка ValueKind == Number перед чтением.
    internal static int IntProp(JsonElement o, string name, int def = 0) =>
        o.TryGetProperty(name, out var e) && e.ValueKind == JsonValueKind.Number && e.TryGetInt32(out var v) ? v : def;
    internal static long LongProp(JsonElement o, string name, long def = 0) =>
        o.TryGetProperty(name, out var e) && e.ValueKind == JsonValueKind.Number && e.TryGetInt64(out var v) ? v : def;
    internal static double? DoubleProp(JsonElement o, string name) =>
        o.TryGetProperty(name, out var e) && e.ValueKind == JsonValueKind.Number && e.TryGetDouble(out var v) ? v : (double?)null;
    internal static string? StringProp(JsonElement o, string name) =>
        o.TryGetProperty(name, out var e) && e.ValueKind == JsonValueKind.String ? e.GetString() : null;

    // api_error_status приходит и строкой (ярлык CLI: "rate_limit", "authentication_error"),
    // и ЧИСЛОМ (HTTP-код: 401, 429, 500) — CLI не приводит его к одному типу. Числовой код
    // приводим к строке прямо на границе парсинга, чтобы весь конвейер ниже
    // (ResultMessage.ApiErrorStatus, TurnErrorClassifier, ExecutorStopClassifier) работал
    // с одним строковым представлением. Без этого числовые коды молча терялись.
    internal static string? StatusProp(JsonElement o, string name)
    {
        if (!o.TryGetProperty(name, out var e)) return null;
        return e.ValueKind switch
        {
            JsonValueKind.String => e.GetString(),
            JsonValueKind.Number => e.TryGetInt32(out var code) ? code.ToString(CultureInfo.InvariantCulture) : null,
            _ => null,
        };
    }

    // Внутренний повтор CLI (system/api_retry, CLI 2.1.246+): headless-сессия сама
    // дотягивает оборванный ответ и пережидает 429/529 внутри процесса. Не показываем в
    // ленте (не сообщение) — только копит факт за ход для паспорта (CliRetryStats).
    // Чистая функция (текущее состояние, событие) → новое состояние: тестируется реальной
    // строкой и накоплением за ход. retry_delay_ms — сколько CLI проспал перед повтором;
    // error_status — HTTP-код (529/429), приходит числом или null. no_response-ветка без
    // retry_delay_ms — повтор всё же был, просто без зафиксированной задержки (счётчик
    // растёт, сумма — нет).
    // system/api_retry → ApiRetryMessage (служебное, его поглощает FallbackLlmSessionAdapter).
    internal static ApiRetryMessage ParseApiRetry(JsonElement root) => new(
        IntProp(root, "attempt"),
        LongProp(root, "retry_delay_ms"),
        StatusProp(root, "error_status"),
        root.TryGetProperty("error", out var e) && e.ValueKind == JsonValueKind.String ? e.GetString() : null);

    internal static CliRetryStats Accumulate(CliRetryStats current, JsonElement root)
    {
        var delay = LongProp(root, "retry_delay_ms");
        var status = StatusProp(root, "error_status");
        return new CliRetryStats(current.Count + 1, current.WaitMs + delay,
            status is not null ? status : current.LastStatus);
    }

    // Факт внутренних повторов CLI текущего хода (system/api_retry): для паспорта хода
    // (TurnRunPassport.CliRetries/CliRetryWaitMs/CliRetryLastStatus). Мёртвого/отсутствующего
    // прогона нет — нули (повторов не было).
    internal CliRetryStats CliRetryStats()
    {
        var run = _run;
        return run is null ? new CliRetryStats(0, 0, null) : run.CliRetry;
    }

    public async ValueTask DisposeAsync()
    {
        // Флаг СВОЕГО убийства: ставится ПЕРВЫМ, до Kill дерева ниже, чтобы ProcessDeathMessage
        // (по Exited/EOF после Kill) отличил остановку сервером от oom-kill и не дал ложное
        // «не хватило памяти». volatile — Exited-обработчик может прийти с другого потока.
        _disposing = true;
        // Ход в полёте на момент уборки адаптера — ненормально: он упадёт на диспознутых
        // семафорах (гасится в QueueTurnAsync). Строка в логе — след для разбора
        if (_run is not null || Volatile.Read(ref _queuedTurns) > 0)
            Console.Error.WriteLine($"[ClaudeSession] DisposeAsync под живым ходом (session {Info.Id}, run={_run is not null}, queued={Volatile.Read(ref _queuedTurns)})");
        // Ход мог быть прерван пользователем перед утилизацией адаптера: класс обрыва
        // остаётся в паспорте при любом пути Dispose ватчера.
        if (_subagentWatcher is not null && _interruptedByUser) _subagentWatcher.MarkRunInterrupted();
        _fileWatcher.Dispose();
        _subagentWatcher?.Dispose();
        _subagentWatcher = null;
        _transcriptTailer?.Dispose();
        _transcriptTailer = null;
        lock (_workflowWatchers)
        {
            foreach (var w in _workflowWatchers) w.Dispose();
            _workflowWatchers.Clear();
        }
        // Ожидающие permission-диалоги: ответа не будет — отменяем, иначе
        // DecidePermissionAsync держит граф адаптера до часового таймаута
        CancelPendingControlResponses();
        _cts.Cancel();
        // Уборка процесса не имеет права падать: исключения на HasExited/Kill/WaitForExitAsync/
        // Dispose вылетают, когда процесс сам завершился, его убил кто-то другой или хендл уже
        // закрыт (InvalidOperationException «No process is associated with this object»,
        // Win32Exception, COMException «Неверный дескриптор», ObjectDisposedException).
        // DisposeAsync зовётся из фоновых путей (ReviveStuckSession, ватчер сессии), где
        // исключение никто не поймает — поэтому ловим ровно эти четыре типа и оставляем
        // одну строку в логе. Логические баги (любой другой Exception) обязаны всплывать.
        try
        {
            if (_currentProcess != null && !_currentProcess.HasExited)
            {
                // Убиваем всё дерево: claude порождает node-процессы MCP-серверов
                _launcher.Kill(_currentProcess, _currentTurnId);
                using var exitCts = new CancellationTokenSource(TimeSpan.FromSeconds(10));
                // Гонка состояния процесса между `Kill` и `WaitForExitAsync`:
                // - `OperationCanceledException` — вышел 10-секундный бюджет ожидания;
                // - `NullReferenceException` — процесс успел освободить внутренние структуры
                // BCL между HasExited и самим ожиданием (гонка внутри Process.WaitForExitAsync).
                // Оба случая — пятый и шестой кейсы того же класса «гонка состояния процесса»,
                // ради которого сделан внешний фильтр (5686-5692); ловим точечно, чтобы NRE
                // из любой другой строки блока по-прежнему всплывал как логический баг.
                try { await _currentProcess.WaitForExitAsync(exitCts.Token); }
                catch (OperationCanceledException) { } // 10 с истекло — идём дальше
                catch (NullReferenceException) { }      // процесс уже освобождён — идём дальше
            }
        }
        catch (Exception ex) when (ex is InvalidOperationException
            or System.ComponentModel.Win32Exception
            or System.Runtime.InteropServices.COMException
            or ObjectDisposedException)
        {
            Console.Error.WriteLine($"[ClaudeSession] DisposeAsync: уборка процесса упала на гонке состояния (session {Info.Id}, ex={ex.GetType().Name}: {ex.Message})");
        }
        finally
        {
            // Dispose отдельным шагом в finally: если Kill/WaitForExitAsync кинули на гонке
            // состояния, без finally хендл бы тек до GC. Сам Dispose тоже гоняется на состояние
            // (InvalidOperationException/Win32Exception/COMException/ObjectDisposedException) —
            // ловим здесь же, а не даём исключению уйти из finally.
            try { _currentProcess?.Dispose(); }
            catch (Exception ex) when (ex is InvalidOperationException
                or System.ComponentModel.Win32Exception
                or System.Runtime.InteropServices.COMException
                or ObjectDisposedException)
            {
                Console.Error.WriteLine($"[ClaudeSession] DisposeAsync: Dispose процесса упал на гонке состояния (session {Info.Id}, ex={ex.GetType().Name}: {ex.Message})");
            }
        }
        // _cts/_turnLock/_stdinLock НЕ диспозим (инцидент 16.08.2026: «Cannot access a
        // disposed object: SemaphoreSlim» в ленте). Реанимация зависшего чата
        // (ReviveStuckSession) зовёт DisposeAsync в фоне, пока ход запаркован на
        // _turnLock или идёт внутри него — dispose примитивов под живыми ожидателями
        // это гонка by design: WaitAsync/Wait/Release бросают ObjectDisposedException
        // в чат пользователя или в необработанное исключение. SemaphoreSlim без
        // AvailableWaitHandle не держит неуправляемых ресурсов — мусорщик соберёт их
        // вместе с отвязанным адаптером (entry.Process = null в ReviveStuckSession).
    }
}
