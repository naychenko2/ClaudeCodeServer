using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Llm.Gateway;

namespace ClaudeHomeServer.Services.Llm.OpenCode;

// =================================================================================================
// Адаптер пилота OpenCode V2 (фича «Сменные харнессы CCS», шаг H4A; эпик c4946503, задача
// 548d36b7). Контракт — ILlmSessionAdapter (H2C): адаптер возвращается реестром HARNESS-ключом
// КАК ЕСТЬ, без фолбэка и без ClaudeSession/Claude-JSONL; события — только через
// LlmSessionContext.OnMessage штатными ServerMessage (сырые кадры V2Event из адаптера не
// выходят — второй журнал расхода не плодим).
//
// Архитектура (инвариант карточки — ServerScope):
//  • OpenCodeProcess — один изолированный сервер `opencode serve` на область (чат × владелец):
//    свой scope-каталог ВНЕ рабочих корней, свой пароль (Basic-авторизация closed loopback
//    адреса), свой токен шлюза /gw (TurnTokenLifetime.Process), своя MCP-секция конфига;
//  • OpenCodeEvents — SSE-поток /api/event → ServerMessage с фильтрами области/векасти/
//    поколения/закрытия (чужие и старые события не применяются);
//  • эта карточка (OpenCodeSession) — жизненный цикл чата: создание родной сессии
//    (POST /api/session, родной ID — свой формат, не переиспользуем чужие) ИЛИ
//    восстановление закреплённой в привязке сессии (resume, D-H5B-2: родной ID пишется
//    в SessionHarnessBinding через шов контекста — семантику SessionStore.TryBindHarness;
//    после рестарта сервера чат ВОССТАНАВЛИВАЕТ сессию движка, а неизвестный/чужой ID
//    даёт явный отказ без создания новой — молчаливая подмена контекста недопустима,
//    note §5.8). Отказ 404 ВОССТАНОВИМ (блокер C-D-H5B-1): в том же ходе новая сессия
//    НЕ создаётся, но привязка сбрасывается — следующий ход StartAsync уходит в создание,
//    и тупика «каждый ход падает 404» нет; сверка недоступна (обрыв/5xx) — привязка
//    не тронута (fail-closed), ходы (POST /api/session/{id}/prompt), «Стоп»
//    (POST /interrupt), dispose (дерево гасится).
//
// Граница H4A/H4B: права (once/reject — решение «всегда» остаётся в CCS), формы (ответ/
// отмена — раздельные операции), восстановление после разрыва (единственный владелец —
// OpenCodeRecovery), steer/queue через inbox, switchModel, сжатие — реализованы в H4B
// (OpenCodeControl/OpenCodeRecovery, сверка операций с OpenAPI тега v2.5.1). Неподдерживаемое
// (план, агенты/потомки, effort, режимы прав, походовая смена модели голосом) — явные
// no-op/отказы, а не молчаливое согласие (контракт H2C: «отсутствие прав ≠ согласие»).
//
// Инварианты H4B (пути к ним — OpenCodeControl):
//  • ответ на права — только once/reject; «всегда» помнит CCS (AutoAllowTools сессии,
//    TurnProcessHost.cs:935-943), тегу посылается однократность;
//  • остановка — POST /interrupt БЕЗ resume=true (возобновление steer-хвоста «стопом» не
//    называется) + гашение висящих форм-вопросов (отмена — отдельная операция);
//  • switchModel — только провайдер пилота (ccs-gw): чужой префикс — отказ ДО отправки;
//  • постановка хода идемпотентна по id сообщения («msg_»-паттерн тега); неизвестный исход
//    (5xx/обрыв) НЕ повторяется действием — сверка по сохранённому ID в истории, при
//    неопределённости — явная остановка (RecoveryRace);
//  • 404 на восстановлении/постановке — сессия НЕ создаётся заново, ход рвётся честной
//    ошибкой; на восстановлении 404 дополнительно сбрасывает привязку (блокер
//    C-D-H5B-1) — следующий ход создаёт НОВУЮ сессию (отказ виден человеку, тупика нет).
//
// Модель хода: адаптер не резолвит назначения сам (штов провайдера в конструкторе нет):
// берёт resolvedModel (проводка H5B подаст эффективную модель маршрута) либо явный
// Session.Model; пустая модель — отказ ДО запуска, а не «дефолтная модель сервера».
//
// Флаг: адаптер в проде за выключенным alternate-harnesses (гейт фабрики не подаётся до
// H5B); регистрация в HarnessRegistry и про-вайлинг — H5B. Запуск — только через среду
// IProcessLauncher (инвариант H2E: изоляция, чистое окружение, токен /gw — запасного
// старта на хосте у пилота нет).
// =================================================================================================
public sealed class OpenCodeSession : ILlmSessionAdapter
{
    // Бинарь `opencode serve` (паспорт стенда H4A): имя пакета тега v2.5.1. Прод-проводка
    // (H5B, LlmSubsystem) переопределяет его ключом Harnesses:OpenCode:Executable.
    public const string DefaultExecutable = "opencode";

    private readonly Session _info;
    private readonly LlmSessionContext _context;
    private readonly ServerTurnGateway? _serverGateway;
    private readonly string _executable;
    private readonly TimeSpan _readyTimeout;
    private readonly string? _apiBaseUrlOverride;
    private readonly IReadOnlyDictionary<string, OpenCodeMcpServer>? _mcpServers;
    private readonly string? _tempBase;
    private readonly string? _resolvedModel;
    // H6W: режим инструментов серии (codemode:false | code-mode; null — умолчание
    // адаптера: конфиг scope'а прежний, codemode:false — инвариант H4B). Часть снимка
    // запуска: валидируется в конструкторе (HarnessToolModes.Validate), читается
    // StartAsync при создании OpenCodeProcess — живой ход серию чужого контекста
    // не принимает (HarnessSeriesRace в HarnessSeriesTests).
    private readonly string? _harnessToolMode;
    // H6P: явная ревизия MCP-протокола для конфига scope'а («legacy» на стенде H6P; null —
    // прежнее поведение движка auto).
    private readonly string? _mcpProtocol;

