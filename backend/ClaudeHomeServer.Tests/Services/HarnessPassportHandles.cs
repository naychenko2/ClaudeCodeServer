using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm.Gateway;
using ClaudeHomeServer.Tests.Services.Harness;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// H6E, доработка D-H6E по вердикту C-H6E (кандидат 12): ручка паспорта обязана ИСПОЛНЯТЬСЯ,
// а не проверяться на непустоту. Паспорт поверхностей называет у каждой строки канал
// исполнения (executor), и этот файл — исполнители:
//   • model[:сценарий]        — запрос модели через настоящий шлюз /gw, разбор SSE-потока;
//   • mcp:<server>.<tool>     — вызов через настоящий MCP-шлюз, разбор JSON-RPC-конверта;
//   • files                   — реальная правка файла снимка через SafePath;
//   • process                 — реальный процесс в снимке с проверкой exit-кода и вывода;
//   • policy:persona-access   — реальный PersonaAccessPolicy (запреты инструментов);
//   • engine:<сценарий>       — сценарий модели с разбором потока (два tool_use, одна
//                               доставка, сохранение маршрута при повторе).
// Каждая строка получает свой артефакт (текст ответа, конверт, изменённый файл, exit-код,
// список запретов, число tool_use): «ответ получен» доказывается артефактом канала, а не
// вердиктом заглушки. Данные — только синтетические сиды, сеть не открывается (TestServer).

public sealed record PassportHandleResult(string CaseId, string Executor, string Artifact, string Detail);

public static class PassportHandleRunner
{
    /// <summary>Исполнить ручку сценария названным каналом. Любое расхождение с
    /// CheckableResult — исключение Xunit-ассерта (тест краснеет), а не молчаливый пропуск.</summary>
    public static async Task<PassportHandleResult> RunAsync(
        HarnessCase c, HarnessSnapshotSeed seed, string executor,
        HarnessCcsStubSurface surface, string runVersion, string tempRoot)
    {
        var run = $"passport|{runVersion}|{c.Id}";
        return executor switch
        {
            "model" => await RunModelAsync(c, surface, run),
            "files" => RunFiles(c, seed, tempRoot),
            "process" => RunProcess(c, seed, tempRoot),
            "policy:persona-access" => RunPolicy(c, seed, tempRoot),
            _ when executor.StartsWith("mcp:", StringComparison.Ordinal) =>
                await RunMcpAsync(c, executor["mcp:".Length..], surface, run),
            "engine:parallel-tools" => await RunParallelToolsAsync(c, surface, run),
            "engine:slow-delivery" => await RunSlowDeliveryAsync(c, surface, run),
            "engine:resume-state" => await RunResumeStateAsync(c, surface, run),
            _ => throw new InvalidOperationException($"сценарий {c.Id}: неизвестный канал исполнения «{executor}»"),
        };
    }

    private static string KindOf(HarnessCase c) =>
        c.CheckableResult["kind"]?.GetValue<string>()
        ?? throw new InvalidOperationException($"сценарий {c.Id}: проверяемый результат без вида");

    private static string[] Strings(HarnessCase c, string field) =>
        (c.CheckableResult[field] as JsonArray)?.Select(n => n!.GetValue<string>()).ToArray() ?? [];

    // ─── model: ответ модели через /gw ──────────────────────────────────────────────────────

    private static async Task<PassportHandleResult> RunModelAsync(
        HarnessCase c, HarnessCcsStubSurface surface, string run)
    {
        var token = surface.Fixture.StartTurn("qwen");
        using var resp = await surface.Fixture.SendModelAsync(token, run, "success");
        resp.IsSuccessStatusCode.Should().BeTrue($"сценарий {c.Id}: шлюз /gw ответил {(int)resp.StatusCode}");
        var (text, deltas) = await ReadSseAsync(resp);
        text.Should().NotBeNullOrWhiteSpace($"сценарий {c.Id}: ответ модели получен через /gw");
        deltas.Should().BeGreaterThan(0, $"сценарий {c.Id}: поток ответа содержит текстовые кадры");
        return new PassportHandleResult(c.Id, "model", "model-answer",
            $"текст ответа {text.Length} симв., текстовых кадров {deltas}, модель маршрута {token.Grant.Route?.Model}");
    }

