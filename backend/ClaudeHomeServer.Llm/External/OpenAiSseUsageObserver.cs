using System.Text;
using System.Text.Json;

namespace ClaudeHomeServer.Services.Llm.External;

// Итог наблюдателя usage OpenAI-потока (/v1/chat/completions, stream=true).
// Числа nullable: движок не прислал поле (или usage не пришёл вовсе) — null, а не 0.
// Estimated: наблюдатель отдаёт ТОЛЬКО разобранные факты (всегда false); оценка по
// байтам/символам при обрыве — работа фасада (разрез a705a20b §3), не здесь.
public sealed record OpenAiSseUsage
{
    // usage.prompt_tokens финального чанка (choices: []); null — движок не прислал.
    public long? InputTokens { get; init; }

    // usage.completion_tokens финального чанка; null — движок не прислал.
    public long? OutputTokens { get; init; }

    // Разобрано ли значение как оценка. Наблюдатель никогда не оценивает → false.
    public bool Estimated { get; init; }
}

// Наблюдатель SSE-потока OpenAI-протокола (chat.completion.chunk): ведёт состояние
// ОДНОГО запроса и по Complete() отдаёт итог OpenAiSseUsage (вход/выход из usage
// финального чанка с choices: []).
//
// Принимает строки SSE КУСКАМИ (кусок может прийти посреди строки): незавершённая
// строка остаётся в буфере до следующего куска. Класс НЕ меняет и не буферизует
// исходный поток — читает только копию кусков.
//
// Устойчивость: мусорные строки, `event:`, JSON-обрыв, `data: [DONE]`, CRLF — не
// бросают исключений (метрика теряется, наблюдатель остаётся в рабочем состоянии).
// Обрыв потока (Complete без [DONE]) отдаёт то, что разобрано до обрыва.
//
// Конкурентность: экземпляр на запрос, статических полей нет — два наблюдателя с
// перемешанными кусками дают каждый свой независимый итог.
//
// Образец приёма — LocalStats/SseUsageObserver.cs (Anthropic-поток): та же буферизация
// строк, те же потолки, тот же разбор data:-событий.
public sealed class OpenAiSseUsageObserver
{
    // Текущая (незавершённая) строка: кусок может закончиться посреди неё.
    // Потолок 64 КБ (по образцу SseUsageObserver): при превышении наблюдатель
    // «отравляется» — дальнейшие Feed игнорируются, Complete отдаёт нули.
    private readonly StringBuilder _line = new();
    private const int MaxLineLength = 64 * 1024;
    // Потолок накопителя многострочной `data:`: 256 КБ (по образцу SseUsageObserver).
    private const int MaxDataLength = 256 * 1024;
    private bool _poisoned;

    // Накопленный `data:` текущего события (мульти-строковый data: склеивается через \n).
    private readonly StringBuilder _data = new();

    // Потоковый декодер UTF-8: хвост многобайтового символа держится между кусками,
    // не рвётся на границе буфера. Буфер символов под максимальный кусок (16 КБ).
    private readonly Decoder _decoder = Encoding.UTF8.GetDecoder();
    private readonly char[] _decodeBuffer = new char[16 * 1024];

    // Для тестов (InternalsVisibleTo): весь декодированный ввод — проверка, что
    // многобайтовые символы не рвутся на границе кусков (по образцу SseUsageObserver).
    // Потолок MaxDecodedInputLength: накопитель нужен только для тестовой
    // наблюдаемости, на длинном потоке рост ничем не ограничен (хвост Ф3, дельта R-Ф3):
    // сверх потолка хвост отбрасывается, разбор потоков от накопителя не зависит.
    internal readonly StringBuilder DecodedInput = new();
    internal const int MaxDecodedInputLength = 1024 * 1024;

    // Usage финального чанка: instance-поля (экземпляр на запрос, статики нет).
    private long? _inputTokens;
    private long? _outputTokens;

    // Принимает кусок SSE (строка; байты — через Feed(ReadOnlySpan<byte>)). Кусок может
    // закончиться посреди строки — незавершённая часть остаётся в _line до следующего куска.
    // При превышении потолка MaxLineLength наблюдатель «отравляется»: дальнейшие Feed
    // игнорируются, Complete отдаёт нулевой итог (все поля null).
    public void Feed(string chunk)
    {
        if (string.IsNullOrEmpty(chunk) || _poisoned) return;
        // Накопитель декодированного ввода под потолком: сверх MaxDecodedInputLength
        // хвост отбрасывается (наблюдаемость, не разбор).
        var room = MaxDecodedInputLength - DecodedInput.Length;
        if (room > 0)
            DecodedInput.Append(chunk, 0, Math.Min(room, chunk.Length));
        _line.Append(chunk);

        // Потолок: одна «строка» (между \n) не должна превышать MaxLineLength.
        if (_line.Length > MaxLineLength)
        {
            _poisoned = true;
            return;
        }

        // Разбираем по завершённым строкам; последняя (без \n) остаётся в _line.
        while (true)
        {
            var idx = IndexOfNewline(_line);
            if (idx < 0) break;
            var line = _line.ToString(0, idx);
            _line.Remove(0, idx + 1);
            ProcessLine(line);
        }
    }

