using System.IdentityModel.Tokens.Jwt;
using System.Security.Claims;
using System.Text;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Notes.Controllers;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Notes;
using ClaudeHomeServer.Services.Notes.Wiki;
using ClaudeHomeServer.Services.Spheres;
using ClaudeHomeServer.Tests.Helpers;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Infrastructure;

namespace ClaudeHomeServer.Tests.Services;

// S7c-0 (ADR-035 §12г меры 4–6, пункт 5 «Нужно от бэка»): чтение журнала вики для человека.
// Строки log.jsonl — носители события, их порядок в файле — хронология: «новые сверху» —
// обратный порядок файла. Пакет даёт состояние и класс, каталог сессий и vault — имя источника.
// Граница чтения — хвост `take`: большой файл целиком в память не читается никогда.
// Образец построения — WikiPackagesControllerTests: temp-дир + боевые UserStore/ProjectManager/
// NotesService + служба (и контроллер) напрямую.
public class WikiJournalReaderTests : IDisposable
{
    private const string User = "u1";
    private const string Foreign = "u2";
    private const string Hash = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    private readonly string _dir;
    private readonly IConfiguration _config;
    private readonly ProjectManager _projects;
    private readonly NotesService _notes;
    private readonly SessionsStub _sessions = new();
    private readonly WikiJournalReader _reader;

