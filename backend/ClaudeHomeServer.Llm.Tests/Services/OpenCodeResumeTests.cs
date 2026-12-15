using System.Collections.Concurrent;
using System.Diagnostics;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Gateway;
using ClaudeHomeServer.Services.Llm.OpenCode;
using ClaudeHomeServer.Services.Turn;
using ClaudeHomeServer.Tests.Services.Gateway;
using FluentAssertions;
using Xunit;

namespace ClaudeHomeServer.Tests.Services;

// =================================================================================================
// D-H5B-2 (ремонт блокера C-H5B-2, вердикт d097474f): родной ID opencode в привязке и
// resume после рестарта сервера.
//
// Дефект: родной ID жил только in-memory, в привязку не писался, IsResume:false всегда,
// resume-пути нет — после рестарта сервера привязанный к opencode-v2 чат МОЛЧА получал
// новую родную сессию: контекст переписки терялся без ошибки (note §5.8, пункт 8 матрицы:
// «Resume после перезапуска, неизвестный ID, отсутствие смешения истории»).
//
// Ремонт (OpenCodeSession.StartAsync):
//  • создание родной сессии пишет её ID в привязку через шов контекста BindNativeSession
//    (прод-проводка — SessionStore.TryBindHarness: per-chat лок, допуск флагом, белый
//    список ID, attempt/версия — семантика H2D; на уровне стора её покрывают
//    HarnessIdentityTests/HarnessEntryTests, здесь проверяется вызов адаптера и состав
//    аргументов);
//  • привязка с родным ID → ВОССТАНОВЛЕНИЕ: сверка GET /api/session/{sid} (тег:
//    session.get), 2xx — SessionStartedMessage с IsResume:true и НОЛЬ нового создания;
//  • 404 (движок сессию не знает) — явный отказ (OpenCodeSessionGoneException «контекст
//    движка после рестарта утерян»), НОЛЬ новых сессий в том же ходе (молчаливой подмены
//    нет) и СБРОС привязки: следующий ход StartAsync создаёт НОВУЮ сессию — тупик
//    восстановим (блокер C-D-H5B-1, ремонт вердикта c2a7f48b);
//  • сверка недоступна (обрыв/5xx — ЛЮБОЙ не-2xx кроме 404) — отказ fail-closed
//    («не сверена с сервером», НЕ 404-текст), привязка НЕ сбрасывается: сессия может
//    быть жива (блокер C-D-H5B-3);
//  • чужой ключ привязки — отказ ДО запуска (смешения истории между движками нет);
//  • провал СОЗДАНИЯ родной сессии (не-2xx/обрыв — блокер C-D2-H5B): дерево гасится
//    ДО throw (отзыв токена, удаление scope-каталога, ноль сирот — «ноль запусков —
//    ноль остатков»), повторный ход поднимает ровно один сервер.
//
// Двойник сервера — FakeOpenCodeControlServer (H4B, OpenCodeControlTests): маршрут
// GET /api/session/{id} дополнен сверой существования (незнакомый ID — 404
// SessionNotFoundError), ланчер — FakeOpenCodeLauncher (H4A): реальный процесс-сон.
// «Рестарт» смоделирован заново созданным адаптером над тем же чатом (привязка пережила
// «рестарт», как сессии.json) и тем же двойником движка (его состояние — переживший
// рестарт сервер OpenCode; в проде переживает ли сессию scope-каталог — зона H6M-стенда).
// =================================================================================================
[Collection(TestCollections.OpenCodePilot)]
public sealed class OpenCodeResumeTests : IAsyncLifetime
{
    private readonly string _tempBase = Path.Combine(Path.GetTempPath(), "oc-resume-" + Guid.NewGuid().ToString("N"));
    private readonly GatewayTestKit _kit = new();
    private readonly TurnTokenService _tokens = new(new TurnEventBus());
    private readonly List<OpenCodeControlTests.FakeOpenCodeControlServer> _servers = [];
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

