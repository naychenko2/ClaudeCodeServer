using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Text;
using System.Text.Json;
using System.Threading.Channels;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Gateway;
using ClaudeHomeServer.Services.Llm.OpenCode;
using ClaudeHomeServer.Services.Turn;
using ClaudeHomeServer.Tests.Services.Gateway;
using FluentAssertions;
using Microsoft.AspNetCore.Builder;
using Microsoft.Extensions.Logging;
using Xunit;

namespace ClaudeHomeServer.Tests.Services;

// Пилот OpenCode V2 (шаг H4A, эпик c4946503, задача 548d36b7): изолированный сервер и события.
// Двойник — FakeOpenCodeServer (Kestrel на loopback): маршруты /api/info, /api/event (SSE),
// /api/session, prompt, interrupt; Basic-авторизация всего кроме /api/info (authorization.ts
// тега v2.5.1: credential «user:password», пароль сверяется). Реальный процесс «сервера» —
// сон через FakeOpenCodeLauncher (образец ClaudeSessionServerGatewayTests).
//
// Платформонезависимость (CI — ubuntu): «CLI» — cmd/sh-сон без вывода (exec: осиротевший
// потомок держал бы stdout и гасил ход только по grace-таймауту).
//
// Классы разложены по смыслу:
//  • OpenCodeLaunchFactsTests — факты запуска БЕЗ двойника (чистые builders: конфиг scope'а,
//    окружение, снятие унаследованного, loopback, сегменты, секрет);
//  • OpenCodeProcessTests — запуск/отказы/изоляция/потолок стартов (критерии c1);
//  • OpenCodeProcessEventsTests — поток событий, фильтры области/векасти/поколения/закрытия,
//    ServerRace и смерть процесса (критерии c2/c3).
// Все классы — в одной коллекции (статический StartGate + реальные процессы).
[Collection(TestCollections.OpenCodePilot)]
public sealed class OpenCodeProcessTests : IAsyncLifetime
{
    // ─── Двойник сервера OpenCode ───────────────────────────────────────────────────────────

    // Kestrel-заглушка пилотного сервера: версия/адреса /api/info настраиваются, SSE-поток
    // умееет эмиссию кадров и обрыв, auth-проба строгая (или «любой Basic» — для сценариев,
    // где пароль scope'а генерируется внутри адаптера и двойнику заранее не известен).
    internal sealed class FakeOpenCodeServer : IAsyncDisposable
    {
        private readonly WebApplication _app;
        private readonly ConcurrentDictionary<Guid, Channel<string>> _streams = new();

        public string BaseUrl { get; }
        public string Password { get; set; }
        public bool AcceptAnyBasicPassword { get; set; }
        public string InfoVersion { get; set; } = OpenCodeContract.ExpectedServerVersion;
        public string[]? InfoUrlsOverride { get; set; }
        public TimeSpan InfoDelay { get; set; } = TimeSpan.Zero;
        // Задержка ответа на GET /api/event (до заголовков потока): проверка ожидания
        // SSE-подписки до POST /prompt (блокер C-H6X-2).
        public TimeSpan EventDelay { get; set; } = TimeSpan.Zero;
        // Заглушка готовности: опрос /api/info висит на этой задаче до её завершения (замер
        // потолка стартов и тайм-аута готовности).
        public Task? InfoBlocker { get; set; }
        public int ActiveConnections;
        public int InfoRequests;
        public readonly ConcurrentQueue<(string SessionId, string Text)> Prompts = new();
        public readonly ConcurrentQueue<string> Interrupts = new();
        public readonly List<string> CreatedSessionIds = [];
        public readonly ConcurrentBag<string> AuthHeads = new();

        private FakeOpenCodeServer(string baseUrl, string password) { BaseUrl = baseUrl; Password = password; _app = Build(); }

        public static async Task<FakeOpenCodeServer> StartAsync(string? password = null, bool acceptAnyBasic = false)
        {
            var port = OpenCodeProcess.ReserveFreePort();
            var server = new FakeOpenCodeServer($"http://127.0.0.1:{port}", password ?? "scope-password")
            { AcceptAnyBasicPassword = acceptAnyBasic };
            await server._app.StartAsync();
            return server;
        }

        private WebApplication Build()
        {
            var builder = WebApplication.CreateBuilder();
            // Двойник неуязвим к конфигурации хоста: в bin тестовой сборки лежит appsettings
            // из Main (Kestrel:Endpoints Https с путями сертификатов Windows C:\certs\...) —
            // под окружением Production (умолчание, если раннер его не выставил) Kestrel
            // пытался их загрузить и падал на старте. Источники конфигурации снимаем ПЕРЕД
            // стартом: адрес двойника задаётся только UseUrls.
            builder.Configuration.Sources.Clear();
            // Пустой источник: UseUrls пишет в конфигурацию, а без зарегистрированного
            // источника это падение «configuration source is not registered».
            builder.Configuration.AddInMemoryCollection(new Dictionary<string, string?>());
            builder.Logging.ClearProviders();
            builder.WebHost.UseUrls(BaseUrl);
            var app = builder.Build();

            // /api/info — единственная открытая точка тега (security []): версия, pid, адреса.
            app.MapGet("/api/info", async context =>
            {
                Interlocked.Increment(ref InfoRequests);
                if (InfoDelay > TimeSpan.Zero) await Task.Delay(InfoDelay, context.RequestAborted);
                if (InfoBlocker is not null) await InfoBlocker.WaitAsync(context.RequestAborted);
                var urls = InfoUrlsOverride ?? [BaseUrl];
                await context.Response.WriteAsync(JsonSerializer.Serialize(new
                {
                    version = InfoVersion,
                    pid = 4242,
                    urls,
                    paths = new { tmp = Path.Combine(Path.GetTempPath(), "oc-fake-tmp") },
                }));
            });

            // Остальной API — только с Basic-паролем scope'а (строго или «любой Basic»).
            app.MapGet("/api/session", async context =>
            {
                if (!AuthOk(context)) { context.Response.StatusCode = 401; return; }
                await context.Response.WriteAsync("{\"sessions\":[]}");
            });
            app.MapGet("/api/session/{id}", async context =>
            {
                // Авторизация раньше существования: запрос чужой сессии без пароля — 401, не 404.
                if (!AuthOk(context)) { context.Response.StatusCode = 401; return; }
                context.Response.StatusCode = 404;
            });
            app.MapPost("/api/session", async context =>
            {
                if (!AuthOk(context)) { context.Response.StatusCode = 401; return; }
                using var body = JsonDocument.Parse(await ReadBodyAsync(context));
                var id = body.RootElement.ValueKind == JsonValueKind.Object
                    && body.RootElement.TryGetProperty("id", out var el) ? el.GetString() : null;
                id ??= Guid.NewGuid().ToString("N");
                lock (CreatedSessionIds) CreatedSessionIds.Add(id);
                await context.Response.WriteAsync(JsonSerializer.Serialize(new { id }));
            });
            app.MapPost("/api/session/{id}/prompt", async context =>
            {
                if (!AuthOk(context)) { context.Response.StatusCode = 401; return; }
                var sid = (string?)context.Request.RouteValues["id"] ?? "";
                using var body = JsonDocument.Parse(await ReadBodyAsync(context));
                var text = body.RootElement.ValueKind == JsonValueKind.Object
                    && body.RootElement.TryGetProperty("text", out var t) ? t.GetString() ?? "" : "";
                Prompts.Enqueue((sid, text));
                await context.Response.WriteAsync("{}");
            });
            app.MapPost("/api/session/{id}/interrupt", async context =>
            {
                if (!AuthOk(context)) { context.Response.StatusCode = 401; return; }
                Interrupts.Enqueue((string?)context.Request.RouteValues["id"] ?? "");
                await context.Response.WriteAsync("{\"interrupted\":true}");
            });

            // Маршруты H4B (OpenCodeRecovery): durable-журнал сессии и pending-списки. Двойник
            // H4A событий в журнал не пишет — журнал пуст, переподключение продолжается как прежде
            // (полная контрольная плоскость — отдельный двойник OpenCodeControlTests).
            app.MapGet("/api/experimental/session/{id}/log", async context =>
            {
                if (!AuthOk(context)) { context.Response.StatusCode = 401; return; }
                var sid = (string?)context.Request.RouteValues["id"] ?? "";
                context.Response.ContentType = "text/event-stream";
                // Пустой журнал: единственный кадр — маркер log.synced на watermark seq=0.
                await context.Response.WriteAsync(
                    $"data: {{\"type\":\"log.synced\",\"aggregateID\":\"{sid}\",\"seq\":0}}\n\n",
                    context.RequestAborted);
                await context.Response.Body.FlushAsync(context.RequestAborted);
            });
            app.MapGet("/api/session/{id}/permission", async context =>
            {
                if (!AuthOk(context)) { context.Response.StatusCode = 401; return; }
                await context.Response.WriteAsync("{\"data\":[]}");
            });
            app.MapGet("/api/session/{id}/form", async context =>
            {
                if (!AuthOk(context)) { context.Response.StatusCode = 401; return; }
                await context.Response.WriteAsync("{\"data\":[]}");
            });

            // SSE /api/event: кадры пишет EmitAsync, обрыв — BreakAllStreams (volatile-поток
            // тега: медленный потребитель рвёт стрим, события на время обрыва теряются).
            app.MapGet("/api/event", async (HttpContext context) =>
            {
                if (!AuthOk(context)) { context.Response.StatusCode = 401; return; }
                if (EventDelay > TimeSpan.Zero)
                    await Task.Delay(EventDelay, context.RequestAborted);
                var id = Guid.NewGuid();
                var channel = Channel.CreateUnbounded<string>();
                _streams[id] = channel;
                Interlocked.Increment(ref ActiveConnections);
                context.Response.ContentType = "text/event-stream";
                try
                {
                    await context.Response.WriteAsync(": streaming\n\n", context.RequestAborted);
                    await context.Response.Body.FlushAsync(context.RequestAborted);
                    await foreach (var frame in channel.Reader.ReadAllAsync(context.RequestAborted))
                    {
                        await context.Response.WriteAsync(frame, context.RequestAborted);
                        await context.Response.Body.FlushAsync(context.RequestAborted);
                    }
                }
                catch (OperationCanceledException) { /* отключение клиента — штатно */ }
                catch (IOException) { }
                finally
                {
                    _streams.TryRemove(id, out _);
                    Interlocked.Decrement(ref ActiveConnections);
                }
            });

            return app;
        }

        private static async Task<string> ReadBodyAsync(HttpContext context)
        {
            using var reader = new StreamReader(context.Request.Body, Encoding.UTF8);
            return await reader.ReadToEndAsync(context.RequestAborted);
        }

        private bool AuthOk(HttpContext context)
        {
            var head = context.Request.Headers.Authorization.FirstOrDefault();
            if (head is not null) AuthHeads.Add(head);
            if (AcceptAnyBasicPassword) return head?.StartsWith("Basic ", StringComparison.Ordinal) == true;
            var expected = "Basic " + Convert.ToBase64String(Encoding.UTF8.GetBytes("opencode:" + Password));
            return string.Equals(head, expected, StringComparison.Ordinal);
        }

        // Кадр SSE: поле event + data (одна строка JSON — envelope V2Event).
        public void Emit(string type, string dataJson)
        {
            var frame = $"event: {type}\ndata: {dataJson}\n\n";
            foreach (var channel in _streams.Values) channel.Writer.TryWrite(frame);
        }

        // Обрыв всех SSE-подключений (клиент увидит EOF и переподключится через 250 мс).
        public void BreakAllStreams()
        {
            foreach (var channel in _streams.Values) channel.Writer.TryComplete();
        }

        public async Task WaitForConnectionsAsync(int count, int timeoutMs = 5000)
        {
            var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
            while (Volatile.Read(ref ActiveConnections) != count && DateTime.UtcNow < deadline)
                await Task.Delay(40);
            Volatile.Read(ref ActiveConnections).Should().Be(count, "число активных SSE-подключений двойника");
        }

        public async Task WaitForPromptAsync(int count, int timeoutMs = 5000)
        {
            var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
            while (Prompts.Count < count && DateTime.UtcNow < deadline) await Task.Delay(40);
            Prompts.Count.Should().BeGreaterThanOrEqualTo(count);
        }

        public string LastCreatedSessionId { get { lock (CreatedSessionIds) return CreatedSessionIds[^1]; } }

        public async ValueTask DisposeAsync()
        {
            BreakAllStreams();
            await _app.DisposeAsync();
        }
    }

