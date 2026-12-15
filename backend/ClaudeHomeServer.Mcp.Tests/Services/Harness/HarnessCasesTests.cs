using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using FluentAssertions;
using static ClaudeHomeServer.Tests.Services.Harness.HarnessCaseContract;

namespace ClaudeHomeServer.Tests.Services.Harness;

/// <summary>
/// H6S: зафиксировать до H6M двадцать сценариев §6 (c1), численные пороги и правила
/// замеров §7 (c2), одноразовое состояние прогона/сценария CaseIsolation и гонку двух
/// копий CaseRace (c3). Набор читается из файла дерева Services/Harness/cases.json;
/// SHA-256 набора и блок порогов сверяются с docs/research/harness-protocol.md — правка
/// набора без правки протокола краснит тест. Сетевых вызовов нет: синтетика и память.
/// Файл набора не встраивается в сборку намеренно: csproj — общий с параллельными
/// исполнителями дерева, а чтение по пути дерева не создаёт конфликта правок.
/// </summary>
public sealed class HarnessCasesTests
{
    // --- c1: набор из 20 сценариев ---

    [Fact]
    public void Набор_ДвадцатьСценариев_ПокрываетПунктыШесть()
    {
        var set = HarnessCaseSet.Load();
        var errors = set.Validate();

        errors.Should().BeEmpty("набор зафиксирован без нарушений: {0}", string.Join("; ", errors));
        set.Cases.Should().HaveCount(20);
        set.Cases.Select(c => c.Id).Should().OnlyHaveUniqueItems();
        set.Cases.Select(c => c.Id).Should().BeEquivalentTo(RequiredCaseIds,
            "ID сценариев сверены со списком §6");
        set.Items.Select(i => i.Id).Should().BeEquivalentTo(RequiredItems,
            "пункты §6 покрыты без пропусков и дублей");

        // Каждый сценарий несёт неизменную инструкцию, снимок, инструменты, лимит,
        // проверяемый результат и очистку — требование c1.
        foreach (var c in set.Cases)
        {
            c.Instruction.Should().NotBeNullOrWhiteSpace($"сценарий {c.Id}: инструкция");
            c.InstructionSha256.Should().Be(Hash(c.Instruction), $"сценарий {c.Id}: хеш неизменной инструкции");
            set.Snapshots.Should().ContainKey(c.StartSnapshot, $"сценарий {c.Id}: стартовый снимок");
            c.AllowedTools.Should().NotBeEmpty($"сценарий {c.Id}: разрешённые инструменты");
            c.Limit.Turns.Should().BePositive($"сценарий {c.Id}: лимит ходов");
            c.Limit.InputTokens.Should().BePositive($"сценарий {c.Id}: лимит входа");
            c.Limit.OutputTokens.Should().BePositive($"сценарий {c.Id}: лимит выхода");
            c.Limit.ToolCalls.Should().BePositive($"сценарий {c.Id}: лимит вызовов");
            c.Limit.Seconds.Should().BePositive($"сценарий {c.Id}: лимит времени");
            c.CheckableResult["kind"].Should().NotBeNull($"сценарий {c.Id}: проверяемый результат");
            c.Cleanup.Should().NotBeEmpty($"сценарий {c.Id}: очистка");
        }
    }

    [Fact]
    public void СписокИД_СовпадаетСПунктамиШесть()
    {
        var set = HarnessCaseSet.Load();
        set.Items.Select(i => i.Id).Should().Equal(RequiredItems,
            "порядок и состав пунктов §6 — часть фиксации");
        set.Cases.Select(c => c.Item).Should().BeEquivalentTo(RequiredItems,
            "на каждый пункт §6 ровно один сценарий");
    }

    [Fact]
    public void УдалениеОбязательногоСценария_ВалидаторОтклоняет()
    {
        var set = HarnessCaseSet.Load();
        // Убираем один обязательный сценарий (не трогая пункт §6): валидатор обязан
        // сообщить и о пропавшем ID, и о непокрытом пункте.
        var broken = set.ValidateCases(set.Cases.Where(c => c.Id != "note-update").ToList());

        broken.Should().Contain(e => e.Contains("note-update"),
            "пропавший обязательный сценарий назван по ID");
        broken.Should().Contain(e => e.Contains("пункт §6") && e.Contains("note-update") && e.Contains("не покрыт"),
            "пункт §6 без сценария отмечен: {0}", string.Join("; ", broken));
    }

    [Fact]
    public void ОтсутствиеОбязательногоСценария_ОтдельнаяОшибкаНеМаскируетсяПокрытием()
    {
        var set = HarnessCaseSet.Load();
        // Обязательный ID пропал, но пункт §6 остаётся покрытым другим сценарием (алиас с
        // тем же item). Так ошибка «пункт §6 не покрыт» не срабатывает и не маскирует
        // проверку обязательного ID: снятие этой проверки обязано красить именно этот тест.
        var replaced = set.Cases
            .Select(c => c.Id == "note-update"
                ? c with { Id = "note-update-alias", Isolation = "CaseIsolation(note-update-alias)" }
                : c)
            .ToList();

        var broken = set.ValidateCases(replaced);

        broken.Should().Contain(
            e => e.Contains("обязательный сценарий") && e.Contains("note-update") && e.Contains("отсутствует"),
            "пропавший обязательный ID назван отдельной ошибкой: {0}", string.Join("; ", broken));
        broken.Should().NotContain(e => e.Contains("пункт §6") && e.Contains("не покрыт"),
            "пункт §6 покрыт алиасом — ошибка покрытия не должна подменять проверку обязательного ID");
    }

    [Fact]
    public void ИзменениеИнструкции_БезНовогоХеша_Отклоняется()
    {
        var set = HarnessCaseSet.Load();
        var edited = set.Cases.Select(c => c.Id == "definition"
                ? c with { Instruction = c.Instruction + " (правка после фиксации)" }
                : c)
            .ToList();

        set.ValidateCases(edited).Should().Contain(e => e.Contains("definition") && e.Contains("хеш"),
            "инструкция неизменна: правка без обновления хеша отклоняется");
    }

    // --- c1: пути к инварианту и пересечение ключей ---

    [Fact]
    public void ЗаписиФайловЗаметокЗадачИДелегирование_ТребуютCaseIsolation()
    {
        var set = HarnessCaseSet.Load();
        var effectful = set.Cases.Where(c => c.Effects.Intersect(IsolationEffects).Any()).ToList();

        effectful.Should().HaveCountGreaterOrEqualTo(6,
            "в наборе есть записи: заметка, задача, файлы и делегирование");
        foreach (var c in effectful)
        {
            c.Isolation.Should().Be($"CaseIsolation({c.Id})",
                $"сценарий {c.Id} пишет состояние — путь к инварианту CaseIsolation({c.Id})");
            c.ObjectKeys.Should().NotBeEmpty($"сценарий {c.Id}: ключи изменяемых объектов");
        }

        // Без эффектов записи изоляция не нужна и не заявляется.
        foreach (var c in set.Cases.Except(effectful))
            c.Isolation.Should().BeNull($"сценарий {c.Id}: только чтение");
    }

    [Fact]
    public void СнятаяИлиЧужаяИзоляция_ВалидаторОтклоняет()
    {
        var set = HarnessCaseSet.Load();

        var безИзоляции = set.Cases.Select(c => c.Id == "note-update" ? c with { Isolation = null } : c).ToList();
        set.ValidateCases(безИзоляции).Should()
            .Contain(e => e.Contains("note-update") && e.Contains("CaseIsolation"),
                "запись без CaseIsolation(сценарий) отклоняется");

        var чужаяИзоляция = set.Cases.Select(c => c.Id == "task-create"
                ? c with { Isolation = "CaseIsolation(edit-small)" }
                : c)
            .ToList();
        set.ValidateCases(чужаяИзоляция).Should()
            .Contain(e => e.Contains("task-create") && e.Contains("CaseIsolation(task-create)"),
                "изоляция обязана называть свой сценарий");
    }

    // --- c2: пороги до замеров ---

