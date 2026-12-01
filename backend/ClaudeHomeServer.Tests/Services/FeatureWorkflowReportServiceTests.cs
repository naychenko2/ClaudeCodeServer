using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Sessions;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services;

// Durable-доставка карточки авто-выбора маршрута (B2, разрез 6c51a42a §4): инвариант —
// ровно одна карточка в сохранённом чате-источнике, и он переживает перезапуск процесса.
// Каждый тест восстановления — НОВЫЙ экземпляр сервиса над тем же temp-store: именно так
// выглядит следующий процесс. Ожидание — барьеры и TCS; состояние доставки закрыть нечем:
// сервис ставит Sent после своего барьера записи (H2, consumer очереди), поэтому сигнальный
// тест ждёт состояния — конца цепочки, а не статуса в момент, когда запись спросили.
public class FeatureWorkflowReportServiceTests : IDisposable
{
    private static readonly TimeSpan Watchdog = TimeSpan.FromSeconds(10);

    private readonly string _dir;
    private readonly IConfiguration _config;
    private readonly SessionCoreTestHost _host;
    private readonly SessionManager _sessions;
    private readonly UserStore _users;
    private readonly ProjectManager _projects;
    private readonly TaskManager _tasks;
    private readonly TestSessionBroadcaster _broadcaster;
    private readonly ControllableHistoryService _history;
    private readonly FlagGate _flags = new();

    public FeatureWorkflowReportServiceTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "fwreport_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
        _config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(_dir, "projects.json"),
            ["Session:AutoSaveSeconds"] = "0",
            ["DefaultProjectsPath"] = Path.Combine(_dir, "homes"),
            ["ClaudeUserProfileDir"] = Path.Combine(_dir, "claude-profile"),
            // Запись стора задач — синхронная: «доставка после перезапуска» читает состояние
            // с диска, и тест не должен ждать дебаунса.
            ["Tasks:SaveDebounceMs"] = "0",
        }).Build();

        var dir = _dir;
        var flags = _flags;
        _host = SessionCoreTestHost.Build(_dir, s =>
        {
            s.AddSingleton(_config);
            s.AddSingleton<ChatHistoryService>(new ControllableHistoryService(_config));
            s.AddSingleton(sp => new TaskManager(_config, flags: flags,
                workflows: new WorkflowTemplateStore(Path.Combine(dir, "workflow-templates.json"))));
        });

        _sessions = _host.Manager;
        _users = _host.Services.GetRequiredService<UserStore>();
        _projects = _host.Services.GetRequiredService<ProjectManager>();
        _tasks = _host.Services.GetRequiredService<TaskManager>();
        _broadcaster = (TestSessionBroadcaster)_host.Services.GetRequiredService<ISessionBroadcaster>();
        _history = (ControllableHistoryService)_host.Services.GetRequiredService<ChatHistoryService>();
    }

    public void Dispose()
    {
        _tasks.Dispose();
        _host.Dispose();
        try { Directory.Delete(_dir, recursive: true); } catch { /* уборка best-effort */ }
    }

    private FeatureWorkflowReportService NewService() =>
        new(_tasks, _sessions, NullLogger<FeatureWorkflowReportService>.Instance);

    // Ожидание барьера (факта «стор спросили»), а не паузы: WaitAsync по токену с потолком.
    private static async Task<bool> AwaitBarrierAsync(TaskCompletionSource gate)
    {
        using var cts = new CancellationTokenSource(Watchdog);
        try { await gate.Task.WaitAsync(cts.Token); return true; }
        catch (TaskCanceledException) { return false; }
    }

    // Ожидание состояния (конца цепочки доставки), а не паузы: цепочка закрывается Settle
    // синхронно после возврата барьера записи — состояние её единственный наблюдаемый конец.
    // Ограниченный опрос с watchdog'ом: false — не «не дождались», а провал ожидания.
    private static async Task<bool> AwaitStateAsync(Func<bool> reached)
    {
        var deadline = DateTime.UtcNow + Watchdog;
        while (!reached())
        {
            if (DateTime.UtcNow > deadline) return false;
            await Task.Delay(5);
        }
        return true;
    }

    // ── Сигнал и стартовое восстановление ───────────────────────────────────────────

    // Сигнал TaskManager.WorkflowReportPending (запись маршрута только что случилась) —
    // карточка уходит без ожидания следующего старта.
    [Fact]
    public async Task СигналДоставки_КарточкаУходитБезПерезапуска()
    {
        var f = await FeatureAsync("signal", confirm: false);
        var gate = _history.ArmSave();
        var sut = NewService();
        await sut.StartAsync(CancellationToken.None);

        // Та же точка записи, что в проде: авто-путь ConfirmWorkflow пишет маршрут и
        // pending-отчёт и после удачного Flush даёт сигнал.
        ConfirmAutoChoice(f, WorkflowConfirmationSources.Model);
        (await AwaitBarrierAsync(gate)).Should().BeTrue("сигнал должен дойти до записи карточки");

        // Запись идёт через consumer'а очереди (H2): Sent сервис ставит после возврата своего
        // барьера — ждём состояния (конца цепочки), а не статуса в момент запроса записи.
        (await AwaitStateAsync(() => Report(f)?.State == FeatureWorkflowReportStates.Sent))
            .Should().BeTrue("доставка закрыла отчёт после записи");

        Report(f)!.State.Should().Be(FeatureWorkflowReportStates.Sent);
        (await StoredCardsAsync(f)).Should().ContainSingle();
        LiveCards().Should().ContainSingle();
    }

    // Рестарт ДО записи карточки: отчёт всё ещё pending → доставляется ровно одна карточка.
    [Fact]
    public async Task РестартДоЗаписи_ДоставляетОднуКарточку()
    {
        var f = await ConfirmedFeatureAsync("restart-before");

        await NewService().RecoverPendingReportsAsync();

        Report(f)!.State.Should().Be(FeatureWorkflowReportStates.Sent);
        (await StoredCardsAsync(f)).Should().ContainSingle();
        LiveCards().Should().ContainSingle();
    }

    // Крах ПОСЛЕ записи карточки, но до sent: второй карточки не будет — AppendStoredOnceAsync
    // отвечает Duplicate, и отчёт закрывается тем же фактом записи. Одна запись в истории и ни
    // одного повторного live-события.
    [Fact]
    public async Task КрахПослеЗаписиДоSent_ДубльНеПишетИНеВещит_ОтчётЗакрыт()
    {
        var f = await ConfirmedFeatureAsync("crash-after");

        // «Прошлый процесс»: занял отчёт и записал карточку, но до sent не дожил — на диске
        // карточка есть, а состояние осталось sending.
        _tasks.TryClaimWorkflowReport(f.Epic.Id).Should().BeTrue();
        (await _sessions.AppendStoredOnceAsync(f.Chat.Id, Card(f.Epic.Id), Live(f.Epic.Id), ByFeature(f.Epic.Id)))
            .Should().Be(AppendStoredOnceResult.Added);
        Report(f)!.State.Should().Be(FeatureWorkflowReportStates.Sending);
        _broadcaster.Clear();

        // Новый процесс над тем же диском: зависший sending → Settle(pending) → claim → Duplicate.
        await NewService().RecoverPendingReportsAsync();

        (await StoredCardsAsync(f)).Should().ContainSingle("одна карточка на фичу, а не две");
        LiveCards().Should().BeEmpty("дубль живой ленты не даёт");
        Report(f)!.State.Should().Be(FeatureWorkflowReportStates.Sent);
    }

    // Живой claim этого процесса не сбрасывается вторым доставщиком; зависший sending прошлого
    // процесса стартовое восстановление поднимает (TryClaim сам его не берёт).
    [Fact]
    public async Task ЖивойClaimНеСбрасывается_ЗависшийSendingПоднимается()
    {
        var f = await ConfirmedFeatureAsync("stale-sending");

        // Живой claim: второй доставщик того же отчёта не занимает его и не снимает.
        _tasks.TryClaimWorkflowReport(f.Epic.Id).Should().BeTrue();
        await NewService().DeliverAsync(f.Epic.Id);
        Report(f)!.State.Should().Be(FeatureWorkflowReportStates.Sending, "живой claim не сброшен");
        LiveCards().Should().BeEmpty("второй доставщик ничего не нёс");

        // Стартовое восстановление следующего процесса: sending прошлого → очередь → доставка.
        await NewService().RecoverPendingReportsAsync();
        (await StoredCardsAsync(f)).Should().ContainSingle();
        LiveCards().Should().ContainSingle();
        Report(f)!.State.Should().Be(FeatureWorkflowReportStates.Sent);
    }

    // ── Временный сбой и повтор ─────────────────────────────────────────────────────

    // Без чата-источника (веб-создание фичи) outbox не заводится вовсе: источник, шаблон и
    // снятия видны только на странице фичи; ни карточки, ни нового чата.
    [Fact]
    public async Task БезЧатаИсточника_OutboxНеЗаводится_НовогоЧатаНет()
    {
        var f = await ConfirmedFeatureAsync("no-source", sourceSessionId: "");
        var chatsBefore = _sessions.GetAllOwnedBy(f.UserId).Count;

        _tasks.GetById(f.Epic.Id)!.WorkflowReport.Should().BeNull(
            "при пустом SourceSessionId отчёт не пишется: доставлять нечего");

        await NewService().RecoverPendingReportsAsync();

        (await StoredCardsAsync(f)).Should().BeEmpty();
        LiveCards().Should().BeEmpty();
        _sessions.GetAllOwnedBy(f.UserId).Count.Should().Be(chatsBefore,
            "новый чат для карточки не заводится");
    }

    // Ошибка записи: отчёт возвращается в pending с причиной, карточка НЕ считается
    // доставленной; следующий процесс (или следующий сигнал) доставляет её успешно.
    // Холодный чат — дисковая ветка: неудачная попытка не оставляет ничего на диске.
    [Fact]
    public async Task ОшибкаЗаписи_ОтчётВPending_ПовторДоставляетОднуКарточку()
    {
        var f = await ConfirmedFeatureAsync("write-fail", activeChat: false);
        _history.FailNextSave = true;

        await NewService().DeliverAsync(f.Epic.Id);

        Report(f)!.State.Should().Be(FeatureWorkflowReportStates.Pending,
            "несохранившаяся карточка — не доставка");
        Report(f)!.Reason.Should().Contain("не удалась");
        LiveCards().Should().BeEmpty();

        _history.FailNextSave = false;
        // Диск этой фичи пуст (дисковая ветка): повтор нового процесса пишет ровно одну карточку.
        (await StoredCardsAsync(f)).Should().BeEmpty();
        await NewService().RecoverPendingReportsAsync();

        (await StoredCardsAsync(f)).Should().ContainSingle();
        LiveCards().Should().ContainSingle();
        Report(f)!.State.Should().Be(FeatureWorkflowReportStates.Sent);
    }

    // ── Гонка двух доставщиков ──────────────────────────────────────────────────────

    // Два доставщика одного отчёта: claim сериализован в TaskManager (сама гонка двух потоков
    // — в TaskManagerWorkflowTests), здесь — итог на уровне сервиса: второй ничего не добавляет,
    // карточка и live — ровно по одному.
    [Fact]
    public async Task ДваДоставщикаОдногоОтчёта_ОднаКарточкаИОдинLive()
    {
        var f = await ConfirmedFeatureAsync("two-deliverers");
        var gate = _history.ArmSave();

        var a = NewService().DeliverAsync(f.Epic.Id);
        var b = NewService().DeliverAsync(f.Epic.Id);
        await Task.WhenAll(a, b);
        (await AwaitBarrierAsync(gate)).Should().BeTrue("хотя один доставщик дошёл до записи");

        (await StoredCardsAsync(f)).Should().ContainSingle();
        LiveCards().Should().ContainSingle();
        Report(f)!.State.Should().Be(FeatureWorkflowReportStates.Sent);
    }

    // ── Матрица «куда не доставляем» ────────────────────────────────────────────────

    [Theory]
    [InlineData("deleted")]      // чат-источник удалён
    [InlineData("foreign")]      // чат другого человека
    [InlineData("otherproject")] // тот же человек, другой проект
    public async Task ЧатаНетИлиОнЧужой_ТерминальныйSkipped_БезКарточкиИБезНовогоЧата(string kind)
    {
        var f = kind switch
        {
            // Чат в проекте другого пользователя: его владелец — не владелец фичи.
            "foreign" => await ConfirmedFeatureAsync("foreign",
                chatProject: x => OtherUsersProject(x.Tag)),
            // Тот же владелец, другой его проект — не тот проект, где фича.
            "otherproject" => await ConfirmedFeatureAsync("other-project",
                chatProject: x => SecondProjectId(x.Tag, x.UserId)),
            // Чат был, но его удалили до доставки.
            _ => await ConfirmedFeatureAsync("chat-deleted"),
        };
        if (kind == "deleted") await _sessions.DeleteAsync(f.Chat.Id);
        var chatsBefore = _sessions.GetAllOwnedBy(f.UserId).Count;

        await NewService().RecoverPendingReportsAsync();

        Report(f)!.State.Should().Be(FeatureWorkflowReportStates.Skipped);
        Report(f)!.Reason.Should().NotBeNullOrEmpty("терминальный отказ обязан быть объяснён");
        (await StoredCardsAsync(f)).Should().BeEmpty();
        LiveCards().Should().BeEmpty();
        _sessions.GetAllOwnedBy(f.UserId).Count.Should().Be(chatsBefore,
            "fallback в новый чат (в т.ч. «ключевой чат фичи») не заводится");
    }

    // Ручная смена маршрута после авто-выбора: новой карточки нет — в ленте остаётся одна,
    // о выборе человека сообщает его собственный вызов.
    [Fact]
    public async Task РучнаяСменаМаршрутаПослеАвто_НовойКарточкиНет()
    {
        var f = await ConfirmedFeatureAsync("manual-change");
        await NewService().RecoverPendingReportsAsync();
        (await StoredCardsAsync(f)).Should().ContainSingle();

        _flags.On = false; // человек меняет маршрут сам — ось авто-подтверждения тут ни при чём
        _tasks.ConfirmWorkflow(f.Epic.Id, new FeatureWorkflow
        {
            TemplateId = "custom-route", Scope = "global",
            Stages = [new RouteStage { Id = "design", Role = "design" }],
            ConfirmedAt = DateTime.UtcNow,
        }, source: WorkflowConfirmationSources.Human);

        _tasks.GetById(f.Epic.Id)!.Workflow!.ConfirmationSource.Should().Be(WorkflowConfirmationSources.Human);
        _tasks.GetById(f.Epic.Id)!.WorkflowReport!.State.Should().Be(FeatureWorkflowReportStates.Sent,
            "снимок авто-выбора не затирается ручной сменой");

        _broadcaster.Clear();
        await NewService().RecoverPendingReportsAsync();
        (await StoredCardsAsync(f)).Should().ContainSingle("одна карточка на фичу");
        LiveCards().Should().BeEmpty();
    }

    // ── Ось владельца ───────────────────────────────────────────────────────────────

    // OFF: не занимаем и не удаляем pending — отчёт ждёт, когда ось включат. ON: возобновляет.
    [Fact]
    public async Task ВыключеннаяОсьНеТрогаетPending_ВключённаяДоставляет()
    {
        // Отчёт появился при включённой оси (авто-выбор при создании), человек выключил её
        // раньше доставки: pending обязан остаться pending — его не занимают и не удаляют.
        var f = await ConfirmedFeatureAsync("flag-off");
        _flags.On = false;

        await NewService().RecoverPendingReportsAsync();

        Report(f)!.State.Should().Be(FeatureWorkflowReportStates.Pending, "OFF не занимает отчёт");
        (await StoredCardsAsync(f)).Should().BeEmpty();
        LiveCards().Should().BeEmpty();

        _flags.On = true;
        await NewService().RecoverPendingReportsAsync();

        (await StoredCardsAsync(f)).Should().ContainSingle();
        LiveCards().Should().ContainSingle();
        Report(f)!.State.Should().Be(FeatureWorkflowReportStates.Sent);
    }

    // Зависшее sending прошлого процесса возвращается в очередь ДО проверки оси (находка
    // ревью R-B2: TryClaimWorkflowReport берёт только pending, поэтому при выключенной оси
    // зависший sending не вернулся бы никогда). OFF: sending → pending, карточки нет; включение
    // оси: отчёт доставляется одной карточкой.
    [Fact]
    public async Task ОсьВыключена_ЗависшееSendingВозвращаетсяВОчередь()
    {
        var f = await ConfirmedFeatureAsync("flag-off-sending");

        // «Прошлый процесс»: занял отчёт и упал до записи — на диске состояние sending,
        // карточки нет. Человек выключил ось раньше следующего старта.
        _tasks.TryClaimWorkflowReport(f.Epic.Id).Should().BeTrue();
        _flags.On = false;

        await NewService().RecoverPendingReportsAsync();

        Report(f)!.State.Should().Be(FeatureWorkflowReportStates.Pending,
            "зависшее sending возвращается в очередь даже при выключенной оси");
        (await StoredCardsAsync(f)).Should().BeEmpty("OFF не занимает и не доставляет");
        LiveCards().Should().BeEmpty();

        _flags.On = true;
        await NewService().RecoverPendingReportsAsync();

        (await StoredCardsAsync(f)).Should().ContainSingle("отчёт из очереди доставлен одной карточкой");
        LiveCards().Should().ContainSingle();
        Report(f)!.State.Should().Be(FeatureWorkflowReportStates.Sent);
    }

    // Повторный проход по уже доставленному отчёту (повторный recommend/restart): ни записи,
    // ни живой карточки — карточка на фича одна.
    [Fact]
    public async Task ПовторныйПроходПоДоставленному_НичегоНового()
    {
        var f = await ConfirmedFeatureAsync("twice");
        await NewService().RecoverPendingReportsAsync();
        _broadcaster.Clear();

        await NewService().RecoverPendingReportsAsync();
        await NewService().DeliverAsync(f.Epic.Id);

        (await StoredCardsAsync(f)).Should().ContainSingle();
        LiveCards().Should().BeEmpty();
    }

    // ── Помощники ───────────────────────────────────────────────────────────────────

    private sealed class Fixture
    {
        public string Tag = "";
        public string UserId = "";
        public string ProjectId = "";
        public Session Chat = null!;
        public TaskItem Epic = null!;
    }

    // Фича с чатом-источником; confirm=false — маршрут ещё не подтверждён (тест подтверждает
    // сам, чтобы поймать сигнал доставки).
    private async Task<Fixture> FeatureAsync(string tag, bool confirm = true, bool activeChat = true,
        Func<Fixture, string>? chatProject = null, string? sourceSessionId = null)
    {
        var f = new Fixture { Tag = tag };
        var user = _users.Add("fw-" + tag, "pw-123456", "user");
        f.UserId = user.Id;
        var projDir = Directory.CreateDirectory(Path.Combine(_dir, "proj_" + tag)).FullName;
        var project = _projects.Create("FW " + tag, projDir, user.Id, user.Username);
        f.ProjectId = project.Id;

        // Владелец чата — владелец его проекта (ChatCreation), поэтому «чужой чат» делается
        // чужим проектом, а не правкой участника.
        var chat = await _sessions.CreateAsync(chatProject?.Invoke(f) ?? project.Id, ClaudeMode.Auto,
            resumeSessionId: "cs-" + tag);
        if (!activeChat) ClearAccumulator(chat.Id);
        f.Chat = chat;

        // Фича — того же проекта, что и её чат-источник (иначе это уже другой случай матрицы).
        f.Epic = _tasks.Create(project.Id, user.Id, new CreateTaskRequest("Фича " + tag,
            Role: TaskRoles.Feature, SourceSessionId: sourceSessionId ?? chat.Id));
        if (confirm) ConfirmAutoChoice(f, WorkflowConfirmationSources.Model);
        return f;
    }

    // Авто-выбор тем же единственным писателем (TaskManager.ConfirmWorkflow, onlyIfUnconfirmed).
    private void ConfirmAutoChoice(Fixture f, string source)
    {
        _flags.On = true;
        _tasks.ConfirmWorkflow(f.Epic.Id, new FeatureWorkflow
        {
            TemplateId = "builtin-full-cycle",
            Scope = "global",
            Stages = [new RouteStage { Id = "design", Role = "design" }],
            Skipped = ["qa"],
            ConfirmedAt = new DateTime(2026, 11, 29, 12, 0, 0, DateTimeKind.Utc),
        }, onlyIfUnconfirmed: true, source: source).Should().NotBeNull();
    }

    private Task<Fixture> ConfirmedFeatureAsync(string tag, bool activeChat = true,
        Func<Fixture, string>? chatProject = null, string? sourceSessionId = null) =>
        FeatureAsync(tag, confirm: true, activeChat, chatProject, sourceSessionId);

    // Второй проект того же владельца (для «чат другого проекта»).
    private string SecondProjectId(string tag, string userId)
    {
        var user = _users.GetById(userId)!;
        var dir = Directory.CreateDirectory(Path.Combine(_dir, "proj2_" + tag)).FullName;
        return _projects.Create("FW2 " + tag, dir, user.Id, user.Username).Id;
    }

    // Проект другого пользователя (для «чата другого человека»).
    private string OtherUsersProject(string tag)
    {
        var other = _users.Add("fw-other-" + tag, "pw-123456", "user");
        var dir = Directory.CreateDirectory(Path.Combine(_dir, "proj_other_" + tag)).FullName;
        return _projects.Create("FWOther " + tag, dir, other.Id, other.Username).Id;
    }

    private FeatureWorkflowReport? Report(Fixture f) => _tasks.GetById(f.Epic.Id)!.WorkflowReport;

    // Карточка «как её написал бы доставщик» — для тестов, где запись делает не сервис
    // (имитация прошлого процесса).
    private static StoredFeatureWorkflowConfirmedMessage Card(string featureId) => new()
    {
        FeatureId = featureId, FeatureTitle = "Фича " + featureId, TemplateId = "builtin-full-cycle",
        TemplateName = "builtin-full-cycle", Skipped = ["qa"], ConfirmationSource = "model",
        Timestamp = 1_700_000_000_000,
    };

    private static FeatureWorkflowConfirmedMessage Live(string featureId) =>
        new(featureId, null, "Фича " + featureId, "builtin-full-cycle", "builtin-full-cycle",
            ["qa"], "model", 1_700_000_000_000);

    private static Func<StoredMessage, bool> ByFeature(string featureId) =>
        m => m is StoredFeatureWorkflowConfirmedMessage c && c.FeatureId == featureId;

    private async Task<List<StoredFeatureWorkflowConfirmedMessage>> StoredCardsAsync(Fixture f) =>
        (await _history.LoadAsync(f.Chat.ClaudeSessionId ?? f.Chat.Id))
            .OfType<StoredFeatureWorkflowConfirmedMessage>().ToList();

    private List<FeatureWorkflowConfirmedMessage> LiveCards() =>
        _broadcaster.Session.Select(t => t.Message).OfType<FeatureWorkflowConfirmedMessage>().ToList();

    private void ClearAccumulator(string sessionId)
    {
        var entriesField = typeof(SessionManager).GetProperty("_sessions",
            System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic);
        var entries = (System.Collections.IDictionary)entriesField!.GetValue(_sessions)!;
        var entry = entries[sessionId]!;
        var accProp = entry.GetType().GetField("Accumulator")!;
        accProp.SetValue(entry, null);
    }

    // Гейт оси владельца: переключаемый, вне своего ключа — всегда false (тест не включает чужую ось).
    private sealed class FlagGate : ClaudeHomeServer.Services.Composition.IFeatureFlagGate
    {
        public bool On;
        public bool IsEnabled(string userId, string key) =>
            On && key == FeatureFlagKeys.FeatureWorkflowAutoConfirm;
    }

    // Управляемый стор истории: Yield между Load и Save (реальная гонка — два доставщика
    // действительно переплетаются) + ошибка SaveAsync по команде теста + барьер «запись
    // спросили» для ожидания события, а не паузы.
    private sealed class ControllableHistoryService : ChatHistoryService
    {
        private TaskCompletionSource? _saveRequested;

        public bool FailNextSave;

        public ControllableHistoryService(IConfiguration config) : base(config) { }

        public TaskCompletionSource ArmSave() =>
            _saveRequested = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        public override async Task<List<StoredMessage>> LoadAsync(string claudeSessionId)
        {
            var result = await base.LoadAsync(claudeSessionId);
            await Task.Yield();
            return result;
        }

        public override async Task SaveAsync(string claudeSessionId, List<StoredMessage> messages)
        {
            _saveRequested?.TrySetResult();
            if (FailNextSave) throw new IOException("тест: диск отказался писать историю");
            await base.SaveAsync(claudeSessionId, messages);
        }
    }
}
