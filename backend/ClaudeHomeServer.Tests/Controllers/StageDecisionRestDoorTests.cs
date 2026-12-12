using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Controllers;

// S-AP (пункт 4, A9): REST-дверь POST api/tasks/{id}/stage-decision — единственный
// HTTP-путь решения по результату этапа. Единственный писатель решения — человек:
// - не-владелец проекта → 403 feature_owner_only (FeatureOwnerGate.IsOwnerOf);
// - устаревшая версия → 409 stale_version (CAS внутри DecideStageResult);
// - returned без комментария → 400 (валидация DecideStageResult);
// - владелец, текущая версия → 200, решение записано.
// Сервисный токен отклоняется (решение принимает человек). MCP-инструмента нет — поля
// решения в tasks_update/tasks_complete не несутся (см. reflection-тест в Tasks.Tests).
//
// Мутация «убрать FeatureOwnerGate» красит НеВладелец_403; «убрать проверку версии» —
// СтараяВерсия_409; «принять пустой комментарий» — ВозвратБезКомментария_400.
[Trait("Category", "Host")]
public class StageDecisionRestDoorTests : IClassFixture<TestWebApplicationFactory>
{
    private readonly TestWebApplicationFactory _factory;
    private readonly HttpClient _client;

    public StageDecisionRestDoorTests(TestWebApplicationFactory factory)
    {
        _factory = factory;
        _client = factory.CreateAuthenticatedClient();
    }

    private TaskManager Tasks => _factory.Services.GetRequiredService<TaskManager>();
    private string OwnerId => _factory.Services.GetRequiredService<UserStore>()
        .FindByUsername(TestWebApplicationFactory.TestUsername)!.Id;

    // Эпик с маршрутом (plan, явный Approval=true) и артефакт, завершающийся ДО решения:
    // plan-задача режима task, доведённая до Done общим переходом (ApplyStageResultVersion →
    // pending при явном Approval). Штабной артефакт (RecordStaffPlan) рождается approved и
    // для проверки двери REST-решения не годится: DecideStageResult принимает только pending.
    private TaskItem PendingPlanArtifact()
    {
        var epic = Tasks.Create(null, OwnerId, new CreateTaskRequest(
            Title: "Фича " + Guid.NewGuid().ToString("N")[..8],
            Role: TaskRoles.Feature, CreatedByHuman: false));
        Tasks.ConfirmWorkflow(epic.Id, new FeatureWorkflow
        {
            TemplateId = "test-stage-door",
            Scope = "global",
            Stages =
            [
                new RouteStage { Id = "plan", Role = TaskRoles.Plan, Title = "План", Approval = true },
                new RouteStage { Id = "step", Role = TaskRoles.Step, Title = "Шаги", After = ["plan"] },
            ],
            ConfirmedVersion = 1,
            ConfirmedAt = DateTime.UtcNow,
        }, onlyIfUnconfirmed: false, source: WorkflowConfirmationSources.Human);
        var task = Tasks.Create(null, OwnerId, new CreateTaskRequest(
            Title: "План фичи", Role: TaskRoles.Plan, FeatureId: epic.Id, StageId: "plan"));
        Tasks.Update(task.Id, new UpdateTaskRequest { Status = TaskItemStatus.Done });
        return Tasks.GetById(task.Id)!;
    }

    [Fact]
    public async Task Владелец_ТекущаяВерсия_200_РешениеЗаписано()
    {
        var artifact = PendingPlanArtifact();
        var resp = await _client.PostAsJsonAsync($"/api/tasks/{artifact.Id}/stage-decision",
            new { version = 1, decision = "approved" });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        Tasks.GetById(artifact.Id)!.StageDecision!.State.Should().Be(StageDecisionStates.Approved);
        Tasks.GetById(artifact.Id)!.StageDecision!.By.Should().Be(OwnerId);
    }

