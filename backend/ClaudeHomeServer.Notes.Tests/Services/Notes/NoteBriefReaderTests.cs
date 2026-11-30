using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Mcp.Http;
using ClaudeHomeServer.Services.Notes;
using ClaudeHomeServer.Services.Notes.Wiki;
using ClaudeHomeServer.Services.Spheres;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using FluentAssertions;
using Xunit;

namespace ClaudeHomeServer.Tests.Services;

/// <summary>
/// Read-only notes_read саги старта фичи (B2, критерий c1): снимок заметки-брифа читается
/// с правилами notes_read тулсета для КАЖДОГО получателя (tool:notes, narrow-дом, WikiVisibility
/// +скрытие). NoteRecipientCannotRead_RejectedWithoutDisclosure держит отказ без раскрытия:
/// текст отказа не называет title/content закрытой заметки. Reader read-only — эффектов у него
/// нет по построению (операции/чаты/задачи он не создаёт); их ноль держат host-тесты
/// FeatureStartSagaTests. Юнит-обвязка без хоста: NotesService на temp-каталоге, фейковые
/// IPersonaResolver/IMcpPersonaBindings/ISphereDirectory/IProjectManager.
/// </summary>
public class NoteBriefReaderTests : IDisposable
{
    private const string User = "u1";
    // p1 — дом получателей; q1 — другой проект той же сферы s1; q2 — другая сфера s2
    private const string P1 = "p1";
    private const string Q1 = "q1";
    private const string Q2 = "q2";
    private const string BriefTitle = "Бриф фичи";
    private const string BriefBody = "Тело брифа: переехать на новый экран настроек.";

    private readonly string _dir;
    private readonly IConfiguration _config;
    private readonly FakeProjects _projects = new();
    private readonly SpheresDir _spheres = new();
    private readonly FakePersonas _personas = new();
    private readonly SelectiveBindings _bindings = new();
    private readonly NotesService _notes;
    private readonly NoteBriefReader _reader;

