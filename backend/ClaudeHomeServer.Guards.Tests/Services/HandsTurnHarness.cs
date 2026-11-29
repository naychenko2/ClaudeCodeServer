using System.Diagnostics;
using System.Text.Json.Nodes;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Claude;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

/// <summary>
/// Ход реального <see cref="ClaudeSession"/> с фейковым лаунчером: вместо CLI печатается готовый ход,
/// а лаунчер забирает args и содержимое <c>--mcp-config</c> ровно в том виде, в каком они
/// ушли бы в процесс. Нужен сторожам рук (ADR-016 §7) и стабильности сигнатуры запуска.
/// </summary>
internal sealed class HandsTurnHarness : IDisposable
{
    public sealed record Turn(IReadOnlyList<string> Args, JsonObject? McpServers, string? Signature)
    {
        public IReadOnlyList<string> Disallowed
        {
            get
            {
                var i = Args.ToList().IndexOf("--disallowedTools");
                return i < 0 ? [] : Args[i + 1].Split(',');
            }
        }

        public string? PermissionMode
        {
            get
            {
                var i = Args.ToList().IndexOf("--permission-mode");
                return i < 0 ? null : Args[i + 1];
            }
        }
    }

    private readonly List<Process> _processes = [];
    private readonly CapturingLauncher _launcher;
    private readonly string _root = Path.Combine(Path.GetTempPath(), "ccs-hands-turn-" + Guid.NewGuid().ToString("N"));
    private TaskCompletionSource _exited = NewTcs();
    private readonly List<ServerMessage> _messages = [];

    public ClaudeSession Session { get; }

    public IReadOnlyList<ServerMessage> Messages
    {
        get { lock (_messages) return [.. _messages]; }
    }

    public HandsTurnHarness(bool handsEnabled,
        ClaudeMode mode = ClaudeMode.Default, string? model = null, LlmProviderRegistry? providers = null,
        Func<ExternalMcpContext?>? external = null, DeviceExecRefusedException? refuse = null,
        // CP-MCP: персона и tasks-узел нужны сторожу пилотного профиля (LightProfileFor
        // резолвится по персоне сессии; без tasks-контекста когорта не имеет tasks_complete).
        // ChatContextProvider — живой, как на проде: что в нём к моменту хода, то и читается.
        ClaudeHomeServer.Models.Persona? persona = null, TasksMcpContext? tasksMcp = null,
        Func<IReadOnlyList<ClaudeHomeServer.Models.SessionContextEntry>>? chatContext = null,
        string? baseMcpJson = null)
    {
        Directory.CreateDirectory(_root);
        string? mcpConfigPath = null;
        if (baseMcpJson is not null)
        {
            mcpConfigPath = Path.Combine(_root, ".mcp.json");
            File.WriteAllText(mcpConfigPath, baseMcpJson);
        }
        // Штатный ход CLI: init, ответ, result — и выход. Убитый без result процесс ClaudeSession
        // перезапускает сам (DiedEmpty-ретрай), и следующий ход встал бы за ним в очередь
        var transcript = Path.Combine(_root, "turn.jsonl");
        File.WriteAllLines(transcript,
        [
            """{"type":"system","subtype":"init","session_id":"hands-csid","model":"sonnet","tools":[],"mcp_servers":[]}""",
            """{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"готово"}]},"session_id":"hands-csid"}""",
            """{"type":"result","subtype":"success","is_error":false,"duration_ms":1,"num_turns":1,"result":"готово","session_id":"hands-csid","total_cost_usd":0,"usage":{"input_tokens":1,"output_tokens":1}}""",
        ]);
        _launcher = new CapturingLauncher(_processes, transcript) { Refuse = refuse };
        var context = new LlmSessionContext(
            RootPath: _root,
            OnMessage: m =>
            {
                lock (_messages) _messages.Add(m);
                if (m is ExitedMessage or ErrorMessage) _exited.TrySetResult();
                return Task.CompletedTask;
            },
            RawSystemPrompt: null, BuiltInSystemPrompt: ClaudeHomeServer.Services.ProjectManager.BuiltInSystemPrompt,
            PermissionRules: null,
            TasksMcp: tasksMcp,
            // Продуктовый http-узел — должен пережить отсев stdio в ходе с руками
            WidgetsMcp: new WidgetsMcpContext("http://localhost:5999", () => "tok", UseHttp: true),
            ExternalMcpProvider: external,
            PersonaProvider: persona is null ? null : () => persona,
            ChatContextProvider: chatContext,
            Launcher: _launcher,
            HandsEnabled: handsEnabled);
        Session = new ClaudeSession(new Session { Model = model, Mode = mode }, context,
            mcpConfigPath: mcpConfigPath, providers: providers);
    }

