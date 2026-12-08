namespace ClaudeHomeServer.Services.Execution;

// Единая точка подмены адреса LLM-провайдера для container-владельцев (Р28, блокер Р12).
// Эндпоинт провайдера (LlmProviderConfig.AnthropicBaseUrl — например http://127.0.0.1:3001,
// FreeLLMAPI на loopback хоста) доезжает до хода как ANTHROPIC_BASE_URL
// (LlmProviderRegistry.BuildCliEnv). Изнутри cc-sandbox loopback — это сам контейнер,
// и ход до провайдера на хосте не доходит.
//
// Подмена делается В ОДНОЙ точке — DockerProcessRunner.BuildTurnEnv (единая сборка env
// хода контейнера, там же CLAUDE_CONFIG_DIR и токен подписки). local-раннер шов не зовёт:
// локальный владелец ходит на loopback хоста напрямую, его адрес не переписывается.
//
// NO_PROXY: адрес шлюза не должен уходить в egress-прокси. Это покрывает собственный
// NO_PROXY контейнера (SandboxManager.BuildRunArgs:
// NO_PROXY=localhost,127.0.0.1,::1,host.docker.internal — ставится при настроенном
// Sandbox:Proxy; без прокси HTTP_PROXY в контейнере нет вовсе). Env хода NO_PROXY
// намеренно НЕ перекрывает: слоем среды контейнера по конвенции владеет IProcessLauncher
// (LoopbackProxyBypass.ForTurn песочнице оверрайд не ставит).
public static class SandboxGatewayRewriter
{
    // Имя шлюза то же, что SandboxManager закрепляет --add-host host.docker.internal:host-gateway
    // и то же, что входит в NO_PROXY контейнера.
    public const string GatewayHost = "host.docker.internal";

    // Env-ключ, несущий адрес LLM-провайдера (ставит LlmProviderRegistry.BuildCliEnv).
    public const string ProviderBaseUrlKey = "ANTHROPIC_BASE_URL";

    // Формы loopback: сопоставление в NO_PROXY идёт по ИМЕНИ, и «localhost» не покрывает
    // «127.0.0.1» — перечислены все формы, как у LoopbackProxyBypass.Hosts.
    private static readonly string[] LoopbackHosts = ["localhost", "127.0.0.1", "::1"];

    // http://127.0.0.1:3001 → http://host.docker.internal:3001; http://localhost:8080/v1 →
    // http://host.docker.internal:8080/v1. Внешние адреса возвращаются как есть (тот же
    // экземпляр); пустая строка / не-URL — тоже как есть.
    public static string RewriteUrl(string? url)
    {
        if (string.IsNullOrWhiteSpace(url)) return url ?? "";
        if (!Uri.TryCreate(url, UriKind.Absolute, out var uri)) return url;
        if (uri.Host is not { Length: > 0 } rawHost) return url;
        // Uri.Host для IPv6 приходит С КВАДРАТНЫМИ СКОБКАМИ («[::1]», проверено на .NET 10) —
        // для сопоставления со списком скобки снимаем
        var host = rawHost.Trim('[', ']');
        if (!LoopbackHosts.Contains(host, StringComparer.OrdinalIgnoreCase)) return url;
        // Строковая хирургия, а не UriBuilder: Uri.ToString() дописывает завершающий слэш
        // пустому пути, и CLI послал бы провайдеру //v1/messages.
        var hostSegment = host.Contains(':') ? $"[{host}]" : host;
        var idx = url.IndexOf("://" + hostSegment, StringComparison.OrdinalIgnoreCase);
        if (idx < 0) return url;
        var after = url[(idx + 3 + hostSegment.Length)..];
        // Граница хоста: конец строки, порт, путь, query — «localhost-foo» не трогаем
        if (after.Length > 0 && after[0] != ':' && after[0] != '/' && after[0] != '?' && after[0] != '#')
            return url;
        return url[..(idx + 3)] + GatewayHost + after;
    }

    // Подмена в env хода: адрес провайдера переписывается на шлюз песочницы.
    // Зовётся ТОЛЬКО из DockerProcessRunner.BuildTurnEnv — единая точка для container-владельцев.
    public static void RewriteProviderEnv(Dictionary<string, string> env)
    {
        if (env.TryGetValue(ProviderBaseUrlKey, out var url))
            env[ProviderBaseUrlKey] = RewriteUrl(url);
    }
}