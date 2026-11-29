using System.Reflection;
using System.Text.Json.Nodes;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Claude;
using FluentAssertions;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Tests.Services;

/// <summary>
/// Сторож правки ClaudeSession.cs#853: при TrimMcpServers=true провайдера состав MCP-серверов
/// сокращается НЕ скопом, а выборочно — по белому списку KeepMcpServers. Главная цель —
/// оставлять локальному исполнителю ровно tasks (без него tasks_complete не вызывается,
/// задача-исполнитель не закрывается), а весь остальной набор (46 480 токенов при замере
/// 2026-09-05, ~21.7 ток/с генерации) гасить. Состав по-прежнему зависит только от СВОЙСТВ
/// СЕССИИ (EffectiveModel → провайдер, а из него — белый список): на McpToolsetStabilityTests
/// правка не влияет, сигнатура запуска стабильна.
///
/// Набор берётся из НАСТОЯЩЕГО BuildTurnMcpConfig через рефлексию — текстовая проверка тут
/// ничего не доказала бы: ошибка в условном сбросе (напр. typo в ключе «memory») тихо
/// оставила бы лишний сервер в конфиге хода и пожрала бы контекст.
/// </summary>
public class KeepMcpServersTests : IDisposable
{
    private readonly string _root = Path.Combine(Path.GetTempPath(),
        "ccs-keep-mcp-" + Guid.NewGuid().ToString("N")[..8]);
    private readonly List<string> _configs = [];

    public KeepMcpServersTests() => Directory.CreateDirectory(_root);

    public void Dispose()
    {
        foreach (var path in _configs)
            try { File.Delete(path); } catch { /* уборка best-effort */ }
        try { Directory.Delete(_root, recursive: true); } catch { /* уборка best-effort */ }
    }

    // Реестр провайдеров: один локальный (TrimMcpServers=true, заданный белый список) + один
    // облачный (TrimMcpServers=false — состав не режется; нужен для регрессии «соседнего»
    // провайдера правка не задевает).
    private static LlmProviderRegistry BuildProviders(bool trimMcp, params string[] keep)
    {
        var dict = new Dictionary<string, string?>
        {
            ["LlmProviders:local-qwen:AnthropicBaseUrl"] = "http://127.0.0.1:18020",
            ["LlmProviders:local-qwen:IsLocal"] = "true",
            ["LlmProviders:local-qwen:TrimMcpServers"] = trimMcp ? "true" : "false",
            ["LlmProviders:local-qwen:Models:0:Id"] = "qwen3.8-27b",
            ["LlmProviders:deepseek:AnthropicBaseUrl"] = "https://api.deepseek.com/anthropic",
            ["LlmProviders:deepseek:ApiKey"] = "sk-test",
            ["LlmProviders:deepseek:Models:0:Id"] = "deepseek-v4-pro",
        };
        for (var i = 0; i < keep.Length; i++)
            dict[$"LlmProviders:local-qwen:KeepMcpServers:{i}"] = keep[i];
        return new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
    }

