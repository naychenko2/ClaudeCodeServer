using System.Reflection;
using System.Runtime.CompilerServices;
using System.Text.Json;
using System.Text.RegularExpressions;
using ClaudeHomeServer.Services.Composition;
using FluentAssertions;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Tests.Deploy;

// Сторож «шаблон не протух» для deploy/selectel/appsettings.Local.rr.example.json
// (шаг Р5, инсталляция Russia Running на Selectel). Шаблон — машинный override поверх
// appsettings.json (appsettings.Production.json на Linux-ВМ не выкладывается: его секция
// Kestrel — 443 и Windows-сертификаты — роняет старт, см. deploy/selectel/README.md).
// Каждый ключ шаблона обязан жить в базовом конфиге или у известных опций кода — по
// КОНКРЕТНОМУ листу: широкие префиксы секций («Backup:*») пропускали бы опечатку внутри
// секции (Backup:IntervalHourse прошла бы как «известная секция»). Выключение подсистем
// сверяется с ключами из КОДА (рефлексия по IAppSubsystem.Key): гейт
// Subsystems:{Key}:Enabled fail-open, поэтому опечатка вида videoo прошла бы мимо кода
// молча. Выключение динамических модулей — по индексам DynamicModules, совпадающим с их
// Key в appsettings.json: массив переопределяется по индексу, и сдвиг выключил бы чужой
// модуль молча. Без хоста — Fast.
public class SelectelLocalTemplateTests
{
    private const string TemplateRelPath = "deploy/selectel/appsettings.Local.rr.example.json";

    // Ключи опций, которых нет в отслеживаемых конфигах, но код читает их по имени
    // (места чтения указаны, чтобы сторож было чем перепроверить). Перечень — по
    // КОНКРЕТНОМУ листу, без широких префиксов секций: префикс «Backup:*» пропустил бы
    // опечатку внутри секции (Backup:IntervalHourse выглядела бы «известной опцией»).
    private static readonly string[] KnownOptionLeaves =
    {
        "DataPath",                        // Services/JwtService.cs и десятки вертикалей
        "McpTasksApiUrl",                  // Services/Mcp/ResolveTasksApiUrl
        "Kestrel:Endpoints:Http:Url",      // секция Kestrel читается самим Kestrel-хостом ASP.NET Core; в шаблоне только Http — Https с пустым Url роняет старт («The endpoint Https is missing the required 'Url' parameter»), с заполненным — тянет Windows-сертификаты Production
        "Changelog:SourceRepoPath",        // ChangelogService.cs:46
        "DeviceAgent:ReleasesPath",        // AgentReleaseCatalog.cs:93
        "DeviceAgent:ReleasePointerPath",  // AgentReleaseCatalog.cs:97
        "Skills:Command",                  // SkillsCliService.cs:32
        "Desktop:AllowSameHostPairing",    // DevicePairingService.cs:58
        "Backup:Enabled",                  // BackupOptions.cs:26
        "Backup:Path",                     // BackupOptions.cs:27
        "Backup:SecretsPath",              // BackupOptions.cs:29
        "Backup:IntervalHours",            // BackupOptions.cs:23
        "Forgejo:BaseUrl",                 // GitServerService.cs:19
        "Forgejo:AdminToken",              // GitServerService.cs:20
        "Forgejo:PublicUrl",               // GitServerService.cs:22
        "LocalMedia:Enabled",              // LocalMediaOptions.cs:73 (GetSection(Section).Bind, Section = "LocalMedia" :9)
        "PowerControl:Enabled",            // Program.cs:817 (Configure<PowerControlOptions>(GetSection))
        "RemoteCommands:Enabled",          // Program.cs:826 (Configure<RemoteCommandsOptions>(GetSection))
        "Telemetry:Mode",                  // IncidentsOptions.cs:66
        "Telemetry:Backends:Production:Enabled", // ObservabilityExtensions.cs:53 (GetSection("Telemetry") целиком)
        "Telemetry:Backends:Dev:Enabled",  // ObservabilityExtensions.cs:53
        "Telemetry:Alerts:Enabled",        // AlertsOptions.cs:45
        // Провайдер freellmapi (Р22) в appsettings.json не заведён — он машинный: секция
        // LlmProviders биндится целиком (LlmProviderRegistry.Section), поля — LlmProviderConfig.cs:16/18/19.
        "LlmProviders:freellmapi:AnthropicBaseUrl",
        "LlmProviders:freellmapi:ApiBaseUrl",
        "LlmProviders:freellmapi:ApiKey",
    };

