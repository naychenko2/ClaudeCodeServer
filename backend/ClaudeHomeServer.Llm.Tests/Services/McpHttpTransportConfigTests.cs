using System.Reflection;
using System.Text.Json.Nodes;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Claude;
using ClaudeHomeServer.Services.Mcp.Http;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

/// <summary>
/// Как виджеты объявляются ходу после переезда на MCP-over-HTTP (ADR-012): узел конфига,
/// адрес, заголовки и отпечаток транспорта в сигнатуре запуска. Конфиг строим настоящим
/// BuildTurnMcpConfig — текстовая проверка исходника тут ничего не доказала бы: ошибка в
/// узле видна только тем, что инструмент МОЛЧА исчезает у модели.
///
/// Сторожа стабильности состава (McpToolsetStabilityTests) это не заменяет и не трогает:
/// там инвариант «состав не зависит от хода», здесь — форма объявления сервера.
/// </summary>
// Часть тестов перехватывает Console.SetError (процесс-глобален) — класс идёт в коллекции
// процесс-глобального состояния (см. TestCollections.cs).
[Collection(TestCollections.ProcessGlobalState)]
public class McpHttpTransportConfigTests : IDisposable
{
    private readonly string _root = Path.Combine(Path.GetTempPath(),
        "ccs-mcp-http-config-" + Guid.NewGuid().ToString("N")[..8]);
    private readonly List<string> _configs = [];

    public McpHttpTransportConfigTests() => Directory.CreateDirectory(_root);

    public void Dispose()
    {
        foreach (var path in _configs)
            try { File.Delete(path); } catch { /* уборка best-effort */ }
        try { Directory.Delete(_root, recursive: true); } catch { /* уборка best-effort */ }
    }

    // Настоящий BuildTurnMcpConfig сессии: путь temp-конфига + строка сигнатуры серверов.
    // httpEnabled — живой провайдер рубильника (null — рубильник включён, как в тестах без
    // SessionManager).
    private (JsonObject Servers, string ServerKeys) BuildConfig(WidgetsMcpContext? widgets = null,
        MemoryMcpContext? memory = null, PersonaAgentsContext? personaAgents = null,
        TasksMcpContext? tasks = null, NotesMcpContext? notes = null, PersonasMcpContext? personas = null,
        WorkspaceMcpContext? workspace = null, NotificationsMcpContext? notifications = null,
        CodeGraphMcpContext? codeGraph = null, DifyMcpContext? dify = null,
        string? difyDatasetId = null, string? mcpConfigPath = null, Func<bool>? httpEnabled = null,
        WatchMcpContext? watch = null, string? privateToUserId = null, bool hands = false,
        bool featureCoordinator = false)
    {
        var context = new LlmSessionContext(
            RootPath: _root,
            OnMessage: _ => Task.CompletedTask,
            RawSystemPrompt: null, BuiltInSystemPrompt: ClaudeHomeServer.Services.ProjectManager.BuiltInSystemPrompt,
            PermissionRules: null,
            TasksMcp: tasks,
            NotesMcp: notes,
            WidgetsMcp: widgets,
            MemoryMcp: memory,
            PersonasMcp: personas,
            WorkspaceMcp: workspace,
            NotificationsMcp: notifications,
            CodeGraphMcp: codeGraph,
            DifyMcp: dify,
            PersonaAgentsProvider: personaAgents is null ? null : () => personaAgents,
            HttpMcpEnabledProvider: httpEnabled,
            WatchMcp: watch,
            FeatureCoordinator: featureCoordinator);
        var session = new ClaudeSession(new Session { PrivateToUserId = privateToUserId }, context, mcpConfigPath);
        return BuildFor(session, difyDatasetId, personaAgents, hands);
    }

    // Вызов приватного BuildTurnMcpConfig готовой сессии + разбор temp-конфига: сессию можно
    // звать повторно — так тесты проверяют ЖИВЫЕ решения (рубильник, фабрика токена), а не
    // снятые при создании адаптера слепки
    // hands — решение HandsActiveNow этого хода: с руками в конфиге нет ни одного stdio-узла
    // и ставится маркер «hands» (путь device-hands, ADR-016 §7)
    private (JsonObject Servers, string ServerKeys) BuildFor(ClaudeSession session,
        string? difyDatasetId = null, PersonaAgentsContext? personaAgents = null, bool hands = false)
    {
        var method = typeof(ClaudeSession).GetMethod("BuildTurnMcpConfig",
            BindingFlags.NonPublic | BindingFlags.Instance)!;
        var result = method.Invoke(session, [difyDatasetId, personaAgents, hands])!;
        var type = result.GetType();
        // У ValueTuple элементы — ПОЛЯ, а не свойства
        var path = (string?)type.GetField("Item1")!.GetValue(result);
        var keys = (string)type.GetField("Item2")!.GetValue(result)!;

        // Пустой путь возможен только в stdio-ветке и только вне дерева репозитория
        // (index.js сервера не найден) — это тоже валидный исход: главное, что ход не
        // поехал по негодному http-адресу
        if (string.IsNullOrEmpty(path)) return ([], keys);
        _configs.Add(path);
        var doc = JsonNode.Parse(File.ReadAllText(path))!;
        return ((JsonObject)doc["mcpServers"]!, keys);
    }

    [Fact]
    public void ГодныйАдрес_ВиджетыОбъявленыHttpЭндпоинтомСТокеномВладельца()
    {
        var (servers, keys) = BuildConfig(
            new WidgetsMcpContext("http://localhost:5000", () => "tok-A", UseHttp: true));

        var widgets = servers["widgets"]!.AsObject();
        widgets["type"]!.GetValue<string>().Should().Be("http");
        widgets["url"]!.GetValue<string>().Should().Be("http://localhost:5000/mcp/widgets");
        widgets.ContainsKey("command").Should().BeFalse("процесс node ради виджетов не поднимается");
        // alwaysLoad у http остаётся: без него первый вызов в ходе падает «No such tool
        // available», а в режиме deferred-tools сервер и вовсе прячет инструменты
        widgets["alwaysLoad"]!.GetValue<bool>().Should().BeTrue();

        var headers = widgets["headers"]!.AsObject();
        headers["Authorization"]!.GetValue<string>().Should().Be("Bearer tok-A",
            "сервисный JWT владельца уезжает обычным заголовком — эндпоинт проверяет его сам");
        // При http заголовки шлёт CLI, а не наш код: что не положено статикой в конфиг,
        // до бэкенда не доедет. На этом заголовке держатся [DenyOnDelegatedTurn] и журнал
        // GET /api/mcp/calls — в фазе 2 его потеря вернула бы платный цикл делегирования.
        headers.ContainsKey("X-Caller-Session-Id").Should().BeTrue();
    }

    /// <summary>
    /// Не-http адрес (документированное лечение HTTPS-деплоя через McpTasksApiUrl) — сервер
    /// объявляется по-старому, через node. Именно fail-closed: молча остаться без инструмента
    /// нельзя, а по https CLI до локального Kestrel не доедет.
    /// </summary>
    [Fact]
    public void АдресНеHttp_FailClosed_ВиджетыЕдутПрежнимStdioСервером()
    {
        var (servers, keys) = BuildConfig(
            new WidgetsMcpContext("https://naychenko.me", () => "tok-A", UseHttp: false));

        if (servers["widgets"] is { } node)
        {
            var widgets = node.AsObject();
            widgets.ContainsKey("type").Should().BeFalse("http-узла быть не должно");
            widgets["command"]!.GetValue<string>().Should().Be("node",
                "инструмент обязан остаться у модели: тихая потеря недопустима");
            widgets["args"]![0]!.GetValue<string>().Should().EndWith("index.js");
            keys.Should().Contain("widgets:t:stdio");
        }
        else
        {
            // Сборка вне дерева репозитория: index.js stdio-сервера не найден. Тогда
            // сервера в конфиге нет вовсе — и это всё равно НЕ выход по http.
            keys.Should().NotContain("widgets", "негодный адрес не смеет протащить http-узел");
        }
    }

