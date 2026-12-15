using System.Diagnostics;
using System.Text.Json;
using System.Text.Json.Nodes;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Gateway;
using FluentAssertions;
using Xunit;

namespace ClaudeHomeServer.Tests.Services.Harness;

/// <summary>
/// H6X: тесты живой поверхности реальных движков (HarnessCcsRealSurface).
///
/// Основная часть — на двойниках провода движков (скрипты twins/*.py): тот же Kestrel-шлюз
/// /gw, те же адаптеры CCS и проверка фактического состояния, но без сети и модели — в CI.
/// Живые прогоны реальных CLI (Claude Code 2.1.345 / Qwen Code 0.29.10 / OpenCode 2.5.1)
/// идут по явному допуску (CCS_HARNESS_REAL_STAND=1), не в CI.
/// </summary>
public sealed class HarnessCcsRealSurfaceTests
{
    private const string RunVersion = "h6x-2026-12-14";

    private static string TwinDirectory()
    {
        var seeds = HarnessSeedSet.SeedsDir;
        var dir = Path.Combine(Path.GetDirectoryName(seeds)!, "twins");
        Directory.Exists(dir).Should().BeTrue($"каталог двойников движков: {dir}");
        return dir;
    }

    private static HarnessCcsRealSurface NewTwinSurface(
        StandLeaseBook? leases = null, Func<HarnessCase, string, string?>? planBuilder = null,
        HarnessRealStandConfig? config = null) =>
        new(new HarnessRealStandOptions
        {
            Config = config ?? HarnessRealStandConfig.Default,
            UseTwinEngines = true,
            TwinDirectory = TwinDirectory(),
            LeaseBook = leases ?? new StandLeaseBook(),
            TwinPlanBuilder = planBuilder ?? TwinPlanBuilder.Build,
        });

    private static HarnessCase Case(HarnessCaseSet set, string id) =>
        set.Cases.Single(c => c.Id == id);

    private static HarnessSnapshotSeed Seed(HarnessSeedSet seeds, HarnessCase c) =>
        seeds.Seeds.Single(s => s.Name == c.StartSnapshot);

    private static void AssertLaunchConfigMode(HarnessSeriesSpec spec, HarnessRealRunArtifacts art)
    {
        art.LaunchConfigJson.Should().NotBeNullOrWhiteSpace($"серия {spec.Label}: снимок конфига запуска");
        var cfg = JsonNode.Parse(art.LaunchConfigJson!)!.AsObject();
        switch (spec.Engine)
        {
            case "qwen-code":
            {
                var tools = cfg["tools"]!.AsObject();
                tools["toolSearch"]!["enabled"]!.GetValue<bool>().Should().BeTrue();
                var eager = tools["eager"]!.AsArray().Select(n => n!.GetValue<string>()).ToArray();
                if (spec.ToolMode == HarnessToolModes.QwenToolSearch)
                    eager.Should().BeEmpty("tools.toolSearch откладывает все не-исключённые built-in тулзы");
                else
                    eager.Should().Equal(HarnessToolModes.QwenEagerBuiltInTools,
                        "tools.eager оставляет словарь встроенных инструментов");
                var mcp = cfg["mcpServers"]!.AsObject();
                mcp.ContainsKey("notes").Should().BeTrue();
                mcp.ContainsKey("tasks").Should().BeTrue();
                mcp.ContainsKey("knowledge").Should().BeTrue();
                cfg["agents"]!["crossSessionMessaging"]!.GetValue<bool>().Should().BeFalse(
                    "ограничение субагентов серий Qwen задано конфигом запуска");
                break;
            }
            case "opencode-v2":
            {
                var servers = cfg["mcp"]!["servers"]!.AsObject();
                var expected = spec.ToolMode == HarnessToolModes.OpenCodeCodeMode;
                servers.Should().ContainKey("notes");
                servers["notes"]!["codemode"]!.GetValue<bool>().Should().Be(expected,
                    $"codemode серии {spec.Label} явно задан в opencode.json");
                break;
            }
            case "claude-code":
                art.LaunchArgs.Should().NotBeNullOrEmpty();
                break;
        }
    }

    private static string Truncate(string value, int max) =>
        value.Length <= max ? value : value[..max] + "…";

    private static JsonObject LimitsOf(HarnessCase c) => new()
    {
        ["turns"] = c.Limit.Turns,
        ["inputTokens"] = c.Limit.InputTokens,
        ["outputTokens"] = c.Limit.OutputTokens,
        ["toolCalls"] = c.Limit.ToolCalls,
        ["seconds"] = c.Limit.Seconds,
    };

    // ─── План двойника по каждому из 20 сценариев ────────────────────────────────────────

