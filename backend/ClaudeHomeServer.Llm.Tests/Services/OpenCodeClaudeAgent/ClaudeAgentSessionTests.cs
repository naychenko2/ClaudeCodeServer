using System.Collections.Concurrent;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Claude;
using ClaudeHomeServer.Services.Llm.Gateway;
using ClaudeHomeServer.Services.Llm.OpenCode;
using ClaudeHomeServer.Services.Llm.OpenCodeClaudeAgent;
using ClaudeHomeServer.Services.Turn;
using ClaudeHomeServer.Tests.Services.Gateway;
using FluentAssertions;
using Xunit;
// Контрольная плоскость H4B (двойник OpenCodeControlTests) — тот же сервер, что у H4B-тестов.
using FakeServer = ClaudeHomeServer.Tests.Services.OpenCodeControlTests.FakeOpenCodeControlServer;

namespace ClaudeHomeServer.Tests.Services.OpenCodeClaudeAgent;

// OC-ISO OC-2B · адаптер «opencode-claude-agent» (эпик 25d6beae, задача c22442db).
// Двойник шва — FakeSplitHostLauncher/FakeSplitHostSession (пары в памяти: потоки, счётчик
// запусков, управляемый выход) + контрольная плоскость H4B (двойник OpenCodeControlTests) +
// шлюз на GatewayTestKit. Покрывает: c1 (фабрика ничего не запускает, 0 ссылок на эталон/
// фолбэк в папке адаптера), c3 (ни одного секрета в окружении обоих контейнеров, токен
// хода в запросе к шву отсутствует), c4 (права: отказ/тайм-аут/отмена — ноль действий;
// «всегда» не наследуется; Admit — только доказанные возможности), c5/M2B (защёлка:
// один терминал, ноль повторов), конкурентность (два чата — две пары и два сокета;
// гонка ClaudeAgentRace: разрыв, поздний кадр и переподключение на барьерах — один
// терминал, сверка поколения отбрасывает смерть старой попытки).
[Collection(TestCollections.OpenCodePilot)]
public sealed class ClaudeAgentSessionTests : IAsyncLifetime
{
    // ─── Двойник шва ISplitHostLauncher (пары в памяти) ─────────────────────────────────────

    // Пара-двойник: потоки в памяти, выход управляется тестом (Kill/StopAsync). Два чата —
    // две пары и два сокета: у каждой сессии СВОИ экземпляры Stdin/Stdout/Stderr.
    internal sealed class FakeSplitHostSession(string sessionKey) : ISplitHostSession
    {
        private readonly TaskCompletionSource<int> _exit =
            new(TaskCreationOptions.RunContinuationsAsynchronously);

        public string SessionKey { get; } = sessionKey;
        public Stream Stdin { get; } = new MemoryStream();
        public Stream Stdout { get; } = new MemoryStream();
        public Stream Stderr { get; } = new MemoryStream();

        // Обрыв (смерть пары): WaitExitAsync разрешается кодом 137 — сторож смерти адаптера
        // гасит ход честной ошибкой (U12), не «успехом».
        public void Kill(string reason = "обрыв моста") => _exit.TrySetResult(137);

        public Task<int> WaitExitAsync(CancellationToken cancellationToken = default) => _exit.Task;

        // Факт намеренного гашения пары (StopAsync зовёт StopCoreAsync процесса — в т.ч.
        // при провале хвоста запуска): тесты утверждают «пара погашена — ноль сирот»
        // (RP-2B п.1). Смерть (Kill) — НЕ гашение, флаг не ставит.
        public volatile bool Stopped;

        public Task StopAsync(string reason, CancellationToken cancellationToken = default)
        {
            Stopped = true;
            _exit.TrySetResult(0);
            return Task.CompletedTask;
        }

        public ValueTask DisposeAsync()
        {
            _exit.TrySetResult(0);
            return ValueTask.CompletedTask;
        }
    }

    // Лаунчер-двойник: считает запуски, пишет запросы (содержимое проверяет c3), умеет
    // отказывать до запуска.
    internal sealed class FakeSplitHostLauncher : ISplitHostLauncher
    {
        public readonly List<SplitHostRequest> Requests = [];
        public readonly List<FakeSplitHostSession> Sessions = [];
        public int StartCount;
        public volatile SplitHostRefusedException? RefuseWith;
        public volatile Exception? ThrowWith;

        public Task<ISplitHostSession> StartAsync(SplitHostRequest request, CancellationToken cancellationToken = default)
        {
            Interlocked.Increment(ref StartCount);
            lock (Requests) Requests.Add(request);
            if (RefuseWith is not null) throw RefuseWith;
            if (ThrowWith is not null) throw ThrowWith;
            var session = new FakeSplitHostSession(request.SessionKey);
            lock (Sessions) Sessions.Add(session);
            return Task.FromResult<ISplitHostSession>(session);
        }
    }

    // ─── Инфраструктура тестов (шлюз на GatewayTestKit, контрольная плоскость H4B) ──────────

    private readonly string _tempBase =
        Path.Combine(Path.GetTempPath(), "oc-agent-" + Guid.NewGuid().ToString("N"));
    private readonly GatewayTestKit _kit = new();
    private readonly TurnTokenService _tokens = new(new TurnEventBus());
    private readonly List<FakeServer> _servers = [];
    private readonly List<ClaudeAgentSession> _sessions = [];

    public Task InitializeAsync()
    {
        Directory.CreateDirectory(_tempBase);
        return Task.CompletedTask;
    }

    public async Task DisposeAsync()
    {
        foreach (var session in _sessions)
            await session.DisposeAsync();
        foreach (var server in _servers) await server.DisposeAsync();
        _kit.Dispose();
        if (Directory.Exists(_tempBase)) Directory.Delete(_tempBase, recursive: true);
    }

    private ServerTurnGateway NewGateway()
    {
        _kit.Options.CurrentValue = new LlmGatewayOptions
        {
            Enabled = true, AllowSubscriptions = false, AnthropicBaseUrl = "https://anthropic.test",
        };
        return new ServerTurnGateway(_kit.Selector, _tokens, _kit.Options);
    }

    private LlmSessionContext Ctx(string root, Func<ServerMessage, Task> onMessage, string? ownerId = "owner-1") =>
        new(RootPath: root,
            OnMessage: onMessage,
            RawSystemPrompt: null,
            BuiltInSystemPrompt: ClaudeHomeServer.Services.ProjectManager.BuiltInSystemPrompt,
            PermissionRules: null,
            TasksMcp: null,
            OwnerId: ownerId);

