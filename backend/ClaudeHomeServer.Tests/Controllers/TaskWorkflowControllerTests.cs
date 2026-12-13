using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Controllers;

// B4b (разрезы docs/research/ai-fabrika-workflow-cut-2026-11.md §5 «Запуск»/«Подтверждение» и
// docs/research/ai-fabrika-workflow-2-cut-2026-11.md §1.2, §3 Г1): ручки подбора и подтверждения
// маршрута фичи на настоящем хосте.
//
// И7: epic.Workflow пишет только confirm — есть тест владельца и тест не-владельца (личная чужая
// фича и участник общего проекта: право ведения — Write, а не WriteContent, FeatureOwnerGate).
// Подтверждённый маршрут никогда не отдаётся вместе с предложением (Recommend_ПослеConfirm, R-B4b).
// Г1: Stages строит только WorkflowGraph.Resolve — тело с чужими полями графа игнорируется.
// Ключ: чужой/несуществующий/не-эпик — один 404, несъёмный или чужой id пропуска — 400.
// Конкурентность: два confirm — в эпике последний целиком; подбор, пришедший во время
// подтверждения, маршрут не меняет; сбой фонового подбора не роняет создание эпика.
// Ф-2.16 (решение Ф-2.14): «шаблон изменился» — по составу маршрута (наборы id из
// Resolve(текущий шаблон, прежние пропуски) против замороженного графа), а не по версии:
// переименование/промпт/модель/права этапа — не обновление; добавленный или ставший
// обязательным этап — обновление.
//
// Мутация «убрать проверку владения в confirm» (EpicOfCaller в TaskWorkflowController) краснит
// ровно тесты чужого: Confirm_ЧужойЭпик_404 и Confirm_ЭпикОбщегоПроекта_Участник404_Владелец200.
[Trait("Category", "Host")]
public class TaskWorkflowControllerTests : IClassFixture<TaskWorkflowControllerTests.Host>
{
    private const string FullCycle = "builtin-full-cycle";
    private const string FastTrack = "builtin-fast-track";

    // Хост с управляемым раннером дешёвых one-shot: тест сам ставит ответ модели, её отказ или
    // держит вызов открытым (тест гонки). Дефолный стаб фабрики («[]») ответа не даёт, а сбой
    // модели от него не отличим — для этих тестов он неуправляем.
    //
    // ISessionBroadcaster подменён на тестовый: «ручка не вещает task_changed» — проверяемое
    // свойство Recommend_ПослеConfirm (R-B4b Major); concrete SessionHubBroadcaster (CoreSeamsGlue)
    // в DI остаётся, подменяется только регистрация интерфейса — другие потребители его не теряют.
    public sealed class Host : TestWebApplicationFactory
    {
        internal readonly StubRunner Runner = new();
        internal readonly TestSessionBroadcaster Bc = new();

        public Host()
        {
            ExtraConfig[SharedProjectsGate.SwitchKey] = "true";
            ExtraServices = s =>
            {
                s.AddSingleton<ICheapTextRunner>(Runner);
                s.AddSingleton<ISessionBroadcaster>(Bc);
            };
        }
    }

    // Ответ — текст, отказ — исключение, Hold — вызов висит до Release (для гонки с подтверждением)
    internal sealed class StubRunner : ICheapTextRunner
    {
        public string Text = "";
        public Exception? Failure;
        public bool Hold;
        // B3: сколько раз модель реально звали — «повторный recommend не зовёт модель» и
        // «ровно один подбор на дверь» проверяются числом вызовов, а не их следствием в сторе.
        public int Calls;
        public TaskCompletionSource<string> Entered = new();
        private TaskCompletionSource<string> _release = new();

        public void Reset()
        {
            Text = "";
            Failure = null;
            Hold = false;
            Calls = 0;
            Entered = new();
            _release = new();
        }

        public bool UsesLocal(string actionKey) => true;
        public bool HasFreeRoute(string actionKey) => true;
        public bool HasRoute(string actionKey) => true;
        public string DescribeRoute(string actionKey, string? fallbackModel) => "local=stub";

        public async Task<string> RunAsync(string actionKey, string prompt, string? fallbackModel = null,
            string? ownerId = null, object? jsonFormat = null, CancellationToken ct = default)
        {
            Calls++;
            Entered.TrySetResult("entered");
            if (Failure is not null) throw Failure;
            if (Hold) await _release.Task;
            return Text;
        }

        public void Release(string answer)
        {
            Text = answer;
            _release.TrySetResult("ok");
        }

        public async Task<string?> RunLocalOrChosenAsync(string actionKey, string prompt, string? ownerId = null,
            object? jsonFormat = null, CancellationToken ct = default) =>
            await RunAsync(actionKey, prompt, null, ownerId, jsonFormat, ct);

        public Task<OneShotResult> RunDetailedAsync(string actionKey, string prompt,
            string? fallbackModel = null, string? ownerId = null, TimeSpan? timeout = null,
            int? maxTokens = null, object? jsonFormat = null, CancellationToken ct = default) =>
            throw new NotSupportedException();
    }

    private readonly Host _host;
    private readonly HttpClient _owner;
    private readonly HttpClient _stranger;

    public TaskWorkflowControllerTests(Host host)
    {
        _host = host;
        _owner = host.CreateAuthenticatedClient();
        _stranger = host.CreateAuthenticatedClient(
            TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);
    }

    private TaskManager Tasks => _host.Services.GetRequiredService<TaskManager>();
    private WorkflowTemplateStore Templates => _host.Services.GetRequiredService<WorkflowTemplateStore>();
    private string OwnerId => _host.Services.GetRequiredService<UserStore>()
        .FindByUsername(TestWebApplicationFactory.TestUsername)!.Id;

    /// setup — через TaskManager: фоновый подбор при создании здесь не нужен, он — предмет
    /// отдельных тестов Create_*.
    private TaskItem Epic(string title = "фича") =>
        Tasks.Create(null, OwnerId, new CreateTaskRequest(title, Role: TaskRoles.Feature));

    private static string[] Ids(FeatureWorkflow wf) => wf.Stages.Select(s => s.Id).ToArray();

    /// <summary>Проект владельца; второй пользователь — участник роли role.</summary>
    private async Task<(string ProjectId, string EpicId)> SharedFeatureAsync(string role)
    {
        (await _owner.PutAsJsonAsync("/api/feature-flags/shared-projects", new { enabled = true })).EnsureSuccessStatusCode();
        (await _stranger.PutAsJsonAsync("/api/feature-flags/shared-projects", new { enabled = true })).EnsureSuccessStatusCode();

        var dir = Directory.CreateDirectory(Path.Combine(_host.TempDir, "wf_" + Guid.NewGuid().ToString("N")[..8])).FullName;
        var project = await _owner.PostAsJsonAsync("/api/projects",
            new { name = "Фичи общего проекта " + Guid.NewGuid().ToString("N")[..6], rootPath = dir });
        project.EnsureSuccessStatusCode();
        var projectId = JsonSerializer.Deserialize<JsonElement>(await project.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;

        (await _owner.PostAsJsonAsync($"/api/projects/{projectId}/members",
            new { username = TestWebApplicationFactory.SecondUsername, role })).EnsureSuccessStatusCode();

        var epic = await _owner.PostAsJsonAsync($"/api/projects/{projectId}/tasks",
            new { title = "фича общего проекта", role = TaskRoles.Feature });
        epic.EnsureSuccessStatusCode();
        return (projectId, JsonSerializer.Deserialize<JsonElement>(await epic.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!);
    }

    // ─── подтверждение: владелец, граф, ключ ───────────────────────────────────────────

    [Fact]
    public async Task Confirm_Владелец_200_МаршрутИзResolve_СнятыеОбойдены()
    {
        var epic = Epic();
        var resp = await _owner.PostAsJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm",
            new { templateId = FullCycle, scope = "global", skipped = new[] { "design", "qa" } });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync());
        body.GetProperty("workflow").GetProperty("confirmedByUser").GetBoolean().Should().BeTrue();

        var wf = Tasks.GetById(epic.Id)!.Workflow!;
        wf.ConfirmedByUser.Should().BeTrue();
        wf.TemplateId.Should().Be(FullCycle);
        // Область — та, где шаблон лежит в сторе (built-in — глобальный), а не та, что прислал клиент
        wf.Scope.Should().Be("global");
        wf.Skipped.Should().Equal("design", "qa");
        wf.ConfirmedVersion.Should().Be(Templates.Get(FullCycle, WorkflowTemplateScope.Global)!.Version);
        wf.ConfirmedAt.Should().BeCloseTo(DateTime.UtcNow, TimeSpan.FromMinutes(5));

        // Граф — Resolve: снятые optional обойдены рёбрами, порядок списка — топологический.
        // v2 (разрез d605d245): interview не снят — стоит корнем, cut идёт после него.
        Ids(wf).Should().Equal("interview", "cut", "plan", "step", "review", "final", "merge");
        wf.Stages.Select(s => s.Role).Should().Equal(
            TaskRoles.Interview, TaskRoles.Cut, TaskRoles.Plan, TaskRoles.Step, TaskRoles.Review,
            TaskRoles.Final, TaskRoles.Merge);
        wf.Stages[2].After.Should().Equal(new[] { "cut" }, "design снят: plan наследует его After (cut)");
        wf.Stages[5].After.Should().Equal("review");
        // Совпадает с единственной точкой правды — WorkflowGraph.Resolve того же шаблона
        wf.Stages.Select(Shape).Should().Equal(
            WorkflowGraph.Resolve(Templates.Get(FullCycle, WorkflowTemplateScope.Global)!, new[] { "design", "qa" })
                .Select(Shape));
    }

    private static (string Id, string Role, string? Lane, string After) Shape(RouteStage s) =>
        (s.Id, s.Role, s.Lane, string.Join(",", s.After));

