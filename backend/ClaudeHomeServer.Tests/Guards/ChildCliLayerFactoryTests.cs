using ClaudeHomeServer.Controllers;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.ChildMode;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Plugins;
using ClaudeHomeServer.Services.Sessions;
using ClaudeHomeServer.Services.Spend;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using FluentAssertions.Execution;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Guards;

/// <summary>
/// И1 (KM-B3b), сторона сборки хода: детский слой запретов встроенных инструментов в
/// PersonaLayerBuilder (п.11), пустой источник плагинов в TurnLaunchContextFactory (п.13) и отказ
/// автоматике персон детского владельца (п.18). Идут через настоящие фабрики, как ChildLaunchPinTests.
/// </summary>
[Trait("Category", "Host")]
public class ChildCliLayerFactoryTests : IClassFixture<ChildCliLayerFactoryTests.Hosts>
{
    // Хост на КЛАСС (храповик «хост на класс»): тесты хост не мутируют, детская политика и гейт строятся
    // локально поверх его DI, поэтому порядок тестов не важен
    public sealed class Hosts : TestWebApplicationFactory;

    private readonly Hosts _host;

    public ChildCliLayerFactoryTests(Hosts host) => _host = host;

    // Ребёнок — уникальный id на тест: живой маршрут резолвится по первому проекту-предмету
    // совпадающего предмета (ChildModeGate.cs:234), общий id на класс привёл бы чужого руководителя.
    private static string NewKid() => "kid-cli-" + Guid.NewGuid().ToString("N");

    private sealed class FakePolicy(string kid, ChildPolicySnapshot? snapshot) : IChildModePolicy
    {
        public ChildPolicySnapshot? For(string ownerId) => ownerId == kid ? snapshot : null;
    }

    private sealed class FixedPlugins : IPluginDirSource
    {
        public IReadOnlyList<string> GetPluginDirs(string ownerId, string? personaId, Project? project) => ["/plugins/x"];
    }

    // Сутки целиком и согласованные правила: И3 (KM-B5d) этим тестом не проверяется, ему нужно лишь
    // пропустить ход, чтобы дойти до сборки слоя CLI (как в ChildLaunchPinTests)
    private static ChildPolicySnapshot ValidChild(string kid) => new(kid,
        new ChildProfile
        {
            Enabled = true, TutorPersonaId = "tutor-1", ProviderKey = "pool-key", Model = "sonnet",
            RulesAgreedAt = new DateTime(2026, 11, 16, 10, 0, 0, DateTimeKind.Utc),
            RouteRiskAcknowledgedAt = ChildTestSubjects.ConsentAt, RouteRiskAcknowledgedBy = ChildTestSubjects.ConsentBy,
            Subjects =
            [
                new ChildSubject
                {
                    Id = "math", Label = "Математика", Glyph = "×÷", Color = "info", Enabled = true,
                },
            ],
            Spaces =
            {
                ["lessons"] = new SpaceLimits
                {
                    Windows = [new TimeWindow { From = "00:00", To = "23:59" }],
                    DailyMinutes = 1000,
                },
            },
        }, false);

    private sealed class ZeroSpend : IOwnerSpendReader
    {
        public decimal TodayUsd(string ownerId, TimeZoneInfo timeZone) => 0m;
        public decimal MonthUsd(string ownerId, TimeZoneInfo timeZone) => 0m;
    }

    /// <summary>
    /// Живой урок (Б9b): чат проекта-предмета «math» этого ребёнка, персона — руководитель проекта,
    /// модель — живая модель руководителя (та же форма, что у ChildLaunchPinTests.Lesson и зелёного
    /// ChildChatsControllerTests.NewChild): без проекта И1-бис отказывает «старый урок только для
    /// чтения» и до сборки слоя CLI дело не доходит.
    /// </summary>
    private static Session KidSession(string kid, string? projectId, string? leaderId) => new()
    {
        Id = "s-1", OwnerId = kid, PersonaId = leaderId ?? "tutor-1", Provider = "pool-key", Model = "sonnet",
        ProjectId = projectId, Mode = ChildModeLaunch.RequiredMode, ChildSpace = "lessons", ChildSubject = "math",
    };

