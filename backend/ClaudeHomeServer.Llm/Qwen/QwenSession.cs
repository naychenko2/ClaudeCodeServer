using System.Collections.Concurrent;
using System.Diagnostics;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using System.Security.Cryptography;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Execution;

namespace ClaudeHomeServer.Services.Llm.Qwen;

// =================================================================================================
// Пилотный харнесс qwen-code (фича «Сменные харнессы CCS», шаг H3A; эпик c4946503).
//
// Адаптер ILlmSessionAdapter для движка Qwen Code v0.29.10: запуск (ProcessSpec →
// --input-format stream-json --output-format stream-json --include-partial-messages) и поток
// событий (кадры wire-протокола тега → QwenFrame → штатные ServerMessage через
// LlmSessionContext.OnMessage). Эталон семантики — Claude/ClaudeSession.cs (запуск :5606,
// разбор кадров :7257–8013, смерть хода :5890–6217); ФОРМАТ не копируется: у qwen-code свой
// wire-протокол (сверен по исходникам тега v0.29.10 — см. QwenStreamReader.cs).
//
// Инварианты H3A:
//  • Маршрут модели — ТОЛЬКО через шлюз хода (/gw/t/{turnId}/llm): прямого адреса к провайдеру
//    нет, облачного резерва нет (нет маршрута — явный отказ ДО запуска, ноль процессов).
//  • Изоляция: изолированный cwd (RootPath сессии) и профиль (пустой QWEN_HOME/HOME/USERPROFILE —
//    движок не видит ~/.qwen хоста: настройки, учётки, сессии, расширения, хуки), чистое
//    окружение (ClearEnv — провайдерский набор эталона + облачные ключи qwen/openai/gemini/
//    google/dashscope). Запуск — только через IProcessLauncher (запасного старта на хосте нет).
//  • Системный промпт — слои в исходном порядке композера (builtin → user → auto), доставка
//    --append-system-prompt (qwen дописывает его после собственного встроенного промпта).
//  • Конкурентность: кадры сериализуются в рамках попытки (одиночный цикл ридера) и по ID блока
//    (индекс→id в ридере); единственное завершение — QwenEndRace (результат против смерти);
//    старый поток после перезапуска отбрасывается фокусом по попытке; обрыв без результата —
//    ошибка хода, не тихий конец.
//  • Управление — H3B (QwenControl.cs/QwenResume.cs): карточки прав через цепочку H2E
//    (HarnessLaunchPolicy.DecideToolPermission), реестр отложенных ответов с фокусом
//    попытки/хода (один ответ на ID; отмена/тайм-аут/рестарт гасят ожидание), interrupt
//    убийством дерева (кадрового канала у тега нет), resume --resume <nativeId> с явной
//    ошибкой провала (новая сессия на место проваленной не создаётся), /compact ходом
//    сессии, эхо-корреляция result с ходом (--replay-user-messages). Пути, которых у тега
//    в этой конфигурации нет (канал can_use_tool, mid-turn steer, вопросы, режимы прав),
//    зафиксированы в QwenControlMatrix с трассой — отложенная схема не запрещена и не
//    выдана за работающую (контракт H2C: явный отказ вместо маскировки).
//  • Фабрика к пилоту НЕ подключена (H5B): QwenSession создаётся только явно (тесты/реестр
//    харнессов), в прод-пути SessionManager его нет.
//
// Честные границы H3A (что НЕ реализовано и не заявлено):
//  • реальный CLI не запускался: на этапе H3A артефакта на стенде не было; с H6A (14.12.2026)
//    артефакт @qwen-code/qwen-code@0.29.10 установлен (паспорт §2.1), но живой прогон не
//    выполнялся, внешняя сеть запрещена — живая трасса и замер холодного старта/простоя
//    остаются за живыми замерами H6P (критерий c5);
//  • MCP-конфиг, права, AskUserQuestion/ExitPlanMode, resume, watchdog простоя, вложения
//    файлов — H3B/H5B;
//  • рабочий каталог .qwen внутри проекта (workspace-scope настройки) движком всё ещё читается:
//    это конфигурация самого проекта (как CLAUDE.md у эталона), но вектор подмены маршрута
//    проектным settings.json вынесен в/security-проверку живых замеров H6P.
// =================================================================================================

// ─── Швы запуска (тестируемость без реального CLI) ────────────────────────────────────────────

// Жетон маршрута хода от шлюза: TurnId+Token, либо текст отказа (null-жетоны).
internal sealed record QwenGatewayGrant(string? TurnId, string? Token, string? FailureText);

// Шов шлюза хода: ServerTurnGateway sealed (Moq его не перехватит), а адаптеру нужны Start/End/
// IsAlive/CurrentRoute — та же четвёрка, что у эталона (ClaudeSession.BindGatewayTurn :1370).
// Прод-реализация — ServerTurnGatewayRoute; в тестах — двойник. H5B проведёт её через фабрику.
internal interface IQwenTurnGateway
{
    QwenGatewayGrant Start(string ownerId, string sessionId, string? model);
    void End(string turnId);
    bool IsAlive(string turnId, string token);
    (string? Provider, string? Model)? CurrentRoute(string turnId);
}

internal sealed class ServerTurnGatewayRoute(Gateway.ServerTurnGateway inner) : IQwenTurnGateway
{
    public QwenGatewayGrant Start(string ownerId, string sessionId, string? model)
    {
        var start = inner.Start(ownerId, sessionId, model);
        return start.Token is { } issued
            ? new QwenGatewayGrant(issued.Grant.TurnId, issued.Token, null)
            : new QwenGatewayGrant(null, null, start.FailureText);
    }

    public void End(string turnId) => inner.End(turnId);

    public bool IsAlive(string turnId, string token) => inner.IsAlive(turnId, token);

    // Фактический апстрим хода («учётка хода», SP1): та же формула, что у UpstreamOfRun эталона.
    public (string? Provider, string? Model)? CurrentRoute(string turnId) =>
        inner.CurrentRoute(turnId) is { } route
            ? (route.ProviderKey ?? route.SubscriptionKey,
               route.Kind == Gateway.GatewayUpstreamKind.Provider ? route.Model : null)
            : null;
}

// Хендл запущенного процесса qwen CLI:stdout/stdin/смерть/убийство дерева. Прод-реализация
// оборачивает System.Diagnostics.Process + IProcessLauncher.Kill (убийство ДЕРЕВА — в песочнице
// docker-клиент лишь пайп, настоящий процесс добивается по TurnId); в тестах — двойник.
internal interface IQwenProcessHandle
{
    TextReader Stdout { get; }
    TextWriter Stdin { get; }
    bool HasExited { get; }
    int? ExitCode { get; }
    // Хвост stderr (последние строки): диагностика смерти прогона — маркер провала resume
    // («Error resuming session», sessionResume.ts:104) читается отсюда. Раннеры песочниц
    // редиректят stderr (DockerProcessRunner :98/:208); без редиректа хвост пуст —
    // классификация держится на структурном признаке (resume-попытка + смерть до init).
    string? StderrTail { get; }
    event Action<int?>? Exited;
    void KillTree();
    void DisposeHandle();
}

internal sealed class ProcessQwenHandle : IQwenProcessHandle
{
    // Граница хвоста stderr: классификация смерти нужен хвост (маркер resume), а не весь
    // поток — 40 строк хватает на причину падения, лог не раздувается.
    private const int StderrTailLines = 40;

    private readonly Process _process;
    private readonly IProcessLauncher _launcher;
    private readonly string? _turnId;
    private readonly object _stderrLock = new();
    private readonly Queue<string> _stderrLines = new();
    private event Action<int?>? ExitedInternal;

    // Исключения гасящегося убийства/освобождения — те же четыре типа, что в FinalizeRunAsync
    // эталона (:5906): процесс уже мёртв — штатная ситуация, логические баги не глотаем.
    private static bool IsRaceException(Exception ex) =>
        ex is InvalidOperationException or System.ComponentModel.Win32Exception
            or System.Runtime.InteropServices.COMException or ObjectDisposedException;

    public ProcessQwenHandle(Process process, IProcessLauncher launcher, string? turnId)
    {
        _process = process;
        _launcher = launcher;
        _turnId = turnId;
        // Событие ОС — единственный надёжный сигнал смерти (закрытие stdout может не наступить:
        // дочерние процессы держат pipe — P27 эталона). Код выхода читаем на момент события.
        _process.Exited += (_, _) => ExitedInternal?.Invoke(SafeExitCode());
        // Хвост stderr: подписка только заводит приём — асинхронное чтение включает
        // BeginErrorReadLine (без него ErrorDataReceived не стреляет). Без редиректа stderr
        // у раннера вызов бросает InvalidOperationException — гасим (хвост останется пустым,
        // классификация resume держится на структурном признаке).
        try
        {
            _process.ErrorDataReceived += (_, e) => { if (e.Data is { } line) PushStderrLine(line); };
            _process.BeginErrorReadLine();
        }
        catch (Exception ex) when (ex is InvalidOperationException or ObjectDisposedException)
        {
            // stderr не перенаправлен/процесс мёртв — хвост не нужен любой ценой.
        }
    }

    public TextReader Stdout => _process.StandardOutput;
    public TextWriter Stdin => _process.StandardInput;
    public bool HasExited { get { try { return _process.HasExited; } catch (Exception ex) when (IsRaceException(ex)) { return true; } } }
    public int? ExitCode => SafeExitCode();

    public string? StderrTail
    {
        get
        {
            lock (_stderrLock)
                return _stderrLines.Count == 0 ? null : string.Join("\n", _stderrLines);
        }
    }

    private void PushStderrLine(string line)
    {
        lock (_stderrLock)
        {
            _stderrLines.Enqueue(line);
            while (_stderrLines.Count > StderrTailLines) _stderrLines.Dequeue();
        }
    }
    public event Action<int?>? Exited
    {
        add => ExitedInternal += value;
        remove => ExitedInternal -= value;
    }

    private int? SafeExitCode()
    {
        try { return _process.HasExited ? _process.ExitCode : null; }
        catch (Exception ex) when (IsRaceException(ex)) { return null; }
    }

    public void KillTree()
    {
        try { _launcher.Kill(_process, _turnId); }
        catch (Exception ex) when (IsRaceException(ex))
        {
            Console.Error.WriteLine($"[QwenSession] KillTree процесса упал на гонке состояния: {ex.Message}");
        }
    }

    public void DisposeHandle()
    {
        try { _process.Dispose(); }
        catch (Exception ex) when (IsRaceException(ex))
        {
            Console.Error.WriteLine($"[QwenSession] Dispose процесса упал на гонке состояния: {ex.Message}");
        }
    }
}

// Шов запуска процесса: прод — IProcessLauncher (среда исполнения владельца: local/docker);
// в тестах — двойник, возвращающий заготовленные хендлы и пишущий спецификации запусков.
internal interface IQwenProcessSpawner
{
    IQwenProcessHandle Start(ProcessSpec spec);
}

internal sealed class LauncherProcessSpawner(IProcessLauncher launcher) : IQwenProcessSpawner
{
    public IQwenProcessHandle Start(ProcessSpec spec) =>
        new ProcessQwenHandle(launcher.Start(spec), launcher, spec.TurnId);
}

// ─── Единственное завершение ──────────────────────────────────────────────────────────────────

// Гонка «результат против смерти» хода/попытки: первый заявивший побеждает (Interlocked),
// второй — no-op. Поздний кадр не оживляет завершённый ход (контракт H2C), смерть после
// результата — только уборка. Состояние — на попытку; НОВЫЙ ход той же попытки перезаводит
// гонку (ArmNewTurn): терминал один на ход, а не на жизнь процесса.
internal sealed class QwenEndRace
{
    private const int Open = 0;
    private const int ResultWon = 1;
    private const int DeathWon = 2;

    private int _state = Open;

    public bool TryClaimResult() => Interlocked.CompareExchange(ref _state, ResultWon, Open) == Open;
    public bool TryClaimDeath() => Interlocked.CompareExchange(ref _state, DeathWon, Open) == Open;
    public bool IsClosed => Volatile.Read(ref _state) != Open;
    public int State => Volatile.Read(ref _state);
}

// ─── Попытка (прогон) ─────────────────────────────────────────────────────────────────────────

// Одна попытка запуска: хендл процесса, ридер (своё состояние индекс→id), жетон шлюза и
// гонка завершения. Попыточность — фокус отбрасывания старого потока: диспетчер сверяет
// ссылку на ТЕКУЩУЮ попытку, кадры умершей/замещённой попытки в ленту не идут.
internal sealed class QwenAttempt
{
    public required int Id { get; init; }
    public required IQwenProcessHandle Handle { get; init; }
    public required QwenStreamReader Reader { get; init; }

    public volatile QwenEndRace EndRace = new();
    public string? GatewayTurnId;
    public string? GatewayToken;
    public TaskCompletionSource TurnTcs { get; private set; } =
        new(TaskCreationOptions.RunContinuationsAsynchronously);
    public Task? ReaderTask;
    public long TurnSeq;
    public volatile bool TurnDone;
    public volatile bool TurnGotEvent;

