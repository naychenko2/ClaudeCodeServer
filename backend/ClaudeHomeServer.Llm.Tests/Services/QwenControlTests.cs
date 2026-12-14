using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading;
using System.Threading.Channels;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Qwen;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// ХАРН H3B · Qwen Code: управление и продолжение (фича «Сменные харнессы CCS», эпик c4946503).
//
// Реального CLI в тестах НЕТ (артефакт @qwen-code/qwen-code@0.29.10 на стенде установлен
// с H6A — паспорт §2.1 — но тесты сознательно на двойниках: внешняя сеть запрещена, живые
// прогоны — H6M/H6R): трасса СИНТЕТИЧЕСКАЯ — двойники процесса и шлюза
// плюс кадры wire-протокола тега v0.29.10 (сверены по исходникам тега; см. QwenControl.cs —
// матрица путей с трассами, QwenResume.cs — классификация провала resume). Живая проверка
// управления на реальном CLI — H6M/H6R (критерий c5 это допускает явно).
//
// Оси (критерии приёмки карточки):
//  c1 — control_request/can_use_tool → control_response: разовое согласие — одно действие;
//       отказ/тайм-аут/запрет у потомка/повторное подключение — ноль; вопрос с вариантами
//       ОТЛИЧИМ от права; Стоп на генерации/инструменте/ожидании завершает попытку;
//  c2 — resume: известный ID продолжает, чужой/неизвестный — явный отказ без новой сессии;
//       порядок блоков после сжатия сохраняется (transcript хранит compact_boundary);
//       уточнение без доказательства доставки — выключено (видимая очередь, не Accepted);
//       смена модели подтверждена (init нового процесса) или явно отклонена (жетон шлюза);
//  c3 — матрица QwenControlMatrix: по каждому пути статус и трасса, отложенная схема не
//       запрещена (механизм адаптера протестирован синтетическими кадрами);
//  c4 — QwenReplyRace: запоздалое согласие после отмены и повторного ID отклоняются;
//       сбой записи — отказ без повтора; мутация «убрать сверку попытки» краснеет.
public class QwenControlTests
{
    // ─── Двойники процесса и шлюза (зеркало QwenStreamTests + швы H3B) ─────────────────────────

    // stdout-двойник: неограниченный канал строк. Feed — покадровая подача (как пишет CLI),
    // Close — EOF. Порядок «кадры → Close → Die» тест задаёт сам.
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

    // stdin-двойник со счётчиком записей: FailAfter — сбой записи после N успешных (проверка
    // «отказ без повтора» QwenReplyRace: сбой записи control_response НЕ переотправляется).
    private sealed class CountingStdin : StringWriter
    {
        public int Writes { get; private set; }
        public int FailAfter = int.MaxValue;

        public override Task WriteLineAsync(string? value)
        {
            Writes++;
            if (Writes > FailAfter) throw new IOException("stdin закрыт (двойник H3B)");
            base.WriteLine(value);
            return Task.CompletedTask;
        }

        public override Task FlushAsync() => Task.CompletedTask;
    }

    // Хендл процесса-двойника: stdin — CountingStdin, stdout — FakeStdout, смерть — явный Die.
    // StderrTail задаёт тест при необходимости (классификация провала resume — QwenResume.cs).
    private sealed class FakeQwenHandle : IQwenProcessHandle
    {
        private event Action<int?>? ExitedInternal;

        public FakeStdout Out { get; } = new();
        public CountingStdin In { get; } = new();

        public TextReader Stdout => Out;
        public TextWriter Stdin => In;
        public bool HasExited { get; private set; }
        public int? ExitCode { get; private set; }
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

    // Шлюз-двойник: жетоны turn-N/tok-N; FailWith — отказ жетона (смена модели «явно отклонена»
    // до запуска: ноль процессов, ноль токенов).
    private sealed class FakeGateway : IQwenTurnGateway
    {
        public int StartCount;
        public string? FailWith;
        public readonly List<string> Ended = [];

        public QwenGatewayGrant Start(string ownerId, string sessionId, string? model)
        {
            var n = ++StartCount;
            return FailWith is { } f
                ? new QwenGatewayGrant(null, null, f)
                : new QwenGatewayGrant($"turn-{n}", $"tok-{n}", null);
        }

        public void End(string turnId) { lock (Ended) Ended.Add(turnId); }
        public bool IsAlive(string turnId, string token) => true;
        public (string? Provider, string? Model)? CurrentRoute(string turnId) => ("local-gw", "qwen-model-x");
    }

    // Шов-писатель окна left<=0 (D3-H3B BLOCKER 3, вердикт C-D-H3B): лог отбрасывания
    // «result-skip(preEcho)» — единственная блокирующая точка между проверкой отсечки
    // (ShouldSkipResultAsPreEcho) и вычислением left в ArmPreEchoWatchdog. Задержка
    // диспетчера на этом логе доводит его до отсечки — окно закрывается детерминированно.
    // Вывод в тесте не читается — буферизуется StringWriter'ом.
    private sealed class StallOnSkipLogWriter : StringWriter
    {
        public override void Write(string? value)
        {
            if (value is not null && value.Contains("result-skip(preEcho)"))
                Thread.Sleep(400); // дольше отсечки 120 мс (шов сессии echoCutoffMs)
            base.Write(value);
        }
    }

    // ─── Сборка и хелперы ─────────────────────────────────────────────────────────────────────

    private static LlmSessionContext Ctx(string root, Func<ServerMessage, Task> onMessage,
        string? gatewayUrl = "http://127.0.0.1:9", string? ownerId = "owner-qwen",
        Func<IReadOnlyList<PermissionRule>>? permissionRules = null,
        string? dataDir = null, bool coordinatorNoCode = false) =>
        new(RootPath: root,
            OnMessage: onMessage,
            RawSystemPrompt: "СЛОЙ-ПЕРСОНЫ",
            BuiltInSystemPrompt: "СЛОЙ-БИЛТ-ИН",
            PermissionRules: permissionRules,
            TasksMcp: null)
        { OwnerId = ownerId, LlmGatewayApiUrl = gatewayUrl, DataDir = dataDir, CoordinatorNoCode = coordinatorNoCode };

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

    // Ход не виснет в ожидании: завершение в пределах потолка (иначе тест завис бы без падения).
    private static async Task AwaitCompletionAsync(Task send, int timeoutMs = 5000) =>
        (await Task.WhenAny(send, Task.Delay(timeoutMs))).Should().BeSameAs(send,
            "попытка обязана завершиться");

    // Кадры wire-протокола тега v0.29.10 (синтетическая трасса — реальный CLI не запускался).
    private static string InitLine(string sessionId = "native-1", string model = "qwen-model-x") =>
        JsonSerializer.Serialize(new
        {
            type = "system",
            subtype = "init",
            session_id = sessionId,
            model,
            cwd = "/work",
            permissionMode = "default",
            tools = new[] { "read_file", "run_shell_command" },
            mcp_servers = Array.Empty<object>(),
            protocol_version = "1",
        });

    private static string ReplayLine(string uuid = "cmd-uuid-1", string sessionId = "native-1") =>
        JsonSerializer.Serialize(new
        {
            type = "user",
            message = new { role = "user", content = new[] { new { type = "text", text = "ход" } } },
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

    private static string TextDeltaLine(string text, int index = 0) => JsonSerializer.Serialize(new
    {
        type = "stream_event",
        @event = new { type = "content_block_delta", index, delta = new { type = "text_delta", text } },
    });

    private static string AssistantToolUseLine(string id, string name, string inputJson) =>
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
                model = "qwen-model-x",
            },
        });

    // control_request/can_use_tool (controlStream.ts + utils/controlProtocol.ts): корень с
    // request_id, тело запроса — request{subtype, tool_name, tool_use_id, input, agent_id?}.
    private static string ControlRequestLine(string requestId, string toolName,
        string toolUseId = "tu-1", string inputJson = "{\"command\":\"ls\"}",
        string? agentId = null, string subtype = "can_use_tool")
    {
        var req = new Dictionary<string, object>
        {
            ["subtype"] = subtype,
            ["tool_name"] = toolName,
            ["tool_use_id"] = toolUseId,
            ["input"] = JsonNode.Parse(inputJson)!,
        };
        if (agentId is not null) req["agent_id"] = agentId;
        return JsonSerializer.Serialize(new { type = "control_request", request_id = requestId, request = req });
    }

    // Отзыв запроса прав клипом CLI (controlProtocol.ts: isControlCancelRequest).
    private static string ControlCancelLine(string requestId) =>
        JsonSerializer.Serialize(new { type = "control_cancel_request", request_id = requestId });

    // system/compact_boundary (compactWireFrames.ts): compact_metadata{trigger,pre_tokens,post_tokens}.
    private static string CompactBoundaryLine(string trigger = "manual") =>
        JsonSerializer.Serialize(new
        {
            type = "system",
            subtype = "compact_boundary",
            session_id = "native-1",
            compact_metadata = new { trigger, pre_tokens = 5000, post_tokens = 800 },
        });