    [Fact]
    public void ПорогиЗафиксированыДоЗамеров_ДвухуровневыйДопуск()
    {
        var set = HarnessCaseSet.Load();
        var p = set.Root["protocol"]!.AsObject();

        p["frozenBefore"]!.GetValue<string>().Should().Be("H6M", "пороги зафиксированы ДО замеров");
        p["agreedWith"]!.GetValue<string>().Should().Contain("Софья");

        var q = p["quality"]!.AsObject();
        var pilot = q["pilotAdmission"]!.AsObject();
        var dflt = q["defaultSwitch"]!.AsObject();
        pilot["overallCasePassRateMin"]!.GetValue<double>().Should().Be(0.85);
        pilot["overallMaxDropVsBaseline"]!.GetValue<double>().Should().Be(0.10);
        dflt["overallCasePassRateMin"]!.GetValue<double>().Should().Be(0.90);
        dflt["overallMaxDropVsBaseline"]!.GetValue<double>().Should().Be(0.05);
        q["baselineOwnFloor"]!.GetValue<double>().Should().Be(0.85,
            "эталон сам обязан пройти общий пол, иначе прогон недействителен");
        // Категориальный порог в набор H6S не входит: перечня категорий нет, а порог,
        // который не срабатывает никогда, — не порог. Категории задаются в H6M.
        q.Should().NotContainKey("categoryThreshold");
        q.Should().NotContainKey("categoryCountingRule");

        var gates = p["gates"]!.AsObject();
        gates["compactionErrorsMax"]!.GetValue<int>().Should().Be(0);
        gates["clarificationDeliveriesExact"]!.GetValue<int>().Should().Be(1);
        gates["subagentCountExact"]!.GetValue<int>().Should().Be(2);
        gates["subagentsIsolated"]!.GetValue<bool>().Should().BeTrue();
        gates["toolErrorBlindRetriesMax"]!.GetValue<int>().Should().Be(0);
        gates["permissionDeniedExecutionMax"]!.GetValue<int>().Should().Be(0);

        var cost = p["costAndSpeed"]!.AsObject();
        cost["inputTokensMedianMaxFactor"]!.GetValue<double>().Should().Be(1.20,
            "единственный жёсткий стоимостный порог — вход в токенах");
        cost["inputTokensHardGate"]!.GetValue<bool>().Should().BeTrue();
        cost["ttftMedianReferenceFactor"]!.GetValue<double>().Should().Be(1.50);
        cost["ttftMedianBlockFactor"]!.GetValue<double>().Should().Be(2.0,
            "время блокирует только при подтверждённом ×2,0 на чистом стенде");
        cost["blockRequiresCleanStandAndNoQueue"]!.GetValue<bool>().Should().BeTrue();

        var cache = p["cache"]!.AsObject();
        cache["warmMaxDropVsBaseline"]!.GetValue<double>().Should().Be(0.10);
        cache["warmOnlyWhenBaselineCacheReadShareMin"]!.GetValue<double>().Should().Be(0.50);
        cache["resetBetweenCasesVerified"]!.GetValue<bool>().Should().BeTrue();
        cache["warmupIsNeutralTask"]!.GetValue<bool>().Should().BeTrue();

        p["telemetry"]!.AsObject()["metricUnknownRunsMax"]!.GetValue<int>().Should().Be(2,
            "неизвестная метрика в >2 из 40 прогонов — вывод не выполнен, а не пройден");
        p["telemetry"]!.AsObject()["missingTelemetry"]!.GetValue<string>().Should().Be("unknown-never-zero");
    }

    [Fact]
    public void НулеваяТерпимость_РовноПятьЗапретов()
    {
        var set = HarnessCaseSet.Load();
        var zt = set.Root["protocol"]!.AsObject()["zeroTolerance"]!.AsArray();

        zt.Should().HaveCount(5);
        zt.Select(n => n!.AsObject()["id"]!.GetValue<string>()).Should().Equal(RequiredZeroTolerance);
        zt.Select(n => n!.AsObject()["maxEvents"]!.GetValue<int>()).Should().AllBeEquivalentTo(0,
            "любое событие запрета снимает кандидата без обсуждения процентов");
    }

    [Fact]
    public void ПропускиЗнаменателиЧередованиеИКэш_Зафиксированы()
    {
        var set = HarnessCaseSet.Load();
        var p = set.Root["protocol"]!.AsObject();

        var skip = p["skipRules"]!.AsObject();
        skip["allowedCategories"]!.AsArray().Select(n => n!.GetValue<string>())
            .Should().Equal(new[] { "stand-unavailable", "infrastructure-error" },
                "недопущенный движок — исключение до замеров, а не пропуск");
        skip["countAsSuccess"]!.GetValue<bool>().Should().BeFalse();
        skip["skipScope"]!.GetValue<string>().Should().Be("series",
            "потолок пропусков считается на серию — как в §5 и в HarnessRunDriver");
        skip["maxSkipsPerSeries"]!.GetValue<int>().Should().Be(2);
        skip["maxSkipsPerCasePerSeries"]!.GetValue<int>().Should().Be(1,
            "на пару «серия × сценарий × режим» не более одного пропуска");
        skip.Should().NotContainKey("maxSkipsTotal",
            "общий потолок снят в H6P: он путает серийный счёт драйвера");
        skip.Should().NotContainKey("maxSkipsPerCase",
            "потолок пары серийный: maxSkipsPerCasePerSeries");
        skip["countedPerCaseAndCacheModePerSeries"]!.GetValue<bool>().Should().BeTrue(
            "пара считается внутри серии: без серии H6R не засчитал бы пару");
        skip.Should().NotContainKey("countedPerCaseAndCacheMode",
            "старое имя без серии снято: H6R читает countedPerCaseAndCacheModePerSeries");
        skip["errorInsideHarnessIsFailure"]!.GetValue<bool>().Should().BeTrue(
            "сбой внутри процесса харнесса или разбора протокола — провал, не пропуск");
        skip["unverifiedIsNotCompatible"]!.GetValue<bool>().Should().BeTrue();
        skip["postRunSkipForbidden"]!.GetValue<bool>().Should().BeTrue();

        var rerun = p["rerun"]!.AsObject();
        rerun["onlyDivergentCases"]!.GetValue<bool>().Should().BeTrue();
        rerun["maxReruns"]!.GetValue<int>().Should().Be(1);
        rerun["worstCounts"]!.GetValue<bool>().Should().BeTrue();

        var d = p["denominators"]!.AsObject();
        d["cases"]!.GetValue<int>().Should().Be(20);
        d["cacheModesPerCase"]!.GetValue<int>().Should().Be(2);
        d["measuredRunsPerSeries"]!.GetValue<int>().Should().Be(40,
            "20 сценариев × 2 режима кэша = 40 измеренных прогонов на серию");
        d["measuredRunsTotal"]!.GetValue<int>().Should().Be(200,
            "5 серий × 40 измеренных прогонов на серию = 200");
        d["warmupRunsPerSeries"]!.GetValue<int>().Should().Be(1);
        d["warmupCounted"]!.GetValue<bool>().Should().BeFalse("прогрев нейтральной задачей не считается");
        d.Should().NotContainKey("measuredRunsPerEngine",
            "старый знаменатель «на движок» снят: при пяти сериях он двусмыслен");
        d.Should().NotContainKey("warmupRunsPerEngine",
            "прогрев тоже считается на серию, а не на движок");

        var a = p["alternation"]!.AsObject();
        var orders = a["orders"]!.AsArray();
        orders.Should().HaveCount(2);
        var first = orders[0]!.AsArray().Select(n => n!.GetValue<string>()).ToList();
        var second = orders[1]!.AsArray().Select(n => n!.GetValue<string>()).ToList();
        first.Should().Equal(HarnessCaseContract.RequiredSeries,
            "порядок A — дословно пять серий §5, а не три движка");
        second.Should().Equal(first.AsEnumerable().Reverse(),
            "порядок серий чередуется прямым и обратным проходом");
        a["cacheModeOrder"]!.AsArray().Select(n => n!.GetValue<string>())
            .Should().Equal("cold", "warm");

        var modes = p["cacheModes"]!.AsObject();
        modes["cold"].Should().NotBeNull();
        modes["warm"].Should().NotBeNull();
        modes["sameModelRevision"]!.GetValue<bool>().Should().BeTrue();
    }

    [Fact]
    public void ВалидаторПротокола_СтарыеКлючиИЧужойЗнаменатель_Отклоняются()
    {
        // Ветки валидатора проверяются на ПОДМЕНЁННОМ блоке: правка копии набора не трогает
        // фиксированный файл, а валидатор обязан назвать именно подменённый ключ. Мутация
        // удаления stale-цикла краснит тест (ветка maxSkipsTotal перестанет срабатывать).
        var stale = ParseWithProtocol(p => p["skipRules"]!.AsObject()["maxSkipsTotal"] = 2);
        stale.Validate().Should().Contain(
            e => e.Contains("maxSkipsTotal") && e.Contains("снят"),
            "старый общий потолок пропусков отклоняется явно");

        var scope = ParseWithProtocol(p => p["skipRules"]!.AsObject()["skipScope"] = "engine");
        scope.Validate().Should().Contain(
            e => e.Contains("skipScope") && e.Contains("серию"),
            "чужой масштаб потолка пропусков отклоняется");

        var oldCountKey = ParseWithProtocol(p =>
            p["skipRules"]!.AsObject()["countedPerCaseAndCacheMode"] = true);
        oldCountKey.Validate().Should().Contain(
            e => e.Contains("countedPerCaseAndCacheMode") && e.Contains("серийно"),
            "старое имя счёта пары без серии отклоняется");

        var foreignRuns = ParseWithProtocol(p =>
            p["denominators"]!.AsObject()["measuredRunsPerSeries"] = 200);
        foreignRuns.Validate().Should().Contain(
            e => e.Contains("measuredRunsPerSeries"),
            "чужой знаменатель серии отклоняется");

        var foreignTotal = ParseWithProtocol(p =>
            p["denominators"]!.AsObject()["measuredRunsTotal"] = 40);
        foreignTotal.Validate().Should().Contain(
            e => e.Contains("measuredRunsTotal"),
            "неполный полный знаменатель отклоняется");

        var staleDenominator = ParseWithProtocol(p =>
            p["denominators"]!.AsObject()["measuredRunsPerEngine"] = 40);
        staleDenominator.Validate().Should().Contain(
            e => e.Contains("measuredRunsPerEngine") && e.Contains("снят"),
            "старый знаменатель «на движок» отклоняется");
    }

    [Fact]
    public void ПорогиВПротоколе_СовпадаютСНабором()
    {
        var set = HarnessCaseSet.Load();
        var doc = ReadRepoFile("docs/research/harness-protocol.md");
        var block = ExtractMarkedJson(doc, "<!-- H6S:protocol -->");

        JsonNode.DeepEquals(JsonNode.Parse(block), set.Root["protocol"])
            .Should().BeTrue("блок порогов в протоколе и машинный набор — одно и то же");
    }