    [Fact]
    public async Task НеВладелец_403()
    {
        var artifact = PendingPlanArtifact();
        var second = _factory.CreateAuthenticatedClient(
            TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);
        var resp = await second.PostAsJsonAsync($"/api/tasks/{artifact.Id}/stage-decision",
            new { version = 1, decision = "approved" });
        resp.StatusCode.Should().Be(HttpStatusCode.Forbidden);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("code").GetString().Should().Be(FeatureOwnerGate.ErrorCode);
        // Решение чужого актора не записано.
        Tasks.GetById(artifact.Id)!.StageDecision!.State.Should().Be(StageDecisionStates.Pending);
    }

    [Fact]
    public async Task СтараяВерсия_409()
    {
        var artifact = PendingPlanArtifact();
        var resp = await _client.PostAsJsonAsync($"/api/tasks/{artifact.Id}/stage-decision",
            new { version = 999, decision = "approved" });
        resp.StatusCode.Should().Be(HttpStatusCode.Conflict);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("code").GetString().Should().Be("stale_version");
        Tasks.GetById(artifact.Id)!.StageDecision!.State.Should().Be(StageDecisionStates.Pending);
    }

    [Fact]
    public async Task ВозвратБезКомментария_400()
    {
        var artifact = PendingPlanArtifact();
        var resp = await _client.PostAsJsonAsync($"/api/tasks/{artifact.Id}/stage-decision",
            new { version = 1, decision = "returned" });
        resp.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        Tasks.GetById(artifact.Id)!.StageDecision!.State.Should().Be(StageDecisionStates.Pending);
    }

    [Fact]
    public async Task ВозвратСКомментарием_200_ЗадачаВРаботе()
    {
        var artifact = PendingPlanArtifact();
        var resp = await _client.PostAsJsonAsync($"/api/tasks/{artifact.Id}/stage-decision",
            new { version = 1, decision = "returned", comment = "переделать план" });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var after = Tasks.GetById(artifact.Id)!;
        after.StageDecision!.State.Should().Be(StageDecisionStates.Returned);
        after.Status.Should().Be(TaskItemStatus.InProgress);
    }

    // === SA1: поле продолжения в ответе двери ===
    //
    // Фича БЕЗ штаба (у артефакта нет SourceSessionId и штабов по FeatureId нет):
    // continuation=none/no_staff — один ход в ключевой чат делает SA2. Поля task/outcome
    // прежние. Мутация «убрать вычисление continuation из ответа» красит оба теста.
    [Fact]
    public async Task Soglasovanie_PlanArtefaktBezShtaba_ContinuationNoneNoStaff()
    {
        var artifact = PendingPlanArtifact();
        var resp = await _client.PostAsJsonAsync($"/api/tasks/{artifact.Id}/stage-decision",
            new { version = 1, decision = "approved" });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("outcome").GetString().Should().Be("applied");
        body.GetProperty("continuation").GetString().Should().Be("none");
        body.GetProperty("continuationReason").GetString().Should().Be("no_staff");
        Tasks.GetById(artifact.Id)!.StageDecision!.State.Should().Be(StageDecisionStates.Approved);
    }

    // Возврат на доработку — продолжение не задумывалось: none без причины.
    [Fact]
    public async Task ВозвратРешения_ContinuationNone()
    {
        var artifact = PendingPlanArtifact();
        var resp = await _client.PostAsJsonAsync($"/api/tasks/{artifact.Id}/stage-decision",
            new { version = 1, decision = "returned", comment = "переделать план" });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("outcome").GetString().Should().Be("applied");
        body.GetProperty("continuation").GetString().Should().Be("none");
        body.GetProperty("continuationReason").ValueKind
            .Should().Be(JsonValueKind.Null, "у none без plan-контекста причины нет");
    }