    // Разобранный control_response из stdin-двойника.
    private sealed record CtrlResp(string RequestId, string Subtype, string? Behavior, string? Message, string? Error);

    private static List<CtrlResp> ParseControlResponses(string stdinText)
    {
        var list = new List<CtrlResp>();
        foreach (var raw in stdinText.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            if (!raw.Contains("\"control_response\"", StringComparison.Ordinal)) continue;
            using var doc = JsonDocument.Parse(raw);
            var resp = doc.RootElement.GetProperty("response");
            string? Str(string name) => resp.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String
                ? v.GetString() : null;
            string? behavior = null, message = null;
            if (resp.TryGetProperty("response", out var body) && body.ValueKind == JsonValueKind.Object)
            {
                if (body.TryGetProperty("behavior", out var b)) behavior = b.GetString();
                if (body.TryGetProperty("message", out var m)) message = m.GetString();
            }
            list.Add(new CtrlResp(Str("request_id") ?? "", Str("subtype") ?? "", behavior, message, Str("error")));
        }
        return list;
    }

    // Текст входных строк (ход/«/compact») из stdin-двойника в порядке записей.
    private static List<string> StdinTexts(FakeQwenHandle handle)
    {
        var list = new List<string>();
        foreach (var raw in handle.StdinText.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            using var doc = JsonDocument.Parse(raw);
            var root = doc.RootElement;
            if (root.TryGetProperty("type", out var t) && t.GetString() == "user"
                && root.TryGetProperty("message", out var msg)
                && msg.TryGetProperty("content", out var content)
                && content.GetArrayLength() > 0
                && content[0].TryGetProperty("text", out var text))
                list.Add(text.GetString()!);
        }
        return list;
    }

    // ─── c1: control_request → control_response (карточка прав, цепочка H2E) ───────────────────

