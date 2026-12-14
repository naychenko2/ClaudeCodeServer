using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Devices;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Gateway;
using ClaudeHomeServer.Services.Sessions;
using ClaudeHomeServer.Services.Turn;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.AspNetCore.Http.Connections;
using Microsoft.AspNetCore.SignalR;
using Microsoft.AspNetCore.SignalR.Client;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace ClaudeHomeServer.Tests.Services;

/// <summary>
/// HarnessSurfaceTests — шаг H5T фичи «Сменные харнессы CCS» (задача 198bfc31):
/// SURFACE-инварианты фичи на живом хосте. До H5T те же инварианты держались только на
/// уровне сервисов (HarnessEntryTests, HarnessFenceTests, HarnessIdentityTests) и в отдельных
/// наборах поверхностей (WebDavPrivateAttachmentTests, McpFilesPrivateAttachmentTests —
/// WebDAV и files_* тулсета здесь НЕ дублируются; покрываются живым хостом:
/// FilesController, загрузка вложения чата, шлюзы /gw/t, MCP-транспорт, фоны
/// SignalR/MCP/авто-хода и конкурентность двух владельцев).
///
/// Пути к инвариантам сверены поиском и графом (карточка H5T):
///  • PrivateRoots (путь, симлинк, владелец) — FilesController (Controllers/FilesController.cs:20
///    класс под ProjectCapability(FileBound)/[Authorize], гейты чужого private :97-:109,
///    ручка content :251), WebDavHandler (разбор маршрута :102, доступ по владельцу :148,
///    канонический гейт :182, диспетчер :191), ChatsController upload :899-:929 (автор
///    private/{автор} — только из JWT), WorkspaceToolset files_* :831 (актор хода из реестра);
///  • RevokedToken (вход) — McpTransportController (промах маршрута :152 — честный 404, не
///    HTML SPA-фолбэк; вход под JWT владельца), DelegatedTurnGate (Filters/DenyOnDelegatedTurn
///    Attribute.cs:128 — анти-рекурсия делегирования на REST), McpGatewayEndpoints :84-87
///    (чужой хвост хода 403), LlmGatewayEndpoints :88-92 (ход без маршрута шлюза 403);
///    отзыв токена хода — TurnTokenService (подписка на turn/completed, RevokeTurn);
///  • EntryGate H5B повторён на четырёх каналах доставки хода: REST (создание чатов),
///    SignalR (SessionHub.SendMessage), MCP (/mcp/wsp chats_send) и фон (авто-ход) —
///    ноль неразрешённых запусков, чат, привязка и история целы;
///  • ReconnectRace — два владельца, обрыв потока при ожидании, отзыв доступа и повтор
///    после переподключения: ждёт отказ, ОДИН терминал (атомарный клэйм на двойнике —
///    зеркало контракта ILlmSessionAdapter «терминал один на ход/попытку»), НОЛЬ повторов.
///
/// Стек H5T: синтетика, без внешней сети, боевых данных, прокси и рестартов CCS; перезапуск
/// процесса имитируется в фикстуре (entry.Process = null — приём RouteRace HarnessEntryTests).
/// Хост — [Trait("Category","Host")] на классе и IClassFixture (храповик «хост на класс»):
/// вложенная фикстура-наследник, фабрика адаптеров — управляемый двойник (ExtraServices
/// перетирает стаб TestWebApplicationFactory; тумблер LlmGateway:Enabled включён конфигами
/// фикстуры — в appsettings.json по умолчанию false и маршрут /gw отвечает 404).
/// </summary>
[Trait("Category", "Host")]
public sealed class HarnessSurfaceTests : IClassFixture<HarnessSurfaceTests.Host>
{
    // ─── Двойник адаптера: держит доставку, умеет эмиссию кадров через шов контекста ──────
    // Зеркало FakeLlmSessionAdapter (TestKit) плюс два шва H5T: контекст запуска (OnMessage —
    // обратный шов ленты с runId-замыканием прогона) и АТОМАРНЫЙ клэйм терминала: повторный
    // вызов отклонён без эмиссии (контракт ILlmSessionAdapter.cs:52-53 «терминал один на
    // ход/попытку, поздние кадры не оживляют завершённый ход» — тот же CAS, что у боевой
    // гоночной защиты адаптеров). Мутация H5T (копия): снять клэйм Interlocked → два
    // ResultMessage → краснеет ReconnectRace_ДваВладельца (один терминал).
    public sealed class ControllableAdapter(Session info) : ILlmSessionAdapter
    {
        public Session Info { get; } = info;
        public LlmSessionContext? Context { get; set; }
        public List<string> SentMessages { get; } = [];
        public TaskCompletionSource<string>? FirstMessageTcs { get; set; }
        public TaskCompletionSource? SendGate { get; set; }
        public int StartCount { get; private set; }
        public int TerminalsEmitted { get; private set; }

        private int _terminalClaimed;
        public bool TerminalClaimed => Volatile.Read(ref _terminalClaimed) != 0;

        public LlmCapabilities Capabilities => LlmCapabilitiesCatalog.Claude;
        // Ключ движка — из привязки чата: композер сверяет ось движка адаптера с выбранной
        // (FactoryRoute), молчаливый эталон под пилотом сломал бы допуск.
        public string HarnessKey => Info.HarnessBinding?.HarnessKey ?? HarnessContract.ClaudeCode;
        public int CurrentTurnAgentDepth => 0;
        public bool CurrentTurnSuppressTasksExecute => false;
        public bool HasLiveTurn => false;
        public bool HasQueuedTurn => false;
        public bool OrchestrationActive => false;
        public bool HasPendingBg => false;
        public bool HasTrackedBg => false;
        public bool HasTrackedCommandBg => false;
        public bool IsContinuationInFlight => false;

        public Task StartAsync() { StartCount++; return Task.CompletedTask; }

        public async Task SendMessageAsync(string text, IReadOnlyList<string>? attachedPaths = null,
            int agentDepth = 0, bool suppressTasksExecute = false, string? turnModelOverride = null)
        {
            if (SendGate is { } gate)
            {
                // Сигнал «доставка дошла» — до ожидания: тесту важно, что отправка НАЧАЛАСЬ
                // (тот же приём, что у StageDecisionRestDoorTests-стаба).
                FirstMessageTcs?.TrySetResult(text);
                await gate.Task;
            }
            lock (SentMessages) SentMessages.Add(text);
            FirstMessageTcs?.TrySetResult(text);
        }

        public Task CompactAsync() => Task.CompletedTask;
        public void RespondPermission(string requestId, string behavior) { }
        public void AnswerQuestion(string toolUseId, string updatedInputJson) { }
        public void RespondPlan(string requestId, bool approve, string? feedback) { }
        public bool TrySetPermissionModeLive(ClaudeMode mode) => false;
        public bool TrySetModelLive(string model) => false;
        public void Interrupt() { }
        public ValueTask DisposeAsync() => ValueTask.CompletedTask;

        // Эмиссия кадра в ленту через шов контекста прогона (runId — в замыкании Compose).
        public Task EmitAsync(ServerMessage msg)
            => (Context?.OnMessage ?? (_ => Task.CompletedTask))(msg);

        // Терминал успеха с атомарным клэймом: true — этот вызов заявил терминал и эмиссия
        // состоялась; false — терминал уже заявлен (гонка «повтора ответа» проигрывает
        // без второй эмиссии).
        public async Task<bool> EmitTerminalAsync()
        {
            if (Interlocked.CompareExchange(ref _terminalClaimed, 1, 0) != 0) return false;
            await EmitAsync(new ResultMessage("success", 1, 1, null, null));
            TerminalsEmitted++;
            return true;
        }
    }