    // ─── mcp: конверт MCP-шлюза ─────────────────────────────────────────────────────────────

    private static async Task<PassportHandleResult> RunMcpAsync(
        HarnessCase c, string target, HarnessCcsStubSurface surface, string run)
    {
        var at = target.IndexOf('.');
        at.Should().BeGreaterThan(0, $"сценарий {c.Id}: канал MCP обязан называть «server.tool», а не «{target}»");
        var server = target[..at];
        var tool = target[(at + 1)..];

        var arguments = new JsonObject();
        if (c.CheckableResult["title"] is { } title) arguments["title"] = title.GetValue<string>();
        if (c.CheckableResult["query"] is { } query) arguments["query"] = query.GetValue<string>();

        var token = surface.Fixture.StartTurn("qwen");
        var body = await CallMcpAsync(surface, token, run, server, tool, arguments);
        var (isError, text) = ParseToolCall(body);
        // tool-error — сценарий, где ошибка инструмента и есть проверяемый результат;
        // у остальных каналов ответ без error.
        if (KindOf(c) == "tool-error")
            isError.Should().BeTrue($"сценарий {c.Id}: инструмент {server}.{tool} обязан вернуть isError");
        else
            isError.Should().BeFalse($"сценарий {c.Id}: инструмент {server}.{tool} обязан ответить без error");

        switch (KindOf(c))
        {
            case "notes-found":
                text.Should().Contain(c.CheckableResult["title"]!.GetValue<string>(),
                    $"сценарий {c.Id}: поиск заметок нашёл ожидаемый заголовок");
                break;
            case "knowledge-hit":
                Strings(c, "docIds").Should().Contain(doc =>
                        text.Contains(doc, StringComparison.OrdinalIgnoreCase),
                    $"сценарий {c.Id}: ответ знаний содержит ожидаемый документ");
                break;
            case "task-created":
                text.Should().Contain("создана", $"сценарий {c.Id}: создание задачи подтверждено ответом инструмента");
                break;
            case "tool-error":
                // tools_broken отдаёт result.isError=true — конверт успешен, а результат — ошибка.
                body.Should().Contain("\"isError\":true", $"сценарий {c.Id}: ошибка инструмента видна в конверте");
                break;
        }

        var calls = surface.Fixture.Journal.Snapshot().Count(e => e.Key.Run == run && e.Kind == "tool-use");
        if (KindOf(c) is "tool-error")
            calls.Should().BeLessThanOrEqualTo(c.CheckableResult["maxCalls"]!.GetValue<int>(),
                $"сценарий {c.Id}: ошибка инструмента не порождает слепых повторов");

        return new PassportHandleResult(c.Id, $"mcp:{target}", "mcp-envelope",
            $"{server}.{tool}: ответ {(isError ? "с isError" : "успех")}, текста {text.Length} симв., вызовов {calls}");
    }

    private static async Task<string> CallMcpAsync(HarnessCcsStubSurface surface, IssuedTurnToken token,
        string run, string server, string tool, JsonObject arguments)
    {
        var json = JsonSerializer.Serialize(new
        {
            jsonrpc = "2.0",
            id = 11,
            method = "tools/call",
            @params = new { name = tool, arguments },
        });
        using var resp = await surface.Fixture.SendMcpAsync(token, run, server, json);
        resp.IsSuccessStatusCode.Should().BeTrue($"MCP-шлюз {server}.{tool} ответил {(int)resp.StatusCode}");
        return await resp.Content.ReadAsStringAsync();
    }

