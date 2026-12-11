using System.Globalization;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Notes;
using ClaudeHomeServer.Services.Notes.Wiki;
using ClaudeHomeServer.Services.Prompts;
using ClaudeHomeServer.Services.Spheres;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Xunit;

namespace ClaudeHomeServer.Tests.Services;

// S2-8b: один проход синтеза вместо A/B (решение Андрея 10.11 №1). Пути к инварианту «ни одна
// операция синтеза не попадает в пакет мимо ValidateSynth»: первый вызов, повтор при пустом
// разделе, ремонт. Инвариант 2 — ночь не зовёт облако. Инварианты 3–4 — kind/as_of доходят до
// операции пакета (первый вызов и ремонт), у каждой операции непустые Text (= Claim) и Quotes,
// пакет проходит WikiPackage.ShapeErrors без ошибок.
public class WikiIngestSynthTests : IDisposable
{
    private const string User = "u1";
    private const string Section = "projects/p1";
    private const string CardTitle = "Карточка чата";
    private const string CardPath = "Проекты/p1/Источники/Карточка-чата.md";
    private const string PageTitle = "Сущность";
    private const string PagePath = "Проекты/p1/Сущность.md";
    private const string EmptySection = "projects/p2";
    private const string EmptyCardPath = "Проекты/p2/Источники/Карточка-чата.md";

    private const string SourceText =
        "Решение: перенести сборку на Linux. Прежний план был остаться на Windows. Контейнер собран на второй машине.";
    private const string Quote1 = "Решение: перенести сборку на Linux";
    private const string Quote2 = "Контейнер собран на второй машине";
    private const string Claim1 = "Сборку решено перенести на Linux";

    private static readonly string CardFile = """
        ---
        type: source
        origin: session
        ref: session:s1#m1-9
        hash: 0123456789012345678901234567890123456789012345678901234567890123
        captured: 2026-10-29
        written: 2026-11-10T12:00:00Z
        aliases: []
        owns: []
        sources: []
        status: active
        ---

        # Карточка чата
        """;

    private static readonly string PageBase = $$"""
        ---
        type: topic
        aliases: []
        owns: []
        sources: []
        status: active
        ---

        # {{PageTitle}}

        ## Сводка
        Прежний план был остаться на Windows [^s1]

        ## Хронология

        ## Противоречия

        ## История

        [^s1]: [[{{CardTitle}}]] — «Прежний план был остаться на Windows»
        """;

    private readonly string _dir;
    private readonly string _roots; // рабочие каталоги проектов — вне {data} (тот же порядок, что в WikiSourceCaptureTests)
    private readonly IConfiguration _config;
    private readonly ProjectManager _projects;
    private readonly NotesService _notes;
    private readonly WikiKeeper _keeper;
    private readonly WikiApplyService _apply;

