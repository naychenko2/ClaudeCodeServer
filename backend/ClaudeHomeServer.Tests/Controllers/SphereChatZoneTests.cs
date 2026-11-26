using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Sessions;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Controllers;

// B4 «Сфер»: персона сферы не ведёт чат и не становится собеседником в проекте вне своей сферы — 400.
[Trait("Category", "Host")]
public class SphereChatZoneTests : IClassFixture<SphereChatZoneTests.Hosts>
{
    // Хост на КЛАСС, а не на тест. Сферу, проекты и персон каждый тест заводит свои (новая
    // группа проектов с уникальным id), перечислений «всех» нет; флаг spheres владельца —
    // единственное общее состояние, его выставляет ArrangeAsync в начале каждого теста
    public sealed class Hosts : TestWebApplicationFactory;

    private readonly TestWebApplicationFactory _factory;
    private readonly HttpClient _client;

    public SphereChatZoneTests(Hosts hosts)
    {
        _factory = hosts;
        _client = _factory.CreateAuthenticatedClient();
    }

    private T Svc<T>() where T : notnull => _factory.Services.GetRequiredService<T>();

    private string OwnerId => Svc<UserStore>().FindByUsername(TestWebApplicationFactory.TestUsername)!.Id;

    private static async Task<string> IdOf(HttpResponseMessage resp)
    {
        resp.EnsureSuccessStatusCode();
        return (await resp.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;
    }

    private async Task<string> CreateProjectAsync(string? groupId = null) =>
        await IdOf(await _client.PostAsJsonAsync("/api/projects", new { name = $"chat-{Guid.NewGuid():N}", groupId }));

    private async Task<(string In, string Outside, Persona Persona)> ArrangeAsync()
    {
        (await _client.PutAsJsonAsync($"/api/feature-flags/{FeatureFlagKeys.Spheres}", new { enabled = true }))
            .EnsureSuccessStatusCode();
        var sphere = await IdOf(await _client.PostAsJsonAsync("/api/project-groups", new { name = "чаты", color = "#D97757" }));
        var inside = await CreateProjectAsync(sphere);
        var outside = await CreateProjectAsync();
        var persona = Svc<PersonaManager>().Create(
            OwnerId, "Сферная", null, null, null, null, null, PersonaScope.Sphere, null, null, null, false);
        persona.SphereId = sphere;
        return (inside, outside, persona);
    }

    [Fact]
    public async Task ЧатСПерсонойСферы_ПроектВнеСферы_400()
    {
        var (inside, outside, persona) = await ArrangeAsync();

        var bad = await _client.PostAsJsonAsync($"/api/personas/{persona.Id}/chats", new { projectId = outside });
        var none = await _client.PostAsJsonAsync($"/api/personas/{persona.Id}/chats", new { });
        var ok = await _client.PostAsJsonAsync($"/api/personas/{persona.Id}/chats", new { projectId = inside });

        bad.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        none.StatusCode.Should().Be(HttpStatusCode.BadRequest, "у чата вне проекта зоны сферы нет");
        ok.StatusCode.Should().Be(HttpStatusCode.OK);
    }

    [Fact]
    public async Task СменаСобеседника_ПерсонаСферыВПроектеВнеСферы_400()
    {
        var (inside, outside, persona) = await ArrangeAsync();
        var plain = Svc<PersonaManager>().Create(
            OwnerId, "Обычная", null, null, null, null, null, PersonaScope.Global, null, null, null, false);
        var chatOutside = await IdOf(await _client.PostAsJsonAsync($"/api/personas/{plain.Id}/chats", new { projectId = outside }));
        var chatInside = await IdOf(await _client.PostAsJsonAsync($"/api/personas/{plain.Id}/chats", new { projectId = inside }));

        var bad = await _client.PostAsJsonAsync($"/api/projects/{outside}/sessions/{chatOutside}/persona", new { personaId = persona.Id });
        var ok = await _client.PostAsJsonAsync($"/api/projects/{inside}/sessions/{chatInside}/persona", new { personaId = persona.Id });

        bad.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        ok.StatusCode.Should().Be(HttpStatusCode.OK);
    }

    [Fact]
    public async Task ГрупповойЧат_ПерсонаСферыВнеПроекта_400()
    {
        var (_, _, persona) = await ArrangeAsync();
        var plain = Svc<PersonaManager>().Create(
            OwnerId, "Обычная", null, null, null, null, null, PersonaScope.Global, null, null, null, false);

        var resp = await _client.PostAsJsonAsync("/api/chats/group", new { personaIds = new[] { plain.Id, persona.Id } });

        resp.StatusCode.Should().Be(HttpStatusCode.BadRequest);
    }

    [Fact]
    public async Task ВидимостьПерсоныСферы_ТолькоВПроектахСферы()
    {
        var (inside, outside, persona) = await ArrangeAsync();
        var sessions = Svc<SessionManager>();

        sessions.PersonaVisibleIn(persona, inside).Should().BeTrue();
        sessions.PersonaVisibleIn(persona, outside).Should().BeFalse();
    }

    // B5: проект вышел из сферы после начала чата — следующий ход не стартует: в ленте карточка
    // отказа с текстом причины, состояние чата не меняется (S-SRV-8: отказа-хода нет, Error —
    // про ход, которого не было)
    [Fact]
    public async Task ХодВПроектеВышедшемИзСферы_Отказ_КарточкаСТекстом_ПерсонаНеПодменяется()
    {
        var (inside, _, persona) = await ArrangeAsync();
        var chatId = await IdOf(await _client.PostAsJsonAsync($"/api/personas/{persona.Id}/chats", new { projectId = inside }));
        var sessions = Svc<SessionManager>();
        (await _client.PutAsJsonAsync($"/api/projects/{inside}", new { groupId = "" })).EnsureSuccessStatusCode();

        var outcome = await sessions.SendMessageAsync(chatId, "привет", []);

        // S-SRV-3: отказ ДО принятия реплики (live-рассылки и записи нет) — исход «refused».
        // По «started» клиент нарисовал бы баллон реплики, которой нет ни в ленте, ни в истории.
        outcome.Should().Be(SendUserOutcome.Refused, "реплика не принята в переписку");

        var session = sessions.GetById(chatId)!;
        // S-SRV-8 (дефект d9757dfd): отказ — про реплику, а не про ход: чат не переводится в Error
        // по кадрам карточки отказа. Прежний assertion держал именно это состояние и заставлял
        // клиента утверждать «Ошибка хода.» о ходе, которого не было.
        session.Status.Should().NotBe(SessionStatus.Error,
            "хода не было — ломать нечего: состояние чата остаётся тем, чем было до отказа");
        session.PersonaId.Should().Be(persona.Id, "собеседника молча не меняем");
        var history = await sessions.GetHistoryAsync(chatId);
        history.OfType<ClaudeHomeServer.Protocol.StoredUserMessage>().Should().BeEmpty(
            "отклонённая реплика в переписку не принята: в ленте — только карточка отказа");
        history.OfType<ClaudeHomeServer.Protocol.StoredErrorMessage>().Should()
            .ContainSingle(e => e.Text == $"{persona.Name} работает только в проектах сферы «чаты». Смените собеседника."
                && e.Action == "change-companion");
        // S-SRV-9 (дефект 49464d80): и здесь хода не было — result-записи «error» в истории нет:
        // по ней веб-морда после F5 показала бы вторую правду об отказе (плашку «ход завершился
        // с ошибкой» с «Повторить») рядом с этой карточкой.
        history.OfType<ClaudeHomeServer.Protocol.StoredResultMessage>().Should().BeEmpty(
            "карточка отказа — единственная правда об отказе");
        _factory.LlmAdapters.Adapters[chatId].SentMessages.Should().BeEmpty("ход в процесс не уходил");
    }

    // B5: исполнитель-персона сферы на задаче проекта, вышедшего из сферы, не стартует
    [Fact]
    public async Task ЗадачаВПроектеВышедшемИзСферы_ИсполнительОтклонён_ResultError()
    {
        var (inside, _, persona) = await ArrangeAsync();
        var tasks = Svc<ClaudeHomeServer.Services.Tasks.TaskManager>();
        var created = await _client.PostAsJsonAsync($"/api/projects/{inside}/tasks",
            new { title = "задача сферы", personaId = persona.Id });
        created.EnsureSuccessStatusCode();
        var task = tasks.GetById(await IdOf(created))!;
        (await _client.PutAsJsonAsync($"/api/projects/{inside}", new { groupId = "" })).EnsureSuccessStatusCode();

        var resp = await _client.PostAsync($"/api/tasks/{task.Id}/execute", null);

        resp.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await resp.Content.ReadAsStringAsync()).Should().Contain("Смените собеседника");
        tasks.GetById(task.Id)!.ClaudeResult.Should().Be("error");
        task.LinkedSessionId.Should().BeNull("сессия исполнителя не создавалась");
    }

