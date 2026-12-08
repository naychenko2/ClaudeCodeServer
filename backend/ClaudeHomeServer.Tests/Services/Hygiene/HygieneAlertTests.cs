using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Hygiene;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services.Hygiene;

// Тревога о диске НЕ зависит от режима уборки: дефект 25.11 — выключив уборку
// (Enabled=false), выключили и уведомление о нехватке места (свободно 78 ГБ при пороге 100 — тишина).
// Мутация «вернуть if (options.Enabled) вокруг CheckFreeSpaceAsync» краснит эти тесты.
public class HygieneAlertTests : IDisposable
{
    private readonly string _data = Path.Combine(Path.GetTempPath(), "hygiene_alert_" + Guid.NewGuid().ToString("N"));
    private readonly List<string> _sent = [];

    public HygieneAlertTests() => Directory.CreateDirectory(_data);

    public void Dispose()
    {
        try { Directory.Delete(_data, true); } catch (IOException) { }
    }

    private HygieneService MakeService(long freeBytes, int admins = 1)
    {
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection([new KeyValuePair<string, string?>("DataPath", Path.Combine(_data, "projects.json"))])
            .Build();
        var svc = new HygieneService(config, null!, null!, null, null!, null!, null!, null!, null!, null!, null!,
            null!, null!, new HygieneRuntimeSettings(), new HygieneQueue(), NullLogger<HygieneService>.Instance);
        svc.FreeBytesProvider = () => freeBytes;
        svc.AdminsProvider = () => Enumerable.Range(0, admins)
            .Select(i => new User { Id = $"admin-{i}", Role = "admin" });
        svc.AlertSender = (userId, title, body, kind, type, url, tag, sendPush) =>
        {
            _sent.Add($"{userId}:{type}");
            return Task.CompletedTask;
        };
        return svc;
    }

    // Ночное окно 23–23 не совпадает ни с одним часом: тест не должен зависеть от времени суток
    private static HygieneOptions Options(HygieneMode mode, bool enabled) => new()
    {
        Mode = mode,
        Enabled = enabled,
        MinFreeGb = 100,
        AlertCooldownHours = 12,
        NightFromHour = 23,
        NightToHour = 23,
    };

    private const long Gb = 1024L * 1024 * 1024;

    [Fact]
    public async Task ТревогаПриModeOff_УходитАдминам()
    {
        var svc = MakeService(freeBytes: 78 * Gb);
        await svc.TickAsync(Options(HygieneMode.Off, enabled: false), CancellationToken.None);
        _sent.Should().HaveCount(1);
        _sent[0].Should().Contain("disk_low");
    }

    [Fact]
    public async Task ПовторВКулдауне_НеДублирует()
    {
        var svc = MakeService(freeBytes: 78 * Gb);
        await svc.TickAsync(Options(HygieneMode.Off, enabled: false), CancellationToken.None);
        await svc.TickAsync(Options(HygieneMode.Off, enabled: false), CancellationToken.None);
        _sent.Should().HaveCount(1, "в пределах AlertCooldownHours тревога не дублируется");
    }

    [Fact]
    public async Task ТревогаРаботаетИПриModeOn()
    {
        var svc = MakeService(freeBytes: 50 * Gb);
        await svc.TickAsync(Options(HygieneMode.On, enabled: true), CancellationToken.None);
        _sent.Should().HaveCount(1);
    }

    [Fact]
    public async Task МестаДовольно_Тишина()
    {
        var svc = MakeService(freeBytes: 500 * Gb);
        await svc.TickAsync(Options(HygieneMode.Off, enabled: false), CancellationToken.None);
        _sent.Should().BeEmpty();
    }

    [Fact]
    public async Task ТревогаНесколькоАдминам()
    {
        var svc = MakeService(freeBytes: 78 * Gb, admins: 3);
        await svc.TickAsync(Options(HygieneMode.Off, enabled: false), CancellationToken.None);
        _sent.Should().HaveCount(3);
    }
}