    [Fact]
    public async Task Confirm_ТелоСЧужимиПолямиГрафа_Игнорируется_StagesЭтоResolve()
    {
        var epic = Epic();
        var resp = await _owner.PostAsJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm", new
        {
            templateId = FullCycle,
            scope = "global",
            skipped = new[] { "design" },
            // Г1: от клиента граф не принимается. Это тело было бы несвязным графом (cut после
            // merge, корень не один) — сервер обязан его не читать, а построить свой.
            stages = new
            {
                graph = new[]
                {
                    new { id = "cut", role = "cut", after = new[] { "merge" } },
                    new { id = "merge", role = "merge", after = Array.Empty<string>() },
                },
            },
        });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        var wf = Tasks.GetById(epic.Id)!.Workflow!;
        // v2 (разрез d605d245): interview — корень маршрута, cut идёт после него.
        Ids(wf).Should().Equal("interview", "cut", "plan", "step", "review", "qa", "final", "merge");
        wf.Stages[1].After.Should().Equal(new[] { "interview" },
            "«after: merge» из тела не доезжает: After берётся из шаблона");
        wf.Skipped.Should().Equal("design");
    }

    [Fact]
    public async Task Confirm_ЧужойЭпик_404_И_НичегоНеЗаписано()
    {
        var epic = Epic();
        var resp = await _stranger.PostAsJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm",
            new { templateId = FastTrack, skipped = Array.Empty<string>() });
        resp.StatusCode.Should().Be(HttpStatusCode.NotFound, "чужая фича — «нет», её существование не раскрываем");
        Tasks.GetById(epic.Id)!.Workflow.Should().BeNull();
    }

    [Fact]
    public async Task Confirm_ЭпикОбщегоПроекта_Участник404_Владелец200()
    {
        var (_, epicId) = await SharedFeatureAsync("editor");
        var body = new { templateId = FastTrack, skipped = new[] { "plan" } };

        // Участник (редактор) имеет WriteContent, но не Write: ведение фичи — только владелец
        // (FeatureOwnerGate.cs:95-101, замок ProjectAccessService.cs:29). Для него фичи нет.
        var denied = await _stranger.PostAsJsonAsync($"/api/tasks/{epicId}/workflow/confirm", body);
        denied.StatusCode.Should().Be(HttpStatusCode.NotFound);
        Tasks.GetById(epicId)!.Workflow.Should().BeNull();

        var ok = await _owner.PostAsJsonAsync($"/api/tasks/{epicId}/workflow/confirm", body);
        ok.StatusCode.Should().Be(HttpStatusCode.OK);
        Ids(Tasks.GetById(epicId)!.Workflow!).Should().Equal("step", "review", "final", "merge");
    }

    [Fact]
    public async Task Confirm_НеЭпикИНетТакогоId_404()
    {
        var task = Tasks.Create(null, OwnerId, new CreateTaskRequest("обычная задача"));
        var notFeature = await _owner.PostAsJsonAsync($"/api/tasks/{task.Id}/workflow/confirm",
            new { templateId = FullCycle, skipped = Array.Empty<string>() });
        notFeature.StatusCode.Should().Be(HttpStatusCode.NotFound, "не-эпик и несуществующий id — один отказ");

        var missing = await _owner.PostAsJsonAsync($"/api/tasks/{Guid.NewGuid():N}/workflow/confirm",
            new { templateId = FullCycle, skipped = Array.Empty<string>() });
        missing.StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    [Fact]
    public async Task Confirm_НесъёмныйИлиЧужойIdПропуска_ИНетШаблона_400()
    {
        var epic = Epic();
        // step — Presence=on: снять нельзя
        var onStage = await _owner.PostAsJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm",
            new { templateId = FullCycle, skipped = new[] { "step" } });
        onStage.StatusCode.Should().Be(HttpStatusCode.BadRequest);

        // id, которого в шаблоне нет: опечатка не проигнорируется молча
        var unknown = await _owner.PostAsJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm",
            new { templateId = FullCycle, skipped = new[] { "design", "no-such-stage" } });
        unknown.StatusCode.Should().Be(HttpStatusCode.BadRequest);

        // шаблона нет среди доступных этому проекту
        var noTemplate = await _owner.PostAsJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm",
            new { templateId = "no-such-template", skipped = Array.Empty<string>() });
        noTemplate.StatusCode.Should().Be(HttpStatusCode.BadRequest);

        Tasks.GetById(epic.Id)!.Workflow.Should().BeNull("отказ — до любой записи маршрута");
    }

    // ─── конкурентность ────────────────────────────────────────────────────────────────

    [Fact]
    public async Task Confirm_ДваПодряд_Оба200_ВЭпикеПоследнийЦеликом()
    {
        var epic = Epic();
        var first = await _owner.PostAsJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm",
            new { templateId = FullCycle, skipped = new[] { "design" } });
        first.StatusCode.Should().Be(HttpStatusCode.OK);

        var second = await _owner.PostAsJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm",
            new { templateId = FastTrack, skipped = new[] { "plan" } });
        second.StatusCode.Should().Be(HttpStatusCode.OK);

        // Второй маршрут — целый: не смесь полей двух подтверждений
        var wf = Tasks.GetById(epic.Id)!.Workflow!;
        wf.TemplateId.Should().Be(FastTrack);
        wf.Skipped.Should().Equal("plan");
        Ids(wf).Should().Equal("step", "review", "final", "merge");
        wf.Stages[0].After.Should().BeEmpty();
    }

    [Fact]
    public async Task Confirm_ПараллельноСRecommend_МаршрутИзТела()
    {
        var epic = Epic();
        _host.Runner.Reset();
        _host.Runner.Hold = true;

        // Подбор висит на вызове модели; подтверждение идёт параллельно
        var recommendTask = _owner.PostAsync($"/api/tasks/{epic.Id}/workflow/recommend", null);
        var entered = await Task.WhenAny(_host.Runner.Entered.Task, Task.Delay(5000));
        entered.Should().Be(_host.Runner.Entered.Task, "вызов модели не начался");

        var confirm = await _owner.PostAsJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm",
            new { templateId = FastTrack, skipped = new[] { "plan" } });
        // Ответ модели приходит во время подтверждения — он про другое предложение
        _host.Runner.Release("""
            {"templateId":"builtin-full-cycle","skipped":["design"],"rationale":"полный цикл"}
            """);
        var recommend = await recommendTask;

        confirm.StatusCode.Should().Be(HttpStatusCode.OK);
        recommend.StatusCode.Should().Be(HttpStatusCode.OK);

        var wf = Tasks.GetById(epic.Id)!.Workflow!;
        wf.TemplateId.Should().Be(FastTrack, "решает тело подтверждения: предложение не меняет маршрут");
        Ids(wf).Should().Equal("step", "review", "final", "merge");
        wf.Skipped.Should().Equal("plan");
        // Предложение, пришедшее после решения человека, маршрута не тронуло: он либо не записан
        // (B4a не пишет поверх подтверждённого), либо остался предложением, а не маршрутом
        var current = Tasks.GetById(epic.Id)!;
        current.Workflow!.TemplateId.Should().Be(FastTrack);
        if (current.WorkflowProposal is not null)
            current.WorkflowProposal.TemplateId.Should().NotBe(current.Workflow!.TemplateId);
    }

    // ─── гейты подтверждения (F-A2-back, ADR-045 §2) ───────────────────────────────────

    [Fact]
    public async Task Confirm_СГейтами_200_ShowApprovalЗамороженыВМаршруте()
    {
        var epic = Epic();
        var resp = await _owner.PostAsJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm", new
        {
            templateId = FullCycle,
            scope = "global",
            skipped = new[] { "design", "qa" },
            gates = new { plan = new { show = false }, interview = new { approval = true } },
        });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        var wf = Tasks.GetById(epic.Id)!.Workflow!;
        wf.Stages.Single(s => s.Id == "plan").Show.Should().BeFalse();
        // Значение шаблона FullCycle (WorkflowTemplateStore.cs:113): оверрайд Show Approval не трогает
        wf.Stages.Single(s => s.Id == "plan").Approval.Should().BeFalse();
        wf.Stages.Single(s => s.Id == "interview").Approval.Should().BeTrue();
        wf.Stages.Single(s => s.Id == "interview").Show.Should().BeTrue("Approval=true требует Show=true");
        wf.Gates.Should().HaveCount(2);

        // Ответ 200 по форме прежний: Show/Approval видны в workflow.stages[*]
        var body = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync());
        var stages = body.GetProperty("workflow").GetProperty("stages").EnumerateArray().ToList();
        stages.Single(s => s.GetProperty("id").GetString() == "plan").GetProperty("show").GetBoolean().Should().BeFalse();
        stages.Single(s => s.GetProperty("id").GetString() == "interview").GetProperty("approval").GetBoolean().Should().BeTrue();
    }

    [Fact]
    public async Task Confirm_СГейтамиНаПодтверждённом_409_NичегоНеПерезаписано()
    {
        var epic = Epic();
        var first = await _owner.PostAsJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm",
            new { templateId = FullCycle, skipped = new[] { "design" } });
        first.StatusCode.Should().Be(HttpStatusCode.OK);

        var second = await _owner.PostAsJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm", new
        {
            templateId = FullCycle,
            skipped = new[] { "design" },
            gates = new { plan = new { show = false } },
        });
        second.StatusCode.Should().Be(HttpStatusCode.Conflict);
        var body = JsonSerializer.Deserialize<JsonElement>(await second.Content.ReadAsStringAsync());
        body.GetProperty("error").GetString().Should().Be("route_gates_frozen");
        body.GetProperty("message").GetString().Should().NotBeNullOrWhiteSpace("текст отказа — по-русски");

        var wf = Tasks.GetById(epic.Id)!.Workflow!;
        wf.Gates.Should().BeNull("гейты не затёрли подтверждённый маршрут");
        // Значение шаблона (Show=true у plan): гейты 409-го запроса не применились
        wf.Stages.Single(s => s.Id == "plan").Show.Should().BeTrue();
    }

    [Fact]
    public async Task Confirm_ОбновлениеБезГейтов_НаследуетПремжиеОверрайды()
    {
        var epic = Epic();
        var first = await _owner.PostAsJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm", new
        {
            templateId = FullCycle,
            gates = new { plan = new { show = false } },
        });
        first.StatusCode.Should().Be(HttpStatusCode.OK);

        // «Обновить маршрут до vN»: тело без gates — прежние оверрайды наследуются (образец Skipped, B03)
        var second = await _owner.PostAsJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm",
            new { templateId = FullCycle });
        second.StatusCode.Should().Be(HttpStatusCode.OK);

        var wf = Tasks.GetById(epic.Id)!.Workflow!;
        wf.Gates!.Keys.Should().Equal("plan");
        wf.Stages.Single(s => s.Id == "plan").Show.Should().BeFalse();
    }

    [Fact]
    public async Task Confirm_Обновление_ПропавшийЭтапОверрайдаМолчаОтбрасывается()
    {
        var epic = Epic();
        var first = await _owner.PostAsJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm", new
        {
            templateId = FullCycle,
            gates = new { plan = new { show = false }, design = new { approval = true } },
        });
        first.StatusCode.Should().Be(HttpStatusCode.OK);
        Tasks.GetById(epic.Id)!.Workflow!.Gates!.Count.Should().Be(2);

        // design снят: его оверрайд молча отбрасывается, без 400 на человеке
        var second = await _owner.PostAsJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm", new
        {
            templateId = FullCycle,
            skipped = new[] { "design" },
        });
        second.StatusCode.Should().Be(HttpStatusCode.OK);

        var wf = Tasks.GetById(epic.Id)!.Workflow!;
        wf.Gates!.Keys.Should().Equal("plan");
        wf.Stages.Select(s => s.Id).Should().NotContain("design");
        wf.Stages.Single(s => s.Id == "plan").Show.Should().BeFalse();
    }

    [Fact]
    public async Task Confirm_БитыеГейты_400_ИНичегоНеЗаписано()
    {
        var epic = Epic();
        var url = $"/api/tasks/{epic.Id}/workflow/confirm";

        // Чужой id этапа
        (await _owner.PostAsJsonAsync(url, new
        {
            templateId = FullCycle,
            gates = new Dictionary<string, StageGateOverride> { ["no-such-stage"] = new(false, null) },
        })).StatusCode.Should().Be(HttpStatusCode.BadRequest);

        // Роль не из interview|plan|design
        (await _owner.PostAsJsonAsync(url, new
        {
            templateId = FullCycle,
            gates = new Dictionary<string, StageGateOverride> { ["cut"] = new(false, null) },
        })).StatusCode.Should().Be(HttpStatusCode.BadRequest);

        // Замок S-AP: Approval=true и явный Show=false
        (await _owner.PostAsJsonAsync(url, new
        {
            templateId = FullCycle,
            gates = new Dictionary<string, StageGateOverride> { ["plan"] = new(false, true) },
        })).StatusCode.Should().Be(HttpStatusCode.BadRequest);

        // Пустой ключ
        (await _owner.PostAsJsonAsync(url, new
        {
            templateId = FullCycle,
            gates = new Dictionary<string, StageGateOverride> { [""] = new(false, null) },
        })).StatusCode.Should().Be(HttpStatusCode.BadRequest);

        Tasks.GetById(epic.Id)!.Workflow.Should().BeNull("отказ — до любой записи маршрута");
    }

    [Fact]
    public async Task Confirm_ДваПараллельноСРазнымиГейтами_Один200Один409_ЦелыйМаршрутПобедителя()
    {
        var epic = Epic();
        var url = $"/api/tasks/{epic.Id}/workflow/confirm";
        var first = _owner.PostAsJsonAsync(url, new
        {
            templateId = FullCycle,
            gates = new { plan = new { show = false } },
        });
        var second = _owner.PostAsJsonAsync(url, new
        {
            templateId = FullCycle,
            gates = new { interview = new { approval = true } },
        });
        var results = await Task.WhenAll(first, second);

        // Гейты меняются только до подтверждения: второй confirm получает 409, ничего не перезаписав
        results.Count(r => r.StatusCode == HttpStatusCode.OK).Should().Be(1);
        results.Count(r => r.StatusCode == HttpStatusCode.Conflict).Should().Be(1);
        var loser = JsonSerializer.Deserialize<JsonElement>(
            await results.Single(r => r.StatusCode == HttpStatusCode.Conflict).Content.ReadAsStringAsync());
        loser.GetProperty("error").GetString().Should().Be("route_gates_frozen");

        // В эпике целиком один FeatureWorkflow: Stages и Gates победителя, без смеси
        var wf = Tasks.GetById(epic.Id)!.Workflow!;
        var winnerGates = wf.Gates!;
        winnerGates.Should().HaveCount(1);
        if (winnerGates.ContainsKey("plan"))
        {
            wf.Stages.Single(s => s.Id == "plan").Show.Should().BeFalse();
            // Значение шаблона (Approval=false у interview): гейт проигравшего (approval=true) не примешался
            wf.Stages.Single(s => s.Id == "interview").Approval.Should().BeFalse();
        }
        else
        {
            winnerGates.ContainsKey("interview").Should().BeTrue();
            wf.Stages.Single(s => s.Id == "interview").Approval.Should().BeTrue();
            // Значение шаблона (Show=true у plan): гейт проигравшего (show=false) не примешался
            wf.Stages.Single(s => s.Id == "plan").Show.Should().BeTrue();
        }
    }

    // Гонка (а): авто-путь рекомендателя записывает маршрут МЕЖДУ проверкой «маршрута нет» и записью
    // (шов внутри _workflowLock), а confirm человека с гейтами приходит вторым. Вызов человека —
    // manager-уровень (образец ConfirmWorkflow_ПодЗамком_РучнаяЗаписьНеВлезаетВЗазор): он блокируется
    // на замке детерминированно, без задержки HTTP-конвейера, поэтому шов ловит ровно зазор.
    // Отказ человека — null + alreadyConfirmed (контроллер отображает это в 409 route_gates_frozen;
    // сам 409 по HTTP закрыт детерминированным Confirm_СГейтамиНаПодтверждённом_409).
    [Fact]
    public async Task Confirm_ГейтыПротивАвтоПодтверждения_Шов_НичегоНеПерезаписано()
    {
        var epic = Epic();
        var tasks = Tasks;
        var tpl = Templates.Get(FullCycle, WorkflowTemplateScope.Global)!;

        // Маршрут человека с гейтами (plan show=false) — тот объект, что wrote бы контроллер
        var humanRoute = new FeatureWorkflow
        {
            TemplateId = tpl.Id,
            Scope = "global",
            Stages = WorkflowGraph.Resolve(tpl, []),
            ConfirmedVersion = tpl.Version,
            ConfirmedAt = DateTime.UtcNow,
        };
        WorkflowGraph.ApplyGates(humanRoute.Stages, new Dictionary<string, StageGateOverride>
        {
            ["plan"] = new(false, null),
        });
        humanRoute.Gates = new Dictionary<string, StageGateOverride> { ["plan"] = new(false, null) };

        Task<(TaskItem? Written, bool AlreadyConfirmed)>? human = null;
        // Сигнал «человек-задача стартовала»: без него Thread.Start может отложиться, и чтение
        // человека окажется уже ПОСЛЕ записи авто-пути — мутация «проверка вне лока» останется
        // незамеченной. Ждём старта, затем ждём завершения (человек блокируется на замке).
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        tasks.ConfirmWorkflowInterleaveHook = () =>
        {
            // Одноразовое срабатывание: хук сбрасывается ПЕРВОЙ строкой. Иначе человек, дождавшись
            // замка, доберётся до хука (он ещё не сброшен) и породит второй вызов ConfirmWorkflow,
            // который перезапишет переменную human тривиально прошедшим результатом.
            tasks.ConfirmWorkflowInterleaveHook = null;
            human = Task.Run(() =>
            {
                started.TrySetResult();
                var written = tasks.ConfirmWorkflow(epic.Id, humanRoute, false,
                    WorkflowConfirmationSources.Human, requireUnconfirmed: true, out var alreadyConfirmed);
                return (written, alreadyConfirmed);
            });
            started.Task.Wait(TimeSpan.FromSeconds(5)).Should().BeTrue("человек-задача не стартовала");
            // Пять секунд — с запасом: человек блокируется на замке (авто его держит до конца зазора),
            // а его чтение уже состоялось — до записи авто-маршрута.
            human.Wait(TimeSpan.FromSeconds(5)).Should().BeFalse("человек не влез в зазор между проверкой и записью");
        };

        var auto = tasks.ConfirmWorkflow(epic.Id, new FeatureWorkflow
        {
            TemplateId = tpl.Id,
            Scope = "global",
            Stages = WorkflowGraph.Resolve(tpl, []),
            ConfirmedVersion = tpl.Version,
            ConfirmedAt = DateTime.UtcNow,
        }, onlyIfUnconfirmed: true, source: WorkflowConfirmationSources.Model);
        auto.Should().NotBeNull("авто-путь записал маршрут");
        tasks.ConfirmWorkflowInterleaveHook = null;

        var (written, alreadyConfirmed) = await human!;
        written.Should().BeNull("гейты человека не перезаписали авто-маршрут");
        alreadyConfirmed.Should().BeTrue("маршрут уже подтверждён — гейты заморожены");

        var wf = Tasks.GetById(epic.Id)!.Workflow!;
        wf.ConfirmationSource.Should().Be(WorkflowConfirmationSources.Model, "ничего не перезаписано");
        wf.Gates.Should().BeNull("гейты человека не затёрли авто-маршрут");
        // Значение шаблона (Show=true у plan): гейт человека не применился
        wf.Stages.Single(s => s.Id == "plan").Show.Should().BeTrue();
    }

    [Fact]
    public async Task Confirm_ЧеловекПервым_АвтоПодтверждениеВозвращаетNull_ГейтыЦелы()
    {
        var epic = Epic();
        var resp = await _owner.PostAsJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm", new
        {
            templateId = FullCycle,
            gates = new { plan = new { show = false } },
        });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        // Рекомендатель приходит после решения человека: onlyIfUnconfirmed возвращает null,
        // гейты человека целы
        var tpl = Templates.Get(FullCycle, WorkflowTemplateScope.Global)!;
        Tasks.ConfirmWorkflow(epic.Id, new FeatureWorkflow
        {
            TemplateId = tpl.Id,
            Scope = "global",
            Stages = WorkflowGraph.Resolve(tpl, []),
            ConfirmedVersion = tpl.Version,
            ConfirmedAt = DateTime.UtcNow,
        }, onlyIfUnconfirmed: true, source: WorkflowConfirmationSources.Model).Should().BeNull();

        var wf = Tasks.GetById(epic.Id)!.Workflow!;
        wf.ConfirmationSource.Should().Be(WorkflowConfirmationSources.Human);
        wf.Gates!.Keys.Should().Equal("plan");
        wf.Stages.Single(s => s.Id == "plan").Show.Should().BeFalse();
    }

    [Fact]
    public async Task Confirm_БезГейтов_StagesИзResolve_GatesNull()
    {
        var epic = Epic();
        var resp = await _owner.PostAsJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm",
            new { templateId = FullCycle, skipped = new[] { "design" } });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        // Тело без gates (старые клиенты и «обновить до vN»): оверрайдов нет, граф — Resolve
        var wf = Tasks.GetById(epic.Id)!.Workflow!;
        wf.Gates.Should().BeNull();
        wf.Stages.Select(Shape).Should().Equal(
            WorkflowGraph.Resolve(Templates.Get(FullCycle, WorkflowTemplateScope.Global)!, new[] { "design" })
                .Select(Shape));
    }

    [Fact]
    public async Task Confirm_СГейтами_ApprovalПлюсShow_ШаблонВСтореНеМутируется()
    {
        var epic = Epic();
        var storeFile = Path.Combine(_host.TempDir, "workflow-templates.json");
        byte[]? fileBefore = File.Exists(storeFile) ? File.ReadAllBytes(storeFile) : null;
        var tplBefore = Templates.Get(FullCycle, WorkflowTemplateScope.Global)!;
        var versionBefore = tplBefore.Version;
        var stagesBefore = tplBefore.Stages.Select(s => (s.Id, s.Show, s.Approval)).ToList();

        var resp = await _owner.PostAsJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm", new
        {
            templateId = FullCycle,
            gates = new { plan = new { approval = true } },
        });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        var wf = Tasks.GetById(epic.Id)!.Workflow!;
        // Approval=true без Show → пишется Show=true (замок S-AP)
        wf.Stages.Single(s => s.Id == "plan").Show.Should().BeTrue();
        wf.Stages.Single(s => s.Id == "plan").Approval.Should().BeTrue();
        // Оверрайд approval=true даёт тот же явный признак S-AP, что Approval=true в шаблоне
        StageGates.IsApprovalExplicit(wf.Stages.Single(s => s.Id == "plan")).Should().BeTrue();

        // Шаблон в сторе не мутирован: Version не вырос, значения этапов прежние,
        // файл стора шаблонов байт в байт тот же (подтверждение гейтов его не пишет)
        var tplAfter = Templates.Get(FullCycle, WorkflowTemplateScope.Global)!;
        tplAfter.Version.Should().Be(versionBefore);
        tplAfter.Stages.Select(s => (s.Id, s.Show, s.Approval)).Should().Equal(stagesBefore);
        var fileAfter = File.Exists(storeFile) ? File.ReadAllBytes(storeFile) : null;
        if (fileBefore is null) fileAfter.Should().BeNull("подтверждение гейтов файл стора не создаёт");
        else fileAfter.Should().Equal(fileBefore, "файл шаблона байт в байт прежний");
    }

    [Fact]
    public async Task Confirm_ПравкаШаблонаМеждуПодтверждениями_ОверрайдЦел_НетронутыйЭтапИзШаблона()
    {
        // Свой шаблон: FullCycle в хосте общий, править его нельзя
        var tpl = Templates.Save(new WorkflowTemplate
        {
            Name = "гейты-наследие",
            Stages =
            [
                new() { Role = TaskRoles.Interview, Show = true },
                new() { Role = TaskRoles.Design, Presence = WorkflowStagePresence.Optional, Show = true },
                new() { Role = TaskRoles.Plan, Show = true },
            ],
        }, WorkflowTemplateScope.Global);

        var epic = Epic();
        var first = await _owner.PostAsJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm", new
        {
            templateId = tpl.Id,
            gates = new { plan = new { show = false } },
        });
        first.StatusCode.Should().Be(HttpStatusCode.OK);

        // Правка шаблона (Version+1): у design новое значение Show=false, у plan — прежний true
        var edited = Templates.Save(new WorkflowTemplate
        {
            Id = tpl.Id,
            Name = "гейты-наследие",
            Stages =
            [
                new() { Role = TaskRoles.Interview, Show = true },
                new() { Role = TaskRoles.Design, Presence = WorkflowStagePresence.Optional, Show = false },
                new() { Role = TaskRoles.Plan, Show = true },
            ],
        }, WorkflowTemplateScope.Global);
        edited.Version.Should().Be(tpl.Version + 1);

        // Повторный confirm без gates (обновление до vN): оверрайд человека у plan сохраняется,
        // нетронутый design берёт НОВОЕ значение шаблона
        var second = await _owner.PostAsJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm",
            new { templateId = tpl.Id });
        second.StatusCode.Should().Be(HttpStatusCode.OK);

        var wf = Tasks.GetById(epic.Id)!.Workflow!;
        wf.ConfirmedVersion.Should().Be(edited.Version);
        wf.Gates!.Keys.Should().Equal("plan");
        wf.Stages.Single(s => s.Id == "plan").Show.Should().BeFalse("оверрайд человека сильнее значения шаблона");
        wf.Stages.Single(s => s.Id == "design").Show.Should().BeFalse("нетронутый этап берёт новое значение шаблона");
        wf.Stages.Single(s => s.Id == "interview").Show.Should().BeTrue();
    }

    // Доработка F-A2-back: наследуемый оверрайд не запечатывает НОВОЕ требование согласования.
    // Частичный оверрайд человека show=false (v1, plan без согласования) наследуется в v2,
    // где plan требует согласования: итоговая пара выравнивается — показ остаётся включённым
    // (WorkflowGraph.ApplyGates валидирует итог наложения, а не переданные поля).
    [Fact]
    public async Task Confirm_НаследованиеShowFalseПослеОбновленияШаблона_СогласованиеОстаётсяВключенным()
    {
        // Свой шаблон: plan без согласования (v1)
        var tpl = Templates.Save(new WorkflowTemplate
        {
            Name = "наследование-гейтов",
            Stages =
            [
                new() { Role = TaskRoles.Interview, Show = true },
                new() { Role = TaskRoles.Design, Presence = WorkflowStagePresence.Optional, Show = true },
                new() { Role = TaskRoles.Plan, Show = true },
            ],
        }, WorkflowTemplateScope.Global);

        var epic = Epic();
        var first = await _owner.PostAsJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm", new
        {
            templateId = tpl.Id,
            gates = new { plan = new { show = false } },
        });
        first.StatusCode.Should().Be(HttpStatusCode.OK);
        Tasks.GetById(epic.Id)!.Workflow!.Stages.Single(s => s.Id == "plan").Show.Should().BeFalse();

        // Правка шаблона (Version+1): plan теперь требует согласования
        var edited = Templates.Save(new WorkflowTemplate
        {
            Id = tpl.Id,
            Name = "наследование-гейтов",
            Stages =
            [
                new() { Role = TaskRoles.Interview, Show = true },
                new() { Role = TaskRoles.Design, Presence = WorkflowStagePresence.Optional, Show = true },
                new() { Role = TaskRoles.Plan, Show = true, Approval = true },
            ],
        }, WorkflowTemplateScope.Global);
        edited.Version.Should().Be(tpl.Version + 1);

        // Обновление без gates: наследуемый show=false не запечатывает новое требование
        var second = await _owner.PostAsJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm",
            new { templateId = tpl.Id });
        second.StatusCode.Should().Be(HttpStatusCode.OK);

        var wf = Tasks.GetById(epic.Id)!.Workflow!;
        wf.ConfirmedVersion.Should().Be(edited.Version);
        wf.Gates!.Keys.Should().Equal("plan");
        wf.Stages.Single(s => s.Id == "plan").Approval.Should().BeTrue("значение нового шаблона");
        wf.Stages.Single(s => s.Id == "plan").Show.Should().BeTrue("Show=false не наследуется при Approval=true");
    }

    // Доработка F-A2-back (ревью 1a21a3bc): прямой путь отклоняет частичный show:false на
    // этапе с Approval=true из шаблона — 400, маршрут не записан. В запросе НЕТ поля approval:
    // противоречие возникает из значения шаблона (итоговая пара после наложения), замок S-AP
    // (явная пара show:false+approval:true) сюда не относится.
    [Fact]
    public async Task Confirm_ЧастичныйShowFalseПриApprovalИзШаблона_400_МаршрутНеЗаписан()
    {
        // Свой шаблон: plan требует согласования
        var tpl = Templates.Save(new WorkflowTemplate
        {
            Name = "прямой-отказ-гейтов",
            Stages =
            [
                new() { Role = TaskRoles.Interview, Show = true },
                new() { Role = TaskRoles.Plan, Show = true, Approval = true },
            ],
        }, WorkflowTemplateScope.Global);

        var epic = Epic();
        var resp = await _owner.PostAsJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm", new
        {
            templateId = tpl.Id,
            gates = new { plan = new { show = false } },
        });
        resp.StatusCode.Should().Be(HttpStatusCode.BadRequest);

        Tasks.GetById(epic.Id)!.Workflow.Should().BeNull("отказ — до любой записи маршрута");
    }

    // ─── подбор ────────────────────────────────────────────────────────────────────────

    [Fact]
    public async Task Recommend_Владелец_200_ПредложениеЗаписаноВЭпик()
    {
        var epic = Epic();
        _host.Runner.Reset();
        _host.Runner.Text = """
            {"templateId":"builtin-fast-track","skipped":["plan"],"rationale":"малая правка"}
            """;

        var resp = await _owner.PostAsync($"/api/tasks/{epic.Id}/workflow/recommend", null);
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync());
        body.GetProperty("proposal").GetProperty("templateId").GetString().Should().Be(FastTrack);
        body.GetProperty("proposal").GetProperty("skipped")[0].GetString().Should().Be("plan");

        var proposal = Tasks.GetById(epic.Id)!.WorkflowProposal!;
        proposal.TemplateId.Should().Be(FastTrack);
        proposal.Scope.Should().Be("global");
        proposal.Skipped.Should().Equal("plan");
        // И7: предложением маршрут не становится
        Tasks.GetById(epic.Id)!.Workflow.Should().BeNull();
    }

    [Fact]
    public async Task Recommend_СбойМодели_200БезПредложения_МаршрутаНет()
    {
        var epic = Epic();
        _host.Runner.Reset();
        _host.Runner.Failure = new InvalidOperationException("model down");

        var resp = await _owner.PostAsync($"/api/tasks/{epic.Id}/workflow/recommend", null);
        resp.StatusCode.Should().Be(HttpStatusCode.OK,
            "подбор не удался — обычное рабочее состояние, маршрут выбирает человек");
        var body = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync());
        body.GetProperty("proposal").GetProperty("state").GetString().Should().Be("none");
        body.GetProperty("proposal").GetProperty("reason").GetString().Should().Be("no_answer");
        Tasks.GetById(epic.Id)!.WorkflowProposal.Should().BeNull();
        Tasks.GetById(epic.Id)!.Workflow.Should().BeNull();
    }

    // ─── B03: контракт предложения и подтверждения ──────────────────────────────────────

    [Fact]
    public async Task Recommend_МусорныйОтвет_StateNone_ReasonInvalid()
    {
        var epic = Epic();
        _host.Runner.Reset();
        _host.Runner.Text = "{\"templateId\":\"нет-такого\"}";

        var body = await PostJsonAsync($"/api/tasks/{epic.Id}/workflow/recommend");
        body.GetProperty("proposal").GetProperty("state").GetString().Should().Be("none");
        body.GetProperty("proposal").GetProperty("reason").GetString().Should().Be("invalid");
    }

    [Fact]
    public async Task Recommend_Предложение_StateProposed_СNeedsHumanDoubtReasonProposedAt()
    {
        var epic = Epic();
        _host.Runner.Reset();
        _host.Runner.Text = """
            {"templateId":"builtin-full-cycle","rationale":"выбор неочевиден","needsHuman":true,"doubtReason":"ambiguous"}
            """;

        var p = (await PostJsonAsync($"/api/tasks/{epic.Id}/workflow/recommend")).GetProperty("proposal");
        p.GetProperty("state").GetString().Should().Be("proposed");
        p.GetProperty("needsHuman").GetBoolean().Should().BeTrue();
        p.GetProperty("doubtReason").GetString().Should().Be("ambiguous");
        p.GetProperty("rationale").GetString().Should().Be("выбор неочевиден");
        p.GetProperty("proposedAt").GetDateTime().Should().BeAfter(DateTime.UtcNow.AddMinutes(-1));
    }

    [Fact]
    public async Task ПослеConfirm_ConfirmedНесётRationaleПредложения_ПредложениеВОтветеNull()
    {
        var epic = Epic();
        _host.Runner.Reset();
        _host.Runner.Text = """
            {"templateId":"builtin-fast-track","rationale":"малая правка","needsHuman":true,"doubtReason":"low-confidence"}
            """;
        await PostJsonAsync($"/api/tasks/{epic.Id}/workflow/recommend");

        var confirm = await _owner.PostAsJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm",
            new { templateId = FullCycle, skipped = Array.Empty<string>() });
        confirm.StatusCode.Should().Be(HttpStatusCode.OK);

        // Предложение сервер не стирает; в GET оно доезжает как confirmed.* (только чтение)
        var get = JsonSerializer.Deserialize<JsonElement>(
            await (await _owner.GetAsync($"/api/tasks/{epic.Id}/workflow")).Content.ReadAsStringAsync());
        get.GetProperty("proposal").ValueKind.Should().Be(JsonValueKind.Null);
        var c = get.GetProperty("confirmed");
        c.GetProperty("rationale").GetString().Should().Be("малая правка");
        c.GetProperty("proposedTemplateId").GetString().Should().Be(FastTrack);
        c.GetProperty("templateId").GetString().Should().Be(FullCycle);
        c.GetProperty("needsHuman").GetBoolean().Should().BeTrue();
        c.GetProperty("doubtReason").GetString().Should().Be("low-confidence");
        Tasks.GetById(epic.Id)!.WorkflowProposal.Should().NotBeNull();
    }

    // S-RC (разрез d605d245 §1.3, F-A): причины рекомендателя по optional-этапам доезжают
    // во всех трёх дверях — recommend (proposal.stageReasons), confirm (confirmed.stageReasons)
    // и GET (confirmed.stageReasons). Мутация «убрать stageReasons из WorkflowState/ConfirmedDto»
    // краснит этот тест. Без причин (модель их не прислала) поле — null: фронт строк не рисует.
    [Fact]
    public async Task Rest_StageReasons_ПредложениеИПодтверждение()
    {
        var epic = Epic();
        _host.Runner.Reset();
        _host.Runner.Text = """
            {"templateId":"builtin-full-cycle","skipped":["qa"],"rationale":"полный цикл","stageReasons":{"qa":"поведение покрывают тесты и ревью"}}
            """;

        var rec = await PostJsonAsync($"/api/tasks/{epic.Id}/workflow/recommend");
        var p = rec.GetProperty("proposal");
        p.GetProperty("state").GetString().Should().Be("proposed");
        p.GetProperty("stageReasons").GetProperty("qa").GetString()
            .Should().Be("поведение покрывают тесты и ревью");

        var confirm = await _owner.PostAsJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm",
            new { templateId = FullCycle, skipped = new[] { "qa" } });
        confirm.StatusCode.Should().Be(HttpStatusCode.OK);
        JsonSerializer.Deserialize<JsonElement>(await confirm.Content.ReadAsStringAsync())
            .GetProperty("confirmed").GetProperty("stageReasons").GetProperty("qa").GetString()
            .Should().Be("поведение покрывают тесты и ревью");

        var get = JsonSerializer.Deserialize<JsonElement>(
            await (await _owner.GetAsync($"/api/tasks/{epic.Id}/workflow")).Content.ReadAsStringAsync());
        get.GetProperty("confirmed").GetProperty("stageReasons").GetProperty("qa").GetString()
            .Should().Be("поведение покрывают тесты и ревью");

        // Прежнее поведение: модель причин не прислала — stageReasons null (не отказ, не пустой объект).
        var epic2 = Epic();
        _host.Runner.Reset();
        _host.Runner.Text = """
            {"templateId":"builtin-full-cycle","skipped":["qa"],"rationale":"полный цикл"}
            """;
        var rec2 = await PostJsonAsync($"/api/tasks/{epic2.Id}/workflow/recommend");
        rec2.GetProperty("proposal").GetProperty("stageReasons").ValueKind
            .Should().Be(JsonValueKind.Null);
    }

    /// Клон встроенного fast-track под уникальным id: поднимать версию встроенного нельзя —
    /// хост общий для всех тестов класса.
    private string OwnTemplate()
    {
        var t = Templates.Get(FastTrack, WorkflowTemplateScope.Global)!;
        t.Id = "b03-" + Guid.NewGuid().ToString("N")[..8];
        t.BuiltInKey = null;
        t.Name = "b03";
        return Templates.Save(t, WorkflowTemplateScope.Global).Id;
    }

    private void BumpTemplate(string id)
    {
        var t = Templates.Get(id, WorkflowTemplateScope.Global)!;
        Templates.Save(t, WorkflowTemplateScope.Global);
    }

    /// <summary>Правка состава: этап «cut» из off становится optional — текущий шаблон включил бы
    /// его в маршрут (Ф-2.16: рост версии без смены состава обновлением не считается).</summary>
    private void BumpComposition(string id)
    {
        var t = Templates.Get(id, WorkflowTemplateScope.Global)!;
        t.Stages.First(s => s.Role == TaskRoles.Cut).Presence = WorkflowStagePresence.Optional;
        Templates.Save(t, WorkflowTemplateScope.Global);
    }

    private async Task<JsonElement> PostJsonAsync(string url, object? body = null)
    {
        var resp = body is null ? await _owner.PostAsync(url, null) : await _owner.PostAsJsonAsync(url, body);
        resp.StatusCode.Should().Be(HttpStatusCode.OK, await resp.Content.ReadAsStringAsync());
        return JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync());
    }

    private async Task<JsonElement> GetWorkflowAsync(string epicId) =>
        JsonSerializer.Deserialize<JsonElement>(
            await (await _owner.GetAsync($"/api/tasks/{epicId}/workflow")).Content.ReadAsStringAsync());

    [Fact]
    public async Task KeepVersion_СкрываетПредупреждениеДоСледующегоРоста()
    {
        var tpl = OwnTemplate();
        var epic = Epic();
        await PostJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm", new { templateId = tpl });
        (await GetWorkflowAsync(epic.Id)).GetProperty("templateUpdate").ValueKind.Should().Be(JsonValueKind.Null);

        BumpComposition(tpl); // v2 — смена состава (этап «cut» становится optional): есть обновление
        var upd = (await GetWorkflowAsync(epic.Id)).GetProperty("templateUpdate");
        upd.GetProperty("fromVersion").GetInt32().Should().Be(1);
        upd.GetProperty("toVersion").GetInt32().Should().Be(2);
        (await GetWorkflowAsync(epic.Id)).GetProperty("updateAvailable").GetBoolean().Should().BeTrue();

        var kept = await PostJsonAsync($"/api/tasks/{epic.Id}/workflow/keep-version", new { templateVersion = 2 });
        kept.GetProperty("confirmed").GetProperty("dismissedUpdateVersion").GetInt32().Should().Be(2);
        kept.GetProperty("templateUpdate").ValueKind.Should().Be(JsonValueKind.Null);
        kept.GetProperty("updateAvailable").GetBoolean().Should().BeFalse();
        Tasks.GetById(epic.Id)!.Workflow!.ConfirmedVersion.Should().Be(1, "маршрут «Оставить v1» не меняет");
        (await GetWorkflowAsync(epic.Id)).GetProperty("templateUpdate").ValueKind.Should().Be(JsonValueKind.Null);

        BumpTemplate(tpl); // v3 — шаблон вырос дальше отклонённой версии, состав по-прежнему другой
        (await GetWorkflowAsync(epic.Id)).GetProperty("templateUpdate").GetProperty("toVersion").GetInt32().Should().Be(3);
        (await GetWorkflowAsync(epic.Id)).GetProperty("updateAvailable").GetBoolean().Should().BeTrue();
    }

    [Fact]
    public async Task KeepVersion_НевернаяВерсияИНеПодтверждённыйИЧужой()
    {
        var tpl = OwnTemplate();
        var epic = Epic();
        var url = $"/api/tasks/{epic.Id}/workflow/keep-version";

        (await _owner.PostAsJsonAsync(url, new { templateVersion = 2 })).StatusCode
            .Should().Be(HttpStatusCode.Conflict, "маршрут не подтверждён");

        await PostJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm", new { templateId = tpl });
        (await _owner.PostAsJsonAsync(url, new { templateVersion = 1 })).StatusCode
            .Should().Be(HttpStatusCode.BadRequest, "не новее подтверждённой");
        (await _owner.PostAsJsonAsync(url, new { templateVersion = 5 })).StatusCode
            .Should().Be(HttpStatusCode.BadRequest, "новее текущей версии шаблона");
        (await _stranger.PostAsJsonAsync(url, new { templateVersion = 2 })).StatusCode
            .Should().Be(HttpStatusCode.NotFound);
    }

    // M1: сервисный токен (typ=svc — MCP-обвязка, JwtService.IssueServiceToken) не пишет маршрут
    // через REST: confirm и keep-version отвечают 403. 404 остаётся раньше 403 — чужая/нет-фича
    // и под сервисным токеном «нет»; svc-проверка стоит первой после 404.
    private HttpClient ServiceClient()
    {
        var client = _host.CreateClient();
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue(
            "Bearer", _host.Services.GetRequiredService<JwtService>().IssueServiceToken(OwnerId));
        return client;
    }

    [Fact]
    public async Task Confirm_ServiceToken_403()
    {
        var epic = Epic();
        // валидный templateId: 403 не спутать с 400 валидации тела
        var resp = await ServiceClient().PostAsJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm",
            new { templateId = FullCycle });
        resp.StatusCode.Should().Be(HttpStatusCode.Forbidden, "маршрут подтверждает только человек");
        Tasks.GetById(epic.Id)!.Workflow.Should().BeNull("под сервисным токеном ничего не записывается");

        // 404 по-прежнему раньше 403: нет-фича отвечает 404 и под svc
        var missing = await ServiceClient().PostAsJsonAsync($"/api/tasks/{Guid.NewGuid():N}/workflow/confirm",
            new { templateId = FullCycle });
        missing.StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    [Fact]
    public async Task KeepVersion_ServiceToken_403()
    {
        var epic = Epic();
        await PostJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm", new { templateId = FullCycle });
        // версия 999 новее текущей: без svc-проверки вызов ответил бы 400, 403 доказывает,
        // что svc стоит первой после 404 — раньше версионных проверок
        var resp = await ServiceClient().PostAsJsonAsync($"/api/tasks/{epic.Id}/workflow/keep-version",
            new { templateVersion = 999 });
        resp.StatusCode.Should().Be(HttpStatusCode.Forbidden, "версию шаблона оставляет только человек");
        Tasks.GetById(epic.Id)!.Workflow!.DismissedUpdateVersion.Should()
            .BeNull("keep-version под сервисным токеном ничего не записал");
    }

    [Fact]
    public async Task Confirm_ОбновлениеВерсии_БезSkippedБерётПрежние_ЯвныйПустойСнимает()
    {
        var tpl = OwnTemplate();
        var epic = Epic();
        await PostJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm", new { templateId = tpl, skipped = new[] { "plan" } });
        BumpTemplate(tpl);

        await PostJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm", new { templateId = tpl });
        var wf = Tasks.GetById(epic.Id)!.Workflow!;
        wf.ConfirmedVersion.Should().Be(2);
        wf.Skipped.Should().Equal("plan");
        wf.Stages.Select(s => s.Id).Should().NotContain("plan");

        await PostJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm", new { templateId = tpl, skipped = Array.Empty<string>() });
        Tasks.GetById(epic.Id)!.Workflow!.Skipped.Should().BeEmpty("явный [] — решение человека");
    }

    // ─── Ф-2.16: обновление — по составу маршрута, а не по версии шаблона ─────────────────

    /// <summary>Переименование этапа (Title): версия выше, состав тот же — обновления нет (Ф-2.14):
    /// новые задачи берут текущее имя шаблона сами, подтверждённый маршрут заморожен (G7/И7).
    /// Мутация «убрать сравнение составов в TemplateUpdate» краснит этот тест.</summary>
    [Fact]
    public async Task TemplateUpdate_ПереименованиеЭтапа_НеОбновление()
    {
        var tpl = OwnTemplate();
        var epic = Epic();
        await PostJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm", new { templateId = tpl });

        var t = Templates.Get(tpl, WorkflowTemplateScope.Global)!;
        t.Stages.First(s => s.Role == TaskRoles.Step).Title = "Рабочий шаг";
        Templates.Save(t, WorkflowTemplateScope.Global); // v2: версия выше, состав тот же

        var body = await GetWorkflowAsync(epic.Id);
        body.GetProperty("templateUpdate").ValueKind.Should().Be(JsonValueKind.Null);
        body.GetProperty("updateAvailable").GetBoolean().Should().BeFalse();
    }

    /// <summary>Добавленный этап (off-этап стал optional): текущий шаблон при том же снятии включил бы
    /// его в маршрут — состав другой, обновление с версиями from/to.</summary>
    [Fact]
    public async Task TemplateUpdate_ДобавленныйЭтап_ОбновлениеСВерсиями()
    {
        var tpl = OwnTemplate();
        var epic = Epic();
        await PostJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm", new { templateId = tpl });
        // без снятых — optional-этапы в маршруте: «plan» здесь есть, off-этапов (cut/design/qa) нет
        Ids(Tasks.GetById(epic.Id)!.Workflow!).Should().Equal("plan", "step", "review", "final", "merge");

        BumpComposition(tpl); // v2: «cut» становится optional — он вошёл бы в маршрут

        var body = await GetWorkflowAsync(epic.Id);
        body.GetProperty("updateAvailable").GetBoolean().Should().BeTrue();
        body.GetProperty("templateUpdate").GetProperty("fromVersion").GetInt32().Should().Be(1);
        body.GetProperty("templateUpdate").GetProperty("toVersion").GetInt32().Should().Be(2);
    }

    /// <summary>Снятый этап стал обязательным: Resolve(текущий шаблон, прежние пропуски) его уже не
    /// снимает — состав отличается от подтверждённого, обновление.</summary>
    [Fact]
    public async Task TemplateUpdate_СнятыйЭтапСталОбязательным_Обновление()
    {
        var tpl = OwnTemplate();
        var epic = Epic();
        await PostJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm", new { templateId = tpl, skipped = new[] { "plan" } });
        Ids(Tasks.GetById(epic.Id)!.Workflow!).Should().Equal("step", "review", "final", "merge");

        var t = Templates.Get(tpl, WorkflowTemplateScope.Global)!;
        t.Stages.First(s => s.Role == TaskRoles.Plan).Presence = WorkflowStagePresence.On; // v2: «plan» больше не съёмный
        Templates.Save(t, WorkflowTemplateScope.Global);

        var body = await GetWorkflowAsync(epic.Id);
        body.GetProperty("updateAvailable").GetBoolean().Should().BeTrue();
        body.GetProperty("templateUpdate").GetProperty("fromVersion").GetInt32().Should().Be(1);
        body.GetProperty("templateUpdate").GetProperty("toVersion").GetInt32().Should().Be(2);
    }

    /// <summary>Промпт, модель и права этапа — не поля состава: версия выше, состав тот же —
    /// обновления нет (тот же исход, что у переименования).</summary>
    [Fact]
    public async Task TemplateUpdate_ПравкаПромптаИМоделиЭтапа_НеОбновление()
    {
        var tpl = OwnTemplate();
        var epic = Epic();
        await PostJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm", new { templateId = tpl });

        var t = Templates.Get(tpl, WorkflowTemplateScope.Global)!;
        var step = t.Stages.First(s => s.Role == TaskRoles.Step);
        step.Prompt = "держать отчёт в три строки";
        step.DefaultTier = ModelTier.Strong;
        step.DisallowedTools = ["web_search"];
        Templates.Save(t, WorkflowTemplateScope.Global); // v2: версия выше, состав тот же

        var body = await GetWorkflowAsync(epic.Id);
        body.GetProperty("templateUpdate").ValueKind.Should().Be(JsonValueKind.Null);
        body.GetProperty("updateAvailable").GetBoolean().Should().BeFalse();
    }

    [Fact]
    public async Task Recommend_ЧужойЭпикИНеЭпик_404()
    {
        var epic = Epic();
        var stranger = await _stranger.PostAsync($"/api/tasks/{epic.Id}/workflow/recommend", null);
        stranger.StatusCode.Should().Be(HttpStatusCode.NotFound);

        var task = Tasks.Create(null, OwnerId, new CreateTaskRequest("обычная задача"));
        var notFeature = await _owner.PostAsync($"/api/tasks/{task.Id}/workflow/recommend", null);
        notFeature.StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    /// <summary>R-B4b Major: подтверждённый маршрут никогда не сопровождается «живым» предложением.
    /// ConfirmWorkflow предложения не очищает (TaskManager.cs:726) — устаревшее предложение остаётся
    /// в сторе, но в ответ не доезжает и о нём не вещается. Мутация «отдать epic.WorkflowProposal
    /// без проверки Workflow» краснит этот тест.</summary>
    [Fact]
    public async Task Recommend_ПослеConfirm_200БезПредложения_БезTaskChanged()
    {
        var epic = Epic();
        _host.Runner.Reset();
        _host.Runner.Text = """
            {"templateId":"builtin-fast-track","skipped":["plan"],"rationale":"малая правка"}
            """;

        // 1. подбор — предложение есть и доезжает до ответа
        var first = await _owner.PostAsync($"/api/tasks/{epic.Id}/workflow/recommend", null);
        first.StatusCode.Should().Be(HttpStatusCode.OK);
        var firstBody = JsonSerializer.Deserialize<JsonElement>(await first.Content.ReadAsStringAsync());
        firstBody.GetProperty("proposal").ValueKind.Should().Be(JsonValueKind.Object);
        Tasks.GetById(epic.Id)!.WorkflowProposal.Should().NotBeNull();

        // 2. confirm — маршрут подтверждён; предложение ConfirmWorkflow не трогает: оно остаётся
        // в сторе именно как устаревшее
        var confirm = await _owner.PostAsJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm",
            new { templateId = FullCycle, skipped = Array.Empty<string>() });
        confirm.StatusCode.Should().Be(HttpStatusCode.OK);
        var stored = Tasks.GetById(epic.Id)!;
        stored.Workflow.Should().NotBeNull();
        stored.WorkflowProposal.Should().NotBeNull("ConfirmWorkflow предложения не очищает");

        // 3. повторный подбор на подтверждённом эпике: RecommendAsync молчит (Workflow is not null,
        // WorkflowRecommender.cs:47), ответ — 200 с proposal = null и без task_changed
        _host.Bc.Clear();
        var second = await _owner.PostAsync($"/api/tasks/{epic.Id}/workflow/recommend", null);
        second.StatusCode.Should().Be(HttpStatusCode.OK);
        var secondBody = JsonSerializer.Deserialize<JsonElement>(await second.Content.ReadAsStringAsync());
        secondBody.GetProperty("proposal").ValueKind.Should().Be(JsonValueKind.Null);
        _host.Bc.Owner.Should().NotContain(e => e.Message is TaskChangedMessage,
            "устаревшего предложения в ответе нет — о нём нечего вещать");

        // Устаревшее предложение осталось в сторе (доработка его не чистит) — наружу не доезжает
        Tasks.GetById(epic.Id)!.WorkflowProposal.Should().NotBeNull();
    }

    // ─── фоновый подбор при создании эпика ─────────────────────────────────────────────

    [Fact]
    public async Task Create_Эпик_ПодборФоном_ПишетПредложение()
    {
        _host.Runner.Reset();
        _host.Runner.Text = """
            {"templateId":"builtin-fast-track","skipped":["plan"],"rationale":"малая правка"}
            """;

        var created = await _owner.PostAsJsonAsync("/api/tasks", new { title = "фича", role = TaskRoles.Feature });
        created.StatusCode.Should().Be(HttpStatusCode.OK);
        var epicId = JsonSerializer.Deserialize<JsonElement>(await created.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;

        var epic = await WaitProposalAsync(epicId);
        epic.Should().NotBeNull("создание эпика запускает подбор фоном (разрез §5 «Запуск»)");
        epic!.WorkflowProposal!.TemplateId.Should().Be(FastTrack);
        epic.Workflow.Should().BeNull();
    }

    [Fact]
    public async Task Create_Эпик_СбойПодбора_СозданиеЖивоеИМаршрутНеТронут()
    {
        _host.Runner.Reset();
        _host.Runner.Failure = new InvalidOperationException("model down");

        var created = await _owner.PostAsJsonAsync("/api/tasks", new { title = "фича", role = TaskRoles.Feature });
        created.StatusCode.Should().Be(HttpStatusCode.OK,
            "best-effort: сбой подбора не роняет создание (в карточке приёмки — 201; фактический код этой ручки — 200)");
        var epicId = JsonSerializer.Deserialize<JsonElement>(await created.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;

        (await Task.WhenAny(_host.Runner.Entered.Task, Task.Delay(5000))).Should().Be(_host.Runner.Entered.Task,
            "подбор при создании эпика не запущен");
        // Необработанного исключения в фоне нет: хост жив, эпик на месте, предложения нет
        var after = await _owner.GetAsync($"/api/tasks/{epicId}");
        after.StatusCode.Should().Be(HttpStatusCode.OK);
        Tasks.GetById(epicId)!.WorkflowProposal.Should().BeNull();
        Tasks.GetById(epicId)!.Workflow.Should().BeNull();
    }

    /// <summary>
    /// Фоновый подбор — вне ответа создания: наблюдаемый результат только в сторе. Ждём именно
    /// события (появления предложения) с верхним пределом 2 с, а не «поспим на всякий случай».
    /// </summary>
    private async Task<TaskItem?> WaitProposalAsync(string epicId)
    {
        for (var i = 0; i < 40; i++)
        {
            var epic = Tasks.GetById(epicId);
            if (epic?.WorkflowProposal is not null) return epic;
            await Task.Delay(50);
        }
        return null;
    }

    // ─── B3: включённая ось на явной ручке подбора и подтверждения (разрез 6c51a42a) ──────
    // Ось читается per-owner (TaskManager.WorkflowAutoConfirmEnabled); каждый тест включает её для
    // владельца и снимает в finally: класс один — OFF-тесты выше обязаны остаться прежними.
    // Мутации: убрать ветку оси в Recommend (TaskWorkflowController) → краснеют Он_Recommend_*;
    // вернуть в ConfirmWorkflow источник из тела/предложения → краснит Он_Confirm_...SourceHuman.

    private async Task SetAutoConfirmAsync(bool on) =>
        (await _owner.PutAsJsonAsync("/api/feature-flags/feature-workflow-auto-confirm", new { enabled = on }))
            .EnsureSuccessStatusCode();

    private int BoardChangedCount() => _host.Bc.Owner.Count(e => e.Message is TaskChangedMessage);

    /// <summary>Явный recommend при включённой оси — тот же конвейер, что у дверей создания:
    /// годное предложение становится маршрутом ЕГО шаблоном с ЕГО снятиями (source=model),
    /// ответ — confirmed, рассылка одна (итог, а не «предложение, потом маршрут»), вызов один.</summary>
    [Fact]
    public async Task Он_Recommend_ГодныйОтвет_МаршрутМодели_SourceModel_ОднаРассылка()
    {
        await SetAutoConfirmAsync(true);
        try
        {
            var epic = Epic();
            _host.Runner.Reset();
            _host.Runner.Text = """
                {"templateId":"builtin-fast-track","skipped":["plan"],"rationale":"малая правка","needsHuman":false}
                """;
            _host.Bc.Clear();

            var body = await PostJsonAsync($"/api/tasks/{epic.Id}/workflow/recommend");
            var c = body.GetProperty("confirmed");
            c.GetProperty("templateId").GetString().Should().Be(FastTrack);
            c.GetProperty("source").GetString().Should().Be("model");
            c.GetProperty("confirmedByUser").GetBoolean().Should().BeFalse();
            c.GetProperty("autoConfirmed").GetBoolean().Should().BeTrue();
            // Маршрут подтверждён — «живого» предложения в ответе нет (тот же контракт, что у GET)
            body.GetProperty("proposal").ValueKind.Should().Be(JsonValueKind.Null);

            var stored = Tasks.GetById(epic.Id)!;
            stored.Workflow!.ConfirmationSource.Should().Be(WorkflowConfirmationSources.Model);
            // снятие optional-этапа — выбор модели: оно доезжает в маршрут, а не блокирует авто-выбор
            stored.Workflow!.Skipped.Should().Equal("plan");
            // Веб-фича без чата-источника: карточки нет — только страница фичи
            stored.WorkflowReport.Should().BeNull();
            BoardChangedCount().Should().Be(1, "одна рассылка: итоговый маршрут");
            _host.Runner.Calls.Should().Be(1, "предложение годное — второго вызова модели нет");
        }
        finally { await SetAutoConfirmAsync(false); }
    }

    /// <summary>Каждый негодный исход (сбой, мусор, пустой ответ) — default: канонический полный
    /// цикл из кода, а не 500 и не исключение; второго вызова модели нет.</summary>
    [Fact]
    public async Task Он_Recommend_СбойМоделиИлиМусор_DefaultПолныйЦикл_SourceDefault()
    {
        await SetAutoConfirmAsync(true);
        try
        {
            foreach (var (name, text, failure) in new (string, string, Exception?)[]
            {
                ("сбой модели", "", new InvalidOperationException("model down")),
                ("мусор вместо JSON", "Подойдёт полный цикл, я уверен.", null),
                ("пустой ответ", "", null),
            })
            {
                var epic = Epic();
                _host.Runner.Reset();
                _host.Runner.Text = text;
                _host.Runner.Failure = failure;

                var resp = await _owner.PostAsync($"/api/tasks/{epic.Id}/workflow/recommend", null);
                resp.StatusCode.Should().Be(HttpStatusCode.OK, name + ": сбой модели — не 500");
                var c = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync())
                    .GetProperty("confirmed");
                c.GetProperty("templateId").GetString().Should().Be(FullCycle, name);
                c.GetProperty("source").GetString().Should().Be("default", name);
                c.GetProperty("skipped").GetArrayLength().Should().Be(0, name);

                Tasks.GetById(epic.Id)!.Workflow!.Stages.Select(s => s.Role)
                    .Should().Contain(TaskRoles.Design, name + ": default — полный цикл из кода");
                _host.Runner.Calls.Should().Be(1, name + ": default строится из кода, не из второго ответа модели");
            }
        }
        finally { await SetAutoConfirmAsync(false); }
    }

    /// <summary>Повторный recommend (фича с чатом-источником): маршрут тот же, модель не званась,
    /// второй рассылки и второй карточки нет — отчёт остаётся тем же самым снимком (тот же смысл,
    /// что «о старом предложении не вещаем» в OFF-тесте).</summary>
    [Fact]
    public async Task Он_Recommend_Повтор_МаршрутТотЖе_МодельНеЗвана_ВторойКарточкиИРассылкиНет()
    {
        await SetAutoConfirmAsync(true);
        try
        {
            var epic = Tasks.Create(null, OwnerId, new CreateTaskRequest("фича", Role: TaskRoles.Feature,
                SourceSessionId: "chat-" + Guid.NewGuid().ToString("N")));
            _host.Runner.Reset();
            _host.Runner.Text = """
                {"templateId":"builtin-fast-track","skipped":[],"rationale":"малая правка","needsHuman":false}
                """;

            var first = await PostJsonAsync($"/api/tasks/{epic.Id}/workflow/recommend");
            var firstTemplate = first.GetProperty("confirmed").GetProperty("templateId").GetString();
            var callsAfterFirst = _host.Runner.Calls;
            var firstReport = Tasks.GetById(epic.Id)!.WorkflowReport;
            firstReport.Should().NotBeNull("первый авто-выбор фичи с чатом-источником даёт ровно одну карточку");

            _host.Bc.Clear();
            var second = await PostJsonAsync($"/api/tasks/{epic.Id}/workflow/recommend");
            second.GetProperty("confirmed").GetProperty("templateId").GetString().Should().Be(firstTemplate);
            second.GetProperty("confirmed").GetProperty("source").GetString().Should().Be("model");

            var stored = Tasks.GetById(epic.Id)!;
            stored.Workflow!.ConfirmedAt.Should().Be(first.GetProperty("confirmed").GetProperty("confirmedAt").GetDateTime(),
                "повтор не меняет маршрут");
            _host.Runner.Calls.Should().Be(callsAfterFirst, "повтор на подтверждённом эпике модели не зовёт");
            BoardChangedCount().Should().Be(0, "о неизменённом эпике не вещаем");
            stored.WorkflowReport.Should().NotBeNull();
            stored.WorkflowReport!.ConfirmedAt.Should().Be(firstReport!.ConfirmedAt, "второй карточки нет: снимок остаётся прежним");
            stored.WorkflowReport.SourceSessionId.Should().Be(firstReport.SourceSessionId);
        }
        finally { await SetAutoConfirmAsync(false); }
    }

    /// <summary>Confirm при включённой оси — безусловно human: источник ставит TaskManager,
    /// карточки ручное подтверждение не создаёт, а авто-выбор после решения человека его не
    /// затирает (ответ отдаёт тот же human-маршрут).</summary>
    [Fact]
    public async Task Он_Confirm_SourceHuman_КарточкиНет_АвтоНеЗатираетРешениеЧеловека()
    {
        await SetAutoConfirmAsync(true);
        try
        {
            // Фича с чатом-источником: под осью авто-путь дал бы карточку — ручное подтверждение
            // её не создаёт никогда.
            var epic = Tasks.Create(null, OwnerId, new CreateTaskRequest("фича", Role: TaskRoles.Feature,
                SourceSessionId: "chat-" + Guid.NewGuid().ToString("N")));

            var resp = await PostJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm",
                new { templateId = FullCycle, skipped = Array.Empty<string>() });
            resp.GetProperty("confirmed").GetProperty("source").GetString().Should().Be("human");

            var stored = Tasks.GetById(epic.Id)!;
            stored.Workflow!.ConfirmationSource.Should().Be(WorkflowConfirmationSources.Human);
            stored.Workflow!.ConfirmedByUser.Should().BeTrue();
            stored.Workflow!.AutoConfirmed.Should().BeFalse();
            stored.WorkflowReport.Should().BeNull("ручный confirm карточки не создаёт");

            var auto = await PostJsonAsync($"/api/tasks/{epic.Id}/workflow/recommend");
            auto.GetProperty("confirmed").GetProperty("templateId").GetString().Should().Be(FullCycle);
            auto.GetProperty("confirmed").GetProperty("source").GetString().Should().Be("human");
            Tasks.GetById(epic.Id)!.Workflow!.ConfirmationSource.Should().Be(WorkflowConfirmationSources.Human);
        }
        finally { await SetAutoConfirmAsync(false); }
    }

    /// <summary>keep-version при включённой оси — не авто-выбор: карточки нет, маршрут и его
    /// источник не меняются.</summary>
    [Fact]
    public async Task Он_KeepVersion_КарточкиНеСоздаёт_МаршрутНеМеняется()
    {
        await SetAutoConfirmAsync(true);
        try
        {
            var tpl = OwnTemplate();
            var epic = Tasks.Create(null, OwnerId, new CreateTaskRequest("фича", Role: TaskRoles.Feature,
                SourceSessionId: "chat-" + Guid.NewGuid().ToString("N")));
            await PostJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm", new { templateId = tpl });
            BumpComposition(tpl);

            var kept = await PostJsonAsync($"/api/tasks/{epic.Id}/workflow/keep-version", new { templateVersion = 2 });
            kept.GetProperty("confirmed").GetProperty("dismissedUpdateVersion").GetInt32().Should().Be(2);
            kept.GetProperty("confirmed").GetProperty("source").GetString().Should().Be("human");

            var stored = Tasks.GetById(epic.Id)!;
            stored.Workflow!.ConfirmedVersion.Should().Be(1, "маршрут «Оставить v1» не меняет");
            stored.Workflow!.ConfirmationSource.Should().Be(WorkflowConfirmationSources.Human);
            stored.WorkflowReport.Should().BeNull();
        }
        finally { await SetAutoConfirmAsync(false); }
    }

    /// <summary>При включённой оси отказы и границы прежние: чужой/не-эпик — 404, несъёмный
    /// пропуск и чужой шаблон — 400 до любой записи, «нет templateId» — 400.</summary>
    [Fact]
    public async Task Он_ЧужойЭпик_404_НесъёмныйПропускИЧужойШаблон_400_ЗаписиНет()
    {
        await SetAutoConfirmAsync(true);
        try
        {
            var epic = Epic();
            (await _stranger.PostAsync($"/api/tasks/{epic.Id}/workflow/recommend", null)).StatusCode
                .Should().Be(HttpStatusCode.NotFound);

            var task = Tasks.Create(null, OwnerId, new CreateTaskRequest("обычная задача"));
            (await _owner.PostAsync($"/api/tasks/{task.Id}/workflow/recommend", null)).StatusCode
                .Should().Be(HttpStatusCode.NotFound);

            var onStage = await _owner.PostAsJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm",
                new { templateId = FullCycle, skipped = new[] { "step" } });
            onStage.StatusCode.Should().Be(HttpStatusCode.BadRequest);
            var noTemplate = await _owner.PostAsJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm",
                new { templateId = "no-such-template" });
            noTemplate.StatusCode.Should().Be(HttpStatusCode.BadRequest);
            var noId = await _owner.PostAsJsonAsync($"/api/tasks/{epic.Id}/workflow/confirm", new { });
            noId.StatusCode.Should().Be(HttpStatusCode.BadRequest);

            Tasks.GetById(epic.Id)!.Workflow.Should().BeNull("отказ — до любой записи маршрута");
        }
        finally { await SetAutoConfirmAsync(false); }
    }

    /// <summary>OFF остаётся proposal-only: явный recommend пишет предложение и НЕ делает
    /// авто-выбора (авто-путь остаётся у фоновой точки создания).</summary>
    [Fact]
    public async Task Оф_Recommend_ОсьВыключена_ТолькоПредложение_БезМаршрута()
    {
        var epic = Epic();
        _host.Runner.Reset();
        _host.Runner.Text = """
            {"templateId":"builtin-fast-track","skipped":[],"rationale":"очевидный выбор","needsHuman":false}
            """;

        var body = await PostJsonAsync($"/api/tasks/{epic.Id}/workflow/recommend");
        body.GetProperty("proposal").GetProperty("state").GetString().Should().Be("proposed");
        body.GetProperty("confirmed").ValueKind.Should().Be(JsonValueKind.Null);
        Tasks.GetById(epic.Id)!.Workflow.Should().BeNull("под выключенной осью явный подбор маршрута не пишет");
    }
}