    // Сборки-якоря BFS по ссылкам: Main тянет все вертикали ProjectReference'ом; Notes и
    // Spend — динамические модули (Main их не тянет), поэтому якорятся отдельно. Ключ
    // "__stub" (PoC-модуль каталога modules/) в решение не входит и в перечень не попадает —
    // шаблон его и не выключает.
    private static readonly Type[] AssemblyAnchors =
    [
        typeof(ClaudeHomeServer.Services.Composition.IAppSubsystem), // Core
        typeof(global::Program),                                     // Main (top-level: глобальный namespace)
        typeof(ClaudeHomeServer.Services.Notes.NotesSubsystem),      // Notes
        typeof(ClaudeHomeServer.Services.Spend.SpendSubsystem),      // Spend
    ];

    // Ключи подсистем из КОДА, а не дубликат перечня руками: BFS по ссылкам сборок,
    // реализаторы IAppSubsystem, Key читается на объекте без конструктора
    // (RuntimeHelpers.GetUninitializedObject — тот же приём, что в GitAutoCommitAuthorTests:
    // у большинства реализаций Key — литерал). Реализация, чей Key читает поля (обёртка
    // выключенных динамических модулей DisabledModuleStub в Program.cs, `Key => desc.Key`),
    // на неинициализированном объекте падает и пропускается: её ключи живут в конфиге
    // DynamicModules, а не в коде. Пропуск — в безопасную для сторожа сторону: если из-за
    // него ключ шаблона не опознан, тест краснеет на листе, а не молчит.
    private static HashSet<string> SubsystemKeysFromCode()
    {
        var visited = new HashSet<string>(StringComparer.Ordinal);
        var queue = new Queue<Assembly>(AssemblyAnchors.Select(a => a.Assembly));
        var keys = new HashSet<string>(StringComparer.Ordinal);

        while (queue.Count > 0)
        {
            var assembly = queue.Dequeue();
            if (!visited.Add(assembly.GetName().Name ?? "")) continue;

            foreach (var type in AssemblyTypes(assembly))
            {
                if (type.IsAbstract || !typeof(IAppSubsystem).IsAssignableFrom(type)) continue;

                try
                {
                    var instance = RuntimeHelpers.GetUninitializedObject(type);
                    var key = (string?)type.GetProperty(nameof(IAppSubsystem.Key))!.GetValue(instance);
                    if (!string.IsNullOrWhiteSpace(key)) keys.Add(key);
                }
                catch
                {
                    // Ключ не константа — реализация вне перечня из кода (см. комментарий метода).
                }
            }

            foreach (var reference in assembly.GetReferencedAssemblies())
            {
                try { queue.Enqueue(Assembly.Load(reference)); }
                catch { /* недоступная ссылка — не часть дерева решения */ }
            }
        }

        return keys;
    }

    private static IEnumerable<Type> AssemblyTypes(Assembly assembly)
    {
        try { return assembly.GetTypes(); }
        catch (ReflectionTypeLoadException ex) { return ex.Types.Where(t => t is not null).Select(t => t!); }
        catch { return []; }
    }

    private static JsonDocument LoadTemplate() =>
        JsonDocument.Parse(File.ReadAllText(TestRepoFiles.RepoFile(TemplateRelPath)));

    // База — только appsettings.json: ровно то, что едет на ВМ (README «Конфиг»).
    // Production сюда включать НЕЛЬЗЯ: его секция Kestrel закрыла бы листы
    // Kestrel:Endpoints:Https:*, и возврат Https в шаблон сторож перестал бы краснить.
    private static IConfiguration LoadBaseConfig() => new ConfigurationBuilder()
        .AddJsonFile(TestRepoFiles.RepoFile("backend/ClaudeHomeServer/appsettings.json"))
        .Build();

    // Служебные ключи-комментарии (#comment, #comment-*, _comment) деревом не перечисляются.
    private static bool IsCommentKey(string name) =>
        name.StartsWith("#comment", StringComparison.OrdinalIgnoreCase)
        || name.StartsWith("_comment", StringComparison.OrdinalIgnoreCase);

