using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Threading.Channels;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Claude;
using ClaudeHomeServer.Services.Llm.Qwen;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// ХАРН H3A · Qwen Code: запуск и поток событий (фича «Сменные харнессы CCS», эпик c4946503).
//
// Реального CLI в тестах НЕТ (артефакт @qwen-code/qwen-code@0.29.10 на стенде установлен
// с H6A — паспорт §2.1 — но тесты сознательно на двойниках: внешняя сеть запрещена):
// проверка идёт на двойниках процесса и шлюза
// (IQwenProcessHandle/IQwenProcessSpawner/IQwenTurnGateway) и на кадрах wire-протокола тега
// v0.29.10 (сверены по исходникам тега — см. QwenStreamReader.cs). Трасса здесь СИНТЕТИЧЕСКАЯ:
// живой старт и форма settings — H6P (критерий c5 это допускает явно).
//
// Оси (критерии приёмки):
//  c1 — флаги запуска, изолированные cwd/профиль, слои промпта в исходном порядке; ни
//       наследования ClaudeSession, ни автозагрузки чужой конфигурации, ни облачного резерва;
//  c2 — QwenFrame на каждый вход: один текст (дельта и полный блок не дублируются),
//       параллельные карточки связаны по ID, битый кадр и обрыв не дают ложный успех,
//       после остановки — ноль живых детей двойника;
//  c3 — QwenEndRace сталкивает result и EOF: единственный терминал на ход, поздний кадр
//       отбрасывается, старый поток после перезапуска отбрасывается фокусом попытки.
public class QwenStreamTests
{
    // ─── Двойники процесса и шлюза ────────────────────────────────────────────────────────────

    // stdout-двойник: неограниченный канал строк. Feed — покадровая подача (как пишет CLI),
    // Close — EOF (закрытие stdout). ReadLineAsync отменяется токеном сессии — так отбор
    // при DisposeAsync гасит питмер без исключения наружу.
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

    // Хендл процесса-двойника: stdin — StringWriter (записанные ходы видны тесту),
    // смерть — явный Die (событие Exited, как у Process с EnableRaisingEvents).
    private sealed class FakeQwenHandle : IQwenProcessHandle
    {
        private event Action<int?>? ExitedInternal;

        public FakeStdout Out { get; } = new();
        public StringWriter In { get; } = new();

        public TextReader Stdout => Out;
        public TextWriter Stdin => In;
        public bool HasExited { get; private set; }
        public int? ExitCode { get; private set; }
        // Хвост stderr для классификации смерти (H3B): тест задаёт при необходимости.
        public string? StderrTail { get; set; }
        public int KillTreeCalls { get; private set; }
        public int DisposeCalls { get; private set; }

        public event Action<int?>? Exited
        {
            add => ExitedInternal += value;
            remove => ExitedInternal -= value;
        }

        public void KillTree() => KillTreeCalls++;
        public void DisposeHandle() => DisposeCalls++;

        // Смерть процесса: код выхода + событие Exited (подписка сессии — единственная
        // точка финализации смерти). stdout закрывать НЕ здесь: порядок «кадры → Close → Die»
        // тест задаёт сам.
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

    // Шлюз-двойник: жетоны turn-N/tok-N, End пишет отозванные, CurrentRoute — фактический
    // апстрим хода (учётка хода в ResultMessage).
    private sealed class FakeGateway : IQwenTurnGateway
    {
        public int StartCount;
        public readonly List<string> Ended = [];

        public QwenGatewayGrant Start(string ownerId, string sessionId, string? model)
        {
            var n = ++StartCount;
            return new QwenGatewayGrant($"turn-{n}", $"tok-{n}", null);
        }

        public void End(string turnId) { lock (Ended) Ended.Add(turnId); }
        public bool IsAlive(string turnId, string token) => true;
        public (string? Provider, string? Model)? CurrentRoute(string turnId) => ("local-gw", "qwen-model-x");
    }

    // ─── Сборка и хелперы ─────────────────────────────────────────────────────────────────────

    private static LlmSessionContext Ctx(string root, Func<ServerMessage, Task> onMessage,
        string? gatewayUrl = "http://127.0.0.1:9", string? ownerId = "owner-qwen") =>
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