    // ─── H3B: resume и эхо-корреляция (состояние попытки) ─────────────────────────────────────
    // Resume-ID попытки (--resume <id>): смерть ДО init на такой попытке — провал
    // восстановления, а не обычный обрыв (QwenResume.cs). InitSeen — init-кадр попытка видела.
    public string? ResumeId;
    public volatile bool InitSeen;
    // Эхо-корреляция result с ходом (семантика эталона PendingEchoUuid/SkipResults,
    // llm-providers.md :632-666): ход записан в stdin, эхо (--replay-user-messages) ещё не
    // пришло — result без событий хода ЧУЖОЙ (сирота resume/уведомления задачи) и
    // пропускается; дедлайн — отсечка «эхо не поддерживается» (EchoCutoff эталона, 20 с):
    // после неё result считается своим, ход не голодает.
    public volatile bool EchoPending;
    public long EchoDeadlineTicks;
    public int SkipResults;
    public volatile bool EchoUnsupportedLogged;
    // Result, отброшенный как preEcho (D-H3B BLOCKER 2; эталон PreEchoResultLine,
    // ClaudeSession.cs:521): отбрасывание не теряет данные — эхо, пришедшее позже,
    // сбрасывает stash («всё, что до эха, — чужой ход», ClaudeSession.cs:7775), а
    // watchdog отсечки EchoCutoff доыгрывает stash как result своего хода. Забирают
    // через Interlocked.Exchange: эхо-сброс и watchdog-реплей не дублируются.
    public QwenFrame.Result? StashedPreEchoResult;
    // Смерть от планового перезапуска (несовместимый ход): тихая — статус и ошибки принадлежат
    // новому ходу (семантика SuppressExited эталона, ClaudeSession :5570).
    public volatile bool SuppressExited;
    // Единственная финализация смерти (Exited-событие и EOF-проверка питмера могут прийти оба):
    // Interlocked.Exchange-гейт, тот же приём, что FinalizeGate эталона (:5894).
    public int DeathGate;
    // Замок атомарности «заявка хода / финализация смерти» (D-H3A BLOCKER 1): заявка (ArmNewTurn)
    // и гейт смерти (FinalizeDeathAsync) выполняются под ним — смерть, уже финализированная,
    // не может оставить НОВЫЙ TurnTcs безразрешённым (вечное ожидание, замёрзший _turnLock).
    public readonly object DeathLock = new();
    // Финализация смерти ЗАВЕРШЕНА (D3-H3A BLOCKER 2): гейт-победитель разрешает её в finally
    // FinalizeDeathAsync — после CleanupAsync. Запоздалый заявитель (откат тихой отмены, путь
    // перезапуска следующего хода) при потреблённом ЧУЖОМ гейте ждёт этого разрешения и только
    // затем продолжает: путь settings фиксирован на профиль (WriteRunSettings), и запоздалый
    // DeleteRunSettings чужой уборки удалил бы файл, записанный новым прогоном.
    public readonly TaskCompletionSource FinalizedTcs =
        new(TaskCreationOptions.RunContinuationsAsynchronously);
    public string? SettingsPath;

    // Новый ход живой попытки: новая гонка и новое ожидание завершения (прошлая TCS разрешена
    // результатом прошлого хода). Вызывается ДО записи в stdin и ДО чтения TurnTcs вызывающим.
    // Заявка АТОМАРНА (D-H3A BLOCKER 1): под DeathLock вместе с проверкой DeathGate — если
    // смерть уже финализирована (гейт потреблён, старый TCS разрешён), заявка ОТКАЗЫВАЕТСЯ
    // (false): новый TCS осиротел бы (разрешить его некому), ход висел бы вечность с
    // замёрзшим _turnLock. Вызывающий при отказе переводит ход на плановый перезапуск.
    // Состояние эхо-корреляции сбрасывается здесь же (взводит его Submit до записи): ход
    // не наследует ожидание эха прошлого.
    public bool ArmNewTurn()
    {
        lock (DeathLock)
        {
            if (Volatile.Read(ref DeathGate) == 1) return false;
            EndRace = new QwenEndRace();
            TurnTcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            TurnDone = false;
            TurnGotEvent = false;
            EchoPending = false;
            SkipResults = 0;
            // Stash прежнего хода не наследуется (D-H3B BLOCKER 2): новый ход копит свой.
            StashedPreEchoResult = null;
            return true;
        }
    }
}

// Спецификация запуска, собранная один раз на ход: ProcessSpec (с заглушками маршрута),
// содержимое per-run settings.json и подпись запуска (для решения о повторном использовании
// живого прогона — та же роль, что Signature у CliRun эталона).
internal sealed record QwenLaunchSpec(ProcessSpec Spec, string SettingsJson, string Signature);

// ─── Адаптер ──────────────────────────────────────────────────────────────────────────────────

public sealed class QwenSession : ILlmSessionAdapter
{
    // Бинарь qwen CLI: bin пакета @qwen-code/qwen-code (паспорт стенда §2.1). Артефакт
    // установлен на стенде с H6A (живой прогон не выполнялся — H6P), имя зафиксировано
    // манифестом пакета; разбор пути/PATH — за средой запуска (H5B).
    public const string CliCommand = "qwen";

    // Заглушки сигнатуры запуска (те же, что у эталона ClaudeSession :1287-1290): подмена
    // реальными turnId/token происходит ПОСЛЕ расчёта подписи и ДО старта процесса — подпись
    // стабильна между ходами одного прогона, живой процесс не перезапускается из-за токена.
    private static readonly string GatewayTurnPlaceholder = new('0', 32);
    private static readonly string GatewayTokenPlaceholder = new('0', 43);
    private const string GatewayAuthPlaceholder = "ccs-gateway";

    private readonly Session _info;
    private readonly LlmSessionContext _context;
    private readonly Func<ServerMessage, Task> _onMessage;
    private readonly IQwenTurnGateway? _gateway;
    private readonly IQwenProcessSpawner? _spawner;
    private readonly SemaphoreSlim _stdinLock = new(1, 1);
    private readonly SemaphoreSlim _turnLock = new(1, 1);
    private readonly CancellationTokenSource _cts = new();

    private QwenAttempt? _attempt;
    private int _attemptSeq;
    private long _turnSeq;
    private string? _lastSignature;
    private string? _nativeSessionId;
    // Эффективная модель маршрута из HarnessRouteFacts (D-H5B-2, ремонт блокера C-H5B-1):
    // резолв назначения владельца хода, поданный прод-фабрикой при создании адаптера.
    // СНИМОК на момент создания: живая Session.Model чата приоритетнее (блокер
    // C-D-H5B-4) — фолбэк хода только при пустой модели чата.
    // Null — фактов маршрута не подали (тесты/internal-конструктор без модели).
    private readonly string? _resolvedModel;
    // H6W: режим инструментов серии (tools.toolSearch | tools.eager; null — умолчание
    // адаптера, конфиг хода прежний). Часть снимка запуска: валидируется в конструкторе
    // (HarnessToolModes.Validate, чужой движок/неизвестный режим — отказ ДО запуска),
    // читается BuildSettingsJson/BuildLaunchSpec на каждом старте — живой ход серию
    // чужого контекста не принимает (HarnessSeriesRace в HarnessSeriesTests).
    private readonly string? _harnessToolMode;
    private string? _lastCliModel;
    private int _lastContextTokens;
    private readonly string _profileRoot;
    private readonly string _composedPrompt;

    private volatile bool _interruptedByUser;
    private volatile bool _disposing;
    private volatile bool _turnQueued;
    private int _currentAgentDepth;
    private int _currentSuppressTasksExecute;

    // ─── H3B: плоскость управления (QwenControl.cs) ───────────────────────────────────────────
    // Реестр отложенных карточек прав: один ответ на ID в рамках попытки/хода; повторный ID,
    // запоздалый ответ после отмены и ответ чужой попытки отклоняются (QwenReplyRace).
    private readonly QwenPendingControls _pendingControls = new();
    // Карточки вопроса (ключ — tool_use_id) и плана (ключ — request_id): зеркала эталона
    // _pendingQuestions/_pendingPlans (ClaudeSession.cs:3261, 3271). Ответ пишется в stdin
    // самим обработчиком (эталон AnswerQuestion :3184-3195 — без ожидающего хода).
    private readonly ConcurrentDictionary<string, PendingCard> _pendingQuestions = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, PendingCard> _pendingPlans = new(StringComparer.Ordinal);
    // Швы для тестов (конструктор internal — тесты вертикали видят его через InternalsVisibleTo):
    // ожидание решения по правам (эталон 60 мин, ClaudeSession.cs:3549; тайм-аут гасит
    // ожидание и отвечает отказом — эталон :3557-3562) и отсечка ожидания эха
    // «эхо не поддерживается» (EchoCutoff эталона 20 с, llm-providers.md :652-658:
    // после неё result считается своим, ход не голодает).
    private readonly TimeSpan _permissionWaitTimeout;
    private readonly long _echoCutoffMs;

    // Карточка, ждущая ответа: попытка-источник (хендл для control_response) и сам запрос.
    private sealed record PendingCard(QwenAttempt Attempt, QwenFrame.ControlRequest Request);

    // Публичная базовая форма — сигнатура делегата реестра (HarnessAdapterFactory): без
    // шлюза каждый ход получает явный отказ «нет маршрута через /gw» (fail-closed: прямого
    // адреса и облачного резерва у адаптера нет по построению). Продуктивная проводка маршрута
    // — WithGateway (её выполнит H5B при подключении фабрики; до H5B в прод-пути сессии нет).
    public QwenSession(Session info, LlmSessionContext context)
        : this(info, context, gateway: null, spawner: null, profileBaseDir: null)
    {
    }

    // Публичная продуктовая форма: маршрут хода через ServerTurnGateway (та же четвёрка
    // Start/End/IsAlive/CurrentRoute, что у эталона), спан запуска — из среды чата.
    // resolvedModel (D-H5B-2, ремонт блокера C-H5B-1): ЭФФЕКТИВНАЯ модель маршрута из
    // HarnessRouteFacts (резолв назначения владельца хода — LlmSessionAdapterFactory
    // FactoryRoute) — контракт H2C: адаптеру подаётся эффективная модель, а не «модель
    // сервера по умолчанию». Пустая session.Model (модель из назначения) больше не роняет
    // ход в «Модель не задана»: ход берёт модель маршрута (см. RunTurnAsync).
    public static QwenSession WithGateway(Session info, LlmSessionContext context,
        Gateway.ServerTurnGateway gateway, string? profileBaseDir = null, string? resolvedModel = null) =>
        new(info, context, new ServerTurnGatewayRoute(gateway),
            context.Launcher is null ? null : new LauncherProcessSpawner(context.Launcher),
            profileBaseDir, resolvedModel: resolvedModel);

    // Полный конструктор — internal: швы (IQwenTurnGateway/IQwenProcessSpawner) и grant —
    // внутренности реализации (контракт H2C: сырые швы наружу не выходят); тесты вертикали
    // видят его через InternalsVisibleTo, H5B — из той же сборки.
    // resolvedModel — эффективная модель маршрута (D-H5B-2): подаётся прод-фабрикой из
    // HarnessRouteFacts.Model; null — адаптер не получил фактов маршрута (прежнее поведение).
    internal QwenSession(Session info, LlmSessionContext context,
        IQwenTurnGateway? gateway,
        IQwenProcessSpawner? spawner,
        string? profileBaseDir,
        TimeSpan? permissionWaitTimeout = null,
        long? echoCutoffMs = null,
        string? resolvedModel = null)
    {
        _info = info;
        _context = context;
        _onMessage = context.OnMessage;
        _gateway = gateway;
        _resolvedModel = resolvedModel;
        // H6W: допуск режима qwen-серий — второй линии после фабрики (HarnessToolModes.
        // Validate): адаптер, собранный в обход FactoryRoute (internal-конструктор
        // тестов), чужой режим не примет — отказ ДО любого запуска.
        _harnessToolMode = HarnessToolModes.Normalize(context.HarnessToolMode);
        HarnessToolModes.Validate(HarnessContract.QwenCode, _harnessToolMode);
        _permissionWaitTimeout = permissionWaitTimeout ?? TimeSpan.FromMinutes(60);
        _echoCutoffMs = echoCutoffMs ?? 20_000;
        // Шов запуска: явный (тесты) либо из среды исполнения чата. Нет Launcher — запуск
        // запрещён (RefuseLaunch-пункт 5 H2E: пилот только через ILauncherFactory, запасного
        // старта на хосте нет): адаптер создаётся, но ход получит явный отказ.
        _spawner = spawner ?? (context.Launcher is null ? null : new LauncherProcessSpawner(context.Launcher));

        // Изолированный профиль: пустой каталог QWEN_HOME/HOME/USERPROFILE. Движок не видит
        // ~/.qwen хоста (настройки, учётки, сессии, расширения, хуки) и хостовый .env —
        // «автозагрузка чужой конфигурации» отрезана профилем, а не safe-mode (safe-mode
        // снёс бы и MCP, нужные последующим шагам ходу).
        var baseDir = profileBaseDir ?? context.Launcher?.HostTempDir ?? Path.GetTempPath();
        _profileRoot = Path.Combine(baseDir, "ccs-qwen", info.Id);

        // Системный промпт: слои в исходном порядке композера (builtin → user → auto) —
        // инвариант разреза ХАРН-1 §2 («сохранять порядок слоя персоны, стабильного промпта
        // и нестабильного хвоста; менять только доставку»). Доставка — --append-system-prompt:
        // qwen дописывает его после собственного встроенного промпта и загруженной памяти тега.
        _composedPrompt = SystemPromptComposer.BuildSystemPrompt(
            context.BuiltInSystemPrompt, context.RawSystemPrompt,
            hasDify: context.DifyMcp is not null, documentTags: null);

        // Возможности (см. комментарий у свойства): MCP-возможность объявляется только
        // с режимом серии — вне серии прежний fail-closed состав H3A.
        Capabilities = new LlmCapabilities(
            Provider: "qwen-code",
            DisplayName: "Qwen Code",
            SupportsPlanMode: false,
            SupportsCompact: true,
            SupportsMcp: _harnessToolMode is not null,
            SupportsEffort: false,
            SupportsPermissionModes: false,
            SupportsImages: false,
            SupportsAgents: false,
            SupportsMidTurnInput: false,
            HarnessKey: HarnessContract.QwenCode);
    }

