using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services;

// Два независимых источника наследования роли и аватара (эпик 95956633):
// проектная персона при создании без явного признака наследует оба источника
// («как у специальности»); запись без признака читается как собственные
// значения — миграции и изменения формы старых записей нет; источники
// независимы (переопределение одного не трогает другое); различитель и @handle
// закреплены при создании и Update-правкой не пересчитываются; name в API
// остаётся исходным («Роль (Имя)» — не подменяет его модель); явная смена
// (аватар upload/генерация/перекроп, непустая роль в Create/Update) снимает
// соответствующий источник — явное действие человека побеждает наследование.
public class PersonaRoleAvatarInheritanceTests : IDisposable
{
    private const string Owner = "owner-1";
    private readonly string _tempDir;
    private readonly string _storePath;
    private readonly PersonaManager _sut;

    public PersonaRoleAvatarInheritanceTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "pmgr_roleinh_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempDir);
        _storePath = Path.Combine(_tempDir, "personas.json");
        _sut = NewManager();
    }

    private PersonaManager NewManager() => new(TestConfig.Build(new Dictionary<string, string?>
    {
        ["DataPath"] = Path.Combine(_tempDir, "projects.json"),
        ["PersonasPath"] = _storePath,
        ["Ollama:Model"] = "",
    }), NullLogger<PersonaManager>.Instance);

    public void Dispose()
    {
        if (Directory.Exists(_tempDir)) Directory.Delete(_tempDir, recursive: true);
    }

    private Persona Cache(string id) => _sut.GetRaw(id, Owner)!;

    private Persona CreateProject(string name = "Тест", string projectId = "p-1") =>
        _sut.Create(Owner, name, null, null, null, null, null, PersonaScope.Project, projectId,
            null, null, true);

    // Позиционные аргументы как в боевом вызове (name..memoryEnabled — 13), именованными —
    // только проверяемые поля
    private Persona Update(string id, string? name = null, string? role = null, PersonaScope? scope = null,
        PersonaSpecialty? specialty = null, PersonaInheritance? inheritance = null) =>
        _sut.Update(id, Owner, name, role, null, null, null, null, scope, null, null, null, null,
            null, null, null, null, specialty, inheritance: inheritance);

    [Fact]
    public void Create_ПроектнаяБезПризнака_НаследуетОбаИсточника()
    {
        var p = CreateProject();

        var raw = Cache(p.Id);
        raw.Inheritance.Should().NotBeNull("проектная персона без явного признака получает наследование по умолчанию");
        raw.Inheritance!.Role.Should().BeTrue("название роли — «как у специальности»");
        raw.Inheritance.Avatar.Should().BeTrue("картинка — «как у специальности»");
        raw.Inheritance.InheritsRole.Should().BeTrue();
        raw.Inheritance.InheritsAvatar.Should().BeTrue();
    }

    [Fact]
    public void Create_ЛичнаяИСфернаяБезПризнака_ФлагНеПишется()
    {
        var global = _sut.Create(Owner, "Личная", null, null, null, null, null, PersonaScope.Global,
            null, null, null, true);
        var sphere = _sut.Create(Owner, "Сферная", null, null, null, null, null, PersonaScope.Sphere,
            null, null, null, true, sphereId: "s-1");

        Cache(global.Id).Inheritance.Should().BeNull(
            "умолчания личных и сферных персон не меняются: признак не выставляется");
        Cache(sphere.Id).Inheritance.Should().BeNull("сферная персона — не проектная");
    }

    [Fact]
    public void Create_ЯвныеЗначения_ПобеждаютДефолт()
    {
        var own = _sut.Create(Owner, "Своя", null, null, null, null, null, PersonaScope.Project, "p-1",
            null, null, true,
            inheritance: new PersonaInheritance { Role = false, Avatar = true });

        var inh = Cache(own.Id).Inheritance!;
        inh.Role.Should().BeFalse("явное «своё» название роли побеждает дефолт");
        inh.Avatar.Should().BeTrue();

        // Пустая модель (ни одного признака) эквивалентна непереданной — дефолт по зоне
        var empty = _sut.Create(Owner, "Пустая", null, null, null, null, null, PersonaScope.Project, "p-1",
            null, null, true, inheritance: new PersonaInheritance());
        Cache(empty.Id).Inheritance!.Role.Should().BeTrue();
    }

    [Fact]
    public void LegacyЗапись_БезПоля_ЧитаетсяКакСобственныеЗначения()
    {
        // Стор старой формы: поле Inheritance отсутствует (миграция не делается)
        File.WriteAllText(_storePath,
            """[{"Id":"legacy-1","OwnerId":"owner-1","Name":"Legacy","Handle":"legacy"}]""");

        var manager = NewManager();

        var legacy = manager.Get("legacy-1", Owner);
        legacy!.Inheritance.Should().BeNull("запись без признака читается как собственные значения");
        legacy.Role.Should().BeNull("пустая роль legacy-персоны остаётся пустой, specialty-значение не подставляется");
    }

    [Fact]
    public void Update_БезПризнака_ЗначенияНеПереворачиваются()
    {
        var project = CreateProject();
        var global = _sut.Create(Owner, "Личная", null, null, null, null, null, PersonaScope.Global,
            null, null, null, true);

        Update(project.Id, name: "Новое имя"); // частичная правка: источник не передан
        Update(global.Id, name: "Другое имя");

        var projInh = Cache(project.Id).Inheritance!;
        projInh.Role.Should().BeTrue("null в Update — «не менять»");
        projInh.Avatar.Should().BeTrue();
        Cache(global.Id).Inheritance.Should().BeNull("запись без признака после правки всё так же своя");
    }

    [Fact]
    public void Update_ПатчПоФлагу_НезависимыеИсточникиНеТрогаются()
    {
        var p = CreateProject();

        // Переопределяем только название роли — картинка продолжает наследоваться
        Update(p.Id, inheritance: new PersonaInheritance { Role = false });

        var inh = Cache(p.Id).Inheritance!;
        inh.Role.Should().BeFalse();
        inh.Avatar.Should().BeTrue("независимый источник не затронут");

        // Возврат роли к «как у специальности» картинку не трогает
        Update(p.Id, inheritance: new PersonaInheritance { Role = true });
        inh = Cache(p.Id).Inheritance!;
        inh.Role.Should().BeTrue();
        inh.Avatar.Should().BeTrue();

        // Явное снятие обоих признаков → в сторе остаются явные false
        Update(p.Id, inheritance: new PersonaInheritance { Role = false, Avatar = false });
        inh = Cache(p.Id).Inheritance!;
        inh.Role.Should().BeFalse();
        inh.Avatar.Should().BeFalse();
    }

    // Явное действие человека побеждает наследование (доработка по ревью c3aa96b3):
    // upload/сгенерированный аватар и перекроп снимают источник «картинка», явная
    // роль в Create/Update — источник «название роли». Иначе собственное значение
    // невидимо: точка отображения при флаге=true отдаёт значение специальности

    [Fact]
    public void ЯвнаяСменаАватара_СнимаетФлагАватара_РольНеТрогает()
    {
        var p = CreateProject();

        // Загруженный аватар — путь upload (SetAvatarUploaded)
        _sut.SetAvatarUploaded(p.Id, Owner, "avatar-1.png", "original-1.png", null);
        var inh = Cache(p.Id).Inheritance!;
        inh.Avatar.Should().BeFalse("явная загрузка — действие человека, источник снят");
        inh.Role.Should().BeTrue("независимый источник не тронут");

        // Сгенерированный/выбранный кандидат — путь SetAvatarImage
        // (через него же идёт и SelectAvatarAsync, PersonasCrudService.cs)
        _sut.SetAvatarImage(p.Id, Owner, "avatar-2.png");
        var afterImage = Cache(p.Id);
        afterImage.Inheritance!.Avatar.Should().BeFalse("явная картинка — действие человека");
        afterImage.Avatar.Kind.Should().Be(PersonaAvatarKind.Image);

        // Перекроп — путь SetAvatarRecropped
        _sut.SetAvatarRecropped(p.Id, Owner, "avatar-3.png", null);
        Cache(p.Id).Inheritance!.Avatar.Should().BeFalse("перекроп — всё ещё явное действие");
    }

    [Fact]
    public void ЯвныйАватар_УПерсоныБезПризнака_ЗаписьНеПоявляется()
    {
        var global = _sut.Create(Owner, "Личная", null, null, null, null, null, PersonaScope.Global,
            null, null, null, true);

        _sut.SetAvatarUploaded(global.Id, Owner, "avatar-1.png", "original-1.png", null);

        Cache(global.Id).Inheritance.Should().BeNull(
            "у персоны без признака нечего снимать — форма существующих записей не меняется");
        Cache(global.Id).Avatar.Kind.Should().Be(PersonaAvatarKind.Image);
    }

    [Fact]
    public void Create_ПроектнаяСЯвнойРолью_СнимаетФлагРоли()
    {
        var p = _sut.Create(Owner, "Майя", "Дизайнер", null, null, null, null, PersonaScope.Project, "p-1",
            null, null, true);

        var inh = Cache(p.Id).Inheritance!;
        inh.Role.Should().BeFalse("явная непустая роль — значение человека, источник снят");
        inh.Avatar.Should().BeTrue("независимый источник не тронут");
        Cache(p.Id).Role.Should().Be("Дизайнер");
    }

    [Fact]
    public void Update_ЯвнаяРоль_СнимаетФлагРоли_ПустаяРольНеВозвращаетНаследование()
    {
        var p = CreateProject();

        Update(p.Id, role: "PM");
        var roleInh = Cache(p.Id).Inheritance!;
        roleInh.Role.Should().BeFalse("явная непустая роль — источник снят");
        roleInh.Avatar.Should().BeTrue("независимый источник не тронут");

        // Пустая роль (сброс) наследование НЕ возвращает: возврат к «как у специальности» —
        // только через явную патч-запись флага
        Update(p.Id, role: "");
        var inh = Cache(p.Id).Inheritance!;
        inh.Role.Should().BeFalse("сброс роли не переворачивает источник обратно");
        Cache(p.Id).Role.Should().BeNull();
    }

    [Fact]
    public void Update_ВозвратФлагаРоли_ПриСохранённойСвоейРоли_ЯвныйПатчПобеждает()
    {
        // Дефект eb8856f6 (эпик 95956633): явная патч-запись флага {Role:true} —
        // «вернуть к „Как у специальности“» — работает и при сохранённой своей роли.
        // Снятие флага привязано к явной непустой role ЭТОГО обновления, а не к
        // любому непустому значению в записи: иначе возврат снимался бы же правилом
        var p = CreateProject();
        Update(p.Id, role: "PM");
        Cache(p.Id).Inheritance!.Role.Should().BeFalse("явная роль сняла источник");

        // Возврат патчем: своя роль в записи остаётся (значение человека), но
        // источник «название роли» снова наследуется
        Update(p.Id, inheritance: new PersonaInheritance { Role = true });
        var inh = Cache(p.Id).Inheritance!;
        inh.Role.Should().BeTrue("явный патч флага — возврат к «как у специальности»");
        Cache(p.Id).Role.Should().Be("PM", "собственная роль сохранена — флаг решает только отображение");
    }

    [Fact]
    public void ИмяИHandle_ЗакрепленыПриСоздании_ПравкойНеМеняются()
    {
        var p = _sut.Create(Owner, "Майя", "Дизайнер", null, null, null, null, PersonaScope.Project, "p-1",
            null, null, true);
        p.Handle.Should().Be("mayya");

        // Смена специальности с inheritance-правкой: name и handle не пересчитываются
        Update(p.Id, specialty: PersonaSpecialty.Reviewer,
            inheritance: new PersonaInheritance { Role = true, Avatar = true });

        var raw = Cache(p.Id);
        raw.Name.Should().Be("Майя", "name в API не подменяется на «Роль (Имя)»");
        raw.Handle.Should().Be("mayya", "различитель и @handle закреплены при создании");

        // Переименование не пересчитывает handle (пересчёт — только явный handle/конфликт)
        Update(p.Id, name: "Другая Майя");
        Cache(p.Id).Handle.Should().Be("mayya");
        Cache(p.Id).Name.Should().Be("Другая Майя");
    }

    [Fact]
    public void Стор_ТранспортПризнака_СохраняетсяИНеМеняетФормуЧужихЗаписей()
    {
        var project = CreateProject("Наследник");
        var global = _sut.Create(Owner, "Личная", null, null, null, null, null, PersonaScope.Global,
            null, null, null, true);

        // В сторе признак есть только у проектной персоны: форма записей остальных не меняется
        var text = File.ReadAllText(_storePath);
        text.Should().Contain("\"Inheritance\"", "признак сериализуется на проектной персоне");
        (text.Split("\"Inheritance\"").Length - 1)
            .Should().Be(1, "у личных персон поля нет (WhenWritingNull)");

        // Перечитывание из того же стора: признаки доезжают без миграции
        var reloaded = NewManager();
        var p = reloaded.Get(project.Id, Owner);
        var inh = p!.Inheritance!;
        inh.Role.Should().BeTrue();
        inh.Avatar.Should().BeTrue();
        reloaded.Get(global.Id, Owner)!.Inheritance.Should().BeNull();
    }
}