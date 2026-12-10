using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace ClaudeHomeServer.Services.Llm.External;

// SSE-фильтр сторожа петли (шаг L4): пропускает клиенту поток ЦЕЛЫМИ событиями,
// дельты каждого события скармливает LoopDetector (порт РелеПотока.усвоить,
// proxy.py:2030–2121: на срабатывании событие клиенту НЕ отдаётся).
// BuildTermination собирает штатное закрытие в формате протокола: Anthropic —
// signature_delta для неподписанного thinking-блока + content_block_stop +
// message_delta(end_turn) + message_stop (proxy.py:2123–2131 закрыть_блок,
// 2144–2150 хвост, фрейм _sse proxy.py:1996–1997); OpenAI — один чанк с
// finish_reason:"stop" и строку data: [DONE].
//
// Fail-open: мусор, обрыв JSON, событие сверх MaxEventBytes — пропустить как есть,
// разбор не продолжать, исключений наружу не бросать. Декодируются только ЦЕЛЫЕ
// события (UTF-8 не рвётся на границе события).
//
// Конкурентность: экземпляр на запрос; изменяемого статического состояния нет.
public sealed class LoopGuardSseFilter
{
    // Потолок одного события: гигантский event не должен раздувать память. Сверх потолка
    // фильтр «отравляется» — всё дальше пробрасывается без разбора (как у
    // OpenAiReasoningChunkFilter).
    private const int MaxEventBytes = 256 * 1024;

    private enum Protocol
    {
        None,
        Anthropic,
        OpenAi,
    }

    private readonly LoopDetector _detector;

    // Сырые байты текущего (незавершённого) события.
    private readonly MemoryStream _pending = new();
    private bool _poisoned;
    private bool _loopFired;

    // Anthropic: открытый блок (index, type) и получил ли thinking-блок
    // signature_delta (proxy.py:2090, 2100–2101, 2126–2127).
    private int? _openBlockIndex;
    private string? _openBlockType;
    private bool _openBlockSigned;

    // OpenAI: служебные поля чанка для закрывающего чанка (id, created, model).
    private string? _openAiId;
    private long? _openAiCreated;
    private string? _openAiModel;

    // Число прошедших через детектор дельт — оценка output_tokens в message_delta:
    // движок стримит токен за дельту, одна дельта ≈ один токен.
    private int _deltaCount;

    private Protocol _protocol;

    public LoopGuardSseFilter(LoopDetector detector) => _detector = detector;

    public LoopGuardSseFilter(ExternalLoopGuardOptions options)
        : this(new LoopDetector(options))
    {
    }

    // True — детектор сработал: событие, на котором сработал, и всё после него
    // клиенту не отдаются.
    public bool LoopDetected => _loopFired;

    // Принимает кусок потока; возвращает байты, которые нужно записать клиенту: все
    // ЦЕЛЫЕ события строго до сработавшего. После срабатывания — пусто.
    public byte[] Feed(ReadOnlySpan<byte> bytes)
    {
        if (_loopFired) return [];
        if (_poisoned) return bytes.ToArray();
        _pending.Write(bytes);
        if (_pending.Length > MaxEventBytes)
        {
            // Отравление: накопленный хвост и всё дальнейшее — как есть, без разбора.
            _poisoned = true;
            var all = _pending.ToArray();
            _pending.SetLength(0);
            return all;
        }
        return DrainCompletedEvents();
    }

    // Байты штатного закрытия в формате протокола (proxy.py:2123–2131, 2144–2150).
    // Протокол не распознан — пустой массив.
    public byte[] BuildTermination() => _protocol switch
    {
        Protocol.Anthropic => BuildAnthropicTermination(),
        Protocol.OpenAi => BuildOpenAiTermination(),
        _ => [],
    };

    // Вытаскивает из _pending завершённые события: на каждой границе (пустая строка)
    // событие разбирается, дельты уходят в детектор. Незавершённый хвост после
    // последней границы остаётся в _pending. Возвращает байты на запись клиенту.
    private byte[] DrainCompletedEvents()
    {
        var len = (int)_pending.Length;
        var buf = _pending.GetBuffer();
        using var outStream = new MemoryStream();
        var start = 0; // начало неосвоенной области
        while (start < len)
        {
            var boundary = FindBoundary(buf, start, len);
            if (boundary < 0) break;
            // Событие = buf[start..boundary) БЕЗ пустой строки-разделителя: разделитель —
            // часть SSE-фрейминга, клиенту он нужен и пробрасывается всегда (как у
            // OpenAiReasoningChunkFilter.DrainCompletedEvents).
            var blankEnd = boundary + (buf[boundary] == (byte)'\r' ? 4 : 2);
            if (ProcessEvent(buf.AsSpan(start, boundary - start)))
            {
                // Петля сработала на этом событии: событие и всё после него (включая
                // незавершённый хвост) клиенту не отдаются.
                _loopFired = true;
                _pending.SetLength(0);
                return outStream.ToArray();
            }
            outStream.Write(buf, start, blankEnd - start);
            start = blankEnd;
        }
        if (start > 0)
        {
            var rest = len - start;
            if (rest > 0) Array.Copy(buf, start, buf, 0, rest);
            _pending.SetLength(rest);
        }
        return outStream.ToArray();
    }

