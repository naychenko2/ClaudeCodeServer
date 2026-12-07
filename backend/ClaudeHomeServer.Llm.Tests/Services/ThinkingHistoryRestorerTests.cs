using System.Text;
using System.Text.Json.Nodes;
using ClaudeHomeServer.Services.Llm.Gateway;
using ClaudeHomeServer.Tests.Services.Gateway;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// Восстановление thinking-блоков истории из транскрипта CLI (дефект c5266392): первый запрос
// нового процесса CLI 2.1.337 идёт без рассуждений прошлых ответов, шлюз возвращает их из
// транскрипта сессии — запрос совпадает с тем, что шлёт живой процесс, и префиксный кэш
// vLLM берёт историю целиком.
public sealed class ThinkingHistoryRestorerTests : IDisposable
{
    private const string SessionId = "6b06354a-59c1-484a-af02-7eab43acd163";
    private readonly string _root = Path.Combine(Path.GetTempPath(), "thinking-restore-" + Guid.NewGuid().ToString("N"));
    private string Projects => Path.Combine(_root, "projects");

    public ThinkingHistoryRestorerTests() => Directory.CreateDirectory(Path.Combine(Projects, "-srv-proj"));

    public void Dispose()
    {
        try { Directory.Delete(_root, recursive: true); }
        catch (IOException) { /* временная папка — не критично */ }
    }

    // Строка транскрипта: CLI пишет каждый блок ответа отдельной строкой с тем же message.id.
    private static string Line(string messageId, JsonObject block) => new JsonObject
    {
        ["type"] = "assistant",
        ["message"] = new JsonObject
        {
            ["id"] = messageId,
            ["role"] = "assistant",
            ["content"] = new JsonArray(block),
        },
    }.ToJsonString();

    private void WriteTranscript(params string[] lines) =>
        File.WriteAllLines(Path.Combine(Projects, "-srv-proj", SessionId + ".jsonl"), lines);

    private static JsonObject Think(string text) => new()
    {
        ["type"] = "thinking",
        ["thinking"] = text,
        ["signature"] = "sig-" + text,
    };

    private static JsonObject ToolUse(string id) => new()
    {
        ["type"] = "tool_use",
        ["id"] = id,
        ["name"] = "Bash",
        ["input"] = new JsonObject { ["command"] = "ls" },
    };

    private static JsonObject ToolResult(string id) => new()
    {
        ["type"] = "tool_result",
        ["tool_use_id"] = id,
        ["content"] = "ok",
    };

    private static JsonObject Text(string text) => new() { ["type"] = "text", ["text"] = text };

    private static JsonObject Msg(string role, params JsonNode[] blocks) => new()
    {
        ["role"] = role,
        ["content"] = new JsonArray(blocks),
    };

    private static string UserId(string sessionId) => new JsonObject
    {
        ["device_id"] = "dev",
        ["account_uuid"] = "",
        ["session_id"] = sessionId,
    }.ToJsonString();

    // thinkingType null — запрос без параметра thinking.
    private static byte[] Body(JsonArray messages, string? thinkingType = "adaptive", string? userId = null)
    {
        var root = new JsonObject
        {
            ["model"] = "qwen4-35b",
            ["messages"] = messages,
            ["metadata"] = new JsonObject { ["user_id"] = userId ?? UserId(SessionId) },
        };
        if (thinkingType is not null) root["thinking"] = new JsonObject { ["type"] = thinkingType };
        return Encoding.UTF8.GetBytes(root.ToJsonString());
    }

    // Беседа: вызов инструмента и итоговый текст, у обоих ответов есть рассуждение.
    private void WriteConversation() => WriteTranscript(
        Line("msg-1", Think("план")), Line("msg-1", ToolUse("tool-1")),
        Line("msg-2", Think("итог")), Line("msg-2", Text("готово")));

    // Запрос после --resume: та же история без рассуждений.
    private static JsonArray ResumedHistory() => new(
        Msg("user", Text("задача")),
        Msg("assistant", ToolUse("tool-1")),
        Msg("user", ToolResult("tool-1")),
        Msg("assistant", Text("готово")),
        Msg("user", Text("дальше")));

    // Запрос живого процесса: история с рассуждениями.
    private static JsonArray LiveHistory() => new(
        Msg("user", Text("задача")),
        Msg("assistant", Think("план"), ToolUse("tool-1")),
        Msg("user", ToolResult("tool-1")),
        Msg("assistant", Think("итог"), Text("готово")),
        Msg("user", Text("дальше")));

    private static JsonNode Messages(byte[] body) => JsonNode.Parse(Encoding.UTF8.GetString(body))!["messages"]!;

    private static IEnumerable<string> BlockTypes(byte[] body, int message) =>
        Messages(body)[message]!["content"]!.AsArray().Select(b => b!["type"]!.GetValue<string>());

    [Fact]
    public void Restore_ResumedRequest_EqualsLiveRequest()
    {
        WriteConversation();

        var restored = ThinkingHistoryRestorer.Restore(Body(ResumedHistory()), Projects, out var stats);

        stats.Should().Be(new ThinkingRestoreStats(RestoredBlocks: 2, Messages: 2));
        JsonNode.DeepEquals(Messages(restored), Messages(Body(LiveHistory()))).Should().BeTrue(
            "после восстановления первый запрос нового процесса совпадает с запросом живого");
    }