    // Запись шва привязки: (родной ID, attempt, ожидаемая версия) — как их передал адаптер.
    // NativeId=null — СБРОС привязки (блокер C-D-H5B-1): запись после явного 404.
    internal readonly record struct BindCall(string? NativeId, int Attempt, int ExpectedVersion);

    // Двойник шва BindNativeSession: минимальная копия семантики SessionStore.TryBindHarness
    // над живой Session (старый кадр и конфликт версии запись не меняют; полная семантика
    // стора — под per-chat локом, белым списком ID и допуском флага — покрыта на уровне
    // стора: HarnessIdentityTests, HarnessEntryTests.RouteRace). Записи шва видны тесту.
    private sealed class BindingSeam(Session session)
    {
        public readonly List<BindCall> Calls = [];

        public bool Invoke(string? nativeId, int attempt, int expectedVersion)
        {
            Calls.Add(new BindCall(nativeId, attempt, expectedVersion));
            var current = session.HarnessBinding;
            // Старый ответ: попытка ниже сохранённой — поздний кадр прежней попытки.
            if (current is not null && attempt < current.Attempt) return false;
            // Конфликт: версия ушла вперёд со снимка-ответа.
            if (current is not null && current.Version != expectedVersion) return false;
            // Идемпотентный повтор того же ответа — запись не тронута.
            if (current is not null && current.Attempt == attempt
                && current.HarnessKey == HarnessContract.OpenCodeV2 && current.NativeSessionId == nativeId)
                return true;
            session.HarnessBinding = new SessionHarnessBinding
            {
                HarnessKey = HarnessContract.OpenCodeV2,
                NativeSessionId = nativeId,
                OwnerId = session.OwnerId,
                Attempt = attempt,
                Version = (current?.Version ?? 0) + 1,
                BoundAtUtc = DateTime.UtcNow,
            };
            return true;
        }
    }

    // Чат с привязкой opencode-v2 в состоянии создания (конвенция MakeHarnessBinding:
    // Attempt=0, Version=1, родного ID ещё нет — его выдаёт движок на первом ходу).
    private static Session MkChat(string id, string? nativeId = null, string harnessKey = HarnessContract.OpenCodeV2) =>
        new()
        {
            Id = id,
            OwnerId = "owner-1",
            Model = "deepseek-v4-flash",
            HarnessBinding = new SessionHarnessBinding
            {
                HarnessKey = harnessKey,
                NativeSessionId = nativeId,
                OwnerId = "owner-1",
                Attempt = nativeId is null ? 0 : 1,
                Version = nativeId is null ? 1 : 2,
                BoundAtUtc = DateTime.UtcNow,
            },
        };

