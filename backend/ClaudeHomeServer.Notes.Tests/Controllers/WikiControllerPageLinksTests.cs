using System.Security.Claims;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Notes.Controllers;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Notes;
using ClaudeHomeServer.Services.Notes.Wiki;
using ClaudeHomeServer.Services.Spheres;
using ClaudeHomeServer.Tests.Helpers;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;

namespace ClaudeHomeServer.Tests.Controllers;

// B3+B3b: GET /api/wiki/page отдаёт links[] — каждую [[…]] текста страницы с парой {path,
// section} разрешённой цели (резолв — только WikiGate.ResolveLink, фронт не заводит третью
// копию правил; section — ключ раздела цели, «вверх по цепочке» — чужой раздел) и поле
// section у пунктов «Связанных». Контракт проверяется по web-JSON ответа (имена
// links/text/path/section), не по типам: это контракт соседа-фронта. Фикстура: цель [[A]] и
// [[A|форма]] — сосед по разделу, [[Вбок]] — страница бокового проекта: её резолв — Sideways,
// не право на ссылку (ADR-036, решение 4), path=null и section=null; [[Верх]] — страница
// общего раздела: резолв идёт вверх по цепочке, section — «common», не раздел страницы
// (мутация c2: подставить sectionKey вместо res.Section — краснеет ровно этот кейс); сноска
// [^s1] с целью [[Карточка ИИ]] — её цель ВХОДИТ в links[]: сноска-ссылка — тоже ссылка,
// «Связанные» учитывают её так же (согласие с WikiRelated), а порядок массива детерминирован:
// сначала ссылки тела, затем цели сносок (OutboundLinks, WikiPage.cs:272-282). Мутация
// «path по имени файла, без ResolveLink» нашла бы Вбок по заголовку и дала бы путь — тест
// красный. Префиксные ссылки изолируют section: [[Проекты/чужого/Вбок]] — Sideways с
// непустым Section (WikiGate.cs:413-414), [[Общее/НетТакой]] — PrefixedUnknown с Section
// (WikiGate.cs:419): обе вне Resolved, обе отдают null/null — мутация «отдавать res.Section
// для не-Resolved» краснеет именно на них (голая [[Вбок]] вне снимка — NotFound с null,
// по ней мутация не проверяется); [[Общее/Верх]] — та же цель, что [[Верх]], но по ветке
// явного префикса (WikiGate.cs:416-418). R-B3(3) довершает ветки резолва на уровне
// контроллера: [[Проекты/{своего}/A]] — явный префикс своего раздела к разрешённой цели
// (Resolved с парой, WikiGate.cs:416-418), [[Проекты/{своего}/НетТакой]] — PrefixedUnknown
// своего раздела (Section непустой, пара не отдаётся), [[НетТакой]] — голая ссылка, которой
// нет нигде (NotFound, WikiGate.cs:431-435); голая вверх по цепочке уже покрыта [[Верх]].
// Страница с боковой ссылкой пишется на диск напрямую:
// такой записи гейт не позволяет, но уже написанную страницу GET отвечает как есть. Контроллер
// строится напрямую (чтение, не транспорт) — фабрики хоста нет, метки Host нет.
public class WikiControllerPageLinksTests : IDisposable
{
    private const string User = "u1";
    private const string AiCard = "Карточка ИИ";

    private readonly string _dir;
    private readonly string _pages;
    private readonly IConfiguration _config;
    private readonly ProjectManager _projects;
    private readonly WikiKeeper _keeper;
    private readonly WikiJournalReader _journal;
    private readonly string _key;
    private readonly string _pageDir; // папка страниц своего раздела: Проекты/{id}
    private readonly string _pageKey;
    private readonly string _emptyKey; // страница без исходящих ссылок (ранний выход PageLinks)
    private readonly string _sideKey;
    private readonly string _sideLink;
    private readonly string _sideSectionKey;
    private readonly string _upKey;
    private readonly string _upLink;
    private readonly string _ownPref; // явный префикс своего раздела к цели A (R-B3(3))
    private readonly string _ownMissing; // префикс своего раздела, страницы в нём нет
    private const string BareMissing = "НетТакой"; // голая ссылка на несуществующую страницу