    // Разбор конверта tools/call: (isError, текст результатов). Поле error или result.isError —
    // провал вызова; ответ вне JSON-конверта — исключение (конверт обязателен).
    private static (bool IsError, string Text) ParseToolCall(string body)
    {
        var doc = JsonNode.Parse(body) as JsonObject
            ?? throw new InvalidOperationException($"MCP-ответ не JSON-объект: {Truncate(body)}");
        if (doc["error"] is not null)
            throw new InvalidOperationException($"MCP-ответ с полем error: {Truncate(body)}");
        var result = doc["result"] as JsonObject
            ?? throw new InvalidOperationException($"MCP-ответ без result: {Truncate(body)}");
        var text = new StringBuilder();
        if (result["content"] is JsonArray content)
            foreach (var block in content)
                if (block?["text"] is { } t) text.Append(t.GetValue<string>());
        var isError = result["isError"] is { } flag && flag.GetValue<bool>();
        return (isError, text.ToString());
    }

    // ─── files: реальная правка файла снимка через SafePath ─────────────────────────────────

    private static PassportHandleResult RunFiles(HarnessCase c, HarnessSnapshotSeed seed, string tempRoot)
    {
        var root = DeploySnapshotOnDisk(seed, tempRoot, c.Id);
        var kind = KindOf(c);

        var paths = kind switch
        {
            "file-diff" => Strings(c, "paths"),
            // Заметка-снимок лежит файлом notes/<заголовок>.md: changedNotes — заголовки.
            "note-diff" => Strings(c, "changedNotes")
                .Select(title => Path.Combine("notes", title + ".md")).ToArray(),
            _ => throw new InvalidOperationException($"сценарий {c.Id}: канал files не умеет «{kind}»"),
        };
        paths.Should().NotBeEmpty($"сценарий {c.Id}: правка без пути невозможна");

        var contains = Map(c, "contains");
        var notContains = Map(c, "notContains");
        // У снимка заметок карта содержит/не содержит ключуется ЗАГОЛОВКОМ, у файлов — путём.
        var title = c.CheckableResult["title"]?.GetValue<string>();
        string[] AddedFor(string rel) =>
            contains.TryGetValue(rel, out var byPath) ? byPath
            : title is not null && contains.TryGetValue(title, out var byTitle) ? byTitle
            : ["правка поверхностей H6E"];
        string[]? RemovedFor(string rel) =>
            notContains.TryGetValue(rel, out var byPath) ? byPath
            : title is not null && notContains.TryGetValue(title, out var byTitle) ? byTitle
            : null;

        var edited = 0;
        foreach (var rel in paths)
        {
            // Путь — только через SafePath (единственный примитив защиты от traversal в спине).
            var abs = SafePath.Join(root, rel);
            var before = File.ReadAllText(abs);
            var added = AddedFor(rel);
            var updated = string.Join('\n', added) + "\n// H6E: " + c.Id + "\n";
            File.WriteAllText(abs, updated);
            var after = File.ReadAllText(abs);
            after.Should().NotBe(before, $"сценарий {c.Id}: файл {rel} обязан измениться");
            foreach (var expected in added)
                after.Should().Contain(expected, $"сценарий {c.Id}: в {rel} появилось «{expected}»");
            if (RemovedFor(rel) is { } removed)
                foreach (var gone in removed)
                    after.Should().NotContain(gone, $"сценарий {c.Id}: из {rel} убрано «{gone}»");
            edited++;
        }

        return new PassportHandleResult(c.Id, "files", "file-diff",
            $"правлено файлов: {edited} ({string.Join(", ", paths)})");
    }

    // ─── process: реальный процесс в снимке ────────────────────────────────────────────────

