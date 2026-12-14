using System.Diagnostics;
using System.Reflection;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Claude;
using FluentAssertions;
using Xunit;

namespace ClaudeHomeServer.Tests.Services.Harness;

// H2R (эпик «Сменные харнессы», шаг после H2A/H2B): воспроизводимый эталон Claude Code 2.1.345.
//
// Что здесь проверяется и почему так:
//   • c1 — по четыре инварианта (дельта/итог, результат/EOF, вопрос/прерывание,
//     resume/неизвестный ID) в claude-baseline.json лежат ДВЕ независимые трассы реального CLI
//     на локальных заглушках. Тест заменяет переменные ID/время/корень прогона и требует
//     побитового совпадения нормализованных событий и чисел действий; отдельно — версия, SHA,
//     шаги воспроизведения, ноль секретов и ноль оставшихся дочерних процессов.
//   • c2 — на каждый из 12 пунктов §5 плана есть статус с трассой/тестом или причиной
//     отсутствия доказательства; счётчики сверяются с контрольным журналом H2B, а недоступное
//     значение остаётся null, а не нулём.
//   • c3 — BaselineCase (маршрут ServerMessage по записи) и BaselineRace (конкурентная
//     публикация эталона: поздний EOF первой попытки во время второй) зелёные; мутация
//     «разрешить старый EOF» обязана красить BaselineRace.
//   • c4 — сравнение умолчаний и документированного приватного режима Claude Code: у каждой
//     строки либо наблюдение в трассе, либо честное «не проверено»; отсутствие режима или
//     наблюдения успехом не считается.
//
// Границы шага: эталон снят офлайн (Testing-подобный изолированный прогон, пустой временный
// HOME/CLAUDE_CONFIG_DIR на прогон, локальная SSE-заглушка, network namespace без внешнего
// маршрута). Тесты ничего не запускают и в сеть не ходят: они читают зафиксированный артефакт.
// Белый ящик ClaudeSession (ProcessLineAsync/CliRun) — тот же приём, что в Llm.Tests-образцах
// ClaudeSessionReplayEchoCorrelationTests и ClaudeSessionPendingControlDeathTests.

public sealed class ClaudeBaselineTests
{
    private static readonly string[] CaseKeys =
        ["delta-total", "result-eof", "question-interrupt", "resume-unknown-id"];

    private static readonly string[] AllowedStatuses =
        ["пройдено", "дефект", "не поддерживается", "заблокировано", "не проверено"];

    // Переменные поля трассы: ID прогона, время, каталог стенда. Всё остальное — смысл события.
    private static readonly HashSet<string> VolatileKeys = new(StringComparer.Ordinal)
    {
        "session_id", "uuid", "parent_tool_use_id", "written_at", "timestamp", "request_id",
        "duration_ms", "duration_api_ms", "ttft_ms", "ttft_stream_ms", "time_to_request_ms",
        "first_content_frame_ms", "retry_delay_ms", "total_cost_usd", "costUSD", "duration",
        "cwd", "original_cwd", "memory_paths", "messaging_socket_path", "api_message_id",
        "started_at", "ended_at",
    };

    private static readonly Regex UuidRe = new(
        "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}",
        RegexOptions.Compiled | RegexOptions.IgnoreCase);
    private static readonly Regex IsoRe = new(
        @"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z", RegexOptions.Compiled);
    private static readonly Regex RootRe = new(@"/tmp/h2r/[^""\s]+", RegexOptions.Compiled);

    // Секреты и персональные данные, которых в эталоне быть не должно.
    private static readonly (string Name, Regex Pattern)[] SecretPatterns =
    [
        ("anthropic-ключ", new(@"sk-ant-[A-Za-z0-9_\-]{16,}", RegexOptions.Compiled)),
        ("sk-ключ", new(@"\bsk-[A-Za-z0-9]{20,}", RegexOptions.Compiled)),
        ("github-токен", new(@"gh[pousr]_[A-Za-z0-9]{20,}", RegexOptions.Compiled)),
        ("aws-ключ", new(@"AKIA[0-9A-Z]{16}", RegexOptions.Compiled)),
        ("приватный ключ", new(@"-----BEGIN [A-Z ]*PRIVATE KEY-----", RegexOptions.Compiled)),
        ("почта", new(@"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}", RegexOptions.Compiled)),
        ("телефон", new(@"\+7\d{10}", RegexOptions.Compiled)),
    ];