    // B6: в подсказке @упоминаний персоны сферы идут отдельной группой «Команда сферы»
    [Fact]
    public async Task MentionsHint_ПерсонаСферы_ОтдельнойГруппойКомандаСферы()
    {
        var (inside, _, persona) = await ArrangeAsync();
        var plain = Svc<PersonaManager>().Create(
            OwnerId, "Обычная", null, null, null, null, null, PersonaScope.Global, null, null, null, false);

        var hint = Svc<SessionManager>().BuildMentionsHint(OwnerId, new Session { ProjectId = inside }, [persona, plain]);

        hint.Should().NotBeNull();
        var groupAt = hint!.IndexOf("Команда сферы «чаты»:", StringComparison.Ordinal);
        groupAt.Should().BeGreaterThan(0);
        hint.IndexOf($"@{plain.Handle}", StringComparison.Ordinal).Should().BeLessThan(groupAt, "обычные персоны — до группы");
        hint.IndexOf($"@{persona.Handle}", StringComparison.Ordinal).Should().BeGreaterThan(groupAt);
    }

    [Fact]
    public async Task УставСферы_ТолькоПриВключённомФлаге()
    {
        var (_, _, persona) = await ArrangeAsync();
        var spheres = Svc<SphereManager>();
        spheres.Update(persona.SphereId!, null, null, charter: "Устав X");

        spheres.CharterOf(OwnerId, persona.SphereId!).Should().Be("Устав X");

        (await _client.PutAsJsonAsync($"/api/feature-flags/{FeatureFlagKeys.Spheres}", new { enabled = false }))
            .EnsureSuccessStatusCode();
        spheres.CharterOf(OwnerId, persona.SphereId!).Should().BeNull("флаг выключен — устав не доставляется");
    }
}