    // === SA2: фича без штаба — один ход в ключевой чат после согласования плана vN ===
    //
    // Фикстура NoStaffFeatureAsync: у эпика есть чат-источник (личный чат БЕЗ TeamImplement —
    // штаба у фичи нет, FindStaffSessionForTask == null), маршрут с plan-этапом (Approval=true)
    // и plan-задача, доведённая до Done (решение pending). Проект не участвует: чат и эпик
    // оба вне проектов — сверка «тот же проект либо оба вне проектов» (образец
    // FeatureWorkflowReportService) при этой фикстуре удовлетворена.
    //
    // Мутации: «убрать ветку без штаба» (stab == null → прежний none/no_staff) красит
    // РовноОдинХод; «отправлять ход без проверки результата AppendStoredOnceAsync» —
    // ДваОдновременныхЗапроса (ходов ≥2).
    // R-SA2 (доработка): «already по одной отметке» (Duplicate-ветка без сверки факта
    // отправки) красит SboyOtpravkiHoda; «снять ожидание гейта» (повтор отвечает сразу) —
    // PovtorVHodeOtpravki.

    private SessionManager Sessions => _factory.Services.GetRequiredService<SessionManager>();

    private async Task<(string EpicId, string PlanId, string ChatId)> NoStaffFeatureAsync()
    {
        var chatId = (await Sessions.CreateChatAsync(OwnerId, ClaudeMode.AcceptEdits, name: "ключевой")).Id;
        var epic = Tasks.Create(null, OwnerId, new CreateTaskRequest(
            Title: "Фича " + Guid.NewGuid().ToString("N")[..8],
            Role: TaskRoles.Feature, SourceSessionId: chatId, CreatedByHuman: false));
        Tasks.ConfirmWorkflow(epic.Id, new FeatureWorkflow
        {
            TemplateId = "test-stage-no-staff",
            Scope = "global",
            Stages =
            [
                new RouteStage { Id = "plan", Role = TaskRoles.Plan, Title = "План", Approval = true },
                new RouteStage { Id = "step", Role = TaskRoles.Step, Title = "Шаги", After = ["plan"] },
            ],
            ConfirmedVersion = 1,
            ConfirmedAt = DateTime.UtcNow,
        }, onlyIfUnconfirmed: false, source: WorkflowConfirmationSources.Human);
        var plan = Tasks.Create(null, OwnerId, new CreateTaskRequest(
            Title: "План фичи", Role: TaskRoles.Plan, FeatureId: epic.Id, StageId: "plan"));
        Tasks.Update(plan.Id, new UpdateTaskRequest { Status = TaskItemStatus.Done });
        return (epic.Id, plan.Id, chatId);
    }

    // Отметки продолжения в истории ключевого чата — структурный счёт (DelegationTaskId
    // == plan-задача): у хода SendOrEnqueue его нет, у отметки — есть.
    private async Task<int> MarkerCountAsync(string chatId, string planId) =>
        (await Sessions.GetHistoryAsync(chatId)).Count(m =>
            m is StoredUserMessage u && u.DelegationTaskId == planId);

    // Счётчик ходов продолжения в чат (адаптер стаба): текст хода содержит «раздавай шаги».
    private int ContinuationTurnCount(string chatId) =>
        _factory.LlmAdapters.Adapters[chatId].SentMessages.Count(m => m.Contains("раздавай шаги по плану"));

    [Fact]
    public async Task Soglasovanie_PlanBezShtaba_RovnoOdinHodVKluchevoyChat()
    {
        var (_, planId, chatId) = await NoStaffFeatureAsync();
        var resp = await _client.PostAsJsonAsync($"/api/tasks/{planId}/stage-decision",
            new { version = 1, decision = "approved" });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("outcome").GetString().Should().Be("applied");
        body.GetProperty("continuation").GetString().Should().Be("started");
        body.GetProperty("continuationReason").ValueKind
            .Should().Be(JsonValueKind.Null, "у started причины нет");
        // Ровно один ход в ключевой чат, текст — по контракту SA2.
        ContinuationTurnCount(chatId).Should().Be(1, "в ключевой чат уходит ровно один ход");
        _factory.LlmAdapters.Adapters[chatId].SentMessages
            .Should().Contain(m => m.Contains("План «План фичи» версии 1 согласован владельцем"));
        // В истории — ровно одна отметка на эту plan-задачу.
        (await MarkerCountAsync(chatId, planId)).Should().Be(1);

        // Повторный клик: решение записано (unchanged), ход НЕ повторяется.
        var repeat = await _client.PostAsJsonAsync($"/api/tasks/{planId}/stage-decision",
            new { version = 1, decision = "approved" });
        repeat.StatusCode.Should().Be(HttpStatusCode.OK);
        var repeatBody = await repeat.Content.ReadFromJsonAsync<JsonElement>();
        repeatBody.GetProperty("continuation").GetString().Should().Be("already");
        ContinuationTurnCount(chatId).Should().Be(1, "повтор клика не даёт второго хода");
    }