    // Фабрика-двойник: каждый Create — ЗАПУСК (счётчик); адаптеры копятся по сессиям
    // (перезапуск поднимает новый адаптер, старый остаётся у теста — окно «доживающего»).
    // OnCreate — крючок теста: первый ход поднимает адаптер заново (entry.Process мог быть
    // пуст — EnsureProcess → Compose → Create), поэтому барьер доставки и «доставка дошла»
    // ставятся НЕ на адаптер создания, а на каждый НОВЫЙ запуск — он и будет доставлять.
    public sealed class ControllableAdapterFactory : ILlmSessionAdapterFactory
    {
        public ConcurrentDictionary<string, List<ControllableAdapter>> BySession { get; } = new();
        public Action<ControllableAdapter>? OnCreate { get; set; }
        private int _launches;
        public int LaunchCount => Volatile.Read(ref _launches);

        public ILlmSessionAdapter Create(Session session, LlmSessionContext context)
        {
            Interlocked.Increment(ref _launches);
            var adapter = new ControllableAdapter(session) { Context = context };
            BySession.GetOrAdd(session.Id, _ => []).Add(adapter);
            OnCreate?.Invoke(adapter);
            return adapter;
        }

        public ControllableAdapter Latest(string sessionId) =>
            BySession.TryGetValue(sessionId, out var list) && list.Count > 0 ? list[^1] : null!;
    }

    public sealed class Host : TestWebApplicationFactory
    {
        // Двойник живёт в фикстуре (один экземпляр на класс): xUnit пересоздаёт тест-класс
        // на каждый тест, а сервер хоста строится один раз (лениво) — DI фиксирует первую
        // регистрацию, поэтому фабрика и подмены настраиваются ЗДЕСЬ, в конструкторе хоста.
        public ControllableAdapterFactory Adapters { get; } = new();

        public Host()
        {
            // Шлюз LLM в appsettings.json выключен (LlmGateway:Enabled=false — маршрут
            // /gw/t отвечает 404, LlmGatewayEndpoints.cs:67-69); тесты RevokedToken ходят
            // в живой маршрут — тумблер включается конфигами фикстуры (хост на класс,
            // ExtraConfig для этого и назначен, TestWebApplicationFactory.cs:65).
            ExtraConfig["LlmGateway:Enabled"] = "true";
            // Серверный тумблер общих проектов (ProjectMembershipService.cs:60 — без него
            // операции участников отвечают 503); per-user флаг alternate-harnesses и
            // shared-projects — отдельный слой поверх.
            ExtraConfig[SharedProjectsGate.SwitchKey] = "true";
            // Двойник адаптеров вместо стаба TestKit: нужны контекст запуска (эмиссия кадров
            // через шов ленты) и счётчик запусков. ExtraServices применяется после встроенных
            // регистраций (TestWebApplicationFactory.cs:48) — перетирает стаб LlmAdapters.
            // ILauncherFactory — заглушка TestKit: гейт запуска пилота читает ТИП среды
            // (IIsolatedProcessLauncher, D-H2E вердикт C-H2E блокер 1): боевой лаунчер
            // тестового хоста — локальный (LocalProcessRunner), и создание пилотного чата
            // отказывало бы по изоляции; TestLauncherFactory объявляет среду изолированной
            // (заглушка в неймспейсе ClaudeHomeServer.Tests, проект TestKit).
            ExtraServices = services =>
            {
                services.AddSingleton<ClaudeHomeServer.Services.Execution.ILauncherFactory>(
                    TestLauncherFactory.Instance);
                services.AddSingleton<ILlmSessionAdapterFactory>(Adapters);
            };
        }
    }

    private readonly Host _factory;
    private readonly ControllableAdapterFactory _adapters;
    private readonly HttpClient _owner;  // testuser — владелец (админ хоста)
    private readonly HttpClient _other;  // seconduser — второй владелец/участник

    public HarnessSurfaceTests(Host factory)
    {
        _factory = factory;
        _adapters = factory.Adapters;
        _owner = factory.CreateAuthenticatedClient();
        _other = factory.CreateAuthenticatedClient(
            TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);
    }

    // ─── Хелперы ──────────────────────────────────────────────────────────────────────────

    private string OwnerId() => _factory.Services.GetRequiredService<UserStore>()
        .FindByUsername(TestWebApplicationFactory.TestUsername)!.Id;

    private string OtherId() => _factory.Services.GetRequiredService<UserStore>()
        .FindByUsername(TestWebApplicationFactory.SecondUsername)!.Id;

    private SessionStore Store => _factory.Services.GetRequiredService<SessionStore>();

    private static void SetFlag(HttpClient client, string key, bool on) =>
        client.PutAsJsonAsync("/api/feature-flags/" + key, new { enabled = on })
            .GetAwaiter().GetResult().EnsureSuccessStatusCode();

