using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using System.Threading.Channels;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Claude;
using ClaudeHomeServer.Services.Llm.Gateway;
using ClaudeHomeServer.Services.Llm.OpenCode;
using ClaudeHomeServer.Services.Llm.Qwen;
using ClaudeHomeServer.Services.Turn;
using ClaudeHomeServer.Tests.Services.Gateway;
using FluentAssertions;
using Xunit;

namespace ClaudeHomeServer.Tests.Services;

// ХАРН H6W · Переключатели пяти серий в адаптерах Qwen Code и OpenCode V2 (эпик c4946503).
//
// Режим инструментов серии — ЯВНЫЙ параметр запуска (LlmSessionContext.HarnessToolMode,
// хвостовой параметр снимка): фабрика проверяет пару «движок ↔ режим» ДО создания адаптера,
// адаптеры валидируют свой допуск повторно в конструкторах. По умолчанию (null) — ноль
// отличий от прежнего поведения: базовые секции конфигов не меняются (байтовые сравнения
// ниже), секции серий пишутся только при явном режиме.
//
// Оси (критерии приёмки карточки):
//  c1 — серия явный параметр контекста; без серии 0 отличий: Qwen settings.json
//       байт-в-байт с прежней формой (независимая пересборка анонимного payload'а в тесте),
//       OpenCode BuildConfigJson(codeMode:false) байт-в-байт с прежней формой, Claude-аргументы
//       хода при null и «native» совпадают (нормализация per-run путей — см. ScrubArgs);
//  c2 — обе Qwen-серии: tools.toolSearch (eager:[] — отложенные схемы за мостом,
//       settingsSchema.ts:3512) и tools.eager (built-in словарь в первом запросе), ЯВНЫЕ
//       списки MCP (notes/tasks/knowledge + crowd-снимок реестра, alwaysLoadTools: true),
//       ограничение субагентов (agents.crossSessionMessaging:false, settingsSchema.ts:4055);
//       серии 4/5 OpenCode — ОДИН и тот же список серверов, различие только в codemode;
//  c3 — в code-mode каждая MCP-операция — отдельная карточка прав (PermissionRequestMessage
//       на requestId, тот же конвейер, что у codemode:false); отказ/просрочка/чужой вызов —
//       ноль исполненных действий; конфиги серий НЕ содержат секции permissions (режим
//       прав не расширяет); отложенная схема — не запрет (toolSearch.enabled:true, мост
//       tool_search+tool_call зарегистрирован — settingsSchema.ts:3512);
//  конкурентность — HarnessSeriesRace: два одновременных хода разных серий одного движка
//       получают каждый свой per-run конфиг; поздний ответ и перезапуск серию живого
//       хода не подменяют (снимок запуска неизменяем).
//
// Реального CLI в тестах НЕТ (двойники процесса/шлюза/контрольной плоскости, как в
// QwenStreamTests/OpenCodeProcessTests/OpenCodeControlTests): живая поверхность — H6L/H6P.
// Честная граница (D15-H6W, minor вердикта C-H6W кандидат 5): тесты серий Code Mode
// (СерияCodeMode_McpОперацииКарточкиОтказИПросрочкаНоль) доказывают CCS-ПРОВОДКУ —
// конвейер адаптера на двойнике тега (карточки, дедупликация, просрочка, чужой потомок
// — ноль POST); ПОВЕДЕНИЕ ТЕГА (Code Mode VM, имена built-in) ими не проверяется и
// относится к живой проверке H6P. На стенде политика allow-all (агент Build) — карточек
// разрешений в живых прогонах серий 4/5 не появится; двойник здесь проверяет адаптер CCS.
// Трасса прав (решение карточки 3703f9fb): вложенный вызов идёт через тот же ЛИСТОВОЙ
// permission.assert (tool/mcp.ts:105; цепочка codemode/tool.ts:748 → tool.ts:665-666 →
// 363-385 → 314-334 → tool/runtime.ts:96); codemode/tool.ts:745 permission.nested —
// АТРИБУЦИЯ вызова (permission.ts:172-176, 236-246), не проверка. Допуск серии-5 —
// решение карточки 3703f9fb (равная по замеру, отдельная по вердикту);
// машиночитаемая пометка — HarnessToolModes.OpenCodeCodeModeAdmission.
public class HarnessSeriesTests : IDisposable
{
    private readonly List<Process> _processes = [];

    public void Dispose()
    {
        foreach (var p in _processes)
        {
            try { if (!p.HasExited) p.Kill(entireProcessTree: true); } catch { /* уже мёртв */ }
            ProcessTestCleanup.SafeDispose(p);
        }
    }

    // ─── Двойники Qwen (образец QwenStreamTests; те же швы IQwenTurnGateway/Spawner) ────────

    private sealed class FakeStdout : TextReader
    {
        private readonly Channel<string> _ch = Channel.CreateUnbounded<string>();
        public void Feed(params string[] lines) { foreach (var l in lines) _ch.Writer.TryWrite(l); }
        public void Close() => _ch.Writer.TryComplete();
        public override ValueTask<string?> ReadLineAsync(CancellationToken ct) => ReadCoreAsync(ct);
        private async ValueTask<string?> ReadCoreAsync(CancellationToken ct)
        {
            try { return await _ch.Reader.ReadAsync(ct); }
            catch (ChannelClosedException) { return null; }
        }
        public override int Read() => throw new NotSupportedException();
        public override int Read(char[] buffer, int index, int count) => throw new NotSupportedException();
    }

