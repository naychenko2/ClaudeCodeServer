using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Prompts;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Controllers;

/// <summary>
/// Выход из баннера знакомства проекта (D2, разрез онбординга): decline/restore и их 409
/// на устаревшее состояние, производный introState в DTO, начальный PresetKey по REST-путям
/// (серверный → pending, локальный → none — единственная точка InitialPresetKey) и гибель
/// надстройки проектного знакомства при declined (OnboardingPrompts.ProjectOverlayActive).
/// </summary>
[Trait("Category", "Host")]
public class ProjectIntroControllerTests(ProjectIntroControllerTests.Host host)
    : IClassFixture<ProjectIntroControllerTests.Host>
{
    // Заглушка устройства для локального пути создания: устройство с exec, без ретранслятора —
    // проверка папки на устройстве пропускается (старый агент), проект создаётся (201).
    private sealed class FakeDeviceExec : IDeviceExecChannel
    {
        public DeviceExecStatus? GetStatus(string ownerId, string deviceId) =>
            deviceId == "dev-exec"
                ? new DeviceExecStatus("dev-exec", "home", true, "linux-x64",
                    "1.0.0", "2.0.0", "2.0.0", [DeviceCapabilities.Exec], true, null)
                : null;

        public Task<IDeviceExecStream> OpenAsync(string ownerId, string deviceId, CancellationToken ct = default) =>
            throw new NotSupportedException();
    }

    public sealed class Host : TestWebApplicationFactory
    {
        public Host()
        {
            ExtraServices = s => s.AddSingleton<IDeviceExecChannel>(new FakeDeviceExec());
        }
    }

    private HttpClient Owner() => host.CreateAuthenticatedClient();

    private async Task<string> CreateServerProjectAsync(HttpClient client)
    {
        var dir = Path.Combine(host.TempDir, "intro_" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(dir);
        var response = await client.PostAsJsonAsync("/api/projects", new { name = "Знакомство", rootPath = dir });
        response.EnsureSuccessStatusCode();
        return JsonSerializer.Deserialize<JsonElement>(await response.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;
    }

    private async Task<JsonElement> GetProjectAsync(HttpClient client, string id) =>
        JsonSerializer.Deserialize<JsonElement>(
            await (await client.GetAsync($"/api/projects/{id}")).Content.ReadAsStringAsync());

    [Fact]
    public async Task Decline_БаннерСнят_Повторный_409()
    {
        var owner = Owner();
        var id = await CreateServerProjectAsync(owner);

        var decline = await owner.PostAsync($"/api/projects/{id}/intro/decline", content: null);
        decline.StatusCode.Should().Be(HttpStatusCode.OK);
        (await GetProjectAsync(owner, id)).GetProperty("introState").GetString()
            .Should().Be(ProjectIntroState.Declined);

        (await owner.PostAsync($"/api/projects/{id}/intro/decline", content: null))
            .StatusCode.Should().Be(HttpStatusCode.Conflict);
    }

    [Fact]
    public async Task Restore_ВозвратБаннера_НеОтклонённый_409()
    {
        var owner = Owner();
        var id = await CreateServerProjectAsync(owner);

        // Не declined — возврат не нужен, состояние не меняется
        (await owner.PostAsync($"/api/projects/{id}/intro/restore", content: null))
            .StatusCode.Should().Be(HttpStatusCode.Conflict);

        await owner.PostAsync($"/api/projects/{id}/intro/decline", content: null);
        var restore = await owner.PostAsync($"/api/projects/{id}/intro/restore", content: null);
        restore.StatusCode.Should().Be(HttpStatusCode.OK);
        (await GetProjectAsync(owner, id)).GetProperty("introState").ValueKind
            .Should().Be(JsonValueKind.Null);
    }

    [Fact]
    public void ОтклонённыйПроект_ОверлейЗнакомстваНеЖивёт()
    {
        var project = new Project
        {
            DefaultPersonaId = null,
            PresetKey = ProjectPreset.Pending,
            IntroState = ProjectIntroState.Declined,
        };
        OnboardingPrompts.ProjectOverlayActive(project).Should().BeFalse(
            "человек снял баннер — надстройка не живёт, даже пока каркас в pending");

        project.IntroState = null;
        OnboardingPrompts.ProjectOverlayActive(project).Should().BeTrue(
            "после restore сценарий снова живой");
    }

    [Fact]
    public async Task НачальныйPresetKey_СерверныйПуть_Патдинг()
    {
        var owner = Owner();
        var id = await CreateServerProjectAsync(owner);

        (await GetProjectAsync(owner, id)).GetProperty("presetKey").GetString()
            .Should().Be(ProjectPreset.Pending);
    }

    [Fact]
    public async Task НачальныйPresetKey_ЛокальныйПуть_Нон()
    {
        var owner = Owner();
        var response = await owner.PostAsJsonAsync("/api/projects",
            new { name = "Локальный", rootPath = "/srv/intro-local", deviceId = "dev-exec" });
        response.StatusCode.Should().Be(HttpStatusCode.Created);
        var id = JsonSerializer.Deserialize<JsonElement>(await response.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;

        // D2: локальному проекту каркас не предлагают — инвариант «ни один новый проект
        // не остаётся в pending без выхода»
        (await GetProjectAsync(owner, id)).GetProperty("presetKey").GetString()
            .Should().Be(ProjectPreset.None);
    }
}