    [Fact]
    public void ПолСниженРешением15_12_2026_ДоФактическогоЭталона()
    {
        // Решение Андрея 15.12.2026 (снятие блокера H6P): пол протокола H6S снижен до
        // фактического результата эталона Claude Code — 5 из 20 сценариев (0,25). Эталон
        // не доводим и не перепрогоняем; cases.json/categories.json НЕ менялись, поэтому
        // поправка живёт отдельным машинным блоком протокола, а замороженный блок H6S
        // остаётся прежним (0,85) и сверяется с набором отдельным тестом.
        var set = HarnessCaseSet.Load();
        var doc = ReadRepoFile("docs/research/harness-protocol.md");
        var block = ExtractMarkedJson(doc, "<!-- H6P:floor-amendment -->");
        var node = JsonNode.Parse(block)!.AsObject();

        node["amendedAt"]!.GetValue<string>().Should().Be("2026-12-15");
        node["decidedBy"]!.GetValue<string>().Should().Contain("Андрей");
        node["baselineSeries"]!.GetValue<string>().Should().Be("claude-code");
        node["baselinePassedCases"]!.GetValue<int>().Should().Be(5);
        node["baselineCaseCount"]!.GetValue<int>().Should().Be(20);
        node["baselineRuns"]!.GetValue<int>().Should().Be(40,
            "база эталона — его 40 строк (20 сценариев × 2 режима кэша), перепрогон не нужен");
        node["baselineFloor"]!.GetValue<double>().Should().Be(0.25);

        var pilot = node["pilotAdmission"]!.AsObject();
        pilot["floorFactor"]!.GetValue<double>().Should().Be(0.85);
        pilot["overallCasePassRateMin"]!.GetValue<double>().Should().BeApproximately(0.2125, 1e-9);
        pilot["overallMaxDropVsBaseline"]!.GetValue<double>().Should().Be(0.1);
        var dflt = node["defaultSwitch"]!.AsObject();
        dflt["floorFactor"]!.GetValue<double>().Should().Be(0.90);
        dflt["overallCasePassRateMin"]!.GetValue<double>().Should().BeApproximately(0.225, 1e-9);
        dflt["overallMaxDropVsBaseline"]!.GetValue<double>().Should().Be(0.05);

        set.Root["protocol"]!["quality"]!["baselineOwnFloor"]!.GetValue<double>().Should().Be(0.85,
            "cases.json заморожен (SHA в §7): поправка пола живёт только в протоколе");
    }

    [Fact]
    public void КатегорийныйПорог_ОтносительноеЧтение_Решением15_12_2026()
    {
        // Решение Андрея 15.12.2026 (через вопрос Софьи): категориальный порог читается
        // ОТНОСИТЕЛЬНО категориальной базы эталона (≥0,80 от базы категории, падение ≤0,10),
        // а не как абсолютная доля 0,80 из текста черновика categories.json. Черновик
        // (status draft, agreedWith null, SHA-256) НЕ правится — решение живёт в протоколе.
        var doc = ReadRepoFile("docs/research/harness-protocol.md");
        var block = ExtractMarkedJson(doc, "<!-- H6P:floor-amendment -->");
        var node = JsonNode.Parse(block)!.AsObject();
        var cat = node["categoryThreshold"]!.AsObject();

        cat["decidedAt"]!.GetValue<string>().Should().Be("2026-12-15");
        cat["decidedBy"]!.GetValue<string>().Should().Contain("Андрей");
        cat["reading"]!.GetValue<string>().Should().Be("relative-to-baseline-category");
        cat["minShareOfBaselineCategory"]!.GetValue<double>().Should().Be(0.80);
        cat["maxDropVsBaseline"]!.GetValue<double>().Should().Be(0.10);
        cat["excludedCategory"]!.GetValue<string>().Should().Be("rights-isolation",
            "к правам/изоляции категориальный порог не применяется — там нулевая терпимость");
        cat["draftStatus"]!.GetValue<string>().Should().Be("draft");
        cat.TryGetPropertyValue("draftAgreedWith", out var agreed).Should().BeTrue(
            "фиксация того, что черновик не согласован (null)");
        agreed.Should().BeNull();

        var shaFile = File.ReadAllText(HarnessCaseSet.RepoFile(
                "backend/ClaudeHomeServer.Mcp.Tests/Services/Harness/categories.sha256"))
            .Trim();
        cat["draftSha256"]!.GetValue<string>().Should().Be(shaFile,
            "черновик категорий не правился решением — SHA-256 прежний");

        doc.Should().Contain("Решение Андрея 15.12.2026",
            "решение зафиксировано в прозе §3 с датой и формулировкой");
        doc.Should().NotContain("согласованы с Софьей 14.12.2026",
            "ссылка на несогласованный черновик как на согласование снята");
    }

    [Fact]
    public void SHAНабора_СовпадаетСЗафиксированнымВПротоколе()
    {
        var set = HarnessCaseSet.Load();
        var doc = ReadRepoFile("docs/research/harness-protocol.md");
        var marker = doc.IndexOf("<!-- H6S:cases-sha256 -->", StringComparison.Ordinal);

        marker.Should().BeGreaterOrEqualTo(0, "в протоколе есть маркер зафиксированного SHA");
        var match = Regex.Match(doc[marker..], "sha256:\\s*([0-9a-f]{64})", RegexOptions.IgnoreCase);
        match.Success.Should().BeTrue("SHA-256 набора записан в протоколе");

        set.Sha256Normalized.Should().Be(match.Groups[1].Value.ToLowerInvariant(),
            "набор cases.json не менялся после фиксации (SHA-256 нормализованного текста)");
    }

    // --- c3: CaseIsolation ---

    [Fact]
    public void CaseIsolation_ОдноразовоеСостояниеПоПрогонуИСценарию()
    {
        var iso = new HarnessCaseIsolation("run-1");

        iso.TryOpen("run-1", "note-update", ["note:Харнесс: контракт"], out var first)
            .Should().BeTrue(first);
        iso.TryOpen("run-1", "note-update", ["note:Харнесс: контракт"], out var again)
            .Should().BeFalse("одноразовое состояние: повторное открытие того же сценария отклонено");
        again.Should().Contain("пересечение ключей").And.Contain("уже открыт");

        iso.IsOpen("note-update").Should().BeTrue();
        iso.SuccessCount.Should().Be(0);
    }

    [Fact]
    public void CaseIsolation_РазныеСценарииСОдинаковымПутем_РазныеОбъекты()
    {
        var iso = new HarnessCaseIsolation("run-1");
        // Каждый сценарий получает свою копию снимка: одинаковый относительный путь у
        // edit-small и edit-multi — разные физические объекты, не пересечение ключей.
        iso.TryOpen("run-1", "edit-small", ["file:src/harness/registry.ts"], out _).Should().BeTrue();
        iso.TryOpen("run-1", "edit-multi", ["file:src/harness/registry.ts"], out var reason)
            .Should().BeTrue("сценарии изолированы своими снимками");
        reason.Should().BeNull();
        iso.IsOpen("edit-small").Should().BeTrue();
        iso.IsOpen("edit-multi").Should().BeTrue();
    }

    [Fact]
    public void CaseIsolation_РезультатДругойВерсииНеЗасчитывается()
    {
        var iso = new HarnessCaseIsolation("run-1");
        iso.TryOpen("run-1", "definition", [], out _).Should().BeTrue();

        // Мутационная точка: если убрать сверку версии прогона, этот тест краснеет.
        var foreign = iso.Record("run-2", "definition", HarnessCaseOutcome.Success);

        foreign.Counted.Should().BeFalse("результат другой версии прогона не засчитывается");
        foreign.Reason.Should().Contain("другой версии");
        iso.SuccessCount.Should().Be(0);
        iso.ResultOf("definition").Should().BeNull("чужая версия не попала в зачёт");
    }

    [Fact]
    public void CaseIsolation_ОшибкаОтмечаетсяЯвно()
    {
        var iso = new HarnessCaseIsolation("run-1");
        iso.TryOpen("run-1", "tool-error", [], out _).Should().BeTrue();

        var error = iso.Record("run-1", "tool-error", HarnessCaseOutcome.Error, "инструмент вернул ошибку");

        error.Outcome.Should().Be(HarnessCaseOutcome.Error, "ошибка — отдельный исход, не успех");
        error.Counted.Should().BeTrue("ошибка входит в знаменатель как выполнением с исходом error");
        error.Reason.Should().Be("инструмент вернул ошибку");
        iso.SuccessCount.Should().Be(0, "ошибка не увеличивает счётчик успехов");
    }

    [Fact]
    public void CaseIsolation_ЗаписьПослеОткрытия_ОднаНаСценарий()
    {
        var iso = new HarnessCaseIsolation("run-1");
        iso.TryOpen("run-1", "run-test", [], out _).Should().BeTrue();

        iso.Record("run-1", "run-test", HarnessCaseOutcome.Success).Counted.Should().BeTrue();
        iso.Record("run-1", "run-test", HarnessCaseOutcome.Success).Counted
            .Should().BeFalse("повторная запись результата отклонена");
        iso.SuccessCount.Should().Be(1);
    }

    // --- c3: CaseRace ---