    /// <summary>
    /// Транспорт входит в сигнатуру запуска: переключение рубильника обязано пробить живой
    /// процесс доживания. Иначе рубильник отката «применится когда-нибудь потом» — то есть
    /// не будет работать ровно тогда, когда он понадобится.
    /// </summary>
    [Fact]
    public void ТранспортВходитВСигнатуруЗапуска()
    {
        var (_, httpKeys) = BuildConfig(
            new WidgetsMcpContext("http://localhost:5000", () => "tok-A", UseHttp: true));
        var (_, otherKeys) = BuildConfig(
            new WidgetsMcpContext("http://localhost:5000", () => "tok-A", UseHttp: false));

        httpKeys.Should().Contain("widgets:t:http");
        // Вне дерева репозитория вторая сигнатура вырождается в пустую — она всё равно другая,
        // то есть переключение рубильника обязано убить живой процесс доживания
        otherKeys.Should().NotBe(httpKeys, "смена транспорта меняет сигнатуру прогона");
    }

    /// <summary>
    /// Сервер сторожей чатов: при наличии контекста ход объявляет http-узел watch
    /// с сессией-вызывателем в хвосте URL и токеном владельца.
    /// </summary>
    [Fact]
    public void СторожаЧатов_ОбъявленыHttpУзломССессиейВХвосте()
    {
        var session = new Session { Id = "sess-watch-1" };
        var context = new LlmSessionContext(
            RootPath: _root,
            OnMessage: _ => Task.CompletedTask,
            RawSystemPrompt: null, BuiltInSystemPrompt: ClaudeHomeServer.Services.ProjectManager.BuiltInSystemPrompt, PermissionRules: null,
            TasksMcp: null,
            WatchMcp: new WatchMcpContext("http://localhost:5000", () => "tok-W", UseHttp: true));
        var adapter = new ClaudeSession(session, context);
        var (servers, keys) = BuildFor(adapter);

        var watch = servers["watch"]!.AsObject();
        watch["type"]!.GetValue<string>().Should().Be("http");
        watch["url"]!.GetValue<string>().Should()
            .Be($"http://localhost:5000/mcp/watch/{session.Id}", "хвост — сессия-вызыватель");
        watch["alwaysLoad"]!.GetValue<bool>().Should().BeTrue();
        watch.ContainsKey("command").Should().BeFalse("у watch нет stdio-ветки — узла command быть не может");

        var headers = watch["headers"]!.AsObject();
        headers["Authorization"]!.GetValue<string>().Should().Be("Bearer tok-W");
        headers.ContainsKey("X-Caller-Session-Id").Should().BeTrue();
        keys.Should().Contain("watch:t:http");
    }

    /// <summary>
    /// Сервер архитектуры (arch_*): http-узел с сессией-вызывателем в хвосте URL; без
    /// контекста или при снятом рубильнике узла нет вовсе — stdio-ветки у него нет.
    /// </summary>
    [Fact]
    public void Архитектура_HttpУзелССессиейВХвосте_БезКонтекстаИРубильникаУзлаНет()
    {
        var session = new Session { Id = "sess-arch-1" };
        var architecture = new ArchitectureMcpContext("http://localhost:5000", () => "tok-R", UseHttp: true);
        var httpOn = true;
        var adapter = new ClaudeSession(session, new LlmSessionContext(
            RootPath: _root,
            OnMessage: _ => Task.CompletedTask,
            RawSystemPrompt: null, BuiltInSystemPrompt: ClaudeHomeServer.Services.ProjectManager.BuiltInSystemPrompt,
            PermissionRules: null,
            TasksMcp: null,
            HttpMcpEnabledProvider: () => httpOn,
            ArchitectureMcp: architecture));

        var (servers, keys) = BuildFor(adapter);
        var node = servers["architecture"]!.AsObject();
        node["type"]!.GetValue<string>().Should().Be("http");
        node["url"]!.GetValue<string>().Should().Be($"http://localhost:5000/mcp/architecture/{session.Id}");
        node["alwaysLoad"]!.GetValue<bool>().Should().BeTrue();
        node["headers"]!["Authorization"]!.GetValue<string>().Should().Be("Bearer tok-R");
        node["headers"]!.AsObject().ContainsKey("X-Caller-Session-Id").Should().BeTrue();
        keys.Should().Contain("architecture:t:http");

        httpOn = false;
        var (offServers, offKeys) = BuildFor(adapter);
        offServers.ContainsKey("architecture").Should().BeFalse("рубильник снят — stdio-подмены нет");
        offKeys.Should().NotContain("architecture:");

        var (noServers, _) = BuildConfig();
        noServers.ContainsKey("architecture").Should().BeFalse("контекста нет — сервер ходу не объявляется");
    }

    /// <summary>
    /// Контекста нет (чат без владельца) — узла нет. Рубильник Mcp:HttpTransport снят при
    /// живом контексте — узла тоже нет, и stdio-замену НЕ подставляем: ветки отката у watch
    /// нет (node-сервера не существовало).
    /// </summary>
    [Fact]
    public void СторожаЧатов_БезКонтекстаилиРубильникаУзлаНетИStdioПодстановкиНет()
    {
        var (servers, keys) = BuildConfig();
        servers.ContainsKey("watch").Should().BeFalse("контекста нет — тулсет ходу не объявляется");
        keys.Should().NotContain("watch:t:http");

        var (offServers, offKeys) = BuildConfig(
            watch: new WatchMcpContext("http://localhost:5000", () => "tok-W", UseHttp: true),
            httpEnabled: () => false);
        offServers.ContainsKey("watch").Should().BeFalse(
            "рубильник снят — узла нет вовсе, stdio-подмены watch не подставляет");
        offKeys.Should().NotContain("watch:t:http");

        // Негодная схема адреса (https): контекст есть, узла нет вовсе — без stdio-подмены
        var (noServers, noKeys) = BuildConfig(
            watch: new WatchMcpContext("https://naychenko.me", () => "tok-W", UseHttp: false));
        noServers.ContainsKey("watch").Should().BeFalse("stdio-ветки у watch нет: негодный адрес = без инструмента");
        noKeys.Should().NotContain("watch:");
    }

