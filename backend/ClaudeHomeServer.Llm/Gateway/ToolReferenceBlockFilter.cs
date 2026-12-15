using System.Text.Json;
using System.Text.Json.Nodes;

namespace ClaudeHomeServer.Services.Llm.Gateway;

// Чистка блоков tool_reference из тела запроса (H6P, живой прогон стенда 15.12.2026).
// CLI Claude Code 2.1.345 шлёт в content сообщений блоки `tool_reference` (beta
// tool-search / отложенных схем инструментов: после загрузки инструмента через
// ToolSearch его ссылка остаётся в истории). Локальный llama.cpp (Qwen3.8 chat template)
// на таком блоке падает 500 «Jinja Exception: Unexpected content part type tool_reference.
// Supported types are text, ...» — и сценарии с MCP на стенде кончались 529/500 ещё до
// первого вызова инструмента.
//
// Лечим на шлюзе, как late tool blocks и thinking history: для провайдеров с флагом
// ScrubToolReferenceBlocks блок заменяется обычным text-блоком с именем инструмента —
// модель видит ссылку, шаблон её понимает, история хода сохраняется. Родные подписки
// Claude и провайдеры без флага не затрагиваются. Ищем и во вложенном content
// (tool_result.content — массив блоков) — именно там он и приходит обычно.
public static class ToolReferenceBlockFilter
{
    public readonly record struct ToolRefScrubStats(int RemovedBlocks);

    public static byte[] Scrub(byte[] body, out ToolRefScrubStats stats)
    {
        stats = default;
        try
        {
            if (JsonNode.Parse(body) is not JsonObject root) return body;
            if (root["messages"] is not JsonArray messages) return body;
            var converted = 0;
            for (var i = 0; i < messages.Count; i++)
            {
                if (messages[i] is not JsonObject msg) continue;
                if (msg["content"] is JsonArray content)
                    msg["content"] = ScrubArray(content, ref converted);
            }
            stats = new ToolRefScrubStats(converted);
            return converted == 0 ? body : JsonSerializer.SerializeToUtf8Bytes(root);
        }
        catch (JsonException)
        {
            return body;
        }
    }

    private static JsonArray ScrubArray(JsonArray array, ref int converted)
    {
        var result = new JsonArray();
        foreach (var node in array)
        {
            if (node is JsonObject block)
            {
                if (block["type"] is JsonValue t && t.TryGetValue<string>(out var type)
                    && string.Equals(type, "tool_reference", StringComparison.Ordinal))
                {
                    var name = block["tool_name"] is JsonValue n && n.TryGetValue<string>(out var s)
                        ? s
                        : block["name"] is JsonValue n2 && n2.TryGetValue<string>(out var s2)
                            ? s2
                            : "?";
                    result.Add(new JsonObject
                    {
                        ["type"] = "text",
                        ["text"] = $"[tool_reference: {name}]",
                    });
                    converted++;
                    continue;
                }
                if (block["content"] is JsonArray nested)
                    block["content"] = ScrubArray(nested, ref converted);
                result.Add(block.DeepClone());
                continue;
            }
            result.Add(node?.DeepClone());
        }
        return result;
    }
}
