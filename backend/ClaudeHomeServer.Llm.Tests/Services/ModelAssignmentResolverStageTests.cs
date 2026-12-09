using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace ClaudeHomeServer.Tests.Services;

// Модель исполнителя по слепку этапа (B3, И4): матрица этапа стоит ПЕРЕД персоной и специальностью,
// уровень этапа заменяет дефолт места, явная Persona.Model сильнее этапа. Читается только
// task.Stage — шаблон резолвер не знает вовсе.
// Цепочка уровней (решение 09.12.2026): задача/этап → персона (Persona.ModelTier) →
// специальность → дефолт места; tierOrigin — кто задал уровень.
public class ModelAssignmentResolverStageTests
{
    private const string Owner = "user-1";

    private static ModelAssignmentResolver Build()
    {
        var dir = Path.Combine(Path.GetTempPath(), "cc-tests", Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        var config = TestConfig.Build(new() { ["DataPath"] = Path.Combine(dir, "projects.json") });
        var app = new AppSettingsService(config);
        app.Save(new AppSettings { ModelTierStrong = "slot-strong", ModelTierMedium = "slot-medium", ModelTierWeak = "slot-weak" });
        var users = new UserStore(config, new FakeHostEnvironment(), NullLogger<UserStore>.Instance);
        return new ModelAssignmentResolver(app, userTiers: new UserModelTierResolver(users, app));
    }

    // Резолвер со сторами специальностей (DefaultTier специальности — источник уровня)
    private static (ModelAssignmentResolver Sut, SpecialtySettingsStore Specialty) BuildWithSpecialty()
    {
        var dir = Path.Combine(Path.GetTempPath(), "cc-tests", Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        var config = TestConfig.Build(new() { ["DataPath"] = Path.Combine(dir, "projects.json") });
        var app = new AppSettingsService(config);
        app.Save(new AppSettings { ModelTierStrong = "slot-strong", ModelTierMedium = "slot-medium", ModelTierWeak = "slot-weak" });
        var users = new UserStore(config, new FakeHostEnvironment(), NullLogger<UserStore>.Instance);
        var specialty = ClaudeHomeServer.Tests.Helpers.TestSpecialtyStore.Create(config);
        return (new ModelAssignmentResolver(app, userTiers: new UserModelTierResolver(users, app),
            specialty: specialty), specialty);
    }

    private static TaskItem Task(StageSnapshot? stage, ModelTier? tier = null) =>
        new() { Title = "t", OwnerId = Owner, Stage = stage, ModelTier = tier };

    [Fact]
    public void ExecutorModel_УровеньЗадачи_МатрицаЭтапаСильнееПерсоны()
    {
        var persona = new Persona { TierStrong = "persona-strong" };
        var stage = new StageSnapshot { TierStrong = "stage-strong" };

        Build().ExecutorModel(Task(stage, ModelTier.Strong), persona, Owner).Should().Be("stage-strong");
    }

    [Fact]
    public void ExecutorModel_ЯчейкиЭтапаНет_ПадаетНаПерсонуПотомСлот()
    {
        var persona = new Persona { TierStrong = "persona-strong" };
        var stage = new StageSnapshot { TierWeak = "stage-weak" };
        var sut = Build();

        sut.ExecutorModel(Task(stage, ModelTier.Strong), persona, Owner).Should().Be("persona-strong");
        sut.ExecutorModel(Task(stage, ModelTier.Medium), persona, Owner).Should().Be("slot-medium");
    }

    [Fact]
    public void ExecutorModel_БезУровняЗадачи_УровеньЭтапаЗаменяетДефолтМеста()
    {
        var persona = new Persona { TierStrong = "persona-strong", TierWeak = "persona-weak" };
        var stage = new StageSnapshot { DefaultTier = ModelTier.Weak };

        // дефолт места «исполнитель» — Strong, но этап просит Weak → ячейка персоны слабого уровня
        Build().ExecutorModel(Task(stage), persona, Owner).Should().Be("persona-weak");
    }

    [Fact]
    public void ExecutorModel_ЯвнаяМодельПерсоны_СильнееЭтапа()
    {
        var persona = new Persona { Model = "explicit-model" };
        var stage = new StageSnapshot { TierStrong = "stage-strong", DefaultTier = ModelTier.Strong };

        Build().ExecutorModel(Task(stage), persona, Owner).Should().Be("explicit-model");
    }

    [Fact]
    public void ExecutorModel_БезПерсоныСМатрицейЭтапа_БерётЯчейкуЭтапа()
    {
        var stage = new StageSnapshot { TierMedium = "stage-medium", DefaultTier = ModelTier.Medium };

        Build().ExecutorModel(Task(stage), null, Owner).Should().Be("stage-medium");
    }

    [Fact]
    public void ExecutorModel_БезЭтапаИБезПерсоны_Null_КакРаньше()
    {
        Build().ExecutorModel(Task(null), null, Owner).Should().BeNull();
    }

    [Fact]
    public void ExecutorModel_СлепокБезМатрицыИУровня_НичегоНеМеняет()
    {
        var persona = new Persona { TierStrong = "persona-strong" };

        Build().ExecutorModel(Task(new StageSnapshot { Role = "step" }), persona, Owner).Should().Be("persona-strong");
    }

    // --- Цепочка уровней с Persona.ModelTier (решение 09.12.2026):
    //     задача/этап → персона → специальность → дефолт места ---

    [Fact]
    public void Preview_ModelTierNull_СпециальностьStrong_TierOriginSpecialty()
    {
        // Наследование: уровня у персоны нет — уровень даёт специальность
        var (sut, specialty) = BuildWithSpecialty();
        specialty.SetGlobal(new SpecialtySettingsLayer
        {
            Specialties = { ["backendExecutor"] = new SpecialtyTemplateSettings { DefaultTier = ModelTier.Strong } },
        });
        var persona = new Persona { Specialty = PersonaSpecialty.BackendExecutor };

        var d = sut.Preview(null, persona, PersonaSpecialty.BackendExecutor, Owner, null);

        d.EffectiveTier.Should().Be(ModelTier.Strong);
        d.TierOrigin.Should().Be("specialty");
        d.Model.Should().Be("slot-strong", "ячеек нет — разворот падает на слот инстанса");
    }

    [Fact]
    public void Preview_ModelTierWeak_СпециальностьStrong_TierOriginPersona()
    {
        // Уровень персоны сильнее специальности: weak персоны перебивает DefaultTier=Strong
        var (sut, specialty) = BuildWithSpecialty();
        specialty.SetGlobal(new SpecialtySettingsLayer
        {
            Specialties = { ["backendExecutor"] = new SpecialtyTemplateSettings { DefaultTier = ModelTier.Strong } },
        });
        var persona = new Persona { Specialty = PersonaSpecialty.BackendExecutor, ModelTier = ModelTier.Weak };

        var d = sut.Preview(null, persona, PersonaSpecialty.BackendExecutor, Owner, null);

        d.EffectiveTier.Should().Be(ModelTier.Weak);
        d.TierOrigin.Should().Be("persona");
        d.Model.Should().Be("slot-weak");
    }

    [Fact]
    public void Preview_УровеньЗадачи_СильнееУровняПерсоны_TierOriginTask()
    {
        var (sut, _) = BuildWithSpecialty();
        var persona = new Persona { ModelTier = ModelTier.Weak };

        var d = sut.Preview(null, persona, PersonaSpecialty.None, Owner, ModelTier.Strong);

        d.EffectiveTier.Should().Be(ModelTier.Strong);
        d.TierOrigin.Should().Be("task");
        d.Model.Should().Be("slot-strong");
    }

    [Fact]
    public void ExecutorModel_УровеньЭтапа_СильнееУровняПерсоны()
    {
        // Уровень этапа встаёт на место уровня задачи (overrideOrigin "stage") и сильнее
        // Persona.ModelTier: без этапа персона шла бы слабым уровнем (slot-weak)
        var persona = new Persona { ModelTier = ModelTier.Weak };
        var stage = new StageSnapshot { DefaultTier = ModelTier.Strong };

        Build().ExecutorModel(Task(stage), persona, Owner).Should().Be("slot-strong");
    }

    [Fact]
    public void Preview_ЯвнаяМодель_СильнееЛюбогоУровня_SourcePersonaModel()
    {
        var (sut, _) = BuildWithSpecialty();
        var persona = new Persona { Model = "explicit-model", ModelTier = ModelTier.Weak };

        var d = sut.Preview(null, persona, PersonaSpecialty.None, Owner, ModelTier.Strong);

        d.Source.Should().Be(ModelAssignmentResolver.ModelSource.PersonaModel);
        d.Model.Should().Be("explicit-model");
    }
}
