using System.IdentityModel.Tokens.Jwt;
using System.Net.Http.Json;
using System.Security.Claims;
using System.Text.Json;
using ClaudeHomeServer.Hubs;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Access;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.AspNetCore.SignalR;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Moq;

namespace ClaudeHomeServer.Tests.Services;

/// <summary>
/// W1-FLAG: флаг mid-turn-steering — ось ВЛАДЕЛЬЦА чата. Резолв стоит в хабе (единственная
/// точка ручного ввода, разрез 19ca5ac6 п. 8), а не в ядре приёма, и берётся по
/// ResolveOwnerId, а не по id вызывающего: в общем проекте о чате владельца решает его
/// override, а не override участника.
/// Идём настоящим хабом: экземпляр SessionHub с боевыми сервисами хоста (те же singleton-ы,
/// что резолвит SignalR на вызове метода) и соединением участника — тот же образец, что
/// MakeHubFor в SessionManagerHierarchyTests.MessageAuthor. Единственная подмена — логгер:
/// записывающий стоик, чтобы видеть фактический вердикт резолва (allow и id владельца)
/// внутри боевого SendMessage; в проде это обычный логгер хоста.
/// Исход отправки — прежний ("started"): ядро параметр allowMidTurnSteering ещё не читает
/// (его читает W2-INTAKE), поведение не меняется. Тесты краснеют на подмене резолва:
/// override вызывающего во всех тестах противоположен override владельца, поэтому
/// «по вызывающему» дало бы обратный allow в обоих.
/// </summary>
[Trait("Category", "Host")]
public class SessionHubSteeringGateTests : IClassFixture<SessionHubSteeringGateTests.Hosts>
{
    // Хост на КЛАСС (храповик HostPerClassRatchetGuardTests): поднимается один раз в фикстуре,
    // живёт до конца класса. Конфигурация одна: рубильник общих проектов (общий проект нужен,
    // чтобы вызывающий был не владельцем).
    public sealed class Hosts : TestWebApplicationFactory
    {
        public Hosts() => ExtraConfig[SharedProjectsGate.SwitchKey] = "true";
    }

    private readonly Hosts _hosts;

    public SessionHubSteeringGateTests(Hosts hosts) => _hosts = hosts;

    private static string IdOf(JsonElement e) => e.GetProperty("id").GetString()!;

    private string IdOf(string username) =>
        _hosts.Services.GetRequiredService<UserStore>().FindByUsername(username)!.Id;

    /// <summary>Проект владельца с чатом; второй пользователь — участник (editor): он может
    /// вести ход в чужом общем чате, но не является его владельцем.</summary>
    private async Task<string> SharedChatAsync()
    {
        foreach (var c in new[]
        {
            _hosts.CreateAuthenticatedClient(),
            _hosts.CreateAuthenticatedClient(
                TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword),
        })
            (await c.PutAsJsonAsync("/api/feature-flags/shared-projects", new { enabled = true })).EnsureSuccessStatusCode();
        var tag = Guid.NewGuid().ToString("N")[..8];

        var owner = _hosts.CreateAuthenticatedClient();
        var project = await owner.PostAsJsonAsync("/api/projects", new { name = $"Стиринг-гейт-{tag}" });
        project.EnsureSuccessStatusCode();
        var projectId = IdOf(await project.Content.ReadFromJsonAsync<JsonElement>());

        var chat = await owner.PostAsJsonAsync($"/api/projects/{projectId}/sessions", new { mode = "auto" });
        chat.EnsureSuccessStatusCode();
        var chatId = IdOf(await chat.Content.ReadFromJsonAsync<JsonElement>());

        _hosts.Services.GetRequiredService<ProjectManager>().SetMembers(projectId,
            [new ProjectMember
            {
                UserId = IdOf(TestWebApplicationFactory.SecondUsername),
                Role = ProjectRole.Editor,
                AddedBy = IdOf(TestWebApplicationFactory.TestUsername),
            }]);
        return chatId;
    }

