using ClaudeHomeServer.Services.Llm;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// Журнал паспортов ходов: сводка «что ломалось за сутки» и дневной файл на диске.
public class TurnRunLogTests
{
    private static TurnRunPassport Passport(string sessionId, string outcome,
        string? errorClass = null, string? error = null) =>
        new(sessionId, DateTime.UtcNow.AddSeconds(-30), DateTime.UtcNow, 30, outcome,
            "opus", "claude", "opus", "claude", 1, 0, 0, ["opus"], errorClass, error, 120_000,
            DateTime.UtcNow);

    [Fact]
    public void Сводка_СчитаетПровалыИРазноситПоПричинам()
    {
        var log = new TurnRunLog();
        log.Record(Passport("s1", "success"));
        log.Record(Passport("s2", "egress_down", "unreachable", "ECONNREFUSED"));
        log.Record(Passport("s3", "egress_down", "unreachable", "ECONNREFUSED"));
        log.Record(Passport("s4", "failed", "rate_limit"));
        log.Record(Passport("s5", "interrupted"));

        var summary = log.Summary();

        summary.Turns.Should().Be(5);
        // interrupted — не сбой: человек сам остановил ход
        summary.Failed.Should().Be(3);
        summary.ByOutcome.Should().Contain(s => s.Outcome == "egress_down" && s.Turns == 2);
        summary.ByErrorClass.Should().Contain(s => s.ErrorClass == "unreachable" && s.Turns == 2);
    }

    [Fact]
    public void Recent_СвежиеПервыми()
    {
        var log = new TurnRunLog();
        log.Record(Passport("старый", "success"));
        log.Record(Passport("свежий", "success"));

        log.Recent(10).Select(r => r.SessionId).Should().ContainInOrder("свежий", "старый");
    }

    [Fact]
    public void ДлинныйТекстОшибкиУсекается()
    {
        var log = new TurnRunLog();
        log.Record(Passport("s1", "failed", "unreachable", new string('x', 5000)));

        log.Recent(1)[0].LastError!.Length.Should().BeLessThan(400);
    }

    // Паспорт обязан отражать ФАКТ внутренних повторов CLI (system/api_retry) за ход:
    // поля не теряются при усечении LastError через `with` в Record, а паспорт без повторов
    // держит 0/null (CLI не дотягивал).
    [Fact]
    public void Паспорт_ПоляCliRetry_ПереживаютУсечениеИДержатНули()
    {
        var log = new TurnRunLog();
        var withRetries = new TurnRunPassport(
            "s1", DateTime.UtcNow.AddSeconds(-30), DateTime.UtcNow, 30, "failed",
            "opus", "claude", "opus", "claude", 1, 0, 0, ["opus"], "unreachable",
            new string('x', 5000), 120_000, DateTime.UtcNow)
        {
            CliRetries = 3,
            CliRetryWaitMs = 45_000,
            CliRetryLastStatus = "529",
        };
        log.Record(withRetries);
        var fresh = log.Recent(1)[0];
        fresh.CliRetries.Should().Be(3,
            "число повторов CLI не теряется при усечении LastError через `with`");
        fresh.CliRetryWaitMs.Should().Be(45_000, "суммарное ожидание повторов CLI не теряется");
        fresh.CliRetryLastStatus.Should().Be("529", "последний статус повторов CLI не теряется");

        log.Record(Passport("s2", "failed", "unreachable"));
        var none = log.Recent(1)[0];
        none.CliRetries.Should().Be(0, "без повторов — 0 (CLI не дотягивал)");
        none.CliRetryWaitMs.Should().Be(0);
        none.CliRetryLastStatus.Should().BeNull("без повторов — null");
    }