    // Принимает кусок SSE БАЙТАМИ: потоковое UTF-8-декодирование (System.Text.Decoder)
    // корректно держит хвост многобайтового символа между кусками — в отличие от
    // Encoding.GetString по кускам, который рвёт символ на границе буфера.
    public void Feed(ReadOnlySpan<byte> bytes)
    {
        if (bytes.IsEmpty || _poisoned) return;
        // Кусок может быть больше буфера символов (16 КБ): зацикливаем Convert до
        // полного расхода байтов, иначе хвост куска теряется молча (bytesUsed < длины).
        // flush:false — хвост незавершённого многобайтового символа остаётся в декодере.
        while (!bytes.IsEmpty)
        {
            _decoder.Convert(bytes, _decodeBuffer, flush: false, out var bytesUsed, out var charsUsed, out _);
            if (charsUsed > 0)
                Feed(new string(_decodeBuffer, 0, charsUsed));
            if (bytesUsed == 0) break; // Convert не прогрессировал — защита от зацикливания
            bytes = bytes[bytesUsed..];
        }
    }

    // Завершение запроса: возвращает итог OpenAiSseUsage. При «отравлении» (потолок
    // _line) — нулевой итог (все поля null). При обрыве потока (вызов без [DONE])
    // отдаёт то, что разобрано до обрыва: остаток _line тоже обрабатывается.
    public OpenAiSseUsage Complete()
    {
        if (_poisoned)
            return new OpenAiSseUsage();

        // Остаток в _line (последняя строка без \n) тоже обрабатываем.
        if (_line.Length > 0)
        {
            ProcessLine(_line.ToString());
            _line.Clear();
        }
        // Обрыв без завершающей пустой строки: накопленный data: не был диспатчнут
        // (граница события не пришла) — разбираем его сейчас, обрыв не теряет разобранное.
        if (_data.Length > 0)
            Dispatch();

        return new OpenAiSseUsage
        {
            InputTokens = _inputTokens,
            OutputTokens = _outputTokens,
            Estimated = false,
        };
    }

    // Индекс первого символа перевода строки (\n или \r); -1 — нет.
    private static int IndexOfNewline(StringBuilder sb)
    {
        for (var i = 0; i < sb.Length; i++)
        {
            var c = sb[i];
            if (c == '\n' || c == '\r') return i;
        }
        return -1;
    }

    // Одна завершённая строка SSE. Пустая строка — граница события: dispatch накопленного.
    // `event:`-строки, комментарии (`:`) и прочий мусор игнорируются: в OpenAI-потоке
    // всё значимое едет в `data:`.
    private void ProcessLine(string line)
    {
        var trimmed = line.TrimEnd('\r');
        if (trimmed.Length == 0)
        {
            Dispatch();
            return;
        }
        if (trimmed.StartsWith("data:", StringComparison.Ordinal))
        {
            var payload = trimmed["data:".Length..].TrimStart();
            if (_data.Length > 0) _data.Append('\n');
            _data.Append(payload);
            // Потолок на накопитель data:: один гигантский data: не должен раздувать память.
            if (_data.Length > MaxDataLength)
                _poisoned = true;
            return;
        }
    }

    // Граница события: разбираем накопленный data: (если есть) и сбрасываем буферы.
    private void Dispatch()
    {
        var data = _data.Length > 0 ? _data.ToString() : null;
        _data.Clear();
        if (data is null) return;
        TryParseChunk(data);
    }

    // Разбор одного chat.completion.chunk. Мусор/обрыв — без исключений (метрика теряется).
    // Usage берём ТОЛЬКО из финального чанка с choices: [] (контракт OpenAI при
    // stream_options.include_usage=true; хвост Ф3, находка 3 ревью R-Ф3): прокси-дублёр
    // может прислать usage промежуточным чанком, и «последний увиденный» перезаписал бы
    // финальные значения.
    private void TryParseChunk(string data)
    {
        if (data == "[DONE]") return;

        JsonElement el;
        try
        {
            el = JsonSerializer.Deserialize<JsonElement>(data);
        }
        catch
        {
            return; // JSON-обрыв/мусор — событие теряется, наблюдатель жив.
        }
        if (el.ValueKind != JsonValueKind.Object) return;

        // Финальный чанк: choices — пустой массив. Чанк без choices или с непустым —
        // промежуточный, его usage игнорируется.
        if (!el.TryGetProperty("choices", out var choices)
            || choices.ValueKind != JsonValueKind.Array
            || choices.GetArrayLength() != 0)
            return;

        if (!el.TryGetProperty("usage", out var usage)) return;
        if (usage.ValueKind != JsonValueKind.Object) return;

        // Токены nullable: движок не прислал поле — остаётся null, а не 0.
        if (usage.TryGetProperty("prompt_tokens", out var inTok) && inTok.TryGetInt64(out var v))
            _inputTokens = v;
        if (usage.TryGetProperty("completion_tokens", out var outTok) && outTok.TryGetInt64(out var v2))
            _outputTokens = v2;
    }
}