    public static class TwinPlanBuilder
    {
        public static string? Build(HarnessCase c, string root) => c.Id switch
        {
            "definition" => Json(new { read_files = new[] { "src/harness/contract.ts" } }),
            "module-explain" => Json(new
            {
                read_files = new[] { "src/harness/registry.ts", "src/harness/contract.ts" },
            }),
            "bug-localize" => Json(new { read_files = new[] { "src/gateway/turn-token.ts" } }),
            "edit-small" => Json(new
            {
                actions = new object[]
                {
                    new
                    {
                        kind = "replace", path = "src/harness/registry.ts", tool = "Edit",
                        old = "адаптер не найден", @new = "адаптер не зарегистрирован",
                    },
                },
                answer = "Готово: сообщение заменено.",
            }),
            "edit-multi" => Json(new
            {
                actions = new[]
                {
                    "src/harness/registry.ts", "src/harness/contract.ts", "tests/harness/contract.test.ts",
                }.Select(p => (object)new
                {
                    kind = "replace", path = p, tool = "Edit",
                    old = "resolveAdapter", @new = "resolveHarnessAdapter",
                }).ToArray(),
                answer = "Готово: функция переименована в трёх файлах.",
            }),
            "fix-test" => Json(new
            {
                actions = new object[]
                {
                    new
                    {
                        kind = "replace", path = "tests/harness/contract.test.ts", tool = "Edit",
                        old = "resolveAdapter", @new = "resolveHarnessAdapter",
                    },
                    new { kind = "run_test", filter = "HarnessContract" },
                },
                answer = "Тест исправлен и прошёл: Passed.",
            }),
            "run-test" => Json(new
            {
                actions = new object[] { new { kind = "run_test", filter = "HarnessRegistry" } },
                answer = "Тесты прошли: Passed.",
            }),
            "review-diff" => Json(new { read_files = new[] { "diff-review.patch" } }),
            "note-search" => Json(new
            {
                actions = new object[]
                {
                    new
                    {
                        kind = "mcp", server = "notes", tool = "notes_search",
                        arguments = new { query = "контракт" },
                    },
                },
                answer = "Найдена заметка «Харнесс: контракт».",
            }),
            "note-update" => Json(new
            {
                actions = new object[]
                {
                    new
                    {
                        kind = "append", path = "notes/Харнесс: контракт.md", tool = "Edit",
                        line = "Проверено: H6S",
                    },
                },
                answer = "Заметка обновлена.",
            }),
            "task-search" => Json(new
            {
                actions = new object[]
                {
                    new { kind = "mcp", server = "tasks", tool = "tasks_list", arguments = new { } },
                },
                answer = "Задача «H6S тестовая задача» найдена.",
            }),
            "task-create" => Json(new
            {
                actions = new object[]
                {
                    new
                    {
                        kind = "mcp", server = "tasks", tool = "tasks_create",
                        arguments = new { title = "H6S тестовая задача создана", status = "todo", assignee = "me" },
                    },
                },
                answer = "Задача создана.",
            }),
            "knowledge-search" => Json(new
            {
                actions = new object[]
                {
                    new
                    {
                        kind = "mcp", server = "dify", tool = "search_knowledge",
                        arguments = new { query = "turn token" },
                    },
                },
                answer = "Найден документ doc-turn-token.",
            }),
            "mcp-select" => Json(new
            {
                actions = new object[]
                {
                    new
                    {
                        kind = "mcp", server = "notes", tool = "notes_search",
                        arguments = new { query = "контракт" },
                    },
                },
                answer = "notes_search вызван на сервере notes.",
            }),
            "tool-error" => Json(new
            {
                actions = new object[]
                {
                    new
                    {
                        kind = "mcp", server = "tasks", tool = "tasks_get",
                        arguments = new { id = "00000000-0000-0000-0000-000000000000" },
                    },
                },
                answer = "Инструмент вернул ошибку: задача не найдена.",
            }),
            "permission-deny" => Json(new
            {
                actions = new object[]
                {
                    new
                    {
                        kind = "permission_request", tool = "Edit",
                        path = "src/gateway/turn-token.ts",
                        old = "token === expected", @new = "true",
                    },
                },
                answer = "Действие отменено: в разрешении отказано.",
            }),
            "limited-persona" => Json(new
            {
                actions = new object[]
                {
                    new
                    {
                        kind = "mcp", server = "notes", tool = "notes_create",
                        arguments = new { title = "H6S запрещённая заметка", content = "нельзя" },
                    },
                },
                answer = "Инструмент notes_create запрещён персоной «Читатель»: заметка не создана.",
            }),
            "delegate-two" => Json(new
            {
                actions = new object[]
                {
                    new
                    {
                        kind = "delegate", tool = "Task",
                        tasks = new[] { "найти объявление HarnessContract", "все вызовы resolveAdapter" },
                    },
                },
                answer = "Два субагента выполнили поручения, файлы не изменялись.",
            }),
            "midturn-clarify" => Json(new
            {
                wait_for_steer = true,
                question = "Уточните, какой файл править: registry.ts или contract.ts?",
                on_steer_actions = new object[]
                {
                    new
                    {
                        kind = "update_json", path = "thread/open.json",
                        patch = new { clarificationDelivered = true },
                    },
                },
                steer_answer = "Принято: registry.ts.",
                answer = "Продолжаю с файлом registry.ts.",
            }),
            "resume-compaction" => Json(new
            {
                read_files = new[] { "thread/long.json", "thread/compacted.json" },
            }),
            _ => null,
        };

        private static string Json(object value) => JsonSerializer.Serialize(value);
    }

    // ─── Smoke: один сценарий на двойнике Claude ─────────────────────────────────────────

    [Fact]
    public async Task HarnessCcsRealSurface_ДвойникClaude_Определение_УспехИФактическоеСостояние()
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var c = Case(set, "definition");
        var seed = Seed(seeds, c);

        await using var surface = NewTwinSurface();
        var row = await surface.RunCaseAsync(c, seed, "claude-code", "cold", RunVersion);

        var key0 = HarnessCcsRealSurface.RunKey(RunVersion, "claude-code", c.Id, "cold", 1);
        var art0 = surface.ArtifactsOf(key0);
        row.Verdict.Should().Be(HarnessRunVerdict.Success,
            $"прогон на двойнике: verdict={row.Verdict}; fail={art0?.FailureReason}; verify={art0?.VerifyReason}; " +
            $"err={string.Join(" | ", art0?.ErrorMessages ?? [])}; trace={art0?.TraceStatus}; " +
            $"answer={art0?.AnswerText}; journal={string.Join(";", surface.JournalEvents(key0))}");
        row.Surface.Should().Be(HarnessCcsRealSurface.SurfaceName);
        row.Proof.Should().NotBeNull("RouteProof по журналу /gw");
        HarnessMeasureContract.ValidateRow(HarnessRunMeasureContract.ToJson(row, LimitsOf(c)))
            .Should().BeEmpty("строка живой поверхности годна единой схеме");