    public WikiControllerPageLinksTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "wiki_page_links_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
        _config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?> { ["DataPath"] = Path.Combine(_dir, "projects.json") })
            .Build();
        var users = new UserStore(_config, new FakeHostEnvironment(), NullLogger<UserStore>.Instance);
        _projects = new ProjectManager(_config, users, new AppSettingsService(_config));
        _pages = WikiPaths.Pages(_dir, User);
        var notes = new NotesService(_projects, _config, NullLogger<NotesService>.Instance, null, flags: new Flags(true));
        _keeper = new WikiKeeper(notes, _config);
        // GET page читает журнал (overrides): имена источников там не нужны — каталог сессий не зовётся.
        _journal = new WikiJournalReader(notes, null!, _config);

        var root = Path.Combine(_dir, "repo", User, "Проект");
        Directory.CreateDirectory(root);
        var project = _projects.Create("Проект", root, User, User);
        _key = "projects/" + project.Id;
        _pageDir = $"Проекты/{project.Id}";
        _pageKey = $"{_pageDir}/Знание.md";
        _emptyKey = $"{_pageDir}/БезСсылок.md";
        // Боковой проект того же владельца: его страница — «вбок» (не в цепочке вверх), резолв
        // голой ссылки в неё — Sideways. Путь — через папку-имя раздела, как его держит диск.
        var sideRoot = Path.Combine(_dir, "repo", User, "Соседний");
        Directory.CreateDirectory(sideRoot);
        var side = _projects.Create("Соседний", sideRoot, User, User);
        _sideSectionKey = "projects/" + side.Id;
        _sideKey = $"Проекты/{side.Id}/Вбок.md";
        _sideLink = $"Проекты/{side.Id}/Вбок"; // текст префиксной боковой ссылки (тот же путь без .md)
        _upLink = "Общее/Верх"; // страница общего раздела: цель «верх» ссылки — голой и с префиксом
        _upKey = _upLink + ".md";
        _ownPref = $"Проекты/{project.Id}/A"; // явный префикс своего раздела к уже разрешённой цели
        _ownMissing = $"Проекты/{project.Id}/НетТакой"; // тот же префикс, страницы в своём разделе нет

        SeedAsync().GetAwaiter().GetResult();
    }

    public void Dispose()
    {
        if (Directory.Exists(_dir)) Directory.Delete(_dir, recursive: true);
    }

    // ─── c1: links — порядок «тело, затем сноски», текст с «|», пара {path, section} только
    //     у разрешённых; section — ключ раздела цели, «вверх» — чужой раздел ─────────────

    [Fact]
    public async Task Page_Links_ResolvedAndNot()
    {
        var links = Json(PageResult(_pageKey)).GetProperty("links");
        // Десять [[…]] тела (голые и префиксные) + цель сноски = одиннадцать записей; порядок
        // детерминирован: сначала тело, затем сноски (OutboundLinks, WikiPage.cs:272-282).
        links.GetArrayLength().Should().Be(11, "десять [[…]] тела и цель сноски — одиннадцать записей, порядка текста это касается");

        links[0].GetProperty("text").GetString().Should().Be("A");
        links[0].GetProperty("path").GetString().Should().Be(_pageKey.Replace("Знание.md", "A.md"));
        links[0].GetProperty("section").GetString().Should().Be(_key,
            "section — ключ раздела цели: здесь он совпадает с разделом страницы");

        // Текст — внутренность скобок как написана, вместе с «|подписью»: фронт сопоставляет
        // по ней; своей обрезки «|» здесь нет (цель для резолва режет WikiPage.LinkTarget).
        links[1].GetProperty("text").GetString().Should().Be("A|форма");
        links[1].GetProperty("path").GetString().Should().Be(_pageKey.Replace("Знание.md", "A.md"),
            "подпись не меняет цель: та же страница");
        links[1].GetProperty("section").GetString().Should().Be(_key);

        // [[Вбок]] — страница бокового проекта: вне видимого снимка (свой раздел + цепочка
        // вверх, WikiController.cs:299) — резолв голой ссылки до неё не доходит, это NotFound
        // с Section=null (WikiGate.cs:431-435). Мутация «path по имени файла, без ResolveLink»
        // нашла бы её и дала бы путь — эта строка краснеет. Неразрешимая — без пары:
        // section=null тогда же, когда path=null.
        links[2].GetProperty("text").GetString().Should().Be("Вбок");
        links[2].GetProperty("path").ValueKind.Should().Be(JsonValueKind.Null);
        links[2].GetProperty("section").ValueKind.Should().Be(JsonValueKind.Null,
            "неразрешимая ссылка — без пары: section=null тогда же, когда path=null");

        // [[Верх]] — страница общего раздела: резолв идёт вверх по цепочке (projects/{id} →
        // common, WikiSections.UpChain), section — «common», а НЕ раздел страницы. Мутация
        // «подставить sectionKey вместо res.Section» краснеет ровно на этой строке.
        links[3].GetProperty("text").GetString().Should().Be("Верх");
        links[3].GetProperty("path").GetString().Should().Be(_upKey);
        links[3].GetProperty("section").GetString().Should().Be(WikiSections.Common,
            "ссылка вверх по цепочке: section — ключ верхнего раздела, не раздела страницы");

        // [[Проекты/чужого/Вбок]] — та же боковая страница, но с явным префиксом раздела:
        // префикс разбирается (WikiSections.Parse) и вне allowed — Sideways с непустым
        // Section (WikiGate.cs:413-414). Вне Resolved — пара не отдаётся: null/null, хотя
        // у резолва Section есть. Мутация «отдавать res.Section для не-Resolved» краснеет
        // ровно здесь (по links[2] она не проверяется: у NotFound Section=null).
        links[4].GetProperty("text").GetString().Should().Be(_sideLink);
        links[4].GetProperty("path").ValueKind.Should().Be(JsonValueKind.Null);
        links[4].GetProperty("section").ValueKind.Should().Be(JsonValueKind.Null,
            "Sideways — вне Resolved: section=null тогда же, когда path=null, хотя Section у резолва непустой");

        // [[Общее/НетТакой]] — префикс допустимого раздела (common в цепочке вверх), страницы
        // в нём нет: PrefixedUnknown с непустым Section («common», WikiGate.cs:419). Та же
        // изоляция: null/null; та же мутация «отдавать res.Section» вернула бы Section и здесь.
        links[5].GetProperty("text").GetString().Should().Be("Общее/НетТакой");
        links[5].GetProperty("path").ValueKind.Should().Be(JsonValueKind.Null);
        links[5].GetProperty("section").ValueKind.Should().Be(JsonValueKind.Null,
            "PrefixedUnknown — вне Resolved: section=null тогда же, когда path=null");

        // [[Общее/Верх]] — та же цель, что links[3], но по ветке явного префикса
        // (WikiGate.cs:416-418): section — из WikiSections.Parse текста ссылки («common»),
        // путь — найденной страницы. Мутация «искать заголовок префиксной ссылки только в
        // разделе страницы» (WikiGate.cs:416: [section] → [sectionKey]) не нашла бы её —
        // PrefixedUnknown, path=null: краснеет эта строка.
        links[6].GetProperty("text").GetString().Should().Be(_upLink);
        links[6].GetProperty("path").GetString().Should().Be(_upKey);
        links[6].GetProperty("section").GetString().Should().Be(WikiSections.Common,
            "явный префикс к разрешённой цели: section — раздел из Parse текста ссылки");

        // [[Проекты/{своего}/A]] — явный префикс своего раздела к уже разрешённой цели:
        // префикс разбирается и в allowed (свой раздел), цель ищется в нём (WikiGate.cs:416-418)
        // — Resolved с парой: путь цели, section — ключ своего раздела. Мутация «искать
        // префиксную цель только вверх по цепочке, не в своём разделе» — краснеет здесь.
        links[7].GetProperty("text").GetString().Should().Be(_ownPref);
        links[7].GetProperty("path").GetString().Should().Be(_pageKey.Replace("Знание.md", "A.md"),
            "явный префикс своего раздела: та же цель, что у голой [[A]]");
        links[7].GetProperty("section").GetString().Should().Be(_key,
            "section — раздел из Parse текста ссылки: здесь он совпадает с разделом страницы");

        // [[Проекты/{своего}/НетТакой]] — тот же префикс, страницы в своём разделе нет:
        // PrefixedUnknown с непустым Section (своего ключа, WikiGate.cs:419). Та же изоляция,
        // что у links[4]/[5]: null/null; мутация «отдавать res.Section для не-Resolved»
        // вернула бы Section и здесь.
        links[8].GetProperty("text").GetString().Should().Be(_ownMissing);
        links[8].GetProperty("path").ValueKind.Should().Be(JsonValueKind.Null);
        links[8].GetProperty("section").ValueKind.Should().Be(JsonValueKind.Null,
            "PrefixedUnknown своего раздела — вне Resolved: section=null тогда же, когда path=null");

        // [[НетТакой]] — голая ссылка в несуществующую нигде страницу: ни своего раздела, ни
        // вверх, ни «вбок» (FindPage elsewhere, WikiGate.cs:431-435) — NotFound с null/null.
        // Отличие от links[2] ([[Вбок]]): там страница есть на диске, но вне видимого снимка.
        links[9].GetProperty("text").GetString().Should().Be(BareMissing);
        links[9].GetProperty("path").ValueKind.Should().Be(JsonValueKind.Null);
        links[9].GetProperty("section").ValueKind.Should().Be(JsonValueKind.Null,
            "голая без цели нигде — NotFound: пара не отдаётся");

        // Цель сноски [^s1] — тоже ссылка: идёт после ссылок тела и резолвится общими
        // правилами — путь карточки. «Связанные» учитывают её так же (согласие с WikiRelated).
        // Мутация «отбросить цели сносок в links[]» — тест краснеет на длине, а без пути
        // цели — на этой строке.
        links[10].GetProperty("text").GetString().Should().Be(AiCard);
        links[10].GetProperty("path").GetString().Should().Be(_pageKey.Replace("Знание.md", $"Источники/{AiCard}.md"),
            "цель сноски резолвится общими правилами: путь карточки");
        links[10].GetProperty("section").GetString().Should().Be(_key,
            "section — ключ раздела цели: карточка в разделе страницы");
    }

    // ─── c2: section у каждого пункта related — ключ раздела его pageKey ──────────

    [Fact]
    public async Task Page_RelatedItems_Section_КлючРазделаPageKey()
    {
        var body = Json(PageResult(_pageKey));
        var items = body.GetProperty("related").EnumerateArray()
            .SelectMany(g => g.GetProperty("items").EnumerateArray()).ToList();
        items.Should().NotBeEmpty("без пункта проверка была бы вакуумной");
        foreach (var item in items)
        {
            var pageKey = item.GetProperty("pageKey").GetString()!;
            item.GetProperty("section").GetString()
                .Should().Be(WikiSections.Parse(pageKey), "section — ключ раздела цели, не её папка");
        }
    }

    // ─── R-B3(1): страница без ссылок — links пуст, соседей не разбираем ─────────

    [Fact]
    public async Task Page_Links_СтраницаБезСсылок_ПустойМассив()
    {
        var links = Json(PageResult(_emptyKey)).GetProperty("links");
        links.ValueKind.Should().Be(JsonValueKind.Array);
        links.GetArrayLength().Should().Be(0, "у страницы нет [[…]] и целей сносок — ссылок нет");
    }

    // Ранний выход доказывается не итогом (он при пустых ссылках пуст в любом случае), а тем,
    // что соседи не разбираются вовсе: в снимке лежит сосед с содержимым, разбор которого бросил
    // бы (null в WikiFrontmatter.SplitLines). Есть ранний выход — возврат [] и никакого разбора;
    // убрать его — тест падает исключением на первом же соседе.
    [Fact]
    public void PageLinks_СтраницаБезСсылок_СоседейНеРазбирает()
    {
        var snapshot = new List<WikiGate.Draft> { new($"{_pageDir}/Сосед.md", null!) };
        var links = Controller().PageLinks(PageText("Без ссылок", "Просто текст."), _key,
            $"{_pageDir}/БезСсылок.md", User, snapshot);
        links.Should().BeEmpty("ссылок нет — снимок для резолва не нужен");
    }

    // Та же точка, ветка со ссылками: ранний выход не съел резолв — цель находится по снимку,
    // пара {path, section} заполнена.
    [Fact]
    public void PageLinks_СтраницаСоСсылкой_РезолвитПоСнимку()
    {
        var neighbourKey = $"{_pageDir}/Сосед.md";
        var snapshot = new List<WikiGate.Draft> { new(neighbourKey, PageText("Сосед", "Цель ссылки.")) };
        var links = Controller().PageLinks(PageText("Ссылается", "См. [[Сосед]]."), _key,
            $"{_pageDir}/Ссылается.md", User, snapshot);
        var link = links.Should().ContainSingle().Subject;
        link.Text.Should().Be("Сосед");
        link.Path.Should().Be(neighbourKey, "ссылка резолвится по снимку — путь найденной страницы");
        link.Section.Should().Be(_key, "section — ключ раздела цели");
    }

    // R-B3(2): links[] — по одной записи на уникальный ТЕКСТ ссылки, как linkIndex фронта
    // (WikiPageView.tsx:481-487: Map по l.text, первое значение). Три одинаковые [[A]] —
    // одна запись; резолв считается один раз. Мутация «снять DistinctBy» вернёт три записи —
    // тест краснеет на ContainSingle.
    [Fact]
    public void PageLinks_ТриОдинаковыеСсылки_ОднаЗапись()
    {
        var neighbourKey = $"{_pageDir}/A.md";
        var snapshot = new List<WikiGate.Draft> { new(neighbourKey, PageText("A", "Цель ссылки.")) };
        var links = Controller().PageLinks(PageText("Знание", "См. [[A]], ещё [[A]] и снова [[A]]."),
            _key, $"{_pageDir}/Знание.md", User, snapshot);
        var link = links.Should().ContainSingle("дубли текста схлопываются: у фронта одна запись на текст").Subject;
        link.Text.Should().Be("A");
        link.Path.Should().Be(neighbourKey, "остаётся первое вхождение — резолв тот же");
        link.Section.Should().Be(_key, "section — ключ раздела цели");
    }

    // Ключ дедупа — полный текст как написана: [[A]] и [[A|подпись]] — разные тексты, значит
    // две записи (иначе фронт потерял бы сопоставление по подписи). Та же цель у обеих.
    [Fact]
    public void PageLinks_СсылкаИСПодписью_ДвеЗаписи()
    {
        var neighbourKey = $"{_pageDir}/A.md";
        var snapshot = new List<WikiGate.Draft> { new(neighbourKey, PageText("A", "Цель ссылки.")) };
        var links = Controller().PageLinks(PageText("Знание", "См. [[A]] и [[A|подпись]]."),
            _key, $"{_pageDir}/Знание.md", User, snapshot);
        links.Should().HaveCount(2, "тексты разные — дедуп их не схлопывает");
        links[0].Text.Should().Be("A");
        links[0].Path.Should().Be(neighbourKey);
        links[1].Text.Should().Be("A|подпись");
        links[1].Path.Should().Be(neighbourKey, "подпись не меняет цель: та же страница");
        links[1].Section.Should().Be(_key);
    }

    // ─── Помощники ────────────────────────────────────────────────────────────────

    private static string PageText(string title, string body) =>
        $"---\ntype: topic\naliases: []\nowns: []\nsources: []\nstatus: active\n---\n\n# {title}\n\n## Сводка\n{body}\n\n## Хронология\n\n## Противоречия\n\n## История\n";

    private WikiController Controller() =>
        new(_keeper, _projects, new NoSpheres(), null!, _journal, new Flags(true), _config, null!, null!, null!, null!)
        {
            ControllerContext = Ctx(),
        };

    private IActionResult PageResult(string pageKey) => Controller().Page(_key, pageKey);

    private async Task SeedAsync()
    {
        await _keeper.EnsureInitializedAsync(User);

        var cardKey = _pageKey.Replace("Знание.md", $"Источники/{AiCard}.md");
        var card = $"---\ntype: source\norigin: note\nref: note:n1\nhash: abc\ncaptured: 2026-11-01T10:00:00.0000000+00:00\naliases: []\nowns: []\nsources: []\nstatus: active\n---\n\n# {AiCard}\n";
        (await _keeper.WritePageAsync(User, _key, cardKey, card)).Status.Should().Be(WikiOpStatus.Applied);

        var target = "---\ntype: topic\naliases: []\nowns: []\nsources: []\nstatus: active\n---\n\n# A\n\n## Сводка\nСтраница-цель ссылок.\n\n## Хронология\n\n## Противоречия\n\n## История\n";
        (await _keeper.WritePageAsync(User, _key, _pageKey.Replace("Знание.md", "A.md"), target)).Status.Should().Be(WikiOpStatus.Applied);

        // Страница без единой исходящей ссылки — кейс раннего выхода PageLinks (R-B3(1)).
        var empty = "---\ntype: topic\naliases: []\nowns: []\nsources: []\nstatus: active\n---\n\n# БезСсылок\n\n## Сводка\nПросто текст, ссылок нет.\n\n## Хронология\n\n## Противоречия\n\n## История\n";
        (await _keeper.WritePageAsync(User, _key, _emptyKey, empty)).Status.Should().Be(WikiOpStatus.Applied);

        var side = "---\ntype: topic\naliases: []\nowns: []\nsources: []\nstatus: active\n---\n\n# Вбок\n\n## Сводка\nБоковая страница.\n\n## Хронология\n\n## Противоречия\n\n## История\n";
        (await _keeper.WritePageAsync(User, _sideSectionKey, _sideKey, side)).Status.Should().Be(WikiOpStatus.Applied);

        // Страница общего раздела — цель «верх» ссылки: цепочка projects/{id} → common
        // (WikiSections.UpChain), её резолв — Resolved с Section="common".
        var up = "---\ntype: topic\naliases: []\nowns: []\nsources: []\nstatus: active\n---\n\n# Верх\n\n## Сводка\nСтраница общего раздела.\n\n## Хронология\n\n## Противоречия\n\n## История\n";
        (await _keeper.WritePageAsync(User, "common", _upKey, up)).Status.Should().Be(WikiOpStatus.Applied);

        // Сама страница — на диск напрямую: [[Вбок]] — боковая ссылка, такой записи гейт
        // отказывает, но уже написанную страницу GET отвечает как есть (200, links с null).
        // Префиксные цели — те же страницы, что уже на диске, плюс одна несуществующая.
        var page = $"---\ntype: topic\naliases: []\nowns: []\nsources: []\nstatus: active\n---\n\n# Знание\n\n## Сводка\nСервер работает на порту пять тысяч. [^s1]\nСм. [[A]]. См. ещё [[A|форма]]. И боковое [[Вбок]]. И вверх [[Верх]].\nПрефикс вбок: [[{_sideLink}]]. Префикс без цели: [[Общее/НетТакой]]. Префикс вверх: [[{_upLink}]].\nПрефикс своего раздела: [[{_ownPref}]]. Префикс своего раздела без цели: [[{_ownMissing}]]. Голая без цели: [[{BareMissing}]].\n\n## Хронология\n\n## Противоречия\n\n## История\n\n[^s1]: [[Карточка ИИ]] — «Сервер слушает порт пять тысяч в конфиге»\n";
        File.WriteAllText(Path.Combine(_pages, _pageKey.Replace('/', Path.DirectorySeparatorChar)), page);
    }

    private static JsonElement Json(IActionResult result)
    {
        var obj = result.Should().BeAssignableTo<ObjectResult>().Which;
        obj.StatusCode.Should().Be(200, JsonSerializer.Serialize(obj.Value));
        return JsonDocument.Parse(JsonSerializer.Serialize(obj.Value, new JsonSerializerOptions(JsonSerializerDefaults.Web))).RootElement.Clone();
    }

    private static ControllerContext Ctx()
    {
        var http = new DefaultHttpContext();
        http.User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("sub", User)], "test"));
        return new ControllerContext { HttpContext = http };
    }

    // Один флаг: llm-wiki; остальные ключи выключены.
    private sealed class Flags(bool llmWiki) : IFeatureFlagGate
    {
        public bool IsEnabled(string userId, string key) => key == FeatureFlagKeys.LlmWiki && llmWiki;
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
