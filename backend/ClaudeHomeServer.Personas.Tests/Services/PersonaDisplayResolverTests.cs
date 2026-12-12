using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using FluentAssertions;
using Xunit;

namespace ClaudeHomeServer.Tests.Services;

// Единая точка отображаемых значений (эпик 95956633, шаг 2): резолвер в Core
// считает ОТОБРАЖАЕМУЮ роль и аватар по признакам PersonaInheritance; запись в
// хранилище не пишется (проекция только в копию ответа). Здесь — правила расчёта
// без хоста; REST-согласованность каналов — PersonaDisplayRestTests.
public class PersonaDisplayResolverTests
{
    private static Persona Persona(Action<Persona> setup)
    {
        var p = new Persona
        {
            Name = "Майя",
            Role = "Своя роль",
            Handle = "mayya",
            Specialty = PersonaSpecialty.Designer,
            Avatar = new PersonaAvatar
            {
                Kind = PersonaAvatarKind.Image,
                Color = "pink",
                ImageFile = "avatar-own.png",
            },
        };
        setup(p);
        return p;
    }

    private sealed class RegistryStub(params SpecialtyDefinition[] entries) : ISpecialtyRegistry
    {
        private readonly Dictionary<string, SpecialtyDefinition> _byKey =
            entries.ToDictionary(e => e.Key, StringComparer.OrdinalIgnoreCase);

        public IReadOnlyList<SpecialtyDefinition> All() => _byKey.Values.ToList();

        public bool TryGetByKey(string? key, out SpecialtyDefinition definition)
        {
            definition = null!;
            return !string.IsNullOrWhiteSpace(key) && _byKey.TryGetValue(key.Trim(), out definition!);
        }

        public ResolvedSpecialty Resolve(Persona persona) =>
            new(persona.SpecialtyKey ?? "unknown", persona.SpecialtyKey ?? "unknown", true, PersonaSpecialty.None);
    }

    [Fact]
    public void ЗаписьБезПризнака_СобственныеЗначения_КопияНеСоздаётся()
    {
        var p = Persona(_ => { });

        var display = PersonaDisplayResolver.Resolve(p);
        display.Role.Should().Be("Своя роль");
        display.Avatar.Should().BeSameAs(p.Avatar);
        display.RoleInherited.Should().BeFalse();
        display.AvatarInherited.Should().BeFalse();

        // Запись без признака — старая форма: ApplyToCopy возвращает ТУ ЖЕ ссылку,
        // копии на legacy-персонах нет (поведение не меняется)
        PersonaDisplayResolver.ApplyToCopy(p).Should().BeSameAs(p);
    }

    [Fact]
    public void ЯвноСвоиЗначения_КопияНеСоздаётся()
    {
        var p = Persona(x => x.Inheritance = new PersonaInheritance { Role = false, Avatar = false });

        PersonaDisplayResolver.ApplyToCopy(p).Should().BeSameAs(p,
            "явные false — то же, что собственные значения, подставлять нечего");
    }

    [Fact]
    public void ФлагСнят_РезолверОтдаётСвоиЗначенияКакЕсть()
    {
        // Контракт «явное значение побеждает наследование» (доработка шага 2, ревью
        // карточки c3aa96b3): персона с снятыми флагами (Role=false, Avatar=false) при
        // доступном источнике (специальность есть) — отображение отдаёт её собственную
        // роль и собственную картинку (kind/imageFile как есть), а не подпись
        // специальности и не фолбэк «инициалы». Источники наследования тут НЕ нужны:
        // явное действие человека снимает наследование, отображение следует за записью.
        var p = Persona(x => x.Inheritance = new PersonaInheritance { Role = false, Avatar = false });

        var display = PersonaDisplayResolver.Resolve(p);
        display.Role.Should().Be("Своя роль", "флаг false — своя роль, а не «Дизайнер» из каталога");
        display.Avatar.Should().BeSameAs(p.Avatar, "картинка своя: тот же экземпляр, не фолбэк специальности");
        display.Avatar.Kind.Should().Be(PersonaAvatarKind.Image);
        display.Avatar.ImageFile.Should().Be("avatar-own.png");
        display.RoleInherited.Should().BeFalse();
        display.AvatarInherited.Should().BeFalse();

        // Проекция в ответ: возвращается сама запись, копия не создаётся
        PersonaDisplayResolver.ApplyToCopy(p).Should().BeSameAs(p);
    }

    [Fact]
    public void УнаследованнаяРоль_БерётсяИзКаталогаСпециальности()
    {
        var p = Persona(x => x.Inheritance = new PersonaInheritance { Role = true });

        var display = PersonaDisplayResolver.Resolve(p);
        display.Role.Should().Be("Дизайнер", "подпись — из SpecialtyCatalog, своя роль игнорируется");
        display.RoleInherited.Should().BeTrue();
        display.AvatarInherited.Should().BeFalse("источники независимы: картинка остаётся своей");
        display.Avatar.Should().BeSameAs(p.Avatar);
    }