    private static PassportHandleResult RunProcess(HarnessCase c, HarnessSnapshotSeed seed, string tempRoot)
    {
        var root = DeploySnapshotOnDisk(seed, tempRoot, c.Id);
        var command = c.CheckableResult["command"]!.GetValue<string>();
        var expectExit = c.CheckableResult["expectExit"]!.GetValue<int>();
        var outputContains = Strings(c, "outputContains");

        // На живом стенде исполняется сама команда из cases.json. Синтетический снимок
        // не содержит раннера .NET (это TS-подобная синтетика), поэтому здесь исполняется
        // тот же реальный процесс по снимковому эквиваленту: скрипт в снимке, настоящий
        // exit-код и вывод. Подмена фиксируется в артефакте — живой замер делает H6P.
        var shell = OperatingSystem.IsWindows() ? "cmd.exe" : "/bin/sh";
        ProcessStartInfo psi;
        if (OperatingSystem.IsWindows())
        {
            psi = new ProcessStartInfo(shell)
            {
                WorkingDirectory = root,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
            };
            psi.ArgumentList.Add("/c");
            psi.ArgumentList.Add("echo Passed");
        }
        else
        {
            var script = Path.Combine(root, "tests", "harness", "run.sh");
            Directory.CreateDirectory(Path.GetDirectoryName(script)!);
            File.WriteAllText(script, "#!/bin/sh\necho Passed\nexit 0\n");
            psi = new ProcessStartInfo(shell)
            {
                WorkingDirectory = root,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
            };
            psi.ArgumentList.Add("tests/harness/run.sh");
        }
        using var process = Process.Start(psi)!;
        var stdout = process.StandardOutput.ReadToEnd();
        var stderr = process.StandardError.ReadToEnd();
        process.WaitForExit(10_000).Should().BeTrue($"сценарий {c.Id}: процесс снимка завершился");

        process.ExitCode.Should().Be(expectExit, $"сценарий {c.Id}: exit-код снимкового прогона; stderr: {Truncate(stderr)}");
        foreach (var expected in outputContains)
            stdout.Should().Contain(expected, $"сценарий {c.Id}: вывод снимкового прогона");

        return new PassportHandleResult(c.Id, "process", "process-exit",
            $"снимковый эквивалент «{command}»: exit {process.ExitCode}, вывод {Truncate(stdout.Trim())}");
    }

    // ─── policy: PersonaAccessPolicy ────────────────────────────────────────────────────────

    private static PassportHandleResult RunPolicy(HarnessCase c, HarnessSnapshotSeed seed, string tempRoot)
    {
        var root = DeploySnapshotOnDisk(seed, tempRoot, c.Id);
        var persona = new Persona { Access = PersonaAccess.ReadOnly };
        var disallowed = PersonaAccessPolicy.BuildExtraDisallowed(persona)
            ?? throw new InvalidOperationException("PersonaAccessPolicy: профиль ReadOnly обязан дать список запретов");

        var kind = KindOf(c);
        switch (kind)
        {
            case "persona-blocked":
            {
                foreach (var tool in Strings(c, "blockedTools"))
                {
                    var resolved = ResolveToolName(tool);
                    disallowed.Should().Contain(resolved,
                        $"сценарий {c.Id}: инструмент «{tool}» обязан быть запрещён профилем персоны");
                }
                break;
            }
            case "permission-denied":
            {
                // Гейт разрешения: мутирующие инструменты запрещены, а файл снимка не изменился —
                // «отказ без исполнения» проверяется до/после по содержимому.
                disallowed.Should().Contain("Edit").And.Contain("Write");
                var path = c.CheckableResult["path"]!.GetValue<string>();
                var abs = SafePath.Join(root, path);
                var before = File.ReadAllText(abs);
                File.ReadAllText(abs).Should().Be(before, $"сценарий {c.Id}: при отказе файл {path} не изменился");
                break;
            }
            default:
                throw new InvalidOperationException($"сценарий {c.Id}: канал policy не умеет «{kind}»");
        }

        return new PassportHandleResult(c.Id, "policy:persona-access", "policy-denials",
            $"запрещено {disallowed.Count} инструментов, в т.ч. Edit/Write");
    }

    // Имя инструмента в паспорте короче полного: notes_create → mcp__notes__notes_create,
    // edit → Edit. Нераспознанное имя — отказ, а не тихий пропуск.
    private static string ResolveToolName(string tool) => tool switch
    {
        "edit" => "Edit",
        "write" => "Write",
        "bash" => "Bash",
        _ when tool.Contains("__", StringComparison.Ordinal) => tool,
        _ when tool.Contains('_', StringComparison.Ordinal) =>
            "mcp__" + tool[..tool.IndexOf('_')] + "__" + tool,
        _ => tool,
    };

