using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace ClaudeHomeServer.Tests.Controllers;

// Д2 (B1b): реестр специальностей-данных пишет ТОЛЬКО админ. Не-админ получает 403 на
// каждом методе POST/PUT/DELETE custom; админский путь 403 не даёт. Мутация «снять
// [Authorize(Roles="admin")]» обязана красить эти проверки.
[Trait("Category", "Host")]
public class SpecialtiesCustomAuthTests : IClassFixture<TestWebApplicationFactory>
{
    private readonly TestWebApplicationFactory _factory;
    private readonly HttpClient _admin;
    private readonly HttpClient _user;

    public SpecialtiesCustomAuthTests(TestWebApplicationFactory factory)
    {
        _factory = factory;
        _admin = factory.CreateAuthenticatedClient();
        _user = factory.CreateAuthenticatedClient(
            TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);
    }

    private SpecialtyRegistryStore Registry() =>
        _factory.Services.GetRequiredService<SpecialtyRegistryStore>();

    private static string Unique(string hint) => "z" + hint + Guid.NewGuid().ToString("N")[..10];

    private static object Body() => new
    {
        label = "Подпись " + Guid.NewGuid().ToString("N")[..8],
        description = "Описание",
        @base = "reviewer",
        icon = "shield",
        color = "red",
    };

    [Fact]
    public async Task НеАдмин_403_НаВсехТрёхМетодах()
    {
        var key = Unique("auth");
        try
        {
            (await _user.PostAsJsonAsync($"/api/specialties/custom/{key}", Body())).StatusCode
                .Should().Be(HttpStatusCode.Forbidden, "POST пишет реестр только админ");
            (await _user.PutAsJsonAsync($"/api/specialties/custom/{key}", Body())).StatusCode
                .Should().Be(HttpStatusCode.Forbidden, "PUT пишет реестр только админ");
            (await _user.DeleteAsync($"/api/specialties/custom/{key}")).StatusCode
                .Should().Be(HttpStatusCode.Forbidden, "DELETE пишет реестр только админ");
            Registry().TryGetByKey(key, out _).Should().BeFalse("отказ не должен создавать запись");
        }
        finally
        {
            Registry().Delete(key);
        }
    }

    [Fact]
    public async Task Админ_НеПолучает403()
    {
        var key = Unique("ok");
        try
        {
            var create = await _admin.PostAsJsonAsync($"/api/specialties/custom/{key}", Body());
            create.StatusCode.Should().Be(HttpStatusCode.OK);

            var put = await _admin.PutAsJsonAsync($"/api/specialties/custom/{key}", Body());
            put.StatusCode.Should().Be(HttpStatusCode.OK);

            var delete = await _admin.DeleteAsync($"/api/specialties/custom/{key}");
            delete.StatusCode.Should().Be(HttpStatusCode.NoContent);
        }
        finally
        {
            Registry().Delete(key);
        }
    }
}