    // ─── Контракт адаптера ────────────────────────────────────────────────────────────────────

    public Session Info => _info;

    public string HarnessKey => HarnessContract.QwenCode;

    // Возможности — fail-closed (принцип H2C: неподтверждённое не объявляется доступным).
    // H3A заявлял запуск+поток+единственное завершение; H3B добавляет ТОЛЬКО подтверждённое
    // исходниками тега v0.29.10 (полная сверка путей — QwenControlMatrix, QwenControl.cs):
    //  • SupportsCompact — true: /compact — команда сессии (sessionSlashCommands.ts:76-84:
    //    /compact|/compress|/summarize; перехват в ThreadSession.runTurn; фреймы
    //    status→compact_boundary→синтетический result — sessionCompactCommand.ts). Инициация
    //    — ход «/compact» в stdin живого прогона (зеркало эталона ClaudeSession.cs:2988).
    //    Живой прогон сжатия — H6P (артефакт CLI на стенде с H6A, прогон не выполнялся);
    //  • SupportsMidTurnInput — false: stdin-строки обрабатываются строго последовательно
    //    (headlessSession.ts:746-771), вторая user-строка mid-turn — ход СЛЕДУЮЩИЙ, а не
    //    уточнение: маскировать под Accepted запрещено контрактом H2C;
    //  • SupportsAgents/SupportsEffort/SupportsPermissionModes/SupportsImages/
    //    SupportsPlanMode — false: режимы — H5B/согласование (маппинг режимов
    //    CCS на --approval-mode обходит жёсткие отказы H2E — QwenControlMatrix.SetPermissionMode);
    //    план headless отклоняет (headlessSession.ts:718-736); вложения не реализованы;
    //  • SupportsMcp — true ТОЛЬКО в серии H6W (HarnessToolMode: конфиг MCP серий
    //    собирает HarnessSeriesMcp в settings.json хода — QwenSession.BuildSettingsJson):
    //    вне серии SupportMcp остаётся false (умолчание H3A, ноль отличий от прежнего
    //    адаптера); состав MCP-серверов от хода не зависит — явный список серий
    //    неизменяемая часть снимка запуска (инвариант стабильности McpToolsetStability
    //    не нарушается: BuildTurnMcpConfig эталона H6W не трогает — Guards зелёные).
    public LlmCapabilities Capabilities { get; }

    // Родной ID сессии внутри движка (session_id кадра init) — непрозрачный ключ, формат свой
    // у qwen; в стор его закрепит H2D (SessionHarnessBinding.NativeSessionId), adaptation
    // только дописывает in-memory. НЕ id чата CCS и не средство аутентификации.
    public string? NativeSessionId => _nativeSessionId ?? _info.HarnessBinding?.NativeSessionId;

    // Тестовый шов (D-H5B-2): эффективная модель маршрута, поданная фабрикой адаптеру
    // (HarnessRouteFacts.Model) — видима тестам вертикали через InternalsVisibleTo, чтобы
    // проверялась проводка «фабрика → адаптер», а не только поведение хода.
    internal string? EffectiveRouteModel => _resolvedModel;

    public int CurrentTurnAgentDepth => Volatile.Read(ref _currentAgentDepth);
    public bool CurrentTurnSuppressTasksExecute => Volatile.Read(ref _currentSuppressTasksExecute) != 0;

    // Живой прогон: попытка существует и не финализирована смертью (CleanupAsync снимает её).
    // Межходовая живость (процесс стоит с открытым stdin, ход завершён) — попытка ещё текущая,
    // но TurnDone: прогон ЖИВОЙ для переиспользования, ход — нет. HasLiveTurn отражает именно
    // прогон (семантика эталона: _run is not null, ClaudeSession :675).
    public bool HasLiveTurn => _attempt is not null;

    public bool HasQueuedTurn => Volatile.Read(ref _turnQueued);
    public bool OrchestrationActive => false;
    // Фоновые задачи/сабагенты в H3A не учитываются (task_*-кадры логируются): консервативное
    // false — до H3B адаптер не объявляет «здесь работают агенты».
    public bool HasPendingBg => false;
    public bool HasTrackedBg => false;
    public bool HasTrackedCommandBg => false;
    public bool IsContinuationInFlight => false;
    public long SubmittedTurnSeq => Volatile.Read(ref _turnSeq);

    public Task StartAsync() => Task.CompletedTask; // прогон поднимается лениво, на первом ходе

    public async Task SendMessageAsync(string text, IReadOnlyList<string>? attachedPaths = null,
        int agentDepth = 0, bool suppressTasksExecute = false, string? turnModelOverride = null)
    {
        if (attachedPaths is { Count: > 0 })
            Console.Error.WriteLine(
                $"[QwenSession] Вложения файлов не поддерживаются в H3A — путь отправки уточнён в H3B "
                + $"(сессия {_info.Id}, пропущено путей: {attachedPaths.Count})");

        // Точка сброса маркера — ровно одна: начало следующего хода (семантика эталона
        // _interruptedByUser :260-269 — ранний сброс вернул бы гонку с ложной ошибкой).
        _interruptedByUser = false;
        Volatile.Write(ref _currentAgentDepth, agentDepth);
        Volatile.Write(ref _currentSuppressTasksExecute, suppressTasksExecute ? 1 : 0);
        Volatile.Write(ref _turnQueued, true); // ход принят: прогон ещё поднимается
        try
        {
            await _turnLock.WaitAsync(_cts.Token);
            try { await RunTurnAsync(text, turnModelOverride); }
            finally { _turnLock.Release(); }
        }
        finally
        {
            Volatile.Write(ref _turnQueued, false);
            Volatile.Write(ref _currentAgentDepth, 0);
            Volatile.Write(ref _currentSuppressTasksExecute, 0);
        }
    }

    // ─── Управление (H3B) ─────────────────────────────────────────────────────────────────────
    // Сверка каждого пути с тегом — QwenControlMatrix (QwenControl.cs): что доступно, что
    // только перезапуском, что внутреннее дело движка, что требует моста (согласование).

