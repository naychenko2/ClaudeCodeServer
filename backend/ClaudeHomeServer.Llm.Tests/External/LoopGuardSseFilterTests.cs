using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using ClaudeHomeServer.Services.Llm.External;

namespace ClaudeHomeServer.Tests.External;

// SSE-фильтр сторожа петли (шаг L4): четыре пути дельт (Anthropic thinking/text,
// OpenAI content/reasoning) срабатывают детектор; сработавшее событие и всё после
// него клиенту не отдаются; BuildTermination — штатное закрытие в формате протокола
// (Anthropic: signature_delta/content_block_stop/message_delta/message_stop,
// OpenAI: finish_reason:"stop" + [DONE]); мусор/обрыв/потолок 256 КБ — fail-open;
// нарезка (целом/по байту/случайными 1–17 байт) — тот же выход и тот же момент
// срабатывания; два экземпляра с перемешанными лентами независимы.
public class LoopGuardSseFilterTests
{
    // Малые пороги: фраза из 5 разных слов, 3 повтора, 15 слов — срабатывание
    // на 3-м повторе (LoopDetectorTests: те же пороги уменьшены).
    private static LoopDetector SmallDetector() => new(100, 5, 3, 15, 5);

    private const string Phrase = "альфа бета гамма дельта эпсилон";
    private const string PhraseB = "раз два три четыре пять";

    // Дельты фразы: куски по 2 слова с хвостовым пробелом (детектор режет слова
    // где угодно, хвостовой пробел закрывает недописанное слово).
    private static IEnumerable<string> PhraseChunks(string phrase)
    {
        var words = phrase.Split(' ');
        for (var i = 0; i < words.Length; i += 2)
            yield return string.Join(' ', words[i..Math.Min(i + 2, words.Length)]) + " ";
    }

    // Поток Anthropic: message_start, content_block_start(blockType), затем
    // repetitions×дельты (deltaType/textField).
    private static string AnthropicStream(string blockType, string deltaType, string textField,
        int repetitions, string phrase)
    {
        var sb = new StringBuilder();
        sb.Append("event: message_start\ndata: {\"type\":\"message_start\"}\n\n");
        sb.Append("event: content_block_start\ndata: {\"type\":\"content_block_start\","
            + "\"index\":0,\"content_block\":{\"type\":\"" + blockType + "\"}}\n\n");
        for (var r = 0; r < repetitions; r++)
            foreach (var chunk in PhraseChunks(phrase))
                sb.Append("event: content_block_delta\ndata: {\"type\":\"content_block_delta\","
                    + "\"index\":0,\"delta\":{\"type\":\"" + deltaType + "\",\"" + textField
                    + "\":\"" + chunk + "\"}}\n\n");
        return sb.ToString();
    }

    // Поток OpenAI: чанки с delta.<field> (content или reasoning).
    private static string OpenAiStream(string field, int repetitions, string phrase)
    {
        var sb = new StringBuilder();
        for (var r = 0; r < repetitions; r++)
            foreach (var chunk in PhraseChunks(phrase))
            {
                sb.Append("data: {\"id\":\"chatcmpl-abc\",\"object\":\"chat.completion.chunk\","
                    + "\"created\":1700000000,\"model\":\"test-model\",\"choices\":[{\"index\":0,\"delta\":{");
                sb.Append("\"").Append(field).Append("\":\"").Append(chunk)
                    .Append("\"},\"finish_reason\":null}]}\n\n");
            }
        return sb.ToString();
    }

    // Прогон фильтра через весь поток одним куском.
    private static (byte[] Output, LoopGuardSseFilter Filter) Run(string stream)
    {
        var f = new LoopGuardSseFilter(SmallDetector());
        return (f.Feed(Encoding.UTF8.GetBytes(stream)), f);
    }

    // События потока по границе пустой строки (\n\n): хвостовые пустые отбрасываются.
    private static string[] SplitEvents(string stream) =>
        stream.Split("\n\n", StringSplitOptions.RemoveEmptyEntries);