    // Полный набор продуктовых MCP-контекстов (HTTP-ветка): если бы серверы были активны,
    // их объявление прошло бы в `servers` — после блока TrimMcpServers большинство из них
    // гасится. Реальные stdio-файлы серверов здесь не нужны (UseHttp=true), так что тест не
    // зависит от дерева репозитория.
    private static LlmSessionContext AllHttpMcp() => new(
        RootPath: Path.Combine(Path.GetTempPath(), "ccs-keep-mcp-" + Guid.NewGuid().ToString("N")[..8]),
        OnMessage: _ => Task.CompletedTask,
        RawSystemPrompt: null, BuiltInSystemPrompt: ClaudeHomeServer.Services.ProjectManager.BuiltInSystemPrompt,
        PermissionRules: null,
        TasksMcp: new TasksMcpContext("http://localhost:5999", () => "tok", ProjectId: null,
            UseHttp: true),
        NotesMcp: new NotesMcpContext("http://localhost:5999", () => "tok", ProjectId: null,
            AnnotationsEnabled: false, UseHttp: true),
        // Memory требует PersonaId (не nullable). Берём тестовую заглушку — реальный сервер
        // в этом тесте всё равно не дёргается, нас интересует только гейт hasMemory.
        MemoryMcp: new MemoryMcpContext("http://localhost:5999", () => "tok", PersonaId: "p1",
            ProjectId: "proj1", UseHttp: true),
        // Personas требует ProjectId (позиционный, nullable). MentionsToolsEnabled=false
        // роняет подсказки на стороне сервера, но не сам инструмент. UseHttp — явный везде:
        // дефолт false отправляет сервер на stdio-откат, которого в тестовой сборке нет —
        // такой сервер молча выпадал бы из состава ещё до среза, и «срезан» нельзя было бы
        // отличить от «не поднят вовсе» (CP-MCP).
        PersonasMcp: new PersonasMcpContext("http://localhost:5999", () => "tok", ProjectId: "proj1",
            MentionsToolsEnabled: false, UseHttp: true),
        // Workspace требует Sections (даже пустой список проходит).
        WorkspaceMcp: new WorkspaceMcpContext("http://localhost:5999", () => "tok", "proj1",
            Sections: [], UseHttp: true),
        NotificationsMcp: new NotificationsMcpContext("http://localhost:5999", () => "tok", UseHttp: true),
        // ModulesMcpContext принимает список серверов. Пустой список = «модулей нет»,
        // hasModules=false после сборки, как и нужно.
        ModulesMcp: new ModulesMcpContext(new List<ModuleMcpServer>()),
        WidgetsMcp: new WidgetsMcpContext("http://localhost:5999", () => "tok", UseHttp: true),
        // CodeGraph требует ProjectId (non-nullable); UseHttp явный — см. комментарий выше.
        CodeGraphMcp: new CodeGraphMcpContext("http://localhost:5999", () => "tok", "proj1", UseHttp: true),
        // Медиа- и облачные узлы (CP-MCP): пилотный профиль обязан их гасить, контроль
        // без LightContext — сохранять. Сигнатуры — минимальные, реальный сервер не дёргается.
        WatchMcp: new WatchMcpContext("http://localhost:5999", () => "tok", UseHttp: true),
        WebSearchMcp: new WebSearchMcpContext("http://localhost:5999", () => "tok", UseHttp: true),
        HiggsfieldMcp: new HiggsfieldMcpContext("http://localhost:5999", () => "tok", UseHttp: true),
        ImageEditorMcp: new ImageEditorMcpContext("http://localhost:5999", () => "tok", UseHttp: true),
        AudioEditorMcp: new AudioEditorMcpContext("http://localhost:5999", () => "tok", UseHttp: true),
        VideoEditorMcp: new VideoEditorMcpContext("http://localhost:5999", () => "tok", UseHttp: true),
        TurnContextMcp: new TurnContextMcpContext("http://localhost:5999", () => "tok", UseHttp: true),
        LocalMediaMcp: new LocalMediaMcpContext("http://localhost:5999", () => "tok", UseHttp: true),
        TestsMcp: new TestsMcpContext("http://localhost:5999", () => "tok", UseHttp: true),
        DifyMcp: null); // dify живёт за секцией Dify appsettings — без неё hasDify=false

    // Вызов приватного BuildTurnMcpConfig готовой сессии + разбор temp-конфига.
    // Возвращает СПИСОК КЛЮЧЕЙ серверов из конфига (порядок не важен): с ним тесты говорят
    // «tasks есть», «notes нет», минуя привязку к форме JSON.
    private IReadOnlyList<string> BuildFor(LlmProviderRegistry providers, string model = "qwen3.8-27b",
        ClaudeHomeServer.Models.Persona? persona = null)
    {
        // PersonaProvider — та же точка, через которую живая сессия отдаёт персону в
        // LightProfileFor (CP-MCP): без неё облачная модель с LightContext осталась бы без профиля.
        var context = AllHttpMcp() with
        { PersonaProvider = persona is null ? null : () => persona };
        var session = new ClaudeSession(new Session { Model = model }, context, providers: providers);
        var method = typeof(ClaudeSession).GetMethod("BuildTurnMcpConfig",
            BindingFlags.NonPublic | BindingFlags.Instance)!;
        var result = method.Invoke(session, [null, null, false])!;
        var type = result.GetType();
        var path = (string?)type.GetField("Item1")!.GetValue(result);
        var keys = (string)type.GetField("Item2")!.GetValue(result)!;

        if (string.IsNullOrEmpty(path)) return [];
        _configs.Add(path);
        var doc = JsonNode.Parse(File.ReadAllText(path))!;
        var mcpServers = (JsonObject)doc["mcpServers"]!;
        return [.. mcpServers.Select(kv => (string)kv.Key!), .. keys.Split(';', StringSplitOptions.RemoveEmptyEntries)];
    }