    // Замеры фаз старта хода: аддитивные nullable-поля — в файл едут только заполненные
    // (старые записи без них читаются как раньше), null не превращается в 0.
    [Fact]
    public void Паспорт_ЗамерыСтарта_ПишутсяТолькоЗаполненные()
    {
        var dir = Path.Combine(Path.GetTempPath(), "ccs-turn-runs-" + Guid.NewGuid().ToString("N"));
        try
        {
            var log = new TurnRunLog(dir, retainDays: 14);
            log.Record(Passport("plain", "success") with { });
            log.Record(Passport("timed", "success") with
            {
                QueueWaitMs = 12,
                PromptAssemblyMs = 8800,
                SpawnToInitMs = null,
                InitToFirstEventMs = 0,
                SlowSections = new Dictionary<string, long> { ["code-graph"] = 7000 },
                PrevRunStopWaitMs = 6500,
                // Хвост R-TS-19 + TS-20: поля, которых здесь не было — первое содержимое,
                // явный факт спавна, первый байт stdout и число MCP-серверов конфига хода.
                FirstContentMs = 4500,
                Spawned = true,
                SpawnToFirstByteMs = 1900,
                McpServerCount = 36,
            });

            var lines = File.ReadAllLines(Path.Combine(dir, $"turn-runs-{DateTime.UtcNow:yyyyMMdd}.jsonl"));
            lines[0].Should().NotContain("promptAssemblyMs").And.NotContain("slowSections").And.NotContain("prevRunStopWaitMs")
                .And.NotContain("firstContentMs").And.NotContain("spawnToFirstByteMs").And.NotContain("mcpServerCount");
            lines[1].Should().Contain("\"queueWaitMs\":12").And.Contain("\"promptAssemblyMs\":8800")
                .And.Contain("\"prevRunStopWaitMs\":6500").And.Contain("\"initToFirstEventMs\":0").And.Contain("\"slowSections\":{\"code-graph\":7000}")
                .And.NotContain("spawnToInitMs", "повторно используемый процесс — null, а не 0")
                .And.Contain("\"firstContentMs\":4500").And.Contain("\"spawned\":true")
                .And.Contain("\"spawnToFirstByteMs\":1900").And.Contain("\"mcpServerCount\":36");
        }
        finally
        {
            try { Directory.Delete(dir, recursive: true); } catch { /* временный каталог */ }
        }
    }

    // B2 (карточка 348c6d65): пара усилия — аддитивные nullable-поля. Заполненные едут в
    // дневной jsonl, null не превращается в пустую строку и не пишется вовсе.
    [Fact]
    public void Паспорт_ПараУсилия_ПишетсяТолькоЗаполненная()
    {
        var dir = Path.Combine(Path.GetTempPath(), "ccs-turn-runs-" + Guid.NewGuid().ToString("N"));
        try
        {
            var log = new TurnRunLog(dir, retainDays: 14);
            log.Record(Passport("plain", "success") with { });
            log.Record(Passport("substituted", "success") with
            {
                EffortRequested = "xhigh",
                EffortApplied = "medium",
            });
            log.Record(Passport("no-flag", "success") with { EffortRequested = "xhigh" });

            var lines = File.ReadAllLines(Path.Combine(dir, $"turn-runs-{DateTime.UtcNow:yyyyMMdd}.jsonl"));
            lines[0].Should().NotContain("effortRequested").And.NotContain("effortApplied",
                "не замерено — null, не пустая строка");
            lines[1].Should().Contain("\"effortRequested\":\"xhigh\"").And.Contain("\"effortApplied\":\"medium\"");
            lines[2].Should().Contain("\"effortRequested\":\"xhigh\"")
                .And.NotContain("effortApplied", "флаг не ставился — null, поле не пишется");
        }
        finally
        {
            try { Directory.Delete(dir, recursive: true); } catch { /* временный каталог */ }
        }
    }