    // Значение строки «event: <тип>» события.
    private static string EventType(string sseEvent)
    {
        foreach (var rawLine in sseEvent.Split('\n'))
        {
            var line = rawLine.TrimEnd('\r');
            if (line.StartsWith("event:", StringComparison.Ordinal))
                return line["event:".Length..].Trim();
        }
        return "";
    }

    // Payload строки «data: <json>» события.
    private static string DataPayload(string sseEvent)
    {
        foreach (var rawLine in sseEvent.Split('\n'))
        {
            var line = rawLine.TrimEnd('\r');
            if (line.StartsWith("data:", StringComparison.Ordinal))
                return line["data:".Length..].TrimStart();
        }
        return "";
    }

    // (1) Anthropic thinking_delta: 3-й повтор фразы срабатывает детектор;
    //     сработавшее событие (9-я дельта) и всё после него не отдаются.
    //     Мутация: не скармливать delta.thinking детектору → LoopDetected остался бы
    //     false, тест покраснел бы.
    [Fact]
    public void AnthropicThinkingDelta_FiresDetector()
    {
        var (output, f) = Run(AnthropicStream("thinking", "thinking_delta", "thinking", 3, Phrase));
        f.LoopDetected.Should().BeTrue("3-й повтор фразы — петля");
        // message_start + content_block_start + 8 дельт из 9: 9-я (сработавшая) — нет.
        SplitEvents(Encoding.UTF8.GetString(output)).Length.Should().Be(10);
    }

    // (2) Anthropic text_delta: тот же путь через delta.text.
    //     Мутация: не скармливать delta.text → false, тест краснеет.
    [Fact]
    public void AnthropicTextDelta_FiresDetector()
    {
        var (output, f) = Run(AnthropicStream("text", "text_delta", "text", 3, Phrase));
        f.LoopDetected.Should().BeTrue();
        SplitEvents(Encoding.UTF8.GetString(output)).Length.Should().Be(10);
    }

    // (3) OpenAI delta.content: тот же путь через choices[*].delta.content.
    //     Мутация: не скармливать delta.content → false, тест краснеет.
    [Fact]
    public void OpenAiContentDelta_FiresDetector()
    {
        var (output, f) = Run(OpenAiStream("content", 3, Phrase));
        f.LoopDetected.Should().BeTrue();
        SplitEvents(Encoding.UTF8.GetString(output)).Length.Should().Be(8);
    }

    // (4) OpenAI delta.reasoning: тот же путь через choices[*].delta.reasoning.
    //     Мутация: не скармливать delta.reasoning → false, тест краснеет.
    [Fact]
    public void OpenAiReasoningDelta_FiresDetector()
    {
        var (output, f) = Run(OpenAiStream("reasoning", 3, Phrase));
        f.LoopDetected.Should().BeTrue();
        SplitEvents(Encoding.UTF8.GetString(output)).Length.Should().Be(8);
    }

    // (5) reasoning_content НЕ считается: поток только с reasoning_content (5 повторов
    //     — при подсчёте петля сработала бы) — LoopDetected false, всё проброшено.
    //     Мутация: считать и reasoning_content → true, тест краснеет.
    [Fact]
    public void OpenAiReasoningContent_NotCounted()
    {
        var sb = new StringBuilder();
        for (var r = 0; r < 5; r++)
            foreach (var chunk in PhraseChunks(Phrase))
                sb.Append("data: {\"choices\":[{\"index\":0,\"delta\":{\"reasoning_content\":\""
                    + chunk + "\"}}]}\n\n");
        var (output, f) = Run(sb.ToString());
        f.LoopDetected.Should().BeFalse("reasoning_content появляется позже, в reasoning-фильтре");
        output.Length.Should().Be(Encoding.UTF8.GetByteCount(sb.ToString()),
            "без срабатывания поток проброшен целиком");
    }