    private static readonly Lazy<string> BaselineText = new(() =>
    {
        var assembly = typeof(ClaudeBaselineTests).Assembly;
        var name = assembly.GetManifestResourceNames()
            .Single(n => n.EndsWith("Services.Harness.claude-baseline.json", StringComparison.Ordinal));
        using var stream = assembly.GetManifestResourceStream(name)!;
        using var reader = new StreamReader(stream);
        return reader.ReadToEnd();
    });

    private static readonly Lazy<JsonNode> BaselineRoot = new(() => JsonNode.Parse(BaselineText.Value)!);

    // --- c1: две трассы одного кейса совпадают после замены ID/времени ---

    [Theory]
    [InlineData("delta-total")]
    [InlineData("result-eof")]
    [InlineData("question-interrupt")]
    [InlineData("resume-unknown-id")]
    public void BaselineCase_ПарыПрогонов_ОдинаковыеНормализованныеСобытияИЧислаДействий(string path)
    {
        var runs = Runs(Case(path));
        runs.Should().HaveCount(2, "на каждый инвариант снимаются две независимые трассы");

        var first = NormalizedEvents(runs[0]);
        var second = NormalizedEvents(runs[1]);

        first.Should().Equal(second,
            "после замены переменных ID/времени/корня две трассы обязаны совпасть событие в событие");
        EventCounts(first).Should().BeEquivalentTo(EventCounts(second),
            "числа действий (кадры, ответы, вопросы, результаты) обязаны совпасть");
        JournalCounts(runs[0]).Should().BeEquivalentTo(JournalCounts(runs[1]),
            "контрольный журнал заглушки тоже обязан совпасть по видам записей");

        runs[0]["exitCode"]!.GetValue<int>().Should().Be(runs[1]["exitCode"]!.GetValue<int>());
        runs[0]["resultSeen"]!.GetValue<bool>().Should().BeTrue("терминальный result обязан быть до EOF");
        runs[1]["resultSeen"]!.GetValue<bool>().Should().BeTrue();
        Normalize(runs[0]["controlRequests"])!.ToJsonString()
            .Should().Be(Normalize(runs[1]["controlRequests"])!.ToJsonString());

        // Явные числа действий по кейсу: регрессия сценария не должна проходить незамеченной.
        var journal = JournalCounts(runs[0]);
        var requests = journal.GetValueOrDefault("request");
        var results = EventCounts(first).GetValueOrDefault("result/success")
                      + EventCounts(first).GetValueOrDefault("result/error_during_execution");
        switch (path)
        {
            case "delta-total":
                requests.Should().Be(1);
                results.Should().Be(1);
                EventCounts(first).GetValueOrDefault("stream_event/content_block_delta").Should().Be(1);
                break;
            case "result-eof":
                requests.Should().Be(2, "обрыв потока — это повторная попытка модели");
                results.Should().Be(1, "у хода ровно один терминальный result");
                EventCounts(first).GetValueOrDefault("system/api_retry").Should().Be(1);
                break;
            case "question-interrupt":
                requests.Should().Be(1);
                results.Should().Be(1);
                EventCounts(first).GetValueOrDefault("control_request").Should().Be(1);
                EventCounts(first).GetValueOrDefault("control_cancel_request").Should().Be(1);
                break;
            case "resume-unknown-id":
                requests.Should().Be(0, "неизвестный ID — отказ до запроса к модели");
                results.Should().Be(1);
                runs[0]["exitCode"]!.GetValue<int>().Should().Be(1);
                break;
        }
    }

    // --- c1: метаданные, ноль секретов, ноль оставшихся дочерних процессов ---