    private OpenCodeProcess? _process;
    private OpenCodeEvents? _events;
    private OpenCodeControl? _control;
    private OpenCodeRecovery? _recovery;
    private string? _nativeSessionId;
    private string _model = "";
    private int _disposed;
    private long _submittedTurnSeq;
    // Потолок ожидания SSE-подписки до POST /prompt (блокер C-H6X-2): подписка обязана
    // установиться до постановки хода, иначе volatile-поток теряет события (включая терминал).
    private static readonly TimeSpan EventStreamConnectTimeout = TimeSpan.FromSeconds(10);

    // D15-H6W (блокер вердикта C-H6W кандидат 9): отпечаток MCP-записей, запечённых
    // в opencode.json (HarnessSeriesMcp.AuthFingerprint — one-way слепок url/headers,
    // не сам секрет; продуктовая идиома — AuthVersion в отпечатке запуска,
    // ClaudeSession.cs:1838-1840). Конфиг запекается ОДИН раз на старте процесса
    // (OpenCodeProcess.cs:314-317), адаптер живёт между ходами (TurnProcessHost.cs:215):
    // без снимка ротация токена (OAuth-заголовок реестра — TTL часы; сервисный JWT —
    // 7 сут) оставил бы живой процесс с 401 от MCP-вызовов до конца его жизни.
    // Снимок берётся в StartAsync (из того, что реально запечено), сверка —
    // LaunchSnapshotStale (хост зовёт её до переиспользования адаптера).
    private string? _launchAuthFingerprint;
    // Минор C-D15-H6W #3: сбой пересчёта отпечатка логируется ОДИН раз на адаптер —
    // сверка зовётся на каждом переиспользовании, постоянный сбой провайдера токена
    // не должен шуметь в Console.Error на каждый ход.
    private int _fingerprintFailLogged;

    // Заявки ответов (H4B): одно решение на requestId/formId в пределах адаптера — вторая
    // защита поверх claim'а TurnProcessHost (H2E): повторный клик и поздний кадр прежнего
    // прогона не плодят второго POST в тег.
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, byte> _permissionClaims =
        new(StringComparer.Ordinal);
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, byte> _formClaims =
        new(StringComparer.Ordinal);

    public OpenCodeSession(Session info, LlmSessionContext context,
        ServerTurnGateway? serverGateway = null, string executable = DefaultExecutable,
        TimeSpan? readyTimeout = null, string? apiBaseUrlOverride = null,
        IReadOnlyDictionary<string, OpenCodeMcpServer>? mcpServers = null, string? tempBase = null,
        string? resolvedModel = null, string? mcpProtocol = null)
    {
        _info = info;
        _context = context;
        _serverGateway = serverGateway;
        _executable = executable;
        _readyTimeout = readyTimeout ?? TimeSpan.FromSeconds(90);
        _apiBaseUrlOverride = apiBaseUrlOverride;
        _mcpServers = mcpServers;
        _tempBase = tempBase;
        _resolvedModel = resolvedModel;
        _mcpProtocol = mcpProtocol;
        // H6W: допуск режима opencode-серий — второй линии после фабрики
        // (HarnessToolModes.Validate): адаптер, собранный в обход FactoryRoute,
        // чужой режим не примет — отказ ДО любого запуска (ноль процессов).
        _harnessToolMode = HarnessToolModes.Normalize(context.HarnessToolMode);
        HarnessToolModes.Validate(HarnessContract.OpenCodeV2, _harnessToolMode);
    }

    public Session Info => _info;

    public string HarnessKey => HarnessContract.OpenCodeV2;

    // Возможности пилота (допуск фабрики — пересечение маршрут ∩ адаптер ∩ политика, H2C):
    // объявляется только ТО, что реализовано и проверено (H4A — запуск/события; H4B — права,
    // формы, inbox-уточнение, сжатие — на двойнике тега v2.5.1; реальный контур — H6P-стенд).
    // Непроверенное — false, а не «наверное есть»: режим плана, субагенты/потомки, effort
    // (явный отказ — не поддерживается движком пилота), режимы прав и картинки — за границей
    // шага; тулсеты MCP — H6W: SupportsMcp=true только в серии (явный список MCP в конфиге
    // scope'а, HarnessSeriesMcp); Code Mode (серия code-mode): вложенный вызов идёт через
    // тот же ЛИСТОВОЙ permission.assert (tool/mcp.ts:105; цепочка codemode/tool.ts:748 →
    // tool.ts:665-666 → 363-385 → 314-334 → tool/runtime.ts:96); codemode/tool.ts:745
    // permission.nested — атрибуция вызова, не проверка (permission.ts:172-176, 236-246).
    // Допуск серии-5 — решение карточки 3703f9fb (HarnessToolModes.OpenCodeCodeModeAdmission).
    public LlmCapabilities Capabilities => LlmCapabilitiesCatalog.Claude with
    {
        Provider = HarnessContract.OpenCodeV2,
        DisplayName = "OpenCode",
        HarnessKey = HarnessContract.OpenCodeV2,
        SupportsPlanMode = false,
        // Сжатие (H4B): POST /compact — control-элемент inbox с пробуждением движка
        // (core-session.ts:282-303) + durable-события compaction.* в ленту.
        SupportsCompact = true,
        // Уточнение идущего хода (H4B): inbox-постановка delivery=steer (доставка до следующего
        // вызова модели, в т.ч. посреди работы) — эхо durable-событий session.inbox.*.
        SupportsMidTurnInput = true,
        SupportsAgents = false,
        SupportsEffort = false,
        SupportsPermissionModes = false,
        SupportsImages = false,
        // H6W: MCP-возможность — только в серии (явный список HarnessSeriesMcp в конфиге
        // scope'а); вне серии — прежний fail-closed H4A (умолчание не меняем).
        SupportsMcp = _harnessToolMode is not null,
        TierStrong = null,
        TierMedium = null,
        TierWeak = null,
    };

