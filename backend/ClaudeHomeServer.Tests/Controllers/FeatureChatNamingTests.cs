using System.IdentityModel.Tokens.Jwt;
using System.Net;
using System.Net.Http.Json;
using System.Security.Claims;
using System.Text.Json;
using ClaudeHomeServer.Controllers;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Access;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Sessions;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Tasks.Projector;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Controllers;

// Б1 «Имя ключевого чата = название фичи» — Host-тесты команды переименования из чата и
// старых входов. Контракт:
//  · команда {chatId, featureId, expectedTitle, title} меняет РОВНО один эпик и публикует
//    штатное task_changed с его id; Session.Name чата не переписывается;
//  · любой отказ (нет подтверждения, чужой чат/эпик, устаревшая/общая связь, нет прав,
//    пустое/длинное имя) — ноль изменений и ноль рассылок;
//  · стандартная правка эпика (REST/MCP tasks_update) даёт актуальное имя в индексе;
//  · старые входы переименования чата (REST PUT, retitle, фоновое уточнение) ключевой чат
//    не переименовывают; настройки чата без поля имени работают прежним путём.
[Trait("Category", "Host")]
public class FeatureChatNamingTests : IClassFixture<TestWebApplicationFactory>
{
    private readonly TestWebApplicationFactory _factory;
    private readonly TaskManager _tasks;
    private readonly SessionManager _sessions;
    private readonly ProjectManager _projects;
    private readonly FeatureChatNaming _naming;
    private readonly TestSessionBroadcaster _bc = new();
    private readonly string _owner;
    private readonly string _secondOwner;

    public FeatureChatNamingTests(TestWebApplicationFactory factory)
    {
        _factory = factory;
        // Рубильник общих проектов — до первого билда хоста: без него участник не видит чат
        // проекта (SharedProjectsGate), и отказ по праву был бы 404 вместо 403.
        factory.ExtraConfig[SharedProjectsGate.SwitchKey] = "true";
        _bc.Clear();
        var sp = factory.Services;
        _tasks = sp.GetRequiredService<TaskManager>();
        _sessions = sp.GetRequiredService<SessionManager>();
        _projects = sp.GetRequiredService<ProjectManager>();
        _owner = sp.GetRequiredService<UserStore>().FindByUsername(TestWebApplicationFactory.TestUsername)!.Id;
        _secondOwner = sp.GetRequiredService<UserStore>().FindByUsername(TestWebApplicationFactory.SecondUsername)!.Id;
        // Тот же сервис, что в DI, но с тестовым вещателем: рассылку читаем из его списков.
        _naming = new FeatureChatNaming(_tasks, _sessions, _projects, _bc,
            sp.GetRequiredService<FeatureProjector>(), sp.GetRequiredService<IProjectAccess>(),
            NullLogger<FeatureChatNaming>.Instance);
    }

    private TasksController BuildController()
    {
        var sp = _factory.Services;
        var controller = new TasksController(
            tasks: _tasks, broadcaster: _bc, ai: sp.GetRequiredService<TaskAiService>(),
            projects: _projects, personas: sp.GetRequiredService<PersonaManager>(),
            executor: sp.GetRequiredService<TaskExecutionService>(),
            bindings: sp.GetRequiredService<PersonaBindingsService>(), sessions: _sessions,
            spheres: sp.GetRequiredService<ClaudeHomeServer.Services.Spheres.ISphereDirectory>(),
            features: sp.GetRequiredService<FeatureProjector>(), featureNaming: _naming);
        controller.ControllerContext = new ControllerContext
        {
            HttpContext = new DefaultHttpContext
            {
                User = new ClaimsPrincipal(new ClaimsIdentity(
                    [new Claim(JwtRegisteredClaimNames.Sub, _owner)], "test")),
            },
        };
        return controller;
    }

    private async Task<Session> NewChat(string name = "Старое имя", string? owner = null) =>
        await _sessions.CreateChatAsync(owner ?? _owner, ClaudeMode.AcceptEdits, name: name);