    [Fact]
    public void Паспорт_МетрикиЗаписи_CP2_00_ПишутсяТолькоЗаполненные()
    {
        var dir = Path.Combine(Path.GetTempPath(), "ccs-turn-runs-" + Guid.NewGuid().ToString("N"));
        try
        {
            var log = new TurnRunLog(dir, retainDays: 14);
            // Без замеров — поля null и в jsonl не пишутся («не замерено», не ноль)
            log.Record(Passport("plain", "success") with { });
            log.Record(Passport("timed", "success") with
            {
                HistorySaveCount = 9,
                HistorySaveMsTotal = 4210,
                ToolResultCount = 9,
                ToolResultHandlingMsTotal = 890,
                ReadLoopBusyMsTotal = 1240,
                DrainCalls = 3,
                DrainMsTotal = 96,
                // Метрики очереди (H1): 9 запросов окна дали 2 физические записи consumer'а
                HistoryQueueRequestCount = 9,
                HistoryQueueWriteCount = 2,
            });

            var lines = File.ReadAllLines(Path.Combine(dir, $"turn-runs-{DateTime.UtcNow:yyyyMMdd}.jsonl"));
            lines[0].Should().NotContain("historySaveCount").And.NotContain("readLoopBusyMsTotal")
                .And.NotContain("drainCalls", "без замеров — null, не ноль")
                .And.NotContain("historyQueueRequestCount").And.NotContain("historyQueueWriteCount");
            lines[1].Should().Contain("\"historySaveCount\":9").And.Contain("\"historySaveMsTotal\":4210")
                .And.Contain("\"toolResultCount\":9").And.Contain("\"toolResultHandlingMsTotal\":890")
                .And.Contain("\"readLoopBusyMsTotal\":1240").And.Contain("\"drainCalls\":3")
                .And.Contain("\"drainMsTotal\":96")
                .And.Contain("\"historyQueueRequestCount\":9").And.Contain("\"historyQueueWriteCount\":2");
        }
        finally
        {
            try { Directory.Delete(dir, recursive: true); } catch { /* временный каталог */ }
        }
    }

    // Запись прежнего формата (без замеров старта) читается без ошибок: новые поля — null.
    [Fact]
    public void СтарыйПаспортБезЗамеровСтарта_ЧитаетсяБезОшибок()
    {
        const string old = "{\"sessionId\":\"s1\",\"startedAt\":\"2026-11-01T10:00:00Z\",\"endedAt\":\"2026-11-01T10:00:30Z\","
            + "\"durationSeconds\":30,\"outcome\":\"success\",\"startModel\":\"opus\",\"startProvider\":\"claude\","
            + "\"finalModel\":\"opus\",\"finalProvider\":\"claude\",\"attempts\":1,\"substitutions\":0,\"egressRetries\":0,"
            + "\"chain\":[\"opus\"],\"contextTokens\":120000,\"recordedAt\":\"2026-11-01T10:00:30Z\","
            + "\"cliRetries\":2,\"cliRetryWaitMs\":900}";

        var p = System.Text.Json.JsonSerializer.Deserialize<TurnRunPassport>(old,
            new System.Text.Json.JsonSerializerOptions(System.Text.Json.JsonSerializerDefaults.Web));

        p.Should().NotBeNull();
        p!.SessionId.Should().Be("s1");
        p.CliRetryWaitMs.Should().Be(900);
        p.QueueWaitMs.Should().BeNull();
        p.PromptAssemblyMs.Should().BeNull();
        p.SpawnToInitMs.Should().BeNull();
        p.InitToFirstEventMs.Should().BeNull();
        p.SlowSections.Should().BeNull();
        // Новые поля (TS-19/TS-20) в старой строке — по умолчанию: null / false.
        p.FirstContentMs.Should().BeNull();
        p.Spawned.Should().BeFalse();
        p.SpawnToFirstByteMs.Should().BeNull();
        p.McpServerCount.Should().BeNull();
        // CP-M1: замер recall-памяти в старой строке — тоже null.
        p.RecallMemoryMs.Should().BeNull();
        // B2: пара усилия в старой строке — null (не запрашивалось/не замерено).
        p.EffortRequested.Should().BeNull();
        p.EffortApplied.Should().BeNull();
    }

