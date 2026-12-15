using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Llm.Gateway;

namespace ClaudeHomeServer.Services.Llm.OpenCode;

// =================================================================================================
// Контракт OpenCode V2 (фича «Сменные харнессы CCS», шаг H4A; эпик c4946503, задача 548d36b7).
//
// Источники формы (тег v2.5.1, прочитан в H4A):
//  • packages/protocol/openapi.json тега v2.5.1 — маршруты /api/info, /api/event, /api/session,
//    /api/session/{id}/prompt, /api/session/{id}/interrupt, /api/session/{id}/message;
//    envelope событий V2Event {id, created, type, durable{aggregateID, seq, version}, data};
//    /api/event — volatile по договору тега: «a slow consumer overflows and fails the stream,
//    and events during disconnection are missed» — обрыв НЕ маскируется успехом, восполнение
//    пропущенного — родная история (H4B);
//  • docs/research/oc-iso-launch-reference.md §4.2/§5 (прочитан по тегу) — карта переменных
//    окружения `opencode serve` и транспорт: слушатель только TCP на loopback, авторизация
//    Basic от пароля сервера (OPENCODE_PASSWORD), Unix-сокета в теге нет.
//
// Инвариант H4A — ServerScope: один изолированный серверный процесс на область запуска чата
// (владелец × чат) со СВОИМ scope-каталогом (конфиг/журналы — ВНЕ рабочих корней чата;
// данные нативных сессий — в пер-чат DataDir ВНЕ scope-каталога, переживает пересоздание
// адаптера, D16-H6W), СВОИМ паролем и СВОИМ токеном шлюза /gw. Два владельца — два процесса,
// раздельные секреты и раздельные MCP-подключения (секция mcpServers конфига scope'а).
// Родной ID сессии OpenCode — не средство аутентификации: доступ к API только по Basic-паролю
// scope'а (authorization.ts тега: credential = «user:password» в Basic, пароль сверяется
// со ServerAuth).
//
// Отказы ДО отправки (c1): чужая версия сервера, незакрытый (не loopback) адрес, чужой пароль,
// недоступность изоляции (нет IProcessLauncher), отсутствие шлюза /gw, тайм-аут готовности.
// Отказ закрывает запуск: процесс-дерево гасится, токен шлюза отзывается, scope-каталог удаляется.
//
// Смерть родителя: ProcessSpec.Track=true — реестр процессов бэкенда косит сирот при старте и
// расстреливает дерево при остановке приложения (ProcessRegistry, docs/architecture/sandbox.md).
// Собственная смерть сервера видна через DiedTask/HasDied — ход не получает «успех» (OpenCodeEvents).
// Уборка (отзыв токена шлюза + scope-каталог) — на КАЖДОМ выходе: естественная смерть и внешний
// kill, dispose и сбой запуска (блокер C-H4A-1); IO-ошибка удаления повторяется, не глотается.
// =================================================================================================

// Константы контракта CCS↔OpenCode V2. Версия сервера — точное совпадение (смена минора
// тега меняет форму событий/маршрутов; расхождение — отказ до отправки, а не «похоже работает»).
public static class OpenCodeContract
{
    public const string ExpectedServerVersion = "2.5.1";

    // Маршруты (packages/protocol/openapi.json тега v2.5.1)
    public const string ServerInfoPath = "/api/info";
    public const string EventStreamPath = "/api/event";
    public const string SessionsPath = "/api/session";

    // Маршруты управления сессией (H4B, сверены с OpenAPI тега v2.5.1):
    //   /api/session/{sid}/permission/{requestID}/reply — ответ на запрос прав (Permission.Reply: once|always|reject);
    //   /api/session/{sid}/form/{formID}/reply — ответ на форму; DELETE /form/{formID}?message= — отмена формы;
    //   /api/session/{sid}/model — switchModel (Model.Ref {id, providerID});
    //   /api/session/{sid}/interrupt — остановка (query resume=true возобновил бы steer-хвост — пилот не зовёт);
    //   /api/session/{sid}/prompt с resume:false + delivery:steer|queue — inbox-уточнение/очередь;
    //   /api/session/{sid}/compact — сжатие (control-элемент inbox, wakeExecution);
    //   /api/session/{sid}/message и /message/{messageID} — история и сверка постановки по ID;
    //   /api/experimental/session/{sid}/log?after={seq} — durable-журнал сессии (восстановление разрыва, H4B).
    public static string PermissionReplyPath(string sid, string requestID) =>
        $"{SessionsPath}/{sid}/permission/{Uri.EscapeDataString(requestID)}/reply";
    public static string SessionPermissionsPath(string sid) => $"{SessionsPath}/{sid}/permission";
    public static string SessionFormsPath(string sid) => $"{SessionsPath}/{sid}/form";
    public static string FormReplyPath(string sid, string formID) =>
        $"{SessionsPath}/{sid}/form/{Uri.EscapeDataString(formID)}/reply";
    public static string FormCancelPath(string sid, string formID, string? reason) =>
        string.IsNullOrEmpty(reason)
            ? $"{SessionsPath}/{sid}/form/{Uri.EscapeDataString(formID)}"
            : $"{SessionsPath}/{sid}/form/{Uri.EscapeDataString(formID)}?message={Uri.EscapeDataString(reason)}";
    public static string SessionModelPath(string sid) => $"{SessionsPath}/{sid}/model";
    // Родная сессия как ресурс (GET /api/session/{sid} — «Get session», тег v2.5.1;
    // сверка существования для resume-пути D-H5B-2: 404 SessionNotFoundError — движок
    // сессию не знает, 2xx {data:{...}} — знает). ID экранируется: в привязку ID участвует
    // в построении запроса, битая запись sessions.json не должна конструировать путь/запрос
    // чужой формы (легальные ID «ses»+hex экранируются тождественно).
    public static string SessionPath(string sid) => $"{SessionsPath}/{Uri.EscapeDataString(sid)}";
    public static string SessionInterruptPath(string sid) => $"{SessionsPath}/{sid}/interrupt";
    public static string SessionCompactPath(string sid) => $"{SessionsPath}/{sid}/compact";
    public static string SessionMessagePath(string sid) => $"{SessionsPath}/{sid}/message";
    public static string SessionMessageByIdPath(string sid, string messageID) =>
        $"{SessionsPath}/{sid}/message/{Uri.EscapeDataString(messageID)}";
    public static string SessionLogPath(string sid, long afterSeq) =>
        $"/api/experimental/session/{sid}/log?after={afterSeq.ToString(System.Globalization.CultureInfo.InvariantCulture)}";

