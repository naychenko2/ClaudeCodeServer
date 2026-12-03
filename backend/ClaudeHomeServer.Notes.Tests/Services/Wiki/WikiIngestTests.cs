using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using ClaudeHomeServer.Models;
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

// Очередь заявок разбора (S6b-3, ADR-035 §12б этапы 5–8 и «Результат разбора»; ADR-036 §3):
// раздел даёт дом источника (код), проходы A/B идут через подменённый ICheapTextRunner,
// план судит настоящий WikiPlanValidator, пакет кладется в настоящий WikiPackageStore,
// неспорное применяется настоящим WikiApplyService — цепочка проверяется целая, на диске.
//
// Критерии: c1 — в промпт синтеза попадает _index только раздела назначения и цепочки
// вверх (соседний проект и личное — нет); c2 — «нечего добавить» → пакета нет, исход
// nothing_new, ровно два вызова модели; c3 — план с нарушениями → ровно один ремонт, после
// него весь пакет в «Входящих», страниц на диске не тронуто; c4 — дом personal → отказ
// «личный раздел — с Ф2», ноль вызовов модели; c5 — корректный план → auto применён
// (страница на диске), usage разбора в пакете. Плюс гонка: две заявки одного источника —
// один прогон (two calls, один пакет), и недоверенный ответ модели — отказ с причиной.
// Плюс доработка ревью S6b-3: M1 — пересказ в text и дословная цитата в quote (нетривиальная
// фикстура): в пакет и на страницу идёт подтверждённая цитата, сноска — она; M2 — нарушения
// состояния раздела (битая ссылка на чужой странице) не зовут ремонт и не решают исход,
// они называются в причине. Плюс доработка S4c (ревью d857da6c): настройки владельца (общий
// выключатель, выключенные классы) читаются в бою и решают «само / Входящие»; битый
// settings.json — умолчания, не падение разбора. Плюс WN-3 (дыра WC-2): отказ
// «нечего добавить» / пустой план в разделе без страниц знаний — ровно один повтор
// прохода B с прямой причиной; второй отказ модели — прежний nothing_new; сбой самого
// повтора (упал или дал пустой ответ) — rejected с причиной сбоя, а не nothing_new;
// в непустом разделе повтор не зовётся.
public class WikiIngestTests : IDisposable
{
    private const string User = "u1";
    private const string Section = "projects/p1";
    private const string CardTitle = "Карточка чата";
    private const string CardPath = "Проекты/p1/Источники/Карточка-чата.md";
    private const string PageTitle = "Сущность";
    private const string PagePath = "Проекты/p1/Сущность.md";

    // Текст источника: по нему QuoteMatcher подтверждает цитату (мера 1).
    private const string SourceText =
        "Решение: перенести сборку на Linux. Прежний план был остаться на Windows. Контенер собран на второй машине.";

    // Утверждение нетривиальное (доработка ревью S6b-3, M1): text — пересказ (не подстрока
    // источника), quote — дословная выдержка. Промпт просит ровно этого
    // (WikiKeeperPrompts.cs:126); вырожденная фикстура text == quote маскировала то,
    // что пересказ до применения не доходит.
    private const string ClaimText = "Сборку решено перенести на Linux";
    private const string ClaimQuote = "Решение: перенести сборку на Linux";

    // Ответы модели в формате синтеза (WikiSynthJson): утверждение своими словами + дословная цитата.
    private static readonly string SynthJson = WikiSynthJson.Append(PageTitle, ClaimText, ClaimQuote);

    // План с нарушением: append на страницу, которой в разделе нет — валидатор её отвергнет.
    private static readonly string BadSynthJson = WikiSynthJson.Append("Несуществующая", ClaimText, ClaimQuote);

    private static readonly string NothingJson = WikiSynthJson.Nothing();

    // Пустой план: operations есть, но операций нет — «модель сказала, что писать нечего,
    // только маркер не поставила» (WN-3, дыра WC-2).
    private static readonly string EmptyPlanJson = WikiSynthJson.Ok();

    // create: цель — несуществующая страница; валидатор её создаёт, операция auto: новой
    // страницы нет ни в анти-петле N7d, ни в правках человека.
    private static readonly string CreateSynthJson = WikiSynthJson.Create("Новая-сущность", ClaimText, ClaimQuote);

    // «Нечего добавить» без причины — второй отказ после ремонта (WN-3).
    private static readonly string NothingShortJson =
        $$"""{"outcome":"{{WikiKeeperPrompts.NothingToAdd}}"}""";

    // Карточка с именем: _index называет страницу её заголовком (# …), а не именем файла —
    // поэтому у заполняющих карточек других разделов заголовки обязаны быть своими.
    private static string CardFileTitled(string title) => $$"""
        ---
        type: source
        origin: session
        ref: session:s1#m1-9
        hash: 0123456789012345678901234567890123456789012345678901234567890123
        captured: 2026-10-29
        aliases: []
        owns: []
        sources: []
        status: active
        ---

        # {{title}}
        """;

    private static readonly string CardFile = CardFileTitled(CardTitle);

    // Страница знаний с именем (для тестов каталога промпта): пустые секции, сводки нет.
    private static string PageTitled(string title) => $$"""
        ---
        type: topic
        aliases: []
        owns: []
        sources: []
        status: active
        ---

        # {{title}}

        ## Сводка
        ## Хронология
        ## Противоречия
        ## История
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

    // Страница с битой ссылкой (для M2): её нарушение — состояние раздела, а не вина плана
    // (WikiPlanValidator.cs:60-64): план её не создал и починить не может.
    private static readonly string BrokenLinkPage = $$"""
        ---
        type: topic
        aliases: []
        owns: []
        sources: []
        status: active
        ---

        # Битая-страница

        ## Сводка
        Запись с битой ссылкой [[Несуществующая-страница]]

        ## Хронология

        ## Противоречия

