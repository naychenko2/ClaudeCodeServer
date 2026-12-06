using System.Text;
using System.Text.Json.Nodes;
using ClaudeHomeServer.Services.Llm.Gateway;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// Чистка thinking-блоков истории из тела запроса (дефект c5266392): CLI 2.1.337 шлёт первый
// запрос нового процесса без thinking, а после первого ответа возвращает их — рестарт процесса
// рвал префиксный кэш vLLM local-qwen. Фильтр шлюза вычищает thinking/redacted_thinking из
// messages, пустое assistant-сообщение получает text-заглушку; префиксные байты двух запросов
// (с thinking и без) после чистки совпадают.
public sealed class ThinkingHistoryScrubberTests
{
    private static byte[] Body(JsonArray messages) => Encoding.UTF8.GetBytes(
        new JsonObject
        {
            ["model"] = "qwen3.8-flash-500k",
            ["messages"] = messages,
        }.ToJsonString());

    private static JsonObject Msg(string role, params JsonNode[] blocks) => new()
    {
        ["role"] = role,
        ["content"] = new JsonArray(blocks),
    };

    private static JsonObject Text(string text) => new()
    {
        ["type"] = "text",
        ["text"] = text,
    };

    private static JsonObject Think(string thinking) => new()
    {
        ["type"] = "thinking",
        ["thinking"] = thinking,
        ["signature"] = "sig",
    };

    [Fact]
    public void Scrub_RemovesThinkingBlocks()
    {
        var body = Body(new JsonArray(
            Msg("user", Text("привет")),
            Msg("assistant", Think("думание"), Text("ответ")),
            Msg("user", Text("ещё раз"))));
        var out_ = ThinkingHistoryScrubber.Scrub(body, out var stats);
        stats.RemovedBlocks.Should().Be(1);
        var root = JsonNode.Parse(Encoding.UTF8.GetString(out_))!;
        root["messages"]![1]!["content"]!.AsArray().Should().HaveCount(1);
        root["messages"]![1]!["content"]![0]!["type"]!.GetValue<string>().Should().Be("text");
    }

    [Fact]
    public void Scrub_ReplacesEmptyAssistantWithStub()
    {
        var body = Body(new JsonArray(
            Msg("user", Text("вопрос")),
            Msg("assistant", Think("только думание")),
            Msg("user", Text("и что?"))));
        var out_ = ThinkingHistoryScrubber.Scrub(body, out var stats);
        stats.RemovedBlocks.Should().Be(1);
        var root = JsonNode.Parse(Encoding.UTF8.GetString(out_))!;
        var content = root["messages"]![1]!["content"]!.AsArray();
        content.Should().HaveCount(1);
        content![0]!["type"]!.GetValue<string>().Should().Be("text");
        content[0]!["text"]!.GetValue<string>().Should().Contain("думание вычищено шлюзом");
    }

    [Fact]
    public void Scrub_PrefixStability_ThinkingAndNoThinkingGiveSameBytes()
    {
        // Запрос A: CLI после resume — та же история без thinking (плюс хвост).
        // Запрос B: CLI в живом процессе — история с thinking.
        var historyNoThinking = new JsonArray(
            Msg("user", Text("вопрос")),
            Msg("assistant", Text("ответ")),
            Msg("user", Text("продолжай")));
        var historyWithThinking = new JsonArray(
            Msg("user", Text("вопрос")),
            Msg("assistant", Think("думание"), Text("ответ")),
            Msg("user", Text("продолжай")));
        var a = ThinkingHistoryScrubber.Scrub(Body(historyNoThinking), out _);
        var b = ThinkingHistoryScrubber.Scrub(Body(historyWithThinking), out _);
        // Префиксная стабильность: после чистки байты истории совпадают.
        Encoding.UTF8.GetString(a).Should().Be(Encoding.UTF8.GetString(b));
    }

    [Fact]
    public void Scrub_KeepsMessagesWithoutThinkingUntouched()
    {
        var body = Body(new JsonArray(
            Msg("user", Text("вопрос")),
            Msg("assistant", Text("ответ"))));
        var out_ = ThinkingHistoryScrubber.Scrub(body, out var stats);
        stats.RemovedBlocks.Should().Be(0);
        var root = JsonNode.Parse(Encoding.UTF8.GetString(out_))!;
        root["messages"]!.AsArray().Should().HaveCount(2);
    }
}
