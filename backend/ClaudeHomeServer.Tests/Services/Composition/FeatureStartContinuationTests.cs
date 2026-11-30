using System.Collections.Concurrent;
using System.Net.Http.Json;
using System.Reflection;
using System.Text.Json;
using Microsoft.Extensions.Configuration;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Sessions;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Services.Composition;

/// <summary>
/// Продолжение после записи маршрута (B3 разреза «Персоны заводят фичи сами»): после сигнала
/// TaskManager.WorkflowRouteRecorded будется только чат accepted-операции старта — ровно один
/// раз (CAS RouteContinuation + маркер ccs-feature-route:{epicId}). Занятый чат — очередь с
/// маркером; запущенный cut — sent(skipped); созданный но не запущенный cut побудку не отменяет;
/// фича человека без операции — ничего. Restart между confirm и send — одна продолженная
/// доставка; пауза — pending до resume (тот же диспетчер через ResumeFeatureTurnsAfterHold);
/// удаление чата/эпика — терминальный conflict без воскрешения и без нового чата.
/// Путь — тот же, что у продуктового вызова: HTTP MCP tasks_start_feature, затем ConfirmWorkflow.
/// </summary>
[Trait("Category", "Integration")]
[Trait("Category", "Host")]
public class FeatureStartContinuationTests : IClassFixture<TestWebApplicationFactory>
{
    private readonly TestWebApplicationFactory _factory;
    private readonly HttpClient _client;
    private readonly string _projectDir;

