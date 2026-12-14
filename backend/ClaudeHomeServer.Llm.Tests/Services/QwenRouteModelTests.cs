using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text.Json;
using System.Threading.Channels;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Gateway;
using ClaudeHomeServer.Services.Llm.Qwen;
using ClaudeHomeServer.Services.Turn;
using ClaudeHomeServer.Tests.Services.Gateway;
using FluentAssertions;
using Xunit;

namespace ClaudeHomeServer.Tests.Services;

// D-H5B-2 (ремонт блокера C-H5B-1, вердикт d097474f): МОДЕЛЬ МАРШРУТА для Qwen.
// Контракт HarnessRouteFacts (LlmSessionAdapterFactory.cs:22-30) обещает адаптеру
// ЭФФЕКТИВНУЮ модель (резолв назначения владельца хода), но прод-фабрика реестра
// аргумент route игнорировала, а RunTurnAsync брал «turnModelOverride ?? _info.Model»:
// у чата с моделью из назначения (Session.Model=null) ход падал в «Модель не задана»,
// хотя маршрут её имел (opencode получает resolvedModel: route.Model — асимметрия).
// Ремонт — два звена, каждое проверяется отдельно:
//  1. прод-фабрика (LlmSubsystem.CreateQwenPilot — тело прод-регистрации реестра)
//     передаёт route.Model в адаптер (EffectiveRouteModel — тестовый шов);
//  2. ход использует поданную модель как свою: --model в спецификации запуска, model
//     в settings маршрута и жетон шлюза — при Session.Model=null.
// Двойники процесса/шлюза — зеркало QwenStreamTests (тег v0.29.10, синтетическая трасса:
// реальный CLI не запускался).
public class QwenRouteModelTests
{
    // stdout-двойник: неограниченный канал строк (зеркало QwenStreamTests.FakeStdout).
    private sealed class FakeStdout : TextReader
    {
        private readonly Channel<string> _ch = Channel.CreateUnbounded<string>();

        public void Feed(params string[] lines)
        {
            foreach (var line in lines) _ch.Writer.TryWrite(line);
        }

        public void Close() => _ch.Writer.TryComplete();

        public override ValueTask<string?> ReadLineAsync(CancellationToken cancellationToken) =>
            ReadLineCoreAsync(cancellationToken);

        private async ValueTask<string?> ReadLineCoreAsync(CancellationToken ct)
        {
            try { return await _ch.Reader.ReadAsync(ct); }
            catch (ChannelClosedException) { return null; } // EOF: поток закрыт
        }

        public override int Read() => throw new NotSupportedException();
        public override int Read(char[] buffer, int index, int count) => throw new NotSupportedException();
    }

    // Хендл процесса-двойника: stdin — StringWriter, смерть — явный Die.
    private sealed class FakeQwenHandle : IQwenProcessHandle
    {
        private event Action<int?>? ExitedInternal;

        public FakeStdout Out { get; } = new();
        public StringWriter In { get; } = new();

        public TextReader Stdout => Out;
        public TextWriter Stdin => In;
        public bool HasExited { get; private set; }
        public int? ExitCode { get; private set; }
        public string? StderrTail => null;
        public int KillTreeCalls { get; private set; }
        public int DisposeCalls { get; private set; }

        public event Action<int?>? Exited
        {
            add => ExitedInternal += value;
            remove => ExitedInternal -= value;
        }

        public void KillTree() => KillTreeCalls++;
        public void DisposeHandle() => DisposeCalls++;

        public void Die(int? code = 0)
        {
            if (HasExited) return;
            HasExited = true;
            ExitCode = code;
            ExitedInternal?.Invoke(code);
        }

        public string StdinText => In.ToString();
    }

    // Спан-двойник: пишет спецификации запусков и заводит хендлы для покадрового проигрывания.
    private sealed class FakeSpawner : IQwenProcessSpawner
    {
        public readonly List<ProcessSpec> Started = [];
        public readonly List<FakeQwenHandle> Handles = [];

        public IQwenProcessHandle Start(ProcessSpec spec)
        {
            var handle = new FakeQwenHandle();
            lock (Started) { Started.Add(spec); Handles.Add(handle); }
            return handle;
        }
    }

