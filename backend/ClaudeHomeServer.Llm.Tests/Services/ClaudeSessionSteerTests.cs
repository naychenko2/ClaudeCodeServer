using System.Diagnostics;
using System.Reflection;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Claude;
using FluentAssertions;
using Xunit;

namespace ClaudeHomeServer.Tests.Services;

// W2-STDIN: запись уточнения в stdin живого CLI-прогона (priority=next), его эхо как быстрый
// сигнал (не доказательство), удержание primary result и разбор хвостового result с usage.
// Вердикт — SteerDeliveryVerdict(CompletedIds, UnprovenIds, TailResult); Completed — только по
// uuid в ТОЧНОМ resume-транскрипте (TranscriptProbe.FindMainMidTranscriptExact + ContainsUserUuid).
//
// «Живой CLI» — фейковый процесс, который печатает в stdout то, что прочитал из stdin: целота
// JSON-строк и их порядок проверяются по фактическому stdout процесса, а не по предположению о
// записи. Приватное состояние прогона — reflection, как в ClaudeSessionReplayEchoCorrelationTests.
// Ожидание строк — событийное (семафор на строке stdout), без polled-циклов; окно конца эпизода
// в тестах сокращается до миллисекунд (продуктовое значение держит тест-сторож ниже).
public class ClaudeSessionSteerTests : IDisposable
{
    private static readonly Type CliRunType =
        typeof(ClaudeSession).GetNestedType("CliRun", BindingFlags.NonPublic)!;

    private static readonly MethodInfo ProcessLineAsyncMethod =
        typeof(ClaudeSession).GetMethod("ProcessLineAsync", BindingFlags.NonPublic | BindingFlags.Instance)!;
    private static readonly MethodInfo TrySubmitTurnMethod =
        typeof(ClaudeSession).GetMethod("TrySubmitTurn", BindingFlags.NonPublic | BindingFlags.Instance)!;
    private static readonly MethodInfo FinalizeRunAsyncMethod =
        typeof(ClaudeSession).GetMethod("FinalizeRunAsync", BindingFlags.NonPublic | BindingFlags.Instance)!;

    private const string TurnUuid = "11111111-2222-4333-8444-555555555555";
    private const string CsId = "csid-steer-test";

    private readonly List<Process> _fakeProcesses = [];
    private readonly List<string> _tempDirs = [];
    private readonly List<ClaudeSession> _sessions = [];

    public void Dispose()
    {
        foreach (var s in _sessions)
        {
            try { s.DisposeAsync().AsTask().Wait(TimeSpan.FromSeconds(10)); } catch (Exception) { }
        }
        foreach (var p in _fakeProcesses) ProcessTestCleanup.SafeDispose(p);
        foreach (var dir in _tempDirs)
        {
            try { Directory.Delete(dir, recursive: true); } catch (IOException) { }
        }
    }

    // ── Каркас ──────────────────────────────────────────────────────────────────────────

    // Фейковый «CLI»: читает stdin и печатает в stdout каждую прочитанную строку. `while read`
    // и `echo` — построчные, с flush каждой строки: строка, записанная в stdin, видна в stdout
    // сразу. Ожидание — семафор на строке, не цикл опроса.
    private sealed class FakeCli
    {
        public Process Process { get; set; } = null!;

        private readonly List<string> _lines = [];
        private readonly SemaphoreSlim _signal = new(0);
        private readonly TaskCompletionSource _closed = new(TaskCreationOptions.RunContinuationsAsynchronously);

        internal void NoteLine(string line)
        {
            lock (_lines) _lines.Add(line);
            _signal.Release();
        }

        internal void NoteClosed() => _closed.TrySetResult();

        // N строк или N-й таймаут: возвращает то, что реально пришло (assert решает, чего не хватило)
        public async Task<List<string>> ReadLinesAsync(int n, TimeSpan budget)
        {
            var got = new List<string>();
            var deadline = DateTime.UtcNow + budget;
            while (got.Count < n)
            {
                var left = deadline - DateTime.UtcNow;
                if (left <= TimeSpan.Zero) break;
                if (!await _signal.WaitAsync(left)) break;
                lock (_lines) got.Add(_lines[got.Count]);
            }
            return got;
        }

        // Все строки, которые процесс успел выдать: ждём закрытия его stdout (после Kill)
        public Task WaitStdoutClosedAsync() => _closed.Task;

        public List<string> AllLines { get { lock (_lines) return [.. _lines]; } }
    }

    private sealed class Harness
    {
        public ClaudeSession Session = null!;
        public object Run = null!;
        public FakeCli Cli = null!;
        public string Cwd = "";
        public readonly List<ServerMessage> Sent = [];
        public readonly List<SteerDeliveryVerdict> Verdicts = [];
        public int RestoreSteerCalls;
    }

