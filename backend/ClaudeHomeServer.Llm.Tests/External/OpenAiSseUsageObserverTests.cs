using System.Text;
using ClaudeHomeServer.Services.Llm.External;

namespace ClaudeHomeServer.Tests.External;

// Наблюдатель usage OpenAI-потока (chat.completion.chunk): фикстура Ф1 (числа 197/29
// сверены с Fixtures/chat-completions-tools-stream.sse), нарезка кусками (7 байт / 1
// символ), отсутствие usage → null (не 0) и Estimated=false, мусор/[DONE]/CRLF не роняют,
// два наблюдателя с перемешанными кусками независимы, обрыв отдаёт разобранное.
public class OpenAiSseUsageObserverTests
{
    private static string ReadFixture(string name) =>
        File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "External", "Fixtures", name));

    // (1) Фикстура Ф1: usage в финальном чанке с choices: [] → prompt_tokens=197,
    //     completion_tokens=29, Estimated=false.
    //     Мутация: в TryParseChunk искать свойство «usageMUTANT» вместо «usage» →
    //     токены null, тест краснеет.
    [Fact]
    public void Fixture_FinalChunkUsage_InputAndOutput()
    {
        var obs = new OpenAiSseUsageObserver();
        obs.Feed(ReadFixture("chat-completions-tools-stream.sse"));
        var r = obs.Complete();

        r.InputTokens.Should().Be(197, "usage.prompt_tokens финального чанка фикстуры");
        r.OutputTokens.Should().Be(29, "usage.completion_tokens финального чанка фикстуры");
        r.Estimated.Should().BeFalse("наблюдатель отдаёт только разобранные факты");
    }

    // (2) Тот же поток кусками по 7 БАЙТ (байтовый Feed, потоковый UTF-8) и по 1
    //     СИМВОЛУ (строковый Feed) — тот же итог, что поданный целиком.
    //     Мутация: не буферизовать незавершённую строку (разбирать каждый кусок как строку)
    //     → JSON режется пополам, usage теряется, тест краснеет.
    [Fact]
    public void Chunking_SevenBytesAndOneChar_SameResult()
    {
        var stream = ReadFixture("chat-completions-tools-stream.sse");

        var whole = new OpenAiSseUsageObserver();
        whole.Feed(stream);
        var rWhole = whole.Complete();

        // Куски по 7 байт: граница куска приходится на середину строк и JSON.
        var bytes = Encoding.UTF8.GetBytes(stream);
        var byBytes = new OpenAiSseUsageObserver();
        for (var i = 0; i < bytes.Length; i += 7)
            byBytes.Feed(bytes.AsSpan(i, Math.Min(7, bytes.Length - i)));
        var rBytes = byBytes.Complete();

        // Куски по 1 символу: та же нарезка, но строковый Feed.
        var byChars = new OpenAiSseUsageObserver();
        foreach (var c in stream)
            byChars.Feed(c.ToString());
        var rChars = byChars.Complete();

        rBytes.InputTokens.Should().Be(rWhole.InputTokens);
        rBytes.OutputTokens.Should().Be(rWhole.OutputTokens);
        rChars.InputTokens.Should().Be(rWhole.InputTokens);
        rChars.OutputTokens.Should().Be(rWhole.OutputTokens);
        rBytes.InputTokens.Should().Be(197, "нарезка не должна менять итог");
    }

    // (3) Поток БЕЗ usage (движок не прислал stream_options.include_usage) → оба токена
    //     null (не 0) и Estimated=false.
    //     Мутация: инициализировать поля нулями (long вместо long?) → 0 вместо null, тест краснеет.
    [Fact]
    public void NoUsageField_BothTokensNull_EstimatedFalse()
    {
        var obs = new OpenAiSseUsageObserver();
        obs.Feed(
            "data: {\"id\":\"chatcmpl-1\",\"object\":\"chat.completion.chunk\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hi\"},\"finish_reason\":null}]}\n\n" +
            "data: {\"id\":\"chatcmpl-1\",\"object\":\"chat.completion.chunk\",\"choices\":[],\"usage\":null}\n\n" +
            "data: [DONE]\n\n");
        var r = obs.Complete();

        r.InputTokens.Should().BeNull("движок не прислал prompt_tokens — null, а не 0");
        r.OutputTokens.Should().BeNull("движок не прислал completion_tokens — null, а не 0");
        r.Estimated.Should().BeFalse();
    }

    // (4) Мусор не роняет: [DONE], CRLF, SSE-комментарий, event:-строка, JSON-обрыв —
    //     наблюдатель остаётся в рабочем состоянии и отдаёт корректный итог.
    [Fact]
    public void Garbage_Crlf_Done_DoesNotThrow()
    {
        var obs = new OpenAiSseUsageObserver();
        var garbage =
            "data: {\"object\":\"chat.completion.chunk\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"a\"}}]}\r\n\r\n" +
            ": comment line\r\n\r\n" +                                    // SSE-комментарий
            "event: something\r\n\r\n" +                                  // event: без data:
            "data: {\"object\":\"chat.completion.chunk\"\r\n\r\n" +      // JSON-обрыв
            "data: [DONE]\r\n\r\n" +                                      // [DONE]
            "data: {\"object\":\"chat.completion.chunk\",\"choices\":[],\"usage\":{\"prompt_tokens\":7,\"completion_tokens\":3}}\r\n\r\n";
        obs.Feed(garbage);
        var r = obs.Complete();

        r.InputTokens.Should().Be(7);
        r.OutputTokens.Should().Be(3);
    }

    // (5) Два наблюдателя с ПЕРЕМЕШАННЫМИ кусками двух потоков: каждый даёт свой итог —
    //     общих статических полей нет.
    //     Мутация: вынести счётчики в static → итоги смешиваются, тест краснеет.
    [Fact]
    public void TwoObservers_InterleavedChunks_IndependentResults()
    {
        var streamA =
            "data: {\"object\":\"chat.completion.chunk\",\"choices\":[],\"usage\":{\"prompt_tokens\":100,\"completion_tokens\":10}}\n\n" +
            "data: [DONE]\n\n";
        var streamB =
            "data: {\"object\":\"chat.completion.chunk\",\"choices\":[],\"usage\":{\"prompt_tokens\":500,\"completion_tokens\":20}}\n\n" +
            "data: [DONE]\n\n";

        var obsA = new OpenAiSseUsageObserver();
        var obsB = new OpenAiSseUsageObserver();

        // Перемешиваем по строкам: A, B, A, B.
        var linesA = streamA.Split('\n');
        var linesB = streamB.Split('\n');
        for (var i = 0; i < Math.Max(linesA.Length, linesB.Length); i++)
        {
            if (i < linesA.Length) obsA.Feed(linesA[i] + "\n");
            if (i < linesB.Length) obsB.Feed(linesB[i] + "\n");
        }

        var rA = obsA.Complete();
        var rB = obsB.Complete();

        rA.InputTokens.Should().Be(100);
        rA.OutputTokens.Should().Be(10);
        rB.InputTokens.Should().Be(500, "наблюдатель B не должен видеть usage наблюдателя A");
        rB.OutputTokens.Should().Be(20);
    }

    // (6) Обрыв потока: Complete() вызван без [DONE] и с незавершённой строкой в буфере —
    //     отдаёт то, что разобрано до обрыва, исключение не бросает.
    //     Мутация: не обрабатывать остаток _line в Complete → usage финального чанка,
    //     пришедшего без завершающего \n, теряется, тест краснеет.
    [Fact]
    public void TruncatedStream_Complete_ReturnsParsedSoFar()
    {
        var obs = new OpenAiSseUsageObserver();
        // Обрыв ровно на финальном чанке: строка без завершающего \n осталась в буфере,
        // граница события (пустая строка) не пришла — Dispatch не вызывался.
        obs.Feed("data: {\"object\":\"chat.completion.chunk\",\"choices\":[],\"usage\":{\"prompt_tokens\":42,\"completion_tokens\":8}}");
        var r = obs.Complete();

        r.InputTokens.Should().Be(42, "обрыв не теряет уже разобранное");
        r.OutputTokens.Should().Be(8);
        r.Estimated.Should().BeFalse();
    }

    // (7) Многобайтовый символ (кириллица) внутри delta.content, поданный кусками по 7
    //     БАЙТ: граница куска попадает внутрь символа, потоковый декодер держит хвост
    //     между кусками, символ декодируется ЦЕЛИКОМ (по образцу SseUsageObserverTests).
    //     Мутация: подмена потокового декодера на покопийный Encoding.UTF8.GetString →
    //     разорванный символ становится U+FFFD, DecodedInput расходится с целой подачей,
    //     тест краснеет.
    [Fact]
    public void MultibyteCyrillic_SevenByteChunks_DecodedWhole()
    {
        // Сплошной ряд кириллицы (16 двухбайтовых символов): при нарезке по 7 байт
        // граница куска гарантированно попадает внутрь символа.
        var stream =
            "data: {\"object\":\"chat.completion.chunk\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"ПриветЗдравствуйте\"}}]}\n\n" +
            "data: {\"object\":\"chat.completion.chunk\",\"choices\":[],\"usage\":{\"prompt_tokens\":11,\"completion_tokens\":5}}\n\n" +
            "data: [DONE]\n\n";

        var whole = new OpenAiSseUsageObserver();
        whole.Feed(stream);

        var bytes = Encoding.UTF8.GetBytes(stream);
        var chunked = new OpenAiSseUsageObserver();
        for (var i = 0; i < bytes.Length; i += 7)
            chunked.Feed(bytes.AsSpan(i, Math.Min(7, bytes.Length - i)));

        // Декодированный ввод идентичен целой подаче: символы не рвутся на границе кусков.
        chunked.DecodedInput.ToString().Should().Be(whole.DecodedInput.ToString(),
            "потоковое UTF-8 держит хвост символа между кусками");
        chunked.DecodedInput.ToString().Should().Contain("ПриветЗдравствуйте");

        // JSON события разбирается: usage собран, наблюдатель не отравлен.
        var r = chunked.Complete();
        r.InputTokens.Should().Be(11);
        r.OutputTokens.Should().Be(5);
    }

    // (8) Кусок больше буфера символов декодера (16 КБ = 16384 симв.): Feed(ReadOnlySpan<byte>)
    //     зациклен до полного расхода байтов — хвост куска не теряется (замер ревьюера:
    //     20 004 байта → bytesUsed=16384, хвост пропадал).
    //     Мутация: снятие цикла в Feed(ReadOnlySpan<byte>) → хвост (20004−16384 байта)
    //     теряется, JSON финального чанка рвётся, usage теряется, тест краснеет.
    [Fact]
    public void Chunk_LargerThanDecodeBuffer_TailNotLost()
    {
        // Поток ровно 20 004 байт: usage-чанк с длинным полем-подушкой.
        const int chunkSize = 20_004;
        var head = "data: {\"object\":\"chat.completion.chunk\",\"choices\":[],\"usage\":{\"prompt_tokens\":7,\"completion_tokens\":3},\"pad\":\"";
        var tail = "\"}\n\ndata: [DONE]\n\n";
        var padLen = chunkSize - Encoding.UTF8.GetByteCount(head + tail);
        var stream = head + new string('x', padLen) + tail;
        Encoding.UTF8.GetByteCount(stream).Should().Be(chunkSize, "кусок ровно 20 004 байт");

        var whole = new OpenAiSseUsageObserver();
        whole.Feed(stream);
        var rWhole = whole.Complete();

        // Весь поток ОДНИМ куском — больше 16-КБ буфера символов.
        var chunked = new OpenAiSseUsageObserver();
        chunked.Feed(Encoding.UTF8.GetBytes(stream));
        var rChunked = chunked.Complete();

        rChunked.InputTokens.Should().Be(rWhole.InputTokens, "кусок больше буфера не теряет хвост");
        rChunked.OutputTokens.Should().Be(rWhole.OutputTokens);
        rChunked.InputTokens.Should().Be(7, "usage финального чанка разобран из куска больше буфера");
        rChunked.OutputTokens.Should().Be(3);
    }

    // (9) Хвост Ф3 (находка 3 ревью R-Ф3): usage ПРИХОДИТ в финальном чанке (choices: []),
    //     а потом прокси-дублёр присылает промежуточный чанк с чужим usage — финальные
    //     значения не перезаписываются.
    //     Мутация: снять гейт choices: [] (брать usage из любого чанка) → промежуточный
    //     чанк перезапишет итог (1/1 вместо 197/29), тест краснеет.
    [Fact]
    public void IntermediateChunkUsage_DoesNotOverrideFinalChunk()
    {
        var obs = new OpenAiSseUsageObserver();
        obs.Feed(
            "data: {\"object\":\"chat.completion.chunk\",\"choices\":[],\"usage\":{\"prompt_tokens\":197,\"completion_tokens\":29}}\n\n" +
            "data: {\"object\":\"chat.completion.chunk\",\"choices\":[{\"index\":0,\"delta\":{}}],\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":1}}\n\n" +
            "data: [DONE]\n\n");
        var r = obs.Complete();

        r.InputTokens.Should().Be(197, "usage промежуточного чанка не перезаписывает финальный");
        r.OutputTokens.Should().Be(29);
    }

    // (10) Хвост Ф3: накопитель DecodedInput под потолком MaxDecodedInputLength — на
    //     потоке вдвое больше потолка накопитель не растёт дальше потолка, а разбор
    //     финального чанка не зависит от накопителя.
    //     Мутация: снять потолок в Feed(string) → DecodedInput.Length равен длине всего
    //     потока (> потолка), тест краснеет.
    [Fact]
    public void DecodedInput_Capped_LongStreamDoesNotGrowBeyondCap()
    {
        // Поток вдвое больше потолка накопителя: 1200 событий по ~985 символов (~1,18 МБ).
        // Каждое событие — валидный чанк с delta.content, подаётся отдельным Feed:
        // потолок _line (64 КБ) проверяется по накопленному буферу, один 1,18-МБ кусок
        // отравил бы наблюдатель раньше разбора — в живом потоке так не бывает.
        var filler = "data: {\"object\":\"chat.completion.chunk\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\""
            + new string('x', 900) + "\"}}]}\n\n";
        var total = filler.Length * 1200;
        total.Should().BeGreaterThan(OpenAiSseUsageObserver.MaxDecodedInputLength,
            "поток заведомо больше потолка накопителя");

        var obs = new OpenAiSseUsageObserver();
        for (var i = 0; i < 1200; i++)
            obs.Feed(filler);
        obs.Feed("data: {\"object\":\"chat.completion.chunk\",\"choices\":[],\"usage\":{\"prompt_tokens\":5,\"completion_tokens\":2}}\n\n");
        obs.Feed("data: [DONE]\n\n");

        obs.DecodedInput.Length.Should().Be(OpenAiSseUsageObserver.MaxDecodedInputLength,
            "сверх потолка накопитель не растёт");
        var r = obs.Complete();
        r.InputTokens.Should().Be(5, "потолок накопителя не мешает разбору финального чанка");
        r.OutputTokens.Should().Be(2);
    }
}