    // Шлюз-двойник: жетоны turn-N/tok-N + записи моделей, с которыми звался Start
    // (модель жетона — та же эффективная модель маршрута, что уходит в --model).
    private sealed class FakeGateway : IQwenTurnGateway
    {
        public readonly List<string?> StartedModels = [];
        public int StartCount;

        public QwenGatewayGrant Start(string ownerId, string sessionId, string? model)
        {
            var n = ++StartCount;
            lock (StartedModels) StartedModels.Add(model);
            return new QwenGatewayGrant($"turn-{n}", $"tok-{n}", null);
        }

        public void End(string turnId) { }
        public bool IsAlive(string turnId, string token) => true;
        public (string? Provider, string? Model)? CurrentRoute(string turnId) => ("local-gw", "route-model-k3");
    }

    // ─── Хелперы (зеркало QwenStreamTests) ───────────────────────────────────────────────────

    private static LlmSessionContext Ctx(string root, Func<ServerMessage, Task> onMessage,
        string? gatewayUrl = "http://127.0.0.1:9", string? ownerId = "owner-route") =>
        new(RootPath: root,
            OnMessage: onMessage,
            RawSystemPrompt: "СЛОЙ-ПЕРСОНЫ",
            BuiltInSystemPrompt: "СЛОЙ-БИЛТ-ИН",
            PermissionRules: null,
            TasksMcp: null)
        { OwnerId = ownerId, LlmGatewayApiUrl = gatewayUrl };

    private static string NewTempDir(string prefix)
    {
        var dir = Path.Combine(Path.GetTempPath(), prefix + "_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        return dir;
    }

    private static async Task WaitUntilAsync(Func<bool> condition, int timeoutMs = 3000)
    {
        var sw = Stopwatch.StartNew();
        while (!condition())
        {
            if (sw.ElapsedMilliseconds > timeoutMs)
                throw new TimeoutException($"Условие не наступило за {timeoutMs} мс");
            await Task.Delay(10);
        }
    }

    // Кадры wire-протокола тега v0.29.10 (синтетическая трасса — зеркало QwenStreamTests).
    private static string InitLine(string sessionId = "native-route-1") => JsonSerializer.Serialize(new
    {
        type = "system",
        subtype = "init",
        session_id = sessionId,
        model = "route-model-k3",
        cwd = "/work",
        permissionMode = "default",
        tools = Array.Empty<object>(),
        mcp_servers = Array.Empty<object>(),
        protocol_version = "1",
    });

    private static string ReplayLine(string uuid = "cmd-uuid-route", string sessionId = "native-route-1") =>
        JsonSerializer.Serialize(new
        {
            type = "user",
            message = new { role = "user", content = new[] { new { type = "text", text = "привет" } } },
            session_id = sessionId,
            uuid,
            isReplay = true,
        });

    private static string ResultLine(string subtype = "success", string result = "готово") =>
        JsonSerializer.Serialize(new
        {
            type = "result",
            subtype,
            is_error = false,
            duration_ms = 120,
            duration_api_ms = 90,
            num_turns = 1,
            result,
            usage = new { input_tokens = 1200, output_tokens = 40, cache_read_input_tokens = 0, cache_creation_input_tokens = 0 },
            total_cost_usd = 0.0,
        });

    // ─── Звено 1: прод-фабрика передаёт эффективную модель маршрута ─────────────────────────

    [Fact]
    public async Task ЧатСМодельюНазначенияВладельца_ПодФлагом_СтартуетНаМоделиМаршрута()
    {
        // Трасса блокера C-H5B-1: session.Model=null, модель только из назначения
        // владельца (HarnessRouteFacts.Model). Прод-фабрика реестра (то же тело, что
        // зарегистрировано в HarnessRegistry через LlmSubsystem.Register) обязан
        // передать её адаптеру: EffectiveRouteModel — шов проверяемой проводки.
        using var kit = new GatewayTestKit();
        var tokens = new TurnTokenService(new TurnEventBus());
        var gateway = new ServerTurnGateway(kit.Selector, tokens, kit.Options);
        var root = NewTempDir("qwen_route_factory");
        var messages = new ConcurrentQueue<ServerMessage>();
        var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
        var info = new Session { Id = "chat-route-factory", Model = null };
        var facts = new HarnessRouteFacts(HarnessContract.QwenCode, "kimi", "route-model-k3",
            new LlmCapabilities("qwen-code", "Qwen Code", false, true, false, false, false, false, false));
        try
        {
            // Прод-фабрика (LlmSubsystem.CreateQwenPilot) с реальным ServerTurnGateway.
            var adapter = LlmSubsystem.CreateQwenPilot(info, ctx, facts, gateway, config: null);

            adapter.Should().BeOfType<QwenSession>();
            adapter.EffectiveRouteModel.Should().Be("route-model-k3",
                "контракт HarnessRouteFacts: адаптеру подаётся ЭФФЕКТИВНАЯ модель маршрута, "
                + "а не «модель сервера по умолчанию» (ремонт блокера C-H5B-1)");

            // Поведение: ход НЕ падает в «Модель не задана» — без Launcher (среды чата
            // в тесте нет) он доходит до следующего гейта («Изоляция запуска недоступна»),
            // значит модель уже разрешена из маршрута. Раньше здесь был «Модель не задана».
            await adapter.SendMessageAsync("привет");
            messages.OfType<ErrorMessage>()
                .Should().Contain(m => m.Text.Contains("Изоляция запуска недоступна"),
                    "гейт изоляции — следующий после модели: модель маршрута разрешена");
            messages.OfType<ErrorMessage>()
                .Should().NotContain(m => m.Text.Contains("Модель не задана"),
                    "Session.Model=null при модели из назначения больше не роняет ход");
            await adapter.DisposeAsync();
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, recursive: true);
        }
    }