    // ─── Ланчер-двойник: реальный процесс-сон, запись спецификации запуска ──────────────────

    internal sealed class FakeOpenCodeLauncher : IProcessLauncher
    {
        public readonly List<Process> Processes = [];
        public readonly List<ProcessSpec> Specs = [];
        public readonly List<string> Killed = [];
        // Факт выхода: OpenCodeProcess.Kill диспозит Process-объект, после чего HasExited
        // не читается — смерть дерева подтверждается этой записью.
        public readonly List<Process> Exited = [];
        public int StartCount;

        public bool IsSandboxed => false;
        public bool TargetIsWindows => OperatingSystem.IsWindows();
        public IPathMapper Paths => IdentityPathMapper.Instance;
        public string ClaudeCliCommand => "opencode";
        public string HostTempDir => Path.GetTempPath();
        public string? McpApiUrlOverride => null;

        public Process Start(ProcessSpec spec)
        {
            Interlocked.Increment(ref StartCount);
            lock (Specs) Specs.Add(spec);
            var process = LocalProcessRunner.Instance.Start(new ProcessSpec
            {
                FileName = OperatingSystem.IsWindows() ? "cmd.exe" : "/bin/sh",
                // exec: «сервер» — сам sleep, без дочернего процесса (иначе осиротевший потомок
                // держал бы stdout и Exited не пришёл вовремя).
                Args = OperatingSystem.IsWindows() ? ["/c", "ping -n 120 127.0.0.1 >nul"] : ["-c", "exec sleep 120"],
                WorkingDirectory = spec.WorkingDirectory,
                StdioEncoding = spec.StdioEncoding,
                EnableRaisingEvents = spec.EnableRaisingEvents,
                RedirectStdin = spec.RedirectStdin,
                Track = false,
            });
            process.Exited += (_, _) => { lock (Exited) Exited.Add(process); };
            lock (Processes) Processes.Add(process);
            return process;
        }

        public int EstimateCommandLineLength(ProcessSpec spec) => 10;

        public void Kill(Process process, string? turnId = null)
        {
            lock (Killed) Killed.Add(process.Id.ToString());
            try
            {
                process.Kill(entireProcessTree: true);
                // Ждём выхода СЮДА: OpenCodeProcess.Kill сразу диспозит Process-объект,
                // и асинхронное событие Exited не успело бы записаться в список.
                try { process.WaitForExit(3000); } catch { /* уже мёртв */ }
            }
            catch { /* уже мёртв */ }
        }
    }

    // ─── Класс запуска/отказов (c1) ─────────────────────────────────────────────────────────

    private readonly string _tempBase = Path.Combine(Path.GetTempPath(), "oc-pilot-" + Guid.NewGuid().ToString("N"));
    private readonly GatewayTestKit _kit = new();
    private readonly TurnTokenService _tokens = new(new TurnEventBus());
    private readonly List<FakeOpenCodeServer> _servers = [];
    private readonly List<FakeOpenCodeLauncher> _launchers = [];

    public async Task InitializeAsync() => Directory.CreateDirectory(_tempBase);

    public async Task DisposeAsync()
    {
        foreach (var server in _servers) await server.DisposeAsync();
        foreach (var launcher in _launchers)
            foreach (var process in launcher.Processes)
            {
                try { if (!process.HasExited) process.Kill(entireProcessTree: true); } catch { /* уже мёртв */ }
                ProcessTestCleanup.SafeDispose(process);
            }
        _kit.Dispose();
        if (Directory.Exists(_tempBase)) Directory.Delete(_tempBase, recursive: true);
        await Task.CompletedTask;
    }

    private ServerTurnGateway NewGateway()
    {
        // Маршрут только через провайдера (подписки пилоту не выдаются — «не OpenCode Go»).
        _kit.Options.CurrentValue = new LlmGatewayOptions
        {
            Enabled = true, AllowSubscriptions = false, AnthropicBaseUrl = "https://anthropic.test",
        };
        return new ServerTurnGateway(_kit.Selector, _tokens, _kit.Options);
    }

    private FakeOpenCodeLauncher NewLauncher()
    {
        var launcher = new FakeOpenCodeLauncher();
        _launchers.Add(launcher);
        return launcher;
    }

    // Строгий режим (по умолчанию): двойник сверяет Basic-пароль со своим Password — для
    // проверок авторизации. acceptAnyBasic — сценарии адаптера, где пароль scope'а
    // генерируется внутри OpenCodeProcess и заранее двойнику не известен (ставится через
    // server.Password = process.Password до первого запроса).
    private async Task<FakeOpenCodeServer> NewServerAsync(bool acceptAnyBasic = false)
    {
        var server = await FakeOpenCodeServer.StartAsync(acceptAnyBasic: acceptAnyBasic);
        _servers.Add(server);
        return server;
    }

    private OpenCodeProcess NewProcess(string owner, string chatId, FakeOpenCodeLauncher launcher,
        ServerTurnGateway gateway, string baseUrl, string root,
        IReadOnlyDictionary<string, OpenCodeMcpServer>? mcp = null, TimeSpan? readyTimeout = null,
        Func<int, Exception?>? faultHook = null) =>
        new(new OpenCodeProcessOptions
        {
            OwnerId = owner,
            ChatId = chatId,
            RootPath = root,
            Model = "deepseek-v4-flash",
            Launcher = launcher,
            Gateway = gateway,
            LlmGatewayApiUrl = "http://ccs-gw.test:5000",
            ApiBaseUrlOverride = baseUrl,
            McpServers = mcp,
            TempBase = _tempBase,
            ReadyTimeout = readyTimeout ?? TimeSpan.FromSeconds(20),
            ScopeDirDeleteFaultHook = faultHook,
        });

    private string NewRoot(string name)
    {
        var root = Path.Combine(_tempBase, "project-" + name);
        Directory.CreateDirectory(root);
        return root;
    }

    private static async Task WaitUntilAsync(Func<bool> condition, int timeoutMs = 5000)
    {
        var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        while (!condition() && DateTime.UtcNow < deadline) await Task.Delay(30);
    }

    // c1: два владельца одного чата — два независимых сервера-области: раздельные scope-каталоги
    // (ВНЕ рабочего корня), раздельные пароли, раздельные токены шлюза, раздельные MCP-записи.
    [Fact]
    public async Task ДваВладельцаДваПроцессаРаздельныеКаталогиПаролиТокеныMcp()
    {
        var root = NewRoot("two-owners");
        var launcher = NewLauncher();
        var gateway = NewGateway();
        var mcpA = new Dictionary<string, OpenCodeMcpServer>
        {
            ["tasks"] = new("http://a.test/mcp", new Dictionary<string, string> { ["X-Owner"] = "owner-1" }),
        };
        var mcpB = new Dictionary<string, OpenCodeMcpServer>
        {
            ["tasks"] = new("http://b.test/mcp", new Dictionary<string, string> { ["X-Owner"] = "owner-2" }),
        };
        var serverA = await NewServerAsync();
        var serverB = await NewServerAsync();
        var pa = NewProcess("owner-1", "chat-1", launcher, gateway, serverA.BaseUrl, root, mcpA);
        var pb = NewProcess("owner-2", "chat-1", launcher, gateway, serverB.BaseUrl, root, mcpB);
        serverA.Password = pa.Password;
        serverB.Password = pb.Password;

        await pa.StartAsync();
        await pb.StartAsync();

        // Два процесса, две области.
        launcher.StartCount.Should().Be(2);
        pa.ScopeDir.Should().NotBe(pb.ScopeDir);
        pa.Password.Should().NotBe(pb.Password, "секрет scope'а свой у каждой области");
        pa.Port.Should().NotBe(pb.Port);
        pa.GatewayTurnId.Should().NotBe(pb.GatewayTurnId, "токен шлюза свой у каждой области");
        // Конфиг/данные/журналы — вне рабочих корней чата.
        Path.GetFullPath(pa.ScopeDir).StartsWith(Path.GetFullPath(root), StringComparison.Ordinal).Should().BeFalse();
        Path.GetFullPath(pb.ScopeDir).StartsWith(Path.GetFullPath(root), StringComparison.Ordinal).Should().BeFalse();
        Directory.Exists(pa.ConfigDir).Should().BeTrue();
        // Раздельные MCP-записи и раздельные токены в конфигах (форма — «mcp»→«servers» и
        // «providers», сверено с OpenAPI тега v2.5.1 — H4B).
        var cfgA = JsonDocument.Parse(await File.ReadAllTextAsync(Path.Combine(pa.ConfigDir, "opencode.json")));
        var cfgB = JsonDocument.Parse(await File.ReadAllTextAsync(Path.Combine(pb.ConfigDir, "opencode.json")));
        cfgA.RootElement.GetProperty("mcp").GetProperty("servers").GetProperty("tasks").GetProperty("url").GetString()
            .Should().Be("http://a.test/mcp");
        cfgB.RootElement.GetProperty("mcp").GetProperty("servers").GetProperty("tasks").GetProperty("url").GetString()
            .Should().Be("http://b.test/mcp");
        var tokenA = cfgA.RootElement.GetProperty("providers").GetProperty(OpenCodeContract.ProviderKey)
            .GetProperty("headers").GetProperty("X-Turn-Token").GetString();
        var tokenB = cfgB.RootElement.GetProperty("providers").GetProperty(OpenCodeContract.ProviderKey)
            .GetProperty("headers").GetProperty("X-Turn-Token").GetString();
        tokenA.Should().NotBeNullOrEmpty().And.NotBe(tokenB);
        // Адрес каждого scope'а — его собственный двойник.
        pa.ServerInfo!.Version.Should().Be(OpenCodeContract.ExpectedServerVersion);
        pb.ServerInfo!.Version.Should().Be(OpenCodeContract.ExpectedServerVersion);
    }

    // c1: доступ по родному ID без пароля scope'а — запрещён (двойник сверяет Basic, как
    // authorization.ts тега); правильный пароль scope'а — проходит.
    [Fact]
    public async Task ДоступПоОдномуIdБезПароляЗапрещён()
    {
        var root = NewRoot("auth");
        var launcher = NewLauncher();
        var server = await NewServerAsync(); // строгий режим
        var process = NewProcess("owner-1", "chat-1", launcher, NewGateway(), server.BaseUrl, root);
        server.Password = process.Password;
        await process.StartAsync();

        using var http = new HttpClient { BaseAddress = new Uri(server.BaseUrl) };
        // Без заголовка авторизации.
        (await http.GetAsync("/api/session")).StatusCode.Should().Be(HttpStatusCode.Unauthorized);
        // С чужим паролем.
        using (var wrong = new HttpRequestMessage(HttpMethod.Get, "/api/session"))
        {
            wrong.Headers.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue(
                "Basic", Convert.ToBase64String(Encoding.UTF8.GetBytes("opencode:чужой-пароль")));
            (await http.SendAsync(wrong)).StatusCode.Should().Be(HttpStatusCode.Unauthorized);
        }
        // С паролем scope'а — доступ есть.
        using (var right = new HttpRequestMessage(HttpMethod.Get, "/api/session"))
        {
            right.Headers.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue(
                "Basic", Convert.ToBase64String(Encoding.UTF8.GetBytes("opencode:" + process.Password)));
            (await http.SendAsync(right)).StatusCode.Should().Be(HttpStatusCode.OK);
        }
        // Клиент адаптера действительно ходит со своим Basic-паролем scope'а.
        var expected = "Basic " + Convert.ToBase64String(Encoding.UTF8.GetBytes("opencode:" + process.Password));
        server.AuthHeads.Should().Contain(expected);
        // Родной ID сессии не заменяет авторизацию: запрос с ID и без пароля — 401.
        using (var byId = new HttpRequestMessage(HttpMethod.Get, "/api/session/unknown-native-id"))
        {
            (await http.SendAsync(byId)).StatusCode.Should().Be(HttpStatusCode.Unauthorized);
        }
    }

    // c1: чужая версия сервера — отказ ДО отправки (ноль ходов, scope-каталог убран, токен отозван).
    [Fact]
    public async Task ЧужаяВерсияОтказДоОтправки()
    {
        var root = NewRoot("version");
        var launcher = NewLauncher();
        var server = await NewServerAsync();
        server.InfoVersion = "2.4.0";
        var process = NewProcess("owner-1", "chat-1", launcher, NewGateway(), server.BaseUrl, root);
        server.Password = process.Password;

        var refusal = await Assert.ThrowsAsync<OpenCodeServerRefusedException>(() => process.StartAsync());
        refusal.Message.Should().Contain("2.4.0");
        server.Prompts.IsEmpty.Should().BeTrue("отказ ДО любой отправки хода");
        Directory.Exists(process.ScopeDir).Should().BeFalse("scope-каталог (с токеном шлюза) удалён при отказе");
        _tokens.ActiveCount.Should().Be(0, "токен шлюза отозван при отказе запуска");
    }