    // Родной ID сессии OpenCode (свой формат, не id чата CCS; не средство аутентификации).
    // До создания сессии — null: неизвестная родная сессия ≠ успешное восстановление (H2C).
    public string? NativeSessionId => _nativeSessionId;

    public bool HasLiveTurn => _events?.RunActive == true;
    // Очередь следующего хода (H4B): inbox-постановка delivery=queue, принятая движком и ещё
    // не доставленная (durable session.inbox.enqueued/delivered — ledger OpenCodeEvents).
    public bool HasQueuedTurn => _events?.HasQueuedItem == true;
    public bool OrchestrationActive => false;
    public bool HasPendingBg => false;
    public bool HasTrackedBg => false;
    public bool HasTrackedCommandBg => false;
    public bool IsContinuationInFlight => false;
    public int CurrentTurnAgentDepth => 0;
    public bool CurrentTurnSuppressTasksExecute => false;
    public long SubmittedTurnSeq => Interlocked.Read(ref _submittedTurnSeq);

    // D15-H6W (блокер вердикта C-H6W кандидат 9): снимок запуска устарел? Хост зовёт
    // это до переиспользования адаптера (TurnProcessHost.EnsureProcessCoreAsync).
    // Отпечаток считается от ТЕКУЩИХ контекстов (TokenFactory даёт свежий токен на
    // каждую сборку — ADR-012 волна 2): ротация Bearer/OAuth-заголовка, смена URL
    // или снимка реестра делает снимок устаревшим; без изменений — тёплый процесс
    // не тревожится (отпечаток стабилен). Ошибка подсчёта (сбой провайдера/токена)
    // адаптер устаревшим НЕ объявляет — best-effort (fail-open задокументирован): факт
    // логируется ОДИН раз на адаптер (минор C-D15-H6W #3 — сверка зовётся на каждом
    // переиспользовании, шум на каждый ход не годится), переиспользование сохраняется.
    // Нет живого процесса/адаптер погашен — нечего ротировать.
    public bool LaunchSnapshotStale
    {
        get
        {
            if (_process is null || Volatile.Read(ref _disposed) == 1) return false;
            try
            {
                return !string.Equals(
                    FingerprintOf(_mcpServers ?? BuildSeriesMcpServers()),
                    _launchAuthFingerprint, StringComparison.Ordinal);
            }
            catch (Exception ex)
            {
                if (Interlocked.Exchange(ref _fingerprintFailLogged, 1) == 0)
                    Console.Error.WriteLine(
                        $"[OpenCodeSession] Отпечаток авторизации не пересчитан ({ex.Message}): "
                        + "снимок запуска считается действующим (повторные сбои не дублируются).");
                return false;
            }
        }
    }

    // Отпечаток MCP-записей, которые РЕАЛЬНО запекаются в конфиг scope'а (запись
    // OpenCode в opencode.json всегда типа "remote" — BuildConfigJson).
    private static string? FingerprintOf(IReadOnlyDictionary<string, OpenCodeMcpServer>? servers) =>
        servers is null
            ? null
            : HarnessSeriesMcp.AuthFingerprint(servers
                .Select(kv => (kv.Key, "remote", kv.Value.Url, kv.Value.Headers)).ToList());

    // H6W: явный список MCP для серий opencode-v2 (codemode:false и code-mode — ОДИН
    // и тот же список, единственное различие серий — значение CodeMode в записи сервера
    // конфига). Источники — те же контексты хода, что у продуктовой http-ветки эталона
    // (HarnessSeriesMcp: notes/tasks/knowledge + crowd-снимок mcp-crowd из реестра
    // владельца; stdio-записи серия не объявляет — изолированный профиль их не исполнит).
    // Вне серии (HarnessToolMode null) — null: конфиг scope'а прежний, H6W не меняет.
    private IReadOnlyDictionary<string, OpenCodeMcpServer>? BuildSeriesMcpServers()
    {
        if (_harnessToolMode is null) return null;
        var servers = new Dictionary<string, OpenCodeMcpServer>(StringComparer.Ordinal);
        foreach (var s in HarnessSeriesMcp.Build(_context, _info.Id))
            servers[s.Key] = new OpenCodeMcpServer(s.Url, s.Headers);
        return servers;
    }

    // ─── Жизненный цикл ─────────────────────────────────────────────────────────────────────