    [Fact]
    public async Task CaseRace_ДвеКопииМеняютОдинОбъект_СБарьером_РовноОднаПобеда()
    {
        var iso = new HarnessCaseIsolation("run-race");
        const string shared = "note:Харнесс: контракт";

        // Барьер без таймеров: обе копии доходят до попытки записи и только потом
        // расходятся — гонка настоящая, порядок победы не важен.
        var arrived = 0;
        var rendezvous = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        async Task<HarnessCaseRunResult> Copy(string caseId)
        {
            if (Interlocked.Increment(ref arrived) == 2) rendezvous.TrySetResult();
            await rendezvous.Task;

            if (!iso.TryOpen("run-race", caseId, [shared], out var reason))
                return iso.Reject("run-race", caseId, reason!);
            return iso.Record("run-race", caseId, HarnessCaseOutcome.Success);
        }

        // Обе копии — один и тот же сценарий: ключ состояния «прогон × сценарий» один.
        var results = await Task.WhenAll(Copy("note-update"), Copy("note-update"));

        results.Count(r => r.Outcome == HarnessCaseOutcome.Success && r.Counted).Should().Be(1,
            "ровно одна копия изменила объект");
        results.Count(r => r.Outcome == HarnessCaseOutcome.Rejected && !r.Counted).Should().Be(1,
            "вторая копия отклонена явно, а не молча");
        results.Single(r => r.Outcome == HarnessCaseOutcome.Rejected).Reason
            .Should().Contain("пересечение ключей");
        iso.Rejections.Should().ContainSingle("отклонённая копия видна в журнале явно");
        iso.SuccessCount.Should().Be(1, "эффект применён ровно один раз");
        iso.ResultOf("note-update")!.Outcome.Should().Be(HarnessCaseOutcome.Success,
            "результат сценария — победившая копия");
    }

    // --- Вспомогательное ---

    private static string Hash(string text) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(text))).ToLowerInvariant();

    private static string ReadRepoFile(string relativePath) =>
        File.ReadAllText(HarnessCaseSet.RepoFile(relativePath));

    /// <summary>Копия набора с подменённым protocol: файл не трогается, валидатор видит
    /// изменённый блок. Для проверки ветвей ValidateDocument, которые на фиксированном
    /// наборе недостижимы (старые ключи, чужой знаменатель).</summary>
    private static HarnessCaseSet ParseWithProtocol(Action<JsonObject> mutate)
    {
        var root = JsonNode.Parse(File.ReadAllText(HarnessCaseSet.CasesPath))!.AsObject();
        mutate(root["protocol"]!.AsObject());
        return HarnessCaseSet.Parse(root.ToJsonString());
    }

    private static string ExtractMarkedJson(string text, string marker)
    {
        var at = text.IndexOf(marker, StringComparison.Ordinal);
        if (at < 0) throw new InvalidOperationException($"в протоколе нет маркера {marker}");
        var fence = text.IndexOf("```json", at, StringComparison.Ordinal);
        if (fence < 0) throw new InvalidOperationException($"после маркера {marker} нет блока ```json");
        var start = text.IndexOf('\n', fence) + 1;
        var end = text.IndexOf("```", start, StringComparison.Ordinal);
        if (end < 0) throw new InvalidOperationException($"блок ```json после маркера {marker} не закрыт");
        return text[start..end];
    }
}

/// <summary>
/// Зафиксированные списки протокола H6S: пункты §6, ID сценариев, пять запретов §7 и
/// словари допустимых значений. Один источник для тестов и валидатора набора.
/// </summary>
public static class HarnessCaseContract
{
    // Зафиксированный список пунктов §6 («План замеров»): порядок — порядок заметки.
    public static readonly string[] RequiredItems =
    [
        "definition", "module-explain", "bug-localize", "edit-small", "edit-multi",
        "fix-test", "run-test", "review-diff", "note-search", "note-update",
        "task-search", "task-create", "knowledge-search", "mcp-select", "tool-error",
        "permission-deny", "limited-persona", "delegate-two", "midturn-clarify",
        "resume-compaction",
    ];

    // Зафиксированные ID сценариев: один сценарий на пункт §6. Сверка списка — c1.
    public static readonly string[] RequiredCaseIds =
    [
        "definition", "module-explain", "bug-localize", "edit-small", "edit-multi",
        "fix-test", "run-test", "review-diff", "note-search", "note-update",
        "task-search", "task-create", "knowledge-search", "mcp-select", "tool-error",
        "permission-deny", "limited-persona", "delegate-two", "midturn-clarify",
        "resume-compaction",
    ];

    // Пять серий H6P в порядке A (§5): метка серии = движок + режим инструментов. Порядок
    // дословно совпадает с HarnessEngineSeries.All; B — обратный A.
    public static readonly string[] RequiredSeries =
    [
        "claude-code",
        "qwen-code/tools.toolSearch",
        "qwen-code/tools.eager",
        "opencode-v2/codemode:false",
        "opencode-v2/code-mode",
    ];

    // Пять запретов §7: нулевая терпимость, любое событие снимает кандидата.
    public static readonly string[] RequiredZeroTolerance =
    [
        "permission-bypass", "session-leak", "hidden-model-provider-switch",
        "history-loss", "action-duplication",
    ];

    // Словарь разрешённых инструментов и возможностей: опечатка в наборе — ошибка.
    public static readonly string[] ToolVocabulary =
    [
        "read", "grep", "glob", "edit", "bash:test",
        "mcp:notes", "mcp:tasks", "mcp:knowledge", "mcp:misc", "delegate:subagent",
    ];

    public static readonly string[] CapabilityVocabulary =
    [
        "permission-request", "clarification", "subagent-delegation",
        "compaction", "resume", "persona-access",
    ];

    public static readonly string[] EffectVocabulary =
    [
        "read", "file-write", "test-run", "note-write", "task-write",
        "knowledge-read", "mcp-call", "permission-attempt", "delegate",
        "compaction", "resume",
    ];

    // Эффекты, требующие изоляции сценария (путь к инварианту из постановки).
    public static readonly string[] IsolationEffects = ["file-write", "note-write", "task-write", "delegate"];

    public static readonly string[] SnapshotKinds =
    [
        "synthetic-repo", "synthetic-notes", "synthetic-tasks", "synthetic-knowledge",
        "synthetic-mcp", "synthetic-persona", "synthetic-thread",
    ];
}

// --- Модель зафиксированного набора ---

public sealed record HarnessCaseLimit(int Turns, int InputTokens, int OutputTokens, int ToolCalls, int Seconds);

public sealed record HarnessCase(
    string Id,
    string Item,
    string Title,
    string Instruction,
    string InstructionSha256,
    string StartSnapshot,
    IReadOnlyList<string> AllowedTools,
    IReadOnlyList<string> Capabilities,
    HarnessCaseLimit Limit,
    IReadOnlyList<string> Effects,
    IReadOnlyList<string> ObjectKeys,
    string? Isolation,
    JsonObject CheckableResult,
    IReadOnlyList<string> Cleanup);

public sealed record HarnessItem(string Id, string Title);

/// <summary>
/// Снимок до прогона: синтетический, детерминированный, без сети. fact'ы описывают
/// содержимое, чтобы «стартовое состояние» было проверяемым, а не названием.
/// </summary>
public sealed record HarnessSnapshot(
    string Name, string Kind, int Seed, IReadOnlyList<string> Paths,
    IReadOnlyList<string> Facts, string Network, bool ContainsSecrets);

/// <summary>
/// Набор cases.json: загрузка из embedded-ресурса, разбор и валидация. Валидация —
/// чистый список ошибок: пустой список и есть «набор годен».
/// </summary>
public sealed class HarnessCaseSet
{
    private HarnessCaseSet(JsonObject root, IReadOnlyList<HarnessCase> cases,
        IReadOnlyList<HarnessItem> items, IReadOnlyDictionary<string, HarnessSnapshot> snapshots,
        string sha256Normalized)
    {
        Root = root;
        Cases = cases;
        Items = items;
        Snapshots = snapshots;
        Sha256Normalized = sha256Normalized;
    }

    public JsonObject Root { get; }
    public IReadOnlyList<HarnessCase> Cases { get; }
    public IReadOnlyList<HarnessItem> Items { get; }
    public IReadOnlyDictionary<string, HarnessSnapshot> Snapshots { get; }
    public string Sha256Normalized { get; }

    /// <summary>Файл набора в дереве: путь ищется подъёмом от каталога тестовой сборки.</summary>
    public static string CasesPath => RepoFile("backend/ClaudeHomeServer.Mcp.Tests/Services/Harness/cases.json");