    private string MkProjectDir(string tag)
    {
        var dir = Path.Combine(_factory.TempDir, "h5t_" + tag + "_" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(dir);
        return dir;
    }

    private string CreateProject(HttpClient client, string tag)
    {
        var resp = client.PostAsJsonAsync("/api/projects",
            new { name = "H5T-" + tag + "-" + Guid.NewGuid().ToString("N")[..6], rootPath = MkProjectDir(tag) })
            .GetAwaiter().GetResult();
        resp.EnsureSuccessStatusCode();
        return ReadId(resp);
    }

    private static string ReadId(HttpResponseMessage resp) =>
        JsonSerializer.Deserialize<JsonElement>(resp.Content.ReadAsStringAsync().GetAwaiter().GetResult())
            .GetProperty("id").GetString()!;

    // Чат в проекте (CreateSessionRequest, SessionsController.cs:482): harnessKey — ось
    // движка, private — приватность с первого мгновения (PrivateToUserId до регистрации).
    private static HttpResponseMessage CreateSession(HttpClient client, string projectId,
        string? harnessKey = null, bool @private = false)
    {
        var body = new Dictionary<string, object?> { ["mode"] = "acceptEdits", ["private"] = @private };
        if (harnessKey is not null) body["harnessKey"] = harnessKey;
        return client.PostAsJsonAsync($"/api/projects/{projectId}/sessions", body)
            .GetAwaiter().GetResult();
    }

    // Перезапуск в фикстуре: процесс «умер» — следующий ход поднимет адаптер заново
    // (BuildForReconnect → Compose → EntryGate). Тот же приём, что RouteRace в
    // HarnessEntryTests.cs:253 (SetProcess(entry, null!)).
    private void KillProcess(string chatId) => Store.Sessions[chatId].Process = null;

    private async Task<HubConnection> ConnectAsync(string username, string password)
    {
        var token = _factory.GetToken(username, password);
        var connection = new HubConnectionBuilder()
            .WithUrl(new Uri(_factory.Server.BaseAddress, "hubs/session"), options =>
            {
                options.HttpMessageHandlerFactory = _ => _factory.Server.CreateHandler();
                options.Transports = HttpTransportType.LongPolling;
                options.AccessTokenProvider = () => Task.FromResult<string?>(token);
            })
            .Build();
        connection.HandshakeTimeout = TimeSpan.FromSeconds(60);
        connection.ServerTimeout = TimeSpan.FromSeconds(60);
        await connection.StartAsync();
        return connection;
    }

    private static async Task WaitForAsync(Func<bool> condition, int timeoutMs = 10_000)
    {
        var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        while (DateTime.UtcNow < deadline)
        {
            if (condition()) return;
            await Task.Delay(50);
        }
        condition().Should().BeTrue("условие должно выполниться за " + timeoutMs + " мс");
    }

    // ─── 1. PrivateRoots (путь, симлинк, владелец) на поверхностях живого хоста ───────────

    // FilesController: чужое private — 404 как у несуществующего (существование не раскрывает),
    // обход корня — 403 (SafePath.Join), симлинк в корне на чужое private — тот же 404
    // (канонический гейт IsForeignResolved, хвост a6f5cb15), своё private автора — 200,
    // не-участник проект не видит вовсе (атрибут ProjectScope — 404).
    [Fact]
    public async Task PrivateRoots_FilesController_ПутьСимлинкВладелец()
    {
        // Общий проект с участником: чужое private проверяется от второго участника
        // (в личном проекте seconduser отсёк бы сам проект — слабее проверка).
        SetFlag(_owner, FeatureFlagKeys.SharedProjects, true);
        SetFlag(_other, FeatureFlagKeys.SharedProjects, true);
        var projectId = CreateProject(_owner, "files");
        (await _owner.PostAsJsonAsync($"/api/projects/{projectId}/members",
            new { username = TestWebApplicationFactory.SecondUsername, role = "editor" }))
            .EnsureSuccessStatusCode();
        var root = Directory.GetFileSystemEntries(_factory.TempDir, "h5t_files_*")[0];

        // Раскладка S2d-6b-1: .cc-attachments/private/{author}/{guid}/{имя}.
        var ownerDir = Path.Combine(root, ".cc-attachments", "private", OwnerId(), "g1");
        var otherDir = Path.Combine(root, ".cc-attachments", "private", OtherId(), "g1");
        Directory.CreateDirectory(ownerDir);
        Directory.CreateDirectory(otherDir);
        File.WriteAllText(Path.Combine(ownerDir, "mine.txt"), "СВОЁ-H5T");
        File.WriteAllText(Path.Combine(otherDir, "secret.txt"), "ЧУЖОЙ-СЕКРЕТ-H5T");
        File.WriteAllText(Path.Combine(root, "plain.txt"), "обычный файл");
        var outsideDir = Path.Combine(_factory.TempDir, "h5t_outside_" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(outsideDir);
        File.WriteAllText(Path.Combine(outsideDir, "outside.txt"), "ВНЕ-КОРНЯ-H5T");
        // Симлинк в корне проекта на чужое private — тот же контейнер, что и прямой путь.
        var link = Path.Combine(root, "L");
        if (!OperatingSystem.IsWindows()) File.CreateSymbolicLink(link, otherDir);

        // Путь: обход корня — 403 (SafePath.Join отказывает lexical-нормализацией).
        var traversal = await _owner.GetAsync(
            $"api/projects/{projectId}/files/content?path=../../{Path.GetFileName(outsideDir)}/outside.txt");
        traversal.StatusCode.Should().Be(HttpStatusCode.Forbidden,
            "обход корня проекта — отказ SafePath.Join, а не чтение вне корня");

        // Владелец-участник: чужое private (прямой путь и через симлинк) — 404 как у
        // несуществующего; своё private читается.
        var foreign = await _owner.GetAsync($"api/projects/{projectId}/files/content" +
            $"?path=.cc-attachments/private/{OtherId()}/g1/secret.txt");
        foreign.StatusCode.Should().Be(HttpStatusCode.NotFound,
            "чужое private не отдаётся даже участнику общего проекта");
        if (!OperatingSystem.IsWindows())
        {
            var viaLink = await _owner.GetAsync(
                $"api/projects/{projectId}/files/content?path=L/g1/secret.txt");
            viaLink.StatusCode.Should().Be(HttpStatusCode.NotFound,
                "канонический гейт (IsForeignResolved) видит чужое private и через симлинк");
        }
        var own = await _owner.GetAsync($"api/projects/{projectId}/files/content" +
            $"?path=.cc-attachments/private/{OwnerId()}/g1/mine.txt");
        own.StatusCode.Should().Be(HttpStatusCode.OK);
        (await own.Content.ReadAsStringAsync()).Should().Contain("СВОЁ-H5T");

        // Листинг: чужой каталог private не перечисляется (тот же 404, что у чтения).
        var listForeign = await _owner.GetAsync($"api/projects/{projectId}/files" +
            $"?path=.cc-attachments/private/{OtherId()}");
        listForeign.StatusCode.Should().Be(HttpStatusCode.NotFound);

        // Владелец проекта: не-участник не получает ни файл, ни листинг (проект не виден).
        var outsiderProject = CreateProject(_owner, "files2");
        var outsider = await _other.GetAsync($"api/projects/{outsiderProject}/files/content?path=plain.txt");
        outsider.StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    // WebDavHandler (монтируется на /projects, Program.cs:1451-1456): чужое private — чтение
    // 404, запись 403 и на диске ничего не появляется; канонический симлинк-гейт (a6f5cb15);
    // чужой проект по имени не-участнику — 404 (GetAccessible по владельцу, :148).
    [Fact]
    public async Task PrivateRoots_WebDav_ПутьСимлинкВладелец()
    {
        var projectId = CreateProject(_owner, "dav");
        var projectName = JsonSerializer.Deserialize<JsonElement>(
                await (await _owner.GetAsync($"api/projects/{projectId}")).Content.ReadAsStringAsync())
            .GetProperty("name").GetString()!;
        var root = Directory.GetFileSystemEntries(_factory.TempDir, "h5t_dav_*")[0];
        var otherDir = Path.Combine(root, ".cc-attachments", "private", OtherId(), "g1");
        Directory.CreateDirectory(otherDir);
        File.WriteAllText(Path.Combine(otherDir, "secret.txt"), "ЧУЖОЙ-СЕКРЕТ-DAV");
        File.WriteAllText(Path.Combine(root, "plain.txt"), "обычный");
        var link = Path.Combine(root, "L");
        if (!OperatingSystem.IsWindows()) File.CreateSymbolicLink(link, otherDir);

        // Basic-заголовок — как его приносит клиент WebDAV (актор = аутентифицированный
        // пользователь, WebDavHandler.cs:102/148).
        string Basic(string user, string pass) =>
            "Basic " + Convert.ToBase64String(Encoding.UTF8.GetBytes(user + ":" + pass));
        var ownerAuth = Basic(TestWebApplicationFactory.TestUsername, TestWebApplicationFactory.TestPassword);

        // Чтение чужого private — 404 (как несуществующий файл).
        using (var req = new HttpRequestMessage(HttpMethod.Get,
                   $"projects/{projectName}/.cc-attachments/private/{OtherId()}/g1/secret.txt"))
        {
            req.Headers.TryAddWithoutValidation("Authorization", ownerAuth);
            var resp = await _factory.Server.CreateClient().SendAsync(req);
            resp.StatusCode.Should().Be(HttpStatusCode.NotFound);
        }
        // Запись в чужое private — 403, файл на диске не появляется.
        using (var req = new HttpRequestMessage(HttpMethod.Put,
                   $"projects/{projectName}/.cc-attachments/private/{OtherId()}/g1/stolen.txt"))
        {
            req.Headers.TryAddWithoutValidation("Authorization", ownerAuth);
            req.Content = new StringContent("перехват");
            var resp = await _factory.Server.CreateClient().SendAsync(req);
            resp.StatusCode.Should().Be(HttpStatusCode.Forbidden);
            File.Exists(Path.Combine(otherDir, "stolen.txt")).Should().BeFalse("чужой путь не создан");
        }
        // Симлинк в корне на чужое private — тот же 404 (гейт канонический, по разыменованном пути).
        if (!OperatingSystem.IsWindows())
        {
            using var req = new HttpRequestMessage(HttpMethod.Get,
                $"projects/{projectName}/L/g1/secret.txt");
            req.Headers.TryAddWithoutValidation("Authorization", ownerAuth);
            var resp = await _factory.Server.CreateClient().SendAsync(req);
            resp.StatusCode.Should().Be(HttpStatusCode.NotFound);
        }
        // Владелец-участник: чужой проект по имени не-участнику — 404 (GetAccessible по
        // владельцу, WebDavHandler.cs:148: проект не виден — как у несуществующего пути).
        using (var req = new HttpRequestMessage(HttpMethod.Get, $"projects/{projectName}/plain.txt"))
        {
            req.Headers.TryAddWithoutValidation("Authorization",
                Basic(TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword));
            var resp = await _factory.Server.CreateClient().SendAsync(req);
            resp.StatusCode.Should().Be(HttpStatusCode.NotFound,
                "seconduser не участник проекта: WebDAV-доступа к его имени нет");
        }
    }

    // ChatsController upload (:899-:929): автор private/{автор} берётся ТОЛЬКО из JWT
    // вызывающего; не-участнику приватного чата — 404 как у чужого (видимость важнее пути).
    [Fact]
    public async Task PrivateRoots_ChatUpload_АвторИзJwtЧужойНеПишет()
    {
        // Приватный чат в проекте — только в общем (409 not_shared_project иначе;
        // IsShared = у проекта есть участники, ProjectAccess.cs:111). Серверный тумблер
        // вошёл в конфиг хоста, per-user флаг — здесь; участник — третий пользователь
        // (создан через стор хоста), чтобы seconduser остался ПОСТОРОННИМ для проверки
        // «чужой не пишет».
        SetFlag(_owner, FeatureFlagKeys.SharedProjects, true);
        var projectId = CreateProject(_owner, "upload");
        var users = _factory.Services.GetRequiredService<UserStore>();
        var spectator = users.Add("h5t-upload-spectator", "password-h5t", "user");
        // Приглашение требует флаг «общие проекты» и у ПРИГЛАШАЕМОГО (ProjectMembership
        // Service.AddAsync:90-92 — иначе 409): ставим через стор хоста, без его JWT.
        users.SetFeatureFlag(spectator.Id, FeatureFlagKeys.SharedProjects, true);
        (await _owner.PostAsJsonAsync($"api/projects/{projectId}/members",
            new { username = "h5t-upload-spectator", role = "reader" })).EnsureSuccessStatusCode();
        // Руководитель проекта: в общем проекте чат без персоны-руководителя — 400
        // (провижн личный работает только вне общих, SessionsController.cs:118-125).
        var leader = await _owner.PostAsJsonAsync("/api/personas", new
        {
            name = "Руководитель-upload-" + Guid.NewGuid().ToString("N")[..6],
            scope = "project", projectId, voice = new { },
        });
        leader.EnsureSuccessStatusCode();
        (await _owner.PostAsJsonAsync($"api/personas/{ReadId(leader)}/make-default", new { }))
            .EnsureSuccessStatusCode();
        var resp = CreateSession(_owner, projectId, @private: true);
        resp.StatusCode.Should().Be(HttpStatusCode.Created);
        var chatId = ReadId(resp);

        // Загрузка владельца: путь — под private/{ownerId}, чужого автора в пути нет.
        using var form = new MultipartFormDataContent();
        form.Add(new StringContent("содержимое", Encoding.UTF8, "text/plain"), "file", "note.txt");
        var uploaded = await _owner.PostAsync($"api/chats/{chatId}/files/upload", form);
        uploaded.StatusCode.Should().Be(HttpStatusCode.OK);
        var relPath = JsonSerializer.Deserialize<JsonElement>(
            await uploaded.Content.ReadAsStringAsync()).GetProperty("path").GetString()!;
        relPath.Should().StartWith(".cc-attachments/private/" + OwnerId() + "/",
            "автор private/{автор} берётся из JWT вызывающего (SaveChatAttachment под замком видимости)");
        relPath.Should().NotContain(OtherId(), "чужой автор в путь не подмешан");

        // Не-участник (seconduser) приватного чата не видит: загрузка — 404 как у чужого.
        using var form2 = new MultipartFormDataContent();
        form2.Add(new StringContent("перехват", Encoding.UTF8, "text/plain"), "file", "stolen.txt");
        var foreign = await _other.PostAsync($"api/chats/{chatId}/files/upload", form2);
        foreign.StatusCode.Should().Be(HttpStatusCode.NotFound);
    }
    // ─── 2. RevokedToken (вход) на четырёх точках ─────────────────────────────────────────

    // LlmGatewayEndpoints: живой токен хода (маршрут провайдера — серверный ход) проходит
    // фильтр входа TurnTokenEndpointFilter; отзыв по turn/completed (штатный конец хода —
    // FallbackLlmSessionAdapter публикует событие в finally оркестрации) гасит токен, и
    // ПОВТОРНЫЙ вход с тем же секретом — 401 без объяснений. Мутация H5T (копия): снять
    // RevokeWhere в OnTurnCompleted → краснеет этот тест (повторный вход проходит фильтр).
    [Fact]
    public async Task RevokedToken_ШлюзLlm_ОтзывПоСобытию_ПовторныйВход401()
    {
        var tokens = _factory.Services.GetRequiredService<TurnTokenService>();
        var bus = _factory.Services.GetRequiredService<ITurnEventBus>();
        var ownerId = OwnerId();
        var sessionId = "h5t-gw-chat";
        var issued = tokens.Issue(ownerId, sessionId, deviceId: null,
            route: new GatewayRoute(GatewayUpstreamKind.Provider, "h5t-model", ProviderKey: "h5t-nonexistent"),
            lifetime: TurnTokenLifetime.Turn);

        // Активный токен: фильтр пропущен (не 401) — дальше эндпоинт резолвит маршрут
        // (провайдер-синтетика не настроена — любой не-401 и есть «вход принят»).
        var client = _factory.Server.CreateClient();
        using (var req = new HttpRequestMessage(HttpMethod.Post,
                   $"gw/t/{issued.Grant.TurnId}/llm/v1/messages"))
        {
            req.Headers.TryAddWithoutValidation(TurnTokenEndpointFilter.HeaderName, issued.Token);
            req.Content = new StringContent("{}", Encoding.UTF8, "application/json");
            var resp = await client.SendAsync(req);
            resp.StatusCode.Should().NotBe(HttpStatusCode.Unauthorized,
                "живой токен хода проходит фильтр входа шлюза LLM");
            resp.StatusCode.Should().NotBe(HttpStatusCode.NotFound,
                "тумблер LlmGateway:Enabled включён конфигами фикстуры — маршрут живой");
        }

        // Отзыв доступа: turn/completed по чату (prod-путь — событие конца хода).
        await bus.PublishAsync(new TurnCompleted(
            new TurnContext(sessionId, ownerId, 1, 0), "success"));
        tokens.ActiveCount.Should().Be(0, "подписка отзыва по событию сработала");

        using (var req = new HttpRequestMessage(HttpMethod.Post,
                   $"gw/t/{issued.Grant.TurnId}/llm/v1/messages"))
        {
            req.Headers.TryAddWithoutValidation(TurnTokenEndpointFilter.HeaderName, issued.Token);
            req.Content = new StringContent("{}", Encoding.UTF8, "application/json");
            var resp = await client.SendAsync(req);
            resp.StatusCode.Should().Be(HttpStatusCode.Unauthorized,
                "отозванный токен на входе отклонён (RevokedToken — вход)");
        }
    }

    // McpGatewayEndpoints: чужой хвост хода (tail != sessionId сессии-владельцу) — 403
    // (:84-87, бэкенд не дёргается); токен без устройства на MCP-шлюз не принимает
    // (allowServerTurn=false — серверный ход там запрещён, TurnTokenEndpointFilter.cs:63);
    // отозванный по turn/completed токен — повторный вход 401.
    [Fact]
    public async Task RevokedToken_ШлюзMcp_ЧужойХвост403БезУстройства401Отзыв401()
    {
        var tokens = _factory.Services.GetRequiredService<TurnTokenService>();
        var bus = _factory.Services.GetRequiredService<ITurnEventBus>();
        var registry = _factory.Services.GetRequiredService<DeviceRegistry>();
        var fingerprint = new string('a', 64);
        var (device, deviceToken) = registry.Register(OwnerId(), "h5t-device", fingerprint);
        var chatId = "h5t-mcp-chat";
        var foreignChat = "h5t-mcp-chat-foreign";

        // Токен на устройство, маршрут null (шлюзу LLM этот ход не обслуживать).
        var issued = tokens.Issue(OwnerId(), chatId, deviceId: device.Id, route: null,
            lifetime: TurnTokenLifetime.Turn);
        var client = _factory.Server.CreateClient();

        HttpRequestMessage Req(string path, bool withDevice = true, string? token = null)
        {
            var req = new HttpRequestMessage(HttpMethod.Post, path)
            { Content = new StringContent("{}", Encoding.UTF8, "application/json") };
            req.Headers.TryAddWithoutValidation(TurnTokenEndpointFilter.HeaderName,
                token ?? issued.Token);
            if (withDevice)
            {
                req.Headers.TryAddWithoutValidation("Authorization",
                    DeviceAuthHandler.TokenPrefix + deviceToken);
                req.Headers.TryAddWithoutValidation(TurnTokenEndpointFilter.DeviceFingerprintHeader,
                    fingerprint);
            }
            return req;
        }

        // Чужой хвост: ход чата A постучался в «tasks» с хвостом чата B — 403.
        var foreignTail = await client.SendAsync(Req($"gw/t/{issued.Grant.TurnId}/mcp/tasks/{foreignChat}"));
        foreignTail.StatusCode.Should().Be(HttpStatusCode.Forbidden,
            "хвост чужой сессии отклонён до бэкенда (McpGatewayEndpoints.cs:84-87)");

        // Свой хвост проходит вход (дальше — резолв бэкенда «tasks»; любой ответ, не 401/403,
        // означает, что вход принят).
        var ownTail = await client.SendAsync(Req($"gw/t/{issued.Grant.TurnId}/mcp/tasks/{chatId}"));
        ownTail.StatusCode.Should().NotBe(HttpStatusCode.Unauthorized);
        ownTail.StatusCode.Should().NotBe(HttpStatusCode.Forbidden);

        // Токен без устройства на MCP-шлюзе — 401 (серверный ход там не разрешён).
        var bare = tokens.Issue(OwnerId(), chatId, deviceId: null, route: null);
        var bareResp = await client.SendAsync(Req($"gw/t/{bare.Grant.TurnId}/mcp/tasks/{chatId}",
            withDevice: false, token: bare.Token));
        bareResp.StatusCode.Should().Be(HttpStatusCode.Unauthorized);

        // Отзыв по turn/completed → повторный вход 401.
        await bus.PublishAsync(new TurnCompleted(new TurnContext(chatId, OwnerId(), 1, 0), "success"));
        var revoked = await client.SendAsync(Req($"gw/t/{issued.Grant.TurnId}/mcp/tasks/{chatId}"));
        revoked.StatusCode.Should().Be(HttpStatusCode.Unauthorized);
    }

    // McpTransportController: вход под JWT владельца; токен, отозванный сменой пароля
    // (User.TokenVersion), на повторном входе — 401; промах маршрута — честный 404 JSON,
    // а не HTML SPA-фолбэка (:152 RouteMiss).
    [Fact]
    public async Task RevokedToken_McpТранспорт_ОтозванныйJwt401ПромахЧестный404()
    {
        var users = _factory.Services.GetRequiredService<UserStore>();
        var user = users.Add("h5t-revoked", "password-1", "user");

        // Живой токен → initialize проходит (200) — базовая поверхность MCP-транспорта.
        var live = _factory.GetToken("h5t-revoked", "password-1");
        using (var ok = new HttpRequestMessage(HttpMethod.Post, "mcp/widgets"))
        {
            ok.Headers.Authorization = new AuthenticationHeaderValue("Bearer", live);
            ok.Content = new StringContent(
                """{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}""",
                Encoding.UTF8, "application/json");
            var resp = await _factory.Server.CreateClient().SendAsync(ok);
            resp.StatusCode.Should().Be(HttpStatusCode.OK);
        }

        // Отозванный токен: смена пароля подняла версию — старый JWT на входе 401.
        users.ChangePassword(user.Id, "password-1", "password-2").Should().BeTrue();
        using (var stale = new HttpRequestMessage(HttpMethod.Post, "mcp/widgets"))
        {
            stale.Headers.Authorization = new AuthenticationHeaderValue("Bearer", live);
            stale.Content = new StringContent(
                """{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}""",
                Encoding.UTF8, "application/json");
            var resp = await _factory.Server.CreateClient().SendAsync(stale);
            resp.StatusCode.Should().Be(HttpStatusCode.Unauthorized,
                "токен отозван сменой пароля — вход отклонён (TokenVersion)");
        }

        // Промах маршрута: честный 404 JSON — не index.html (RouteMiss, :152).
        var token = _factory.GetToken(TestWebApplicationFactory.TestUsername,
            TestWebApplicationFactory.TestPassword);
        using var miss = new HttpRequestMessage(HttpMethod.Post, "mcp/a/b/c")
        { Content = new StringContent("{}", Encoding.UTF8, "application/json") };
        miss.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        var missResp = await _factory.Server.CreateClient().SendAsync(miss);
        missResp.StatusCode.Should().Be(HttpStatusCode.NotFound);
        missResp.Content.Headers.ContentType?.MediaType.Should().Be("application/json",
            "промах MCP-маршрута — честный 404 JSON, а не HTML SPA-фолбэка");
    }

    // DelegatedTurnGate (DenyOnDelegatedTurnAttribute): деструктивное REST-действие на
    // делегированном ходу (глубина 2 > 0) — 403, чат цел; без заголовка вызывателя
    // (чужой REST-клиент) — прежний путь (fail-open семантика путей,
    // DenyOnDelegatedTurnAttribute.cs:123-126).
    [Fact]
    public async Task RevokedToken_ДелегированныйХод_ДеструктивноеДействие403()
    {
        // Личные чаты (вне проектов): DELETE /api/chats/{id} —OwnedChat-гейт видит чаты
        // ВНЕ проекта (ChatsController.cs:816), проектные отваливаются 404 раньше гейта.
        var created1 = await _owner.PostAsJsonAsync("api/chats", new { mode = "acceptEdits" });
        created1.StatusCode.Should().Be(HttpStatusCode.Created);
        var chatId = ReadId(created1);
        var created2 = await _owner.PostAsJsonAsync("api/chats", new { mode = "acceptEdits" });
        created2.StatusCode.Should().Be(HttpStatusCode.Created);
        var controlId = ReadId(created2);

        // Делегированный ход чата: глубина 2. Ход «в полёте» (Status=Working) — иначе
        // GetActiveTurnDelegation (SessionStore.cs:746-751) гасит липкую делегированность
        // idle-чата без живых фоновых агентов. SubmitDelegation — собственные признаки
        // подачи хода (inFlight-ветка): без него own.AgentDepth=0 → RunOnly=true, и
        // «липкий» путь мог бы пройти гейт при allowOnStickyRun.
        var entry = Store.Sessions[chatId];
        entry.Info.Status = SessionStatus.Working;
        entry.RunDelegation = new TurnDelegationState(2, false);
        entry.SubmitDelegation = new TurnDelegationState(2, false);

        var callerHeader = McpEndpoints.CallerSessionHeader; // "X-Caller-Session-Id"
        using (var denied = new HttpRequestMessage(HttpMethod.Delete, $"api/chats/{chatId}"))
        {
            denied.Headers.TryAddWithoutValidation(callerHeader, chatId);
            var resp = await _owner.SendAsync(denied);
            resp.StatusCode.Should().Be(HttpStatusCode.Forbidden,
                "на делегированном ходу агент не удаляет чаты (анти-рекурсия делегирования)");
        }
        (await _owner.GetAsync($"api/chats/{chatId}")).StatusCode
            .Should().Be(HttpStatusCode.OK, "отказ не тронул чат");

        // Контроль: тот же DELETE без заголовка вызывателя — прежний путь (204).
        var control = await _owner.DeleteAsync($"api/chats/{controlId}");
        control.StatusCode.Should().Be(HttpStatusCode.NoContent);
    }
    // ─── 3. EntryGate H5B на четырёх каналах: REST, SignalR, MCP, фон ─────────────────────

    // REST: пилотный ключ при выключенном флаге — 400 ДО записей (ноль сессий в списке,
    // ноль запусков фабрики); неизвестный ключ — 400 «Неизвестный движок»; resume пилотом —
    // 400 (движок пилота чужой транскрипт не принимает); при включённом флаге — привязка
    // и ОДИН запуск (фабрика зовётся при создании, как в HarnessEntryTests:246).
    [Fact]
    public async Task EntryGateRest_ФлагВыключенПилотныйКлючОтказНольЗапусков()
    {
        var projectId = CreateProject(_owner, "rest");
        var launchesBefore = _adapters.LaunchCount;

        // Состояние флага выставляется ЯВНО: хост на класс общий, per-user флаг живёт в
        // users.json и переживает тесты класса (порядок xUnit внутри класса не гарантирован).
        SetFlag(_owner, FeatureFlagKeys.AlternateHarnesses, false);

        // Флаг выключен: отказ 400 с текстом точки отказа.
        var refused = CreateSession(_owner, projectId, harnessKey: HarnessContract.QwenCode);
        refused.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        var text = await refused.Content.ReadAsStringAsync();
        text.Should().Contain("alternate-harnesses");
        _adapters.LaunchCount.Should().Be(launchesBefore, "фабрика не звалась вовсе");
        var chats = JsonSerializer.Deserialize<JsonElement>(
            await (await _owner.GetAsync($"api/projects/{projectId}/sessions")).Content.ReadAsStringAsync());
        chats.EnumerateArray().Should().BeEmpty("без допуска нет сессии — ни в реестре, ни на диске");

        // Неизвестный ключ при включённом флаге — тот же допуск до диска.
        SetFlag(_owner, FeatureFlagKeys.AlternateHarnesses, true);
        var unknown = CreateSession(_owner, projectId, harnessKey: "gpt-code");
        unknown.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await unknown.Content.ReadAsStringAsync()).Should().Contain("Неизвестный движок");
        _adapters.LaunchCount.Should().Be(launchesBefore);

        // Включённый флаг: привязка пишется, запуск — ровно один (при создании).
        var admitted = CreateSession(_owner, projectId, harnessKey: HarnessContract.QwenCode);
        admitted.StatusCode.Should().Be(HttpStatusCode.Created);
        var chatId = ReadId(admitted);
        JsonSerializer.Deserialize<JsonElement>(await admitted.Content.ReadAsStringAsync())
            .GetProperty("harnessBinding").GetProperty("harnessKey").GetString()
            .Should().Be(HarnessContract.QwenCode);
        _adapters.LaunchCount.Should().Be(launchesBefore + 1, "один запуск — при создании чата");

        // Resume пилотом — отказ: чужой или свой resume не становится родным ID пилота.
        var resumeBody = new Dictionary<string, object?>
        {
            ["mode"] = "acceptEdits",
            ["harnessKey"] = HarnessContract.QwenCode,
            ["resumeSessionId"] = "3f487ee3-e49e-4dde-acae-0b213dc9aa7f",
        };
        var resume = await _owner.PostAsJsonAsync($"api/projects/{projectId}/sessions", resumeBody);
        resume.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await resume.Content.ReadAsStringAsync()).Should().Contain("resumeSessionId");
        _adapters.LaunchCount.Should().Be(launchesBefore + 1, "отказ resume — без запуска");
        Store.Sessions.ContainsKey(chatId).Should().BeTrue("успешный чат не тронут subsequent-отказами");
    }

    // SignalR: пилотный чат с отозванным флагом и мёртвым процессом (перезапуск в фикстуре) —
    // ход НЕ запускается (ноль новых запусков), чат, привязка и реестр целы, история
    // побайтно сохранна (снимок history.json до отказа и после — равны).
    // Текущее поведение канала: отказ доезжает до вызывающего СЫРЫМ исключением
    // (TurnIntake.EnsureProcessOrRefuseAsync ловит только ChildRouteRefusedException и
    // ProviderNotConfiguredException — TurnIntake.cs:431-446; класс дефекта f974e03f,
    // фиксирование канала — дефект-тикет H5T). Инвариант H5B (ноль неразрешённых запусков,
    // чат и история целы) держится и так — проверяется ниже.
    [Fact]
    public async Task EntryGateSignalR_ФлагОтозван_НольЗапусковЧатЦел()
    {
        var projectId = CreateProject(_owner, "signalr");
        SetFlag(_owner, FeatureFlagKeys.AlternateHarnesses, true);
        var chatId = ReadId(CreateSession(_owner, projectId, harnessKey: HarnessContract.QwenCode));
        var launchesAfterCreate = _adapters.LaunchCount;

        await using var connection = await ConnectAsync(
            TestWebApplicationFactory.TestUsername, TestWebApplicationFactory.TestPassword);
        await connection.InvokeAsync("JoinSession", chatId);

        // Предусловие побайтовой сверки (c2 «история побайтно сохранна»): до отказа история
        // НЕПУСТА — предыдущий ход при включённом флаге доставлен и доведён терминалом
        // двойника, его записи на диске. Сверка с пустым файлом ни о чём не доказывает.
        (await connection.InvokeAsync<string>("SendMessage", chatId, "предыдущий ход H5T",
            (List<string>?)null, (string?)null, false)).Should().Be("started");
        var adapter = _adapters.Latest(chatId)!;
        await adapter.EmitTerminalAsync();
        // Путь истории — по образцу StageScreenEndpointTests.cs:75 (ключ записи: csid,
        // пока CLI/двойник его не выдал — id чата; SessionHistory.cs:128 — переключение ключа).
        var historyPath = Path.Combine(_factory.TempDir, "sessions",
            Store.Sessions[chatId].Info.ClaudeSessionId ?? chatId, "history.json");
        await WaitForAsync(() => File.Exists(historyPath) && new FileInfo(historyPath).Length > 2);
        await Task.Delay(300); // осадка очереди записей (ScheduleSnapshot) после финальных записей хода
        var historyBefore = File.ReadAllBytes(historyPath);
        historyBefore.Length.Should().BeGreaterThan(2,
            "история непуста до отказа — иначе побайтовая сверка ничего не доказывает");

        // Перезапуск в фикстуре: процесс мёртв — следующий ход поднимает адаптер заново
        // (Compose → EntryGate). Флаг отозван МЕЖДУ созданием и запуском (RouteRace H5B).
        KillProcess(chatId);
        SetFlag(_owner, FeatureFlagKeys.AlternateHarnesses, false);

        // Текущий канал: сырое исключение до вызывающего (дефект-тикет открыт, фикс —
        // за пределами задачи: TurnIntake.cs занят правками соседней сессии D2-H4A).
        // ПОЛНЫЙ список аргументов: SignalR резолвит метод хаба по числу и типам аргументов
        // вызова — два аргумента при пятипараметрическом методе (sessionId, text,
        // attachedPaths, mode, auto) отваливаются на уровне диспетчера, НЕ входя в тело
        // (тест краснел бы «пустым» HubException о чужом отказе). Фронт зовёт так же
        // (lib/signalr.ts:323).
        await Assert.ThrowsAsync<HubException>(
            () => connection.InvokeAsync<string>("SendMessage", chatId, "проверка H5T",
                (List<string>?)null, (string?)null, false));

        _adapters.LaunchCount.Should().Be(launchesAfterCreate,
            "ноль НОВЫХ запусков: адаптер не пересоздавался");
        adapter.SentMessages.Should().HaveCount(1,
            "единственная доставка — предыдущий ход; отказанный «проверка H5T» не доставлялся");
        adapter.SentMessages[0].Should().Contain("предыдущий ход H5T");

        // Чат и привязка целы — отзыв флага историю не удаляет.
        var chat = JsonSerializer.Deserialize<JsonElement>(
            await (await _owner.GetAsync($"api/chats/{chatId}")).Content.ReadAsStringAsync());
        chat.GetProperty("harnessBinding").GetProperty("harnessKey").GetString()
            .Should().Be(HarnessContract.QwenCode);

        // История побайтно сохранна (c2): отказ не трогает history.json — байты те же,
        // что зафиксированы до отказа (запись пользователя к отказу не доходит: гейт
        // стоит ДО записи хода в TurnIntake).
        File.ReadAllBytes(historyPath).Should().Equal(historyBefore,
            "отказ не переписывает историю — history.json побайтово тот же");
    }

    // MCP: chats_send из чата-вызывателя в пилотный чат с отозванным флагом — запуск пилота
    // неразрешён (ноль новых запусков, привязка цела, доставка пилоту нет). Поверхность —
    // /mcp/wsp через транспорт хоста (актор вызова — реальный чат-владелец в
    // X-Caller-Session-Id, образец McpHttpTransportTests.PersonalSessionAsync).
    // Находка канала: отказ маскируется «сессия не найдена» (SessionMessagingService.cs:203
    // ловит InvalidOperationException целиком, а HarnessNotAvailableException — его
    // подтип) — текст для вызывающего врёт о причине; зафиксировано в отчёте H5T.
    [Fact]
    public async Task EntryGateMcp_ChatsSendВПилотОтказНольЗапусков()
    {
        var projectId = CreateProject(_owner, "mcpchan");
        SetFlag(_owner, FeatureFlagKeys.AlternateHarnesses, true);
        var callerId = ReadId(CreateSession(_owner, projectId));
        var pilotId = ReadId(CreateSession(_owner, projectId, harnessKey: HarnessContract.QwenCode));
        var launchesAfterCreate = _adapters.LaunchCount;

        // Пилот: перезапуск в фикстуре + отзыв флага.
        KillProcess(pilotId);
        SetFlag(_owner, FeatureFlagKeys.AlternateHarnesses, false);

        var token = _factory.GetToken(TestWebApplicationFactory.TestUsername,
            TestWebApplicationFactory.TestPassword);
        // wsp — параметризованный тулсет: сессия-вызыватель едёт ХВОСТОМ маршрута
        // (/mcp/wsp/{sessionId}, WorkspaceToolset.TryParseRoute), без хвоста — честный 404
        // маршрута (McpTransportController.cs:78-79).
        using var req = new HttpRequestMessage(HttpMethod.Post, $"mcp/wsp/{callerId}")
        {
            Content = new StringContent(JsonSerializer.Serialize(new
            {
                jsonrpc = "2.0", id = 1, method = "tools/call",
                @params = new
                {
                    name = "chats_send",
                    arguments = new { sessionId = pilotId, text = "в пилот после отзыва" },
                },
            }), Encoding.UTF8, "application/json"),
        };
        req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        req.Headers.TryAddWithoutValidation(McpEndpoints.CallerSessionHeader, callerId);
        var resp = await _factory.Server.CreateClient().SendAsync(req);
        resp.StatusCode.Should().Be(HttpStatusCode.OK); // транспорт JSON-RPC жив, исход — в ответе
        var body = await resp.Content.ReadAsStringAsync();
        var rpc = JsonSerializer.Deserialize<JsonElement>(body);
        rpc.GetProperty("result").GetProperty("isError").GetBoolean().Should().BeTrue(
            "доставка в пилот не состоялась: исход вызова — отказ");
        body.Should().NotContain("\"status\":\"completed\"",
            "успеха доставки (completed) нет — пилот не запущен");

        // Запуск пилота неразрешён: ноль НОВЫХ запусков после отзыва (запуск был при
        // создании — он уже вошёл в снимок), доставка пилоту нет, привязка цела.
        _adapters.LaunchCount.Should().Be(launchesAfterCreate,
            "ноль НОВЫХ запусков: доставка после отзыва флага адаптер не поднимает");
        _adapters.Latest(pilotId).SentMessages.Should().BeEmpty("сообщение в пилот не доставлено");
        var pilot = JsonSerializer.Deserialize<JsonElement>(
            await (await _owner.GetAsync($"api/chats/{pilotId}")).Content.ReadAsStringAsync());
        pilot.GetProperty("harnessBinding").GetProperty("harnessKey").GetString()
            .Should().Be(HarnessContract.QwenCode, "отзыв флага не удаляет привязку");
    }

    // Фон (серверная авто-отправка — путь задач и автоматизаций): пилотный чат с отозванным
    // флагом — авто-ход не запускается. Текущее поведение: отказ доезжает до вызывающего
    // СЫРЫМ исключением (тот же класс дефекта, что у SignalR-канала — сырое исключение
    // вместо штатного исхода; дефект-тикет H5T). Инварианты H5B держатся: ноль запусков,
    // чат и привязка целы.
    [Fact]
    public async Task EntryGateФон_АвтоходВПилотПриОтозванномФлаге_НольЗапусков()
    {
        var projectId = CreateProject(_owner, "bg");
        SetFlag(_owner, FeatureFlagKeys.AlternateHarnesses, true);
        var chatId = ReadId(CreateSession(_owner, projectId, harnessKey: HarnessContract.OpenCodeV2));
        var launchesAfterCreate = _adapters.LaunchCount;

        KillProcess(chatId);
        SetFlag(_owner, FeatureFlagKeys.AlternateHarnesses, false);

        var sessions = _factory.Services.GetRequiredService<SessionManager>();
        await Assert.ThrowsAsync<HarnessNotAvailableException>(
            () => sessions.SendMessageAsync(chatId, "автоход H5T", [], mode: null, auto: true));

        _adapters.LaunchCount.Should().Be(launchesAfterCreate, "ноль новых запусков");
        _adapters.Latest(chatId).SentMessages.Should().BeEmpty();
        var chat = JsonSerializer.Deserialize<JsonElement>(
            await (await _owner.GetAsync($"api/chats/{chatId}")).Content.ReadAsStringAsync());
        chat.GetProperty("harnessBinding").GetProperty("harnessKey").GetString()
            .Should().Be(HarnessContract.OpenCodeV2);
    }
    // ─── 4. ReconnectRace: два владельца, обрыв при ожидании, отзыв, повтор после переподключения ─

    // Сценарий карточки: владелец A ведёт ход (доставка держится барьером двойника —
    // «ожидание»), его поток обрывается; участнику B доступ отзывается; B переподключается
    // и повторяет — ждёт ОТКАЗ, его реплика не доходит ни в ленту, ни в очередь (НОЛЬ
    // ПОВТОРОВ); терминал хода — ОДИН (атомарный клэйм двойника: гонка двух «повторов
    // ответа» — ровно один эмиссию делает); после переподключения A канал жив.
    [Fact]
    public async Task ReconnectRace_ДваВладельцаОбрывОтзывПовтор_ОтказОдинТерминалНольПовторов()
    {
        // Общий проект: A — владелец, B — участник-редактор (право хода).
        SetFlag(_owner, FeatureFlagKeys.SharedProjects, true);
        SetFlag(_other, FeatureFlagKeys.SharedProjects, true);
        var projectId = CreateProject(_owner, "race");
        (await _owner.PostAsJsonAsync($"/api/projects/{projectId}/members",
            new { username = TestWebApplicationFactory.SecondUsername, role = "editor" }))
            .EnsureSuccessStatusCode();
        // Руководитель проекта: чат в общем проекте создаётся с персоной-руководителем
        // (образец SetLeaderAsync в SharedProjectPrivateChatCreateTests.cs:131-137).
        var persona = await _owner.PostAsJsonAsync("/api/personas", new
        {
            name = "Руководитель-" + Guid.NewGuid().ToString("N")[..6],
            scope = "project", projectId, voice = new { },
        });
        persona.EnsureSuccessStatusCode();
        var personaId = ReadId(persona);
        (await _owner.PostAsJsonAsync($"api/personas/{personaId}/make-default", new { })).EnsureSuccessStatusCode();
        var chatId = ReadId(CreateSession(_owner, projectId));

        // Барьер доставки и крючок запуска: первый ход может поднять адаптер ЗАНОВО
        // (entry.Process пуст → EnsureProcess → Compose → Create), поэтому барьер ставится
        // и на адаптер создания, и на каждый новый запуск — доставляет тот, что поднимет ход.
        var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var first = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        ControllableAdapter? launched = null;
        _adapters.OnCreate = a => { launched = a; a.SendGate = gate; a.FirstMessageTcs = first; };
        var pre = _adapters.Latest(chatId);
        if (pre is not null) { pre.SendGate = gate; pre.FirstMessageTcs = first; }
        try
        {
            // A: вход в чат и ход-ожидание (доставка держится барьером двойника).
            var connA = await ConnectAsync(TestWebApplicationFactory.TestUsername,
                TestWebApplicationFactory.TestPassword);
            await connA.InvokeAsync("JoinSession", chatId);
            var sendA = connA.InvokeAsync<string>("SendMessage", chatId, "ход-А H5T",
                (List<string>?)null, (string?)null, false);
            var finished = await Task.WhenAny(first.Task, sendA, Task.Delay(TimeSpan.FromSeconds(20)));
            if (finished == sendA)
                throw new InvalidOperationException(
                    $"ход не доставлен адаптеру: исход вызова = {await sendA}");
            if (finished != first.Task)
                throw new TimeoutException("ход завис: за 20 с ни доставка, ни исход вызова");
            // Отпустить доставку: ход «принят» (исход started), терминал пока не эмитирован —
            // прогон жив и ждёт результата (именно это состояние «ожидания» несёт обрыв ниже).
            gate.SetResult();
            (await sendA).Should().Be("started");

            // Адаптер, который РЕАЛЬНО доставляет ход (первый запуск после барьера).
            var adapter = launched ?? pre!;

        // Обрыв потока A при ожидании (соединение владельца закрыто — ход живёт на сервере).
        await connA.DisposeAsync();

        // Отзыв доступа B: удаление из проекта.
        (await _owner.DeleteAsync($"api/projects/{projectId}/members/{OtherId()}"))
            .EnsureSuccessStatusCode();

        // B переподключается и повторяет — ждёт отказ (право хода отозвано).
        await using var connB = await ConnectAsync(TestWebApplicationFactory.SecondUsername,
            TestWebApplicationFactory.SecondPassword);
        await Assert.ThrowsAsync<HubException>(
            () => connB.InvokeAsync<string>("SendMessage", chatId, "повтор-B H5T",
                (List<string>?)null, (string?)null, false));

        // Ноль повторов: запрещённая реплика не доставлена адаптеру и не в истории.
        await Task.Delay(300); // окно на «тихий» дубль, если бы оно было
        lock (adapter.SentMessages)
        {
            // Адаптер получает CLI-текст с маркером человеческого текста (BuildCliTurnText →
            // HarnessLaunchPolicy.WithHumanTextMarker, TurnIntake.cs:1242-1244) — утверждаем
            // составом, не точным совпадением.
            adapter.SentMessages.Should().HaveCount(1,
                "доставлен ровно один ход — реплика B не доставлена и не поставлена в очередь, ноль повторов");
            adapter.SentMessages[0].Should().Contain("ход-А H5T");
            string.Join("\n", adapter.SentMessages).Should().NotContain("повтор-B",
                "запрещённая реплика B адаптеру не доставалась");
        }
        var historyText = await _owner.GetStringAsync(
            $"api/projects/{projectId}/sessions/{chatId}/history");
        historyText.Should().NotContain("повтор-B", "запрещённая реплика не записана в историю");

        // Один терминал: гонка двух «повторов ответа» — клэйм двойника пропускает ровно один.
        var race = await Task.WhenAll(adapter.EmitTerminalAsync(), adapter.EmitTerminalAsync());
        race.Count(ok => ok).Should().Be(1, "терминал один на ход: повтор отклонён без эмиссии");
        adapter.TerminalsEmitted.Should().Be(1);
        await WaitForAsync(() =>
        {
            var resp = _owner.GetAsync($"api/projects/{projectId}/sessions/{chatId}/history")
                .GetAwaiter().GetResult();
            var root = JsonSerializer.Deserialize<JsonElement>(
                resp.Content.ReadAsStringAsync().GetAwaiter().GetResult());
            return root.EnumerateArray().Count(e => e.GetProperty("kind").GetString() == "result") == 1;
        });

        // A переподключается: канал жив, отправка проходит штатно (не дубль запрещённого).
        await using var connA2 = await ConnectAsync(TestWebApplicationFactory.TestUsername,
            TestWebApplicationFactory.TestPassword);
        await connA2.InvokeAsync("JoinSession", chatId);
        var outcome = await connA2.InvokeAsync<string>("SendMessage", chatId, "продолжение-A H5T",
            (List<string>?)null, (string?)null, false);
        outcome.Should().BeOneOf("started", "queued",
            "канал владельца после переподключения работает (исход — по занятости прогона)");
        }
        finally
        {
            // Крючок не должен протекать в следующие тесты класса (хост общий).
            _adapters.OnCreate = null;
        }
    }
}