    /// <summary>
    /// При TrimMcpServers=true и KeepMcpServers=["tasks"] — tasks остаётся, остальные
    /// продуктовые серверы выключены. Регрессия на задачу 556c6561 — без этого теста любой
    /// typo в ключе «memory» оставил бы лишний сервер в конфиге хода и пожрал бы контекст.
    /// </summary>
    [Fact]
    public void KeepTasks_ОстальноеВыключено()
    {
        var servers = BuildFor(BuildProviders(trimMcp: true, "tasks"));

        servers.Should().Contain("tasks",
            "tasks в белом списке — локальный исполнитель задач остаётся со своим единственным инструментом");
        foreach (var key in new[] { "notes", "memory", "personas", "wsp", "notifications",
                                    "widgets", "codegraph", "dify", "watch", "fal-ai", "glif" })
        {
            servers.Should().NotContain(key,
                $"сервер «{key}» НЕ в белом списке — гасится селективным блоком");
        }
    }

    /// <summary>
    /// Регрессия прежнего поведения: при TrimMcpServers=true и пустом KeepMcpServers гасится
    /// всё (как до правки). Защищает инвариант «пустой список = прежнее «всё или ничего»»:
    /// если бы гашение скопом потерялось, белый список без надобности выключил бы всё подряд.
    /// </summary>
    [Fact]
    public void ПустойKeepВсёВыключено()
    {
        var servers = BuildFor(BuildProviders(trimMcp: true));

        foreach (var key in new[] { "tasks", "notes", "memory", "personas", "wsp", "notifications",
                                    "widgets", "codegraph", "dify", "watch", "fal-ai", "glif" })
            servers.Should().NotContain(key,
                $"пустой KeepMcpServers = прежнее «всё или ничего»: «{key}» не в списке, гасится");
    }

    /// <summary>
    /// TrimMcpServers=false (по умолчанию) — белый список игнорируется, состав полный. Тест
    /// защищает от регрессии «провайдер с TrimMcpServers=false вдруг тоже режется», что
    /// сломало бы родной Claude и облачных провайдеров.
    /// </summary>
    [Fact]
    public void TrimMcpВыключен_СоставНеРежется()
    {
        var servers = BuildFor(BuildProviders(trimMcp: false));

        servers.Should().Contain("tasks", "провайдер с TrimMcpServers=false не трогает состав — tasks на месте");
        servers.Should().Contain("notes", "провайдер с TrimMcpServers=false не трогает состав — notes на месте");
    }

    /// <summary>
    /// Белый список нечувствителен к регистру: KeepMcpServers=["TASKS"] оставляет tasks,
    /// словно в конфиге написано «tasks». Совпадает с правилом сравнения OrdinalIgnoreCase
    /// в ClaudeSession.BuildTurnMcpConfig — иначе конфиг пришлось бы причёсывать точно.
    /// </summary>
    [Fact]
    public void KeepРегистрНеВажен()
    {
        var servers = BuildFor(BuildProviders(trimMcp: true, "TASKS"));

        servers.Should().Contain("tasks", "OrdinalIgnoreCase: «TASKS» в белом списке = «tasks»");
        servers.Should().NotContain("notes");
    }

