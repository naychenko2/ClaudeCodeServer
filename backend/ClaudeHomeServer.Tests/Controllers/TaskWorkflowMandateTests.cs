using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Controllers;

// M3 (разрез 6fa30f10 §2): тонкие REST-ручки над ядром M2 — выдача/отзыв мандата, одобрение
// и отклонение заявки, откат, аддитивные поля GET. Логики правил в контроллере нет: тесты
// проверяют маппинг кодов M2 в HTTP, порядок проверок (404 → 403 svc → тело/состояние) и
// вешание task_changed по эпику.
//
// Инвариант: сервисный токен не пишет маршрут/мандат через REST — 403 на всех пяти новых
// ручках. Гонка approve vs confirm человека: подтверждение, вставшее в зазор между проверкой
// и записью одобрения (шов M2 внутри замка, до CAS), даёт 409 route_changed, а не запись.
// Мутация «снять svc на approve» краснит ровно ServiceToken_403_NaPatiNovyhRuchkah;
// мутация «не передавать ExpectedFingerprint» (TaskManager.ApproveRequest) краснит
// Approve_Vladelzec_PrimenyaetZayavku.
[Trait("Category", "Host")]
public class TaskWorkflowMandateTests : IClassFixture<TaskWorkflowMandateTests.Host>
{
    private const string FullCycle = "builtin-full-cycle";
    private const string FastTrack = "builtin-fast-track";

    // Хост с тестовым вещателем: «успешная запись вещает task_changed по эпику» — проверяемое
    // свойство каждой пишущей ручки (контракт «События», разрез §2).
    public sealed class Host : TestWebApplicationFactory
    {
        internal readonly TestSessionBroadcaster Bc = new();

        public Host()
        {
            ExtraServices = s => s.AddSingleton<ISessionBroadcaster>(Bc);
        }
    }

    private readonly Host _host;
    private readonly HttpClient _owner;
    private readonly HttpClient _stranger;

    public TaskWorkflowMandateTests(Host host)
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

    // Setup — через TaskManager: фоновый подбор при создании здесь не нужен (предмет M-шагов
    // confirm/recommend, не этого).
    private TaskItem Epic(string title = "фича") =>
        Tasks.Create(null, OwnerId, new CreateTaskRequest(title, Role: TaskRoles.Feature));

    private string Base(string epicId) => $"/api/tasks/{epicId}/workflow";

    private async Task ConfirmAsync(string epicId, string templateId, string[]? skipped = null)
    {
        var resp = await _owner.PostAsJsonAsync($"{Base(epicId)}/confirm",
            new { templateId, skipped = skipped ?? Array.Empty<string>() });
        resp.StatusCode.Should().Be(HttpStatusCode.OK, await resp.Content.ReadAsStringAsync());
    }

    private async Task<JsonElement> GetWorkflowAsync(string epicId) =>
        JsonSerializer.Deserialize<JsonElement>(
            await (await _owner.GetAsync(Base(epicId))).Content.ReadAsStringAsync());

    private string Fp(string epicId) =>
        WorkflowChangeRules.Fingerprint(Tasks.GetById(epicId)!.Workflow!);

    // Цель строится тем же билдером, что и confirm (Г1): тест не изобретает второй путь.
    private FeatureWorkflow BuildTarget(string epicId, string templateId, string[] skipped)
    {
        var built = WorkflowRouteBuilder.Build(Templates, Tasks.GetById(epicId)!, templateId,
            [.. skipped], null);
        built.Should().NotBeOfType<WorkflowRouteBuilder.Result.Fail>("фикстура корректна");
        var done = (WorkflowRouteBuilder.Result.Done)built;
        return new FeatureWorkflow
        {
            TemplateId = done.Entry.Template.Id,
            Scope = done.Entry.Scope == WorkflowTemplateScope.Project ? "project" : "global",
            Stages = done.Stages,
            Skipped = done.Skipped,
            Gates = done.AppliedGates,
            ConfirmedVersion = done.Entry.Template.Version,
            ConfirmedAt = DateTime.UtcNow,
        };
    }