    // c1: незамкнутый (вне loopback) адрес и отсутствие заявленного адреса — отказ до отправки.
    [Fact]
    public async Task НезамкнутыйАдресИПустойАдресОтказ()
    {
        var root = NewRoot("loopback");
        var launcher = NewLauncher();
        var server = await NewServerAsync();
        var process = NewProcess("owner-1", "chat-1", launcher, NewGateway(), server.BaseUrl, root);
        server.Password = process.Password;

        server.InfoUrlsOverride = ["http://10.1.2.3:9000"];
        var refusal = await Assert.ThrowsAsync<OpenCodeServerRefusedException>(() => process.StartAsync());
        refusal.Message.Should().Contain("незамкнутый адрес");

        server.InfoUrlsOverride = [];
        refusal = await Assert.ThrowsAsync<OpenCodeServerRefusedException>(() => process.StartAsync());
        refusal.Message.Should().Contain("не заявил адрес");
        server.Prompts.IsEmpty.Should().BeTrue();
        Directory.Exists(process.ScopeDir).Should().BeFalse();
    }

    // c1: нет изоляции (нет IProcessLauncher) / нет шлюза /gw — отказ ДО запуска, ноль процессов
    // и ноль HTTP-запросов к серверу.
    [Fact]
    public async Task БезИзоляцииИБезШлюзаОтказДоЗапуска()
    {
        var root = NewRoot("isolation");
        var launcher = NewLauncher();
        var server = await NewServerAsync();
        var baseUrl = server.BaseUrl;

        // Нет ланчера — нет изоляции.
        var noLauncher = new OpenCodeProcess(new OpenCodeProcessOptions
        {
            OwnerId = "owner-1", ChatId = "chat-1", RootPath = root, Model = "deepseek-v4-flash",
            Launcher = null, Gateway = NewGateway(), LlmGatewayApiUrl = "http://ccs-gw.test:5000",
            ApiBaseUrlOverride = baseUrl, TempBase = _tempBase,
        });
        var refusal = await Assert.ThrowsAsync<OpenCodeServerRefusedException>(() => noLauncher.StartAsync());
        refusal.Message.Should().Contain("ILauncherFactory");

        // Нет шлюза /gw — нативный антропик-совместимый маршрут нечем собрать.
        var noGateway = new OpenCodeProcess(new OpenCodeProcessOptions
        {
            OwnerId = "owner-1", ChatId = "chat-1", RootPath = root, Model = "deepseek-v4-flash",
            Launcher = launcher, Gateway = null, LlmGatewayApiUrl = "http://ccs-gw.test:5000",
            ApiBaseUrlOverride = baseUrl, TempBase = _tempBase,
        });
        refusal = await Assert.ThrowsAsync<OpenCodeServerRefusedException>(() => noGateway.StartAsync());
        refusal.Message.Should().Contain("шлюз");

        // Нет адреса шлюза — тот же отказ.
        var noUrl = new OpenCodeProcess(new OpenCodeProcessOptions
        {
            OwnerId = "owner-1", ChatId = "chat-1", RootPath = root, Model = "deepseek-v4-flash",
            Launcher = launcher, Gateway = NewGateway(), LlmGatewayApiUrl = null,
            ApiBaseUrlOverride = baseUrl, TempBase = _tempBase,
        });
        refusal = await Assert.ThrowsAsync<OpenCodeServerRefusedException>(() => noUrl.StartAsync());
        refusal.Message.Should().Contain("шлюз");

        launcher.StartCount.Should().Be(0, "отказ ДО запуска процесса");
        server.InfoRequests.Should().Be(0, "отказ ДО любого HTTP");
    }

    // c1/c2: сервер не стал готовым за отведённый тайм-аут — запуск отклонён, дерево процесса
    // погашено, scope-каталог удалён, токен отозван, активных подключений не осталось.
    [Fact]
    public async Task ТаймАутГотовностиДеревоПогашено()
    {
        var root = NewRoot("ready-timeout");
        var launcher = NewLauncher();
        var server = await NewServerAsync();
        server.InfoDelay = TimeSpan.FromSeconds(30); // не успеет за ReadyTimeout
        var process = NewProcess("owner-1", "chat-1", launcher, NewGateway(), server.BaseUrl, root,
            readyTimeout: TimeSpan.FromMilliseconds(700));
        server.Password = process.Password;

        var refusal = await Assert.ThrowsAsync<OpenCodeServerRefusedException>(() => process.StartAsync());
        refusal.Message.Should().Contain("не стал готовым");

        // Дерево погашено: вызван Kill ланчера, процесс реально вышел (Process-объект
        // диспозится OpenCodeProcess.Kill — факт выхода фиксирует ланчер).
        launcher.Killed.Should().HaveCount(1);
        var cli = launcher.Processes[^1];
        var deadline = DateTime.UtcNow.AddSeconds(5);
        while (!launcher.Exited.Contains(cli) && DateTime.UtcNow < deadline) await Task.Delay(50);
        launcher.Exited.Contains(cli).Should().BeTrue("дерево процесса погашено при отказе запуска");
        Directory.Exists(process.ScopeDir).Should().BeFalse();
        _tokens.ActiveCount.Should().Be(0);
        Volatile.Read(ref server.ActiveConnections).Should().Be(0, "поток событий не открывался");
    }

    // c1: чужой пароль (двойник ждёт свой) — auth-проба даёт 401, запуск отклонён до отправки.
    [Fact]
    public async Task ЧужойПарольОтказПробыАвторизации()
    {
        var root = NewRoot("wrong-password");
        var launcher = NewLauncher();
        var server = await NewServerAsync(); // строгий режим, пароль "scope-password" по умолчанию
        var process = NewProcess("owner-1", "chat-1", launcher, NewGateway(), server.BaseUrl, root);
        // Пароль scope'а процессу подменяем НЕЛЬЗЯ (генерируется в конструкторе) — двойник
        // ждёт другой, значит сервер «чужой»: 401 на auth-пробе.

        var refusal = await Assert.ThrowsAsync<OpenCodeServerRefusedException>(() => process.StartAsync());
        refusal.Message.Should().Contain("не принял пароль scope'а");
        server.Prompts.IsEmpty.Should().BeTrue();
        Directory.Exists(process.ScopeDir).Should().BeFalse();
        _tokens.ActiveCount.Should().Be(0);
    }

    // c3 (факты запуска отделены от двойника): спецификация запуска процесса — args serve на
    // loopback с зарезервированным портом, cwd чата, Track=true, чистое окружение.
    [Fact]
    public async Task ФактыЗапускаСпецификацияПроцесса()
    {
        var root = NewRoot("facts");
        var launcher = NewLauncher();
        var server = await NewServerAsync();
        var process = NewProcess("owner-1", "chat-1", launcher, NewGateway(), server.BaseUrl, root);
        server.Password = process.Password;
        await process.StartAsync();

        var spec = launcher.Specs.Single();
        spec.Args.Should().Equal("serve", "--hostname", "127.0.0.1", "--port",
            process.Port.ToString(System.Globalization.CultureInfo.InvariantCulture));
        spec.WorkingDirectory.Should().Be(root);
        spec.Track.Should().BeTrue("смерть родителя: реестр процессов косит сироту и расстреливает дерево");
        spec.TurnId.Should().Be("chat-1");
        spec.SessionId.Should().Be("chat-1");

        // Окружение: только разрешённое; HOME/TMPDIR — в scope-каталоге, XDG — в пер-чат
        // DataDir (переживает пересоздание адаптера, D16-H6W), НЕ в рабочем корне.
        spec.Env!["OPENCODE_PASSWORD"].Should().Be(process.Password);
        spec.Env["HOME"].Should().Be(process.HomeDir);
        spec.Env["TMPDIR"].Should().Be(process.TempScopeDir);
        spec.Env["XDG_DATA_HOME"].Should().StartWith(process.DataDir);
        spec.Env["OPENCODE_DISABLE_PROJECT_CONFIG"].Should().Be("1");
        spec.Env["NO_PROXY"].Should().Be("*");
        spec.Env.Keys.Any(k => k.StartsWith("ANTHROPIC", StringComparison.Ordinal)
            || k.StartsWith("CLAUDE", StringComparison.Ordinal)).Should().BeFalse(
                "ключи провайдеров и учётки CLI пилоту не выдаются");
        Path.GetFullPath(spec.Env["HOME"]).StartsWith(Path.GetFullPath(root), StringComparison.Ordinal)
            .Should().BeFalse("HOME вне рабочих корней чата");

        // Снятое унаследованное: весь прод-набор провайдеров + секреты/конфиги/прокси OpenCode.
        spec.ClearEnv.Should().Contain(LlmProviderRegistry.ProviderEnvKeys);
        foreach (var key in new[]
                 {
                     "NODE_OPTIONS", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "OPENCODE_CONFIG",
                     "OPENCODE_CONFIG_CONTENT", "OPENCODE_SERVER_PASSWORD", "CLAUDE_CODE_OAUTH_TOKEN",
                 })
            spec.ClearEnv.Should().Contain(key);
    }

    // Конкурентность: потолок одновременных стартов — StartLimit (4): шестой-восьмой старт
    // ждёт гейт, пока предыдущая четвёрка не прошла готовность.
    [Fact]
    public async Task ОграниченныйСтартГейтНеПропускаетБольшеЧетырёх()
    {
        var root = NewRoot("start-limit");
        var launcher = NewLauncher();
        var gateway = NewGateway();
        var blocker = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var processes = new List<OpenCodeProcess>();
        for (var i = 0; i < 6; i++)
        {
            var server = await NewServerAsync();
            server.InfoBlocker = blocker.Task; // опрос готовности висит до завершения блокировки
            var process = NewProcess("owner-" + i, "chat-1", launcher, gateway, server.BaseUrl, root,
                readyTimeout: TimeSpan.FromSeconds(30));
            server.Password = process.Password;
            processes.Add(process);
        }

        var starts = processes.Select(p => p.StartAsync()).ToList();
        await Task.Delay(800); // все шесть успели дойти до гейта/опроса

        OpenCodeProcess.StartGate.CurrentCount.Should().Be(0,
            "все четыре слота гейта заняты, оставшиеся старты ждут");
        Volatile.Read(ref launcher.StartCount).Should().BeLessOrEqualTo(OpenCodeProcess.StartLimit,
            "за пределами гейта не поднимается ни одного процесса");

        blocker.SetResult(); // готовность открыта — остальные старты проходят
        await Task.WhenAll(starts);

        Volatile.Read(ref launcher.StartCount).Should().Be(6);
        // Гейт вернул все слоты (finally каждого StartAsync).
        var deadline = DateTime.UtcNow.AddSeconds(2);
        while (OpenCodeProcess.StartGate.CurrentCount != OpenCodeProcess.StartLimit && DateTime.UtcNow < deadline)
            await Task.Delay(40);
        OpenCodeProcess.StartGate.CurrentCount.Should().Be(OpenCodeProcess.StartLimit);
    }

    // ─── Блокер C-H4A-1: уборка и отзыв на КАЖДОМ выходе ────────────────────────────────────

    // Естественная смерть серверного процесса (внешний kill при живом бэкенде — образец
    // ProcessRegistry): уборка происходит и БЕЗ Kill — scope-каталог (с X-Turn-Token внутри)
    // удалён, токен шлюза отозван и не остаётся валидным в памяти шлюза до 24ч.
    [Fact]
    public async Task ЕстественнаяСмертьПроцессаУбираетКаталогИОтзываетТокен()
    {
        var root = NewRoot("natural-death");
        var launcher = NewLauncher();
        var server = await NewServerAsync();
        var process = NewProcess("owner-1", "chat-1", launcher, NewGateway(), server.BaseUrl, root);
        server.Password = process.Password;
        await process.StartAsync();

        Directory.Exists(process.ScopeDir).Should().BeTrue();
        _tokens.ActiveCount.Should().Be(1, "токен Process-lifetime активен, пока сервер жив");

        // Внешний kill: OpenCodeProcess.Kill НЕ зовётся — только факт смерти процесса
        // (хук уборки — Exited-обработчик).
        launcher.Processes.Single().Kill(entireProcessTree: true);

        await WaitUntilAsync(() => !Directory.Exists(process.ScopeDir));
        Directory.Exists(process.ScopeDir).Should().BeFalse(
            "уборка и на естественной смерти: каталог с X-Turn-Token не остаётся на диске");
        _tokens.ActiveCount.Should().Be(0, "токен отозван при естественной смерти, а не оставлен валидным на 24ч");
        process.GatewayTurnId.Should().BeNull();
    }