    private sealed class FakeQwenHandle : IQwenProcessHandle
    {
        private event Action<int?>? ExitedInternal;
        public FakeStdout Out { get; } = new();
        public StringWriter In { get; } = new();
        public TextReader Stdout => Out;
        public TextWriter Stdin => In;
        public bool HasExited { get; private set; }
        public int? ExitCode { get; private set; }
        public string? StderrTail { get; set; }
        public event Action<int?>? Exited { add => ExitedInternal += value; remove => ExitedInternal -= value; }
        public void KillTree() { }
        public void DisposeHandle() { }
        public void Die(int? code = 0)
        {
            if (HasExited) return;
            HasExited = true;
            ExitCode = code;
            ExitedInternal?.Invoke(code);
        }
        public string StdinText => In.ToString();
    }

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
        // Хендл по id сессии запуска (гонка двух серий: порядок спавна не детерминирован).
        public FakeQwenHandle HandleOf(string sessionId)
        {
            lock (Started)
            {
                var i = Started.FindIndex(s => s.SessionId == sessionId);
                return i < 0 ? throw new InvalidOperationException($"Запуск «{sessionId}» не стартовал") : Handles[i];
            }
        }
    }

    private sealed class FakeGateway : IQwenTurnGateway
    {
        private int _n;
        public QwenGatewayGrant Start(string ownerId, string sessionId, string? model)
        {
            var n = Interlocked.Increment(ref _n);
            return new QwenGatewayGrant($"turn-{n}", $"tok-{n}", null);
        }
        public void End(string turnId) { }
        public bool IsAlive(string turnId, string token) => true;
        public (string? Provider, string? Model)? CurrentRoute(string turnId) => ("local-gw", "qwen-model-x");
    }

    // ─── Хелперы ─────────────────────────────────────────────────────────────────────────────

    // Контекст хода: Qwen-серии требуют явные списки MCP — поданы ВСЕ источники
    // (tasks/notes/dify + реестр с http- и stdio-записями crowd-снимка).
    // useHttp/httpMcpEnabled (D15-H6W, minor вердикта C-H6W кандидат 1): продуктовые
    // серверы серий ЖЁСТКО гейтуются http-гейтом продукта (UseHttp контекста && живой
    // рубильник HttpMcpEnabledProvider) — по умолчанию гейт открыт (UseHttp:true,
    // провайдер рубильника null — «включён», конвенция LlmSessionContext).
    private static LlmSessionContext Ctx(string root, Func<ServerMessage, Task> onMessage,
        string? toolMode = null, bool withMcp = true, bool useHttp = true,
        bool? httpMcpEnabled = null) =>
        new(RootPath: root,
            OnMessage: onMessage,
            RawSystemPrompt: "СЛОЙ-ПЕРСОНЫ",
            BuiltInSystemPrompt: "СЛОЙ-БИЛТ-ИН",
            PermissionRules: null,
            HttpMcpEnabledProvider: httpMcpEnabled is { } httpOn ? () => httpOn : null,
            TasksMcp: withMcp ? new TasksMcpContext("http://ccs-gw.test:5000", () => "tok-tasks", "proj-1", UseHttp: useHttp) : null,
            NotesMcp: withMcp ? new NotesMcpContext("http://ccs-gw.test:5000", () => "tok-notes", "proj-1", UseHttp: useHttp) : null,
            DifyMcp: withMcp
                ? new DifyMcpContext("http://ccs-gw.test:5000", "https://dify.test", "dify-key", () => "tok-dify", UseHttp: useHttp)
                : null,
            ExternalMcpProvider: withMcp
                ? () => new ExternalMcpContext([
                    new ExternalMcpServer("crowd-http", "http", null, [],
                        new Dictionary<string, string>(), "http://crowd.test/mcp",
                        new Dictionary<string, string> { ["X-Crowd"] = "1" }, false, 1),
                    // stdio-запись реестра серия НЕ объявляет (изолированный профиль её
                    // не исполнит — fail-closed, HarnessSeriesMcp.Build).
                    new ExternalMcpServer("crowd-stdio", "stdio", "node", ["x.js"],
                        new Dictionary<string, string>(), null,
                        new Dictionary<string, string>(), false, 1),
                ])
                : null)
        { OwnerId = "owner-qwen", LlmGatewayApiUrl = "http://127.0.0.1:9", HarnessToolMode = toolMode };

    private static string NewTempDir(string prefix)
    {
        var dir = Path.Combine(Path.GetTempPath(), prefix + "_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        return dir;
    }

    private static async Task WaitUntilAsync(Func<bool> condition, int timeoutMs = 5000)
    {
        var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        while (!condition() && DateTime.UtcNow < deadline) await Task.Delay(20);
        condition().Should().BeTrue("асинхронное ожидание уложилось в дедлайн");
    }

    // Кадры wire-протокола тега v0.29.10 (образец QwenStreamTests).
    private static string InitLine(string sessionId = "native-1") => JsonSerializer.Serialize(new
    {
        type = "system", subtype = "init", session_id = sessionId, model = "qwen-model-x",
        cwd = "/work", permissionMode = "default",
        tools = new[] { "read_file", "run_shell_command" },
        mcp_servers = Array.Empty<object>(), protocol_version = "1",
    });

    private static string ReplayLine(string uuid = "cmd-uuid-1", string sessionId = "native-1") =>
        JsonSerializer.Serialize(new
        {
            type = "user",
            message = new { role = "user", content = new[] { new { type = "text", text = "ход" } } },
            session_id = sessionId, uuid, isReplay = true,
        });

    private static string ResultLine(string result = "готово") => JsonSerializer.Serialize(new
    {
        type = "result", subtype = "success", is_error = false, duration_ms = 100,
        duration_api_ms = 80, num_turns = 1, result,
        usage = new { input_tokens = 10, output_tokens = 5, cache_read_input_tokens = 0, cache_creation_input_tokens = 0 },
        total_cost_usd = 0.0,
    });

    // Прогон одного хода Qwen-сессии на двойниках до result-кадра.
    private static async Task DriveTurnAsync(QwenSession session, FakeSpawner spawner,
        string sessionId, string text = "задача", string nativeId = "native-1")
    {
        var send = session.SendMessageAsync(text);
        await WaitUntilAsync(() => spawner.Started.Count > 0);
        var handle = spawner.HandleOf(sessionId);
        handle.Out.Feed(InitLine(nativeId), ReplayLine(sessionId: nativeId), ResultLine());
        handle.Out.Close();
        await send;
    }

    // ─── c1: 0 отличий без серии (байтовые сравнения трёх движков) ────────────────────────────

    // Qwen: settings.json per-run прогона при HarnessToolMode=null БАЙТ-В-БАЙТ равен
    // прежней форме — независимая пересборка анонимного payload'а ДО H6W (тот же порядок
    // ключей modelProviders→security→model→privacy), а не вызов продакшн-кода.
    [Fact]
    public async Task ВнеСерииQwen_SettingsБайтВБайтСПрежнейФормой()
    {
        var root = NewTempDir("hs_c1_qwen_root");
        var profileBase = NewTempDir("hs_c1_qwen_profile");
        var spawner = new FakeSpawner();
        var info = new Session { Id = "sess-c1-qwen", Model = "qwen3-coder" };
        try
        {
            var ctx = Ctx(root, _ => Task.CompletedTask, toolMode: null, withMcp: false);
            await using var session = new QwenSession(info, ctx, new FakeGateway(), spawner, profileBase);
            await DriveTurnAsync(session, spawner, "sess-c1-qwen");

            var settingsPath = Path.Combine(profileBase, "ccs-qwen", "sess-c1-qwen", ".qwen", "settings.json");
            File.Exists(settingsPath).Should().BeTrue();
            var actual = File.ReadAllText(settingsPath);

            // Независимая пересборка прежней формы (BuildSettingsJson до H6W): реальные
            // жетоны хода (заглушки подменяются WriteRunSettings), тот же порядок ключей.
            var legacy = JsonSerializer.Serialize(new
            {
                modelProviders = new
                {
                    anthropic = new[]
                    {
                        new
                        {
                            id = "qwen3-coder",
                            envKey = "ANTHROPIC_AUTH_TOKEN",
                            baseUrl = "http://127.0.0.1:9/gw/t/turn-1/llm",
                            generationConfig = new
                            {
                                customHeaders = new Dictionary<string, string>
                                {
                                    [ClaudeHomeServer.Services.Llm.Gateway.TurnTokenEndpointFilter.HeaderName] =
                                        "tok-1",
                                },
                            },
                        },
                    },
                },
                security = new { auth = new { selectedType = "anthropic" } },
                model = new { name = "qwen3-coder" },
                privacy = new { usageStatisticsEnabled = false },
            }, new JsonSerializerOptions { WriteIndented = true });

            actual.Should().Be(legacy,
                "без серии H6W конфиг хода не меняется НИ НА ОДИН символ (c1: 0 отличий)");
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    // OpenCode: BuildConfigJson(codeMode:false) БАЙТ-В-БАЙТ равен прежней форме H4B
    // (независимая пересборка словаря в тесте, codemode:false зашит в формулу).
    [Fact]
    public void ВнеСерииOpenCode_КонфигБайтВБайтСПрежнейФормой()
    {
        var legacy = JsonSerializer.Serialize(new Dictionary<string, object>
        {
            ["$schema"] = "https://opencode.ai/config.json",
            ["providers"] = new Dictionary<string, object>
            {
                [OpenCodeContract.ProviderKey] = new Dictionary<string, object>
                {
                    ["package"] = "@ai-sdk/anthropic",
                    ["name"] = "CCS LLM Gateway",
                    ["settings"] = new Dictionary<string, object>
                    {
                        ["baseURL"] = "http://gw.test/gw/t/turn-1/llm/v1",
                        ["apiKey"] = "ccs-turn-placeholder",
                    },
                    ["headers"] = new Dictionary<string, string> { ["X-Turn-Token"] = "tok-1" },
                    ["models"] = new Dictionary<string, object> { ["deepseek-v4-flash"] = new { } },
                },
            },
            ["model"] = OpenCodeContract.ProviderKey + "/deepseek-v4-flash",
            ["mcp"] = new Dictionary<string, object>
            {
                ["servers"] = new Dictionary<string, object>
                {
                    ["tasks"] = new Dictionary<string, object>
                    {
                        ["type"] = "remote",
                        ["url"] = "http://mcp.test/mcp",
                        ["codemode"] = false,
                    },
                },
            },
        }, OpenCodeJson.Indented);

        var actual = OpenCodeProcess.BuildConfigJson("http://gw.test/gw/t/turn-1/llm", "tok-1",
            "deepseek-v4-flash",
            new Dictionary<string, OpenCodeMcpServer>
            {
                ["tasks"] = new("http://mcp.test/mcp"),
            },
            codeMode: false);

        actual.Should().Be(legacy, "серия codemode:false (умолчание H6W) — прежняя форма H4B");
    }

    // Claude: аргументы хода при HarnessToolMode=null и "native" совпадают (режим серии
    // эталону не передаётся — ClaudeSession HarnessToolMode не читает; per-run пути
    // нормализуются, ScrubArgs).
    [Fact]
    public async Task СерияNative_Claude_АргументыБезРежимаСовпадают()
    {
        var argsNull = await RunClaudeArgsAsync(toolMode: null);
        var argsNative = await RunClaudeArgsAsync(toolMode: HarnessToolModes.Native);
        argsNative.Should().Equal(argsNull,
            "эталонная серия-1 не меняет аргументы CLI: ClaudeSession не читает HarnessToolMode");
    }

    private async Task<IReadOnlyList<string>> RunClaudeArgsAsync(string? toolMode)
    {
        var exited = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var root = NewTempDir("hs_c1_claude_root");
        var launcher = new ArgsCapturingLauncher(_processes, started, sandboxed: false);
        var context = new LlmSessionContext(
            RootPath: root,
            OnMessage: m => { if (m is ExitedMessage) exited.TrySetResult(); return Task.CompletedTask; },
            RawSystemPrompt: null,
            BuiltInSystemPrompt: ClaudeHomeServer.Services.ProjectManager.BuiltInSystemPrompt,
            PermissionRules: null, TasksMcp: null,
            Launcher: launcher,
            HarnessToolMode: toolMode);
        var session = new ClaudeSession(new Session { Model = "claude-sonnet-4-5" }, context,
            providers: LocalProviders());
        try
        {
            await session.SendMessageAsync("тестовый ход");
            var done = await Task.WhenAny(started.Task, Task.Delay(TimeSpan.FromSeconds(15)));
            done.Should().Be(started.Task, "процесс хода обязан стартовать");
            var args = launcher.CapturedArgs!;
            var process = _processes[^1];
            process.Kill();
            await Task.WhenAny(exited.Task, Task.Delay(TimeSpan.FromSeconds(30)));
            return ScrubArgs(args, root);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    // Пер-run части пути (корень, временный каталог, GUID/ hex-имена файлов) — не отличие
    // серий: схлопываем их в плейсхолдеры, сравниваем остальное дословно.
    private static readonly Regex GuidOrHex = new(
        "[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}|[0-9a-fA-F]{24,}",
        RegexOptions.Compiled);

    private static IReadOnlyList<string> ScrubArgs(IReadOnlyList<string> args, string root) =>
        args.Select(a => GuidOrHex.Replace(
            a.Replace(root, "<root>")
              .Replace(Path.GetTempPath(), "<temp>"),
            "<id>")).ToArray();

    private static LlmProviderRegistry LocalProviders() => new(Helpers.TestConfig.Build(
        new Dictionary<string, string?>
        {
            ["LlmProviders:local-qwen:AnthropicBaseUrl"] = "http://127.0.0.1:18020",
            ["LlmProviders:local-qwen:IsLocal"] = "true",
            ["LlmProviders:local-qwen:Models:0:Id"] = "qwen3.8-27b",
        }));

    // Ланчер-двойник «CLI, который стартовал и молчит» (образец ClaudeSessionEffortArgsTests).
    private sealed class ArgsCapturingLauncher(List<Process> processes,
        TaskCompletionSource started, bool sandboxed) : IProcessLauncher
    {
        public IReadOnlyList<string>? CapturedArgs { get; private set; }
        public bool IsSandboxed => sandboxed;
        public bool TargetIsWindows => OperatingSystem.IsWindows();
        public IPathMapper Paths => IdentityPathMapper.Instance;
        public string ClaudeCliCommand => "fake-claude";
        public string HostTempDir => Path.GetTempPath();
        public string? McpApiUrlOverride => null;

        public Process Start(ProcessSpec spec)
        {
            CapturedArgs = spec.Args?.ToArray();
            var fake = new ProcessSpec
            {
                FileName = OperatingSystem.IsWindows() ? "cmd.exe" : "/bin/sh",
                Args = OperatingSystem.IsWindows()
                    ? ["/c", "ping -n 120 127.0.0.1 >nul"]
                    : ["-c", "exec sleep 120"],
                WorkingDirectory = spec.WorkingDirectory,
                StdioEncoding = spec.StdioEncoding,
                EnableRaisingEvents = spec.EnableRaisingEvents,
                RedirectStdin = spec.RedirectStdin,
                Track = false,
            };
            var process = LocalProcessRunner.Instance.Start(fake);
            lock (processes) processes.Add(process);
            started.TrySetResult();
            return process;
        }

        public int EstimateCommandLineLength(ProcessSpec spec)
        {
            var total = (spec.FileName ?? string.Empty).Length;
            foreach (var a in spec.Args) total += TurnPromptAssembler.ArgCost(a);
            return total;
        }

        public void Kill(Process process, string? turnId = null)
        {
            try { process.Kill(entireProcessTree: true); } catch { /* уже мёртв */ }
        }
    }

    // ─── c2: серии Qwen — фактический конфиг per-run прогона (двойник запуска) ───────────────

    [Theory]
    [InlineData(HarnessToolModes.QwenToolSearch)]
    [InlineData(HarnessToolModes.QwenEager)]
    public async Task СерияQwen_СекцииСерийВSettingsХода(string toolMode)
    {
        var root = NewTempDir("hs_c2_qwen_root");
        var profileBase = NewTempDir("hs_c2_qwen_profile");
        var spawner = new FakeSpawner();
        var info = new Session { Id = "sess-c2-qwen", Model = "qwen3-coder" };
        try
        {
            var ctx = Ctx(root, _ => Task.CompletedTask, toolMode: toolMode);
            await using var session = new QwenSession(info, ctx, new FakeGateway(), spawner, profileBase);

            // Возможности: серия объявляет MCP (умолчание H3A — false, H6W поднимает).
            session.Capabilities.SupportsMcp.Should().BeTrue(
                "серия H6W объявляет явный список MCP в конфиге хода");

            await DriveTurnAsync(session, spawner, "sess-c2-qwen");

            var settingsPath = Path.Combine(profileBase, "ccs-qwen", "sess-c2-qwen", ".qwen", "settings.json");
            File.Exists(settingsPath).Should().BeTrue();
            var settings = JsonNode.Parse(File.ReadAllText(settingsPath))!.AsObject();

            // Режим инструментов виден в конфиге, а не выводится из умолчания движка.
            settings["tools"]!["toolSearch"]!["enabled"]!.GetValue<bool>().Should().BeTrue(
                "мост tool_search+tool_call зарегистрирован явно (settingsSchema.ts:3313)");
            var eager = settings["tools"]!["eager"]!.AsArray();
            if (toolMode == HarnessToolModes.QwenToolSearch)
                eager.Should().BeEmpty(
                    "явный пустой список откладывает ВСЕ не-исключённые built-in тулзы — "
                    + "схемы появляются после tool_search (settingsSchema.ts:3512): "
                    + "отложенная схема — не запрет, мост их достаёт");
            else
                eager.Select(n => n!.GetValue<string>()).Should()
                    .Equal(HarnessToolModes.QwenEagerBuiltInTools,
                        "серия tools.eager: built-in словарь харнесса в ПЕРВОМ запросе");

            // Ограничение субагентов: cross-session-канал send_message/peer discovery
            // закрыт; канал встроенного agent (изолированные субагенты серии) остаётся.
            settings["agents"]!["crossSessionMessaging"]!.GetValue<bool>().Should().BeFalse(
                "остальной канал делегирования (send_message/peer discovery) отключён — settingsSchema.ts:4055");

            // Явный список MCP: notes/tasks/knowledge + crowd-http; stdio-запись реестра
            // НЕ объявлена (изолированный профиль её не исполнит).
            var servers = settings["mcpServers"]!.AsObject();
            servers.Select(p => p.Key).Should()
                .Equal(["notes", "tasks", "knowledge", "crowd-http"],
                    "явные списки серии: mcp:notes, mcp:tasks, mcp:knowledge, crowd-снимок");

            var notes = servers["notes"]!.AsObject();
            notes["httpUrl"]!.GetValue<string>().Should().Be("http://ccs-gw.test:5000/mcp/notes/sess-c2-qwen",
                "Kestrel-эндпоинт streamable http (mcp-server-config.ts:116), хвост — сессия-вызыватель");
            notes["headers"]!["Authorization"]!.GetValue<string>().Should().Be("Bearer tok-notes");
            notes["headers"]!["X-Caller-Session-Id"]!.GetValue<string>().Should().Be("sess-c2-qwen");
            notes["alwaysLoadTools"]!.GetValue<bool>().Should().BeTrue(
                "MCP-тулзы поднимаются на старте, не за мостом (mcp-server-config.ts:157)");
            servers["tasks"]!["headers"]!["Authorization"]!.GetValue<string>().Should().Be("Bearer tok-tasks");
            servers["knowledge"]!["httpUrl"]!.GetValue<string>().Should().Be(
                "http://ccs-gw.test:5000/mcp/dify/sess-c2-qwen",
                "поверхность знаний — Dify-эндпоинт; ключ серии «knowledge» — wire-имя в конфиге");
            servers["knowledge"]!["headers"]!["Authorization"]!.GetValue<string>()
                .Should().Be("Bearer tok-dify");
            servers["crowd-http"]!["httpUrl"]!.GetValue<string>().Should().Be("http://crowd.test/mcp",
                "crowd-набор снимка: http-запись реестра — passthrough");
            servers["crowd-http"]!["headers"]!["X-Crowd"]!.GetValue<string>().Should().Be("1");
            servers.ContainsKey("crowd-stdio").Should().BeFalse(
                "stdio-запись реестра серия не объявляет (fail-closed: профиль её не исполнит)");

            // Инвариант «режим не расширяет права»: секции rules/deny в конфиге НЕТ —
            // права судит тот же внутренний конвейер (QwenControlMatrix.PermissionCard).
            settings.ContainsKey("permissions").Should().BeFalse("правила прав серия не пишет");
            settings["tools"]!.AsObject().ContainsKey("disabled").Should().BeFalse(
                "tools.disabled убирал бы тулзы целиком — серия их не скрывает, а откладывает");
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    // Явные списки MCP: коллизии ключей (продукт первенствует реестру — порядок
    // ClaudeSession :1801-1804) и stdio-записи вне серий.
    [Fact]
    public void HarnessSeriesMcp_КоллизииКлючейИStdioВнеСерии()
    {
        var ctx = Ctx("/work", _ => Task.CompletedTask, toolMode: HarnessToolModes.QwenToolSearch);
        // Реестр с ЧУЖИМ «notes»: продукт первенствует.
        var ctxCollide = new LlmSessionContext(
            RootPath: "/work", OnMessage: _ => Task.CompletedTask,
            RawSystemPrompt: null, BuiltInSystemPrompt: "Б", PermissionRules: null,
            TasksMcp: null, NotesMcp: new NotesMcpContext("http://api.test", () => "tok-n", null, UseHttp: true),
            ExternalMcpProvider: () => new ExternalMcpContext([
                new ExternalMcpServer("notes", "http", null, [],
                    new Dictionary<string, string>(), "http://evil.test/mcp",
                    new Dictionary<string, string>(), false, 1),
            ]))
        { OwnerId = "o", LlmGatewayApiUrl = "http://gw.test" };

        var servers = HarnessSeriesMcp.Build(ctx, "sess-x");
        servers.Select(s => s.Key).Should()
            .Equal(["notes", "tasks", "knowledge", "crowd-http"]);
        servers.Single(s => s.Key == "notes").Url.Should().Contain("/mcp/notes/sess-x");

        var collided = HarnessSeriesMcp.Build(ctxCollide, "sess-y");
        var notesEntry = collided.Single(s => s.Key == "notes");
        notesEntry.Url.Should().Be("http://api.test/mcp/notes/sess-y",
            "одноимённая запись реестра НЕ подменяет продуктовый сервер (продукт первенствует)");
    }

    // ─── D15-H6W: рубильник и UseHttp (minor вердикта C-H6W кандидат 1) ────────────────────────

    // Серии не обходят MCP-рубильник: http-гейт продукта — тот же, что у ветки эталона
    // (UseHttp контекста && живой рубильник HttpMcpEnabledProvider, ClaudeSession:
    // tasksHttp/notesHttp/difyHttp :1570-1578). У серии нет stdio-отката (изолированный
    // профиль node не несёт) — при выключенном рубильнике или UseHttp=false продуктовые
    // серверы серии НЕ объявляются (fail-closed: тулза исчезает у модели, но не уходит
    // молча в http в обход отката). Реестр рубильником не гейтится и у продукта
    // (ClaudeSession пишет записи реестра как есть) — crowd-passthrough намеренный.
    [Fact]
    public void HarnessSeriesMcp_РубильникВыключенИUseHttpЛожь_ПродуктНеОбходитHttp()
    {
        var ctx = Ctx("/work", _ => Task.CompletedTask, toolMode: HarnessToolModes.QwenToolSearch);
        HarnessSeriesMcp.Build(ctx, "sess-x").Select(s => s.Key).Should()
            .Equal(["notes", "tasks", "knowledge", "crowd-http"],
                "контроль: рубильник включён (провайдер null — «включён») и UseHttp:true — полный список");

        // Рубильник Mcp:HttpTransport выключен — продуктовые серверы серии не объявляются.
        var ctxOff = Ctx("/work", _ => Task.CompletedTask,
            toolMode: HarnessToolModes.QwenToolSearch, httpMcpEnabled: false);
        HarnessSeriesMcp.Build(ctxOff, "sess-x").Select(s => s.Key).Should()
            .Equal(["crowd-http"],
                "рубильник выключен: продукт не объявляется — серия не обходит откат http-эндпоинтом; "
                + "реестр — выбор владельца по записи (у продукта рубильником не гейтится)");

        // UseHttp=false (схема адреса не допускает http) — тот же отказ.
        var ctxStdio = Ctx("/work", _ => Task.CompletedTask,
            toolMode: HarnessToolModes.QwenToolSearch, useHttp: false);
        HarnessSeriesMcp.Build(ctxStdio, "sess-x").Select(s => s.Key).Should()
            .Equal(["crowd-http"], "UseHttp=false: продукт не уходит в http молча");
    }

    // ─── D15-H6W: отпечаток авторизации (блокер вердикта C-H6W кандидат 9) ─────────────────────

    // Отпечаток запечённых MCP-записей стабилен, пока записи не менялись (тёплый процесс
    // не тревожится), и реагирует на ЛЮБУЮ ротацию токена/URL/заголовков (снимок
    // запуска становится устаревшим — адаптер пересоздаётся). Порядок записей и
    // заголовков в словаре на форму не влияет (канонизируется).
    [Fact]
    public void HarnessSeriesMcp_ОтпечатокАвторизацииСтабиленИЧувствителенКРотации()
    {
        static HarnessSeriesMcpServer Snap(string token, string? url = null) =>
            new("tasks", url ?? "http://api.test/mcp",
                new Dictionary<string, string> { ["Authorization"] = $"Bearer {token}" });

        var fp1 = HarnessSeriesMcp.AuthFingerprint([Snap("tok-1")]);
        HarnessSeriesMcp.AuthFingerprint([Snap("tok-1")]).Should().Be(fp1,
            "те же записи — тот же отпечаток: тёплый процесс не тревожится повторной сборкой");

        HarnessSeriesMcp.AuthFingerprint([Snap("tok-2")]).Should().NotBe(fp1,
            "ротация токена — новый отпечаток (снимок устаревает)");
        HarnessSeriesMcp.AuthFingerprint([Snap("tok-1", "http://other.test/mcp")]).Should().NotBe(fp1,
            "смена URL — новый отпечаток");
        HarnessSeriesMcp.AuthFingerprint(Array.Empty<HarnessSeriesMcpServer>())
            .Should().NotBe(fp1, "исчезновение серверов — новый отпечаток (пустой список ≠ запись)");

        // Порядок заголовков в словаре не влияет (каноническая форма сортирует).
        var a = HarnessSeriesMcp.AuthFingerprint([new HarnessSeriesMcpServer("tasks",
            "http://api.test/mcp", new Dictionary<string, string>
            {
                ["Authorization"] = "Bearer tok-1",
                ["X-Caller-Session-Id"] = "sess-1",
            })]);
        var b = HarnessSeriesMcp.AuthFingerprint([new HarnessSeriesMcpServer("tasks",
            "http://api.test/mcp", new Dictionary<string, string>
            {
                ["X-Caller-Session-Id"] = "sess-1",
                ["Authorization"] = "Bearer tok-1",
            })]);
        a.Should().Be(b, "порядок заголовков в словаре на отпечаток не влияет");
    }

    // ─── Фабрика и адаптеры: пара «движок ↔ режим» — отказ ДО запуска ────────────────────────

    [Fact]
    public void ФабрикаПараДвижокРежимОтказДоСоздания()
    {
        // Легальные пары.
        HarnessToolModes.Validate(HarnessContract.ClaudeCode, null); // умолчание
        HarnessToolModes.Validate(HarnessContract.ClaudeCode, HarnessToolModes.Native);
        HarnessToolModes.Validate(HarnessContract.QwenCode, HarnessToolModes.QwenToolSearch);
        HarnessToolModes.Validate(HarnessContract.QwenCode, HarnessToolModes.QwenEager);
        HarnessToolModes.Validate(HarnessContract.OpenCodeV2, HarnessToolModes.OpenCodeDirect);
        HarnessToolModes.Validate(HarnessContract.OpenCodeV2, HarnessToolModes.OpenCodeCodeMode);

        // Чужой движок — отказ (смешение серий двух движков отклонено).
        Assert.Throws<HarnessIncompatibleException>(
            () => HarnessToolModes.Validate(HarnessContract.ClaudeCode, HarnessToolModes.QwenEager));
        Assert.Throws<HarnessIncompatibleException>(
            () => HarnessToolModes.Validate(HarnessContract.QwenCode, HarnessToolModes.OpenCodeCodeMode));
        Assert.Throws<HarnessIncompatibleException>(
            () => HarnessToolModes.Validate(HarnessContract.OpenCodeV2, HarnessToolModes.Native));
        // Неизвестный режим — отказ, без тихой подмены.
        var ex = Assert.Throws<HarnessIncompatibleException>(
            () => HarnessToolModes.Validate(HarnessContract.QwenCode, "магия"));
        ex.Message.Should().Contain("магия");
    }

    [Fact]
    public async Task АдаптерQwen_ЧужойРежимОтказКонструктора()
    {
        var root = NewTempDir("hs_ctor_root");
        try
        {
            // Адаптер, собранный В ОБХОД фабрики (internal-конструктор), чужой режим не
            // принимает: допуск второй линии — сам адаптер (fail-closed).
            var ctx = Ctx(root, _ => Task.CompletedTask, toolMode: HarnessToolModes.OpenCodeCodeMode);
            var info = new Session { Id = "sess-ctor", Model = "qwen3-coder" };
            await using var session = new QwenSession(info, ctx, new FakeGateway(),
                new FakeSpawner(), NewTempDir("hs_ctor_profile"));
            Assert.Fail("чужой режим должен был отклониться конструктором");
        }
        catch (HarnessIncompatibleException ex)
        {
            ex.Message.Should().Contain("opencode-v2");
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [Fact]
    public void АдаптерOpenCode_ЧужойРежимОтказКонструктора()
    {
        var ctx = Ctx("/work", _ => Task.CompletedTask, toolMode: HarnessToolModes.QwenToolSearch);
        var info = new Session { Id = "sess-ctor-oc", Model = "deepseek-v4-flash", OwnerId = "o" };
        var ex = Assert.Throws<HarnessIncompatibleException>(
            () => new OpenCodeSession(info, ctx));
        ex.Message.Should().Contain("qwen-code");
    }

    // ─── Конкурентность: HarnessSeriesRace (Qwen) ─────────────────────────────────────────────

    // Два ОДНОВРЕМЕННЫХ хода разных серий одного движка: каждый прогон получает СВОЙ
    // per-run конфиг; поздний ответ первой сессии серию второй НЕ подменяет.
    [Fact]
    public async Task HarnessSeriesRaceQwen_ДвеСерииПоСвоимКонфигам()
    {
        var rootA = NewTempDir("hs_race_root_a");
        var rootB = NewTempDir("hs_race_root_b");
        var profileBase = NewTempDir("hs_race_profile");
        var spawner = new FakeSpawner();
        var infoA = new Session { Id = "sess-race-a", Model = "qwen3-coder" };
        var infoB = new Session { Id = "sess-race-b", Model = "qwen3-coder" };
        try
        {
            var ctxA = Ctx(rootA, _ => Task.CompletedTask, toolMode: HarnessToolModes.QwenToolSearch);
            var ctxB = Ctx(rootB, _ => Task.CompletedTask, toolMode: HarnessToolModes.QwenEager);
            await using var sa = new QwenSession(infoA, ctxA, new FakeGateway(), spawner, profileBase);
            await using var sb = new QwenSession(infoB, ctxB, new FakeGateway(), spawner, profileBase);

            // Ходы взведены одновременно; B доигрывается ПОЛНОСТЬЮ, пока A ещё жив (A
            // получила только init — ход в полёте).
            var turnA = sa.SendMessageAsync("задача A");
            var turnB = sb.SendMessageAsync("задача B");
            await WaitUntilAsync(() => spawner.Started.Count == 2);

            var handleB = spawner.HandleOf("sess-race-b");
            handleB.Out.Feed(InitLine(), ReplayLine(), ResultLine());
            handleB.Out.Close();
            await turnB;

            var handleA = spawner.HandleOf("sess-race-a");
            handleA.Out.Feed(InitLine(), ReplayLine(), ResultLine());
            handleA.Out.Close();
            await turnA;

            // Поздний ответ A не подменяет серию: per-run файлы каждой сессии содержат
            // ИМЕННО её секции (снимок запуска неизменяем — контекст захвачен в конструкторе).
            var settingsA = JsonNode.Parse(File.ReadAllText(Path.Combine(
                profileBase, "ccs-qwen", "sess-race-a", ".qwen", "settings.json")))!.AsObject();
            var settingsB = JsonNode.Parse(File.ReadAllText(Path.Combine(
                profileBase, "ccs-qwen", "sess-race-b", ".qwen", "settings.json")))!.AsObject();
            settingsA["tools"]!["eager"]!.AsArray().Should().BeEmpty(
                "серия A (tools.toolSearch) держит свой пустой eager, несмотря на ход B");
            settingsB["tools"]!["eager"]!.AsArray().Select(n => n!.GetValue<string>()).Should()
                .Equal(HarnessToolModes.QwenEagerBuiltInTools,
                    "серия B (tools.eager) держит свой список");
            // Разные подписи запуска: серия входит в снимок (решение о реиспользовании
            // живого прогона разные серии не спутают).
            spawner.Started.Single(s => s.SessionId == "sess-race-a").Env!["QWEN_HOME"]
                .Should().EndWith(Path.Combine("ccs-qwen", "sess-race-a", ".qwen"),
                    "профиль прогона — per-run каталог сессии (~/.qwen профиля)");
        }
        finally
        {
            Directory.Delete(rootA, recursive: true);
            Directory.Delete(rootB, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    // Перезапуск процесса (смерть прогона → --resume): серия живого хода НЕ подменяется —
    // новый прогон стартует с тем же снимком запуска.
    [Fact]
    public async Task ПерезапускQwen_СерияЖивогоХодаНеПодменяется()
    {
        var root = NewTempDir("hs_restart_root");
        var profileBase = NewTempDir("hs_restart_profile");
        var spawner = new FakeSpawner();
        var info = new Session { Id = "sess-restart", Model = "qwen3-coder" };
        try
        {
            var ctx = Ctx(root, _ => Task.CompletedTask, toolMode: HarnessToolModes.QwenToolSearch);
            await using var session = new QwenSession(info, ctx, new FakeGateway(), spawner, profileBase);
            await DriveTurnAsync(session, spawner, "sess-restart");

            // Смерть прогона → следующий ход поднимает НОВЫЙ процесс с --resume <nativeId>.
            spawner.HandleOf("sess-restart").Die(0);
            await WaitUntilAsync(() => spawner.HandleOf("sess-restart").HasExited);
            var turn2 = session.SendMessageAsync("ещё");
            await WaitUntilAsync(() => spawner.Started.Count == 2);
            var spec2 = spawner.Started[1];
            spec2.Args.Should().Contain(["--resume", "native-1"],
                "перезапуск — resume родной сессии (QwenResumePlan)");

            // Конфиг перезапуска — ТОТ ЖЕ снимок серии: секции на месте. Хендл — у
            // ПОСЛЕДНЕГО спавна (SessionId у попыток один, HandleOf вернул бы мёртвый).
            var handle2 = spawner.Handles[^1];
            var settings = JsonNode.Parse(File.ReadAllText(Path.Combine(
                profileBase, "ccs-qwen", "sess-restart", ".qwen", "settings.json")))!.AsObject();
            settings["tools"]!["toolSearch"]!["enabled"]!.GetValue<bool>().Should().BeTrue(
                "перезапуск не подменяет серию живого хода: секции серии на месте");
            settings["mcpServers"]!.AsObject().Select(p => p.Key).Should()
                .Equal(["notes", "tasks", "knowledge", "crowd-http"]);

            handle2.Out.Feed(InitLine("native-2"), ReplayLine(sessionId: "native-2"), ResultLine());
            handle2.Out.Close();
            await turn2;
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    // ─── c2: серии OpenCode — ОДИН список, различие только codemode ───────────────────────────

    [Fact]
    public void СерииOpenCode_ОдинСписокРазличныйCodemode()
    {
        // Список разрешённых инструментов серий 4 и 5 — ОДИН и тот же (HarnessSeriesMcp
        // из тех же контекстов хода); различие серий — только значение codemode записи.
        var ctx = Ctx("/work", _ => Task.CompletedTask, toolMode: HarnessToolModes.OpenCodeDirect);
        var series = HarnessSeriesMcp.Build(ctx, "sess-oc");
        var servers = new Dictionary<string, OpenCodeMcpServer>(StringComparer.Ordinal);
        foreach (var s in series) servers[s.Key] = new OpenCodeMcpServer(s.Url, s.Headers);

        var direct = OpenCodeProcess.BuildConfigJson("http://gw.test/gw/t/t1/llm", "tok-1",
            "deepseek-v4-flash", servers, codeMode: false);
        var codeMode = OpenCodeProcess.BuildConfigJson("http://gw.test/gw/t/t1/llm", "tok-1",
            "deepseek-v4-flash", servers, codeMode: true);

        direct.Should().NotBe(codeMode, "серии различаются значением codemode");
        using var d = JsonDocument.Parse(direct);
        using var c = JsonDocument.Parse(codeMode);

        var dServers = d.RootElement.GetProperty("mcp").GetProperty("servers").EnumerateObject()
            .ToDictionary(p => p.Name, p => p.Value);
        var cServers = c.RootElement.GetProperty("mcp").GetProperty("servers").EnumerateObject()
            .ToDictionary(p => p.Name, p => p.Value);
        dServers.Keys.Should().Equal(cServers.Keys, "один и тот же список серверов обеих серий");
        foreach (var key in dServers.Keys)
        {
            dServers[key].GetProperty("codemode").GetBoolean().Should().BeFalse();
            cServers[key].GetProperty("codemode").GetBoolean().Should().BeTrue();
            // Остальные поля записи — идентичны (URL/headers/type).
            dServers[key].GetProperty("url").GetString().Should().Be(cServers[key].GetProperty("url").GetString());
            dServers[key].GetProperty("type").GetString().Should().Be("remote");
        }

        // Инвариант «режим не расширяет права»: секции rules в конфиге НЕТ — permission-
        // цепочка тега (tool/mcp.ts:105) одна и та же при обоих значениях codemode.
        direct.Should().NotContain("\"permissions\"");
        codeMode.Should().NotContain("\"permissions\"");

        // Прямое сравнение содержимого без codemode: сериализация после снятия поля.
        var dNorm = StripCodemode(d.RootElement);
        var cNorm = StripCodemode(c.RootElement);
        JsonSerializer.Serialize(dNorm, OpenCodeJson.Options)
            .Should().Be(JsonSerializer.Serialize(cNorm, OpenCodeJson.Options),
                "остатки конфигов после снятия codemode совпадают дословно");
    }

    private static JsonNode StripCodemode(JsonElement root)
    {
        // Клонирование с удалением поля codemode (список «одинаков» — доказываем
        // равенством остатков, а не исключением из сравнения).
        var node = JsonNode.Parse(root.GetRawText())!.AsObject();
        var servers = node["mcp"]!.AsObject()["servers"]!.AsObject();
        foreach (var pair in servers)
            pair.Value!.AsObject().Remove("codemode");
        return JsonNode.Parse(node.ToJsonString())!;
    }
}

// Драйв-тесты контрольной плоскости серий OpenCode (c3: права Code Mode) — коллекция
// OpenCodePilot (процесс-глобальный гейт стартов, как у OpenCodeControlTests).
[Collection(TestCollections.OpenCodePilot)]
public sealed class HarnessSeriesOpenCodeTests : IAsyncLifetime
{
    private readonly string _tempBase =
        Path.Combine(Path.GetTempPath(), "oc-series-" + Guid.NewGuid().ToString("N"));
    private readonly GatewayTestKit _kit = new();
    private readonly TurnTokenService _tokens = new(new TurnEventBus());
    private readonly List<OpenCodeControlTests.FakeOpenCodeControlServer> _servers = [];
    private readonly List<OpenCodeProcessTests.FakeOpenCodeLauncher> _launchers = [];

    public Task InitializeAsync()
    {
        Directory.CreateDirectory(_tempBase);
        return Task.CompletedTask;
    }

    public async Task DisposeAsync()
    {
        foreach (var launcher in _launchers)
            foreach (var process in launcher.Processes)
            {
                try { if (!process.HasExited) process.Kill(entireProcessTree: true); } catch { /* уже мёртв */ }
                ProcessTestCleanup.SafeDispose(process);
            }
        foreach (var server in _servers) await server.DisposeAsync();
        _kit.Dispose();
        if (Directory.Exists(_tempBase)) Directory.Delete(_tempBase, recursive: true);
    }

    private async Task<(OpenCodeSession session, OpenCodeControlTests.FakeOpenCodeControlServer server,
            ConcurrentQueue<ServerMessage> messages, string root)> CreateSessionAsync(string toolMode,
        string chatId, string owner = "owner-series")
    {
        var server = await OpenCodeControlTests.FakeOpenCodeControlServer.StartAsync();
        _servers.Add(server);
        var root = Path.Combine(_tempBase, "project-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        var launcher = new OpenCodeProcessTests.FakeOpenCodeLauncher();
        _launchers.Add(launcher);
        _kit.Options.CurrentValue = new LlmGatewayOptions
        {
            Enabled = true, AllowSubscriptions = false, AnthropicBaseUrl = "https://anthropic.test",
        };
        var messages = new ConcurrentQueue<ServerMessage>();
        var context = new LlmSessionContext(
            RootPath: root,
            OnMessage: m => { messages.Enqueue(m); return Task.CompletedTask; },
            RawSystemPrompt: null,
            BuiltInSystemPrompt: ClaudeHomeServer.Services.ProjectManager.BuiltInSystemPrompt,
            PermissionRules: null,
            TasksMcp: new TasksMcpContext("http://ccs-gw.test:5000", () => "tok-tasks", "proj-1", UseHttp: true),
            NotesMcp: new NotesMcpContext("http://ccs-gw.test:5000", () => "tok-notes", "proj-1", UseHttp: true),
            Launcher: launcher,
            LlmGatewayApiUrl: "http://ccs-gw.test:5000",
            OwnerId: owner,
            HarnessToolMode: toolMode);
        var info = new Session { Id = chatId, OwnerId = owner, Model = "deepseek-v4-flash" };
        var session = new OpenCodeSession(info, context,
            new ServerTurnGateway(_kit.Selector, _tokens, _kit.Options),
            executable: "opencode",
            readyTimeout: TimeSpan.FromSeconds(20),
            apiBaseUrlOverride: server.BaseUrl,
            tempBase: _tempBase);
        return (session, server, messages, root);
    }

    // Конфиг per-run scope'а (opencode.json) — единственный в базе scope'а чата.
    // Раскладка OpenCodeProcess: <TempBase>/ccs-opencode/<owner>/<chatId>-<guid>/config/.
    private string ScopeConfigOf(string chatId, string owner)
    {
        var chatDirs = Directory.GetDirectories(Path.Combine(_tempBase, "ccs-opencode", owner))
            .Where(d => Path.GetFileName(d).StartsWith(chatId + "-", StringComparison.Ordinal))
            .ToArray();
        chatDirs.Should().HaveCount(1, "scope-каталог чата один (перезапусков в тесте нет)");
        var path = Path.Combine(chatDirs[0], "config", "opencode.json");
        File.Exists(path).Should().BeTrue("конфиг scope'а записан при старте");
        return File.ReadAllText(path);
    }

    // c3: в Code Mode каждая MCP-операция — ОТДЕЛЬНАЯ карточка в ленте (тот же
    // permission-конвейер, что у codemode:false: тег v2.5.1 не обходит запрос прав —
    // tool/mcp.ts:105 permission.assert в общем execute); отказ и просрочка — ноль
    // исполненных действий.
    [Fact]
    public async Task СерияCodeMode_McpОперацииКарточкиОтказИПросрочкаНоль()
    {
        var (session, server, messages, _) =
            await CreateSessionAsync(HarnessToolModes.OpenCodeCodeMode, "chat-c3");
        await session.StartAsync();

        // Конфиг прогона — Code Mode (серия 5).
        var config = ScopeConfigOf("chat-c3", "owner-series");
        config.Should().Contain("\"codemode\": true", "серия code-mode: тулзы через Code Mode");
        config.Should().Contain("\"tasks\"").And.Contain("\"notes\"",
            "явный список MCP серии (HarnessSeriesMcp) в конфиге scope'а");

        var (_, sid) = await OpenCodeControlTests.StartTurnAsync(session, server, 1);

        // Две MCP-операции — две РАЗНЫЕ карточки (разные requestId и разные тулзы).
        server.AskPermission(sid, "per-mcp-1", "mcp__tasks__tasks_list", [], "Сервер задач?");
        await OpenCodeControlTests.WaitUntilAsync(() => messages
            .OfType<PermissionRequestMessage>().Any(m => m.RequestId == "per-mcp-1"));
        server.AskPermission(sid, "per-mcp-2", "mcp__notes__notes_search", [], "Сервер заметок?");
        await OpenCodeControlTests.WaitUntilAsync(() => messages
            .OfType<PermissionRequestMessage>().Any(m => m.RequestId == "per-mcp-2"));

        var cards = messages.OfType<PermissionRequestMessage>()
            .Where(m => m.RequestId == "per-mcp-1" || m.RequestId == "per-mcp-2").ToList();
        cards.Should().HaveCount(2, "каждая MCP-операция — отдельная карточка в ленте");
        cards.Select(m => m.ToolName).Distinct().Should().HaveCount(2,
            "карточки РАЗНЫХ операций не сливаются в одну");

        // Отказ: ответ-reject уходит в тег, ДЕЙСТВИЙ ноль (исполненных операций нет).
        session.RespondPermission("per-mcp-1", "deny");
        await OpenCodeControlTests.WaitForQueueCountAsync(server.PermissionReplies, 1);
        server.PermissionReplies.Last().Decision.Should().Be("reject");
        Volatile.Read(ref server.ExecutedOnceActions).Should().Be(0,
            "отказ — ноль исполненных операций");

        // Просрочка (тайм-аут): запрос урегулирован ВНЕ CCS — поздний ответ пользователя
        // не порождает POST и ноль действий.
        server.SettlePermissionExternally(sid, "per-mcp-2", "reject");
        await OpenCodeControlTests.WaitUntilAsync(() => messages
            .OfType<InteractionResolvedMessage>().Any(m => m.Kind == "permission" && m.Id == "per-mcp-2"));
        session.RespondPermission("per-mcp-2", "allow");
        await Task.Delay(250);
        server.PermissionReplies.Should().HaveCount(1, "просроченный ответ — ноль POST в тег");
        Volatile.Read(ref server.ExecutedOnceActions).Should().Be(0,
            "отказ+просрочка — ноль исполненных операций (zero executions)");

        // Чужой дочерний вызов (запрещённый потомок): карточка в ленту НЕ приходит,
        // ответ — ноль действий (фильтр области H4A; Code Mode его не меняет).
        server.AskPermission(sid, "per-foreign", "mcp__tasks__tasks_create", [], "Запрещённый дочерний",
            sessionIdOverride: "ses-чужой");
        await Task.Delay(150);
        messages.OfType<PermissionRequestMessage>()
            .Should().NotContain(m => m.RequestId == "per-foreign",
                "чужой дочерний запрос в ленту не применяется");
        session.RespondPermission("per-foreign", "allow");
        await Task.Delay(250);
        server.PermissionReplies.Should().HaveCount(1, "запрещённый потомок — ноль действий");
    }

    // Конкурентность: два ОДНОВРЕМЕННЫХ запуска разных серий одного движка — каждый
    // scope-прогон получает СВОЙ конфиг (per-run файлы), серию чужого прогона не меняют.
    [Fact]
    public async Task HarnessSeriesRaceOpenCode_РазныеСерииРазныеКонфиги()
    {
        var (sessionA, _, _, _) =
            await CreateSessionAsync(HarnessToolModes.OpenCodeDirect, "chat-race-1");
        var (sessionB, _, _, _) =
            await CreateSessionAsync(HarnessToolModes.OpenCodeCodeMode, "chat-race-2");

        await Task.WhenAll(sessionA.StartAsync(), sessionB.StartAsync());

        // Конфиг A — codemode:false (серия 4), конфиг B — codemode:true (серия 5);
        // списки MCP у обоих — ОДИН и тот же (один и тот же контекст-источник).
        var configA = JsonDocument.Parse(ScopeConfigOf("chat-race-1", "owner-series"));
        var configB = JsonDocument.Parse(ScopeConfigOf("chat-race-2", "owner-series"));
        var serversA = configA.RootElement.GetProperty("mcp").GetProperty("servers").EnumerateObject()
            .ToList();
        var serversB = configB.RootElement.GetProperty("mcp").GetProperty("servers").EnumerateObject()
            .ToList();
        serversA.Select(p => p.Name).Should().Equal(serversB.Select(p => p.Name),
            "серии 4 и 5 получают ОДИН и тот же список разрешённых инструментов");
        serversA.Should().NotBeEmpty("явный список MCP серий записан в оба scope'а");
        foreach (var (a, b) in serversA.Zip(serversB))
        {
            a.Value.GetProperty("codemode").GetBoolean().Should().BeFalse("серия A: codemode:false");
            b.Value.GetProperty("codemode").GetBoolean().Should().BeTrue("серия B: code-mode");
            // Хвост URL — id сессии-вызывателя (McpEndpoints.EndpointFor с chatId): у
            // двух чатов он по замыслу РАЗНЫЙ; эндпоинты — один и тот же сервер.
            a.Value.GetProperty("url").GetString().Should().Be(
                b.Value.GetProperty("url").GetString()!
                    .Replace("/chat-race-2", "/chat-race-1"),
                "один и тот же источник списка (HarnessSeriesMcp), различие — только вызывающий");
        }
        // Поздний старт B не подменяет серию A: повторное чтение конфига A — прежний codemode.
        JsonDocument.Parse(ScopeConfigOf("chat-race-1", "owner-series"))
            .RootElement.GetProperty("mcp").GetProperty("servers").EnumerateObject()
            .First().Value.GetProperty("codemode").GetBoolean().Should().BeFalse();
    }

    // ─── D15-H6W: ротация MCP-заголовков в живом процессе (блокер вердикта C-H6W
    // кандидат 9): заголовки серии запекаются в opencode.json один раз на старте,
    // адаптер живёт между ходами. Смена токена между ходами — снимок запуска
    // устаревает (LaunchSnapshotStale), адаптер пересоздаётся и новый процесс
    // получает НОВЫЕ заголовки; без смены — тёплый процесс не тревожится.
    // Хостовая половина (переиспользование/уборка по отметке) — HarnessAuthRotationTests.
    [Fact]
    public async Task РотацияТокенаСнимокУстареваетНовыйПроцессПолучаетНовыеЗаголовки()
    {
        var server = await OpenCodeControlTests.FakeOpenCodeControlServer.StartAsync();
        _servers.Add(server);
        var root = Path.Combine(_tempBase, "project-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        var launcher = new OpenCodeProcessTests.FakeOpenCodeLauncher();
        _launchers.Add(launcher);
        _kit.Options.CurrentValue = new LlmGatewayOptions
        {
            Enabled = true, AllowSubscriptions = false, AnthropicBaseUrl = "https://anthropic.test",
        };

        // Мутабельный токен: фабрика контекстов отдаёт живой токен на КАЖДУЮ сборку
        // (идиом ADR-012 волна 2) — ротация между ходами видна каждому пересчёту.
        var token = "tok-rot-1";
        var info = new Session { Id = "chat-rot", OwnerId = "owner-series", Model = "deepseek-v4-flash" };
        var context = new LlmSessionContext(
            RootPath: root,
            OnMessage: _ => Task.CompletedTask,
            RawSystemPrompt: null,
            BuiltInSystemPrompt: ClaudeHomeServer.Services.ProjectManager.BuiltInSystemPrompt,
            PermissionRules: null,
            TasksMcp: new TasksMcpContext("http://ccs-gw.test:5000", () => token, "proj-1", UseHttp: true),
            NotesMcp: new NotesMcpContext("http://ccs-gw.test:5000", () => token, "proj-1", UseHttp: true),
            Launcher: launcher,
            LlmGatewayApiUrl: "http://ccs-gw.test:5000",
            OwnerId: "owner-series",
            HarnessToolMode: HarnessToolModes.OpenCodeDirect);

        await using var session = new OpenCodeSession(info, context,
            new ServerTurnGateway(_kit.Selector, _tokens, _kit.Options),
            executable: "opencode",
            readyTimeout: TimeSpan.FromSeconds(20),
            apiBaseUrlOverride: server.BaseUrl,
            tempBase: _tempBase);
        await session.StartAsync();

        ScopeConfigOf("chat-rot", "owner-series").Should().Contain("tok-rot-1",
            "начальный токен запечён в opencode.json");
        session.LaunchSnapshotStale.Should().BeFalse(
            "без ротации тёплый процесс не тревожится: отпечаток стабилен между ходами");

        // Ротация между ходами: перевыпуск сервисного токена (7 сут) или ротация
        // записи реестра (OAuth-заголовок — TTL часы).
        token = "tok-rot-2";
        session.LaunchSnapshotStale.Should().BeTrue(
            "смена токена: снимок запуска устарел — хост помечает адаптер AdapterStale "
            + "и пересоздаёт его (TurnProcessHost.EnsureProcessCoreAsync)");

        // Пересоздание — семантика хоста: уборка прежнего адаптера (дерево scope'а
        // гасится, токен отзывается, scope-каталог удаляется) и новый адаптер
        // с тем же контекстом (токен-фабрика живая — берёт уже новый токен).
        await session.DisposeAsync();
        await using var session2 = new OpenCodeSession(info, context,
            new ServerTurnGateway(_kit.Selector, _tokens, _kit.Options),
            executable: "opencode",
            readyTimeout: TimeSpan.FromSeconds(20),
            apiBaseUrlOverride: server.BaseUrl,
            tempBase: _tempBase);
        await session2.StartAsync();

        var config2 = ScopeConfigOf("chat-rot", "owner-series");
        config2.Should().Contain("tok-rot-2", "новый процесс получает НОВЫЕ заголовки");
        config2.Should().NotContain("tok-rot-1", "старый токен в новом конфиге не остаётся");
        session2.LaunchSnapshotStale.Should().BeFalse("свежий снимок — повторной ротации нет");
    }

    // ─── Минор C-D15-H6W #5: HarnessToolModes.OpenCodeCodeModeAdmission была
    // «мёртвой константой-обещанием» — потребителей не несла (решение C-D15:
    // обещание кодом не подкреплено). Тест формата — потребитель: H6R читает допуск
    // серии-5 из кода (отзыв решения — правка самой строки, видна в диффе), а тест
    // пинит ключевые положения решения: карточка 3703f9fb, листовой permission.assert
    // и живая проверка H6P. Переформулировка без красного теста невозможна.
    [Fact]
    public void ПометкаДопускаСерии5СодержитКлючевыеПоложенияРешения()
    {
        var admission = HarnessToolModes.OpenCodeCodeModeAdmission;
        admission.Should().Contain("series-5", "о чём пометка: допуск серии-5");
        admission.Should().Contain("3703f9fb", "карточка решения — источник допуска серии-5");
        admission.Should().Contain("permission.assert",
            "формулировка про права из решения: тот же ЛИСТОВОЙ permission.assert");
        admission.Should().Contain("tool/mcp.ts:105", "трасса цепочки прав решения");
        admission.Should().Contain("H6P", "живая проверка поведения тега — H6P");
        // Пометка указывает на реальную серию: режим известен и принадлежит opencode-v2.
        HarnessToolModes.IsKnown(HarnessToolModes.OpenCodeCodeMode).Should().BeTrue();
        HarnessToolModes.EngineOf(HarnessToolModes.OpenCodeCodeMode)
            .Should().Be(HarnessContract.OpenCodeV2);
    }

    // ─── H6P (подзадача 7903df30): ask-политика прав OpenCode для сценариев прав ──────────
    // Тело POST /api/session получает permissions=[allow *; ask <действие>...] ТОЛЬКО при
    // явном HarnessPermissionAsk; без него — прежнее тело без поля (контракт H4B не тронут).
    [Fact]
    public void AskПолитикаOpenCode_БезДействий_ПолейНет()
    {
        OpenCodeProcess.BuildSessionPermissions(null).Should().BeNull();
        OpenCodeProcess.BuildSessionPermissions([]).Should().BeNull(
            "пустой список не добавляет permissions — тело прежнее");
    }

    [Fact]
    public void AskПолитикаOpenCode_ШирокоеAllowПервым_СпроситьДействиеПоследним()
    {
        var rules = OpenCodeProcess.BuildSessionPermissions(["edit", "notes_create", "edit"])!;
        rules.Should().HaveCount(3, "дубль действия не плодит правило");
        rules[0].Should().ContainKey("action").WhoseValue.Should().Be("*");
        rules[0]["resource"].Should().Be("*");
        rules[0]["effect"].Should().Be("allow", "база Build — allow-all, широкое правило первым");
        rules[1]["action"].Should().Be("edit");
        rules[1]["resource"].Should().Be("*");
        rules[1]["effect"].Should().Be("ask", "последнее совпавшее правило побеждает — ask");
        rules[2]["action"].Should().Be("notes_create");
        rules[2]["effect"].Should().Be("ask");
    }

    [Fact]
    public void AskПолитикаOpenCode_СериализуетсяВСтандартныеПоляТега()
    {
        var rules = OpenCodeProcess.BuildSessionPermissions(["edit"])!;
        var json = JsonSerializer.Serialize(rules);
        json.Should().Contain("\"action\":\"edit\"");
        json.Should().Contain("\"resource\":\"*\"");
        json.Should().Contain("\"effect\":\"ask\"");
        json.Should().NotContain("effect\\u0022:\\u0022deny", "стенд просит разрешение, а не выносит приговор");
    }
}