    /// <summary>
    /// На провайдере без TrimMcpServers состав ВСЕГДА полный — белый список и локальный
    /// исполнитель задач работают только на тех провайдерах, где TrimMcpServers включён.
    /// Защищает от регрессии «белый список применился к чужому провайдеру».
    /// </summary>
    [Fact]
    public void ОблачныйПровайдер_НеЗадеваетЛокальныйKeep()
    {
        var dict = new Dictionary<string, string?>
        {
            ["LlmProviders:local-qwen:AnthropicBaseUrl"] = "http://127.0.0.1:18020",
            ["LlmProviders:local-qwen:IsLocal"] = "true",
            ["LlmProviders:local-qwen:TrimMcpServers"] = "false",
            ["LlmProviders:local-qwen:Models:0:Id"] = "qwen3.8-27b",
            ["LlmProviders:deepseek:AnthropicBaseUrl"] = "https://api.deepseek.com/anthropic",
            ["LlmProviders:deepseek:ApiKey"] = "sk-test",
            ["LlmProviders:deepseek:TrimMcpServers"] = "true",
            ["LlmProviders:deepseek:KeepMcpServers:0"] = "tasks",
            ["LlmProviders:deepseek:Models:0:Id"] = "deepseek-v4-pro",
        };
        var providers = new LlmProviderRegistry(
            new ConfigurationBuilder().AddInMemoryCollection(dict).Build());

        // Ход на deepseek-v4-pro (TrimMcpServers=true) — белый список deepseek должен
        // применяться; ждём состав ровно «tasks».
        var deepseekServers = BuildFor(providers, model: "deepseek-v4-pro");
        deepseekServers.Should().Contain("tasks");
        deepseekServers.Should().NotContain("notes");

        // Ход на qwen3.8-27b (TrimMcpServers=false) — белый список вообще не применяется.
        var qwenServers = BuildFor(providers, model: "qwen3.8-27b");
        qwenServers.Should().Contain("tasks");
        qwenServers.Should().Contain("notes", "на провайдере с TrimMcpServers=false белый список молчит");
    }

    // --- CP-MCP: пилотный профиль обычных чатов (волна 1) ---

    // Эталон пилота: только то, что зовёт сценарий когорты (контракт Глеба) — tasks (tasks_complete),
    // tests/dev (тесты и сборки только через них), wsp (файлы проекта), notes, memory, codegraph
    // (поиск типов). websearch и watch сценарием не подтверждены; медиа гасится. Тот же список
    // живёт в машинном конфиге дерева волны (appsettings.Local.json → LlmProviders:LightProfile),
    // и тест ниже сверяет фактический файл с этим эталоном. Кодовый дефолт LlmProviderRegistry
    // (универсальный список без wsp/notes) не меняется: пилот — только машинный конфиг.
    private static readonly string[] PilotKeep =
        ["tasks", "tests", "dev", "wsp", "notes", "memory", "codegraph"];

    // Медиа-узлы (image/audio/video/local-media/turn-context/higgsfield) с контекстами в
    // AllHttpMcp: у пилота их нет, у контроля — они на месте (c3).
    private static readonly string[] MediaKeys =
        ["image-editor", "audio-editor", "video-editor", "local-media", "turn-context", "higgsfield"];

    private static LlmProviderRegistry PilotRegistry()
    {
        var dict = new Dictionary<string, string?>();
        for (var i = 0; i < PilotKeep.Length; i++)
            dict[$"LlmProviders:LightProfile:KeepMcpServers:{i}"] = PilotKeep[i];
        return new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
    }

    private static ClaudeHomeServer.Models.Persona PilotPersona(bool? light) =>
        new() { Name = "Пилот", LightContext = light };

    // Модель, которой нет ни у одного провайдера, = родной Claude: профиль ей даёт только
    // флаг LightContext персоны (ADR-042) — ровно случай когорты (облачная персона Глеба).
    private const string CloudModel = "pilot-cloud-model";

    // Только ключи серверов конфига хода: BuildFor добавляет к ним и ServerKeys с суффиксами
    // форм («tasks:t:http») — часть сигнатуры. Для точного сравнения состава («ровно 7»)
    // формы мешают; для Contains/NotContain — безразличны.
    private IReadOnlyList<string> ConfigKeys(LlmProviderRegistry providers, string model,
        ClaudeHomeServer.Models.Persona? persona) =>
        BuildFor(providers, model, persona).Where(k => !k.Contains(':')).ToList();

    /// <summary>
    /// Пилотный профиль (LightContext=true на облачной модели без своего профиля) — ровно
    /// 7 серверов сценария и 0 медиа. Медиа-узлы в контексте есть все: тест доказывает
    /// именно срезание, а не отсутствие по невниманию.
    /// </summary>
    [Fact]
    public void ПилотныйПрофиль_РовноСемьСерверов_МедиаГасятся()
    {
        var servers = ConfigKeys(PilotRegistry(), CloudModel, PilotPersona(true));

        // Ожидание — отдельный литерал, не PilotKeep: запрос и ожидание должны быть
        // независимы, иначе выпадение ключа из запрашиваемого списка озеленило бы тест
        // молча (сравнивали бы его самого с собой).
        servers.Should().BeEquivalentTo(
            new[] { "tasks", "tests", "dev", "wsp", "notes", "memory", "codegraph" },
            "профиль когорты — ровно tasks/tests/dev/wsp/notes/memory/codegraph, ничего сверх");
        foreach (var key in MediaKeys)
            servers.Should().NotContain(key, $"медиа-узел «{key}» сценарием когорты не востребован — гасится");
        servers.Should().NotContain("websearch").And.NotContain("watch",
            "websearch и watch сценарием Глеба не подтверждены — в профиль не входят");
    }