        ## История
        """;

    private readonly string _dir;
    private readonly IConfiguration _config;
    private readonly NotesService _notes;
    private readonly WikiKeeper _keeper;
    private readonly WikiApplyService _apply;

    public WikiIngestTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "wiki_ingest_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
        _config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?> { ["DataPath"] = Path.Combine(_dir, "projects.json") })
            .Build();
        var users = new UserStore(_config, new FakeHostEnvironment(), NullLogger<UserStore>.Instance);
        var projects = new ProjectManager(_config, users, new AppSettingsService(_config));
        _notes = new NotesService(projects, _config, NullLogger<NotesService>.Instance, null, flags: new WikiFlagOn());
        _keeper = new WikiKeeper(_notes, _config);
        _apply = new WikiApplyService(_notes, _keeper, new NoSpheres(), _config);
        _keeper.EnsureInitializedAsync(User).GetAwaiter().GetResult();
        // Базовое состояние раздела назначения: карточка источника (цель сносок) и
        // страница знаний, которую план пополняет. Тот же проверенный shape, что в WikiApplyTests.
        Write(User, Section, CardPath, CardFile);
        Write(User, Section, PagePath, PageBase);
    }

    public void Dispose()
    {
        if (Directory.Exists(_dir)) Directory.Delete(_dir, recursive: true);
    }

    private string Root => WikiPaths.Root(_dir, User);

    private void Write(string owner, string sectionKey, string pageKey, string content)
    {
        var r = _keeper.WritePageAsync(owner, sectionKey, pageKey, content).GetAwaiter().GetResult();
        r.Status.Should().Be(WikiOpStatus.Applied, r.Reason);
    }

    private static WikiIngestService.Request Req(
        string home = "projects/p1", string? target = null,
        string ref_ = "session:s1#m1-9", string card = CardPath) =>
        new("session", ref_, card, SourceText, home, target);

    private WikiIngestService Sut(FakeLlm llm,
        Func<string, string, CancellationToken, Task<WikiJudgeSweep.JudgeSweepResult>>? judge = null) =>
        new(llm, new NoSpheres(), _apply, _config, null, judge);

    private IReadOnlyList<WikiPackage> PackagesOnDisk() => WikiPackageStore.List(Root).Packages;

    private static string Sha256Of(string path) =>
        Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(path))).ToLowerInvariant();

    // ── c1: в промпт прохода B — _index только раздела назначения и цепочки вверх ──

    [Fact]
    public async Task C1_ПромптСинтеза_видитТолькоРазделНазначенияИВерх()
    {
        // Соседний проект и личное: их страницы и карточки есть на диске, их _index
        // перегенерирован (тест зовёт сам) — в промпт они не попадают (ADR-036, решение 3).
        // «Общее» — вверх по цепочке: его страница знаний в промпте обязан быть. Карточка
        // источника — нет ни своего, ни верхнего раздела: карточки в каталог промпта не
        // входят (Q1-S2) — они цель сносок, а не страницы знаний.
        Write(User, "projects/q1", "Проекты/q1/Источники/Соседняя-карточка.md", CardFileTitled("Соседняя-карточка"));
        Write(User, "projects/q1", "Проекты/q1/Соседняя-страница.md", PageTitled("Соседняя-страница"));
        Write(User, "personal", "Личное/Источники/Личная-карточка.md", CardFileTitled("Личная-карточка"));
        Write(User, "common", "Общее/Источники/Общая-карточка.md", CardFileTitled("Общая-карточка"));
        Write(User, "common", "Общее/Общая-страница.md", PageTitled("Общая-страница"));
        WikiProjections.RegenerateSection(Root, "projects/q1");
        WikiProjections.RegenerateSection(Root, "personal");

        var llm = new FakeLlm(synth: NothingJson);
        var res = await Sut(llm).IngestAsync(User, Req());

        res.Outcome.Should().Be(WikiIngestService.OutcomeNothingNew);
        var promptS = llm.PromptOf("S");
        promptS.Should().Contain(PageTitle, "каталог раздела назначения — в промпте");
        promptS.Should().Contain("Общая-страница", "цепочка вверх (common) — её страница знаний в промпте");
        promptS.Should().NotContain("Общая-карточка", "карточки source в каталог промпта не входят (Q1-S2)");
        promptS.Should().NotContain("Соседняя-", "соседний проект — ни его карточка, ни его страница вне промпта");
        promptS.Should().NotContain("Личная-", "каталог личного раздела — вне промпта");
    }

    // ── c2: «нечего добавить» — пакет не создан, исход nothing_new, ровно два вызова ──

    [Fact]
    public async Task C2_НечегоДобавить_БезПакета_ОдинВызовМодели()
    {
        var llm = new FakeLlm(synth: NothingJson);
        var res = await Sut(llm).IngestAsync(User, Req());

        res.Outcome.Should().Be(WikiIngestService.OutcomeNothingNew);
        res.Reason.Should().Be("не о чём писать", "причина модели доходит до вызывающего");
        llm.Calls.Should().HaveCount(1, "один проход синтеза — и ничего больше");
        PackagesOnDisk().Should().BeEmpty("пакет при штатном исходе не создаётся");
    }

    // ── WN-3 (дыра WC-2): отказ в разделе без страниц знаний — один повтор с причиной ──
    // Проход B вернул «нечего добавить» / пустой план, а в разделе назначения нет ни
    // одной страницы знаний и модель не видела ни одной цели: это не решение «уже
    // написано», а невидение цели. Ровно один повторный вызов B с прямой причиной;
    // второй отказ — прежний nothing_new. В непустом разделе штатный nothing_new
    // не тронут (ср. C2 выше).

    // Раздел без страниц знаний: отдельный проект того же владельца — только карточка
    // источника (она не страница знаний). Цепочка вверх («Общее») пуста: модель не
    // видит ни одной цели.
    private const string EmptySection = "projects/p2";
    private const string EmptyCardPath = "Проекты/p2/Источники/Карточка-чата.md";

    [Fact]
    public async Task WN3_ПустойРаздел_ПустойПлан_ОдинПовторСПрямойПричиной_CreateПрименён()
    {
        // c1: A + B (пустой план) + повтор; третий промпт содержит прямую причину;
        // итоговый план с create применяется (страница на диске).
        Write(User, EmptySection, EmptyCardPath, CardFile);
        var llm = new FakeLlm(synth: EmptyPlanJson, emptySection: CreateSynthJson);

        var res = await Sut(llm).IngestAsync(User, Req(home: EmptySection, card: EmptyCardPath));

        res.Outcome.Should().Be(WikiIngestService.OutcomeApplied, res.Reason);
        llm.Calls.Should().HaveCount(2, "синтез и повтор — и ничего больше");
        llm.PromptOf("E").Should().Contain("в разделе нет страниц знаний",
            "причина повтора прямая и доезжает до промпта");
        var page = File.ReadAllText(Path.Combine(Root, "pages/Проекты/p2/Новая-сущность.md"));
        page.Should().Contain(ClaimText, "итоговый план содержит create: страница создана и применена");
    }

    [Fact]
    public async Task WN3_ПустойРаздел_ПовторТожеОтказал_ПрежнийИсход_БезИсключения()
    {
        // c2: второй отказ — прежний nothing_new с прежней причиной, цикла нет,
        // пакета нет, исключения наружу нет.
        Write(User, EmptySection, EmptyCardPath, CardFile);
        var llm = new FakeLlm(synth: NothingJson, emptySection: NothingShortJson);

        var res = await Sut(llm).IngestAsync(User, Req(home: EmptySection, card: EmptyCardPath));

        res.Outcome.Should().Be(WikiIngestService.OutcomeNothingNew);
        res.Reason.Should().Be("не о чём писать", "прежний исход: причина первого отказа модели");
        llm.Calls.Should().HaveCount(2, "синтез и повтор — больше никого");
        PackagesOnDisk().Should().BeEmpty();
    }

    [Fact]
    public async Task WN3_ПустойРаздел_ПовторУпал_ОтказСПричинойСбояANeNothingNew()
    {
        // Доработка ревью WN-3 (major): сбой повторного вызова — не отказ модели (её не
        // звали ни разу), поэтому исход — rejected с причиной сбоя (тот же инвариант WN-4),
        // а не nothing_new с причиной ПЕРВОГО отказа: иначе «движок занят» читается ночным
        // путём как «нечего добавить», lastOkTo двигается и окно чата теряется при
        // completed ночи.
        Write(User, EmptySection, EmptyCardPath, CardFile);
        var llm = new FakeLlm(synth: NothingJson, emptySection: CreateSynthJson)
        {
            Throw = pass => pass == "E"
                ? new LocalEngineSlotRefusalException("local-qwen", LocalTurnRefusal.QueueFull, 4, 4)
                : null,
        };

        var res = await Sut(llm).IngestAsync(User, Req(home: EmptySection, card: EmptyCardPath));

        res.Outcome.Should().Be(WikiIngestService.OutcomeRejected, "сбой вызова — отказ разбора, не штатный исход");
        res.Reason.Should().Contain("занят").And.Contain("слота не дождались")
            .And.NotContain("не о чём писать", "причина первого отказа не подменяет причину сбоя");
        llm.Calls.Should().HaveCount(2, "синтез и повтор — ремонта после сбоя вызова нет");
        PackagesOnDisk().Should().BeEmpty();
    }

    [Fact]
    public async Task WN3_ПустойРаздел_ПовторДалПустойОтвет_ОтказСПричинойСбоя()
    {
        // Тот же инвариант на другом сбое повтора: модель вернула пустой ответ — это тоже
        // сбой вызова (CallModelAsync называет его отдельно), а не решение «нечего
        // добавить»: исход rejected с этой причиной, не nothing_new.
        Write(User, EmptySection, EmptyCardPath, CardFile);
        var llm = new FakeLlm(synth: NothingJson, emptySection: "");

        var res = await Sut(llm).IngestAsync(User, Req(home: EmptySection, card: EmptyCardPath));

        res.Outcome.Should().Be(WikiIngestService.OutcomeRejected, res.Reason);
        res.Reason.Should().Contain("пустой ответ").And.NotContain("не о чём писать");
        llm.Calls.Should().HaveCount(2, "синтез и повтор — дальше отказа вызова не идут");
        PackagesOnDisk().Should().BeEmpty();
    }

    [Fact]
    public async Task WN3_РазделНеПустой_ОтказB_БезПовтора_ДваВызова()
    {
        // c3: страница знаний есть и она видна модели как кандидат (её заголовок
        // встречается в тексте утверждения) — её отказ есть решение, повтора нет.
        Write(User, Section, "Проекты/p1/Linux.md", """
            ---
            type: topic
            aliases: []
            owns: []
            sources: []
            status: active
            ---

            # Linux

            ## Сводка
            Что-то про сборку [^s1]

            ## Хронология

            ## Противоречия

            ## История