    public WikiJournalReaderTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "wiki_journal_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
        _config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?> { ["DataPath"] = Path.Combine(_dir, "projects.json") })
            .Build();
        var users = new UserStore(_config, new FakeHostEnvironment(), NullLogger<UserStore>.Instance);
        _projects = new ProjectManager(_config, users, new AppSettingsService(_config));
        _notes = new NotesService(_projects, _config, NullLogger<NotesService>.Instance, null, flags: new FlagOn());
        _reader = new WikiJournalReader(_notes, _sessions, _config);
    }

    public void Dispose()
    {
        if (Directory.Exists(_dir)) Directory.Delete(_dir, recursive: true);
    }

    // ─── 1. Три пакета разных классов: порядок, политика, класс, фильтры ────

    [Fact]
    public void Журнал_ТриПакета_НовыеСверху_ПолитикаКлассИСтатусВерны()
    {
        _sessions.Known["chat-1"] = new Session { Id = "chat-1", OwnerId = User, Name = "Разговор о сборке" };

        // Хронология вызовов = порядок дописывания строк: сначала auto из чата в «Общем»,
        // затем спорная (inbox) по заметке в «Личном», затем link из файла в «Общем».
        NewPackage("common", WikiPackage.StatusApplied, WikiGate.OriginSession, "session:chat-1#m1-5",
            Op(WikiGate.OriginSession, WikiPackage.OpAppend, WikiPackage.DecisionAuto, "Общее/Сборка.md"));
        NewPackage("personal", WikiPackage.StatusApplied, WikiGate.OriginNote, "note:n-1",
            Op(WikiGate.OriginNote, WikiPackage.OpSupersede, WikiPackage.DecisionInbox, "Личное/План.md"));
        // Третий пакет — тот случай, ради которого строка журнала и склеивается с пакетом:
        // применено само, потом откатано. Строка применения остаётся, состояние — текущее.
        NewPackage("common", WikiPackage.StatusReverted, WikiGate.OriginFile, "file:p1/a.md",
            Op(WikiGate.OriginFile, WikiPackage.OpLink, WikiPackage.DecisionAuto, "Общее/Сборка.md"));

        Log("apply", "common", ["Общее/Сборка.md"], "session:chat-1#m1-5", "keeper", WikiPackage.DecisionAuto);
        Log("apply", "personal", ["Личное/План.md"], "note:n-1", "keeper", WikiPackage.DecisionInbox);
        Log("apply", "common", ["Общее/Сборка.md"], "file:p1/a.md", "keeper", WikiPackage.DecisionAuto);

        var res = Read(Any());
        res.Entries.Should().HaveCount(3, "окно больше числа записей — весь журнал");
        res.InvalidLines.Should().Be(0);

        // Новые сверху — обратный порядок файла (он же обратная хронология).
        res.Entries[0].Source.Should().Be("file:p1/a.md");
        res.Entries[1].Source.Should().Be("note:n-1");
        res.Entries[2].Source.Should().Be("session:chat-1#m1-5");

        res.Entries[0].Status.Should().Be(WikiPackage.StatusReverted, "состояние пакета — текущее, а не то, что было при применении");
        res.Entries[0].Policy.Should().Be(WikiPackage.DecisionAuto);
        res.Entries[0].Classes.Should().Equal("file×link");
        res.Entries[0].Origin.Should().Be(WikiGate.OriginFile);
        res.Entries[0].Pages.Should().Equal("Общее/Сборка.md");

        // «Через Входящие» — то, где человека спросили (мера 6), а не то, что он принял.
        res.Entries[1].Status.Should().Be(WikiPackage.StatusApplied);
        res.Entries[1].Policy.Should().Be(WikiPackage.DecisionInbox);
        res.Entries[1].Classes.Should().Equal("note×supersede");

        // Имя источника — из каталога чатов этого владельца.
        res.Entries[2].SourceName.Should().Be("Разговор о сборке");
        res.Entries[2].Classes.Should().Equal("session×append");

        // Пакет, к которому привёл класс, — тот, что назван в исходной карточке.
        res.Entries[2].Packages.Should().BeEmpty("строка apply не называет id: он выводится из карточки");

        // Фильтры сужают окно, а не ищут за его краем.
        Read(Any() with { Section = "common" }).Entries.Select(e => e.Section).Should().Equal("common", "common");
        Read(Any() with { Origin = "note" }).Entries.Should().HaveCount(1);
        Read(Any() with { Origin = "note" }).Entries[0].Source.Should().Be("note:n-1");
        Read(Any() with { Class = "file×link" }).Entries.Should().HaveCount(1);
        Read(Any() with { Class = "session×append" }).Entries.Should().HaveCount(1);
        Read(Any() with { Section = "personal", Origin = "file" }).Entries.Should().BeEmpty();
    }

    // Строка retract называет id откатанных пакетов прямо (мера 5): они и остаются в записи,
    // одного статуса на несколько нет — их видно по их id.
    [Fact]
    public void СтрокаRetract_НазываетПакеты_ОбщегоСтатусаНет_КлассыСобранные()
    {
        var p1 = NewPackage("common", WikiPackage.StatusReverted, WikiGate.OriginSession, "session:chat-9",
            Op(WikiGate.OriginSession, WikiPackage.OpAppend, WikiPackage.DecisionAuto, "Общее/A.md"));
        var p2 = NewPackage("common", WikiPackage.StatusReverted, WikiGate.OriginSession, "session:chat-9",
            Op(WikiGate.OriginSession, WikiPackage.OpSupersede, WikiPackage.DecisionInbox, "Общее/B.md"));

        Log("apply", "common", ["Общее/A.md"], "session:chat-9", "keeper", WikiPackage.DecisionAuto);
        Log("retract", "common", ["Общее/A.md", "Общее/B.md"], "session:chat-9", "user", null, [p1, p2]);

        var res = Read(Any());
        res.Entries.Should().HaveCount(2);
        var retract = res.Entries[0];
        retract.Op.Should().Be("retract");
        retract.Packages.Should().Equal(p1, p2);
        retract.Status.Should().BeNull("несколько пакетов — одного статуса у записи нет");
        retract.Classes.Should().Equal("session×append", "session×supersede");
        // Политики у строки нет — она берётся по пакетам: хоть одна пришла из «Входящих».
        retract.Policy.Should().Be(WikiPackage.DecisionInbox);

        // Строка применения того же источника — своего пакета не теряет: он единственный
        // созданный не позже неё.
        res.Entries[1].Op.Should().Be("apply");
        res.Entries[1].Status.Should().Be(WikiPackage.StatusReverted);
        res.Entries[1].Policy.Should().Be(WikiPackage.DecisionAuto);
    }

    // ─── 2. Имя источника: только своё, иначе — без имени, не отказ ─────────

    [Fact]
    public void ИмяЧата_ТолькоСвоего_ЧужойИНесуществующий_БезИмени()
    {
        _sessions.Known["chat-own"] = new Session { Id = "chat-own", OwnerId = User, Name = "Свой разговор" };
        _sessions.Known["chat-other"] = new Session { Id = "chat-other", OwnerId = Foreign, Name = "Чужой разговор" };
        // Имя недоверенное: переносы и длинные — в выдаче одна строка до 120 символов.
        _sessions.Known["chat-long"] = new Session
        {
            Id = "chat-long",
            OwnerId = User,
            Name = "Длинное имя\n" + new string('м', 200),
        };

        var note = _notes.Create(User, new CreateNoteRequest(Title: "Заголовок заметки", Content: "текст", Source: null));

        Log("apply", "common", ["Общее/A.md"], "session:chat-own", "keeper", WikiPackage.DecisionAuto);
        Log("apply", "common", ["Общее/B.md"], "session:chat-other", "keeper", WikiPackage.DecisionAuto);
        Log("apply", "common", ["Общее/C.md"], "session:no-such", "keeper", WikiPackage.DecisionAuto);
        Log("apply", "common", ["Общее/D.md"], $"note:{note.Id}", "keeper", WikiPackage.DecisionAuto);
        Log("apply", "common", ["Общее/E.md"], "session:chat-long", "keeper", WikiPackage.DecisionAuto);
        Log("apply", "common", ["Общее/F.md"], "url:example.com", "keeper", WikiPackage.DecisionAuto);

        var bySource = Read(Any()).Entries.ToDictionary(e => e.Source!, e => e.SourceName);

        bySource["session:chat-own"].Should().Be("Свой разговор");
        // Чужой чат и несуществующий — один исход: имени нет, и по нему нельзя назвать,
        // существует ли этот чат или он чужой (мера 5).
        bySource["session:chat-other"].Should().BeNull();
        bySource["session:no-such"].Should().BeNull();
        bySource["note:" + note.Id].Should().Be("Заголовок заметки");
        bySource["url:example.com"].Should().BeNull("имени этого origin здесь взять нечем");

        var longName = bySource["session:chat-long"];
        longName.Should().NotBeNull();
        longName!.Length.Should().Be(WikiJournalReader.MaxNameLength);
        longName.Should().NotContain("\n");
        longName.Should().StartWith("Длинное имя мммм");
    }

    // ─── 3. Битая строка и большой файл: читается хвост, не весь файл ───────

    [Fact]
    public void БольшойФайлИБитыеСтроки_ЧитаетсяХвостTake_ИсключенияНет()
    {
        // 50 000 законных строк, затем битая строка и оборванная посреди записи (обрыв
        // записи — что реально оставляет в журнале падение процесса).
        var sb = new StringBuilder();
        for (var i = 1; i <= 50_000; i++)
            sb.Append(FakeLine(i)).Append('\n');
        sb.Append("{не json}\n");
        sb.Append("{\"ts\":\"2026-10-31T00:00:00+00:00\",\"op\":");
        WriteLog(sb.ToString());

        var res = Read(Any() with { Take = 200 });

        // Хвост ограничен тем, что попросили: 200 полных строк + оборванная, а не 50 001.
        res.Take.Should().Be(200);
        res.LinesRead.Should().Be(201);
        res.LinesRead.Should().BeLessThan(50_000, "весь журнал в память не читается");
        // Нечитаемое названо числом и не притворяется записью (тот же приём, что у нечитаемых
        // файлов пакета в «Входящих»).
        res.InvalidLines.Should().Be(2);
        res.Entries.Should().HaveCount(199);
        res.Entries[0].Op.Should().Be("relink", "последняя законная строка — новая сверху");
    }

    // ─── 4. Ручка: чужой раздел, выключенный флаг, плохой фильтр, окно ──────

    [Fact]
    public void Ручка_ЧужойРаздел_403_ВыключенныйФлаг_409_ЗначениеФильтраВнеПеречня_400() {
        var foreignProject = CreateProject("Чужой проект", Foreign);
        Log("apply", "common", ["Общее/A.md"], "session:chat-1", "keeper", WikiPackage.DecisionAuto);

        // Флаг выключен — 409 с причиной (тот же код, что у линта и настроек): журнал
        // такой вики не читается.
        AssertCode(Controller(new FlagOff()).Journal(null, null, null, null), 409, "wiki_llm_wiki_off");

        var ok = Controller().Journal(null, null, null, null);
        ((OkObjectResult)ok).Value.Should().BeAssignableTo<WikiJournalDto>().Which.Entries.Should().HaveCount(1);

        // Чужой раздел — тот же контракт, что у раздела и страницы: 403 «только своя вики».
        AssertCode(Controller().Journal("projects/" + foreignProject.Id, null, null, null), 403, "wiki_foreign");
        // Не ключ раздела и значение фильтра вне закрытого перечня — 400 с именем поля.
        AssertCode(Controller().Journal("Проекты/abc", null, null, null), 400, "wiki_section_key");
        AssertCode(Controller().Journal(null, "chat", null, null), 400, "wiki_origin_key");
        AssertCode(Controller().Journal(null, "session", "session", null), 400, "wiki_class_key");

        // Без токена — 401 (контракт), а не NRE на claim.
        ((IStatusCodeActionResult)AnonymousController().Journal(null, null, null, null)).StatusCode.Should().Be(401);
    }

    // Ручка отдаёт то же окно, что служба, — с именем источника и полем окна.
    [Fact]
    public void Ручка_ОтдаётЗаписиНовыеСверху_СИменемИсточникаОКлассом()
    {
        _sessions.Known["chat-1"] = new Session { Id = "chat-1", OwnerId = User, Name = "Разговор о сборке" };
        Log("apply", "common", ["Общее/A.md"], "session:chat-1", "keeper", WikiPackage.DecisionAuto);
        Log("retract", "common", ["Общее/A.md"], "session:chat-1", "user");

        var dto = ((OkObjectResult)Controller().Journal("common", null, null, 50)).Value
            .Should().BeAssignableTo<WikiJournalDto>().Which;
        dto.Take.Should().Be(50);
        dto.Entries.Should().HaveCount(2);
        dto.Entries[0].Op.Should().Be("retract");
        dto.Entries[0].SourceName.Should().Be("Разговор о сборке");
        dto.Entries[0].Origin.Should().Be("session");
        dto.Entries[1].Op.Should().Be("apply");
        dto.Entries[1].Policy.Should().Be("auto");

        // Фильтр по разделу — по ключу, а не по пути.
        ((OkObjectResult)Controller().Journal("personal", null, null, null)).Value
            .Should().BeAssignableTo<WikiJournalDto>().Which.Entries.Should().BeEmpty();
    }

    // ─── 5. take выше потолка урезается, а не отказ ─────────────────────────

    [Fact]
    public void TakeВышеПотолка_УрезаетсяДоMaxTake()
    {
        WikiJournalReader.ClampTake(null).Should().Be(WikiJournalReader.DefaultTake);
        WikiJournalReader.ClampTake(50).Should().Be(50);
        WikiJournalReader.ClampTake(0).Should().Be(1);
        WikiJournalReader.ClampTake(-7).Should().Be(1);
        WikiJournalReader.ClampTake(5_000).Should().Be(WikiJournalReader.MaxTake);

        var sb = new StringBuilder();
        for (var i = 1; i <= 1_200; i++)
            sb.Append(FakeLine(i)).Append('\n');
        WriteLog(sb.ToString());

        var res = Read(Any() with { Take = 5_000 });
        res.Take.Should().Be(WikiJournalReader.MaxTake, "окно над потолком — обрезка, а не отказ");
        res.LinesRead.Should().Be(WikiJournalReader.MaxTake);
        res.Entries.Should().HaveCount(WikiJournalReader.MaxTake);
    }

    // ─── Построение ─────────────────────────────────────────────────────────

    private string Root() => WikiPaths.Root(_dir, User);
    private string LogPath() => Path.Combine(WikiPaths.Keeper(_dir, User), "log.jsonl");

    // Журнал пишется на тот же путь, что и у Хранителя, — каталог создаётся заранее:
    // большой файл в этих тестах ставится прямо, а не построчным дописыванием.
    private void WriteLog(string text)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(LogPath())!);
        File.WriteAllText(LogPath(), text, new UTF8Encoding(false));
    }

    private WikiJournalReader.Result Read(WikiJournalReader.Query q) => _reader.Read(User, q);

    /// <summary>Запрос без фильтров и со своим окном.</summary>
    private static WikiJournalReader.Query Any() => new(null, null, null, null);

    private void Log(string op, string section, IReadOnlyList<string> pages, string? source, string actor,
        string? policy = null, IReadOnlyList<string>? packages = null) =>
        WikiManifest.AppendLog(Root(), op, section, pages, source, actor, policy, packages);

    // Строка той же формы, что пишет журнал, — для наполнения большого файла.
    private static string FakeLine(int i) =>
        $$"""{"ts":"2026-10-01T00:{{(i / 60) % 60:D2}}:{{i % 60:D2}}+00:00","op":"relink","section":"common","pages":[],"source":null,"actor":"keeper","policy":null,"packages":null}""";

    private Project CreateProject(string name, string owner)
    {
        var repo = Path.Combine(_dir, "repo", owner, name);
        Directory.CreateDirectory(repo);
        return _projects.Create(name, repo, owner, owner);
    }

    // Пакет в своём корне, доведённый до статуса разрешёнными переходами стора.
    private string NewPackage(string section, string status, string origin, string refPart,
        params WikiPackage.Operation[] ops)
    {
        var pkg = new WikiPackage
        {
            Id = WikiPackageStore.NewId(),
            Section = section,
            Sources = [new WikiPackage.SourceRef(origin, refPart)],
            Operations = ops,
            Status = WikiPackage.StatusChecking,
        };
        WikiPackageStore.Create(Root(), pkg).Ok.Should().BeTrue();
        var steps = status switch
        {
            WikiPackage.StatusChecking => Array.Empty<string>(),
            WikiPackage.StatusApplied => new[] { WikiPackage.StatusProposed, WikiPackage.StatusApplying, WikiPackage.StatusApplied },
            WikiPackage.StatusReverted => new[] { WikiPackage.StatusProposed, WikiPackage.StatusApplying, WikiPackage.StatusApplied, WikiPackage.StatusReverted },
            _ => new[] { status },
        };
        foreach (var step in steps)
            WikiPackageStore.Transition(Root(), pkg.Id, step).Ok.Should().BeTrue($"{status}: {step}");
        return pkg.Id;
    }

    // Класс ставится из источника пакета и op — как его ставит код (своей строки класса
    // ShapeErrors не допускает).
    private static WikiPackage.Operation Op(string origin, string op, string decision, string page) => new()
    {
        Op = op,
        Page = page,
        Text = "утверждение из источника",
        Target = "прежнее утверждение",
        Class = WikiPackage.ClassKey(origin, op),
        Decision = decision,
        Reason = decision == WikiPackage.DecisionInbox ? "замещает действующее утверждение" : null,
        BaseHashes = new Dictionary<string, string> { [page] = Hash },
    };

    private static void AssertCode(IActionResult result, int status, string code)
    {
        var obj = result.Should().BeAssignableTo<ObjectResult>($"{status} с телом отказа").Which;
        obj.StatusCode.Should().Be(status);
        JsonDocument.Parse(JsonSerializer.Serialize(obj.Value)).RootElement
            .GetProperty("code").GetString().Should().Be(code);
    }

    private WikiController Controller(IFeatureFlagGate? flags = null, TimeProvider? time = null)
    {
        var http = new DefaultHttpContext();
        http.User = new ClaimsPrincipal(new ClaimsIdentity([new Claim(JwtRegisteredClaimNames.Sub, User)], "test"));
        var keeper = new WikiKeeper(_notes, _config);
        var lint = new WikiLintService(_notes, keeper, new NoSpheres(), _config, NullLogger<WikiLintService>.Instance);
        var (capture, ingest) = IngestGraph(keeper);
        return new WikiController(keeper, _projects, new NoSpheres(), lint, _reader, flags ?? new FlagOn(), _config, capture, ingest, null!, null!, time)
        {
            ControllerContext = new ControllerContext { HttpContext = http },
        };
    }

    private sealed class FixedTime(DateTimeOffset now) : TimeProvider
    {
        public override DateTimeOffset GetUtcNow() => now;
    }

    private WikiController AnonymousController()
    {
        var http = new DefaultHttpContext(); // User без идентичности — путь боя без токена
        var keeper = new WikiKeeper(_notes, _config);
        var lint = new WikiLintService(_notes, keeper, new NoSpheres(), _config, NullLogger<WikiLintService>.Instance);
        var (capture, ingest) = IngestGraph(keeper);
        return new WikiController(keeper, _projects, new NoSpheres(), lint, _reader, new FlagOn(), _config, capture, ingest, null!, null!)
        {
            ControllerContext = new ControllerContext { HttpContext = http },
        };
    }

    // S7b0b: конструктор контроллера держит захват и очередь разбора. Эти тесты их не зовут
    // (свои сценарии разбора — в WikiIngestNoteTests); экземпляры нужны, чтобы резолвился
    // конструктор. Модель — отказная: если что-то позвал — пусть будет видно.
    private (WikiSourceCapture, WikiIngestService) IngestGraph(WikiKeeper keeper)
    {
        var apply = new WikiApplyService(_notes, keeper, new NoSpheres(), _config);
        return (
            new WikiSourceCapture(_notes, _projects, _sessions, _config, keeper),
            new WikiIngestService(new NoopCheapRunner(), new NoSpheres(), apply, _config));
    }

    private sealed class NoopCheapRunner : ICheapTextRunner
    {
        private static Task<T> Throw<T>(string actionKey) =>
            Task.FromException<T>(new InvalidOperationException("ИИ-действие не ожидалось: " + actionKey));

        public bool UsesLocal(string actionKey) => false;
        public bool HasFreeRoute(string actionKey) => false;
        public bool HasRoute(string actionKey) => false;
        public string DescribeRoute(string actionKey, string? fallbackModel) => "none";
        public Task<string> RunAsync(string actionKey, string prompt, string? fallbackModel = null,
            string? ownerId = null, object? jsonFormat = null, CancellationToken ct = default) =>
            Throw<string>(actionKey);
        public Task<string?> RunLocalOrChosenAsync(string actionKey, string prompt, string? ownerId = null,
            object? jsonFormat = null, CancellationToken ct = default) =>
            Throw<string?>(actionKey);
        public Task<OneShotResult> RunDetailedAsync(string actionKey, string prompt,
            string? fallbackModel = null, string? ownerId = null, TimeSpan? timeout = null,
            int? maxTokens = null, object? jsonFormat = null, CancellationToken ct = default) =>
            Throw<OneShotResult>(actionKey);
    }

    private sealed class FlagOn : IFeatureFlagGate
    {
        public bool IsEnabled(string userId, string key) => key == FeatureFlagKeys.LlmWiki;
    }

    private sealed class FlagOff : IFeatureFlagGate
    {
        public bool IsEnabled(string userId, string key) => false;
    }

    private sealed class NoSpheres : ISphereDirectory
    {
        public string? SphereOf(string ownerId, string projectId) => null;
        public IReadOnlyList<string> ProjectsOf(string ownerId, string sphereId) => [];
        public bool Enabled(string ownerId) => false;
        public string? SphereName(string ownerId, string sphereId) => null;
        public string? CharterOf(string ownerId, string sphereId) => null;
    }

    private sealed class SessionsStub : ISessionDirectory
    {
        public readonly Dictionary<string, Session> Known = new();
        public Session? GetById(string id) => Known.TryGetValue(id, out var s) ? s : null;
        public IReadOnlyCollection<Session> GetAll() => Known.Values;
        public string? ResolveOwnerId(Session s) => s.OwnerId;
        public Task<IReadOnlyList<StoredMessage>> GetHistoryAsync(string sessionId) =>
            Task.FromResult<IReadOnlyList<StoredMessage>>([]);
        public bool SetWikiMark(string sessionId, string? mark) => Known.ContainsKey(sessionId);
        public bool HasPendingMessage(string sessionId) => false;
    }

    // ─── B4b (ADR-038, предохранитель 4): overrodeHuman читается и даёт фильтр «ИИ поменял моё» ───

    [Fact]
    public void OverrodeHuman_ПисьмоЧтениеИФильтр()
    {
        // Мутация «читатель не видит поле» (убрать разбор overrodeHuman в ParseLine): Be(true) и
        // фильтр краснеют. Мутация «фильтр не фильтрует» — HaveCount(1) краснеет.
        WikiManifest.AppendLog(Root(), "apply", "common", ["Общее/А.md"], "session:c1", "keeper", "auto", overrodeHuman: true);
        WikiManifest.AppendLog(Root(), "apply", "common", ["Общее/Б.md"], "session:c2", "keeper", "auto");

        var all = Read(Any());
        all.Entries.Should().HaveCount(2);
        all.Entries.Single(e => e.Pages.Contains("Общее/А.md")).OverrodeHuman.Should().BeTrue();
        all.Entries.Single(e => e.Pages.Contains("Общее/Б.md")).OverrodeHuman.Should().BeFalse("поля нет — признака нет");

        var filtered = Read(new WikiJournalReader.Query(null, null, null, null, OverrodeHuman: true));
        filtered.Entries.Should().ContainSingle().Which.Pages.Should().Equal("Общее/А.md");
    }

    [Fact]
    public void OverrodeHuman_НеTrue_ПризнакомНеСчитается()
    {
        WriteLog("""{"ts":"2026-10-01T00:00:00+00:00","op":"apply","section":"common","pages":["Общее/А.md"],"source":"session:c1","actor":"keeper","policy":"auto","packages":null,"overrodeHuman":false}""" + "\n");

        Read(Any()).Entries.Single().OverrodeHuman.Should().BeFalse();
    }

    // ─── B6 (находки В2/В5): REST журнала — фильтр overrodeHuman и вид действия ───

    private static WikiPackage.Operation HumanTargetOp(string op, string decision, string page) =>
        Op(WikiGate.OriginSession, op, decision, page) with
        {
            Class = WikiPackage.ClassKey(WikiGate.OriginSession, op, humanTarget: true),
        };

    [Fact]
    public void Ручка_OverrodeHuman_ФильтрПолеИВидДействия_СтарыеСтрокиБезПризнака()
    {
        // Мутации (по одной): убрать overrodeHuman из Query в контроллере — фильтр не сужает
        // (HaveCount(2) краснеет); подменить KindDisputed на KindReplaced — "disputed" краснеет;
        // убрать OverrodeKind из DTO-проекции — "replaced" краснеет.
        NewPackage("common", WikiPackage.StatusApplied, WikiGate.OriginSession, "session:rep",
            HumanTargetOp(WikiPackage.OpSupersede, WikiPackage.DecisionAuto, "Общее/А.md"));
        NewPackage("common", WikiPackage.StatusApplied, WikiGate.OriginSession, "session:dis",
            HumanTargetOp(WikiPackage.OpConflict, WikiPackage.DecisionAuto, "Общее/Б.md"));
        NewPackage("common", WikiPackage.StatusApplied, WikiGate.OriginSession, "session:plain",
            Op(WikiGate.OriginSession, WikiPackage.OpAppend, WikiPackage.DecisionAuto, "Общее/В.md"));
        WikiManifest.AppendLog(Root(), "apply", "common", ["Общее/А.md"], "session:rep", "keeper", "auto", overrodeHuman: true);
        WikiManifest.AppendLog(Root(), "apply", "common", ["Общее/Б.md"], "session:dis", "keeper", "auto", overrodeHuman: true);
        WikiManifest.AppendLog(Root(), "apply", "common", ["Общее/В.md"], "session:plain", "keeper", "auto");
        // Старая строка без поля overrodeHuman вовсе.
        Log("apply", "common", ["Общее/Г.md"], null, "keeper", WikiPackage.DecisionAuto);

        var all = (WikiJournalDto)((OkObjectResult)Controller().Journal(null, null, null, null)).Value!;
        all.Entries.Should().HaveCount(4, "без фильтра виден весь журнал");
        var a = all.Entries.Single(e => e.Pages.Contains("Общее/А.md"));
        (a.OverrodeHuman, a.OverrodeKind).Should().Be((true, "replaced"));
        var b = all.Entries.Single(e => e.Pages.Contains("Общее/Б.md"));
        (b.OverrodeHuman, b.OverrodeKind).Should().Be((true, "disputed"));
        var v = all.Entries.Single(e => e.Pages.Contains("Общее/В.md"));
        (v.OverrodeHuman, v.OverrodeKind).Should().Be((false, null));
        var g = all.Entries.Single(e => e.Pages.Contains("Общее/Г.md"));
        (g.OverrodeHuman, g.OverrodeKind).Should().Be((false, null), "старая строка: признака нет, ничего не падает");

        var filtered = (WikiJournalDto)((OkObjectResult)Controller().Journal(null, null, null, null, overrodeHuman: true)).Value!;
        filtered.Entries.Should().HaveCount(2);
        filtered.Entries.Select(e => e.OverrodeKind).Should().BeEquivalentTo(["replaced", "disputed"]);
    }

    [Fact]
    public void Ручка_OverrodeHuman_РешилЧеловекИзВходящих_ВидаНет()
    {
        // Операция `…@human`, принятая человеком (decision=inbox), — не «ИИ поменял»: вид не ставится.
        NewPackage("common", WikiPackage.StatusApplied, WikiGate.OriginSession, "session:inb",
            HumanTargetOp(WikiPackage.OpSupersede, WikiPackage.DecisionInbox, "Общее/А.md"));
        WikiManifest.AppendLog(Root(), "apply", "common", ["Общее/А.md"], "session:inb", "keeper", "inbox", overrodeHuman: true);

        var dto = (WikiJournalDto)((OkObjectResult)Controller().Journal(null, null, null, null)).Value!;
        dto.Entries.Single().OverrodeKind.Should().BeNull();
    }

    // ─── SV1-В: метка «ИИ заменил моё» и контракт чтения страницы ───

    private const string OverridePage = "Общее/А.md";

    private void WritePage(string key, string text)
    {
        var full = Path.Combine(WikiPaths.Pages(_dir, User), key);
        Directory.CreateDirectory(Path.GetDirectoryName(full)!);
        File.WriteAllText(full, text, new UTF8Encoding(false));
    }

    private static JsonElement Json(object? value) => JsonDocument.Parse(JsonSerializer.Serialize(value, new JsonSerializerOptions(JsonSerializerDefaults.Web))).RootElement;

    private static WikiPackage.Operation OverrideOp(string op, string page, bool humanTarget, string text, string target) =>
        Op(WikiGate.OriginSession, op, WikiPackage.DecisionAuto, page) with
        {
            Text = text,
            Target = target,
            Class = WikiPackage.ClassKey(WikiGate.OriginSession, op, humanTarget),
        };

    private JsonElement PageOf(TimeProvider time) =>
        Json(((OkObjectResult)Controller(time: time).Page("common", OverridePage)).Value);

    [Fact]
    public void Страница_Overrides_ПараИПакет_ОкноЧетырнадцатиДней_ЗаменаИИНеВходит()
    {
        // Мутации: убрать фильтр @human (IsAutoOverrideOfHuman → true) — «замена ИИ» попадает в
        // overrides, Count краснеет; окно >= since → > since — граница ровно 14 дней краснеет.
        WritePage(OverridePage, "# А\n");
        var human = NewPackage("common", WikiPackage.StatusApplied, WikiGate.OriginSession, "session:h",
            OverrideOp(WikiPackage.OpSupersede, OverridePage, true, "Новая формулировка.[^s1]", "Старая формулировка человека"),
            // Замена ИИ-утверждения в том же пакете и на той же странице: в overrides не входит.
            OverrideOp(WikiPackage.OpSupersede, OverridePage, false, "Замена ИИ.", "Прежнее утверждение ИИ"));
        var other = NewPackage("common", WikiPackage.StatusApplied, WikiGate.OriginSession, "session:other",
            OverrideOp(WikiPackage.OpConflict, "Общее/Б.md", true, "Спор на другой странице.", "Чужое"));
        var disputed = NewPackage("common", WikiPackage.StatusApplied, WikiGate.OriginSession, "session:d",
            OverrideOp(WikiPackage.OpConflict, OverridePage, true, "Оспорено ИИ.", "Утверждение человека"));
        WikiManifest.AppendLog(Root(), "apply", "common", [OverridePage], "session:h", "keeper", "auto", [human], overrodeHuman: true);
        WikiManifest.AppendLog(Root(), "apply", "common", ["Общее/Б.md"], "session:other", "keeper", "auto", [other], overrodeHuman: true);
        // Старая строка без packages: пакет находится склейкой по источнику.
        WikiManifest.AppendLog(Root(), "apply", "common", [OverridePage], "session:d", "keeper", "auto", overrodeHuman: true);

        var page = PageOf(new FixedTime(DateTimeOffset.UtcNow.AddMinutes(1)));
        var items = page.GetProperty("overrides").EnumerateArray().ToList();
        items.Should().HaveCount(2, "только @human на этой странице; замена ИИ и чужая страница не входят");
        var byPkg = items.ToDictionary(i => i.GetProperty("packageId").GetString()!);
        var rep = byPkg[human];
        rep.GetProperty("op").GetString().Should().Be("supersede");
        rep.GetProperty("statement").GetString().Should().Be("Новая формулировка.", "ссылки на сноски срезаны");
        rep.GetProperty("previous").ValueKind.Should().Be(JsonValueKind.Null, "в «Истории» страницы строки нет — пара previous не отдаётся, метка остаётся");
        byPkg[disputed].GetProperty("op").GetString().Should().Be("conflict");

        // Через 15 дней — пусто: метка живёт 14 дней и состояния не имеет.
        PageOf(new FixedTime(DateTimeOffset.UtcNow.AddDays(15))).GetProperty("overrides").GetArrayLength().Should().Be(0);
    }

    [Fact]
    public void Страница_Overrides_ГраницаОкна_РовноЧетырнадцатьДнейВключительно()
    {
        WritePage(OverridePage, "# А\n");
        var id = NewPackage("common", WikiPackage.StatusApplied, WikiGate.OriginSession, "session:h",
            OverrideOp(WikiPackage.OpSupersede, OverridePage, true, "Новое.", "Старое"));
        var ts = DateTimeOffset.Parse("2026-10-01T10:00:00+00:00");
        WriteLog($$"""{"ts":"{{ts:O}}","op":"apply","section":"common","pages":["{{OverridePage}}"],"source":"session:h","actor":"keeper","policy":"auto","packages":["{{id}}"],"overrodeHuman":true}""" + "\n");

        PageOf(new FixedTime(ts.AddDays(14))).GetProperty("overrides").GetArrayLength().Should().Be(1, "окно [now-14д, now] — граница внутри");
        PageOf(new FixedTime(ts.AddDays(14).AddSeconds(1))).GetProperty("overrides").GetArrayLength().Should().Be(0);
    }

    [Fact]
    public void Страница_Авторство_Сноски_ИКаталог()
    {
        const string card = "---\ntype: source\nsummary: к\norigin: human\nref: x:1\nhash: h\ncaptured: 2026-11-02\nstatus: active\n---\n\n# Моя заметка\n";
        // Человеческая сноска живёт ТОЛЬКО в «Истории» (ссылка из неё): авторство — по действующим.
        const string body = "---\ntype: entity\nsummary: с\nstatus: active\n---\n\n# А\n\n## Сводка\n- Факт.[^s1]\n\n## Хронология\n\n## Противоречия\n\n## История\n- Снято.[^s2]\n\n[^s1]: [[Нет карточки]] — «цитата номер один»\n[^s2]: [[Моя заметка]] — «цитата номер два»\n";
        WritePage(OverridePage, body);
        WritePage("Общее/Источники/Моя заметка.md", card);

        var page = PageOf(new FixedTime(DateTimeOffset.UtcNow));
        page.GetProperty("authorship").GetString().Should().Be("ai", "human-сноска только в «Истории» не считается");
        var foots = page.GetProperty("footnotes").EnumerateArray().ToList();
        foots.Should().HaveCount(2);
        foots[0].GetProperty("label").GetString().Should().Be("s1");
        foots[0].GetProperty("card").GetString().Should().Be("Нет карточки");
        foots[0].GetProperty("origin").ValueKind.Should().Be(JsonValueKind.Null, "карточки нет — origin null");
        foots[1].GetProperty("origin").GetString().Should().Be("human");
        foots[1].GetProperty("captured").GetString().Should().Be("2026-11-02");
        foots[0].GetProperty("cardPage").ValueKind.Should().Be(JsonValueKind.Null, "карточку не нашли — cardPage null");
        foots[1].GetProperty("cardPage").GetString().Should().Be("Общее/Источники/Моя заметка.md", "pageKey карточки для GET /api/wiki/page; card остаётся заголовком");
        foots[1].GetProperty("card").GetString().Should().Be("Моя заметка");

        var catalog = (WikiCatalogDto)((OkObjectResult)Controller().Section("common")).Value!;
        catalog.Pages.Single(p => p.PageKey == OverridePage).Authorship.Should().Be("ai");
        catalog.Pages.Single(p => p.Type == "source").Authorship.Should().BeNull("у карточки источника авторства нет");
    }

    [Fact]
    public void Страница_Overrides_ЖурналДлиннееТысячиСтрок_МеткаДесятидневнойДавностиЖива()
    {
        // Мутация: вернуть чтение через Read(…, MaxTake) — метка выпадает за хвост в 1000 строк, тест краснеет.
        WritePage(OverridePage, "# А\n");
        var id = NewPackage("common", WikiPackage.StatusApplied, WikiGate.OriginSession, "session:h",
            OverrideOp(WikiPackage.OpSupersede, OverridePage, true, "Новое.", "Старое"));
        var now = DateTimeOffset.Parse("2026-11-02T10:00:00+00:00");
        var sb = new StringBuilder();
        sb.Append($$"""{"ts":"{{now.AddDays(-10):O}}","op":"apply","section":"common","pages":["{{OverridePage}}"],"source":"session:h","actor":"keeper","policy":"auto","packages":["{{id}}"],"overrodeHuman":true}""" + "\n");
        for (var i = 0; i < 1100; i++)
            sb.Append($$"""{"ts":"{{now.AddDays(-5):O}}","op":"apply","section":"common","pages":["Общее/Б.md"],"source":"session:f{{i}}","actor":"keeper","policy":"auto"}""" + "\n");
        WriteLog(sb.ToString());

        PageOf(new FixedTime(now)).GetProperty("overrides").GetArrayLength().Should().Be(1, "окно меток — по времени, а не по хвосту журнала");
    }

    [Fact]
    public void Страница_Overrides_СтрокаИсторииДлиннееЦели_PreviousСовпадаетСНейИПроходитRestore()
    {
        // Мутация: previous = цель модели (StripFootnoteRefs(op.Target)) вместо строки «Истории» — тест краснеет.
        const string historyLine = "- **Старая** формулировка человека, подробнее цели.[^s1]";
        const string card = "---\ntype: source\nsummary: к\norigin: human\nref: x:1\nhash: h\ncaptured: 2026-11-02\nstatus: active\n---\n\n# Моя заметка\n";
        const string body = "---\ntype: entity\nsummary: с\nstatus: active\n---\n\n# А\n\n## Сводка\n- Новая формулировка.\n\n## Хронология\n\n## Противоречия\n\n## История\n" + historyLine + "\n\n[^s1]: [[Моя заметка]] — «цитата»\n";
        WritePage(OverridePage, body);
        WritePage("Общее/Источники/Моя заметка.md", card);
        var id = NewPackage("common", WikiPackage.StatusApplied, WikiGate.OriginSession, "session:h",
            OverrideOp(WikiPackage.OpSupersede, OverridePage, true, "Новая формулировка.", "Старая формулировка человека"));
        WikiManifest.AppendLog(Root(), "apply", "common", [OverridePage], "session:h", "keeper", "auto", [id], overrodeHuman: true);

        var previous = PageOf(new FixedTime(DateTimeOffset.UtcNow.AddMinutes(1)))
            .GetProperty("overrides")[0].GetProperty("previous").GetString();
        previous.Should().Be(historyLine, "previous — фактическая строка «Истории»");

        var model = WikiPage.Parse(body).Model!;
        var state = new List<WikiGate.Draft> { new("Общее/Источники/Моя заметка.md", card) };
        var (cardRef, error) = WikiHumanRender.ResolveRestoreCard(state, model, WikiHumanEditPlanner.Normalize(previous!));
        error.Should().BeNull("restore по previous не даёт «в «Истории» нет такой формулировки»");
        cardRef.Should().Be("x:1");
    }

    private const string TargetBody = "---\ntype: entity\nsummary: с\nstatus: active\n---\n\n# А\n\n## Сводка\n- **Срок** сдачи — пятница, по словам Ивана.[^s1]\n\n## Хронология\n\n## Противоречия\n- ИИ: срок сдачи — понедельник.\n\n## История\n- Срок сдачи — среда.\n\n[^s1]: [[Нет]] — «цитата»\n";

    private JsonElement OverrideOf(string op, string target, string body = TargetBody)
    {
        WritePage(OverridePage, body);
        var id = NewPackage("common", WikiPackage.StatusApplied, WikiGate.OriginSession, "session:t",
            OverrideOp(op, OverridePage, true, "ИИ: срок сдачи — понедельник.", target));
        WikiManifest.AppendLog(Root(), "apply", "common", [OverridePage], "session:t", "keeper", "auto", [id], overrodeHuman: true);
        return PageOf(new FixedTime(DateTimeOffset.UtcNow.AddMinutes(1))).GetProperty("overrides")[0];
    }

    [Fact]
    public void Страница_Overrides_СпорПоЧеловеческомуУтверждению_TargetЖиваяСтрока_PreviousNull()
    {
        // Мутация: убрать ResolveLiveLine (target = null) — тест краснеет.
        var o = OverrideOf(WikiPackage.OpConflict, "Срок сдачи — пятница");
        o.GetProperty("target").GetString().Should().Be("- **Срок** сдачи — пятница, по словам Ивана.[^s1]");
        o.GetProperty("previous").ValueKind.Should().Be(JsonValueKind.Null);
    }

    [Fact]
    public void Страница_Overrides_СпорЦельВыдержкойСРазметкой_TargetФактическаяСтрокаСекции()
    {
        var o = OverrideOf(WikiPackage.OpConflict, "**Срок** сдачи — пятница[^s1]");
        o.GetProperty("target").GetString().Should().Be("- **Срок** сдачи — пятница, по словам Ивана.[^s1]");
    }

    [Fact]
    public void Страница_Overrides_СпорЦельНеНайдена_TargetNull_История_НеИщется()
    {
        OverrideOf(WikiPackage.OpConflict, "Совсем другое утверждение").GetProperty("target").ValueKind.Should().Be(JsonValueKind.Null);
        // Строка лежит только в «Истории» — это не живое утверждение.
        OverrideOf(WikiPackage.OpConflict, "Срок сдачи — среда").GetProperty("target").ValueKind.Should().Be(JsonValueKind.Null);
    }

    [Fact]
    public void Страница_Overrides_СпорЦельТолькоВЗаметках_TargetNull()
    {
        // Мутация: убрать фильтр AssertionSectionNames в ResolveLiveLine — тест краснеет.
        const string body = "---\ntype: entity\nsummary: с\nstatus: active\n---\n\n# А\n\n## Сводка\n- Другое.[^s1]\n\n## Хронология\n\n## Противоречия\n\n## История\n\n## Заметки\n- Срок сдачи — пятница (запись человека).\n\n[^s1]: [[Нет]] — «цитата»\n";
        OverrideOf(WikiPackage.OpConflict, "Срок сдачи — пятница", body).GetProperty("target").ValueKind.Should().Be(JsonValueKind.Null);
    }

    [Fact]
    public void Страница_Overrides_СпорЦельЦитируетсяТолькоДовеИИ_TargetNull()
    {
        // Мутация: убрать пропуск строк, совпадающих со statement — target встаёт на довод ИИ, тест краснеет.
        const string body = "---\ntype: entity\nsummary: с\nstatus: active\n---\n\n# А\n\n## Сводка\n- Другое.[^s1]\n\n## Хронология\n\n## Противоречия\n- ИИ: срок сдачи — понедельник. Человек писал: срок сдачи — пятница.\n\n## История\n\n[^s1]: [[Нет]] — «цитата»\n";
        OverrideOf(WikiPackage.OpConflict, "срок сдачи — пятница", body).GetProperty("target").ValueKind.Should().Be(JsonValueKind.Null);
    }

    [Fact]
    public void Страница_Overrides_Supersede_TargetNull_PreviousКакРаньше()
    {
        var o = OverrideOf(WikiPackage.OpSupersede, "Срок сдачи — среда");
        o.GetProperty("target").ValueKind.Should().Be(JsonValueKind.Null);
        o.GetProperty("previous").GetString().Should().Be("- Срок сдачи — среда.");
    }

    private const string ReturnedBody = "---\ntype: entity\nsummary: с\nstatus: active\n---\n\n# А\n\n## Сводка\n- {0}\n\n## Хронология\n\n## Противоречия\n\n## История\n\n[^s1]: [[Нет]] — «цитата»\n";

    [Fact]
    public void Страница_Overrides_ЗамениУжеВернулиRestore_МеткиНет()
    {
        // Мутация: убрать вычитание по restore (условие returned.Any(...) в PageOverrides) — тест краснеет.
        // Текст ИИ намеренно остаётся на странице: отсев должен сработать именно по строке restore.
        WritePage(OverridePage, string.Format(ReturnedBody, "Новая формулировка ИИ.[^s1]"));
        var ai = NewPackage("common", WikiPackage.StatusApplied, WikiGate.OriginSession, "session:h",
            OverrideOp(WikiPackage.OpSupersede, OverridePage, true, "Новая формулировка ИИ.[^s1]", "Старая формулировка человека"));
        WikiManifest.AppendLog(Root(), "apply", "common", [OverridePage], "session:h", "keeper", "auto", [ai], overrodeHuman: true);
        PageOf(new FixedTime(DateTimeOffset.UtcNow.AddMinutes(1))).GetProperty("overrides").GetArrayLength()
            .Should().Be(1, "до «Вернуть мою» метка есть");

        var back = OverrideOp(WikiPackage.OpSupersede, OverridePage, false, "Старая формулировка человека", "Новая формулировка ИИ.") with
        {
            Class = WikiPackage.ClassKey(WikiGate.OriginHuman, WikiPackage.OpSupersede),
        };
        var made = WikiPackageStore.Create(Root(), new WikiPackage
        {
            Id = WikiPackageStore.NewId(),
            Author = WikiPackage.AuthorHuman,
            Action = WikiPackage.ActionRestore,
            Section = "common",
            Sources = [new WikiPackage.SourceRef(WikiGate.OriginHuman, "x:1")],
            Operations = [back],
            Status = WikiPackage.StatusChecking,
        });
        made.Ok.Should().BeTrue(made.Reason);
        WikiManifest.AppendLog(Root(), "restore", "common", [OverridePage], "x:1", "user");

        PageOf(new FixedTime(DateTimeOffset.UtcNow.AddMinutes(1))).GetProperty("overrides").GetArrayLength()
            .Should().Be(0, "формулировку вернули — метка не действует");
    }

    [Fact]
    public void Журнал_OverridePageKey_СтраницаЗамены_НеPages0_ИПризнакВозврата()
    {
        // Мутация: брать Pages[0] вместо страницы замены (overrides.FirstOrDefault()?.Page в JoinWithPackages) —
        // тест краснеет на OverridePageKey; убрать IsReverted — краснеет на OverrideReverted после restore.
        const string first = "Общее/А.md", second = "Общее/Б.md";
        var ai = NewPackage("common", WikiPackage.StatusApplied, WikiGate.OriginSession, "session:two",
            Op(WikiGate.OriginSession, WikiPackage.OpAppend, WikiPackage.DecisionAuto, first),
            OverrideOp(WikiPackage.OpSupersede, second, true, "Новая формулировка ИИ.[^s1]", "Старая формулировка человека"));
        WikiManifest.AppendLog(Root(), "apply", "common", [first, second], "session:two", "keeper", "auto", [ai], overrodeHuman: true);
        // Пакет без замены — оба поля пустые.
        NewPackage("common", WikiPackage.StatusApplied, WikiGate.OriginSession, "session:plain",
            Op(WikiGate.OriginSession, WikiPackage.OpAppend, WikiPackage.DecisionAuto, first));
        WikiManifest.AppendLog(Root(), "apply", "common", [first], "session:plain", "keeper", "auto");

        var before = Read(Any()).Entries;
        var e = before.Single(x => x.Source == "session:two");
        e.OverridePageKey.Should().Be(second, "страница замены — вторая, а не Pages[0]");
        e.OverrideReverted.Should().BeFalse("до «Вернуть мою» замена действует");
        var plain = before.Single(x => x.Source == "session:plain");
        (plain.OverridePageKey, plain.OverrideReverted).Should().Be((null, false));

        var back = OverrideOp(WikiPackage.OpSupersede, second, false, "Старая формулировка человека", "Новая формулировка ИИ.") with
        {
            Class = WikiPackage.ClassKey(WikiGate.OriginHuman, WikiPackage.OpSupersede),
        };
        WikiPackageStore.Create(Root(), new WikiPackage
        {
            Id = WikiPackageStore.NewId(),
            Author = WikiPackage.AuthorHuman,
            Action = WikiPackage.ActionRestore,
            Section = "common",
            Sources = [new WikiPackage.SourceRef(WikiGate.OriginHuman, "x:2")],
            Operations = [back],
            Status = WikiPackage.StatusChecking,
        }).Ok.Should().BeTrue();
        WikiManifest.AppendLog(Root(), "restore", "common", [second], "x:2", "user");

        var after = Read(Any()).Entries.Single(x => x.Source == "session:two");
        (after.OverridePageKey, after.OverrideReverted).Should().Be((second, true));
    }

    [Theory]
    [InlineData("Общее/А.md", true)]
    [InlineData("Общее/Б.md", false)]
    public void Журнал_OverrideReverted_СчитаетсяПостранично_ПоСтраницеOverridePageKey(string restoredPage, bool expectedReverted)
    {
        // Мутация: в IsReverted убрать фильтр `o.Page == page` (вернуть пакетную проверку All по всем
        // заменам пакета) — вариант «restore на А» краснеет (Б не возвращена); заменить All на Any по
        // пакету — краснеет вариант «restore на Б» (OverridePageKey=А, а возврат на другой странице).
        const string a = "Общее/А.md", b = "Общее/Б.md";
        var ai = NewPackage("common", WikiPackage.StatusApplied, WikiGate.OriginSession, "session:two-pages",
            OverrideOp(WikiPackage.OpSupersede, a, true, "Формулировка ИИ про А.[^s1]", "Старая про А"),
            OverrideOp(WikiPackage.OpSupersede, b, true, "Формулировка ИИ про Б.[^s2]", "Старая про Б"));
        WikiManifest.AppendLog(Root(), "apply", "common", [a, b], "session:two-pages", "keeper", "auto", [ai], overrodeHuman: true);

        var aiText = restoredPage == a ? "Формулировка ИИ про А." : "Формулировка ИИ про Б.";
        var back = OverrideOp(WikiPackage.OpSupersede, restoredPage, false, "Старая формулировка человека", aiText) with
        {
            Class = WikiPackage.ClassKey(WikiGate.OriginHuman, WikiPackage.OpSupersede),
        };
        WikiPackageStore.Create(Root(), new WikiPackage
        {
            Id = WikiPackageStore.NewId(),
            Author = WikiPackage.AuthorHuman,
            Action = WikiPackage.ActionRestore,
            Section = "common",
            Sources = [new WikiPackage.SourceRef(WikiGate.OriginHuman, "x:3")],
            Operations = [back],
            Status = WikiPackage.StatusChecking,
        }).Ok.Should().BeTrue();
        WikiManifest.AppendLog(Root(), "restore", "common", [restoredPage], "x:3", "user");

        var e = Read(Any()).Entries.Single(x => x.Source == "session:two-pages");
        (e.OverridePageKey, e.OverrideReverted).Should().Be((a, expectedReverted));
    }

    [Fact]
    public void Страница_Overrides_ТекстаИИНетСредиДействующих_МеткиНет()
    {
        // Мутация: убрать проверку active (страховку) в PageOverrides — тест краснеет.
        WritePage(OverridePage, string.Format(ReturnedBody, "Совсем другое утверждение."));
        var ai = NewPackage("common", WikiPackage.StatusApplied, WikiGate.OriginSession, "session:h",
            OverrideOp(WikiPackage.OpSupersede, OverridePage, true, "Новая формулировка ИИ.[^s1]", "Старая формулировка человека"));
        WikiManifest.AppendLog(Root(), "apply", "common", [OverridePage], "session:h", "keeper", "auto", [ai], overrodeHuman: true);

        PageOf(new FixedTime(DateTimeOffset.UtcNow.AddMinutes(1))).GetProperty("overrides").GetArrayLength().Should().Be(0);
    }

    [Fact]
    public void Страница_Overrides_КонфликтПереживаетRestoreДругогоПакета()
    {
        // Мутация: убрать условие op.Op == OpSupersede вокруг отсева — спор пропадает вместе с заменой, тест краснеет.
        WritePage(OverridePage, string.Format(ReturnedBody, "Утверждение человека."));
        var dispute = NewPackage("common", WikiPackage.StatusApplied, WikiGate.OriginSession, "session:d",
            OverrideOp(WikiPackage.OpConflict, OverridePage, true, "Оспорено ИИ.", "Утверждение человека"));
        WikiManifest.AppendLog(Root(), "apply", "common", [OverridePage], "session:d", "keeper", "auto", [dispute], overrodeHuman: true);
        var back = OverrideOp(WikiPackage.OpSupersede, OverridePage, false, "Старая формулировка человека", "Оспорено ИИ.") with
        {
            Class = WikiPackage.ClassKey(WikiGate.OriginHuman, WikiPackage.OpSupersede),
        };
        WikiPackageStore.Create(Root(), new WikiPackage
        {
            Id = WikiPackageStore.NewId(),
            Author = WikiPackage.AuthorHuman,
            Action = WikiPackage.ActionRestore,
            Section = "common",
            Sources = [new WikiPackage.SourceRef(WikiGate.OriginHuman, "x:1")],
            Operations = [back],
            Status = WikiPackage.StatusChecking,
        }).Ok.Should().BeTrue();
        WikiManifest.AppendLog(Root(), "restore", "common", [OverridePage], "x:1", "user");

        var items = PageOf(new FixedTime(DateTimeOffset.UtcNow.AddMinutes(1))).GetProperty("overrides");
        items.GetArrayLength().Should().Be(1);
        items[0].GetProperty("op").GetString().Should().Be("conflict");
    }

    // ─── 8. «Решения за ночь» (J-J5): четыре группы из пакетов ──────────────

    // Окно ночи: [from, to) — half-open, как в контракте метода.
    private static readonly DateTimeOffset NightFrom = new(2026, 11, 12, 0, 0, 0, TimeSpan.Zero);
    private static readonly DateTimeOffset NightTo = new(2026, 11, 12, 8, 0, 0, TimeSpan.Zero);

    // Спорная операция ночи: та же форма, что у Op(), но с кодом допуска к судье и claim —
    // и то и другое читает сводка (ReasonCode ставит код, не модель).
    private static WikiPackage.Operation NightOp(string page, string claim) => new()
    {
        Op = WikiPackage.OpSupersede,
        Page = page,
        Text = "новая формулировка",
        Target = "прежнее утверждение человека",
        Claim = claim,
        Class = WikiPackage.ClassKey(WikiGate.OriginSession, WikiPackage.OpSupersede),
        Decision = WikiPackage.DecisionInbox,
        Reason = "замещает утверждение человека",
        ReasonCode = WikiApplyPolicy.CodeOverridesHuman,
        BaseHashes = new Dictionary<string, string> { [page] = Hash },
    };

    // Пакет с уже вынесенными вердиктами: тот же путь, что у живого стора (рождается в
    // checking, доводится разрешёнными переходами), но даты вердикта — из фикстуры:
    // JudgeAt ставит стор (JudgeOperations), и его «сейчас» в окно ночи не уложить.
    private string NightPackage(string status, params WikiPackage.Operation[] ops)
    {
        var id = WikiPackageStore.NewId();
        WikiPackageStore.Create(Root(), new WikiPackage
        {
            Id = id,
            Section = "common",
            Sources = [new WikiPackage.SourceRef(WikiGate.OriginSession, "session:night-" + id)],
            Operations = ops,
            Status = WikiPackage.StatusChecking,
        }).Ok.Should().BeTrue();
        if (status != WikiPackage.StatusChecking)
        {
            WikiPackageStore.Transition(Root(), id, WikiPackage.StatusProposed).Ok.Should().BeTrue();
            // Дальше — только другое состояние: «Proposed → Proposed» таблицей переходов
            // не разрешён, а «Входящий» пакет — это уже то, что нужно фикстуре.
            if (status != WikiPackage.StatusProposed)
                WikiPackageStore.Transition(Root(), id, status).Ok.Should().BeTrue();
        }
        return id;
    }

    // Пакет «принятый судьёй», дошедший до названного итогового состояния: вердикт accepted,
    // дальше — только легальные шаги таблицы переходов (accepted → applying → applied |
    // apply_failed; applied → reverted).
    private string AcceptedNightPackage(string finalStatus, DateTimeOffset judgeAt, string page, string claim)
    {
        var id = NightPackage(WikiPackage.StatusAccepted, NightOp(page, claim) with
        {
            JudgeDecision = WikiPackage.HumanAccepted,
            JudgeModel = "m",
            JudgeAt = judgeAt,
        });
        var toApplied = finalStatus is WikiPackage.StatusApplied or WikiPackage.StatusReverted
            ? WikiPackage.StatusApplied : finalStatus;
        WikiPackageStore.Transition(Root(), id, WikiPackage.StatusApplying).Ok.Should().BeTrue();
        WikiPackageStore.Transition(Root(), id, toApplied).Ok.Should().BeTrue();
        if (finalStatus == WikiPackage.StatusReverted)
            WikiPackageStore.Transition(Root(), id, WikiPackage.StatusReverted).Ok.Should().BeTrue();
        return id;
    }

    [Fact]
    public void Ночь_ЧетыреГруппы_ПоОднойОперации_ПоляВерны()
    {
        // Мутации (по одной): перенести проверку JudgeModelCode ниже accepted/rejected —
        // codeRejected пуста и judgeRejected HaveCount(1) краснеет; убрать условие
        // HumanDecision is null у waiting — waiting краснеет на решённой человеком операции
        // второго теста; убрать Reason из RowOf — краснеет на Reason.
        var idAccepted = NightPackage(WikiPackage.StatusAccepted, NightOp("Общее/А.md", "утверждение А") with
        {
            JudgeDecision = WikiPackage.HumanAccepted,
            JudgeModel = "claude-sonnet-4.5",
            JudgeAt = NightFrom.AddHours(2),
            JudgeCostUsd = 0.004m,
        });
        var idRejected = NightPackage(WikiPackage.StatusRejected, NightOp("Общее/Б.md", "утверждение Б") with
        {
            JudgeDecision = WikiPackage.HumanRejected,
            JudgeReason = "не подтверждено источником",
            JudgeModel = "claude-sonnet-4.5",
            JudgeAt = NightFrom.AddHours(3),
            JudgeCostUsd = 0.003m,
        });
        var idCode = NightPackage(WikiPackage.StatusRejected, NightOp("Общее/В.md", "утверждение В") with
        {
            JudgeDecision = WikiPackage.HumanRejected,
            JudgeReason = "отказ по коду проверки",
            JudgeModel = WikiPackage.JudgeModelCode,
            JudgeAt = NightFrom.AddHours(4),
        });
        var idWaiting = NightPackage(WikiPackage.StatusProposed, NightOp("Общее/Г.md", "утверждение Г"));

        var res = WikiJournalReader.NightDecisions(Root(), NightFrom, NightTo);

        var a = res.JudgeAccepted.Should().ContainSingle().Which;
        a.PackageId.Should().Be(idAccepted);
        a.Page.Should().Be("Общее/А.md");
        a.Claim.Should().Be("утверждение А");
        a.ReasonCode.Should().Be(WikiApplyPolicy.CodeOverridesHuman);
        a.JudgeDecision.Should().Be(WikiPackage.HumanAccepted);
        a.JudgeReason.Should().BeNull("принятый вердикт — без причины отказа");
        a.JudgeAt.Should().Be(NightFrom.AddHours(2));
        a.JudgeCostUsd.Should().Be(0.004m);
        a.JudgeModel.Should().Be("claude-sonnet-4.5");
        a.Reason.Should().Be("замещает утверждение человека", "исходная причина спора остаётся рядом с вердиктом");

        var r = res.JudgeRejected.Should().ContainSingle().Which;
        r.PackageId.Should().Be(idRejected);
        r.JudgeReason.Should().Be("не подтверждено источником");
        r.JudgeModel.Should().Be("claude-sonnet-4.5");

        // «Отклонено кодом» — не вердикт судьи (И4′): своя группа, и в «отклонено судьёй» его нет.
        var c = res.CodeRejected.Should().ContainSingle().Which;
        c.PackageId.Should().Be(idCode);
        c.JudgeModel.Should().Be(WikiPackage.JudgeModelCode);
        c.JudgeCostUsd.Should().BeNull("кодовой отказ — без облачного вызова");
        res.JudgeRejected.Should().HaveCount(1, "отказ кода не становится отказом модели");

        var w = res.Waiting.Should().ContainSingle().Which;
        w.PackageId.Should().Be(idWaiting);
        w.Page.Should().Be("Общее/Г.md");
        w.ReasonCode.Should().Be(WikiApplyPolicy.CodeOverridesHuman);
        (w.JudgeDecision, w.JudgeReason, w.JudgeAt, w.JudgeCostUsd, w.JudgeModel).Should()
            .Be((null, null, null, null, null), "решения ещё нет — полей решения нет");
    }

    [Fact]
    public void Ночь_ОкноHalfOpen_ЗаОкномВГруппыНеПопадает_ВОкнеХронология()
    {
        // Мутация «убрать фильтр по времени» (условие at >= from && at < to): judgeAccepted
        // стал бы HaveCount(4) и краснеет на HaveCount(3); judgeRejected принял бы вердикт
        // ровно на `to` и краснеет на BeEmpty.
        var idLeft = NightPackage(WikiPackage.StatusAccepted, NightOp("Общее/А.md", "ровно на from") with
        {
            JudgeDecision = WikiPackage.HumanAccepted, JudgeModel = "m", JudgeAt = NightFrom,
        });
        var idMid = NightPackage(WikiPackage.StatusAccepted, NightOp("Общее/Б.md", "середина ночи") with
        {
            JudgeDecision = WikiPackage.HumanAccepted, JudgeModel = "m", JudgeAt = NightFrom.AddHours(5),
        });
        var idEarly = NightPackage(WikiPackage.StatusAccepted, NightOp("Общее/В.md", "за час до окна") with
        {
            JudgeDecision = WikiPackage.HumanAccepted, JudgeModel = "m", JudgeAt = NightFrom.AddHours(-1),
        });
        var idRight = NightPackage(WikiPackage.StatusRejected, NightOp("Общее/Г.md", "ровно на to") with
        {
            JudgeDecision = WikiPackage.HumanRejected, JudgeReason = "отказ у границы окна",
            JudgeModel = "m", JudgeAt = NightTo,
        });

        var res = WikiJournalReader.NightDecisions(Root(), NightFrom, NightTo);

        // Ровно на `from` — внутри; ровно на `to` — уже нет; раньше окна — уже нет.
        // Ровно на `from` — внутри, ровно на `to` — уже нет, раньше окна — уже нет;
        // порядок — хронологический.
        res.JudgeAccepted.Select(x => x.PackageId).Should().Equal(idLeft, idMid);
        res.JudgeRejected.Should().BeEmpty("вердикт ровно на `to` — за окном");
        res.Waiting.Should().BeEmpty("решённая операция не ждёт, даже вне окна");
    }

    [Fact]
    public void Ночь_ЖдутТолькоОткрытые_ИРешённаяОперацияНеЖдёт()
    {
        // Мутации (по одной): убрать open (WikiPackage.IsOpen) — краснеет на пустом waiting
        // (stale дал бы свою операцию); убрать HumanDecision is null — краснеет на HaveCount(1)
        // (решил человек — всё равно ждёт?).
        NightPackage(WikiPackage.StatusStale, NightOp("Общее/А.md", "погашенный пакет"));
        var open = NightPackage(WikiPackage.StatusProposed,
            NightOp("Общее/Б.md", "решил человек") with
            {
                HumanDecision = WikiPackage.HumanRejected, HumanReason = "не нужно мне",
            },
            NightOp("Общее/В.md", "ещё не решена"));

        var res = WikiJournalReader.NightDecisions(Root(), NightFrom, NightTo);

        res.Waiting.Should().ContainSingle()
            .Which.Page.Should().Be("Общее/В.md", "ждёт ровно нерешённая операция открытого пакета");
        res.Waiting.Select(x => x.PackageId).Should().Equal(open);
        res.JudgeAccepted.Should().BeEmpty();
        res.JudgeRejected.Should().BeEmpty();
        res.CodeRejected.Should().BeEmpty();
    }

    [Fact]
    public void Ночь_АвтоОперацияОткрытогоПакетаНеЖдёт()
    {
        // Мутация «убрать op.Decision == DecisionInbox из условия waiting» (WikiJournalReader.cs:314):
        // авто-операция открытого пакета (open, без HumanDecision и JudgeDecision) прошла бы по
        // остальным трём условиям и попала в очередь — ContainSingle краснеет на двух. С кодом в
        // «ждут» только нерешённая inbox-операция: признак inbox держит авто-операции вне очереди.
        var open = NightPackage(WikiPackage.StatusProposed,
            NightOp("Общее/А.md", "авто-операция") with
            {
                Decision = WikiPackage.DecisionAuto,
                Reason = null,
                ReasonCode = null,
            },
            NightOp("Общее/Б.md", "нерешённая спорная"));

        var res = WikiJournalReader.NightDecisions(Root(), NightFrom, NightTo);

        res.Waiting.Should().ContainSingle()
            .Which.Page.Should().Be("Общее/Б.md", "ждёт только нерешённая inbox-операция; auto-операция открытого пакета не ждёт");
        res.Waiting.Select(x => x.Page).Should().Equal("Общее/Б.md");
        res.JudgeAccepted.Should().BeEmpty();
        res.JudgeRejected.Should().BeEmpty();
        res.CodeRejected.Should().BeEmpty();
    }

    [Fact]
    public void Ночь_ПринятоСудьёй_НесётСтатусПакета()
    {
        // Мутация «не заполнять packageStatus» (убрать p.Status из RowOf, WikiJournalReader.cs):
        // краснеет на всех трёх PackageStatus — фронт не отличает применённый пакет от откатанного
        // и неприменённого и ставит кнопку «Откатить пакет» на них (дефекты b58d81c0, 76f4c7d6).
        var idApplied = AcceptedNightPackage(WikiPackage.StatusApplied, NightFrom.AddHours(1), "Общее/А.md", "утверждение применено");
        var idReverted = AcceptedNightPackage(WikiPackage.StatusReverted, NightFrom.AddHours(2), "Общее/Б.md", "утверждение откатано");
        var idApplyFailed = AcceptedNightPackage(WikiPackage.StatusApplyFailed, NightFrom.AddHours(3), "Общее/В.md", "утверждение не применено");

        var res = WikiJournalReader.NightDecisions(Root(), NightFrom, NightTo);

        // Вердикт есть вердикт: все три строки остаются в группе «Принято судьёй» — человек
        // видит, что решил судья. Но каждая несёт своё состояние пакета: фронт по нему
        // ставит кнопку отката только у applied, у прочих — пометку.
        res.JudgeAccepted.Should().HaveCount(3);
        res.JudgeAccepted.Select(x => x.PackageId).Should().Equal(idApplied, idReverted, idApplyFailed);
        res.JudgeAccepted.Select(x => x.PackageStatus).Should()
            .Equal(WikiPackage.StatusApplied, WikiPackage.StatusReverted, WikiPackage.StatusApplyFailed);
    }

    [UnixOnlyFact]
    public void Ночь_ОтказОбходаКаталога_PackagesUnread_ВместоПустойСводки()
    {
        if (OperatingSystem.IsWindows()) return;
        // MG2-R, пункт 5: пустой список пакетов при отказе обхода — «неизвестно», а не
        // «решений нет». Мутация «вернуть false вместо list.EnumerationFailed» — тест краснеет.
        var root = Root();
        var packagesDir = Path.Combine(root, "keeper", "packages");
        Directory.CreateDirectory(packagesDir);
        File.SetUnixFileMode(packagesDir, UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        try
        {
            var res = WikiJournalReader.NightDecisions(root, NightFrom, NightTo);
            res.PackagesUnread.Should().BeTrue("отказ обхода — «неизвестно», а не «решений нет»");
            res.JudgeAccepted.Should().BeEmpty();
            res.Waiting.Should().BeEmpty();
        }
        finally
        {
            File.SetUnixFileMode(packagesDir,
                UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        }
    }

    [Fact]
    public void Ручка_Night_ОтдаётГруппы_ИОтказыПоВидуИОкну()
    {
        const string from = "2026-11-12T00:00:00+00:00", to = "2026-11-12T08:00:00+00:00";
        var idAccepted = NightPackage(WikiPackage.StatusAccepted, NightOp("Общее/А.md", "утверждение А") with
        {
            JudgeDecision = WikiPackage.HumanAccepted, JudgeModel = "m", JudgeAt = NightFrom.AddHours(2),
        });
        var idWaiting = NightPackage(WikiPackage.StatusProposed, NightOp("Общее/Б.md", "утверждение Б"));

        var dto = (WikiNightDto)((OkObjectResult)Controller()
            .Journal(null, null, null, null, false, "night", from, to)).Value!;
        dto.JudgeAccepted.Should().ContainSingle().Which.PackageId.Should().Be(idAccepted);
        dto.Waiting.Should().ContainSingle().Which.PackageId.Should().Be(idWaiting);
        dto.JudgeRejected.Should().BeEmpty();
        dto.CodeRejected.Should().BeEmpty();

        // Пустое окно — не отказ: вердиктов в нём нет. Очередь окна не касается:
        // нерешённая операция остаётся в waiting при любом окне.
        var empty = (WikiNightDto)((OkObjectResult)Controller()
            .Journal(null, null, null, null, false, "night", from, from)).Value!;
        (empty.JudgeAccepted.Count, empty.JudgeRejected.Count, empty.CodeRejected.Count).Should().Be((0, 0, 0));
        empty.Waiting.Should().ContainSingle().Which.PackageId.Should().Be(idWaiting);

        // Вид вне перечня, даты нет / не дата / from позже to — 400 с именем причины.
        AssertCode(Controller().Journal(null, null, null, null, false, "day", from, to), 400, "wiki_view_key");
        AssertCode(Controller().Journal(null, null, null, null, false, "night", null, to), 400, "wiki_date_range");
        AssertCode(Controller().Journal(null, null, null, null, false, "night", "вчера", to), 400, "wiki_date_range");
        AssertCode(Controller().Journal(null, null, null, null, false, "night", to, from), 400, "wiki_date_range");
        // Флаг выключен — тот же 409, что у журнала: сводка строится из той же вики.
        AssertCode(Controller(new FlagOff()).Journal(null, null, null, null, false, "night", from, to), 409, "wiki_llm_wiki_off");

        // Без вида (и с пустым видом) — прежний контракт ручки не меняется.
        ((OkObjectResult)Controller().Journal(null, null, null, null)).Value.Should().BeAssignableTo<WikiJournalDto>();
        ((OkObjectResult)Controller().Journal(null, null, null, null, false, "", null, null)).Value
            .Should().BeAssignableTo<WikiJournalDto>();
    }
}
