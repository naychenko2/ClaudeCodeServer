using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Sessions;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Services;

// Идемпотентная внеходовая запись карточки (AppendStoredOnceAsync, B2, разрез 6c51a42a §4):
// Added — пишет и затем вещает ровно один раз; Duplicate — ни записи, ни живой ленты;
// NotFound — ничего не создаёт; ошибка SaveAsync — доходит вызывающему, живой ленты нет.
// Матрица прогоняется для АКТИВНОГО чата (через аккумулятор) и для ХОЛОДНОГО (дисковая ветка
// под _falPersistLock): обе ветки обязаны давать одно и то же — вызывающий о ветке не знает.
public class SessionHistoryAppendStoredOnceTests : IDisposable
{
    private readonly string _dir;
    private readonly SessionCoreTestHost _host;
    private readonly SessionManager _sessions;
    private readonly UserStore _users;
    private readonly ProjectManager _projects;
    private readonly TestSessionBroadcaster _broadcaster;
    private readonly ControllableHistoryService _history;

    private const long Ts = 1_700_000_000_000;

    public SessionHistoryAppendStoredOnceTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "append_once_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);

        // Управляемый ChatHistoryService: та же вставка Yield между Load и Save, что у
        // FalPersistLockDedupTests (реальная гонка), плюс включаемая по тесту ошибка SaveAsync.
        _host = SessionCoreTestHost.Build(_dir, s =>
            s.AddSingleton<ChatHistoryService>(sp =>
                new ControllableHistoryService(sp.GetRequiredService<IConfiguration>())));