    /// <summary>
    /// Техдолг ADR-012 §1: рубильник Mcp:HttpTransport — ЖИВОЙ. Раньше транспорт вмораживался
    /// в контекст при создании адаптера, и откат не доезжал до уже поднятых чатов до рестарта
    /// бэкенда. Теперь значение спрашивается на каждую сборку конфига: одна и та же сессия
    /// (адаптер не пересоздаётся) обязана сменить http-узел на stdio вслед за рубильником.
    /// Схема адреса в UseHttp контекста при этом не меняется — это проверяет именно рубильник.
    /// </summary>
    [Fact]
    public void РубильникОтключаетсяБезПересозданияАдаптера()
    {
        var httpOn = true;
        var context = new LlmSessionContext(
            RootPath: _root,
            OnMessage: _ => Task.CompletedTask,
            RawSystemPrompt: null, BuiltInSystemPrompt: ClaudeHomeServer.Services.ProjectManager.BuiltInSystemPrompt,
            PermissionRules: null,
            TasksMcp: null,
            WidgetsMcp: new WidgetsMcpContext("http://localhost:5000", () => "tok", UseHttp: true),
            HttpMcpEnabledProvider: () => httpOn);
        var session = new ClaudeSession(new Session(), context);

        var (httpServers, httpKeys) = BuildFor(session);
        httpServers["widgets"]!["type"]!.GetValue<string>().Should().Be("http",
            "годный http-адрес при включённом рубильнике едет http-узлом");
        httpKeys.Should().Contain("widgets:t:http");

        httpOn = false;
        var (stdioServers, stdioKeys) = BuildFor(session);
        if (stdioServers["widgets"] is { } node)
        {
            var widgets = node.AsObject();
            widgets.ContainsKey("type").Should().BeFalse("рубильник снял http-узел");
            widgets["command"]!.GetValue<string>().Should().Be("node",
                "инструмент обязан остаться у модели — откат не теряет его");
            stdioKeys.Should().Contain("widgets:t:stdio");
        }
        else
        {
            // Вне дерева репозитория index.js stdio-сервера не найден — но http-узла точно нет
            stdioKeys.Should().NotContain("widgets:t:http");
        }
        stdioKeys.Should().NotBe(httpKeys, "смена транспорта обязана пробить сигнатуру доживания");
    }

    [Theory]
    // Годный адрес: обычный loopback Kestrel и мост песочницы
    [InlineData("http://localhost:5000", true, true)]
    [InlineData("http://host.docker.internal:5000", true, true)]
    [InlineData("http://192.168.7.65", true, true)]
    // https — молчаливая смерть инструмента (ERR_TLS_CERT_ALTNAME_INVALID): fail-closed
    [InlineData("https://naychenko.me", true, false)]
    // Рубильник отката сильнее годного адреса
    [InlineData("http://localhost:5000", false, false)]
    // Мусор в McpTasksApiUrl — тоже не повод ехать по http
    [InlineData("не-адрес", true, false)]
    [InlineData("", true, false)]
    // Пробелы по краям и query/fragment: Uri молча прощает их при разборе, а адрес эндпоинта
    // строится из сырой строки — гейт обязан срезать такие адресы на stdio (находка ревью)
    [InlineData(" http://localhost:5000", true, false)]
    [InlineData("http://localhost:5000 ", true, false)]
    [InlineData("http://localhost:5000?x=1", true, false)]
    [InlineData("http://localhost:5000#frag", true, false)]
    public void ГейтТранспорта_РешаетСхемаАдресаИРубильник(string url, bool enabled, bool expected) =>
        McpHttpTransport.Usable(url, enabled).Should().Be(expected);

    [Fact]
    public void АдресЭндпоинта_КлеитсяБезДвойногоСлеша() =>
        McpHttpTransport.EndpointFor("http://localhost:5000/", "widgets")
            .Should().Be("http://localhost:5000/mcp/widgets");

    /// <summary>
    /// Эндпоинт строится из РАЗОБРАННОГО адреса, а не конкатенацией сырой строки: гейт судит
    /// по нормализованному Uri, и конфиг хода обязан с ним соглашаться (query не прилипает
    /// к маршруту хвостом «?x=1/mcp/widgets»).
    /// </summary>
    [Fact]
    public void АдресЭндпоинта_СтроитсяИзРазобранногоАдреса() =>
        McpHttpTransport.EndpointFor("http://localhost:5000?x=1", "widgets")
            .Should().Be("http://localhost:5000/mcp/widgets");

    // --- memory и pmem_* (фаза 2, волна 1): HTTP-ветка и откат ---

    /// <summary>
    /// Память на годном http-адресе: узел без command (процесса node нет), персона и проект
    /// чата — хвостом URL, токен — из ФАБРИКИ (вызывается на каждый ход, а не захватывается
    /// строкой при создании адаптера — урок фазы 1 про молчаливые 401 у старых чатов).
    /// </summary>
    [Fact]
    public void Memory_ГодныйАдрес_HttpЭндпоинтСТокеномИХвостом()
    {
        var issued = new[] { "tok-first", "tok-second" };
        var index = 0;
        var (servers, keys) = BuildConfig(memory: new MemoryMcpContext(
            "http://localhost:5000", () => issued[Math.Min(index++, 1)], "persona-1", "proj-1",
            DossierToolsEnabled: true, UseHttp: true));

        var memory = servers["memory"]!.AsObject();
        memory["type"]!.GetValue<string>().Should().Be("http");
        memory["url"]!.GetValue<string>()
            .Should().Be("http://localhost:5000/mcp/memory/persona-1/proj-1",
                "персона и проект едут в ПУТИ — конфиг хода наш, тело контролирует модель");
        memory.ContainsKey("command").Should().BeFalse("процесса node ради памяти быть не должно");
        memory["alwaysLoad"]!.GetValue<bool>().Should().BeTrue("модель зовёт память первым действием");
        var headers = memory["headers"]!.AsObject();
        headers["Authorization"]!.GetValue<string>().Should().Be("Bearer tok-first");
        headers.ContainsKey("X-Caller-Session-Id").Should().BeTrue();
        keys.Should().Contain("memory:d1:t:http", "dossier-флаг и транспорт — в сигнатуре запуска");
    }

    /// <summary>Фабрика токена живая: повторная сборка конфига берёт свежий токен.</summary>
    [Fact]
    public void Memory_ТокенФабрикой_АНеЗахваченСтрокой()
    {
        var issued = 0;
        string Factory() => $"tok-{++issued}";
        BuildConfig(memory: new MemoryMcpContext("http://localhost:5000", Factory, "p", null, UseHttp: true));
        BuildConfig(memory: new MemoryMcpContext("http://localhost:5000", Factory, "p", null, UseHttp: true));

        issued.Should().Be(2, "каждая сборка конфига хода зовёт фабрику — иначе старый чат умирает на 401");
    }

    /// <summary>
    /// Откат (не-http адрес, рубильник): memory объявляется прежним stdio-сервером с env —
    /// инструмент у модели остаётся, mcp/memory-server/index.js для того и заморожен.
    /// </summary>
    [Fact]
    public void Memory_Откат_StdioСерверомСEnv()
    {
        var (servers, keys) = BuildConfig(memory: new MemoryMcpContext(
            "https://naychenko.me", () => "tok", "persona-1", "proj-1", UseHttp: false));

        if (servers["memory"] is { } node)
        {
            var memory = node.AsObject();
            memory.ContainsKey("type").Should().BeFalse();
            memory["command"]!.GetValue<string>().Should().Be("node");
            memory["args"]![0]!.GetValue<string>().Should().EndWith("index.js");
            var env = memory["env"]!.AsObject();
            env["MEMORY_PERSONA_ID"]!.GetValue<string>().Should().Be("persona-1");
            env["MEMORY_PROJECT_ID"]!.GetValue<string>().Should().Be("proj-1");
            env["MEMORY_API_TOKEN"]!.GetValue<string>().Should().Be("tok");
            keys.Should().Contain("memory:d0:t:stdio");
        }
        else
        {
            // Сборка вне дерева репозитория: index.js не найден — но http-узла точно нет
            keys.Should().NotContain("memory:t:http");
        }
    }

