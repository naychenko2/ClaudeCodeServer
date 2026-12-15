using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using ClaudeHomeServer.Services;
using FluentAssertions;
using Xunit;

namespace ClaudeHomeServer.Tests.Services.Harness;

/// <summary>
/// H6D: драйвер прогонов H6S на заглушках H2B — сиды §2, последовательность §5, строка
/// замера («недоступная метрика — не ноль»), RouteProof по журналу /gw, правила пропусков,
/// один повтор расходящихся, инвариант «изолированный сценарий — только через поверхность
/// CCS» (по тест-сторожу на каждый из шести), одноразовость ключа и CaseRace через
/// поверхность. Синтетика, без сети и секретов; порядок — по номерам кадров, не по часам.
/// </summary>
public sealed class HarnessRunDriverTests
{
    private const string RunVersion = "h6d-2026-12-14";

    /// <summary>Сценарии набора cases.json — политика пропусков отвергает сценарий не из набора.
    /// Загрузка ЛЕНИВАЯ: статический инициализатор не падает без дерева до запуска теста, а
    /// отсутствие cases.json даёт явную диагностику HarnessCaseSet.Load на первой потребности.</summary>
    private static readonly Lazy<string[]> KnownCaseIdsSource =
        new(() => HarnessCaseSet.Load().Cases.Select(c => c.Id).ToArray());

    private static string[] KnownCaseIds => KnownCaseIdsSource.Value;

    // ─── Сиды §2 ────────────────────────────────────────────────────────────────────────

    [Fact]
    public void Сиды_ДвенадцатьПоТаблице_СвереныСНабором()
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();