    // IO-ошибка удаления каталога ПОВТОРЯЕТСЯ, а не глотается: первые две попытки падают
    // (инъекция сбоя через шов опций), третья проходит — каталог удалён.
    [Fact]
    public async Task IoОшибкаУдаленияКаталогаПовторяетсяНеГлотается()
    {
        var root = NewRoot("io-retry");
        var launcher = NewLauncher();
        var server = await NewServerAsync();
        var attempts = 0;
        var process = NewProcess("owner-1", "chat-1", launcher, NewGateway(), server.BaseUrl, root,
            faultHook: attempt =>
            {
                Interlocked.Increment(ref attempts);
                return attempt < 3 ? new IOException("injected failure") : null;
            });
        server.Password = process.Password;
        await process.StartAsync();

        launcher.Processes.Single().Kill(entireProcessTree: true);

        await WaitUntilAsync(() => Volatile.Read(ref attempts) >= 3);
        await WaitUntilAsync(() => !Directory.Exists(process.ScopeDir));
        Directory.Exists(process.ScopeDir).Should().BeFalse("после повторов каталог удалён");
        Volatile.Read(ref attempts).Should().Be(3, "попытки 1-2 упали с инъекцией, попытка 3 удалила каталог");
    }

    // Постоянный сбой удаления: все попытки исчерпаны, сбой залогирован, но НЕ урон в вызывающего
    // (смерть процесса происходит в потоке пула — неуправляемое исключение уронило бы бэкенд):
    // каталог остаётся (следующая уборка повторит), токен отозван независимо от удаления.
    [Fact]
    public async Task ПостояннаяIoОшибкаКаталогНеУдаляетсяНоВызовНеПадает()
    {
        var root = NewRoot("io-permanent");
        var launcher = NewLauncher();
        var server = await NewServerAsync();
        var attempts = 0;
        var process = NewProcess("owner-1", "chat-1", launcher, NewGateway(), server.BaseUrl, root,
            faultHook: _ => { Interlocked.Increment(ref attempts); return new IOException("всегда падает"); });
        server.Password = process.Password;
        await process.StartAsync();

        launcher.Processes.Single().Kill(entireProcessTree: true);
        await WaitUntilAsync(() => Volatile.Read(ref attempts) >= OpenCodeProcess.ScopeDirDeleteAttempts);

        Volatile.Read(ref attempts).Should().Be(OpenCodeProcess.ScopeDirDeleteAttempts,
            "удаление повторялось отведённое число попыток, а не глоталось одной");
        Directory.Exists(process.ScopeDir).Should().BeTrue("каталог остаётся — уборка повторится на следующем выходе");
        _tokens.ActiveCount.Should().Be(0, "отзыв токена не зависит от удаления каталога");
    }
}

// Факты запуска БЕЗ двойника (c3: отделены от тестов на двойнике): чистые builders конфига
// scope'а, окружения и снятого унаследованного, loopback-проверка, сегменты и секрет.
public sealed class OpenCodeLaunchFactsTests
{
    // Форма конфига сверена с OpenAPI/схемами тега v2.5.1 (H4B): верхний ключ провайдеров —
    // «providers» (Config.Info), пакет — «package», опции пакета — «settings», заголовок —
    // overlay «headers»; MCP — «mcp»→«servers» с ЯВНЫМ codemode:false (дефолт тега true:
    // без явного false тулзы MCP ушли бы через Code Mode VM — скрытый контур исполнения;
    // инвариант H4B). Записи «enabled» в схеме тега НЕТ (строгий Mcp.RemoteConfig).
    [Fact]
    public void КонфигScopeАдресШлюзаТокенИMcpПоScopeУ()
    {
        var cfg = OpenCodeProcess.BuildConfigJson("http://gw.test/gw/t/turn-1/llm", "tok-1",
            "deepseek-v4-flash",
            new Dictionary<string, OpenCodeMcpServer>
            {
                ["tasks"] = new("http://mcp.test/mcp", new Dictionary<string, string> { ["X-T"] = "t" }),
            },
            codeMode: false); // серия codemode:false (H6W): инвариант H4B — прямые вызовы
        using var doc = JsonDocument.Parse(cfg);
        var provider = doc.RootElement.GetProperty("providers").GetProperty(OpenCodeContract.ProviderKey);
        provider.GetProperty("package").GetString().Should().Be("@ai-sdk/anthropic");
        provider.GetProperty("settings").GetProperty("baseURL").GetString()
            .Should().Be("http://gw.test/gw/t/turn-1/llm/v1", "нативный антропик-совместимый — только через /gw (+ /v1 под AI SDK)");
        provider.GetProperty("headers").GetProperty("X-Turn-Token").GetString()
            .Should().Be("tok-1");
        provider.GetProperty("settings").GetProperty("apiKey").GetString().Should().NotBeNullOrEmpty(
            "заглушка: реальные учётные данные подставляет шлюз");
        doc.RootElement.GetProperty("model").GetString().Should().Be("ccs-gw/deepseek-v4-flash");
        var mcp = doc.RootElement.GetProperty("mcp").GetProperty("servers").GetProperty("tasks");
        mcp.GetProperty("type").GetString().Should().Be("remote");
        mcp.GetProperty("url").GetString().Should().Be("http://mcp.test/mcp");
        mcp.GetProperty("headers").GetProperty("X-T").GetString().Should().Be("t");
        mcp.GetProperty("codemode").GetBoolean().Should().BeFalse(
            "инвариант H4B: MCP-тулзы ПРЯМЫЕ, Code Mode (дефолт тега true) пилоту выключен");
        mcp.TryGetProperty("enabled", out _).Should().BeFalse(
            "схема тега строгая (Mcp.RemoteConfig): поля «enabled» нет");

        // Другой scope — другой конфиг: токены и MCP не делятся (раздельные соединения — c1).
        var cfg2 = OpenCodeProcess.BuildConfigJson("http://gw.test/gw/t/turn-2/llm", "tok-2",
            "deepseek-v4-flash", mcpServers: null, codeMode: false);
        cfg2.Should().NotBe(cfg);
        using var doc2 = JsonDocument.Parse(cfg2);
        doc2.RootElement.GetProperty("mcp").GetProperty("servers").ValueKind.Should().Be(JsonValueKind.Object);
        doc2.RootElement.GetProperty("mcp").GetProperty("servers").EnumerateObject().MoveNext().Should().BeFalse(
            "scope без MCP-серверов: секция пустая");
    }

    [Fact]
    public void ОкружениеСобираетсяСНуляСекретомИОтключениями()
    {
        var env = OpenCodeProcess.BuildEnv("/tmp/h", "/tmp/t", "/tmp/d", "/tmp/c", "pw");
        env["HOME"].Should().Be("/tmp/h");
        env["TMPDIR"].Should().Be("/tmp/t");
        env["XDG_DATA_HOME"].Should().Be(Path.Combine("/tmp/d", "data"));
        env["XDG_STATE_HOME"].Should().Be(Path.Combine("/tmp/d", "state"));
        env["XDG_CACHE_HOME"].Should().Be(Path.Combine("/tmp/d", "cache"));
        env["OPENCODE_CONFIG_DIR"].Should().Be("/tmp/c");
        env["OPENCODE_PASSWORD"].Should().Be("pw");
        // Обнаружение конфигов и внешних источников отключено (У10 справки OC-ISO §4.2).
        env["OPENCODE_DISABLE_PROJECT_CONFIG"].Should().Be("1");
        env["OPENCODE_DISABLE_CLAUDE_CODE"].Should().Be("1");
        env["OPENCODE_DISABLE_MODELS_FETCH"].Should().Be("1");
        env["OPENCODE_DISABLE_FILEWATCHER"].Should().Be("1");
        env["NO_PROXY"].Should().Be("*");
        env["LANG"].Should().Be("C.UTF-8");
        // Ни ключей провайдеров, ни учёток CLI: allow-list, не deny-list.
        env.Keys.Any(k => k.StartsWith("ANTHROPIC", StringComparison.Ordinal)
            || k.StartsWith("CLAUDE", StringComparison.Ordinal)).Should().BeFalse();
    }

    [Fact]
    public void УнаследованноеСнимаетсяВесьПродНаборИПрокси()
    {
        var clear = OpenCodeProcess.BuildClearEnv();
        LlmProviderRegistry.ProviderEnvKeys.Should().OnlyContain(k => clear.Contains(k),
            "весь прод-набор ключей провайдеров снимается");
        foreach (var key in new[]
                 {
                     "NODE_OPTIONS", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "OPENCODE_CONFIG",
                     "OPENCODE_CONFIG_CONTENT", "OPENCODE_SERVER_PASSWORD", "CLAUDE_CODE_OAUTH_TOKEN",
                     "OPENCODE_CLAUDE_PATH",
                 })
            clear.Should().Contain(key);
    }

    [Fact]
    public void LoopbackПроверкаАдресов()
    {
        OpenCodeProcess.IsLoopbackHttpUrl("http://127.0.0.1:123").Should().BeTrue();
        OpenCodeProcess.IsLoopbackHttpUrl("http://localhost:123").Should().BeTrue();
        OpenCodeProcess.IsLoopbackHttpUrl("http://10.0.0.5:123").Should().BeFalse();
        OpenCodeProcess.IsLoopbackHttpUrl("http://example.com:80").Should().BeFalse();
        OpenCodeProcess.IsLoopbackHttpUrl("ftp://127.0.0.1/").Should().BeFalse();
        OpenCodeProcess.IsLoopbackHttpUrl("").Should().BeFalse();
        OpenCodeProcess.IsLoopbackHttpUrl("не адрес").Should().BeFalse();
    }

    [Fact]
    public void СегментыСекретScopeА()
    {
        OpenCodeProcess.SafeSegment("../../etc/passwd").Should().Be("etcpasswd");
        OpenCodeProcess.SafeSegment("owner/1").Should().Be("owner1");
        OpenCodeProcess.SafeSegment("").Should().Be("scope");
        OpenCodeProcess.SafeSegment(new string('x', 60)).Should().HaveLength(48);

        var s1 = OpenCodeProcess.NewScopeSecret();
        var s2 = OpenCodeProcess.NewScopeSecret();
        s1.Should().NotBe(s2, "секрет scope'а необратимо свой у каждой области");
        s1.Should().MatchRegex("^[A-Za-z0-9_-]+$", "base64url: без +, / и =");
    }
}
// Поток событий (c2/c3): фильтры области/векасти/поколения/закрытия, ServerRace, обрыв и
// переподключение, маппинг «один блок — одна карточка». Смерть процесса — в сессионном классе.
[Collection(TestCollections.OpenCodePilot)]
public sealed class OpenCodeProcessEventsTests : IAsyncLifetime
{
    private readonly string _tempBase = Path.Combine(Path.GetTempPath(), "oc-events-" + Guid.NewGuid().ToString("N"));
    private readonly List<OpenCodeProcessTests.FakeOpenCodeServer> _servers = [];
    private readonly List<OpenCodeProcess> _processes = [];
    private readonly List<OpenCodeEvents> _events = [];

    public Task InitializeAsync()
    {
        Directory.CreateDirectory(_tempBase);
        return Task.CompletedTask;
    }

    public async Task DisposeAsync()
    {
        foreach (var events in _events) await events.DisposeAsync();
        foreach (var process in _processes) await process.DisposeAsync();
        foreach (var server in _servers) await server.DisposeAsync();
        if (Directory.Exists(_tempBase)) Directory.Delete(_tempBase, recursive: true);
    }