        _sessions = _host.Manager;
        _users = _host.Services.GetRequiredService<UserStore>();
        _projects = _host.Services.GetRequiredService<ProjectManager>();
        _broadcaster = (TestSessionBroadcaster)_host.Services.GetRequiredService<ISessionBroadcaster>();
        _history = (ControllableHistoryService)_host.Services.GetRequiredService<ChatHistoryService>();
    }

    public void Dispose()
    {
        _host.Dispose();
        try { Directory.Delete(_dir, recursive: true); } catch { /* уборка best-effort */ }
    }

    // ── Added ────────────────────────────────────────────────────────────────────────

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Added_ПишетРовноОднуКарточкуИВещаетОдинРаз(bool active)
    {
        var chat = await NewChatAsync("added-" + (active ? "active" : "cold"), active);

        (await _sessions.AppendStoredOnceAsync(chat.Id, Card("f-add"), Live("f-add"), ByFeature("f-add")))
            .Should().Be(AppendStoredOnceResult.Added);

        var stored = (await StoredCardsOfAsync(chat)).Should().ContainSingle().Which;
        stored.FeatureId.Should().Be("f-add");
        stored.TemplateId.Should().Be("builtin-full-cycle");
        stored.ConfirmationSource.Should().Be("model");
        stored.Timestamp.Should().Be(Ts);

        // Живая пара — ровно одна, в тот же чат и с тем же составом, что у записанной карточки.
        var live = _broadcaster.Session.Select(t => t.Message).OfType<FeatureWorkflowConfirmedMessage>()
            .Should().ContainSingle().Which;
        live.SessionId.Should().Be(chat.Id);
        live.FeatureId.Should().Be("f-add");
        live.Timestamp.Should().Be(Ts);
    }

    // Дедуп — по структурному ключу предиката, а не по типу карточки: другая фича — не дубль.
    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task ДругойFeatureId_НеСчитаетсяДублем(bool active)
    {
        var chat = await NewChatAsync("other-" + (active ? "active" : "cold"), active);

        (await _sessions.AppendStoredOnceAsync(chat.Id, Card("f-1"), Live("f-1"), ByFeature("f-1")))
            .Should().Be(AppendStoredOnceResult.Added);
        (await _sessions.AppendStoredOnceAsync(chat.Id, Card("f-2"), Live("f-2"), ByFeature("f-2")))
            .Should().Be(AppendStoredOnceResult.Added);

        (await StoredCardsOfAsync(chat)).Select(c => c.FeatureId).Should().BeEquivalentTo(["f-1", "f-2"]);
        _broadcaster.Session.Select(t => t.Message).OfType<FeatureWorkflowConfirmedMessage>()
            .Should().HaveCount(2);
    }

    // ── Duplicate ────────────────────────────────────────────────────────────────────

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Duplicate_ТотЖеFeatureId_НиЗаписиНиЖивойЛенты(bool active)
    {
        var chat = await NewChatAsync("dup-" + (active ? "active" : "cold"), active);

        (await _sessions.AppendStoredOnceAsync(chat.Id, Card("f-dup"), Live("f-dup"), ByFeature("f-dup")))
            .Should().Be(AppendStoredOnceResult.Added);
        _broadcaster.Clear();

        // Это подтверждение уже сделанной доставки (после краха процесса между записью и sent),
        // а не вторая карточка: история не меняется, живой ленты нет.
        (await _sessions.AppendStoredOnceAsync(chat.Id, Card("f-dup"), Live("f-dup"), ByFeature("f-dup")))
            .Should().Be(AppendStoredOnceResult.Duplicate);

        (await StoredCardsOfAsync(chat)).Should().ContainSingle();
        _broadcaster.Session.Should().BeEmpty("duplicate не вещает: вторая карточка была бы дублем в ленте");
    }

    // ── NotFound ─────────────────────────────────────────────────────────────────────

    [Fact]
    public async Task NotFound_НетТакогоЧата_НичегоНеСоздано()
    {
        var missing = "chat-" + Guid.NewGuid().ToString("N");

        (await _sessions.AppendStoredOnceAsync(missing, Card("f-none"), Live("f-none"), ByFeature("f-none")))
            .Should().Be(AppendStoredOnceResult.NotFound);

        _history.SaveCalls.Should().Be(0, "несуществующему чату писать некуда");
        _broadcaster.Session.Should().BeEmpty();
        Directory.Exists(Path.Combine(_dir, "sessions", missing)).Should().BeFalse();
    }

    // ── Ошибка записи ────────────────────────────────────────────────────────────────

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task ОшибкаSaveAsync_ДоходитВызывающему_ЖивойЛентыНет(bool active)
    {
        var chat = await NewChatAsync("fail-" + (active ? "active" : "cold"), active);
        _history.FailNextSave = true;

        // Гасить её нельзя (в отличие от AppendStoredAsync): вызывающий обязан вернуть отчёт
        // в очередь, а не считать карточку доставленной.
        var ex = await Record.ExceptionAsync(() =>
            _sessions.AppendStoredOnceAsync(chat.Id, Card("f-fail"), Live("f-fail"), ByFeature("f-fail")));
        ex.Should().BeOfType<IOException>();

        _broadcaster.Session.Should().BeEmpty("несохранившаяся карточка в эфир не уходит");
        _history.FailNextSave = false;

        if (active)
        {
            // Ветка активного чата: карточка осталась в ленте аккумулятора (её заберёт на диск
            // следующий снимок), поэтому повтор — Duplicate, а не второй экземпляр.
            (await _sessions.AppendStoredOnceAsync(chat.Id, Card("f-fail"), Live("f-fail"), ByFeature("f-fail")))
                .Should().Be(AppendStoredOnceResult.Duplicate);
            (await _sessions.GetHistoryAsync(chat.Id)).OfType<StoredFeatureWorkflowConfirmedMessage>()
                .Should().ContainSingle();
        }
        else
        {
            // Дисковая ветка: неудачная попытка не оставила ничего на диске — повтор пишет.
            (await StoredCardsOfAsync(chat)).Should().BeEmpty();
            (await _sessions.AppendStoredOnceAsync(chat.Id, Card("f-fail"), Live("f-fail"), ByFeature("f-fail")))
                .Should().Be(AppendStoredOnceResult.Added);
            (await StoredCardsOfAsync(chat)).Should().ContainSingle();
        }
    }

    // ── Помощники ────────────────────────────────────────────────────────────────────

    private async Task<Session> NewChatAsync(string tag, bool active)
    {
        var user = _users.Add("ao-" + tag, "pw-123456", "user");
        var projDir = Directory.CreateDirectory(Path.Combine(_dir, "proj_" + tag)).FullName;
        var project = _projects.Create("AO " + tag, projDir, user.Id, user.Username);
        var chat = await _sessions.CreateAsync(project.Id, ClaudeMode.Auto, resumeSessionId: "cs-" + tag);
        // Холодный чат: без аккумулятора запись идёт дисковой веткой под _falPersistLock —
        // тем путём, который сериализует параллельные записи истории.
        if (!active) ClearAccumulator(chat.Id);
        return chat;
    }

    // Карточки с диска: и для активного, и для холодного чата — по ключу истории.
    private async Task<List<StoredFeatureWorkflowConfirmedMessage>> StoredCardsOfAsync(Session chat) =>
        (await _history.LoadAsync(chat.ClaudeSessionId ?? chat.Id))
            .OfType<StoredFeatureWorkflowConfirmedMessage>().ToList();

    private static StoredFeatureWorkflowConfirmedMessage Card(string featureId) => new()
    {
        FeatureId = featureId,
        FeatureTitle = "Фича " + featureId,
        TemplateId = "builtin-full-cycle",
        TemplateName = "Полный цикл",
        Skipped = [],
        ConfirmationSource = "model",
        Timestamp = Ts,
    };

    private static FeatureWorkflowConfirmedMessage Live(string featureId) =>
        new(featureId, null, "Фича " + featureId, "builtin-full-cycle", "Полный цикл", [], "model", Ts);

    private static Func<StoredMessage, bool> ByFeature(string featureId) =>
        m => m is StoredFeatureWorkflowConfirmedMessage c && c.FeatureId == featureId;

    // Сбрасывает Accumulator у записи SessionEntry (тот же приём, что у FalPersistLockDedupTests):
    // без него CreateAsync инициализирует аккумулятор, и тест шёл бы не по дисковой ветке.
    private void ClearAccumulator(string sessionId)
    {
        var entriesField = typeof(SessionManager).GetProperty("_sessions",
            System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic);
        var entries = (System.Collections.IDictionary)entriesField!.GetValue(_sessions)!;
        var entry = entries[sessionId]!;
        var accProp = entry.GetType().GetField("Accumulator")!;
        accProp.SetValue(entry, null);
    }

    // Управляемый стор истории: Yield между Load и Save (реальная гонка, как в
    // YieldingChatHistoryService) + ошибка SaveAsync по команде теста.
    private sealed class ControllableHistoryService : ChatHistoryService
    {
        public int SaveCalls;
        public bool FailNextSave;

        public ControllableHistoryService(IConfiguration config) : base(config) { }

        public override async Task<List<StoredMessage>> LoadAsync(string claudeSessionId)
        {
            var result = await base.LoadAsync(claudeSessionId);
            await Task.Yield();
            return result;
        }

        public override async Task SaveAsync(string claudeSessionId, List<StoredMessage> messages)
        {
            SaveCalls++;
            if (FailNextSave) throw new IOException("тест: диск отказался писать историю");
            await base.SaveAsync(claudeSessionId, messages);
        }
    }
}
