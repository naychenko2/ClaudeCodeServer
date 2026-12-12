using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace ClaudeHomeServer.Tests.Services;

// Резолв усилия (фича tier-effort, правило Р1): усилие ищется по матрицам от самой узкой
// до матрицы, давшей модель, ВКЛЮЧИТЕЛЬНО; если модель дал слот владельца/инстанса —
// по всем матрицам. Фолбэк — Persona.Effort (источник persona-effort). Матрица этапа
// усилия не несёт. Шкала усилий — единственная, в Core (ModelCellRules.EffortScale).
public class ModelAssignmentResolverEffortTests
{
    private const string Owner = "user-1";

    private static (ModelAssignmentResolver Sut, SpecialtySettingsStore Specialty, UserStore Users) BuildWithSpecialty()
    {
        var dir = Path.Combine(Path.GetTempPath(), "cc-tests", Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        var config = TestConfig.Build(new() { ["DataPath"] = Path.Combine(dir, "projects.json") });
        var app = new AppSettingsService(config);
        app.Save(new AppSettings { ModelTierStrong = "slot-strong", ModelTierMedium = "slot-medium", ModelTierWeak = "slot-weak" });
        var users = new UserStore(config, new FakeHostEnvironment(), NullLogger<UserStore>.Instance);
        var specialty = TestSpecialtyStore.Create(config);
        return (new ModelAssignmentResolver(app, userTiers: new UserModelTierResolver(users, app),
            specialty: specialty), specialty, users);
    }

    // --- Наследование и переопределение ---

    [Fact]
    public void PersonaRoute_ПустаяПерсона_СпециальностьОтдаётУсилие()
    {
        var (sut, specialty, _) = BuildWithSpecialty();
        specialty.SetGlobal(new SpecialtySettingsLayer
        {
            Specialties = { ["backendExecutor"] = new SpecialtyTemplateSettings
                { DefaultTier = ModelTier.Strong, TierStrong = "spec-model", EffortStrong = "high" } },
        });
        var persona = new Persona { Specialty = PersonaSpecialty.BackendExecutor };

        var (model, effort) = sut.PersonaRoute(persona, Owner);

        model.Should().Be("spec-model");
        effort.Should().Be("high");
    }

    [Fact]
    public void PersonaRoute_ПустаяПерсона_ОтDefaultSpecialty()
    {
        var (sut, specialty, _) = BuildWithSpecialty();
        specialty.SetGlobal(new SpecialtySettingsLayer
        {
            DefaultSpecialty = new SpecialtyTemplateSettings
                { DefaultTier = ModelTier.Strong, EffortStrong = "medium" },
        });
        var persona = new Persona { Specialty = PersonaSpecialty.BackendExecutor };

        var d = sut.Preview(null, persona, PersonaSpecialty.BackendExecutor, Owner, null);

        d.Model.Should().Be("slot-strong", "ячеек модели нет — разворот падает на слот инстанса");
        d.Effort.Should().Be("medium");
        d.EffortSource.Should().Be(ModelAssignmentResolver.ModelSource.SpecialtyCell);
    }

    [Fact]
    public void PersonaRoute_ПереопределениеПерсоной_УсилиеПерсоныСильнееСпециальности()
    {
        var (sut, specialty, _) = BuildWithSpecialty();
        specialty.SetGlobal(new SpecialtySettingsLayer
        {
            Specialties = { ["backendExecutor"] = new SpecialtyTemplateSettings
                { DefaultTier = ModelTier.Strong, TierStrong = "spec-model", EffortStrong = "high" } },
        });
        var persona = new Persona
        {
            Specialty = PersonaSpecialty.BackendExecutor,
            TierStrong = "persona-model",
            EffortStrong = "low",
        };

        var (model, effort) = sut.PersonaRoute(persona, Owner);

        model.Should().Be("persona-model");
        effort.Should().Be("low", "матрица персоны уже — её усилие и есть ответ");
    }

    // --- Персона, у которой заданы ТОЛЬКО усилия: остаётся в списке матриц (индексы не разъезжаются) ---

    [Fact]
    public void PersonaRoute_ПерсонаТолькоSUсилием_МодельОтСпециальностиУсилиеОтПерсоны()
    {
        var (sut, specialty, _) = BuildWithSpecialty();
        specialty.SetGlobal(new SpecialtySettingsLayer
        {
            Specialties = { ["backendExecutor"] = new SpecialtyTemplateSettings
                { DefaultTier = ModelTier.Strong, TierStrong = "spec-model", EffortStrong = "high" } },
        });
        var persona = new Persona { Specialty = PersonaSpecialty.BackendExecutor, EffortStrong = "low" };

        var d = sut.Preview(null, persona, PersonaSpecialty.BackendExecutor, Owner, null);

        d.Model.Should().Be("spec-model", "ячейки модели персоны пусты — модель даёт специальность");
        d.Source.Should().Be(ModelAssignmentResolver.ModelSource.SpecialtyCell);
        d.Effort.Should().Be("low", "усилие персоны — самая узкая матрица, она и выигрывает");
        d.EffortSource.Should().Be(ModelAssignmentResolver.ModelSource.PersonaCell);
    }

    // --- Р1: усилие не ищется ДАЛЬШЕ матрицы-победителя ---

    [Fact]
    public void PersonaRoute_MaxСпециальностиНеПротекаетНаЛокальнуюМодельПерсоны()
    {
        var (sut, specialty, _) = BuildWithSpecialty();
        specialty.SetGlobal(new SpecialtySettingsLayer
        {
            Specialties = { ["backendExecutor"] = new SpecialtyTemplateSettings
                { DefaultTier = ModelTier.Strong, TierStrong = "spec-model", EffortStrong = "max" } },
        });
        var persona = new Persona { Specialty = PersonaSpecialty.BackendExecutor, TierStrong = "local-model" };

        var (model, effort) = sut.PersonaRoute(persona, Owner);

        model.Should().Be("local-model");
        effort.Should().BeNull(
            "матрица, давшая модель (персона), усилия не несёт — max специальности лежит ДАЛЬШЕ и не ищется");
    }

    // --- Фолбэк Persona.Effort ---

    [Fact]
    public void PersonaRoute_ПустыеЯчейки_FallbackPersonaEffort()
    {
        var (sut, specialty, _) = BuildWithSpecialty();
        specialty.SetGlobal(new SpecialtySettingsLayer
        {
            Specialties = { ["backendExecutor"] = new SpecialtyTemplateSettings { DefaultTier = ModelTier.Strong } },
        });
        var persona = new Persona { Specialty = PersonaSpecialty.BackendExecutor, Effort = "medium" };

        var d = sut.Preview(null, persona, PersonaSpecialty.BackendExecutor, Owner, null);

        d.Model.Should().Be("slot-strong");
        d.Effort.Should().Be("medium");
        d.EffortSource.Should().Be(ModelAssignmentResolver.ModelSource.PersonaEffort);
    }

    [Fact]
    public void PersonaRoute_ПустыеЯчейкиИПустойEffort_Null()
    {
        var (sut, specialty, _) = BuildWithSpecialty();
        specialty.SetGlobal(new SpecialtySettingsLayer
        {
            Specialties = { ["backendExecutor"] = new SpecialtyTemplateSettings { DefaultTier = ModelTier.Strong } },
        });
        var persona = new Persona { Specialty = PersonaSpecialty.BackendExecutor };

        var d = sut.Preview(null, persona, PersonaSpecialty.BackendExecutor, Owner, null);

        d.Effort.Should().BeNull();
        d.EffortSource.Should().BeNull();
    }

    [Fact]
    public void PersonaRoute_ЯвнаяМодельПерсоны_EffortИзPersonaEffort()
    {
        var (sut, _, _) = BuildWithSpecialty();
        var persona = new Persona { Model = "explicit-model", Effort = "high" };

        var (model, effort) = sut.PersonaRoute(persona, Owner);

        model.Should().Be("explicit-model");
        effort.Should().Be("high", "при явной модели матрицы не участвуют — усилие из Persona.Effort");
    }

    [Fact]
    public void PersonaRoute_ПустойРезолв_EffortИзPersonaEffort()
    {
        var (sut, _, _) = BuildWithSpecialty();
        var persona = new Persona { Effort = "low" };

        var (model, effort) = sut.PersonaRoute(persona, Owner);

        model.Should().BeNull("уровень не задан нигде — резолв пуст");
        effort.Should().Be("low");
    }

    [Fact]
    public void Preview_МатрицыНеДалиМодели_УсилиеPersonyPerezhivaetPadenieNaMesto()
    {
        // Хвост Р1 п.1 (сверка швов (в) п.2): инстанс БЕЗ слотов тира — PersonaModelDetailed
        // отдаёт Model=null, но Effort=persona.Effort (persona-effort). Preview падает на
        // место, и усилие обязано пережить падение: чат пишет Session.Effort = persona.Effort
        // (PersonaRoute → тот же обход), превью не имеет права его терять.
        // Мутация «убрать .WithEffort с возврата-на-место» — этот тест краснеет.
        var dir = Path.Combine(Path.GetTempPath(), "cc-tests", Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        var config = TestConfig.Build(new() { ["DataPath"] = Path.Combine(dir, "projects.json") });
        var app = new AppSettingsService(config);
        app.Save(new AppSettings()); // слотов тира нет: ни матрицы, ни слоты модели не дают
        var users = new UserStore(config, new FakeHostEnvironment(), NullLogger<UserStore>.Instance);
        var actions = new LocalActionOverridesStore(config);
        actions.Set(LocalActionCatalog.ChatPersona, "place-model");
        var sut = new ModelAssignmentResolver(app, actions, new UserModelTierResolver(users, app));
        var persona = new Persona { Effort = "high" };

        var d = sut.Preview(LocalActionCatalog.ChatPersona, persona, PersonaSpecialty.None, Owner, null);

        d.Model.Should().Be("place-model", "матрицы пусты — модель даёт назначение места");
        d.Effort.Should().Be("high", "усилие персоны переживает падение на место");
        d.EffortSource.Should().Be(ModelAssignmentResolver.ModelSource.PersonaEffort);
    }

    // --- Этап и уровень задачи ---

    [Fact]
    public void ExecutorRoute_ВыигравшийЭтап_EffortИзPersonaEffort()
    {
        var (sut, _, _) = BuildWithSpecialty();
        var persona = new Persona { Effort = "medium" };
        var task = new TaskItem
        {
            Title = "t", OwnerId = Owner,
            Stage = new StageSnapshot { TierStrong = "stage-model" },
        };

        var (model, effort) = sut.ExecutorRoute(task, persona, Owner);

        model.Should().Be("stage-model");
        effort.Should().Be("medium", "матрица этапа усилие не несёт — выиграл этап, усилие из Persona.Effort");
    }

    [Fact]
    public void ExecutorRoute_УровеньЗадачи_EffortПоМатрицамСпециальности()
    {
        var (sut, specialty, _) = BuildWithSpecialty();
        specialty.SetGlobal(new SpecialtySettingsLayer
        {
            Specialties = { ["backendExecutor"] = new SpecialtyTemplateSettings
                { TierStrong = "spec-model", EffortStrong = "high" } },
        });
        var persona = new Persona { Specialty = PersonaSpecialty.BackendExecutor };
        var task = new TaskItem { Title = "t", OwnerId = Owner, ModelTier = ModelTier.Strong };

        var (model, effort) = sut.ExecutorRoute(task, persona, Owner);

        model.Should().Be("spec-model");
        effort.Should().Be("high");
    }

    [Fact]
    public void ExecutorRoute_СлотВладельца_EffortПоВсемМатрицам()
    {
        var (sut, specialty, users) = BuildWithSpecialty();
        var user = users.Add("u-owner", "password123", "user");
        users.SetModelTiers(user.Id, strong: "owner-model", null, null);
        specialty.SetGlobal(new SpecialtySettingsLayer
        {
            Specialties = { ["backendExecutor"] = new SpecialtyTemplateSettings { EffortStrong = "high" } },
        });
        var persona = new Persona { Specialty = PersonaSpecialty.BackendExecutor };
        var task = new TaskItem { Title = "t", OwnerId = user.Id, ModelTier = ModelTier.Strong };

        var (model, effort) = sut.ExecutorRoute(task, persona, user.Id);

        model.Should().Be("owner-model");
        effort.Should().Be("high", "модель дал слот владельца — усилие ищется по всем матрицам");
    }

    // --- Ячейки effort этапа-слепка: явное усилие выбранного тира прежде остальных матриц ---

    [Fact]
    public void ExecutorRoute_EffortЭтапа_ПреждеОстальныхМатриц()
    {
        var (sut, specialty, _) = BuildWithSpecialty();
        specialty.SetGlobal(new SpecialtySettingsLayer
        {
            Specialties = { ["backendExecutor"] = new SpecialtyTemplateSettings
                { TierStrong = "spec-model", EffortStrong = "high" } },
        });
        var persona = new Persona { Specialty = PersonaSpecialty.BackendExecutor, Effort = "low" };
        // Слепок с effort БЕЗ ячейки модели — усилие всё равно применяется
        var task = new TaskItem
        {
            Title = "t", OwnerId = Owner, ModelTier = ModelTier.Strong,
            Stage = new StageSnapshot { EffortStrong = "xhigh" },
        };

        var (model, effort) = sut.ExecutorRoute(task, persona, Owner);

        model.Should().Be("spec-model", "настройки effort этапа не меняют выбор модели");
        effort.Should().Be("xhigh", "усилие этапа применяется прежде матриц персоны и специальности");
    }

    [Fact]
    public void ExecutorRoute_EffortЭтапаДругогоТира_НеПрименяется()
    {
        var (sut, specialty, _) = BuildWithSpecialty();
        specialty.SetGlobal(new SpecialtySettingsLayer
        {
            Specialties = { ["backendExecutor"] = new SpecialtyTemplateSettings
                { TierStrong = "spec-model", EffortStrong = "high" } },
        });
        var persona = new Persona { Specialty = PersonaSpecialty.BackendExecutor };
        // Этап закрепил усилие только за Weak — уровень задачи Strong его не касается
        var task = new TaskItem
        {
            Title = "t", OwnerId = Owner, ModelTier = ModelTier.Strong,
            Stage = new StageSnapshot { EffortWeak = "xhigh" },
        };

        var (model, effort) = sut.ExecutorRoute(task, persona, Owner);

        model.Should().Be("spec-model");
        effort.Should().Be("high", "ячейка effort другого тира не применяется — берётся матрица специальности");
    }

    [Fact]
    public void ExecutorRoute_БезУровняЗадачи_EffortЭтапаПоУровнюЭтапа()
    {
        var (sut, specialty, _) = BuildWithSpecialty();
        specialty.SetGlobal(new SpecialtySettingsLayer
        {
            Specialties = { ["backendExecutor"] = new SpecialtyTemplateSettings { EffortWeak = "high" } },
        });
        var persona = new Persona { Specialty = PersonaSpecialty.BackendExecutor };
        // Уровень не задан ни задачей, ни персоной: работает уровень этапа (Weak)
        var task = new TaskItem
        {
            Title = "t", OwnerId = Owner,
            Stage = new StageSnapshot { DefaultTier = ModelTier.Weak, EffortWeak = "medium" },
        };

        var (model, effort) = sut.ExecutorRoute(task, persona, Owner);

        model.Should().Be("slot-weak", "ячеек модели нет — разворот падает на слот инстанса");
        effort.Should().Be("medium", "усилие этапа (Weak) прежде усилия специальности (Weak)");
    }

    [Fact]
    public void ExecutorRoute_БезПерсоны_EffortЭтапаДоезжает()
    {
        var (sut, _, _) = BuildWithSpecialty();
        var task = new TaskItem
        {
            Title = "t", OwnerId = Owner,
            Stage = new StageSnapshot { TierStrong = "stage-model", EffortStrong = "xhigh" },
        };

        var (model, effort) = sut.ExecutorRoute(task, persona: null, Owner);

        model.Should().Be("stage-model");
        effort.Should().Be("xhigh", "у исполнителя без персоны усилие берётся только из этапа");
    }

    [Fact]
    public void ExecutorRoute_БезПерсоны_EffortOnlyЭтапНеТеряется()
    {
        // Доработка Ф-1 (вердикт d7a68891): у исполнителя БЕЗ персоны и БЕЗ уровня задачи
        // этап с effort-ячейками (без ячеек модели) не должен терять усилие — guard :114
        // глушил его. Модель остаётся null (сессия возьмёт назначение места), усилие —
        // по уровню места.
        var (sut, _, _) = BuildWithSpecialty();
        var task = new TaskItem
        {
            Title = "t", OwnerId = Owner,
            Stage = new StageSnapshot { EffortStrong = "xhigh" },
        };

        var (model, effort) = sut.ExecutorRoute(task, persona: null, Owner);

        model.Should().BeNull("effort-ячейки не участвуют в выборе модели — решает место");
        effort.Should().Be("xhigh", "усилие effort-only этапа применяется на уровне места");
    }

    [Fact]
    public void ExecutorRoute_ЭтапТолькоSEffort_ВыборМоделиНеМеняется()
    {
        var (sut, specialty, _) = BuildWithSpecialty();
        specialty.SetGlobal(new SpecialtySettingsLayer
        {
            Specialties = { ["backendExecutor"] = new SpecialtyTemplateSettings
                { TierStrong = "spec-model", EffortStrong = "high" } },
        });
        var persona = new Persona { Specialty = PersonaSpecialty.BackendExecutor };
        // Этап с effort без матрицы модели: модель прежняя, усилие — этапа
        var task = new TaskItem
        {
            Title = "t", OwnerId = Owner, ModelTier = ModelTier.Strong,
            Stage = new StageSnapshot { EffortStrong = "low" },
        };

        var (model, effort) = sut.ExecutorRoute(task, persona, Owner);

        model.Should().Be("spec-model", "этап без ячеек модели не участвует в выборе модели");
        effort.Should().Be("low");
    }

    [Fact]
    public void ExecutorRoute_ЯвнаяМодельПерсоны_СемантикаPersonaEffortПрежняя()
    {
        var (sut, _, _) = BuildWithSpecialty();
        var persona = new Persona { Model = "explicit-model", Effort = "high" };
        var task = new TaskItem
        {
            Title = "t", OwnerId = Owner,
            Stage = new StageSnapshot { EffortStrong = "xhigh" },
        };

        var (model, effort) = sut.ExecutorRoute(task, persona, Owner);

        model.Should().Be("explicit-model");
        effort.Should().Be("high",
            "при явной модели персоны матрицы не участвуют — текущая семантика Persona.Effort сохранена");
    }

    [Fact]
    public void ExecutorRoute_ЭтапВерхнимРегистром_ПриводитсяКНижнему()
    {
        var (sut, _, _) = BuildWithSpecialty();
        // Ручная правка JSON слепка в верхнем регистре: та же нормализация, что у матриц
        var task = new TaskItem
        {
            Title = "t", OwnerId = Owner, ModelTier = ModelTier.Strong,
            Stage = new StageSnapshot { EffortStrong = " XHIGH " },
        };

        var (_, effort) = sut.ExecutorRoute(task, persona: null, Owner);

        effort.Should().Be("xhigh");
    }

    // --- Пин сабагента ---

    [Fact]
    public void PersonaSubagentPin_EffortИзРезолваПерсоны()
    {
        var (sut, specialty, _) = BuildWithSpecialty();
        // Дефолтный уровень места «сабагенты-консультанты» — Medium: усилие берётся по нему
        specialty.SetGlobal(new SpecialtySettingsLayer
        {
            Specialties = { ["backendExecutor"] = new SpecialtyTemplateSettings { EffortMedium = "high" } },
        });
        var persona = new Persona { Specialty = PersonaSpecialty.BackendExecutor };

        var (model, effort) = sut.PersonaSubagentPin(persona, Owner);

        effort.Should().Be("high", "место «сабагенты-консультанты» усилие не несёт — оно из матриц персоны");
        model.Should().NotBeNull("пин резолвится до места, как и раньше");
    }

    [Fact]
    public void PersonaRoute_ЯчейкаВерхнимРегистром_ПриводитсяКНижнему()
    {
        var (sut, _, _) = BuildWithSpecialty();
        // Ручная правка JSON в верхнем регистре (стор нормализует ячейку на записи, а здесь
        // персона собрана напрямую): резолвер обязан привести усилие к нижнему регистру,
        // иначе сырое «HIGH» уйдёт в --effort (хвост R1 п.3)
        var persona = new Persona { TierStrong = "persona-model", EffortStrong = "HIGH" };

        var (model, effort) = sut.PersonaRoute(persona, Owner, ModelTier.Strong);

        effort.Should().Be("high", "усилие ячейки приводится к нижнему регистру при резолве");
        model.Should().Be("persona-model");
    }

    // --- Шкала усилий: единственная, в Core ---

    [Fact]
    public void ШкалаУсилий_ВалидацияИНормализация()
    {
        ModelCellRules.EffortScale.Should().Equal("low", "medium", "high", "xhigh", "max");
        ModelCellRules.ValidateEffortCell(null).Should().BeNull();
        ModelCellRules.ValidateEffortCell("  ").Should().BeNull("пусто — ячейка не задана, это валидно");
        ModelCellRules.ValidateEffortCell(" HIGH ").Should().BeNull("trim и нижний регистр");
        ModelCellRules.ValidateEffortCell("turbo").Should().NotBeNull("незнакомое значение — отказ");
        ModelCellRules.NormalizeEffortCell("  High ").Should().Be("high");
        ModelCellRules.NormalizeEffortCell("   ").Should().BeNull();
    }

    [Fact]
    public void SpecialtyStore_НеизвестноеУсилие_SetGlobalОтказ()
    {
        var (_, specialty, _) = BuildWithSpecialty();

        var error = specialty.SetGlobal(new SpecialtySettingsLayer
        {
            Specialties = { ["backendExecutor"] = new SpecialtyTemplateSettings { EffortStrong = "turbo" } },
        });

        error.Should().NotBeNull().And.Contain("turbo");
    }

    // --- Регресс EffortFor: шкала переехала в Core, подмена не изменилась ---

    [Fact]
    public void EffortFor_Регресс_ПодгонкаВнизУПровайдераСSupportedEfforts()
    {
        var config = TestConfig.Build(new()
        {
            ["LlmProviders:local-qwen:DisplayName"] = "Локальная Qwen3.8-27B",
            ["LlmProviders:local-qwen:AnthropicBaseUrl"] = "http://127.0.0.1:8080",
            ["LlmProviders:local-qwen:IsLocal"] = "true",
            ["LlmProviders:local-qwen:SupportedEfforts:0"] = "low",
            ["LlmProviders:local-qwen:SupportedEfforts:1"] = "medium",
            ["LlmProviders:local-qwen:SupportedEfforts:2"] = "xhigh",
            ["LlmProviders:local-qwen:Models:0:Id"] = "qwen38-27b",
        });
        var reg = new LlmProviderRegistry(config);

        reg.EffortFor("qwen38-27b", "max").Should().Be("xhigh",
            "ближайший снизу по шкале ModelCellRules.EffortScale");
        reg.EffortFor("qwen38-27b", "high").Should().Be("medium");
    }
}