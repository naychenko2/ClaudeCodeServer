using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// MCP-канал wire-поля inheritance (дефект eb8856f6, эпик 95956633): personas_create и
// personas_update Kestrel-тулсета принимают {"role": true|false, "avatar": true|false}
// и возвращают признак в карточке персоны. Кросс-канальная пара к PersonaInheritanceWireRestTests:
// каждый источник ставится и снимается НЕЗАВИСИМО, вернуть к «как у специальности» можно
// через API. Без поля поведение прежнее (дефолт по зоне при создании).
[Trait("Category", "Host")]
public class PersonaInheritanceWireMcpTests : IClassFixture<PersonaInheritanceWireMcpTests.Hosts>
{
    // Хост на КЛАСС (храповик HostPerClassRatchetGuardTests): каждый тест заводит
    // свои проект и чат — общего изменяемого состояния нет
    public sealed class Hosts : TestWebApplicationFactory;

    private readonly Hosts _factory;

    public PersonaInheritanceWireMcpTests(Hosts hosts) => _factory = hosts;

    private async Task<(string ProjectId, string SessionId)> ProjectChatAsync()
    {
        var client = _factory.CreateAuthenticatedClient();
        // rootPath уникален на вызов: хост класса общий (IClassFixture), повтор одного
        // и того же пути проект-созданием отсекается
        var project = await client.PostAsJsonAsync("/api/projects",
            new { name = $"pinc-{Guid.NewGuid():N}", createDirectory = true,
                  rootPath = Path.Combine(_factory.TempDir, $"pinc_root_{Guid.NewGuid():N}") });
        project.EnsureSuccessStatusCode();
        var projectId = JsonSerializer.Deserialize<JsonElement>(
            await project.Content.ReadAsStringAsync()).GetProperty("id").GetString()!;
        var session = await client.PostAsJsonAsync($"/api/projects/{projectId}/sessions",
            new { mode = "acceptEdits" });
        session.EnsureSuccessStatusCode();
        var sessionId = JsonSerializer.Deserialize<JsonElement>(
            await session.Content.ReadAsStringAsync()).GetProperty("id").GetString()!;
        return (projectId, sessionId);
    }

    // Вызов «от лица чата» (заголовок X-Caller-Session-Id — как у настоящего CLI-клиента):
    // без него рамка хода fail-closed Narrow, manage-модуль персон из чата проекта закрыт
    private async Task<JsonElement> CallAsync(string sessionId, string tool, object args)
    {
        var request = new HttpRequestMessage(HttpMethod.Post, $"/mcp/personas/{sessionId}")
        {
            Content = new StringContent(JsonSerializer.Serialize(new
            {
                jsonrpc = "2.0", id = 1, method = "tools/call",
                @params = new { name = tool, arguments = args },
            }), Encoding.UTF8, "application/json"),
        };
        request.Headers.TryAddWithoutValidation("X-Caller-Session-Id", sessionId);
        var resp = await _factory.CreateAuthenticatedClient().SendAsync(request);
        resp.EnsureSuccessStatusCode();
        var body = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync());
        var result = body.GetProperty("result");
        var text = result.GetProperty("content").EnumerateArray()
            .First().GetProperty("text").GetString()!;
        try
        {
            return JsonSerializer.Deserialize<JsonElement>(text);
        }
        catch (JsonException ex)
        {
            // Не-JSON ответ тулсета — текстовый отказ (Deny): показываем его в падении
            throw new InvalidOperationException($"Тулсет {tool} вернул не JSON: {text}", ex);
        }
    }

    [Fact]
    public async Task Create_WirePriznakamiUpdate_VozvratKNasledovaniyu_Rabotaut()
    {
        var (projectId, sessionId) = await ProjectChatAsync();

        // create: своя роль явно + wire-флаги role=false, AVATAR=false. avatar=false
        // — различитель wire-поля создания: дефолт по зоне дал бы avatar=true, и
        // явной ролью аватар-флаг не снимается. voice:"" — explicit «без голоса»,
        // чтобы подбор голоса не добавлял к ответу текстовый хвост
        var created = await CallAsync(sessionId, "personas_create", new
        {
            name = "Иллюстратор",
            scope = "project",
            projectId,
            specialty = "designer",
            role = "Иллюстратор",
            voice = "",
            autoBindings = false,
            inheritance = new { role = false, avatar = false },
        });

        created.GetProperty("inheritance").GetProperty("role").GetBoolean().Should().BeFalse(
            "wire-поле MCP-создания сохранено, дефолт по зоне переопределён");
        created.GetProperty("inheritance").GetProperty("avatar").GetBoolean().Should().BeFalse(
            "wire-поле создания дошло: дефолт по зоне — avatar=true, без поля было бы true");
        created.GetProperty("role").GetString().Should().Be("Иллюстратор");
        var personaId = created.GetProperty("id").GetString()!;

        // Отображение (personas_get): флаг роли снят — своя роль, не подпись специальности
        var got = await CallAsync(sessionId, "personas_get", new { id = personaId });
        got.GetProperty("role").GetString().Should().Be("Иллюстратор",
            "role=false — отображаемая роль собственная, «Дизайнер» не подставляется");

        // update: вернуть роль к «как у специальности» — патч только по роли,
        // независимый источник (avatar=false) патчем не тронут
        var updated = await CallAsync(sessionId, "personas_update", new
        {
            id = personaId,
            inheritance = new { role = true },
        });
        updated.GetProperty("inheritance").GetProperty("role").GetBoolean().Should().BeTrue(
            "явный патч флага возвращает источник и при сохранённой своей роли");
        updated.GetProperty("inheritance").GetProperty("avatar").GetBoolean().Should().BeFalse(
            "независимый источник не тронут патчем другого");

        // Отображение после возврата: роль — снова подпись специальности
        var after = await CallAsync(sessionId, "personas_get", new { id = personaId });
        after.GetProperty("role").GetString().Should().Be("Дизайнер",
            "флаг роли возвращён к наследованию — отображается подпись специальности");

        // update: различитель wire-поля обновления — avatar-патч true; без проброса
        // в сервис патч слился бы в «не менять» и аватар остался бы false
        var reAvatared = await CallAsync(sessionId, "personas_update", new
        {
            id = personaId,
            inheritance = new { avatar = true },
        });
        reAvatared.GetProperty("inheritance").GetProperty("avatar").GetBoolean().Should().BeTrue(
            "wire-поле MCP-обновления дошло до сервиса: патч пофлаговый");
        reAvatared.GetProperty("inheritance").GetProperty("role").GetBoolean().Should().BeTrue(
            "независимый источник не тронут патчем другого");
    }

    [Fact]
    public async Task Create_BezPriznaka_DefoltPoZonePrezhniy()
    {
        var (projectId, sessionId) = await ProjectChatAsync();

        // Вызовы прежних клиентов (без поля inheritance) не меняются: проектная персона
        // наследует оба источника по умолчанию
        var created = await CallAsync(sessionId, "personas_create", new
        {
            name = "ПоУмолчанию",
            scope = "project",
            projectId,
            specialty = "designer",
            voice = "",
            autoBindings = false,
        });

        created.GetProperty("inheritance").GetProperty("role").GetBoolean().Should().BeTrue();
        created.GetProperty("inheritance").GetProperty("avatar").GetBoolean().Should().BeTrue();
    }
}