    /// <summary>Заявка агента — через сервис (REST-двери подачи нет, она у MCP, шаг M4):
    /// BaseFingerprint — отпечаток маршрута на момент подачи, как ставит его вызывающий слой.
    /// Fingerprint цели — тоже обязательная часть заявки (TasksToolset ставит её всегда):
    /// финал M3 (вердикт 2408ee6c §1) сверяет его с целью при одобрении.</summary>
    private string SubmitRequest(string epicId, string templateId, string[] skipped)
    {
        var request = new FeatureWorkflowChangeRequest
        {
            TemplateId = templateId,
            Scope = "global",
            Skipped = [.. skipped],
            Reason = "прошу сменить маршрут",
            BaseFingerprint = Fp(epicId),
            Fingerprint = WorkflowChangeRules.Fingerprint(BuildTarget(epicId, templateId, skipped)),
        };
        Tasks.SubmitWorkflowChangeRequest(epicId, request).Applied.Should().BeTrue();
        return request.Id;
    }

    /// Клон шаблона под уникальным id: поднимать версию встроенного нельзя — хост общий
    /// для всех тестов класса (образец — OwnTemplate в TaskWorkflowControllerTests).
    private string CloneOf(string sourceId, string name)
    {
        var t = Templates.Get(sourceId, WorkflowTemplateScope.Global)!;
        t.Id = "m3-" + Guid.NewGuid().ToString("N")[..8];
        t.BuiltInKey = null;
        t.Name = name;
        return Templates.Save(t, WorkflowTemplateScope.Global).Id;
    }

    // ─── выдача мандата ────────────────────────────────────────────────────────────────

    [Fact]
    public async Task Mandate_Vladelzec_PishetMandatSRazreshyonnymiPropuskami()
    {
        var epic = Epic();
        await ConfirmAsync(epic.Id, FullCycle);
        var fp = Fp(epic.Id);
        var targetId = CloneOf(FullCycle, "m3-цель");

        _host.Bc.Clear();
        var resp = await _owner.PostAsJsonAsync($"{Base(epic.Id)}/mandate", new
        {
            templateId = targetId,
            skipped = new[] { TaskRoles.Qa },
            expiresInHours = 48,
            reason = "агент сменит маршрут",
        });
        resp.StatusCode.Should().Be(HttpStatusCode.OK, await resp.Content.ReadAsStringAsync());
        var mandate = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync())
            .GetProperty("mandate");
        mandate.GetProperty("state").GetString().Should().Be(FeatureWorkflowMandateStates.Active);
        mandate.GetProperty("issuedByUserId").GetString().Should().Be(OwnerId, "выдаёт человек, его sub из JWT");
        mandate.GetProperty("baseFingerprint").GetString().Should().Be(fp, "мандат привязан к текущему маршруту");
        mandate.GetProperty("targetTemplateId").GetString().Should().Be(targetId);
        mandate.GetProperty("targetScope").GetString().Should().Be("global");
        // skipped[] — что человек РАЗРЕШАЕТ снять агенту (AllowedSkips).
        mandate.GetProperty("allowedSkips").EnumerateArray().Select(s => s.GetString())
            .Should().Equal(TaskRoles.Qa);
        mandate.GetProperty("reason").GetString().Should().Be("агент сменит маршрут");
        var issued = DateTimeOffset.Parse(mandate.GetProperty("issuedAt").GetString()!, null, System.Globalization.DateTimeStyles.RoundtripKind);
        var expires = DateTimeOffset.Parse(mandate.GetProperty("expiresAt").GetString()!, null, System.Globalization.DateTimeStyles.RoundtripKind);
        (expires - issued).TotalHours.Should().BeApproximately(48, 0.02);

        // Событие: успешная запись вещает task_changed по эпику (как confirm).
        _host.Bc.Owner.Select(m => m.Message).Should().ContainSingle(m => m is TaskChangedMessage);

