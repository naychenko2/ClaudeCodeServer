using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Backup;
using ClaudeHomeServer.Services.ProjectIcons;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// Каталог специальностей: wire-ключи, подписи (в т.ч. четырёх исполнительских),
// семейство исполнителя и дефолтные шаблоны прав.
public class SpecialtyCatalogTests
{
    [Fact]
    public void Keys_WireЗначения_CamelCase()
    {
        SpecialtyCatalog.KeyOf(PersonaSpecialty.Executor).Should().Be("executor");
        SpecialtyCatalog.KeyOf(PersonaSpecialty.BackendExecutor).Should().Be("backendExecutor");
        SpecialtyCatalog.KeyOf(PersonaSpecialty.FrontendExecutor).Should().Be("frontendExecutor");
        SpecialtyCatalog.KeyOf(PersonaSpecialty.DevopsExecutor).Should().Be("devopsExecutor");
        SpecialtyCatalog.KeyOf(PersonaSpecialty.None).Should().Be("none");
    }

    [Fact]
    public void Labels_ЧетыреИсполнительскиеПодписи_Утверждённые()
    {
        SpecialtyCatalog.Label(PersonaSpecialty.Executor).Should().Be("Исполнитель (универсальный)");
        SpecialtyCatalog.Label(PersonaSpecialty.BackendExecutor).Should().Be("Исполнитель (бэкенд)");
        SpecialtyCatalog.Label(PersonaSpecialty.FrontendExecutor).Should().Be("Исполнитель (фронтенд)");
        SpecialtyCatalog.Label(PersonaSpecialty.DevopsExecutor).Should().Be("Исполнитель (DevOps)");
    }

    [Fact]
    public void Labels_ОстальныеСпециальности_Стабильны()
    {
        SpecialtyCatalog.Label(PersonaSpecialty.Analyst).Should().Be("Аналитик");
        SpecialtyCatalog.Label(PersonaSpecialty.Tester).Should().Be("Тестировщик");
        SpecialtyCatalog.Label(PersonaSpecialty.None).Should().Be("Не задана");
    }

    [Fact]
    public void Catalog_ПокрываетВсеЗначенияEnum()
    {
        SpecialtyCatalog.All.Select(e => e.Specialty)
            .Should().BeEquivalentTo(Enum.GetValues<PersonaSpecialty>());
    }

    // Имена значков рисует фронт динамическим компонентом lucide-react, и серверное
    // значение он предпочитает своему фолбэку: несуществующее имя даст ошибку в консоли
    // и пустой значок роли (QA B1, 25.08.2026 — «chart», «checks», «flask» и др.).
    // Белый список — генерируемая копия установленного пакета (см. LucideGlyphs).
    [Fact]
    public void Icons_ВсеРоли_СуществуютВНабореLucide()
    {
        var roles = SpecialtyCatalog.All.Where(e => e.Specialty != PersonaSpecialty.None);
        foreach (var entry in roles)
        {
            entry.Icon.Should().NotBeNullOrWhiteSpace($"у роли {entry.Label} задан значок");
            LucideGlyphs.Contains(entry.Icon).Should().BeTrue(
                $"имя значка «{entry.Icon}» роли «{entry.Label}» обязано существовать в установленном lucide-react");
        }
        roles.Should().HaveCount(14);
    }

    // Значки записей реестра рисует тот же фронт: разрешённое записи имя вне установленного
    // lucide-react дало бы ошибку в консоли и пустой значок. Каталог покрыт выше, здесь
    // сторож именно расширения белого списка записи (RegistryIcons).
    [Fact]
    public void AllowedIcons_ВсеЗначки_СуществуютВНабореLucide()
    {
        foreach (var icon in SpecialtyCatalog.AllowedIcons)
            LucideGlyphs.Contains(icon).Should().BeTrue(
                $"имя значка «{icon}» из белого списка записи обязано существовать в lucide-react");
    }