    [Fact]
    public async Task DvaOdnomennomennyhZaprosaITretiyPovtor_HodOdinOstalnyeAlready()
    {
        var (_, planId, chatId) = await NoStaffFeatureAsync();
        // Два одновременных запроса одной версии + третий повторный после их конца.
        var first = _client.PostAsJsonAsync($"/api/tasks/{planId}/stage-decision",
            new { version = 1, decision = "approved" });
        var second = _client.PostAsJsonAsync($"/api/tasks/{planId}/stage-decision",
            new { version = 1, decision = "approved" });
        var pair = await Task.WhenAll(first, second);
        var third = await _client.PostAsJsonAsync($"/api/tasks/{planId}/stage-decision",
            new { version = 1, decision = "approved" });

        var continuations = new List<string>();
        foreach (var r in pair.Concat([third]))
        {
            r.StatusCode.Should().Be(HttpStatusCode.OK, "сбой продолжения — не 500");
            var b = await r.Content.ReadFromJsonAsync<JsonElement>();
            continuations.Add(b.GetProperty("continuation").GetString()!);
        }
        continuations.Should().Contain("started");
        continuations.Count(c => c == "started").Should().Be(1,
            "ровно один победитель дедупа — ход уходит один раз");
        continuations.Count(c => c == "already").Should().Be(2,
            "проигравшие гонки и повтор получают already");
        (await MarkerCountAsync(chatId, planId)).Should().Be(1);
        ContinuationTurnCount(chatId).Should().Be(1, "два одновременных запроса — один ход");
    }

    [Fact]
    public async Task KluchevoyChatUdalen_ContinuationNoneNoChat_ReshenieSohraneno()
    {
        var (_, planId, chatId) = await NoStaffFeatureAsync();
        await Sessions.DeleteAsync(chatId);
        var resp = await _client.PostAsJsonAsync($"/api/tasks/{planId}/stage-decision",
            new { version = 1, decision = "approved" });
        resp.StatusCode.Should().Be(HttpStatusCode.OK, "решение записано — 500 нет");
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("continuation").GetString().Should().Be("none");
        body.GetProperty("continuationReason").GetString().Should().Be("no_chat");
        Tasks.GetById(planId)!.StageDecision!.State.Should().Be(StageDecisionStates.Approved);
    }