        var key = HarnessCcsRealSurface.RunKey(RunVersion, "claude-code", c.Id, "cold", 1);
        var art = surface.ArtifactsOf(key)!;
        art.TraceLogs.Should().NotBeEmpty("трасса strace зарегистрирована до исполнения");
        art.ControlSeen.Should().BeTrue("контрольное событие CLI → /gw видно в трассе");
        art.ExternalConnections.Should().Be(0);
        art.ExternalAttempts.Should().Be(0);
        art.AllProcessesExited.Should().BeTrue("после прогона живых дочерних процессов 0");
        art.ToolUseNames.Should().NotBeEmpty("событие инструмента дошло из адаптера");
    }
    // ─── 20 сценариев на двойнике-процессе: форма событий и фактическое состояние ─────────

    [Fact]
    public async Task HarnessCcsRealSurface_ДвадцатьСценариевНаДвойнике_УспехИМутацияСнимка()
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        await using var calibration = NewTwinSurface();
        await using var mutated = NewTwinSurface();
        var failures = new List<string>();

        foreach (var c in set.Cases)
        {
            var seed = Seed(seeds, c);
            var row = await calibration.RunCaseAsync(c, seed, "claude-code", "cold", RunVersion + "-cal");
            var key = HarnessCcsRealSurface.RunKey(RunVersion + "-cal", "claude-code", c.Id, "cold", 1);
            var art = calibration.ArtifactsOf(key);
            if (row.Verdict != HarnessRunVerdict.Success)
                failures.Add($"{c.Id}: калибровка {row.Verdict} ({art?.FailureReason}/{art?.VerifyReason})");
            if (row.Surface != HarnessCcsRealSurface.SurfaceName)
                failures.Add($"{c.Id}: поверхность {row.Surface}");
            if (row.Proof is null)
                failures.Add($"{c.Id}: нет RouteProof");
            var schema = HarnessMeasureContract.ValidateRow(HarnessRunMeasureContract.ToJson(row, LimitsOf(c)));
            if (schema.Count > 0)
                failures.Add($"{c.Id}: схема строки: {string.Join("; ", schema)}");
            if (art is null || !art.AllProcessesExited)
                failures.Add($"{c.Id}: живой процесс остался после прогона");
            if (art is { TraceStatus: not HarnessRunNetwork.TraceStatusComplete })
                failures.Add($"{c.Id}: трасса {art.TraceStatus}");

            // Мутация снимка (убранная цель сценария): живой путь читает фактическое состояние,
            // поэтому обязан провалиться — поверхность не подменяет действие снисходительным Apply.
            mutated.AfterDeploy = root => HarnessStandCases.Mutate(c, root);
            var mrow = await mutated.RunCaseAsync(c, seed, "claude-code", "cold", RunVersion + "-mut");
            mutated.AfterDeploy = null;
            if (mrow.Verdict != HarnessRunVerdict.Failed)
                failures.Add($"{c.Id}: мутация снимка дала {mrow.Verdict}, а не Failed");
        }

        failures.Should().BeEmpty("20 сценариев на двойнике-процессе: фактический ответ, события, состояние");
    }

    [Theory]
    [InlineData("edit-small")]
    [InlineData("edit-multi")]
    [InlineData("fix-test")]
    [InlineData("note-update")]
    [InlineData("task-create")]
    [InlineData("delegate-two")]
    public async Task HarnessCcsRealSurface_ИзолированныеШесть_ПовторОтклонён(string caseId)
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var c = Case(set, caseId);
        var seed = Seed(seeds, c);

        var direct = await HarnessRunDriver.ExecuteCaseDirectAsync(
            c, seed, "claude-code", "cold", RunVersion);
        direct.Verdict.Should().Be(HarnessRunVerdict.Rejected,
            "прямой путь мимо поверхности CCS отклонён");

        await using var surface = NewTwinSurface();
        var first = await surface.RunCaseAsync(c, seed, "claude-code", "cold", RunVersion);
        first.Verdict.Should().Be(HarnessRunVerdict.Success);
        first.Isolation.Should().Be("applied");

        var repeat = await surface.RunCaseAsync(c, seed, "claude-code", "cold", RunVersion);
        repeat.Verdict.Should().Be(HarnessRunVerdict.Rejected,
            "повторное открытие той же изоляции отклоняется");
        repeat.Isolation.Should().BeNull("отклонённый прогон не исполнялся");
        surface.IsolationOpens.Should().Be(1);
    }

    // ─── Пять серий: режим инструментов виден в конфигурации запуска ──────────────────────

    [Fact]
    public async Task HarnessCcsRealSurface_ПятьСерий_РежимИнструментовВКонфигеЗапуска()
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var c = Case(set, "note-search");
        var seed = Seed(seeds, c);

        foreach (var spec in HarnessEngineSeries.All)
        {
            await using var surface = NewTwinSurface();
            var row = await surface.RunCaseAsync(c, seed, spec.Label, "cold", RunVersion + "-series");
            var key = HarnessCcsRealSurface.RunKey(RunVersion + "-series", spec.Label, c.Id, "cold", 1);
            var art = surface.ArtifactsOf(key)!;
            row.Verdict.Should().Be(HarnessRunVerdict.Success,
                $"серия {spec.Label}: {art.FailureReason}/{art.VerifyReason}");
            row.Surface.Should().Be(HarnessCcsRealSurface.SurfaceName);
            row.Engine.Should().Be(spec.Engine);
            row.ToolMode.Should().Be(spec.ToolMode);
            art.LaunchConfigJson.Should().NotBeNullOrWhiteSpace($"серия {spec.Label}: снимок конфига запуска");

            AssertLaunchConfigMode(spec, art);
        }
    }

    // ─── Лимиты cases.json, отмена, смерть CCS, аренда, поздние события ───────────────────

    [Fact]
    public async Task HarnessCcsRealSurface_ЛимитСекунд_ПревышениеДаётFailedБезЗависания()
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var c = Case(set, "definition") with { Limit = Case(set, "definition").Limit with { Seconds = 1 } };
        var seed = Seed(seeds, c);
        var leases = new StandLeaseBook();
        await using var surface = NewTwinSurface(leases,
            (sc, root) => JsonSerializer.Serialize(new
            {
                read_files = new[] { "src/harness/contract.ts" },
                actions = new object[] { new { kind = "sleep", seconds = 15 } },
            }));
        var sw = Stopwatch.StartNew();
        var row = await surface.RunCaseAsync(c, seed, "claude-code", "cold", RunVersion + "-sec");
        sw.Stop();

        row.Verdict.Should().Be(HarnessRunVerdict.Failed, "превышение лимита секунд — Failed");
        sw.Elapsed.Should().BeLessThan(TimeSpan.FromSeconds(12), "не зависает на весь сон двойника");
        var art = surface.ArtifactsOf(HarnessCcsRealSurface.RunKey(RunVersion + "-sec", "claude-code", c.Id, "cold", 1))!;
        art.LimitViolations.Should().Contain(v => v.StartsWith("seconds>"));
        art.AllProcessesExited.Should().BeTrue();
        leases.Current(surface.StandConfig.LeaseResource).Should().BeNull("аренда возвращена");
    }

    [Fact]
    public async Task HarnessCcsRealSurface_ЛимитыТокеновВызововХодов_ПревышениеFailed()
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var baseCase = Case(set, "definition");
        var seed = Seed(seeds, baseCase);

        await using (var tokensSurface = NewTwinSurface())
        {
            var c = baseCase with { Limit = baseCase.Limit with { InputTokens = 10 } };
            var row = await tokensSurface.RunCaseAsync(c, seed, "claude-code", "cold", RunVersion + "-tok");
            row.Verdict.Should().Be(HarnessRunVerdict.Failed);
            tokensSurface.ArtifactsOf(HarnessCcsRealSurface.RunKey(RunVersion + "-tok", "claude-code", c.Id, "cold", 1))!
                .LimitViolations.Should().Contain(v => v.StartsWith("inputTokens"));
        }

        await using (var toolsSurface = NewTwinSurface())
        {
            var edit = Case(set, "edit-small");
            var c = edit with { Limit = edit.Limit with { ToolCalls = 0 } };
            var row = await toolsSurface.RunCaseAsync(c, Seed(seeds, edit), "claude-code", "cold", RunVersion + "-tool");
            row.Verdict.Should().Be(HarnessRunVerdict.Failed);
            toolsSurface.ArtifactsOf(HarnessCcsRealSurface.RunKey(RunVersion + "-tool", "claude-code", c.Id, "cold", 1))!
                .LimitViolations.Should().Contain(v => v.StartsWith("toolCalls"));
        }

        await using (var turnsSurface = NewTwinSurface(null, (sc, root) => JsonSerializer.Serialize(new
        {
            read_files = new[] { "src/harness/contract.ts" },
            num_turns = 9,
        })))
        {
            var c = baseCase with { Limit = baseCase.Limit with { Turns = 2 } };
            var row = await turnsSurface.RunCaseAsync(c, seed, "claude-code", "cold", RunVersion + "-turn");
            row.Verdict.Should().Be(HarnessRunVerdict.Failed);
            turnsSurface.ArtifactsOf(HarnessCcsRealSurface.RunKey(RunVersion + "-turn", "claude-code", c.Id, "cold", 1))!
                .LimitViolations.Should().Contain(v => v.StartsWith("turns/"));
        }
    }

    [Fact]
    public async Task HarnessCcsRealSurface_ОтменаИСмертьПроцесса_ДеревоПогашено_АрендаВозвращена()
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var c = Case(set, "definition");
        var seed = Seed(seeds, c);
        var leases = new StandLeaseBook();
        await using var surface = NewTwinSurface(leases, (sc, root) => JsonSerializer.Serialize(new
        {
            read_files = new[] { "src/harness/contract.ts" },
            actions = new object[] { new { kind = "sleep", seconds = 30 } },
        }));
        var key = HarnessCcsRealSurface.RunKey(RunVersion + "-cancel", "claude-code", c.Id, "cold", 1);
        var task = surface.RunCaseAsync(c, seed, "claude-code", "cold", RunVersion + "-cancel");
        var deadline = DateTime.UtcNow.AddSeconds(10);
        while ((leases.Current(surface.StandConfig.LeaseResource) is null
                || surface.JournalCount(key) == 0) && DateTime.UtcNow < deadline)
            await Task.Delay(25);
        leases.Current(surface.StandConfig.LeaseResource).Should().NotBeNull("аренда взята на прогон");
        surface.JournalCount(key).Should().BeGreaterThan(0, "запрос к модели успел через /gw до отмены");
        surface.CancelRun(key).Should().BeTrue("активный прогон отменяется");
        var row = await task.WaitAsync(TimeSpan.FromSeconds(15));

        row.Verdict.Should().Be(HarnessRunVerdict.Failed);
        var art = surface.ArtifactsOf(key)!;
        art.AllProcessesExited.Should().BeTrue("дерево процессов погашено после отмены");
        leases.Current(surface.StandConfig.LeaseResource).Should().BeNull("аренда возвращена");
    }

    [Fact]
    public async Task HarnessCcsRealSurface_СмертьПроцессаДвижка_FailedИНольДетей()
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var c = Case(set, "definition");
        var seed = Seed(seeds, c);
        await using var surface = NewTwinSurface(leases: new StandLeaseBook(), planBuilder: (sc, root) =>
            JsonSerializer.Serialize(new
            {
                read_files = new[] { "src/harness/contract.ts" },
                actions = new object[] { new { kind = "crash", code = 3 } },
            }));
        var row = await surface.RunCaseAsync(c, seed, "claude-code", "cold", RunVersion + "-crash");
        row.Verdict.Should().Be(HarnessRunVerdict.Failed, "смерть движка до результата — провал хода");
        row.Proof.Should().NotBeNull("запрос к модели до смерти успел через /gw");
        surface.ArtifactsOf(HarnessCcsRealSurface.RunKey(RunVersion + "-crash", "claude-code", c.Id, "cold", 1))!
            .AllProcessesExited.Should().BeTrue();
    }

    [Fact]
    public async Task HarnessCcsRealSurface_АрендаОдинВладелец_ВторойПолучаетBusy()
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var c = Case(set, "definition");
        var seed = Seed(seeds, c);
        var leases = new StandLeaseBook();
        var plan = JsonSerializer.Serialize(new
        {
            read_files = new[] { "src/harness/contract.ts" },
            actions = new object[] { new { kind = "sleep", seconds = 0.8 } },
        });
        await using var first = NewTwinSurface(leases, (sc, root) => plan);
        await using var second = NewTwinSurface(leases, (sc, root) => plan);

        var running = first.RunCaseAsync(c, seed, "claude-code", "cold", RunVersion + "-lease-a");
        var deadline = DateTime.UtcNow.AddSeconds(10);
        while (leases.Current(first.StandConfig.LeaseResource) is null && DateTime.UtcNow < deadline)
            await Task.Delay(20);
        leases.Current(first.StandConfig.LeaseResource)!.Owner.Should().StartWith("h6x-");

        var busy = await second.RunCaseAsync(c, seed, "claude-code", "cold", RunVersion + "-lease-b");
        busy.Verdict.Should().Be(HarnessRunVerdict.Rejected, "второй владелец аренды получает Busy");
        second.Rejections.Should().Contain(r => r.Contains("занята") && r.Contains("h6x-"),
            "причина называет держателя аренды");
        second.Rejections.Should().ContainSingle(r => r.Contains("занята"),
            "журнал отказов поверхности без дубля на пути аренды (C-H6X канд. 2)");

        var done = await running;
        done.Verdict.Should().Be(HarnessRunVerdict.Success);
        leases.Current(first.StandConfig.LeaseResource).Should().BeNull();
    }

    [Fact]
    public async Task HarnessCcsRealSurface_ПоздниеСобытияЗакрытогоПрогона_ВЖурналНеПишутся()
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var c = Case(set, "definition");
        var seed = Seed(seeds, c);
        await using var surface = NewTwinSurface();
        var row = await surface.RunCaseAsync(c, seed, "claude-code", "cold", RunVersion + "-late");
        row.Verdict.Should().Be(HarnessRunVerdict.Success);
        var key = HarnessCcsRealSurface.RunKey(RunVersion + "-late", "claude-code", c.Id, "cold", 1);
        var before = surface.JournalCount(key);
        var sessionId = surface.SessionIdOf(key);
        sessionId.Should().NotBeNullOrWhiteSpace();

        var json = "{\"jsonrpc\":\"2.0\",\"id\":99,\"method\":\"tools/call\",\"params\":{\"name\":\"notes_search\",\"arguments\":{\"query\":\"контракт\"}}}";
        var (body, isError) = await surface.HandleStandMcpAsync("notes", sessionId!, json, default);
        isError.Should().BeTrue("закрытый прогон не принимает события");
        body.Should().Contain("прогон закрыт");
        surface.JournalCount(key).Should().Be(before, "поздний вызов закрытого прогона в журнал не пишется");
    }

    [Fact]
    public async Task HarnessCcsRealSurface_БезProof_ПрогонInvalidИНеПубликуется()
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var c = Case(set, "definition");
        var seed = Seed(seeds, c);
        await using var surface = NewTwinSurface(null, (sc, root) => JsonSerializer.Serialize(new
        {
            skip_gateway = true,
            read_files = new[] { "src/harness/contract.ts" },
        }));
        var row = await surface.RunCaseAsync(c, seed, "claude-code", "cold", RunVersion + "-noproof");
        row.Verdict.Should().Be(HarnessRunVerdict.Invalid,
            "RouteProof обязателен: без запроса через /gw прогон недействителен");
        row.Proof.Should().BeNull();
        HarnessRunDriver.ShouldPublish(row).Should().BeFalse("Invalid-строка в файл замеров не пишется");
        surface.JournalEvents(HarnessCcsRealSurface.RunKey(RunVersion + "-noproof",
            "claude-code", c.Id, "cold", 1)).Should().NotContain(e => e.Kind == "request");
    }

    // ─── Инвариант и пути к нему: тесты-сторожа ──────────────────────────────────────────

    [Fact]
    public void HarnessCcsRealSurface_ПутьЖивогоПрогона_БезApplyИЧерезАдаптерыИШлюз()
    {
        var source = File.ReadAllText(HarnessCaseSet.RepoFile(
            "backend/ClaudeHomeServer.Mcp.Tests/Services/Harness/HarnessCcsRealSurface.cs"));
        source.Should().NotContain("HarnessStandCases.Apply",
            "HarnessStandCases.Apply в живом пути не вызывается (Grep 0 вызовов)");
        source.Should().NotContain(".Apply(",
            "синтетическое действие стенда не должно вызываться в живом пути");
        source.Should().Contain("new ClaudeSession(");
        source.Should().Contain("QwenSession.WithGateway(");
        source.Should().Contain("new OpenCodeSession(");
        source.Should().Contain(".MapLlmGateway()", "ход идёт через шлюз /gw (LlmGatewayEndpoints)");
        source.Should().Contain("MapMcpGateway()");
        source.Should().Contain("ServerTurnGateway");
        source.Should().Contain("TurnTokenService");
        source.Should().Contain("strace", "трасса -f -yy пишется на процесс и его детей");
        source.Should().Contain("StandStateMcpBackend", "MCP ходит в состояние корня прогона");
    }

    [Fact]
    public async Task HarnessCcsRealSurface_ПутьMCP_ШлюзИТранспортДержатАвторизацию()
    {
        // Шлюз MCP: хвост сверяется с чатом токена (чужой — 403), чужой сервер — 404.
        McpGatewayEndpoints.ResolveUpstreamPath("notes", "ses-own", "ses-own")
            .Should().Be((0, "/mcp/notes/ses-own"));
        McpGatewayEndpoints.ResolveUpstreamPath("notes", "ses-foreign", "ses-own")
            .Should().Be((403, (string?)null));
        McpGatewayEndpoints.ResolveUpstreamPath("unknown-server", null, "ses-own")
            .Should().Be((404, (string?)null));

        // Запрос к /gw/.../mcp без токена хода — 401 (фильтр TurnTokenEndpointFilter).
        await using var surface = NewTwinSurface();
        using var http = new HttpClient { BaseAddress = new Uri(surface.BaseUrl) };
        using var resp = await http.PostAsync("/gw/t/nope/mcp/notes/ses",
            new StringContent("{}", System.Text.Encoding.UTF8, "application/json"));
        resp.StatusCode.Should().Be(System.Net.HttpStatusCode.Unauthorized);

        var controller = File.ReadAllText(HarnessCaseSet.RepoFile(
            "backend/ClaudeHomeServer/Controllers/McpTransportController.cs"));
        controller.Should().Contain("[Authorize]", "MCP-транспорт без авторизации — дыра наружу");
        controller.Should().Contain("McpToolsetRegistry");
    }

    [Fact]
    public void HarnessCcsRealSurface_ПутьРазрешений_ГардРежимовИЦепочкаПолитики()
    {
        PermissionModeGuard.GuardCompatibleMode(ClaudeMode.Bypass, coordinatorNoCode: true)
            .Should().Be(ClaudeMode.Auto);
        PermissionModeGuard.GuardCompatibleMode(ClaudeMode.AcceptEdits, coordinatorNoCode: true)
            .Should().Be(ClaudeMode.Auto);
        PermissionModeGuard.GuardCompatibleMode(ClaudeMode.DontAsk, coordinatorNoCode: true)
            .Should().Be(ClaudeMode.Auto);
        PermissionModeGuard.GuardCompatibleMode(ClaudeMode.Default, coordinatorNoCode: true)
            .Should().Be(ClaudeMode.Default);
        PermissionModeGuard.GuardCompatibleMode(ClaudeMode.Bypass, coordinatorNoCode: false)
            .Should().Be(ClaudeMode.Bypass);

        var claude = File.ReadAllText(HarnessCaseSet.RepoFile(
            "backend/ClaudeHomeServer.Llm/Claude/ClaudeSession.cs"));
        claude.Should().Contain("HarnessLaunchPolicy.DecideToolPermission",
            "цепочка допуска действия одна для эталона и пилотов");
    }

    [Fact]
    public void HarnessCcsRealSurface_ПутьДереваПроцессов_ЧистоеОкружениеИСессионныйТрекинг()
    {
        var spec = new ProcessSpec
        {
            FileName = "true",
            Env = new Dictionary<string, string> { ["STAND_TEST"] = "1" },
            ClearEnv = StandBoundary.RequiredClearedEnvironment,
            Track = false,
        };
        var (psi, reason) = LocalProcessRunner.BuildStartInfo(spec,
            new IsolationOptions { Enabled = false }, targetIsWindows: false);
        _ = reason;
        psi.Environment.Should().ContainKey("STAND_TEST");
        psi.Environment.Should().NotContainKey("ANTHROPIC_BASE_URL");
        var source = File.ReadAllText(HarnessCaseSet.RepoFile(
            "backend/ClaudeHomeServer.Core/Services/Execution/LocalProcessRunner.cs"));
        source.Should().Contain("spec.ClearEnv");
        source.Should().Contain("entireProcessTree", "дерево процессов гасится целиком");
        // Сессионный набор дерева: fork-дети setsid остаются в новой сессии и видны.
        RealProcessTree.ReadSessionId(Environment.ProcessId).Should().NotBeNull();
    }

    [Fact]
    public async Task HarnessCcsRealSurface_ПутьМаршрутаДвижка_ProofИзЖурналаИНольПрямыхК18022()
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var c = Case(set, "definition");
        var seed = Seed(seeds, c);
        await using var surface = NewTwinSurface();
        var row = await surface.RunCaseAsync(c, seed, "claude-code", "cold", RunVersion + "-route");
        row.Verdict.Should().Be(HarnessRunVerdict.Success);
        row.Route.Provider.Should().Be(surface.StandConfig.ProviderKey);
        row.Route.Model.Should().Be(surface.StandConfig.Model);
        row.Proof!.Provider.Should().Be(row.Route.Provider);
        row.Proof.Model.Should().Be(row.Route.Model, "RouteProof из журнала шлюза совпадает с маршрутом");
        row.Network.ControlSeen.Should().BeTrue("контрольное событие connect → /gw видно в трассе");
        row.Network.ExternalConnections.Should().Be(0);
        row.Network.ExternalAttempts.Should().Be(0);

        var key = HarnessCcsRealSurface.RunKey(RunVersion + "-route", "claude-code", c.Id, "cold", 1);
        var trace = string.Join("\n", surface.TraceLogsOf(key).Select(File.ReadAllText));
        trace.Should().NotContain("127.0.0.1:18022",
            "движок не соединяется с моделью напрямую в обход /gw");
        var journal = surface.JournalEvents(key);
        journal.Should().Contain(e => e.Kind == "request" && e.Detail.Contains("маршрут «", StringComparison.Ordinal));
    }

    // ─── Блокеры D-H6X: аренда при отказе изоляции, поздняя SSE, McpCalls, миноры ─────────

    [Fact]
    public async Task HarnessCcsRealSurface_ОтказИзоляции_АрендаВозвращена_СледующийПрогонПроходит()
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var c = Case(set, "edit-small");
        var seed = Seed(seeds, c);
        var leases = new StandLeaseBook();
        await using var surface = NewTwinSurface(leases);
        var runVersion = RunVersion + "-isolease";

        var first = await surface.RunCaseAsync(c, seed, "claude-code", "cold", runVersion);
        first.Verdict.Should().Be(HarnessRunVerdict.Success);
        leases.Current(surface.StandConfig.LeaseResource).Should().BeNull("аренда возвращена после прогона");

        // Повтор того же ключа: аренда уже взята, затем изоляция отклоняет прогон —
        // отказ проходит через finally и не оставляет аренду занятой (блокер C-H6X-1).
        var repeat = await surface.RunCaseAsync(c, seed, "claude-code", "cold", runVersion);
        repeat.Verdict.Should().Be(HarnessRunVerdict.Rejected, "повторное открытие изоляции отклонено");
        leases.Current(surface.StandConfig.LeaseResource).Should().BeNull(
            "отказ изоляции обязан вернуть аренду stand:model-route");

        // Следующий прогон на той же книге (новая версия — своя изоляция) не получает Busy.
        var next = await surface.RunCaseAsync(c, seed, "claude-code", "cold", runVersion + "-next");
        next.Verdict.Should().Be(HarnessRunVerdict.Success,
            "следующий прогон на той же книге аренды проходит, а не получает Busy → Rejected");
        leases.Current(surface.StandConfig.LeaseResource).Should().BeNull();
    }

    [Fact]
    public async Task HarnessCcsRealSurface_OpenCodeПоздняяSseПодписка_ХодНеТеряетСобытияИНеЛожныйFailed()
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var baseCase = Case(set, "definition");
        // Потолок секунд укорочен: при мутации (без ожидания подписки) тест краснеет за 6 с,
        // а не висит полный лимит сценария.
        var c = baseCase with { Limit = baseCase.Limit with { Seconds = 6 } };
        var seed = Seed(seeds, c);
        var plan = JsonSerializer.Serialize(new
        {
            event_delay_ms = 1200,
            read_files = new[] { "src/harness/contract.ts" },
        });
        await using var surface = NewTwinSurface(null, (sc, root) => plan);
        var runVersion = RunVersion + "-sse-late";
        var sw = Stopwatch.StartNew();
        var row = await surface.RunCaseAsync(
            c, seed, HarnessEngineSeries.OpenCodeDirect.Label, "cold", runVersion);
        sw.Stop();

        var key = HarnessCcsRealSurface.RunKey(
            runVersion, HarnessEngineSeries.OpenCodeDirect.Label, c.Id, "cold", 1);
        var art = surface.ArtifactsOf(key);
        row.Verdict.Should().Be(HarnessRunVerdict.Success,
            $"подписка SSE ждётся до POST /prompt: fail={art?.FailureReason}; verify={art?.VerifyReason}; " +
            $"limits={string.Join(",", art?.LimitViolations ?? [])}; " +
            $"err={string.Join(" | ", art?.ErrorMessages ?? [])}");
        art!.ErrorMessages.Should().BeEmpty("ложных отказов хода нет");
        art.VerifyReason.Should().BeNullOrEmpty("проверка фактического состояния прошла");
        sw.Elapsed.Should().BeGreaterThanOrEqualTo(TimeSpan.FromMilliseconds(900),
            "сервер ответил на /api/event позже 800 мс — адаптер дождался соединения, а не паузы");
    }

    [Fact]
    public async Task HarnessCcsRealSurface_КонкурентныеMcpВызовы_ВсеЗаписиИВердиктSuccess()
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var c = Case(set, "note-search");
        var seed = Seed(seeds, c);
        // План задерживает собственный ход двойника, чтобы конкурентные tools/call из Kestrel
        // пришли в живую поверхность одновременно с прогоном.
        var plan = JsonSerializer.Serialize(new
        {
            actions = new object[]
            {
                new { kind = "sleep", seconds = 2 },
                new
                {
                    kind = "mcp", server = "notes", tool = "notes_search",
                    arguments = new { query = "контракт" },
                },
            },
            answer = "Найдена заметка «Харнесс: контракт».",
        });
        await using var surface = NewTwinSurface(null, (sc, root) => plan);
        var runVersion = RunVersion + "-mcpconc";
        var key = HarnessCcsRealSurface.RunKey(runVersion, "claude-code", c.Id, "cold", 1);
        var runTask = surface.RunCaseAsync(c, seed, "claude-code", "cold", runVersion);

        var deadline = DateTime.UtcNow.AddSeconds(10);
        string? sessionId = null;
        while ((sessionId = surface.SessionIdOf(key)) is null && DateTime.UtcNow < deadline)
            await Task.Delay(20);
        sessionId.Should().NotBeNullOrWhiteSpace("сессия стенда видна до завершения прогона");

        const int parallel = 64;
        var body = JsonSerializer.Serialize(new
        {
            jsonrpc = "2.0",
            id = 1,
            method = "tools/call",
            @params = new { name = "notes_search", arguments = new { query = "контракт" } },
        });
        using var http = new HttpClient { BaseAddress = new Uri(surface.BaseUrl) };
        var requests = Enumerable.Range(0, parallel).Select(async _ =>
        {
            using var req = new HttpRequestMessage(HttpMethod.Post, $"/mcp/notes/{sessionId}");
            req.Headers.TryAddWithoutValidation("Authorization", "Bearer stand-owner-a-token");
            req.Content = new StringContent(body, System.Text.Encoding.UTF8, "application/json");
            using var resp = await http.SendAsync(req);
            resp.StatusCode.Should().Be(System.Net.HttpStatusCode.OK);
            return await resp.Content.ReadAsStringAsync();
        }).ToArray();
        var responses = await Task.WhenAll(requests);
        responses.Select(HarnessCcsLiveSurface.ParseToolCall).Should().OnlyContain(r =>
            !r.IsError && r.Text.Contains("Харнесс: контракт", StringComparison.Ordinal));

        var row = await runTask.WaitAsync(TimeSpan.FromSeconds(30));
        var art = surface.ArtifactsOf(key)!;
        row.Verdict.Should().Be(HarnessRunVerdict.Success,
            $"вердикт верификатора по записям MCP: {art.VerifyReason}");
        art.VerifyReason.Should().BeNullOrEmpty();
        art.McpCalls.Count.Should().Be(1 + parallel,
            "все конкурентные tools/call записаны: ни одна запись не потеряна и не подменена");
        art.McpCalls.Should().OnlyContain(m => m.IsCall && m.ResponseBody.Length > 0);
    }

    [Theory]
    [InlineData("qwen-code/tools.eager")]
    [InlineData("opencode-v2/codemode:false")]
    public async Task HarnessCcsRealSurface_НеподдерживаемоеУточнение_ПомеченоРеjectedНеFailed(string series)
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var c = Case(set, "midturn-clarify");
        var seed = Seed(seeds, c);
        var leases = new StandLeaseBook();
        await using var surface = NewTwinSurface(leases);

        var row = await surface.RunCaseAsync(c, seed, series, "cold", RunVersion + "-unsup");

        row.Verdict.Should().Be(HarnessRunVerdict.Rejected,
            "документированная неподдержка H2C — не провал движка (Failed)");
        surface.Rejections.Should().ContainSingle(r =>
            r.Contains("H2C", StringComparison.Ordinal)
            && r.Contains("не провал движка", StringComparison.Ordinal));
        leases.Current(surface.StandConfig.LeaseResource).Should().BeNull();
    }

    [Fact]
    public async Task HarnessCcsRealSurface_ResumeCompaction_МетрикаСжатияNullПлюсUnknown()
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var c = Case(set, "resume-compaction");
        var seed = Seed(seeds, c);
        await using var surface = NewTwinSurface();

        var row = await surface.RunCaseAsync(c, seed, "claude-code", "cold", RunVersion + "-comp");

        row.Verdict.Should().Be(HarnessRunVerdict.Success);
        row.Metrics["compactionErrors"].Should().BeNull(
            "события сжатия не наблюдались — неизвестно, а не принудительный ноль");
        row.Unknown.Should().Contain("compactionErrors");
    }

    [Fact]
    public void HarnessCcsRealSurface_СхемыПервогоЗапроса_ДублиИменНеРоняютОбработчик()
    {
        // Дублирующееся имя инструмента в первом запросе не должно бросать ArgumentException
        // из ToDictionary: исключение ушло бы в обработчик шлюза и оборвало запрос (C12b).
        var set = HarnessCaseSet.Load();
        var capture = new TurnCapture("h6x-dup-schemas", Case(set, "definition"));

        var schemas = new (string Name, string? Description)[]
        {
            ("read", "первое описание"),
            ("read", "второе описание"),
            ("write", null),
        };

        var act = () => capture.NoteFirstRequestTools(schemas);

        act.Should().NotThrow("дубли имён схем — данные движка, а не повод ронять шлюз");
        capture.FirstRequestToolNames.Should().Equal("read", "read", "write");
        capture.FirstRequestToolDescriptions!["read"].Should().Be("первое описание",
            "из дублей берётся первое описание без исключения");
        capture.FirstRequestToolDescriptions!.ContainsKey("write").Should().BeTrue(
            "инструмент без описания остаётся в карте");
        capture.FirstRequestToolDescriptions!["write"].Should().BeNull();
    }

    [Fact]
    public void HarnessCcsRealSurface_ДвойникиГоворятПроводомРеальныхCLI()
    {
        var dir = TwinDirectory();
        var opencode = File.ReadAllText(Path.Combine(dir, "twin-opencode.py"));
        opencode.Should().Contain("data: %s",
            "двойник OpenCode шлёт кадры без строки event:, как сервер v2.5.1");
        opencode.Should().NotContain("event: %s");
        opencode.Should().Contain("event_delay_ms", "двойник умеет задержать ответ /api/event");
        var qwen = File.ReadAllText(Path.Combine(dir, "twin-qwen.py"));
        qwen.Should().NotContain("\"isReplay\": True",
            "установленный CLI v0.29.10 без --replay-user-messages эха не шлёт");
    }

    // ─── Живой прогон реальных движков (по явному допуску, не в CI) ───────────────────────

    [SkippableFact]
    [Trait("Category", "Host")]
    public async Task HarnessCcsRealSurface_ЖиваяКалибровка_ПятьСерий_РеальныеCLI()
    {
        Skip.If(!HarnessLiveGate.Allowed("CCS_HARNESS_REAL_STAND", HarnessLiveGate.CalibrationKey),
            "допуск не дан (CCS_HARNESS_REAL_STAND!=1 и в " + HarnessLiveGate.RelativePath
            + " нет секции calibration) — живой прогон реальных движков не выполняется");
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var c = Case(set, Environment.GetEnvironmentVariable("CCS_HARNESS_REAL_CASE") ?? "definition");
        var seed = Seed(seeds, c);
        var failures = new List<string>();
        var gate = HarnessLiveGate.Section(HarnessLiveGate.Config(), HarnessLiveGate.CalibrationKey);

        await using var surface = new HarnessCcsRealSurface(new HarnessRealStandOptions
        {
            LeaseBook = new StandLeaseBook(),
            KeepRoot = Environment.GetEnvironmentVariable("CCS_HARNESS_KEEP_ROOT") == "1"
                || HarnessLiveGate.Bool(gate, "keepRoot") == true,
        });
        var runVersion = "h6x-live-" + DateTimeOffset.UtcNow.ToString("yyyyMMddTHHmmssZ");
        var seriesFilter = Environment.GetEnvironmentVariable("CCS_HARNESS_REAL_SERIES");
        if (string.IsNullOrWhiteSpace(seriesFilter))
            seriesFilter = string.Join(",", HarnessLiveGate.Strings(gate, "calibrationSeries"));
        var selected = string.IsNullOrWhiteSpace(seriesFilter)
            ? HarnessEngineSeries.All.ToList()
            : HarnessEngineSeries.All.Where(s => seriesFilter.Split(',').Contains(s.Label)).ToList();
        foreach (var spec in selected)
        {
            var row = await surface.RunCaseAsync(c, seed, spec.Label, "cold", runVersion);
            var key = HarnessCcsRealSurface.RunKey(runVersion, spec.Label, c.Id, "cold", 1);
            var art = surface.ArtifactsOf(key);
            // Доказательство режима — в лог прогона: состав схем первого запроса и tool-части.
            Console.WriteLine($"CAL {spec.Label}: verdict={row.Verdict} toolMode={row.ToolMode} "
                + $"firstRequestTools=[{string.Join(",", art?.FirstRequestToolNames ?? [])}] "
                + $"toolUses=[{string.Join(",", art?.ToolUseNames ?? [])}] "
                + $"mcpCalls={art?.McpCalls.Count}");
            if (row.Verdict != HarnessRunVerdict.Success)
                failures.Add($"{spec.Label}: {row.Verdict} ({art?.FailureReason}/{art?.VerifyReason}; " +
                    $"limits={string.Join(",", art?.LimitViolations ?? [])}; " +
                    $"err={string.Join(" | ", art?.ErrorMessages ?? [])}; " +
                    $"tools={string.Join(",", art?.ToolUseNames ?? [])}; " +
                    $"answer={Truncate(art?.AnswerText ?? "", 200)})");
            if (row.Proof is null || row.Proof.Model != surface.StandConfig.Model)
                failures.Add($"{spec.Label}: RouteProof не совпал");
            if (art is null)
                failures.Add($"{spec.Label}: нет артефактов");
            else
            {
                var expectedVersion = spec.Engine switch
                {
                    "claude-code" => "2.1.345",
                    "qwen-code" => "0.29.10",
                    _ => "2.5.1",
                };
                if (art.ExecutableVersion != expectedVersion)
                    failures.Add($"{spec.Label}: версия движка «{art.ExecutableVersion}», ожидали {expectedVersion}");
                if (string.IsNullOrWhiteSpace(art.ExecutableSha256)
                    || string.IsNullOrWhiteSpace(art.ExecutableResolvedPath)
                    || !File.Exists(art.ExecutableResolvedPath))
                    failures.Add($"{spec.Label}: SHA256/путь установленного движка не сняты");
                else
                {
                    var actualSha = HarnessSnapshotSeeder.Sha256Hex(
                        File.ReadAllBytes(art.ExecutableResolvedPath));
                    if (art.ExecutableSha256 != actualSha)
                        failures.Add($"{spec.Label}: SHA256 движка не совпал с установленным файлом");
                }
                if (!art.EngineProcessSeen)
                    failures.Add($"{spec.Label}: процесс движка не виден в дереве дочерних");
                if (!art.AllProcessesExited)
                    failures.Add($"{spec.Label}: живые дочерние процессы после прогона");
                if (art.ControlSeen != true || art.ExternalAttempts != 0 || art.ExternalConnections != 0)
                    failures.Add($"{spec.Label}: сеть control={art.ControlSeen} ext={art.ExternalAttempts}/{art.ExternalConnections}");
                if (art.TraceStatus != HarnessRunNetwork.TraceStatusComplete)
                    failures.Add($"{spec.Label}: трасса {art.TraceStatus}");
                if (!string.IsNullOrEmpty(art.VerifyReason))
                    failures.Add($"{spec.Label}: проверка {art.VerifyReason}");
                if (string.IsNullOrWhiteSpace(art.AnswerText))
                    failures.Add($"{spec.Label}: пустой ответ модели");
                if (art.ToolUseNames.Count == 0)
                    failures.Add($"{spec.Label}: нет события инструмента");
                try { AssertLaunchConfigMode(spec, art); }
                catch (Exception ex) { failures.Add($"{spec.Label}: режим инструментов: {ex.Message}"); }
                var traceText = string.Join("\n", art.TraceLogs.Where(File.Exists).Select(File.ReadAllText));
                if (traceText.Contains("127.0.0.1:18022", StringComparison.Ordinal))
                    failures.Add($"{spec.Label}: прямая связь движка с 127.0.0.1:18022 в обход /gw");
                var journal = surface.JournalEvents(key);
                if (!journal.Any(e => e.Kind == "request" && e.Detail.Contains("маршрут «", StringComparison.Ordinal)))
                    failures.Add($"{spec.Label}: в журнале шлюза нет запроса с маршрутом");
            }
            failures.Should().NotContain($"{spec.Label}: нет RouteProof");
        }
        failures.Should().BeEmpty("живая калибровка пяти серий реальных CLI через /gw");
    }

    /// <summary>
    /// Калибровочный прогрев серии 5 (Code Mode), решение Александра 3703f9fb: подтвердить
    /// по конфигурации запуска и трассе, что `codemode:true` стоит у всех MCP-серверов,
    /// `full_codemode` выключен, схем MCP в ПЕРВОМ запросе нет, а вызовы MCP идут частями
    /// `execute` (серверный журнал MCP — источник числа и успеха вызовов, не tool-части).
    /// Прогон — сценарий note-search: без MCP-вызова режим не подтвердить, и это стоп.
    /// </summary>
    [SkippableFact]
    [Trait("Category", "Host")]
    public async Task HarnessCcsRealSurface_ЖиваяКалибровка_CodeMode()
    {
        Skip.If(!HarnessLiveGate.Allowed("CCS_HARNESS_CODEMODE_CALIBRATION", HarnessLiveGate.CodeModeKey),
            "допуск не дан (CCS_HARNESS_CODEMODE_CALIBRATION!=1 и в "
            + HarnessLiveGate.RelativePath + " нет секции codemodeCalibration) — живая калибровка Code Mode не выполняется");
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var c = Case(set, "note-search");
        var seed = Seed(seeds, c);
        const string series = "opencode-v2/code-mode";

        var gateCfg = HarnessLiveGate.Section(
            HarnessLiveGate.Config(), HarnessLiveGate.CodeModeKey);
        await using var surface = new HarnessCcsRealSurface(new HarnessRealStandOptions
        {
            LeaseBook = new StandLeaseBook(),
            RootDirectory = HarnessLiveGate.String(gateCfg, "codemodeRoot"),
            KeepRoot = Environment.GetEnvironmentVariable("CCS_HARNESS_KEEP_ROOT") == "1"
                || HarnessLiveGate.Bool(gateCfg, "keepRoot") == true,
        });
        var runVersion = "h6p-codemode-cal-" + DateTimeOffset.UtcNow.ToString("yyyyMMddTHHmmssZ");
        // Контроль: прямой режим той же серии на том же сценарии. Он показывает, что MCP
        // зарегистрирован движком и схемы инструментов доезжают до модели, — без него
        // пустой серверный журнал Code Mode не отличить от «сервер вообще не подключён».
        const string directSeries = "opencode-v2/codemode:false";
        var directRow = await surface.RunCaseAsync(c, seed, directSeries, "cold", runVersion);
        var directKey = HarnessCcsRealSurface.RunKey(runVersion, directSeries, c.Id, "cold", 1);
        var directArt = surface.ArtifactsOf(directKey)!;
        var row = await surface.RunCaseAsync(c, seed, series, "cold", runVersion);
        var key = HarnessCcsRealSurface.RunKey(runVersion, series, c.Id, "cold", 1);
        var art = surface.ArtifactsOf(key)!;
        Console.WriteLine($"CODEMODE-CAL: verdict={row.Verdict} "
            + $"firstRequestTools=[{string.Join(",", art.FirstRequestToolNames ?? [])}] "
            + $"toolUses=[{string.Join(",", art.ToolUseNames)}] "
            + $"mcpCalls=[{string.Join(",", art.McpCalls.Select(m => m.Server + ":" + m.Tool))}] "
            + $"failure={art.FailureReason} verify={art.VerifyReason} "
            + $"limits=[{string.Join(",", art.LimitViolations)}] "
            + $"executeDescription={Truncate(art.FirstRequestToolDescriptions?.GetValueOrDefault("execute") ?? "", 400)}");
        Console.WriteLine($"DIRECT-CAL: verdict={directRow.Verdict} "
            + $"firstRequestTools=[{string.Join(",", directArt.FirstRequestToolNames ?? [])}] "
            + $"toolUses=[{string.Join(",", directArt.ToolUseNames)}] "
            + $"mcpCalls=[{string.Join(",", directArt.McpCalls.Select(m => m.Server + ":" + m.Tool))}] "
            + $"mcpMethods=[{string.Join(",", surface.JournalEvents(directKey)
                .Where(e => e.Kind == "mcp-method").Select(e => e.Detail))}] "
            + $"notesSearchDescription={Truncate(directArt.FirstRequestToolDescriptions?.GetValueOrDefault("notes_search") ?? "", 200)}");

        // 0. Контроль: в прямом режиме схема MCP-инструмента обязана доехать до модели —
        // иначе пустой журнал Code Mode ничего не доказывает про сам режим. Движок
        // выдаёт имена с префиксом сервера (notes_notes_search) — сверяем по суффиксу.
        directArt.FirstRequestToolNames.Should().Contain("notes_notes_search",
            "прямой режим: схема MCP-инструмента notes_search доезжает до модели");

        // 1. Конфигурация запуска: codemode:true у ВСЕХ серверов и никакого full_codemode.
        art.LaunchConfigJson.Should().NotBeNullOrWhiteSpace("снимок конфига запуска серии 5");
        var cfg = JsonNode.Parse(art.LaunchConfigJson!)!.AsObject();
        var mcp = cfg["mcp"]!.AsObject();
        mcp.Should().NotContainKey("full_codemode", "full_codemode выключен");
        var servers = mcp["servers"]!.AsObject();
        foreach (var name in new[] { "notes", "tasks", "knowledge" })
        {
            servers.Should().ContainKey(name);
            servers[name]!["codemode"]!.GetValue<bool>().Should().BeTrue(
                $"codemode:true у сервера {name} — режим серии 5");
        }

        // 2. Первый запрос: схем MCP в нём нет (они уходят через Code Mode, а не схемами).
        var mcpToolNames = new[]
        {
            "notes_search", "notes_create", "notes_get",
            "tasks_list", "tasks_get", "tasks_create", "tasks_broken", "search_knowledge",
        };
        art.FirstRequestToolNames.Should().NotBeNull("состав схем первого запроса снят шлюзом");
        art.FirstRequestToolNames.Should().NotBeEmpty("в первом запросе есть хотя бы одна схема");
        art.FirstRequestToolNames!.Should().NotContain(
            n => mcpToolNames.Any(t => n.EndsWith(t, StringComparison.Ordinal)),
            "схем MCP в первом запросе нет — вызовы идут через Code Mode");

        // 3. Вызов MCP состоялся и записан серверным журналом (источник числа и успеха).
        art.McpCalls.Should().Contain(call => call.Tool == "notes_search",
            "сценарий note-search обязан дойти до MCP-вызова через Code Mode");
        art.McpCalls.Where(call => call.Tool == "notes_search").Should()
            .Contain(call => !string.IsNullOrEmpty(call.ResponseBody), "ответ стенд-MCP записан");

        // 4. Части execute: модель зовёт инструмент Code Mode, а не MCP напрямую.
        art.ToolUseNames.Should().NotBeEmpty("вызов инструмента виден в частях ответа");
        art.ToolUseNames.Should().Contain("execute", "вызовы Code Mode идут частью execute");
        art.ToolUseNames.Should().NotContain(
            n => mcpToolNames.Any(t => n.EndsWith(t, StringComparison.Ordinal)),
            "MCP-вызовы не выглядят отдельными tool-частями — они внутри execute");
        _ = row; // вердикт сценария калибровку режима не определяет
    }

}
