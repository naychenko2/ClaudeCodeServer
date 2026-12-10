using System.Text;
using System.Text.Json.Nodes;
using ClaudeHomeServer.Services.Llm.External;

namespace ClaudeHomeServer.Tests.External;

// Фильтр OpenAI-потока reasoning → reasoning_content (S3 фичи «локальные модели как
// внешний LLM-провайдер»): фикстуры Ф-живого движка (delta.reasoning / message.reasoning,
// сняты 09.12.2026 с vLLM 0.34), дублирование значения, байт-в-байт проброс событий без
// reasoning, non-overwrite существующего reasoning_content, мусор/[DONE]/обрыв/CRLF без
// исключений, нарезка (целиком / по байту / случайными кусками) — байт-в-байт один выход,
// два экземпляра с перемешанными лентами независимы, отравление сверх 256 КБ, нестрим-
// хелпер TryRewriteNonStream (идемпотентность, не-JSON, reasoning отсутствует).
public class OpenAiReasoningChunkFilterTests
{
    private static string ReadFixture(string name) =>
        File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "External", "Fixtures", name));

    private static byte[] ReadFixtureBytes(string name) =>
        File.ReadAllBytes(Path.Combine(AppContext.BaseDirectory, "External", "Fixtures", name));

    // Прогон фильтра через весь поток + Flush.
    private static byte[] RunFilter(string stream)
    {
        var f = new OpenAiReasoningChunkFilter();
        using var outStream = new MemoryStream();
        outStream.Write(f.Feed(Encoding.UTF8.GetBytes(stream)));
        outStream.Write(f.Flush());
        return outStream.ToArray();
    }

    // События потока по границе пустой строки (\n\n): хвостовые пустые отбрасываются.
    private static string[] SplitEvents(string stream) =>
        stream.Split("\n\n", StringSplitOptions.RemoveEmptyEntries);

    // data:-строки события (payload после «data: », без хвостового \r).
    private static List<string> DataPayloads(string eventText)
    {
        var result = new List<string>();
        foreach (var rawLine in eventText.Split('\n'))
        {
            var line = rawLine.TrimEnd('\r');
            if (!line.StartsWith("data:", StringComparison.Ordinal)) continue;
            var payload = line["data:".Length..].TrimStart();
            if (payload.Length == 0 || payload == "[DONE]") continue;
            result.Add(payload);
        }
        return result;
    }

    // Текст узла для сравнения полей события: JSON null в System.Text.Json.Nodes —
    // это C# null-ссылка, поэтому сравнение null-безопасное (null == отсутствующее
    // свойство == null-значение — для данной фикстуры это одно и то же состояние).
    private static string? JsonText(JsonNode? node) => node?.ToJsonString();

    // Есть ли в событии delta со строковым reasoning.
    private static bool EventHasDeltaReasoning(string eventText)
    {
        foreach (var payload in DataPayloads(eventText))
        {
            try
            {
                if (JsonNode.Parse(payload) is not JsonObject obj) continue;
                if (obj["choices"] is not JsonArray choices) continue;
                foreach (var choice in choices.OfType<JsonObject>())
                    if (choice["delta"] is JsonObject delta
                        && delta["reasoning"] is JsonValue rv
                        && rv.GetValueKind() == System.Text.Json.JsonValueKind.String)
                        return true;
            }
            catch (System.Text.Json.JsonException) { /* мусор — не reasoning */ }
        }
        return false;
    }

    // (1) Фикстура живого движка: каждое событие с delta.reasoning получает
    //     reasoning_content с тем же значением; события без reasoning (content,
    //     финальный usage-чанк, [DONE]) — байт-в-байт как пришли.
    //     Мутация: в AddReasoningContent не проверять ContainsKey("reasoning_content")
    //     не краснит этот тест; краснит тест (3). Мутация: не добавлять поле, а
    //     перезаписывать reasoning → тест краснеет на слиянии значений.
    //     Ключевые поля события (id, model, finish_reason, logprobs, token_ids)
    //     сверяются с входными: пересборка добавляет только reasoning_content.
    //     Мутация: в AddReasoningContent подменять choice["token_ids"] (JsonValue.Create(42))
    //     → проверка token_ids краснеет. УДАЛЕНИЕ поля не краснит: token_ids в фикстуре —
    //     JSON null (C# null-ссылка), удалённое свойство неотличимо от null-значения.
    [Fact]
    public void Fixture_Stream_DeltaReasoning_DuplicatedIntoReasoningContent()
    {
        var stream = ReadFixture("chat-completions-reasoning-stream.sse");
        var output = Encoding.UTF8.GetString(RunFilter(stream));

        var inEvents = SplitEvents(stream);
        var outEvents = SplitEvents(output);
        outEvents.Length.Should().Be(inEvents.Length, "фильтр не добавляет и не убирает события");

        var rewritten = 0;
        for (var i = 0; i < inEvents.Length; i++)
        {
            if (!EventHasDeltaReasoning(inEvents[i]))
            {
                outEvents[i].Should().Be(inEvents[i],
                    "событие без reasoning пробрасывается байт в байт");
                continue;
            }
            rewritten++;
            var outPayloads = DataPayloads(outEvents[i]);
            var inPayloads = DataPayloads(inEvents[i]);
            outPayloads.Count.Should().Be(inPayloads.Count,
                "пересборка не добавляет и не убирает data-строк");
            for (var p = 0; p < outPayloads.Count; p++)
            {
                var obj = JsonNode.Parse(outPayloads[p])!.AsObject();
                var input = JsonNode.Parse(inPayloads[p])!.AsObject();
                obj["id"]!.ToJsonString().Should().Be(input["id"]!.ToJsonString(),
                    "id сохранён после пересборки");
                obj["model"]!.ToJsonString().Should().Be(input["model"]!.ToJsonString(),
                    "model сохранён после пересборки");
                var outChoices = obj["choices"]!.AsArray().OfType<JsonObject>().ToList();
                var inChoices = input["choices"]!.AsArray().OfType<JsonObject>().ToList();
                foreach (var choice in outChoices)
                {
                    var delta = choice["delta"]!.AsObject();
                    var reasoning = delta["reasoning"]!.GetValue<string>();
                    delta["reasoning_content"].Should().NotBeNull(
                        "у delta со строковым reasoning должно появиться reasoning_content");
                    delta["reasoning_content"]!.GetValue<string>().Should().Be(reasoning,
                        "reasoning_content дублирует reasoning");
                }
                for (var c = 0; c < outChoices.Count; c++)
                    foreach (var field in new[] { "finish_reason", "logprobs", "token_ids" })
                        JsonText(outChoices[c][field]).Should().Be(JsonText(inChoices[c][field]),
                            $"{field} сохранён после пересборки");
            }
        }
        rewritten.Should().BeGreaterThan(0, "в фикстуре живого движка есть события с delta.reasoning");
    }

    // (2) Событие без reasoning (только delta.content, кириллица внутри) — байт-в-байт,
    //     JSON не пересобирается (форматирование исходного события сохранено, включая
    //     НЕканонические пробелы после двоеточий — пересборка ToJsonString их бы съела).
    //     Мутация: пересобирать каждое событие через JsonNode.ToJsonString (снять гейт
    //     !changed) → пробелы исчезают, сравнение байт краснеет.
    [Fact]
    public void EventWithoutReasoning_PassedThroughByteForByte()
    {
        var ev = "data: {\"object\": \"chat.completion.chunk\", \"choices\": [{\"index\": 0, \"delta\": {\"content\": \"привет\"}, \"finish_reason\": null}]}\n\n";
        var f = new OpenAiReasoningChunkFilter();
        var outBytes = f.Feed(Encoding.UTF8.GetBytes(ev));
        outBytes.Should().Equal(Encoding.UTF8.GetBytes(ev));
    }

    // (3) reasoning_content уже есть — НЕ перетирается, событие байт-в-байт.
    //     Мутация: снять гейт ContainsKey("reasoning_content") в AddReasoningContent →
    //     поле перезаписалось бы, тест краснеет.
    [Fact]
    public void ExistingReasoningContent_NotOverwritten()
    {
        var ev = "data: {\"choices\":[{\"index\":0,\"delta\":{\"reasoning\":\"мысль\",\"reasoning_content\":\"оригинал\"}}]}\n\n";
        var output = Encoding.UTF8.GetString(RunFilter(ev));
        output.Should().Be(ev, "событие с готовым reasoning_content не пересобирается");
        output.Should().Contain("\"reasoning_content\":\"оригинал\"");
    }

    // (4) Мусор не роняет: CRLF-фрейминг, SSE-комментарий, event:-строка, JSON-обрыв,
    //     [DONE] — без исключений; CRLF-событие с reasoning пересобрано с сохранением \r.
    [Fact]
    public void Garbage_Crlf_Done_TruncatedJson_NoThrow()
    {
        var stream =
            "data: {\"choices\":[{\"index\":0,\"delta\":{\"reasoning\":\"a\"}}]}\r\n\r\n" +
            ": comment\r\n\r\n" +                                    // SSE-комментарий
            "event: something\r\n\r\n" +                            // event: без data:
            "data: {\"choices\":[{\"index\":0,\"delta\":{\"reasoning\":\r\n\r\n" +  // JSON-обрыв
            "data: [DONE]\r\n\r\n";
        var act = () => RunFilter(stream);
        act.Should().NotThrow();

        var output = Encoding.UTF8.GetString(RunFilter(stream));
        output.Should().Contain("reasoning_content", "CRLF-событие с reasoning пересобрано");
        output.Should().Contain("\r\n\r\n", "CRLF-фрейминг сохранён");
        output.Should().Contain("data: [DONE]", "[DONE] проброшен");
    }

    // (5) Нарезка фикстуры: целиком / по одному БАЙТУ / случайными кусками (зерно 42,
    //     1..400 байт — границы попадают внутрь JSON-строк и внутрь событий) — выход
    //     БАЙТ В БАЙТ одинаковый.
    //     Мутация: не буферизовать незавершённое событие (разбирать каждый кусок как
    //     событие) → JSON режется пополам, выход зависит от нарезки, тест краснеет.
    [Fact]
    public void Chunking_WholeVsByteByByteVsRandom_SameOutputByteForByte()
    {
        var stream = ReadFixture("chat-completions-reasoning-stream.sse");
        var whole = RunFilter(stream);
        var bytes = Encoding.UTF8.GetBytes(stream);

        // По одному байту: граница куска гарантированно попадает внутрь каждого символа.
        var byByte = new MemoryStream();
        var f1 = new OpenAiReasoningChunkFilter();
        for (var i = 0; i < bytes.Length; i++)
            byByte.Write(f1.Feed(bytes.AsSpan(i, 1)));
        byByte.Write(f1.Flush());
        byByte.ToArray().Should().Equal(whole, "подача по байту даёт тот же выход");

        // Случайные куски 1..400 байт.
        var rnd = new Random(42);
        var byRandom = new MemoryStream();
        var f2 = new OpenAiReasoningChunkFilter();
        var pos = 0;
        while (pos < bytes.Length)
        {
            var n = Math.Min(rnd.Next(1, 400), bytes.Length - pos);
            byRandom.Write(f2.Feed(bytes.AsSpan(pos, n)));
            pos += n;
        }
        byRandom.Write(f2.Flush());
        byRandom.ToArray().Should().Equal(whole, "случайная нарезка даёт тот же выход");
    }

    // (6) Многобайтовая кириллица внутри delta.reasoning и delta.content, подача по
    //     одному БАЙТУ: границы попадают в середину двухбайтовых символов — фильтр
    //     работает с СЫРЫМИ байтами события, декодирование только на границах событий,
    //     выход байт-в-байт равен целой подаче.
    //     Мутация: декодировать каждый кусок отдельно (Encoding.UTF8.GetString на куске)
    //     → разорванный символ становится U+FFFD, выход расходится, тест краснеет.
    [Fact]
    public void MultibyteCyrillic_ByteByByte_SameOutputAsWhole()
    {
        var stream =
            "data: {\"choices\":[{\"index\":0,\"delta\":{\"reasoning\":\"Размышляю про задачу — ответ будет готов.\"}}]}\n\n" +
            "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Ответ: 42\"}}]}\n\n" +
            "data: [DONE]\n\n";

        var whole = RunFilter(stream);

        var bytes = Encoding.UTF8.GetBytes(stream);
        var f = new OpenAiReasoningChunkFilter();
        using var ms = new MemoryStream();
        for (var i = 0; i < bytes.Length; i++)
            ms.Write(f.Feed(bytes.AsSpan(i, 1)));
        ms.Write(f.Flush());
        ms.ToArray().Should().Equal(whole, "байтовая нарезка не рвёт многобайтовые символы");

        var text = Encoding.UTF8.GetString(whole);
        text.Should().Contain("Размышляю про задачу — ответ будет готов.",
            "кириллица в reasoning_content декодирована ЦЕЛИКОМ");
        text.Should().Contain("\"content\":\"Ответ: 42\"",
            "событие без reasoning проброшено байт в байт");
    }

    // (7) Два экземпляра фильтра с ПЕРЕМЕШАННЫМИ лентами двух потоков: выход каждого
    //     равен его одиночному прогону — общих изменяемых состояний нет.
    //     Мутация: вынести буфер _pending в static → ленты смешиваются, выходы
    //     расходятся с одиночными, тест краснеет.
    [Fact]
    public void TwoInstances_InterleavedChunks_EachOutputEqualsSoloRun()
    {
        var streamA = "data: {\"choices\":[{\"index\":0,\"delta\":{\"reasoning\":\"мысль А\"}}]}\n\ndata: [DONE]\n\n";
        var streamB = "data: {\"choices\":[{\"index\":0,\"delta\":{\"reasoning\":\"мысль Б\"}}]}\n\ndata: [DONE]\n\n";
        var soloA = RunFilter(streamA);
        var soloB = RunFilter(streamB);

        var fa = new OpenAiReasoningChunkFilter();
        var fb = new OpenAiReasoningChunkFilter();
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
        ma.Write(fa.Flush());
        mb.Write(fb.Flush());

        ma.ToArray().Should().Equal(soloA, "фильтр A не видит поток B");
        mb.ToArray().Should().Equal(soloB, "фильтр B не видит поток A");
    }

    // (8) Событие сверх потолка MaxEventBytes (256 КБ): фильтр отравляется — событие
    //     проброшено КАК ЕСТЬ, без пересборки (reasoning_content не добавлен).
    //     Мутация: поднять/снять проверку потолка → гигантское событие пересобралось бы,
    //     тест краснеет.
    [Fact]
    public void EventOverCap_Poisoned_PassedThroughAsIs()
    {
        var pad = new string('x', 300 * 1024);
        var ev = "data: {\"choices\":[{\"index\":0,\"delta\":{\"reasoning\":\"" + pad + "\"}}]}\n\n";
        var f = new OpenAiReasoningChunkFilter();
        var outBytes = f.Feed(Encoding.UTF8.GetBytes(ev));

        outBytes.Length.Should().Be(Encoding.UTF8.GetByteCount(ev),
            "сверх потолка событие проброшено байт в байт");
        Encoding.UTF8.GetString(outBytes).Should().NotContain("reasoning_content",
            "отравленный фильтр не пересобирает событие");
    }

    // (9) Нестрим-фикстура живого движка: message.reasoning → reasoning_content;
    //     остальные поля (content, usage) сохранены.
    //     Мутация: в AddReasoningContent передать childName="delta" и в нестрим-ветке →
    //     message не найден, false, тест краснеет.
    [Fact]
    public void NonStream_Fixture_MessageReasoning_DuplicatedIntoReasoningContent()
    {
        var body = ReadFixtureBytes("chat-completions-reasoning.json");
        var ok = OpenAiReasoningChunkFilter.TryRewriteNonStream(body, out var rewritten);
        ok.Should().BeTrue("в фикстуре есть message.reasoning строкой");

        var obj = JsonNode.Parse(Encoding.UTF8.GetString(rewritten))!.AsObject();
        var message = obj["choices"]![0]!["message"]!.AsObject();
        message["reasoning_content"].Should().NotBeNull();
        message["reasoning_content"]!.GetValue<string>()
            .Should().Be(message["reasoning"]!.GetValue<string>());
        message["content"]!.GetValue<string>().Should().NotBeEmpty("content сохранён");
        obj["usage"]!.AsObject()["total_tokens"]!.GetValue<int>()
            .Should().BeGreaterThan(0, "usage сохранён");
    }

    // (10) Нестрим без reasoning (фикстура named-tool-choice: reasoning: null) →
    //      false, тело уходит как есть.
    //      Мутация: принимать reasoning любого ValueKind (включая null) → true вместо
    //      false, тест краснеет.
    [Fact]
    public void NonStream_NoReasoning_ReturnsFalse()
    {
        var body = ReadFixtureBytes("chat-completions-named-tool-choice.json");
        OpenAiReasoningChunkFilter.TryRewriteNonStream(body, out var rewritten)
            .Should().BeFalse("reasoning: null — не строка, нечего дублировать");
        rewritten.Should().BeEmpty();
    }

    // (11) Нестрим не-JSON → false без исключения.
    //      Мутация: не ловить JsonException → исключение наружу, тест краснеет.
    [Fact]
    public void NonStream_NotJson_ReturnsFalse()
    {
        OpenAiReasoningChunkFilter
            .TryRewriteNonStream(Encoding.UTF8.GetBytes("привет"), out _)
            .Should().BeFalse();
        OpenAiReasoningChunkFilter
            .TryRewriteNonStream(Encoding.UTF8.GetBytes("[]"), out _)
            .Should().BeFalse("массив в корне — не объект ответа");
    }

    // (12) Повторный прогон нестрим-хелпера идемпотентен: после пересборки менять
    //      нечего → false, тело не меняется.
    //      Мутация: перетирать существующий reasoning_content → второй прогон вернул бы
    //      true, тест краснеет.
    [Fact]
    public void NonStream_Idempotent_SecondRunReturnsFalse()
    {
        var body = ReadFixtureBytes("chat-completions-reasoning.json");
        OpenAiReasoningChunkFilter.TryRewriteNonStream(body, out var first).Should().BeTrue();
        OpenAiReasoningChunkFilter.TryRewriteNonStream(first, out _)
            .Should().BeFalse("reasoning_content уже есть — второй прогон ничего не меняет");
    }

    // (13) Нестрим с готовым reasoning_content — не перетирается → false.
    //      Мутация: снять гейт ContainsKey → true и перезапись, тест краснеет.
    [Fact]
    public void NonStream_ExistingReasoningContent_NotOverwritten()
    {
        var body = Encoding.UTF8.GetBytes(
            "{\"choices\":[{\"message\":{\"reasoning\":\"мысль\",\"reasoning_content\":\"оригинал\"}}]}");
        OpenAiReasoningChunkFilter.TryRewriteNonStream(body, out _)
            .Should().BeFalse("готовый reasoning_content не перетирается");
    }
}