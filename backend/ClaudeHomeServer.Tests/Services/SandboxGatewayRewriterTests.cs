using ClaudeHomeServer.Services.Execution;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// Единая точка подмены адреса LLM-провайдера для container-владельцев (Р28, блокер Р12):
// loopback хоста (127.0.0.1/localhost/::1) становится шлюзом песочницы, внешние адреса
// не трогаются. Интеграционная часть (вызов из BuildTurnEnv) — в DockerProcessRunnerEnvTests.
//
// Мутация «снять проверку LoopbackHosts в RewriteUrl» (переписывать все адреса) →
// RewriteUrl_ВнешнийАдресБезИзменений и RewriteUrl_ПохожееИмяНеТрогает красные.
public class SandboxGatewayRewriterTests
{
    [Theory]
    [InlineData("http://127.0.0.1:3001", "http://host.docker.internal:3001")]
    [InlineData("http://localhost:8080/v1", "http://host.docker.internal:8080/v1")]
    [InlineData("http://127.0.0.1:3001/v1/messages", "http://host.docker.internal:3001/v1/messages")]
    [InlineData("http://[::1]:3001", "http://host.docker.internal:3001")]
    [InlineData("HTTP://LOCALHOST:3001", "HTTP://host.docker.internal:3001")]
    public void RewriteUrl_LoopbackХостаСтановитсяШлюзом(string url, string expected) =>
        SandboxGatewayRewriter.RewriteUrl(url).Should().Be(expected);

    [Theory]
    [InlineData("https://api.minimax.io/anthropic")]
    [InlineData("https://api.anthropic.com")]
    [InlineData("http://ccs-gw-host:5000")]
    public void RewriteUrl_ВнешнийАдресБезИзменений(string url) =>
        SandboxGatewayRewriter.RewriteUrl(url).Should().BeSameAs(url,
            "шов переписывает только loopback хоста, чужой маршрут не трогает");

    [Theory]
    [InlineData("http://localhost-foo:3001")]
    [InlineData("http://127.0.0.1x:3001")]
    public void RewriteUrl_ПохожееИмяНеТрогает(string url) =>
        SandboxGatewayRewriter.RewriteUrl(url).Should().Be(url);

    [Fact]
    public void RewriteUrl_ПустойИлиНеUrl_КакЕсть()
    {
        SandboxGatewayRewriter.RewriteUrl("").Should().BeEmpty();
        SandboxGatewayRewriter.RewriteUrl(null).Should().BeEmpty();
        SandboxGatewayRewriter.RewriteUrl("не-url").Should().Be("не-url");
    }

    [Fact]
    public void RewriteProviderEnv_МеняетТолькоАдресПровайдера()
    {
        var env = new Dictionary<string, string>
        {
            ["ANTHROPIC_BASE_URL"] = "http://127.0.0.1:3001",
            ["ANTHROPIC_AUTH_TOKEN"] = "ключ",
        };

        SandboxGatewayRewriter.RewriteProviderEnv(env);

        env["ANTHROPIC_BASE_URL"].Should().Be("http://host.docker.internal:3001");
        env["ANTHROPIC_AUTH_TOKEN"].Should().Be("ключ", "шов не трогает остальные переменные env");
    }

    // Пункт 2 Р28 (NO_PROXY): адрес шлюза не должен уходить в egress-прокси. Покрывает
    // собственный NO_PROXY контейнера — ставится при настроенном Sandbox:Proxy
    // (SandboxManager.BuildRunArgs); без прокси HTTP_PROXY в контейнере нет вовсе.
    [Fact]
    public void NO_PROXYПесочницыПокрываетШлюз()
    {
        var opts = new SandboxOptions { ProjectsRoot = "/p", Proxy = "http://proxy:3128" };

        var args = SandboxManager.BuildRunArgsForHost(
            Path.Combine(Path.GetTempPath(), "sbx-gw-no-proxy"), opts, "/prof", "/tmp1", "h");

        string.Join(' ', args).Should()
            .Contain("NO_PROXY=localhost,127.0.0.1,::1,host.docker.internal",
                "адрес шлюза песочницы обязан быть в NO_PROXY контейнера (Р28, пункт 2)");
    }
}