    // (6) Сработавшее событие и всё после него клиенту НЕ отдаются: поток с петлёй
    //     и хвостом (message_stop) — выход обрывается ровно на событии до сработавшего.
    //     Мутация: отдавать сработавшее событие клиенту → событий 11 вместо 10 и
    //     message_stop в выходе, тест краснеет.
    [Fact]
    public void FiredEvent_AndEverythingAfter_NotDelivered()
    {
        var stream = AnthropicStream("thinking", "thinking_delta", "thinking", 3, Phrase)
            + "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n";
        var (output, f) = Run(stream);
        f.LoopDetected.Should().BeTrue();
        var text = Encoding.UTF8.GetString(output);
        SplitEvents(text).Length.Should().Be(10,
            "сработавшая 9-я дельта и message_stop за ней не отдаются");
        text.Should().NotContain("message_stop");
    }

    // (7) Нарезка: один и тот же поток целиком / по одному байту / случайными кусками
    //     1–17 байт — одинаковые возвращённые байты и одинаковый момент срабатывания
    //     (накопленная длина выхода в момент первого LoopDetected).
    //     Мутация: не буферизовать незавершённое событие → выход зависит от нарезки,
    //     тест краснеет.
    [Fact]
    public void Chunking_WholeVsByteByByteVsRandom_SameOutputAndFireMoment()
    {
        var stream = AnthropicStream("thinking", "thinking_delta", "thinking", 3, Phrase)
            + "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n";
        var bytes = Encoding.UTF8.GetBytes(stream);

        var fWhole = new LoopGuardSseFilter(SmallDetector());
        var wholeOut = fWhole.Feed(bytes);
        var wholeFireMoment = fWhole.LoopDetected ? wholeOut.Length : -1;
        wholeFireMoment.Should().BeGreaterThan(0, "петля в потоке есть");

        // По одному байту: граница куска гарантированно попадает внутрь каждого символа.
        var fByte = new LoopGuardSseFilter(SmallDetector());
        using var msByte = new MemoryStream();
        var fireMomentByte = -1;
        for (var i = 0; i < bytes.Length; i++)
        {
            msByte.Write(fByte.Feed(bytes.AsSpan(i, 1)));
            if (fireMomentByte < 0 && fByte.LoopDetected) fireMomentByte = (int)msByte.Length;
        }
        msByte.ToArray().Should().Equal(wholeOut, "подача по байту даёт тот же выход");
        fireMomentByte.Should().Be(wholeFireMoment, "момент срабатывания тот же");

        // Случайные куски 1–17 байт.
        var rnd = new Random(42);
        var fRnd = new LoopGuardSseFilter(SmallDetector());
        using var msRnd = new MemoryStream();
        var pos = 0;
        var fireMomentRnd = -1;
        while (pos < bytes.Length)
        {
            var n = Math.Min(rnd.Next(1, 18), bytes.Length - pos);
            msRnd.Write(fRnd.Feed(bytes.AsSpan(pos, n)));
            pos += n;
            if (fireMomentRnd < 0 && fRnd.LoopDetected) fireMomentRnd = (int)msRnd.Length;
        }
        msRnd.ToArray().Should().Equal(wholeOut, "случайная нарезка даёт тот же выход");
        fireMomentRnd.Should().Be(wholeFireMoment, "момент срабатывания тот же");
    }

    // (8) BuildTermination Anthropic, thinking без подписи: signature_delta (32-значный
    //     hex) + ровно один content_block_stop + ровно один message_delta
    //     (stop_reason=end_turn, stop_sequence=null, usage.output_tokens) + message_stop.
    //     Мутация: не добавлять signature_delta → список типов короче, тест краснеет.
    [Fact]
    public void BuildTermination_Anthropic_ThinkingUnsigned()
    {
        var (output, f) = Run(AnthropicStream("thinking", "thinking_delta", "thinking", 1, Phrase));
        var term = Encoding.UTF8.GetString(f.BuildTermination());
        var events = SplitEvents(term);
        events.Select(EventType).Should().Equal(
            "content_block_delta", "content_block_stop", "message_delta", "message_stop");

        var sig = JsonNode.Parse(DataPayload(events[0]))!.AsObject();
        sig["index"]!.GetValue<int>().Should().Be(0);
        var sigDelta = sig["delta"]!.AsObject();
        sigDelta["type"]!.GetValue<string>().Should().Be("signature_delta");
        sigDelta["signature"]!.GetValue<string>()
            .Should().MatchRegex("^[0-9a-f]{32}$", "случайный 16-байтный hex (proxy.py:2130)");

        var stop = JsonNode.Parse(DataPayload(events[1]))!.AsObject();
        stop["index"]!.GetValue<int>().Should().Be(0);

        var msgDelta = JsonNode.Parse(DataPayload(events[2]))!.AsObject();
        msgDelta["delta"]!["stop_reason"]!.GetValue<string>().Should().Be("end_turn");
        DataPayload(events[2]).Should().Contain("\"stop_sequence\":null",
            "stop_sequence — явный null, как в proxy.py:2146");
        msgDelta["usage"]!["output_tokens"]!.GetValue<int>()
            .Should().BeGreaterThan(0, "оценка по прошедшим дельтам");

        JsonNode.Parse(DataPayload(events[3]))!["type"]!.GetValue<string>()
            .Should().Be("message_stop");
        output.Length.Should().BeGreaterThan(0, "поток до срабатывания проброшен");
    }