    private TaskItem NewEpic(string title, string? sourceSessionId, string? owner = null) =>
        _tasks.Create(null, owner ?? _owner,
            new CreateTaskRequest(title, Role: TaskRoles.Feature, SourceSessionId: sourceSessionId));

    // Общий проект владельца-арендатора, где seconduser — участник с указанной ролью.
    // Видимость участника требует обоих замков, как в проде (SharedProjectsGate): рубильник
    // инстанса ставится в конструкторе класса, личный флаг — здесь.
    private Project NewSharedProject(ProjectRole role)
    {
        _factory.Services.GetRequiredService<UserStore>()
            .SetFeatureFlag(_secondOwner, FeatureFlagKeys.SharedProjects, true);
        var project = _projects.Create("Общий проект " + Guid.NewGuid().ToString("N")[..8],
            Path.Combine(_factory.TempDir, "shared_project_" + Guid.NewGuid().ToString("N")),
            _owner, TestWebApplicationFactory.TestUsername, createDirectory: true);
        _projects.SetMembers(project.Id,
            [new ProjectMember { UserId = _secondOwner, Role = role, AddedBy = _owner }]);
        return project;
    }

    private Task<Session> NewProjectChat(Project project) =>
        _sessions.CreateAsync(project.Id, ClaudeMode.AcceptEdits, name: "Старое имя", createdByUserId: _owner);

    private FeatureIndexRow IndexRow(string featureId)
    {
        var snapshot = FeatureChatDoor.Snapshot(_sessions, _owner);
        var index = _factory.Services.GetRequiredService<FeatureProjector>().BuildIndex(_owner, snapshot);
        return index.Features.Single(f => f.FeatureId == featureId);
    }

    private static FeatureChatNaming.RenameRequest Command(Session chat, TaskItem epic, string newTitle) =>
        new(chat.Id, epic.Title, newTitle);

    // ── Успех: одна запись эпика + штатное task_changed, Session.Name не тронут ─────────────

    [Fact]
    public async Task ПодтверждённаяКоманда_МеняетОдинЭпик_ВещаетTaskChanged_ИмяЧатаНеТронуто()
    {
        var chat = await NewChat("Старое имя");
        var epic = NewEpic("Название фичи", chat.Id);
        var controller = BuildController();

        var caught = await _bc.AssertBroadcasts("task_changed", epic.Id, _owner, async () =>
        {
            var result = await controller.RenameFeatureTitle(epic.Id,
                new TasksController.FeatureTitleRenameRequest(chat.Id, epic.Title, "Новое имя"));
            result.Should().BeOfType<OkObjectResult>();
        });

        // Ровно одна запись эпика и одно событие доски с его id.
        caught.Should().ContainSingle();
        _tasks.GetById(epic.Id)!.Title.Should().Be("Новое имя");
        // Session.Name НЕ переписывается: имя для отображения — Title эпика (привязка в индексе).
        _sessions.GetById(chat.Id)!.Name.Should().Be("Старое имя");
        var row = IndexRow(epic.Id);
        row.KeyChat.Should().NotBeNull();
        row.KeyChat!.ChatId.Should().Be(chat.Id);
        row.KeyChat.Title.Should().Be("Новое имя");
        row.Title.Should().Be("Новое имя");
    }

    // Стандартная правка эпика (REST PUT /api/tasks/{id}) — актуальное имя в индексе.
    [Fact]
    public async Task ШтатнаяПравкаЭпика_ДаётАктуальноеИмяВИндексе()
    {
        var chat = await NewChat();
        var epic = NewEpic("Имя до правки", chat.Id);
        IndexRow(epic.Id).KeyChat!.Title.Should().Be("Имя до правки");

        using var client = _factory.CreateAuthenticatedClient();
        var put = await client.PutAsJsonAsync($"/api/tasks/{epic.Id}", new { title = "Имя после правки" });
        put.StatusCode.Should().Be(HttpStatusCode.OK);

        var index = await client.GetFromJsonAsync<JsonElement>("/api/tasks/features/index");
        var row = index.GetProperty("features").EnumerateArray()
            .Single(f => f.GetProperty("featureId").GetString() == epic.Id);
        row.GetProperty("keyChat").GetProperty("title").GetString().Should().Be("Имя после правки");
        row.GetProperty("keyChat").GetProperty("chatId").GetString().Should().Be(chat.Id);
    }