    [Fact]
    public void Icons_УтверждённыеИмена_Стабильны()
    {
        SpecialtyCatalog.Get(PersonaSpecialty.Analyst).Icon.Should().Be("chart-line");
        SpecialtyCatalog.Get(PersonaSpecialty.Planner).Icon.Should().Be("list-checks");
        SpecialtyCatalog.Get(PersonaSpecialty.Tester).Icon.Should().Be("flask-conical");
        SpecialtyCatalog.Get(PersonaSpecialty.Mentor).Icon.Should().Be("graduation-cap");
        SpecialtyCatalog.Get(PersonaSpecialty.Consultant).Icon.Should().Be("lightbulb");
        SpecialtyCatalog.Get(PersonaSpecialty.Secretary).Icon.Should().Be("notebook-pen");
        SpecialtyCatalog.Get(PersonaSpecialty.Coordinator).Icon.Should().Be("share-2");
        SpecialtyCatalog.Get(PersonaSpecialty.Librarian).Icon.Should().Be("book-open");
        SpecialtyCatalog.Get(PersonaSpecialty.FrontendExecutor).Icon.Should().Be("monitor-smartphone");
        SpecialtyCatalog.Get(PersonaSpecialty.DevopsExecutor).Icon.Should().Be("package");
    }

    [Fact]
    public void ExecutorFamily_ЧетыреИсполнителя()
    {
        SpecialtyCatalog.IsExecutorKind(PersonaSpecialty.Executor).Should().BeTrue();
        SpecialtyCatalog.IsExecutorKind(PersonaSpecialty.BackendExecutor).Should().BeTrue();
        SpecialtyCatalog.IsExecutorKind(PersonaSpecialty.FrontendExecutor).Should().BeTrue();
        SpecialtyCatalog.IsExecutorKind(PersonaSpecialty.DevopsExecutor).Should().BeTrue();

        SpecialtyCatalog.IsExecutorKind(PersonaSpecialty.Tester).Should().BeFalse();
        SpecialtyCatalog.IsExecutorKind(PersonaSpecialty.Reviewer).Should().BeFalse();
        SpecialtyCatalog.IsExecutorKind(PersonaSpecialty.None).Should().BeFalse();
    }

    [Fact]
    public void DefaultTemplate_УИсполнительскихПолныйДоступИВсеИнструменты()
    {
        foreach (var specialty in new[]
                 {
                     PersonaSpecialty.Executor,
                     PersonaSpecialty.BackendExecutor,
                     PersonaSpecialty.FrontendExecutor,
                     PersonaSpecialty.DevopsExecutor,
                 })
        {
            var template = SpecialtyCatalog.Get(specialty).DefaultTemplate;
            template.Should().NotBeNull($"у специальности {specialty} есть шаблон");
            template!.Access.Should().Be(PersonaAccess.Full);
            template.Tools.Should().BeNull("null — все возможности");
            template.DisallowedTools.Should().BeNull();
        }
    }

    [Fact]
    public void DefaultTemplate_НеИсполнительские_БезШаблона()
    {
        SpecialtyCatalog.Get(PersonaSpecialty.Analyst).DefaultTemplate.Should().BeNull();
        SpecialtyCatalog.Get(PersonaSpecialty.None).DefaultTemplate.Should().BeNull();
    }

    [Fact]
    public void TryGetByKey_ИзвестныеКлючи_ВЛюбомРегистре()
    {
        SpecialtyCatalog.TryGetByKey("backendExecutor", out var entry).Should().BeTrue();
        entry.Specialty.Should().Be(PersonaSpecialty.BackendExecutor);

        SpecialtyCatalog.TryGetByKey("devopsExecutor", out var devops).Should().BeTrue();
        devops.Specialty.Should().Be(PersonaSpecialty.DevopsExecutor);

        SpecialtyCatalog.TryGetByKey("backend-executor", out _).Should().BeFalse();
        SpecialtyCatalog.TryGetByKey("BackendExecutor", out var ci).Should().BeTrue();
        ci.Specialty.Should().Be(PersonaSpecialty.BackendExecutor);

        SpecialtyCatalog.TryGetByKey("  executor  ", out var trimmed).Should().BeTrue();
        trimmed.Specialty.Should().Be(PersonaSpecialty.Executor);
    }

    [Fact]
    public void TryGetByKey_Неизвестные_Ложь()
    {
        SpecialtyCatalog.TryGetByKey("no-such", out _).Should().BeFalse();
        SpecialtyCatalog.TryGetByKey("", out _).Should().BeFalse();
        SpecialtyCatalog.TryGetByKey(null, out _).Should().BeFalse();
    }

    [Theory]
    [InlineData(PersonaSpecialty.Secretary)]
    [InlineData(PersonaSpecialty.Coordinator)]
    [InlineData(PersonaSpecialty.Planner)]
    [InlineData(PersonaSpecialty.Analyst)]
    [InlineData(PersonaSpecialty.Librarian)]
    public void CanWriteNotes_TrueДляРазрешённыхСпециальностей(PersonaSpecialty specialty)
        => SpecialtyCatalog.CanWriteNotes(specialty).Should().BeTrue();