    // (9) BuildTermination Anthropic: подписанный thinking-блок (закрыт) и текстовый
    //     блок (открыт) — БЕЗ signature_delta; закрывается открытый блок (index 1).
    //     Мутация «не сбрасывать открытый блок на content_block_stop» здесь НЕ
    //     ловится: content_block_start блока 1 сбрасывает состояние сам
    //     (LoopGuardSseFilter.cs:226–235), закрытие получило бы index 1 в любом
    //     случае. Сброс на content_block_stop защищён тестом (16). Мутация
    //     «не отслеживать подпись» здесь тоже НЕ ловится (блок 0 закрыт, сброс
    //     _openBlockSigned) — её сценарий (подписанный блок остаётся открытым)
    //     в тесте (15).
    [Fact]
    public void BuildTermination_Anthropic_SignedAndSecondBlock()
    {
        var stream =
            "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,"
            + "\"content_block\":{\"type\":\"thinking\"}}\n\n"
            + "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,"
            + "\"delta\":{\"type\":\"signature_delta\",\"signature\":\"abc\"}}\n\n"
            + "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n"
            + "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":1,"
            + "\"content_block\":{\"type\":\"text\"}}\n\n";
        var f = new LoopGuardSseFilter(SmallDetector());
        f.Feed(Encoding.UTF8.GetBytes(stream));
        var events = SplitEvents(Encoding.UTF8.GetString(f.BuildTermination()));
        events.Select(EventType).Should().Equal("content_block_stop", "message_delta", "message_stop");
        var stop = JsonNode.Parse(DataPayload(events[0]))!.AsObject();
        stop["index"]!.GetValue<int>().Should().Be(1, "закрыт открытый блок, а не первый");
    }

    // (10) BuildTermination OpenAI: ровно один чанк с finish_reason:"stop" (id/model/
    //      created — из потока, delta пуст) и ровно одна строка data: [DONE].
    //      Мутация: не подставлять id/model из потока → null вместо значений, тест краснеет.
    [Fact]
    public void BuildTermination_OpenAi()
    {
        var (output, f) = Run(OpenAiStream("content", 1, Phrase));
        var term = Encoding.UTF8.GetString(f.BuildTermination());
        var events = SplitEvents(term);
        events.Length.Should().Be(2);

        var chunk = JsonNode.Parse(DataPayload(events[0]))!.AsObject();
        chunk["object"]!.GetValue<string>().Should().Be("chat.completion.chunk");
        chunk["id"]!.GetValue<string>().Should().Be("chatcmpl-abc", "id — из потока");
        chunk["model"]!.GetValue<string>().Should().Be("test-model", "model — из потока");
        chunk["created"]!.GetValue<long>().Should().Be(1700000000, "created — из потока");
        var choice = chunk["choices"]![0]!.AsObject();
        choice["index"]!.GetValue<int>().Should().Be(0);
        choice["delta"]!.AsObject().Should().BeEmpty("дельта закрывающего чанка пуста");
        choice["finish_reason"]!.GetValue<string>().Should().Be("stop");

        events[1].Trim().Should().Be("data: [DONE]");
        Regex.Matches(term, "\"finish_reason\":\"stop\"").Count.Should().Be(1);
        (term.Split("data: [DONE]").Length - 1).Should().Be(1);
        output.Length.Should().BeGreaterThan(0, "поток до BuildTermination проброшен");
    }