    [Fact]
    public async Task РазовоеСогласиеОдноДействиеПовторОтклонён()
    {
        var root = NewTempDir("qwen_h3b_c1_root");
        var profileBase = NewTempDir("qwen_h3b_c1_profile");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        var gateway = new FakeGateway();
        var info = new Session { Id = "sess-h3b-consent", Model = "qwen3-coder" };
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(info, ctx, gateway, spawner, profileBase);

            var send = session.SendMessageAsync("ход-один");
            await WaitUntilAsync(() => spawner.Started.Count == 1);
            var handle = spawner.Handles[0];
            handle.Out.Feed(InitLine(), ReplayLine(),
                ControlRequestLine("req-1", "run_shell_command", "tu-1", "{\"command\":\"ls\"}"));

            // Карточка прав — именно PermissionRequest ( Ask-ветка H2E), не вопрос.
            await WaitUntilAsync(() => messages.OfType<PermissionRequestMessage>().Any());
            var card = messages.OfType<PermissionRequestMessage>().Single();
            card.RequestId.Should().Be("req-1");
            card.ToolName.Should().Be("run_shell_command");

            // Разовое согласие: ровно ОДИН control_response с behavior=allow.
            session.RespondPermission("req-1", "allow");
            await WaitUntilAsync(() => ParseControlResponses(handle.StdinText).Count == 1);
            var resp = ParseControlResponses(handle.StdinText).Single();
            resp.Subtype.Should().Be("success");
            resp.Behavior.Should().Be("allow");

            // Повторный клик/дубль ответа — отклонён реестром: действие не удваивается.
            session.RespondPermission("req-1", "allow");
            await Task.Delay(150);
            ParseControlResponses(handle.StdinText).Should().HaveCount(1,
                "один ID — один ответ: повтор отклонён реестром (QwenReplyRace)");

            handle.Out.Feed(ResultLine());
            handle.Out.Close();
            await send;
            messages.OfType<ResultMessage>().Should().HaveCount(1);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    [Fact]
    public async Task ОтказПользователяДействиеНеСовершается()
    {
        var root = NewTempDir("qwen_h3b_deny_root");
        var profileBase = NewTempDir("qwen_h3b_deny_profile");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        var gateway = new FakeGateway();
        var info = new Session { Id = "sess-h3b-deny", Model = "qwen3-coder" };
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(info, ctx, gateway, spawner, profileBase);

            var send = session.SendMessageAsync("ход-один");
            await WaitUntilAsync(() => spawner.Started.Count == 1);
            var handle = spawner.Handles[0];
            handle.Out.Feed(InitLine(), ReplayLine(),
                ControlRequestLine("req-1", "run_shell_command", "tu-1", "{\"command\":\"rm -rf /\"}"));
            await WaitUntilAsync(() => messages.OfType<PermissionRequestMessage>().Any());

            // Отказ пользователя: control_response deny с комментарием — действие не совершается.
            session.RespondPermission("req-1", "deny");
            await WaitUntilAsync(() => ParseControlResponses(handle.StdinText).Count == 1);
            var resp = ParseControlResponses(handle.StdinText).Single();
            resp.Behavior.Should().Be("deny");
            resp.Message.Should().Contain("отклонил");

            handle.Out.Feed(ResultLine());
            handle.Out.Close();
            await send;
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    [Fact]
    public async Task ТайммаутКарточкиОтказИПозднийОтветОтклонён()
    {
        var root = NewTempDir("qwen_h3b_timeout_root");
        var profileBase = NewTempDir("qwen_h3b_timeout_profile");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        var gateway = new FakeGateway();
        var info = new Session { Id = "sess-h3b-timeout", Model = "qwen3-coder" };
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            // Шов сессии: укороченный тайм-аут ожидания (эталон — 60 минут, ClaudeSession :3557).
            await using var session = new QwenSession(info, ctx, gateway, spawner, profileBase,
                permissionWaitTimeout: TimeSpan.FromMilliseconds(150));

            var send = session.SendMessageAsync("ход-один");
            await WaitUntilAsync(() => spawner.Started.Count == 1);
            var handle = spawner.Handles[0];
            handle.Out.Feed(InitLine(), ReplayLine(),
                ControlRequestLine("req-1", "run_shell_command", "tu-1"));
            await WaitUntilAsync(() => messages.OfType<PermissionRequestMessage>().Any());

            // Тайм-аут: пользователь не ответил — отказ, ожидание погашено (Abandon).
            await WaitUntilAsync(() => ParseControlResponses(handle.StdinText).Count == 1);
            var resp = ParseControlResponses(handle.StdinText).Single();
            resp.Behavior.Should().Be("deny");
            resp.Message.Should().Contain("Тайм-аут");

            // Поздний клик после тайм-аута: отклонён реестром — второго ответа нет.
            session.RespondPermission("req-1", "allow");
            await Task.Delay(150);
            ParseControlResponses(handle.StdinText).Should().HaveCount(1);

            handle.Out.Feed(ResultLine());
            handle.Out.Close();
            await send;
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    [Fact]
    public async Task ЗапретУПотомкаБезКарточкиНольДействий()
    {
        var root = NewTempDir("qwen_h3b_child_root");
        var profileBase = NewTempDir("qwen_h3b_child_profile");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        var gateway = new FakeGateway();
        var info = new Session { Id = "sess-h3b-child", Model = "qwen3-coder" };
        try
        {
            // deny-правило проекта на инструмент: жёсткий запрет сильнее любого согласия (H2E).
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; },
                permissionRules: () => [new PermissionRule { Pattern = "run_shell_command", Action = "deny" }]);
            await using var session = new QwenSession(info, ctx, gateway, spawner, profileBase);

            var send = session.SendMessageAsync("ход-один");
            await WaitUntilAsync(() => spawner.Started.Count == 1);
            var handle = spawner.Handles[0];
            // Запрос от ПОТОМКА (субагент, agent_id): запрет действует на потомка так же.
            handle.Out.Feed(InitLine(), ReplayLine(),
                ControlRequestLine("req-1", "run_shell_command", "tu-1", "{\"command\":\"ls\"}", agentId: "agent-7"));

            // Карточка НЕ показывается (решение принято политикой), ответ — мгновенный deny.
            await WaitUntilAsync(() => ParseControlResponses(handle.StdinText).Count == 1);
            messages.OfType<PermissionRequestMessage>().Should().BeEmpty("запрет H2E решается без карточки");
            var resp = ParseControlResponses(handle.StdinText).Single();
            resp.Behavior.Should().Be("deny");
            resp.Message.Should().Contain("политикой сессии");

            handle.Out.Feed(ResultLine());
            handle.Out.Close();
            await send;
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    // ─── c1: вопрос с вариантами ОТЛИЧИМ от права; план; отмена запроса ─────────────────────────

    [Fact]
    public async Task ВопросСВариантаМИОтказПланаРазличаемыОтПрава()
    {
        var root = NewTempDir("qwen_h3b_q_root");
        var profileBase = NewTempDir("qwen_h3b_q_profile");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        var gateway = new FakeGateway();
        var info = new Session { Id = "sess-h3b-question", Model = "qwen3-coder" };
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(info, ctx, gateway, spawner, profileBase);

            var send = session.SendMessageAsync("ход-один");
            await WaitUntilAsync(() => spawner.Started.Count == 1);
            var handle = spawner.Handles[0];
            handle.Out.Feed(InitLine(), ReplayLine(),
                ControlRequestLine("req-q1", "AskUserQuestion", "tu-q1",
                    "{\"question\":\"Выберите вариант\",\"options\":[\"A\",\"B\"]}"),
                ControlRequestLine("req-p1", "ExitPlanMode", "tu-p1", "{\"plan\":\"шаг 1\"}"));

            // Вопрос — AskQuestionMessage (статус Waiting ставит SessionManager по карточке),
            // ОТЛИЧИМОЕ от PermissionRequestMessage: подмена типов смешала бы arbiter.
            await WaitUntilAsync(() => messages.OfType<AskQuestionMessage>().Any());
            var q = messages.OfType<AskQuestionMessage>().Single();
            q.ToolUseId.Should().Be("tu-q1");
            messages.OfType<PermissionRequestMessage>().Should().BeEmpty("вопрос — не запрос права");

            // План — PlanReviewMessage (НЕ авто-одобрение: план выносится на согласование).
            await WaitUntilAsync(() => messages.OfType<PlanReviewMessage>().Any());
            var p = messages.OfType<PlanReviewMessage>().Single();
            p.RequestId.Should().Be("req-p1");
            p.Plan.Should().Be("шаг 1");

            // Ответ на вопрос: control_response allow с обновлённым вводом (зеркало эталона
            // ClaudeSession.cs:3184-3195) — доказательство доставки для вызывающего.
            session.AnswerQuestion("tu-q1", "{\"answer\":\"B\"}");
            await WaitUntilAsync(() => ParseControlResponses(handle.StdinText).Count == 1);
            var qr = ParseControlResponses(handle.StdinText).Single();
            qr.RequestId.Should().Be("req-q1");
            qr.Behavior.Should().Be("allow");
            handle.StdinText.Should().Contain("updatedInput").And.Contain("\"B\"");

            // Отказ плана с комментарием: deny + message (эталон :3199-3217).
            session.RespondPlan("req-p1", approve: false, "уточни план");
            await WaitUntilAsync(() => ParseControlResponses(handle.StdinText).Count == 2);
            var pr = ParseControlResponses(handle.StdinText).Single(r => r.RequestId == "req-p1");
            pr.Behavior.Should().Be("deny");
            pr.Message.Should().Contain("уточни план");

            handle.Out.Feed(ResultLine());
            handle.Out.Close();
            await send;
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    [Fact]
    public async Task ПовторныйIdВопросаВтораяЗаявкаОтклонена()
    {
        var root = NewTempDir("qwen_h3b_dupq_root");
        var profileBase = NewTempDir("qwen_h3b_dupq_profile");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        var gateway = new FakeGateway();
        var info = new Session { Id = "sess-h3b-dupq", Model = "qwen3-coder" };
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(info, ctx, gateway, spawner, profileBase);

            var send = session.SendMessageAsync("ход-один");
            await WaitUntilAsync(() => spawner.Started.Count == 1);
            var handle = spawner.Handles[0];
            // Два кадра вопроса с ОДНИМ tool_use_id (повторная доставка/гонка): первая заявка
            // владеет карточкой, вторая получает честный отказ (subtype=error) — дубль ожидания.
            handle.Out.Feed(InitLine(), ReplayLine(),
                ControlRequestLine("req-q1", "AskUserQuestion", "tu-1", "{\"question\":\"В1\"}"),
                ControlRequestLine("req-q2", "AskUserQuestion", "tu-1", "{\"question\":\"В2\"}"));

            await WaitUntilAsync(() => messages.OfType<AskQuestionMessage>().Count() == 1);
            await WaitUntilAsync(() => ParseControlResponses(handle.StdinText).Count == 1);
            var dup = ParseControlResponses(handle.StdinText).Single();
            dup.RequestId.Should().Be("req-q2");
            dup.Subtype.Should().Be("error");
            dup.Error.Should().Contain("duplicate");

            // Ответ на первую заявку — работает (карточка её).
            session.AnswerQuestion("tu-1", "{\"answer\":\"A\"}");
            await WaitUntilAsync(() => ParseControlResponses(handle.StdinText).Count == 2);
            var first = ParseControlResponses(handle.StdinText).Single(r => r.RequestId == "req-q1");
            first.Behavior.Should().Be("allow");

            handle.Out.Feed(ResultLine());
            handle.Out.Close();
            await send;
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    [Fact]
    public async Task ОтменаЗапросаГаситКарточкуБезОтветнойЗаписи()
    {
        var root = NewTempDir("qwen_h3b_cancel_root");
        var profileBase = NewTempDir("qwen_h3b_cancel_profile");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        var gateway = new FakeGateway();
        var info = new Session { Id = "sess-h3b-cancel", Model = "qwen3-coder" };
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(info, ctx, gateway, spawner, profileBase);

            var send = session.SendMessageAsync("ход-один");
            await WaitUntilAsync(() => spawner.Started.Count == 1);
            var handle = spawner.Handles[0];
            handle.Out.Feed(InitLine(), ReplayLine(),
                ControlRequestLine("req-q1", "AskUserQuestion", "tu-1", "{\"question\":\"В\"}"));
            await WaitUntilAsync(() => messages.OfType<AskQuestionMessage>().Any());

            // CLI отозвал запрос (control_cancel_request): карточка снята, ожидания нет.
            handle.Out.Feed(ControlCancelLine("req-q1"));
            await Task.Delay(150);
            ParseControlResponses(handle.StdinText).Should().BeEmpty(
                "запрос снят — control_response не пишется (отвечать некому)");

            // Поздний ответ на снятый вопрос: отклонён (карточки нет) — записи нет.
            session.AnswerQuestion("tu-1", "{\"answer\":\"A\"}");
            await Task.Delay(150);
            ParseControlResponses(handle.StdinText).Should().BeEmpty();

            handle.Out.Feed(ResultLine());
            handle.Out.Close();
            await send;
            messages.OfType<ResultMessage>().Should().HaveCount(1);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    // D-H3B BLOCKER 3 (вердикт C-H3B): control_cancel во время ожидания права ГАСИТ
    // ожидание, и питмер НЕ блокируется карточкой: следующий кадр хода (result)
    // обрабатывается, ход завершается. До ремонта PumpAsync await'ил диспетч
    // последовательно — cancel не диспетчеризовался, и после 60-минутного тайм-аута
    // в stdin писался бы deny уже отозванному запросу, а поток замирал.
    [Fact]
    public async Task ОтменаВоВремяОжиданияПраваГаситОжиданиеИПитмерНеБлокируется()
    {
        var root = NewTempDir("qwen_h3b_cancelwait_root");
        var profileBase = NewTempDir("qwen_h3b_cancelwait_profile");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        var gateway = new FakeGateway();
        var info = new Session { Id = "sess-h3b-cancelwait", Model = "qwen3-coder" };
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            // Тайм-аут НЕ укорочен: смысл — отмена гасит ДОЛГОЕ ожидание, а не то,
            // что ожидание само истекло.
            await using var session = new QwenSession(info, ctx, gateway, spawner, profileBase);

            var send = session.SendMessageAsync("ход-один");
            await WaitUntilAsync(() => spawner.Started.Count == 1);
            var handle = spawner.Handles[0];
            handle.Out.Feed(InitLine(), ReplayLine(),
                ControlRequestLine("req-1", "run_shell_command", "tu-1", "{\"command\":\"ls\"}"));
            await WaitUntilAsync(() => messages.OfType<PermissionRequestMessage>().Any());

            // CLI отзывает запрос, пока карточка ждёт: cancel обязан диспетчеризоваться,
            // не взирая на ожидание (питмер не стоит на карточке).
            handle.Out.Feed(ControlCancelLine("req-1"));
            // Следующий кадр хода проходит — доказательство, что питмер не заблокирован
            // ожиданием (мутация «диспетч инлайн» — result не обработается, тест зависнет).
            handle.Out.Feed(ResultLine());
            handle.Out.Close();
            await AwaitCompletionAsync(send);

            // Ожидание погашено отменой: control_response не писан (ни allow, ни deny).
            ParseControlResponses(handle.StdinText).Should().BeEmpty(
                "ожидание погашено отменой — на отозванный запрос ничего не отвечается");
            messages.OfType<ResultMessage>().Should().HaveCount(1);

            // Поздний клик на отозванный запрос: отклонён реестром, записи нет.
            session.RespondPermission("req-1", "allow");
            await Task.Delay(150);
            ParseControlResponses(handle.StdinText).Should().BeEmpty();
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    // ─── c1: Стоп завершает попытку на генерации, инструменте и ожидании ───────────────────────

    [Fact]
    public async Task ОстановкаЗавершаетПопыткуНаГенерацииИнструментеИОжидании()
    {
        await ОстановкаСценарийAsync("генерация", async (h, m) =>
        {
            h.Out.Feed(TextDeltaLine("думаю"));
            await WaitUntilAsync(() => m.OfType<TextDeltaMessage>().Any());
        });
        await ОстановкаСценарийAsync("инструмент", async (h, m) =>
        {
            h.Out.Feed(AssistantToolUseLine("tu-1", "run_shell_command", "{\"command\":\"ls\"}"));
            await WaitUntilAsync(() => m.OfType<ToolUseMessage>().Any());
        });
        await ОстановкаСценарийAsync("ожидание", async (h, m) =>
        {
            h.Out.Feed(ControlRequestLine("req-1", "run_shell_command", "tu-1"));
            await WaitUntilAsync(() => m.OfType<PermissionRequestMessage>().Any());
        });
    }

    // Сценарий Stops: прогон поднят, кадр сценария подан и дожидается своего маркера, затем
    // Стоп (Interrupt), смерть процесса и завершение попытки без control-записей и без ошибки.
    private static async Task ОстановкаСценарийAsync(string label,
        Func<FakeQwenHandle, ConcurrentQueue<ServerMessage>, Task> доСтопа)
    {
        var root = NewTempDir("qwen_h3b_stop_root");
        var profileBase = NewTempDir("qwen_h3b_stop_profile");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        var gateway = new FakeGateway();
        var info = new Session { Id = "sess-h3b-stop-" + label, Model = "qwen3-coder" };
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(info, ctx, gateway, spawner, profileBase);
            var send = session.SendMessageAsync("ход-один");
            await WaitUntilAsync(() => spawner.Started.Count == 1);
            var handle = spawner.Handles[0];
            handle.Out.Feed(InitLine(), ReplayLine());
            await доСтопа(handle, messages);
            handle.Out.Close();

            // Стоп: убийство дерева процесса + гашение отложенных ожиданий (карточки не виснут).
            session.Interrupt();
            handle.Die(1);
            await AwaitCompletionAsync(send);

            // Убийств дерева ≥1: Стоп убивает прогон, уборка смерти добивает (CleanupAsync).
            handle.KillTreeCalls.Should().BeGreaterThanOrEqualTo(1, $"Стоп на {label} убивает дерево процесса");
            ParseControlResponses(handle.StdinText).Should().BeEmpty(
                "процесс убит — control_response не пишется (отвечать некому)");
            messages.OfType<ErrorMessage>().Should().BeEmpty(
                "смерть от остановки пользователя — ожидаемая, не ошибка хода");
            messages.OfType<ExitedMessage>().Should().HaveCount(1);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    // ─── c2: resume — известный ID, живой прогон, чужой/неизвестный ID, провал без маркера ─────

    [Fact]
    public async Task ResumeИзвестныйIdПродолжаетПослеСмерти()
    {
        var root = NewTempDir("qwen_h3b_resume_root");
        var profileBase = NewTempDir("qwen_h3b_resume_profile");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        var gateway = new FakeGateway();
        var info = new Session { Id = "sess-h3b-resume", Model = "qwen3-coder" };
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(info, ctx, gateway, spawner, profileBase);

            // Ход 1: родной ID пришёл из init.
            var send1 = session.SendMessageAsync("ход-один");
            await WaitUntilAsync(() => spawner.Started.Count == 1);
            var handle1 = spawner.Handles[0];
            handle1.Out.Feed(InitLine("native-1"), ReplayLine(), ResultLine());
            handle1.Out.Close();
            await send1;
            messages.OfType<SessionStartedMessage>().Single().IsResume.Should().BeFalse(
                "первый запуск адаптера: родного ID ещё не было");

            // Смерть между ходами: транскрипт живёт в профиле (isolated QWEN_HOME) — ход 2
            // восстанавливает родную сессию --resume <id> (sessionResume.ts:77-106).
            handle1.Die(0);
            await WaitUntilAsync(() => messages.OfType<ExitedMessage>().Any());

            var send2 = session.SendMessageAsync("ход-два");
            await WaitUntilAsync(() => spawner.Started.Count == 2, 10_000);
            // Известный родной ID обязан уезжать в --resume новой попытки.
            spawner.Started[1].Args.Should().ContainInOrder("--resume", "native-1");

            var handle2 = spawner.Handles[1];
            handle2.Out.Feed(InitLine("native-1"), ReplayLine("cmd-uuid-2"), ResultLine());
            handle2.Out.Close();
            await send2;

            var starts = messages.OfType<SessionStartedMessage>().ToList();
            starts.Should().HaveCount(2);
            starts[1].IsResume.Should().BeTrue("попытка стартовала с --resume: восстановление наследует идентичность");
            starts[1].ClaudeSessionId.Should().Be("native-1");
            StdinTexts(handle2).Should().Equal("ход-два");
            messages.OfType<ResultMessage>().Should().HaveCount(2);
            messages.OfType<ErrorMessage>().Should().BeEmpty("восстановление не ошибка хода");
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    [Fact]
    public async Task ResumeЖивойПрогонПереиспользуетсяБезResume()
    {
        var root = NewTempDir("qwen_h3b_liveroot_root");
        var profileBase = NewTempDir("qwen_h3b_liveroot_profile");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        var gateway = new FakeGateway();
        var info = new Session { Id = "sess-h3b-liveroot", Model = "qwen3-coder" };
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(info, ctx, gateway, spawner, profileBase);

            var send1 = session.SendMessageAsync("ход-один");
            await WaitUntilAsync(() => spawner.Started.Count == 1);
            var handle = spawner.Handles[0];
            handle.Out.Feed(InitLine("native-1"), ReplayLine(), ResultLine());
            await send1;

            // Ход 2 ЖИВОГО прогона: подпись та же, токен жив — ход уходит в этот же stdin
            // (--resume не нужен: прогон жив со своей историей; подпись не сдвигается).
            var send2 = session.SendMessageAsync("ход-два");
            await WaitUntilAsync(() => StdinTexts(handle).Count == 2);
            handle.Out.Feed(ReplayLine("cmd-uuid-2"), ResultLine());
            await send2;

            spawner.Started.Should().HaveCount(1, "живой совместимый прогон переиспользуется");
            StdinTexts(handle).Should().Equal("ход-один", "ход-два");
            messages.OfType<SessionStartedMessage>().Should().HaveCount(1);
            messages.OfType<ResultMessage>().Should().HaveCount(2);
            handle.Out.Close();
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    [Fact]
    public async Task ResumeНеизвестныйIdЯвныйОтказНоваяСессияНеСоздаётся()
    {
        var root = NewTempDir("qwen_h3b_ghost_root");
        var profileBase = NewTempDir("qwen_h3b_ghost_profile");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        var gateway = new FakeGateway();
        // Привязка H2D с чужим/неизвестным родным ID (после смены стора/профиля).
        var info = new Session
        {
            Id = "sess-h3b-ghost",
            Model = "qwen3-coder",
            HarnessBinding = new SessionHarnessBinding { HarnessKey = "qwen-code", NativeSessionId = "ghost-42" },
        };
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(info, ctx, gateway, spawner, profileBase);

            var send = session.SendMessageAsync("ход");
            await WaitUntilAsync(() => spawner.Started.Count == 1);
            spawner.Started[0].Args.Should().ContainInOrder("--resume", "ghost-42");

            // Движок отваливается с маркером провала резолва (sessionResume.ts:104,115-130).
            var handle = spawner.Handles[0];
            handle.StderrTail = "Error resuming session: Session ghost-42 not found (FATAL_INPUT_ERROR)";
            handle.Out.Close();
            handle.Die(2);
            await AwaitCompletionAsync(send);

            // Явный отказ восстановления: НОВАЯ сессия на место проваленной не создаётся,
            // родной ID не сбрасывается (инвариант c2).
            var err = messages.OfType<ErrorMessage>().Single();
            err.Text.Should().Contain("Не удалось восстановить сессию движка (resume)");
            err.Details.Should().Contain("Error resuming session").And.Contain("ghost-42").And.Contain("exit=2");
            messages.OfType<SessionStartedMessage>().Should().BeEmpty("сессия не начиналась — init не было");
            spawner.Started.Should().HaveCount(1, "повторного запуска без --resume не происходит");
            session.NativeSessionId.Should().Be("ghost-42",
                "родной ID проваленной попытки не сбрасывается и не подменяется (инвариант c2)");
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    [Fact]
    public async Task ResumeПровалБезМаркераСтруктурныйОтказ()
    {
        var root = NewTempDir("qwen_h3b_nomarker_root");
        var profileBase = NewTempDir("qwen_h3b_nomarker_profile");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        var gateway = new FakeGateway();
        var info = new Session
        {
            Id = "sess-h3b-nomarker",
            Model = "qwen3-coder",
            HarnessBinding = new SessionHarnessBinding { HarnessKey = "qwen-code", NativeSessionId = "ghost-7" },
        };
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(info, ctx, gateway, spawner, profileBase);

            var send = session.SendMessageAsync("ход");
            await WaitUntilAsync(() => spawner.Started.Count == 1);
            var handle = spawner.Handles[0];
            // Смерть до init БЕЗ маркера в stderr: классификация держится на структурном
            // признаке (resume-попытка + смерть до init) — текст явный, детали честные.
            handle.Out.Close();
            handle.Die(1);
            await AwaitCompletionAsync(send);

            var err = messages.OfType<ErrorMessage>().Single();
            err.Text.Should().Contain("завершился до начала сессии");
            err.Details.Should().Contain("маркер в stderr не подтверждён").And.Contain("resume=ghost-7");
            messages.OfType<SessionStartedMessage>().Should().BeEmpty();
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    // ─── c2: смена модели — подтверждение перезапуском или явный отказ жетона ───────────────────

    [Fact]
    public async Task СменаМоделиПодтвержденаПерезапуском()
    {
        var root = NewTempDir("qwen_h3b_model_root");
        var profileBase = NewTempDir("qwen_h3b_model_profile");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        var gateway = new FakeGateway();
        var info = new Session { Id = "sess-h3b-model", Model = "m-one" };
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(info, ctx, gateway, spawner, profileBase);

            var send1 = session.SendMessageAsync("ход-один");
            await WaitUntilAsync(() => spawner.Started.Count == 1);
            var handle1 = spawner.Handles[0];
            handle1.Out.Feed(InitLine("native-1", "m-one"), ReplayLine(), ResultLine());
            await send1;
            spawner.Started[0].Args.Should().ContainInOrder("--model", "m-one");

            // Смена модели: живого канала set_model нет (stdin только user — headlessSession.ts:757),
            // TrySetModelLive → false честно; ход уходит НОВЫМ процессом с --model и resume
            // родного ID. Подтверждение — кадр init нового процесса (SessionStarted с фактом).
            info.Model = "m-two";
            session.TrySetModelLive("m-two").Should().BeFalse("живого control-канала у headless нет");
            handle1.Out.Close();
            var send2 = session.SendMessageAsync("ход-два");
            await WaitUntilAsync(() => spawner.Started.Count == 2, 10_000);

            spawner.Started[1].Args.Should().ContainInOrder("--model", "m-two");
            spawner.Started[1].Args.Should().ContainInOrder("--resume", "native-1");
            handle1.KillTreeCalls.Should().BeGreaterThanOrEqualTo(1,
                "перезапуск убивает старый прогон (плановая смерть тихая)");

            var handle2 = spawner.Handles[1];
            handle2.Out.Feed(InitLine("native-1", "m-two"), ReplayLine("cmd-uuid-2"), ResultLine());
            handle2.Out.Close();
            await send2;

            var starts = messages.OfType<SessionStartedMessage>().ToList();
            starts.Should().HaveCount(2);
            starts[1].Model.Should().Be("m-two", "подтверждение смены модели — init нового процесса");
            starts[1].IsResume.Should().BeTrue();
            messages.OfType<ResultMessage>().Should().HaveCount(2);
            messages.OfType<ErrorMessage>().Should().BeEmpty();
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    [Fact]
    public async Task СменаМоделиЯвныйОтказЖетонаНольЗапусков()
    {
        var root = NewTempDir("qwen_h3b_gwreject_root");
        var profileBase = NewTempDir("qwen_h3b_gwreject_profile");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        var gateway = new FakeGateway { FailWith = "Шлюз отклонил ход: лимит аккаунта" };
        var info = new Session { Id = "sess-h3b-gwreject", Model = "m-two" };
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(info, ctx, gateway, spawner, profileBase);

            var send = session.SendMessageAsync("ход");
            await AwaitCompletionAsync(send);

            // Отказ маршрута — явный ErrorMessage ДО запуска: ноль процессов, ноль токенов.
            messages.OfType<ErrorMessage>().Single().Text.Should().Contain("Шлюз отклонил ход");
            spawner.Started.Should().BeEmpty();
            messages.OfType<SessionStartedMessage>().Should().BeEmpty();
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    [Fact]
    public async Task УточнениеИдущегоХодаВыключеноFailClosed()
    {
        var root = NewTempDir("qwen_h3b_steer_root");
        var profileBase = NewTempDir("qwen_h3b_steer_profile");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        var gateway = new FakeGateway();
        var info = new Session { Id = "sess-h3b-steer", Model = "qwen3-coder" };
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(info, ctx, gateway, spawner, profileBase);

            // У тега нет mid-turn-канала: stdin строго последовательный (headlessSession.ts:746-771),
            // вторая user-строка mid-turn — ход СЛЕДУЮЩИЙ (очередь), а не уточнение.
            // Маскировать под Accepted запрещено контрактом H2C — выключено честно, вызывающий
            // идёт видимой очередью следующего хода (отложенная схема, не запрет: QwenControlMatrix.Steer).
            // DIM-члены контракта вызываются ЧЕРЕЗ интерфейс (у класса QwenSession их нет —
            // переопределения нет, действует fail-closed умолчание контракта H2C).
            ILlmSessionAdapter adapter = session;
            var outcome = await adapter.TrySteerAsync("уточнение", "steer-1");
            outcome.Should().Be(SteerOutcome.Unsupported,
                "уточнение без доказательства доставки выключено: Accepted был бы подменой факта");
            adapter.HasSteerEcho("steer-1").Should().BeFalse("адаптер не видел никакого эха уточнения");
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    // ─── c2: эхо-корреляция result с ходом (--replay-user-messages) ─────────────────────────────

    [Fact]
    public async Task ЭхоЧужойРезультатДоЭхаПропускается()
    {
        var root = NewTempDir("qwen_h3b_echo_root");
        var profileBase = NewTempDir("qwen_h3b_echo_profile");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        var gateway = new FakeGateway();
        var info = new Session { Id = "sess-h3b-echo", Model = "qwen3-coder" };
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(info, ctx, gateway, spawner, profileBase);

            var send = session.SendMessageAsync("ход-один");
            await WaitUntilAsync(() => spawner.Started.Count == 1);
            var handle = spawner.Handles[0];
            // Дожидаемся ЗАПИСИ хода (эхо-корреляция взводится до записи в stdin).
            await WaitUntilAsync(() => handle.StdinText.Length > 0);
            // Init ленивый до первой user-строки (headlessSession.ts:761-765) — эхо ещё нет.
            handle.Out.Feed(InitLine());
            // ЧУЖОЙ result до эха (сирота resume/уведомление задачи): пропускается, единственный
            // терминал хода не двигается (семантика result-skip(preEcho), llm-providers.md :641-648).
            handle.Out.Feed(ResultLine());
            await Task.Delay(250);
            send.IsCompleted.Should().BeFalse("чужой result до эха не завершает ход");
            messages.OfType<ResultMessage>().Should().BeEmpty();

            // Эхо: CLI взялся за строку — ход свой; следующий result засчитывается.
            handle.Out.Feed(ReplayLine());
            handle.Out.Feed(ResultLine());
            handle.Out.Close();
            await AwaitCompletionAsync(send);
            messages.OfType<ResultMessage>().Should().HaveCount(1);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    [Fact]
    public async Task ЭхоОтсечкаFallbackЗасчитываетРезультат()
    {
        var root = NewTempDir("qwen_h3b_cutoff_root");
        var profileBase = NewTempDir("qwen_h3b_cutoff_profile");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        var gateway = new FakeGateway();
        var info = new Session { Id = "sess-h3b-cutoff", Model = "qwen3-coder" };
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            // Шов сессии: отсечка «эхо не поддерживается» (EchoCutoff эталона — 20 с).
            await using var session = new QwenSession(info, ctx, gateway, spawner, profileBase,
                echoCutoffMs: 120);

            var send = session.SendMessageAsync("ход-один");
            await WaitUntilAsync(() => spawner.Started.Count == 1);
            var handle = spawner.Handles[0];
            await WaitUntilAsync(() => handle.StdinText.Length > 0);
            handle.Out.Feed(InitLine());
            await Task.Delay(250); // отсечка прошла, эха так и нет
            // Fallback EchoCutoff: result засчитывается ходу — ход не голодает вечно.
            handle.Out.Feed(ResultLine());
            handle.Out.Close();
            await AwaitCompletionAsync(send);
            messages.OfType<ResultMessage>().Should().HaveCount(1);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    // D-H3B BLOCKER 2 (вердикт C-H3B): ход с ЕДИНСТВЕННЫМ result до эха и событий
    // (быстрый error-result, компактный синтетический) не теряет терминал: эхо не
    // приходит вовсе — watchdog отсечки EchoCutoff доыгрывает stash как result своего
    // хода, ход завершается ОДНИМ терминалом. До ремонта отсечка проверялась только
    // СЛЕДУЮЩИМ result'ом, а его не приходило: TurnTcs без дедлайна, _turnLock висел.
    [Fact]
    public async Task РезультатДоЭхаНеТеряетсяХодЗавершаетсяОднимТерминалом()
    {
        var root = NewTempDir("qwen_h3b_preecho_root");
        var profileBase = NewTempDir("qwen_h3b_preecho_profile");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        var gateway = new FakeGateway();
        var info = new Session { Id = "sess-h3b-preecho", Model = "qwen3-coder" };
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            // Шов сессии: короткая отсечка «эхо не поддерживается» (эталон — 20 с).
            await using var session = new QwenSession(info, ctx, gateway, spawner, profileBase,
                echoCutoffMs: 120);

            var send = session.SendMessageAsync("ход-один");
            await WaitUntilAsync(() => spawner.Started.Count == 1);
            var handle = spawner.Handles[0];
            await WaitUntilAsync(() => handle.StdinText.Length > 0);
            // Result до эха и событий хода — единственный терминал хода.
            handle.Out.Feed(InitLine(), ResultLine());
            // Эха нет вовсе: watchdog отсечки доыгрывает stash — ход завершается
            // (мутация «не stash'ить» — send не завершится, тест упадёт по потолку).
            await AwaitCompletionAsync(send, 5000);
            messages.OfType<ResultMessage>().Should().HaveCount(1,
                "ход с result до эха завершается ОДНИМ терминалом (watchdog отсечки)");
            handle.Out.Close();
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    // D3-H3B BLOCKER 1 (вердикт C-D-H3B): watchdog отсечки НЕ отыгрывает stash после событий
    // хода. Трасса дефекта: сирота resume-уведомления до эха → stash + watchdog; события нашего
    // хода (TurnGotEvent) приходят, но stash не сброшен; отсечка → watchdog реплеит сироту
    // как терминал (EndRace выигрывает), настоящий result отбрасывается. Эталон сбрасывает
    // PreEchoResultLine на событии модели (ClaudeSession.cs:7476/7492) — гард TurnGotEvent
    // в PreEchoWatchdogAsync — зеркало этого сброса. Мутация (убрать гард) — тест краснеет.
    [Fact]
    public async Task СиротаPreEchoПослеСобытийХодаНеОтыгрываетсяWatchdogом()
    {
        var root = NewTempDir("qwen_d3h3b_orphan_root");
        var profileBase = NewTempDir("qwen_d3h3b_orphan_profile");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        var gateway = new FakeGateway();
        var info = new Session { Id = "sess-d3h3b-orphan", Model = "qwen3-coder" };
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            // Шов сессии: короткая отсечка «эхо не поддерживается» (эталон — 20 с).
            await using var session = new QwenSession(info, ctx, gateway, spawner, profileBase,
                echoCutoffMs: 120);

            var send = session.SendMessageAsync("ход-один");
            await WaitUntilAsync(() => spawner.Started.Count == 1);
            var handle = spawner.Handles[0];
            await WaitUntilAsync(() => handle.StdinText.Length > 0);
            handle.Out.Feed(InitLine());
            // Сирота-резюме до эха и событий: пропускается как preEcho, копится в stash,
            // watchdog отсечки взведён.
            handle.Out.Feed(ResultLine(result: "сирота-резюме"));
            // События НАШЕГО хода: ход живой — stash устарел, реплея быть не должно.
            handle.Out.Feed(TextDeltaLine("модель пишет"));
            // Отсечка (120 мс) прошла, эха так и нет: watchdog сработал.
            await Task.Delay(300);
            // Сирота НЕ отыграна: терминала хода нет до настоящего result.
            send.IsCompleted.Should().BeFalse(
                "watchdog не отыгрывает stash после событий хода — сирота ≠ терминал хода");
            messages.OfType<ResultMessage>().Should().BeEmpty(
                "реплей сироты resume-уведомления стал бы ложным терминалом хода");

            // Настоящий result приходит отдельно: отсечка прошла — засчитывается штатно
            // (ветка fallback ShouldSkipResultAsPreEcho), ход завершается ОДНИМ терминалом.
            handle.Out.Feed(ResultLine(result: "настоящий-результат"));
            handle.Out.Close();
            await AwaitCompletionAsync(send);
            messages.OfType<ResultMessage>().Should().HaveCount(1,
                "ход завершается своим настоящим результатом, а не сиротой resume");
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    // D3-H3B BLOCKER 3 (вердикт C-D-H3B): окно между проверкой отсечки
    // (ShouldSkipResultAsPreEcho) и вычислением left в ArmPreEchoWatchdog. Если отсечка
    // прошла внутри окна (left<=0), старый код делал return БЕЗ взвода таймера — stash не
    // отыгрывался никем (единственный потребитель StashedPreEchoResult — сам watchdog),
    // ход висел навсегда. Новый код отыгрывает stash НЕМЕДЛЕННО. Шов: писатель-задержка
    // на логе result-skip(preEcho) — диспетчер застывает до отсечки (120 мс), окно
    // закрывается детерминированно. Мутация (вернуть return без взвода) — тест краснеет
    // по потолку AwaitCompletionAsync.
    [Fact]
    public async Task ОтыгрышStashПриПрошедшейОтсечкеХодНеВиснет()
    {
        var root = NewTempDir("qwen_d3h3b_window_root");
        var profileBase = NewTempDir("qwen_d3h3b_window_profile");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        var gateway = new FakeGateway();
        var info = new Session { Id = "sess-d3h3b-window", Model = "qwen3-coder" };
        var originalOut = Console.Out;
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(info, ctx, gateway, spawner, profileBase,
                echoCutoffMs: 120);

            var send = session.SendMessageAsync("ход-один");
            await WaitUntilAsync(() => spawner.Started.Count == 1);
            var handle = spawner.Handles[0];
            await WaitUntilAsync(() => handle.StdinText.Length > 0);
            handle.Out.Feed(InitLine());
            // Писатель-шов установлен ДО подачи result: лог отбрасывания задержит
            // диспетчер на 400 мс — до вычисления left отсечка (120 мс) уже прошла.
            Console.SetOut(new StallOnSkipLogWriter());
            try
            {
                // Единственный result до эха (событий хода нет — ход доигрывает реплеем):
                // проверка отсечки прошла (до отсечки ещё не дошло), а к моменту
                // вычисления left отсечка уже истекла — «истекает в момент stash».
                handle.Out.Feed(ResultLine(result: "единственный-результат-до-эха"));
                await AwaitCompletionAsync(send, 5000);
            }
            finally
            {
                Console.SetOut(originalOut);
            }
            messages.OfType<ResultMessage>().Should().HaveCount(1,
                "ход с единственным result до эха завершается реплеем (окно left<=0)");
            handle.Out.Close();
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    // ─── c2: сжатие /compact — инициация ходом, порядок блоков сохраняется ──────────────────────

    [Fact]
    public async Task СжатиеХодомCompactИПорядокБлоков()
    {
        var root = NewTempDir("qwen_h3b_compact_root");
        var profileBase = NewTempDir("qwen_h3b_compact_profile");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        var gateway = new FakeGateway();
        var info = new Session { Id = "sess-h3b-compact", Model = "qwen3-coder" };
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(info, ctx, gateway, spawner, profileBase);

            var send1 = session.SendMessageAsync("ход-один");
            await WaitUntilAsync(() => spawner.Started.Count == 1);
            var handle = spawner.Handles[0];
            handle.Out.Feed(InitLine(), ReplayLine(), ResultLine());
            await send1;

            // Сжатие — команда сессии: ход «/compact» в stdin живого прогона (sessionSlashCommands.ts:76-84,
            // перехват в ThreadSession.runTurn; зеркало эталона ClaudeSession.CompactAsync :2988).
            session.CompactAsync();
            await WaitUntilAsync(() => StdinTexts(handle).Count == 2 && StdinTexts(handle)[1] == "/compact");

            // Фреймы сжатия: эхо команды → compact_boundary → синтетический result (num_turns=0).
            handle.Out.Feed(ReplayLine("cmd-uuid-2"), CompactBoundaryLine("manual"), ResultLine());
            await WaitUntilAsync(() => messages.OfType<CompactBoundaryMessage>().Any());
            await WaitUntilAsync(() => messages.OfType<ResultMessage>().Count() == 2);

            var boundary = messages.OfType<CompactBoundaryMessage>().Single();
            boundary.Trigger.Should().Be("manual");
            boundary.PreTokens.Should().Be(5000);
            boundary.PostTokens.Should().Be(800);
            // Порядок блоков после сжатия: boundary РАНО result'у сжатого хода — transcript
            // хранит compact_boundary, resume восстановит историю в этом порядке (c2).
            // Индекс ищем ОБХОДОМ: ResultMessage — record (value equality), IndexOf нашёл бы
            // ПЕРвый равный результат, а не позиции последнего.
            var all = messages.ToList();
            int boundaryIdx = all.IndexOf(boundary);
            int lastResultIdx = -1;
            for (int i = all.Count - 1; i >= 0; i--) if (all[i] is ResultMessage) { lastResultIdx = i; break; }
            boundaryIdx.Should().BeLessThan(lastResultIdx);
            handle.Out.Close();
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    // ─── c3: матрица путей — полнота и честность статусов ───────────────────────────────────────

    [Fact]
    public void МатрицаУправленияПокрытаИСтатусыЧестные()
    {
        var cases = Enum.GetValues<QwenControlCase>();
        var verdicts = QwenControlMatrix.All;
        verdicts.Select(v => v.Case).Should().OnlyHaveUniqueItems("каждый путь — ровно один вердикт");
        verdicts.Select(v => v.Case).OrderBy(c => c.ToString())
            .Should().Equal(cases.OrderBy(c => c.ToString()),
                "матрица покрывает ВСЕ пути постановки: пропущенный путь — незамеченный");
        foreach (var v in verdicts)
        {
            v.Reason.Should().NotBeNullOrWhiteSpace($"путь {v.Case} обязан нести трассу или причину");
            v.Reason.Length.Should().BeGreaterThan(60, $"причина пути {v.Case} — трасса, не отписка");
        }

        // Честность статусов: отложенная схема НЕ запрещена (механизм адаптера протестирован
        // синтетическими кадрами — тесты выше), но и не выдан за работающий (канал в текущей
        // конфигурации запуска отсутствует — трасса в Reason, мост — NeedsCoordination).
        QwenControlMatrix.Verdict(QwenControlCase.Resume).Status.Should().Be(QwenControlStatus.Available);
        QwenControlMatrix.Verdict(QwenControlCase.Compact).Status.Should().Be(QwenControlStatus.Available);
        QwenControlMatrix.Verdict(QwenControlCase.Interrupt).Status.Should().Be(QwenControlStatus.Available);
        QwenControlMatrix.Verdict(QwenControlCase.PermissionCard).Status.Should().Be(QwenControlStatus.NeedsCoordination);
        QwenControlMatrix.Verdict(QwenControlCase.SetPermissionMode).Status.Should().Be(QwenControlStatus.NeedsCoordination);
        QwenControlMatrix.Verdict(QwenControlCase.Question).Status.Should().Be(QwenControlStatus.Unsupported);
        QwenControlMatrix.Verdict(QwenControlCase.PlanApproval).Status.Should().Be(QwenControlStatus.Unsupported);
        QwenControlMatrix.Verdict(QwenControlCase.Steer).Status.Should().Be(QwenControlStatus.Unsupported);
        QwenControlMatrix.Verdict(QwenControlCase.Hooks).Status.Should().Be(QwenControlStatus.Unsupported);
        QwenControlMatrix.Verdict(QwenControlCase.SetModel).Status.Should().Be(QwenControlStatus.RestartOnly);
        QwenControlMatrix.Verdict(QwenControlCase.Mcp).Status.Should().Be(QwenControlStatus.EngineInternal);
        QwenControlMatrix.Verdict(QwenControlCase.BuiltInTool).Status.Should().Be(QwenControlStatus.EngineInternal);
        QwenControlMatrix.Verdict(QwenControlCase.Subagent).Status.Should().Be(QwenControlStatus.EngineInternal);
        QwenControlMatrix.Verdict(QwenControlCase.InitialPrompt).Status.Should().Be(QwenControlStatus.NotDelivered);
        QwenControlMatrix.Verdict(QwenControlCase.Skills).Status.Should().Be(QwenControlStatus.NotDelivered);
        QwenControlMatrix.Verdict(QwenControlCase.Memory).Status.Should().Be(QwenControlStatus.NotDelivered);
        QwenControlMatrix.Verdict(QwenControlCase.Effort).Status.Should().Be(QwenControlStatus.NotDelivered);
        QwenControlMatrix.Verdict(QwenControlCase.DescendantLists).Status.Should().Be(QwenControlStatus.NotDelivered);
    }

    // ─── c3: запуск без обхода прав — ни yolo, ни --approval-mode, ни approvalMode в settings ───

    [Fact]
    public async Task ЗапускБезОбходаПравНиYoloНиApprovalMode()
    {
        var root = NewTempDir("qwen_h3b_nobypass_root");
        var profileBase = NewTempDir("qwen_h3b_nobypass_profile");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        var gateway = new FakeGateway();
        var info = new Session { Id = "sess-h3b-nobypass", Model = "qwen3-coder" };
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(info, ctx, gateway, spawner, profileBase);

            var send = session.SendMessageAsync("ход-один");
            await WaitUntilAsync(() => spawner.Started.Count == 1);
            var spec = spawner.Started[0];

            // Маппинг режимов CCS на --approval-mode НЕ вводится молча: yolo/auto-edit обходят
            // жёсткие отказы H2E (вики, deny-правила, гард координатора) без запроса к CCS —
            // это обход прав. Решение о маппинге/мосте — за согласованием (QwenControlMatrix).
            spec.Args.Should().NotContain(a =>
                a.Contains("yolo", StringComparison.OrdinalIgnoreCase)
                || a.Contains("approval-mode", StringComparison.OrdinalIgnoreCase)
                || a.Contains("auto-edit", StringComparison.OrdinalIgnoreCase),
                "авторезущие режимы движка в аргументах запуска нет");

            // per-run settings: ни approvalMode, ни bypass-флагов.
            var settingsPath = Path.Combine(profileBase, "ccs-qwen", "sess-h3b-nobypass", ".qwen", "settings.json");
            await WaitUntilAsync(() => File.Exists(settingsPath));
            var settings = File.ReadAllText(settingsPath).ToLowerInvariant();
            settings.Should().NotContain("yolo")
                .And.NotContain("approvalmode")
                .And.NotContain("bypasspermissions");

            // Живой канал смены режима прав нет — false честно (применится пересозданием).
            session.TrySetPermissionModeLive(ClaudeMode.Bypass).Should().BeFalse();
            session.TrySetPermissionModeLive(ClaudeMode.DontAsk).Should().BeFalse();

            var handle = spawner.Handles[0];
            handle.Out.Feed(InitLine(), ReplayLine(), ResultLine());
            handle.Out.Close();
            await send;
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    // ─── c4: QwenReplyRace — запоздалое согласие, повторный ID, сбой записи, гонки реестра ─────

    [Fact]
    public async Task QwenReplyRaceЗапоздалоеСогласиеПослеСмертиОтклонено()
    {
        var root = NewTempDir("qwen_h3b_race_root");
        var profileBase = NewTempDir("qwen_h3b_race_profile");
        var messages = new ConcurrentQueue<ServerMessage>();
        var spawner = new FakeSpawner();
        var gateway = new FakeGateway();
        var info = new Session { Id = "sess-h3b-race", Model = "qwen3-coder" };
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(info, ctx, gateway, spawner, profileBase);

            var send = session.SendMessageAsync("ход-один");
            await WaitUntilAsync(() => spawner.Started.Count == 1);
            var handle = spawner.Handles[0];
            handle.Out.Feed(InitLine(), ReplayLine(),
                ControlRequestLine("req-1", "run_shell_command", "tu-1"));
            await WaitUntilAsync(() => messages.OfType<PermissionRequestMessage>().Any());

            // Смерть прогона гасит ожидание (карточка не зависает — P30 эталона).
            handle.Out.Close();
            handle.Die(1);
            await AwaitCompletionAsync(send);
            messages.OfType<ErrorMessage>().Single().Text.Should().Contain("во время хода");

            // ЗАПОЗДАЛОЕ СОГЛАСИЕ после отмены: отклонено реестром — control_response нет.
            session.RespondPermission("req-1", "allow");
            await Task.Delay(200);
            ParseControlResponses(handle.StdinText).Should().BeEmpty(
                "согласие после смерти попытки не пишет в мёртвый stdin");
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    [Fact]
    public async Task QwenReplyRaceСбойЗаписиОтказБезПовтора()
    {
        var root = NewTempDir("qwen_h3b_writefail_root");
        var profileBase = NewTempDir("qwen_h3b_writefail_profile");
        var messages = new ConcurrentQueue<ServerMessage>();
        var gateway = new FakeGateway();
        var info = new Session { Id = "sess-h3b-writefail", Model = "qwen3-coder" };
        // Двойник со сбросом записи: первая запись (ход) проходит, вторая (control_response) — сбой.
        var handle = new FakeQwenHandle();
        handle.In.FailAfter = 1;
        var spawner = new FailAfterSpawner(handle);
        try
        {
            var ctx = Ctx(root, m => { messages.Enqueue(m); return Task.CompletedTask; });
            await using var session = new QwenSession(info, ctx, gateway, spawner, profileBase);

            var send = session.SendMessageAsync("ход-один");
            await WaitUntilAsync(() => handle.In.Writes == 1);
            handle.Out.Feed(InitLine(), ReplayLine(),
                ControlRequestLine("req-1", "run_shell_command", "tu-1"));
            await WaitUntilAsync(() => messages.OfType<PermissionRequestMessage>().Any());

            // Сбой записи control_response: ОТКАЗ БЕЗ ПОВТОРА — ретрая нет (Writes замирает на 2).
            session.RespondPermission("req-1", "allow");
            await Task.Delay(250);
            handle.In.Writes.Should().Be(2, "сбой записи не переотправляется: попытка ровно одна");
            ParseControlResponses(handle.StdinText).Should().BeEmpty("ответ не записался — в stdin пусто");

            // Ход жив: сбой control-записи его не убивает, результат проходит штатно.
            handle.Out.Feed(ResultLine());
            handle.Out.Close();
            await AwaitCompletionAsync(send);
            messages.OfType<ResultMessage>().Should().HaveCount(1);
            messages.OfType<ErrorMessage>().Should().BeEmpty();
        }
        finally
        {
            Directory.Delete(root, recursive: true);
            Directory.Delete(profileBase, recursive: true);
        }
    }

    // Спан, отдающий один предписанный хендл (сбой записи stdin — QwenReplyRace).
    private sealed class FailAfterSpawner(FakeQwenHandle handle) : IQwenProcessSpawner
    {
        public IQwenProcessHandle Start(ProcessSpec spec) => handle;
    }

    [Fact]
    public async Task QwenReplyRaceРеестрОдинВладелецIdПриГонке()
    {
        var registry = new QwenPendingControls();
        var attempt = new QwenAttempt { Id = 1, Handle = null!, Reader = null! };

        // Гонка РЕГИСТРАции повторного ID: ровно одна заявка владеет, вторая не заводится.
        const int n = 32;
        var registered = new QwenPendingControls.Entry?[n];
        await Task.WhenAll(Enumerable.Range(0, n).Select(i => Task.Run(
            () => registered[i] = registry.TryRegister("req-1", attempt, 1, "run_shell_command", "tu-1"))));
        registered.Count(e => e is not null).Should().Be(1,
            "первая заявка владеет ID: повторная не заводится (карточка и ожидание — у первой)");

        // Гонка ОТВЕТА по тому же ID: ровно один Responded, остальные — Unknown.
        var outcomes = new QwenRespondOutcome[n];
        await Task.WhenAll(Enumerable.Range(0, n).Select(i => Task.Run(
            () => outcomes[i] = registry.TryRespond("req-1", "allow", attempt))));
        outcomes.Count(o => o == QwenRespondOutcome.Responded).Should().Be(1);
        outcomes.Count(o => o == QwenRespondOutcome.Unknown).Should().Be(n - 1);
        registry.Count.Should().Be(0);

        // После ответа ID свободен: новый запрос с тем же ID — новая заявка (ответ не держит id).
        registry.TryRegister("req-1", attempt, 2, "run_shell_command", "tu-1")
            .Should().NotBeNull("отвеченный ID не блокирует новый запрос с тем же id");
    }

    [Fact]
    public async Task QwenReplyRaceЧужаяПопыткаИПогашениеОтклоняются()
    {
        var registry = new QwenPendingControls();
        var a1 = new QwenAttempt { Id = 1, Handle = null!, Reader = null! };
        var a2 = new QwenAttempt { Id = 2, Handle = null!, Reader = null! };
        var entry = registry.TryRegister("req-1", a1, 1, "run_shell_command", "tu-1");
        entry.Should().NotBeNull();

        // Ответ ЧУЖИМ попытки (фокус не совпал): отклонён, запись снята — вторая линия защиты
        // после CancelForAttempt. Мутация «убрать сверку попытки» делает этот тест красным (c4).
        registry.TryRespond("req-1", "allow", a2).Should().Be(QwenRespondOutcome.StaleAttempt);
        registry.Count.Should().Be(0);
        entry!.IsSettled.Should().BeTrue();
        (await QwenPendingControls.AwaitDecisionAsync(entry, TimeSpan.FromMilliseconds(50)))
            .Should().Be("cancelled", "ожидание чужой попытки гасится, а не висит");

        // Запоздалый ответ после погашения: отклонён (записи нет).
        registry.TryRespond("req-1", "allow", a1).Should().Be(QwenRespondOutcome.Unknown);

        // Тайм-аут гасит ожидание; поздний клик — отклонён (Abandon снимает запись).
        var entry2 = registry.TryRegister("req-2", a1, 2, "write_file", "tu-2");
        entry2.Should().NotBeNull();
        var waited = await QwenPendingControls.AwaitDecisionAsync(entry2!, TimeSpan.FromMilliseconds(30));
        waited.Should().BeNull("тайм-аут: пользователь не ответил");
        registry.Abandon(entry2!);
        registry.Count.Should().Be(0);
        registry.TryRespond("req-2", "allow", a1).Should().Be(QwenRespondOutcome.Unknown);

        // Смерть попытки гасит ТОЛЬКО её ожидания; чужие — нет.
        var e3 = registry.TryRegister("req-3", a1, 3, "read_file", "tu-3")!;
        var e4 = registry.TryRegister("req-4", a2, 4, "read_file", "tu-4")!;
        registry.CancelForAttempt(a1).Should().Be(1);
        e3.IsSettled.Should().BeTrue();
        e4.IsSettled.Should().BeFalse("ожидание чужой попытки смертью другой не гасится");
        registry.CancelAll().Should().Be(1);
        e4.IsSettled.Should().BeTrue();

        // Отзыв запроса клипом CLI: гасит ожидание; чужого id — no-op.
        var e5 = registry.TryRegister("req-5", a1, 5, "read_file", "tu-5")!;
        registry.CancelRequest("req-5").Should().BeTrue();
        e5.IsSettled.Should().BeTrue();
        registry.CancelRequest("нет-такого").Should().BeFalse();
    }

    // D-H3B BLOCKER 1 (вердикт C-H3B): решение «тайм-аут/клик» АТОМАРНО. Детерминированно:
    // выигравший клик отправляет движку свой behavior (allow); проигравший тайм-ауту клик
    // получает StaleAttempt, а не Responded — согласие больше не выглядит заявленным, когда
    // движку уже ушёл deny. Гонка на барьере: обе стороны release одновременно — исход
    // недетерминирован, проверяется инвариант в обеих ветках (behavior==null ⟺ StaleAttempt).
    [Fact]
    public async Task QwenReplyRaceГонкаТаймаутИКликБарьерАтомарна()
    {
        var registry = new QwenPendingControls();
        var attempt = new QwenAttempt { Id = 1, Handle = null!, Reader = null! };

        // Выигравший клик: ожидающий получает его поведение — allow уходит движку.
        var won = registry.TryRegister("req-won", attempt, 1, "run_shell_command", "tu-1")!;
        registry.TryRespond("req-won", "allow", attempt).Should().Be(QwenRespondOutcome.Responded);
        (await QwenPendingControls.AwaitDecisionAsync(won, TimeSpan.FromMilliseconds(50)))
            .Should().Be("allow", "выигравший клик отправляет allow: ожидание получило его behavior");

        // Проигравший клик: тайм-аут атомарно заявил погашение (заявка внутри
        // AwaitDecisionAsync) — поздний клик отклонён StaleAttempt. Мутация «убрать
        // заявку тайм-аута» вернула бы здесь Responded — тест краснеет.
        var lost = registry.TryRegister("req-lost", attempt, 2, "run_shell_command", "tu-2")!;
        (await QwenPendingControls.AwaitDecisionAsync(lost, TimeSpan.FromMilliseconds(30)))
            .Should().BeNull("тайм-аут: пользователь не ответил вовремя");
        registry.TryRespond("req-lost", "allow", attempt).Should().Be(QwenRespondOutcome.StaleAttempt,
            "клик, проигравший тайм-ауту, не фиксирует Responded");

        // Гонка на барьере: ровно одна сторона выигрывает; реестр не держит запись.
        for (int round = 0; round < 20; round++)
        {
            var reg = new QwenPendingControls();
            var entry = reg.TryRegister("req-1", attempt, 3, "run_shell_command", "tu-3")!;
            var barrier = new Barrier(2);
            var timeoutTask = Task.Run(async () =>
            {
                barrier.SignalAndWait();
                return await QwenPendingControls.AwaitDecisionAsync(entry, TimeSpan.Zero);
            });
            var clickTask = Task.Run(() =>
            {
                barrier.SignalAndWait();
                return reg.TryRespond("req-1", "allow", attempt);
            });
            var behavior = await timeoutTask;
            var outcome = await clickTask;
            if (behavior is null)
                outcome.Should().Be(QwenRespondOutcome.StaleAttempt,
                    $"раунд {round}: тайм-аут выиграл гонку — проигравший клик не фиксирует Responded");
            else
            {
                behavior.Should().Be("allow", $"раунд {round}: выигравший клик отправляет свой behavior движку");
                outcome.Should().Be(QwenRespondOutcome.Responded, $"раунд {round}");
            }
            reg.Count.Should().Be(0, $"раунд {round}: после гонки реестр запись не держит");
        }
    }
}