using System.Text;
using System.Text.Json.Nodes;
using ClaudeHomeServer.Services.Llm.Gateway;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// H6P (стенд 15.12.2026): чистка блоков tool_reference из тела запроса. Claude Code шлёт
// ссылку на подгруженный инструмент в content, llama.cpp/Qwen3.8 отвечает 500
// «Unexpected content part type tool_reference» — блок заменяется text-блоком с именем.
public sealed class ToolReferenceBlockFilterTests
{
    private static byte[] Body(JsonArray messages) => Encoding.UTF8.GetBytes(
        new JsonObject { ["model"] = "qwen3.8-27b-video", ["messages"] = messages }.ToJsonString());

    private static JsonObject Msg(string role, params JsonNode[] blocks) => new()
    {
        ["role"] = role,
        ["content"] = new JsonArray(blocks),
    };

    private static JsonObject Text(string text) => new() { ["type"] = "text", ["text"] = text };

    private static JsonArray MessagesOf(byte[] body) =>
        (JsonArray)JsonNode.Parse(body)!.AsObject()["messages"]!;

    [Fact]
    public void ВерхнеуровневыйБлок_ЗаменяетсяТекстомСИменемИнструмента()
    {
        var body = Body([Msg("user",
            new JsonObject { ["type"] = "tool_reference", ["tool_name"] = "notes_search" })]);
        var scrubbed = ToolReferenceBlockFilter.Scrub(body, out var stats);

        stats.RemovedBlocks.Should().Be(1);
        var block = (JsonObject)MessagesOf(scrubbed)[0]!["content"]![0]!;
        block["type"]!.GetValue<string>().Should().Be("text");
        block["text"]!.GetValue<string>().Should().Contain("notes_search");
    }

    [Fact]
    public void ВложенныйВToolResult_ТожеЗаменяется_ОстальныеБлокиЦелы()
    {
        var body = Body([
            Msg("user", new JsonObject
            {
                ["type"] = "tool_result",
                ["tool_use_id"] = "t1",
                ["content"] = new JsonArray(
                    new JsonObject { ["type"] = "tool_reference", ["tool_name"] = "tasks_list" },
                    Text("результат")),
            },
            new JsonObject { ["type"] = "text", ["text"] = "хвост" }),
        ]);
        var scrubbed = ToolReferenceBlockFilter.Scrub(body, out var stats);

        stats.RemovedBlocks.Should().Be(1);
        var result = (JsonObject)MessagesOf(scrubbed)[0]!["content"]![0]!;
        var parts = (JsonArray)result["content"]!;
        parts.Count.Should().Be(2);
        parts[0]!["type"]!.GetValue<string>().Should().Be("text");
        parts[0]!["text"]!.GetValue<string>().Should().Contain("tasks_list");
        parts[1]!["text"]!.GetValue<string>().Should().Be("результат");
        var top = (JsonObject)MessagesOf(scrubbed)[0]!["content"]![1]!;
        top["type"]!.GetValue<string>().Should().Be("text");
        top["text"]!.GetValue<string>().Should().Be("хвост");
    }

    [Fact]
    public void ОбычноеТело_ВозвращаетсяБайтВБайт()
    {
        var body = Body([Msg("user", Text("привет"))]);
        var scrubbed = ToolReferenceBlockFilter.Scrub(body, out var stats);
        stats.RemovedBlocks.Should().Be(0);
        scrubbed.Should().Equal(body);
    }

    [Fact]
    public void НеJson_ВозвращаетсяКакЕсть()
    {
        var body = Encoding.UTF8.GetBytes("not json");
        var scrubbed = ToolReferenceBlockFilter.Scrub(body, out var stats);
        stats.RemovedBlocks.Should().Be(0);
        scrubbed.Should().Equal(body);
    }
}