    /// <summary>Кладёт заглушку index.js рядом с exe, чтобы stdio-ветка памяти реально собиралась (иначе тесты отката вакуумны).</summary>
    private static IDisposable FakeMemoryServer()
    {
        var dir = Path.Combine(AppContext.BaseDirectory, "mcp", "memory-server");
        var file = Path.Combine(dir, "index.js");
        var existed = File.Exists(file);
        Directory.CreateDirectory(dir);
        if (!existed) File.WriteAllText(file, "// заглушка для теста");
        return new FakeServerScope(existed ? null : file);
    }

    private sealed class FakeServerScope(string? file) : IDisposable
    {
        public void Dispose() { if (file is not null) File.Delete(file); }
    }

    /// <summary>
    /// Приватный чат + откатный stdio: замороженный node-сервер не знает гейта приватности и
    /// пишет в общую team-memory, поэтому memory-сервер приватному чату не объявляется вовсе.
    /// </summary>
    [Fact]
    public void Memory_ПриватныйЧат_Откат_СерверНеОбъявляется()
    {
        using var _ = FakeMemoryServer();
        var (servers, keys) = BuildConfig(memory: new MemoryMcpContext(
            "https://naychenko.me", () => "tok", "persona-1", "proj-1", UseHttp: false),
            privateToUserId: "author-1");

        servers.ContainsKey("memory").Should().BeFalse("stdio-память пишет в общую полку мимо гейта приватности");
        keys.Should().NotContain("memory:");
    }

    /// <summary>Контроль: общий чат на откате объявляет stdio-память как раньше (иначе тест выше вакуумен).</summary>
    [Fact]
    public void Memory_ОбщийЧат_Откат_КакРаньше()
    {
        using var _ = FakeMemoryServer();
        var (servers, keys) = BuildConfig(memory: new MemoryMcpContext(
            "https://naychenko.me", () => "tok", "persona-1", "proj-1", UseHttp: false));

        servers.ContainsKey("memory").Should().BeTrue();
        keys.Should().Contain("memory:d0:t:stdio");
    }

    /// <summary>Приватный чат на http: гейт приватности в тулсете, конфиг как раньше.</summary>
    [Fact]
    public void Memory_ПриватныйЧат_Http_КакРаньше()
    {
        var (servers, keys) = BuildConfig(memory: new MemoryMcpContext(
            "http://localhost:5000", () => "tok", "persona-1", "proj-1", UseHttp: true),
            privateToUserId: "author-1");

        servers["memory"]!["type"]!.GetValue<string>().Should().Be("http");
        keys.Should().Contain("memory:d0:t:http");
    }

    /// <summary>
    /// ПРИЁМКА-ЗАМЕР в терминах конфига хода: сессия с N консультантами + персона чата на
    /// http-транспорте — ни одного stdio-узла памяти (command: node). При stdio каждый
    /// консультант и сам сервер поднимали по процессу (N+1); здесь — ноль, «−N−1».
    /// </summary>
    [Fact]
    public void Pmem_КонсультантыНаХttp_НиОдногоПроцессаNode()
    {
        var consultants = new PersonaAgentsContext([],
        [
            new ConsultantMemoryServer("pmem_alex", "http://localhost:5000", () => "tok", "p-alex", "proj-1", UseHttp: true),
            new ConsultantMemoryServer("pmem_kira", "http://localhost:5000", () => "tok", "p-kira", "proj-1", UseHttp: true),
        ], ["alex", "kira"], []);
        var (servers, keys) = BuildConfig(
            memory: new MemoryMcpContext("http://localhost:5000", () => "tok", "p-chat", "proj-1", UseHttp: true),
            personaAgents: consultants);

        servers["pmem_alex"]!.AsObject()["url"]!.GetValue<string>()
            .Should().Be("http://localhost:5000/mcp/memory/p-alex/proj-1",
                "каждый pmem — свой URL с персоной консультанта, ключ прежний (frontmatter агента)");
        servers["pmem_kira"]!.AsObject()["url"]!.GetValue<string>()
            .Should().Be("http://localhost:5000/mcp/memory/p-kira/proj-1");
        // Замер «−N−1»: ни у одного узла памяти нет запуска процесса
        foreach (var key in new[] { "memory", "pmem_alex", "pmem_kira" })
        {
            var node = servers[key]!.AsObject();
            node.ContainsKey("command").Should().BeFalse(
                $"узел {key} обязан быть http — процессов node больше нет");
        }
        // alwaysLoad: у сервера чата стоит (модель зовёт память первым действием), у pmem —
        // нет и на stdio: с ним главная сессия видела бы инструменты чужой памяти
        servers["memory"]!.AsObject()["alwaysLoad"]!.GetValue<bool>().Should().BeTrue();
        servers["pmem_alex"]!.AsObject().ContainsKey("alwaysLoad").Should().BeFalse();
        servers["pmem_kira"]!.AsObject().ContainsKey("alwaysLoad").Should().BeFalse();
        keys.Should().Contain("pmem_alex:t:http").And.Contain("pmem_kira:t:http");
    }

    /// <summary>Смешанный откат: любой stdio-pmem получает node-файл и env, http-сосед — нет.</summary>
    [Fact]
    public void Pmem_ОткатПоодиночке_StdioСерверомСEnv()
    {
        var consultants = new PersonaAgentsContext([],
        [
            new ConsultantMemoryServer("pmem_http", "http://localhost:5000", () => "tok", "p-1", null, UseHttp: true),
            new ConsultantMemoryServer("pmem_stdio", "http://localhost:5000", () => "tok", "p-2", null, UseHttp: false),
        ], ["http", "stdio"], []);
        var (servers, keys) = BuildConfig(personaAgents: consultants);

        servers["pmem_http"]!.AsObject().ContainsKey("command").Should().BeFalse();
        if (servers["pmem_stdio"] is { } stdio)
        {
            stdio["command"]!.GetValue<string>().Should().Be("node");
            stdio["env"]!.AsObject()["MEMORY_PERSONA_ID"]!.GetValue<string>().Should().Be("p-2");
            keys.Should().Contain("pmem_stdio:t:stdio");
        }
        keys.Should().Contain("pmem_http:t:http");
    }

    // --- tasks/notes/personas (фаза 2, волна 2): HTTP-ветка и откат ---

    /// <summary>
    /// Три сервера на годном http-адресе: узлы без command, сессия-вызыватель — хвостом URL
    /// (по ней тулсет резолвит проект/персону/привязки), токен — из ФАБРИКИ на каждую сборку
    /// (дополнение волны 2: у tasks/notes/personas до этого был захваченный строкой JWT —
    /// у долгоживущего чата он истекал бы, как у widgets до 1.1).
    /// </summary>
    [Fact]
    public void Волна2_ГодныйАдрес_ТриСервераНаНttpСХвостомСессии()
    {
        var (servers, keys) = BuildConfig(
            tasks: new TasksMcpContext("http://localhost:5000", () => "tok-t", "proj-1", UseHttp: true),
            notes: new NotesMcpContext("http://localhost:5000", () => "tok-n", "proj-1", UseHttp: true),
            personas: new PersonasMcpContext("http://localhost:5000", () => "tok-p", "proj-1", UseHttp: true));

        foreach (var key in new[] { "tasks", "notes", "personas" })
        {
            var node = servers[key]!.AsObject();
            node["type"]!.GetValue<string>().Should().Be("http");
            // Хвост — id сессии BuildTurnMcpConfig (Info.Id), он не пуст и это не имя сервера
            node["url"]!.GetValue<string>().Should()
                .Match($"http://localhost:5000/mcp/{key}/*",
                    "сессия-вызыватель едет в ПУТИ — по ней тулсет резолвит контекст чата")
                .And.NotBe($"http://localhost:5000/mcp/{key}/",
                    "хвост обязан быть непустым id сессии");
            node.ContainsKey("command").Should().BeFalse($"процессов node ради {key} больше нет");
            node["alwaysLoad"]!.GetValue<bool>().Should().BeTrue();
            var headers = node["headers"]!.AsObject();
            headers["Authorization"]!.GetValue<string>().Should().Match("Bearer tok-*");
            headers.ContainsKey("X-Caller-Session-Id").Should().BeTrue();
            // Транспорт — в сигнатуре запуска; у notes/personas перед ним идёт отпечаток
            // состава (модули, скоупы), поэтому сверяем сегмент ключа целиком
            keys.Should().MatchRegex($"{key}:[^,]*t:http", "транспорт — в сигнатуре запуска");
        }
    }