    [Fact]
    public void УнаследованнаяРольCustomЗаписи_БерётсяИзРеестра()
    {
        var registry = new RegistryStub(new SpecialtyDefinition
        {
            Key = "pilotReviewer",
            Label = "Пилот-ревьюер",
            Color = "cyan",
        });
        var p = Persona(x =>
        {
            x.Specialty = PersonaSpecialty.None;
            x.SpecialtyKey = "pilotReviewer";
            x.Role = null;
            x.Inheritance = new PersonaInheritance { Role = true };
        });

        var display = PersonaDisplayResolver.Resolve(p, registry);
        display.Role.Should().Be("Пилот-ревьюер");
        display.RoleInherited.Should().BeTrue();
    }

    [Fact]
    public void СпециальностиНет_РольПроваливаетсяНаСвою()
    {
        // None + нет ключа: источника у наследуемой роли нет — fail-safe на own,
        // «Не задана» вместо роли человека не показывается
        var p = Persona(x =>
        {
            x.Specialty = PersonaSpecialty.None;
            x.Inheritance = new PersonaInheritance { Role = true };
        });

        var display = PersonaDisplayResolver.Resolve(p);
        display.Role.Should().Be("Своя роль");
        display.RoleInherited.Should().BeTrue("источник заявлен, но не найден — own как значение");
    }

    [Fact]
    public void УнаследованныйАватарБезШва_ШтатныйФолбэкВЦветеСпециальности()
    {
        var p = Persona(x => x.Inheritance = new PersonaInheritance { Avatar = true });

        var display = PersonaDisplayResolver.Resolve(p);
        display.AvatarInherited.Should().BeTrue();
        display.Avatar.Kind.Should().Be(PersonaAvatarKind.Initials,
            "фото персоны при наследовании не отдаётся: хранилище картинок специальностей — отдельная волна");
        display.Avatar.Color.Should().Be("orange", "цвет роли из SpecialtyCatalog (Designer → orange)");
        display.Avatar.ImageFile.Should().BeNull("свой ImageFile в отображаемой картинке не остаётся");
        display.Role.Should().Be("Своя роль", "роль не наследуется — остаётся своей");
    }

    [Fact]
    public void УнаследованныйАватарСоШвом_БерётсяКартинкаСпециальности()
    {
        var p = Persona(x => x.Inheritance = new PersonaInheritance { Avatar = true });
        var specialtyImage = new PersonaAvatar { Kind = PersonaAvatarKind.Image, ImageFile = "designer.jpg" };

        var display = PersonaDisplayResolver.Resolve(p, specialtyAvatar: _ => specialtyImage);
        display.Avatar.Should().BeSameAs(specialtyImage);
        display.AvatarInherited.Should().BeTrue();
    }

    [Fact]
    public void ApplyToCopy_НеТрогаетОригиналИИмя()
    {
        var p = Persona(x => x.Inheritance = new PersonaInheritance { Role = true, Avatar = true });

        var copy = PersonaDisplayResolver.ApplyToCopy(p);

        copy.Should().NotBeSameAs(p);
        copy.Role.Should().Be("Дизайнер");
        copy.Avatar.Kind.Should().Be(PersonaAvatarKind.Initials);
        copy.Name.Should().Be("Майя", "name остаётся исходным именем: «Роль (Имя)» — не подменяет его");
        copy.Inheritance.Should().BeSameAs(p.Inheritance, "признаки-источники копия сохраняет как есть");
        copy.Handle.Should().Be("mayya");

        // Оригинал (запись кэша) не мутирован — унаследованные значения не материализуются
        p.Role.Should().Be("Своя роль");
        p.Avatar.Kind.Should().Be(PersonaAvatarKind.Image);
        p.Avatar.ImageFile.Should().Be("avatar-own.png");
    }

    [Fact]
    public void ApplyToCopy_УнаследованныйAvatarНеДелитЭкземплярСЗаписью()
    {
        // Унаследованная картинка — НОВЫЙ объект: правка копии не заденет запись кэша
        var avatarInherited = Persona(x => x.Inheritance = new PersonaInheritance { Avatar = true });
        PersonaDisplayResolver.ApplyToCopy(avatarInherited).Avatar
            .Should().NotBeSameAs(avatarInherited.Avatar);

        // Свой режим: копия делит аватар с оригиналом (инцидент не создаётся зря)
        var avatarOwn = Persona(x => x.Inheritance = new PersonaInheritance { Role = true });
        PersonaDisplayResolver.ApplyToCopy(avatarOwn).Avatar
            .Should().BeSameAs(avatarOwn.Avatar, "неунаследованный аватар не подменяется");
    }

    [Fact]
    public void ApplyToCopy_Список_ПрименяетсяПокачественно()
    {
        var plain = Persona(_ => { });
        var heir = Persona(x => x.Inheritance = new PersonaInheritance { Role = true });

        var list = PersonaDisplayResolver.ApplyToCopy(new[] { plain, heir });

        list[0].Should().BeSameAs(plain);
        list[1].Role.Should().Be("Дизайнер");
    }
}