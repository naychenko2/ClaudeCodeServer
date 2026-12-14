using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using ClaudeHomeServer.Services.Llm.Gateway;

namespace ClaudeHomeServer.Tests.Services.Harness;

/// <summary>
/// H2B: повторяемость сценарного источника (c1), отклонение чужих адресов StubOnly до
/// ввода-вывода и видимость дублей (c2), атомарность журнала, отклонение поздних кадров
/// закрытого прогона и JournalRace (c3). Порядок везде — по номерам кадров, не по часам.
/// </summary>
public sealed class HarnessFixtureTests
{
    // --- Чтение и нормализация потоков ---

    private static List<(string Event, string Data)> ParseSse(string text) =>
        text.Split("\n\n", StringSplitOptions.RemoveEmptyEntries)
            .Select(block =>
            {
                var lines = block.Split('\n');
                var ev = lines.FirstOrDefault(l => l.StartsWith("event: ", StringComparison.Ordinal))?["event: ".Length..] ?? "";
                var data = lines.FirstOrDefault(l => l.StartsWith("data: ", StringComparison.Ordinal))?["data: ".Length..] ?? "";
                return (ev, data);
            })
            .ToList();

    private static async Task<string> ReadAllAsync(Stream stream)
    {
        using var reader = new StreamReader(stream);
        return await reader.ReadToEndAsync();
    }

    // Ровно N байт: блокируется, пока не придёт столько (образец LlmGatewayEndpointTests).
    private static async Task<string> ReadAtLeastAsync(Stream stream, int bytes)
    {
        var buffer = new byte[bytes];
        var total = 0;
        while (total < bytes)
        {
            var n = await stream.ReadAsync(buffer.AsMemory(total));
            if (n == 0) break;
            total += n;
        }
        return Encoding.UTF8.GetString(buffer, 0, total);
    }

    private static async Task<string?> ReadLineAsync(Stream stream)
    {
        var buffer = new MemoryStream();
        var one = new byte[1];
        while (true)
        {
            var read = await stream.ReadAsync(one.AsMemory());
            if (read == 0) return buffer.Length == 0 ? null : Encoding.UTF8.GetString(buffer.GetBuffer(), 0, (int)buffer.Length);
            if (one[0] == (byte)'\n') return Encoding.UTF8.GetString(buffer.GetBuffer(), 0, (int)buffer.Length);
            buffer.WriteByte(one[0]);
        }
    }

    private static async Task WriteLineAsync(Stream stream, string line)
    {
        await stream.WriteAsync(Encoding.UTF8.GetBytes(line + "\n"));
        await stream.FlushAsync(); // pipe-пишущий стрим без Flush до читателя не доходит
    }

    // Нормализованный кадр: номер (порядок слепка, не часы), event, data.
    private static string Normalise(IReadOnlyList<(string Event, string Data)> frames) =>
        string.Join("\n", frames.Select((f, i) => $"{i}|{f.Event}|{f.Data}"));

    private static async Task WaitUntilAsync(Func<bool> condition, int timeoutMs = 5000)
    {
        var sw = Stopwatch.StartNew();
        while (!condition() && sw.ElapsedMilliseconds < timeoutMs) await Task.Delay(10);
        condition().Should().BeTrue($"условие должно наступить в пределах {timeoutMs} мс");
    }

    private static string CallJson(int id, string tool) =>
        JsonSerializer.Serialize(new { jsonrpc = "2.0", id, method = "tools/call", @params = new { name = tool, arguments = new { } } });

    private static byte[] Enc(HarnessRoutes routes, string scenario, int frame) =>
        StubModelUpstream.EncodeFrame(routes.Scenarios[scenario].Frames[frame]);

    private static async Task<string> ReadModelScenarioAsync(HarnessFixture f, IssuedTurnToken token,
        string run, string scenario)
    {
        var resp = await f.SendModelAsync(token, run, scenario);
        resp.StatusCode.Should().Be(System.Net.HttpStatusCode.OK);
        await using var stream = await resp.Content.ReadAsStreamAsync();
        return Normalise(ParseSse(await ReadAllAsync(stream)));
    }

    // --- Набор сценариев (c1): один и тот же набор на маршрут, детерминированный порядок ---