    /// <summary>
    /// Проект-предмета ребёнка и его руководитель с явной моделью — прямая запись того, что в бою
    /// провизнит Б17a (та же форма, что в ChildLaunchPinTests.SeedSubjectProject): маркер
    /// ChildSubjectId, DefaultPersonaId = репетитор. Модель руководителя — единственный источник
    /// живого маршрута урока (решение 71), поэтому она равна модели чата в фикстуре.
    /// </summary>
    private (string ProjectId, string LeaderId) SeedSubjectProject(string childId, string subjectId, string tempDir)
    {
        var sp = _host.Services;
        var root = Path.Combine(tempDir, "subject-" + subjectId);
        // Create с createDirectory: false папку требует существующую, а не создаёт.
        Directory.CreateDirectory(root);
        var projects = sp.GetRequiredService<ProjectManager>();
        var project = projects.Create("Предмет " + subjectId, root, childId, childId,
            createDirectory: false, childSubjectId: subjectId);
        var tutor = sp.GetRequiredService<PersonaManager>().Create(childId, "Репетитор " + subjectId,
            null, null, null, "sonnet", null, PersonaScope.Project, project.Id, null, null, memoryEnabled: false);
        projects.SetDefaultPersona(project.Id, tutor.Id);
        return (project.Id, tutor.Id);
    }

