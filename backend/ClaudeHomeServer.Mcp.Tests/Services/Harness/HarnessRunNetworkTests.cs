using System.Text.Json.Nodes;
using FluentAssertions;
using Xunit;

namespace ClaudeHomeServer.Tests.Services.Harness;

// H6P-NET (замечание повторного допуска QA e4ca0af3, п.5): сетевые метрики строки замера
// H6P снимаются с трассы прогона общим TraceAudit, а не заполняются исполнителем вручную.
//
// Проверяется на синтетических трассах формата strace 6.8 (строки — та же форма, что в
// Fixtures/Harness и в живом дыме):
//  • внешний connect() в трассе прогона → externalConnections>0, строка не чистая;
//  • чистый прогон (connect на loopback шлюза) → 0 внешних, controlSeen=true, строка чистая;
//  • трассы нет → все измеряемые поля null + unknown, clean=null (не ноль и не true);
//  • внешний адрес из АННОТАЦИИ fd (writev на соединённый сокет) тоже считается попыткой —
//    мутация «игнорировать аннотацию» краснит этот тест;
//  • connect на порт 0 внешнего адреса — внешняя попытка семантики TraceAudit (H6P), что
//    строка объявляет полем portZero (с числами H6M не смешивается).
//  • гейт полноты (D12-H6P-NET): пустой файл и файл без маркера завершения strace →
//    traceStatus=incomplete, все сетевые поля null + unknown, clean=null;
//  • fail-closed цели публикуются обезличенным маркером external-attempt#N, сырая строка
//    с payload (Authorization: Bearer …) — только в отдельном артефакте вне jsonl;
//  • контракт сети: clean=true при числах/признаках в unknown — отказ, чужой тип JSON —
//    ошибка строки без исключения, network.provider сверяется с route.provider.
// Мутация «убрать внешний адрес из аудита» краснит 6 тестов (проверено прогоном,
// D13-H6P-NET minor 10): ВнешнийConnect, ВнешнийАдресИзАннотации, ПортНоль,
// КонтрактСети_РасхождениеПризнакаСЧислами, ФлагT_ВремяВКонцеСтроки_СоединениеСчитается
// и НеразобранныйПорт_ОтличаетсяОтБуквальногоНуля (C13).
public sealed class HarnessRunNetworkTests
{
    private const string RunVersion = "h6p-2026-12-14";
    private const string Series = "qwen-code/tools.eager";
    private const int GatewayPort = 18022;
    private const string CompletionMarker = "2338256 +++ exited with 0 +++";

    // Сценарий без изоляции: сеть строки не зависит от открытия CaseIsolation.
    private const string CaseId = "task-search";

    private static string TempTrace(params string[] lines)
    {
        var path = Path.Combine(Path.GetTempPath(), "h6p-net-" + Guid.NewGuid().ToString("N") + ".log");
        File.WriteAllLines(path, lines);
        return path;
    }

    private static string TempTraceIn(string dir, params string[] lines)
    {
        var path = Path.Combine(dir, "client.strace");
        File.WriteAllLines(path, lines);
        return path;
    }

    private static JsonObject Limits() => new()
    {
        ["turns"] = 6, ["inputTokens"] = 60000, ["outputTokens"] = 2000,
        ["toolCalls"] = 8, ["seconds"] = 90,
    };

    private static async Task<HarnessRunMeasure> RunWithTraceAsync(string[] traceLines, bool register,
        string? tracePath = null, string? liveEndpoint = null, string[]? extraTracePaths = null)
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var c = set.Cases.Single(x => x.Id == CaseId);
        var seed = seeds.Seeds.Single(s => s.Name == c.StartSnapshot);
        var runKey = HarnessCcsStubSurface.RunKey(RunVersion, Series, c.Id, "cold", 1);

