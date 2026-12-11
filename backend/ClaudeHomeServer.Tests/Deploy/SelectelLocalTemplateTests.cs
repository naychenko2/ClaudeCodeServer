using System.Reflection;
using System.Runtime.CompilerServices;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Llm;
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
        "Fal:ApiKey",                      // FalAudioEngine.cs:64, FalVideoEngine, FalImageEditor.cs:42 (ключ инстанса fal)
        "LocalMedia:Enabled",              // LocalMediaOptions.cs:73 (GetSection(Section).Bind, Section = "LocalMedia" :9)
        "LocalModelStats:AdminForeignContent", // LocalModelStatsMediaOptions.cs (ADR-044 §7, площадка — false)
        "MediaGateway:Enabled",            // MediaGatewayOptions.cs (рубильник стороны-шлюза, ADR-044 §1)
        "PowerControl:Enabled",            // Program.cs:817 (Configure<PowerControlOptions>(GetSection))
        "RemoteCommands:Enabled",          // Program.cs:826 (Configure<RemoteCommandsOptions>(GetSection))
        "Telemetry:Mode",                  // IncidentsOptions.cs:66
        "Telemetry:Backends:Production:Enabled", // ObservabilityExtensions.cs:53 (GetSection("Telemetry") целиком)
        "Telemetry:Backends:Dev:Enabled",  // ObservabilityExtensions.cs:53
        "Telemetry:Alerts:Enabled",        // AlertsOptions.cs:45
    };

    // Провайдер площадки opencode (Р27б; до него — freellmapi Р22/Р23) в appsettings.json не
    // заведён — он машинный: секция
    // LlmProviders биндится целиком (LlmProviderRegistry.Section). Его листы сверяются с
    // СВОЙСТВАМИ LlmProviderConfig и LlmModelConfig (Models:{i}:{поле}) — по имени поля, а
    // не префиксом секции: опечатка вида TierStorng краснит так же, как в KnownOptionLeaves.
    private static bool IsSiteProviderLeaf(string key)
    {
        var parts = key.Split(':');
        if (parts.Length < 3 || parts[0] != "LlmProviders" || parts[1] != SiteProviderKey) return false;
        static bool HasProperty(Type t, string name) =>
            t.GetProperty(name, BindingFlags.Public | BindingFlags.Instance) is { CanWrite: true };
        return parts.Length switch
        {
            3 => HasProperty(typeof(ClaudeHomeServer.Models.LlmProviderConfig), parts[2]),
            5 => parts[2] == "Models" && int.TryParse(parts[3], out _)
                 && HasProperty(typeof(ClaudeHomeServer.Models.LlmModelConfig), parts[4]),
            _ => false,
        };
    }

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

    // DataPath — путь к ФАЙЛУ projects.json, каталог данных = его родитель
    // (ProjectManager, Program.cs: Path.GetDirectoryName(DataPath)). Шаблон Р5 задавал
    // каталог «/srv/ccs/data», и на первом старте (Р6) users.json, jwt-secret.txt и логи
    // легли уровнем выше — в /srv/ccs, рядом с projects/ и sandbox-projects/.
    [Fact]
    public void DataPath_УказываетНаProjectsJsonВКаталогеДанных()
    {
        using var doc = LoadTemplate();
        var dataPath = doc.RootElement.GetProperty("DataPath").GetString();

        dataPath.Should().Be("/srv/ccs/data/projects.json",
            "DataPath — файл projects.json, каталог данных — /srv/ccs/data (его родитель)");
    }

    // Р26: MCP-клиент CLI ходит в бэкенд по McpTasksApiUrl (http://127.0.0.1:5000) с
    // Host 127.0.0.1. Без него в AllowedHosts Kestrel отвечает 400 и в чатах недоступны
    // ВСЕ MCP-серверы (персоны, задачи, заметки), хотя сайт через Caddy и health с
    // Host localhost живы. host.docker.internal — адрес бэкенда из песочницы.
    [Fact]
    public void AllowedHosts_СодержитХостыMcpИПесочницы()
    {
        using var doc = LoadTemplate();
        var root = doc.RootElement;
        var hosts = root.GetProperty("AllowedHosts").GetString()!.Split(';');

        var mcpHost = new Uri(root.GetProperty("McpTasksApiUrl").GetString()!).Host;
        mcpHost.Should().Be("127.0.0.1");
        hosts.Should().Contain(mcpHost,
            "MCP-клиент CLI шлёт Host из McpTasksApiUrl — без него Kestrel ответит 400");
        hosts.Should().Contain("host.docker.internal",
            "песочница ходит в бэкенд по Sandbox:McpApiUrl");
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
            if (IsSiteProviderLeaf(key)) continue;
            if (IsSubsystemKey(key, subsystemKeys)) continue;

            Assert.Fail($"ключ «{key}» не найден ни в appsettings.json," +
                        "ни у известных опций кода и ключей подсистем");
        }
    }

    // МД (ревью R-МП, Major 1): монтаж звука и видео (IAudioDsp/IVideoDsp, ffmpeg на хосте)
    // регистрируется вне гейта images — Program.AddMediaDsp, — поэтому включать images в шаблон
    // ради монтажа нельзя и не нужно. Вместе с ней включились бы драйверы картинок, история медиа
    // и fal: плейсхолдер ключа непустой, провайдер выглядел бы «включённым», и каждый запуск
    // аватара/иконки получал бы 401. Мутация: images.Enabled=true в шаблоне — тест краснеет.
    [Fact]
    public void Шаблон_НеВключаетПодсистемуImages()
    {
        using var doc = LoadTemplate();
        doc.RootElement.GetProperty("Subsystems").GetProperty("images").GetProperty("Enabled").GetBoolean()
            .Should().BeFalse("монтаж без ИИ от images не зависит, а её включение тянет драйверы картинок " +
                              "и fal с непустым плейсхолдером ключа");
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

        // Шаблон переопределяет ровно эти индексы: картинки (3) выключены — включаются на
        // стенде шагом шлюза; звук (5) и видео (6) включены — МП «Полный объём медиа»,
        // облачные fal и Higgsfield плюс монтаж ffmpeg. Значение — literal в файле, а не
        // resolved-конфиг: отсутствие Enabled в шаблоне молча оставило бы базовое true.
        // Мутация: вернуть 5 или 6 в false — тест обязан покраснеть.
        using var doc = LoadTemplate();
        TemplateDynamicModulesIndices(doc.RootElement).Should().BeEquivalentTo(new[] { 3, 5, 6 });
        var expectedEnabled = new Dictionary<int, bool> { [3] = false, [5] = true, [6] = true };
        var dm = doc.RootElement.GetProperty("DynamicModules");
        foreach (var (idx, enabled) in expectedEnabled)
        {
            dm.GetProperty(idx.ToString()).TryGetProperty("Enabled", out var en)
                .Should().BeTrue($"у DynamicModules:{idx} в шаблоне явный Enabled");
            en.GetBoolean().Should().Be(enabled, $"DynamicModules:{idx} — Enabled={enabled}");
        }
    }

    // МП: ключ fal — общий у редакторов звука, видео и картинок, в шаблоне только плейсхолдер:
    // значение живёт в appsettings.Local.json на ВМ. Мутация: вписать в Fal:ApiKey ключ
    // формата fal (<uuid>:<hex>) — тест обязан покраснеть.
    [Fact]
    public void Fal_КлючПлейсхолдером()
    {
        using var doc = LoadTemplate();
        doc.RootElement.GetProperty("Fal").GetProperty("ApiKey").GetString()
            .Should().Be("{FAL_API_KEY}", "секрет fal живёт только на ВМ");

        var dir = Path.GetDirectoryName(TestRepoFiles.RepoFile(TemplateRelPath))!;
        foreach (var file in Directory.EnumerateFiles(dir, "*", SearchOption.AllDirectories))
            Regex.IsMatch(ReadAllTextLenient(file), @"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9a-f]{32}")
                .Should().BeFalse($"в {Path.GetFileName(file)} не должно быть ключа fal");
    }

    // Шаблон едет в репозиторий: машинно-специфичные значения в нём не допустимы —
    // значения площадки всегда плейсхолдеры. Зеркалит критерий приёмки (grep → 0).
    [Fact]
    public void МашинныхЗначенийВШаблонеНет()
    {
        var text = File.ReadAllText(TestRepoFiles.RepoFile(TemplateRelPath));
        Regex.IsMatch(text, @"naychenko|/home/an|C:\\").Should().BeFalse();
    }

    // Р18 (доработка): ${JWT_SECRET:?} в onlyoffice-compose.yml отвергает только ПУСТОЕ
    // значение — плейсхолдер или любой иной текст из образца compose принял бы как секрет,
    // опубликованный в git. Поэтому в образце JWT_SECRET пуст, а шаг установки в README
    // генерирует .env целиком, а не подстановкой в образец. Мутация: вернуть в образец
    // JWT_SECRET={ONLYOFFICE_JWT_SECRET} — тест обязан покраснеть.
    [Fact]
    public void OnlyOfficeEnvОбразец_СекретПуст()
    {
        var lines = File.ReadAllLines(TestRepoFiles.RepoFile("deploy/selectel/onlyoffice.env.example"))
            .Where(l => !l.TrimStart().StartsWith('#'))
            .ToArray();
        lines.Where(l => l.StartsWith("JWT_SECRET=", StringComparison.Ordinal))
            .Should().Equal(new[] { "JWT_SECRET=" }, "в образце секрет только пустой — иначе compose стартует с секретом из git");
        lines.Should().NotContain(l => l.Contains('{'), "плейсхолдер в образце .env compose не отвергнет");

        var readme = File.ReadAllText(TestRepoFiles.RepoFile("deploy/selectel/README.md"));
        readme.Should().NotContain("/root/onlyoffice.env.example >", "шаг установки генерирует .env целиком, а не из образца");
        readme.Should().Contain("grep -Eqx 'JWT_SECRET=[0-9a-f]{64}' /opt/ccs-onlyoffice/.env", "перед up проверяется, что секрет сгенерирован");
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

    // Р33 (решение владельца 2026-12-08): эмбеддер bge-m3 на CPU поднят юнитом ccs-embeddings,
    // шаблон снова задаёт high_quality явно — economy молча отрезал бы смысловой поиск
    // (Dify подменяет search_method на keyword_search). Юнит эмбеддера публикует порт только на
    // loopback хоста (Docker-порты идут мимо ufw), образ закреплён по digest, лимит памяти явный.
    // Мутация: economy в шаблоне или -p 8099:8080 без 127.0.0.1 в юните — тест обязан покраснеть.
    [Fact]
    public void Dify_HighQualityИЭмбеддерТолькоНаLoopback()
    {
        using var doc = LoadTemplate();
        doc.RootElement.GetProperty("Dify").GetProperty("IndexingTechnique").GetString()
            .Should().Be("high_quality");

        var unit = File.ReadAllText(TestRepoFiles.RepoFile("deploy/selectel/ccs-embeddings.service"));
        Regex.Matches(unit, @"(?m)(?:^|\s)-p\s+(\S+)").Select(m => m.Groups[1].Value)
            .Should().Equal(new[] { "127.0.0.1:8099:8080" }, "наружу эмбеддер не публикуется");
        unit.Should().MatchRegex(@"llama\.cpp@sha256:[0-9a-f]{64}", "образ — по digest, не плавающим тегом");
        unit.Should().MatchRegex(@"--memory \d+[gm] --memory-swap \d+[gm]");
        unit.Should().Contain("Restart=always");
        unit.Should().NotMatchRegex(@"(?m)^Slice=", "эмбеддер живёт вне slice агентов");

        var readme = File.ReadAllText(TestRepoFiles.RepoFile("deploy/selectel/README.md"));
        readme.Should().Contain("### Эмбеддинги");
        readme.Should().NotContain("временно `economy`");
    }

    private const string SiteProviderKey = "opencode";

    // Формат ключа внешнего фасада `/ext/llm` (Р60): ccsk_<id:8 base32>_<32 байта base64url = 43>
    // — ровно так, как его разбирает ExternalKeyStore.TryParseKey (эталон — KeyFormat в
    // ExternalKeyStoreTests). Сторож площадки обязан узнавать ключ по САМОМУ формату, а не по
    // соседнему слову «MediaKey»: иначе реальный ключ /ext/llm, вписанный в README или шаблон,
    // проходил бы мимо защиты. Маска `ccsk_…` (без тела) под регулярку не попадает — документация
    // про формат остаётся зелёной.
    private static readonly Regex SiteKeyFormat = new(@"ccsk_[a-z2-7]{8}_[A-Za-z0-9_-]{43}");

    // Сторож ключа площадки /ext/llm смотрит ВСЕ файлы каталога deploy/selectel рекурсивно:
    // фильтра по расширению нет. Каталог маленький и текстовый, поэтому любой новый файл —
    // Caddyfile без расширения, freellm-web.caddy, README.MD, .env-образец — автоматически под
    // охраной. Так класс дыры «ключ в новом файле прошёл мимо сторожа» закрыт навсегда, а не
    // перечнем расширений, который снова пришлось бы расширять.
    // Файл читается как текст без исключений: невалидный UTF-8 декодируется заменой (U+FFFD),
    // поэтому случайный бинарник сторож не роняет — и исключать его из охвата не приходится.
    private static string ReadAllTextLenient(string file) =>
        System.Text.Encoding.UTF8.GetString(File.ReadAllBytes(file));

    // К10 (ADR-044): площадка — клиент медиа-шлюза, а не шлюз. Рубильник стороны-шлюза и свой ComfyUI
    // выключены, админ площадки не видит чужой контент, а ключа инсталляции нет нигде в каталоге:
    // он живёт только в data/local-media-provider-secret.json на ВМ. Мутации: включить
    // MediaGateway:Enabled, вписать в секцию поле Key, вернуть AdminForeignContent=true,
    // вписать в README заголовок «MediaKey <секрет>» или ключ формата ccsk_<id8>_<43> —
    // тест обязан покраснеть.
    [Fact]
    public void МедиаШлюз_ПлощадкаКлиентБезКлючаВШаблоне()
    {
        using var doc = LoadTemplate();
        var root = doc.RootElement;

        root.GetProperty("LocalMedia").GetProperty("Enabled").GetBoolean().Should().BeFalse(
            "ComfyUI на площадке не ставим и наружу :8188 не публикуем");
        root.GetProperty("MediaGateway").GetProperty("Enabled").GetBoolean().Should().BeFalse(
            "площадка не поднимает шлюз: рубильник стороны-шлюза живёт на нашем боевом инстансе");
        root.GetProperty("LocalModelStats").GetProperty("AdminForeignContent").GetBoolean().Should().BeFalse(
            "ADR-044 §7: админ площадки не видит промпты и файлы чужих генераций");

        foreach (var prop in root.GetProperty("MediaGateway").EnumerateObject())
            prop.Name.Should().BeOneOf(["#comment", "Enabled"],
                "в секции MediaGateway шаблона не бывает ни ключа, ни адреса: ключ — в секретном файле на ВМ");

        var dir = Path.GetDirectoryName(TestRepoFiles.RepoFile(TemplateRelPath))!;
        foreach (var file in Directory.EnumerateFiles(dir, "*", SearchOption.AllDirectories))
            Regex.IsMatch(ReadAllTextLenient(file), @"MediaKey\s+[A-Za-z0-9_-]{20,}")
                .Should().BeFalse($"в {Path.GetFileName(file)} не должно быть ключа медиа-шлюза");

        // Ключ площадки /ext/llm ищется по формату во ВСЕХ файлах каталога — см.
        // ReadAllTextLenient. Мутации: вписать ключ-заглушку нужной длины в freellm-web.caddy
        // или в README.MD — тест обязан покраснеть; маска `ccsk_…` остаётся зелёной.
        foreach (var file in Directory.EnumerateFiles(dir, "*", SearchOption.AllDirectories))
            SiteKeyFormat.IsMatch(ReadAllTextLenient(file))
                .Should().BeFalse($"в {Path.GetFileName(file)} не должно быть ключа площадки /ext/llm");
    }

    // К13: gatewayUrl — база ручек шлюза с префиксом /api/media-gw, а не голый хост: клиент сам
    // дописывает /v1/*, голый хост даёт 404 на каждом вызове (грабли К10). Проверяются оба
    // документа: JSON-значения "gatewayUrl":"…", образцы адреса шлюза в бэктиках и curl к ручкам /v1.
    // Имя хоста-плейсхолдера тест не знает: переименование `<наш-бой>` его не роняет.
    // Голый хост допустим только как явный антипример («Голый `https://<хост>`»).
    // Мутации: убрать /api/media-gw из любого gatewayUrl README; вписать голый `https://<хост>`
    // в абзац про gatewayUrl — тест обязан покраснеть.
    [Theory]
    [InlineData("deploy/selectel/README.md")]
    [InlineData("docs/features/local-media.md")]
    public void МедиаШлюз_GatewayUrlВДокахСПрефиксомApiMediaGw(string relPath)
    {
        var text = File.ReadAllText(TestRepoFiles.RepoFile(relPath));
        var form = new Regex(@"^https://[^/\s""`]+/api/media-gw/?$");

        // Значения gatewayUrl: JSON-присваивания плюс образцы адреса шлюза в бэктиках (любой хост)
        var values = Regex.Matches(text, @"""gatewayUrl""\s*:\s*""([^""]*)""")
            .Select(m => m.Groups[1].Value)
            .Concat(Regex.Matches(text, @"`(https://[^/\s`""]+/api/media-gw[^`]*)`").Select(m => m.Groups[1].Value))
            .ToList();
        values.Should().NotBeEmpty($"в {relPath} должен быть образец gatewayUrl вида https://<хост>/api/media-gw");
        foreach (var v in values)
            v.Should().MatchRegex(form.ToString(), $"gatewayUrl в {relPath} — база ручек шлюза https://…/api/media-gw");

        // Голого хоста в роли адреса шлюза нет: ни в JSON, ни в бэктиках абзацев про gatewayUrl
        // (кроме антипримера). Абзацы без gatewayUrl не смотрим: там живут посторонние адреса
        // вроде `https://github.com` из таблиц доступности.
        Regex.IsMatch(text, @"""gatewayUrl""\s*:\s*""https://[^/""]+/?""")
            .Should().BeFalse($"в {relPath} gatewayUrl не бывает голым хостом");
        var bareHost = new Regex(@"(?<![Гг]олый\s+)`https://[^/\s`""]+/?`");
        foreach (var para in Regex.Split(text, @"\r?\n\s*\r?\n").Where(p => p.Contains("gatewayUrl")))
            bareHost.Match(para).Success.Should().BeFalse(
                $"в {relPath} голый хост рядом с gatewayUrl допустим только как антипример «Голый `https://<хост>`»: {bareHost.Match(para).Value}");

        // curl к ручкам шлюза — тот же путь, что строит клиент: gatewayUrl + /v1/*
        foreach (Match m in Regex.Matches(text, @"https://<[^>\s]+>[^\s`""']*/v1/[^\s`""']*"))
            m.Value.Should().Contain("/api/media-gw/v1/", $"в {relPath} ручки шлюза живут под api/media-gw/v1");
    }

    // Р27б: OpenCode Go — основной провайдер площадки (заменил FreeLLMAPI Р22). Адреса — https
    // шлюза Go (http или чужой хост увёл бы ключ мимо TLS или не туда), ключ — плейсхолдер.
    // Ключ Console имеет вид oc_sk_<12 hex>_<…>, единый ключ FreeLLMAPI — freellmapi-<48 hex>:
    // ни того, ни другого не должно быть ни в одном файле каталога площадки (шаблон, .env-образцы,
    // README, compose). Мутация: вписать в ApiKey реальный формат ключа — тест обязан покраснеть.
    [Fact]
    public void OpenCode_GoШлюзИПлейсхолдерКлюча()
    {
        using var doc = LoadTemplate();
        var providers = doc.RootElement.GetProperty("LlmProviders");
        providers.TryGetProperty("freellmapi", out _).Should().BeFalse(
            "FreeLLMAPI снят с продукта (Р27б): вторая запись с алиасами auto* вернула бы ходы на роутер");
        var p = providers.GetProperty(SiteProviderKey);
        p.GetProperty("AnthropicBaseUrl").GetString().Should().Be("https://opencode.ai/inference/go/anthropic");
        p.GetProperty("ApiBaseUrl").GetString().Should().Be("https://opencode.ai/inference/go/openai/v1");
        p.GetProperty("ApiKey").GetString().Should().Be("{OPENCODE_API_KEY}",
            "секрет живёт только в /root/rr-opencode-key.txt и appsettings.Local.json на ВМ");

        // Чат выбирает провайдера по id модели (LlmProviderRegistry.ResolveByModel →
        // FindModel), поэтому без Models провайдер недостижим, а слот или Medium/SmallModel
        // вне Models уводит ход на чужой провайдер или в отказ. Мутация: убрать
        // deepseek-v4.1-flash из Models — тест обязан покраснеть на слотах.
        var ids = p.GetProperty("Models").EnumerateArray()
            .Select(m => m.GetProperty("Id").GetString()).ToHashSet();
        ids.Should().NotBeEmpty("без Models opencode не попадает в каталог и чат его не выберет");
        foreach (var field in new[] { "TierStrong", "TierMedium", "TierWeak", "MediumModel", "SmallModel" })
            ids.Should().Contain(p.GetProperty(field).GetString(), $"{field} обязан ссылаться на модель из Models");

        // Р34: модели подписаны «Роль (короткое имя модели)» и несут Name. Кнопка пикера
        // показывает текст из скобок подписи — с провайдером там («opencode-go») человек видел
        // провайдера вместо модели (замечание владельца 08.12). Без Name строка списка теряет
        // имя модели, а двусторонняя сверка Р31 останавливает выкатку на трёх путях Name.
        // Мутация: вернуть «Сильная (opencode-go)» или убрать Name у kimi-k3.1-pro — красный.
        // Р41: то же у КАЖДОЙ модели провайдера, а не только у слотовых — без роли в подписи
        // пикер гадает её по id и пишет qwen4-max «Ультра» по слову max (замечание владельца
        // 08.12). Мутация: вернуть qwen4-max подпись «Qwen4 Max» — красный.
        foreach (var m in p.GetProperty("Models").EnumerateArray())
        {
            var id = m.GetProperty("Id").GetString();
            m.TryGetProperty("Name", out var name).Should().BeTrue($"у модели {id} обязан быть Name");
            name.GetString().Should().NotBeNullOrWhiteSpace($"Name модели {id}");
            var alias = Regex.Match(m.GetProperty("DisplayName").GetString() ?? "", @"^(Сильная|Универсальная|Лёгкая)\s*\((.+)\)$");
            alias.Success.Should().BeTrue($"подпись {id} — в формате «Роль (модель)»: по ней пикер берёт значок роли");
            new[] { SiteProviderKey, "opencode-go", p.GetProperty("DisplayName").GetString() }
                .Should().NotContain(alias.Groups[2].Value.Trim(), $"в скобках подписи {id} — имя модели, а не провайдер: его кнопка пикера показывает как название");
        }

        // Тот же резолв, что у чата: настоящий реестр поверх appsettings.json + шаблон (как на ВМ).
        // Id Go начинаются с ключей базовых провайдеров (kimi-…, deepseek-…, minimax-…, glm-…):
        // от ухода к ним по префиксу спасает только точное совпадение в Models, а совпадение с
        // id базового провайдера отдало бы ход первому по порядку секций. Мутация: добавить в
        // Models id glm-5.3-flash — тест обязан покраснеть.
        var registry = new ClaudeHomeServer.Services.Llm.LlmProviderRegistry(new ConfigurationBuilder()
            .AddJsonFile(TestRepoFiles.RepoFile("backend/ClaudeHomeServer/appsettings.json"))
            .AddJsonFile(TestRepoFiles.RepoFile(TemplateRelPath))
            .AddInMemoryCollection(new Dictionary<string, string?> { ["DataPath"] = Path.GetTempPath() })
            .Build());
        var provider = registry.All.Single(x => x.Key == SiteProviderKey);
        provider.Enabled.Should().BeTrue();
        foreach (var id in ids)
        {
            registry.ResolveByModel(id)?.Key.Should().Be(SiteProviderKey, $"модель «{id}» обязана вести в {SiteProviderKey}");
            registry.All.Where(x => x.Key != SiteProviderKey && x.FindModel(id) is not null)
                .Select(x => x.Key).Should().BeEmpty($"id «{id}» уже занят другим провайдером");
        }

        var dir = Path.GetDirectoryName(TestRepoFiles.RepoFile(TemplateRelPath))!;
        foreach (var file in Directory.EnumerateFiles(dir, "*", SearchOption.AllDirectories))
        {
            var text = File.ReadAllText(file);
            Regex.IsMatch(text, @"oc_sk_[0-9a-f]{12}_[A-Za-z0-9_-]{8,}")
                .Should().BeFalse($"в {Path.GetFileName(file)} не должно быть ключа OpenCode");
            Regex.IsMatch(text, @"freellmapi-[0-9a-f]{16,}")
                .Should().BeFalse($"в {Path.GetFileName(file)} не должно быть единого ключа FreeLLMAPI");
        }
    }

    // Р24: веб-морда FreeLLMAPI наружу через Caddy (deploy/selectel/freellm-web.caddy). Сайт
    // кладётся на ВМ в /etc/caddy/sites.d, хеш пароля подставляется там же — в git только
    // плейсхолдер. Мутации: снять basic_auth из запасного handle — краснеет
    // FreeLlmWeb_BasicAuthИПлейсхолдерХеша; вписать bcrypt-хеш вместо плейсхолдера — краснеет он же.
    private const string FreeLlmWebRelPath = "deploy/selectel/freellm-web.caddy";

    // Текст caddy-файла без строк-комментариев: в комментариях упоминаются и basic_auth, и
    // пути — сторож обязан смотреть только на директивы.
    private static string CaddyDirectives(string relPath) => string.Join('\n',
        File.ReadAllLines(TestRepoFiles.RepoFile(relPath)).Where(l => !l.TrimStart().StartsWith('#')));

    // Тело блока «{заголовок} { … }» с учётом вложенных скобок; null — блока нет. Скобки
    // плейсхолдеров ({FREELLM_WEB_HASH}, {$CCS_DOMAIN}) — не блоки: за «{» идёт заглавная или $.
    private static string? CaddyBlock(string text, string headerPattern)
    {
        var m = Regex.Match(text, @"(?m)^\s*" + headerPattern + @"\s*\{");
        if (!m.Success) return null;
        var depth = 1;
        for (var i = m.Index + m.Length; i < text.Length; i++)
        {
            if (text[i] == '{' && i + 1 < text.Length && (char.IsUpper(text[i + 1]) || text[i + 1] == '$'))
                i = text.IndexOf('}', i) is var end and >= 0 ? end : text.Length; // плейсхолдер — перепрыгнуть целиком
            else if (text[i] == '{') depth++;
            else if (text[i] == '}' && --depth == 0) return text[(m.Index + m.Length)..i];
        }
        return null;
    }

    [Fact]
    public void FreeLlmWeb_BasicAuthИПлейсхолдерХеша()
    {
        var raw = File.ReadAllText(TestRepoFiles.RepoFile(FreeLlmWebRelPath));
        Regex.IsMatch(raw, @"\$2[abxy]?\$\d{2}\$[./A-Za-z0-9]{53}").Should().BeFalse(
            "bcrypt-хеш пароля живёт только на ВМ (/etc/caddy/sites.d), в git — плейсхолдер {FREELLM_WEB_HASH}");

        var text = CaddyDirectives(FreeLlmWebRelPath);
        // Запасной handle без матчера ловит всё, что не попало в allow-list: он и есть замок.
        var fallback = CaddyBlock(text, @"handle");
        fallback.Should().NotBeNull("запасной handle без матчера обязан быть");
        var basicAuth = CaddyBlock(fallback!, @"basic_auth");
        basicAuth.Should().NotBeNull("всё вне allow-list обязано идти за basic_auth");
        Regex.IsMatch(basicAuth!, @"^\s*\S+\s+\{FREELLM_WEB_HASH\}\s*$", RegexOptions.Multiline)
            .Should().BeTrue("учётка basic_auth — имя и плейсхолдер хеша, без самого хеша");
        fallback.Should().MatchRegex(@"(?m)^\s*reverse_proxy\s+127\.0\.0\.1:3001\s*$");

        // Любой reverse_proxy сайта — только на loopback-порт FreeLLMAPI.
        Regex.Matches(text, @"(?m)^\s*reverse_proxy\s+(\S+)").Select(m => m.Groups[1].Value)
            .Should().NotBeEmpty().And.OnlyContain(t => t == "127.0.0.1:3001");
    }

    [Fact]
    public void FreeLlmWeb_МимоBasicAuthТолькоAllowListСессионныхПутей()
    {
        var text = CaddyDirectives(FreeLlmWebRelPath);
        var matcher = CaddyBlock(text, @"@dashboard_api")!;
        matcher.Should().NotBeNull();
        matcher.Should().MatchRegex(@"(?m)^\s*header\s+Authorization\s+""Bearer \*""\s*$",
            "мимо basic_auth — только запросы с сессией дашборда");
        // Широкий path /api/* превращает правило обратно в deny-list: любой новый /api-путь
        // с Bearer уехал бы мимо пароля Caddy.
        var outsideNot = Regex.Replace(matcher!, @"(?m)^\s*not\s*\{[^}]*\}", "");
        Regex.IsMatch(outsideNot, @"(?m)^\s*path\s").Should().BeFalse("пути задаются только allow-list'ом path_regexp");
        var regexes = Regex.Matches(matcher, @"(?m)^\s*path_regexp\s+(\S+)\s*$").Select(m => m.Groups[1].Value).ToList();
        regexes.Should().ContainSingle();
        var allow = new Regex(regexes[0]);

        // Разделы дашборда за requireAuth и сессионные точки /api/auth — мимо basic_auth.
        foreach (var p in new[]
                 {
                     "/api/keys", "/api/keys/5", "/api/keys/export", "/api/settings/api-key", "/api/models",
                     "/api/health/check/3", "/api/embeddings", "/api/embeddings/custom/1", "/api/free-tier",
                     "/api/auth/status", "/api/auth/me", "/api/auth/logout", "/api/auth/change-password",
                 })
            allow.IsMatch(p).Should().BeTrue($"{p} — раздел дашборда за requireAuth");

        // Точки без сессии, ping, Ollama-прокси, /v1 и неизвестные пути — всегда за basic_auth.
        foreach (var p in new[]
                 {
                     "/api/auth/login", "/api/auth/setup", "/api/auth/desktop-session", "/api/auth/forgot-password",
                     "/api/auth/reset-password", "/api/auth/statusX", "/api/ping", "/api/tags", "/api/version",
                     "/api/show", "/api/chat", "/api/generate", "/api/embed", "/api/new-section", "/api/keysX",
                     "/API/KEYS", "/v1/models", "/", "/api",
                 })
            allow.IsMatch(p).Should().BeFalse($"{p} обязан остаться за basic_auth");

        // POST ровно на /api/embeddings — легаси-эмбеддинги Ollama единым ключом: исключён явно.
        var exclusion = CaddyBlock(matcher, @"not");
        exclusion.Should().NotBeNull("POST /api/embeddings обязан быть исключён из allow-list");
        exclusion.Should().MatchRegex(@"(?m)^\s*method\s+POST\s*$").And.MatchRegex(@"(?m)^\s*path\s+/api/embeddings\s*$");
    }

    [Fact]
    public void FreeLlmWeb_СайтПодключёнИПоддоменВAllowedHosts()
    {
        CaddyDirectives("deploy/selectel/Caddyfile")
            .Should().MatchRegex(@"(?m)^\s*import\s+/etc/caddy/sites\.d/\*\.caddy\s*$",
                "основной Caddyfile подхватывает сайты площадки из sites.d");

        var site = Regex.Match(CaddyDirectives(FreeLlmWebRelPath), @"(?m)^([a-z0-9.-]+\.[a-z]{2,})\s*\{");
        site.Success.Should().BeTrue("сайт задан явным именем хоста (TLS Let's Encrypt)");
        var host = site.Groups[1].Value;

        var compose = File.ReadAllText(TestRepoFiles.RepoFile("deploy/selectel/freellmapi-compose.yml"));
        var allowed = Regex.Match(compose, @"(?m)^\s*ALLOWED_HOSTS:\s*(\S+)\s*$");
        allowed.Success.Should().BeTrue();
        allowed.Groups[1].Value.Split(',').Should().Contain(host,
            "Caddy передаёт Host клиента как есть — без поддомена в ALLOWED_HOSTS FreeLLMAPI ответит 403");

        var ports = Regex.Match(compose, @"(?m)^[ \t]*ports:[ \t]*\n((?:[ \t]*-[ \t]*.+\n?)+)");
        ports.Success.Should().BeTrue();
        Regex.Matches(ports.Groups[1].Value, @"-\s*""?([^""\s]+)").Select(m => m.Groups[1].Value)
            .Should().NotBeEmpty().And.OnlyContain(p => p.StartsWith("127.0.0.1:"),
                "порт FreeLLMAPI публикуется только на loopback, наружу — только через Caddy");
    }

    // Р35: набор специальностей площадки (deploy/selectel/specialties.rr.json) — секции
    // промптов и типовые умения, наложение на стенд — apply-specialties.sh. Файл читается
    // теми же опциями, что стор настроек (case-insensitive + camelCase enum), и обязан
    // проходить ту же проверку, что гейт записи слоя (SpecialtySettingsStore.ValidateLayer —
    // та же функция, которую зовёт SetGlobal). Ячейки моделей и DefaultTier набор не задаёт
    // (у стенда свои, Р27), права не переопределяет (их скрипт несёт из текущего слоя
    // стенда), скиллов не упоминает (у чистой установки их каталога нет), и не содержит
    // привязок к нашему контуру (критерий обобщения Р35). Мутация: добавить в запись
    // tierStrong — тест обязан покраснеть.
    [Fact]
    public void НаборСпециальностей_СекцииБезМоделейСкилловИЛокальныхПривязок()
    {
        var path = TestRepoFiles.RepoFile("deploy/selectel/specialties.rr.json");
        var opts = new JsonSerializerOptions
        {
            PropertyNameCaseInsensitive = true,
            Converters = { new JsonStringEnumConverter(JsonNamingPolicy.CamelCase) },
        };
        var layer = JsonSerializer.Deserialize<SpecialtySettingsLayer>(File.ReadAllText(path), opts)!;

        // Та же проверка, что гейт записи SetGlobal: секции из каталога, без дублей,
        // тексты в лимите 1024; умения — валидные типы/режимы, conditions в лимите.
        SpecialtySettingsStore.ValidateLayer(layer).Should().BeNull(
            "файл обязан проходить валидацию слоя без правок");

        // Постановка Р35: ячейки моделей и DefaultTier набор не задаёт, права не переопределяет.
        layer.Specialties.Should().NotBeEmpty();
        foreach (var rec in layer.Specialties.Values)
        {
            rec.TierStrong.Should().BeNull();
            rec.TierMedium.Should().BeNull();
            rec.TierWeak.Should().BeNull();
            rec.DefaultTier.Should().BeNull();
            rec.Access.Should().Be(PersonaAccess.Full, "права несёт скрипт из текущего слоя стенда");
            rec.Tools.Should().BeNull();
            rec.DisallowedTools.Should().BeNull();
            rec.PromptSections.Should().NotBeEmpty("запись заведена ради секций промпта");
        }

        // Скиллы — каталог владельца, у чистой установки его нет: типовые умения без «Навыков».
        layer.Specialties.Values.SelectMany(r => r.DefaultBindings ?? [])
            .Should().NotContain(b => b.Type == PersonaBindingType.Skill);

        // Критерий обобщения Р35 (c2): без имён, продуктов и путей нашего контура.
        var text = File.ReadAllText(path);
        Regex.IsMatch(text, @"AI Home|ClaudeCodeServer|Андре|design\.ts|backend/|frontend/|Егор|Глеб|Марк|Майя|Полин|Тимур|Вер[аы]|Софь|Кир[аы]|Денис|Кузьм", RegexOptions.IgnoreCase)
            .Should().BeFalse("набор обязан быть универсальным: без привязок к нашему контуру");
    }

    // Доработка Р35 (вердикт R-Р35, задача 42219577): apply-specialties.sh брал head -n 1
    // из вывода python, а python печатал дифф ПЕРВЫМИ строками и JSON слоя — последней:
    // в PUT уезжал заголовок «=== Набор…» вместо слоя. Сторож держит контракт вывода
    // (stdout python — ровно JSON слоя, дифф — в stderr), jq-гейт перед PUT на три ключа
    // слоя и семантику наложения: права/матрицы — из текущей записи слоя (r), секции и
    // умения — из набора (rec). Без хоста — Fast. Мутация: вернуть head -n 1 — тест
    // обязан покраснеть.
    [Fact]
    public void ПрименениеНабора_РазборВыводаPythonИГейтСлояПередПут()
    {
        var script = File.ReadAllText(TestRepoFiles.RepoFile("deploy/selectel/apply-specialties.sh"));

        // 1. Слой — весь stdout python, не обрезка по номеру строки.
        Regex.IsMatch(script, @"head\s+-\s*n?\s*1\b|sed\s+-n\s+'?1p'?").Should().BeFalse(
            "слой не извлекается обрезкой первой строки: дифф печатается раньше JSON");
        script.Should().Contain("layer=\"$out\"");

        // 2. Python-блок: дифф — в stderr (три print), JSON слоя — единственное в stdout.
        var py = Regex.Match(script, @"(?s)PYEOF'\n(.*?)\nPYEOF").Groups[1].Value;
        py.Should().NotBeEmpty("python-блок наложения обязан присутствовать");
        Regex.Matches(py, @"file=sys\.stderr").Should().HaveCount(3,
            "дифф (заголовок, строки •, defaultSpecialty) печатается в stderr, не в stdout");
        py.IndexOf("file=sys.stderr").Should().BeLessThan(
            py.IndexOf("print(json.dumps({"),
            "stderr-дифф заканчивается до печати JSON слоя в stdout");
        py.Should().Contain("print(json.dumps({");

        // 3. Гейт перед PUT: слой обязан парситься jq и нести три ключа слоя.
        script.Should().MatchRegex(
            @"jq\s+-e\s+'has\(""specialties""\) and has\(""defaultSpecialty""\) and has\(""presets""\)'",
            "перед PUT слой проверяется jq на specialties/defaultSpecialty/presets");

        // 4. Наложение: права и матрицы — из r (текущая запись слоя стенда),
        // секции и умения — из rec (набор specialties.rr.json).
        py.Should().Contain("\"tierStrong\": r.get(\"tierStrong\")",
            "матрицы моделей несёт текущая запись слоя, набор их не задаёт");
        py.Should().Contain("\"promptSections\": rec.get(\"promptSections\")",
            "секции промпта берутся из набора");
        py.Should().Contain("\"defaultBindings\": rec.get(\"defaultBindings\")",
            "умения берутся из набора");
    }
}