    /// <summary>Фабрика токена живая у всех трёх: повторная сборка конфига зовёт фабрику.</summary>
    [Fact]
    public void Волна2_ТокенФабрикой_АНеЗахваченСтрокой()
    {
        var issued = 0;
        string Factory() => $"tok-{++issued}";
        var tasks = new TasksMcpContext("http://localhost:5000", Factory, null, UseHttp: true);
        var notes = new NotesMcpContext("http://localhost:5000", Factory, null, UseHttp: true);
        var personas = new PersonasMcpContext("http://localhost:5000", Factory, null, UseHttp: true);
        BuildConfig(tasks: tasks, notes: notes, personas: personas);
        BuildConfig(tasks: tasks, notes: notes, personas: personas);

        issued.Should().Be(6, "каждая сборка зовёт все три фабрики — старый чат не умирает на 401");
    }

    /// <summary>
    /// Откат (рубильник Mcp:HttpTransport, не-http адрес): все три объявляются прежними
    /// stdio-серверами с env (включая аварийные рубильники TASKS_EXECUTE/PERSONAS_WRITE —
    /// в stdio-ветке они остались для прямых запусков), инструмент у модели остаётся.
    /// </summary>
    [Fact]
    public void Волна2_Откат_ТриСервераНаStdioСEnv()
    {
        var (servers, keys) = BuildConfig(
            tasks: new TasksMcpContext("https://naychenko.me", () => "tok", "proj-1", UseHttp: false),
            notes: new NotesMcpContext("https://naychenko.me", () => "tok", "proj-1", UseHttp: false),
            personas: new PersonasMcpContext("https://naychenko.me", () => "tok", "proj-1", UseHttp: false));

        if (servers["tasks"] is { } tasksNode)
        {
            var env = tasksNode["env"]!.AsObject();
            env["TASKS_PROJECT_ID"]!.GetValue<string>().Should().Be("proj-1");
            env["TASKS_API_TOKEN"]!.GetValue<string>().Should().Be("tok");
            env["TASKS_EXECUTE"]!.GetValue<string>().Should().Be("1");
            keys.Should().Contain("tasks:t:stdio");
        }
        else keys.Should().NotContain("tasks:t:http");

        if (servers["notes"] is { } notesNode)
        {
            var env = notesNode["env"]!.AsObject();
            env["NOTES_PROJECT_ID"]!.GetValue<string>().Should().Be("proj-1");
            env["NOTES_API_TOKEN"]!.GetValue<string>().Should().Be("tok");
            keys.Should().Contain("notes:t:stdio");
        }
        else keys.Should().NotContain("notes:t:http");

        if (servers["personas"] is { } personasNode)
        {
            var env = personasNode["env"]!.AsObject();
            env["PERSONAS_PROJECT_ID"]!.GetValue<string>().Should().Be("proj-1");
            env["PERSONAS_API_TOKEN"]!.GetValue<string>().Should().Be("tok");
            env["PERSONAS_WRITE"]!.GetValue<string>().Should().Be("1");
            keys.Should().Contain("personas:t:stdio");
        }
        else keys.Should().NotContain("personas:t:http");
    }

    /// <summary>Кладёт заглушку personas-server/index.js рядом с exe, чтобы stdio-ветка персон реально собиралась.</summary>
    private static IDisposable FakePersonasServer()
    {
        var dir = Path.Combine(AppContext.BaseDirectory, "mcp", "personas-server");
        var file = Path.Combine(dir, "index.js");
        var existed = File.Exists(file);
        Directory.CreateDirectory(dir);
        if (!existed) File.WriteAllText(file, "// заглушка для теста");
        return new FakeServerScope(existed ? null : file);
    }

    /// <summary>Кладёт заглушку notes-server/index.js рядом с exe, чтобы stdio-ветка notes реально собиралась.</summary>
    private static IDisposable FakeNotesServer()
    {
        var dir = Path.Combine(AppContext.BaseDirectory, "mcp", "notes-server");
        var file = Path.Combine(dir, "index.js");
        var existed = File.Exists(file);
        Directory.CreateDirectory(dir);
        if (!existed) File.WriteAllText(file, "// заглушка для теста");
        return new FakeServerScope(existed ? null : file);
    }

    /// <summary>
    /// Приватный чат + откатный stdio: замороженный node-сервер персон ходит в REST persona_ask
    /// без гейта приватной сессии, поэтому приватному чату он не объявляется (как memory).
    /// </summary>
    [Fact]
    public void Personas_ПриватныйЧат_Откат_СерверНеОбъявляется()
    {
        using var _ = FakePersonasServer();
        var (servers, keys) = BuildConfig(
            personas: new PersonasMcpContext("https://naychenko.me", () => "tok", "proj-1", UseHttp: false),
            privateToUserId: "author-1");

        servers.ContainsKey("personas").Should().BeFalse("stdio-персоны ходят в REST мимо гейта приватности");
        keys.Should().NotContain("personas:");
    }

    /// <summary>Контроль: общий чат на откате объявляет stdio-персон как раньше (иначе тест выше вакуумен).</summary>
    [Fact]
    public void Personas_ОбщийЧат_Откат_КакРаньше()
    {
        using var _ = FakePersonasServer();
        var (servers, keys) = BuildConfig(
            personas: new PersonasMcpContext("https://naychenko.me", () => "tok", "proj-1", UseHttp: false));

        servers.ContainsKey("personas").Should().BeTrue();
        keys.Should().Contain("personas:").And.Contain(":t:stdio");
    }

    /// <summary>
    /// Ф4-доработка (R-Ф4, П6): замороженный stdio-сервер notes ходит в REST (NotesController →
    /// NotesService) без признака чата-координатора фичи — гейт живёт только в HTTP-тулсете.
    /// На откате (UseHttp=false) координатору фичи notes НЕ объявляется вовсе — симметрично
    /// privateStdioMemoryBlocked: вызов notes_create без source из чата-координатора невозможен,
    /// сервера в конфиге нет — файл в notes/ проекта не создаётся.
    /// </summary>
    [Fact]
    public void Notes_КоординаторФичи_Откат_СерверНеОбъявляется()
    {
        using var _ = FakeNotesServer();
        var (servers, keys) = BuildConfig(
            notes: new NotesMcpContext("https://naychenko.me", () => "tok", "proj-1", UseHttp: false),
            featureCoordinator: true);

        servers.ContainsKey("notes").Should().BeFalse(
            "stdio-сервер notes ходит в REST мимо гейта координатора: на откате он не объявляется");
        keys.Should().NotContain("notes", "сервера в конфиге нет — отпечатка состава тоже нет");
    }