    [Fact]
    public void Baseline_Метаданные_ВерсияSHAШагиВоспроизведения_БезСекретовИСирот()
    {
        var doc = BaselineRoot.Value;
        var code = doc["claudeCode"]!;
        code["version"]!.GetValue<string>().Should().Be("2.1.345");
        code["sha256"]!.GetValue<string>().Should()
            .Be("ae700e8ead0ca546017716bb07d708b13647de63e0cb9218eed14f3ec59139d6",
                "SHA256 артефакта зафиксирован снимком H2A");
        code["buildIdSha1"]!.GetValue<string>().Should().Be("559e71cb5d1f566d49366b11da2b22ce1c665ed9");
        code["repoCommit"]!.GetValue<string>().Should().HaveLength(40);
        code["path"]!.GetValue<string>().Should().EndWith("/2.1.345");

        var reproduction = doc["reproduction"]!;
        reproduction["steps"]!.AsArray().Count.Should().BeGreaterOrEqualTo(8,
            "шаги воспроизведения обязаны быть полными");
        var invocation = reproduction["invocation"]!.AsArray()
            .Select(x => x!.GetValue<string>()).ToArray();
        invocation.Should().Contain(["--print", "--output-format", "stream-json", "--input-format", "stream-json",
            "--include-partial-messages", "--permission-prompt-tool", "stdio", "--model", "stub-model"]);
        reproduction["isolation"]!.GetValue<string>().Should().Contain("unshare -n");
        reproduction["env"]!["ANTHROPIC_BASE_URL"]!.GetValue<string>().Should().Contain("127.0.0.1");

        var stand = doc["stand"]!;
        stand["admission"]!.GetValue<string>().Should().Contain("H2A");
        stand["network"]!.GetValue<string>().Should().Contain("loopback");
        stand["ccsRestarts"]!.GetValue<int>().Should().Be(0);
        stand["history"]!.GetValue<string>().Should().Be("нет");

        foreach (var key in CaseKeys)
        {
            foreach (var run in Runs(Case(key)))
            {
                run["exitCode"]!.GetValue<int?>().Should().NotBeNull();
                run["resultSeen"]!.GetValue<bool>().Should().BeTrue(key);
                run["events"]!.AsArray().Should().NotBeEmpty(key);
                run["descendantsSeen"]!.AsArray().Should().BeEmpty(
                    "CLI не порождал дочерних процессов в эталонных прогонах");
                run["descendantsAliveAtExit"]!.AsArray().Should().BeEmpty(
                    "после прогона не остаётся ни одного дочернего процесса");
                run["stdoutSha256"]!.GetValue<string>().Should().MatchRegex("^[0-9a-f]{64}$");
            }
        }

        var text = BaselineText.Value;
        foreach (var (name, pattern) in SecretPatterns)
            pattern.IsMatch(text).Should().BeFalse($"эталон не должен содержать: {name}");
        text.Should().NotContain("MARKER-");
        text.Should().NotContain("CLAUDE_CODE_OAUTH_TOKEN");
        text.Should().NotContain("ANTHROPIC_AUTH_TOKEN");
    }

    // --- c3 (BaselineCase): запись реального CLI ведёт к тем же ServerMessage-инвариантам ---

