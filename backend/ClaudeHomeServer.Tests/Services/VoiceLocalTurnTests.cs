using Microsoft.Extensions.DependencyInjection;
using System.Reflection;
using System.Text.Json;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Sessions;
using ClaudeHomeServer.Services.Skills;
using ClaudeHomeServer.Services.Notes;
using ClaudeHomeServer.Services.Memory;
using ClaudeHomeServer.Services.Knowledge;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;

namespace ClaudeHomeServer.Tests.Services;

// Локальный голосовой ход (место chat-voice на «Локальная»): реплики разговора
// исполняются прямым HTTP-вызовом Ollama мимо claude CLI, ответ приходит
// синтетическими ServerMessage через общий конвейер OnMessageAsync.
// Фикстура повторяет SessionManagerTests (моки хаба/прокси, temp-каталог), но
// OllamaClient — настоящий, с перехватчиком HTTP: проверяем протокол ветки,
// а не сеть.
public class VoiceLocalTurnTests : IDisposable
{
    private readonly string _tempDir;
    // Тот же экземпляр UserStore, что передан SessionManager: добавление пользователя
    // идёт напрямую, без чтения поля фасада через рефлексию (поле _users снято).
    private readonly UserStore _userStore;
    private readonly ChatHistoryService _historyService;
    private readonly LocalActionOverridesStore _actionOverrides;
    private readonly AppSettingsService _appSettings;
    private readonly SessionManager _sut;
    private readonly TestSessionBroadcaster _broadcaster = new();
    private readonly FakeOllamaHttp _ollamaHttp = new();
    // Общий счётчик допуска движка (свой на тест) и слот прямого клиента под ним: голосовой ход
    // идёт через ту же обёртку, что и в бою
    private readonly LocalEngineBusyTracker _engineTracker = new();
    private const string EngineKey = "voice-test-engine";
    private const int EngineLimit = 8;
    // Резолвер слотов тиров + роутер, который его видит: для проверки VoiceModelFor
    // (слот места chat-voice разворачивается UserModelTierResolver.ModelFor).
    private readonly UserModelTierResolver _tierResolver;
    private readonly LocalActionRouter _routerWithTiers;

    private List<T> Sent<T>()
    {
        // Поток сообщений, по аналогии с прежним _sentMessages (фильтр по группе был,
        // чтобы не задваивать в снимке — TestSessionBroadcaster ведёт три канала
        // раздельно и не повторяет, поэтому снимаем со всех трёх каналов).
        var items = new List<ServerMessage>();
        items.AddRange(_broadcaster.Session.Select(t => t.Message));
        items.AddRange(_broadcaster.Owner.Select(t => t.Message));
        items.AddRange(_broadcaster.Project.Select(t => t.Message));
        return items.OfType<T>().ToList();
    }