    // Старая пара с отличающимся именем: индекс показывает имя эпика, фоновой записи в чат нет.
    [Fact]
    public async Task СтараяПара_ИмяЭпикаБезФоновойЗаписи()
    {
        var chat = await NewChat("Своё старое имя");
        var epic = NewEpic("Название фичи", chat.Id);

        var row = IndexRow(epic.Id);

        row.KeyChat!.Title.Should().Be("Название фичи");
        row.KeyChat.Source.Should().Be(FeatureKeyChatBinding.SourceChain);
        _sessions.GetById(chat.Id)!.Name.Should().Be("Своё старое имя", "Session.Name не переписывается");
    }

    // Общий неоднозначный чат: привязки нет, команда отказывает, эпик и чат не тронуты.
    [Fact]
    public async Task ОбщийНеоднозначныйЧат_КомандаОтказывает_НольИзменений()
    {
        var chat = await NewChat();
        var epicA = NewEpic("Фича А", chat.Id);
        var epicB = NewEpic("Фича Б", chat.Id);
        IndexRow(epicA.Id).KeyChat.Should().BeNull("чат ведёт две фичи");
        _bc.Clear();

        var result = await _naming.RenameFromChatAsync(_owner, epicA.Id, Command(chat, epicA, "Новое"));

        result.Outcome.Should().Be(FeatureChatNaming.RenameOutcome.Conflict);
        result.Code.Should().Be(FeatureChatNaming.NotBoundCode);
        _tasks.GetById(epicA.Id)!.Title.Should().Be("Фича А");
        _tasks.GetById(epicB.Id)!.Title.Should().Be("Фича Б");
        _sessions.GetById(chat.Id)!.Name.Should().Be("Старое имя");
        _bc.Owner.Should().BeEmpty();
    }

    // ── Отказы команды: 0 изменений, 0 рассылок ─────────────────────────────────────────────

    [Fact]
    public async Task ИсходноеИмяНеСовпало_Конфликт_НольИзменений()
    {
        var chat = await NewChat();
        var epic = NewEpic("Название фичи", chat.Id);
        _bc.Clear();

        var result = await _naming.RenameFromChatAsync(_owner, epic.Id,
            new FeatureChatNaming.RenameRequest(chat.Id, "Устаревшее имя", "Новое"));

        result.Outcome.Should().Be(FeatureChatNaming.RenameOutcome.Conflict);
        result.Code.Should().Be(FeatureChatNaming.TitleConflictCode);
        _tasks.GetById(epic.Id)!.Title.Should().Be("Название фичи");
        _bc.Owner.Should().BeEmpty();
    }

    [Fact]
    public async Task ЧужойЧат_НольИзменений()
    {
        var foreignChat = await NewChat("Чужой чат", _secondOwner);
        var epic = NewEpic("Название фичи", foreignChat.Id);
        _bc.Clear();

        var result = await _naming.RenameFromChatAsync(_owner, epic.Id,
            new FeatureChatNaming.RenameRequest(foreignChat.Id, epic.Title, "Новое"));

        result.Outcome.Should().Be(FeatureChatNaming.RenameOutcome.NotFound);
        _tasks.GetById(epic.Id)!.Title.Should().Be("Название фичи");
        _bc.Owner.Should().BeEmpty();
    }

    [Fact]
    public async Task ЧужойЭпик_НольИзменений()
    {
        var chat = await NewChat();
        var foreignEpic = NewEpic("Чужая фича", chat.Id, _secondOwner);
        _bc.Clear();

        var result = await _naming.RenameFromChatAsync(_owner, foreignEpic.Id,
            new FeatureChatNaming.RenameRequest(chat.Id, foreignEpic.Title, "Новое"));

        result.Outcome.Should().Be(FeatureChatNaming.RenameOutcome.NotFound);
        _tasks.GetById(foreignEpic.Id)!.Title.Should().Be("Чужая фича");
        _bc.Owner.Should().BeEmpty();
    }