    // Плоский список листьев шаблона (массивы — по индексу), мимо ключей-комментариев.
    private static List<string> TemplateLeafKeys(JsonElement el, string prefix)
    {
        var acc = new List<string>();
        switch (el.ValueKind)
        {
            case JsonValueKind.Object:
                foreach (var p in el.EnumerateObject())
                {
                    if (IsCommentKey(p.Name)) continue;
                    var childPrefix = prefix.Length == 0 ? p.Name : $"{prefix}:{p.Name}";
                    acc.AddRange(TemplateLeafKeys(p.Value, childPrefix));
                }
                break;
            case JsonValueKind.Array:
                var i = 0;
                foreach (var item in el.EnumerateArray())
                {
                    acc.AddRange(TemplateLeafKeys(item, $"{prefix}:{i}"));
                    i++;
                }
                break;
            default:
                acc.Add(prefix);
                break;
        }
        return acc;
    }

    private static List<int> TemplateDynamicModulesIndices(JsonElement templateRoot)
    {
        var acc = new List<int>();
        if (!templateRoot.TryGetProperty("DynamicModules", out var dm)) return acc;
        foreach (var p in dm.EnumerateObject())
        {
            if (IsCommentKey(p.Name)) continue;
            acc.Add(int.Parse(p.Name));
        }
        return acc;
    }

    [Fact]
    public void Шаблон_парсится()
    {
        using var doc = LoadTemplate();
        doc.RootElement.ValueKind.Should().Be(JsonValueKind.Object);
    }

    [Fact]
    public void КлючиШаблона_СуществуютВКонфигеИлиИзвестныхОпциях()
    {
        var baseKeys = LoadBaseConfig().AsEnumerable()
            .Select(kv => kv.Key).ToHashSet();
        using var doc = LoadTemplate();
        var templateKeys = TemplateLeafKeys(doc.RootElement, "");

        templateKeys.Should().NotBeEmpty();
        var subsystemKeys = SubsystemKeysFromCode();
        foreach (var key in templateKeys)
        {
            if (baseKeys.Contains(key)) continue;
            if (KnownOptionLeaves.Any(k => k == key)) continue;
            if (IsSubsystemKey(key, subsystemKeys)) continue;

            Assert.Fail($"ключ «{key}» не найден ни в appsettings.json," +
                        "ни у известных опций кода и ключей подсистем");
        }
    }

    // Гейт Subsystems:{Key}:Enabled fail-open: незнакомый ключ гейт считает «включена»,
    // поэтому каждый ребёнок Subsystems в шаблоне сверяется с ключами из кода.
    private static bool IsSubsystemKey(string key, HashSet<string> subsystemKeys)
    {
        if (!key.StartsWith("Subsystems:", StringComparison.Ordinal)) return false;
        var child = key.Split(':')[1];
        return subsystemKeys.Contains(child);
    }

    [Fact]
    public void ИндексыDynamicModules_СовпадаютСКлючамиБазовогоКонфига()
    {
        var cfg = LoadBaseConfig();

        var expected = new Dictionary<string, int>();
        for (var i = 0; i < 50; i++)
        {
            var key = cfg[$"DynamicModules:{i}:Key"];
            if (key is null) break;
            expected[key] = i;
        }

        // Сама точка сверения: индексы в базовом конфиге не сместились.
        expected["imageeditor"].Should().Be(3);
        expected["audioeditor"].Should().Be(5);
        expected["videoeditor"].Should().Be(6);

        // Шаблон выключает ровно эти индексы, и каждое значение Enabled=false.
        using var doc = LoadTemplate();
        var disabled = TemplateDynamicModulesIndices(doc.RootElement);
        disabled.Should().BeEquivalentTo(new[] { 3, 5, 6 });
        foreach (var idx in disabled)
        {
            var dm = doc.RootElement.GetProperty("DynamicModules");
            var entry = dm.TryGetProperty(idx.ToString(), out var e) ? e : default;
            entry.TryGetProperty("Enabled", out var en).Should().BeTrue();
            en.GetBoolean().Should().BeFalse();
        }
    }

    // Шаблон едет в репозиторий: машинно-специфичные значения в нём не допустимы —
    // значения площадки всегда плейсхолдеры. Зеркалит критерий приёмки (grep → 0).
    [Fact]
    public void МашинныхЗначенийВШаблонеНет()
    {
        var text = File.ReadAllText(TestRepoFiles.RepoFile(TemplateRelPath));
        Regex.IsMatch(text, @"naychenko|/home/an|C:\\").Should().BeFalse();
    }