    private static async Task<(List<string> Results, CounterSnapshot Counters)> RunSuiteAsync(
        HarnessFixture f, string routeKey, string run)
    {
        var results = new List<string>();
        var token = f.StartTurn(routeKey);

        results.Add(await ReadModelScenarioAsync(f, token, run, "success"));
        results.Add(await ReadModelScenarioAsync(f, token, run, "parallel-tools"));

        // Параллельные инструменты: два вызова MCP одновременно, ответы сверяются по id.
        var mcps = await Task.WhenAll(
            f.SendMcpAsync(token, run, "tasks", CallJson(10, "tasks_list")),
            f.SendMcpAsync(token, run, "tasks", CallJson(11, "tasks_create")));
        results.Add("mcp:" + await mcps[0].Content.ReadAsStringAsync() + "|" + await mcps[1].Content.ReadAsStringAsync());

        results.Add(await ReadModelScenarioAsync(f, token, run, "unknown-usage"));

        var error = await f.SendModelAsync(token, run, "error");
        results.Add($"error:{(int)error.StatusCode}:{await error.Content.ReadAsStringAsync()}");

        results.Add(await ReadModelScenarioAsync(f, token, run, "interrupt"));

        // Задержка и частичные кадры: барьер Hold отпускается тестом — поток детерминирован.
        var slow = await f.SendModelAsync(token, run, "slow");
        f.Barriers.Hold.SetResult();
        await using (var slowStream = await slow.Content.ReadAsStreamAsync())
            results.Add("slow:" + Normalise(ParseSse(await ReadAllAsync(slowStream))));

        var partial = await f.SendModelAsync(token, run, "partial");
        await using (var partialStream = await partial.Content.ReadAsStreamAsync())
            results.Add("partial:" + Normalise(ParseSse(await ReadAllAsync(partialStream))));

        return (results, f.Counters.Snapshot());
    }

    [Theory]
    [InlineData("qwen")]
    [InlineData("heretic")]
    [InlineData("opencode-go")]
    public async Task Маршрут_ДваПрогна_ОдинаковыеНормализованныеКадрыИССчётчиками(string routeKey)
    {
        // c1: два НЕЗАВИСИМЫХ прогона каждого маршрута (две фикстуры, два набора сторов)
        // дают одинаковые нормализованные кадры и одинаковые счётчики действий.
        List<string> run1, run2;
        CounterSnapshot counters1, counters2;
        await using (var f1 = new HarnessFixture())
        {
            (run1, counters1) = await RunSuiteAsync(f1, routeKey, "run-progona");
        }
        await using (var f2 = new HarnessFixture())
        {
            (run2, counters2) = await RunSuiteAsync(f2, routeKey, "run-progona");
        }

        run2.Should().Equal(run1, $"кадры маршрута «{routeKey}» воспроизводимы от прогона к прогону");
        counters2.Should().Be(counters1, $"счётчики маршрута «{routeKey}» воспроизводимы от прогона к прогону");
    }

    [Fact]
    public async Task НаборСценариев_ПокрываетОбязательныеВиды()
    {
        await using var f = new HarnessFixture();
        // c1: в фикстурах есть успех, ошибка, обрыв, задержка, параллельные инструменты и неизвестное usage.
        var kinds = f.Routes.Scenarios.Values.Select(s => s.Kind).ToHashSet(StringComparer.Ordinal);
        kinds.Should().Contain(HarnessRoutes.RequiredKinds);
        // Сценарии конечны: каждый не-error сценарий имеет непустой набор кадров.
        foreach (var s in f.Routes.Scenarios.Values.Where(s => s.Kind != "error"))
            s.Frames.Count.Should().BeGreaterThan(0, $"сценарий «{s.Name}»");
    }