    // Событийный адаптер на НЕзапущенном процессе: ридер ходит настоящим HTTP к двойнику,
    // сам процесс не поднимается (запуск и отказы — OpenCodeProcessTests). Пароль scope'а
    // генерируется в конструкторе, поэтому двойнику он ставится до первого запроса.
    // onMessage — шов ленты (тесты окна C-D-H4A): по умолчанию сообщения копятся в messages.
    private async Task<(OpenCodeProcessTests.FakeOpenCodeServer server, OpenCodeProcess process,
            OpenCodeEvents events, List<ServerMessage> messages)> StartEventsAsync(
        string sessionId, Func<ServerMessage, Task>? onMessage = null)
    {
        var server = await OpenCodeProcessTests.FakeOpenCodeServer.StartAsync();
        _servers.Add(server);
        var process = new OpenCodeProcess(new OpenCodeProcessOptions
        {
            OwnerId = "owner-1", ChatId = "chat-1", RootPath = _tempBase,
            Model = "deepseek-v4-flash", ApiBaseUrlOverride = server.BaseUrl, TempBase = _tempBase,
        });
        _processes.Add(process);
        server.Password = process.Password;
        var messages = new List<ServerMessage>();
        var events = new OpenCodeEvents(process, sessionId,
            onMessage ?? (m => { lock (messages) messages.Add(m); return Task.CompletedTask; }));
        _events.Add(events);
        await events.StartAsync();
        await server.WaitForConnectionsAsync(1);
        return (server, process, events, messages);
    }

    // Envelope V2Event тега v2.5.1: {id, created, type, durable{aggregateID, seq, version}, data}.
    private static string Envelope(string sessionId, string type, object data,
        string? eventId = null, long? seq = null, long? created = null)
    {
        var payload = new Dictionary<string, object?>
        {
            ["id"] = eventId ?? "evt-" + Guid.NewGuid().ToString("N"),
            ["created"] = created ?? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
            ["type"] = type,
            ["data"] = data,
        };
        if (seq is not null)
            payload["durable"] = new Dictionary<string, object?>
            {
                ["aggregateID"] = sessionId,
                ["seq"] = seq.Value,
                ["version"] = 1,
            };
        return JsonSerializer.Serialize(payload);
    }

    private static async Task WaitUntilAsync(Func<bool> condition, int timeoutMs = 4000)
    {
        var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        while (!condition() && DateTime.UtcNow < deadline) await Task.Delay(30);
        condition().Should().BeTrue("асинхронное ожидание уложилось в дедлайн");
    }

    // c3/ServerRace: ДВЕ сессии выдают события с ОДИНАКОВЫМ id — применяются только свои
    // (область — sessionID в payload, а не id кадра).
    [Fact]
    public async Task ServerRaceДвеСессииСОдинаковымиIdСобытийПрименяютсяТолькоСвои()
    {
        var (serverA, _, eventsA, msgsA) = await StartEventsAsync("sess-A");
        var (serverB, _, eventsB, msgsB) = await StartEventsAsync("sess-B");
        eventsA.ArmRun();
        eventsB.ArmRun();

        // Старты хода с ОДИНАКОВЫМ id события: область определяется по sessionID в payload,
        // а не по id кадра. КАЖДЫЙ кадр уходит ОБЕМ потокам (чужой кадр — попытка
        // «передачи не туда»): A активен по своему старту, чужой старт B не активирует.
        var startA = Envelope("sess-A", OpenCodeContract.EvExecutionStarted, new { sessionID = "sess-A" },
            eventId: "evt-shared-0", seq: 1);
        var startB = Envelope("sess-B", OpenCodeContract.EvExecutionStarted, new { sessionID = "sess-B" },
            eventId: "evt-shared-0", seq: 1);
        serverA.Emit(OpenCodeContract.EvExecutionStarted, startA);
        serverA.Emit(OpenCodeContract.EvExecutionStarted, startB);
        serverB.Emit(OpenCodeContract.EvExecutionStarted, startA);
        serverB.Emit(OpenCodeContract.EvExecutionStarted, startB);
        await WaitUntilAsync(() => eventsA.RunActive && eventsB.RunActive);

        // Дельты с тем же id события — разные области; каждая сессия видит ОБА кадра.
        var frameA = Envelope("sess-A", OpenCodeContract.EvTextDelta,
            new { sessionID = "sess-A", delta = "Текст-А" }, eventId: "evt-shared-1");
        var frameB = Envelope("sess-B", OpenCodeContract.EvTextDelta,
            new { sessionID = "sess-B", delta = "Текст-Б" }, eventId: "evt-shared-1");
        serverA.Emit(OpenCodeContract.EvTextDelta, frameA);
        serverA.Emit(OpenCodeContract.EvTextDelta, frameB);
        serverB.Emit(OpenCodeContract.EvTextDelta, frameA);
        serverB.Emit(OpenCodeContract.EvTextDelta, frameB);
        await WaitUntilAsync(() => msgsA.Count == 1 && msgsB.Count == 1, 6000);
        await Task.Delay(300); // страховка: ни одна сессия не получила лишнего

        msgsA.OfType<TextDeltaMessage>().Select(t => t.Text).Should()
            .Equal(new[] { "Текст-А" }, "чужой кадр с тем же id события не применён");
        msgsB.OfType<TextDeltaMessage>().Select(t => t.Text).Should().Equal("Текст-Б");
    }

    // c3: повторная доставка и отставной durable-кадр (seq не свежее) отбрасываются.
    [Fact]
    public async Task ПовторныеИОтставныеКадрыСоСтарымSeqОтбрасываются()
    {
        var (_, _, events, msgs) = await StartEventsAsync("sess-1");
        events.ArmRun();
        await events.ApplyRawFrameAsync(OpenCodeContract.EvExecutionStarted,
            Envelope("sess-1", OpenCodeContract.EvExecutionStarted, new { sessionID = "sess-1" }, seq: 1));
        events.RunActive.Should().BeTrue();

        await events.ApplyRawFrameAsync(OpenCodeContract.EvTextDelta,
            Envelope("sess-1", OpenCodeContract.EvTextDelta, new { sessionID = "sess-1", delta = "первый" }, seq: 5));
        await events.ApplyRawFrameAsync(OpenCodeContract.EvTextDelta,
            Envelope("sess-1", OpenCodeContract.EvTextDelta, new { sessionID = "sess-1", delta = "первый" }, seq: 5));
        await events.ApplyRawFrameAsync(OpenCodeContract.EvTextDelta,
            Envelope("sess-1", OpenCodeContract.EvTextDelta, new { sessionID = "sess-1", delta = "отставший" }, seq: 4));
        await events.ApplyRawFrameAsync(OpenCodeContract.EvTextDelta,
            Envelope("sess-1", OpenCodeContract.EvTextDelta, new { sessionID = "sess-1", delta = "второй" }, seq: 6));

        msgs.OfType<TextDeltaMessage>().Select(t => t.Text).Should().Equal("первый", "второй");
    }

    // c3: терминал один на ход; поздний кадр завершённого поколения ленту не оживляет.
    [Fact]
    public async Task ПозднийКадрПослеТерминалаНеОживляетЛенту()
    {
        var (_, _, events, msgs) = await StartEventsAsync("sess-1");
        events.ArmRun();
        await events.ApplyRawFrameAsync(OpenCodeContract.EvExecutionStarted,
            Envelope("sess-1", OpenCodeContract.EvExecutionStarted, new { sessionID = "sess-1" }, seq: 1));
        await events.ApplyRawFrameAsync(OpenCodeContract.EvTextDelta,
            Envelope("sess-1", OpenCodeContract.EvTextDelta, new { sessionID = "sess-1", delta = "текст" }, seq: 2));
        await events.ApplyRawFrameAsync(OpenCodeContract.EvExecutionSucceeded,
            Envelope("sess-1", OpenCodeContract.EvExecutionSucceeded, new { sessionID = "sess-1" }, seq: 3));
        // Поздний кадр старого поколения и повтор терминала.
        await events.ApplyRawFrameAsync(OpenCodeContract.EvTextDelta,
            Envelope("sess-1", OpenCodeContract.EvTextDelta, new { sessionID = "sess-1", delta = "поздний" }, seq: 4));
        await events.ApplyRawFrameAsync(OpenCodeContract.EvExecutionSucceeded,
            Envelope("sess-1", OpenCodeContract.EvExecutionSucceeded, new { sessionID = "sess-1" }, seq: 5));

        msgs.OfType<TextDeltaMessage>().Select(t => t.Text).Should().Equal("текст");
        var results = msgs.OfType<ResultMessage>().ToList();
        results.Should().HaveCount(1, "терминал один на ход/попытку");
        results[0].Subtype.Should().Be("success");
        events.LastTerminal.Should().Be(OpenCodeRunTerminal.Succeeded);
    }

    // c3: после закрытия адаптер не применяет НИЧЕГО — поздний кадр, доставленный транспортом
    // уже после DisposeAsync, в ленту не попадает.
    [Fact]
    public async Task ПозднийКадрПослеЗакрытияНеПрименяется()
    {
        var (server, _, events, msgs) = await StartEventsAsync("sess-1");
        events.ArmRun();
        await events.ApplyRawFrameAsync(OpenCodeContract.EvExecutionStarted,
            Envelope("sess-1", OpenCodeContract.EvExecutionStarted, new { sessionID = "sess-1" }, seq: 1));
        await events.DisposeAsync();
        await server.WaitForConnectionsAsync(0, 3000);

        // Поздние кадры: дельта текста и НЕдоставленный до закрытия терминал. Терминал
        // важен: дельту после закрытия отсевает и фильтр поколения (_runActive=false),
        // а execution.succeeded блокирует ТОЛЬКО фильтр ЗАКРЫТО — без него FinalizeAsync
        // эмитит Result уже после dispose.
        await events.ApplyRawFrameAsync(OpenCodeContract.EvTextDelta,
            Envelope("sess-1", OpenCodeContract.EvTextDelta, new { sessionID = "sess-1", delta = "поздний" }, seq: 2));
        await events.ApplyRawFrameAsync(OpenCodeContract.EvExecutionSucceeded,
            Envelope("sess-1", OpenCodeContract.EvExecutionSucceeded, new { sessionID = "sess-1" }, seq: 3));
        msgs.Should().BeEmpty("фильтр ЗАКРЫТО: после DisposeAsync ничего не применяется");
        events.RunActive.Should().BeFalse();
    }

    // c2: обрыв SSE-потока (поток volatile по договору тега) — переподключение и продолжение
    // приёма; после закрытия активных подключений не осталось.
    [Fact]
    public async Task ОбрывПотокаПереподключаетсяИПродолжаетПринимать()
    {
        var (server, _, events, msgs) = await StartEventsAsync("sess-1");
        events.ArmRun();
        server.Emit(OpenCodeContract.EvExecutionStarted,
            Envelope("sess-1", OpenCodeContract.EvExecutionStarted, new { sessionID = "sess-1" }, seq: 1));
        server.Emit(OpenCodeContract.EvTextDelta,
            Envelope("sess-1", OpenCodeContract.EvTextDelta, new { sessionID = "sess-1", delta = "до-обрыва" }, seq: 2));
        await WaitUntilAsync(() => msgs.Count == 1);

        server.BreakAllStreams(); // сервер рвёт стрим: события на время обрыва теряются
        await server.WaitForConnectionsAsync(0, 3000);
        await server.WaitForConnectionsAsync(1, 3000); // ридер переподключился (пауза 250 мс)
        server.Emit(OpenCodeContract.EvTextDelta,
            Envelope("sess-1", OpenCodeContract.EvTextDelta, new { sessionID = "sess-1", delta = "после-обрыва" }, seq: 3));
        await WaitUntilAsync(() => msgs.Count == 2);

        msgs.OfType<TextDeltaMessage>().Select(t => t.Text)
            .Should().Equal("до-обрыва", "после-обрыва");
        await events.DisposeAsync();
        await server.WaitForConnectionsAsync(0, 3000);
    }

    // c2: отказ хода — Error, затем Result с subtype error_during_execution и статусом из
    // payload события (data.error тега v2.5.1). Обрыв не маскируется успехом.
    [Fact]
    public async Task ОтказХодаОшибкаИРезультатСоСтатусом()
    {
        var (_, _, events, msgs) = await StartEventsAsync("sess-1");
        events.ArmRun();
        await events.ApplyRawFrameAsync(OpenCodeContract.EvExecutionStarted,
            Envelope("sess-1", OpenCodeContract.EvExecutionStarted, new { sessionID = "sess-1" }, seq: 1));
        await events.ApplyRawFrameAsync(OpenCodeContract.EvExecutionFailed,
            Envelope("sess-1", OpenCodeContract.EvExecutionFailed,
                new { sessionID = "sess-1", error = new { type = "api", message = "сбой", status = 500 } }, seq: 2));

        var error = msgs.OfType<ErrorMessage>().Single();
        error.Text.Should().Contain("api");
        error.Details.Should().Be("сбой");
        var result = msgs.OfType<ResultMessage>().Single();
        result.Subtype.Should().Be("error_during_execution");
        result.ApiErrorStatus.Should().Be("500");
        events.LastTerminal.Should().Be(OpenCodeRunTerminal.Failed);
    }