    // Индекс первой пустой строки (границы события) в buf[start..len): "\n\n" или
    // "\r\n\r\n"; -1 — не найдено. Незавершённая граница на конце буфера не считается:
    // она достанется со следующим куском.
    private static int FindBoundary(byte[] buf, int start, int len)
    {
        for (var i = start; i + 1 < len; i++)
        {
            if (buf[i] == (byte)'\n' && buf[i + 1] == (byte)'\n') return i;
            if (buf[i] == (byte)'\r' && i + 3 < len
                && buf[i + 1] == (byte)'\n' && buf[i + 2] == (byte)'\r' && buf[i + 3] == (byte)'\n')
                return i;
        }
        return -1;
    }

    // Разбирает ЦЕЛОЕ событие: каждая data:-строка — JSON, дельты уходят в детектор.
    // True — детектор сработал на этом событии. Мусор, обрыв JSON, [DONE] — строка
    // пропускается (fail-open), событие пробрасывается как есть.
    private bool ProcessEvent(ReadOnlySpan<byte> eventBytes)
    {
        // Декодирование только целого события: сырые байты на границе куска могут
        // разорвать многобайтовый символ.
        var text = Encoding.UTF8.GetString(eventBytes);
        foreach (var rawLine in text.Split('\n'))
        {
            var line = rawLine.TrimEnd('\r');
            if (!line.StartsWith("data:", StringComparison.Ordinal)) continue;
            var payload = line["data:".Length..].TrimStart();
            if (payload.Length == 0 || payload == "[DONE]") continue;
            JsonNode? node;
            try
            {
                node = JsonNode.Parse(payload);
            }
            catch (JsonException)
            {
                // Обрыв JSON/мусор — строка не разбирается, событие пробрасывается.
                continue;
            }
            if (node is not JsonObject obj) continue;
            if (FeedEvent(obj)) return true;
        }
        return false;
    }