    /// <summary>
    /// Контроль: обычный чат на откате объявляет stdio-notes как раньше (иначе тест выше вакуумен);
    /// http-ветка (UseHttp=true) гейт координатора держит в тулсете — сервер объявляется всегда.
    /// </summary>
    [Fact]
    public void Notes_ОбычныйЧат_Откат_СерверОбъявляетсяStdio()
    {
        using var _ = FakeNotesServer();
        var (servers, keys) = BuildConfig(
            notes: new NotesMcpContext("https://naychenko.me", () => "tok", "proj-1", UseHttp: false),
            featureCoordinator: false);

        servers["notes"]!.AsObject()["command"]!.GetValue<string>().Should().Be("node",
            "инструмент обязан остаться у модели: тихая потеря недопустима");
        // Отпечаток состава notes: a<annotations>:t:<транспорт> (модуль по умолчанию включён)
        keys.Should().Contain("notes:a1:t:stdio");
    }

    /// <summary>
    /// Волна 3 (wsp/notifications/codegraph): три сервера объявляются http-эндпоинтом с
    /// хвостом-сессией, без единого процесса node, а транспорт входит в сигнатуру запуска.
    /// </summary>
    [Fact]
    public void Волна3_ГодныйАдрес_ТриСервераНаНttpСХвостомСессии()
    {
        var (servers, keys) = BuildConfig(
            workspace: new WorkspaceMcpContext("http://localhost:5000", () => "tok-w", "proj-1",
                ["projects", "files", "knowledge", "search"], UseHttp: true),
            notifications: new NotificationsMcpContext("http://localhost:5000", () => "tok-n",
                "persona-1", UseHttp: true),
            codeGraph: new CodeGraphMcpContext("http://localhost:5000", () => "tok-c", "proj-1",
                UseHttp: true));

        foreach (var key in new[] { "wsp", "notifications", "codegraph" })
        {
            var node = servers[key]!.AsObject();
            node["type"]!.GetValue<string>().Should().Be("http");
            node["url"]!.GetValue<string>().Should()
                .Match($"http://localhost:5000/mcp/{key}/*",
                    "сессия-вызыватель едет в ПУТИ — по ней тулсет резолвит контекст чата")
                .And.NotBe($"http://localhost:5000/mcp/{key}/",
                    "хвост обязан быть непустым id сессии");
            node.ContainsKey("command").Should().BeFalse($"процессов node ради {key} больше нет");
            node["alwaysLoad"]!.GetValue<bool>().Should().BeTrue();
            var headers = node["headers"]!.AsObject();
            headers["Authorization"]!.GetValue<string>().Should().Match("Bearer tok-*");
            headers.ContainsKey("X-Caller-Session-Id").Should().BeTrue();
            // Отпечаток wsp сам содержит запятые (список секций) — сегмент ключа целиком
            // регуляркой без запятых не выделить, поэтому ищем пару «ключ … t:http»
            keys.Should().MatchRegex($"{key}:.*t:http", "транспорт — в сигнатуре запуска");
        }

        // Рабочее дерево (worktree) в адрес НЕ попадает: тулсет резолвит его живьём из
        // сессии, иначе смена дерева меняла бы сигнатуру и перезапускала CLI (ADR-012)
        servers["codegraph"]!["url"]!.GetValue<string>()
            .Should().NotContain("rootPath").And.NotContain("worktree");
    }

    /// <summary>Фабрика токена живая у всех трёх серверов волны 3.</summary>
    [Fact]
    public void Волна3_ТокенФабрикой_АНеЗахваченСтрокой()
    {
        var issued = 0;
        string Factory() => $"tok-{++issued}";
        var workspace = new WorkspaceMcpContext("http://localhost:5000", Factory, null,
            ["projects", "files", "search"], UseHttp: true);
        var notifications = new NotificationsMcpContext("http://localhost:5000", Factory, null, UseHttp: true);
        var codeGraph = new CodeGraphMcpContext("http://localhost:5000", Factory, "proj-1", UseHttp: true);
        BuildConfig(workspace: workspace, notifications: notifications, codeGraph: codeGraph);
        BuildConfig(workspace: workspace, notifications: notifications, codeGraph: codeGraph);

        issued.Should().Be(6, "каждая сборка зовёт все три фабрики — старый чат не умирает на 401");
    }

    /// <summary>
    /// Откат (рубильник Mcp:HttpTransport, не-http адрес): все три волны 3 объявляются
    /// прежними stdio-серверами с env — инструменты у модели остаются.
    /// </summary>
    [Fact]
    public void Волна3_Откат_ТриСервераНаStdioСEnv()
    {
        var (servers, keys) = BuildConfig(
            workspace: new WorkspaceMcpContext("https://naychenko.me", () => "tok", "proj-1",
                ["projects", "files", "knowledge", "search"], UseHttp: false),
            notifications: new NotificationsMcpContext("https://naychenko.me", () => "tok",
                "persona-1", UseHttp: false),
            codeGraph: new CodeGraphMcpContext("https://naychenko.me", () => "tok", "proj-1",
                RootPath: "C:/worktrees/chat-1", UseHttp: false));

        if (servers["wsp"] is { } wspNode)
        {
            var env = wspNode["env"]!.AsObject();
            env["WORKSPACE_PROJECT_ID"]!.GetValue<string>().Should().Be("proj-1");
            env["WORKSPACE_API_TOKEN"]!.GetValue<string>().Should().Be("tok");
            env["WORKSPACE_WRITE"]!.GetValue<string>().Should().Be("1");
            env["WORKSPACE_SECTIONS"]!.GetValue<string>().Should().Be("projects,files,knowledge,search");
            keys.Should().Contain("t:stdio");
        }
        else keys.Should().NotContain("wsp:w1:projects,files,knowledge,search:t:http");

        if (servers["notifications"] is { } ntfNode)
        {
            var env = ntfNode["env"]!.AsObject();
            env["NOTIFICATIONS_API_TOKEN"]!.GetValue<string>().Should().Be("tok");
            env["NOTIFICATIONS_SELF_PERSONA_ID"]!.GetValue<string>().Should().Be("persona-1");
            keys.Should().Contain("notifications:t:stdio");
        }
        else keys.Should().NotContain("notifications:t:http");

        if (servers["codegraph"] is { } cgNode)
        {
            var env = cgNode["env"]!.AsObject();
            env["CODEGRAPH_PROJECT_ID"]!.GetValue<string>().Should().Be("proj-1");
            env["CODEGRAPH_API_TOKEN"]!.GetValue<string>().Should().Be("tok");
            // На stdio рабочее дерево по-прежнему едет env — там его резолвить некому
            env["CODEGRAPH_ROOT_PATH"]!.GetValue<string>().Should().Be("C:/worktrees/chat-1");
            keys.Should().Contain("codegraph:t:stdio");
        }
        else keys.Should().NotContain("codegraph:t:http");
    }