    // ─── Блокер C-H4A-2: атомарный CLAIM терминала (CAS, образец — QwenEndRace) ─────────────

    // Юнит гонки: 64 конкурентных claim'а дают РОВНО одного победителя (образец —
    // EndRace_BarrierЕдинственныйПобедительГонки, QwenStreamTests). Барьер — спин-барьер:
    // все claim-нити уже крутятся в момент открытия, гонка случается ОДНОВРЕМЕННО на разных
    // ядрах, а не по очереди планировщика — неатомарный check-then-set гарантированно
    // пропустил бы нескольких «победителей» (барьер через TCS их сериализует и дефекта не
    // ловит — проверено мутацией).
    [Fact]
    public async Task ТерминалCasБарьерЕдинственныйПобедитель()
    {
        var race = new OpenCodeTerminalRace();
        var winners = 0;
        var started = 0;
        var released = 0;
        var threads = Enumerable.Range(0, 64).Select(_ => new Thread(() =>
        {
            Interlocked.Increment(ref started);
            while (Volatile.Read(ref released) == 0) Thread.SpinWait(64);
            if (race.TryClaim(OpenCodeRunTerminal.Succeeded)) Interlocked.Increment(ref winners);
        })).ToArray();
        foreach (var thread in threads) { thread.IsBackground = true; thread.Start(); }
        await WaitUntilAsync(() => Volatile.Read(ref started) == threads.Length);
        Volatile.Write(ref released, 1);
        await WaitUntilAsync(() => threads.All(t => !t.IsAlive), 10000);

        winners.Should().Be(1, "терминал-кадр против смерти: первый заявивший побеждает, остальные no-op");
        race.IsClosed.Should().BeTrue();
        race.Winner.Should().Be(OpenCodeRunTerminal.Succeeded, "вид терминала заявлен тем же CAS — читается атомарно");
        race.Reset();
        race.IsClosed.Should().BeFalse("новый ход заново открывает гонку: терминал один на ход, не на процесс");
        race.TryClaim(OpenCodeRunTerminal.Succeeded).Should().BeTrue("заново открытая гонка заявляется");
    }

    // Гонка под барьером: терминал-кадр ридера и смерть процесса подаются в один момент
    // (несколько итераций с перезаводом хода) — РОВНО один терминал: либо ResultMessage
    // (success), либо ErrorMessage «Ход прерван», но никогда оба рядом.
    [Fact]
    public async Task ГонкаТерминалаКСмертиРовноОдинТерминал()
    {
        var (_, _, events, msgs) = await StartEventsAsync("sess-race");
        for (var iteration = 1; iteration <= 20; iteration++)
        {
            events.ArmRun();
            var start = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            // Векость: durable seq свеж на каждой итерации (фильтр 2 монотонен на адаптер).
            var startedSeq = iteration * 2;
            var finalize = Task.Run(async () =>
            {
                await start.Task;
                await events.ApplyRawFrameAsync(OpenCodeContract.EvExecutionStarted,
                    Envelope("sess-race", OpenCodeContract.EvExecutionStarted,
                        new { sessionID = "sess-race" }, seq: startedSeq));
                await events.ApplyRawFrameAsync(OpenCodeContract.EvExecutionSucceeded,
                    Envelope("sess-race", OpenCodeContract.EvExecutionSucceeded,
                        new { sessionID = "sess-race" }, seq: startedSeq + 1));
            });
            var died = Task.Run(async () =>
            {
                await start.Task;
                await events.OnProcessDiedAsync();
            });
            start.SetResult();
            await Task.WhenAll(finalize, died);

            var results = msgs.Count(m => m is ResultMessage);
            var deaths = msgs.Count(m => m is ErrorMessage e && e.Text.Contains("завершился"));
            (results + deaths).Should().Be(iteration,
                "на каждой итерации ровно один терминал: CLAIM не пускает ErrorMessage рядом с ResultMessage");
            events.RunBusy.Should().BeFalse("терминал освобождён ход: новый ход может быть заармлен");
        }
        await events.DisposeAsync();
    }

    // ─── Блокер C-H4A-3: dispose посреди хода рвёт ожидателя, а не «завершается нормально» ──

    [Fact]
    public async Task DisposeПосредиХодаРвётОжидателяОшибкой()
    {
        var (_, _, events, msgs) = await StartEventsAsync("sess-dispose");
        events.ArmRun();
        await events.ApplyRawFrameAsync(OpenCodeContract.EvExecutionStarted,
            Envelope("sess-dispose", OpenCodeContract.EvExecutionStarted,
                new { sessionID = "sess-dispose" }, seq: 1));
        events.RunActive.Should().BeTrue();

        var wait = events.WaitForTerminalAsync(CancellationToken.None);
        await events.DisposeAsync();

        var error = await Assert.ThrowsAsync<InvalidOperationException>(() => wait);
        error.Message.Should().Contain("посреди хода",
            "dispose посреди хода рвёт ход честно: ожидатель получает ошибку, а не тихий None");
        msgs.OfType<ResultMessage>().Should().BeEmpty("прерванный ход не даёт штатного Result");
        events.LastTerminal.Should().Be(OpenCodeRunTerminal.Interrupted);
        events.RunActive.Should().BeFalse();
    }

    // ─── Блокер C-H4A-4: занятость хода от ArmRun до терминала ─────────────────────────────

    [Fact]
    public async Task ВторойArmRunДоТерминалаОтклоняетсяПослеТерминалаДопустим()
    {
        var (_, _, events, _) = await StartEventsAsync("sess-arm");
        events.RunBusy.Should().BeFalse("не заармленный ход сессию не занимает");
        events.ArmRun();
        events.RunBusy.Should().BeTrue("ход занят С ArmRun, а не с execution.started");
        Assert.Throws<InvalidOperationException>(events.ArmRun);

        await events.ApplyRawFrameAsync(OpenCodeContract.EvExecutionStarted,
            Envelope("sess-arm", OpenCodeContract.EvExecutionStarted, new { sessionID = "sess-arm" }, seq: 1));
        await events.ApplyRawFrameAsync(OpenCodeContract.EvExecutionSucceeded,
            Envelope("sess-arm", OpenCodeContract.EvExecutionSucceeded, new { sessionID = "sess-arm" }, seq: 2));
        events.RunBusy.Should().BeFalse("терминал освобождён: ход завершён");
        events.ArmRun(); // не бросает: новое поколение хода
        events.RunBusy.Should().BeTrue();
        events.LastTerminal.Should().Be(OpenCodeRunTerminal.None, "новое поколение сбрасывает терминал");
    }

    // ─── Блокер C-D-H4A: окно «терминал заявлен → ожидатель разрешён» ─────────────────────────
    // RunBusy снимается в точке claim, и хост по ResultMessage/ErrorMessage запускает drain,
    // который армит НОВОЕ поколение (ArmRun подменяет race/LastTerminal/TCS), пока эмиссия
    // СТАРОГО поколения ещё идёт. Шов ленты (gate на onMessage) держит эмиссию в паузе внутри
    // окна; проверка: старый ожидающий разрешён СВОИМ терминалом, новое поколение не получает
    // значение старого, LastTerminal не протекает.

    // Finalize в окне: ожидатель первого поколения разрешается снятым TCS; ожидатель нового
    // поколения старым терминалом НЕ разрешается (до починки: первый — вечно висел, второй
    // получал значение старого поколения).
    [Fact]
    public async Task ТерминалЗаявленОжидательНеРазрешёнArmRunОВкнеНеЛомитПервоеПоколение()
    {
        var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var emitted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var (_, _, events, _) = await StartEventsAsync("sess-win", async m =>
        {
            if (m is ResultMessage)
            {
                emitted.TrySetResult();
                await gate.Task;
            }
        });
        events.ArmRun();
        await events.ApplyRawFrameAsync(OpenCodeContract.EvExecutionStarted,
            Envelope("sess-win", OpenCodeContract.EvExecutionStarted, new { sessionID = "sess-win" }, seq: 1));
        var firstWaiter = events.WaitForTerminalAsync(CancellationToken.None);

        var finalize = Task.Run(() => events.ApplyRawFrameAsync(OpenCodeContract.EvExecutionSucceeded,
            Envelope("sess-win", OpenCodeContract.EvExecutionSucceeded, new { sessionID = "sess-win" }, seq: 2)));
        await emitted.Task.WaitAsync(TimeSpan.FromSeconds(5)); // claim сделан, эмиссия идёт, ожидатель не разрешён

        // Хостовый drain: RunBusy снят в точке claim — новое поколение заармлено.
        events.ArmRun();
        var secondWaiter = events.WaitForTerminalAsync(CancellationToken.None);
        events.RunBusy.Should().BeTrue();

        gate.SetResult();
        await finalize.WaitAsync(TimeSpan.FromSeconds(5));

        (await firstWaiter.WaitAsync(TimeSpan.FromSeconds(5))).Should().Be(OpenCodeRunTerminal.Succeeded,
            "ожидатель старого поколения разрешён СВОИМ терминалом (до починки висел вечно)");
        secondWaiter.IsCompleted.Should().BeFalse(
            "новое поколение не разрешается значением старого терминала");
        events.LastTerminal.Should().Be(OpenCodeRunTerminal.None,
            "терминал старого поколения не протекает в новое поколение");

        // Уборка: новое поколение доведено до терминала, чтобы ожидатель не висел.
        await events.ApplyRawFrameAsync(OpenCodeContract.EvExecutionFailed,
            Envelope("sess-win", OpenCodeContract.EvExecutionFailed, new { sessionID = "sess-win" }, seq: 3));
        (await secondWaiter.WaitAsync(TimeSpan.FromSeconds(5))).Should().Be(OpenCodeRunTerminal.Failed);
    }

    // Смерть процесса в окне: тот же снимок поколения — ожидатель разрешается ProcessDied
    // даже если хостовый drain успел заармить новое поколение.
    [Fact]
    public async Task СмертьПроцессаОВкнеОжиданияArmRunРазрешаетСвоёПоколение()
    {
        var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var emitted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var (_, _, events, _) = await StartEventsAsync("sess-diewin", async m =>
        {
            if (m is ErrorMessage)
            {
                emitted.TrySetResult();
                await gate.Task;
            }
        });
        events.ArmRun();
        var firstWaiter = events.WaitForTerminalAsync(CancellationToken.None);

        var died = Task.Run(events.OnProcessDiedAsync);
        await emitted.Task.WaitAsync(TimeSpan.FromSeconds(5));

        events.ArmRun(); // drain армит новое поколение посреди эмиссии ErrorMessage
        var secondWaiter = events.WaitForTerminalAsync(CancellationToken.None);

        gate.SetResult();
        await died.WaitAsync(TimeSpan.FromSeconds(5));

        (await firstWaiter.WaitAsync(TimeSpan.FromSeconds(5))).Should().Be(OpenCodeRunTerminal.ProcessDied,
            "ожидатель поколения смерти разрешён снятым TCS");
        secondWaiter.IsCompleted.Should().BeFalse(
            "новое поколение не получает чужой терминал");
        events.LastTerminal.Should().Be(OpenCodeRunTerminal.None);

        await events.ApplyRawFrameAsync(OpenCodeContract.EvExecutionSucceeded,
            Envelope("sess-diewin", OpenCodeContract.EvExecutionSucceeded, new { sessionID = "sess-diewin" }, seq: 2));
        (await secondWaiter.WaitAsync(TimeSpan.FromSeconds(5))).Should().Be(OpenCodeRunTerminal.Succeeded);
    }