    public NoteBriefReaderTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "note_brief_reader_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
        _config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(_dir, "projects.json"),
            })
            .Build();

        AddProject(P1);
        AddProject(Q1);
        AddProject(Q2);
        _spheres.Spheres["s1"] = [P1, Q1];
        _spheres.Spheres["s2"] = [Q2];

        _notes = new NotesService(_projects, _config, NullLogger<NotesService>.Instance, flags: new WikiFlagOn());
        _reader = new NoteBriefReader(_notes, _personas, _bindings, _config, _spheres, _projects);
        new WikiKeeper(_notes, _config).EnsureInitializedAsync(User).GetAwaiter().GetResult();

        // Персоны-получатели тестов: caller и lead
        _personas.Items["caller"] = new Persona { Id = "caller", Name = "Призыватель", ProjectId = P1 };
        _personas.Items["lead"] = new Persona { Id = "lead", Name = "Руководитель", ProjectId = P1 };
    }

    public void Dispose()
    {
        if (Directory.Exists(_dir)) Directory.Delete(_dir, recursive: true);
    }

    // ─── Обычная заметка ───

    [Fact]
    public void ОбычнаяЗаметка_ВсеПолучателиПрошли_СнимокСодержимогоБезПравок()
    {
        var id = CreateBriefNote();
        var receivers = ReceiversOf(
            new NoteBriefReceiver(P1, "caller"),
            new NoteBriefReceiver(P1, "lead"));

        var result = _reader.Read(User, id, receivers);
        var ok = result.Should().BeOfType<NoteBriefResult.Ok>().Subject;
        ok.Brief.Id.Should().Be(id);
        ok.Brief.Title.Should().Be(BriefTitle);
        ok.Brief.Source.Should().Be(P1);
        ok.Brief.Content.Should().Be(BriefBody);
    }

    // c1: получатель без tool:notes — отказ без раскрытия: не title/content закрытой заметки
    [Fact]
    public void NoteRecipientCannotRead_RejectedWithoutDisclosure()
    {
        var id = CreateBriefNote();
        _bindings.DenyFor("lead");
        var receivers = ReceiversOf(
            new NoteBriefReceiver(P1, "caller"),
            new NoteBriefReceiver(P1, "lead"));

        var result = _reader.Read(User, id, receivers);

        var refused = result.Should().BeOfType<NoteBriefResult.Refused>().Subject;
        refused.Error.Should().NotContain(BriefTitle).And.NotContain(BriefBody);
        refused.Error.Should().NotBeEmpty();
    }

    // narrow-дом: заметка из p1, дом получателя — q1 (другой проект той же сферы)
    [Fact]
    public void ДомДругогоПроекта_ОтказБезРаскрытия()
    {
        var id = CreateBriefNote();
        var receivers = ReceiversOf(
            new NoteBriefReceiver(P1, "caller"),
            new NoteBriefReceiver(Q1, "lead"));

        var result = _reader.Read(User, id, receivers);

        var refused = result.Should().BeOfType<NoteBriefResult.Refused>().Subject;
        refused.Error.Should().NotContain(BriefTitle).And.NotContain(BriefBody);
    }

    // Человек-получатель (без персоны): владелец, видит без проверок персоны
    [Fact]
    public void ЧеловекПолучатель_ВидитБезПроверокПерсоны()
    {
        var id = CreateBriefNote();
        var receivers = ReceiversOf(new NoteBriefReceiver(P1, null));

        var result = _reader.Read(User, id, receivers);

        var ok = result.Should().BeOfType<NoteBriefResult.Ok>().Subject;
        ok.Brief.Content.Should().Be(BriefBody);
    }

    // Персона не резолвится — fail-closed
    [Fact]
    public void НераспознаннаяПерсона_Отказ()
    {
        var id = CreateBriefNote();
        var receivers = ReceiversOf(new NoteBriefReceiver(P1, "ghost-persona"));

        _reader.Read(User, id, receivers)
            .Should().BeOfType<NoteBriefResult.Refused>();
    }

    // ─── Страница вики ───

    // Видимый раздел (p1): снимок Ok, ссылки на страницы вне набора (q2 — другая сфера) скрыты
    [Fact]
    public void ВикиСтраницаВидимогоРаздела_СсылкиВнеНабораСкрыты()
    {
        var (id, foreignTitle) = CreateWikiBriefPage();
        var receivers = ReceiversOf(new NoteBriefReceiver(P1, "caller"));

        var result = _reader.Read(User, id, receivers);

        var ok = result.Should().BeOfType<NoteBriefResult.Ok>().Subject;
        ok.Brief.Content.Should().Contain("[скрыто]", "ссылка на q2 (другая сфера) вне набора — [скрыто]");
        ok.Brief.Content.Should().NotContain(foreignTitle);
    }

    // Страница чужого раздела (q2) для получателя с домом p1 — тот же отказ, что несуществующая
    [Fact]
    public void ВикиСтраницаЧужогоРаздела_ОтказКакНесуществующая()
    {
        CreateWikiBriefPage();
        var foreignId = _notes.GetSummaries(User, "wiki", null)
            .Single(s => s.Title == "Чужая страница брифа").Id;
        var receivers = ReceiversOf(new NoteBriefReceiver(P1, "caller"));

        var result = _reader.Read(User, foreignId, receivers);

        var refused = result.Should().BeOfType<NoteBriefResult.Refused>().Subject;
        refused.Error.Should().NotContain("Чужая страница брифа");
    }

    // Страница видимого раздела для получателя из ДРУГОЙ сферы (q2-дом) — тоже отказ
    [Fact]
    public void ВикиСтраница_ПолучательДругойСферы_Отказ()
    {
        var (id, _) = CreateWikiBriefPage();
        var receivers = ReceiversOf(new NoteBriefReceiver(Q2, "caller"));

        _reader.Read(User, id, receivers)
            .Should().BeOfType<NoteBriefResult.Refused>();
    }

    // ADR-039 §7 (B2-r1): успешное чтение страницы вики учитывается тем же ключом и видом,
    // что notes_read (ключ — путь страницы под pages/, вид Read).
    [Fact]
    public void ВикиСтраницаУспех_ЧтениеУчитываетсяВReads()
    {
        var (id, _) = CreateWikiBriefPage();
        var detail = _notes.GetDetail(User, id)!;
        var receivers = ReceiversOf(new NoteBriefReceiver(P1, "caller"));

        _reader.Read(User, id, receivers)
            .Should().BeOfType<NoteBriefResult.Ok>();

        var snap = WikiReadsStore.Read(WikiPaths.Root(_dir, User));
        snap.Valid.Should().BeTrue();
        snap.Pages.Should().ContainKey(detail.Path, "учёт тем же ключом, что notes_read (detail.Path)");
        var page = snap.Pages[detail.Path];
        page.Read.Should().Be(1, "вид Read — агент прочитал текст страницы");
        page.LastStrongRead.Should().NotBeNull("Read — сильный путь");
        page.Recall.Should().Be(0).And.Be(page.Query).And.Be(page.Human, "другие виды не двигались");
    }

    // Учёт — только при успехе: отказ (получатель не видит) текст не отдаёт и не считает
    [Fact]
    public void ВикиСтраницаОтказ_УчётаНет()
    {
        var (id, _) = CreateWikiBriefPage();
        _bindings.DenyFor("caller");
        var receivers = ReceiversOf(new NoteBriefReceiver(P1, "caller"));

        _reader.Read(User, id, receivers)
            .Should().BeOfType<NoteBriefResult.Refused>();

        var snap = WikiReadsStore.Read(WikiPaths.Root(_dir, User));
        snap.Pages.Should().BeEmpty("отказ не отдаёт текст — чтение не учитывается");
    }

    // Обычная (не вики) заметка — не страница вики: учёт чтений вики её не касается
    [Fact]
    public void ОбычнаяЗаметка_УчётаНет()
    {
        var id = CreateBriefNote();
        var receivers = ReceiversOf(new NoteBriefReceiver(P1, "caller"));

        _reader.Read(User, id, receivers).Should().BeOfType<NoteBriefResult.Ok>();

        WikiReadsStore.Read(WikiPaths.Root(_dir, User)).Pages.Should().BeEmpty();
    }

    // ─── Хелперы ───

    private string CreateBriefNote() =>
        _notes.Create(User, new CreateNoteRequest(Title: BriefTitle, Content: BriefBody, Source: P1)).Id;

    private static List<NoteBriefReceiver> ReceiversOf(params NoteBriefReceiver[] rs) => [.. rs];

    // Обе страницы вики: p1-бриф со ссылкой на q2-страницу (другая сфера — вне набора p1-хода).
    // title страницы — из frontmatter (ParseFrontmatter фолбэком берёт имя файла, не H1).
    private (string BriefPageId, string ForeignTitle) CreateWikiBriefPage()
    {
        var root = WikiPaths.Root(_dir, User);
        WikiFileWriter.Write(root, "pages/Проекты/p1/brief-page.md",
            "---\ntitle: Страница брифа\n---\n\nСм. [[Проекты/q2/Чужая страница брифа]]");
        WikiFileWriter.Write(root, "pages/Проекты/q2/foreign-page.md",
            "---\ntitle: Чужая страница брифа\n---\n");
        return (IdByTitle("Страница брифа"), "Чужая страница брифа");
    }

    private string IdByTitle(string title) =>
        _notes.GetSummaries(User, "wiki", null).Single(s => s.Title == title).Id;

    private void AddProject(string id)
    {
        var root = Path.Combine(_dir, "projects", id);
        Directory.CreateDirectory(Path.Combine(root, "notes"));
        _projects.Items[id] = new Project { Id = id, OwnerId = User, Name = "Проект " + id, RootPath = root };
    }
}