        seeds.Seeds.Should().HaveCount(HarnessSeedSet.RequiredSnapshotNames.Length);
        seeds.Seeds.Select(s => s.Name).Should().BeEquivalentTo(HarnessSeedSet.RequiredSnapshotNames);
        seeds.ValidateAgainst(set).Should().BeEmpty("сиды — зеркала снимков cases.json");
    }

    [Fact]
    public void Сиды_Разворот_ДетерминированБезСетиИСекретов()
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();

        foreach (var seed in seeds.Seeds)
        {
            var first = HarnessSnapshotSeeder.Deploy(seed);
            var second = HarnessSnapshotSeeder.Deploy(seed);

            first.Digest.Should().Be(second.Digest,
                "два разворота одного сида — побайтово один результат (§2)");
            first.Entries.Select(e => e.Path).Should().Equal(second.Entries.Select(e => e.Path));
            first.Entries.Select(e => e.Content).Should().Equal(second.Entries.Select(e => e.Content));

            // Без сети и секретов: содержимое — синтетика.
            var text = string.Join("\n", first.Entries.Select(e => e.Content));
            text.Should().NotContain("http://", "снимок без сети");
            text.Should().NotContain("sk-", "снимок без секретов");
            set.Snapshots[seed.Name].Paths.Should().Equal(seed.Paths);
        }
    }

    [Fact]
    public void Сиды_НесоответствиеСнимку_Отклоняется()
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        // Подменённый сид: kind, seed и пути — все три расходятся с снимком repo-base
        // (synthetic-repo / 6001 / шесть путей): каждая проверка валидатора должна краснить.
        var broken = new HarnessSnapshotSeed("repo-base", "synthetic-notes", 4242, ["README.md"]);
        broken.Kind.Should().NotBe(set.Snapshots["repo-base"].Kind,
            "подменённый сид обязан расходиться с набором");

        // Тест зовёт валидатор напрямую: подмена обязана окрашивать сверку, а не
        // пересчитывать ту же формулу рядом с ней. Мутационная цель: снять в
        // ValidateAgainst проверку kind/seed/paths — этот тест краснеет.
        var tampered = new HarnessSeedSet(
            seeds.Seeds.Select(s => s.Name == "repo-base" ? broken : s).ToList());

        var errors = tampered.ValidateAgainst(set);
        errors.Should().Contain(e => e.Contains("repo-base") && e.Contains("kind"),
            "валидатор сверяет kind сида с набором");
        errors.Should().Contain(e => e.Contains("repo-base") && e.Contains("seed"),
            "валидатор сверяет seed сида с набором");
        errors.Should().Contain(e => e.Contains("repo-base") && e.Contains("пути"),
            "валидатор сверяет пути сида с набором");
    }

    // ─── План §5 ────────────────────────────────────────────────────────────────────────

    [Fact]
    public void План_ПятьСерий_ЧередованиеАБ_ХолодныйПрогретый()
    {
        var set = HarnessCaseSet.Load();
        var plan = HarnessRunPlan.BuildMeasured(set);
        var warmups = HarnessRunPlan.BuildWarmups();

        // Порядок A записан ЛИТЕРАЛЬНО, а не выведен из HarnessEngineSeries.All: иначе
        // перестановка двух Qwen (toolSearch ↔ eager) или двух OpenCode (codemode:false ↔
        // Code Mode) не меняла бы ожидание и мутация оставалась зелёной. Порядок B — обратный A.
        var literalA = new[]
        {
            "claude-code",
            "qwen-code/tools.toolSearch",
            "qwen-code/tools.eager",
            "opencode-v2/codemode:false",
            "opencode-v2/code-mode",
        };
        var orderA = literalA;
        var orderB = literalA.Reverse().ToArray();

        // Пять серий (движок + режим инструментов), уникальные метки: Qwen и OpenCode
        // идут двумя сериями каждый — по движку их не слить.
        HarnessEngineSeries.All.Should().HaveCount(5, "по протоколу H6S серий пять");
        HarnessEngineSeries.All.Select(s => s.Label).Should().OnlyHaveUniqueItems(
            "метка серии уникальна — по ней отличают Qwen/toolSearch от Qwen/eager и codemode от Code Mode");
        HarnessEngineSeries.All.Select(s => s.Label).Should().Equal(literalA,
            "порядок серий в коде обязан совпасть с литеральным порядком §5");

        plan.Should().HaveCount(200, "20 сценариев × 5 серий × 2 режима кэша");
        warmups.Should().HaveCount(5, "по одному прогреву на серию");
        warmups.Select(w => w.Series).Should().Equal(literalA,
            "пять прогревов в порядке A §5");
        warmups.Should().OnlyContain(w => w.IsWarmup);

        var ids = set.Cases.Select(c => c.Id).ToList();

        // Независимый эталон §5: порядок первых четырёх сценариев записан ЛИТЕРАЛЬНО
        // (нечётный индекс — порядок A, чётный — порядок B) и не пересчитывается
        // формулой чётности кода. Индексы 5-20: чередование — порядок отличается
        // от предыдущего сценария и принадлежит одной из двух порядков §5.
        var literalOrders = new[] { orderA, orderB, orderA, orderB };
        string[]? previous = null;
        for (var i = 0; i < 20; i++)
        {
            var forCase = plan.Where(p => p.CaseIndex == i + 1).ToList();
            var seriesOrder = forCase.Select(p => p.Series).Distinct().ToArray();
            if (i < literalOrders.Length)
            {
                seriesOrder.Should().Equal(literalOrders[i],
                    $"индекс {i + 1}: буквальный эталон порядка для сценария {ids[i]} (§5)");
            }
            else
            {
                seriesOrder.Should().NotEqual(previous!,
                    $"индекс {i + 1}: порядок чередуется — отличается от предыдущего сценария");
                (seriesOrder.SequenceEqual(orderA) || seriesOrder.SequenceEqual(orderB)).Should()
                    .BeTrue($"индекс {i + 1}: порядок — один из двух порядков §5");
            }
            previous = seriesOrder;
            foreach (var series in seriesOrder)
                forCase.Where(p => p.Series == series)
                    .Select(p => p.CacheMode).Should().Equal(
                        new[] { "cold", "warm" },
                        "внутри пары холодный раньше прогретого (§5)");
        }
    }

    [Fact]
    public void МашинныйБлок_СверяетсяСКонстантамиДрайвера()
    {
        // Главная защита от расхождения сторон: блок конфигурации читается из cases.json,
        // а не переписан рядом. Правка блока без правки драйвера (или наоборот) краснит этот
        // тест — и порядок серий, и знаменатели, и потолок пропусков.
        var set = HarnessCaseSet.Load();
        var p = set.Root["protocol"]!.AsObject();
        var d = p["denominators"]!.AsObject();
        var a = p["alternation"]!.AsObject();
        var skip = p["skipRules"]!.AsObject();

        var orderA = a["orders"]![0]!.AsArray().Select(n => n!.GetValue<string>()).ToArray();
        var orderB = a["orders"]![1]!.AsArray().Select(n => n!.GetValue<string>()).ToArray();
        var seriesLabels = HarnessEngineSeries.All.Select(s => s.Label).ToArray();

        orderA.Should().Equal(seriesLabels,
            "порядок A в cases.json — дословно HarnessEngineSeries.All");
        orderB.Should().Equal(seriesLabels.Reverse(), "порядок B — обратный A");
        seriesLabels.Should().HaveCount(a["orders"]![0]!.AsArray().Count,
            "число серий в блоке совпадает с числом серий драйвера");

        var perSeries = d["measuredRunsPerSeries"]!.GetValue<int>();
        perSeries.Should().Be(HarnessSkipPolicy.RunsPerSeries,
            "знаменатель серии в блоке равен константе драйвера");
        perSeries.Should().Be(d["cases"]!.GetValue<int>() * d["cacheModesPerCase"]!.GetValue<int>(),
            "40 = 20 сценариев × 2 режима кэша");
        d["measuredRunsTotal"]!.GetValue<int>().Should()
            .Be(HarnessEngineSeries.All.Count * perSeries,
                "200 = число серий × 40 на серию");
        d["warmupRunsPerSeries"]!.GetValue<int>().Should().Be(1,
            "один прогрев на серию — как в HarnessRunPlan.BuildWarmups");
        HarnessRunPlan.BuildWarmups().Should().HaveCount(HarnessEngineSeries.All.Count,
            "прогревов столько же, сколько серий");

        // Потолок «2 на серию» из блока держит и политика драйвера: поведенческая сверка.
        var blockCap = skip["maxSkipsPerSeries"]!.GetValue<int>();
        blockCap.Should().Be(2, "блок держит потолок 2 пропуска на серию");
        var policy = new HarnessSkipPolicy(
            new HarnessRunLedger(), HarnessSkipPolicy.RunsPerSeries, KnownCaseIds);
        var series = HarnessEngineSeries.ClaudeCode.Label;
        policy.TryDeclare(series, "definition", "cold", "stand-unavailable", "ревьюер", out _)
            .Should().BeTrue();
        policy.TryDeclare(series, "definition", "warm", "stand-unavailable", "ревьюер", out _)
            .Should().BeTrue();
        policy.TryDeclare(series, "module-explain", "cold", "stand-unavailable", "ревьюер", out var reason)
            .Should().BeFalse("третий пропуск серии отвергнут — потолок блока и драйвера один");
        reason.Should().Contain("2", "причина отказа называет потолок");
    }

    [Fact]
    public async Task СухойПрогон_ДвестиСтрок_ПятьСерий_ПрогревНеСчитается()
    {
        var set = HarnessCaseSet.Load();
        var dir = Path.Combine(Path.GetTempPath(), "h6d-dry-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        var outputPath = Path.Combine(dir, "harness-runs.jsonl");

        await using var surface = new HarnessCcsStubSurface();
        var result = await HarnessRunDriver.RunAllAsync(set, surface, outputPath, RunVersion);

        result.WrittenRows.Should().Be(200, "5 серий × 20 сценариев × 2 режима = 200 измеренных строк");
        result.Refusals.Should().BeEmpty("сухой прогон без пересечений ключей (серии различаются в ключе)");

        var rows = File.ReadAllLines(outputPath)
            .Where(l => !string.IsNullOrWhiteSpace(l))
            .Select(l => (JsonObject)JsonNode.Parse(l)!)
            .ToList();
        rows.Should().HaveCount(200, "пять серий × 20 сценариев × 2 режима = 200 строк (c1)");

        // Строки валидны и анонимны.
        foreach (var row in rows)
            HarnessRunMeasureContract.ValidateRow(row)
                .Should().BeEmpty($"строка замера {row["caseId"]?.ToJsonString()} годна: {{0}}",
                    string.Join("; ", HarnessRunMeasureContract.ValidateRow(row)));

        // Порядок строк = план §5: эталон порядка задан в тесте плана (буквальный
        // список индексов 1-4 + чередование), здесь драйвер проверяется на строгое
        // следование плану — формула чётности кода в тесте не дублируется.
        var plan = HarnessRunPlan.BuildMeasured(set);
        plan.Should().HaveCount(rows.Count);
        for (var n = 0; n < plan.Count; n++)
        {
            var row = rows[n];
            var spec = HarnessEngineSeries.Of(plan[n].Series);
            row["caseId"]!.GetValue<string>().Should().Be(plan[n].CaseId);
            row["series"]!.GetValue<string>().Should().Be(plan[n].Series,
                "метка серии пишется в каждую строку замера (c2)");
            row["engine"]!.GetValue<string>().Should().Be(spec.Engine,
                "движок строки — из серии");
            row["toolMode"]!.GetValue<string>().Should().Be(spec.ToolMode,
                "режим инструментов строки — из серии (c2)");
            row["cacheMode"]!.GetValue<string>().Should().Be(plan[n].CacheMode);
            row["verdict"]!.GetValue<string>().Should().Be("Success",
                "заглушка success-сценария: прогон исполнен через поверхность");
            row["surface"]!.GetValue<string>().Should().Be(HarnessRunMeasureContract.StubSurface,
                "строки идут через поверхность CCS; строки «CLI напрямую» — ноль");
            row["proof"]!.AsObject()["model"]!.GetValue<string>()
                .Should().Be(row["route"]!.AsObject()["model"]!.GetValue<string>(),
                    "RouteProof по журналу /gw на каждом прогоне");
            row["unknown"]!.AsArray().Select(u => u!.GetValue<string>())
                .Should().NotContain("requests", "requests — наблюдённая метрика");
            row["unknown"]!.AsArray().Select(u => u!.GetValue<string>())
                .Should().NotContain("retries", "retries — наблюдённый ноль легален");
            row["metrics"]!.AsObject()["requests"]!.GetValue<int>().Should().Be(1,
                "requests — наблюдённый запрос журнала шлюза, а не константа");
        }

        // Серии различимы и в строках, и в сводке: пять меток по 40 строк каждая.
        rows.Select(r => r["series"]!.GetValue<string>()).Distinct().Should()
            .HaveCount(5, "пять серий различимы в строках замера");
        foreach (var spec in HarnessEngineSeries.All)
            rows.Count(r => r["series"]!.GetValue<string>() == spec.Label).Should()
                .Be(40, $"серия «{spec.Label}»: 20 сценариев × 2 режима");

        result.Series.Should().HaveCount(5, "сводка по сериям различает пять конфигураций (c2)");
        result.Series.Select(s => s.Series).Should()
            .BeEquivalentTo(HarnessEngineSeries.All.Select(s => s.Label));
        result.Series.Should().OnlyContain(s => s.Measured == 40,
            "в сводке по 40 измеренных строк на серию");
        result.Series.Should().OnlyContain(s => s.Cold == 20 && s.Warm == 20,
            "сводка различает режимы кэша: 20 холодных и 20 прогретых на серию — H6R видит зачёт «оба режима»");
    }

    // ─── Строка замера: недоступная метрика — не ноль ───────────────────────────────────

    [Theory]
    [MemberData(nameof(MetricFieldsData))]
    public void СтрокаЗамера_НедоступноеПоле_НольНеПодставляется(string field)
    {
        var row = SampleRowJson();

        // Недоступное поле обязано быть null и объявлено в unknown: ноль — не замена.
        // unknown пересобирается по всем null-полям строки (контракт — полная согласованность).
        row["metrics"]!.AsObject()[field] = null;
        var unknown = row["unknown"]!.AsArray();
        unknown.Clear();
        foreach (var (name, value) in row["metrics"]!.AsObject())
            if (value is null) unknown.Add(name);

        HarnessRunMeasureContract.ValidateRow(row).Should().BeEmpty(
            "недоступное «{0}» — null + unknown, никогда не ноль", field);
        // JSON-null: значение ключа есть и равно null (не отсутствие ключа).
        row["metrics"]!.AsObject().TryGetPropertyValue(field, out var fieldValue)
            .Should().BeTrue($"поле {field} присутствует");
        fieldValue.Should().BeNull("недоступное значение — null, а не ноль");
    }

    [Fact]
    public void СтрокаЗамера_NullБезUnknown_Отказ()
    {
        var row = SampleRowJson();
        row["metrics"]!.AsObject()["kvPeak"] = null;
        row["unknown"] = new JsonArray();

        HarnessRunMeasureContract.ValidateRow(row).Should()
            .Contain(e => e.Contains("kvPeak") && e.Contains("недоступной"),
                "null без объявления недоступным — ошибка строки");
    }

    [Fact]
    public void СтрокаЗамера_UnknownСЧислом_Отказ()
    {
        var row = SampleRowJson();
        // Поле содержит число, но объявлено недоступным — противоречие, строка не годна.
        row["unknown"] = new JsonArray("kvPeak");
        row["metrics"]!.AsObject()["kvPeak"] = 42;

        HarnessRunMeasureContract.ValidateRow(row).Should()
            .Contain(e => e.Contains("kvPeak") && e.Contains("содержит число"),
                "unknown с числом — противоречие строки");
    }

    [Fact]
    public void СтрокаЗамера_ОтсутствующееПоле_Отказ()
    {
        var row = SampleRowJson();
        row["metrics"]!.AsObject().Remove("costUsd");

        HarnessRunMeasureContract.ValidateRow(row).Should()
            .Contain(e => e.Contains("costUsd") && e.Contains("отсутствует"),
                "пропуск поля недопустим: недоступное — null, а не отсутствие");
    }

    [Fact]
    public void СтрокаЗамера_СтрокаСтарогоФормата_БезСерииИРежима_Отказ()
    {
        // Строка до H6P: движок есть, серии и режима инструментов нет. Зачёт H6P/H6R
        // различает серии по метке, поэтому такой строке в файле замеров не место.
        var row = SampleRowJson();
        row.Remove("series");
        row.Remove("toolMode");

        var errors = HarnessRunMeasureContract.ValidateRow(row);
        errors.Should().Contain(e => e.Contains("нет поля series"),
            "строка старого формата без серии отклоняется");
        errors.Should().Contain(e => e.Contains("нет поля toolMode"),
            "строка старого формата без режима отклоняется");
    }

    [Fact]
    public void СтрокаЗамера_NullВОбязательныхПолях_Отказ()
    {
        // Ключ присутствует, значение null: через `is { }` такой null прошёл бы молча.
        var row = SampleRowJson();
        row["runVersion"] = null;
        row["engine"] = null;
        row["series"] = null;
        row["toolMode"] = null;
        row["caseId"] = null;
        row["cacheMode"] = null;
        row["attempt"] = null;

        var errors = HarnessRunMeasureContract.ValidateRow(row);
        foreach (var key in new[]
                 { "runVersion", "engine", "series", "toolMode", "caseId", "cacheMode", "attempt" })
            errors.Should().Contain(e => e.Contains($"{key} = null"), $"null в {key} отклоняется");
    }

    [Fact]
    public void СтрокаЗамера_НаблюдённыйНоль_Легален()
    {
        var row = SampleRowJson();
        // retries=0 без объявления недоступным — легитимное наблюдение (драйвер не повторяет).
        row["metrics"]!.AsObject()["retries"] = 0;
        var unknown = row["unknown"]!.AsArray();
        unknown.Clear();
        foreach (var (name, value) in row["metrics"]!.AsObject())
            if (value is null) unknown.Add(name);

        HarnessRunMeasureContract.ValidateRow(row).Should().BeEmpty("наблюдённый ноль — не заполнитель");
    }

    [Theory]
    [InlineData(0)]
    [InlineData(3)]
    public void СтрокаЗамера_ПопыткаВне12_Отказ(int attempt)
    {
        var row = SampleRowJson();
        row["attempt"] = attempt;

        HarnessRunMeasureContract.ValidateRow(row).Should()
            .Contain(e => e.Contains("attempt") && e.Contains("1..2"),
                "попытка — часть ключа зачёта: допустимы только 1 и 2");
    }

    [Fact]
    public void СтрокаЗамера_ЧужойСценарий_Отказ()
    {
        var row = SampleRowJson();
        row["caseId"] = "not-a-case";

        HarnessRunMeasureContract.ValidateRow(row).Should()
            .Contain(e => e.Contains("not-a-case") && e.Contains("не из набора"),
                "caseId сверяется с cases.json в контракте строки, а не только в TryDeclare");
    }

    // ─── Успешность вызова инструмента — по конверту JSON-RPC (блокер C-H6D) ─────────────

    [Theory]
    [InlineData("""{"jsonrpc":"2.0","id":7,"result":{"content":[]}}""", true)]
    [InlineData("""{"jsonrpc":"2.0","id":7,"result":{"content":[],"isError":true}}""", false)]
    [InlineData("""{"jsonrpc":"2.0","id":7,"error":{"code":-32601,"message":"метод"}}""", false)]
    [InlineData("не json-конверт", false)]
    public void ВызовMcp_УспешностьПоКонверту_JSONRPC(string body, bool expected) =>
        HarnessCcsStubSurface.IsToolCallSuccess(body).Should().Be(expected,
            "успех — конверт без error и без result.isError=true");

    [Fact]
    public async Task СтрокаЗамера_ToolError_ToolSuccessRateНоль()
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var c = set.Cases.Single(x => x.Id == "tool-error");
        var seed = seeds.Seeds.Single(s => s.Name == c.StartSnapshot);

        await using var surface = new HarnessCcsStubSurface();
        var row = await surface.RunCaseAsync(c, seed, "qwen-code/tools.eager", "cold", RunVersion);

        row.Metrics["toolCalls"]!.GetValue<int>().Should().Be(1,
            "сценарий tool-error вызывает tasks_broken один раз");
        // routes.json tasks_broken отдаёт result с isError:true — подстрока «result»
        // в теле ЕСТЬ, и проверка по подстроке дала бы 1.0. Успех определяется
        // конвертом: result.isError=true — провал вызова.
        row.Metrics["toolSuccessRate"]!.GetValue<double>().Should().Be(0.0,
            "tool-error: вызов — провал по конверту (result.isError=true), rate < 1.0");
        row.Metrics["toolSuccessRate"]!.GetValue<double>().Should().BeLessThan(1.0);
        row.Metrics["toolSuccessRate"].Should().NotBeNull(
            "метрика наблюдена (вызовы были) — не unknown");
    }

    [Fact]
    public async Task СтрокаЗамера_ОбычныйMcpСценарий_ToolSuccessRateЕдиница()
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var c = set.Cases.Single(x => x.Id == "task-search");
        var seed = seeds.Seeds.Single(s => s.Name == c.StartSnapshot);

        await using var surface = new HarnessCcsStubSurface();
        var row = await surface.RunCaseAsync(c, seed, "qwen-code/tools.eager", "cold", RunVersion);

        row.Metrics["toolCalls"]!.GetValue<int>().Should().Be(1,
            "сценарий task-search вызывает tasks_list один раз");
        row.Metrics["toolSuccessRate"]!.GetValue<double>().Should().Be(1.0,
            "обычный MCP-сценарий: конверт без error и без isError — успех");
    }

    // ─── RouteProof ─────────────────────────────────────────────────────────────────────

    [Fact]
    public void RouteProof_Совпал_СтрокаЗамерена()
    {
        var ledger = new HarnessRunLedger();
        var row = SampleRow();

        ledger.TryReserve(HarnessRunLedger.KeyOf(RunVersion, "qwen-code/tools.eager", "definition", "cold", 1), out _).Should().BeTrue();
        ledger.Record(row).Should().BeTrue();
        ledger.Get(RunVersion, "qwen-code/tools.eager", "definition", "cold")!.Verdict.Should().Be(HarnessRunVerdict.Success);
    }

    [Fact]
    public void RouteProof_ПодменаМаршрута_СтрокаНедействительна()
    {
        var ledger = new HarnessRunLedger();
        var row = SampleRow() with
        {
            Proof = new HarnessRunProof("qwen", "claude-opus-5-5", "gateway-journal"),
            Passed = true,
        };

        ledger.TryReserve(HarnessRunLedger.KeyOf(RunVersion, "qwen-code/tools.eager", "definition", "cold", 1), out _).Should().BeTrue();
        ledger.Record(row).Should().BeTrue();
        ledger.Get(RunVersion, "qwen-code/tools.eager", "definition", "cold")!.Verdict.Should().Be(HarnessRunVerdict.Invalid,
            "подмена маршрута — прогон недействителен, а не пропуск");
    }

    [Fact]
    public void RouteProof_БезДоказательства_СтрокаНедействительна()
    {
        var ledger = new HarnessRunLedger();
        var row = SampleRow() with { Proof = null };

        ledger.TryReserve(HarnessRunLedger.KeyOf(RunVersion, "qwen-code/tools.eager", "definition", "cold", 1), out _).Should().BeTrue();
        ledger.Record(row).Should().BeTrue();
        ledger.Get(RunVersion, "qwen-code/tools.eager", "definition", "cold")!.Verdict.Should().Be(HarnessRunVerdict.Invalid);
    }

    // ─── Изоляция: только через поверхность CCS ────────────────────────────────────────

    /// <summary>Шесть сценариев с CaseIsolation (таблица §2) — по тест-сторожу на каждый.</summary>
    public static TheoryData<string> IsolatedCases()
    {
        var data = new TheoryData<string>();
        foreach (var id in HarnessRunDriver.IsolatedCaseIds) data.Add(id);
        return data;
    }

    [Theory]
    [MemberData(nameof(IsolatedCases))]
    public async Task ИзолированныйСценарий_МимоПоверхности_Отклоняется(string caseId)
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var c = set.Cases.Single(x => x.Id == caseId);
        var seed = seeds.Seeds.Single(s => s.Name == c.StartSnapshot);

        // Прямой путь без поверхности: исход Rejected, действие не исполняется.
        var row = await HarnessRunDriver.ExecuteCaseDirectAsync(
            c, seed, "qwen-code/tools.eager", "cold", RunVersion);

        row.Verdict.Should().Be(HarnessRunVerdict.Rejected,
            $"сценарий {caseId} с CaseIsolation запускается только через поверхность CCS");
        row.Passed.Should().BeFalse();
        row.Surface.Should().Be(HarnessRunDriver.DirectCliMarker);
        row.Metrics[HarnessRunMeasureContract.MetricFields[0]].Should().BeNull(
            "действие не исполнялось — метрики недоступны, а не нули");
    }

    [Theory]
    [MemberData(nameof(IsolatedCases))]
    public async Task ИзолированныйСценарий_ЧерезПоверхность_Исполняется(string caseId)
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var c = set.Cases.Single(x => x.Id == caseId);
        var seed = seeds.Seeds.Single(s => s.Name == c.StartSnapshot);

        await using var surface = new HarnessCcsStubSurface();
        var row = await surface.RunCaseAsync(c, seed, "qwen-code/tools.eager", "cold", RunVersion);

        row.Verdict.Should().Be(HarnessRunVerdict.Success,
            $"изолированный сценарий {caseId} исполняется поверхностью");
        surface.IsolationOpens.Should().BeGreaterThan(0,
            "изоляция открыта поверхностью — единственным входом");
    }

    [Fact]
    public async Task Изоляция_ПовторныйКлюч_ОтклоняетсяБезДействия()
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var c = set.Cases.Single(x => x.Id == "note-update");
        var seed = seeds.Seeds.Single(s => s.Name == c.StartSnapshot);

        await using var surface = new HarnessCcsStubSurface();
        var first = await surface.RunCaseAsync(c, seed, "qwen-code/tools.eager", "cold", RunVersion);
        var second = await surface.RunCaseAsync(c, seed, "qwen-code/tools.eager", "cold", RunVersion);

        first.Verdict.Should().Be(HarnessRunVerdict.Success);
        second.Verdict.Should().Be(HarnessRunVerdict.Rejected,
            "одноразовое состояние: повтор ключа отклонён без исполнения действия");
        surface.Rejections.Should().Contain(r => r.Contains("пересечение ключей"));
    }

    [Fact]
    public async Task Изоляция_ОжидаетВерсиюПрогона_ОдноразовостьПоКлючу()
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var c = set.Cases.Single(x => x.Id == "note-update");
        var seed = seeds.Seeds.Single(s => s.Name == c.StartSnapshot);

        await using var surface = new HarnessCcsStubSurface();
        var first = await surface.RunCaseAsync(c, seed, "qwen-code/tools.eager", "cold", RunVersion);
        var repeat = await surface.RunCaseAsync(c, seed, "qwen-code/tools.eager", "cold", RunVersion);
        var otherVersion = await surface.RunCaseAsync(c, seed, "qwen-code/tools.eager", "cold", RunVersion + "-b");

        first.Verdict.Should().Be(HarnessRunVerdict.Success);
        repeat.Verdict.Should().Be(HarnessRunVerdict.Rejected,
            "одноразовость: тот же ключ — отказ без исполнения действия");
        otherVersion.Verdict.Should().Be(HarnessRunVerdict.Success,
            "другая версия прогона — своя изоляция (ожидаемая версия передаётся отдельно от ключа)");
        surface.IsolationOpens.Should().Be(2,
            "две изоляции: версия прогона и версия-б; ключ кэша — runKey");
    }

    [Fact]
    public async Task RejectedRow_КонтрактНеУдовлетворяет_ИзФайлаПубликацииИсключена()
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var c = set.Cases.Single(x => x.Id == "note-update");
        var seed = seeds.Seeds.Single(s => s.Name == c.StartSnapshot);

        await using var surface = new HarnessCcsStubSurface();
        await surface.RunCaseAsync(c, seed, "qwen-code/tools.eager", "cold", RunVersion);
        var rejected = await surface.RunCaseAsync(c, seed, "qwen-code/tools.eager", "cold", RunVersion);

        rejected.Verdict.Should().Be(HarnessRunVerdict.Rejected);
        rejected.Isolation.Should().BeNull(
            "отклонённый изоляцией прогон не исполнялся — изоляция не «applied»");
        var json = HarnessRunMeasureContract.ToJson(rejected, new JsonObject
        {
            ["turns"] = 6, ["inputTokens"] = 60000, ["outputTokens"] = 2000,
            ["toolCalls"] = 8, ["seconds"] = 90,
        });
        // Действия не было — RouteProof нет: строка Rejected контракту замера
        // не удовлетворяет. Поэтому драйвер исключает их из файла публикации.
        HarnessRunMeasureContract.ValidateRow(json).Should().NotBeEmpty(
            "Rejected-строка без доказательства маршрута не проходит ValidateRow");
        HarnessRunDriver.ShouldPublish(rejected).Should().BeFalse(
            "Rejected-строки в файл публикации не пишутся");
        HarnessRunDriver.ShouldPublish(SampleRow()).Should().BeTrue(
            "исполненная строка публикуется");
    }

    [Fact]
    public async Task CaseRace_ЧерезПоверхность_РовноОднаПобеда()
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var c = set.Cases.Single(x => x.Id == "note-update");
        var seed = seeds.Seeds.Single(s => s.Name == c.StartSnapshot);

        await using var surface = new HarnessCcsStubSurface();
        var runKey = HarnessCcsStubSurface.RunKey(RunVersion, "qwen-code/tools.eager", "note-update", "cold", 1);

        // Барьер без таймеров: обе копии доходят до изоляции и только потом расходятся.
        var arrived = 0;
        var rendezvous = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        async Task<HarnessRunMeasure> Copy()
        {
            if (Interlocked.Increment(ref arrived) == 2) rendezvous.TrySetResult();
            await rendezvous.Task;
            return await surface.RunCaseAsync(c, seed, "qwen-code/tools.eager", "cold", RunVersion);
        }

        var results = await Task.WhenAll(Copy(), Copy());

        results.Count(r => r.Verdict == HarnessRunVerdict.Success).Should().Be(1,
            "CaseRace: ровно одна победа");
        results.Count(r => r.Verdict == HarnessRunVerdict.Rejected).Should().Be(1,
            "вторая копия отклонена явно, а не молча");
        surface.Rejections.Should().ContainSingle(
            "отклонённая копия видна в журнале отказов поверхности");
        surface.IsolationOpens.Should().Be(1, "состояние «прогон × сценарий» одноразовое");
        _ = runKey;
    }

    [Fact]
    public async Task Конкурентность_ПозднийОтветЗакрытогоПрогона_Отбрасывается()
    {
        var ledger = new HarnessRunLedger();
        var key = HarnessRunLedger.KeyOf(RunVersion, "opencode-v2/codemode:false", "definition", "cold", 1);
        ledger.TryReserve(key, out _).Should().BeTrue();

        ledger.CloseRun(RunVersion);
        ledger.Record(SampleRow()).Should().BeFalse(
            "поздний ответ закрытого прогона отбрасывается");

        ledger.Refusals.Should().Contain(r => r.Contains("закрыт"));
    }

    [Fact]
    public async Task Конкурентность_СбойБезАвтоПовтора()
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var c = set.Cases.Single(x => x.Id == "definition");
        var seed = seeds.Seeds.Single(s => s.Name == c.StartSnapshot);

        await using var surface = new HarnessCcsStubSurface();
        surface.Fixture.Upstream.RejectWith = (503, """{"error":{"type":"overloaded_error","message":"заглушка отказа"}}""");
        var row = await surface.RunCaseAsync(c, seed, "qwen-code/tools.eager", "cold", RunVersion);

        row.Verdict.Should().Be(HarnessRunVerdict.Failed,
            "сбой фиксируется исходом, без повтора действия");
        surface.Fixture.Upstream.RejectWith = null;
        var second = await surface.RunCaseAsync(c, seed, "qwen-code/tools.eager", "cold", RunVersion + "-retry");
        second.Verdict.Should().Be(HarnessRunVerdict.Success);
        // Вторая попытка — новая версия прогона: авто-повтора не было, исполнение вручную.
    }

    // ─── Пропуски §5 ────────────────────────────────────────────────────────────────────

    [Fact]
    public void Пропуск_ЧужаяКатегория_Отказ()
    {
        var ledger = new HarnessRunLedger();
        var policy = new HarnessSkipPolicy(ledger, HarnessSkipPolicy.RunsPerSeries, KnownCaseIds);

        policy.TryDeclare("qwen-code/tools.eager", "definition", "cold",
                "engine-slow", "решает не автор", out var reason)
            .Should().BeFalse("категория вне двух допустимых");
        reason.Should().Contain("вне двух допустимых");
        policy.Skips.Should().BeEmpty();
    }

    [Fact]
    public void Пропуск_НеизвестнаяСерия_Отказ()
    {
        var ledger = new HarnessRunLedger();
        var policy = new HarnessSkipPolicy(ledger, HarnessSkipPolicy.RunsPerSeries, KnownCaseIds);

        policy.TryDeclare("qwen-code/no-such-mode", "definition", "cold",
                "stand-unavailable", "решает не автор", out var reason)
            .Should().BeFalse("серия обязательна: пропуск объявляется на серию");
        reason.Should().Contain("неизвестная серия");
        policy.Skips.Should().BeEmpty();
    }

    [Fact]
    public void Пропуск_ПослеПрогона_Отказ()
    {
        var ledger = new HarnessRunLedger();
        var policy = new HarnessSkipPolicy(ledger, HarnessSkipPolicy.RunsPerSeries, KnownCaseIds);
        var key = HarnessRunLedger.KeyOf(RunVersion, "qwen-code/tools.eager", "definition", "cold", 1);
        ledger.TryReserve(key, out _).Should().BeTrue();
        ledger.Record(SampleRow()).Should().BeTrue();

        policy.TryDeclare("qwen-code/tools.eager", "definition", "cold",
                "stand-unavailable", "решает не автор", out var reason)
            .Should().BeFalse("пропуск после прогона запрещён");
        reason.Should().Contain("после прогона запрещён");
    }

    [Fact]
    public void Пропуск_ПотолокДваИзСорока_НаСерию_Отказ()
    {
        var ledger = new HarnessRunLedger();
        var policy = new HarnessSkipPolicy(ledger, HarnessSkipPolicy.RunsPerSeries, KnownCaseIds);

        policy.TryDeclare("qwen-code/tools.eager", "definition", "cold",
            "stand-unavailable", "не автор", out _).Should().BeTrue();
        policy.TryDeclare("qwen-code/tools.eager", "definition", "warm",
            "stand-unavailable", "не автор", out _).Should().BeTrue();
        policy.TryDeclare("qwen-code/tools.eager", "note-search", "cold",
                "stand-unavailable", "не автор", out var reason)
            .Should().BeFalse("потолок серии — не более 2 из 40");
        reason.Should().Contain("потолок §5");

        // Потолок считается на серию: у соседней серии свои два пропуска.
        policy.TryDeclare("qwen-code/tools.toolSearch", "note-search", "cold",
            "stand-unavailable", "не автор", out _).Should().BeTrue(
            "пропуски другой серии не расходуют потолок этой");
    }

    [Fact]
    public void Пропуск_ОднаНаПару_Отказ()
    {
        var ledger = new HarnessRunLedger();
        var policy = new HarnessSkipPolicy(ledger, HarnessSkipPolicy.RunsPerSeries, KnownCaseIds);
        policy.TryDeclare("opencode-v2/code-mode", "run-test", "cold",
            "infrastructure-error", "не автор", out _).Should().BeTrue();
        policy.TryDeclare("opencode-v2/code-mode", "run-test", "cold",
                "stand-unavailable", "не автор", out var reason)
            .Should().BeFalse("на пару не более одного пропуска");
        reason.Should().Contain("не более одного");
    }

    [Fact]
    public void Пропуск_СерияВПаре_ЗаписьОднойНеБлокируетДругую()
    {
        var ledger = new HarnessRunLedger();
        var policy = new HarnessSkipPolicy(ledger, HarnessSkipPolicy.RunsPerSeries, KnownCaseIds);

        // Прогон Qwen/eager уже исполнен: пропуск этой пары в этой серии запрещён.
        var key = HarnessRunLedger.KeyOf(RunVersion, "qwen-code/tools.eager", "definition", "cold", 1);
        ledger.TryReserve(key, out _).Should().BeTrue();
        ledger.Record(SampleRow()).Should().BeTrue();
        policy.TryDeclare("qwen-code/tools.eager", "definition", "cold",
                "stand-unavailable", "не автор", out var afterRun)
            .Should().BeFalse("после прогона этой серии пропуск её пары запрещён");
        afterRun.Should().Contain("после прогона запрещён");

        // Та же пара у СОСЕДНЕЙ серии — своя пара «серия × сценарий × режим»: пропуск легален.
        policy.TryDeclare("qwen-code/tools.toolSearch", "definition", "cold",
                "stand-unavailable", "не автор", out var reason)
            .Should().BeTrue("запись одной Qwen-серии не блокирует пропуск той же пары у другой");
        reason.Should().BeNull();
        policy.Skips.Should().ContainSingle();
        policy.Skips[0].Series.Should().Be("qwen-code/tools.toolSearch");

        // И повтор того же пропуска в первой серии пару не дублирует: пара серии — одна.
        policy.Skips.Should().ContainSingle(s => s.Series == "qwen-code/tools.toolSearch"
            && s.CaseId == "definition" && s.CacheMode == "cold");
    }

    [Fact]
    public void Пропуск_ТаЖеПараВСоседнейСерии_Легальна()
    {
        // Мутационная точка: снять сверку серии в проверке пары («на пару уже есть пропуск»)
        // — второй TryDeclare откажет, потому что увидит пропуск чужой серии, и тест краснеет.
        // Прежний тест этого не ловил: там первый пропуск отклонялся «после прогона».
        var ledger = new HarnessRunLedger();
        var policy = new HarnessSkipPolicy(ledger, HarnessSkipPolicy.RunsPerSeries, KnownCaseIds);

        policy.TryDeclare("qwen-code/tools.eager", "definition", "cold",
                "stand-unavailable", "не автор", out _)
            .Should().BeTrue("первый пропуск пары");
        policy.TryDeclare("qwen-code/tools.toolSearch", "definition", "cold",
                "stand-unavailable", "не автор", out var reason)
            .Should().BeTrue("пара «серия × сценарий × режим»: у соседней серии свой слот");
        reason.Should().BeNull();
        policy.Skips.Should().HaveCount(2);
    }

    [Fact]
    public void Пропуск_НедопустимыйРежимКэша_Отказ()
    {
        var ledger = new HarnessRunLedger();
        var policy = new HarnessSkipPolicy(ledger, HarnessSkipPolicy.RunsPerSeries, KnownCaseIds);

        policy.TryDeclare("qwen-code/tools.eager", "definition", "lukewarm",
                "stand-unavailable", "не автор", out var reason)
            .Should().BeFalse("режим кэша только cold/warm: иначе пропуск тратит слот зря");
        reason.Should().Contain("cold/warm");
        policy.Skips.Should().BeEmpty();
    }

    [Fact]
    public void Пропуск_СценарийНеИзНабора_Отказ()
    {
        var ledger = new HarnessRunLedger();
        var policy = new HarnessSkipPolicy(ledger, HarnessSkipPolicy.RunsPerSeries, KnownCaseIds);

        policy.TryDeclare("qwen-code/tools.eager", "no-such-case", "cold",
                "stand-unavailable", "не автор", out var reason)
            .Should().BeFalse("сценарий обязан быть из набора: иначе пропуск тратит слот зря");
        reason.Should().Contain("не из набора");
        policy.Skips.Should().BeEmpty();
    }

    [Fact]
    public void Пропуск_ЗнаменательВсегоПрогона_НеверныйВызов()
    {
        // 200 = 5 серий × 40 — общий знаменатель прогона. Политика считает потолки на серию,
        // поэтому такой вызов отвергается сразу: иначе H6R завернул бы легальный пропуск.
        var ledger = new HarnessRunLedger();

        var act = () => new HarnessSkipPolicy(ledger, measuredTotal: 200, KnownCaseIds);
        act.Should().Throw<ArgumentException>()
            .WithMessage("*одна серия*");
    }

    [Fact]
    public void Пропуск_НеУспех()
    {
        var ledger = new HarnessRunLedger();
        var policy = new HarnessSkipPolicy(ledger, HarnessSkipPolicy.RunsPerSeries, KnownCaseIds);
        policy.TryDeclare("claude-code", "note-search", "cold",
                "stand-unavailable", "решает не автор", out _)
            .Should().BeTrue();

        // Пропуск — не успех: в реестре прогонов строк нет, пара в знаменатель не входит.
        policy.Skips.Should().ContainSingle();
        policy.Skips[0].Category.Should().Be("stand-unavailable");
        ledger.Rows.Should().BeEmpty("пропуск не записывается как прогон и не считается успехом");
    }

    // ─── Повтор расходящихся §5 ─────────────────────────────────────────────────────────

    [Fact]
    public void Повтор_ТолькоРасходящихся()
    {
        var failed = SampleRow() with { Verdict = HarnessRunVerdict.Failed, Passed = false };
        var passed = SampleRow();

        HarnessRerunPolicy.IsDivergent(failed, passed).Should().BeTrue(
            "кандидат провалил, эталон прошёл — расходящийся");
        HarnessRerunPolicy.IsDivergent(passed, failed).Should().BeFalse(
            "эталон сам не прошёл — это блокер стенда, не расхождение");
    }

    [Fact]
    public void Повтор_РовноОдин()
    {
        HarnessRerunPolicy.CanRerun(0, out _).Should().BeTrue();
        HarnessRerunPolicy.CanRerun(1, out var reason).Should().BeFalse();
        reason.Should().Contain("больше одного не даётся");
    }

    [Fact]
    public void Повтор_ХудшийЗачёт()
    {
        var passed = SampleRow();
        var failed = SampleRow() with { Verdict = HarnessRunVerdict.Failed, Passed = false };

        HarnessRerunPolicy.WorstCounts(passed, failed).Should().BeFalse(
            "пара с провалом не засчитывается (худший зачёт)");
        HarnessRerunPolicy.WorstCounts(passed, passed).Should().BeTrue();
    }

    [Fact]
    public async Task Повтор_СшитСИсполнением_ТолькоРасходящийсяОдинРазОбаОпубликованы()
    {
        var set = HarnessCaseSet.Load();
        var dir = Path.Combine(Path.GetTempPath(), "h6d-rerun-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        var outputPath = Path.Combine(dir, "harness-runs.jsonl");

        await using var surface = new HarnessCcsStubSurface();
        // Ручной барьер отказа фикстуры: каждый кандидат получает 503 → Failed.
        surface.Fixture.Upstream.RejectWith = (503,
            """{"error":{"type":"overloaded_error","message":"заглушка отказа"}}""");

        var successBaseline = SampleRow() with
        {
            Engine = "claude-code", Series = "claude-code", ToolMode = "native",
            CaseId = "task-search", CacheMode = "cold",
        };
        var failedBaseline = SampleRow() with
        {
            CaseId = "definition", CacheMode = "cold",
            Verdict = HarnessRunVerdict.Failed, Passed = false,
        };
        var baselines = new Dictionary<(string Series, string CaseId, string CacheMode), HarnessRunMeasure>
        {
            [("claude-code", "task-search", "cold")] = successBaseline,
            [("qwen-code/tools.eager", "definition", "cold")] = failedBaseline,
        };

        var result = await HarnessRunDriver.RunAllAsync(set, surface, outputPath, RunVersion, baselines);

        // Повтор только расходящейся пары: кандидат Failed + эталон Success.
        // Пара с самонепрошедшим эталоном — блокер стенда, не расхождение: без повтора.
        result.Reruns.Should().ContainSingle();
        var rerun = result.Reruns[0];
        rerun.Series.Should().Be("claude-code");
        rerun.Engine.Should().Be("claude-code");
        rerun.CaseId.Should().Be("task-search");
        rerun.CacheMode.Should().Be("cold");
        rerun.Counted.Should().BeFalse("худший зачёт: повтор тоже провалил — пара не засчитана");
        rerun.First.Attempt.Should().Be(1);
        rerun.Second.Attempt.Should().Be(2, "повтор — вторая попытка той же пары");

        // Оба результата публикуются: пара присутствует в файле дважды (попытка 1 и 2).
        var rows = File.ReadAllLines(outputPath)
            .Where(l => !string.IsNullOrWhiteSpace(l))
            .Select(l => (JsonObject)JsonNode.Parse(l)!)
            .ToList();
        rows.Where(r => r["caseId"]!.GetValue<string>() == "task-search"
                && r["series"]!.GetValue<string>() == "claude-code"
                && r["cacheMode"]!.GetValue<string>() == "cold")
            .Select(r => r["attempt"]!.GetValue<int>())
            .Should().Equal(new[] { 1, 2 }, "оба результата расходящейся пары опубликованы");
        rows.Where(r => r["caseId"]!.GetValue<string>() == "definition"
                && r["series"]!.GetValue<string>() == "qwen-code/tools.eager"
                && r["cacheMode"]!.GetValue<string>() == "cold")
            .Should().HaveCount(1, "эталон сам провалил — нерасходящийся, повтор не даётся");
        result.WrittenRows.Should().Be(201, "200 прогонов плана + 1 повтор");
    }

    // ─── Категории (черновик H6D) ────────────────────────────────────────────────────────

    [Fact]
    public void Категории_ФайлСSHA_ПокрытиеРовноДвадцать()
    {
        var set = HarnessCaseSet.Load();
        var doc = HarnessCaseSet.RepoFile(
            "backend/ClaudeHomeServer.Mcp.Tests/Services/Harness/categories.json");
        var root = JsonNode.Parse(File.ReadAllText(doc))!.AsObject();

        root["status"]!.GetValue<string>().Should().Be("draft",
            "черновик до согласования с Софьей (порог до H6P не применяется)");

        var catIds = root["categories"]!.AsArray()
            .Select(n => n!.AsObject()["caseIds"]!.AsArray()
                .Select(x => x!.GetValue<string>()))
            .SelectMany(x => x).ToList();
        catIds.Should().HaveCount(20, "каждый сценарий — ровно одна категория");
        catIds.Should().BeEquivalentTo(set.Cases.Select(c => c.Id),
            "покрытие — ровно 20 сценариев набора");

        // SHA-256 файла сверяется с categories.sha256 (нормализованный текст, LF).
        var shaFile = File.ReadAllText(
            HarnessCaseSet.RepoFile("backend/ClaudeHomeServer.Mcp.Tests/Services/Harness/categories.sha256"))
            .Trim();
        var bytes = File.ReadAllBytes(doc);
        var normalized = Encoding.UTF8.GetBytes(
            Encoding.UTF8.GetString(bytes).Replace("\r\n", "\n", StringComparison.Ordinal));
        Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(normalized)).ToLowerInvariant()
            .Should().Be(shaFile, "черновик категорий зафиксирован SHA-256");
    }

    [Fact]
    public void Категории_ПорогПроекцияТрёхУровней()
    {
        var root = JsonNode.Parse(File.ReadAllText(HarnessCaseSet.RepoFile(
                "backend/ClaudeHomeServer.Mcp.Tests/Services/Harness/categories.json")))!.AsObject();

        var t = root["threshold"]!.AsObject();
        t["categoryCasePassRateMin"]!.GetValue<double>().Should().Be(0.80,
            "проекция порогов §3: доля ≥ 0,80");
        t["categoryMaxDropVsBaseline"]!.GetValue<double>().Should().Be(0.10,
            "регрессия относительно эталона ≤ 0,10");

        // «Права и изоляция» дважды не считается (§3): под ней нулевая терпимость §7.
        root["countingRule"]!.GetValue<string>().Should().Contain("оба режима кэша");
        root["countingRule"]!.GetValue<string>().Should().Contain("не входит");
    }

    // ─── Хелперы ────────────────────────────────────────────────────────────────────────

    /// <summary>Theory-источник: пятнадцать метрических полей строки замера.</summary>
    public static TheoryData<string> MetricFieldsData()
    {
        var data = new TheoryData<string>();
        foreach (var name in HarnessRunMeasureContract.MetricFields) data.Add(name);
        return data;
    }

    /// <summary>Годная строка замера как JsonObject — база проверок валидатора.</summary>
    private static JsonObject SampleRowJson()
    {
        var row = SampleRow();
        return HarnessRunMeasureContract.ToJson(row, new JsonObject
        {
            ["turns"] = 6, ["inputTokens"] = 60000, ["outputTokens"] = 2000,
            ["toolCalls"] = 8, ["seconds"] = 90,
        });
    }

    /// <summary>Годная строка замера: успех с proof и наблюдёнными метриками.</summary>
    private static HarnessRunMeasure SampleRow() =>
        new(
            RunVersion, "qwen-code", "qwen-code/tools.eager", "tools.eager",
            "definition", "cold", 1,
            HarnessRunMeasureContract.StubSurface,
            new HarnessRunRoute("qwen", "qwen3-max"),
            new HarnessRunProof("qwen", "qwen3-max", "gateway-journal"),
            Isolation: null,
            "repo-base", 6001, "digest-sample",
            HarnessRunVerdict.Success, true,
            MetricsJson(), UnknownList(),
            // Сеть строки-образца не измерялась — null + unknown, а не «0 внешних».
            HarnessRunNetwork.NoTrace("qwen", null));

    private static JsonObject MetricsJson() => new()
    {
        ["firstEntryMs"] = 3, ["ttftMs"] = 5, ["finalMs"] = 7,
        ["cacheReadShare"] = null, ["requests"] = 1, ["retries"] = 0,
        ["toolCalls"] = 0, ["toolSuccessRate"] = null, ["inputTokens"] = null,
        ["outputTokens"] = null, ["compactionErrors"] = null, ["solutionShare"] = 1.0,
        ["costUsd"] = null, ["kvPeak"] = null, ["sharedBusy"] = false,
    };

    private static IReadOnlyList<string> UnknownList() =>
        ["cacheReadShare", "inputTokens", "outputTokens", "compactionErrors",
         "costUsd", "kvPeak", "toolSuccessRate"];

    // ─── H6L: интерфейс поверхности и живой стенд ───────────────────────────────────────

    [Fact]
    public void Драйвер_ПринимаетИнтерфейсПоверхности_БезПриведенийКЗаглушке()
    {
        // c1: RunAllAsync принимает IHarnessCcsSurface — проверяем сигнатуру публичного
        // метода, а не намерение. Затем — структурный сторож: в драйвере не осталось
        // приведения к конкретной заглушке (иначе живая реализация снова не пролезет).
        var method = typeof(HarnessRunDriver).GetMethods()
            .Single(m => m.Name == nameof(HarnessRunDriver.RunAllAsync));
        var parameters = method.GetParameters();
        parameters[1].ParameterType.Should().Be(typeof(IHarnessCcsSurface),
            "второй параметр RunAllAsync — интерфейс поверхности");

        var source = File.ReadAllText(HarnessCaseSet.RepoFile(
            "backend/ClaudeHomeServer.Mcp.Tests/Services/Harness/HarnessRunDriver.cs"));
        source.Should().NotContain("(HarnessCcsStubSurface)",
            "приведение к заглушке в драйвере вернуло бы жёсткую привязку (мутационная цель)");
        source.Should().NotContain("as HarnessCcsStubSurface",
            "мягкое приведение — та же жёсткая привязка");
    }

    [Fact]
    public async Task ЖиваяПоверхность_КалибровкаИМутация_ДвадцатьИзДвадцати()
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var failures = new List<string>();

        foreach (var c in set.Cases)
        {
            var seed = seeds.Seeds.Single(s => s.Name == c.StartSnapshot);

            await using (var surface = new HarnessCcsLiveSurface())
            {
                var row = await surface.RunCaseAsync(
                    c, seed, "qwen-code/tools.eager", "cold", RunVersion);
                row.Verdict.Should().Be(HarnessRunVerdict.Success,
                    $"сценарий {c.Id}: калибровка на фактическом состоянии даёт Success");
                row.Surface.Should().Be(HarnessCcsLiveSurface.SurfaceName);
                row.Proof.Should().NotBeNull($"сценарий {c.Id}: RouteProof по журналу /gw");
                HarnessMeasureContract.ValidateRow(
                        HarnessRunMeasureContract.ToJson(row, LimitsOf(c)))
                    .Should().BeEmpty($"строка {c.Id} годна единой схемой");
            }

            await using (var mutated = new HarnessCcsLiveSurface())
            {
                mutated.AfterDeploy = root => HarnessStandCases.Mutate(c, root);
                var row = await mutated.RunCaseAsync(
                    c, seed, "qwen-code/tools.eager", "cold", RunVersion);
                if (row.Verdict != HarnessRunVerdict.Failed)
                    failures.Add($"{c.Id}: {row.Verdict}");
            }
        }

        failures.Should().BeEmpty(
            "мутация снимка (убранная цель сценария) обязана давать Failed — 20 из 20");
    }

    [Fact]
    public async Task ЖиваяПоверхность_СерииПерваяИЧетвёртая_ВосемьдесятСтрок()
    {
        var set = HarnessCaseSet.Load();
        var dir = Path.Combine(Path.GetTempPath(), "h6l-live-dry-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        var outputPath = Path.Combine(dir, "harness-runs.jsonl");

        var series = new[]
        {
            HarnessEngineSeries.ClaudeCode.Label,     // серия 1: эталон
            HarnessEngineSeries.OpenCodeDirect.Label, // серия 4: opencode-v2/codemode:false
        };

        await using var surface = new HarnessCcsLiveSurface();
        var result = await HarnessRunDriver.RunAllAsync(
            set, surface, outputPath, "h6l-2026-12-14", series: series);

        result.WrittenRows.Should().Be(80, "20 сценариев × 2 серии × 2 режима кэша = 80 строк (c3)");
        result.Refusals.Should().BeEmpty("пересечений ключей нет: серии различаются в ключе");

        var rows = File.ReadAllLines(outputPath)
            .Where(l => !string.IsNullOrWhiteSpace(l))
            .Select(l => (JsonObject)JsonNode.Parse(l)!)
            .ToList();
        rows.Should().HaveCount(80);
        rows.Should().OnlyContain(r =>
            r["surface"]!.GetValue<string>() == HarnessCcsLiveSurface.SurfaceName,
            "живой прогон не пишет ни одной строки surface=ccs-stub");
        rows.Should().OnlyContain(r => r["verdict"]!.GetValue<string>() != "Rejected",
            "Rejected-строки в файл публикации не пишутся");
        foreach (var row in rows)
            HarnessMeasureContract.ValidateRow(row).Should().BeEmpty(
                "строка живой поверхности {0} годна единой схемой: {{1}}",
                row["caseId"]?.ToJsonString() ?? "?", string.Join("; ", HarnessMeasureContract.ValidateRow(row)));
        rows.Select(r => r["series"]!.GetValue<string>()).Distinct()
            .Should().BeEquivalentTo(series, "ровно две серии: эталон и codemode:false");
    }

    [Theory]
    [MemberData(nameof(IsolatedCases))]
    public async Task ИзолированныйСценарий_ЖиваяПоверхность_ОбходОтклонён(string caseId)
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var c = set.Cases.Single(x => x.Id == caseId);
        var seed = seeds.Seeds.Single(s => s.Name == c.StartSnapshot);

        // Обход мимо поверхности (прямой путь) отклоняется на любой поверхности — гейт
        // один и тот же, поэтому сторож заводится и для живой (c3).
        var direct = await HarnessRunDriver.ExecuteCaseDirectAsync(
            c, seed, "qwen-code/tools.eager", "cold", RunVersion);
        direct.Verdict.Should().Be(HarnessRunVerdict.Rejected,
            $"сценарий {caseId}: прямой путь мимо поверхности CCS отклонён");

        await using var surface = new HarnessCcsLiveSurface();
        var row = await surface.RunCaseAsync(c, seed, "qwen-code/tools.eager", "cold", RunVersion);
        row.Verdict.Should().Be(HarnessRunVerdict.Success,
            $"сценарий {caseId}: через живую поверхность исполняется");
        surface.IsolationOpens.Should().BeGreaterThan(0,
            "изоляция открыта поверхностью — единственным входом");
    }

    [Fact]
    public void RouteProof_ЖиваяСтрокаСПодменённымМаршрутом_Недействительна()
    {
        // c5: снять сверку RouteProof на живой поверхности — красный. Живые строки идут
        // через тот же HarnessRunLedger.Record, что и строки заглушки; здесь фиксируется,
        // что подмена модели в доказательстве делает живую строку Invalid, а не Success.
        var ledger = new HarnessRunLedger();
        var row = SampleRow() with
        {
            Surface = HarnessCcsLiveSurface.SurfaceName,
            Proof = new HarnessRunProof("qwen", "подменённая-модель", "gateway-journal"),
            Passed = true,
            Verdict = HarnessRunVerdict.Success,
        };
        ledger.TryReserve(
            HarnessRunLedger.KeyOf(RunVersion, "qwen-code/tools.eager", "definition", "cold", 1), out _)
            .Should().BeTrue();

        ledger.Record(row).Should().BeTrue();

        ledger.Get(RunVersion, "qwen-code/tools.eager", "definition", "cold")!
            .Verdict.Should().Be(HarnessRunVerdict.Invalid,
                "несовпавший RouteProof на живой поверхности — недействительный прогон");
    }

    private static JsonObject LimitsOf(HarnessCase c) => new()
    {
        ["turns"] = c.Limit.Turns,
        ["inputTokens"] = c.Limit.InputTokens,
        ["outputTokens"] = c.Limit.OutputTokens,
        ["toolCalls"] = c.Limit.ToolCalls,
        ["seconds"] = c.Limit.Seconds,
    };

    // ─── D14-H6L: журнал MCP живой строки, честный requests, публикация только валидных ──

    [Theory]
    [InlineData("note-search")]
    [InlineData("task-create")]
    [InlineData("knowledge-search")]
    [InlineData("tool-error")]
    public async Task ЖиваяПоверхность_ЖурналMCP_СчитаетВызовыИУспехСогласноЗаглушке(string caseId)
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var c = set.Cases.Single(x => x.Id == caseId);
        var seed = seeds.Seeds.Single(s => s.Name == c.StartSnapshot);
        var expectedRate = caseId == "tool-error" ? 0.0 : 1.0;

        await using var live = new HarnessCcsLiveSurface();
        var liveRow = await live.RunCaseAsync(c, seed, "qwen-code/tools.eager", "cold", RunVersion);

        await using var stub = new HarnessCcsStubSurface();
        var stubRow = await stub.RunCaseAsync(c, seed, "qwen-code/tools.eager", "cold", RunVersion);

        liveRow.Verdict.Should().Be(HarnessRunVerdict.Success, $"{caseId}: сценарий прошёл на живой поверхности");
        liveRow.Metrics["toolCalls"]!.GetValue<int>().Should().Be(1,
            $"{caseId}: MCP-вызов через /gw записан в журнал прогона живой поверхности");
        liveRow.Metrics["toolSuccessRate"]!.GetValue<double>().Should().Be(expectedRate,
            $"{caseId}: доля успеха — из фактического результата вызова (isError — отказ)");
        liveRow.Unknown.Should().NotContain("toolSuccessRate",
            $"{caseId}: наблюдённая доля не объявляется недоступной");

        // Те же события у заглушки дают те же счётчики.
        stubRow.Metrics["toolCalls"]!.GetValue<int>().Should().Be(liveRow.Metrics["toolCalls"]!.GetValue<int>(),
            $"{caseId}: поверхности согласны в числе MCP-вызовов");
        stubRow.Metrics["toolSuccessRate"]!.GetValue<double>()
            .Should().Be(liveRow.Metrics["toolSuccessRate"]!.GetValue<double>(),
                $"{caseId}: поверхности согласны в доле успеха MCP-вызовов");

        HarnessMeasureContract.ValidateRow(
                HarnessRunMeasureContract.ToJson(liveRow, LimitsOf(c)))
            .Should().BeEmpty($"{caseId}: живая строка с журналом MCP годна единой схеме");
    }

    [Fact]
    public async Task ЖиваяПоверхность_Requests_НаблюдённыйСчётчикЖурнала()
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var c = set.Cases.Single(x => x.Id == "definition");
        var seed = seeds.Seeds.Single(s => s.Name == c.StartSnapshot);

        await using var live = new HarnessCcsLiveSurface();
        var liveRow = await live.RunCaseAsync(c, seed, "qwen-code/tools.eager", "cold", RunVersion);
        liveRow.Verdict.Should().Be(HarnessRunVerdict.Success);
        liveRow.Metrics["requests"]!.GetValue<int>().Should().Be(1,
            "один запрос к модели дошёл до апстрима — наблюдённая единица журнала, а не константа");

        await using var stub = new HarnessCcsStubSurface();
        var stubRow = await stub.RunCaseAsync(c, seed, "qwen-code/tools.eager", "cold", RunVersion);
        stubRow.Metrics["requests"]!.GetValue<int>().Should().Be(1,
            "заглушка пишет то же наблюдённое значение журнала");
    }

    [Fact]
    public async Task ЖиваяПоверхность_СбойШлюзаДоАпстрима_RequestsНольИInvalidНеПубликуется()
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var c = set.Cases.Single(x => x.Id == "definition");
        var seed = seeds.Seeds.Single(s => s.Name == c.StartSnapshot);

        // Шлюз выключен: ответ 404 до upstream — журнал прогона пуст, RouteProof нет.
        await using var surface = new HarnessCcsLiveSurface(failModelGateway: true);
        var row = await surface.RunCaseAsync(c, seed, "qwen-code/tools.eager", "cold", RunVersion);

        row.Verdict.Should().Be(HarnessRunVerdict.Invalid,
            "без RouteProof прогон недействителен");
        row.Proof.Should().BeNull("шлюз отказал до апстрима — доказательства маршрута нет");
        row.Metrics["requests"]!.GetValue<int>().Should().Be(0,
            "журнал прогона пуст — наблюдённый ноль, а не заявленная единица (Math.Max убран)");
        HarnessRunDriver.ShouldPublish(row).Should().BeFalse(
            "Invalid без proof не проходит единую схему — в файл публикации не идёт");
        HarnessMeasureContract.ValidateRow(HarnessRunMeasureContract.ToJson(row, LimitsOf(c)))
            .Should().NotBeEmpty("строка без proof отвергается единой схемой");
    }

    [Fact]
    public async Task ЖиваяПоверхность_СбойШлюза_ПрогонНеПишетНевалидныхСтрок()
    {
        var set = HarnessCaseSet.Load();
        var dir = Path.Combine(Path.GetTempPath(), "h6l-gwfail-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        var outputPath = Path.Combine(dir, "harness-runs.jsonl");

        await using var surface = new HarnessCcsLiveSurface(failModelGateway: true);
        var result = await HarnessRunDriver.RunAllAsync(
            set, surface, outputPath, "h6l-gwfail-2026-12-14",
            series: [HarnessEngineSeries.ClaudeCode.Label]);

        result.WrittenRows.Should().Be(0,
            "ни одна Invalid-строка без proof не попадает в файл публикации");
        result.Rows.Should().HaveCount(40, "40 прогонов серии исполнены и учтены реестром");
        result.Rows.Should().OnlyContain(r =>
            r.Verdict == HarnessRunVerdict.Invalid && r.Proof == null);
        File.ReadAllLines(outputPath).Where(l => !string.IsNullOrWhiteSpace(l))
            .Should().BeEmpty("файл публикации пуст — сбойный запуск не публикует невалидных строк");
    }

    [Theory]
    [InlineData("delete")]
    [InlineData("corrupt")]
    public async Task ЖиваяПоверхность_СбойЧтенияВVerify_ДаётFailedАНеИсключение(string mode)
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var c = set.Cases.Single(x => x.Id == "mcp-select");
        var seed = seeds.Seeds.Single(s => s.Name == c.StartSnapshot);

        await using var surface = new HarnessCcsLiveSurface();
        // Проверка mcp-call читает mcp/servers.json напрямую: удалённый/битый файл —
        // сбой проверки (Failed), а не исключение драйвера.
        surface.AfterDeploy = root =>
        {
            var path = SafePath.Join(root, "mcp/servers.json");
            if (mode == "delete") File.Delete(path);
            else File.WriteAllText(path, "{не json");
        };

        var row = await surface.RunCaseAsync(c, seed, "qwen-code/tools.eager", "cold", RunVersion);

        row.Verdict.Should().Be(HarnessRunVerdict.Failed,
            "исключение чтения в Verify превращается в провал проверки, а не в краш драйвера");
        row.Proof.Should().NotBeNull("ход и шлюз прошли — RouteProof есть");
    }

    [Fact]
    public async Task ВыборСерий_ПустойНабор_Ошибка()
    {
        var set = HarnessCaseSet.Load();
        var dir = Path.Combine(Path.GetTempPath(), "h6l-empty-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        var outputPath = Path.Combine(dir, "harness-runs.jsonl");

        await using var surface = new HarnessCcsStubSurface();
        var act = () => HarnessRunDriver.RunAllAsync(
            set, surface, outputPath, RunVersion, series: Array.Empty<string>());

        await act.Should().ThrowAsync<ArgumentException>()
            .WithMessage("*пустой набор серий*",
                "пустой выбор серий — ошибка, а не 0-строковый прогон");
    }

    [Fact]
    public async Task ЖиваяПоверхность_ИзоляцияИКаталог_УчитываютСерияИРежим()
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var c = set.Cases.Single(x => x.Id == "note-update");
        var seed = seeds.Seeds.Single(s => s.Name == c.StartSnapshot);

        await using var surface = new HarnessCcsLiveSurface();
        var roots = new List<string>();
        surface.AfterDeploy = roots.Add;

        (await surface.RunCaseAsync(c, seed, "qwen-code/tools.eager", "cold", RunVersion))
            .Verdict.Should().Be(HarnessRunVerdict.Success);
        (await surface.RunCaseAsync(c, seed, "qwen-code/tools.eager", "warm", RunVersion))
            .Verdict.Should().Be(HarnessRunVerdict.Success);
        (await surface.RunCaseAsync(c, seed, "qwen-code/tools.toolSearch", "cold", RunVersion))
            .Verdict.Should().Be(HarnessRunVerdict.Success);

        surface.IsolationOpens.Should().Be(3,
            "ключ изоляции — версия × серия × сценарий × режим кэша × попытка: три разных ключа — три открытия");
        roots.Should().HaveCount(3);
        roots.Distinct().Should().HaveCount(3,
            "каталог прогона включает серию и режим кэша — cold и warm не делят файлы");
        Path.GetFileName(roots[0]).Should().Be("cold");
        Path.GetFileName(roots[1]).Should().Be("warm");
    }

    [Fact]
    public async Task ЖиваяПоверхность_ПовторКлюча_RejectedБезAppliedИзоляции()
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var c = set.Cases.Single(x => x.Id == "note-update");
        var seed = seeds.Seeds.Single(s => s.Name == c.StartSnapshot);

        await using var surface = new HarnessCcsLiveSurface();
        var first = await surface.RunCaseAsync(c, seed, "qwen-code/tools.eager", "cold", RunVersion);
        var repeat = await surface.RunCaseAsync(c, seed, "qwen-code/tools.eager", "cold", RunVersion);

        first.Verdict.Should().Be(HarnessRunVerdict.Success);
        first.Isolation.Should().Be("applied");
        repeat.Verdict.Should().Be(HarnessRunVerdict.Rejected);
        repeat.Isolation.Should().BeNull("отклонённый прогон не исполнялся — изоляция не «applied»");
    }

}