    // ── Отказы по правам общего проекта: 403 project_scope, 0 изменений, 0 рассылок ──────────

    // Участник общего проекта чата в роли «читатель» видит чат, но права записи в него не имеет:
    // первый гейт сервиса (GetWithRight WriteContent) отказывает ещё до чтения эпика. Эпик
    // лежит в проекте, где участник редактор, — иначе его отказ маскировал бы этот гейт.
    [Fact]
    public async Task УчастникОбщегоПроектаБезПраваЗаписиВЧат_403projectScope_НольИзменений()
    {
        var chatProject = NewSharedProject(ProjectRole.Reader);
        var epicProject = NewSharedProject(ProjectRole.Editor);
        var chat = await NewProjectChat(chatProject);
        var epic = _tasks.Create(epicProject.Id, _owner,
            new CreateTaskRequest("Название фичи", Role: TaskRoles.Feature, SourceSessionId: chat.Id));
        _bc.Clear();

        var result = await _naming.RenameFromChatAsync(_secondOwner, epic.Id, Command(chat, epic, "Новое"));

        result.Outcome.Should().Be(FeatureChatNaming.RenameOutcome.Forbidden);
        result.Code.Should().Be(ProjectScopeAttribute.ErrorCode, "машинный код отказа — контракт Ф2");
        _tasks.GetById(epic.Id)!.Title.Should().Be("Название фичи");
        _sessions.GetById(chat.Id)!.Name.Should().Be("Старое имя");
        _bc.Owner.Should().BeEmpty("отказ права ничего не рассылает");

        // Провод: та же команда участнику ручкой — 403 и тот же код (на него опирается фронт).
        using var member = _factory.CreateAuthenticatedClient(
            TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);
        var response = await member.PutAsJsonAsync($"/api/tasks/features/{epic.Id}/title",
            new { chatId = chat.Id, expectedTitle = epic.Title, title = "Новое" });
        response.StatusCode.Should().Be(HttpStatusCode.Forbidden);
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("code").GetString().Should().Be(ProjectScopeAttribute.ErrorCode);
        _tasks.GetById(epic.Id)!.Title.Should().Be("Название фичи");
    }

    // Право записи в чат есть (редактор проекта чата), а права на проект эпика нет (читатель
    // в другом проекте): отказывает второй гейт — access.Resolve(caller, projectId эпика, WriteContent).
    [Fact]
    public async Task НетПраваНаПроектЭпика_403projectScope_НольИзменений()
    {
        var chatProject = NewSharedProject(ProjectRole.Editor);
        var epicProject = NewSharedProject(ProjectRole.Reader);
        var chat = await NewProjectChat(chatProject);
        var epic = _tasks.Create(epicProject.Id, _owner,
            new CreateTaskRequest("Название фичи", Role: TaskRoles.Feature, SourceSessionId: chat.Id));
        _bc.Clear();

        var result = await _naming.RenameFromChatAsync(_secondOwner, epic.Id, Command(chat, epic, "Новое"));

        result.Outcome.Should().Be(FeatureChatNaming.RenameOutcome.Forbidden,
            "право записи в чат есть, но права на проект эпика — нет");
        result.Code.Should().Be(ProjectScopeAttribute.ErrorCode);
        _tasks.GetById(epic.Id)!.Title.Should().Be("Название фичи");
        _sessions.GetById(chat.Id)!.Name.Should().Be("Старое имя");
        _bc.Owner.Should().BeEmpty("отказ права ничего не рассылает");
    }