    [Fact]
    public void Restore_HistoryAlreadyHasThinking_BodyUntouched()
    {
        WriteConversation();
        var body = Body(LiveHistory());

        ThinkingHistoryRestorer.Restore(body, Projects, out var stats).Should().BeSameAs(body);
        stats.RestoredBlocks.Should().Be(0);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("disabled")]
    public void Restore_ThinkingOff_BodyUntouched(string? thinkingType)
    {
        WriteConversation();
        var body = Body(ResumedHistory(), thinkingType);

        ThinkingHistoryRestorer.Restore(body, Projects, out _).Should().BeSameAs(body);
    }

    // Блоки ответа разошлись с транскриптом — этот ответ остаётся как есть, остальные восстанавливаются.
    [Fact]
    public void Restore_BlocksDiffer_OnlyMatchingMessageRestored()
    {
        WriteConversation();
        var history = ResumedHistory();
        history[1] = Msg("assistant", Text("лишний текст"), ToolUse("tool-1"));

        var restored = ThinkingHistoryRestorer.Restore(Body(history), Projects, out var stats);

        stats.Should().Be(new ThinkingRestoreStats(RestoredBlocks: 1, Messages: 1));
        BlockTypes(restored, 1).Should().Equal("text", "tool_use");
        BlockTypes(restored, 3).Should().Equal("thinking", "text");
    }

    // Один и тот же текст в двух ответах — по нему ответ не узнать, рассуждение не ставится.
    [Fact]
    public void Restore_AmbiguousText_NotRestored()
    {
        WriteTranscript(
            Line("msg-1", Think("первое")), Line("msg-1", Text("ок")),
            Line("msg-2", Think("второе")), Line("msg-2", Text("ок")));
        var body = Body(new JsonArray(Msg("user", Text("вопрос")), Msg("assistant", Text("ок")), Msg("user", Text("ещё"))));

        ThinkingHistoryRestorer.Restore(body, Projects, out var stats).Should().BeSameAs(body);
        stats.RestoredBlocks.Should().Be(0);
    }

    // CLI сам вырезает рассуждения беседы (вложение thinking_stripped, например после смены
    // модели) — шлюз их не возвращает. Пометка из ветки сабагента главную беседу не касается.
    [Theory]
    [InlineData(false, false)]
    [InlineData(true, true)]
    public void Restore_ThinkingStrippedMark(bool sidechain, bool expectRestored)
    {
        var mark = new JsonObject
        {
            ["type"] = "attachment",
            ["isSidechain"] = sidechain,
            ["attachment"] = new JsonObject { ["type"] = "thinking_stripped", ["scope"] = "all" },
        }.ToJsonString();
        WriteTranscript(
            Line("msg-1", Think("план")), Line("msg-1", ToolUse("tool-1")), mark,
            Line("msg-2", Think("итог")), Line("msg-2", Text("готово")));
        var body = Body(ResumedHistory());

        var restored = ThinkingHistoryRestorer.Restore(body, Projects, out var stats);

        (stats.RestoredBlocks > 0).Should().Be(expectRestored);
        if (!expectRestored) restored.Should().BeSameAs(body);
    }

    [Theory]
    [InlineData("user_abc_account__session_" + SessionId, true)] // старый формат metadata.user_id
    [InlineData("""{"session_id":"../../etc/passwd"}""", false)] // не UUID — путь не собирается
    [InlineData("""{"session_id":"00000000-0000-4000-8000-000000000000"}""", false)] // транскрипта нет
    public void Restore_SessionIdFormats(string userId, bool expectRestored)
    {
        WriteConversation();
        var body = Body(ResumedHistory(), userId: userId);

        var restored = ThinkingHistoryRestorer.Restore(body, Projects, out var stats);

        (stats.RestoredBlocks > 0).Should().Be(expectRestored);
        if (!expectRestored) restored.Should().BeSameAs(body);
    }

    // Переезд чата в worktree оставляет копию транскрипта — берётся самая свежая.
    [Fact]
    public void Restore_SeveralCopies_FreshestWins()
    {
        WriteTranscript(Line("msg-1", Think("старое")), Line("msg-1", ToolUse("tool-1")));
        File.SetLastWriteTimeUtc(Path.Combine(Projects, "-srv-proj", SessionId + ".jsonl"), DateTime.UtcNow.AddHours(-1));
        var moved = Path.Combine(Projects, "-srv-proj-wt");
        Directory.CreateDirectory(moved);
        File.WriteAllLines(Path.Combine(moved, SessionId + ".jsonl"),
            [Line("msg-1", Think("свежее")), Line("msg-1", ToolUse("tool-1"))]);
        var body = Body(new JsonArray(
            Msg("user", Text("задача")), Msg("assistant", ToolUse("tool-1")), Msg("user", ToolResult("tool-1"))));

        var restored = ThinkingHistoryRestorer.Restore(body, Projects, out _);

        Messages(restored)[1]!["content"]![0]!["thinking"]!.GetValue<string>().Should().Be("свежее");
    }

    [Fact]
    public void HistoryThinkingTranscriptsDir_ТолькоПровайдерСФлагом()
    {
        using var kit = new GatewayTestKit();

        kit.Selector.HistoryThinkingTranscriptsDir(
                new GatewayRoute(GatewayUpstreamKind.Provider, "thinkrestore-m1", ProviderKey: "thinkrestore"))
            .Should().Be(Path.Combine(kit.Providers.GetProfileDir("thinkrestore"), "projects"));
        kit.Selector.HistoryThinkingTranscriptsDir(
                new GatewayRoute(GatewayUpstreamKind.Provider, "scrub-m1", ProviderKey: "scrub"))
            .Should().BeNull("флаг не включён");
        kit.Selector.HistoryThinkingTranscriptsDir(
                new GatewayRoute(GatewayUpstreamKind.Subscription, "sonnet", SubscriptionKey: "st1"))
            .Should().BeNull("подписки Claude — никогда");
    }
}