    public WikiIngestSynthTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "wiki_ingest_synth_" + Guid.NewGuid().ToString("N"));
        _roots = Path.Combine(Path.GetTempPath(), "wiki_ingest_synth_roots_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
        Directory.CreateDirectory(_roots);
        _config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?> { ["DataPath"] = Path.Combine(_dir, "projects.json") })
            .Build();
        var users = new UserStore(_config, new FakeHostEnvironment(), NullLogger<UserStore>.Instance);
        _projects = new ProjectManager(_config, users, new AppSettingsService(_config));
        _notes = new NotesService(_projects, _config, NullLogger<NotesService>.Instance, null, flags: new WikiFlagOn());
        _keeper = new WikiKeeper(_notes, _config);
        _apply = new WikiApplyService(_notes, _keeper, new NoSpheres(), _config);
        _keeper.EnsureInitializedAsync(User).GetAwaiter().GetResult();
        Write(Section, CardPath, CardFile);
        Write(Section, PagePath, PageBase);
    }

    public void Dispose()
    {
        foreach (var d in new[] { _dir, _roots })
        {
            try { Directory.Delete(d, recursive: true); } catch (IOException) { }
        }
    }

    private string Root => WikiPaths.Root(_dir, User);

    private void Write(string sectionKey, string pageKey, string content)
    {
        var r = _keeper.WritePageAsync(User, sectionKey, pageKey, content).GetAwaiter().GetResult();
        r.Status.Should().Be(WikiOpStatus.Applied, r.Reason);
    }

    private static WikiIngestService.Request Req(string home = Section, string card = CardPath) =>
        new("session", "session:s1#m1-9", card, SourceText, home, null);

    private WikiIngestService Sut(FakeLlm llm) => new(llm, new NoSpheres(), _apply, _config);

    private IReadOnlyList<WikiPackage> PackagesOnDisk() => WikiPackageStore.List(Root).Packages;

    // Лимит открытых пакетов на всю вики (MaxOpenPackages, ADR-035, решение 4): следующий
    // Create отказан (CodeLimit) — так ставится сбой хранилища пакета на живом пути разбора. Окна у пакетов
    // разные: на одном окне двух открытых попыток быть не может (гашение, дефект 03a50f53),
    // одинаковая ref ломала бы саму фикстуру.
    private void FillOpenPackages()
    {
        for (var i = 0; i < WikiPackage.MaxOpenPackages; i++)
        {
            var created = WikiPackageStore.Create(Root, new WikiPackage
            {
                Id = WikiPackageStore.NewId(),
                Section = Section,
                Sources = [new WikiPackage.SourceRef("session", $"session:s{i}#m1-1")],
                Operations =
                [
                    new WikiPackage.Operation
                    {
                        Op = WikiPackage.OpAppend,
                        Page = PagePath,
                        Text = "утверждение " + i,
                        Class = WikiPackage.ClassKey("session", WikiPackage.OpAppend),
                        Decision = WikiPackage.DecisionAuto,
                    },
                ],
                Status = WikiPackage.StatusChecking,
            });
            created.Ok.Should().BeTrue($"пакет для лимита обязан быть поставлен: {created.Reason ?? created.Code}");
        }
        WikiPackageStore.CountOpen(Root).Should().Be(WikiPackage.MaxOpenPackages);
    }

    // ── первый вызов ──

    [Fact]
    public async Task ПервыйВызов_Append_ПакетСClaimQuotes_ФормаБезОшибок_ОдинВызов()
    {
        var llm = new FakeLlm(WikiSynthJson.Append(PageTitle, Claim1, Quote1));

        var res = await Sut(llm).IngestAsync(User, Req());

        res.Outcome.Should().Be(WikiIngestService.OutcomeApplied, res.Reason);
        llm.Calls.Should().ContainSingle().Which.Pass.Should().Be("S");
        var pkg = WikiPackageStore.TryRead(Root, res.PackageId!).Package!;
        pkg.Operations.Should().NotBeEmpty();
        // Инвариант 4: Text = Claim, Quotes непусты, форма пакета — без ошибок.
        pkg.Operations.Should().OnlyContain(o => o.Text == Claim1 && o.Claim == Claim1
            && o.Quotes != null && o.Quotes.Count == 1 && o.Quotes[0] == Quote1);
        WikiPackage.ShapeErrors(pkg).Should().BeEmpty();
    }

    [Fact]
    public async Task ПервыйВызов_CreateState_KindИAsOfДоходятДоОперацииПакета()
    {
        // Инвариант 3: ключи kind и as_of ответа → SynthOp.Kind/AsOf → Operation.Kind/AsOf.
        var llm = new FakeLlm(WikiSynthJson.Create("Состояние сборки", Claim1, Quote1, "state", "1999-01-01"));

        var res = await Sut(llm).IngestAsync(User, Req());

        res.Outcome.Should().BeOneOf(WikiIngestService.OutcomeApplied, WikiIngestService.OutcomeAwaitingHuman);
        var pkg = WikiPackageStore.TryRead(Root, res.PackageId!).Package!;
        var op = pkg.Operations.Should().ContainSingle().Which;
        op.Kind.Should().Be("state");
        op.AsOf.Should().Be("2026-11-10", "as_of ставит код из written карточки; значение модели (1999) игнорируется");
        WikiPackage.ShapeErrors(pkg).Should().BeEmpty();
    }

    [Fact]
    public async Task СтатеБезДатыУИсточника_AsOfМодели_НеПодставляется_ОперацияОтклонена()
    {
        // Карточка без written: даты у кода нет, значение модели не спасает state.
        Write(Section, CardPath, CardFile.Replace("written: 2026-11-10T12:00:00Z\n", ""));
        var llm = new FakeLlm(WikiSynthJson.Create("Состояние сборки", Claim1, Quote1, "state", "2026-11-10"),
            repair: WikiSynthJson.Create("Состояние сборки", Claim1, Quote1, "state", "2026-11-10"));

        var res = await Sut(llm).IngestAsync(User, Req());

        res.Outcome.Should().Be(WikiIngestService.OutcomeRejected);
        res.Reason.Should().Contain("as_of");
    }

    // ── источник-заметка: дату ставит код из даты записи заметки ──

    [Fact]
    public async Task Заметка_Источник_AsOfРавнаДатеЗаписиЗаметки_НеДатеМодели()
    {
        // Критерий c2 (C2R-Sh4): цепочка даты заметки — UpdatedAt (mtime файла) → written
        // карточки (CaptureNote) → WithCodeAsOf → AsOf операции пакета. Значение модели (1999)
        // игнорируется. Мутация «не ставить дату» (WithCodeAsOf, asOf = null): state без as_of
        // отклоняется — тест красный.
        var project = _projects.Create("П-note", Path.Combine(_roots, "proj_note"), User, User,
            createDirectory: true);
        var note = _notes.Create(User, new CreateNoteRequest("Заметка о сборке", SourceText, project.Id));
        var cap = await new WikiSourceCapture(_notes, _projects, new NoSessions(), _config, _keeper)
            .CaptureNote(User, note.Id);
        cap.Ok.Should().BeTrue(cap.Reason);

        var llm = new FakeLlm(WikiSynthJson.Create("Состояние сборки", Claim1, Quote1, "state", "1999-01-01"));

        var res = await Sut(llm).IngestAsync(User,
            new("note", "note:" + note.Id, cap.CardRelPath!, cap.SourceText!, "projects/" + project.Id, null));

        res.Outcome.Should().BeOneOf(WikiIngestService.OutcomeApplied, WikiIngestService.OutcomeAwaitingHuman);
        var pkg = WikiPackageStore.TryRead(Root, res.PackageId!).Package!;
        var op = pkg.Operations.Should().ContainSingle().Which;
        // Та же дата и тот же формат, что ставит код (WithCodeAsOf): ГГГГ-ММ-ДД по UTC.
        var noteDate = DateTimeOffset.Parse(note.UpdatedAt, CultureInfo.InvariantCulture)
            .UtcDateTime.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
        op.AsOf.Should().Be(noteDate, "as_of — дата записи заметки (written карточки), значение модели (1999) игнорируется");
        WikiPackage.ShapeErrors(pkg).Should().BeEmpty();
    }

    // ── повтор при пустом разделе ──

    [Fact]
    public async Task ПустойРаздел_Повтор_ПланСоздаётСтраницу_KindИAsOfДоходят()
    {
        Write(EmptySection, EmptyCardPath, CardFile);
        var llm = new FakeLlm(WikiSynthJson.Ok(),
            emptySection: WikiSynthJson.Create("Состояние сборки", Claim1, Quote1, "state", "1999-01-01"));

        var res = await Sut(llm).IngestAsync(User, Req(EmptySection, EmptyCardPath));

        llm.Calls.Select(c => c.Pass).Should().Equal("S", "E");
        res.Outcome.Should().Be(WikiIngestService.OutcomeApplied, res.Reason);
        var op = WikiPackageStore.TryRead(Root, res.PackageId!).Package!.Operations.Should().ContainSingle().Which;
        op.Kind.Should().Be("state");
        op.AsOf.Should().Be("2026-11-10");
        op.Text.Should().Be(Claim1);
        op.Quotes.Should().Equal(Quote1);
    }

    // ── ремонт ──

    [Fact]
    public async Task Ремонт_ЦитатаНеДословна_ПричинаВПромптеРемонта_КindДоходит_AsOfСтавитКод()
    {
        var bad = WikiSynthJson.Create("Состояние сборки", Claim1, "Цитаты в источнике нет вообще", "state", "1998-02-02");
        var fixedPlan = WikiSynthJson.Create("Состояние сборки", Claim1, Quote1, "state", "1999-01-01");
        var llm = new FakeLlm(bad, repair: fixedPlan);

        var res = await Sut(llm).IngestAsync(User, Req());

        llm.Calls.Select(c => c.Pass).Should().Equal("S", "R");
        llm.Calls[1].Prompt.Should().Contain("отсутствует в источнике дословно", "причина отказа кода видна в ремонте");
        res.Outcome.Should().Be(WikiIngestService.OutcomeAwaitingHuman, res.Reason);
        var pkg = WikiPackageStore.TryRead(Root, res.PackageId!).Package!;
        var op = pkg.Operations.Should().ContainSingle().Which;
        op.Decision.Should().Be(WikiPackage.DecisionInbox, "после ремонта пакет — во «Входящие»");
        op.Kind.Should().Be("state");
        op.AsOf.Should().Be("2026-11-10", "as_of — дата карточки, не значение модели ни из первого ответа, ни из ремонта");
        WikiPackage.ShapeErrors(pkg).Should().BeEmpty();
    }

    [Theory]
    [InlineData("""{"outcome":"ok","operations":[{"op":"append","page":"Сущность","claim":"Сборку решено перенести"}]}""")]
    [InlineData("""{"outcome":"ok","operations":[{"op":"append","page":"Сущность","claim":"Сборку решено перенести","quotes":[]}]}""")]
    public async Task ОперацияБезQuotes_НеВПакет_ПричинаВидаВРемонте(string noQuotes)
    {
        // Форма операции — вне схемы ответа (MG2-1, после вердикта 15aef86e): ключа quotes нет
        // или он пуст — ParseSynthPlan отдаёт пустой список, ValidateSynth отказывает ОДНУ
        // операцию «утверждение без цитат» и это ведёт в ремонт с причиной. Схема роняла бы
        // за это весь ответ до валидатора — пооперационность S2-6/M5 перестала бы работать.
        var llm = new FakeLlm(noQuotes, repair: WikiSynthJson.Nothing("нечего"));

        var res = await Sut(llm).IngestAsync(User, Req());

        llm.Calls.Select(c => c.Pass).Should().Equal("S", "R");
        llm.Calls[1].Prompt.Should().Contain("утверждение без цитат");
        res.Outcome.Should().Be(WikiIngestService.OutcomeNothingNew);
        PackagesOnDisk().Should().BeEmpty("операция без цитат в пакет не попала");
    }

    // ── поштучный приём ──

    private const string BadQuote = "Цитаты в источнике нет вообще";

    [Fact]
    public async Task Поштучно_ИзТрёхОднаНеДословна_ВПакетДве_БезРемонта_ПричинаВDropped()
    {
        var plan = WikiSynthJson.Ok(
            WikiSynthJson.Op("append", PageTitle, Claim1, [Quote1]),
            WikiSynthJson.Op("append", PageTitle, "Другое утверждение", [BadQuote]),
            WikiSynthJson.Op("append", PageTitle, "Контейнер собран отдельно", [Quote2]));
        var llm = new FakeLlm(plan);

        var res = await Sut(llm).IngestAsync(User, Req());

        llm.Calls.Select(c => c.Pass).Should().Equal("S");
        res.Outcome.Should().NotBe(WikiIngestService.OutcomeRejected, res.Reason);
        res.Dropped.Should().Be(1);
        res.DropReasons.Should().ContainSingle().Which.Should().Contain("отсутствует в источнике дословно");
        // Выборка отбросов (MG2-QUOTE-DIAG, часть 1): та же операция, что в Dropped, —
        // с чатом/окном, индексом в плане, цитатой и причиной: журнал ночи строится из неё.
        var detail = res.DropDetails.Should().ContainSingle().Subject;
        detail.SourceRef.Should().Be("session:s1#m1-9");
        detail.Index.Should().Be(1, "индекс отброшенной операции в плане");
        detail.Quote.Should().Be(BadQuote, "в выборке — цитата, из-за которой отброс");
        detail.Reason.Should().Contain("отсутствует в источнике дословно");
        var pkg = WikiPackageStore.TryRead(Root, res.PackageId!).Package!;
        pkg.Operations.Select(o => o.Claim)
            .Should().BeEquivalentTo(new[] { Claim1, "Контейнер собран отдельно" }, "в пакете ровно две принятые операции");
    }

    // MG2-1 (вердикт 15aef86e): число цитат — форма ОПЕРАЦИИ, не форма ответа: схема
    // SynthPlanSchema не называет minItems/maxItems quotes, и ответ с операцией из 4 цитат
    // доезжает до валидатора, где S2-6/M5 работает как решено: отклонена ОДНА операция с
    // причиной, соседние приняты, пакет собран из них. Мутация «вернуть maxItems в схему»:
    // весь ответ «не разобран» → Dropped=0 и BeEquivalentTo красные.
    [Fact]
    public async Task Поштучно_ЦитатЧетыре_ОтклоненаОдна_СоседниеПриняты_ПакетСобран_БезРемента()
    {
        // Все четыре цитаты — дословные подстроки источника длиной в контракте 8–300:
        // отклоняет операцию не мера 1, а ровно её число («цитат: 4, допустимо 1–3»).
        var fourQuotes = new[] { "Решение: перенести", "сборку на Linux", "Контейнер собран", "на второй машине" };
        var plan = WikiSynthJson.Ok(
            WikiSynthJson.Op("append", PageTitle, "Сборка уходит на Linux", fourQuotes),
            WikiSynthJson.Op("append", PageTitle, Claim1, [Quote1]),
            WikiSynthJson.Op("append", PageTitle, "Контейнер собран отдельно", [Quote2]));
        var llm = new FakeLlm(plan);

        var res = await Sut(llm).IngestAsync(User, Req());

        // BeEquivalentTo/Equal(params) смешивают строку-пояснение с ожидаемыми элементами —
        // ожидаемое передаю массивом, тогда строка читается как because.
        llm.Calls.Select(c => c.Pass).Should().Equal(new[] { "S" }, "отказ одной операции при принятых соседних в ремонт не ведёт");
        res.Outcome.Should().NotBe(WikiIngestService.OutcomeRejected, res.Reason);
        res.Dropped.Should().Be(1);
        res.DropReasons.Should().ContainSingle().Which.Should().Contain("цитат: 4").And.Contain("допустимо 1–3");
        var pkg = WikiPackageStore.TryRead(Root, res.PackageId!).Package!;
        pkg.Operations.Select(o => o.Claim)
            .Should().BeEquivalentTo(new[] { Claim1, "Контейнер собран отдельно" }, "пакет — ровно две принятые соседние операции");
        WikiPackage.ShapeErrors(pkg).Should().BeEmpty("отклонение одной операции не касается формы пакета");
    }

    // Та же мера там, где не принято ничего: ремонт вызывается как прежде — по причине
    // валидатора («цитат: 4»), а не по отказу формы ответа. Пакет после ремонта — во
    // «Входящих» (PackageAfterModelRepair), как у других отказов плана.
    [Fact]
    public async Task Ремонт_ЦитатЧетыре_ПричинаВПромптеРемонта_ПослеРемонтаПакетВоВходящих()
    {
        var fourQuotes = new[] { "Решение: перенести", "сборку на Linux", "Контейнер собран", "на второй машине" };
        var bad = WikiSynthJson.Ok(WikiSynthJson.Op("append", PageTitle, "Сборка уходит на Linux", fourQuotes));
        var llm = new FakeLlm(bad, repair: WikiSynthJson.Append(PageTitle, Claim1, Quote1));

        var res = await Sut(llm).IngestAsync(User, Req());

        llm.Calls.Select(c => c.Pass).Should().Equal("S", "R");
        llm.Calls[1].Prompt.Should().Contain("цитат: 4").And.Contain("допустимо 1–3",
            "в ремонт ведёт причина отказа операции от валидатора, а не отказ формы ответа");
        res.Outcome.Should().Be(WikiIngestService.OutcomeAwaitingHuman, res.Reason);
        var pkg = WikiPackageStore.TryRead(Root, res.PackageId!).Package!;
        pkg.Operations.Should().ContainSingle().Which.Decision.Should().Be(WikiPackage.DecisionInbox);
        WikiPackage.ShapeErrors(pkg).Should().BeEmpty();
    }

    [Fact]
    public async Task Поштучно_ВсеПринятыДва_Dropped0()
    {
        var plan = WikiSynthJson.Ok(
            WikiSynthJson.Op("append", PageTitle, Claim1, [Quote1]),
            WikiSynthJson.Op("append", PageTitle, "Контейнер собран отдельно", [Quote2]));
        var llm = new FakeLlm(plan);

        var res = await Sut(llm).IngestAsync(User, Req());

        res.Dropped.Should().Be(0);
        res.DropReasons.Should().BeNull();
        res.StrippedLinks.Should().Be(0, "в этих claim ссылок нет — пустой случай счётчика");
        WikiPackageStore.TryRead(Root, res.PackageId!).Package!.Operations.Should().HaveCount(2);
    }

    // Q1-S5: число ссылок, снятых валидатором из claim, — сумма по окну в исходе (только
    // число). В плане две принятые операции: в одном claim два призрака, в другом один —
    // валидатор снимает их текстом без скобок (Q1-S4), итог окна называет 2+1=3. Мутация
    // «не суммировать» (убрать сумму в WithSectionIssues) → StrippedLinks 0, тест красный.
    [Fact]
    public async Task СнятыеСсылкиВКлимах_СуммаПоОкнуВИсходе()
    {
        var plan = WikiSynthJson.Ok(
            WikiSynthJson.Op("append", PageTitle,
                "Сборку решено перенести на Linux, см. [[Призрак1]] и [[Призрак2]]", [Quote1]),
            WikiSynthJson.Op("append", PageTitle,
                "Контейнер собран отдельно, связан с [[Призрак3]]", [Quote2]));
        var llm = new FakeLlm(plan);

        var res = await Sut(llm).IngestAsync(User, Req());

        res.Outcome.Should().NotBe(WikiIngestService.OutcomeRejected, res.Reason);
        res.StrippedLinks.Should().Be(3, "2 ссылки первой операции + 1 второй — сумма по окну");
        var pkg = WikiPackageStore.TryRead(Root, res.PackageId!).Package!;
        pkg.Operations.Sum(o => o.StrippedLinks ?? 0).Should().Be(3,
            "та же сумма, что по операциям пакета: счётчик не живёт отдельным счётом");
    }

    // Минор ревью C2R-Sh1, п.3: сбой хранилища пакета не отменяет, что часть операций была
    // отброшена при его сборке. Мутация «вернуть RejectedUsed(...) без WithSectionIssues» →
    // Dropped 0 и пустые причины, тест красный.
    [Fact]
    public async Task Поштучно_МагазинНеПринялПакет_DroppedИПричиныДоходят()
    {
        var plan = WikiSynthJson.Ok(
            WikiSynthJson.Op("append", PageTitle, Claim1, [Quote1]),
            WikiSynthJson.Op("append", PageTitle, "Другое утверждение", [BadQuote]),
            WikiSynthJson.Op("append", PageTitle, "Третье утверждение", [BadQuote]));
        FillOpenPackages();
        var llm = new FakeLlm(plan);

        var res = await Sut(llm).IngestAsync(User, Req());

        res.Outcome.Should().Be(WikiIngestService.OutcomeRejected, res.Reason);
        res.Reason.Should().Contain("магазин пакетов не принял пакет");
        res.Dropped.Should().Be(2, "отказ записи пакета не отменяет двух отброшенных при его сборке операций");
        res.DropReasons.Should().NotBeEmpty("причины отброшенных доходят и на этом пути");
        res.InputTokens.Should().BeGreaterThan(0, "вызов модели был — расход понесён");
    }

    [Fact]
    public async Task Поштучно_РемонтДалПланСОдной_Плохой_ПринятаяВПакете_ОтброшеннаяВDropped()
    {
        var bad = WikiSynthJson.Append(PageTitle, Claim1, BadQuote);
        var repaired = WikiSynthJson.Ok(
            WikiSynthJson.Op("append", PageTitle, Claim1, [Quote1]),
            WikiSynthJson.Op("append", PageTitle, "Другое утверждение", [BadQuote]),
            WikiSynthJson.Op("append", PageTitle, "Контейнер собран отдельно", [Quote2]));
        var llm = new FakeLlm(bad, repair: repaired);

        var res = await Sut(llm).IngestAsync(User, Req());

        llm.Calls.Select(c => c.Pass).Should().Equal("S", "R");
        res.Outcome.Should().Be(WikiIngestService.OutcomeAwaitingHuman, res.Reason);
        res.Dropped.Should().Be(1);
        var pkg = WikiPackageStore.TryRead(Root, res.PackageId!).Package!;
        pkg.Operations.Should().HaveCount(2).And.OnlyContain(o => o.Decision == WikiPackage.DecisionInbox);
    }

    // C2R-Sh2b (M2): Operations исхода — число операций, ждущих человека (inbox), а не всех
    // операций пакета. Мутация «Operations = всего в пакете» → красное (там было бы 2).
    [Fact]
    public async Task AwaitingHuman_Operations_СчитаетТолькоСпорные_ПакетИзAutoИInbox()
    {
        var plan = WikiSynthJson.Ok(
            WikiSynthJson.Op("append", PageTitle, Claim1, [Quote1]),
            WikiSynthJson.Op("create", "Состояние сборки", "Контейнер собран отдельно", [Quote2], kind: "state"));
        // append класса session×append выключен человеком → inbox; create-state идёт как auto.
        WikiSettingsStore.Mutate(_dir, User, st => st with
        {
            Classes = [new WikiSettingsStore.ClassState(
                WikiPackage.ClassKey("session", WikiPackage.OpAppend), true,
                "класс выключен человеком", DateTimeOffset.UtcNow, null)],
        });
        var llm = new FakeLlm(plan);

        var res = await Sut(llm).IngestAsync(User, Req());

        var pkg = WikiPackageStore.TryRead(Root, res.PackageId!).Package!;
        pkg.Operations.Count(o => o.Decision == WikiPackage.DecisionAuto).Should().Be(1, "предпосылка: в пакете одна auto");
        pkg.Operations.Count(o => o.Decision == WikiPackage.DecisionInbox).Should().Be(1, "предпосылка: и одна inbox");
        res.Outcome.Should().Be(WikiIngestService.OutcomeAwaitingHuman, res.Reason);
        res.Operations.Should().Be(1);
    }

    [Fact]
    public async Task Поштучно_РемонтНичегоНеПринял_Rejected_СПервойПричиной()
    {
        var bad = WikiSynthJson.Append(PageTitle, Claim1, BadQuote);
        var llm = new FakeLlm(bad, repair: bad);

        var res = await Sut(llm).IngestAsync(User, Req());

        res.Outcome.Should().Be(WikiIngestService.OutcomeRejected);
        res.Reason.Should().Contain("отсутствует в источнике дословно");
        res.Dropped.Should().Be(0);
        PackagesOnDisk().Should().BeEmpty();
    }

    // ── разбор ответа ──

    [Fact]
    public async Task ОтветОбрезанПоЛимиту_ОтказОтветНеРазобран_БезПакета()
    {
        var cut = WikiSynthJson.Append(PageTitle, Claim1, Quote1);
        var llm = new FakeLlm(cut[..(cut.Length - 20)]);

        var res = await Sut(llm).IngestAsync(User, Req());

        res.Outcome.Should().Be(WikiIngestService.OutcomeRejected);
        res.Reason.Should().Contain("ответ модели не разобран");
        llm.Calls.Should().HaveCount(1);
        PackagesOnDisk().Should().BeEmpty("частичного пакета нет");
    }

    // ── MG2-JSON-SCHEMA: ответ, нарушающий ФОРМУ ОТВЕТА, — «не разобран», а не молча принят.
    // Форма операции (цитаты, kind для create) здесь не судится: она ведёт валидатор
    // пооперационно (S2-6/M5), см. ОперацияБезQuotes и ЦитатЧетыре… ниже. ──

    [Fact]
    public async Task ОтветБезOutcome_ПланЧитаетсяКакПрежде_ОперацияПрименяется()
    {
        // Верхнего required в схеме нет (решение MG2-1 по вердикту 15aef86e): ответ без outcome
        // с валидной операцией читается планом и применяется — прежнее поведение парсера
        // (ревьюер проверил мутацией: до правки схемы такой ответ давал applied). Прежний
        // тест этого места описывал его неверно («планом без операций», nothing_new) —
        // парсер без outcome читал operations как есть. Мутация «вернуть required outcome
        // в схему»: ответ становится «не разобран» → applied красный.
        var llm = new FakeLlm("""{"operations":[{"op":"append","page":"Сущность","claim":"Сборку решено перенести","quotes":["Решение: перенести сборку на Linux"]}]}""");

        var res = await Sut(llm).IngestAsync(User, Req());

        res.Outcome.Should().Be(WikiIngestService.OutcomeApplied, res.Reason);
        var pkg = WikiPackageStore.TryRead(Root, res.PackageId!).Package!;
        pkg.Operations.Should().ContainSingle().Which.Claim.Should().Be("Сборку решено перенести");
    }

    [Fact]
    public async Task OpVnePerechnyaSintesa_OtvetNeRazobran_BezRemonta()
    {
        // op:"merge" не входит в синтез (в перечне валидатора она есть, в синтезе — нет:
        // «merge строит код подбора, не план модели»). Прежде — отказ операции с причиной ремонта;
        // теперь — enum схемы, отказ формы до валидатора.
        var llm = new FakeLlm("""{"outcome":"ok","operations":[{"op":"merge","page":"Сущность","claim":"Сборку решено перенести","quotes":["Решение: перенести сборку на Linux"]}]}""");

        var res = await Sut(llm).IngestAsync(User, Req());

        res.Outcome.Should().Be(WikiIngestService.OutcomeRejected, res.Reason);
        res.Reason.Should().Contain("значение «merge» вне перечня");
        llm.Calls.Should().ContainSingle("не разобранного ответа ремонт не касается");
        PackagesOnDisk().Should().BeEmpty();
    }

    [Fact]
    public async Task ПолеОперацииВнеКонтакта_OtvetNeRazobran()
    {
        // additionalProperties: false — поле, которого схема не называет («date»), — нарушение
        // формы. Прежде молча игнорировалось, и план с ним читался обычным. as_of — наоборот,
        // в схеме есть (парсер его игнорирует, дату ставит код): тот путь проверяют тесты
        // ПервыйВызов_CreateState и Ремонт_…
        var llm = new FakeLlm("""{"outcome":"ok","operations":[{"op":"append","page":"Сущность","claim":"Сборку решено перенести","quotes":["Решение: перенести сборку на Linux"],"date":"2026-11-10"}]}""");

        var res = await Sut(llm).IngestAsync(User, Req());

        res.Outcome.Should().Be(WikiIngestService.OutcomeRejected, res.Reason);
        res.Reason.Should().Contain("поле «date» вне контракта");
        PackagesOnDisk().Should().BeEmpty();
    }

    [Fact]
    public async Task ПустойМассивOperations_ШтатныйNothingNew_СхемаЕгоНеЗапрещает()
    {
        // Схема не требует operations и не ставит minItems: «ok» без операций — тот же штатный
        // nothing_new, что был (маркер no-op модель не поставила, но и не нарушила контракт).
        var llm = new FakeLlm(WikiSynthJson.Ok());

        var res = await Sut(llm).IngestAsync(User, Req());

        res.Outcome.Should().Be(WikiIngestService.OutcomeNothingNew, res.Reason);
        res.Reason.Should().Contain("план без операций");
        PackagesOnDisk().Should().BeEmpty();
    }

    // ── Q1-S12: переполнение входа синтеза — отказ окна (D1) и описание непарсимого ответа (D3) ──

    [Fact]
    public async Task ПереполнениеВходаСинтеза_ОтказОкна_АНеСбойМодели()
    {
        // Мутация «удалить catch (LocalInputOverflowException)» (WikiIngestService.CallModelAsync):
        // общий catch подписывает «модель не ответила» — первый StartWith красный, второй NotContain
        // красный (проверено на копии мутации).
        var llm = new FakeLlm(WikiSynthJson.Append(PageTitle, Claim1, Quote1))
        {
            ThrowOnLocal = new LocalInputOverflowException(
                promptChars: 120_000, budgetChars: 49_152, numCtx: 32_768, numPredict: 16_384),
        };

        var res = await Sut(llm).IngestAsync(User, Req(), actionKey: LocalActionCatalog.WikiNightly);

        res.Outcome.Should().Be(WikiIngestService.OutcomeRejected, res.Reason);
        res.Reason.Should().StartWith("синтез: вход окна не влезает в контекст движка",
            "модель не звалась ни разу: причина называет переполнение входа, а не сбой модели");
        res.Reason.Should().NotContain("модель не ответила", "общий catch на этом отказе лжёт");
        res.Reason.Should().NotContain(WikiIngestService.ReasonLocalUnavailable,
            "это не отказ мёртвого движка: IsLocalDownRejection (WikiNightlyService.Pass.cs:640) его не признаёт");
        llm.Calls.Should().BeEmpty("переполнение отказывает до обращения к движку — ответа не было ни разу");
        PackagesOnDisk().Should().BeEmpty("отказанное окно не оставляет пакета; курсор стоит, окно в дельте");
    }

    [Fact]
    public async Task НепарсимыйОтвет_ПричинаНазываетВыводПротивЛимита_ИНачалоОднойСтрокой()
    {
        // D3: «вывод N из лимита M» + начало ответа. N = M — ответ упёрся в потолок вывода места
        // (NumPredict записи каталога wiki-nightly = 16 384, поднят с 8 192 02.12). Мутация «вернуть reason без
        // WithUnparsedDiagnostics» → оба новых assert красные.
        var lines = Enumerable.Range(0, 40).Select(i => $"строка {i}: {new string('о', 20)}").ToList();
        var answer = string.Join("\n", lines); // ~1200 симв. с переводами строк: и не JSON, и длиннее 300
        var llm = new FakeLlm(answer) { LocalOutputTokens = 16_384 };

        var res = await Sut(llm).IngestAsync(User, Req(), actionKey: LocalActionCatalog.WikiNightly);

        res.Outcome.Should().Be(WikiIngestService.OutcomeRejected, res.Reason);
        res.Reason.Should().Contain("ответ модели не разобран");
        res.Reason.Should().Contain("вывод 16384 ток. из лимита 16384",
            "N против M: по ним видно, обрезан ли ответ по лимиту вывода");
        var head = string.Join(" ", lines)[..300];
        res.Reason.Should().Contain($"начало ответа: «{head}»");
        res.Reason.Should().NotContain("\n", "переводы строк заменены пробелом: журнал — одна строка");
        PackagesOnDisk().Should().BeEmpty();
    }

    [Fact]
    public async Task РемонтНеДалПлана_ТажеДиагностикаПоОтветуРемонта()
    {
        // :514 — та же диагностика, но по ответу ЭТОГО ремонта: первый вызов дал план (он прошёл
        // в ремонт), непарсим — ответ ремонта. Мутация «без WithUnparsedDiagnostics» прогонялась
        // на :461 (копия дерева); здесь она краснит тем же снятым вызовом хелпера.
        var bad = WikiSynthJson.Append(PageTitle, Claim1, BadQuote);
        var lines = Enumerable.Range(0, 40).Select(i => $"строка {i}: {new string('о', 20)}").ToList();
        var llm = new FakeLlm(bad, repair: string.Join("\n", lines)) { LocalOutputTokens = 16_384 };

        var res = await Sut(llm).IngestAsync(User, Req(), actionKey: LocalActionCatalog.WikiNightly);

        llm.Calls.Select(c => c.Pass).Should().Equal("S", "R");
        res.Outcome.Should().Be(WikiIngestService.OutcomeRejected, res.Reason);
        res.Reason.Should().Contain("ремонт не дал плана")
            .And.Contain("вывод 16384 ток. из лимита 16384")
            .And.Contain($"начало ответа: «{string.Join(" ", lines)[..300]}»");
        PackagesOnDisk().Should().BeEmpty();
    }

    [Fact]
    public async Task НепарсимыйОтвет_ХвостПробельнойПетли_ВиденСимволамиПробелиПереносов()
    {
        // D9 (Q1-S14): вырожденная генерация (бесконечные пробелы) отличается от петли повтора
        // только по хвосту: последние 200 симв. — с видимой пробелью (пробел → ·, \n → ⏎).
        // Мутация «не добавлять хвост» (WithUnparsedDiagnostics) → оба новых assert красные.
        var answer = new string('x', 700) + new string(' ', 250) + "\n" + new string(' ', 49);
        var llm = new FakeLlm(answer) { LocalOutputTokens = 16_384 };

        var res = await Sut(llm).IngestAsync(User, Req(), actionKey: LocalActionCatalog.WikiNightly);

        res.Outcome.Should().Be(WikiIngestService.OutcomeRejected, res.Reason);
        res.Reason.Should().Contain("вывод 16384 ток. из лимита 16384");
        // Хвост (символы 800..999 ответа): 150 пробелов, перевод строки, 49 пробелов —
        // ровно 200 видимых символов.
        var tail = new string('·', 150) + "⏎" + new string('·', 49);
        res.Reason.Should().Contain($"хвост ответа: «{tail}»");
        PackagesOnDisk().Should().BeEmpty();
    }

    [Fact]
    public async Task НепарсимыйОтвет_ЭмодзиНаГраницахСреза_ОдиночногоСуррогатаВЖурналеНет()
    {
        // D9 (Q1-S14), остаток ревью S12: граница среза головы (300) и хвоста (200) попадает
        // внутрь суррогатной пары → сдвиг на 1 символ, пара целиком остаётся за фрагментом.
        // Мутация «убрать сдвиг границы в SafeCut» (return s[from..to]) → краснеют assert'ы
        // HaveLength и IsSurrogate (в журнале появляется одиночный суррогат); проверено на
        // копии дерева.
        var emoji = char.ConvertFromUtf32(0x1F600); // 😀 = высокая + низкая суррогатная пара
        var answer = new string('a', 299) + emoji + new string('b', 499) + emoji + new string('c', 199);
        // Длина 1001: эмодзи на 299–300 — ровно внутри границы головы (срез [..300));
        // эмодзи на 800–801 — ровно внутри границы хвоста (он начинается с 1001−200 = 801).
        var llm = new FakeLlm(answer) { LocalOutputTokens = 16_384 };

        var res = await Sut(llm).IngestAsync(User, Req(), actionKey: LocalActionCatalog.WikiNightly);

        res.Outcome.Should().Be(WikiIngestService.OutcomeRejected, res.Reason);
        var head = ExtractQuoted(res.Reason!, "начало ответа: «");
        var tail = ExtractQuoted(res.Reason!, "хвост ответа: «");
        head.Should().HaveLength(299, "граница 300 внутри пары — сдвиг назад, пара не входит во фрагмент");
        tail.Should().HaveLength(199, "граница 801 внутри пары — сдвиг вперёд, пара не входит во фрагмент");
        char.IsSurrogate(head[0]).Should().BeFalse();
        char.IsSurrogate(head[^1]).Should().BeFalse();
        char.IsSurrogate(tail[0]).Should().BeFalse();
        char.IsSurrogate(tail[^1]).Should().BeFalse();
        head.Should().StartWith(new string('a', 299));
        tail.Should().Be(new string('c', 199));
        PackagesOnDisk().Should().BeEmpty();
    }

    private static string ExtractQuoted(string reason, string marker)
    {
        var i = reason.IndexOf(marker, StringComparison.Ordinal);
        i.Should().BeGreaterThanOrEqualTo(0, $"в причине есть «{marker}…»");
        var start = i + marker.Length;
        var end = reason.IndexOf('»', start);
        end.Should().BeGreaterThan(start, "фрагмент непустой");
        return reason[start..end];
    }

    // ── гонка ──

    [Fact]
    public async Task SameSource_Parallel_ВторойНеЗапускаетСвойРазбор()
    {
        // Мутация «снять InFlight» (WikiIngestService.IngestAsync): второй вызов идёт в модель сам.
        var llm = new FakeLlm(WikiSynthJson.Append(PageTitle, Claim1, Quote1));
        var sut = Sut(llm);

        var results = await Task.WhenAll(sut.IngestAsync(User, Req()), sut.IngestAsync(User, Req()));

        llm.Calls.Should().HaveCount(1, "один источник — один прогон; вторая заявка получает его результат");
        results.Should().OnlyContain(r => r.Outcome == WikiIngestService.OutcomeApplied);
        results[0].PackageId.Should().Be(results[1].PackageId);
        PackagesOnDisk().Should().HaveCount(1);
    }

    // ── ночь без облака ──

    [Fact]
    public async Task Ночь_ОблачныйМаршрут_ОтказБезВызоваМодели()
    {
        var llm = new FakeLlm(WikiSynthJson.Append(PageTitle, Claim1, Quote1)) { LocalRoute = false };

        var res = await Sut(llm).IngestAsync(User, Req(), actionKey: LocalActionCatalog.WikiNightly);

        res.Outcome.Should().Be(WikiIngestService.OutcomeRejected);
        res.Reason.Should().Contain("ночной разбор только локальной моделью");
        llm.Calls.Should().BeEmpty("облако ночью не зовётся ни одним шагом цепочки");
        PackagesOnDisk().Should().BeEmpty();
    }

    [Fact]
    public async Task Ночь_ЛокальныйМаршрут_Разбирает()
    {
        var llm = new FakeLlm(WikiSynthJson.Append(PageTitle, Claim1, Quote1)) { LocalRoute = true };

        var res = await Sut(llm).IngestAsync(User, Req(), actionKey: LocalActionCatalog.WikiNightly);

        res.Outcome.Should().Be(WikiIngestService.OutcomeApplied, res.Reason);
        llm.Calls.Should().ContainSingle();
    }

    // ── сторож И3, расширение J-J3a: ночь + проход судьи ──

    [Fact]
    public async Task НочьИПроходСудьи_NightlyНикогдаНеОблаком_СудьяЗовётТолькоWikiJudge()
    {
        // Класс выключен человеком → append идёт во «Входящие» с допущенным кодом
        // class_disabled: это кандидат прохода судьи (J-J3a). Ночь — на локальном маршруте.
        // Мутация «судья зовёт место wiki-nightly» (RunDetailedAsync с ключом ночи) или
        // «ночь уходит в облачный шаг» (RunDetailedAsync вместо RunLocalOrChosen) — краснит
        // этот тест (проверено на копии).
        WikiSettingsStore.Mutate(_dir, User, st => st with
        {
            Classes = [new WikiSettingsStore.ClassState(
                WikiPackage.ClassKey("session", WikiPackage.OpAppend), true,
                "класс выключен человеком", DateTimeOffset.UtcNow, null)],
        });
        var llm = new FakeLlm(WikiSynthJson.Append(PageTitle, Claim1, Quote1),
            judge: """{"verdicts":[{"index":0,"decision":"apply","why":"цитаты подтверждают"}]}""");

        var res = await Sut(llm).IngestAsync(User, Req(), actionKey: LocalActionCatalog.WikiNightly);
        res.Outcome.Should().Be(WikiIngestService.OutcomeAwaitingHuman, res.Reason);
        var pkgId = res.PackageId!;

        var sweep = await new WikiJudgeSweep(llm, _apply, _config).RunAsync(User, Root);

        llm.Calls.Should().NotContain(c => c.ActionKey == LocalActionCatalog.WikiNightly && c.Route != "local",
            "И3: ни один шаг ночи не уходит в облако");
        llm.Calls.Should().NotContain(c => c.ActionKey == LocalActionCatalog.WikiJudge && c.Route != "detailed",
            "судья зовёт обычную цепочку места (RunDetailedAsync), а не локальный шаг ночи");
        llm.Calls.Select(c => c.ActionKey).Distinct().Should().BeEquivalentTo(
            new[] { LocalActionCatalog.WikiNightly, LocalActionCatalog.WikiJudge },
            "за ночной проход и проход судьи звались ровно эти два места: судья — только своим");
        sweep.Calls.Should().Be(1);
        var pkg = WikiPackageStore.TryRead(Root, pkgId).Package!;
        pkg.Operations[0].JudgeDecision.Should().Be(WikiPackage.HumanAccepted,
            "вердикт дошёл до стора: сквозной путь ночной операции закрыт");
    }

    // ── Q1-S2 (1А): каталог промпта из снимка раздела ──

    // Страница знаний с заполненной «Сводкой» (без summary в шапке): сводка каталога
    // проектируется из неё.
    private static string KnowledgePage(string title, string swodka) =>
        $"""
        ---
        type: topic
        aliases: []
        owns: []
        sources: []
        status: active
        ---

        # {title}

        ## Сводка
        {swodka}

        ## Хронология

        ## Противоречия

        ## История

        """;

    // Та же страница, но с телом в «Хронологии»: маркер тела виден в промпте только если
    // страница попала в кандидаты (в каталог промпта тело не входит — там строка с
    // заголовком и, если влезает, сводкой).
    private static string KnowledgePageWithBody(string title, string swodka, string body) =>
        KnowledgePage(title, swodka).Replace("## Хронология\n", "## Хронология\n" + body + "\n");

    [Fact]
    public void КаталогПромпта_200Страниц_ПотолокКарточекНетНоваяПоследняя()
    {
        // 200 страниц знаний с длинными «Сводками» + карточка источника + 201-я новая
        // страница. Порядок записи — обратный именам: порядок каталога проверяет именно
        // created, а не путь. Мутация «снять потолок» (PromptCatalogMaxChars → int.MaxValue):
        // все строки получают сводки, каталог перерастает потолок — первый assert красный.
        for (var i = 199; i >= 0; i--)
            Write(Section, $"Проекты/p1/П{i:000}.md", KnowledgePage($"П{i:000}", new string('с', 160)));
        Write(Section, "Проекты/p1/ПНовая.md", KnowledgePage("ПНовая", new string('с', 160)));

        var upChain = WikiSections.UpChain(Section, User, new NoSpheres());
        var snapshot = WikiIngestService.ReadSectionState(Root, Section, upChain);
        var catalog = WikiIngestService.BuildSectionIndex(Root, Section, upChain, snapshot);

        // Потолок — договорённость, она названа числом: мутация «снять потолок»
        // (PromptCatalogMaxChars → int.MaxValue) краснит именно эту строку.
        WikiIngestService.PromptCatalogMaxChars.Should().Be(14_000);
        catalog.Length.Should().BeLessOrEqualTo(14_000,
            "потолок каталога промпта (риск 1 разреза): окно вместе с ним помещается в контекст места");
        catalog.Should().NotContain("— source").And.NotContain(CardTitle,
            "карточки source в каталог промпта не входят");

        var titles = catalog.Split('\n')
            .Where(l => l.StartsWith("- [[", StringComparison.Ordinal))
            .Select(l => l[4..l.IndexOf("]]", StringComparison.Ordinal)])
            .ToList();
        var expected = new List<string> { PageTitle };
        for (var i = 199; i >= 0; i--) expected.Add($"П{i:000}");
        expected.Add("ПНовая");
        titles.Should().Equal(expected,
            "порядок — по created, новые в конце: позиция не зависит от имени и правок содержания");
        titles.Should().HaveCount(202, "потолок не покупается выбрасыванием хвоста: новая страница в каталоге");
    }

    [Fact]
    public void КаталогПромпта_ПотолокОбщийДляРазделаНазначенияИЦепочкиВверх()
    {
        // Раздел назначения съедает потолок своими сводками; цепочка вверх обязана получить
        // остаток — голые строки новых страниц. Сводки назначения — тоже длина каталога:
        // при их невписании в бюджет следующего раздела суммарный каталог перерастает
        // потолок (мутация «учёт без приписанных сводок» → первый assert красный).
        for (var i = 0; i < 100; i++)
            Write(Section, $"Проекты/p1/Т{i:000}.md", KnowledgePage($"Т{i:000}", new string('с', 160)));
        for (var i = 0; i < 10; i++)
            Write("common", $"Общее/В{i:000}.md", KnowledgePage($"В{i:000}", new string('с', 160)));

        var upChain = WikiSections.UpChain(Section, User, new NoSpheres());
        var snapshot = WikiIngestService.ReadSectionState(Root, Section, upChain);
        var catalog = WikiIngestService.BuildSectionIndex(Root, Section, upChain, snapshot);

        catalog.Length.Should().BeLessOrEqualTo(14_000,
            "потолок считается суммарно по разделу назначения и цепочке вверх");
        catalog.Should().Contain("[[В009]]", "новая страница цепочки вверх остаётся, даже когда потолок плотный");
    }

    [Fact]
    public void КаталогПромпта_СтраницаПослеСнимка_ВКаталогОкнаНеПопадает()
    {
        // Каталог и кандидаты — один снимок под шлюзом раздела. Страница, появившаяся на
        // диске после снимка (Хранитель перегенерировал её _index.md — прежняя реализация
        // читала каталог оттуда и пустила бы её), в каталог этого окна не входит.
        var upChain = WikiSections.UpChain(Section, User, new NoSpheres());
        var snapshot = WikiIngestService.ReadSectionState(Root, Section, upChain);

        Write(Section, "Проекты/p1/ПослеСнимка.md", KnowledgePage("ПослеСнимка", "то, чего в снимке нет"));

        var catalog = WikiIngestService.BuildSectionIndex(Root, Section, upChain, snapshot);
        catalog.Should().NotContain("ПослеСнимка", "второй точки правды о состоянии раздела в окне нет");
    }

    [Fact]
    public async Task КандидатыПоЗначимымСловам_СтраницаБезДословногоЗаголовка_ВПромпте()
    {
        // Q1-S3 (1А): в окне нет дословного заголовка страницы («Сущность»), но её сводка
        // делит с окном значимые слова («прежний план … Windows») — страница становится
        // кандидатом, и её текст входит в промпт синтеза. Под прежним правилом («заголовок
        // или алиас дословно») этот тест красный: ни заголовок, ни алиас в окне не стоят.
        var llm = new FakeLlm(WikiSynthJson.Ok());

        var res = await Sut(llm).IngestAsync(User, Req());

        res.Outcome.Should().Be(WikiIngestService.OutcomeNothingNew, res.Reason);
        llm.Calls.Should().ContainSingle().Which.Prompt
            .Should().Contain("CURRENT CONTENT OF THE SECTION PAGES")
            .And.Contain("Прежний план был остаться на Windows",
                "сводка делит слова с окном — страница кандидат, а не по дословному заголовку");
    }

    [Fact]
    public async Task КандидатыПоЗначимымСловам_СтраницаСНулевойОценкой_ВПромптНеПопадает()
    {
        // Негатив к предыдущему тесту: «Зимняя вишня» не делит с окном ни одной значимой
        // основы (заголовок и сводка — о зиме), оценка 0: страница не кандидат, её текст не
        // входит в блок страниц промпта. При этом она остаётся строкой каталога раздела —
        // значит исключена именно оценкой, а не тем, что раздел не прочитан.
        // Мутация «снять отсечку оценки 0» (WikiCandidates.Pick: if (!exact && score == 0)
        // continue → без continue): страница становится кандидатом, маркер её тела — в
        // промпте, тест красный (другие тесты файла на этом не меняются).
        const string coldMarker = "Морозный узор на стекле";
        Write(Section, "Проекты/p1/Зимняя-вишня.md",
            KnowledgePageWithBody("Зимняя вишня", "Зимняя вишня цветёт зимой", coldMarker));
        var llm = new FakeLlm(WikiSynthJson.Ok());

        var res = await Sut(llm).IngestAsync(User, Req());

        res.Outcome.Should().Be(WikiIngestService.OutcomeNothingNew, res.Reason);
        var prompt = llm.Calls.Should().ContainSingle().Which.Prompt;
        prompt.Should().Contain("CURRENT CONTENT OF THE SECTION PAGES")
            .And.Contain("Прежний план был остаться на Windows", "кандидат — в промпте")
            .And.Contain("[[Зимняя вишня]]", "не-кандидат остаётся строкой каталога раздела")
            .And.NotContain(coldMarker, "страница с нулевой оценкой не кандидат: её текст в промпт не входит");
    }

    [Fact]
    public void КаталогПромпта_ПустойРаздел_КаталогаНетВовсе()
    {
        // Пустой раздел был в промпте без описания и раньше: ни заголовка, ни строк.
        // На этом держатся точные оценки ночи: пустой раздел не платит каталога.
        var upChain = WikiSections.UpChain(EmptySection, User, new NoSpheres());
        var snapshot = WikiIngestService.ReadSectionState(Root, EmptySection, upChain);
        WikiIngestService.BuildSectionIndex(Root, EmptySection, upChain, snapshot).Should().BeEmpty();
    }

    // ── MG2-CAP: потолок страниц-кандидатов и бюджет входа места ──

    // Конфигурация «нагруженной ночи»: раздел из 100 страниц с длинными сводками (каталог
    // доходит до PromptCatalogMaxChars) + 5 страниц-кандидатов с телом ~12 000 симв. каждая
    // (хвост тела помечен), окно с дословными заголовками кандидатов. Окно — 105 000 симв.:
    // настоящий худший случай ночи (35k ток. × 3 — потолок WikiChatSlicer), а не его верхний
    // край: прежде тест стоял на 85 000 — границе, при которой вход ровно влезал с потолком
    // 8 000, а не на худшем входе (вердикт a7547c04). С потолком 4 000 промпт этой
    // конфигурации — в бюджете 147 200 (это проверяет assert ниже); арифметика ревьюера
    // для худшего входа — 146 648, запас +552. Без потолка страниц та же конфигурация —
    // за бюджетом: 187 607 (замер мутации, см. первый тест).
    // Все страницы формы раздела (сводки — в шапке: строка «Сводки» без сноски — нарушение
    // WikiGate.cs:241, и проверка описала бы промпт шумом; тела кандидатов заканчиваются
    // сноской на карточку, её цитата — дословно в окне). Окно содержит и цитату сноски [^s1]
    // страницы «Сущность»: при append валидатор сверяет её с текстом источника (WikiGate.cs:272).
    private static readonly string[] CandidateTitles =
        ["Кандидат Один", "Кандидат Два", "Кандидат Три", "Кандидат Четыре", "Кандидат Пять"];

    // Хвост тела кандидатов: стоит в конце строки «Хронологии» (~12 100-й символ страницы) —
    // дальше действующего CandidatePageMaxChars (4 000) в промпт не доходит.
    private const string BodyTailMarker = "ХВОСТ-ТЕЛА-ЗА-ПОТОЛКОМ";

    // Страница-фон каталога: сводка в шапке (SummaryOf берёт её первым, WikiProjections.cs:208),
    // секции пустые — ни одной строки утверждения без сноски.
    private static string CatalogPage(string title, string summary) =>
        $"""
        ---
        type: topic
        summary: {summary}
        aliases: []
        owns: []
        sources: []
        status: active
        ---

        # {title}

        ## Сводка

        ## Хронология

        ## Противоречия

        ## История

        """;

    // Кандидат с телом ~12 000 симв.: строка «Хронологии» заканчивается сноской [^k] на
    // карточку, её цитата — дословно в окне и НЕ равна цитате плана (мера «одна цитата —
    // одна страница» иначе отклонила бы append: цитата уже стоит на странице-кандидате).
    private static string BigCandidatePage(string title) =>
        $"""
        ---
        type: topic
        summary: служебная
        aliases: []
        owns: []
        sources: []
        status: active
        ---

        # {title}

        ## Сводка

        ## Хронология
        {new string('а', 12_000 - BodyTailMarker.Length)}{BodyTailMarker} [^k]

        ## Противоречия

        ## История

        [^k]: [[{CardTitle}]] — «Прежний план был остаться на Windows»
        """;

    private void WriteLoadedSection(int windowChars, out string window)
    {
        for (var i = 0; i < 100; i++)
            Write(Section, $"Проекты/p1/К{i:000}.md", CatalogPage($"К{i:000}", new string('с', 150)));
        foreach (var t in CandidateTitles)
            Write(Section, $"Проекты/p1/{t.Replace(' ', '-')}.md", BigCandidatePage(t));
        // «Прежний план был остаться на Windows» — цитата сноски [^s1] страницы «Сущность»,
        // валидатор сверяет её с текстом окна при append.
        var tail = "\n" + Quote1 + "\nПрежний план был остаться на Windows\n" + string.Join("\n", CandidateTitles);
        window = new string('а', windowChars - tail.Length) + tail;
    }

    // Бюджет входа места — формула LlamaServerClient.InputBudgetChars, скопирована здесь
    // (internal для сборочного Llm — из Notes.Tests не видна; живая точка формулы держится
    // тестом Llm.Tests, CheapTextRunnerInputOverflowTests.cs:145). Числа — из записи
    // каталога wiki-nightly; связь с записью проверяется отдельным assert'ом.
    private static (int NumCtx, int NumPredict, int Budget) NightlyBudget()
    {
        var spec = LocalActionCatalog.Find(LocalActionCatalog.WikiNightly)!;
        spec.NumCtx.Should().Be(65_536, "бюджет посчитан по этой записи каталога");
        spec.NumPredict.Should().Be(16_384, "место изменилось — правь и тест");
        return (spec.NumCtx!.Value, spec.NumPredict!.Value,
            (spec.NumCtx!.Value - spec.NumPredict!.Value) * 3 - 256); // = 147 200
    }

    [Fact]
    public async Task НагруженнаяНочь_ПятьКрупныхСтраниц_ПромптВБюджетеМеста_МодельЗвалась()
    {
        // MG2-CAP c3 (доработка 2, вердикт a7547c04): тест стоит на настоящем худшем
        // входе ночи — окно 105 000 симв. (35k ток. × 3), не на его верхнем крае 85 000.
        // С потолком CandidatePageMaxChars = 4 000 блок пяти страниц — 5×(4000+21)+4×2 =
        // 20 113, весь промпт — в бюджете 147 200 (assert ниже) — подъём NumPredict (16384)
        // не обменивается на отказ окон по входу.
        // Мутация «снять потолок» (existingPages без обрезки, строка в WikiIngestService):
        // тот же промпт вырастает до 187 607 симв. — над бюджетом 147 200, и
        // LocalInputBudget в FakeLlm бросает LocalInputOverflowException как раннер: model
        // не звалась, OutcomeApplied и все asserts блока красные (проверено на копии дерева,
        // 02.12: «вход окна не влезает в контекст движка: 187607 симв. при бюджете 147200»).
        var budget = NightlyBudget().Budget;
        WriteLoadedSection(105_000, out var window);
        var llm = new FakeLlm(WikiSynthJson.Append(PageTitle, Claim1, Quote1)) { LocalInputBudget = NightlyBudget() };

        var res = await Sut(llm).IngestAsync(User,
            new("session", "session:s1#m1-9", CardPath, window, Section, null),
            actionKey: LocalActionCatalog.WikiNightly);

        res.Outcome.Should().Be(WikiIngestService.OutcomeApplied, res.Reason);
        llm.Calls.Should().ContainSingle().Which.Pass.Should().Be("S");
        var prompt = llm.Calls[0].Prompt;
        prompt.Length.Should().BeLessOrEqualTo(budget,
            "весь вход — окно + каталог + блок страниц + инструкция — не больше бюджета места");
        res.CatalogChars.Should().BeGreaterThan(13_000)
            .And.BeLessOrEqualTo(WikiIngestService.PromptCatalogMaxChars,
                "каталог дошёл до своего потолка — он тоже часть этого бюджета");
        System.Text.RegularExpressions.Regex.Matches(prompt, "…\\(страница обрезана\\)").Count
            .Should().Be(5, "каждая из пяти страниц обрезана по потолку, и обрезание видно модели");
        prompt.Should().NotContain(BodyTailMarker, "тело дальше CandidatePageMaxChars в промпт не входит")
            .And.Contain("## Хронология", "начало страниц (шапка, заголовок, сводка) — в промпте");
    }

    [Fact]
    public async Task НагруженнаяНочь_ТотЖеРазделОкноКрупнее_ОтказВходаМодельНеЗвалась()
    {
        // Обратная проба к предыдущему тесту, на живом коде: та же конфигурация, окно +1 000
        // над худшим случаем — промпт перерастает бюджет (на 1 000 с лишним), и раннер
        // отказывает до модели. Без этой половины теста потолок «зеленит» его сам по себе:
        // ничего сверх бюджета не отказывается, и любой потолок страниц проходил бы.
        // FakeLlm с LocalInputBudget повторяет поведение раннера: настоящий
        // LocalInputOverflowException с фактической длиной промпта — она входит в причину
        // отказа; тест проверяет причину и то, что Calls пусты.
        // Смысл пары: при одном и том же разделе и страницах исход решает размер входа —
        // с потолком страниц худший случай 105k влезает (тест выше), окно за границей — на
        // этой стороне (мутация «снять потолок» красит тот тест, не этот).
        var budget = NightlyBudget().Budget;
        WriteLoadedSection(106_000, out var window);
        var llm = new FakeLlm(WikiSynthJson.Append(PageTitle, Claim1, Quote1)) { LocalInputBudget = NightlyBudget() };

        var res = await Sut(llm).IngestAsync(User,
            new("session", "session:s1#m1-9", CardPath, window, Section, null),
            actionKey: LocalActionCatalog.WikiNightly);

        res.Outcome.Should().Be(WikiIngestService.OutcomeRejected, res.Reason);
        res.Reason.Should().StartWith("синтез: вход окна не влезает в контекст движка")
            .And.Contain($"при бюджете {budget}");
        llm.Calls.Should().BeEmpty("переполнение отказывает до обращения к движку");
    }

    // ── подмена модели ──

    private sealed class FakeLlm : ICheapTextRunner
    {
        // Route — метод шва, которым позвали: "local" (RunLocalOrChosen*, без облачного
        // шага), "detailed"/"cloud" (полная цепочка). Сторож И3 различает по нему, каким
        // путём прошло место: ключ сам по себе этого не говорит.
        public List<(string ActionKey, string Prompt, string Pass, string Route)> Calls { get; } = [];
        public bool LocalRoute { get; init; } = true;

        // Q1-S12: поведение локального шага для новых кейсов. ThrowOnLocal — бросить отказ
        // переполнения входа ДО ответа (как раннер: до обращения к движку, поэтому ни одной
        // записи в Calls). LocalOutputTokens — отдать ответ с метриками движка; без него —
        // usage=null, как тело по умолчанию шва, то есть прежнее поведение всех тестов файла.
        public Exception? ThrowOnLocal { get; init; }
        public long? LocalOutputTokens { get; init; }

        // MG2-CAP: поведение fail-closed места (CheapTextRunner.RunOnClientAsync): промпт
        // над бюджетом — настоящий LocalInputOverflowException с ФАКТИЧЕСКОЙ длиной промпта,
        // до ответа и до записи в Calls. Числа кортежа — из записи каталога, их передаёт тест.
        public (int NumCtx, int NumPredict, int Budget)? LocalInputBudget { get; init; }

        private readonly Dictionary<string, Queue<string>> _answers = new();

        public FakeLlm(string synth, string? repair = null, string? emptySection = null, string? judge = null)
        {
            _answers["S"] = new Queue<string>([synth]);
            _answers["R"] = new Queue<string>([repair ?? synth]);
            _answers["E"] = new Queue<string>([emptySection ?? "нет ответа для прохода E"]);
            _answers["J"] = new Queue<string>([judge ?? """{"verdicts":[]}"""]);
        }

        public bool UsesLocal(string actionKey) => LocalRoute;
        public bool HasFreeRoute(string actionKey) => true;
        public bool HasRoute(string actionKey) => true;
        public string DescribeRoute(string actionKey, string? fallbackModel) => "fake";

        public Task<string> RunAsync(string actionKey, string prompt, string? fallbackModel = null,
            string? ownerId = null, object? jsonFormat = null, CancellationToken ct = default) =>
            Task.FromResult(Answer(actionKey, prompt, "cloud"));

        public Task<string?> RunLocalOrChosenAsync(string actionKey, string prompt, string? ownerId = null,
            object? jsonFormat = null, CancellationToken ct = default) =>
            Task.FromResult<string?>(Answer(actionKey, prompt, "local"));

        // Локальный шаг с расходом (путь ночи): без LocalOutputTokens — usage=null, ровно как
        // тело по умолчанию шва, на котором стоят прежние тесты файла.
        public Task<OneShotResult?> RunLocalOrChosenDetailedAsync(string actionKey, string prompt,
            string? ownerId = null, object? jsonFormat = null, CancellationToken ct = default)
        {
            if (LocalInputBudget is ({ } ctx, { } pred, { } budget) && prompt.Length > budget)
                throw new LocalInputOverflowException(prompt.Length, budget, ctx, pred);
            if (ThrowOnLocal is { } ex)
                throw ex;
            var text = Answer(actionKey, prompt, "local");
            OneShotUsage? usage = LocalOutputTokens is { } ot ? new OneShotUsage(10, 0, 0, ot, 0.0, "fake") : null;
            return Task.FromResult<OneShotResult?>(new OneShotResult(text, usage, 1));
        }

        public Task<OneShotResult> RunDetailedAsync(string actionKey, string prompt,
            string? fallbackModel = null, string? ownerId = null, TimeSpan? timeout = null,
            int? maxTokens = null, object? jsonFormat = null, CancellationToken ct = default) =>
            Task.FromResult(new OneShotResult(
                Answer(actionKey, prompt, "detailed"), new OneShotUsage(10, 0, 0, 5, 0.0, "fake"), 1));

        private string Answer(string actionKey, string prompt, string route)
        {
            var pass = prompt.Contains("СПОРНЫЕ ОПЕРАЦИИ ПАКЕТА") ? "J"
                : prompt.Contains("YOUR PREVIOUS PLAN WAS REJECTED") ? "R"
                : prompt.Contains("THE TARGET SECTION HAS NO KNOWLEDGE PAGES") ? "E"
                : prompt.Contains("single pass") ? "S"
                : "?";
            lock (Calls) Calls.Add((actionKey, prompt, pass, route));
            var queue = _answers.TryGetValue(pass, out var q) ? q : null;
            return queue is { Count: > 0 } ? queue.Dequeue() : "нет ответа для прохода " + pass;
        }
    }

    private sealed class WikiFlagOn : ClaudeHomeServer.Services.Composition.IFeatureFlagGate
    {
        public bool IsEnabled(string userId, string key) => key == FeatureFlagKeys.LlmWiki;
    }

    private sealed class NoSpheres : ISphereDirectory
    {
        public string? SphereOf(string ownerId, string projectId) => null;
        public IReadOnlyList<string> ProjectsOf(string ownerId, string sphereId) => [];
        public bool Enabled(string ownerId) => false;
        public string? SphereName(string ownerId, string sphereId) => null;
        public string? CharterOf(string ownerId, string sphereId) => null;
    }

    // Каталог чатов пуст: захват заметки чаты не читает (CaptureNote зовёт только NotesService).
    private sealed class NoSessions : ISessionDirectory
    {
        public Session? GetById(string id) => null;
        public IReadOnlyCollection<Session> GetAll() => [];
        public string? ResolveOwnerId(Session s) => s.OwnerId;
        public Task<IReadOnlyList<StoredMessage>> GetHistoryAsync(string sessionId) =>
            Task.FromResult<IReadOnlyList<StoredMessage>>([]);
        public bool SetWikiMark(string sessionId, string? mark) => false;
        public bool HasPendingMessage(string sessionId) => false;
    }
}