    /// <summary>
    /// ЗАМЕР процессов node (приёмка волны 3+4): при http-транспорте полный набор продуктовых
    /// серверов всех волн фазы 2 не поднимает НИ ОДНОГО процесса — в конфиге хода нет ни одного
    /// узла с «command». Это и есть цель ADR-012, зафиксированная тестом, а не разовым
    /// наблюдением: узел с command вернулся бы молча.
    /// </summary>
    [Fact]
    public void Замер_ПолныйНаборНаHttp_НиОдногоПроцессаNode()
    {
        var (servers, _) = BuildConfig(
            widgets: new WidgetsMcpContext("http://localhost:5000", () => "tok", UseHttp: true),
            memory: new MemoryMcpContext("http://localhost:5000", () => "tok", "persona-1",
                UseHttp: true),
            tasks: new TasksMcpContext("http://localhost:5000", () => "tok", "proj-1", UseHttp: true),
            notes: new NotesMcpContext("http://localhost:5000", () => "tok", "proj-1", UseHttp: true),
            personas: new PersonasMcpContext("http://localhost:5000", () => "tok", "proj-1", UseHttp: true),
            workspace: new WorkspaceMcpContext("http://localhost:5000", () => "tok", "proj-1",
                ["projects", "files", "knowledge", "search", "chats", "git", "knowledge_bases"],
                UseHttp: true),
            notifications: new NotificationsMcpContext("http://localhost:5000", () => "tok",
                "persona-1", UseHttp: true),
            codeGraph: new CodeGraphMcpContext("http://localhost:5000", () => "tok", "proj-1",
                UseHttp: true),
            dify: new DifyMcpContext("http://localhost:5000", "http://dify.local", "key-dify",
                () => "tok", UseHttp: true));

        var productServers = new[]
        {
            "widgets", "memory", "tasks", "notes", "personas", "wsp", "notifications", "codegraph",
            "dify",
        };
        foreach (var key in productServers)
        {
            servers.ContainsKey(key).Should().BeTrue($"{key} обязан быть объявлен ходу");
            servers[key]!.AsObject().ContainsKey("command")
                .Should().BeFalse($"{key} на http не поднимает процесс node");
            servers[key]!["type"]!.GetValue<string>().Should().Be("http");
        }

        servers.Count(kv => kv.Value?.AsObject().ContainsKey("command") == true)
            .Should().Be(0, "продуктовых node-процессов на ход не остаётся вовсе");
    }

    // --- dify (фаза 2, волна 4): HTTP-ветка, откат и перекрытие внешнего узла ---

    /// <summary>
    /// dify на годном http-адресе: узел без command, сессия-вызыватель хвостом URL, токен —
    /// из ФАБРИКИ, ключ Dify в узел НЕ попадает (живёт только на бэкенде — улучшение волны 4).
    /// Отпечаток s0 — у чата нет дефолтного датасета (полный состав из 12 инструментов).
    /// </summary>
    [Fact]
    public void Волна4_ГодныйАдрес_DifyНаНttpБезКлючаВУзле()
    {
        var (servers, keys) = BuildConfig(
            dify: new DifyMcpContext("http://localhost:5000", "http://dify.local", "secret-key",
                () => "tok-d", UseHttp: true));

        var dify = servers["dify"]!.AsObject();
        dify["type"]!.GetValue<string>().Should().Be("http");
        dify["url"]!.GetValue<string>().Should()
            .Match("http://localhost:5000/mcp/dify/*",
                "сессия-вызыватель едет в ПУТИ — по ней тулсет резолвит проект и дефолтный датасет")
            .And.NotBe("http://localhost:5000/mcp/dify/", "хвост обязан быть непустым id сессии");
        dify.ContainsKey("command").Should().BeFalse("процесса node ради dify больше нет");
        dify.ContainsKey("env").Should().BeFalse("ключ Dify не уезжает в конфиг хода ни в каком виде");
        dify["alwaysLoad"]!.GetValue<bool>().Should().BeTrue();
        var headers = dify["headers"]!.AsObject();
        headers["Authorization"]!.GetValue<string>().Should().Be("Bearer tok-d");
        headers.ContainsKey("X-Caller-Session-Id").Should().BeTrue();
        keys.Should().Contain("dify:s0:t:http", "s-бит — есть ли дефолтный датасет, + транспорт");
    }

    /// <summary>
    /// s-бит живой: датасет проекта появился — отпечаток меняется (s1), и доживающий процесс
    /// перезапускается. Состав при этом реально сужается до search-only — это не холостой
    /// перезапуск, а смена состава (12 → 4).
    /// </summary>
    [Fact]
    public void Волна4_ДатасетПроектаМеняетОтпечаток()
    {
        var ctx = new DifyMcpContext("http://localhost:5000", "http://dify.local", "k", () => "tok",
            UseHttp: true);
        var (_, noDataset) = BuildConfig(dify: ctx);
        var (_, withDataset) = BuildConfig(dify: ctx, difyDatasetId: "ds-1");

        noDataset.Should().Contain("dify:s0:t:http");
        withDataset.Should().Contain("dify:s1:t:http",
            "появление датасета у проекта меняет состав tools/list (search-only) и обязано пробить доживание");
        withDataset.Should().NotBe(noDataset);
    }

    /// <summary>Фабрика токена живая: повторная сборка конфига зовёт фабрику.</summary>
    [Fact]
    public void Волна4_ТокенФабрикой_АНеЗахваченСтрокой()
    {
        var issued = 0;
        string Factory() => $"tok-{++issued}";
        var ctx = new DifyMcpContext("http://localhost:5000", "http://dify.local", "k", Factory, UseHttp: true);
        BuildConfig(dify: ctx);
        BuildConfig(dify: ctx);

        issued.Should().Be(2, "каждая сборка зовёт фабрику — иначе старый чат умирает на 401");
    }

    /// <summary>
    /// Откат (рубильник, не-http адрес): dify объявляется прежним stdio-сервером mcp-dify/dist
    /// с env из секции Dify. dist не живёт в git — вне дерева с собранным mcp-dify узла нет,
    /// и это всё равно НЕ выход по http (ключ не уезжает в http-узел негодного адреса).
    /// Потеря узла при несобранном dist обязана быть ГРОМКОЙ (неблокирующее №1 приёмки 4.1):
    /// WARN в Console.Error — иначе ADR-012 обещает деградацию до внешней записи, а инстанс
    /// молча теряет инструменты (deploy-agent.ps1 помечает сборку dify как skipped).
    /// </summary>
    [Fact]
    public void Волна4_Откат_StdioСерверомСEnvИзСекцииDify()
    {
        var prev = Console.Error;
        using var sw = new System.IO.StringWriter();
        Console.SetError(sw);
        JsonObject servers; string keys;
        try
        {
            (servers, keys) = BuildConfig(
                dify: new DifyMcpContext("https://naychenko.me", "http://dify.local:81", "secret-key",
                    () => "tok", UseHttp: false));
        }
        finally { Console.SetError(prev); }
        var console = sw.ToString();

        if (servers["dify"] is { } node)
        {
            var dify = node.AsObject();
            dify.ContainsKey("type").Should().BeFalse("http-узла быть не должно");
            dify["command"]!.GetValue<string>().Should().Be("node",
                "инструмент обязан остаться у модели: тихая потеря недопустима");
            dify["args"]![0]!.GetValue<string>().Should().EndWith("mcp-dify" + Path.DirectorySeparatorChar
                + "dist" + Path.DirectorySeparatorChar + "index.js");
            dify["alwaysLoad"]!.GetValue<bool>().Should().BeTrue(
                "внешний узел alwaysLoad не имел — выравниваем, ленивый сервер прячет инструменты");
            var env = dify["env"]!.AsObject();
            env["DIFY_API_URL"]!.GetValue<string>().Should().Be("http://dify.local:81",
                "адрес внешнего Dify — только stdio-ветке отката");
            env["DIFY_API_KEY"]!.GetValue<string>().Should().Be("secret-key");
            env["DIFY_DEFAULT_DATASET_ID"]!.GetValue<string>().Should().Be("");
            env["DIFY_SEARCH_ONLY"]!.GetValue<string>().Should().Be("");
            keys.Should().Contain("dify:s0:t:stdio");
            console.Should().NotContain("mcp-dify/dist не собран",
                "dist на месте — каскад отката работает, предупреждать не о чем");
        }
        else
        {
            // Сборка без dist (CI): сервера в конфиге нет вовсе — но точно не http-узел,
            // и потеря инструмента ГРОМКАЯ: WARN воспроизводится на каждом сборе конфига
            keys.Should().NotContain("dify:s0:t:http");
            console.Should().Contain("WARN").And.Contain("mcp-dify/dist не собран",
                "молчаливая потеря dify-инструментов в каскаде отката — регрессия честности рубильника");
        }
    }