    // CP-M1: замер подбора личной памяти (recall-memory) — отдельное поле паспорта, пишется мимо
    // порога SlowSections: тот оставляет только значения строго выше 500 мс, и распределение
    // фазы по нему не собрать — медиану считают отсюда. Извлечение — production-ное
    // (TurnStartTimings.SelectMemory — тот же вызов, что делает ClaudeSession при сборке фаз):
    // с вкладом — равен таймингу (и настоящий 0 остаётся 0), без ключа — null, и в файл не пишется.
    [Fact]
    public void Паспорт_НесётRecallMemoryMs_РавенТаймингуИNullБезВклада()
    {
        var dir = Path.Combine(Path.GetTempPath(), "ccs-turn-runs-" + Guid.NewGuid().ToString("N"));
        try
        {
            // Снимок таймингов контрибьюторов — как его отдаёт ClaudeSession после ApplyAsync
            var withRecall = new Dictionary<string, long> { ["recall-notes"] = 120, ["recall-memory"] = 640 };
            var withoutRecall = new Dictionary<string, long> { ["recall-notes"] = 120 };

            TurnStartTimings.SelectMemory(withRecall).Should().Be(640, "с вкладом — равен таймингу контрибьютора");
            TurnStartTimings.SelectMemory(withoutRecall).Should().BeNull("ключа нет — null, не 0");
            TurnStartTimings.SelectMemory(new Dictionary<string, long> { ["recall-memory"] = 0 })
                .Should().Be(0, "0 — настоящий замер, а не «не замерено»");

            var log = new TurnRunLog(dir, retainDays: 14);
            log.Record(Passport("with-recall", "success") with { RecallMemoryMs = TurnStartTimings.SelectMemory(withRecall) });
            log.Record(Passport("without-recall", "success") with { RecallMemoryMs = TurnStartTimings.SelectMemory(withoutRecall) });

            var lines = File.ReadAllLines(Path.Combine(dir, $"turn-runs-{DateTime.UtcNow:yyyyMMdd}.jsonl"));
            lines[0].Should().Contain("\"recallMemoryMs\":640", "замер доезжает до дневного файла");
            lines[1].Should().NotContain("recallMemoryMs", "без вклада поле не пишется (null не превращается в 0)");
        }
        finally
        {
            try { Directory.Delete(dir, recursive: true); } catch { /* временный каталог */ }
        }
    }

    // Порог медленной секции — строго больше 500 мс: ровно на границе не пишем; пусто → null.
    [Fact]
    public void SelectSlow_ГраницаПорогаИПустойВвод()
    {
        TurnStartTimings.SelectSlow(new Dictionary<string, long>()).Should().BeNull();
        TurnStartTimings.SelectSlow(new Dictionary<string, long> { ["a"] = 500, ["b"] = 499 }).Should().BeNull();
        TurnStartTimings.SelectSlow(new Dictionary<string, long> { ["a"] = 500, ["b"] = 501 })
            .Should().BeEquivalentTo(new Dictionary<string, long> { ["b"] = 501 });
    }

    [Fact]
    public void ПишетДневнойФайлРядомССервернымЛогом()
    {
        // Путь строим от GetTempPath + Combine: Windows-литерал на Linux-раннере
        // считался бы относительным (конвенция проекта про платформонезависимость тестов)
        var dir = Path.Combine(Path.GetTempPath(), "ccs-turn-runs-" + Guid.NewGuid().ToString("N"));
        try
        {
            var log = new TurnRunLog(dir, retainDays: 14);
            log.Record(Passport("s1", "egress_down", "unreachable"));

            var file = Path.Combine(dir, $"turn-runs-{DateTime.UtcNow:yyyyMMdd}.jsonl");
            File.Exists(file).Should().BeTrue();
            var line = File.ReadAllText(file);
            line.Should().Contain("\"outcome\":\"egress_down\"");
            line.Should().Contain("\"sessionId\":\"s1\"");
        }
        finally
        {
            if (Directory.Exists(dir)) Directory.Delete(dir, recursive: true);
        }
    }

    [Fact]
    public void СбойЗаписиНаДискНеРоняетХод()
    {
        // Диагностика не имеет права ронять ход: недоступный путь — просто нет файла
        var log = new TurnRunLog(Path.Combine(Path.GetTempPath(), "ccs\0bad-path"), retainDays: 1);

        var write = () => log.Record(Passport("s1", "success"));

        write.Should().NotThrow();
        log.Recent(1).Should().ContainSingle();
    }
}