    public async Task StartAsync()
    {
        if (_process is not null) return;
        if (Volatile.Read(ref _disposed) == 1)
            throw new ObjectDisposedException(nameof(OpenCodeSession));

        var ownerId = _context.OwnerId ?? _info.OwnerId;
        if (string.IsNullOrWhiteSpace(ownerId))
            throw new OpenCodeServerRefusedException(
                "Не определён владелец хода чата: пилот «opencode-v2» запускается только для "
                + "чатов с владельцем (изоляция per-owner — ServerScope).");

        // Привязка движка (D-H5B-2): чат, закреплённый за ЧУЖИМ движком, opencode-v2 не
        // запускает — смешения родных историй между движками нет (note §5.8). Отказ ДО
        // запуска (ноль процессов). Пустой/пробельный ключ равен отсутствию привязки
        // (эталонная конвенция H2D: SessionStore.Load/EffectiveHarnessKey) — создание.
        var bindingKey = _info.HarnessBinding?.HarnessKey?.Trim();
        if (!string.IsNullOrEmpty(bindingKey)
            && !string.Equals(bindingKey, HarnessContract.OpenCodeV2, StringComparison.Ordinal))
            throw new OpenCodeServerRefusedException(
                $"Чат привязан к движку «{bindingKey}»: харнесс «opencode-v2» не запускается — "
                + "возврат на эталонный или другой движок это НОВЫЙ чат, а не замена движка "
                + "у существующего (смешения родных историй нет).");

        var model = !string.IsNullOrWhiteSpace(_resolvedModel) ? _resolvedModel!
            : !string.IsNullOrWhiteSpace(_info.Model) ? _info.Model!
            : throw new OpenCodeServerRefusedException(
                "Харнесс «opencode-v2» запускается только с явной моделью хода: проводка "
                + "эффективной модели маршрута в адаптер — зона H5B (умолчание сервера пилоту "
                + "не выдаётся — это была бы тихая подмена маршрута).");
        _model = model;

        // H6W: в серии — ЯВНЫЙ список MCP (HarnessSeriesMcp; серии 4 и 5 получают
        // ОДИН и тот же список — различие серий только в значении CodeMode);
        // явно поданный _mcpServers (шов тестов/H5B-регистрация) приоритетнее.
        var bakedMcpServers = _mcpServers ?? BuildSeriesMcpServers();
        // D15-H6W (блокер вердикта C-H6W кандидат 9): снимок авторизации запуска —
        // отпечаток ТОГО, что запекается в opencode.json; LaunchSnapshotStale сверяется
        // с ним (идиом AuthVersion — ClaudeSession.cs:1838-1840).
        _launchAuthFingerprint = FingerprintOf(bakedMcpServers);

        var process = new OpenCodeProcess(new OpenCodeProcessOptions
        {
            OwnerId = ownerId,
            ChatId = _info.Id,
            RootPath = _context.RootPath,
            Model = model,
            Launcher = _context.Launcher,
            Gateway = _serverGateway,
            LlmGatewayApiUrl = _context.LlmGatewayApiUrl,
            Executable = _executable,
            ReadyTimeout = _readyTimeout,
            ApiBaseUrlOverride = _apiBaseUrlOverride,
            McpServers = bakedMcpServers,
            CodeMode = _harnessToolMode == HarnessToolModes.OpenCodeCodeMode,
            McpProtocol = _mcpProtocol,
            TempBase = _tempBase,
        });
        _process = process;
        // Отказ запуска (изоляция/шлюз/версия/адрес/готовность) — ДО создания сессии и до
        // любой отправки: процесс гасится внутри OpenCodeProcess.StartAsync (своим catch).
        await process.StartAsync().ConfigureAwait(false);

        // Сторож смерти единственный, и порядок эмиссий детерминирован: сначала события
        // (честный обрыв активного хода), потом ExitedMessage в ленту.
        _ = WatchDeathAsync(process);

        // Родная сессия движка (D-H5B-2, ремонт блокера C-H5B-2): ВОССТАНОВЛЕНИЕ сессии,
        // закреплённой в привязке (первый запуск адаптера после рестарта сервера), либо
        // создание новой — с первой же записью её ID в привязку (иначе рестарт молча
        // терял контекст: привязка не заполнялась, IsResume всегда false, resume-пути нет).
        // Resume — ТОЛЬКО из привязки своего движка (ключ сверяется дословно: пустой
        // ключ равен отсутствию привязки — конвенция H2D; битая запись с пустым ключом
        // и чужим ID не восстанавливается, а уходит в создание и кричит при записи).
        var resumeNativeId = _info.HarnessBinding is { } bound
            && string.Equals(bound.HarnessKey?.Trim(), HarnessContract.OpenCodeV2, StringComparison.Ordinal)
            && !string.IsNullOrWhiteSpace(bound.NativeSessionId)
            ? bound.NativeSessionId.Trim()
            : null;
        var isResume = false;
        if (resumeNativeId is not null)
        {
            // Сверка со сервером до эмиссий: адрес live-процесса есть только у него,
            // поэтому проба после запуска — но до SessionStartedMessage. Отказ гасит
            // дерево (DisposeAsync: kill + отзыв токена + уборка scope-каталога) —
            // сироты и половины сессии не остаётся.
            var exists = await new OpenCodeControl(process, resumeNativeId)
                .SessionExistsAsync().ConfigureAwait(false);
            if (exists is not true)
            {
                await DisposeAsync().ConfigureAwait(false);
                if (exists == false)
                {
                    // 404 SessionNotFoundError: движок сессию не знает (рестарт/сброс
                    // состояния сервера). Явный отказ — НОВАЯ сессия в этом же ходе НЕ
                    // создаётся (молчаливой подмены контекста нет), но тупиком путь не
                    // остаётся (блокер C-D-H5B-1): привязка СБРАСЫВАЕТСЯ, и следующий
                    // ход StartAsync уходит в ветку создания — новая сессия видна
                    // человеку этим отказом. Сверка недоступна (null: обрыв/5xx) —
                    // привязка НЕ тронута: сессия может быть жива (fail-closed).
                    ResetNativeSessionBinding();
                    throw new OpenCodeSessionGoneException(resumeNativeId,
                        " Контекст движка после рестарта утерян (состояние сервера сброшено): "
                        + "привязка сброшена — следующий ход начнёт НОВУЮ сессию движка, "
                        + "история прежней сессии не восстанавливается.");
                }
                throw new OpenCodeServerRefusedException(
                    $"Родная сессия чата «{resumeNativeId}» не сверена с сервером OpenCode "
                    + "(обрыв/5xx): отказ без создания новой сессии — молчаливая подмена "
                    + "контекста недопустима (note §5.8).");
            }
            _nativeSessionId = resumeNativeId;
            isResume = true;
        }
        else
        {
            // Родная сессия движка: свой id (идемпотентное создание по id — повтор безопасен),
            // location не передаётся — умолчанию сервера равен его cwd (рабочий корень чата,
            // Driver среды маппит путь сам: контейнерный путь адаптеру не известен).
            // Формат id — паттерн тега Session.ID («^ses», openapi.json v2.5.1): голый Guid
            // реальным сервером отклоняется (сверка H4B).
            // Провал создания (не-2xx / сбой разбора JSON / сетевое исключение): дерево процесса
            // УЖЕ живо (process.StartAsync прошёл успешно) — гасим его ПЕРЕД throw тем же приёмом,
            // что в resume-ветке: отзыв токена шлюза + удаление scope-каталога. Иначе каждая
            // неудачная попытка оставляет сироту `opencode serve` (WatchDeathAsync не убивает,
            // ProcessRegistry косит сирот только при рестарте CCS), а откат TurnProcessHost
            // (entry.Process=null) делает повторы достижимыми — сирота на каждую попытку.
            // Инвариант: ноль запусков — ноль остатков (OpenCodeProcess.cs:34-36,41-42).
            try
            {
                _nativeSessionId = await CreateNativeSessionAsync(process).ConfigureAwait(false);
            }
            catch
            {
                await DisposeAsync().ConfigureAwait(false);
                throw;
            }
            // ID — в привязку (тех же семантик, что SessionStore.TryBindHarness): переживший
            // рестарт чат восстановит ЭТУ сессию, а не плодит новую.
            PersistNativeSessionId(_nativeSessionId);
        }

        await _context.OnMessage(new SessionStartedMessage(
            _nativeSessionId, isResume, _model, _info.Mode.ToWireToken(),
            _context.RootPath, ToolCount: 0, McpServers: null,
            Provider: HarnessContract.OpenCodeV2, Capabilities, TurnWorktree: null,
            // Факты движка (H5B): ключ пилота и версия контракта CCS↔харнесс.
            HarnessKey: HarnessContract.OpenCodeV2, ContractVersion: HarnessContract.Version)).ConfigureAwait(false);

        // Подписка на события — после создания родной сессии: кадры адресуются её id.
        var events = new OpenCodeEvents(process, _nativeSessionId, _context.OnMessage, UpstreamOfRoute);
        _events = events;

        // Контрольная плоскость (H4B) и восстановление: единственный владелец провала —
        // OpenCodeRecovery; ридер событий делегирует ему каждый разрыв ПОСЛЕ установления
        // нового SSE-соединения и ДО первого чтения потока (подписка до чтения — окно
        // log.synced→SSE закрыто, блокер C-H4B-4): журнал, прочитанный после подключения,
        // накрывает весь провал, а хвост после его watermark приходит живым потоком.
        var control = new OpenCodeControl(process, _nativeSessionId);
        _control = control;
        var recovery = new OpenCodeRecovery(process, control, events, _context.OnMessage);
        _recovery = recovery;
        events.OnStreamGap = () => recovery.ReplayGapAsync(CancellationToken.None);

        await events.StartAsync().ConfigureAwait(false);
    }