    // intercept (шов теста гонки, блокер D-OC-2B-1): обработчик ПОСЛЕ записи в ленту —
    // может заморозить доставку конкретного сообщения (детерминированное окно «сторож в
    // уступе OnMessage»). Прод-путь не затрагивает: в проде intercept нет.
    private async Task<(ClaudeAgentSession session, FakeServer server,
            FakeSplitHostLauncher launcher, ConcurrentQueue<ServerMessage> messages)>
        CreateSessionAsync(string? model = "deepseek-v4-flash",
            IReadOnlyDictionary<string, string>? serverEnv = null,
            ISplitHostLauncher? launcher = null, string? chatId = null, FakeServer? server = null,
            Func<ServerMessage, Task>? intercept = null)
    {
        var splitLauncher = launcher as FakeSplitHostLauncher ?? new FakeSplitHostLauncher();
        // Двойник сервера: свой на сессию, либо ПОДКЛЮЧЁННЫЙ (два чата одного владельца
        // делят контрольную плоскость — у каждой чата своя родная сессия и свой ledger).
        if (server is null)
        {
            server = await FakeServer.StartAsync();
            _servers.Add(server);
        }
        var root = Path.Combine(_tempBase, "project-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        var messages = new ConcurrentQueue<ServerMessage>();
        var context = Ctx(root, m =>
        {
            messages.Enqueue(m);
            return intercept?.Invoke(m) ?? Task.CompletedTask;
        });
        var info = new Session
        {
            Id = chatId ?? Guid.NewGuid().ToString(),
            OwnerId = "owner-1",
            Model = model,
        };
        var session = new ClaudeAgentSession(info, context, splitLauncher, NewGateway(),
            server.BaseUrl, readyTimeout: TimeSpan.FromSeconds(20), serverEnv: serverEnv);
        _sessions.Add(session);
        return (session, server, splitLauncher, messages);
    }

    // Ход, доведённый до execution.started (ход активен): отправка + старт-событие.
    private static async Task<(Task turn, string sid)> StartTurnAsync(ClaudeAgentSession session,
        FakeServer server, int expectedPrompts, string text = "задача")
    {
        var turn = session.SendMessageAsync(text);
        await OpenCodeControlTests.WaitForQueueCountAsync(server.Prompts, expectedPrompts);
        var sid = OpenCodeControlTests.NativeId(server);
        server.RecordDurable(sid, OpenCodeContract.EvExecutionStarted, new { sessionID = sid });
        await OpenCodeControlTests.WaitUntilAsync(() => session.HasLiveTurn);
        return (turn, sid);
    }

    // ─── c1: фабрика ничего не запускает; в папке адаптера 0 ссылок на эталон/фолбэк ────────

    [Fact]
    public async Task ФабрикаНичегоНеЗапускает()
    {
        // (a) Исходники папки OpenCodeClaudeAgent/: 0 ссылок на эталонный адаптер,
        // фолбэк-обёртку и авто-резюм (карточка c1) — адаптер отдельный, не режим внутри
        // «opencode-v2» и не наследник эталона.
        var sourceDir = FindHarnessSourceDir();
        var forbidden = new[] { "ClaudeSession", "FallbackLlmSessionAdapter", "TurnAutoResume" };
        var files = Directory.EnumerateFiles(sourceDir, "*.cs").ToList();
        files.Should().NotBeEmpty("папка адаптера непустая");
        foreach (var file in files)
        {
            var text = File.ReadAllText(file);
            foreach (var token in forbidden)
                text.Should().NotContain(token,
                    $"файл {Path.GetFileName(file)}: ссылка на эталон/фолбэк/авто-резюм запрещена (c1)");
        }

        // (b) Реестр (механизм фабрики) возвращает адаптер КАК ЕСТЬ, создание — не запуск:
        // ноль пар, ноль обращений к API. Ключ в HarnessContract ещё не заведён (заявка
        // №1 OC-1D, проводка OC-2C) — реестр и есть точка регистрации четвёртого ключа.
        var splitLauncher = new FakeSplitHostLauncher();
        var server = await FakeServer.StartAsync();
        _servers.Add(server);
        ClaudeAgentSession? produced = null;
        var registry = new HarnessRegistry();
        registry.Register(ClaudeAgentHarness.Key, (s, c, _) =>
        {
            produced = new ClaudeAgentSession(s, c, splitLauncher, null, null);
            return produced;
        });
        registry.TryGet(ClaudeAgentHarness.Key, out var factory).Should().BeTrue(
            "четвёртый ключ зарегистрирован в реестре фабрики");

        var root = Path.Combine(_tempBase, "factory-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        var context = Ctx(root, _ => Task.CompletedTask);
        var info = new Session { Id = Guid.NewGuid().ToString(), OwnerId = "owner-1", Model = "m" };
        var adapter = factory(info, context,
            new HarnessRouteFacts(ClaudeAgentHarness.Key, null, "m", LlmCapabilitiesCatalog.Claude));

        // Адаптер — тот самый экземпляр (без обёртки и подмены эталоном).
        adapter.Should().BeSameAs(produced);
        adapter.Should().NotBeOfType<FallbackLlmSessionAdapter>();
        adapter.Should().NotBeOfType<ClaudeSession>();
        adapter.HarnessKey.Should().Be("opencode-claude-agent");
        adapter.ContractVersion.Should().Be("1");
        // Создание адаптера — 0 запусков: ни пары, ни обращений к API OpenCode.
        splitLauncher.StartCount.Should().Be(0, "создание адаптера не запускает пару (c1)");
        server.TotalRequests.Should().Be(0, "создание адаптера не адресует API OpenCode (c1)");
    }

    // Корень репозитория от bin тестовой сборки (стороны c1 сканируют исходники, а не dll).
    private static string FindHarnessSourceDir()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            var candidate = Path.Combine(dir.FullName,
                "backend", "ClaudeHomeServer.Llm", "OpenCodeClaudeAgent");
            if (Directory.Exists(candidate)) return candidate;
            dir = dir.Parent;
        }
        throw new InvalidOperationException(
            "Каталог исходников backend/ClaudeHomeServer.Llm/OpenCodeClaudeAgent не найден "
            + "от " + AppContext.BaseDirectory + " — сторож c1 не чем проверить.");
    }