// ─── Фейки юнит-обвязки ───

internal sealed class FakeProjects : IProjectManager
{
    public readonly Dictionary<string, Project> Items = new();

    public Project? GetById(string id) => Items.GetValueOrDefault(id);
    public IReadOnlyCollection<Project> GetByOwner(string userId) =>
        Items.Values.Where(p => p.OwnerId == userId).ToList();
    public IReadOnlyCollection<Project> GetAll() => Items.Values.ToList();
    public IReadOnlyCollection<Project> GetByRootPath(string rootPath) => [];
}

internal sealed class SpheresDir : ISphereDirectory
{
    public readonly Dictionary<string, List<string>> Spheres = new();

    public bool Enabled(string ownerId) => true;
    public string? SphereOf(string ownerId, string projectId) =>
        Spheres.Keys.FirstOrDefault(s => Spheres[s].Contains(projectId));
    public IReadOnlyList<string> ProjectsOf(string ownerId, string sphereId) =>
        Spheres.TryGetValue(sphereId, out var list) ? list.ToList() : [];
    public string? SphereName(string ownerId, string sphereId) => Spheres.ContainsKey(sphereId) ? "Сфера" : null;
    public string? CharterOf(string ownerId, string sphereId) => null;
}

internal sealed class FakePersonas : IPersonaResolver
{
    public readonly Dictionary<string, Persona> Items = new();

    public Persona? Get(string id, string userId) => Items.GetValueOrDefault(id);
}

internal sealed class SelectiveBindings : IMcpPersonaBindings
{
    private readonly HashSet<string> _denied = new(StringComparer.Ordinal);

    public void DenyFor(string personaId) => _denied.Add(personaId);
    public bool EffectiveToolEnabled(string? ownerId, Persona? persona, string key) =>
        persona?.Id is null || !_denied.Contains(persona.Id);
    public bool SectionEnabled(string? ownerId, Persona? persona, string key) => true;
}

// Флаг вики всегда включён: видимость страниц держит не флаг, а набор WikiVisibility
internal sealed class WikiFlagOn : ClaudeHomeServer.Services.Composition.IFeatureFlagGate
{
    public bool IsEnabled(string ownerId, string key) => true;
}