    // === SA2-доработка (доступ к ключевому чату): чужой чат-источник ===
    //
    // Сценарий ревью R-SA2: фича принадлежит пользователю B (эпик и чат-источник — B), а
    // «Согласовать» нажимает A — владелец проекта (право двери FeatureOwnerGate закрывается
    // через ProjectRight.Write: A — владелец проекта из фикстуры), но НЕ владелец фичи и не
    // видитель чата B. Ход в чат B не должен состояться: ответ тот же, что у отсутствующего
    // (none/no_chat, как KluchevoyChatUdalen_*), отметки и хода в чате B нет; решение A
    // записано (оно его). Разрешённый чат (вызывающий = владелец чата — ровно один ход)
    // проверяет Soglasovanie_PlanBezShtaba_RovnoOdinHodVKluchevoyChat.
    //
    // Фикстура: проект — у вызывающего A (только для права двери); эпик, чат и plan-задача —
    // у B (валидатор TaskManager требует: владелец plan-задачи == владелец эпика). Эпик и чат
    // вне проекта — сверка «тот же проект» удовлетворена (оба вне), единственная преграда для
    // видимости — владение/видимость чата.
    //
    // Мутация «вернуть сверку арендатора» (GetOwned(sourceId, epic.OwnerId)) красит этот
    // тест: старая сверка нашла бы чат B (владелец == владелец эпика) и записала в него
    // отметку с ходом (отправитель — A); новая проверка (GetOwnedVisible для вызывающего)
    // чат B отклоняет.
    [Fact]
    public async Task ChuzhoyKluchevoyChat_NeotlichimOtOtotsutstviya_BezOtmetkiIHoda()
    {
        var secondId = _factory.Services.GetRequiredService<UserStore>()
            .FindByUsername(TestWebApplicationFactory.SecondUsername)!.Id;
        // Проект вызывающего A: право двери IsOwnerOf резолвится через Write (A — владелец).
        var dir = Path.Combine(_factory.TempDir, "chuzhoy_chat_" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(dir);
        var projectId = _factory.Services.GetRequiredService<ProjectManager>()
            .Create("chuzhoy-" + Guid.NewGuid().ToString("N")[..6], dir,
                OwnerId, TestWebApplicationFactory.TestUsername).Id;

        var chatId = (await Sessions.CreateChatAsync(secondId, ClaudeMode.AcceptEdits,
            name: "чат-владельца-фичи")).Id;
        var epic = Tasks.Create(null, secondId, new CreateTaskRequest(
            Title: "Фича " + Guid.NewGuid().ToString("N")[..8],
            Role: TaskRoles.Feature, SourceSessionId: chatId, CreatedByHuman: false));
        Tasks.ConfirmWorkflow(epic.Id, new FeatureWorkflow
        {
            TemplateId = "test-stage-no-staff",
            Scope = "global",
            Stages =
            [
                new RouteStage { Id = "plan", Role = TaskRoles.Plan, Title = "План", Approval = true },
                new RouteStage { Id = "step", Role = TaskRoles.Step, Title = "Шаги", After = ["plan"] },
            ],
            ConfirmedVersion = 1,
            ConfirmedAt = DateTime.UtcNow,
        }, onlyIfUnconfirmed: false, source: WorkflowConfirmationSources.Human);
        // Plan-задача — у владельца эпика (валидатор TaskManager: epic.OwnerId == ownerId),
        // но не у вызывающего: право двери A берётся из проекта.
        var plan = Tasks.Create(projectId, secondId, new CreateTaskRequest(
            Title: "План фичи", Role: TaskRoles.Plan, FeatureId: epic.Id, StageId: "plan"));
        Tasks.Update(plan.Id, new UpdateTaskRequest { Status = TaskItemStatus.Done });

        var resp = await _client.PostAsJsonAsync($"/api/tasks/{plan.Id}/stage-decision",
            new { version = 1, decision = "approved" });
        resp.StatusCode.Should().Be(HttpStatusCode.OK, "решение записано — 500 нет");
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("outcome").GetString().Should().Be("applied");
        body.GetProperty("continuation").GetString().Should().Be("none");
        body.GetProperty("continuationReason").GetString().Should().Be("no_chat",
            "чужой чат неотличим от «чата нет»");
        // В чате B — ни отметки, ни хода.
        (await MarkerCountAsync(chatId, plan.Id)).Should().Be(0,
            "отметка в чужом чате не записывается");
        ContinuationTurnCount(chatId).Should().Be(0, "ход в чужой чат не уходит");
        Tasks.GetById(plan.Id)!.StageDecision!.State.Should().Be(StageDecisionStates.Approved,
            "решение вызывающего записано");
    }

    [Fact]
    public async Task SboyOtpravkiHoda_RefusedFailed_ReshenieIOtmetkaOstalis()
    {
        var (_, planId, chatId) = await NoStaffFeatureAsync();
        // Сбой доставки хода: стаб адаптера бросает (прецедент ClearHold_*-тестов).
        _factory.LlmAdapters.Adapters[chatId].FailOnSend = true;
        var resp = await _client.PostAsJsonAsync($"/api/tasks/{planId}/stage-decision",
            new { version = 1, decision = "approved" });
        resp.StatusCode.Should().Be(HttpStatusCode.OK, "решение записано — 500 нет");
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("continuation").GetString().Should().Be("refused");
        body.GetProperty("continuationReason").GetString().Should().Be("failed");
        Tasks.GetById(planId)!.StageDecision!.State.Should().Be(StageDecisionStates.Approved);
        // Отметка записана и НЕ снимается (исключение недоставку не доказывает — снятие дало
        // бы второй ход). Повтор (R-SA2): уже не получает — отправка не подтверждена,
        // ответ тот же refused/failed, ходов по-прежнему 0, решение сохранено.
        // Мутация «already по одной отметке» (убрать сверку факта отправки в Duplicate-ветке)
        // красит этот тест.
        (await MarkerCountAsync(chatId, planId)).Should().Be(1);
        var repeat = await _client.PostAsJsonAsync($"/api/tasks/{planId}/stage-decision",
            new { version = 1, decision = "approved" });
        repeat.StatusCode.Should().Be(HttpStatusCode.OK, "решение записано — 500 нет");
        var repeatBody = await repeat.Content.ReadFromJsonAsync<JsonElement>();
        repeatBody.GetProperty("continuation").GetString().Should().Be("refused");
        repeatBody.GetProperty("continuationReason").GetString().Should().Be("failed");
        ContinuationTurnCount(chatId).Should().Be(0, "после сбоя повторного хода нет");
        Tasks.GetById(planId)!.StageDecision!.State.Should().Be(StageDecisionStates.Approved,
            "повтор не снимает записанное решение");
    }

    // R-SA2 (c2, конкурентный путь): повтор, когда ПЕРВАЯ отправка ещё идёт, не получает
    // ответ по одной отметке — ждёт конца отправки и отвечает по факту. Гейт
    // ContinuePlanApprovedNoStaffAsync держит повтор до конца первой отправки; мутация
    // «снять ожидание (ответ по Duplicate сразу)» красит этот тест.
    [Fact]
    public async Task PovtorVHodeOtpravki_NeAlreadyPoOdnoyOtmetke_HodOdin()
    {
        var (_, planId, chatId) = await NoStaffFeatureAsync();
        var adapter = _factory.LlmAdapters.Adapters[chatId];
        // Отправка «висит» до release теста: доставка дошла до адаптера (FirstMessageTcs
        // разбужен), ход при этом НЕ записан — отправка идёт.
        adapter.FirstMessageTcs = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        adapter.SendGate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        var first = _client.PostAsJsonAsync($"/api/tasks/{planId}/stage-decision",
            new { version = 1, decision = "approved" });
        // Ждём сигнал доставки, не время: сторожевой таймаут — падение с сообщением, не висение.
        var delivered = await Task.WhenAny(adapter.FirstMessageTcs.Task, Task.Delay(15_000));
        delivered.Should().Be(adapter.FirstMessageTcs.Task, "первый запрос должен дойти до отправки");

        // Повтор при идущей первой отправке: НЕ отвечает сразу — уже по отметке не даёт.
        var second = _client.PostAsJsonAsync($"/api/tasks/{planId}/stage-decision",
            new { version = 1, decision = "approved" });
        var answered = await Task.WhenAny(second, Task.Delay(1_500));
        answered.Should().NotBeSameAs(second,
            "пока первая отправка идёт, повтор не получает ответ по одной отметке");

        adapter.SendGate.TrySetResult();
        var firstBody = await (await first).Content.ReadFromJsonAsync<JsonElement>();
        var secondBody = await (await second).Content.ReadFromJsonAsync<JsonElement>();
        firstBody.GetProperty("continuation").GetString().Should().Be("started");
        secondBody.GetProperty("continuation").GetString().Should().Be("already",
            "already — только по состоявшейся отправке");
        (await MarkerCountAsync(chatId, planId)).Should().Be(1);
        ContinuationTurnCount(chatId).Should().Be(1, "на версию — один ход");
    }
}