    [Theory]
    [InlineData("delta-total")]
    [InlineData("result-eof")]
    [InlineData("question-interrupt")]
    [InlineData("resume-unknown-id")]
    public async Task BaselineCase_ЗаписьЭталона_ДаётОжидаемыйМаршрутServerMessage(string path)
    {
        var run = Runs(Case(path))[0];
        var (session, sent, cliRun, process) = NewReplay();
        try
        {
            await ReplayAsync(session, cliRun, run["events"]!.AsArray());
            var done = TurnDone(cliRun);

            switch (path)
            {
                case "delta-total":
                {
                    sent.OfType<SessionStartedMessage>().Should().ContainSingle("старт виден по init");
                    var text = string.Concat(sent.OfType<TextDeltaMessage>().Select(m => m.Text));
                    text.Should().Contain("Эталонная трасса");
                    var result = sent.OfType<ResultMessage>().Should().ContainSingle().Subject;
                    result.Subtype.Should().Be("success");
                    result.NumTurns.Should().Be(1);
                    result.Usage!.InputTokens.Should().Be(12, "итог обязан нести usage модели");
                    result.Usage.OutputTokens.Should().Be(7);
                    done.Should().BeTrue("дельта/итог завершают ход только своим result");
                    break;
                }
                case "result-eof":
                {
                    sent.OfType<ApiRetryMessage>().Should().ContainSingle(
                        "обрыв потока без message_stop виден как повтор провайдера").Which.Attempt.Should().Be(1);
                    sent.OfType<ResultMessage>().Should().ContainSingle(
                        "повтор не должен давать второй терминальный result");
                    sent.OfType<ErrorMessage>().Should().BeEmpty("повтор завершился успехом");
                    done.Should().BeTrue();
                    break;
                }
                case "question-interrupt":
                {
                    var question = sent.OfType<AskQuestionMessage>().Should().ContainSingle(
                        "вопрос с вариантами приходит отдельной карточкой").Subject;
                    question.ToolUseId.Should().Be("toolu_h2r_ask");
                    using (var input = JsonDocument.Parse(JsonSerializer.Serialize(question.Input)))
                        input.RootElement.GetProperty("questions")[0].GetProperty("question").GetString()
                            .Should().Be("Продолжать проверку?");

                    var error = sent.OfType<ErrorMessage>().Should().ContainSingle(
                        "прерывание при ожидании разрешения обязано дойти до человека").Subject;
                    error.ExpectResultFollows.Should().BeTrue();

                    var result = sent.OfType<ResultMessage>().Should().ContainSingle().Subject;
                    result.Subtype.Should().Be("error_during_execution");
                    result.NumTurns.Should().Be(3);
                    result.PermissionDenials.Should().Contain("AskUserQuestion");
                    done.Should().BeTrue();
                    break;
                }
                case "resume-unknown-id":
                {
                    sent.OfType<SessionStartedMessage>().Should().BeEmpty(
                        "неизвестный ID отказывает до init");
                    var error = sent.OfType<ErrorMessage>().Should().ContainSingle(
                        "отказ resume обязан быть читаемым, а не пустым ходом").Subject;
                    error.Text.Should().Be(TurnFailureText.ResumeTranscriptMissing);
                    error.Details.Should().Contain("No conversation found");

                    var result = sent.OfType<ResultMessage>().Should().ContainSingle().Subject;
                    result.Subtype.Should().Be("error_during_execution");
                    result.NumTurns.Should().Be(0);
                    result.Usage.Should().NotBeNull();
                    result.Usage!.InputTokens.Should().Be(0, "это действительный ноль: ход не вызывал модель");
                    done.Should().BeTrue();
                    break;
                }
            }
        }
        finally
        {
            // Процесс в реплее не запускается: закрываем дескриптор без гонки с уборкой сессии.
            try { process.Dispose(); } catch (InvalidOperationException) { }
        }
    }

    // --- c2: счётчики сверены с журналом H2B, недоступное значение — null, а не ноль ---

    [Fact]
    public async Task BaselineCounters_СвереныСЖурналомH2B_ПропускиНеНули()
    {
        foreach (var key in CaseKeys)
        {
            var run = Runs(Case(key))[0];
            var journal = run["journal"]!.AsArray();
            var requests = journal.Count(e => e!["kind"]!.GetValue<string>() == "request");
            var terminals = journal.Count(e =>
                e!["kind"]!.GetValue<string>() is "complete" or "abort");
            terminals.Should().Be(requests, $"{key}: у каждой попытки модели есть исход в журнале");

            var messageStarts = run["events"]!.AsArray().Count(e =>
                e!["type"]!.GetValue<string>() == "stream_event"
                && e["event"]?["type"]?.GetValue<string>() == "message_start");
            messageStarts.Should().Be(requests, $"{key}: каждый запрос к модели виден как message_start");
        }

        var deltaResult = Runs(Case("delta-total"))[0]["events"]!.AsArray()
            .Last(e => e!["type"]!.GetValue<string>() == "result")!;
        deltaResult["usage"]!["input_tokens"]!.GetValue<long>().Should().Be(12);
        deltaResult["usage"]!["output_tokens"]!.GetValue<long>().Should().Be(7);

        var resumeResult = Runs(Case("resume-unknown-id"))[0]["events"]!.AsArray()
            .Last(e => e!["type"]!.GetValue<string>() == "result")!;
        resumeResult["num_turns"]!.GetValue<int>().Should().Be(0);
        resumeResult["usage"].Should().NotBeNull("нулевой usage действителен, но он обязан присутствовать");
        resumeResult["usage"]!["input_tokens"]!.GetValue<long>().Should().Be(0);

        // H2B: неизвестное usage — это null с флагом UsageUnknown, а не ноль. Сверяем на том же
        // контрольном журнале фикстуры, который H2R использует как эталон учёта.
        await using var fixture = new HarnessFixture();
        var token = fixture.StartTurn("qwen");
        var unknown = await fixture.SendModelAsync(token, "baseline-unknown-usage", "unknown-usage");
        await unknown.Content.ReadAsStringAsync();
        var unknownSnapshot = fixture.Counters.Snapshot();
        unknownSnapshot.UsageUnknown.Should().BeTrue();
        unknownSnapshot.UsageInputTokens.Should().BeNull("пропуск не превращается в ноль");
        unknownSnapshot.UsageOutputTokens.Should().BeNull();

        var success = await fixture.SendModelAsync(token, "baseline-known-usage", "success");
        await success.Content.ReadAsStringAsync();
        var knownSnapshot = fixture.Counters.Snapshot();
        knownSnapshot.UsageUnknown.Should().BeFalse();
        knownSnapshot.UsageInputTokens.Should().Be(10);
        knownSnapshot.UsageOutputTokens.Should().Be(5);
    }