    // Ключ провайдера в конфиге scope'а: нативный anthropic-совместимый пакет через шлюз /gw.
    // Не Claude Agent и не подписка OpenCode Go: учётные данные подставляет шлюз CCS.
    public const string ProviderKey = "ccs-gw";

    // Имена событий V2Event (поле `type` envelope'а и SSE-поле `event:`)
    public const string EvServerConnected = "server.connected";
    public const string EvExecutionStarted = "session.execution.started";
    public const string EvExecutionSucceeded = "session.execution.succeeded";
    public const string EvExecutionFailed = "session.execution.failed";
    public const string EvExecutionInterrupted = "session.execution.interrupted";
    public const string EvTextDelta = "session.text.delta";
    public const string EvTextEnded = "session.text.ended";
    public const string EvReasoningDelta = "session.reasoning.delta";
    public const string EvToolInputStarted = "session.tool.input.started";
    public const string EvToolInputDelta = "session.tool.input.delta";
    public const string EvToolInputEnded = "session.tool.input.ended";
    public const string EvToolSuccess = "session.tool.success";
    public const string EvToolFailed = "session.tool.failed";
    public const string EvPermissionAsked = "permission.asked";
    public const string EvPermissionReplied = "permission.replied";
    public const string EvStepEnded = "session.step.ended";
    public const string EvUsageUpdated = "session.usage.updated";
    public const string EvStatus = "session.status";
    public const string EvIdle = "session.idle";

    // События H4B (имена — union V2Event openapi.json тега v2.5.1):
    //  • form.* — ЭФЕМЕРНЫЕ (schema/form.ts): из durable-журнала не восстанавливаются,
    //    после разрыва перелистываются из pending-списка (OpenCodeRecovery);
    //  • permission.replied — эфемерное; permission.asked likewise (H4A);
    //  • session.model.selected — DURABLE (журнал сверки модели, c2);
    //  • session.compaction.* — DURABLE;
    //  • session.inbox.* — DURABLE (эхо steer/queue-постановок).
    public const string EvFormCreated = "form.created";
    public const string EvFormReplied = "form.replied";
    public const string EvFormCancelled = "form.cancelled";
    public const string EvModelSelected = "session.model.selected";
    public const string EvCompactionStarted = "session.compaction.started";
    public const string EvCompactionEnded = "session.compaction.ended";
    public const string EvCompactionFailed = "session.compaction.failed";
    public const string EvInboxEnqueued = "session.inbox.enqueued";
    public const string EvInboxDelivered = "session.inbox.delivered";
    public const string EvInboxCancelled = "session.inbox.cancelled";
    public const string EvLogSynced = "log.synced";

    // Паттерны ID тега (openapi.json): Session.ID — «^ses», Session.Message.ID — «^msg_».
    // Голые Guid (формат H4A) тега НЕ проходят (400 на реальном сервере) — ID строятся
    // только через эти префиксы; хвост — Guid("N") (уникальность) или steerId CCS (идемпотентность).
    public const string SessionIdPrefix = "ses";
    public const string MessageIdPrefix = "msg_";

    public static string NewSessionId() => SessionIdPrefix + Guid.NewGuid().ToString("N");
    public static string NewMessageId() => MessageIdPrefix + Guid.NewGuid().ToString("N");

    // ID сообщения тега из ключев ID CCS (steerId/attempt): префикс навешивается ОДИН раз
    // (повторный «msg_msg_» — уже другой ключ идемпотентности).
    public static string ToTagMessageId(string key) =>
        key.StartsWith(MessageIdPrefix, StringComparison.Ordinal) ? key : MessageIdPrefix + key;
}

// Явный отказ пилотного сервера ДО отправки хода (версия, адрес, пароль, готовность, смерть
// процесса при опросе). Текст — для человека в ленте чата; сырые .NET-сообщения не наружу.
public sealed class OpenCodeServerRefusedException(string message) : InvalidOperationException(message)
{
}

// Снимок /api/info (ServerInfo тега): версия, pid, адреса, каталог tmp.
public sealed record OpenCodeServerInfo(string Version, int Pid, IReadOnlyList<string> Urls, string? TmpPath);

// MCP-сервер scope'а (секция mcpServers конфига OpenCode): HTTP-адрес и заголовки (несущий
// токен владельца — по образцу *_API_URL продуктовых MCP, docs/architecture/mcp-servers.md).
// Состав серверов в H4A не подключается (tools/list — H4B/H5B); шов нужен уже сейчас: «раздельные
// соединения MCP» (c1) проверяются раздельностью записей двух scope'ов.
public sealed record OpenCodeMcpServer(string Url, IReadOnlyDictionary<string, string>? Headers = null);