    // Кадры wire-протокола тега v0.29.10 (синтетическая трасса — реальный CLI не запускался).
    private static string InitLine(string sessionId = "native-1") => JsonSerializer.Serialize(new
    {
        type = "system",
        subtype = "init",
        session_id = sessionId,
        model = "qwen-model-x",
        cwd = "/work",
        permissionMode = "default",
        tools = new[] { "read_file", "run_shell_command" },
        mcp_servers = Array.Empty<object>(),
        protocol_version = "1",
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

    private static string TextDeltaLine(string text, int index = 0) => JsonSerializer.Serialize(new
    {
        type = "stream_event",
        @event = new
        {
            type = "content_block_delta",
            index,
            delta = new { type = "text_delta", text },
        },
    });

    private static string ToolUseStartLine(int index, string id, string name) => JsonSerializer.Serialize(new
    {
        type = "stream_event",
        @event = new
        {
            type = "content_block_start",
            index,
            content_block = new { type = "tool_use", id, name },
        },
    });

    private static string ToolInputDeltaLine(int index, string partialJson) => JsonSerializer.Serialize(new
    {
        type = "stream_event",
        @event = new
        {
            type = "content_block_delta",
            index,
            delta = new { type = "input_json_delta", partial_json = partialJson },
        },
    });

    private static string BlockStopLine(int index) => JsonSerializer.Serialize(new
    {
        type = "stream_event",
        @event = new { type = "content_block_stop", index },
    });

    private static string AssistantToolUseLine(string id, string name, string inputJson, string? model = "qwen-model-x") =>
        JsonSerializer.Serialize(new
        {
            type = "assistant",
            message = new
            {
                role = "assistant",
                content = new[]
                {
                    new { type = "tool_use", id, name, input = JsonSerializer.Deserialize<JsonElement>(inputJson) },
                },
                stop_reason = "tool_use",
                model,
            },
        });

    private static string AssistantTextLine(string text, string? model = "qwen-model-x") =>
        JsonSerializer.Serialize(new
        {
            type = "assistant",
            message = new
            {
                role = "assistant",
                content = new[] { new { type = "text", text } },
                stop_reason = "end_turn",
                model,
            },
        });

    private static string ToolResultLine(string toolUseId, string content, bool isError = false) =>
        JsonSerializer.Serialize(new
        {
            type = "user",
            message = new
            {
                role = "user",
                content = new[]
                {
                    new { type = "tool_result", tool_use_id = toolUseId, content, is_error = isError },
                },
            },
        });

    // Эхо входной строки (--replay-user-messages, H3B): user-кадр isReplay+uuid команды CLI
    // (streamJsonOutput.ts:164-181). Реальный CLI с этим флагом ВСЕГДА эхоит взятую строку
    // прежде чем за неё взяться — трасса тестов обязана это отражать: result до эха чужой
    // (корреляция хода, ShouldSkipResultAsPreEcho).
    private static string ReplayLine(string uuid = "cmd-uuid-1", string sessionId = "native-1") =>
        JsonSerializer.Serialize(new
        {
            type = "user",
            message = new { role = "user", content = new[] { new { type = "text", text = "ход" } } },
            session_id = sessionId,
            uuid,
            isReplay = true,
        });

    private static string MessageStartLine(int inputTokens, string model = "qwen-model-x") =>
        JsonSerializer.Serialize(new
        {
            type = "stream_event",
            @event = new
            {
                type = "message_start",
                message = new
                {
                    model,
                    usage = new { input_tokens = inputTokens, output_tokens = 0 },
                },
            },
        });

    private static IReadOnlyList<T> Of<T>(IEnumerable<ServerMessage> messages) =>
        messages.OfType<T>().ToList();

    // Текст хода из stdin-двойника: входной wire-кадр разбирается (JsonSerializer
    // экранирует кириллицу в \uXXXX — подстрочное сравнение не работает).
    private static string StdinTextOf(FakeQwenHandle handle)
    {
        var line = handle.StdinText.Trim();
        line.Should().NotBeEmpty("ход обязан быть записан в stdin");
        var root = JsonDocument.Parse(line).RootElement;
        return root.GetProperty("message").GetProperty("content")[0].GetProperty("text").GetString()!;
    }

    // ─── c1: запуск — флаги, изоляция, промпт, отсутствие наследования и резервов ────────────

    [Fact]
    public async Task Запуск_ФлагиПрофильСлоиПромптаЧистоеОкружение()
    {
        var root = NewTempDir("qwen_c1_root");
        var profileBase = NewTempDir("qwen_c1_profile");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        var gateway = new FakeGateway();
        var info = new Session { Id = "sess-c1", Model = "qwen3-coder" };
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(info, ctx, gateway, spawner, profileBase);

            var send = session.SendMessageAsync("привет");
            await WaitUntilAsync(() => spawner.Started.Count == 1);
            var handle = spawner.Handles[0];
            handle.Out.Feed(InitLine(), ReplayLine(), ResultLine());
            handle.Out.Close();
            await send;

            var spec = spawner.Started.Single();
            // Инвариант запуска H3A: ровно потоковый протокол + модель + промпт; H3B добавил
            // --replay-user-messages (эхо-корреляция result с ходом — постоянный флаг,
            // не зависит от хода; первая попытка без --resume: родного ID ещё нет).
            var promptArg = spec.Args[spec.Args.Count - 1];
            spec.Args.Should().Equal(
                "--input-format", "stream-json",
                "--output-format", "stream-json",
                "--include-partial-messages",
                "--model", "qwen3-coder",
                "--append-system-prompt", promptArg);
            // Слои системного промпта — в исходном порядке композера (builtin → user).
            promptArg.Should().Contain("СЛОЙ-БИЛТ-ИН");
            promptArg.Should().Contain("СЛОЙ-ПЕРСОНЫ");
            promptArg.IndexOf("СЛОЙ-БИЛТ-ИН", StringComparison.Ordinal)
                .Should().BeLessThan(promptArg.IndexOf("СЛОЙ-ПЕРСОНЫ", StringComparison.Ordinal),
                    "встроенный слой идёт раньше слоя персоны");

            // Изолированный cwd сессии и профиль: пустой каталог под заданным base,
            // НЕ хостовый дом — автозагрузка чужой конфигурации (~/.qwen хоста) отрезана.
            var expectedProfile = Path.Combine(profileBase, "ccs-qwen", "sess-c1");
            spec.WorkingDirectory.Should().Be(root);
            spec.Env!["QWEN_HOME"].Should().Be(Path.Combine(expectedProfile, ".qwen"));
            spec.Env["HOME"].Should().Be(expectedProfile);
            spec.Env["USERPROFILE"].Should().Be(expectedProfile);
            var hostHome = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            expectedProfile.Should().NotStartWith(hostHome, "профиль пилота — изолированный каталог, не хостовый дом");

            // Маршрут — только шлюз хода: реальный turnId/token подставлены ДО старта
            // (заглушки 32/43 нуля в живой запуск не доезжают).
            spec.Env["ANTHROPIC_BASE_URL"].Should().Be("http://127.0.0.1:9/gw/t/turn-1/llm");
            spec.Env["ANTHROPIC_AUTH_TOKEN"].Should().Be("tok-1");
            // H6M (аудит соединений): каталог models.dev и RUM-телеметрия выключены на входе —
            // иначе движок стучится наружу в обход шлюза.
            spec.Env["QWEN_CODE_MODELS_DEV_REFRESH"].Should().Be("off");

            // Чистое окружение: провайдерский набор эталона + облачные ключи qwen/openai/
            // gemini/google/dashscope — «ни облачного резерва» на уровне наследования env.
            spec.ClearEnv.Should().Contain(
                ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN",
                 "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "DASHSCOPE_API_KEY", "QWEN_MODEL"]);

            // UTF-8 без BOM, событие смерти, учёт реестром.
            spec.StdioEncoding.Should().BeOfType<UTF8Encoding>();
            ((UTF8Encoding)spec.StdioEncoding!).GetPreamble().Should().BeEmpty("BOM сломал бы первое сообщение stdin");
            spec.EnableRaisingEvents.Should().BeTrue();
            spec.Track.Should().BeTrue();
            // Метка убиваемости уникальна НА ПРОГОН (D-H3A BLOCKER 3): не константа сессии —
            // отставной Kill мёртвого прогона (pid-файл /tmp/turns/<id>.pid, run-turn.sh)
            // не должен бить процесс-заместителя. Формат — 12-символьный Guid (эталон
            // ClaudeSession.cs:3968, DockerProcessRunner.cs:82-89).
            spec.TurnId.Should().NotBeNullOrWhiteSpace();
            spec.TurnId.Should().HaveLength(12)
                .And.NotBe("sess-c1", "TurnId — метка убиваемости прогона, не id сессии");
            spec.SessionId.Should().Be("sess-c1");

            // per-run settings: реальные жетоны хода, заголовок X-Turn-Token шлюза.
            var settingsPath = Path.Combine(expectedProfile, ".qwen", "settings.json");
            File.Exists(settingsPath).Should().BeTrue("маршрут хода живёт в settings профиля прогона");
            var settingsText = File.ReadAllText(settingsPath);
            // H6M (пункт 7 хвоста 67721031): проверяем ВЛОЖЕННОСТЬ и булево значение через
            // JsonNode, а не подстроки — «usageStatisticsEnabled» и «false» могли стоять в
            // разных местах файла и давать ложно-зелёный.
            var settings = System.Text.Json.Nodes.JsonNode.Parse(settingsText)!.AsObject();
            var provider = settings["modelProviders"]!["anthropic"]!.AsArray()[0]!.AsObject();
            provider["id"]!.GetValue<string>().Should().Be(info.Model);
            provider["baseUrl"]!.GetValue<string>().Should().Contain("turn-1",
                "маршрут хода подставлен в baseUrl профиля");
            provider["generationConfig"]!["customHeaders"]![
                    ClaudeHomeServer.Services.Llm.Gateway.TurnTokenEndpointFilter.HeaderName]!
                .GetValue<string>().Should().Be("tok-1", "реальный токен хода — в заголовке шлюза");
            settingsText.Should().NotContain(new string('0', 32));
            // privacy.usageStatisticsEnabled — именно boolean false во вложенном объекте.
            settings["privacy"].Should().NotBeNull("privacy-блок в профиле прогона");
            settings["privacy"]!["usageStatisticsEnabled"]!.GetValue<bool>().Should().BeFalse(
                "RUM выключен значением false, а не строкой-подстрокой");
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    [Fact]
    public async Task Запуск_БезМаршрутаGw_ЯвныйОтказНОльЗапусков()
    {
        var root = NewTempDir("qwen_c1_noroute");
        var profileBase = NewTempDir("qwen_c1_noroute_p");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        try
        {
            // Вариант 1: нет адреса шлюза (контекст без LlmGatewayApiUrl).
            var ctxNoUrl = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; }, gatewayUrl: null);
            await using (var s1 = new QwenSession(new Session { Id = "s-nourl", Model = "m" },
                         ctxNoUrl, new FakeGateway(), spawner, profileBase))
                await s1.SendMessageAsync("ход");
            Of<ErrorMessage>(messages).Single().Text.Should().Contain("/gw");

            // Вариант 2: нет владельца — маршрут хода не выдаётся.
            messages.Clear();
            var ctxNoOwner = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; }, ownerId: null);
            await using (var s2 = new QwenSession(new Session { Id = "s-noowner", Model = "m" },
                         ctxNoOwner, new FakeGateway(), spawner, profileBase))
                await s2.SendMessageAsync("ход");
            Of<ErrorMessage>(messages).Single().Text.Should().Contain("/gw");

            // Вариант 3: шлюз не подан вовсе (базовая публичная форма) — отказ ДО запуска.
            messages.Clear();
            var ctxOk = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using (var s3 = new QwenSession(new Session { Id = "s-nogw", Model = "m" },
                         ctxOk, gateway: null, spawner: spawner, profileBaseDir: profileBase))
                await s3.SendMessageAsync("ход");
            Of<ErrorMessage>(messages).Single().Text.Should().Contain("/gw");

            // Ноль процессов и ноль жетонов шлюза — отказ до запуска, не после.
            spawner.Started.Should().BeEmpty();
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    [Fact]
    public async Task Запуск_БезМодели_ЯвнаяОшибкаНольЗапусков()
    {
        var root = NewTempDir("qwen_c1_nomodel");
        var profileBase = NewTempDir("qwen_c1_nomodel_p");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(new Session { Id = "s-nomodel", Model = null },
                ctx, new FakeGateway(), spawner, profileBase);
            await session.SendMessageAsync("ход");

            Of<ErrorMessage>(messages).Single().Text.Should().Contain("Модель не задана");
            spawner.Started.Should().BeEmpty("отказ до запуска: ноль процессов, ноль токенов");
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    [Fact]
    public async Task Адаптер_БезНаследованияClaude_ВозможностиFailClosed()
    {
        var root = NewTempDir("qwen_c1_type");
        var profileBase = NewTempDir("qwen_c1_type_p");
        try
        {
            var ctx = Ctx(root, _ => Task.CompletedTask);
            await using var session = new QwenSession(new Session { Id = "s-type", Model = "m" },
                ctx, new FakeGateway(), new FakeSpawner(), profileBase);

            // Ни наследования ClaudeSession/Fallback, ни чужого контракта: QwenSession —
            // самостоятельный адаптер ILlmSessionAdapter.
            typeof(QwenSession).BaseType.Should().Be(typeof(object));
            typeof(ClaudeSession).IsAssignableFrom(typeof(QwenSession)).Should().BeFalse("без наследования ClaudeSession");
            typeof(FallbackLlmSessionAdapter).IsAssignableFrom(typeof(QwenSession)).Should().BeFalse("без обёртки фолбэка");
            session.Should().BeAssignableTo<ILlmSessionAdapter>();
            session.HarnessKey.Should().Be(HarnessContract.QwenCode);
            session.Info.Id.Should().Be("s-type");

            // Возможности fail-closed: H3A заявлял запуск+поток+единственное завершение;
            // H3B добавил ТОЛЬКО подтверждённое исходниками тега (SupportsCompact — /compact
            // команда сессии, sessionSlashCommands.ts:76-84); остальное — false до H5B
            // (неподтверждённое недоступно, QwenControlMatrix).
            var caps = session.Capabilities;
            caps.Provider.Should().Be("qwen-code");
            caps.DisplayName.Should().Be("Qwen Code");
            caps.HarnessKey.Should().Be(HarnessContract.QwenCode);
            caps.SupportsPlanMode.Should().BeFalse();
            caps.SupportsCompact.Should().BeTrue("инициация /compact подтверждена исходниками тега (живой прогон — H6P)");
            caps.SupportsMcp.Should().BeFalse();
            caps.SupportsEffort.Should().BeFalse();
            caps.SupportsPermissionModes.Should().BeFalse();
            caps.SupportsImages.Should().BeFalse();
            caps.SupportsAgents.Should().BeFalse();
            caps.SupportsMidTurnInput.Should().BeFalse();
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    // ─── c2: поток событий — один текст, карточки по ID, битый кадр, обрыв, остановка ────────

    [Fact]
    public async Task Поток_ОдинТекстДельтыIPолныйБлокНеДублируются()
    {
        var root = NewTempDir("qwen_c2_text");
        var profileBase = NewTempDir("qwen_c2_text_p");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        var info = new Session
        {
            Id = "sess-c2-text",
            Model = "qwen3-coder",
            HarnessBinding = new SessionHarnessBinding { HarnessKey = HarnessContract.QwenCode },
        };
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(info, ctx, new FakeGateway(), spawner, profileBase);
            var send = session.SendMessageAsync("привет");
            await WaitUntilAsync(() => spawner.Started.Count == 1);
            var handle = spawner.Handles[0];
            handle.Out.Feed(
                InitLine(),
                MessageStartLine(1200),
                TextDeltaLine("Привет"),
                TextDeltaLine(", мир"),
                JsonSerializer.Serialize(new
                {
                    type = "stream_event",
                    @event = new
                    {
                        type = "content_block_start",
                        index = 0,
                        content_block = new { type = "text" },
                    },
                }),
                BlockStopLine(0),
                AssistantTextLine("Привет, мир"), // полный блок — НЕ дублирует дельты
                ResultLine());
            handle.Out.Close();
            await send;

            // Инвариант «один текст»: дельты пришли как есть, полный assistant-блок текст
            // НЕ повторяет (HandleAssistantToolsAsync эталона не дублирует).
            messages.OfType<TextDeltaMessage>().Select(t => t.Text).Should().Equal("Привет", ", мир");
            messages.OfType<TextDeltaMessage>().Should().OnlyContain(t => t.Text != "Привет, мир");

            // init → SessionStarted + родной ID сессии (in-memory в привязку, не в стор).
            var started = messages.OfType<SessionStartedMessage>().Single();
            started.ClaudeSessionId.Should().Be("native-1");
            started.Provider.Should().Be("qwen-code");
            started.ToolCount.Should().Be(2);
            session.NativeSessionId.Should().Be("native-1");
            info.HarnessBinding!.NativeSessionId.Should().Be("native-1");

            // usage вызова → ContextUsage; терминал — ResultMessage с апстримом CurrentRoute.
            messages.OfType<ContextUsageMessage>().Single().ContextTokens.Should().Be(1200);
            var result = messages.OfType<ResultMessage>().Single();
            result.Subtype.Should().Be("success");
            result.Usage!.InputTokens.Should().Be(1200);
            result.UpstreamProvider.Should().Be("local-gw");
            messages.OfType<ErrorMessage>().Should().BeEmpty();
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    [Fact]
    public async Task Поток_ПараллельныеКарточкиСвязаныПоId()
    {
        var root = NewTempDir("qwen_c2_cards");
        var profileBase = NewTempDir("qwen_c2_cards_p");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(new Session { Id = "sess-c2-cards", Model = "m" },
                ctx, new FakeGateway(), spawner, profileBase);
            var send = session.SendMessageAsync("два вызова");
            await WaitUntilAsync(() => spawner.Started.Count == 1);
            var handle = spawner.Handles[0];
            handle.Out.Feed(
                InitLine(),
                // Параллельные блоки: два tool_use с РАЗНЫМИ id, дельты входа чередуются.
                ToolUseStartLine(0, "tool-A", "Read"),
                ToolInputDeltaLine(0, "{\"path\":"),
                ToolUseStartLine(1, "tool-B", "Grep"),
                ToolInputDeltaLine(1, "{\"pattern\":"),
                ToolInputDeltaLine(0, "\"a.txt\"}"),
                ToolInputDeltaLine(1, "\"x\"}"),
                BlockStopLine(0),
                BlockStopLine(1),
                // Полные блоки: карточки с ПОЛНЫМ входом (фронт сливает по id).
                AssistantToolUseLine("tool-A", "Read", "{\"path\":\"a.txt\"}"),
                AssistantToolUseLine("tool-B", "Grep", "{\"pattern\":\"x\"}"),
                // Результаты инструмента: один успешный, один ошибочный.
                ToolResultLine("tool-A", "содержимое файла"),
                ToolResultLine("tool-B", "не найдено", isError: true),
                ResultLine());
            handle.Out.Close();
            await send;

            // Карточки стартов: по одной на каждый id, в порядке прихода.
            var starts = messages.OfType<ToolUseMessage>().Take(2).ToList();
            starts[0].Id.Should().Be("tool-A");
            starts[0].Name.Should().Be("Read");
            starts[1].Id.Should().Be("tool-B");
            starts[1].Name.Should().Be("Grep");

            // Дельты входа связаны с карточками по ID и несут НАКОПЛЕННЫЙ JSON блока:
            // параллельные блоки не смешиваются (сериализация по индексу в ридере).
            var deltas = messages.OfType<ToolInputDeltaMessage>().ToList();
            deltas.Where(d => d.ToolUseId == "tool-A").Select(d => d.PartialJson)
                .Should().Equal("{\"path\":", "{\"path\":\"a.txt\"}");
            deltas.Where(d => d.ToolUseId == "tool-B").Select(d => d.PartialJson)
                .Should().Equal("{\"pattern\":", "{\"pattern\":\"x\"}");

            // Полные карточки assistant: те же id, вход разобран.
            var full = messages.OfType<ToolUseMessage>().Skip(2).ToList();
            full.Should().HaveCount(2);
            full[0].Id.Should().Be("tool-A");
            ((JsonElement)full[0].Input).GetProperty("path").GetString().Should().Be("a.txt");
            full[1].Id.Should().Be("tool-B");
            ((JsonElement)full[1].Input).GetProperty("pattern").GetString().Should().Be("x");

            // Результаты привязаны к своим вызовам; is_error дошёл.
            var results = messages.OfType<ToolResultMessage>().ToList();
            results.Should().HaveCount(2);
            results[0].ToolUseId.Should().Be("tool-A");
            results[0].Content.Should().Be("содержимое файла");
            results[0].IsError.Should().BeFalse();
            results[1].ToolUseId.Should().Be("tool-B");
            results[1].IsError.Should().BeTrue();
            messages.OfType<ErrorMessage>().Should().BeEmpty("результат инструмента — не ошибка хода");
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    [Fact]
    public async Task Поток_БитыйКадрНеЗавершаетХодИНеДаётЛожныйУспех()
    {
        var root = NewTempDir("qwen_c2_corrupt");
        var profileBase = NewTempDir("qwen_c2_corrupt_p");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(new Session { Id = "sess-c2-corrupt", Model = "m" },
                ctx, new FakeGateway(), spawner, profileBase);
            var send = session.SendMessageAsync("ход");
            await WaitUntilAsync(() => spawner.Started.Count == 1);
            var handle = spawner.Handles[0];
            // Три вида битых кадров: не-JSON, не-объект, объект без type.
            handle.Out.Feed("{сломанный", "[1,2]", "{\"нет_типа\": 1}");
            await Task.Delay(200);

            // Битый кадр НЕ завершает ход и НЕ даёт ложный успех: ход всё ещё идёт,
            // ни ResultMessage, ни ErrorMessage в ленте нет.
            send.IsCompleted.Should().BeFalse("битый кадр не терминал хода");
            messages.OfType<ResultMessage>().Should().BeEmpty();
            messages.OfType<ErrorMessage>().Should().BeEmpty();

            // Штатный результат после битых кадров — ход завершается ровно одним терминалом
            // (эхо взятой строки — прежде результата, как у реального CLI с --replay-user-messages).
            handle.Out.Feed(ReplayLine(), ResultLine());
            handle.Out.Close();
            await send;
            messages.OfType<ResultMessage>().Should().HaveCount(1);
            messages.OfType<ErrorMessage>().Should().BeEmpty();
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    [Fact]
    public async Task ОбрывБезРезультата_ЯвнаяОшибкаНеТихийКонец()
    {
        var root = NewTempDir("qwen_c2_break");
        var profileBase = NewTempDir("qwen_c2_break_p");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(new Session { Id = "sess-c2-break", Model = "m" },
                ctx, new FakeGateway(), spawner, profileBase);
            var send = session.SendMessageAsync("ход");
            await WaitUntilAsync(() => spawner.Started.Count == 1);
            var handle = spawner.Handles[0];
            // init пришёл, дальше — обрыв без result (процесс умер, stdout закрыт).
            handle.Out.Feed(InitLine());
            handle.Out.Close();
            handle.Die(1);
            await send; // ход обязан завершиться, а не висеть

            // Инвариант «обрыв без результата — ошибка»: ложного успеха нет.
            var err = messages.OfType<ErrorMessage>().Single();
            err.Text.Should().Contain("завершился во время хода");
            err.Details.Should().Contain("exit=1");
            messages.OfType<ResultMessage>().Should().BeEmpty();
            messages.OfType<ExitedMessage>().Should().HaveCount(1);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    [Fact]
    public async Task Остановка_НольЖивыхДетейДвойника()
    {
        var root = NewTempDir("qwen_c2_stop");
        var profileBase = NewTempDir("qwen_c2_stop_p");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(new Session { Id = "sess-c2-stop", Model = "m" },
                ctx, new FakeGateway(), spawner, profileBase);
            var send = session.SendMessageAsync("ход");
            await WaitUntilAsync(() => spawner.Started.Count == 1);
            var handle = spawner.Handles[0];
            handle.Out.Feed(InitLine(), ReplayLine(), ResultLine()); // ход завершён, процесс «жив»
            await send;

            await session.DisposeAsync();
            // После остановки — ноль живых детей двойника: дерево убито, хендл освобождён.
            handle.KillTreeCalls.Should().Be(1);
            handle.DisposeCalls.Should().Be(1);

            // Кадры ПОСЛЕ остановки в ленту не идут (питмер отобран отменой, диспетчер мёртв).
            await Task.Delay(200);
            var countBefore = messages.Count;
            handle.Out.Feed(TextDeltaLine("ПОСЛЕ-ОСТАНОВКИ"), ResultLine());
            handle.Out.Close();
            await Task.Delay(200);
            messages.Count.Should().Be(countBefore);
            messages.OfType<TextDeltaMessage>().Should().BeEmpty();
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    // ─── c3: единственное завершение — QwenEndRace, гонка result/EOF, перезапуск ─────────────

    [Fact]
    public void EndRace_ПервыйЗаявившийПобеждаетВторойNoOp()
    {
        var race = new QwenEndRace();
        race.IsClosed.Should().BeFalse();
        race.TryClaimResult().Should().BeTrue();
        race.TryClaimDeath().Should().BeFalse("второй заявитель — no-op: завершение единственное");
        race.IsClosed.Should().BeTrue();
        race.State.Should().Be(1); // ResultWon

        // Зеркально: смерть первой — результат второй отбрасывается.
        var race2 = new QwenEndRace();
        race2.TryClaimDeath().Should().BeTrue();
        race2.TryClaimResult().Should().BeFalse();
        race2.State.Should().Be(2); // DeathWon

        // НОВЫЙ ход перезаводит гонку: терминал один на ХОД, не на жизнь процесса.
        var race3 = new QwenEndRace();
        race3.TryClaimResult().Should().BeTrue("свежая гонка открыта");
    }

    [Fact]
    public async Task EndRace_БарьерЕдинственныйПобедительГонки()
    {
        // QwenEndRace сталкивает result и EOF под нагрузкой: 64 конкурентных заявлений
        // (старт по общему сигналу — реальная гонка, не очередь) дают РОВНО одного победителя.
        var race = new QwenEndRace();
        var start = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var winners = 0;
        var tasks = Enumerable.Range(0, 64).Select(i => Task.Run(async () =>
        {
            await start.Task;
            var won = i % 2 == 0 ? race.TryClaimResult() : race.TryClaimDeath();
            if (won) Interlocked.Increment(ref winners);
        })).ToArray();
        start.SetResult();
        await Task.WhenAll(tasks);

        winners.Should().Be(1, "result и EOF сталкиваются — первый заявивший побеждает, остальные no-op");
        race.IsClosed.Should().BeTrue();
    }

    [Fact]
    public async Task ГонкаResultИEOF_ЕдинственныйТерминалХода()
    {
        var root = NewTempDir("qwen_c3_race");
        var profileBase = NewTempDir("qwen_c3_race_p");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(new Session { Id = "sess-c3-race", Model = "m" },
                ctx, new FakeGateway(), spawner, profileBase);
            var send = session.SendMessageAsync("ход");
            await WaitUntilAsync(() => spawner.Started.Count == 1);
            var handle = spawner.Handles[0];
            // result-кадр и смерть процесса подаются в один момент: кто первым заявил
            // гонку — тот и терминал (побеждает result ИЛИ смерть, никогда оба).
            handle.Out.Feed(InitLine(), ReplayLine(), ResultLine());
            handle.Die(0);
            handle.Out.Close();
            await send;

            var terminals = messages.OfType<ResultMessage>().Count()
                          + messages.OfType<ErrorMessage>().Count();
            terminals.Should().Be(1, "QwenEndRace: единственный терминал на ход");
            // Смерть после результата/вместе с ним — жизненный цикл: Exited ровно один.
            await WaitUntilAsync(() => messages.OfType<ExitedMessage>().Any());
            messages.OfType<ExitedMessage>().Should().HaveCount(1);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    [Fact]
    public async Task ПослеРезультатаСмертьТолькоExitedБезОшибки()
    {
        var root = NewTempDir("qwen_c3_after");
        var profileBase = NewTempDir("qwen_c3_after_p");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(new Session { Id = "sess-c3-after", Model = "m" },
                ctx, new FakeGateway(), spawner, profileBase);
            var send = session.SendMessageAsync("ход");
            await WaitUntilAsync(() => spawner.Started.Count == 1);
            var handle = spawner.Handles[0];
            handle.Out.Feed(InitLine(), ReplayLine(), ResultLine());
            handle.Out.Close();
            await send; // ход завершён результатом

            handle.Die(0); // штатный выход процесса ПОСЛЕ результата
            await WaitUntilAsync(() => messages.OfType<ExitedMessage>().Any());

            messages.OfType<ResultMessage>().Should().HaveCount(1);
            messages.OfType<ErrorMessage>().Should().BeEmpty("смерть после результата — не ошибка хода");
            messages.OfType<ExitedMessage>().Should().HaveCount(1);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    [Fact]
    public async Task Перезапуск_СтарыйПотокОтбрасываетсяСмертьТихая()
    {
        var root = NewTempDir("qwen_c3_restart");
        var profileBase = NewTempDir("qwen_c3_restart_p");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        var gateway = new FakeGateway();
        var info = new Session { Id = "sess-c3-restart", Model = "m-one" };
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(info, ctx, gateway, spawner, profileBase);

            // Ход 1 на модели m-one: результат получен, процесс жив (stdout открыт —
            // питмер попытки A ждёт следующий кадр).
            var send1 = session.SendMessageAsync("ход-один");
            await WaitUntilAsync(() => spawner.Started.Count == 1);
            var handleA = spawner.Handles[0];
            handleA.Out.Feed(InitLine("native-1"), ReplayLine(), ResultLine());
            await send1;
            StdinTextOf(handleA).Should().Be("ход-один");

            // Смена модели → подпись запуска не совпадает → плановый перезапуск.
            info.Model = "m-two";
            var send2 = session.SendMessageAsync("ход-два");

            // Смерть attempt'A тихая (SuppressExited): Exited/ErrorMessage от старого
            // прогона в ленту НЕ идут.
            await WaitUntilAsync(() => gateway.Ended.Contains("turn-1"));
            await Task.Delay(50); // CompareExchange(_attempt→null) — тот же синхронный блок, что End
            // Посторонний кадр СТАРОГО потока: фокус попытки обязан его отбросить.
            handleA.Out.Feed(TextDeltaLine("STRAY-OLD-STREAM"));
            handleA.Out.Close();

            await WaitUntilAsync(() => spawner.Started.Count == 2);
            var handleB = spawner.Handles[1];
            handleB.Out.Feed(InitLine("native-2"), ReplayLine(), ResultLine());
            handleB.Out.Close();
            await send2;

            spawner.Started.Should().HaveCount(2);
            spawner.Started[1].Args.Should().ContainInOrder("--model", "m-two");
            // Плановый перезапуск — РАЗНЫЕ метки убиваемости прогонов (D-H3A BLOCKER 3):
            // отставной Kill старого прогона не может добить новый процесс.
            spawner.Started[0].TurnId.Should().NotBeNullOrWhiteSpace();
            spawner.Started[1].TurnId.Should().NotBe(spawner.Started[0].TurnId,
                "TurnId — метка убиваемости: уникальна на прогон");

            // Старый поток отброшен: STRAY в ленту не попал, дельт нет вовсе.
            messages.OfType<TextDeltaMessage>().Should().BeEmpty();
            // Смерть старого прогона тихая, ошибок нет; терминал — по одному result на ход.
            messages.OfType<ErrorMessage>().Should().BeEmpty();
            messages.OfType<ExitedMessage>().Should().BeEmpty();
            messages.OfType<ResultMessage>().Should().HaveCount(2);

            // Жетон хода 1 отозван, per-run settings перезаписаны жетоном хода 2,
            // ход 2 записан в stdin НОВОГО процесса.
            gateway.Ended.Should().Contain("turn-1");
            handleA.KillTreeCalls.Should().Be(1);
            var settings = File.ReadAllText(
                Path.Combine(profileBase, "ccs-qwen", "sess-c3-restart", ".qwen", "settings.json"));
            settings.Should().Contain("turn-2").And.Contain("tok-2");
            // Ход 2 записан в stdin НОВОГО процесса; у attempt'A ровно одна строка stdin —
            // ход первого (перезапуск, не переиспользование).
            StdinTextOf(handleB).Should().Be("ход-два");
            handleA.StdinText.Trim().Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries)
                .Should().HaveCount(1, "старый прогон ходом 2 не обслуживается");
            messages.OfType<ResultMessage>().Last().UpstreamProvider.Should().Be("local-gw");
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    // ─── D-H3A · доработка по C-H3A: гонки запуска, метка процесса, кадры субагента, токен ───

    // Кадры субагента (parent_tool_use_id на уровне строки — wire-протокол тега,
    // D-H3A BLOCKER 4): стрим-события и user-кадры (tool_result) чужого контекста.
    private static string SubAgentToolUseStartLine(int index, string id, string name, string parent) =>
        JsonSerializer.Serialize(new
        {
            type = "stream_event",
            parent_tool_use_id = parent,
            @event = new { type = "content_block_start", index, content_block = new { type = "tool_use", id, name } },
        });

    private static string SubAgentToolInputDeltaLine(int index, string partialJson, string parent = "tool-main") =>
        JsonSerializer.Serialize(new
        {
            type = "stream_event",
            parent_tool_use_id = parent,
            @event = new { type = "content_block_delta", index, delta = new { type = "input_json_delta", partial_json = partialJson } },
        });

    private static string SubAgentToolResultLine(string toolUseId, string content, string parent = "tool-main") =>
        JsonSerializer.Serialize(new
        {
            type = "user",
            parent_tool_use_id = parent,
            message = new
            {
                role = "user",
                content = new[] { new { type = "tool_result", tool_use_id = toolUseId, content, is_error = false } },
            },
        });

    // Двойник D-H3A BLOCKER 1: IsAlive замирает на гейте теста (смерть приходит ровно
    // между проверкой живости и заявкой), после освобождения возвращает УСТАРЕВШЕЕ true —
    // та самая гонка «умер между проверкой и заявкой». IsAlive — ПОСЛЕДНЯЯ проверка
    // условия реюза перед ArmNewTurn: HasExited и подпись читаются раньше, и CleanupAsync
    // смерти успевает обнулить _lastSignature, если гонку ставить на HasExited.
    private sealed class RaceGateway : IQwenTurnGateway
    {
        public int StartCount;
        public readonly List<string> Ended = [];

        // Тест включает ПЕРЕД новым ходом: ровно первый вызов IsAlive замирает, дальше — факт.
        public bool BlockNextIsAlive;
        public ManualResetEventSlim IsAliveEntered { get; } = new(false);
        public ManualResetEventSlim ReleaseIsAlive { get; } = new(false);

        public QwenGatewayGrant Start(string ownerId, string sessionId, string? model)
        {
            var n = ++StartCount;
            return new QwenGatewayGrant($"turn-{n}", $"tok-{n}", null);
        }

        public void End(string turnId) { lock (Ended) Ended.Add(turnId); }

        public bool IsAlive(string turnId, string token)
        {
            if (BlockNextIsAlive)
            {
                BlockNextIsAlive = false;
                IsAliveEntered.Set();
                ReleaseIsAlive.Wait(TimeSpan.FromSeconds(10));
                return true; // устаревшая проверка: смерть пришлась на её ход
            }
            return true;
        }

        public (string? Provider, string? Model)? CurrentRoute(string turnId) => ("local-gw", "qwen-model-x");
    }

    // Двойник D-H3A BLOCKER 2: Start замирает на гейте теста (отмена приходит посреди
    // запуска), после освобождения возвращает хендл — процесс «поднялся».
    private sealed class BlockingStartSpawner : IQwenProcessSpawner
    {
        public readonly List<ProcessSpec> Started = [];
        public readonly List<FakeQwenHandle> Handles = [];
        public ManualResetEventSlim StartEntered { get; } = new(false);
        public ManualResetEventSlim ReleaseStart { get; } = new(false);

        public IQwenProcessHandle Start(ProcessSpec spec)
        {
            StartEntered.Set();
            ReleaseStart.Wait(TimeSpan.FromSeconds(10));
            var handle = new FakeQwenHandle();
            lock (Started) { Started.Add(spec); Handles.Add(handle); }
            return handle;
        }
    }

    // Двойник D-H3A BLOCKER 2: Start шлюза замирает на гейте теста (отмена приходит ДО
    // выдачи жетона).
    private sealed class BlockingGateway : IQwenTurnGateway
    {
        public ManualResetEventSlim StartEntered { get; } = new(false);
        public ManualResetEventSlim ReleaseStart { get; } = new(false);
        public readonly List<string> Ended = [];

        public QwenGatewayGrant Start(string ownerId, string sessionId, string? model)
        {
            StartEntered.Set();
            ReleaseStart.Wait(TimeSpan.FromSeconds(10));
            return new QwenGatewayGrant("turn-1", "tok-1", null);
        }

        public void End(string turnId) { lock (Ended) Ended.Add(turnId); }
        public bool IsAlive(string turnId, string token) => true;
        public (string? Provider, string? Model)? CurrentRoute(string turnId) => ("local-gw", "qwen-model-x");
    }

    // Двойник D3-H3A BLOCKER 2: отзыв жетона (End) замирает на гейте теста — уборка
    // (CleanupAsync) чужой смерти стопорится ДО DeleteRunSettings: запоздалая уборка
    // убитого прогона не имеет права удалить settings, записанные новым ходом (путь
    // фиксирован на профиль).
    private sealed class BlockingEndGateway : IQwenTurnGateway
    {
        private int _startCount;
        public ManualResetEventSlim EndEntered { get; } = new(false);
        public ManualResetEventSlim ReleaseEnd { get; } = new(false);
        public readonly List<string> Ended = [];

        public QwenGatewayGrant Start(string ownerId, string sessionId, string? model)
        {
            var n = Interlocked.Increment(ref _startCount);
            return new QwenGatewayGrant($"turn-{n}", $"tok-{n}", null);
        }

        public void End(string turnId)
        {
            EndEntered.Set();
            ReleaseEnd.Wait(TimeSpan.FromSeconds(10));
            lock (Ended) Ended.Add(turnId);
        }

        public bool IsAlive(string turnId, string token) => true;
        public (string? Provider, string? Model)? CurrentRoute(string turnId) => ("local-gw", "qwen-model-x");
    }

    // Двойник D-H3A BLOCKER 6: запуск всегда падает (нет бинаря) — settings с токеном к
    // этому моменту уже записаны.
    private sealed class FailingStartSpawner : IQwenProcessSpawner
    {
        public readonly List<ProcessSpec> Started = [];

        public IQwenProcessHandle Start(ProcessSpec spec)
        {
            lock (Started) Started.Add(spec);
            throw new InvalidOperationException("qwen: бинарь не найден (двойник D-H3A)");
        }
    }

    // Двойник D-H3A BLOCKER 6: отзыв жетона (End) взрывается — незащищённый отзыв проглотил
    // бы ошибку хода исключением.
    private sealed class ExplodingEndGateway : IQwenTurnGateway
    {
        public QwenGatewayGrant Start(string ownerId, string sessionId, string? model) =>
            new("turn-1", "tok-1", null);

        public void End(string turnId) => throw new ObjectDisposedException("двойник D-H3A: End шлюза взорвался");
        public bool IsAlive(string turnId, string token) => true;
        public (string? Provider, string? Model)? CurrentRoute(string turnId) => null;
    }

    [Fact]
    public async Task СмертьМеждуПроверкамиЖивогоПрогонаНовыйХодНеВиснет()
    {
        // D-H3A BLOCKER 1: проверки (!HasExited/IsAlive) и ArmNewTurn не атомарны — смерть
        // между ними потребляет DeathGate и разрешает СТАРЫЙ TurnTcs, новый TCS не разрешит
        // никто: вечное ожидание и замёрзший _turnLock. Ремонт: заявка и финализация смерти
        // атомарны под одним замком (attempt.DeathLock) — отказ отправляет ход на плановый
        // перезапуск, осиротевший TCS не ждётся.
        //
        // Гонка ставится на ПОСЛЕДНЮЮ проверку перед заявкой — IsAlive: HasExited и подпись
        // читаются раньше и уже прошли (процесс «жив», подпись совпала), смерть приходит на
        // замершем IsAlive, после освобождения проверка возвращает устаревший true. Гонка
        // на HasExited не годится: CleanupAsync смерти обнуляет _lastSignature, и условие
        // реюза проваливается на подписи при любом коде — тест ничего не проверял бы.
        var root = NewTempDir("qwen_dh3a_race_root");
        var profileBase = NewTempDir("qwen_dh3a_race_profile");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        var gateway = new RaceGateway();
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(new Session { Id = "sess-dh3a-race", Model = "m" },
                ctx, gateway, spawner, profileBase);

            // Ход 1 завершён результатом, процесс «жив» (реюз возможен).
            var send1 = session.SendMessageAsync("ход-один");
            await WaitUntilAsync(() => spawner.Started.Count == 1);
            var handleA = spawner.Handles[0];
            handleA.Out.Feed(InitLine("native-1"), ReplayLine(), ResultLine());
            await send1;

            // Ход 2: IsAlive замирает на гейте — смерть приходит ровно в этот момент.
            gateway.BlockNextIsAlive = true;
            var send2 = Task.Run(() => session.SendMessageAsync("ход-два"));
            gateway.IsAliveEntered.Wait(TimeSpan.FromSeconds(5))
                .Should().BeTrue("IsAlive должен был замереть на гейте теста");
            handleA.Die(0);
            handleA.Out.Close(); // питмер свободен: уборка не ждёт 5 секунд
            // Финализация смерти завершена: Exited в ленте (после CleanupAsync), DeathGate
            // потреблён, _lastSignature обнулён, старый TurnTcs разрешён путём смерти.
            await WaitUntilAsync(() => messages.OfType<ExitedMessage>().Any());

            // Освобождаем устаревшую проверку (IsAlive == true — прогон «жив»): спасти ход
            // может только атомарная заявка (отказ), иначе новый TCS осиротевает.
            gateway.ReleaseIsAlive.Set();

            // С ремонтом: ArmNewTurn отказывает (гейт потреблён) → плановый перезапуск →
            // новый процесс. Без ремонта: новый TCS осиротевает — перезапуска нет, ход виснет.
            await WaitUntilAsync(() => spawner.Started.Count == 2, 5000);
            var handleB = spawner.Handles[1];
            handleB.Out.Feed(InitLine("native-2"), ReplayLine(), ResultLine());
            handleB.Out.Close();
            var done = await Task.WhenAny(send2, Task.Delay(TimeSpan.FromSeconds(5)));
            done.Should().BeSameAs(send2,
                "после смерти ход обязан завершиться (перезапуск), а не ждать осиротевший TCS");
            await send2;

            spawner.Started.Should().HaveCount(2);
            messages.OfType<ResultMessage>().Should().HaveCount(2);
            messages.OfType<ErrorMessage>().Should().BeEmpty("смерть — жизненный цикл хода 1, не ошибка хода 2");
            messages.OfType<ExitedMessage>().Should().HaveCount(1);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    [Fact]
    public async Task ОтменаДоСтартаПроцессНеПоднимаетсяЖетонОтзывается()
    {
        // D-H3A BLOCKER 2 (проверка ДО старта): остановка/Dispose между постановкой хода и
        // выдачей жетона — процесс не поднимается (сироты нет), жетон отзывается, ход
        // завершается тихо (остановка уже заявлена пользователю маркером).
        var root = NewTempDir("qwen_dh3a_preabort_root");
        var profileBase = NewTempDir("qwen_dh3a_preabort_profile");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        var gateway = new BlockingGateway();
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(new Session { Id = "sess-dh3a-preabort", Model = "m" },
                ctx, gateway, spawner, profileBase);
            var send = Task.Run(() => session.SendMessageAsync("ход"));
            gateway.StartEntered.Wait(TimeSpan.FromSeconds(5))
                .Should().BeTrue("шлюз должен был замереть на гейте теста");

            await session.DisposeAsync();   // отмена в момент ожидания жетона
            gateway.ReleaseStart.Set();     // жетон выдан — проверка отмены должна поймать

            var done = await Task.WhenAny(send, Task.Delay(TimeSpan.FromSeconds(5)));
            done.Should().BeSameAs(send, "ход завершается после отмены, а не виснет");
            await send;

            spawner.Started.Should().BeEmpty("отмена до старта: ноль процессов");
            gateway.Ended.Should().Contain("turn-1", "выданный жетон отозван");
            Of<ErrorMessage>(messages).Should().BeEmpty("остановка уже заявлена — новой ошибки нет");
            Directory.Exists(Path.Combine(profileBase, "ccs-qwen", "sess-dh3a-preabort", ".qwen"))
                .Should().BeFalse("settings с токеном не записывались");
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    [Fact]
    public async Task ОтменаПослеСтартаДеревоУбиваетсяSettingsУдаляются()
    {
        // D-H3A BLOCKER 2 (откат ПОСЛЕ старта): убийство посреди _spawner.Start — новый
        // процесс уже жив, а _attempt не подменён: KillTree бьёт мимо, питмер выходит,
        // ход виснет, процесс — сирота. Откат: убить дерево, освободить хендл, удалить
        // settings, отозвать жетон.
        var root = NewTempDir("qwen_dh3a_postabort_root");
        var profileBase = NewTempDir("qwen_dh3a_postabort_profile");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new BlockingStartSpawner();
        var gateway = new FakeGateway();
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(new Session { Id = "sess-dh3a-postabort", Model = "m" },
                ctx, gateway, spawner, profileBase);
            var send = Task.Run(() => session.SendMessageAsync("ход"));
            spawner.StartEntered.Wait(TimeSpan.FromSeconds(5))
                .Should().BeTrue("спанер должен был замереть на гейте теста");

            await session.DisposeAsync();   // отмена посреди запуска
            spawner.ReleaseStart.Set();     // процесс «поднялся» — откат обязан поймать

            var done = await Task.WhenAny(send, Task.Delay(TimeSpan.FromSeconds(5)));
            done.Should().BeSameAs(send, "ход завершается после отката, а не виснет на процессе-сироте");
            await send;

            spawner.Started.Should().HaveCount(1);
            var handle = spawner.Handles[0];
            handle.KillTreeCalls.Should().Be(1, "только что поднятый процесс убит — сироты нет");
            handle.DisposeCalls.Should().Be(1);
            gateway.Ended.Should().Contain("turn-1");
            File.Exists(Path.Combine(profileBase, "ccs-qwen", "sess-dh3a-postabort", ".qwen", "settings.json"))
                .Should().BeFalse("отожванный токен не остаётся на диске");
            Of<ErrorMessage>(messages).Should().BeEmpty("остановка уже заявлена — новой ошибки нет");
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    // ─── D2-H3A · доработка по C-D-H3A: окно публикации _attempt (BLOCKER C2) ────────────────

    // Гонка ставится тестовым швом сессии (AfterPublishHook): поток хода замирает ровно
    // после публикации _attempt и до повторной проверки отмены — сюда ставятся
    // Interrupt/Dispose, те самые «внутрь окна публикации» (синхронный блок без await,
    // трассы сироты и потери остановки C-D-H3A).

    [Fact]
    public async Task ПрерываниеВОкнеПубликацииНовыйПроцессУбитОтветаНет()
    {
        // D2-H3A BLOCKER C2 (трасса потери остановки): Interrupt, попавший в окно
        // публикации _attempt, убивал СТАРЫЙ/пустой attempt — маркер «Ход остановлен»
        // стоял, а ход уходил в живой процесс и доводился до результата (полный ответ
        // в ленте рядом со стопом). Ремонт: повторная проверка отмены после публикации
        // с откатом — ход завершается тихо: в stdin ничего не записано, результата
        // в ленте нет, жетон отозван, settings с токеном удалён.
        var root = NewTempDir("qwen_d2h3a_pubwin_interrupt_root");
        var profileBase = NewTempDir("qwen_d2h3a_pubwin_interrupt_profile");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        var gateway = new FakeGateway();
        var entered = new ManualResetEventSlim(false);
        var release = new ManualResetEventSlim(false);
        QwenAttempt? published = null;
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(new Session { Id = "sess-d2h3a-pubint", Model = "m" },
                ctx, gateway, spawner, profileBase);
            session.AfterPublishHook = attempt =>
            {
                published = attempt;
                entered.Set();
                release.Wait(TimeSpan.FromSeconds(10));
            };
            var send = Task.Run(() => session.SendMessageAsync("ход"));
            entered.Wait(TimeSpan.FromSeconds(5))
                .Should().BeTrue("поток хода должен был замереть на шве публикации");

            // Прерывание ВНУТРИ окна публикации: _attempt уже опубликован — KillTree
            // бьёт ровно в новый процесс; маркер остановки поднят.
            session.Interrupt();
            release.Set();

            var done = await Task.WhenAny(send, Task.Delay(TimeSpan.FromSeconds(5)));
            done.Should().BeSameAs(send, "ход завершается откатом, а не уходит в живой процесс");
            await send;

            var handle = spawner.Handles[0];
            handle.KillTreeCalls.Should().BeGreaterThanOrEqualTo(1, "новый процесс убит — сироты нет");
            handle.StdinText.Should().BeEmpty("ход не записан в stdin — до процесса не дошёл");
            published!.ReaderTask.Should().BeNull("питмер не запущен — ход оборван до старта ридера");
            Of<ResultMessage>(messages).Should().BeEmpty("полного ответа после остановки нет");
            Of<TextDeltaMessage>(messages).Should().BeEmpty();
            Of<ErrorMessage>(messages).Should().BeEmpty("остановка уже заявлена — новой ошибки нет");
            gateway.Ended.Should().Contain("turn-1", "жетон отозван откатом");
            File.Exists(Path.Combine(profileBase, "ccs-qwen", "sess-d2h3a-pubint", ".qwen", "settings.json"))
                .Should().BeFalse("отожванный токен не остаётся на диске");

            // Уборка после теста (D3-H3A): смерть убитого прогона уже ПОТРЕБЛЕНА откатом
            // (SuppressExited + гейт через DeathLock + полная уборка + TurnTcs разрешён) —
            // запоздалый Die(0) — без эффектов: ни Exited, ни ошибки; DisposeAsync не ждёт
            // TurnTcs (прежняя фаза ждала ExitedMessage этой смерти — поведение заменено
            // направлением правки вердикта C-D2-H3A: откат гасит смерть до возврата).
            handle.Die(0);
            published!.TurnTcs.Task.IsCompleted.Should().BeTrue(
                "откат разрешает TCS убитой попытки до возврата — смерть не гонится с уборкой сессии");
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    [Fact]
    public async Task DisposeВОкнеПубликацииПроцессУбитСиротыНет()
    {
        // D2-H3A BLOCKER C2 (трасса сироты): Dispose, попавший в окно публикации, читал
        // СТАРЫЙ/пустой _attempt — убивал мимо, DisposeAsync возвращался, новый процесс
        // оставался жив (ридер падал бы на отменённом _cts, убивать было некому).
        // Ремонт: повторная проверка отмены после публикации — процесс убит, сироты нет,
        // DisposeAsync вернулся после убийства, ход не дошёл до записи в stdin.
        var root = NewTempDir("qwen_d2h3a_pubwin_dispose_root");
        var profileBase = NewTempDir("qwen_d2h3a_pubwin_dispose_profile");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        var gateway = new FakeGateway();
        var entered = new ManualResetEventSlim(false);
        var release = new ManualResetEventSlim(false);
        QwenAttempt? published = null;
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(new Session { Id = "sess-d2h3a-pubdisp", Model = "m" },
                ctx, gateway, spawner, profileBase);
            session.AfterPublishHook = attempt =>
            {
                published = attempt;
                entered.Set();
                release.Wait(TimeSpan.FromSeconds(10));
            };
            var send = Task.Run(() => session.SendMessageAsync("ход"));
            entered.Wait(TimeSpan.FromSeconds(5))
                .Should().BeTrue("поток хода должен был замереть на шве публикации");

            // Dispose ВНУТРИ окна публикации: _attempt опубликован — убийство бьёт в
            // новый процесс; DisposeAsync ждёт TurnTcs (разрешит путь смерти).
            var dispose = Task.Run(async () => await session.DisposeAsync());
            var handle = spawner.Handles[0];
            await WaitUntilAsync(() => handle.KillTreeCalls >= 1);
            handle.Die(0);
            var disposeDone = await Task.WhenAny(dispose, Task.Delay(TimeSpan.FromSeconds(5)));
            disposeDone.Should().BeSameAs(dispose, "DisposeAsync возвращается после убийства, а не виснет");
            await dispose;

            // Поток хода освобождается: повторная проверка отмены после публикации
            // закрывает откат (процесс уже мёртв — убийство идемпотентно).
            release.Set();
            var done = await Task.WhenAny(send, Task.Delay(TimeSpan.FromSeconds(5)));
            done.Should().BeSameAs(send, "ход завершается откатом, а не виснет на сироте");
            await send;

            handle.KillTreeCalls.Should().BeGreaterThanOrEqualTo(1, "новый процесс убит — сироты нет");
            handle.StdinText.Should().BeEmpty("ход не записан в stdin — до процесса не дошёл");
            published!.ReaderTask.Should().BeNull("питмер не запущен — ридер не осиротел на отменённом _cts");
            Of<ResultMessage>(messages).Should().BeEmpty("хода не было — результата нет");
            Of<TextDeltaMessage>(messages).Should().BeEmpty();
            Of<ErrorMessage>(messages).Should().BeEmpty("смерть при Dispose ожидаема — ошибки нет");
            gateway.Ended.Should().Contain("turn-1", "жетон отозван");
            File.Exists(Path.Combine(profileBase, "ccs-qwen", "sess-d2h3a-pubdisp", ".qwen", "settings.json"))
                .Should().BeFalse("отожванный токен не остаётся на диске");
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    // ─── D3-H3A · доработка по C-D2-H3A: смерть убитой попытки до возврата ─────────────────────

    [Fact]
    public async Task СтопВОкнеПубликацииИСообщениеВОчередиСледующийХодБезЛожнойОшибкиИExited()
    {
        // D3-H3A BLOCKER 1 (кандидат 3 вердикта C-D2-H3A): откат тихой отмены возвращал ход
        // с непотреблённым гейтом смерти и без SuppressExited при активной подписке Exited —
        // убитый-but-не-прибранный attempt оставался текущим. Сценарий из вердикта: стоп в
        // окне публикации + сообщение в очереди. Следующий ход сбрасывает маркер (:513), и
        // запоздалая смерть убитого забирала гейт с состоянием interruptedByUser=false,
        // turnWasActive=true → ложная ошибка «Процесс модели завершился во время хода» +
        // Exited посреди штатно доходящего до результата хода. Ремонт: откат потребляет
        // смерть до возврата (SuppressExited + гейт через DeathLock + полная уборка +
        // TurnTcs), убитый attempt не остаётся текущим — запоздалый Exited без эффектов.
        var root = NewTempDir("qwen_d3h3a_queue_root");
        var profileBase = NewTempDir("qwen_d3h3a_queue_profile");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        var gateway = new FakeGateway();
        var entered = new ManualResetEventSlim(false);
        var release = new ManualResetEventSlim(false);
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(new Session { Id = "sess-d3h3a-queue", Model = "m" },
                ctx, gateway, spawner, profileBase);
            session.AfterPublishHook = attempt =>
            {
                entered.Set();
                release.Wait(TimeSpan.FromSeconds(10));
            };
            var send1 = Task.Run(() => session.SendMessageAsync("ход-один"));
            entered.Wait(TimeSpan.FromSeconds(5))
                .Should().BeTrue("поток хода должен был замереть на шве публикации");

            // Стоп ВНУТРИ окна публикации + сообщение в очереди: второй ход встаёт на
            // _turnLock, пока первый откатывается.
            session.Interrupt();
            var send2 = Task.Run(() => session.SendMessageAsync("ход-два"));
            release.Set();
            await send1;

            // Следующий ход уходит в НОВЫЙ процесс (убитый не текущий и не реюзится);
            // без ремонта он писал бы stdin убитого прогона (реюз по IsAlive-двойника).
            await WaitUntilAsync(() => spawner.Started.Count == 2 || spawner.Handles[0].StdinText.Length > 0);
            var handleA = spawner.Handles[0];

            // Запоздалая смерть убитого прогона — после начала следующего хода (маркер уже
            // сброшен): ровно то окно, где без ремонта прилетали ложная ошибка и Exited.
            handleA.Die(0);
            await Task.Delay(150); // окно стабилизации: запоздалая финализация успела бы заявить

            spawner.Started.Should().HaveCount(2,
                "следующий ход уходит в новый процесс, а не реюзит убитый откатом");
            handleA.StdinText.Should().BeEmpty("убитый прогон не получил следующий ход");
            Of<ErrorMessage>(messages).Should().BeEmpty(
                "смерть убитой попытки потреблена откатом — ложной ошибки следующего хода нет");
            Of<ExitedMessage>(messages).Should().BeEmpty(
                "смерть убитой попытки тихая — Exited посреди живого хода не рапортует");

            // Следующий ход штатно доходит до результата.
            var handleB = spawner.Handles[1];
            handleB.Out.Feed(InitLine("native-2"), ReplayLine(), ResultLine());
            handleB.Out.Close();
            var done = await Task.WhenAny(send2, Task.Delay(TimeSpan.FromSeconds(5)));
            done.Should().BeSameAs(send2, "следующий ход завершается штатно");
            await send2;
            Of<ResultMessage>(messages).Should().HaveCount(1, "следующий ход дошёл до результата");
            Of<ErrorMessage>(messages).Should().BeEmpty();
            Of<ExitedMessage>(messages).Should().BeEmpty();
        }
        finally
        {
            release.Set();
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    [Fact]
    public async Task ЗапоздалыйCleanupНеУдаляетSettingsСледующегоХода()
    {
        // D3-H3A BLOCKER 2 (кандидат 6 вердикта C-D2-H3A): путь settings фиксирован на
        // профиль (WriteRunSettings) — запоздалый CleanupAsync убитого прогона удалял тот
        // же файл, уже записанный новым ходом: новый процесс оставался без settings / с
        // отозванным токеном. В вердикте: «новый ход при потреблённом чужом гейте не ждёт
        // (:938 ранний return), записывает settings, а старый CleanupAsync удаляет тот же
        // файл уже после записи». Ремонт: запоздалый заявитель FinalizeDeathAsync (откат,
        // путь перезапуска) ждёт ЗАВЕРШЕНИЯ чужой финализации (FinalizedTcs разрешается
        // в finally после CleanupAsync) — до конца уборки новый ход неступает.
        //
        // Гонка ставится двойником шлюза: End замирает — уборка ЧУЖОЙ смерти (гейт уже
        // потреблён отложенным Exited) стопорится ДО DeleteRunSettings.
        var root = NewTempDir("qwen_d3h3a_cleanup_root");
        var profileBase = NewTempDir("qwen_d3h3a_cleanup_profile");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        var gateway = new BlockingEndGateway();
        var entered = new ManualResetEventSlim(false);
        var release = new ManualResetEventSlim(false);
        var info = new Session { Id = "sess-d3h3a-cleanup", Model = "m" };
        var settingsPath = Path.Combine(profileBase, "ccs-qwen", info.Id, ".qwen", "settings.json");
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(info, ctx, gateway, spawner, profileBase);
            session.AfterPublishHook = attempt =>
            {
                entered.Set();
                release.Wait(TimeSpan.FromSeconds(10));
            };
            var send1 = Task.Run(() => session.SendMessageAsync("ход-один"));
            entered.Wait(TimeSpan.FromSeconds(5))
                .Should().BeTrue("поток хода должен был замереть на шве публикации");

            // Чужая смерть забирает гейт РАНЬШЕ отката; её уборка стопорится на End —
            // до DeleteRunSettings. Die с отдельного потока: реальный Exited приходит
            // из потока событий, а не из потока теста.
            session.Interrupt();
            var handleA = spawner.Handles[0];
            var die = Task.Run(() => handleA.Die(0));
            await WaitUntilAsync(() => gateway.EndEntered.IsSet);

            // Сообщение в очереди + освобождение окна публикации: первый ход откатывается.
            var send2 = Task.Run(() => session.SendMessageAsync("ход-два"));
            release.Set();

            // С ремонтом: send1 НЕ возвращается, пока чужая уборка не завершена (откат ждёт
            // FinalizedTcs) — следующий ход стоит на _turnLock, settings не записаны.
            // Без ремонта: откат возвратся сразу, следующий ход обогнал бы стопоренную уборку.
            var send1Done = await Task.WhenAny(send1, Task.Delay(TimeSpan.FromMilliseconds(300)));
            send1Done.Should().NotBeSameAs(send1,
                "откат не возвращается, пока уборка чужой смерти не завершена (FinalizedTcs)");
            spawner.Started.Should().HaveCount(1,
                "следующий ход не обогнал стопоренную уборку");

            // Уборка разрешена: End отпущен — чужая смерть удаляет СВОИ settings и
            // завершает финализацию; откат и следующий ход идут штатно.
            gateway.ReleaseEnd.Set();
            await send1;
            await WaitUntilAsync(() => spawner.Started.Count == 2);

            var handleB = spawner.Handles[1];
            handleB.Out.Feed(InitLine("native-2"), ReplayLine(), ResultLine());
            handleB.Out.Close();
            var done = await Task.WhenAny(send2, Task.Delay(TimeSpan.FromSeconds(5)));
            done.Should().BeSameAs(send2, "следующий ход завершается штатно");
            await send2;

            // Конечное состояние: файл жив и принадлежит СЛЕДУЮЩЕМУ ходу (запоздалая
            // уборка удалила свой файл до записи нового — не после), ход дошёл до результата.
            File.Exists(settingsPath).Should().BeTrue(
                "запоздалая уборка не удалила settings следующего хода");
            File.ReadAllText(settingsPath).Should().Contain("tok-2",
                "файл — следующего хода: реальный токен жетона turn-2");
            Of<ErrorMessage>(messages).Should().BeEmpty(
                "смерть убитой попытки (маркер остановки читался до сброса) — ложной ошибки нет");
            Of<ResultMessage>(messages).Should().HaveCount(1);
            die.Exception.Should().BeNull("отложенная смерть не падает");
        }
        finally
        {
            release.Set();
            gateway.ReleaseEnd.Set();
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    [Fact]
    public void РидерКадрыСубагентаНеСмешиваютсяСОсновнымПотокомИслотом()
    {
        // D-H3A BLOCKER 4: _blocks был общим, parent-фильтра нет — content_block_start
        // сабагента ПЕРЕЗАПИСЫВАЛ слот основного блока (тот же индекс), а ToolInputDelta /
        // ToolResults уходили в основную ленту под чужим id. Ремонт: кадры сабагента
        // (parent_tool_use_id) отсекаются на входе ридера (эталон ClaudeSession.cs:8354-8355).
        var reader = new QwenStreamReader();

        // Основной агент: блок tool_use на индексе 0 — карточка есть.
        reader.ParseLine(ToolUseStartLine(0, "tool-main", "Read")).OfType<QwenFrame.ToolUseStart>()
            .Should().HaveCount(1);
        // Сабагент на ТОМ ЖЕ индексе: чужой контекст — отсечён на входе, слот не занят.
        reader.ParseLine(SubAgentToolUseStartLine(0, "tool-sub", "Task", "tool-main"))
            .Should().BeEmpty("стрим-события сабагента не входят в основной прогон");

        // Дельта входа основного агента: накопленный JSON под СВОИМ id (слот цел — сабагент
        // его не перезаписал).
        var d1 = reader.ParseLine(ToolInputDeltaLine(0, "{\"path\":")).OfType<QwenFrame.ToolInputDelta>().Single();
        d1.ToolUseId.Should().Be("tool-main");
        d1.PartialJson.Should().Be("{\"path\":");
        // Дельта сабагента на том же индексе — не трогает слот основного.
        reader.ParseLine(SubAgentToolInputDeltaLine(0, "{\"cmd\":\"ls\"}")).Should().BeEmpty();
        reader.ParseLine(ToolInputDeltaLine(0, "\"a.txt\"}")).OfType<QwenFrame.ToolInputDelta>()
            .Last().PartialJson.Should().Be("{\"path\":\"a.txt\"}",
                "накопление основного слота не сбито чужим контентом");

        // tool_result сабагента (user-кадр с parent) — не в основной ленте; основной — есть.
        reader.ParseLine(SubAgentToolResultLine("tool-sub", "вывод сабагента")).Should().BeEmpty();
        var results = reader.ParseLine(ToolResultLine("tool-main", "содержимое файла"))
            .OfType<QwenFrame.ToolResults>().ToList();
        results.Should().HaveCount(1);
        results[0].Items.Single().ToolUseId.Should().Be("tool-main");
    }

    [Fact]
    public async Task ПрерываниеИСледующийХодЛожнаяОшибкаНеРапортует()
    {
        // D-H3A BLOCKER 5: _interruptedByUser сбрасывается новым SendMessageAsync раньше,
        // чем старая финализация смерти его прочитает (окно до 5 с — CleanupAsync ждёт
        // питмер) → ложная ошибка «завершился во время хода» на ОЖИДАЕМУЮ смерть. Ремонт:
        // маркер читается ДО CleanupAsync (эталон ClaudeSession.cs:6288-6295).
        var root = NewTempDir("qwen_dh3a_interrupt_root");
        var profileBase = NewTempDir("qwen_dh3a_interrupt_profile");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        var gateway = new FakeGateway();
        var info = new Session { Id = "sess-dh3a-interrupt", Model = "m" };
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(info, ctx, gateway, spawner, profileBase);
            var send1 = session.SendMessageAsync("ход-один");
            await WaitUntilAsync(() => spawner.Started.Count == 1);
            var handle = spawner.Handles[0];
            handle.Out.Feed(InitLine(), ReplayLine()); // ход идёт

            // Стоп + смерть процесса: финализация смерти пошла (CleanupAsync ждёт питмер).
            session.Interrupt();
            handle.Die(1);
            // Ждём начала уборки (KillTree от CleanupAsync — второй): маркер при ремонте
            // прочитан ДО этого момента, при старом коде — после.
            await WaitUntilAsync(() => handle.KillTreeCalls >= 2);

            // Новый ход ДО завершения старой финализации: сбрасывает маркер (первые строки
            // SendMessageAsync) и встаёт на _turnLock (занят ходом 1). Тестовый шов
            // подтверждает: маркер уже сброшен.
            var send2 = Task.Run(() => session.SendMessageAsync("ход-два"));
            await WaitUntilAsync(() => !session.InterruptedByUserMarker);

            // Освобождаем старого питмера: уборка завершится, финализация дойдёт до ветки
            // ошибки — ровно там, где старый код читал маркер.
            handle.Out.Close();
            await send1;

            // С ремонтом: маркер прочитан до уборки (true) — смерть от остановки ожидаема,
            // ложной ошибки нет. Без ремонта: чтение после уборки (false) — появилась бы
            // «Процесс модели завершился во время хода».
            messages.OfType<ErrorMessage>().Should().BeEmpty(
                "смерть — остановка пользователя, маркер читается до CleanupAsync");
            messages.OfType<ExitedMessage>().Should().HaveCount(1);

            // Ход 2 — плановый запуск на новом прогоне (прогон A убран).
            await WaitUntilAsync(() => spawner.Started.Count == 2);
            var handleB = spawner.Handles[1];
            handleB.Out.Feed(InitLine("native-2"), ReplayLine(), ResultLine());
            handleB.Out.Close();
            await send2;
            messages.OfType<ResultMessage>().Should().HaveCount(1);
            messages.OfType<ErrorMessage>().Should().BeEmpty();
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    [Fact]
    public async Task СбойЗапускаSettingsСТокеномУдаляютсяИЖетонОтзывается()
    {
        // D-H3A BLOCKER 6: при сбое _spawner.Start settings.json с реальным токеном оставался
        // на диске; незащищённый _gateway.End проглатывал ошибку хода исключением. Ремонт:
        // файл удаляется на каждом раннем выходе, отзыв защищён.
        var root = NewTempDir("qwen_dh3a_launchfail_root");
        var profileBase = NewTempDir("qwen_dh3a_launchfail_profile");
        var messages = new ConcurrentQueue<ServerMessage>();
        var gateway = new FakeGateway();
        var info = new Session { Id = "sess-dh3a-launchfail", Model = "m" };
        try
        {
            // Сценарий 1: запуск падает — settings с токеном удалены, жетон отозван, ход
            // завершён явной ошибкой.
            var spawner = new FailingStartSpawner();
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using (var session = new QwenSession(info, ctx, gateway, spawner, profileBase))
                await session.SendMessageAsync("ход");

            var settingsPath = Path.Combine(profileBase, "ccs-qwen", info.Id, ".qwen", "settings.json");
            spawner.Started.Should().HaveCount(1, "запуск пытался — settings были записаны");
            File.Exists(settingsPath).Should().BeFalse("settings.json с реальным токеном удалён при сбое запуска");
            gateway.Ended.Should().Contain("turn-1");
            Of<ErrorMessage>(messages).Single().Text.Should().Contain("не запустился");

            // Сценарий 2: отзыв (End) взрывается — ошибка хода всё равно доставлена,
            // исключение из SendMessageAsync не вылетает.
            messages.Clear();
            var ctx2 = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using (var session2 = new QwenSession(info, ctx2, new ExplodingEndGateway(),
                         new FailingStartSpawner(), profileBase))
                await session2.SendMessageAsync("ход");
            Of<ErrorMessage>(messages).Single().Text.Should().Contain("не запустился");
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }
}