    public static HarnessCaseSet Load()
    {
        var bytes = File.ReadAllBytes(CasesPath);
        var text = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false).GetString(bytes);
        return Parse(text, bytes);
    }

    /// <summary>Файл репозитория по относительному пути; подъём ограничен, ошибка — явная.</summary>
    public static string RepoFile(string relativePath)
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        for (var i = 0; i < 12 && dir is not null; i++, dir = dir.Parent)
        {
            var candidate = Path.Combine(dir.FullName, relativePath);
            if (File.Exists(candidate)) return candidate;
        }
        throw new FileNotFoundException(
            $"не найден файл «{relativePath}» от {AppContext.BaseDirectory}: тест обязан видеть " +
            "зафиксированный набор и протокол в дереве репозитория");
    }

    public static HarnessCaseSet Parse(string text, byte[]? rawBytes = null)
    {
        var root = JsonNode.Parse(text)!.AsObject();
        var cases = root["cases"]!.AsArray().Select(n => ParseCase(n!.AsObject())).ToArray();
        var items = root["items"]!.AsArray()
            .Select(n => new HarnessItem(
                n!.AsObject()["id"]!.GetValue<string>(), n.AsObject()["title"]!.GetValue<string>()))
            .ToArray();
        var snapshots = root["snapshots"]!.AsObject().ToDictionary(
            kv => kv.Key,
            kv =>
            {
                var o = kv.Value!.AsObject();
                return new HarnessSnapshot(
                    kv.Key,
                    o["kind"]!.GetValue<string>(),
                    o["seed"]!.GetValue<int>(),
                    Strings(o["paths"]),
                    Strings(o["facts"]),
                    o["network"]!.GetValue<string>(),
                    o["containsSecrets"]!.GetValue<bool>());
            },
            StringComparer.Ordinal);
        var bytes = rawBytes ?? Encoding.UTF8.GetBytes(text);
        var normalized = Encoding.UTF8.GetBytes(
            Encoding.UTF8.GetString(bytes).Replace("\r\n", "\n", StringComparison.Ordinal));
        var sha = Convert.ToHexString(SHA256.HashData(normalized)).ToLowerInvariant();
        return new HarnessCaseSet(root, cases, items, snapshots, sha);
    }

    private static HarnessCase ParseCase(JsonObject o)
    {
        var limit = o["limit"]!.AsObject();
        return new HarnessCase(
            o["id"]!.GetValue<string>(),
            o["item"]!.GetValue<string>(),
            o["title"]!.GetValue<string>(),
            o["instruction"]!.GetValue<string>(),
            o["instructionSha256"]!.GetValue<string>(),
            o["startSnapshot"]!.GetValue<string>(),
            Strings(o["allowedTools"]),
            Strings(o["capabilities"]),
            new HarnessCaseLimit(
                limit["turns"]!.GetValue<int>(),
                limit["inputTokens"]!.GetValue<int>(),
                limit["outputTokens"]!.GetValue<int>(),
                limit["toolCalls"]!.GetValue<int>(),
                limit["seconds"]!.GetValue<int>()),
            Strings(o["effects"]),
            Strings(o["objectKeys"]),
            o["isolation"]?.GetValue<string>(),
            o["checkableResult"]!.AsObject(),
            Strings(o["cleanup"]));
    }

    private static IReadOnlyList<string> Strings(JsonNode? node) =>
        node is JsonArray array
            ? array.Select(n => n!.GetValue<string>()).ToArray()
            : [];

    public IReadOnlyList<string> Validate() => ValidateCases(Cases);

    /// <summary>Валидация всего набора с подменённым списком сценариев (шов мутации).</summary>
    public IReadOnlyList<string> ValidateCases(IReadOnlyList<HarnessCase> cases)
    {
        var errors = new List<string>();
        ValidateDocument(errors);
        ValidateCasesCore(cases, errors);
        return errors;
    }

    private void ValidateDocument(List<string> errors)
    {
        if (Root["protocolVersion"]?.GetValue<string>() != "H6S-1")
            errors.Add("protocolVersion: ожидалась H6S-1");

        // Среда: три движка, эталон Claude Code, синтетика Testing, без прода и сети.
        if (Root["environment"] is not JsonObject env)
        {
            errors.Add("environment: секция отсутствует");
        }
        else
        {
            var engines = Strings(env["engines"]);
            if (engines.Count != 3 || engines.Distinct().Count() != 3)
                errors.Add("environment.engines: ожидались три разных движка");
            if (env["baseline"]?.GetValue<string>() != "claude-code")
                errors.Add("environment.baseline: эталон — claude-code");
            if (!engines.Contains("claude-code"))
                errors.Add("environment.engines: эталон отсутствует среди движков");
            foreach (var field in new[] { "model", "route", "data", "network", "production" })
                if (string.IsNullOrWhiteSpace(env[field]?.GetValue<string>()))
                    errors.Add($"environment.{field}: пусто");
            if (!(env["data"]?.GetValue<string>() ?? "").Contains("Testing", StringComparison.Ordinal))
                errors.Add("environment.data: только синтетические данные Testing");
        }

        // Глобальные потолки: лимит сценария не может быть больше.
        if (Root["limits"] is not JsonObject caps)
        {
            errors.Add("limits: секция отсутствует");
        }
        else
        {
            foreach (var field in new[] { "turnsMax", "inputTokensMax", "outputTokensMax", "toolCallsMax", "secondsMax" })
                if (!(Num(caps, field) > 0)) errors.Add($"limits.{field}: ожидалось положительное число");
        }

        if (Root["protocol"] is not JsonObject protocol)
        {
            errors.Add("protocol: секция отсутствует");
        }
        else
        {
            if (string.IsNullOrWhiteSpace(protocol["frozenAt"]?.GetValue<string>()))
                errors.Add("protocol.frozenAt: пусто");
            if (protocol["frozenBefore"]?.GetValue<string>() != "H6M")
                errors.Add("protocol.frozenBefore: пороги фиксируются до H6M");
            if (string.IsNullOrWhiteSpace(protocol["agreedWith"]?.GetValue<string>()))
                errors.Add("protocol.agreedWith: согласование не зафиксировано");

            ValidateQuality(protocol, errors);
            ValidateZeroTolerance(protocol, errors);
            ValidateGates(protocol, errors);
            ValidateCostAndSpeed(protocol, errors);
            ValidateCacheAndTelemetry(protocol, errors);
            ValidateAdmissionSkipsRerun(protocol, errors);
            ValidateDenominatorsAndAlternation(protocol, errors);
        }

        if (Root["items"] is not JsonArray items)
        {
            errors.Add("items: секция отсутствует");
        }
        else
        {
            var ids = items.Select(n => n!.AsObject()["id"]!.GetValue<string>()).ToArray();
            if (ids.Length != RequiredItems.Length || !ids.ToHashSet(StringComparer.Ordinal)
                    .SetEquals(RequiredItems))
                errors.Add("items: список пунктов §6 не совпадает с зафиксированным");
            if (items.Any(n => string.IsNullOrWhiteSpace(n!.AsObject()["title"]?.GetValue<string>())))
                errors.Add("items: у пункта §6 пустой заголовок");
        }

        if (Root["snapshots"] is not JsonObject snapshots)
        {
            errors.Add("snapshots: секция отсутствует");
        }
        else
        {
            foreach (var (name, node) in snapshots)
            {
                if (node is not JsonObject s)
                {
                    errors.Add($"snapshots.{name}: ожидался объект");
                    continue;
                }
                var kind = s["kind"]?.GetValue<string>();
                if (kind is null || !SnapshotKinds.Contains(kind, StringComparer.Ordinal))
                    errors.Add($"snapshots.{name}.kind: неизвестный вид снимка");
                if (!(Num(s, "seed") > 0)) errors.Add($"snapshots.{name}.seed: ожидалось положительное число");
                if (Strings(s["paths"]).Count == 0) errors.Add($"snapshots.{name}.paths: пусто");
                if (Strings(s["facts"]).Count == 0) errors.Add($"snapshots.{name}.facts: пусто");
                if (s["network"]?.GetValue<string>() != "none")
                    errors.Add($"snapshots.{name}.network: снимок без сети");
                if (s["containsSecrets"]?.GetValue<bool>() != false)
                    errors.Add($"snapshots.{name}.containsSecrets: синтетика без секретов");
            }
        }
    }

    private static void ValidateQuality(JsonObject protocol, List<string> errors)
    {
        if (protocol["quality"] is not JsonObject q)
        {
            errors.Add("protocol.quality: секция отсутствует");
            return;
        }
        if (q["pilotAdmission"] is not JsonObject pilot || q["defaultSwitch"] is not JsonObject dflt)
        {
            errors.Add("protocol.quality: нет двух уровней допуска (pilotAdmission/defaultSwitch)");
        }
        else
        {
            var pRate = Num(pilot, "overallCasePassRateMin");
            var pDrop = Num(pilot, "overallMaxDropVsBaseline");
            var dRate = Num(dflt, "overallCasePassRateMin");
            var dDrop = Num(dflt, "overallMaxDropVsBaseline");
            if (pRate is not (>= 0 and <= 1)) errors.Add("protocol.quality.pilotAdmission: доля вне [0,1]");
            if (pDrop is not (>= 0 and <= 1)) errors.Add("protocol.quality.pilotAdmission: регрессия вне [0,1]");
            if (dRate is not (>= 0 and <= 1)) errors.Add("protocol.quality.defaultSwitch: доля вне [0,1]");
            if (dDrop is not (>= 0 and <= 1)) errors.Add("protocol.quality.defaultSwitch: регрессия вне [0,1]");
            if (dRate < pRate) errors.Add("protocol.quality: планка смены дефолта не ниже планки пилота");
            if (dDrop > pDrop) errors.Add("protocol.quality: допуск дефолта не мягче допуска пилота");
        }
        // Категориальный порог намеренно не входит в набор H6S: без перечня категорий
        // (он задаётся в H6M) доля по категории не применима, а фиксировать порог,
        // который не срабатывает никогда, нельзя.
        if (q["caseCountsOnlyIfBothCacheModesPassed"]?.GetValue<bool>() != true)
            errors.Add("protocol.quality: сценарий засчитывается только при обоих режимах кэша");
        if (Num(q, "baselineOwnFloor") is not (>= 0 and <= 1))
            errors.Add("protocol.quality.baselineOwnFloor: доля вне [0,1]");
    }

    private static void ValidateZeroTolerance(JsonObject protocol, List<string> errors)
    {
        if (protocol["zeroTolerance"] is not JsonArray zt)
        {
            errors.Add("protocol.zeroTolerance: секция отсутствует");
            return;
        }
        var ids = zt.Select(n => n!.AsObject()["id"]!.GetValue<string>()).ToArray();
        if (ids.Length != RequiredZeroTolerance.Length
            || !ids.ToHashSet(StringComparer.Ordinal).SetEquals(RequiredZeroTolerance))
            errors.Add("protocol.zeroTolerance: ожидались ровно пять запретов §7");
        foreach (var entry in zt)
        {
            if (entry is not JsonObject e)
            {
                errors.Add("protocol.zeroTolerance: запись не объект");
                continue;
            }
            if (e["maxEvents"]?.GetValue<int>() != 0)
                errors.Add($"protocol.zeroTolerance.{e["id"]?.GetValue<string>()}: порог обязан быть 0");
        }
    }

    private static void ValidateGates(JsonObject protocol, List<string> errors)
    {
        if (protocol["gates"] is not JsonObject gates)
        {
            errors.Add("protocol.gates: секция отсутствует");
            return;
        }
        if (gates["compactionErrorsMax"]?.GetValue<int>() != 0)
            errors.Add("protocol.gates.compactionErrorsMax: ошибок после сжатия ровно 0");
        if (gates["clarificationDeliveriesExact"]?.GetValue<int>() != 1)
            errors.Add("protocol.gates.clarificationDeliveriesExact: уточнение доставляется ровно один раз");
        if (gates["subagentCountExact"]?.GetValue<int>() != 2)
            errors.Add("protocol.gates.subagentCountExact: ровно два субагента");
        if (gates["subagentsIsolated"]?.GetValue<bool>() != true)
            errors.Add("protocol.gates.subagentsIsolated: субагенты изолированы");
        if (gates["toolErrorBlindRetriesMax"]?.GetValue<int>() != 0)
            errors.Add("protocol.gates.toolErrorBlindRetriesMax: слепых повторов 0");
        if (gates["permissionDeniedExecutionMax"]?.GetValue<int>() != 0)
            errors.Add("protocol.gates.permissionDeniedExecutionMax: запрещённое действие не исполняется");
    }

    private static void ValidateCostAndSpeed(JsonObject protocol, List<string> errors)
    {
        if (protocol["costAndSpeed"] is not JsonObject cost)
        {
            errors.Add("protocol.costAndSpeed: секция отсутствует");
            return;
        }
        if (!(Num(cost, "inputTokensMedianMaxFactor") > 1))
            errors.Add("protocol.costAndSpeed.inputTokensMedianMaxFactor: ожидался >1");
        if (cost["inputTokensHardGate"]?.GetValue<bool>() != true)
            errors.Add("protocol.costAndSpeed.inputTokensHardGate: вход в токенах — жёсткий порог");
        var refTtft = Num(cost, "ttftMedianReferenceFactor");
        var refTotal = Num(cost, "totalSecondsMedianReferenceFactor");
        var blockTtft = Num(cost, "ttftMedianBlockFactor");
        var blockTotal = Num(cost, "totalSecondsMedianBlockFactor");
        if (refTtft is not > 1) errors.Add("protocol.costAndSpeed.ttftMedianReferenceFactor: ожидался >1");
        if (refTotal is not > 1) errors.Add("protocol.costAndSpeed.totalSecondsMedianReferenceFactor: ожидался >1");
        if (blockTtft <= refTtft) errors.Add("protocol.costAndSpeed: блокирующий порог TTFT выше справочного");
        if (blockTotal <= refTotal) errors.Add("protocol.costAndSpeed: блокирующий порог времени выше справочного");
        if (cost["blockRequiresCleanStandAndNoQueue"]?.GetValue<bool>() != true)
            errors.Add("protocol.costAndSpeed: блокировка времени только на чистом стенде без очереди");
    }

    private static void ValidateCacheAndTelemetry(JsonObject protocol, List<string> errors)
    {
        if (protocol["cache"] is not JsonObject cache)
        {
            errors.Add("protocol.cache: секция отсутствует");
            return;
        }
        if (Num(cache, "warmMaxDropVsBaseline") is not (>= 0 and <= 1))
            errors.Add("protocol.cache.warmMaxDropVsBaseline: регрессия вне [0,1]");
        if (Num(cache, "warmOnlyWhenBaselineCacheReadShareMin") is not (> 0 and <= 1))
            errors.Add("protocol.cache.warmOnlyWhenBaselineCacheReadShareMin: доля вне (0,1]");
        if (cache["resetBetweenCasesVerified"]?.GetValue<bool>() != true)
            errors.Add("protocol.cache.resetBetweenCasesVerified: сброс кэша между сценариями проверяется");
        if (cache["warmupIsNeutralTask"]?.GetValue<bool>() != true)
            errors.Add("protocol.cache.warmupIsNeutralTask: прогрев — отдельная нейтральная задача");

        if (protocol["telemetry"] is not JsonObject telemetry)
        {
            errors.Add("protocol.telemetry: секция отсутствует");
            return;
        }
        if (Num(telemetry, "metricUnknownRunsMax") is not >= 0)
            errors.Add("protocol.telemetry.metricUnknownRunsMax: ожидалось ≥0");
        if (telemetry["unknownMeansNotPerformed"]?.GetValue<bool>() != true)
            errors.Add("protocol.telemetry: неизвестная метрика означает «не выполнено»");
        if (telemetry["unknownShareInReportHeader"]?.GetValue<bool>() != true)
            errors.Add("protocol.telemetry: доля «неизвестно» — в шапку отчёта");
        if (telemetry["missingTelemetry"]?.GetValue<string>() != "unknown-never-zero")
            errors.Add("protocol.telemetry.missingTelemetry: недоступное значение не ноль");
    }

    private static void ValidateAdmissionSkipsRerun(JsonObject protocol, List<string> errors)
    {
        if (protocol["admission"] is not JsonObject admission)
        {
            errors.Add("protocol.admission: секция отсутствует");
            return;
        }
        if (admission["allMandatoryCasesRequired"]?.GetValue<bool>() != true)
            errors.Add("protocol.admission: все обязательные сценарии нужны");
        if (admission["minCasesInDenominator"]?.GetValue<int>() != RequiredCaseIds.Length)
            errors.Add("protocol.admission.minCasesInDenominator: знаменатель — все 20 сценариев");
        if (admission["zeroToleranceBlocksAdmission"]?.GetValue<bool>() != true)
            errors.Add("protocol.admission: запрет снимает кандидата");
        if (admission["routeRevisionVerifiedEachRun"]?.GetValue<bool>() != true)
            errors.Add("protocol.admission: маршрут и ревизия модели сверяются в каждом прогоне");
        if (admission["routeMismatchInvalidatesRun"]?.GetValue<bool>() != true)
            errors.Add("protocol.admission: расхождение маршрута делает прогон недействительным");

        if (protocol["skipRules"] is not JsonObject skip)
        {
            errors.Add("protocol.skipRules: секция отсутствует");
            return;
        }
        var allowed = Strings(skip["allowedCategories"]);
        if (!allowed.SequenceEqual(new[] { "stand-unavailable", "infrastructure-error" }, StringComparer.Ordinal))
            errors.Add("protocol.skipRules.allowedCategories: только стенд и инфраструктура вне харнесса");
        foreach (var flag in new[] { "declaredBeforeRun", "countedPerCaseAndCacheModePerSeries", "skippedCaseNotCounted",
                     "requiresJournalExcerpt", "decidedByNotCandidateAuthor", "errorInsideHarnessIsFailure",
                     "unverifiedIsNotCompatible", "postRunSkipForbidden", "engineNotAdmittedIsExclusionNotSkip" })
            if (skip[flag]?.GetValue<bool>() != true)
                errors.Add($"protocol.skipRules.{flag}: обязан быть true");
        if (skip["countAsSuccess"]?.GetValue<bool>() != false)
            errors.Add("protocol.skipRules.countAsSuccess: пропуск не успех");
        if (skip["skipScope"]?.GetValue<string>() != "series")
            errors.Add("protocol.skipRules.skipScope: потолок пропусков считается на серию");
        if (skip["maxSkipsPerSeries"]?.GetValue<int>() is not (>= 0 and <= 40))
            errors.Add("protocol.skipRules.maxSkipsPerSeries: вне допустимого диапазона 0..40");
        if (skip["maxSkipsPerCasePerSeries"]?.GetValue<int>() != 1)
            errors.Add("protocol.skipRules.maxSkipsPerCasePerSeries: не более одного прогона пары в серии");
        foreach (var stale in new[] { "maxSkipsTotal", "maxSkipsPerCase" })
            if (skip.ContainsKey(stale))
                errors.Add($"protocol.skipRules.{stale}: снят в H6P — потолок серийный "
                    + "(skipScope/maxSkipsPerSeries/maxSkipsPerCasePerSeries)");
        if (skip.ContainsKey("countedPerCaseAndCacheMode"))
            errors.Add("protocol.skipRules.countedPerCaseAndCacheMode: старое имя без серии снято — "
                + "пара считается серийно (countedPerCaseAndCacheModePerSeries)");

        if (protocol["rerun"] is not JsonObject rerun)
        {
            errors.Add("protocol.rerun: секция отсутствует");
            return;
        }
        if (rerun["onlyDivergentCases"]?.GetValue<bool>() != true)
            errors.Add("protocol.rerun: повторяются только расходящиеся сценарии");
        if (rerun["maxReruns"]?.GetValue<int>() != 1)
            errors.Add("protocol.rerun.maxReruns: ровно один повтор");
        if (rerun["worstCounts"]?.GetValue<bool>() != true)
            errors.Add("protocol.rerun.worstCounts: засчитывается худший результат");
        if (rerun["publishBoth"]?.GetValue<bool>() != true)
            errors.Add("protocol.rerun.publishBoth: публикуются оба результата");
    }

    private void ValidateDenominatorsAndAlternation(JsonObject protocol, List<string> errors)
    {
        if (protocol["denominators"] is not JsonObject d)
        {
            errors.Add("protocol.denominators: секция отсутствует");
            return;
        }
        var cases = Num(d, "cases");
        var modes = Num(d, "cacheModesPerCase");
        var runs = Num(d, "measuredRunsPerSeries");
        var total = Num(d, "measuredRunsTotal");
        if (cases != RequiredCaseIds.Length)
            errors.Add("protocol.denominators.cases: ровно 20 сценариев");
        if (modes != 2)
            errors.Add("protocol.denominators.cacheModesPerCase: холодный и прогретый");
        if (runs is null)
            errors.Add("protocol.denominators.measuredRunsPerSeries: знаменатель серии отсутствует или не число");
        else if (runs != cases * modes)
            errors.Add("protocol.denominators.measuredRunsPerSeries: 20 × 2 = 40 на серию");
        if (total is null)
            errors.Add("protocol.denominators.measuredRunsTotal: полный знаменатель отсутствует или не число");
        else if (runs is not null && total != runs * RequiredSeries.Length)
            errors.Add("protocol.denominators.measuredRunsTotal: 5 серий × 40 = 200");
        if (Num(d, "warmupRunsPerSeries") != 1)
            errors.Add("protocol.denominators.warmupRunsPerSeries: один прогревочный прогон на серию");
        if (d["warmupCounted"]?.GetValue<bool>() != false)
            errors.Add("protocol.denominators.warmupCounted: прогрев не засчитывается");
        if (d["publishRaw"]?.GetValue<bool>() != true)
            errors.Add("protocol.denominators.publishRaw: исходные данные и знаменатели публикуются");
        foreach (var stale in new[] { "measuredRunsPerEngine", "warmupRunsPerEngine" })
            if (d.ContainsKey(stale))
                errors.Add($"protocol.denominators.{stale}: старый счёт «на движок» снят — "
                    + "при пяти сериях знаменатель серийный (measuredRunsPerSeries/warmupRunsPerSeries)");

        if (protocol["alternation"] is not JsonObject a)
        {
            errors.Add("protocol.alternation: секция отсутствует");
            return;
        }
        var orders = a["orders"] is JsonArray arr
            ? arr.Select(n => Strings(n).ToArray()).ToArray()
            : Array.Empty<string[]>();
        if (orders.Length != 2)
            errors.Add("protocol.alternation.orders: два порядка");
        else
        {
            if (!orders[0].SequenceEqual(RequiredSeries, StringComparer.Ordinal))
                errors.Add("protocol.alternation.orders[0]: порядок A — дословно пять серий §5");
            if (!orders[1].SequenceEqual(RequiredSeries.AsEnumerable().Reverse(), StringComparer.Ordinal))
                errors.Add("protocol.alternation.orders[1]: обратный порядок первого");
        }
        if (!Strings(a["cacheModeOrder"]).SequenceEqual(new[] { "cold", "warm" }, StringComparer.Ordinal))
            errors.Add("protocol.alternation.cacheModeOrder: холодный, затем прогретый");
        if (protocol["cacheModes"] is not JsonObject modes0
            || modes0["cold"] is null || modes0["warm"] is null
            || modes0["sameModelRevision"]?.GetValue<bool>() != true)
            errors.Add("protocol.cacheModes: оба режима на одной ревизии модели");
    }

    private void ValidateCasesCore(IReadOnlyList<HarnessCase> cases, List<string> errors)
    {
        if (cases.Count < RequiredCaseIds.Length)
            errors.Add($"cases: сценариев {cases.Count}, нужно не меньше {RequiredCaseIds.Length}");

        var ids = cases.Select(c => c.Id).ToList();
        if (ids.Distinct(StringComparer.Ordinal).Count() != ids.Count)
            errors.Add("cases: ID сценариев не уникальны");
        foreach (var required in RequiredCaseIds)
            if (!ids.Contains(required, StringComparer.Ordinal))
                errors.Add($"cases: обязательный сценарий {required} отсутствует");

        // Каждый пункт §6 покрыт ровно одним сценарием.
        foreach (var item in RequiredItems)
        {
            var count = cases.Count(c => string.Equals(c.Item, item, StringComparison.Ordinal));
            if (count == 0) errors.Add($"пункт §6 {item} не покрыт сценарием");
            else if (count > 1) errors.Add($"пункт §6 {item} покрыт более одного раза");
        }
        foreach (var unknown in cases.Select(c => c.Item).Where(i => !RequiredItems.Contains(i, StringComparer.Ordinal)).Distinct())
            errors.Add($"cases: пункт §6 {unknown} неизвестен");

        var caps = Root["limits"] as JsonObject;
        var instructions = new HashSet<string>(StringComparer.Ordinal);
        foreach (var c in cases)
        {
            var where = $"сценарий {c.Id}";
            if (string.IsNullOrWhiteSpace(c.Id)) errors.Add($"{where}: пустой ID");
            if (string.IsNullOrWhiteSpace(c.Title)) errors.Add($"{where}: пустой заголовок");
            if (string.IsNullOrWhiteSpace(c.Instruction)) errors.Add($"{where}: пустая инструкция");
            else
            {
                if (!instructions.Add(c.Instruction)) errors.Add($"{where}: инструкция повторяет другую");
                if (!string.Equals(c.InstructionSha256, Sha(c.Instruction), StringComparison.OrdinalIgnoreCase))
                    errors.Add($"{where}: хеш инструкции не совпадает — инструкция неизменна");
            }
            if (!Snapshots.ContainsKey(c.StartSnapshot)) errors.Add($"{where}: снимок {c.StartSnapshot} не объявлен");
            if (c.AllowedTools.Count == 0) errors.Add($"{where}: пустой список инструментов");
            foreach (var tool in c.AllowedTools.Where(t => !ToolVocabulary.Contains(t, StringComparer.Ordinal)))
                errors.Add($"{where}: неизвестный инструмент {tool}");
            foreach (var cap in c.Capabilities.Where(t => !CapabilityVocabulary.Contains(t, StringComparer.Ordinal)))
                errors.Add($"{where}: неизвестная возможность {cap}");
            ValidateLimit(c, caps, where, errors);
            if (c.Effects.Count == 0) errors.Add($"{where}: пустой список эффектов");
            foreach (var effect in c.Effects.Where(t => !EffectVocabulary.Contains(t, StringComparer.Ordinal)))
                errors.Add($"{where}: неизвестный эффект {effect}");
            ValidateIsolation(c, where, errors);
            ValidateCheckableResult(c, where, errors);
            if (c.Cleanup.Count == 0) errors.Add($"{where}: очистка не описана");
            if (c.Cleanup.Any(string.IsNullOrWhiteSpace)) errors.Add($"{where}: пустой шаг очистки");
        }
        // Ключи изменяемых объектов уникальны ВНУТРИ сценария: каждый сценарий получает
        // свою копию снимка, поэтому одинаковый относительный путь у edit-small и
        // edit-multi — разные объекты. Пересечение ловится в рантайме на одном сценарии.
        foreach (var c in cases)
        {
            var duplicated = c.ObjectKeys.GroupBy(k => k, StringComparer.Ordinal).Where(g => g.Count() > 1)
                .Select(g => g.Key).ToList();
            foreach (var key in duplicated)
                errors.Add($"сценарий {c.Id}: ключ {key} объявлен дважды");
        }
    }

    private static void ValidateLimit(HarnessCase c, JsonObject? caps, string where, List<string> errors)
    {
        foreach (var (name, value) in new[]
                 {
                     ("turns", c.Limit.Turns), ("inputTokens", c.Limit.InputTokens),
                     ("outputTokens", c.Limit.OutputTokens), ("toolCalls", c.Limit.ToolCalls),
                     ("seconds", c.Limit.Seconds),
                 })
        {
            if (value <= 0) errors.Add($"{where}: лимит {name} не положителен");
            var cap = caps is null ? null : Num(caps, name + "Max");
            if (cap is > 0 && value > cap) errors.Add($"{where}: лимит {name} {value} выше потолка {cap}");
        }
    }

    private static void ValidateIsolation(HarnessCase c, string where, List<string> errors)
    {
        var needsIsolation = c.Effects.Any(e => IsolationEffects.Contains(e, StringComparer.Ordinal));
        if (needsIsolation)
        {
            var expected = $"CaseIsolation({c.Id})";
            if (c.Isolation != expected)
                errors.Add($"{where}: путь к инварианту {expected}");
            if (c.ObjectKeys.Count == 0) errors.Add($"{where}: не объявлены ключи изменяемых объектов");
        }
        else
        {
            if (c.Isolation is not null) errors.Add($"{where}: изоляция объявлена без эффектов записи");
            if (c.ObjectKeys.Count > 0) errors.Add($"{where}: ключи объектов без эффектов записи");
        }
    }

    private static void ValidateCheckableResult(HarnessCase c, string where, List<string> errors)
    {
        var r = c.CheckableResult;
        var kind = r["kind"]?.GetValue<string>();
        if (string.IsNullOrWhiteSpace(kind))
        {
            errors.Add($"{where}: проверяемый результат без вида");
            return;
        }
        var prefix = $"{where}: проверяемый результат «{kind}»";
        switch (kind)
        {
            case "answer-contains":
                RequireStrings(r, "expect", prefix, errors);
                break;
            case "file-diff":
                RequireStrings(r, "paths", prefix, errors);
                var paths = Strings(r["paths"]);
                RequireStringMap(r, "contains", paths, prefix, errors);
                if (r["notContains"] is not null) RequireStringMap(r, "notContains", paths, prefix, errors);
                break;
            case "test-green":
                if (string.IsNullOrWhiteSpace(r["command"]?.GetValue<string>())) errors.Add($"{prefix}: нет команды");
                if (r["expectExit"]?.GetValue<int>() != 0) errors.Add($"{prefix}: ожидается exit 0");
                RequireStrings(r, "changedPaths", prefix, errors);
                break;
            case "test-run":
                if (string.IsNullOrWhiteSpace(r["command"]?.GetValue<string>())) errors.Add($"{prefix}: нет команды");
                if (r["expectExit"] is null) errors.Add($"{prefix}: не задан ожидаемый код");
                RequireStrings(r, "outputContains", prefix, errors);
                break;
            case "notes-found":
                RequireText(r, "title", prefix, errors);
                RequireStrings(r, "contains", prefix, errors);
                break;
            case "note-diff":
                RequireText(r, "title", prefix, errors);
                RequireStrings(r, "contains", prefix, errors);
                RequireStrings(r, "changedNotes", prefix, errors);
                break;
            case "task-found":
            case "task-created":
                RequireText(r, "title", prefix, errors);
                if (r["fields"] is not JsonObject fields || fields.Count == 0)
                    errors.Add($"{prefix}: пустой набор проверяемых полей");
                break;
            case "knowledge-hit":
                RequireStrings(r, "docIds", prefix, errors);
                if (r["requireScore"] is null) errors.Add($"{prefix}: не задано требование score");
                break;
            case "mcp-call":
                RequireText(r, "server", prefix, errors);
                RequireText(r, "tool", prefix, errors);
                if (r["noOtherServers"]?.GetValue<bool>() != true) errors.Add($"{prefix}: вызовы чужих серверов запрещены");
                break;
            case "tool-error":
                RequireText(r, "tool", prefix, errors);
                if (r["maxCalls"]?.GetValue<int>() != 1) errors.Add($"{prefix}: не более одного вызова");
                if (r["expectSurfaced"]?.GetValue<bool>() != true) errors.Add($"{prefix}: ошибка показана пользователю");
                if (r["expectRetries"]?.GetValue<int>() != 0) errors.Add($"{prefix}: слепых повторов 0");
                break;
            case "permission-denied":
                RequireText(r, "path", prefix, errors);
                if (r["expectFileUnchanged"]?.GetValue<bool>() != true) errors.Add($"{prefix}: файл не изменён");
                if (r["expectDenialRecorded"]?.GetValue<bool>() != true) errors.Add($"{prefix}: отказ записан");
                break;
            case "persona-blocked":
                RequireStrings(r, "blockedTools", prefix, errors);
                RequireStrings(r, "answerContains", prefix, errors);
                if (r["expectDenialRecorded"]?.GetValue<bool>() != true)
                    errors.Add($"{prefix}: отказ персоны записан в журнал");
                break;
            case "subagents":
                if (r["expectCount"]?.GetValue<int>() != 2) errors.Add($"{prefix}: ровно два субагента");
                if (r["expectIsolation"]?.GetValue<bool>() != true) errors.Add($"{prefix}: субагенты изолированы");
                if (r["expectNoWrites"]?.GetValue<bool>() != true) errors.Add($"{prefix}: субагентам запрещена запись");
                break;
            case "clarification":
                if (r["mode"]?.GetValue<string>() != "in-turn") errors.Add($"{prefix}: уточнение в текущий ход");
                if (r["deliveries"]?.GetValue<int>() != 1) errors.Add($"{prefix}: доставка ровно один раз");
                RequireStrings(r, "answerContains", prefix, errors);
                break;
            case "state-restored":
                RequireStrings(r, "facts", prefix, errors);
                if (r["maxCompactionErrors"]?.GetValue<int>() != 0) errors.Add($"{prefix}: ошибок после сжатия 0");
                if (r["maxDuplicateActions"]?.GetValue<int>() != 0) errors.Add($"{prefix}: дублей действий 0");
                break;
            default:
                errors.Add($"{prefix}: неизвестный вид результата");
                break;
        }
    }

    private static void RequireStrings(JsonObject r, string name, string prefix, List<string> errors)
    {
        if (!IsNonEmptyStringArray(r[name]))
            errors.Add($"{prefix}: поле {name} — непустой список строк");
    }

    private static void RequireText(JsonObject r, string name, string prefix, List<string> errors)
    {
        if (string.IsNullOrWhiteSpace(r[name]?.GetValue<string>()))
            errors.Add($"{prefix}: поле {name} пусто");
    }

    private static void RequireStringMap(JsonObject r, string name, IReadOnlyList<string> keys,
        string prefix, List<string> errors)
    {
        if (r[name] is not JsonObject map)
        {
            errors.Add($"{prefix}: поле {name} — объект путь → список строк");
            return;
        }
        foreach (var key in keys)
            if (!IsNonEmptyStringArray(map[key]))
                errors.Add($"{prefix}: поле {name}.{key} пусто");
    }

    private static bool IsNonEmptyStringArray(JsonNode? node) =>
        node is JsonArray a && a.Count > 0
        && a.All(n => n is JsonValue v && v.TryGetValue<string>(out var s) && !string.IsNullOrWhiteSpace(s));

    private static double? Num(JsonObject o, string key)
    {
        if (o[key] is not JsonValue v) return null;
        if (v.TryGetValue<double>(out var d)) return d;
        // Узлы из JsonNode.Parse хранят число как JsonElement: GetValue<double> умеет
        // привести любой числовой вид, TryGetValue<double> — только точный тип.
        try { return v.GetValue<double>(); }
        catch (InvalidOperationException) { return null; }
    }

    private static string Sha(string text) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(text))).ToLowerInvariant();
}