    // Сжатие: ход «/compact» через тот же очередь ходов (зеркало эталона ClaudeSession.cs:2988
    // QueueTurnAsync("/compact")). Фоновая постановка — не блокировать вызывающего.
    public Task CompactAsync()
    {
        _ = Task.Run(async () =>
        {
            try { await SendMessageAsync("/compact"); }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"[QwenSession] Ход «/compact» не поставился: {ex.Message}");
            }
        });
        return Task.CompletedTask;
    }

    // Ответ пользователя на карточку прав: реестр заявляет ответ ровно один раз на ID
    // (TryRespond: повторный ID, ответ после отмены и чужая попытка отклоняются —
    // QwenReplyRace). Control_response пишет ожидающий ход (DecideQwenToolPermissionAsync).
    public void RespondPermission(string requestId, string behavior)
    {
        var outcome = _pendingControls.TryRespond(requestId, behavior, _attempt);
        if (outcome != QwenRespondOutcome.Responded)
            Console.WriteLine($"[QwenSession] Ответ на запрос прав {requestId} отклонён: {outcome}");
    }

    // Ответ на вопрос с вариантами (AskUserQuestion): control_response allow с обновлённым
    // вводом — зеркало эталона ClaudeSession.cs:3184-3195 (битый JSON → пустой input, не отказ).
    public void AnswerQuestion(string toolUseId, string updatedInputJson)
    {
        if (!_pendingQuestions.TryRemove(toolUseId, out var card)) return;
        object updatedInput;
        try { updatedInput = JsonSerializer.Deserialize<object>(updatedInputJson)!; }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[QwenSession] Ответ на вопрос не распарсился, отправляем пустой input: {ex.Message}");
            updatedInput = new { };
        }
        _ = SendControlResponseAsync(card.Attempt, card.Request.RequestId,
            new { behavior = "allow", updatedInput });
    }

    // Решение по плану (ExitPlanMode): approve → allow (движок продолжит с планом),
    // reject → deny с комментарием — зеркало эталона ClaudeSession.cs:3199-3217. В текущей
    // конфигурации кадр не ожидается (движок отклоняет /plan — матрица PlanApproval).
    public void RespondPlan(string requestId, bool approve, string? feedback)
    {
        if (!_pendingPlans.TryRemove(requestId, out var card)) return;
        if (approve)
        {
            _ = SendControlResponseAsync(card.Attempt, requestId, new { behavior = "allow" });
        }
        else
        {
            var message = string.IsNullOrWhiteSpace(feedback)
                ? "Пользователь отклонил план. Уточни план с учётом контекста и предложи заново."
                : $"Пользователь отклонил план с комментарием: {feedback}";
            _ = SendControlResponseAsync(card.Attempt, requestId,
                (object)new { behavior = "deny", message, interrupt = false });
        }
    }

    // Живого control-канала у headless нет (stdin читает только user-кадры —
    // headlessSession.ts:757): false честно, режим применится пересозданием. Маппинг
    // режимов CCS на --approval-mode не вводится молча: авто-режимы движка обходят
    // жёсткие отказы H2E без запроса к CCS — решение за согласованием (QwenControlMatrix).
    public bool TrySetPermissionModeLive(ClaudeMode mode) => false;

    // Смена модели — только перезапуском: --model в подписи запуска, подтверждение — кадр
    // init нового процесса (SessionStarted с фактической моделью). Живого канала нет
    // (headlessSession.ts:757) — false, ход уйдёт новым процессом штатно.
    public bool TrySetModelLive(string model) => false;

    public void Interrupt()
    {
        // Остановка пользователя: маркер «Ход остановлен» уже в ленте (SessionManager) — смерть
        // прогона в этом случае ОЖИДАЕМАЯ, отдельная ошибка не шлётся (семантика эталона).
        _interruptedByUser = true;
        // Карточки и их ожидания гасятся ЗДЕСЬ, до убийства: процесс умирает — отвечать
        // control_response некому, а ожидание держало бы ридер хода (P30 эталона: зависшая
        // карточка «Claude ждёт ответа» навсегда). Отмена гасит ожидание без записи в stdin.
        CancelPendingControls();
        var attempt = _attempt;
        if (attempt is { } a && !a.Handle.HasExited) a.Handle.KillTree();
        // Процесс уже мёртв — путь смерти отработал или отработает EOF-проверкой питмера.
    }

    // Гашение всех отложенных control-ожиданий (Interrupt/смерть/Dispose): реестр прав и
    // карточки вопроса/плана. Ожидающий DecideQwenToolPermissionAsync получает "cancelled"
    // и control_response НЕ пишет (процесс убит); карточки снимаются, чтобы поздний ответ
    // пользователя отклонялся (TryRemove → Unknown), а не писал в мёртвый stdin.
    private void CancelPendingControls()
    {
        _pendingControls.CancelAll();
        _pendingQuestions.Clear();
        _pendingPlans.Clear();
    }

    // Снять карточки вопроса/плана по request_id: смерть попытки и отзыв запроса клипом
    // control_cancel_request. Карточка прав снимается реестром (CancelForAttempt/CancelRequest).
    private void CancelPendingCards(string requestId)
    {
        foreach (var (id, card) in _pendingQuestions.ToArray())
            if (card.Request.RequestId == requestId) _pendingQuestions.TryRemove(id, out _);
        _pendingPlans.TryRemove(requestId, out _);
    }

    public async ValueTask DisposeAsync()
    {
        // Своё убийство неотличимо от oom-kill — отдельный флаг (семантика эталона _disposing):
        // текст ProcessStoppedByServer, а не «не хватило памяти».
        _disposing = true;
        _cts.Cancel();
        CancelPendingControls();
        var attempt = _attempt;
        if (attempt is { } a && !a.Handle.HasExited) a.Handle.KillTree();
        if (attempt is { } a2)
        {
            // Потолок ожидания финализации: смерть разрешает TurnTcs; виснуть в Shutdown нельзя.
            try { await Task.WhenAny(a2.TurnTcs.Task, Task.Delay(TimeSpan.FromSeconds(5))).ConfigureAwait(false); }
            catch (Exception ex) when (ex is OperationCanceledException or TaskCanceledException) { }
            a2.Handle.DisposeHandle();
        }
        GC.SuppressFinalize(this);
    }

    // ─── Ход ──────────────────────────────────────────────────────────────────────────────────

    private async Task RunTurnAsync(string text, string? turnModelOverride)
    {
        // Модель хода (D-H5B-2 ремонт блокера C-H5B-1 → порядок починен блокером
        // C-D-H5B-4): явный override хода → ЖИВАЯ модель чата (Session.Model — тот же
        // объект Session, который держит адаптер; ChatSettings пишет смену именно в него)
        // → снимок эффективной модели маршрута (HarnessRouteFacts — резолв назначения
        // владельца, фабрика H5B подаёт его в адаптер). Снимок между override и
        // Session.Model затенял ЖИВУЮ смену модели: контракт SetModel «смена модели =
        // новая подпись запуска (--model в аргументах и settings) → перезапуск процессом
        // следующего хода» (QwenControl.cs) был сломан — до коммита смена применялась.
        // Снимок — ТОЛЬКО фолбэк при пустой модели чата (модель из назначения,
        // Session.Model=null: чат следует настройке места).
        var model = !string.IsNullOrWhiteSpace(turnModelOverride) ? turnModelOverride
            : !string.IsNullOrWhiteSpace(_info.Model) ? _info.Model
            : _resolvedModel;
        if (string.IsNullOrWhiteSpace(model))
        {
            await SafeEmit(new ErrorMessage(
                "Модель не задана: пилот qwen-code запускается только с явно назначенной моделью "
                + "(молчаливого умолчания нет)"));
            return;
        }

        // Маршрут модели — ТОЛЬКО через шлюз хода: прямого адреса к провайдеру нет, облачного
        // резерва нет. Нет маршрута — явный отказ ДО запуска (ноль процессов, ноль токенов).
        if (_gateway is null || string.IsNullOrWhiteSpace(_context.LlmGatewayApiUrl)
            || string.IsNullOrWhiteSpace(_context.OwnerId))
        {
            await SafeEmit(new ErrorMessage(
                "Нет маршрута модели через /gw: пилот qwen-code запускается только с токеном хода "
                + "шлюза бэкенда — прямого адреса к провайдеру и облачного резерва нет"));
            return;
        }
        if (_spawner is null)
        {
            await SafeEmit(new ErrorMessage(
                "Изоляция запуска недоступна: харнесс qwen-code запускается только средой "
                + "IProcessLauncher (ProcessSpec, чистое окружение, изолированный профиль) — "
                + "запасного старта на хосте пилоту не положено"));
            return;
        }

        var spec = BuildLaunchSpec(model);
        var attempt = _attempt;

        // Живой совместимый прогон: та же подпись запуска и живой токен шлюза — ход уходит в
        // существующий процесс через stdin (постоянная stream-json-сессия тега). Ход после
        // предыдущего результата (TurnDone=true) НЕ мешает переиспользованию: прогон жив,
        // stdin открыт — это и есть штатный следующий ход. Ходы сериализованы _turnLock,
        // поэтому TurnDone=false здесь невозможен (прошедший ход разрешён death/result).
        // Последнее условие заявки — ArmNewTurn (D-H3A BLOCKER 1): проверки (!HasExited/IsAlive)
        // и заявка атомарны — под одним замком с финализацией смерти (attempt.DeathLock). Если
        // прогон умер между проверками и заявкой, смерть уже потребовала DeathGate и разрешила
        // СТАРЫЙ TurnTcs: заявка ОТКАЗЫВАЕТ (false), и ход уходит на плановый перезапуск, а не
        // ждёт вечно осиротевший новый TCS с замёрзшим _turnLock.
        if (attempt is not null && !attempt.Handle.HasExited
            && string.Equals(_lastSignature, spec.Signature, StringComparison.Ordinal)
            && (attempt.GatewayTurnId is null
                || _gateway.IsAlive(attempt.GatewayTurnId, attempt.GatewayToken!))
            && attempt.ArmNewTurn())
        {
            // TCS снимается ПОСЛЕ заявки: поле заменяет только новая заявка, а её до освобождения
            // _turnLock этот ход не бывает (ходы сериализованы).
            var turnWait = attempt.TurnTcs;
            // Новый ход живого прогона: запись в stdin — после взвода.
            await SubmitTurnAsync(attempt, text);
            await turnWait.Task;
            return;
        }

        // Несовместимый или мёртвый прогон: плановый перезапуск — старый поток отбрасывается
        // фокусом попытки, его смерть тихая (статус и ошибки принадлежат новому ходу). Если
        // гейт уже потреблён чужой смертью (отложенный Exited), финализация дожидается её
        // ЗАВЕРШЕНИЯ (FinalizedTcs, D3-H3A BLOCKER 2): новый ход не запишет settings раньше,
        // чем уборка старого прогона удалит свои — путь settings фиксирован на профиль.
        if (attempt is not null)
        {
            attempt.SuppressExited = true;
            await FinalizeDeathAsync(attempt, attempt.Handle.ExitCode);
        }

        // Новая попытка: жетон шлюза → реальные settings/env (заглушки → настоящие значения до
        // старта) → процесс → питмер.
        var grant = _gateway.Start(_context.OwnerId!, _info.Id, model);
        if (grant.TurnId is not { } turnId || grant.Token is not { } token)
        {
            await SafeEmit(new ErrorMessage(
                grant.FailureText ?? "Шлюз LLM не выдал ходу маршрут."));
            return;
        }

        // Проверка отмены ДО старта (D-H3A BLOCKER 2): остановка/Dispose между постановкой хода
        // и выдачей жетона — процесс не поднимается (сироты нет), жетон отзывается, ход завершается
        // тихо: остановка уже заявлена пользователю маркером «Ход остановлен», новой ошибкой
        // её не дублируем.
        if (_cts.IsCancellationRequested || _interruptedByUser)
        {
            EndGatewaySafely(turnId);
            return;
        }

        // Resume новой попытки (H3B): известный родной ID (in-memory из init либо закреплённый
        // в привязке H2D — первый запуск адаптера после рестарта сервера) → --resume <id>.
        // В ПОДПИСЬ не входит: подпись — решение о РЕИСПОЛЬЗОВАНИИ живого прогона (ему resume
        // не нужен — он жив со своей историей); --resume едет в аргументы фактического запуска.
        var resumeId = QwenResumePlan.Resolve(_nativeSessionId ?? _info.HarnessBinding?.NativeSessionId);

        IQwenProcessHandle handle;
        // Путь к settings объявляется ДО try (D-H3A BLOCKER 6): на провале запуска/откате файл
        // с реальным токеном удаляется — на каждом раннем выходе он не остаётся на диске.
        string? settingsPath = null;
        try
        {
            var launchSpec = resumeId is null
                ? spec
                : spec with { Spec = spec.Spec with { Args = [.. spec.Spec.Args, "--resume", resumeId] } };
            var realEnv = new Dictionary<string, string>(launchSpec.Spec.Env ?? new Dictionary<string, string>(),
                StringComparer.Ordinal);
            realEnv["ANTHROPIC_BASE_URL"] = GatewayBaseUrl(_context.LlmGatewayApiUrl!, turnId);
            realEnv["ANTHROPIC_AUTH_TOKEN"] = token;
            var realSpec = launchSpec.Spec with { Env = realEnv };
            settingsPath = WriteRunSettings(spec, turnId, token);
            handle = _spawner.Start(realSpec);
            // Проверка отмены ПОСЛЕ старта, с откатом (D-H3A BLOCKER 2): убийство посреди
            // _spawner.Start — новый процесс уже жив, а _attempt ещё не подменён: KillTree
            // Interrupt/Dispose бьёт мимо (по старому/пустому), питмер выходит, ход виснет,
            // процесс — сирота. Откат: убить дерево, освободить хендл, удалить settings,
            // отозвать жетон, ход завершить тихо (остановка уже заявлена).
            if (_cts.IsCancellationRequested || _interruptedByUser)
            {
                handle.KillTree();
                handle.DisposeHandle();
                DeleteRunSettings(settingsPath);
                EndGatewaySafely(turnId);
                return;
            }
            // Путь к settings живёт на попытке: уборка после смерти (отожванный токен не лежит).
            var fresh = new QwenAttempt
            {
                Id = Interlocked.Increment(ref _attemptSeq),
                Handle = handle,
                Reader = new QwenStreamReader(),
                GatewayTurnId = turnId,
                GatewayToken = token,
                SettingsPath = settingsPath,
                ResumeId = resumeId,
            };
            attempt = fresh;
            // Ход взведён ДО подписки на смерть и ДО старта питмера: терминальное событие
            // только что начавшегося прогона обязано поставить ровно тот TCS, который ждёт
            // RunTurnAsync. Взводить позже — осиротеть TCS (ожидание встает навсегда).
            attempt.ArmNewTurn();
            _attempt = attempt;
            _lastSignature = spec.Signature;
            _lastCliModel = null;
            handle.Exited += code => _ = OnProcessExitedAsync(attempt, code);
            // Тестовый шов (D2-H3A BLOCKER C2): заморозка после публикации и до повторной
            // проверки отмены — тест ставит Interrupt/Dispose ровно в окно публикации.
            AfterPublishHook?.Invoke(attempt);
            // Повторная проверка отмены ПОСЛЕ публикации _attempt (D2-H3A BLOCKER C2):
            // отмена, пришедшая в окно публикации (синхронный блок без await — чужой поток
            // успевает прочитать _attempt до подмены), била KillTree мимо нового процесса:
            // трасса сироты (Dispose возвращался, процесс жив, убивать некому — ридер падал
            // на отменённом _cts) и трасса потери остановки (маркер стоял, ход уходил в
            // живой процесс и доводился до результата — «Ход остановлен» и полный ответ
            // в ленте). С публикации убийство по _attempt попадает ровно в этот процесс;
            // Откат ГАСИТ смерть убитой попытки ДО возврата (D3-H3A BLOCKER 1/2, вердикт
            // C-D2-H3A): SuppressExited + гейт смерти потребляется под attempt.DeathLock
            // (FinalizeDeathAsync), там же полная уборка (убийство дерева, отзыв жетона,
            // удаление settings, освобождение хендла) и разрешение TurnTcs. Раньше откат
            // возвращал ход с непотреблённым гейтом при живой подписке Exited (:809):
            // убитый-but-не-прибранный attempt оставался текущим, его асинхронная смерть
            // гонилась со следующим ходом — ложная ошибка «Процесс модели завершился во
            // время хода» + Exited после сброса маркера новым ходом, да запоздалый
            // CleanupAsync удалял фиксированные per-profile settings, уже записанные
            // новым прогоном. Теперь убитый attempt не остаётся текущим (CAS в CleanupAsync),
            // а параллельный путь смерти (Exited → FinalizeDeathAsync) идемпотентен: гейт
            // оставляет уборку одному заявителю, запоздалый ждёт её завершения (FinalizedTcs).
            // Питмер ещё не запущен — ожидание ридера в уборке пусто, DisposeHandle безопасен.
            if (_cts.IsCancellationRequested || _interruptedByUser)
            {
                attempt.SuppressExited = true;
                await FinalizeDeathAsync(attempt, attempt.Handle.ExitCode);
                return;
            }
            attempt.ReaderTask = Task.Run(() => PumpAsync(attempt));
        }
        catch (Exception ex)
        {
            // Прогон не собрался (D-H3A BLOCKER 6): settings с реальным токеном удаляются,
            // жетон отзывается ЗАЩИЩЁННО — падение End не проглотит ошибку хода и не выбросится
            // из отката. Ход завершается явной ошибкой (ноль молчания).
            DeleteRunSettings(settingsPath);
            EndGatewaySafely(turnId);
            await SafeEmit(new ErrorMessage($"Процесс qwen не запустился: {ex.Message}"));
            return;
        }

        await SubmitTurnAsync(attempt, text);
        await attempt.TurnTcs.Task;
    }

    // Запись хода в stdin живого прогона: wire-кадр входного протокола тега
    // (headlessSession.ts:873-879 — {"type":"user","message":{"role":"user","content":[blocks]}}).
    // Ход взведён вызывающим (ArmNewTurn) — ДО записи, см. RunTurnAsync.
    private async Task SubmitToStdinAsync(QwenAttempt attempt, string text)
    {
        attempt.TurnSeq = Interlocked.Increment(ref _turnSeq);
        var payload = new
        {
            type = "user",
            message = new
            {
                role = "user",
                content = new[] { new { type = "text", text } },
            },
        };
        var line = JsonSerializer.Serialize(payload);
        // Взвод эха-корреляции ДО записи: эхо может прийти на следующей же строке stdout —
        // поздний взвод осиротил бы (результат своего хода пропал бы как preEcho до отсечки).
        attempt.EchoPending = true;
        attempt.EchoDeadlineTicks = Environment.TickCount64 + _echoCutoffMs;
        await _stdinLock.WaitAsync();
        try
        {
            await attempt.Handle.Stdin.WriteLineAsync(line);
            await attempt.Handle.Stdin.FlushAsync();
        }
        finally { _stdinLock.Release(); }
    }

    // Запись хода с защитой от гонки «смерть до/во время записи»: если процесс умер, путь
    // смерти уже рапортует обрыв (единственное завершение) — ход повторно не пересылаем.
    // Исключения гасятся только при фактически мёртвом процессе или завершённом ходе.
    private async Task SubmitTurnAsync(QwenAttempt attempt, string text)
    {
        try { await SubmitToStdinAsync(attempt, text); }
        catch (Exception ex) when (ex is IOException or InvalidOperationException or ObjectDisposedException)
        {
            if (attempt.Handle.HasExited || attempt.TurnDone) return;
            throw;
        }
    }

    // ─── Поток и диспетчер ───────────────────────────────────────────────────────────────────

    private async Task PumpAsync(QwenAttempt attempt)
    {
        try
        {
            await foreach (var frame in attempt.Reader.ReadFramesAsync(attempt.Handle.Stdout, _cts.Token))
            {
                // Фокус попытки: поток НЕТЕКУЩЕЙ попытки (плановый перезапуск) отбрасывается
                // целиком — поздние кадры не доходят до ленты и не двигают терминал.
                if (!ReferenceEquals(_attempt, attempt)) break;
                await DispatchAsync(attempt, frame);
                if (frame is QwenFrame.Eof) break;
            }
        }
        catch (OperationCanceledException) { /* остановка сессии */ }
        catch (ObjectDisposedException) { /* хендл освобождён */ }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[QwenSession] Ошибка ридера попытки {attempt.Id}: {ex.Message}");
        }

        // EOF: поток закрыт. Смерть решает обработчик Exited (закрытие stdout ненадёжно:
        // дочерние процессы могут держать pipe — P27 эталона), но если процесс уже мёртв,
        // а событие проспано — путь смерти запускается отсюда (гонка EOF-раньше-callback).
        if (ReferenceEquals(_attempt, attempt) && attempt.Handle.HasExited)
            await OnProcessExitedAsync(attempt, attempt.Handle.ExitCode);
    }

    private async Task OnProcessExitedAsync(QwenAttempt attempt, int? exitCode)
    {
        // Поток планового перезапуска (попытку уже заместили) — тишина: его смерть ничего
        // не рапортует (семантика SuppressExited эталона).
        if (!ReferenceEquals(_attempt, attempt)) return;
        await FinalizeDeathAsync(attempt, exitCode);
    }

    // Единственная финализация смерти (гейт DeathGate — Exited-событие и EOF-проверка могут
    // прийти оба): уборка → ошибка обрыва (если ход был активен) → Exited → разрешение ожидания.
    // Гейт смерти и снимок состояния хода — АТОМАРНЫ под тем же замком, что и заявка хода
    // (D-H3A BLOCKER 1): между гейтом и снимком не проскользнет ArmNewTurn — новый TCS не
    // осиротеет, а финализация видит именно то состояние хода, которое застало смерть.
    private async Task FinalizeDeathAsync(QwenAttempt attempt, int? exitCode)
    {
        // Значения по умолчанию — формальность для анализатора потока: при
        // alreadyFinalized=false метод заполняет их под замком и не доходит до выхода
        // с пустыми (ветка «уже финализировано» возвращается рано).
        QwenEndRace endRace = null!;
        TaskCompletionSource turnTcs = null!;
        bool suppressExited = false;
        bool turnWasActive = false;
        long lastTurnSeq = 0;
        bool interruptedByUser = false;
        bool disposing = false;
        bool alreadyFinalized;
        lock (attempt.DeathLock)
        {
            alreadyFinalized = Interlocked.Exchange(ref attempt.DeathGate, 1) == 1;
            if (!alreadyFinalized)
            {
                endRace = attempt.EndRace;
                turnTcs = attempt.TurnTcs;
                suppressExited = attempt.SuppressExited;
                turnWasActive = !attempt.TurnDone;
                lastTurnSeq = Volatile.Read(ref attempt.TurnSeq);
                // Маркер прерывания/остановки читается ПЕРЕД уборкой (D-H3A BLOCKER 5; эталон
                // ClaudeSession.cs:6288-6295 — ошибка шлётся ДО Kill дерева): новый ход сбрасывает
                // маркер в первой строке своего SendMessageAsync, пока этот метод ещё в CleanupAsync
                // (ожидание ридера — до 5 с). Чтение после уборки вергло бы ложную ошибку «завершился
                // во время хода» на ОЖИДАЕМУЮ смерть от остановки пользователя.
                interruptedByUser = _interruptedByUser;
                disposing = _disposing;
            }
        }

        // Смерть уже финализирована (гейт забран раньше): ждать ЗАВЕРШЕНИЯ той финализации
        // (D3-H3A BLOCKER 2) — запоздалый DeleteRunSettings идущей уборки не должен гоняться со
        // следующим шагом заявителя: путь settings фиксирован на профиль, и файл, записанный
        // новым прогоном, был бы удалён. Победитель разрешает FinalizedTcs в finally — ожидание
        // конечно (уборка ридера ограничена 5 с, остальное — синхронно).
        if (alreadyFinalized)
        {
            await attempt.FinalizedTcs.Task;
            return;
        }

        var deathClaimed = endRace.TryClaimDeath();

        // Карточки этой попытки гасятся ПЕРЕД уборкой: CleanupAsync ждёт ридера, а ридер может
        // стоять на ожидании решения по правам — без отмены он ждал бы до тайм-аута (P30
        // эталона: CancelPendingControlResponses при смерти). Карточки вопроса/плана чужих
        // попыток (рестарт) не трогает — их гасит своя смерть.
        _pendingControls.CancelForAttempt(attempt);
        foreach (var card in _pendingQuestions.Values.Concat(_pendingPlans.Values).ToArray())
            if (ReferenceEquals(card.Attempt, attempt)) CancelPendingCards(card.Request.RequestId);

        try
        {
            await CleanupAsync(attempt);

            if (!suppressExited)
            {
                // Обрыв без результата — ошибка (инвариант H3A): ход не завершается тишиной.
                // Смерть после результата (deathClaimed=false, turnWasActive=false) — только
                // жизненный цикл: Exited шлётся, статус чата добирает его (семантика эталона:
                // Exited — не из result, а по фактической смерти процесса).
                if (deathClaimed && turnWasActive && !interruptedByUser && !disposing)
                {
                    // Провал восстановления (H3B): resume-попытка умерла ДО init — явная ошибка
                    // восстановления; новая сессия на место проваленной НЕ создаётся (c2),
                    // родной ID не сбрасывается. Без признаков resume — обычный обрыв.
                    var resumeFailure = QwenResumeFailureClassifier.Classify(
                        attempt.ResumeId, attempt.InitSeen, attempt.Handle.StderrTail, exitCode);
                    if (resumeFailure is not null)
                        await SafeEmit(new ErrorMessage(resumeFailure.Text, Details: resumeFailure.Details));
                    else
                        await SafeEmit(new ErrorMessage(
                            "Процесс модели завершился во время хода — ответ не был получен",
                            Details: $"exit={exitCode?.ToString() ?? "?"} harness=qwen-code"));
                }
                await SafeEmit(new ExitedMessage(lastTurnSeq));
            }
            turnTcs.TrySetResult();
        }
        finally
        {
            // Финализация смерти завершена (уборка включительно): запоздалый заявитель
            // (откат тихой отмены, путь перезапуска) может продолжать — новые settings
            // следующего хода запоздалой уборке уже не достанутся (D3-H3A BLOCKER 2).
            attempt.FinalizedTcs.TrySetResult();
        }
    }

    private async Task CleanupAsync(QwenAttempt attempt)
    {
        try { attempt.Handle.KillTree(); }
        catch (Exception ex) { Console.Error.WriteLine($"[QwenSession] KillTree упал: {ex.Message}"); }

        if (attempt.GatewayTurnId is { } gid)
        {
            try { _gateway?.End(gid); }
            catch (Exception ex) { Console.Error.WriteLine($"[QwenSession] Отзыв токена шлюза упал: {ex.Message}"); }
        }

        // Снять с текущих, только если это ещё она (мог уже заместить новый попыткой).
        Interlocked.CompareExchange(ref _attempt, null, attempt);
        if (_attempt is null) _lastSignature = null;

        // Уборка per-run settings: отозванный токен в файле не лежит (каталог профиля живёт
        // дальше — в нём данные сессии движка; resume/продолжение — H3B).
        DeleteRunSettings(attempt.SettingsPath);

        // Дожидаемся ридера: Dispose хендла под активным ReadLine — неподдерживаемая гонка
        // (наблюдалось зависание тестового хоста, эталон :5929-5931).
        if (attempt.ReaderTask is { } t && !t.IsCompleted)
        {
            try { await t.WaitAsync(TimeSpan.FromSeconds(5)); }
            catch (Exception ex) when (ex is TimeoutException or OperationCanceledException) { }
        }
        attempt.Handle.DisposeHandle();
    }

    private async Task DispatchAsync(QwenAttempt attempt, QwenFrame frame)
    {
        switch (frame)
        {
            case QwenFrame.Init init:
                // Родной ID сессии: in-memory в привязку (в стор закрепит H2D); Info.ClaudeSessionId
                // НЕ трогаем — имя историческое, поле пилотов не перезаписывают (Models/Session.cs:355).
                _nativeSessionId = init.SessionId;
                if (_info.HarnessBinding is { } binding) binding.NativeSessionId = init.SessionId;
                _lastCliModel ??= init.Model;
                // Init-кадр виден: смерть ПОСЛЕ него — уже не провал восстановления
                // (QwenResumeFailureClassifier). IsResume — попытка стартовала с --resume
                // (H3B): восстановление наследует идентичность исходной сессии
                // (sessionResume.ts:355-357), init несёт тот же ID.
                attempt.InitSeen = true;
                await SafeEmit(new SessionStartedMessage(
                    init.SessionId, attempt.ResumeId is not null, init.Model ?? _info.Model ?? "",
                    _info.Mode.ToWireToken(), init.Cwd, init.Tools.Count,
                    init.McpServers.Select(s => new McpServerInfo(s.Name, s.Status)).ToList(),
                    "qwen-code", Capabilities, null,
                    // Факты движка (H5B): ключ пилота и версия контракта CCS↔харнесс.
                    HarnessKey: HarnessContract.QwenCode, ContractVersion: HarnessContract.Version));
                break;

            case QwenFrame.TextDelta { ParentToolUseId: null } td:
                attempt.TurnGotEvent = true;
                await SafeEmit(new TextDeltaMessage(td.Text));
                break;

            case QwenFrame.ThinkingDelta { ParentToolUseId: null } thd:
                attempt.TurnGotEvent = true;
                await SafeEmit(new ThinkingDeltaMessage(thd.Text));
                break;

            case QwenFrame.ToolInputDelta tid:
                // Карточка показана по id (ToolUseStart); вход дорисовывается накопленным JSON.
                await SafeEmit(new ToolInputDeltaMessage(tid.ToolUseId, tid.PartialJson));
                break;

            case QwenFrame.ToolUseStart tus:
                attempt.TurnGotEvent = true;
                await SafeEmit(new ToolUseMessage(tus.Id, tus.Name, new { }, tus.ParentToolUseId));
                break;

            case QwenFrame.BlockStop:
                break; // слот индекс→id ридер уже освободил

            case QwenFrame.UsageFrame usage:
                await TrackUsageAsync(usage);
                break;

            case QwenFrame.Assistant assistant:
                await HandleAssistantAsync(attempt, assistant);
                break;

            case QwenFrame.ToolResults results:
                attempt.TurnGotEvent = true;
                foreach (var item in results.Items)
                    await SafeEmit(new ToolResultMessage(item.ToolUseId, item.Content, item.IsError));
                break;

            case QwenFrame.Replay replay:
                // Эхо входной строки (--replay-user-messages, uuid команды CLI — streamJsonOutput.ts:164-181):
                // CLI взялся за строку. Первое эхо после записи хода снимает ожидание (свой
                // ход начался); чужие/поздние — просто лог.
                if (attempt.EchoPending)
                {
                    attempt.EchoPending = false;
                    // Эхо пришло — CLI взялся за НАШ ход: stash preEcho result'ов сбрасывается
                    // (эталон ClaudeSession.cs:7775 — «всё, что было до, не наше»). Отыгрывает
                    // его только watchdog отсечки — там, где эха не было вовсе (D-H3B BLOCKER 2).
                    attempt.StashedPreEchoResult = null;
                    Console.WriteLine($"[QwenSession] Эхо входной строки {replay.Uuid} — ход взят CLI");
                }
                else
                    Console.WriteLine($"[QwenSession] Эхо входной строки {replay.Uuid} (ожидание не взведено)");
                break;

            case QwenFrame.Result result:
                // Корреляция result с ходом (H3B, семантика эталона PendingEchoUuid/SkipResults):
                // result до эха и без событий хода — ЧУЖОЙ (сирота resume/уведомления задачи):
                // пропуск, ход не завершается. После отсечки EchoCutoff или когда события
                // хода уже пришли — result свой.
                if (ShouldSkipResultAsPreEcho(attempt, result))
                {
                    // Отброшенный result НЕ теряется (D-H3B BLOCKER 2; эталон
                    // PreEchoResultLine + FallbackNoEchoAsync ClaudeSession.cs:7040-7058):
                    // stash + watchdog отсечки. Без них ход с единственным result до эха
                    // (быстрый error-result, компактный синтетический) терял терминал:
                    // отсечка проверялась только СЛЕДУЮЩИМ result'ом, а его не приходило —
                    // TurnTcs без дедлайна, _turnLock висел навсегда.
                    attempt.StashedPreEchoResult = result;
                    ArmPreEchoWatchdog(attempt);
                    break;
                }
                await HandleResultAsync(attempt, result);
                break;

            case QwenFrame.ApiRetry retry:
                await SafeEmit(new ApiRetryMessage(retry.Attempt, retry.RetryDelayMs,
                    retry.ErrorStatus?.ToString(), retry.Error));
                break;

            case QwenFrame.PermissionDeniedFrame denied:
                // ВНУТРЕННЕЕ решение движка (правила/режим/гарды — ask-вердикты в headless
                // без callback отклоняются, sessionPermissionChannel.ts:110-111): кадр
                // информационный, не терминал — модель продолжает ход. Отказ виден в ленте
                // через ResultMessage.PermissionDenials (result-кадр) и этот лог.
                Console.WriteLine(
                    $"[QwenSession] Отказ в праве: {denied.ToolName} ({denied.ToolUseId}): {denied.Message}");
                break;

            case QwenFrame.ControlRequest control:
                // Control-запрос CLI хосту (единственный subtype тега в headless — can_use_tool,
                // controlStream.ts): в текущей конфигурации запуска не ожидается (канала нет),
                // обработчик отложен, а не запрещён — механизм готов под мост прав (H3B).
                // Обработка НЕ блокирует питмер (D-H3B BLOCKER 3): ожидание решения по правам
                // длится до тайм-аута (60 мин в проде), а PumpAsync await'ит диспетч
                // последовательно — кадры за карточкой (control_cancel, события хода, result)
                // голодали бы: отмена CLI не гасила бы ожидания, и после тайм-аута в stdin
                // писался бы deny уже отозванному запросу, а поток замирал. Карточка и её
                // ожидание живут в фоне; конкурентность арбитражируют реестр (один ID — один
                // заявитель, фокус попытки/хода) и лок stdin. Заявка в реестр происходит
                // синхронно до первого await обработчика — отзыв кадра не обгоняет регистрацию.
                _ = HandleControlRequestBackgroundAsync(attempt, control);
                break;

            case QwenFrame.ControlCancel cancel:
                // CLI отозвал запрос (abort хода/сессии): ожидание гасится, control_response
                // не пишется (отвечать некому — запрос снят).
                _pendingControls.CancelRequest(cancel.RequestId);
                CancelPendingCards(cancel.RequestId);
                Console.WriteLine($"[QwenSession] Запрос прав {cancel.RequestId} отозван CLI");
                break;

            case QwenFrame.KeepAlive:
                break; // пульс живости: не событие

            case QwenFrame.CompactBoundary boundary:
                await SafeEmit(new CompactBoundaryMessage(boundary.Trigger, boundary.PreTokens, boundary.PostTokens));
                // После компакции оценки контекста НЕТ (эталон ClaudeSession.cs:7419-7421):
                // post_tokens — размер свёрнутой истории, не контекст следующего хода.
                _lastContextTokens = 0;
                break;

            case QwenFrame.CompactStatus status:
                // Форма статуса qwen разобрана ридером защитно; живая форма — проверка
                // на стенде (H6P). Пустой статус без результата — не событие, молчим.
                if (status.Status is not null || status.CompactResult is not null)
                    await SafeEmit(new CompactStatusMessage(status.Status, status.CompactResult, status.CompactError));
                break;

            case QwenFrame.SystemNotice notice:
                // task_started/progress/notification, background_tasks_changed, hook_*,
                // session_state_changed, session_title_changed, artifacts_update,
                // elicitation_complete, local_command_output, … — операций H3A нет: лог,
                // не терминал. Учёт фоновых задач — H3B.
                Console.WriteLine($"[QwenSession] system/{notice.Subtype} — в H3A не используется");
                break;

            case QwenFrame.Corrupted corrupted:
                // Битый кадр НЕ завершает ход и не даёт ложного успеха (инвариант c2) — лог.
                Console.Error.WriteLine($"[QwenSession] Битый кадр ({corrupted.Reason}): {corrupted.Preview}");
                break;

            case QwenFrame.Unknown unknown:
                Console.WriteLine($"[QwenSession] Неиспользуемый тип кадра: {unknown.Type}");
                break;

            case QwenFrame.Eof:
                break; // поток исчерпан: решение о смерти — за Exited/EOF-проверкой питмера

            case QwenFrame.Exit exit:
                await FinalizeDeathAsync(attempt, exit.ExitCode);
                break;
        }
    }

    private async Task HandleAssistantAsync(QwenAttempt attempt, QwenFrame.Assistant assistant)
    {
        attempt.TurnGotEvent = true;
        if (assistant.MessageUsage is { } u) await TrackUsageAsync(u);
        if (assistant.Model is { Length: > 0 }) _lastCliModel = assistant.Model;

        foreach (var block in assistant.Blocks)
        {
            switch (block.Kind)
            {
                case "tool_use":
                    // Карточка с ПОЛНЫМ входом: дельты уже показали её с пустым входом — фронт
                    // сливает по id (семантика HandleAssistantToolsAsync эталона).
                    if (block.Id is { Length: > 0 })
                    {
                        object input = new { };
                        if (block.InputJson is { Length: > 0 } json)
                        {
                            try { input = JsonSerializer.Deserialize<object>(json)!; }
                            catch (JsonException) { /* битый вход — карточка без него, ход не роняем */ }
                        }
                        await SafeEmit(new ToolUseMessage(block.Id, block.Name ?? "", input,
                            assistant.ParentToolUseId));
                    }
                    break;
                case "redacted_thinking":
                    // Скрытое размышление — плашка-плейсхолдер (только основной агент).
                    if (assistant.ParentToolUseId is null) await SafeEmit(new RedactedThinkingMessage());
                    break;
                case "text":
                case "thinking":
                    // НЕ дублируем: текст уже пришёл дельтами stream_event
                    // (--include-partial-messages включён всегда). Инвариант «один текст».
                    break;
                // Утечка вызова в текст (ToolCallLeakDetector эталона) — в H3A не подключена:
                // детектор привязан к локальным моделям эталона; для пилота — отдельная задача.
            }
        }

        if (assistant.ParentToolUseId is null && assistant.StopReason == "max_tokens")
            await SafeEmit(new TruncatedMessage());
    }

    private async Task TrackUsageAsync(QwenFrame.UsageFrame usage)
    {
        // Контекст сабагента (parent_tool_use_id) в основной не смешиваем (TrackContextTokens
        // эталона их пропускает).
        if (usage.ParentToolUseId is not null) return;
        if (usage.Model is { Length: > 0 }) _lastCliModel = usage.Model;
        var tokens = (usage.InputTokens ?? 0) + (usage.CacheReadTokens ?? 0) + (usage.CacheCreationTokens ?? 0);
        if (tokens <= 0) return;
        _lastContextTokens = tokens;
        await SafeEmit(new ContextUsageMessage(tokens));
    }

    private async Task HandleResultAsync(QwenAttempt attempt, QwenFrame.Result result)
    {
        // Единственное завершение: смерть уже выиграла гонку — поздний результат ход не
        // оживляет (инвариант: терминал один на ход).
        if (!attempt.EndRace.TryClaimResult())
        {
            Console.WriteLine("[QwenSession] Результат после смерти прогона — отброшен (ход уже завершён)");
            return;
        }
        attempt.TurnDone = true;

        if (result.IsError)
        {
            // Ошибка результата: текст в ленту ПЕРЕД ResultMessage (порядок эталона :7651-7676).
            if (!string.IsNullOrWhiteSpace(result.ResultText))
                await SafeEmit(new ErrorMessage(result.ResultText!,
                    Details: result.Errors.Count > 0 ? string.Join("\n", result.Errors) : null));
            else if (result.Errors.Count > 0)
                await SafeEmit(new ErrorMessage(string.Join("\n", result.Errors)));
        }

        // Фактический апстрим хода («учётка хода»): текущий маршрут токена (ротация аккаунта
        // посреди хода), не намерение.
        var upstream = attempt.GatewayTurnId is { } gid ? _gateway?.CurrentRoute(gid) : null;

        await SafeEmit(new ResultMessage(
            result.Subtype, result.DurationMs, result.NumTurns, result.Usage, result.TotalCostUsd,
            ApiErrorStatus: null,
            PermissionDenials: result.PermissionDenials.Count > 0 ? result.PermissionDenials : null,
            ContextTokens: _lastContextTokens > 0 ? _lastContextTokens : null,
            UsageModel: _lastCliModel,
            DurationApiMs: result.DurationApiMs,
            PromptCache: null,
            UpstreamProvider: upstream?.Provider,
            UpstreamModel: upstream?.Model,
            // Факты движка (H5B): расход хода пишется ОДНИМ источником по этому же
            // ResultMessage (TurnCompletion → SpendMapping); Usage — итог самого CLI-движка,
            // его вызовы идут через /gw, второго журнала расхода здесь нет.
            HarnessKey: HarnessContract.QwenCode, ContractVersion: HarnessContract.Version));

        // Ход завершён. stdin НЕ закрываем: прогон постоянный (следующий ход — в этот же
        // процесс; CloseStdin-логика с bg-агентами эталона — H3B не введена: у тега
        // последовательная обработка stdin-строк, закрытие между ходами не требуется).
        attempt.TurnTcs.TrySetResult();
    }

    // ─── Эхо-корреляция result с ходом (H3B) ──────────────────────────────────────────────────

    // Чужой result до эха (семантика result-skip(preEcho) эталона, llm-providers.md :641-648):
    // пока ход не подтверждён эхом и событий хода ещё не было, result принадлежит НЕ нам
    // (сирота --resume, уведомление фоновой задачи) — пропускается, единственный терминал
    // хода не двигается. Две развязки, чтобы ход не голодал: события хода уже пришли (эхо
    // пропущено/потеряно — result свой) или отсечка EchoCutoff прошла («эхо не
    // поддерживается» — fallback эталона, result свой, лог один на попытку).
    private bool ShouldSkipResultAsPreEcho(QwenAttempt attempt, QwenFrame.Result result)
    {
        if (!attempt.EchoPending) return false;
        if (Environment.TickCount64 >= attempt.EchoDeadlineTicks)
        {
            attempt.EchoPending = false;
            if (!attempt.EchoUnsupportedLogged)
            {
                attempt.EchoUnsupportedLogged = true;
                Console.Error.WriteLine(
                    $"[QwenSession] Эхо не пришло за {_echoCutoffMs} мс — fallback EchoCutoff: "
                    + "result засчитывается ходу (одна запись на попытку)");
            }
            return false;
        }
        if (attempt.TurnGotEvent)
        {
            // События хода уже пришли — эхо потеряно: result свой, ожидание снято.
            attempt.EchoPending = false;
            return false;
        }
        Interlocked.Increment(ref attempt.SkipResults);
        Console.WriteLine(
            $"[QwenSession] result-skip(preEcho) subtype={result.Subtype} num_turns={result.NumTurns}");
        return true;
    }

    // Watchdog отсечки эха (D-H3B BLOCKER 2; эталон ClaudeSession.cs:5778-5789 — таймер
    // «строка против таймера» + FallbackNoEchoAsync :7040-7058): отсечка «эхо не
    // поддерживается» раньше проверялась только ПРИШЕДШИМ result'ом — ход с единственным
    // preEcho result и без эха терял терминал навсегда. Таймер отсечки доыгрывает stash
    // как result своего хода; взводится только под stash (эхо-ожидание без result ход
    // не голодает: его result придёт позже и пройдёт по отсечке штатно).
    private void ArmPreEchoWatchdog(QwenAttempt attempt)
    {
        var left = attempt.EchoDeadlineTicks - Environment.TickCount64;
        // Отсечка прошла внутри окна между проверкой (:1309) и этим вычислением — stash уже
        // накоплен, доигрывать его некому: отыгрываем НЕМЕДЛЕННО. PreEchoWatchdogAsync
        // перепроверит фокус/ход/эхо/stash сама; при left>0 — штатный таймер.
        if (left <= 0) { _ = PreEchoWatchdogAsync(attempt, Volatile.Read(ref attempt.TurnSeq)); return; }
        var seq = Volatile.Read(ref attempt.TurnSeq);
        _ = Task.Run(async () =>
        {
            try
            {
                // Task.Delay — в миллисекундах (int): отсечка эталона 20 с, кламп — на
                // произвольный шов сессии, чтобы длинный хвост не переполнял int.
                await Task.Delay((int)Math.Min(left, int.MaxValue), _cts.Token);
                await PreEchoWatchdogAsync(attempt, seq);
            }
            catch (OperationCanceledException) { /* остановка сессии — отыгровки нет */ }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"[QwenSession] Watchdog отсечки эха упал: {ex.Message}");
            }
        });
    }

    private async Task PreEchoWatchdogAsync(QwenAttempt attempt, long seq)
    {
        // Фокус: попытку заменили (плановый перезапуск/смерть) — watchdog чужого прогона не работает.
        if (!ReferenceEquals(_attempt, attempt)) return;
        // Ход сменился: следующий ход взвёл СВОЮ эхо-корреляцию и свой stash — таймер
        // прежнего хода сгорает, чужой stash не отыгрывает.
        if (Volatile.Read(ref attempt.TurnSeq) != seq) return;
        if (!attempt.EchoPending) return; // эхо пришло — stash сброшен эхом (или отыгран watchdog'ом)
        // События хода пришли — ход живой, его result придёт отдельно и пройдёт по отсечке
        // штатно (:1321-1326): stash устарел, НЕ отыгрываем (эталон ClaudeSession.cs:7476/7492 —
        // сброс PreEchoResultLine на событии модели; без этого сирота resume-уведомления
        // становится ложным терминалом хода вместо настоящего result).
        if (attempt.TurnGotEvent) { attempt.StashedPreEchoResult = null; return; }
        var stash = Interlocked.Exchange(ref attempt.StashedPreEchoResult, null);
        if (stash is null) return;         // stash уже сброшен/отыгран — реплея не будет
        // Отсечка прошла, эха нет: result, пропущенный как preEcho, и был result своего
        // хода (эталон FallbackNoEchoAsync: «доигрываем его»). Единственный терминал —
        // через EndRace в HandleResultAsync (смерть позже результата его не тронет).
        if (!attempt.EchoUnsupportedLogged)
        {
            attempt.EchoUnsupportedLogged = true;
            Console.Error.WriteLine(
                $"[QwenSession] Эхо не пришло за {_echoCutoffMs} мс — fallback EchoCutoff: "
                + "отложенный result до эха доыгран ходу (одна запись на попытку)");
        }
        attempt.EchoPending = false;
        await HandleResultAsync(attempt, stash);
    }

    // ─── Control-плоскость (H3B; сверка путей с тегом — QwenControlMatrix) ─────────────────────

    // Обработка control_request/can_use_tool (зеркало эталона HandleControlRequestAsync
    // ClaudeSession.cs:3223-3307): вопрос — карточка AskQuestion, план — карточка PlanReview,
    // прочие инструменты — цепочка H2E (HarnessLaunchPolicy.DecideToolPermission) и при Ask —
    // карточка с ожиданием. Прочие subtype движок headless не шлёт (controlStream.ts — только
    // can_use_tool): честный отказ запроса, CLI роняет его начисто (parseControlResponse:
    // subtype error → reject), а не висит в ожидании.
    private async Task HandleControlRequestAsync(QwenAttempt attempt, QwenFrame.ControlRequest req)
    {
        if (req.Subtype != "can_use_tool")
        {
            await SendControlErrorResponseAsync(attempt, req.RequestId,
                $"Unsupported control request: {req.Subtype ?? "?"}");
            return;
        }

        // Вход инструмента: сырой JSON кадра → JsonElement для цепочки H2E и object для карточки.
        // Битый вход — default-элемент и пустой объект (fail-closed: нераспознанный input не
        // получает.allow — семантика детской границы эталона «не распознать аргументы — deny»).
        JsonDocument? inputDoc = null;
        try
        {
            if (req.InputJson is { Length: > 0 }) inputDoc = JsonDocument.Parse(req.InputJson);
        }
        catch (JsonException) { inputDoc = null; }
        var inputEl = inputDoc?.RootElement ?? default;
        object inputObj;
        try
        {
            inputObj = inputEl.ValueKind != JsonValueKind.Undefined
                ? inputEl.Deserialize<object>()!
                : new { };
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[QwenSession] Вход запроса прав не сериализуется в карточку: {ex.Message}");
            inputObj = new { };
        }

        try
        {
            if (req.ToolName == "AskUserQuestion" && req.ToolUseId.Length > 0)
            {
                // Вопрос с вариантами — карточка, ОТЛИЧИМОЕ от права (AskQuestionMessage, не
                // PermissionRequestMessage; статус Waiting ставит SessionManager по карточке).
                // Движок в headless свой elicit гасит сам (headlessSession.ts:658) — кадр
                // сюда приходит только через мост прав (отложенная схема, не запрет).
                // Повторный ID (QwenReplyRace): первая заявка владеет карточкой — вторая
                // получает честный отказ, дублей ожиданий нет.
                if (_pendingQuestions.ContainsKey(req.ToolUseId))
                {
                    await SendControlErrorResponseAsync(attempt, req.RequestId,
                        "duplicate control request_id");
                    return;
                }
                _pendingQuestions[req.ToolUseId] = new PendingCard(attempt, req);
                await _onMessage(new AskQuestionMessage(req.ToolUseId, inputObj));
                return;
            }
            if (req.ToolName == "ExitPlanMode")
            {
                // Карточка плана (зеркало эталона :3266-3276): НЕ авто-одобряем — иначе план
                // не выносится на согласование. В текущей конфигурации кадр не ожидается
                // (движок отклоняет /plan — матрица PlanApproval), обработчик отложен.
                if (_pendingPlans.ContainsKey(req.RequestId))
                {
                    await SendControlErrorResponseAsync(attempt, req.RequestId,
                        "duplicate control request_id");
                    return;
                }
                _pendingPlans[req.RequestId] = new PendingCard(attempt, req);
                var plan = inputEl.ValueKind == JsonValueKind.Object
                    && inputEl.TryGetProperty("plan", out var pl) ? pl.GetString() ?? "" : "";
                await _onMessage(new PlanReviewMessage(req.RequestId, plan));
                return;
            }

            var (behavior, message) = await DecideQwenToolPermissionAsync(attempt, req, inputEl, inputObj);
            if (behavior == "cancelled") return; // Interrupt/смерть — процесс убит, отвечать некому
            await SendControlResponseAsync(attempt, req.RequestId, behavior == "allow"
                ? new { behavior = "allow" }
                : (object)new { behavior = "deny", message, interrupt = false });
        }
        finally { inputDoc?.Dispose(); }
    }

    // Фоновая обёртка control-запроса (D-H3B BLOCKER 3): падение обработчика не роняет
    // питмер и не оставляет необсервленную задачу — только лог, ход не тронут.
    private async Task HandleControlRequestBackgroundAsync(QwenAttempt attempt, QwenFrame.ControlRequest control)
    {
        try { await HandleControlRequestAsync(attempt, control); }
        catch (Exception ex)
        {
            Console.Error.WriteLine(
                $"[QwenSession] Обработка control-запроса {control.RequestId} упала (ход не тронут): {ex.Message}");
        }
    }

    // Решение по инструменту: цепочка H2E (HarnessLaunchPolicy.DecideToolPermission — тот же
    // порядок ветвей, что у эталона ClaudeSession.DecidePermissionAsync :3516-3536: гард
    // координатора, вики-отказ, deny-правила проекта → авто-согласия → Ask). За политикой
    // остаются карточка, ожидатель и тайм-аут — состояние адаптера, в политике их нет.
    // Исход: "allow" | "deny" | "cancelled" (отмена/Interrupt во время ожидания).
    // Пилот без координатора/рук/редакторских MCP: EffectiveMode = хранимый режим,
    // контексты редакторов — null (ветки авто-разрешения редакторов просто не срабатывают).
    private async Task<(string Behavior, string Message)> DecideQwenToolPermissionAsync(
        QwenAttempt attempt, QwenFrame.ControlRequest req, JsonElement inputEl, object inputObj)
    {
        var verdict = HarnessLaunchPolicy.DecideToolPermission(new HarnessToolPermissionRequest
        {
            ToolName = req.ToolName,
            Input = inputEl,
            Rules = _context.PermissionRules?.Invoke(),
            EffectiveMode = _info.Mode,
            StoredMode = _info.Mode,
            // Гард координатора — из контекста (как у эталона ClaudeSession.cs:1516):
            // SessionTeamImplement.CoordinatorNoCode поднимается фабрикой хода в контекст.
            CoordinatorNoCode = _context.CoordinatorNoCode,
            DataDir = _context.DataDir,
            RootPath = _context.RootPath,
            TaskExecution = _info.TaskExecution,
            AutomationRuleId = _info.AutomationRuleId,
            PersonaId = _info.PersonaId,
            AutoAllowTools = _info.AutoAllowTools,
        });
        if (verdict == HarnessPermissionVerdictKind.Deny)
            return ("deny", "Действие не разрешено политикой сессии");
        if (verdict == HarnessPermissionVerdictKind.Allow)
            return ("allow", "");

        // Ask: заявка в реестр (один ответ на ID; повторный ID — честный отказ, вторая
        // заявка не заводится: первая владеет карточкой — QwenReplyRace_ПовторныйId).
        var entry = _pendingControls.TryRegister(
            req.RequestId, attempt, attempt.TurnSeq, req.ToolName, req.ToolUseId);
        if (entry is null)
            return ("deny", "Повторный ID control-запроса: первая заявка владеет карточкой");

        await _onMessage(new PermissionRequestMessage(req.RequestId, req.ToolName, inputObj));

        var behavior = await QwenPendingControls.AwaitDecisionAsync(entry, _permissionWaitTimeout);
        if (behavior is null)
        {
            // Тайм-аут: пользователь не ответил — отказ и продолжаем (эталон :3557-3562).
            // null значит, что тайм-аут АТОМАРНО выиграл гонку с кликом (D-H3B BLOCKER 1:
            // погашение заявлено внутри AwaitDecisionAsync): проигравший клик получает
            // StaleAttempt, движку уходит этот deny. Вердикт выигравшего клика (allow)
            // приходит из того же AwaitDecisionAsync — согласие не подменяется отказом.
            _pendingControls.Abandon(entry);
            return ("deny", "Тайм-аут запроса разрешения — действие не согласовано");
        }
        if (behavior == "cancelled") return ("cancelled", "");
        // «Всегда разрешать» запоминается SessionManager'ом НА СЕССИИ (TurnProcessHost :935-944
        // до вызова сюда) — для CLI это обычный allow (эталон :3565-3567).
        return behavior == "allow" || behavior == "allow_always"
            ? ("allow", "")
            : ("deny", "Пользователь отклонил действие");
    }

    // ─── Запись control_response в stdin ───────────────────────────────────────────────────────

    // Wire-форма ответа (utils/controlProtocol.ts buildControlResponse + decodeCanUseToolResponse
    // controlStream.ts): {type:"control_response", response:{subtype, request_id, response}}.
    private async Task SendControlResponseAsync(QwenAttempt attempt, string requestId, object payload)
    {
        var line = JsonSerializer.Serialize(new
        {
            type = "control_response",
            response = new { subtype = "success", request_id = requestId, response = payload },
        });
        await WriteStdinLineAsync(attempt, line, $"control_response {requestId}");
    }

    // Отказ запроса (неподдерживаемый subtype, повторный ID): subtype=error — CLI роняет
    // ожидание начисто (controlStream.ts settle: reject), не висит до тайм-аута.
    private async Task SendControlErrorResponseAsync(QwenAttempt attempt, string requestId, string error)
    {
        var line = JsonSerializer.Serialize(new
        {
            type = "control_response",
            response = new { subtype = "error", request_id = requestId, error },
        });
        await WriteStdinLineAsync(attempt, line, $"control_response error {requestId}");
    }

    // Запись строки в stdin попытки под локом stdin. Сбой записи — ОТКАЗ БЕЗ ПОВТОРА
    // (QwenReplyRace): процесс мёртв/закрыт — ответ не переотправляется, только лог.
    // Release — в finally: без него первая же запись держала бы семафор навсегда, и каждая
    // следующая control-запись висела бы на WaitAsync (дефект пойман тестами H3B).
    private async Task WriteStdinLineAsync(QwenAttempt attempt, string line, string what)
    {
        await _stdinLock.WaitAsync();
        try
        {
            await attempt.Handle.Stdin.WriteLineAsync(line);
            await attempt.Handle.Stdin.FlushAsync();
        }
        catch (Exception ex) when (ex is IOException or InvalidOperationException or ObjectDisposedException)
        {
            Console.Error.WriteLine($"[QwenSession] {what} в stdin не записался (отказ без повтора): {ex.Message}");
        }
        finally { _stdinLock.Release(); }
    }

    // ─── Сборка запуска ───────────────────────────────────────────────────────────────────────

    // ProcessSpec хода: флаги потокового протокола (инвариант H3A — ровно в этом составе),
    // изолированные cwd/профиль, чистое окружение, маршрут через шлюз-заглушку.
    private QwenLaunchSpec BuildLaunchSpec(string model)
    {
        var gatewayBase = _context.LlmGatewayApiUrl!.TrimEnd('/');
        var args = new List<string>
        {
            // Инвариант запуска (постановка H3A): --input-format stream-json
            // --output-format stream-json --include-partial-messages.
            "--input-format", "stream-json",
            "--output-format", "stream-json",
            "--include-partial-messages",
            // Флаг эха --replay-user-messages НЕ передаётся: установленный CLI v0.29.10 его
            // отвергает («Unknown arguments: replay-user-messages, replayUserMessages»), а
            // корреляция result с ходом работает по событиям хода (TurnGotEvent): эхо — лишь
            // быстрый сигнал, а не условие приёма result (ShouldSkipResultAsPreEcho).
            "--model", model,
            // Системный промпт: слои композера в исходном порядке одной строкой-аргументом
            // (Args экранирует многострочный текст корректно — как у эталона :5466).
            "--append-system-prompt", _composedPrompt,
        };

        var env = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            // Изолированный профиль: HOME/USERPROFILE — корень профиля (os.homedir — ~/.qwen
            // и хостовый .env), а QWEN_HOME — каталог ~/.qwen профиля: установленный CLI
            // v0.29.10 читает settings.json прямо из QWEN_HOME (при QWEN_HOME=корень профиля
            // файл <корень>/.qwen/settings.json не находился).
            ["QWEN_HOME"] = Path.Combine(_profileRoot, ".qwen"),
            ["HOME"] = _profileRoot,
            ["USERPROFILE"] = _profileRoot,
            // Маршрут модели — только шлюз хода: placeholder-turnId подменяется реальным
            // перед стартом (подпись по заглушкам стабильна между ходами прогона).
            ["ANTHROPIC_BASE_URL"] = GatewayBaseUrl(gatewayBase, GatewayTurnPlaceholder),
            // Значение для envKey записи settings: константная заглушка (реальный токен едет
            // в заголовке X-Turn-Token settings-файла; шлюз читает именно его).
            ["ANTHROPIC_AUTH_TOKEN"] = GatewayAuthPlaceholder,
            // H6M (аудит исходящих соединений): телеметрия Qwen Code по умолчанию шлёт RUM
            // в Alibaba Cloud и тянет каталог моделей с models.dev — это незаявленный внешний
            // трафик пилота. Сырая трасса замера 14.12.2026 закоммичена:
            // docs/operations/harness-stand-lock/audits/h6m-20261214T061500Z-qwen-audit-defaults/
            // (connect на :443 к 104.21.51.36 и 161.117.125.37/216; 47.88.128.3 — та же семья
            // Alibaba Cloud, только проба выбора адреса источника на порт 0, не трафик).
            // Переменная побеждает настройки и выключает обновление каталога; privacy в
            // settings (BuildSettingsJson) выключает RUM. Без обоих движок не допускается.
            ["QWEN_CODE_MODELS_DEV_REFRESH"] = "off",
        };

        var settings = BuildSettingsJson(model, gatewayBase);
        var signature = ComputeSignature(args, env, settings);

        var spec = new ProcessSpec
        {
            FileName = CliCommand,
            Args = args,
            // Изолированный cwd сессии: хостовый путь — драйвер среды сам переведёт его
            // (IPathMapper), как у эталона (ProcessSpec.WorkingDirectory, Core :13-14).
            WorkingDirectory = _context.RootPath,
            Env = env,
            ClearEnv = BuildClearEnv(),
            // UTF-8 без BOM: BOM сломал бы первое сообщение в stdin (семантика эталона :5582).
            StdioEncoding = new UTF8Encoding(false),
            // Метка убиваемости (ProcessSpec.cs:35-37, DockerProcessRunner.cs:82-89,
            // run-turn.sh:16-18): УНИКАЛЬНА НА ПРОГОН (формат эталона _currentTurnId,
            // ClaudeSession.cs:3968). Идентификатор сессии — КОНСТАНТА: отставной Kill мёртвого
            // прогона (pid-файл /tmp/turns/<id>.pid) добил бы процесс-заместителя. В подпись
            // не входит: решение о реиспользовании живого прогона от метки не зависит.
            TurnId = Guid.NewGuid().ToString("N")[..12],
            SessionId = _info.Id,
            // Событие Exited — единственный надёжный сигнал смерти (P27 эталона).
            EnableRaisingEvents = true,
            Track = true,
        };
        return new QwenLaunchSpec(spec, settings, signature);
    }

    // Персистентный прогон: settings-запись маршрута (modelProviders → baseUrl шлюза,
    // envKey, кастомный заголовок X-Turn-Token) + выбор auth-типа и модели. Форма — по
    // документации тега v0.29.10 (docs/users/configuration/model-providers.md: modelProviders
    // + providerProtocol/built-in id + envKey → process.env[envKey]; generationConfig.
    // customHeaders — заголовки запроса). Живая проверка формы — на стенде (артефакт
    // @qwen-code/qwen-code@0.29.10 установлен с H6A — паспорт §2.1; прогон не выполнялся).
    private string BuildSettingsJson(string model, string gatewayBase)
    {
        // H6W: форма — JsonObject (не анонимный тип), потому что секции серий
        // (tools/mcpServers/agents) пишутся условно. ФОРМАТ и ПОРЯДОК базовых ключей
        // прежние (modelProviders → security → model → privacy): вне серии
        // (_harnessToolMode null) байты settings.json не меняются ни на один символ —
        // сторожит тест ВнеСерииQwen_SettingsБайтВБайтСПрежнейФормой в HarnessSeriesTests
        // (независимая пересборка прежней формы).
        var payload = new System.Text.Json.Nodes.JsonObject
        {
            ["modelProviders"] = new System.Text.Json.Nodes.JsonObject
            {
                ["anthropic"] = new System.Text.Json.Nodes.JsonArray
                {
                    new System.Text.Json.Nodes.JsonObject
                    {
                        ["id"] = model,
                        ["envKey"] = "ANTHROPIC_AUTH_TOKEN",
                        ["baseUrl"] = GatewayBaseUrl(gatewayBase, GatewayTurnPlaceholder),
                        ["generationConfig"] = new System.Text.Json.Nodes.JsonObject
                        {
                            ["customHeaders"] = new System.Text.Json.Nodes.JsonObject
                            {
                                [Gateway.TurnTokenEndpointFilter.HeaderName] = GatewayTokenPlaceholder,
                            },
                        },
                    },
                },
            },
            ["security"] = new System.Text.Json.Nodes.JsonObject
            {
                ["auth"] = new System.Text.Json.Nodes.JsonObject { ["selectedType"] = "anthropic" },
            },
            ["model"] = new System.Text.Json.Nodes.JsonObject { ["name"] = model },
            // H6M: без этого Qwen Code по умолчанию собирает usage statistics (RUM) и
            // обновляет каталог models.dev с внешних адресов. Пилот живёт на офлайн-стенде —
            // выключаем сбор (по документации тега это же останавливает и обновление каталога).
            ["privacy"] = new System.Text.Json.Nodes.JsonObject
            {
                ["usageStatisticsEnabled"] = false,
            },
        };

        // H6W: секции серий H6P — только при явном режиме (HarnessToolMode). Режим
        // НЕ расширяет права и НЕ меняет маршрут (инвариант H6W): tools — форма доставки
        // встроенных инструментов (отложенные схемы / ранние схемы, мост tool_search+
        // tool_call от ключа не зависит — settingsSchema.ts:3512), mcpServers — ЯВНЫЙ
        // список из HarnessSeriesMcp (те же контексты, что у продуктовых http-веток
        // эталона), agents — ограничение субагентов (crossSessionMessaging: false
        // гасит единственный ОСТАЛЬНЫЙ канал делегирования, send_message/peer discovery
        // settingsSchema.ts:4055; остаётся встроенный agent — изолированные субагенты
        // серии, CaseIsolation стенда, ровно два). Права: секции settings НЕ содержат
        // правил — ask-вердикты движок и так гасит внутренним конвейером
        // (sessionPermissionChannel.ts:110-111, QwenControlMatrix.PermissionCard).
        if (_harnessToolMode is not null)
        {
            var eager = _harnessToolMode == HarnessToolModes.QwenEager
                ? new System.Text.Json.Nodes.JsonArray(
                    HarnessToolModes.QwenEagerBuiltInTools
                        .Select(t => (System.Text.Json.Nodes.JsonNode?)
                            System.Text.Json.Nodes.JsonValue.Create(t))
                        .ToArray())
                // Явно пустой список откладывает ВСЕ не-исключённые built-in тулзы
                // (settingsSchema.ts:3512: "An explicitly empty list ([]) defers every
                // non-exempt eager-by-default tool") — серия tools.toolSearch.
                : new System.Text.Json.Nodes.JsonArray();
            payload["tools"] = new System.Text.Json.Nodes.JsonObject
            {
                // Явно, хотя дефолт тега и true (settingsSchema.ts:3313): инвариант H6W —
                // режим виден в конфиге, а не выводится из умолчания движка.
                ["toolSearch"] = new System.Text.Json.Nodes.JsonObject { ["enabled"] = true },
                ["eager"] = eager,
            };

            // Явные MCP-серии (mcp:notes, mcp:tasks, mcp:knowledge, crowd-снимок):
            // Kestrel-эндпоинты — streamable http → httpUrl (mcp-server-config.ts:116;
            // url :112 — sse-схема, для полных ссылок реестра). alwaysLoadTools: true —
            // тулзы поднимаются на старте, не за мостом (mcp-server-config.ts:157):
            // MCP-тулзы от tools.eager не зависят (settingsSchema.ts:3512), но ленивое
            // подключение спрятало бы их от модели в первом запросе серии.
            // Scope settings-файла — user (профиль QWEN_HOME): тег гейтит только
            // project/workspace-источники (.mcp.json и .qwen/settings.json cwd,
            // mcp-server-config.ts:11-19,44-46) — наш файл не gated, approval-gate
            // его серверы не держат.
            var servers = new System.Text.Json.Nodes.JsonObject();
            foreach (var s in HarnessSeriesMcp.Build(_context, _info.Id))
            {
                var entry = new System.Text.Json.Nodes.JsonObject
                {
                    [s.Transport == "sse" ? "url" : "httpUrl"] = s.Url,
                    ["alwaysLoadTools"] = true,
                };
                if (s.Headers.Count > 0)
                {
                    var headers = new System.Text.Json.Nodes.JsonObject();
                    foreach (var (name, value) in s.Headers) headers[name] = value;
                    entry["headers"] = headers;
                }
                servers[s.Key] = entry;
            }
            payload["mcpServers"] = servers;

            // Ограничение субагентов серий: cross-session-канал send_message закрыт
            // (settingsSchema.ts:4055: "Set to false to disable peer discovery and
            // messaging"); канал делегирования встроенного agent (изолированные субагенты
            // серии, ровно два: CaseIsolation стенда) остаётся.
            payload["agents"] = new System.Text.Json.Nodes.JsonObject
            {
                ["crossSessionMessaging"] = false,
            };
        }

        return payload.ToJsonString(new JsonSerializerOptions { WriteIndented = true });
    }

    private string WriteRunSettings(QwenLaunchSpec spec, string turnId, string token)
    {
        var dir = Path.Combine(_profileRoot, ".qwen");
        Directory.CreateDirectory(dir);
        var path = Path.Combine(dir, "settings.json");
        // Порядок подстановок ВАЖЕН: заглушка токена (43 нуля) содержит заглушку хода
        // (32 нуля) — сначала длинная, иначе в X-Turn-Token останется хвост «turn-1…000»
        // вместо реального токена (падение QwenStreamTests.Запуск_ФлагиПрофильСлоиПромпта…).
        var real = spec.SettingsJson
            .Replace(GatewayTokenPlaceholder, token)
            .Replace(GatewayTurnPlaceholder, turnId);
        File.WriteAllText(path, real);
        return path;
    }

    // Чистимое окружение: провайдерский набор эталона (ProviderEnvKeys — ANTHROPIC_*/CLAUDE_*,
    // маршруты и потолки повторов) + токен подписки + облачные ключи qwen/openai/gemini/google/
    // dashscope. Инвариант «ни облачного резерва»: унаследованный ключ мог бы увести CLI к
    // облачному провайдеру мимо шлюза. ClearEnv применяется ДО Env — явные значения побеждают.
    private static IReadOnlyList<string> BuildClearEnv() =>
        new List<string>(LlmProviderRegistry.ProviderEnvKeys)
        {
            "CLAUDE_CODE_OAUTH_TOKEN",
            "OPENAI_API_KEY",
            "OPENAI_BASE_URL",
            "GEMINI_API_KEY",
            "GOOGLE_API_KEY",
            "GOOGLE_GENAI_USE_VERTEXAI",
            "DASHSCOPE_API_KEY",
            "QWEN_MODEL", // модель задаётся явно (--model + settings), не наследуется
        }.Distinct().ToList();

    private static string GatewayBaseUrl(string gatewayBase, string turnId) =>
        $"{gatewayBase.TrimEnd('/')}/gw/t/{turnId}/llm";

    // Подпись запуска: аргументы + env (с заглушками) + settings — решение о повторном
    // использовании живого прогона (та же роль, что Signature у CliRun эталона).
    //
    // H6W (D15-H6W, minor вердикта C-H6W кандидат 3 — задокументированное последствие):
    // в серии settings содержат реальные сервисные JWT владельца (MCP-заголовки —
    // HarnessSeriesMcp.Build), и они входят в хеш. GetServiceToken перевыпускает токен
    // за сутки до истечения 7-суточного срока (McpEndpoint.cs:77-82, JwtService.cs:72) —
    // перевыпуск меняет подпись, и живой прогон получает ПЛАНОВЫЙ ПЕРЕЗАПУСК
    // (с --resume <nativeId>: история восстанавливается из process-level transcript
    // store, без потерь). Этот перезапуск — механизм доставки ротированных заголовков
    // тегу (settings читаются на старте процесса): нормализация подписи по идентификатору
    // токена заморозила бы СТАРЫЕ заголовки в тёплом прогоне (401 после истечения).
    // Подпись сама — SHA-256 в памяти: секрет не публикуется (JWT живёт только в per-run
    // файле изолированного профиля, удаляется при уборке).
    private static string ComputeSignature(List<string> args, Dictionary<string, string> env, string settings)
    {
        var sb = new StringBuilder();
        sb.Append(string.Join("\n", args));
        sb.Append('\u0000');
        foreach (var (k, v) in env.OrderBy(kv => kv.Key, StringComparer.Ordinal))
        {
            sb.Append(k).Append('=').Append(v).Append('\n');
        }
        sb.Append('\u0000');
        sb.Append(settings);
        return Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(sb.ToString())));
    }

    private Task SafeEmit(ServerMessage message)
    {
        try { return _onMessage(message); }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[QwenSession] OnMessage упал: {ex.Message}");
            return Task.CompletedTask;
        }
    }

    // Защитный отзыв жетона шлюза (D-H3A BLOCKER 6): падение End на откате/уборке не проглотит
    // основной итог хода — только лог (тот же приём гашения гонок, что у CleanupAsync).
    private void EndGatewaySafely(string turnId)
    {
        try { _gateway?.End(turnId); }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[QwenSession] Отзыв токена шлюза хода {turnId} упал: {ex.Message}");
        }
    }

    // Удаление per-run settings: файл с реальным токеном не остаётся на диске ни на одном
    // раннем выходе (провал запуска, откат по отмене). Сбой удаления — не фатальный, лог.
    private static void DeleteRunSettings(string? path)
    {
        if (path is null) return;
        try { if (File.Exists(path)) File.Delete(path); }
        catch (Exception ex) { Console.Error.WriteLine($"[QwenSession] Settings не удалились: {ex.Message}"); }
    }

    // Тестовый шов (D-H3A BLOCKER 5): наблюдение маркера прерывания — тест обязан подтвердить,
    // что новый ход уже сбросил его, ПРЕЖДУ чем старая финализация смерти дойдёт до чтения.
    internal bool InterruptedByUserMarker => _interruptedByUser;

    // Тестовый шов (D2-H3A BLOCKER C2): вызывается не более одного раза за ход — сразу
    // после публикации _attempt в RunTurnAsync и до повторной проверки отмены. Тест
    // подвешивает поток хода здесь, чтобы поставить Interrupt/Dispose внутрь окна
    // публикации. Прод-путь: null (вызов не выполняется).
    internal Action<QwenAttempt>? AfterPublishHook { get; set; }
}