    // Потеря сессии в окне: тот же контракт снимка поколения, что у смерти.
    [Fact]
    public async Task ПотеряСессииОВкнеОжиданияArmRunРазрешаетСвоёПоколение()
    {
        var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var emitted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var (_, _, events, _) = await StartEventsAsync("sess-lostwin", async m =>
        {
            if (m is ErrorMessage)
            {
                emitted.TrySetResult();
                await gate.Task;
            }
        });
        events.ArmRun();
        var firstWaiter = events.WaitForTerminalAsync(CancellationToken.None);

        var lost = Task.Run(events.OnSessionLostAsync);
        await emitted.Task.WaitAsync(TimeSpan.FromSeconds(5));

        events.ArmRun();
        var secondWaiter = events.WaitForTerminalAsync(CancellationToken.None);

        gate.SetResult();
        await lost.WaitAsync(TimeSpan.FromSeconds(5));

        (await firstWaiter.WaitAsync(TimeSpan.FromSeconds(5))).Should().Be(OpenCodeRunTerminal.SessionLost,
            "ожидатель поколения SessionLost разрешён снятым TCS");
        secondWaiter.IsCompleted.Should().BeFalse();
        events.LastTerminal.Should().Be(OpenCodeRunTerminal.None);

        await events.ApplyRawFrameAsync(OpenCodeContract.EvExecutionSucceeded,
            Envelope("sess-lostwin", OpenCodeContract.EvExecutionSucceeded, new { sessionID = "sess-lostwin" }, seq: 2));
        (await secondWaiter.WaitAsync(TimeSpan.FromSeconds(5))).Should().Be(OpenCodeRunTerminal.Succeeded);
    }

    // Dispose в окне: убивает ЗААРМЛЕННОЕ новое поколение (честное исключение его
    // ожидателю), но ожидатель СТАРОГО поколения разрешается своим терминалом, когда
    // эмиссия доживает (до починки dispose-исключение и позднее разрешение били по полям
    // НОВОГО поколения, а первый ожидающий висел вечно).
    [Fact]
    public async Task DisposeОВкнеОжиданияНеЛомитРазрешениеПервогоПоколения()
    {
        var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var emitted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var (_, _, events, _) = await StartEventsAsync("sess-dispwin", async m =>
        {
            if (m is ResultMessage)
            {
                emitted.TrySetResult();
                await gate.Task;
            }
        });
        events.ArmRun();
        await events.ApplyRawFrameAsync(OpenCodeContract.EvExecutionStarted,
            Envelope("sess-dispwin", OpenCodeContract.EvExecutionStarted, new { sessionID = "sess-dispwin" }, seq: 1));
        var firstWaiter = events.WaitForTerminalAsync(CancellationToken.None);

        var finalize = Task.Run(() => events.ApplyRawFrameAsync(OpenCodeContract.EvExecutionSucceeded,
            Envelope("sess-dispwin", OpenCodeContract.EvExecutionSucceeded, new { sessionID = "sess-dispwin" }, seq: 2)));
        await emitted.Task.WaitAsync(TimeSpan.FromSeconds(5));

        events.ArmRun(); // drain армит новое поколение
        var secondWaiter = events.WaitForTerminalAsync(CancellationToken.None);

        await events.DisposeAsync(); // dispose рвёт заармленное новое поколение
        await Assert.ThrowsAsync<InvalidOperationException>(() => secondWaiter);

        gate.SetResult(); // эмиссия старого поколения доживает
        await finalize.WaitAsync(TimeSpan.FromSeconds(5));
        (await firstWaiter.WaitAsync(TimeSpan.FromSeconds(5))).Should().Be(OpenCodeRunTerminal.Succeeded,
            "старое поколение разрешено своим терминалом и после dispose нового");
        events.LastTerminal.Should().Be(OpenCodeRunTerminal.Interrupted,
            "dispose записал терминал СВОЕГО (нового) поколения, не перетирая чужого");
        events.RunBusy.Should().BeFalse();
    }

    // Двойная уборка: повторные смерть/потеря/терминал-кадр/dispose после первого терминала —
    // no-op; ожидатель разрешён РОВНО один раз, лишней эмиссии нет.
    [Fact]
    public async Task ДвойнаяУборкаПовторныеПутиТерминалаNoOp()
    {
        var (_, _, events, msgs) = await StartEventsAsync("sess-dbl");
        events.ArmRun();
        await events.ApplyRawFrameAsync(OpenCodeContract.EvExecutionStarted,
            Envelope("sess-dbl", OpenCodeContract.EvExecutionStarted, new { sessionID = "sess-dbl" }, seq: 1));
        var waiter = events.WaitForTerminalAsync(CancellationToken.None);
        await events.OnProcessDiedAsync();
        (await waiter.WaitAsync(TimeSpan.FromSeconds(5))).Should().Be(OpenCodeRunTerminal.ProcessDied);

        await events.OnProcessDiedAsync();   // повтор смерти
        await events.OnSessionLostAsync();   // другой путь после терминала
        await events.ApplyRawFrameAsync(OpenCodeContract.EvExecutionSucceeded,
            Envelope("sess-dbl", OpenCodeContract.EvExecutionSucceeded, new { sessionID = "sess-dbl" }, seq: 2));
        await events.DisposeAsync();
        await events.DisposeAsync();         // повторный dispose

        events.LastTerminal.Should().Be(OpenCodeRunTerminal.ProcessDied, "первый терминал не перезаписан повторами");
        msgs.Count(m => m is ErrorMessage e && e.Text.Contains("завершился")).Should().Be(1,
            "повторная уборка не эмитит второй ErrorMessage");
        msgs.OfType<ResultMessage>().Should().BeEmpty("повторный терминал-кадр отбрасывается (RunBusy снят)");
        events.RunBusy.Should().BeFalse();
    }

    // Шов ленты с не-IO исключением: падение подписчика посреди эмиссии терминала не глотает
    // терминал — ожидатель разрешается честно, LastTerminal и RunBusy — правильные.
    [Fact]
    public async Task ПадениеШваЛентыПосредиЭмиссииТерминалРазрешаетсяЧестно()
    {
        var (_, _, events, _) = await StartEventsAsync("sess-seam", m =>
        {
            if (m is ResultMessage) throw new InvalidOperationException("пайплайн упал");
            return Task.CompletedTask;
        });
        events.ArmRun();
        await events.ApplyRawFrameAsync(OpenCodeContract.EvExecutionStarted,
            Envelope("sess-seam", OpenCodeContract.EvExecutionStarted, new { sessionID = "sess-seam" }, seq: 1));
        var waiter = events.WaitForTerminalAsync(CancellationToken.None);

        await events.ApplyRawFrameAsync(OpenCodeContract.EvExecutionSucceeded,
            Envelope("sess-seam", OpenCodeContract.EvExecutionSucceeded, new { sessionID = "sess-seam" }, seq: 2));

        (await waiter.WaitAsync(TimeSpan.FromSeconds(5))).Should().Be(OpenCodeRunTerminal.Succeeded,
            "падение шва ленты best-effort: терминал хода не глотается");
        events.LastTerminal.Should().Be(OpenCodeRunTerminal.Succeeded);
        events.RunBusy.Should().BeFalse();
    }
}
// Сессионный уровень (c2): полный ход через OpenCodeSession (родная сессия, prompt, терминал),
// смерть процесса на ходу, usage, «Стоп», явные отказы адаптера.
[Collection(TestCollections.OpenCodePilot)]
public sealed class OpenCodeSessionTests : IAsyncLifetime
{
    private readonly string _tempBase = Path.Combine(Path.GetTempPath(), "oc-session-" + Guid.NewGuid().ToString("N"));
    private readonly GatewayTestKit _kit = new();
    private readonly TurnTokenService _tokens = new(new TurnEventBus());
    private readonly List<OpenCodeProcessTests.FakeOpenCodeServer> _servers = [];
    private readonly List<OpenCodeProcessTests.FakeOpenCodeLauncher> _launchers = [];

    public Task InitializeAsync()
    {
        Directory.CreateDirectory(_tempBase);
        return Task.CompletedTask;
    }

    public async Task DisposeAsync()
    {
        foreach (var launcher in _launchers)
            foreach (var process in launcher.Processes)
            {
                try { if (!process.HasExited) process.Kill(entireProcessTree: true); } catch { /* уже мёртв */ }
                ProcessTestCleanup.SafeDispose(process);
            }
        foreach (var server in _servers) await server.DisposeAsync();
        _kit.Dispose();
        if (Directory.Exists(_tempBase)) Directory.Delete(_tempBase, recursive: true);
    }