            [^s1]: [[Карточка чата]] — «Контенер собран на второй машине»
            """);
        var llm = new FakeLlm(synth: NothingJson);

        var res = await Sut(llm).IngestAsync(User, Req());

        res.Outcome.Should().Be(WikiIngestService.OutcomeNothingNew);
        llm.Calls.Should().HaveCount(1, "модель видела цель: её отказ — решение, не дыра WC-2");
        PackagesOnDisk().Should().BeEmpty();
    }

    // ── c3: план с нарушениями — ровно один ремонт, после него весь пакет в «Входящих» ──

    [Fact]
    public async Task C3_ПланСНарушениями_ОдинРемонт_ИВесьПакетВходящие()
    {
        var pageHashBefore = Sha256Of(Path.Combine(Root, "pages/" + PagePath));

        var llm = new FakeLlm(synth: BadSynthJson, repair: SynthJson);
        var res = await Sut(llm).IngestAsync(User, Req());

        llm.Calls.Where(c => c.Pass == "S").Should().HaveCount(1);
        llm.Calls.Where(c => c.Pass == "R").Should().HaveCount(1, "ремонт — ровно одна попытка");
        res.Outcome.Should().Be(WikiIngestService.OutcomeAwaitingHuman);

        var packages = PackagesOnDisk();
        packages.Should().HaveCount(1);
        var pkg = packages[0];
        pkg.Status.Should().Be(WikiPackage.StatusProposed);
        pkg.Operations.Should().NotBeEmpty();
        pkg.Operations.Should().OnlyContain(o => o.Decision == WikiPackage.DecisionInbox,
            "пакет после ремонта модели — весь решает человек");

        Sha256Of(Path.Combine(Root, "pages/" + PagePath)).Should().Be(pageHashBefore,
            "на диске страниц не тронуто: спорное применяет только человек");
    }

    // ── c4: дом personal — отказ до единого вызова модели ──

    [Fact]
    public async Task C4_ЛичныйДом_ОтказБезВызоваМодели()
    {
        var llm = new FakeLlm(synth: SynthJson);
        var res = await Sut(llm).IngestAsync(User, Req(home: "personal"));

        res.Outcome.Should().Be(WikiIngestService.OutcomeRejected);
        res.Reason.Should().Be("личный раздел — с Ф2");
        llm.Calls.Should().BeEmpty("отказ раздела — до обращения к модели");
        PackagesOnDisk().Should().BeEmpty();
    }

    // ── c5: корректный план — auto применён (страница на диске), usage в пакете ──

    [Fact]
    public async Task C5_КорректныйПлан_AutoПрименён_UsageВПакете()
    {
        var llm = new FakeLlm(synth: SynthJson);
        var res = await Sut(llm).IngestAsync(User, Req());

        res.Outcome.Should().Be(WikiIngestService.OutcomeApplied, res.Reason);
        res.PackageId.Should().NotBeNullOrEmpty();

        var page = File.ReadAllText(Path.Combine(Root, "pages/" + PagePath));
        page.Should().Contain(ClaimText, "строка append'а — утверждение своими словами").And.Contain(ClaimQuote, "сноска — дословная цитата");

        var read = WikiPackageStore.TryRead(Root, res.PackageId!);
        read.State.Should().Be(WikiPackageFileState.Valid);
        read.Package!.Status.Should().Be(WikiPackage.StatusApplied);
        // usage разбора (один вызов: 10 вход / 5 выход) — в каждой операции пакета.
        read.Package.Operations.Should().NotBeEmpty();
        read.Package.Operations.Should().OnlyContain(o =>
            o.InputTokens == 10 && o.OutputTokens == 5);
    }

    // ── N7d: анти-петля — откат человека за 7 дней запрещает автоприменение ──

    private void LogLine(string ts, string op, string actor, params string[] pages)
    {
        var path = Path.Combine(Root, "keeper", "log.jsonl");
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        var arr = string.Join(",", pages.Select(p => "\"" + p + "\""));
        File.AppendAllText(path,
            $$"""{"ts":"{{ts}}","op":"{{op}}","section":"{{Section}}","pages":[{{arr}}],"actor":"{{actor}}"}""" + "\n");
    }

    private static string DaysAgo(int days) => DateTimeOffset.UtcNow.AddDays(-days).ToString("O");

    [Theory]
    [InlineData("revert")]
    [InlineData("retract")]
    public async Task N7d_ОткатЧеловекаВчера_ПакетВоВходящие_СПричинойИСтраницаНеТронута(string op)
    {
        LogLine(DaysAgo(1), op, "user", PagePath);
        var hashBefore = Sha256Of(Path.Combine(Root, "pages/" + PagePath));

        var res = await Sut(new FakeLlm(synth: SynthJson)).IngestAsync(User, Req());

        res.Outcome.Should().Be(WikiIngestService.OutcomeAwaitingHuman, res.Reason);
        Sha256Of(Path.Combine(Root, "pages/" + PagePath)).Should().Be(hashBefore);
        var reasons = PackagesOnDisk().Single().Operations.Select(o => o.Reason).ToList();
        reasons.Should().ContainSingle().Which.Should().Contain("откатили вручную");
    }

    [Fact]
    public async Task N7d_ОткатНеЧеловека_НеБлокирует()
    {
        // Сторож старта пишет строки с другим actor: анти-петлю они не включают.
        LogLine(DaysAgo(1), "revert", "system", PagePath);

        var res = await Sut(new FakeLlm(synth: SynthJson)).IngestAsync(User, Req());

        res.Outcome.Should().Be(WikiIngestService.OutcomeApplied, res.Reason);
    }

    private sealed class ShiftedTime(TimeSpan shift) : TimeProvider
    {
        public override DateTimeOffset GetUtcNow() => DateTimeOffset.UtcNow + shift;
    }

    [Fact]
    public async Task N7d_ПодменённыеЧасы_ТотЖеОткат_ЧерезВосемьДнейАвтоПрименён()
    {
        LogLine(DaysAgo(1), "revert", "user", PagePath);

        var res = await new WikiIngestService(new FakeLlm(synth: SynthJson),
            new NoSpheres(), _apply, _config, new ShiftedTime(TimeSpan.FromDays(7))).IngestAsync(User, Req());

        res.Outcome.Should().Be(WikiIngestService.OutcomeApplied, res.Reason);
    }

    [Fact]
    public async Task N7d_ОткатВосемьДнейНазад_ОкноИстекло_ПрименяетсяСамо()
    {
        LogLine(DaysAgo(8), "revert", "user", PagePath);

        var res = await Sut(new FakeLlm(synth: SynthJson)).IngestAsync(User, Req());

        res.Outcome.Should().Be(WikiIngestService.OutcomeApplied, res.Reason);
    }

    [Fact]
    public async Task N7d_БитаяСтрокаЖурнала_ПропускБезИсключения()
    {
        var path = Path.Combine(Root, "keeper", "log.jsonl");
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.AppendAllText(path, "{обрыв посреди записи\n[1,2]\n");

        var res = await Sut(new FakeLlm(synth: SynthJson)).IngestAsync(User, Req());

        res.Outcome.Should().Be(WikiIngestService.OutcomeApplied, res.Reason);
    }

    [Fact]
    public void N7d_ГраницаОкна_ОткатРовноНаГранице_НеСчитается_ПустойЖурнал_ПустоеМножество()
    {
        WikiJournalReader.ReadRecentHumanReverts(Root, DateTimeOffset.UtcNow.AddDays(-7))
            .Should().BeEmpty("журнала ещё нет");

        var ts = new DateTimeOffset(2026, 10, 25, 12, 0, 0, TimeSpan.Zero);
        LogLine(ts.ToString("O"), "revert", "user", PagePath);

        WikiJournalReader.ReadRecentHumanReverts(Root, ts).Should().BeEmpty("окно полуоткрытое: ts == since — вне");
        WikiJournalReader.ReadRecentHumanReverts(Root, ts.AddMilliseconds(-1))
            .Should().ContainKey(PagePath).WhoseValue.Should().Be(ts);
    }

    // ── J-J4 (точка «б»): заявка со спорными операциями зовёт судью в том же обработчике ──

    private static Func<string, string, CancellationToken, Task<WikiJudgeSweep.JudgeSweepResult>> CountingJudge(
        List<string> roots) =>
        (owner, root, ct) =>
        {
            lock (roots) roots.Add(root);
            return Task.FromResult(new WikiJudgeSweep.JudgeSweepResult(0, 0m, 0, 0, 0, 0, null));
        };

    [Fact]
    public async Task J4_ЗаявкаAwaitingHuman_СудьяВТомЖеОбработчике_РовноОдинПроход()
    {
        // Мутация «убрать вызов (б)» (условие в RunProtectedAsync) → 0 вызовов, красный.
        LogLine(DaysAgo(1), "revert", "user", PagePath); // та же спорность пакета, что у N7d
        var roots = new List<string>();

        var res = await Sut(new FakeLlm(synth: SynthJson), CountingJudge(roots)).IngestAsync(User, Req());

        res.Outcome.Should().Be(WikiIngestService.OutcomeAwaitingHuman, res.Reason);
        res.PackageId.Should().NotBeNullOrEmpty();
        roots.Should().HaveCount(1, "спорное не обязано ждать следующей ночи: судья идёт в этом же прогоне заявки");
        roots[0].Should().Be(Root, "проход судьи работает по своему корню владельца");
    }

    [Fact]
    public async Task J4_ЗаявкаApplied_СудьяНеЗван()
    {
        // Граница условия: исход applied — спорных операций нет, судье не о чём решать.
        var roots = new List<string>();

        var res = await Sut(new FakeLlm(synth: SynthJson), CountingJudge(roots)).IngestAsync(User, Req());

        res.Outcome.Should().Be(WikiIngestService.OutcomeApplied, res.Reason);
        roots.Should().BeEmpty("неприменённого спорного нет — прохода судьи нет");
    }

    [Fact]
    public async Task J4r_НочнаяЗаявкаСоСпорнымОкном_СудьяВТочкеБНеЗван()
    {
        // Доработка финала J-J4 (пункт 1 «до мержа»): окна ночи идут через этот же IngestAsync
        // с местом wiki-nightly, но точка (б) судью для них не пускает: у ночи один полный
        // проход — в конце RunPassAsync (точка (а) WikiNightlyService), его числа и идут в итог
        // ночи. Посреди ночи тот проход выбрасывал свой итог и шёл без ct ночи. Дневная заявка
        // (actionKey null — кнопка и MCP-заявка) зовёт судью здесь же, как прежде: тест выше.
        // Мутация «вернуть судью в точку (б) для ночи» (убрать guard по actionKey) → 1 вызов, красный.
        LogLine(DaysAgo(1), "revert", "user", PagePath);
        var roots = new List<string>();

        // nightly: true — место ночи идёт локальным маршрутом (иначе отказ окна до вызова).
        var res = await Sut(new FakeLlm(synth: SynthJson, nightly: true), CountingJudge(roots))
            .IngestAsync(User, Req(), CancellationToken.None, LocalActionCatalog.WikiNightly);

        res.Outcome.Should().Be(WikiIngestService.OutcomeAwaitingHuman, res.Reason);
        res.PackageId.Should().NotBeNullOrEmpty("окно спорное: пакет всё равно создаётся — он ждёт человека");
        roots.Should().BeEmpty("для ночи точка (б) судью не пускает: её полный проход — в конце ночи");
    }

    [Fact]
    public async Task JudgeB_NotCalledFromNightSlots()
    {
        // W4b: две одновременные заявки ночи (разные разделы — разные очереди раздела, разные
        // названные движки) обе дают «awaiting_human» — и ни одна не зовёт точку (б). У ночи
        // один проход судьи: точка (а) в конце RunPassAsync; её числа и идут в итог.
        // Мутация «убрать && actionKey != LocalActionCatalog.WikiNightly» (WikiIngestService.cs:273)
        // → красный этот тест и J4r_… выше (оба держат тот же инвариант, этот — на параллели).
        const string section2 = "projects/p2";
        const string card2 = "Проекты/p2/Источники/Карточка-чата-2.md";
        const string page2 = "Проекты/p2/Сущность.md";
        // Свой источник и своя страница второго раздела: та же форма, свои ref и своя сноска —
        // иначе обе заявки были бы одним окном (in-flight ключ различает их по ref и пути).
        Write(User, section2, card2, CardFileTitled("Карточка чата 2").Replace("ref: session:s1#m1-9", "ref: session:s2#m1-9"));
        Write(User, section2, page2, PageBase.Replace("[[" + CardTitle + "]]", "[[Карточка чата 2]]"));
        LogLine(DaysAgo(1), "revert", "user", PagePath);
        LogLine(DaysAgo(1), "revert", "user", page2);

        var roots = new List<string>();
        var llm = new FakeLlm(synth: SynthJson, nightly: true);
        llm.PushAnswer("S", SynthJson); // второй заявке — свой ответ синтеза
        var sut = Sut(llm, CountingJudge(roots));

        var t1 = sut.IngestAsync(User, Req(), CancellationToken.None, LocalActionCatalog.WikiNightly, "gemma");
        var t2 = sut.IngestAsync(User, Req(home: section2, card: card2, ref_: "session:s2#m1-9"),
            CancellationToken.None, LocalActionCatalog.WikiNightly, "gpt");
        var res1 = await t1;
        var res2 = await t2;

        res1.Outcome.Should().Be(WikiIngestService.OutcomeAwaitingHuman, res1.Reason);
        res2.Outcome.Should().Be(WikiIngestService.OutcomeAwaitingHuman, res2.Reason);
        res1.PackageId.Should().NotBeNullOrEmpty();
        res2.PackageId.Should().NotBeNullOrEmpty();
        // Оба окна действительно шли на своих движках: это два прохода, а не один прогон.
        llm.EngineCalls.Select(c => c.Engine).Distinct().Should().BeEquivalentTo(new[] { "gemma", "gpt" });
        roots.Should().BeEmpty("ни одна заявка ночи не зовёт точку (б): судья ночи — одна, в конце прохода");
    }

    // ── B4a: правка человека (ADR-038) — отдельный читатель, не откат ───────────────

    [Fact]
    public void ReadLastHumanEdits_БерётПоследнююПравкуЧеловека_BezОкна_ИгнорируетАвтоматикуИОткаты()
    {
        var t1 = new DateTimeOffset(2026, 1, 5, 9, 0, 0, TimeSpan.Zero);
        var t2 = t1.AddDays(300); // «без окна»: правка почти годичной давности всё равно видна
        LogLine(t1.ToString("O"), "edit", "user", PagePath);
        LogLine(t2.ToString("O"), "restore", "user", PagePath);
        LogLine(t2.AddDays(1).ToString("O"), "edit", "keeper", PagePath);   // автоматика — не человек
        LogLine(t2.AddDays(2).ToString("O"), "revert", "user", PagePath);   // откат — механизм N7d
        LogLine(t2.AddDays(3).ToString("O"), "adopt", "user", PagePath);    // «Принять как есть» — не правка
        LogLine(t1.ToString("O"), "edit", "user", "Проекты/p1/Другая.md");

        var edits = WikiJournalReader.ReadLastHumanEdits(Root);

        edits[PagePath].Should().Be(t2, "последняя правка человека — restore, позже неё только не-правки");
        edits["Проекты/p1/Другая.md"].Should().Be(t1);
        WikiJournalReader.ReadRecentHumanReverts(Root, t1).Should().ContainKey(PagePath, "откат читает прежний читатель");
    }

    [Fact]
    public void ReadLastHumanEdits_НетЖурналаИБитыеСтроки_ПустоБезИсключения()
    {
        WikiJournalReader.ReadLastHumanEdits(Root).Should().BeEmpty("журнала ещё нет");

        var path = Path.Combine(Root, "keeper", "log.jsonl");
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.AppendAllText(path, "{обрыв\n[1,2]\n");

        WikiJournalReader.ReadLastHumanEdits(Root).Should().BeEmpty();
    }

    // ── M1: утверждение своими словами и цитата доходят до пакета и страницы ──
    // Синтез (ADR-039, реш. 2): в пакет идёт Text = Claim (пересказ), доказательство — Quotes;
    // строка страницы — утверждение, сноска — дословная цитата. Подмены Text цитатой нет.

    [Fact]
    public async Task M1_УтверждениеИЦитата_АвтоПрименён_ТекстЭтоClaim_СноскаСЦитатой()
    {
        var llm = new FakeLlm(synth: SynthJson);
        var res = await Sut(llm).IngestAsync(User, Req());

        res.Outcome.Should().Be(WikiIngestService.OutcomeApplied, res.Reason);

        var read = WikiPackageStore.TryRead(Root, res.PackageId!);
        read.State.Should().Be(WikiPackageFileState.Valid);
        read.Package!.Operations.Should().NotBeEmpty();
        read.Package.Operations.Should().OnlyContain(o => o.Text == ClaimText && o.Claim == ClaimText,
            "в пакет идёт утверждение, а не цитата");
        read.Package.Operations.Should().OnlyContain(o => o.Quotes != null && o.Quotes.Count == 1 && o.Quotes[0] == ClaimQuote);

        var page = File.ReadAllText(Path.Combine(Root, "pages/" + PagePath));
        page.Should().Contain(ClaimText, "строка утверждения — своими словами");
        page.Should().Contain("[^s2]: [[" + CardTitle + "]] — «" + ClaimQuote + "»",
            "сноска принятого утверждения — дословная цитата");
    }

    // ── M2 (доработка ревью S6b-3): нарушения состояния раздела — не вина плана ──
    // Битая ссылка на чужой странице — Violations (WikiPlanValidator.cs:60-64): ремонт из-за
    // них не вызывают (модель состояние раздела не чинит), решение по ним не принимают;
    // они называются в причине исхода отдельно.

    [Fact]
    public async Task M2_БитаяСсылкаВРазделе_БезРемонта_ДоПакета_НарушениеВПричине()
    {
        Write(User, Section, "Проекты/p1/Битая-страница.md", BrokenLinkPage);

        var llm = new FakeLlm(synth: SynthJson);
        var res = await Sut(llm).IngestAsync(User, Req());

        llm.Calls.Should().HaveCount(1, "состояние раздела — не вина плана: ремонта нет");
        llm.Calls.Should().NotContain(c => c.Pass == "R", "ремонт из-за Violations не вызывают");
        PackagesOnDisk().Should().HaveCount(1, "разбор дошёл до пакета: нарушения плана не решили его");
        res.Reason.Should().Contain("в разделе есть нарушения:",
            "нарушения состояния раздела доходят до вызывающего отдельной частью причины");
        res.Reason.Should().Contain("[[Несуществующая-страница]]", "названо конкретное нарушение");
    }

    // ── гонка: две заявки одного источника — один прогон, один пакет ──

    [Fact]
    public async Task Гонка_ДвеЗаявкиОдногоИсточника_ОдинПрогон()
    {
        var llm = new FakeLlm(synth: SynthJson);
        var sut = Sut(llm);
        var req = Req();

        var t1 = sut.IngestAsync(User, req);
        var t2 = sut.IngestAsync(User, req);
        var results = await Task.WhenAll(t1, t2);

        // Мутация «снять присоединение к незавершённой заявке»: вторая проходит свой цикл —
        // четыре вызова модели и (до дедупа по свежей странице) вторая постановка пакета.
        llm.Calls.Should().HaveCount(1, "одна заявка — один прогон; вторая получает её результат");
        results.Should().OnlyContain(r => r.Outcome == WikiIngestService.OutcomeApplied);
        results[0].PackageId.Should().Be(results[1].PackageId);
        PackagesOnDisk().Should().HaveCount(1, "двух пакетов на один источник нет");
    }

    // ── недоверенный ответ модели: нечитаемый JSON — отказ с причиной, не исключение ──

    [Fact]
    public async Task ОтветМоделиНеJSON_ОтказСПричиной()
    {
        var llm = new FakeLlm(synth: "модель ответила прозой вместо JSON");
        var res = await Sut(llm).IngestAsync(User, Req());

        res.Outcome.Should().Be(WikiIngestService.OutcomeRejected);
        res.Reason.Should().Contain("ответ модели не разобран");
        llm.Calls.Should().HaveCount(1, "после отказа разбора ответа дальше не идут");
        PackagesOnDisk().Should().BeEmpty();
    }

    // ── доработка S4c (ревью d857da6c): настройки владельца доходят до боевой политики ──
    // Мера 7 (ADR-035 §12г): «выключенный класс идёт во Входящие», «общий выключатель выключен
    // — всё идёт во Входящие». Боевой ApplyContext (WikiIngestService.cs) знал только дом
    // источника: settings.json в бою не читался, и обе настройки ничего не меняли.

    [Fact]
    public async Task S4c_КлассВыключенВНастройках_ОперацияВОходящих_СПричиной()
    {
        var pageHashBefore = Sha256Of(Path.Combine(Root, "pages/" + PagePath));
        // Та же запись, что делает ручка настроек: реальный settings.json на диске.
        WikiSettingsStore.Mutate(_dir, User, s => s with
        {
            Classes = [new WikiSettingsStore.ClassState(
                WikiPackage.ClassKey("session", WikiPackage.OpAppend), true,
                "класс выключен человеком", DateTimeOffset.UtcNow, null)],
        });

        var llm = new FakeLlm(synth: SynthJson);
        var res = await Sut(llm).IngestAsync(User, Req());

        res.Outcome.Should().Be(WikiIngestService.OutcomeAwaitingHuman, res.Reason);
        llm.Calls.Should().HaveCount(1, "выключенный класс — не вина плана: ремонта модели нет");

        var read = WikiPackageStore.TryRead(Root, res.PackageId!);
        read.State.Should().Be(WikiPackageFileState.Valid);
        read.Package!.Status.Should().Be(WikiPackage.StatusProposed, "пакет со спорными операциями не принимается сам");
        read.Package!.Operations.Should().NotBeEmpty();
        read.Package!.Operations.Should().OnlyContain(o => o.Decision == WikiPackage.DecisionInbox);
        read.Package!.Operations.Should().Contain(o => o.Class == "session×append", "класс операции — пары источника × операции");
        foreach (var op in read.Package!.Operations)
            op.Reason.Should().Contain("выключен", "Входящие приходят с объяснением");

        Sha256Of(Path.Combine(Root, "pages/" + PagePath)).Should().Be(pageHashBefore,
            "на диске страниц не тронуто: выключенный класс применяет только человек");
    }

    [Fact]
    public async Task S4c_ОбщийВыключательВыключен_ВесьПакетВОходящих()
    {
        var pageHashBefore = Sha256Of(Path.Combine(Root, "pages/" + PagePath));
        WikiSettingsStore.Mutate(_dir, User, s => s with { AutoApplyEnabled = false });

        var llm = new FakeLlm(synth: SynthJson);
        var res = await Sut(llm).IngestAsync(User, Req());

        res.Outcome.Should().Be(WikiIngestService.OutcomeAwaitingHuman, res.Reason);
        var read = WikiPackageStore.TryRead(Root, res.PackageId!);
        read.Package!.Status.Should().Be(WikiPackage.StatusProposed);
        read.Package!.Operations.Should().NotBeEmpty();
        read.Package!.Operations.Should().OnlyContain(o => o.Decision == WikiPackage.DecisionInbox,
            "общий выключатель выключен — каждая правка идёт через «Входящие»");
        foreach (var op in read.Package!.Operations)
            op.Reason.Should().Contain("Применять без ревью", "причина — общий выключатель");

        Sha256Of(Path.Combine(Root, "pages/" + PagePath)).Should().Be(pageHashBefore);
    }

    [Fact]
    public async Task S4c_БитыйSettingsJson_Умолчания_АвтоРаботает()
    {
        // Файл настроек испорчен руками: стор даёт умолчания («Применять без ревью» включён,
        // выключенных классов нет) и не бросает наружу — разбор не роняется на битом файле.
        var settingsPath = Path.Combine(Root, "keeper", "settings.json");
        Directory.CreateDirectory(Path.GetDirectoryName(settingsPath)!);
        File.WriteAllText(settingsPath, "{ это не json");

        var llm = new FakeLlm(synth: SynthJson);
        var res = await Sut(llm).IngestAsync(User, Req());

        res.Outcome.Should().Be(WikiIngestService.OutcomeApplied, res.Reason);
        var page = File.ReadAllText(Path.Combine(Root, "pages/" + PagePath));
        page.Should().Contain(ClaimText, "при умолчаниях неспорное применяется само, как раньше");
    }

    // ── W3-1: авто-путь без исключения, «applying» не висит ────────────────────────────
    // Сбой вне контракта ApplyResult на авто-пути (исключение из WithSectionsLockedAsync
    // или Root — единственные места вне собственных обхватов сервиса) — результат-отказ с
    // причиной и кодом, тот же, что у пути решения человека (AfterDecision/CrashedApply).

    [Fact]
    public async Task АвтоПуть_ИсключениеИзApply_ПакетНеВApplying_БезИсключенияНаружу()
    {
        // Сбой здесь — формат владельца: Root бросает ArgumentException до заявки, тот же
        // случай, что ИсключениеИзПрименения в контролере. Исход — отказ с причиной и кодом,
        // а не исключение вызывающему; пакет не двинут в «applying» (сбой до заявки его не
        // открывает). Мутация «снять try/catch» в ApplyAutoAsync: тест падает с исключением,
        // а не с исходом.
        var id = PackageOnDisk(WikiPackage.StatusAccepted);
        var card = WikiPackageStore.TryRead(Root, id).Package!;

        var res = await Sut(new FakeLlm(synth: SynthJson)).ApplyAutoAsync(
            "..", Root, card, new WikiApplyService.ApplyContext(CardTitle, SourceText));

        res.Outcome.Should().Be(WikiIngestService.OutcomeRejected);
        res.Reason.Should().Contain("внутренний сбой применения")
            .And.Contain(WikiApplyService.CodeInternal, "отказ называет код");
        var after = WikiPackageStore.TryRead(Root, id);
        after.State.Should().Be(WikiPackageFileState.Valid);
        after.Package!.Status.Should().NotBe(WikiPackage.StatusApplying,
            "сбой до заявки не открывает «applying»");
    }

    [Fact]
    public void СбойПослеЗаявкиНаАвтоПути_ПакетЗакрытApplyFailed_АНеЗависаетВApplying()
    {
        // Тот же приём, что СбойПослеЗаявки в контролере: файловый сбой ПОСЛЕ заявки
        // детерминированно в живой поток не поставить, поэтому закрытие «applying»
        // проверяется на диске с нужным статусом (W3-1). Мутация «не закрывать переходом»
        // (убрать Transition в CrashedApply): статус на диске краснеет — пакет остался бы
        // в «applying» до сторожа старта.
        var id = PackageOnDisk(WikiPackage.StatusApplying);

        var reason = WikiIngestService.CrashedApply(Root, id, new IOException("диск отказал"));

        reason.Should().Contain("внутренний сбой применения").And.Contain(WikiApplyService.CodeInternal);
        var after = WikiPackageStore.TryRead(Root, id);
        after.State.Should().Be(WikiPackageFileState.Valid);
        after.Package!.Status.Should().Be(WikiPackage.StatusApplyFailed);
        after.Package.StatusReason.Should().Contain("внутренний сбой применения",
            "причина сбоя читается в карточке пакета");
    }

    // Пакет в своём корне, доведён до статуса разрешёнными переходами стора: форма отказа
    // авто-пути проверяется на диске с настоящим статусом пакета (W3-1).
    private string PackageOnDisk(string status)
    {
        var pkg = new WikiPackage
        {
            Id = WikiPackageStore.NewId(),
            Section = Section,
            Sources = [new WikiPackage.SourceRef("session", "session:s1#m1-9")],
            Operations = [new WikiPackage.Operation
            {
                Op = WikiPackage.OpAppend,
                Page = PagePath,
                Text = ClaimQuote,
                Target = "прежнее утверждение",
                Class = WikiPackage.ClassKey("session", WikiPackage.OpAppend),
                Decision = WikiPackage.DecisionAuto,
                BaseHashes = new Dictionary<string, string>
                    { [PagePath] = Sha256Of(Path.Combine(Root, "pages/" + PagePath)) },
            }],
            Status = WikiPackage.StatusChecking,
        };
        WikiPackageStore.Create(Root, pkg).Ok.Should().BeTrue();
        var steps = status == WikiPackage.StatusAccepted
            ? new[] { WikiPackage.StatusProposed, WikiPackage.StatusAccepted }
            : new[] { WikiPackage.StatusProposed, WikiPackage.StatusApplying };
        foreach (var step in steps)
            WikiPackageStore.Transition(Root, pkg.Id, step).Ok.Should().BeTrue($"{status}: {step}");
        return pkg.Id;
    }

    // ── WC-4c: ночной разбор несёт фактический вход локали ──

    [Fact]
    public async Task НочнойРазбор_InputTokensРавенВходуЛокали()
    {
        // Мутация «не класть Usage в аккумулятор в ночной ветке CallModelAsync» → 0 (красный).
        // До этого шага ночная ветка звала строковый RunLocalOrChosenAsync: метрик не было вовсе.
        var llm = new FakeLlm(synth: NothingJson, nightly: true);

        var res = await Sut(llm).IngestAsync(User, Req(), actionKey: LocalActionCatalog.WikiNightly);

        res.Outcome.Should().Be(WikiIngestService.OutcomeNothingNew, res.Reason);
        res.InputTokens.Should().Be(1_000, "полный вход того же ответа локали, что и её текст");
        llm.Calls.Should().ContainSingle(c => c.ActionKey == LocalActionCatalog.WikiNightly,
            "ночная заявка идёт со своим местом, не с wiki-ingest");
    }

    // ── J-O1 (дефект 2e13d45c): мёртвый локальный маршрут назван честно ──

    [Fact]
    public async Task НочнойРазбор_ЛокальныйМаршрутМёртв_ПричинаЛокальнаяМодельНедоступна_ANePustoyOtvet()
    {
        // Ночь 12.11: 3 прохода × 41 отказ при 0 токенов с ложной причиной «модель дала пустой
        // ответ» — её давал null без исключения, который ниже читался пустым ответом модели.
        // Мутации: «убрать ветку viaLocal is null» (text=null → строка «пустой ответ») или
        // «вернуть прежнюю формулировку» → NotContain краснеет; «считать это успешным ответом» →
        // Outcome краснеет.
        var llm = new FakeLlm(synth: NothingJson, nightly: true) { LocalDown = true };

        var res = await Sut(llm).IngestAsync(User, Req(), actionKey: LocalActionCatalog.WikiNightly);

        res.Outcome.Should().Be(WikiIngestService.OutcomeRejected);
        res.Reason.Should().Contain(WikiIngestService.ReasonLocalUnavailable, "причина маршрута, а не ответ модели");
        res.Reason.Should().NotContain("пустой ответ", "модель не зввалась ни разу — «пустой ответ» лжёт");
        res.Reason.Should().NotContain("qwen", "имени движка в причине нет: их может быть несколько (J-W2)");
        res.InputTokens.Should().Be(0, "ответа не было — понесённого расхода нет");
        llm.Calls.Should().ContainSingle(c => c.ActionKey == LocalActionCatalog.WikiNightly,
            "отказ не повторяет вызов и не зовёт облако");
    }

    // ── W3 (И3 путь 2): названный исполнитель — единственный путь к модели ──────────────

    [Fact]
    public async Task W3_ИсполнительНазван_ТриПроходаТолькоНаНём_НиОдногоВходаМаршрута()
    {
        // Путь 2: CallModelAsync с engine зовёт только RunOnLocalEngineDetailedAsync — ни
        // выбора исполнителя маршрутом (RunLocalOrChosenDetailedAsync), ни облачной цепочки
        // (RunDetailedAsync). Все три прохода собраны в одном разборе: синтез (пустой план в
        // пустом разделе) → повтор WN-3 (план с нарушением) → ремонт.
        // Мутация «в CallModelAsync игнорировать engine» (не брать ветку): путь 1 даёт три
        // LocalOrChosen и ноль EngineCalls → краснеют и EngineCalls, и LocalOrChosenCalls.
        Write(User, EmptySection, EmptyCardPath, CardFile);
        var llm = new FakeLlm(synth: EmptyPlanJson, emptySection: BadSynthJson, repair: CreateSynthJson,
            nightly: true);

        var res = await Sut(llm).IngestAsync(User, Req(home: EmptySection, card: EmptyCardPath),
            actionKey: LocalActionCatalog.WikiNightly, engine: "gemma");

        res.Outcome.Should().Be(WikiIngestService.OutcomeAwaitingHuman, res.Reason);
        // Equal(params string[]) не принимает because: пояснение стало бы элементом
        // ожидаемого списка (первый прогон это и показал).
        llm.EngineCalls.Select(c => c.Pass).Should().Equal(new[] { "S", "E", "R" });
        llm.EngineCalls.Should().OnlyContain(c => c.Engine == "gemma",
            "исполнитель — названный аргументом, а не выбранный маршрутом места");
        llm.EngineCalls.Should().OnlyContain(c => c.ActionKey == LocalActionCatalog.WikiNightly,
            "место вызова — место заявки");
        llm.LocalOrChosenCalls.Should().Be(0, "пути с выбором исполнителя маршрутом здесь нет");
        llm.CloudCalls.Should().Be(0, "И3: окно с исполнителем не уходит в облако");
        res.InputTokens.Should().Be(3_000, "расход того же ответа движка, что и его текст (WC-4c)");
    }

    [Fact]
    public async Task W3_ИсполнительНеОтветил_ОтказСПричинойМаршрута_ANePustoyOtvetModeli()
    {
        // null от RunOnLocalEngineDetailedAsync — движок неизвестен/выключен/не готов/не ответил,
        // и всё это без исключения. Причина — та же формулировка маршрута, что у мёртвой локали
        // (дефект 2e13d45c): по ней и по InputTokens == 0 ночь отличает отказ движка от отказа
        // плана (IsLocalDownRejection) и выключает исполнителя (W5). Имени движка в причине нет.
        var llm = new FakeLlm(synth: SynthJson, nightly: true) { EngineDown = true };

        var res = await Sut(llm).IngestAsync(User, Req(),
            actionKey: LocalActionCatalog.WikiNightly, engine: "gemma");

        res.Outcome.Should().Be(WikiIngestService.OutcomeRejected);
        res.Reason.Should().Contain("синтез").And.Contain(WikiIngestService.ReasonLocalUnavailable,
            "отказ называет проход и причину маршрута");
        res.Reason.Should().NotContain("пустой ответ", "модель не зввалась — «пустой ответ» лжёт")
            .And.NotContain("gemma", "имени движка в причине нет: их несколько (J-W2)");
        res.InputTokens.Should().Be(0, "ответа не было — понесённого расхода нет");
        llm.EngineCalls.Should().ContainSingle();
        llm.LocalOrChosenCalls.Should().Be(0, "подмены другим исполнителем нет");
        llm.CloudCalls.Should().Be(0, "и в облако отказ не уходит");
        PackagesOnDisk().Should().BeEmpty();
    }

    // ── W5b: пустой engine — отказ окна без вызова модели; порядок «engine до стража noCloud» ──

    [Theory]
    [InlineData("")]
    [InlineData("  ")]
    public async Task W5b_ПустойEngine_ОтказБезВызоваМодели(string engine)
    {
        // Пустая или пробельная строка — не «исполнитель не назван», а названный пустым:
        // прежний признак (Length > 0) отдавал пустую строку маршруту места — модель звалась
        // на другой там, где просили этот движок; пробельная уходила в шов с пустым именем.
        // Ни в какой движок такое имя не резолвится: отказ окна той же причиной маршрута, что
        // мёртвый движок, InputTokens 0, ни одного вызова. Мутация «вернуть
        // engine is { Length: > 0 }» → пустой engine уходит в ночную ветку маршрута →
        // LocalOrChosenCalls 1 → краснеет этот тест.
        var llm = new FakeLlm(synth: SynthJson, nightly: true);

        var res = await Sut(llm).IngestAsync(User, Req(),
            actionKey: LocalActionCatalog.WikiNightly, engine: engine);

        res.Outcome.Should().Be(WikiIngestService.OutcomeRejected);
        res.Reason.Should().Contain("синтез").And.Contain(WikiIngestService.ReasonLocalUnavailable,
            "отказ называет проход и причину маршрута — по ней ночь гасит исполнителя");
        res.Reason.Should().NotContain("пустой ответ", "модель не зввалась — «пустой ответ» лжёт");
        res.InputTokens.Should().Be(0, "модель не звалась — понесённого расхода нет");
        llm.EngineCalls.Should().BeEmpty("пустое имя не резолвится в движок");
        llm.LocalOrChosenCalls.Should().Be(0, "прежний путь с выбором маршрутом — не этот случай");
        llm.CloudCalls.Should().Be(0, "И3: окно с исполнителем не уходит в облако");
        PackagesOnDisk().Should().BeEmpty();
    }

    [Fact]
    public async Task W5b_ИсполнительДоСтражаNoCloud()
    {
        // Порядок веток (И3): страж noCloud (решение 6 ADR-039) гасит ночь без локального
        // маршрута места, но названный исполнитель важнее его — при UsesLocal(WikiNightly)
        // == false и заданном engine вызов идёт в RunOnLocalEngineDetailedAsync, облачных
        // вызовов ноль. Движок взят мёртвым (EngineDown): изолирует решение о ветке от
        // остальной цепочки — важен сам факт вызова на названном движке.
        // Мутация «страж noCloud впереди ветки engine»: окно отказано до вызова →
        // EngineCalls пусто → краснеет этот тест.
        var llm = new FakeLlm(synth: SynthJson, nightly: false) { EngineDown = true };

        var res = await Sut(llm).IngestAsync(User, Req(),
            actionKey: LocalActionCatalog.WikiNightly, engine: "gemma");

        llm.EngineCalls.Should().ContainSingle(c => c.Engine == "gemma",
            "исполнитель назван аргументом — до стража маршрута места");
        llm.EngineCalls.Should().OnlyContain(c => c.ActionKey == LocalActionCatalog.WikiNightly,
            "место вызова — место заявки");
        llm.LocalOrChosenCalls.Should().Be(0, "пути с выбором исполнителя маршрутом здесь нет");
        llm.CloudCalls.Should().Be(0, "И3: ни одного облачного вызова");
        res.Outcome.Should().Be(WikiIngestService.OutcomeRejected);
        res.InputTokens.Should().Be(0);
    }

    // ── MG2-JSON-SCHEMA: формат вызова синтеза — объект-схема, не строка "json" ──────────
    // Строка "json" уходит в response_format json_object, а грамматику llama-server строит
    // только по json_schema (LlamaServerClient.cs:294-306): без неё ночной ответ бывал
    // синтаксически битым JSON (разбор ad556624). Все три пути CallModelAsync обязаны звать
    // с той же схемой, по которой парсер судит форму ответа.

    [Fact]
    public async Task MG2_ФорматВызова_ПутьНазванногоИсполнителя_ОбъектСхема()
    {
        var llm = new FakeLlm(synth: SynthJson, nightly: true);
        var res = await Sut(llm).IngestAsync(User, Req(),
            actionKey: LocalActionCatalog.WikiNightly, engine: "gemma");
        res.Outcome.Should().Be(WikiIngestService.OutcomeApplied, res.Reason);
        AssertSynthSchema(llm.EngineCalls.Should().ContainSingle().Which.JsonFormat,
            "путь названного исполнителя");
    }

    [Fact]
    public async Task MG2_ФорматВызова_НочнойПутьБезИсполнителя_ОбъектСхема()
    {
        var llm = new FakeLlm(synth: SynthJson, nightly: true);
        var res = await Sut(llm).IngestAsync(User, Req(), actionKey: LocalActionCatalog.WikiNightly);
        res.Outcome.Should().Be(WikiIngestService.OutcomeApplied, res.Reason);
        AssertSynthSchema(llm.LocalOrChosenFormats.Should().ContainSingle().Which,
            "ночной путь без исполнителя");
    }

    [Fact]
    public async Task MG2_ФорматВызова_ОблачныйПуть_ОбъектСхема()
    {
        // День («Разобрать», wiki_ingest): облачная цепочка локального шага не знает jsonFormat
        // (он уходит в цепочку и живёт в её локальных шагах) — формат всё равно тот же:
        // цепочка обязана уметь ответить схемой, если дойдёт до локали-страховки.
        var llm = new FakeLlm(synth: SynthJson);
        var res = await Sut(llm).IngestAsync(User, Req());
        res.Outcome.Should().Be(WikiIngestService.OutcomeApplied, res.Reason);
        AssertSynthSchema(llm.CloudFormats.Should().ContainSingle().Which, "облачный путь");
    }

    /// <summary>Контракт формата синтеза: объект-схема ФОРМЫ ОТВЕТА — enum op, additionalProperties
    /// false, обязательные op/page/claim. Формы операции в схеме нет (MG2-1 по вердикту 15aef86e):
    /// верхнего required нет, quotes без minItems/maxItems, kind без enum — цитаты 1–3 и вид
    /// для create судит валидатор пооперационно (S2-6/M5), в схеме они роняли бы весь ответ.
    /// Мутация «вернуть required outcome / minItems maxItems / enum kind в SynthPlanSchema»
    /// (WikiIngestService): соответствующий TryGetProperty-assert здесь красный; мутация
    /// «вернуть jsonFormat: "json"» в любом из трёх мест CallModelAsync: NotBeOfType&lt;string&gt;
    /// красный.</summary>
    private static void AssertSynthSchema(object? jsonFormat, string path)
    {
        jsonFormat.Should().NotBeNull($"{path}: формат вызова синтеза обязан быть передан");
        jsonFormat.Should().NotBeOfType<string>($"{path}: строка \"json\" — это json_object без грамматики");
        using var doc = JsonDocument.Parse(JsonSerializer.Serialize(jsonFormat));
        var root = doc.RootElement;
        root.GetProperty("additionalProperties").GetBoolean().Should().BeFalse($"{path}: поля вне контракта");
        root.TryGetProperty("required", out _).Should().BeFalse($"{path}: верхнего нет: ответ без outcome читается планом");
        root.GetProperty("properties").GetProperty("outcome").GetProperty("enum")
            .EnumerateArray().Select(e => e.GetString())
            .Should().BeEquivalentTo("ok", WikiKeeperPrompts.NothingToAdd);
        var op = root.GetProperty("properties").GetProperty("operations").GetProperty("items");
        // BeEquivalentTo(params) смешивает строку-пояснение с ожидаемыми элементами —
        // ожидаемое передаю массивом, тогда строка читается как because.
        op.GetProperty("required").EnumerateArray().Select(e => e.GetString())
            .Should().BeEquivalentTo(new[] { "op", "page", "claim" }, $"{path}: обязательные поля операции");
        op.GetProperty("additionalProperties").GetBoolean().Should().BeFalse($"{path}: поля операции вне контракта");
        op.GetProperty("properties").GetProperty("op").GetProperty("enum").EnumerateArray().Select(e => e.GetString())
            .Should().BeEquivalentTo(new[] { "create", "append", "conflict", "link" }, $"{path}: перечень op синтеза");
        var kind = op.GetProperty("properties").GetProperty("kind");
        kind.GetProperty("type").GetString().Should().Be("string", $"{path}: kind остаётся разборным");
        kind.TryGetProperty("enum", out _).Should().BeFalse($"{path}: вид судит валидатор только для create (S2-6/M5)");
        var quotes = op.GetProperty("properties").GetProperty("quotes");
        quotes.GetProperty("type").GetString().Should().Be("array", $"{path}: quotes остаются массивом строк");
        quotes.TryGetProperty("minItems", out _).Should().BeFalse($"{path}: «без цитат» — вина операции, не форма ответа");
        quotes.TryGetProperty("maxItems", out _).Should().BeFalse($"{path}: «цитат: 4» — вина операции, не форма ответа");
    }

    // ── подменённый ICheapTextRunner: классифицирует вызов по промпту, помечает всё ──

    private sealed class FakeLlm : ICheapTextRunner
    {
        public List<(string ActionKey, string Prompt, string Pass)> Calls { get; } = [];

        private readonly Dictionary<string, Queue<string>> _answers = new();
        private readonly bool _nightly;

        // «Движок не принял вызов» по проходу (тот же приём, что у фейка ночи): возврат
        // исключением вместо ответа — как ждущий слот путь TrackedLocalLlmClient
        // (LocalEngineSlotRefusalException). Здесь ключ — проход, а не actionKey: все
        // вызовы разбора идут одним местом, различить их можно только по промпту.
        public Func<string, Exception?>? Throw;

        // «Локальный движок мёртв» (дефект 2e13d45c): цепочка без облачного шага отдаёт null
        // без исключения — движок не настроен/не готов/не ответил. Вызов при этом состоялся.
        public bool LocalDown;

        // W3 (И3 путь 2): исполнитель назван аргументом. EngineCalls — что реально ушло на
        // движок (движок, место, промпт, проход); LocalOrChosenCalls/CloudCalls — входы,
        // которых этот путь не знает: на них держится тест пути 2 (их должно быть 0).
        public List<(string Engine, string ActionKey, string Prompt, string Pass, object? JsonFormat)> EngineCalls { get; } = [];
        public int LocalOrChosenCalls;
        public int CloudCalls;
        // MG2-JSON-SCHEMA: формат, с которым реально позван каждый путь (строка "json" или
        // объект-схема) — на нём держится тест контракта вызова.
        public List<object?> LocalOrChosenFormats { get; } = [];
        public List<object?> CloudFormats { get; } = [];
        // Движок не ответил: null без исключения (неизвестный/выключенный/не готовый/пустой
        // ответ) — тот же контракт, что у LocalDown; вызов при этом зарегистрирован.
        public bool EngineDown;

        public FakeLlm(string synth, string? repair = null, string? emptySection = null, bool nightly = false)
        {
            _nightly = nightly;
            _answers["S"] = new Queue<string>([synth]);
            _answers["R"] = new Queue<string>([repair ?? synth]);
            // Повтор пустого раздела (WN-3): своя очередь; нет ответа — нечитаемый ответ,
            // он и есть «второй отказ» (тот же исход nothing_new, без исключения).
            _answers["E"] = new Queue<string>([emptySection ?? "нет ответа для прохода E"]);
        }

        public string PromptOf(string pass) =>
            Calls.First(c => c.Pass == pass).Prompt;

        // Ещё один ответ того же прохода: двум одновременным заявкам одного прохода нужен свой
        // ответ — иначе вторая читает пустую очередь и отказывается как нечитаемый ответ.
        public void PushAnswer(string pass, string json) => _answers[pass].Enqueue(json);

        // Ночное место идёт локальным маршрутом (иначе разбор отказывает окно до вызова).
        public bool UsesLocal(string actionKey) => _nightly;
        public bool HasFreeRoute(string actionKey) => true;
        public bool HasRoute(string actionKey) => true;
        public string DescribeRoute(string actionKey, string? fallbackModel) => "fake";

        public Task<string> RunAsync(string actionKey, string prompt, string? fallbackModel = null,
            string? ownerId = null, object? jsonFormat = null, CancellationToken ct = default) =>
            Task.FromResult(Answer(actionKey, prompt));

        public Task<string?> RunLocalOrChosenAsync(string actionKey, string prompt, string? ownerId = null,
            object? jsonFormat = null, CancellationToken ct = default) =>
            Task.FromResult<string?>(Answer(actionKey, prompt));

        public Task<OneShotResult> RunDetailedAsync(string actionKey, string prompt,
            string? fallbackModel = null, string? ownerId = null, TimeSpan? timeout = null,
            int? maxTokens = null, object? jsonFormat = null, CancellationToken ct = default)
        {
            CloudCalls++;
            CloudFormats.Add(jsonFormat);
            return Task.FromResult(new OneShotResult(
                Answer(actionKey, prompt), new OneShotUsage(10, 0, 0, 5, 0.0, "fake"), 1));
        }

        // Путь названного исполнителя (W3): без выбора маршрута, без страховки, без облака.
        // Ответ и usage — те же, что у локального шага цепочки (полный вход 1 000, CostUsd 0):
        // расход новой ветки обязан считаться так же (WC-4c). EngineDown — null без ответа.
        public Task<OneShotResult?> RunOnLocalEngineDetailedAsync(string engine, string actionKey,
            string prompt, string? ownerId = null, object? jsonFormat = null, CancellationToken ct = default)
        {
            EngineCalls.Add((engine, actionKey, prompt, PassOf(prompt), jsonFormat));
            var text = Answer(actionKey, prompt);
            return EngineDown
                ? Task.FromResult<OneShotResult?>(null)
                : Task.FromResult<OneShotResult?>(new OneShotResult(
                    text, new OneShotUsage(1_000, 0, 0, 50, 0.0, engine), 1));
        }

        // Ночная ветка CallModelAsync зовёт detailed-вариант (тот же путь без облака): тот же
        // ответ плюс usage движка — полный вход 1 000, вывод 50, CostUsd 0 (локаль бесплатна).
        // LocalDown — та же цепочка при мёртвом движке: вызов зарегистрирован, ответа нет (null).
        public Task<OneShotResult?> RunLocalOrChosenDetailedAsync(string actionKey, string prompt,
            string? ownerId = null, object? jsonFormat = null, CancellationToken ct = default)
        {
            LocalOrChosenCalls++;
            LocalOrChosenFormats.Add(jsonFormat);
            var text = Answer(actionKey, prompt);
            return LocalDown
                ? Task.FromResult<OneShotResult?>(null)
                : Task.FromResult<OneShotResult?>(new OneShotResult(
                    text, new OneShotUsage(1_000, 0, 0, 50, 0.0, "qwen-local"), 1));
        }

        // Проход определяется по директиве своего промпта (WikiKeeperPrompts.Synth), ремонт —
        // по префиксу ремонта, повтор пустого раздела (WN-3) — по своему префиксу: он вложен
        // перед промптом синтеза и иначе сочтётся обычным вызовом. Порядок вызовов в тесте не
        // угадывается. Та же разметка нужна пути исполнителя (EngineCalls) — поэтому она одна.
        private static string PassOf(string prompt) =>
            prompt.Contains("YOUR PREVIOUS PLAN WAS REJECTED") ? "R"
            : prompt.Contains("THE TARGET SECTION HAS NO KNOWLEDGE PAGES") ? "E"
            : prompt.Contains("single pass") ? "S"
            : "?";

        private string Answer(string actionKey, string prompt)
        {
            var pass = PassOf(prompt);
            Calls.Add((actionKey, prompt, pass));
            actionKey.Should().Be(_nightly ? LocalActionCatalog.WikiNightly : LocalActionCatalog.WikiIngest,
                "место разбора — то, что назвал вызывающий");
            // Вызов зарегистрирован и упал: сбой после того, как вызывающий позвал, — так же,
            // как в живом пути (слот не выдан → исключения до вызова не доходят).
            if (Throw?.Invoke(pass) is { } ex)
                throw ex;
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
}