    /// <summary>Настоящий хаб с боевыми сервисами хоста и соединением указанного
    /// пользователя; логгер — записывающий стоик (видит фактический вердикт резолва).</summary>
    private SessionHub MakeHubFor(string userId)
    {
        var context = new Mock<HubCallerContext>();
        context.Setup(c => c.ConnectionId).Returns("conn-" + userId);
        context.Setup(c => c.User).Returns(new ClaimsPrincipal(new ClaimsIdentity(
            [new Claim(JwtRegisteredClaimNames.Sub, userId)])));

        var log = new LogSink();
        _logs.Add(log);
        return new SessionHub(
            _hosts.Services.GetRequiredService<SessionManager>(),
            _hosts.Services.GetRequiredService<ProjectManager>(),
            _hosts.Services.GetRequiredService<IProjectAccess>(),
            null!, null!, null!,
            new UserConnectionRegistry(),
            log,
            _hosts.Services.GetRequiredService<FeatureFlagService>())
        {
            Context = context.Object,
        };
    }

    private readonly List<LogSink> _logs = [];

    /// <summary>Строка вердикта резолва из журнала хаба: одна и ровно одна на вызов.</summary>
    private string VerdictLine() =>
        _logs.SelectMany(l => l.Snapshot()).Should()
            .ContainSingle(l => l.Contains("mid-turn-steering:"))
            .Which;

    // ─── owner override=true, участник без override → allow=true, по id владельца ───

    [Fact]
    public async Task ФлагВладельцаИстинный_РезолвПоВладельцу_ИсходОтправкиПрежний()
    {
        var chatId = await SharedChatAsync();
        var ownerId = IdOf(TestWebApplicationFactory.TestUsername);
        _hosts.Services.GetRequiredService<UserStore>()
            .SetFeatureFlag(ownerId, FeatureFlagKeys.MidTurnSteering, true);
        // У вызывающего (участника) override нет — его эффективное значение false

        var hub = MakeHubFor(IdOf(TestWebApplicationFactory.SecondUsername));
        var outcome = await hub.SendMessage(chatId, "уточнение в идущий ход");

        outcome.Should().Be("started", "ядро ещё не читает allowMidTurnSteering: исход не меняется");
        var line = VerdictLine();
        line.Should().Contain($"owner={ownerId}", "резолв — по владельцу чата, не по id соединения");
        line.Should().Contain("allow=True", "override владельца истинный → вердикт истинный");
    }

    // ─── owner override=false, участник override=true → всё равно allow=false ───

    [Fact]
    public async Task ФлагВладельцаЛожныйПриИстинномУУчастника_РезолвВсёРавноПоВладельцу()
    {
        var chatId = await SharedChatAsync();
        var ownerId = IdOf(TestWebApplicationFactory.TestUsername);
        _hosts.Services.GetRequiredService<UserStore>()
            .SetFeatureFlag(IdOf(TestWebApplicationFactory.SecondUsername), FeatureFlagKeys.MidTurnSteering, true);
        // У владельца override нет — его эффективное значение false (дефолт каталога)

        var hub = MakeHubFor(IdOf(TestWebApplicationFactory.SecondUsername));
        var outcome = await hub.SendMessage(chatId, "уточнение от участника");

        outcome.Should().Be("started", "и здесь исход прежний: flag dark, поведение не меняется");
        var line = VerdictLine();
        line.Should().Contain($"owner={ownerId}", "резолв — по владельцу, даже когда зовёт участник с включённым флагом");
        line.Should().Contain("allow=False", "override участника не решает о чате владельца");
    }

    // Стоик журнала хаба: читает все уровни (вердикт пишется Debug), форматированные строки
    // оставляет как их печатает хост.
    private sealed class LogSink : ILogger<SessionHub>
    {
        private readonly List<string> _entries = [];

        public IReadOnlyList<string> Snapshot()
        {
            lock (_entries) return [.. _entries];
        }

        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;

        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception,
            Func<TState, Exception?, string> formatter)
        {
            lock (_entries) _entries.Add(formatter(state, exception));
        }
    }
}
