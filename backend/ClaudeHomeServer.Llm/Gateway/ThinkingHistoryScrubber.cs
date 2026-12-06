using System.Text.Json;
using System.Text.Json.Nodes;

namespace ClaudeHomeServer.Services.Llm.Gateway;

// Сколько блоков вычищено — для лога шлюза.
public readonly record struct ThinkingScrubStats(int RemovedBlocks);

public static class ThinkingHistoryScrubber
{
    private static readonly HashSet<string> ThinkingBlockTypes = new(StringComparer.Ordinal)
    {
        "thinking", "redacted_thinking",
    };

    public static byte[] Scrub(byte[] body, out ThinkingScrubStats stats)
    {
        stats = default;
        try
        {
            if (JsonNode.Parse(body) is not JsonObject root) return body;
            if (root["messages"] is not JsonArray messages) return body;
            var removedBlocks = 0;
            for (var i = 0; i < messages.Count; i++)
            {
                if (messages[i] is not JsonObject msg) continue;
                if (msg["content"] is not JsonArray content) continue;
                var kept = new JsonArray();
                foreach (var node in content)
                {
                    if (node is JsonObject b && b["type"] is JsonValue t
                        && t.TryGetValue<string>(out var type)
                        && ThinkingBlockTypes.Contains(type))
                        continue;
                    kept.Add(node?.DeepClone());
                }
                var removedInMessage = content.Count - kept.Count;
                if (removedInMessage == 0) continue;
                removedBlocks += removedInMessage;
                if (kept.Count == 0)
                {
                    kept.Add(new JsonObject
                    {
                        ["type"] = "text",
                        ["text"] = "(думание вычищено шлюзом для стабильности префиксного кэша)",
                    });
                }
                msg["content"] = kept;
            }
            stats = new ThinkingScrubStats(removedBlocks);
            // Ресериализуем даже без вычистки: все запросы беседы проходят один сериализатор,
            // поэтому байты любого двух соседних запросов совпадают вплоть до хвоста —
            // форматирование CLI не должно отличаться от форматирования System.Text.Json.
            return JsonSerializer.SerializeToUtf8Bytes(root);
        }
        catch (JsonException)
        {
            return body;
        }
    }
}