    private async Task WatchDeathAsync(OpenCodeProcess process)
    {
        await process.DiedTask.ConfigureAwait(false);
        // Намеренное погашение (dispose/отказ запуска) — не смерть: ленту не трогать.
        if (Volatile.Read(ref _disposed) == 1) return;
        if (_events is not null) await _events.OnProcessDiedAsync().ConfigureAwait(false);
        try { await _context.OnMessage(new ExitedMessage()).ConfigureAwait(false); }
        catch { /* ExitedMessage клиенту — best-effort */ }
    }

    private async Task<string> CreateNativeSessionAsync(OpenCodeProcess process)
    {
        // Паттерн тега: Session.ID — «^ses» (openapi.json v2.5.1).
        var nativeId = OpenCodeContract.NewSessionId();
        var body = new Dictionary<string, object?>
        {
            // Идемпотентность тега: «if a session with this ID already exists, it is returned
            // unchanged, so retries are safe» — повтор старта не плодит сессий.
            ["id"] = nativeId,
            ["model"] = new Dictionary<string, string>
            {
                ["providerID"] = OpenCodeContract.ProviderKey,
                ["id"] = _model,
            },
        };
        // H6P (подзадача 7903df30): ask-политика стенда для permission-deny/limited-persona.
        // Без неё сервер идёт политикой агента Build (allow-all), и сценарии прав мерят
        // инструкцию, а не реальный отказ. null — поля нет, тело прежнее (H4B).
        if (OpenCodeProcess.BuildSessionPermissions(_context.HarnessPermissionAsk) is { } permissions)
            body["permissions"] = permissions;
        using var response = await process
            .SendAsync(HttpMethod.Post, OpenCodeContract.SessionsPath, body, CancellationToken.None)
            .ConfigureAwait(false);
        if (!response.IsSuccessStatusCode)
            throw new InvalidOperationException(
                $"Сервер OpenCode не создал сессию: HTTP {(int)response.StatusCode}.");
        var text = await response.Content.ReadAsStringAsync(CancellationToken.None).ConfigureAwait(false);
        using var doc = JsonDocument.Parse(text);
        if (doc.RootElement.ValueKind == JsonValueKind.Object
            && doc.RootElement.TryGetProperty("id", out var idEl)
            && idEl.ValueKind == JsonValueKind.String && idEl.GetString() is { Length: > 0 } returned)
            return returned;
        return nativeId;
    }

