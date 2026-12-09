using ClaudeHomeServer.Services.Images.LocalMedia;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services.LocalMedia;

// Хранение ключа инсталляции (К14): права 600 с момента создания inode (К14 п.1),
// сброс сносит секрет целиком вместе с .bak (К14 п.4). Пустой ключ — отказ (К11).
public class LocalMediaProviderSettingsStoreTests : IDisposable
{
    private readonly string _dir;
    private readonly LocalMediaProviderSettingsStore _store;

    public LocalMediaProviderSettingsStoreTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "lmps_tests_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
        _store = new LocalMediaProviderSettingsStore(_dir);
    }

    public void Dispose()
    {
        if (Directory.Exists(_dir)) Directory.Delete(_dir, recursive: true);
    }

    [Fact]
    public void SaveKey_Файл600_И_TmpСекретНеОстаётся()
    {
        _store.SaveKey("unit-test-secret-0000");

        var secretPath = Path.Combine(_dir, LocalMediaProviderSettingsStore.SecretFileName);
        File.ReadAllText(secretPath).Should().Contain("unit-test-secret-0000");

        if (OperatingSystem.IsWindows()) return; // unix-права применимы только на Unix
        File.GetUnixFileMode(secretPath)
            .Should().Be(System.IO.UnixFileMode.UserRead | System.IO.UnixFileMode.UserWrite);
        Directory.GetFiles(_dir, "*.tmp").Should().BeEmpty();
    }

    [Fact]
    public void SaveKey_ПустойКлюч_Отказ()
    {
        var act = () => _store.SaveKey("   ");

        act.Should().Throw<ArgumentException>();
    }

    // Резервные копии JsonFileStore содержат те же байты ключа — сброс сносит их тоже
    [Fact]
    public void ClearKey_СноситСекретИБэкапы()
    {
        _store.SaveKey("unit-test-secret-1111");
        var secretPath = Path.Combine(_dir, LocalMediaProviderSettingsStore.SecretFileName);
        File.WriteAllText($"{secretPath}.corrupt-20261208-101500.bak", """{"Key":"unit-test-secret-1111"}""");
        File.WriteAllText($"{secretPath}.partial-20261208-101500.bak", """{"Key":"unit-test-secret-1111"}""");

        _store.ClearKey();

        // В каталоге не осталось ни одного файла с содержимым ключа
        Directory.GetFiles(_dir)
            .Select(f => File.ReadAllText(f))
            .Should().NotContain(t => t.Contains("unit-test-secret-1111"));
        Directory.GetFiles(_dir, "*.bak").Should().BeEmpty();
        _store.ReadKey().Should().BeNull();
    }

    [Fact]
    public void ClearKey_БезФайлов_NoOp()
    {
        var act = () => _store.ClearKey();

        act.Should().NotThrow();
        _store.ReadKey().Should().BeNull();
    }
}