        var path = tracePath ?? TempTrace(traceLines);
        await using var surface = new HarnessCcsStubSurface
        {
            GatewayPort = GatewayPort, LiveEndpoint = liveEndpoint,
        };
        try
        {
            if (register)
            {
                surface.RegisterTrace(runKey, path);
                if (extraTracePaths is not null) surface.RegisterTrace(runKey, extraTracePaths);
            }
            return await surface.RunCaseAsync(c, seed, Series, "cold", RunVersion);
        }
        finally
        {
            if (tracePath is null) File.Delete(path);
        }
    }

    [Fact]
    public async Task ВнешнийConnect_ЧислоБольшеНуляИСтрокаНеЧистая()
    {
        var row = await RunWithTraceAsync(
            ["2338256 connect(4<TCP:[1]>, {sa_family=AF_INET, sin_port=htons(443), " +
             "sin_addr=inet_addr(\"93.184.216.34\")}, 16) = 0",
             CompletionMarker],
            register: true);

        row.Network.ExternalConnections.Should().Be(1, "внешний connect из трассы прогона");
        row.Network.ExternalAttempts.Should().Be(1);
        row.Network.ExternalFree.Should().BeFalse("внешнее соединение есть — не «внешних нет»");
        row.Network.Clean.Should().BeFalse("строка с внешним адресом чистой не объявляется");
        row.Network.Destinations.Should().Contain("93.184.216.34:443",
            "фактическое назначение берётся из трассы, а не из notes");
        row.Network.Source.Should().Be("trace-audit");
        row.Network.Unknown.Should().NotContain("externalConnections",
            "поле измерено — в unknown ему не место");
    }

    [Fact]
    public async Task ЧистаяТрасса_КонтрольСоШлюзомИНольВнешних()
    {
        var row = await RunWithTraceAsync(
            ["2338256 connect(4<TCP:[1]>, {sa_family=AF_INET, sin_port=htons(18022), " +
             "sin_addr=inet_addr(\"127.0.0.1\")}, 16) = 0",
             CompletionMarker],
            register: true);

        row.Network.ExternalConnections.Should().Be(0);
        row.Network.ExternalAttempts.Should().Be(0);
        row.Network.ControlSeen.Should().BeTrue("соединение CLI со шлюзом на loopback — контрольное событие");
        row.Network.ExternalFree.Should().BeTrue();
        row.Network.Clean.Should().BeTrue("трасса полна, контроль виден, внешних нет");
        row.Network.TraceStatus.Should().Be(HarnessRunNetwork.TraceStatusComplete);
        row.Network.Destinations.Should().Equal($"127.0.0.1:{GatewayPort}");
        row.Network.Attempts.Should().BeEmpty();
    }

    [Fact]
    public async Task ПустойФайлТрассы_НеизмеренноАНеНоль()
    {
        // Пустой файл = отказ strace-attach: «0 внешних» засвидетельствовать нельзя (C3).
        var row = await RunWithTraceAsync([], register: true);

        row.Network.TraceStatus.Should().Be(HarnessRunNetwork.TraceStatusIncomplete);
        row.Network.ExternalConnections.Should().BeNull("неизмеренное — null, не ноль");
        row.Network.ExternalAttempts.Should().BeNull();
        row.Network.ControlSeen.Should().BeNull();
        row.Network.ExternalFree.Should().BeNull("пустая трасса не доказывает «внешних нет»");
        row.Network.Clean.Should().BeNull("строка не объявляется чистой");
        row.Network.Destinations.Should().BeNull();
        row.Network.Attempts.Should().BeNull();
        row.Network.Unknown.Should().Contain(["externalConnections", "externalAttempts",
            "controlSeen", "externalFree", "clean", "destinations", "attempts"]);

        var json = HarnessRunMeasureContract.ToJson(row, Limits());
        json["network"]!["traceStatus"]!.GetValue<string>().Should().Be("incomplete");
        json["network"]!["clean"].Should().BeNull();
        HarnessRunMeasureContract.ValidateRow(json).Should().BeEmpty(
            "unknown объявлен: строка годна, но честно ничего не утверждает о сети");
    }

    [Fact]
    public async Task ТрассаБезМаркераЗавершения_НеизмеренноАНеНоль()
    {
        // Оборванная трасса (strace убит, буфер не сброшен): даже если в видимой части есть
        // connect шлюза, полной она не признаётся — controlSeen и clean отсутствуют (C2).
        var row = await RunWithTraceAsync(
            ["2338256 connect(4<TCP:[1]>, {sa_family=AF_INET, sin_port=htons(18022), " +
             "sin_addr=inet_addr(\"127.0.0.1\")}, 16) = 0"],
            register: true);

        row.Network.TraceStatus.Should().Be(HarnessRunNetwork.TraceStatusIncomplete);
        row.Network.ControlSeen.Should().BeNull("оборванная трасса не доказывает контроль");
        row.Network.ExternalAttempts.Should().BeNull();
        row.Network.Clean.Should().BeNull("оборванная трасса не объявляется чистой");
        row.Network.Source.Should().Be("trace-incomplete");
    }

    [Fact]
    public async Task FailClosed_СырыеСтрокиНеПопадаютВПубликуемуюСтроку()
    {
        var dir = Path.Combine(Path.GetTempPath(), "h6p-net-raw-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var tracePath = TempTraceIn(dir,
                "2338256 write(5<WEIRD:[1->2]>, \"POST /gw/t/turn-1 Authorization: Bearer secret-token-12345\", 60) = 60",
                CompletionMarker);

            var row = await RunWithTraceAsync([], register: true, tracePath: tracePath);

            // Fail-closed зафиксирован, но в публикуемой строке только обезличенный маркер.
            row.Network.ExternalAttempts.Should().Be(1);
            row.Network.Clean.Should().BeFalse();
            row.Network.Attempts.Should().Equal("external-attempt#1");
            row.Network.Destinations.Should().Contain("external-attempt#1");

            var json = HarnessRunMeasureContract.ToJson(row, Limits());
            var published = json.ToJsonString();
            published.Should().NotContain("Authorization", "сырой payload не идёт в jsonl (C7)");
            published.Should().NotContain("Bearer", "сырой payload не идёт в jsonl (C7)");
            published.Should().NotContain("secret-token-12345");
            published.Should().NotContain("POST /gw");
            published.Should().Contain("external-attempt#1");
            HarnessRunMeasureContract.ValidateRow(json).Should().BeEmpty();

            // Сырая строка сохранена отдельным артефактом во временной папке прогона.
            var artifact = Path.Combine(dir, HarnessCcsStubSurface.RawFailClosedArtifactName);
            File.Exists(artifact).Should().BeTrue("сырьё остаётся вне jsonl отдельным артефактом");
            File.ReadAllText(artifact).Should().Contain("Authorization: Bearer secret-token-12345");
        }
        finally
        {
            Directory.Delete(dir, recursive: true);
        }
    }

    [Fact]
    public async Task ТрассыНет_UnknownАНеНоль()
    {
        // Трасса не регистрировалась вовсе — строку нельзя объявить чистой.
        var row = await RunWithTraceAsync([], register: false);

        row.Network.ExternalConnections.Should().BeNull("неизмеренное — null, не ноль");
        row.Network.ExternalAttempts.Should().BeNull();
        row.Network.ControlSeen.Should().BeNull();
        row.Network.ExternalFree.Should().BeNull();
        row.Network.Clean.Should().BeNull("без трассы чистота неизвестна, а не true");
        row.Network.Destinations.Should().BeNull();
        row.Network.Source.Should().Be("trace-absent");
        row.Network.TraceStatus.Should().Be(HarnessRunNetwork.TraceStatusMissing);
        row.Network.Unknown.Should().Contain(["externalConnections", "externalAttempts",
            "controlSeen", "externalFree", "clean", "destinations", "attempts"]);

        // Строка при этом остаётся годной по контракту: unknown объявлен, поля есть.
        var json = HarnessRunMeasureContract.ToJson(row, new JsonObject
        {
            ["turns"] = 6, ["inputTokens"] = 60000, ["outputTokens"] = 2000,
            ["toolCalls"] = 8, ["seconds"] = 90,
        });
        HarnessRunMeasureContract.ValidateRow(json).Should().BeEmpty();
    }

    [Fact]
    public async Task ВнешнийАдресИзАннотации_СчитаетсяПопыткой()
    {
        // writev по уже соединённому внешнему сокету: адреса в sockaddr нет, он в аннотации
        // -yy. Мутация «не разбирать аннотацию» превратит попытку в ноль — тест краснеет.
        var row = await RunWithTraceAsync(
            ["2338256 writev(4<TCP:[10.0.0.5:51000->93.184.216.34:443]>, " +
             "[{iov_base=\"GET / HTTP/1.1\\r\\n\", iov_len=16}], 1) = 16",
             CompletionMarker],
            register: true);

        row.Network.ExternalAttempts.Should().Be(1, "адрес из аннотации -yy — внешняя попытка");
        row.Network.ExternalConnections.Should().Be(0, "write — передача, не connect");
        row.Network.ExternalFree.Should().BeFalse();
        row.Network.Clean.Should().BeFalse();
    }

    [Fact]
    public async Task ПортНоль_СемантикаTraceAudit_ЗаписанаВСтроке()
    {
        // connect на порт 0 внешнего адреса: H6M-контракт счёл бы это пробой выбора адреса,
        // TraceAudit (и H6P) — внешней попыткой. Строка объявляет семантику, чтобы числа
        // H6M и H6P не смешивались.
        var row = await RunWithTraceAsync(
            ["2338256 connect(4<TCP:[1]>, {sa_family=AF_INET, sin_port=htons(0), " +
             "sin_addr=inet_addr(\"93.184.216.34\")}, 16) = -1 EINPROGRESS (Operation now in progress)",
             CompletionMarker],
            register: true);

        row.Network.ExternalAttempts.Should().Be(1, "порт 0 на внешнем адресе — внешняя попытка");
        row.Network.Clean.Should().BeFalse();

        var json = HarnessRunMeasureContract.ToJson(row, new JsonObject
        {
            ["turns"] = 6, ["inputTokens"] = 60000, ["outputTokens"] = 2000,
            ["toolCalls"] = 8, ["seconds"] = 90,
        });
        json["network"]!["portZero"]!.GetValue<string>().Should()
            .Be(HarnessRunNetwork.PortZeroSemantics,
                "строка H6P ссылается на семантику TraceAudit, а не на узкий H6M-разбор");
    }

    [Fact]
    public async Task КонтрактСети_NullБезUnknown_Отказ()
    {
        var row = await RunWithTraceAsync([], register: false);
        var json = HarnessRunMeasureContract.ToJson(row, new JsonObject
        {
            ["turns"] = 1, ["inputTokens"] = 1, ["outputTokens"] = 1,
            ["toolCalls"] = 0, ["seconds"] = 1,
        });

        // Поле «не измерено», но unknown пуст — строка утверждает замер, которого не было.
        json["network"]!["unknown"] = new JsonArray();
        HarnessRunMeasureContract.ValidateRow(json).Should()
            .Contain(e => e.Contains("network.externalConnections") && e.Contains("недоступным"));
    }

    [Fact]
    public async Task КонтрактСети_РасхождениеПризнакаСЧислами_Отказ()
    {
        var row = await RunWithTraceAsync(
            ["2338256 connect(4<TCP:[1]>, {sa_family=AF_INET, sin_port=htons(443), " +
             "sin_addr=inet_addr(\"93.184.216.34\")}, 16) = 0",
             CompletionMarker],
            register: true);
        var json = HarnessRunMeasureContract.ToJson(row, new JsonObject
        {
            ["turns"] = 1, ["inputTokens"] = 1, ["outputTokens"] = 1,
            ["toolCalls"] = 0, ["seconds"] = 1,
        });

        // Подмена признака: число внешних есть, а строка говорит «внешних нет».
        json["network"]!["externalFree"] = true;
        HarnessRunMeasureContract.ValidateRow(json).Should()
            .Contain(e => e.Contains("network.externalFree") && e.Contains("не согласован"));
    }

    [Fact]
    public async Task КонтрактСети_CleanTrueПриЧислахВUnknown_Отказ()
    {
        // C5: строка объявляет clean=true, когда числа/признаки недоступны (null + unknown).
        var row = await RunWithTraceAsync([], register: false);
        var json = HarnessRunMeasureContract.ToJson(row, Limits());
        json["network"]!["clean"] = true;

        var errors = HarnessRunMeasureContract.ValidateRow(json);
        errors.Should().Contain(e => e.Contains("network.clean") && e.Contains("недоступном"),
            "чистота без единого измеренного числа — ошибка строки");
    }

    [Fact]
    public async Task КонтрактСети_ЧужойТипУзла_ОшибкаСтроки_НеИсключение()
    {
        // C6: чужой тип JSON-узла — ошибка строки, а не исключение из валидатора.
        var row = await RunWithTraceAsync([], register: false);
        var json = HarnessRunMeasureContract.ToJson(row, Limits());
        json["network"]!["externalConnections"] = "x";
        json["network"]!["portZero"] = 5;
        json["network"]!["destinations"] = "не список";

        IReadOnlyList<string> errors = [];
        var act = () => errors = HarnessRunMeasureContract.ValidateRow(json);
        act.Should().NotThrow("чужой тип — ошибка строки, а не падение");

        errors.Should().Contain(e => e.Contains("network.externalConnections") && e.Contains("не число"));
        errors.Should().Contain(e => e.Contains("network.portZero") && e.Contains("не строка"));
        errors.Should().Contain(e => e.Contains("network.destinations") && e.Contains("не список"));
    }

    [Fact]
    public async Task КонтрактСети_ДлинаСписковПротивЧисел_Отказ()
    {
        // Minor 9: attempts — запись на каждую внешнюю попытку, destinations не длиннее
        // попыток плюс контрольное событие.
        var row = await RunWithTraceAsync(
            ["2338256 connect(4<TCP:[1]>, {sa_family=AF_INET, sin_port=htons(443), " +
             "sin_addr=inet_addr(\"93.184.216.34\")}, 16) = 0",
             CompletionMarker],
            register: true);

        var json = HarnessRunMeasureContract.ToJson(row, Limits());
        json["network"]!["attempts"] = new JsonArray();
        HarnessRunMeasureContract.ValidateRow(json).Should()
            .Contain(e => e.Contains("network.attempts") && e.Contains("externalAttempts"),
                "пустой attempts при externalAttempts = 1 — расхождение длины");

        json = HarnessRunMeasureContract.ToJson(row, Limits());
        json["network"]!["destinations"] = new JsonArray("a", "b", "c");
        HarnessRunMeasureContract.ValidateRow(json).Should()
            .Contain(e => e.Contains("network.destinations") && e.Contains("больше"),
                "destinations длиннее числа попыток плюс контроль — ошибка строки");
    }

    [Fact]
    public async Task КонтрактСети_ProviderРасходитсяСМаршрутом_Отказ()
    {
        // C11: сетевой блок обязан относиться к маршруту той же строки.
        var row = await RunWithTraceAsync(
            ["2338256 connect(4<TCP:[1]>, {sa_family=AF_INET, sin_port=htons(18022), " +
             "sin_addr=inet_addr(\"127.0.0.1\")}, 16) = 0",
             CompletionMarker],
            register: true);
        var json = HarnessRunMeasureContract.ToJson(row, Limits());
        json["network"]!["provider"] = "чужой-маршрут";

        HarnessRunMeasureContract.ValidateRow(json).Should()
            .Contain(e => e.Contains("network.provider") && e.Contains("route.provider"));
    }

    [Fact]
    public async Task НеразобранныйПорт_ОтличаетсяОтБуквальногоНуля()
    {
        // C8: порт не разобран — «ip:?», буквальный 0 из htons(0) — «ip:0».
        var row = await RunWithTraceAsync(
            ["2338256 write(5<TCP:[127.0.0.1:51000->93.184.216.34:bad]>, \"GET /\", 5) = 5",
             CompletionMarker],
            register: true);

        row.Network.Attempts.Should().Contain("93.184.216.34:?", "порт не разобран — не буквальный 0");
        row.Network.Attempts.Should().NotContain("93.184.216.34:0");
    }

    [Fact]
    public async Task ФлагT_ВремяВКонцеСтроки_СоединениеСчитается()
    {
        // C14: с -T strace дописывает <время> после результата — успешный connect всё ещё
        // установленное соединение, а не «успех не распознан».
        var row = await RunWithTraceAsync(
            ["2338256 connect(4<TCP:[1]>, {sa_family=AF_INET, sin_port=htons(443), " +
             "sin_addr=inet_addr(\"93.184.216.34\")}, 16) = 0 <0.000123>",
             CompletionMarker],
            register: true);

        row.Network.ExternalAttempts.Should().Be(1);
        row.Network.ExternalConnections.Should().Be(1, "-T-суффикс времени не отменяет `= 0`");
    }

    [Fact]
    public async Task Контроль_ОтказConnectНаШлюз_НеКонтрольноеСобытие()
    {
        // Новое (TraceAudit.cs:74): ECONNREFUSED от шлюза — не доказательство контроля.
        var row = await RunWithTraceAsync(
            ["2338256 connect(4<TCP:[1]>, {sa_family=AF_INET, sin_port=htons(18022), " +
             "sin_addr=inet_addr(\"127.0.0.1\")}, 16) = -1 ECONNREFUSED (Connection refused)",
             CompletionMarker],
            register: true);

        row.Network.ControlSeen.Should().BeFalse("отказ в соединении со шлюзом — не контроль");
        row.Network.Clean.Should().BeFalse("без контрольного события строка чистой не объявляется");
    }

    [Fact]
    public async Task Контроль_ЖивойНеблокирующийConnect_НеОтказ()
    {
        // Живая трасса CLI: неблокирующий connect печатается как <unfinished ...> с результатом
        // на строке resumed; EINPROGRESS — не отказ, контрольное событие обязано быть видно.
        var row = await RunWithTraceAsync(
            ["2657505 connect(11<TCP:[860957671]>, {sa_family=AF_INET, sin_port=htons(18022), " +
             "sin_addr=inet_addr(\"127.0.0.1\")}, 16 <unfinished ...>",
             "2657505 <... connect resumed>)          = -1 EINPROGRESS (Operation now in progress)",
             CompletionMarker],
            register: true);

        row.Network.ControlSeen.Should().BeTrue("неблокирующий connect на шлюз — контроль");
        row.Network.Clean.Should().BeTrue("полная трасса, контроль виден, внешних нет");
    }

    [Fact]
    public async Task Контроль_НеблокирующийОтказНаResumed_НеКонтрольноеСобытие()
    {
        // Блокер 2 D13-H6P-NET: первая строка <unfinished ...> без `= -1`, но итог connect —
        // явный отказ на строке resumed (ECONNREFUSED). Контроль по ИТОГУ не встаёт.
        var row = await RunWithTraceAsync(
            ["2657505 connect(11<TCP:[860957671]>, {sa_family=AF_INET, sin_port=htons(18022), " +
             "sin_addr=inet_addr(\"127.0.0.1\")}, 16 <unfinished ...>",
             "2657505 <... connect resumed>)          = -1 ECONNREFUSED (Connection refused)",
             CompletionMarker],
            register: true);

        row.Network.ControlSeen.Should().BeFalse("явный отказ connect на resumed — не контроль");
        row.Network.Clean.Should().BeFalse("без контрольного события строка не чистая");
    }

    [Fact]
    public async Task Контроль_НеблокирующийБезResumed_КонтрольВиден()
    {
        // Живая трасса без строки resumed (результат не успел напечататься): первая строка
        // EINPROGRESS/<unfinished> — не отказ, контроль встаёт.
        var row = await RunWithTraceAsync(
            ["2657505 connect(11<TCP:[860957671]>, {sa_family=AF_INET, sin_port=htons(18022), " +
             "sin_addr=inet_addr(\"127.0.0.1\")}, 16 <unfinished ...>",
             CompletionMarker],
            register: true);

        row.Network.ControlSeen.Should().BeTrue("unfinished без resumed — не отказ");
        row.Network.Clean.Should().BeTrue();
    }

    [Fact]
    public async Task Контроль_ResumedEAGAIN_НеОтказ()
    {
        // Minor 4: EAGAIN/EWOULDBLOCK/EALREADY — не отказ connect, а повтор/ожидание.
        var row = await RunWithTraceAsync(
            ["2657505 connect(11<TCP:[860957671]>, {sa_family=AF_INET, sin_port=htons(18022), " +
             "sin_addr=inet_addr(\"127.0.0.1\")}, 16 <unfinished ...>",
             "2657505 <... connect resumed>)          = -1 EAGAIN (Resource temporarily unavailable)",
             CompletionMarker],
            register: true);

        row.Network.ControlSeen.Should().BeTrue("EAGAIN — не отказ connect");
    }

    [Fact]
    public async Task НеполнаяТрасса_СLiveEndpoint_ПроходитКонтракт()
    {
        // Блокер 1 D13-H6P-NET: endpoint — известный из поверхности факт маршрута, а не
        // измерение трассы; incomplete + LiveEndpoint обязан проходить собственный контракт.
        var row = await RunWithTraceAsync([], register: true,
            liveEndpoint: "http://127.0.0.1:18022");

        row.Network.TraceStatus.Should().Be(HarnessRunNetwork.TraceStatusIncomplete);
        row.Network.Endpoint.Should().Be("http://127.0.0.1:18022");
        row.Network.Unknown.Should().NotContain("endpoint");
        row.Network.ExternalAttempts.Should().BeNull("измеряемые поля неполной трассы — null");

        var json = HarnessRunMeasureContract.ToJson(row, Limits());
        json["network"]!["endpoint"]!.GetValue<string>().Should().Be("http://127.0.0.1:18022");
        HarnessRunMeasureContract.ValidateRow(json).Should().BeEmpty(
            "endpoint — факт маршрута, а не измерение; null-гейт только по MeasuredFields");
    }

    [Fact]
    public async Task ТрассыНет_СLiveEndpoint_ПроходитКонтракт()
    {
        // То же для missing: endpoint остаётся значением, строка годна по контракту.
        var row = await RunWithTraceAsync([], register: false,
            liveEndpoint: "http://127.0.0.1:18022");

        row.Network.TraceStatus.Should().Be(HarnessRunNetwork.TraceStatusMissing);
        row.Network.Endpoint.Should().Be("http://127.0.0.1:18022");
        row.Network.Unknown.Should().NotContain("endpoint");

        var json = HarnessRunMeasureContract.ToJson(row, Limits());
        HarnessRunMeasureContract.ValidateRow(json).Should().BeEmpty();
    }

    [Fact]
    public async Task FailClosed_ДвеПопыткиСОдинаковымПрефиксом_ДваМаркераИДвеЗаписиВАртефакте()
    {
        // Блокер 3 D13-H6P-NET: две разные fail-closed попытки совпадают в первых 160 знаках
        // (Trim); номер маркера — счётчик попыток, а не индекс Distinct-целей, и в артефакт
        // попадают обе сырые строки.
        var dir = Path.Combine(Path.GetTempPath(), "h6p-net-raw2-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var pad = new string('x', 200);
            const string head = "2338256 write(5<WEIRD:[1->2]>, \"";
            var tracePath = TempTraceIn(dir,
                head + pad + "secret-one\", 60) = 60",
                head + pad + "secret-two\", 60) = 60",
                CompletionMarker);

            var row = await RunWithTraceAsync([], register: true, tracePath: tracePath);

            row.Network.ExternalAttempts.Should().Be(2);
            row.Network.Attempts.Should().Equal(new[] { "external-attempt#1", "external-attempt#2" },
                "каждая попытка нумеруется по счётчику попыток");
            row.Network.Destinations.Should().Equal(new[] { "external-attempt#1" },
                "destinations различены по целям — совпавший обрезок даёт один пункт");

            var json = HarnessRunMeasureContract.ToJson(row, Limits());
            var published = json.ToJsonString();
            published.Should().Contain("external-attempt#1");
            published.Should().Contain("external-attempt#2");
            published.Should().NotContain("secret-one");
            published.Should().NotContain("secret-two");
            HarnessRunMeasureContract.ValidateRow(json).Should().BeEmpty();

            var artifact = Path.Combine(dir, HarnessCcsStubSurface.RawFailClosedArtifactName);
            var rawLines = File.ReadAllLines(artifact);
            rawLines.Should().HaveCount(2, "обе попытки сохраняются в артефакте");
            rawLines[0].Should().StartWith("external-attempt#1: ").And.Contain("secret-one");
            rawLines[1].Should().StartWith("external-attempt#2: ").And.Contain("secret-two");
        }
        finally
        {
            Directory.Delete(dir, recursive: true);
        }
    }

    [Fact]
    public async Task FailClosed_АртефактПрогонаПерезаписывается_НеДописывается()
    {
        // Minor 6: один артефакт на прогон — WriteAllLines, а не Append-накопление.
        var dir = Path.Combine(Path.GetTempPath(), "h6p-net-raw3-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var tracePath = TempTraceIn(dir,
                "2338256 write(5<WEIRD:[1->2]>, \"first-secret\", 12) = 12",
                CompletionMarker);
            await RunWithTraceAsync([], register: true, tracePath: tracePath);

            tracePath = TempTraceIn(dir,
                "2338256 write(5<WEIRD:[1->2]>, \"second-secret\", 13) = 13",
                CompletionMarker);
            await RunWithTraceAsync([], register: true, tracePath: tracePath);

            var artifact = Path.Combine(dir, HarnessCcsStubSurface.RawFailClosedArtifactName);
            var rawLines = File.ReadAllLines(artifact);
            rawLines.Should().ContainSingle("артефакт прогона перезаписан, а не накоплен");
            rawLines[0].Should().Contain("second-secret");
            rawLines[0].Should().NotContain("first-secret");
        }
        finally
        {
            Directory.Delete(dir, recursive: true);
        }
    }

    [Fact]
    public async Task СмесьПолнойИОтсутствующейТрассы_СтатусPartial()
    {
        // Minor 8: смесь complete+missing — неполная трасса с понятной диагностикой trace-partial.
        var dir = Path.Combine(Path.GetTempPath(), "h6p-net-partial-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var completePath = TempTraceIn(dir,
                "2338256 connect(4<TCP:[1]>, {sa_family=AF_INET, sin_port=htons(18022), " +
                "sin_addr=inet_addr(\"127.0.0.1\")}, 16) = 0",
                CompletionMarker);
            var missingPath = Path.Combine(dir, "server.strace");

            var row = await RunWithTraceAsync([], register: true, tracePath: completePath,
                extraTracePaths: [missingPath]);

            row.Network.TraceStatus.Should().Be(HarnessRunNetwork.TraceStatusIncomplete);
            row.Network.Source.Should().Be("trace-partial", "смесь complete+missing — своя диагностика");
            row.Network.ExternalAttempts.Should().BeNull();
            row.Network.ControlSeen.Should().BeNull();
            row.Network.Clean.Should().BeNull();

            var json = HarnessRunMeasureContract.ToJson(row, Limits());
            HarnessRunMeasureContract.ValidateRow(json).Should().BeEmpty();
        }
        finally
        {
            Directory.Delete(dir, recursive: true);
        }
    }
}