    [Theory]
    [InlineData(PersonaSpecialty.None)]
    [InlineData(PersonaSpecialty.Reviewer)]
    [InlineData(PersonaSpecialty.Executor)]
    [InlineData(PersonaSpecialty.Mentor)]
    [InlineData(PersonaSpecialty.Designer)]
    [InlineData(PersonaSpecialty.Consultant)]
    [InlineData(PersonaSpecialty.Tester)]
    [InlineData(PersonaSpecialty.BackendExecutor)]
    [InlineData(PersonaSpecialty.FrontendExecutor)]
    [InlineData(PersonaSpecialty.DevopsExecutor)]
    public void CanWriteNotes_FalseДляОстальных(PersonaSpecialty specialty)
        => SpecialtyCatalog.CanWriteNotes(specialty).Should().BeFalse();

    [Theory]
    [InlineData(PersonaSpecialty.Secretary)]
    [InlineData(PersonaSpecialty.Coordinator)]
    [InlineData(PersonaSpecialty.Planner)]
    public void CanWriteTasks_TrueДляРазрешённыхСпециальностей(PersonaSpecialty specialty)
        => SpecialtyCatalog.CanWriteTasks(specialty).Should().BeTrue();

    [Theory]
    [InlineData(PersonaSpecialty.None)]
    [InlineData(PersonaSpecialty.Analyst)]
    [InlineData(PersonaSpecialty.Librarian)]
    [InlineData(PersonaSpecialty.Reviewer)]
    [InlineData(PersonaSpecialty.Executor)]
    [InlineData(PersonaSpecialty.Mentor)]
    [InlineData(PersonaSpecialty.Designer)]
    [InlineData(PersonaSpecialty.Consultant)]
    [InlineData(PersonaSpecialty.Tester)]
    [InlineData(PersonaSpecialty.BackendExecutor)]
    [InlineData(PersonaSpecialty.FrontendExecutor)]
    [InlineData(PersonaSpecialty.DevopsExecutor)]
    public void CanWriteTasks_FalseДляОстальных(PersonaSpecialty specialty)
        => SpecialtyCatalog.CanWriteTasks(specialty).Should().BeFalse();

    // B1a2: B1-хардкод снят, формат SpecialtyKey аддитивен — старого кода он не ломает.
    [Fact]
    public void BackupSchema_Версия12_СпециальностьКлючАддитивна()
    {
        BackupSchema.Version.Should().Be(12);
    }

    // --- Реестр специальностей-данных: «ключ известен» = каталог ∪ реестр ---

    [Fact]
    public void IsKnownKey_КаталогИРеестр_ИзвестныеНеОтбрасываются()
    {
        var registry = new RegistryStub(new SpecialtyDefinition
        {
            Key = "teamReviewer",
            Label = "Тим-ревьюер",
            Base = PersonaSpecialty.Reviewer,
            Icon = "shield",
            Color = "red",
        });

        SpecialtyCatalog.IsKnownKey("backendExecutor", registry).Should().BeTrue("встроенный ключ");
        SpecialtyCatalog.IsKnownKey("teamReviewer", registry).Should().BeTrue("ключ реестра");
        SpecialtyCatalog.IsKnownKey("teamreviewer", registry).Should().BeTrue("без учёта регистра");
        SpecialtyCatalog.IsKnownKey("unknownKey", registry).Should().BeFalse();
        SpecialtyCatalog.IsKnownKey("teamReviewer", null).Should().BeFalse("без реестра — только каталог");
    }

    private sealed class RegistryStub : ISpecialtyRegistry
    {
        private readonly Dictionary<string, SpecialtyDefinition> _entries;

        public RegistryStub(params SpecialtyDefinition[] entries) =>
            _entries = entries.ToDictionary(e => e.Key, StringComparer.OrdinalIgnoreCase);

        public IReadOnlyList<SpecialtyDefinition> All() => _entries.Values.ToList();

        public bool TryGetByKey(string? key, out SpecialtyDefinition definition)
        {
            if (!string.IsNullOrWhiteSpace(key)
                && _entries.TryGetValue(key.Trim(), out var found))
            {
                definition = found;
                return true;
            }
            definition = null!;
            return false;
        }

        public ResolvedSpecialty Resolve(Persona persona) => throw new NotSupportedException();
    }
}