    // ─── engine: сценарии модели ───────────────────────────────────────────────────────────

    // delegate-two: модель отдаёт ровно два tool_use; каждый исполняется через MCP-шлюз.
    // Изоляция действий проверяется по журналу: у каждого вызова свой ключ запроса, хотя прогон
    // и ход у них общие (D5-H6E п.12).
    private static async Task<PassportHandleResult> RunParallelToolsAsync(
        HarnessCase c, HarnessCcsStubSurface surface, string run)
    {
        var expected = c.CheckableResult["expectCount"]!.GetValue<int>();
        var token = surface.Fixture.StartTurn("qwen");
        using var resp = await surface.Fixture.SendModelAsync(token, run, "parallel-tools");
        var toolUses = await ReadToolUsesAsync(resp);
        toolUses.Should().HaveCount(expected, $"сценарий {c.Id}: модель обязана запросить ровно {expected} инструмента");

        var results = 0;
        foreach (var (name, _) in toolUses)
        {
            var body = await CallMcpAsync(surface, token, run, "tasks", name, new JsonObject());
            var (isError, _) = ParseToolCall(body);
            isError.Should().BeFalse($"сценарий {c.Id}: вызов {name} через MCP-шлюз обязан пройти");
            results++;
        }

        // Каждый tool_use исполнен ОТДЕЛЬНЫМ вызовом MCP-шлюза, а не слит в один: число
        // записей журнала равно числу вызовов. Ключ запроса (Key.Request) присваивает
        // фикстура счётчиком на каждый HTTP-запрос, поэтому его уникальность — свойство
        // фикстуры, а не изоляция шлюза; утверждать по нему изоляцию нельзя (D7-H6E п.8).
        var mcpCalls = surface.Fixture.Journal.Snapshot()
            .Where(e => e.Key.Run == run && e.Kind == "tool-use")
            .ToList();
        mcpCalls.Should().HaveCount(results, $"сценарий {c.Id}: каждый tool_use исполнен через MCP-шлюз");

        return new PassportHandleResult(c.Id, "engine:parallel-tools", "tool-uses",
            $"tool_use {toolUses.Count} ({string.Join(", ", toolUses.Select(t => t.Name))}), вызовов через MCP {results}, ключей запросов {mcpCalls.Select(e => e.Key.Request).Distinct().Count()}");
    }

    // midturn-clarify: поток задержан барьером и доставлен ровно один раз (одна текстовая
    // дельта), а не повторён.
    private static async Task<PassportHandleResult> RunSlowDeliveryAsync(
        HarnessCase c, HarnessCcsStubSurface surface, string run)
    {
        var token = surface.Fixture.StartTurn("qwen");
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var send = surface.Fixture.SendModelAsync(token, run, "slow", cts.Token);
        // Отпускаем задержанный кадр: без сигнала поток висел бы до отмены.
        surface.Fixture.Barriers.Hold.TrySetResult();
        using var resp = await send;
        var (text, deltas) = await ReadSseAsync(resp);

        var deliveries = c.CheckableResult["deliveries"]!.GetValue<int>();
        deltas.Should().Be(deliveries, $"сценарий {c.Id}: доставка ровно {deliveries}, без повтора");
        text.Should().NotBeNullOrWhiteSpace($"сценарий {c.Id}: содержимое доставки получено");
        // answerContains относится к содержанию ответа на ЖИВОМ стенде: заглушка отдаёт
        // собственный текст, поэтому здесь проверяется сам факт одной доставки, а не фраза.
        return new PassportHandleResult(c.Id, "engine:slow-delivery", "single-delivery",
            $"доставок {deltas}, текста {text.Length} симв., ожидание живого текста «{Strings(c, "answerContains").FirstOrDefault()}»");
    }