    // Сессия СОЗДана, но не запущена: тест сам решает, когда стартовать (отказы проверяются
    // и до старта). Двойник принимает любой Basic: пароль scope'а генерируется внутри адаптера.
    private async Task<(OpenCodeSession session, OpenCodeProcessTests.FakeOpenCodeServer server,
            OpenCodeProcessTests.FakeOpenCodeLauncher launcher, List<ServerMessage> messages)>
        CreateSessionAsync(string? model = "deepseek-v4-flash")
    {
        var server = await OpenCodeProcessTests.FakeOpenCodeServer.StartAsync(acceptAnyBasic: true);
        _servers.Add(server);
        var root = Path.Combine(_tempBase, "project-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        var launcher = new OpenCodeProcessTests.FakeOpenCodeLauncher();
        _launchers.Add(launcher);
        _kit.Options.CurrentValue = new LlmGatewayOptions
        {
            Enabled = true, AllowSubscriptions = false, AnthropicBaseUrl = "https://anthropic.test",
        };
        var messages = new List<ServerMessage>();
        var context = new LlmSessionContext(
            RootPath: root,
            OnMessage: m => { lock (messages) messages.Add(m); return Task.CompletedTask; },
            RawSystemPrompt: null, BuiltInSystemPrompt: ClaudeHomeServer.Services.ProjectManager.BuiltInSystemPrompt,
            PermissionRules: null,
            TasksMcp: null,
            Launcher: launcher,
            LlmGatewayApiUrl: "http://ccs-gw.test:5000",
            OwnerId: "owner-1");
        var info = new Session { Id = "chat-1", OwnerId = "owner-1", Model = model };
        var session = new OpenCodeSession(info, context,
            new ServerTurnGateway(_kit.Selector, _tokens, _kit.Options),
            executable: "opencode",
            readyTimeout: TimeSpan.FromSeconds(20),
            apiBaseUrlOverride: server.BaseUrl,
            tempBase: _tempBase);
        return (session, server, launcher, messages);
    }

    private static string Envelope(string sessionId, string type, object data, long? seq = null)
    {
        var payload = new Dictionary<string, object?>
        {
            ["id"] = "evt-" + Guid.NewGuid().ToString("N"),
            ["created"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
            ["type"] = type,
            ["data"] = data,
        };
        if (seq is not null)
            payload["durable"] = new Dictionary<string, object?>
            {
                ["aggregateID"] = sessionId,
                ["seq"] = seq.Value,
                ["version"] = 1,
            };
        return JsonSerializer.Serialize(payload);
    }

    private static async Task WaitUntilAsync(Func<bool> condition, int timeoutMs = 4000)
    {
        var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        while (!condition() && DateTime.UtcNow < deadline) await Task.Delay(30);
        condition().Should().BeTrue("асинхронное ожидание уложилось в дедлайн");
    }

    // Блокер C-H6X-2: SSE-подписка /api/event устанавливается позже 800 мс — POST /prompt
    // обязан ждать соединения (а не фиксированной паузы), иначе события хода теряются и
    // первый ход получает ложный Failed по лимиту секунд.
    [Fact]
    public async Task ПозднееSseПодключение_ПодпискаЖдётсяДоPostPrompt_СобытияНеТеряются()
    {
        var (session, server, _, messages) = await CreateSessionAsync();
        server.EventDelay = TimeSpan.FromMilliseconds(1200);
        await session.StartAsync();

        var sw = Stopwatch.StartNew();
        var send = session.SendMessageAsync("привет");
        await Task.Delay(300);
        server.Prompts.IsEmpty.Should().BeTrue(
            "POST /prompt не уходит, пока SSE-подписка /api/event не установлена");
        await server.WaitForPromptAsync(1, 5000);
        sw.Elapsed.Should().BeGreaterThanOrEqualTo(TimeSpan.FromMilliseconds(1000),
            "вызов дождался позднего подключения SSE, а не фиксированной паузы 800 мс");

        var sid = server.LastCreatedSessionId;
        server.Emit(OpenCodeContract.EvExecutionStarted,
            Envelope(sid, OpenCodeContract.EvExecutionStarted, new { sessionID = sid }, seq: 1));
        server.Emit(OpenCodeContract.EvTextDelta,
            Envelope(sid, OpenCodeContract.EvTextDelta, new { sessionID = sid, delta = "Поздний ответ" }, seq: 2));
        server.Emit(OpenCodeContract.EvExecutionSucceeded,
            Envelope(sid, OpenCodeContract.EvExecutionSucceeded, new { sessionID = sid }, seq: 3));

        await send.WaitAsync(TimeSpan.FromSeconds(10));
        messages.OfType<TextDeltaMessage>().Should().ContainSingle(m => m.Text == "Поздний ответ",
            "события хода после поздней подписки не потеряны");
        messages.OfType<ResultMessage>().Single().Subtype.Should().Be("success");
        messages.OfType<ErrorMessage>().Should().BeEmpty("ложного Failed из-за гонки SSE нет");
        await session.DisposeAsync();
    }

    // c2: полный ход — дельты одного блока не дублируются, карточка инструмента одна (с именем
    // из input.started), терминал один; usage — снимок usage.updated, учётка хода — маршрут шлюза.
    [Fact]
    public async Task ПолныйХодОднаКарточкаНаБлокResultСUsageИUpstream()
    {
        var (session, server, _, messages) = await CreateSessionAsync();
        await session.StartAsync();

        var started = messages.OfType<SessionStartedMessage>().Single();
        started.Provider.Should().Be(HarnessContract.OpenCodeV2);
        started.Model.Should().Be("deepseek-v4-flash");
        var nativeId = server.LastCreatedSessionId;
        started.ClaudeSessionId.Should().Be(nativeId, "родной ID выдаёт движок, не id чата CCS");
        nativeId.Should().NotBe("chat-1");
        session.HasLiveTurn.Should().BeFalse();

        var send = session.SendMessageAsync("привет");
        await server.WaitForPromptAsync(1);
        session.HasLiveTurn.Should().BeFalse("ход активен лишь с execution.started");

        var sid = nativeId;
        server.Emit(OpenCodeContract.EvExecutionStarted, Envelope(sid, OpenCodeContract.EvExecutionStarted, new { sessionID = sid }, seq: 1));
        await WaitUntilAsync(() => session.HasLiveTurn);
        server.Emit(OpenCodeContract.EvTextDelta, Envelope(sid, OpenCodeContract.EvTextDelta, new { sessionID = sid, delta = "Привет" }, seq: 2));
        server.Emit(OpenCodeContract.EvTextDelta, Envelope(sid, OpenCodeContract.EvTextDelta, new { sessionID = sid, delta = ", мир" }, seq: 3));
        server.Emit(OpenCodeContract.EvTextEnded, Envelope(sid, OpenCodeContract.EvTextEnded, new { sessionID = sid, text = "Привет, мир" }, seq: 4));
        server.Emit(OpenCodeContract.EvToolInputStarted, Envelope(sid, OpenCodeContract.EvToolInputStarted, new { sessionID = sid, id = "t1", name = "Bash" }, seq: 5));
        server.Emit(OpenCodeContract.EvToolInputDelta, Envelope(sid, OpenCodeContract.EvToolInputDelta, new { sessionID = sid, id = "t1", delta = "{\"command\":" }, seq: 6));
        server.Emit(OpenCodeContract.EvToolSuccess, Envelope(sid, OpenCodeContract.EvToolSuccess, new { sessionID = sid, id = "t1", content = new[] { new { type = "text", text = "ok" } } }, seq: 7));
        server.Emit(OpenCodeContract.EvStepEnded, Envelope(sid, OpenCodeContract.EvStepEnded, new { sessionID = sid, cost = 0.01, tokens = new { input = 10, output = 5 } }, seq: 8));
        server.Emit(OpenCodeContract.EvUsageUpdated, Envelope(sid, OpenCodeContract.EvUsageUpdated, new { sessionID = sid, tokens = new { input = 100, output = 50 } }, seq: 9));
        server.Emit(OpenCodeContract.EvExecutionSucceeded, Envelope(sid, OpenCodeContract.EvExecutionSucceeded, new { sessionID = sid }, seq: 10));

        await send.WaitAsync(TimeSpan.FromSeconds(10));

        messages.OfType<TextDeltaMessage>().Select(t => t.Text)
            .Should().Equal(new[] { "Привет", ", мир" },
                "text.ended не дублирует дельты: один блок — одна карточка");
        var tool = messages.OfType<ToolUseMessage>().Single();
        tool.Id.Should().Be("t1");
        tool.Name.Should().Be("Bash", "имя живёт в tool.input.started: tool.called имени не несёт");
        var toolDelta = messages.OfType<ToolInputDeltaMessage>().Single();
        toolDelta.ToolUseId.Should().Be("t1");
        var toolResult = messages.OfType<ToolResultMessage>().Single();
        toolResult.ToolUseId.Should().Be("t1");
        toolResult.Content.Should().Be("ok");
        toolResult.IsError.Should().BeFalse();
        var result = messages.OfType<ResultMessage>().Single();
        result.Subtype.Should().Be("success");
        result.NumTurns.Should().Be(1);
        result.Usage!.InputTokens.Should().Be(100, "снимок usage.updated важнее суммы шагов");
        result.Usage.OutputTokens.Should().Be(50);
        result.TotalCostUsd.Should().Be(0.01);
        result.UpstreamProvider.Should().Be("deepseek", "фактический маршрут шлюза живого токена");
        result.UpstreamModel.Should().Be("deepseek-v4-flash");
        messages.OfType<ErrorMessage>().Should().BeEmpty();

        await session.DisposeAsync();
        await server.WaitForConnectionsAsync(0, 3000);
    }

    // c2: смерть серверного процесса на активном ходе — честная ошибка, БЕЗ Result(success);
    // после смерти и закрытия не осталось ни дочерних процессов, ни активных подключений.
    [Fact]
    public async Task СмертьПроцессаНаХодуЧестнаяОшибкаБезУспеха()
    {
        var (session, server, launcher, messages) = await CreateSessionAsync();
        await session.StartAsync();
        var send = session.SendMessageAsync("работа");
        await server.WaitForPromptAsync(1);
        var sid = server.LastCreatedSessionId;
        server.Emit(OpenCodeContract.EvExecutionStarted,
            Envelope(sid, OpenCodeContract.EvExecutionStarted, new { sessionID = sid }, seq: 1));
        await WaitUntilAsync(() => session.HasLiveTurn);

        // Смерть сервера: обрыв НЕ маскируется успехом.
        var cli = launcher.Processes.Single();
        cli.Kill(entireProcessTree: true);
        await send.WaitAsync(TimeSpan.FromSeconds(10));
        await WaitUntilAsync(() => messages.Any(m => m is ExitedMessage));

        messages.OfType<ErrorMessage>().Should().ContainSingle(e => e.Text.Contains("завершился"),
            "смерть процесса на активном ходе — честная ошибка");
        messages.OfType<ResultMessage>().Should().BeEmpty("обрыв не даёт Result(success)");
        messages.OfType<ExitedMessage>().Should().HaveCount(1);
        session.HasLiveTurn.Should().BeFalse();
        cli.HasExited.Should().BeTrue("дочерних процессов после смерти не осталось");

        await session.DisposeAsync();
        await server.WaitForConnectionsAsync(0, 3000);
    }

    // c2/H2B: недоступные usage и стоимость — null, а не ноль.
    [Fact]
    public async Task НедоступныеUsageИСтоимостьЕстьNullАНеНоль()
    {
        var (session, server, _, messages) = await CreateSessionAsync();
        await session.StartAsync();
        var send = session.SendMessageAsync("кратко");
        await server.WaitForPromptAsync(1);
        var sid = server.LastCreatedSessionId;
        server.Emit(OpenCodeContract.EvExecutionStarted, Envelope(sid, OpenCodeContract.EvExecutionStarted, new { sessionID = sid }, seq: 1));
        server.Emit(OpenCodeContract.EvExecutionSucceeded, Envelope(sid, OpenCodeContract.EvExecutionSucceeded, new { sessionID = sid }, seq: 2));
        await send.WaitAsync(TimeSpan.FromSeconds(10));

        var result = messages.OfType<ResultMessage>().Single();
        result.Subtype.Should().Be("success");
        result.Usage.Should().BeNull("недоступный usage — null, не ноль (инвариант H2B)");
        result.TotalCostUsd.Should().BeNull();
        result.NumTurns.Should().Be(0, "шагов за ход не приходило");
        await session.DisposeAsync();
    }

    // c2: «Стоп» — POST /interrupt доходит до сервера адресом родной сессии; активный ход
    // не принимает повторную отправку; терминал interrupted.
    [Fact]
    public async Task СтопДоходитДоСервераИХодЗавершаетсяПрерыванием()
    {
        var (session, server, _, messages) = await CreateSessionAsync();
        await session.StartAsync();
        var send = session.SendMessageAsync("долго");
        await server.WaitForPromptAsync(1);
        var sid = server.LastCreatedSessionId;
        server.Emit(OpenCodeContract.EvExecutionStarted, Envelope(sid, OpenCodeContract.EvExecutionStarted, new { sessionID = sid }, seq: 1));
        await WaitUntilAsync(() => session.HasLiveTurn);

        // Активный ход: повторная отправка отклоняется (терминал один на ход).
        await Assert.ThrowsAsync<InvalidOperationException>(() => session.SendMessageAsync("вторая"));
        server.Prompts.Count.Should().Be(1);

        session.Interrupt(); // fire-and-forget
        await WaitUntilAsync(() => server.Interrupts.Count == 1);
        server.Interrupts.First().Should().Be(sid, "прерывание адресовано родной сессии движка");

        server.Emit(OpenCodeContract.EvExecutionInterrupted,
            Envelope(sid, OpenCodeContract.EvExecutionInterrupted, new { sessionID = sid }, seq: 2));
        await send.WaitAsync(TimeSpan.FromSeconds(10));

        messages.OfType<ResultMessage>().Single().Subtype.Should().Be("interrupted");
        await session.DisposeAsync();
    }

    // Отказы адаптера ДО запуска и до отправки: нет явной модели — отказ (проводка эффективной
    // модели — H5B); делегированный ход и смена модели хода — явный отказ (H4B), не тихая подмена.
    [Fact]
    public async Task ЯвныеОтказыБезМоделиИДелегированногоХода()
    {
        var (session, _, launcher, _) = await CreateSessionAsync(model: null);
        var refusal = await Assert.ThrowsAsync<OpenCodeServerRefusedException>(() => session.StartAsync());
        refusal.Message.Should().Contain("моделью");
        launcher.StartCount.Should().Be(0, "отказ ДО запуска процесса");

        var (started, server, _, messages) = await CreateSessionAsync();
        await started.StartAsync();
        await Assert.ThrowsAsync<InvalidOperationException>(() => started.SendMessageAsync("x", agentDepth: 1));
        await Assert.ThrowsAsync<InvalidOperationException>(() => started.SendMessageAsync("x", turnModelOverride: "другая"));
        server.Prompts.IsEmpty.Should().BeTrue("отказ ДО отправки хода");
        // SessionStartedMessage — не сообщение хода: после отказов лента хода пуста.
        messages.Where(m => m is not SessionStartedMessage).Should().BeEmpty("ни одного сообщения хода после отказов");
        await started.DisposeAsync();
    }

    // Блокер C-H4A-4: второй ход в окне ArmRun→execution.started ОТКЛОНЯЕТСЯ (TCS ожидателя
    // не подменяется), а первый ход доживает до терминала — ожидатель не висит вечно.
    [Fact]
    public async Task ВторойХодОВкнеДоStartedОтклоняетсяПервыйДоживает()
    {
        var (session, server, _, messages) = await CreateSessionAsync();
        await session.StartAsync();
        var send = session.SendMessageAsync("первый");
        await server.WaitForPromptAsync(1);
        // Кадр started ещё не пришёл: ход заармлен, но RunActive=false — прежний guard
        // пропускал вторую отправку и ArmRun подменял TCS первого ожидающего.
        session.HasLiveTurn.Should().BeFalse();

        var second = await Assert.ThrowsAsync<InvalidOperationException>(
            () => session.SendMessageAsync("второй"));
        second.Message.Should().Contain("уже идёт ход");
        server.Prompts.Should().HaveCount(1, "второй ход ДО POST не доходит");

        var sid = server.LastCreatedSessionId;
        server.Emit(OpenCodeContract.EvExecutionStarted,
            Envelope(sid, OpenCodeContract.EvExecutionStarted, new { sessionID = sid }, seq: 1));
        server.Emit(OpenCodeContract.EvExecutionSucceeded,
            Envelope(sid, OpenCodeContract.EvExecutionSucceeded, new { sessionID = sid }, seq: 2));
        await send.WaitAsync(TimeSpan.FromSeconds(10));
        messages.OfType<ResultMessage>().Single().Subtype.Should().Be("success",
            "первый ход дожил до терминала: его ожидание не было подменено");
        await session.DisposeAsync();
    }
}