// Настройки запуска изолированного сервера OpenCode для одной области (чат × владелец).
public sealed record OpenCodeProcessOptions
{
    public required string OwnerId { get; init; }
    public required string ChatId { get; init; }
    // Рабочий корень чата (EffectiveRoot): cwd сервера и location создаваемой сессии.
    public required string RootPath { get; init; }
    // Эффективная модель хода — уходит в маршрут шлюза и в конфиг провайдера.
    public required string Model { get; init; }
    // Среда запуска (local/container) — единственная точка запуска пилота (инвариант H2E:
    // запасного старта на хосте у пилота нет; null → отказ ДО запуска, ноль процессов).
    public IProcessLauncher? Launcher { get; init; }
    // Шлюз LLM (/gw): токен хода живёт столько, сколько процесс сервера (TurnTokenLifetime.Process).
    public ServerTurnGateway? Gateway { get; init; }
    public string? LlmGatewayApiUrl { get; init; }
    public string Executable { get; init; } = "opencode";
    public TimeSpan ReadyTimeout { get; init; } = TimeSpan.FromSeconds(90);
    // Шов двойника (только тесты): HTTP-адрес заглушки вместо адреса поднятого процесса.
    // В проде не подаётся — адрес всегда 127.0.0.1 из зарезервированного порта.
    public string? ApiBaseUrlOverride { get; init; }
    // MCP-серверы scope'а (раздельные соединения — c1). null — секция пустая.
    public IReadOnlyDictionary<string, OpenCodeMcpServer>? McpServers { get; init; }
    // H6W: режим инструментов серии opencode-v2 (HarnessToolMode) — значение codemode
    // записи сервера в конфиге scope'а. false (умолчание) — инвариант H4B: прямые вызовы
    // MCP, дефолт тега TRUE (schema/mcp.ts:34,67) выключен ЯВНО; true — серия code-mode
    // (допуск серии-5 — решение карточки 3703f9fb: вложенный вызов идёт через тот же
    // ЛИСТОВОЙ permission.assert, tool/mcp.ts:105, цепочка codemode/tool.ts:748 →
    // tool.ts:665-666 → 363-385 → 314-334 → tool/runtime.ts:96; codemode/tool.ts:745
    // permission.nested — атрибуция вызова, не проверка, permission.ts:172-176, 236-246).
    // Прав не расширяет: та же permission-цепочка тега при обоих значениях.
    public bool CodeMode { get; init; }
    // H6P: ревизия MCP-протокола входа записи сервера («legacy» — initialize-рукопожатие
    // до 2025-11-25). null — ключ не пишется, движок решает сам (auto: проба 2026-07-28
    // с откатом на legacy). Стенд H6P говорит legacy-ревизией, и живой прогон 15.12.2026
    // показал: при auto движок помечает сервер «older protocol» и инструментов не даёт
    // (tools=0 в opencode.log), поэтому серии OpenCode стенда объявляют legacy ЯВНО.
    public string? McpProtocol { get; init; }
    // База scope-каталогов (тесты подставляют временную; прод — Path.GetTempPath()).
    public string? TempBase { get; init; }
    // Шов двойника (только тесты, блокер C-H4A-1): инъекция сбоя удаления scope-каталога.
    // Вызывается с номером попытки ПЕРЕД каждым удалением scope-каталога; ненулевой возврат —
    // попытка считается упавшей с этим исключением (IO-ошибка повторяется, а не глотается).
    internal Func<int, Exception?>? ScopeDirDeleteFaultHook { get; init; }
}
// Изолированный сервер OpenCode одной области запуска (чат × владелец): scope-каталог,
// секрет-пароль, токен шлюза /gw, процесс `opencode serve` на loopback, готовность и версия.
// HTTP-доступ к API — только с Basic-паролем scope'а; весь API-клиент живёт здесь (OpenCodeEvents
// и OpenCodeSession ходят через внутренние методы), чужой адрес и чужая авторизация отсекаются.
public sealed class OpenCodeProcess : IAsyncDisposable
{
    // Потолок одновременных стартов: сервер тяжёлый (рантайм + прогрев + опрос готовности),
    // ливень стартов съел бы память хоста. Гейт процесс-глобальный (static) — по образцу
    // BuildConcurrencyGate (docs/architecture/sandbox.md): второй семафор где-то ещё сделал бы
    // потолок неправдой. Держится на всю пару «запуск процесса + готовность».
    public const int StartLimit = 4;
    internal static readonly SemaphoreSlim StartGate = new(StartLimit, StartLimit);

    private readonly OpenCodeProcessOptions _options;
    private readonly HttpClient _http;
    private readonly TaskCompletionSource _diedTcs = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private Process? _process;
    private string? _gatewayTurnId;
    private int _killed;
    private volatile bool _died;

    public OpenCodeProcess(OpenCodeProcessOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        if (string.IsNullOrWhiteSpace(options.OwnerId) || string.IsNullOrWhiteSpace(options.ChatId))
            throw new ArgumentException("Область запуска OpenCode требует владельца и чат.");
        if (string.IsNullOrWhiteSpace(options.Model))
            throw new ArgumentException("Область запуска OpenCode требует эффективную модель хода.");
        _options = options;

        // Scope-каталог ВНЕ рабочих корней чата: конфиг, журналы и данные сервера живут в
        // временной базе, а не в проектном корне (инвариант карточки: «конфиг/сокет/журналы
        // вне рабочих корней»). Unix-сокета у `serve` нет (только TCP, §5 справки) — сокет-файла
        // нет и по этой же причине: адрес закрывается loopback-биндом и паролем.
        // Scope-каталог ПЕРПРОЦЕССНЫЙ (суффикс Guid): уборка на каждом выходе (CleanupScope →
        // TryDeleteScopeDir) снимает с диска секреты запуска — opencode.json с токеном шлюза.
        var tempBase = options.TempBase ?? Path.GetTempPath();
        ScopeDir = Path.Combine(tempBase,
            "ccs-opencode", SafeSegment(options.OwnerId),
            SafeSegment(options.ChatId) + "-" + Guid.NewGuid().ToString("N"));
        ConfigDir = Path.Combine(ScopeDir, "config");
        HomeDir = Path.Combine(ScopeDir, "home");
        TempScopeDir = Path.Combine(ScopeDir, "tmp");
        // DataDir — ВНЕ scope-каталога, пер-ЧАТ (без Guid): состояние нативных сессий движка
        // (XDG_DATA_HOME/STATE/CACHE в BuildEnv) переживает пересоздание адаптера.
        // D16-H6W (блокер вердикта C-D15-H6W кандидат 1): ротация MCP-заголовков гасит живой
        // адаптер (TurnProcessHost.EnsureProcessCoreAsync) и поднимает НОВЫЙ процесс с НОВЫМ
        // scope-каталогом — если хранилище лежало внутри scope'а, новый сервер чат-привязанной
        // сессии не нашёл бы (404): ход отказывал OpenCodeSessionGoneException, а нативная
        // история чата терялась. У Qwen пер-чат профиль уже переживает перезапуск
        // (QwenSession.cs:466, ccs-qwen/{chatId}) — асимметрия закрыта. Изоляция та же:
        // сегменты владелец/чат через SafeSegment — чужой чат и чужой владелец в каталог не
        // попадают. Секретов здесь нет: токен шлюза живёт в конфиге scope'а (ConfigDir) и
        // удаляется вместе с ним. Жизненный цикл — та же временная база (прод: платформа;
        // конвенция пер-чат каталогов харнессов: явной уборки при удалении чата нет —
        // ChatDeletion temp-артефакты харнессов не трогает, как и у ccs-qwen).
        DataDir = Path.Combine(tempBase,
            "ccs-opencode-data", SafeSegment(options.OwnerId), SafeSegment(options.ChatId));
        Password = NewScopeSecret();
        Port = ReserveFreePort();
        ApiBaseUrl = options.ApiBaseUrlOverride ?? $"http://127.0.0.1:{Port}";

        _http = new HttpClient { BaseAddress = new Uri(ApiBaseUrl), Timeout = Timeout.InfiniteTimeSpan };
        // Basic-формат тега (authorization.ts): credential «user:password», сверяется пароль.
        // Имя пользователя не значимо, но двоеточие обязательно — иначе credential пустой.
        _http.DefaultRequestHeaders.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue(
            "Basic", Convert.ToBase64String(Encoding.UTF8.GetBytes("opencode:" + Password)));
    }