    // Инвариант «ни один запуск не идёт мимо шва»: без шва ISplitHostLauncher — отказ
    // ДО запуска, ноль пар и ноль обращений к API (адресация не началась).
    [Fact]
    public async Task ЗапускМимоШва_ОтказДоЗапуска()
    {
        var server = await FakeServer.StartAsync();
        _servers.Add(server);
        var root = Path.Combine(_tempBase, "noseam-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        var info = new Session { Id = Guid.NewGuid().ToString(), OwnerId = "owner-1", Model = "deepseek-v4-flash" };
        var session = new ClaudeAgentSession(info, Ctx(root, _ => Task.CompletedTask),
            launcher: null, NewGateway(), server.BaseUrl);
        _sessions.Add(session);

        var ex = await Record.ExceptionAsync(() => session.StartAsync());

        ex.Should().BeOfType<ClaudeAgentLaunchRefusedException>();
        ex!.Message.Should().Contain("ISplitHostLauncher");
        server.TotalRequests.Should().Be(0, "отказ ДО отправки: API OpenCode не адресовался");
    }

    // Привязки: чужой движок — отказ до запуска; свой ключ с родным ID — «resume зона
    // OC-3A» (в OC-2B привязка не читается: молчаливой подмены контекста новой сессией нет).
    [Fact]
    public async Task ЧужаяПривязкаИResume_ОтказДоЗапуска()
    {
        var (session, server, launcher, _) = await CreateSessionAsync();
        // Чужой ключ движка в привязке — отказ ДО запуска пары.
        var foreign = new Session
        {
            Id = Guid.NewGuid().ToString(), OwnerId = "owner-1", Model = "deepseek-v4-flash",
            HarnessBinding = new SessionHarnessBinding
            {
                HarnessKey = HarnessContract.ClaudeCode, NativeSessionId = "ses-foreign",
            },
        };
        var foreignSession = new ClaudeAgentSession(foreign, Ctx(_tempBase, _ => Task.CompletedTask),
            launcher, NewGateway(), server.BaseUrl);
        _sessions.Add(foreignSession);

        var ex = await Record.ExceptionAsync(() => foreignSession.StartAsync());
        ex.Should().BeOfType<ClaudeAgentLaunchRefusedException>();
        ex!.Message.Should().Contain(HarnessContract.ClaudeCode);
        launcher.StartCount.Should().Be(0, "чужая привязка — отказ ДО запуска пары");

        // Свой ключ с родным ID: resume — OC-3A, здесь отказ (не создание новой сессии).
        var resume = new Session
        {
            Id = Guid.NewGuid().ToString(), OwnerId = "owner-1", Model = "deepseek-v4-flash",
            HarnessBinding = new SessionHarnessBinding
            {
                HarnessKey = ClaudeAgentHarness.Key, NativeSessionId = "ses-bound-1",
            },
        };
        var resumeSession = new ClaudeAgentSession(resume, Ctx(_tempBase, _ => Task.CompletedTask),
            launcher, NewGateway(), server.BaseUrl);
        _sessions.Add(resumeSession);

        var ex2 = await Record.ExceptionAsync(() => resumeSession.StartAsync());
        ex2.Should().BeOfType<ClaudeAgentLaunchRefusedException>();
        ex2!.Message.Should().Contain("OC-3A");
        launcher.StartCount.Should().Be(0);
        server.TotalRequests.Should().Be(0);
        await session.DisposeAsync();
    }

    // ─── c5/M2B: один терминал, ноль повторов (защёлка обрыва) ─────────────────────────────

    [Fact]
    public async Task ОдинТерминалНольПовторов()
    {
        var (session, server, launcher, messages) = await CreateSessionAsync();
        await session.StartAsync();
        await server.WaitForConnectionsAsync(1);
        var (turn, sid) = await StartTurnAsync(session, server, 1);

        // Обрыв пары (мост/docker exec/SSE гасит внутренний процесс): ход кончается
        // ERROR, не finished; исключение наружу не выходит.
        launcher.Sessions[0].Kill();
        var finished = await Task.WhenAny(turn, Task.Delay(TimeSpan.FromSeconds(5)));
        finished.Should().Be(turn, "смерть пары разрешает ожидатель терминала, а не висит вечно");
        // ExitedMessageEmitter после терминала — ждём его для подсчёта (порядок эмиссий:
        // сначала ErrorMessage+терминал, потом ExitedMessage в ленту).
        await OpenCodeControlTests.WaitUntilAsync(() => messages.Count(m => m is ExitedMessage) == 1);

        // Ровно ОДИН терминал: ErrorMessage «Ход прерван», без ResultMessage(success).
        messages.Count(m => m is ErrorMessage).Should().Be(1, "обрыв — честная ошибка, не «успех»");
        messages.Count(m => m is ResultMessage).Should().Be(0);
        messages.Count(m => m is ExitedMessage).Should().Be(1, "смерть видна ленте");

        // Автоматический повтор ЗАПРЕЩЁН (защёлка U12/M2B): повтор отклоняется СРАЗУ,
        // пара не перезапускается, до тега ничего не доходит.
        var retry = session.SendMessageAsync("повтор");
        var retryFinished = await Task.WhenAny(retry, Task.Delay(TimeSpan.FromSeconds(3)));
        retryFinished.Should().Be(retry, "с защёлкой повтор отклоняется сразу, без ожидания терминала");
        var ex = await Record.ExceptionAsync(() => retry);
        ex.Should().BeOfType<InvalidOperationException>();
        ex!.Message.Should().Contain("не повторяется");
        launcher.StartCount.Should().Be(1, "защёлка запрещает автоматический перезапуск пары");
        server.Prompts.Should().HaveCount(1, "повтор хода до тега не доходит");
        session.FaultLatched.Should().BeTrue();
    }

    // ─── Гонка: разрыв, поздний кадр и переподключение на барьерах — один терминал ─────────

    [Fact]
    public async Task ClaudeAgentRace()
    {
        var (session, server, launcher, messages) = await CreateSessionAsync();
        // Шов двойника: сторож смерти старой попытки ЗАмирает на барьере до сверки
        // поколения — детерминированное окно «смерть есть, сверки ещё не было».
        var reached = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        session.DeathWatchDelay = () => { reached.TrySetResult(); return release.Task; };

        await session.StartAsync();
        // Хвост сторожа ПЕРВОЙ попытки — событием (RP-2B п.12): ноль ExitedMessage в ленте
        // утверждается после завершения хвоста, а не окном Task.Delay.
        var watch1 = session.CurrentDeathWatch!;
        await server.WaitForConnectionsAsync(1);
        var (turn1, sid1) = await StartTurnAsync(session, server, 1, "первая");

        // Разрыв: пара первой попытки умирает — сторож встаёт на барьер (поколение 1).
        launcher.Sessions[0].Kill();
        await reached.Task;

        // Переподключение: явный новый запуск — попытка 2 (поколение 2); старый ход
        // первой попытки завершается честной ошибкой при перезапуске.
        await session.StartAsync();
        await server.WaitForConnectionsAsync(1);
        var (turn2, sid2) = await StartTurnAsync(session, server, 2, "вторая");
        sid2.Should().NotBe(sid1, "перезапуск создаёт НОВУЮ родную сессию движка");

        // Поздний кадр: снимаем барьер — смерть СТАРОЙ попытки просыпается уже после
        // переподключения. Сверка поколения обязана её отбросить: защёлка и терминал
        // новой попытки не трогаются, ExitedMessage старой — не в ленту новой.
        release.TrySetResult();
        server.RecordDurable(sid2, OpenCodeContract.EvExecutionSucceeded, new { sessionID = sid2 });
        var finished2 = await Task.WhenAny(turn2, Task.Delay(TimeSpan.FromSeconds(5)));
        finished2.Should().Be(turn2, "ход новой попытки доживает до терминала");

        // Старая попытка завершена (её ход оборвался ошибкой при перезапуске).
        var finished1 = await Task.WhenAny(turn1, Task.Delay(TimeSpan.FromSeconds(2)));
        finished1.Should().Be(turn1);

        // ОДИН терминал на новую попытку: успех — ResultMessage, без ErrorMessage/
        // ExitedMessage от смерти старой попытки (поздний кадр отбракован поколением).
        // Хвост сторожа первой попытки дожал до сверки поколения (RP-2B п.12): после
        // этого момента его эмиссии невозможны — утверждения детерминированы.
        await watch1.WaitAsync(TimeSpan.FromSeconds(5));
        messages.Count(m => m is ErrorMessage).Should().Be(1,
            "единственная ошибка — обрыв хода ПЕРВОЙ попытки при перезапуске");
        messages.Count(m => m is ResultMessage).Should().Be(1, "успех новой попытки — ровно один терминал");
        messages.Count(m => m is ExitedMessage).Should().Be(0,
            "смерть старой попытки отбракована сверкой поколения: лента новой попытки не тронута");
        session.FaultLatched.Should().BeFalse("защёлка новой попытки не срабатывает");

        // Две пары на две попытки одной сессии (ключ «владелец/сессия» между чатами
        // проверяется в ДваЧатаОдногоВладельца).
        launcher.StartCount.Should().Be(2);
        launcher.Sessions[0].Should().NotBeSameAs(launcher.Sessions[1], "две пары — два сокета");
        server.Prompts.Should().HaveCount(2);
    }

    // ─── D-OC-2B-1: поздняя смерть СТАРОЙ попытки — РЕАЛЬНЫЙ путь (без DeathWatchDelay) ─────
    //
    // Детерминированное окно строится швом ТЕСТА (intercept OnMessage), а не швом прода:
    // сторож смерти замораживается в реальном уступе своей эмиссии — Emit(ErrorMessage)
    // внутри OnProcessDiedAsync. К моменту заморозки сторож уже прошёл сверку поколения
    // и поставил защёлку (сверка+защёлка атомарны под локом _generationGate), а перезапуск
    // ещё не заявлен. Под исправлением: перезапуск потребляет поколение и сбрасывает
    // защёлку под тем же локом, а повторная сверка после уступа отбрасывает ExitedMessage
    // старой попытки. Под прежним порядком «сброс защёлки → инкремент» без повторной
    // сверки поздний ExitedMessage ложится в ленту НОВОЙ попытки уже после
    // SessionStartedMessage.
    [Fact]
    public async Task ПоздняяСмертьСтаройПопытки_НеТрогаетНовуюПопытку()
    {
        var reached = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var (session, server, launcher, messages) = await CreateSessionAsync(
            intercept: m =>
            {
                if (m is ErrorMessage)
                {
                    reached.TrySetResult();
                    return release.Task;
                }
                return Task.CompletedTask;
            });
        await session.StartAsync();
        // Хвост сторожа ПЕРВОЙ попытки — событием (RP-2B п.12): после его завершения
        // эмиссии хвоста невозможны, «ноль событий» детерминировано.
        var watch1 = session.CurrentDeathWatch!;
        await server.WaitForConnectionsAsync(1);
        var (turn1, sid1) = await StartTurnAsync(session, server, 1, "первая");

        // Обрыв пары: сторож просыпается сам (реальный путь), проходит сверку (поколение 1
        // ещё текущее — перезапуска ещё не было), ставит защёлку и замирает на эмиссии
        // ErrorMessage (уступ OnProcessDiedAsync — реальная точка заморозки).
        launcher.Sessions[0].Kill();
        var reachedWait = await Task.WhenAny(reached.Task, Task.Delay(TimeSpan.FromSeconds(5)));
        reachedWait.Should().Be(reached.Task,
            "сторож старого поколения доходит до эмиссии ErrorMessage (сверка и защёлка уже позади)");

        // Перезапуск при замороженном стороже: попытка 2 — инкремент поколения и сброс
        // защёлки заявляются одной точкой под локом сверки.
        await session.StartAsync();
        await server.WaitForConnectionsAsync(1);
        var (turn2, sid2) = await StartTurnAsync(session, server, 2, "вторая");
        sid2.Should().NotBe(sid1, "перезапуск создаёт НОВУЮ родную сессию движка");
        server.RecordDurable(sid2, OpenCodeContract.EvExecutionSucceeded, new { sessionID = sid2 });
        var finished2 = await Task.WhenAny(turn2, Task.Delay(TimeSpan.FromSeconds(5)));
        finished2.Should().Be(turn2, "ход новой попытки доживает до терминала");

        // Защёлка снята под локом: защёлка сторожа старой попытки (поставлена до заморозки)
        // не остаётся НОВОЙ попытке.
        session.FaultLatched.Should().BeFalse("защёлка новой попытки не тронута смертью старой");

        // Снимаем заморозку: поздний хвост просыпается уже ПОСЛЕ успешного запуска новой
        // попытки. Повторная сверка после уступа (поколение 2 ≠ 1) отбрасывает ExitedMessage
        // старой попытки — лента новой не тронута.
        release.TrySetResult();
        var finished1 = await Task.WhenAny(turn1, Task.Delay(TimeSpan.FromSeconds(5)));
        finished1.Should().Be(turn1, "старый ход разрешается терминалом (ErrorMessage обрыва)");
        // Хвост сторожа дожал до повторной сверки (поколение 2 ≠ 1 — ExitedMessage
        // отброшен) и завершился: эмиссии хвоста больше не будет (RP-2B п.12).
        await watch1.WaitAsync(TimeSpan.FromSeconds(5));

        messages.Count(m => m is ExitedMessage).Should().Be(0,
            "смерть старой попытки отбракована сверкой: ExitedMessage не доходит до ленты новой");
        messages.Count(m => m is ErrorMessage).Should().Be(1,
            "единственная ошибка — обрыв хода ПЕРВОЙ попытки смертью пары");
        messages.Count(m => m is ResultMessage).Should().Be(1,
            "успех новой попытки — ровно один терминал");
        messages.Count(m => m is SessionStartedMessage).Should().Be(2);
        session.FaultLatched.Should().BeFalse("поздний хвост не защёлкивает новую попытку");
    }

    // ─── RP-2B п.11: атомарность «сверка+защёлка под локом» — перезапуск не вклинится ───────
    // Сценарий мутации «убрать lock» (сверка+защёлка, WatchDeathAsync): шов теста
    // AfterGenerationCheck замораживает сторожа МЕЖДУ сверкой поколения и защёлкой —
    // под локом. Под исправлением перезапуск эту точку не вытесняет (ждёт тот же
    // _generationGate) и не завершается в окно наблюдения; без лока перезапуск проскакивает
    // (инкремент+запись защёлки сторожа ложится на НОВУЮ попытку — FaultLatched истинна).
    [Fact]
    public async Task АтомарностьСверкиИЗащёлки_ПерезапускНеВклинится()
    {
        var reached = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var (session, server, launcher, messages) = await CreateSessionAsync();
        session.AfterGenerationCheck = () =>
        {
            reached.TrySetResult();
            release.Task.Wait(TimeSpan.FromSeconds(10));
        };
        await session.StartAsync();
        await server.WaitForConnectionsAsync(1);
        var watch1 = session.CurrentDeathWatch!;

        // Смерть пары: сторож проходит сверку (поколение 1 ещё текущее — перезапуска
        // ещё не было) и замирает на шве — ВНУТРИ критической секции (лок захвачен).
        launcher.Sessions[0].Kill();
        var reachedWait = await Task.WhenAny(reached.Task, Task.Delay(TimeSpan.FromSeconds(5)));
        reachedWait.Should().Be(reached.Task,
            "сторож старого поколения дошёл до шва между сверкой и защёлкой");

        // Перезапуск при замороженном стороже: под исправлением он ждёт _generationGate
        // (критическая секция сторожа не отпущена) и НЕ завершается в окно наблюдения.
        // Под мутацией «убрать lock» перезапуск проскакивает — тест краснеет здесь.
        var startTask = session.StartAsync();
        var completed = await Task.WhenAny(startTask, Task.Delay(TimeSpan.FromSeconds(1)));
        completed.Should().NotBe(startTask,
            "перезапуск не вклинится в сверку+защёлку: ждёт тот же лок");

        // Отпускаем: сторож ставит защёлку и выходит из лока; перезапуск потребляет
        // поколение и сбрасывает защёлку — защёлка сторожа НЕ остаётся новой попытке.
        release.TrySetResult();
        await startTask.WaitAsync(TimeSpan.FromSeconds(10));
        await watch1.WaitAsync(TimeSpan.FromSeconds(10)); // хвост сторожа дожал до сверки

        session.FaultLatched.Should().BeFalse("перезапуск сбрасывает защёлку сторожа под тем же локом");
        launcher.StartCount.Should().Be(2, "перезапуск мёртвой пары — ровно один");
        messages.Count(m => m is SessionStartedMessage).Should().Be(2);
    }

    // ─── RP-2B п.1: сбой хвоста запуска при ЖИВОЙ паре — пара погашена (ноль сирот) ─────────
    // Доставка SessionStartedMessage и запуск ридера — в том же try, что и создание
    // родной сессии: throw из OnMessage не оставляет пару и токен хода живыми
    // (первая версия try покрывала только создание сессии).
    [Fact]
    public async Task СбойДоставкиSessionStarted_ПараПогашена()
    {
        var (session, _, launcher, _) = await CreateSessionAsync(
            intercept: m => m is SessionStartedMessage
                ? throw new InvalidOperationException("имитация сбоя доставки в ленту")
                : Task.CompletedTask);

        var ex = await Record.ExceptionAsync(() => session.StartAsync());

        ex.Should().BeOfType<InvalidOperationException>();
        ex!.Message.Should().Contain("имитация сбоя доставки");
        // Пара погашена: StopAsync пары вызван (отзыв токена хода + остановка) —
        // ноль сирот после сбоя хвоста запуска.
        launcher.Sessions.Should().HaveCount(1, "пара запускалась ровно один раз");
        launcher.Sessions[0].Stopped.Should().BeTrue(
            "сбой хвоста запуска при живой паре гасит пару (RP-2B п.1)");
    }

    // ─── RP-2B п.6: смерть пары при провале постановки — сигнал ОДИН, не противоречивый ─────
    // Постановка заморожена на двойнике (PromptGate), пара умирает: сторож ставит защёлку,
    // claim'ит терминал (ProcessDied — ход заармлен ArmRun) и эмитит ErrorMessage. Затем
    // заморозка снята: сервер отвечает 500 без записи, сверка находит 404. Под исправлением
    // ветка провала завершается ТИХО — терминал смерти единственный сигнал хода; throw
    // поверх терминала был бы вторым, противоречивым сигналом.
    [Fact]
    public async Task СмертьПарыПриПровалеПостановки_СигналОдин()
    {
        var (session, server, launcher, messages) = await CreateSessionAsync();
        await session.StartAsync();
        await server.WaitForConnectionsAsync(1);
        server.PromptFail = FakeServer.PromptFailMode.Fail500WithoutRecord;
        var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        server.PromptGate = gate;

        var send = session.SendMessageAsync("ход");
        await OpenCodeControlTests.WaitForQueueCountAsync(server.Prompts, 1); // POST дошёл, ответ заморожен

        // Смерть пары при замороженной постановке: сторож доживает полностью (защёлка +
        // терминал ProcessDied + ErrorMessage в ленте).
        launcher.Sessions[0].Kill();
        await OpenCodeControlTests.WaitUntilAsync(
            () => messages.Count(m => m is ExitedMessage) == 1); // ExitedMessage — после OnProcessDiedAsync

        // Снимаем заморозку: сервер отвечает 500 без записи → сверка 404 → ветка провала.
        gate.TrySetResult();
        var ex = await Record.ExceptionAsync(() => send.WaitAsync(TimeSpan.FromSeconds(5)));
        ex.Should().BeNull(
            "смерть уже честно завершила ход: throw поверх терминала — второй противоречивый сигнал (RP-2B п.6)");
        messages.Count(m => m is ErrorMessage).Should().Be(1, "ход оборван честной ошибкой");
        messages.Count(m => m is ResultMessage).Should().Be(0);
        server.Prompts.Should().HaveCount(1, "ноль повторов действия");
        session.FaultLatched.Should().BeTrue();
    }

    // ─── RP-2B п.9: параллельный StartAsync при мёртвой паре — адаптер сериализует сам ──────
    // Вызывающие (TurnProcessHost) сериализованы, но адаптер держит single-entry СЕБЯ:
    // без семафора два параллельных запуска при мёртвой паре прошли бы сверку HasDied
    // оба и создали бы ДВЕ пары — одна осталась бы сиротой. Цикл из 5 итераций: после
    // каждого kill — ровно один перезапуск при любом расписании потоков.
    [Fact]
    public async Task ПараллельныйСтартМёртвойПары_БезСирот()
    {
        var (session, server, launcher, messages) = await CreateSessionAsync();
        await session.StartAsync();
        await server.WaitForConnectionsAsync(1);

        for (var i = 1; i <= 5; i++)
        {
            launcher.Sessions.Last().Kill();
            // Смерть доведена до конца (защёлка + ExitedMessage) — перезапуск стартует
            // при заведомо мёртвой паре.
            await OpenCodeControlTests.WaitUntilAsync(() => session.FaultLatched);
            await OpenCodeControlTests.WaitUntilAsync(() => messages.Count(m => m is ExitedMessage) == i);
            var first = session.StartAsync();
            var second = session.StartAsync();
            await Task.WhenAll(first, second);
        }

        // 1 начальный запуск + 5 перезапусков: каждый перезапуск — РОВНО одна пара.
        // Без сериализации адаптера параллельные запуски прошли бы сверку HasDied оба:
        // StartCount вырос бы до 11, а половина пар осталась бы сиротами.
        launcher.StartCount.Should().Be(6, "каждый перезапуск создаёт ровно одну пару (single-entry StartAsync)");
        launcher.Sessions.Should().HaveCount(6);
        for (var i = 0; i < 5; i++)
            launcher.Sessions[i].Stopped.Should().BeTrue($"пара итерации {i + 1} погашена перезапуском");
        session.FaultLatched.Should().BeFalse("последний перезапуск сбросил защёлку");
        launcher.Sessions[5].Stopped.Should().BeFalse("текущая пара жива");
    }

    // ─── RP-2B п.7: suppressTasksExecute не игнорируется — маркер по ходу ────────────────────
    // Маркер пишется на постановке хода и сбрасывается в finally SendMessageAsync:
    // во время хода CurrentTurnSuppressTasksExecute отражает запрос вызывающего,
    // после хода — false (не «залипает» и не константа).
    [Fact]
    public async Task МаркерSuppressTasksExecute_ПишетсяПоХодуISбрасывается()
    {
        var (session, server, _, _) = await CreateSessionAsync();
        await session.StartAsync();
        await server.WaitForConnectionsAsync(1);
        var sid = OpenCodeControlTests.NativeId(server);

        // Ход с suppressTasksExecute=true: маркер жив до терминала хода.
        var turn = session.SendMessageAsync("подавленный ход", suppressTasksExecute: true);
        await OpenCodeControlTests.WaitForQueueCountAsync(server.Prompts, 1);
        session.CurrentTurnSuppressTasksExecute.Should().BeTrue(
            "параметр не игнорируется: маркер пишется на ход (RP-2B п.7)");
        server.RecordDurable(sid, OpenCodeContract.EvExecutionStarted, new { sessionID = sid });
        await OpenCodeControlTests.WaitUntilAsync(() => session.HasLiveTurn);
        session.CurrentTurnSuppressTasksExecute.Should().BeTrue();
        server.RecordDurable(sid, OpenCodeContract.EvExecutionSucceeded, new { sessionID = sid });
        await turn;
        session.CurrentTurnSuppressTasksExecute.Should().BeFalse("сброс в finally хода");

        // Ход без флага: маркер false всё время хода (не «залип» с предыдущего).
        var turn2 = session.SendMessageAsync("чистый ход");
        await OpenCodeControlTests.WaitForQueueCountAsync(server.Prompts, 2);
        session.CurrentTurnSuppressTasksExecute.Should().BeFalse();
        server.RecordDurable(sid, OpenCodeContract.EvExecutionStarted, new { sessionID = sid });
        await OpenCodeControlTests.WaitUntilAsync(() => session.HasLiveTurn);
        server.RecordDurable(sid, OpenCodeContract.EvExecutionSucceeded, new { sessionID = sid });
        await turn2;
        session.CurrentTurnSuppressTasksExecute.Should().BeFalse();
    }

    // ─── D-OC-2B-2: смена модели — разбор с провайдером пары (claude-agent), не ccs-gw ──────

    [Fact]
    public async Task СменаМодели_ОбаВхода_УходятПодПровайдеромПары()
    {
        var (session, server, _, _) = await CreateSessionAsync();
        await session.StartAsync();
        await server.WaitForConnectionsAsync(1);
        var sid = OpenCodeControlTests.NativeId(server);

        // Вход 1: голая модель — разбирается с провайдером пары (сессия создана с
        // providerID «claude-agent»): POST /session/{id}/model с providerID=claude-agent.
        // Под прежним ParseModelRef (H4B, зашит на ccs-gw) запрос уходил к провайдеру,
        // которого у сервера этой пары нет — тихий провал (блокер D-OC-2B-2).
        session.TrySetModelLive("qwen3-max").Should().BeTrue("отправка принята");
        await OpenCodeControlTests.WaitForQueueCountAsync(server.ModelSwitches, 1);
        var (sid1, model1, provider1) = server.ModelSwitches.Single();
        sid1.Should().Be(sid);
        model1.Should().Be("qwen3-max");
        provider1.Should().Be(ClaudeAgentHarness.ProviderKey,
            "провайдер сессии пары — claude-agent, а не ccs-gw контрольной плоскости H4B");

        // Вход 2: «claude-agent/<модель>» — свой префикс снимается, id уходит как есть
        // (под прежним ParseModelRef этот вход отбивался как «чужой провайдер»).
        session.TrySetModelLive("claude-agent/deepseek-v4-flash").Should().BeTrue();
        await OpenCodeControlTests.WaitForQueueCountAsync(server.ModelSwitches, 2);
        var (_, model2, provider2) = server.ModelSwitches.Last();
        model2.Should().Be("deepseek-v4-flash");
        provider2.Should().Be(ClaudeAgentHarness.ProviderKey);

        // Чужой провайдер и битые входы — явный отказ ДО отправки: ноль POST к тегу.
        session.TrySetModelLive("anthropic/claude-sonnet").Should().BeFalse("чужой провайдер");
        session.TrySetModelLive("ccs-gw/qwen3-max").Should().BeFalse("ccs-gw — не провайдер этой пары");
        session.TrySetModelLive("claude-agent/").Should().BeFalse("пустой id модели");
        session.TrySetModelLive("   ").Should().BeFalse("пустая модель");
        // Ноль запросов — каузально, не окном времени (RP-2B п.12): все асинхронные
        // отправители ЗАВЕРШЕНЫ — оба штатных POST встречены счётчиком очереди
        // (WaitForQueueCountAsync), после записи каждый путь больше ничего не отправляет;
        // отклонённые входы отбиваются синхронно в ParsePairModelRef ДО Task.Run —
        // фоновых отправителей у отказов нет вовсе, счётчик стабилен.
        server.ModelSwitches.Should().HaveCount(2, "отклонённые модели — ноль POST к тегу");
    }

    // ─── Конкурентность: два чата одного владельца — две пары и два сокета ─────────────────

    [Fact]
    public async Task ДваЧатаОдногоВладельца_ДвеПарыДваСокета()
    {
        var server = await FakeServer.StartAsync();
        _servers.Add(server);
        var launcher = new FakeSplitHostLauncher();
        var chatA = Guid.NewGuid().ToString();
        var chatB = Guid.NewGuid().ToString();
        var (sessionA, _, _, messagesA) = await CreateSessionAsync(launcher: launcher, chatId: chatA, server: server);
        var (sessionB, _, _, messagesB) = await CreateSessionAsync(launcher: launcher, chatId: chatB, server: server);

        await sessionA.StartAsync();
        await sessionB.StartAsync();
        await server.WaitForConnectionsAsync(2);

        // Две пары: два запуска, два ключа «владелец/сессия», два РАЗНЫХ сокета.
        launcher.StartCount.Should().Be(2);
        launcher.Sessions[0].SessionKey.Should().Be($"owner-1/{chatA}");
        launcher.Sessions[1].SessionKey.Should().Be($"owner-1/{chatB}");
        launcher.Sessions[0].SessionKey.Should().NotBe(launcher.Sessions[1].SessionKey);
        ReferenceEquals(launcher.Sessions[0].Stdin, launcher.Sessions[1].Stdin).Should().BeFalse(
            "два чата — два сокета: потоки пары не общие");
        ReferenceEquals(launcher.Sessions[0].Stdout, launcher.Sessions[1].Stdout).Should().BeFalse();

        // Оба хода идут одновременно: постановки раздельны; ходы активны (execution.started —
        // карточки прав живут только при активном ходе, фильтр поколения OpenCodeEvents).
        var turnA = sessionA.SendMessageAsync("чат-A");
        var turnB = sessionB.SendMessageAsync("чат-B");
        await OpenCodeControlTests.WaitForQueueCountAsync(server.Prompts, 2);
        string sidA, sidB;
        lock (server.CreatedSessionIds)
        {
            server.CreatedSessionIds.Count.Should().Be(2, "родные сессии раздельны");
            sidA = server.CreatedSessionIds[0];
            sidB = server.CreatedSessionIds[1];
        }
        server.RecordDurable(sidA, OpenCodeContract.EvExecutionStarted, new { sessionID = sidA });
        server.RecordDurable(sidB, OpenCodeContract.EvExecutionStarted, new { sessionID = sidB });
        await OpenCodeControlTests.WaitUntilAsync(() => sessionA.HasLiveTurn && sessionB.HasLiveTurn);

        // Ответ на разрешение — по «чат, ход, попытка, requestId»: карточка чата A
        // отвечает чат A; чат B карточку не держит — ноль действий.
        server.AskPermission(sidA, "req-1", "edit", ["file:/work/a.txt"]);
        await OpenCodeControlTests.WaitUntilAsync(() => sessionA.IsPermissionPending("req-1"));
        sessionB.IsPermissionPending("req-1").Should().BeFalse(
            "область решается по payload (sessionID): чужая карточка в ledger чата B не садится");

        sessionA.RespondPermission("req-1", "allow");
        await OpenCodeControlTests.WaitForQueueCountAsync(server.PermissionReplies, 1);
        server.PermissionReplies.Should().Contain((sidA, "req-1", "once"));

        sessionB.RespondPermission("req-1", "allow");
        await Task.Delay(200);
        server.PermissionReplies.Should().HaveCount(1,
            "чат B на чужую карточку — ноль действий (ledger её не держит)");

        // Ходы доводим до терминалов штатно (успех) — без висящих ожидателей.
        server.RecordDurable(sidA, OpenCodeContract.EvExecutionSucceeded, new { sessionID = sidA });
        server.RecordDurable(sidB, OpenCodeContract.EvExecutionSucceeded, new { sessionID = sidB });
        await Task.WhenAll(turnA, turnB);
        messagesA.Count(m => m is ErrorMessage).Should().Be(0);
        messagesB.Count(m => m is ErrorMessage).Should().Be(0);
    }

    // ─── c3: ни одного секрета в env обоих контейнеров; токен хода — не в запросе к шву ────

    [Fact]
    public async Task НиОдногоСекретаВEnvОбоихКонтейнеров()
    {
        // Стенд-токены (распознаваемый префикс stand-) под запрещёнными ключами — в
        // унаследованном окружении, которое «принесла» проводка.
        const string standAuth = "stand-anthropic-auth-VALUE-1";
        const string standApiKey = "stand-anthropic-api-VALUE-2";
        const string standOauth = "stand-oauth-VALUE-3";
        const string standModel = "stand-model-substitution-VALUE-4";
        var (session, _, launcher, _) = await CreateSessionAsync(serverEnv:
            new Dictionary<string, string>
            {
                ["ANTHROPIC_AUTH_TOKEN"] = standAuth,
                ["ANTHROPIC_API_KEY"] = standApiKey,
                ["CLAUDE_CODE_OAUTH_TOKEN"] = standOauth,
                ["ANTHROPIC_MODEL"] = standModel,
                ["NODE_OPTIONS"] = "--require /stand/injected.js",
                ["HTTPS_PROXY"] = "http://stand-proxy:3128",
            });
        await session.StartAsync();

        var secrets = new[] { standAuth, standApiKey, standOauth, standModel };

        // ВНУТРЕННИЙ контейнер: запрос к шву (argv + окружение + файлы).
        launcher.Requests.Should().HaveCount(1);
        var request = launcher.Requests[0];
        var serialized = JsonSerializer.Serialize(request);
        foreach (var secret in secrets)
            serialized.Should().NotContain(secret, "секрет не доезжает до внутреннего Claude (c3)");
        var launch = request.Launch;
        foreach (var key in new[]
                 {
                     "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN",
                     "ANTHROPIC_MODEL", "NODE_OPTIONS", "HTTPS_PROXY",
                 })
        {
            launch.ServerEnv.ContainsKey(key).Should().BeFalse($"ключ {key} вне allow-list (c3/У2)");
            serialized.Should().NotContain(key);
        }
        // Окружение собрано С нуля по allow-list: только разрешённые ключи, профиль —
        // единственный абсолютный контейнерный путь.
        launch.ServerEnv.Keys.Should()
            .OnlyContain(k => SplitLaunchPolicy.AllowedEnvKeys.Contains(k));
        launch.ServerEnv[SplitLaunchPolicy.ConfigDirKey]
            .Should().Be(SplitMountPolicy.ProfileContainerPath);
        // Запрещённых флагов в argv нет (У1): настройки не доставляются через argv.
        foreach (var flag in SplitLaunchPolicy.ForbiddenFlags)
            launch.Args.Should().NotContain(a => a.StartsWith(flag, StringComparison.Ordinal));
        // --session-id — канонический UUID (форма ключа сессии/argv сверена политикой).
        var sessionIdArg = launch.Args.First(a => a.StartsWith("--session-id=", StringComparison.Ordinal));
        Guid.TryParseExact(sessionIdArg["--session-id=".Length..], "D", out var parsedId).Should().BeTrue();
        parsedId.Should().NotBe(Guid.Empty);

        // Токен хода ВЫДАН (живёт жизнь пары), но в запросе к шву ОТСУТСТВУЕТ (c3).
        var turnToken = session.IssuedTurnToken;
        turnToken.Should().NotBeNull("токен хода ServerTurnGateway.Start выдан на жизнь пары");
        serialized.Should().NotContain(turnToken!, "токен хода не кладётся в запрос к шву (c3)");

        // НАРУЖНЫЙ контейнер: конфиг и окружение, которые пишет сервер.
        var outerEnv = ClaudeAgentProcess.BuildOuterEnv();
        outerEnv["OPENCODE_CLAUDE_PATH"].Should().Be(SplitMountPolicy.StubContainerPath,
            "OPENCODE_CLAUDE_PATH — на заглушку пары (/opt/launch)");
        outerEnv.Keys.Should().OnlyContain(k => k == "OPENCODE_CLAUDE_PATH",
            "окружение наружной стороны фиксировано и секретов не несёт");
        var config = ClaudeAgentProcess.BuildClaudeAgentConfigJson("deepseek-v4-flash");
        config.Should().Contain(ClaudeAgentHarness.ProviderKey, "провайдер конфига — claude-agent");
        config.Should().NotContain("\"settings\"", "секция settings.* отсутствует (У1)");
        foreach (var secret in secrets)
            config.Should().NotContain(secret, "секрет не живёт в конфиге (c3)");
        config.Should().NotContain(turnToken!, "токен хода не живёт в конфиге (c3)");
    }

    // ─── c4: права — отказ/тайм-аут/отмена карточки: ноль действий ─────────────────────────

    [Fact]
    public async Task ОтказТаймАутОтмена_НольДействий()
    {
        var (session, server, _, _) = await CreateSessionAsync();
        await session.StartAsync();
        await server.WaitForConnectionsAsync(1);
        var (turn, sid) = await StartTurnAsync(session, server, 1);

        // Тайм-аут/отмена движком ВНЕ ответа CCS: карточка урегулирована — ledger снят.
        server.AskPermission(sid, "req-timeout", "edit", ["file:/work/a.txt"]);
        await OpenCodeControlTests.WaitUntilAsync(() => session.IsPermissionPending("req-timeout"));
        server.SettlePermissionExternally(sid, "req-timeout", "reject");
        await OpenCodeControlTests.WaitUntilAsync(() => !session.IsPermissionPending("req-timeout"));

        // Поздний ответ на урегулированную карточку — НОЛЬ действий (ни POST, ни счёта).
        session.RespondPermission("req-timeout", "allow");
        await Task.Delay(200);
        server.PermissionReplyRequests.Should().Be(0, "урегулированная карточка не получает POST (ноль действий)");
        server.PermissionReplies.Should().BeEmpty();

        // Незнакомый requestId — та же семантика: ноль действий, явный лог вместо отправки.
        session.RespondPermission("req-unknown", "deny");
        await Task.Delay(200);
        server.PermissionReplyRequests.Should().Be(0);
        server.PermissionReplies.Should().BeEmpty();

        server.RecordDurable(sid, OpenCodeContract.EvExecutionSucceeded, new { sessionID = sid });
        await turn;
    }

    // ─── c4: «всегда» не наследуется; карточка чужой (субагентской) сессии — ноль ──────────

    [Fact]
    public async Task СубагентНеНаследуетAlways()
    {
        var (session, server, _, _) = await CreateSessionAsync();
        await session.StartAsync();
        await server.WaitForConnectionsAsync(1);
        var (turn, sid) = await StartTurnAsync(session, server, 1);

        // allow_always → в тег уходит ОДНОВРЕМЕННОЕ разрешение (once): бессрочное
        // помнит CCS, субагент/повтор не наследуют «всегда» (карточка c4).
        server.AskPermission(sid, "req-always", "edit", ["file:/work/a.txt"]);
        await OpenCodeControlTests.WaitUntilAsync(() => session.IsPermissionPending("req-always"));
        session.RespondPermission("req-always", "allow_always");
        await OpenCodeControlTests.WaitForQueueCountAsync(server.PermissionReplies, 1);
        server.PermissionReplies.Should().Contain((sid, "req-always", "once"),
            "«всегда» не доезжает до тега: однократность (c4)");

        // Запрос прав от ЧУЖИМ sessionID (субагентская карточка): в ledger не садится,
        // ответ по ней — ноль действий.
        server.AskPermission(sid, "req-child", "edit", ["file:/work/b.txt"], sessionIdOverride: "ses-child-000");
        await Task.Delay(300); // окно доставки кадра: фильтр области обязан его отбраковать
        session.IsPermissionPending("req-child").Should().BeFalse(
            "область решается по payload: чужой sessionID — не наша карточка");
        session.RespondPermission("req-child", "allow_always");
        await Task.Delay(200);
        server.PermissionReplyRequests.Should().Be(1,
            "единственный ответ — по своей карточке; субагентская карточка — ноль действий");

        server.RecordDurable(sid, OpenCodeContract.EvExecutionSucceeded, new { sessionID = sid });
        await turn;
    }

    // ─── c4: Admit — только доказанные возможности (пересечение маршрут ∩ адаптер) ─────────

    [Fact]
    public void Admit_ТолькоДоказанныеВозможности()
    {
        var root = Path.Combine(_tempBase, "admit-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        var session = new ClaudeAgentSession(
            new Session { Id = Guid.NewGuid().ToString(), OwnerId = "owner-1", Model = "deepseek-v4-flash" },
            Ctx(root, _ => Task.CompletedTask));
        _sessions.Add(session);

        var admitted = LlmCapabilitiesAdmission.Admit(LlmCapabilitiesCatalog.Claude, session.Capabilities);

        admitted.HarnessKey.Should().Be("opencode-claude-agent", "ключ хода — из адаптера");
        // Доказано (контрольная плоскость H4B, переиспользуемая как есть):
        admitted.SupportsCompact.Should().BeTrue();
        admitted.SupportsMidTurnInput.Should().BeTrue();
        // Не доказано — гасится пересечением (одного false из адаптера достаточно):
        admitted.SupportsPlanMode.Should().BeFalse();
        admitted.SupportsAgents.Should().BeFalse();
        admitted.SupportsEffort.Should().BeFalse();
        admitted.SupportsPermissionModes.Should().BeFalse();
        admitted.SupportsImages.Should().BeFalse();
        admitted.SupportsMcp.Should().BeFalse();

        // Маршрут, требующий план-режима, с этим адаптером не допускается (отказ до запуска).
        var routeWithPlan = LlmCapabilitiesCatalog.Claude with { SupportsPlanMode = true };
        LlmCapabilitiesAdmission.Admit(routeWithPlan, session.Capabilities)
            .SupportsPlanMode.Should().BeFalse();
    }
}