    // Дельты одного события в детектор. True — детектор сработал.
    private bool FeedEvent(JsonObject obj)
    {
        // OpenAI-чанк: choices[*].delta.content и delta.reasoning. reasoning_content
        // НЕ считается: он появляется позже, в reasoning-фильтре (OpenAiReasoningChunkFilter).
        if (obj["choices"] is JsonArray choices)
        {
            _protocol = Protocol.OpenAi;
            if (obj["id"] is JsonValue idv && idv.GetValueKind() == JsonValueKind.String)
                _openAiId = idv.GetValue<string>();
            // Fail-open: число вне диапазона int64 (например 1e400) — GetValue<long>
            // бросил бы InvalidOperationException, а ProcessEvent ловит лишь
            // JsonException, и исключение оборвало бы поток (доработка L5, ревью
            // 2f88151b). Число, не укладывающееся в long, — пропускаем: закрывающий
            // чанк получит created:0.
            if (obj["created"] is JsonValue cv && cv.GetValueKind() == JsonValueKind.Number
                && cv.TryGetValue<long>(out var created))
                _openAiCreated = created;
            if (obj["model"] is JsonValue mv && mv.GetValueKind() == JsonValueKind.String)
                _openAiModel = mv.GetValue<string>();
            foreach (var choice in choices.OfType<JsonObject>())
            {
                if (choice["delta"] is not JsonObject delta) continue;
                if (delta["content"] is JsonValue content
                    && content.GetValueKind() == JsonValueKind.String)
                    if (FeedDelta(content.GetValue<string>())) return true;
                if (delta["reasoning"] is JsonValue reasoning
                    && reasoning.GetValueKind() == JsonValueKind.String)
                    if (FeedDelta(reasoning.GetValue<string>())) return true;
            }
            return false;
        }

        // Anthropic-событие: поле type.
        if (obj["type"] is not JsonValue typeValue
            || typeValue.GetValueKind() != JsonValueKind.String)
            return false;
        _protocol = Protocol.Anthropic;
        switch (typeValue.GetValue<string>())
        {
            case "content_block_start":
                // Новый блок: детектор закрывает недописанное слово (proxy.py:2090–2095).
                // Fail-open: число вне диапазона int32 — GetValue<int> бросил бы
                // InvalidOperationException и оборвал поток (см. комментарий про
                // created выше). Индекс, не укладывающийся в int, — не запоминаем:
                // закрытие блок не докроет, но поток не оборвётся.
                if (obj["index"] is JsonValue indexValue
                    && indexValue.GetValueKind() == JsonValueKind.Number
                    && indexValue.TryGetValue<int>(out var index))
                    _openBlockIndex = index;
                _openBlockType = obj["content_block"] is JsonObject block
                    && block["type"] is JsonValue blockType
                    && blockType.GetValueKind() == JsonValueKind.String
                    ? blockType.GetValue<string>()
                    : null;
                _openBlockSigned = false;
                _detector.NewBlock();
                return false;
            case "content_block_delta":
                if (obj["delta"] is not JsonObject delta) return false;
                if (delta["type"] is not JsonValue deltaType
                    || deltaType.GetValueKind() != JsonValueKind.String)
                    return false;
                var kind = deltaType.GetValue<string>();
                if (kind == "signature_delta")
                {
                    // Подписанный thinking-блок — подпись на закрытии не нужна
                    // (proxy.py:2100–2101, 2126–2127).
                    if (_openBlockType == "thinking") _openBlockSigned = true;
                    return false;
                }
                var field = kind == "thinking_delta" ? "thinking"
                    : kind == "text_delta" ? "text"
                    : null;
                if (field is null) return false;
                if (delta[field] is JsonValue text
                    && text.GetValueKind() == JsonValueKind.String)
                    return FeedDelta(text.GetValue<string>());
                return false;
            case "content_block_stop":
                _openBlockIndex = null;
                _openBlockType = null;
                _openBlockSigned = false;
                return false;
            default:
                return false;
        }
    }

    private bool FeedDelta(string text)
    {
        if (text.Length == 0) return false;
        _deltaCount++;
        return _detector.Feed(text);
    }

    // Закрытие Anthropic (proxy.py:2123–2131, 2144–2150): открытый блок закрывается
    // (thinking без подписи получает signature_delta со случайным 16-байтным hex,
    // как в proxy.py), затем message_delta(end_turn) и message_stop. JSON собирается
    // из шаблона: динамичны только числа и hex, экранирование не нужно.
    private byte[] BuildAnthropicTermination()
    {
        var sb = new StringBuilder();
        if (_openBlockIndex is int index)
        {
            if (_openBlockType == "thinking" && !_openBlockSigned)
                sb.Append(Sse("content_block_delta",
                    "{\"type\":\"content_block_delta\",\"index\":" + index
                    + ",\"delta\":{\"type\":\"signature_delta\",\"signature\":\""
                    + Convert.ToHexString(RandomNumberGenerator.GetBytes(16)).ToLowerInvariant()
                    + "\"}}"));
            sb.Append(Sse("content_block_stop",
                "{\"type\":\"content_block_stop\",\"index\":" + index + "}"));
        }
        sb.Append(Sse("message_delta",
            "{\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\","
            + "\"stop_sequence\":null},\"usage\":{\"output_tokens\":"
            + Math.Max(1, _deltaCount) + "}}"));
        sb.Append(Sse("message_stop", "{\"type\":\"message_stop\"}"));
        return Encoding.UTF8.GetBytes(sb.ToString());
    }

    // Закрытие OpenAI: один чанк с finish_reason:"stop" (служебные поля — из потока)
    // и строка data: [DONE]. id/model приходят из потока, экранирует JsonSerializer.
    private byte[] BuildOpenAiTermination()
    {
        var chunk = "{\"id\":" + JsonSerializer.Serialize(_openAiId)
            + ",\"object\":\"chat.completion.chunk\""
            + ",\"created\":" + (_openAiCreated ?? 0)
            + ",\"model\":" + JsonSerializer.Serialize(_openAiModel)
            + ",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}";
        return Encoding.UTF8.GetBytes("data: " + chunk + "\n\ndata: [DONE]\n\n");
    }

    // SSE-фрейм в формате proxy.py:1996–1997: event: <тип>\ndata: <json>\n\n.
    private static string Sse(string type, string json) =>
        "event: " + type + "\ndata: " + json + "\n\n";
}