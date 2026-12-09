using System.Text;
using System.Text.Json;

namespace ClaudeHomeServer.Services.Llm.External;

// Фильтр финального чанка OpenAI-потока (chat.completion.chunk с choices: []). Фасад сам
// добавляет в запрос stream_options.include_usage=true (клиент его не просил), поэтому
// движок отдаёт служебный чанк с usage — клиенту он не нужен (разрез a705a20b §3).
// Фильтр буферизует ТЕКУЩЕЕ SSE-событие (сырые байты) и на границе события (пустая
// строка) решает: чанк с пустым choices отбрасывается, остальное пробрасывается.
// Наблюдатель (OpenAiSseUsageObserver) при этом видит весь поток — расход считается точно.
//
// Устойчивость: мусор, JSON-обрыв, `data: [DONE]`, CRLF — без исключений; всё, что не
// распознано как финальный чанк, пробрасывается (fail-open: худший случай — клиент
// увидит чанк, как до фильтра). Сверх потолка MaxEventBytes фильтр «отравляется»:
// всё пробрасывается как есть, разбор не продолжается.
//
// Конкурентность: экземпляр на запрос, статических полей нет.
public sealed class OpenAiUsageChunkFilter
{
    // Потолок одного события: гигантский event не должен раздувать память. Сверх потолка
    // фильтр отравляется — дальше всё пробрасывается без разбора.
    private const int MaxEventBytes = 256 * 1024;

    // Сырые байты текущего (незавершённого) события.
    private readonly MemoryStream _pending = new();
    private bool _poisoned;

    // Принимает кусок потока; возвращает байты, которые нужно записать клиенту (всё
    // КРОМЕ отброшенного финального чанка и незавершённого хвоста).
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

    // Конец потока: хвост последнего события (если пустая строка не пришла) — пробрасывается,
    // если это не отбрасываемый финальный чанк.
    public byte[] Flush()
    {
        if (_pending.Length == 0) return [];
        var tail = _pending.ToArray();
        _pending.SetLength(0);
        return IsFinalUsageChunk(tail) ? [] : tail;
    }

    // Вытаскивает из _pending завершённые события: на каждой границе (пустая строка)
    // решает, пробрасывать ли событие. Незавершённый хвост после последней границы
    // остаётся в _pending. Возвращает байты на запись клиенту в исходном порядке.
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
            // Событие = buf[start..blankEnd) С ВКЛЮЧЕНИЕМ пустой строки-разделителя:
            // разделитель — часть SSE-фрейминга, клиенту он нужен (иначе события склеятся
            // в одну строку). Решение об отбрасывании — по телу события [start..boundary).
            var blankEnd = boundary + (buf[boundary] == (byte)'\r' ? 4 : 2);
            if (!IsFinalUsageChunk(buf.AsSpan(start, boundary - start)))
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

    // Финальный чанк: data:-строка события, payload которой — JSON-объект с пустым
    // массивом choices. Мусор/JSON-обрыв — false (событие пробрасывается).
    private static bool IsFinalUsageChunk(ReadOnlySpan<byte> eventBytes)
    {
        var text = Encoding.UTF8.GetString(eventBytes);
        foreach (var rawLine in text.Split('\n'))
        {
            var line = rawLine.TrimEnd('\r');
            if (!line.StartsWith("data:", StringComparison.Ordinal)) continue;
            var payload = line["data:".Length..].TrimStart();
            if (payload.Length == 0 || payload == "[DONE]") continue;
            try
            {
                using var doc = JsonDocument.Parse(payload);
                if (doc.RootElement.ValueKind != JsonValueKind.Object) continue;
                if (doc.RootElement.TryGetProperty("choices", out var choices)
                    && choices.ValueKind == JsonValueKind.Array
                    && choices.GetArrayLength() == 0)
                    return true;
            }
            catch (JsonException)
            {
                // JSON-обрыв/мусор — событие не распознано, пробрасывается.
            }
        }
        return false;
    }
}