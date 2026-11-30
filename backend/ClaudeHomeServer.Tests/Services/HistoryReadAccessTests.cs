using System.Net;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Access;
using ClaudeHomeServer.Services.Sessions;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Services;

/// <summary>
/// Доступ к чтению истории поверх read-only LRU (волна 2, H3): холодная ветка
/// GetHistoryAsync теперь идёт через кэш ChatHistoryService, и это не должно открыть
/// никому ничего лишнего — гейт доступа стоит ДО кэша, кэш ключуется csid и не знает
/// про владельца. Взрослому: свой чат вне проекта и своего проекта — 200 (и из кэша —
/// тем же содержимым), чужой приватный — прежний 404; участнику общего проекта — 200,
/// как раньше; ребёнку чужой чат — прежний 404 chat_not_found.
/// </summary>
[Trait("Category", "Host")]
public class HistoryReadAccessTests : IClassFixture<TestWebApplicationFactory>
{
    private readonly TestWebApplicationFactory factory;

    public HistoryReadAccessTests(TestWebApplicationFactory factory)
    {
        // Рубильник общих проектов нужен тесту участника: без него доступ к общему
        // проекту закрыт (SharedProjectsGate). Ставится до первого билда хоста.
        factory.ExtraConfig[SharedProjectsGate.SwitchKey] = "true";
        this.factory = factory;
    }

    private SessionManager Sessions => factory.Services.GetRequiredService<SessionManager>();
    private SessionStore Store => factory.Services.GetRequiredService<SessionStore>();
    private UserStore Users => factory.Services.GetRequiredService<UserStore>();
    private ProjectManager Projects => factory.Services.GetRequiredService<ProjectManager>();
    private ChatHistoryService History => factory.Services.GetRequiredService<ChatHistoryService>();

    private string AdminId => Users.FindByUsername(TestWebApplicationFactory.TestUsername)!.Id;
    private string SecondId => Users.FindByUsername(TestWebApplicationFactory.SecondUsername)!.Id;

    private HttpClient Admin() => factory.CreateAuthenticatedClient();
    private HttpClient Second() =>
        factory.CreateAuthenticatedClient(TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);

    // Холодный чат с историей на диске — тот, для которого в H3 изменилась ветка чтения.
    // Созданный фасадом чат НЕ холоден: StartNewSessionAsync заводит запись с живым
    // аккумулятором, и он затенил бы файл. Снимаем аккумулятор и процесс с записи —
    // то же состояние, в котором LoadSessions оставляет запись после рестарта сервера.
    // Ключ истории — id чата (HistoryKeyOf до первого ответа агента).
    private async Task<string> ColdChatWithHistoryAsync(string ownerId, string? projectId)
    {
        var chat = projectId is null
            ? await Sessions.CreateChatAsync(ownerId, ClaudeMode.Auto, name: "Холодный чат")
            : await Sessions.CreateAsync(projectId, ClaudeMode.Auto, name: "Холодный чат", createdByUserId: ownerId);
        await History.SaveAsync(chat.Id, [new StoredUserMessage("холодная-реплика"), new StoredTextMessage("ответ")]);
        Store.Sessions[chat.Id].Accumulator = null;
        Store.Sessions[chat.Id].Process = null;
        return chat.Id;
    }

    private static async Task AssertHistoryAsync(HttpClient client, string url, string what)
    {
        var resp = await client.GetAsync(url);
        resp.StatusCode.Should().Be(HttpStatusCode.OK, what);
        (await resp.Content.ReadAsStringAsync()).Should().Contain("холодная-реплика",
            $"{what}: холодное чтение через LRU отдаёт то же содержимое");
    }

    private static async Task AssertNotFoundAsync(HttpClient client, string url, string what)
    {
        var resp = await client.GetAsync(url);
        resp.StatusCode.Should().Be(HttpStatusCode.NotFound, what);
    }

    // Чат вне проекта: автор читает свою холодную историю (и повторно — из снимка),
    // другой пользователь — прежний 404: снимок в кэше чат не открывает.
    [Fact]
    public async Task ЧатВнеПроекта_АвторуИстория_ЧужомуНет()
    {
        var id = await ColdChatWithHistoryAsync(AdminId, projectId: null);

        await AssertHistoryAsync(Admin(), $"/api/chats/{id}/history", "первое холодное чтение автора");
        await AssertHistoryAsync(Admin(), $"/api/chats/{id}/history", "второе чтение (из снимка) — то же содержимое");
        await AssertNotFoundAsync(Second(), $"/api/chats/{id}/history",
            "чужой приватный чат: доступ отказан до кэша, разделяемый снимок его не открывает");
    }

    // Проектный приватный чат: автору — 200, не-участнику — неотличимый 404 (прежний
    // контракт GetAccessible на ручке истории).
    [Fact]
    public async Task ПриватныйПроектныйЧат_АвторуИстория_ЧужомуНет()
    {
        Users.FindByUsername(TestWebApplicationFactory.SecondUsername)!.ChildMode = null;
        var admin = Users.FindByUsername(TestWebApplicationFactory.TestUsername)!;
        var project = Projects.Create($"Приватный-{Guid.NewGuid():N}", null, AdminId, admin.Username);
        var id = await ColdChatWithHistoryAsync(AdminId, project.Id);

        await AssertHistoryAsync(Admin(), $"/api/projects/{project.Id}/sessions/{id}/history", "автор своего проекта");
        await AssertNotFoundAsync(Second(), $"/api/projects/{project.Id}/sessions/{id}/history",
            "чужой приватный проект — неотличим от «нет такого»");
    }

    // Участник общего проекта (Reader + флаг + рубильник) читает историю чата владельца —
    // как до H3: путь видимости тот же, кэш под ним.
    [Fact]
    public async Task УчастникОбщегоПроекта_ЧитаетИсториюКакРаньше()
    {
        Users.FindByUsername(TestWebApplicationFactory.SecondUsername)!.ChildMode = null;
        var admin = Users.FindByUsername(TestWebApplicationFactory.TestUsername)!;
        var project = Projects.Create($"Общий-{Guid.NewGuid():N}", null, AdminId, admin.Username);
        Projects.SetMembers(project.Id,
            [new ProjectMember { UserId = SecondId, Role = ProjectRole.Reader, AddedBy = AdminId }]);
        Users.SetFeatureFlag(SecondId, FeatureFlagKeys.SharedProjects, true);
        var id = await ColdChatWithHistoryAsync(AdminId, project.Id);

        await AssertHistoryAsync(Second(), $"/api/projects/{project.Id}/sessions/{id}/history",
            "участник-читатель общего проекта");
    }

    // Ребёнку чужой чат на ручке истории — прежний 404 chat_not_found (гейт владения
    // и ChildSpace — до чтения; кэш их не обходит).
    [Fact]
    public async Task РебёнкуЧужаяИстория_404_ChatNotFound()
    {
        var id = await ColdChatWithHistoryAsync(AdminId, projectId: null);
        Users.FindByUsername(TestWebApplicationFactory.SecondUsername)!.ChildMode = new ChildProfile
        {
            Enabled = true,
            TutorPersonaId = "tutor",
            ProviderKey = "key",
            Model = "sonnet",
        };

        var resp = await Second().GetAsync($"/api/chats/{id}/history");
        resp.StatusCode.Should().Be(HttpStatusCode.NotFound, "чужой чат ребёнку");
        (await resp.Content.ReadAsStringAsync()).Should().Contain("chat_not_found");

        Users.FindByUsername(TestWebApplicationFactory.SecondUsername)!.ChildMode = null;
    }
}