    private static TaskCompletionSource NewTcs() => new(TaskCreationOptions.RunContinuationsAsynchronously);

    public async Task<Turn> RunTurnAsync(string text = "ход", int agentDepth = 0)
    {
        _exited = NewTcs();
        var started = _launcher.Arm();
        await Session.SendMessageAsync(text, agentDepth: agentDepth);
        var done = await Task.WhenAny(started, Task.Delay(TimeSpan.FromSeconds(15)));
        done.Should().Be(started, "процесс хода обязан стартовать");
        var turn = new Turn(_launcher.Args!, _launcher.McpServers, Session.LastLaunchSignature);
        var exited = await Task.WhenAny(_exited.Task, Task.Delay(TimeSpan.FromSeconds(30)));
        exited.Should().Be(_exited.Task, "фейковый CLI отдаёт result и завершается сам");
        return turn;
    }

    public void Dispose()
    {
        lock (_processes)
            foreach (var p in _processes)
            {
                try { if (!p.HasExited) p.Kill(entireProcessTree: true); } catch { /* уже мёртв */ }
                p.Dispose();
            }
        try { Directory.Delete(_root, recursive: true); } catch { /* временная папка */ }
    }

    private sealed class CapturingLauncher(List<Process> processes, string transcript) : IProcessLauncher
    {
        private TaskCompletionSource? _started;
        // Отказ устройства на старте хода — как у RemoteProcessRunner локального проекта
        public DeviceExecRefusedException? Refuse { get; init; }
        public IReadOnlyList<string>? Args { get; private set; }
        public JsonObject? McpServers { get; private set; }
        public bool IsSandboxed => false;
        public bool TargetIsWindows => OperatingSystem.IsWindows();
        public IPathMapper Paths => IdentityPathMapper.Instance;
        public string ClaudeCliCommand => "fake-claude";
        public string HostTempDir => Path.GetTempPath();
        public string? McpApiUrlOverride => null;

        public Task Arm()
        {
            _started = NewTcs();
            return _started.Task;
        }

        public Process Start(ProcessSpec spec)
        {
            Args = spec.Args?.ToArray();
            McpServers = null;
            var i = Args?.ToList().IndexOf("--mcp-config") ?? -1;
            if (i >= 0 && File.Exists(Args![i + 1]))
                McpServers = JsonNode.Parse(File.ReadAllText(Args[i + 1]))?["mcpServers"] as JsonObject;
            if (Refuse is not null)
            {
                _started?.TrySetResult();
                throw Refuse;
            }

            var fake = new ProcessSpec
            {
                FileName = OperatingSystem.IsWindows() ? "cmd.exe" : "/bin/sh",
                Args = OperatingSystem.IsWindows() ? ["/c", $"type \"{transcript}\""] : ["-c", $"cat '{transcript}'"],
                WorkingDirectory = spec.WorkingDirectory,
                StdioEncoding = spec.StdioEncoding,
                EnableRaisingEvents = spec.EnableRaisingEvents,
                RedirectStdin = spec.RedirectStdin,
                Track = false,
            };
            var process = LocalProcessRunner.Instance.Start(fake);
            lock (processes) processes.Add(process);
            _started?.TrySetResult();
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
}
