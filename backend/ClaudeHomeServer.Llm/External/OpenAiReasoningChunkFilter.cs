using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace ClaudeHomeServer.Services.Llm.External;

// Фильтр OpenAI-потока (chat.completion.chunk): движок (vLLM 0.34, факт 09.12.2026)
// отдаёт размышление полем delta.reasoning, а клиенты (AI SDK openai-compatible,
// OpenCode) читают reasoning_content. Фильтр дублирует значение: на каждое завершённое
// SSE-событие для каждого choices[i].delta со строковым reasoning при ОТСУТСТВИИ
// reasoning_content добавляет reasoning_content с тем же значением (событие
// пересобирается). Событие без reasoning пробрасывается БАЙТ В БАЙТ как пришло —
// JSON зря не пересобирается. Уже есть reasoning_content — не перетирается.
//
// Устойчивость: мусор, JSON-обрыв, `data: [DONE]`, CRLF — без исключений; всё, что не
// распознано, пробрасывается (fail-open: худший случай — клиент увидит чанк, как до
// фильтра, без reasoning_content). Сверх потолка MaxEventBytes фильтр «отравляется»:
// всё пробрасывается как есть, разбор не продолжается.
//
// Конкурентность: экземпляр на запрос; изменяемого статического состояния нет —
// SerializeOptions конфигурация, потокобезопасна на чтение.
public sealed class OpenAiReasoningChunkFilter
{
    // Потолок одного события: гигантский event не должен раздувать память. Сверх потолка
    // фильтр отравляется — дальше всё пробрасывается без разбора.
    private const int MaxEventBytes = 256 * 1024;

    // Сериализация пересобранного события: UnsafeRelaxedJsonEscaping экранирует только
    // обязательное для JSON (кавычки, backslash, управляющие) — кириллица и прочее не-ASCII
    // остаются сырыми UTF-8, как у движка. Дефолтный энкодер экранировал бы весь не-ASCII
    // в \uXXXX (шестикратный рост чанка с размышлением). Конфигурация, не состояние
    // запроса: потокобезопасна на чтение, статических изменяемых полей нет.
    private static readonly JsonSerializerOptions SerializeOptions = new()
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    // Сырые байты текущего (незавершённого) события.
    private readonly MemoryStream _pending = new();
    private bool _poisoned;

    // Принимает кусок потока; возвращает байты, которые нужно записать клиенту (всё
    // КРОМЕ незавершённого хвоста).
    public byte[] Feed(ReadOnlySpan<byte> bytes)
    {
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

    // Конец потока: хвост последнего события (если пустая строка не пришла) — прогоняется
    // через те же правила: хвост может быть завершённым событием без завершающего фрейма.
    public byte[] Flush()
    {
        if (_pending.Length == 0) return [];
        var tail = _pending.ToArray();
        _pending.SetLength(0);
        return RewriteEvent(tail);
    }

    // Вытаскивает из _pending завершённые события: на каждой границе (пустая строка)
    // пересобирает событие при наличии delta.reasoning. Незавершённый хвост после
    // последней границы остаётся в _pending. Возвращает байты на запись клиенту в
    // исходном порядке.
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
            // часть SSE-фрейминга, клиенту он нужен (иначе события склеятся в одну строку)
            // и пробрасывается всегда, как и решение о пересборке — по телу события.
            var blankEnd = boundary + (buf[boundary] == (byte)'\r' ? 4 : 2);
            var rewritten = RewriteEvent(buf.AsSpan(start, boundary - start));
            outStream.Write(rewritten, 0, rewritten.Length);
            outStream.Write(buf, boundary, blankEnd - boundary);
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

    // Пересобирает тело события: на каждой data:-строке с JSON-объектом, где у любого
    // choices[i].delta есть строковый reasoning и нет reasoning_content, добавляет
    // reasoning_content с тем же значением. Ничего не изменилось (включая мусор,
    // JSON-обрыв, [DONE], отсутствие reasoning) — возвращает ИСХОДНЫЕ байты: событие
    // пробрасывается байт в байт, JSON не пересобирается зря.
    private static byte[] RewriteEvent(ReadOnlySpan<byte> eventBytes)
    {
        var text = Encoding.UTF8.GetString(eventBytes);
        var lines = text.Split('\n');
        var changed = false;
        for (var i = 0; i < lines.Length; i++)
        {
            var line = lines[i];
            if (!line.StartsWith("data:", StringComparison.Ordinal)) continue;
            var after = line["data:".Length..];
            var payload = after.TrimStart();
            if (payload.Length == 0 || payload == "[DONE]") continue;
            JsonNode? node;
            try
            {
                node = JsonNode.Parse(payload);
            }
            catch (JsonException)
            {
                // JSON-обрыв/мусор — строка пробрасывается как есть.
                continue;
            }
            if (node is not JsonObject obj) continue;
            if (!AddReasoningContent(obj, "delta")) continue;
            changed = true;
            // Строка пересобирается с сохранением префикса «data:», ведущих пробелов
            // и хвостового \r (CRLF-фрейминг события не ломается).
            var lead = after[..(after.Length - payload.Length)];
            var trail = payload.EndsWith('\r') ? "\r" : "";
            lines[i] = "data:" + lead + obj.ToJsonString(SerializeOptions) + trail;
        }
        if (!changed) return eventBytes.ToArray();
        return Encoding.UTF8.GetBytes(string.Join("\n", lines));
    }

    // Для каждого choices[i].<childName> (delta в стриме, message в нестриме) со
    // строковым reasoning и без reasoning_content добавляет reasoning_content с тем же
    // значением. Возвращает true, если что-то добавлено. Уже есть reasoning_content —
    // не перетирается; reasoning не строка (null/число) — не трогаем.
    private static bool AddReasoningContent(JsonObject obj, string childName)
    {
        if (obj["choices"] is not JsonArray choices) return false;
        var changed = false;
        foreach (var choice in choices.OfType<JsonObject>())
        {
            if (choice[childName] is not JsonObject child) continue;
            if (child["reasoning"] is not JsonValue rv || rv.GetValueKind() != JsonValueKind.String) continue;
            if (child.ContainsKey("reasoning_content")) continue;
            child["reasoning_content"] = JsonValue.Create(rv.GetValue<string>());
            changed = true;
        }
        return changed;
    }

    // Нестрим-ответ (chat.completion): choices[*].message.reasoning → reasoning_content
    // по тем же правилам. Не JSON, не объект, reasoning нет (или уже есть
    // reasoning_content) — false, тело уходит как есть. Повторный прогон идемпотентен:
    // после первой пересборки менять нечего.
    public static bool TryRewriteNonStream(byte[] body, out byte[] rewritten)
    {
        rewritten = [];
        try
        {
            var node = JsonNode.Parse(Encoding.UTF8.GetString(body));
            if (node is not JsonObject obj) return false;
            if (!AddReasoningContent(obj, "message")) return false;
            rewritten = Encoding.UTF8.GetBytes(obj.ToJsonString(SerializeOptions));
            return true;
        }
        catch (JsonException)
        {
            return false;
        }
    }
}