    // (11) Мусор и обрыв JSON: CRLF-фрейминг, SSE-комментарий, event:-строка, обрыв —
    //      без исключений, байты возвращены КАК ПРИШЛИ, LoopDetected false.
    //      Мутация: бросать исключение на обрыве JSON → act.Should().NotThrow краснеет.
    [Fact]
    public void Garbage_TruncatedJson_NoThrow_PassedThrough()
    {
        var stream =
            "мусорная строка\n\n" +
            "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\r\n\r\n" +  // обрыв JSON
            ": comment\n\n" +                                    // SSE-комментарий
            "event: something\n\n" +                            // event: без data:
            "data: [DONE]\n\n";
        var act = () => Run(stream);
        act.Should().NotThrow();

        var (output, f) = Run(stream);
        f.LoopDetected.Should().BeFalse();
        output.Should().Equal(Encoding.UTF8.GetBytes(stream),
            "мусор и обрыв возвращены как пришли");
    }

    // (12) Событие сверх потолка 256 КБ: фильтр отравляется — событие проброшено КАК
    //      ЕСТЬ (даже с петлёй внутри), дальнейшее тоже пробрасывается без разбора.
    //      Мутация: снять проверку потолка → гигантское событие разобралось бы,
    //      LoopDetected стал бы true, тест краснеет.
    [Fact]
    public void EventOverCap_Poisoned_PassedThroughAsIs()
    {
        var pad = new string('x', 300 * 1024);
        var huge = "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"" + pad + "\"}}]}\n\n";
        var f = new LoopGuardSseFilter(SmallDetector());
        var out1 = f.Feed(Encoding.UTF8.GetBytes(huge));
        out1.Length.Should().Be(Encoding.UTF8.GetByteCount(huge),
            "сверх потолка событие проброшено байт в байт");
        f.LoopDetected.Should().BeFalse("сверхпотолочное событие не разбирается");

        var loopStream = OpenAiStream("content", 3, Phrase);
        var out2 = f.Feed(Encoding.UTF8.GetBytes(loopStream));
        out2.Should().Equal(Encoding.UTF8.GetBytes(loopStream),
            "отравленный фильтр пробрасывает всё как есть");
        f.LoopDetected.Should().BeFalse("разбор после отравления не продолжается");
    }

    // (13) Два экземпляра с ПЕРЕМЕШАННЫМИ лентами двух потоков (разные фразы): каждый
    //      ловит свою петлю, выход каждого равен его одиночному прогону — общих
    //      изменяемых состояний нет.
    //      Мутация: вынести _pending (или _detector) в static → ленты смешиваются,
    //      выходы расходятся с одиночными, тест краснеет.
    [Fact]
    public void TwoInstances_InterleavedChunks_EachCatchesOwnLoop()
    {
        var streamA = AnthropicStream("thinking", "thinking_delta", "thinking", 3, Phrase);
        var streamB = OpenAiStream("content", 3, PhraseB);
        var soloA = Run(streamA).Output;
        var soloB = Run(streamB).Output;

        var fa = new LoopGuardSseFilter(SmallDetector());
        var fb = new LoopGuardSseFilter(SmallDetector());
        using var ma = new MemoryStream();
        using var mb = new MemoryStream();
        var bytesA = Encoding.UTF8.GetBytes(streamA);
        var bytesB = Encoding.UTF8.GetBytes(streamB);
        // Перемешиваем ТОЧНЫМИ байтами двух потоков случайными кусками 1..20: A, B, A, B.
        var rnd = new Random(7);
        var posA = 0;
        var posB = 0;
        while (posA < bytesA.Length || posB < bytesB.Length)
        {
            if (posA < bytesA.Length)
            {
                var n = Math.Min(rnd.Next(1, 20), bytesA.Length - posA);
                ma.Write(fa.Feed(bytesA.AsSpan(posA, n)));
                posA += n;
            }
            if (posB < bytesB.Length)
            {
                var n = Math.Min(rnd.Next(1, 20), bytesB.Length - posB);
                mb.Write(fb.Feed(bytesB.AsSpan(posB, n)));
                posB += n;
            }
        }
        fa.LoopDetected.Should().BeTrue("фильтр A поймал свою петлю");
        fb.LoopDetected.Should().BeTrue("фильтр B поймал свою петлю");
        ma.ToArray().Should().Equal(soloA, "фильтр A не видит поток B");
        mb.ToArray().Should().Equal(soloB, "фильтр B не видит поток A");
    }

