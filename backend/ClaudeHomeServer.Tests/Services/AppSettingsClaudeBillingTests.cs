using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using FluentAssertions;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Tests.Services;

// Режим оплаты Claude снят с интерфейса: сервер всегда отдаёт и сохраняет "subscription".
// Поле осталось в модели и JSON-контракте GET/PUT /api/settings; старое "api" в
// app-settings.json недостижимо при чтении и перезаписывается при первом сохранении.
public class AppSettingsClaudeBillingTests : IDisposable
{
    private readonly string _tempDir;

    public AppSettingsClaudeBillingTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "appsettings_billing_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempDir);
    }

    public void Dispose()
    {
        if (Directory.Exists(_tempDir)) Directory.Delete(_tempDir, recursive: true);
    }

    private AppSettingsService BuildService()
    {
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(_tempDir, "projects.json"),
        }).Build();
        return new AppSettingsService(config);
    }

    [Fact]
    public void Старое_api_в_файле_отдаётся_как_subscription()
    {
        File.WriteAllText(Path.Combine(_tempDir, "app-settings.json"), """{"ClaudeBilling":"api"}""");

        BuildService().Get().ClaudeBilling.Should().Be("subscription");
    }

    [Fact]
    public void Сохранение_api_перезаписывается_subscription()
    {
        var svc = BuildService();

        svc.Save(new AppSettings { ClaudeBilling = "api" }).ClaudeBilling.Should().Be("subscription");

        // Конечное состояние после перезапуска: в файле — subscription, не api
        BuildService().Get().ClaudeBilling.Should().Be("subscription");
        File.ReadAllText(Path.Combine(_tempDir, "app-settings.json")).Should().NotContain("api");
    }
}