        // Без templateId — тот же шаблон (TargetTemplateId=null), пропуски по-прежнему разрешены.
        var same = await _owner.PostAsJsonAsync($"{Base(epic.Id)}/mandate",
            new { skipped = new[] { TaskRoles.Qa } });
        same.StatusCode.Should().Be(HttpStatusCode.OK);
        Tasks.GetById(epic.Id)!.WorkflowMandate!.TargetTemplateId.Should().BeNull();
        Tasks.GetById(epic.Id)!.WorkflowMandate!.State.Should().Be(FeatureWorkflowMandateStates.Active);
    }

    [Fact]
    public async Task Mandate_NepodtverzhdyonnyjMarshrut_409_RouteNotConfirmed()
    {
        var epic = Epic();
        var resp = await _owner.PostAsJsonAsync($"{Base(epic.Id)}/mandate", new { templateId = FullCycle });
        resp.StatusCode.Should().Be(HttpStatusCode.Conflict);
        JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync())
            .GetProperty("error").GetString().Should().Be(WorkflowChangeCodes.RouteNotConfirmed);
        Tasks.GetById(epic.Id)!.WorkflowMandate.Should().BeNull("отказ ничего не записал");
    }

    [Fact]
    public async Task Mandate_ZakrytayaFicha_409_FeatureClosed()
    {
        var epic = Epic();
        await ConfirmAsync(epic.Id, FullCycle);
        // Закрытие эпика идёт через Update (там же гашение мандата/заявки, M2); здесь ставится
        // прямо признак — ручка видит эпик в состоянии Done.
        Tasks.GetById(epic.Id)!.Status = TaskItemStatus.Done;

        var resp = await _owner.PostAsJsonAsync($"{Base(epic.Id)}/mandate", new { templateId = FullCycle });
        resp.StatusCode.Should().Be(HttpStatusCode.Conflict);
        JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync())
            .GetProperty("error").GetString().Should().Be(WorkflowChangeCodes.FeatureClosed);
        Tasks.GetById(epic.Id)!.WorkflowMandate.Should().BeNull();
    }

    [Fact]
    public async Task Mandate_TselBezFinala_400_RulesDenied()
    {
        var epic = Epic();
        await ConfirmAsync(epic.Id, FullCycle); // в текущем маршруте есть final и merge
        // Целевой шаблон без final: правило §4 — финал, который был, обязан остаться.
        var tpl = Templates.Get(FastTrack, WorkflowTemplateScope.Global)!;
        tpl.Id = "m3nf-" + Guid.NewGuid().ToString("N")[..8];
        tpl.BuiltInKey = null;
        tpl.Name = "m3 без финала";
        tpl.Stages = [.. tpl.Stages.Where(s => s.Role != TaskRoles.Final)];
        var noFinal = Templates.Save(tpl, WorkflowTemplateScope.Global).Id;

        var resp = await _owner.PostAsJsonAsync($"{Base(epic.Id)}/mandate", new { templateId = noFinal });
        resp.StatusCode.Should().Be(HttpStatusCode.BadRequest, "нарушение правил цели — 400, не 500");
        var body = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync());
        body.GetProperty("error").GetString().Should().Be(WorkflowChangeCodes.RulesDenied);
        Tasks.GetById(epic.Id)!.WorkflowMandate.Should().BeNull("отказ по правилам ничего не записал");
    }

    [Fact]
    public async Task Mandate_TelnieGranicy_SrokaIPrichiny()
    {
        var epic = Epic();
        await ConfirmAsync(epic.Id, FullCycle);
        var url = $"{Base(epic.Id)}/mandate";

        (await _owner.PostAsJsonAsync(url, new { expiresInHours = 0 })).StatusCode
            .Should().Be(HttpStatusCode.BadRequest, "срок 0 часов");
        (await _owner.PostAsJsonAsync(url, new { expiresInHours = 169 })).StatusCode
            .Should().Be(HttpStatusCode.BadRequest, "срок новее 168 часов");
        (await _owner.PostAsJsonAsync(url, new { reason = new string('x', 201) })).StatusCode
            .Should().Be(HttpStatusCode.BadRequest, "reason длиннее 200 символов");

        // Границы диапазона — валидны, reason ровно 200 — валиден; срок по умолчанию 24 ч.
        var ok = await _owner.PostAsJsonAsync(url, new { reason = new string('y', 200) });
        ok.StatusCode.Should().Be(HttpStatusCode.OK, await ok.Content.ReadAsStringAsync());
        var mandate = JsonSerializer.Deserialize<JsonElement>(await ok.Content.ReadAsStringAsync())
            .GetProperty("mandate");
        var issued = DateTimeOffset.Parse(mandate.GetProperty("issuedAt").GetString()!, null, System.Globalization.DateTimeStyles.RoundtripKind);
        var expires = DateTimeOffset.Parse(mandate.GetProperty("expiresAt").GetString()!, null, System.Globalization.DateTimeStyles.RoundtripKind);
        (expires - issued).TotalHours.Should().BeApproximately(24, 0.02, "expiresInHours по умолчанию — 24");
    }

    // ─── отзыв мандата ─────────────────────────────────────────────────────────────────

    [Fact]
    public async Task RevokeMandate_OtzivMayaMandatOtvechaetMandatNull()
    {
        var epic = Epic();
        await ConfirmAsync(epic.Id, FullCycle);
        await _owner.PostAsJsonAsync($"{Base(epic.Id)}/mandate", new { templateId = FullCycle });

        var resp = await _owner.DeleteAsync($"{Base(epic.Id)}/mandate");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync())
            .GetProperty("mandate").ValueKind.Should().Be(JsonValueKind.Null);
        Tasks.GetById(epic.Id)!.WorkflowMandate!.State.Should().Be(FeatureWorkflowMandateStates.Revoked);

        // Повторный отзыв идемпотентен: тот же 200 с mandate=null.
        var again = await _owner.DeleteAsync($"{Base(epic.Id)}/mandate");
        again.StatusCode.Should().Be(HttpStatusCode.OK);
        Tasks.GetById(epic.Id)!.WorkflowMandate!.State.Should().Be(FeatureWorkflowMandateStates.Revoked);
    }

    // ─── одобрение заявки ──────────────────────────────────────────────────────────────

    [Fact]
    public async Task Approve_Vladelzec_PrimenyaetZayavku_JurnalSRid_SoursHuman()
    {
        var epic = Epic();
        await ConfirmAsync(epic.Id, FullCycle);
        var rid = SubmitRequest(epic.Id, FastTrack, []);

        _host.Bc.Clear();
        var resp = await _owner.PostAsync($"{Base(epic.Id)}/requests/{rid}/approve", null);
        resp.StatusCode.Should().Be(HttpStatusCode.OK, await resp.Content.ReadAsStringAsync());
        JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync())
            .GetProperty("workflow").GetProperty("templateId").GetString().Should().Be(FastTrack);

        // Применяется как решение ЧЕЛОВЕКА: source human, в журнале RequestId.
        var after = Tasks.GetById(epic.Id)!;
        after.Workflow!.ConfirmationSource.Should().Be(WorkflowConfirmationSources.Human);
        after.Workflow.ConfirmedByUser.Should().BeTrue();
        after.Workflow.AutoConfirmed.Should().BeFalse();
        after.WorkflowHistory.Should().ContainSingle();
        var entry = after.WorkflowHistory![0];
        entry.Source.Should().Be(WorkflowConfirmationSources.Human);
        entry.RequestId.Should().Be(rid);
        entry.Previous.TemplateId.Should().Be(FullCycle, "журнал хранит КОПИЮ прежнего маршрута");
        entry.Kind.Should().Be(FeatureWorkflowChangeKinds.Change);
        after.WorkflowChangeRequest!.State.Should().Be(FeatureWorkflowChangeRequestStates.Approved);

        _host.Bc.Owner.Select(m => m.Message).Should().ContainSingle(m => m is TaskChangedMessage);
    }

    [Fact]
    public async Task Approve_ZayavkaNePending_409()
    {
        var epic = Epic();
        await ConfirmAsync(epic.Id, FullCycle);
        var rid = SubmitRequest(epic.Id, FastTrack, []);

        (await _owner.PostAsync($"{Base(epic.Id)}/requests/{rid}/approve", null)).StatusCode
            .Should().Be(HttpStatusCode.OK);
        // Повторное одобрение и несуществующая заявка — 409 not_pending, маршрут не двигается.
        var fp = Fp(epic.Id);
        var repeat = await _owner.PostAsync($"{Base(epic.Id)}/requests/{rid}/approve", null);
        repeat.StatusCode.Should().Be(HttpStatusCode.Conflict);
        var missing = await _owner.PostAsync($"{Base(epic.Id)}/requests/{Guid.NewGuid():N}/approve", null);
        missing.StatusCode.Should().Be(HttpStatusCode.Conflict);
        JsonSerializer.Deserialize<JsonElement>(await missing.Content.ReadAsStringAsync())
            .GetProperty("error").GetString().Should().Be(WorkflowChangeCodes.NotPending);
        Fp(epic.Id).Should().Be(fp);
    }

    // Гонка approve vs confirm человека (критерий c2): человеческое подтверждение встаёт в
    // зазор между проверкой заявки и записью одобрения — шов M2 внутри замка, до CAS. Проигравший
    // (одобрение) получает 409 route_changed; запись делает человек, отпечаток после отказа тот же.
    // Мутация «не передавать ExpectedFingerprint» (ApproveRequest) ломает CAS-сверку: успешный
    // Approve_..._PrimenyaetZayavku краснеет (200 вместо 409... иначе — отказ там, где ожидание).
    [Fact]
    public async Task Approve_AfterHumanReconfirm_409()
    {
        var epic = Epic();
        await ConfirmAsync(epic.Id, FullCycle);
        var rid = SubmitRequest(epic.Id, FastTrack, []);
        var fpBefore = Fp(epic.Id);

        var humanRoute = BuildTarget(epic.Id, FullCycle, [TaskRoles.Qa]);
        Tasks.ConfirmWorkflowInterleaveHook = () =>
        {
            // Внутренний confirm того же потока: замок вложенный — вызов проходит, человек
            // переподтверждает маршрут (qa снят), зазор закрыт до CAS одобрения.
            Tasks.ConfirmWorkflowInterleaveHook = null;
            Tasks.ConfirmWorkflow(epic.Id, humanRoute, source: WorkflowConfirmationSources.Human)
                .Should().NotBeNull();
        };
        try
        {
            var resp = await _owner.PostAsync($"{Base(epic.Id)}/requests/{rid}/approve", null);
            resp.StatusCode.Should().Be(HttpStatusCode.Conflict);
            JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync())
                .GetProperty("error").GetString().Should().Be(WorkflowChangeCodes.RouteChanged,
                    "маршрут сменился с момента подачи заявки — CAS под замком отклонил одобрение");
        }
        finally
        {
            Tasks.ConfirmWorkflowInterleaveHook = null;
        }

        // Победил человеческий confirm: маршрут — его, отпечаток — его, отказ одобрения ничего
        // не записал (журнал — ровно одна человеческая запись), заявка вытеснена подтверждением.
        var after = Tasks.GetById(epic.Id)!;
        after.Workflow!.Skipped.Should().Equal(TaskRoles.Qa);
        WorkflowChangeRules.Fingerprint(after.Workflow).Should()
            .Be(WorkflowChangeRules.Fingerprint(humanRoute), "отказавшее одобрение маршрут не двигает");
        Fp(epic.Id).Should().NotBe(fpBefore);
        after.WorkflowHistory.Should().ContainSingle(e => e.Source == WorkflowConfirmationSources.Human);
        after.WorkflowChangeRequest!.State.Should().Be(FeatureWorkflowChangeRequestStates.Superseded);
    }

    // ─── отклонение заявки ─────────────────────────────────────────────────────────────

    [Fact]
    public async Task Reject_Vladelzec_TranslitVRejected()
    {
        var epic = Epic();
        await ConfirmAsync(epic.Id, FullCycle);
        var rid = SubmitRequest(epic.Id, FastTrack, []);

        var resp = await _owner.PostAsJsonAsync($"{Base(epic.Id)}/requests/{rid}/reject",
            new { reason = "сейчас не нужно" });
        resp.StatusCode.Should().Be(HttpStatusCode.OK, await resp.Content.ReadAsStringAsync());
        JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync())
            .GetProperty("request").GetProperty("state").GetString()
            .Should().Be(FeatureWorkflowChangeRequestStates.Rejected);
        Tasks.GetById(epic.Id)!.WorkflowChangeRequest!.State
            .Should().Be(FeatureWorkflowChangeRequestStates.Rejected);

        // Чужая заявка (не тот id) — 409 not_pending: отклонить нечего.
        var wrong = await _owner.PostAsJsonAsync($"{Base(epic.Id)}/requests/{Guid.NewGuid():N}/reject",
            new { reason = "не та заявка" });
        wrong.StatusCode.Should().Be(HttpStatusCode.Conflict);
        JsonSerializer.Deserialize<JsonElement>(await wrong.Content.ReadAsStringAsync())
            .GetProperty("error").GetString().Should().Be(WorkflowChangeCodes.NotPending);
    }

    // R-M3 (Major contract): повторный отказ — 409 not_pending, без записи и без task_changed.
    // Сценарии: двойной клик/retry и заявка, погашенная закрытием фичи (закрытие гасит
    // pending → rejected, TaskManager.ExtinguishRouteChangeMechanismLocked). Вердикт строится
    // по результату сервиса под его замком, поэтому конкурентная подача новой заявки между
    // отклонением и ответом 409 при фактически применённом отказе не даёт. Мутация «вернуть
    // чтение состояния после вызова без замка» (прежняя логика) краснит этот тест.
    [Fact]
    public async Task Reject_PovtorniyOtkaz_409NotPendingINichegoNeVeshhaet()
    {
        var epic = Epic();
        await ConfirmAsync(epic.Id, FullCycle);
        var rid = SubmitRequest(epic.Id, FastTrack, []);

        (await _owner.PostAsJsonAsync($"{Base(epic.Id)}/requests/{rid}/reject",
            new { reason = "первый отказ" })).StatusCode.Should().Be(HttpStatusCode.OK);

        // Двойной клик/retry: повторный отказ — 409, состояние и вещатель не двигаются.
        _host.Bc.Clear();
        var repeat = await _owner.PostAsJsonAsync($"{Base(epic.Id)}/requests/{rid}/reject",
            new { reason = "повтор" });
        repeat.StatusCode.Should().Be(HttpStatusCode.Conflict, await repeat.Content.ReadAsStringAsync());
        JsonSerializer.Deserialize<JsonElement>(await repeat.Content.ReadAsStringAsync())
            .GetProperty("error").GetString().Should().Be(WorkflowChangeCodes.NotPending);
        _host.Bc.Owner.Should().BeEmpty("отказ не записывает и не вещает task_changed");
        Tasks.GetById(epic.Id)!.WorkflowChangeRequest!.State
            .Should().Be(FeatureWorkflowChangeRequestStates.Rejected);

        // Заявка, погашенная закрытием фичи: отдельная pending-заявка, эпик проведён в Done
        // ШТАТНЫМ путём TaskManager.Update — переход в Done обязан погасить pending-заявку
        // (→ rejected, ExtinguishRouteChangeMechanismLocked). Мутация «не гасить заявку при
        // закрытии» (не переводить pending → rejected) краснит этот сценарий: заявка останется
        // Pending и повторный отказ пройдёт как успешный — упадёт проверка состояния ниже.
        var closed = Epic();
        await ConfirmAsync(closed.Id, FullCycle);
        var ridClosed = SubmitRequest(closed.Id, FastTrack, []);
        Tasks.Update(closed.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done))
            .Should().NotBeNull("закрытие фичи штатным Update");
        Tasks.GetById(closed.Id)!.Status.Should().Be(TaskItemStatus.Done);
        Tasks.GetById(closed.Id)!.WorkflowChangeRequest!.State
            .Should().Be(FeatureWorkflowChangeRequestStates.Rejected,
                "штатное закрытие гасит pending-заявку → rejected");

        // Повторный отказ по погашенной заявке: 409 not_pending, без записи и без вещания,
        // UpdatedAt не тронут повторным отказом.
        var updatedAt = Tasks.GetById(closed.Id)!.UpdatedAt;
        _host.Bc.Clear();
        var afterClose = await _owner.PostAsJsonAsync($"{Base(closed.Id)}/requests/{ridClosed}/reject",
            new { reason = "после закрытия" });
        afterClose.StatusCode.Should().Be(HttpStatusCode.Conflict,
            await afterClose.Content.ReadAsStringAsync());
        JsonSerializer.Deserialize<JsonElement>(await afterClose.Content.ReadAsStringAsync())
            .GetProperty("error").GetString().Should().Be(WorkflowChangeCodes.NotPending);
        _host.Bc.Owner.Should().BeEmpty("отказ не-pending заявки не записывает и не вещает task_changed");
        Tasks.GetById(closed.Id)!.UpdatedAt.Should().Be(updatedAt, "отказ не двигает UpdatedAt на не-pending");
    }

    // ─── откат ─────────────────────────────────────────────────────────────────────────

    [Fact]
    public async Task Rollback_VozvraschaetPreviousPosledneyZapisIOTkazomNaNePosledney()
    {
        var epic = Epic();
        await ConfirmAsync(epic.Id, FullCycle);
        await ConfirmAsync(epic.Id, FastTrack); // смена маршрута → запись журнала
        var entry1 = Tasks.GetById(epic.Id)!.WorkflowHistory!.Last().Id;

        var resp = await _owner.PostAsJsonAsync($"{Base(epic.Id)}/rollback", new { changeId = entry1 });
        resp.StatusCode.Should().Be(HttpStatusCode.OK, await resp.Content.ReadAsStringAsync());
        var after = Tasks.GetById(epic.Id)!;
        after.Workflow!.TemplateId.Should().Be(FullCycle, "откат восстановил Previous целиком");
        after.WorkflowHistory!.Count.Should().Be(2);
        var rollback = after.WorkflowHistory.Last();
        rollback.Kind.Should().Be(FeatureWorkflowChangeKinds.Rollback);
        rollback.Source.Should().Be(WorkflowConfirmationSources.Human);
        rollback.Previous.TemplateId.Should().Be(FastTrack);

        // Не последняя запись (после отката на журнале стоит запись отката) — 409 not_last_change.
        var stale = await _owner.PostAsJsonAsync($"{Base(epic.Id)}/rollback", new { changeId = entry1 });
        stale.StatusCode.Should().Be(HttpStatusCode.Conflict);
        JsonSerializer.Deserialize<JsonElement>(await stale.Content.ReadAsStringAsync())
            .GetProperty("error").GetString().Should().Be(WorkflowChangeCodes.NotLastChange);
    }

    // ─── ключ: чужая фича — 404 на всех новых ручках ──────────────────────────────────

    [Fact]
    public async Task NovyeRuchki_ChuzhayaFicha_404INichegoNePishut()
    {
        var epic = Epic();
        await ConfirmAsync(epic.Id, FullCycle);
        await ConfirmAsync(epic.Id, FastTrack); // смена маршрута → запись журнала
        // Заявка подаётся ПОСЛЕДНЕЙ: любая человеческая смена маршрута гасит pending-заявку
        // в superseded (ConfirmCore, M2) — confirm после подачи съел бы её из-под теста.
        var rid = SubmitRequest(epic.Id, FullCycle, []);
        var entry1 = Tasks.GetById(epic.Id)!.WorkflowHistory!.Last().Id;

        // Чужая фича — «нет»: существование не раскрываем (тот же смысл, что у confirm, M0/M1).
        (await _stranger.PostAsJsonAsync($"{Base(epic.Id)}/mandate",
            new { templateId = FastTrack })).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await _stranger.DeleteAsync($"{Base(epic.Id)}/mandate")).StatusCode
            .Should().Be(HttpStatusCode.NotFound);
        (await _stranger.PostAsync($"{Base(epic.Id)}/requests/{rid}/approve", null)).StatusCode
            .Should().Be(HttpStatusCode.NotFound);
        (await _stranger.PostAsJsonAsync($"{Base(epic.Id)}/requests/{rid}/reject",
            new { reason = "чужая" })).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await _stranger.PostAsJsonAsync($"{Base(epic.Id)}/rollback",
            new { changeId = entry1 })).StatusCode.Should().Be(HttpStatusCode.NotFound);

        // Отказ до сервиса: ничего не записано.
        var after = Tasks.GetById(epic.Id)!;
        after.WorkflowMandate.Should().BeNull();
        after.WorkflowChangeRequest!.State.Should().Be(FeatureWorkflowChangeRequestStates.Pending);
        after.Workflow!.TemplateId.Should().Be(FastTrack);
    }

    // ─── инвариант: сервисный токен не пишет маршрут/мандат через REST ─────────────────

    // Мутация «снять svc-проверку на approve» краснит ровно этот тест: одобрение под svc
    // прошло бы в сервис и записало маршрут.
    [Fact]
    public async Task ServiceToken_403_NaPatiNovyhRuchkah()
    {
        var epic = Epic();
        await ConfirmAsync(epic.Id, FullCycle);
        await ConfirmAsync(epic.Id, FastTrack); // запись журнала — есть что откатывать
        // Заявка — после confirm'ов: человеческая смена гасит pending-заявку (ConfirmCore, M2).
        var rid = SubmitRequest(epic.Id, FullCycle, []);
        var entry1 = Tasks.GetById(epic.Id)!.WorkflowHistory!.Last().Id;

        var svc = ServiceClient();
        // Валидные тела: 403 не спутать с 400 валидации или 409 состояния.
        (await svc.PostAsJsonAsync($"{Base(epic.Id)}/mandate",
            new { templateId = FastTrack })).StatusCode.Should().Be(HttpStatusCode.Forbidden, "выдаёт только человек");
        (await svc.DeleteAsync($"{Base(epic.Id)}/mandate")).StatusCode
            .Should().Be(HttpStatusCode.Forbidden, "отзывает только человек");
        (await svc.PostAsync($"{Base(epic.Id)}/requests/{rid}/approve", null)).StatusCode
            .Should().Be(HttpStatusCode.Forbidden, "заявку рассматривает только человек");
        (await svc.PostAsJsonAsync($"{Base(epic.Id)}/requests/{rid}/reject",
            new { reason = "svc" })).StatusCode.Should().Be(HttpStatusCode.Forbidden);
        (await svc.PostAsJsonAsync($"{Base(epic.Id)}/rollback",
            new { changeId = entry1 })).StatusCode.Should().Be(HttpStatusCode.Forbidden, "откат делает только человек");

        // 403 — до сервиса: под svc ничего не записано.
        var after = Tasks.GetById(epic.Id)!;
        after.WorkflowMandate.Should().BeNull();
        after.WorkflowChangeRequest!.State.Should().Be(FeatureWorkflowChangeRequestStates.Pending);
    }

    // Сервисный токен (typ=svc — MCP-обвязка, JwtService.IssueServiceToken): тот же приём,
    // что у M1 (Confirm_ServiceToken_403).
    private HttpClient ServiceClient()
    {
        var client = _host.CreateClient();
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue(
            "Bearer", _host.Services.GetRequiredService<JwtService>().IssueServiceToken(OwnerId));
        return client;
    }

    // ─── GET workflow: аддитивные поля мандата, заявки, журнала ───────────────────────

    [Fact]
    public async Task GetWorkflow_MandatePendingRequestIstorieyLastChange()
    {
        var epic = Epic();

        // До подтверждения поля присутствуют и пусты (аддитивность: старые читатели не ломаются).
        var empty = await GetWorkflowAsync(epic.Id);
        empty.GetProperty("mandate").ValueKind.Should().Be(JsonValueKind.Null);
        empty.GetProperty("pendingRequest").ValueKind.Should().Be(JsonValueKind.Null);
        empty.GetProperty("history").GetArrayLength().Should().Be(0);
        empty.GetProperty("lastChange").ValueKind.Should().Be(JsonValueKind.Null);

        await ConfirmAsync(epic.Id, FullCycle);
        await _owner.PostAsJsonAsync($"{Base(epic.Id)}/mandate",
            new { templateId = CloneOf(FullCycle, "m3-get"), skipped = new[] { TaskRoles.Qa } });
        var withMandate = await GetWorkflowAsync(epic.Id);
        withMandate.GetProperty("mandate").GetProperty("state").GetString()
            .Should().Be(FeatureWorkflowMandateStates.Active);

        var targetId = Templates.List(epic.ProjectId)
            .First(e => e.Template.Name == "m3-get").Template.Id;
        var rid = SubmitRequest(epic.Id, targetId, []);
        var pending = await GetWorkflowAsync(epic.Id);
        pending.GetProperty("pendingRequest").GetProperty("id").GetString().Should().Be(rid);

        (await _owner.PostAsync($"{Base(epic.Id)}/requests/{rid}/approve", null)).StatusCode
            .Should().Be(HttpStatusCode.OK);
        // Вторая смена (вернули full-cycle) — журнал из двух записей: новые первыми,
        // lastChange — последняя по времени, глубина ≤ 10.
        await ConfirmAsync(epic.Id, FullCycle);
        var body = await GetWorkflowAsync(epic.Id);
        var history = body.GetProperty("history");
        history.GetArrayLength().Should().Be(2);
        history.GetArrayLength().Should().BeLessThanOrEqualTo(10, "журнал не глубже 10 записей");
        var newest = history[0];
        newest.GetProperty("requestId").ValueKind.Should().Be(JsonValueKind.Null, "свежая запись — возврат, без заявки");
        history[1].GetProperty("requestId").GetString().Should().Be(rid, "запись одобрения заявки");
        body.GetProperty("lastChange").GetProperty("id").GetString().Should().Be(newest.GetProperty("id").GetString(),
            "lastChange — новая первыми, то же, что history[0]");
        body.GetProperty("pendingRequest").ValueKind.Should().Be(JsonValueKind.Null,
            "решённая заявка не висит в pendingRequest");
    }

    // R-M3 (Major quality): третья ветка WorkflowState — proposed (предложение рекомендателя без
    // подтверждённого маршрута). M3-поля аддитивны и здесь: все четыре присутствуют и пусты,
    // старый читатель не ломается. Мутация «убрать поля из ветки proposed» краснит этот тест.
    [Fact]
    public async Task GetWorkflow_VetkaProposed_M3PolyaPrisutstvuyutIPusty()
    {
        var epic = Epic();
        Tasks.SetWorkflowProposal(epic.Id, new WorkflowProposal
        {
            TemplateId = FullCycle,
            Scope = "global",
            Skipped = [],
            Rationale = "подходит под линейную фичу",
            ProposedAt = DateTime.UtcNow,
        });

        var body = await GetWorkflowAsync(epic.Id);
        body.GetProperty("proposal").GetProperty("state").GetString().Should().Be("proposed");
        body.GetProperty("mandate").ValueKind.Should().Be(JsonValueKind.Null);
        body.GetProperty("pendingRequest").ValueKind.Should().Be(JsonValueKind.Null);
        body.GetProperty("history").GetArrayLength().Should().Be(0);
        body.GetProperty("lastChange").ValueKind.Should().Be(JsonValueKind.Null);
    }
}