    // Р5-д: Dify, OnlyOffice и knowledge в шаблоне включены реальными значениями/плейсхолдерами —
    // пустой Dify:ApiKey и пустые OnlyOffice:ServerUrl/BackendUrl больше не «глушат» сервисы.
    // Namespace обязан быть непустым: пустой на общем Dify смешал бы контуры (Р17). Мутация:
    // опустошить Dify:Namespace в шаблоне — тест обязан покраснеть.
    [Fact]
    public void ДифиИOnlyOffice_ВключеныИЗаданыПлейсхолдерами()
    {
        using var doc = LoadTemplate();
        var root = doc.RootElement;

        var dify = root.GetProperty("Dify");
        dify.GetProperty("ApiUrl").GetString().Should().NotBeNullOrEmpty("Dify включён — плейсхолдер заменяется при установке");
        dify.GetProperty("ApiKey").GetString().Should().NotBeNullOrEmpty("плейсхолдер {DIFY_API_KEY}; пустой ключ = выключенный сервис");
        dify.GetProperty("Namespace").GetString().Should().NotBeNullOrEmpty("плейсхолдер {DIFY_NAMESPACE}; пустой на общем Dify смешал бы контуры");

        var oo = root.GetProperty("OnlyOffice");
        oo.GetProperty("ServerUrl").GetString().Should().NotBeNullOrEmpty("DS публикуется только на loopback (Р18)");
        oo.GetProperty("BackendUrl").GetString().Should().NotBeNullOrEmpty("docker-мост host.docker.internal — Р18, критерий c4");
        oo.GetProperty("JwtSecret").GetString().Should().NotBeNullOrEmpty("плейсхолдер {ONLYOFFICE_JWT_SECRET}, тот же секрет, что JWT_SECRET контейнера DS (Р18/Р19)");
        oo.GetProperty("AllowedCallbackHosts").EnumerateArray().Select(e => e.GetString())
            .Should().BeEquivalentTo(new[] { "{DOMAIN}", "host.docker.internal", "onlyoffice-ds" });

        // Гейт fail-open: отсутствие секции неотличимо от true, поэтому проверяем
        // literal в файле шаблона, а не resolved-конфиг.
        root.GetProperty("Subsystems").GetProperty("knowledge").GetProperty("Enabled").GetBoolean()
            .Should().BeTrue("знания включены явно (Р5-д), а не по умолчанию гейта");

        // Ключи Dify/OnlyOffice обязаны жить и в базовом конфиге: снос секции из
        // appsettings.json краснит именно здесь с понятным сообщением.
        var baseKeys = LoadBaseConfig().AsEnumerable().Select(kv => kv.Key).ToHashSet();
        baseKeys.Should().Contain(new[]
        {
            "Dify:ApiUrl", "Dify:ApiKey", "Dify:Namespace",
            "OnlyOffice:ServerUrl", "OnlyOffice:BackendUrl", "OnlyOffice:AllowedCallbackHosts", "OnlyOffice:JwtSecret",
        }, "ключи шаблона обязаны существовать в appsettings.json или у известных опций");
    }

    // Р22: FreeLLMAPI — основной провайдер тестов, контейнер на той же ВМ только на loopback
    // :3001. Адреса — loopback (публичный адрес означал бы, что порт открыт наружу), ключ —
    // плейсхолдер. Единый ключ FreeLLMAPI имеет вид freellmapi-<48 hex>: такой строки не
    // должно быть ни в одном файле каталога площадки (шаблон, .env-образец, README, compose).
    // Мутация: вписать в ApiKey реальный формат ключа — тест обязан покраснеть.
    [Fact]
    public void FreeLlmApi_LoopbackИПлейсхолдерКлюча()
    {
        using var doc = LoadTemplate();
        var p = doc.RootElement.GetProperty("LlmProviders").GetProperty("freellmapi");
        p.GetProperty("AnthropicBaseUrl").GetString().Should().Be("http://127.0.0.1:3001");
        p.GetProperty("ApiBaseUrl").GetString().Should().Be("http://127.0.0.1:3001/v1");
        p.GetProperty("ApiKey").GetString().Should().Be("{FREELLM_BEARER_KEY}",
            "секрет живёт только в /opt/ccs-freellmapi/.env и appsettings.Local.json на ВМ");

        var dir = Path.GetDirectoryName(TestRepoFiles.RepoFile(TemplateRelPath))!;
        foreach (var file in Directory.EnumerateFiles(dir, "*", SearchOption.AllDirectories))
        {
            Regex.IsMatch(File.ReadAllText(file), @"freellmapi-[0-9a-f]{16,}")
                .Should().BeFalse($"в {Path.GetFileName(file)} не должно быть единого ключа FreeLLMAPI");
        }
    }
}