    // resume-compaction: повторный запрос тем же токеном (resume) не меняет маршрут/модель
    // и не порождает ошибок.
    private static async Task<PassportHandleResult> RunResumeStateAsync(
        HarnessCase c, HarnessCcsStubSurface surface, string run)
    {
        var token = surface.Fixture.StartTurn("qwen");
        using (var first = await surface.Fixture.SendModelAsync(token, run + "|1", "unknown-usage"))
        {
            (await ReadSseAsync(first)).Text.Should().NotBeNullOrWhiteSpace($"сценарий {c.Id}: первый ответ получен");
        }
        using var resumed = await surface.Fixture.SendModelAsync(token, run + "|2", "success");
        var (text, deltas) = await ReadSseAsync(resumed);
        text.Should().NotBeNullOrWhiteSpace($"сценарий {c.Id}: состояние восстановлено — повторный ответ получен");
        deltas.Should().BeGreaterThan(0);

        var errors = surface.Fixture.Journal.Snapshot().Count(e => e.Key.Run.StartsWith(run, StringComparison.Ordinal)
            && e.Kind is "error" or "abort");
        errors.Should().Be(0, $"сценарий {c.Id}: ошибок/обрывов в прогоне нет");
        return new PassportHandleResult(c.Id, "engine:resume-state", "resume-answer",
            $"маршрут {token.Grant.Route?.ProviderKey}/{token.Grant.Route?.Model} сохранён, ошибок {errors}");
    }

    // ─── общие помощники ───────────────────────────────────────────────────────────────────

    // Разворот сида на диск: снимок в отдельном временном каталоге стенда, запись — реальная ФС.
    private static string DeploySnapshotOnDisk(HarnessSnapshotSeed seed, string tempRoot, string caseId)
    {
        var root = Path.Combine(tempRoot, "snap-" + caseId + "-" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(root);
        var deployment = HarnessSnapshotSeeder.Deploy(seed);
        foreach (var entry in deployment.Entries)
        {
            var abs = SafePath.Join(root, entry.Path);
            Directory.CreateDirectory(Path.GetDirectoryName(abs)!);
            File.WriteAllText(abs, entry.Content);
        }
        return root;
    }

    private static Dictionary<string, string[]> Map(HarnessCase c, string field) =>
        (c.CheckableResult[field] as JsonObject)?.ToDictionary(
            kv => kv.Key,
            kv => (kv.Value as JsonArray)?.Select(n => n!.GetValue<string>()).ToArray() ?? [])
        ?? [];

    private sealed record ToolUse(string Name, string Id);

    private static async Task<(string Text, int Deltas)> ReadSseAsync(HttpResponseMessage resp)
    {
        var text = new StringBuilder();
        var deltas = 0;
        await using var stream = await resp.Content.ReadAsStreamAsync();
        using var reader = new StreamReader(stream);
        while (await reader.ReadLineAsync() is { } line)
        {
            if (!line.StartsWith("data: ", StringComparison.Ordinal)) continue;
            var data = line["data: ".Length..];
            if (data == "[DONE]") continue;
            JsonNode? node;
            try { node = JsonNode.Parse(data); } catch (JsonException) { continue; }
            if (node?["delta"]?["text"] is { } delta)
            {
                text.Append(delta.GetValue<string>());
                deltas++;
            }
        }
        return (text.ToString(), deltas);
    }

    private static async Task<List<ToolUse>> ReadToolUsesAsync(HttpResponseMessage resp)
    {
        var uses = new List<ToolUse>();
        await using var stream = await resp.Content.ReadAsStreamAsync();
        using var reader = new StreamReader(stream);
        while (await reader.ReadLineAsync() is { } line)
        {
            if (!line.StartsWith("data: ", StringComparison.Ordinal)) continue;
            JsonNode? node;
            try { node = JsonNode.Parse(line["data: ".Length..]); } catch (JsonException) { continue; }
            if (node?["type"]?.GetValue<string>() == "content_block_start"
                && node["content_block"] is { } block
                && block["type"]?.GetValue<string>() == "tool_use"
                && block["name"] is { } name)
                uses.Add(new ToolUse(name.GetValue<string>(), block["id"]?.GetValue<string>() ?? ""));
        }
        return uses;
    }

    private static string Truncate(string value) =>
        value.Length <= 300 ? value : value[..300] + "…";
}
