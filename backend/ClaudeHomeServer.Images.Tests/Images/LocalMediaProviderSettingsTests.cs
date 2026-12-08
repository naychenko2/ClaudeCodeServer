using ClaudeHomeServer.Services.Images.LocalMedia;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// Режим поставщика площадки (К4): адрес шлюза — только https или http-loopback,
// ключ живёт в отдельном секретном файле, чтение живьём (смена режима без рестарта)
public class LocalMediaProviderSettingsTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "ccs_mps_" + Guid.NewGuid().ToString("N"));

    public void Dispose()
    {
        if (Directory.Exists(_dir)) Directory.Delete(_dir, recursive: true);
    }

    private LocalMediaProviderSettingsStore Store() => new(_dir);

    [Fact]
    public void HttpНеLoopback_ОтказНастройки()
    {
        var store = Store();

        var act = () => store.Save(new LocalMediaProviderSettings("gateway", "http://example.com"));

        act.Should().Throw<InvalidOperationException>()
            .WithMessage("*https*");
    }

    [Fact]
    public void Https_Ок()
    {
        var store = Store();

        store.Save(new LocalMediaProviderSettings("gateway", "https://gw.example.com"));

        store.Read().Should().Be(new LocalMediaProviderSettings("gateway", "https://gw.example.com"));
    }

    [Fact]
    public void HttpLoopback_ДопустимУсловноТеста()
    {
        var store = Store();

        // http допустим лишь для loopback: тесты и локальный стенд
        store.Save(new LocalMediaProviderSettings("gateway", "http://127.0.0.1:8188"));
        store.Read().GatewayUrl.Should().Be("http://127.0.0.1:8188");

        store.Save(new LocalMediaProviderSettings("gateway", "http://localhost:8188"));
        store.Read().GatewayUrl.Should().Be("http://localhost:8188");
    }

    [Fact]
    public void БезФайла_ДефолтКомfy()
    {
        Store().Read().Should().Be(LocalMediaProviderSettings.Default);
    }

    [Fact]
    public void РежимGatewayБезАдреса_Отказ()
    {
        var act = () => Store().Save(new LocalMediaProviderSettings("gateway", ""));

        act.Should().Throw<InvalidOperationException>().WithMessage("*адрес шлюза*");
    }

    [Fact]
    public void НезнакомыйРежим_ОтказБезМолчаливогоУмолчания()
    {
        var act = () => Store().Save(new LocalMediaProviderSettings("turbo", ""));

        act.Should().Throw<InvalidOperationException>().WithMessage("*off*comfy*gateway*");
    }

    [Fact]
    public void ЧтениеЖивьём_СменаРежимаБезРестарта()
    {
        var store = Store();
        store.Save(new LocalMediaProviderSettings("comfy", ""));
        store.Read().Mode.Should().Be("comfy");

        // Файл заменён на диске — тот же экземпляр стора видит новый режим сразу
        store.Save(new LocalMediaProviderSettings("gateway", "https://gw.example.com"));
        store.Read().Mode.Should().Be("gateway");
        store.Read().IsGateway.Should().BeTrue();
    }

    [Fact]
    public void КлючИзСекретногоФайла_ИМаскаНеНужнаСтору()
    {
        Store().ReadKey().Should().BeNull("секретного файла нет");

        Directory.CreateDirectory(_dir);
        File.WriteAllText(Path.Combine(_dir, LocalMediaProviderSettingsStore.SecretFileName),
            """{"Key":"secret-key-abc"}""");

        Store().ReadKey().Should().Be("secret-key-abc");
    }

    [Fact]
    public void СекретныйФайлВРеестреСекретов()
    {
        // Ключ площадки не должен уезжать в основной бэкап: имя в реестре секретов инстанса
        ClaudeHomeServer.Services.InstanceSecretFiles.Names
            .Should().Contain(LocalMediaProviderSettingsStore.SecretFileName);
    }
}