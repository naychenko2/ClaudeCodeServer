using System.Text.Json;
using System.Text.RegularExpressions;
using FluentAssertions;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Tests.Deploy;

// Сторож «шаблон не протух» для deploy/selectel/appsettings.Local.rr.example.json
// (шаг Р5, инсталляция Russia Running на Selectel). Шаблон — машинный override поверх
// appsettings.json + appsettings.Production.json, поэтому каждый его ключ обязан жить
// в базовом конфиге или у известных опций кода. Выключение динамических модулей — по
// индексам DynamicModules, совпадающим с их Key в appsettings.json: массив переопределяется
// по индексу, и сдвиг выключил бы чужой модуль молча. Без хоста — Fast.
public class SelectelLocalTemplateTests
{
    private const string TemplateRelPath = "deploy/selectel/appsettings.Local.rr.example.json";

    // Ключи опций, которых нет в отслеживаемых конфигах, но код читает их по имени
    // (места чтения указаны, чтобы сторож было чем перепроверить).
    private static readonly string[] KnownOptionLeaves =
    {
        "DataPath",                      // Services/JwtService.cs и десятки вертикалей
        "McpTasksApiUrl",                // Services/Mcp/ResolveTasksApiUrl
        "Changelog:SourceRepoPath",      // ChangelogService.cs:46
        "DeviceAgent:ReleasesPath",      // AgentReleaseCatalog.cs:93
        "DeviceAgent:ReleasePointerPath", // AgentReleaseCatalog.cs:97
        "Skills:Command",                // SkillsCliService.cs:32
        "Desktop:AllowSameHostPairing",  // DevicePairingService.cs:58
    };

    // Секции, чьи ключи биндятся в options-классы: ключи не обязаны жить в appsettings.json.
    private static readonly string[] KnownOptionSectionPrefixes =
    {
        "Backup:", "Forgejo:", "Skills:", "LocalMedia:", "PowerControl:", "RemoteCommands:", "Telemetry:",
    };

    // Отключаемые подсистемы (Key из реализаций IAppSubsystem): гейт Subsystems:{Key}:Enabled
    // fail-open, поэтому опечатка вида videoo прошла бы мимо кода молча — сторож перечисляет явно.
    private static readonly string[] KnownSubsystemKeys =
    {
        "notes", "spend", "architecture", "imageeditor", "audioeditor", "videoeditor",
        "chat-search", "reader", "backgrounds", "images", "tts", "video", "yandex",
        "deploy", "plugins", "test-runs", "changelog",
    };

    private static JsonDocument LoadTemplate() =>
        JsonDocument.Parse(File.ReadAllText(TestRepoFiles.RepoFile(TemplateRelPath)));

    private static IConfiguration LoadBaseConfig() => new ConfigurationBuilder()
        .AddJsonFile(TestRepoFiles.RepoFile("backend/ClaudeHomeServer/appsettings.json"))
        .AddJsonFile(TestRepoFiles.RepoFile("backend/ClaudeHomeServer/appsettings.Production.json"))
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
        foreach (var key in templateKeys)
        {
            if (baseKeys.Contains(key)) continue;
            if (KnownOptionLeaves.Any(k => k == key)) continue;
            if (KnownOptionSectionPrefixes.Any(p => key.StartsWith(p, StringComparison.Ordinal))) continue;
            if (IsSubsystemKey(key)) continue;

            Assert.Fail($"ключ «{key}» не найден ни в appsettings.json/" +
                        "appsettings.Production.json, ни у известных опций кода");
        }
    }

    // Гейт Subsystems:{Key}:Enabled fail-open: незнакомый ключ гейт считает «включена»,
    // поэтому каждый ребёнок Subsystems в шаблоне сверяется со списком отключаемых ключей.
    private static bool IsSubsystemKey(string key)
    {
        if (!key.StartsWith("Subsystems:", StringComparison.Ordinal)) return false;
        var child = key.Split(':')[1];
        return KnownSubsystemKeys.Contains(child);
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
}