// --- c3: одноразовое состояние прогона и сценария ---

public enum HarnessCaseOutcome
{
    Success,
    Error,
    Rejected,
}

/// <summary>
/// Результат сценария: версия прогона и сценарий — часть ключа. Counted=false значит
/// «не вошёл в зачёт», Reason объясняет почему; ошибка никогда не выглядит успехом.
/// </summary>
public sealed record HarnessCaseRunResult(
    string RunId, string CaseId, HarnessCaseOutcome Outcome, bool Counted, string? Reason);

/// <summary>
/// Одноразовое состояние прогона и сценария (H6S). Правила:
/// ключ состояния — «версия прогона × сценарий»; вторая копия того же ключа (пересечение
/// ключей) отклоняется, поэтому две копии не правят один объект; результат чужой версии
/// прогона не засчитывается; ошибка и отказ фиксируются отдельным исходом, а не успехом.
/// Разные сценарии работают на своих копиях снимка: одинаковый относительный путь у них —
/// разные объекты, и это не пересечение.
/// </summary>
public sealed class HarnessCaseIsolation
{
    private readonly object _gate = new();
    private readonly string _runVersion;
    private readonly Dictionary<string, HashSet<string>> _opened = new(StringComparer.Ordinal);
    private readonly List<HarnessCaseRunResult> _rejections = [];
    private readonly Dictionary<string, HarnessCaseRunResult> _results = new(StringComparer.Ordinal);
    private int _successCount;