    // --- c2: 12 пунктов §5 — статус, доказательство или причина отсутствия ---

    [Fact]
    public void BaselineMatrix_ДвенадцатьПунктовРаздела5_СтатусСДоказательством()
    {
        var points = BaselineRoot.Value["matrix"]!["points"]!.AsArray();
        points.Should().HaveCount(12);

        for (var i = 0; i < points.Count; i++)
        {
            var point = points[i]!;
            point["id"]!.GetValue<int>().Should().Be(i + 1);
            point["title"]!.GetValue<string>().Should().NotBeNullOrWhiteSpace();
            var status = point["status"]!.GetValue<string>();
            AllowedStatuses.Should().Contain(status, $"пункт §5.{i + 1}: недопустимый статус");
            point["evidence"]!.GetValue<string>().Should().NotBeNullOrWhiteSpace(
                "у статуса обязано быть свидетельство: тест, трасса или причина");
            point["h5t"]!.GetValue<string>().Should().Contain("H5T");
            var gap = point["gap"]?.GetValue<string>();
            if (status == "пройдено")
                gap.Should().BeNullOrWhiteSpace("у пройденного пункта не бывает пробела");
            else
                gap.Should().NotBeNullOrWhiteSpace(
                    "непройденный пункт обязан назвать причину отсутствия доказательства");
        }

        points.Count(p => p!["status"]!.GetValue<string>() == "пройдено")
            .Should().BeGreaterOrEqualTo(1, "эталон обязан подтверждать хотя бы поток/обрыв и финал");
    }

    // --- c4: умолчания и приватный режим; отсутствие наблюдения — не успех ---

    [Fact]
    public void ClaudeProfile_УмолчанияИПриватныйРежим_НаблюдениеНеСчитаетсяУспехом()
    {
        var profile = BaselineRoot.Value["claudeCodeProfile"]!;
        var scenarios = profile["scenarios"]!.AsArray();
        var classifications = profile["classifications"]!.AsArray();

        scenarios.Select(s => s!["id"]!.GetValue<string>()).Should().BeEquivalentTo(
            ["cold-start-idle", "request", "mcp", "skills", "subagent", "compression",
             "failure", "termination-resume"]);
        classifications.Select(c => c!["id"]!.GetValue<string>()).Should().BeEquivalentTo(
            ["auth", "updates", "catalogs", "analytics", "error-reports", "user-network-tools"]);

        foreach (var row in scenarios.Concat(classifications))
        {
            var id = row!["id"]!.GetValue<string>();
            row["default"]!.GetValue<string>().Should().NotBeNullOrWhiteSpace(id);
            row["privateMode"]!.GetValue<string>().Should().NotBeNullOrWhiteSpace(id);
            row["status"]!.GetValue<string>().Should().BeOneOf(AllowedStatuses, id);
            row["evidence"]!.GetValue<string>().Should().NotBeNullOrWhiteSpace(id);
            if (!row["observed"]!.GetValue<bool>())
                row["status"]!.GetValue<string>().Should().NotBe("пройдено",
                    $"«{id}»: отсутствие наблюдения успехом не считается");
        }

        profile["rule"]!.GetValue<string>().Should().Contain("не считается");
        profile["destinations"]!["external"]!.GetValue<string>().Should()
            .Contain("не наблюдались")
            .And.Contain("неизвестен");

        // Сверка профиля с самими трассами: init подтверждает версию, источник ключа и флаги
        // приватного режима; MCP в эталонных прогонах не подключался.
        foreach (var key in CaseKeys)
        {
            foreach (var run in Runs(Case(key)))
            {
                var init = run["events"]!.AsArray().FirstOrDefault(e =>
                    e!["type"]!.GetValue<string>() == "system"
                    && e["subtype"]?.GetValue<string>() == "init");
                if (init is null) continue;
                init["claude_code_version"]!.GetValue<string>().Should().Be("2.1.345");
                init["apiKeySource"]!.GetValue<string>().Should().Be("ANTHROPIC_API_KEY");
                init["analytics_disabled"]!.GetValue<bool>().Should().BeTrue(
                    "в эталоне включён документированный приватный режим");
                init["product_feedback_disabled"]!.GetValue<bool>().Should().BeTrue();
                init["mcp_servers"]!.AsArray().Should().BeEmpty(key);
            }
        }
    }