    public VoiceLocalTurnTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "voice_tests_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempDir);

        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(_tempDir, "projects.json"),
                ["DefaultProjectsPath"] = Path.Combine(_tempDir, "homes"),
                ["ClaudeUserProfileDir"] = Path.Combine(_tempDir, "claude-profile"),
                // Локаль включена — иначе UsesLocal(chat-voice) всегда false
                ["Ollama:Model"] = "qwen-test",
                ["Ollama:BaseUrl"] = "http://localhost:11434",
                // Сторонний провайдер «other» — для теста блокера «голос на чужом
                // провайдере»: override применяем, только если его провайдер совпадает
                // с провайдером модели чата (резолв LlmProviderRegistry, тот же, что у
                // MigrateProviderAsync). Модели «chat-own-model»/«gpt-4o» в нём НЕТ —
                // они родной Claude, прежние тесты не задеты.
                ["LlmProviders:other:ApiKey"] = "sk-test",
                ["LlmProviders:other:AnthropicBaseUrl"] = "https://other.example.com",
                ["LlmProviders:other:Models:0:Id"] = "voice-other-provider",
                ["LlmProviders:other:Models:1:Id"] = "chat-other-provider",
                ["Delivery:AwaitProcessExitSeconds"] = "0",
            })
            .Build();

        var userStore = new UserStore(config, new ClaudeHomeServer.Tests.Helpers.FakeHostEnvironment(), NullLogger<UserStore>.Instance);
        _userStore = userStore;
        _appSettings = new AppSettingsService(config);
        var appSettings = _appSettings;
        var projectManager = new ProjectManager(config, userStore, appSettings);
        _historyService = new ChatHistoryService(config);

        var llmProviders = new LlmProviderRegistry(config);
        var subPool = new ClaudeSubscriptionPool(config);
        var adapters = new LlmSessionAdapterFactory(
            config, new AgentPromptSourceAdapter(new SkillsService()), new WorkspaceDatasetLookup(new WorkspaceKnowledgeStore(config)), llmProviders, subPool);
        var falCost = new FalCostService(new Mock<IHttpClientFactory>().Object, config);
        var usage = new UsageService(config);
        var jwt = new JwtService(config, userStore, NullLogger<JwtService>.Instance);
        var server = new Mock<Microsoft.AspNetCore.Hosting.Server.IServer>();
        server.Setup(s => s.Features).Returns(new Microsoft.AspNetCore.Http.Features.FeatureCollection());
        var wkStore = new WorkspaceKnowledgeStore(config);
        var knowledge = new KnowledgeService(new Mock<IHttpClientFactory>().Object,
            Microsoft.Extensions.Options.Options.Create(new DifyOptions()), wkStore);
        var flags = new FeatureFlagService(userStore);
        var notesSvc = new NotesService(projectManager, config, NullLogger<NotesService>.Instance);
        var notesKb = new NotesKnowledgeService(knowledge, notesSvc, userStore, config,
            NullLogger<NotesKnowledgeService>.Instance);
        var personas = new PersonaManager(config);
        var bindings = new PersonaBindingsService(personas, projectManager, wkStore,
            knowledge, new SkillsService(), userStore, config, NullLogger<PersonaBindingsService>.Instance, notes: notesSvc, notesKb: notesKb);
        var sandbox = new ClaudeHomeServer.Services.Execution.SandboxManager(config,
            NullLogger<ClaudeHomeServer.Services.Execution.SandboxManager>.Instance);
        _actionOverrides = new LocalActionOverridesStore(config);
        var assignments = new ModelAssignmentResolver(appSettings, _actionOverrides,
            new UserModelTierResolver(userStore, appSettings));

        // Настоящий OllamaClient с перехватчиком HTTP: ответы задаёт тест
        var ollama = new OllamaClient(_ollamaHttp, config, NullLogger<OllamaClient>.Instance);
        var router = new LocalActionRouter(ollama, _actionOverrides, config, NullLogger<LocalActionRouter>.Instance);
        _tierResolver = new UserModelTierResolver(userStore, appSettings);
        _routerWithTiers = new LocalActionRouter(ollama, _actionOverrides, config, NullLogger<LocalActionRouter>.Instance,
            userTiers: _tierResolver);

        _sut = SessionCoreTestHost.Build(_tempDir, s =>
        {
            s.AddSingleton<global::ClaudeHomeServer.Services.ProjectManager>(projectManager);
            s.AddSingleton<global::ClaudeHomeServer.Services.ChatHistoryService>(_historyService);
            s.AddSingleton<global::Microsoft.Extensions.Configuration.IConfiguration>(config);
            s.AddSingleton<global::ClaudeHomeServer.Services.Llm.ILlmSessionAdapterFactory>(adapters);
            s.AddSingleton<global::ClaudeHomeServer.Services.FalCostService>(falCost);
            s.AddSingleton<global::ClaudeHomeServer.Services.Llm.UsageService>(usage);
            s.AddSingleton<global::ClaudeHomeServer.Services.AppSettingsService>(appSettings);
            s.AddSingleton<global::ClaudeHomeServer.Services.UserStore>(userStore);
            s.AddSingleton<global::ClaudeHomeServer.Services.JwtService>(jwt);
            s.AddSingleton<global::Microsoft.AspNetCore.Hosting.Server.IServer>(server.Object);
            s.AddSingleton<global::ClaudeHomeServer.Services.Llm.LlmProviderRegistry>(llmProviders);
            s.AddSingleton<global::ClaudeHomeServer.Services.FeatureFlagService>(flags);
            s.AddSingleton<global::ClaudeHomeServer.Services.PersonaManager>(personas);
            s.AddSingleton<global::ClaudeHomeServer.Services.PersonaBindingsService>(bindings);
            s.AddSingleton<global::ClaudeHomeServer.Services.Llm.ClaudeSubscriptionPool>(subPool);
            s.AddSingleton<global::Microsoft.Extensions.Logging.ILogger<ClaudeHomeServer.Services.SessionManager>>(NullLogger<SessionManager>.Instance);
            s.AddSingleton<global::ClaudeHomeServer.Services.Execution.ILauncherFactory>(TestLauncherFactory.Instance);
            s.AddSingleton<global::ClaudeHomeServer.Services.Execution.SandboxManager>(sandbox);
            s.AddSingleton<global::ClaudeHomeServer.Services.Composition.ISessionBroadcaster>(_broadcaster);
            s.AddSingleton<global::ClaudeHomeServer.Services.Llm.LocalActionRouter>(router);
            s.AddSingleton<global::ClaudeHomeServer.Services.Llm.ILocalLlmClient>(new TrackedLocalLlmClient(ollama, _engineTracker, EngineKey, () => EngineLimit, NullLogger<TrackedLocalLlmClient>.Instance));
        }).Manager;
    }

    public void Dispose()
    {
        // История чата пишется из fire-and-forget обработчиков хода, а JsonFileStore.Save
        // делает это атомарно — через временный {path}.{guid}.tmp рядом. Голый
        // Directory.Delete(recursive) успевал наткнуться на этот tmp («используется другим
        // процессом») и ронял тест под параллельной нагрузкой полного прогона.
        TestFs.DeleteDirectoryResilient(_tempDir);
    }

    private async Task<Session> MakeVoiceChatAsync(bool local = true)
    {
        var user = _userStore.Add("voice-user", "password123", "user");
        var session = await _sut.CreateChatAsync(user.Id, ClaudeMode.AcceptEdits);
        _sut.SetVoiceMode(session.Id, true);
        if (local)
            _actionOverrides.Set(LocalActionCatalog.ChatVoice, LocalActionOverridesStore.LocalRoute);
        else
            _actionOverrides.Reset(LocalActionCatalog.ChatVoice);
        return session;
    }

    private object GetEntry(string sessionId)
    {
        var field = typeof(SessionManager).GetProperty("_sessions",
            BindingFlags.NonPublic | BindingFlags.Instance)!;
        var sessions = (System.Collections.IDictionary)field.GetValue(_sut)!;
        return sessions[sessionId]!;
    }

    // Ждём события в _sentMessages (RunLocalVoiceTurnAsync — fire-and-forget Task.Run)
    private async Task<List<T>> WaitForAsync<T>(Func<List<T>> take, TimeSpan timeout) where T : ServerMessage
    {
        var deadline = DateTime.UtcNow + timeout;
        while (DateTime.UtcNow < deadline)
        {
            var items = take();
            if (items.Count > 0) return items;
            await Task.Delay(20);
        }
        return take();
    }

    [Fact]
    public void Каталог_МестоChatVoice_НеагентноеИБезЛокалиПоУмолчанию()
    {
        var action = LocalActionCatalog.Find(LocalActionCatalog.ChatVoice);
        action.Should().NotBeNull("место должно быть в каталоге");
        action!.Agentic.Should().BeFalse("разговор не требует инструментов CLI — локаль пригодна");
        action.DefaultLocal.Should().BeFalse("включается осознанно, админом");
        action.Group.Should().Be("Чаты и персоны");
    }

    [Fact]
    public async Task ЛокальныйХод_ОтвечаетСинтетическимиСобытиямиИПишетИсторию()
    {
        var session = await MakeVoiceChatAsync();
        _ollamaHttp.NextResponse = """{"message":{"role":"assistant","content":"Привет, я на связи."},"prompt_eval_count":42,"eval_count":7}""";

        await _sut.SendMessageAsync(session.Id, "привет", []);

        (await WaitForAsync(() => Sent<SessionStartedMessage>(), TimeSpan.FromSeconds(5)))
            .Should().ContainSingle("локальный ход стартует как обычный");
        (await WaitForAsync(() => Sent<ResultMessage>(), TimeSpan.FromSeconds(5)))
            .Should().ContainSingle().Which.Subtype.Should().Be("success");
        // text_delta потоком + exited закрывает ход: склейка кусков = ответ модели
        var deltas = await WaitForAsync(() => Sent<TextDeltaMessage>(), TimeSpan.FromSeconds(5));
        string.Concat(deltas.Select(d => d.Text)).Should().Be("Привет, я на связи.");
        (await WaitForAsync(() => Sent<ExitedMessage>(), TimeSpan.FromSeconds(5)))
            .Should().ContainSingle("exited закрывает ход и возвращает статус Active");

        // Запрос к Ollama: system + одна реплика (текущая, из аккумулятора)
        _ollamaHttp.LastBody.Should().NotBeNull();
        var doc = JsonDocument.Parse(_ollamaHttp.LastBody!);
        var roles = doc.RootElement.GetProperty("messages").EnumerateArray()
            .Select(m => m.GetProperty("role").GetString()).ToList();
        // Текущая реплика уже в аккумуляторе (RecordAcceptedUserMessageAsync в начале приёма) —
        // отдельно в messages не добавляется, дубля нет
        roles.Should().Equal("system", "user");
        doc.RootElement.GetProperty("model").GetString().Should().Be("qwen-test");

        // История пишется под id чата (ClaudeSessionId ещё нет)
        _sut.GetById(session.Id)!.ClaudeSessionId.Should().BeNull("локальная ветка его не ставит");
        var history = await _historyService.LoadAsync(session.Id);
        history.OfType<StoredTextMessage>().Should().ContainSingle(t => t.Text == "Привет, я на связи.",
            "ответ разговора попадает в общую ленту");
    }

    [Fact]
    public async Task ЛокальныйХод_ВАрхивномЧате_ВозвращаетЕгоИзАрхива()
    {
        // Локальный ход идёт мимо адаптера, а тот — единственный, кто ставит отметку
        // активности у CLI-ветки. Без явной записи в SendDirectAsync архивный голосовой
        // чат остался бы в архиве: смену статуса гейтит ApplyStatusAsync
        var session = await MakeVoiceChatAsync();
        session.UpdatedAt = DateTime.UtcNow.AddMinutes(-5);
        _sut.SetArchived(session.Id, archived: true, by: "user");
        session.IsArchived.Should().BeTrue();
        _ollamaHttp.NextResponse = """{"message":{"role":"assistant","content":"Слушаю."},"prompt_eval_count":5,"eval_count":2}""";

        await _sut.SendMessageAsync(session.Id, "привет", []);
        await WaitForAsync(() => Sent<ExitedMessage>(), TimeSpan.FromSeconds(5));

        session.IsArchived.Should().BeFalse("сообщение в чат — активность, она снимает архив сама");
    }

    [Fact]
    public async Task ЛокальныйХод_ИдётПотокомИОтдаётКускиПоПредложениям()
    {
        // Ради озвучки: первый кусок ответа должен уходить в ленту ДО конца генерации,
        // а границей куска служит предложение (фронт режет речь по ним же)
        var session = await MakeVoiceChatAsync();
        _ollamaHttp.NextResponse = """{"message":{"role":"assistant","content":"Первое. Второе."},"prompt_eval_count":9,"eval_count":4}""";
        _ollamaHttp.NextChunks = ["Первое", ".", " Второе", "."];

        await _sut.SendMessageAsync(session.Id, "привет", []);
        await WaitForAsync(() => Sent<ExitedMessage>(), TimeSpan.FromSeconds(5));

        _ollamaHttp.LastBody.Should().Contain("\"stream\":true", "разговорный ход ходит потоком");
        var deltas = Sent<TextDeltaMessage>();
        deltas.Should().HaveCount(2, "куски копятся до конца предложения, а не шлются по токену");
        deltas[0].Text.Should().Be("Первое.");
        deltas[1].Text.Should().Be(" Второе.");
        string.Concat(deltas.Select(d => d.Text)).Should().Be("Первое. Второе.");

        // Токены из финального чанка done:true — учёт расхода не теряется на потоке
        Sent<ResultMessage>().Should().ContainSingle()
            .Which.Usage!.InputTokens.Should().Be(9);
    }

    [Fact]
    public async Task ЛокальныйХод_ХвостБезТочки_ДоезжаетПоследнимКуском()
    {
        // Модель кончила ответ без терминальной пунктуации — накопленный хвост обязан
        // уйти в ленту, иначе фраза потерялась бы вместе с озвучкой
        var session = await MakeVoiceChatAsync();
        _ollamaHttp.NextResponse = """{"message":{"role":"assistant","content":"ага"},"prompt_eval_count":3,"eval_count":1}""";
        _ollamaHttp.NextChunks = ["а", "га"];

        await _sut.SendMessageAsync(session.Id, "привет", []);
        await WaitForAsync(() => Sent<ExitedMessage>(), TimeSpan.FromSeconds(5));

        string.Concat(Sent<TextDeltaMessage>().Select(d => d.Text)).Should().Be("ага");
        var history = await _historyService.LoadAsync(session.Id);
        history.OfType<StoredTextMessage>().Should().ContainSingle(t => t.Text == "ага");
    }

    [Fact]
    public async Task Гейт_МаршрутНеЛокальный_РазговорИдётЧерезКли()
    {
        // Гейт — чистая логика, проверяем прямо (без реального SendMessage: CLI-ветка
        // подняла бы настоящий процесс claude в temp-папке теста)
        var session = await MakeVoiceChatAsync(local: false);
        var entry = GetEntry(session.Id);
        var gate = typeof(SessionManager).GetMethod("ShouldRunLocalVoice",
            BindingFlags.NonPublic | BindingFlags.Instance)!;

        gate.Invoke(_sut, [entry, /*auto*/ false, /*systemDirective*/ false, new List<string>()])!
            .Should().Be(false, "маршрут места не local — разговор идёт через CLI");

        // …а при назначении «Локальная» тот же чат гейт проходит
        _actionOverrides.Set(LocalActionCatalog.ChatVoice, LocalActionOverridesStore.LocalRoute);
        gate.Invoke(_sut, [entry, false, false, new List<string>()])!
            .Should().Be(true, "маршрут local + VoiceMode + ход человека");
    }

    [Theory]
    [InlineData(true, false, 0, "auto-ход (доклад автоматизации)")]
    [InlineData(false, true, 0, "системная директива цикла")]
    [InlineData(false, false, 1, "вложение к реплике")]
    public async Task Гейт_ЧуждыеУсловия_ЛокальныйХодОтключен(bool auto, bool systemDirective, int attached, string because)
    {
        var session = await MakeVoiceChatAsync();
        var entry = GetEntry(session.Id);
        var gate = typeof(SessionManager).GetMethod("ShouldRunLocalVoice",
            BindingFlags.NonPublic | BindingFlags.Instance)!;

        var paths = new List<string>(Enumerable.Repeat("file.txt", attached));
        gate.Invoke(_sut, [entry, auto, systemDirective, paths])!
            .Should().Be(false, because);
    }

    [Fact]
    public async Task Гейт_ЦиклДоцотово_ЛокальныйХодОтключен()
    {
        var session = await MakeVoiceChatAsync();
        var entry = GetEntry(session.Id);
        var gate = typeof(SessionManager).GetMethod("ShouldRunLocalVoice",
            BindingFlags.NonPublic | BindingFlags.Instance)!;

        // Цикл «до готово» активен — локаль не воспроизведёт протокол маркера
        await _sut.SetWorkLoopAsync(session.Id, true);
        gate.Invoke(_sut, [entry, false, false, new List<string>()])!
            .Should().Be(false, "при живом цикле «до готово» ход идёт через CLI");

        await _sut.SetWorkLoopAsync(session.Id, false);
        gate.Invoke(_sut, [entry, false, false, new List<string>()])!
            .Should().Be(true, "цикл снят — разговор снова на локали");
    }

    // Стиль digest — полный агентный ответ с маркером <voice> в конце. Локальная болталка
    // (LocalCompanionSection) не умеет ни инструменты, ни маркер: пропусти её гейт — и
    // фронт озвучит фолбэком всю реплику Ollama целиком, молча нарушив контракт стиля
    [Fact]
    public async Task Гейт_СтильDigest_ЛокальныйХодОтключен()
    {
        var session = await MakeVoiceChatAsync();
        var entry = GetEntry(session.Id);
        var gate = typeof(SessionManager).GetMethod("ShouldRunLocalVoice",
            BindingFlags.NonPublic | BindingFlags.Instance)!;

        _sut.SetVoiceMode(session.Id, null, ClaudeHomeServer.Models.VoiceStyles.Digest);
        gate.Invoke(_sut, [entry, false, false, new List<string>()])!
            .Should().Be(false, "digest — это ход CLI с инструментами, локаль его не воспроизведёт");

        _sut.SetVoiceMode(session.Id, null, ClaudeHomeServer.Models.VoiceStyles.Talk);
        gate.Invoke(_sut, [entry, false, false, new List<string>()])!
            .Should().Be(true, "разговор снова на локали");
    }

    [Fact]
    public async Task Стоп_ОтменяетЛокальныйХодИЗакрываетЕгоЧерезExited()
    {
        var session = await MakeVoiceChatAsync();
        // Ответ не приходит, пока тест не отпустит гейт, — ход висит в HTTP-вызове
        _ollamaHttp.Hold = true;

        await _sut.SendMessageAsync(session.Id, "привет", []);
        var entry = GetEntry(session.Id);
        // Ждём, пока ветка выставит LocalVoiceCts (ход реально пошёл)
        var deadline = DateTime.UtcNow + TimeSpan.FromSeconds(5);
        while (DateTime.UtcNow < deadline
               && entry.GetType().GetField("LocalVoiceCts")!.GetValue(entry) is null)
            await Task.Delay(20);

        _sut.Interrupt(session.Id);
        _ollamaHttp.Release(); // отпускаем висящий HTTP — отмена уже стрельнула по CTS

        // exited закрывает ход: статус возвращается в Active (не Error, не зависший Working)
        (await WaitForAsync(() => Sent<ExitedMessage>(), TimeSpan.FromSeconds(5)))
            .Should().ContainSingle("отменённый ход закрывается exited-ом самой ветки");
        _sut.GetById(session.Id)!.Status.Should().Be(SessionStatus.Active,
            "после «Стоп» локальный ход возвращает чат в рабочее состояние");
    }

    [Fact]
    public async Task ИсторияЛокальныхХодов_ПодхватываетсяПослеУсловногоРестарта()
    {
        // Локальный ход без ClaudeSessionId пишет историю в data/sessions/{id чата};
        // EnsureProcessCoreAsync при null-транскрипте теперь читает её оттуда — лента
        // разговора не теряется при оживлении аккумулятора (рестарт сервера)
        var session = await MakeVoiceChatAsync();
        _ollamaHttp.NextResponse = """{"message":{"role":"assistant","content":"Реплика на локали."},"prompt_eval_count":10,"eval_count":5}""";
        await _sut.SendMessageAsync(session.Id, "привет", []);
        await WaitForAsync(() => Sent<ResultMessage>(), TimeSpan.FromSeconds(5));
        await Task.Delay(200);

        var history = await _historyService.LoadAsync(session.Id);
        history.OfType<StoredTextMessage>().Should().ContainSingle(t => t.Text == "Реплика на локали.",
            "локальный ход пишет историю по id чата (транскрипта CLI ещё нет)");

        // «Рестарт»: аккумулятор сброшен, ClaudeSessionId всё ещё null — оживление
        // читает историю по тому же ключу
        var entry = GetEntry(session.Id);
        entry.GetType().GetField("Accumulator")!.SetValue(entry, null);
        var ensure = typeof(SessionManager).GetMethod("EnsureAccumulatorAsync",
            BindingFlags.NonPublic | BindingFlags.Instance)!;
        await (Task)ensure.Invoke(_sut, [entry])!;
        entry.GetType().GetField("Accumulator")!.GetValue(entry).Should().NotBeNull();
        var revived = (TurnAccumulator)entry.GetType().GetField("Accumulator")!.GetValue(entry)!;
        revived.GetAll().OfType<StoredTextMessage>()
            .Should().ContainSingle(t => t.Text == "Реплика на локали.",
                "лента разговора переживает рестарт сервера");
    }

    [Fact]
    public async Task ВозвратНаКли_ПослеЛокальныхРеплик_ДописываетКонтекстРазговора()
    {
        var session = await MakeVoiceChatAsync();
        _ollamaHttp.NextResponse = """{"message":{"role":"assistant","content":"Говорю с локали."},"prompt_eval_count":10,"eval_count":5}""";
        await _sut.SendMessageAsync(session.Id, "привет", []);
        await WaitForAsync(() => Sent<ResultMessage>(), TimeSpan.FromSeconds(5));
        await Task.Delay(200); // finally ветки: LocalTurnsSinceCli++

        // Снимаем local-маршрут: следующий ход пойдёт через CLI, и его текст должен
        // получить префикс-сводку разговора
        _actionOverrides.Reset(LocalActionCatalog.ChatVoice);
        var entry = GetEntry(session.Id);
        entry.GetType().GetField("LocalTurnsSinceCli")!.GetValue(entry)
            .Should().Be(1, "локальный ход посчитан");

        var method = typeof(SessionManager).GetMethod("BuildCliTurnText",
            BindingFlags.NonPublic | BindingFlags.Instance)!;
        var result = (string)method.Invoke(_sut, [entry, "теперь по делу", false, false, null])!;
        result.Should().Contain("[Контекст: до этого пользователь разговаривал голосом",
            "CLI не знает реплик разговора — им нужна сводка");
        result.Should().Contain("Говорю с локали.", "в сводке хвост истории разговора");
        result.Should().Contain("теперь по делу", "исходный текст хода сохранён");
        // Счётчик сброшен — вторая сводка не дублируется
        entry.GetType().GetField("LocalTurnsSinceCli")!.GetValue(entry)
            .Should().Be(0, "сводка одноразовая");
    }

    [Fact]
    public async Task ПустойОтвет_ЧестнаяОшибка_БезФолбэка()
    {
        var session = await MakeVoiceChatAsync();
        var messageCountBefore = _sut.GetById(session.Id)!.MessageCount;
        _ollamaHttp.NextResponse = """{"message":{"role":"assistant","content":""}}""";

        await _sut.SendMessageAsync(session.Id, "привет", []);

        var errors = await WaitForAsync(() => Sent<ErrorMessage>(), TimeSpan.FromSeconds(5));
        errors.Should().ContainSingle("пустой ответ — видимое сообщение об ошибке");
        // не Busy ⇒ отказ движка, а не «занят» (обратная половина инварианта «занят ⇔ Busy»)
        errors.Single().Text.Should().Contain("Локальная модель не ответила")
            .And.NotContain("занят");
        (await WaitForAsync(() => Sent<ExitedMessage>(), TimeSpan.FromSeconds(5)))
            .Should().ContainSingle("ход закрыт");
        // Фолбэка на CLI нет: адаптер чата (создан при CreateChatAsync, процесса под ним
        // нет — старт ленивый) не получил сообщение, MessageCount не растёт
        await Task.Delay(300);
        _sut.GetById(session.Id)!.MessageCount.Should().Be(messageCountBefore,
            "реплика без ответа не уходит в CLI повторно");
    }

    [Fact]
    public async Task ЗанятыйДвижок_СообщениеПроЗанятость_НеПроОтказДвижка()
    {
        // мутация c3: вернуть в SessionManager единый текст «Локальная модель не ответила» — тест краснеет
        var session = await MakeVoiceChatAsync();
        var slots = Enumerable.Range(0, EngineLimit)
            .Select(_ => _engineTracker.TryEnter(EngineKey, EngineLimit, raiseBusy: false)).ToList();
        try
        {
            slots.Should().AllSatisfy(sl => sl.Should().NotBeNull());

            await _sut.SendMessageAsync(session.Id, "привет", []);

            var errors = await WaitForAsync(() => Sent<ErrorMessage>(), TimeSpan.FromSeconds(5));
            var error = errors.Should().ContainSingle().Subject;
            error.Text.Should().Contain("занят").And.NotContain("не ответила");
            _ollamaHttp.RequestCount.Should().Be(0, "в движок запрос не уходил");
        }
        finally
        {
            foreach (var sl in slots) sl?.Dispose();
        }
    }

    // === Голосовой ход на НЕ-локальном выборе места chat-voice (слот/конкретная модель) ===
    // Локальная ветка (UsesLocal) — выше. Здесь: админ выбрал слот или конкретную модель,
    // и голосовой ход (не-локальный, через CLI) обязан идти на ней, а не на модели чата.

    [Fact]
    public void VoiceModelFor_Слот_РазворачиваетсяЧерезModelFor()
    {
        // Слот strong в AppSettings → VoiceModelFor(tier:strong) = его модель
        _appSettings.Save(new AppSettings { ModelTierStrong = "global-opus" });
        _actionOverrides.Set(LocalActionCatalog.ChatVoice, LocalActionOverridesStore.TierRoute(ModelTier.Strong));
        _routerWithTiers.VoiceModelFor(LocalActionCatalog.ChatVoice, ownerId: null)
            .Should().Be("global-opus", "слот места разворачивается UserModelTierResolver.ModelFor");
    }

    [Fact]
    public void VoiceModelFor_КонкретнаяМодель_ВозвращаетсяКакЕсть()
    {
        _actionOverrides.Set(LocalActionCatalog.ChatVoice, "gpt-4o");
        _routerWithTiers.VoiceModelFor(LocalActionCatalog.ChatVoice, ownerId: null)
            .Should().Be("gpt-4o", "конкретная модель провайдера — как есть");
    }

    [Theory]
    [InlineData(LocalActionOverridesStore.LocalRoute)]
    [InlineData(LocalActionOverridesStore.ClaudeRoute)]
    [InlineData(LocalActionOverridesStore.DefaultRoute)]
    public void VoiceModelFor_ЛокальнаяИПоУмолчанию_МодельЧата(string route)
    {
        // «Локальная» — свой быстрый HTTP-путь (не CLI), «по умолчанию» — модель чата:
        // в обоих случаях override null (не подменяем модель чата)
        _actionOverrides.Set(LocalActionCatalog.ChatVoice, route);
        _routerWithTiers.VoiceModelFor(LocalActionCatalog.ChatVoice, ownerId: null)
            .Should().BeNull($"{route} — голосовой ход идёт на модели чата");
    }

    [Fact]
    public void VoiceModelFor_БезВыбораАдмина_МодельЧата()
    {
        _actionOverrides.Reset(LocalActionCatalog.ChatVoice);
        _routerWithTiers.VoiceModelFor(LocalActionCatalog.ChatVoice, ownerId: null)
            .Should().BeNull("без явного выбора — модель чата, как раньше");
    }

    // Интеграция: не-локальный голосовой ход передаёт выбранную модель в ход (turnModelOverride),
    // а не модель чата. Проверяем через перехватывающий адаптер на месте entry.Process.
    [Fact]
    public async Task ГолосовойХод_КонкретнаяМодель_ПередаётсяВХод()
    {
        var session = await MakeVoiceChatAsync(local: false);
        _actionOverrides.Set(LocalActionCatalog.ChatVoice, "gpt-4o");
        // Модель чата — другая: override обязан её перебить
        session.Model = "chat-own-model";

        var entry = GetEntry(session.Id);
        var fake = new CapturingVoiceAdapter(session);
        entry.GetType().GetField("Process")!.SetValue(entry, fake);

        await _sut.SendMessageAsync(session.Id, "привет", []);

        fake.SendCount.Should().Be(1, "голосовой ход пошёл в CLI-адаптер");
        fake.LastTurnModelOverride.Should().Be("gpt-4o",
            "выбранная модель места chat-voice сильнее модели чата");
    }

    [Fact]
    public async Task ГолосовойХод_БезВыбора_МодельЧатаНеПодменяется()
    {
        var session = await MakeVoiceChatAsync(local: false);
        // Без выбора админа (Reset) — override null, модель чата не подменяется
        _actionOverrides.Reset(LocalActionCatalog.ChatVoice);
        session.Model = "chat-own-model";

        var entry = GetEntry(session.Id);
        var fake = new CapturingVoiceAdapter(session);
        entry.GetType().GetField("Process")!.SetValue(entry, fake);

        await _sut.SendMessageAsync(session.Id, "привет", []);

        fake.LastTurnModelOverride.Should().BeNull("без выбора — штатный резолв модели чата");
    }

    // Неголосовой ход override не получает, даже если для chat-voice задана модель:
    // место chat-voice к обычному чату не относится.
    [Fact]
    public async Task НеголосовойХод_МодельМестаVoice_НеПодменяетМодельЧата()
    {
        var session = await MakeVoiceChatAsync(local: false);
        _sut.SetVoiceMode(session.Id, false); // выключить голосовой режим
        _actionOverrides.Set(LocalActionCatalog.ChatVoice, "gpt-4o");
        session.Model = "chat-own-model";

        var entry = GetEntry(session.Id);
        var fake = new CapturingVoiceAdapter(session);
        entry.GetType().GetField("Process")!.SetValue(entry, fake);

        await _sut.SendMessageAsync(session.Id, "привет", []);

        fake.LastTurnModelOverride.Should().BeNull("обычный ход не знает о месте chat-voice");
    }

    // Блокер: override на модели ДРУГОГО провайдера ломает транскрипт — CLI стартует в
    // чужом профиле (CLAUDE_CONFIG_DIR) с --resume на транскрипт, которого там нет.
    // Guard: override применяем, только если провайдер модели override совпадает с
    // провайдером модели чата (резолв LlmProviderRegistry, тот же, что у MigrateProviderAsync).
    [Fact]
    public async Task ГолосовойХод_ЧужойПровайдер_OverrideNull()
    {
        var session = await MakeVoiceChatAsync(local: false);
        // Модель места — в стороннем провайдере «other»; модель чата — родной Claude
        _actionOverrides.Set(LocalActionCatalog.ChatVoice, "voice-other-provider");
        session.Model = "chat-own-model";

        var entry = GetEntry(session.Id);
        var fake = new CapturingVoiceAdapter(session);
        entry.GetType().GetField("Process")!.SetValue(entry, fake);

        await _sut.SendMessageAsync(session.Id, "привет", []);

        fake.LastTurnModelOverride.Should().BeNull(
            "модель места другого провайдера → override null: ход на модели чата, транскрипт не мигрируем");
    }

    [Fact]
    public async Task ГолосовойХод_ТотЖеПровайдер_OverrideПрименяется()
    {
        var session = await MakeVoiceChatAsync(local: false);
        // Модель места и модель чата — в ОДНОМ провайдере «other» → override применяется
        _actionOverrides.Set(LocalActionCatalog.ChatVoice, "voice-other-provider");
        session.Model = "chat-other-provider";

        var entry = GetEntry(session.Id);
        var fake = new CapturingVoiceAdapter(session);
        entry.GetType().GetField("Process")!.SetValue(entry, fake);

        await _sut.SendMessageAsync(session.Id, "привет", []);

        fake.LastTurnModelOverride.Should().Be("voice-other-provider",
            "тот же провайдер → override применяется, ход на модели места");
    }

    // Хвост R-R1B1 (пункт 4): сокращённый характер голосового хода наследует контракт
    // специальности записи реестра через тот же Effective, что и рабочий промпт.
    [Fact]
    public void ХарактерПерсоны_НаследуетКонтрактЗаписиРеестра()
    {
        var preset = new PersonaContract
        {
            Character = "Ты — пилотный ревьюер корректности.",
            Tone = "Кратко и предметно.",
        };
        var persona = new Persona
        {
            Name = "Пилот",
            Specialty = PersonaSpecialty.None,
            SpecialtyKey = "localCorrectnessReviewer",
        };

        var block = LocalVoiceTurn.PersonaVoiceCharacter(persona, preset);

        block.Should().NotBeNull()
            .And.Contain("Ты — пилотный ревьюер корректности.")
            .And.Contain("Тон: Кратко и предметно.");

        // Непустой слот персоны побеждает запись целиком
        persona.Contract = new PersonaContract { Character = "Свой характер." };
        LocalVoiceTurn.PersonaVoiceCharacter(persona, preset)
            .Should().Contain("Свой характер.")
            .And.NotContain("пилотный ревьюер корректности");

        // Ни записи, ни контракта — добавлять нечего
        LocalVoiceTurn.PersonaVoiceCharacter(new Persona { Name = "Без контракта" }, null)
            .Should().BeNull();
    }

    // Перехватывающий адаптер: фиксирует turnModelOverride последнего вызова SendMessageAsync.
    private sealed class CapturingVoiceAdapter : ILlmSessionAdapter
    {
        public Session Info { get; }
        public LlmCapabilities Capabilities => LlmCapabilitiesCatalog.Claude;
        public int CurrentTurnAgentDepth => 0;
        public bool CurrentTurnSuppressTasksExecute => false;
        public bool HasLiveTurn => false;
        public bool HasQueuedTurn => false;
        public bool OrchestrationActive => false;
        public bool HasPendingBg => false;
        public bool HasTrackedBg => false;
        public bool HasTrackedCommandBg => false;
        public bool IsContinuationInFlight => false;
        public long SubmittedTurnSeq => 0;
        public int SendCount { get; private set; }
        public string? LastTurnModelOverride { get; private set; }

        public CapturingVoiceAdapter(Session info) { Info = info; }
        public Task StartAsync() => Task.CompletedTask;
        public Task SendMessageAsync(string text, IReadOnlyList<string>? attachedPaths = null,
            int agentDepth = 0, bool suppressTasksExecute = false, string? turnModelOverride = null)
        {
            SendCount++;
            LastTurnModelOverride = turnModelOverride;
            return Task.CompletedTask;
        }
        public Task CompactAsync() => Task.CompletedTask;
        public void RespondPermission(string requestId, string behavior) { }
        public void AnswerQuestion(string toolUseId, string updatedInputJson) { }
        public void RespondPlan(string requestId, bool approve, string? feedback) { }
        public bool TrySetPermissionModeLive(ClaudeMode mode) => false;
        public bool TrySetModelLive(string model) => false;
        public void Interrupt() { }
        public ValueTask DisposeAsync() => ValueTask.CompletedTask;
    }

    private void ClearSent()
    {
        // Каналы TestSessionBroadcaster не очищаются: тесты, использующие ClearSent,
        // ожидают «старые сообщения не мешают» — обнуляем снимок через создание нового
        // broadcaster-а невозможно (sut связан с исходным), поэтому очистка no-op, и
        // вызовы после ClearSent опираются на OfType<T>() того же периода.
        _broadcaster.Clear();
        _broadcaster.Clear();
        _broadcaster.Clear();
    }

    [Fact]
    public async Task Очередь_ПослеЛокальногоResult_ДоставляетСледующееСообщение()
    {
        // Реплика, отправленная во время локального хода, встаёт в «честную очередь»;
        // result локального хода должен её доставить (drain в OnMessageAsync)
        var session = await MakeVoiceChatAsync();
        _ollamaHttp.Hold = true; // первый ход висит в HTTP

        await _sut.SendMessageAsync(session.Id, "первый вопрос", []);
        var entry = GetEntry(session.Id);
        var deadline = DateTime.UtcNow + TimeSpan.FromSeconds(5);
        while (DateTime.UtcNow < deadline
               && entry.GetType().GetField("LocalVoiceCts")!.GetValue(entry) is null)
            await Task.Delay(20);

        // Вторая реплика в обход очереди клиента — прямо в серверную (занятый чат)
        await _sut.SendMessageAsync(session.Id, "второй вопрос", []);
        _sut.GetPending(session.Id).Count.Should().BeGreaterThan(0,
            "реплика при живом ходе встаёт в серверную очередь");

        _ollamaHttp.NextResponse = """{"message":{"role":"assistant","content":"Ответ."},"prompt_eval_count":5,"eval_count":2}""";
        _ollamaHttp.Release();

        // Первый ход завершается — очередь должна разгрузиться: второй вопрос доходит
        // до Ollama (второй HTTP-вызов с текстом «второй вопрос»)
        deadline = DateTime.UtcNow + TimeSpan.FromSeconds(5);
        while (DateTime.UtcNow < deadline && _ollamaHttp.RequestCount < 2)
            await Task.Delay(20);
        _ollamaHttp.RequestCount.Should().BeGreaterThanOrEqualTo(2,
            "доставка очереди после result локального хода запускает следующий ход");
        await WaitForAsync(() => Sent<ExitedMessage>(), TimeSpan.FromSeconds(5));
    }

    // Перехватчик HTTP Ollama: отвечает заготовленным телом, запоминает тело запроса.
    // Hold — держит ответ, пока тест не отпустит (проверка «Стоп» на висящем ходе).
    //
    // Разговорный ход ходит потоком (stream:true) — тогда фейк отдаёт NDJSON: строка на
    // кусок плюс финальная done:true со счётчиками токенов. Заготовка задаётся привычным
    // цельным JSON (NextResponse), а разбивку на куски — NextChunks: так тесты, которым
    // важен только результат, разбирать протокол не обязаны.
    private sealed class FakeOllamaHttp : IHttpClientFactory
    {
        public string? NextResponse { get; set; }
        // Куски потока (текст). null — весь ответ придёт одной строкой NDJSON
        public string[]? NextChunks { get; set; }
        public string? LastBody { get; private set; }
        public int RequestCount { get; private set; }
        public bool Hold { get; set; }
        private readonly TaskCompletionSource _holdGate = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public HttpClient CreateClient(string name)
        {
            var handler = new StubHandler(this);
            return new HttpClient(handler) { BaseAddress = new Uri("http://localhost:11434") };
        }

        public void Release() => _holdGate.TrySetResult();

        // Цельный ответ Ollama → NDJSON-поток
        private static string ToNdjson(string whole, string[]? chunks)
        {
            using var doc = JsonDocument.Parse(whole);
            var root = doc.RootElement;
            var content = root.TryGetProperty("message", out var m) && m.TryGetProperty("content", out var c)
                ? c.GetString() ?? "" : "";
            var pieces = chunks ?? (content.Length > 0 ? [content] : System.Array.Empty<string>());

            var lines = pieces
                .Select(p => JsonSerializer.Serialize(new { message = new { role = "assistant", content = p }, done = false }))
                .ToList();
            var final = new Dictionary<string, object> { ["done"] = true };
            if (root.TryGetProperty("prompt_eval_count", out var pe)) final["prompt_eval_count"] = pe.GetInt32();
            if (root.TryGetProperty("eval_count", out var ec)) final["eval_count"] = ec.GetInt32();
            lines.Add(JsonSerializer.Serialize(final));
            return string.Join("\n", lines) + "\n";
        }

        private sealed class StubHandler(FakeOllamaHttp owner) : HttpMessageHandler
        {
            protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request,
                CancellationToken cancellationToken)
            {
                owner.RequestCount++;
                owner.LastBody = request.Content is null
                    ? null
                    : await request.Content.ReadAsStringAsync(cancellationToken);
                if (owner.Hold)
                    await owner._holdGate.Task.WaitAsync(cancellationToken);
                var body = owner.NextResponse ?? """{"message":{"role":"assistant","content":""}}""";
                if (owner.LastBody?.Contains("\"stream\":true") == true)
                    body = ToNdjson(body, owner.NextChunks);
                return new HttpResponseMessage(System.Net.HttpStatusCode.OK)
                {
                    Content = new StringContent(body),
                };
            }
        }
    }
}