    // ─── Звено 2: ход использует модель маршрута (Session.Model=null) ────────────────────────

    [Fact]
    public async Task ХодSMодельюНазначенияВладельца_PustayaSessionModel_StartuetNaModeliMarshruta()
    {
        // Внутренний конструктор + двойники (швы Qwen): resolvedModel подан (как его
        // подаёт прод-фабрика из route.Model), Session.Model=null. Ход обязан запуститься
        // с --model <модель маршрута> и записать её же в settings/жетон шлюза.
        var root = NewTempDir("qwen_route_turn_root");
        var profileBase = NewTempDir("qwen_route_turn_profile");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        var gateway = new FakeGateway();
        var info = new Session { Id = "chat-route-turn", Model = null };
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(info, ctx, gateway, spawner, profileBase,
                resolvedModel: "route-model-k3");

            var send = session.SendMessageAsync("привет");
            await WaitUntilAsync(() => spawner.Started.Count == 1);
            var handle = spawner.Handles[0];
            // Полная трасса хода: init → эхо входной строки → result (терминал хода).
            handle.Out.Feed(InitLine(), ReplayLine(), ResultLine());
            handle.Out.Close();
            await send;

            var spec = spawner.Started.Single();
            var args = spec.Args.ToList();
            var i = args.IndexOf("--model");
            i.Should().BeGreaterThanOrEqualTo(0, "спецификация запуска обязана нести модель хода");
            args[i + 1].Should().Be("route-model-k3",
                "модель хода = ЭФФЕКТИВНАЯ модель маршрута (HarnessRouteFacts.Model) при Session.Model=null");

            // Settings маршрута прогона — та же модель (запись жетона/маршрута в профиле).
            var settingsPath = Path.Combine(profileBase, "ccs-qwen", "chat-route-turn", ".qwen", "settings.json");
            File.Exists(settingsPath).Should().BeTrue("маршрут хода живёт в settings профиля прогона");
            File.ReadAllText(settingsPath).Should().Contain("route-model-k3");

            // Жетон шлюза выдан на модель маршрута (модель хода видна и шлюзу /gw).
            gateway.StartedModels.Single().Should().Be("route-model-k3");

            messages.OfType<ErrorMessage>()
                .Should().NotContain(m => m.Text.Contains("Модель не задана"));
            // Ход завершился штатно (result принят): карточка старта несёт модель.
            messages.OfType<SessionStartedMessage>().Should().NotBeEmpty();
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, recursive: true);
            if (Directory.Exists(profileBase)) Directory.Delete(profileBase, recursive: true);
        }
    }

    // ─── Блокер C-D-H5B-4: живая смена Session.Model применяется живым адаптером ─────────────

    // Значение --model из спецификации запуска (аргументы хода).
    private static string ModelArg(ProcessSpec spec)
    {
        var args = spec.Args.ToList();
        var i = args.IndexOf("--model");
        i.Should().BeGreaterThanOrEqualTo(0, "спецификация запуска обязана нести модель хода");
        return args[i + 1];
    }

    [Fact]
    public async Task ZhivayaSmenaModeliZhivogoAdaptera_SleduyushchiHodSModeleyB()
    {
        // Контракт SetModel (QwenControl.cs): «Смена модели = новая подпись запуска
        // (--model в аргументах и settings) → перезапуск процессом следующего хода».
        // Живая смена Session.Model (ChatSettings пишет её в ТОТ ЖЕ объект Session,
        // который держит адаптер) обязана перезапускать процесс следующим ходом.
        // Снимок маршрута (_resolvedModel) живую смену затенять НЕ должен — порядок
        // приоритета: turnModelOverride ?? живая Session.Model ?? _resolvedModel
        // (блокер C-D-H5B-4: до ремонта снимок стоял между override и Session.Model,
        // и смена модели на живом адаптере не применялась — подпись не менялась).
        var root = NewTempDir("qwen_live_model_root");
        var profileBase = NewTempDir("qwen_live_model_profile");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        var gateway = new FakeGateway();
        var info = new Session { Id = "chat-live-model", Model = "model-A" };
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            // Снимок маршрута подан (как его подала бы прод-фабрика из HarnessRouteFacts):
            // без ремонта он затенил бы и живую модель, и её смену.
            await using var session = new QwenSession(info, ctx, gateway, spawner, profileBase,
                resolvedModel: "route-model-k3");

            // Ход 1: живая модель чата A приоритетнее снимка (до ремонта здесь был бы
            // «route-model-k3» — снимок маршрута побеждал бы Session.Model).
            var send1 = session.SendMessageAsync("привет");
            await WaitUntilAsync(() => spawner.Started.Count == 1);
            var handle1 = spawner.Handles[0];
            handle1.Out.Feed(InitLine(), ReplayLine(), ResultLine());
            handle1.Out.Close();
            await send1;

            ModelArg(spawner.Started[0]).Should().Be("model-A",
                "живая модель чата приоритетнее снимка маршрута (ход 1)");

            // Живая смена модели — как её пишет ChatSettings (entry.Info.Model = newModel
            // в тот же объект Session, что держит адаптер).
            info.Model = "model-B";

            // Ход 2: новая подпись запуска (--model B) — плановый перезапуск процессом,
            // а не реюз живого прогона со старой моделью.
            var send2 = session.SendMessageAsync("ещё раз");
            await WaitUntilAsync(() => spawner.Started.Count == 2);
            var handle2 = spawner.Handles[1];
            handle2.Out.Feed(InitLine(), ReplayLine(), ResultLine());
            handle2.Out.Close();
            await send2;

            ModelArg(spawner.Started[1]).Should().Be("model-B",
                "смена модели A→B: следующий ход запускается с --model B (перезапуск по подписи)");
            gateway.StartedModels.Should().Equal(new[] { "model-A", "model-B" },
                "жетон шлюза выдаётся на модель каждого хода");
            var settingsPath = Path.Combine(profileBase, "ccs-qwen", "chat-live-model", ".qwen", "settings.json");
            File.ReadAllText(settingsPath).Should().Contain("model-B",
                "новая модель записана в settings — часть подписи запуска (контракт SetModel)");
            messages.OfType<ErrorMessage>()
                .Should().NotContain(m => m.Text.Contains("Модель не задана"));
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, recursive: true);
            if (Directory.Exists(profileBase)) Directory.Delete(profileBase, recursive: true);
        }
    }
}