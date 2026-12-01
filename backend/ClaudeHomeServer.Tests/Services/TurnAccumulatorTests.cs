using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Sessions;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services;

public class TurnAccumulatorTests : IDisposable
{
    private readonly string _tempDir;
    private readonly ChatHistoryService _histSvc;

    public TurnAccumulatorTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "acc_tests_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempDir);
        _histSvc = new ChatHistoryService(new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(_tempDir, "projects.json")
            }).Build());
    }

    // --- Отметка «Ход остановлен пользователем» ---

    [Fact]
    public void OnUserInterrupted_ВстаётПослеНаписанногоИНеДублируется()
    {
        var acc = new TurnAccumulator([]);
        acc.OnUserMessage("напиши доклад", []);
        acc.OnTextDelta("начало отве");

        acc.OnUserInterrupted().Should().BeTrue();
        acc.OnUserInterrupted().Should().BeFalse("повторный «Стоп» подряд второй отметки не даёт");

        var all = acc.GetAll();
        all.Select(m => m.GetType()).Should().Equal(
            typeof(StoredUserMessage), typeof(StoredTextMessage), typeof(StoredInterruptedMessage));
        ((StoredTextMessage)all[1]).Text.Should().Be("начало отве");
        ((StoredInterruptedMessage)all[2]).Timestamp.Should().BeGreaterThan(0);
    }

    [Fact]
    public async Task OnUserInterrupted_ПереживаетСохранениеИЗагрузку()
    {
        var sessionId = Guid.NewGuid().ToString();
        var acc = new TurnAccumulator([], sessionId);
        acc.OnUserMessage("вопрос", []);
        acc.OnUserInterrupted();
        await acc.SaveSnapshotAsync(_histSvc);

        var loaded = await _histSvc.LoadAsync(sessionId);
        loaded.Should().HaveCount(2);
        loaded[1].Should().BeOfType<StoredInterruptedMessage>()
            .Which.Timestamp.Should().BeGreaterThan(0);
    }

    [Fact]
    public void SetPromptSnapshot_ПривязываетСнимокКСообщениюХода()
    {
        var acc = new TurnAccumulator([]);
        acc.OnUserMessage("почини сборку", []);

        acc.SetPromptSnapshot("1700000000000-abcd");

        acc.GetAll().OfType<StoredUserMessage>().Single()
            .PromptSnapshotId.Should().Be("1700000000000-abcd");
    }

    [Fact]
    public void SetPromptSnapshot_БезСообщенияХода_НеПадает()
    {
        // Продолжение цикла «до готово» идёт без нового сообщения человека: снимок
        // остаётся на диске, но вешать его в ленте не на что
        var acc = new TurnAccumulator([]);

        var act = () => acc.SetPromptSnapshot("1700000000000-abcd");

        act.Should().NotThrow();
    }

    // --- Метрики фаз записи и дельта drain (CP2-00, вердикт a2026082/M5) ---

    // Дельта — ДЕЛЬТЫ, а не накопительные значения: снятие отдаёт прирост с последнего
    // снятия, второй вызов подряд — нули. Сломать вычитание снапшота в TakeWritePhaseDelta —
    // краснеет он (мутационная проверка, вывод — в отчёте задачи).
    [Fact]
    public async Task TakeWritePhaseDelta_ДельтыАНеНакопительные_ВторойВызовНули()
    {
        var acc = new TurnAccumulator([], "cp2-delta-tests");
        await acc.SaveSnapshotAsync(_histSvc);            // save: 1 запись снапшота
        acc.RecordReadLoopMessage(10, toolResult: true);   // tool_result: 1, handling 10, read-loop 10
        acc.RecordReadLoopMessage(5, toolResult: false);   // read-loop 5 без tool_result
        acc.RecordReadLoopMessage(3, toolResult: true);    // tool_result: 2, handling 13, read-loop 18

        var d1 = acc.TakeWritePhaseDelta();
        d1.SaveCount.Should().Be(1);
        d1.SaveMsTotal.Should().BeGreaterThanOrEqualTo(0);
        d1.ToolResultCount.Should().Be(2);
        d1.ToolResultHandlingMsTotal.Should().Be(13);
        d1.ReadLoopBusyMsTotal.Should().Be(18);

        // Второе снятие — нули: same-process ходы получают дельту за ход, а не копились вместе со счётчиками
        var d2 = acc.TakeWritePhaseDelta();
        d2.SaveCount.Should().Be(0);
        d2.ToolResultCount.Should().Be(0);
        d2.ReadLoopBusyMsTotal.Should().Be(0);
    }

    // Read-loop считает ВСЕ сообщения синхронной части, tool_result — отдельно: счётчик
    // toolResultCount и handling засчитывает только сообщения tool_result.
    [Fact]
    public void RecordReadLoopMessage_УчитываетToolResultОтдельно()
    {
        var acc = new TurnAccumulator([]);
        acc.RecordReadLoopMessage(7, toolResult: false);
        acc.RecordReadLoopMessage(9, toolResult: true);

        var d = acc.TakeWritePhaseDelta();
        d.ReadLoopBusyMsTotal.Should().Be(16, "занятость read-loop'а — все сообщения, не только tool_result");
        d.ToolResultCount.Should().Be(1);
        d.ToolResultHandlingMsTotal.Should().Be(9);
    }

    [Fact]
    public void GetAll_EmptyAccumulator_ReturnsEmpty()
    {
        var acc = new TurnAccumulator([]);
        acc.GetAll().Should().BeEmpty();
    }

    [Fact]
    public void GetAll_WithPreloadedHistory_ReturnsHistory()
    {
        var history = new List<StoredMessage> { new StoredTextMessage("old") };
        var acc = new TurnAccumulator(history);
        acc.GetAll().Should().HaveCount(1);
    }

    [Fact]
    public void OnUserMessage_AddsToCurrentTurn()
    {
        var acc = new TurnAccumulator([]);
        acc.OnUserMessage("hello", []);
        var all = acc.GetAll();
        all.Should().HaveCount(1);
        all.OfType<StoredUserMessage>().Single().Text.Should().Be("hello");
    }

    // W6-TIMESTAMP: метка приёма — одна на историю и live-баллон. Явная метка — контракт
    // производственной точки OnAcceptedUserMessage (метка — параметр, а не опция, дефект 2b9a5252);
    // метка момента записи — контракт internal-точки тестов OnUserMessage.
    [Fact]
    public void OnAcceptedUserMessage_ЯвнаяМеткаПриёма_Сохраняется()
    {
        var acc = new TurnAccumulator([]);
        const long pinned = 1_700_000_000_000; // метка из прошлого — не спутаешь с NowMs

        var pinnedMsg = acc.OnAcceptedUserMessage("уточнение", [], pinned);
        pinnedMsg.Timestamp.Should().Be(pinned, "история несёт ту же метку, что ушла в live-баллон");

        var nowBefore = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var fallbackMsg = acc.OnUserMessage("обычное", []);
        var nowAfter = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        fallbackMsg.Timestamp.Should().BeGreaterOrEqualTo(nowBefore, "метка момента записи");
        fallbackMsg.Timestamp.Should().BeLessOrEqualTo(nowAfter);
    }

    [Fact]
    public void OnUserMessage_WithAttachments_StoresAttachments()
    {
        var acc = new TurnAccumulator([]);
        acc.OnUserMessage("text", ["file.txt", "other.cs"]);
        var msg = acc.GetAll().Single() as StoredUserMessage;
        msg!.AttachedPaths.Should().BeEquivalentTo(["file.txt", "other.cs"]);
    }

    [Fact]
    public void OnSessionStarted_AddsSessionStartedMessage()
    {
        var acc = new TurnAccumulator([]);
        acc.OnSessionStarted("claude-3", "auto");
        var started = acc.GetAll().OfType<StoredSessionStartedMessage>().Single();
        started.Model.Should().Be("claude-3");
        started.Mode.Should().Be("auto");
        started.TurnWorktree.Should().BeNull();
    }

    // Пометка автоподмены модели пишется в историю, чтобы после F5/рестарта человек
    // видел, что отвечала не та модель. PreviousModel — модель последнего session_started
    // этого хода (провалившаяся попытка успела его прислать).
    [Fact]
    public void OnModelSwitched_ПишетПометкуВИсторию()
    {
        var acc = new TurnAccumulator([]);
        acc.OnSessionStarted("claude-opus-4-8", "auto");
        acc.OnModelSwitched("deepseek-chat", acc.LastStartedModel(), "rate_limit");

        var all = acc.GetAll();
        all.OfType<StoredModelSwitchedMessage>().Should().ContainSingle()
            .Which.Should().Match<StoredModelSwitchedMessage>(m =>
                m.Model == "deepseek-chat"
                && m.PreviousModel == "claude-opus-4-8"
                && m.Reason == "rate_limit");
    }

    // Подмена гасит промежуточную ошибку провайдера: красной карточки в ленте нет, но
    // сырой текст едет в пометке под «Подробностями» и обязан пережить F5 — значит лежит
    // в истории вместе с самой пометкой.
    [Fact]
    public async Task OnModelSwitched_СДеталями_ПишетИхВИсторию()
    {
        var sessionId = Guid.NewGuid().ToString();
        var acc = new TurnAccumulator([], sessionId);
        acc.OnSessionStarted("claude-opus-4-8", "auto");
        acc.OnModelSwitched("glm-5.2", acc.LastStartedModel(), "provider_error",
            "API Error: 529 Overloaded");
        await acc.OnResultAsync("success", 10, 1, null, null, null, null, _histSvc);

        var loaded = await _histSvc.LoadAsync(sessionId);
        loaded.OfType<StoredModelSwitchedMessage>().Should().ContainSingle()
            .Which.Should().Match<StoredModelSwitchedMessage>(m =>
                m.Model == "glm-5.2"
                && m.PreviousModel == "claude-opus-4-8"
                && m.Reason == "provider_error"
                && m.Details == "API Error: 529 Overloaded");
    }

    // Подмена без погашенной ошибки (ротация по лимиту) — прежнее поведение: деталей нет
    [Fact]
    public void OnModelSwitched_БезДеталей_ПрежнееПоведение()
    {
        var acc = new TurnAccumulator([]);
        acc.OnSessionStarted("claude-opus-4-8", "auto");
        acc.OnModelSwitched("deepseek-chat", acc.LastStartedModel(), "rate_limit");

        acc.GetAll().OfType<StoredModelSwitchedMessage>().Should().ContainSingle()
            .Which.Details.Should().BeNull();
    }

    // Без PreviousModel (в начале чата ещё не было session_started) пилюля не пишется —
    // иначе в истории «Ответила X — была Y», а Y неизвестна
    [Fact]
    public void OnModelSwitched_БезSessionStarted_НеПишетПометку()
    {
        var acc = new TurnAccumulator([]);
        acc.OnModelSwitched("deepseek-chat", acc.LastStartedModel(), "rate_limit");

        acc.GetAll().OfType<StoredModelSwitchedMessage>().Should().BeEmpty();
    }

    // LastStartedModel: обход с хвоста текущего хода вглубь истории — модель
    // предыдущего хода остаётся «последней известной» к моменту подмены в новом
    [Fact]
    public void LastStartedModel_ОбходОтХвостаВглубьИстории()
    {
        var history = new List<StoredMessage>
        {
            new StoredSessionStartedMessage("gpt-4", "auto"),
            new StoredTextMessage("старый ответ"),
        };
        var acc = new TurnAccumulator(history);
        acc.OnSessionStarted("claude-opus-4-8", "auto");

        acc.LastStartedModel().Should().Be("claude-opus-4-8",
            "свежий session_started в текущем ходу — приоритет у него");
    }

    [Fact]
    public void LastStartedModel_НетВТекущемХоду_ИзИстории()
    {
        var history = new List<StoredMessage>
        {
            new StoredSessionStartedMessage("claude-opus-4-8", "auto"),
            new StoredTextMessage("прошлый ответ"),
        };
        var acc = new TurnAccumulator(history);
        // Нового session_started в этом ходу нет

        acc.LastStartedModel().Should().Be("claude-opus-4-8",
            "для подмены в начале нового хода берётся модель прошлого");
    }

    // Признак «ход идёт в чужом дереве» переживает перезагрузку истории — попадает в
    // снимок хода наравне с Model/Mode, а не теряется между сериализацией и десериализацией
    [Fact]
    public void OnSessionStarted_WithWorktree_ПерсистируетПризнак()
    {
        var acc = new TurnAccumulator([]);
        var worktree = new TurnWorktreeInfo("/projects/demo/.claude/worktrees/feature-x", "feature-x");
        acc.OnSessionStarted("claude-3", "auto", worktree);
        var started = acc.GetAll().OfType<StoredSessionStartedMessage>().Single();
        started.TurnWorktree.Should().Be(worktree);
    }

    [Fact]
    public void OnTextDelta_Accumulates_FlushedByOnToolUse()
    {
        var acc = new TurnAccumulator([]);
        acc.OnTextDelta("hello ");
        acc.OnTextDelta("world");
        // буфер ещё не зафиксирован в ход, но виден в снимке как единый текст
        acc.GetAll().Should().ContainSingle()
            .Which.Should().BeOfType<StoredTextMessage>().Which.Text.Should().Be("hello world");

        // OnToolUse триггерит FlushBuffers
        acc.OnToolUse("t1", "bash", new { });
        var all = acc.GetAll();
        all.Should().HaveCount(2);
        all[0].Should().BeOfType<StoredTextMessage>().Which.Text.Should().Be("hello world");
        all[1].Should().BeOfType<StoredToolUseMessage>();
    }

    [Fact]
    public void OnThinkingDelta_Accumulates_FlushedByOnToolUse()
    {
        var acc = new TurnAccumulator([]);
        acc.OnThinkingDelta("I think ");
        acc.OnThinkingDelta("therefore");
        acc.OnToolUse("t1", "read", new { });

        var all = acc.GetAll();
        all[0].Should().BeOfType<StoredThinkingMessage>().Which.Text.Should().Be("I think therefore");
    }

    [Fact]
    public void OnAgentText_AddsRecordWithParent_AndFlushesMainText()
    {
        var acc = new TurnAccumulator([]);
        acc.OnTextDelta("main "); // накапливаемый текст основного агента
        acc.OnAgentText("task1", "реплика сабагента");

        var all = acc.GetAll();
        all.Should().HaveCount(2);
        // буфер разрезан ПЕРЕД текстом сабагента — порядок совпадает с live-лентой
        all[0].Should().BeOfType<StoredTextMessage>()
            .Which.Should().Match<StoredTextMessage>(t => t.Text == "main " && t.ParentToolUseId == null);
        all[1].Should().BeOfType<StoredTextMessage>()
            .Which.Should().Match<StoredTextMessage>(t =>
                t.Text == "реплика сабагента" && t.ParentToolUseId == "task1");
    }

    [Fact]
    public void OnAgentThinking_AddsRecordWithParent()
    {
        var acc = new TurnAccumulator([]);
        acc.OnAgentThinking("task1", "мысль сабагента");
        acc.OnAgentText("task1", "текст после");

        var all = acc.GetAll();
        all.Should().HaveCount(2);
        all[0].Should().BeOfType<StoredThinkingMessage>()
            .Which.Should().Match<StoredThinkingMessage>(t =>
                t.Text == "мысль сабагента" && t.ParentToolUseId == "task1");
        all[1].Should().BeOfType<StoredTextMessage>();
    }

    [Fact]
    public async Task AgentText_SurvivesRoundtripToDisk()
    {
        var sessionId = Guid.NewGuid().ToString();
        var acc = new TurnAccumulator([], sessionId);
        acc.OnToolUse("task1", "Task", new { });
        acc.OnAgentThinking("task1", "думаю");
        acc.OnAgentText("task1", "пишу");
        await acc.OnResultAsync("success", 100, 1, null, null, null, null, _histSvc);

        var loaded = await _histSvc.LoadAsync(sessionId);
        loaded.Should().HaveCount(4);
        loaded[1].Should().BeOfType<StoredThinkingMessage>().Which.ParentToolUseId.Should().Be("task1");
        loaded[2].Should().BeOfType<StoredTextMessage>().Which.ParentToolUseId.Should().Be("task1");
    }

    [Fact]
    public void OnToolResult_UpdatesPendingToolUse()
    {
        var acc = new TurnAccumulator([]);
        acc.OnToolUse("t1", "bash", new { });
        acc.OnToolResult("t1", "output here", false);

        var tool = acc.GetAll().OfType<StoredToolUseMessage>().Single();
        tool.Result.Should().Be("output here");
        tool.IsError.Should().BeFalse();
    }

    [Fact]
    public void OnToolResult_ErrorFlag_SetsIsError()
    {
        var acc = new TurnAccumulator([]);
        acc.OnToolUse("t1", "bash", null);
        acc.OnToolResult("t1", "error message", true);

        var tool = acc.GetAll().OfType<StoredToolUseMessage>().Single();
        tool.IsError.Should().BeTrue();
    }

    // Таймер карточки инструмента: старт и конец живут в истории, иначе после F5 отсчёт
    // начинался бы заново. Ранняя карточка из стрима сдвигается финальным tool_use, а
    // фактический старт (task_started) — ещё дальше, но только пока результата нет
    [Fact]
    public void ToolTiming_СтартСдвигаетсяФинальнымToolUseИTaskStarted_КонецПишетсяРезультатом()
    {
        var acc = new TurnAccumulator([]);
        acc.OnToolUse("t1", "Bash", new { }, startedAt: 1_000);
        acc.OnToolUse("t1", "Bash", new { command = "sleep 20" }, startedAt: 2_000);
        acc.OnToolStarted("t1", 5_000);
        acc.OnToolResult("t1", "ok", false, finishedAt: 25_000);
        acc.OnToolStarted("t1", 30_000); // опоздавший старт после результата не портит длительность

        var tool = acc.GetAll().OfType<StoredToolUseMessage>().Single();
        tool.StartedAt.Should().Be(5_000);
        tool.FinishedAt.Should().Be(25_000);
        tool.Started.Should().BeTrue();
    }

    // Старт MCP-инструмента с прогрессом (run_tests/build/start_stand) приходит из его
    // tools/call мимо пампа CLI: карточка уже в ленте — событие уходит сразу, метка — в историю
    [Fact]
    public void ExternalStart_КарточкаВЛенте_СлатьСразу_МеткаВИстории()
    {
        var acc = new TurnAccumulator([]);
        acc.OnToolUse("t1", "mcp__tests__run_tests", new { }, startedAt: 1_000);
        acc.OnToolAnnounced("t1").Should().BeNull();

        acc.OnExternalToolStarted("t1", 7_000).Should().BeTrue();

        var tool = acc.GetAll().OfType<StoredToolUseMessage>().Single();
        tool.StartedAt.Should().Be(7_000);
        tool.Started.Should().BeTrue();
    }

    // Вызов обогнал и разбор tool_use, и его рассылку: старт ждёт анонса карточки и уходит
    // следом за ней, а запоздавший финальный tool_use фактический старт не перетирает
    [Fact]
    public void ExternalStart_ОбогналКарточку_ЖдётАнонса_ФинальныйToolUseНеПеретирает()
    {
        var acc = new TurnAccumulator([]);
        acc.OnExternalToolStarted("t1", 7_000).Should().BeFalse();
        acc.OnToolUse("t1", "mcp__dev__build", new { }, startedAt: 8_000);
        acc.OnToolUse("t1", "mcp__dev__build", new { target = "x" }, startedAt: 9_000);

        var tool = acc.GetAll().OfType<StoredToolUseMessage>().Single();
        tool.StartedAt.Should().Be(7_000);
        tool.Started.Should().BeTrue();
        acc.OnToolAnnounced("t1").Should().Be(7_000);
        acc.OnToolAnnounced("t1").Should().BeNull(); // отложенный старт уходит один раз
    }

    // Карточка разобрана, но в ленту ещё не ушла: событие сейчас клиент выбросил бы
    [Fact]
    public void ExternalStart_КарточкаНеАнонсирована_ОткладываетсяДоАнонса()
    {
        var acc = new TurnAccumulator([]);
        acc.OnToolUse("t1", "mcp__dev__start_stand", new { }, startedAt: 1_000);

        acc.OnExternalToolStarted("t1", 4_000).Should().BeFalse();
        acc.GetAll().OfType<StoredToolUseMessage>().Single().Started.Should().BeTrue();
        acc.OnToolAnnounced("t1").Should().Be(4_000);
    }

    // Старт после результата — опоздал: ни события, ни правки длительности
    [Fact]
    public void ExternalStart_ПослеРезультата_Игнорируется()
    {
        var acc = new TurnAccumulator([]);
        acc.OnToolUse("t1", "mcp__tests__run_tests", new { }, startedAt: 1_000);
        acc.OnToolAnnounced("t1");
        acc.OnToolResult("t1", "ok", false, finishedAt: 5_000);

        acc.OnExternalToolStarted("t1", 9_000).Should().BeFalse();
        acc.GetAll().OfType<StoredToolUseMessage>().Single().StartedAt.Should().Be(1_000);
        acc.OnToolAnnounced("t1").Should().BeNull();
    }

    // Без фактического старта признака нет: карточка Bash после F5 не покажет «идёт»,
    // пока длится ожидание разрешения
    [Fact]
    public void ToolTiming_БезTaskStarted_ПризнакаСтартаНет()
    {
        var acc = new TurnAccumulator([]);
        acc.OnToolUse("t1", "Bash", new { }, startedAt: 1_000);

        acc.GetAll().OfType<StoredToolUseMessage>().Single().Started.Should().BeNull();
    }

    [Fact]
    public async Task ToolTiming_ПереживаетСохранениеИстории()
    {
        var sessionId = Guid.NewGuid().ToString();
        var acc = new TurnAccumulator([], sessionId);
        acc.OnToolUse("t1", "Bash", new { }, startedAt: 1_000);
        acc.OnToolResult("t1", "ok", false, finishedAt: 16_000);
        await acc.OnResultAsync("success", 100, 1, null, null, null, null, _histSvc);

        var tool = (await _histSvc.LoadAsync(sessionId)).OfType<StoredToolUseMessage>().Single();
        tool.StartedAt.Should().Be(1_000);
        tool.FinishedAt.Should().Be(16_000);
    }

    // Этапы и итог run_tests живут в истории вызова: строка этапов и «174 из 177 · упало 3»
    // на закрытой карточке переживают F5 (сохранение и загрузка с диска)
    [Fact]
    public async Task ToolStages_ЭтапыИИтог_ПереживаютСохранениеИстории()
    {
        var sessionId = Guid.NewGuid().ToString();
        var acc = new TurnAccumulator([], sessionId);
        acc.OnToolUse("t1", "mcp__tests__run_tests", new { }, startedAt: 1_000);
        acc.OnToolStages("t1", [new ToolStage("build", "сборка", 1_000)], null).Should().BeTrue();
        acc.OnToolStages("t1",
        [
            new ToolStage("build", "сборка", 1_000, 103_000),
            new ToolStage("running", "тесты", 103_000, 135_000),
        ], new ToolRunTotals(174, 3, 177));
        acc.OnToolResult("t1", "итог", false, finishedAt: 135_500);
        await acc.OnResultAsync("success", 100, 1, null, null, null, null, _histSvc);

        var tool = (await _histSvc.LoadAsync(sessionId)).OfType<StoredToolUseMessage>().Single();
        tool.Stages.Should().Equal(
            new ToolStage("build", "сборка", 1_000, 103_000),
            new ToolStage("running", "тесты", 103_000, 135_000));
        tool.Totals.Should().Be(new ToolRunTotals(174, 3, 177));
    }

    // Живые снимки уходят fire-and-forget и могут опоздать: снимок без итога после итогового
    // не стирает ни счётчики, ни закрытые этапы. Без этапов поля в истории нет вовсе
    [Fact]
    public void ToolStages_ОпоздавшийСнимокБезИтога_НеПеретираетИтог()
    {
        var acc = new TurnAccumulator([]);
        acc.OnToolUse("t1", "mcp__tests__run_tests", new { });
        acc.OnToolUse("t2", "Bash", new { });
        var final = new ToolStage("running", "тесты", 1_000, 5_000);
        acc.OnToolStages("t1", [final], new ToolRunTotals(5, 0, 5));
        acc.OnToolStages("t1", [new ToolStage("running", "тесты", 1_000)], null);

        var tools = acc.GetAll().OfType<StoredToolUseMessage>().ToList();
        tools[0].Stages.Should().Equal(final);
        tools[0].Totals.Should().Be(new ToolRunTotals(5, 0, 5));
        tools[1].Stages.Should().BeNull();
        acc.OnToolStages("нет-такого", [final], null).Should().BeFalse();
    }

    // Прогон оборван на сборке: итога нет, но последний этап закрыт неудачей — снимок
    // финальный. Опоздавший живой снимок (этап ещё открыт) не возвращает «✓ сборка»
    [Fact]
    public void ToolStages_ОпоздавшийЖивойСнимок_НеПеретираетФиналБезИтога()
    {
        var acc = new TurnAccumulator([]);
        acc.OnToolUse("t1", "mcp__tests__run_tests", new { });
        var failed = new ToolStage("build", "сборка", 1_000, 70_000, Failed: true);
        acc.OnToolStages("t1", [failed], null);
        acc.OnToolStages("t1", [new ToolStage("build", "сборка", 1_000)], null);

        acc.GetAll().OfType<StoredToolUseMessage>().Single().Stages.Should().Equal(failed);
    }

    // Регресс QA (F5 посреди выполнения): у идущего инструмента в истории лежало
    // "result": null, и лента принимала null за результат — «готово» без времени.
    // Незавершённый вызов пишется в историю вовсе без поля result и без пустого конца
    [Fact]
    public async Task ToolTiming_ИдущийИнструмент_ВИсторииНетNullПолейResultИFinishedAt()
    {
        var sessionId = Guid.NewGuid().ToString();
        var acc = new TurnAccumulator([], sessionId);
        acc.OnToolUse("t1", "Bash", new { command = "sleep 20" }, startedAt: 1_000);
        await acc.SaveSnapshotAsync(_histSvc);

        var file = Directory.GetFiles(_tempDir, "history.json", SearchOption.AllDirectories).Single();
        var json = await File.ReadAllTextAsync(file);
        json.Should().Contain("\"startedAt\":1000");
        json.Should().NotContain("\"result\"");
        json.Should().NotContain("\"finishedAt\"");

        var tool = (await _histSvc.LoadAsync(sessionId)).OfType<StoredToolUseMessage>().Single();
        tool.Result.Should().BeNull();
        tool.StartedAt.Should().Be(1_000);
    }

    [Fact]
    public void OnFileChanged_AddsFileChangedMessage()
    {
        var acc = new TurnAccumulator([]);
        acc.OnFileChanged("src/file.cs", 10, 3);

        var changed = acc.GetAll().OfType<StoredFileChangedMessage>().Single();
        changed.Path.Should().Be("src/file.cs");
        changed.Added.Should().Be(10);
        changed.Removed.Should().Be(3);
    }

    [Fact]
    public void OnFileChanged_ПовторнаяПравкаТогоЖеФайла_СуммируетДельтуОднойСтрокой()
    {
        var acc = new TurnAccumulator([]);
        acc.OnFileChanged("src/file.cs", 10, 3);
        acc.OnFileChanged("src/other.cs", 1, 0);
        acc.OnFileChanged("src/file.cs", 5, 2);

        var all = acc.GetAll().OfType<StoredFileChangedMessage>().ToList();
        all.Should().HaveCount(2); // file.cs схлопнут в одну строку
        var file = all.Single(m => m.Path == "src/file.cs");
        file.Added.Should().Be(15);
        file.Removed.Should().Be(5);
    }

    [Fact]
    public void OnFileChanged_External_СохраняетПометку()
    {
        var acc = new TurnAccumulator([]);
        acc.OnFileChanged("src/file.cs", 10, 3, external: true);

        var changed = acc.GetAll().OfType<StoredFileChangedMessage>().Single();
        changed.External.Should().BeTrue();
    }

    [Fact]
    public void OnFileChanged_ОдинВкладОтМодели_СнимаетExternalСоВсейСтроки()
    {
        var acc = new TurnAccumulator([]);
        acc.OnFileChanged("src/file.cs", 10, 3, external: true);
        acc.OnFileChanged("src/file.cs", 5, 2, external: false);

        var changed = acc.GetAll().OfType<StoredFileChangedMessage>().Single();
        changed.External.Should().BeFalse();
    }

    // Правка ИЗВНЕ прилетает асинхронно и застаёт ход посреди поста. Разрезать им ответ
    // нельзя: живая лента такую строку кладёт ПОД пост (chatReducer.openBlockIndex), и
    // история обязана повторить тот же порядок — иначе после перезагрузки цельный на
    // экране ответ распадался бы на два пузыря со строкой посередине.
    [Fact]
    public void OnFileChanged_External_ПосредиПоста_НеРежетТекстИВстаётПодНим()
    {
        var acc = new TurnAccumulator([]);
        acc.OnTextDelta("начало ");
        acc.OnFileChanged("src/other.cs", 4, 1, external: true);
        acc.OnTextDelta("и конец");
        acc.OnToolUse("t1", "Bash", null);

        var all = acc.GetAll();
        all.OfType<StoredTextMessage>().Single().Text.Should().Be("начало и конец");
        all.Select(m => m.GetType().Name).Should().Equal(
            nameof(StoredTextMessage), nameof(StoredFileChangedMessage), nameof(StoredToolUseMessage));
    }

    // Придержанная строка обязана быть видна и в снимке посреди хода: он же ложится в
    // history.json и переживает рестарт сервера — иначе правка потерялась бы совсем
    [Fact]
    public void OnFileChanged_External_ПосредиПоста_ВидноВСнимкеДоКонцаХода()
    {
        var acc = new TurnAccumulator([]);
        acc.OnTextDelta("пишу ответ");
        acc.OnFileChanged("src/other.cs", 4, 1, external: true);

        acc.GetAll().Select(m => m.GetType().Name).Should().Equal(
            nameof(StoredTextMessage), nameof(StoredFileChangedMessage));
    }

    // Правка самого хода закрывает пост как и раньше: она следует за своим tool_use,
    // где текст и так уже разрезан — трогать это поведение фикс не должен
    [Fact]
    public void OnFileChanged_СвояПравка_ПоПрежнемуРазрезаетПост()
    {
        var acc = new TurnAccumulator([]);
        acc.OnTextDelta("начало ");
        acc.OnFileChanged("src/file.cs", 4, 1);
        acc.OnTextDelta("и конец");
        acc.OnToolUse("t1", "Bash", null);

        acc.GetAll().Select(m => m.GetType().Name).Should().Equal(
            nameof(StoredTextMessage), nameof(StoredFileChangedMessage), nameof(StoredTextMessage),
            nameof(StoredToolUseMessage));
    }

    // Модель хода приходит только с result, а посты к тому моменту уже созданы —
    // проверяем, что она проставляется им задним числом (подпись модели у поста)
    [Fact]
    public async Task OnResultAsync_BackfillsModelToTurnTexts()
    {
        var acc = new TurnAccumulator([]);
        acc.OnTextDelta("ответ");
        await acc.OnResultAsync("success", 100, 1, null, null, null, null, _histSvc, usageModel: "claude-opus-4-8");

        acc.GetAll().OfType<StoredTextMessage>().Single().Model.Should().Be("claude-opus-4-8");
    }

    // Текст сабагента мог идти другой моделью, чем главная модель хода — UsageModel
    // про него ничего не говорит, поэтому его помечать нельзя
    [Fact]
    public async Task OnResultAsync_DoesNotBackfillModelToSubagentText()
    {
        var acc = new TurnAccumulator([]);
        acc.OnToolUse("task1", "Task", new { });
        acc.OnAgentText("task1", "текст сабагента");
        await acc.OnResultAsync("success", 100, 1, null, null, null, null, _histSvc, usageModel: "claude-opus-4-8");

        acc.GetAll().OfType<StoredTextMessage>()
            .Single(m => m.ParentToolUseId == "task1").Model.Should().BeNull();
    }

    // Модель предыдущего хода не должна перебиваться моделью следующего: посты,
    // уже помеченные, второй backfill не трогает
    [Fact]
    public async Task OnResultAsync_KeepsModelOfEarlierTurn()
    {
        var sessionId = Guid.NewGuid().ToString();
        var acc = new TurnAccumulator([], sessionId);
        acc.OnTextDelta("первый ход");
        await acc.OnResultAsync("success", 100, 1, null, null, null, null, _histSvc, usageModel: "claude-haiku-4-5");
        acc.OnTextDelta("второй ход");
        await acc.OnResultAsync("success", 100, 1, null, null, null, null, _histSvc, usageModel: "claude-opus-4-8");

        var texts = (await _histSvc.LoadAsync(sessionId)).OfType<StoredTextMessage>().ToList();
        texts.Should().HaveCount(2);
        texts[0].Model.Should().Be("claude-haiku-4-5");
        texts[1].Model.Should().Be("claude-opus-4-8");
    }

    // Время пишется и сообщению человека, и посту ассистента — без него панель поста
    // не сможет показать, когда он написан
    [Fact]
    public async Task OnResultAsync_StampsTimestampOnUserAndText()
    {
        var before = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var acc = new TurnAccumulator([]);
        acc.OnUserMessage("вопрос", []);
        acc.OnTextDelta("ответ");
        await acc.OnResultAsync("success", 100, 1, null, null, null, null, _histSvc);
        var after = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

        var all = acc.GetAll();
        all.OfType<StoredUserMessage>().Single().Timestamp.Should().BeInRange(before, after);
        all.OfType<StoredTextMessage>().Single().Timestamp.Should().BeInRange(before, after);
    }

    [Fact]
    public async Task OnResultAsync_FlushesBuffersAndSavesToHistory()
    {
        var sessionId = Guid.NewGuid().ToString();
        var acc = new TurnAccumulator([], sessionId);
        acc.OnUserMessage("hi", []);
        acc.OnTextDelta("response text");

        await acc.OnResultAsync("success", 1000, 1, null, null, null, null, _histSvc);

        var loaded = await _histSvc.LoadAsync(sessionId);
        loaded.Should().HaveCount(3); // user + text + result
        loaded[0].Should().BeOfType<StoredUserMessage>();
        loaded[1].Should().BeOfType<StoredTextMessage>().Which.Text.Should().Be("response text");
        loaded[2].Should().BeOfType<StoredResultMessage>().Which.Subtype.Should().Be("success");
    }

    [Fact]
    public async Task OnErrorAsync_FlushesBuffersAndSavesToHistory()
    {
        var sessionId = Guid.NewGuid().ToString();
        var acc = new TurnAccumulator([], sessionId);
        acc.OnTextDelta("partial");

        await acc.OnErrorAsync("something went wrong", _histSvc);

        var loaded = await _histSvc.LoadAsync(sessionId);
        loaded.Should().HaveCount(2);
        loaded[0].Should().BeOfType<StoredTextMessage>();
        loaded[1].Should().BeOfType<StoredErrorMessage>().Which.Text.Should().Be("something went wrong");
    }

    // Настоящий провал хода: человеку — формулировка из TurnFailureText, сырой техтекст
    // остаётся в карточке под «Подробностями» и переживает перезагрузку истории
    [Fact]
    public async Task OnErrorAsync_СДеталями_ХранитСыройТекстОтдельно()
    {
        var sessionId = Guid.NewGuid().ToString();
        var acc = new TurnAccumulator([], sessionId);

        await acc.OnErrorAsync("Ход прервался — что-то пошло не так на стороне сервера. Отправьте сообщение ещё раз.",
            _histSvc, "System.IO.IOException: Идет закрытие канала.");

        var loaded = await _histSvc.LoadAsync(sessionId);
        loaded.Should().ContainSingle()
            .Which.Should().BeOfType<StoredErrorMessage>()
            .Which.Details.Should().Be("System.IO.IOException: Идет закрытие канала.");
    }

    // Ошибка без деталей — прежнее поведение (в т.ч. старые записи истории)
    [Fact]
    public async Task OnErrorAsync_БезДеталей_ПрежнееПоведение()
    {
        var sessionId = Guid.NewGuid().ToString();
        var acc = new TurnAccumulator([], sessionId);

        await acc.OnErrorAsync("Ход прерван", _histSvc);

        var loaded = await _histSvc.LoadAsync(sessionId);
        loaded.Should().ContainSingle()
            .Which.Should().BeOfType<StoredErrorMessage>()
            .Which.Details.Should().BeNull();
    }

    [Fact]
    public void GetAll_CombinesOldHistoryAndCurrentTurn()
    {
        var history = new List<StoredMessage> { new StoredTextMessage("old") };
        var acc = new TurnAccumulator(history);
        acc.OnUserMessage("new", []);

        var all = acc.GetAll();
        all.Should().HaveCount(2);
        all[0].Should().BeOfType<StoredTextMessage>().Which.Text.Should().Be("old");
        all[1].Should().BeOfType<StoredUserMessage>().Which.Text.Should().Be("new");
    }

    [Fact]
    public async Task OnResultAsync_AfterFlush_CurrentTurnCleared()
    {
        var sessionId = Guid.NewGuid().ToString();
        var acc = new TurnAccumulator([], sessionId);
        acc.OnUserMessage("msg1", []);
        await acc.OnResultAsync("done", 500, 1, null, null, null, null, _histSvc);

        // второй тёрн
        acc.OnUserMessage("msg2", []);
        var all = acc.GetAll();
        // история (1 user + 1 result) + текущий (1 user) = 3
        all.Should().HaveCount(3);
    }

    // Прод 2026-08-02 (находка Веры): в длинном ответе координатора вызов инструмента между
    // открывающим и закрывающим тегом маркера дёргает FlushBuffers ДО того, как закрытие
    // пришло следующей дельтой — раньше пара искалась в каждом куске между flush'ами
    // независимо, и половина маркера (то открывающий тег, то осиротевший закрывающий)
    // утекала в сохранённую историю буквально.
    [Fact]
    public async Task Маркер_РазъехалсяПоFlushBuffers_НеПротекаетИВырезаетсяЦеликом()
    {
        var sessionId = Guid.NewGuid().ToString();
        var acc = new TurnAccumulator([], sessionId);
        acc.OnTextDelta("Договорились. <team:work>сделать экспорт");
        acc.OnToolUse("t1", "bash", new { }); // FlushBuffers посреди маркера
        acc.OnTextDelta("</team> Готово.");
        await acc.OnResultAsync("success", 100, 1, null, null, null, null, _histSvc);

        var texts = acc.GetAll().OfType<StoredTextMessage>().Select(m => m.Text).ToList();
        texts.Should().OnlyContain(t => !t.Contains("<team:work>") && !t.Contains("</team"));
        string.Concat(texts).Should().Be("Договорились.  Готово.");
    }

    // Симметрично живой трансляции (ЖиваяТрансляция_ХодОборванПослеНезавершённогоХвоста в
    // SessionManagerTests): маркер, который так и не закрылся к концу хода (обрыв), не должен
    // теряться молча — конец хода довешивает его как обычный текст, а не съедает навсегда.
    [Fact]
    public async Task Маркер_НеЗакрылсяККонцуХода_ДовешиваетсяКакОбычныйТекстВИстории()
    {
        var sessionId = Guid.NewGuid().ToString();
        var acc = new TurnAccumulator([], sessionId);
        acc.OnTextDelta("Собираю план, минуту <team:wo");
        await acc.OnErrorAsync("оборвался", _histSvc);

        var texts = acc.GetAll().OfType<StoredTextMessage>().Select(m => m.Text).ToList();
        string.Concat(texts).Should().Be("Собираю план, минуту <team:wo");
    }

    // B4 «Доклада о завершении задачи»: постановщику нечего решать — ход отвечает ровно
    // маркером молчания. В истории от такого хода не должно остаться ни одного поста:
    // после стрижки текста нет, а пустой (пробельный) пост дал бы призрачный пузырь в ленте.
    [Theory]
    [InlineData("<no-reply/>")]
    [InlineData("\n<no-reply/>\n")]
    [InlineData("  <no-reply />  ")]
    public async Task МаркерМолчания_ХодИзОдногоМаркера_НеПишетПостВИсторию(string turn)
    {
        var sessionId = Guid.NewGuid().ToString();
        var acc = new TurnAccumulator([], sessionId);
        acc.OnTextDelta(turn);
        await acc.OnResultAsync("success", 100, 1, null, null, null, null, _histSvc);

        acc.GetAll().OfType<StoredTextMessage>().Should().BeEmpty();
        var loaded = await _histSvc.LoadAsync(sessionId);
        loaded.Should().ContainSingle().Which.Should().BeOfType<StoredResultMessage>(
            "от пустого хода в истории остаётся только служебный итог хода, но не реплика");
    }

    // Снимок посреди хода (SaveSnapshotAsync после каждого tool_result) идёт тем же путём —
    // маркер молчания не должен просочиться в историю до конца хода
    [Fact]
    public async Task МаркерМолчания_СнимокПосредиХода_НеПишетПостВИсторию()
    {
        var sessionId = Guid.NewGuid().ToString();
        var acc = new TurnAccumulator([], sessionId);
        acc.OnTextDelta("<no-reply/>");
        await acc.SaveSnapshotAsync(_histSvc);

        acc.GetAll().OfType<StoredTextMessage>().Should().BeEmpty();
    }

    // Решение по делу есть — реплика сохраняется целиком, вырезан только маркер
    [Fact]
    public async Task МаркерМолчания_ПослеТекста_ТекстСохраняетсяЦеликом()
    {
        var sessionId = Guid.NewGuid().ToString();
        var acc = new TurnAccumulator([], sessionId);
        acc.OnTextDelta("Ставлю новую задачу на Дениса.");
        acc.OnTextDelta("<no-reply/>");
        await acc.OnResultAsync("success", 100, 1, null, null, null, null, _histSvc);

        acc.GetAll().OfType<StoredTextMessage>().Select(m => m.Text)
            .Should().ContainSingle().Which.Should().Be("Ставлю новую задачу на Дениса.");
    }

    // Точный якорь ветвления (фича chat-branch, шаг 5): uuid хвоста транскрипта, снятый на
    // конце хода, ложится в запись result — по нему резак находит границу точным сравнением.
    [Fact]
    public async Task OnResultAsync_ПишетЯкорьХвостаТранскрипта()
    {
        var acc = new TurnAccumulator([]);
        acc.OnUserMessage("сделай", []);

        await acc.OnResultAsync("success", 100, 1, null, null, null, null, _histSvc,
            transcriptTailUuid: "0f1e2d3c-4b5a-4968-8778-99aabbccddee");

        acc.GetAll().OfType<StoredResultMessage>().Single()
            .TranscriptTailUuid.Should().Be("0f1e2d3c-4b5a-4968-8778-99aabbccddee");
    }

    // Якорь не прочитался (транскрипт не найден, битый хвост) — null, ход идёт как прежде:
    // такой чат просто ветвится текстовым сопоставлением.
    [Fact]
    public async Task OnResultAsync_БезЯкоря_ПолеNull()
    {
        var acc = new TurnAccumulator([]);
        acc.OnUserMessage("сделай", []);

        await acc.OnResultAsync("success", 100, 1, null, null, null, null, _histSvc);

        acc.GetAll().OfType<StoredResultMessage>().Single().TranscriptTailUuid.Should().BeNull();
    }

    // Запись модуля посреди хода (карточка сцены, «Сохранил…») обязана стоять после сообщения человека, которое её
    // вызвало, и в живой ленте, и в загруженной истории
    [Fact]
    public async Task AppendInTurn_ЗаписьМодуляПосредиХодаСтоитПослеСообщенияПользователя()
    {
        var acc = new TurnAccumulator([], Guid.NewGuid().ToString());
        acc.OnUserMessage("сохрани все три", []);
        acc.OnTextDelta("Сохраняю.");

        acc.AppendInTurn(new StoredModuleRecord { Module = "video", RecordType = "video_saved", Fallback = "Сохранил" });
        await acc.OnResultAsync("success", 100, 1, null, null, null, null, _histSvc);

        var all = acc.GetAll();
        all.Select(m => m.GetType()).Take(3).Should().Equal(typeof(StoredUserMessage), typeof(StoredTextMessage), typeof(StoredModuleRecord));
        var loaded = await _histSvc.LoadAsync(acc.SaveKey!);
        loaded.First().Should().BeOfType<StoredUserMessage>();
        loaded.OfType<StoredModuleRecord>().Should().ContainSingle();
        loaded.IndexOf(loaded.OfType<StoredModuleRecord>().Single()).Should().BeGreaterThan(0);
    }

    [Fact]
    public void AppendInTurn_МеждуХодамиЗаписьИдётВИсторию()
    {
        var acc = new TurnAccumulator([]);

        acc.AppendInTurn(new StoredModuleRecord { Module = "video", RecordType = "video_saved", Fallback = "Сохранил" });

        acc.GetAll().Should().ContainSingle().Which.Should().BeOfType<StoredModuleRecord>();
    }

    // --- Очередь горячих снимков (H1, волна 2 chat-perf-w2) ---

    // Запись consumer'а очереди учитывается в тех же счётчиках CP2-00, что и прямая:
    // «saveSnapshotCount» — все физические записи, не только барьерные. Дельта очереди
    // (запросы/записи) снимается отдельно и вторым вызовом — нули (тот же контракт, что
    // у TakeWritePhaseDelta_ДельтыАНеНакопительные).
    [Fact]
    public async Task TakeWritePhaseDelta_УчитываетЗапросыИЗаписиОчереди()
    {
        var acc = new TurnAccumulator([], "h1-metrics-" + Guid.NewGuid().ToString("N"), snapshotCoalesceMs: 0);
        var t = acc.ScheduleSnapshot(_histSvc);
        var done = await Task.WhenAny(t, Task.Delay(15_000));
        done.Should().BeSameAs(t, "запись через очередь не завершилась");

        var d = acc.TakeWritePhaseDelta();
        d.SaveCount.Should().Be(1, "физическая запись очереди — та же метрика saveSnapshot, что барьерная");
        d.QueueRequestCount.Should().Be(1);
        d.QueueWriteCount.Should().Be(1);

        // Второе снятие — нули: метрики хода это дельты, а не накопительные значения
        var d2 = acc.TakeWritePhaseDelta();
        d2.QueueRequestCount.Should().Be(0);
        d2.QueueWriteCount.Should().Be(0);
    }

    // Несломанный инвариант «параллельные сохранения не пишут один history.json
    // одновременно»: барьер (прямой SaveSnapshotAsync) и consumer очереди делят один
    // _saveLock. Гонка на файл дала бы перемешанные записи — здесь в любой момент
    // времени внутри одного писателя.
    [Fact]
    public async Task ОчередьИБарьерДелятСемафор_НиОдногоОдновременногоПисателя()
    {
        var key = "h1-savelock-" + Guid.NewGuid().ToString("N");
        var svc = new GatedHistoryService(_tempDir);
        var acc = new TurnAccumulator([], key, snapshotCoalesceMs: 0);

        var q1 = acc.ScheduleSnapshot(svc); // consumer занимает _saveLock и стоит на гейте фейка
        var started = await Task.WhenAny(svc.WriteStarted, Task.Delay(15_000));
        started.Should().BeSameAs(svc.WriteStarted, "consumer не вошёл в запись");

        // Мутация ПОСЛЕ того, как consumer взял свой список: её допишет только следующий
        // писатель — барьер, если очередь и барьер не перепутали порядок
        acc.OnUserMessage("после запроса", []);

        var barrier = acc.SaveSnapshotAsync(_histSvc); // барьер ждёт тот же _saveLock за consumer'ом
        barrier.IsCompleted.Should().BeFalse("барьер вошёл в файл раньше consumer'а — семафор сломан");

        svc.Release();
        var both = Task.WhenAll(q1, barrier);
        var done = await Task.WhenAny(both, Task.Delay(15_000));
        done.Should().BeSameAs(both, "писатели не разошлись после освобождения диска");

        // Последняя по времени запись — барьерная, и она несёт свежий снимок: новая
        // реплика на диске. Перепутанный порядок писателей потерял бы её.
        var loaded = await _histSvc.LoadAsync(key);
        loaded.Should().ContainSingle().Which.Should().BeOfType<StoredUserMessage>(
            "барьерная запись пошла последней и взяла состояние после запроса");
    }

    // --- H2: durable-барьеры ---

    // c1 (постановка H2): параметризованный тест барьеров по пяти путям к инварианту.
    // Для каждого: горячий запрос (ScheduleSnapshot) ДО барьера, затем барьер пути —
    // после await файл содержит последнюю мутацию, а запрос до барьера не записывается
    // после него (поглощён барьером, одна физическая запись).
    [Theory]
    [InlineData("result")]
    [InlineData("error")]
    [InlineData("steering")]
    [InlineData("interrupt")]
    [InlineData("shutdown")]
    public async Task Барьеры_ПятьПутей_ФайлСодержитПоследнююМутацию(string path)
    {
        var key = "h2-" + path + "-" + Guid.NewGuid().ToString("N");
        var svc = new CountingHistoryService(_tempDir);
        var acc = new TurnAccumulator([], key); // окно дефолтное: queued живёт до барьера
        acc.OnTextDelta("текст хода");

        var queued = acc.ScheduleSnapshot(svc); // запрос до барьера
        if (path == "steering") acc.OnAcceptedUserMessage("уточнение идущего хода", [], DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());

        Task barrier = path switch
        {
            "result" => acc.OnResultAsync("success", 100, 1, null, null, null, null, svc),
            "error" => acc.OnErrorAsync("текст ошибки", svc),
            "steering" => acc.SaveSnapshotAsync(svc), // путь W2-INTAKE: awaitable-снимок уточнения
            "interrupt" => InterruptBarrier(acc, svc),
            "shutdown" => acc.FlushPendingAsync(svc),
            _ => throw new ArgumentOutOfRangeException(nameof(path)),
        };

        await barrier;
        await WhenAllWithCap([queued], "запрос до барьера не поглощён им");

        svc.SaveCalls.Should().Be(1, "запрос до барьера не записывается после него отдельной записью");
        var loaded = await svc.LoadAsync(key);
        loaded.Should().Contain(m => m is StoredTextMessage && ((StoredTextMessage)m).Text == "текст хода",
            "после await файл содержит последнюю мутацию");
        switch (path)
        {
            case "result": loaded.Should().ContainSingle(m => m is StoredResultMessage); break;
            case "error": loaded.Should().ContainSingle(m => m is StoredErrorMessage); break;
            case "steering": loaded.Should().ContainSingle(m => m is StoredUserMessage); break;
            case "interrupt":
                loaded.Should().ContainSingle(m => m is StoredInterruptedMessage);
                break;
            case "shutdown":
                loaded.Should().ContainSingle(m => m is StoredTextMessage);
                break;
        }
    }

    // interrupt-путь: маркер «Ход остановлен пользователем» + немедленный сброс; ход не
    // закрывается (прод-путь RecordUserInterrupt → FlushAccumulatorSnapshot).
    private static async Task InterruptBarrier(TurnAccumulator acc, ChatHistoryService svc)
    {
        acc.OnUserMessage("вопрос", []);
        acc.OnUserInterrupted().Should().BeTrue();
        await acc.FlushPendingAsync(svc);
    }

    // c2 (постановка H2): ручной «Стоп»: ход остаётся открытым — поздний bg_agent_done
    // дописывает карточку в тот же файл, повторный «Стоп» второй отметки не даёт.
    [Fact]
    public async Task Стоп_ХодОстаётсяОткрытым_ПозднийBgAgentDoneДописывает_ПовторныйСтопНеДубль()
    {
        var key = "h2-stop-" + Guid.NewGuid().ToString("N");
        var svc = new CountingHistoryService(_tempDir);
        var acc = new TurnAccumulator([], key);
        acc.OnUserMessage("задача", []);
        acc.OnToolUse("bg1", "Agent", new { });

        acc.OnUserInterrupted().Should().BeTrue();
        await acc.FlushPendingAsync(svc); // durable: маркер на диске, ход не закрыт

        // Поздний bg_agent_done (доигрывается в открытый ход) дописывает в тот же файл
        acc.OnBgAgentsDone(["bg1"]);
        await acc.SaveSnapshotAsync(svc);

        var loaded = await svc.LoadAsync(key);
        loaded.Should().ContainSingle(m => m is StoredInterruptedMessage, "маркер «Стоп» на диске");
        loaded.OfType<StoredToolUseMessage>().Single(m => m.Id == "bg1").BgDone.Should().BeTrue(
            "поздний bg_agent_done дописал карточку в открытый ход");

        // Повторный «Стоп» подряд второй отметки не даёт (в памяти)
        acc.OnUserInterrupted().Should().BeFalse("повторный «Стоп» подряд второй отметки не даёт");
    }

    // c1/shutdown (постановка H2): один FlushAll немедленно пишет последние состояния всех
    // аккумуляторов — путь KillAllProcesses → TurnProcessHost.KillProcesses →
    // SessionHistory.FlushAllAccumulators. Ждёт барьеры (тут — уже завершённые, т.к. WaitAll).
    [Fact]
    public void FlushAllAccumulators_НемедленныйСбросПоследнихСостояний()
    {
        var key1 = "h2-flushall-1-" + Guid.NewGuid().ToString("N");
        var key2 = "h2-flushall-2-" + Guid.NewGuid().ToString("N");
        var svc = new CountingHistoryService(_tempDir);
        var e1 = new SessionEntry { Info = new Session { Id = key1 } };
        e1.Accumulator = new TurnAccumulator([], key1);
        e1.Accumulator.OnTextDelta("первый чат");
        e1.Accumulator.ScheduleSnapshot(svc); // горячий запрос в окне — FlushAll его сбрасывает
        var e2 = new SessionEntry { Info = new Session { Id = key2 } };
        e2.Accumulator = new TurnAccumulator([], key2);
        e2.Accumulator.OnTextDelta("второй чат");
        var sessionHistory = new SessionHistory(svc, BuildStore(), NullLogger<SessionHistory>.Instance);

        sessionHistory.FlushAllAccumulators([e1, e2]); // один FlushAll — синхронное ожидание

        svc.SaveCalls.Should().Be(2, "оба аккумулятора записали последнее состояние немедленно");
        File.Exists(Path.Combine(_tempDir, "sessions", key1, "history.json")).Should().BeTrue();
        File.Exists(Path.Combine(_tempDir, "sessions", key2, "history.json")).Should().BeTrue();
    }

    // Стор сессий для FlushAll-теста: тот же минимальный набор, что у SessionStoreDisposeTests.
    private static SessionStore BuildStore()
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "h2_flushall_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(tempDir, "projects.json"),
            // Автосейв выключен: никакие фоновые таймеры не должны писать между ассертами
            ["Session:AutoSaveSeconds"] = "0",
        }).Build();
        var users = new UserStore(config, new FakeHostEnvironment(), NullLogger<UserStore>.Instance);
        var projects = new ProjectManager(config, users, new AppSettingsService(config));
        return new SessionStore(config, projects, new TestSessionBroadcaster(), NullLogger<SessionStore>.Instance);
    }

    // Фейк с счётчиком физических записей (для «запрос до барьера не записывается после него»)
    private sealed class CountingHistoryService : ChatHistoryService
    {
        private int _saves;
        internal CountingHistoryService(string dataDir) : base(new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(dataDir, "projects.json"),
            }).Build())
        {
        }
        internal int SaveCalls => Volatile.Read(ref _saves);
        public override Task SaveAsync(string claudeSessionId, List<StoredMessage> messages)
        {
            Interlocked.Increment(ref _saves);
            return base.SaveAsync(claudeSessionId, messages);
        }
    }

    // Ждём завершения с потолком: WhenAll победил — ок, Delay — провал с явной причиной
    // (тест не висит до таймаута прогона). Тот же приём, что у очередных H1-тестов.
    private static async Task WhenAllWithCap(List<Task> tasks, string why, int capMs = 15_000)
    {
        var all = Task.WhenAll(tasks);
        var done = await Task.WhenAny(all, Task.Delay(capMs));
        done.Should().BeSameAs(all, why);
    }

    private sealed class GatedHistoryService : ChatHistoryService
    {
        private readonly TaskCompletionSource<bool> _gate = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly TaskCompletionSource<bool> _started = new(TaskCreationOptions.RunContinuationsAsynchronously);

        internal GatedHistoryService(string dataDir) : base(new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(dataDir, "projects.json"),
            }).Build())
        {
        }

        internal void Release() => _gate.TrySetResult(true);
        internal Task WriteStarted => _started.Task;

        public override async Task SaveAsync(string claudeSessionId, List<StoredMessage> messages)
        {
            _started.TrySetResult(true);
            await _gate.Task;
            await base.SaveAsync(claudeSessionId, messages);
        }
    }

    public void Dispose()
    {
        if (Directory.Exists(_tempDir))
            Directory.Delete(_tempDir, recursive: true);
    }
}
