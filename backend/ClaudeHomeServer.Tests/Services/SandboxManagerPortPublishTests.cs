using ClaudeHomeServer.Services.Execution;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// Публикация preview-портов песочницы ТОЛЬКО на loopback: Docker пишет правила iptables
// мимо ufw, и `-p 42000-42019:…` без адреса (0.0.0.0 + [::]) открывает диапазон в интернет
// (дефект 605c559a, площадка Selectel, Р4). Превью-форвардер и LoopbackResolver ходят с
// хоста на 127.0.0.1 (IPv4 пробуется первым), так что прокси не ломается.
//
// Мутация «убрать 127.0.0.1 из -p» (вернуть публикацию без адреса) →
// тест BuildRunArgs_ПубликуетТолькоНаLoopback красный.
// Мутация «убрать PortPublishSpec из payload ConfigHash» →
// тест ConfigHash_МеняетсяОтАдресаПубликацииПортов красный.
public class SandboxManagerPortPublishTests
{
    private static SandboxOptions Opts(int start = 42000, int size = 20) =>
        new() { ProjectsRoot = "/p", PortRangeStart = start, PortRangeSize = size };

    // Путь SystemPrompts во временной папке: не существует → mount подавлен,
    // тестам он без разницы (см. SandboxHostCliTests / SandboxManagerPluginsMountTests).
    private static string ArgsLine(SandboxOptions opts)
    {
        var args = SandboxManager.BuildRunArgsForHost(
            Path.Combine(Path.GetTempPath(), "sbx_publish_sp"), opts, "/prof", "/tmp1", "h");
        return string.Join(' ', args);
    }

    // Мутация «убрать 127.0.0.1 из -p» → этот тест красный: публикация снова без адреса.
    [Fact]
    public void BuildRunArgs_ПубликуетТолькоНаLoopback()
    {
        var argsLine = ArgsLine(Opts());

        argsLine.Should().Contain("-p 127.0.0.1:42000-42019:42000-42019",
            "публикация без адреса (0.0.0.0 + [::]) открывает preview-порты в интернет мимо ufw");
        argsLine.Should().NotContain("0.0.0.0");
    }

    // Диапазон не прибит константой: из опций (Sandbox:PortRangeStart/Size).
    [Fact]
    public void BuildRunArgs_КастомныйДиапазон_ИзОпций()
    {
        var argsLine = ArgsLine(Opts(start: 5200, size: 3));

        argsLine.Should().Contain("-p 127.0.0.1:5200-5202:5200-5202");
    }

    // Смена адреса публикации обязана менять ConfigHash — иначе живой контейнер с меткой
    // старого хеша останется с правилами iptables на 0.0.0.0/[::] после выкатки фикса.
    // Адрес — internal static, прод-код его не меняет; сюда — только с восстановлением.
    [Fact]
    public void ConfigHash_МеняетсяОтАдресаПубликацииПортов()
    {
        var original = SandboxManager.PortPublishHost;
        try
        {
            var opts = Opts();
            var before = SandboxManager.ConfigHashForHost("/sp", opts, "/prof", "/tmp1", "img");
            SandboxManager.PortPublishHost = "0.0.0.0";
            var after = SandboxManager.ConfigHashForHost("/sp", opts, "/prof", "/tmp1", "img");

            after.Should().NotBe(before,
                "смена публикации портов обязана пересоздать живой контейнер");
        }
        finally { SandboxManager.PortPublishHost = original; }
    }

    // Классификация одна — сравнение на равенство хеша; параллельные тесты её не трогают,
    // поэтому вставка PortPublishSpec в payload проверяется только этим тестом.
    [Fact]
    public void ConfigHash_НеМеняетсяОтНеизменённыхПараметров()
    {
        var opts = Opts();
        SandboxManager.ConfigHashForHost("/sp", opts, "/prof", "/tmp1", "img")
            .Should().Be(SandboxManager.ConfigHashForHost("/sp", opts, "/prof", "/tmp1", "img"));
    }
}
