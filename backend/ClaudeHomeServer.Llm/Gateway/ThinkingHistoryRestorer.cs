using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace ClaudeHomeServer.Services.Llm.Gateway;

// Сколько thinking-блоков восстановлено и в скольких ответах — для лога шлюза.
public readonly record struct ThinkingRestoreStats(int RestoredBlocks, int Messages);

// Восстановление thinking-блоков истории из транскрипта CLI (дефект c5266392, флаг провайдера
// RestoreHistoryThinking). CLI 2.1.337 после --resume шлёт первый запрос без thinking-блоков
// прошлых ответов, а со второго — со всеми: префиксный кэш vLLM рвётся на первом ответе с
// рассуждением, и движок пересчитывает всю историю за ним. Рассуждения лежат в транскрипте
// сессии строками того же message.id, что и вызовы инструментов. Шлюз находит транскрипт по
// session_id из metadata.user_id, узнаёт ответ по id вызова инструмента (либо по тексту,
// единственному в транскрипте) и ставит блоки на их места — запрос совпадает с тем, что шлёт
// живой процесс (запись стенда: 208 из 208 ответов). Работает, только когда рассуждения
// включены и в истории нет ни одного thinking-блока: живой процесс шлёт их всегда, кроме
// бесед, где CLI вырезает их сам (вложение thinking_stripped), — там восстановления нет.
// Блоки ответа расходятся с транскриптом — ответ остаётся как есть.
public static class ThinkingHistoryRestorer
{
    // Старый формат metadata.user_id: «user_<hash>_account_<uuid>_session_<uuid>».
    private static readonly Regex LegacySessionId = new(@"_session_([0-9a-fA-F-]{36})", RegexOptions.CultureInvariant);

    public static byte[] Restore(byte[] body, string? projectsDir, out ThinkingRestoreStats stats)
    {
        stats = default;
        if (string.IsNullOrEmpty(projectsDir)) return body;
        try
        {
            if (JsonNode.Parse(body) is not JsonObject root) return body;
            if (root["messages"] is not JsonArray messages || !ThinkingEnabled(root)) return body;
            var targets = new List<JsonObject>();
            foreach (var node in messages)
            {
                if (node is not JsonObject msg || Str(msg["role"]) != "assistant"
                    || msg["content"] is not JsonArray content) continue;
                // Живой процесс шлёт рассуждения всегда — история уже полная.
                if (content.Any(b => IsThinking(Str((b as JsonObject)?["type"])))) return body;
                targets.Add(msg);
            }
            if (targets.Count == 0 || SessionId(root) is not { } sessionId
                || FindTranscript(projectsDir, sessionId) is not { } path) return body;

            if (TranscriptBlocks.Read(path) is not { } transcript) return body;
            var restored = 0;
            var restoredMessages = 0;
            foreach (var msg in targets)
            {
                var content = (JsonArray)msg["content"]!;
                if (transcript.Find(content) is not { } blocks) continue;
                var merged = new JsonArray();
                var next = 0;
                foreach (var block in blocks)
                    merged.Add(block.Thinking is { } raw ? JsonNode.Parse(raw) : content[next++]!.DeepClone());
                restored += blocks.Count - content.Count;
                restoredMessages++;
                msg["content"] = merged;
            }
            if (restored == 0) return body;
            stats = new ThinkingRestoreStats(restored, restoredMessages);
            return JsonSerializer.SerializeToUtf8Bytes(root);
        }
        // Восстановление — только ускорение: любой сбой (битое тело, дубли ключей, ФС) оставляет
        // запрос как есть, ход не должен падать из-за него.
        catch (Exception ex) when (ex is JsonException or IOException or UnauthorizedAccessException
                                   or ArgumentException or InvalidOperationException)
        {
            return body;
        }
    }

    private static bool ThinkingEnabled(JsonObject root) =>
        root["thinking"] is JsonObject thinking && Str(thinking["type"]) is { } type && type != "disabled";

    // session_id CLI: metadata.user_id — JSON-строка с полем session_id (CLI 2.x) либо старый
    // формат с хвостом «_session_<uuid>». Только канонический UUID: из него собирается имя файла.
    private static string? SessionId(JsonObject root)
    {
        if (root["metadata"] is not JsonObject metadata || Str(metadata["user_id"]) is not { } userId) return null;
        string? candidate = null;
        if (userId.TrimStart().StartsWith('{'))
        {
            try { candidate = JsonNode.Parse(userId) is JsonObject parsed ? Str(parsed["session_id"]) : null; }
            catch (JsonException) { /* не JSON — пробуем старый формат */ }
        }
        if (candidate is null && LegacySessionId.Match(userId) is { Success: true } match)
            candidate = match.Groups[1].Value;
        return Guid.TryParseExact(candidate, "D", out _) ? candidate : null;
    }

    // Транскрипт сессии в профиле провайдера: projects/<уплощённый cwd>/<session_id>.jsonl.
    // cwd шлюзу неизвестен — смотрим все папки проектов; копий несколько (переезд чата в
    // worktree копирует транскрипт) — берём самую свежую: её дописывает живой процесс.
    private static string? FindTranscript(string projectsDir, string sessionId)
    {
        if (!Directory.Exists(projectsDir)) return null;
        string? best = null;
        var bestTime = DateTime.MinValue;
        foreach (var dir in Directory.EnumerateDirectories(projectsDir))
        {
            var candidate = Path.Combine(dir, sessionId + ".jsonl");
            if (!File.Exists(candidate)) continue;
            var time = File.GetLastWriteTimeUtc(candidate);
            if (best is null || time > bestTime) (best, bestTime) = (candidate, time);
        }
        return best;
    }