    [Fact]
    public async Task УстаревшаяПривязка_НольИзменений()
    {
        var commandChat = await NewChat("Чат команды");
        var keyChat = await NewChat("Ключевой чат");
        var epic = NewEpic("Название фичи", keyChat.Id);
        _bc.Clear();

        var result = await _naming.RenameFromChatAsync(_owner, epic.Id,
            new FeatureChatNaming.RenameRequest(commandChat.Id, epic.Title, "Новое"));

        result.Outcome.Should().Be(FeatureChatNaming.RenameOutcome.Conflict);
        result.Code.Should().Be(FeatureChatNaming.NotBoundCode);
        _tasks.GetById(epic.Id)!.Title.Should().Be("Название фичи");
        _bc.Owner.Should().BeEmpty();
    }

    [Theory]
    [InlineData("")]
    [InlineData("   ")]
    public async Task ПустоеНазвание_Отказ_НольИзменений(string title)
    {
        var chat = await NewChat();
        var epic = NewEpic("Название фичи", chat.Id);
        _bc.Clear();

        var result = await _naming.RenameFromChatAsync(_owner, epic.Id,
            new FeatureChatNaming.RenameRequest(chat.Id, epic.Title, title));

        result.Outcome.Should().Be(FeatureChatNaming.RenameOutcome.Invalid);
        result.Code.Should().Be(FeatureChatNaming.InvalidTitleCode);
        _tasks.GetById(epic.Id)!.Title.Should().Be("Название фичи");
    }

    [Fact]
    public async Task СлишкомДлинноеНазвание_Отказ_НольИзменений()
    {
        var chat = await NewChat();
        var epic = NewEpic("Название фичи", chat.Id);
        var longTitle = new string('я', FeatureChatNaming.TitleLimit + 1);

        var result = await _naming.RenameFromChatAsync(_owner, epic.Id,
            new FeatureChatNaming.RenameRequest(chat.Id, epic.Title, longTitle));

        result.Outcome.Should().Be(FeatureChatNaming.RenameOutcome.Invalid);
        _tasks.GetById(epic.Id)!.Title.Should().Be("Название фичи");
    }

    // ── Гонка двух переименований с одним исходным именем: один победитель, второй 409 ────────

    [Fact]
    public async Task ГонкаДвухПереименований_ОдинПобедитель_ВторойКонфликт()
    {
        var chat = await NewChat();
        var epic = NewEpic("Название фичи", chat.Id);

        var results = await Task.WhenAll(Enumerable.Range(0, 2).Select(i => Task.Run(() =>
            _naming.RenameFromChatAsync(_owner, epic.Id,
                new FeatureChatNaming.RenameRequest(chat.Id, "Название фичи", $"Новое {i}")))));

        results.Count(r => r.Outcome == FeatureChatNaming.RenameOutcome.Renamed).Should().Be(1,
            "побеждает ровно одна команда");
        results.Count(r => r.Outcome == FeatureChatNaming.RenameOutcome.Conflict
            && r.Code == FeatureChatNaming.TitleConflictCode).Should().Be(1,
            "второй с тем же исходным именем получает конфликт");
        _tasks.GetById(epic.Id)!.Title.Should().StartWith("Новое ");
    }

    // ── Старые входы переименования: ключевой чат не переименовывают ────────────────────────

    [Fact]
    public async Task СтароеПереименованиеЧата_Отказ_ИмяИЭпикНеТронуты()
    {
        var chat = await NewChat("Старое имя");
        var epic = NewEpic("Название фичи", chat.Id);

        await Assert.ThrowsAsync<FeatureChatRenameRequiredException>(() =>
            _sessions.UpdateAsync(chat.Id, _owner, "Новое имя", null, null));
        await Assert.ThrowsAsync<FeatureChatRenameRequiredException>(() =>
            _sessions.RetitleAsync(_owner, chat.Id, CancellationToken.None));

        _sessions.GetById(chat.Id)!.Name.Should().Be("Старое имя");
        _tasks.GetById(epic.Id)!.Title.Should().Be("Название фичи");
    }