    /// <summary>
    /// Перекрытие внешнего узла (развилка волны 4): при настроенной секции Dify запись dify
    /// из внешнего базового конфига больше не действует — продуктовый узел ставится позже и
    /// перекрывает её; чужой ключ из внешнего конфига в итоговом файле не встречается.
    /// Без секции (dify: null) внешний узел продолжает работать как раньше, включая инжекцию
    /// dataset id — чужие инстансы не ломаются.
    /// </summary>
    [Fact]
    public void Волна4_ВнешнийУзел_ПерекрываетсяПриНастроеннойСекции()
    {
        var external = Path.Combine(_root, "base-mcp.json");
        File.WriteAllText(external, """
            {"mcpServers":{"dify":{"command":"node","args":["C:/external/mcp-dify/dist/index.js"],
              "env":{"DIFY_API_URL":"http://foreign-dify","DIFY_API_KEY":"foreign-secret"}}}}
            """);
        _configs.Add(external);

        // Секция настроена + http: внешний узел перекрыт, его ключ не протёк
        var (overridden, _) = BuildConfig(
            dify: new DifyMcpContext("http://localhost:5000", "http://dify.local", "own-key",
                () => "tok", UseHttp: true),
            mcpConfigPath: external);
        overridden["dify"]!["type"]!.GetValue<string>().Should().Be("http");
        overridden["dify"]!.AsObject().ContainsKey("env").Should().BeFalse();
        File.ReadAllText(_configs.First(p => p != external))
            .Should().NotContain("foreign-secret", "ключ внешнего конфига перекрыт и в файл не попал");

        // Секции нет: внешний узел работает как раньше, датасет инжектится в его env
        var (legacy, legacyKeys) = BuildConfig(difyDatasetId: "ds-1", mcpConfigPath: external);
        var legacyNode = legacy["dify"]!.AsObject();
        legacyNode["command"]!.GetValue<string>().Should().Be("node",
            "без секции Dify внешний узел продолжает работать — чужие инстансы не ломаются");
        var legacyEnv = legacyNode["env"]!.AsObject();
        legacyEnv["DIFY_API_KEY"]!.GetValue<string>().Should().Be("foreign-secret");
        legacyEnv["DIFY_DEFAULT_DATASET_ID"]!.GetValue<string>().Should().Be("ds-1");
        legacyEnv["DIFY_SEARCH_ONLY"]!.GetValue<string>().Should().Be("true");
        legacyKeys.Should().Contain("dify", "внешний узел — без отпечатка состава, как до волны 4");
    }

    // --- порядок ключей в конфиге хода (стабильность префикса системного промпта) ---

    /// <summary>
    /// Порядок ключей mcpServers в temp-конфиге хода — это порядок инструментов в системном
    /// промпте CLI. Он обязан быть Ordinal-сортировкой, а не порядком вставки: порядок вставки
    /// зависит от того, какие контексты собрались в этом ходу, и префикс промпта у бесед
    /// одинакового состава разошёлся бы байт-в-байт — локальная модель не взяла бы его из кэша.
    /// Контексты подобраны так, что порядок вставки (tasks→notes→widgets→memory) заведомо
    /// расходится с Ordinal (memory→notes→tasks→widgets): без сортировки тест краснеет.
    /// Серверов ≥ 3 — иначе проверка вакуумна (один-два ключа «отсортированы» всегда).
    /// </summary>
    [Fact]
    public void КлючиMcpСерверовКонфигаХода_ИдутПоРядкуOrdinal()
    {
        var (servers, _) = BuildConfig(
            tasks: new TasksMcpContext("http://localhost:5000", () => "tok-t", "proj-1", UseHttp: true),
            notes: new NotesMcpContext("http://localhost:5000", () => "tok-n", "proj-1", UseHttp: true),
            widgets: new WidgetsMcpContext("http://localhost:5000", () => "tok-w", UseHttp: true),
            memory: new MemoryMcpContext("http://localhost:5000", () => "tok-m", "persona-1", UseHttp: true));

        var keys = servers.Select(entry => entry.Key).ToList();
        keys.Count.Should().BeGreaterThanOrEqualTo(3, "один-два ключа «отсортированы» тривиально");
        keys.Should().Equal(keys.OrderBy(k => k, StringComparer.Ordinal),
            "ключи temp-конфига — порядок инструментов в системном промпте: он детерминирован по ключу");
    }

    /// <summary>
    /// Тот же порядок на пути «рук устройства» (device-hands, ADR-016 §7): при руках хода
    /// не-http узлы гасятся и маркер «hands» вставляется ПОСЛЕДНИМ (ClaudeSession.cs, блок
    /// hands). Порядок ключей обязан пережить этот блок — он держится той же Ordinal-сортировкой
    /// в конце BuildTurnMcpConfig; без неё «hands» встал бы в конец списка инструментов, и
    /// префикс промпта у двух бесед одного состава разошёлся бы байт-в-байт. Контексты подобраны
    /// так, что порядок вставки (tasks→notes→widgets→memory→hands) расходится с Ordinal
    /// (hands→memory→notes→tasks→widgets): без сортировки тест краснеет.
    /// </summary>
    [Fact]
    public void РукиУстройства_КлючиКонфигаОтсортированыМаркеромHands()
    {
        var (servers, _) = BuildConfig(
            tasks: new TasksMcpContext("http://localhost:5000", () => "tok-t", "proj-1", UseHttp: true),
            notes: new NotesMcpContext("http://localhost:5000", () => "tok-n", "proj-1", UseHttp: true),
            widgets: new WidgetsMcpContext("http://localhost:5000", () => "tok-w", UseHttp: true),
            memory: new MemoryMcpContext("http://localhost:5000", () => "tok-m", "persona-1", UseHttp: true),
            hands: true);

        var keys = servers.Select(entry => entry.Key).ToList();
        keys.Should().Contain(DeviceExecPlaceholders.HandsServerName,
            "маркер рук обязан пережить сортировку, а не выпасть из конфига");
        keys.Count.Should().BeGreaterThanOrEqualTo(3, "один-два ключа «отсортированы» тривиально");
        keys.Should().Equal(keys.OrderBy(k => k, StringComparer.Ordinal),
            "ключи конфига хода с руками — тот же порядок инструментов в системном промпте: по ключу, Ordinal");
        servers[DeviceExecPlaceholders.HandsServerName]!["type"]!.GetValue<string>()
            .Should().Be(DeviceExecPlaceholders.Hands, "узел рук — маркер, а не процесс и не http-эндпоинт");
    }
}