    internal string ScopeDir { get; }
    internal string ConfigDir { get; }
    internal string HomeDir { get; }
    internal string TempScopeDir { get; }
    internal string DataDir { get; }
    internal string Password { get; }
    internal int Port { get; }
    internal string ApiBaseUrl { get; }
    internal string? GatewayTurnId => _gatewayTurnId;

    // Снимок /api/info успешной готовности (версия/адреса) — для отчёта и диагностики.
    public OpenCodeServerInfo? ServerInfo { get; private set; }

    // Смерть серверного процесса: DiedTask completes на любом выходе (в т.ч. штатный Kill при
    // dispose), HasDied — только факт выхода. Вызывающий (OpenCodeSession) отличает намеренное
    // гашение своим флагом dispose: ExitedMessage в ленту уходит на НЕпредусмотренную смерть.
    public Task DiedTask => _diedTcs.Task;
    public bool HasDied => _died;

    public async Task StartAsync(CancellationToken ct = default)
    {
        if (_process is not null)
            throw new InvalidOperationException("Сервер OpenCode этой области уже запущен.");
        // Флаг погашения сбрасывается НА НОВЫЙ ПОПЫТКУ: Kill идемпотентен в пределах попытки,
        // но повторный отказ (второй StartAsync того же экземпляра) обязан убрать пересозданный
        // второй попыткой scope-каталог — с незаполненным сбросом Kill второй попытки выходил
        // бы раньше и каталог с токеном шлюза оставался на диске.
        Interlocked.Exchange(ref _killed, 0);
        // Изоляция (инвариант H2E): пилот запускается ТОЛЬКО средой IProcessLauncher —
        // ProcessSpec, чистое окружение, токен хода /gw. Запасного старта на хосте нет.
        if (_options.Launcher is not { } launcher)
            throw new OpenCodeServerRefusedException(
                "Изоляция запуска невозможна: харнесс «opencode-v2» запускается только средой "
                + "ILauncherFactory (ProcessSpec, чистое окружение, токен хода /gw); запасной "
                + "старт на хосте пилоту запрещён.");
        // Нативный антропик-совместимый провайдер едет ЧЕРЕЗ шлюз /gw: учётные данные подставляет
        // шлюз, ключи провайдера пилоту не даются. Без шлюза запуск закрыт ДО процесса.
        if (_options.Gateway is not { } gateway || string.IsNullOrWhiteSpace(_options.LlmGatewayApiUrl))
            throw new OpenCodeServerRefusedException(
                "Харнесс «opencode-v2» требует шлюз LLM (/gw): нативный anthropic-compatible "
                + "провайдер идёт через шлюз, прямой ключ провайдера пилоту не выдаётся.");

        await StartGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            CreateScopeDirs();

            // Токен шлюза живёт РОВНО сколько жизнь процесса сервера (TurnTokenLifetime.Process):
            // один сервер переживает несколько ходов чата, отзыв — по выходу/kill/сбою запуска.
            var start = gateway.Start(_options.OwnerId, _options.ChatId, _options.Model);
            if (start.Token is not { } issued)
                throw new OpenCodeServerRefusedException(
                    start.FailureText ?? "Шлюз LLM не выдал ходу маршрут.");
            _gatewayTurnId = issued.Grant.TurnId;

            // Конфиг scope'а: провайдер через /gw + MCP-секция (раздельные соединения — c1).
            // Файл, не OPENCODE_CONFIG_CONTENT: унаследованное из среды значение тега снимает
            // (справка §4.2), а файл лежит в scope-каталоге — вне рабочих корней и под ключом.
            var gatewayBaseUrl = _options.LlmGatewayApiUrl!.TrimEnd('/')
                + "/gw/t/" + _gatewayTurnId + "/llm";
            var configJson = BuildConfigJson(gatewayBaseUrl, issued.Token, _options.Model,
                _options.McpServers, _options.CodeMode, _options.McpProtocol);
            await File.WriteAllTextAsync(Path.Combine(ConfigDir, "opencode.json"), configJson,
                Encoding.UTF8, ct).ConfigureAwait(false);

            var spec = new ProcessSpec
            {
                // serve: hostname — только loopback (умолчание тега, но фиксируем ЯВНО:
                // «закрытый локальный адрес» — инвариант, не настройка), порт — зарезервирован.
                FileName = _options.Executable,
                Args = ["serve", "--hostname", "127.0.0.1", "--port",
                    Port.ToString(CultureInfo.InvariantCulture)],
                WorkingDirectory = _options.RootPath,
                Env = BuildEnv(HomeDir, TempScopeDir, DataDir, ConfigDir, Password),
                ClearEnv = BuildClearEnv(),
                RedirectStdin = true,
                EnableRaisingEvents = true,
                // Метка убиваемости и привязка чата (ProcessSpec): в песочнице добивание по
                // TurnId, реестр — по SessionId.
                TurnId = _options.ChatId,
                SessionId = _options.ChatId,
                // Смерть родителя: реестр процессов бэкенда косит сироту при старте и расстреливает
                // дерево при остановке приложения (ProcessRegistry; Track=true — для долгих процессов).
                Track = true,
            };
            Process process;
            try
            {
                process = launcher.Start(spec);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                throw new OpenCodeServerRefusedException(
                    $"Не удалось запустить сервер OpenCode: {ex.Message}");
            }
            _process = process;
            process.Exited += OnProcessExited;

            // Готовность и версия — ДО любой отправки (c1): опрос /api/info, точное совпадение
            // версии тега, замкнутость адресов, затем auth-проба паролем scope'а.
            ServerInfo = await WaitForReadyAsync(ct).ConfigureAwait(false);
            await ProbeAuthAsync(ct).ConfigureAwait(false);
        }
        catch
        {
            // Любой отказ закрывает запуск: дерево гасится, токен отзывается, scope-каталог
            // (с токеном шлюза внутри) удаляется. Ноль запусков — ноль остатков.
            Kill();
            throw;
        }
        finally
        {
            StartGate.Release();
        }
    }

    private void OnProcessExited(object? sender, EventArgs e)
    {
        _died = true;
        _diedTcs.TrySetResult();
        // Блокер C-H4A-1: уборка и отзыв НА КАЖДОМ выходе. Естественная смерть при живом
        // бэкенде (в т.ч. внешний kill из ProcessRegistry — Track=true) НЕ является Kill:
        // без этого вызова scope-каталог с X-Turn-Token оставался бы на диске, а токен
        // Process-lifetime — валиден в памяти шлюза до 24ч.
        CleanupScope();
    }

    private void CreateScopeDirs()
    {
        Directory.CreateDirectory(ConfigDir);
        Directory.CreateDirectory(HomeDir);
        Directory.CreateDirectory(TempScopeDir);
        Directory.CreateDirectory(DataDir);
        // XDG-каталоги пер-чат DataDir создаются заранее: туда движок пишет состояние
        // нативных сессий, а факт «хранилище переживает ротацию» (D16-H6W) проверяется
        // существованием каталога ДО первой записи движка.
        Directory.CreateDirectory(Path.Combine(DataDir, "data"));
        Directory.CreateDirectory(Path.Combine(DataDir, "state"));
        Directory.CreateDirectory(Path.Combine(DataDir, "cache"));
    }
    // ─── Готовность, версия, авторизация ────────────────────────────────────────────────────

    private async Task<OpenCodeServerInfo> WaitForReadyAsync(CancellationToken ct)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(_options.ReadyTimeout);
        try
        {
            while (true)
            {
                ct.ThrowIfCancellationRequested();
                if (_died || (_process?.HasExited ?? false))
                    throw new OpenCodeServerRefusedException(
                        "Процесс сервера OpenCode завершился до готовности — запуск отклонён "
                        + "(каталог scope и журнал сервера удалены, повторите ход).");

                OpenCodeServerInfo? info = null;
                try
                {
                    using var poll = CancellationTokenSource.CreateLinkedTokenSource(timeout.Token);
                    poll.CancelAfter(TimeSpan.FromSeconds(3));
                    info = await TryGetInfoAsync(poll.Token).ConfigureAwait(false);
                }
                catch (OpenCodeServerRefusedException) { throw; }
                catch (OperationCanceledException) when (!ct.IsCancellationRequested) { /* тайм-аут одного опроса — продолжаем */ }
                catch (Exception) { /* сервер ещё не слушает — продолжаем опрос */ }

                if (info is not null)
                {
                    // Чужая версия — отказ ДО отправки: форма событий и команд прикинута к тегу
                    // (packages/protocol/openapi.json v2.5.1), «похожая» версия — не совместимость.
                    if (!string.Equals(info.Version, OpenCodeContract.ExpectedServerVersion, StringComparison.Ordinal))
                        throw new OpenCodeServerRefusedException(
                            $"Версия сервера OpenCode {info.Version} — пилот ожидает "
                            + $"{OpenCodeContract.ExpectedServerVersion}: чужая версия — отказ до отправки.");
                    // Незамкнутый адрес — отказ: пилот работает только через loopback; адрес
                    // вне 127.0.0.1/localhost означает чужой или неверно собранный сервер.
                    if (info.Urls.Count == 0)
                        throw new OpenCodeServerRefusedException(
                            "Сервер OpenCode не заявил адрес — замкнутость локального адреса "
                            + "невозможно проверить, отправка отклонена.");
                    foreach (var url in info.Urls)
                        if (!IsLoopbackHttpUrl(url))
                            throw new OpenCodeServerRefusedException(
                                $"Сервер OpenCode заявил незамкнутый адрес {url} — пилот работает "
                                + "только через loopback, отправка отклонена.");
                    return info;
                }

                await Task.Delay(250, timeout.Token).ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            throw new OpenCodeServerRefusedException(
                $"Сервер OpenCode не стал готовым за {_options.ReadyTimeout.TotalSeconds:0} с — "
                + "запуск отклонён, дерево процессов погашено.");
        }
    }

    // Auth-проба паролем scope'а (отдельная авторизация — c1): 401 значит, что перед нами не
    // наш сервер (чужой пароль/адрес). До отправки хода; 2xx/4xx-кроме-401 — сервер свой.
    private async Task ProbeAuthAsync(CancellationToken ct)
    {
        using var response = await SendAsync(HttpMethod.Get, OpenCodeContract.SessionsPath, null, ct)
            .ConfigureAwait(false);
        if (response.StatusCode == HttpStatusCode.Unauthorized)
            throw new OpenCodeServerRefusedException(
                "Сервер OpenCode не принял пароль scope'а — адрес может принадлежать чужому "
                + "серверу: отправка отклонена.");
        if (!response.IsSuccessStatusCode)
            throw new OpenCodeServerRefusedException(
                $"Проверка авторизации сервера OpenCode не прошла: HTTP {(int)response.StatusCode}.");
    }

    // ─── HTTP-клиент scope'а (Basic-пароль scope'а зашит в заголовки) ───────────────────────

    // Возвращает ЖИВОЙ ответ (вызывающий диспозит): нужен и для коротких JSON-вызовов, и для
    // SSE-потока /api/event. Для потока вызывающий обязан передать
    // HttpCompletionOption.ResponseHeadersRead: умолчание ResponseContentRead буферизует
    // ТЕЛО ЦЕЛИКОМ и ждёт его конца — SSE-стрим не завершается никогда, и ридер не получил
    // ни одного кадра (дефект, найденный OpenCodeProcessEventsTests на первом прогоне).
    internal Task<HttpResponseMessage> SendAsync(HttpMethod method, string path, object? body,
        CancellationToken ct, HttpCompletionOption completion = HttpCompletionOption.ResponseContentRead)
    {
        var request = new HttpRequestMessage(method, path);
        if (body is not null)
            request.Content = new StringContent(
                JsonSerializer.Serialize(body, OpenCodeJson.Options), Encoding.UTF8, "application/json");
        return _http.SendAsync(request, completion, ct);
    }

    internal async Task<OpenCodeServerInfo?> TryGetInfoAsync(CancellationToken ct)
    {
        using var response = await SendAsync(HttpMethod.Get, OpenCodeContract.ServerInfoPath, null, ct)
            .ConfigureAwait(false);
        if (!response.IsSuccessStatusCode) return null;
        var text = await response.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
        using var doc = JsonDocument.Parse(text);
        var root = doc.RootElement;
        var version = root.TryGetProperty("version", out var v) ? v.GetString() ?? "" : "";
        var pid = root.TryGetProperty("pid", out var p) && p.TryGetInt32(out var pidValue) ? pidValue : 0;
        var urls = new List<string>();
        if (root.TryGetProperty("urls", out var urlsEl) && urlsEl.ValueKind == JsonValueKind.Array)
            foreach (var u in urlsEl.EnumerateArray())
                if (u.GetString() is { } s) urls.Add(s);
        var tmp = root.TryGetProperty("paths", out var paths)
            && paths.ValueKind == JsonValueKind.Object
            && paths.TryGetProperty("tmp", out var tmpEl) ? tmpEl.GetString() : null;
        return new OpenCodeServerInfo(version, pid, urls, tmp);
    }

    // POST с телом: 401 — отказ авторизации (чужой сервер/пароль), прочие не-2xx — явная ошибка
    // запроса. Тело ошибки в текст не уходит дословно (могут быть данные хода) — код и путь.
    internal async Task PostJsonAsync(string path, object? body, CancellationToken ct)
    {
        using var response = await SendAsync(HttpMethod.Post, path, body, ct).ConfigureAwait(false);
        if (response.StatusCode == HttpStatusCode.Unauthorized)
            throw new OpenCodeServerRefusedException(
                "Сервер OpenCode не принял пароль scope'а при запросе хода — отправка отклонена.");
        if (!response.IsSuccessStatusCode)
            throw new InvalidOperationException(
                $"Сервер OpenCode ответил HTTP {(int)response.StatusCode} на запрос {path}.");
    }

    internal async Task<JsonDocument?> GetJsonOrNullAsync(string path, CancellationToken ct)
    {
        using var response = await SendAsync(HttpMethod.Get, path, null, ct).ConfigureAwait(false);
        if (!response.IsSuccessStatusCode) return null;
        var text = await response.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
        return JsonDocument.Parse(text);
    }

    // ─── Убийство дерева и уборка scope'а ───────────────────────────────────────────────────

    // Гасит дерево процесса (launcher.Kill — entireProcessTree в обоих драйверах) и уборка
    // (CleanupScope: отзыв токена шлюза + удаление scope-каталога — в конфиге токен шлюза:
    // лишнего следить не даём). Уборка гарантирована даже при неожиданном сбросе убийства
    // (finally). Идемпотентно: повторный вызов (catch запуска + DisposeAsync) — no-op.
    public void Kill()
    {
        if (Interlocked.Exchange(ref _killed, 1) == 1) return;
        try
        {
            var process = Interlocked.Exchange(ref _process, null);
            if (process is not null)
            {
                try { process.Exited -= OnProcessExited; } catch { /* процесс уже мёртв */ }
                try
                {
                    if (!process.HasExited) _options.Launcher?.Kill(process);
                }
                catch (Exception ex) when (ex is InvalidOperationException or System.ComponentModel.Win32Exception
                    or System.Runtime.InteropServices.COMException or ObjectDisposedException)
                {
                    // Гонка состояний .NET-процесса (Kill/HasExited на уже мёртвом) — как в
                    // ClaudeSession.FinalizeRunAsync: логика строкой, не падением уборки.
                    Console.Error.WriteLine(
                        $"[OpenCodeProcess] Убийство дерева сервера упало на гонке состояний: {ex.GetType().Name}");
                }
                try { process.Dispose(); } catch { /* уборка best-effort */ }
            }
        }
        finally
        {
            CleanupScope();
        }
    }

    // Отзыв токена и удаление scope-каталога — идемпотентны, зовутся на КАЖДОМ выходе
    // (Kill, естественная смерть, dispose). Отзыв атомарен: Kill и OnProcessExited могут
    // столкнуться — Interlocked.Exchange даёт не более одного Gateway.End на токен.
    private void CleanupScope()
    {
        var turnId = Interlocked.Exchange(ref _gatewayTurnId, null);
        if (turnId is not null)
        {
            try { _options.Gateway?.End(turnId); }
            catch (Exception ex)
            {
                // Отзыв best-effort: токен умрёт по потолку жизни, но сбой не глотаем молча —
                // удаление каталога от него не зависит.
                Console.Error.WriteLine(
                    $"[OpenCodeProcess] Отзыв токена шлюза не удался ({turnId}): {ex.Message}");
            }
        }
        TryDeleteScopeDir();
    }

    // Попытки удаления и задержка (блокер C-H4A-1): журнал сервера может держаться момент —
    // IO-ошибка ПОВТОРЯЕТСЯ, а не глотается; постоянный сбой логируется (уборка не роняет
    // вызывающего). Повторная уборка (следующий выход) пробует снова.
    internal const int ScopeDirDeleteAttempts = 4;
    private const int ScopeDirDeleteRetryDelayMs = 100;

    private void TryDeleteScopeDir()
    {
        for (var attempt = 1; attempt <= ScopeDirDeleteAttempts; attempt++)
        {
            try
            {
                if (!Directory.Exists(ScopeDir)) return;
                if (_options.ScopeDirDeleteFaultHook?.Invoke(attempt) is { } injected)
                    throw injected;
                Directory.Delete(ScopeDir, recursive: true);
                return;
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                if (attempt >= ScopeDirDeleteAttempts)
                {
                    Console.Error.WriteLine(
                        $"[OpenCodeProcess] Scope-каталог не удалён за {attempt} попыток ({ScopeDir}): "
                        + $"{ex.GetType().Name}");
                    return;
                }
                Thread.Sleep(ScopeDirDeleteRetryDelayMs * attempt);
            }
        }
    }

    public ValueTask DisposeAsync()
    {
        Kill();
        _http.Dispose();
        return ValueTask.CompletedTask;
    }

    // ─── Статические builders (чистые — тестируемые без процесса и сети) ────────────────────

    // Окружение сервера: собирается с нуля по allow-list (справка §4.2) — унаследованное снято
    // BuildClearEnv, сюда кладётся только разрешённое. HOME/TMPDIR — в scope-каталоге (умирает
    // вместе с ним), XDG — в пер-чат DataDir (переживает пересоздание адаптера, см. конструктор):
    // данные, кэши и журналы OpenCode не трогают ни рабочий корень, ни домашний каталог хоста.
    internal static Dictionary<string, string> BuildEnv(string homeDir, string tempDir, string dataDir,
        string configDir, string password) => new()
        {
            ["PATH"] = Environment.GetEnvironmentVariable("PATH") ?? string.Empty,
            ["HOME"] = homeDir,
            ["TMPDIR"] = tempDir,
            ["LANG"] = "C.UTF-8",
            ["XDG_DATA_HOME"] = Path.Combine(dataDir, "data"),
            ["XDG_STATE_HOME"] = Path.Combine(dataDir, "state"),
            ["XDG_CACHE_HOME"] = Path.Combine(dataDir, "cache"),
            ["OPENCODE_CONFIG_DIR"] = configDir,
            // Отключение обнаружения конфигов (У10 справки): проектный уровень, .claude/CLAUDE.md
            // и скиллы не читаются; каталог моделей не тянется (сети у пилота нет); ватчер выкл.
            ["OPENCODE_DISABLE_PROJECT_CONFIG"] = "1",
            ["OPENCODE_DISABLE_CLAUDE_CODE"] = "1",
            ["OPENCODE_DISABLE_CLAUDE_CODE_SKILLS"] = "1",
            ["OPENCODE_DISABLE_CLAUDE_CODE_PROMPT"] = "1",
            ["OPENCODE_DISABLE_MODELS_FETCH"] = "1",
            ["OPENCODE_DISABLE_FILEWATCHER"] = "1",
            ["OPENCODE_DISABLE_FFF"] = "1",
            // Секрет scope'а: авторизация сервера (Basic). Живёт только здесь и в памяти.
            ["OPENCODE_PASSWORD"] = password,
            // Сервер говорит только со шлюзом /gw и loopback: прокси-обходов на все адреса.
            ["NO_PROXY"] = "*",
        };

    // Унаследованное, что снимается перед запуском: весь прод-набор провайдеров (23 ключа
    // LlmProviderRegistry.ProviderEnvKeys) плюс токен подписки, унаследованные конфиги и
    // секреты OpenCode, прокси хоста и NODE_OPTIONS (произвольный код в рантайме ребёнка).
    internal static IReadOnlyList<string> BuildClearEnv() =>
    [
        .. LlmProviderRegistry.ProviderEnvKeys,
        "CLAUDE_CODE_OAUTH_TOKEN",
        "OPENCODE_CONFIG",
        "OPENCODE_CONFIG_CONTENT",
        "OPENCODE_SERVER_PASSWORD",
        "OPENCODE_CLAUDE_PATH",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NODE_OPTIONS",
    ];

    // Конфиг scope'а (opencode.json): нативный anthropic-совместимый провайдер с настраиваемым
    // адресом — адрес шлюза /gw, авторизация заголовком X-Turn-Token (шлюз его читает, клиентские
    // Authorization/x-api-key выбрасывает — DropRequestHeaders, LlmGatewayEndpoints.cs:36-44).
    // MCP-секция пишется ПОЧАСНО scope'у: два scope'а не делят ни серверов, ни токенов.
    //
    // Форма конфига сверена с OpenAPI/схемами тега v2.5.1 (H4B, «сверить операции с OpenAPI»):
    //  • верхний ключ провайдеров — «providers» (Config.Info, schema/config.ts:120), не «provider»;
    //  • пакет — «package» (Config.Provider.Info, schema/config/provider.ts:113-127), не «npm»;
    //  • опции пакета (@ai-sdk/anthropic: baseURL/apiKey) — в «settings» (Overlays, provider.ts:101-110:
    //    именованные поля — настройки OpenCode, остальные ключи уходят опциям пакета), не «options»;
    //  • заголовок авторизации — overlay «headers» провайдера (тот же Overlays);
    //  • MCP-секция — «mcp» → «servers» (Config.MCP.Info {timeout?, servers?}, schema/config/mcp.ts:19-22),
    //    не «mcpServers»; запись сервера — Mcp.RemoteConfig (schema/mcp.ts:57-77): полей «enabled»
    //    НЕТ (есть «disabled»), схема строгая (additionalProperties:false в encoded-форме);
    //  • «codemode» — ЯВНО из опции запуска (H6W): дефолт тега — TRUE («Expose this
    //    server's tools through Code Mode. Defaults to true», schema/mcp.ts:34,67), т.е. без
    //    явного значения тулзы MCP ушли бы через Code Mode VM. Значение подаёт
    //    OpenCodeProcessOptions.CodeMode (серия codemode:false — false, инвариант H4B;
    //    серия code-mode — true, допуск серии-5 — решение карточки 3703f9fb: вложенный
    //    вызов идёт через тот же листовой permission.assert (tool/mcp.ts:105),
    //    машиночитаемая пометка — HarnessToolModes.OpenCodeCodeModeAdmission).
    internal static string BuildConfigJson(string gatewayBaseUrl, string gatewayToken, string model,
        IReadOnlyDictionary<string, OpenCodeMcpServer>? mcpServers, bool codeMode,
        string? mcpProtocol = null)
    {
        var provider = new Dictionary<string, object>
        {
            ["package"] = "@ai-sdk/anthropic",
            ["name"] = "CCS LLM Gateway",
            ["settings"] = new Dictionary<string, object>
            {
                // Anthropic-пакет AI SDK дописывает к baseURL ровно «/messages» (не /v1/messages):
                // без /v1 запрос уходил на /gw/t/{turnId}/llm/messages и шлюз слал upstream
                // /messages — модель отвечала 404 File Not Found (живой прогон H6X).
                ["baseURL"] = gatewayBaseUrl.TrimEnd('/') + "/v1",
                // Заглушка: реальные учётные данные подставляет шлюз по маршруту токена,
                // клиентский ключ upstream не доезжает. Пакет требует apiKey ненулевым.
                ["apiKey"] = "ccs-turn-placeholder",
            },
            ["headers"] = new Dictionary<string, string> { ["X-Turn-Token"] = gatewayToken },
            ["models"] = new Dictionary<string, object> { [model] = new { } },
        };
        var servers = new Dictionary<string, object>();
        if (mcpServers is not null)
            foreach (var (name, server) in mcpServers)
            {
                var entry = new Dictionary<string, object>
                {
                    ["type"] = "remote",
                    ["url"] = server.Url,
                    // H6W: codemode — ЯВНО из серии запуска (умолчание опции false =
                    // инвариант H4B: прямые вызовы MCP, не Code Mode).
                    ["codemode"] = codeMode,
                };
                // H6P: явная ревизия MCP-протокола (null — ключ не пишется, решение движка).
                if (!string.IsNullOrWhiteSpace(mcpProtocol)) entry["protocol"] = mcpProtocol;
                if (server.Headers is { Count: > 0 }) entry["headers"] = server.Headers;
                servers[name] = entry;
            }
        var config = new Dictionary<string, object>
        {
            ["$schema"] = "https://opencode.ai/config.json",
            ["providers"] = new Dictionary<string, object> { [OpenCodeContract.ProviderKey] = provider },
            ["model"] = $"{OpenCodeContract.ProviderKey}/{model}",
            ["mcp"] = new Dictionary<string, object> { ["servers"] = servers },
        };
        return JsonSerializer.Serialize(config, OpenCodeJson.Indented);
    }

    // Ask-политика прав сессии (H6P, подзадача 7903df30): тела POST /api/session с полем
    // «permissions» — PermissionRule[] тега v2.5.1 {action, resource, effect}; последнее
    // совпавшее правило побеждает (docs.opencode.ai «Permissions»). Базовая политика агента
    // Build — allow-all, поэтому сначала широкое allow, затем ask на запрошенные действия:
    // так стенд измеряет отказ харнесса, а не молчаливое исполнение. null/пусто — прежнее
    // тело без permissions (байт-в-байт прежний контракт H4B).
    internal static List<Dictionary<string, string>>? BuildSessionPermissions(
        IReadOnlyList<string>? askActions)
    {
        if (askActions is null || askActions.Count == 0) return null;
        var rules = new List<Dictionary<string, string>>
        {
            new() { ["action"] = "*", ["resource"] = "*", ["effect"] = "allow" },
        };
        foreach (var action in askActions.Distinct(StringComparer.Ordinal))
            rules.Add(new Dictionary<string, string>
            {
                ["action"] = action, ["resource"] = "*", ["effect"] = "ask",
            });
        return rules;
    }

    internal static bool IsLoopbackHttpUrl(string url) =>
        Uri.TryCreate(url, UriKind.Absolute, out var parsed)
        && (parsed.Scheme == Uri.UriSchemeHttp || parsed.Scheme == Uri.UriSchemeHttps)
        && (string.Equals(parsed.Host, "127.0.0.1", StringComparison.OrdinalIgnoreCase)
            || string.Equals(parsed.Host, "localhost", StringComparison.OrdinalIgnoreCase)
            || string.Equals(parsed.Host, "::1", StringComparison.OrdinalIgnoreCase));

    // Свободный порт loopback: резерв под --port явного сервера (перебор тега от 4096 нам
    // не подходит — адрес должен быть предсказуем для клиента). Гонка «порт занял сосед»
    // Возможна гонка: сервер тогда не забиндится и отказ придёт по готовности — честно, не тихо.
    internal static int ReserveFreePort()
    {
        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        try { return ((IPEndPoint)listener.LocalEndpoint).Port; }
        finally { listener.Stop(); }
    }

    // Сегмент имени каталога из идентификатора владельца/чата: только буквы/цифры/-/_
    // (идентификаторы не участвуют в построении путей дословно — как SessionIdGuard).
    internal static string SafeSegment(string value)
    {
        var chars = value.Where(c => char.IsLetterOrDigit(c) || c is '-' or '_').ToArray();
        var text = new string(chars);
        return text.Length == 0 ? "scope" : text.Length <= 48 ? text : text[..48];
    }

    // Секрет scope'а: 32 случайных байта в base64url — пароль сервера и одновременно
    // «отдельная авторизация» закрытого локального адреса (c1).
    internal static string NewScopeSecret() =>
        Convert.ToBase64String(RandomNumberGenerator.GetBytes(32))
            .Replace('+', '-').Replace('/', '_').TrimEnd('=');
}

// JSON-настройки запросов scope'а: camelCase не нужен (тег принимает оба регистра полей запроса;
// ответы читаем динамически), отступ — только для читаемого конфига scope'а.
internal static class OpenCodeJson
{
    public static readonly JsonSerializerOptions Options = new();
    public static readonly JsonSerializerOptions Indented = new() { WriteIndented = true };
}