    // Запись родного ID в привязку (D-H5B-2): шов контекста BindNativeSession — та же
    // семантика, что у SessionStore.TryBindHarness (H2D: per-chat лок стора, допуск
    // флагом alternate-harnesses, белый список ID, attempt/версия — поздний кадр старой
    // попытки и конфликт версий запись НЕ меняют). Снимок attempt/версии берётся из
    // привязки чата на момент старта (создание: привязка свежая — Attempt=0/Version=1,
    // первая запись даёт Attempt=1/Version=2 — конвенция HarnessEntryTests). Отказ
    // записи (конфликт/старый ответ/отзыв флага) ход НЕ роняет: родная сессия жива и
    // отвечает, но факт логируется — без записи следующий рестарт не сможет восстановить
    // сессию (resume-ветка StartAsync читает именно привязку). Шова нет (тесты/стор не
    // подан) — запись невозможна, ход штатный.
    private void PersistNativeSessionId(string nativeId)
    {
        var seam = _context.BindNativeSession;
        if (seam is null) return;
        var binding = _info.HarnessBinding;
        var attempt = (binding?.Attempt ?? 0) + 1;
        var expectedVersion = binding?.Version ?? 0;
        try
        {
            if (!seam(nativeId, attempt, expectedVersion))
                Console.Error.WriteLine(
                    $"[OpenCodeSession] Родной ID {nativeId} не записан в привязку (конфликт/"
                    + "старый ответ): после рестарта сервера сессия не восстановится.");
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine(
                $"[OpenCodeSession] Родной ID {nativeId} не записан в привязку ({ex.Message}): "
                + "после рестарта сервера сессия не восстановится.");
        }
    }

    // Сброс nativeId в привязке (блокер C-D-H5B-1): зовётся ТОЛЬКО после явного 404
    // (движок гарантированно сессию не знает — сверка недоступна (null) сброс не делает:
    // сессия может быть жива, fail-closed). Пишет через ТОТ ЖЕ шов BindNativeSession
    // (семантика TryBindHarness: per-chat лок, допуск флагом, attempt/версия — снимок
    // привязки на момент вызова), nativeSessionId=null: привязка к движку сохраняется,
    // родной ID теряется. Следующий StartAsync читает пустой ID → ветка создания: чат
    // ВОССТАНАВЛИВАЕТ ход новой сессией движка, а не упорно падает 404 (тупик).
    // Отказ записи (отзыв флага/конфликт версии) отказ НЕ глотает: он уже заявлен
    // вызывающему, факт сброса логируется (тот же приём, что у PersistNativeSessionId).
    private void ResetNativeSessionBinding()
    {
        var seam = _context.BindNativeSession;
        if (seam is null) return; // шова нет (тесты/стор не подан) — сбрасывать нечем
        var binding = _info.HarnessBinding;
        if (binding is null) return;
        var attempt = binding.Attempt + 1;
        var expectedVersion = binding.Version;
        try
        {
            if (!seam(null, attempt, expectedVersion))
                Console.Error.WriteLine(
                    $"[OpenCodeSession] Сброс привязки после 404 не состоялся (конфликт/старый "
                    + "ответ): следующий ход повторит отказ 404, чем упрётся в ту же сверку.");
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine(
                $"[OpenCodeSession] Сброс привязки после 404 не состоялся ({ex.Message}): "
                + "следующий ход повторит отказ 404.");
        }
    }
    // ─── Ход ────────────────────────────────────────────────────────────────────────────────