    private (PersonaLayerBuilder Layer, TurnLaunchContextFactory Factory, IServiceProvider Sp, string? ProjectId, string? LeaderId)
        Build(ChildPolicySnapshot? snapshot, string owner, Lazy<IFeatureChatLinks>? featureLinks = null)
    {
        _ = _host.CreateClient();
        var sp = _host.Services;
        var tempDir = Path.Combine(Path.GetTempPath(), "ccs-cli-layer-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        var users = new UserStore(new ConfigurationBuilder().AddInMemoryCollection(
            new Dictionary<string, string?> { ["DataPath"] = Path.Combine(tempDir, "projects.json") }).Build(),
            new FakeHostEnvironment(), NullLogger<UserStore>.Instance);
        var policy = new FakePolicy(owner, snapshot);
        var calc = new ChildLimitsCalculator(policy, new ChildUsageStore(Path.Combine(tempDir, ChildUsageStore.DirName)),
            new ZeroSpend(), users,
            new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
            {
                [ChildLimitsCalculator.ConfigTimeZoneKey] = "Europe/Moscow",
            }).Build(), NullLogger<ChildLimitsCalculator>.Instance);
        var (pool, llm) = ChildRouteKit.For("pool-key");
        // Детская фикстура — урок проекта-предмета: реестр проектов, стор персон и резолвер модели —
        // тот же состав, что в боевом ядре; без них И1-бис не пускает ход к сборке слоя CLI.
        var (projectId, leaderId) = snapshot is null
            ? ((string?)null, (string?)null)
            : SeedSubjectProject(owner, "math", tempDir);
        var gate = new ChildModeGate(policy, calc, null, pool, llm,
            sp.GetRequiredService<ProjectManager>(), sp.GetRequiredService<PersonaManager>(),
            sp.GetRequiredService<ModelAssignmentResolver>());
        var layer = new PersonaLayerBuilder(sp.GetRequiredService<SessionStore>(), sp.GetRequiredService<McpEndpoint>(),
            sp.GetRequiredService<PersonaManager>(), sp.GetRequiredService<PersonaBindingsService>(),
            sp.GetService<PersonaAgentFileSync>(), sp.GetRequiredService<ProjectManager>(),
            sp.GetService<ClaudeHomeServer.Services.Spheres.ISphereDirectory>(),
            NullLogger<PersonaLayerBuilder>.Instance, gate, featureLinks);
        var builtin = new BuiltinMcpContexts(
            sp.GetRequiredService<McpEndpoint>(), sp.GetRequiredService<FeatureFlagService>(),
            sp.GetRequiredService<PersonaBindingsService>(), sp,
            sp.GetService<ClaudeHomeServer.Services.Composition.SubsystemStateStore>(),
            sp.GetRequiredService<ProjectManager>(),
            sp.GetService<ClaudeHomeServer.Services.Mcp.HiggsfieldOAuthService>(),
            sp.GetRequiredService<Microsoft.Extensions.Configuration.IConfiguration>(), gate);
        var factory = new TurnLaunchContextFactory(builtin, layer,
            sp.GetRequiredService<ExternalMcpContexts>(), sp.GetRequiredService<ModulesMcpContexts>(),
            sp.GetRequiredService<ClaudeHomeServer.Services.Execution.ILauncherFactory>(), new FixedPlugins(),
            sp.GetRequiredService<Microsoft.Extensions.Configuration.IConfiguration>(),
            sp.GetRequiredService<SessionStore>(),
            sp.GetRequiredService<Lazy<ITurnMessageSink>>(), sp.GetRequiredService<Lazy<ITurnStarter>>());
        return (layer, factory, sp, projectId, leaderId);
    }

    private static ClaudeHomeServer.Services.Llm.LlmSessionContext Launch(TurnLaunchContextFactory f, Session s) =>
        f.BuildForNewSession(s, s.OwnerId, null, Path.GetTempPath(), Path.GetTempPath(), null, null,
            new TurnAccumulator(new List<StoredMessage>()), 1, (_, _, _, _, _) => Task.CompletedTask,
            null, Path.GetTempPath(), true);

    [Fact]
    public void ХодРебёнка_ВстроенныеЗакрытыЗапретами_ИИсточникПлагиновПуст()
    {
        var kid = NewKid();
        var (_, factory, _, projectId, leaderId) = Build(ValidChild(kid), kid);

        var ctx = Launch(factory, KidSession(kid, projectId, leaderId));

        using var scope = new AssertionScope();
        ctx.ExtraDisallowedTools.Should().Contain(PersonaLayerBuilder.ChildDisallowedBuiltins);
        ctx.PluginDirSource.Should().BeNull("плагины владельца ребёнку не отдаются");
    }

    [Fact]
    public void Запреты_ДетскийСлойСкладываетсяСЗапретамиПерсоны_БезПотерь()
    {
        var kid = NewKid();
        var (layer, _, _, projectId, leaderId) = Build(ValidChild(kid), kid);
        var session = KidSession(kid, projectId, leaderId);
        session.StageDisallowedTools = ["ExitPlanMode"];

        var list = layer.BuildExtraDisallowed(kid, null, session);

        list.Should().Contain("ExitPlanMode", "запрет этапа не теряется");
        list.Should().Contain(PersonaLayerBuilder.ChildDisallowedBuiltins);
        list.Should().OnlyHaveUniqueItems();
    }

    [Fact]
    public void ВзрослыйВладелец_ДетскихЗапретовНет_ПлагиныНаМесте()
    {
        var (layer, factory, _, _, _) = Build(null, "adult");
        // Взрослый: проекта-предмета нет, детская сверка его полей не читает
        var session = KidSession("kid-cli-adult", null, null);
        session.OwnerId = "adult";
        session.PersonaId = null;

        (layer.BuildExtraDisallowed("adult", null, session) ?? []).Should().NotContain("Bash");
        Launch(factory, session).PluginDirSource.Should().NotBeNull();
    }

    [Fact]
    public async Task АвтоматикаПерсоны_ДетскийВладелец_Отказ403_ВзрослыйНеЗатронут()
    {
        var kid = NewKid();
        var (_, _, sp, _, _) = Build(ValidChild(kid), kid);
        var gate = new ChildModeGate(new FakePolicy(kid, ValidChild(kid)));
        var crud = ActivatorUtilities.CreateInstance<PersonasCrudService>(sp, gate);
        var req = new AutomationRuleRequest(true, "правило", AutomationTriggerType.Timer, null, null, null, null,
            null, null, "сделай", null);

        var add = await crud.AddAutomationRuleAsync(kid, "any", req);
        var upd = await crud.UpdateAutomationRuleAsync(kid, "any", "r1", req);
        var adultAdd = await crud.AddAutomationRuleAsync("adult", "any", req);

        ((ObjectResult)add.Result!).StatusCode.Should().Be(403);
        ((ObjectResult)upd.Result!).StatusCode.Should().Be(403);
        adultAdd.Result.Should().BeOfType<NotFoundResult>("взрослого гейт не трогает — дальше обычная проверка персоны");
    }

    // Ф3 (гейт координатора фичи): признак передаётся параметром — чату-координатору фичи
    // даются те же запреты правки файлов, что координатору штаба (CoordinatorDisallowed).
    // ModeDisallowed (ExitPlanMode) НЕ добавляется: он про план-режим штаба.
    [Fact]
    public void BuildExtraDisallowed_ПризнакКоординатораФичи_ЗапретыПравкиФайлов()
    {
        var (layer, _, _, _, _) = Build(null, "adult");
        var session = KidSession("kid-cli-coord", null, null);
        session.OwnerId = "adult";
        session.PersonaId = null;

        var list = layer.BuildExtraDisallowed("adult", null, session, featureCoordinator: true);

        list.Should().Contain("Edit", "Write", "NotebookEdit",
            "координатор фичи работает задачами, а не руками");
        list.Should().NotContain("ExitPlanMode", "ModeDisallowed — про план-режим штаба");
        // Отрицательные кейсы (чат без фичи, эпик Done, чат без персоны — признак у вызывающего
        // false): список равен списку без признака.
        var baseline = layer.BuildExtraDisallowed("adult", null, session);
        (layer.BuildExtraDisallowed("adult", null, session, featureCoordinator: false) ?? [])
            .Should().BeEquivalentTo(baseline ?? [], "без признака запреты не добавляются");
    }

    // Ф4 (обходы П4–П8 инварианта I3): FeatureCoordinatorExtraDisallowed — субагенты
    // (Task/Agent/Workflow), запись wsp, video-editor, architecture. Имена MCP сверены
    // с PersonaAccessPolicy.ReadOnlyDisallowed (там они сверены с каталогами серверов);
    // имена CLI (Agent/Workflow) — живым прогоном --disallowedTools CLI 2.1.337 (без
    // предупреждений «matches no known tool», запуск не падает).
    [Fact]
    public void BuildExtraDisallowed_ПризнакКоординатораФичи_ОбходыП4П8()
    {
        var (layer, _, _, _, _) = Build(null, "adult");
        // Ключевой чат фичи С персоной (Access=Full — запретов персоны нет, список обходов
        // добавляется поверх пустого базового, как у вызывающего с живым признаком Ф3)
        var persona = new Persona { Id = "p-coord", OwnerId = "adult", Name = "Координатор" };
        var session = KidSession("kid-cli-f4", null, null);
        session.OwnerId = "adult";
        session.PersonaId = persona.Id;

        // Перечень шага явно — каждое имя должно быть в списке координатора фичи
        string[] stepNames =
        [
            "Task", "Agent", "Workflow",
            "mcp__wsp__files_write", "mcp__wsp__files_mkdir", "mcp__wsp__files_rename",
            "mcp__wsp__files_delete", "mcp__wsp__files_to_markdown",
            "mcp__wsp__git_stage", "mcp__wsp__git_commit",
            "mcp__video-editor__video_save_scene", "mcp__video-editor__video_film_edit",
            "mcp__video-editor__video_film_build",
            "mcp__architecture__arch_create_element", "mcp__architecture__arch_update_element",
            "mcp__architecture__arch_delete_element", "mcp__architecture__arch_set_connection",
        ];

        var list = layer.BuildExtraDisallowed("adult", persona, session, featureCoordinator: true);

        list.Should().Contain(stepNames,
            "обходы П4–П8 закрывают субагентов и MCP-запись мимо Edit/Write");
        // Паритет имён: каждое MCP-имя списка — из сверенного набора ReadOnlyDisallowed
        var mcpNames = (list ?? []).Where(t => t.StartsWith("mcp__", StringComparison.Ordinal)).ToList();
        mcpNames.Should().NotBeEmpty("список обходов не пуст");
        mcpNames.Should().OnlyContain(
            t => PersonaAccessPolicy.ReadOnlyDisallowed.Contains(t, StringComparer.Ordinal),
            "имена MCP-инструментов координатора — подмножество профиля «Только чтение»");

        // Чат без фичи (признак false): ни одного нового имени
        (layer.BuildExtraDisallowed("adult", persona, session, featureCoordinator: false) ?? [])
            .Should().NotContain(t => stepNames.Contains(t, StringComparer.Ordinal),
                "без признака фичи обходы не добавляются");
        // Чат-штаб TeamImplement: список равен прежнему (ModeDisallowed + CoordinatorNoCode-
        // правка), новых имён нет — Ф4 штабную ветку не трогает
        var hq = KidSession("kid-cli-f4-hq", null, null);
        hq.OwnerId = "adult";
        hq.PersonaId = persona.Id;
        hq.TeamImplement = new SessionTeamImplement { CoordinatorNoCode = true };
        var hqList = layer.BuildExtraDisallowed("adult", persona, hq, featureCoordinator: false);
        hqList.Should().Contain("ExitPlanMode", "штабная ветка прежняя: ModeDisallowed на месте");
        hqList.Should().NotContain(t => stepNames.Contains(t, StringComparer.Ordinal),
            "штабная ветка Ф4 не трогает");
    }

    // Ф4 (блокер мержа): штаб + ключевой чат фичи — фичевые наборы (CoordinatorDisallowed
    // и FeatureCoordinatorExtraDisallowed) добавляются независимо от ветки штаба и от
    // настройки CoordinatorNoCode: инвариант I3 «координатор фичи не меняет проект ни
    // одним путём» не зависит от режима «Командная реализация».
    [Fact]
    public void BuildExtraDisallowed_ШтабИКлючевойЧатФичи_ФичевыеНаборыНеЗависятОтВеткиШтаба()
    {
        var (layer, _, _, _, _) = Build(null, "adult");
        var persona = new Persona { Id = "p-coord-hq", OwnerId = "adult", Name = "Координатор" };
        var session = KidSession("kid-cli-f4-hq2", null, null);
        session.OwnerId = "adult";
        session.PersonaId = persona.Id;
        session.TeamImplement = new SessionTeamImplement { CoordinatorNoCode = false };

        string[] stepNames =
        [
            "Task", "Agent", "Workflow",
            "mcp__wsp__files_write", "mcp__wsp__files_mkdir", "mcp__wsp__files_rename",
            "mcp__wsp__files_delete", "mcp__wsp__files_to_markdown",
            "mcp__wsp__git_stage", "mcp__wsp__git_commit",
            "mcp__video-editor__video_save_scene", "mcp__video-editor__video_film_edit",
            "mcp__video-editor__video_film_build",
            "mcp__architecture__arch_create_element", "mcp__architecture__arch_update_element",
            "mcp__architecture__arch_delete_element", "mcp__architecture__arch_set_connection",
        ];

        var list = layer.BuildExtraDisallowed("adult", persona, session, featureCoordinator: true);

        list.Should().Contain("Edit", "Write", "NotebookEdit",
            "правка файлов закрыта и при включённом штабе");
        list.Should().Contain(stepNames, "обходы П4–П8 закрыты и при включённом штабе");
        list.Should().Contain("ExitPlanMode", "штабная ветка сохранена: ModeDisallowed на месте");
        list.Should().OnlyHaveUniqueItems("CoordinatorDisallowed не дублируется");

        // Контроль 1: тот же чат, признак фичи false — штабная ветка как была, новых имён нет
        (layer.BuildExtraDisallowed("adult", persona, session, featureCoordinator: false) ?? [])
            .Should().NotContain(t => stepNames.Contains(t, StringComparer.Ordinal),
                "без признака фичи обходы не добавляются даже со штабом");

        // Контроль 2: CoordinatorNoCode=true — набор тот же, дублирования нет
        session.TeamImplement = new SessionTeamImplement { CoordinatorNoCode = true };
        var withNoCode = layer.BuildExtraDisallowed("adult", persona, session, featureCoordinator: true);
        withNoCode.Should().Contain(stepNames);
        withNoCode.Should().OnlyHaveUniqueItems("CoordinatorDisallowed из двух источников не дублируется");

        // Контроль 3: обычный чат (без штаба, без фичи) — новых имён нет
        var plain = KidSession("kid-cli-f4-plain", null, null);
        plain.OwnerId = "adult";
        plain.PersonaId = persona.Id;
        (layer.BuildExtraDisallowed("adult", persona, plain, featureCoordinator: false) ?? [])
            .Should().NotContain(t => stepNames.Contains(t, StringComparer.Ordinal),
                "обычный чат фичевых запретов не получает");
    }

    // Ф3: гейт активен только при персоне чата — ключевой чат без персоны фичу ведёт человек,
    // и шов, ответивший true, флаг не поднимает.
    [Fact]
    public void КоординаторФичи_БезПерсоны_ГейтНеДействует()
    {
        var (_, factory, _, _, _) = Build(null, "adult", featureLinks:
            new Lazy<IFeatureChatLinks>(new FakeFeatureLinks(coordinator: true)));
        var session = KidSession("kid-cli-nopersona", null, null);
        session.OwnerId = "adult";
        session.PersonaId = null;

        var ctx = Launch(factory, session);

        ctx.CoordinatorNoCode.Should().BeFalse("без персоны фичу ведёт человек");
        (ctx.ExtraDisallowedTools ?? []).Should().NotContain("Edit");
    }

    // Ф3: сбой шва (исключение при чтении задач) → признак false с предупреждением в лог,
    // сборка контекста не падает: ход стартует без гейта (fail-open только на сбое шва).
    [Fact]
    public void КоординаторФичи_БросающийШов_ХодСтартуетБезГейта()
    {
        var (_, factory, _, _, _) = Build(null, "adult", featureLinks:
            new Lazy<IFeatureChatLinks>(() => throw new InvalidOperationException("шов задач бросил")));
        var session = KidSession("kid-cli-throw", null, null);
        session.OwnerId = "adult";
        // PersonaId стоит (дефолт KidSession): гейт активен только с персоной — шов зовётся и бросает

        var ctx = Launch(factory, session);

        ctx.CoordinatorNoCode.Should().BeFalse("сбой шва — fail-open без гейта, ход не падает");
        (ctx.ExtraDisallowedTools ?? []).Should().NotContain("Edit");
    }

    // Ф3: шов отвечает «чат — ключевой чат фичи» → флаг уезжает в контекст запуска,
    // запреты правки файлов — в ExtraDisallowedTools (один расчёт Compose, не второй).
    [Fact]
    public void КоординаторФичи_ШовTrue_ФлагКонтекстаИЗапретыПравки()
    {
        var (_, factory, _, _, _) = Build(null, "adult", featureLinks:
            new Lazy<IFeatureChatLinks>(new FakeFeatureLinks(coordinator: true)));
        var session = KidSession("kid-cli-true", null, null);
        session.OwnerId = "adult";

        var ctx = Launch(factory, session);

        ctx.CoordinatorNoCode.Should().BeTrue();
        ctx.ExtraDisallowedTools.Should().Contain("Edit", "Write", "NotebookEdit");
    }

    // Ф3: заглушка шва — важен только признак координатора, остальное как у NoFeatureChatLinks.
    private sealed class FakeFeatureLinks(bool coordinator) : IFeatureChatLinks
    {
        public bool IsBoundToFeature(string ownerId, string chatId) => false;
        public string? KeyFeatureIdOf(string ownerId, string chatId) => null;
        public bool IsFeatureCoordinatorChat(string ownerId, string chatId) => coordinator;
    }
}