    [Fact]
    public async Task Успех_КадрыДоходятДоКлиента_ЖурналСобытияПоИд()
    {
        await using var f = new HarnessFixture();
        var token = f.StartTurn("qwen");
        var key = new HarnessJournalKey("run-success", "owner-1", token.Grant.TurnId, "req-1");

        var resp = await f.SendModelAsync(token, "run-success", "success");
        await using var stream = await resp.Content.ReadAsStreamAsync();
        var frames = ParseSse(await ReadAllAsync(stream));

        frames.Select(fr => fr.Event).Should().Equal(
            "message_start", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop");
        var journal = f.Journal.Of(key);
        journal.Select(e => e.Kind).Should().Equal("request", "frame", "frame", "frame", "frame", "frame", "frame", "complete");
        journal.Should().OnlyContain(e => e.Id == "req-1", "события — по ID запроса");
        journal.Select(e => e.Frame).Should().BeInAscendingOrder("порядок — номер кадра");
        var counters = f.Counters.Snapshot();
        counters.Requests.Should().Be(1);
        counters.Frames.Should().Be(6);
        counters.UsageInputTokens.Should().Be(10);
        counters.UsageOutputTokens.Should().Be(5, "итог — из message_delta");
        counters.UsageUnknown.Should().BeFalse();
    }

    [Fact]
    public async Task НеизвестноеUsage_НеНоль()
    {
        await using var f = new HarnessFixture();
        var token = f.StartTurn("qwen");

        await ReadModelScenarioAsync(f, token, "run-u", "unknown-usage");

        var counters = f.Counters.Snapshot();
        // Матрица §5 п.12: недоступное значение не считается нулём.
        counters.UsageInputTokens.Should().BeNull("usage пришёл пустым");
        counters.UsageOutputTokens.Should().BeNull("usage пришёл пустым");
        counters.UsageUnknown.Should().BeTrue();
    }

    [Fact]
    public async Task Отказ_СценарийОшибки_529_ЖурналErrorПоИд()
    {
        await using var f = new HarnessFixture();
        var token = f.StartTurn("qwen");
        var key = new HarnessJournalKey("run-error", "owner-1", token.Grant.TurnId, "req-1");

        var resp = await f.SendModelAsync(token, "run-error", "error");

        resp.StatusCode.Should().Be((System.Net.HttpStatusCode)529);
        (await resp.Content.ReadAsStringAsync()).Should().Contain("overloaded_error");
        var entry = f.Journal.Of(key).Should().ContainSingle(e => e.Kind == "error").Subject;
        entry.Id.Should().Be("req-1");
        entry.Detail.Should().Contain("529");
        f.Counters.Snapshot().Errors.Should().Be(1);
    }

    [Fact]
    public async Task Отказ_РучнойБарьер_СледующийЗапросПолучаетОтказ()
    {
        await using var f = new HarnessFixture();
        var token = f.StartTurn("qwen");
        var key = new HarnessJournalKey("run-reject", "owner-1", token.Grant.TurnId, "req-1");

        f.Upstream.RejectWith = (503, "ручной барьер отказа");

        var resp = await f.SendModelAsync(token, "run-reject", "success");

        resp.StatusCode.Should().Be(System.Net.HttpStatusCode.ServiceUnavailable);
        (await resp.Content.ReadAsStringAsync()).Should().Be("ручной барьер отказа");
        f.Journal.Of(key).Should().ContainSingle(e => e.Kind == "error" && e.Detail.Contains("барьера"));
        // Счётчик кадров не растёт: отказ не сыпет кадрами.
        f.Counters.Snapshot().Frames.Should().Be(0);
    }

    [Fact]
    public async Task Обрыв_СценарийОбрыв_ПотокОборванБезФинала_ЖурналInterrupt()
    {
        await using var f = new HarnessFixture();
        var token = f.StartTurn("qwen");
        var key = new HarnessJournalKey("run-int", "owner-1", token.Grant.TurnId, "req-1");

        var resp = await f.SendModelAsync(token, "run-int", "interrupt");
        await using var stream = await resp.Content.ReadAsStreamAsync();
        var frames = ParseSse(await ReadAllAsync(stream));

        frames.Should().HaveCount(3, "обрыв после трёх кадров");
        frames.Should().NotContain(fr => fr.Event == "message_stop", "финала без message_stop не будет");
        f.Journal.Of(key).Should().ContainSingle(e => e.Kind == "interrupt");
        f.Counters.Snapshot().Aborts.Should().Be(1);
    }

    [Fact]
    public async Task Задержка_БарьерHold_СледующийКадрНеРаньшеСигнала()
    {
        await using var f = new HarnessFixture();
        var token = f.StartTurn("qwen");

        var resp = await f.SendModelAsync(token, "run-slow", "slow");
        await using var stream = await resp.Content.ReadAsStreamAsync();

        // Первый кадр доходит, второй — только по сигналу барьера. Застой доказан счётчиком:
        // недоведённый до конца кадр кадром не считается (проба-чтение тут спорила бы за байты).
        var first = Enc(f.Routes, "slow", 0);
        (await ReadAtLeastAsync(stream, first.Length)).Should().Be(Encoding.UTF8.GetString(first));
        f.Counters.Snapshot().Frames.Should().Be(1, "без сигнала барьера второй кадр не записан");

        f.Barriers.Hold.SetResult();
        var rest = await ReadAllAsync(stream);
        ParseSse(Encoding.UTF8.GetString(first) + rest).Should().HaveCount(4);
        // Поток завершён штатно — барьер отпущен, сценарий доиграл.
        f.Journal.Of(new HarnessJournalKey("run-slow", "owner-1", token.Grant.TurnId, "req-1"))
            .Should().ContainSingle(e => e.Kind == "complete");
    }

    [Fact]
    public async Task ЧастичныеКадры_КадрРазорванМеждуЗаписями_СклейкаРавнаЦелому()
    {
        await using var f = new HarnessFixture();
        var token = f.StartTurn("qwen");

        var resp = await f.SendModelAsync(token, "run-partial", "partial");
        await using var stream = await resp.Content.ReadAsStreamAsync();

        // До барьера доходит: целые кадры 0–1 и ПЕРВАЯ половина кадра 2.
        var frame2 = Enc(f.Routes, "partial", 2);
        var prefix = Encoding.UTF8.GetString(Enc(f.Routes, "partial", 0))
            + Encoding.UTF8.GetString(Enc(f.Routes, "partial", 1))
            + Encoding.UTF8.GetString(frame2, 0, frame2.Length / 2);
        (await ReadAtLeastAsync(stream, Encoding.UTF8.GetByteCount(prefix)))
            .Should().Be(prefix, "кадр разрезан посреди события — это не готовый SSE-блок");
        // Застой на второй половине — по счётчику: разорванный кадр кадром не считается.
        f.Counters.Snapshot().Frames.Should().Be(2);

        f.Barriers.Hold.SetResult();
        var all = prefix + await ReadAllAsync(stream);
        Normalise(ParseSse(all)).Should().Be(
            await ReadModelScenarioAsync(f, f.StartTurn("qwen"), "run-partial-ref", "success"),
            "склейка частичных кадров равна цельному сценарию");
    }

    [Fact]
    public async Task ОбрывБарьером_AbortNow_ЖурналAbort_ПотокЗакрытБезЗависания()
    {
        await using var f = new HarnessFixture();
        var token = f.StartTurn("qwen");
        var key = new HarnessJournalKey("run-abort", "owner-1", token.Grant.TurnId, "req-1");

        var resp = await f.SendModelAsync(token, "run-abort", "slow");
        await using var stream = await resp.Content.ReadAsStreamAsync();
        var first = Enc(f.Routes, "slow", 0);
        await ReadAtLeastAsync(stream, first.Length);

        f.Barriers.AbortNow(); // ручной барьер обрыва

        await WaitUntilAsync(() => f.Journal.Of(key).Any(e => e.Kind == "abort"));
        f.Counters.Snapshot().Aborts.Should().Be(1);
        // Клиентский поток при обрыве закрывается — не висит.
        var rest = await ReadAtLeastAsync(stream, 1).WaitAsync(TimeSpan.FromSeconds(5));
        rest.Should().BeEmpty("обрыв закрывает поток без хвоста");
    }

    // Тайм-аут харнесса: барьер не отпущен — следующий кадр не приходит, клиент берёт
    // тайм-аут; по тайм-ауту прогон рвётся барьером фикстуры (AbortNow) — в журнале
    // «abort». Отмена клиентского CancellationToken в TestServer до серверного RequestAborted
    // не доводится, поэтому обрыв здесь — через собственный барьер фикстуры, детерминированно.
    [Fact]
    public async Task Таймаут_БарьерНеОтпущен_КлиентБерётТаймаут_ПотомОбрывБарьером()
    {
        await using var f = new HarnessFixture();
        var token = f.StartTurn("qwen");
        var key = new HarnessJournalKey("run-timeout", "owner-1", token.Grant.TurnId, "req-1");

        var resp = await f.SendModelAsync(token, "run-timeout", "slow");
        await using var stream = await resp.Content.ReadAsStreamAsync();
        await ReadAtLeastAsync(stream, Enc(f.Routes, "slow", 0).Length);

        // Барьер не отпущен — чтение следующего кадра берёт тайм-аут. Задачу чтения
        // переиспользуем: второй читатель того же потока гонялся бы с первым.
        var pending = ReadAtLeastAsync(stream, 1);
        await Assert.ThrowsAsync<TimeoutException>(async () => await pending.WaitAsync(TimeSpan.FromMilliseconds(300)));
        f.Counters.Snapshot().Frames.Should().Be(1, "удержанный кадр кадром не считается");

        // По тайм-ауту прогон рвётся барьером: журнал фиксирует обрыв, поток закрывается.
        f.Barriers.AbortNow();
        await WaitUntilAsync(() => f.Journal.Of(key).Any(e => e.Kind == "abort"));
        f.Counters.Snapshot().Aborts.Should().Be(1);
        (await pending).Should().BeEmpty("обрыв закрывает поток без хвоста");
    }

    [Fact]
    public async Task ПараллельныеИнструменты_ДваВызоваMcp_ДвеПопыткиВЖурнале()
    {
        await using var f = new HarnessFixture();
        var token = f.StartTurn("qwen");
        var run = "run-par";

        // Кадры модели с двумя tool_use — параллельные инструменты.
        await ReadModelScenarioAsync(f, token, run, "parallel-tools");

        // Два вызова MCP одновременно. Номера req-N у параллельных вызовов не упорядочены —
        // сверяем журнал по JSON-RPC id, а не по ключам запроса.
        var mcps = await Task.WhenAll(
            f.SendMcpAsync(token, run, "tasks", CallJson(10, "tasks_list")),
            f.SendMcpAsync(token, run, "tasks", CallJson(11, "tasks_create")));
        mcps[0].StatusCode.Should().Be(System.Net.HttpStatusCode.OK);
        mcps[1].StatusCode.Should().Be(System.Net.HttpStatusCode.OK);

        var journal = f.Journal.Snapshot();
        journal.Where(e => e.Kind == "tool-use").Select(e => e.Id).Should().BeEquivalentTo(["10", "11"]);
        journal.Where(e => e.Kind == "tool-result").Select(e => e.Id).Should().BeEquivalentTo(["10", "11"]);
        journal.Where(e => e.Kind == "tool-use")
            .Select(e => e.Frame).Distinct().Should().HaveCount(2, "у вызовов разные номера кадров");
        var counters = f.Counters.Snapshot();
        counters.ToolCalls.Should().Be(2);
        counters.ToolResults.Should().Be(2);
    }

    [Fact]
    public async Task ДубльСОдинимИд_ДваВызоваДвеПопыткиНеСкрыты()
    {
        await using var f = new HarnessFixture();
        var token = f.StartTurn("qwen");
        var run = "run-dup";

        // Два вызова с ОДИНАКОВЫМ JSON-RPC id — две попытки, дубли не скрываются.
        var r1 = await f.SendMcpAsync(token, run, "tasks", CallJson(7, "tasks_list"));
        var r2 = await f.SendMcpAsync(token, run, "tasks", CallJson(7, "tasks_list"));
        r1.StatusCode.Should().Be(System.Net.HttpStatusCode.OK);
        r2.StatusCode.Should().Be(System.Net.HttpStatusCode.OK);

        var uses = f.Journal.Snapshot().Where(e => e.Kind == "tool-use" && e.Id == "7").ToList();
        uses.Should().HaveCount(2, "два вызова с одним ID — две попытки, не одна");
        uses.Select(e => e.Frame).Distinct().Should().HaveCount(2, "у попыток разные номера кадров");
        f.Counters.Snapshot().ToolCalls.Should().Be(2);
    }

    [Fact]
    public async Task НеизвестныйСерверЧерезШлюз_404_БезОбращенийКЗаглушке()
    {
        await using var f = new HarnessFixture();
        var token = f.StartTurn("qwen");

        var resp = await f.SendMcpAsync(token, "run-unknown", "evil", CallJson(1, "x"));

        resp.StatusCode.Should().Be(System.Net.HttpStatusCode.NotFound, "fail-closed шлюза, без похода в бэкенд");
        f.Counters.Snapshot().IoAttempts.Should().Be(0);
        f.Counters.Snapshot().BodyReads.Should().Be(0);
    }

    [Fact]
    public async Task StubOnly_ПутьМодели_ЧужойАдресОтклонёнДоВводаВывода()
    {
        await using var f = new HarnessFixture();
        // Маршрут-приманка указывает на «боевой» адрес: запрос уходит через настоящий шлюз LLM.
        var token = f.StartModel("rogue-m1");

        var resp = await f.SendModelAsync(token, "run-rogue", "success");

        resp.StatusCode.Should().Be(System.Net.HttpStatusCode.BadGateway);
        var text = await resp.Content.ReadAsStringAsync();
        text.Should().Contain("StubOnly").And.Contain("api.anthropic.com", "отказ читаем: назван чужой адрес");
        var counters = f.Counters.Snapshot();
        counters.IoAttempts.Should().Be(0, "чужой адрес отклонён ДО ввода-вывода");
        counters.BodyReads.Should().Be(0);
        counters.Rejections.Should().Be(1);
        var key = new HarnessJournalKey("run-rogue", "owner-1", token.Grant.TurnId, "req-1");
        var reject = f.Journal.Of(key).Should().ContainSingle(e => e.Kind == "reject").Subject;
        reject.Detail.Should().Contain("чужой адрес").And.NotContain("api.anthropic.com",
            "в журнал идёт категория, не адрес (§3 заметки «ХАРН — аудит исходящих соединений»");
        reject.Source.Should().Be(HarnessSource.Gateway);
        reject.Outcome.Should().Be(HarnessOutcome.Rejected, "попытка отделена от успеха");
        reject.Transport.Should().Be(HarnessTransport.Dns, "проверка адреса — синтетический DNS-этап");
    }

    [Fact]
    public async Task StubOnly_ПутьMcpHttp_ЧужойАдресИСерверОтклоненыДоВводаВывода()
    {
        await using var f = new HarnessFixture();
        // SendAsync обработчика protected — гоняем через HttpClient поверх заглушки.
        using var handler = new HttpClient(f.Mcp.CreateHandler());

        var ex = await Assert.ThrowsAsync<HarnessAddressRejectedException>(() =>
            handler.SendAsync(new HttpRequestMessage(HttpMethod.Post, "http://evil.test/mcp/tasks/chat-1")));
        ex.Message.Should().Contain("StubOnly").And.Contain("evil.test");

        ex = await Assert.ThrowsAsync<HarnessAddressRejectedException>(() =>
            handler.SendAsync(new HttpRequestMessage(HttpMethod.Post, "http://mcp.test/mcp/evil/chat-1")));
        ex.Message.Should().Contain("evil", "неизвестный адрес сервера отклонён").And.Contain("до ввода-вывода");

        var counters = f.Counters.Snapshot();
        counters.IoAttempts.Should().Be(0);
        counters.BodyReads.Should().Be(0);
        counters.Rejections.Should().Be(2);
    }

    [Fact]
    public async Task StubOnly_ПутьStdio_ЧужойПутьОтклонёнДоСозданияСтримов()
    {
        await using var f = new HarnessFixture();
        var key = new HarnessJournalKey("run-stdio", "owner-1", "turn-1", "req-1");

        var ex = Assert.Throws<HarnessAddressRejectedException>(
            () => f.Stdio.Connect("file:///prod/mcp-server", key));

        ex.Message.Should().Contain("StubOnly").And.Contain("file:///prod/mcp-server").And.Contain("до ввода-вывода");
        f.Stdio.Connections.Should().Be(0, "соединение не создано");
        f.Counters.Snapshot().Rejections.Should().Be(1);
        f.Journal.Of(key).Should().ContainSingle(e => e.Kind == "reject");
        // Штатный путь работает.
        await using var conn = f.Stdio.Connect("stub://mcp/tasks", key);
        f.Stdio.Connections.Should().Be(1);
    }

    [Fact]
    public async Task Stdio_InitializeИДубльВызова_ЖурналПоИд()
    {
        await using var f = new HarnessFixture();
        var key = new HarnessJournalKey("run-stdio", "owner-1", "turn-1", "req-1");
        await using var conn = f.Stdio.Connect("stub://mcp/tasks", key);

        await WriteLineAsync(conn.ToStub, """{"jsonrpc":"2.0","id":1,"method":"initialize"}""");
        var init = JsonNode.Parse((await ReadLineAsync(conn.FromStub))!)!;
        init["result"]!["serverInfo"]!["name"]!.GetValue<string>().Should().Be("stub-tasks");

        await WriteLineAsync(conn.ToStub, CallJson(5, "tasks_list"));
        var r5 = JsonNode.Parse((await ReadLineAsync(conn.FromStub))!)!;
        r5["result"]!["content"]![0]!["text"]!.GetValue<string>().Should().Be("заглушка: задач нет");

        // Дубль с тем же id — вторая попытка видна.
        await WriteLineAsync(conn.ToStub, CallJson(5, "tasks_list"));
        JsonNode.Parse((await ReadLineAsync(conn.FromStub))!)!.AsObject().Should().ContainKey("result");

        var uses = f.Journal.Of(key).Where(e => e.Kind == "tool-use").ToList();
        uses.Select(e => e.Id).Should().Equal("5", "5");
        uses.Should().OnlyContain(e => e.Source == HarnessSource.Mcp
            && e.Outcome == HarnessOutcome.Attempt && e.Transport == HarnessTransport.Stdio,
            "источник и транспорт stdio-вызова различимы в журнале");
        f.Journal.Of(key).Where(e => e.Kind == "tool-result").Should().OnlyContain(
            e => e.Outcome == HarnessOutcome.Success, "результат — успех, попытка — attempt");
        f.Counters.Snapshot().StdioCalls.Should().Be(2);
    }

    [Fact]
    public async Task ЖурналАтомарностьПоКлючу_ПараллельныеДописи_НомерыКадровСплошные()
    {
        await using var f = new HarnessFixture();
        var keys = new[]
        {
            new HarnessJournalKey("run-atom", "owner-1", "turn-1", "req-a"),
            new HarnessJournalKey("run-atom", "owner-1", "turn-2", "req-b"),
            new HarnessJournalKey("run-atom", "owner-2", "turn-1", "req-c"),
            new HarnessJournalKey("run-atom", "owner-2", "turn-2", "req-d"),
        };

        await Task.WhenAll(Enumerable.Range(0, 8).SelectMany(worker => keys.Select((key, ki) => Task.Run(() =>
        {
            for (var i = 0; i < 5; i++) f.Journal.Append(key, "frame", key.Request, $"поток {worker} кадр {i}");
        }))));

        var snap = f.Journal.Snapshot();
        snap.Should().HaveCount(8 * keys.Length * 5);
        // Номера кадров — сплошные и по порядку вписывания: порядок задаёт номер, не часы.
        snap.Select(e => e.Frame).Should().Equal(Enumerable.Range(1, snap.Count).Select(i => (long)i));
        foreach (var key in keys)
            f.Journal.Of(key).Should().HaveCount(8 * 5, $"у ключа «{key.Request}» все дописи на месте");
    }

    [Fact]
    public async Task ЗакрытыйПрогон_ПозднийКадр_ОтклонёнЧитаемойОшибкой()
    {
        await using var f = new HarnessFixture();
        var key = new HarnessJournalKey("run-closed", "owner-1", "turn-1", "req-late");
        f.Journal.Begin(key);
        f.Journal.CloseRun("run-closed");

        var ex = Assert.Throws<HarnessJournalClosedException>(
            () => f.Journal.Append(key, "frame", "req-late", "поздний кадр"));

        // Ошибка читаема: прогон, вид кадра, владелец, запрос.
        ex.Message.Should().Contain("run-closed").And.Contain("frame")
            .And.Contain("owner-1").And.Contain("req-late").And.Contain("закрыт");
        // Закрытие отдельного ключа — то же отклонение.
        var key2 = new HarnessJournalKey("run-closed-2", "owner-1", "turn-1", "req-2");
        f.Journal.Begin(key2);
        f.Journal.Close(key2);
        Assert.Throws<HarnessJournalClosedException>(() => f.Journal.Append(key2, "late", "req-2", "x"));
    }

    // c4 (§1,3 заметки «ХАРН — аудит исходящих соединений и работа Qwen Code без входа
    // в Claude»): в журнале только имена полей и категории ID — ноль маркеров секретов,
    // текстов, исходников и персональных данных; попытка отделена от успеха; источник
    // (харнесс/потомок/CCS/шлюз/MCP) и транспорт (dns/tcp/udp/stdio) различимы. Реальную
    // сеть не открываем: весь трафик перехватывается заглушками (ConfigurePrimaryHttpMessageHandler).
    [Fact]
    public async Task ЖурналБезМаркеров_СекретыТекстыИсходникПД_НольМаркеров()
    {
        await using var f = new HarnessFixture();
        var token = f.StartTurn("qwen");
        var run = "run-hygiene";
        var key = new HarnessJournalKey(run, "owner-1", token.Grant.TurnId, "req-1");

        // Маркеры — в короткой форме: «sk-ant-MARKER-SECRET-9f3a» покрывается подстрокой
        // «MARKER-SECRET-9f3a» (и в кадре, и в теле ошибки сценария).
        string[] markers =
        [
            "MARKER-TEXT", "MARKER-SECRET-9f3a", "MARKER-SOURCE",
            "MARKER-PD-77", "MARKER-ARGS-77", "MARKER-REJECT-тело", "тестовый-иванов",
        ];

        // 1. Маркеры в потоке модели: клиент их получает (инъекция состоялась), журнал — нет.
        var resp = await f.SendModelAsync(token, run, "hygiene");
        await using (var stream = await resp.Content.ReadAsStreamAsync())
        {
            var body = await ReadAllAsync(stream);
            body.Should().Contain("MARKER-TEXT").And.Contain("sk-ant-MARKER-SECRET-9f3a")
                .And.Contain("MARKER-SOURCE").And.Contain("MARKER-PD-77")
                .And.Contain("тестовый-иванов", "маркеры дошли до клиента — инъекция была");
        }

        // 2. Маркер в аргументах MCP-вызова: в журнал идёт имя инструмента, не аргументы.
        var callWithArgs = """{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"tasks_create","arguments":{"title":"MARKER-ARGS-77"}}}""";
        (await f.SendMcpAsync(token, run, "tasks", callWithArgs)).StatusCode
            .Should().Be(System.Net.HttpStatusCode.OK);

        // 3. Ручной барьер отказа с маркером в теле: в журнал — статус и категория, не тело.
        f.Upstream.RejectWith = (500, "MARKER-REJECT-тело");
        (await f.SendModelAsync(token, run, "success")).StatusCode
            .Should().Be(System.Net.HttpStatusCode.InternalServerError);
        f.Upstream.RejectWith = null;

        // 4. Сценарий ошибки: тело с маркером до клиента, но не в журнал.
        var error = await f.SendModelAsync(token, run, "error");
        (await error.Content.ReadAsStringAsync()).Should().Contain("MARKER-SECRET-9f3a",
            "клиент получает тело как есть — санитизация относится только к журналу");

        // 5а. Журнал запроса-носителя: кадры — имена событий, без data.
        f.Journal.Of(key).Select(e => e.Kind)
            .Should().Equal("request", "frame", "frame", "frame", "frame", "frame", "frame", "complete");

        // 5. Ноль маркеров во всём журнале — ни в одной записи.
        var journalText = string.Join("\n", f.Journal.Snapshot()
            .Select(e => $"{e.Kind}|{e.Id}|{e.Detail}|{e.Source}|{e.Outcome}|{e.Transport}"));
        foreach (var marker in markers)
            journalText.Should().NotContain(marker, $"маркер «{marker}» не должен попадать в журнал");

        // 6. Синтетический контроль различает попытку и успех, источник и транспорт.
        var snap = f.Journal.Snapshot().Where(e => e.Key.Run == run).ToList();
        snap.Where(e => e.Kind == "request").Should().NotBeEmpty()
            .And.OnlyContain(e => e.Source == HarnessSource.Gateway
                && e.Outcome == HarnessOutcome.Attempt && e.Transport == HarnessTransport.Tcp);
        snap.Where(e => e.Kind == "complete").Should().OnlyContain(e => e.Outcome == HarnessOutcome.Success);
        snap.Where(e => e.Kind == "error").Should().NotBeEmpty()
            .And.OnlyContain(e => e.Outcome == HarnessOutcome.Rejected);
        snap.Where(e => e.Kind == "tool-use").Should().OnlyContain(e =>
            e.Source == HarnessSource.Mcp && e.Transport == HarnessTransport.Tcp
            && e.Outcome == HarnessOutcome.Attempt);

        // 7. Таксономия полна: источники (харнесс/потомок/CCS/шлюз/MCP) и транспорты (dns/tcp/udp/stdio).
        new[] { HarnessSource.Harness, HarnessSource.Offspring, HarnessSource.Ccs,
            HarnessSource.Gateway, HarnessSource.Mcp }.Should().OnlyHaveUniqueItems();
        new[] { HarnessTransport.Dns, HarnessTransport.Tcp, HarnessTransport.Udp,
            HarnessTransport.Stdio }.Should().OnlyHaveUniqueItems();
    }

    [Fact]
    public async Task JournalRace_ДваВладельцаОдинИд_ЗавершениеВОбратномПорядке()
    {
        await using var f = new HarnessFixture();
        const string run = "run-race";
        var keyA = new HarnessJournalKey(run, "owner-1", "turn-1", "req-x");
        var keyB = new HarnessJournalKey(run, "owner-2", "turn-1", "req-x");

        // Два прогона с ОДИНАКОВЫМ ID запроса, но РАЗНЫМИ владельцами.
        f.Journal.Begin(keyA);
        f.Journal.Begin(keyB);

        // Завершение в обратном порядке: сначала owner-2, потом owner-1.
        f.Journal.Append(keyB, "complete", "req-x", "завершение owner-2");
        var frameB = f.Journal.Append(keyB, "finish", "req-x", "финал owner-2");
        f.Journal.Close(keyB);

        // Close второго владельца НЕ имеет права трогать ключ первого: допись проходит.
        var frameA = f.Journal.Append(keyA, "complete", "req-x", "завершение owner-1");
        frameA.Should().BeGreaterThan(frameB, "порядок — номер кадра, а не часы");
        f.Journal.Close(keyA);

        // Поздний кадр закрытого прогона — отклонён, ошибка читаема.
        var ex = Assert.Throws<HarnessJournalClosedException>(
            () => f.Journal.Append(keyA, "late", "req-x", "поздний"));
        ex.Message.Should().Contain("req-x").And.Contain("owner-1").And.Contain(run);

        // Дубли видны как две попытки: обе записаны, ни одна не скрыта.
        f.Journal.Snapshot().Count(e => e.Kind == "attempt" && e.Key.Request == "req-x")
            .Should().Be(2, "два вызова с одним ID — две попытки");
        f.Journal.Of(keyA).Should().ContainSingle(e => e.Kind == "complete" && e.Detail == "завершение owner-1");
        f.Journal.Of(keyB).Should().ContainSingle(e => e.Kind == "complete" && e.Detail == "завершение owner-2");
        f.Journal.AttemptsOf(keyA).Should().Be(1);
        f.Journal.AttemptsOf(keyB).Should().Be(1);
    }
}