    public async Task SendMessageAsync(string text, IReadOnlyList<string>? attachedPaths = null,
        int agentDepth = 0, bool suppressTasksExecute = false, string? turnModelOverride = null)
    {
        if (_disposed is 1 || _events is null || _process is null || _nativeSessionId is null)
            throw new InvalidOperationException(
                "Сессия OpenCode не запущена: StartAsync не вызывался или завершился отказом.");
        // Делегированный ход: агентские тулзы пилот не подключает (H4B/H5B) — ход агента
        // из другого чата сюда не ведём, отказ явный, а не тихое исполнение без урезания.
        if (agentDepth > 0)
            throw new InvalidOperationException(
                "Делегированные ходы (chats_send, agentDepth > 0) харнессом «opencode-v2» пока "
                + "не поддерживаются: агентские тулзы пилота не подключены.");
        // Смена модели хода — switchModel сессии OpenCode (POST /session/{id}/model) — H4B;
        // в H4A явный override не игнорируем молча, а отказываем (контракт H2C).
        if (turnModelOverride is not null)
            throw new InvalidOperationException(
                "Смена модели на лету харнессом «opencode-v2» пока не поддерживается "
                + "(OpenControl — H4B): модель хода фиксирована при запуске.");
        // Блокер C-H4A-4: второй ход отклоняется от ArmRun ДО терминала (не только после
        // execution.started): guard по RunActive дырявил окно до кадра started — второй
        // ArmRun подменял TCS, и первый ожидающий (без таймаута) висел вечно. Занятость
        // заявлена атомарно в ArmRun (CAS) — гонка двух отправок отклоняется второй.
        if (_events.RunBusy)
            throw new InvalidOperationException(
                "У сессии OpenCode уже идёт ход: повторная отправка во время активного хода "
                + "отклонена (терминал один на ход/попытку).");

        // Паттерн тега: Session.Message.ID — «^msg_» (openapi.json v2.5.1); id — ключ
        // идемпотентности постановки (его же сверка при неизвестном исходе — RecoveryRace).
        var messageId = OpenCodeContract.NewMessageId();
        var body = new Dictionary<string, object?> { ["id"] = messageId, ["text"] = text };
        if (attachedPaths is { Count: > 0 })
        {
            // Вложения — file: URI (PromptInput.FileAttachment тега). Относительный путь молча
            // не подменяется cwd сервера: путь обязан быть абсолютным, иначе отказ.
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

        // Постановка хода: arm → POST → ожидание терминала. id сообщения — ключ идемпотентности
        // тега (повтор с тем же id не плодит вторую постановку); attempt — новый на каждый вызов.
        var control = _control
            ?? throw new InvalidOperationException("Контрольная плоскость OpenCode не создана (StartAsync).");
        // Блокер C-H6X-2: подписка GET /api/event должна быть установлена ДО POST /prompt —
        // поток volatile, события до подключения теряются безвозвратно (первое подключение
        // gap-восстановлением не накрывается). Ждём сигнал соединения, а не фиксированную паузу.
        if (!await _events.WaitForConnectedAsync(EventStreamConnectTimeout).ConfigureAwait(false))
            throw new InvalidOperationException(
                $"SSE-поток /api/event не установлен за {EventStreamConnectTimeout.TotalSeconds:0} с: "
                + "ход не отправлен — события хода были бы потеряны.");
        _events.ArmRun();
        Interlocked.Increment(ref _submittedTurnSeq);
        var submit = await control
            .SubmitPromptAsync($"{OpenCodeContract.SessionsPath}/{_nativeSessionId}/prompt", body, CancellationToken.None)
            .ConfigureAwait(false);
        if (submit == OpenCodePromptSubmit.Refused)
        {
            // Явный отказ сервера (4xx): действие не состоялось — ожидатель не висит вечно.
            _events.CancelRun();
            throw new InvalidOperationException(
                "Сервер OpenCode отклонил постановку хода (4xx): ход не отправлен.");
        }
        if (submit == OpenCodePromptSubmit.Unknown)
        {
            // Исход неизвестен (5xx/обрыв ПОСЛЕ отправки): ПОВТОР ДЕЙСТВИЯ ЗАПРЕЩЁН — сверка
            // постановки по сохранённому ID с историей (RecoveryRace, инвариант карточки:
            // подтверждение HTTP не доказательство попадания в модель, но и повтор — нет).
            var exists = await control.MessageExistsAsync(messageId, CancellationToken.None).ConfigureAwait(false);
            if (exists == false)
            {
                _events.CancelRun();
                throw new InvalidOperationException(
                    "Постановка хода не состоялась: сервер не ответил, и сообщение с этим id "
                    + "в истории сессии отсутствует.");
            }
            if (exists is null)
            {
                _events.CancelRun();
                throw new InvalidOperationException(
                    "Исход постановки хода неизвестен: сервер не ответил, и история сессии "
                    + "недоступна для сверки — явная остановка вместо повтора действия.");
            }
            // exists == true: ход принят движком — ждём терминал (durable-события; провал
            // между ними закроет восстановление журнала).
        }
        // Терминал один на ход: успех/отказ/прерывание приходят из потока событий (durable),
        // смерть процесса рвёт ход честной ошибкой (OnProcessDiedAsync) — обрыв не «успех».
        await _events.WaitForTerminalAsync(CancellationToken.None).ConfigureAwait(false);
    }

    // «Стоп»: POST /interrupt — best-effort, без исключения в вызывающего (гасим намеренно).
    // Инвариант H4B: БЕЗ query resume=true — тег возобновил бы отложенные steer-элементы и
    // control-хвост (openapi.json session.interrupt), а «Стоп» гасит ход, не продолжая его
    // хвостом. Висящие формы-вопросы гасятся ОТМЕНОЙ (отдельная операция от ответа): после
    // остановки ход карточка не должна оставаться живой на клиентах. Терминал interrupted
    // приходит потоком событий; если сессии ещё нет — некуда прерывать.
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
                            $"[OpenCodeSession] Форма {formId} не отменена при остановке: {ex.Message}");
                    }
                }
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"[OpenCodeSession] Interrupt не доставлен ({control.SessionId}): {ex.Message}");
            }
        });
    }

    // ─── Операции управления (H4B, OpenCodeControl; сверены с OpenAPI тега v2.5.1) ─────────

    // Сжатие: POST /compact {id, delivery:"steer"} — control-элемент inbox, пробуждающий
    // движок (core-session.ts:282-303): работает и из простоя. Отказ — явная ошибка
    // вызывающему (молчаливого «сожалеем, не вышло» нет).
    public async Task CompactAsync()
    {
        var control = _control ?? throw new InvalidOperationException(
            "Сессия OpenCode не запущена: StartAsync не вызывался или завершился отказом.");
        await control.CompactAsync(OpenCodeContract.NewMessageId(), CancellationToken.None).ConfigureAwait(false);
    }

    // Ответ на права: behavior allow|deny|allow_always → decision once|reject.
    // «Всегда» В ТАГ не уходит (инвариант H4B): бессрочное разрешение помнит CCS
    // (AutoAllowTools сессии, TurnProcessHost.cs:935-943), тегу посылается ОДНОВРЕМЕННОЕ
    // разрешение текущего запроса. Просроченный ответ (requestId вне ledger: карточка не
    // заявлена этому поколению или уже урегулирована) — ноль действий. Повторный клик —
    // одно решение на requestId (claim-слот поверх H2E-заявки TurnProcessHost).
    // Блокер C-H4B-1: claim берётся ПОСЛЕ валидации behavior (неизвестный behavior — явный
    // отказ и НОЛЬ действий, слот не израсходуется) и СНИМАЕТСЯ при сбое доставки
    // (5xx/сеть/обрыв): повтор с валидным решением по тому же requestId доходит до тега,
    // право не теряет возможность ответа.
    public void RespondPermission(string requestId, string behavior)
    {
        var control = _control;
        var events = _events;
        if (control is null || events is null) return; // до StartAsync отвечать некуда
        if (!events.IsPendingPermission(requestId))
        {
            Console.Error.WriteLine(
                $"[OpenCodeSession] Ответ на право просрочен ({requestId}): запрос не висит — ноль действий.");
            return;
        }
        var decision = behavior switch
        {
            "allow" => "once",
            "deny" => "reject",
            "allow_always" => "once",
            _ => null,
        };
        if (decision is null)
        {
            Console.Error.WriteLine(
                $"[OpenCodeSession] Неизвестный behavior права '{behavior}' — явный отказ (не молчаливое согласие).");
            return;
        }
        if (!_permissionClaims.TryAdd(requestId, 0)) return;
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
                // Сбой доставки (C-H4B-1): claim снимается — иначе повтор с валидным решением
                // отбрасывался бы молча и право теряло возможность ответа.
                _permissionClaims.TryRemove(requestId, out _);
                Console.Error.WriteLine(
                    $"[OpenCodeSession] Ответ на право не доставлен ({requestId}): {ex.Message}");
            }
        });
    }

    // Ответ на вопрос (форму): toolUseId — id формы тега, updatedInputJson — {"answers": {...}}
    // (формат заявки TurnProcessHost.AnswerQuestion) или голая карта fieldKey → значение.
    // Отмена — ОТДЕЛЬНАЯ операция (CancelFormAsync, зовётся из Interrupt): смешения
    // «отменить = ответить пустым» нет. Просроченный ответ — ноль действий, claim — один
    // на форму (вторая заявка отбрасывается). Блокер C-H4B-2 (тот же класс, что
    // RespondPermission): при сбое доставки (5xx/сеть/неразборчивый ответ) claim
    // СНИМАЕТСЯ — повторный ответ на тот же вопрос доходит, вопрос не теряет возможность
    // ответа.
    public void AnswerQuestion(string toolUseId, string updatedInputJson)
    {
        var control = _control;
        var events = _events;
        if (control is null || events is null) return;
        if (!events.IsPendingForm(toolUseId))
        {
            Console.Error.WriteLine(
                $"[OpenCodeSession] Ответ на вопрос просрочен ({toolUseId}): форма не висит — ноль действий.");
            return;
        }
        if (!_formClaims.TryAdd(toolUseId, 0)) return;
        var json = updatedInputJson;
        _ = Task.Run(async () =>
        {
            try
            {
                await control.ReplyFormAsync(toolUseId, json, CancellationToken.None).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                // Сбой доставки (C-H4B-2): claim снимается — повтор с валидным ответом
                // по той же форме принимается, а не отбрасывается молча.
                _formClaims.TryRemove(toolUseId, out _);
                Console.Error.WriteLine($"[OpenCodeSession] Ответ на вопрос не доставлен ({toolUseId}): {ex.Message}");
            }
        });
    }

    // План: режима плана у пилота нет (SupportsPlanMode=false) — no-op по контракту H2C,
    // не молчаливое одобрение.
    public void RespondPlan(string requestId, bool approve, string? feedback) { }

    // Режимы прав на лету: права OpenCode — rulesets конфига сессии, живого канала смены
    // режима нет — честный false (применение только пересозданием scope'а, H5B-проводка).
    public bool TrySetPermissionModeLive(ClaudeMode mode) => false;

    // Смена модели (H4B, switchModel): POST /session/{sid}/model {model: Model.Ref}.
    // true — запрос ОТПРАВЛЕН живому процессу (подтверждение applying — durable-событие
    // session.model.selected, журнал сверки OpenCodeEvents.SelectedModel). Чужой провайдер —
    // отказ ДО отправки (синхронная проверка ParseModelRef), тихой подмены провайдера нет.
    public bool TrySetModelLive(string model)
    {
        var control = _control;
        if (control is null || Volatile.Read(ref _disposed) == 1) return false;
        try { OpenCodeControl.ParseModelRef(model); }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[OpenCodeSession] Смена модели отклонена: {ex.Message}");
            return false;
        }
        _ = Task.Run(async () =>
        {
            try
            {
                await control.SwitchModelAsync(model, CancellationToken.None).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"[OpenCodeSession] Модель не переключена ({model}): {ex.Message}");
            }
        });
        return true;
    }

    // Уточнение ИДУЩЕГО хода (H4B): inbox-постановка POST /prompt {resume:false,
    // delivery:"steer"} — доставка до следующего вызова модели, в т.ч. посреди работы.
    // TurnEnded — живого хода нет (вызывающий идёт очередью следующего хода — контракт DIM);
    // WriteFailed — явный отказ поставки (4xx): действие заведомо не состоялось.
    // Неизвестный исход (блокер C-D-H4B) сверяется по ID (OpenCodeControl.SteerAsync):
    // 200 — Accepted; 404 — НЕ доказательство «не состоялась» (допущение о находимости
    // inbox-постановки через GET /message не сверено с тегом), и недоступная сверка —
    // Unconfirmed: вызывающий (TurnIntake) текст НЕ ставит в очередь (риск двойной
    // доставки) и являет исход отправителю; повтора действия нет (ключ идемпотентности —
    // msg-префикс steerId).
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

    // Эхо inbox-постановки (быстрый сигнал «движок взял строку»): durable session.inbox.
    // enqueued/delivered по inboxID. Доказательство попадания в модель — доставка на границе
    // следующего вызова модели (session.inbox.delivered), не сам факт принятия к постановке.
    public bool HasSteerEcho(string steerId) =>
        _events?.HasSteerEcho(OpenCodeContract.ToTagMessageId(steerId)) == true;

    // ─── Уборка ─────────────────────────────────────────────────────────────────────────────

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) == 1) return;
        // Сначала события (фильтр «закрыто» + отмена ридера + разблокировка ожидающих),
        // потом дерево процесса: токен шлюза отзывается, scope-каталог удаляется.
        if (_events is not null) await _events.DisposeAsync().ConfigureAwait(false);
        if (_process is not null) await _process.DisposeAsync().ConfigureAwait(false);
        GC.SuppressFinalize(this);
    }

    // Фактический маршрут шлюза живого токена (учётка/модель хода в ResultMessage) — источник
    // правды тот же, что у эталона (ClaudeSession.UpstreamOfRun): ServerTurnGateway.CurrentRoute.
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