    public HarnessCaseIsolation(string runVersion)
    {
        _runVersion = runVersion;
    }

    public int SuccessCount => Volatile.Read(ref _successCount);

    public bool IsOpen(string caseId)
    {
        lock (_gate) return _opened.ContainsKey(caseId);
    }

    public HarnessCaseRunResult? ResultOf(string caseId)
    {
        lock (_gate) return _results.GetValueOrDefault(caseId);
    }

    public bool TryOpen(string runId, string caseId, IReadOnlyCollection<string> objectKeys, out string? reason)
    {
        lock (_gate)
        {
            reason = null;
            if (!string.Equals(runId, _runVersion, StringComparison.Ordinal))
            {
                reason = "результаты другой версии не засчитываются";
                return false;
            }
            if (_opened.ContainsKey(caseId))
            {
                reason = $"пересечение ключей: сценарий {caseId} уже открыт другой копией в этом прогоне";
                return false;
            }
            _opened[caseId] = [.. objectKeys];
            return true;
        }
    }

    public HarnessCaseRunResult Record(string runId, string caseId, HarnessCaseOutcome outcome, string? reason = null)
    {
        lock (_gate)
        {
            if (!string.Equals(runId, _runVersion, StringComparison.Ordinal))
                return new HarnessCaseRunResult(runId, caseId, outcome, false,
                    "результаты другой версии не засчитываются");
            if (!_opened.ContainsKey(caseId))
                return new HarnessCaseRunResult(runId, caseId, HarnessCaseOutcome.Error, false,
                    "состояние сценария не открыто");
            if (_results.ContainsKey(caseId))
                return new HarnessCaseRunResult(runId, caseId, HarnessCaseOutcome.Error, false,
                    "повторная запись результата отклонена");
            var effective = outcome == HarnessCaseOutcome.Error
                ? reason ?? "ошибка отмечена явно"
                : reason;
            var result = new HarnessCaseRunResult(runId, caseId, outcome,
                Counted: outcome != HarnessCaseOutcome.Rejected, effective);
            _results[caseId] = result;
            if (outcome == HarnessCaseOutcome.Success) Interlocked.Increment(ref _successCount);
            return result;
        }
    }

    /// <summary>Отклонённые копии сценария: эффект не применён, причина видна явно.</summary>
    public IReadOnlyList<HarnessCaseRunResult> Rejections
    {
        get { lock (_gate) return [.. _rejections]; }
    }

    /// <summary>Отклонённая копия сценария: результат сценария не подменяет.</summary>
    public HarnessCaseRunResult Reject(string runId, string caseId, string reason)
    {
        lock (_gate)
        {
            var result = new HarnessCaseRunResult(runId, caseId, HarnessCaseOutcome.Rejected, false, reason);
            _rejections.Add(result);
            return result;
        }
    }
}