    // Фоновое уточнение заголовка ключевой чат не переименовывает (модель ответила — имя то же).
    [Fact]
    public async Task ФоновоеУточнение_КлючевойЧатНеПереименовывается()
    {
        var chat = await NewChat("Старое имя");
        NewEpic("Название фичи", chat.Id);
        var sp = _factory.Services;
        var cheap = new FixedCheapRunner();
        var naming = new ChatNaming(
            sp.GetRequiredService<SessionStore>(), sp.GetRequiredService<SessionHistory>(),
            sp.GetRequiredService<TurnCostLedger>(), cheap, sp.GetRequiredService<IConfiguration>(),
            _projects, NullLogger<ChatNaming>.Instance, sp.GetRequiredService<Lazy<IFeatureChatLinks>>());

        await naming.RefineChatTitleAsync(chat.Id, "первое сообщение", "Старое имя", _owner);

        cheap.Called.Should().BeTrue("проверка привязки стоит после ответа модели");
        _sessions.GetById(chat.Id)!.Name.Should().Be("Старое имя",
            "фоновое уточнение ключевой чат не переименовывает");
    }

    // Обычный чат (вне фичи) переименовывается прежним путём — гард касается только ключевого.
    [Fact]
    public async Task ОбычныйЧат_ПереименовываетсяПрежнимПутём()
    {
        var chat = await NewChat("Обычный чат");

        var updated = await _sessions.UpdateAsync(chat.Id, _owner, "Новое имя", null, null);

        updated.Should().NotBeNull();
        updated!.Name.Should().Be("Новое имя");
    }

    // Настройки чата без поля имени у ключевого чата применяются прежним путём.
    [Fact]
    public async Task НастройкиБезИмени_Применяются_ИмяНеТронуто()
    {
        var chat = await NewChat("Старое имя");
        NewEpic("Название фичи", chat.Id);

        var updated = await _sessions.UpdateAsync(chat.Id, _owner, null, null, null, ["метка"]);

        updated.Should().NotBeNull();
        updated!.Tags.Should().Contain("метка");
        _sessions.GetById(chat.Id)!.Name.Should().Be("Старое имя");
    }

    // Ответ HTTP-ручки на конфликт — 409 с машинным кодом (форма, на которую опирается фронт).
    [Fact]
    public async Task REST_КонфликтИсходногоИмени_409Скодом()
    {
        var chat = await NewChat();
        var epic = NewEpic("Название фичи", chat.Id);
        using var client = _factory.CreateAuthenticatedClient();

        var response = await client.PutAsJsonAsync($"/api/tasks/features/{epic.Id}/title",
            new { chatId = chat.Id, expectedTitle = "Устаревшее имя", title = "Новое" });

        response.StatusCode.Should().Be(HttpStatusCode.Conflict);
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("code").GetString().Should().Be(FeatureChatNaming.TitleConflictCode);
        _tasks.GetById(epic.Id)!.Title.Should().Be("Название фичи");
    }

    // Минимальная заглушка дешёвого раннера: ответ модели есть, вызова сети нет.
    private sealed class FixedCheapRunner : ICheapTextRunner
    {
        public bool Called { get; private set; }
        public bool UsesLocal(string actionKey) => false;
        public bool HasFreeRoute(string actionKey) => false;
        public bool HasRoute(string actionKey) => true;
        public string DescribeRoute(string actionKey, string? fallbackModel) => "test";
        public Task<string> RunAsync(string actionKey, string prompt, string? fallbackModel = null,
            string? ownerId = null, object? jsonFormat = null, CancellationToken ct = default)
        {
            Called = true;
            return Task.FromResult("{\"title\":\"Фоновое имя\"}");
        }
        public Task<string?> RunLocalOrChosenAsync(string actionKey, string prompt, string? ownerId = null,
            object? jsonFormat = null, CancellationToken ct = default)
            => RunAsync(actionKey, prompt, ownerId: ownerId, jsonFormat: jsonFormat, ct: ct)!;
        public Task<OneShotResult> RunDetailedAsync(string actionKey, string prompt,
            string? fallbackModel = null, string? ownerId = null, TimeSpan? timeout = null,
            int? maxTokens = null, object? jsonFormat = null, CancellationToken ct = default)
            => Task.FromResult(new OneShotResult("{\"title\":\"Фоновое имя\"}", null, 0));
    }
}