    // (14) После срабатывания Feed возвращает пусто: всё после сработавшего события
    //      клиенту не отдаётся, сколько бы байт ни приходило.
    //      Мутация: не защёлкивать _loopFired → хвост пошёл бы клиенту, тест краснеет.
    [Fact]
    public void AfterFire_FeedReturnsEmpty()
    {
        var (output, f) = Run(AnthropicStream("thinking", "thinking_delta", "thinking", 3, Phrase));
        f.LoopDetected.Should().BeTrue();
        var more = f.Feed(Encoding.UTF8.GetBytes(
            "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n"));
        more.Should().BeEmpty("после срабатывания клиенту ничего не отдаётся");
        output.Length.Should().BeGreaterThan(0);
    }

    // (15) BuildTermination Anthropic: подписанный thinking-блок остаётся ОТКРЫТЫМ
    //      (content_block_stop не приходил) — закрывается content_block_stop БЕЗ
    //      signature_delta: подпись уже прошла потоком, дублировать не нужно.
    //      Мутация: не отслеживать подпись (LoopGuardSseFilter.cs:237
    //      `if (_openBlockType == "thinking") _openBlockSigned = true;`) →
    //      _openBlockSigned остался бы false, в закрытии лишний signature_delta
    //      (событий 4 вместо 3), тест краснеет.
    [Fact]
    public void BuildTermination_Anthropic_OpenSignedThinking_NoSignatureDelta()
    {
        var stream =
            "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,"
            + "\"content_block\":{\"type\":\"thinking\"}}\n\n"
            + "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,"
            + "\"delta\":{\"type\":\"signature_delta\",\"signature\":\"abc\"}}\n\n";
        var f = new LoopGuardSseFilter(SmallDetector());
        f.Feed(Encoding.UTF8.GetBytes(stream));
        var events = SplitEvents(Encoding.UTF8.GetString(f.BuildTermination()));
        // Подписанный блок закрывается без signature_delta.
        events.Select(EventType).Should().Equal("content_block_stop", "message_delta", "message_stop");
        var stop = JsonNode.Parse(DataPayload(events[0]))!.AsObject();
        stop["index"]!.GetValue<int>().Should().Be(0);
    }

    // (16) BuildTermination Anthropic: content_block_stop — последнее событие
    //      потока, блок уже закрыт. Инвариант: BuildTermination не закрывает
    //      повторно уже закрытый блок — закрытие содержит только message_delta
    //      + message_stop, без дубля content_block_stop.
    //      Мутация: удалить сброс на content_block_stop (LoopGuardSseFilter.cs:260–262)
    //      → _openBlockIndex остался бы 0, в закрытии лишний content_block_stop
    //      (событий 3 вместо 2), тест краснеет.
    [Fact]
    public void BuildTermination_Anthropic_ClosedBlockNotReClosed()
    {
        var stream =
            "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,"
            + "\"content_block\":{\"type\":\"text\"}}\n\n"
            + "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,"
            + "\"delta\":{\"type\":\"text_delta\",\"text\":\"привет \"}}\n\n"
            + "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n";
        var f = new LoopGuardSseFilter(SmallDetector());
        f.Feed(Encoding.UTF8.GetBytes(stream));
        var events = SplitEvents(Encoding.UTF8.GetString(f.BuildTermination()));
        // Закрытый блок не закрывается повторно: без дубля content_block_stop.
        events.Select(EventType).Should().Equal("message_delta", "message_stop");
    }
}