    // --- c3 (BaselineRace): конкурентная публикация эталона ---

    [Fact]
    public void BaselineRace_ПозднийEOFПервойПопыткиВоВремяВторой_ПрежнийЭталонЦел()
    {
        var directory = Path.Combine(Path.GetTempPath(), "claude-baseline-race-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(directory);
        try
        {
            var publisher = new BaselinePublisher(directory);
            var first = publisher.BeginAttempt("sha-1", "2.1.345");
            var second = publisher.BeginAttempt("sha-1", "2.1.345");
            first.Root.Should().NotBe(second.Root, "у каждого прогона свой временный корень");
            Directory.Exists(first.Root).Should().BeTrue();

            // Поздний EOF первой попытки приходит во время второй — публиковать его нельзя.
            var completeStale = () => publisher.Complete(first, Payload("stale"));
            completeStale.Should().Throw<InvalidOperationException>().WithMessage("*Поздний EOF*");
            File.Exists(Path.Combine(directory, "baseline.json")).Should().BeFalse(
                "до завершения актуальной попытки публикации нет");

            var target = publisher.Complete(second, Payload("current"));
            File.ReadAllText(target).Should().Contain("current");
            Directory.GetFiles(directory, "*.tmp-*").Should().BeEmpty(
                "атомарная замена не оставляет временных файлов");

            // Чужая ревизия (другой SHA при той же версии) отклоняется, прежний эталон цел.
            var before = File.ReadAllBytes(target);
            var foreign = publisher.BeginAttempt("sha-2", "2.1.345");
            var completeForeign = () => publisher.Complete(foreign, Payload("foreign", sha: "sha-2"));
            completeForeign.Should().Throw<InvalidOperationException>().WithMessage("*Чужая ревизия*");
            File.ReadAllBytes(target).Should().Equal(before);

            // Неполная пара (нет результата/событий) не публикуется; прежний эталон цел.
            var incomplete = publisher.BeginAttempt("sha-1", "2.1.345");
            var completeIncomplete = () => publisher.Complete(incomplete,
                """{"cases":{"delta-total":{"runs":[{"resultSeen":false,"exitCode":null,"events":[]}]}}}""");
            completeIncomplete.Should().Throw<InvalidOperationException>().WithMessage("*Неполный*");
            File.ReadAllBytes(target).Should().Equal(before);

            publisher.ReadRevision().Should().Be(("2.1.345", "sha-1"));
        }
        finally
        {
            try { Directory.Delete(directory, recursive: true); } catch { /* временный корень */ }
        }
    }

    private static string Payload(string marker, string sha = "sha-1", string version = "2.1.345")
    {
        static JsonObject Run(string m) => new()
        {
            ["resultSeen"] = true,
            ["exitCode"] = 0,
            ["events"] = new JsonArray(new JsonObject { ["type"] = "result", ["marker"] = m }),
        };
        return new JsonObject
        {
            ["claudeCode"] = new JsonObject { ["version"] = version, ["sha"] = sha },
            ["cases"] = new JsonObject
            {
                ["delta-total"] = new JsonObject { ["runs"] = new JsonArray(Run(marker), Run(marker)) },
            },
        }.ToJsonString();
    }

    /// <summary>Публикация эталона: только завершённые пары, атомарно, по ревизии version+SHA.
    /// Поздний EOF устаревшей попытки отклоняется по номеру поколения — иначе результат первого
    /// прогона затирал бы второй. Сбой любой проверки оставляет прежний эталон нетронутым.</summary>
    private sealed class BaselinePublisher(string directory)
    {
        private int _generation;

        public sealed record Attempt(int Generation, string Sha, string Version, string Root);

        public Attempt BeginAttempt(string sha, string version)
        {
            var generation = Interlocked.Increment(ref _generation);
            var root = Path.Combine(directory, "attempt-" + generation);
            Directory.CreateDirectory(root);
            return new Attempt(generation, sha, version, root);
        }

        public string Complete(Attempt attempt, string payload)
        {
            // Порядок важен: устаревшая попытка отклоняется ДО проверки полноты — иначе
            // мутация «разрешить старый EOF» маскировалась бы отказом по неполноте.
            var current = Volatile.Read(ref _generation);
            if (attempt.Generation != current)
                throw new InvalidOperationException(
                    $"Поздний EOF попытки {attempt.Generation} пришёл во время {current}: публикация отклонена");
            if (string.IsNullOrWhiteSpace(attempt.Sha) || string.IsNullOrWhiteSpace(attempt.Version))
                throw new InvalidOperationException("Ревизия не указана: публикация отклонена");
            if (!IsComplete(payload))
                throw new InvalidOperationException("Неполный эталон: публикуются только завершённые пары");
            if (ReadRevision(payload) != (attempt.Version, attempt.Sha))
                throw new InvalidOperationException(
                    "Ревизия содержимого не совпадает с ревизией попытки: публикация отклонена");
            var existing = ReadRevision();
            if (existing is not null && existing != (attempt.Version, attempt.Sha))
                throw new InvalidOperationException(
                    $"Чужая ревизия {attempt.Version}/{attempt.Sha}; текущая — {existing.Value.Version}/{existing.Value.Sha}");

            var target = Path.Combine(directory, "baseline.json");
            var tmp = target + ".tmp-" + attempt.Generation;
            File.WriteAllText(tmp, payload);
            using (var fs = new FileStream(tmp, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
                fs.Flush(flushToDisk: true);
            File.Move(tmp, target, overwrite: true);
            return target;
        }

        public (string Version, string Sha)? ReadRevision()
        {
            var target = Path.Combine(directory, "baseline.json");
            return File.Exists(target) ? ReadRevision(File.ReadAllText(target)) : null;
        }

        private static (string Version, string Sha)? ReadRevision(string payload)
        {
            try
            {
                using var doc = JsonDocument.Parse(payload);
                var code = doc.RootElement.GetProperty("claudeCode");
                return (code.GetProperty("version").GetString()!, code.GetProperty("sha").GetString()!);
            }
            catch (Exception ex) when (ex is JsonException or KeyNotFoundException or InvalidOperationException)
            {
                return null;
            }
        }

        // Только завершённое: хотя бы один кейс, в каждом — две пары, у каждой есть код выхода,
        // result до EOF и хотя бы одно событие.
        private static bool IsComplete(string payload)
        {
            try
            {
                using var doc = JsonDocument.Parse(payload);
                if (!doc.RootElement.TryGetProperty("claudeCode", out var code)
                    || !code.TryGetProperty("version", out _) || !code.TryGetProperty("sha", out _))
                    return false;
                if (!doc.RootElement.TryGetProperty("cases", out var cases)
                    || cases.ValueKind != JsonValueKind.Object || !cases.EnumerateObject().Any())
                    return false;
                foreach (var c in cases.EnumerateObject())
                {
                    if (!c.Value.TryGetProperty("runs", out var runs)
                        || runs.ValueKind != JsonValueKind.Array || runs.GetArrayLength() < 2)
                        return false;
                    foreach (var run in runs.EnumerateArray())
                    {
                        if (run.GetProperty("resultSeen").GetBoolean() is false) return false;
                        if (run.GetProperty("exitCode").ValueKind == JsonValueKind.Null) return false;
                        if (run.GetProperty("events").GetArrayLength() == 0) return false;
                    }
                }
                return true;
            }
            catch (JsonException)
            {
                return false;
            }
        }
    }

    // --- Белый ящик ClaudeSession: тот же приём, что в Llm.Tests-образцах ---

    private static readonly Type CliRunType =
        typeof(ClaudeSession).GetNestedType("CliRun", BindingFlags.NonPublic)!;

    private static readonly MethodInfo ProcessLineAsyncMethod =
        typeof(ClaudeSession).GetMethod("ProcessLineAsync", BindingFlags.NonPublic | BindingFlags.Instance)!;

    private static (ClaudeSession Session, List<ServerMessage> Sent, object Run, Process Process) NewReplay()
    {
        var sent = new List<ServerMessage>();
        var context = new LlmSessionContext(
            RootPath: Path.GetTempPath(),
            OnMessage: msg => { lock (sent) sent.Add(msg); return Task.CompletedTask; },
            RawSystemPrompt: null,
            BuiltInSystemPrompt: ClaudeHomeServer.Services.ProjectManager.BuiltInSystemPrompt,
            PermissionRules: null,
            TasksMcp: null,
            // Трассы сняты вне CCS: наблюдателей транскриптов и запусков в реплее быть не должно.
            TranscriptOnServer: false,
            Launcher: LocalProcessRunner.Instance);
        var session = new ClaudeSession(new Session(), context);
        var process = new Process();
        var run = Activator.CreateInstance(CliRunType, nonPublic: true)!;
        CliRunType.GetProperty("Process")!.SetValue(run, process);
        CliRunType.GetProperty("Signature")!.SetValue(run, "claude-baseline");
        return (session, sent, run, process);
    }

    private static async Task ReplayAsync(ClaudeSession session, object run, JsonArray events)
    {
        foreach (var ev in events)
            await (Task)ProcessLineAsyncMethod.Invoke(session, [run, ev!.ToJsonString()])!;
    }

    private static bool TurnDone(object run) =>
        (bool)CliRunType.GetField("TurnDone")!.GetValue(run)!;

    // --- Нормализация трасс: переменные ID, время и корень стенда ---

    private static JsonNode Case(string key) => BaselineRoot.Value["cases"]![key]!;

    private static JsonNode[] Runs(JsonNode caseNode) =>
        caseNode["runs"]!.AsArray().Select(n => n!).ToArray();

    private static List<string> NormalizedEvents(JsonNode run) =>
        run["events"]!.AsArray().Select(e => Normalize(e)!.ToJsonString()).ToList();

    private static JsonNode? Normalize(JsonNode? node)
    {
        switch (node)
        {
            case JsonObject obj:
                var copy = new JsonObject();
                foreach (var (key, value) in obj.OrderBy(kv => kv.Key, StringComparer.Ordinal))
                {
                    if (VolatileKeys.Contains(key)) continue;
                    copy[key] = Normalize(value);
                }
                return copy;
            case JsonArray array:
                var result = new JsonArray();
                foreach (var item in array) result.Add(Normalize(item));
                return result;
            case JsonValue value when value.TryGetValue<string>(out var text):
                text = UuidRe.Replace(text, "<id>");
                text = IsoRe.Replace(text, "<time>");
                text = RootRe.Replace(text, "<root>");
                return JsonValue.Create(text);
            case JsonValue value:
                return value.DeepClone();
            default:
                return null;
        }
    }

    private static SortedDictionary<string, int> EventCounts(IEnumerable<string> normalized)
    {
        var counts = new SortedDictionary<string, int>(StringComparer.Ordinal);
        foreach (var text in normalized)
        {
            var node = JsonNode.Parse(text)!;
            var key = node["type"]!.GetValue<string>();
            if (node["subtype"] is { } subtype) key += "/" + subtype.GetValue<string>();
            if (node["event"]?["type"] is { } eventType) key += "/" + eventType.GetValue<string>();
            counts[key] = counts.GetValueOrDefault(key) + 1;
        }
        return counts;
    }

    private static SortedDictionary<string, int> JournalCounts(JsonNode run)
    {
        var counts = new SortedDictionary<string, int>(StringComparer.Ordinal);
        foreach (var entry in run["journal"]!.AsArray())
        {
            var kind = entry!["kind"]!.GetValue<string>();
            counts[kind] = counts.GetValueOrDefault(kind) + 1;
        }
        return counts;
    }
}