    private static bool IsThinking(string? type) => type is "thinking" or "redacted_thinking";

    private static string? Str(JsonNode? node) =>
        node is JsonValue value && value.TryGetValue<string>(out var s) ? s : null;

    // Блок ответа из транскрипта: рассуждение — сырым JSON (вставляется как есть), остальные —
    // опознавательными полями для сверки с запросом.
    private sealed record Block(string Type, string? Id, string? Text, string? Thinking);

    // Ответы модели из транскрипта: message.id → блоки по порядку строк (CLI пишет каждый блок
    // ответа отдельной строкой с тем же message.id), плюс указатели вызов → ответ и текст → ответ.
    private sealed class TranscriptBlocks
    {
        private readonly Dictionary<string, List<Block>> _byMessage = new(StringComparer.Ordinal);
        private readonly Dictionary<string, string> _byToolUse = new(StringComparer.Ordinal);
        // null — текст встречается в нескольких ответах: по нему ответ не узнать.
        private readonly Dictionary<string, string?> _byText = new(StringComparer.Ordinal);

        // null — CLI сам вырезает рассуждения этой беседы (вложение thinking_stripped, например
        // после смены модели): живой процесс их не шлёт, восстановление только разошлось бы с ним.
        public static TranscriptBlocks? Read(string path)
        {
            var result = new TranscriptBlocks();
            using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            using var reader = new StreamReader(stream);
            while (reader.ReadLine() is { } line)
            {
                // Быстрый отсев: рассуждения и вызовы живут только в строках ответов модели,
                // пометка о вырезанных рассуждениях — в строке вложения.
                var stripMark = line.Contains("\"thinking_stripped\"", StringComparison.Ordinal);
                if (!stripMark && !line.Contains("\"assistant\"", StringComparison.Ordinal)) continue;
                try
                {
                    if (JsonNode.Parse(line) is not JsonObject entry) continue;
                    // Ответы и вложения сабагентов к истории главной беседы не относятся.
                    if (entry["isSidechain"] is JsonValue side && side.TryGetValue<bool>(out var isSide) && isSide) continue;
                    if (stripMark && Str(entry["type"]) == "attachment"
                        && Str((entry["attachment"] as JsonObject)?["type"]) == "thinking_stripped") return null;
                    if (Str(entry["type"]) != "assistant") continue;
                    if (entry["message"] is not JsonObject message || Str(message["id"]) is not { } id
                        || message["content"] is not JsonArray content) continue;
                    foreach (var node in content)
                        if (node is JsonObject block) result.Add(id, block);
                }
                catch (JsonException) { /* битая или недописанная последняя строка — пропускаем */ }
            }
            return result;
        }

        private void Add(string messageId, JsonObject block)
        {
            var type = Str(block["type"]) ?? "";
            if (!_byMessage.TryGetValue(messageId, out var blocks)) _byMessage[messageId] = blocks = [];
            if (IsThinking(type))
            {
                blocks.Add(new Block(type, null, null, block.ToJsonString()));
                return;
            }
            var id = Str(block["id"]);
            var text = Str(block["text"]);
            blocks.Add(new Block(type, id, text, null));
            if (type == "tool_use" && id is not null) _byToolUse[id] = messageId;
            if (type == "text" && text is not null)
                _byText[text] = _byText.TryGetValue(text, out var seen) && seen != messageId ? null : messageId;
        }

        // Блоки ответа из транскрипта, если его вызовы и тексты совпадают с content по порядку
        // и в нём есть рассуждения; иначе null — ответ остаётся как есть.
        public List<Block>? Find(JsonArray content)
        {
            string? messageId = null;
            foreach (var node in content)
            {
                if (node is JsonObject b && Str(b["type"]) == "tool_use"
                    && Str(b["id"]) is { } toolId && _byToolUse.TryGetValue(toolId, out var byTool))
                {
                    messageId = byTool;
                    break;
                }
            }
            if (messageId is null)
            {
                foreach (var node in content)
                {
                    if (node is JsonObject b && Str(b["type"]) == "text" && Str(b["text"]) is { } text
                        && _byText.TryGetValue(text, out var byText) && byText is not null)
                    {
                        messageId = byText;
                        break;
                    }
                }
            }
            if (messageId is null || !_byMessage.TryGetValue(messageId, out var blocks)) return null;
            var rest = blocks.Where(b => b.Thinking is null).ToList();
            if (rest.Count == blocks.Count || rest.Count != content.Count) return null;
            for (var i = 0; i < rest.Count; i++)
            {
                if (content[i] is not JsonObject b || Str(b["type"]) != rest[i].Type) return null;
                if (rest[i].Type == "tool_use" && Str(b["id"]) != rest[i].Id) return null;
                if (rest[i].Type == "text" && Str(b["text"]) != rest[i].Text) return null;
            }
            return blocks;
        }
    }
}