    /// <summary>
    /// Контроль когорты (Марк, LightContext=false): пилотский машинный конфиг его не касается —
    /// профиль null, состав полный, медиа на месте. Защищает от «общая секция съела всех».
    /// </summary>
    [Fact]
    public void КонтрольБезLightContext_МедиаСохраняются()
    {
        var servers = ConfigKeys(PilotRegistry(), CloudModel, PilotPersona(false));

        servers.Should().Contain("tasks");
        foreach (var key in MediaKeys)
            servers.Should().Contain(key, $"контроль без LightContext сохраняет медиа-узел «{key}»");
        servers.Should().Contain("websearch").And.Contain("watch",
            "для контроля общая секция не действует вовсе");
        // Тот же контроль на продуктовых узлах: без них «медиа на месте» не отличить от
        // «контексты не поднялись».
        servers.Should().Contain("wsp").And.Contain("codegraph").And.Contain("personas")
            .And.Contain("notifications",
                "контроль сохраняет и продуктовые узлы — срез до них не доходит");
    }

    /// <summary>
    /// Машинный конфиг дерева волны (appsettings.Local.json) сверяется с эталоном: профиль
    /// из фактических файлов (appsettings.json + Local.json) даёт ровно эталонный набор,
    /// и ход LightContext-сессии получает ровно 7 серверов. В деревьях без пилотского
    /// LightProfile в машинном конфиге (CI, боевой инстанс) тест скипается: пилот — только
    /// стенд волны, конфиг работающего инстанса не трогается.
    /// </summary>
    [SkippableFact]
    public void ПилотныйКонфигДерева_СовпадаетСЭталоном()
    {
        var appsettings = FindRepoFile("ClaudeHomeServer", "appsettings.json");
        var local = FindRepoFile("ClaudeHomeServer", "appsettings.Local.json");
        Skip.If(appsettings is null || local is null,
            "машинного конфига нет в этом дереве (CI): пилот определён только в дереве волны");
        var localDoc = JsonNode.Parse(File.ReadAllText(local!))!;
        Skip.If(localDoc["LlmProviders"]?["LightProfile"] is null,
            "машинный конфиг этого дерева не определяет LightProfile — эталон пилота к нему не применяется");

        var registry = new LlmProviderRegistry(new ConfigurationBuilder()
            .AddJsonFile(appsettings!).AddJsonFile(local!).Build());
        var profile = registry.LightProfileFor(CloudModel, PilotPersona(true));
        profile.Should().NotBeNull("LightContext-персона на модели без своего профиля получает общую секцию");
        // Distinct: .NET-конфиг сливает массивы по индеклам — индекс 7 общего списка appsettings.json
        // («notes») переживает 7-значную перезапись дублем. На Contains() это не сказывается,
        // но эффективное множество обязано быть ровно эталонным — записываем это здесь, а не молчим.
        profile!.KeepMcpServers.Where(s => !string.IsNullOrEmpty(s)).Distinct()
            .Should().BeEquivalentTo(PilotKeep,
                "машинный LightProfile дерева обязан давать ровно эталонный набор пилота");

        // То же поведением: конфиг хода LightContext-сессии — ровно 7 серверов, медиа нет.
        ConfigKeys(registry, CloudModel, PilotPersona(true)).Should().BeEquivalentTo(PilotKeep);
    }

    // Файл конфига от корня репозитория: подъём от каталога тестов к .git (тот же путь,
    // что у FindSource в McpToolsetStabilityTests).
    private static string? FindRepoFile(params string[] relative)
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            var candidate = Path.Combine([dir.FullName, "backend", .. relative]);
            if (File.Exists(candidate)) return candidate;
            dir = dir.Parent;
        }
        return null;
    }
}