    private static string NewTempDir()
    {
        var dir = Path.Combine(Path.GetTempPath(), "ccs-steer-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        return dir;
    }

    // Тот же flatten, что у TranscriptProbe: иначе точный путь не резолвится
    private static string Flatten(string cwd) =>
        string.Concat(cwd.Select(c => char.IsAsciiLetterOrDigit(c) ? c : '-'));

    private static string Json(string text, string uuid, string priority) =>
        JsonSerializer.Serialize(new
        {
            type = "user",
            uuid,
            message = new { role = "user", content = text },
            priority,
        });

    private static string EchoOf(string uuid, string content) =>
        $$"""{"type":"user","message":{"role":"user","content":"{{content}}"},"uuid":"{{uuid}}","isReplay":true}""";

    private static string QueueOp(string operation, string content, string uuid) =>
        $$"""{"type":"queue-operation","operation":"{{operation}}","content":"{{content}}","uuid":"{{uuid}}"}""";

    private static readonly string MainStreamEvent =
        """{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"т"}}}""";

    // Primary result первого хода: накопленный снимок (modelUsage) = весь он, база пуста.
    private static readonly string PrimaryResult =
        """{"type":"result","subtype":"success","duration_ms":120,"num_turns":1,"result":"ок","usage":{"input_tokens":100,"output_tokens":50},"total_cost_usd":1.0,"duration_api_ms":10,"session_id":"csid-steer-test","modelUsage":{"claude-sonnet-5-5":{"inputTokens":100,"outputTokens":50,"cacheReadInputTokens":0,"cacheCreationInputTokens":0}}}""";

    // Хвостовой result: num_turns=0, но с usage и cost — no-op-фильтр его НЕ отсекает.
    // Накопленный итог вырос на +50/+50 и +1.0 — ровно то, что должно стать расходом хвоста.
    private static readonly string TailResultLine =
        """{"type":"result","subtype":"success","duration_ms":80,"num_turns":0,"result":"ок","usage":{"input_tokens":150,"output_tokens":100},"total_cost_usd":2.0,"duration_api_ms":40,"session_id":"csid-steer-test","modelUsage":{"claude-sonnet-5-5":{"inputTokens":150,"outputTokens":100,"cacheReadInputTokens":0,"cacheCreationInputTokens":0}}}""";

    private static Task Drive(ClaudeSession session, object run, string line) =>
        (Task)ProcessLineAsyncMethod.Invoke(session, [run, line])!;

    private static object NewRun(Process process)
    {
        var run = Activator.CreateInstance(CliRunType, nonPublic: true)!;
        CliRunType.GetProperty("Process")!.SetValue(run, process);
        CliRunType.GetProperty("Signature")!.SetValue(run, "test");
        return run;
    }

    private static T Field<T>(object run, string name) => (T)CliRunType.GetField(name)!.GetValue(run)!;
    private static void SetField(object run, string name, object? v) => CliRunType.GetField(name)!.SetValue(run, v);

    private static void SessionField(ClaudeSession session, string name, object? value) =>
        typeof(ClaudeSession).GetField(name, BindingFlags.NonPublic | BindingFlags.Instance)!.SetValue(session, value);

    private FakeCli StartStdinEchoCli()
    {
        var dir = NewTempDir();
        ProcessStartInfo psi;
        if (OperatingSystem.IsWindows())
        {
            var script = Path.Combine(dir, "cli.cmd");
            File.WriteAllText(script,
                "@echo off\r\n"
                + "set \"CCS_LINE=\"\r\n"
                + "for /l %%n in (1,1,300) do (\r\n"
                + "  set /p \"CCS_LINE=\"\r\n"
                + "  if not defined CCS_LINE exit /b 0\r\n"
                + "  echo !CCS_LINE!\r\n"
                + ")\r\n",
                System.Text.Encoding.ASCII);
            psi = new ProcessStartInfo("cmd.exe", $"/v:on /c \"{script}\"");
        }
        else
        {
            var script = Path.Combine(dir, "cli.sh");
            File.WriteAllText(script, "#!/bin/sh\nwhile IFS= read -r l; do echo \"$l\"; done\n", System.Text.Encoding.ASCII);
            psi = new ProcessStartInfo("/bin/sh", script);
        }
        psi.RedirectStandardInput = true;
        psi.RedirectStandardOutput = true;
        psi.RedirectStandardError = true;
        var process = Process.Start(psi)!;
        _fakeProcesses.Add(process);
        var cli = new FakeCli { Process = process };
        _ = Task.Run(async () =>
        {
            string? line;
            while ((line = await process.StandardOutput.ReadLineAsync()) is not null) cli.NoteLine(line);
            cli.NoteClosed();
        });
        return cli;
    }

    // Живой прогон с активным ходом: `_run` и `_runCwd` подставлены (тот же порядок, что
    // выставили бы RunTurnAsync + system/init), TurnDone=false, эхо хода ожидаем.
    private Harness NewHarness(bool transcriptOnServer = true, TimeSpan? continuationStartGrace = null)
    {
        var h = new Harness();
        // Корень профиля прогона — временный: он же корень транскриптов этого теста.
        // Доказательство доставки смотрит ТОЛЬКО его (FindMainTranscriptExact по фактическому
        // профилю хода), поэтому тест не пишет в живой ~/.claude/projects и не зависит от того,
        // есть ли он на машине CI.
        var root = NewTempDir();
        var cwd = Path.Combine(root, "cwd-" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(cwd);
        h.Cwd = cwd;

        var sent = h.Sent;
        var context = new LlmSessionContext(
            RootPath: cwd,
            OnMessage: msg => { lock (sent) sent.Add(msg); return Task.CompletedTask; },
            RawSystemPrompt: null, BuiltInSystemPrompt: "",
            PermissionRules: null,
            TasksMcp: null,
            TranscriptOnServer: transcriptOnServer,
            RestoreSteer: (text, steerId) => { Interlocked.Increment(ref h.RestoreSteerCalls); return Task.FromResult(true); });
        var session = new ClaudeSession(new Session { ClaudeSessionId = CsId }, context);
        h.Session = session;
        _sessions.Add(session);
        if (continuationStartGrace is not null) session.SetContinuationStartGraceForTests(continuationStartGrace.Value);

        h.Cli = StartStdinEchoCli();
        h.Run = NewRun(h.Cli.Process);
        SessionField(session, "_run", h.Run);
        SessionField(session, "_runCwd", cwd);
        // Профиль этого прогона (CLAUDE_CONFIG_DIR): доказательство ищет транскрипт только в нём
        SessionField(session, "_turnConfigRoot", root);

        var verdicts = h.Verdicts;
        session.OnSteerDelivered = v => { lock (verdicts) verdicts.Add(v); return Task.CompletedTask; };

        // Состояние идущего хода ПОСЛЕ его эха: TurnDone=false, эхо снято (PendingEchoUuid null),
        // ход не в хвосте продолжения. Именно в таком окне принимается уточнение.
        SetField(h.Run, "TurnDone", false);
        SetField(h.Run, "PendingEchoUuid", null);
        SetField(h.Run, "LastTurnSeq", 1L);
        return h;
    }

    // Транскрипт этого прогона — по тому же соглашению, что резолвит FindMainTranscriptExact:
    // <корень профиля прогона>/projects/<flatten(абсолютный cwd)>/<csid>.jsonl.
    private static void WriteTranscript(Harness h, string userUuid)
    {
        var root = Path.GetDirectoryName(h.Cwd)!;
        var path = Path.Combine(root, "projects", Flatten(h.Cwd), CsId + ".jsonl");
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.AppendAllText(path,
            "{\"type\":\"user\",\"uuid\":\"" + userUuid + "\",\"message\":{\"role\":\"user\",\"content\":\"ход\"}}\n");
    }

    // Строки транскрипта этого прогона — произвольные целые записи (не только user):
    // batch-проба формы проверяет по всей раскладке файла. То же соглашение пути, что у WriteTranscript.
    private static void WriteTranscriptLines(Harness h, IEnumerable<string> lines)
    {
        var root = Path.GetDirectoryName(h.Cwd)!;
        var path = Path.Combine(root, "projects", Flatten(h.Cwd), CsId + ".jsonl");
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.AppendAllText(path, string.Concat(lines.Select(l => l + "\n")));
    }

    private static string NewSteerId() => Guid.NewGuid().ToString("N");

    private static bool TrySubmitTurn(Harness h, string turnUuid) =>
        (bool)TrySubmitTurnMethod.Invoke(h.Session, [h.Run, Json("следующий ход", turnUuid, "next"), 2L, turnUuid])!;

    // ── Сценарий 1. Две и десять конкурентных записей: целые строки, priority=next, разные uuid ──

    [Fact]
    public async Task TrySteer_TwoAndTenConcurrent_WritesWholeOrderedJson()
    {
        var h = NewHarness();
        // Эхо хода ещё не снято: «исходные поля хода неизменны» проверяются по живому значению
        SetField(h.Run, "PendingEchoUuid", TurnUuid);
        var tcsBefore = CliRunType.GetProperty("TurnTcs")!.GetValue(h.Run)!;

        var ids = Enumerable.Range(0, 12).Select(_ => NewSteerId()).ToList();
        var texts = Enumerable.Range(0, 12).Select(i => $"уточнение {i}").ToList();

        // Настоящая параллельность: Task.Run, а не последовательные вызовы (они были бы
        // сериализованы сами собой и ничего бы не проверяли в конкурентности).
        var first2 = await Task.WhenAll(Enumerable.Range(0, 2)
            .Select(i => Task.Run(() => h.Session.TrySteerAsync(texts[i], ids[i]))));
        first2.Should().AllBeEquivalentTo(SteerOutcome.Accepted);
        var next10 = await Task.WhenAll(Enumerable.Range(2, 10)
            .Select(i => Task.Run(() => h.Session.TrySteerAsync(texts[i], ids[i]))));
        next10.Should().AllBeEquivalentTo(SteerOutcome.Accepted);

        var lines = await h.Cli.ReadLinesAsync(12, TimeSpan.FromSeconds(20));
        lines.Should().HaveCount(12, "двенадцать принятых попыток — двенадцать строк, ни одной склеенной или частичной");

        var writtenIds = new List<string>();
        foreach (var line in lines)
        {
            using var doc = JsonDocument.Parse(line); // частичная строка здесь же и краснеет
            var root = doc.RootElement;
            root.GetProperty("type").GetString().Should().Be("user");
            root.GetProperty("priority").GetString().Should().Be("next", "уточнение идёт следующим, не в конец очереди");
            root.GetProperty("message").GetProperty("role").GetString().Should().Be("user");
            writtenIds.Add(root.GetProperty("uuid").GetString()!);
            var uuid = root.GetProperty("uuid").GetString()!;
            var idx = ids.IndexOf(uuid);
            idx.Should().BeGreaterOrEqualTo(0, "в stdin ушёл только uuid нашей попытки");
            root.GetProperty("message").GetProperty("content").GetString().Should().Be(texts[idx]);
        }
        writtenIds.Distinct().Should().HaveCount(12, "двенадцать попыток — двенадцать разных uuid");
        writtenIds.Should().BeEquivalentTo(ids);

        // Исходные поля идущего хода — нетронутые: уточнение не начинает ход и не меняет его
        Field<bool>(h.Run, "TurnDone").Should().BeFalse();
        Field<string?>(h.Run, "PendingEchoUuid").Should().Be(TurnUuid);
        Field<long>(h.Run, "LastTurnSeq").Should().Be(1L);
        Field<int>(h.Run, "SkipResults").Should().Be(0);
        CliRunType.GetProperty("TurnTcs")!.GetValue(h.Run)!.Should().BeSameAs(tcsBefore);
        h.Sent.Should().BeEmpty("уточнение не публикует ничего в ленту");
    }

    // ── Сценарий 2. Гонка с концом хода: только Accepted/TurnEnded/WriteFailed ──────────

    [Fact]
    public async Task TrySteer_RaceWithTurnEnd_HasNoPartialWriteOrException()
    {
        var outcomes = new List<SteerOutcome>();
        for (var i = 0; i < 20; i++)
        {
            var h = NewHarness();
            var id = NewSteerId();
            Exception? fault = null;
            try
            {
                var steerTask = Task.Run(() => h.Session.TrySteerAsync("уточнение гонки", id));
                var endTask = Task.Run(async () => await Drive(h.Session, h.Run, PrimaryResult));
                await Task.WhenAll(steerTask, endTask);
                outcomes.Add(await steerTask);
            }
            catch (Exception ex) { fault = ex; }

            fault.Should().BeNull("исход — enum, необработанное исключение из записи наружу не выходит");
            outcomes[^1].Should().NotBe(SteerOutcome.Unsupported,
                "здесь есть живой прогон и активный ход: отказ возможен только TurnEnded/WriteFailed");

            // Все строки, которые «CLI» успел выдать до своей смерти: не больше одной и ни одной частичной.
            try { if (!h.Cli.Process.HasExited) h.Cli.Process.Kill(true); } catch (InvalidOperationException) { }
            await h.Cli.WaitStdoutClosedAsync().WaitAsync(TimeSpan.FromSeconds(10));
            h.Cli.AllLines.Should().HaveCountLessThan(2,
                "одна попытка — не больше одной строки: двух частичных вместо одной целой здесь быть не должно");
            foreach (var line in h.Cli.AllLines)
            {
                using var doc = JsonDocument.Parse(line);
                doc.RootElement.GetProperty("type").GetString().Should().Be("user");
            }
            // Конец хода в каждой итерации состоялся: гонка была настоящей
            Field<bool>(h.Run, "TurnDone").Should().BeTrue();
        }
        outcomes.Should().OnlyContain(o =>
            o == SteerOutcome.Accepted || o == SteerOutcome.TurnEnded || o == SteerOutcome.WriteFailed);
    }

    // ── Сценарий 3. Эхо: ни повторной истории, ни баллона, ни «доставлено» ─────────────

    [Fact]
    public async Task SteerEcho_DoesNotRecordOrPublishAgain()
    {
        var h = NewHarness();
        // Эхо самого хода ещё не пришло: оно и есть то, что эхо добавки не должно тронуть
        SetField(h.Run, "PendingEchoUuid", TurnUuid);
        var id = NewSteerId();
        const string text = "уточнение с эхом";
        (await h.Session.TrySteerAsync(text, id)).Should().Be(SteerOutcome.Accepted);

        // ЧУЖОЕ эхо (не наш uuid) — не наша добавка: ничего не отмечает
        await Drive(h.Session, h.Run, EchoOf(NewSteerId(), "чужое"));
        h.Session.HasSteerEcho(id).Should().BeFalse("своего эха ещё не было");

        // Наше эхо — быстрый сигнал «CLI взял строку»
        await Drive(h.Session, h.Run, EchoOf(id, text));
        h.Session.HasSteerEcho(id).Should().BeTrue("эхо нашей добавки опознано");

        // Ни истории, ни баллона: UserMessageMessage в ленту адаптер не писал ни разу
        h.Sent.Should().NotContain(m => m is UserMessageMessage);
        h.Sent.Should().BeEmpty();
        // Ни конца хода, ни трогания корреляции идущего хода
        Field<string?>(h.Run, "PendingEchoUuid").Should().Be(TurnUuid);
        Field<bool>(h.Run, "TurnDone").Should().BeFalse();
        Field<int>(h.Run, "SkipResults").Should().Be(0);
        // Эхо — не доказательство: вердикта нет, id не стал Completed
        h.Verdicts.Should().BeEmpty();
        h.RestoreSteerCalls.Should().Be(0);
    }

    // ── Сценарий 4. Primary result при недоказанных держит stdin и не ждёт хвоста ──────

    [Fact]
    public async Task PrimaryResult_WithUnresolvedSteer_KeepsStdinAndWaitsTail()
    {
        var h = NewHarness();
        var id = NewSteerId();
        (await h.Session.TrySteerAsync("уточнение до result", id)).Should().Be(SteerOutcome.Accepted);

        await Drive(h.Session, h.Run, PrimaryResult);

        Field<bool>(h.Run, "TurnDone").Should().BeTrue("ход завершён своим result'ом");
        Field<bool>(h.Run, "StdinClosed").Should().BeFalse(
            "недоставленную добавку доставит ход-продолжение — ему нужен живой permission-канал");
        Field<bool>(h.Run, "HeldForQueuedDelivery").Should().BeTrue();
        // Финализацию ХОДА это не держит (владение W3-JOURNAL): ожидание хода резолвится как обычно
        ((TaskCompletionSource)CliRunType.GetProperty("TurnTcs")!.GetValue(h.Run)!).Task.IsCompleted
            .Should().BeTrue();
        // В следующий прогон этого же run ход не отдаётся, пока id без вердикта
        TrySubmitTurn(h, "22222222-2222-4333-8444-555555555555").Should().BeFalse();
        h.Sent.OfType<ResultMessage>().Should().ContainSingle("primary result отдан, как раньше");
        h.Verdicts.Should().BeEmpty("эпизод ещё открыт: вердикт выносит tail или окно");
    }

    // ── Сценарий 4b. Впитавшееся уточнение закрывается СРАЗУ на primary result ──────────
    // (инцидент 14.12.2026, чат c5b96e2a): уточнение, впитавшееся в идущий ход
    // (remove absorbed_mid_turn в транскрипте прогона), хвост-продолжение не получит —
    // вердикт выносился бы только по истечении окна ContinuationStartGrace (2 минуты),
    // и чат висел бы в Working уже после показанного ответа. Ранняя проба закрывает
    // эпизод на самом result: stdin не держится, прогон свободен.

    [Fact]
    public async Task PrimaryResult_AbsorbedSteerProof_ClosesEpisodeImmediately()
    {
        var h = NewHarness();
        var id = NewSteerId();
        (await h.Session.TrySteerAsync("уточнение, впитавшееся в ход", id)).Should().Be(SteerOutcome.Accepted);
        // CLI зафиксировал впитывание в транскрипт ДО result — как в прода-инциденте:
        // доказательство существовало с момента уточнения, но вердикт его не спрашивал.
        WriteTranscriptLines(h, [
            $$"""{"type":"queue-operation","operation":"remove","reason":"absorbed_mid_turn","commandUuid":"{{id}}","content":"уточнение"}""",
        ]);

        await Drive(h.Session, h.Run, PrimaryResult);

        lock (h.Verdicts)
        {
            h.Verdicts.Should().ContainSingle("вердикт вынесен на result — не ждёт ни хвоста, ни окна");
            h.Verdicts[0].CompletedIds.Should().Equal(id);
            h.Verdicts[0].UnprovenIds.Should().BeEmpty();
            h.Verdicts[0].TailResult.Should().BeNull("хвоста нет: уточнение впитано ходом");
        }
        Field<bool>(h.Run, "HeldForQueuedDelivery").Should().BeFalse("доставлять нечего — прогон свободен");
        Field<bool>(h.Run, "StdinClosed").Should().BeTrue("stdin закрыт: CLI выйдет сам");
        h.Sent.OfType<ResultMessage>().Should().ContainSingle("primary result отдан downstream ровно один раз");
        h.RestoreSteerCalls.Should().Be(0, "доставленное уточнение не возвращается в очередь");
        // Эпизод закрыт: повторная проба того же result — no-op, второго вердикта нет
        var tryComplete = typeof(ClaudeSession).GetMethod("TryCompleteSteerDeliveryAsync",
            BindingFlags.NonPublic | BindingFlags.Instance)!;
        await (Task)tryComplete.Invoke(h.Session, [h.Run, null])!;
        lock (h.Verdicts) h.Verdicts.Should().ContainSingle();
    }

    // queued-форма (строка в очереди CLI, исполнение впереди) — НЕ основание закрывать
    // эпизод рано: ход-продолжение ещё доставит уточнение, окно должно дожить.
    [Fact]
    public async Task PrimaryResult_QueuedOnlyProof_KeepsWindowAndStdin()
    {
        var h = NewHarness();
        var id = NewSteerId();
        (await h.Session.TrySteerAsync("уточнение в очереди CLI", id)).Should().Be(SteerOutcome.Accepted);
        WriteTranscriptLines(h, [
            $$$"""{"type":"attachment","attachment":{"type":"queued_command","source_uuid":"{{{id}}}","content":"уточнение в очереди CLI"}}""",
        ]);

        await Drive(h.Session, h.Run, PrimaryResult);

        lock (h.Verdicts) h.Verdicts.Should().BeEmpty("queued — не потребление: вердикт ждёт хвост или окно");
        Field<bool>(h.Run, "HeldForQueuedDelivery").Should().BeTrue("ходу-продолжению нужен живой permission-канал");
        Field<bool>(h.Run, "StdinClosed").Should().BeFalse();
        h.RestoreSteerCalls.Should().Be(0);
    }

    // Эпизод закрывается по ранней пробе только ЦЕЛИКОМ: пока хоть один id не потреблён
    // (в очереди CLI или недоказан), окно живёт для всех — как и раньше.
    [Fact]
    public async Task PrimaryResult_MixedAbsorbedAndQueued_KeepsWindow()
    {
        var h = NewHarness();
        var idAbsorbed = NewSteerId();
        var idQueued = NewSteerId();
        (await h.Session.TrySteerAsync("впитавшееся", idAbsorbed)).Should().Be(SteerOutcome.Accepted);
        (await h.Session.TrySteerAsync("в очереди", idQueued)).Should().Be(SteerOutcome.Accepted);
        WriteTranscriptLines(h, [
            $$"""{"type":"queue-operation","operation":"remove","reason":"absorbed_mid_turn","commandUuid":"{{idAbsorbed}}"}""",
            $$$"""{"type":"attachment","attachment":{"type":"queued_command","source_uuid":"{{{idQueued}}}","content":"в очереди"}}""",
        ]);

        await Drive(h.Session, h.Run, PrimaryResult);

        lock (h.Verdicts) h.Verdicts.Should().BeEmpty("эпизод закрывается, когда потреблены ВСЕ id");
        Field<bool>(h.Run, "HeldForQueuedDelivery").Should().BeTrue();
        Field<bool>(h.Run, "StdinClosed").Should().BeFalse();
    }

    // ── Сценарий 5. Хвостовой result: один вердикт и usage без второго ResultMessage ───

    [Fact]
    public async Task TailResult_EmitsOneVerdictAndUsageWithoutSecondResult()
    {
        var h = NewHarness();
        var id = NewSteerId();
        (await h.Session.TrySteerAsync("уточнение с хвостом", id)).Should().Be(SteerOutcome.Accepted);
        await Drive(h.Session, h.Run, PrimaryResult);
        WriteTranscript(h, id); // доказательство: uuid добавки в своём resume-транскрипте

        await Drive(h.Session, h.Run, MainStreamEvent);   // ход-продолжение началось
        await Drive(h.Session, h.Run, TailResultLine);   // и дал свой result

        lock (h.Verdicts)
        {
            h.Verdicts.Should().ContainSingle("вердикт на эпизод ровно один");
            var v = h.Verdicts[0];
            v.CompletedIds.Should().Equal(id);
            v.UnprovenIds.Should().BeEmpty();
            v.TailResult.Should().NotBeNull();
            // Расход хвоста — дельта накопленного итога (150-100, 100-50, 2.0-1.0), один раз
            v.TailResult!.Usage!.InputTokens.Should().Be(50);
            v.TailResult!.Usage.OutputTokens.Should().Be(50);
            v.TailResult!.TotalCostUsd.Should().Be(1.0);
            v.TailResult!.DurationApiMs.Should().Be(30); // 40 - 10
            v.TailResult!.NumTurns.Should().Be(0);
        }
        h.Sent.OfType<ResultMessage>().Should().ContainSingle(
            "хвостовой result не идёт в _onMessage: второй ResultMessage был бы дублем хода");
        // Учёт один раз: база following'его хода — снимок хвоста, а не primary
        h.Session.Info.LastCostState!.TotalCostUsd.Should().Be(2.0);
        Field<long?>(h.Run, "LastApiMs").Should().Be(40L);
        h.RestoreSteerCalls.Should().Be(0);
    }

    // ── Сценарий 6. Хвост без точного uuid: Unproven, usage сохранён ────────────────────

    [Fact]
    public async Task TailResult_WithoutExactUuid_IsUnprovenButKeepsUsage()
    {
        var h = NewHarness();
        var id = NewSteerId();
        (await h.Session.TrySteerAsync("уточнение без доказательства", id)).Should().Be(SteerOutcome.Accepted);
        await Drive(h.Session, h.Run, PrimaryResult);
        // Транскрипт есть, но с ЧУЖИМ uuid: эхо и наличие хвоста доказательством не являются
        WriteTranscript(h, "99999999-0000-4000-8000-000000000000");

        await Drive(h.Session, h.Run, MainStreamEvent);
        await Drive(h.Session, h.Run, TailResultLine);

        lock (h.Verdicts)
        {
            h.Verdicts.Should().ContainSingle();
            var v = h.Verdicts[0];
            v.CompletedIds.Should().BeEmpty();
            v.UnprovenIds.Should().Equal(id);
            // Недоказанное не теряет расход: он уже случился и должен быть учтён
            v.TailResult.Should().NotBeNull();
            v.TailResult!.Usage!.InputTokens.Should().Be(50);
            v.TailResult!.TotalCostUsd.Should().Be(1.0);
        }
        h.Session.Info.LastCostState!.TotalCostUsd.Should().Be(2.0);
        // Ни Pending, ни восстановления: это владение W3-JOURNAL, не адаптера
        h.RestoreSteerCalls.Should().Be(0, "ClaudeSession не зовёт RestoreSteer");
        // Повторный хвост того же эпизода — no-op: второго вердикта нет
        await Drive(h.Session, h.Run, TailResultLine);
        lock (h.Verdicts) h.Verdicts.Should().ContainSingle();
    }

    // ── Сценарий 6b. Тот же csid в чужом профиле: не доказательство, usage сохранён ─────

    [Fact]
    public async Task TailResult_TranscriptInForeignProfile_IsUnprovenButKeepsUsage()
    {
        var h = NewHarness();
        var id = NewSteerId();
        (await h.Session.TrySteerAsync("уточнение при чужом профиле", id)).Should().Be(SteerOutcome.Accepted);
        await Drive(h.Session, h.Run, PrimaryResult);

        // Копия той же сессии в ЧУЖОМ профиле: тот же csid, тот же uuid добавки, та же раскладка
        // projects/<flat-cwd>/ — и зарегистрирована как разрешённый корень (её нашёл бы обход
        // AllowedRoots). В собственном профиле прогона файла нет — он ничего не доказывает.
        var foreignProjects = Path.Combine(NewTempDir(), "projects");
        var foreignPath = Path.Combine(foreignProjects, Flatten(h.Cwd), CsId + ".jsonl");
        Directory.CreateDirectory(Path.GetDirectoryName(foreignPath)!);
        TranscriptRoots.AddAllowedRoot(foreignProjects);
        File.AppendAllText(foreignPath,
            "{\"type\":\"user\",\"uuid\":\"" + id + "\",\"message\":{\"role\":\"user\",\"content\":\"ход\"}}\n");

        await Drive(h.Session, h.Run, MainStreamEvent);
        await Drive(h.Session, h.Run, TailResultLine);

        lock (h.Verdicts)
        {
            h.Verdicts.Should().ContainSingle();
            var v = h.Verdicts[0];
            v.CompletedIds.Should().BeEmpty("чужой профиль с тем же csid доставку не доказывает");
            v.UnprovenIds.Should().Equal(id);
            // Недоказанное не теряет расход: он уже случился и должен быть учтён
            v.TailResult.Should().NotBeNull();
            v.TailResult!.Usage!.InputTokens.Should().Be(50);
            v.TailResult!.TotalCostUsd.Should().Be(1.0);
        }
        h.Session.Info.LastCostState!.TotalCostUsd.Should().Be(2.0);
        h.RestoreSteerCalls.Should().Be(0);
    }

    // ── Сценарий 7. Окно/смерть прогона: Unproven ровно один раз ───────────────────────

    [Fact]
    public async Task ContinuationTimeoutOrProcessDeath_EmitsUnprovenOnce()
    {
        // Путь 1: окно конца эпизода вышло, хвоста нет → Unproven один раз; поздний хвост — no-op
        var h = NewHarness(continuationStartGrace: TimeSpan.FromMilliseconds(200));
        var id = NewSteerId();
        (await h.Session.TrySteerAsync("уточнение без хвоста", id)).Should().Be(SteerOutcome.Accepted);
        await Drive(h.Session, h.Run, PrimaryResult);

        await Task.Delay(TimeSpan.FromSeconds(1));
        lock (h.Verdicts)
        {
            h.Verdicts.Should().ContainSingle("окно вышло — вердикт ровно один");
            h.Verdicts[0].CompletedIds.Should().BeEmpty();
            h.Verdicts[0].UnprovenIds.Should().Equal(id);
            h.Verdicts[0].TailResult.Should().BeNull("хвоста не было");
        }
        await Drive(h.Session, h.Run, MainStreamEvent);
        await Drive(h.Session, h.Run, TailResultLine);
        lock (h.Verdicts) h.Verdicts.Should().ContainSingle("опоздавший хвост второго вердикта не даёт");
        h.RestoreSteerCalls.Should().Be(0);

        // Путь 2: смерть прогона при непрощённом id → тот же единственный Unproven
        var h2 = NewHarness();
        var id2 = NewSteerId();
        (await h2.Session.TrySteerAsync("уточнение до смерти прогона", id2)).Should().Be(SteerOutcome.Accepted);
        await Drive(h2.Session, h2.Run, PrimaryResult);
        try { if (!h2.Cli.Process.HasExited) h2.Cli.Process.Kill(true); } catch (InvalidOperationException) { }
        await (Task)FinalizeRunAsyncMethod.Invoke(h2.Session, [h2.Run])!;

        lock (h2.Verdicts)
        {
            h2.Verdicts.Should().ContainSingle("смерть прогона закрывает эпизод одним вердиктом");
            h2.Verdicts[0].UnprovenIds.Should().Equal(id2);
            h2.Verdicts[0].CompletedIds.Should().BeEmpty();
        }
        h2.RestoreSteerCalls.Should().Be(0);
    }

    // ── Отказ без живого хода и без активного хода ──────────────────────────────────────

    [Fact]
    public async Task TrySteer_NoActiveTurn_IsTurnEndedWithoutWrite()
    {
        var h = NewHarness();
        SetField(h.Run, "TurnDone", true); // прогон жив, активного хода нет: между ходами
        (await h.Session.TrySteerAsync("уточнение между ходами", NewSteerId()))
            .Should().Be(SteerOutcome.TurnEnded);

        var h2 = NewHarness();
        SetField(h2.Run, "StdinClosed", true);
        (await h2.Session.TrySteerAsync("уточнение в закрытый stdin", NewSteerId()))
            .Should().Be(SteerOutcome.TurnEnded);

        var h3 = NewHarness();
        SetField(h3.Run, "SkipResults", 1); // хвост продолжения не вычитан — окно не для этого хода
        (await h3.Session.TrySteerAsync("уточнение при хвосте продолжения", NewSteerId()))
            .Should().Be(SteerOutcome.TurnEnded);

        (await h.Cli.ReadLinesAsync(1, TimeSpan.FromMilliseconds(300))).Should().BeEmpty(
            "отказ не пишет в stdin ничего");
    }

    // ── Хвост ревью R-W2-STDIN §2: вердикт с несколькими id ─────────────────────────────

    // Реестр допускает несколько id и разбор идёт по каждому — случай «часть Completed,
    // часть Unproven в одном вердикте» был непокрыт (многоid-тест останавливался на записи
    // строк). Здесь: доказан один, второй нет — один вердикт, списки не пересекаются.
    [Fact]
    public async Task MultiSteer_OneVerdict_SplitsCompletedAndUnproven()
    {
        var h = NewHarness();
        var idDone = NewSteerId();
        var idMiss = NewSteerId();
        (await h.Session.TrySteerAsync("первая добавка", idDone)).Should().Be(SteerOutcome.Accepted);
        (await h.Session.TrySteerAsync("вторая добавка", idMiss)).Should().Be(SteerOutcome.Accepted);

        await Drive(h.Session, h.Run, PrimaryResult);
        WriteTranscript(h, idDone); // uuid в своём транскрипте есть только у первой

        await Drive(h.Session, h.Run, MainStreamEvent);
        await Drive(h.Session, h.Run, TailResultLine);

        lock (h.Verdicts)
        {
            h.Verdicts.Should().ContainSingle("вердикт на эпизод один — на оба id");
            var v = h.Verdicts[0];
            v.CompletedIds.Should().Equal(idDone);
            v.UnprovenIds.Should().Equal(idMiss);
            v.TailResult.Should().NotBeNull();
        }
        // Учёт хвоста при этом один раз: накопленный снимок сдвинут одним шагом
        h.Session.Info.LastCostState!.TotalCostUsd.Should().Be(2.0);
        h.RestoreSteerCalls.Should().Be(0);
    }

    // ── Сценарий 8. Queued-форма — доказательство доставки, тот же Completed (P2) ─────────

    // CLI пишет принятую строку в транскрипт не только user-записью: поставленная в очередь
    // добавка — attachment queued_command с source_uuid. Вердик обязан считать и эту форму
    // доказанной (batch-проба FindSteerProofIds из P1), а не только user.uuid.
    [Fact]
    public async Task TailResult_QueuedFormProof_IsCompleted()
    {
        var h = NewHarness();
        var id = NewSteerId();
        (await h.Session.TrySteerAsync("уточнение в очереди", id)).Should().Be(SteerOutcome.Accepted);
        await Drive(h.Session, h.Run, PrimaryResult);
        WriteTranscriptLines(h, [
            $$$"""{"type":"attachment","attachment":{"type":"queued_command","source_uuid":"{{{id}}}","content":"уточнение в очереди"}}""",
        ]);

        await Drive(h.Session, h.Run, MainStreamEvent);
        await Drive(h.Session, h.Run, TailResultLine);

        lock (h.Verdicts)
        {
            h.Verdicts.Should().ContainSingle();
            var v = h.Verdicts[0];
            // queued-форма — доказательство доставки, не только user.uuid.
            v.CompletedIds.Should().Equal(id);
            v.UnprovenIds.Should().BeEmpty();
            v.TailResult.Should().NotBeNull();
        }
        h.Session.Info.LastCostState!.TotalCostUsd.Should().Be(2.0, "учёт хвоста при доказательстве не меняется");
        h.RestoreSteerCalls.Should().Be(0);
    }

    // ── Сценарий 9. Batch-проба набора: три точные формы среди больших filler-строк (P2) ──

    // Один обратный проход файла на весь набор: доказанные id находятся независимо от размера
    // файла и положения записей (поиск доходит до начала); подстрока id в чужом тексте,
    // enqueue и remove с другой причиной — не доказательства (сценарии 6 и 6b держат
    // «чужой uuid / чужой профиль» той же стороной).
    [Fact]
    public async Task MultiSteer_BatchProof_AllExactFormsAmongFillers_AreCompleted()
    {
        var h = NewHarness();
        var idUser = NewSteerId();
        var idQueued = NewSteerId();
        var idAbsorbed = NewSteerId();
        var idMiss = NewSteerId();
        (await h.Session.TrySteerAsync("user-форма", idUser)).Should().Be(SteerOutcome.Accepted);
        (await h.Session.TrySteerAsync("queued-форма", idQueued)).Should().Be(SteerOutcome.Accepted);
        (await h.Session.TrySteerAsync("absorbed-форма", idAbsorbed)).Should().Be(SteerOutcome.Accepted);
        (await h.Session.TrySteerAsync("недоказанная", idMiss)).Should().Be(SteerOutcome.Accepted);

        await Drive(h.Session, h.Run, PrimaryResult);

        var filler = string.Concat(Enumerable.Repeat("filler длинной строки транскрипта. ", 60));
        var lines = new List<string>();
        for (var i = 0; i < 400; i++)
            lines.Add($$$"""{"type":"assistant","uuid":"filler-{{{i:x}}}","message":{"role":"assistant","content":"{{{filler}}}"}}""");
        // Декои idMiss: подстрока в чужом тексте, enqueue и remove с другой причиной — не доставка.
        lines.Add($$$"""{"type":"assistant","uuid":"{{{idMiss}}}","message":{"role":"assistant","content":"упоминание {{{idMiss}}} в тексте"}}""");
        lines.Add(QueueOp("enqueue", "queued", idMiss));
        lines.Add($$"""{"type":"queue-operation","operation":"remove","reason":"superseded","commandUuid":"{{idMiss}}"}""");
        // Доказанные формы — в самом начале файла: обратный проход обязан дойти до них
        // через ~600 КБ filler-строк (границы блоков склеиваются, строки читаются целыми).
        lines.Insert(0, $$"""{"type":"queue-operation","operation":"remove","reason":"absorbed_mid_turn","commandUuid":"{{idAbsorbed}}"}""");
        lines.Insert(0, $$$"""{"type":"attachment","attachment":{"type":"queued_command","source_uuid":"{{{idQueued}}}","content":"queued-форма"}}""");
        lines.Insert(0, Json("user-форма", idUser, "next"));
        WriteTranscriptLines(h, lines);

        await Drive(h.Session, h.Run, MainStreamEvent);
        await Drive(h.Session, h.Run, TailResultLine);

        lock (h.Verdicts)
        {
            h.Verdicts.Should().ContainSingle("вердикт на эпизод один — на все четыре id");
            var v = h.Verdicts[0];
            // все три точные формы доказаны одним проходом файла, среди больших filler-строк.
            v.CompletedIds.Should().BeEquivalentTo([idUser, idQueued, idAbsorbed]);
            // подстрока и неверные формы — не доказательства.
            v.UnprovenIds.Should().Equal(idMiss);
            v.TailResult.Should().NotBeNull();
        }
        h.Session.Info.LastCostState!.TotalCostUsd.Should().Be(2.0);
        h.RestoreSteerCalls.Should().Be(0);
    }

    // ── Сценарий 10. Гонка вердикта: повторная проба того же эпизода — второго вердикта нет ─

    // Конец эпизода и снятие реестра — одна атомарная точка; файловая проба — вне лока.
    // Две одновременные пробы одного эпизода (хвост и окно с ним) дают ровно один вердикт:
    // опоздавшая проба находит реестр пустым. Мутация «вернуть id в _acceptedSteers после
    // пробы» даёт второй вердикт и краснит этот тест.
    [Fact]
    public async Task SteerVerdict_ReraisedAfterCompletion_YieldsNoSecondVerdict()
    {
        var h = NewHarness();
        var id = NewSteerId();
        (await h.Session.TrySteerAsync("уточнение гонки", id)).Should().Be(SteerOutcome.Accepted);
        await Drive(h.Session, h.Run, PrimaryResult);

        var tryComplete = typeof(ClaudeSession).GetMethod("TryCompleteSteerDeliveryAsync",
            BindingFlags.NonPublic | BindingFlags.Instance)!;
        var first = (Task)tryComplete.Invoke(h.Session, [h.Run, null])!; // конец без хвоста: Unproven
        var second = (Task)tryComplete.Invoke(h.Session, [h.Run, null])!; // повторная проба того же эпизода
        await Task.WhenAll(first, second);

        lock (h.Verdicts)
        {
            h.Verdicts.Should().ContainSingle("повторная проба того же эпизода — no-op, второго вердикта нет");
            h.Verdicts[0].UnprovenIds.Should().Equal(id);
            h.Verdicts[0].CompletedIds.Should().BeEmpty();
        }
        h.RestoreSteerCalls.Should().Be(0);
    }

    // ── Хвост ревью R-W2-STDIN §4: отдельная проба «эхо не пишет историю» ───────────────

    // Прежние проверки («ни UserMessageMessage, ни баллона») не ловили мутацию «эхо уходит в
    // HandleUserMessageAsync»: обычный строковый user-текст там ничего не публикует. Здесь —
    // эхо нашей добавки в форме content, которую HandleUserMessageAsync ТРАНСЛИРУЕТ в ленту
    // (массив с tool_result): если эхо-гейт снят — в ленте появляется ToolResultMessage,
    // т.е. эхо порождает трансляцию, которой не должно быть (историю пишет приём, не эхо).
    [Fact]
    public async Task SteerEcho_IsNotTranslatedAsUserMessage()
    {
        var h = NewHarness();
        var id = NewSteerId();
        const string text = "уточнение с tool_result-эхом";
        (await h.Session.TrySteerAsync(text, id)).Should().Be(SteerOutcome.Accepted);

        await Drive(h.Session, h.Run,
            $$"""{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"tu-echo","content":"done"}]},"uuid":"{{id}}","isReplay":true}""");

        h.Session.HasSteerEcho(id).Should().BeTrue("эхо нашей добавки опознано");
        h.Sent.Should().NotContain(m => m is ToolResultMessage,
            "эхо не идёт путём user-сообщения: ни трансляции, ни истории эха");
        h.Sent.Should().BeEmpty();
    }

    // ── Хвост ревью R-W2-STDIN §1: читатель не ждёт `_stdinLock` ────────────────────────

    // Писатель держит `_stdinLock` и не отпускает его: цикл чтения stdout (эхо-познаватель,
    // primary result) обязан пройти и не зависнуть — раньше эти пути брали лок синхронно, и
    // писатель на полном pipe + читатель за локом давали цикл (ревью R-W2-STDIN §1).
    [Fact]
    public async Task ReaderPaths_ProceedWhileStdinLockHeld()
    {
        var h = NewHarness();
        var id = NewSteerId();
        (await h.Session.TrySteerAsync("уточнение под занятым локом", id)).Should().Be(SteerOutcome.Accepted);

        var stdinLock = (SemaphoreSlim)typeof(ClaudeSession)
            .GetField("_stdinLock", BindingFlags.NonPublic | BindingFlags.Instance)!.GetValue(h.Session)!;
        await stdinLock.WaitAsync(); // писатель занял лок и держит его
        try
        {
            await Drive(h.Session, h.Run, EchoOf(id, "уточнение под занятым локом"))
                .WaitAsync(TimeSpan.FromSeconds(5));
            h.Session.HasSteerEcho(id).Should().BeTrue("эхо опознано и при занятом локе писателя");

            await Drive(h.Session, h.Run, PrimaryResult).WaitAsync(TimeSpan.FromSeconds(5));
            Field<bool>(h.Run, "TurnDone").Should().BeTrue("primary разобран: reader не ждал лок");
            Field<bool>(h.Run, "StdinClosed").Should().BeFalse(
                "недоказанная добавка держит stdin — это решение не требует лока");
        }
        finally { stdinLock.Release(); }
    }

    // ── Очередь CLI: наша добавка — доставка основному агенту ───────────────────────────

    [Fact]
    public void QueueOperation_CountsOurMidTurnAddition_AsDeliveryToMainAgent()
    {
        const string text = "наша добавка";
        var queue = new List<string>();
        using var enq = JsonDocument.Parse(QueueOp("enqueue", text, NewSteerId()));
        using var rem = JsonDocument.Parse(QueueOp("remove", text, NewSteerId()));

        // Без познавателя — как раньше: наше сообщение в очередь не считается
        MainTranscriptTailer.ApplyQueueOperation(queue, enq.RootElement);
        queue.Should().BeEmpty();

        // С познавателем — считается: не впитанная ходом добавка держит живой stdin
        MainTranscriptTailer.ApplyQueueOperation(queue, enq.RootElement, c => c == text);
        queue.Should().Equal(text);
        MainTranscriptTailer.IsDeliveryToMainAgent(text, c => c == text).Should().BeTrue();

        // remove — впитана: учёт снимается, иначе прогон держал бы stdin навсегда
        MainTranscriptTailer.ApplyQueueOperation(queue, rem.RootElement, c => c == text);
        queue.Should().BeEmpty();
    }

    // ── Сторож продуктовых значений ─────────────────────────────────────────────────────

    [Fact]
    public void ОкноСтартаПродолжения_Прежнее_ИНовыйЭкземплярЕгоНеМеняет()
    {
        ClaudeSession.DefaultContinuationStartGrace.Should().Be(TimeSpan.FromMinutes(2),
            "окно старта продолжения и конец эпизода уточнения — одно и то же число");
        // Тестовое сокращение действует только на свой экземпляр: новый — продуктовое значение
        var h = NewHarness();
        typeof(ClaudeSession).GetField("_continuationStartGrace",
                BindingFlags.NonPublic | BindingFlags.Instance)!.GetValue(h.Session)
            .Should().Be(TimeSpan.FromMinutes(2), "новый экземпляр получает продуктовое окно");
        var h2 = NewHarness();
        h2.Session.SetContinuationStartGraceForTests(TimeSpan.FromMilliseconds(100));
        typeof(ClaudeSession).GetField("_continuationStartGrace",
                BindingFlags.NonPublic | BindingFlags.Instance)!
            .GetValue(h2.Session).Should().Be(TimeSpan.FromMilliseconds(100));
    }

    // ── R1-3. Fenced-шов: добавка привязана к номеру ХОДА ───────────────────────────────

    // Номер хода — единственная привязка добавки там, где awaited-ожидателя нет (auto-ход
    // исполнителя). Проверка и запись идут под одним _stdinLock, поэтому устаревший номер не
    // может попасть в следующий ход. Обе половины сверки проверяются по отдельности:
    //  • A: expected == run.LastTurnSeq, но != SubmittedTurnSeq — только сверка с номером
    //       сессии не пускает запись;
    //  • B: expected == SubmittedTurnSeq, но != run.LastTurnSeq — только сверка с номером
    //       прогона не пускает запись.
    // Мутация, убирающая любую из этих сверок, красит тест: оставшаяся половина совпадает,
    // строка ушла бы в stdin.
    [Fact]
    public async Task ClaudeSession_FencedSteer_TurnSeqMismatch_NoWrite()
    {
        var h = NewHarness();
        SessionField(h.Session, "_turnSeq", 5L);
        var fenced = (ITurnFencedSteeringAdapter)h.Session;

        // A: прогон принял ход №6, а сессия последним отдавала №5 — номер 6 не её.
        SetField(h.Run, "LastTurnSeq", 6L);
        (await fenced.TrySteerAsync("добавка будущего хода", NewSteerId(), 6L))
            .Should().Be(SteerOutcome.TurnEnded, "SubmittedTurnSeq не совпал с предъявленным номером");

        // B: сессия отдавала №5, прогон принял другой ход №6 — номер 5 не его.
        (await fenced.TrySteerAsync("добавка прошлого хода", NewSteerId(), 5L))
            .Should().Be(SteerOutcome.TurnEnded, "run.LastTurnSeq не совпал с предъявленным номером");

        (await h.Cli.ReadLinesAsync(1, TimeSpan.FromMilliseconds(300)))
            .Should().BeEmpty("mismatch — TurnEnded до записи, в stdin не ушло ничего");

        // Все три номера совпали — обычное принятие: без положительного пути тест краснел бы
        // и на «всегда TurnEnded», ничего не доказывая.
        SetField(h.Run, "LastTurnSeq", 5L);
        var acceptedId = NewSteerId();
        (await fenced.TrySteerAsync("добавка в свой ход", acceptedId, 5L))
            .Should().Be(SteerOutcome.Accepted);
        var lines = await h.Cli.ReadLinesAsync(1, TimeSpan.FromSeconds(10));
        lines.Should().ContainSingle();
        using var doc = JsonDocument.Parse(lines[0]);
        doc.RootElement.GetProperty("uuid").GetString().Should().Be(acceptedId);
        Field<long>(h.Run, "LastTurnSeq").Should().Be(5L, "уточнение ход не начинает и номер не меняет");
    }
}