    // server — двойник движка: тот же экземпляр переживает «рестарт» (состояние сессий
    // движка — то, что в проде переживает рестарт сервер OpenCode); null — свежий.
    // harnessToolMode/tokenFactory (D16-H6W): серийный контекст с ЖИВОЙ токеной-фабрикой —
    // отпечаток MCP-записей (HarnessSeriesMcp.AuthFingerprint) пересчитывается на каждый
    // вызов LaunchSnapshotStale, ротация токена видна адаптеру. По умолчанию контекст
    // прежнее (вне серии, TasksMcp null).
    private async Task<(OpenCodeSession session, OpenCodeControlTests.FakeOpenCodeControlServer server,
            OpenCodeProcessTests.FakeOpenCodeLauncher launcher, ConcurrentQueue<ServerMessage> messages,
            BindingSeam seam)> CreateAsync(Session info,
        OpenCodeControlTests.FakeOpenCodeControlServer? server = null,
        Func<ServerMessage, Task>? onMessageOverride = null, BindingSeam? seam = null,
        string? harnessToolMode = null, Func<string>? tokenFactory = null)
    {
        server ??= await OpenCodeControlTests.FakeOpenCodeControlServer.StartAsync();
        if (!_servers.Contains(server)) _servers.Add(server);
        var root = Path.Combine(_tempBase, "project-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        var launcher = new OpenCodeProcessTests.FakeOpenCodeLauncher();
        _launchers.Add(launcher);
        _kit.Options.CurrentValue = new LlmGatewayOptions
        {
            Enabled = true, AllowSubscriptions = false, AnthropicBaseUrl = "https://anthropic.test",
        };
        var messages = new ConcurrentQueue<ServerMessage>();
        seam ??= new BindingSeam(info);
        var context = new LlmSessionContext(
            RootPath: root,
            OnMessage: onMessageOverride ?? (m => { messages.Enqueue(m); return Task.CompletedTask; }),
            RawSystemPrompt: null, BuiltInSystemPrompt: ClaudeHomeServer.Services.ProjectManager.BuiltInSystemPrompt,
            PermissionRules: null,
            TasksMcp: tokenFactory is null ? null
                : new TasksMcpContext("http://ccs-gw.test:5000", tokenFactory, "proj-1", UseHttp: true),
            NotesMcp: tokenFactory is null ? null
                : new NotesMcpContext("http://ccs-gw.test:5000", tokenFactory, "proj-1", UseHttp: true),
            Launcher: launcher,
            LlmGatewayApiUrl: "http://ccs-gw.test:5000",
            OwnerId: "owner-1",
            HarnessToolMode: harnessToolMode,
            // Шов привязки (прод-проводка — SessionStore.TryBindHarness через
            // TurnLaunchContextFactory.Compose): запись родного ID адаптером.
            BindNativeSession: seam.Invoke);
        var session = new OpenCodeSession(info, context,
            new ServerTurnGateway(_kit.Selector, _tokens, _kit.Options),
            executable: "opencode",
            readyTimeout: TimeSpan.FromSeconds(20),
            apiBaseUrlOverride: server.BaseUrl,
            tempBase: _tempBase);
        return (session, server, launcher, messages, seam);
    }

    // ─── Блокер 2, тест 1: «рестарт → resume» ────────────────────────────────────────────────

    [Fact]
    public async Task Рестарт_ПривязаннаяСессия_ВосстанавливаетсяБезНовогоСоздания()
    {
        // До «рестарта»: первый запуск адаптера создаёт родную сессию и ПИШЕТ её ID
        // в привязку (шов — TryBindHarness-семантика).
        var info = MkChat("chat-resume-1");
        var (session1, server, _, messages1, seam1) = await CreateAsync(info);
        await session1.StartAsync();

        var nativeId = OpenCodeControlTests.NativeId(server);
        nativeId.Should().StartWith(OpenCodeContract.SessionIdPrefix, "родная сессия — паттерн тега «^ses»");
        seam1.Calls.Should().HaveCount(1, "родной ID первого запуска пишется в привязку");
        seam1.Calls[0].NativeId.Should().Be(nativeId);
        seam1.Calls[0].Attempt.Should().Be(1, "первая запись привязки: попытка 1 (конвенция HarnessEntryTests)");
        seam1.Calls[0].ExpectedVersion.Should().Be(1, "снимок версии привязки создания");
        info.HarnessBinding!.NativeSessionId.Should().Be(nativeId, "привязка (живой Session) получила родной ID");
        info.HarnessBinding.Version.Should().Be(2);
        messages1.OfType<SessionStartedMessage>().Single().IsResume.Should().BeFalse("первый запуск — создание");
        await session1.DisposeAsync();

        // «Рестарт»: тот же чат (привязку пережил в sessions.json), НОВЫЙ адаптер, движок
        // (тот же двойник — его состояние переживает рестарт) помнит сессию. Запуск обязан
        // ВОССТАНОВИТЬ её: IsResume:true, тот же родной ID, НОЛЬ новых созданий.
        var (session2, _, _, messages2, seam2) = await CreateAsync(info, server);
        await session2.StartAsync();

        var starts = messages2.OfType<SessionStartedMessage>().ToList();
        starts.Should().HaveCount(1);
        starts[0].IsResume.Should().BeTrue("рестарт → восстановление закреплённой сессии, а не новая");
        starts[0].ClaudeSessionId.Should().Be(nativeId, "восстановление наследует идентичность исходной сессии");
        server.CreatedSessions.Should().Be(1, "resume НЕ создаёт новую родную сессию (один POST /api/session)");
        seam2.Calls.Should().BeEmpty("восстановление не переписывает привязку");
        await session2.DisposeAsync();
    }

    // ─── Блокер C-D-H5B-1: «404 после рестарта → явный отказ, следующий ход — новая сессия» ──

    [Fact]
    public async Task NeizvestnyRodnoyId_OtkazSoSbrosomPrivyazki_SleduyushchiHodSozdaetNovuyuSessiyu()
    {
        // Привязка ссылается на сессию, которой движок НЕ знает (рестарт/сброс состояния
        // сервера OpenCode): 404. Отказ явный («контекст движка после рестарта утерян»),
        // в ТОМ ЖЕ ходе новая сессия не создаётся (молчаливой подмены контекста нет),
        // но привязка СБРАСЫВАЕТСЯ — следующий ход создаёт НОВУЮ сессию движка, тупик
        // «каждый ход падает 404» восстановим (блокер C-D-H5B-1, вариант (а) вердикта).
        var info = MkChat("chat-resume-2", nativeId: "ses-unknown-native");
        var (session, server, launcher, messages, seam) = await CreateAsync(info);

        var act = () => session.StartAsync();
        await act.Should().ThrowAsync<OpenCodeSessionGoneException>()
            .WithMessage("*Контекст движка после рестарта утерян*");

        server.CreatedSessions.Should().Be(0, "отказ — новая родная сессия НЕ создаётся в том же ходе (note §5.8)");
        messages.OfType<SessionStartedMessage>().Should().BeEmpty("отказ — карточки старта нет");
        launcher.Killed.Should().NotBeEmpty("процесс сервера погашен отказом — сироты и остатков нет");
        // Сброс привязки: запись шва с nativeId=null (снимок привязки создания:
        // попытка 1+1=2, версия 2 — конвенция HarnessEntryTests).
        seam.Calls.Should().HaveCount(1, "сброс — единственная запись шва в этом ходе");
        seam.Calls[0].NativeId.Should().BeNull("родной ID сброшен — следующий ход уйдёт в создание");
        seam.Calls[0].Attempt.Should().Be(2);
        seam.Calls[0].ExpectedVersion.Should().Be(2);
        info.HarnessBinding!.NativeSessionId.Should().BeNull();
        info.HarnessBinding.HarnessKey.Should().Be(HarnessContract.OpenCodeV2,
            "привязка к движку переживает сброс — теряется только родной ID");
        await session.DisposeAsync(); // идемпотентен (отказ уже погасил дерево)

        // Следующий ход: тот же чат (привязку пережил в sessions.json — теперь без
        // родного ID), НОВЫЙ адаптер. Ветка создания: новая родная сессия движка,
        // IsResume:false — продолжение с НОВОЙ сессией, а не повтор тот же 404.
        var (session2, _, _, messages2, seam2) = await CreateAsync(info, server);
        await session2.StartAsync();

        server.CreatedSessions.Should().Be(1, "следующий ход продолжает с НОВОЙ сессией — один POST /api/session");
        var start = messages2.OfType<SessionStartedMessage>().Single();
        start.IsResume.Should().BeFalse("после сброса — создание, а не восстановление утерянной сессии");
        start.ClaudeSessionId.Should().NotBe("ses-unknown-native");
        seam2.Calls.Single().NativeId.Should().Be(start.ClaudeSessionId,
            "новый родной ID пишется в привязку — последующий рестарт восстановит ЭТУ сессию");
        info.HarnessBinding!.NativeSessionId.Should().Be(start.ClaudeSessionId);
        await session2.DisposeAsync();
    }

    // ─── Блокер C-D-H5B-3: «сверка 5xx → fail-closed, НЕ 404-текст, привязка цела» ───────────

    [Fact]
    public async Task SverkaNe2xxFail500_OtkazFailClosedBezSbrosaPrivyazki()
    {
        // ЛЮБОЙ не-2xx кроме 404 (здесь — 500) — сверка НЕДОСТУПНА: сессия МОЖЕТ быть
        // жива. Отказ fail-closed («не сверена с сервером», не «не найдена (404)»),
        // привязка НЕ сбрасывается: следующий ход повторит сверку, а не создаст новую
        // сессию под живым контекстом (блокер C-D-H5B-3 — false за 5xx означал бы
        // сброс привязки к живой сессии, fail-open молчаливой подмены).
        var info = MkChat("chat-resume-5", nativeId: "ses-live-native");
        var (session, server, _, messages, seam) = await CreateAsync(info);
        server.SessionGetFail500 = true;

        var ex = await Assert.ThrowsAsync<OpenCodeServerRefusedException>(
            async () => await session.StartAsync());
        ex.Message.Should().Contain("не сверена с сервером", "5xx — сверка недоступна, отказ fail-closed");
        ex.Message.Should().NotContain("не найдена на сервере", "5xx НЕ читается как 404 (блокер C-D-H5B-3)");

        server.CreatedSessions.Should().Be(0, "отказ — новая сессия не создаётся");
        messages.OfType<SessionStartedMessage>().Should().BeEmpty("отказ — карточки старта нет");
        seam.Calls.Should().BeEmpty("сверка недоступна — привязка НЕ сбрасывается (сессия может быть жива)");
        info.HarnessBinding!.NativeSessionId.Should().Be("ses-live-native", "привязка цела — контекст не подменён");
        await session.DisposeAsync();
    }

    // ─── Блокер C-D2-H5B: «провал создания сессии → дерево погашено ДО throw, повтор — один сервер» ───

    [Fact]
    public async Task OtkazSozdaniyaSessiiNe2x_GasitDerevoDoThrow_PovtorPodnyomaetOdinServer() =>
        await OtkazSozdaniyaSessiiGasitDerevoDoThrowPovtor(
            OpenCodeControlTests.FakeOpenCodeControlServer.SessionCreateFailMode.Fail500);

    [Fact]
    public async Task OtkazSozdaniyaSessiiObryv_GasitDerevoDoThrow_PovtorPodnyomaetOdinServer() =>
        await OtkazSozdaniyaSessiiGasitDerevoDoThrowPovtor(
            OpenCodeControlTests.FakeOpenCodeControlServer.SessionCreateFailMode.Break);

    // Режим сбоя параметром приватного метода: enum вложен в internal-двойник, публичный
    // тест-метод с таким параметром не согласуется по доступности (CS0051).
    private async Task OtkazSozdaniyaSessiiGasitDerevoDoThrowPovtor(
        OpenCodeControlTests.FakeOpenCodeControlServer.SessionCreateFailMode mode)
    {
        // Свежая привязка (родного ID нет) — ветка СОЗДАНИЯ. Провал POST /api/session
        // (не-2xx или обрыв соединения): дерево процесса к этому моменту уже живо
        // (process.StartAsync прошёл успешно) — StartAsync обязан погасить его ДО throw:
        // отзыв токена шлюза, удаление scope-каталога, ноль сирот (инвариант «ноль
        // запусков — ноль остатков», OpenCodeProcess.cs:34-36,41-42). Без этого каждая
        // неудачная попытка оставляет живое `opencode serve` (WatchDeathAsync не убивает,
        // ProcessRegistry косит сирот только при рестарте CCS), а откат TurnProcessHost
        // (entry.Process=null) делает повторы достижимыми.
        var info = MkChat("chat-create-fail");
        var (session, server, launcher, messages, seam) = await CreateAsync(info);
        server.SessionCreateFail = mode;

        // Сам throw — исходное исключение CreateNativeSessionAsync (не-2xx — InvalidOperationException,
        // сетевой обрыв — HttpRequestException); перед ним обязан выполнениться DisposeAsync.
        var act = () => session.StartAsync();
        if (mode == OpenCodeControlTests.FakeOpenCodeControlServer.SessionCreateFailMode.Fail500)
            await act.Should().ThrowAsync<InvalidOperationException>().WithMessage("*не создал сессию*");
        else
            await act.Should().ThrowAsync<HttpRequestException>();

        // Ноль живых процессов: единственное поднятое дерево погашено (убийство с ожиданием
        // выхода — FakeOpenCodeLauncher.Kill); факт выхода фиксирует ланчер (Process-объект
        // диспозится OpenCodeProcess.Kill — HasExited не читается, образец ТаймАутГотовностиДеревоПогашено).
        launcher.Processes.Should().HaveCount(1, "одна попытка — один запуск");
        launcher.Killed.Should().NotBeEmpty("дерево погашено dispose'ом ДО throw — сирота не осталась");
        var cli = launcher.Processes[0];
        await OpenCodeControlTests.WaitUntilAsync(() => launcher.Exited.Contains(cli));
        launcher.Exited.Should().Contain(cli, "дерево процесса реально вышло — ноль сирот");

        // Токен отозван (Process-lifetime не остаётся валидным на 24ч), scope-каталог
        // (с X-Turn-Token внутри) удалён, лента чиста: карточки старта нет, и ExitedMessage
        // нет — смерть намеренная (WatchDeathAsync при _disposed ленту не трогает).
        _tokens.ActiveCount.Should().Be(0, "токен шлюза отозван при провале создания сессии");
        var ownerScope = Path.Combine(_tempBase, "ccs-opencode", "owner-1");
        if (Directory.Exists(ownerScope))
            Directory.GetDirectories(ownerScope).Should().BeEmpty(
                "scope-каталог при провале удалён — на диске остатков нет");
        messages.Should().BeEmpty("отказ — нет карточки старта и нет сообщения о смерти (гашение намеренное)");
        seam.Calls.Should().BeEmpty("создание не дошло до записи привязки — привязка осталась свежей");
        await session.DisposeAsync(); // идемпотентен (отказ уже погасил дерево)

        // Повторный ход: тот же движок (двойник пережил), НОВЫЙ адаптер — откат TurnProcessHost
        // (entry.Process=null) делает повторы достижимыми. Сбой снят — создание штатное:
        // поднимается РОВНО ОДИН сервер, сироты прошлого хода не приносят себе второй.
        server.SessionCreateFail = OpenCodeControlTests.FakeOpenCodeControlServer.SessionCreateFailMode.Ok;
        var (session2, _, launcher2, messages2, seam2) = await CreateAsync(info, server);
        await session2.StartAsync();

        launcher2.StartCount.Should().Be(1, "повторный ход поднимает ровно один сервер");
        server.CreatedSessions.Should().Be(1, "POST /api/session один: провал не записан, создание — да");
        var start = messages2.OfType<SessionStartedMessage>().Single();
        start.IsResume.Should().BeFalse("привязка свежая — ветка создания");
        seam2.Calls.Single().NativeId.Should().Be(start.ClaudeSessionId,
            "новый родной ID пишется в привязку — рестарт восстановит ЭТУ сессию");
        _tokens.ActiveCount.Should().Be(1, "жив токен единственного сервера повторного хода");
        await session2.DisposeAsync();
    }

    // ─── Блокер 2, тест 3: чужой ключ привязки — отказ ДО запуска ────────────────────────────

    [Fact]
    public async Task ChuzhoyKlyuchPrivyazki_OtkazDoZapuskaNulProcessov()
    {
        // Чат, закреплённый за ДРУГИМ движком (qwen-code), opencode-v2 не запускает:
        // смешения родных историй между движками нет; отказ — до процесса (ноль запусков).
        var info = MkChat("chat-resume-3", harnessKey: HarnessContract.QwenCode);
        var (session, server, launcher, messages, _) = await CreateAsync(info);

        var act = () => session.StartAsync();
        await act.Should().ThrowAsync<OpenCodeServerRefusedException>().WithMessage("*qwen-code*");

        launcher.StartCount.Should().Be(0, "отказ ДО запуска — ноль процессов");
        server.CreatedSessions.Should().Be(0);
        messages.Should().BeEmpty("отказ — лента чиста");
        await session.DisposeAsync();
    }

    // ─── Блокер 2, тест 4: привязка пуста → создание и запись ID (ветка без resume) ─────────

    [Fact]
    public async Task PustayaPrivyazka_SozdanieSPersvoyZapisyuIDVPrivyazku()
    {
        // Свежая привязка без родного ID (чат создан, ходов ещё не было): создание штатное
        // и ID уходит в привязку — без этого следующий рестарт не смог бы восстановить.
        var info = MkChat("chat-resume-4");
        var (session, server, _, messages, seam) = await CreateAsync(info);
        await session.StartAsync();

        var nativeId = OpenCodeControlTests.NativeId(server);
        seam.Calls.Single().NativeId.Should().Be(nativeId);
        info.HarnessBinding!.NativeSessionId.Should().Be(nativeId);
        var start = messages.OfType<SessionStartedMessage>().Single();
        start.IsResume.Should().BeFalse();
        start.ClaudeSessionId.Should().Be(nativeId);
        await session.DisposeAsync();
    }

    // ─── D16-H6W (блокер вердикта C-D15-H6W кандидат 1): ротация при ЖИВОЙ привязке —
    // хранилище нативной сессии переживает пересоздание адаптера, ход проходит, не 404 ────

    [Fact]
    public async Task RotaciyaPrivyazkoy_HranilisheNativeSozdaetNe404_HodProhodit()
    {
        // Ротация отпечатка (D15-H6W) пересоздаёт адаптер: хост гасит прежний (scope-каталог
        // удаляется — секреты запуска) и поднимает НОВЫЙ процесс (TurnProcessHost.
        // EnsureProcessCoreAsync:193-214 — эта же последовательность ниже). Блокер:
        // состояние нативных сессий (XDG_*) лежало ВНУТРИ пер-процессного ScopeDir и
        // удалялось вместе с ним — новый сервер чат-привязанную сессию не находил (404),
        // ход отказывал OpenCodeSessionGoneException, история терялась. Починка: хранилище
        // пер-ЧАТ (ccs-opencode-data/{owner}/{chat}) — переживает уборку scope-каталога.
        // Двойник движка хранит состояние на instance (его роль в проде — хранилище в
        // XDG_DATA_HOME: реальный engine читает его из ТОГО ЖЕ каталога, что проверяется
        // ниже по окружению процесса); привязка — реальная (BindingSeam = TryBindHarness-
        // семантика над живым Session).
        var info = MkChat("chat-rot-seam");
        var token = "tok-seam-1";
        var (session, server, launcher, _, seam) =
            await CreateAsync(info, harnessToolMode: HarnessToolModes.OpenCodeDirect,
                tokenFactory: () => token);
        await session.StartAsync();

        var nativeId = OpenCodeControlTests.NativeId(server);
        seam.Calls.Should().HaveCount(1, "родной ID первого запуска пишется в привязку");
        info.HarnessBinding!.NativeSessionId.Should().Be(nativeId);
        session.LaunchSnapshotStale.Should().BeFalse("без ротации отпечаток стабилен");

        // Хранилище нативных сессий: XDG-каталоги окружения — пер-чат. Контракт блокера
        // D16-H6W: состояние НЕ живёт внутри пер-процессного scope-каталога (scope удаляется
        // на каждом выходе — вместе с ним ушла бы история нативных сессий) и ОДИНАКОВО у
        // всех пересозданий адаптера. Раскладка имён свободна — важны оба свойства.
        var xdg1 = launcher.Specs.Single().Env!["XDG_DATA_HOME"];
        Directory.Exists(xdg1).Should().BeTrue("каталоги состояния созданы на старте");
        var scope1 = Directory
            .GetDirectories(Path.Combine(_tempBase, "ccs-opencode", "owner-1"))
            .Single(d => Path.GetFileName(d).StartsWith("chat-rot-seam-", StringComparison.Ordinal));
        Path.GetFullPath(xdg1).StartsWith(Path.GetFullPath(scope1), StringComparison.Ordinal)
            .Should().BeFalse("состояние нативных сессий не может жить внутри пер-процессного "
                + "scope-каталога (блокер D16-H6W: уборка scope уносила бы историю)");

        // Ротация между ходами: перевыпуск сервисного токена (JWT) или записи реестра.
        token = "tok-seam-2";
        session.LaunchSnapshotStale.Should().BeTrue("смена токена — снимок запуска устарел");

        // Пересоздание — семантика хоста (TurnProcessHost.EnsureProcessCoreAsync:193-214):
        // уборка устаревшего адаптера и новый адаптер с тем же чатом/контекстом
        // (токен-фабрика живая — берёт уже tok-seam-2).
        await session.DisposeAsync();
        Directory.Exists(scope1).Should().BeFalse("scope-каталог удалён — секреты запуска с диска");
        Directory.Exists(xdg1).Should().BeTrue("хранилище нативных сессий переживает ротацию");

        var (session2, _, launcher2, messages2, seam2) =
            await CreateAsync(info, server, harnessToolMode: HarnessToolModes.OpenCodeDirect,
                tokenFactory: () => token);
        await session2.StartAsync();

        // НЕ 404, а восстановление: тот же родной ID, ноль новых созданий, привязка цела.
        server.CreatedSessions.Should().Be(1, "resume не создаёт новую родную сессию");
        var start = messages2.OfType<SessionStartedMessage>().Single();
        start.IsResume.Should().BeTrue("после ротации — восстановление закреплённой сессии");
        start.ClaudeSessionId.Should().Be(nativeId, "история продолжается — та же нативная сессия");
        seam2.Calls.Should().BeEmpty("восстановление не переписывает привязку");

        // Новый процесс читает ТО ЖЕ хранилище (доказательство механики прода: XDG-каталог
        // не изменился — engine найдёт привязанную сессию) и получает НОВЫЕ заголовки.
        launcher2.Specs.Single().Env!["XDG_DATA_HOME"].Should().Be(xdg1,
            "новый серверный процесс получает тот же пер-чат каталог состояния");
        var scope2 = Directory
            .GetDirectories(Path.Combine(_tempBase, "ccs-opencode", "owner-1"))
            .Single(d => Path.GetFileName(d).StartsWith("chat-rot-seam-", StringComparison.Ordinal));
        var config2 = File.ReadAllText(Path.Combine(scope2, "config", "opencode.json"));
        config2.Should().Contain("tok-seam-2", "ротация доставляет НОВЫЕ заголовки MCP");
        config2.Should().NotContain("tok-seam-1", "старый токен в новом конфиге не остаётся");
        session2.LaunchSnapshotStale.Should().BeFalse("свежий снимок — повторной ротации нет");

        // Ход проходит: промпт доходит до движка НА ВОССТАНОВЛЕННОЙ сессии и доигрывается.
        var (turn, sid) = await OpenCodeControlTests.StartTurnAsync(session2, server, 1);
        sid.Should().Be(nativeId, "ход идёт в ту же нативную сессию — не в новую");
        server.RecordDurable(sid, OpenCodeContract.EvExecutionSucceeded, new { sessionID = sid });
        await turn.WaitAsync(TimeSpan.FromSeconds(10));
        await session2.DisposeAsync();
    }
}