    public FeatureStartContinuationTests(TestWebApplicationFactory factory)
    {
        _factory = factory;
        _client = factory.CreateAuthenticatedClient();
        _projectDir = Path.Combine(factory.TempDir, "feature_cont_" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(_projectDir);
    }

    private string OwnerId => _factory.Services.GetRequiredService<UserStore>()
        .FindByUsername(TestWebApplicationFactory.TestUsername)!.Id;

    private FeatureStartStore Starts => _factory.Services.GetRequiredService<FeatureStartStore>();

    private TaskManager Tasks => _factory.Services.GetRequiredService<TaskManager>();

    private SessionManager Sessions => _factory.Services.GetRequiredService<SessionManager>();

    private PersonaManager Personas => _factory.Services.GetRequiredService<PersonaManager>();

    private TaskExecutionService Exec => _factory.Services.GetRequiredService<TaskExecutionService>();

    private FeatureStartContinuationService Continuation =>
        _factory.Services.GetRequiredService<FeatureStartContinuationService>();

    // Проект + чат с персоной-вызывателем; руководитель проекта — Coordinator (образец FeatureStartSagaTests)
    private async Task<(string ProjectId, string SessionId)> ArrangeAsync(string sub = "")
    {
        var tag = Guid.NewGuid().ToString("N")[..8];
        var dir = string.IsNullOrEmpty(sub) ? _projectDir : Path.Combine(_projectDir, sub);
        Directory.CreateDirectory(dir);
        var lead = Personas.Create(OwnerId, "Руководитель", null, null, null, null, null,
            PersonaScope.Global, null, null, null, memoryEnabled: false,
            specialty: PersonaSpecialty.Coordinator);
        var project = await _client.PostAsJsonAsync("/api/projects",
            new { name = $"Продолжение-{tag}", rootPath = dir, createDirectory = true });
        project.EnsureSuccessStatusCode();
        var projectId = (await project.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;
        _factory.Services.GetRequiredService<ProjectManager>().GetById(projectId)!.DefaultPersonaId = lead.Id;

        var caller = Personas.Create(OwnerId, "Призыватель", null, null, null, null, null,
            PersonaScope.Global, null, null, null, memoryEnabled: false,
            specialty: PersonaSpecialty.Coordinator);
        var session = await _client.PostAsJsonAsync($"/api/projects/{projectId}/sessions",
            new { mode = "acceptEdits", personaId = caller.Id });
        session.EnsureSuccessStatusCode();
        var sessionId = (await session.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;
        SetStatus(Sessions, sessionId, SessionStatus.Working);
        typeof(SessionManager).GetMethod("NoteTurnActor", BindingFlags.NonPublic | BindingFlags.Instance)!
            .Invoke(Sessions, [EntryOf(Sessions, sessionId), OwnerId, true]);
        return (projectId, sessionId);
    }

    // Старт фичи через тот же MCP-вход, что в проде: (chatId, epicId) accepted-операции
    private async Task<(string ChatId, string EpicId)> StartFeatureAsync(string projectId, string sessionId)
    {
        var resp = await _client.PostAsync($"/mcp/tasks/{sessionId}",
            new StringContent(JsonSerializer.Serialize(new
            {
                jsonrpc = "2.0", id = 1, method = "tools/call",
                @params = new
                {
                    name = "tasks_start_feature",
                    arguments = new
                    {
                        projectId,
                        title = $"Фича продолжения {Guid.NewGuid():N}"[..24],
                        briefText = "Бриф: проверить продолжение после записи маршрута.",
                    },
                },
            }), System.Text.Encoding.UTF8, "application/json"));
        resp.EnsureSuccessStatusCode();
        var body = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync());
        var text = body.GetProperty("result").GetProperty("content").EnumerateArray().First()
            .GetProperty("text").GetString()!;
        text.Should().Contain("\"started\"", text);
        var json = JsonSerializer.Deserialize<JsonElement>(text);
        return (json.GetProperty("chatId").GetString()!, json.GetProperty("epicId").GetString()!);
    }

    private static object EntryOf(SessionManager sessions, string sessionId)
    {
        var dict = (System.Collections.IDictionary)typeof(SessionManager)
            .GetProperty("_sessions", BindingFlags.NonPublic | BindingFlags.Instance)!.GetValue(sessions)!;
        return dict[sessionId]!;
    }

    // Состояние чата на месте (тот же шов, что SetActor в FeatureStartSagaTests):
    // Active — свободный (прямая подача), Working — занятый (очередь).
    private static void SetStatus(SessionManager sessions, string sessionId, SessionStatus status)
    {
        var entry = EntryOf(sessions, sessionId);
        ((Session)entry.GetType().GetField("Info")!.GetValue(entry)!).Status = status;
    }

    private static FeatureWorkflow Route() => new()
    {
        TemplateId = "builtin-full-cycle",
        ConfirmedVersion = 1,
        ConfirmedAt = DateTime.UtcNow,
        ConfirmedByUser = true,
    };

    // Детерминированное ожидание: действие (обычно ConfirmWorkflow) и ожидание завершения
    // попытки продолжения через тестовый шов TestAfterTryDeliver (образец PlanReplaceInterleaveHook),
    // а не поллинг истории: сигнал асинхронный, шов обязан стоять к моменту сигнала.
    private async Task ActAndWaitAsync(Action act)
    {
        var tcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        Continuation.TestAfterTryDeliver = _ => tcs.TrySetResult();
        try
        {
            act();
            var done = await Task.WhenAny(tcs.Task, Task.Delay(TimeSpan.FromSeconds(15)));
            done.Should().BeSameAs(tcs.Task, "попытка продолжения не завершилась");
        }
        finally
        {
            Continuation.TestAfterTryDeliver = null;
        }
    }

    private async Task<int> MarkerCountAsync(string chatId, string epicId)
    {
        var marker = FeatureStartContinuationService.Marker(epicId);
        var history = await Sessions.GetHistoryAsync(chatId);
        return history.OfType<StoredUserMessage>().Count(m => m.Text.Contains(marker, StringComparison.Ordinal));
    }

    private FeatureStartRecord RecordOf(string epicId) => Starts.FindByEpic(OwnerId, epicId)!;

    private void SetPending(string epicId, string reason) =>
        Starts.UpdateByKey(RecordOf(epicId).Key, OwnerId, r =>
        {
            r.RouteContinuation = FeatureStartRouteContinuation.Pending;
            r.RouteContinuationReason = reason;
        });

    // Стартовое восстановление (StartAsync) с ожиданием попытки по конкретному эпику:
    // recovery перебирает весь стор (фикстура общая на класс), шов должен ловить только
    // свою запись — иначе первая чужая попытка (например pending без маршрута) завершит
    // ожидание раньше, чем дойдёт своя.
    private async Task StartRecoveryAndAwaitAsync(string epicId)
    {
        var tcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        Continuation.TestAfterTryDeliver = id => { if (id == epicId) tcs.TrySetResult(); };
        try
        {
            await Continuation.StartAsync(CancellationToken.None);
            var done = await Task.WhenAny(tcs.Task, Task.Delay(TimeSpan.FromSeconds(15)));
            done.Should().BeSameAs(tcs.Task, "startup recovery не дошёл до попытки по эпику");
        }
        finally
        {
            Continuation.TestAfterTryDeliver = null;
        }
    }

    // ─── c1: событие будет ровно один раз; человеческая смена после sent не будит повторно ───

    [Fact]
    public async Task RouteConfirmed_SendsContinuationOnce()
    {
        var (projectId, sessionId) = await ArrangeAsync();
        var (chatId, epicId) = await StartFeatureAsync(projectId, sessionId);
        SetStatus(Sessions, chatId, SessionStatus.Active);
        var marker = FeatureStartContinuationService.Marker(epicId);

        await ActAndWaitAsync(() => Tasks.ConfirmWorkflow(epicId, Route()));

        RecordOf(epicId).RouteContinuation.Should().Be(FeatureStartRouteContinuation.Sent);
        var history = await Sessions.GetHistoryAsync(chatId);
        var continuationMsg = history.OfType<StoredUserMessage>().Single(m =>
            m.Text.Contains(marker, StringComparison.Ordinal));
        continuationMsg.Text.Should().Contain("Перечитай маршрут").And.Contain("cut").And.Contain(epicId);
        (await MarkerCountAsync(chatId, epicId)).Should().Be(1);

        // Человеческая смена маршрута после sent — второй побудки нет
        await ActAndWaitAsync(() => Tasks.ConfirmWorkflow(epicId, Route()));
        (await MarkerCountAsync(chatId, epicId)).Should().Be(1, "после sent подтверждение не будит повторно");
        RecordOf(epicId).RouteContinuation.Should().Be(FeatureStartRouteContinuation.Sent);
    }

    // ─── c1: занятый чат — очередь с маркером, ровно одна ───

    [Fact]
    public async Task BusyChat_EnqueuesSingle()
    {
        var (projectId, sessionId) = await ArrangeAsync();
        var (chatId, epicId) = await StartFeatureAsync(projectId, sessionId);
        SetStatus(Sessions, chatId, SessionStatus.Working);

        await ActAndWaitAsync(() => Tasks.ConfirmWorkflow(epicId, Route()));

        var marker = FeatureStartContinuationService.Marker(epicId);
        Sessions.GetPending(chatId).Should().ContainSingle(
            q => q.Text.Contains(marker, StringComparison.Ordinal), "занятый чат — очередь с маркером");
        (await MarkerCountAsync(chatId, epicId)).Should().Be(0, "в историю ничего не дублируется");
        RecordOf(epicId).RouteContinuation.Should().Be(FeatureStartRouteContinuation.Sent);
    }

    // ─── c1: запущенный cut — побудка не нужна (sent/skipped); не запущенный — не отменяет её ───

    [Fact]
    public async Task CutAlreadyStarted_SkipsWake()
    {
        var (projectId, sessionId) = await ArrangeAsync();
        var (chatId, epicId) = await StartFeatureAsync(projectId, sessionId);
        SetStatus(Sessions, chatId, SessionStatus.Active);
        var cut = Tasks.Create(projectId, OwnerId, new CreateTaskRequest(
            Title: "Разрез фичи", Role: TaskRoles.Cut, FeatureId: epicId));
        Tasks.MarkClaudeStarted(cut.Id, "chat-of-cut", DateTime.UtcNow);

        await ActAndWaitAsync(() => Tasks.ConfirmWorkflow(epicId, Route()));

        var record = RecordOf(epicId);
        record.RouteContinuation.Should().Be(FeatureStartRouteContinuation.Sent);
        record.RouteContinuationReason.Should().Contain("skipped");
        (await MarkerCountAsync(chatId, epicId)).Should().Be(0, "сообщение не послано");
    }

    [Fact]
    public async Task CutCreatedNotLaunched_StillWakes()
    {
        var (projectId, sessionId) = await ArrangeAsync();
        var (chatId, epicId) = await StartFeatureAsync(projectId, sessionId);
        SetStatus(Sessions, chatId, SessionStatus.Active);
        Tasks.Create(projectId, OwnerId, new CreateTaskRequest(
            Title: "Разрез фичи", Role: TaskRoles.Cut, FeatureId: epicId));

        await ActAndWaitAsync(() => Tasks.ConfirmWorkflow(epicId, Route()));

        (await MarkerCountAsync(chatId, epicId)).Should().Be(1, "созданный, но не запущенный cut побудку не отменяет");
        RecordOf(epicId).RouteContinuation.Should().Be(FeatureStartRouteContinuation.Sent);
    }

    // ─── c1: эпик без операции (фича человека) — ничего не происходит ───

    [Fact]
    public async Task HumanCreatedFeature_NoContinuation()
    {
        var (projectId, _) = await ArrangeAsync();
        var epic = Tasks.Create(projectId, OwnerId, new CreateTaskRequest(
            Title: "Фича человека", Role: TaskRoles.Feature));

        await ActAndWaitAsync(() => Tasks.ConfirmWorkflow(epic.Id, Route()));

        Starts.FindByEpic(OwnerId, epic.Id).Should().BeNull("нет persisted-операции — нет и продолжения");
        Starts.AllRecords().Should().NotContain(r => r.ReservedEpicId == epic.Id);
    }

    // ─── c2: restart между confirm и send — ровно одна продолженная доставка ───

    [Fact]
    public async Task RestartBetweenConfirmAndSend_OneContinuation()
    {
        var (projectId, sessionId) = await ArrangeAsync();
        var (chatId, epicId) = await StartFeatureAsync(projectId, sessionId);
        SetStatus(Sessions, chatId, SessionStatus.Active);

        // Симуляция прошлого процесса: продолжение занято (pending), подача не состоялась
        SetPending(epicId, "симулированный крах между claim и send");

        // Текущий процесс: подтверждение → подписчик доводит pending до конца — ровно один раз
        await ActAndWaitAsync(() => Tasks.ConfirmWorkflow(epicId, Route()));
        (await MarkerCountAsync(chatId, epicId)).Should().Be(1);
        RecordOf(epicId).RouteContinuation.Should().Be(FeatureStartRouteContinuation.Sent);

        // Крах ПОСЛЕ маркера: следующая попытка лечится поиском маркера, не новым сообщением
        SetPending(epicId, "симулированный крах после маркера");
        var again = await Continuation.TryDeliverAsync(OwnerId, epicId);
        again.Should().BeTrue("маркер в истории — факт прошлой доставки");
        var record = RecordOf(epicId);
        record.RouteContinuation.Should().Be(FeatureStartRouteContinuation.Sent);
        record.RouteContinuationReason.Should().Contain("маркер");
        (await MarkerCountAsync(chatId, epicId)).Should().Be(1, "второго сообщения поиск не добавляет");
    }

    // ─── c2: startup recovery (StartAsync) — pending-запись после рестарта даёт ровно одну
    //         доставку; хвост ревью R-B3 №1: раньше recovery не был покрыт ни одним тестом ───

    [Fact]
    public async Task StartupRecovery_PendingAfterRestart_OneDelivery()
    {
        var (projectId, sessionId) = await ArrangeAsync();
        var (chatId, epicId) = await StartFeatureAsync(projectId, sessionId);
        SetStatus(Sessions, chatId, SessionStatus.Active);

        // Состояние прошлой жизни: маршрут записан (I7: после записи его не гасят), продолжение
        // занято, подача не состоялась. Прямая запись модели (тот же приём, что SetPending):
        // живой подписчик здесь не будится сигналом — довести может только startup recovery.
        Tasks.GetById(epicId)!.Workflow = Route();
        SetPending(epicId, "симулированный крах между claim и send");

        await StartRecoveryAndAwaitAsync(epicId);

        (await MarkerCountAsync(chatId, epicId)).Should().Be(1, "recovery доставляет ровно один раз");
        RecordOf(epicId).RouteContinuation.Should().Be(FeatureStartRouteContinuation.Sent);

        // Повторный recovery (пережил бы и второй рестарт): sent-запись вообще не попадает
        // в попытку — ждём не хук (его не будет), а полный проход StartAsync.
        await Continuation.StartAsync(CancellationToken.None);
        (await MarkerCountAsync(chatId, epicId)).Should().Be(1, "после sent recovery не подаёт второй раз");
    }

    // ─── c2: окно «Flush прошёл, claim не записан» (хвост ревью R-B3 №2): accepted + None +
    //         записанный маршрут — после рестарта ровно одна побудка ───

    [Fact]
    public async Task StartupRecovery_WindowBetweenFlushAndClaim_OneWake()
    {
        var (projectId, sessionId) = await ArrangeAsync();
        var (chatId, epicId) = await StartFeatureAsync(projectId, sessionId);
        SetStatus(Sessions, chatId, SessionStatus.Active);

        // Состояние прошлой жизни: tasks.json с маршрутом дописан (Flush прошёл), а процесс
        // упал до CAS — запись осталась None. Прямая запись модели без сигнала (тот же приём,
        // что SetPending): живого ConfirmWorkflow в этой жизни не будет (I7: единственный
        // писатель уже отработал), и без ветки None+маршрут recovery побудку не вернёт.
        Tasks.GetById(epicId)!.Workflow = Route();

        await StartRecoveryAndAwaitAsync(epicId);

        (await MarkerCountAsync(chatId, epicId)).Should().Be(1, "окно между Flush и claim лечится recovery");
        var record = RecordOf(epicId);
        record.RouteContinuation.Should().Be(FeatureStartRouteContinuation.Sent);
        record.RouteContinuationReason.Should().BeNull("доставлено — закрывающей причины нет");
    }

    // ─── c2: «вечный pending» без маршрута — с причиной и доводимый поздним сигналом
    //         (хвост ревью R-B3 №3) ───

    [Fact]
    public async Task NoRoute_KeepsPendingWithReason_LaterSignalDelivers()
    {
        var (projectId, sessionId) = await ArrangeAsync();
        var (chatId, epicId) = await StartFeatureAsync(projectId, sessionId);
        SetStatus(Sessions, chatId, SessionStatus.Active);

        // Попытка без записанного маршрута (путь resume по фиче без маршрута): остаётся
        // pending с причиной — тихий отказ без записи недиагностируем.
        var delivered = await Continuation.TryDeliverAsync(OwnerId, epicId);
        delivered.Should().BeFalse();
        var record = RecordOf(epicId);
        record.RouteContinuation.Should().Be(FeatureStartRouteContinuation.Pending);
        record.RouteContinuationReason.Should().Contain("маршрут");
        (await MarkerCountAsync(chatId, epicId)).Should().Be(0);

        // Позднее подтверждение маршрута доводит занятое до ровно одной подачи (тот же порядок,
        // что у паузы): терминально здесь ничего не закрывается.
        await ActAndWaitAsync(() => Tasks.ConfirmWorkflow(epicId, Route()));
        (await MarkerCountAsync(chatId, epicId)).Should().Be(1);
        RecordOf(epicId).RouteContinuation.Should().Be(FeatureStartRouteContinuation.Sent);
    }

    // ─── c2: два одновременных сигнала — один CAS-победитель, одна подача ───

    [Fact]
    public async Task ConcurrentSignals_OneCasWinner()
    {
        var (projectId, sessionId) = await ArrangeAsync();
        var (chatId, epicId) = await StartFeatureAsync(projectId, sessionId);
        SetStatus(Sessions, chatId, SessionStatus.Active);

        // Прямая CAS: из двух занятий ровно одно true — проигравший не начинает второй цикл побудки
        Starts.TryClaimRouteContinuation(OwnerId, epicId).Should().BeTrue();
        Starts.TryClaimRouteContinuation(OwnerId, epicId).Should().BeFalse("второй сигнал проиграл CAS");

        // Реальный сигнал после уже занятого продолжения: подписчик доводит занятое до одной
        // подачи — новой побудки не начинает
        await ActAndWaitAsync(() => Tasks.ConfirmWorkflow(epicId, Route()));
        (await MarkerCountAsync(chatId, epicId)).Should().Be(1, "занятое продолжение даёт ровно одну подачу");
        RecordOf(epicId).RouteContinuation.Should().Be(FeatureStartRouteContinuation.Sent);

        // Две одновременные попытки сервиса (состояние уже sent): ни одна не подаёт заново
        var results = await Task.WhenAll(
            Continuation.TryDeliverAsync(OwnerId, epicId),
            Continuation.TryDeliverAsync(OwnerId, epicId));
        results.Should().NotContain(true, "после sent попыток подачи нет");
        (await MarkerCountAsync(chatId, epicId)).Should().Be(1);
    }

    // ─── c2: пауза — pending до resume; resume зовёт тот же диспетчер (без нового сигнала) ───

    [Fact]
    public async Task PausedFeature_DefersUntilResume()
    {
        var (projectId, sessionId) = await ArrangeAsync();
        var (chatId, epicId) = await StartFeatureAsync(projectId, sessionId);
        SetStatus(Sessions, chatId, SessionStatus.Active);
        Tasks.SetHold(epicId, FeatureHoldReasons.Manual);

        await ActAndWaitAsync(() => Tasks.ConfirmWorkflow(epicId, Route()));

        var record = RecordOf(epicId);
        record.RouteContinuation.Should().Be(FeatureStartRouteContinuation.Pending, "пауза держит побудку");
        record.RouteContinuationReason.Should().Contain("паузе");
        (await MarkerCountAsync(chatId, epicId)).Should().Be(0);

        // Снятие паузы — существующий путь (ReleaseFeatureHold → ResumeFeatureTurnsAfterHold):
        // он зовёт тот же диспетчер; нового сигнала маршрута не было
        var held = Tasks.GetById(epicId)!.Hold!;
        await Exec.ReleaseFeatureHold(epicId, OwnerId, held);
        RecordOf(epicId).RouteContinuation.Should().Be(FeatureStartRouteContinuation.Sent);
        (await MarkerCountAsync(chatId, epicId)).Should().Be(1);
    }

    // ─── c2: удаление чата/эпика — терминальный conflict без воскрешения и без нового чата ───

    [Fact]
    public async Task DeletedChatOrEpic_TerminalConflict()
    {
        var (projectId, sessionId) = await ArrangeAsync();
        var (chatId, epicId) = await StartFeatureAsync(projectId, sessionId);
        SetStatus(Sessions, chatId, SessionStatus.Active);
        await ActAndWaitAsync(() => Tasks.ConfirmWorkflow(epicId, Route()));
        RecordOf(epicId).RouteContinuation.Should().Be(FeatureStartRouteContinuation.Sent);

        var chatsBefore = Sessions.GetByProject(projectId).Count;
        await Sessions.DeleteAsync(chatId);
        SetPending(epicId, "симулированный крах до отметки");

        var delivered = await Continuation.TryDeliverAsync(OwnerId, epicId);
        delivered.Should().BeFalse();
        var record = RecordOf(epicId);
        record.RouteContinuation.Should().Be(FeatureStartRouteContinuation.Sent, "терминально, без новых попыток");
        record.RouteContinuationReason.Should().Contain("feature_start_conflict");
        // Ровно на один меньше: удалён чат фичи, нового вместо него не создано
        Sessions.GetByProject(projectId).Count.Should().Be(chatsBefore - 1, "нового чата вместо удалённого не создаётся");

        // Эпик удалён — тот же терминальный исход
        var (projectId2, sessionId2) = await ArrangeAsync("epic2");
        var (_, epicId2) = await StartFeatureAsync(projectId2, sessionId2);
        SetStatus(Sessions, /*chat*/ Starts.FindByEpic(OwnerId, epicId2)!.ReservedChatId, SessionStatus.Active);
        await ActAndWaitAsync(() => Tasks.ConfirmWorkflow(epicId2, Route()));
        SetPending(epicId2, "симулированный крах до отметки");
        Tasks.Delete(epicId2).Should().BeTrue();
        delivered = await Continuation.TryDeliverAsync(OwnerId, epicId2);
        delivered.Should().BeFalse();
        Starts.FindByEpic(OwnerId, epicId2)!.RouteContinuationReason.Should().Contain("эпик удалён");
    }
}

/// <summary>
/// Ход продолжения — depth=0: автоход от сервера (тот же DepthZero, что у других служебных
/// продолжений). Записывается фактический agentDepth, с которым текст дошёл до адаптера чата:
/// при depth=0 существующий DelegatedTurnGate пропускает запуск cut этим ходом
/// (матрица глубин — DelegatedTurnGateDepthTests, она не меняется).
/// </summary>
[Trait("Category", "Host")]
public class FeatureStartContinuationDepthTests : IClassFixture<FeatureStartContinuationDepthTests.Hosts>
{
    // Хост на класс (HostPerClassRatchet): хост с записывающим адаптером поднимает фикстура
    // один раз на класс; словарь записей — её свойство, тест читает его после TestAfterTryDeliver.
    public sealed class Hosts : TestWebApplicationFactory
    {
        private readonly RecordingAdapterFactory _adapters = new();

        /// <summary>Записанные ходы: sessionId → (текст, agentDepth).</summary>
        public ConcurrentDictionary<string, List<(string Text, int Depth)>> BySession => _adapters.BySession;

        public Hosts() => ExtraServices = services => services.AddSingleton<ILlmSessionAdapterFactory>(_adapters);
    }

    private sealed class RecordingAdapterFactory : ILlmSessionAdapterFactory
    {
        public ConcurrentDictionary<string, List<(string Text, int Depth)>> BySession { get; } = new();

        public ILlmSessionAdapter Create(Session session, LlmSessionContext context) =>
            new RecordingAdapter(this, session);
    }

    private sealed class RecordingAdapter(RecordingAdapterFactory owner, Session session) : ILlmSessionAdapter
    {
        public Session Info => session;
        public int CurrentTurnAgentDepth => 0;
        public bool CurrentTurnSuppressTasksExecute => false;
        public bool HasLiveTurn => false;
        public bool HasQueuedTurn => false;
        public bool OrchestrationActive => false;
        public bool HasPendingBg => false;
        public bool HasTrackedBg => false;
        public bool HasTrackedCommandBg => false;
        public bool IsContinuationInFlight => false;
        public LlmCapabilities Capabilities => LlmCapabilitiesCatalog.Claude;

        public Task StartAsync() => Task.CompletedTask;

        public Task SendMessageAsync(string text, IReadOnlyList<string>? attachedPaths = null,
            int agentDepth = 0, bool suppressTasksExecute = false, string? turnModelOverride = null)
        {
            lock (owner.BySession)
            {
                if (!owner.BySession.TryGetValue(session.Id, out var list))
                    owner.BySession[session.Id] = list = [];
                list.Add((text, agentDepth));
            }
            return Task.CompletedTask;
        }

        public Task CompactAsync() => Task.CompletedTask;
        public void RespondPermission(string requestId, string behavior) { }
        public void AnswerQuestion(string toolUseId, string updatedInputJson) { }
        public void RespondPlan(string requestId, bool approve, string? feedback) { }
        public bool TrySetPermissionModeLive(ClaudeMode mode) => false;
        public bool TrySetModelLive(string model) => false;
        public void Interrupt() { }
        public ValueTask DisposeAsync() => ValueTask.CompletedTask;
    }

    private readonly Hosts _hosts;

    public FeatureStartContinuationDepthTests(Hosts hosts) => _hosts = hosts;

    [Fact]
    public async Task DepthZero_PassesDelegatedGate()
    {
        var client = _hosts.CreateAuthenticatedClient();
        var ownerId = _hosts.Services.GetRequiredService<UserStore>()
            .FindByUsername(TestWebApplicationFactory.TestUsername)!.Id;
        var personas = _hosts.Services.GetRequiredService<PersonaManager>();
        var projects = _hosts.Services.GetRequiredService<ProjectManager>();
        var sessions = _hosts.Services.GetRequiredService<SessionManager>();
        var tasks = _hosts.Services.GetRequiredService<TaskManager>();
        var continuation = _hosts.Services.GetRequiredService<FeatureStartContinuationService>();

        var lead = personas.Create(ownerId, "Руководитель", null, null, null, null, null,
            PersonaScope.Global, null, null, null, memoryEnabled: false,
            specialty: PersonaSpecialty.Coordinator);
        var projectDir = Path.Combine(_hosts.TempDir, "depth_" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(projectDir);
        var projectResp = await client.PostAsJsonAsync("/api/projects",
            new { name = $"Глубина-{Guid.NewGuid():N}"[..28], rootPath = projectDir, createDirectory = true });
        projectResp.EnsureSuccessStatusCode();
        var projectId = (await projectResp.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;
        projects.GetById(projectId)!.DefaultPersonaId = lead.Id;

        var caller = personas.Create(ownerId, "Призыватель", null, null, null, null, null,
            PersonaScope.Global, null, null, null, memoryEnabled: false,
            specialty: PersonaSpecialty.Coordinator);
        var sessionResp = await client.PostAsJsonAsync($"/api/projects/{projectId}/sessions",
            new { mode = "acceptEdits", personaId = caller.Id });
        sessionResp.EnsureSuccessStatusCode();
        var callerId = (await sessionResp.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;

        // Актор хода вызова — тот же шов, что в основном классе: без него тулсет не знает,
        // от чьего лица вызов, и отказывает по праву фичевых полей
        var callerDict = (System.Collections.IDictionary)typeof(SessionManager)
            .GetProperty("_sessions", BindingFlags.NonPublic | BindingFlags.Instance)!.GetValue(sessions)!;
        var callerEntry = callerDict[callerId]!;
        ((Session)callerEntry.GetType().GetField("Info")!.GetValue(callerEntry)!).Status = SessionStatus.Working;
        typeof(SessionManager).GetMethod("NoteTurnActor", BindingFlags.NonPublic | BindingFlags.Instance)!
            .Invoke(sessions, [callerEntry, ownerId, true]);

        var resp = await client.PostAsync($"/mcp/tasks/{callerId}",
            new StringContent(JsonSerializer.Serialize(new
            {
                jsonrpc = "2.0", id = 1, method = "tools/call",
                @params = new
                {
                    name = "tasks_start_feature",
                    arguments = new { projectId, title = "Фича глубины", briefText = "Бриф проверки глубины хода." },
                },
            }), System.Text.Encoding.UTF8, "application/json"));
        resp.EnsureSuccessStatusCode();
        var body = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync());
        var text = body.GetProperty("result").GetProperty("content").EnumerateArray().First()
            .GetProperty("text").GetString()!;
        text.Should().Contain("\"started\"", text);
        var json = JsonSerializer.Deserialize<JsonElement>(text);
        var chatId = json.GetProperty("chatId").GetString()!;
        var epicId = json.GetProperty("epicId").GetString()!;

        // Свободный чат — прямая подача (тот же контроль состояния, что в основном классе)
        var dict = (System.Collections.IDictionary)typeof(SessionManager)
            .GetProperty("_sessions", BindingFlags.NonPublic | BindingFlags.Instance)!.GetValue(sessions)!;
        var entry = dict[chatId]!;
        ((Session)entry.GetType().GetField("Info")!.GetValue(entry)!).Status = SessionStatus.Active;

        var tcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        continuation.TestAfterTryDeliver = _ => tcs.TrySetResult();
        try
        {
            tasks.ConfirmWorkflow(epicId, new FeatureWorkflow { TemplateId = "builtin-full-cycle", ConfirmedVersion = 1 });
            var done = await Task.WhenAny(tcs.Task, Task.Delay(TimeSpan.FromSeconds(15)));
            done.Should().BeSameAs(tcs.Task, "попытка продолжения не завершилась");
        }
        finally
        {
            continuation.TestAfterTryDeliver = null;
        }

        var marker = FeatureStartContinuationService.Marker(epicId);
        var sent = _hosts.BySession.TryGetValue(chatId, out var list)
            ? list.Where(m => m.Text.Contains(marker, StringComparison.Ordinal)).ToList()
            : [];
        sent.Should().NotBeEmpty("ход продолжения должен дойти до адаптера чата");
        sent.Should().OnlyContain(m => m.Depth == 0,
            "продолжение — служебный автоход depth=0, не делегированный: существующий гейт держит его как обычный ход");
    }
}

/// <summary>
/// Изоляция startup recovery по записям (хвост ревью R-H-B3 №2): сбой одной записи —
/// GetHistoryAsync битого чата — не смеет лишать остальных побудки до следующего старта:
/// try держит её одну, причина уходит в лог, сбойная остаётся pending. Мутация «вернуть try
/// вне цикла» краснит тест: до второй записи цикл не доходит.
/// Хост на класс (своя фикстура): подмена ChatHistoryService бросает только по названному
/// тестом ключу и принадлежит только этому классу.
/// </summary>
[Trait("Category", "Integration")]
[Trait("Category", "Host")]
public class FeatureStartContinuationRecoveryIsolationTests : IClassFixture<FeatureStartContinuationRecoveryIsolationTests.BrokenChatHosts>
{
    // История с «битым» чатом: LoadAsync бросает по названному ключу — та же точка чтения,
    // через которую GetHistoryAsync идёт в проде (при recovery аккумулятора нет, лента читается
    // с диска). Остальные чаты — базовый путь.
    public sealed class BrokenChatHistoryService : ChatHistoryService
    {
        public HashSet<string> BrokenKeys { get; } = new(StringComparer.Ordinal);

        public BrokenChatHistoryService(IConfiguration config) : base(config) { }

        public override Task<List<StoredMessage>> LoadAsync(string claudeSessionId)
        {
            if (BrokenKeys.Contains(claudeSessionId))
                throw new IOException($"history.json чата {claudeSessionId} не читается");
            return base.LoadAsync(claudeSessionId);
        }
    }

    public sealed class BrokenChatHosts : TestWebApplicationFactory
    {
        // Подмена идёт после встроенных регистраций — последняя побеждает (образец стаба
        // LlmAdapters); экземпляр создаёт DI с боевым конфигом.
        public BrokenChatHosts() => ExtraServices = services =>
            services.AddSingleton<ChatHistoryService>(sp => new BrokenChatHistoryService(sp.GetRequiredService<IConfiguration>()));
    }

    private readonly BrokenChatHosts _hosts;
    private readonly HttpClient _client;
    private readonly string _projectDir;

    public FeatureStartContinuationRecoveryIsolationTests(BrokenChatHosts hosts)
    {
        _hosts = hosts;
        _client = hosts.CreateAuthenticatedClient();
        _projectDir = Path.Combine(hosts.TempDir, "feat_cont_iso_" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(_projectDir);
    }

    private string OwnerId => _hosts.Services.GetRequiredService<UserStore>()
        .FindByUsername(TestWebApplicationFactory.TestUsername)!.Id;

    private FeatureStartStore Starts => _hosts.Services.GetRequiredService<FeatureStartStore>();

    private TaskManager Tasks => _hosts.Services.GetRequiredService<TaskManager>();

    private SessionManager Sessions => _hosts.Services.GetRequiredService<SessionManager>();

    private PersonaManager Personas => _hosts.Services.GetRequiredService<PersonaManager>();

    private FeatureStartContinuationService Continuation =>
        _hosts.Services.GetRequiredService<FeatureStartContinuationService>();

    private BrokenChatHistoryService History => (BrokenChatHistoryService)
        _hosts.Services.GetRequiredService<ChatHistoryService>();

    // Проект + чат с персоной-вызывателем (тот же порядок, что в основном классе)
    private async Task<(string ProjectId, string SessionId)> ArrangeAsync(string sub)
    {
        var tag = Guid.NewGuid().ToString("N")[..8];
        var dir = Path.Combine(_projectDir, sub);
        Directory.CreateDirectory(dir);
        var lead = Personas.Create(OwnerId, "Руководитель", null, null, null, null, null,
            PersonaScope.Global, null, null, null, memoryEnabled: false,
            specialty: PersonaSpecialty.Coordinator);
        var project = await _client.PostAsJsonAsync("/api/projects",
            new { name = $"Изоляция-recovery-{tag}", rootPath = dir, createDirectory = true });
        project.EnsureSuccessStatusCode();
        var projectId = (await project.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;
        _hosts.Services.GetRequiredService<ProjectManager>().GetById(projectId)!.DefaultPersonaId = lead.Id;

        var caller = Personas.Create(OwnerId, "Призыватель", null, null, null, null, null,
            PersonaScope.Global, null, null, null, memoryEnabled: false,
            specialty: PersonaSpecialty.Coordinator);
        var session = await _client.PostAsJsonAsync($"/api/projects/{projectId}/sessions",
            new { mode = "acceptEdits", personaId = caller.Id });
        session.EnsureSuccessStatusCode();
        var sessionId = (await session.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;
        SetStatus(Sessions, sessionId, SessionStatus.Working);
        typeof(SessionManager).GetMethod("NoteTurnActor", BindingFlags.NonPublic | BindingFlags.Instance)!
            .Invoke(Sessions, [EntryOf(Sessions, sessionId), OwnerId, true]);
        return (projectId, sessionId);
    }

    // Старт фичи через тот же MCP-вход, что в проде: (chatId, epicId) accepted-операции
    private async Task<(string ChatId, string EpicId)> StartFeatureAsync(string projectId, string sessionId)
    {
        var resp = await _client.PostAsync($"/mcp/tasks/{sessionId}",
            new StringContent(JsonSerializer.Serialize(new
            {
                jsonrpc = "2.0", id = 1, method = "tools/call",
                @params = new
                {
                    name = "tasks_start_feature",
                    arguments = new
                    {
                        projectId,
                        title = $"Фича изоляции {Guid.NewGuid():N}"[..24],
                        briefText = "Бриф: сбой одной записи recovery не смеет обрывать остальные.",
                    },
                },
            }), System.Text.Encoding.UTF8, "application/json"));
        resp.EnsureSuccessStatusCode();
        var body = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync());
        var text = body.GetProperty("result").GetProperty("content").EnumerateArray().First()
            .GetProperty("text").GetString()!;
        text.Should().Contain("\"started\"", text);
        var json = JsonSerializer.Deserialize<JsonElement>(text);
        return (json.GetProperty("chatId").GetString()!, json.GetProperty("epicId").GetString()!);
    }

    private static object EntryOf(SessionManager sessions, string sessionId)
    {
        var dict = (System.Collections.IDictionary)typeof(SessionManager)
            .GetProperty("_sessions", BindingFlags.NonPublic | BindingFlags.Instance)!.GetValue(sessions)!;
        return dict[sessionId]!;
    }

    private static void SetStatus(SessionManager sessions, string sessionId, SessionStatus status)
    {
        var entry = EntryOf(sessions, sessionId);
        ((Session)entry.GetType().GetField("Info")!.GetValue(entry)!).Status = status;
    }

    // При настоящем старте recovery аккумулятора нет в чатах без оборванного хода (его гидратируют
    // только Orphaned-кандидаты auto-resume) — лента читается с диска (SessionHistory.GetHistoryAsync).
    // Этот процесс создал его первым ходом старта — для битого чата снимается, чтобы чтение прошло
    // через LoadAsync, где и моделируется сбой.
    private static void ClearAccumulator(SessionManager sessions, string sessionId)
    {
        var entry = EntryOf(sessions, sessionId);
        entry.GetType().GetField("Accumulator")!.SetValue(entry, null);
    }

    private static FeatureWorkflow Route() => new()
    {
        TemplateId = "builtin-full-cycle",
        ConfirmedVersion = 1,
        ConfirmedAt = DateTime.UtcNow,
        ConfirmedByUser = true,
    };

    private async Task<int> MarkerCountAsync(string chatId, string epicId)
    {
        var marker = FeatureStartContinuationService.Marker(epicId);
        var history = await Sessions.GetHistoryAsync(chatId);
        return history.OfType<StoredUserMessage>().Count(m => m.Text.Contains(marker, StringComparison.Ordinal));
    }

    private FeatureStartRecord RecordOf(string epicId) => Starts.FindByEpic(OwnerId, epicId)!;

    private void SetPending(string epicId, string reason) =>
        Starts.UpdateByKey(RecordOf(epicId).Key, OwnerId, r =>
        {
            r.RouteContinuation = FeatureStartRouteContinuation.Pending;
            r.RouteContinuationReason = reason;
        });

    private async Task StartRecoveryAndAwaitAsync(string epicId)
    {
        var tcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        Continuation.TestAfterTryDeliver = id => { if (id == epicId) tcs.TrySetResult(); };
        try
        {
            await Continuation.StartAsync(CancellationToken.None);
            var done = await Task.WhenAny(tcs.Task, Task.Delay(TimeSpan.FromSeconds(15)));
            done.Should().BeSameAs(tcs.Task, "startup recovery не дошёл до попытки по эпику");
        }
        finally
        {
            Continuation.TestAfterTryDeliver = null;
        }
    }

    [Fact]
    public async Task StartupRecovery_BrokenRecord_KeepsOthersAlive()
    {
        // Две записи в стору: плохая создана раньше — она первой и идёт в цикле recovery
        // (AllRecords — порядок вставки).
        var (projectIdBad, sessionIdBad) = await ArrangeAsync("bad");
        var (badChatId, badEpicId) = await StartFeatureAsync(projectIdBad, sessionIdBad);
        var (projectIdGood, sessionIdGood) = await ArrangeAsync("good");
        var (goodChatId, goodEpicId) = await StartFeatureAsync(projectIdGood, sessionIdGood);
        SetStatus(Sessions, badChatId, SessionStatus.Active);
        SetStatus(Sessions, goodChatId, SessionStatus.Active);

        // Состояние прошлой жизни (тот же приём, что StartupRecovery_PendingAfterRestart):
        // маршрут записан, продолжение занято и не доставлено — у обеих записей. Разница только
        // в чтении первой ленты: её чат «битый» — LoadAsync бросает.
        Tasks.GetById(badEpicId)!.Workflow = Route();
        SetPending(badEpicId, "симулированный крах между claim и send");
        Tasks.GetById(goodEpicId)!.Workflow = Route();
        SetPending(goodEpicId, "симулированный крах между claim и send");
        ClearAccumulator(Sessions, badChatId);
        History.BrokenKeys.Add(badChatId);

        // Recovery обязан дойти до второй записи: её попытка и есть доказательство, что сбой
        // первой не обрвал цикл (с try вне цикла — сюда не доходит, тест краснеет).
        await StartRecoveryAndAwaitAsync(goodEpicId);

        // Хорошая доставлена ровно один раз
        (await MarkerCountAsync(goodChatId, goodEpicId)).Should().Be(1, "сбой соседней записи не лишил её побудки");
        RecordOf(goodEpicId).RouteContinuation.Should().Be(FeatureStartRouteContinuation.Sent);

        // Сбойная остаётся pending со своей причиной: сбой записи не терминален, её доведёт
        // следующий сигнал, resume или повторный recovery
        RecordOf(badEpicId).RouteContinuation.Should().Be(FeatureStartRouteContinuation.Pending);
    }
}
