using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Xunit;

namespace ClaudeHomeServer.Tests.Services;

// Wire-поле inheritance в create/update-запросах персон (эпик 95956633, хвосты
// плана v2): REST принимает {"role": true|false, "avatar": true|false} и сохраняет
// признаки-источники на персоне. Без поля поведение прежнее — дефолт по зоне
// (проектная персона наследует оба источника, личные — свои значения). PATCH-патч
// мержится пофлагово: независимые источники не трогают друг друга.
[Trait("Category", "Host")]
public class PersonaInheritanceWireRestTests : IClassFixture<PersonaInheritanceWireRestTests.Hosts>
{
    // Хост на КЛАСС (храповик HostPerClassRatchetGuardTests): каждый тест заводит
    // свои проект и персону — общего изменяемого состояния нет
    public sealed class Hosts : TestWebApplicationFactory;

    private readonly Hosts _factory;

    public PersonaInheritanceWireRestTests(Hosts hosts) => _factory = hosts;

    private async Task<string> CreateProjectAsync(HttpClient client, string name)
    {
        var resp = await client.PostAsJsonAsync("/api/projects",
            new { name, createDirectory = true, rootPath = Path.Combine(_factory.TempDir, name) });
        resp.EnsureSuccessStatusCode();
        using var doc = JsonDocument.Parse(await resp.Content.ReadAsStringAsync());
        return doc.RootElement.GetProperty("id").GetString()!;
    }

    private static JsonElement InheritanceOf(JsonElement persona) =>
        persona.GetProperty("inheritance");

    [Fact]
    public async Task Create_SWirePolenInheritance_SokhranyaetFlagiIAvtoraOtvecha()
    {
        var client = _factory.CreateAuthenticatedClient();
        var projectId = await CreateProjectAsync(client, "Проект_wire_inheritance");

        // Явная роль + флаг роли «своё»: дефолт (наследование) переопределён запросом
        var created = await client.PostAsJsonAsync("/api/personas", new
        {
            name = "Иллюстратор",
            scope = "project",
            projectId,
            role = "Иллюстратор",
            specialty = "designer",
            autoBindings = false,
            inheritance = new { role = false, avatar = true },
        });
        created.StatusCode.Should().BeOneOf(HttpStatusCode.OK, HttpStatusCode.Created);
        using var doc = JsonDocument.Parse(await created.Content.ReadAsStringAsync());

        InheritanceOf(doc.RootElement).GetProperty("role").GetBoolean().Should().BeFalse(
            "wire-поле запроса сохранено, дефолт по зоне переопределён");
        InheritanceOf(doc.RootElement).GetProperty("avatar").GetBoolean().Should().BeTrue();
        doc.RootElement.GetProperty("role").GetString().Should().Be("Иллюстратор",
            "роль собственная — подпись специальности не подставляется");
        doc.RootElement.GetProperty("avatar").GetProperty("kind").GetString()
            .Should().Be("initials", "аватар наследуется — штатный фолбэк до хранилища специальностей");

        // Запись в сторе: признаки на месте (PascalCase — форма personas.json)
        var storePath = Path.Combine(_factory.TempDir, "personas.json");
        using var store = JsonDocument.Parse(await File.ReadAllTextAsync(storePath));
        var record = store.RootElement.EnumerateArray()
            .Single(p => p.GetProperty("Id").GetString() == doc.RootElement.GetProperty("id").GetString());
        record.GetProperty("Inheritance").GetProperty("Role").GetBoolean().Should().BeFalse();
        record.GetProperty("Inheritance").GetProperty("Avatar").GetBoolean().Should().BeTrue();
    }

    [Fact]
    public async Task Create_BezPolya_DefoltPoZonePrezhniy()
    {
        var client = _factory.CreateAuthenticatedClient();
        var projectId = await CreateProjectAsync(client, "Проект_wire_defolt");

        var created = await client.PostAsJsonAsync("/api/personas", new
        {
            name = "ПоУмолчанию",
            scope = "project",
            projectId,
            specialty = "designer",
            autoBindings = false,
        });
        created.EnsureSuccessStatusCode();
        using var doc = JsonDocument.Parse(await created.Content.ReadAsStringAsync());

        InheritanceOf(doc.RootElement).GetProperty("role").GetBoolean().Should().BeTrue();
        InheritanceOf(doc.RootElement).GetProperty("avatar").GetBoolean().Should().BeTrue();
    }

    [Fact]
    public async Task Update_PatchMergitsyaPoFlagam()
    {
        var client = _factory.CreateAuthenticatedClient();
        var projectId = await CreateProjectAsync(client, "Проект_wire_merge");

        var created = await client.PostAsJsonAsync("/api/personas", new
        {
            name = "Майя",
            scope = "project",
            projectId,
            specialty = "designer",
            autoBindings = false,
        });
        created.EnsureSuccessStatusCode();
        using var createdDoc = JsonDocument.Parse(await created.Content.ReadAsStringAsync());
        var personaId = createdDoc.RootElement.GetProperty("id").GetString()!;

        // Патч снимает только флаг роли: аватар продолжает наследоваться
        var updated = await client.PutAsJsonAsync($"/api/personas/{personaId}", new
        {
            inheritance = new { role = false },
        });
        updated.EnsureSuccessStatusCode();
        using var updatedDoc = JsonDocument.Parse(await updated.Content.ReadAsStringAsync());

        InheritanceOf(updatedDoc.RootElement).GetProperty("role").GetBoolean().Should().BeFalse();
        InheritanceOf(updatedDoc.RootElement).GetProperty("avatar").GetBoolean().Should().BeTrue(
            "независимый источник не тронут патчем другого");
    }

    [Fact]
    public async Task Update_BezPolya_PriznakiNeMenyayutsya()
    {
        var client = _factory.CreateAuthenticatedClient();
        var projectId = await CreateProjectAsync(client, "Проект_wire_noop");

        var created = await client.PostAsJsonAsync("/api/personas", new
        {
            name = "Остаётся",
            scope = "project",
            projectId,
            role = "Свой автор",
            specialty = "designer",
            autoBindings = false,
            inheritance = new { role = false, avatar = true },
        });
        created.EnsureSuccessStatusCode();
        using var createdDoc = JsonDocument.Parse(await created.Content.ReadAsStringAsync());
        var personaId = createdDoc.RootElement.GetProperty("id").GetString()!;

        // Правка без поля inheritance: признаки не меняются (форма шлёт карточку —
        // поле либо приходит, либо его нет, затирать его карточкой нельзя)
        var updated = await client.PutAsJsonAsync($"/api/personas/{personaId}", new
        {
            description = "Обычная правка карточки",
        });
        updated.EnsureSuccessStatusCode();
        using var updatedDoc = JsonDocument.Parse(await updated.Content.ReadAsStringAsync());

        InheritanceOf(updatedDoc.RootElement).GetProperty("role").GetBoolean().Should().BeFalse();
        InheritanceOf(updatedDoc.RootElement).GetProperty("avatar").GetBoolean().Should().BeTrue();
    }
}